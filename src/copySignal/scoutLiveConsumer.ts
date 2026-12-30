/**
 * 🛡️ [Scout Live Dispatch Consumer]
 * src/copySignal/scoutLiveConsumer.ts
 *
 * 消费服务端 scoutLiveBridge 投递的实盘合规指令队列，并严格通过宿主 MainAccountBridgeAdapter 安全执行：
 * - OPEN / ADD -> adapter.executeMainOpenOrder
 * - CLOSE / REDUCE -> adapter.executeMainCloseOrder
 * - HANDOFF_ANTI_LIQ -> adapter.handoffToAntiLiquidationEngine（仅当 antiLiqProtected === true）
 * - 定期核销主账号真实持仓，确保外部平仓或防爆仓清仓后同步释放存量标记
 */

import { MainAccountBridgeAdapter } from './copySignalEngine';
import { copySignalStore } from './copySignalStore';
import { normalizeScoutRemark, VirtualPositionSlot } from './copySignalTypes';
import type { UnifiedRealtimeEvent } from '../realtime/realtimeWsTypes';
import { scoutRealtimeEventBus } from '../realtime/scoutRealtimeEventBus';
import { scoutSseClient } from '../realtime/scoutSseClient';
import {
  isMainScoutSignalSourceAllowed,
  isMainTargetScoutAllowed,
} from '../../components/scout/scoutOpenParamsStorage';
import {
  clearApiRateLimit,
  isApiRateLimited,
  isGatewayRateLimited,
  markApiRateLimited,
} from '../utils/apiFetch';

interface MainAccountControlSnapshot {
  bufferMode: 'PERCENT' | 'FIXED_USDT';
  bufferValue: number;
  maxTotalSymbols: number;
  maxSingleSymbolCapitalUsdt: number;
  singleOrderSizingMode?: 'FIXED_USDT' | 'MARGIN_PERCENT';
  singleOrderFixedUsdt?: number;
  singleOrderMarginPct?: number;
  defaultLeverage?: number;
  conflictMode: 'FIRST_EXCLUSIVE' | 'TAGGED_ISOLATED';
  reverseSignalPolicy: 'ALLOW_HEDGE' | 'REJECT_OPPOSITE';
  initialPositionPolicy: 'IGNORE_OLD' | 'MARKET_CATCHUP';
  addPositionPolicy: 'SYNC_ADD' | 'FIRST_ENTRY_ONLY';
  signalTimeoutSeconds: number;
  maxSlippagePct: number;
  orderType: 'MARKET' | 'LIMIT';
  marginMode: 'CROSS' | 'ISOLATED';
  positionMode: 'HEDGE';
}

interface LiveDispatchCommandPayload {
  commandId: string;
  slotId: string;
  scoutId: string;
  parentScoutId?: string;
  scoutName: string;
  traderId?: string;
  traderNickname?: string;
  lotId?: string;
  isolationKey?: string;
  action: 'OPEN' | 'ADD' | 'REDUCE' | 'CLOSE' | 'HANDOFF_ANTI_LIQ';
  symbol: string;
  positionSide: 'LONG' | 'SHORT';
  targetExchange?: 'BINANCE' | 'OKX';
  notionalUsdt: number;
  qty: number;
  refPrice: number;
  antiLiqProtected: boolean;
  exitStrategy: 'ASYMMETRIC_RESCUE' | 'STRICT_FOLLOW' | 'RESCUE_ONLY';
  rescueTriggerLossPct: number;
  tagId?: string;
  reduceOnly?: boolean;
  orderType?: 'MARKET' | 'LIMIT';
  marginMode?: 'CROSS' | 'ISOLATED';
  positionMode?: 'HEDGE';
  signalTimeoutSeconds?: number;
  maxSlippagePct?: number;
  reason: string;
  createdAt: number;
  status: 'PENDING' | 'ACKED' | 'FAILED';
}

interface ActiveSlotSummary {
  symbol: string;
  positionSide: 'LONG' | 'SHORT';
  exchange?: 'BINANCE' | 'OKX';
}

const POLL_INTERVAL_MS = 4000;
const IDLE_POLL_INTERVAL_MS = 15000;
const BOOT_POLL_DELAY_MS = 3200;
const RECONCILE_INTERVAL_MS = 10000;
const DISPATCH_QUEUE_SCOPE = 'scout-live-dispatch';

