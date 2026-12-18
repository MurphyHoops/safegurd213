/**
 * 🧪 [High-Fidelity Dual-Track Scout Simulation Sandbox]
 * services/scoutSimulationEngine.ts
 *
 * 阶段三核心模块 2：高仿真模拟沙盒与双轨对比引擎
 * - 绝对物理隔离：绝不引入、不调用任何实盘下单 API 或核心 @LOCKED 交易模块
 * - 真实损耗仿真：实时盘口价 + 双向滑点 (0.05%~0.2%) + Taker 手续费 + 8H 周期模拟资金费率结算
 * - 双轨对比账本：
 *   * baselineTrack（对照组）：完全照搬带单员开平仓，无独立止损与防爆仓
 *   * protectedTrack（实验组）：按侦察兵配置的自主止盈止损、移动止盈与防爆仓模拟接管运行
 * - 输出多侦察兵“赛马排行榜”、逐笔拟真成交明细、以及 readyToGraduate 一键毕业转实盘判定
 */

import fs from 'fs';
import path from 'path';
import { getScoutLicenseStatus } from './scoutEntitlements';
import {
  ScoutExitStrategyMode,
  ScoutFilteredSignal,
  ScoutMonitorTaskConfig,
  ScoutSizingMode,
  ScoutSourceExchange,
  scoutSignalMonitor,
} from './scoutSignalMonitor';
import {
  buildScoutSymbolIsolationKey,
  generateCopyLotId,
  parseScoutTargetKey,
  type SameSymbolMultiTraderMode,
} from '../src/copySignal/copySignalTypes';

export type SimTrackType = 'BASELINE' | 'PROTECTED';

export interface SimVirtualPosition {
  posId: string;
  traderId?: string;
  traderNickname?: string;
  exchange?: ScoutSourceExchange;
  lotId?: string;
  isolationKey?: string;
  symbol: string;
  positionSide: 'LONG' | 'SHORT';
  qty: number;
  avgEntryPrice: number;
  notionalUsdt: number;
  currentMarkPrice: number;
  unrealizedPnlUsdt: number;
  unrealizedPnlPct: number;
  peakPnlPct: number;
  rescueTakeover: boolean;
  rescueAddCount: number;
  lastRescuePrice?: number;
  openFeesUsdt: number;
  accumulatedFundingUsdt: number;
  openedAt: number;
  lastFundingAt: number;
}

export interface SimTradeRecord {
  tradeId: string;
  scoutId: string;
  traderId?: string;
  traderNickname?: string;
  lotId?: string;
  isolationKey?: string;
  track: SimTrackType;
  symbol: string;
  positionSide: 'LONG' | 'SHORT';
  action: 'OPEN' | 'ADD' | 'REDUCE' | 'CLOSE' | 'RESCUE_ADD' | 'LIQUIDATED';
  marketPrice: number;
  execPrice: number;
  qty: number;
  notionalUsdt: number;
  slippageCostUsdt: number;
  feeUsdt: number;
  fundingUsdt: number;
  realizedPnlUsdt: number;
  reason: string;
  timestamp: number;
}

export interface SimTrackLedgerState {
  trackType: SimTrackType;
  initialCapitalUsdt: number;
  realizedPnlUsdt: number;
  totalFeesUsdt: number;
  totalFundingUsdt: number;
  totalSlippageCostUsdt: number;
  peakEquityUsdt: number;
  maxDrawdownPct: number;
  winCount: number;
  lossCount: number;
  grossProfitUsdt: number;
  grossLossUsdt: number;
  rescuedCount: number;
  trailingExitCount: number;
  liquidatedCount: number;
  fusedStopTriggered: boolean;
  positions: Record<string, SimVirtualPosition>;
  trades: SimTradeRecord[];
}

export interface SimScoutConfigSnapshot {
  scoutId: string;
  scoutName: string;
  exchange: ScoutSourceExchange;
  boundTraderNickname?: string;
  virtualCapitalUsdt: number;
  simSlippagePct: number;
  simFeePct: number;
  dualTrackCompareEnabled: boolean;
  sizingMode: ScoutSizingMode;
  sizeRatio: number;
  notionalUsdt: number;
  maxNotionalUsdt: number;
  maxTotalCapitalUsdt?: number;
  leverageMode?: 'FOLLOW_TRADER' | 'FIXED';
  leverage?: number;
  maxConcurrentPositions: number;
  onlyFirstEntryPerSymbol: boolean;
  exitStrategy: ScoutExitStrategyMode;
  antiLiqTakeoverEnabled: boolean;
  rescueTriggerLossPct: number;
  abnormalDrawdownFusePct: number;
}

interface ScoutSimLedgerInternal {
  config: SimScoutConfigSnapshot;
  baselineTrack: SimTrackLedgerState;
  protectedTrack: SimTrackLedgerState;
  totalSignalsProcessed: number;
  createdAt: number;
  lastUpdatedAt: number;
}

export interface SimTrackSummary {
  initialCapitalUsdt: number;
  equityUsdt: number;
  netPnlUsdt: number;
  netRoiPct: number;
  unrealizedPnlUsdt: number;
  realizedPnlUsdt: number;
  winRate: number;
  maxDrawdownPct: number;
  profitFactor: number;
  totalTrades: number;
  winCount: number;
  lossCount: number;
  totalFeesUsdt: number;
  totalFundingUsdt: number;
  totalSlippageCostUsdt: number;
  rescuedCount: number;
  trailingExitCount: number;
  liquidatedCount: number;
  activePositionsCount: number;
  fusedStopTriggered: boolean;
}

export interface ScoutGraduationProgress {
  minClosedTradesRequired: number;
  currentClosedTrades: number;
  minNetRoiPctRequired: number;
  currentNetRoiPct: number;
  maxDrawdownPctAllowed: number;
  currentDrawdownPct: number;
  minWinRateRequired: number;
  currentWinRate: number;
  checks: {
    hasEnoughTrades: boolean;
    hasPositiveRoiTarget: boolean;
    isDrawdownControlled: boolean;
    hasHealthyWinOrPf: boolean;
  };
}

export interface SimScoutReport {
  scoutId: string;
  scoutName: string;
  exchange: ScoutSourceExchange;
  boundTraderNickname?: string;
  sameSymbolMultiTraderMode?: SameSymbolMultiTraderMode;
  dualTrackCompareEnabled: boolean;
  totalSignalsProcessed: number;
  baseline: SimTrackSummary;
  protected: SimTrackSummary;
  outperformPct: number;
  drawdownReductionPct: number;
  readyToGraduate: boolean;
  graduateReason: string;
  graduationProgress: ScoutGraduationProgress;
  openPositions: {
    baseline: SimVirtualPosition[];
    protected: SimVirtualPosition[];
  };
  trades: SimTradeRecord[];
  lastUpdatedAt: number;
}

