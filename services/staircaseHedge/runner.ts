import {
  calcFourStepAmountFromTotal,
  createPendingDirectionState,
  evaluate1hAmplitude,
  evaluatePriceTick,
  reconcileStateWithReports,
  type DetectedPositionsInput,
  type Direction,
  type HedgeCycleState,
  type Kline1hSample,
  type OrderExecutionReport,
  type OrderIntentAction,
  type PendingOrderIntent,
} from './strategyEngine';
import { JsonStateStore } from './stateStore';

export interface SymbolPrecisionRules {
  qtyStep: number;
  minQty: number;
  minNotionalU?: number;
  priceTick?: number;
}

export interface ExchangeAdapter {
  getMarkPrice(symbol: string): Promise<number>;
  getKlines1h(symbol: string, limit?: number): Promise<Kline1hSample[]>;
  getSymbolPrecision(symbol: string): Promise<SymbolPrecisionRules>;
  getDetectedPositions?(symbol: string): Promise<DetectedPositionsInput>;
  placeOrder(params: {
    symbol: string;
    direction: Direction;
    action: OrderIntentAction;
    qty: number;
    amountU: number;
    reduceOnly: boolean;
    clientOrderId: string;
  }): Promise<OrderExecutionReport>;
}

/**
 * 按交易所步长精度向下规整数量，防止 LOT_SIZE 拒单
 */
export function roundToStep(value: number, step: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (!Number.isFinite(step) || step <= 0) return value;
  const inv = Math.round(1 / step);
  if (inv > 0 && Math.abs(inv * step - 1) < 1e-8) {
    return Math.floor(value * inv + 1e-9) / inv;
  }
  const decimals = Math.max(
    0,
    (step.toString().split('.')[1] || '').replace(/0+$/, '').length
  );
  const floored = Math.floor(value / step + 1e-9) * step;
  return Number(floored.toFixed(decimals));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 串行带指数退避执行下单意图，返回完整对账报告
 */
export async function executeOrdersWithRetry(
  intents: PendingOrderIntent[],
  executor: (intent: PendingOrderIntent) => Promise<OrderExecutionReport>,
  maxRetries: number = 2,
  baseDelayMs: number = 250
): Promise<OrderExecutionReport[]> {
  const reports: OrderExecutionReport[] = [];

  for (const intent of intents) {
    let lastReport: OrderExecutionReport | null = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const res = await executor(intent);
        lastReport = res;
        if (res.status === 'FILLED' || res.status === 'PARTIALLY_FILLED') {
          break;
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        lastReport = {
          intentId: intent.intentId,
          clientOrderId: intent.clientOrderId,
          status: 'FAILED',
          filledQty: 0,
          avgPrice: 0,
          filledAmountU: 0,
          executedAt: Date.now(),
          error: msg,
        };
      }
      if (attempt < maxRetries) {
        await sleep(baseDelayMs * Math.pow(2, attempt));
      }
    }
    if (lastReport) {
      reports.push(lastReport);
    }
  }

  return reports;
}

export interface HedgeStrategyRunnerOptions {
  symbol: string;
  adapter: ExchangeAdapter;
  store?: JsonStateStore;
  pollIntervalMs?: number;
  maxRetries?: number;
  onStateChange?: (state: HedgeCycleState, events: string[]) => void;
  onError?: (err: unknown) => void;
}

/**
 * 3. 阶梯防爆换仓循环 — 执行运行器 (仅限 Node.js 主进程/服务端调用)
 */
export class HedgeStrategyRunner {
  private readonly symbol: string;
  private readonly adapter: ExchangeAdapter;
  private readonly store: JsonStateStore;
  private readonly pollIntervalMs: number;
  private readonly maxRetries: number;
  private readonly onStateChange?: (state: HedgeCycleState, events: string[]) => void;
  private readonly onError?: (err: unknown) => void;

  private timer: ReturnType<typeof setInterval> | null = null;
  private isTickRunning = false;
  private state: HedgeCycleState | null = null;

  constructor(options: HedgeStrategyRunnerOptions) {
    this.symbol = options.symbol.toUpperCase();
    this.adapter = options.adapter;
    this.store = options.store ?? new JsonStateStore();
    this.pollIntervalMs = Math.max(500, options.pollIntervalMs ?? 2000);
    this.maxRetries = Math.max(0, options.maxRetries ?? 2);
    this.onStateChange = options.onStateChange;
    this.onError = options.onError;
  }

  getState(): HedgeCycleState | null {
    return this.state;
  }

