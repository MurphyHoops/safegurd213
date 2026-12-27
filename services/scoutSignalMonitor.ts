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
  fetchBinanceLeadPortfolioDetailDirect,
  fetchBinancePublicLeadPositionsDirect,
  getBinancePositionRateLimitState,
} from './leadTraderSearchService';
import {
  getSafeProxyHost,
  PrivateAccountBalance,
  privateHttpRequest,
  PrivateWsChannelState,
  PrivateWsPositionDelta,
  PrivateWsRuntimeInfo,
  resolveOkxExpectedEgressIp,
  scoutPrivateWsManager,
} from './scoutPrivateWsManager';
import {
  mergeMaskedLeadWithFollowerPlaintext,
  probeOkxFollowerPlaintextPositions,
} from './okxFollowerPlaintextResolver';
import {
  formatOkxIpWhitelistMessage,
  isOkxIpWhitelistError,
} from '../utils/okxIpWhitelist';
import type { UnifiedRealtimeEvent } from '../src/realtime/realtimeWsTypes';
import {
  scoutAccountLedger,
  type ScoutAccountRecordExchange,
  type ScoutAccountTradeRecord,
  type ScoutWalletScope,
} from './scoutAccountLedger';
import {
  buildScoutSymbolIsolationKey,
  detectPrivateLeadTarget,
  getEffectiveSameSymbolMode,
  getEffectiveScoutCooperationMode,
  parseScoutTargetKey,
  type SameSymbolMultiTraderMode,
  type ScoutCooperationMode,
} from '../src/copySignal/copySignalTypes';

export type ScoutConnectionMode = 'PUBLIC_DIRECT' | 'HIDDEN_API';
export type ScoutRunMode = 'SIMULATION' | 'LIVE';
export type ScoutSourceExchange = 'OKX' | 'BINANCE';
export type ScoutSignalAction = 'OPEN' | 'ADD' | 'REDUCE' | 'CLOSE';
export type ScoutDirectionFilter = 'BOTH' | 'LONG' | 'SHORT';
export type ScoutExitStrategyMode = 'ASYMMETRIC_RESCUE' | 'STRICT_FOLLOW' | 'RESCUE_ONLY';
export type ScoutSizingMode = 'FIXED_NOTIONAL' | 'MIRROR_1_TO_1' | 'PROPORTIONAL';

export interface ScoutRawPosition {
  symbol: string;
  instId?: string;
  positionSide: 'LONG' | 'SHORT';
  positionAmt: number;
  contracts?: number;
  entryPrice: number;
  markPrice: number;
  unRealizedProfit: number;
  leverage?: number;
  marginMode?: 'CROSS' | 'ISOLATED';
  marginUsdt?: number;
  notionalUsdt?: number;
  liquidationPrice?: number;
  openTime?: number;
  updateTime: number;
  source?: string;
  isHistorical?: boolean;
  isPrivacyMasked?: boolean;
  plaintextRestoredFrom?: string;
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
  isPrivate?: boolean;
  inviteCode?: string;
  privateDetectReason?: string;
  // 模式 B 隐藏持仓仅用只读 API（绝不在响应中回传密钥）
  apiKey?: string;
  apiSecret?: string;
  passphrase?: string;
  // 可选：按侦察兵节点指定代理 URL（用于分散公域持仓探测出口 IP，缓解 90801003）
  proxyUrl?: string;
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
  oldPositionBetterPriceOnly?: boolean;
  addPositionPolicy: 'SYNC_ADD' | 'FIRST_ENTRY_ONLY';
  signalTimeoutSeconds: number;
  maxSlippagePct: number;
  orderType: 'MARKET' | 'LIMIT';
  marginMode: 'CROSS' | 'ISOLATED';
  positionMode: 'HEDGE';
  scoutCooperationMode?: ScoutCooperationMode;
  lockedMultiScoutId?: string | null;
  lockedMultiScoutLabel?: string;
  scoutTargetCounts?: Record<string, number>;
  scoutSameSymbolModes?: Record<string, SameSymbolMultiTraderMode>;
  scoutTargetMetaMap?: Record<
    string,
    {
      parentScoutId: string;
      traderId: string;
      traderNickname?: string;
      exchange: 'BINANCE' | 'OKX';
      status: 'ACTIVE' | 'PAUSED' | 'DRAINING_CLOSE_ONLY';
      isPositionPublic?: boolean;
      isPrivate?: boolean;
      inviteCode?: string;
      privateDetectReason?: string;
    }
  >;
}

export const DEFAULT_MAIN_CONTROL_PAYLOAD: MainAccountControlPayload = {
  bufferMode: 'PERCENT',
  bufferValue: 30,
  maxTotalSymbols: 6,
  maxSingleSymbolCapitalUsdt: 1000,
  conflictMode: 'FIRST_EXCLUSIVE',
  reverseSignalPolicy: 'ALLOW_HEDGE',
  initialPositionPolicy: 'IGNORE_OLD',
  oldPositionBetterPriceOnly: false,
  addPositionPolicy: 'FIRST_ENTRY_ONLY',
  signalTimeoutSeconds: 5,
  maxSlippagePct: 0.5,
  orderType: 'MARKET',
  marginMode: 'CROSS',
  positionMode: 'HEDGE',
  scoutCooperationMode: 'SINGLE_TRADER_MULTI_SCOUT',
};

export interface ScoutFilteredSignal {
  signalId: string;
  scoutId: string;
  parentScoutId?: string;
  scoutName: string;
  traderId?: string;
  traderNickname?: string;
  isolationKey?: string;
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

export type ScoutSignalSourceTier = 'PUBLIC_LEAD_DIRECT' | 'FOLLOWER_API' | 'UNREADABLE';

export interface ScoutTaskRuntimeStatus {
  scoutId: string;
  parentScoutId?: string;
  scoutName: string;
  runMode: ScoutRunMode;
  exchange: ScoutSourceExchange;
  connectionMode: ScoutConnectionMode;
  signalSourceTier?: ScoutSignalSourceTier;
  positionReadable?: boolean;
  positionUnreadableReason?: string;
  leadPortfolioId?: string;
  boundTraderNickname?: string;
  targetStatus?: string;
  isPrivate?: boolean;
  inviteCode?: string;
  privateDetectReason?: string;
  privateRestricted?: boolean;
  privateAppFollowUnverified?: boolean;
  status: 'IDLE' | 'CONNECTING' | 'RUNNING' | 'FUSED_DISCONNECTED' | 'PAUSED' | 'ERROR';
  lastPollAt?: number;
  lastSuccessAt?: number;
  lastHeartbeatAt?: number;
  consecutiveFailures: number;
  lastError?: string;
  rateLimited?: boolean;
  cooldownRemainingMs?: number;
  fallbackRateLimited?: boolean;
  fallbackCooldownRemainingMs?: number;
  fallbackErrorDetail?: string;
  // 双引擎通道状态与小号可用余额预警（仅 HIDDEN_API 生效）
  channelMode?: 'WS_PUSH' | 'REST_FALLBACK' | 'AUTH_ERROR' | 'PUBLIC_POLL';
  channelStatusLabel?: string;
  wsConnected?: boolean;
  wsSubscribedChannels?: string[];
  wsEndpoint?: string;
  wsReconnectAttempts?: number;
  lastWsHeartbeatAt?: number;
  lastWsEventAt?: number;
  lastReconcileAt?: number;
  channelErrorDetail?: string;
  binanceCopyWalletOnly?: boolean;
  binanceCopyWalletUsdt?: number | null;
  binanceCopyWalletError?: string;
  binanceSapiStatusNote?: string;
  subAccountAvailableUsdt?: number | null;
  subAccountTotalUsdt?: number | null;
  subAccountFundingUsdt?: number | null;
  subAccountUsedMarginUsdt?: number | null;
  subAccountBalanceError?: string;
  lowBalanceWarning?: boolean;
  lastProbeTrace?: string[];
  lastProbeAt?: number;
  okx59263FallbackActive?: boolean;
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
  recentWsEvents?: UnifiedRealtimeEvent[];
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
  walletProbeNotice?: string;
  lastProbeNoticeLogged?: string;
  lastProbeTrace?: string[];
  lastProbeAt?: number;
  okx59263Fallback?: boolean;
  okx59263RetrySubAfter?: number;
  okxCachedLeadCodes?: string[];
  okxLeadListRefreshAt?: number;
  lastOkxUsedMargin?: number | null;
  lastOkxLeadCount?: number;
  binanceCopyWalletOnly?: boolean;
  binanceCopyWalletUsdt?: number | null;
  binanceCopyWalletError?: string;
  binanceSapiStatusNote?: string;
  sapiJoinedLeadPortfolioId?: string;
  lastOwnFapiEventAt?: number;
  lastOwnFapiCloseAtBySymbol?: Map<string, number>;
  leadFallbackCooldownUntil?: number;
  leadFallbackConsecutiveRateLimits?: number;
  leadFallbackRateLimited?: boolean;
  leadFallbackError?: string;
  lastBinanceDetailCheckAt?: number;
  lastBinanceDetailInfo?: {
    portfolioType?: string;
    positionShow?: boolean;
    publicLeadPortfolioId?: string | null;
  } | null;
  signalSourceTier?: ScoutSignalSourceTier;
  positionReadable?: boolean;
  positionUnreadableReason?: string;
  okxPublicHidden?: boolean;
  binanceSlowProbeAt?: number;
  binanceCachedFapiAvailUsdt?: number | null;
  binanceCachedFapiTotalUsdt?: number | null;
  binanceCachedCopyWalletUsdt?: number | null;
  binanceCachedWalletBalErr?: string;
  binanceCachedSapiStatusNote?: string;
  binanceCachedSapiLeadPortfolioId?: string;
  passiveMetaLastSyncAt?: number;
  startedAt?: number;
  baselineInitialized: boolean;
  baselineCount: number;
  baselineKeys: Set<string>;
  lastSnapshot: Map<string, ScoutRawPosition>;
  pendingSignals: Map<string, PendingDebouncedSignal>;
  wsDeltaBuffer: Map<string, BufferedWsDelta>;
  wsMicroDebounceTimers: Map<string, NodeJS.Timeout>;
  lastWsUpdateAtByKey: Map<string, number>;
  pendingColdStartWsDeltas: Map<string, PrivateWsPositionDelta>;
  orderFillVerifyTimers: Map<string, NodeJS.Timeout>;
  lastOrderFillHintAtBySymbol: Map<string, number>;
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

const POLL_INTERVAL_MS = 2000;
const BINANCE_PUBLIC_POLL_INTERVAL_MS = 12000; // 币安公域持仓安全轮询间隔上限 12 秒
const BINANCE_PUBLIC_MIN_POLL_INTERVAL_MS = 3500; // 币安公域单/双路最小轮询间隔 3.5 秒（避免多路硬扫触发 90801003）
const PRIVATE_WS_RECONCILE_INTERVAL_MS = 15000; // 私有 WS 在线时每 15 秒执行一次静默兜底对账
const PRIVATE_REST_FALLBACK_INTERVAL_MS = 1500; // 私有小号 REST 快速轮询 1.5 秒
const BINANCE_COPY_WALLET_POLL_INTERVAL_MS = 3000; // 币安跟单子钱包兜底对账节流 3.0 秒
const BINANCE_SLOW_PROBE_INTERVAL_MS = 12_000; // 币安 SAPI/余额低频探针周期 12 秒，与 1.5s 持仓查询彻底解耦
const OKX_SLOW_PROBE_INTERVAL_MS = 12_000; // 欧易余额/带单员列表低频探针周期 12 秒，与快速仓位查询彻底解耦
const PASSIVE_SUB_META_SYNC_INTERVAL_MS = 15_000; // Tier 1 公域直读时小号余额与账本后台被动对账周期 15 秒
const BINANCE_LEAD_FALLBACK_COOLDOWN_STEPS_MS = [15_000, 30_000, 60_000, 120_000]; // 兜底触发 90801003 独立指数退避阶梯
const OKX_59263_LEAD_DIRECT_POLL_INTERVAL_MS = 1800; // 欧易 59263 降级带单员直读高频对账间隔 1.8 秒
const WS_MICRO_DEBOUNCE_MS = 0; // 0ms 零延迟即时推送：WS 推送到达立即更新快照与事件总线
const REST_CLOSE_DOUBLE_CONFIRM_MS = 600; // 兜底 REST 无成交提示时的 0.6 秒快速二次复核防误平仓
const LOW_BALANCE_WARNING_USDT = 20; // 小号可用缓冲金低于 20 USDT 触发温和预警
const BINANCE_SLOT_STAGGER_STEP_MS = 2200; // 多槽位启动错峰步长 2.2 秒
const PUBLIC_CACHE_TTL_MS = 1500;
const BINANCE_PUBLIC_CACHE_TTL_MS = 3000; // 币安公域共享缓存 3.0 秒，多槽位复用显著压低请求频率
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

function isLeadFallbackSource(source?: string): boolean {
  return /带单直读|公开直连|PUBLIC/i.test(String(source || ''));
}

class ScoutSignalMonitor {
  private tasks = new Map<string, InternalTask>();
  private rejectedTasks: Array<{ scoutId: string; scoutName: string; reason: string }> = [];
  private signalListeners = new Set<SignalListener>();
  private stateListeners = new Set<() => void>();
  private stateNotifyTimer: NodeJS.Timeout | null = null;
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
  private recentWsEvents: UnifiedRealtimeEvent[] = [];

