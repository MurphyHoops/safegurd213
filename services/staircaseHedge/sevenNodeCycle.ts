/**
 * 3. 阶梯防爆换仓循环 — 4轮砍对冲 + 4轮原B(25/25/25/25) + 9.6%后闭环分流状态机 (Browser & Node 通用)
 * 做多与做空对称共用，所有盈亏均按无杠杆真实价格变动计算。
 */

import type { VolatilityTierId } from './fourTierVolatility';

export type Side = 'LONG' | 'SHORT';
export type TradeSide = Side;
export type PositionTag = 'NORMAL' | 'ANTI_LIQ_HEDGE';

export type CyclePhase =
  | 'IDLE'
  | 'ACTIVE_LADDER'      // 9.6% 之前的阶梯砍仓/对冲/补B阶段
  | 'FULL_B_9_6_LOOP'    // 9.6% 补齐最后 25% 原B 后，进入闭环分流阶段
  | 'PROMOTED_B_AS_A';   // 反转后原B转为新原A普通仓位

export type StaircaseActionType =
  | 'HOLD'
  | 'CUT_A_AND_OPEN_HEDGE'
  | 'OPEN_B_SUBLEDGER'
  | 'ADD_TO_B_SUBLEDGER'
  | 'UNWIND_HEDGE_AND_RESTORE_NORMAL'
  | 'UNWIND_HEDGE_AT_A_ENTRY_AND_RESTORE'
  | 'FULL_CLEAR_AND_REOPEN_A_ON_HEDGE_PROFIT';

export interface StaircaseLoopConfig {
  stepLossPct: number;                          // 砍仓/对冲步长，默认 2.0 (%)
  bTriggerMultiplier: number;                   // B 触发倍数，默认 1.8 (3.6, 5.6, 7.6, 9.6)
  maxCutHedgeSteps: number;                     // 最多砍原A/开对冲次数，默认 4 (取消第5次)
  bAddRatios: [number, number, number, number]; // 默认 [0.25, 0.25, 0.25, 0.25]
  hedgeProfitTargetPct: number;                 // 对冲仓位盈利值 %，默认 6.0
  hedgeCallbackPct: number;                     // 对冲仓位回调值 %，默认 2.0
  maxLoopCount: number;                         // 9.6% 后顺势清仓再开新原A的最大循环次数，默认 3
}

export interface ReopenGuardianConfig {
  unconditionalReopen: boolean; // 无条件复开（关闭全部限制），默认 false
  trendGateEnabled?: boolean;
  closeTriggerMode?: string;
  peakCallbackStopPct?: number;
  symbolConsecutiveLossLimit?: number;
  longExtremeDays?: number;
  shortExtremeDays?: number;
}

export interface PositionSnapshot {
  legASize: number;         // 当前原A持仓数量（名义/U）
  legAEntryPrice: number;   // 原A开仓价
  legARealizedLoss: number; // 原A累计已实现亏损
  legBSize: number;         // 当前原B持仓数量（名义/U）
  legBFilledCount: number;  // 原B已补仓次数 (0..4)
  legAFullSizeU?: number;   // 原A全仓位（名义/U），用于 0% 平对冲时计算差额 gap
  hedgeSize: number;        // 当前对冲仓位数量（名义/U）
  hedgePnlPct: number;      // 对冲仓位当前收益率 (%)
  hedgePeakPnlPct: number;  // 对冲仓位历史最高收益率 (%)
  currentLossPct: number;   // 相对原A的当前亏损百分比（正数表示亏损，如 8.0, 9.6）
  currentPrice: number;     // 当前最新价
}

export type StrategyAction =
  | { type: 'NONE'; reason: string }
  | { type: 'CUT_A_AND_OPEN_HEDGE'; stepIndex: number; cutRatio: number; hedgeRatio: number }
  | { type: 'ADD_LEG_B'; bStepIndex: number; addRatio: number }
  | { type: 'CLOSE_HEDGE_AT_A_ENTRY'; reason: string }
  | {
      type: 'CLOSE_HEDGE_AT_BREAKEVEN';
      reason: string;
      restoreGapU?: number;
      currentAB?: number;
      legAFullSizeU?: number;
    }
  | { type: 'CLOSE_HEDGE_AND_B_REOPEN_A'; reason: string; nextLoopCount: number }
  | { type: 'CLOSE_HEDGE_PROMOTE_B_TO_A'; reason: string };

export interface CycleState {
  phase: CyclePhase;
  cutHedgeStepCount: number; // 已执行砍原A/开对冲次数 (0..4)
  loopCount: number;         // 9.6% 后顺势清仓重建循环次数
  isPullbackActive: boolean; // 是否处于回调阶段
  hedgeReachedProfitTarget: boolean;
}

export const DEFAULT_STAIRCASE_LOOP_CONFIG: StaircaseLoopConfig = {
  stepLossPct: 2.0,
  bTriggerMultiplier: 1.8,
  maxCutHedgeSteps: 4,
  bAddRatios: [0.25, 0.25, 0.25, 0.25],
  hedgeProfitTargetPct: 6.0,
  hedgeCallbackPct: 2.0,
  maxLoopCount: 3,
};

export function getLegBTriggerLossPct(k: number, cfg: StaircaseLoopConfig = DEFAULT_STAIRCASE_LOOP_CONFIG): number {
  const firstTrigger = cfg.stepLossPct * cfg.bTriggerMultiplier;
  return firstTrigger + (k - 1) * cfg.stepLossPct;
}

export function evaluatePullbackHedgeClose(
  pos: PositionSnapshot,
  side: Side,
  _state?: CycleState
): StrategyAction | null {
  const totalOriginalSize = pos.legASize + pos.legBSize;
  const hedgeSize = pos.hedgeSize;
  if (hedgeSize <= 0) return null;

  if (totalOriginalSize > hedgeSize + 1e-6) {
    const reachedAEntry =
      side === 'LONG'
        ? pos.currentPrice >= pos.legAEntryPrice
        : pos.currentPrice <= pos.legAEntryPrice;
    if (reachedAEntry) {
      return {
        type: 'CLOSE_HEDGE_AT_A_ENTRY',
        reason: `原仓(A+B=${totalOriginalSize}) > 对冲(H=${hedgeSize})，价格回到原A开仓价 ${pos.legAEntryPrice}，平掉对冲`,
      };
    }
    return null;
  }

  if (pos.hedgePnlPct <= 0) {
    const currentAB = round2(totalOriginalSize);
    const fullSizeU =
      pos.legAFullSizeU !== undefined && Number.isFinite(pos.legAFullSizeU) && pos.legAFullSizeU > 0
        ? round2(pos.legAFullSizeU)
        : 0;
    const gap = fullSizeU > 0 ? Math.max(0, round2(fullSizeU - currentAB)) : 0;
    return {
      type: 'CLOSE_HEDGE_AT_BREAKEVEN',
      ...(fullSizeU > 0 ? { restoreGapU: gap, currentAB, legAFullSizeU: fullSizeU } : {}),
      reason:
        gap > 0
          ? `原仓(A+B=${currentAB}) <= 对冲(H=${hedgeSize})，对冲仓位达到保本 0% (${pos.hedgePnlPct.toFixed(2)}%)，平掉对冲并补齐原A差额 ${gap}U（至 ${fullSizeU}U）`
          : `原仓(A+B=${currentAB}) <= 对冲(H=${hedgeSize})，对冲仓位达到保本 0% (${pos.hedgePnlPct.toFixed(2)}%)，平掉对冲${fullSizeU > 0 ? `（A+B≥全仓${fullSizeU}U，不额外补仓）` : ''}`,
    };
  }
  return null;
}

export function decideStaircaseAction(
  pos: PositionSnapshot,
  side: Side,
  state: CycleState,
  cfg: StaircaseLoopConfig = DEFAULT_STAIRCASE_LOOP_CONFIG
): StrategyAction {
  if (state.phase === 'FULL_B_9_6_LOOP') {
    const reachedAEntry =
      side === 'LONG'
        ? pos.currentPrice >= pos.legAEntryPrice
        : pos.currentPrice <= pos.legAEntryPrice;

    if (reachedAEntry) {
      return {
        type: 'CLOSE_HEDGE_PROMOTE_B_TO_A',
        reason: `9.6% 后行情反转回到原A开仓价 ${pos.legAEntryPrice}，平掉对冲并将原B转为新原A普通仓位`,
      };
    }

    if (state.isPullbackActive) {
      const pullbackClose = evaluatePullbackHedgeClose(pos, side, state);
      if (pullbackClose) return pullbackClose;
    }

    const hitTargetProfit = state.hedgeReachedProfitTarget || pos.hedgePnlPct >= cfg.hedgeProfitTargetPct;
    const drawdownFromPeak = Math.max(0, pos.hedgePeakPnlPct - pos.hedgePnlPct);

    if (hitTargetProfit && drawdownFromPeak >= cfg.hedgeCallbackPct && pos.hedgePnlPct > 0) {
      if (state.loopCount >= cfg.maxLoopCount) {
        return {
          type: 'NONE',
          reason: `已达到 9.6% 后顺势重建最大循环次数 ${cfg.maxLoopCount}，停止自动开新原A`,
        };
      }
      return {
        type: 'CLOSE_HEDGE_AND_B_REOPEN_A',
        reason: `9.6% 后顺势达标：对冲盈利峰值 ${pos.hedgePeakPnlPct.toFixed(2)}% (>=${cfg.hedgeProfitTargetPct}%) 且回调 ${drawdownFromPeak.toFixed(2)}% (>=${cfg.hedgeCallbackPct}%)，全平对冲+原B并重开原A`,
        nextLoopCount: state.loopCount + 1,
      };
    }

    return { type: 'NONE', reason: '9.6% 闭环监测中，未同时满足盈利值与回调值' };
  }

  if (state.isPullbackActive) {
    const pullbackClose = evaluatePullbackHedgeClose(pos, side, state);
    if (pullbackClose) return pullbackClose;
  }

  if (pos.legBFilledCount < 4) {
    const nextBIndex = pos.legBFilledCount + 1;
    const bTriggerPct = getLegBTriggerLossPct(nextBIndex, cfg);
    if (pos.currentLossPct >= bTriggerPct) {
      return {
        type: 'ADD_LEG_B',
        bStepIndex: nextBIndex,
        addRatio: cfg.bAddRatios[nextBIndex - 1],
      };
    }
  }

  if (state.cutHedgeStepCount < cfg.maxCutHedgeSteps) {
    const nextCutStep = state.cutHedgeStepCount + 1;
    const cutTriggerPct = nextCutStep * cfg.stepLossPct;
    if (pos.currentLossPct >= cutTriggerPct) {
      return {
        type: 'CUT_A_AND_OPEN_HEDGE',
        stepIndex: nextCutStep,
        cutRatio: 0.25,
        hedgeRatio: 0.25,
      };
    }
  }

  return { type: 'NONE', reason: '未达到下一砍仓或补仓阈值' };
}

export function canAutoReopen(
  config: ReopenGuardianConfig,
  evaluateOriginalSixGates: () => boolean
): boolean {
  if (config.unconditionalReopen) {
    return true;
  }
  return evaluateOriginalSixGates();
}

