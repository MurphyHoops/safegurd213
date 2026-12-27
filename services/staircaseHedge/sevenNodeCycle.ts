/**
 * 3. 阶梯防爆换仓循环 — 7 节点独立原 A / 原 B 子账本纯状态机 (Browser & Node 通用)
 * 做多与做空对称共用，所有盈亏均按无杠杆真实价格变动计算。
 */

export type TradeSide = 'LONG' | 'SHORT';
export type PositionTag = 'NORMAL' | 'ANTI_LIQ_HEDGE';

export type StaircaseActionType =
  | 'HOLD'
  | 'CUT_A_AND_OPEN_HEDGE'
  | 'OPEN_B_SUBLEDGER'
  | 'ADD_TO_B_SUBLEDGER'
  | 'UNWIND_HEDGE_AND_RESTORE_NORMAL'
  | 'UNWIND_HEDGE_AT_A_ENTRY_AND_RESTORE'
  | 'FULL_CLEAR_AND_REOPEN_A_ON_HEDGE_PROFIT';

import type { VolatilityTierId } from './fourTierVolatility';

export interface StaircaseConfig {
  /** 初始主仓金额（U），默认 100U */
  baseAmountU: number;
  /** 可调比例缓冲（默认 0.05 即 5%），用于回调盈利超亏损比例及节点 7 续跌超原 A 亏损比例 */
  profitBufferRatio: number;
  /** 节点 7 续跌/纯两仓全平所需的对冲收益率自高点回调差值（默认 0.05 即 5 个百分点：如 10%-8%=2%） */
  hedgeDrawdownRatioForFullClear: number;
  /** 自不利极值反弹/回落多少比例即自动判定进入回调（默认 0.002 即 0.2%） */
  pullbackFlipRatio?: number;
  /** 每次砍仓占基准金额比例（默认 0.25 即 1/4，可由 4 档波动参数动态覆写） */
  cutRatio?: number;
  /** 每次开立反向对冲占基准金额比例（默认 0.25 即 1/4，可由 4 档波动参数动态覆写） */
  hedgeOpenRatio?: number;
  /** 每次补入原仓位 B 占基准金额比例（默认 0.25 即 1/4，节点 6 为 2 倍，可由 4 档波动参数动态覆写） */
  legBAddRatio?: number;
  /** 原仓位 B 各轮补仓占基准金额比例数组（3轮分别对应节点 2/4/6，若未提供则回退 legBAddRatio） */
  legBAddRatios?: number[];
  /** 当前命中的 4 档波动标识（仅用于留痕与展示） */
  activeTierId?: VolatilityTierId;
  /** 当前命中的 4 档波动名称（仅用于留痕与展示） */
  activeTierLabel?: string;
  /** 做多触发节点（相对原 A 开仓价跌幅，默认 [-0.04, -0.07, -0.08, -0.11, -0.12, -0.15, -0.16]） */
  longNodeThresholds: number[];
  /** 做空触发节点（相对原 A 开仓价涨幅，默认 [0.04, 0.07, 0.08, 0.11, 0.12, 0.15, 0.16]） */
  shortNodeThresholds: number[];
  /** 纯两仓模式：关闭原仓位 B，仅保留原仓位 A 与对冲仓（默认 false，不影响三仓 7 节点模式） */
  disableLegB?: boolean;
}

export const DEFAULT_STAIRCASE_CONFIG: StaircaseConfig = {
  baseAmountU: 100,
  profitBufferRatio: 0.05,
  hedgeDrawdownRatioForFullClear: 0.05,
  pullbackFlipRatio: 0.002,
  longNodeThresholds: [-0.04, -0.072, -0.08, -0.112, -0.12, -0.152, -0.16],
  shortNodeThresholds: [0.04, 0.072, 0.08, 0.112, 0.12, 0.152, 0.16],
};

/**
 * 根据「开始补仓/砍仓的起始亏损比例（%）」生成对称的 7 节点触发阈值
 *（默认 4% & 1.8 倍 -> 4 / 7.2 / 8 / 11.2 / 12 / 15.2 / 16%，与 4 档第 3 档严格对齐）。
 */
