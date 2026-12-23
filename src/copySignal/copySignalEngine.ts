import { copySignalStore } from './copySignalStore';
import {
  buildScoutSymbolIsolationKey,
  FollowTargetConfig,
  formatScoutDisplayLabel,
  generateCopyLotId,
  getEffectiveSameSymbolMode,
  getEffectiveScoutCooperationMode,
  normalizeFollowTargets,
  normalizeScoutRemark,
  normalizeScoutSourceExchange,
  parseScoutTargetKey,
  resolveLockedMultiTraderScout,
  ScoutAccountBalance,
  ScoutAccountConfig,
  ScoutLeadInfo,
  VirtualPositionSlot,
} from './copySignalTypes';
import type {
  BackendMonitorTaskLike,
  WsLivePositionRecord,
} from '../realtime/dualExchangeWsClient';
import type { UnifiedRealtimeEvent } from '../realtime/realtimeWsTypes';
import { scoutRealtimeEventBus } from '../realtime/scoutRealtimeEventBus';
import {
  isMainScoutSignalSourceAllowed,
  isMainTargetScoutAllowed,
} from '../../components/scout/scoutOpenParamsStorage';

/**
 * 宿主系统适配器接口：请将现有主账号下单、价格缓存与防爆仓队列函数注入此处
 */
export interface MainAccountBridgeAdapter {
  /** 获取主账号某币种当前最新标记价格/市价 */
  getMarkPrice: (symbol: string) => number | undefined;
  /** 获取某币种 24H 成交额（USDT） */
  get24hVolumeUsdt: (symbol: string) => number | undefined;
  /** 获取主账号总可用保证金（USDT）与当前跟单已占保证金 */
  getMarginStatus: () => { totalMarginUsdt: number; usedCopyMarginUsdt: number };
  /** 获取主账号在交易所的实际持仓张数（用于平仓防溢出与外部平仓核销） */
  getMainAccountActualQty: (symbol: string, side: 'LONG' | 'SHORT', targetExchange?: 'BINANCE' | 'OKX') => number;
  /** 获取主账号持仓模式是否为双向持仓 */
  isMainAccountHedgeMode: () => Promise<boolean>;
  /** 获取主账号当前是否处于实盘模式（true=主账号实盘，false=主账号模拟） */
  isMainAccountLive?: () => boolean;
  /** 按交易所 stepSize 向下取整张数并校验 minNotional */
  formatOrderQty: (symbol: string, rawQty: number, price: number) => number;
  /** 主账号执行真实开仓（仅 LIVE 模式或 OKX 模拟盘模式调用） */
  executeMainOpenOrder: (params: {
    symbol: string;
    side: 'LONG' | 'SHORT';
    qty: number;
    targetNotionalUsdt?: number;
    sourceTag: 'COPY_SIGNAL';
    targetExchange?: 'BINANCE' | 'OKX';
    orderType?: 'MARKET' | 'LIMIT';
    marginMode?: 'CROSS' | 'ISOLATED';
    positionMode?: 'HEDGE';
    tagId?: string;
    signalChannel?: 'SIMULATION' | 'LIVE';
    scoutId?: string;
  }) => Promise<{ filledQty: number; avgPrice: number; targetExchange?: 'BINANCE' | 'OKX' }>;
  /** 主账号执行真实只减仓平仓（仅 LIVE 模式或 OKX 模拟盘模式调用） */
  executeMainCloseOrder: (params: {
    symbol: string;
    side: 'LONG' | 'SHORT';
    qty: number;
    targetExchange?: 'BINANCE' | 'OKX';
    reduceOnly?: boolean;
    tagId?: string;
    signalChannel?: 'SIMULATION' | 'LIVE';
    scoutId?: string;
  }) => Promise<boolean>;
  /** 将深度亏损的虚拟槽位单向移交至现有防爆仓/动态补仓队列 */
  handoffToAntiLiquidationEngine: (slot: VirtualPositionSlot) => void;
}

interface CopyWalletPosition {
  symbol: string;
  instId?: string;
  positionSide: 'LONG' | 'SHORT';
  positionAmt: number;
  contracts?: number;
  entryPrice: number;
  markPrice: number;
  unRealizedProfit: number;
  updateTime: number;
  source?: string;
  isPrivacyMasked?: boolean;
  plaintextRestoredFrom?: string;
}

class CopySignalEngine {
  private adapter: MainAccountBridgeAdapter | null = null;
  private isAdapterRegistered = false;
  private activeWatcherLocks: Set<string> = new Set();
  private pollTimers: Map<string, number> = new Map();
  private retryTimers: Map<string, number> = new Map();
  private rateLimitBackoffUntil: Map<string, number> = new Map();
  private pollingInFlight: Set<string> = new Set();
  private pendingDiffScouts: Set<string> = new Set();
  private immediateDiffTimers: Map<string, number> = new Map();
  private immediateReconcileTimer: number | null = null;
  private unsubscribeEventBus: (() => void) | null = null;
  private scoutPositionSnapshots: Map<string, Map<string, CopyWalletPosition>> = new Map();
  private monitorTimer: number | null = null;
  private closingSlotsInFlight: Set<string> = new Set();
  private leadMissingStreak: Map<string, number> = new Map();
  private lastLeadQtyMap: Map<string, number> = new Map();

  public registerAdapter(
    adapter: MainAccountBridgeAdapter,
    options?: { autoStartWatchers?: boolean }
  ): void {
    this.adapter = adapter;
    if (this.isAdapterRegistered) {
      return;
    }
    this.isAdapterRegistered = true;
    this.startRiskAndReconcileLoop();
    if (!this.unsubscribeEventBus) {
      this.unsubscribeEventBus = scoutRealtimeEventBus.subscribeEvents((evt) => {
        this.handleRealtimeEvent(evt);
      });
    }
    if (options?.autoStartWatchers !== false) {
      // 自动恢复已启用的侦察兵监听（幂等防重锁保护）
      const { scouts } = copySignalStore.getState();
      scouts.forEach((s) => {
        if (s.enabled && s.wsStatus !== 'CONNECTED' && s.wsStatus !== 'CONNECTING') {
          this.startScoutWatcher(s.id);
        }
      });
    }
  }

  private handleRealtimeEvent(evt: UnifiedRealtimeEvent): void {
    if (!this.adapter) return;
    if (evt.accountRole === 'SCOUT') {
      const targetScoutId = evt.parentScoutId || evt.scoutId;
      if (!targetScoutId) return;
      const scout = copySignalStore.getState().scouts.find((s) => s.id === targetScoutId);
      if (!scout || !scout.enabled) return;

      const now = Date.now();
      if (!scout.lastHeartbeat || now - scout.lastHeartbeat > 1500) {
        copySignalStore.updateScoutPatch(targetScoutId, {
          wsStatus: 'CONNECTED',
          lastHeartbeat: now,
        });
      }

      if (
        (evt.eventType === 'CLOSE' || evt.eventType === 'REDUCE') &&
        evt.symbol
      ) {
        const symUpper = evt.symbol.toUpperCase();
        const manualSlots = copySignalStore
          .getState()
          .slots.filter(
            (sl) =>
              sl.status === 'ACTIVE' &&
              sl.manualOpen &&
              sl.followCloseOnManual !== false &&
              parseScoutTargetKey(sl.scoutId).parentScoutId === targetScoutId &&
              sl.symbol.toUpperCase() === symUpper &&
              (!evt.positionSide || sl.positionSide === evt.positionSide) &&
              (!evt.traderId ||
                evt.traderId === 'DEFAULT' ||
                !sl.traderId ||
                sl.traderId === 'DEFAULT' ||
                sl.traderId === evt.traderId)
          );
        for (const mSlot of manualSlots) {
          const syntheticTarget = mSlot.traderId
            ? {
                targetId: `TRG_${mSlot.traderId}`,
                traderId: mSlot.traderId,
                nickname: mSlot.traderNickname || mSlot.traderId,
                exchange: mSlot.exchange || normalizeScoutSourceExchange(scout.lockedExchange || scout.exchange),
                connectionMode: 'HIDDEN_API' as const,
                isPositionPublic: true,
                status: 'ACTIVE' as const,
                addedAt: mSlot.openedAt,
              }
            : undefined;
          const refPrice =
            evt.price ||
            this.adapter.getMarkPrice(mSlot.symbol) ||
            mSlot.entryPrice;
          if (evt.eventType === 'CLOSE') {
            void this.onScoutCloseSignal(
              mSlot.scoutId,
              mSlot.symbol,
              mSlot.positionSide,
              refPrice,
              syntheticTarget
            );
          } else if (evt.eventType === 'REDUCE') {
            const prevQty = this.lastLeadQtyMap.get(mSlot.slotId) || 0;
            const newQty = Number(evt.positionAmt ?? 0);
            const dQty = Number(evt.deltaQty ?? 0);
            if (prevQty > 0) {
              const fraction =
                newQty > 0 && newQty < prevQty
                  ? Math.min(1, Math.max(0, (prevQty - newQty) / prevQty))
                  : dQty > 0
                    ? Math.min(1, Math.max(0, dQty / prevQty))
                    : 0;
              if (fraction > 0) {
                if (newQty > 0) {
                  this.lastLeadQtyMap.set(mSlot.slotId, newQty);
                } else if (dQty > 0) {
                  this.lastLeadQtyMap.set(mSlot.slotId, Math.max(0, prevQty - dQty));
                }
                void this.onScoutReduceSignal(
                  mSlot.scoutId,
                  mSlot.symbol,
                  mSlot.positionSide,
                  fraction,
                  refPrice,
                  syntheticTarget
                );
              }
            }
          }
        }
      }

      if (
        evt.eventType === 'OPEN' ||
        evt.eventType === 'ADD' ||
        evt.eventType === 'REDUCE' ||
        evt.eventType === 'CLOSE' ||
        evt.eventType === 'FILL' ||
        evt.eventType === 'RECONNECT_RECONCILE'
      ) {
        this.triggerImmediateDiffPoll(targetScoutId);
      }
      return;
    }

    if (
      evt.accountRole === 'MAIN_ACCOUNT' &&
      (evt.eventType === 'CLOSE' || evt.eventType === 'RECONNECT_RECONCILE')
    ) {
      if (this.immediateReconcileTimer !== null) return;
      this.immediateReconcileTimer = window.setTimeout(() => {
        this.immediateReconcileTimer = null;
        void this.runRiskAndReconcileOnce();
      }, 200);
    }
  }