export interface StaircaseConfig {
  /** 初始主仓金额（U），默认 100U */
  baseAmountU: number;
  /** 9.6% 之前及纯两仓模式下，回调盈利超亏损缓冲比例（默认 0.05 即 5%） */
  profitBufferRatio: number;
  /** 9.6% 补满后 BRANCH A 对冲仓位盈利值 %（小数口径，默认 0.06 即 6%） */
  hedgeProfitTargetRatio?: number;
  /** 9.6% 补满后 / 纯两仓全平所需的对冲收益率自高点回调差值（默认 0.02 即 2%） */
  hedgeDrawdownRatioForFullClear: number;
  /** 自不利极值反弹/回落多少比例即自动判定进入回调（默认 0.002 即 0.2%） */
  pullbackFlipRatio?: number;
  /** 砍原A/开对冲步长（小数口径，默认 0.02 即 2.0%） */
  stepLossRatio?: number;
  /** 原仓位B触发倍数（默认 1.8） */
  legBLossMultiplier?: number;
  /** 最多砍原A/开对冲次数（默认 4，取消第 5 次） */
  maxCutHedgeSteps?: number;
  /** 每次砍仓占基准金额比例（默认 0.25 即 1/4，可由 4 档波动参数或手动固定参数覆写） */
  cutRatio?: number;
  /** 每次开立反向对冲占基准金额比例（默认 0.25 即 1/4） */
  hedgeOpenRatio?: number;
  /** 每次补入原仓位 B 占基准金额比例（默认 0.25 即 1/4） */
  legBAddRatio?: number;
  /** 原仓位 B 4 轮补仓占基准金额比例数组（默认 [0.25, 0.25, 0.25, 0.25]） */
  legBAddRatios?: number[];
  /** 当前命中的 4 档波动标识（仅用于留痕与展示） */
  activeTierId?: VolatilityTierId;
  /** 当前命中的 4 档波动名称（仅用于留痕与展示） */
  activeTierLabel?: string;
  /** 做多触发节点（默认 [-0.02, -0.036, -0.04, -0.056, -0.06, -0.076, -0.08, -0.096]） */
  longNodeThresholds: number[];
  /** 做空触发节点（默认 [0.02, 0.036, 0.04, 0.056, 0.06, 0.076, 0.08, 0.096]） */
  shortNodeThresholds: number[];
  /** 纯两仓模式：关闭原仓位 B，仅保留原仓位 A 与对冲仓（默认 false） */
  disableLegB?: boolean;
  /** 纯两仓第 1 档（A > 对冲）仓位权重加权净收益率缓冲阈值（小数口径，默认 0.01 即 1%，与三仓 5% 隔离） */
  twoLegProfitBufferRatio?: number;
  /** 纯两仓第 3 档（A < 对冲）对冲浮盈回落剩余设定阈值（小数口径，默认 0.005 即 0.5%） */
  twoLegTier3RemainProfitRatio?: number;
  /** 预估双边 taker 手续费率（小数口径，默认 0.001 即双边合计 0.1%） */
  estimatedRoundTripFeeRate?: number;
  /** 实时资金费率（8小时小数口径，如 0.0001；正值表示多头付空头收） */
  estimatedFundingRate?: number;
  /** 原B晋升为普通原A后的保护观察期（ms，默认 60000） */
  promotedCooldownMs?: number;
  /** 当前评估时间戳（ms，缺省时自动取 Date.now()） */
  evalNow?: number;
}

export const DEFAULT_STAIRCASE_CONFIG: StaircaseConfig = {
  baseAmountU: 100,
  profitBufferRatio: 0.05,
  twoLegProfitBufferRatio: 0.01,
  twoLegTier3RemainProfitRatio: 0.005,
  hedgeProfitTargetRatio: 0.06,
  hedgeDrawdownRatioForFullClear: 0.02,
  pullbackFlipRatio: 0.002,
  stepLossRatio: 0.02,
  legBLossMultiplier: 1.8,
  maxCutHedgeSteps: 4,
  legBAddRatios: [0.25, 0.25, 0.25, 0.25],
  estimatedRoundTripFeeRate: 0,
  promotedCooldownMs: 60_000,
  longNodeThresholds: [-0.02, -0.036, -0.04, -0.056, -0.06, -0.076, -0.08, -0.096],
  shortNodeThresholds: [0.02, 0.036, 0.04, 0.056, 0.06, 0.076, 0.08, 0.096],
};

/**
 * 根据「起始步长（%）」与「B 触发倍数」生成对称的 8 节点触发阈值：
 * 4 轮砍/冲 [1s, 2s, 3s, 4s]（取消第 5 次） + 4 轮原 B [s*m, 1s+s*m, 2s+s*m, 3s+s*m]。
 * 默认 2% & 1.8 倍 -> 2.0 / 3.6 / 4.0 / 5.6 / 6.0 / 7.6 / 8.0 / 9.6%。
 */
export function buildNodeThresholdsFromStartPct(
  startPct: number,
  legBLossMultiplier: number = 1.8
): {
  longNodeThresholds: number[];
  shortNodeThresholds: number[];
} {
  const base = Number.isFinite(startPct) && startPct > 0 ? startPct : 2;
  const mult =
    Number.isFinite(legBLossMultiplier) && legBLossMultiplier > 0
      ? legBLossMultiplier
      : 1.8;
  const bOffset = (mult - 1) * base;
  const offsets = [
    0,
    bOffset,
    base,
    base + bOffset,
    base * 2,
    base * 2 + bOffset,
    base * 3,
    base * 3 + bOffset,
  ];
  return {
    longNodeThresholds: offsets.map((d) => -Math.round((base + d) * 10000) / 1000000),
    shortNodeThresholds: offsets.map((d) => Math.round((base + d) * 10000) / 1000000),
  };
}

export interface OriginalLegA {
  /** 原仓位 A 当前持仓金额（U） */
  amountU: number;
  /** 原仓位 A 当前持仓数量 */
  qty: number;
  /** 原仓位 A 开仓均价（砍完归零时仍保留原开仓价供回原价判定） */
  entryPrice: number;
  /** 原仓位 A 累计已实现砍仓亏损（正数表示亏损 U，唯一真实来源） */
  realizedCutLossU: number;
  /** 原仓位 A 未实现盈亏（U，盈利为正，亏损为负） */
  unrealizedPnlU: number;
  /** 原 A 归零时记录的负债镜像金额（U，正数表示负债，严禁与 realizedCutLossU 重复相加） */
  debtAmountU: number;
  /** 当前仓位标签 */
  tag: PositionTag;
}

export interface SubLedgerLegB {
  /** 原仓位 B 独立持仓金额（U，程序内严禁与 A 合并直至触发合并条件） */
  amountU: number;
  /** 原仓位 B 当前持仓数量 */
  qty: number;
  /** 原仓位 B 加权均价 */
  avgEntryPrice: number;
  /** 原仓位 B 未实现盈亏（U） */
  unrealizedPnlU: number;
}

export interface HedgeLeg {
  /** 反向对冲仓位当前持仓金额（U） */
  amountU: number;
  /** 反向对冲仓位当前持仓数量 */
  qty: number;
  /** 反向对冲仓位开仓均价 */
  avgEntryPrice: number;
  /** 对冲仓位当前盈亏（U，盈利为正，亏损为负） */
  pnlU: number;
  /** 对冲仓位历史最高盈利（U，用于 9.6% 后顺势回调判定） */
  peakProfitU: number;
}

export interface StaircaseCycleState {
  side: TradeSide;
  /** 当前已到达的推进步数（0 表示初始开仓，1~8 对应 4 轮砍/冲 + 4 轮原 B） */
  currentNode: number;
  /** 当前闭环阶段 */
  phase?: CyclePhase;
  /** 已执行砍原A/开对冲次数 (0..4) */
  cutHedgeStepCount?: number;
  /** 原仓位 B 已补仓次数 (0..4) */
  legBFilledCount?: number;
  /** 9.6% 后对冲收益率是否曾达到设定盈利值 */
  hedgeReachedProfitTarget?: boolean;
  /** 回调时是否已回到原 A 开仓价 */
  reachedOriginalAEntryPrice: boolean;
  /** 是否处于有利方向回调阶段（用于区分回调解套与继续逆势破位） */
  isPullingBack: boolean;
  /** 本轮记录的最不利价格极值（做多取最低价，做空取最高价，用于自动翻转 isPullingBack） */
  adverseExtremePrice?: number;
  /** 原始 A 的基准开仓价（防止中途加权或归零后丢失） */
  originalAEntryPrice?: number;
  /** 纯两仓模式：2B/2C 回到原 A 开仓价平对冲时累计兑现的历史对冲止损总额（U，正数） */
  priorHedgeLossU?: number;
  /** 9.6% 全平流程中若主仓已清但对冲仓平仓失败，标记待续清剩余孤儿对冲仓 */
  pendingClearHedgeOnly?: boolean;
  /** 0% 保本/回调解套流程中若对冲已平但补齐原A差额失败，标记待续补缺口（U） */
  pendingRestoreLegAU?: number;
  /** 原B晋升为普通原A的时间戳（ms） */
  promotedAt?: number;
  /** 原B晋升保护窗口截止时间戳（ms），期内交由模块1常规止盈止损接管而不重入第1轮阶梯 */
  promotedCooldownUntil?: number;
  legA: OriginalLegA;
  legB: SubLedgerLegB;
  hedge: HedgeLeg;
}

export interface StaircaseOrders {
  /** 砍仓 / 平仓原 A 金额（U） */
  cutLegAU?: number;
  /** 砍仓 / 平仓原 A 数量 */
  cutLegAQty?: number;
  /** 新开或补入原 B 金额（U） */
  addLegBU?: number;
  /** 新开或补入原 B 数量 */
  addLegBQty?: number;
  /** 新开反向对冲金额（U） */
  openHedgeU?: number;
  /** 新开反向对冲数量 */
  openHedgeQty?: number;
  /** 平掉反向对冲金额（U） */
  closeHedgeU?: number;
  /** 回调解套/还原时需补足原 A 的金额（U） */
  restoreLegAU?: number;
  /** 是否需要将原 B 合并/晋升至原 A */
  mergeBIntoA?: boolean;
  /** 是否将原 B 晋升为新主仓 A（如第 4 轮砍完原 A=0 时回调或 9.6% 后反转） */
  promoteBToA?: boolean;
  /** 是否全部清仓 */
  closeAll?: boolean;
  /** 全清后是否新建原仓位 A（U） */
  reopenLegAU?: number;
  /** 新开仓位方向 */
  reopenSide?: TradeSide;
}

export interface StaircaseDecision {
  action: StaircaseActionType;
  nodeTriggered?: number;
  nextState: StaircaseCycleState;
  orders: StaircaseOrders;
  /** 调试与核验用：当前原 A 总亏损额（防双倍负债口径） */
  totalLegALossU: number;
  reason: string;
}

