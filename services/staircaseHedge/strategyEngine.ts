/**
 * 3. 阶梯防爆换仓循环 — 纯状态机引擎 (Browser & Node 通用)
 * 严禁在此文件引入任何 Node 原生模块 (fs/path)，确保前端构建安全。
 * 遵循系统铁律：所有盈亏比例均按价格真实变动百分比（不乘杠杆倍数）计算。
 */

import {
  evaluateHedgeUnwindAndRestore,
  markBaseAsAntiLiqHedge,
  type PositionTag,
} from './hedgeUnwindRestore';
import type {
  StaircaseConfig,
  StaircaseCycleState,
} from './sevenNodeCycle';
import type { ResolvedTierThresholds } from './fourTierVolatility';

export * from './sevenNodeCycle';
export * from './fourTierVolatility';
export type { PositionTag };
export type Direction = 'LONG' | 'SHORT';
export type DirectionState = Direction | 'PENDING';
export type PositionSideTag = 'MAIN' | 'HEDGE';

export interface StepRule {
  step: 1 | 2 | 3;
  minAmpPct: number;
  maxAmpPct: number | null;
  triggerLossPct: number;
  hedgeTpPct: number;
  profitPullbackPct: number;
  label: string;
}

export type RoundStage =
  | 'WAIT_DIRECTION'
  | 'RUNNING'
  | 'ROUND_DONE'
  | 'ALL_DONE'
  | 'PAUSED_ON_ERROR';

export interface OpenLeg {
  legIndex: number;
  entryPrice: number;
  amountU: number;
  qty: number;
  openedAt: number;
  orderId?: string;
  clientOrderId?: string;
}

export type AmplitudeSourceStatus =
  | 'LIVE'
  | 'DEGRADED_EMPTY'
  | 'DEGRADED_INVALID'
  | 'DEGRADED_FETCH_ERROR';

export interface AmplitudeEvaluationResult {
  avg1hAmplitudePct: number;
  activeStep: StepRule;
  status: AmplitudeSourceStatus;
  degraded: boolean;
  validCount: number;
  notice: string | null;
}

export interface RoundPositionSnapshot {
  direction: Direction;
  sideTag: PositionSideTag;
  legs: OpenLeg[];
  avgEntryPrice: number;
  totalAmountU: number;
  totalQty: number;
  peakProfitPct: number;
  peakPrice: number;
  hedgeTriggeredAtLossPct?: number;
  lastStepAt?: number;
  /** 是否由已有仓位快照直接接管而来（防重复开仓） */
  adoptedFromExisting?: boolean;
  /** 初始开仓基准数量（解套清退后还原至此数量） */
  initialQty?: number;
  /** 当前仓位性质标记：普通仓位 / 防爆对冲 */
  positionTag?: PositionTag;
}

export type OrderIntentAction =
  | 'OPEN_MAIN'
  | 'CLOSE_MAIN'
  | 'TRIM_MAIN'
  | 'OPEN_HEDGE'
  | 'CLOSE_HEDGE'
  | 'REVERSE_OPEN_MAIN';

export interface PendingOrderIntent {
  intentId: string;
  action: OrderIntentAction;
  direction: Direction;
  amountU: number;
  /** 仅 TRIM_MAIN 等按精确数量部分减仓动作使用 */
  qty?: number;
  reason: string;
  createdAt: number;
  clientOrderId: string;
}

export interface OrderExecutionReport {
  intentId: string;
  clientOrderId: string;
  orderId?: string;
  status: 'FILLED' | 'PARTIALLY_FILLED' | 'REJECTED' | 'FAILED';
  filledQty: number;
  avgPrice: number;
  filledAmountU: number;
  executedAt: number;
  error?: string;
}

export interface HedgeCycleState {
  symbol: string;
  enabled: boolean;
  maxRounds: number;
  currentRound: number;
  completedRounds: number;
  stage: RoundStage;
  slotTotalAmountU: number;
  fourStepAmountsU: [number, number, number, number];
  currentDirection: DirectionState;
  activeStep: StepRule;
  avg1hAmplitudePct: number;
  /** 1h K 线振幅来源状态（显式区分实测与降级） */
  amplitudeStatus?: AmplitudeSourceStatus;
  /** 是否已降级使用保守默认档位 */
  amplitudeDegraded?: boolean;
  /** 降级原因与提示文案（非降级为 null） */
  amplitudeNotice?: string | null;
  mainPosition: RoundPositionSnapshot | null;
  hedgePosition: RoundPositionSnapshot | null;
  pendingIntents: PendingOrderIntent[];
  /** 7 节点独立原 A / 原 B 子账本状态机（模拟盘主运行态） */
  sevenNodeState?: StaircaseCycleState | null;
  /** 可选：7 节点覆盖配置（如缓冲比例、回撤阈值等） */
  sevenNodeConfig?: Partial<StaircaseConfig>;
  /** 近 12 根 1H K 线平均振幅（无杠杆小数，公式 (high-low)/open） */
  fourTierAvgAmplitude?: number;
  /** 当前命中的 4 档波动阈值快照 */
  resolvedVolatilityTier?: ResolvedTierThresholds;
  /** 正在守护的原始主仓 entryId（用于识别平仓后再开/复开新仓位并自动清理旧周期状态） */
  trackedLegAEntryId?: string;
  /** 9.6% 全平重建原A后的短暂保护窗口结束时间戳（ms），防止未及时刷新的旧持仓回写覆写新原A */
  reopenGraceUntil?: number;
  /** 标识该状态所属运行链路（true=实盘，false/undefined=模拟盘） */
  isLiveMode?: boolean;
  lastReconciledAt: number;
  lastError?: string;
  updatedAt: number;
}

export interface Kline1hSample {
  open?: number;
  high: number;
  low: number;
  close?: number;
  openTime?: number;
}

export interface ExistingPositionSnapshotInput {
  direction: Direction;
  entryPrice: number;
  amountU?: number;
  qty?: number;
  openedAt?: number;
  orderId?: string;
  clientOrderId?: string;
  peakProfitPct?: number;
  peakPrice?: number;
}