class ScoutLiveConsumer {
  private adapter: MainAccountBridgeAdapter | null = null;
  private pollTimer: number | null = null;
  private bootDelayTimer: number | null = null;
  private immediateDispatchTimer: number | null = null;
  private postCloseReconcileTimer: number | null = null;
  private unsubscribeEventBus: (() => void) | null = null;
  private unsubscribeSse: (() => void) | null = null;
  private isPolling = false;
  private pendingImmediatePoll = false;
  private pendingForceReconcile = false;
  private processingCommandIds = new Set<string>();
  private lastReconcileAt = 0;
  private lastPollFinishedAt = 0;
  private hasConfirmedEmptyIdle = false;
  private latestMainControl: MainAccountControlSnapshot | null = null;
  private activeSlotSymbols = new Set<string>();

  public getActiveSlotSymbols(): string[] {
    return Array.from(this.activeSlotSymbols);
  }

  public registerAdapter(adapter: MainAccountBridgeAdapter): void {
    this.adapter = adapter;
    if (this.bootDelayTimer !== null) {
      window.clearTimeout(this.bootDelayTimer);
      this.bootDelayTimer = null;
    }
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.postCloseReconcileTimer !== null) {
      window.clearTimeout(this.postCloseReconcileTimer);
      this.postCloseReconcileTimer = null;
    }
    if (this.unsubscribeEventBus) {
      this.unsubscribeEventBus();
      this.unsubscribeEventBus = null;
    }
    if (this.unsubscribeSse) {
      this.unsubscribeSse();
      this.unsubscribeSse = null;
    }
    this.hasConfirmedEmptyIdle = false;
    this.unsubscribeEventBus = scoutRealtimeEventBus.subscribeEvents((evt) => {
      this.handleRealtimeEvent(evt);
    });
    this.unsubscribeSse = scoutSseClient.subscribe((msg) => {
      if (msg.kind === 'live') {
        this.hasConfirmedEmptyIdle = false;
        this.triggerImmediateDispatchPoll(false);
      }
    });
    this.bootDelayTimer = window.setTimeout(() => {
      this.bootDelayTimer = null;
      if (!this.adapter) return;
      void this.pollAndExecute();
      this.pollTimer = window.setInterval(() => {
        const hasEnabledScout = copySignalStore.getState().scouts.some((s) => s.enabled);
        const isIdle = !hasEnabledScout && this.activeSlotSymbols.size === 0 && this.hasConfirmedEmptyIdle;
        if (isIdle && (isGatewayRateLimited() || Date.now() - this.lastPollFinishedAt < IDLE_POLL_INTERVAL_MS)) {
          return;
        }
        void this.pollAndExecute();
      }, POLL_INTERVAL_MS);
    }, BOOT_POLL_DELAY_MS);
  }

  public stop(): void {
    if (this.bootDelayTimer !== null) {
      window.clearTimeout(this.bootDelayTimer);
      this.bootDelayTimer = null;
    }
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.immediateDispatchTimer !== null) {
      window.clearTimeout(this.immediateDispatchTimer);
      this.immediateDispatchTimer = null;
    }
    if (this.postCloseReconcileTimer !== null) {
      window.clearTimeout(this.postCloseReconcileTimer);
      this.postCloseReconcileTimer = null;
    }
    if (this.unsubscribeEventBus) {
      this.unsubscribeEventBus();
      this.unsubscribeEventBus = null;
    }
    if (this.unsubscribeSse) {
      this.unsubscribeSse();
      this.unsubscribeSse = null;
    }
    this.processingCommandIds.clear();
    this.activeSlotSymbols.clear();
    this.pendingImmediatePoll = false;
    this.pendingForceReconcile = false;
    this.hasConfirmedEmptyIdle = false;
    this.isPolling = false;
  }

  private schedulePostCloseReconcile(): void {
    if (!this.adapter) return;
    if (this.postCloseReconcileTimer !== null) {
      window.clearTimeout(this.postCloseReconcileTimer);
      this.postCloseReconcileTimer = null;
    }
    this.postCloseReconcileTimer = window.setTimeout(() => {
      this.postCloseReconcileTimer = null;
      this.triggerImmediateDispatchPoll(true);
    }, 500);
  }

  private handleRealtimeEvent(evt: UnifiedRealtimeEvent): void {
    if (!this.adapter) return;
    if (
      evt.accountRole === 'SCOUT' &&
      (evt.eventType === 'OPEN' ||
        evt.eventType === 'ADD' ||
        evt.eventType === 'REDUCE' ||
        evt.eventType === 'CLOSE' ||
        evt.eventType === 'FILL' ||
        evt.eventType === 'RECONNECT_RECONCILE')
    ) {
      this.triggerImmediateDispatchPoll(false);
      return;
    }
    if (
      evt.accountRole === 'MAIN_ACCOUNT' &&
      (evt.eventType === 'CLOSE' ||
        evt.eventType === 'FILL' ||
        evt.eventType === 'ORDER_UPDATE' ||
        evt.eventType === 'RECONNECT_RECONCILE')
    ) {
      this.triggerImmediateDispatchPoll(true);
    }
  }

  public triggerImmediateDispatchPoll(forceReconcile = false): void {
    if (!this.adapter) return;
    if (forceReconcile) {
      this.pendingForceReconcile = true;
    }
    if (this.isPolling) {
      this.pendingImmediatePoll = true;
      return;
    }
    if (this.immediateDispatchTimer !== null) return;
    this.immediateDispatchTimer = window.setTimeout(() => {
      this.immediateDispatchTimer = null;
      const shouldForce = this.pendingForceReconcile;
      this.pendingForceReconcile = false;
      void this.pollAndExecute(shouldForce);
    }, 40);
  }

  private async fetchWithTimeout(
    url: string,
    init?: RequestInit,
    timeoutMs: number = 6000
  ): Promise<Response> {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? window.setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      return await fetch(url, {
        ...(init || {}),
        ...(controller ? { signal: controller.signal } : {}),
      });
    } finally {
      if (timer !== null) {
        window.clearTimeout(timer);
      }
    }
  }

  private async postAck(
    commandId: string,
    payload: { success: boolean; filledQty?: number; avgPrice?: number; errorMsg?: string }
  ): Promise<void> {
    try {
      await this.fetchWithTimeout('/api/scout/live/dispatch-ack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ commandId, ...payload }),
      }, 6000);
    } catch (err) {
      console.warn('[ScoutLiveConsumer] 提交指令回执失败:', err);
    }
  }

  private async executeSingleCommand(cmd: LiveDispatchCommandPayload): Promise<void> {
    if (!this.adapter) return;

    if (cmd.action === 'OPEN' || cmd.action === 'ADD') {
      if (!isMainScoutSignalSourceAllowed('LIVE')) {
        await this.postAck(cmd.commandId, {
          success: false,
          errorMsg: '主账号信号源已锁定为「仅侦察兵模拟数据」，已忽略实盘跟单开/加仓信号',
        });
        return;
      }
      const targetScoutId = cmd.parentScoutId || cmd.scoutId;
      const mainMode: 'SIMULATION' | 'LIVE' = this.adapter.isMainAccountLive?.()
        ? 'LIVE'
        : 'SIMULATION';
      if (!isMainTargetScoutAllowed(mainMode, targetScoutId)) {
        await this.postAck(cmd.commandId, {
          success: false,
          errorMsg: `主账号${mainMode === 'LIVE' ? '实盘' : '模拟'}已限定仅跟随勾选的单带单侦察兵，已跳过「${cmd.scoutName || targetScoutId}」开/加仓信号`,
        });
        return;
      }
      const timeoutSec = Math.max(
        1,
        Number(cmd.signalTimeoutSeconds ?? this.latestMainControl?.signalTimeoutSeconds ?? 5)
      );
      if (cmd.createdAt > 0 && Date.now() - cmd.createdAt > timeoutSec * 1000) {
        await this.postAck(cmd.commandId, {
          success: false,
          errorMsg: `信号延迟超过 ${timeoutSec}s 超时熔断，已放弃本次开仓 (${cmd.symbol})`,
        });
        return;
      }

      const refPrice = this.adapter.getMarkPrice(cmd.symbol) || cmd.refPrice;
      if (!refPrice || refPrice <= 0) {
        await this.postAck(cmd.commandId, {
          success: false,
          errorMsg: `无法获取 ${cmd.symbol} 实时价格`,
        });
        return;
      }

      const maxSlippagePct = Number(
        cmd.maxSlippagePct ?? this.latestMainControl?.maxSlippagePct ?? 0.5
      );
      if (cmd.refPrice > 0 && maxSlippagePct > 0) {
        const devPct = (Math.abs(refPrice - cmd.refPrice) / cmd.refPrice) * 100;
        if (devPct > maxSlippagePct) {
          await this.postAck(cmd.commandId, {
            success: false,
            errorMsg: `盘口实时偏离 ${devPct.toFixed(2)}% > 允许上限 ${maxSlippagePct}%，触发防滑点追高熔断`,
          });
          return;
        }
      }

      const ctrl = this.latestMainControl;
      if (ctrl) {
        const marginInfo = this.adapter.getMarginStatus();
        if (marginInfo.totalMarginUsdt > 0) {
          const freeMargin = Math.max(0, marginInfo.totalMarginUsdt - marginInfo.usedCopyMarginUsdt);
          const minBuffer =
            ctrl.bufferMode === 'FIXED_USDT'
              ? Math.max(0, ctrl.bufferValue)
              : marginInfo.totalMarginUsdt * (Math.max(0, ctrl.bufferValue) / 100);
          if (freeMargin < minBuffer) {
            await this.postAck(cmd.commandId, {
              success: false,
              errorMsg: `主账号可用缓冲金 ${freeMargin.toFixed(1)}U 低于安全底线 ${minBuffer.toFixed(1)}U，已拦截新开仓`,
            });
            return;
          }
        }
      }

      const rawQty = cmd.qty > 0 ? cmd.qty : cmd.notionalUsdt / refPrice;
      const alignedQty = this.adapter.formatOrderQty(cmd.symbol, rawQty, refPrice);
      const exactQty =
        alignedQty > 0
          ? alignedQty
          : cmd.targetExchange === 'OKX'
            ? Number(rawQty.toFixed(6))
            : 0;

      if (exactQty <= 0) {
        await this.postAck(cmd.commandId, {
          success: false,
          errorMsg: `下单精度或名义价值低于交易所最小限制 (${cmd.symbol})`,
        });
        return;
      }

      try {
        const res = await this.adapter.executeMainOpenOrder({
          symbol: cmd.symbol,
          side: cmd.positionSide,
          qty: exactQty,
          targetNotionalUsdt: cmd.notionalUsdt,
          sourceTag: 'COPY_SIGNAL',
          targetExchange: cmd.targetExchange,
          orderType: cmd.orderType || ctrl?.orderType || 'MARKET',
          marginMode: cmd.marginMode || ctrl?.marginMode || 'CROSS',
          positionMode: cmd.positionMode || ctrl?.positionMode || 'HEDGE',
          tagId: cmd.tagId,
          signalChannel: 'LIVE',
          scoutId: targetScoutId,
        });
        await this.postAck(cmd.commandId, {
          success: true,
          filledQty: res.filledQty,
          avgPrice: res.avgPrice,
        });
      } catch (err: any) {
        await this.postAck(cmd.commandId, {
          success: false,
          errorMsg: err?.message || '主账号实盘开仓执行失败',
        });
      }
      return;
    }

    if (cmd.action === 'CLOSE' || cmd.action === 'REDUCE') {
      if (!isMainScoutSignalSourceAllowed('LIVE')) {
        await this.postAck(cmd.commandId, {
          success: false,
          errorMsg: '主账号信号源已锁定为「仅侦察兵模拟数据」，已忽略实盘跟单平/减仓信号',
        });
        return;
      }
      const targetScoutId = cmd.parentScoutId || cmd.scoutId;
      const mainMode: 'SIMULATION' | 'LIVE' = this.adapter.isMainAccountLive?.()
        ? 'LIVE'
        : 'SIMULATION';
      if (!isMainTargetScoutAllowed(mainMode, targetScoutId)) {
        await this.postAck(cmd.commandId, {
          success: false,
          errorMsg: `主账号${mainMode === 'LIVE' ? '实盘' : '模拟'}已限定仅跟随勾选的单带单侦察兵，已跳过「${cmd.scoutName || targetScoutId}」平/减仓信号`,
        });
        return;
      }
      const actualQty = this.adapter.getMainAccountActualQty(
        cmd.symbol,
        cmd.positionSide,
        cmd.targetExchange
      );
      if (actualQty <= 0) {
        await this.postAck(cmd.commandId, {
          success: true,
          filledQty: cmd.action === 'REDUCE' ? cmd.qty : 0,
        });
        return;
      }

      // 独立分账/平仓强安全护栏：严禁超过子仓位张数或主账号实际剩余张数，防止反向开单
      const targetQty = Math.min(cmd.qty, actualQty);
      const refPrice = this.adapter.getMarkPrice(cmd.symbol) || cmd.refPrice || 1;
      const alignedClose = this.adapter.formatOrderQty(cmd.symbol, targetQty, refPrice);
      const safeQty =
        alignedClose > 0
          ? Math.min(alignedClose, actualQty)
          : cmd.targetExchange === 'OKX'
            ? Number(targetQty.toFixed(6))
            : targetQty;

      if (safeQty <= 0) {
        await this.postAck(cmd.commandId, {
          success: false,
          errorMsg: '平仓数量低于最小步长限制',
        });
        return;
      }

      try {
        const ok = await this.adapter.executeMainCloseOrder({
          symbol: cmd.symbol,
          side: cmd.positionSide,
          qty: safeQty,
          targetExchange: cmd.targetExchange,
          reduceOnly: cmd.reduceOnly ?? true,
          tagId: cmd.tagId,
          signalChannel: 'LIVE',
          scoutId: targetScoutId,
        });
        if (ok) {
          await this.postAck(cmd.commandId, {
            success: true,
            filledQty: safeQty,
          });
          this.schedulePostCloseReconcile();
        } else {
          const remainingQty = this.adapter.getMainAccountActualQty(
            cmd.symbol,
            cmd.positionSide,
            cmd.targetExchange
          );
          if (remainingQty <= 0) {
            await this.postAck(cmd.commandId, {
              success: true,
              filledQty: 0,
            });
            this.schedulePostCloseReconcile();
          } else {
            await this.postAck(cmd.commandId, {
              success: false,
              filledQty: 0,
              errorMsg: '主账号平仓下单失败',
            });
          }
        }
      } catch (err: any) {
        const errMsg = String(err?.message || '主账号实盘平仓异常');
        const remainingQty = this.adapter.getMainAccountActualQty(
          cmd.symbol,
          cmd.positionSide,
          cmd.targetExchange
        );
        if (
          remainingQty <= 0 ||
          /-2022|51023|51169|reduceonly|no position|position.*0|already closed|已归零|无持仓|不存在/i.test(errMsg)
        ) {
          await this.postAck(cmd.commandId, {
            success: true,
            filledQty: 0,
          });
          this.schedulePostCloseReconcile();
        } else {
          await this.postAck(cmd.commandId, {
            success: false,
            errorMsg: errMsg,
          });
        }
      }
      return;
    }

    if (cmd.action === 'HANDOFF_ANTI_LIQ') {
      if (!cmd.antiLiqProtected) {
        await this.postAck(cmd.commandId, {
          success: false,
          errorMsg: '未开通防爆仓保护模块，已阻止移交防爆仓队列',
        });
        return;
      }

      const resolvedScoutId = cmd.parentScoutId || cmd.scoutId;
      const matchedScout = copySignalStore
        .getState()
        .scouts.find((s) => s.id === resolvedScoutId || s.id === cmd.scoutId);

      const virtualSlot: VirtualPositionSlot = {
        slotId: cmd.slotId,
        scoutId: resolvedScoutId,
        scoutName: matchedScout?.name || cmd.scoutName,
        scoutRemark: normalizeScoutRemark(matchedScout?.remark),
        traderId: cmd.traderId,
        traderNickname: cmd.traderNickname,
        exchange: cmd.targetExchange,
        lotId: cmd.lotId,
        isolationKey: cmd.isolationKey,
        sourceOrderId: cmd.tagId || cmd.commandId,
        symbol: cmd.symbol,
        positionSide: cmd.positionSide,
        entryPrice: cmd.refPrice,
        exactQty: cmd.qty,
        initialNotionalUsdt: cmd.notionalUsdt,
        controlOwner: 'RESCUE_TAKEOVER',
        status: 'ACTIVE',
        rescueAddCount: 0,
        openedAt: cmd.createdAt || Date.now(),
        targetExchange: cmd.targetExchange,
      };
      this.adapter.handoffToAntiLiquidationEngine(virtualSlot);
      await this.postAck(cmd.commandId, { success: true });
    }
  }

  private async reconcileIfNeeded(activeSlots: ActiveSlotSummary[], force = false): Promise<void> {
    if (!this.adapter) return;
    const now = Date.now();
    if (!force && now - this.lastReconcileAt < RECONCILE_INTERVAL_MS) return;
    this.lastReconcileAt = now;

    const deduped = new Map<string, ActiveSlotSummary>();
    for (const s of activeSlots) {
      const key = `${String(s.symbol).toUpperCase()}_${s.positionSide}`;
      if (!deduped.has(key)) deduped.set(key, s);
    }

    const actualPositions: Array<{ symbol: string; positionSide: 'LONG' | 'SHORT'; amount: number }> = [];
    for (const item of deduped.values()) {
      const amt = this.adapter.getMainAccountActualQty(item.symbol, item.positionSide, item.exchange);
      actualPositions.push({
        symbol: item.symbol,
        positionSide: item.positionSide,
        amount: amt,
      });
    }

    const marginStatus = this.adapter.getMarginStatus();

    try {
      await this.fetchWithTimeout('/api/scout/live/reconcile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ actualPositions, marginStatus }),
      }, 6000);
    } catch {}
  }

  private async pollAndExecute(forceReconcile = false): Promise<void> {
    if (!this.adapter) return;
    if (!forceReconcile && isApiRateLimited(DISPATCH_QUEUE_SCOPE)) return;
    if (this.isPolling) {
      this.pendingImmediatePoll = true;
      if (forceReconcile) this.pendingForceReconcile = true;
      return;
    }
    this.isPolling = true;
    try {
      const resp = await this.fetchWithTimeout('/api/scout/live/dispatch-queue', undefined, 6000);
      if (resp.status === 429) {
        markApiRateLimited(DISPATCH_QUEUE_SCOPE, resp, 10000, 60000);
        return;
      }
      if (!resp.ok) return;
      clearApiRateLimit(DISPATCH_QUEUE_SCOPE);
      const data = await resp.json().catch(() => null);
      if (!data?.success) return;

      if (data.mainControl && typeof data.mainControl === 'object') {
        this.latestMainControl = data.mainControl as MainAccountControlSnapshot;
      }

      const commands: LiveDispatchCommandPayload[] = Array.isArray(data.commands) ? data.commands : [];
      // 按时间先后顺序执行挂起指令（最老的先执行）
      const ordered = [...commands].reverse();
      let executedAnyCommand = false;
      for (const cmd of ordered) {
        if (!cmd?.commandId || this.processingCommandIds.has(cmd.commandId)) continue;
        this.processingCommandIds.add(cmd.commandId);
        executedAnyCommand = true;
        try {
          await this.executeSingleCommand(cmd);
        } finally {
          this.processingCommandIds.delete(cmd.commandId);
        }
      }

      const activeSlots: ActiveSlotSummary[] = Array.isArray(data.activeSlots) ? data.activeSlots : [];
      this.activeSlotSymbols = new Set(
        activeSlots
          .map((s) => String(s?.symbol || '').trim().toUpperCase())
          .filter(Boolean)
      );
      this.hasConfirmedEmptyIdle =
        commands.length === 0 &&
        activeSlots.length === 0 &&
        !copySignalStore.getState().scouts.some((s) => s.enabled);
      await this.reconcileIfNeeded(activeSlots, forceReconcile || executedAnyCommand);
    } catch {
      // ignore transient network errors on background poll
    } finally {
      this.lastPollFinishedAt = Date.now();
      this.isPolling = false;
      if (this.pendingImmediatePoll && !isApiRateLimited(DISPATCH_QUEUE_SCOPE)) {
        this.pendingImmediatePoll = false;
        const shouldForce = this.pendingForceReconcile;
        this.pendingForceReconcile = false;
        void this.pollAndExecute(shouldForce);
      }
    }
  }
}

export const scoutLiveConsumer = new ScoutLiveConsumer();