  public triggerImmediateDiffPoll(scoutId: string): void {
    if (!this.adapter || !this.pollTimers.has(scoutId)) return;
    if (this.pollingInFlight.has(scoutId)) {
      this.pendingDiffScouts.add(scoutId);
      return;
    }
    if (this.immediateDiffTimers.has(scoutId)) return;
    this.immediateDiffTimers.set(scoutId, 1);
    queueMicrotask(() => {
      if (!this.immediateDiffTimers.has(scoutId)) return;
      this.immediateDiffTimers.delete(scoutId);
      void this.pollScoutPositionsDiff(scoutId);
    });
  }

  /**
   * 获取当前侦察兵的激活与仅平仓收尾目标列表
   */
  private getMonitorableTargets(scout: ScoutAccountConfig): FollowTargetConfig[] {
    const targets = normalizeFollowTargets(scout);
    return targets.filter((t) => t.status === 'ACTIVE' || t.status === 'DRAINING_CLOSE_ONLY');
  }

  private clearTargetSnapshot(scoutId: string, traderId?: string): void {
    if (traderId) {
      this.scoutPositionSnapshots.delete(`${scoutId}::${traderId}`);
      return;
    }
    this.scoutPositionSnapshots.delete(scoutId);
    for (const key of Array.from(this.scoutPositionSnapshots.keys())) {
      if (key.startsWith(`${scoutId}::`)) {
        this.scoutPositionSnapshots.delete(key);
      }
    }
  }

  /**
   * 启动单路侦察兵：幂等防重锁 -> 后端代理查询跟单钱包与持仓模式 -> 建立冷启动快照 -> 每 3 秒增量轮询对比
   */
  public async startScoutWatcher(scoutId: string): Promise<void> {
    const scout = copySignalStore.getState().scouts.find((s) => s.id === scoutId);
    if (!scout) return;
    const targets = this.getMonitorableTargets(scout);
    const hasPublicTarget = targets.some((t) => t.connectionMode === 'PUBLIC_DIRECT' && t.traderId);
    const hasHiddenCreds = Boolean((scout.apiKey || '').trim() && (scout.apiSecret || '').trim());
    if (scout.exchange === 'BINANCE_LEAD' || hasPublicTarget) {
      if (targets.length === 0 && !(scout.leadPortfolioId || '').trim()) return;
    } else if (!hasHiddenCreds) {
      return;
    }

    // 🔒 幂等防重锁：如果该 scoutId 已经在 CONNECTED 或 CONNECTING 状态中，或已有活跃轮询定时器，严禁重复执行冷启动快照！
    if (
      this.activeWatcherLocks.has(scoutId) ||
      this.pollTimers.has(scoutId) ||
      scout.wsStatus === 'CONNECTED' ||
      scout.wsStatus === 'CONNECTING'
    ) {
      return;
    }

    this.activeWatcherLocks.add(scoutId);
    copySignalStore.updateScoutPatch(scoutId, {
      enabled: true,
      wsStatus: 'CONNECTING',
      errorMsg: undefined,
    });

    try {
      const effectiveTargets: Array<FollowTargetConfig | undefined> =
        targets.length > 0 ? targets : [undefined];
      const aggregatedPositions: CopyWalletPosition[] = [];
      const baselineKeys: string[] = [];
      let latestLeadInfo: ScoutLeadInfo | undefined;
      let latestOkxTrace: string[] | undefined;
      let latestBalance: ScoutAccountBalance | null = null;
      let latestWarning: string | undefined;

      for (const target of effectiveTargets) {
        const initResult = await this.fetchCopyWalletPositionsViaProxy(scout, target);

        if (this.adapter && typeof initResult.dualSidePosition === 'boolean') {
          const mainHedgeMode = await this.adapter.isMainAccountHedgeMode();
          if (initResult.dualSidePosition !== mainHedgeMode) {
            throw new Error(
              `持仓模式冲突：侦察兵为${initResult.dualSidePosition ? '双向' : '单向'}，主账号为${mainHedgeMode ? '双向' : '单向'}，请先在交易所统一`
            );
          }
        }

        const existingPositions = initResult.positions;
        const snapshotMap = new Map<string, CopyWalletPosition>();
        const targetKey = target ? `${scoutId}::${target.traderId}` : scoutId;

        for (const pos of existingPositions) {
          const key = `${pos.symbol}_${pos.positionSide}`;
          snapshotMap.set(key, pos);
          baselineKeys.push(`${targetKey}_${pos.symbol}_${pos.positionSide}`);
          aggregatedPositions.push(pos);
        }

        this.scoutPositionSnapshots.set(targetKey, snapshotMap);
        if (initResult.leadInfo) latestLeadInfo = initResult.leadInfo;
        if (initResult.okxProbeTrace) latestOkxTrace = initResult.okxProbeTrace;
        if (initResult.accountBalance) latestBalance = initResult.accountBalance;
        if (initResult.warning) latestWarning = initResult.warning;
      }

      copySignalStore.setBaselineIgnoredKeys(scout.id, baselineKeys);

      const posSummary =
        aggregatedPositions.length > 0
          ? ` [${aggregatedPositions.map((p) => `${p.symbol} ${p.positionSide} (${p.positionAmt})`).join(', ')}]`
          : '';

      copySignalStore.appendLog({
        scoutId: scout.id,
        scoutName: scout.name,
        scoutRemark: normalizeScoutRemark(scout.remark),
        symbol: 'SYSTEM',
        side: 'LONG',
        action: '冷启动快照完成',
        detail: `已登记 ${aggregatedPositions.length} 个历史存量持仓（覆盖 ${effectiveTargets.length} 路带单源）为基准免疫状态${posSummary}`,
        level: 'INFO',
      });

      copySignalStore.updateScoutPatch(scoutId, {
        enabled: true,
        wsStatus: 'CONNECTED',
        lastHeartbeat: Date.now(),
        errorMsg: latestWarning,
        detectedPositions: aggregatedPositions,
        ...(latestLeadInfo ? { leadInfo: latestLeadInfo } : {}),
        ...(latestOkxTrace ? { okxProbeTrace: latestOkxTrace } : {}),
        ...(latestBalance ? { accountBalance: latestBalance } : {}),
      });

      // 3. 启动每 3 秒一次的后端跟单钱包持仓增量对比轮询
      const timer = window.setInterval(() => {
        this.pollScoutPositionsDiff(scoutId).catch((err) => {
          console.warn(`[CopySignalEngine] 侦察兵 ${scoutId} 增量轮询异常:`, err);
        });
      }, 3000);
      this.pollTimers.set(scoutId, timer);
    } catch (err: any) {
      this.activeWatcherLocks.delete(scoutId);
      const errMsg = err?.message || '启动监听失败';
      const isRateLimit429 =
        errMsg.includes('429') ||
        errMsg.includes('50011') ||
        errMsg.toLowerCase().includes('too many requests') ||
        errMsg.includes('频控');

      if (isRateLimit429) {
        const retryMsg = '触发 HTTP 429 频控，5 秒后自动退避重连...';
        copySignalStore.updateScoutPatch(scoutId, {
          enabled: true,
          wsStatus: 'ERROR',
          errorMsg: retryMsg,
          ...(Array.isArray(err?.okxProbeTrace) ? { okxProbeTrace: err.okxProbeTrace } : {}),
        });
        copySignalStore.appendLog({
          scoutId: scout.id,
          scoutName: scout.name,
          scoutRemark: normalizeScoutRemark(scout.remark),
          symbol: 'SYSTEM',
          side: 'LONG',
          action: '429自动退避重连',
          detail: retryMsg,
          level: 'WARN',
        });
        const existingRetry = this.retryTimers.get(scoutId);
        if (existingRetry) window.clearTimeout(existingRetry);
        const retryId = window.setTimeout(() => {
          this.retryTimers.delete(scoutId);
          const latest = copySignalStore.getState().scouts.find((s) => s.id === scoutId);
          if (latest && latest.enabled) {
            this.startScoutWatcher(scoutId);
          }
        }, 5000);
        this.retryTimers.set(scoutId, retryId);
        return;
      }

      const isAuthOrIpError =
        errMsg.includes('-2015') ||
        errMsg.includes('权限或 IP 受限') ||
        errMsg.includes('欧易 API 校验失败') ||
        errMsg.includes('缺少欧易') ||
        /\b50\d{3}\b/.test(errMsg) ||
        errMsg.includes('Passphrase');
      copySignalStore.updateScoutPatch(scoutId, {
        enabled: isAuthOrIpError ? false : undefined,
        wsStatus: 'ERROR',
        errorMsg: errMsg,
        ...(Array.isArray(err?.okxProbeTrace) ? { okxProbeTrace: err.okxProbeTrace } : {}),
      });
      copySignalStore.appendLog({
        scoutId: scout.id,
        scoutName: scout.name,
        scoutRemark: normalizeScoutRemark(scout.remark),
        symbol: 'SYSTEM',
        side: 'LONG',
        action: '监听启动阻断',
        detail: errMsg,
        level: 'ERROR',
      });
    }
  }

  public stopScoutWatcher(scoutId: string, markDisabled = true): void {
    this.activeWatcherLocks.delete(scoutId);
    this.pollingInFlight.delete(scoutId);
    this.pendingDiffScouts.delete(scoutId);
    this.rateLimitBackoffUntil.delete(scoutId);
    const diffTimer = this.immediateDiffTimers.get(scoutId);
    if (diffTimer) {
      window.clearTimeout(diffTimer);
      this.immediateDiffTimers.delete(scoutId);
    }
    const retryTimer = this.retryTimers.get(scoutId);
    if (retryTimer) {
      window.clearTimeout(retryTimer);
      this.retryTimers.delete(scoutId);
    }
    const timer = this.pollTimers.get(scoutId);
    if (timer) {
      window.clearInterval(timer);
      this.pollTimers.delete(scoutId);
    }
    this.clearTargetSnapshot(scoutId);
    copySignalStore.updateScoutPatch(
      scoutId,
      markDisabled
        ? { enabled: false, wsStatus: 'DISCONNECTED', errorMsg: undefined }
        : { wsStatus: 'DISCONNECTED' }
    );
  }

