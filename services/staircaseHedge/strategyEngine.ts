/**
 * 3. 阶梯防爆换仓循环 — 纯状态机引擎 (Browser & Node 通用)
 * 严禁在此文件引入任何 Node 原生模块 (fs/path)，确保前端构建安全。
 * 遵循系统铁律：所有盈亏比例均按价格真实变动百分比（不乘杠杆倍数）计算。
 */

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
}

export type OrderIntentAction =
  | 'OPEN_MAIN'
  | 'CLOSE_MAIN'
  | 'OPEN_HEDGE'
  | 'CLOSE_HEDGE'
  | 'REVERSE_OPEN_MAIN';

export interface PendingOrderIntent {
  intentId: string;
  action: OrderIntentAction;
  direction: Direction;
  amountU: number;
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
  mainPosition: RoundPositionSnapshot | null;
  hedgePosition: RoundPositionSnapshot | null;
  pendingIntents: PendingOrderIntent[];
  lastReconciledAt: number;
  lastError?: string;
  updatedAt: number;
}

export interface Kline1hSample {
  high: number;
  low: number;
  close?: number;
  openTime?: number;
}

export interface DetectedPositionsInput {
  longCoins?: string[];
  shortCoins?: string[];
  longAmountU?: number;
  shortAmountU?: number;
}

export interface TickEvaluationInput {
  markPrice: number;
  now: number;
  klines1h?: Kline1hSample[];
  detectedPositions?: DetectedPositionsInput;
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

export function resolveStepByAmplitude(avg1hAmplitudePct: number): StepRule {
  const amp = Number.isFinite(avg1hAmplitudePct) ? Math.max(0, avg1hAmplitudePct) : 0;
  const found = AMPLITUDE_STEP_TABLE.find(
    (rule) => amp >= rule.minAmpPct && (rule.maxAmpPct === null || amp < rule.maxAmpPct)
  );
  return found ?? AMPLITUDE_STEP_TABLE[0];
}

export function createPendingDirectionState(params: {
  symbol: string;
  slotTotalAmountU: number;
  maxRounds?: number;
  enabled?: boolean;
  avg1hAmplitudePct?: number;
  now?: number;
}): HedgeCycleState {
  const now = params.now ?? Date.now();
  const avgAmp = Number.isFinite(params.avg1hAmplitudePct)
    ? Number(params.avg1hAmplitudePct)
    : 0;
  const totalU = Math.max(0, Number(params.slotTotalAmountU) || 0);
  const maxRounds = Math.max(1, Math.floor(params.maxRounds ?? 2));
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
    mainPosition: null,
    hedgePosition: null,
    pendingIntents: [],
    lastReconciledAt: now,
    updatedAt: now,
  };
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
  now?: number;
}): HedgeCycleState {
  const now = params.now ?? Date.now();
  const avgAmp = Number.isFinite(params.avg1hAmplitudePct)
    ? Number(params.avg1hAmplitudePct)
    : 0;
  const totalU = Math.max(0, Number(params.slotTotalAmountU) || 0);
  const fourSteps = calcFourStepAmountFromTotal(totalU);
  const maxRounds = Math.max(1, Math.floor(params.maxRounds ?? 2));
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
  if (Array.isArray(input.klines1h) && input.klines1h.length > 0) {
    avgAmp = calcAvg1hAmplitudePct(input.klines1h);
    activeStep = resolveStepByAmplitude(avgAmp);
  }

  let nextState: HedgeCycleState = {
    ...state,
    avg1hAmplitudePct: avgAmp,
    activeStep,
    updatedAt: now,
  };

  if (!nextState.enabled) {
    return { nextState, intents: [], events: ['STRATEGY_DISABLED'] };
  }

  if (nextState.stage === 'ALL_DONE' || nextState.stage === 'PAUSED_ON_ERROR') {
    return { nextState, intents: [], events: [`STAGE_${nextState.stage}`] };
  }

  // 在途委托尚未对账完成前，不重复产生同批次新指令
  if (nextState.pendingIntents.length > 0) {
    return { nextState, intents: [], events: ['WAITING_RECONCILE'] };
  }

  const intents: PendingOrderIntent[] = [];

  // 1. 待识别方向状态：优先从现有持仓自动识别多空，无需手动选择
  if (nextState.stage === 'WAIT_DIRECTION' || nextState.currentDirection === 'PENDING') {
    const detected = detectDirectionFromPositions(input.detectedPositions);
    if (detected === 'PENDING') {
      return { nextState, intents: [], events: ['DIRECTION_PENDING'] };
    }
    const roundNum = Math.max(1, nextState.completedRounds + 1);
    nextState = {
      ...nextState,
      currentDirection: detected,
      currentRound: roundNum,
      stage: 'RUNNING',
    };
    events.push(`AUTO_DETECTED_DIRECTION:${detected}`);

    if (!nextState.mainPosition && nextState.fourStepAmountsU[0] > 0) {
      const intent = makeIntent(
        nextState.symbol,
        'OPEN_MAIN',
        detected,
        nextState.fourStepAmountsU[0],
        `自动识别方向 ${detected}，开启第 ${roundNum} 轮第 1 阶主仓`,
        now,
        intents.length + 1
      );
      intents.push(intent);
    }
    if (intents.length > 0) {
      nextState = { ...nextState, pendingIntents: intents };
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
    // 4A. 主仓自身盈利达标 + 回调触发盈利出局
    if (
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

    // 4B. 主仓浮亏触及当前档位对冲触发红线 -> 挂反手对冲单
    const legIdx = Math.min(3, Math.max(0, nextState.mainPosition.legs.length - 1));
    const stepTriggerPct = activeStep.triggerLossPct * (legIdx + 1);
    if (mainLossPct >= stepTriggerPct) {
      const hedgeDir = oppositeDirection(currentDir);
      const stepAmount =
        nextState.fourStepAmountsU[Math.min(3, nextState.mainPosition.legs.length)] ||
        nextState.fourStepAmountsU[legIdx];
      const hedgeAmountU = round2(Math.max(stepAmount, nextState.mainPosition.totalAmountU));
      const openHedge = makeIntent(
        nextState.symbol,
        'OPEN_HEDGE',
        hedgeDir,
        hedgeAmountU,
        `主仓浮亏 ${mainLossPct.toFixed(2)}% >= ${stepTriggerPct.toFixed(2)}%，触发阶梯防爆对冲 (${hedgeDir})`,
        now,
        1
      );
      intents.push(openHedge);
      nextState = {
        ...nextState,
        mainPosition: {
          ...nextState.mainPosition,
          hedgeTriggeredAtLossPct: round4(mainLossPct),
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
      if (nextState.completedRounds >= nextState.maxRounds && !nextState.mainPosition) {
        nextState.stage = 'ALL_DONE';
      }
    }
  }

  return nextState;
}
