/**
 * 3. 阶梯防爆换仓循环 — 浏览器模拟盘适配桥接层 (7 节点独立原 A / 原 B 子账本版)
 * 仅运行于模拟盘链路，严禁引入 Node 原生模块 (fs/path)。
 *
 * 职责：
 * 1. 维护每个模拟币种的 HedgeCycleState（含 sevenNodeState 独立原 A / 原 B / 对冲子账本）内存态与专属缓存；
 * 2. 读取 klineMultiTfStore 1h K 线并保留显式降级状态与提示；
 * 3. 严格区分同币种下的 legA、独立子账本 legB、反向对冲 hedgePos，绝不在合并/晋升条件达成前混仓；
 * 4. 调用 runStaircaseTick 逐节点补齐推进，并串行执行砍 A、开/补 B、开/平对冲、合并/补足、全平重建动作。
 */
import { Position, PositionSide } from '../../types';
import { klineMultiTfStore } from '../klineMultiTfStore';
import { normalizeSymbol } from '../symbolUtils';
import {
  calcFourStepAmountFromTotal,
  clearStaircaseBrowserCache,
  createPendingDirectionState,
  evaluate1hAmplitude,
  type AmplitudeRangeConfig,
  type Direction,
  type HedgeCycleState,
  type Kline1hSample,
  type OrderExecutionReport,
} from './strategyEngine';
import {
  DEFAULT_STAIRCASE_CONFIG,
  createInitialSevenNodeState,
  getOppositeSide,
  runStaircaseTick,
  type StaircaseConfig,
  type StaircaseCycleState,
  type StaircaseDecision,
} from './sevenNodeCycle';
import {
  buildSevenNodeParamsFromTier,
  calcAvg1HKlineAmplitude,
  normalizeFourTierVolatilityConfig,
  resolveActiveVolatilityThresholds,
  type FourTierVolatilityConfig,
  type ResolvedTierThresholds,
} from './fourTierVolatility';

export const STAIRCASE_SIM_STATE_STORAGE_KEY = 'staircase_hedge_sim_state_v1';
export const STAIRCASE_LIVE_STATE_STORAGE_KEY = 'staircase_hedge_live_state_v1';
export const SEVEN_NODE_LEG_B_PREFIX = 'SEVEN_B_';
export const SEVEN_NODE_LEG_B_TAG = '七节点子账本B';

export interface StaircaseSimExecutionActions {
  /** 在模拟盘开立/追加反手对冲仓，返回是否成功落地 */
  openHedge: (
    mainPos: Position,
    hedgeSide: PositionSide,
    amountU: number,
    markPrice: number,
    reason: string
  ) => boolean;
  /** 仅平掉对冲仓，返回是否已移除 */
  closeHedge: (hedgePos: Position, reason: string) => boolean;
  /** 仅平掉主仓，返回是否已移除 */
  closeMain: (mainPos: Position, reason: string) => boolean;
  /** 原子双向全平，返回是否已清空 */
  closePair: (mainPos: Position, hedgePos: Position, reason: string) => boolean;
  /** 向已有主仓补入金额 */
  addMainLeg: (
    mainPos: Position,
    addAmountU: number,
    markPrice: number,
    reason: string
  ) => { filledQty: number; avgPrice: number; filledAmountU: number } | null;
  /** 换仓反手开立新主仓 */
  reverseOpenMain: (
    symbol: string,
    side: PositionSide,
    amountU: number,
    markPrice: number,
    reason: string
  ) => { filledQty: number; avgPrice: number; filledAmountU: number } | null;
  /** 部分清退主仓数量 */
  trimMain?: (
    mainPos: Position,
    closeQty: number,
    markPrice: number,
    reason: string
  ) => { filledQty: number; avgPrice: number; filledAmountU: number } | null;
  /** 7 节点专用：砍仓原 A 指定金额（节点 7 可归零） */
  cutMainA?: (
    mainPos: Position,
    cutAmountU: number,
    markPrice: number,
    reason: string
  ) => { filledQty: number; avgPrice: number; filledAmountU: number } | null;
  /** 7 节点专用：新开或补入独立子账本原 B（严禁与原 A 合并） */
  openOrAddSubLedgerB?: (
    symbol: string,
    side: PositionSide,
    addAmountU: number,
    markPrice: number,
    reason: string
  ) => { filledQty: number; avgPrice: number; filledAmountU: number } | null;
  /** 7 节点专用：合并原 B 至原 A、节点 7 晋升原 B 为 A，或节点 1/3/5 补足原 A 至初始金额 */
  mergeBIntoMainA?: (
    symbol: string,
    side: PositionSide,
    mainPos: Position | null,
    legBPos: Position | null,
    restoreToAmountU: number | null,
    promoteBToA: boolean,
    markPrice: number,
    reason: string
  ) => boolean;
  /** 7 节点专用：节点 7 续跌达标时全平该币 A/B/对冲 并新建原 A（reopenAmountU<=0 时仅全平不重开） */
  fullClearAndReopenA?: (
    symbol: string,
    side: PositionSide,
    reopenAmountU: number,
    markPrice: number,
    reason: string
  ) => boolean;
  /** 可选：读取实时持仓数组（防止跳节点连续动作时复用循环前旧快照） */
  getLivePositions?: () => Position[];
  /** 可选日志回调 */
  onLog?: (level: 'INFO' | 'WARNING' | 'SUCCESS', message: string) => void;
}

export type StaircaseLiveOrderPurpose =
  | 'CUT_A'
  | 'OPEN_HEDGE'
  | 'OPEN_B'
  | 'ADD_B'
  | 'CLOSE_HEDGE'
  | 'CLOSE_MAIN'
  | 'RESTORE_A'
  | 'REOPEN_A';

export interface StaircaseLiveOrderRequest {
  symbol: string;
  exchange: 'BINANCE' | 'OKX';
  side: PositionSide;
  action: 'OPEN' | 'CLOSE';
  quantity?: number;
  amountUsdt?: number;
  leverage: number;
  reason: string;
  purpose: StaircaseLiveOrderPurpose;
  /** 可选：中间分步单（如双腿并行平仓或待紧跟开对冲/重建）暂缓触发即时全量对账，由终态腿统一同步 */
  deferSync?: boolean;
}

export interface StaircaseLiveOrderResult {
  success: boolean;
  filledQty: number;
  avgPrice: number;
  filledAmountU: number;
  orderId?: string;
  error?: string;
  filledConfirmed?: boolean;
  isPartialFill?: boolean;
  unconfirmedFill?: boolean;
  adjustedByMinNotional?: boolean;
  minNotional?: number;
}

export interface StaircaseLiveTradeLogEvent {
  symbol: string;
  exchange: 'BINANCE' | 'OKX';
  purpose: StaircaseLiveOrderPurpose;
  side: PositionSide;
  action: 'OPEN' | 'CLOSE';
  nodeTriggered?: number;
  filledQty: number;
  avgPrice: number;
  filledAmountU: number;
  orderId?: string;
  reason: string;
  entryPriceHint?: number;
  mainEntryIdHint?: string;
}

function cloneSevenNodeState(sn: StaircaseCycleState): StaircaseCycleState {
  return {
    ...sn,
    legA: { ...sn.legA },
    legB: { ...sn.legB },
    hedge: { ...sn.hedge },
  };
}

function roundU2(val: number): number {
  return Math.round(val * 100) / 100;
}

function calcDirectionalCutLossU(
  side: Direction,
  entryPrice: number,
  cutQty: number,
  execPrice: number
): number {
  if (!(entryPrice > 0) || !(cutQty > 0) || !(execPrice > 0)) return 0;
  const pnl =
    side === 'LONG' ? (execPrice - entryPrice) * cutQty : (entryPrice - execPrice) * cutQty;
  return pnl < 0 ? Math.abs(pnl) : 0;
}

function mergeRealLegFill(
  existingU: number,
  existingQty: number,
  existingAvg: number,
  addQty: number,
  fillPrice: number,
  fillAmountU?: number
): { amountU: number; qty: number; avgEntryPrice: number } {
  const safeAddQty = Math.max(0, addQty);
  const safePrice = fillPrice > 0 ? fillPrice : existingAvg;
  const resolvedAddU =
    fillAmountU !== undefined && Number.isFinite(fillAmountU) && fillAmountU > 0
      ? fillAmountU
      : safeAddQty * safePrice;
  const baseQty = Math.max(0, existingQty);
  const totalQty = baseQty + safeAddQty;
  const baseNotional = baseQty > 0 && existingAvg > 0 ? baseQty * existingAvg : Math.max(0, existingU);
  const addNotional = safeAddQty > 0 && safePrice > 0 ? safeAddQty * safePrice : resolvedAddU;
  const avgEntryPrice = totalQty > 0 ? (baseNotional + addNotional) / totalQty : safePrice;
  return {
    amountU: roundU2(Math.max(0, existingU) + resolvedAddU),
    qty: totalQty,
    avgEntryPrice,
  };
}

export interface StaircaseLatencyLegMetric {
  purpose: StaircaseLiveOrderPurpose;
  dispatchAt: number;
  dispatchPrice: number;
  fillAvgPrice: number;
  slippagePct: number;
  dispatchToFillMs: number;
  success: boolean;
}

export interface StaircaseLatencyMetrics {
  readMs: number;
  decideMs: number;
  dispatchToFillMs: number;
  updateMs: number;
  totalMs: number;
  triggerPrice: number;
  legs: StaircaseLatencyLegMetric[];
}

export interface StaircaseSimTickResult {
  symbol: string;
  state: HedgeCycleState;
  events: string[];
  reports: OrderExecutionReport[];
  decisions?: StaircaseDecision[];
  actionTaken: boolean;
  latencyMs?: StaircaseLatencyMetrics;
}

function perfNowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function roundMs1(ms: number): number {
  return Math.round(Math.max(0, ms) * 10) / 10;
}

function calcPriceSlippagePct(dispatchPrice: number, fillPrice: number): number {
  if (!(dispatchPrice > 0) || !(fillPrice > 0)) return 0;
  return ((fillPrice - dispatchPrice) / dispatchPrice) * 100;
}

function formatSignedPct3(pct: number): string {
  const safe = Number.isFinite(pct) ? pct : 0;
  return `${safe >= 0 ? '+' : ''}${safe.toFixed(3)}%`;
}

function toPositionSide(dir: Direction): PositionSide {
  return dir === 'LONG' ? PositionSide.LONG : PositionSide.SHORT;
}

function toDirection(side: PositionSide): Direction {
  return side === PositionSide.SHORT ? 'SHORT' : 'LONG';
}

function calcPositionAmountU(p: Position, fallbackPrice: number): number {
  const costU = Number(p.cost_usdt);
  if (Number.isFinite(costU) && costU > 0) return costU;
  const initU = Number(p.initialAmountUsdt);
  if (Number.isFinite(initU) && initU > 0) return initU;
  const marginU = Number(p.margin);
  if (Number.isFinite(marginU) && marginU > 0) return marginU;
  const qty = Number(p.amount || 0);
  const price = Number(p.entryPrice || p.markPrice || fallbackPrice || 0);
  const derived = qty * price;
  return Number.isFinite(derived) && derived > 0 ? derived : 0;
}

function isLegBPosition(p: Position): boolean {
  return (
    String(p.entryId || '').startsWith(SEVEN_NODE_LEG_B_PREFIX) ||
    String(p.triggerReason || '').includes(SEVEN_NODE_LEG_B_TAG)
  );
}

function makeOrderReport(
  symbol: string,
  action: string,
  status: OrderExecutionReport['status'],
  filledQty: number,
  avgPrice: number,
  filledAmountU: number,
  now: number,
  error?: string
): OrderExecutionReport {
  const id = `SN_${symbol}_${action}_${now}`;
  return {
    intentId: id,
    clientOrderId: id.slice(0, 32),
    status,
    filledQty,
    avgPrice,
    filledAmountU,
    executedAt: now,
    error,
  };
}

function readKlines1hFromStore(symbol: string): Kline1hSample[] {
  try {
    const raw = klineMultiTfStore.getKlinesSync(symbol, '1h', 1);
    if (!Array.isArray(raw) || raw.length === 0) return [];
    return raw
      .map((k) => ({
        open: Number(k.open),
        high: Number(k.high),
        low: Number(k.low),
        close: Number(k.close),
        openTime: Number(k.time),
      }))
      .filter((k) => Number.isFinite(k.high) && Number.isFinite(k.low) && k.low > 0 && k.high >= k.low);
  } catch {
    return [];
  }
}

export class StaircaseSimBridge {
  private readonly simStates = new Map<string, HedgeCycleState>();
  private readonly liveStates = new Map<string, HedgeCycleState>();
  private get states(): Map<string, HedgeCycleState> {
    return this.simStates;
  }
  private readonly lastDegradedLogAt = new Map<string, number>();
  private readonly liveInFlight = new Set<string>();
  private readonly liveFailureBackoffUntil = new Map<string, number>();
  private readonly liveSpikeConfirmMap = new Map<string, { actionKey: string; firstSeenAt: number; hitCount: number }>();
  private readonly klineEvalCache = new Map<string, {
    sig: string;
    ampEval: ReturnType<typeof evaluate1hAmplitude>;
    fourTierAvgAmplitude: number | undefined;
    resolvedTier: ResolvedTierThresholds | undefined;
    tierOverrides: Partial<StaircaseConfig>;
    hasKlinesWithOpen: boolean;
  }>();
  private readonly getKlines1h: (symbol: string) => Kline1hSample[];
  private readonly persistToStorage: boolean;
  private lastPersistedSimJson: string | null = null;
  private lastPersistedLiveJson: string | null = null;
  private lastPersistSimAt = 0;
  private lastPersistLiveAt = 0;