  private pushRecentWsEvent(evt: UnifiedRealtimeEvent): void {
    this.recentWsEvents = [evt, ...this.recentWsEvents].slice(0, 60);
    const isUrgent =
      evt.eventType === 'OPEN' ||
      evt.eventType === 'ADD' ||
      evt.eventType === 'REDUCE' ||
      evt.eventType === 'CLOSE' ||
      evt.eventType === 'FILL';
    this.notifyStateChange(isUrgent);
  }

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
        oldPositionBetterPriceOnly:
          ctrl.oldPositionBetterPriceOnly !== undefined
            ? Boolean(ctrl.oldPositionBetterPriceOnly)
            : Boolean(this.mainControl.oldPositionBetterPriceOnly),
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
        scoutCooperationMode: getEffectiveScoutCooperationMode(
          ctrl.scoutCooperationMode ?? this.mainControl.scoutCooperationMode
        ),
        ...(ctrl.lockedMultiScoutId !== undefined
          ? { lockedMultiScoutId: ctrl.lockedMultiScoutId }
          : this.mainControl.lockedMultiScoutId !== undefined
            ? { lockedMultiScoutId: this.mainControl.lockedMultiScoutId }
            : {}),
        ...(ctrl.lockedMultiScoutLabel !== undefined
          ? { lockedMultiScoutLabel: ctrl.lockedMultiScoutLabel }
          : this.mainControl.lockedMultiScoutLabel !== undefined
            ? { lockedMultiScoutLabel: this.mainControl.lockedMultiScoutLabel }
            : {}),
        ...(ctrl.scoutTargetCounts && typeof ctrl.scoutTargetCounts === 'object'
          ? { scoutTargetCounts: ctrl.scoutTargetCounts }
          : this.mainControl.scoutTargetCounts
            ? { scoutTargetCounts: this.mainControl.scoutTargetCounts }
            : {}),
        ...(ctrl.scoutSameSymbolModes && typeof ctrl.scoutSameSymbolModes === 'object'
          ? { scoutSameSymbolModes: ctrl.scoutSameSymbolModes }
          : this.mainControl.scoutSameSymbolModes
            ? { scoutSameSymbolModes: this.mainControl.scoutSameSymbolModes }
            : {}),
        ...(ctrl.scoutTargetMetaMap && typeof ctrl.scoutTargetMetaMap === 'object'
          ? { scoutTargetMetaMap: ctrl.scoutTargetMetaMap }
          : this.mainControl.scoutTargetMetaMap
            ? { scoutTargetMetaMap: this.mainControl.scoutTargetMetaMap }
            : {}),
      };
    }
    return { ...this.mainControl };
  }

  public getScoutSameSymbolMode(scoutId?: string | null): SameSymbolMultiTraderMode {
    const parentId = parseScoutTargetKey(scoutId).parentScoutId;
    const raw =
      (parentId && this.mainControl.scoutSameSymbolModes?.[parentId]) ||
      (scoutId && this.mainControl.scoutSameSymbolModes?.[scoutId]);
    return getEffectiveSameSymbolMode(raw);
  }

  public getTargetMeta(rawScoutId?: string | null) {
    if (!rawScoutId) return undefined;
    return this.mainControl.scoutTargetMetaMap?.[rawScoutId];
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

  public onStateChange(listener: () => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
      if (this.stateListeners.size === 0 && this.stateNotifyTimer) {
        clearTimeout(this.stateNotifyTimer);
        this.stateNotifyTimer = null;
      }
    };
  }

  private notifyStateChange(immediate = false): void {
    if (this.stateListeners.size === 0) return;
    if (immediate) {
      if (this.stateNotifyTimer) {
        clearTimeout(this.stateNotifyTimer);
        this.stateNotifyTimer = null;
      }
      for (const listener of this.stateListeners) {
        try {
          listener();
        } catch {}
      }
      return;
    }
    if (this.stateNotifyTimer) return;
    this.stateNotifyTimer = setTimeout(() => {
      this.stateNotifyTimer = null;
      for (const listener of this.stateListeners) {
        try {
          listener();
        } catch {}
      }
    }, 40);
  }

  private emitSignal(signal: ScoutFilteredSignal, config: ScoutMonitorTaskConfig): void {
    for (const listener of this.signalListeners) {
      try {
        listener(signal, config);
      } catch (err) {
        console.error('[ScoutSignalMonitor] Signal listener error:', err);
      }
    }
    this.notifyStateChange(true);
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
      const headers: Record<string, string> = {};
      if (init.headers) {
        if (init.headers instanceof Headers) {
          init.headers.forEach((v, k) => {
            headers[k] = v;
          });
        } else if (Array.isArray(init.headers)) {
          for (const [k, v] of init.headers) {
            headers[k] = v;
          }
        } else {
          Object.assign(headers, init.headers as Record<string, string>);
        }
      }
      const methodRaw = String(init.method || 'GET').toUpperCase();
      const method = (['GET', 'POST', 'PUT', 'DELETE'].includes(methodRaw)
        ? methodRaw
        : 'GET') as 'GET' | 'POST' | 'PUT' | 'DELETE';
      const resp = await privateHttpRequest(url, {
        method,
        headers,
        ...(init.body !== undefined ? { body: init.body } : {}),
        signal: controller.signal,
        timeoutMs,
      });
      let data: any = resp.data ?? null;
      if (typeof data === 'string') {
        try {
          data = JSON.parse(data);
        } catch {
          data = null;
        }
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

    // 2. 统计并分配配额（同一侦察兵挂载多路同平台带单员只占 1 个侦察兵槽位配额）
    const activeSimParents = new Set<string>();
    const activeLiveParents = new Set<string>();
    const activeHiddenParents = new Set<string>();

    // 3. 启动/热更新多路侦察兵任务，并为币安公域任务自动计算错峰启动延迟
    let binancePublicSlotIndex = 0;
    let genericSlotIndex = 0;

    for (const rawCfg of configs) {
      const cfg: ScoutMonitorTaskConfig = {
        ...rawCfg,
        symbolAllowlist: (rawCfg.symbolAllowlist || []).map((s) => normalizeSymbol(s)).filter(Boolean),
        symbolBlacklist: (rawCfg.symbolBlacklist || []).map((s) => normalizeSymbol(s)).filter(Boolean),
      };
      const parentId = parseScoutTargetKey(cfg.scoutId).parentScoutId || cfg.scoutId;

      if (!cfg.enabled) {
        const prev = this.tasks.get(cfg.scoutId);
        if (prev) {
          this.disposeTaskTimers(prev);
          prev.disposed = true;
          prev.config = cfg;
          prev.status = 'PAUSED';
          prev.lastSnapshot.clear();
          prev.baselineKeys.clear();
          prev.baselineInitialized = false;
          prev.baselineCount = 0;
        } else {
          this.tasks.set(cfg.scoutId, this.createPausedTask(cfg));
        }
        continue;
      }

      // 校验授权档位限制（受 ENABLE_COMMERCIAL_LIMIT 全局开关控制）
      let rejectReason = '';
      if (ENABLE_COMMERCIAL_LIMIT) {
        if (license.isExpired) {
          if (
            cfg.runMode === 'LIVE' &&
            (this.expiryCloseOnlyScouts.has(cfg.scoutId) || this.expiryCloseOnlyScouts.has(parentId))
          ) {
            // 存在未平存量实盘仓位：允许仅监听平仓信号直至持仓归零，绝不放行新开仓
          } else {
            rejectReason = `当前【${license.tierName}】授权已过期，已停止新信号抓取与新开仓（已有实盘仓位仍保留独立止盈止损与防爆仓保护）`;
          }
        } else if (cfg.runMode === 'LIVE') {
          if (license.maxLiveScouts <= 0) {
            rejectReason = `当前【${license.tierName}】不支持实盘侦察兵，请升级至普通版(29U)及以上`;
          } else if (!activeLiveParents.has(parentId) && activeLiveParents.size >= license.maxLiveScouts) {
            rejectReason = `已超出【${license.tierName}】实盘槽位上限 (${license.maxLiveScouts} 路)`;
          }
        } else {
          if (!activeSimParents.has(parentId) && activeSimParents.size >= license.maxSimScouts) {
            rejectReason = `已超出【${license.tierName}】模拟槽位上限 (${license.maxSimScouts} 路)`;
          }
        }

        if (!rejectReason && cfg.connectionMode === 'HIDDEN_API') {
          if (license.maxHiddenReadOnlyScouts <= 0) {
            rejectReason = `当前【${license.tierName}】不支持隐藏持仓小号只读 API 监听，请先选择公开持仓带单员或升级版本`;
          } else if (
            !activeHiddenParents.has(parentId) &&
            activeHiddenParents.size >= license.maxHiddenReadOnlyScouts
          ) {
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

      // 通过配额校验，计入父侦察兵维度使用量
      if (cfg.runMode === 'LIVE') activeLiveParents.add(parentId);
      else activeSimParents.add(parentId);
      if (cfg.connectionMode === 'HIDDEN_API') activeHiddenParents.add(parentId);

      const existing = this.tasks.get(cfg.scoutId);
      const sourceChanged =
        existing &&
        (existing.config.exchange !== cfg.exchange ||
          existing.config.connectionMode !== cfg.connectionMode ||
          sanitizePortfolioId(existing.config.leadPortfolioId, existing.config.exchange) !==
            sanitizePortfolioId(cfg.leadPortfolioId, cfg.exchange) ||
          existing.config.apiKey !== cfg.apiKey ||
          existing.config.apiSecret !== cfg.apiSecret ||
          (existing.config.passphrase || '') !== (cfg.passphrase || ''));

      if (existing && !existing.disposed && !sourceChanged) {
        const flippedToCatchup =
          existing.config.ignoreHistoricalPositions && !cfg.ignoreHistoricalPositions;
        // 运行中热更新过滤参数（不中断快照基线）
        existing.config = cfg;
        if (flippedToCatchup && existing.baselineInitialized) {
          for (const [bKey, bPos] of existing.lastSnapshot.entries()) {
            if (existing.baselineKeys.has(bKey) && bPos.positionAmt > 0) {
              this.evaluateAndEmitSignal(existing, 'OPEN', 0, { ...bPos, isHistorical: true });
            }
          }
        }
      } else {
        const staggerDelayMs =
          cfg.exchange === 'BINANCE' && cfg.connectionMode === 'PUBLIC_DIRECT'
            ? (binancePublicSlotIndex++ * BINANCE_SLOT_STAGGER_STEP_MS) %
              BINANCE_PUBLIC_POLL_INTERVAL_MS
            : genericSlotIndex++ * 450;
        this.startScoutTask(cfg, staggerDelayMs);
      }
    }

    this.notifyStateChange();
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
      baselineKeys: new Set(),
      lastSnapshot: new Map(),
      pendingSignals: new Map(),
      wsDeltaBuffer: new Map(),
      wsMicroDebounceTimers: new Map(),
      lastWsUpdateAtByKey: new Map(),
      pendingColdStartWsDeltas: new Map(),
      orderFillVerifyTimers: new Map(),
      lastOrderFillHintAtBySymbol: new Map(),
      lastOwnFapiCloseAtBySymbol: new Map(),
      pendingRestCloseVerify: new Map(),
      filterStats: {
        historicalIgnored: 0,
        debouncedCancelled: 0,
        slippageRejected: 0,
        directionOrSymbolFiltered: 0,
        emittedSignals: 0,
      },
      recentFilterLogs: [],
      startedAt: Date.now(),
    };
  }

  private isBinanceCopyWalletTask(task: InternalTask): boolean {
    if (task.config.exchange !== 'BINANCE' || task.config.connectionMode !== 'HIDDEN_API') {
      return false;
    }
    if (task.binanceCopyWalletOnly) return true;
    for (const pos of task.lastSnapshot.values()) {
      if (/带单直读|跟单/.test(String(pos.source || ''))) {
        return true;
      }
    }
    return false;
  }

  private resolveTaskSignalRouting(task: InternalTask): {
    tier: ScoutSignalSourceTier;
    cleanLeadId: string;
    isPrivate: boolean;
    isHiddenLead: boolean;
    hasFollowerApi: boolean;
  } {
    const meta = this.getTargetMeta(task.config.scoutId);
    const cleanLeadId = sanitizePortfolioId(
      task.config.leadPortfolioId || meta?.traderId,
      task.config.exchange
    );
    const privateEval = detectPrivateLeadTarget({
      isPrivate: meta?.isPrivate ?? task.config.isPrivate,
      inviteCode: meta?.inviteCode ?? task.config.inviteCode,
      privateDetectReason: meta?.privateDetectReason ?? task.config.privateDetectReason,
    });
    const isDynPrivate = task.lastBinanceDetailInfo?.portfolioType === 'PRIVATE';
    const isPrivate = Boolean(privateEval.isPrivate || isDynPrivate);
    const isHiddenLead = Boolean(
      meta?.isPositionPublic === false ||
        task.lastBinanceDetailInfo?.positionShow === false ||
        task.okxPublicHidden
    );
    const hasFollowerApi = Boolean(
      task.config.connectionMode === 'HIDDEN_API' &&
        task.config.apiKey?.trim() &&
        task.config.apiSecret?.trim() &&
        (task.config.exchange !== 'OKX' || task.config.passphrase?.trim())
    );

    if (cleanLeadId && !isPrivate && !isHiddenLead) {
      return {
        tier: 'PUBLIC_LEAD_DIRECT',
        cleanLeadId,
        isPrivate,
        isHiddenLead,
        hasFollowerApi,
      };
    }
    if (hasFollowerApi) {
      return {
        tier: 'FOLLOWER_API',
        cleanLeadId,
        isPrivate,
        isHiddenLead,
        hasFollowerApi,
      };
    }
    return {
      tier: 'UNREADABLE',
      cleanLeadId,
      isPrivate,
      isHiddenLead,
      hasFollowerApi,
    };
  }

  private getBasePollIntervalMs(task: InternalTask): number {
    const routing = this.resolveTaskSignalRouting(task);
    if (routing.tier === 'PUBLIC_LEAD_DIRECT') {
      if (task.config.exchange === 'BINANCE') {
        const activeBinancePublic = Array.from(this.tasks.values()).filter(
          (t) =>
            !t.disposed &&
            t.config.exchange === 'BINANCE' &&
            this.resolveTaskSignalRouting(t).tier === 'PUBLIC_LEAD_DIRECT'
        ).length;
        return Math.max(
          BINANCE_PUBLIC_MIN_POLL_INTERVAL_MS,
          Math.min(BINANCE_PUBLIC_POLL_INTERVAL_MS, Math.max(1, activeBinancePublic) * 3000)
        );
      }
      return POLL_INTERVAL_MS;
    }
    if (routing.tier === 'FOLLOWER_API') {
      if (task.config.exchange === 'OKX' && task.okx59263Fallback) {
        return OKX_59263_LEAD_DIRECT_POLL_INTERVAL_MS;
      }
      if (task.config.exchange === 'OKX' && routing.cleanLeadId) {
        return PRIVATE_REST_FALLBACK_INTERVAL_MS;
      }
      if (this.isBinanceCopyWalletTask(task)) {
        return BINANCE_COPY_WALLET_POLL_INTERVAL_MS;
      }
      return task.wsInfo?.wsConnected
        ? PRIVATE_WS_RECONCILE_INTERVAL_MS
        : PRIVATE_REST_FALLBACK_INTERVAL_MS;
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
      baselineKeys: new Set(),
      lastSnapshot: new Map(),
      pendingSignals: new Map(),
      wsDeltaBuffer: new Map(),
      wsMicroDebounceTimers: new Map(),
      lastWsUpdateAtByKey: new Map(),
      pendingColdStartWsDeltas: new Map(),
      orderFillVerifyTimers: new Map(),
      lastOrderFillHintAtBySymbol: new Map(),
      lastOwnFapiCloseAtBySymbol: new Map(),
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
      const parsedTarget = parseScoutTargetKey(config.scoutId);
      const taskMeta = this.getTargetMeta(config.scoutId);
      scoutPrivateWsManager.ensureSession(
        {
          scoutId: config.scoutId,
          parentScoutId: parsedTarget.parentScoutId || config.scoutId,
          label: taskMeta?.traderNickname
            ? `${config.scoutName} (${taskMeta.traderNickname})`
            : config.scoutName,
          accountRole: 'SCOUT',
          exchange: config.exchange,
          apiKey: String(config.apiKey || '').trim(),
          apiSecret: String(config.apiSecret || '').trim(),
          passphrase: String(config.passphrase || '').trim(),
          enableFillsChannel: true,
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
            const prevInfo = task.wsInfo;
            task.wsInfo = info;
            if (info.lastWsHeartbeatAt) {
              task.lastHeartbeatAt = info.lastWsHeartbeatAt;
            }
            if (info.wsConnected) {
              task.status = 'RUNNING';
              task.consecutiveFailures = 0;
              task.lastError = undefined;
            }
            if (
              !prevInfo ||
              prevInfo.channelState !== info.channelState ||
              prevInfo.wsConnected !== info.wsConnected ||
              prevInfo.errorDetail !== info.errorDetail ||
              prevInfo.lastWsEventAt !== info.lastWsEventAt
            ) {
              this.notifyStateChange(prevInfo?.channelState !== info.channelState);
            }
          },
          onUnifiedEvent: (evt) => {
            if (task.disposed) return;
            const enriched: UnifiedRealtimeEvent = {
              ...evt,
              traderId: parsedTarget.targetTraderId || taskMeta?.traderId || config.leadPortfolioId || undefined,
              traderNickname: taskMeta?.traderNickname || config.boundTraderNickname || undefined,
            };
            this.captureWsEventIntoAccountLedger(config, enriched);
            this.pushRecentWsEvent(enriched);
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
    task.lastWsUpdateAtByKey.clear();
    task.pendingColdStartWsDeltas.clear();

    for (const t of task.orderFillVerifyTimers.values()) {
      clearTimeout(t);
    }
    task.orderFillVerifyTimers.clear();
    task.lastOrderFillHintAtBySymbol.clear();
    task.lastOwnFapiCloseAtBySymbol?.clear();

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
    task.lastSnapshot.clear();
    task.baselineKeys.clear();
    task.baselineInitialized = false;
    task.baselineCount = 0;
    task.status = 'PAUSED';
    this.notifyStateChange();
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

  public async reconcileActiveTasksNow(forceReconnectWs = false): Promise<ScoutMonitorSnapshot> {
    const activeTasks = Array.from(this.tasks.values()).filter(
      (t) => !t.disposed && t.config.enabled
    );
    const jobs: Array<Promise<void>> = [];
    for (const task of activeTasks) {
      if (forceReconnectWs && task.config.connectionMode === 'HIDDEN_API' && !task.wsInfo?.wsConnected) {
        scoutPrivateWsManager.forceReconnectSession(task.config.scoutId);
      }
      if (task.pollTimer) {
        clearTimeout(task.pollTimer);
        task.pollTimer = null;
      }
      if (task.isPolling) {
        task.reconcileQueued = true;
        continue;
      }
      jobs.push(this.runPollCycle(task, { bypassCache: true }));
    }
    if (jobs.length > 0) {
      await Promise.race([Promise.allSettled(jobs), sleep(6000)]);
    }
    this.notifyStateChange();
    return this.getMonitorState();
  }

  private maybeTriggerPassiveMetaSync(task: InternalTask): void {
    if (task.disposed || task.config.connectionMode !== 'HIDDEN_API') return;
    const apiKey = String(task.config.apiKey || '').trim();
    const apiSecret = String(task.config.apiSecret || '').trim();
    const passphrase = String(task.config.passphrase || '').trim();
    if (!apiKey || !apiSecret || (task.config.exchange === 'OKX' && !passphrase)) return;
    const now = Date.now();
    if (now - (task.passiveMetaLastSyncAt || 0) < PASSIVE_SUB_META_SYNC_INTERVAL_MS) return;
    task.passiveMetaLastSyncAt = now;

    void (async () => {
      try {
        if (task.config.exchange === 'BINANCE') {
          const offset = await this.getBinanceServerOffset();
          const signQs = (qs: string) => crypto.createHmac('sha256', apiSecret).update(qs).digest('hex');
          const ts1 = Date.now() + offset - 300;
          const balQs = `timestamp=${ts1}&recvWindow=60000`;
          const ts2 = Date.now() + offset - 300;
          const walletQs = `quoteAsset=USDT&timestamp=${ts2}&recvWindow=60000`;
          const [balRes, walletRes] = await Promise.allSettled([
            privateHttpRequest(
              `https://fapi.binance.com/fapi/v2/balance?${balQs}&signature=${signQs(balQs)}`,
              { method: 'GET', headers: { 'X-MBX-APIKEY': apiKey }, timeoutMs: 5000 }
            ),
            privateHttpRequest(
              `https://api.binance.com/sapi/v1/asset/wallet/balance?${walletQs}&signature=${signQs(walletQs)}`,
              { method: 'GET', headers: { 'X-MBX-APIKEY': apiKey }, timeoutMs: 5000 }
            ),
          ]);
          if (task.disposed) return;
          let fapiAvail: number | null = null;
          let fapiTotal: number | null = null;
          if (balRes.status === 'fulfilled' && balRes.value.ok && Array.isArray(balRes.value.data)) {
            const usdt = balRes.value.data.find((b: any) => String(b?.asset || '').toUpperCase() === 'USDT');
            if (usdt) {
              const av = parseFloat(String(usdt.availableBalance ?? usdt.withdrawAvailable ?? ''));
              const tot = parseFloat(String(usdt.balance ?? ''));
              if (Number.isFinite(av)) fapiAvail = Math.round(av * 100) / 100;
              if (Number.isFinite(tot)) fapiTotal = Math.round(tot * 100) / 100;
            }
          }
          let copyUsdt: number | null = null;
          let copyErr = '';
          if (walletRes.status === 'fulfilled') {
            const wRes = walletRes.value;
            if (wRes.ok && Array.isArray(wRes.data)) {
              const cw = wRes.data.find((w: any) => /copy/i.test(String(w?.walletName || w?.wallet || '')));
              const bal = cw ? parseFloat(String(cw.balance ?? cw.amount ?? '')) : 0;
              copyUsdt = Number.isFinite(bal) ? Math.round(bal * 100) / 100 : 0;
            } else if (wRes.data && typeof wRes.data.code === 'number') {
              copyErr = `${wRes.data.code}: ${String(wRes.data.msg || '受限')}`;
            }
          }
          task.binanceCopyWalletUsdt = copyUsdt;
          task.binanceCopyWalletError = copyErr || undefined;
          if (fapiAvail !== null || (copyUsdt !== null && copyUsdt > 0)) {
            task.subAccountBalance = {
              availableUsdt: fapiAvail !== null && fapiAvail > 0 ? fapiAvail : (copyUsdt ?? 0),
              totalWalletUsdt: fapiTotal !== null && fapiTotal > 0 ? fapiTotal : (copyUsdt ?? 0),
              updatedAt: Date.now(),
            };
          }
          this.recordBinanceBalanceAndMeta(task.config, copyUsdt, fapiAvail, fapiTotal, copyErr);
        } else {
          const fetchOkx = async (path: string) => {
            const ts = new Date().toISOString();
            const sign = crypto.createHmac('sha256', apiSecret).update(`${ts}GET${path}`).digest('base64');
            return privateHttpRequest(`https://www.okx.com${path}`, {
              method: 'GET',
              headers: {
                'OK-ACCESS-KEY': apiKey,
                'OK-ACCESS-SIGN': sign,
                'OK-ACCESS-TIMESTAMP': ts,
                'OK-ACCESS-PASSPHRASE': passphrase,
                'Content-Type': 'application/json',
              },
              timeoutMs: 5000,
            });
          };
          const [balRes, fundRes] = await Promise.all([
            fetchOkx('/api/v5/account/balance?ccy=USDT').catch(() => null),
            fetchOkx('/api/v5/asset/balances?ccy=USDT').catch(() => null),
          ]);
          if (task.disposed) return;
          if (balRes?.ok && String(balRes.data?.code) === '0' && Array.isArray(balRes.data?.data)) {
            const acct = balRes.data.data[0];
            const details: any[] = Array.isArray(acct?.details) ? acct.details : [];
            const usdt = details.find((d) => String(d?.ccy || '').toUpperCase() === 'USDT');
            const avail = parseFloat(String(usdt?.availEq ?? usdt?.availBal ?? acct?.availEq ?? usdt?.cashBal ?? '0')) || 0;
            const total = parseFloat(String(usdt?.eq ?? acct?.totalEq ?? usdt?.cashBal ?? avail)) || avail;
            let fundBal: number | null = null;
            if (fundRes?.ok && String(fundRes.data?.code) === '0' && Array.isArray(fundRes.data?.data)) {
              const fRow = fundRes.data.data.find((d: any) => String(d?.ccy || '').toUpperCase() === 'USDT');
              const fParsed = parseFloat(String(fRow?.availBal ?? fRow?.bal ?? ''));
              if (Number.isFinite(fParsed)) fundBal = Math.round(fParsed * 100) / 100;
            }
            const resolvedAvail = Math.round(avail * 100) / 100;
            const resolvedTotal = Math.round(total * 100) / 100;
            task.subAccountBalance = {
              availableUsdt: resolvedAvail,
              totalWalletUsdt: resolvedTotal,
              ...(fundBal !== null ? { fundingUsdt: fundBal } : {}),
              updatedAt: Date.now(),
            };
            this.recordOkxBalanceAndMeta(task.config, resolvedAvail, resolvedTotal, fundBal);
          }
        }
      } catch {}
    })();
  }

  private evaluateFollowerApiReadability(
    task: InternalTask,
    positions: ScoutRawPosition[],
    isPrivateTarget: boolean
  ): { readable: boolean; reason?: string } {
    if (positions.length > 0) {
      return { readable: true };
    }
    if (isPrivateTarget) {
      return {
        readable: false,
        reason: '无法读取持仓信息：本程序不能读取私域带单员任何持仓数据信号（私域跟单请在手机 App 操作，小号仅作自身账本记录）',
      };
    }
    if (task.config.exchange === 'BINANCE') {
      if (typeof task.binanceCopyWalletUsdt === 'number' && task.binanceCopyWalletUsdt > 0) {
        return {
          readable: false,
          reason: `无法读取持仓信息：小号普通合约 (fapi) 无仓位，币安只读 Open API 无法读取跟单子钱包 (${task.binanceCopyWalletUsdt.toFixed(2)} U) 持仓`,
        };
      }
      if (task.binanceCopyWalletError) {
        return {
          readable: false,
          reason: `无法读取持仓信息：fapi 无持仓且跟单子钱包查询受限 (${task.binanceCopyWalletError})`,
        };
      }
      return { readable: true };
    }
    if (
      task.okx59263Fallback ||
      (task.subAccountBalance?.usedMarginUsdt ?? 0) > 1 ||
      (task.walletProbeNotice && /59263|异常|受限/i.test(task.walletProbeNotice))
    ) {
      return {
        readable: false,
        reason: '无法读取持仓信息：欧易小号跟单子仓接口受限 (59263) 且当前未能读取带单员明文持仓',
      };
    }
    return { readable: true };
  }

  private async runPollCycle(
    task: InternalTask,
    options?: { bypassCache?: boolean; ownApiOnly?: boolean }
  ): Promise<void> {
    if (task.disposed || task.isPolling) return;
    task.isPolling = true;
    const pollStartedAt = Date.now();
    task.lastPollAt = pollStartedAt;
    const controller = new AbortController();
    task.inFlightAbort = controller;
    let rateLimitDelayMs = 0;
    const bypassCache = Boolean(options?.bypassCache);
    const ownApiOnly = Boolean(options?.ownApiOnly);
    const routing = this.resolveTaskSignalRouting(task);

    try {
      // 第三级：公域持仓不可读 / 私域带单员，且无可用小号只读 API -> 明确标为 UNREADABLE
      if (routing.tier === 'UNREADABLE') {
        const unreadableReason = routing.isPrivate
          ? '无法读取持仓信息：本程序不能读取私域带单员任何持仓数据信号'
          : routing.isHiddenLead
            ? '无法读取持仓信息：带单员已关闭公开持仓，且未配置可用的小号只读 API'
            : '无法读取持仓信息：未绑定有效带单员且未配置小号只读 API';
        task.signalSourceTier = 'UNREADABLE';
        task.positionReadable = false;
        task.positionUnreadableReason = unreadableReason;
        task.lastError = unreadableReason;
        task.consecutiveFailures += 1;
        task.status = 'ERROR';
        this.notifyStateChange(true);
        return;
      }

      let activeTier: ScoutSignalSourceTier = routing.tier;
      let positions: ScoutRawPosition[] = [];

      if (routing.tier === 'PUBLIC_LEAD_DIRECT') {
        // 第一级：无论模拟或实盘、无论是否配置小号 API，只要公域且公开持仓 -> 直读带单员公开持仓信号
        task.signalSourceTier = 'PUBLIC_LEAD_DIRECT';
        if (routing.hasFollowerApi) {
          // 小号 WS 仅作被动钱包余额/流水台账补充（15s 节流），绝不阻塞公域信号直读
          this.maybeTriggerPassiveMetaSync(task);
          this.maybeTriggerAutoAccountLedgerSync(task);
        }

        let needFallbackToTier2 = false;
        let hiddenReasonText = '';

        try {
          positions = await this.fetchPublicLeadPositionsPooled(
            { ...task.config, leadPortfolioId: routing.cleanLeadId },
            controller.signal,
            bypassCache
          );
        } catch (pubErr: any) {
          const pubErrMsg = String(pubErr?.message || '');
          const indicatesHiddenOrPrivate =
            /未公开|隐藏|positionShow|PRIVATE|私域|51008|仅限跟单|仅限受邀/i.test(pubErrMsg);
          if (indicatesHiddenOrPrivate) {
            if (task.config.exchange === 'BINANCE') {
              task.lastBinanceDetailCheckAt = Date.now();
              task.lastBinanceDetailInfo = {
                portfolioType: /PRIVATE|私域/i.test(pubErrMsg) ? 'PRIVATE' : task.lastBinanceDetailInfo?.portfolioType,
                positionShow: false,
              };
            } else {
              task.okxPublicHidden = true;
            }
            needFallbackToTier2 = true;
            hiddenReasonText = pubErrMsg;
          } else {
            throw pubErr;
          }
        }

        // 防运行中公域突然关闭公开/切私域误平仓守卫：
        // 若此前持有快照且公域返回 0 条（或超过 120s 常规核对详情），立即校验 detail 确认真实状态
        if (
          !needFallbackToTier2 &&
          positions.length === 0 &&
          task.config.exchange === 'BINANCE' &&
          !controller.signal.aborted &&
          (task.lastSnapshot.size > 0 ||
            !task.lastBinanceDetailCheckAt ||
            Date.now() - task.lastBinanceDetailCheckAt > 120_000)
        ) {
          const freshDetail = await fetchBinanceLeadPortfolioDetailDirect(routing.cleanLeadId, {
            timeoutMs: 6000,
            proxyUrl: task.config.proxyUrl,
          }).catch(() => null);
          if (freshDetail?.success) {
            task.lastBinanceDetailCheckAt = Date.now();
            task.lastBinanceDetailInfo = {
              portfolioType: freshDetail.portfolioType,
              positionShow: freshDetail.positionShow,
              publicLeadPortfolioId: freshDetail.publicLeadPortfolioId,
            };
            if (freshDetail.portfolioType === 'PRIVATE' || freshDetail.positionShow === false) {
              needFallbackToTier2 = true;
              hiddenReasonText =
                freshDetail.portfolioType === 'PRIVATE'
                  ? '该带单员已转为私域带单（本程序不能读取私域带单员任何持仓数据信号）'
                  : '带单员已关闭公开持仓 (positionShow=false)';
            } else if (freshDetail.publicLeadPortfolioId) {
              const altId = sanitizePortfolioId(freshDetail.publicLeadPortfolioId, 'BINANCE');
              if (altId && altId !== routing.cleanLeadId) {
                try {
                  positions = await this.fetchPublicLeadPositionsPooled(
                    { ...task.config, leadPortfolioId: altId },
                    controller.signal,
                    bypassCache
                  );
                } catch (altErr: any) {
                  if (
                    altErr instanceof BinanceRateLimitPollError ||
                    /90801003|429|频率限制/i.test(String(altErr?.message || ''))
                  ) {
                    throw altErr;
                  }
                }
              }
            }
          }
        }

        if (needFallbackToTier2) {
          if (routing.hasFollowerApi) {
            activeTier = 'FOLLOWER_API';
            positions = await this.fetchHiddenReadOnlyPositions(
              task.config,
              controller.signal,
              task,
              bypassCache,
              ownApiOnly
            );
          } else {
            const unreadableReason = `无法读取持仓信息：${hiddenReasonText || '带单员未公开实时持仓'}`;
            task.signalSourceTier = 'UNREADABLE';
            task.positionReadable = false;
            task.positionUnreadableReason = unreadableReason;
            task.lastError = unreadableReason;
            task.consecutiveFailures += 1;
            task.status = 'ERROR';
            // 严禁在未确认真实空仓时调用 processPositionsSnapshot([]) 触发误平仓
            this.notifyStateChange(true);
            return;
          }
        }
      } else {
        // 第二级：隐藏持仓 / 私域带单 / 纯小号 -> 读取跟单员（小号只读 API）持仓信号
        activeTier = 'FOLLOWER_API';
        positions = await this.fetchHiddenReadOnlyPositions(
          task.config,
          controller.signal,
          task,
          bypassCache,
          ownApiOnly
        );
      }

      if (task.disposed) return;

      const now = Date.now();
      task.lastSuccessAt = now;
      task.lastHeartbeatAt = now;
      if (activeTier === 'FOLLOWER_API' || task.config.connectionMode === 'HIDDEN_API') {
        task.lastReconcileAt = now;
      }
      task.consecutiveFailures = 0;

      if (activeTier === 'PUBLIC_LEAD_DIRECT') {
        task.signalSourceTier = 'PUBLIC_LEAD_DIRECT';
        task.positionReadable = true;
        task.positionUnreadableReason = undefined;
        task.lastError = undefined;
        task.status = 'RUNNING';
        task.lastProbeAt = now;
        task.lastProbeTrace = [`一级路由·公域公开直读 (${task.config.exchange}): ${positions.length} 笔`];
        this.processPositionsSnapshot(task, positions, 'PUBLIC', pollStartedAt);
      } else {
        const evalRead = this.evaluateFollowerApiReadability(task, positions, routing.isPrivate);
        task.signalSourceTier = evalRead.readable ? 'FOLLOWER_API' : 'UNREADABLE';
        task.positionReadable = evalRead.readable;
        task.positionUnreadableReason = evalRead.reason;
        task.lastError = undefined;
        task.status = 'RUNNING';
        this.processPositionsSnapshot(task, positions, 'REST_RECONCILE', pollStartedAt);
        if (!task.disposed) {
          this.maybeTriggerAutoAccountLedgerSync(task);
        }
      }

      if (task.baselineInitialized && task.pendingColdStartWsDeltas.size > 0) {
        const queued = Array.from(task.pendingColdStartWsDeltas.values()).filter(
          (d) => (d.updateTime || 0) >= pollStartedAt - 1000
        );
        task.pendingColdStartWsDeltas.clear();
        if (queued.length > 0) {
          this.handlePrivateWsDeltas(task, queued);
        }
      }
    } catch (err: any) {
      if (task.disposed || err?.name === 'AbortError') return;
      task.consecutiveFailures += 1;
      const errMsg = String(err?.message || '信号源轮询失败');
      const meta = this.getTargetMeta(task.config.scoutId);
      const privateEval = detectPrivateLeadTarget({
        isPrivate: meta?.isPrivate ?? task.config.isPrivate ?? routing.isPrivate,
        inviteCode: meta?.inviteCode ?? task.config.inviteCode,
        errorMessage: errMsg,
      });
      const isRateLimited =
        err instanceof BinanceRateLimitPollError ||
        /90801003|429|频率限制|too many requests/i.test(errMsg);

      if (privateEval.isRestrictedNotice) {
        task.lastError = '无法读取持仓信息：本程序不能读取私域带单员任何持仓数据信号（私域带单需在手机 App 操作，本程序不提供私域持仓读取）';
      } else {
        task.lastError = isRateLimited ? BINANCE_RATE_LIMIT_FRIENDLY_MSG : errMsg;
      }

      if (task.lastSnapshot.size === 0) {
        task.positionReadable = false;
        task.positionUnreadableReason = privateEval.isRestrictedNotice
          ? '无法读取持仓信息：本程序不能读取私域带单员任何持仓数据信号'
          : `无法读取持仓信息：${task.lastError}`;
        if (routing.tier !== 'FOLLOWER_API' || !task.wsInfo?.wsConnected) {
          task.signalSourceTier = 'UNREADABLE';
        }
      }

      if (isRateLimited) {
        const posCd = getBinancePositionRateLimitState();
        const fallbackStep =
          BINANCE_LEAD_FALLBACK_COOLDOWN_STEPS_MS[
            Math.min(
              Math.max(0, task.consecutiveFailures - 1),
              BINANCE_LEAD_FALLBACK_COOLDOWN_STEPS_MS.length - 1
            )
          ];
        const rawCd =
          err instanceof BinanceRateLimitPollError ? err.cooldownRemainingMs : 0;
        rateLimitDelayMs = Math.max(posCd.remainingMs, rawCd, fallbackStep);
        // 限流冷却期间标记为 ERROR 提示用户，保留历史快照且不误触发空仓平仓
        task.status = 'ERROR';
      } else if (privateEval.isRestrictedNotice) {
        task.status = task.config.connectionMode === 'HIDDEN_API' && task.wsInfo?.wsConnected ? 'RUNNING' : 'ERROR';
      } else if (
        routing.tier === 'FOLLOWER_API' &&
        task.config.connectionMode === 'HIDDEN_API' &&
        task.wsInfo?.wsConnected
      ) {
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
        const postRouting = this.resolveTaskSignalRouting(task);
        const baseInterval = this.getBasePollIntervalMs(task);
        const jitterMs =
          task.config.exchange === 'BINANCE' && postRouting.tier === 'PUBLIC_LEAD_DIRECT'
            ? Math.floor(Math.random() * 600)
            : Math.floor(Math.random() * 400);
        let nextDelay = baseInterval + jitterMs;

        if (rateLimitDelayMs > 0) {
          nextDelay = rateLimitDelayMs + 400 + Math.floor(Math.random() * 800);
        } else if (task.consecutiveFailures > 0 && postRouting.tier !== 'FOLLOWER_API') {
          nextDelay = Math.min(
            30_000,
            baseInterval * Math.pow(2, Math.min(task.consecutiveFailures - 1, 2))
          );
        } else if (task.consecutiveFailures > 0 && postRouting.tier === 'FOLLOWER_API') {
          nextDelay =
            task.config.exchange === 'OKX' && task.okx59263Fallback
              ? OKX_59263_LEAD_DIRECT_POLL_INTERVAL_MS * 2
              : this.isBinanceCopyWalletTask(task)
                ? Math.round(BINANCE_COPY_WALLET_POLL_INTERVAL_MS * 1.5)
                : task.wsInfo?.wsConnected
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
    signal: AbortSignal,
    bypassCache = false
  ): Promise<ScoutRawPosition[]> {
    this.prunePublicCache();
    const cleanId = sanitizePortfolioId(config.leadPortfolioId, config.exchange);
    if (!cleanId) {
      throw new Error('缺少有效的带单员 ID');
    }

    const safeProxyTag = config.proxyUrl ? `:${getSafeProxyHost(config.proxyUrl) || 'custom-proxy'}` : '';
    const cacheKey = `${config.exchange}:${cleanId}${safeProxyTag}`;
    if (!bypassCache) {
      const cached = this.publicLeadCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        return cached.positions;
      }
    } else {
      this.publicLeadCache.delete(cacheKey);
    }

    if (config.exchange === 'BINANCE' && !config.proxyUrl) {
      const cd = getBinancePositionRateLimitState();
      if (cd.active) {
        throw new BinanceRateLimitPollError(BINANCE_RATE_LIMIT_FRIENDLY_MSG, cd.remainingMs);
      }
    }

    let inflight = this.publicLeadInflight.get(cacheKey);
    if (!inflight) {
      inflight = (async () => {
        if (config.exchange === 'BINANCE') {
          // 币安公域直连走 leadTraderSearchService 全局 POSITIONS 串行节流车道 + 可选节点代理
          return this.queryBinancePublicLeadPositions(cleanId, config.proxyUrl);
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
    portfolioId: string,
    proxyUrl?: string
  ): Promise<{ positions: ScoutRawPosition[]; warning?: string }> {
    const direct = await fetchBinancePublicLeadPositionsDirect(portfolioId, {
      throttle: true,
      mergeBySide: false,
      timeoutMs: 8000,
      proxyUrl,
    });

    if (!direct.success) {
      if (direct.rateLimited || direct.code === '90801003' || direct.status === 429) {
        throw new BinanceRateLimitPollError(
          direct.error || BINANCE_RATE_LIMIT_FRIENDLY_MSG,
          direct.cooldownRemainingMs || getBinancePositionRateLimitState().remainingMs || 15_000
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
          ...(item.leverage > 0 ? { leverage: item.leverage } : {}),
          ...(item.marginMode ? { marginMode: item.marginMode } : {}),
          ...(item.marginOrSize > 0 ? { marginUsdt: item.marginOrSize } : {}),
          ...(item.notionalUsdt && item.notionalUsdt > 0 ? { notionalUsdt: item.notionalUsdt } : {}),
          ...(item.liquidationPrice && item.liquidationPrice > 0
            ? { liquidationPrice: item.liquidationPrice }
            : {}),
          ...(item.openTime && item.openTime > 0 ? { openTime: item.openTime } : {}),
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
          leverage: prev.leverage ?? (item.leverage > 0 ? item.leverage : undefined),
          marginMode: prev.marginMode ?? item.marginMode,
          marginUsdt:
            prev.marginUsdt !== undefined || item.marginOrSize > 0
              ? (prev.marginUsdt || 0) + (item.marginOrSize || 0)
              : undefined,
          notionalUsdt:
            prev.notionalUsdt !== undefined || (item.notionalUsdt ?? 0) > 0
              ? (prev.notionalUsdt || 0) + (item.notionalUsdt || 0)
              : undefined,
          liquidationPrice: prev.liquidationPrice ?? item.liquidationPrice,
          openTime:
            prev.openTime && item.openTime
              ? Math.min(prev.openTime, item.openTime)
              : prev.openTime ?? (item.openTime || undefined),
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
    const okxHeaders = {
      Accept: 'application/json',
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    };

    // 1) 先尝试 ecotrade 带单员实时持仓详情（兼容数字 uniqueName 与 hex uniqueCode）
    const ecoDetailUrl = `https://www.okx.com/priapi/v5/ecotrade/public/trader/position-detail?uniqueName=${encodeURIComponent(
      uniqueCode
    )}&instType=SWAP`;
    const ecoRes = await this.fetchJsonSafe(ecoDetailUrl, { method: 'GET', headers: okxHeaders }).catch(() => null);
    if (ecoRes?.status === 429 || String(ecoRes?.data?.code) === '50011') {
      throw new Error('HTTP 429: 欧易公开接口频控 (50011)，自动退避重连');
    }
    if (ecoRes?.ok && String(ecoRes.data?.code) === '0' && Array.isArray(ecoRes.data?.data)) {
      const ecoRows: any[] = ecoRes.data.data;
      if (ecoRows.length > 0) {
        return { positions: this.normalizeOkxRows(ecoRows, ctValMap, '欧易公开直连', true) };
      }
      // 补充查询 summary 防止 detail 短暂延迟为空
      const ecoSumUrl = `https://www.okx.com/priapi/v5/ecotrade/public/trader/position-summary?uniqueName=${encodeURIComponent(
        uniqueCode
      )}&instType=SWAP`;
      const sumRes = await this.fetchJsonSafe(ecoSumUrl, { method: 'GET', headers: okxHeaders }).catch(() => null);
      if (sumRes?.ok && String(sumRes.data?.code) === '0' && Array.isArray(sumRes.data?.data) && sumRes.data.data.length > 0) {
        return { positions: this.normalizeOkxRows(sumRes.data.data, ctValMap, '欧易公开直连', true) };
      }
    }

    const url = `https://www.okx.com/api/v5/copytrading/public-current-subpositions?instType=SWAP&uniqueCode=${encodeURIComponent(
      uniqueCode
    )}`;
    const res = await this.fetchJsonSafe(url, {
      method: 'GET',
      headers: okxHeaders,
    });

    if (res.status === 429 || String(res.data?.code) === '50011') {
      throw new Error('HTTP 429: 欧易公开接口频控 (50011)，自动退避重连');
    }
    if (!res.ok || !res.data || String(res.data.code) !== '0') {
      if (ecoRes?.ok && String(ecoRes.data?.code) === '0') {
        return { positions: [] };
      }
      throw new Error(res.data?.msg || `欧易公开持仓查询失败 (HTTP ${res.status})`);
    }

    const rows: any[] = Array.isArray(res.data?.data) ? res.data.data : [];
    return { positions: this.normalizeOkxRows(rows, ctValMap, '欧易公开直连', true) };
  }

  /**
   * 模式 B：隐藏持仓小号只读 API（严格仅调用只读 GET 持仓与余额接口，遵循系统代理设置）
   */
  private async fetchHiddenReadOnlyPositions(
    config: ScoutMonitorTaskConfig,
    signal: AbortSignal,
    taskRef?: InternalTask,
    bypassCache = false,
    ownApiOnly = false
  ): Promise<ScoutRawPosition[]> {
    await this.acquireThrottle(config.exchange);
    if (config.exchange === 'BINANCE') {
      return this.queryBinanceReadOnlyPositions(config, signal, taskRef, bypassCache, ownApiOnly);
    }
    return this.queryOkxReadOnlyPositions(config, signal, taskRef, bypassCache);
  }

  private async queryBinanceReadOnlyPositions(
    config: ScoutMonitorTaskConfig,
    signal: AbortSignal,
    taskRef?: InternalTask,
    bypassCache = false,
    ownApiOnly = false
  ): Promise<ScoutRawPosition[]> {
    const apiKey = String(config.apiKey || '').trim();
    const apiSecret = String(config.apiSecret || '').trim();
    if (!apiKey || !apiSecret) {
      throw new Error('缺少币安小号只读 API Key / Secret');
    }

    const offset = await this.getBinanceServerOffset();
    const signQs = (qs: string) => crypto.createHmac('sha256', apiSecret).update(qs).digest('hex');

    const needSlowProbe =
      bypassCache ||
      !taskRef?.binanceSlowProbeAt ||
      Date.now() - taskRef.binanceSlowProbeAt >= BINANCE_SLOW_PROBE_INTERVAL_MS;

    const ts1 = Date.now() + offset - 300;
    const posQs = `timestamp=${ts1}&recvWindow=60000`;
    const posUrl = `https://fapi.binance.com/fapi/v2/positionRisk?${posQs}&signature=${signQs(posQs)}`;

    let posSettled: PromiseSettledResult<any>;
    let copySettled: PromiseSettledResult<any> | null = null;
    let balSettled: PromiseSettledResult<any> | null = null;
    let walletSettled: PromiseSettledResult<any> | null = null;

    if (needSlowProbe) {
      const ts2 = Date.now() + offset - 300;
      const copyQs = `timestamp=${ts2}&recvWindow=60000`;
      const copyUrl = `https://api.binance.com/sapi/v1/copyTrading/futures/userStatus?${copyQs}&signature=${signQs(
        copyQs
      )}`;

      const ts3 = Date.now() + offset - 300;
      const balQs = `timestamp=${ts3}&recvWindow=60000`;
      const balUrl = `https://fapi.binance.com/fapi/v2/balance?${balQs}&signature=${signQs(balQs)}`;

      const ts4 = Date.now() + offset - 300;
      const walletQs = `quoteAsset=USDT&timestamp=${ts4}&recvWindow=60000`;
      const walletUrl = `https://api.binance.com/sapi/v1/asset/wallet/balance?${walletQs}&signature=${signQs(
        walletQs
      )}`;

      [posSettled, copySettled, balSettled, walletSettled] = await Promise.allSettled([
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
        privateHttpRequest(walletUrl, {
          method: 'GET',
          headers: { 'X-MBX-APIKEY': apiKey },
          signal,
          timeoutMs: 6000,
        }),
      ]);
      if (taskRef && !taskRef.disposed) {
        taskRef.binanceSlowProbeAt = Date.now();
      }
    } else {
      [posSettled] = await Promise.allSettled([
        privateHttpRequest(posUrl, {
          method: 'GET',
          headers: { 'X-MBX-APIKEY': apiKey },
          signal,
          timeoutMs: UPSTREAM_TIMEOUT_MS,
        }),
      ]);
    }

    let fapiAvailUsdt: number | null = taskRef?.binanceCachedFapiAvailUsdt ?? null;
    let fapiTotalUsdt: number | null = taskRef?.binanceCachedFapiTotalUsdt ?? null;
    if (
      balSettled &&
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
        if (Number.isFinite(total)) {
          fapiTotalUsdt = Math.round(total * 100) / 100;
        }
        if (Number.isFinite(avail)) {
          fapiAvailUsdt = Math.round(avail * 100) / 100;
          if (taskRef && !taskRef.disposed) {
            taskRef.subAccountBalance = {
              availableUsdt: fapiAvailUsdt,
              totalWalletUsdt: fapiTotalUsdt ?? fapiAvailUsdt,
              updatedAt: Date.now(),
            };
          }
        }
      }
    }

    let copyWalletUsdt: number | null = taskRef?.binanceCachedCopyWalletUsdt ?? null;
    let walletBalanceError = taskRef?.binanceCachedWalletBalErr ?? '';
    if (walletSettled) {
      walletBalanceError = '';
      if (walletSettled.status === 'fulfilled') {
        const wRes = walletSettled.value;
        const wData = wRes.data;
        if (wRes.ok && Array.isArray(wData)) {
          const copyWallet = wData.find((w: any) =>
            /copy/i.test(String(w?.walletName || w?.wallet || ''))
          );
          if (copyWallet) {
            const bal = parseFloat(String(copyWallet.balance ?? copyWallet.amount ?? ''));
            if (Number.isFinite(bal)) {
              copyWalletUsdt = Math.round(bal * 100) / 100;
              if (
                taskRef &&
                !taskRef.disposed &&
                copyWalletUsdt > 0 &&
                (fapiAvailUsdt === null || fapiAvailUsdt <= 0)
              ) {
                taskRef.subAccountBalance = {
                  availableUsdt: copyWalletUsdt,
                  totalWalletUsdt: copyWalletUsdt,
                  updatedAt: Date.now(),
                };
              }
            }
          } else {
            copyWalletUsdt = 0;
          }
        } else if (wData && typeof wData.code === 'number' && wData.code < 0) {
          walletBalanceError = `${wData.code}: ${String(wData.msg || '受限')}`;
        } else if (!wRes.ok) {
          walletBalanceError = String(
            wData?.msg || (wRes.status ? `HTTP ${wRes.status}` : '请求受限')
          );
        }
      } else {
        walletBalanceError = String(walletSettled.reason?.message || walletSettled.reason || '请求失败');
      }
    }
    if (taskRef && !taskRef.disposed && needSlowProbe) {
      taskRef.binanceCachedFapiAvailUsdt = fapiAvailUsdt;
      taskRef.binanceCachedFapiTotalUsdt = fapiTotalUsdt;
      taskRef.binanceCachedCopyWalletUsdt = copyWalletUsdt;
      taskRef.binanceCachedWalletBalErr = walletBalanceError;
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
      const rawOpen = Number(item.openTime ?? item.updateTime ?? item.time ?? 0);
      const openTime = Number.isFinite(rawOpen) && rawOpen > 0 ? rawOpen : undefined;
      const rawLever = parseFloat(item.leverage ?? '0');
      const leverage = Number.isFinite(rawLever) && rawLever > 0 ? rawLever : undefined;
      const rawMarginType = String(item.marginType ?? item.marginMode ?? '').toLowerCase();
      const marginMode: 'CROSS' | 'ISOLATED' | undefined =
        rawMarginType === 'isolated' || item.isolated === true
          ? 'ISOLATED'
          : rawMarginType === 'cross' || item.isolated === false
            ? 'CROSS'
            : undefined;
      const rawLiq = parseFloat(item.liquidationPrice ?? '0');
      const liquidationPrice = Number.isFinite(rawLiq) && rawLiq > 0 ? rawLiq : undefined;
      const rawNotional = Math.abs(parseFloat(item.notional ?? item.notionalValue ?? '0'));
      const notionalUsdt =
        Number.isFinite(rawNotional) && rawNotional > 0
          ? rawNotional
          : Math.abs(rawAmt) * (markPrice || entryPrice || 0);
      const rawMargin = parseFloat(
        item.isolatedMargin ?? item.initialMargin ?? item.isolatedWallet ?? item.margin ?? '0'
      );
      const marginUsdt =
        Number.isFinite(rawMargin) && rawMargin > 0
          ? rawMargin
          : notionalUsdt > 0 && leverage && leverage > 0
            ? notionalUsdt / leverage
            : undefined;
      const key = `${symbol}_${positionSide}`;

      merged.set(key, {
        symbol,
        positionSide,
        positionAmt: Math.abs(rawAmt),
        entryPrice,
        markPrice,
        unRealizedProfit,
        ...(leverage !== undefined ? { leverage } : {}),
        ...(marginMode ? { marginMode } : {}),
        ...(marginUsdt !== undefined ? { marginUsdt } : {}),
        ...(notionalUsdt > 0 ? { notionalUsdt } : {}),
        ...(liquidationPrice !== undefined ? { liquidationPrice } : {}),
        ...(openTime !== undefined ? { openTime } : {}),
        updateTime,
        source,
      });
    };

    let anySuccess = false;
    let firstAuthErr = '';
    let sapiLeadPortfolioId = taskRef?.binanceCachedSapiLeadPortfolioId || '';
    let sapiStatusNote = taskRef?.binanceCachedSapiStatusNote || '';

    if (copySettled) {
      sapiLeadPortfolioId = '';
      sapiStatusNote = '';
      if (copySettled.status === 'fulfilled') {
        const d = copySettled.value.data;
        if (d && typeof d.code === 'number' && d.code < 0) {
          firstAuthErr = firstAuthErr || `${d.code}: ${d.msg}`;
          sapiStatusNote = `userStatus ${d.code}（需TRADE/带单权限，不返回跟随者子仓）`;
        } else if (copySettled.value.ok && d) {
          anySuccess = true;
          sapiLeadPortfolioId = String(d.leadPortfolioId || d.data?.leadPortfolioId || '').trim();
          const leadFlag = d.data?.isLeadTrader ?? d.isLeadTrader;
          if (typeof leadFlag === 'boolean') {
            sapiStatusNote = `userStatus isLeadTrader=${leadFlag}（不返回跟随者子仓）`;
          }
          const lists = [d.positions, d.positionList, d.copyPositions, d.data?.positions, d.data?.copyPositions];
          for (const list of lists) {
            if (Array.isArray(list)) list.forEach((p) => extractItem(p, '币安只读SAPI'));
          }
        } else if (!copySettled.value.ok) {
          const errHint = String(
            (typeof d === 'string' ? d : d?.msg) || copySettled.value.status || ''
          );
          const codeMatch = errHint.match(/(-\d{4})/);
          sapiStatusNote = codeMatch
            ? `userStatus ${codeMatch[1]}（不返回跟随者子仓）`
            : 'userStatus 受限（不返回跟随者子仓）';
        }
      }
      if (taskRef && !taskRef.disposed) {
        taskRef.binanceCachedSapiLeadPortfolioId = sapiLeadPortfolioId;
        taskRef.binanceCachedSapiStatusNote = sapiStatusNote;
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

    let nextProbeNotice: string | undefined;
    let isCopyWalletOnlyMode = false;
    const nowTs = Date.now();
    const binanceProbeTrace = [
      `fapi/v2/positionRisk: ${merged.size} 笔`,
      ...(copyWalletUsdt !== null
        ? [`Copy Trading 钱包: ${copyWalletUsdt.toFixed(2)} U`]
        : walletBalanceError
          ? [`Copy Trading 钱包查询受限 (${walletBalanceError.slice(0, 42)})`]
          : []),
      ...(sapiStatusNote ? [sapiStatusNote] : []),
    ];

    // 优先记录小号自身私有持仓：只要 fapi / sapi 返回活跃持仓，绝对不再请求带单直读兜底
    if (merged.size > 0) {
      this.recordBinanceBalanceAndMeta(config, copyWalletUsdt, fapiAvailUsdt, fapiTotalUsdt, walletBalanceError);
      if (taskRef && !taskRef.disposed) {
        taskRef.binanceCopyWalletOnly = false;
        taskRef.binanceCopyWalletUsdt = copyWalletUsdt;
        taskRef.binanceCopyWalletError = walletBalanceError || undefined;
        taskRef.binanceSapiStatusNote = sapiStatusNote || undefined;
        taskRef.sapiJoinedLeadPortfolioId = sanitizePortfolioId(sapiLeadPortfolioId, 'BINANCE') || undefined;
        taskRef.leadFallbackRateLimited = false;
        taskRef.leadFallbackError = undefined;
        taskRef.leadFallbackCooldownUntil = undefined;
        taskRef.leadFallbackConsecutiveRateLimits = 0;
        taskRef.walletProbeNotice = undefined;
        taskRef.lastProbeNoticeLogged = undefined;
        taskRef.lastProbeTrace = binanceProbeTrace;
        taskRef.lastProbeAt = nowTs;
      }
      return Array.from(merged.values());
    }

    // 若上一次存在小号自身 fapi/sapi/WS 持仓而本轮已归零，先通过自身签名成交接口 (/fapi/v1/userTrades) 瞬时核实平仓事实，严防触发带单兜底
    if (taskRef && !taskRef.disposed && taskRef.baselineInitialized && !signal.aborted) {
      const ownClosingSymbols = new Set<string>();
      for (const prevPos of taskRef.lastSnapshot.values()) {
        if (!/带单直读兜底/.test(String(prevPos.source || ''))) {
          ownClosingSymbols.add(prevPos.symbol);
        }
      }
      if (ownClosingSymbols.size > 0) {
        const symsToVerify = Array.from(ownClosingSymbols).slice(0, 2);
        for (const sym of symsToVerify) {
          if (signal.aborted) break;
          taskRef.lastOwnFapiCloseAtBySymbol = taskRef.lastOwnFapiCloseAtBySymbol || new Map();
          taskRef.lastOwnFapiCloseAtBySymbol.set(sym, nowTs);
          const recentFillAt = taskRef.lastOrderFillHintAtBySymbol.get(sym) || 0;
          if (nowTs - recentFillAt > 15_000) {
            try {
              const tradeTs = Date.now() + offset - 300;
              const tradeQs = `symbol=${encodeURIComponent(sym)}&limit=5&timestamp=${tradeTs}&recvWindow=60000`;
              const tradeUrl = `https://fapi.binance.com/fapi/v1/userTrades?${tradeQs}&signature=${signQs(tradeQs)}`;
              const tradeRes = await privateHttpRequest(tradeUrl, {
                method: 'GET',
                headers: { 'X-MBX-APIKEY': apiKey },
                signal,
                timeoutMs: 4000,
              });
              if (tradeRes.ok && Array.isArray(tradeRes.data) && tradeRes.data.length > 0) {
                this.ingestBinanceUserTrades(config.scoutId, config.scoutName, tradeRes.data);
                const latestTrade = tradeRes.data[tradeRes.data.length - 1];
                const tTime = Number(latestTrade?.time || 0);
                if (Number.isFinite(tTime) && nowTs - tTime <= 180_000) {
                  taskRef.lastOrderFillHintAtBySymbol.set(sym, nowTs);
                  taskRef.lastOwnFapiEventAt = nowTs;
                }
              }
            } catch {}
          }
        }
      }
    }

    // 清理超过 3 分钟的自身平仓防复活记录
    if (taskRef?.lastOwnFapiCloseAtBySymbol) {
      for (const [sym, closedAt] of taskRef.lastOwnFapiCloseAtBySymbol.entries()) {
        if (nowTs - closedAt > 180_000) {
          taskRef.lastOwnFapiCloseAtBySymbol.delete(sym);
        }
      }
    }

    const boundLeadId =
      sanitizePortfolioId(config.leadPortfolioId, 'BINANCE') ||
      sanitizePortfolioId(sapiLeadPortfolioId, 'BINANCE');
    const copyWalletDesc =
      copyWalletUsdt !== null && copyWalletUsdt > 0
        ? `检测到跟单子钱包 (Copy Trading) 余额 ${copyWalletUsdt.toFixed(2)} USDT，`
        : '';

    const prevFallbackPositions = taskRef
      ? Array.from(taskRef.lastSnapshot.values()).filter((p) => {
          if (!/带单直读兜底/.test(String(p.source || ''))) return false;
          const closedAt = taskRef.lastOwnFapiCloseAtBySymbol?.get(p.symbol) || 0;
          return nowTs - closedAt > 30_000;
        })
      : [];

    const hasCopyWalletBalance = copyWalletUsdt !== null && copyWalletUsdt > 0;
    const hasFapiBalance = fapiAvailUsdt !== null && fapiAvailUsdt > 0;
    const ownFapiRecentlyActive = Boolean(
      taskRef?.lastOwnFapiEventAt && nowTs - taskRef.lastOwnFapiEventAt < 5 * 60_000
    );

    const taskMetaForRoute = this.getTargetMeta(config.scoutId);
    const knownPrivateOrHidden = Boolean(
      detectPrivateLeadTarget({
        isPrivate: taskMetaForRoute?.isPrivate ?? config.isPrivate,
        inviteCode: taskMetaForRoute?.inviteCode ?? config.inviteCode,
        privateDetectReason: taskMetaForRoute?.privateDetectReason ?? config.privateDetectReason,
      }).isPrivate ||
        taskRef?.lastBinanceDetailInfo?.portfolioType === 'PRIVATE' ||
        taskMetaForRoute?.isPositionPublic === false ||
        taskRef?.lastBinanceDetailInfo?.positionShow === false
    );
    // 严格门禁：凡确认属于私域或已隐藏持仓（positionShow=false），禁止撞击 bapi；公域公开持仓由一级路由直读，此处仅兼容未绑定前端ID的动态发现兜底
    const allowLeadFallback = Boolean(
      !ownApiOnly &&
        !knownPrivateOrHidden &&
        boundLeadId &&
        (hasCopyWalletBalance ||
          (copyWalletUsdt === null && !hasFapiBalance && !ownFapiRecentlyActive))
    );

    if (ownApiOnly) {
      // 小号自身成交/WS 对账通道：绝不触发 bapi 带单兜底；保留现有非冲突状态直接返回自身持仓
      this.recordBinanceBalanceAndMeta(config, copyWalletUsdt, fapiAvailUsdt, fapiTotalUsdt, walletBalanceError);
      if (taskRef && !taskRef.disposed) {
        taskRef.binanceCopyWalletOnly = false;
        taskRef.binanceCopyWalletUsdt = copyWalletUsdt;
        taskRef.binanceCopyWalletError = walletBalanceError || undefined;
        taskRef.binanceSapiStatusNote = sapiStatusNote || undefined;
      }
      return Array.from(merged.values());
    }

    if (allowLeadFallback && boundLeadId) {
      if (hasCopyWalletBalance) {
        isCopyWalletOnlyMode = true;
      }

      const posCd = getBinancePositionRateLimitState();
      const taskCdRemainingMs = Math.max(0, (taskRef?.leadFallbackCooldownUntil || 0) - nowTs);
      const effectiveCdMs = Math.max(posCd.active ? posCd.remainingMs : 0, taskCdRemainingMs);

      if (effectiveCdMs > 0) {
        // 带单兜底处于独立冷却中：绝不发出 bapi 请求，绝不让小号任务变红报错，保留已有兜底快照严防 90801003 误触发空仓平仓
        if (taskRef && !taskRef.disposed) {
          taskRef.leadFallbackRateLimited = true;
          taskRef.leadFallbackError = BINANCE_RATE_LIMIT_FRIENDLY_MSG;
        }
        const canRetainFallback = Boolean(
          hasCopyWalletBalance || copyWalletUsdt === null || copyWalletUsdt > 0
        );
        if (canRetainFallback) {
          for (const prevPos of prevFallbackPositions) {
            merged.set(`${prevPos.symbol}_${prevPos.positionSide}`, prevPos);
          }
          if (prevFallbackPositions.length > 0) {
            isCopyWalletOnlyMode = true;
          }
        }
        const cdSec = Math.max(1, Math.ceil(effectiveCdMs / 1000));
        nextProbeNotice = `${copyWalletDesc}普通合约 (fapi) 持仓为 0；带单直读兜底处于 90801003 独立冷却 (${cdSec}s)，小号自身 WS/API 监听正常不受影响`;
      } else {
        let fallbackPositions: ScoutRawPosition[] = [];
        let fallbackErr = '';
        let fallbackSucceeded = false;
        let isRateLimitErr = false;
        let errCooldownMs = 0;

        // 后台周期轮询禁止穿透公共缓存池，必须依赖单飞合并 + 6s 缓存保护防 90801003；仅手动点击强制刷新时才 bypassCache
        const shouldBypassLeadCache = Boolean(bypassCache);
        try {
          fallbackPositions = await this.fetchPublicLeadPositionsPooled(
            { ...config, leadPortfolioId: boundLeadId },
            signal,
            shouldBypassLeadCache
          );
          fallbackSucceeded = true;
        } catch (err: any) {
          fallbackErr = String(err?.message || '带单公开持仓暂不可读');
          isRateLimitErr =
            err instanceof BinanceRateLimitPollError ||
            /90801003|429|频率限制/i.test(fallbackErr);
          if (err instanceof BinanceRateLimitPollError) {
            errCooldownMs = err.cooldownRemainingMs;
          }
        }

        // 仅在首次拉取成功且返回 0 条时，才按 10 分钟低频节流探测 detail；若报错/限流严禁二次撞击 bapi
        let detailInfo: {
          portfolioType?: string;
          positionShow?: boolean;
          publicLeadPortfolioId?: string | null;
        } | null = taskRef?.lastBinanceDetailInfo ?? null;
        const needDetailProbe =
          fallbackSucceeded &&
          fallbackPositions.length === 0 &&
          !signal.aborted &&
          (!taskRef?.lastBinanceDetailCheckAt ||
            nowTs - taskRef.lastBinanceDetailCheckAt > 600_000);
        if (needDetailProbe) {
          const freshDetail = await fetchBinanceLeadPortfolioDetailDirect(boundLeadId, {
            timeoutMs: 6000,
            proxyUrl: config.proxyUrl,
          }).catch(() => null);
          if (freshDetail?.success) {
            detailInfo = {
              portfolioType: freshDetail.portfolioType,
              positionShow: freshDetail.positionShow,
              publicLeadPortfolioId: freshDetail.publicLeadPortfolioId,
            };
            if (taskRef && !taskRef.disposed) {
              taskRef.lastBinanceDetailCheckAt = Date.now();
              taskRef.lastBinanceDetailInfo = detailInfo;
            }
          }
        }
        if (fallbackSucceeded && fallbackPositions.length === 0 && !signal.aborted) {
          const altId = sanitizePortfolioId(detailInfo?.publicLeadPortfolioId || undefined, 'BINANCE');
          if (altId && altId !== boundLeadId && detailInfo?.positionShow !== false) {
            try {
              fallbackPositions = await this.fetchPublicLeadPositionsPooled(
                { ...config, leadPortfolioId: altId },
                signal,
                shouldBypassLeadCache
              );
            } catch (altErr: any) {
              const altMsg = String(altErr?.message || '');
              if (
                altErr instanceof BinanceRateLimitPollError ||
                /90801003|429|频率限制/i.test(altMsg)
              ) {
                fallbackSucceeded = false;
                fallbackErr = altMsg || BINANCE_RATE_LIMIT_FRIENDLY_MSG;
                isRateLimitErr = true;
                if (altErr instanceof BinanceRateLimitPollError) {
                  errCooldownMs = altErr.cooldownRemainingMs;
                }
              }
            }
          }
        }

        if (fallbackSucceeded) {
          if (taskRef && !taskRef.disposed) {
            taskRef.leadFallbackCooldownUntil = undefined;
            taskRef.leadFallbackConsecutiveRateLimits = 0;
            taskRef.leadFallbackRateLimited = false;
            taskRef.leadFallbackError = undefined;
          }

          // 过滤掉小号自身 fapi 在 30 秒内刚刚明确平仓的币种，杜绝滞后带单快照“复活”已平仓位
          const filteredFallback = fallbackPositions.filter((p) => {
            const closedAt = taskRef?.lastOwnFapiCloseAtBySymbol?.get(p.symbol) || 0;
            return nowTs - closedAt > 30_000;
          });

          if (filteredFallback.length > 0) {
            isCopyWalletOnlyMode = true;
            for (const p of filteredFallback) {
              merged.set(`${p.symbol}_${p.positionSide}`, {
                ...p,
                source: '币安带单直读兜底',
              });
            }
            nextProbeNotice = `${copyWalletDesc}普通合约无持仓，已通过节流单飞带单兜底同步 ${filteredFallback.length} 个活跃仓位（小号 WS 优先在线）`;
          } else {
            const traderLabel = config.boundTraderNickname || boundLeadId;
            const isPrivatePortfolio = detailInfo?.portfolioType === 'PRIVATE';
            if (isPrivatePortfolio) {
              nextProbeNotice = `私域带单「${traderLabel}」不在程序内跟单，请在手机 App 操作；${copyWalletDesc}程序侧持续记录小号自身可获取的开平仓与资金流水。`;
            } else if (detailInfo?.positionShow === false) {
              nextProbeNotice = `${copyWalletDesc}带单员「${traderLabel}」未公开实时持仓；程序侧记录小号自身开平仓与资金流水。`;
            } else {
              nextProbeNotice = `${copyWalletDesc}fapi 当前无持仓，公开通道暂无仓位。`;
            }
          }
        } else {
          // 带单直读兜底报错或 90801003 限流：隔离冷却，保留上次兜底持仓不误平仓，且绝不抛错中断小号自身任务
          if (taskRef && !taskRef.disposed) {
            if (isRateLimitErr) {
              const prevStreak = taskRef.leadFallbackConsecutiveRateLimits || 0;
              const stepIdx = Math.min(prevStreak, BINANCE_LEAD_FALLBACK_COOLDOWN_STEPS_MS.length - 1);
              const cdMs = Math.max(
                BINANCE_LEAD_FALLBACK_COOLDOWN_STEPS_MS[stepIdx],
                errCooldownMs,
                getBinancePositionRateLimitState().remainingMs
              );
              taskRef.leadFallbackConsecutiveRateLimits = Math.min(
                prevStreak + 1,
                BINANCE_LEAD_FALLBACK_COOLDOWN_STEPS_MS.length
              );
              taskRef.leadFallbackCooldownUntil = Date.now() + cdMs;
              taskRef.leadFallbackRateLimited = true;
              taskRef.leadFallbackError = BINANCE_RATE_LIMIT_FRIENDLY_MSG;
            } else {
              taskRef.leadFallbackRateLimited = false;
              taskRef.leadFallbackError = fallbackErr;
            }
          }
          for (const prevPos of prevFallbackPositions) {
            merged.set(`${prevPos.symbol}_${prevPos.positionSide}`, prevPos);
          }
          if (prevFallbackPositions.length > 0) {
            isCopyWalletOnlyMode = true;
          }
          nextProbeNotice = isRateLimitErr
            ? `${copyWalletDesc}带单直读触发 90801003 独立冷却，小号自身 WS/API 记录正常。`
            : `${copyWalletDesc}fapi 无持仓（公开通道暂不可读：${fallbackErr}），小号自身记录通道正常。`;
        }
      }
    } else {
      // 未启用带单兜底（如正常使用小号 fapi 合约交易且 Copy Wallet 余额为 0）：清理兜底状态，纯粹走小号自身 WS + fapi/sapi
      if (taskRef && !taskRef.disposed) {
        taskRef.leadFallbackRateLimited = false;
        taskRef.leadFallbackError = undefined;
        taskRef.leadFallbackCooldownUntil = undefined;
      }
      if (hasCopyWalletBalance) {
        isCopyWalletOnlyMode = true;
        if (!boundLeadId) {
          nextProbeNotice = `${copyWalletDesc}私域/跟单钱包不在程序内跟单，请在手机 App 操作；程序侧侧重记录小号自身可获取的开平仓与资金流水。`;
        }
      } else if (walletBalanceError && !boundLeadId) {
        nextProbeNotice = `fapi 无持仓；跟单钱包查询受限（${walletBalanceError}），私域跟单请在币安 App 查看。`;
      }
    }

    const sanitizedSapiId = sanitizePortfolioId(sapiLeadPortfolioId, 'BINANCE');
    const taskMeta = this.getTargetMeta(config.scoutId);
    const resolvedPrivateCheck = detectPrivateLeadTarget({
      isPrivate: taskMeta?.isPrivate ?? config.isPrivate,
      inviteCode: taskMeta?.inviteCode ?? config.inviteCode,
      privateDetectReason: taskMeta?.privateDetectReason ?? config.privateDetectReason,
      probeNotice: nextProbeNotice,
    });
    if (resolvedPrivateCheck.isPrivate && merged.size === 0 && !nextProbeNotice) {
      const traderLabel = config.boundTraderNickname || boundLeadId || '该私域带单员';
      nextProbeNotice = `本程序不能读取私域带单员任何持仓数据信号（「${traderLabel}」请在手机 App 跟单${
        walletBalanceError ? ` · 钱包读取受限：${walletBalanceError}` : ''
      }）`;
    } else if (!nextProbeNotice && merged.size === 0 && knownPrivateOrHidden && copyWalletUsdt !== null && copyWalletUsdt > 0) {
      nextProbeNotice = `无法读取持仓信息：${copyWalletDesc}普通合约 (fapi) 无仓位，币安只读 API 无法读取跟单子钱包持仓。`;
    }

    this.recordBinanceBalanceAndMeta(config, copyWalletUsdt, fapiAvailUsdt, fapiTotalUsdt, walletBalanceError);

    if (taskRef && !taskRef.disposed) {
      const prevCopyMode = Boolean(taskRef.binanceCopyWalletOnly);
      const prevCopyBal = taskRef.binanceCopyWalletUsdt ?? null;
      const prevCopyErr = taskRef.binanceCopyWalletError || '';
      taskRef.binanceCopyWalletOnly = isCopyWalletOnlyMode;
      taskRef.binanceCopyWalletUsdt = copyWalletUsdt;
      taskRef.binanceCopyWalletError = walletBalanceError || undefined;
      taskRef.binanceSapiStatusNote = sapiStatusNote || undefined;
      taskRef.sapiJoinedLeadPortfolioId = sanitizedSapiId || undefined;
      taskRef.walletProbeNotice = nextProbeNotice;
      taskRef.lastProbeTrace = binanceProbeTrace;
      taskRef.lastProbeAt = nowTs;
      if (nextProbeNotice && taskRef.lastProbeNoticeLogged !== nextProbeNotice) {
        taskRef.lastProbeNoticeLogged = nextProbeNotice;
        this.appendFilterLog(taskRef, {
          symbol: 'PROBE',
          action: 'WALLET_CHECK',
          outcome: 'RULE_FILTERED',
          detail: nextProbeNotice,
        });
      } else if (!nextProbeNotice) {
        taskRef.lastProbeNoticeLogged = undefined;
      }
      if (
        prevCopyMode !== isCopyWalletOnlyMode ||
        prevCopyBal !== copyWalletUsdt ||
        prevCopyErr !== walletBalanceError
      ) {
        this.notifyStateChange(true);
      }
    }

    return Array.from(merged.values());
  }

  private async queryOkxReadOnlyPositions(
    config: ScoutMonitorTaskConfig,
    signal: AbortSignal,
    taskRef?: InternalTask,
    bypassCache = false
  ): Promise<ScoutRawPosition[]> {
    const apiKey = String(config.apiKey || '').trim();
    const apiSecret = String(config.apiSecret || '').trim();
    const passphrase = String(config.passphrase || '').trim();
    if (!apiKey || !apiSecret || !passphrase) {
      throw new Error('缺少欧易小号只读 API Key / Secret / Passphrase');
    }

    const pickFirstFinite = (...vals: unknown[]): number | null => {
      for (const v of vals) {
        if (v === null || v === undefined) continue;
        const s = String(v).trim();
        if (!s) continue;
        const n = Number(s);
        if (Number.isFinite(n)) return n;
      }
      return null;
    };

    const pickFirstNonZero = (...vals: unknown[]): number => {
      for (const v of vals) {
        if (v === null || v === undefined) continue;
        const s = String(v).trim();
        if (!s) continue;
        const n = Number(s);
        if (Number.isFinite(n) && Math.abs(n) > 0) return n;
      }
      return 0;
    };

    const ctValMap = await this.getOkxCtValMap();
    const probeTrace: string[] = [];
    const nowTs = Date.now();
    const okxPublicHeaders = {
      Accept: 'application/json',
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    };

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
    let accOk = accRes.ok && String(accRes.data?.code) === '0';
    let accRows: any[] = accOk && Array.isArray(accRes.data?.data) ? accRes.data.data : [];
    let activeAccCount = accRows.filter(
      (r) => Math.abs(pickFirstNonZero(r?.pos, r?.availPos, r?.posAmt, r?.sz)) > 0
    ).length;
    probeTrace.push(
      accOk
        ? `普通仓(SWAP): ${activeAccCount}条`
        : `普通仓(SWAP): 失败(${accRes.data?.code || accRes.status || 'ERR'})`
    );

    const seenSubPosIds = new Set<string>();
    const copySubRows: any[] = [];
    const pushUniqueSubRows = (rows: any[], target: any[] = copySubRows) => {
      for (const r of rows) {
        if (!r || typeof r !== 'object') continue;
        const subId = String(
          r.subPosId ||
            r.tradeItemId ||
            (Array.isArray(r.detailIds) && r.detailIds.length > 0 ? r.detailIds.join(',') : '') ||
            ''
        ).trim();
        if (subId) {
          if (seenSubPosIds.has(subId)) continue;
          seenSubPosIds.add(subId);
        }
        target.push(r);
      }
    };

    const subPaths = [
      { label: '跟单子仓(SWAP+copy)', path: '/api/v5/copytrading/current-subpositions?instType=SWAP&subPosType=copy' },
      { label: '跟单子仓(copy)', path: '/api/v5/copytrading/current-subpositions?subPosType=copy' },
      { label: '跟单子仓(SWAP)', path: '/api/v5/copytrading/current-subpositions?instType=SWAP' },
      { label: '跟单子仓(无参)', path: '/api/v5/copytrading/current-subpositions' },
    ];
    let subOk = false;
    let lastSubStatus = 0;
    let lastSubCode = '';
    let lastSubMsg = '';
    let subRestricted59263 = Boolean(taskRef?.okx59263Fallback);

    const shouldSkipSubAttempt =
      !bypassCache &&
      Boolean(taskRef?.okx59263Fallback) &&
      nowTs < (taskRef?.okx59263RetrySubAfter || 0);

    if (shouldSkipSubAttempt) {
      lastSubCode = '59263';
      lastSubMsg = 'Only traders on the allowlist';
      probeTrace.push('跟单子仓: 59263直读降级中(跳过)');
    } else {
      for (const sp of subPaths) {
        await sleep(90);
        if (signal.aborted) throw new Error('Task aborted');
        const subRes = await fetchSigned(sp.path);
        const ok = subRes.ok && String(subRes.data?.code) === '0';
        if (ok) {
          subOk = true;
          subRestricted59263 = false;
          if (taskRef) {
            taskRef.okx59263Fallback = false;
            taskRef.okx59263RetrySubAfter = undefined;
          }
          const list = Array.isArray(subRes.data?.data) ? subRes.data.data : [];
          const beforeLen = copySubRows.length;
          pushUniqueSubRows(list);
          probeTrace.push(`${sp.label}: ${copySubRows.length - beforeLen}条`);
          if (copySubRows.length > 0) break;
        } else {
          lastSubStatus = subRes.status;
          lastSubCode = String(subRes.data?.code || subRes.status || '');
          if (subRes.data?.msg) lastSubMsg = String(subRes.data.msg);
          probeTrace.push(`${sp.label}: 失败(${lastSubCode || 'ERR'})`);
          if (lastSubCode === '59263' || /allowlist/i.test(lastSubMsg)) {
            subRestricted59263 = true;
            if (taskRef) {
              taskRef.okx59263Fallback = true;
              taskRef.okx59263RetrySubAfter = Date.now() + 60_000;
            }
            break;
          }
        }
      }
    }

    // 兜底：若 SWAP 普通仓与跟单子仓均为空，补充一次无 instType 过滤的 /api/v5/account/positions 探测（59263高频模式跳过以提速）
    if (activeAccCount === 0 && copySubRows.length === 0 && !subRestricted59263 && !signal.aborted) {
      await sleep(80);
      const allAccRes = await fetchSigned('/api/v5/account/positions').catch(() => null);
      if (allAccRes?.ok && String(allAccRes.data?.code) === '0' && Array.isArray(allAccRes.data?.data)) {
        accOk = true;
        const extraRows = allAccRes.data.data;
        const extraActive = extraRows.filter(
          (r: any) => Math.abs(pickFirstNonZero(r?.pos, r?.availPos, r?.posAmt, r?.sz)) > 0
        );
        if (extraActive.length > 0) {
          accRows = extraRows;
          activeAccCount = extraActive.length;
        }
        probeTrace.push(`普通仓(全量兜底): ${extraActive.length}条`);
      }
    }

    // 兜底：若普通仓与跟单子仓均为空，且非私域带单员时，直接穿透读取 current-lead-traders / 已绑定带单员实时仓位（支持 ecotrade 公开带单详情）
    const okxMeta = this.getTargetMeta(config.scoutId);
    const okxIsPrivateTarget = Boolean(
      detectPrivateLeadTarget({
        isPrivate: okxMeta?.isPrivate ?? config.isPrivate,
        inviteCode: okxMeta?.inviteCode ?? config.inviteCode,
        privateDetectReason: okxMeta?.privateDetectReason ?? config.privateDetectReason,
      }).isPrivate
    );
    const leadDirectRows: any[] = [];
    const leadDirectHitLabels: string[] = [];
    if (activeAccCount === 0 && copySubRows.length === 0 && !okxIsPrivateTarget && !signal.aborted) {
      const uniqueCodes = new Set<string>();
      const canReuseCachedLeads =
        !bypassCache &&
        Array.isArray(taskRef?.okxCachedLeadCodes) &&
        taskRef.okxCachedLeadCodes.length > 0 &&
        Date.now() - (taskRef.okxLeadListRefreshAt || 0) < OKX_SLOW_PROBE_INTERVAL_MS;

      if (canReuseCachedLeads && taskRef?.okxCachedLeadCodes) {
        for (const c of taskRef.okxCachedLeadCodes) {
          if (c) uniqueCodes.add(c);
        }
      } else {
        await sleep(70);
        const leadListRes = await fetchSigned('/api/v5/copytrading/current-lead-traders?instType=SWAP').catch(() => null);
        let leadList: any[] =
          leadListRes?.ok && String(leadListRes.data?.code) === '0' && Array.isArray(leadListRes.data?.data)
            ? leadListRes.data.data
            : [];
        if (leadList.length === 0 && !signal.aborted) {
          await sleep(70);
          const leadAllRes = await fetchSigned('/api/v5/copytrading/current-lead-traders').catch(() => null);
          if (leadAllRes?.ok && String(leadAllRes.data?.code) === '0' && Array.isArray(leadAllRes.data?.data)) {
            leadList = leadAllRes.data.data;
          }
        }
        for (const lt of leadList) {
          const uc = String(lt?.uniqueCode || '').trim();
          const un = String(lt?.uniqueName || '').trim();
          if (uc) uniqueCodes.add(uc);
          if (un) uniqueCodes.add(un);
        }
        if (taskRef) {
          taskRef.okxCachedLeadCodes = Array.from(uniqueCodes);
          taskRef.okxLeadListRefreshAt = Date.now();
        }
      }

      const boundId = sanitizePortfolioId(config.leadPortfolioId, 'OKX');
      if (boundId) uniqueCodes.add(boundId);
      const targetCodeList = Array.from(uniqueCodes).slice(0, 4);
      if (targetCodeList.length > 0) {
        probeTrace.push(`带单员列表: ${targetCodeList.length}人(${targetCodeList.slice(0, 2).join(',')})`);
      }

      for (const uc of targetCodeList) {
        if (signal.aborted) break;
        let usedRows: any[] | null = null;

        // 1) 优先直读欧易 ecotrade 带单员实时持仓详情（接受数字 uniqueName，绕过普通跟单者 59263 限制）
        const ecoDetailRes = await this.fetchJsonSafe(
          `https://www.okx.com/priapi/v5/ecotrade/public/trader/position-detail?uniqueName=${encodeURIComponent(uc)}&instType=SWAP`,
          { method: 'GET', headers: okxPublicHeaders },
          signal
        ).catch(() => null);
        if (ecoDetailRes?.status === 429 || String(ecoDetailRes?.data?.code) === '50011') {
          throw new Error('HTTP 429: 欧易带单员直读接口频控 (50011)，自动退避重试');
        }
        if (ecoDetailRes?.ok && String(ecoDetailRes.data?.code) === '0' && Array.isArray(ecoDetailRes.data?.data)) {
          usedRows = ecoDetailRes.data.data;
        }

        // 2) 若 position-detail 未返回记录，补充尝试 position-summary
        if ((usedRows === null || usedRows.length === 0) && !signal.aborted) {
          const ecoSumRes = await this.fetchJsonSafe(
            `https://www.okx.com/priapi/v5/ecotrade/public/trader/position-summary?uniqueName=${encodeURIComponent(uc)}&instType=SWAP`,
            { method: 'GET', headers: okxPublicHeaders },
            signal
          ).catch(() => null);
          if (
            ecoSumRes?.ok &&
            String(ecoSumRes.data?.code) === '0' &&
            Array.isArray(ecoSumRes.data?.data) &&
            ecoSumRes.data.data.length > 0
          ) {
            usedRows = ecoSumRes.data.data;
          }
        }

        // 3) 兼容 16 位 hex uniqueCode 的 v5 公开接口
        if ((usedRows === null || usedRows.length === 0) && !signal.aborted) {
          const pubLeadRes = await this.fetchJsonSafe(
            `https://www.okx.com/api/v5/copytrading/public-current-subpositions?instType=SWAP&uniqueCode=${encodeURIComponent(uc)}`,
            { method: 'GET', headers: okxPublicHeaders },
            signal
          ).catch(() => null);
          if (
            pubLeadRes?.ok &&
            String(pubLeadRes.data?.code) === '0' &&
            Array.isArray(pubLeadRes.data?.data) &&
            pubLeadRes.data.data.length > 0
          ) {
            usedRows = pubLeadRes.data.data;
          }
        }

        // 4) 若未命中 59263 限制且仍未获取到结果，兜底调用一次签名 lead 子仓位接口
        if (usedRows === null && !subRestricted59263 && !signal.aborted) {
          await sleep(80);
          const signedLeadRes = await fetchSigned(
            `/api/v5/copytrading/current-subpositions?subPosType=lead&uniqueCode=${encodeURIComponent(uc)}`
          ).catch(() => null);
          if (signedLeadRes?.ok && String(signedLeadRes.data?.code) === '0' && Array.isArray(signedLeadRes.data?.data)) {
            usedRows = signedLeadRes.data.data;
          }
        }

        if (usedRows && usedRows.length > 0) {
          pushUniqueSubRows(usedRows, leadDirectRows);
          for (const row of usedRows) {
            if (row?.instId) {
              leadDirectHitLabels.push(String(row.instId));
            } else if (pickFirstNonZero(row?.margin, row?.imr, row?.notionalUsd) > 0) {
              const sideTxt = String(row?.posSide || row?.side || '').toUpperCase();
              leadDirectHitLabels.push(sideTxt ? `隐私合约·${sideTxt}` : '隐私合约');
            }
          }
        }
      }
      if (targetCodeList.length > 0) {
        const preview = Array.from(new Set(leadDirectHitLabels)).slice(0, 3).join(',');
        probeTrace.push(`带单直读: ${leadDirectRows.length}条${preview ? `(${preview})` : ''}`);
      }
    }

    const copyMarginUsed = copySubRows.reduce((acc, row) => {
      const m = pickFirstNonZero(row?.margin, row?.imr);
      if (m > 0) return acc + m;
      const notional = pickFirstNonZero(row?.notionalUsd);
      const lever = pickFirstNonZero(row?.lever);
      if (notional > 0 && lever > 0) return acc + notional / lever;
      return acc;
    }, 0);

    if (taskRef && !taskRef.disposed) {
      let fundingUsdt: number | null = taskRef.subAccountBalance?.fundingUsdt ?? null;
      let balanceError: string | undefined;
      const canReuseCachedBalance =
        !bypassCache &&
        Boolean(taskRef.subAccountBalance?.updatedAt) &&
        Date.now() - (taskRef.subAccountBalance?.updatedAt || 0) < OKX_SLOW_PROBE_INTERVAL_MS &&
        taskRef.subAccountBalance?.availableUsdt !== null;

      if (canReuseCachedBalance && taskRef.subAccountBalance) {
        probeTrace.push(
          `交易账户: 权益${(taskRef.subAccountBalance.totalWalletUsdt ?? 0).toFixed(2)}U/可用${(taskRef.subAccountBalance.availableUsdt ?? 0).toFixed(2)}U`
        );
      } else {
        try {
          await sleep(70);
          if (!signal.aborted) {
            let balRes = await fetchSigned('/api/v5/account/balance?ccy=USDT');
            let balOk = balRes.ok && String(balRes.data?.code) === '0' && Array.isArray(balRes.data?.data);
            let acct = balOk ? balRes.data.data[0] : null;
            let details: any[] = Array.isArray(acct?.details) ? acct.details : [];
            let usdtDetail = details.find((d) => String(d?.ccy || '').toUpperCase() === 'USDT');

            if (balOk && !usdtDetail && pickFirstFinite(acct?.totalEq) === null) {
              await sleep(70);
              const fullBalRes = await fetchSigned('/api/v5/account/balance');
              if (fullBalRes.ok && String(fullBalRes.data?.code) === '0' && fullBalRes.data.data?.[0]) {
                balRes = fullBalRes;
                acct = fullBalRes.data.data[0];
                details = Array.isArray(acct?.details) ? acct.details : [];
                usdtDetail = details.find((d) => String(d?.ccy || '').toUpperCase() === 'USDT');
              }
            }

            await sleep(70);
            if (!signal.aborted) {
              const fundRes = await fetchSigned('/api/v5/asset/balances?ccy=USDT').catch(() => null);
              if (fundRes?.ok && String(fundRes.data?.code) === '0' && Array.isArray(fundRes.data?.data)) {
                const fRow = fundRes.data.data.find((d: any) => String(d?.ccy || '').toUpperCase() === 'USDT');
                const fVal = pickFirstFinite(fRow?.availBal, fRow?.bal);
                fundingUsdt = fVal !== null ? Math.round(fVal * 100) / 100 : 0;
                probeTrace.push(`资金账户: ${fundingUsdt.toFixed(2)}U`);
              }
            }

            if (balOk && (usdtDetail || acct)) {
              const availRaw = pickFirstFinite(
                usdtDetail?.availEq,
                usdtDetail?.availBal,
                acct?.availEq,
                usdtDetail?.cashBal
              );
              const totalRaw = pickFirstFinite(
                usdtDetail?.eq,
                acct?.totalEq,
                usdtDetail?.cashBal,
                availRaw
              );
              const usedRaw = pickFirstFinite(
                usdtDetail?.frozenBal,
                usdtDetail?.imr,
                usdtDetail?.isoEq,
                acct?.isoEq
              );
              const resolvedAvail = Math.round((availRaw ?? 0) * 100) / 100;
              const resolvedUsed =
                usedRaw !== null && usedRaw > 0
                  ? Math.round(usedRaw * 100) / 100
                  : copyMarginUsed > 0
                  ? Math.round(copyMarginUsed * 100) / 100
                  : 0;
              const resolvedTotal = Math.round(
                Math.max(totalRaw ?? 0, resolvedAvail + resolvedUsed) * 100
              ) / 100;
              taskRef.subAccountBalance = {
                availableUsdt: resolvedAvail,
                totalWalletUsdt: resolvedTotal,
                ...(fundingUsdt !== null ? { fundingUsdt } : {}),
                usedMarginUsdt: resolvedUsed,
                updatedAt: Date.now(),
              };
              this.recordOkxBalanceAndMeta(config, resolvedAvail, resolvedTotal, fundingUsdt);
              probeTrace.push(`交易账户: 权益${resolvedTotal.toFixed(2)}U/可用${resolvedAvail.toFixed(2)}U`);
            } else {
              const bCode = String(balRes.data?.code || balRes.status || 'ERR');
              const bMsg = String(balRes.data?.msg || '获取欧易交易账户余额失败').trim();
              balanceError = `余额异常 (${bCode}): ${bMsg}`;
              probeTrace.push(`交易账户: 失败(${bCode})`);
              taskRef.subAccountBalance = {
                availableUsdt: taskRef.subAccountBalance?.availableUsdt ?? null,
                totalWalletUsdt: taskRef.subAccountBalance?.totalWalletUsdt ?? null,
                ...(fundingUsdt !== null ? { fundingUsdt } : {}),
                balanceError,
                updatedAt: Date.now(),
              };
            }
          }
        } catch (balErr: any) {
          balanceError = balErr?.message || '获取账户余额异常';
          probeTrace.push('交易账户: 请求异常');
        }
      }

      taskRef.lastProbeTrace = probeTrace;
      taskRef.lastProbeAt = Date.now();
      if (okxIsPrivateTarget && activeAccCount === 0 && copySubRows.length === 0) {
        taskRef.walletProbeNotice = '无法读取持仓信息：本程序不能读取私域带单员任何持仓数据信号';
      } else if (subRestricted59263 && activeAccCount === 0 && copySubRows.length === 0) {
        taskRef.walletProbeNotice =
          leadDirectRows.length > 0
            ? `欧易普通跟单受限(59263)，已切换带单员直读高频同步 (${leadDirectRows.length} 仓)`
            : `无法读取持仓信息：欧易普通跟单受限(59263)，带单员未公开持仓`;
      } else if (!subOk && lastSubCode) {
        taskRef.walletProbeNotice = `跟单子仓位接口 (${lastSubCode}) 异常：${lastSubMsg || '请检查只读权限/限流'}`;
      } else if (balanceError) {
        taskRef.walletProbeNotice = balanceError;
      } else {
        taskRef.walletProbeNotice = undefined;
      }
    }

    if (!accOk && !subOk) {
      if (accRes.status === 429 || lastSubStatus === 429 || String(accRes.data?.code) === '50011' || lastSubCode === '50011') {
        throw new Error('HTTP 429: 欧易小号只读接口限流 (50011)，自动退避重试');
      }
      const errCode = String(accRes.data?.code || lastSubCode || accRes.status || lastSubStatus || '').trim();
      const errMsg = String(accRes.data?.msg || lastSubMsg || '欧易小号只读 API 查询失败').trim();
      if (isOkxIpWhitelistError(errCode, errMsg)) {
        const egress = await resolveOkxExpectedEgressIp(true).catch(() => null);
        throw new Error(
          formatOkxIpWhitelistMessage({
            prefix: '欧易小号只读 API IP 白名单拦截',
            errCode: errCode || '50110',
            rawMessage: errMsg,
            expectedEgressIp: egress?.expectedIp,
            proxyConfigured: egress?.proxyConfigured,
            proxyHost: egress?.proxyHost,
          })
        );
      }
      throw new Error(errCode ? `[${errCode}] ${errMsg}` : errMsg);
    }

    // 关键：若普通仓返回 0 但跟单子仓位接口触发 IP 白名单或 429，绝不能把空数组当正常空仓导致误删快照
    if (activeAccCount === 0 && !subOk && lastSubCode) {
      if (lastSubStatus === 429 || lastSubCode === '50011') {
        throw new Error('HTTP 429: 欧易跟单子仓位接口限流 (50011)，保留现有快照并自动退避');
      }
      if (isOkxIpWhitelistError(lastSubCode, lastSubMsg)) {
        const egress = await resolveOkxExpectedEgressIp(true).catch(() => null);
        throw new Error(
          formatOkxIpWhitelistMessage({
            prefix: '欧易跟单子仓位 IP 白名单拦截',
            errCode: lastSubCode || '50110',
            rawMessage: lastSubMsg,
            expectedEgressIp: egress?.expectedIp,
            proxyConfigured: egress?.proxyConfigured,
            proxyHost: egress?.proxyHost,
          })
        );
      }
    }

    const normalNorm = accOk
      ? this.normalizeOkxRows(accRows, ctValMap, '欧易小号只读(普通仓)', false)
      : [];
    const copyNorm = subOk
      ? this.normalizeOkxRows(copySubRows, ctValMap, '欧易小号只读(跟单仓)', false)
      : [];
    const leadNorm =
      normalNorm.length === 0 && copyNorm.length === 0 && leadDirectRows.length > 0
        ? this.normalizeOkxRows(leadDirectRows, ctValMap, '欧易小号只读(带单直读)', true)
        : [];

    const merged = new Map<string, ScoutRawPosition>();
    for (const pos of [...normalNorm, ...copyNorm, ...leadNorm]) {
      const k = `${pos.symbol}_${pos.positionSide}`;
      const prev = merged.get(k);
      if (!prev) {
        merged.set(k, pos);
      } else {
        const nextAmt = prev.positionAmt + pos.positionAmt;
        merged.set(k, {
          ...prev,
          positionAmt: nextAmt,
          entryPrice: nextAmt > 0 ? (prev.entryPrice * prev.positionAmt + pos.entryPrice * pos.positionAmt) / nextAmt : pos.entryPrice,
          markPrice: pos.markPrice || prev.markPrice,
          unRealizedProfit: prev.unRealizedProfit + pos.unRealizedProfit,
          marginUsdt:
            prev.marginUsdt !== undefined || pos.marginUsdt !== undefined
              ? (prev.marginUsdt || 0) + (pos.marginUsdt || 0)
              : undefined,
          notionalUsdt:
            prev.notionalUsdt !== undefined || pos.notionalUsdt !== undefined
              ? (prev.notionalUsdt || 0) + (pos.notionalUsdt || 0)
              : undefined,
          updateTime: Math.max(prev.updateTime, pos.updateTime),
          source:
            prev.source === pos.source
              ? prev.source
              : '欧易小号只读(普通+跟单)',
        });
      }
    }

    let finalPositions = Array.from(merged.values());

    // 第 4 层：当普通仓与跟单子仓均为空且处于 59263 降级或遇到带单员隐私合约时，从小号私有 WS/成交/订单/账单还原明文标的
    const usedMarginNow = taskRef?.subAccountBalance?.usedMarginUsdt ?? null;
    const hasMaskedLead = finalPositions.some(
      (p) => p.isPrivacyMasked || String(p.symbol || '').startsWith('PRIVACY_')
    );
    const shouldProbePlaintext =
      !signal.aborted &&
      normalNorm.length === 0 &&
      copyNorm.length === 0 &&
      (hasMaskedLead || subRestricted59263 || (usedMarginNow ?? 0) > 1);

    if (shouldProbePlaintext) {
      const marginChanged =
        usedMarginNow !== null &&
        taskRef?.lastOkxUsedMargin !== undefined &&
        taskRef?.lastOkxUsedMargin !== null &&
        Math.abs(usedMarginNow - taskRef.lastOkxUsedMargin) > 0.5;
      const leadCountChanged =
        taskRef?.lastOkxLeadCount !== undefined &&
        taskRef.lastOkxLeadCount !== leadDirectRows.length;
      const forcePlaintext = bypassCache || marginChanged || leadCountChanged;

      const ctValLookup = (instId: string) =>
        ctValMap.get(instId) || ctValMap.get(`${instId}-SWAP`) || 1;
      const probeRes = await probeOkxFollowerPlaintextPositions({
        apiKey,
        fetchSigned,
        ctValLookup,
        leadMaskedHints: finalPositions
          .filter((p) => p.isPrivacyMasked || String(p.symbol || '').startsWith('PRIVACY_'))
          .map((p) => ({
            symbol: p.symbol,
            positionSide: p.positionSide,
            leverage: p.leverage,
            marginMode: p.marginMode,
            marginUsdt: p.marginUsdt,
            notionalUsdt: p.notionalUsdt,
            unRealizedProfit: p.unRealizedProfit,
            openTime: p.openTime,
          })),
        followerUsedMarginUsdt: usedMarginNow,
        forceRefresh: forcePlaintext,
        signal,
      }).catch(() => null);

      if (probeRes) {
        for (const line of probeRes.diagnostics.traceLines) {
          probeTrace.push(line);
        }
        if (probeRes.positions.length > 0) {
          const hybrid = mergeMaskedLeadWithFollowerPlaintext({
            leadPositions: finalPositions,
            followerPlaintext: probeRes.positions,
            followerUsedMarginUsdt: usedMarginNow,
          });
          finalPositions = hybrid.merged;
          if (taskRef && !taskRef.disposed && hybrid.matchedCount > 0) {
            taskRef.walletProbeNotice = `已突破隐私隐藏，从小号私有成交/订单还原 ${hybrid.matchedCount} 仓明文标的 (${finalPositions
              .map((p) => `${p.symbol} ${p.positionSide}`)
              .join(', ')})`;
          }
        }
      }
    }

    if (taskRef && !taskRef.disposed) {
      taskRef.lastProbeTrace = probeTrace;
      taskRef.lastProbeAt = Date.now();
      taskRef.lastOkxUsedMargin = usedMarginNow;
      taskRef.lastOkxLeadCount = leadDirectRows.length;
    }

    return finalPositions;
  }

  private normalizeOkxRows(
    rows: any[],
    ctValMap: Map<string, number>,
    sourceLabel: string,
    allowLeadPrivacyMask = false
  ): ScoutRawPosition[] {
    const pickFirstNonZero = (...vals: unknown[]): number => {
      for (const v of vals) {
        if (v === null || v === undefined) continue;
        const s = String(v).trim();
        if (!s) continue;
        const n = Number(s);
        if (Number.isFinite(n) && Math.abs(n) > 0) return n;
      }
      return 0;
    };
    const pickFirstFinite = (...vals: unknown[]): number | null => {
      for (const v of vals) {
        if (v === null || v === undefined) continue;
        const s = String(v).trim();
        if (!s) continue;
        const n = Number(s);
        if (Number.isFinite(n)) return n;
      }
      return null;
    };

    const merged = new Map<string, ScoutRawPosition>();
    for (const item of rows) {
      if (!item || typeof item !== 'object') continue;
      const instId = String(item.instId || '').toUpperCase();
      const rawPosSide = String(item.posSide || '').trim().toLowerCase();
      const rawDir = String(item.direction || '').trim().toLowerCase();
      const rawOrderSide = String(item.side || '').trim().toLowerCase();

      if (!instId.includes('-USDT')) {
        if (!allowLeadPrivacyMask) continue;
        const rawMargin = pickFirstNonZero(item.margin, item.imr);
        const rawNotional = pickFirstNonZero(item.notionalUsd);
        if (rawMargin <= 0 && rawNotional <= 0) continue;

        let maskedSide: 'LONG' | 'SHORT' = 'LONG';
        if (rawPosSide === 'long' || rawDir === 'long' || rawOrderSide === 'buy' || rawOrderSide === 'long') {
          maskedSide = 'LONG';
        } else if (rawPosSide === 'short' || rawDir === 'short' || rawOrderSide === 'sell' || rawOrderSide === 'short') {
          maskedSide = 'SHORT';
        }

        const rawItemId = String(
          item.tradeItemId ||
            item.subPosId ||
            (Array.isArray(item.detailIds) && item.detailIds.length > 0 ? item.detailIds[0] : '') ||
            ''
        ).trim();
        const maskedSymbol = `PRIVACY_${rawItemId ? rawItemId.slice(-6).toUpperCase() : maskedSide}`;
        const rawLever = pickFirstNonZero(item.lever);
        const rawMgnMode = String(item.mgnMode || '').toLowerCase();
        const marginMode: 'CROSS' | 'ISOLATED' | undefined =
          rawMgnMode === 'isolated' ? 'ISOLATED' : rawMgnMode === 'cross' ? 'CROSS' : undefined;
        const unRealizedProfit = pickFirstFinite(item.upl, item.pnl) ?? 0;
        const updateTime = Number(item.uTime || item.cTime || item.openTime || Date.now()) || Date.now();
        const rawOpen = Number(item.openTime || item.cTime || 0);
        const openTime = Number.isFinite(rawOpen) && rawOpen > 0 ? rawOpen : undefined;
        const stableAmt = rawMargin > 0 ? rawMargin : (rawNotional > 0 ? rawNotional : 1);
        const maskedKey = `${maskedSymbol}_${maskedSide}`;
        if (!merged.has(maskedKey)) {
          merged.set(maskedKey, {
            symbol: maskedSymbol,
            positionSide: maskedSide,
            positionAmt: stableAmt,
            entryPrice: 0,
            markPrice: 0,
            unRealizedProfit,
            ...(rawLever > 0 ? { leverage: rawLever } : {}),
            ...(marginMode ? { marginMode } : {}),
            ...(rawMargin > 0 ? { marginUsdt: rawMargin } : {}),
            ...(rawNotional > 0 ? { notionalUsdt: rawNotional } : {}),
            ...(openTime !== undefined ? { openTime } : {}),
            updateTime,
            source: sourceLabel,
            isPrivacyMasked: true,
          });
        }
        continue;
      }

      const rawBase = instId.split('-')[0];
      const cleanSymbol = OKX_1000_BASES.has(rawBase) ? `1000${rawBase}USDT` : `${rawBase}USDT`;
      const isMapped1000 = !instId.startsWith('1000') && cleanSymbol.startsWith('1000');
      const scaleFactor = isMapped1000 ? 1000 : 1;
      const ctVal = ctValMap.get(instId) || ctValMap.get(`${instId}-SWAP`) || 1;

      const rawEntry = pickFirstNonZero(item.openAvgPx, item.avgPx);
      const rawMark = pickFirstNonZero(item.markPx, item.last, item.openAvgPx, item.avgPx) || rawEntry;
      const entryPrice = rawEntry * scaleFactor;
      const markPrice = rawMark * scaleFactor;
      const rawNotional = pickFirstNonZero(item.notionalUsd);

      let rawPos = pickFirstNonZero(
        item.subPos,
        item.availSubPos,
        item.pos,
        item.sz,
        item.posAmt,
        item.availPos
      );
      let qty = (Math.abs(rawPos) * ctVal) / scaleFactor;
      if ((!Number.isFinite(rawPos) || Math.abs(rawPos) <= 0) && allowLeadPrivacyMask) {
        const refPx = markPrice || entryPrice;
        if (rawNotional > 0 && refPx > 0) {
          qty = rawNotional / refPx;
          rawPos = qty;
        }
      }
      if (!Number.isFinite(qty) || qty <= 0) continue;

      let positionSide: 'LONG' | 'SHORT';
      if (rawPosSide === 'long' || rawDir === 'long') {
        positionSide = 'LONG';
      } else if (rawPosSide === 'short' || rawDir === 'short') {
        positionSide = 'SHORT';
      } else if (rawOrderSide === 'sell' || rawOrderSide === 'short') {
        positionSide = 'SHORT';
      } else if (rawOrderSide === 'buy' || rawOrderSide === 'long') {
        positionSide = 'LONG';
      } else {
        positionSide = rawPos >= 0 ? 'LONG' : 'SHORT';
      }

      const unRealizedProfit = pickFirstFinite(item.upl, item.pnl) ?? 0;
      const updateTime = Number(item.uTime || item.cTime || Date.now()) || Date.now();
      const rawOpen = Number(item.openTime || item.cTime || 0);
      const openTime = Number.isFinite(rawOpen) && rawOpen > 0 ? rawOpen : undefined;
      const rawLever = pickFirstNonZero(item.lever);
      const leverage = rawLever > 0 ? rawLever : undefined;
      const rawMgnMode = String(item.mgnMode || '').toLowerCase();
      const marginMode: 'CROSS' | 'ISOLATED' | undefined =
        rawMgnMode === 'isolated' ? 'ISOLATED' : rawMgnMode === 'cross' ? 'CROSS' : undefined;
      const rawMargin = pickFirstNonZero(item.margin, item.imr);
      const marginUsdt = rawMargin > 0 ? rawMargin : undefined;
      const rawLiq = pickFirstNonZero(item.liqPx);
      const liquidationPrice = rawLiq > 0 ? rawLiq * scaleFactor : undefined;
      const notionalUsdt =
        rawNotional > 0
          ? rawNotional
          : qty * (markPrice || entryPrice || 0);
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
          ...(leverage !== undefined ? { leverage } : {}),
          ...(marginMode ? { marginMode } : {}),
          ...(marginUsdt !== undefined ? { marginUsdt } : {}),
          ...(notionalUsdt > 0 ? { notionalUsdt } : {}),
          ...(liquidationPrice !== undefined ? { liquidationPrice } : {}),
          ...(openTime !== undefined ? { openTime } : {}),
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
          leverage: prev.leverage ?? leverage,
          marginMode: prev.marginMode ?? marginMode,
          marginUsdt:
            prev.marginUsdt !== undefined || marginUsdt !== undefined
              ? (prev.marginUsdt || 0) + (marginUsdt || 0)
              : undefined,
          notionalUsdt:
            prev.notionalUsdt !== undefined || notionalUsdt > 0
              ? (prev.notionalUsdt || 0) + (notionalUsdt || 0)
              : undefined,
          liquidationPrice: prev.liquidationPrice ?? liquidationPrice,
          openTime:
            prev.openTime && openTime
              ? Math.min(prev.openTime, openTime)
              : prev.openTime ?? openTime,
          updateTime: Math.max(prev.updateTime, updateTime),
        });
      }
    }
    return Array.from(merged.values());
  }

  /**
   * 私有 WS 零延迟实时推送接入（默认 0ms 直接刷新，不再人为阻塞 400ms）
   */
  private handlePrivateWsDeltas(task: InternalTask, deltas: PrivateWsPositionDelta[]): void {
    if (task.disposed) return;
    if (this.resolveTaskSignalRouting(task).tier === 'PUBLIC_LEAD_DIRECT') {
      return;
    }
    const now = Date.now();
    task.lastSuccessAt = now;
    task.lastHeartbeatAt = now;
    task.consecutiveFailures = 0;
    task.lastError = undefined;
    task.status = 'RUNNING';
    if (task.config.exchange === 'BINANCE' && deltas.length > 0) {
      task.lastOwnFapiEventAt = now;
      task.binanceCopyWalletOnly = false;
      task.leadFallbackRateLimited = false;
      task.leadFallbackError = undefined;
      for (const d of deltas) {
        if (d.positionAmt <= 0) {
          task.lastOwnFapiCloseAtBySymbol = task.lastOwnFapiCloseAtBySymbol || new Map();
          task.lastOwnFapiCloseAtBySymbol.set(d.symbol, now);
        }
      }
    }

    // 若冷启动基线尚未初始化，缓存冷启动期间抵达的 WS 增量并立即触发首帧 REST 基线校准，初始化后补放最新增量
    if (!task.baselineInitialized) {
      for (const delta of deltas) {
        task.pendingColdStartWsDeltas.set(delta.key, {
          ...delta,
          updateTime: delta.updateTime || now,
        });
      }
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
              ...(delta.leverage !== undefined ? { leverage: delta.leverage } : {}),
              ...(delta.marginMode ? { marginMode: delta.marginMode } : {}),
              ...(delta.marginUsdt !== undefined ? { marginUsdt: delta.marginUsdt } : {}),
              ...(delta.notionalUsdt !== undefined ? { notionalUsdt: delta.notionalUsdt } : {}),
              ...(delta.liquidationPrice !== undefined
                ? { liquidationPrice: delta.liquidationPrice }
                : {}),
              ...(delta.openTime !== undefined ? { openTime: delta.openTime } : {}),
              updateTime: delta.updateTime || now,
              source: delta.source,
            };

        const wsTimestamp = Math.max(now, Number(delta.updateTime || 0) || 0);
        task.lastWsUpdateAtByKey.set(k, wsTimestamp);
        task.wsDeltaBuffer.set(k, {
          key: k,
          pos: bufferedPos,
          updatedAt: wsTimestamp,
        });

        const existingTimer = task.wsMicroDebounceTimers.get(k);
        if (existingTimer) {
          clearTimeout(existingTimer);
          task.wsMicroDebounceTimers.delete(k);
        }

        if (WS_MICRO_DEBOUNCE_MS <= 0) {
          this.flushWsBufferedDelta(task, k);
        } else {
          const timer = setTimeout(() => {
            task.wsMicroDebounceTimers.delete(k);
            this.flushWsBufferedDelta(task, k);
          }, WS_MICRO_DEBOUNCE_MS);
          task.wsMicroDebounceTimers.set(k, timer);
        }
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
      // 若上一次快照来自欧易跟单子仓/带单直读，WS positions 频道只推普通合约仓位而不含跟单子仓；
      // 为防止 WS 推回普通仓归零误删有效跟单仓，先转由 REST 二次复核（覆盖普通仓 + 跟单子仓）
      if (
        prev &&
        task.config.exchange === 'OKX' &&
        /跟单|带单/.test(String(prev.source || ''))
      ) {
        this.scheduleRestCloseDoubleCheck(task, key, prev);
        return;
      }

      // WS 明确推回仓位归零 -> 直接放行 CLOSE（无需 1.5s 二次 REST 延时）
      if (prev) {
        task.lastSnapshot.delete(key);
        task.baselineKeys.delete(key);
        const closePos: ScoutRawPosition = {
          ...prev,
          positionAmt: 0,
          updateTime: Date.now(),
          source: '私有WS平仓确认',
        };
        this.capturePositionChangeIntoAccountLedger(
          task,
          'CLOSE',
          prevQty,
          closePos,
          task.config.exchange === 'BINANCE' ? '币安私有WS持仓' : '欧易私有WS持仓'
        );
        this.handleDetectedCandidate(task, key, 'CLOSE', prevQty, closePos);
        this.notifyStateChange(true);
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

    // 保留已有 markPrice 及开仓元数据（防止 WS 局部推送覆盖杠杆/强平价/开仓时间）
    const isHistorical = prev
      ? Boolean(prev.isHistorical ?? task.baselineKeys.has(key))
      : task.baselineKeys.has(key);
    const mergedCurr: ScoutRawPosition = {
      ...curr,
      markPrice: curr.markPrice > 0 ? curr.markPrice : prev?.markPrice || curr.entryPrice,
      leverage: curr.leverage ?? prev?.leverage,
      marginMode: curr.marginMode ?? prev?.marginMode,
      marginUsdt: curr.marginUsdt ?? prev?.marginUsdt,
      notionalUsdt: curr.notionalUsdt ?? prev?.notionalUsdt,
      liquidationPrice: curr.liquidationPrice ?? prev?.liquidationPrice,
      openTime: curr.openTime ?? prev?.openTime ?? curr.updateTime,
      isHistorical,
    };
    task.lastSnapshot.set(key, mergedCurr);

    if (action) {
      this.capturePositionChangeIntoAccountLedger(
        task,
        action,
        prevQty,
        mergedCurr,
        task.config.exchange === 'BINANCE' ? '币安私有WS持仓' : '欧易私有WS持仓'
      );
      this.handleDetectedCandidate(task, key, action, prevQty, mergedCurr);
    }
    this.notifyStateChange(true);
  }

  private handlePrivateWsOrderFillHint(
    task: InternalTask,
    hint: {
      symbol: string;
      positionSide?: 'LONG' | 'SHORT';
      reduceOnly?: boolean;
      realizedPnl?: number;
      timestamp: number;
    }
  ): void {
    if (task.disposed || !task.baselineInitialized) return;
    if (this.resolveTaskSignalRouting(task).tier === 'PUBLIC_LEAD_DIRECT') return;
    const now = Date.now();
    task.lastOrderFillHintAtBySymbol.set(hint.symbol, hint.timestamp || now);
    if (task.config.exchange === 'BINANCE') {
      task.lastOwnFapiEventAt = now;
      if (hint.reduceOnly || (hint.realizedPnl !== undefined && Math.abs(hint.realizedPnl) > 0)) {
        task.lastOwnFapiCloseAtBySymbol = task.lastOwnFapiCloseAtBySymbol || new Map();
        task.lastOwnFapiCloseAtBySymbol.set(hint.symbol, now);
      }
    }
    const prevTimer = task.orderFillVerifyTimers.get(hint.symbol);
    if (prevTimer) {
      clearTimeout(prevTimer);
    }
    const verifyDelayMs =
      task.config.exchange === 'OKX' && task.okx59263Fallback ? 150 : 220;
    // 若约定窗口内未收到对应持仓变化推送，触发一次快速小号自身私有 REST 对账（币安严格 ownApiOnly 绝不触发带单兜底）
    const timer = setTimeout(() => {
      task.orderFillVerifyTimers.delete(hint.symbol);
      if (task.disposed) return;
      if (!task.isPolling) {
        void this.runPollCycle(task, {
          bypassCache: task.config.exchange !== 'BINANCE',
          ownApiOnly: task.config.exchange === 'BINANCE',
        });
      } else {
        task.reconcileQueued = true;
      }
    }, verifyDelayMs);
    task.orderFillVerifyTimers.set(hint.symbol, timer);
  }

  /**
   * 兜底 REST 检测到持仓归零时的 0.8 秒二次复核防误平仓机制（币安自身仓位仅核验小号自身 fapi，绝不撞击带单兜底）
   */
  private scheduleRestCloseDoubleCheck(
    task: InternalTask,
    key: string,
    prevPos: ScoutRawPosition
  ): void {
    if (task.disposed || task.pendingRestCloseVerify.has(key)) return;
    const isFallbackPos = /带单直读兜底/.test(String(prevPos.source || ''));
    const useOwnApiOnly = task.config.exchange === 'BINANCE' && !isFallbackPos;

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
            task,
            !useOwnApiOnly,
            useOwnApiOnly
          );
          if (task.disposed || !task.lastSnapshot.has(key)) return;

          const found = freshPositions.find(
            (p) => `${p.symbol}_${p.positionSide}` === key && p.positionAmt > 0
          );
          if (found) {
            // 二次复核发现仓位依然存在 -> 拦截误平仓，回填实时快照
            task.lastSnapshot.set(key, found);
            this.notifyStateChange();
            return;
          }

          // 连续两次 REST 确认归零 -> 正式删除快照并触发 CLOSE 平仓信号及 WEB 即时广播
          task.lastSnapshot.delete(key);
          task.baselineKeys.delete(key);
          const closePos: ScoutRawPosition = {
            ...prevPos,
            positionAmt: 0,
            updateTime: Date.now(),
            source: 'REST二次复核确认平仓',
          };
          this.emitReconcilePositionEvent(task, 'CLOSE', prevPos.positionAmt, closePos);
          this.handleDetectedCandidate(task, key, 'CLOSE', prevPos.positionAmt, closePos);
          this.notifyStateChange(true);
        } catch {
          // 二次复核请求异常或超时：严禁清空 lastSnapshot，杜绝误平仓
        }
      })();
    }, REST_CLOSE_DOUBLE_CONFIRM_MS);

    task.pendingRestCloseVerify.set(key, timer);
  }

  private emitReconcilePositionEvent(
    task: InternalTask,
    eventType: 'OPEN' | 'ADD' | 'REDUCE' | 'CLOSE',
    prevQty: number,
    pos: ScoutRawPosition
  ): void {
    if (task.config.connectionMode !== 'HIDDEN_API' || task.disposed) return;
    const now = Date.now();
    const parsedTarget = parseScoutTargetKey(task.config.scoutId);
    const meta = this.getTargetMeta(task.config.scoutId);
    const deltaQty =
      eventType === 'CLOSE'
        ? prevQty
        : eventType === 'OPEN'
          ? pos.positionAmt
          : Math.abs(pos.positionAmt - prevQty);
    this.capturePositionChangeIntoAccountLedger(
      task,
      eventType,
      prevQty,
      pos,
      task.config.exchange === 'BINANCE' ? '币安自身REST对账' : '欧易自身REST对账'
    );
    this.pushRecentWsEvent({
      eventId: `REC_${task.config.exchange}_${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      accountRole: 'SCOUT',
      exchange: task.config.exchange,
      scoutId: task.config.scoutId,
      parentScoutId: parsedTarget.parentScoutId || task.config.scoutId,
      scoutLabel: task.config.scoutName,
      traderId: parsedTarget.targetTraderId || meta?.traderId || task.config.leadPortfolioId,
      traderNickname: meta?.traderNickname || task.config.boundTraderNickname,
      channel: 'REST_RECONCILE',
      eventType,
      symbol: pos.symbol,
      positionSide: pos.positionSide,
      positionAmt: pos.positionAmt,
      deltaQty,
      price: pos.markPrice || pos.entryPrice,
      entryPrice: pos.entryPrice,
      markPrice: pos.markPrice,
      leverage: pos.leverage,
      marginMode: pos.marginMode,
      marginUsdt: pos.marginUsdt,
      notionalUsdt: pos.notionalUsdt,
      liquidationPrice: pos.liquidationPrice,
      openTime: pos.openTime,
      source: 'BACKEND_SCOUT_WS',
      timestamp: pos.updateTime || now,
      dedupKey: `${task.config.scoutId}:${task.config.exchange}:REC:${pos.symbol}_${pos.positionSide}:${eventType}:${pos.positionAmt}`,
      detail: `${pos.source || 'REST对账'} ${pos.symbol} ${pos.positionSide} (${eventType} -> ${pos.positionAmt})`,
    });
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
    sourceMode: 'PUBLIC' | 'REST_RECONCILE' = 'PUBLIC',
    pollStartedAt = Date.now()
  ): void {
    const currMap = new Map<string, ScoutRawPosition>();
    const restoredSides = new Set<'LONG' | 'SHORT'>();
    for (const pos of currentPositions) {
      if (pos.plaintextRestoredFrom && !pos.isPrivacyMasked && !pos.symbol.startsWith('PRIVACY_')) {
        restoredSides.add(pos.positionSide);
      }
    }

    for (const pos of currentPositions) {
      const k = `${pos.symbol}_${pos.positionSide}`;
      // 若之前基线曾记住脱敏占位 PRIVACY_*，一旦明文还原成功立即从 baselineKeys 移除占位键，确保还原出的明文正常按新信号入流
      if (pos.plaintextRestoredFrom && !pos.isPrivacyMasked) {
        for (const bk of Array.from(task.baselineKeys)) {
          if (bk.startsWith('PRIVACY_') && bk.endsWith(`_${pos.positionSide}`)) {
            task.baselineKeys.delete(bk);
          }
        }
      }
      const recentOpenSinceStart = Boolean(
        pos.plaintextRestoredFrom &&
          pos.openTime &&
          task.startedAt &&
          pos.openTime >= task.startedAt - 60_000
      );
      currMap.set(k, {
        ...pos,
        isHistorical: task.baselineInitialized
          ? task.baselineKeys.has(k)
          : recentOpenSinceStart
            ? false
            : true,
      });
    }

    // 1. 首次冷启动快照：登记初始存量仓位为老数据 (isHistorical = true)，刚开启/新还原的除外
    if (!task.baselineInitialized) {
      task.baselineInitialized = true;
      const initialBaseline = new Set<string>();
      for (const [k, v] of currMap.entries()) {
        if (v.isHistorical) {
          initialBaseline.add(k);
        }
      }
      task.baselineKeys = initialBaseline;
      task.baselineCount = initialBaseline.size;
      if (task.config.ignoreHistoricalPositions) {
        task.lastSnapshot = currMap;
        if (initialBaseline.size > 0) {
          task.filterStats.historicalIgnored += initialBaseline.size;
          this.appendFilterLog(task, {
            symbol: 'BASELINE',
            action: 'COLD_START',
            outcome: 'IGNORED_BASELINE',
            detail: `已免疫 ${initialBaseline.size} 个启动前历史老仓位（标记为老数据），仅自动跟单之后的新开仓`,
          });
        }
        // 对于刚开仓或刚脱敏还原的新持仓，立即放行信号
        for (const [k, v] of currMap.entries()) {
          if (!v.isHistorical && v.positionAmt > 0) {
            this.handleDetectedCandidate(task, k, 'OPEN', 0, v);
          }
        }
        this.notifyStateChange(true);
        return;
      }
      // 若用户显式开启“老数据也自动跟”，仍保留 baselineKeys 供 3 区标注老数据，同时触发补跟开仓
      task.lastSnapshot = new Map();
    }

    const prevMap = task.lastSnapshot;
    const allKeys = new Set<string>([...prevMap.keys(), ...currMap.keys()]);
    const nextSnapshot = new Map<string, ScoutRawPosition>(currMap);

    const pendingActions: Array<{
      key: string;
      action: ScoutSignalAction;
      prevQty: number;
      latestPos: ScoutRawPosition;
    }> = [];

    for (const key of allKeys) {
      const prev = prevMap.get(key);
      const curr = currMap.get(key);

      // 时间戳防覆盖门禁：若 WS 在本次 REST 请求发出之后推送了更新（含最新开仓/加减仓/平仓归零），严禁旧 REST 快照反噬覆盖 WS 状态
      if (sourceMode === 'REST_RECONCILE') {
        const lastWsAt = task.lastWsUpdateAtByKey.get(key) || 0;
        if (task.wsDeltaBuffer.has(key) || lastWsAt >= pollStartedAt) {
          if (prev) nextSnapshot.set(key, prev);
          else nextSnapshot.delete(key);
          continue;
        }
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
        // 若上一轮是隐私脱敏占位，而本轮同方向已被明文还原替代，直接静默淘汰脱敏键，绝不触发平仓误判或保留双行
        if ((prev.isPrivacyMasked || key.startsWith('PRIVACY_')) && restoredSides.has(prev.positionSide)) {
          task.baselineKeys.delete(key);
          const pendingVerify = task.pendingRestCloseVerify.get(key);
          if (pendingVerify) {
            clearTimeout(pendingVerify);
            task.pendingRestCloseVerify.delete(key);
          }
          nextSnapshot.delete(key);
          continue;
        }
        if (sourceMode === 'REST_RECONCILE') {
          const recentFillHintAt = task.lastOrderFillHintAtBySymbol.get(prev.symbol) || 0;
          const confirmedAfterFillHint = Date.now() - recentFillHintAt <= 15_000;
          const isExplicitCopyLeadEmpty = /带单直读兜底/.test(String(prev.source || ''));
          if (!confirmedAfterFillHint && !isExplicitCopyLeadEmpty) {
            // 防误平仓双确认锁：无近期成交提示且非带单直读显式空数组时，延迟 0.8s 二次 REST 复核
            nextSnapshot.set(key, prev);
            this.scheduleRestCloseDoubleCheck(task, key, prev);
            continue;
          }
          task.lastOrderFillHintAtBySymbol.delete(prev.symbol);
        }
        task.baselineKeys.delete(key);
        nextSnapshot.delete(key);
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
      pendingActions.push({ key, action, prevQty, latestPos });
    }

    const prevKeysCount = task.lastSnapshot.size;
    let snapshotChanged = prevKeysCount !== nextSnapshot.size;
    if (!snapshotChanged) {
      for (const [k, v] of nextSnapshot.entries()) {
        const old = task.lastSnapshot.get(k);
        if (
          !old ||
          Math.abs(old.positionAmt - v.positionAmt) > 1e-8 ||
          Boolean(old.isPrivacyMasked) !== Boolean(v.isPrivacyMasked) ||
          old.plaintextRestoredFrom !== v.plaintextRestoredFrom ||
          (v.isPrivacyMasked && Math.abs((old.unRealizedProfit || 0) - (v.unRealizedProfit || 0)) > 0.1)
        ) {
          snapshotChanged = true;
          break;
        }
      }
    }
    task.lastSnapshot = nextSnapshot;

    for (const item of pendingActions) {
      if (sourceMode === 'REST_RECONCILE') {
        this.emitReconcilePositionEvent(task, item.action, item.prevQty, item.latestPos);
      }
      this.handleDetectedCandidate(task, item.key, item.action, item.prevQty, item.latestPos);
    }

    if (snapshotChanged) {
      this.notifyStateChange(true);
    }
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

    // 平仓与减仓必须瞬时同步（跳过开仓防抖延时），避免平仓滞后与 3 区残留
    if (debounceSec === 0 || action === 'CLOSE' || action === 'REDUCE') {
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

    // 隐私隐藏仓位仅用于透视展示带单员方向/杠杆/保证金/浮盈亏，未公开具体币种时严禁自动触发实盘或模拟开平单
    if (pos.isPrivacyMasked || symbol.startsWith('PRIVACY_')) {
      task.filterStats.directionOrSymbolFiltered += 1;
      this.appendFilterLog(task, {
        symbol,
        action,
        outcome: 'RULE_FILTERED',
        detail: '带单员开启了隐私隐藏（未公开具体币种），已同步展示到 2/3 区面板，跳过自动下单防误单',
      });
      return;
    }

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

    // 0b. 主账号多侦察兵协同模式门禁（MULTI_TRADER_SINGLE_SCOUT 下仅锁定首位多带单侦察兵实盘开/加仓）
    if (
      cfg.runMode === 'LIVE' &&
      (action === 'OPEN' || action === 'ADD') &&
      getEffectiveScoutCooperationMode(this.mainControl.scoutCooperationMode) ===
        'MULTI_TRADER_SINGLE_SCOUT'
    ) {
      const parentId = parseScoutTargetKey(cfg.scoutId).parentScoutId || cfg.scoutId;
      const lockedId = this.mainControl.lockedMultiScoutId ?? null;
      if (!lockedId) {
        task.filterStats.directionOrSymbolFiltered += 1;
        this.appendFilterLog(task, {
          symbol,
          action,
          outcome: 'RULE_FILTERED',
          detail: '多带单单侦察模式已启用，但当前暂无挂载 2 位及以上带单员的侦察兵，已拦截主账号新开仓',
        });
        return;
      }
      if (parentId !== lockedId) {
        const lockedLabel = this.mainControl.lockedMultiScoutLabel || lockedId;
        task.filterStats.directionOrSymbolFiltered += 1;
        this.appendFilterLog(task, {
          symbol,
          action,
          outcome: 'RULE_FILTERED',
          detail: `多带单单侦察模式已默认锁定首个多带单侦察兵「${lockedLabel}」，已拦截「${cfg.scoutName}」的${action}信号防主账号同币重开`,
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

    // 3b. 老单更优价格准入拦截（仅在启用设置且处理历史老仓/存量持仓的开仓/加仓时生效）
    const isOldPosition = Boolean(
      pos.isHistorical || task.baselineKeys.has(`${symbol}_${pos.positionSide}`)
    );
    if (
      Boolean(this.mainControl.oldPositionBetterPriceOnly) &&
      isOldPosition &&
      (action === 'OPEN' || action === 'ADD')
    ) {
      const rawEntryPrice = Number(pos.entryPrice);
      const rawLookupPrice = Number(this.priceLookup(symbol));
      const rawMarkPrice = Number(pos.markPrice);
      const strictCurrentPrice =
        Number.isFinite(rawLookupPrice) && rawLookupPrice > 0
          ? rawLookupPrice
          : Number.isFinite(rawMarkPrice) && rawMarkPrice > 0
            ? rawMarkPrice
            : NaN;
      const hasValidEntryPrice = Number.isFinite(rawEntryPrice) && rawEntryPrice > 0;
      const hasValidCurrentPrice = Number.isFinite(strictCurrentPrice) && strictCurrentPrice > 0;

      if (!hasValidEntryPrice || !hasValidCurrentPrice) {
        task.filterStats.directionOrSymbolFiltered += 1;
        this.appendFilterLog(task, {
          symbol,
          action,
          outcome: 'RULE_FILTERED',
          detail: `老单更优价格门禁拦截：缺少有效${!hasValidEntryPrice ? '开仓价(entryPrice)' : ''}${
            !hasValidEntryPrice && !hasValidCurrentPrice ? '与' : ''
          }${!hasValidCurrentPrice ? '当前价(currentPrice)' : ''}，已安全拦截不开仓`,
        });
        return;
      }

      if (pos.positionSide === 'SHORT' && !(strictCurrentPrice > rawEntryPrice)) {
        task.filterStats.directionOrSymbolFiltered += 1;
        this.appendFilterLog(task, {
          symbol,
          action,
          outcome: 'RULE_FILTERED',
          detail: `老单更优价格门禁拦截（做空）：当前价 ${strictCurrentPrice} ≤ 带单开仓价 ${rawEntryPrice}，反向/持平绝对不开仓`,
        });
        return;
      }

      if (pos.positionSide === 'LONG' && !(strictCurrentPrice < rawEntryPrice)) {
        task.filterStats.directionOrSymbolFiltered += 1;
        this.appendFilterLog(task, {
          symbol,
          action,
          outcome: 'RULE_FILTERED',
          detail: `老单更优价格门禁拦截（做多）：当前价 ${strictCurrentPrice} ≥ 带单开仓价 ${rawEntryPrice}，反向/持平绝对不开仓`,
        });
        return;
      }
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
    const { parentScoutId, targetTraderId } = parseScoutTargetKey(cfg.scoutId);
    const meta = this.getTargetMeta(cfg.scoutId);
    const resolvedTraderId =
      targetTraderId ||
      meta?.traderId ||
      sanitizePortfolioId(cfg.leadPortfolioId, cfg.exchange) ||
      cfg.leadPortfolioId ||
      cfg.scoutName;
    const resolvedNickname = meta?.traderNickname || cfg.boundTraderNickname || resolvedTraderId;
    const signalPayload: ScoutFilteredSignal = {
      signalId: `SIG_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      scoutId: cfg.scoutId,
      parentScoutId: parentScoutId || cfg.scoutId,
      scoutName: cfg.scoutName,
      traderId: resolvedTraderId || undefined,
      traderNickname: resolvedNickname || undefined,
      isolationKey: buildScoutSymbolIsolationKey(
        parentScoutId || cfg.scoutId,
        cfg.exchange,
        resolvedTraderId || 'DEFAULT',
        symbol
      ),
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
      detail: `[${resolvedNickname}] ${pos.positionSide} 信号通过全部过滤管线 (偏离 ${slippagePct.toFixed(2)}%)，已投递至${
        cfg.runMode === 'SIMULATION' ? '高仿真沙盒' : '实盘通道'
      }`,
    });

    this.emitSignal(signalPayload, cfg);
    this.pushRecentWsEvent({
      eventId: `SIG_EVT_${signalPayload.signalId}`,
      accountRole: 'SCOUT',
      exchange: cfg.exchange,
      channel: cfg.connectionMode === 'PUBLIC_DIRECT' ? 'PUBLIC_LEAD_POLL' : 'SCOUT_SIGNAL_FILTER',
      eventType: action,
      scoutId: cfg.scoutId,
      parentScoutId: parentScoutId || cfg.scoutId,
      scoutLabel: cfg.scoutName,
      traderId: resolvedTraderId || undefined,
      traderNickname: resolvedNickname || undefined,
      symbol,
      positionSide: pos.positionSide,
      positionAmt: nextQty,
      deltaQty,
      price: refPrice,
      entryPrice: pos.entryPrice || signalPrice,
      markPrice: refPrice,
      leverage: pos.leverage,
      marginMode: pos.marginMode,
      marginUsdt: pos.marginUsdt,
      notionalUsdt: pos.notionalUsdt,
      liquidationPrice: pos.liquidationPrice,
      openTime: pos.openTime,
      isHistorical: Boolean(pos.isHistorical),
      source: 'BACKEND_SCOUT_WS',
      timestamp: now,
      dedupKey: `SCOUT::${cfg.scoutId}::${cfg.exchange}:SIG:${action}:${symbol}_${pos.positionSide}:${Math.floor(now / 1500)}`,
      detail: `[${resolvedNickname}] ${symbol} ${pos.positionSide} ${action} (${cfg.connectionMode === 'PUBLIC_DIRECT' ? '公域持仓' : 'API实盘'})`,
    });
  }

  private captureWsEventIntoAccountLedger(
    config: ScoutMonitorTaskConfig,
    evt: UnifiedRealtimeEvent
  ): void {
    if (config.connectionMode !== 'HIDDEN_API') return;
    const parentScoutId = parseScoutTargetKey(config.scoutId).parentScoutId || config.scoutId;
    const exchange: ScoutAccountRecordExchange = config.exchange;
    const ts = evt.timestamp || Date.now();
    const wsSourceLabel = exchange === 'BINANCE' ? '币安私有WS' : '欧易私有WS';

    if (
      evt.eventType === 'FILL' ||
      (evt.eventType === 'ORDER_UPDATE' &&
        (evt.orderStatus === 'FILLED' || evt.orderStatus === 'PARTIALLY_FILLED'))
    ) {
      const symbol = normalizeSymbol(evt.symbol || 'USDT') || 'USDT';
      const notional =
        typeof evt.price === 'number' && typeof evt.deltaQty === 'number'
          ? evt.price * evt.deltaQty
          : evt.notionalUsdt;
      scoutAccountLedger.recordEntry({
        dedupKey: `WS:${exchange}:${evt.dedupKey || evt.eventId}`,
        scoutId: parentScoutId,
        scoutName: config.scoutName,
        exchange,
        timestamp: ts,
        category: 'FILL',
        walletScope: exchange === 'BINANCE' ? 'FAPI_FUTURES' : 'OKX_SWAP',
        symbol,
        side: evt.positionSide,
        actionLabel: evt.orderStatus === 'PARTIALLY_FILLED' ? '部分成交' : 'WS成交',
        qty: evt.deltaQty,
        price: evt.price,
        notionalUsdt: notional,
        realizedPnl: evt.realizedPnl,
        orderId: evt.orderId,
        sourceLabel: wsSourceLabel,
        detail:
          evt.detail ||
          `${wsSourceLabel} ${symbol} ${evt.positionSide || ''} 成交${evt.price ? ` @ ${evt.price}` : ''}`,
      });
      return;
    }

    if (
      evt.eventType === 'BALANCE_UPDATE' &&
      typeof evt.availableUsdt === 'number' &&
      Number.isFinite(evt.availableUsdt)
    ) {
      const prevMeta = scoutAccountLedger.getSyncMeta(parentScoutId);
      const prevBal =
        exchange === 'BINANCE' ? prevMeta?.lastFapiAvailUsdt : prevMeta?.lastOkxAvailUsdt;
      const nextAvail = Math.round(evt.availableUsdt * 100) / 100;
      if (typeof prevBal === 'number' && Number.isFinite(prevBal)) {
        const delta = Math.round((nextAvail - prevBal) * 100) / 100;
        if (Math.abs(delta) >= 0.01) {
          scoutAccountLedger.recordEntry({
            dedupKey: `WS_BAL:${exchange}:${parentScoutId}:${Math.floor(ts / 5000)}:${nextAvail.toFixed(2)}`,
            scoutId: parentScoutId,
            scoutName: config.scoutName,
            exchange,
            timestamp: ts,
            category: 'BALANCE_CHANGE',
            walletScope: exchange === 'BINANCE' ? 'FAPI_FUTURES' : 'OKX_SWAP',
            symbol: 'USDT',
            actionLabel: delta >= 0 ? '可用余额增加' : '可用余额变动',
            walletBalanceUsdt: nextAvail,
            balanceDeltaUsdt: delta,
            sourceLabel: wsSourceLabel,
            detail: `${exchange === 'BINANCE' ? 'fapi合约' : '欧易交易'}可用余额由 ${prevBal.toFixed(
              2
            )}U 变动为 ${nextAvail.toFixed(2)}U (${delta >= 0 ? '+' : ''}${delta.toFixed(2)}U)`,
          });
        }
      }
      scoutAccountLedger.updateSyncMeta(
        parentScoutId,
        {
          scoutName: config.scoutName,
          exchange,
          ...(exchange === 'BINANCE'
            ? { lastFapiAvailUsdt: nextAvail }
            : { lastOkxAvailUsdt: nextAvail }),
        },
        { notify: false }
      );
    }
  }

  private capturePositionChangeIntoAccountLedger(
    task: InternalTask,
    action: ScoutSignalAction,
    prevQty: number,
    pos: ScoutRawPosition,
    sourceLabel: string
  ): void {
    if (task.config.connectionMode !== 'HIDDEN_API' || task.disposed) return;
    if (isLeadFallbackSource(pos.source) || pos.isPrivacyMasked || pos.symbol.startsWith('PRIVACY_')) {
      return;
    }
    const parentScoutId = parseScoutTargetKey(task.config.scoutId).parentScoutId || task.config.scoutId;
    const isOkxCopy = task.config.exchange === 'OKX' && /跟单仓/.test(String(pos.source || ''));
    const walletScope: ScoutWalletScope =
      task.config.exchange === 'BINANCE'
        ? 'FAPI_FUTURES'
        : isOkxCopy
          ? 'OKX_COPY'
          : 'OKX_SWAP';
    const deltaQty =
      action === 'CLOSE'
        ? prevQty
        : action === 'OPEN'
          ? pos.positionAmt
          : Math.abs(pos.positionAmt - prevQty);
    const price = pos.markPrice || pos.entryPrice || 0;
    const actionLabelMap: Record<ScoutSignalAction, string> = {
      OPEN: '自身开仓',
      ADD: '自身加仓',
      REDUCE: '自身减仓',
      CLOSE: '自身平仓',
    };
    const ts = pos.updateTime || Date.now();
    scoutAccountLedger.recordEntry({
      dedupKey: `POS:${task.config.exchange}:${parentScoutId}:${pos.symbol}_${pos.positionSide}:${action}:${pos.positionAmt.toFixed(
        4
      )}:${Math.floor(ts / 5000)}`,
      scoutId: parentScoutId,
      scoutName: task.config.scoutName,
      exchange: task.config.exchange,
      timestamp: ts,
      category: 'POSITION_CHANGE',
      walletScope,
      symbol: pos.symbol,
      side: pos.positionSide,
      actionLabel: actionLabelMap[action],
      qty: deltaQty > 0 ? deltaQty : pos.positionAmt,
      price: price > 0 ? price : undefined,
      notionalUsdt: deltaQty > 0 && price > 0 ? deltaQty * price : pos.notionalUsdt,
      sourceLabel,
      detail: `${sourceLabel} ${pos.symbol} ${pos.positionSide} ${actionLabelMap[action]} (原 ${prevQty.toFixed(
        4
      )} -> 现 ${pos.positionAmt.toFixed(4)})`,
    });
  }

  private recordBinanceBalanceAndMeta(
    config: Pick<ScoutMonitorTaskConfig, 'scoutId' | 'scoutName'>,
    copyWalletUsdt: number | null,
    fapiAvailUsdt: number | null,
    fapiTotalUsdt: number | null,
    walletBalanceError: string
  ): void {
    const parentScoutId = parseScoutTargetKey(config.scoutId).parentScoutId || config.scoutId;
    const prevMeta = scoutAccountLedger.getSyncMeta(parentScoutId);
    const now = Date.now();
    const entries: Array<Omit<ScoutAccountTradeRecord, 'recordId'>> = [];

    let nextRecordedCopyWalletUsdt = prevMeta?.lastRecordedCopyWalletUsdt;
    let nextCopyWalletRecordAt = prevMeta?.lastCopyWalletRecordAt;

    if (copyWalletUsdt !== null && Number.isFinite(copyWalletUsdt)) {
      const ledgerBaseline =
        typeof prevMeta?.lastRecordedCopyWalletUsdt === 'number' &&
        Number.isFinite(prevMeta.lastRecordedCopyWalletUsdt)
          ? prevMeta.lastRecordedCopyWalletUsdt
          : typeof prevMeta?.lastCopyWalletUsdt === 'number' &&
              Number.isFinite(prevMeta.lastCopyWalletUsdt)
            ? prevMeta.lastCopyWalletUsdt
            : undefined;

      if (ledgerBaseline !== undefined) {
        const delta = Math.round((copyWalletUsdt - ledgerBaseline) * 100) / 100;
        const elapsedSinceLastRec = now - (prevMeta?.lastCopyWalletRecordAt || 0);
        // 过滤 ±0.01~0.04U 的估值/浮盈微小抖动，保留真实累计 >= 0.05U 的资金或盈亏变动
        if (Math.abs(delta) >= 0.05 && (Math.abs(delta) >= 0.25 || elapsedSinceLastRec >= 60_000)) {
          entries.push({
            dedupKey: `BAL:BINANCE:COPY:${parentScoutId}:${Math.floor(now / 10000)}:${copyWalletUsdt.toFixed(2)}`,
            scoutId: parentScoutId,
            scoutName: config.scoutName,
            exchange: 'BINANCE',
            timestamp: now,
            category: 'BALANCE_CHANGE',
            walletScope: 'COPY_WALLET',
            symbol: 'USDT',
            actionLabel: delta >= 0 ? '跟单钱包增加' : '跟单钱包变动',
            walletBalanceUsdt: copyWalletUsdt,
            balanceDeltaUsdt: delta,
            sourceLabel: '币安跟单钱包余额对账',
            detail: `跟单子钱包 (Copy Trading) 余额由 ${ledgerBaseline.toFixed(
              2
            )}U 变动为 ${copyWalletUsdt.toFixed(2)}U (${delta >= 0 ? '+' : ''}${delta.toFixed(2)}U)`,
          });
          nextRecordedCopyWalletUsdt = copyWalletUsdt;
          nextCopyWalletRecordAt = now;
        } else if (nextRecordedCopyWalletUsdt === undefined) {
          nextRecordedCopyWalletUsdt = ledgerBaseline;
        }
      } else {
        nextRecordedCopyWalletUsdt = copyWalletUsdt;
      }
    }

    if (fapiTotalUsdt !== null && Number.isFinite(fapiTotalUsdt)) {
      const prevFapiTotal = prevMeta?.lastFapiTotalUsdt;
      if (typeof prevFapiTotal === 'number' && Number.isFinite(prevFapiTotal)) {
        const delta = Math.round((fapiTotalUsdt - prevFapiTotal) * 100) / 100;
        if (Math.abs(delta) >= 0.01) {
          entries.push({
            dedupKey: `BAL:BINANCE:FAPI:${parentScoutId}:${Math.floor(now / 10000)}:${fapiTotalUsdt.toFixed(2)}`,
            scoutId: parentScoutId,
            scoutName: config.scoutName,
            exchange: 'BINANCE',
            timestamp: now,
            category: 'BALANCE_CHANGE',
            walletScope: 'FAPI_FUTURES',
            symbol: 'USDT',
            actionLabel: delta >= 0 ? 'fapi权益增加' : 'fapi权益变动',
            walletBalanceUsdt: fapiTotalUsdt,
            balanceDeltaUsdt: delta,
            sourceLabel: '币安fapi钱包余额对账',
            detail: `普通合约 (fapi) 钱包总余额由 ${prevFapiTotal.toFixed(
              2
            )}U 变动为 ${fapiTotalUsdt.toFixed(2)}U (${delta >= 0 ? '+' : ''}${delta.toFixed(2)}U)`,
          });
        }
      }
    }

    if (entries.length > 0) {
      scoutAccountLedger.recordEntries(entries);
    }

    const limitationNote =
      copyWalletUsdt !== null && copyWalletUsdt > 0
        ? `私域带单不在程序内跟单，请在手机 App 操作；跟单钱包余额 ${copyWalletUsdt.toFixed(
            2
          )} USDT，程序侧自动记录小号自身可获取的 fapi 开平仓、收益及跟单钱包余额变动差值（已过滤 ±0.05U 抖动）。`
        : walletBalanceError
          ? `跟单钱包查询受限（${walletBalanceError}），程序侧持续记录小号自身 fapi 开平仓与收益流水。`
          : undefined;

    scoutAccountLedger.updateSyncMeta(
      parentScoutId,
      {
        scoutName: config.scoutName,
        exchange: 'BINANCE',
        ...(copyWalletUsdt !== null ? { lastCopyWalletUsdt: copyWalletUsdt } : {}),
        ...(nextRecordedCopyWalletUsdt !== undefined
          ? { lastRecordedCopyWalletUsdt: nextRecordedCopyWalletUsdt }
          : {}),
        ...(nextCopyWalletRecordAt !== undefined
          ? { lastCopyWalletRecordAt: nextCopyWalletRecordAt }
          : {}),
        ...(fapiAvailUsdt !== null ? { lastFapiAvailUsdt: fapiAvailUsdt } : {}),
        ...(fapiTotalUsdt !== null ? { lastFapiTotalUsdt: fapiTotalUsdt } : {}),
        ...(limitationNote !== undefined ? { copyWalletLimitationNote: limitationNote } : {}),
      },
      { notify: false }
    );
  }

  private recordOkxBalanceAndMeta(
    config: Pick<ScoutMonitorTaskConfig, 'scoutId' | 'scoutName'>,
    availUsdt: number,
    totalUsdt: number,
    fundingUsdt: number | null
  ): void {
    const parentScoutId = parseScoutTargetKey(config.scoutId).parentScoutId || config.scoutId;
    const prevMeta = scoutAccountLedger.getSyncMeta(parentScoutId);
    const now = Date.now();
    const entries: Array<Omit<ScoutAccountTradeRecord, 'recordId'>> = [];

    const prevTotal = prevMeta?.lastOkxTotalUsdt;
    if (typeof prevTotal === 'number' && Number.isFinite(prevTotal)) {
      const delta = Math.round((totalUsdt - prevTotal) * 100) / 100;
      if (Math.abs(delta) >= 0.01) {
        entries.push({
          dedupKey: `BAL:OKX:SWAP:${parentScoutId}:${Math.floor(now / 10000)}:${totalUsdt.toFixed(2)}`,
          scoutId: parentScoutId,
          scoutName: config.scoutName,
          exchange: 'OKX',
          timestamp: now,
          category: 'BALANCE_CHANGE',
          walletScope: 'OKX_SWAP',
          symbol: 'USDT',
          actionLabel: delta >= 0 ? '交易权益增加' : '交易权益变动',
          walletBalanceUsdt: totalUsdt,
          balanceDeltaUsdt: delta,
          sourceLabel: '欧易钱包余额对账',
          detail: `欧易交易账户总权益由 ${prevTotal.toFixed(2)}U 变动为 ${totalUsdt.toFixed(2)}U (${
            delta >= 0 ? '+' : ''
          }${delta.toFixed(2)}U)`,
        });
      }
    }

    if (fundingUsdt !== null && Number.isFinite(fundingUsdt)) {
      const prevFund = prevMeta?.lastOkxFundingUsdt;
      if (typeof prevFund === 'number' && Number.isFinite(prevFund)) {
        const delta = Math.round((fundingUsdt - prevFund) * 100) / 100;
        if (Math.abs(delta) >= 0.01) {
          entries.push({
            dedupKey: `BAL:OKX:FUND:${parentScoutId}:${Math.floor(now / 10000)}:${fundingUsdt.toFixed(2)}`,
            scoutId: parentScoutId,
            scoutName: config.scoutName,
            exchange: 'OKX',
            timestamp: now,
            category: 'BALANCE_CHANGE',
            walletScope: 'ASSET_TRANSFER',
            symbol: 'USDT',
            actionLabel: delta >= 0 ? '资金账户增加' : '资金账户变动',
            walletBalanceUsdt: fundingUsdt,
            balanceDeltaUsdt: delta,
            sourceLabel: '欧易钱包余额对账',
            detail: `欧易资金账户余额由 ${prevFund.toFixed(2)}U 变动为 ${fundingUsdt.toFixed(2)}U (${
              delta >= 0 ? '+' : ''
            }${delta.toFixed(2)}U)`,
          });
        }
      }
    }

    if (entries.length > 0) {
      scoutAccountLedger.recordEntries(entries);
    }

    scoutAccountLedger.updateSyncMeta(
      parentScoutId,
      {
        scoutName: config.scoutName,
        exchange: 'OKX',
        lastOkxAvailUsdt: availUsdt,
        lastOkxTotalUsdt: totalUsdt,
        ...(fundingUsdt !== null ? { lastOkxFundingUsdt: fundingUsdt } : {}),
      },
      { notify: false }
    );
  }

  private ingestBinanceUserTrades(scoutId: string, scoutName: string, trades: any[]): number {
    if (!Array.isArray(trades) || trades.length === 0) return 0;
    const parentScoutId = parseScoutTargetKey(scoutId).parentScoutId || scoutId;
    const entries: Array<Omit<ScoutAccountTradeRecord, 'recordId'>> = [];
    for (const t of trades) {
      if (!t || typeof t !== 'object') continue;
      const symbol = normalizeSymbol(String(t.symbol || ''));
      if (!symbol) continue;
      const qty = parseFloat(String(t.qty ?? '0')) || 0;
      const price = parseFloat(String(t.price ?? '0')) || 0;
      const quoteQty = parseFloat(String(t.quoteQty ?? '0')) || qty * price;
      const realizedPnl = parseFloat(String(t.realizedPnl ?? '0'));
      const fee = Math.abs(parseFloat(String(t.commission ?? '0')) || 0);
      const rawSide = String(t.side || '').toUpperCase();
      const posSideRaw = String(t.positionSide || '').toUpperCase();
      const side: 'LONG' | 'SHORT' | 'BUY' | 'SELL' | undefined =
        posSideRaw === 'LONG' || posSideRaw === 'SHORT'
          ? (posSideRaw as 'LONG' | 'SHORT')
          : rawSide === 'BUY' || rawSide === 'SELL'
            ? (rawSide as 'BUY' | 'SELL')
            : undefined;
      const ts = Number(t.time || 0) || Date.now();
      const tradeId = String(t.id ?? t.orderId ?? ts);
      const hasPnl = Number.isFinite(realizedPnl) && Math.abs(realizedPnl) > 0;
      const actionLabel = hasPnl ? '平仓成交' : rawSide === 'BUY' ? '买入成交' : '卖出成交';
      entries.push({
        dedupKey: `BN_TRADE:${parentScoutId}:${symbol}:${tradeId}`,
        scoutId: parentScoutId,
        scoutName,
        exchange: 'BINANCE',
        timestamp: ts,
        category: 'FILL',
        walletScope: 'FAPI_FUTURES',
        symbol,
        side,
        actionLabel,
        qty,
        price,
        notionalUsdt: quoteQty > 0 ? quoteQty : undefined,
        ...(Number.isFinite(realizedPnl) && hasPnl ? { realizedPnl } : {}),
        ...(fee > 0 ? { fee, feeAsset: String(t.commissionAsset || 'USDT') } : {}),
        orderId: t.orderId ? String(t.orderId) : undefined,
        tradeId,
        sourceLabel: '币安fapi成交接口',
        detail: `${symbol} ${rawSide}${posSideRaw && posSideRaw !== 'BOTH' ? `(${posSideRaw})` : ''} 成交 ${qty} @ ${price}`,
      });
    }
    return scoutAccountLedger.recordEntries(entries);
  }

  private maybeTriggerAutoAccountLedgerSync(task: InternalTask): void {
    const parentScoutId = parseScoutTargetKey(task.config.scoutId).parentScoutId || task.config.scoutId;
    const meta = scoutAccountLedger.getSyncMeta(parentScoutId);
    const now = Date.now();
    if (now - (meta?.lastAutoRestSyncAt || 0) < 60_000) return;
    scoutAccountLedger.updateSyncMeta(parentScoutId, { lastAutoRestSyncAt: now }, { notify: false });
    void this.syncScoutOwnAccountRecords({
      scoutId: task.config.scoutId,
      autoBackground: true,
    }).catch(() => {});
  }

  public async syncScoutOwnAccountRecords(params: {
    scoutId: string;
    scoutName?: string;
    exchange?: ScoutAccountRecordExchange;
    apiKey?: string;
    apiSecret?: string;
    passphrase?: string;
    autoBackground?: boolean;
  }) {
    const rawScoutId = String(params.scoutId || '').trim();
    if (!rawScoutId) {
      throw new Error('缺少侦察兵 scoutId');
    }
    const parentScoutId = parseScoutTargetKey(rawScoutId).parentScoutId || rawScoutId;

    // 优先复用服务端已托管任务配置中的密钥与名称（如果前端未显式回传）
    let matchedTask: InternalTask | undefined = this.tasks.get(rawScoutId);
    if (!matchedTask) {
      for (const t of this.tasks.values()) {
        const pid = parseScoutTargetKey(t.config.scoutId).parentScoutId || t.config.scoutId;
        if (pid === parentScoutId && t.config.connectionMode === 'HIDDEN_API' && t.config.apiKey) {
          matchedTask = t;
          break;
        }
      }
    }

    const exchange = (params.exchange || matchedTask?.config.exchange) as
      | ScoutAccountRecordExchange
      | undefined;
    const scoutName = String(
      params.scoutName || matchedTask?.config.scoutName || scoutAccountLedger.getSyncMeta(parentScoutId)?.scoutName || parentScoutId
    ).trim();
    const apiKey = String(params.apiKey ?? matchedTask?.config.apiKey ?? '').trim();
    const apiSecret = String(params.apiSecret ?? matchedTask?.config.apiSecret ?? '').trim();
    const passphrase = String(params.passphrase ?? matchedTask?.config.passphrase ?? '').trim();

    if (!exchange || (exchange !== 'BINANCE' && exchange !== 'OKX')) {
      throw new Error('请先为该侦察兵指定有效的交易所类型 (BINANCE / OKX)');
    }
    if (!apiKey || !apiSecret || (exchange === 'OKX' && !passphrase)) {
      throw new Error(
        `该侦察兵未配置小号只读 API 密钥，无法抓取跟单号自身交易记录（请先在 ① 区配置小号只读 API）`
      );
    }

    const controller = new AbortController();
    const timeoutTimer = setTimeout(() => controller.abort(), 14_000);
    const signal = controller.signal;
    let addedCount = 0;

    try {
      if (exchange === 'BINANCE') {
        const offset = await this.getBinanceServerOffset();
        const signQs = (qs: string) => crypto.createHmac('sha256', apiSecret).update(qs).digest('hex');

        const incomeQs = `limit=50&timestamp=${Date.now() + offset - 300}&recvWindow=60000`;
        const balQs = `timestamp=${Date.now() + offset - 300}&recvWindow=60000`;
        const walletQs = `quoteAsset=USDT&timestamp=${Date.now() + offset - 300}&recvWindow=60000`;

        const [incomeSettled, balSettled, walletSettled] = await Promise.allSettled([
          privateHttpRequest(
            `https://fapi.binance.com/fapi/v1/income?${incomeQs}&signature=${signQs(incomeQs)}`,
            { method: 'GET', headers: { 'X-MBX-APIKEY': apiKey }, signal, timeoutMs: 7000 }
          ),
          privateHttpRequest(
            `https://fapi.binance.com/fapi/v2/balance?${balQs}&signature=${signQs(balQs)}`,
            { method: 'GET', headers: { 'X-MBX-APIKEY': apiKey }, signal, timeoutMs: 6000 }
          ),
          privateHttpRequest(
            `https://api.binance.com/sapi/v1/asset/wallet/balance?${walletQs}&signature=${signQs(walletQs)}`,
            { method: 'GET', headers: { 'X-MBX-APIKEY': apiKey }, signal, timeoutMs: 6000 }
          ),
        ]);

        const candidateSymbols = new Set<string>();
        if (matchedTask) {
          for (const p of matchedTask.lastSnapshot.values()) {
            if (!isLeadFallbackSource(p.source) && p.symbol && !p.symbol.startsWith('PRIVACY_')) {
              candidateSymbols.add(p.symbol);
            }
          }
        }
        for (const existing of scoutAccountLedger.getRecordsForScout(parentScoutId).records) {
          if (existing.symbol && existing.symbol !== 'USDT' && existing.symbol !== 'SYSTEM') {
            candidateSymbols.add(existing.symbol);
          }
        }

        const incomeEntries: Array<Omit<ScoutAccountTradeRecord, 'recordId'>> = [];
        if (incomeSettled.status === 'fulfilled' && incomeSettled.value.ok && Array.isArray(incomeSettled.value.data)) {
          for (const row of incomeSettled.value.data) {
            if (!row || typeof row !== 'object') continue;
            const sym = row.symbol ? normalizeSymbol(String(row.symbol)) : 'USDT';
            if (sym && sym !== 'USDT') candidateSymbols.add(sym);
            const incVal = parseFloat(String(row.income ?? '0'));
            if (!Number.isFinite(incVal) || Math.abs(incVal) < 1e-8) continue;
            const incType = String(row.incomeType || 'INCOME').toUpperCase();
            const ts = Number(row.time || 0) || Date.now();
            const tranId = String(row.tranId || `${incType}_${ts}`);
            const labelMap: Record<string, string> = {
              REALIZED_PNL: '已实现盈亏',
              COMMISSION: '交易手续费',
              FUNDING_FEE: '资金费用',
              TRANSFER: '合约划转',
              INTERNAL_TRANSFER: '内部划转',
            };
            incomeEntries.push({
              dedupKey: `BN_INC:${parentScoutId}:${tranId}:${incType}`,
              scoutId: parentScoutId,
              scoutName,
              exchange: 'BINANCE',
              timestamp: ts,
              category: 'INCOME_PNL',
              walletScope: incType.includes('TRANSFER') ? 'ASSET_TRANSFER' : 'FAPI_FUTURES',
              symbol: sym || 'USDT',
              actionLabel: labelMap[incType] || incType,
              ...(incType === 'COMMISSION'
                ? { fee: Math.abs(incVal), feeAsset: String(row.asset || 'USDT') }
                : { realizedPnl: incVal }),
              tradeId: tranId,
              sourceLabel: '币安fapi收益流水',
              detail: `${row.info ? String(row.info) : labelMap[incType] || incType} (${
                incVal >= 0 ? '+' : ''
              }${incVal.toFixed(4)} ${row.asset || 'USDT'})`,
            });
          }
        }
        addedCount += scoutAccountLedger.recordEntries(incomeEntries);

        // 对关联过的币种拉取最近 fapi 真实成交明细（最多取 5 个币种，严格节流保护）
        const symbolsToQuery = Array.from(candidateSymbols).slice(0, 5);
        for (const sym of symbolsToQuery) {
          if (signal.aborted) break;
          await sleep(160);
          const tQs = `symbol=${encodeURIComponent(sym)}&limit=30&timestamp=${
            Date.now() + offset - 300
          }&recvWindow=60000`;
          const tRes = await privateHttpRequest(
            `https://fapi.binance.com/fapi/v1/userTrades?${tQs}&signature=${signQs(tQs)}`,
            { method: 'GET', headers: { 'X-MBX-APIKEY': apiKey }, signal, timeoutMs: 5000 }
          ).catch(() => null);
          if (tRes?.ok && Array.isArray(tRes.data)) {
            addedCount += this.ingestBinanceUserTrades(parentScoutId, scoutName, tRes.data);
          }
        }

        // 手动同步时额外探测 U 本位合约资金划转流水 (MAIN_UMFUTURE / UMFUTURE_MAIN)，若 Key 无现货权限则静默略过
        if (!params.autoBackground && !signal.aborted) {
          for (const transferType of ['MAIN_UMFUTURE', 'UMFUTURE_MAIN'] as const) {
            if (signal.aborted) break;
            await sleep(120);
            const trQs = `type=${transferType}&size=20&timestamp=${
              Date.now() + offset - 300
            }&recvWindow=60000`;
            const trRes = await privateHttpRequest(
              `https://api.binance.com/sapi/v1/asset/transfer?${trQs}&signature=${signQs(trQs)}`,
              { method: 'GET', headers: { 'X-MBX-APIKEY': apiKey }, signal, timeoutMs: 5000 }
            ).catch(() => null);
            if (trRes?.ok && Array.isArray(trRes.data?.rows)) {
              const transferEntries: Array<Omit<ScoutAccountTradeRecord, 'recordId'>> = [];
              for (const r of trRes.data.rows) {
                const amt = parseFloat(String(r?.amount ?? '0'));
                if (!Number.isFinite(amt) || amt <= 0) continue;
                const ts = Number(r?.timestamp || 0) || Date.now();
                const signedAmt = transferType === 'MAIN_UMFUTURE' ? amt : -amt;
                transferEntries.push({
                  dedupKey: `BN_TRF:${parentScoutId}:${r?.tranId || `${transferType}_${ts}_${amt}`}`,
                  scoutId: parentScoutId,
                  scoutName,
                  exchange: 'BINANCE',
                  timestamp: ts,
                  category: 'BALANCE_CHANGE',
                  walletScope: 'ASSET_TRANSFER',
                  symbol: String(r?.asset || 'USDT').toUpperCase(),
                  actionLabel: transferType === 'MAIN_UMFUTURE' ? '转入合约' : '转出合约',
                  balanceDeltaUsdt: signedAmt,
                  tradeId: r?.tranId ? String(r.tranId) : undefined,
                  sourceLabel: '币安资金划转接口',
                  detail: `${transferType === 'MAIN_UMFUTURE' ? '现货 → U本位合约' : 'U本位合约 → 现货'} 划转 ${amt} ${
                    r?.asset || 'USDT'
                  }`,
                });
              }
              addedCount += scoutAccountLedger.recordEntries(transferEntries);
            }
          }
        }

        let fapiAvail: number | null = null;
        let fapiTotal: number | null = null;
        if (balSettled.status === 'fulfilled' && balSettled.value.ok && Array.isArray(balSettled.value.data)) {
          const usdt = balSettled.value.data.find((b: any) => String(b?.asset || '').toUpperCase() === 'USDT');
          if (usdt) {
            const avail = parseFloat(String(usdt.availableBalance ?? usdt.withdrawAvailable ?? ''));
            const total = parseFloat(String(usdt.balance ?? ''));
            if (Number.isFinite(avail)) fapiAvail = Math.round(avail * 100) / 100;
            if (Number.isFinite(total)) fapiTotal = Math.round(total * 100) / 100;
          }
        }
        let copyUsdt: number | null = null;
        let copyErr = '';
        if (walletSettled.status === 'fulfilled') {
          const wRes = walletSettled.value;
          if (wRes.ok && Array.isArray(wRes.data)) {
            const cw = wRes.data.find((w: any) => /copy/i.test(String(w?.walletName || w?.wallet || '')));
            const bal = cw ? parseFloat(String(cw.balance ?? cw.amount ?? '')) : 0;
            copyUsdt = Number.isFinite(bal) ? Math.round(bal * 100) / 100 : 0;
          } else if (wRes.data?.code) {
            copyErr = `${wRes.data.code}: ${wRes.data.msg || '受限'}`;
          }
        }

        const fapiIncomeErr =
          incomeSettled.status === 'fulfilled' &&
          incomeSettled.value.data &&
          typeof incomeSettled.value.data.code === 'number' &&
          incomeSettled.value.data.code < 0
            ? `${incomeSettled.value.data.code}: ${incomeSettled.value.data.msg || 'fapi收益查询受限'}`
            : incomeSettled.status === 'rejected'
              ? String(incomeSettled.reason?.message || 'fapi收益请求失败')
              : '';
        const fapiBalErr =
          balSettled.status === 'fulfilled' &&
          balSettled.value.data &&
          typeof balSettled.value.data.code === 'number' &&
          balSettled.value.data.code < 0
            ? `${balSettled.value.data.code}: ${balSettled.value.data.msg || 'fapi余额查询受限'}`
            : balSettled.status === 'rejected'
              ? String(balSettled.reason?.message || 'fapi余额请求失败')
              : '';

        this.recordBinanceBalanceAndMeta(
          { scoutId: parentScoutId, scoutName },
          copyUsdt,
          fapiAvail,
          fapiTotal,
          copyErr
        );
        const fapiChannelFailed = Boolean(fapiIncomeErr && fapiBalErr);
        const syncErrMsg = fapiChannelFailed
          ? `fapi 通道受限 (${fapiIncomeErr})`
          : copyErr && copyUsdt === null && fapiIncomeErr
            ? `${fapiIncomeErr} / 跟单钱包: ${copyErr}`
            : undefined;
        scoutAccountLedger.updateSyncMeta(parentScoutId, {
          scoutName,
          exchange: 'BINANCE',
          lastSyncedAt: Date.now(),
          lastAutoRestSyncAt: Date.now(),
          lastSyncSummary: `fapi 成交/收益${
            copyUsdt !== null ? ` + 跟单钱包(${copyUsdt.toFixed(2)}U)` : ''
          }${!params.autoBackground ? ' + 划转流水' : ''}对账完成（新增/更新 ${addedCount} 条）`,
          lastSyncError: syncErrMsg,
        });
      } else {
        // OKX 自身账号成交、账单、跟单历史子仓与余额对账
        const ctValMap = await this.getOkxCtValMap();
        const fetchOkxSigned = async (requestPath: string) => {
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
            timeoutMs: 7000,
          });
        };

        const [fillsRes, billsRes, copyHistRes, balRes, fundRes] = await Promise.all([
          fetchOkxSigned('/api/v5/trade/fills?instType=SWAP&limit=50').catch(() => null),
          fetchOkxSigned('/api/v5/account/bills?instType=SWAP&limit=50').catch(() => null),
          fetchOkxSigned('/api/v5/copytrading/subpositions-history?instType=SWAP&limit=20').catch(() => null),
          fetchOkxSigned('/api/v5/account/balance?ccy=USDT').catch(() => null),
          fetchOkxSigned('/api/v5/asset/balances?ccy=USDT').catch(() => null),
        ]);

        const okxEntries: Array<Omit<ScoutAccountTradeRecord, 'recordId'>> = [];

        if (fillsRes?.ok && String(fillsRes.data?.code) === '0' && Array.isArray(fillsRes.data?.data)) {
          for (const f of fillsRes.data.data) {
            const instId = String(f?.instId || '').toUpperCase();
            if (!instId) continue;
            const symbol = normalizeSymbol(instId);
            const rawBase = instId.split('-')[0];
            const scaleFactor = !instId.startsWith('1000') && OKX_1000_BASES.has(rawBase) ? 1000 : 1;
            const ctVal = ctValMap.get(instId) || ctValMap.get(`${instId}-SWAP`) || 1;
            const rawSz = parseFloat(String(f?.fillSz ?? '0')) || 0;
            const qty = (Math.abs(rawSz) * ctVal) / scaleFactor;
            const price = (parseFloat(String(f?.fillPx ?? '0')) || 0) * scaleFactor;
            const pnl = parseFloat(String(f?.fillPnl ?? '0'));
            const fee = Math.abs(parseFloat(String(f?.fee ?? '0')) || 0);
            const ts = Number(f?.ts || 0) || Date.now();
            const tradeId = String(f?.tradeId || f?.billId || f?.ordId || ts);
            const posSideRaw = String(f?.posSide || '').toUpperCase();
            const sideRaw = String(f?.side || '').toUpperCase();
            const side: 'LONG' | 'SHORT' | 'BUY' | 'SELL' | undefined =
              posSideRaw === 'LONG' || posSideRaw === 'SHORT'
                ? (posSideRaw as 'LONG' | 'SHORT')
                : sideRaw === 'BUY' || sideRaw === 'SELL'
                  ? (sideRaw as 'BUY' | 'SELL')
                  : undefined;
            okxEntries.push({
              dedupKey: `OKX_FILL:${parentScoutId}:${tradeId}`,
              scoutId: parentScoutId,
              scoutName,
              exchange: 'OKX',
              timestamp: ts,
              category: 'FILL',
              walletScope: 'OKX_SWAP',
              symbol,
              side,
              actionLabel: Number.isFinite(pnl) && Math.abs(pnl) > 0 ? '平仓成交' : '合约成交',
              qty,
              price,
              notionalUsdt: qty > 0 && price > 0 ? qty * price : undefined,
              ...(Number.isFinite(pnl) && Math.abs(pnl) > 0 ? { realizedPnl: pnl } : {}),
              ...(fee > 0 ? { fee, feeAsset: String(f?.feeCcy || 'USDT') } : {}),
              orderId: f?.ordId ? String(f.ordId) : undefined,
              tradeId,
              sourceLabel: '欧易成交明细接口',
              detail: `${symbol} ${sideRaw}${posSideRaw ? `(${posSideRaw})` : ''} 成交 ${qty.toFixed(
                4
              )} @ ${price}`,
            });
          }
        }

        if (billsRes?.ok && String(billsRes.data?.code) === '0' && Array.isArray(billsRes.data?.data)) {
          for (const b of billsRes.data.data) {
            const billId = String(b?.billId || '').trim();
            if (!billId) continue;
            const pnl = parseFloat(String(b?.pnl ?? '0'));
            const fee = Math.abs(parseFloat(String(b?.fee ?? '0')) || 0);
            const balChg = parseFloat(String(b?.balChg ?? '0'));
            const billType = String(b?.type || '');
            // 仅收录包含盈亏、资金费或划转/显著余额变化的账单（type: 1划转, 2交易, 8资金费）
            const isNotableType = billType === '1' || billType === '8' || (Number.isFinite(pnl) && Math.abs(pnl) > 0);
            if (!isNotableType) continue;
            const ts = Number(b?.ts || 0) || Date.now();
            const sym = b?.instId ? normalizeSymbol(String(b.instId)) : 'USDT';
            const actionLabel =
              billType === '8' ? '资金费用' : billType === '1' ? '账户划转' : '账单盈亏';
            okxEntries.push({
              dedupKey: `OKX_BILL:${parentScoutId}:${billId}`,
              scoutId: parentScoutId,
              scoutName,
              exchange: 'OKX',
              timestamp: ts,
              category: billType === '1' ? 'BALANCE_CHANGE' : 'INCOME_PNL',
              walletScope: billType === '1' ? 'ASSET_TRANSFER' : 'OKX_SWAP',
              symbol: sym || 'USDT',
              actionLabel,
              ...(Number.isFinite(pnl) && Math.abs(pnl) > 0 ? { realizedPnl: pnl } : {}),
              ...(fee > 0 ? { fee, feeAsset: String(b?.ccy || 'USDT') } : {}),
              ...(billType === '1' && Number.isFinite(balChg) ? { balanceDeltaUsdt: balChg } : {}),
              tradeId: billId,
              sourceLabel: '欧易账单流水接口',
              detail: `${actionLabel} ${sym || ''} ${
                Number.isFinite(pnl) && Math.abs(pnl) > 0
                  ? `盈亏 ${pnl >= 0 ? '+' : ''}${pnl.toFixed(4)}U`
                  : Number.isFinite(balChg)
                    ? `变动 ${balChg >= 0 ? '+' : ''}${balChg.toFixed(4)}U`
                    : ''
              }`.trim(),
            });
          }
        }

        if (
          copyHistRes?.ok &&
          String(copyHistRes.data?.code) === '0' &&
          Array.isArray(copyHistRes.data?.data)
        ) {
          for (const cp of copyHistRes.data.data) {
            const subId = String(cp?.subPosId || '').trim();
            const instId = String(cp?.instId || '').toUpperCase();
            if (!subId || !instId) continue;
            const symbol = normalizeSymbol(instId);
            const rawBase = instId.split('-')[0];
            const scaleFactor = !instId.startsWith('1000') && OKX_1000_BASES.has(rawBase) ? 1000 : 1;
            const ctVal = ctValMap.get(instId) || ctValMap.get(`${instId}-SWAP`) || 1;
            const rawPos = parseFloat(String(cp?.subPos ?? '0')) || 0;
            const qty = (Math.abs(rawPos) * ctVal) / scaleFactor;
            const closePx = (parseFloat(String(cp?.closeAvgPx ?? cp?.openAvgPx ?? '0')) || 0) * scaleFactor;
            const pnl = parseFloat(String(cp?.pnl ?? '0'));
            const ts = Number(cp?.closeTime || cp?.uTime || cp?.openTime || 0) || Date.now();
            const pSide =
              String(cp?.posSide || '').toUpperCase() === 'SHORT'
                ? 'SHORT'
                : String(cp?.posSide || '').toUpperCase() === 'LONG'
                  ? 'LONG'
                  : undefined;
            okxEntries.push({
              dedupKey: `OKX_CP_HIST:${parentScoutId}:${subId}`,
              scoutId: parentScoutId,
              scoutName,
              exchange: 'OKX',
              timestamp: ts,
              category: 'FILL',
              walletScope: 'OKX_COPY',
              symbol,
              side: pSide,
              actionLabel: '跟单已平仓',
              qty,
              price: closePx > 0 ? closePx : undefined,
              ...(Number.isFinite(pnl) ? { realizedPnl: pnl } : {}),
              tradeId: subId,
              sourceLabel: '欧易跟单历史子仓',
              detail: `跟单子仓 ${symbol} ${pSide || ''} 已平仓 (${
                Number.isFinite(pnl) ? `${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)}U` : '--'
              })`,
            });
          }
        }

        addedCount += scoutAccountLedger.recordEntries(okxEntries);

        if (balRes?.ok && String(balRes.data?.code) === '0' && Array.isArray(balRes.data?.data)) {
          const acct = balRes.data.data[0];
          const details: any[] = Array.isArray(acct?.details) ? acct.details : [];
          const usdt = details.find((d) => String(d?.ccy || '').toUpperCase() === 'USDT');
          const avail = parseFloat(String(usdt?.availEq ?? usdt?.availBal ?? acct?.availEq ?? usdt?.cashBal ?? '0')) || 0;
          const total = parseFloat(String(usdt?.eq ?? acct?.totalEq ?? usdt?.cashBal ?? avail)) || avail;
          let fundBal: number | null = null;
          if (fundRes?.ok && String(fundRes.data?.code) === '0' && Array.isArray(fundRes.data?.data)) {
            const fRow = fundRes.data.data.find((d: any) => String(d?.ccy || '').toUpperCase() === 'USDT');
            const fParsed = parseFloat(String(fRow?.availBal ?? fRow?.bal ?? ''));
            if (Number.isFinite(fParsed)) fundBal = Math.round(fParsed * 100) / 100;
          }
          this.recordOkxBalanceAndMeta(
            { scoutId: parentScoutId, scoutName },
            Math.round(avail * 100) / 100,
            Math.round(total * 100) / 100,
            fundBal
          );
        }

        const copyRestrictedNote =
          copyHistRes && String(copyHistRes.data?.code) === '59263'
            ? '欧易普通账号触发 59263 跟单子仓查询限制，已通过小号自身成交明细 (trade/fills)、账单流水 (account/bills) 与余额对账采集。'
            : undefined;
        scoutAccountLedger.updateSyncMeta(parentScoutId, {
          scoutName,
          exchange: 'OKX',
          lastSyncedAt: Date.now(),
          lastAutoRestSyncAt: Date.now(),
          ...(copyRestrictedNote ? { copyWalletLimitationNote: copyRestrictedNote } : {}),
          lastSyncSummary: `欧易成交/账单对账完成（新增/更新 ${addedCount} 条）`,
          lastSyncError: undefined,
        });
      }

      scoutAccountLedger.saveNow();
      return {
        syncedNewCount: addedCount,
        ...scoutAccountLedger.getRecordsForScout(parentScoutId),
      };
    } catch (err: any) {
      const msg = String(err?.message || '同步跟单号自身记录失败');
      scoutAccountLedger.updateSyncMeta(parentScoutId, {
        scoutName,
        exchange,
        lastSyncError: msg,
      });
      throw err;
    } finally {
      clearTimeout(timeoutTimer);
    }
  }

  public getMonitorState(): ScoutMonitorSnapshot {
    const license = getScoutLicenseStatus();
    const activeSimParents = new Set<string>();
    const activeLiveParents = new Set<string>();
    const activeHiddenParents = new Set<string>();

    const tasks: ScoutTaskRuntimeStatus[] = [];
    for (const task of this.tasks.values()) {
      const parentScoutId = parseScoutTargetKey(task.config.scoutId).parentScoutId || task.config.scoutId;
      const meta = this.getTargetMeta(task.config.scoutId);
      const isRunning = !task.disposed && (task.status === 'RUNNING' || task.status === 'CONNECTING' || task.status === 'ERROR' || task.status === 'FUSED_DISCONNECTED');
      if (isRunning) {
        if (task.config.runMode === 'LIVE') activeLiveParents.add(parentScoutId);
        else activeSimParents.add(parentScoutId);
        if (task.config.connectionMode === 'HIDDEN_API') activeHiddenParents.add(parentScoutId);
      }

      const isRateLimited =
        task.status === 'ERROR' && task.lastError === BINANCE_RATE_LIMIT_FRIENDLY_MSG;
      const rateLimitState = isRateLimited ? getBinancePositionRateLimitState() : null;
      const nowMs = Date.now();
      const posRateLimitState = getBinancePositionRateLimitState();
      const fallbackCdRemMs = Math.max(
        0,
        (task.leadFallbackCooldownUntil || 0) - nowMs,
        task.leadFallbackRateLimited && posRateLimitState.active
          ? posRateLimitState.remainingMs
          : 0
      );
      const isFallbackRateLimited = Boolean(
        task.config.connectionMode === 'HIDDEN_API' &&
          task.config.exchange === 'BINANCE' &&
          (task.leadFallbackRateLimited || fallbackCdRemMs > 0)
      );

      const resolvedIsPrivate = Boolean(meta?.isPrivate ?? task.config.isPrivate);
      const resolvedInviteCode = (meta?.inviteCode ?? task.config.inviteCode ?? '').trim() || undefined;
      const resolvedPrivateReason = meta?.privateDetectReason ?? task.config.privateDetectReason;
      const privateEval = detectPrivateLeadTarget({
        isPrivate: resolvedIsPrivate,
        inviteCode: resolvedInviteCode,
        errorMessage: task.lastError,
        probeNotice: task.walletProbeNotice,
        channelErrorDetail: task.wsInfo?.errorDetail,
        privateDetectReason: resolvedPrivateReason,
      });

      const routing = this.resolveTaskSignalRouting(task);
      const effectiveTier: ScoutSignalSourceTier = task.signalSourceTier || routing.tier;
      const effectiveReadable =
        task.positionReadable !== undefined ? task.positionReadable : effectiveTier !== 'UNREADABLE';
      const effectiveUnreadableReason =
        task.positionUnreadableReason ||
        (!effectiveReadable
          ? resolvedIsPrivate
            ? '无法读取持仓信息：本程序不能读取私域带单员任何持仓数据信号'
            : '无法读取持仓信息'
          : undefined);

      let channelMode: ScoutTaskRuntimeStatus['channelMode'] = 'PUBLIC_POLL';
      let channelStatusLabel = privateEval.isRestrictedNotice
        ? '🔒 私域不可读（本程序不读私域持仓）'
        : effectiveTier === 'PUBLIC_LEAD_DIRECT'
          ? '🟢 一级路由·公域直读'
          : '无法读取持仓信息';
      let channelErrorDetail: string | undefined = !effectiveReadable
        ? effectiveUnreadableReason
        : privateEval.isRestrictedNotice
          ? task.lastError || privateEval.reason
          : undefined;

      if (effectiveTier === 'PUBLIC_LEAD_DIRECT') {
        channelMode = 'PUBLIC_POLL';
        if (isRateLimited) {
          channelStatusLabel = '🟡 公域直读限流冷却中';
          channelErrorDetail = task.lastError;
        } else if (!effectiveReadable) {
          channelStatusLabel = '🔴 无法读取持仓信息';
          channelErrorDetail = effectiveUnreadableReason;
        } else {
          channelStatusLabel =
            task.config.connectionMode === 'HIDDEN_API'
              ? '🟢 一级公域直读（小号仅后台记账）'
              : '🟢 一级路由·公域直读';
          channelErrorDetail = undefined;
        }
      } else if (task.config.connectionMode === 'HIDDEN_API') {
        const wsState: PrivateWsChannelState = task.wsInfo?.channelState || 'REST_FALLBACK';
        const isOkx59263Active = Boolean(task.config.exchange === 'OKX' && task.okx59263Fallback);
        const isBinanceCopyWalletOnly = Boolean(
          task.config.exchange === 'BINANCE' && task.binanceCopyWalletOnly
        );
        if (!effectiveReadable) {
          channelMode = wsState === 'AUTH_OR_NET_ERROR' ? 'AUTH_ERROR' : 'REST_FALLBACK';
          channelStatusLabel = privateEval.isPrivate
            ? '🔒 无法读取持仓信息（本程序不读私域持仓）'
            : '🔴 无法读取持仓信息';
          channelErrorDetail = effectiveUnreadableReason;
        } else if (wsState === 'WS_CONNECTED') {
          channelMode = 'WS_PUSH';
          channelStatusLabel = isBinanceCopyWalletOnly
            ? isFallbackRateLimited
              ? '🟡 带单兜底冷却中 · 小号WS在线'
              : task.lastSnapshot.size === 0 && (task.binanceCopyWalletUsdt ?? 0) > 0
                ? `💼 跟单钱包 ${task.binanceCopyWalletUsdt!.toFixed(2)}U · 无法直读跟单仓位`
                : '🟢 跟单钱包已连接 · WS在线'
            : task.config.exchange === 'BINANCE' &&
                task.binanceCopyWalletError &&
                task.lastSnapshot.size === 0
              ? '🟢 fapi WS在线 · 钱包读取受限'
              : isOkx59263Active
                ? '🟢 私有WS实时广播中 · 59263明文融合'
                : '🟢 私有WS实时广播中';
          channelErrorDetail = task.walletProbeNotice;
        } else if (
          wsState === 'AUTH_OR_NET_ERROR' ||
          ((task.status === 'ERROR' || task.status === 'FUSED_DISCONNECTED') &&
            task.consecutiveFailures > 0)
        ) {
          if (privateEval.isRestrictedNotice) {
            channelMode = 'REST_FALLBACK';
            channelStatusLabel = '🔒 无法读取持仓信息（私域不读持仓）';
            channelErrorDetail =
              effectiveUnreadableReason || task.walletProbeNotice || task.lastError || privateEval.reason;
          } else {
            channelMode = 'AUTH_ERROR';
            const rawErr =
              task.wsInfo?.errorDetail || task.lastError || task.walletProbeNotice || '';
            const shortCodeMatch = rawErr.match(/(-20\d{2}|-1\d{3}|501\d{2}|600\d{2})/);
            const shortReason = shortCodeMatch
              ? shortCodeMatch[1]
              : rawErr.replace(/^[^:：\[]+[:：]\s*/, '').trim().slice(0, 18);
            channelStatusLabel = shortReason
              ? `🔴 WS受阻（${shortReason}）`
              : '🔴 WS受阻（鉴权或网络异常）';
            channelErrorDetail = rawErr;
          }
        } else {
          channelMode = 'REST_FALLBACK';
          channelStatusLabel = isOkx59263Active
            ? '🟢 59263降级·带单员直读 (1.8s)'
            : '🟡 WS重连与快速对账中';
          channelErrorDetail = task.wsInfo?.errorDetail || task.lastError || task.walletProbeNotice;
        }
      }

      const availableUsdt =
        task.subAccountBalance && task.subAccountBalance.availableUsdt !== null
          ? task.subAccountBalance.availableUsdt
          : null;
      const totalUsdt =
        task.subAccountBalance && task.subAccountBalance.totalWalletUsdt !== null
          ? task.subAccountBalance.totalWalletUsdt
          : null;
      const fundingUsdt =
        task.subAccountBalance &&
        task.subAccountBalance.fundingUsdt !== undefined &&
        task.subAccountBalance.fundingUsdt !== null
          ? task.subAccountBalance.fundingUsdt
          : null;
      const usedMarginUsdt =
        task.subAccountBalance &&
        task.subAccountBalance.usedMarginUsdt !== undefined &&
        task.subAccountBalance.usedMarginUsdt !== null
          ? task.subAccountBalance.usedMarginUsdt
          : null;
      const balanceError = task.subAccountBalance?.balanceError;
      const lowBalanceWarning =
        task.config.connectionMode === 'HIDDEN_API' &&
        availableUsdt !== null &&
        (totalUsdt ?? availableUsdt) < LOW_BALANCE_WARNING_USDT &&
        (fundingUsdt ?? 0) < LOW_BALANCE_WARNING_USDT &&
        availableUsdt < LOW_BALANCE_WARNING_USDT;

      const hasFundedBinanceCopyWallet =
        task.config.exchange === 'BINANCE' &&
        typeof task.binanceCopyWalletUsdt === 'number' &&
        task.binanceCopyWalletUsdt > 0;

      tasks.push({
        scoutId: task.config.scoutId,
        parentScoutId,
        scoutName: task.config.scoutName,
        runMode: task.config.runMode,
        exchange: task.config.exchange,
        connectionMode: task.config.connectionMode,
        signalSourceTier: effectiveTier,
        positionReadable: effectiveReadable,
        ...(effectiveUnreadableReason ? { positionUnreadableReason: effectiveUnreadableReason } : {}),
        leadPortfolioId: sanitizePortfolioId(task.config.leadPortfolioId, task.config.exchange) || undefined,
        boundTraderNickname: meta?.traderNickname || task.config.boundTraderNickname,
        targetStatus: meta?.status,
        ...(privateEval.isPrivate ? { isPrivate: true } : {}),
        ...(resolvedInviteCode ? { inviteCode: resolvedInviteCode } : {}),
        ...(privateEval.reason ? { privateDetectReason: privateEval.reason } : {}),
        ...(privateEval.isRestrictedNotice ? { privateRestricted: true } : {}),
        ...(privateEval.isPrivate &&
        task.config.connectionMode === 'HIDDEN_API' &&
        task.lastSnapshot.size === 0 &&
        !hasFundedBinanceCopyWallet &&
        !(task.config.exchange === 'BINANCE' && task.binanceCopyWalletError) &&
        (!task.sapiJoinedLeadPortfolioId ||
          task.sapiJoinedLeadPortfolioId !== sanitizePortfolioId(task.config.leadPortfolioId, task.config.exchange))
          ? { privateAppFollowUnverified: true }
          : {}),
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
        ...(isFallbackRateLimited
          ? {
              fallbackRateLimited: true,
              fallbackCooldownRemainingMs: fallbackCdRemMs,
              ...(task.leadFallbackError ? { fallbackErrorDetail: task.leadFallbackError } : {}),
            }
          : task.leadFallbackError
            ? { fallbackErrorDetail: task.leadFallbackError }
            : {}),
        channelMode,
        channelStatusLabel,
        wsConnected: Boolean(task.wsInfo?.wsConnected),
        wsSubscribedChannels: task.wsInfo?.subscribedChannels || [],
        wsEndpoint: task.wsInfo?.endpoint,
        wsReconnectAttempts: task.wsInfo?.reconnectAttempts ?? 0,
        lastWsHeartbeatAt: task.wsInfo?.lastWsHeartbeatAt,
        lastWsEventAt: task.wsInfo?.lastWsEventAt || task.wsInfo?.lastWsMessageAt,
        lastReconcileAt: task.lastReconcileAt,
        ...(channelErrorDetail ? { channelErrorDetail } : {}),
        ...(task.config.exchange === 'BINANCE' && task.binanceCopyWalletOnly
          ? { binanceCopyWalletOnly: true }
          : {}),
        ...(task.config.exchange === 'BINANCE' && task.binanceCopyWalletUsdt !== undefined
          ? { binanceCopyWalletUsdt: task.binanceCopyWalletUsdt }
          : {}),
        ...(task.config.exchange === 'BINANCE' && task.binanceCopyWalletError
          ? { binanceCopyWalletError: task.binanceCopyWalletError }
          : {}),
        ...(task.config.exchange === 'BINANCE' && task.binanceSapiStatusNote
          ? { binanceSapiStatusNote: task.binanceSapiStatusNote }
          : {}),
        ...(task.lastProbeTrace ? { lastProbeTrace: [...task.lastProbeTrace] } : {}),
        ...(task.lastProbeAt ? { lastProbeAt: task.lastProbeAt } : {}),
        ...(task.config.exchange === 'OKX' && task.okx59263Fallback ? { okx59263FallbackActive: true } : {}),
        ...(task.config.connectionMode === 'HIDDEN_API'
          ? {
              subAccountAvailableUsdt: availableUsdt,
              subAccountTotalUsdt: totalUsdt,
              subAccountFundingUsdt: fundingUsdt,
              subAccountUsedMarginUsdt: usedMarginUsdt,
              ...(balanceError ? { subAccountBalanceError: balanceError } : {}),
              lowBalanceWarning,
            }
          : {}),
        baselineInitialized: task.baselineInitialized,
        baselineCount: task.baselineCount,
        activeTrackedCount: task.disposed || task.status === 'PAUSED' ? 0 : task.lastSnapshot.size,
        pendingDebounceCount: task.pendingSignals.size + task.wsMicroDebounceTimers.size,
        detectedPositions:
          task.disposed || task.status === 'PAUSED' ? [] : Array.from(task.lastSnapshot.values()),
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
        activeSimCount: activeSimParents.size,
        activeLiveCount: activeLiveParents.size,
        activeHiddenReadOnlyCount: activeHiddenParents.size,
      },
      publicCacheSize: this.publicLeadCache.size,
      tasks,
      rejectedTasks: [...this.rejectedTasks],
      recentWsEvents: [...this.recentWsEvents],
    };
  }
}

export const scoutSignalMonitor = new ScoutSignalMonitor();
