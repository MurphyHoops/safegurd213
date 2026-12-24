export type PositionTag = 'NORMAL' | 'ANTI_LIQ_HEDGE';

export interface BaseLegState {
  /** 初始开仓数量（基准数量，后续解套清退后必须回到该数量） */
  initialQty: number;
  /** 当前持仓总数量（初始开仓数量 + 已补仓新增数量 - 已清退数量） */
  currentQty: number;
  /** 当前持仓均价 */
  avgEntryPrice: number;
  /** 原仓位当前盈亏（含已实现/未实现，按接入方统一口径传入，U） */
  originalPnlU: number;
  /** 新增原仓位当前盈亏（U） */
  addedBasePnlU: number;
  /** 当前仓位性质标记：普通仓位 / 防爆对冲 */
  positionTag: PositionTag;
}

export interface HedgeLegState {
  /** 对冲仓位是否已启动 */
  active: boolean;
  /** 对冲仓位当前持仓数量 */
  hedgeQty: number;
  /**
   * 对冲仓位当前亏损额（正数表示亏损，例如亏损 0.26U 则传入 0.26；
   * 若对冲仓位处于盈利状态，传入 <= 0）
   */
  hedgeLossU: number;
}

export interface UnwindDecisionInput {
  base: BaseLegState;
  hedge: HedgeLegState;
  /** 可选：手续费/滑点缓冲金额（U，默认 0，严格 > 比较） */
  feeBufferU?: number;
  /** 可选：交易所数量步进（用于向下规整清退新增数量，防止精度粉尘） */
  qtyStep?: number;
  /** 可选：浮点零值容差（默认 1e-9） */
  epsilon?: number;
}

export type UnwindActionType =
  | 'HOLD'
  | 'UNWIND_HEDGE_AND_ADDED_BASE_TO_NORMAL';

export interface UnwindDecisionResult {
  action: UnwindActionType;
  shouldCloseHedge: boolean;
  hedgeCloseQty: number;
  shouldTrimAddedBase: boolean;
  /** 需平掉/清退的新增原仓位数量（>= 0） */
  addedBaseCloseQty: number;
  /** 清退后保留的原仓位目标数量（严格不超过 initialQty） */
  targetBaseQty: number;
  /** 清退后的仓位标签 */
  nextPositionTag: PositionTag;
  /** 原仓位 + 新增原仓位合计盈亏（U） */
  combinedBaseProfitU: number;
  /** 对冲仓位亏损（U） */
  hedgeLossU: number;
  reason: string;
}

function floorToQtyStep(qty: number, step?: number): number {
  if (!(qty > 0) || !Number.isFinite(qty)) return 0;
  if (!step || !Number.isFinite(step) || step <= 0) return qty;
  const scaled = Math.floor((qty + 1e-12) / step);
  return Number((scaled * step).toFixed(12));
}

/**
 * 评估是否满足“原仓位 + 新增原仓位盈亏 > 对冲仓位亏损（+ 可选手续费缓冲）”的清退还原条件。
 * 满足时：平掉对冲仓位 + 平掉新增原仓位数量，保留初始原仓位数量，并将原仓位标记为“普通仓位”。
 */