  public invalidateTargetSnapshotCache(scoutId: string, traderId?: string): void {
    this.clearTargetSnapshot(scoutId, traderId);
  }

  /**
   * 每 3 秒通过后端代理拉取同平台多带单持仓并做独立增量对比
   */
  private async pollScoutPositionsDiff(scoutId: string): Promise<void> {
    if (this.pollingInFlight.has(scoutId)) return;
    const backoffUntil = this.rateLimitBackoffUntil.get(scoutId) || 0;
    if (Date.now() < backoffUntil) return;

    const scout = copySignalStore.getState().scouts.find((s) => s.id === scoutId);
    if (!scout || !scout.enabled) {
      this.stopScoutWatcher(scoutId, false);
      return;
    }

    this.pollingInFlight.add(scoutId);
    try {
      const targets = this.getMonitorableTargets(scout);
      const effectiveTargets: Array<FollowTargetConfig | undefined> =
        targets.length > 0 ? targets : [undefined];
      const aggregatedPositions: CopyWalletPosition[] = [];
      let latestLeadInfo: ScoutLeadInfo | undefined;
      let latestOkxTrace: string[] | undefined;
      let latestBalance: ScoutAccountBalance | null = null;
      let latestWarning: string | undefined;

      for (const target of effectiveTargets) {
        const res = await this.fetchCopyWalletPositionsViaProxy(scout, target);
        this.rateLimitBackoffUntil.delete(scoutId);
        if (res.leadInfo) latestLeadInfo = res.leadInfo;
        if (res.okxProbeTrace) latestOkxTrace = res.okxProbeTrace;
        if (res.accountBalance) latestBalance = res.accountBalance;
        if (res.warning) latestWarning = res.warning;

        const targetKey = target ? `${scoutId}::${target.traderId}` : scoutId;
        const isFirstTargetInit = !this.scoutPositionSnapshots.has(targetKey);
        const prevMap =
          this.scoutPositionSnapshots.get(targetKey) || new Map<string, CopyWalletPosition>();
        const nextMap = new Map<string, CopyWalletPosition>();

        for (const pos of res.positions) {
          const key = `${pos.symbol}_${pos.positionSide}`;
          nextMap.set(key, pos);
          aggregatedPositions.push(pos);
        }

        if (isFirstTargetInit) {
          // 首次挂载的新增同平台带单员，只建基准快照不追历史老仓
          this.scoutPositionSnapshots.set(targetKey, nextMap);
          continue;
        }

        const isDrainingCloseOnly = target?.status === 'DRAINING_CLOSE_ONLY';

        // 1. 检测新增持仓或加仓 -> 触发 onScoutOpenSignal（DRAINING_CLOSE_ONLY 仅盯平仓，禁止新开/加仓）
        if (!isDrainingCloseOnly) {
          for (const [key, currPos] of nextMap.entries()) {
            if (currPos.isPrivacyMasked || String(currPos.symbol || '').startsWith('PRIVACY_')) {
              continue;
            }
            const prevPos = prevMap.get(key);
            if (!prevPos) {
              const syntheticOrderId = `COPY_OPEN_${target?.traderId || 'DEF'}_${currPos.symbol}_${currPos.positionSide}_${currPos.updateTime || Date.now()}`;
              await this.onScoutOpenSignal(
                scoutId,
                currPos.symbol,
                currPos.positionSide,
                currPos.entryPrice || currPos.markPrice,
                syntheticOrderId,
                currPos,
                target
              );
            } else if (currPos.positionAmt > prevPos.positionAmt * 1.001) {
              const syntheticOrderId = `COPY_ADD_${target?.traderId || 'DEF'}_${currPos.symbol}_${currPos.positionSide}_${currPos.positionAmt}_${currPos.updateTime || Date.now()}`;
              await this.onScoutOpenSignal(
                scoutId,
                currPos.symbol,
                currPos.positionSide,
                currPos.entryPrice || currPos.markPrice,
                syntheticOrderId,
                currPos,
                target
              );
            }
          }
        }

        // 2. 检测减仓或持仓归零 -> 分别触发带单员专属减仓或平仓信号
        for (const [key, prevPos] of prevMap.entries()) {
          if (prevPos.isPrivacyMasked || String(prevPos.symbol || '').startsWith('PRIVACY_')) {
            continue;
          }
          const currPos = nextMap.get(key);
          if (!currPos || currPos.positionAmt <= 0) {
            const closeRefPrice =
              this.adapter?.getMarkPrice(prevPos.symbol) || prevPos.markPrice || prevPos.entryPrice;
            await this.onScoutCloseSignal(
              scoutId,
              prevPos.symbol,
              prevPos.positionSide,
              closeRefPrice,
              target
            );
          } else if (currPos.positionAmt < prevPos.positionAmt * 0.995) {
            const reduceFraction = Math.min(
              1,
              Math.max(0, (prevPos.positionAmt - currPos.positionAmt) / prevPos.positionAmt)
            );
            const closeRefPrice =
              this.adapter?.getMarkPrice(prevPos.symbol) ||
              currPos.markPrice ||
              prevPos.markPrice ||
              prevPos.entryPrice;
            await this.onScoutReduceSignal(
              scoutId,
              prevPos.symbol,
              prevPos.positionSide,
              reduceFraction,
              closeRefPrice,
              target
            );
          }
        }

        this.scoutPositionSnapshots.set(targetKey, nextMap);
      }

      copySignalStore.updateScoutPatch(scoutId, {
        wsStatus: 'CONNECTED',
        lastHeartbeat: Date.now(),
        errorMsg: latestWarning,
        detectedPositions: aggregatedPositions,
        ...(latestLeadInfo ? { leadInfo: latestLeadInfo } : {}),
        ...(latestOkxTrace ? { okxProbeTrace: latestOkxTrace } : {}),
        ...(latestBalance ? { accountBalance: latestBalance } : {}),
      });
    } catch (err: any) {
      const errMsg = err?.message || '跟单钱包持仓轮询异常';
      const isRateLimit429 =
        errMsg.includes('429') ||
        errMsg.includes('50011') ||
        errMsg.toLowerCase().includes('too many requests') ||
        errMsg.includes('频控');

      if (isRateLimit429) {
        this.rateLimitBackoffUntil.set(scoutId, Date.now() + 5000);
        copySignalStore.updateScoutPatch(scoutId, {
          errorMsg: '触发 HTTP 429 频控，已自动延迟 5 秒后重试轮询...',
          ...(Array.isArray(err?.okxProbeTrace) ? { okxProbeTrace: err.okxProbeTrace } : {}),
        });
      } else {
        copySignalStore.updateScoutPatch(scoutId, {
          errorMsg: errMsg,
          ...(Array.isArray(err?.okxProbeTrace) ? { okxProbeTrace: err.okxProbeTrace } : {}),
        });
      }
    } finally {
      this.pollingInFlight.delete(scoutId);
      if (this.pendingDiffScouts.has(scoutId)) {
        this.pendingDiffScouts.delete(scoutId);
        void this.pollScoutPositionsDiff(scoutId);
      }
    }
  }

  private resolveTargetOrderParams(
    scout: ScoutAccountConfig,
    signalPos: CopyWalletPosition,
    currentPrice: number
  ): { blocked: boolean; reason?: string; targetNotionalUsdt: number; rawTargetQty: number } {
    const mode = scout.sizingMode || 'FIXED_NOTIONAL';
    const maxCap = Math.max(10, Number(scout.maxNotionalUsdt || 500));
    const minPolicy = scout.minNotionalPolicy || 'SKIP';

    if (mode === 'FIXED_NOTIONAL') {
      const fixedUsdt = Math.max(5, Number(scout.notionalUsdt || 100));
      return {
        blocked: false,
        targetNotionalUsdt: fixedUsdt,
        rawTargetQty: fixedUsdt / currentPrice,
      };
    }

    // 1:1 镜像 或 按比例缩放（基于标准化后的信号源真实币数）
    const ratio = mode === 'MIRROR_1_TO_1' ? 1.0 : Math.max(0.01, Number(scout.sizeRatio || 1.0));
    let targetQty = Math.abs(signalPos.positionAmt) * ratio;
    let targetUsdt = targetQty * currentPrice;

    // 安全护栏 1：单笔最大名义价值熔断封顶
    if (targetUsdt > maxCap) {
      targetUsdt = maxCap;
      targetQty = maxCap / currentPrice;
    }

    // 安全护栏 2：低于交易所最小起投额（统一按 6 USDT 基准兜底，具体步长由下单路由二次对齐）
    const minFloorUsdt = 6;
    if (targetUsdt < minFloorUsdt) {
      if (minPolicy === 'PAD_TO_MIN') {
        targetUsdt = Math.max(10, Number(scout.notionalUsdt || 10));
        targetQty = targetUsdt / currentPrice;
      } else {
        return {
          blocked: true,
          reason: `按${mode === 'MIRROR_1_TO_1' ? '1:1' : ratio + 'x比例'}折算名义价值仅 ${targetUsdt.toFixed(2)} USDT，低于最小起投门槛，已按策略跳过`,
          targetNotionalUsdt: targetUsdt,
          rawTargetQty: targetQty,
        };
      }
    }

    return {
      blocked: false,
      targetNotionalUsdt: targetUsdt,
      rawTargetQty: targetQty,
    };
  }