export interface SimLeaderboardEntry {
  rank: number;
  scoutId: string;
  scoutName: string;
  exchange: ScoutSourceExchange;
  boundTraderNickname?: string;
  virtualCapitalUsdt: number;
  baselineNetRoiPct: number;
  baselineMaxDdPct: number;
  protectedNetRoiPct: number;
  protectedNetPnlUsdt: number;
  protectedWinRate: number;
  protectedMaxDdPct: number;
  protectedProfitFactor: number;
  outperformPct: number;
  rescuedCount: number;
  totalTrades: number;
  activePositionsCount: number;
  readyToGraduate: boolean;
}

export interface SimEngineReportResponse {
  updatedAt: number;
  leaderboard: SimLeaderboardEntry[];
  reportsByScout: Record<string, SimScoutReport>;
  activeReport: SimScoutReport | null;
}

const LEDGER_FILE_PATH = path.join(process.cwd(), 'scout_sim_ledger.json');
const MAX_TRADES_PER_TRACK = 120;
const EIGHT_HOURS_MS = 8 * 60 * 60 * 1000;
const FUNDING_RATE_PER_8H = 0.0001; // 0.01% 每 8 小时标准资金费率

const round2 = (n: number) => (Number.isFinite(n) ? Math.round(n * 100) / 100 : 0);
const round4 = (n: number) => (Number.isFinite(n) ? Math.round(n * 10000) / 10000 : 0);

function createEmptyTrack(trackType: SimTrackType, initialCapitalUsdt: number): SimTrackLedgerState {
  const safeCap = Math.max(100, Number(initialCapitalUsdt) || 1000);
  return {
    trackType,
    initialCapitalUsdt: safeCap,
    realizedPnlUsdt: 0,
    totalFeesUsdt: 0,
    totalFundingUsdt: 0,
    totalSlippageCostUsdt: 0,
    peakEquityUsdt: safeCap,
    maxDrawdownPct: 0,
    winCount: 0,
    lossCount: 0,
    grossProfitUsdt: 0,
    grossLossUsdt: 0,
    rescuedCount: 0,
    trailingExitCount: 0,
    liquidatedCount: 0,
    fusedStopTriggered: false,
    positions: {},
    trades: [],
  };
}

function toConfigSnapshot(cfg: ScoutMonitorTaskConfig): SimScoutConfigSnapshot {
  const { parentScoutId } = parseScoutTargetKey(cfg.scoutId);
  return {
    scoutId: parentScoutId || cfg.scoutId,
    scoutName: cfg.scoutName,
    exchange: cfg.exchange,
    boundTraderNickname: cfg.boundTraderNickname,
    virtualCapitalUsdt: Math.max(100, Number(cfg.virtualCapitalUsdt) || 1000),
    simSlippagePct: Math.max(0, Math.min(5, Number(cfg.simSlippagePct) ?? 0.15)),
    simFeePct: Math.max(0, Math.min(1, Number(cfg.simFeePct) ?? 0.05)),
    dualTrackCompareEnabled: cfg.dualTrackCompareEnabled !== false,
    sizingMode: cfg.sizingMode || 'FIXED_NOTIONAL',
    sizeRatio: Math.max(0.1, Number(cfg.sizeRatio) || 1),
    notionalUsdt: Math.max(5, Number(cfg.notionalUsdt) || 20),
    maxNotionalUsdt: Math.max(10, Number(cfg.maxNotionalUsdt) || 300),
    maxTotalCapitalUsdt: Math.max(10, Number(cfg.maxTotalCapitalUsdt ?? cfg.maxNotionalUsdt) || 300),
    leverageMode: cfg.leverageMode === 'FOLLOW_TRADER' ? 'FOLLOW_TRADER' : 'FIXED',
    leverage: Math.min(125, Math.max(1, Number(cfg.leverage) || 10)),
    maxConcurrentPositions: Math.max(1, Number(cfg.maxConcurrentPositions) || 3),
    onlyFirstEntryPerSymbol: cfg.onlyFirstEntryPerSymbol !== false,
    exitStrategy: cfg.exitStrategy || 'ASYMMETRIC_RESCUE',
    antiLiqTakeoverEnabled: Boolean(cfg.antiLiqTakeoverEnabled),
    rescueTriggerLossPct: Math.min(-1, Number(cfg.rescueTriggerLossPct) || -8),
    abnormalDrawdownFusePct: Math.max(3, Number(cfg.abnormalDrawdownFusePct) || 15),
  };
}

class ScoutSimulationEngine {
  private ledgers = new Map<string, ScoutSimLedgerInternal>();
  private saveTimer: NodeJS.Timeout | null = null;
  private changeListeners = new Set<() => void>();
  private notifyTimer: NodeJS.Timeout | null = null;
  private isLoaded = false;

  constructor() {
    this.loadFromDisk();
  }

