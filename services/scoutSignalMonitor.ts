/**
 * 🛰️ [Dual-Mode Physically Isolated Scout Signal Monitor]
 * services/scoutSignalMonitor.ts
 *
 * 阶段三核心模块 1：双模物理隔离信号采集器
 * - 严格校验授权档位配额 (maxSimScouts / maxLiveScouts / maxHiddenReadOnlyScouts)
 * - 模式 A（公开持仓直连）：全局公共缓存池 + Inflight 请求合并 + 错峰节流（8路并发防限流）
 * - 模式 B（隐藏持仓小号只读 API）：仅调用只读持仓查询接口并计算快照 Diff（OPEN / ADD / REDUCE / CLOSE）
 * - 内置信号过滤管线：冷启动历史老仓免疫 + N秒防抖（防秒开秒平） + 最大允许滑点偏离校验 + 方向/黑白名单过滤
 * - 严格定时器和内存生命周期管理：停止/切换/销毁时清理全部轮询与防抖定时器
 */

import crypto from 'crypto';
import { ENABLE_COMMERCIAL_LIMIT } from '../config/commercialConfig';
import { getScoutLicenseStatus, ScoutLicenseStatusResponse } from './scoutEntitlements';
import {
  BINANCE_RATE_LIMIT_FRIENDLY_MSG,
  fetchBinancePublicLeadPositionsDirect,
  getBinanceRateLimitState,
} from './leadTraderSearchService';
import {
  PrivateAccountBalance,
  privateHttpRequest,
  PrivateWsChannelState,
  PrivateWsPositionDelta,
  PrivateWsRuntimeInfo,
  scoutPrivateWsManager,
} from './scoutPrivateWsManager';

export type ScoutConnectionMode = 'PUBLIC_DIRECT' | 'HIDDEN_API';
export type ScoutRunMode = 'SIMULATION' | 'LIVE';
export type ScoutSourceExchange = 'OKX' | 'BINANCE';
export type ScoutSignalAction = 'OPEN' | 'ADD' | 'REDUCE' | 'CLOSE';
export type ScoutDirectionFilter = 'BOTH' | 'LONG' | 'SHORT';
export type ScoutExitStrategyMode = 'ASYMMETRIC_RESCUE' | 'STRICT_FOLLOW' | 'RESCUE_ONLY';
export type ScoutSizingMode = 'FIXED_NOTIONAL' | 'MIRROR_1_TO_1' | 'PROPORTIONAL';

export interface ScoutRawPosition {
  symbol: string;
  positionSide: 'LONG' | 'SHORT';
  positionAmt: number;
  entryPrice: number;
  markPrice: number;
  unRealizedProfit: number;
  updateTime: number;
  source?: string;
}

export interface ScoutMonitorTaskConfig {
  scoutId: string;
  scoutName: string;
  enabled: boolean;
  runMode: ScoutRunMode;
  exchange: ScoutSourceExchange;
  connectionMode: ScoutConnectionMode;
  leadPortfolioId?: string;
  boundTraderNickname?: string;
  // 模式 B 隐藏持仓仅用只读 API（绝不在响应中回传密钥）
  apiKey?: string;
  apiSecret?: string;
  passphrase?: string;
  // 信号过滤管线配置
  followOpen: boolean;
  followAdd: boolean;
  followClose: boolean;
  onlyFirstEntryPerSymbol: boolean;
  ignoreHistoricalPositions: boolean;
  debounceSeconds: number;
  maxSlippagePct: number;
  directionFilter: ScoutDirectionFilter;
  symbolAllowlist: string[];
  symbolBlacklist: string[];
  // 模拟与风控关联参数（透传给沙盒引擎）
  sizingMode: ScoutSizingMode;
  sizeRatio: number;
  notionalUsdt: number;
  maxNotionalUsdt: number;
  maxTotalCapitalUsdt?: number;
  leverageMode?: 'FOLLOW_TRADER' | 'FIXED';
  leverage?: number;
  maxConcurrentPositions: number;
  virtualCapitalUsdt: number;
  simSlippagePct: number;
  simFeePct: number;
  dualTrackCompareEnabled: boolean;
  exitStrategy: ScoutExitStrategyMode;
  antiLiqTakeoverEnabled: boolean;
  rescueTriggerLossPct: number;
  disconnectFuseSeconds: number;
  abnormalDrawdownFusePct: number;
}

export interface MainAccountControlPayload {
  bufferMode: 'PERCENT' | 'FIXED_USDT';
  bufferValue: number;
  maxTotalSymbols: number;
  maxSingleSymbolCapitalUsdt: number;
  conflictMode: 'FIRST_EXCLUSIVE' | 'TAGGED_ISOLATED';
  reverseSignalPolicy: 'ALLOW_HEDGE' | 'REJECT_OPPOSITE';
  initialPositionPolicy: 'IGNORE_OLD' | 'MARKET_CATCHUP';
  addPositionPolicy: 'SYNC_ADD' | 'FIRST_ENTRY_ONLY';
  signalTimeoutSeconds: number;
  maxSlippagePct: number;
  orderType: 'MARKET' | 'LIMIT';
  marginMode: 'CROSS' | 'ISOLATED';
  positionMode: 'HEDGE';
}

export const DEFAULT_MAIN_CONTROL_PAYLOAD: MainAccountControlPayload = {
  bufferMode: 'PERCENT',
  bufferValue: 30,
  maxTotalSymbols: 6,
  maxSingleSymbolCapitalUsdt: 1000,
  conflictMode: 'FIRST_EXCLUSIVE',
  reverseSignalPolicy: 'ALLOW_HEDGE',
  initialPositionPolicy: 'IGNORE_OLD',
  addPositionPolicy: 'FIRST_ENTRY_ONLY',
  signalTimeoutSeconds: 5,
  maxSlippagePct: 0.5,
  orderType: 'MARKET',
  marginMode: 'CROSS',
  positionMode: 'HEDGE',
};

export interface ScoutFilteredSignal {
  signalId: string;
  scoutId: string;
  scoutName: string;
  traderId?: string;
  runMode: ScoutRunMode;
  exchange: ScoutSourceExchange;
  connectionMode: ScoutConnectionMode;
  action: ScoutSignalAction;
  symbol: string;
  positionSide: 'LONG' | 'SHORT';
  deltaQty: number;
  prevQty: number;
  nextQty: number;
  signalPrice: number;
  currentMarketPrice: number;
  slippagePct: number;
  notionalChangeUsdt: number;
  detectedAt?: number;
  timestamp: number;
}

export interface ScoutFilterLogEntry {
  id: string;
  timestamp: number;
  symbol: string;
  action: string;
  outcome:
    | 'EMITTED'
    | 'IGNORED_BASELINE'
    | 'DEBOUNCED_CANCELLED'
    | 'SLIPPAGE_REJECTED'
    | 'RULE_FILTERED';
  detail: string;
}

export interface ScoutTaskRuntimeStatus {
  scoutId: string;
  scoutName: string;
  runMode: ScoutRunMode;
  exchange: ScoutSourceExchange;
  connectionMode: ScoutConnectionMode;
  leadPortfolioId?: string;
  status: 'IDLE' | 'CONNECTING' | 'RUNNING' | 'FUSED_DISCONNECTED' | 'PAUSED' | 'ERROR';
  lastPollAt?: number;
  lastSuccessAt?: number;
  lastHeartbeatAt?: number;
  consecutiveFailures: number;
  lastError?: string;
  rateLimited?: boolean;
  cooldownRemainingMs?: number;
  // 双引擎通道状态与小号可用余额预警（仅 HIDDEN_API 生效）
  channelMode?: 'WS_PUSH' | 'REST_FALLBACK' | 'AUTH_ERROR' | 'PUBLIC_POLL';
  channelStatusLabel?: string;
  wsConnected?: boolean;
  lastWsHeartbeatAt?: number;
  lastReconcileAt?: number;
  channelErrorDetail?: string;
  subAccountAvailableUsdt?: number | null;
  lowBalanceWarning?: boolean;
  baselineInitialized: boolean;
  baselineCount: number;
  activeTrackedCount: number;
  pendingDebounceCount: number;
  detectedPositions: ScoutRawPosition[];
  filterStats: {
    historicalIgnored: number;
    debouncedCancelled: number;
    slippageRejected: number;
    directionOrSymbolFiltered: number;
    emittedSignals: number;
  };
  recentFilterLogs: ScoutFilterLogEntry[];
}

export interface ScoutMonitorSnapshot {
  updatedAt: number;
  license: Pick<
    ScoutLicenseStatusResponse,
    'tier' | 'tierName' | 'isExpired' | 'maxSimScouts' | 'maxLiveScouts' | 'maxHiddenReadOnlyScouts' | 'antiLiqEnabled'
  >;
  quotaUsage: {
    activeSimCount: number;
    activeLiveCount: number;
    activeHiddenReadOnlyCount: number;
  };
  publicCacheSize: number;
  tasks: ScoutTaskRuntimeStatus[];
  rejectedTasks: Array<{ scoutId: string; scoutName: string; reason: string }>;
}

type SignalListener = (signal: ScoutFilteredSignal, config: ScoutMonitorTaskConfig) => void;
type PriceLookupFn = (symbol: string) => number | undefined;

interface PendingDebouncedSignal {
  key: string;
  action: ScoutSignalAction;
  symbol: string;
  positionSide: 'LONG' | 'SHORT';
  baselinePrevQty: number;
  latestPos: ScoutRawPosition;
  firstDetectedAt: number;
  timer: NodeJS.Timeout;
}

interface BufferedWsDelta {
  key: string;
  pos: ScoutRawPosition | null; // null 表示明确归零平仓
  updatedAt: number;
}

interface InternalTask {
  config: ScoutMonitorTaskConfig;
  disposed: boolean;
  pollTimer: NodeJS.Timeout | null;
  inFlightAbort: AbortController | null;
  isPolling: boolean;
  reconcileQueued: boolean;
  status: ScoutTaskRuntimeStatus['status'];
  lastPollAt?: number;
  lastSuccessAt?: number;
  lastHeartbeatAt?: number;
  lastReconcileAt?: number;
  consecutiveFailures: number;
  lastError?: string;
  wsInfo?: PrivateWsRuntimeInfo;
  subAccountBalance?: PrivateAccountBalance;
  baselineInitialized: boolean;
  baselineCount: number;
  lastSnapshot: Map<string, ScoutRawPosition>;
  pendingSignals: Map<string, PendingDebouncedSignal>;
  wsDeltaBuffer: Map<string, BufferedWsDelta>;
  wsMicroDebounceTimers: Map<string, NodeJS.Timeout>;
  orderFillVerifyTimers: Map<string, NodeJS.Timeout>;
  pendingRestCloseVerify: Map<string, NodeJS.Timeout>;
  filterStats: ScoutTaskRuntimeStatus['filterStats'];
  recentFilterLogs: ScoutFilterLogEntry[];
}