export interface DetectedPositionsInput {
  longCoins?: string[];
  shortCoins?: string[];
  longAmountU?: number;
  shortAmountU?: number;
  /** 已有同向仓位明细快照（用于在 WAIT_DIRECTION 下直接接管，防重复开仓） */
  positions?: ExistingPositionSnapshotInput[];
  /** 直接提供的单向主仓聚合快照（优先于 positions） */
  mainSnapshot?: ExistingPositionSnapshotInput | null;
  /** 仅当明确确认无现有持仓需要新开局时设为 true */
  allowOpenWhenNoSnapshot?: boolean;
}

export interface TickEvaluationInput {
  markPrice: number;
  now: number;
  klines1h?: Kline1hSample[];
  /** 若 1h K 线接口拉取失败，显式传入错误信息以触发带留痕的保守降级 */
  klines1hError?: string | null;
  detectedPositions?: DetectedPositionsInput;
  /** 可选：解套还原时的手续费/滑点缓冲金额（U，默认 0） */
  unwindFeeBufferU?: number;
  /** 可选：交易对数量步进（用于向下规整清退新增原仓位数量） */
  qtyStep?: number;
}

export interface TickEvaluationResult {
  nextState: HedgeCycleState;
  intents: PendingOrderIntent[];
  events: string[];
}

export const AMPLITUDE_STEP_TABLE: readonly StepRule[] = [
  {
    step: 1,
    minAmpPct: 0,
    maxAmpPct: 1.5,
    triggerLossPct: 1.0,
    hedgeTpPct: 2.0,
    profitPullbackPct: 0.5,
    label: '1档（1H振幅 < 1.5%）',
  },
  {
    step: 2,
    minAmpPct: 1.5,
    maxAmpPct: 3.0,
    triggerLossPct: 1.5,
    hedgeTpPct: 3.0,
    profitPullbackPct: 0.8,
    label: '2档（1H振幅 1.5% ~ 3.0%）',
  },
  {
    step: 3,
    minAmpPct: 3.0,
    maxAmpPct: null,
    triggerLossPct: 2.0,
    hedgeTpPct: 4.0,
    profitPullbackPct: 1.0,
    label: '3档（1H振幅 >= 3.0%）',
  },
] as const;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function oppositeDirection(dir: Direction): Direction {
  return dir === 'LONG' ? 'SHORT' : 'LONG';
}

function calcUnleveragedPnlPct(
  direction: Direction,
  entryPrice: number,
  markPrice: number
): number {
  if (!(entryPrice > 0) || !(markPrice > 0)) return 0;
  if (direction === 'LONG') {
    return ((markPrice - entryPrice) / entryPrice) * 100;
  }
  return ((entryPrice - markPrice) / entryPrice) * 100;
}

function makeIntent(
  symbol: string,
  action: OrderIntentAction,
  direction: Direction,
  amountU: number,
  reason: string,
  now: number,
  seq: number
): PendingOrderIntent {
  const cleanSym = symbol.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  const id = `SH_${cleanSym}_${action}_${now}_${seq}`;
  return {
    intentId: id,
    action,
    direction,
    amountU: Math.max(0, round2(amountU)),
    reason,
    createdAt: now,
    clientOrderId: id.slice(0, 32),
  };
}

/**
 * 读取当前槽位总额自动分 4 次计算（100U 仅作示例参考）
 */
export function calcFourStepAmountFromTotal(
  slotTotalAmountU: number
): [number, number, number, number] {
  if (!Number.isFinite(slotTotalAmountU) || slotTotalAmountU <= 0) {
    return [0, 0, 0, 0];
  }
  const total = round2(slotTotalAmountU);
  const perStep = round2(total / 4);
  const fourth = round2(total - perStep * 3);
  return [perStep, perStep, perStep, Math.max(0, fourth)];
}

/**
 * 根据活跃持仓自动识别主方向，无需用户手动选多空
 */
export function detectDirectionFromPositions(
  detected?: DetectedPositionsInput | null
): DirectionState {
  if (!detected) return 'PENDING';
  const longCount = Array.isArray(detected.longCoins) ? detected.longCoins.length : 0;
  const shortCount = Array.isArray(detected.shortCoins) ? detected.shortCoins.length : 0;

  if (longCount > 0 && shortCount === 0) return 'LONG';
  if (shortCount > 0 && longCount === 0) return 'SHORT';
  if (longCount === 0 && shortCount === 0) {
    const longU = Number(detected.longAmountU || 0);
    const shortU = Number(detected.shortAmountU || 0);
    if (longU > 0 && shortU <= 0) return 'LONG';
    if (shortU > 0 && longU <= 0) return 'SHORT';
    return 'PENDING';
  }

  const longU = Number(detected.longAmountU || 0);
  const shortU = Number(detected.shortAmountU || 0);
  if (longU !== shortU && (longU > 0 || shortU > 0)) {
    return longU > shortU ? 'LONG' : 'SHORT';
  }
  if (longCount > shortCount) return 'LONG';
  if (shortCount > longCount) return 'SHORT';
  return 'PENDING';
}

export function calcAvg1hAmplitudePct(
  klines1h?: Kline1hSample[],
  lookback: number = 12
): number {
  if (!Array.isArray(klines1h) || klines1h.length === 0) return 0;
  const valid = klines1h.filter(
    (k) =>
      k &&
      Number.isFinite(k.high) &&
      Number.isFinite(k.low) &&
      k.low > 0 &&
      k.high >= k.low
  );
  if (valid.length === 0) return 0;
  const slice = valid.slice(-Math.max(1, Math.floor(lookback)));
  const sumPct = slice.reduce(
    (acc, k) => acc + ((k.high - k.low) / k.low) * 100,
    0
  );
  return round4(sumPct / slice.length);
}

export interface AmplitudeRangeConfig {
  minPct?: number;
  maxPct?: number;
}

export function normalizeAmplitudeRange(customRange?: AmplitudeRangeConfig): {
  minPct: number;
  maxPct: number;
} {
  const rawMin = Number(customRange?.minPct);
  const rawMax = Number(customRange?.maxPct);
  const minVal = Number.isFinite(rawMin) && rawMin > 0 ? round2(rawMin) : 1.5;
  const maxVal = Number.isFinite(rawMax) && rawMax > 0 ? round2(rawMax) : 3.0;
  return minVal <= maxVal
    ? { minPct: minVal, maxPct: maxVal }
    : { minPct: maxVal, maxPct: minVal };
}

