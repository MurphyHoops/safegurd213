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
import { VirtualPositionSlot } from './copySignalTypes';

interface MainAccountControlSnapshot {
  bufferMode: 'PERCENT' | 'FIXED_USDT';
  bufferValue: number;
  maxTotalSymbols: number;
  maxSingleSymbolCapitalUsdt: number;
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
  scoutName: string;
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

const POLL_INTERVAL_MS = 2500;
const RECONCILE_INTERVAL_MS = 10000;

class ScoutLiveConsumer {
  private adapter: MainAccountBridgeAdapter | null = null;
  private pollTimer: number | null = null;
  private isPolling = false;
  private processingCommandIds = new Set<string>();
  private lastReconcileAt = 0;
  private latestMainControl: MainAccountControlSnapshot | null = null;

  public registerAdapter(adapter: MainAccountBridgeAdapter): void {
    this.adapter = adapter;
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.pollTimer = window.setInterval(() => {
      void this.pollAndExecute();
    }, POLL_INTERVAL_MS);
    void this.pollAndExecute();
  }

  public stop(): void {
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.processingCommandIds.clear();
    this.isPolling = false;
  }

  private async postAck(
    commandId: string,
    payload: { success: boolean; filledQty?: number; avgPrice?: number; errorMsg?: string }
  ): Promise<void> {
    try {
      await fetch('/api/scout/live/dispatch-ack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ commandId, ...payload }),
      });
    } catch (err) {
      console.warn('[ScoutLiveConsumer] 提交指令回执失败:', err);
    }
  }

  private async executeSingleCommand(cmd: LiveDispatchCommandPayload): Promise<void> {
    if (!this.adapter) return;

    if (cmd.action === 'OPEN' || cmd.action === 'ADD') {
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
        });
        await this.postAck(cmd.commandId, {
          success: ok,
          filledQty: ok ? safeQty : 0,
          errorMsg: ok ? undefined : '主账号平仓下单失败',
        });
      } catch (err: any) {
        await this.postAck(cmd.commandId, {
          success: false,
          errorMsg: err?.message || '主账号实盘平仓异常',
        });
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

      const virtualSlot: VirtualPositionSlot = {
        slotId: cmd.slotId,
        scoutId: cmd.scoutId,
        scoutName: cmd.scoutName,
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

  private async reconcileIfNeeded(activeSlots: ActiveSlotSummary[]): Promise<void> {
    if (!this.adapter) return;
    const now = Date.now();
    if (now - this.lastReconcileAt < RECONCILE_INTERVAL_MS) return;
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
      await fetch('/api/scout/live/reconcile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ actualPositions, marginStatus }),
      });
    } catch {}
  }

  private async pollAndExecute(): Promise<void> {
    if (!this.adapter || this.isPolling) return;
    this.isPolling = true;
    try {
      const resp = await fetch('/api/scout/live/dispatch-queue');
      if (!resp.ok) return;
      const data = await resp.json().catch(() => null);
      if (!data?.success) return;

      if (data.mainControl && typeof data.mainControl === 'object') {
        this.latestMainControl = data.mainControl as MainAccountControlSnapshot;
      }

      const commands: LiveDispatchCommandPayload[] = Array.isArray(data.commands) ? data.commands : [];
      // 按时间先后顺序执行挂起指令（最老的先执行）
      const ordered = [...commands].reverse();
      for (const cmd of ordered) {
        if (!cmd?.commandId || this.processingCommandIds.has(cmd.commandId)) continue;
        this.processingCommandIds.add(cmd.commandId);
        try {
          await this.executeSingleCommand(cmd);
        } finally {
          this.processingCommandIds.delete(cmd.commandId);
        }
      }

      const activeSlots: ActiveSlotSummary[] = Array.isArray(data.activeSlots) ? data.activeSlots : [];
      await this.reconcileIfNeeded(activeSlots);
    } catch {
      // ignore transient network errors on background poll
    } finally {
      this.isPolling = false;
    }
  }
}

export const scoutLiveConsumer = new ScoutLiveConsumer();