interface PublicCacheEntry {
  positions: ScoutRawPosition[];
  warning?: string;
  fetchedAt: number;
  expiresAt: number;
}

const POLL_INTERVAL_MS = 3500;
const BINANCE_PUBLIC_POLL_INTERVAL_MS = 25000; // 币安公域持仓安全轮询间隔 25 秒（25000ms + 随机抖动）
const PRIVATE_WS_RECONCILE_INTERVAL_MS = 20000; // 私有 WS 在线时后台每 20 秒低频 REST 对账一次
const PRIVATE_REST_FALLBACK_INTERVAL_MS = 5000; // 私有 WS 断线/重连期间平滑降级为 5 秒 REST 轮询
const WS_MICRO_DEBOUNCE_MS = 400; // 400ms 微防抖聚合同一币种部分成交拆单推送
const REST_CLOSE_DOUBLE_CONFIRM_MS = 1500; // 兜底 REST 检测到归零时延迟 1.5 秒二次复核防误平仓
const LOW_BALANCE_WARNING_USDT = 20; // 小号可用缓冲金低于 20 USDT 触发温和预警
const BINANCE_SLOT_STAGGER_STEP_MS = 4000; // 多槽位启动错峰步长 4 秒（4000ms）
const PUBLIC_CACHE_TTL_MS = 3000;
const BINANCE_PUBLIC_CACHE_TTL_MS = 24000; // 币安公域公共缓存池 24 秒复用
const MAX_PUBLIC_CACHE_ENTRIES = 100;
const MAX_FILTER_LOGS_PER_TASK = 30;
const UPSTREAM_TIMEOUT_MS = 8000;
const OKX_1000_BASES = new Set(['PEPE', 'SHIB', 'BONK', 'FLOKI', 'LUNC', 'RATS', 'SATS', 'XEC']);