export function buildAmplitudeStepTable(customRange?: AmplitudeRangeConfig): StepRule[] {
  const { minPct, maxPct } = normalizeAmplitudeRange(customRange);
  return [
    {
      ...AMPLITUDE_STEP_TABLE[0],
      minAmpPct: 0,
      maxAmpPct: minPct,
      label: `1档（1H振幅 < ${minPct}%）`,
    },
    {
      ...AMPLITUDE_STEP_TABLE[1],
      minAmpPct: minPct,
      maxAmpPct: maxPct,
      label: `2档（1H振幅 ${minPct}% ~ ${maxPct}%）`,
    },
    {
      ...AMPLITUDE_STEP_TABLE[2],
      minAmpPct: maxPct,
      maxAmpPct: null,
      label: `3档（1H振幅 >= ${maxPct}%）`,
    },
  ];
}

export function resolveStepByAmplitude(
  avg1hAmplitudePct: number,
  customRange?: AmplitudeRangeConfig
): StepRule {
  const table = customRange ? buildAmplitudeStepTable(customRange) : AMPLITUDE_STEP_TABLE;
  const amp = Number.isFinite(avg1hAmplitudePct) ? Math.max(0, avg1hAmplitudePct) : 0;
  const found = table.find(
    (rule) => amp >= rule.minAmpPct && (rule.maxAmpPct === null || amp < rule.maxAmpPct)
  );
  return found ?? table[0];
}

/**
 * 评估 1h K 线振幅并返回显式来源状态与降级提示，避免空数据/拉取失败静默落回 0%
 */
export function evaluate1hAmplitude(
  klines1h?: Kline1hSample[],
  lookback: number = 12,
  fetchError?: string | null,
  customRange?: AmplitudeRangeConfig
): AmplitudeEvaluationResult {
  const table = customRange ? buildAmplitudeStepTable(customRange) : AMPLITUDE_STEP_TABLE;
  const defaultRule = table[0];
  const errText = typeof fetchError === 'string' ? fetchError.trim() : '';

  if (errText.length > 0) {
    return {
      avg1hAmplitudePct: 0,
      activeStep: defaultRule,
      status: 'DEGRADED_FETCH_ERROR',
      degraded: true,
      validCount: 0,
      notice: `1h K 线获取失败（${errText}），已显式降级为保守默认档位：${defaultRule.label}`,
    };
  }

  if (!Array.isArray(klines1h) || klines1h.length === 0) {
    return {
      avg1hAmplitudePct: 0,
      activeStep: defaultRule,
      status: 'DEGRADED_EMPTY',
      degraded: true,
      validCount: 0,
      notice: `1h K 线数据为空，已显式降级为保守默认档位：${defaultRule.label}`,
    };
  }

  const valid = klines1h.filter(
    (k) =>
      k &&
      Number.isFinite(k.high) &&
      Number.isFinite(k.low) &&
      k.low > 0 &&
      k.high >= k.low
  );

  if (valid.length === 0) {
    return {
      avg1hAmplitudePct: 0,
      activeStep: defaultRule,
      status: 'DEGRADED_INVALID',
      degraded: true,
      validCount: 0,
      notice: `1h K 线无有效数据，已显式降级为保守默认档位：${defaultRule.label}`,
    };
  }

  const slice = valid.slice(-Math.max(1, Math.floor(lookback)));
  const sumPct = slice.reduce(
    (acc, k) => acc + ((k.high - k.low) / k.low) * 100,
    0
  );
  const avg = round4(sumPct / slice.length);
  return {
    avg1hAmplitudePct: avg,
    activeStep: resolveStepByAmplitude(avg, customRange),
    status: 'LIVE',
    degraded: false,
    validCount: slice.length,
    notice: null,
  };
}

function buildAdoptedMainSnapshot(
  detected: DetectedPositionsInput | undefined,
  direction: Direction,
  markPrice: number,
  now: number
): RoundPositionSnapshot | null {
  if (!detected) return null;

  const candidates: ExistingPositionSnapshotInput[] = [];
  if (detected.mainSnapshot && detected.mainSnapshot.direction === direction) {
    candidates.push(detected.mainSnapshot);
  } else if (Array.isArray(detected.positions) && detected.positions.length > 0) {
    for (const p of detected.positions) {
      if (p && p.direction === direction) {
        candidates.push(p);
      }
    }
  }

  const legs: OpenLeg[] = [];
  let maxProvidedPeakPct = 0;
  let providedPeakPrice = 0;

  for (const c of candidates) {
    const entryPrice = Number(c.entryPrice);
    if (!Number.isFinite(entryPrice) || entryPrice <= 0) continue;

    const rawQty = Number(c.qty);
    const rawAmountU = Number(c.amountU);
    const qty =
      Number.isFinite(rawQty) && rawQty > 0
        ? rawQty
        : Number.isFinite(rawAmountU) && rawAmountU > 0
          ? rawAmountU / entryPrice
          : 0;
    const amountU =
      Number.isFinite(rawAmountU) && rawAmountU > 0
        ? round2(rawAmountU)
        : round2(qty * entryPrice);

    if (!(qty > 0) || !(amountU > 0)) continue;

    legs.push({
      legIndex: legs.length + 1,
      entryPrice,
      amountU,
      qty,
      openedAt: Number.isFinite(c.openedAt) && (c.openedAt ?? 0) > 0 ? Number(c.openedAt) : now,
      orderId: c.orderId,
      clientOrderId: c.clientOrderId,
    });

    if (Number.isFinite(c.peakProfitPct) && Number(c.peakProfitPct) > maxProvidedPeakPct) {
      maxProvidedPeakPct = Number(c.peakProfitPct);
      providedPeakPrice =
        Number.isFinite(c.peakPrice) && Number(c.peakPrice) > 0 ? Number(c.peakPrice) : entryPrice;
    }
  }

  if (legs.length === 0) return null;

  const totalQty = legs.reduce((s, l) => s + l.qty, 0);
  const totalAmountU = round2(legs.reduce((s, l) => s + l.amountU, 0));
  const weightedNotional = legs.reduce((s, l) => s + l.qty * l.entryPrice, 0);
  const avgEntryPrice = totalQty > 0 ? weightedNotional / totalQty : legs[0].entryPrice;
  const currentPnlPct = calcUnleveragedPnlPct(direction, avgEntryPrice, markPrice);
  const peakProfitPct = round4(Math.max(0, maxProvidedPeakPct, currentPnlPct));
  const peakPrice =
    currentPnlPct > maxProvidedPeakPct && markPrice > 0
      ? markPrice
      : providedPeakPrice > 0
        ? providedPeakPrice
        : avgEntryPrice;

  return {
    direction,
    sideTag: 'MAIN',
    legs,
    avgEntryPrice,
    totalAmountU,
    totalQty,
    peakProfitPct,
    peakPrice,
    lastStepAt: now,
    adoptedFromExisting: true,
    initialQty: totalQty,
    positionTag: 'NORMAL',
  };
}