  constructor(options?: {
    getKlines1h?: (symbol: string) => Kline1hSample[];
    persistToStorage?: boolean;
  }) {
    this.getKlines1h = options?.getKlines1h ?? readKlines1hFromStore;
    this.persistToStorage = options?.persistToStorage ?? true;
    if (this.persistToStorage) {
      this.hydrateFromStorage();
    }
  }

  private getStatesMap(isLive: boolean = false): Map<string, HedgeCycleState> {
    return isLive ? this.liveStates : this.simStates;
  }

  private hydrateFromStorage(): void {
    if (typeof window === 'undefined' || !window.localStorage) return;
    try {
      const rawSim = window.localStorage.getItem(STAIRCASE_SIM_STATE_STORAGE_KEY);
      if (rawSim) {
        const parsedSim = JSON.parse(rawSim) as Record<string, HedgeCycleState>;
        if (parsedSim && typeof parsedSim === 'object') {
          for (const [sym, st] of Object.entries(parsedSim)) {
            if (st && typeof st === 'object' && st.symbol) {
              if (st.isLiveMode === true) {
                this.liveStates.set(normalizeSymbol(sym), st);
              } else {
                this.simStates.set(normalizeSymbol(sym), st);
              }
            }
          }
          this.lastPersistedSimJson = rawSim;
        }
      }
    } catch {
      // 忽略损坏缓存
    }
    try {
      const rawLive = window.localStorage.getItem(STAIRCASE_LIVE_STATE_STORAGE_KEY);
      if (rawLive) {
        const parsedLive = JSON.parse(rawLive) as Record<string, HedgeCycleState>;
        if (parsedLive && typeof parsedLive === 'object') {
          for (const [sym, st] of Object.entries(parsedLive)) {
            if (st && typeof st === 'object' && st.symbol) {
              this.liveStates.set(normalizeSymbol(sym), { ...st, isLiveMode: true });
            }
          }
          this.lastPersistedLiveJson = rawLive;
        }
      }
    } catch {
      // 忽略损坏缓存
    }
  }

  private persistToStorageSafe(force: boolean = false, isLive: boolean = false): void {
    if (!this.persistToStorage || typeof window === 'undefined' || !window.localStorage) return;
    const now = Date.now();
    const lastAt = isLive ? this.lastPersistLiveAt : this.lastPersistSimAt;
    if (!force && now - lastAt < 1500) return;
    try {
      const map = this.getStatesMap(isLive);
      const storageKey = isLive ? STAIRCASE_LIVE_STATE_STORAGE_KEY : STAIRCASE_SIM_STATE_STORAGE_KEY;
      const obj: Record<string, HedgeCycleState> = {};
      for (const [sym, st] of map.entries()) {
        obj[sym] = st;
      }
      const serialized = JSON.stringify(obj);
      const prevJson = isLive ? this.lastPersistedLiveJson : this.lastPersistedSimJson;
      if (serialized === prevJson) return;
      if (isLive) {
        this.lastPersistedLiveJson = serialized;
        this.lastPersistLiveAt = now;
      } else {
        this.lastPersistedSimJson = serialized;
        this.lastPersistSimAt = now;
      }
      window.localStorage.setItem(storageKey, serialized);
    } catch {
      // 忽略隐私模式/配额异常
    }
  }

  public hydrateLiveStatesFromServer(
    serverStates: Record<string, HedgeCycleState | null | undefined>,
    activeSymbols?: Set<string>
  ): number {
    if (!serverStates || typeof serverStates !== 'object') return 0;
    let restoredCount = 0;
    for (const [rawSym, st] of Object.entries(serverStates)) {
      if (!st || typeof st !== 'object' || !st.symbol) continue;
      const normSym = normalizeSymbol(rawSym || st.symbol);
      if (this.liveInFlight.has(normSym)) continue;
      if (activeSymbols && activeSymbols.size > 0 && !activeSymbols.has(normSym)) {
        continue;
      }
      const local = this.liveStates.get(normSym);
      const serverUpdated = Number(st.updatedAt || st.lastReconciledAt || 0);
      const localUpdated = Number(local?.updatedAt || local?.lastReconciledAt || 0);
      if (!local || serverUpdated > localUpdated) {
        this.liveStates.set(normSym, { ...st, isLiveMode: true });
        restoredCount++;
      }
    }
    if (restoredCount > 0) {
      this.persistToStorageSafe(true, true);
    }
    return restoredCount;
  }

  public getSymbolState(symbol: string, isLive?: boolean): HedgeCycleState | null {
    const norm = normalizeSymbol(symbol);
    if (isLive === true) return this.liveStates.get(norm) ?? null;
    if (isLive === false) return this.simStates.get(norm) ?? null;
    return this.liveStates.get(norm) ?? this.simStates.get(norm) ?? null;
  }

  public getAllStates(isLive?: boolean): Record<string, HedgeCycleState> {
    const out: Record<string, HedgeCycleState> = {};
    if (isLive === undefined) {
      for (const [sym, st] of this.simStates.entries()) {
        out[sym] = st;
      }
      for (const [sym, st] of this.liveStates.entries()) {
        out[sym] = st;
      }
      return out;
    }
    const map = this.getStatesMap(isLive);
    for (const [sym, st] of map.entries()) {
      out[sym] = st;
    }
    return out;
  }

  public isSymbolLiveInFlight(symbol: string): boolean {
    return this.liveInFlight.has(normalizeSymbol(symbol));
  }

  public reconcileActiveSymbols(activeSymbols: Set<string>, isLive?: boolean): string[] {
    const modes: boolean[] = isLive === undefined ? [false, true] : [isLive];
    const cleared: string[] = [];
    for (const modeLive of modes) {
      const map = this.getStatesMap(modeLive);
      if (map.size === 0) continue;
      let modeCleared = false;
      for (const sym of Array.from(map.keys())) {
        if (modeLive && this.liveInFlight.has(sym)) continue;
        if (!activeSymbols.has(sym)) {
          map.delete(sym);
          this.lastDegradedLogAt.delete(sym);
          this.klineEvalCache.delete(sym);
          if (modeLive) {
            this.liveFailureBackoffUntil.delete(sym);
            this.liveSpikeConfirmMap.delete(sym);
          }
          cleared.push(sym);
          modeCleared = true;
        }
      }
      if (modeCleared) {
        this.persistToStorageSafe(true, modeLive);
      }
    }
    return cleared;
  }

  public resetSymbol(symbol: string, isLive?: boolean): void {
    const norm = normalizeSymbol(symbol);
    const modes: boolean[] = isLive === undefined ? [false, true] : [isLive];
    for (const modeLive of modes) {
      const map = this.getStatesMap(modeLive);
      if (map.has(norm)) {
        map.delete(norm);
        this.persistToStorageSafe(true, modeLive);
      }
    }
    this.lastDegradedLogAt.delete(norm);
    this.klineEvalCache.delete(norm);
    if (isLive !== false) {
      this.liveInFlight.delete(norm);
      this.liveFailureBackoffUntil.delete(norm);
      this.liveSpikeConfirmMap.delete(norm);
    }
  }

  public resetAll(isLive?: boolean): void {
    if (isLive === undefined || isLive === false) {
      this.simStates.clear();
      this.lastPersistedSimJson = null;
      clearStaircaseBrowserCache(STAIRCASE_SIM_STATE_STORAGE_KEY);
    }
    if (isLive === undefined || isLive === true) {
      this.liveStates.clear();
      this.liveInFlight.clear();
      this.liveFailureBackoffUntil.clear();
      this.liveSpikeConfirmMap.clear();
      this.lastPersistedLiveJson = null;
      clearStaircaseBrowserCache(STAIRCASE_LIVE_STATE_STORAGE_KEY);
    }
    if (isLive === undefined) {
      this.lastDegradedLogAt.clear();
      this.klineEvalCache.clear();
    }
  }

  /**
   * 同步 7 节点子账本状态至外层 HedgeCycleState（兼容现有 UI 监控面板展示）
   */
  private syncOuterState(
    base: HedgeCycleState,
    sn: StaircaseCycleState,
    now: number,
    completedRounds: number,
    baseAmountU: number,
    stageOverride?: HedgeCycleState['stage'],
    trackedLegAEntryId?: string,
    isLiveMode?: boolean
  ): HedgeCycleState {
    const mainTotalU = Math.round((sn.legA.amountU + sn.legB.amountU) * 100) / 100;
    const mainTotalQty = sn.legA.qty + sn.legB.qty;
    const legs = [];
    if (sn.legA.amountU > 0 && sn.legA.qty > 0) {
      legs.push({
        legIndex: 1,
        entryPrice: sn.legA.entryPrice,
        amountU: sn.legA.amountU,
        qty: sn.legA.qty,
        openedAt: now,
      });
    }
    if (sn.legB.amountU > 0 && sn.legB.qty > 0) {
      legs.push({
        legIndex: legs.length + 1,
        entryPrice: sn.legB.avgEntryPrice,
        amountU: sn.legB.amountU,
        qty: sn.legB.qty,
        openedAt: now,
      });
    }

    const weightedMainAvg =
      mainTotalQty > 0
        ? (sn.legA.qty * sn.legA.entryPrice + sn.legB.qty * sn.legB.avgEntryPrice) / mainTotalQty
        : sn.legA.entryPrice;

    const maxRounds = Math.max(1, base.maxRounds || 3);
    const resolvedStage: HedgeCycleState['stage'] =
      stageOverride ??
      (completedRounds >= maxRounds && mainTotalQty <= 0 && sn.hedge.qty <= 0
        ? 'ALL_DONE'
        : 'RUNNING');

    return {
      ...base,
      enabled: true,
      isLiveMode: isLiveMode ?? base.isLiveMode ?? false,
      slotTotalAmountU: baseAmountU,
      fourStepAmountsU: calcFourStepAmountFromTotal(baseAmountU),
      currentDirection: sn.side,
      currentRound:
        resolvedStage === 'ALL_DONE'
          ? maxRounds
          : Math.min(maxRounds, Math.max(1, completedRounds + 1)),
      completedRounds,
      stage: resolvedStage,
      mainPosition:
        mainTotalQty > 0 || sn.legA.entryPrice > 0
          ? {
              direction: sn.side,
              sideTag: 'MAIN',
              legs,
              avgEntryPrice: weightedMainAvg,
              totalAmountU: mainTotalU,
              totalQty: mainTotalQty,
              peakProfitPct: 0,
              peakPrice: sn.legA.entryPrice,
              adoptedFromExisting: true,
              initialQty: sn.legA.qty,
              positionTag: sn.legA.tag,
            }
          : null,
      hedgePosition:
        sn.hedge.amountU > 0 && sn.hedge.qty > 0
          ? {
              direction: getOppositeSide(sn.side),
              sideTag: 'HEDGE',
              legs: [
                {
                  legIndex: 1,
                  entryPrice: sn.hedge.avgEntryPrice,
                  amountU: sn.hedge.amountU,
                  qty: sn.hedge.qty,
                  openedAt: now,
                },
              ],
              avgEntryPrice: sn.hedge.avgEntryPrice,
              totalAmountU: sn.hedge.amountU,
              totalQty: sn.hedge.qty,
              peakProfitPct:
                sn.hedge.amountU > 0 ? (sn.hedge.peakProfitU / sn.hedge.amountU) * 100 : 0,
              peakPrice: sn.hedge.avgEntryPrice,
            }
          : null,
      sevenNodeState: sn,
      trackedLegAEntryId: trackedLegAEntryId === '' ? undefined : (trackedLegAEntryId !== undefined ? trackedLegAEntryId : base.trackedLegAEntryId),
      pendingIntents: [],
      lastReconciledAt: now,
      updatedAt: now,
    };
  }