export interface StaircaseTickResult {
  nextState: StaircaseCycleState;
  decisions: StaircaseDecision[];
  actions: StaircaseActionType[];
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function cloneState(state: StaircaseCycleState): StaircaseCycleState {
  return {
    ...state,
    legA: { ...state.legA },
    legB: { ...state.legB },
    hedge: { ...state.hedge },
  };
}

export function getOppositeSide(side: TradeSide): TradeSide {
  return side === 'LONG' ? 'SHORT' : 'LONG';
}

function calcDirectionalPnlU(
  side: TradeSide,
  entryPrice: number,
  qty: number,
  currentPrice: number
): number {
  if (!(entryPrice > 0) || !(qty > 0) || !(currentPrice > 0)) return 0;
  return side === 'LONG'
    ? (currentPrice - entryPrice) * qty
    : (entryPrice - currentPrice) * qty;
}

function addWeightedPosition(
  existingAmountU: number,
  existingQty: number,
  existingAvg: number,
  addAmountU: number,
  execPrice: number
): { amountU: number; qty: number; avgEntryPrice: number; addedQty: number } {
  const safeAddU = Math.max(0, addAmountU);
  const addedQty = execPrice > 0 ? safeAddU / execPrice : 0;
  const baseQty = Math.max(0, existingQty);
  const totalQty = baseQty + addedQty;
  const baseNotional = baseQty > 0 && existingAvg > 0 ? baseQty * existingAvg : 0;
  const avgEntryPrice =
    totalQty > 0 ? (baseNotional + addedQty * execPrice) / totalQty : execPrice;
  return {
    amountU: round2(Math.max(0, existingAmountU) + safeAddU),
    qty: totalQty,
    avgEntryPrice,
    addedQty,
  };
}

/**
 * 防双倍负债口径：realizedCutLossU 与 debtAmountU 只计一次（取极大值兼容只填 debtAmountU 的调用）+ 当前未实现亏损。
 */
export function calcTotalLegALossU(legA: OriginalLegA): number {
  const realizedOnce = Math.max(
    Number.isFinite(legA.realizedCutLossU) ? Math.max(0, legA.realizedCutLossU) : 0,
    Number.isFinite(legA.debtAmountU) ? Math.max(0, legA.debtAmountU) : 0
  );
  const unrealizedLoss =
    Number.isFinite(legA.unrealizedPnlU) && legA.unrealizedPnlU < 0
      ? Math.abs(legA.unrealizedPnlU)
      : 0;
  return realizedOnce + unrealizedLoss;
}

function resolveRoundTripFeeRate(config?: StaircaseConfig): number {
  const rate = config?.estimatedRoundTripFeeRate;
  return rate !== undefined && Number.isFinite(rate) && rate >= 0 ? rate : 0;
}

/**
 * 估算对冲仓位双边 Taker 手续费与单次正向资金费率损耗（保守仅扣成本不提前透支收益）
 */
function calcHedgeFeeAndFundingU(
  mainSide: TradeSide,
  hedge: HedgeLeg,
  currentPrice: number,
  config?: StaircaseConfig
): number {
  const entryNotional =
    hedge.avgEntryPrice > 0 && hedge.qty > 0
      ? hedge.avgEntryPrice * hedge.qty
      : Math.max(0, hedge.amountU || 0);
  if (!(entryNotional > 0)) return 0;

  const notionalNow =
    hedge.qty > 0 && currentPrice > 0 ? hedge.qty * currentPrice : entryNotional;
  const roundTripFeeRate = resolveRoundTripFeeRate(config);
  const feeU = (entryNotional + notionalNow) * (roundTripFeeRate * 0.5);

  let fundingDragU = 0;
  const rawRate = config?.estimatedFundingRate;
  if (rawRate !== undefined && Number.isFinite(rawRate) && rawRate !== 0) {
    const hedgeSide = getOppositeSide(mainSide);
    const signedPayRate = hedgeSide === 'LONG' ? rawRate : -rawRate;
    if (signedPayRate > 0) {
      fundingDragU = notionalNow * signedPayRate;
    }
  }

  return Math.max(0, feeU + fundingDragU);
}

/**
 * 计算对冲仓位（扣除预估手续费/资金费损耗后）当前无杠杆净收益率与历史峰值净收益率的百分点差值（如 6% - 4% = 2% -> 0.02），
 * 与常规止盈、4.3 回调收割、4.4 断臂呼吸解套保持统一算法口径。
 */
function calcHedgePeakPullbackDiff(
  hedge: HedgeLeg,
  currentPrice: number = 0,
  mainSide: TradeSide = 'LONG',
  config?: StaircaseConfig
): {
  currentReturnRatio: number;
  peakReturnRatio: number;
  pullbackDiffRatio: number;
  netPnlU: number;
  feeAndFundingU: number;
} {
  const costBaseU =
    hedge.avgEntryPrice > 0 && hedge.qty > 0
      ? hedge.avgEntryPrice * hedge.qty
      : Math.max(0, hedge.amountU || 0);
  const feeAndFundingU = calcHedgeFeeAndFundingU(mainSide, hedge, currentPrice, config);
  const netPnlU = hedge.pnlU - feeAndFundingU;
  const netPeakProfitU = hedge.peakProfitU > 0 ? Math.max(0, hedge.peakProfitU - feeAndFundingU) : 0;
  const currentReturnRatio = costBaseU > 0 ? netPnlU / costBaseU : 0;
  const peakReturnRatio =
    costBaseU > 0 && netPeakProfitU > 0 ? netPeakProfitU / costBaseU : 0;
  const pullbackDiffRatio = Math.max(0, peakReturnRatio - currentReturnRatio);
  return { currentReturnRatio, peakReturnRatio, pullbackDiffRatio, netPnlU, feeAndFundingU };
}

function syncLivePnlAndExtremes(
  state: StaircaseCycleState,
  currentPrice: number,
  config: StaircaseConfig
): void {
  const oppositeSide = getOppositeSide(state.side);

  if (state.legA.qty > 0 && state.legA.entryPrice > 0) {
    state.legA.unrealizedPnlU = calcDirectionalPnlU(
      state.side,
      state.legA.entryPrice,
      state.legA.qty,
      currentPrice
    );
  } else {
    state.legA.unrealizedPnlU = 0;
  }

  if (state.legB.qty > 0 && state.legB.avgEntryPrice > 0) {
    state.legB.unrealizedPnlU = calcDirectionalPnlU(
      state.side,
      state.legB.avgEntryPrice,
      state.legB.qty,
      currentPrice
    );
  } else {
    state.legB.unrealizedPnlU = 0;
  }

  if (state.hedge.qty > 0 && state.hedge.avgEntryPrice > 0) {
    state.hedge.pnlU = calcDirectionalPnlU(
      oppositeSide,
      state.hedge.avgEntryPrice,
      state.hedge.qty,
      currentPrice
    );
    if (state.hedge.pnlU > state.hedge.peakProfitU) {
      state.hedge.peakProfitU = state.hedge.pnlU;
    }
  }

  const origEntry =
    state.originalAEntryPrice && state.originalAEntryPrice > 0
      ? state.originalAEntryPrice
      : state.legA.entryPrice;
  if (origEntry > 0) {
    state.originalAEntryPrice = origEntry;
    if (state.currentNode >= 1 && currentPrice > 0) {
      const autoReached =
        state.side === 'LONG' ? currentPrice >= origEntry : currentPrice <= origEntry;
      state.reachedOriginalAEntryPrice = state.reachedOriginalAEntryPrice || autoReached;
    }
  }

  if (state.currentNode >= 1 && currentPrice > 0) {
    const flipRatio =
      config.pullbackFlipRatio !== undefined &&
      Number.isFinite(config.pullbackFlipRatio) &&
      config.pullbackFlipRatio >= 0
        ? config.pullbackFlipRatio
        : 0.002;

    if (state.adverseExtremePrice === undefined || !(state.adverseExtremePrice > 0)) {
      state.adverseExtremePrice = currentPrice;
    } else if (state.side === 'LONG') {
      if (currentPrice <= state.adverseExtremePrice) {
        state.adverseExtremePrice = currentPrice;
        state.isPullingBack = false;
      } else if (currentPrice >= state.adverseExtremePrice * (1 + flipRatio)) {
        state.isPullingBack = true;
      }
    } else {
      if (currentPrice >= state.adverseExtremePrice) {
        state.adverseExtremePrice = currentPrice;
        state.isPullingBack = false;
      } else if (currentPrice <= state.adverseExtremePrice * (1 - flipRatio)) {
        state.isPullingBack = true;
      }
    }
  }
}

function isAdverseMove(
  side: TradeSide,
  currentPrice: number,
  entryPrice: number,
  threshold: number
): boolean {
  if (!(entryPrice > 0) || !(currentPrice > 0)) return false;
  const pct = (currentPrice - entryPrice) / entryPrice;
  const EPS = 1e-9;
  return side === 'LONG' ? pct <= threshold + EPS : pct >= threshold - EPS;
}

function deriveProgressCounts(state: StaircaseCycleState): {
  cutCount: number;
  bCount: number;
  phase: CyclePhase;
} {
  const hasCut = Number.isFinite(state.cutHedgeStepCount);
  const hasB = Number.isFinite(state.legBFilledCount);
  let cutCount = hasCut ? Math.max(0, Math.floor(state.cutHedgeStepCount!)) : 0;
  let bCount = hasB ? Math.max(0, Math.floor(state.legBFilledCount!)) : 0;

  if (!hasCut || !hasB) {
    const n = Math.max(0, Math.floor(state.currentNode || 0));
    if (!hasCut) {
      cutCount = Math.min(4, Math.ceil(n / 2));
    }
    if (!hasB) {
      bCount = Math.min(4, Math.floor(n / 2));
    }
  }

  let phase: CyclePhase = state.phase ?? (cutCount + bCount > 0 ? 'ACTIVE_LADDER' : 'IDLE');
  if (bCount >= 4 && cutCount >= 4 && phase !== 'PROMOTED_B_AS_A') {
    phase = 'FULL_B_9_6_LOOP';
  }
  return { cutCount, bCount, phase };
}

function resolveStepThresholds(config: StaircaseConfig): {
  maxCutHedgeSteps: number;
  cutAbsThresholds: number[];
  legBAbsThresholds: number[];
} {
  const maxCutHedgeSteps = Math.max(
    1,
    Math.min(4, Math.floor(config.maxCutHedgeSteps ?? 4) || 4)
  );
  const rawLong =
    Array.isArray(config.longNodeThresholds) && config.longNodeThresholds.length > 0
      ? config.longNodeThresholds
      : DEFAULT_STAIRCASE_CONFIG.longNodeThresholds;

  const hasExplicitStepAndMult =
    Number.isFinite(config.stepLossRatio) &&
    (config.stepLossRatio as number) > 0 &&
    Number.isFinite(config.legBLossMultiplier) &&
    (config.legBLossMultiplier as number) > 0;

  // 若调用方传入了自定义 thresholds（如 测试 10 传入 [-0.04, ...] 或 7 节点旧数组）但未同步改 stepLossRatio，以 thresholds 为准
  const defaultMatchesRaw =
    rawLong.length === DEFAULT_STAIRCASE_CONFIG.longNodeThresholds.length &&
    rawLong.every((v, i) => Math.abs(v - DEFAULT_STAIRCASE_CONFIG.longNodeThresholds[i]) < 1e-9);

  if (hasExplicitStepAndMult && (defaultMatchesRaw || rawLong.length >= 8)) {
    const s = config.stepLossRatio as number;
    const m = config.legBLossMultiplier as number;
    // 确保 config.longNodeThresholds 未被调用方刻意偏离 stepLossRatio
    if (Math.abs(Math.abs(rawLong[0]) - s) < 1e-6) {
      return {
        maxCutHedgeSteps,
        cutAbsThresholds: [1, 2, 3, 4].map((i) => i * s),
        legBAbsThresholds: [0, 1, 2, 3].map((i) => (m + i) * s),
      };
    }
  }

  const cutAbsThresholds = [0, 2, 4, 6].map((idx, k) =>
    rawLong[idx] !== undefined ? Math.abs(rawLong[idx]) : (k + 1) * (Math.abs(rawLong[0] || -0.02))
  );
  const stepBase = cutAbsThresholds[0] || 0.02;
  const legBAbsThresholds = [1, 3, 5, 7].map((idx, k) => {
    if (rawLong[idx] !== undefined) return Math.abs(rawLong[idx]);
    if (k === 3 && rawLong[5] !== undefined) {
      return Math.abs(rawLong[5]) + stepBase;
    }
    return stepBase * (1.8 + k);
  });

  return { maxCutHedgeSteps, cutAbsThresholds, legBAbsThresholds };
}

function executeHedgeUnwindAndRestore(params: {
  next: StaircaseCycleState;
  prev: StaircaseCycleState;
  config: StaircaseConfig;
  currentPrice: number;
  totalLegALossU: number;
  action: 'UNWIND_HEDGE_AND_RESTORE_NORMAL' | 'UNWIND_HEDGE_AT_A_ENTRY_AND_RESTORE';
  nodeTriggered: number;
  reasonTag: string;
}): StaircaseDecision {
  const { next, prev, config, currentPrice, totalLegALossU, action, nodeTriggered, reasonTag } = params;
  const closedHedgeU = next.hedge.amountU;
  next.hedge = { amountU: 0, qty: 0, avgEntryPrice: 0, pnlU: 0, peakProfitU: 0 };
  next.reachedOriginalAEntryPrice = false;
  next.isPullingBack = false;
  next.hedgeReachedProfitTarget = false;
  next.adverseExtremePrice = currentPrice;
  next.currentNode = 0;
  next.cutHedgeStepCount = 0;
  next.legBFilledCount = 0;

  const hasA = next.legA.amountU > 0 && next.legA.qty > 0;
  const hasB = next.legB.amountU > 0 && next.legB.qty > 0;

  const evalNow =
    config.evalNow !== undefined && Number.isFinite(config.evalNow) && config.evalNow > 0
      ? config.evalNow
      : Date.now();
  const cooldownMs =
    config.promotedCooldownMs !== undefined && Number.isFinite(config.promotedCooldownMs) && config.promotedCooldownMs >= 0
      ? config.promotedCooldownMs
      : 60_000;

  const legAFullSizeU = round2(Math.max(0, config.baseAmountU));
  const currentAB = round2((hasA ? next.legA.amountU : 0) + (hasB ? next.legB.amountU : 0));
  const gap = Math.max(0, round2(legAFullSizeU - currentAB));

  // 情况 1：原 A 已归零、仅有原 B（如第 4 轮砍完后 8.0% 或 9.6% 补满后）-> 将原 B 晋升为新原 A 普通仓位，若 gap > 0 则补齐差额
  if (!hasA && hasB) {
    const restoreLegAU = gap;
    const bAvg = next.legB.avgEntryPrice > 0 ? next.legB.avgEntryPrice : currentPrice;
    const restored =
      restoreLegAU > 0
        ? addWeightedPosition(next.legB.amountU, next.legB.qty, bAvg, restoreLegAU, currentPrice)
        : {
            amountU: next.legB.amountU,
            qty: next.legB.qty,
            avgEntryPrice: bAvg,
            addedQty: 0,
          };

    next.legA = {
      ...next.legA,
      amountU: restored.amountU,
      qty: restored.qty,
      entryPrice: restored.avgEntryPrice,
      realizedCutLossU: 0,
      debtAmountU: 0,
      unrealizedPnlU: calcDirectionalPnlU(prev.side, restored.avgEntryPrice, restored.qty, currentPrice),
      tag: 'NORMAL',
    };
    next.originalAEntryPrice = next.legA.entryPrice;
    next.legB = { amountU: 0, qty: 0, avgEntryPrice: 0, unrealizedPnlU: 0 };
    next.phase = 'PROMOTED_B_AS_A';
    next.pendingClearHedgeOnly = false;
    next.pendingRestoreLegAU = 0;
    next.promotedAt = evalNow;
    next.promotedCooldownUntil = evalNow + cooldownMs;

    return {
      action,
      nodeTriggered,
      nextState: next,
      totalLegALossU,
      orders: {
        closeHedgeU: closedHedgeU,
        promoteBToA: true,
        restoreLegAU: restoreLegAU > 0 ? restoreLegAU : undefined,
      },
      reason: `${reasonTag}：平掉${closedHedgeU}U对冲，将原B晋升为普通仓位A${restoreLegAU > 0 ? `并补足差额${restoreLegAU}U至${legAFullSizeU}U` : '（无需额外补仓）'}`,
    };
  }

  // 情况 2：原 A 与原 B 并存 -> 按加权均价合并原 B 至原 A，若 gap = legAFullSizeU - (A+B) > 0 则补齐差额
  if (hasA && hasB) {
    const merged = addWeightedPosition(
      next.legA.amountU,
      next.legA.qty,
      next.legA.entryPrice,
      next.legB.amountU,
      next.legB.avgEntryPrice > 0 ? next.legB.avgEntryPrice : currentPrice
    );
    const restoreLegAU = gap;
    const restored =
      restoreLegAU > 0
        ? addWeightedPosition(merged.amountU, merged.qty, merged.avgEntryPrice, restoreLegAU, currentPrice)
        : merged;

    next.legA = {
      ...next.legA,
      amountU: restored.amountU,
      qty: restored.qty,
      entryPrice: restored.avgEntryPrice,
      realizedCutLossU: 0,
      debtAmountU: 0,
      unrealizedPnlU: calcDirectionalPnlU(prev.side, restored.avgEntryPrice, restored.qty, currentPrice),
      tag: 'NORMAL',
    };
    next.originalAEntryPrice = next.legA.entryPrice;
    next.legB = { amountU: 0, qty: 0, avgEntryPrice: 0, unrealizedPnlU: 0 };
    next.phase = 'IDLE';
    next.pendingRestoreLegAU = 0;

    return {
      action,
      nodeTriggered,
      nextState: next,
      totalLegALossU,
      orders: {
        closeHedgeU: closedHedgeU,
        mergeBIntoA: true,
        restoreLegAU: restoreLegAU > 0 ? restoreLegAU : undefined,
      },
      reason: `${reasonTag}：平掉${closedHedgeU}U对冲，合并原A/原B${restoreLegAU > 0 ? `并补足差额${restoreLegAU}U至${legAFullSizeU}U` : '（无需额外补仓）'}恢复普通仓位`,
    };
  }

  // 情况 3：仅有原 A（未开原 B）-> 若 gap > 0 补足原 A 至 legAFullSizeU 恢复普通仓位
  const restoreLegAU = gap;
  const restored =
    restoreLegAU > 0
      ? addWeightedPosition(next.legA.amountU, next.legA.qty, next.legA.entryPrice, restoreLegAU, currentPrice)
      : {
          amountU: next.legA.amountU,
          qty: next.legA.qty,
          avgEntryPrice: next.legA.entryPrice,
          addedQty: 0,
        };
  next.legA = {
    ...next.legA,
    amountU: restored.amountU,
    qty: restored.qty,
    entryPrice: restored.avgEntryPrice,
    realizedCutLossU: 0,
    debtAmountU: 0,
    tag: 'NORMAL',
  };
  next.originalAEntryPrice = next.legA.entryPrice;
  next.legB = { amountU: 0, qty: 0, avgEntryPrice: 0, unrealizedPnlU: 0 };
  next.phase = 'IDLE';
  next.pendingRestoreLegAU = 0;

  return {
    action,
    nodeTriggered,
    nextState: next,
    totalLegALossU,
    orders: {
      closeHedgeU: closedHedgeU,
      restoreLegAU: restoreLegAU > 0 ? restoreLegAU : undefined,
    },
    reason: `${reasonTag}：平掉${closedHedgeU}U对冲${restoreLegAU > 0 ? `并补足差额${restoreLegAU}U至${legAFullSizeU}U` : '（无需额外补仓）'}还原普通仓位`,
  };
}

export function createInitialSevenNodeState(params: {
  side: TradeSide;
  baseAmountU: number;
  entryPrice: number;
  qty?: number;
}): StaircaseCycleState {
  const amountU = round2(Math.max(0, params.baseAmountU));
  const entryPrice = Math.max(0, params.entryPrice);
  const qty =
    params.qty !== undefined && Number.isFinite(params.qty) && params.qty > 0
      ? params.qty
      : entryPrice > 0
        ? amountU / entryPrice
        : 0;
  return {
    side: params.side,
    currentNode: 0,
    phase: 'IDLE',
    cutHedgeStepCount: 0,
    legBFilledCount: 0,
    hedgeReachedProfitTarget: false,
    reachedOriginalAEntryPrice: false,
    isPullingBack: false,
    adverseExtremePrice: entryPrice,
    originalAEntryPrice: entryPrice,
    priorHedgeLossU: 0,
    pendingClearHedgeOnly: false,
    promotedAt: undefined,
    promotedCooldownUntil: undefined,
    legA: {
      amountU,
      qty,
      entryPrice,
      realizedCutLossU: 0,
      unrealizedPnlU: 0,
      debtAmountU: 0,
      tag: 'NORMAL',
    },
    legB: {
      amountU: 0,
      qty: 0,
      avgEntryPrice: 0,
      unrealizedPnlU: 0,
    },
    hedge: {
      amountU: 0,
      qty: 0,
      avgEntryPrice: 0,
      pnlU: 0,
      peakProfitU: 0,
    },
  };
}

/**
 * 单步评估多空共用的「阶梯防爆换仓循环」当前动作：
 * - 4轮砍原A/开对冲（取消第5次），4轮原B补仓（默认 25/25/25/25 -> 3.6/5.6/7.6/9.6%）
 * - 9.6% 之前回调区分 A+B > H（回原A开仓价平对冲，保留原AB盈利超对冲亏损回调规则）vs A+B <= H（对冲 0% 保本线平对冲）
 * - 9.6% 补满后进入 FULL_B_9_6_LOOP：分支 A（对冲盈利值% + 对冲回调值% -> 清仓对冲+B并重开A），分支 B（回调 0% 平对冲 / 回原A开仓价将B转为新原A）
 */
export function stepStaircaseCycle(
  prev: StaircaseCycleState,
  currentPrice: number,
  config: StaircaseConfig = DEFAULT_STAIRCASE_CONFIG
): StaircaseDecision {
  const next = cloneState(prev);
  const { cutCount, bCount, phase } = deriveProgressCounts(prev);
  next.cutHedgeStepCount = cutCount;
  next.legBFilledCount = bCount;
  next.phase = phase;

  const safeCutRatio =
    config.cutRatio !== undefined && Number.isFinite(config.cutRatio) && config.cutRatio > 0 && config.cutRatio <= 1
      ? config.cutRatio
      : 0.25;
  const safeHedgeRatio =
    config.hedgeOpenRatio !== undefined && Number.isFinite(config.hedgeOpenRatio) && config.hedgeOpenRatio > 0 && config.hedgeOpenRatio <= 1
      ? config.hedgeOpenRatio
      : 0.25;
  const safeLegBRatio =
    config.legBAddRatio !== undefined && Number.isFinite(config.legBAddRatio) && config.legBAddRatio > 0 && config.legBAddRatio <= 1
      ? config.legBAddRatio
      : 0.25;
  const pickRoundRatio = (idx: number, fallback: number) => {
    const arr = config.legBAddRatios;
    if (Array.isArray(arr) && Number.isFinite(arr[idx]) && arr[idx] > 0 && arr[idx] <= 1) {
      return arr[idx];
    }
    return fallback;
  };
  const cutUnitU = round2(config.baseAmountU * safeCutRatio);
  const hedgeUnitU = round2(config.baseAmountU * safeHedgeRatio);

  syncLivePnlAndExtremes(next, currentPrice, config);

  // 纯两仓模式（关闭原仓位 B）：路由至独立两仓状态机
  if (config.disableLegB === true) {
    return stepTwoLegStaircaseCycle(next, prev, currentPrice, config, cutUnitU, hedgeUnitU);
  }

  const combinedABProfitU = next.legA.unrealizedPnlU + next.legB.unrealizedPnlU;
  const hedgeLossU = next.hedge.pnlU < 0 ? Math.abs(next.hedge.pnlU) : 0;
  const totalLegALossU = calcTotalLegALossU(next.legA);
  const origAEntry =
    next.originalAEntryPrice && next.originalAEntryPrice > 0
      ? next.originalAEntryPrice
      : next.legA.entryPrice;

  const totalOriginalU = round2(next.legA.amountU + next.legB.amountU);
  const hedgeU = round2(next.hedge.amountU);
  const evalNow =
    config.evalNow !== undefined && Number.isFinite(config.evalNow) && config.evalNow > 0
      ? config.evalNow
      : Date.now();

  // 0. 9.6% 分步清仓孤儿对冲恢复：若主仓（A+B）已在前次实盘清仓成功、仅剩孤儿对冲仓位，立即续平剩余对冲并衔接重建判断
  if (
    (next.pendingClearHedgeOnly || (phase === 'FULL_B_9_6_LOOP' && totalOriginalU <= 0)) &&
    hedgeU > 0 &&
    next.hedge.qty > 0
  ) {
    const freshState = createInitialSevenNodeState({
      side: prev.side,
      baseAmountU: config.baseAmountU,
      entryPrice: currentPrice,
    });
    return {
      action: 'FULL_CLEAR_AND_REOPEN_A_ON_HEDGE_PROFIT',
      nodeTriggered: 8,
      nextState: freshState,
      totalLegALossU,
      orders: {
        closeAll: true,
        reopenLegAU: config.baseAmountU,
        reopenSide: prev.side,
      },
      reason: `9.6%后主仓已清，继续完成剩余${hedgeU.toFixed(2)}U对冲清仓与原A重建`,
    };
  }

  // 0.2 分步保本平对冲后缺口续补（实盘若平对冲已成交但 RESTORE_A 暂失败，下轮基于 gap = legAFullSizeU - currentAB 续补）
  if (
    next.pendingRestoreLegAU !== undefined &&
    next.pendingRestoreLegAU > 0 &&
    hedgeU <= 0 &&
    next.hedge.qty <= 0
  ) {
    const legAFullSizeU = round2(Math.max(0, config.baseAmountU));
    const currentAB = round2(next.legA.amountU + next.legB.amountU);
    const remainingGap = Math.max(0, round2(legAFullSizeU - currentAB));
    if (remainingGap > 0) {
      return executeHedgeUnwindAndRestore({
        next,
        prev,
        config,
        currentPrice,
        totalLegALossU,
        action: 'UNWIND_HEDGE_AND_RESTORE_NORMAL',
        nodeTriggered: prev.currentNode || 1,
        reasonTag: `对冲已平续补原A差额(currentAB=${currentAB.toFixed(2)}U, gap=${remainingGap.toFixed(2)}U)`,
      });
    }
    next.pendingRestoreLegAU = 0;
  }

  // 0.5 PROMOTED_B_AS_A 晋升保护：反转后原B已转交模块1常规止盈止损，在保护窗口内及对冲未归零前严禁立即重入第1轮阶梯
  if (next.phase === 'PROMOTED_B_AS_A') {
    const stillCooling =
      (next.promotedCooldownUntil !== undefined && evalNow < next.promotedCooldownUntil) ||
      hedgeU > 0 ||
      next.hedge.qty > 0;
    if (stillCooling) {
      return {
        action: 'HOLD',
        nextState: next,
        totalLegALossU,
        orders: {},
        reason: '原B已晋升为普通原A（交由模块1常规止盈止损接管，晋升保护期内暂不触发新一轮阶梯）',
      };
    }
    next.phase = 'IDLE';
    next.promotedAt = undefined;
    next.promotedCooldownUntil = undefined;
    next.adverseExtremePrice = currentPrice;
  }

  const hasBothSides = totalOriginalU > 0 && hedgeU > 0;

  if (hasBothSides) {
    const {
      currentReturnRatio,
      peakReturnRatio,
      pullbackDiffRatio,
      netPnlU: hedgeNetPnlU,
      feeAndFundingU: hedgeFeeAndFundingU,
    } = calcHedgePeakPullbackDiff(next.hedge, currentPrice, prev.side, config);
    const hedgeTargetRatio =
      config.hedgeProfitTargetRatio !== undefined &&
      Number.isFinite(config.hedgeProfitTargetRatio) &&
      config.hedgeProfitTargetRatio >= 0
        ? config.hedgeProfitTargetRatio
        : 0.06;
    const hedgeCallbackRatio =
      config.hedgeDrawdownRatioForFullClear !== undefined &&
      Number.isFinite(config.hedgeDrawdownRatioForFullClear) &&
      config.hedgeDrawdownRatioForFullClear >= 0
        ? config.hedgeDrawdownRatioForFullClear
        : 0.02;

    if (phase === 'FULL_B_9_6_LOOP' && peakReturnRatio >= hedgeTargetRatio) {
      next.hedgeReachedProfitTarget = true;
    }

    // 1. 价格回到原 A 开仓价（通用兜底 + 9.6% 分支 B 反转晋升原 B 为普通原 A）
    if (next.reachedOriginalAEntryPrice) {
      return executeHedgeUnwindAndRestore({
        next,
        prev,
        config,
        currentPrice,
        totalLegALossU,
        action: 'UNWIND_HEDGE_AT_A_ENTRY_AND_RESTORE',
        nodeTriggered: prev.currentNode || 1,
        reasonTag:
          phase === 'FULL_B_9_6_LOOP'
            ? `9.6%后反转回原A开仓价(${origAEntry.toFixed(4)})`
            : `回调至原A开仓价(${origAEntry.toFixed(4)})`,
      });
    }

    // 2. A + B <= H（对冲占优或等量，含 6.0%、8.0% 及 9.6% 补满后）：扣费后对冲净盈亏达到 0% 保本线时平对冲，并校验 gap = legAFullSizeU - currentAB
    const isHedgeDominantOrEqual = totalOriginalU <= hedgeU + 1e-6;
    const hedgeAtBreakeven =
      hedgeNetPnlU <= 0 &&
      (next.isPullingBack || next.hedge.peakProfitU > 0 || prev.hedge.pnlU > 0 || next.hedge.pnlU < 0);

    if (isHedgeDominantOrEqual && hedgeAtBreakeven) {
      const legAFullSizeU = round2(Math.max(0, config.baseAmountU));
      const breakevenGapU = Math.max(0, round2(legAFullSizeU - totalOriginalU));
      return executeHedgeUnwindAndRestore({
        next,
        prev,
        config,
        currentPrice,
        totalLegALossU,
        action: 'UNWIND_HEDGE_AND_RESTORE_NORMAL',
        nodeTriggered: prev.currentNode || 1,
        reasonTag: `原仓(A+B=${totalOriginalU.toFixed(2)}U) <= 对冲(${hedgeU.toFixed(2)}U)，对冲扣费净盈亏归零(${hedgeNetPnlU.toFixed(2)}U, 含费${hedgeFeeAndFundingU.toFixed(3)}U)保本清退${breakevenGapU > 0 ? `，差额gap=${breakevenGapU.toFixed(2)}U` : `，已达全仓位${legAFullSizeU.toFixed(2)}U`}`,
      });
    }

    // 3. 9.6% 补满后分支 A（继续朝原 A 亏损方向延续）：
    //    同时满足 对冲净盈利百分比 >= 对冲仓位盈利值% 且 自峰值回调百分比 >= 对冲仓位回调值% -> 清空对冲+原B并重开原A
    if (phase === 'FULL_B_9_6_LOOP') {
      const targetHit = Boolean(next.hedgeReachedProfitTarget || peakReturnRatio >= hedgeTargetRatio);
      if (targetHit && pullbackDiffRatio >= hedgeCallbackRatio && currentReturnRatio > 0) {
        const freshState = createInitialSevenNodeState({
          side: prev.side,
          baseAmountU: config.baseAmountU,
          entryPrice: currentPrice,
        });
        return {
          action: 'FULL_CLEAR_AND_REOPEN_A_ON_HEDGE_PROFIT',
          nodeTriggered: 8,
          nextState: freshState,
          totalLegALossU,
          orders: {
            closeAll: true,
            reopenLegAU: config.baseAmountU,
            reopenSide: prev.side,
          },
          reason: `9.6%后顺势达标：对冲净收益率峰值${(peakReturnRatio * 100).toFixed(2)}%(≥${(hedgeTargetRatio * 100).toFixed(1)}%)且回调${(pullbackDiffRatio * 100).toFixed(2)}%(≥${(hedgeCallbackRatio * 100).toFixed(1)}%)，全平对冲+原B并重建${config.baseAmountU}U原仓位A`,
        };
      }
    }

    // 4. 9.6% 之前且 A + B > H（原仓占优）：保留原有回调盈利解套逻辑（计入预估平仓/资金费缓冲）
    if (phase !== 'FULL_B_9_6_LOOP' && !isHedgeDominantOrEqual && next.isPullingBack && prev.currentNode >= 1) {
      const requiredProfitU = hedgeLossU * (1 + config.profitBufferRatio) + hedgeFeeAndFundingU;
      if (combinedABProfitU > requiredProfitU) {
        return executeHedgeUnwindAndRestore({
          next,
          prev,
          config,
          currentPrice,
          totalLegALossU,
          action: 'UNWIND_HEDGE_AND_RESTORE_NORMAL',
          nodeTriggered: prev.currentNode,
          reasonTag: `节点${prev.currentNode}回调解套：原仓(A+B=${totalOriginalU.toFixed(2)}U)>对冲(${hedgeU.toFixed(2)}U)且AB盈利${combinedABProfitU.toFixed(2)}U > 对冲亏损${hedgeLossU.toFixed(2)}U(含缓冲及费${hedgeFeeAndFundingU.toFixed(3)}U)`,
        });
      }
    }
  }

  // 5. 若已进入 9.6% 闭环阶段，不再继续触发砍仓/对冲/补 B
  if (phase === 'FULL_B_9_6_LOOP') {
    return {
      action: 'HOLD',
      nextState: next,
      totalLegALossU,
      orders: {},
      reason: '已补齐 4 轮原B进入 9.6% 闭环阶段，等待分支 A 盈利回调清仓或分支 B 反转',
    };
  }

  // 6. 向不利方向推进：最多 4 轮砍 A/开对冲（取消第 5 次）+ 4 轮原 B 补仓（25/25/25/25）
  if (!next.isPullingBack && origAEntry > 0) {
    const { maxCutHedgeSteps, cutAbsThresholds, legBAbsThresholds } = resolveStepThresholds(config);
    const canCut = cutCount < maxCutHedgeSteps;
    const canAddB = bCount < 4;

    if (canCut || canAddB) {
      const nextCutAbs = canCut ? cutAbsThresholds[cutCount] : Number.POSITIVE_INFINITY;
      const nextBAbs = canAddB ? legBAbsThresholds[bCount] : Number.POSITIVE_INFINITY;
      const nextKind = nextCutAbs <= nextBAbs ? 'CUT' : 'ADD_B';
      const targetAbs = nextKind === 'CUT' ? nextCutAbs : nextBAbs;
      const signedThreshold = prev.side === 'LONG' ? -targetAbs : targetAbs;

      if (isAdverseMove(prev.side, currentPrice, origAEntry, signedThreshold)) {
        next.adverseExtremePrice = currentPrice;
        next.originalAEntryPrice = origAEntry;

        if (nextKind === 'CUT') {
          const newCutCount = cutCount + 1;
          const nodeNum = newCutCount + bCount;
          next.cutHedgeStepCount = newCutCount;
          next.legBFilledCount = bCount;
          next.currentNode = nodeNum;
          next.phase = newCutCount >= maxCutHedgeSteps && bCount >= 4 ? 'FULL_B_9_6_LOOP' : 'ACTIVE_LADDER';

          const isLastCutStep = newCutCount >= maxCutHedgeSteps;
          const cutU = isLastCutStep ? next.legA.amountU : Math.min(next.legA.amountU, cutUnitU);
          const cutRatio = next.legA.amountU > 0 ? cutU / next.legA.amountU : 0;
          const cutQty = isLastCutStep ? next.legA.qty : next.legA.qty * cutRatio;
          const cutCloseFeeU = currentPrice * cutQty * (resolveRoundTripFeeRate(config) * 0.5);
          const actualCutLoss =
            Math.max(
              0,
              -calcDirectionalPnlU(prev.side, next.legA.entryPrice, cutQty, currentPrice)
            ) + cutCloseFeeU;
          if (isLastCutStep) {
            next.legA.amountU = 0;
            next.legA.qty = 0;
            next.legA.unrealizedPnlU = 0;
            next.legA.realizedCutLossU += actualCutLoss;
            next.legA.debtAmountU = next.legA.realizedCutLossU;
          } else {
            next.legA.amountU = round2(Math.max(0, next.legA.amountU - cutU));
            next.legA.qty = Math.max(0, next.legA.qty - cutQty);
            next.legA.realizedCutLossU += actualCutLoss;
          }
          next.legA.tag = 'ANTI_LIQ_HEDGE';

          const hedgeAdded = addWeightedPosition(
            next.hedge.amountU,
            next.hedge.qty,
            next.hedge.avgEntryPrice,
            hedgeUnitU,
            currentPrice
          );
          next.hedge.amountU = hedgeAdded.amountU;
          next.hedge.qty = hedgeAdded.qty;
          next.hedge.avgEntryPrice = hedgeAdded.avgEntryPrice;

          return {
            action: 'CUT_A_AND_OPEN_HEDGE',
            nodeTriggered: nodeNum,
            nextState: next,
            totalLegALossU: calcTotalLegALossU(next.legA),
            orders: {
              cutLegAU: cutU > 0 ? cutU : undefined,
              cutLegAQty: cutQty > 0 ? cutQty : undefined,
              openHedgeU: hedgeUnitU,
              openHedgeQty: hedgeAdded.addedQty,
            },
            reason: isLastCutStep
              ? `${config.activeTierLabel ? `[${config.activeTierLabel}] ` : ''}触发节点${nodeNum}(第${newCutCount}/${maxCutHedgeSteps}轮上限)：原A归零并开${hedgeUnitU}U对冲`
              : `${config.activeTierLabel ? `[${config.activeTierLabel}] ` : ''}触发节点${nodeNum}(第${newCutCount}轮砍/冲)：原A砍仓${cutU}U(实亏${actualCutLoss.toFixed(2)}U)并开${hedgeUnitU}U反向对冲`,
          };
        }

        // nextKind === 'ADD_B'
        const newBCount = bCount + 1;
        const nodeNum = cutCount + newBCount;
        const roundRatio = pickRoundRatio(bCount, safeLegBRatio);
        const addBU = round2(config.baseAmountU * roundRatio);
        const addedB = addWeightedPosition(
          next.legB.amountU,
          next.legB.qty,
          next.legB.avgEntryPrice,
          addBU,
          currentPrice
        );
        next.legB = {
          amountU: addedB.amountU,
          qty: addedB.qty,
          avgEntryPrice: addedB.avgEntryPrice,
          unrealizedPnlU: calcDirectionalPnlU(prev.side, addedB.avgEntryPrice, addedB.qty, currentPrice),
        };
        next.cutHedgeStepCount = cutCount;
        next.legBFilledCount = newBCount;
        next.currentNode = nodeNum;
        next.phase = newBCount >= 4 && cutCount >= maxCutHedgeSteps ? 'FULL_B_9_6_LOOP' : 'ACTIVE_LADDER';

        const actionType: StaircaseActionType = bCount === 0 ? 'OPEN_B_SUBLEDGER' : 'ADD_TO_B_SUBLEDGER';
        return {
          action: actionType,
          nodeTriggered: nodeNum,
          nextState: next,
          totalLegALossU,
          orders: {
            addLegBU: addBU,
            addLegBQty: addedB.addedQty,
          },
          reason:
            bCount === 0
              ? `${config.activeTierLabel ? `[${config.activeTierLabel}] ` : ''}触发节点${nodeNum}(原B第1/4轮)：开立${addBU}U独立子账本原B，严禁与原A合并`
              : `${config.activeTierLabel ? `[${config.activeTierLabel}] ` : ''}触发节点${nodeNum}(原B第${newBCount}/4轮)：补入${addBU}U并入原B（加权均价${addedB.avgEntryPrice.toFixed(4)}）`,
        };
      }
    }
  }

  return {
    action: 'HOLD',
    nextState: next,
    totalLegALossU,
    orders: {},
    reason: '当前价格未触发新的砍仓、补仓、解套或全平条件，保持现状',
  };
}

/**
 * 纯两仓阶梯对冲模式（关闭原仓位 B，仅保留原仓位 A + 对冲仓）。
 * 统一以纯价格盈亏 %（无杠杆）计算 4 档触发与收尾闭环：
 * - 第 1 档（A > 对冲）：按仓位权重加权后的净收益率 % >= 缓冲阈值（默认 1%，可调）-> 平对冲、补 A 至原始开仓量、恢复普通仓位
 * - 第 2 档（A = 对冲，以第 2 节点砍原仓+加对冲仓次数判定）：行情向 A 利好且 A 盈亏% >= 0% -> 平对冲、补 A 至原始开仓量、恢复普通仓位
 * - 第 3 档（A < 对冲）：行情向 A 利好，对冲浮盈回落至剩余设定阈值（默认 0.5%，可调），并增加 <=0% 或 [-0.2%, +0.2%] 区间且向 A 利好推进兜底 -> 平对冲、补 A 至原始开仓量、恢复普通仓位
 * - 第 4 档（A = 0，对冲 = 原始 A 量）：对冲盈利% + 对冲回调% 达标 -> 清仓对冲、确认后新开等量 A、恢复普通仓位；未达标反转时保留回原 A 开仓价或对冲浮盈 <= 0% 兜底
 */
function stepTwoLegStaircaseCycle(
  next: StaircaseCycleState,
  prev: StaircaseCycleState,
  currentPrice: number,
  config: StaircaseConfig,
  cutUnitU: number,
  hedgeUnitU: number
): StaircaseDecision {
  const QTY_EPS = 1e-12;
  const hedgeLossU = next.hedge.pnlU < 0 ? Math.abs(next.hedge.pnlU) : 0;
  const totalLegALossU = calcTotalLegALossU(next.legA);
  const priorHedgeLossU = Math.max(0, Number(next.priorHedgeLossU || 0) || 0);
  const combinedDebtU = totalLegALossU + priorHedgeLossU;
  const origAEntry =
    next.originalAEntryPrice && next.originalAEntryPrice > 0
      ? next.originalAEntryPrice
      : next.legA.entryPrice;
  const hasHedge = next.hedge.amountU > 0 && next.hedge.qty > QTY_EPS;
  const hasA = next.legA.amountU > 0 && next.legA.qty > QTY_EPS;

  // 0. 孤儿对冲清仓续尾（如第 4 档清仓中断时续平剩余对冲并衔接重开）
  if (next.pendingClearHedgeOnly && hasHedge) {
    const freshState = createInitialSevenNodeState({
      side: prev.side,
      baseAmountU: config.baseAmountU,
      entryPrice: currentPrice,
    });
    return {
      action: 'FULL_CLEAR_AND_REOPEN_A_ON_HEDGE_PROFIT',
      nodeTriggered: prev.currentNode || 7,
      nextState: freshState,
      totalLegALossU: combinedDebtU,
      orders: {
        closeAll: true,
        reopenLegAU: config.baseAmountU,
        reopenSide: prev.side,
      },
      reason: `纯两仓第4档：继续完成剩余${next.hedge.amountU.toFixed(2)}U对冲清仓并新开等量${config.baseAmountU}U原A`,
    };
  }

  // 0.2 分步平对冲后补 A 缺口续补（确保平对冲确认后补足原 A 至原始开仓量）
  if (
    next.pendingRestoreLegAU !== undefined &&
    next.pendingRestoreLegAU > 0 &&
    !hasHedge
  ) {
    const legAFullSizeU = round2(Math.max(0, config.baseAmountU));
    const currentAU = round2(hasA ? next.legA.amountU : 0);
    const remainingGap = Math.max(0, round2(legAFullSizeU - currentAU));
    if (remainingGap > 0) {
      return executeHedgeUnwindAndRestore({
        next,
        prev,
        config,
        currentPrice,
        totalLegALossU: combinedDebtU,
        action: 'UNWIND_HEDGE_AND_RESTORE_NORMAL',
        nodeTriggered: prev.currentNode || 1,
        reasonTag: `纯两仓对冲已平续补原A差额(currentA=${currentAU.toFixed(2)}U, gap=${remainingGap.toFixed(2)}U)`,
      });
    }
    next.pendingRestoreLegAU = 0;
  }

  const twoLegBufferRatio =
    config.twoLegProfitBufferRatio !== undefined &&
    Number.isFinite(config.twoLegProfitBufferRatio) &&
    config.twoLegProfitBufferRatio >= 0
      ? config.twoLegProfitBufferRatio
      : 0.01;
  const twoLegTier3RemainRatio =
    config.twoLegTier3RemainProfitRatio !== undefined &&
    Number.isFinite(config.twoLegTier3RemainProfitRatio) &&
    config.twoLegTier3RemainProfitRatio >= 0
      ? config.twoLegTier3RemainProfitRatio
      : 0.005;
  const hedgeTargetRatio =
    config.hedgeProfitTargetRatio !== undefined &&
    Number.isFinite(config.hedgeProfitTargetRatio) &&
    config.hedgeProfitTargetRatio >= 0
      ? config.hedgeProfitTargetRatio
      : 0.06;
  const hedgeCallbackRatio =
    config.hedgeDrawdownRatioForFullClear !== undefined &&
    Number.isFinite(config.hedgeDrawdownRatioForFullClear) &&
    config.hedgeDrawdownRatioForFullClear >= 0
      ? config.hedgeDrawdownRatioForFullClear
      : 0.02;

  const isFavorableToA =
    next.isPullingBack ||
    (next.adverseExtremePrice !== undefined &&
      next.adverseExtremePrice > 0 &&
      (next.side === 'LONG'
        ? currentPrice > next.adverseExtremePrice
        : currentPrice < next.adverseExtremePrice)) ||
    prev.hedge.pnlU > next.hedge.pnlU ||
    next.hedge.peakProfitU > next.hedge.pnlU + 1e-9;

  if (hasHedge) {
    const hedgeCostBaseU =
      next.hedge.avgEntryPrice > 0 && next.hedge.qty > 0
        ? next.hedge.avgEntryPrice * next.hedge.qty
        : Math.max(0, next.hedge.amountU || 0);
    const hedgePriceReturnRatio = hedgeCostBaseU > 0 ? next.hedge.pnlU / hedgeCostBaseU : 0;
    const hedgePeakPriceReturnRatio =
      hedgeCostBaseU > 0 && next.hedge.peakProfitU > 0
        ? next.hedge.peakProfitU / hedgeCostBaseU
        : 0;
    const hedgePullbackDiffRatio = Math.max(0, hedgePeakPriceReturnRatio - hedgePriceReturnRatio);

    const effectiveCutCount =
      next.cutHedgeStepCount && next.cutHedgeStepCount > 0
        ? next.cutHedgeStepCount
        : Math.ceil((next.currentNode || 0) / 2);

    const buildRestoreFromTwoLeg = (params: {
      action: 'UNWIND_HEDGE_AND_RESTORE_NORMAL' | 'UNWIND_HEDGE_AT_A_ENTRY_AND_RESTORE';
      reason: string;
      addHedgeLossToLedger: boolean;
      clearCutLoss: boolean;
    }): StaircaseDecision => {
      const closedHedgeU = next.hedge.amountU;
      const realizedHedgeLossU = params.addHedgeLossToLedger ? Math.max(0, hedgeLossU) : 0;
      const nextPriorHedgeLossU = round2(priorHedgeLossU + realizedHedgeLossU);
      const preservedRealizedCutLossU = params.clearCutLoss
        ? 0
        : Math.max(
            Number.isFinite(next.legA.realizedCutLossU) ? Math.max(0, next.legA.realizedCutLossU) : 0,
            Number.isFinite(next.legA.debtAmountU) ? Math.max(0, next.legA.debtAmountU) : 0
          );
      const legAFullSizeU = round2(Math.max(0, config.baseAmountU));
      const currentAU = hasA ? next.legA.amountU : 0;
      const restoreLegAU = Math.max(0, round2(legAFullSizeU - currentAU));
      const restored =
        hasA
          ? restoreLegAU > 0
            ? addWeightedPosition(
                next.legA.amountU,
                next.legA.qty,
                next.legA.entryPrice,
                restoreLegAU,
                currentPrice
              )
            : {
                amountU: next.legA.amountU,
                qty: next.legA.qty,
                avgEntryPrice: next.legA.entryPrice,
                addedQty: 0,
              }
          : addWeightedPosition(0, 0, 0, restoreLegAU > 0 ? restoreLegAU : legAFullSizeU, currentPrice);

      next.hedge = { amountU: 0, qty: 0, avgEntryPrice: 0, pnlU: 0, peakProfitU: 0 };
      next.priorHedgeLossU = nextPriorHedgeLossU;
      next.legA = {
        ...next.legA,
        amountU: restored.amountU,
        qty: restored.qty,
        entryPrice: restored.avgEntryPrice,
        realizedCutLossU: preservedRealizedCutLossU,
        debtAmountU: 0,
        unrealizedPnlU: calcDirectionalPnlU(prev.side, restored.avgEntryPrice, restored.qty, currentPrice),
        tag: 'NORMAL',
      };
      next.originalAEntryPrice = next.legA.entryPrice;
      next.legB = { amountU: 0, qty: 0, avgEntryPrice: 0, unrealizedPnlU: 0 };
      next.currentNode = 0;
      next.cutHedgeStepCount = 0;
      next.legBFilledCount = 0;
      next.phase = 'IDLE';
      next.hedgeReachedProfitTarget = false;
      next.reachedOriginalAEntryPrice = false;
      next.isPullingBack = false;
      next.pendingClearHedgeOnly = false;
      next.pendingRestoreLegAU = 0;
      next.adverseExtremePrice = currentPrice;

      return {
        action: params.action,
        nodeTriggered: prev.currentNode || 1,
        nextState: next,
        totalLegALossU: preservedRealizedCutLossU + nextPriorHedgeLossU,
        orders: {
          closeHedgeU: closedHedgeU,
          restoreLegAU: restoreLegAU > 0 ? restoreLegAU : undefined,
        },
        reason: params.reason,
      };
    };

    // 第 4 档（A = 0，对冲 = 原始 A 量）
    if (!hasA) {
      if (hedgePeakPriceReturnRatio >= hedgeTargetRatio) {
        next.hedgeReachedProfitTarget = true;
      }
      const targetHit = Boolean(
        next.hedgeReachedProfitTarget || hedgePeakPriceReturnRatio >= hedgeTargetRatio
      );
      if (
        targetHit &&
        hedgePullbackDiffRatio >= hedgeCallbackRatio &&
        hedgePriceReturnRatio > 0
      ) {
        const freshState = createInitialSevenNodeState({
          side: prev.side,
          baseAmountU: config.baseAmountU,
          entryPrice: currentPrice,
        });
        return {
          action: 'FULL_CLEAR_AND_REOPEN_A_ON_HEDGE_PROFIT',
          nodeTriggered: prev.currentNode || 7,
          nextState: freshState,
          totalLegALossU: combinedDebtU,
          orders: {
            closeAll: true,
            reopenLegAU: config.baseAmountU,
            reopenSide: prev.side,
          },
          reason: `纯两仓第4档(A=0)：对冲纯价格峰值盈利${(hedgePeakPriceReturnRatio * 100).toFixed(2)}%(≥${(hedgeTargetRatio * 100).toFixed(1)}%)且回调${(hedgePullbackDiffRatio * 100).toFixed(2)}%(≥${(hedgeCallbackRatio * 100).toFixed(1)}%)，清仓对冲并新开等量${config.baseAmountU}U原A`,
        };
      }

      // 尚未达标就行情反转的兜底：回到原 A 开仓价 OR 对冲浮盈回落 <= 0%
      const atOrBetterThanOrigEntry =
        origAEntry > 0 &&
        (next.side === 'LONG' ? currentPrice >= origAEntry : currentPrice <= origAEntry);
      const hedgeBreakevenFallback =
        hedgePriceReturnRatio <= 0 &&
        (isFavorableToA || next.hedge.peakProfitU > 0 || prev.hedge.pnlU > 0 || next.hedge.pnlU < 0);

      if (atOrBetterThanOrigEntry || hedgeBreakevenFallback) {
        return buildRestoreFromTwoLeg({
          action: atOrBetterThanOrigEntry
            ? 'UNWIND_HEDGE_AT_A_ENTRY_AND_RESTORE'
            : 'UNWIND_HEDGE_AND_RESTORE_NORMAL',
          addHedgeLossToLedger: true,
          clearCutLoss: false,
          reason: atOrBetterThanOrigEntry
            ? `纯两仓第4档反转兜底：价格回到原A开仓价(${origAEntry.toFixed(4)})，平对冲${next.hedge.amountU}U并补开等量${config.baseAmountU}U原A恢复普通仓位`
            : `纯两仓第4档反转兜底：对冲纯价格浮盈回落至${(hedgePriceReturnRatio * 100).toFixed(2)}%(≤0%)，平对冲${next.hedge.amountU}U并补开等量${config.baseAmountU}U原A恢复普通仓位`,
        });
      }

      return {
        action: 'HOLD',
        nextState: next,
        totalLegALossU: combinedDebtU,
        orders: {},
        reason: '纯两仓第4档(A=0)：等待对冲盈利%与回调%达标或反转兜底触发',
      };
    }

    // 第 2 档（A = 对冲，严格按第 2 节点砍原仓+加对冲仓次数判定）
    const isTier2 = effectiveCutCount === 2;
    if (isTier2) {
      const legAEntryRef = next.legA.entryPrice > 0 ? next.legA.entryPrice : origAEntry;
      const legAPriceReturnRatio =
        legAEntryRef > 0 && currentPrice > 0
          ? prev.side === 'LONG'
            ? (currentPrice - legAEntryRef) / legAEntryRef
            : (legAEntryRef - currentPrice) / legAEntryRef
          : 0;

      if (legAEntryRef > 0 && legAPriceReturnRatio >= 0) {
        const closedHedgeU = next.hedge.amountU;
        const restoreAmtU = Math.max(0, round2(config.baseAmountU - next.legA.amountU));
        return buildRestoreFromTwoLeg({
          action: 'UNWIND_HEDGE_AT_A_ENTRY_AND_RESTORE',
          addHedgeLossToLedger: true,
          clearCutLoss: false,
          reason: `纯两仓第2档(第2节点A=对冲)：行情向A利好且A纯价格盈亏${(legAPriceReturnRatio * 100).toFixed(2)}%≥0%，平对冲${closedHedgeU}U并补A ${restoreAmtU}U至原始开仓量恢复普通仓位`,
        });
      }
    }

    // 第 1 档（A > 对冲，默认第 1 次砍/冲后）：按仓位权重加权后的净收益率 % >= 缓冲阈值（默认 1%，可调）
    const isTier1 =
      !isTier2 && (effectiveCutCount === 1 || next.legA.amountU > next.hedge.amountU + 1e-6);
    if (isTier1) {
      const legAEntryRef = next.legA.entryPrice > 0 ? next.legA.entryPrice : origAEntry;
      const legAPriceReturnRatio =
        legAEntryRef > 0 && currentPrice > 0
          ? prev.side === 'LONG'
            ? (currentPrice - legAEntryRef) / legAEntryRef
            : (legAEntryRef - currentPrice) / legAEntryRef
          : 0;
      const legACostU =
        next.legA.entryPrice > 0 && next.legA.qty > 0
          ? next.legA.entryPrice * next.legA.qty
          : Math.max(0, next.legA.amountU);
      const baseBenchmarkU =
        config.baseAmountU > 0 ? config.baseAmountU : Math.max(0, legACostU + hedgeCostBaseU);
      const weightA = baseBenchmarkU > 0 ? legACostU / baseBenchmarkU : 0;
      const weightH = baseBenchmarkU > 0 ? hedgeCostBaseU / baseBenchmarkU : 0;
      const weightedNetReturnRatio =
        weightA * legAPriceReturnRatio + weightH * hedgePriceReturnRatio;

      if (
        legAPriceReturnRatio > 0 &&
        weightedNetReturnRatio >= twoLegBufferRatio - 1e-9
      ) {
        const closedHedgeU = next.hedge.amountU;
        const restoreAmtU = Math.max(0, round2(config.baseAmountU - next.legA.amountU));
        return buildRestoreFromTwoLeg({
          action: 'UNWIND_HEDGE_AND_RESTORE_NORMAL',
          addHedgeLossToLedger: false,
          clearCutLoss: true,
          reason: `纯两仓第1档(A>对冲)：权重净收益率${(weightedNetReturnRatio * 100).toFixed(2)}%(A权重${(weightA * 100).toFixed(0)}%×${(legAPriceReturnRatio * 100).toFixed(2)}% + H权重${(weightH * 100).toFixed(0)}%×${(hedgePriceReturnRatio * 100).toFixed(2)}%) ≥ 缓冲阈值${(twoLegBufferRatio * 100).toFixed(2)}%，平对冲${closedHedgeU}U并补A ${restoreAmtU}U恢复普通仓位`,
        });
      }
    }

    // 第 3 档（A < 对冲，且 A > 0，默认第 3 次砍/冲后）：
    // 行情向 A 利好，对冲浮盈回落至剩余设定阈值（默认 0.5%，可调）；
    // 同时增加向下兜底（<= 0% 或处于 [-0.2%, +0.2%] 区间且向 A 利好推进时触发），防止急跌/急涨跳空漏触发
    if (!isTier2 && !isTier1) {
      const hitRemainThreshold =
        isFavorableToA &&
        hedgePriceReturnRatio <= twoLegTier3RemainRatio + 1e-9 &&
        (hedgePeakPriceReturnRatio >= twoLegTier3RemainRatio - 1e-9 || next.hedge.peakProfitU > 0);
      const hitZeroFallback =
        hedgePriceReturnRatio <= 0 &&
        (isFavorableToA || next.hedge.peakProfitU > 0 || prev.hedge.pnlU > 0 || next.hedge.pnlU < 0);
      const hitBandFallback =
        isFavorableToA &&
        hedgePriceReturnRatio >= -0.002 - 1e-9 &&
        hedgePriceReturnRatio <= 0.002 + 1e-9;

      if (hitRemainThreshold || hitZeroFallback || hitBandFallback) {
        const closedHedgeU = next.hedge.amountU;
        const restoreAmtU = Math.max(0, round2(config.baseAmountU - next.legA.amountU));
        const triggerNote = hitZeroFallback
          ? `对冲浮盈${(hedgePriceReturnRatio * 100).toFixed(2)}%≤0%(兜底防漏)`
          : hitBandFallback && !hitRemainThreshold
            ? `对冲浮盈${(hedgePriceReturnRatio * 100).toFixed(2)}%落入[-0.2%,+0.2%]区间且向A利好(兜底防漏)`
            : `对冲浮盈自峰值${(hedgePeakPriceReturnRatio * 100).toFixed(2)}%回落至${(hedgePriceReturnRatio * 100).toFixed(2)}%(≤剩余阈值${(twoLegTier3RemainRatio * 100).toFixed(2)}%)`;
        return buildRestoreFromTwoLeg({
          action: 'UNWIND_HEDGE_AND_RESTORE_NORMAL',
          addHedgeLossToLedger: hedgePriceReturnRatio < 0,
          clearCutLoss: false,
          reason: `纯两仓第3档(A<对冲)：${triggerNote}，平对冲${closedHedgeU}U并补A ${restoreAmtU}U至原始开仓量恢复普通仓位`,
        });
      }
    }
  }

  const thresholds =
    prev.side === 'LONG' ? config.longNodeThresholds : config.shortNodeThresholds;
  const twoLegCutNodes = [1, 3, 5, 7];
  const targetNode = twoLegCutNodes.find((n) => n > prev.currentNode);

  if (targetNode !== undefined && !next.isPullingBack && origAEntry > 0) {
    const threshold = thresholds[targetNode - 1];
    if (isAdverseMove(prev.side, currentPrice, origAEntry, threshold)) {
      const cutStepIdx = twoLegCutNodes.indexOf(targetNode) + 1;
      next.currentNode = targetNode;
      next.cutHedgeStepCount = cutStepIdx;
      next.legBFilledCount = 0;
      next.phase = 'ACTIVE_LADDER';
      next.adverseExtremePrice = currentPrice;
      next.originalAEntryPrice = origAEntry;

      if (targetNode === 7) {
        const cutU = next.legA.amountU;
        const cutQty = next.legA.qty;
        const actualCutLoss = Math.max(
          0,
          -calcDirectionalPnlU(prev.side, next.legA.entryPrice, cutQty, currentPrice)
        );
        next.legA.amountU = 0;
        next.legA.qty = 0;
        next.legA.unrealizedPnlU = 0;
        next.legA.realizedCutLossU += actualCutLoss;
        next.legA.debtAmountU = next.legA.realizedCutLossU;
        next.legA.tag = 'ANTI_LIQ_HEDGE';

        const hedgeAdded = addWeightedPosition(
          next.hedge.amountU,
          next.hedge.qty,
          next.hedge.avgEntryPrice,
          hedgeUnitU,
          currentPrice
        );
        next.hedge.amountU = hedgeAdded.amountU;
        next.hedge.qty = hedgeAdded.qty;
        next.hedge.avgEntryPrice = hedgeAdded.avgEntryPrice;

        return {
          action: 'CUT_A_AND_OPEN_HEDGE',
          nodeTriggered: 7,
          nextState: next,
          totalLegALossU: calcTotalLegALossU(next.legA) + priorHedgeLossU,
          orders: {
            cutLegAU: cutU,
            cutLegAQty: cutQty,
            openHedgeU: hedgeUnitU,
            openHedgeQty: hedgeAdded.addedQty,
          },
          reason: `${config.activeTierLabel ? `[${config.activeTierLabel}] ` : ''}纯两仓触发节点7(第4档A=0)：原A归零(累计砍仓亏${next.legA.realizedCutLossU.toFixed(2)}U)，加开${hedgeUnitU}U反向对冲`,
        };
      }

      const cutU = Math.min(next.legA.amountU, cutUnitU);
      const cutRatio = next.legA.amountU > 0 ? cutU / next.legA.amountU : 0;
      const cutQty = next.legA.qty * cutRatio;
      const actualCutLoss = Math.max(
        0,
        -calcDirectionalPnlU(prev.side, next.legA.entryPrice, cutQty, currentPrice)
      );
      next.legA.amountU = round2(Math.max(0, next.legA.amountU - cutU));
      next.legA.qty = Math.max(0, next.legA.qty - cutQty);
      next.legA.realizedCutLossU += actualCutLoss;
      next.legA.tag = 'ANTI_LIQ_HEDGE';

      const hedgeAdded = addWeightedPosition(
        next.hedge.amountU,
        next.hedge.qty,
        next.hedge.avgEntryPrice,
        hedgeUnitU,
        currentPrice
      );
      next.hedge.amountU = hedgeAdded.amountU;
      next.hedge.qty = hedgeAdded.qty;
      next.hedge.avgEntryPrice = hedgeAdded.avgEntryPrice;

      return {
        action: 'CUT_A_AND_OPEN_HEDGE',
        nodeTriggered: targetNode,
        nextState: next,
        totalLegALossU: calcTotalLegALossU(next.legA) + priorHedgeLossU,
        orders: {
          cutLegAU: cutU,
          cutLegAQty: cutQty,
          openHedgeU: hedgeUnitU,
          openHedgeQty: hedgeAdded.addedQty,
        },
        reason: `${config.activeTierLabel ? `[${config.activeTierLabel}] ` : ''}纯两仓触发节点${targetNode}(第${cutStepIdx}档)：原A砍仓${cutU}U(实亏${actualCutLoss.toFixed(2)}U)并开/加${hedgeUnitU}U反向对冲（已关闭原B）`,
      };
    }
  }

  return {
    action: 'HOLD',
    nextState: next,
    totalLegALossU: combinedDebtU,
    orders: {},
    reason: '纯两仓模式：当前价格未触发砍仓/对冲/回调解套/全平条件，保持现状',
  };
}

/**
 * 急跌/急涨跳节点逐节点补齐推进器（最多连续推进 8 个节点，保证绝不漏节点）。
 */
export function runStaircaseTick(
  prev: StaircaseCycleState,
  currentPrice: number,
  config: StaircaseConfig = DEFAULT_STAIRCASE_CONFIG
): StaircaseTickResult {
  const decisions: StaircaseDecision[] = [];
  let cursor = cloneState(prev);

  for (let i = 0; i < 10; i++) {
    const d = stepStaircaseCycle(cursor, currentPrice, config);
    cursor = d.nextState;
    if (d.action === 'HOLD') {
      if (decisions.length === 0) {
        decisions.push(d);
      }
      break;
    }
    decisions.push(d);
    if (
      d.action === 'UNWIND_HEDGE_AND_RESTORE_NORMAL' ||
      d.action === 'UNWIND_HEDGE_AT_A_ENTRY_AND_RESTORE' ||
      d.action === 'FULL_CLEAR_AND_REOPEN_A_ON_HEDGE_PROFIT'
    ) {
      break;
    }
    if (config.disableLegB === true && cursor.currentNode >= 7) {
      break;
    }
    if (cursor.phase === 'FULL_B_9_6_LOOP' || cursor.currentNode >= 8) {
      break;
    }
  }

  return {
    nextState: cursor,
    decisions,
    actions: decisions.map((d) => d.action),
  };
}