function hasMatchingExposure(
  detected: DetectedPositionsInput | undefined,
  direction: Direction
): boolean {
  if (!detected) return false;
  if (direction === 'LONG') {
    const count = Array.isArray(detected.longCoins) ? detected.longCoins.length : 0;
    const amt = Number(detected.longAmountU || 0);
    return count > 0 || amt > 0;
  }
  const count = Array.isArray(detected.shortCoins) ? detected.shortCoins.length : 0;
  const amt = Number(detected.shortAmountU || 0);
  return count > 0 || amt > 0;
}

export const STAIRCASE_PREVIEW_STORAGE_KEY = 'staircase_hedge_preview_cache_v1';
const STAIRCASE_STORAGE_PREFIX = 'staircase_hedge_';

/**
 * 清理浏览器端仅属于「3. 阶梯防爆换仓循环」的临时缓存键，绝不触碰任何其他业务数据。
 */
export function clearStaircaseBrowserCache(storageKey?: string): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    if (storageKey) {
      window.localStorage.removeItem(storageKey);
      return;
    }
    const keysToRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (k && (k === STAIRCASE_PREVIEW_STORAGE_KEY || k.startsWith(STAIRCASE_STORAGE_PREFIX))) {
        keysToRemove.push(k);
      }
    }
    for (const k of keysToRemove) {
      window.localStorage.removeItem(k);
    }
  } catch {
    // 忽略受限环境（隐私模式/iframe）存储访问异常
  }
}

export function createPendingDirectionState(params: {
  symbol: string;
  slotTotalAmountU: number;
  maxRounds?: number;
  enabled?: boolean;
  avg1hAmplitudePct?: number;
  amplitudeStatus?: AmplitudeSourceStatus;
  amplitudeNotice?: string | null;
  now?: number;
}): HedgeCycleState {
  const now = params.now ?? Date.now();
  const hasExplicitAmp = Number.isFinite(params.avg1hAmplitudePct);
  const avgAmp = hasExplicitAmp ? Number(params.avg1hAmplitudePct) : 0;
  const defaultRule = AMPLITUDE_STEP_TABLE[0];
  const ampStatus: AmplitudeSourceStatus =
    params.amplitudeStatus ?? (hasExplicitAmp ? 'LIVE' : 'DEGRADED_EMPTY');
  const ampDegraded = ampStatus !== 'LIVE';
  const ampNotice =
    params.amplitudeNotice !== undefined
      ? params.amplitudeNotice
      : ampDegraded
        ? `尚未获取 1h K 线数据，暂按保守默认档位：${defaultRule.label}`
        : null;
  const totalU = Math.max(0, Number(params.slotTotalAmountU) || 0);
  const maxRounds = Math.max(1, Math.floor(params.maxRounds ?? 3));
  return {
    symbol: params.symbol.toUpperCase(),
    enabled: params.enabled ?? true,
    maxRounds,
    currentRound: 0,
    completedRounds: 0,
    stage: 'WAIT_DIRECTION',
    slotTotalAmountU: round2(totalU),
    fourStepAmountsU: calcFourStepAmountFromTotal(totalU),
    currentDirection: 'PENDING',
    activeStep: resolveStepByAmplitude(avgAmp),
    avg1hAmplitudePct: round4(avgAmp),
    amplitudeStatus: ampStatus,
    amplitudeDegraded: ampDegraded,
    amplitudeNotice: ampNotice,
    mainPosition: null,
    hedgePosition: null,
    pendingIntents: [],
    lastReconciledAt: now,
    updatedAt: now,
  };
}

/**
 * 构建关闭/互斥切换后的干净重置态（内存态清理用）
 */
export function createClearedRuntimeState(
  symbol: string,
  now: number = Date.now()
): HedgeCycleState {
  return createPendingDirectionState({
    symbol,
    slotTotalAmountU: 0,
    maxRounds: 3,
    enabled: false,
    amplitudeStatus: 'DEGRADED_EMPTY',
    amplitudeNotice: null,
    now,
  });
}

export function createRoundState(params: {
  symbol: string;
  direction: Direction;
  slotTotalAmountU: number;
  entryPrice?: number;
  maxRounds?: number;
  currentRound?: number;
  completedRounds?: number;
  enabled?: boolean;
  avg1hAmplitudePct?: number;
  amplitudeStatus?: AmplitudeSourceStatus;
  amplitudeNotice?: string | null;
  now?: number;
}): HedgeCycleState {
  const now = params.now ?? Date.now();
  const hasExplicitAmp = Number.isFinite(params.avg1hAmplitudePct);
  const avgAmp = hasExplicitAmp ? Number(params.avg1hAmplitudePct) : 0;
  const defaultRule = AMPLITUDE_STEP_TABLE[0];
  const ampStatus: AmplitudeSourceStatus =
    params.amplitudeStatus ?? (hasExplicitAmp ? 'LIVE' : 'DEGRADED_EMPTY');
  const ampDegraded = ampStatus !== 'LIVE';
  const ampNotice =
    params.amplitudeNotice !== undefined
      ? params.amplitudeNotice
      : ampDegraded
        ? `尚未获取 1h K 线数据，暂按保守默认档位：${defaultRule.label}`
        : null;
  const totalU = Math.max(0, Number(params.slotTotalAmountU) || 0);
  const fourSteps = calcFourStepAmountFromTotal(totalU);
  const maxRounds = Math.max(1, Math.floor(params.maxRounds ?? 3));
  const firstStepAmountU = fourSteps[0];
  const entryPrice = Number(params.entryPrice || 0);
  const initialMain: RoundPositionSnapshot | null =
    entryPrice > 0 && firstStepAmountU > 0
      ? {
          direction: params.direction,
          sideTag: 'MAIN',
          legs: [
            {
              legIndex: 1,
              entryPrice,
              amountU: firstStepAmountU,
              qty: firstStepAmountU / entryPrice,
              openedAt: now,
            },
          ],
          avgEntryPrice: entryPrice,
          totalAmountU: firstStepAmountU,
          totalQty: firstStepAmountU / entryPrice,
          peakProfitPct: 0,
          peakPrice: entryPrice,
          lastStepAt: now,
        }
      : null;

  return {
    symbol: params.symbol.toUpperCase(),
    enabled: params.enabled ?? true,
    maxRounds,
    currentRound: Math.max(1, Math.floor(params.currentRound ?? 1)),
    completedRounds: Math.max(0, Math.floor(params.completedRounds ?? 0)),
    stage: 'RUNNING',
    slotTotalAmountU: round2(totalU),
    fourStepAmountsU: fourSteps,
    currentDirection: params.direction,
    activeStep: resolveStepByAmplitude(avgAmp),
    avg1hAmplitudePct: round4(avgAmp),
    amplitudeStatus: ampStatus,
    amplitudeDegraded: ampDegraded,
    amplitudeNotice: ampNotice,
    mainPosition: initialMain,
    hedgePosition: null,
    pendingIntents: [],
    lastReconciledAt: now,
    updatedAt: now,
  };
}