  async init(params: {
    slotTotalAmountU: number;
    maxRounds?: number;
    enabled?: boolean;
  }): Promise<HedgeCycleState> {
    const existing = await this.store.load(this.symbol);
    const totalU = Math.max(0, Number(params.slotTotalAmountU) || 0);
    const maxRounds = Math.max(1, Math.floor(params.maxRounds ?? 2));
    const enabled = params.enabled ?? true;

    if (existing) {
      const updated: HedgeCycleState = {
        ...existing,
        enabled,
        maxRounds,
        slotTotalAmountU: totalU > 0 ? totalU : existing.slotTotalAmountU,
        fourStepAmountsU:
          totalU > 0 ? calcFourStepAmountFromTotal(totalU) : existing.fourStepAmountsU,
        updatedAt: Date.now(),
      };
      this.state = updated;
      await this.store.save(updated);
      return updated;
    }

    const fresh = createPendingDirectionState({
      symbol: this.symbol,
      slotTotalAmountU: totalU,
      maxRounds,
      enabled,
    });
    this.state = fresh;
    await this.store.save(fresh);
    return fresh;
  }

  async stepOnce(now: number = Date.now()): Promise<{
    state: HedgeCycleState;
    events: string[];
    reports: OrderExecutionReport[];
  }> {
    if (!this.state) {
      const loaded = await this.store.load(this.symbol);
      if (!loaded) {
        throw new Error(
          `HedgeStrategyRunner(${this.symbol}) not initialized; call init() first.`
        );
      }
      this.state = loaded;
    }

    if (this.isTickRunning) {
      return { state: this.state, events: ['TICK_SKIPPED_IN_FLIGHT'], reports: [] };
    }

    this.isTickRunning = true;
    try {
      const [markPrice, klineFetch, precision, detectedPositions] = await Promise.all([
        this.adapter.getMarkPrice(this.symbol),
        this.adapter.getKlines1h(this.symbol, 12).then(
          (klines) => ({ klines: Array.isArray(klines) ? klines : [], error: null as string | null, rawError: null as unknown }),
          (err: unknown) => ({
            klines: [] as Kline1hSample[],
            error: err instanceof Error ? err.message : String(err),
            rawError: err,
          })
        ),
        this.adapter.getSymbolPrecision(this.symbol),
        this.adapter.getDetectedPositions
          ? this.adapter.getDetectedPositions(this.symbol)
          : Promise.resolve(undefined),
      ]);

      if (klineFetch.rawError !== null) {
        this.onError?.(klineFetch.rawError);
      }

      const ampEval = evaluate1hAmplitude(klineFetch.klines, 12, klineFetch.error);
      const current: HedgeCycleState = {
        ...this.state,
        avg1hAmplitudePct: ampEval.avg1hAmplitudePct,
        activeStep: ampEval.activeStep,
        amplitudeStatus: ampEval.status,
        amplitudeDegraded: ampEval.degraded,
        amplitudeNotice: ampEval.notice,
      };

      const evalResult = evaluatePriceTick(current, {
        markPrice,
        now,
        klines1h: klineFetch.klines,
        klines1hError: klineFetch.error,
        detectedPositions,
      });

      let nextState = evalResult.nextState;
      let reports: OrderExecutionReport[] = [];

      if (evalResult.intents.length > 0) {
        reports = await executeOrdersWithRetry(
          evalResult.intents,
          async (intent) => {
            const isClose =
              intent.action === 'CLOSE_MAIN' || intent.action === 'CLOSE_HEDGE';
            let targetQty = 0;

            if (intent.action === 'CLOSE_MAIN' && nextState.mainPosition) {
              targetQty = nextState.mainPosition.totalQty;
            } else if (intent.action === 'CLOSE_HEDGE' && nextState.hedgePosition) {
              targetQty = nextState.hedgePosition.totalQty;
            } else {
              targetQty = markPrice > 0 ? intent.amountU / markPrice : 0;
            }

            const roundedQty = roundToStep(targetQty, precision.qtyStep);
            if (roundedQty < precision.minQty) {
              return {
                intentId: intent.intentId,
                clientOrderId: intent.clientOrderId,
                status: 'REJECTED',
                filledQty: 0,
                avgPrice: markPrice,
                filledAmountU: 0,
                executedAt: Date.now(),
                error: `Qty ${roundedQty} below minQty ${precision.minQty}`,
              };
            }

            return this.adapter.placeOrder({
              symbol: this.symbol,
              direction: intent.direction,
              action: intent.action,
              qty: roundedQty,
              amountU: intent.amountU,
              reduceOnly: isClose,
              clientOrderId: intent.clientOrderId,
            });
          },
          this.maxRetries
        );

        nextState = reconcileStateWithReports(nextState, reports, Date.now());
      }

      this.state = nextState;
      await this.store.save(nextState);
      this.onStateChange?.(nextState, evalResult.events);
      return { state: nextState, events: evalResult.events, reports };
    } finally {
      this.isTickRunning = false;
    }
  }

  start(intervalMs?: number): void {
    if (this.timer) return;
    const ms = Math.max(500, intervalMs ?? this.pollIntervalMs);
    this.timer = setInterval(() => {
      void this.stepOnce().catch((err) => {
        this.onError?.(err);
      });
    }, ms);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * 停止轮询并清理当前币种的内存运行态与持久化状态文件（不触碰其他币种或无关数据）
   */
  async resetAndClear(): Promise<void> {
    this.stop();
    this.state = null;
    this.isTickRunning = false;
    await this.store.clear(this.symbol);
  }
}