export function evaluateHedgeUnwindAndRestore(
  input: UnwindDecisionInput
): UnwindDecisionResult {
  const { base, hedge } = input;
  const epsilon =
    input.epsilon !== undefined && Number.isFinite(input.epsilon) && input.epsilon >= 0
      ? input.epsilon
      : 1e-9;
  const feeBufferU =
    input.feeBufferU !== undefined && Number.isFinite(input.feeBufferU)
      ? Math.max(0, input.feeBufferU)
      : 0;

  const safeInitialQty =
    Number.isFinite(base.initialQty) && base.initialQty > 0 ? base.initialQty : 0;
  const safeCurrentQty =
    Number.isFinite(base.currentQty) && base.currentQty > 0 ? base.currentQty : 0;
  const safeHedgeQty =
    Number.isFinite(hedge.hedgeQty) && hedge.hedgeQty > 0 ? hedge.hedgeQty : 0;

  const combinedBaseProfitU =
    (Number.isFinite(base.originalPnlU) ? base.originalPnlU : 0) +
    (Number.isFinite(base.addedBasePnlU) ? base.addedBasePnlU : 0);

  const normalizedHedgeLossU =
    hedge.active && Number.isFinite(hedge.hedgeLossU)
      ? Math.max(0, hedge.hedgeLossU)
      : 0;

  const targetBaseQty = Math.min(safeCurrentQty, safeInitialQty);
  const rawAddedQty = Math.max(0, safeCurrentQty - targetBaseQty);
  const addedQty =
    rawAddedQty > epsilon ? floorToQtyStep(rawAddedQty, input.qtyStep) : 0;

  if (!hedge.active || safeHedgeQty <= 0) {
    return {
      action: 'HOLD',
      shouldCloseHedge: false,
      hedgeCloseQty: 0,
      shouldTrimAddedBase: false,
      addedBaseCloseQty: 0,
      targetBaseQty: safeCurrentQty,
      nextPositionTag: base.positionTag,
      combinedBaseProfitU,
      hedgeLossU: normalizedHedgeLossU,
      reason: '对冲仓位未处于激活状态，保持当前仓位与标记不变',
    };
  }

  // 核心条件：(原仓位盈亏 + 新增原仓位盈亏) > 对冲仓位亏损 + 可选手续费缓冲
  const thresholdU = normalizedHedgeLossU + feeBufferU;
  if (combinedBaseProfitU > thresholdU) {
    const bufferNote = feeBufferU > 0 ? ` + 缓冲 ${feeBufferU.toFixed(4)}U` : '';
    return {
      action: 'UNWIND_HEDGE_AND_ADDED_BASE_TO_NORMAL',
      shouldCloseHedge: true,
      hedgeCloseQty: safeHedgeQty,
      shouldTrimAddedBase: addedQty > epsilon,
      addedBaseCloseQty: addedQty,
      targetBaseQty,
      nextPositionTag: 'NORMAL',
      combinedBaseProfitU,
      hedgeLossU: normalizedHedgeLossU,
      reason: `合计盈利 ${combinedBaseProfitU.toFixed(4)}U > 对冲亏损 ${normalizedHedgeLossU.toFixed(4)}U${bufferNote}：平掉对冲仓位并清退新增原仓位 ${addedQty}，保留初始数量 ${targetBaseQty}，原仓位标记为普通仓位`,
    };
  }

  return {
    action: 'HOLD',
    shouldCloseHedge: false,
    hedgeCloseQty: 0,
    shouldTrimAddedBase: false,
    addedBaseCloseQty: 0,
    targetBaseQty: safeCurrentQty,
    nextPositionTag: base.positionTag,
    combinedBaseProfitU,
    hedgeLossU: normalizedHedgeLossU,
    reason: `条件未达成（合计盈利 ${combinedBaseProfitU.toFixed(4)}U <= 对冲亏损 ${normalizedHedgeLossU.toFixed(4)}U${feeBufferU > 0 ? ` + 缓冲 ${feeBufferU.toFixed(4)}U` : ''}），维持当前对冲与仓位状态`,
  };
}

/**
 * 再次启动防爆对冲时，将原仓位重新标记为“防爆对冲”。
 */
export function markBaseAsAntiLiqHedge(base: BaseLegState): BaseLegState {
  return {
    ...base,
    positionTag: 'ANTI_LIQ_HEDGE',
  };
}

/**
 * 执行清退还原后的状态更新辅助函数。
 */
export function applyUnwindToState(
  base: BaseLegState,
  hedge: HedgeLegState,
  decision: UnwindDecisionResult
): { nextBase: BaseLegState; nextHedge: HedgeLegState } {
  if (decision.action !== 'UNWIND_HEDGE_AND_ADDED_BASE_TO_NORMAL') {
    return { nextBase: base, nextHedge: hedge };
  }

  return {
    nextBase: {
      ...base,
      currentQty: decision.targetBaseQty,
      positionTag: 'NORMAL',
    },
    nextHedge: {
      ...hedge,
      active: false,
      hedgeQty: 0,
      hedgeLossU: 0,
    },
  };
}