function updateSnapshotPeaks(
  snap: RoundPositionSnapshot,
  markPrice: number
): { snap: RoundPositionSnapshot; pnlPct: number } {
  const pnlPct = calcUnleveragedPnlPct(snap.direction, snap.avgEntryPrice, markPrice);
  const isNewPeak = pnlPct > snap.peakProfitPct;
  const nextSnap: RoundPositionSnapshot = isNewPeak
    ? {
        ...snap,
        peakProfitPct: round4(pnlPct),
        peakPrice: markPrice,
      }
    : snap;
  return { snap: nextSnap, pnlPct };
}

function mergeLegIntoSnapshot(
  existing: RoundPositionSnapshot | null,
  direction: Direction,
  sideTag: PositionSideTag,
  report: OrderExecutionReport,
  now: number
): RoundPositionSnapshot {
  const qty = Math.max(0, report.filledQty);
  const price = Math.max(0, report.avgPrice);
  const amountU =
    report.filledAmountU > 0 ? report.filledAmountU : round2(qty * price);

  const prevLegs = existing?.legs ?? [];
  const nextLeg: OpenLeg = {
    legIndex: prevLegs.length + 1,
    entryPrice: price,
    amountU,
    qty,
    openedAt: report.executedAt || now,
    orderId: report.orderId,
    clientOrderId: report.clientOrderId,
  };
  const legs = [...prevLegs, nextLeg];
  const totalQty = legs.reduce((s, l) => s + l.qty, 0);
  const totalAmountU = round2(legs.reduce((s, l) => s + l.amountU, 0));
  const weightedNotional = legs.reduce((s, l) => s + l.qty * l.entryPrice, 0);
  const avgEntryPrice = totalQty > 0 ? weightedNotional / totalQty : price;

  return {
    direction,
    sideTag,
    legs,
    avgEntryPrice,
    totalAmountU,
    totalQty,
    peakProfitPct: existing?.peakProfitPct ?? 0,
    peakPrice: existing?.peakPrice ?? price,
    hedgeTriggeredAtLossPct: existing?.hedgeTriggeredAtLossPct,
    lastStepAt: now,
    initialQty: existing?.initialQty ?? totalQty,
    positionTag: existing?.positionTag ?? 'NORMAL',
  };
}