  /**
   * 侦察兵触发【开仓】信号处理链路（支持同币种多带单员独立开平仓 / 仅开首位隔离）
   */
  private async onScoutOpenSignal(
    scoutId: string,
    symbol: string,
    side: 'LONG' | 'SHORT',
    scoutAvgPrice: number,
    orderId: string,
    signalPos: CopyWalletPosition,
    target?: FollowTargetConfig
  ): Promise<void> {
    const state = copySignalStore.getState();
    const scout = state.scouts.find((s) => s.id === scoutId);
    if (!scout || !scout.enabled || !this.adapter) return;
    if (target?.status === 'DRAINING_CLOSE_ONLY' || target?.status === 'PAUSED') return;

    const { globalConfig } = state;
    const traderId = target?.traderId || scout.leadTraderId || scout.leadPortfolioId || 'DEFAULT';
    const traderNickname = target?.nickname || scout.leadTraderName || traderId;
    const sourceExchange =
      target?.exchange || normalizeScoutSourceExchange(scout.lockedExchange || scout.exchange);
    const isolationKey = buildScoutSymbolIsolationKey(scout.id, sourceExchange, traderId, symbol);
    const sameSymbolMode = getEffectiveSameSymbolMode(scout.sameSymbolMultiTraderMode);

    // 0. 主账号实盘多侦察兵协同门禁：MULTI_TRADER_SINGLE_SCOUT 下仅放行默认锁定的首位多带单侦察兵开仓
    if (
      globalConfig.runMode === 'LIVE' &&
      getEffectiveScoutCooperationMode(globalConfig.scoutCooperationMode) ===
        'MULTI_TRADER_SINGLE_SCOUT'
    ) {
      const lockedInfo = resolveLockedMultiTraderScout(state.scouts);
      if (!lockedInfo.lockedScoutId || scoutId !== lockedInfo.lockedScoutId) {
        const lockedLabel = lockedInfo.lockedScout
          ? formatScoutDisplayLabel(lockedInfo.lockedScout)
          : '';
        copySignalStore.appendLog({
          scoutId: scout.id,
          scoutName: scout.name,
          scoutRemark: normalizeScoutRemark(scout.remark),
          traderId,
          traderNickname,
          isolationKey,
          symbol,
          side,
          action: '多带单单兵协同拦截',
          detail: lockedLabel
            ? `已默认锁定首位多带单侦察兵「${lockedLabel}」，拦截其他侦察兵开仓（防主账号同币重开）`
            : '当前已选多带单单侦察模式但暂无多带单侦察兵，已拦截主账号新开仓',
          level: 'WARN',
        });
        return;
      }
    }

    // 1. 黑名单与流动性过滤
    if (globalConfig.symbolBlacklist.includes(symbol.toUpperCase())) {
      copySignalStore.appendLog({
        scoutId: scout.id,
        scoutName: scout.name,
        scoutRemark: normalizeScoutRemark(scout.remark),
        traderId,
        traderNickname,
        isolationKey,
        symbol,
        side,
        action: '开仓已拦截',
        detail: '命中全局币种黑名单',
        level: 'WARN',
      });
      return;
    }

    const vol24h = this.adapter.get24hVolumeUsdt(symbol);
    if (vol24h !== undefined && vol24h < globalConfig.min24hVolumeUsdt) {
      copySignalStore.appendLog({
        scoutId: scout.id,
        scoutName: scout.name,
        scoutRemark: normalizeScoutRemark(scout.remark),
        traderId,
        traderNickname,
        isolationKey,
        symbol,
        side,
        action: '开仓已拦截',
        detail: `24H成交额(${(vol24h / 1e6).toFixed(1)}M)低于门槛`,
        level: 'WARN',
      });
      return;
    }

    // 1b. 同币种多带单员策略校验（ALL_INDEPENDENT 默认放行各带单员独立开平；FIRST_ONLY 锁定首位）
    if (sameSymbolMode === 'FIRST_ONLY') {
      const otherTraderActive = state.slots.find(
        (sl) =>
          sl.scoutId === scoutId &&
          sl.symbol === symbol &&
          sl.status === 'ACTIVE' &&
          (sl.traderId || 'DEFAULT') !== traderId
      );
      if (otherTraderActive) {
        copySignalStore.appendLog({
          scoutId: scout.id,
          scoutName: scout.name,
          scoutRemark: normalizeScoutRemark(scout.remark),
          traderId,
          traderNickname,
          isolationKey,
          symbol,
          side,
          action: '同币仅开首位拦截',
          detail: `${symbol} 已由首位带单员「${
            otherTraderActive.traderNickname || otherTraderActive.traderId || '首位'
          }」开仓持有，跳过「${traderNickname}」跟单`,
          level: 'INFO',
        });
        return;
      }
    }

    // 2. 同带单员同币种防叠加校验（仅跟首单，按归属带单员隔离校验）
    if (scout.onlyFirstEntryPerSymbol) {
      const hasActiveSame = state.slots.some(
        (sl) =>
          sl.scoutId === scoutId &&
          sl.symbol === symbol &&
          sl.positionSide === side &&
          sl.status === 'ACTIVE' &&
          (!sl.traderId || sl.traderId === traderId)
      );
      if (hasActiveSame) {
        copySignalStore.appendLog({
          scoutId: scout.id,
          scoutName: scout.name,
          scoutRemark: normalizeScoutRemark(scout.remark),
          traderId,
          traderNickname,
          isolationKey,
          symbol,
          side,
          action: '重复加仓拦截',
          detail: `已开启「同币种仅跟首单」，跳过「${traderNickname}」的后续加仓`,
          level: 'INFO',
        });
        return;
      }
    }

    // 3. 全局总保证金安全垫检查
    const marginInfo = this.adapter.getMarginStatus();
    if (
      marginInfo.totalMarginUsdt > 0 &&
      (marginInfo.usedCopyMarginUsdt / marginInfo.totalMarginUsdt) * 100 >=
        globalConfig.maxTotalMarginPct
    ) {
      copySignalStore.appendLog({
        scoutId: scout.id,
        scoutName: scout.name,
        scoutRemark: normalizeScoutRemark(scout.remark),
        symbol,
        side,
        action: '资金上限拦截',
        detail: `跟单占用保证金已达 ${globalConfig.maxTotalMarginPct}% 全局上限`,
        level: 'WARN',
      });
      return;
    }

    // 4. 滑点熔断保护
    const currentPrice = this.adapter.getMarkPrice(symbol) || scoutAvgPrice;
    const slippagePct =
      scoutAvgPrice > 0 ? (Math.abs(currentPrice - scoutAvgPrice) / scoutAvgPrice) * 100 : 0;
    if (slippagePct > scout.maxSlippagePct) {
      copySignalStore.appendLog({
        scoutId: scout.id,
        scoutName: scout.name,
        scoutRemark: normalizeScoutRemark(scout.remark),
        symbol,
        side,
        action: '滑点熔断跳过',
        detail: `侦察兵价 ${scoutAvgPrice} vs 当前价 ${currentPrice}，滑点 ${slippagePct.toFixed(2)}% > ${scout.maxSlippagePct}%`,
        level: 'WARN',
      });
      return;
    }

    // 5. 三模式定仓计算引擎（固定名义价值 / 1:1 镜像 / 按比例缩放 + 封顶与低额护栏）
    if (!currentPrice || currentPrice <= 0) {
      copySignalStore.appendLog({
        scoutId: scout.id,
        scoutName: scout.name,
        scoutRemark: normalizeScoutRemark(scout.remark),
        symbol,
        side,
        action: '价格异常跳过',
        detail: `无法获取 ${symbol} 有效实时市价`,
        level: 'WARN',
      });
      return;
    }

    const sizingResult = this.resolveTargetOrderParams(scout, signalPos, currentPrice);
    if (sizingResult.blocked) {
      copySignalStore.appendLog({
        scoutId: scout.id,
        scoutName: scout.name,
        scoutRemark: normalizeScoutRemark(scout.remark),
        symbol,
        side,
        action: '定仓阈值跳过',
        detail: sizingResult.reason || '低于最小起投门槛，已按策略跳过',
        level: 'INFO',
      });
      return;
    }

    const explicitTargetExchange =
      scout.targetExchange === 'BINANCE' || scout.targetExchange === 'OKX'
        ? scout.targetExchange
        : undefined;

    const alignedQty = this.adapter.formatOrderQty(symbol, sizingResult.rawTargetQty, currentPrice);
    const exactQty =
      alignedQty > 0
        ? alignedQty
        : explicitTargetExchange === 'OKX'
        ? Number(sizingResult.rawTargetQty.toFixed(6))
        : 0;

    if (exactQty <= 0) {
      copySignalStore.appendLog({
        scoutId: scout.id,
        scoutName: scout.name,
        scoutRemark: normalizeScoutRemark(scout.remark),
        symbol,
        side,
        action: '精度/最小额不足',
        detail: `折算名义价值 ${sizingResult.targetNotionalUsdt.toFixed(2)}U 换算张数低于交易所最小限制`,
        level: 'ERROR',
      });
      return;
    }

    // 6. 分模式执行（并受主账号「侦察兵信号源」二选一互斥门禁 + 「指定单带单侦察兵」白名单严格过滤）
    let finalQty = exactQty;
    let finalPrice = currentPrice;
    let resolvedSlotExchange: 'BINANCE' | 'OKX' | undefined = explicitTargetExchange;
    const autoSignalChannel: 'SIMULATION' | 'LIVE' =
      globalConfig.runMode === 'LIVE' ? 'LIVE' : 'SIMULATION';
    const mainModeForScoutFilter: 'SIMULATION' | 'LIVE' = this.adapter.isMainAccountLive?.()
      ? 'LIVE'
      : 'SIMULATION';
    if (!isMainTargetScoutAllowed(mainModeForScoutFilter, scout.id)) {
      copySignalStore.appendLog({
        scoutId: scout.id,
        scoutName: scout.name,
        scoutRemark: normalizeScoutRemark(scout.remark),
        symbol,
        side,
        action: '指定侦察兵过滤忽略',
        detail: `主账号${mainModeForScoutFilter === 'LIVE' ? '实盘' : '模拟'}已限定仅跟随勾选的单带单侦察兵，已跳过「${formatScoutDisplayLabel(scout)}」（未暂停该侦察兵）`,
        level: 'INFO',
      });
      return;
    }
    const autoSignalAllowed = isMainScoutSignalSourceAllowed(autoSignalChannel);

    if (autoSignalAllowed) {
      try {
        const res = await this.adapter.executeMainOpenOrder({
          symbol,
          side,
          qty: exactQty,
          targetNotionalUsdt: sizingResult.targetNotionalUsdt,
          sourceTag: 'COPY_SIGNAL',
          targetExchange: explicitTargetExchange,
          signalChannel: autoSignalChannel,
          scoutId: scout.id,
        });
        finalQty = res.filledQty;
        finalPrice = res.avgPrice;
        if (res.targetExchange) {
          resolvedSlotExchange = res.targetExchange;
        }
      } catch (openErr: any) {
        copySignalStore.appendLog({
          scoutId: scout.id,
          scoutName: scout.name,
          scoutRemark: normalizeScoutRemark(scout.remark),
          symbol,
          side,
          action: autoSignalChannel === 'LIVE' ? '实盘映射开仓失败' : '模拟信号映射开仓失败',
          detail: openErr?.message || '主账号开仓失败或被风控拦截，已取消建立虚拟槽位',
          level: 'ERROR',
        });
        return;
      }
    } else if (autoSignalChannel === 'LIVE') {
      copySignalStore.appendLog({
        scoutId: scout.id,
        scoutName: scout.name,
        scoutRemark: normalizeScoutRemark(scout.remark),
        symbol,
        side,
        action: '信号源互斥忽略',
        detail: '主账号信号源已锁定为「仅侦察兵模拟数据」，已忽略实盘通道开仓信号',
        level: 'INFO',
      });
      return;
    }

    const initialOwner =
      scout.exitStrategy === 'RESCUE_ONLY' ? 'RESCUE_TAKEOVER' : 'SCOUT_CONTROL';

    const lotId = generateCopyLotId('VSLOT');
    const newSlot: VirtualPositionSlot = {
      slotId: `SLOT_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      scoutId: scout.id,
      scoutName: scout.name,
      scoutRemark: normalizeScoutRemark(scout.remark),
      traderId,
      traderNickname,
      exchange: sourceExchange,
      lotId,
      isolationKey,
      sourceOrderId: orderId,
      symbol,
      positionSide: side,
      entryPrice: finalPrice,
      exactQty: finalQty,
      initialNotionalUsdt: finalQty * finalPrice,
      controlOwner: initialOwner,
      status: 'ACTIVE',
      rescueAddCount: 0,
      openedAt: Date.now(),
      targetExchange: resolvedSlotExchange,
      runMode: autoSignalChannel,
    };

    copySignalStore.addSlot(newSlot);

    if (initialOwner === 'RESCUE_TAKEOVER') {
      this.adapter.handoffToAntiLiquidationEngine(newSlot);
    }

    copySignalStore.appendLog({
      scoutId: scout.id,
      scoutName: scout.name,
      scoutRemark: normalizeScoutRemark(scout.remark),
      traderId,
      traderNickname,
      lotId,
      isolationKey,
      symbol,
      side,
      action: globalConfig.runMode === 'LIVE' ? '实盘映射开仓成功' : '模拟映射开仓成功',
      detail: `[${traderNickname} · ${lotId}] 均价 ${finalPrice}，专属张数 ${finalQty}（约 ${(finalQty * finalPrice).toFixed(1)}U），滑点 ${slippagePct.toFixed(2)}%`,
      level: 'SUCCESS',
    });
  }

  /**
   * 3 区全景面板：手动补充开仓（支持按系统默认数量或自定义 USDT/币数量）
   * 建仓后自动接入后续带单员减仓/平仓联动 + 防爆仓风控移交
   */
  public async executeManualOpenFromPanorama(params: {
    parentScoutId: string;
    scoutId: string;
    scoutName: string;
    traderId?: string;
    traderNickname?: string;
    exchange: 'BINANCE' | 'OKX';
    symbol: string;
    positionSide: 'LONG' | 'SHORT';
    runMode: 'SIMULATION' | 'LIVE';
    leadEntryPrice: number;
    livePrice: number;
    leadPositionAmt: number;
    qtyMode: 'NORMAL' | 'CUSTOM_USDT' | 'CUSTOM_QTY';
    customValue?: number;
    sizingMode?: 'FIXED_NOTIONAL' | 'PROPORTIONAL';
    fixedMarginUsdt?: number;
    sizeRatio?: number;
    maxTotalCapitalUsdt?: number;
  }): Promise<{ ok: boolean; message: string; slot?: VirtualPositionSlot; runMode: 'SIMULATION' | 'LIVE' }> {
    const state = copySignalStore.getState();
    const scout = state.scouts.find((s) => s.id === params.parentScoutId);
    if (!scout) {
      return { ok: false, message: '未找到对应的侦察兵配置，无法手动开仓', runMode: params.runMode };
    }
    if (String(params.symbol || '').startsWith('PRIVACY_')) {
      return {
        ok: false,
        message: '带单员开启了隐私隐藏，未公开具体币种，暂不支持手动跟单开仓',
        runMode: params.runMode,
      };
    }
    if (!this.adapter) {
      return { ok: false, message: '交易执行适配器尚未就绪，请稍后重试', runMode: params.runMode };
    }

    const effectiveRunMode: 'SIMULATION' | 'LIVE' =
      params.runMode === 'LIVE' || state.globalConfig.runMode === 'LIVE' ? 'LIVE' : 'SIMULATION';
    const currentPrice =
      this.adapter.getMarkPrice(params.symbol) || params.livePrice || params.leadEntryPrice;
    if (!currentPrice || currentPrice <= 0) {
      return {
        ok: false,
        message: `无法获取 ${params.symbol} 有效实时现价，已取消开仓`,
        runMode: effectiveRunMode,
      };
    }

    let rawTargetQty = 0;
    let targetNotionalUsdt = 0;
    if (params.qtyMode === 'CUSTOM_USDT') {
      const usdtVal = Number(params.customValue || 0);
      if (!Number.isFinite(usdtVal) || usdtVal < 5) {
        return {
          ok: false,
          message: '自定义开仓金额需不低于 5 USDT',
          runMode: effectiveRunMode,
        };
      }
      targetNotionalUsdt = usdtVal;
      rawTargetQty = usdtVal / currentPrice;
    } else if (params.qtyMode === 'CUSTOM_QTY') {
      const coinQty = Number(params.customValue || 0);
      if (!Number.isFinite(coinQty) || coinQty <= 0) {
        return {
          ok: false,
          message: '请输入有效的手动开仓币数量（大于 0）',
          runMode: effectiveRunMode,
        };
      }
      rawTargetQty = coinQty;
      targetNotionalUsdt = coinQty * currentPrice;
    } else {
      const mode = params.sizingMode || scout.sizingMode || 'FIXED_NOTIONAL';
      const maxCap = Math.max(10, Number(params.maxTotalCapitalUsdt || scout.maxNotionalUsdt || 500));
      if (mode === 'PROPORTIONAL' && params.leadPositionAmt > 0) {
        const ratio = Math.max(0.01, Number(params.sizeRatio || scout.sizeRatio || 1));
        rawTargetQty = Math.abs(params.leadPositionAmt) * ratio;
        targetNotionalUsdt = rawTargetQty * currentPrice;
        if (targetNotionalUsdt > maxCap) {
          targetNotionalUsdt = maxCap;
          rawTargetQty = maxCap / currentPrice;
        }
        if (targetNotionalUsdt < 5) {
          targetNotionalUsdt = Math.max(5, Number(params.fixedMarginUsdt || scout.notionalUsdt || 20));
          rawTargetQty = targetNotionalUsdt / currentPrice;
        }
      } else {
        targetNotionalUsdt = Math.max(5, Number(params.fixedMarginUsdt || scout.notionalUsdt || 20));
        rawTargetQty = targetNotionalUsdt / currentPrice;
      }
    }

    const explicitTargetExchange =
      scout.targetExchange === 'BINANCE' || scout.targetExchange === 'OKX'
        ? scout.targetExchange
        : params.exchange;

    const alignedQty = this.adapter.formatOrderQty(params.symbol, rawTargetQty, currentPrice);
    const exactQty =
      alignedQty > 0
        ? alignedQty
        : explicitTargetExchange === 'OKX'
          ? Number(rawTargetQty.toFixed(6))
          : 0;

    if (exactQty <= 0) {
      return {
        ok: false,
        message: `折算名义价值 ${targetNotionalUsdt.toFixed(2)}U 换算张数低于交易所最小步长/起投门槛`,
        runMode: effectiveRunMode,
      };
    }

    let finalQty = exactQty;
    let finalPrice = currentPrice;
    let resolvedSlotExchange: 'BINANCE' | 'OKX' | undefined = explicitTargetExchange;

    const mainModeForScoutFilter: 'SIMULATION' | 'LIVE' = this.adapter.isMainAccountLive?.()
      ? 'LIVE'
      : 'SIMULATION';
    if (!isMainTargetScoutAllowed(mainModeForScoutFilter, scout.id)) {
      return {
        ok: false,
        message: `主账号${mainModeForScoutFilter === 'LIVE' ? '实盘' : '模拟'}已限定仅跟随勾选的单带单侦察兵，请先在 ③ 区勾选「${formatScoutDisplayLabel(scout)}」后再补开`,
        runMode: effectiveRunMode,
      };
    }

    if (isMainScoutSignalSourceAllowed(effectiveRunMode)) {
      try {
        const res = await this.adapter.executeMainOpenOrder({
          symbol: params.symbol,
          side: params.positionSide,
          qty: exactQty,
          targetNotionalUsdt,
          sourceTag: 'COPY_SIGNAL',
          targetExchange: explicitTargetExchange,
          signalChannel: effectiveRunMode,
          scoutId: scout.id,
        });
        finalQty = res.filledQty;
        finalPrice = res.avgPrice;
        if (res.targetExchange) {
          resolvedSlotExchange = res.targetExchange;
        }
      } catch (openErr: any) {
        const errText = openErr?.message || '主账号下单失败或被风控拦截';
        copySignalStore.appendLog({
          scoutId: scout.id,
          scoutName: scout.name,
          scoutRemark: normalizeScoutRemark(scout.remark),
          traderId: params.traderId,
          traderNickname: params.traderNickname,
          symbol: params.symbol,
          side: params.positionSide,
          action: effectiveRunMode === 'LIVE' ? '手动补开实盘失败' : '手动补开模拟信号失败',
          detail: errText,
          level: 'ERROR',
        });
        return { ok: false, message: errText, runMode: effectiveRunMode };
      }
    } else if (effectiveRunMode === 'LIVE') {
      return {
        ok: false,
        message: '主账号信号源已锁定为「仅侦察兵模拟数据」，已忽略实盘跟单补开信号',
        runMode: effectiveRunMode,
      };
    }

    const traderId = params.traderId || scout.leadTraderId || scout.leadPortfolioId || 'DEFAULT';
    const traderNickname = params.traderNickname || scout.leadTraderName || traderId;
    const isolationKey = buildScoutSymbolIsolationKey(
      scout.id,
      params.exchange,
      traderId,
      params.symbol
    );
    const lotId = generateCopyLotId('MAN');
    const newSlot: VirtualPositionSlot = {
      slotId: `SLOT_MAN_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      scoutId: scout.id,
      scoutName: scout.name,
      scoutRemark: normalizeScoutRemark(scout.remark),
      traderId,
      traderNickname,
      exchange: params.exchange,
      lotId,
      isolationKey,
      sourceOrderId: `MANUAL_PANORAMA_${Date.now()}`,
      symbol: params.symbol,
      positionSide: params.positionSide,
      entryPrice: finalPrice,
      exactQty: finalQty,
      initialNotionalUsdt: finalQty * finalPrice,
      controlOwner: 'SCOUT_CONTROL',
      status: 'ACTIVE',
      rescueAddCount: 0,
      openedAt: Date.now(),
      targetExchange: resolvedSlotExchange,
      runMode: effectiveRunMode,
      manualOpen: true,
      followCloseOnManual: true,
      manualQtyMode: params.qtyMode,
    };

    if (params.leadPositionAmt > 0) {
      this.lastLeadQtyMap.set(newSlot.slotId, params.leadPositionAmt);
    }
    this.leadMissingStreak.delete(newSlot.slotId);
    copySignalStore.addSlot(newSlot);

    copySignalStore.appendLog({
      scoutId: scout.id,
      scoutName: scout.name,
      scoutRemark: normalizeScoutRemark(scout.remark),
      traderId,
      traderNickname,
      lotId,
      isolationKey,
      symbol: params.symbol,
      side: params.positionSide,
      action: effectiveRunMode === 'LIVE' ? '3区手动补开实盘成功' : '3区手动补开模拟成功',
      detail: `[${traderNickname} · ${lotId}] 均价 ${finalPrice}，开仓张数 ${finalQty}（约 ${(
        finalQty * finalPrice
      ).toFixed(1)}U），后续默认自动跟随带单员减仓/平仓并保留防爆仓风控`,
      level: 'SUCCESS',
    });

    return {
      ok: true,
      message: `${effectiveRunMode === 'LIVE' ? '实盘' : '模拟'}手动开仓成功：${params.symbol} ${
        params.positionSide === 'LONG' ? '做多' : '做空'
      } ${finalQty}（约 ${(finalQty * finalPrice).toFixed(2)}U），已开启自动随带单平仓`,
      slot: newSlot,
      runMode: effectiveRunMode,
    };
  }