export function buildNodeThresholdsFromStartPct(
  startPct: number,
  legBLossMultiplier: number = 1.8
): {
  longNodeThresholds: number[];
  shortNodeThresholds: number[];
} {
  const base = Number.isFinite(startPct) && startPct > 0 ? startPct : 4;
  const mult =
    Number.isFinite(legBLossMultiplier) && legBLossMultiplier >= 1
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
  /** 原仓位 A 开仓均价（节点 7 归零时仍保留原开仓价供回原价判定） */
  entryPrice: number;
  /** 原仓位 A 累计已实现砍仓亏损（正数表示亏损 U，唯一真实来源） */
  realizedCutLossU: number;
  /** 原仓位 A 未实现盈亏（U，盈利为正，亏损为负） */
  unrealizedPnlU: number;
  /** 节点 7 归零时记录的负债镜像金额（U，正数表示负债，严禁与 realizedCutLossU 重复相加） */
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
  /** 对冲仓位历史最高盈利（U，用于节点 7 续跌回调判定） */
  peakProfitU: number;
}

export interface StaircaseCycleState {
  side: TradeSide;
  /** 当前已到达的节点编号（0 表示初始开仓，1~7 对应 7 个节点） */
  currentNode: number;
  /** 节点 5 / 节点 7 回调时是否已回到原 A 开仓价 */
  reachedOriginalAEntryPrice: boolean;
  /** 是否处于有利方向回调阶段（用于区分回调解套与继续逆势破位） */
  isPullingBack: boolean;
  /** 本轮记录的最不利价格极值（做多取最低价，做空取最高价，用于自动翻转 isPullingBack） */
  adverseExtremePrice?: number;
  /** 原始 A 的基准开仓价（防止中途加权或归零后丢失） */
  originalAEntryPrice?: number;
  /** 纯两仓模式：2B/2C 回到原 A 开仓价平对冲时累计兑现的历史对冲止损总额（U，正数） */
  priorHedgeLossU?: number;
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
  /** 回调解套/节点5还原时需补足原 A 的金额（U） */
  restoreLegAU?: number;
  /** 是否需要将原 B 合并/晋升至原 A */
  mergeBIntoA?: boolean;
  /** 是否为节点 7 将原 B 晋升为新主仓 A */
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

/**
 * 计算对冲仓位当前无杠杆收益率与历史峰值收益率的百分点差值（如 10% - 8% = 2% -> 0.02），
 * 与常规止盈、4.3 回调收割、4.4 断臂呼吸解套保持统一算法口径。
 */
function calcHedgePeakPullbackDiff(hedge: HedgeLeg): {
  currentReturnRatio: number;
  peakReturnRatio: number;
  pullbackDiffRatio: number;
} {
  const costBaseU =
    hedge.avgEntryPrice > 0 && hedge.qty > 0
      ? hedge.avgEntryPrice * hedge.qty
      : Math.max(0, hedge.amountU || 0);
  const currentReturnRatio = costBaseU > 0 ? hedge.pnlU / costBaseU : 0;
  const peakReturnRatio =
    costBaseU > 0 && hedge.peakProfitU > 0 ? hedge.peakProfitU / costBaseU : 0;
  const pullbackDiffRatio = Math.max(0, peakReturnRatio - currentReturnRatio);
  return { currentReturnRatio, peakReturnRatio, pullbackDiffRatio };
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
  // 做多时 threshold 为负数（如 -0.04），pct <= threshold 代表下跌超过红线
  // 做空时 threshold 为正数（如 +0.04），pct >= threshold 代表上涨超过红线
  return side === 'LONG' ? pct <= threshold : pct >= threshold;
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
    reachedOriginalAEntryPrice: false,
    isPullingBack: false,
    adverseExtremePrice: entryPrice,
    originalAEntryPrice: entryPrice,
    priorHedgeLossU: 0,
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
 * 单步评估多空共用的「7 节点阶梯防爆换仓循环」当前动作。
 */
export function stepStaircaseCycle(
  prev: StaircaseCycleState,
  currentPrice: number,
  config: StaircaseConfig = DEFAULT_STAIRCASE_CONFIG
): StaircaseDecision {
  const next = cloneState(prev);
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
  const legBUnitU = round2(config.baseAmountU * pickRoundRatio(0, safeLegBRatio));
  const legBNode4U = round2(config.baseAmountU * pickRoundRatio(1, safeLegBRatio));
  const legBNode6U =
    Array.isArray(config.legBAddRatios) &&
    Number.isFinite(config.legBAddRatios[2]) &&
    config.legBAddRatios[2] > 0 &&
    config.legBAddRatios[2] <= 1
      ? round2(config.baseAmountU * config.legBAddRatios[2])
      : round2(legBUnitU * 2);

  syncLivePnlAndExtremes(next, currentPrice, config);

  // 纯两仓模式（关闭原仓位 B）：路由至独立两仓状态机，确保现有三仓 7 节点路径 100% 不受影响
  if (config.disableLegB === true) {
    return stepTwoLegStaircaseCycle(next, prev, currentPrice, config, cutUnitU, hedgeUnitU);
  }

  const combinedABProfitU = next.legA.unrealizedPnlU + next.legB.unrealizedPnlU;
  const hedgeLossU = next.hedge.pnlU < 0 ? Math.abs(next.hedge.pnlU) : 0;
  const hedgeProfitU = next.hedge.pnlU > 0 ? next.hedge.pnlU : 0;
  const totalLegALossU = calcTotalLegALossU(next.legA);
  const origAEntry =
    next.originalAEntryPrice && next.originalAEntryPrice > 0
      ? next.originalAEntryPrice
      : next.legA.entryPrice;

  const totalMainU = next.legA.amountU + next.legB.amountU;
  const hasBothSides = totalMainU > 0 && next.hedge.amountU > 0;

  // 1. 节点 5 与节点 7 特殊处理（兼容默认等量 75/75、100/100 及自定义非对称比例）
  if (hasBothSides && (prev.currentNode === 5 || prev.currentNode === 7)) {
    // 1a. 回调至原 A 开仓价：在原 A 开仓价格清掉对冲仓位
    if (next.reachedOriginalAEntryPrice) {
      const closedHedgeU = next.hedge.amountU;
      next.hedge = { amountU: 0, qty: 0, avgEntryPrice: 0, pnlU: 0, peakProfitU: 0 };
      next.reachedOriginalAEntryPrice = false;
      next.isPullingBack = false;
      next.adverseExtremePrice = currentPrice;
      next.currentNode = 0;

      if (prev.currentNode === 5) {
        const merged = addWeightedPosition(
          next.legA.amountU,
          next.legA.qty,
          next.legA.entryPrice,
          next.legB.amountU,
          next.legB.avgEntryPrice > 0 ? next.legB.avgEntryPrice : currentPrice
        );
        const restoreLegAU = Math.max(0, round2(config.baseAmountU - merged.amountU));
        const restored =
          restoreLegAU > 0
            ? addWeightedPosition(
                merged.amountU,
                merged.qty,
                merged.avgEntryPrice,
                restoreLegAU,
                currentPrice
              )
            : merged;
        next.legA = {
          ...next.legA,
          amountU: restored.amountU,
          qty: restored.qty,
          entryPrice: restored.avgEntryPrice,
          realizedCutLossU: 0,
          debtAmountU: 0,
          unrealizedPnlU: 0,
          tag: 'NORMAL',
        };
        next.originalAEntryPrice = next.legA.entryPrice;
        next.legB = { amountU: 0, qty: 0, avgEntryPrice: 0, unrealizedPnlU: 0 };

        return {
          action: 'UNWIND_HEDGE_AT_A_ENTRY_AND_RESTORE',
          nodeTriggered: 5,
          nextState: next,
          totalLegALossU,
          orders: {
            closeHedgeU: closedHedgeU,
            mergeBIntoA: true,
            restoreLegAU: restoreLegAU > 0 ? restoreLegAU : undefined,
          },
          reason: `节点5等量回调至原A开仓价：平掉${closedHedgeU}U对冲，合并原B并补足${restoreLegAU}U至${config.baseAmountU}U恢复普通仓位`,
        };
      }

      // 节点 7 回调：平 100U 对冲，将原 B 晋升为新原 A 并恢复普通仓位
      next.legA = {
        ...next.legA,
        amountU: next.legB.amountU,
        qty: next.legB.qty,
        entryPrice: next.legB.avgEntryPrice,
        realizedCutLossU: 0,
        debtAmountU: 0,
        unrealizedPnlU: next.legB.unrealizedPnlU,
        tag: 'NORMAL',
      };
      next.originalAEntryPrice = next.legA.entryPrice;
      next.legB = { amountU: 0, qty: 0, avgEntryPrice: 0, unrealizedPnlU: 0 };

      return {
        action: 'UNWIND_HEDGE_AT_A_ENTRY_AND_RESTORE',
        nodeTriggered: 7,
        nextState: next,
        totalLegALossU,
        orders: {
          closeHedgeU: closedHedgeU,
          promoteBToA: true,
        },
        reason: `节点7等量回调至原A开仓价：平掉${closedHedgeU}U对冲，将原B晋升为普通仓位A`,
      };
    }

    // 1b. 节点 7 继续向不利方向运行（尚未回到原 A 开仓价）：
    //     对冲盈利 > 原 A 全部累计亏损（防双倍）× (1 + 缓冲)，且收益率自峰值回调差值达阈值 -> 全平并新建原 A
    if (prev.currentNode === 7) {
      const exceedsAllLegALoss =
        hedgeProfitU > totalLegALossU * (1 + config.profitBufferRatio);
      const { peakReturnRatio, pullbackDiffRatio } = calcHedgePeakPullbackDiff(next.hedge);

      if (
        exceedsAllLegALoss &&
        pullbackDiffRatio >= config.hedgeDrawdownRatioForFullClear
      ) {
        const freshState = createInitialSevenNodeState({
          side: prev.side,
          baseAmountU: config.baseAmountU,
          entryPrice: currentPrice,
        });

        return {
          action: 'FULL_CLEAR_AND_REOPEN_A_ON_HEDGE_PROFIT',
          nodeTriggered: 7,
          nextState: freshState,
          totalLegALossU,
          orders: {
            closeAll: true,
            reopenLegAU: config.baseAmountU,
            reopenSide: prev.side,
          },
          reason: `节点7续行：对冲盈利${hedgeProfitU.toFixed(2)}U覆盖原A累计亏损${totalLegALossU.toFixed(2)}U(含缓冲)且收益率自峰值${(peakReturnRatio * 100).toFixed(2)}%回调${(pullbackDiffRatio * 100).toFixed(2)}%(≥${(config.hedgeDrawdownRatioForFullClear * 100).toFixed(1)}%)，全平并重建${config.baseAmountU}U原仓位A`,
        };
      }
    }
  }

  // 2. 节点 1~6 回调解套（不叠加历史已砍仓亏损）：
  //    (原 A 未实现 + 原 B 未实现) > 对冲亏损 × (1 + 可调缓冲比例)
  if (next.isPullingBack && prev.currentNode >= 1 && prev.currentNode <= 6 && prev.currentNode !== 5) {
    const requiredProfitU = hedgeLossU * (1 + config.profitBufferRatio);
    if (next.hedge.amountU > 0 && combinedABProfitU > requiredProfitU) {
      const closedHedgeU = next.hedge.amountU;
      next.hedge = { amountU: 0, qty: 0, avgEntryPrice: 0, pnlU: 0, peakProfitU: 0 };
      next.isPullingBack = false;
      next.reachedOriginalAEntryPrice = false;
      next.adverseExtremePrice = currentPrice;
      next.currentNode = 0;

      if (prev.currentNode === 1 || prev.currentNode === 3) {
        const restoreLegAU = Math.max(0, round2(config.baseAmountU - next.legA.amountU));
        const restored =
          restoreLegAU > 0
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

        return {
          action: 'UNWIND_HEDGE_AND_RESTORE_NORMAL',
          nodeTriggered: prev.currentNode,
          nextState: next,
          totalLegALossU,
          orders: {
            closeHedgeU: closedHedgeU,
            restoreLegAU: restoreLegAU > 0 ? restoreLegAU : undefined,
          },
          reason: `节点${prev.currentNode}回调解套：AB盈利${combinedABProfitU.toFixed(2)}U > 对冲亏损${hedgeLossU.toFixed(2)}U(含缓冲)，平对冲并补足${restoreLegAU}U还原普通仓位`,
        };
      }

      // 节点 2、4、6：平对冲，按加权均价合并原 A 与原 B，恢复普通仓位
      const merged = addWeightedPosition(
        next.legA.amountU,
        next.legA.qty,
        next.legA.entryPrice,
        next.legB.amountU,
        next.legB.avgEntryPrice > 0 ? next.legB.avgEntryPrice : currentPrice
      );
      next.legA = {
        ...next.legA,
        amountU: merged.amountU,
        qty: merged.qty,
        entryPrice: merged.avgEntryPrice,
        realizedCutLossU: 0,
        debtAmountU: 0,
        tag: 'NORMAL',
      };
      next.originalAEntryPrice = next.legA.entryPrice;
      next.legB = { amountU: 0, qty: 0, avgEntryPrice: 0, unrealizedPnlU: 0 };

      return {
        action: 'UNWIND_HEDGE_AND_RESTORE_NORMAL',
        nodeTriggered: prev.currentNode,
        nextState: next,
        totalLegALossU,
        orders: {
          closeHedgeU: closedHedgeU,
          mergeBIntoA: true,
        },
        reason: `节点${prev.currentNode}回调解套：AB盈利${combinedABProfitU.toFixed(2)}U > 对冲亏损${hedgeLossU.toFixed(2)}U(含缓冲)，平对冲并合并原A/原B为普通仓位`,
      };
    }
  }

  // 3. 按 7 个节点顺序判定继续向不利方向推进
  const thresholds =
    prev.side === 'LONG'
      ? config.longNodeThresholds
      : config.shortNodeThresholds;
  const targetNode = prev.currentNode + 1;

  if (targetNode <= 7 && !next.isPullingBack && origAEntry > 0) {
    const threshold = thresholds[targetNode - 1];
    if (isAdverseMove(prev.side, currentPrice, origAEntry, threshold)) {
      next.currentNode = targetNode;
      next.adverseExtremePrice = currentPrice;
      next.originalAEntryPrice = origAEntry;

      switch (targetNode) {
        case 1:
        case 3:
        case 5: {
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
            totalLegALossU: calcTotalLegALossU(next.legA),
            orders: {
              cutLegAU: cutU,
              cutLegAQty: cutQty,
              openHedgeU: hedgeUnitU,
              openHedgeQty: hedgeAdded.addedQty,
            },
            reason: `${config.activeTierLabel ? `[${config.activeTierLabel}] ` : ''}触发节点${targetNode}：原A砍仓${cutU}U(实亏${actualCutLoss.toFixed(2)}U)并开${hedgeUnitU}U反向对冲，原A标为防爆对冲`,
          };
        }

        case 2: {
          const addedB = addWeightedPosition(0, 0, 0, legBUnitU, currentPrice);
          next.legB = {
            amountU: addedB.amountU,
            qty: addedB.qty,
            avgEntryPrice: addedB.avgEntryPrice,
            unrealizedPnlU: 0,
          };
          return {
            action: 'OPEN_B_SUBLEDGER',
            nodeTriggered: 2,
            nextState: next,
            totalLegALossU,
            orders: {
              addLegBU: legBUnitU,
              addLegBQty: addedB.addedQty,
            },
            reason: `${config.activeTierLabel ? `[${config.activeTierLabel}] ` : ''}触发节点2：开立${legBUnitU}U独立子账本原B，严禁与原A合并`,
          };
        }

        case 4: {
          const addedB = addWeightedPosition(
            next.legB.amountU,
            next.legB.qty,
            next.legB.avgEntryPrice,
            legBNode4U,
            currentPrice
          );
          next.legB.amountU = addedB.amountU;
          next.legB.qty = addedB.qty;
          next.legB.avgEntryPrice = addedB.avgEntryPrice;
          return {
            action: 'ADD_TO_B_SUBLEDGER',
            nodeTriggered: 4,
            nextState: next,
            totalLegALossU,
            orders: {
              addLegBU: legBNode4U,
              addLegBQty: addedB.addedQty,
            },
            reason: `${config.activeTierLabel ? `[${config.activeTierLabel}] ` : ''}触发节点4：补入${legBNode4U}U并入原B（保持与原A独立，加权均价${addedB.avgEntryPrice.toFixed(4)}）`,
          };
        }

        case 6: {
          const addedB = addWeightedPosition(
            next.legB.amountU,
            next.legB.qty,
            next.legB.avgEntryPrice,
            legBNode6U,
            currentPrice
          );
          next.legB.amountU = addedB.amountU;
          next.legB.qty = addedB.qty;
          next.legB.avgEntryPrice = addedB.avgEntryPrice;
          return {
            action: 'ADD_TO_B_SUBLEDGER',
            nodeTriggered: 6,
            nextState: next,
            totalLegALossU,
            orders: {
              addLegBU: legBNode6U,
              addLegBQty: addedB.addedQty,
            },
            reason: `${config.activeTierLabel ? `[${config.activeTierLabel}] ` : ''}触发节点6：补入${legBNode6U}U并入原B（保持与原A独立，加权均价${addedB.avgEntryPrice.toFixed(4)}）`,
          };
        }

        case 7: {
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
            totalLegALossU: calcTotalLegALossU(next.legA),
            orders: {
              cutLegAU: cutU,
              cutLegAQty: cutQty,
              openHedgeU: hedgeUnitU,
              openHedgeQty: hedgeAdded.addedQty,
            },
            reason: `${config.activeTierLabel ? `[${config.activeTierLabel}] ` : ''}触发节点7：原A归零并记录负债${next.legA.debtAmountU.toFixed(2)}U（只计一次），同时开${hedgeUnitU}U反向对冲`,
          };
        }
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
 * 规则：
 * 1. 对冲盈利 > (原 A 亏损总和 + 历史累计对冲止损之和) × (1 + profitBufferRatio) 且回撤达 hedgeDrawdownRatioForFullClear -> 全平重建原 A（清零总账）；
 * 2. 原 A 数量 > 对冲数量：原 A 盈利 > |对冲亏损| × (1 + profitBufferRatio) -> 平对冲、补足原 A（不记入历史对冲止损总账）；
 * 3. 原 A 数量 <= 对冲数量：价格回到原 A 初始开仓价 -> 平对冲（亏损记入 priorHedgeLossU 总账）、保留原 A 已实现砍仓亏损并补足原 A；
 * 4. 仅沿用 4 个砍仓/对冲节点 [1, 3, 5, 7]，彻底跳过节点 2/4/6（不开原 B）。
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
  const hedgeProfitU = next.hedge.pnlU > 0 ? next.hedge.pnlU : 0;
  const totalLegALossU = calcTotalLegALossU(next.legA);
  const priorHedgeLossU = Math.max(0, Number(next.priorHedgeLossU || 0) || 0);
  const combinedDebtU = totalLegALossU + priorHedgeLossU;
  const origAEntry =
    next.originalAEntryPrice && next.originalAEntryPrice > 0
      ? next.originalAEntryPrice
      : next.legA.entryPrice;
  const hasHedge = next.hedge.amountU > 0 && next.hedge.qty > 0;

  if (hasHedge) {
    // 分支 1：对冲盈利覆盖 (原 A 亏损总和 + 历史累计对冲止损之和) × (1 + 缓冲) 且收益率自峰值回调差值达标 -> 全平重建
    const targetClearU = combinedDebtU * (1 + config.profitBufferRatio);
    const { peakReturnRatio, pullbackDiffRatio } = calcHedgePeakPullbackDiff(next.hedge);
    if (
      hedgeProfitU > 0 &&
      hedgeProfitU > targetClearU &&
      pullbackDiffRatio >= config.hedgeDrawdownRatioForFullClear
    ) {
      const freshState = createInitialSevenNodeState({
        side: prev.side,
        baseAmountU: config.baseAmountU,
        entryPrice: currentPrice,
      });
      return {
        action: 'FULL_CLEAR_AND_REOPEN_A_ON_HEDGE_PROFIT',
        nodeTriggered: prev.currentNode || 1,
        nextState: freshState,
        totalLegALossU: combinedDebtU,
        orders: {
          closeAll: true,
          reopenLegAU: config.baseAmountU,
          reopenSide: prev.side,
        },
        reason: `纯两仓对冲盈利解套：盈利${hedgeProfitU.toFixed(2)}U > (原A亏${totalLegALossU.toFixed(2)}U+历史对冲亏${priorHedgeLossU.toFixed(2)}U)×(1+${(config.profitBufferRatio * 100).toFixed(1)}%)且收益率自峰值${(peakReturnRatio * 100).toFixed(2)}%回调${(pullbackDiffRatio * 100).toFixed(2)}%(≥${(config.hedgeDrawdownRatioForFullClear * 100).toFixed(1)}%)，全平并重建${config.baseAmountU}U原A`,
      };
    }

    const legAQty = Math.max(0, next.legA.qty);
    const hedgeQty = Math.max(0, next.hedge.qty);

    // 分支 2A：原仓数量 > 对冲数量 -> 原仓盈利 > |对冲亏损| × (1 + 缓冲) 时平对冲并补足原 A（不记入总账）
    if (legAQty > hedgeQty + QTY_EPS) {
      const requiredProfitU = hedgeLossU * (1 + config.profitBufferRatio);
      if (next.legA.unrealizedPnlU > 0 && next.legA.unrealizedPnlU > requiredProfitU) {
        const closedHedgeU = next.hedge.amountU;
        const restoreLegAU = Math.max(0, round2(config.baseAmountU - next.legA.amountU));
        const restored =
          restoreLegAU > 0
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
              };
        next.hedge = { amountU: 0, qty: 0, avgEntryPrice: 0, pnlU: 0, peakProfitU: 0 };
        next.legA = {
          ...next.legA,
          amountU: restored.amountU,
          qty: restored.qty,
          entryPrice: restored.avgEntryPrice,
          tag: 'NORMAL',
        };
        next.originalAEntryPrice = next.legA.entryPrice;
        next.legB = { amountU: 0, qty: 0, avgEntryPrice: 0, unrealizedPnlU: 0 };
        next.currentNode = 0;
        next.reachedOriginalAEntryPrice = false;
        next.isPullingBack = false;
        next.adverseExtremePrice = currentPrice;

        return {
          action: 'UNWIND_HEDGE_AND_RESTORE_NORMAL',
          nodeTriggered: prev.currentNode || 1,
          nextState: next,
          totalLegALossU: combinedDebtU,
          orders: {
            closeHedgeU: closedHedgeU,
            restoreLegAU: restoreLegAU > 0 ? restoreLegAU : undefined,
          },
          reason: `纯两仓2A解套(原A量>对冲量)：原A盈利${next.legA.unrealizedPnlU.toFixed(2)}U > 对冲亏损${hedgeLossU.toFixed(2)}U×(1+${(config.profitBufferRatio * 100).toFixed(1)}%)，平对冲${closedHedgeU}U并补足原A ${restoreLegAU}U（不记入对冲止损总账）`,
        };
      }
    } else {
      // 分支 2B / 2C：原仓数量 <= 对冲数量 -> 价格回到原 A 初始开仓价时平对冲（亏损记入总账）并补足原 A（保留原 A 砍仓亏损）
      const atOrBetterThanOrigEntry =
        origAEntry > 0 &&
        (next.side === 'LONG' ? currentPrice >= origAEntry : currentPrice <= origAEntry);
      if (atOrBetterThanOrigEntry) {
        const closedHedgeU = next.hedge.amountU;
        const realizedHedgeLossU = Math.max(0, hedgeLossU);
        const nextPriorHedgeLossU = round2(priorHedgeLossU + realizedHedgeLossU);
        const preservedRealizedCutLossU = Math.max(
          Number.isFinite(next.legA.realizedCutLossU) ? Math.max(0, next.legA.realizedCutLossU) : 0,
          Number.isFinite(next.legA.debtAmountU) ? Math.max(0, next.legA.debtAmountU) : 0
        );
        const restoreLegAU = Math.max(0, round2(config.baseAmountU - next.legA.amountU));
        const restored =
          next.legA.amountU > 0 && next.legA.qty > 0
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
            : addWeightedPosition(0, 0, 0, restoreLegAU > 0 ? restoreLegAU : config.baseAmountU, currentPrice);

        next.hedge = { amountU: 0, qty: 0, avgEntryPrice: 0, pnlU: 0, peakProfitU: 0 };
        next.priorHedgeLossU = nextPriorHedgeLossU;
        next.legA = {
          ...next.legA,
          amountU: restored.amountU,
          qty: restored.qty,
          entryPrice: restored.avgEntryPrice,
          realizedCutLossU: preservedRealizedCutLossU,
          debtAmountU: 0,
          unrealizedPnlU: 0,
          tag: 'NORMAL',
        };
        next.originalAEntryPrice = origAEntry;
        next.legB = { amountU: 0, qty: 0, avgEntryPrice: 0, unrealizedPnlU: 0 };
        next.currentNode = 0;
        next.reachedOriginalAEntryPrice = false;
        next.isPullingBack = false;
        next.adverseExtremePrice = currentPrice;

        return {
          action: 'UNWIND_HEDGE_AT_A_ENTRY_AND_RESTORE',
          nodeTriggered: prev.currentNode || 1,
          nextState: next,
          totalLegALossU: preservedRealizedCutLossU + nextPriorHedgeLossU,
          orders: {
            closeHedgeU: closedHedgeU,
            restoreLegAU: restoreLegAU > 0 ? restoreLegAU : undefined,
          },
          reason: `纯两仓2B/2C回原价(${origAEntry.toFixed(4)})：原A量≤对冲量，平对冲${closedHedgeU}U(记入对冲止损+${realizedHedgeLossU.toFixed(2)}U，累计${nextPriorHedgeLossU.toFixed(2)}U)，保留原A砍仓亏${preservedRealizedCutLossU.toFixed(2)}U并补足原A ${restoreLegAU}U`,
        };
      }
    }
  }

  // 继续向不利方向推进：仅执行 4 个砍仓/对冲节点 [1, 3, 5, 7]，跳过原 B 节点 [2, 4, 6]
  const thresholds =
    prev.side === 'LONG' ? config.longNodeThresholds : config.shortNodeThresholds;
  const twoLegCutNodes = [1, 3, 5, 7];
  const targetNode = twoLegCutNodes.find((n) => n > prev.currentNode);

  if (targetNode !== undefined && !next.isPullingBack && origAEntry > 0) {
    const threshold = thresholds[targetNode - 1];
    if (isAdverseMove(prev.side, currentPrice, origAEntry, threshold)) {
      next.currentNode = targetNode;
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
          reason: `${config.activeTierLabel ? `[${config.activeTierLabel}] ` : ''}纯两仓触发节点7：原A归零(累计砍仓亏${next.legA.realizedCutLossU.toFixed(2)}U，历史对冲亏${priorHedgeLossU.toFixed(2)}U)，加开${hedgeUnitU}U反向对冲`,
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
        reason: `${config.activeTierLabel ? `[${config.activeTierLabel}] ` : ''}纯两仓触发节点${targetNode}：原A砍仓${cutU}U(实亏${actualCutLoss.toFixed(2)}U)并开/加${hedgeUnitU}U反向对冲（已关闭原B）`,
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
 * 急跌/急涨跳节点逐节点补齐推进器（最多连续推进 7 个节点，保证绝不漏节点）。
 */
export function runStaircaseTick(
  prev: StaircaseCycleState,
  currentPrice: number,
  config: StaircaseConfig = DEFAULT_STAIRCASE_CONFIG
): StaircaseTickResult {
  const decisions: StaircaseDecision[] = [];
  let cursor = cloneState(prev);

  for (let i = 0; i < 8; i++) {
    const d = stepStaircaseCycle(cursor, currentPrice, config);
    cursor = d.nextState;
    if (d.action === 'HOLD') {
      if (decisions.length === 0) {
        decisions.push(d);
      }
      break;
    }
    decisions.push(d);
    // 解套还原、等量清对冲、全平重建后立即结束本 tick，等待下次行情
    if (
      d.action === 'UNWIND_HEDGE_AND_RESTORE_NORMAL' ||
      d.action === 'UNWIND_HEDGE_AT_A_ENTRY_AND_RESTORE' ||
      d.action === 'FULL_CLEAR_AND_REOPEN_A_ON_HEDGE_PROFIT'
    ) {
      break;
    }
    // 节点推进类动作继续检查是否同时跨过下一节点
    if (cursor.currentNode >= 7) {
      break;
    }
  }

  return {
    nextState: cursor,
    decisions,
    actions: decisions.map((d) => d.action),
  };
}