export function evaluatePriceTick(
  state: HedgeCycleState,
  input: TickEvaluationInput
): TickEvaluationResult {
  const now = input.now;
  const markPrice = input.markPrice;
  const events: string[] = [];

  if (!(markPrice > 0) || !Number.isFinite(markPrice)) {
    return { nextState: state, intents: [], events: ['INVALID_MARK_PRICE'] };
  }

  let avgAmp = state.avg1hAmplitudePct;
  let activeStep = state.activeStep;
  let amplitudeStatus: AmplitudeSourceStatus = state.amplitudeStatus ?? 'DEGRADED_EMPTY';
  let amplitudeDegraded = state.amplitudeDegraded ?? amplitudeStatus !== 'LIVE';
  let amplitudeNotice: string | null = state.amplitudeNotice ?? null;

  if (input.klines1h !== undefined || (typeof input.klines1hError === 'string' && input.klines1hError.trim().length > 0)) {
    const ampEval = evaluate1hAmplitude(input.klines1h, 12, input.klines1hError);
    avgAmp = ampEval.avg1hAmplitudePct;
    activeStep = ampEval.activeStep;
    amplitudeStatus = ampEval.status;
    amplitudeDegraded = ampEval.degraded;
    amplitudeNotice = ampEval.notice;
    if (ampEval.degraded) {
      events.push(`AMPLITUDE_DEGRADED:${ampEval.status}`);
    }
  } else if (amplitudeDegraded) {
    events.push(`AMPLITUDE_DEGRADED:${amplitudeStatus}`);
  }

  let nextState: HedgeCycleState = {
    ...state,
    avg1hAmplitudePct: avgAmp,
    activeStep,
    amplitudeStatus,
    amplitudeDegraded,
    amplitudeNotice,
    updatedAt: now,
  };

  if (!nextState.enabled) {
    return { nextState, intents: [], events: [...events, 'STRATEGY_DISABLED'] };
  }

  if (nextState.stage === 'ALL_DONE' || nextState.stage === 'PAUSED_ON_ERROR') {
    return { nextState, intents: [], events: [...events, `STAGE_${nextState.stage}`] };
  }

  // 在途委托尚未对账完成前，不重复产生同批次新指令
  if (nextState.pendingIntents.length > 0) {
    return { nextState, intents: [], events: [...events, 'WAITING_RECONCILE'] };
  }

  const intents: PendingOrderIntent[] = [];

  // 1. 待识别方向状态：优先从现有持仓自动识别多空并接管已有仓位快照，严禁重复 OPEN_MAIN
  if (nextState.stage === 'WAIT_DIRECTION' || nextState.currentDirection === 'PENDING') {
    const detected = detectDirectionFromPositions(input.detectedPositions);
    if (detected === 'PENDING') {
      return { nextState, intents: [], events: [...events, 'DIRECTION_PENDING'] };
    }
    const roundNum = Math.max(1, nextState.completedRounds + 1);
    events.push(`AUTO_DETECTED_DIRECTION:${detected}`);

    // 1A. 若状态机尚未持有主仓账本，优先尝试从已有仓位快照直接接管
    const adoptedMain =
      nextState.mainPosition ??
      buildAdoptedMainSnapshot(input.detectedPositions, detected, markPrice, now);

    if (adoptedMain) {
      nextState = {
        ...nextState,
        currentDirection: detected,
        currentRound: roundNum,
        stage: 'RUNNING',
        mainPosition: adoptedMain,
        lastError: undefined,
      };
      if (!state.mainPosition && adoptedMain.adoptedFromExisting) {
        events.push(`ADOPTED_EXISTING_MAIN:${detected}`);
      }
      return { nextState, intents: [], events };
    }

    // 1B. 已检测到同向持仓敞口但缺少完整快照（入场均价/数量）时，保持 WAIT_DIRECTION 防止下个 tick 重复开仓
    if (
      hasMatchingExposure(input.detectedPositions, detected) &&
      input.detectedPositions?.allowOpenWhenNoSnapshot !== true
    ) {
      nextState = {
        ...nextState,
        lastError: `检测到已有 ${detected} 持仓但缺少完整仓位快照（entryPrice/amountU/qty），暂不发出 OPEN_MAIN 以防重复开仓`,
      };
      events.push(`WAIT_EXISTING_SNAPSHOT:${detected}`);
      return { nextState, intents: [], events };
    }

    // 1C. 确实无现有仓位需要新开局时，才生成第 1 阶 OPEN_MAIN 意图
    nextState = {
      ...nextState,
      currentDirection: detected,
      currentRound: roundNum,
      stage: 'RUNNING',
      lastError: undefined,
    };

    if (nextState.fourStepAmountsU[0] > 0) {
      const intent = makeIntent(
        nextState.symbol,
        'OPEN_MAIN',
        detected,
        nextState.fourStepAmountsU[0],
        `无现有持仓，按识别方向 ${detected} 开启第 ${roundNum} 轮第 1 阶主仓`,
        now,
        intents.length + 1
      );
      intents.push(intent);
      nextState = { ...nextState, pendingIntents: intents };
      events.push(`OPEN_MAIN_LEG1:${detected}`);
    }
    return { nextState, intents, events };
  }

  const currentDir: Direction = nextState.currentDirection;

  // 2. 运行态但主仓尚空（例如新一轮刚切换方向后）
  if (!nextState.mainPosition) {
    const firstAmount = nextState.fourStepAmountsU[0];
    if (firstAmount > 0) {
      const intent = makeIntent(
        nextState.symbol,
        'OPEN_MAIN',
        currentDir,
        firstAmount,
        `第 ${nextState.currentRound} 轮开立第 1 阶主仓 (${currentDir})`,
        now,
        1
      );
      intents.push(intent);
      nextState = { ...nextState, pendingIntents: intents };
      events.push(`OPEN_MAIN_LEG1:${currentDir}`);
    }
    return { nextState, intents, events };
  }

  // 3. 更新主仓实时峰谷
  const mainTrack = updateSnapshotPeaks(nextState.mainPosition, markPrice);
  nextState.mainPosition = mainTrack.snap;
  const mainPnlPct = mainTrack.pnlPct;
  const mainLossPct = mainPnlPct < 0 ? Math.abs(mainPnlPct) : 0;

  // 4. 若当前尚无对冲单
  if (!nextState.hedgePosition) {
    // 4A. 主仓自身盈利达标 + 回调触发盈利出局（禁止接管平掉从未对冲/未换仓的既有正常盈利主仓）
    const canRun4A =
      !nextState.mainPosition.adoptedFromExisting ||
      nextState.completedRounds > 0 ||
      Boolean(nextState.mainPosition.hedgeTriggeredAtLossPct);
    if (
      canRun4A &&
      mainTrack.snap.peakProfitPct >= activeStep.hedgeTpPct &&
      mainTrack.snap.peakProfitPct - mainPnlPct >= activeStep.profitPullbackPct
    ) {
      const closeMain = makeIntent(
        nextState.symbol,
        'CLOSE_MAIN',
        currentDir,
        nextState.mainPosition.totalAmountU,
        `主仓盈利达标(${mainTrack.snap.peakProfitPct.toFixed(2)}%)回调${activeStep.profitPullbackPct}%止盈出局`,
        now,
        1
      );
      intents.push(closeMain);
      nextState = {
        ...nextState,
        completedRounds: nextState.completedRounds + 1,
        stage:
          nextState.completedRounds + 1 >= nextState.maxRounds ? 'ALL_DONE' : 'ROUND_DONE',
        pendingIntents: intents,
      };
      events.push('MAIN_TP_PULLBACK_EXIT');
      return { nextState, intents, events };
    }

    // 4B. 主仓浮亏触及当前档位对冲触发红线 -> 按阶梯比例（1/4 起递进）挂反手对冲单
    const legIdx = Math.min(3, Math.max(0, nextState.mainPosition.legs.length - 1));
    const stepTriggerPct = activeStep.triggerLossPct * (legIdx + 1);
    if (mainLossPct >= stepTriggerPct) {
      const hedgeDir = oppositeDirection(currentDir);
      const steppedSlice = nextState.fourStepAmountsU
        .slice(0, legIdx + 1)
        .reduce((sum, amt) => sum + (Number.isFinite(amt) && amt > 0 ? amt : 0), 0);
      const fallbackStepAmount = nextState.mainPosition.totalAmountU * ((legIdx + 1) / 4);
      const hedgeAmountU = round2(steppedSlice > 0 ? steppedSlice : fallbackStepAmount);
      const openHedge = makeIntent(
        nextState.symbol,
        'OPEN_HEDGE',
        hedgeDir,
        hedgeAmountU,
        `主仓浮亏 ${mainLossPct.toFixed(2)}% >= ${stepTriggerPct.toFixed(2)}%，触发阶梯换仓第 ${legIdx + 1}/4 阶对冲 (${hedgeDir} ${hedgeAmountU}U)`,
        now,
        1
      );
      intents.push(openHedge);
      const markedBase = markBaseAsAntiLiqHedge({
        initialQty:
          nextState.mainPosition.initialQty ??
          nextState.mainPosition.legs[0]?.qty ??
          nextState.mainPosition.totalQty,
        currentQty: nextState.mainPosition.totalQty,
        avgEntryPrice: nextState.mainPosition.avgEntryPrice,
        originalPnlU: 0,
        addedBasePnlU: 0,
        positionTag: nextState.mainPosition.positionTag ?? 'NORMAL',
      });
      nextState = {
        ...nextState,
        mainPosition: {
          ...nextState.mainPosition,
          hedgeTriggeredAtLossPct: round4(mainLossPct),
          positionTag: markedBase.positionTag,
        },
        pendingIntents: intents,
      };
      events.push(`TRIGGER_OPEN_HEDGE:${hedgeDir}`);
      return { nextState, intents, events };
    }

    return { nextState, intents: [], events: ['HOLD_MAIN'] };
  }

  // 5. 已持有对冲单：评估对冲盈利回撤换仓 或 假突破止损阶梯加仓
  const hedgeTrack = updateSnapshotPeaks(nextState.hedgePosition, markPrice);
  nextState.hedgePosition = hedgeTrack.snap;
  const hedgePnlPct = hedgeTrack.pnlPct;

  // 5A. 对冲盈利达到止盈目标并出现回调 -> 换仓循环（双向平仓，未达最大轮次则反手开启新主仓）
  if (
    hedgeTrack.snap.peakProfitPct >= activeStep.hedgeTpPct &&
    hedgeTrack.snap.peakProfitPct - hedgePnlPct >= activeStep.profitPullbackPct
  ) {
    const closeMain = makeIntent(
      nextState.symbol,
      'CLOSE_MAIN',
      currentDir,
      nextState.mainPosition.totalAmountU,
      `第 ${nextState.currentRound} 轮对冲盈利达标(${hedgeTrack.snap.peakProfitPct.toFixed(2)}%)回调平主仓换仓`,
      now,
      1
    );
    const closeHedge = makeIntent(
      nextState.symbol,
      'CLOSE_HEDGE',
      nextState.hedgePosition.direction,
      nextState.hedgePosition.totalAmountU,
      `第 ${nextState.currentRound} 轮对冲止盈清仓完成换仓`,
      now,
      2
    );
    intents.push(closeMain, closeHedge);

    const nextCompleted = nextState.completedRounds + 1;
    const nextDir = oppositeDirection(currentDir);
    if (nextCompleted >= nextState.maxRounds) {
      nextState = {
        ...nextState,
        completedRounds: nextCompleted,
        stage: 'ALL_DONE',
        pendingIntents: intents,
      };
      events.push(`ROUND_${nextState.currentRound}_ALL_DONE`);
    } else {
      const reverseOpen = makeIntent(
        nextState.symbol,
        'REVERSE_OPEN_MAIN',
        nextDir,
        nextState.fourStepAmountsU[0],
        `换仓进入第 ${nextCompleted + 1} 轮，切换方向为 ${nextDir}`,
        now,
        3
      );
      intents.push(reverseOpen);
      nextState = {
        ...nextState,
        completedRounds: nextCompleted,
        currentRound: nextCompleted + 1,
        currentDirection: nextDir,
        stage: 'RUNNING',
        pendingIntents: intents,
      };
      events.push(`SWAP_TO_ROUND_${nextCompleted + 1}:${nextDir}`);
    }
    return { nextState, intents, events };
  }

  // 5A-2. 原仓位 + 新增原仓位盈亏 > 对冲亏损（+ 可选缓冲）-> 解套清退对冲与新增原仓位，还原为普通仓位
  const calcQtyPnlU = (dir: Direction, entry: number, qty: number): number => {
    if (!(entry > 0) || !(qty > 0) || !(markPrice > 0)) return 0;
    return dir === 'LONG' ? (markPrice - entry) * qty : (entry - markPrice) * qty;
  };
  const baseLegs = nextState.mainPosition.legs;
  const initialQty =
    nextState.mainPosition.initialQty ??
    (baseLegs[0]?.qty ?? nextState.mainPosition.totalQty);
  const originalLeg = baseLegs[0];
  const originalPnlU = originalLeg
    ? calcQtyPnlU(currentDir, originalLeg.entryPrice, originalLeg.qty)
    : calcQtyPnlU(currentDir, nextState.mainPosition.avgEntryPrice, initialQty);
  const addedBasePnlU = baseLegs
    .slice(1)
    .reduce((sum, leg) => sum + calcQtyPnlU(currentDir, leg.entryPrice, leg.qty), 0);
  const hedgeRawPnlU = calcQtyPnlU(
    nextState.hedgePosition.direction,
    nextState.hedgePosition.avgEntryPrice,
    nextState.hedgePosition.totalQty
  );
  const hedgeLossU = hedgeRawPnlU < 0 ? Math.abs(hedgeRawPnlU) : 0;

  const unwindDecision = evaluateHedgeUnwindAndRestore({
    base: {
      initialQty,
      currentQty: nextState.mainPosition.totalQty,
      avgEntryPrice: nextState.mainPosition.avgEntryPrice,
      originalPnlU,
      addedBasePnlU,
      positionTag: nextState.mainPosition.positionTag ?? 'ANTI_LIQ_HEDGE',
    },
    hedge: {
      active: true,
      hedgeQty: nextState.hedgePosition.totalQty,
      hedgeLossU,
    },
    feeBufferU: input.unwindFeeBufferU,
    qtyStep: input.qtyStep,
  });

  if (unwindDecision.action === 'UNWIND_HEDGE_AND_ADDED_BASE_TO_NORMAL') {
    const closeHedge = makeIntent(
      nextState.symbol,
      'CLOSE_HEDGE',
      nextState.hedgePosition.direction,
      nextState.hedgePosition.totalAmountU,
      `解套还原平对冲: ${unwindDecision.reason}`,
      now,
      1
    );
    intents.push(closeHedge);

    if (unwindDecision.shouldTrimAddedBase && unwindDecision.addedBaseCloseQty > 0) {
      const trimMain: PendingOrderIntent = {
        ...makeIntent(
          nextState.symbol,
          'TRIM_MAIN',
          currentDir,
          round2(unwindDecision.addedBaseCloseQty * markPrice),
          `解套还原清退新增原仓位(${unwindDecision.addedBaseCloseQty}): ${unwindDecision.reason}`,
          now,
          2
        ),
        qty: unwindDecision.addedBaseCloseQty,
      };
      intents.push(trimMain);
    }

    nextState = {
      ...nextState,
      pendingIntents: intents,
    };
    events.push('UNWIND_HEDGE_AND_ADDED_BASE_TO_NORMAL');
    return { nextState, intents, events };
  }

  // 5B. 对冲单自身反向亏损达到档位红线 -> 先平对冲止损，并按 4 阶额度补开下一阶主仓
  const hedgeLossPct = hedgePnlPct < 0 ? Math.abs(hedgePnlPct) : 0;
  if (hedgeLossPct >= activeStep.triggerLossPct) {
    const closeHedge = makeIntent(
      nextState.symbol,
      'CLOSE_HEDGE',
      nextState.hedgePosition.direction,
      nextState.hedgePosition.totalAmountU,
      `对冲单反向浮亏 ${hedgeLossPct.toFixed(2)}% >= ${activeStep.triggerLossPct}%，平对冲防磨损`,
      now,
      1
    );
    intents.push(closeHedge);

    const nextLegIndex = nextState.mainPosition.legs.length;
    if (nextLegIndex < 4 && nextState.fourStepAmountsU[nextLegIndex] > 0) {
      const addMain = makeIntent(
        nextState.symbol,
        'OPEN_MAIN',
        currentDir,
        nextState.fourStepAmountsU[nextLegIndex],
        `第 ${nextLegIndex + 1}/4 阶主仓补入 (${nextState.fourStepAmountsU[nextLegIndex]}U)`,
        now,
        2
      );
      intents.push(addMain);
      events.push(`CLOSE_HEDGE_AND_ADD_MAIN_LEG_${nextLegIndex + 1}`);
    } else {
      events.push('CLOSE_HEDGE_MAX_LEGS_REACHED');
    }

    nextState = {
      ...nextState,
      pendingIntents: intents,
    };
    return { nextState, intents, events };
  }

  return { nextState, intents: [], events: ['HOLD_HEDGE'] };
}