  /**
   * 对账 3 区手动开仓（及启用随带单平仓）的槽位：
   * 仅当对应带单任务健康在线且 baselineInitialized=true 时，检测带单员减仓/清仓并自动同步平仓
   */
  public async syncLeadCloseWatchers(
    tasks: BackendMonitorTaskLike[],
    wsPositions: WsLivePositionRecord[]
  ): Promise<void> {
    if (!this.adapter) return;
    const state = copySignalStore.getState();
    const manualSlots = state.slots.filter(
      (sl) => sl.status === 'ACTIVE' && sl.manualOpen && sl.followCloseOnManual !== false
    );
    if (manualSlots.length === 0) return;

    for (const slot of manualSlots) {
      if (this.closingSlotsInFlight.has(slot.slotId)) continue;
      const parentScoutId = parseScoutTargetKey(slot.scoutId).parentScoutId;
      const scout = state.scouts.find((sc) => sc.id === parentScoutId);
      if (!scout || !scout.enabled) continue;

      const matchedTask = tasks.find((t) => {
        const tParent = t.parentScoutId || parseScoutTargetKey(t.scoutId).parentScoutId;
        if (tParent !== parentScoutId) return false;
        if (slot.traderId && slot.traderId !== 'DEFAULT') {
          const tTrader = t.leadPortfolioId || parseScoutTargetKey(t.scoutId).targetTraderId;
          if (tTrader && tTrader !== slot.traderId) return false;
        }
        return true;
      });

      const wsMatch = wsPositions.find((wp) => {
        if (wp.accountRole !== 'SCOUT') return false;
        const wParent = wp.parentScoutId || parseScoutTargetKey(wp.scoutId || '').parentScoutId;
        if (wParent !== parentScoutId) return false;
        if (wp.symbol !== slot.symbol || wp.positionSide !== slot.positionSide) return false;
        if (slot.traderId && slot.traderId !== 'DEFAULT' && wp.traderId && wp.traderId !== slot.traderId) {
          return false;
        }
        return true;
      });

      const taskHealthy = Boolean(
        matchedTask &&
          matchedTask.status === 'RUNNING' &&
          matchedTask.baselineInitialized &&
          !String(matchedTask.lastError || '').includes('429')
      );

      const taskMatch = matchedTask?.detectedPositions?.find(
        (p) => p.symbol === slot.symbol && p.positionSide === slot.positionSide && p.positionAmt > 0
      );

      const liveLeadPos =
        wsMatch && wsMatch.positionAmt > 0
          ? {
              positionAmt: wsMatch.positionAmt,
              markPrice: wsMatch.markPrice || wsMatch.entryPrice,
            }
          : taskMatch
            ? {
                positionAmt: taskMatch.positionAmt,
                markPrice: taskMatch.markPrice || taskMatch.entryPrice,
              }
            : null;

      if (liveLeadPos) {
        this.leadMissingStreak.delete(slot.slotId);
        const prevQty = this.lastLeadQtyMap.get(slot.slotId) || 0;
        if (prevQty > 0 && liveLeadPos.positionAmt < prevQty * 0.95) {
          const fraction = Math.min(1, Math.max(0, (prevQty - liveLeadPos.positionAmt) / prevQty));
          this.lastLeadQtyMap.set(slot.slotId, liveLeadPos.positionAmt);
          const syntheticTarget = slot.traderId
            ? {
                targetId: `TRG_${slot.traderId}`,
                traderId: slot.traderId,
                nickname: slot.traderNickname || slot.traderId,
                exchange: slot.exchange || normalizeScoutSourceExchange(scout.lockedExchange || scout.exchange),
                connectionMode: 'HIDDEN_API' as const,
                isPositionPublic: true,
                status: 'ACTIVE' as const,
                addedAt: slot.openedAt,
              }
            : undefined;
          await this.onScoutReduceSignal(
            slot.scoutId,
            slot.symbol,
            slot.positionSide,
            fraction,
            this.adapter.getMarkPrice(slot.symbol) || liveLeadPos.markPrice || slot.entryPrice,
            syntheticTarget
          );
        } else if (liveLeadPos.positionAmt > 0) {
          this.lastLeadQtyMap.set(slot.slotId, liveLeadPos.positionAmt);
        }
        continue;
      }

      if (!taskHealthy) {
        continue;
      }

      const nextStreak = (this.leadMissingStreak.get(slot.slotId) || 0) + 1;
      this.leadMissingStreak.set(slot.slotId, nextStreak);
      if (nextStreak >= 2) {
        this.leadMissingStreak.delete(slot.slotId);
        this.lastLeadQtyMap.delete(slot.slotId);
        const syntheticTarget = slot.traderId
          ? {
              targetId: `TRG_${slot.traderId}`,
              traderId: slot.traderId,
              nickname: slot.traderNickname || slot.traderId,
              exchange: slot.exchange || normalizeScoutSourceExchange(scout.lockedExchange || scout.exchange),
              connectionMode: 'HIDDEN_API' as const,
              isPositionPublic: true,
              status: 'ACTIVE' as const,
              addedAt: slot.openedAt,
            }
          : undefined;
        await this.onScoutCloseSignal(
          slot.scoutId,
          slot.symbol,
          slot.positionSide,
          this.adapter.getMarkPrice(slot.symbol) || slot.entryPrice,
          syntheticTarget
        );
      }
    }
  }