class BinanceRateLimitPollError extends Error {
  public readonly cooldownRemainingMs: number;
  constructor(message: string, cooldownRemainingMs = 30000) {
    super(message);
    this.name = 'BinanceRateLimitPollError';
    this.cooldownRemainingMs = cooldownRemainingMs;
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function sanitizePortfolioId(raw: string | undefined, exchange: ScoutSourceExchange): string {
  const input = String(raw || '').trim();
  if (!input) return '';
  if (exchange === 'BINANCE') {
    const m15 = input.match(/(\d{15,25})/);
    if (m15) return m15[1];
    const mFallback = input.match(/(\d{6,25})/);
    if (mFallback) return mFallback[1];
  }
  const safe = input.replace(/[^A-Za-z0-9_-]/g, '');
  return safe.slice(0, 64);
}

function normalizeSymbol(raw: string): string {
  const clean = String(raw || '').trim().toUpperCase();
  if (!clean) return '';
  if (clean.includes('-USDT')) {
    const base = clean.split('-')[0];
    return OKX_1000_BASES.has(base) ? `1000${base}USDT` : `${base}USDT`;
  }
  return clean.endsWith('USDT') ? clean : `${clean}USDT`;
}

class ScoutSignalMonitor {
  private tasks = new Map<string, InternalTask>();
  private rejectedTasks: Array<{ scoutId: string; scoutName: string; reason: string }> = [];
  private signalListeners = new Set<SignalListener>();
  private priceLookup: PriceLookupFn = () => undefined;

  // 模式 A：全局公共缓存池与并发请求合并（防止 8 个模拟槽位打爆交易所限流）
  private publicLeadCache = new Map<string, PublicCacheEntry>();
  private publicLeadInflight = new Map<
    string,
    Promise<{ positions: ScoutRawPosition[]; warning?: string }>
  >();

  // 交易所请求错峰节流队列
  private binanceThrottleChain: Promise<void> = Promise.resolve();
  private lastBinanceCallAt = 0;
  private okxThrottleChain: Promise<void> = Promise.resolve();
  private lastOkxCallAt = 0;

  // 缓存币安服务器时间偏移 & OKX 合约面值 (ctVal)
  private binanceTimeOffsetMs = 0;
  private binanceTimeSyncedAt = 0;
  private okxCtValMap = new Map<string, number>();
  private okxCtValSyncedAt = 0;

  // 到期安全兜底状态：一旦过期，禁止新信号抓取与新开仓，仅对存在未平实盘槽位的侦察兵保留平仓通道
  private isExpiryLocked = false;
  private expiryCloseOnlyScouts = new Set<string>();
  private mainControl: MainAccountControlPayload = { ...DEFAULT_MAIN_CONTROL_PAYLOAD };

  public setMainControl(ctrl?: Partial<MainAccountControlPayload> | null): MainAccountControlPayload {
    if (ctrl && typeof ctrl === 'object') {
      const bufferMode = ctrl.bufferMode === 'FIXED_USDT' ? 'FIXED_USDT' : 'PERCENT';
      const bufferRaw = Number(ctrl.bufferValue);
      const maxTotalSymbolsRaw = Number(ctrl.maxTotalSymbols);
      const maxSingleCapRaw = Number(ctrl.maxSingleSymbolCapitalUsdt);
      const timeoutRaw = Number(ctrl.signalTimeoutSeconds);
      const slippageRaw = Number(ctrl.maxSlippagePct);
      this.mainControl = {
        bufferMode,
        bufferValue:
          Number.isFinite(bufferRaw) && bufferRaw >= 0
            ? bufferMode === 'PERCENT'
              ? Math.min(95, Math.round(bufferRaw * 100) / 100)
              : Math.min(1000000, Math.round(bufferRaw * 100) / 100)
            : this.mainControl.bufferValue,
        maxTotalSymbols:
          Number.isFinite(maxTotalSymbolsRaw) && maxTotalSymbolsRaw >= 1
            ? Math.min(50, Math.round(maxTotalSymbolsRaw))
            : this.mainControl.maxTotalSymbols,
        maxSingleSymbolCapitalUsdt:
          Number.isFinite(maxSingleCapRaw) && maxSingleCapRaw >= 10
            ? Math.min(5000000, Math.round(maxSingleCapRaw * 100) / 100)
            : this.mainControl.maxSingleSymbolCapitalUsdt,
        conflictMode: ctrl.conflictMode === 'TAGGED_ISOLATED' ? 'TAGGED_ISOLATED' : 'FIRST_EXCLUSIVE',
        reverseSignalPolicy:
          ctrl.reverseSignalPolicy === 'REJECT_OPPOSITE' ? 'REJECT_OPPOSITE' : 'ALLOW_HEDGE',
        initialPositionPolicy:
          ctrl.initialPositionPolicy === 'MARKET_CATCHUP' ? 'MARKET_CATCHUP' : 'IGNORE_OLD',
        addPositionPolicy:
          ctrl.addPositionPolicy === 'SYNC_ADD' ? 'SYNC_ADD' : 'FIRST_ENTRY_ONLY',
        signalTimeoutSeconds:
          Number.isFinite(timeoutRaw) && timeoutRaw >= 1
            ? Math.min(120, Math.round(timeoutRaw))
            : this.mainControl.signalTimeoutSeconds,
        maxSlippagePct:
          Number.isFinite(slippageRaw) && slippageRaw >= 0.05
            ? Math.min(20, Math.round(slippageRaw * 100) / 100)
            : this.mainControl.maxSlippagePct,
        orderType: ctrl.orderType === 'LIMIT' ? 'LIMIT' : 'MARKET',
        marginMode: ctrl.marginMode === 'ISOLATED' ? 'ISOLATED' : 'CROSS',
        positionMode: 'HEDGE',
      };
    }
    return { ...this.mainControl };
  }

  public getMainControl(): MainAccountControlPayload {
    return { ...this.mainControl };
  }

  public setPriceLookup(fn: PriceLookupFn): void {
    this.priceLookup = fn;
  }

  public onSignal(listener: SignalListener): () => void {
    this.signalListeners.add(listener);
    return () => this.signalListeners.delete(listener);
  }

  private emitSignal(signal: ScoutFilteredSignal, config: ScoutMonitorTaskConfig): void {
    for (const listener of this.signalListeners) {
      try {
        listener(signal, config);
      } catch (err) {
        console.error('[ScoutSignalMonitor] Signal listener error:', err);
      }
    }
  }

  private acquireThrottle(exchange: ScoutSourceExchange): Promise<void> {
    if (exchange === 'BINANCE') {
      const gapMs = 380;
      const next = this.binanceThrottleChain.then(async () => {
        const waitMs = Math.max(0, this.lastBinanceCallAt + gapMs - Date.now());
        if (waitMs > 0) await sleep(waitMs);
        this.lastBinanceCallAt = Date.now();
      });
      this.binanceThrottleChain = next.catch(() => {});
      return next;
    }

    const gapMs = 200;
    const next = this.okxThrottleChain.then(async () => {
      const waitMs = Math.max(0, this.lastOkxCallAt + gapMs - Date.now());
      if (waitMs > 0) await sleep(waitMs);
      this.lastOkxCallAt = Date.now();
    });
    this.okxThrottleChain = next.catch(() => {});
    return next;
  }

  private prunePublicCache(): void {
    const now = Date.now();
    for (const [k, entry] of this.publicLeadCache.entries()) {
      if (entry.expiresAt <= now) {
        this.publicLeadCache.delete(k);
      }
    }
    while (this.publicLeadCache.size > MAX_PUBLIC_CACHE_ENTRIES) {
      const oldest = this.publicLeadCache.keys().next().value;
      if (!oldest) break;
      this.publicLeadCache.delete(oldest);
    }
  }

  private async fetchJsonSafe(
    url: string,
    init: RequestInit,
    parentSignal?: AbortSignal,
    timeoutMs = UPSTREAM_TIMEOUT_MS
  ): Promise<{ ok: boolean; status: number; data: any }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onParentAbort = () => controller.abort();
    if (parentSignal) {
      if (parentSignal.aborted) {
        clearTimeout(timer);
        throw new Error('Task aborted');
      }
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }

    try {
      const resp = await fetch(url, { ...init, signal: controller.signal });
      const text = await resp.text().catch(() => '');
      let data: any = null;
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
      return { ok: resp.ok, status: resp.status, data };
    } finally {
      clearTimeout(timer);
      if (parentSignal) {
        parentSignal.removeEventListener('abort', onParentAbort);
      }
    }
  }

  private async getBinanceServerOffset(): Promise<number> {
    if (Date.now() - this.binanceTimeSyncedAt < 5 * 60 * 1000) {
      return this.binanceTimeOffsetMs;
    }
    try {
      const res = await privateHttpRequest('https://fapi.binance.com/fapi/v1/time', {
        method: 'GET',
        timeoutMs: 4000,
      });
      if (res.ok && typeof res.data?.serverTime === 'number') {
        this.binanceTimeOffsetMs = res.data.serverTime - Date.now();
        this.binanceTimeSyncedAt = Date.now();
      }
    } catch {
      // keep previous offset
    }
    return this.binanceTimeOffsetMs;
  }

  private async getOkxCtValMap(): Promise<Map<string, number>> {
    if (this.okxCtValMap.size > 0 && Date.now() - this.okxCtValSyncedAt < 10 * 60 * 1000) {
      return this.okxCtValMap;
    }
    try {
      const res = await this.fetchJsonSafe(
        'https://www.okx.com/api/v5/public/instruments?instType=SWAP',
        { method: 'GET', headers: { Accept: 'application/json' } },
        undefined,
        6000
      );
      if (res.ok && res.data?.code === '0' && Array.isArray(res.data.data)) {
        const nextMap = new Map<string, number>();
        for (const item of res.data.data) {
          const instId = String(item?.instId || '').toUpperCase();
          const ctVal = parseFloat(item?.ctVal || '1');
          if (instId && Number.isFinite(ctVal) && ctVal > 0) {
            nextMap.set(instId, ctVal);
          }
        }
        if (nextMap.size > 0) {
          this.okxCtValMap = nextMap;
          this.okxCtValSyncedAt = Date.now();
        }
      }
    } catch {
      // keep existing map
    }
    return this.okxCtValMap;
  }

  /**
   * 同步多路侦察兵任务配置并严格执行授权配额控制
   */
  public syncScoutTasks(configs: ScoutMonitorTaskConfig[]): ScoutMonitorSnapshot {
    const license = getScoutLicenseStatus();
    this.rejectedTasks = [];

    const incomingIds = new Set(configs.map((c) => c.scoutId));

    // 1. 停止并移除已删除或已关闭的侦察兵任务（彻底释放所有定时器）
    for (const [existingId, existingTask] of this.tasks.entries()) {
      const incoming = configs.find((c) => c.scoutId === existingId);
      if (!incoming || !incoming.enabled) {
        this.stopTaskInternal(existingId);
        if (!incomingIds.has(existingId)) {
          this.tasks.delete(existingId);
        } else if (existingTask) {
          // 保留非活跃摘要状态但确保无定时器存活
          existingTask.config = incoming ? { ...incoming } : existingTask.config;
          existingTask.status = 'PAUSED';
        }
      }
    }

    // 2. 统计并分配配额
    let activeSimCount = 0;
    let activeLiveCount = 0;
    let activeHiddenCount = 0;

    // 3. 启动/热更新多路侦察兵任务，并为币安公域任务自动计算错峰启动延迟
    let binancePublicSlotIndex = 0;
    let genericSlotIndex = 0;

    for (const rawCfg of configs) {
      const cfg: ScoutMonitorTaskConfig = {
        ...rawCfg,
        symbolAllowlist: (rawCfg.symbolAllowlist || []).map((s) => normalizeSymbol(s)).filter(Boolean),
        symbolBlacklist: (rawCfg.symbolBlacklist || []).map((s) => normalizeSymbol(s)).filter(Boolean),
      };

      if (!cfg.enabled) {
        const prev = this.tasks.get(cfg.scoutId);
        if (prev) {
          this.disposeTaskTimers(prev);
          prev.disposed = true;
          prev.config = cfg;
          prev.status = 'PAUSED';
        } else {
          this.tasks.set(cfg.scoutId, this.createPausedTask(cfg));
        }
        continue;
      }

      // 校验授权档位限制（受 ENABLE_COMMERCIAL_LIMIT 全局开关控制）
      let rejectReason = '';
      if (ENABLE_COMMERCIAL_LIMIT) {
        if (license.isExpired) {
          if (cfg.runMode === 'LIVE' && this.expiryCloseOnlyScouts.has(cfg.scoutId)) {
            // 存在未平存量实盘仓位：允许仅监听平仓信号直至持仓归零，绝不放行新开仓
          } else {
            rejectReason = `当前【${license.tierName}】授权已过期，已停止新信号抓取与新开仓（已有实盘仓位仍保留独立止盈止损与防爆仓保护）`;
          }
        } else if (cfg.runMode === 'LIVE') {
          if (license.maxLiveScouts <= 0) {
            rejectReason = `当前【${license.tierName}】不支持实盘侦察兵，请升级至普通版(29U)及以上`;
          } else if (activeLiveCount >= license.maxLiveScouts) {
            rejectReason = `已超出【${license.tierName}】实盘槽位上限 (${license.maxLiveScouts} 路)`;
          }
        } else {
          if (activeSimCount >= license.maxSimScouts) {
            rejectReason = `已超出【${license.tierName}】模拟槽位上限 (${license.maxSimScouts} 路)`;
          }
        }

        if (!rejectReason && cfg.connectionMode === 'HIDDEN_API') {
          if (license.maxHiddenReadOnlyScouts <= 0) {
            rejectReason = `当前【${license.tierName}】不支持隐藏持仓小号只读 API 监听，请先选择公开持仓带单员或升级版本`;
          } else if (activeHiddenCount >= license.maxHiddenReadOnlyScouts) {
            rejectReason = `已超出【${license.tierName}】隐藏持仓小号只读上限 (${license.maxHiddenReadOnlyScouts} 路)`;
          }
        }
      }

      // 校验必填绑定参数
      if (!rejectReason) {
        if (cfg.connectionMode === 'PUBLIC_DIRECT') {
          const cleanId = sanitizePortfolioId(cfg.leadPortfolioId, cfg.exchange);
          if (!cleanId) {
            rejectReason = '公开持仓直连模式缺少有效的带单员 ID (portfolioId / uniqueCode)';
          }
        } else {
          if (!cfg.apiKey?.trim() || !cfg.apiSecret?.trim()) {
            rejectReason = '隐藏持仓小号模式缺少只读 API Key 或 Secret Key';
          } else if (cfg.exchange === 'OKX' && !cfg.passphrase?.trim()) {
            rejectReason = '欧易 OKX 小号只读 API 缺少 Passphrase 密码';
          }
        }
      }

      if (rejectReason) {
        this.rejectedTasks.push({
          scoutId: cfg.scoutId,
          scoutName: cfg.scoutName,
          reason: rejectReason,
        });
        const prev = this.tasks.get(cfg.scoutId);
        if (prev) {
          this.disposeTaskTimers(prev);
          prev.disposed = true;
          prev.config = cfg;
          prev.status = 'ERROR';
          prev.lastError = rejectReason;
        } else {
          const errTask = this.createPausedTask(cfg);
          errTask.status = 'ERROR';
          errTask.lastError = rejectReason;
          this.tasks.set(cfg.scoutId, errTask);
        }
        continue;
      }

      // 通过配额校验，计入使用量
      if (cfg.runMode === 'LIVE') activeLiveCount++;
      else activeSimCount++;
      if (cfg.connectionMode === 'HIDDEN_API') activeHiddenCount++;

      const existing = this.tasks.get(cfg.scoutId);
      const sourceChanged =
        existing &&
        (existing.config.exchange !== cfg.exchange ||
          existing.config.connectionMode !== cfg.connectionMode ||
          sanitizePortfolioId(existing.config.leadPortfolioId, existing.config.exchange) !==
            sanitizePortfolioId(cfg.leadPortfolioId, cfg.exchange) ||
          existing.config.apiKey !== cfg.apiKey ||
          existing.config.apiSecret !== cfg.apiSecret ||
          (existing.config.passphrase || '') !== (cfg.passphrase || '') ||
          existing.config.ignoreHistoricalPositions !== cfg.ignoreHistoricalPositions);

      if (existing && !existing.disposed && !sourceChanged) {
        // 运行中热更新过滤参数（不中断快照基线）
        existing.config = cfg;
      } else {
        const staggerDelayMs =
          cfg.exchange === 'BINANCE' && cfg.connectionMode === 'PUBLIC_DIRECT'
            ? (binancePublicSlotIndex++ * BINANCE_SLOT_STAGGER_STEP_MS) %
              BINANCE_PUBLIC_POLL_INTERVAL_MS
            : genericSlotIndex++ * 450;
        this.startScoutTask(cfg, staggerDelayMs);
      }
    }

    return this.getMonitorState();
  }

  private createPausedTask(config: ScoutMonitorTaskConfig): InternalTask {
    return {
      config,
      disposed: true,
      pollTimer: null,
      inFlightAbort: null,
      isPolling: false,
      reconcileQueued: false,
      status: 'PAUSED',
      consecutiveFailures: 0,
      baselineInitialized: false,
      baselineCount: 0,
      lastSnapshot: new Map(),
      pendingSignals: new Map(),
      wsDeltaBuffer: new Map(),
      wsMicroDebounceTimers: new Map(),
      orderFillVerifyTimers: new Map(),
      pendingRestCloseVerify: new Map(),
      filterStats: {
        historicalIgnored: 0,
        debouncedCancelled: 0,
        slippageRejected: 0,
        directionOrSymbolFiltered: 0,
        emittedSignals: 0,
      },
      recentFilterLogs: [],
    };
  }

  private getBasePollIntervalMs(task: InternalTask): number {
    if (task.config.connectionMode === 'HIDDEN_API') {
      return task.wsInfo?.wsConnected
        ? PRIVATE_WS_RECONCILE_INTERVAL_MS
        : PRIVATE_REST_FALLBACK_INTERVAL_MS;
    }
    if (task.config.exchange === 'BINANCE') {
      return BINANCE_PUBLIC_POLL_INTERVAL_MS;
    }
    return POLL_INTERVAL_MS;
  }

  public startScoutTask(config: ScoutMonitorTaskConfig, initialDelayMs?: number): void {
    this.stopTaskInternal(config.scoutId);

    const task: InternalTask = {
      config: { ...config },
      disposed: false,
      pollTimer: null,
      inFlightAbort: null,
      isPolling: false,
      reconcileQueued: false,
      status: 'CONNECTING',
      consecutiveFailures: 0,
      baselineInitialized: false,
      baselineCount: 0,
      lastSnapshot: new Map(),
      pendingSignals: new Map(),
      wsDeltaBuffer: new Map(),
      wsMicroDebounceTimers: new Map(),
      orderFillVerifyTimers: new Map(),
      pendingRestCloseVerify: new Map(),
      filterStats: {
        historicalIgnored: 0,
        debouncedCancelled: 0,
        slippageRejected: 0,
        directionOrSymbolFiltered: 0,
        emittedSignals: 0,
      },
      recentFilterLogs: [],
    };

    this.tasks.set(config.scoutId, task);

    // 若为“小号只读 API”模式，同步挂载官方私有 WS 推送客户端（与后台 20s/5s REST 对账双引擎热备）
    if (config.connectionMode === 'HIDDEN_API') {
      if (config.exchange === 'OKX') {
        void this.getOkxCtValMap().catch(() => {});
      }
      scoutPrivateWsManager.ensureSession(
        {
          scoutId: config.scoutId,
          exchange: config.exchange,
          apiKey: String(config.apiKey || '').trim(),
          apiSecret: String(config.apiSecret || '').trim(),
          passphrase: String(config.passphrase || '').trim(),
          okxCtValLookup: (instId) =>
            this.okxCtValMap.get(instId) ||
            this.okxCtValMap.get(`${instId}-SWAP`) ||
            1,
        },
        {
          onPositionDeltas: (deltas) => this.handlePrivateWsDeltas(task, deltas),
          onOrderFillHint: (hint) => this.handlePrivateWsOrderFillHint(task, hint),
          onBalanceUpdate: (bal) => {
            if (!task.disposed) {
              task.subAccountBalance = bal;
            }
          },
          onReconnectReconcile: () => {
            if (task.disposed) return;
            if (task.isPolling) {
              task.reconcileQueued = true;
              return;
            }
            if (task.pollTimer) {
              clearTimeout(task.pollTimer);
              task.pollTimer = null;
            }
            void this.runPollCycle(task);
          },
          onStateChange: (info) => {
            if (task.disposed) return;
            task.wsInfo = info;
            if (info.lastWsHeartbeatAt) {
              task.lastHeartbeatAt = info.lastWsHeartbeatAt;
            }
            if (info.wsConnected) {
              task.status = 'RUNNING';
              task.consecutiveFailures = 0;
              task.lastError = undefined;
            }
          },
        }
      );
    }

    let delayMs = initialDelayMs;
    if (delayMs === undefined) {
      if (config.exchange === 'BINANCE' && config.connectionMode === 'PUBLIC_DIRECT') {
        const activeBinancePublicCount = Array.from(this.tasks.values()).filter(
          (t) =>
            !t.disposed &&
            t.config.scoutId !== config.scoutId &&
            t.config.exchange === 'BINANCE' &&
            t.config.connectionMode === 'PUBLIC_DIRECT'
        ).length;
        delayMs =
          (activeBinancePublicCount * BINANCE_SLOT_STAGGER_STEP_MS) %
          BINANCE_PUBLIC_POLL_INTERVAL_MS;
      } else {
        delayMs = 0;
      }
    }

    if (delayMs > 0) {
      this.scheduleNextPoll(task, delayMs);
    } else {
      // 立即异步启动首次采集，内部采用递归 setTimeout 绝不叠加上次未完成请求
      void this.runPollCycle(task);
    }
  }

  private disposeTaskTimers(task: InternalTask): void {
    if (task.pollTimer) {
      clearTimeout(task.pollTimer);
      task.pollTimer = null;
    }
    if (task.inFlightAbort) {
      try {
        task.inFlightAbort.abort();
      } catch {}
      task.inFlightAbort = null;
    }
    for (const pending of task.pendingSignals.values()) {
      clearTimeout(pending.timer);
    }
    task.pendingSignals.clear();

    for (const t of task.wsMicroDebounceTimers.values()) {
      clearTimeout(t);
    }
    task.wsMicroDebounceTimers.clear();
    task.wsDeltaBuffer.clear();

    for (const t of task.orderFillVerifyTimers.values()) {
      clearTimeout(t);
    }
    task.orderFillVerifyTimers.clear();

    for (const t of task.pendingRestCloseVerify.values()) {
      clearTimeout(t);
    }
    task.pendingRestCloseVerify.clear();
  }

  private stopTaskInternal(scoutId: string): void {
    scoutPrivateWsManager.stopSession(scoutId);
    const task = this.tasks.get(scoutId);
    if (!task) return;
    task.disposed = true;
    this.disposeTaskTimers(task);
    task.status = 'PAUSED';
  }

  public stopScoutTask(scoutId: string): void {
    this.stopTaskInternal(scoutId);
  }

  public stopAllTasks(): void {
    scoutPrivateWsManager.stopAll();
    for (const scoutId of this.tasks.keys()) {
      this.stopTaskInternal(scoutId);
    }
    this.publicLeadCache.clear();
    this.publicLeadInflight.clear();
  }

  /**
   * 授权到期兜底策略执行器：
   * - 到期后立即停止无存量实盘持仓侦察兵的新信号抓取；
   * - 对仍有未平实盘持仓的侦察兵仅保留 CLOSE/REDUCE 平仓信号通道直至持仓归零，并清理挂起的 OPEN/ADD 防抖。
   */
  public enforceExpiryPolicy(isExpired: boolean, scoutsWithActiveLivePositions: Set<string>): void {
    if (!isExpired) {
      this.isExpiryLocked = false;
      this.expiryCloseOnlyScouts.clear();
      return;
    }

    this.isExpiryLocked = true;
    this.expiryCloseOnlyScouts = new Set(scoutsWithActiveLivePositions);

    for (const [scoutId, task] of this.tasks.entries()) {
      if (task.disposed) continue;
      const keepCloseOnly =
        task.config.runMode === 'LIVE' && scoutsWithActiveLivePositions.has(scoutId);

      if (!keepCloseOnly) {
        this.stopTaskInternal(scoutId);
        task.lastError = '授权已到期，已停止新信号抓取（存量实盘仓位仍受风控保护）';
      } else {
        // 清除任何未决的新开/加仓防抖信号，仅放行平仓通道
        for (const [k, pending] of task.pendingSignals.entries()) {
          if (pending.action === 'OPEN' || pending.action === 'ADD') {
            clearTimeout(pending.timer);
            task.pendingSignals.delete(k);
          }
        }
      }
    }
  }

  private appendFilterLog(
    task: InternalTask,
    entry: Omit<ScoutFilterLogEntry, 'id' | 'timestamp'>
  ): void {
    task.recentFilterLogs.unshift({
      id: `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      timestamp: Date.now(),
      ...entry,
    });
    if (task.recentFilterLogs.length > MAX_FILTER_LOGS_PER_TASK) {
      task.recentFilterLogs.length = MAX_FILTER_LOGS_PER_TASK;
    }
  }

  private scheduleNextPoll(task: InternalTask, delayMs = POLL_INTERVAL_MS): void {
    if (task.disposed) return;
    if (task.pollTimer) {
      clearTimeout(task.pollTimer);
      task.pollTimer = null;
    }
    task.pollTimer = setTimeout(() => {
      task.pollTimer = null;
      if (!task.disposed) {
        void this.runPollCycle(task);
      }
    }, delayMs);
  }

  private async runPollCycle(task: InternalTask): Promise<void> {
    if (task.disposed || task.isPolling) return;
    task.isPolling = true;
    task.lastPollAt = Date.now();
    const controller = new AbortController();
    task.inFlightAbort = controller;
    let rateLimitDelayMs = 0;

    try {
      const positions =
        task.config.connectionMode === 'PUBLIC_DIRECT'
          ? await this.fetchPublicLeadPositionsPooled(task.config, controller.signal)
          : await this.fetchHiddenReadOnlyPositions(task.config, controller.signal, task);

      if (task.disposed) return;

      const now = Date.now();
      task.lastSuccessAt = now;
      task.lastHeartbeatAt = now;
      if (task.config.connectionMode === 'HIDDEN_API') {
        task.lastReconcileAt = now;
      }
      task.consecutiveFailures = 0;
      task.lastError = undefined;
      task.status = 'RUNNING';

      // 仅在真实拉取成功时更新持仓快照并计算 Diff；任何限流/断线/网络报错绝不进入此处，杜绝空仓误平仓
      this.processPositionsSnapshot(
        task,
        positions,
        task.config.connectionMode === 'HIDDEN_API' ? 'REST_RECONCILE' : 'PUBLIC'
      );
    } catch (err: any) {
      if (task.disposed || err?.name === 'AbortError') return;
      task.consecutiveFailures += 1;
      const errMsg = String(err?.message || '信号源轮询失败');
      const isRateLimited =
        err instanceof BinanceRateLimitPollError ||
        /90801003|429|频率限制|too many requests/i.test(errMsg);

      task.lastError = isRateLimited ? BINANCE_RATE_LIMIT_FRIENDLY_MSG : errMsg;

      if (isRateLimited) {
        const globalCd = getBinanceRateLimitState();
        const fallbackStep =
          task.consecutiveFailures === 1
            ? 30_000
            : task.consecutiveFailures === 2
              ? 60_000
              : 120_000;
        const rawCd =
          err instanceof BinanceRateLimitPollError ? err.cooldownRemainingMs : 0;
        rateLimitDelayMs = Math.max(globalCd.remainingMs, rawCd, fallbackStep);
        // 限流冷却期间标记为 ERROR 提示用户，保留历史快照且不误触发空仓平仓
        task.status = 'ERROR';
      } else if (task.config.connectionMode === 'HIDDEN_API' && task.wsInfo?.wsConnected) {
        // WS 仍在线推送时，单次 REST 对账抖动不触发熔断或破坏 WS 在线态，严格保留 lastSnapshot
        task.status = 'RUNNING';
      } else {
        const fuseMs = Math.max(10, Number(task.config.disconnectFuseSeconds) || 30) * 1000;
        const lastOk = task.lastSuccessAt || task.lastPollAt || Date.now();
        if (Date.now() - lastOk >= fuseMs && task.consecutiveFailures >= 3) {
          task.status = 'FUSED_DISCONNECTED';
        } else {
          task.status = 'ERROR';
        }
      }
    } finally {
      task.isPolling = false;
      if (task.inFlightAbort === controller) {
        task.inFlightAbort = null;
      }
      if (!task.disposed) {
        if (task.reconcileQueued) {
          task.reconcileQueued = false;
          this.scheduleNextPoll(task, 150);
          return;
        }
        const baseInterval = this.getBasePollIntervalMs(task);
        const jitterMs =
          task.config.exchange === 'BINANCE' && task.config.connectionMode === 'PUBLIC_DIRECT'
            ? Math.floor(Math.random() * 2500)
            : Math.floor(Math.random() * 800);
        let nextDelay = baseInterval + jitterMs;

        if (rateLimitDelayMs > 0) {
          nextDelay = rateLimitDelayMs + 500 + Math.floor(Math.random() * 1500);
        } else if (task.consecutiveFailures > 0 && task.config.connectionMode === 'PUBLIC_DIRECT') {
          nextDelay = Math.min(
            60_000,
            baseInterval * Math.pow(2, Math.min(task.consecutiveFailures - 1, 3))
          );
        } else if (task.consecutiveFailures > 0 && task.config.connectionMode === 'HIDDEN_API') {
          nextDelay = task.wsInfo?.wsConnected
            ? PRIVATE_WS_RECONCILE_INTERVAL_MS
            : PRIVATE_REST_FALLBACK_INTERVAL_MS;
        }

        this.scheduleNextPoll(task, nextDelay);
      }
    }
  }

  /**
   * 模式 A：全局公共缓存池 + Inflight 请求合并获取公开带单员持仓
   */
  private async fetchPublicLeadPositionsPooled(
    config: ScoutMonitorTaskConfig,
    signal: AbortSignal
  ): Promise<ScoutRawPosition[]> {
    this.prunePublicCache();
    const cleanId = sanitizePortfolioId(config.leadPortfolioId, config.exchange);
    if (!cleanId) {
      throw new Error('缺少有效的带单员 ID');
    }

    const cacheKey = `${config.exchange}:${cleanId}`;
    const cached = this.publicLeadCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.positions;
    }

    if (config.exchange === 'BINANCE') {
      const cd = getBinanceRateLimitState();
      if (cd.active) {
        throw new BinanceRateLimitPollError(BINANCE_RATE_LIMIT_FRIENDLY_MSG, cd.remainingMs);
      }
    }

    let inflight = this.publicLeadInflight.get(cacheKey);
    if (!inflight) {
      inflight = (async () => {
        if (config.exchange === 'BINANCE') {
          // 币安公域直连直接走 leadTraderSearchService 全局 3.0s 串行节流队列，避免与搜索雷达/验证连接并发撞车
          return this.queryBinancePublicLeadPositions(cleanId);
        }
        await this.acquireThrottle(config.exchange);
        return this.queryOkxPublicLeadPositions(cleanId);
      })();
      this.publicLeadInflight.set(cacheKey, inflight);
    }

    try {
      const result = await inflight;
      if (signal.aborted) throw new Error('Task aborted');
      const ttlMs =
        config.exchange === 'BINANCE' ? BINANCE_PUBLIC_CACHE_TTL_MS : PUBLIC_CACHE_TTL_MS;
      this.publicLeadCache.set(cacheKey, {
        positions: result.positions,
        warning: result.warning,
        fetchedAt: Date.now(),
        expiresAt: Date.now() + ttlMs,
      });
      return result.positions;
    } finally {
      this.publicLeadInflight.delete(cacheKey);
    }
  }

  private async queryBinancePublicLeadPositions(
    portfolioId: string
  ): Promise<{ positions: ScoutRawPosition[]; warning?: string }> {
    const direct = await fetchBinancePublicLeadPositionsDirect(portfolioId, {
      throttle: true,
      mergeBySide: false,
      timeoutMs: 8000,
    });

    if (!direct.success) {
      if (direct.rateLimited || direct.code === '90801003' || direct.status === 429) {
        throw new BinanceRateLimitPollError(
          direct.error || BINANCE_RATE_LIMIT_FRIENDLY_MSG,
          direct.cooldownRemainingMs || getBinanceRateLimitState().remainingMs || 30_000
        );
      }
      throw new Error(
        direct.error ||
          `HTTP ${direct.status || 'ERR'}（阶段：拉取公开持仓）：币安公开持仓查询失败`
      );
    }

    const merged = new Map<string, ScoutRawPosition>();
    for (const item of direct.positions) {
      const symbol = normalizeSymbol(item.symbol);
      if (!symbol || !Number.isFinite(item.positionAmt) || item.positionAmt <= 0) continue;

      const key = `${symbol}_${item.positionSide}`;
      const prev = merged.get(key);
      if (!prev) {
        merged.set(key, {
          symbol,
          positionSide: item.positionSide,
          positionAmt: item.positionAmt,
          entryPrice: item.entryPrice,
          markPrice: item.markPrice,
          unRealizedProfit: item.unRealizedProfit,
          updateTime: item.updateTime,
          source: '币安公开直连',
        });
      } else {
        const nextAmt = prev.positionAmt + item.positionAmt;
        merged.set(key, {
          ...prev,
          positionAmt: nextAmt,
          entryPrice:
            nextAmt > 0
              ? (prev.entryPrice * prev.positionAmt + item.entryPrice * item.positionAmt) / nextAmt
              : item.entryPrice,
          markPrice: item.markPrice || prev.markPrice,
          unRealizedProfit: prev.unRealizedProfit + item.unRealizedProfit,
          updateTime: Math.max(prev.updateTime, item.updateTime),
        });
      }
    }

    return { positions: Array.from(merged.values()) };
  }

  private async queryOkxPublicLeadPositions(
    uniqueCode: string
  ): Promise<{ positions: ScoutRawPosition[]; warning?: string }> {
    const ctValMap = await this.getOkxCtValMap();
    const url = `https://www.okx.com/api/v5/copytrading/public-current-subpositions?instType=SWAP&uniqueCode=${encodeURIComponent(
      uniqueCode
    )}`;
    const res = await this.fetchJsonSafe(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    });

    if (res.status === 429 || String(res.data?.code) === '50011') {
      throw new Error('HTTP 429: 欧易公开接口频控 (50011)，自动退避重连');
    }
    if (!res.ok || !res.data || String(res.data.code) !== '0') {
      throw new Error(res.data?.msg || `欧易公开持仓查询失败 (HTTP ${res.status})`);
    }

    const rows: any[] = Array.isArray(res.data?.data) ? res.data.data : [];
    return { positions: this.normalizeOkxRows(rows, ctValMap, '欧易公开直连') };
  }

  /**
   * 模式 B：隐藏持仓小号只读 API（严格仅调用只读 GET 持仓与余额接口，遵循系统代理设置）
   */
  private async fetchHiddenReadOnlyPositions(
    config: ScoutMonitorTaskConfig,
    signal: AbortSignal,
    taskRef?: InternalTask
  ): Promise<ScoutRawPosition[]> {
    await this.acquireThrottle(config.exchange);
    if (config.exchange === 'BINANCE') {
      return this.queryBinanceReadOnlyPositions(config, signal, taskRef);
    }
    return this.queryOkxReadOnlyPositions(config, signal, taskRef);
  }

  private async queryBinanceReadOnlyPositions(
    config: ScoutMonitorTaskConfig,
    signal: AbortSignal,
    taskRef?: InternalTask
  ): Promise<ScoutRawPosition[]> {
    const apiKey = String(config.apiKey || '').trim();
    const apiSecret = String(config.apiSecret || '').trim();
    if (!apiKey || !apiSecret) {
      throw new Error('缺少币安小号只读 API Key / Secret');
    }

    const offset = await this.getBinanceServerOffset();
    const signQs = (qs: string) => crypto.createHmac('sha256', apiSecret).update(qs).digest('hex');

    const ts1 = Date.now() + offset - 300;
    const posQs = `timestamp=${ts1}&recvWindow=60000`;
    const posUrl = `https://fapi.binance.com/fapi/v2/positionRisk?${posQs}&signature=${signQs(posQs)}`;

    const ts2 = Date.now() + offset - 300;
    const copyQs = `timestamp=${ts2}&recvWindow=60000`;
    const copyUrl = `https://api.binance.com/sapi/v1/copyTrading/futures/userStatus?${copyQs}&signature=${signQs(
      copyQs
    )}`;

    const ts3 = Date.now() + offset - 300;
    const balQs = `timestamp=${ts3}&recvWindow=60000`;
    const balUrl = `https://fapi.binance.com/fapi/v2/balance?${balQs}&signature=${signQs(balQs)}`;

    const [posSettled, copySettled, balSettled] = await Promise.allSettled([
      privateHttpRequest(posUrl, {
        method: 'GET',
        headers: { 'X-MBX-APIKEY': apiKey },
        signal,
        timeoutMs: UPSTREAM_TIMEOUT_MS,
      }),
      privateHttpRequest(copyUrl, {
        method: 'GET',
        headers: { 'X-MBX-APIKEY': apiKey },
        signal,
        timeoutMs: UPSTREAM_TIMEOUT_MS,
      }),
      privateHttpRequest(balUrl, {
        method: 'GET',
        headers: { 'X-MBX-APIKEY': apiKey },
        signal,
        timeoutMs: 6000,
      }),
    ]);

    if (
      taskRef &&
      !taskRef.disposed &&
      balSettled.status === 'fulfilled' &&
      balSettled.value.ok &&
      Array.isArray(balSettled.value.data)
    ) {
      const usdtAsset = balSettled.value.data.find(
        (b: any) => String(b?.asset || '').toUpperCase() === 'USDT'
      );
      if (usdtAsset) {
        const avail = parseFloat(String(usdtAsset.availableBalance ?? usdtAsset.withdrawAvailable ?? ''));
        const total = parseFloat(String(usdtAsset.balance ?? ''));
        if (Number.isFinite(avail)) {
          taskRef.subAccountBalance = {
            availableUsdt: Math.round(avail * 100) / 100,
            totalWalletUsdt: Number.isFinite(total) ? Math.round(total * 100) / 100 : Math.round(avail * 100) / 100,
            updatedAt: Date.now(),
          };
        }
      }
    }

    const merged = new Map<string, ScoutRawPosition>();
    const extractItem = (item: any, source: string) => {
      if (!item || typeof item !== 'object') return;
      const symbol = normalizeSymbol(String(item.symbol || item.pair || ''));
      if (!symbol) return;
      const rawAmt = parseFloat(item.positionAmt ?? item.positionAmount ?? item.amount ?? item.qty ?? '0');
      if (!Number.isFinite(rawAmt) || Math.abs(rawAmt) <= 0) return;

      const rawSide = String(item.positionSide || item.side || 'BOTH').toUpperCase();
      const positionSide: 'LONG' | 'SHORT' =
        rawSide === 'LONG' || rawSide === 'BUY'
          ? 'LONG'
          : rawSide === 'SHORT' || rawSide === 'SELL'
            ? 'SHORT'
            : rawAmt > 0
              ? 'LONG'
              : 'SHORT';

      const entryPrice = parseFloat(item.entryPrice ?? item.avgCost ?? '0') || 0;
      const markPrice = parseFloat(item.markPrice ?? item.lastPrice ?? item.entryPrice ?? '0') || entryPrice;
      const unRealizedProfit = parseFloat(item.unRealizedProfit ?? item.unrealizedProfit ?? item.pnl ?? '0') || 0;
      const updateTime = Number(item.updateTime ?? item.time ?? Date.now()) || Date.now();
      const key = `${symbol}_${positionSide}`;

      merged.set(key, {
        symbol,
        positionSide,
        positionAmt: Math.abs(rawAmt),
        entryPrice,
        markPrice,
        unRealizedProfit,
        updateTime,
        source,
      });
    };

    let anySuccess = false;
    let firstAuthErr = '';

    if (copySettled.status === 'fulfilled' && copySettled.value.ok && copySettled.value.data) {
      const d = copySettled.value.data;
      if (typeof d.code === 'number' && d.code < 0) {
        firstAuthErr = firstAuthErr || `${d.code}: ${d.msg}`;
      } else {
        anySuccess = true;
        const lists = [d.positions, d.positionList, d.copyPositions, d.data?.positions, d.data?.copyPositions];
        for (const list of lists) {
          if (Array.isArray(list)) list.forEach((p) => extractItem(p, '币安只读SAPI'));
        }
      }
    }

    if (posSettled.status === 'fulfilled' && posSettled.value.data) {
      const pData = posSettled.value.data;
      if (Array.isArray(pData)) {
        anySuccess = true;
        pData.forEach((p) => extractItem(p, '币安只读FAPI'));
      } else if (typeof pData.code === 'number' && pData.code < 0) {
        firstAuthErr = firstAuthErr || `${pData.code}: ${pData.msg}`;
      }
    }

    if (!anySuccess) {
      throw new Error(firstAuthErr || '币安小号只读 API 持仓查询失败，请核对 Key 与 IP 白名单');
    }

    return Array.from(merged.values());
  }

  private async queryOkxReadOnlyPositions(
    config: ScoutMonitorTaskConfig,
    signal: AbortSignal,
    taskRef?: InternalTask
  ): Promise<ScoutRawPosition[]> {
    const apiKey = String(config.apiKey || '').trim();
    const apiSecret = String(config.apiSecret || '').trim();
    const passphrase = String(config.passphrase || '').trim();
    if (!apiKey || !apiSecret || !passphrase) {
      throw new Error('缺少欧易小号只读 API Key / Secret / Passphrase');
    }

    const ctValMap = await this.getOkxCtValMap();

    const fetchSigned = async (requestPath: string) => {
      const timestamp = new Date().toISOString();
      const sign = crypto
        .createHmac('sha256', apiSecret)
        .update(`${timestamp}GET${requestPath}`)
        .digest('base64');
      return privateHttpRequest(`https://www.okx.com${requestPath}`, {
        method: 'GET',
        headers: {
          'OK-ACCESS-KEY': apiKey,
          'OK-ACCESS-SIGN': sign,
          'OK-ACCESS-TIMESTAMP': timestamp,
          'OK-ACCESS-PASSPHRASE': passphrase,
          'Content-Type': 'application/json',
        },
        signal,
        timeoutMs: UPSTREAM_TIMEOUT_MS,
      });
    };

    const accRes = await fetchSigned('/api/v5/account/positions?instType=SWAP');
    await sleep(120);
    if (signal.aborted) throw new Error('Task aborted');
    const subRes = await fetchSigned('/api/v5/copytrading/current-subpositions?subPosType=copy');

    if (taskRef && !taskRef.disposed) {
      try {
        await sleep(80);
        if (!signal.aborted) {
          const balRes = await fetchSigned('/api/v5/account/balance?ccy=USDT');
          if (balRes.ok && String(balRes.data?.code) === '0' && Array.isArray(balRes.data?.data) && balRes.data.data[0]) {
            const acct = balRes.data.data[0];
            const details: any[] = Array.isArray(acct.details) ? acct.details : [];
            const usdtDetail = details.find((d) => String(d?.ccy || '').toUpperCase() === 'USDT');
            const availRaw = parseFloat(String(usdtDetail?.availBal ?? usdtDetail?.availEq ?? acct.totalEq ?? ''));
            const totalRaw = parseFloat(String(usdtDetail?.eq ?? acct.totalEq ?? availRaw));
            if (Number.isFinite(availRaw)) {
              taskRef.subAccountBalance = {
                availableUsdt: Math.round(availRaw * 100) / 100,
                totalWalletUsdt: Number.isFinite(totalRaw) ? Math.round(totalRaw * 100) / 100 : Math.round(availRaw * 100) / 100,
                updatedAt: Date.now(),
              };
            }
          }
        }
      } catch {}
    }

    const accOk = accRes.ok && String(accRes.data?.code) === '0';
    const subOk = subRes.ok && String(subRes.data?.code) === '0';

    if (!accOk && !subOk) {
      if (accRes.status === 429 || subRes.status === 429 || String(accRes.data?.code) === '50011') {
        throw new Error('HTTP 429: 欧易小号只读接口限流 (50011)，自动退避重试');
      }
      throw new Error(accRes.data?.msg || subRes.data?.msg || '欧易小号只读 API 查询失败');
    }

    const rows: any[] = [];
    if (accOk && Array.isArray(accRes.data?.data)) rows.push(...accRes.data.data);
    if (subOk && Array.isArray(subRes.data?.data)) rows.push(...subRes.data.data);

    return this.normalizeOkxRows(rows, ctValMap, '欧易小号只读API');
  }

  private normalizeOkxRows(
    rows: any[],
    ctValMap: Map<string, number>,
    sourceLabel: string
  ): ScoutRawPosition[] {
    const merged = new Map<string, ScoutRawPosition>();
    for (const item of rows) {
      if (!item || typeof item !== 'object') continue;
      const instId = String(item.instId || '').toUpperCase();
      if (!instId.includes('-USDT')) continue;

      const rawPos = parseFloat(item.subPos || item.availSubPos || item.pos || '0');
      if (!Number.isFinite(rawPos) || Math.abs(rawPos) <= 0) continue;

      const rawBase = instId.split('-')[0];
      const cleanSymbol = OKX_1000_BASES.has(rawBase) ? `1000${rawBase}USDT` : `${rawBase}USDT`;
      const isMapped1000 = !instId.startsWith('1000') && cleanSymbol.startsWith('1000');
      const scaleFactor = isMapped1000 ? 1000 : 1;
      const ctVal = ctValMap.get(instId) || ctValMap.get(`${instId}-SWAP`) || 1;

      const rawSide = String(item.posSide || 'net').toLowerCase();
      const positionSide: 'LONG' | 'SHORT' =
        rawSide === 'long'
          ? 'LONG'
          : rawSide === 'short'
            ? 'SHORT'
            : rawPos > 0
              ? 'LONG'
              : 'SHORT';

      const rawEntry = parseFloat(item.openAvgPx || item.avgPx || '0') || 0;
      const rawMark = parseFloat(item.markPx || item.last || item.openAvgPx || item.avgPx || '0') || rawEntry;
      const entryPrice = rawEntry * scaleFactor;
      const markPrice = rawMark * scaleFactor;
      const qty = (Math.abs(rawPos) * ctVal) / scaleFactor;
      const unRealizedProfit = parseFloat(item.upl || item.pnl || '0') || 0;
      const updateTime = Number(item.uTime || item.cTime || Date.now()) || Date.now();
      const key = `${cleanSymbol}_${positionSide}`;

      const prev = merged.get(key);
      if (!prev) {
        merged.set(key, {
          symbol: cleanSymbol,
          positionSide,
          positionAmt: qty,
          entryPrice,
          markPrice,
          unRealizedProfit,
          updateTime,
          source: sourceLabel,
        });
      } else {
        const nextAmt = prev.positionAmt + qty;
        merged.set(key, {
          ...prev,
          positionAmt: nextAmt,
          entryPrice: nextAmt > 0 ? (prev.entryPrice * prev.positionAmt + entryPrice * qty) / nextAmt : entryPrice,
          markPrice: markPrice || prev.markPrice,
          unRealizedProfit: prev.unRealizedProfit + unRealizedProfit,
          updateTime: Math.max(prev.updateTime, updateTime),
        });
      }
    }
    return Array.from(merged.values());
  }

  /**
   * 私有 WS 毫秒级推送接入 + 400ms 微防抖合并
   */
  private handlePrivateWsDeltas(task: InternalTask, deltas: PrivateWsPositionDelta[]): void {
    if (task.disposed) return;
    const now = Date.now();
    task.lastSuccessAt = now;
    task.lastHeartbeatAt = now;
    task.consecutiveFailures = 0;
    task.lastError = undefined;
    task.status = 'RUNNING';

    // 若冷启动基线尚未初始化，先触发一次全量 REST 校准，避免把老仓位误判为新开仓
    if (!task.baselineInitialized) {
      if (!task.isPolling) {
        void this.runPollCycle(task);
      } else {
        task.reconcileQueued = true;
      }
      return;
    }

    for (const delta of deltas) {
      const targetKeys: string[] = [];
      if (delta.isOneWayZero) {
        for (const side of ['LONG', 'SHORT'] as const) {
          const k = `${delta.symbol}_${side}`;
          if (task.lastSnapshot.has(k) || task.wsDeltaBuffer.has(k)) {
            targetKeys.push(k);
          }
        }
      } else {
        targetKeys.push(delta.key);
      }

      for (const k of targetKeys) {
        // 清理该币种的订单成交补充校验定时器（持仓推送已到达）
        const fillTimer = task.orderFillVerifyTimers.get(delta.symbol);
        if (fillTimer) {
          clearTimeout(fillTimer);
          task.orderFillVerifyTimers.delete(delta.symbol);
        }

        const isZero = delta.positionAmt <= 0;
        if (!isZero) {
          const pendingVerify = task.pendingRestCloseVerify.get(k);
          if (pendingVerify) {
            clearTimeout(pendingVerify);
            task.pendingRestCloseVerify.delete(k);
          }
        }

        const side: 'LONG' | 'SHORT' = k.endsWith('_SHORT') ? 'SHORT' : 'LONG';
        const bufferedPos: ScoutRawPosition | null = isZero
          ? null
          : {
              symbol: delta.symbol,
              positionSide: side,
              positionAmt: delta.positionAmt,
              entryPrice: delta.entryPrice,
              markPrice: delta.markPrice || delta.entryPrice,
              unRealizedProfit: delta.unRealizedProfit,
              updateTime: delta.updateTime || now,
              source: delta.source,
            };

        task.wsDeltaBuffer.set(k, {
          key: k,
          pos: bufferedPos,
          updatedAt: now,
        });

        const existingTimer = task.wsMicroDebounceTimers.get(k);
        if (existingTimer) {
          clearTimeout(existingTimer);
        }

        const timer = setTimeout(() => {
          task.wsMicroDebounceTimers.delete(k);
          this.flushWsBufferedDelta(task, k);
        }, WS_MICRO_DEBOUNCE_MS);
        task.wsMicroDebounceTimers.set(k, timer);
      }
    }
  }

  private flushWsBufferedDelta(task: InternalTask, key: string): void {
    if (task.disposed) return;
    const buffered = task.wsDeltaBuffer.get(key);
    task.wsDeltaBuffer.delete(key);
    if (!buffered) return;

    const pendingVerify = task.pendingRestCloseVerify.get(key);
    if (pendingVerify) {
      clearTimeout(pendingVerify);
      task.pendingRestCloseVerify.delete(key);
    }

    const prev = task.lastSnapshot.get(key);
    const prevQty = prev?.positionAmt || 0;

    if (!buffered.pos) {
      // WS 明确推回仓位归零 -> 直接放行 CLOSE（无需 1.5s 二次 REST 延时）
      if (prev) {
        task.lastSnapshot.delete(key);
        const closePos: ScoutRawPosition = {
          ...prev,
          positionAmt: 0,
          updateTime: Date.now(),
          source: '私有WS平仓确认',
        };
        this.handleDetectedCandidate(task, key, 'CLOSE', prevQty, closePos);
      }
      return;
    }

    const curr = buffered.pos;
    let action: ScoutSignalAction | null = null;
    if (!prev) {
      action = 'OPEN';
    } else if (curr.positionAmt > prev.positionAmt * 1.005) {
      action = 'ADD';
    } else if (curr.positionAmt < prev.positionAmt * 0.995) {
      action = 'REDUCE';
    }

    // 保留已有 markPrice 若 WS 推送未携带 markPrice
    const mergedCurr: ScoutRawPosition = {
      ...curr,
      markPrice: curr.markPrice > 0 ? curr.markPrice : prev?.markPrice || curr.entryPrice,
    };
    task.lastSnapshot.set(key, mergedCurr);

    if (action) {
      this.handleDetectedCandidate(task, key, action, prevQty, mergedCurr);
    }
  }

  private handlePrivateWsOrderFillHint(
    task: InternalTask,
    hint: { symbol: string; positionSide?: 'LONG' | 'SHORT'; timestamp: number }
  ): void {
    if (task.disposed || !task.baselineInitialized) return;
    const prevTimer = task.orderFillVerifyTimers.get(hint.symbol);
    if (prevTimer) {
      clearTimeout(prevTimer);
    }
    // 若 650ms 内未收到对应持仓变化推送，触发一次快速 REST 对账防止遗漏成交
    const timer = setTimeout(() => {
      task.orderFillVerifyTimers.delete(hint.symbol);
      if (task.disposed) return;
      if (!task.isPolling) {
        void this.runPollCycle(task);
      } else {
        task.reconcileQueued = true;
      }
    }, 650);
    task.orderFillVerifyTimers.set(hint.symbol, timer);
  }

  /**
   * 兜底 REST 检测到持仓归零时的 1.5 秒二次复核防误平仓机制
   */
  private scheduleRestCloseDoubleCheck(
    task: InternalTask,
    key: string,
    prevPos: ScoutRawPosition
  ): void {
    if (task.disposed || task.pendingRestCloseVerify.has(key)) return;

    const timer = setTimeout(() => {
      task.pendingRestCloseVerify.delete(key);
      if (task.disposed) return;
      if (!task.lastSnapshot.has(key)) return;

      void (async () => {
        const controller = new AbortController();
        try {
          const freshPositions = await this.fetchHiddenReadOnlyPositions(
            task.config,
            controller.signal,
            task
          );
          if (task.disposed || !task.lastSnapshot.has(key)) return;

          const found = freshPositions.find(
            (p) => `${p.symbol}_${p.positionSide}` === key && p.positionAmt > 0
          );
          if (found) {
            // 二次复核发现仓位依然存在 -> 拦截误平仓，回填实时快照
            task.lastSnapshot.set(key, found);
            return;
          }

          // 连续两次 REST 确认归零 -> 正式删除快照并触发 CLOSE 平仓信号
          task.lastSnapshot.delete(key);
          const closePos: ScoutRawPosition = {
            ...prevPos,
            positionAmt: 0,
            updateTime: Date.now(),
            source: 'REST二次复核确认平仓',
          };
          this.handleDetectedCandidate(task, key, 'CLOSE', prevPos.positionAmt, closePos);
        } catch {
          // 二次复核请求异常或超时：严禁清空 lastSnapshot，杜绝误平仓
        }
      })();
    }, REST_CLOSE_DOUBLE_CONFIRM_MS);

    task.pendingRestCloseVerify.set(key, timer);
  }

  /**
   * 核心快照 Diff 与信号过滤管线：
   * 1. 冷启动历史老仓位免疫
   * 2. N 秒防抖确认（拦截秒开秒平毛刺）
   * 3. 兜底 REST 归零 1.5s 二次复核（HIDDEN_API 模式）
   * 4. 开/加/平仓开关 + 方向 + 黑白名单过滤 + 最大滑点校验
   */
  public processPositionsSnapshot(
    task: InternalTask,
    currentPositions: ScoutRawPosition[],
    sourceMode: 'PUBLIC' | 'REST_RECONCILE' = 'PUBLIC'
  ): void {
    const currMap = new Map<string, ScoutRawPosition>();
    for (const pos of currentPositions) {
      currMap.set(`${pos.symbol}_${pos.positionSide}`, pos);
    }

    // 1. 首次冷启动快照：忽略历史老仓位
    if (!task.baselineInitialized) {
      task.baselineInitialized = true;
      if (task.config.ignoreHistoricalPositions) {
        task.lastSnapshot = currMap;
        task.baselineCount = currMap.size;
        if (currMap.size > 0) {
          task.filterStats.historicalIgnored += currMap.size;
          this.appendFilterLog(task, {
            symbol: 'BASELINE',
            action: 'COLD_START',
            outcome: 'IGNORED_BASELINE',
            detail: `已免疫 ${currMap.size} 个启动前历史老仓位，仅跟踪之后的新增信号`,
          });
        }
        return;
      }
      // 若用户显式关闭“忽略历史老仓位”，则视为全部从 0 新开
      task.lastSnapshot = new Map();
      task.baselineCount = 0;
    }

    const prevMap = task.lastSnapshot;
    const allKeys = new Set<string>([...prevMap.keys(), ...currMap.keys()]);
    const nextSnapshot = new Map<string, ScoutRawPosition>(currMap);

    for (const key of allKeys) {
      const prev = prevMap.get(key);
      const curr = currMap.get(key);

      // 若该币种正在 WS 400ms 微防抖聚合中，保留 prev 交由 flushWsBufferedDelta 统一裁决
      if (sourceMode === 'REST_RECONCILE' && task.wsDeltaBuffer.has(key)) {
        if (prev) nextSnapshot.set(key, prev);
        else nextSnapshot.delete(key);
        continue;
      }

      if (curr) {
        const pendingVerify = task.pendingRestCloseVerify.get(key);
        if (pendingVerify) {
          clearTimeout(pendingVerify);
          task.pendingRestCloseVerify.delete(key);
        }
      }

      let action: ScoutSignalAction | null = null;
      let latestPos: ScoutRawPosition | null = null;
      const prevQty = prev?.positionAmt || 0;

      if (!prev && curr) {
        action = 'OPEN';
        latestPos = curr;
      } else if (prev && !curr) {
        if (sourceMode === 'REST_RECONCILE') {
          // 防误平仓双确认锁：仅由 REST 对账发现归零时，先保留快照并延迟 1.5s 二次 REST 复核
          nextSnapshot.set(key, prev);
          this.scheduleRestCloseDoubleCheck(task, key, prev);
          continue;
        }
        action = 'CLOSE';
        latestPos = { ...prev, positionAmt: 0, updateTime: Date.now() };
      } else if (prev && curr) {
        if (curr.positionAmt > prev.positionAmt * 1.005) {
          action = 'ADD';
          latestPos = curr;
        } else if (curr.positionAmt < prev.positionAmt * 0.995) {
          action = 'REDUCE';
          latestPos = curr;
        }
      }

      if (!action || !latestPos) continue;

      this.handleDetectedCandidate(task, key, action, prevQty, latestPos);
    }

    task.lastSnapshot = nextSnapshot;
  }

  private handleDetectedCandidate(
    task: InternalTask,
    key: string,
    action: ScoutSignalAction,
    prevQty: number,
    latestPos: ScoutRawPosition
  ): void {
    const debounceSec = Math.max(0, Number(task.config.debounceSeconds) || 0);
    const existingPending = task.pendingSignals.get(key);

    // 若防抖窗口内出现反向回滚（如 OPEN 后立刻 CLOSE），说明是秒开秒平毛刺 -> 直接取消！
    if (existingPending) {
      const revertedToBaseline =
        (existingPending.action === 'OPEN' && action === 'CLOSE') ||
        (existingPending.action === 'CLOSE' && action === 'OPEN') ||
        (existingPending.action === 'ADD' &&
          (action === 'REDUCE' || action === 'CLOSE') &&
          latestPos.positionAmt <= existingPending.baselinePrevQty * 1.005);

      if (revertedToBaseline) {
        clearTimeout(existingPending.timer);
        task.pendingSignals.delete(key);
        task.filterStats.debouncedCancelled += 1;
        this.appendFilterLog(task, {
          symbol: latestPos.symbol,
          action: `${existingPending.action}→${action}`,
          outcome: 'DEBOUNCED_CANCELLED',
          detail: `${debounceSec}秒防抖拦截到秒开秒平/瞬时回撤毛刺，已自动丢弃`,
        });
        return;
      }

      // 更新未过期防抖候选的最新快照
      existingPending.latestPos = latestPos;
      return;
    }

    if (debounceSec === 0) {
      this.evaluateAndEmitSignal(task, action, prevQty, latestPos);
      return;
    }

    const timer = setTimeout(() => {
      const pending = task.pendingSignals.get(key);
      if (!pending) return;
      task.pendingSignals.delete(key);
      if (task.disposed) return;

      // 防抖倒计时结束时，用最新一次轮询快照核对仓位变化依然成立
      const currentSnapshotPos = task.lastSnapshot.get(key);
      const currAmt = currentSnapshotPos?.positionAmt || 0;
      if (
        (pending.action === 'OPEN' && currAmt <= 0) ||
        (pending.action === 'CLOSE' && currAmt > 0) ||
        (pending.action === 'ADD' && currAmt <= pending.baselinePrevQty * 1.005)
      ) {
        task.filterStats.debouncedCancelled += 1;
        this.appendFilterLog(task, {
          symbol: pending.symbol,
          action: pending.action,
          outcome: 'DEBOUNCED_CANCELLED',
          detail: `防抖窗口结束核验发现仓位已回退，取消发单`,
        });
        return;
      }

      const confirmedPos = currentSnapshotPos || pending.latestPos;
      this.evaluateAndEmitSignal(task, pending.action, pending.baselinePrevQty, confirmedPos);
    }, debounceSec * 1000);

    task.pendingSignals.set(key, {
      key,
      action,
      symbol: latestPos.symbol,
      positionSide: latestPos.positionSide,
      baselinePrevQty: prevQty,
      latestPos,
      firstDetectedAt: Date.now(),
      timer,
    });
  }

  private evaluateAndEmitSignal(
    task: InternalTask,
    action: ScoutSignalAction,
    prevQty: number,
    pos: ScoutRawPosition
  ): void {
    const cfg = task.config;
    const symbol = pos.symbol;

    // 0. 授权到期硬性拦截：严禁发出任何新开仓或加仓信号，仅允许已存在实盘仓位的平仓/减仓通道
    const liveLicense = getScoutLicenseStatus();
    if (ENABLE_COMMERCIAL_LIMIT && (liveLicense.isExpired || this.isExpiryLocked)) {
      if (action === 'OPEN' || action === 'ADD') {
        task.filterStats.directionOrSymbolFiltered += 1;
        this.appendFilterLog(task, {
          symbol,
          action,
          outcome: 'RULE_FILTERED',
          detail: '授权已到期，已拦截新开仓/加仓信号（存量仓位平仓与防爆仓保护不受影响）',
        });
        return;
      }
    }

    // 1. 开/加/平仓事件开关校验
    if (action === 'OPEN' && !cfg.followOpen) {
      task.filterStats.directionOrSymbolFiltered += 1;
      return;
    }
    if (action === 'ADD' && (!cfg.followAdd || cfg.onlyFirstEntryPerSymbol)) {
      task.filterStats.directionOrSymbolFiltered += 1;
      this.appendFilterLog(task, {
        symbol,
        action,
        outcome: 'RULE_FILTERED',
        detail: '已开启“仅跟首单/关闭跟随加仓”，跳过加仓信号',
      });
      return;
    }
    if ((action === 'CLOSE' || action === 'REDUCE') && !cfg.followClose && cfg.exitStrategy === 'STRICT_FOLLOW') {
      // STRICT_FOLLOW 下若主动关闭跟随平仓则跳过
      task.filterStats.directionOrSymbolFiltered += 1;
      return;
    }
    if ((action === 'CLOSE' || action === 'REDUCE') && !cfg.followClose && cfg.exitStrategy === 'ASYMMETRIC_RESCUE') {
      // 若用户明确关闭“跟随平仓”，则交给移动止盈/止损处理，不透传 CLOSE
      task.filterStats.directionOrSymbolFiltered += 1;
      return;
    }

    // 2. 方向过滤
    if (cfg.directionFilter !== 'BOTH' && pos.positionSide !== cfg.directionFilter) {
      task.filterStats.directionOrSymbolFiltered += 1;
      this.appendFilterLog(task, {
        symbol,
        action,
        outcome: 'RULE_FILTERED',
        detail: `方向过滤 (${cfg.directionFilter}) 屏蔽 ${pos.positionSide} 信号`,
      });
      return;
    }

    // 3. 黑名单 & 白名单过滤
    if (cfg.symbolBlacklist.includes(symbol)) {
      task.filterStats.directionOrSymbolFiltered += 1;
      this.appendFilterLog(task, {
        symbol,
        action,
        outcome: 'RULE_FILTERED',
        detail: `币种 ${symbol} 在全局黑名单中，已屏蔽`,
      });
      return;
    }
    if (cfg.symbolAllowlist.length > 0 && !cfg.symbolAllowlist.includes(symbol)) {
      task.filterStats.directionOrSymbolFiltered += 1;
      this.appendFilterLog(task, {
        symbol,
        action,
        outcome: 'RULE_FILTERED',
        detail: `币种 ${symbol} 不在白名单中，已屏蔽`,
      });
      return;
    }

    // 4. 最大允许价格偏离滑点校验（开仓/加仓）
    const signalPrice = pos.entryPrice > 0 ? pos.entryPrice : pos.markPrice;
    const marketPrice = this.priceLookup(symbol) || pos.markPrice || signalPrice;
    const slippagePct =
      signalPrice > 0 && marketPrice > 0
        ? (Math.abs(marketPrice - signalPrice) / signalPrice) * 100
        : 0;

    if ((action === 'OPEN' || action === 'ADD') && cfg.maxSlippagePct > 0 && slippagePct > cfg.maxSlippagePct) {
      task.filterStats.slippageRejected += 1;
      this.appendFilterLog(task, {
        symbol,
        action,
        outcome: 'SLIPPAGE_REJECTED',
        detail: `盘口价 ${marketPrice.toFixed(4)} 偏离信号价 ${signalPrice.toFixed(4)} 达 ${slippagePct.toFixed(
          2
        )}%，超过阈值 ${cfg.maxSlippagePct}% 已拦截`,
      });
      return;
    }

    const nextQty = pos.positionAmt;
    const deltaQty =
      action === 'OPEN'
        ? nextQty
        : action === 'CLOSE'
          ? prevQty
          : Math.abs(nextQty - prevQty);
    const refPrice = marketPrice || signalPrice || 0;
    const notionalChangeUsdt = deltaQty * refPrice;

    const now = Date.now();
    const signalPayload: ScoutFilteredSignal = {
      signalId: `SIG_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      scoutId: cfg.scoutId,
      scoutName: cfg.scoutName,
      traderId: cfg.leadPortfolioId || undefined,
      runMode: cfg.runMode,
      exchange: cfg.exchange,
      connectionMode: cfg.connectionMode,
      action,
      symbol,
      positionSide: pos.positionSide,
      deltaQty,
      prevQty,
      nextQty,
      signalPrice: signalPrice || refPrice,
      currentMarketPrice: refPrice,
      slippagePct: Number(slippagePct.toFixed(4)),
      notionalChangeUsdt,
      detectedAt: now,
      timestamp: now,
    };

    task.filterStats.emittedSignals += 1;
    this.appendFilterLog(task, {
      symbol,
      action,
      outcome: 'EMITTED',
      detail: `${pos.positionSide} 信号通过全部过滤管线 (偏离 ${slippagePct.toFixed(2)}%)，已投递至${
        cfg.runMode === 'SIMULATION' ? '高仿真沙盒' : '实盘通道'
      }`,
    });

    this.emitSignal(signalPayload, cfg);
  }

  public getMonitorState(): ScoutMonitorSnapshot {
    const license = getScoutLicenseStatus();
    let activeSimCount = 0;
    let activeLiveCount = 0;
    let activeHiddenReadOnlyCount = 0;

    const tasks: ScoutTaskRuntimeStatus[] = [];
    for (const task of this.tasks.values()) {
      const isRunning = !task.disposed && (task.status === 'RUNNING' || task.status === 'CONNECTING' || task.status === 'ERROR' || task.status === 'FUSED_DISCONNECTED');
      if (isRunning) {
        if (task.config.runMode === 'LIVE') activeLiveCount++;
        else activeSimCount++;
        if (task.config.connectionMode === 'HIDDEN_API') activeHiddenReadOnlyCount++;
      }

      const isRateLimited =
        task.status === 'ERROR' && task.lastError === BINANCE_RATE_LIMIT_FRIENDLY_MSG;
      const rateLimitState = isRateLimited ? getBinanceRateLimitState() : null;

      let channelMode: ScoutTaskRuntimeStatus['channelMode'] = 'PUBLIC_POLL';
      let channelStatusLabel = '公域直连轮询';
      let channelErrorDetail: string | undefined;

      if (task.config.connectionMode === 'HIDDEN_API') {
        const wsState: PrivateWsChannelState = task.wsInfo?.channelState || 'REST_FALLBACK';
        if (wsState === 'WS_CONNECTED') {
          channelMode = 'WS_PUSH';
          channelStatusLabel = '🟢 WS 毫秒推送中';
        } else if (
          wsState === 'AUTH_OR_NET_ERROR' ||
          ((task.status === 'ERROR' || task.status === 'FUSED_DISCONNECTED') &&
            task.consecutiveFailures > 0)
        ) {
          channelMode = 'AUTH_ERROR';
          channelStatusLabel = '🔴 只读 API 鉴权或网络异常';
          channelErrorDetail = task.wsInfo?.errorDetail || task.lastError;
        } else {
          channelMode = 'REST_FALLBACK';
          channelStatusLabel = '🟡 REST 兜底/重连对账中';
          channelErrorDetail = task.wsInfo?.errorDetail || task.lastError;
        }
      }

      const availableUsdt =
        task.subAccountBalance && task.subAccountBalance.availableUsdt !== null
          ? task.subAccountBalance.availableUsdt
          : null;
      const lowBalanceWarning =
        task.config.connectionMode === 'HIDDEN_API' &&
        availableUsdt !== null &&
        availableUsdt < LOW_BALANCE_WARNING_USDT;

      tasks.push({
        scoutId: task.config.scoutId,
        scoutName: task.config.scoutName,
        runMode: task.config.runMode,
        exchange: task.config.exchange,
        connectionMode: task.config.connectionMode,
        leadPortfolioId: sanitizePortfolioId(task.config.leadPortfolioId, task.config.exchange) || undefined,
        status: task.status,
        lastPollAt: task.lastPollAt,
        lastSuccessAt: task.lastSuccessAt,
        lastHeartbeatAt: task.lastHeartbeatAt,
        consecutiveFailures: task.consecutiveFailures,
        lastError: task.lastError,
        ...(isRateLimited
          ? {
              rateLimited: true,
              cooldownRemainingMs: rateLimitState?.remainingMs ?? 0,
            }
          : {}),
        channelMode,
        channelStatusLabel,
        wsConnected: Boolean(task.wsInfo?.wsConnected),
        lastWsHeartbeatAt: task.wsInfo?.lastWsHeartbeatAt,
        lastReconcileAt: task.lastReconcileAt,
        ...(channelErrorDetail ? { channelErrorDetail } : {}),
        ...(task.config.connectionMode === 'HIDDEN_API'
          ? {
              subAccountAvailableUsdt: availableUsdt,
              lowBalanceWarning,
            }
          : {}),
        baselineInitialized: task.baselineInitialized,
        baselineCount: task.baselineCount,
        activeTrackedCount: task.lastSnapshot.size,
        pendingDebounceCount: task.pendingSignals.size + task.wsMicroDebounceTimers.size,
        detectedPositions: Array.from(task.lastSnapshot.values()),
        filterStats: { ...task.filterStats },
        recentFilterLogs: [...task.recentFilterLogs],
      });
    }

    return {
      updatedAt: Date.now(),
      license: {
        tier: license.tier,
        tierName: license.tierName,
        isExpired: license.isExpired,
        maxSimScouts: license.maxSimScouts,
        maxLiveScouts: license.maxLiveScouts,
        maxHiddenReadOnlyScouts: license.maxHiddenReadOnlyScouts,
        antiLiqEnabled: license.antiLiqEnabled,
      },
      quotaUsage: {
        activeSimCount,
        activeLiveCount,
        activeHiddenReadOnlyCount,
      },
      publicCacheSize: this.publicLeadCache.size,
      tasks,
      rejectedTasks: [...this.rejectedTasks],
    };
  }
}

export const scoutSignalMonitor = new ScoutSignalMonitor();