  /**
   * 对单个模拟币种执行一次「7 节点独立原 A / 原 B 子账本」推进与模拟下单
   */
  public stepSymbol(params: {
    symbol: string;
    sameSymbolPositions: Position[];
    markPrice: number;
    maxRounds?: number;
    slotTotalAmountU?: number;
    sevenNodeConfig?: Partial<StaircaseConfig>;
    amplitudeRange?: AmplitudeRangeConfig;
    fourTierVolatilityConfig?: Partial<FourTierVolatilityConfig>;
    enabled: boolean;
    now?: number;
    actions: StaircaseSimExecutionActions;
  }): StaircaseSimTickResult | null {
    const normSym = normalizeSymbol(params.symbol);
    const now = params.now ?? Date.now();
    const markPrice = Number(params.markPrice || 0);

    if (!params.enabled) {
      if (this.simStates.size > 0) {
        this.resetAll(false);
      }
      return null;
    }

    if (!(markPrice > 0) || !Number.isFinite(markPrice)) {
      return null;
    }

    const activePos = params.sameSymbolPositions.filter(
      (p) => p && Number(p.amount) > 0 && !p.isBeingClosed && !p.isClosing
    );
    let existingState = this.simStates.get(normSym) ?? null;

    if (activePos.length === 0) {
      if (existingState) {
        this.resetSymbol(normSym, false);
      }
      return null;
    }

    // 若残留旧状态，但当前主仓已换成新的独立仓位（如平仓后自动复开 / 手动新开）或方向相反，自动清旧态重新接管
    if (existingState) {
      const currentLegA = activePos.find((p) => !p.mainPositionId && !isLegBPosition(p)) ?? null;
      const trackedId = existingState.trackedLegAEntryId;
      const legAIdMismatch = Boolean(
        currentLegA &&
          trackedId &&
          currentLegA.entryId &&
          currentLegA.entryId !== trackedId
      );
      const sideMismatch = Boolean(
        currentLegA &&
          existingState.sevenNodeState &&
          existingState.sevenNodeState.side !== toDirection(currentLegA.side)
      );
      if (legAIdMismatch || sideMismatch) {
        this.resetSymbol(normSym, false);
        existingState = null;
      }
    }

    // 达到最大换仓轮次后停止继续触发自动化动作
    if (existingState?.stage === 'ALL_DONE') {
      return {
        symbol: normSym,
        state: existingState,
        events: ['ALL_DONE'],
        reports: [],
        actionTaken: false,
      };
    }

    // 严格区分 legA / 独立子账本 legB / 反向对冲 hedgePos
    let legAPos =
      activePos.find((p) => !p.mainPositionId && !isLegBPosition(p)) ?? null;
    let legBPos =
      activePos.find((p) => !p.mainPositionId && isLegBPosition(p)) ?? null;
    const refSide: PositionSide | null = legAPos
      ? legAPos.side
      : legBPos
        ? legBPos.side
        : existingState?.sevenNodeState
          ? toPositionSide(existingState.sevenNodeState.side)
          : activePos[0].side;
    let hedgePos =
      activePos.find((p) => Boolean(p.mainPositionId) || (refSide && p.side !== refSide)) ?? null;

    // 仅存在单一反向持仓时安全兜底（避免空指针）
    if (!legAPos && !legBPos && !existingState?.sevenNodeState && hedgePos) {
      legAPos = hedgePos;
      hedgePos = null;
    }

    let nextTrackedLegAEntryId: string | undefined =
      existingState?.trackedLegAEntryId ?? legAPos?.entryId;

    // 读取 1h K 线并保留显式降级状态
    let klines1h: Kline1hSample[] = [];
    let klines1hError: string | null = null;
    try {
      klines1h = this.getKlines1h(normSym);
    } catch (err: unknown) {
      klines1hError = err instanceof Error ? err.message : String(err);
    }
    const hasExplicitFourTier = params.fourTierVolatilityConfig !== undefined;
    const fourTierCfg = hasExplicitFourTier
      ? normalizeFourTierVolatilityConfig(params.fourTierVolatilityConfig)
      : null;
    const isFixedManualMode = fourTierCfg?.mode === 'FIXED_MANUAL';

    const ampEval = evaluate1hAmplitude(klines1h, 12, klines1hError, params.amplitudeRange);
    if (ampEval.degraded && !isFixedManualMode) {
      const prevLogAt = this.lastDegradedLogAt.get(normSym) ?? 0;
      if (now - prevLogAt >= 60_000) {
        this.lastDegradedLogAt.set(normSym, now);
        params.actions.onLog?.('WARNING', `[阶梯防爆] ${normSym} ${ampEval.notice}`);
      }
    }

    const baseAmountU = Math.max(
      0,
      Number(params.sevenNodeConfig?.baseAmountU) > 0
        ? Number(params.sevenNodeConfig!.baseAmountU)
        : existingState?.slotTotalAmountU && existingState.slotTotalAmountU > 0
          ? existingState.slotTotalAmountU
          : Number(params.slotTotalAmountU) > 0
            ? Number(params.slotTotalAmountU)
            : legAPos
              ? calcPositionAmountU(legAPos, markPrice)
              : legBPos
                ? calcPositionAmountU(legBPos, markPrice)
                : 100
    );

    // 近 N 根 1H K 线平均振幅（(high-low)/open）4 档动态参数 / 手动固定参数解析
    const klinesWithOpen = klines1h.filter(
      (k): k is { open: number; high: number; low: number } =>
        Boolean(k && Number.isFinite(k.open) && (k.open as number) > 0 && Number.isFinite(k.high) && Number.isFinite(k.low) && k.high >= k.low)
    );
    const shouldApplyFourTier = Boolean(
      fourTierCfg || (!hasExplicitFourTier && klinesWithOpen.length > 0)
    );
    let fourTierAvgAmplitude: number | undefined;
    let resolvedTier: ResolvedTierThresholds | undefined;
    let tierOverrides: Partial<StaircaseConfig> = {};

    if (shouldApplyFourTier) {
      const activeFourTierCfg = fourTierCfg ?? normalizeFourTierVolatilityConfig(null);
      const lookbackBars = activeFourTierCfg.lookbackBars1H || 12;
      fourTierAvgAmplitude = calcAvg1HKlineAmplitude(klinesWithOpen, lookbackBars);
      resolvedTier = resolveActiveVolatilityThresholds(fourTierAvgAmplitude, activeFourTierCfg);
      const mapped = buildSevenNodeParamsFromTier(resolvedTier);
      tierOverrides = {
        activeTierId: mapped.activeTierId,
        activeTierLabel: mapped.activeTierLabel,
        stepLossRatio: mapped.stepLossRatio,
        legBLossMultiplier: mapped.legBLossMultiplier,
        maxCutHedgeSteps: mapped.maxCutHedgeSteps,
        cutRatio: mapped.cutRatio,
        hedgeOpenRatio: mapped.hedgeOpenRatio,
        legBAddRatio: mapped.legBAddRatio,
        legBAddRatios: mapped.legBAddRatios,
        longNodeThresholds: mapped.longNodeThresholds,
        shortNodeThresholds: mapped.shortNodeThresholds,
      };
    }

    const cfg: StaircaseConfig = {
      ...DEFAULT_STAIRCASE_CONFIG,
      ...(existingState?.sevenNodeConfig ?? {}),
      ...tierOverrides,
      ...(params.sevenNodeConfig ?? {}),
      evalNow: now,
      baseAmountU,
    };

    const maxRounds = Math.max(1, Math.floor(Number(params.maxRounds ?? 3) || 3));
    let outerState: HedgeCycleState =
      existingState ??
      createPendingDirectionState({
        symbol: normSym,
        slotTotalAmountU: baseAmountU,
        maxRounds,
        enabled: true,
        avg1hAmplitudePct:
          fourTierAvgAmplitude !== undefined
            ? Math.round(fourTierAvgAmplitude * 10000) / 100
            : ampEval.avg1hAmplitudePct,
        amplitudeStatus: ampEval.status,
        amplitudeNotice: ampEval.notice,
        now,
      });

    outerState = {
      ...outerState,
      avg1hAmplitudePct:
        fourTierAvgAmplitude !== undefined && klinesWithOpen.length > 0
          ? Math.round(fourTierAvgAmplitude * 10000) / 100
          : ampEval.avg1hAmplitudePct,
      activeStep: ampEval.activeStep,
      amplitudeStatus: ampEval.status,
      amplitudeDegraded: ampEval.degraded,
      amplitudeNotice: ampEval.notice,
      sevenNodeConfig: cfg,
      fourTierAvgAmplitude,
      resolvedVolatilityTier: resolvedTier,
      maxRounds,
    };

    const events: string[] = [];
    if (ampEval.degraded) {
      events.push(`AMPLITUDE_DEGRADED:${ampEval.status}`);
    }

    // 首次接管：从现有 legA 初始化 7 节点子账本（不发重复开仓）
    let snState: StaircaseCycleState | null = outerState.sevenNodeState ?? null;
    if (!snState) {
      const seedPos = legAPos ?? legBPos;
      if (!seedPos) return null;
      const seedDir = toDirection(seedPos.side);
      const seedAmt = calcPositionAmountU(seedPos, markPrice);
      const seedEntry = Number(seedPos.entryPrice || markPrice);
      const seedQty = Number(seedPos.amount || (seedEntry > 0 ? seedAmt / seedEntry : 0));
      snState = createInitialSevenNodeState({
        side: seedDir,
        baseAmountU,
        entryPrice: seedEntry,
        qty: seedQty,
      });
      events.push(`ADOPTED_SEVEN_NODE_A:${seedDir}`);
    } else {
      // 以当前真实持仓数量/均价校对（保留账本内 realizedCutLossU/debtAmountU/peakProfitU/currentNode）
      if (legAPos && legAPos.amount > 0 && legAPos.entryPrice > 0) {
        const isFreshNode0 =
          snState.currentNode === 0 &&
          snState.legB.amountU <= 0 &&
          snState.hedge.amountU <= 0;
        const hasCarriedDebt =
          (snState.priorHedgeLossU ?? 0) > 0 || snState.legA.realizedCutLossU > 0;
        if (isFreshNode0 && legAPos.entryId) {
          nextTrackedLegAEntryId = legAPos.entryId;
        }
        snState = {
          ...snState,
          ...(isFreshNode0 && !hasCarriedDebt ? { originalAEntryPrice: Number(legAPos.entryPrice) } : {}),
          legA: {
            ...snState.legA,
            qty: Number(legAPos.amount),
            amountU: Math.round(calcPositionAmountU(legAPos, markPrice) * 100) / 100,
            entryPrice: Number(legAPos.entryPrice),
          },
        };
      }
      if (legBPos && legBPos.amount > 0 && legBPos.entryPrice > 0) {
        snState = {
          ...snState,
          legB: {
            ...snState.legB,
            qty: Number(legBPos.amount),
            amountU: Math.round(calcPositionAmountU(legBPos, markPrice) * 100) / 100,
            avgEntryPrice: Number(legBPos.entryPrice),
          },
        };
      }
      if (hedgePos && hedgePos.amount > 0 && hedgePos.entryPrice > 0) {
        snState = {
          ...snState,
          hedge: {
            ...snState.hedge,
            qty: Number(hedgePos.amount),
            amountU: Math.round(calcPositionAmountU(hedgePos, markPrice) * 100) / 100,
            avgEntryPrice: Number(hedgePos.entryPrice),
          },
        };
      }
    }

    const tick = runStaircaseTick(snState, markPrice, cfg);
    const reports: OrderExecutionReport[] = [];
    let actionTaken = false;
    let completedRounds = outerState.completedRounds;
    let finalSn = snState;

    for (const d of tick.decisions) {
      if (d.action === 'HOLD') {
        events.push('HOLD');
        finalSn = d.nextState;
        break;
      }

      const nodeTag = d.nodeTriggered ? `节点${d.nodeTriggered}` : `节点${d.nextState.currentNode}`;
      const mainSide = toPositionSide(d.nextState.side);
      const hedgeSide = toPositionSide(getOppositeSide(d.nextState.side));

      if (d.action === 'CUT_A_AND_OPEN_HEDGE') {
        const lastLegASnapshot = legAPos ? { ...legAPos } : null;
        let cutOk = true;
        if (d.orders.cutLegAU && d.orders.cutLegAU > 0) {
          if (!legAPos) {
            reports.push(makeOrderReport(normSym, 'CUT_A', 'REJECTED', 0, markPrice, 0, now, '未找到原A仓位'));
            cutOk = false;
          } else if (params.actions.cutMainA) {
            const res = params.actions.cutMainA(
              legAPos,
              d.orders.cutLegAU,
              markPrice,
              `阶梯防爆7节点${nodeTag}砍仓原A(对冲): ${d.reason}`
            );
            if (res && res.filledQty > 0) {
              actionTaken = true;
              reports.push(makeOrderReport(normSym, 'CUT_A', 'FILLED', res.filledQty, res.avgPrice, res.filledAmountU, now));
            } else {
              cutOk = false;
              reports.push(makeOrderReport(normSym, 'CUT_A', 'FAILED', 0, markPrice, 0, now, 'cutMainA 未完成减仓'));
            }
          } else if (params.actions.trimMain && d.orders.cutLegAQty) {
            const res = params.actions.trimMain(
              legAPos,
              d.orders.cutLegAQty,
              markPrice,
              `阶梯防爆7节点${nodeTag}砍仓原A(对冲): ${d.reason}`
            );
            if (res && res.filledQty > 0) {
              actionTaken = true;
              reports.push(makeOrderReport(normSym, 'CUT_A', 'FILLED', res.filledQty, res.avgPrice, res.filledAmountU, now));
            } else {
              cutOk = false;
            }
          } else {
            cutOk = false;
            reports.push(makeOrderReport(normSym, 'CUT_A', 'REJECTED', 0, markPrice, 0, now, '未提供 cutMainA/trimMain'));
          }
        }

        // 刷新最新持仓引用，防止节点 7 砍掉 A 后仍把已删除对象当锚点
        if (cutOk && params.actions.getLivePositions) {
          const fresh = params.actions.getLivePositions().filter(
            (p) => p && normalizeSymbol(p.symbol) === normSym && Number(p.amount) > 0 && !p.isBeingClosed && !p.isClosing
          );
          legAPos = fresh.find((p) => !p.mainPositionId && !isLegBPosition(p)) ?? null;
          legBPos = fresh.find((p) => !p.mainPositionId && isLegBPosition(p)) ?? legBPos;
          hedgePos = fresh.find((p) => Boolean(p.mainPositionId) || (refSide && p.side !== refSide)) ?? hedgePos;
        }

        let hedgeOk = true;
        if (cutOk && d.orders.openHedgeU && d.orders.openHedgeU > 0) {
          const anchorPos = legAPos ?? legBPos ?? lastLegASnapshot;
          if (!anchorPos) {
            hedgeOk = false;
            reports.push(makeOrderReport(normSym, 'OPEN_HEDGE', 'REJECTED', 0, markPrice, 0, now, '未找到对冲锚点主仓'));
          } else {
            const ok = params.actions.openHedge(
              anchorPos,
              hedgeSide,
              d.orders.openHedgeU,
              markPrice,
              `阶梯防爆7节点${nodeTag}对冲: ${d.reason}`
            );
            if (ok) {
              actionTaken = true;
              const qty = markPrice > 0 ? d.orders.openHedgeU / markPrice : 0;
              reports.push(makeOrderReport(normSym, 'OPEN_HEDGE', 'FILLED', qty, markPrice, d.orders.openHedgeU, now));
              const latestPool = params.actions.getLivePositions
                ? params.actions.getLivePositions().filter((p) => normalizeSymbol(p.symbol) === normSym)
                : params.sameSymbolPositions;
              hedgePos =
                latestPool.find((p) => p.side === hedgeSide && p.amount > 0 && !p.isBeingClosed) ??
                hedgePos;
            } else {
              hedgeOk = false;
              reports.push(makeOrderReport(normSym, 'OPEN_HEDGE', 'FAILED', 0, markPrice, 0, now, 'openHedge 失败'));
            }
          }
        }

        if (cutOk && hedgeOk) {
          finalSn = d.nextState;
          events.push(`NODE_${d.nodeTriggered}:CUT_A_AND_OPEN_HEDGE`);
          params.actions.onLog?.('INFO', `[阶梯防爆7节点] ${normSym} ${d.reason}`);
        } else {
          break;
        }
      } else if (d.action === 'OPEN_B_SUBLEDGER' || d.action === 'ADD_TO_B_SUBLEDGER') {
        const addU = d.orders.addLegBU ?? 0;
        if (addU > 0 && params.actions.openOrAddSubLedgerB) {
          const res = params.actions.openOrAddSubLedgerB(
            normSym,
            mainSide,
            addU,
            markPrice,
            `阶梯防爆7节点${nodeTag}[${SEVEN_NODE_LEG_B_TAG}]: ${d.reason}`
          );
          if (res && res.filledQty > 0) {
            actionTaken = true;
            reports.push(makeOrderReport(normSym, d.action, 'FILLED', res.filledQty, res.avgPrice, res.filledAmountU, now));
            finalSn = d.nextState;
            events.push(`NODE_${d.nodeTriggered}:${d.action}`);
            params.actions.onLog?.('INFO', `[阶梯防爆7节点] ${normSym} ${d.reason}`);
          } else {
            reports.push(makeOrderReport(normSym, d.action, 'FAILED', 0, markPrice, 0, now, 'openOrAddSubLedgerB 失败'));
            break;
          }
        } else {
          reports.push(makeOrderReport(normSym, d.action, 'REJECTED', 0, markPrice, 0, now, '未提供 openOrAddSubLedgerB'));
          break;
        }
      } else if (
        d.action === 'UNWIND_HEDGE_AND_RESTORE_NORMAL' ||
        d.action === 'UNWIND_HEDGE_AT_A_ENTRY_AND_RESTORE'
      ) {
        let closeOk = true;
        if (d.orders.closeHedgeU && d.orders.closeHedgeU > 0 && hedgePos) {
          closeOk = params.actions.closeHedge(
            hedgePos,
            `阶梯防爆7节点${nodeTag}解套平对冲: ${d.reason}`
          );
          if (closeOk) {
            actionTaken = true;
            reports.push(makeOrderReport(normSym, 'CLOSE_HEDGE', 'FILLED', Number(hedgePos.amount || 0), markPrice, calcPositionAmountU(hedgePos, markPrice), now));
            hedgePos = null;
          } else {
            reports.push(makeOrderReport(normSym, 'CLOSE_HEDGE', 'FAILED', 0, markPrice, 0, now, 'closeHedge 失败'));
          }
        }
        if (closeOk && params.actions.mergeBIntoMainA) {
          const ok = params.actions.mergeBIntoMainA(
            normSym,
            mainSide,
            legAPos,
            legBPos,
            d.orders.restoreLegAU ?? null,
            Boolean(d.orders.promoteBToA),
            markPrice,
            `阶梯防爆7节点${nodeTag}还原普通仓位(对冲): ${d.reason}`
          );
          if (!ok) {
            reports.push(makeOrderReport(normSym, 'RESTORE_A', 'FAILED', 0, markPrice, 0, now, 'mergeBIntoMainA 失败'));
            break;
          }
          if (d.orders.promoteBToA || (cfg.disableLegB && !legAPos && d.orders.restoreLegAU && d.orders.restoreLegAU > 0)) {
            const promotedA = params.actions
              .getLivePositions?.()
              .find(
                (p) =>
                  p &&
                  normalizeSymbol(p.symbol) === normSym &&
                  !p.mainPositionId &&
                  !isLegBPosition(p) &&
                  Number(p.amount) > 0 &&
                  !p.isBeingClosed &&
                  !p.isClosing
              );
            nextTrackedLegAEntryId = promotedA?.entryId;
          }
          actionTaken = true;
        }
        if (closeOk) {
          finalSn = d.nextState;
          events.push(`NODE_${d.nodeTriggered}:${d.action}`);
          params.actions.onLog?.('SUCCESS', `[阶梯防爆7节点] ${normSym} ${d.reason}`);
        } else {
          break;
        }
      } else if (d.action === 'FULL_CLEAR_AND_REOPEN_A_ON_HEDGE_PROFIT') {
        const nextCompleted = completedRounds + 1;
        const shouldReopen = nextCompleted < maxRounds;
        const reopenAmtU = shouldReopen ? (d.orders.reopenLegAU ?? baseAmountU) : 0;

        if (params.actions.fullClearAndReopenA) {
          const ok = params.actions.fullClearAndReopenA(
            normSym,
            mainSide,
            reopenAmtU,
            markPrice,
            shouldReopen
              ? `阶梯防爆7节点全平重建(对冲): ${d.reason}`
              : `阶梯防爆7节点全平收尾(已达最大轮次${maxRounds}): ${d.reason}`
          );
          if (ok) {
            actionTaken = true;
            completedRounds = nextCompleted;
            if (shouldReopen) {
              const reopenedA = params.actions
                .getLivePositions?.()
                .find(
                  (p) =>
                    p &&
                    normalizeSymbol(p.symbol) === normSym &&
                    !p.mainPositionId &&
                    !isLegBPosition(p) &&
                    Number(p.amount) > 0 &&
                    !p.isBeingClosed &&
                    !p.isClosing
                );
              nextTrackedLegAEntryId = reopenedA?.entryId;
              finalSn = d.nextState;
              reports.push(makeOrderReport(normSym, 'FULL_CLEAR_REOPEN_A', 'FILLED', markPrice > 0 ? reopenAmtU / markPrice : 0, markPrice, reopenAmtU, now));
              events.push('NODE_7:FULL_CLEAR_AND_REOPEN_A');
              params.actions.onLog?.('SUCCESS', `[阶梯防爆7节点] ${normSym} ${d.reason}`);
            } else {
              finalSn = {
                ...d.nextState,
                currentNode: 0,
                legA: { amountU: 0, qty: 0, entryPrice: markPrice, realizedCutLossU: 0, unrealizedPnlU: 0, debtAmountU: 0, tag: 'NORMAL' },
                legB: { amountU: 0, qty: 0, avgEntryPrice: 0, unrealizedPnlU: 0 },
                hedge: { amountU: 0, qty: 0, avgEntryPrice: 0, pnlU: 0, peakProfitU: 0 },
              };
              reports.push(makeOrderReport(normSym, 'FULL_CLEAR_ALL_DONE', 'FILLED', 0, markPrice, 0, now));
              events.push('NODE_7:FULL_CLEAR_ALL_DONE');
              params.actions.onLog?.('SUCCESS', `[阶梯防爆7节点] ${normSym} 已达最大换仓轮次(${maxRounds})，全平收尾不再续开`);
              break;
            }
          } else {
            reports.push(makeOrderReport(normSym, 'FULL_CLEAR_REOPEN_A', 'FAILED', 0, markPrice, 0, now, 'fullClearAndReopenA 失败'));
            break;
          }
        } else {
          reports.push(makeOrderReport(normSym, 'FULL_CLEAR_REOPEN_A', 'REJECTED', 0, markPrice, 0, now, '未提供 fullClearAndReopenA'));
          break;
        }
      }
    }

    const stageOverride: HedgeCycleState['stage'] | undefined =
      completedRounds >= maxRounds &&
      finalSn.legA.amountU <= 0 &&
      finalSn.legB.amountU <= 0 &&
      finalSn.hedge.amountU <= 0
        ? 'ALL_DONE'
        : undefined;
    const syncedState = this.syncOuterState(
      outerState,
      finalSn,
      now,
      completedRounds,
      baseAmountU,
      stageOverride,
      nextTrackedLegAEntryId,
      false
    );
    this.simStates.set(normSym, syncedState);
    this.persistToStorageSafe(false, false);

    return {
      symbol: normSym,
      state: syncedState,
      events,
      reports,
      decisions: tick.decisions,
      actionTaken,
    };
  }