  /**
   * 侦察兵触发【平仓】信号处理链路（同币种按带单员+lotId精准平仓，绝不误平同币种其他带单员）
   */
  private async onScoutCloseSignal(
    scoutId: string,
    symbol: string,
    side: 'LONG' | 'SHORT',
    scoutClosePrice: number,
    target?: FollowTargetConfig
  ): Promise<void> {
    const state = copySignalStore.getState();
    const scout = state.scouts.find((s) => s.id === scoutId);
    if (!scout || !this.adapter) return;
    const traderId = target?.traderId;
    const sameSymbolMode = getEffectiveSameSymbolMode(scout.sameSymbolMultiTraderMode);
    if (sameSymbolMode === 'FIRST_ONLY' && traderId) {
      const otherTraderActive = state.slots.find(
        (sl) =>
          sl.scoutId === scoutId &&
          sl.symbol === symbol &&
          sl.status === 'ACTIVE' &&
          (sl.traderId || 'DEFAULT') !== traderId
      );
      if (otherTraderActive) {
        copySignalStore.appendLog({
          scoutId: scout.id,
          scoutName: scout.name,
          scoutRemark: normalizeScoutRemark(scout.remark),
          traderId,
          traderNickname: target?.nickname || traderId,
          isolationKey: otherTraderActive.isolationKey,
          symbol,
          side,
          action: '同币仅开首位拦截',
          detail: `${symbol} 由首位带单员「${
            otherTraderActive.traderNickname || otherTraderActive.traderId || '首位'
          }」持有，忽略「${target?.nickname || traderId}」平仓信号`,
          level: 'INFO',
        });
        return;
      }
    }

    // 仅查找归属于【当前侦察兵 + 触发平仓的带单员】的活跃槽位，绝不碰同币种其他带单员持仓
    const sameScoutSymbolSlots = state.slots.filter(
      (sl) =>
        sl.scoutId === scoutId &&
        sl.symbol === symbol &&
        sl.positionSide === side &&
        sl.status === 'ACTIVE'
    );
    const targetSlots = sameScoutSymbolSlots.filter((sl) =>
      !traderId
        ? true
        : sl.traderId === traderId ||
          ((!sl.traderId || sl.traderId === 'DEFAULT' || traderId === 'DEFAULT') &&
            sameScoutSymbolSlots.length === 1)
    );

    if (targetSlots.length === 0) return;

    for (const slot of targetSlots) {
      // 核心保护：一旦进入防爆仓单向接管，彻底屏蔽带单员后续割肉平仓信号
      if (slot.controlOwner === 'RESCUE_TAKEOVER') {
        copySignalStore.appendLog({
          scoutId: scout.id,
          scoutName: scout.name,
          scoutRemark: normalizeScoutRemark(scout.remark),
          traderId: slot.traderId,
          traderNickname: slot.traderNickname,
          lotId: slot.lotId,
          isolationKey: slot.isolationKey,
          symbol,
          side,
          action: '已拦截带单员平仓',
          detail: `子仓位 ${slot.lotId || slot.slotId} 已单向移交防爆仓接管，忽略带单员割肉信号`,
          level: 'WARN',
        });
        continue;
      }

      await this.closeSingleSlot(
        slot,
        'CLOSED_BY_SCOUT',
        `跟随带单员「${slot.traderNickname || target?.nickname || '带单员'}」独立平仓(参考价 ${scoutClosePrice})`
      );
    }
  }

