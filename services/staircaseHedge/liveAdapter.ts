/**
 * 3. 阶梯防爆换仓循环 — Node/服务端实盘适配层 (仅限服务端调用，严禁被浏览器端导入)
 *
 * 职责：
 * 1. 复用 JsonStateStore（data/staircase_hedge/）与 HedgeStrategyRunner；
 * 2. 将交易所行情、1h K 线、精度规则、持仓快照与下单动作通过可注入回调接驳，
 *    确保严格遵循既有网络限速熔断器、单平台锁与服务端密钥隔离原则。
 */
import {
  HedgeStrategyRunner,
  type ExchangeAdapter,
  type SymbolPrecisionRules,
} from './runner';
import { JsonStateStore } from './stateStore';
import type {
  DetectedPositionsInput,
  Direction,
  HedgeCycleState,
  Kline1hSample,
  OrderExecutionReport,
  OrderIntentAction,
} from './strategyEngine';

export interface LiveExchangeClient {
  /** 获取实时标记价（需走现有行情缓存/WS 或限速代理） */
  fetchMarkPrice(symbol: string): Promise<number>;
  /** 获取 1h K 线（失败抛错将由 HedgeStrategyRunner 显式降级留痕） */
  fetchKlines1h(symbol: string, limit: number): Promise<Kline1hSample[]>;
  /** 获取下单步长与最小下单量规则（需复用 symbol-filters / instruments） */
  fetchSymbolPrecision(symbol: string): Promise<SymbolPrecisionRules>;
  /** 获取实盘当前同币种敞口与完整持仓快照（防重复 OPEN_MAIN） */
  fetchDetectedPositions(symbol: string): Promise<DetectedPositionsInput>;
  /** 下发实盘订单（必须经由服务端既有签名/限速/熔断链路） */
  submitOrder(params: {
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
 * 将服务端实盘客户端封装为 HedgeStrategyRunner 所需的标准 ExchangeAdapter
 */
export function createLiveExchangeAdapter(client: LiveExchangeClient): ExchangeAdapter {
  return {
    getMarkPrice: (symbol) => client.fetchMarkPrice(symbol),
    getKlines1h: (symbol, limit = 12) => client.fetchKlines1h(symbol, limit),
    getSymbolPrecision: (symbol) => client.fetchSymbolPrecision(symbol),
    getDetectedPositions: (symbol) => client.fetchDetectedPositions(symbol),
    placeOrder: (params) => client.submitOrder(params),
  };
}

export interface StaircaseLiveManagerOptions {
  client: LiveExchangeClient;
  baseDir?: string;
  pollIntervalMs?: number;
  maxRetries?: number;
  onStateChange?: (symbol: string, state: HedgeCycleState, events: string[]) => void;
  onError?: (symbol: string, err: unknown) => void;
}

/**
 * 服务端实盘阶梯防爆多币种运行管理器（供第二阶段 server.ts 挂载调用）
 */
export class StaircaseLiveManager {
  private readonly store: JsonStateStore;
  private readonly adapter: ExchangeAdapter;
  private readonly pollIntervalMs: number;
  private readonly maxRetries: number;
  private readonly onStateChange?: (symbol: string, state: HedgeCycleState, events: string[]) => void;
  private readonly onError?: (symbol: string, err: unknown) => void;
  private readonly runners = new Map<string, HedgeStrategyRunner>();

  constructor(options: StaircaseLiveManagerOptions) {
    this.store = new JsonStateStore(options.baseDir);
    this.adapter = createLiveExchangeAdapter(options.client);
    this.pollIntervalMs = options.pollIntervalMs ?? 2000;
    this.maxRetries = options.maxRetries ?? 2;
    this.onStateChange = options.onStateChange;
    this.onError = options.onError;
  }

  public async ensureRunner(params: {
    symbol: string;
    slotTotalAmountU: number;
    maxRounds?: number;
    enabled?: boolean;
    autoStart?: boolean;
  }): Promise<HedgeStrategyRunner> {
    const cleanSymbol = params.symbol.trim().toUpperCase();
    let runner = this.runners.get(cleanSymbol);
    if (!runner) {
      runner = new HedgeStrategyRunner({
        symbol: cleanSymbol,
        adapter: this.adapter,
        store: this.store,
        pollIntervalMs: this.pollIntervalMs,
        maxRetries: this.maxRetries,
        onStateChange: (state, events) => {
          this.onStateChange?.(cleanSymbol, state, events);
        },
        onError: (err) => {
          this.onError?.(cleanSymbol, err);
        },
      });
      this.runners.set(cleanSymbol, runner);
    }

    await runner.init({
      slotTotalAmountU: params.slotTotalAmountU,
      maxRounds: params.maxRounds,
      enabled: params.enabled ?? true,
    });

    if (params.autoStart && (params.enabled ?? true)) {
      runner.start(this.pollIntervalMs);
    } else if (!(params.enabled ?? true)) {
      runner.stop();
    }

    return runner;
  }

  public getStatus(): { activeSymbols: string[]; states: Record<string, HedgeCycleState | null> } {
    const states: Record<string, HedgeCycleState | null> = {};
    for (const [sym, runner] of this.runners.entries()) {
      states[sym] = runner.getState();
    }
    return {
      activeSymbols: Array.from(this.runners.keys()),
      states,
    };
  }

  public async resetSymbol(symbol: string): Promise<void> {
    const cleanSymbol = symbol.trim().toUpperCase();
    const runner = this.runners.get(cleanSymbol);
    if (runner) {
      await runner.resetAndClear();
      this.runners.delete(cleanSymbol);
      return;
    }
    await this.store.clear(cleanSymbol);
  }

  /**
   * 停止所有运行器并仅清理本模块 hedge_state_*.json 持久化文件（不误删无关文件）
   */
  public async resetAll(): Promise<string[]> {
    const cleared = new Set<string>();
    for (const [sym, runner] of this.runners.entries()) {
      await runner.resetAndClear();
      cleared.add(sym);
    }
    this.runners.clear();
    const diskRemoved = await this.store.clearAll();
    for (const sym of diskRemoved) {
      cleared.add(sym);
    }
    return Array.from(cleared);
  }

  public stopAll(): void {
    for (const runner of this.runners.values()) {
      runner.stop();
    }
  }
}