  public onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
      if (this.changeListeners.size === 0 && this.notifyTimer) {
        clearTimeout(this.notifyTimer);
        this.notifyTimer = null;
      }
    };
  }

  private notifyChange(immediate = false): void {
    if (this.changeListeners.size === 0) return;
    if (immediate) {
      if (this.notifyTimer) {
        clearTimeout(this.notifyTimer);
        this.notifyTimer = null;
      }
      for (const listener of this.changeListeners) {
        try {
          listener();
        } catch {}
      }
      return;
    }
    if (this.notifyTimer) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null;
      for (const listener of this.changeListeners) {
        try {
          listener();
        } catch {}
      }
    }, 30);
  }

  private loadFromDisk(): void {
    if (this.isLoaded) return;
    this.isLoaded = true;
    try {
      if (!fs.existsSync(LEDGER_FILE_PATH)) return;
      const raw = fs.readFileSync(LEDGER_FILE_PATH, 'utf-8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.ledgers && typeof parsed.ledgers === 'object') {
        for (const [id, item] of Object.entries<any>(parsed.ledgers)) {
          if (item && item.config && item.baselineTrack && item.protectedTrack) {
            this.ledgers.set(id, item as ScoutSimLedgerInternal);
          }
        }
      }
    } catch (err) {
      console.warn('[ScoutSimulationEngine] 读取 scout_sim_ledger.json 失败，使用全新账本:', err);
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveNow();
    }, 1500);
  }

  public saveNow(): void {
    try {
      const obj: Record<string, ScoutSimLedgerInternal> = {};
      for (const [id, ledger] of this.ledgers.entries()) {
        obj[id] = ledger;
      }
      const tmp = `${LEDGER_FILE_PATH}.${Date.now()}.tmp`;
      fs.writeFileSync(
        tmp,
        JSON.stringify({ version: 1, updatedAt: Date.now(), ledgers: obj }, null, 2),
        'utf-8'
      );
      fs.renameSync(tmp, LEDGER_FILE_PATH);
    } catch (err) {
      console.error('[ScoutSimulationEngine] 保存模拟账本失败:', err);
    }
  }

  public dispose(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.notifyTimer) {
      clearTimeout(this.notifyTimer);
      this.notifyTimer = null;
    }
    this.saveNow();
  }

  public registerOrUpdateScout(cfg: ScoutMonitorTaskConfig): void {
    const snap = toConfigSnapshot(cfg);
    const parentId = snap.scoutId;
    const existing = this.ledgers.get(parentId);
    if (!existing) {
      this.ledgers.set(parentId, {
        config: snap,
        baselineTrack: createEmptyTrack('BASELINE', snap.virtualCapitalUsdt),
        protectedTrack: createEmptyTrack('PROTECTED', snap.virtualCapitalUsdt),
        totalSignalsProcessed: 0,
        createdAt: Date.now(),
        lastUpdatedAt: Date.now(),
      });
      this.scheduleSave();
      return;
    }

    const { isComposite } = parseScoutTargetKey(cfg.scoutId);
    existing.config = {
      ...snap,
      boundTraderNickname: isComposite && existing.config.boundTraderNickname
        ? existing.config.boundTraderNickname
        : snap.boundTraderNickname,
    };
    // 若尚无任何持仓或成交且虚拟本金被用户修改，则同步重置初始本金
    if (
      existing.baselineTrack.trades.length === 0 &&
      Object.keys(existing.baselineTrack.positions).length === 0 &&
      existing.baselineTrack.initialCapitalUsdt !== snap.virtualCapitalUsdt
    ) {
      existing.baselineTrack.initialCapitalUsdt = snap.virtualCapitalUsdt;
      existing.baselineTrack.peakEquityUsdt = snap.virtualCapitalUsdt;
      existing.protectedTrack.initialCapitalUsdt = snap.virtualCapitalUsdt;
      existing.protectedTrack.peakEquityUsdt = snap.virtualCapitalUsdt;
    }
    existing.lastUpdatedAt = Date.now();
    this.scheduleSave();
  }

  public resetScoutLedger(scoutId?: string): void {
    if (scoutId) {
      const parentId = parseScoutTargetKey(scoutId).parentScoutId || scoutId;
      const existing = this.ledgers.get(parentId);
      if (existing) {
        const cap = existing.config.virtualCapitalUsdt;
        existing.baselineTrack = createEmptyTrack('BASELINE', cap);
        existing.protectedTrack = createEmptyTrack('PROTECTED', cap);
        existing.totalSignalsProcessed = 0;
        existing.lastUpdatedAt = Date.now();
      }
    } else {
      for (const ledger of this.ledgers.values()) {
        const cap = ledger.config.virtualCapitalUsdt;
        ledger.baselineTrack = createEmptyTrack('BASELINE', cap);
        ledger.protectedTrack = createEmptyTrack('PROTECTED', cap);
        ledger.totalSignalsProcessed = 0;
        ledger.lastUpdatedAt = Date.now();
      }
    }
    this.saveNow();
    this.notifyChange(true);
  }

  /**
   * 入口硬性物理隔离锁：仅接收 SIMULATION 模式信号，绝不涉及任何实盘操作
   */
  public handleSignal(signal: ScoutFilteredSignal, rawConfig: ScoutMonitorTaskConfig): void {
    if (signal.runMode !== 'SIMULATION' || rawConfig.runMode !== 'SIMULATION') {
      return;
    }

    this.registerOrUpdateScout(rawConfig);
    const parentScoutId =
      signal.parentScoutId || parseScoutTargetKey(signal.scoutId).parentScoutId || signal.scoutId;
    const ledger = this.ledgers.get(parentScoutId);
    if (!ledger) return;

    const cfg = ledger.config;
    ledger.totalSignalsProcessed += 1;
    ledger.lastUpdatedAt = Date.now();

    const marketPrice = signal.currentMarketPrice || signal.signalPrice;
    if (!Number.isFinite(marketPrice) || marketPrice <= 0) return;

    const targetNotional = this.computeOrderNotional(signal, cfg);
    const targetQty = targetNotional / marketPrice;
    if (!Number.isFinite(targetQty) || targetQty <= 0) return;

    const traderId =
      signal.traderId ||
      parseScoutTargetKey(signal.scoutId).targetTraderId ||
      rawConfig.leadPortfolioId ||
      'DEFAULT';
    const traderNickname =
      signal.traderNickname ||
      rawConfig.boundTraderNickname ||
      scoutSignalMonitor.getTargetMeta(signal.scoutId)?.traderNickname ||
      traderId;
    const isolationKey =
      signal.isolationKey ||
      buildScoutSymbolIsolationKey(parentScoutId, signal.exchange, traderId, signal.symbol);
    const sameSymbolMode = scoutSignalMonitor.getScoutSameSymbolMode(parentScoutId);

    // 1. 对照组（baselineTrack）：按子仓位归属隔离照搬带单员开加减平
    this.applySignalToBaseline(
      ledger.baselineTrack,
      cfg,
      signal,
      marketPrice,
      targetQty,
      { traderId, traderNickname, isolationKey, sameSymbolMode }
    );

    // 2. 实验组（protectedTrack）：应用并发控制、同币多带单模式、移动止盈与防爆仓接管
    this.applySignalToProtected(
      ledger.protectedTrack,
      cfg,
      signal,
      marketPrice,
      targetQty,
      { traderId, traderNickname, isolationKey, sameSymbolMode }
    );

    this.recomputeTrackMetrics(ledger.baselineTrack);
    this.recomputeTrackMetrics(ledger.protectedTrack);
    this.scheduleSave();
    this.notifyChange(true);
  }

  private computeOrderNotional(signal: ScoutFilteredSignal, cfg: SimScoutConfigSnapshot): number {
    if (cfg.sizingMode === 'MIRROR_1_TO_1') {
      return Math.min(cfg.maxNotionalUsdt, Math.max(10, signal.notionalChangeUsdt || cfg.notionalUsdt));
    }
    if (cfg.sizingMode === 'PROPORTIONAL') {
      const scaled = (signal.notionalChangeUsdt || cfg.notionalUsdt) * cfg.sizeRatio;
      return Math.min(cfg.maxNotionalUsdt, Math.max(10, scaled));
    }
    return Math.max(10, cfg.notionalUsdt);
  }

  private computeSlippedPrice(
    marketPrice: number,
    isBuySide: boolean,
    slippagePct: number
  ): number {
    const rate = Math.max(0, slippagePct) / 100;
    return isBuySide ? marketPrice * (1 + rate) : marketPrice * (1 - rate);
  }

  private recordTrade(track: SimTrackLedgerState, trade: SimTradeRecord): void {
    track.trades.unshift(trade);
    if (track.trades.length > MAX_TRADES_PER_TRACK) {
      track.trades.length = MAX_TRADES_PER_TRACK;
    }
  }

  private settlePositionFunding(
    track: SimTrackLedgerState,
    pos: SimVirtualPosition,
    now: number
  ): number {
    const elapsed = now - pos.lastFundingAt;
    if (elapsed < EIGHT_HOURS_MS) return 0;
    const cycles = Math.floor(elapsed / EIGHT_HOURS_MS);
    if (cycles <= 0) return 0;

    const currentNotional = pos.qty * (pos.currentMarkPrice || pos.avgEntryPrice);
    const fundingCost = round4(currentNotional * FUNDING_RATE_PER_8H * cycles);
    pos.accumulatedFundingUsdt = round4(pos.accumulatedFundingUsdt + fundingCost);
    pos.lastFundingAt += cycles * EIGHT_HOURS_MS;
    track.totalFundingUsdt = round4(track.totalFundingUsdt + fundingCost);
    track.realizedPnlUsdt = round4(track.realizedPnlUsdt - fundingCost);
    return fundingCost;
  }

  private resolvePositionKeyForSignal(
    track: SimTrackLedgerState,
    symbol: string,
    side: 'LONG' | 'SHORT',
    traderId: string,
    isExitOrReduce = false
  ): { key: string; existing?: SimVirtualPosition } {
    const cleanTrader = String(traderId || 'DEFAULT').trim() || 'DEFAULT';
    const scopedKey = `${cleanTrader}::${symbol}_${side}`;
    if (track.positions[scopedKey]) {
      return { key: scopedKey, existing: track.positions[scopedKey] };
    }
    // 兼容历史未分带单员键的旧单仓位
    const legacyKey = `${symbol}_${side}`;
    const legacy = track.positions[legacyKey];
    if (legacy && (!legacy.traderId || legacy.traderId === cleanTrader || legacy.traderId === 'DEFAULT')) {
      return { key: legacyKey, existing: legacy };
    }
    // 平/减仓时兜底匹配同币同方向唯一持仓或 DEFAULT 归属仓位，防止 traderId 解析差异导致残留
    if (isExitOrReduce) {
      const matchingEntries = Object.entries(track.positions).filter(
        ([, p]) => p && p.qty > 0 && p.symbol === symbol && p.positionSide === side
      );
      if (matchingEntries.length === 1) {
        const [onlyKey, onlyPos] = matchingEntries[0];
        if (cleanTrader === 'DEFAULT' || !onlyPos.traderId || onlyPos.traderId === 'DEFAULT') {
          return { key: onlyKey, existing: onlyPos };
        }
      }
    }
    return { key: scopedKey, existing: undefined };
  }

  private hasOtherTraderOpenOnSymbol(
    track: SimTrackLedgerState,
    symbol: string,
    traderId: string
  ): SimVirtualPosition | undefined {
    const cleanTrader = String(traderId || 'DEFAULT').trim() || 'DEFAULT';
    return Object.values(track.positions).find(
      (p) => p.symbol === symbol && p.qty > 0 && (p.traderId || 'DEFAULT') !== cleanTrader
    );
  }

  private openOrAddPosition(
    track: SimTrackLedgerState,
    cfg: SimScoutConfigSnapshot,
    posKey: string,
    symbol: string,
    side: 'LONG' | 'SHORT',
    marketPrice: number,
    qty: number,
    action: 'OPEN' | 'ADD' | 'RESCUE_ADD',
    reason: string,
    now: number,
    meta?: {
      traderId?: string;
      traderNickname?: string;
      exchange?: ScoutSourceExchange;
      lotId?: string;
      isolationKey?: string;
    }
  ): void {
    const isBuy = side === 'LONG';
    const execPrice = this.computeSlippedPrice(marketPrice, isBuy, cfg.simSlippagePct);
    const notional = execPrice * qty;
    const slippageCost = Math.abs(execPrice - marketPrice) * qty;
    const feeUsdt = notional * (cfg.simFeePct / 100);

    track.totalFeesUsdt = round4(track.totalFeesUsdt + feeUsdt);
    track.totalSlippageCostUsdt = round4(track.totalSlippageCostUsdt + slippageCost);
    track.realizedPnlUsdt = round4(track.realizedPnlUsdt - feeUsdt);

    const existing = track.positions[posKey];
    const traderId = meta?.traderId || existing?.traderId || 'DEFAULT';
    const traderNickname = meta?.traderNickname || existing?.traderNickname || traderId;
    const exchange = meta?.exchange || existing?.exchange || cfg.exchange;
    const isolationKey =
      meta?.isolationKey ||
      existing?.isolationKey ||
      buildScoutSymbolIsolationKey(cfg.scoutId, exchange, traderId, symbol);
    const lotId = existing?.lotId || meta?.lotId || generateCopyLotId('SIMLOT');

    if (!existing) {
      const initialUnrealized =
        side === 'LONG' ? (marketPrice - execPrice) * qty : (execPrice - marketPrice) * qty;
      track.positions[posKey] = {
        posId: `SIM_${track.trackType}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
        traderId,
        traderNickname,
        exchange,
        lotId,
        isolationKey,
        symbol,
        positionSide: side,
        qty,
        avgEntryPrice: execPrice,
        notionalUsdt: notional,
        currentMarkPrice: marketPrice,
        unrealizedPnlUsdt: round4(initialUnrealized),
        unrealizedPnlPct: this.calcPriceMovePct(side, execPrice, marketPrice),
        peakPnlPct: 0,
        rescueTakeover: false,
        rescueAddCount: 0,
        openFeesUsdt: feeUsdt,
        accumulatedFundingUsdt: 0,
        openedAt: now,
        lastFundingAt: now,
      };
    } else {
      const nextQty = existing.qty + qty;
      const weightedEntry =
        nextQty > 0 ? (existing.avgEntryPrice * existing.qty + execPrice * qty) / nextQty : execPrice;
      existing.qty = nextQty;
      existing.avgEntryPrice = weightedEntry;
      existing.notionalUsdt = nextQty * weightedEntry;
      existing.currentMarkPrice = marketPrice;
      existing.openFeesUsdt = round4(existing.openFeesUsdt + feeUsdt);
      if (!existing.lotId) existing.lotId = lotId;
      if (!existing.isolationKey) existing.isolationKey = isolationKey;
      if (!existing.traderId) existing.traderId = traderId;
      if (!existing.traderNickname) existing.traderNickname = traderNickname;
      this.updatePositionMark(existing, marketPrice);
    }

    this.recordTrade(track, {
      tradeId: `TRD_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      scoutId: cfg.scoutId,
      traderId,
      traderNickname,
      lotId,
      isolationKey,
      track: track.trackType,
      symbol,
      positionSide: side,
      action,
      marketPrice: round4(marketPrice),
      execPrice: round4(execPrice),
      qty: round4(qty),
      notionalUsdt: round2(notional),
      slippageCostUsdt: round4(slippageCost),
      feeUsdt: round4(feeUsdt),
      fundingUsdt: 0,
      realizedPnlUsdt: round4(-feeUsdt),
      reason,
      timestamp: now,
    });
  }

  private closeOrReducePosition(
    track: SimTrackLedgerState,
    cfg: SimScoutConfigSnapshot,
    posKey: string,
    symbol: string,
    side: 'LONG' | 'SHORT',
    marketPrice: number,
    closeFraction: number, // 0~1 (1 = full close)
    action: 'REDUCE' | 'CLOSE' | 'LIQUIDATED',
    reason: string,
    now: number
  ): void {
    const pos = track.positions[posKey];
    if (!pos || pos.qty <= 0) return;

    const fundingSettled = this.settlePositionFunding(track, pos, now);
    const ratio = Math.max(0.01, Math.min(1, closeFraction));
    const closeQty = ratio >= 0.999 ? pos.qty : pos.qty * ratio;

    // 平多单等价卖出，平空单等价买入
    const isBuy = side === 'SHORT';
    const execPrice = this.computeSlippedPrice(marketPrice, isBuy, cfg.simSlippagePct);
    const closeNotional = execPrice * closeQty;
    const slippageCost = Math.abs(execPrice - marketPrice) * closeQty;
    const feeUsdt = closeNotional * (cfg.simFeePct / 100);

    const priceDiff =
      side === 'LONG' ? execPrice - pos.avgEntryPrice : pos.avgEntryPrice - execPrice;
    const grossPnl = priceDiff * closeQty;
    const netTradePnl = grossPnl - feeUsdt;

    // 核算本笔闭环总净盈亏（包含对应比例的开仓手续费与资金费率以正确统计胜率与盈亏比）
    const attributedOpenFee = pos.openFeesUsdt * ratio;
    const attributedFunding = pos.accumulatedFundingUsdt * ratio;
    const fullCycleNetPnl = grossPnl - feeUsdt - attributedOpenFee - attributedFunding;

    track.totalFeesUsdt = round4(track.totalFeesUsdt + feeUsdt);
    track.totalSlippageCostUsdt = round4(track.totalSlippageCostUsdt + slippageCost);
    track.realizedPnlUsdt = round4(track.realizedPnlUsdt + netTradePnl);

    if (fullCycleNetPnl >= 0) {
      track.winCount += 1;
      track.grossProfitUsdt = round4(track.grossProfitUsdt + fullCycleNetPnl);
    } else {
      track.lossCount += 1;
      track.grossLossUsdt = round4(track.grossLossUsdt + Math.abs(fullCycleNetPnl));
    }

    this.recordTrade(track, {
      tradeId: `TRD_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      scoutId: cfg.scoutId,
      traderId: pos.traderId,
      traderNickname: pos.traderNickname,
      lotId: pos.lotId,
      isolationKey: pos.isolationKey,
      track: track.trackType,
      symbol,
      positionSide: side,
      action,
      marketPrice: round4(marketPrice),
      execPrice: round4(execPrice),
      qty: round4(closeQty),
      notionalUsdt: round2(closeNotional),
      slippageCostUsdt: round4(slippageCost),
      feeUsdt: round4(feeUsdt),
      fundingUsdt: round4(fundingSettled),
      realizedPnlUsdt: round2(fullCycleNetPnl),
      reason,
      timestamp: now,
    });

    if (ratio >= 0.999 || pos.qty - closeQty <= 1e-8) {
      delete track.positions[posKey];
    } else {
      pos.qty = pos.qty - closeQty;
      pos.notionalUsdt = pos.qty * pos.avgEntryPrice;
      pos.openFeesUsdt = Math.max(0, pos.openFeesUsdt - attributedOpenFee);
      pos.accumulatedFundingUsdt = Math.max(0, pos.accumulatedFundingUsdt - attributedFunding);
      this.updatePositionMark(pos, marketPrice);
    }
  }

  private applySignalToBaseline(
    track: SimTrackLedgerState,
    cfg: SimScoutConfigSnapshot,
    signal: ScoutFilteredSignal,
    marketPrice: number,
    targetQty: number,
    meta: {
      traderId: string;
      traderNickname: string;
      isolationKey: string;
      sameSymbolMode: SameSymbolMultiTraderMode;
    }
  ): void {
    const { key, existing } = this.resolvePositionKeyForSignal(
      track,
      signal.symbol,
      signal.positionSide,
      meta.traderId,
      signal.action === 'CLOSE' || signal.action === 'REDUCE'
    );
    if (meta.sameSymbolMode === 'FIRST_ONLY') {
      const blocker = this.hasOtherTraderOpenOnSymbol(track, signal.symbol, meta.traderId);
      if (blocker) return;
    }

    if (signal.action === 'OPEN' || signal.action === 'ADD') {
      const equity = this.computeTrackEquity(track);
      if (equity <= 10) return; // 对照组已模拟爆仓归零
      this.openOrAddPosition(
        track,
        cfg,
        key,
        signal.symbol,
        signal.positionSide,
        marketPrice,
        targetQty,
        signal.action,
        signal.action === 'OPEN'
          ? `对照组跟开仓 [${meta.traderNickname}]`
          : `对照组跟加仓 [${meta.traderNickname}]`,
        signal.timestamp,
        {
          traderId: meta.traderId,
          traderNickname: meta.traderNickname,
          exchange: signal.exchange,
          isolationKey: meta.isolationKey,
        }
      );
      return;
    }

    if (!existing) return;
    if (signal.action === 'CLOSE') {
      this.closeOrReducePosition(
        track,
        cfg,
        key,
        signal.symbol,
        signal.positionSide,
        marketPrice,
        1,
        'CLOSE',
        `对照组同步平仓 [${meta.traderNickname}]`,
        signal.timestamp
      );
    } else if (signal.action === 'REDUCE') {
      const fraction =
        signal.prevQty > 0 ? Math.min(0.95, Math.max(0.05, signal.deltaQty / signal.prevQty)) : 0.5;
      this.closeOrReducePosition(
        track,
        cfg,
        key,
        signal.symbol,
        signal.positionSide,
        marketPrice,
        fraction,
        'REDUCE',
        `对照组同步减仓 [${meta.traderNickname}]`,
        signal.timestamp
      );
    }
  }

  private applySignalToProtected(
    track: SimTrackLedgerState,
    cfg: SimScoutConfigSnapshot,
    signal: ScoutFilteredSignal,
    marketPrice: number,
    targetQty: number,
    meta: {
      traderId: string;
      traderNickname: string;
      isolationKey: string;
      sameSymbolMode: SameSymbolMultiTraderMode;
    }
  ): void {
    const { key, existing } = this.resolvePositionKeyForSignal(
      track,
      signal.symbol,
      signal.positionSide,
      meta.traderId,
      signal.action === 'CLOSE' || signal.action === 'REDUCE'
    );
    if (meta.sameSymbolMode === 'FIRST_ONLY') {
      const blocker = this.hasOtherTraderOpenOnSymbol(track, signal.symbol, meta.traderId);
      if (blocker) return; // 同币仅开首位模式：首位未平前忽略其他带单员的开/加/减/平信号
    }

    const currentExposureUsdt = Object.values(track.positions).reduce(
      (sum, p) => sum + Math.abs(p.notionalUsdt || p.qty * p.avgEntryPrice),
      0
    );
    const maxCapTotal = Number(cfg.maxTotalCapitalUsdt ?? cfg.maxNotionalUsdt ?? 0);

    if (signal.action === 'OPEN') {
      if (track.fusedStopTriggered) return;
      if (!existing && Object.keys(track.positions).length >= cfg.maxConcurrentPositions) {
        return; // 超过单路并发上限
      }
      if (maxCapTotal > 0 && currentExposureUsdt + targetQty * marketPrice > maxCapTotal) {
        return; // 超过单人最大资金上限
      }
      this.openOrAddPosition(
        track,
        cfg,
        key,
        signal.symbol,
        signal.positionSide,
        marketPrice,
        targetQty,
        'OPEN',
        `护航组独立开仓 [${meta.traderNickname}]`,
        signal.timestamp,
        {
          traderId: meta.traderId,
          traderNickname: meta.traderNickname,
          exchange: signal.exchange,
          isolationKey: meta.isolationKey,
        }
      );
      return;
    }

    if (signal.action === 'ADD') {
      if (track.fusedStopTriggered || cfg.onlyFirstEntryPerSymbol) return;
      if (!existing && Object.keys(track.positions).length >= cfg.maxConcurrentPositions) return;
      if (maxCapTotal > 0 && currentExposureUsdt + targetQty * marketPrice > maxCapTotal) return;
      this.openOrAddPosition(
        track,
        cfg,
        key,
        signal.symbol,
        signal.positionSide,
        marketPrice,
        targetQty,
        'ADD',
        `护航组可控加仓 [${meta.traderNickname}]`,
        signal.timestamp,
        {
          traderId: meta.traderId,
          traderNickname: meta.traderNickname,
          exchange: signal.exchange,
          isolationKey: meta.isolationKey,
        }
      );
      return;
    }

    if (!existing) return;
    this.updatePositionMark(existing, marketPrice);

    // 若已进入防爆仓单向接管状态且当前仍浮亏，屏蔽带单员割肉平仓信号！
    if (existing.rescueTakeover && existing.unrealizedPnlPct < 0.5) {
      return;
    }

    // 「自主止盈止损」模式只借入场，忽略带单员主动平仓信号
    if (cfg.exitStrategy === 'RESCUE_ONLY') {
      return;
    }

    if (signal.action === 'CLOSE') {
      this.closeOrReducePosition(
        track,
        cfg,
        key,
        signal.symbol,
        signal.positionSide,
        marketPrice,
        1,
        'CLOSE',
        cfg.exitStrategy === 'ASYMMETRIC_RESCUE'
          ? `混合策略盈利独立平仓 [${meta.traderNickname}]`
          : `随信号独立平仓 [${meta.traderNickname}]`,
        signal.timestamp
      );
    } else if (signal.action === 'REDUCE') {
      const fraction =
        signal.prevQty > 0 ? Math.min(0.95, Math.max(0.05, signal.deltaQty / signal.prevQty)) : 0.5;
      this.closeOrReducePosition(
        track,
        cfg,
        key,
        signal.symbol,
        signal.positionSide,
        marketPrice,
        fraction,
        'REDUCE',
        `随信号独立减仓锁利 [${meta.traderNickname}]`,
        signal.timestamp
      );
    }
  }

  private calcPriceMovePct(side: 'LONG' | 'SHORT', entryPrice: number, markPrice: number): number {
    if (entryPrice <= 0 || markPrice <= 0) return 0;
    const rawPct =
      side === 'LONG'
        ? ((markPrice - entryPrice) / entryPrice) * 100
        : ((entryPrice - markPrice) / entryPrice) * 100;
    return round4(rawPct);
  }

  private updatePositionMark(pos: SimVirtualPosition, markPrice: number): void {
    if (!Number.isFinite(markPrice) || markPrice <= 0) return;
    pos.currentMarkPrice = markPrice;
    const pnl =
      pos.positionSide === 'LONG'
        ? (markPrice - pos.avgEntryPrice) * pos.qty
        : (pos.avgEntryPrice - markPrice) * pos.qty;
    pos.unrealizedPnlUsdt = round4(pnl);
    pos.unrealizedPnlPct = this.calcPriceMovePct(pos.positionSide, pos.avgEntryPrice, markPrice);
    if (pos.unrealizedPnlPct > pos.peakPnlPct) {
      pos.peakPnlPct = pos.unrealizedPnlPct;
    }
  }

  /**
   * 实时盘口价格驱动：更新双轨浮盈亏、8H资金费率、移动止盈、模拟防爆仓接管与异常回撤熔断
   */
  public onPriceTick(priceLookup: (symbol: string) => number | undefined): void {
    if (this.ledgers.size === 0) return;
    const now = Date.now();
    const license = getScoutLicenseStatus();
    let changed = false;

    for (const ledger of this.ledgers.values()) {
      const cfg = ledger.config;
      const antiLiqActive = license.antiLiqEnabled && cfg.antiLiqTakeoverEnabled;

      // 1. 更新对照组持仓市值 & 爆仓检验
      for (const pos of Object.values(ledger.baselineTrack.positions)) {
        const px = priceLookup(pos.symbol);
        if (px && px > 0) {
          this.updatePositionMark(pos, px);
          const funding = this.settlePositionFunding(ledger.baselineTrack, pos, now);
          if (funding > 0) changed = true;
        }
      }
      if (this.computeTrackEquity(ledger.baselineTrack) <= 0) {
        const baselineEntries = Object.entries(ledger.baselineTrack.positions);
        if (baselineEntries.length > 0) {
          for (const [posKey, pos] of baselineEntries) {
            this.closeOrReducePosition(
              ledger.baselineTrack,
              cfg,
              posKey,
              pos.symbol,
              pos.positionSide,
              pos.currentMarkPrice || pos.avgEntryPrice,
              1,
              'LIQUIDATED',
              '对照组无保护触及模拟强平',
              now
            );
            ledger.baselineTrack.liquidatedCount += 1;
          }
          changed = true;
        }
      }

      // 2. 更新实验组（护航组）持仓市值 + 移动止盈 + 模拟防爆仓接管
      for (const [posKey, pos] of Object.entries(ledger.protectedTrack.positions)) {
        const px = priceLookup(pos.symbol);
        const markPx = px && px > 0 ? px : pos.currentMarkPrice;
        if (!markPx || markPx <= 0) continue;

        this.updatePositionMark(pos, markPx);
        const funding = this.settlePositionFunding(ledger.protectedTrack, pos, now);
        if (funding > 0) changed = true;

        // A. 移动止盈（MIXED / RESCUE_ONLY）：收益曾达 >= 3% 且回撤 35% 以上锁利出场
        if (
          (cfg.exitStrategy === 'ASYMMETRIC_RESCUE' || cfg.exitStrategy === 'RESCUE_ONLY') &&
          !pos.rescueTakeover &&
          pos.peakPnlPct >= 3.0 &&
          pos.unrealizedPnlPct <= pos.peakPnlPct * 0.65 &&
          pos.unrealizedPnlPct >= 1.2
        ) {
          this.closeOrReducePosition(
            ledger.protectedTrack,
            cfg,
            posKey,
            pos.symbol,
            pos.positionSide,
            markPx,
            1,
            'CLOSE',
            'TRAILING_TP_LOCK',
            now
          );
          ledger.protectedTrack.trailingExitCount += 1;
          changed = true;
          continue;
        }

        // B. RESCUE_ONLY 独立高盈利止盈
        if (cfg.exitStrategy === 'RESCUE_ONLY' && !pos.rescueTakeover && pos.unrealizedPnlPct >= 8.0) {
          this.closeOrReducePosition(
            ledger.protectedTrack,
            cfg,
            posKey,
            pos.symbol,
            pos.positionSide,
            markPx,
            1,
            'CLOSE',
            'AUTONOMOUS_TP_TARGET',
            now
          );
          ledger.protectedTrack.trailingExitCount += 1;
          changed = true;
          continue;
        }

        // C. 模拟防爆仓单向接管与摊低成本救赎
        if (antiLiqActive) {
          if (!pos.rescueTakeover && pos.unrealizedPnlPct <= cfg.rescueTriggerLossPct) {
            pos.rescueTakeover = true;
            pos.lastRescuePrice = markPx;
            ledger.protectedTrack.rescuedCount += 1;
            // 模拟首轮对冲护盘加仓 (0.5x) 拉低均价
            const cushionQty = pos.qty * 0.5;
            if (cushionQty > 0) {
              pos.rescueAddCount += 1;
              this.openOrAddPosition(
                ledger.protectedTrack,
                cfg,
                posKey,
                pos.symbol,
                pos.positionSide,
                markPx,
                cushionQty,
                'RESCUE_ADD',
                '防爆仓接管保护摊平',
                now,
                {
                  traderId: pos.traderId,
                  traderNickname: pos.traderNickname,
                  exchange: pos.exchange,
                  lotId: pos.lotId,
                  isolationKey: pos.isolationKey,
                }
              );
            }
            changed = true;
            continue;
          }

          if (pos.rescueTakeover) {
            // 若已成功解套达 +0.8% 微利，自动安全清仓结束救赎
            if (pos.unrealizedPnlPct >= 0.8) {
              this.closeOrReducePosition(
                ledger.protectedTrack,
                cfg,
                posKey,
                pos.symbol,
                pos.positionSide,
                markPx,
                1,
                'CLOSE',
                'RESCUE_BREAK_EVEN_EXIT',
                now
              );
              changed = true;
              continue;
            }

            // 二次补救缓冲（最多2轮，且偏离上次补救价 >= 6%）
            if (pos.rescueAddCount < 2 && pos.lastRescuePrice) {
              const adverseMovePct =
                pos.positionSide === 'LONG'
                  ? ((pos.lastRescuePrice - markPx) / pos.lastRescuePrice) * 100
                  : ((markPx - pos.lastRescuePrice) / pos.lastRescuePrice) * 100;
              if (adverseMovePct >= 6.0) {
                pos.rescueAddCount += 1;
                pos.lastRescuePrice = markPx;
                this.openOrAddPosition(
                  ledger.protectedTrack,
                  cfg,
                  posKey,
                  pos.symbol,
                  pos.positionSide,
                  markPx,
                  pos.qty * 0.4,
                  'RESCUE_ADD',
                  '防爆仓二次护盘缓冲',
                  now,
                  {
                    traderId: pos.traderId,
                    traderNickname: pos.traderNickname,
                    exchange: pos.exchange,
                    lotId: pos.lotId,
                    isolationKey: pos.isolationKey,
                  }
                );
                changed = true;
              }
            }
          }
        } else if (cfg.exitStrategy === 'RESCUE_ONLY' && pos.unrealizedPnlPct <= cfg.rescueTriggerLossPct) {
          // 未含防爆仓权且选择自主止盈止损时，按预设止损线硬截断亏损
          this.closeOrReducePosition(
            ledger.protectedTrack,
            cfg,
            posKey,
            pos.symbol,
            pos.positionSide,
            markPx,
            1,
            'CLOSE',
            'AUTONOMOUS_STOP_LOSS',
            now
          );
          ledger.protectedTrack.trailingExitCount += 1;
          changed = true;
        }
      }

      this.recomputeTrackMetrics(ledger.baselineTrack);
      this.recomputeTrackMetrics(ledger.protectedTrack);

      // D. 异常回撤熔断检查
      if (
        !ledger.protectedTrack.fusedStopTriggered &&
        ledger.protectedTrack.maxDrawdownPct >= cfg.abnormalDrawdownFusePct &&
        Object.keys(ledger.protectedTrack.positions).length > 0
      ) {
        ledger.protectedTrack.fusedStopTriggered = true;
        for (const [posKey, pos] of Object.entries(ledger.protectedTrack.positions)) {
          this.closeOrReducePosition(
            ledger.protectedTrack,
            cfg,
            posKey,
            pos.symbol,
            pos.positionSide,
            pos.currentMarkPrice || pos.avgEntryPrice,
            1,
            'CLOSE',
            'ABNORMAL_DRAWDOWN_FUSE',
            now
          );
        }
        this.recomputeTrackMetrics(ledger.protectedTrack);
        changed = true;
      }

      if (changed) {
        ledger.lastUpdatedAt = now;
      }
    }

    if (changed) {
      this.scheduleSave();
      this.notifyChange();
    }
  }

  private computeTrackEquity(track: SimTrackLedgerState): number {
    let unrealized = 0;
    for (const pos of Object.values(track.positions)) {
      unrealized += pos.unrealizedPnlUsdt;
    }
    return track.initialCapitalUsdt + track.realizedPnlUsdt + unrealized;
  }

  private recomputeTrackMetrics(track: SimTrackLedgerState): void {
    const equity = this.computeTrackEquity(track);
    if (equity > track.peakEquityUsdt) {
      track.peakEquityUsdt = round4(equity);
    }
    if (track.peakEquityUsdt > 0) {
      const ddPct = ((track.peakEquityUsdt - Math.max(0, equity)) / track.peakEquityUsdt) * 100;
      if (ddPct > track.maxDrawdownPct) {
        track.maxDrawdownPct = round2(Math.min(100, ddPct));
      }
    }
  }

  private buildTrackSummary(track: SimTrackLedgerState): SimTrackSummary {
    let unrealized = 0;
    const posList = Object.values(track.positions);
    for (const p of posList) unrealized += p.unrealizedPnlUsdt;

    const equity = Math.max(0, track.initialCapitalUsdt + track.realizedPnlUsdt + unrealized);
    const netPnlUsdt = equity - track.initialCapitalUsdt;
    const netRoiPct =
      track.initialCapitalUsdt > 0 ? (netPnlUsdt / track.initialCapitalUsdt) * 100 : 0;
    const closedCount = track.winCount + track.lossCount;
    const winRate = closedCount > 0 ? (track.winCount / closedCount) * 100 : 0;
    const profitFactor =
      track.grossLossUsdt > 0
        ? track.grossProfitUsdt / track.grossLossUsdt
        : track.grossProfitUsdt > 0
          ? 9.99
          : 0;

    return {
      initialCapitalUsdt: round2(track.initialCapitalUsdt),
      equityUsdt: round2(equity),
      netPnlUsdt: round2(netPnlUsdt),
      netRoiPct: round2(netRoiPct),
      unrealizedPnlUsdt: round2(unrealized),
      realizedPnlUsdt: round2(track.realizedPnlUsdt),
      winRate: round2(winRate),
      maxDrawdownPct: round2(track.maxDrawdownPct),
      profitFactor: round2(profitFactor),
      totalTrades: track.trades.length,
      winCount: track.winCount,
      lossCount: track.lossCount,
      totalFeesUsdt: round2(track.totalFeesUsdt),
      totalFundingUsdt: round4(track.totalFundingUsdt),
      totalSlippageCostUsdt: round2(track.totalSlippageCostUsdt),
      rescuedCount: track.rescuedCount,
      trailingExitCount: track.trailingExitCount,
      liquidatedCount: track.liquidatedCount,
      activePositionsCount: posList.length,
      fusedStopTriggered: track.fusedStopTriggered,
    };
  }

  private buildScoutReport(ledger: ScoutSimLedgerInternal): SimScoutReport {
    const baseline = this.buildTrackSummary(ledger.baselineTrack);
    const prot = this.buildTrackSummary(ledger.protectedTrack);

    const outperformPct = round2(prot.netRoiPct - baseline.netRoiPct);
    const drawdownReductionPct = round2(baseline.maxDrawdownPct - prot.maxDrawdownPct);

    const minClosed = 3;
    const minRoi = 5;
    const maxDdAllowed = Math.min(15, ledger.config.abnormalDrawdownFusePct || 15);
    const minWinRate = 50;
    const currentClosed = prot.winCount + prot.lossCount;

    const hasEnoughTrades = currentClosed >= minClosed;
    const hasPositiveRoiTarget = prot.netRoiPct > minRoi;
    const isDrawdownControlled = prot.maxDrawdownPct <= maxDdAllowed && !prot.fusedStopTriggered;
    const hasHealthyWinOrPf = prot.winRate >= minWinRate || prot.profitFactor >= 1.2;

    const readyToGraduate =
      hasEnoughTrades && hasPositiveRoiTarget && isDrawdownControlled && hasHealthyWinOrPf;

    let graduateReason = '正在积累模拟实盘样本（需满足 ≥3 笔闭环、正收益 > 5% 且回撤受控）';
    if (readyToGraduate) {
      graduateReason = `已连续达标！净收益 +${prot.netRoiPct}%（跑赢原版 ${
        outperformPct >= 0 ? '+' : ''
      }${outperformPct}%），最大回撤仅 ${prot.maxDrawdownPct}%，可安心一键转实盘！`;
    } else if (hasEnoughTrades && !hasPositiveRoiTarget) {
      graduateReason = `已完成 ${currentClosed} 笔闭环成交，当前净收益 ${prot.netRoiPct}%（距 +5% 毕业线还差 ${round2(
        minRoi - prot.netRoiPct
      )}%）`;
    } else if (!isDrawdownControlled) {
      graduateReason = `当前最大回撤 ${prot.maxDrawdownPct}% 超出安全阈值 ${maxDdAllowed}%，暂不建议毕业转实盘`;
    }

    const mergedTrades = [...ledger.protectedTrack.trades, ...ledger.baselineTrack.trades]
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, 80);

    return {
      scoutId: ledger.config.scoutId,
      scoutName: ledger.config.scoutName,
      exchange: ledger.config.exchange,
      boundTraderNickname: ledger.config.boundTraderNickname,
      sameSymbolMultiTraderMode: scoutSignalMonitor.getScoutSameSymbolMode(ledger.config.scoutId),
      dualTrackCompareEnabled: ledger.config.dualTrackCompareEnabled,
      totalSignalsProcessed: ledger.totalSignalsProcessed,
      baseline,
      protected: prot,
      outperformPct,
      drawdownReductionPct,
      readyToGraduate,
      graduateReason,
      graduationProgress: {
        minClosedTradesRequired: minClosed,
        currentClosedTrades: currentClosed,
        minNetRoiPctRequired: minRoi,
        currentNetRoiPct: prot.netRoiPct,
        maxDrawdownPctAllowed: maxDdAllowed,
        currentDrawdownPct: prot.maxDrawdownPct,
        minWinRateRequired: minWinRate,
        currentWinRate: prot.winRate,
        checks: {
          hasEnoughTrades,
          hasPositiveRoiTarget,
          isDrawdownControlled,
          hasHealthyWinOrPf,
        },
      },
      openPositions: {
        baseline: Object.values(ledger.baselineTrack.positions),
        protected: Object.values(ledger.protectedTrack.positions),
      },
      trades: mergedTrades,
      lastUpdatedAt: ledger.lastUpdatedAt,
    };
  }

  public getReport(activeScoutId?: string): SimEngineReportResponse {
    const reportsByScout: Record<string, SimScoutReport> = {};
    const leaderboardUnsorted: Omit<SimLeaderboardEntry, 'rank'>[] = [];

    for (const ledger of this.ledgers.values()) {
      const report = this.buildScoutReport(ledger);
      reportsByScout[report.scoutId] = report;

      leaderboardUnsorted.push({
        scoutId: report.scoutId,
        scoutName: report.scoutName,
        exchange: report.exchange,
        boundTraderNickname: report.boundTraderNickname,
        virtualCapitalUsdt: report.protected.initialCapitalUsdt,
        baselineNetRoiPct: report.baseline.netRoiPct,
        baselineMaxDdPct: report.baseline.maxDrawdownPct,
        protectedNetRoiPct: report.protected.netRoiPct,
        protectedNetPnlUsdt: report.protected.netPnlUsdt,
        protectedWinRate: report.protected.winRate,
        protectedMaxDdPct: report.protected.maxDrawdownPct,
        protectedProfitFactor: report.protected.profitFactor,
        outperformPct: report.outperformPct,
        rescuedCount: report.protected.rescuedCount,
        totalTrades: report.protected.totalTrades,
        activePositionsCount: report.protected.activePositionsCount,
        readyToGraduate: report.readyToGraduate,
      });
    }

    leaderboardUnsorted.sort((a, b) => {
      if (a.readyToGraduate !== b.readyToGraduate) return a.readyToGraduate ? -1 : 1;
      if (b.protectedNetRoiPct !== a.protectedNetRoiPct) {
        return b.protectedNetRoiPct - a.protectedNetRoiPct;
      }
      return b.outperformPct - a.outperformPct;
    });

    const leaderboard: SimLeaderboardEntry[] = leaderboardUnsorted.map((item, idx) => ({
      rank: idx + 1,
      ...item,
    }));

    const normalizedActiveId = activeScoutId
      ? parseScoutTargetKey(activeScoutId).parentScoutId || activeScoutId
      : undefined;
    const activeReport =
      (normalizedActiveId && reportsByScout[normalizedActiveId]) ||
      (leaderboard[0] ? reportsByScout[leaderboard[0].scoutId] : null);

    return {
      updatedAt: Date.now(),
      leaderboard,
      reportsByScout,
      activeReport,
    };
  }
}

export const scoutSimulationEngine = new ScoutSimulationEngine();