  /**
   * 侦察兵触发【部分减仓】信号处理链路（按比例仅减持归属该带单员的独立子仓位）
   */
  private async onScoutReduceSignal(
    scoutId: string,
    symbol: string,
    side: 'LONG' | 'SHORT',
    reduceFraction: number,
    scoutClosePrice: number,
    target?: FollowTargetConfig
  ): Promise<void> {
    const state = copySignalStore.getState();
    const scout = state.scouts.find((s) => s.id === scoutId);
    if (!scout || !this.adapter || reduceFraction <= 0) return;
    if (reduceFraction >= 0.999) {
      await this.onScoutCloseSignal(scoutId, symbol, side, scoutClosePrice, target);
      return;
    }

    const traderId = target?.traderId;
    const sameSymbolMode = getEffectiveSameSymbolMode(scout.sameSymbolMultiTraderMode);
    if (sameSymbolMode === 'FIRST_ONLY' && traderId) {
      const otherTraderActive = state.slots.find(
        (sl) =>
          sl.scoutId === scoutId &&
          sl.symbol === symbol &&
          sl.status === 'ACTIVE' &&
          (sl.traderId || 'DEFAULT') !== traderId
      );
      if (otherTraderActive) return;
    }

    const sameScoutSymbolSlots = state.slots.filter(
      (sl) =>
        sl.scoutId === scoutId &&
        sl.symbol === symbol &&
        sl.positionSide === side &&
        sl.status === 'ACTIVE'
    );
    const targetSlots = sameScoutSymbolSlots.filter((sl) =>
      !traderId
        ? true
        : sl.traderId === traderId ||
          ((!sl.traderId || sl.traderId === 'DEFAULT' || traderId === 'DEFAULT') &&
            sameScoutSymbolSlots.length === 1)
    );

    const { globalConfig } = state;
    for (const slot of targetSlots) {
      if (slot.controlOwner === 'RESCUE_TAKEOVER') {
        copySignalStore.appendLog({
          scoutId: scout.id,
          scoutName: scout.name,
          scoutRemark: normalizeScoutRemark(scout.remark),
          traderId: slot.traderId,
          traderNickname: slot.traderNickname,
          lotId: slot.lotId,
          isolationKey: slot.isolationKey,
          symbol,
          side,
          action: '已拦截带单员减仓',
          detail: `子仓位 ${slot.lotId || slot.slotId} 已单向移交防爆仓接管，忽略带单员减仓信号`,
          level: 'WARN',
        });
        continue;
      }

      if (this.closingSlotsInFlight.has(slot.slotId)) continue;
      this.closingSlotsInFlight.add(slot.slotId);
      try {
        const rawReduceQty = slot.exactQty * reduceFraction;
        let actualReducedQty = rawReduceQty;
        const resolvedCloseExchange =
          slot.targetExchange ||
          (scout.targetExchange === 'BINANCE' || scout.targetExchange === 'OKX'
            ? scout.targetExchange
            : undefined);
        const slotIsLive = (slot.runMode || globalConfig.runMode) === 'LIVE';
        const slotSignalChannel: 'SIMULATION' | 'LIVE' = slotIsLive ? 'LIVE' : 'SIMULATION';

        const mainModeForScoutFilter: 'SIMULATION' | 'LIVE' = this.adapter.isMainAccountLive?.()
          ? 'LIVE'
          : 'SIMULATION';

        if (
          isMainScoutSignalSourceAllowed(slotSignalChannel) &&
          isMainTargetScoutAllowed(mainModeForScoutFilter, slot.scoutId)
        ) {
          const actualMainQty = this.adapter.getMainAccountActualQty(
            slot.symbol,
            slot.positionSide,
            resolvedCloseExchange
          );
          const safeReduceQty = this.adapter.formatOrderQty(
            slot.symbol,
            Math.min(rawReduceQty, actualMainQty),
            scoutClosePrice || slot.entryPrice
          );
          if (safeReduceQty <= 0) continue;
          await this.adapter.executeMainCloseOrder({
            symbol: slot.symbol,
            side: slot.positionSide,
            qty: safeReduceQty,
            targetExchange: resolvedCloseExchange,
            signalChannel: slotSignalChannel,
            scoutId: slot.scoutId,
          });
          actualReducedQty = safeReduceQty;
        }

        const nextQty = Math.max(0, Number((slot.exactQty - actualReducedQty).toFixed(6)));
        if (nextQty <= 1e-6) {
          copySignalStore.updateSlot(slot.slotId, {
            exactQty: 0,
            status: 'CLOSED_BY_SCOUT',
            closedAt: Date.now(),
            closeReason: `跟随带单员「${slot.traderNickname || target?.nickname || '带单员'}」分批减仓至清仓`,
          });
        } else {
          copySignalStore.updateSlot(slot.slotId, {
            exactQty: nextQty,
          });
        }

        copySignalStore.appendLog({
          scoutId: scout.id,
          scoutName: scout.name,
          scoutRemark: normalizeScoutRemark(scout.remark),
          traderId: slot.traderId,
          traderNickname: slot.traderNickname,
          lotId: slot.lotId,
          isolationKey: slot.isolationKey,
          symbol: slot.symbol,
          side: slot.positionSide,
          action: '按比例同步减仓',
          detail: `[${slot.traderNickname || '带单员'} · ${slot.lotId || slot.slotId}] 减仓 ${(
            reduceFraction * 100
          ).toFixed(1)}%，减量 ${actualReducedQty}，剩余 ${nextQty}`,
          level: 'INFO',
        });
      } finally {
        this.closingSlotsInFlight.delete(slot.slotId);
      }
    }
  }

  /**
   * 精准平掉单个虚拟槽位（双保险防溢出，绝不误平其他带单员的同币种仓位）
   */
  public async closeSingleSlot(
    slot: VirtualPositionSlot,
    closeStatus: 'CLOSED_BY_SCOUT' | 'CLOSED_BY_RESCUE' | 'CLOSED_MANUAL',
    reason: string
  ): Promise<void> {
    if (!this.adapter || slot.status !== 'ACTIVE') return;
    if (this.closingSlotsInFlight.has(slot.slotId)) return;
    this.closingSlotsInFlight.add(slot.slotId);
    try {
      const { globalConfig, scouts } = copySignalStore.getState();
      const ownerScout = scouts.find((sc) => sc.id === slot.scoutId);
      const resolvedCloseExchange =
        slot.targetExchange ||
        (ownerScout?.targetExchange === 'BINANCE' || ownerScout?.targetExchange === 'OKX'
          ? ownerScout.targetExchange
          : undefined);
      const slotIsLive = (slot.runMode || globalConfig.runMode) === 'LIVE';
      const slotSignalChannel: 'SIMULATION' | 'LIVE' = slotIsLive ? 'LIVE' : 'SIMULATION';

      const mainModeForScoutFilter: 'SIMULATION' | 'LIVE' = this.adapter.isMainAccountLive?.()
        ? 'LIVE'
        : 'SIMULATION';

      if (
        isMainScoutSignalSourceAllowed(slotSignalChannel) &&
        isMainTargetScoutAllowed(mainModeForScoutFilter, slot.scoutId)
      ) {
        const actualMainQty = this.adapter.getMainAccountActualQty(
          slot.symbol,
          slot.positionSide,
          resolvedCloseExchange
        );
        const safeCloseQty = this.adapter.formatOrderQty(
          slot.symbol,
          Math.min(slot.exactQty, actualMainQty),
          slot.entryPrice
        );

        if (safeCloseQty > 0) {
          await this.adapter.executeMainCloseOrder({
            symbol: slot.symbol,
            side: slot.positionSide,
            qty: safeCloseQty,
            targetExchange: resolvedCloseExchange,
            signalChannel: slotSignalChannel,
            scoutId: slot.scoutId,
          });
        }
      }

      copySignalStore.updateSlot(slot.slotId, {
        status: closeStatus,
        closedAt: Date.now(),
        closeReason: reason,
      });

      copySignalStore.appendLog({
        scoutId: ownerScout?.id || slot.scoutId,
        scoutName: ownerScout?.name || slot.scoutName,
        scoutRemark: ownerScout
          ? normalizeScoutRemark(ownerScout.remark)
          : normalizeScoutRemark(slot.scoutRemark),
        symbol: slot.symbol,
        side: slot.positionSide,
        action: '独立槽位平仓完成',
        detail: `${reason} | 精准平仓张数: ${slot.exactQty}`,
        level: 'SUCCESS',
      });
    } finally {
      this.closingSlotsInFlight.delete(slot.slotId);
    }
  }

  /**
   * 后台定时循环（每 10 秒）：
   * 1. 检查 SCOUT_CONTROL 槽位是否触及亏损接管线 -> 单向移交防爆仓
   * 2. 检查主账号交易所实际持仓是否已被外部手动平光 -> 自动核销本地虚拟槽位
   */
  private startRiskAndReconcileLoop(): void {
    if (this.monitorTimer) window.clearInterval(this.monitorTimer);
    this.monitorTimer = window.setInterval(() => {
      void this.runRiskAndReconcileOnce();
    }, 10_000);
  }