  /**
   * 实盘 7 节点异步推进器（与模拟盘共用同一套 4 档阈值、7 节点状态机与最大轮次规则）。
   * 核心实盘保障：
   * 1. 单币在途互斥锁 + 失败退避，杜绝重复下单；
   * 2. 交易所净持仓模式下保留独立原 A / 原 B 子账本，禁止被交易所均价污染合并；
   * 3. 严格先等交易所成交确认，再推进状态机与落盘。
   */
  public async stepLiveSymbol(params: {
    symbol: string;
    sameSymbolPositions: Position[];
    markPrice: number;
    exchange: 'BINANCE' | 'OKX';
    leverage: number;
    maxRounds?: number;
    slotTotalAmountU?: number;
    sevenNodeConfig?: Partial<StaircaseConfig>;
    amplitudeRange?: AmplitudeRangeConfig;
    fourTierVolatilityConfig?: Partial<FourTierVolatilityConfig>;
    spikeDebounceTicks?: number;
    enabled: boolean;
    now?: number;
    executeOrder: (req: StaircaseLiveOrderRequest) => Promise<StaircaseLiveOrderResult>;
    onLiveTradeLog?: (event: StaircaseLiveTradeLogEvent) => void;
    onLog?: (level: 'INFO' | 'WARNING' | 'SUCCESS', message: string) => void;
    onStateSynced?: (symbol: string, state: HedgeCycleState) => void;
    onLegClosed?: (symbol: string, side: PositionSide) => void;
    onPositionReopened?: (payload: {
      symbol: string;
      side: PositionSide;
      qty: number;
      entryPrice: number;
      amountU: number;
      orderId?: string;
      entryId: string;
      leverage: number;
    }) => void;
  }): Promise<StaircaseSimTickResult | null> {
    const normSym = normalizeSymbol(params.symbol);
    const tickStartPerf = perfNowMs();
    const now = params.now ?? Date.now();
    const markPrice = Number(params.markPrice || 0);

    if (!params.enabled) {
      return null;
    }
    if (!(markPrice > 0) || !Number.isFinite(markPrice)) {
      return null;
    }
    if (this.liveInFlight.has(normSym)) {
      return null;
    }
    const backoffUntil = this.liveFailureBackoffUntil.get(normSym) ?? 0;
    if (now < backoffUntil) {
      return null;
    }

    const activePos = params.sameSymbolPositions.filter(
      (p) => p && Number(p.amount) > 0 && !p.isBeingClosed && !p.isClosing
    );
    let existingState = this.liveStates.get(normSym) ?? null;

    // 交易所两侧都已清空（例如平仓后自动复开或手动在 App 全部平仓）：自动清理陈旧状态（含 ALL_DONE，防止后续新仓永久失去阶梯保护）
    if (activePos.length === 0) {
      if (existingState) {
        this.resetSymbol(normSym, true);
      }
      return null;
    }

    const inReopenGrace = Boolean(
      existingState?.reopenGraceUntil && now < existingState.reopenGraceUntil
    );

    // 若残留 ALL_DONE 旧状态或方向相反的新仓位（如平仓后即时复开导致来不及经历空仓帧），自动清旧态重新接管
    if (existingState && !inReopenGrace) {
      const existingDir = existingState.sevenNodeState?.side ?? null;
      const candidateLegA = existingDir
        ? activePos.find((p) => !p.mainPositionId && !isLegBPosition(p) && toDirection(p.side) === existingDir) ??
          activePos.find((p) => !p.mainPositionId && !isLegBPosition(p)) ??
          null
        : activePos.find((p) => !p.mainPositionId && !isLegBPosition(p)) ?? null;
      const trackedId = existingState.trackedLegAEntryId;
      const legAIdMismatch = Boolean(
        existingState.stage === 'ALL_DONE' &&
        candidateLegA &&
        trackedId &&
        candidateLegA.entryId &&
        candidateLegA.entryId !== trackedId
      );
      const isExpectedHedgeOnly = Boolean(
        existingState.stage !== 'ALL_DONE' &&
        existingState.sevenNodeState &&
        (existingState.sevenNodeState.pendingClearHedgeOnly ||
          (existingState.sevenNodeState.legA.amountU <= 0 &&
            existingState.sevenNodeState.hedge.amountU > 0))
      );
      const sideMismatch = Boolean(
        candidateLegA &&
        existingDir &&
        existingDir !== toDirection(candidateLegA.side) &&
        !isExpectedHedgeOnly
      );
      const freshEntryAfterDone = Boolean(
        existingState.stage === 'ALL_DONE' &&
        candidateLegA?.entryTime &&
        existingState.updatedAt &&
        candidateLegA.entryTime > existingState.updatedAt + 1000
      );
      if (legAIdMismatch || sideMismatch || freshEntryAfterDone) {
        this.resetSymbol(normSym, true);
        existingState = null;
      }
    }

    if (existingState?.stage === 'ALL_DONE') {
      return {
        symbol: normSym,
        state: existingState,
        events: ['ALL_DONE'],
        reports: [],
        actionTaken: false,
      };
    }

    const existingSide = existingState?.sevenNodeState
      ? toPositionSide(existingState.sevenNodeState.side)
      : null;
    const mainPos = existingSide
      ? activePos.find((p) => p.side === existingSide) ?? null
      : activePos.find((p) => !p.mainPositionId) ?? activePos[0];
    const mainSide: PositionSide = existingSide ?? mainPos?.side ?? activePos[0].side;
    const hedgeSide: PositionSide = mainSide === PositionSide.LONG ? PositionSide.SHORT : PositionSide.LONG;
    const hedgePos = activePos.find((p) => p.side === hedgeSide) ?? null;
    let nextTrackedLegAEntryId: string | undefined =
      existingState?.trackedLegAEntryId ?? mainPos?.entryId;

    // 读取 1h K 线与 4 档动态配置（按 K 线尾部与配置签名精确复用派生结果，消除高频 tick 冗余数组分配与波动计算）
    let klines1h: Kline1hSample[] = [];
    let klines1hError: string | null = null;
    try {
      klines1h = this.getKlines1h(normSym);
    } catch (err: unknown) {
      klines1hError = err instanceof Error ? err.message : String(err);
    }
    const hasExplicitFourTier = params.fourTierVolatilityConfig !== undefined;
    const fourTierCfg = hasExplicitFourTier
      ? normalizeFourTierVolatilityConfig(params.fourTierVolatilityConfig)
      : null;
    const isFixedManualMode = fourTierCfg?.mode === 'FIXED_MANUAL';

    const lastK = klines1h.length > 0 ? klines1h[klines1h.length - 1] : null;
    const firstK = klines1h.length > 0 ? klines1h[0] : null;
    const klineSig = [
      klines1h.length,
      firstK ? `${firstK.openTime ?? ''}:${firstK.open ?? ''}` : '',
      lastK ? `${lastK.openTime ?? ''}:${lastK.open ?? ''}:${lastK.high}:${lastK.low}:${lastK.close ?? ''}` : '',
      klines1hError ?? '',
      hasExplicitFourTier ? '1' : '0',
      fourTierCfg ? JSON.stringify(fourTierCfg) : '',
      params.amplitudeRange ? `${params.amplitudeRange.minPct ?? ''}:${params.amplitudeRange.maxPct ?? ''}` : '',
    ].join('|');

    let cachedKlineEval = this.klineEvalCache.get(normSym);
    if (!cachedKlineEval || cachedKlineEval.sig !== klineSig) {
      const evaluatedAmp = evaluate1hAmplitude(klines1h, 12, klines1hError, params.amplitudeRange);
      const klinesWithOpen = klines1h.filter(
        (k): k is { open: number; high: number; low: number } =>
          Boolean(k && Number.isFinite(k.open) && (k.open as number) > 0 && Number.isFinite(k.high) && Number.isFinite(k.low) && k.high >= k.low)
      );
      const shouldApplyFourTier = Boolean(
        fourTierCfg || (!hasExplicitFourTier && klinesWithOpen.length > 0)
      );
      let avgAmp: number | undefined;
      let resTier: ResolvedTierThresholds | undefined;
      let overrides: Partial<StaircaseConfig> = {};
      if (shouldApplyFourTier) {
        const activeFourTierCfg = fourTierCfg ?? normalizeFourTierVolatilityConfig(null);
        const lookbackBars = activeFourTierCfg.lookbackBars1H || 12;
        avgAmp = calcAvg1HKlineAmplitude(klinesWithOpen, lookbackBars);
        resTier = resolveActiveVolatilityThresholds(avgAmp, activeFourTierCfg);
        const mapped = buildSevenNodeParamsFromTier(resTier);
        overrides = {
          activeTierId: mapped.activeTierId,
          activeTierLabel: mapped.activeTierLabel,
          stepLossRatio: mapped.stepLossRatio,
          legBLossMultiplier: mapped.legBLossMultiplier,
          maxCutHedgeSteps: mapped.maxCutHedgeSteps,
          cutRatio: mapped.cutRatio,
          hedgeOpenRatio: mapped.hedgeOpenRatio,
          legBAddRatio: mapped.legBAddRatio,
          legBAddRatios: mapped.legBAddRatios,
          longNodeThresholds: mapped.longNodeThresholds,
          shortNodeThresholds: mapped.shortNodeThresholds,
        };
      }
      cachedKlineEval = {
        sig: klineSig,
        ampEval: evaluatedAmp,
        fourTierAvgAmplitude: avgAmp,
        resolvedTier: resTier,
        tierOverrides: overrides,
        hasKlinesWithOpen: klinesWithOpen.length > 0,
      };
      this.klineEvalCache.set(normSym, cachedKlineEval);
    }

    const { ampEval, fourTierAvgAmplitude, resolvedTier, tierOverrides, hasKlinesWithOpen } = cachedKlineEval;
    if (ampEval.degraded && !isFixedManualMode) {
      const prevLogAt = this.lastDegradedLogAt.get(normSym) ?? 0;
      if (now - prevLogAt >= 60_000) {
        this.lastDegradedLogAt.set(normSym, now);
        params.onLog?.('WARNING', `[阶梯防爆实盘] ${normSym} ${ampEval.notice}`);
      }
    }

    const baseAmountU = Math.max(
      0,
      Number(params.sevenNodeConfig?.baseAmountU) > 0
        ? Number(params.sevenNodeConfig!.baseAmountU)
        : existingState?.slotTotalAmountU && existingState.slotTotalAmountU > 0
          ? existingState.slotTotalAmountU
          : Number(params.slotTotalAmountU) > 0
            ? Number(params.slotTotalAmountU)
            : mainPos
              ? calcPositionAmountU(mainPos, markPrice)
              : 100
    );

    const cfg: StaircaseConfig = {
      ...DEFAULT_STAIRCASE_CONFIG,
      ...(existingState?.sevenNodeConfig ?? {}),
      ...tierOverrides,
      ...(params.sevenNodeConfig ?? {}),
      estimatedRoundTripFeeRate:
        params.sevenNodeConfig?.estimatedRoundTripFeeRate !== undefined &&
        Number.isFinite(params.sevenNodeConfig.estimatedRoundTripFeeRate) &&
        params.sevenNodeConfig.estimatedRoundTripFeeRate >= 0
          ? params.sevenNodeConfig.estimatedRoundTripFeeRate
          : existingState?.sevenNodeConfig?.estimatedRoundTripFeeRate !== undefined &&
              Number.isFinite(existingState.sevenNodeConfig.estimatedRoundTripFeeRate) &&
              existingState.sevenNodeConfig.estimatedRoundTripFeeRate >= 0
            ? existingState.sevenNodeConfig.estimatedRoundTripFeeRate
            : 0.001,
      evalNow: now,
      baseAmountU,
    };

    const maxRounds = Math.max(1, Math.floor(Number(params.maxRounds ?? 3) || 3));
    let outerState: HedgeCycleState =
      existingState ??
      createPendingDirectionState({
        symbol: normSym,
        slotTotalAmountU: baseAmountU,
        maxRounds,
        enabled: true,
        avg1hAmplitudePct:
          fourTierAvgAmplitude !== undefined
            ? Math.round(fourTierAvgAmplitude * 10000) / 100
            : ampEval.avg1hAmplitudePct,
        amplitudeStatus: ampEval.status,
        amplitudeNotice: ampEval.notice,
        now,
      });

    outerState = {
      ...outerState,
      isLiveMode: true,
      reopenGraceUntil: inReopenGrace ? outerState.reopenGraceUntil : undefined,
      avg1hAmplitudePct:
        fourTierAvgAmplitude !== undefined && hasKlinesWithOpen
          ? Math.round(fourTierAvgAmplitude * 10000) / 100
          : ampEval.avg1hAmplitudePct,
      activeStep: ampEval.activeStep,
      amplitudeStatus: ampEval.status,
      amplitudeDegraded: ampEval.degraded,
      amplitudeNotice: ampEval.notice,
      sevenNodeConfig: cfg,
      fourTierAvgAmplitude,
      resolvedVolatilityTier: resolvedTier,
      maxRounds,
    };

    const events: string[] = [];
    if (ampEval.degraded) {
      events.push(`AMPLITUDE_DEGRADED:${ampEval.status}`);
    }

    // REOPEN_A 宽限期内：若异步同步尚未抹去旧对冲单，严禁让旧对冲覆写全新原 A 状态
    if (inReopenGrace && hedgePos) {
      return {
        symbol: normSym,
        state: outerState,
        events: [...events, 'REOPEN_GRACE_WAIT_SYNC'],
        reports: [],
        actionTaken: false,
      };
    }

    // 实盘子账本初始化与保护：仅在节点 0（尚未产生 B 或对冲、非晋升保护期/分步清仓期/重建宽限期）时与交易所持仓同步；
    // 进入节点 1+ 后绝不用交易所净持仓覆盖 legA/legB！
    let snState: StaircaseCycleState | null = outerState.sevenNodeState ?? null;
    if (!snState) {
      const seedPos = mainPos ?? activePos[0];
      const seedDir = toDirection(seedPos.side);
      const seedEntry = Number(seedPos.entryPrice || markPrice);
      const seedAmt = calcPositionAmountU(seedPos, markPrice);
      const seedQty = Number(seedPos.amount || (seedEntry > 0 ? seedAmt / seedEntry : 0));
      snState = createInitialSevenNodeState({
        side: seedDir,
        baseAmountU,
        entryPrice: seedEntry,
        qty: seedQty,
      });
      events.push(`LIVE_ADOPTED_SEVEN_NODE_A:${seedDir}`);
    } else if (
      !inReopenGrace &&
      snState.currentNode === 0 &&
      snState.phase !== 'PROMOTED_B_AS_A' &&
      !snState.pendingClearHedgeOnly &&
      !(snState.pendingRestoreLegAU && snState.pendingRestoreLegAU > 0) &&
      snState.legB.amountU <= 0 &&
      snState.hedge.amountU <= 0 &&
      mainPos &&
      mainPos.amount > 0 &&
      mainPos.entryPrice > 0
    ) {
      snState = {
        ...snState,
        legA: {
          ...snState.legA,
          qty: Number(mainPos.amount),
          amountU: Math.round(calcPositionAmountU(mainPos, markPrice) * 100) / 100,
          entryPrice: Number(mainPos.entryPrice),
        },
        ...(((snState.priorHedgeLossU ?? 0) > 0 || snState.legA.realizedCutLossU > 0)
          ? {}
          : { originalAEntryPrice: Number(mainPos.entryPrice) }),
      };
    }

    const readMs = roundMs1(perfNowMs() - tickStartPerf);
    const decideStartPerf = perfNowMs();
    const tick = runStaircaseTick(snState, markPrice, cfg);
    const decideMs = roundMs1(perfNowMs() - decideStartPerf);
    const firstDecision = tick.decisions[0];
    if (!firstDecision || firstDecision.action === 'HOLD') {
      this.liveSpikeConfirmMap.delete(normSym);
      const nextSn = firstDecision ? firstDecision.nextState : snState;
      const synced = this.syncOuterState(outerState, nextSn, now, outerState.completedRounds, baseAmountU, undefined, undefined, true);
      const holdMeaningfulChange =
        !existingState ||
        existingState.sevenNodeState?.currentNode !== nextSn.currentNode ||
        existingState.sevenNodeState?.phase !== nextSn.phase ||
        existingState.sevenNodeState?.isPullingBack !== nextSn.isPullingBack ||
        existingState.sevenNodeState?.hedgeReachedProfitTarget !== nextSn.hedgeReachedProfitTarget ||
        existingState.sevenNodeState?.reachedOriginalAEntryPrice !== nextSn.reachedOriginalAEntryPrice ||
        existingState.sevenNodeState?.adverseExtremePrice !== nextSn.adverseExtremePrice ||
        Math.abs((existingState.sevenNodeState?.hedge.peakProfitU ?? 0) - (nextSn.hedge.peakProfitU ?? 0)) > 0.01;
      this.liveStates.set(normSym, synced);
      if (holdMeaningfulChange) {
        this.persistToStorageSafe(false, true);
      }
      return {
        symbol: normSym,
        state: synced,
        events: [...events, 'HOLD'],
        reports: [],
        decisions: tick.decisions,
        actionTaken: false,
      };
    }

    // 实盘单帧插针防误触去抖：当启用连续确认帧数 (>=2) 时，逆势阶梯触发（砍仓/对冲/补B）需连续 N 帧确认，过滤瞬时异常插针跳档
    const requiredConfirmTicks = Math.max(1, Math.floor(params.spikeDebounceTicks ?? 1));
    const isAdverseTriggerAction =
      firstDecision.action === 'CUT_A_AND_OPEN_HEDGE' ||
      firstDecision.action === 'OPEN_B_SUBLEDGER' ||
      firstDecision.action === 'ADD_TO_B_SUBLEDGER';
    if (requiredConfirmTicks > 1 && isAdverseTriggerAction) {
      const spikeKey = `${firstDecision.action}:${firstDecision.nodeTriggered ?? firstDecision.nextState.currentNode}`;
      const prevSpike = this.liveSpikeConfirmMap.get(normSym);
      if (!prevSpike || prevSpike.actionKey !== spikeKey || now - prevSpike.firstSeenAt > 15_000) {
        this.liveSpikeConfirmMap.set(normSym, {
          actionKey: spikeKey,
          firstSeenAt: now,
          hitCount: 1,
        });
        return {
          symbol: normSym,
          state: outerState,
          events: [...events, `SPIKE_DEBOUNCE_HOLD:${spikeKey}`],
          reports: [],
          actionTaken: false,
        };
      }
      prevSpike.hitCount += 1;
      if (prevSpike.hitCount < requiredConfirmTicks) {
        return {
          symbol: normSym,
          state: outerState,
          events: [...events, `SPIKE_DEBOUNCE_HOLD:${spikeKey}`],
          reports: [],
          actionTaken: false,
        };
      }
      this.liveSpikeConfirmMap.delete(normSym);
    } else {
      this.liveSpikeConfirmMap.delete(normSym);
    }

    // 进入实盘下单阶段：加单币在途锁
    this.liveInFlight.add(normSym);
    const dispatchStartPerf = perfNowMs();
    const legMetrics: StaircaseLatencyLegMetric[] = [];
    const executeWithMetric = async (req: StaircaseLiveOrderRequest): Promise<StaircaseLiveOrderResult> => {
      const legStartPerf = perfNowMs();
      const dispatchAt = Date.now();
      const res = await params.executeOrder(req);
      const legElapsedMs = roundMs1(perfNowMs() - legStartPerf);
      const fillAvg = res.avgPrice > 0 ? res.avgPrice : 0;
      legMetrics.push({
        purpose: req.purpose,
        dispatchAt,
        dispatchPrice: markPrice,
        fillAvgPrice: fillAvg,
        slippagePct: calcPriceSlippagePct(markPrice, fillAvg),
        dispatchToFillMs: legElapsedMs,
        success: Boolean(res.success && res.filledQty > 0),
      });
      return res;
    };
    const reports: OrderExecutionReport[] = [];
    let actionTaken = false;
    let completedRounds = outerState.completedRounds;
    let workingSn = cloneSevenNodeState(snState);
    let finalSn = workingSn;
    let failed = false;
    let failureBackoffMs = 5000;
    const roundTripFeeRate =
      cfg.estimatedRoundTripFeeRate !== undefined && Number.isFinite(cfg.estimatedRoundTripFeeRate) && cfg.estimatedRoundTripFeeRate >= 0
        ? cfg.estimatedRoundTripFeeRate
        : 0.001;

    const getActiveSideQty = (targetSide: PositionSide): number =>
      activePos
        .filter((p) => p.side === targetSide && Number(p.amount) > 0)
        .reduce((sum, p) => sum + Number(p.amount || 0), 0);

    try {
      for (const d of tick.decisions) {
        if (d.action === 'HOLD') {
          events.push('HOLD');
          finalSn = d.nextState;
          break;
        }

        const nodeTag = d.nodeTriggered ? `节点${d.nodeTriggered}` : `节点${d.nextState.currentNode}`;
        const dMainSide = toPositionSide(d.nextState.side);
        const dHedgeSide = toPositionSide(getOppositeSide(d.nextState.side));
        const lev = Math.max(1, Math.floor(params.leverage || 20));

        if (d.action === 'CUT_A_AND_OPEN_HEDGE') {
          let cutOk = true;
          const cutQty = d.orders.cutLegAQty ?? (d.orders.cutLegAU && markPrice > 0 ? d.orders.cutLegAU / markPrice : 0);
          const beforeCutQty = workingSn.legA.qty;
          const legAEntryRef = workingSn.legA.entryPrice > 0 ? workingSn.legA.entryPrice : (mainPos?.entryPrice || markPrice);
          const isLastCutStep =
            d.nextState.cutHedgeStepCount >= Math.max(1, Math.min(4, Math.floor(cfg.maxCutHedgeSteps ?? 4) || 4));

          if (cutQty > 0) {
            const cutRes = await executeWithMetric({
              symbol: normSym,
              exchange: params.exchange,
              side: dMainSide,
              action: 'CLOSE',
              quantity: cutQty,
              leverage: lev,
              purpose: 'CUT_A',
              deferSync: Boolean(d.orders.openHedgeU && d.orders.openHedgeU > 0),
              reason: `阶梯防爆7节点实盘${nodeTag}砍仓原A: ${d.reason}`,
            });
            if (cutRes.success && cutRes.filledQty > 0) {
              actionTaken = true;
              const execQty = cutRes.filledQty;
              const execPrice = cutRes.avgPrice > 0 ? cutRes.avgPrice : markPrice;
              const cutFeeU = execQty * execPrice * (roundTripFeeRate * 0.5);
              const realCutLoss =
                calcDirectionalCutLossU(d.nextState.side, legAEntryRef, execQty, execPrice) + cutFeeU;
              const rawRemQty = Math.max(0, beforeCutQty - execQty);
              const isClearedToZero = isLastCutStep && rawRemQty <= Math.max(1e-8, beforeCutQty * 0.02);
              const nextLegAQty = isClearedToZero ? 0 : rawRemQty;
              const nextLegAAmtU = isClearedToZero ? 0 : roundU2(nextLegAQty * legAEntryRef);

              workingSn.legA = {
                ...workingSn.legA,
                qty: nextLegAQty,
                amountU: nextLegAAmtU,
                unrealizedPnlU: isClearedToZero ? 0 : workingSn.legA.unrealizedPnlU,
                realizedCutLossU: workingSn.legA.realizedCutLossU + realCutLoss,
                debtAmountU: isClearedToZero
                  ? workingSn.legA.realizedCutLossU + realCutLoss
                  : workingSn.legA.debtAmountU,
                tag: 'ANTI_LIQ_HEDGE',
              };
              if (cutRes.adjustedByMinNotional) {
                params.onLog?.(
                  'INFO',
                  `[阶梯防爆实盘] ${normSym} ${nodeTag} 砍仓原A受最小名义价值(${cutRes.minNotional ?? '?'}U)限制调整，真实成交 ${execQty.toFixed(4)} (${cutRes.filledAmountU.toFixed(2)}U) 已回写子账本`
                );
              }
              reports.push(makeOrderReport(normSym, 'CUT_A', 'FILLED', execQty, execPrice, cutRes.filledAmountU, now));
              params.onLiveTradeLog?.({
                symbol: normSym,
                exchange: params.exchange,
                purpose: 'CUT_A',
                side: dMainSide,
                action: 'CLOSE',
                nodeTriggered: d.nodeTriggered,
                filledQty: execQty,
                avgPrice: execPrice,
                filledAmountU: cutRes.filledAmountU,
                orderId: cutRes.orderId,
                reason: `阶梯防爆7节点实盘${nodeTag}砍仓原A: ${d.reason}`,
                entryPriceHint: legAEntryRef,
                mainEntryIdHint: mainPos?.entryId,
              });
            } else {
              cutOk = false;
              failed = true;
              const rawErr = cutRes.error || (cutRes.success ? '交易所尚未确认实际砍仓成交数量' : '未知原因');
              const isMinOrderReject = /-4164|MIN_NOTIONAL|NOTIONAL|最小下单|低于.*限制|minQty|notional.*smaller/i.test(rawErr);
              const cutAmtDisplay = (d.orders.cutLegAU ?? cutQty * markPrice).toFixed(2);
              if (isMinOrderReject) {
                failureBackoffMs = Math.max(failureBackoffMs, 30_000);
              }
              const diagMsg = isMinOrderReject
                ? `[阶梯防爆实盘] ${normSym} ${nodeTag} 砍仓原A(${cutAmtDisplay}U)低于交易所最小下单量/最小名义价值，已阻塞后续开对冲！建议提高单币开仓额或调高砍仓比例使单步 ≥ 5~6U（原始报错: ${rawErr}）`
                : `[阶梯防爆实盘] ${normSym} ${nodeTag} 砍仓原A失败: ${rawErr}`;
              reports.push(makeOrderReport(normSym, 'CUT_A', 'FAILED', 0, markPrice, 0, now, diagMsg));
              params.onLog?.('WARNING', diagMsg);
            }
          }

          let hedgeOk = true;
          if (cutOk && d.orders.openHedgeU && d.orders.openHedgeU > 0) {
            const hRes = await executeWithMetric({
              symbol: normSym,
              exchange: params.exchange,
              side: dHedgeSide,
              action: 'OPEN',
              amountUsdt: d.orders.openHedgeU,
              leverage: lev,
              purpose: 'OPEN_HEDGE',
              reason: `阶梯防爆7节点实盘${nodeTag}开/加对冲: ${d.reason}`,
            });
            if (hRes.success && hRes.filledQty > 0) {
              actionTaken = true;
              const hExecPrice = hRes.avgPrice > 0 ? hRes.avgPrice : markPrice;
              const mergedH = mergeRealLegFill(
                workingSn.hedge.amountU,
                workingSn.hedge.qty,
                workingSn.hedge.avgEntryPrice,
                hRes.filledQty,
                hExecPrice,
                hRes.filledAmountU
              );
              workingSn.hedge = {
                ...workingSn.hedge,
                amountU: mergedH.amountU,
                qty: mergedH.qty,
                avgEntryPrice: mergedH.avgEntryPrice,
              };
              if (hRes.adjustedByMinNotional) {
                params.onLog?.(
                  'INFO',
                  `[阶梯防爆实盘] ${normSym} ${nodeTag} 开对冲受最小名义价值(${hRes.minNotional ?? '?'}U)调整，真实成交 ${hRes.filledAmountU.toFixed(2)}U 已同步对冲子账本`
                );
              }
              reports.push(makeOrderReport(normSym, 'OPEN_HEDGE', 'FILLED', hRes.filledQty, hExecPrice, hRes.filledAmountU, now));
              params.onLiveTradeLog?.({
                symbol: normSym,
                exchange: params.exchange,
                purpose: 'OPEN_HEDGE',
                side: dHedgeSide,
                action: 'OPEN',
                nodeTriggered: d.nodeTriggered,
                filledQty: hRes.filledQty,
                avgPrice: hExecPrice,
                filledAmountU: hRes.filledAmountU,
                orderId: hRes.orderId,
                reason: `阶梯防爆7节点实盘${nodeTag}开/加对冲: ${d.reason}`,
                mainEntryIdHint: mainPos?.entryId,
              });
            } else {
              hedgeOk = false;
              failed = true;
              const hErr = hRes.error || (hRes.success ? '交易所尚未确认实际对冲成交数量' : '未知原因');
              reports.push(makeOrderReport(normSym, 'OPEN_HEDGE', 'FAILED', 0, markPrice, 0, now, hErr));
              params.onLog?.('WARNING', `[阶梯防爆实盘] ${normSym} ${nodeTag} 开/加对冲失败: ${hErr}`);
            }
          }

          if (cutOk && hedgeOk) {
            workingSn.currentNode = d.nextState.currentNode;
            workingSn.cutHedgeStepCount = d.nextState.cutHedgeStepCount;
            workingSn.legBFilledCount = d.nextState.legBFilledCount;
            workingSn.phase = d.nextState.phase;
            workingSn.adverseExtremePrice = d.nextState.adverseExtremePrice;
            workingSn.originalAEntryPrice = d.nextState.originalAEntryPrice;
            finalSn = cloneSevenNodeState(workingSn);
            events.push(`LIVE_NODE_${d.nodeTriggered}:CUT_A_AND_OPEN_HEDGE`);
            params.onLog?.('INFO', `[阶梯防爆实盘] ${normSym} ${d.reason}`);
          } else {
            if (cutOk) {
              // 已成交的砍仓真实结果必须落账，防止下次重试重复扣减已平数量
              workingSn.adverseExtremePrice = d.nextState.adverseExtremePrice;
              workingSn.originalAEntryPrice = d.nextState.originalAEntryPrice;
              finalSn = cloneSevenNodeState(workingSn);
            }
            break;
          }
        } else if (d.action === 'OPEN_B_SUBLEDGER' || d.action === 'ADD_TO_B_SUBLEDGER') {
          const addU = d.orders.addLegBU ?? 0;
          if (addU > 0) {
            const bPurpose = d.action === 'OPEN_B_SUBLEDGER' ? 'OPEN_B' : 'ADD_B';
            const bRes = await executeWithMetric({
              symbol: normSym,
              exchange: params.exchange,
              side: dMainSide,
              action: 'OPEN',
              amountUsdt: addU,
              leverage: lev,
              purpose: bPurpose,
              reason: `阶梯防爆7节点实盘${nodeTag}[${SEVEN_NODE_LEG_B_TAG}]: ${d.reason}`,
            });
            if (bRes.success && bRes.filledQty > 0) {
              actionTaken = true;
              const bExecPrice = bRes.avgPrice > 0 ? bRes.avgPrice : markPrice;
              const mergedB = mergeRealLegFill(
                workingSn.legB.amountU,
                workingSn.legB.qty,
                workingSn.legB.avgEntryPrice,
                bRes.filledQty,
                bExecPrice,
                bRes.filledAmountU
              );
              workingSn.legB = {
                ...workingSn.legB,
                amountU: mergedB.amountU,
                qty: mergedB.qty,
                avgEntryPrice: mergedB.avgEntryPrice,
              };
              workingSn.currentNode = d.nextState.currentNode;
              workingSn.cutHedgeStepCount = d.nextState.cutHedgeStepCount;
              workingSn.legBFilledCount = d.nextState.legBFilledCount;
              workingSn.phase = d.nextState.phase;
              workingSn.adverseExtremePrice = d.nextState.adverseExtremePrice;
              workingSn.originalAEntryPrice = d.nextState.originalAEntryPrice;
              finalSn = cloneSevenNodeState(workingSn);
              if (bRes.adjustedByMinNotional) {
                params.onLog?.(
                  'INFO',
                  `[阶梯防爆实盘] ${normSym} ${nodeTag} 补原B受最小名义价值(${bRes.minNotional ?? '?'}U)调整，真实成交 ${bRes.filledAmountU.toFixed(2)}U 已回写原B子账本`
                );
              }
              reports.push(makeOrderReport(normSym, d.action, 'FILLED', bRes.filledQty, bExecPrice, bRes.filledAmountU, now));
              events.push(`LIVE_NODE_${d.nodeTriggered}:${d.action}`);
              params.onLiveTradeLog?.({
                symbol: normSym,
                exchange: params.exchange,
                purpose: bPurpose,
                side: dMainSide,
                action: 'OPEN',
                nodeTriggered: d.nodeTriggered,
                filledQty: bRes.filledQty,
                avgPrice: bExecPrice,
                filledAmountU: bRes.filledAmountU,
                orderId: bRes.orderId,
                reason: `阶梯防爆7节点实盘${nodeTag}[${SEVEN_NODE_LEG_B_TAG}]: ${d.reason}`,
                mainEntryIdHint: mainPos?.entryId,
              });
              params.onLog?.('INFO', `[阶梯防爆实盘] ${normSym} ${d.reason}`);
            } else {
              failed = true;
              const bErr = bRes.error || (bRes.success ? '交易所尚未确认实际补B成交数量' : '未知原因');
              reports.push(makeOrderReport(normSym, d.action, 'FAILED', 0, markPrice, 0, now, bErr));
              params.onLog?.('WARNING', `[阶梯防爆实盘] ${normSym} ${nodeTag} 原B下单失败: ${bErr}`);
              break;
            }
          }
        } else if (
          d.action === 'UNWIND_HEDGE_AND_RESTORE_NORMAL' ||
          d.action === 'UNWIND_HEDGE_AT_A_ENTRY_AND_RESTORE'
        ) {
          let closeOk = true;
          const closeHedgeQty = hedgePos && hedgePos.amount > 0 ? hedgePos.amount : getActiveSideQty(dHedgeSide);
          if (d.orders.closeHedgeU && d.orders.closeHedgeU > 0 && closeHedgeQty > 0) {
            const cRes = await executeWithMetric({
              symbol: normSym,
              exchange: params.exchange,
              side: dHedgeSide,
              action: 'CLOSE',
              quantity: closeHedgeQty,
              leverage: lev,
              purpose: 'CLOSE_HEDGE',
              deferSync: Boolean(d.orders.restoreLegAU && d.orders.restoreLegAU > 0),
              reason: `阶梯防爆7节点实盘${nodeTag}平对冲解套: ${d.reason}`,
            });
            if (cRes.success && cRes.filledQty > 0) {
              actionTaken = true;
              const remHedgeQty = Math.max(0, workingSn.hedge.qty - cRes.filledQty);
              const fullyClosedHedge = cRes.filledQty >= closeHedgeQty * 0.98 || remHedgeQty <= 1e-8;
              if (fullyClosedHedge) {
                workingSn.hedge = { amountU: 0, qty: 0, avgEntryPrice: 0, pnlU: 0, peakProfitU: 0 };
                params.onLegClosed?.(normSym, dHedgeSide);
              } else {
                workingSn.hedge = {
                  ...workingSn.hedge,
                  qty: remHedgeQty,
                  amountU: roundU2(remHedgeQty * (workingSn.hedge.avgEntryPrice || markPrice)),
                };
              }
              reports.push(makeOrderReport(normSym, 'CLOSE_HEDGE', 'FILLED', cRes.filledQty, cRes.avgPrice, cRes.filledAmountU, now));
              params.onLiveTradeLog?.({
                symbol: normSym,
                exchange: params.exchange,
                purpose: 'CLOSE_HEDGE',
                side: dHedgeSide,
                action: 'CLOSE',
                nodeTriggered: d.nodeTriggered,
                filledQty: cRes.filledQty,
                avgPrice: cRes.avgPrice,
                filledAmountU: cRes.filledAmountU,
                orderId: cRes.orderId,
                reason: `阶梯防爆7节点实盘${nodeTag}平对冲解套: ${d.reason}`,
                entryPriceHint: snState.hedge.avgEntryPrice || hedgePos?.entryPrice,
                mainEntryIdHint: mainPos?.entryId,
              });
            } else {
              closeOk = false;
              failed = true;
              const cErr = cRes.error || (cRes.success ? '交易所尚未确认实际平对冲数量' : '未知原因');
              reports.push(makeOrderReport(normSym, 'CLOSE_HEDGE', 'FAILED', 0, markPrice, 0, now, cErr));
              params.onLog?.('WARNING', `[阶梯防爆实盘] ${normSym} ${nodeTag} 平对冲失败: ${cErr}`);
            }
          }

          let restoredRealLegA: { amountU: number; qty: number; avgEntryPrice: number } | null = null;
          let lastRestoreRes: StaircaseLiveOrderResult | null = null;
          const currentABU = roundU2(workingSn.legA.amountU + workingSn.legB.amountU);
          const realGapU = Math.max(0, roundU2(baseAmountU - currentABU));
          const targetRestoreLegAU =
            workingSn.pendingRestoreLegAU && workingSn.pendingRestoreLegAU > 0
              ? realGapU
              : d.orders.restoreLegAU && d.orders.restoreLegAU > 0
                ? Math.max(0, roundU2(d.orders.restoreLegAU))
                : 0;
          if (closeOk && targetRestoreLegAU > 0) {
            const rRes = await executeWithMetric({
              symbol: normSym,
              exchange: params.exchange,
              side: dMainSide,
              action: 'OPEN',
              amountUsdt: targetRestoreLegAU,
              leverage: lev,
              purpose: 'RESTORE_A',
              reason: `阶梯防爆7节点实盘${nodeTag}补齐原A差额(${targetRestoreLegAU.toFixed(2)}U)恢复全仓位: ${d.reason}`,
            });
            if (rRes.success && rRes.filledQty > 0) {
              actionTaken = true;
              lastRestoreRes = rRes;
              const rExecPrice = rRes.avgPrice > 0 ? rRes.avgPrice : markPrice;
              const preQtyA = Math.max(0, workingSn.legA.qty);
              const preQtyB = Math.max(0, workingSn.legB.qty);
              const preQtyTotal = preQtyA + preQtyB;
              const preNotionalA = preQtyA > 0
                ? preQtyA * (workingSn.legA.entryPrice > 0 ? workingSn.legA.entryPrice : rExecPrice)
                : 0;
              const preNotionalB = preQtyB > 0
                ? preQtyB * (workingSn.legB.avgEntryPrice > 0 ? workingSn.legB.avgEntryPrice : rExecPrice)
                : 0;
              const preAvg = preQtyTotal > 0 ? (preNotionalA + preNotionalB) / preQtyTotal : rExecPrice;
              const preAmountU = roundU2(Math.max(0, workingSn.legA.amountU + workingSn.legB.amountU));
              restoredRealLegA = mergeRealLegFill(
                preAmountU > 0 ? preAmountU : Math.max(0, d.nextState.legA.amountU - targetRestoreLegAU),
                preQtyTotal,
                preAvg,
                rRes.filledQty,
                rExecPrice,
                rRes.filledAmountU
              );
              workingSn.pendingRestoreLegAU = 0;
              if (rRes.adjustedByMinNotional) {
                params.onLog?.(
                  'INFO',
                  `[阶梯防爆实盘] ${normSym} ${nodeTag} 补齐原A(${targetRestoreLegAU.toFixed(2)}U)受最小名义价值(${rRes.minNotional ?? '?'}U)限制调整，真实成交 ${rRes.filledAmountU.toFixed(2)}U 已回写原A账本`
                );
              }
              reports.push(makeOrderReport(normSym, 'RESTORE_A', 'FILLED', rRes.filledQty, rExecPrice, rRes.filledAmountU, now));
              params.onLiveTradeLog?.({
                symbol: normSym,
                exchange: params.exchange,
                purpose: 'RESTORE_A',
                side: dMainSide,
                action: 'OPEN',
                nodeTriggered: d.nodeTriggered,
                filledQty: rRes.filledQty,
                avgPrice: rExecPrice,
                filledAmountU: rRes.filledAmountU,
                orderId: rRes.orderId,
                reason: `阶梯防爆7节点实盘${nodeTag}补齐原A差额(${targetRestoreLegAU.toFixed(2)}U)恢复全仓位: ${d.reason}`,
                mainEntryIdHint: mainPos?.entryId,
              });
            } else {
              closeOk = false;
              failed = true;
              // 若对冲单已先平掉但补齐差额暂未成交，保存已合并的原A+原B与待续补 gap，下轮重试直接补齐缺口
              if (workingSn.hedge.amountU <= 0 && workingSn.hedge.qty <= 0) {
                const preQtyA = Math.max(0, workingSn.legA.qty);
                const preQtyB = Math.max(0, workingSn.legB.qty);
                const preQtyTotal = preQtyA + preQtyB;
                const preNotionalA = preQtyA > 0 ? preQtyA * (workingSn.legA.entryPrice > 0 ? workingSn.legA.entryPrice : markPrice) : 0;
                const preNotionalB = preQtyB > 0 ? preQtyB * (workingSn.legB.avgEntryPrice > 0 ? workingSn.legB.avgEntryPrice : markPrice) : 0;
                const mergedAvg = preQtyTotal > 0 ? (preNotionalA + preNotionalB) / preQtyTotal : markPrice;
                workingSn.legA = {
                  ...workingSn.legA,
                  amountU: currentABU,
                  qty: preQtyTotal,
                  entryPrice: mergedAvg,
                  realizedCutLossU: 0,
                  debtAmountU: 0,
                  tag: 'NORMAL',
                };
                workingSn.originalAEntryPrice = mergedAvg;
                workingSn.legB = { amountU: 0, qty: 0, avgEntryPrice: 0, unrealizedPnlU: 0 };
                workingSn.currentNode = 0;
                workingSn.cutHedgeStepCount = 0;
                workingSn.legBFilledCount = 0;
                workingSn.phase = d.nextState.phase;
                workingSn.pendingRestoreLegAU = targetRestoreLegAU;
                finalSn = cloneSevenNodeState(workingSn);
              }
              const rErr = rRes.error || (rRes.success ? '交易所尚未确认实际补足原A数量' : '未知原因');
              reports.push(makeOrderReport(normSym, 'RESTORE_A', 'FAILED', 0, markPrice, 0, now, rErr));
              params.onLog?.('WARNING', `[阶梯防爆实盘] ${normSym} ${nodeTag} 补足原A差额(${targetRestoreLegAU.toFixed(2)}U)失败，已保留待续补缺口: ${rErr}`);
            }
          }

          if (closeOk) {
            const nextCopy = cloneSevenNodeState(d.nextState);
            nextCopy.pendingRestoreLegAU = 0;
            if (restoredRealLegA) {
              nextCopy.legA = {
                ...nextCopy.legA,
                amountU: restoredRealLegA.amountU,
                qty: restoredRealLegA.qty,
                entryPrice: restoredRealLegA.avgEntryPrice,
              };
              nextCopy.originalAEntryPrice = restoredRealLegA.avgEntryPrice;
            }
            if (cfg.disableLegB && !mainPos && targetRestoreLegAU > 0) {
              if (lastRestoreRes && restoredRealLegA) {
                const freshEntryId = lastRestoreRes.orderId
                  ? `real_${normSym}_${dMainSide}_${lastRestoreRes.orderId}`
                  : `real_${normSym}_${dMainSide}_${now}`;
                nextTrackedLegAEntryId = freshEntryId;
                outerState = {
                  ...outerState,
                  reopenGraceUntil: now + 15_000,
                };
                params.onPositionReopened?.({
                  symbol: normSym,
                  side: dMainSide,
                  qty: restoredRealLegA.qty,
                  entryPrice: restoredRealLegA.avgEntryPrice,
                  amountU: restoredRealLegA.amountU,
                  orderId: lastRestoreRes.orderId,
                  entryId: freshEntryId,
                  leverage: lev,
                });
              } else {
                nextTrackedLegAEntryId = '';
              }
            }
            workingSn = nextCopy;
            finalSn = workingSn;
            events.push(`LIVE_NODE_${d.nodeTriggered}:${d.action}`);
            params.onLog?.('SUCCESS', `[阶梯防爆实盘] ${normSym} ${d.reason}`);
          } else {
            break;
          }
        } else if (d.action === 'FULL_CLEAR_AND_REOPEN_A_ON_HEDGE_PROFIT') {
          let clearOk = true;
          const nextCompleted = completedRounds + 1;
          const shouldReopen = nextCompleted < maxRounds;
          const closeMainQty = !workingSn.pendingClearHedgeOnly
            ? (getActiveSideQty(dMainSide) || Number(mainPos?.amount || 0))
            : 0;
          const closeHedgeQty = hedgePos && hedgePos.amount > 0 ? hedgePos.amount : getActiveSideQty(dHedgeSide);

          // 双向独立腿并行平仓（仅当主仓与对冲方向相反且同时存在时），消除单腿串行 HTTP 回执等待与中间 REST 对账抢占
          const canParallelCloseBothLegs =
            closeMainQty > 0 && closeHedgeQty > 0 && dMainSide !== dHedgeSide;

          const closeMainPromise = closeMainQty > 0
            ? executeWithMetric({
                symbol: normSym,
                exchange: params.exchange,
                side: dMainSide,
                action: 'CLOSE',
                quantity: closeMainQty,
                leverage: lev,
                purpose: 'CLOSE_MAIN',
                deferSync: canParallelCloseBothLegs || shouldReopen,
                reason: `阶梯防爆7节点实盘全平主仓: ${d.reason}`,
              })
            : null;

          const closeHedgePromise = (canParallelCloseBothLegs || (closeMainQty <= 0 && closeHedgeQty > 0))
            ? executeWithMetric({
                symbol: normSym,
                exchange: params.exchange,
                side: dHedgeSide,
                action: 'CLOSE',
                quantity: closeHedgeQty,
                leverage: lev,
                purpose: 'CLOSE_HEDGE',
                deferSync: shouldReopen,
                reason: `阶梯防爆7节点实盘全平对冲: ${d.reason}`,
              })
            : null;

          let cmRes: StaircaseLiveOrderResult | null = null;
          let chRes: StaircaseLiveOrderResult | null = null;
          if (canParallelCloseBothLegs && closeMainPromise && closeHedgePromise) {
            [cmRes, chRes] = await Promise.all([closeMainPromise, closeHedgePromise]);
          } else {
            if (closeMainPromise) {
              cmRes = await closeMainPromise;
            }
            if (cmRes && cmRes.success && closeHedgeQty > 0 && !closeHedgePromise) {
              chRes = await executeWithMetric({
                symbol: normSym,
                exchange: params.exchange,
                side: dHedgeSide,
                action: 'CLOSE',
                quantity: closeHedgeQty,
                leverage: lev,
                purpose: 'CLOSE_HEDGE',
                deferSync: shouldReopen,
                reason: `阶梯防爆7节点实盘全平对冲: ${d.reason}`,
              });
            } else if (closeHedgePromise) {
              chRes = await closeHedgePromise;
            }
          }

          if (cmRes) {
            if (cmRes.success) {
              actionTaken = true;
              // 主仓已在交易所平仓：立即同步清空 legA/legB 并标记 pendingClearHedgeOnly，防止对冲失败重入重复平主仓或卡死 HOLD
              workingSn.legA = {
                ...workingSn.legA,
                amountU: 0,
                qty: 0,
                unrealizedPnlU: 0,
              };
              workingSn.legB = {
                amountU: 0,
                qty: 0,
                avgEntryPrice: 0,
                unrealizedPnlU: 0,
              };
              workingSn.pendingClearHedgeOnly = true;
              finalSn = cloneSevenNodeState(workingSn);
              params.onLegClosed?.(normSym, dMainSide);
              reports.push(makeOrderReport(normSym, 'CLOSE_MAIN', 'FILLED', cmRes.filledQty, cmRes.avgPrice, cmRes.filledAmountU, now));
              params.onLiveTradeLog?.({
                symbol: normSym,
                exchange: params.exchange,
                purpose: 'CLOSE_MAIN',
                side: dMainSide,
                action: 'CLOSE',
                nodeTriggered: d.nodeTriggered,
                filledQty: cmRes.filledQty,
                avgPrice: cmRes.avgPrice,
                filledAmountU: cmRes.filledAmountU,
                orderId: cmRes.orderId,
                reason: `阶梯防爆7节点实盘全平主仓: ${d.reason}`,
                entryPriceHint: snState.legA.entryPrice || mainPos?.entryPrice,
                mainEntryIdHint: mainPos?.entryId,
              });
            } else {
              clearOk = false;
              failed = true;
              reports.push(makeOrderReport(normSym, 'CLOSE_MAIN', 'FAILED', 0, markPrice, 0, now, cmRes.error));
            }
          }

          if (chRes) {
            if (chRes.success && chRes.filledQty > 0) {
              actionTaken = true;
              const remHedgeQty = Math.max(0, workingSn.hedge.qty - chRes.filledQty);
              const fullyClosedHedge = chRes.filledQty >= closeHedgeQty * 0.98 || remHedgeQty <= 1e-8;
              if (fullyClosedHedge) {
                workingSn.hedge = { amountU: 0, qty: 0, avgEntryPrice: 0, pnlU: 0, peakProfitU: 0 };
                if (clearOk) {
                  workingSn.pendingClearHedgeOnly = false;
                }
                params.onLegClosed?.(normSym, dHedgeSide);
              } else {
                workingSn.hedge = {
                  ...workingSn.hedge,
                  qty: remHedgeQty,
                  amountU: roundU2(remHedgeQty * (workingSn.hedge.avgEntryPrice || markPrice)),
                };
                workingSn.pendingClearHedgeOnly = true;
                clearOk = false;
                failed = true;
                params.onLog?.(
                  'WARNING',
                  `[阶梯防爆实盘] ${normSym} 对冲仓部分平仓(${chRes.filledQty}/${closeHedgeQty})，暂缓新开原A并等待续平剩余对冲`
                );
              }
              finalSn = cloneSevenNodeState(workingSn);
              reports.push(makeOrderReport(normSym, 'CLOSE_HEDGE', 'FILLED', chRes.filledQty, chRes.avgPrice, chRes.filledAmountU, now));
              params.onLiveTradeLog?.({
                symbol: normSym,
                exchange: params.exchange,
                purpose: 'CLOSE_HEDGE',
                side: dHedgeSide,
                action: 'CLOSE',
                nodeTriggered: d.nodeTriggered,
                filledQty: chRes.filledQty,
                avgPrice: chRes.avgPrice,
                filledAmountU: chRes.filledAmountU,
                orderId: chRes.orderId,
                reason: `阶梯防爆7节点实盘全平对冲: ${d.reason}`,
                entryPriceHint: snState.hedge.avgEntryPrice || hedgePos?.entryPrice,
                mainEntryIdHint: mainPos?.entryId,
              });
            } else {
              clearOk = false;
              failed = true;
              finalSn = cloneSevenNodeState(workingSn);
              const chErr = chRes.error || (chRes.success ? '交易所尚未确认实际全平对冲数量' : '未知原因');
              reports.push(makeOrderReport(normSym, 'CLOSE_HEDGE', 'FAILED', 0, markPrice, 0, now, chErr));
              params.onLog?.('WARNING', `[阶梯防爆实盘] ${normSym} 全平对冲未确认(${chErr})，暂缓新开原A`);
            }
          }

          if (!clearOk) {
            break;
          }

          if (shouldReopen) {
            const reopenAmtU = d.orders.reopenLegAU ?? baseAmountU;
            const roRes = await executeWithMetric({
              symbol: normSym,
              exchange: params.exchange,
              side: dMainSide,
              action: 'OPEN',
              amountUsdt: reopenAmtU,
              leverage: lev,
              purpose: 'REOPEN_A',
              reason: `阶梯防爆7节点实盘全平重建原A: ${d.reason}`,
            });
            if (roRes.success && roRes.filledQty > 0) {
              actionTaken = true;
              completedRounds = nextCompleted;
              const reopenPrice = roRes.avgPrice > 0 ? roRes.avgPrice : markPrice;
              const reopenAmtActual =
                roRes.filledAmountU > 0 ? roRes.filledAmountU : roundU2(roRes.filledQty * reopenPrice);
              const freshEntryId = roRes.orderId
                ? `real_${normSym}_${dMainSide}_${roRes.orderId}`
                : `real_${normSym}_${dMainSide}_${now}`;
              nextTrackedLegAEntryId = freshEntryId;
              outerState = {
                ...outerState,
                reopenGraceUntil: now + 15_000,
              };
              finalSn = createInitialSevenNodeState({
                side: d.nextState.side,
                baseAmountU: reopenAmtU,
                entryPrice: reopenPrice,
                qty: roRes.filledQty,
              });
              finalSn.legA.amountU = roundU2(reopenAmtActual);
              params.onPositionReopened?.({
                symbol: normSym,
                side: dMainSide,
                qty: roRes.filledQty,
                entryPrice: reopenPrice,
                amountU: finalSn.legA.amountU,
                orderId: roRes.orderId,
                entryId: freshEntryId,
                leverage: lev,
              });
              reports.push(makeOrderReport(normSym, 'FULL_CLEAR_REOPEN_A', 'FILLED', roRes.filledQty, reopenPrice, reopenAmtActual, now));
              events.push('LIVE_NODE_7:FULL_CLEAR_AND_REOPEN_A');
              params.onLiveTradeLog?.({
                symbol: normSym,
                exchange: params.exchange,
                purpose: 'REOPEN_A',
                side: dMainSide,
                action: 'OPEN',
                nodeTriggered: d.nodeTriggered,
                filledQty: roRes.filledQty,
                avgPrice: reopenPrice,
                filledAmountU: reopenAmtActual,
                orderId: roRes.orderId,
                reason: `阶梯防爆7节点实盘全平重建原A: ${d.reason}`,
              });
              params.onLog?.('SUCCESS', `[阶梯防爆实盘] ${normSym} 全平重建原A成功 (均价=${reopenPrice}, 数量=${roRes.filledQty})`);
            } else {
              failed = true;
              completedRounds = nextCompleted;
              finalSn = {
                ...d.nextState,
                currentNode: 0,
                pendingClearHedgeOnly: false,
                legA: { amountU: 0, qty: 0, entryPrice: markPrice, realizedCutLossU: 0, unrealizedPnlU: 0, debtAmountU: 0, tag: 'NORMAL' },
                legB: { amountU: 0, qty: 0, avgEntryPrice: 0, unrealizedPnlU: 0 },
                hedge: { amountU: 0, qty: 0, avgEntryPrice: 0, pnlU: 0, peakProfitU: 0 },
              };
              const roErr = roRes.error || (roRes.success ? '交易所尚未确认重建原A成交数量' : '未知原因');
              reports.push(makeOrderReport(normSym, 'REOPEN_A', 'FAILED', 0, markPrice, 0, now, roErr));
              params.onLog?.('WARNING', `[阶梯防爆实盘] ${normSym} 全平成功但重建原A失败: ${roErr}`);
              break;
            }
          } else {
            completedRounds = nextCompleted;
            finalSn = {
              ...d.nextState,
              currentNode: 0,
              pendingClearHedgeOnly: false,
              legA: { amountU: 0, qty: 0, entryPrice: markPrice, realizedCutLossU: 0, unrealizedPnlU: 0, debtAmountU: 0, tag: 'NORMAL' },
              legB: { amountU: 0, qty: 0, avgEntryPrice: 0, unrealizedPnlU: 0 },
              hedge: { amountU: 0, qty: 0, avgEntryPrice: 0, pnlU: 0, peakProfitU: 0 },
            };
            reports.push(makeOrderReport(normSym, 'FULL_CLEAR_ALL_DONE', 'FILLED', 0, markPrice, 0, now));
            events.push('LIVE_NODE_7:FULL_CLEAR_ALL_DONE');
            params.onLog?.('SUCCESS', `[阶梯防爆实盘] ${normSym} 已达最大换仓轮次(${maxRounds})，全平收尾不再续开`);
            break;
          }
        }
      }

      if (failed) {
        this.liveFailureBackoffUntil.set(normSym, now + failureBackoffMs);
      } else {
        this.liveFailureBackoffUntil.delete(normSym);
      }

      const dispatchToFillMs = roundMs1(perfNowMs() - dispatchStartPerf);
      const updateStartPerf = perfNowMs();
      const stageOverride: HedgeCycleState['stage'] | undefined =
        completedRounds >= maxRounds &&
        finalSn.legA.amountU <= 0 &&
        finalSn.legB.amountU <= 0 &&
        finalSn.hedge.amountU <= 0
          ? 'ALL_DONE'
          : undefined;
      const syncedState = this.syncOuterState(
        outerState,
        finalSn,
        now,
        completedRounds,
        baseAmountU,
        stageOverride,
        nextTrackedLegAEntryId,
        true
      );
      this.liveStates.set(normSym, syncedState);
      this.persistToStorageSafe(true, true);
      params.onStateSynced?.(normSym, syncedState);
      const updateMs = roundMs1(perfNowMs() - updateStartPerf);
      const totalMs = roundMs1(perfNowMs() - tickStartPerf);
      const latencyMs: StaircaseLatencyMetrics = {
        readMs,
        decideMs,
        dispatchToFillMs,
        updateMs,
        totalMs,
        triggerPrice: markPrice,
        legs: legMetrics,
      };
      if (legMetrics.length > 0) {
        const legSummary = legMetrics
          .map((m) => `${m.purpose}:d2f=${m.dispatchToFillMs}ms px=${m.dispatchPrice}->${m.fillAvgPrice} slip=${formatSignedPct3(m.slippagePct)}`)
          .join(', ');
        params.onLog?.(
          'INFO',
          `[阶梯防爆耗时] ${normSym} action=${firstDecision.action} triggerPx=${markPrice} | read=${readMs}ms decide=${decideMs}ms dispatch2Fill=${dispatchToFillMs}ms update=${updateMs}ms total=${totalMs}ms | legs=[${legSummary}]`
        );
      }

      return {
        symbol: normSym,
        state: syncedState,
        events,
        reports,
        decisions: tick.decisions,
        actionTaken,
        latencyMs,
      };
    } finally {
      this.liveInFlight.delete(normSym);
    }
  }
}