export function reconcileStateWithReports(
  state: HedgeCycleState,
  reports: OrderExecutionReport[],
  now: number = Date.now()
): HedgeCycleState {
  if (!Array.isArray(reports) || reports.length === 0) {
    return state;
  }

  let nextState: HedgeCycleState = {
    ...state,
    pendingIntents: [...state.pendingIntents],
    lastReconciledAt: now,
    updatedAt: now,
  };

  for (const report of reports) {
    const idx = nextState.pendingIntents.findIndex(
      (i) => i.intentId === report.intentId || i.clientOrderId === report.clientOrderId
    );
    const matchedIntent = idx >= 0 ? nextState.pendingIntents[idx] : undefined;
    if (idx >= 0) {
      nextState.pendingIntents.splice(idx, 1);
    }

    if (report.status === 'REJECTED' || report.status === 'FAILED') {
      nextState.stage = 'PAUSED_ON_ERROR';
      nextState.lastError =
        report.error || `Order ${report.clientOrderId} ${report.status}`;
      continue;
    }

    const action = matchedIntent?.action;
    const dir = matchedIntent?.direction ?? (nextState.currentDirection === 'SHORT' ? 'SHORT' : 'LONG');

    if (action === 'OPEN_MAIN') {
      nextState.mainPosition = mergeLegIntoSnapshot(
        nextState.mainPosition,
        dir,
        'MAIN',
        report,
        now
      );
      nextState.currentDirection = dir;
      if (nextState.stage === 'ROUND_DONE' || nextState.stage === 'WAIT_DIRECTION') {
        nextState.stage = 'RUNNING';
      }
    } else if (action === 'REVERSE_OPEN_MAIN') {
      nextState.mainPosition = mergeLegIntoSnapshot(null, dir, 'MAIN', report, now);
      nextState.currentDirection = dir;
      nextState.stage = 'RUNNING';
    } else if (action === 'CLOSE_MAIN') {
      nextState.mainPosition = null;
      if (nextState.completedRounds >= nextState.maxRounds && !nextState.hedgePosition) {
        nextState.stage = 'ALL_DONE';
      }
    } else if (action === 'OPEN_HEDGE') {
      nextState.hedgePosition = mergeLegIntoSnapshot(
        nextState.hedgePosition,
        dir,
        'HEDGE',
        report,
        now
      );
    } else if (action === 'CLOSE_HEDGE') {
      nextState.hedgePosition = null;
      const isUnwindClose = Boolean(matchedIntent?.reason.includes('解套还原'));
      const hasPendingTrim = nextState.pendingIntents.some((i) => i.action === 'TRIM_MAIN');
      if (isUnwindClose && !hasPendingTrim && nextState.mainPosition) {
        nextState.mainPosition = {
          ...nextState.mainPosition,
          positionTag: 'NORMAL',
          adoptedFromExisting: true,
          hedgeTriggeredAtLossPct: undefined,
          peakProfitPct: 0,
          lastStepAt: now,
        };
      }
      if (nextState.completedRounds >= nextState.maxRounds && !nextState.mainPosition) {
        nextState.stage = 'ALL_DONE';
      }
    } else if (action === 'TRIM_MAIN') {
      if (nextState.mainPosition) {
        const initialQty =
          nextState.mainPosition.initialQty ??
          nextState.mainPosition.legs[0]?.qty ??
          nextState.mainPosition.totalQty;
        const reducedQty = Math.max(0, nextState.mainPosition.totalQty - Math.max(0, report.filledQty));
        const targetQty = Math.min(reducedQty, initialQty);
        const keptPrice = nextState.mainPosition.avgEntryPrice;
        const restoredLeg: OpenLeg = {
          legIndex: 1,
          entryPrice: keptPrice,
          amountU: round2(targetQty * keptPrice),
          qty: targetQty,
          openedAt: nextState.mainPosition.legs[0]?.openedAt ?? now,
          orderId: nextState.mainPosition.legs[0]?.orderId,
          clientOrderId: nextState.mainPosition.legs[0]?.clientOrderId,
        };
        nextState.mainPosition = {
          ...nextState.mainPosition,
          legs: targetQty > 0 ? [restoredLeg] : [],
          totalQty: targetQty,
          totalAmountU: round2(targetQty * keptPrice),
          initialQty: targetQty,
          positionTag: 'NORMAL',
          adoptedFromExisting: true,
          hedgeTriggeredAtLossPct: undefined,
          peakProfitPct: 0,
          lastStepAt: now,
        };
      }
    }
  }

  return nextState;
}