  private async runRiskAndReconcileOnce(): Promise<void> {
    if (!this.adapter) return;
    const state = copySignalStore.getState();
    const { globalConfig, slots, scouts } = state;

      const activeSlots = slots.filter((s) => s.status === 'ACTIVE');
      if (activeSlots.length === 0) return;

      // 统计当前正在防爆仓接管中的独立币种数量
      const currentRescueSymbols = new Set(
        activeSlots
          .filter((s) => s.controlOwner === 'RESCUE_TAKEOVER')
          .map((s) => `${s.symbol}_${s.positionSide}`)
      );

      for (const slot of activeSlots) {
        const slotIsLive = (slot.runMode || globalConfig.runMode) === 'LIVE';
        // 1. 实盘模式下外部手动平仓自动核销
        if (slotIsLive) {
          const actualQty = this.adapter.getMainAccountActualQty(
            slot.symbol,
            slot.positionSide,
            slot.targetExchange
          );
          if (actualQty <= 0) {
            copySignalStore.updateSlot(slot.slotId, {
              status: 'CLOSED_EXTERNALLY',
              closedAt: Date.now(),
              closeReason: '主账号交易所实际持仓已归零（外部手动/一键清仓核销）',
            });
            continue;
          }
        }

        // 2. 非对称风控：检查是否触及亏损移交防爆仓线
        const scout = scouts.find((sc) => sc.id === slot.scoutId);
        if (!scout || slot.controlOwner !== 'SCOUT_CONTROL') continue;
        if (scout.exitStrategy !== 'ASYMMETRIC_RESCUE' && !slot.manualOpen) continue;

        const currentPrice = this.adapter.getMarkPrice(slot.symbol);
        if (!currentPrice || slot.entryPrice <= 0) continue;

        // 严格禁止乘以 leverage，也禁止用 unrealizedPnl / initialMargin（因为保证金已除以杠杆）
        // 统一按【原始价格盈亏比例（%）】计算：
        const rawPricePnlPct =
          slot.positionSide === 'LONG'
            ? ((currentPrice - slot.entryPrice) / slot.entryPrice) * 100
            : ((slot.entryPrice - currentPrice) / slot.entryPrice) * 100;

        const rescueThresholdPct = -Math.abs(scout.rescueTriggerLossPct);
        const fullHardStopPct = -Math.abs(globalConfig.hardStopLossWhenFullPct);

        if (rawPricePnlPct <= rescueThresholdPct) {
          const symbolKey = `${slot.symbol}_${slot.positionSide}`;
          const canJoinExisting = currentRescueSymbols.has(symbolKey);
          const hasQuota = currentRescueSymbols.size < globalConfig.maxConcurrentRescues;

          if (canJoinExisting || hasQuota) {
            currentRescueSymbols.add(symbolKey);
            copySignalStore.updateSlot(slot.slotId, { controlOwner: 'RESCUE_TAKEOVER' });
            this.adapter.handoffToAntiLiquidationEngine({
              ...slot,
              controlOwner: 'RESCUE_TAKEOVER',
            });
            copySignalStore.appendLog({
              scoutId: scout.id,
              scoutName: scout.name,
              scoutRemark: normalizeScoutRemark(scout.remark),
              symbol: slot.symbol,
              side: slot.positionSide,
              action: '单向移交防爆仓接管',
              detail: `原始币价浮亏 ${rawPricePnlPct.toFixed(2)}% 触及 ${rescueThresholdPct}%（不含杠杆），已锁定控制权并切断带单员割肉指令`,
              level: 'WARN',
            });
          } else if (rawPricePnlPct <= fullHardStopPct) {
            // 接管队列已满，触发全局硬止损保大盘
            await this.closeSingleSlot(
              slot,
              'CLOSED_BY_RESCUE',
              `防爆仓接管队列已满(${globalConfig.maxConcurrentRescues}个)，触发全局硬止损 ${rawPricePnlPct.toFixed(2)}%`
            );
          }
        }
      }
    }

  // --- 服务端签名代理接口调用（支持币安API / 欧易OKX统一账户 / 币安或欧易公域带单员直读） ---
  private async fetchCopyWalletPositionsViaProxy(
    scout: ScoutAccountConfig,
    target?: FollowTargetConfig
  ): Promise<{
    dualSidePosition: boolean;
    userStatus: any;
    positions: CopyWalletPosition[];
    accountBalance: ScoutAccountBalance | null;
    okxProbeTrace?: string[];
    leadInfo?: ScoutLeadInfo;
    warning?: string;
  }> {
    const resolvedExchange = target?.exchange || normalizeScoutSourceExchange(scout.lockedExchange || scout.exchange);
    const isOkxSource = resolvedExchange === 'OKX';
    const isPublicDirect =
      target ? target.connectionMode === 'PUBLIC_DIRECT' : scout.exchange === 'BINANCE_LEAD';
    const apiKey = (target?.apiKey || scout.apiKey || '').trim();
    const apiSecret = (target?.apiSecret || scout.apiSecret || '').trim();
    const passphrase = (target?.passphrase || scout.passphrase || '').trim();
    const portfolioId = (target?.traderId || scout.leadPortfolioId || '').trim();

    const isOkx = isOkxSource && !isPublicDirect;
    const isBinanceLead = isPublicDirect && !isOkxSource;
    const endpoint = isOkxSource && isPublicDirect
      ? '/api/okx/lead-positions'
      : isOkx
      ? '/api/okx/copy-positions'
      : isBinanceLead
      ? '/api/binance/lead-positions'
      : '/api/binance/copy-positions';
    const payload = isOkxSource && isPublicDirect
      ? { uniqueCode: portfolioId }
      : isOkx
      ? { apiKey, apiSecret, passphrase, ...(portfolioId ? { leadTraderId: portfolioId } : {}) }
      : isBinanceLead
      ? { portfolioId }
      : { apiKey, apiSecret };

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    const data = await res.json().catch(() => null);
    const okxProbeTrace: string[] | undefined = Array.isArray(data?.okxProbeTrace)
      ? data.okxProbeTrace.map(String)
      : undefined;

    if (res.status === 429 || data?.code === '429' || data?.code === '50011') {
      const err: any = new Error(
        data?.error ||
          `HTTP 429: ${isOkx ? '欧易' : '币安'} 接口请求频控，自动退避重连中`
      );
      err.okxProbeTrace = okxProbeTrace;
      throw err;
    }

    if (!res.ok || !data || !data.success) {
      const rawErr = String(data?.error || '').trim();
      const safeErr =
        rawErr && !/^no message available$/i.test(rawErr)
          ? rawErr
          : `请求 ${isOkx ? '欧易' : isBinanceLead ? '币安公域带单' : '币安'} 代理失败 (HTTP ${res.status} · 阶段：拉取公开持仓)，请核对带单 ID 或公开持仓设置`;
      const err: any = new Error(safeErr);
      err.okxProbeTrace = okxProbeTrace;
      throw err;
    }

    const positions: CopyWalletPosition[] = Array.isArray(data.positions)
      ? data.positions
          .filter((item: any) => item && Math.abs(Number(item.positionAmt || 0)) > 0)
          .map((item: any) => ({
            symbol: String(item.symbol || '').toUpperCase(),
            ...(typeof item.instId === 'string' && item.instId ? { instId: item.instId } : {}),
            positionSide: item.positionSide === 'SHORT' ? 'SHORT' : 'LONG',
            positionAmt: Math.abs(Number(item.positionAmt || 0)),
            ...(Number(item.contracts || 0) > 0 ? { contracts: Number(item.contracts) } : {}),
            entryPrice: Number(item.entryPrice || 0),
            markPrice: Number(item.markPrice || item.entryPrice || 0),
            unRealizedProfit: Number(item.unRealizedProfit || 0),
            updateTime: Number(item.updateTime || Date.now()),
            source: typeof item.source === 'string' ? item.source : undefined,
            isPrivacyMasked: Boolean(item.isPrivacyMasked),
            ...(typeof item.plaintextRestoredFrom === 'string' && item.plaintextRestoredFrom
              ? { plaintextRestoredFrom: item.plaintextRestoredFrom }
              : {}),
          }))
      : [];

    const rawBal = data.accountBalance;
    const accountBalance: ScoutAccountBalance | null =
      rawBal && typeof rawBal === 'object'
        ? {
            totalBalance: Number.isFinite(Number(rawBal.totalBalance)) ? Number(rawBal.totalBalance) : 0,
            availableMargin: Number.isFinite(Number(rawBal.availableMargin)) ? Number(rawBal.availableMargin) : 0,
            usedMargin: Number.isFinite(Number(rawBal.usedMargin)) ? Number(rawBal.usedMargin) : 0,
            ...(Number.isFinite(Number(rawBal.fundingBalance))
              ? { fundingBalance: Number(rawBal.fundingBalance) }
              : {}),
            ...(typeof (rawBal.balanceError || data.balanceError) === 'string'
              ? { balanceError: String(rawBal.balanceError || data.balanceError) }
              : {}),
            ...(Number.isFinite(Number(rawBal.balanceUpdatedAt))
              ? { balanceUpdatedAt: Number(rawBal.balanceUpdatedAt) }
              : {}),
          }
        : null;

    const rawLead = data.leadInfo;
    const leadInfo: ScoutLeadInfo | undefined =
      rawLead && typeof rawLead === 'object' && rawLead.portfolioId
        ? {
            portfolioId: String(rawLead.portfolioId),
            nickname: typeof rawLead.nickname === 'string' ? rawLead.nickname : undefined,
            positionShow:
              typeof rawLead.positionShow === 'boolean' ? rawLead.positionShow : undefined,
          }
        : undefined;

    return {
      dualSidePosition: typeof data.dualSidePosition === 'boolean' ? data.dualSidePosition : true,
      userStatus: data.userStatus ?? null,
      positions,
      accountBalance,
      okxProbeTrace,
      leadInfo,
      warning: typeof data.warning === 'string' ? data.warning : undefined,
    };
  }
}

export const copySignalEngine = new CopySignalEngine();
