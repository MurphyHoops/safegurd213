/**
 * 🛰️ [OKX & Binance Lead Trader Search & Normalization Service]
 * services/leadTraderSearchService.ts
 *
 * 独立带单员搜索代理与标准化清洗模块：
 * - OKX: 对接官方 V5 公开接口 public-lead-traders + public-stats（无需登录态）
 *   * 从 pnlRatios 净值曲线实时计算真实最大回撤、7日/30日区间收益率与日收益率夏普比率
 *   * 通过 public-stats 补齐跟单者总盈亏 (curCopyTraderPnl) 与带单员自有资金 (investAmt)
 * - Binance: 对接币安跟单广场公开检索接口 + lead-portfolio/detail，内置 1000ms 请求节流阀 + 60 秒内存缓存 + 指数退避重试
 * - 统一标准化输出含 isPositionPublic、量化指标、AI 诊断标签与一针见血评语
 */

import axios from 'axios';
import {
  getConfiguredProxyPool,
  getConfiguredProxyUrl,
  getOkxTransportAgent,
  getSafeProxyHost,
  rotateConfiguredProxyNode,
} from './scoutPrivateWsManager';

export type LeadTraderExchange = 'OKX' | 'BINANCE';
export type SearchExchangeFilter = 'ALL' | LeadTraderExchange;
export type SearchPeriod = '7D' | '30D' | '90D' | '180D';
export type SearchSortBy =
  | 'scoutScore'
  | 'periodRoi'
  | 'roi7d'
  | 'roi30d'
  | 'winRate'
  | 'aum'
  | 'maxDrawdown'
  | 'leadDays'
  | 'sharpeRatio'
  | 'calmarRatio'
  | 'copyTraderPnl';

export type PositionVisibilityFilter = 'all' | 'public' | 'hidden';

export interface LeadTraderSearchParams {
  exchange?: SearchExchangeFilter;
  keyword?: string;
  period?: SearchPeriod;
  sortBy?: SearchSortBy;
  positionVisibility?: PositionVisibilityFilter;
  onlyPublicPosition?: boolean;
  onlyNotFull?: boolean;
  forceRefresh?: boolean;
  // 智能严选与高级量化筛选
  smartAiFilter?: boolean;
  minLeadDays?: number;
  maxDrawdownLimit?: number;
  minAum?: number;
  onlyCopyTraderProfitable?: boolean;
  minSharpe?: number;
  excludeSuspectedMartingale?: boolean;
  // 商业化云端中转加速通道配置（未配置或 LOCAL_DIRECT 时保持本地直连）
  relayConfig?: {
    mode?: 'LOCAL_DIRECT' | 'CLOUD_RELAY';
    relayUrl?: string;
    accessToken?: string;
  };
}

export interface StandardizedLeadTrader {
  exchange: LeadTraderExchange;
  traderId: string;
  nickname: string;
  avatar: string;
  period: SearchPeriod;
  periodRoi: number;
  roi7d?: number;
  roi30d?: number;
  winRate: number;
  maxDrawdown: number;
  aum: number;
  leadDays: number;
  isFull: boolean;
  isPositionPublic: boolean;
  scoutScore: number;
  copyTraderCount?: number;
  maxCopyTraderCount?: number;
  // 核心量化风控与 AI 诊断字段
  copyTraderPnl: number | null;
  sharpeRatio: number | null;
  calmarRatio: number | null;
  leadTraderEquity: number | null;
  aiTags: string[];
  aiSummary: string;
  isPrivate?: boolean;
  inviteCode?: string;
  privateDetectReason?: string;
  maxLeverage?: number | null;
  tradeCount?: number | null;
  profitSharePct?: number | null;
  minCopyAmountUsd?: number | null;
}

export interface LeadTraderSearchMeta {
  isActiveSearch: boolean;
  queryType: 'NONE' | 'URL' | 'ID' | 'KEYWORD';
  rawQuery: string;
  resolvedId?: string;
  resolvedExchange?: LeadTraderExchange;
  bypassedFilters: boolean;
  looksLikeAccountUid?: boolean;
}

export interface LeadTraderSearchResult {
  success: boolean;
  traders: StandardizedLeadTrader[];
  total: number;
  fromCache: {
    OKX: boolean;
    BINANCE: boolean;
  };
  exchangeErrors: Partial<Record<LeadTraderExchange, string>>;
  binanceCooldown?: {
    active: boolean;
    remainingMs: number;
    cooldownUntil: number;
  };
  relayMeta?: {
    usedRelay: boolean;
    fallbackToLocal?: boolean;
    notice?: string;
    latencyMs?: number;
    cacheUpdatedAt?: number | null;
  };
  searchMeta?: LeadTraderSearchMeta;
}

interface CacheEntry {
  data: StandardizedLeadTrader[];
  expiresAt: number;
  fetchedAt: number;
}

interface BinanceDetailCacheEntry {
  nickname?: string;
  avatarUrl?: string;
  aumAmount?: number | null;
  startTime?: number | null;
  currentCopyCount?: number;
  maxCopyCount?: number;
  positionShow?: boolean;
  portfolioType?: string;
  publicLeadPortfolioId?: string | null;
  leadTraderEquity: number | null;
  copierPnl: number | null;
  sharpRatio: number | null;
  maxLeverage?: number | null;
  tradeCount?: number | null;
  profitSharePct?: number | null;
  minCopyAmountUsd?: number | null;
  fetchedAt?: number;
  expiresAt: number;
}

interface OkxStatsCacheEntry {
  copyTraderPnl: number | null;
  leadTraderEquity: number | null;
  tradeCount?: number | null;
  expiresAt: number;
}

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 分钟（300s）榜单与详情强缓存
const DETAIL_CACHE_TTL_MS = 5 * 60 * 1000; // 5 分钟详情/统计缓存
const MAX_CACHE_ENTRIES = 80;
const BINANCE_THROTTLE_MS = 3200; // 榜单搜索单车道最小间隔 3.2 秒
const BINANCE_THROTTLE_JITTER_MS = 500; // 0~500ms 随机抖动，规避机械频率风控
const BINANCE_POSITIONS_THROTTLE_MS = 2500; // 活跃侦察兵持仓追踪独立车道最小间隔 2.5 秒（防止多路并发打满 90801003）
const BINANCE_POSITIONS_JITTER_MS = 400; // 0~400ms 随机抖动，错峰请求
const BINANCE_DIRECT_POS_CACHE_TTL_MS = 3000; // 公开带单持仓短时共享缓存 3.0 秒，多侦察兵共享快照降低频率
const BINANCE_COOLDOWN_STEPS_MS = [45_000, 90_000, 180_000]; // 榜单搜索 90801003 / HTTP 429 指数冷却阶梯（45s -> 90s -> 180s）
const BINANCE_POS_COOLDOWN_STEPS_MS = [15_000, 30_000, 60_000, 120_000]; // 活跃持仓追踪指数退避阶梯（15s -> 30s -> 60s -> 120s）
const MAX_BINANCE_DETAIL_ENRICH_PER_CALL = 3; // 单次默认列表最多串行补全 3 条未缓存详情，避免突发请求过密触发 90801003
const MAX_BINANCE_KEYWORD_DETAIL_ENRICH = 2; // 关键词直搜最多补全前 2 条详情，避免高延迟与额外限流风险
const UPSTREAM_TIMEOUT_MS = 9000;
const OKX_PAGE_LIMIT = 20; // OKX V5 public-lead-traders 单页最大合法 limit = 20

export const BINANCE_RATE_LIMIT_FRIENDLY_MSG =
  '触发币安请求频率限制（90801003），已自动冷却重试；如持续出现请切换代理节点（换 IP）';

const okxCache = new Map<string, CacheEntry>();
const okxFullRawCache = new Map<
  string,
  { items: any[]; expiresAt: number; fetchedAt: number }
>();
const okxInflight = new Map<
  string,
  Promise<{ traders: StandardizedLeadTrader[]; fromCache: boolean }>
>();
const binanceCache = new Map<string, CacheEntry>();
const lastBinanceSuccessCache = new Map<string, CacheEntry>();
const binanceDetailCache = new Map<string, BinanceDetailCacheEntry>();
const okxStatsCache = new Map<string, OkxStatsCacheEntry>();
const binanceInflight = new Map<string, Promise<StandardizedLeadTrader[]>>();
const directTraderIdCache = new Map<
  string,
  { trader: StandardizedLeadTrader | null; expiresAt: number }
>();
const directTraderInflight = new Map<string, Promise<StandardizedLeadTrader | null>>();
const binanceDetailInflight = new Map<string, Promise<BinanceLeadDetailResult>>();
const directPositionsCache = new Map<string, { result: BinanceDirectPositionsResult; expiresAt: number }>();
const directPositionsInflight = new Map<string, Promise<BinanceDirectPositionsResult>>();
const searchInflight = new Map<string, Promise<LeadTraderSearchResult>>();

let lastBinanceRequestAt = 0;
let binanceThrottleChain: Promise<void> = Promise.resolve();
let binanceRateLimitStreak = 0;
let binanceCooldownUntil = 0;
let lastBinanceRateLimitAt = 0;
let lastBinancePosRequestAt = 0;
let binancePosThrottleChain: Promise<void> = Promise.resolve();
let binancePosRateLimitStreak = 0;
let binancePosCooldownUntil = 0;
let lastBinancePosRateLimitAt = 0;
let activePriorityBinanceSearchCount = 0;
const binanceProxyNodeCooldowns = new Map<string, number>(); // key: proxyUrl or 'DIRECT' -> cooldownUntil

function resolveProxyKey(proxyUrl?: string | null): string {
  const clean = String(proxyUrl || '').trim();
  return clean || 'DIRECT';
}

function getEffectiveBinanceProxyUrl(explicitProxyUrl?: string | null): {
  proxyUrl: string;
  nodeKey: string;
  nodeLabel: string;
} {
  const explicit = String(explicitProxyUrl || '').trim();
  if (explicit) {
    return {
      proxyUrl: explicit,
      nodeKey: resolveProxyKey(explicit),
      nodeLabel: getSafeProxyHost(explicit) || 'custom-proxy',
    };
  }
  const pool = getConfiguredProxyPool();
  if (pool.length === 0) {
    return { proxyUrl: '', nodeKey: 'DIRECT', nodeLabel: 'DIRECT' };
  }
  const now = Date.now();
  const preferred = getConfiguredProxyUrl();
  if (preferred && (binanceProxyNodeCooldowns.get(preferred) || 0) <= now) {
    return {
      proxyUrl: preferred,
      nodeKey: preferred,
      nodeLabel: getSafeProxyHost(preferred) || 'proxy',
    };
  }
  for (let i = 0; i < pool.length; i++) {
    const candidate = pool[i];
    if ((binanceProxyNodeCooldowns.get(candidate) || 0) <= now) {
      return {
        proxyUrl: candidate,
        nodeKey: candidate,
        nodeLabel: getSafeProxyHost(candidate) || 'proxy',
      };
    }
  }
  return {
    proxyUrl: preferred || pool[0],
    nodeKey: preferred || pool[0],
    nodeLabel: getSafeProxyHost(preferred || pool[0]) || 'proxy',
  };
}

function hasHealthyAlternateProxyNode(currentNodeKey: string): boolean {
  const pool = getConfiguredProxyPool();
  if (pool.length <= 1) return false;
  const now = Date.now();
  return pool.some((u) => u !== currentNodeKey && (binanceProxyNodeCooldowns.get(u) || 0) <= now);
}

function applyCooldownJitter(baseMs: number): number {
  return Math.round(baseMs * (1 + Math.random() * 0.15));
}

class BinanceRateLimitError extends Error {
  public readonly remainingMs: number;
  constructor(message: string, remainingMs: number) {
    super(message);
    this.name = 'BinanceRateLimitError';
    this.remainingMs = remainingMs;
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function isBinanceRateLimitPayload(
  status: number,
  data?: any,
  rawText?: string
): boolean {
  if (status === 429) return true;
  const codeStr = data?.code !== undefined && data?.code !== null ? String(data.code).trim() : '';
  if (codeStr === '90801003') return true;
  const msg = String(data?.message ?? data?.msg ?? rawText ?? '');
  return /90801003|too many requests|rate limit/i.test(msg);
}

export function getBinanceRateLimitState(): {
  active: boolean;
  remainingMs: number;
  cooldownUntil: number;
  streak: number;
  message: string;
} {
  const now = Date.now();
  const remainingMs = Math.max(0, binanceCooldownUntil - now);
  return {
    active: remainingMs > 0,
    remainingMs,
    cooldownUntil: binanceCooldownUntil,
    streak: binanceRateLimitStreak,
    message: BINANCE_RATE_LIMIT_FRIENDLY_MSG,
  };
}

export function getBinancePositionRateLimitState(): {
  active: boolean;
  remainingMs: number;
  cooldownUntil: number;
  streak: number;
  message: string;
} {
  const now = Date.now();
  const remainingMs = Math.max(0, binancePosCooldownUntil - now);
  return {
    active: remainingMs > 0,
    remainingMs,
    cooldownUntil: binancePosCooldownUntil,
    streak: binancePosRateLimitStreak,
    message: BINANCE_RATE_LIMIT_FRIENDLY_MSG,
  };
}

export function triggerBinanceRateLimitCooldown(nodeKey?: string): {
  cooldownMs: number;
  cooldownUntil: number;
  streak: number;
  rotatedToHost?: string | null;
} {
  const now = Date.now();
  // 若当前已处于冷却期且剩余超过 5 秒，避免同一波排队请求重复抬升退避阶梯
  if (binanceCooldownUntil > now + 5000) {
    return {
      cooldownMs: binanceCooldownUntil - now,
      cooldownUntil: binanceCooldownUntil,
      streak: binanceRateLimitStreak,
    };
  }
  const idx = Math.min(binanceRateLimitStreak, BINANCE_COOLDOWN_STEPS_MS.length - 1);
  const cooldownMs = applyCooldownJitter(BINANCE_COOLDOWN_STEPS_MS[idx]);
  lastBinanceRateLimitAt = now;
  if (nodeKey) {
    binanceProxyNodeCooldowns.set(nodeKey, now + cooldownMs);
    if (nodeKey !== 'DIRECT' && hasHealthyAlternateProxyNode(nodeKey)) {
      const rot = rotateConfiguredProxyNode();
      return {
        cooldownMs: 0,
        cooldownUntil: 0,
        streak: binanceRateLimitStreak,
        rotatedToHost: rot.activeHost,
      };
    }
  }
  binanceRateLimitStreak = Math.min(binanceRateLimitStreak + 1, BINANCE_COOLDOWN_STEPS_MS.length);
  binanceCooldownUntil = now + cooldownMs;
  return {
    cooldownMs,
    cooldownUntil: binanceCooldownUntil,
    streak: binanceRateLimitStreak,
  };
}

export function triggerBinancePositionRateLimitCooldown(nodeKey?: string): {
  cooldownMs: number;
  cooldownUntil: number;
  streak: number;
  rotatedToHost?: string | null;
} {
  const now = Date.now();
  if (binancePosCooldownUntil > now + 3000) {
    return {
      cooldownMs: binancePosCooldownUntil - now,
      cooldownUntil: binancePosCooldownUntil,
      streak: binancePosRateLimitStreak,
    };
  }
  const idx = Math.min(binancePosRateLimitStreak, BINANCE_POS_COOLDOWN_STEPS_MS.length - 1);
  const cooldownMs = applyCooldownJitter(BINANCE_POS_COOLDOWN_STEPS_MS[idx]);
  lastBinancePosRateLimitAt = now;
  if (nodeKey) {
    binanceProxyNodeCooldowns.set(nodeKey, now + cooldownMs);
    if (nodeKey !== 'DIRECT' && hasHealthyAlternateProxyNode(nodeKey)) {
      const rot = rotateConfiguredProxyNode();
      return {
        cooldownMs: 0,
        cooldownUntil: 0,
        streak: binancePosRateLimitStreak,
        rotatedToHost: rot.activeHost,
      };
    }
  }
  binancePosRateLimitStreak = Math.min(
    binancePosRateLimitStreak + 1,
    BINANCE_POS_COOLDOWN_STEPS_MS.length
  );
  binancePosCooldownUntil = now + cooldownMs;
  return {
    cooldownMs,
    cooldownUntil: binancePosCooldownUntil,
    streak: binancePosRateLimitStreak,
  };
}

export function resetBinanceRateLimitCooldown(): void {
  const now = Date.now();
  binanceCooldownUntil = 0;
  // 渐进衰减而非一次成功立即清零，避免在临界频率处来回振荡触发 90801003
  if (now - lastBinanceRateLimitAt > 180_000) {
    binanceRateLimitStreak = 0;
  } else if (now - lastBinanceRateLimitAt > 45_000 && binanceRateLimitStreak > 0) {
    binanceRateLimitStreak -= 1;
  }
}

export function resetBinancePositionRateLimitCooldown(nodeKey?: string): void {
  const now = Date.now();
  if (nodeKey) {
    binanceProxyNodeCooldowns.delete(nodeKey);
  }
  binancePosCooldownUntil = 0;
  if (now - lastBinancePosRateLimitAt > 120_000) {
    binancePosRateLimitStreak = 0;
  } else if (now - lastBinancePosRateLimitAt > 30_000 && binancePosRateLimitStreak > 0) {
    binancePosRateLimitStreak -= 1;
  }
}

function pruneCache(cache: Map<string, CacheEntry>) {
  const now = Date.now();
  for (const [k, v] of cache.entries()) {
    if (v.expiresAt <= now || !Array.isArray(v.data) || v.data.length === 0) {
      cache.delete(k);
    }
  }
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (!oldestKey) break;
    cache.delete(oldestKey);
  }
}

function pruneMapByExpiry<T extends { expiresAt: number }>(cache: Map<string, T>, maxEntries = 320) {
  const now = Date.now();
  for (const [k, v] of cache.entries()) {
    if (v.expiresAt <= now) {
      cache.delete(k);
    }
  }
  while (cache.size > maxEntries) {
    const oldestKey = cache.keys().next().value;
    if (!oldestKey) break;
    cache.delete(oldestKey);
  }
}

/**
 * 币安公域接口（bapi）双车道隔离限流器：
 * - SEARCH 车道：榜单搜索与详情补全，间隔 3.0s，触发 90801003 进入 45s -> 90s 搜索冷却
 * - POSITIONS 车道：活跃侦察兵开/平仓实时追踪，间隔 1.5s，独立轻冷却 12s -> 25s -> 45s，绝不被雷达搜索连累卡死几分钟
 */
function acquireBinanceThrottleSlot(
  lane: 'SEARCH' | 'POSITIONS' = 'SEARCH',
  skipGlobalCooldown = false
): Promise<void> {
  if (lane === 'POSITIONS') {
    if (!skipGlobalCooldown) {
      const preCheck = getBinancePositionRateLimitState();
      if (preCheck.active) {
        return Promise.reject(
          new BinanceRateLimitError(BINANCE_RATE_LIMIT_FRIENDLY_MSG, preCheck.remainingMs)
        );
      }
    }
    const next = binancePosThrottleChain.then(async () => {
      if (!skipGlobalCooldown) {
        const cdBefore = getBinancePositionRateLimitState();
        if (cdBefore.active) {
          throw new BinanceRateLimitError(BINANCE_RATE_LIMIT_FRIENDLY_MSG, cdBefore.remainingMs);
        }
      }
      const now = Date.now();
      const jitterMs = Math.floor(Math.random() * BINANCE_POSITIONS_JITTER_MS);
      const waitMs = Math.max(
        0,
        lastBinancePosRequestAt + BINANCE_POSITIONS_THROTTLE_MS + jitterMs - now
      );
      if (waitMs > 0) {
        await sleep(waitMs);
      }
      if (!skipGlobalCooldown) {
        const cdAfter = getBinancePositionRateLimitState();
        if (cdAfter.active) {
          throw new BinanceRateLimitError(BINANCE_RATE_LIMIT_FRIENDLY_MSG, cdAfter.remainingMs);
        }
      }
      lastBinancePosRequestAt = Date.now();
    });
    binancePosThrottleChain = next.catch(() => {});
    return next;
  }

  if (!skipGlobalCooldown) {
    const preCheck = getBinanceRateLimitState();
    if (preCheck.active) {
      return Promise.reject(
        new BinanceRateLimitError(BINANCE_RATE_LIMIT_FRIENDLY_MSG, preCheck.remainingMs)
      );
    }
  }
  const next = binanceThrottleChain.then(async () => {
    if (!skipGlobalCooldown) {
      const cdBefore = getBinanceRateLimitState();
      if (cdBefore.active) {
        throw new BinanceRateLimitError(BINANCE_RATE_LIMIT_FRIENDLY_MSG, cdBefore.remainingMs);
      }
    }
    const now = Date.now();
    const jitterMs = Math.floor(Math.random() * BINANCE_THROTTLE_JITTER_MS);
    const waitMs = Math.max(0, lastBinanceRequestAt + BINANCE_THROTTLE_MS + jitterMs - now);
    if (waitMs > 0) {
      await sleep(waitMs);
    }
    if (!skipGlobalCooldown) {
      const cdAfter = getBinanceRateLimitState();
      if (cdAfter.active) {
        throw new BinanceRateLimitError(BINANCE_RATE_LIMIT_FRIENDLY_MSG, cdAfter.remainingMs);
      }
    }
    lastBinanceRequestAt = Date.now();
  });
  binanceThrottleChain = next.catch(() => {});
  return next;
}

function round2(n: number): number {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

function parseNumeric(val: any, fallback = 0): number {
  if (typeof val === 'number') return Number.isFinite(val) ? val : fallback;
  if (typeof val === 'string') {
    const cleaned = val.replace(/[%,$\s]/g, '');
    const parsed = parseFloat(cleaned);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

function parseNullableNumeric(val: any): number | null {
  if (val === undefined || val === null || val === '') return null;
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val === 'string') {
    const cleaned = val.replace(/[%,$\s]/g, '');
    if (!cleaned) return null;
    const parsed = parseFloat(cleaned);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function normalizePercent(raw: any, sourceIsDecimalRatio: boolean): number {
  const num = parseNumeric(raw, 0);
  if (!Number.isFinite(num)) return 0;
  if (sourceIsDecimalRatio) {
    return round2(num * 100);
  }
  return round2(num);
}

function normalizeBoundedPercent(raw: any): number {
  const num = parseNumeric(raw, 0);
  if (!Number.isFinite(num)) return 0;
  // 胜率与回撤通常为 0~100；若上游返回 0~1 小数则转为百分比
  if (Math.abs(num) > 0 && Math.abs(num) <= 1) {
    return round2(Math.abs(num) * 100);
  }
  return round2(Math.min(100, Math.abs(num)));
}

function formatCompactMoney(val: number): string {
  const abs = Math.abs(val);
  const sign = val < 0 ? '-' : '';
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 10_000) return `${sign}$${(abs / 1_000).toFixed(1)}K`;
  return `${sign}$${Math.round(abs).toLocaleString('en-US')}`;
}

function getPeriodLabel(period: SearchPeriod): string {
  switch (period) {
    case '7D':
      return '7日';
    case '30D':
      return '30日';
    case '90D':
      return '90日';
    case '180D':
      return '180日';
  }
}

export function isSuspectedMartingaleTrader(trader: {
  winRate: number;
  leadDays: number;
}): boolean {
  return trader.winRate >= 99.5 && trader.leadDays < 30;
}

function computeCalmarRatio(periodRoi: number, maxDrawdown: number): number | null {
  if (!Number.isFinite(periodRoi) || !Number.isFinite(maxDrawdown) || maxDrawdown <= 0) {
    return null;
  }
  return round2(periodRoi / maxDrawdown);
}

function estimateSharpeFromRoiAndMdd(
  periodRoi: number,
  maxDrawdown: number,
  period: SearchPeriod
): number | null {
  if (!Number.isFinite(periodRoi)) return null;
  const effectiveMdd = Math.max(3, Number.isFinite(maxDrawdown) ? maxDrawdown : 0);
  const periodWeight =
    period === '7D' ? 0.9 : period === '30D' ? 0.65 : period === '90D' ? 0.5 : 0.42;
  const raw = (periodRoi / effectiveMdd) * periodWeight;
  return round2(Math.max(-5, Math.min(8, raw)));
}

/**
 * 综合质量评分（0~100）：
 * - 考量周期收益率、胜率、AUM 资金规模、公开持仓、夏普比率与跟单者盈利表现
 * - 显式惩罚规则：带单天数 < 30 天降权、最大回撤 > 20% 降权、疑似短周期扛单降权
 */
export function computeScoutScore(metrics: {
  periodRoi?: number;
  roi7d?: number;
  roi30d?: number;
  winRate: number;
  maxDrawdown: number;
  aum: number;
  leadDays: number;
  isPositionPublic: boolean;
  copyTraderPnl?: number | null;
  sharpeRatio?: number | null;
}): number {
  let score = 44;

  // 1. 收益表现 (最高 +24 分)
  const roi30 = typeof metrics.roi30d === 'number' ? metrics.roi30d : undefined;
  const roi7 = typeof metrics.roi7d === 'number' ? metrics.roi7d : undefined;
  const effectiveRoi =
    roi30 !== undefined && roi7 !== undefined
      ? roi30 * 0.65 + roi7 * 0.35
      : typeof metrics.periodRoi === 'number'
        ? metrics.periodRoi
        : roi30 ?? roi7 ?? 0;

  if (effectiveRoi > 0) {
    score += Math.min(24, Math.sqrt(effectiveRoi) * 2.4);
  } else if (effectiveRoi < 0) {
    score -= Math.min(22, Math.abs(effectiveRoi) * 0.6);
  }

  // 2. 胜率贡献 (最高 +14 分，以 50% 为基准)
  score += Math.max(-10, Math.min(14, (metrics.winRate - 50) * 0.42));

  // 3. 资产管理规模 AUM 稳健加权 (最高 +10 分)
  if (metrics.aum > 0) {
    score += Math.min(10, Math.max(0, Math.log10(metrics.aum + 1) - 3) * 3.1);
  }

  // 4. 长期带单经验加分 (最高 +8 分)
  if (metrics.leadDays >= 30) {
    score += Math.min(8, (metrics.leadDays - 30) / 25);
  }

  // 5. 持仓公开透明度加权
  score += metrics.isPositionPublic ? 4 : -4;

  // 6. 夏普比率加分 (最高 +5 分)
  if (typeof metrics.sharpeRatio === 'number' && Number.isFinite(metrics.sharpeRatio)) {
    if (metrics.sharpeRatio >= 1) {
      score += Math.min(5, (metrics.sharpeRatio - 1) * 2.2);
    } else if (metrics.sharpeRatio < 0) {
      score -= Math.min(6, Math.abs(metrics.sharpeRatio) * 2.5);
    }
  }

  // 7. 跟单者总盈亏校验 (最高 +5 分 / 亏损扣分)
  if (typeof metrics.copyTraderPnl === 'number' && Number.isFinite(metrics.copyTraderPnl)) {
    if (metrics.copyTraderPnl > 0) {
      score += Math.min(5, Math.max(1, Math.log10(metrics.copyTraderPnl + 1) - 1.5));
    } else if (metrics.copyTraderPnl < 0) {
      score -= 8;
    }
  }

  // ⚠️ 强制降权规则 1：带单天数 < 30 天显著降权
  if (metrics.leadDays < 30) {
    const daysDeficitRatio = Math.max(0, (30 - Math.max(0, metrics.leadDays)) / 30);
    score -= 10 + daysDeficitRatio * 15;
  }

  // ⚠️ 强制降权规则 2：最大回撤 > 20% 显著降权
  if (metrics.maxDrawdown > 20) {
    score -= 12 + Math.min(25, (metrics.maxDrawdown - 20) * 0.85);
  } else if (metrics.maxDrawdown > 10) {
    score -= (metrics.maxDrawdown - 10) * 0.4;
  }

  // ⚠️ 强制降权规则 3：疑似短周期 100% 胜率扛单降权
  if (metrics.winRate >= 99.5 && metrics.leadDays < 30) {
    score -= 14;
  }

  return Math.max(0, Math.min(100, Math.round(score)));
}

function evaluateTraderAiProfile(trader: {
  period: SearchPeriod;
  periodRoi: number;
  winRate: number;
  maxDrawdown: number;
  aum: number;
  leadDays: number;
  copyTraderPnl: number | null;
  sharpeRatio: number | null;
  calmarRatio: number | null;
}): { aiTags: string[]; aiSummary: string } {
  const tags: string[] = [];
  const suspectedMartingale = isSuspectedMartingaleTrader(trader);
  const periodLabel = getPeriodLabel(trader.period);

  if (suspectedMartingale) {
    tags.push('⚠️ 疑似扛单(100%胜率短周期)');
  }
  if (trader.maxDrawdown > 20) {
    tags.push('⚠️ 高回撤预警');
  }
  if (trader.copyTraderPnl !== null && trader.copyTraderPnl < 0) {
    tags.push('⚠️ 跟单群体亏损');
  }

  if (
    !suspectedMartingale &&
    trader.maxDrawdown <= 15 &&
    trader.periodRoi > 10 &&
    (trader.sharpeRatio === null || trader.sharpeRatio >= 1.2) &&
    (trader.copyTraderPnl === null || trader.copyTraderPnl >= 0)
  ) {
    tags.push('🛡️ 稳健印钞机');
  }

  if (trader.leadDays >= 180) {
    tags.push('🏛️ 半年老牌高手');
  } else if (trader.leadDays >= 90) {
    tags.push('🏛️ 老牌长青树');
  }

  if (trader.copyTraderPnl !== null && trader.copyTraderPnl > 0) {
    tags.push('💰 跟单者盈利');
  }

  if (
    trader.calmarRatio !== null &&
    trader.calmarRatio >= 3 &&
    trader.maxDrawdown > 0 &&
    !suspectedMartingale
  ) {
    tags.push('⚖️ 高收益回撤比');
  }

  if (trader.aum >= 100_000 && tags.length < 4) {
    tags.push('🐋 大资金青睐');
  }

  const aiTags = tags.slice(0, 4);

  let aiSummary: string;
  if (suspectedMartingale) {
    aiSummary = `⚠️ 仅带单 ${trader.leadDays} 天却保持 ${trader.winRate.toFixed(0)}% 高胜率，疑似靠扛单维持战绩，严禁直接重仓跟实盘。`;
  } else if (trader.maxDrawdown > 20) {
    const copierHint =
      trader.copyTraderPnl !== null
        ? trader.copyTraderPnl >= 0
          ? `跟单者累计盈利 ${formatCompactMoney(trader.copyTraderPnl)}，`
          : `跟单者累计亏损 ${formatCompactMoney(trader.copyTraderPnl)}，`
        : '';
    aiSummary = `⚠️ ${periodLabel}最大回撤达 ${trader.maxDrawdown.toFixed(1)}%，${copierHint}波动较剧烈，建议严控单笔仓位并开启防爆仓保护。`;
  } else if (trader.copyTraderPnl !== null && trader.copyTraderPnl < 0) {
    aiSummary = `⚠️ 虽${periodLabel}账面收益 ${trader.periodRoi >= 0 ? '+' : ''}${trader.periodRoi.toFixed(1)}%，但跟单者总盈亏 ${formatCompactMoney(trader.copyTraderPnl)}，存在滑点或分批加仓损耗，建议先模拟试跑观察。`;
  } else if (trader.leadDays >= 90 && trader.maxDrawdown <= 15 && trader.periodRoi > 0) {
    const sharpePart =
      trader.sharpeRatio !== null ? `，夏普 ${trader.sharpeRatio.toFixed(2)}` : '';
    const copierPart =
      trader.copyTraderPnl !== null && trader.copyTraderPnl > 0
        ? `，已为跟单者净赚 ${formatCompactMoney(trader.copyTraderPnl)}`
        : '';
    aiSummary = `✅ 历经 ${trader.leadDays} 天多轮行情考验，回撤稳控在 ${trader.maxDrawdown.toFixed(1)}%${sharpePart}${copierPart}，适合稳健型侦察兵长期跟踪。`;
  } else if (trader.periodRoi < 0) {
    aiSummary = `📉 当前${periodLabel}处于回撤调整期（${trader.periodRoi.toFixed(1)}%），最大回撤 ${trader.maxDrawdown.toFixed(1)}%，建议等待收益曲线企稳后再考虑接入。`;
  } else {
    const calmarPart =
      trader.calmarRatio !== null ? `，收益回撤比 ${trader.calmarRatio.toFixed(2)}` : '';
    const copierPart =
      trader.copyTraderPnl !== null && trader.copyTraderPnl > 0
        ? `，跟单者累计盈利 ${formatCompactMoney(trader.copyTraderPnl)}`
        : '';
    aiSummary = `📊 带单 ${trader.leadDays} 天，${periodLabel}收益 +${trader.periodRoi.toFixed(1)}%、最大回撤 ${trader.maxDrawdown.toFixed(1)}%${calmarPart}${copierPart}，建议先在模拟沙盒验证跟单滑点与节奏。`;
  }

  return { aiTags, aiSummary };
}

async function fetchJsonWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = UPSTREAM_TIMEOUT_MS,
  proxyUrl?: string
): Promise<{ ok: boolean; status: number; data: any; rawText: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const rawHeaders: Record<string, string> = {};
    if (init.headers) {
      if (init.headers instanceof Headers) {
        init.headers.forEach((v, k) => {
          rawHeaders[k] = v;
        });
      } else if (Array.isArray(init.headers)) {
        for (const [k, v] of init.headers) {
          rawHeaders[k] = v;
        }
      } else {
        Object.assign(rawHeaders, init.headers as Record<string, string>);
      }
    }
    const axRes = await axios.request({
      url,
      method: (init.method as any) || 'GET',
      headers: rawHeaders,
      ...(init.body !== undefined ? { data: init.body } : {}),
      timeout: timeoutMs,
      signal: controller.signal,
      httpsAgent: getOkxTransportAgent(proxyUrl),
      proxy: false as const,
      validateStatus: () => true,
      responseType: 'text',
      transformResponse: [(d) => d],
    });
    const rawText = typeof axRes.data === 'string' ? axRes.data : JSON.stringify(axRes.data ?? '');
    let data: any = null;
    try {
      data = JSON.parse(rawText);
    } catch {
      data = null;
    }
    return {
      ok: axRes.status >= 200 && axRes.status < 300,
      status: axRes.status,
      data,
      rawText,
    };
  } catch (err: any) {
    if (controller.signal.aborted || err?.name === 'AbortError' || err?.name === 'CanceledError' || err?.code === 'ECONNABORTED') {
      throw new Error(`上游请求超时 (${Math.round(timeoutMs / 1000)}s)`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

interface OkxCurveStats {
  maxDrawdown: number;
  roi7d?: number;
  roi30d?: number;
  sharpeRatio: number | null;
}

/**
 * 基于 OKX pnlRatios 每日累计收益率曲线计算：
 * 1) 真实峰谷最大回撤（彻底解决 OKX 榜单不返回 maxDd 导致显示 0.0% 的问题）
 * 2) 真实区间 7D / 30D 收益率（禁止直接拿当前周期 pnlRatio 重复填充多个周期）
 * 3) 日收益率年化夏普比率
 */
function analyzeOkxPnlCurve(rawCurve: any): OkxCurveStats {
  if (!Array.isArray(rawCurve) || rawCurve.length === 0) {
    return {
      maxDrawdown: 0,
      roi7d: undefined,
      roi30d: undefined,
      sharpeRatio: null,
    };
  }

  const points = rawCurve
    .map((p: any) => ({
      ts: parseNumeric(p?.beginTs ?? p?.ts, 0),
      eq: Math.max(0.0001, 1 + parseNumeric(p?.pnlRatio, 0)),
    }))
    .filter((p) => p.ts > 0)
    .sort((a, b) => a.ts - b.ts);

  if (points.length === 0) {
    return {
      maxDrawdown: 0,
      roi7d: undefined,
      roi30d: undefined,
      sharpeRatio: null,
    };
  }

  // 1. 峰谷最大回撤（从基线 1.0 与首个净值点较高者作为初始峰值）
  let peak = Math.max(1, points[0].eq);
  let maxDdRatio = 0;
  for (const pt of points) {
    if (pt.eq > peak) peak = pt.eq;
    const dd = (peak - pt.eq) / peak;
    if (dd > maxDdRatio) maxDdRatio = dd;
  }
  const maxDrawdown = round2(Math.min(100, Math.max(0, maxDdRatio * 100)));

  // 2. 基于净值曲线推算真实 7 日 / 30 日收益率（不依赖 dataRange）
  const latest = points[points.length - 1];
  const DAY_MS = 24 * 60 * 60 * 1000;
  const spanDays = (latest.ts - points[0].ts) / DAY_MS;

  const findBaselineEquity = (targetDays: number): number | null => {
    if (spanDays < targetDays - 2.5 || points.length < 2) return null;
    const targetTs = latest.ts - targetDays * DAY_MS;
    let best = points[0];
    let bestDiff = Math.abs(points[0].ts - targetTs);
    for (const pt of points) {
      const diff = Math.abs(pt.ts - targetTs);
      if (diff < bestDiff) {
        best = pt;
        bestDiff = diff;
      }
    }
    return best.eq > 0 ? best.eq : null;
  };

  let roi7d: number | undefined;
  const base7 = findBaselineEquity(7);
  if (base7 !== null) {
    roi7d = round2(((latest.eq / base7) - 1) * 100);
  }

  let roi30d: number | undefined;
  const base30 = findBaselineEquity(30);
  if (base30 !== null) {
    roi30d = round2(((latest.eq / base30) - 1) * 100);
  }

  // 3. 日/周期收益率年化夏普比率
  let sharpeRatio: number | null = null;
  if (points.length >= 6) {
    const stepDays = Math.max(1, spanDays / Math.max(1, points.length - 1));
    const periodsPerYear = 365 / stepDays;
    const periodReturns: number[] = [];
    for (let i = 1; i < points.length; i++) {
      const prevEq = points[i - 1].eq;
      if (prevEq > 0) {
        periodReturns.push(points[i].eq / prevEq - 1);
      }
    }
    if (periodReturns.length >= 5) {
      const mean = periodReturns.reduce((s, r) => s + r, 0) / periodReturns.length;
      const variance =
        periodReturns.reduce((s, r) => s + (r - mean) * (r - mean), 0) /
        (periodReturns.length - 1);
      const stdDev = Math.sqrt(variance);
      if (stdDev > 1e-6) {
        sharpeRatio = round2(
          Math.max(-10, Math.min(12, (mean / stdDev) * Math.sqrt(periodsPerYear)))
        );
      }
    }
  }

  return { maxDrawdown, roi7d, roi30d, sharpeRatio };
}

function mapOkxItem(
  item: any,
  period: SearchPeriod,
  statsDetail?: OkxStatsCacheEntry
): StandardizedLeadTrader | null {
  if (!item || typeof item !== 'object') return null;
  const traderId = String(item.uniqueCode || item.traderId || item.id || '').trim();
  if (!traderId) return null;

  const nickname = String(item.nickName || item.nickname || `OKX_${traderId.slice(0, 6)}`).trim();
  const avatar = String(item.portLink || item.avatar || '').trim();

  // OKX V5 public-lead-traders 返回榜单累计 pnlRatio（小数）与 pnlRatios 净值曲线
  const rawLeaderboardRoi = normalizePercent(item.pnlRatio, true);
  const curveStats = analyzeOkxPnlCurve(item.pnlRatios);

  const explicitRoi7d = parseNullableNumeric(item.pnlRatio7d ?? item.sevenDayPnlRatio);
  const explicitRoi30d = parseNullableNumeric(item.pnlRatio30d ?? item.thirtyDayPnlRatio);

  const roi7d =
    explicitRoi7d !== null
      ? round2(explicitRoi7d * 100)
      : curveStats.roi7d ?? (period === '7D' ? rawLeaderboardRoi : undefined);
  const roi30d =
    explicitRoi30d !== null
      ? round2(explicitRoi30d * 100)
      : curveStats.roi30d ?? (period === '30D' ? rawLeaderboardRoi : undefined);

  const periodRoi =
    period === '7D'
      ? roi7d ?? rawLeaderboardRoi
      : period === '30D'
        ? roi30d ?? rawLeaderboardRoi
        : rawLeaderboardRoi;

  const winRate = normalizeBoundedPercent(item.winRatio ?? item.winRate ?? 0);
  const explicitMdd = parseNullableNumeric(item.maxDd ?? item.mdd ?? item.maxDrawdown);
  const maxDrawdown =
    explicitMdd !== null && explicitMdd !== 0
      ? normalizeBoundedPercent(explicitMdd)
      : curveStats.maxDrawdown;

  const aum = round2(parseNumeric(item.aum, 0));
  const leadDays = Math.max(0, Math.floor(parseNumeric(item.leadDays, 0)));

  const copyTraderCount = Math.max(
    0,
    Math.floor(parseNumeric(item.copyTraderNum ?? item.curCopyTraderNum, 0))
  );
  const maxCopyTraderCount = Math.max(0, Math.floor(parseNumeric(item.maxCopyTraderNum, 0)));
  const isFull =
    item.isFull === true ||
    item.full === true ||
    (maxCopyTraderCount > 0 && copyTraderCount >= maxCopyTraderCount);

  const rawShow =
    item.positionShow ??
    item.showPos ??
    item.posShow ??
    item.showPosition ??
    item.showPositions ??
    item.isPositionPublic;
  const isPrivateOkx = Boolean(
    item.isPrivate === true ||
      item.inviteOnly === true ||
      String(item.copyMode || '').toLowerCase() === 'private' ||
      String(item.leadMode || '').toLowerCase() === 'private'
  );
  const isHiddenFlag =
    item.hidePos === true ||
    item.hidePos === '1' ||
    isPrivateOkx;
  const privateDetectReason = isPrivateOkx
    ? '欧易带单项目类型为私域带单 (private)，需邀请码并在欧易 App/Web 用小号受邀加入'
    : undefined;

  // OKX public-lead-traders 默认返回公开带单员；除非显式返回隐藏/私有字段，否则识别为公开持仓
  const isPositionPublic = isHiddenFlag
    ? false
    : rawShow !== undefined && rawShow !== null
      ? rawShow === true || rawShow === 1 || rawShow === 'true' || rawShow === '1'
      : true;

  const copyTraderPnl =
    statsDetail?.copyTraderPnl ??
    parseNullableNumeric(item.copyTraderPnl ?? item.curCopyTraderPnl);
  const leadTraderEquity =
    statsDetail?.leadTraderEquity ??
    parseNullableNumeric(item.investAmt ?? item.leadTraderEquity);

  const rawOkxMaxLever = parseNullableNumeric(
    item.maxLever ?? item.maxLeverage ?? item.lever ?? item.leverage
  );
  const maxLeverage =
    rawOkxMaxLever !== null && rawOkxMaxLever > 0 ? round2(rawOkxMaxLever) : null;
  const rawOkxTradeCount =
    statsDetail?.tradeCount ??
    parseNullableNumeric(item.tradeNum ?? item.totalTrades ?? item.orderNum);
  const tradeCount =
    rawOkxTradeCount !== null && rawOkxTradeCount > 0 ? Math.floor(rawOkxTradeCount) : null;
  const rawOkxProfitShare = parseNullableNumeric(
    item.profitSharingRatio ?? item.profitShareRatio ?? item.profitRatio
  );
  const profitSharePct =
    rawOkxProfitShare !== null && rawOkxProfitShare >= 0
      ? round2(rawOkxProfitShare <= 1 ? rawOkxProfitShare * 100 : rawOkxProfitShare)
      : null;
  const rawOkxMinCopy = parseNullableNumeric(
    item.minCopyAmt ?? item.minFollowAmt ?? item.copyMinAmt ?? item.minCopyAmount
  );
  const minCopyAmountUsd =
    rawOkxMinCopy !== null && rawOkxMinCopy > 0 ? round2(rawOkxMinCopy) : null;

  const sharpeRatio =
    curveStats.sharpeRatio ?? estimateSharpeFromRoiAndMdd(periodRoi, maxDrawdown, period);
  const calmarRatio = computeCalmarRatio(periodRoi, maxDrawdown);

  const scoutScore = computeScoutScore({
    periodRoi,
    roi7d,
    roi30d,
    winRate,
    maxDrawdown,
    aum,
    leadDays,
    isPositionPublic,
    copyTraderPnl,
    sharpeRatio,
  });

  const { aiTags, aiSummary } = evaluateTraderAiProfile({
    period,
    periodRoi,
    winRate,
    maxDrawdown,
    aum,
    leadDays,
    copyTraderPnl,
    sharpeRatio,
    calmarRatio,
  });

  return {
    exchange: 'OKX',
    traderId,
    nickname,
    avatar,
    period,
    periodRoi,
    ...(roi7d !== undefined ? { roi7d } : {}),
    ...(roi30d !== undefined ? { roi30d } : {}),
    winRate,
    maxDrawdown,
    aum,
    leadDays,
    isFull,
    isPositionPublic,
    scoutScore,
    copyTraderCount,
    maxCopyTraderCount,
    copyTraderPnl: copyTraderPnl !== null ? round2(copyTraderPnl) : null,
    sharpeRatio,
    calmarRatio,
    leadTraderEquity:
      leadTraderEquity !== null && leadTraderEquity > 0 ? round2(leadTraderEquity) : null,
    aiTags,
    aiSummary,
    ...(isPrivateOkx ? { isPrivate: true, privateDetectReason } : {}),
    ...(maxLeverage !== null ? { maxLeverage } : {}),
    ...(tradeCount !== null ? { tradeCount } : {}),
    ...(profitSharePct !== null ? { profitSharePct } : {}),
    ...(minCopyAmountUsd !== null ? { minCopyAmountUsd } : {}),
  };
}

const OKX_PUBLIC_HEADERS: Record<string, string> = {
  Accept: 'application/json',
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
};

async function enrichOkxPublicStats(
  rawItems: any[],
  period: SearchPeriod,
  forceRefresh = false
): Promise<Map<string, OkxStatsCacheEntry>> {
  pruneMapByExpiry(okxStatsCache, 320);
  const lastDaysMap: Record<SearchPeriod, string> = {
    '7D': '1',
    '30D': '2',
    '90D': '3',
    '180D': '4',
  };
  const lastDays = lastDaysMap[period] || '2';
  const result = new Map<string, OkxStatsCacheEntry>();
  const pendingIds: string[] = [];

  for (const item of rawItems) {
    const id = String(item?.uniqueCode || item?.traderId || item?.id || '').trim();
    if (!id || result.has(id) || pendingIds.includes(id)) continue;

    const cacheKey = `${id}:${lastDays}`;
    const cached = okxStatsCache.get(cacheKey);
    if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
      result.set(id, cached);
    } else {
      pendingIds.push(id);
    }
  }

  // 分批柔和并发查询 public-stats 补齐跟单者盈亏 (curCopyTraderPnl) 与自有资金 (investAmt)，规避 OKX 50011 限频
  const chunkSize = 5;
  for (let i = 0; i < pendingIds.length; i += chunkSize) {
    if (i > 0) {
      await sleep(320);
    }
    const chunk = pendingIds.slice(i, i + chunkSize);
    await Promise.all(
      chunk.map(async (id) => {
        const url = `https://www.okx.com/api/v5/copytrading/public-stats?instType=SWAP&uniqueCode=${encodeURIComponent(id)}&lastDays=${lastDays}`;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const res = await fetchJsonWithTimeout(
              url,
              { method: 'GET', headers: OKX_PUBLIC_HEADERS },
              4000
            );
            if (res.data?.code === '50011' || res.status === 429) {
              if (attempt === 0) {
                await sleep(650 + Math.floor(Math.random() * 250));
                continue;
              }
              break;
            }
            if (res.ok && (res.data?.code === '0' || res.data?.code === 0)) {
              const statObj = Array.isArray(res.data?.data) ? res.data.data[0] : res.data?.data;
              if (statObj && typeof statObj === 'object') {
                const rawPnl = parseNullableNumeric(
                  statObj.curCopyTraderPnl ?? statObj.copyTraderPnl
                );
                const rawEquity = parseNullableNumeric(statObj.investAmt);
                const explicitTrades = parseNullableNumeric(
                  statObj.tradeNum ?? statObj.totalTrades ?? statObj.orderNum
                );
                const profitDaysNum = Math.max(0, Math.floor(parseNumeric(statObj.profitDays, 0)));
                const lossDaysNum = Math.max(0, Math.floor(parseNumeric(statObj.lossDays, 0)));
                const winLossSum = profitDaysNum + lossDaysNum;
                const tradeCount =
                  explicitTrades !== null && explicitTrades > 0
                    ? Math.floor(explicitTrades)
                    : winLossSum > 0
                      ? winLossSum
                      : null;
                const entry: OkxStatsCacheEntry = {
                  copyTraderPnl: rawPnl !== null ? round2(rawPnl) : null,
                  leadTraderEquity: rawEquity !== null && rawEquity > 0 ? round2(rawEquity) : null,
                  tradeCount,
                  expiresAt: Date.now() + DETAIL_CACHE_TTL_MS,
                };
                result.set(id, entry);
                okxStatsCache.set(`${id}:${lastDays}`, entry);
              }
            }
            break;
          } catch {
            // 单个统计查询超时不阻断主列表，安全降级为 null
            break;
          }
        }
      })
    );
  }

  return result;
}

async function fetchOkxRawPageWithMeta(
  sortType: string,
  dataRange: string,
  page: number,
  nickName?: string
): Promise<{ ranks: any[]; totalPage: number }> {
  // OKX V5 规范：limit 严禁大于 20（否则报错 Parameter limit error）
  const query = new URLSearchParams({
    instType: 'SWAP',
    sortType,
    dataRange,
    page: String(page),
    limit: String(OKX_PAGE_LIMIT),
  });
  if (nickName && nickName.trim()) {
    query.set('nickName', nickName.trim());
  }
  const url = `https://www.okx.com/api/v5/copytrading/public-lead-traders?${query.toString()}`;

  const res = await fetchJsonWithTimeout(url, {
    method: 'GET',
    headers: OKX_PUBLIC_HEADERS,
  });

  if (!res.ok || !res.data || (res.data.code !== '0' && res.data.code !== 0)) {
    const detail = res.data?.msg || res.data?.message || `HTTP ${res.status}`;
    const codePart = res.data?.code !== undefined ? `[code=${res.data.code}] ` : '';
    throw new Error(`OKX 公开接口失败 ${codePart}${detail}`.trim());
  }

  const firstObj = Array.isArray(res.data?.data) ? res.data.data[0] : undefined;
  const rawList: any[] = Array.isArray(firstObj?.ranks)
    ? firstObj.ranks
    : Array.isArray(res.data?.data)
      ? res.data.data
      : [];
  const totalPage = Math.max(1, Math.floor(parseNumeric(firstObj?.totalPage, 1)));

  return { ranks: rawList, totalPage };
}

async function fetchOkxRawPage(
  sortType: string,
  dataRange: string,
  page: number,
  nickName?: string
): Promise<any[]> {
  const { ranks } = await fetchOkxRawPageWithMeta(sortType, dataRange, page, nickName);
  return ranks;
}

async function fetchOkxLeadTraders(params: LeadTraderSearchParams): Promise<{
  traders: StandardizedLeadTrader[];
  fromCache: boolean;
}> {
  pruneCache(okxCache);
  pruneMapByExpiry(okxFullRawCache, 16);
  const period: SearchPeriod = params.period || '30D';
  const rawKeyword = String(params.keyword || '').trim();
  const parsedQuery = parseLeadTraderSearchInput(rawKeyword);
  // OKX V5 public-lead-traders 合法 sortType: overview | pnl_ratio | pnl | win_ratio | aum
  const sortMap: Record<string, string> = {
    periodRoi: 'pnl_ratio',
    roi7d: 'pnl_ratio',
    roi30d: 'pnl_ratio',
    winRate: 'win_ratio',
    aum: 'aum',
    scoutScore: 'overview',
    maxDrawdown: 'overview',
    leadDays: 'overview',
    sharpeRatio: 'overview',
    calmarRatio: 'overview',
    copyTraderPnl: 'pnl',
  };
  const dataRangeMap: Record<SearchPeriod, string> = {
    '7D': '7d',
    '30D': '30d',
    '90D': '90d',
    '180D': '180d',
  };
  const sortType = sortMap[params.sortBy || 'scoutScore'] || 'overview';
  const dataRange = dataRangeMap[period] || '30d';

  // 若为链接或纯 ID 查询，优先在本地缓存中检索；未命中由单人详情接口直连补全，不重复拉取多页榜单
  if (parsedQuery.isDirectId) {
    if (!params.forceRefresh) {
      const targetLower = parsedQuery.searchTerm.toLowerCase();
      for (const entry of okxCache.values()) {
        if (entry.expiresAt > Date.now()) {
          const hit = entry.data.find((t) => t.traderId.toLowerCase() === targetLower);
          if (hit) {
            return { traders: [hit], fromCache: true };
          }
        }
      }
    }
    return { traders: [], fromCache: false };
  }

  // 主动关键词远程检索：传入 nickName 参数并多页拉取全量榜单池进行精准/模糊匹配，仅对命中项补齐统计
  if (parsedQuery.queryType === 'KEYWORD' && parsedQuery.searchTerm) {
    const kw = parsedQuery.searchTerm;
    const kwLower = kw.toLowerCase();
    // ⚠️ 缓存 Key 必须包含关键词 kwLower，避免一次关键词搜索返回的局部子集污染后续其他关键词的检索缓存
    const fullCacheKey = `OKX_POOL:${dataRange}:overview:${kwLower}`;
    const cachedPool = okxFullRawCache.get(fullCacheKey);

    let allRawItems: any[] = [];
    let usedCache = false;

    if (!params.forceRefresh && cachedPool && cachedPool.expiresAt > Date.now() && cachedPool.items.length > 0) {
      allRawItems = cachedPool.items;
      usedCache = true;
    } else {
      const firstPage = await fetchOkxRawPageWithMeta('overview', dataRange, 1, kw);
      const maxPages = Math.min(10, Math.max(1, firstPage.totalPage));
      const dedupRaw = new Map<string, any>();
      for (const item of firstPage.ranks) {
        const id = String(item?.uniqueCode || item?.traderId || item?.id || '').trim();
        if (id && !dedupRaw.has(id)) dedupRaw.set(id, item);
      }

      // 若 page 1 已按服务端过滤只返回少数匹配项且 totalPage=1，无需再翻页；否则每批 2 页温和扫描
      for (let p = 2; p <= maxPages; p += 2) {
        if (p > 2) await sleep(240);
        const batchPages = p + 1 <= maxPages ? [p, p + 1] : [p];
        const results = await Promise.all(
          batchPages.map((pg) => fetchOkxRawPage('overview', dataRange, pg, kw).catch(() => []))
        );
        for (const rows of results) {
          for (const item of rows) {
            const id = String(item?.uniqueCode || item?.traderId || item?.id || '').trim();
            if (id && !dedupRaw.has(id)) dedupRaw.set(id, item);
          }
        }
      }

      allRawItems = Array.from(dedupRaw.values());
      if (allRawItems.length > 0) {
        okxFullRawCache.set(fullCacheKey, {
          items: allRawItems,
          fetchedAt: Date.now(),
          expiresAt: Date.now() + CACHE_TTL_MS,
        });
      }
    }

    const matchedRaw = allRawItems.filter((item) => {
      const id = String(item?.uniqueCode || item?.traderId || item?.id || '').trim().toLowerCase();
      const nick = String(item?.nickName || item?.nickname || '').trim().toLowerCase();
      return nick.includes(kwLower) || id.includes(kwLower);
    });

    const statsTarget = matchedRaw.slice(0, 20);
    const statsMap =
      statsTarget.length > 0
        ? await enrichOkxPublicStats(statsTarget, period, Boolean(params.forceRefresh))
        : new Map<string, OkxStatsCacheEntry>();

    const traders = matchedRaw
      .map((item) => {
        const id = String(item?.uniqueCode || item?.traderId || item?.id || '').trim();
        return mapOkxItem(item, period, id ? statsMap.get(id) : undefined);
      })
      .filter((t): t is StandardizedLeadTrader => t !== null);

    return { traders, fromCache: usedCache };
  }

  const cacheKey = `OKX:${dataRange}:${sortType}`;

  const cached = okxCache.get(cacheKey);
  if (!params.forceRefresh && cached && cached.data.length > 0 && cached.expiresAt > Date.now()) {
    return { traders: cached.data, fromCache: true };
  }

  let inflight = params.forceRefresh ? undefined : okxInflight.get(cacheKey);
  if (!inflight) {
    inflight = (async () => {
      // 严格遵守 limit=20 上限，通过 page=1, 2 翻页合并获取最多 40 位带单员
      const page1Promise = fetchOkxRawPage(sortType, dataRange, 1);
      const page2Promise = fetchOkxRawPage(sortType, dataRange, 2).catch(() => []);
      const [page1, page2] = await Promise.all([page1Promise, page2Promise]);

      const dedupRaw = new Map<string, any>();
      for (const item of [...page1, ...page2]) {
        const id = String(item?.uniqueCode || item?.traderId || item?.id || '').trim();
        if (id && !dedupRaw.has(id)) {
          dedupRaw.set(id, item);
        }
      }
      const rawItems = Array.from(dedupRaw.values());
      const statsMap = await enrichOkxPublicStats(rawItems, period, Boolean(params.forceRefresh));

      const traders = rawItems
        .map((item) => {
          const id = String(item?.uniqueCode || item?.traderId || item?.id || '').trim();
          return mapOkxItem(item, period, id ? statsMap.get(id) : undefined);
        })
        .filter((t): t is StandardizedLeadTrader => t !== null);

      if (traders.length > 0) {
        okxCache.set(cacheKey, {
          data: traders,
          fetchedAt: Date.now(),
          expiresAt: Date.now() + CACHE_TTL_MS,
        });
      }

      return { traders, fromCache: false };
    })();
    okxInflight.set(cacheKey, inflight);
  }

  try {
    return await inflight;
  } catch (err) {
    if (!params.forceRefresh && cached?.data && cached.data.length > 0) {
      return { traders: cached.data, fromCache: true };
    }
    throw err;
  } finally {
    if (okxInflight.get(cacheKey) === inflight) {
      okxInflight.delete(cacheKey);
    }
  }
}

function mapBinanceItem(
  item: any,
  requestedPeriod: SearchPeriod,
  detail?: BinanceDetailCacheEntry
): StandardizedLeadTrader | null {
  if (!item || typeof item !== 'object') return null;
  const traderId = String(item.leadPortfolioId || item.portfolioId || item.id || '').trim();
  if (!traderId) return null;

  const nickname = String(item.nickname || `BN_${traderId.slice(-6)}`).trim();
  const avatar = String(item.avatarUrl || item.avatar || '').trim();

  // 币安 query-list 返回所请求 timeRange 对应的 roi，禁止拿同一数值填充未返回周期
  const periodRoi = round2(parseNumeric(item.roi, 0));
  const explicitRoi7d = parseNullableNumeric(item.roi7d);
  const explicitRoi30d = parseNullableNumeric(item.roi30d);

  const roi7d =
    explicitRoi7d !== null
      ? round2(explicitRoi7d)
      : requestedPeriod === '7D'
        ? periodRoi
        : undefined;
  const roi30d =
    explicitRoi30d !== null
      ? round2(explicitRoi30d)
      : requestedPeriod === '30D'
        ? periodRoi
        : undefined;

  const winRate = normalizeBoundedPercent(item.winRate ?? item.winRatio ?? 0);
  const maxDrawdown = normalizeBoundedPercent(item.mdd ?? item.maxDrawdown ?? 0);
  const aum = round2(parseNumeric(item.aum, 0));

  let leadDays = Math.floor(parseNumeric(item.leadDays, -1));
  if (leadDays < 0) {
    const startTs = parseNumeric(item.startTime ?? item.createTime, 0);
    leadDays =
      startTs > 0 ? Math.max(0, Math.floor((Date.now() - startTs) / (24 * 60 * 60 * 1000))) : 0;
  }

  const copyTraderCount = Math.max(
    0,
    Math.floor(parseNumeric(item.currentCopyCount ?? item.copyCount, 0))
  );
  const maxCopyTraderCount = Math.max(0, Math.floor(parseNumeric(item.maxCopyCount, 0)));
  const isFull =
    item.isFull === true ||
    item.full === true ||
    (maxCopyTraderCount > 0 && copyTraderCount >= maxCopyTraderCount);

  // 币安 query-list 不直接返回 positionShow（需由 lead-portfolio/detail 补充；PRIVATE 私域带单在公域持仓接口恒返回空数组，不可免 API 直连）
  const explicitShow =
    item.positionShow ??
    item.showPos ??
    item.posShow ??
    item.showPosition ??
    item.showPositions ??
    item.isPositionPublic;

  const portfolioType = String(
    item.portfolioType || detail?.portfolioType || ''
  ).toUpperCase();

  let isPositionPublic: boolean;
  if (portfolioType === 'PRIVATE') {
    isPositionPublic = false;
  } else if (explicitShow !== undefined && explicitShow !== null) {
    isPositionPublic =
      explicitShow === true ||
      explicitShow === 1 ||
      explicitShow === 'true' ||
      explicitShow === '1';
  } else if (detail && typeof detail.positionShow === 'boolean') {
    isPositionPublic = detail.positionShow;
  } else {
    isPositionPublic = portfolioType === 'PUBLIC';
  }

  const rawCopierPnl =
    parseNullableNumeric(item.copierPnl ?? item.copyTraderPnl) ?? detail?.copierPnl ?? null;
  const copyTraderPnl = rawCopierPnl !== null ? round2(rawCopierPnl) : null;

  const rawNativeSharpe =
    parseNullableNumeric(item.sharpRatio ?? item.sharpeRatio) ?? detail?.sharpRatio ?? null;
  const sharpeRatio =
    rawNativeSharpe !== null
      ? round2(rawNativeSharpe)
      : estimateSharpeFromRoiAndMdd(periodRoi, maxDrawdown, requestedPeriod);

  const calmarRatio = computeCalmarRatio(periodRoi, maxDrawdown);
  const rawEquity =
    parseNullableNumeric(item.marginBalance ?? item.leadTraderEquity) ??
    detail?.leadTraderEquity ??
    null;
  const leadTraderEquity = rawEquity !== null && rawEquity > 0 ? round2(rawEquity) : null;

  const scoutScore = computeScoutScore({
    periodRoi,
    roi7d,
    roi30d,
    winRate,
    maxDrawdown,
    aum,
    leadDays,
    isPositionPublic,
    copyTraderPnl,
    sharpeRatio,
  });

  const { aiTags, aiSummary } = evaluateTraderAiProfile({
    period: requestedPeriod,
    periodRoi,
    winRate,
    maxDrawdown,
    aum,
    leadDays,
    copyTraderPnl,
    sharpeRatio,
    calmarRatio,
  });

  const isPrivatePortfolio = portfolioType === 'PRIVATE';
  const privateDetectReason = isPrivatePortfolio
    ? '币安项目类型为私域带单 (PRIVATE)，仅限受邀跟单查看'
    : undefined;

  const rawBnMaxLever =
    parseNullableNumeric(item.maxLeverage ?? item.leverage) ?? detail?.maxLeverage ?? null;
  const maxLeverage =
    rawBnMaxLever !== null && rawBnMaxLever > 0 ? round2(rawBnMaxLever) : null;
  const rawBnTradeCount =
    parseNullableNumeric(
      item.totalTradeCount ?? item.tradeCount ?? item.orderCount ?? item.closeOrderCount
    ) ??
    detail?.tradeCount ??
    null;
  const tradeCount =
    rawBnTradeCount !== null && rawBnTradeCount > 0 ? Math.floor(rawBnTradeCount) : null;
  const rawBnProfitShare =
    parseNullableNumeric(item.profitSharingRate ?? item.profitShareRatio) ??
    detail?.profitSharePct ??
    null;
  const profitSharePct =
    rawBnProfitShare !== null && rawBnProfitShare >= 0
      ? round2(rawBnProfitShare <= 1 ? rawBnProfitShare * 100 : rawBnProfitShare)
      : null;
  const rawBnMinCopy =
    parseNullableNumeric(item.minCopyAmount ?? item.fixedAmountMin ?? item.minCopyAmt) ??
    detail?.minCopyAmountUsd ??
    null;
  const minCopyAmountUsd =
    rawBnMinCopy !== null && rawBnMinCopy > 0 ? round2(rawBnMinCopy) : null;

  return {
    exchange: 'BINANCE',
    traderId,
    nickname,
    avatar,
    period: requestedPeriod,
    periodRoi,
    ...(roi7d !== undefined ? { roi7d } : {}),
    ...(roi30d !== undefined ? { roi30d } : {}),
    winRate,
    maxDrawdown,
    aum,
    leadDays,
    isFull,
    isPositionPublic,
    scoutScore,
    copyTraderCount,
    maxCopyTraderCount,
    copyTraderPnl,
    sharpeRatio,
    calmarRatio,
    leadTraderEquity,
    aiTags,
    aiSummary,
    ...(isPrivatePortfolio ? { isPrivate: true, privateDetectReason } : {}),
    ...(maxLeverage !== null ? { maxLeverage } : {}),
    ...(tradeCount !== null ? { tradeCount } : {}),
    ...(profitSharePct !== null ? { profitSharePct } : {}),
    ...(minCopyAmountUsd !== null ? { minCopyAmountUsd } : {}),
  };
}

const BINANCE_PUBLIC_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  Origin: 'https://www.binance.com',
  Referer: 'https://www.binance.com/zh-CN/copy-trading',
  clienttype: 'web',
  'Sec-Fetch-Site': 'same-origin',
  'Sec-Fetch-Mode': 'cors',
  'Sec-Fetch-Dest': 'empty',
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
};

async function enrichBinanceDetails(
  rawList: any[],
  forceRefresh = false,
  isPrioritySearch = false
): Promise<Map<string, BinanceDetailCacheEntry>> {
  pruneMapByExpiry(binanceDetailCache, 320);
  const detailMap = new Map<string, BinanceDetailCacheEntry>();
  const pendingIds: string[] = [];

  for (const item of rawList) {
    const id = String(item?.leadPortfolioId || item?.portfolioId || item?.id || '').trim();
    if (!id) continue;

    const cached = binanceDetailCache.get(id);
    const cacheStillFresh =
      cached && cached.expiresAt > Date.now() && (!forceRefresh || (cached.fetchedAt && Date.now() - cached.fetchedAt < 60_000));
    if (cacheStillFresh) {
      detailMap.set(id, cached);
    } else if (!pendingIds.includes(id)) {
      pendingIds.push(id);
    }
  }

  // 严格串行通过全局 3.0s 节流器补全详情；后台默认榜单补全遇到用户主动搜索立即让路，避免排队阻塞搜索与撞击限流
  const maxEnrich = isPrioritySearch
    ? MAX_BINANCE_KEYWORD_DETAIL_ENRICH
    : MAX_BINANCE_DETAIL_ENRICH_PER_CALL;
  const toFetch = pendingIds.slice(0, maxEnrich);
  for (const id of toFetch) {
    if (getBinanceRateLimitState().active || getBinancePositionRateLimitState().active) {
      break;
    }
    if (!isPrioritySearch && activePriorityBinanceSearchCount > 0) {
      break;
    }
    try {
      await acquireBinanceThrottleSlot();
      const detailUrl = `https://www.binance.com/bapi/futures/v1/friendly/future/copy-trade/lead-portfolio/detail?portfolioId=${encodeURIComponent(id)}`;
      const res = await fetchJsonWithTimeout(
        detailUrl,
        { method: 'GET', headers: BINANCE_PUBLIC_HEADERS },
        4500
      );
      if (isBinanceRateLimitPayload(res.status, res.data, res.rawText)) {
        triggerBinanceRateLimitCooldown();
        break;
      }
      if (res.ok && res.data?.code === '000000' && res.data?.data) {
        resetBinanceRateLimitCooldown();
        const d = res.data.data;
        const entry: BinanceDetailCacheEntry = {
          nickname:
            typeof d.nickname === 'string' && d.nickname.trim() ? d.nickname.trim() : undefined,
          avatarUrl:
            typeof d.avatarUrl === 'string' && d.avatarUrl.trim() ? d.avatarUrl.trim() : undefined,
          aumAmount: parseNullableNumeric(d.aumAmount ?? d.aum),
          startTime: parseNullableNumeric(d.startTime ?? d.createTime),
          currentCopyCount: Math.max(0, Math.floor(parseNumeric(d.currentCopyCount ?? d.copyCount, 0))),
          maxCopyCount: Math.max(0, Math.floor(parseNumeric(d.maxCopyCount, 0))),
          positionShow:
            d.positionShow !== undefined && d.positionShow !== null
              ? d.positionShow === true ||
                d.positionShow === 1 ||
                d.positionShow === 'true' ||
                d.positionShow === '1'
              : undefined,
          portfolioType:
            typeof d.portfolioType === 'string' && d.portfolioType.trim()
              ? d.portfolioType.trim().toUpperCase()
              : undefined,
          publicLeadPortfolioId:
            typeof d.publicLeadPortfolioId === 'string' && d.publicLeadPortfolioId.trim()
              ? d.publicLeadPortfolioId.trim()
              : null,
          leadTraderEquity: parseNullableNumeric(d.marginBalance),
          copierPnl: parseNullableNumeric(d.copierPnl),
          sharpRatio: parseNullableNumeric(d.sharpRatio ?? d.sharpeRatio),
          maxLeverage: (() => {
            const lv = parseNullableNumeric(d.maxLeverage ?? d.leverage);
            return lv !== null && lv > 0 ? round2(lv) : null;
          })(),
          tradeCount: (() => {
            const tc = parseNullableNumeric(
              d.totalTradeCount ?? d.tradeCount ?? d.orderCount ?? d.closeOrderCount
            );
            return tc !== null && tc > 0 ? Math.floor(tc) : null;
          })(),
          profitSharePct: (() => {
            const ps = parseNullableNumeric(d.profitSharingRate ?? d.profitShareRatio);
            return ps !== null && ps >= 0 ? round2(ps <= 1 ? ps * 100 : ps) : null;
          })(),
          minCopyAmountUsd: (() => {
            const mc = parseNullableNumeric(d.minCopyAmount ?? d.fixedAmountMin ?? d.minCopyAmt);
            return mc !== null && mc > 0 ? round2(mc) : null;
          })(),
          fetchedAt: Date.now(),
          expiresAt: Date.now() + DETAIL_CACHE_TTL_MS,
        };
        detailMap.set(id, entry);
        binanceDetailCache.set(id, entry);
      }
    } catch (err: any) {
      if (err instanceof BinanceRateLimitError) {
        break;
      }
      // 单个详情查询超时不阻断主列表，交给 portfolioType 兜底判断
    }
  }

  return detailMap;
}

async function fetchBinanceWithRetry(
  bodyPayload: Record<string, any>,
  requestedPeriod: SearchPeriod,
  forceRefresh = false,
  isPrioritySearch = false
): Promise<StandardizedLeadTrader[]> {
  const endpoint =
    'https://www.binance.com/bapi/futures/v1/friendly/future/copy-trade/home-page/query-list';

  const cd = getBinanceRateLimitState();
  if (cd.active) {
    throw new BinanceRateLimitError(BINANCE_RATE_LIMIT_FRIENDLY_MSG, cd.remainingMs);
  }

  const maxAttempts = 2;
  let lastError: Error = new Error('币安带单广场请求失败');

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      await acquireBinanceThrottleSlot();

      const res = await fetchJsonWithTimeout(endpoint, {
        method: 'POST',
        headers: BINANCE_PUBLIC_HEADERS,
        body: JSON.stringify(bodyPayload),
      });

      if (isBinanceRateLimitPayload(res.status, res.data, res.rawText)) {
        triggerBinanceRateLimitCooldown();
        throw new BinanceRateLimitError(BINANCE_RATE_LIMIT_FRIENDLY_MSG, getBinanceRateLimitState().remainingMs);
      }

      if (res.status === 403 || res.status === 451 || res.status >= 500) {
        const upstreamHint = sanitizeBinanceRawMessage(res.data?.message || res.data?.msg);
        lastError = new Error(
          `币安跟单广场接口限流或风控拦截 (HTTP ${res.status}${upstreamHint ? `: ${upstreamHint}` : ''})`
        );
        if (attempt < maxAttempts - 1) {
          const backoffMs = 1500 * Math.pow(2, attempt) + Math.floor(Math.random() * 350);
          await sleep(backoffMs);
          continue;
        }
        throw lastError;
      }

      if (!res.data) {
        lastError = new Error(
          `币安带单广场返回非 JSON 响应 (HTTP ${res.status})，可能触发网络/WAF 风控拦截`
        );
        if (attempt < maxAttempts - 1) {
          const backoffMs = 1500 * Math.pow(2, attempt) + Math.floor(Math.random() * 250);
          await sleep(backoffMs);
          continue;
        }
        throw lastError;
      }

      if (!res.ok || (res.data.code !== '000000' && res.data.success !== true)) {
        const msg = sanitizeBinanceRawMessage(res.data?.message || res.data?.msg) || '接口返回异常';
        const codePart = res.data?.code ? `[code=${res.data.code}] ` : '';
        lastError = new Error(`币安带单广场报错 ${codePart}${msg} (HTTP ${res.status})`);
        if (attempt < maxAttempts - 1) {
          const backoffMs = 1500 * Math.pow(2, attempt) + Math.floor(Math.random() * 250);
          await sleep(backoffMs);
          continue;
        }
        throw lastError;
      }

      resetBinanceRateLimitCooldown();

      const rawList: any[] = Array.isArray(res.data?.data?.list)
        ? res.data.data.list
        : Array.isArray(res.data?.data)
          ? res.data.data
          : [];

      if (rawList.length === 0) {
        return [];
      }

      const detailMap = await enrichBinanceDetails(rawList, forceRefresh, isPrioritySearch);

      return rawList
        .map((item) => {
          const id = String(item?.leadPortfolioId || item?.portfolioId || item?.id || '').trim();
          return mapBinanceItem(item, requestedPeriod, id ? detailMap.get(id) : undefined);
        })
        .filter((t): t is StandardizedLeadTrader => t !== null);
    } catch (err: any) {
      if (err instanceof BinanceRateLimitError) {
        throw err;
      }
      lastError = err instanceof Error ? err : new Error(String(err));
      if (attempt < maxAttempts - 1) {
        const backoffMs = 1500 * Math.pow(2, attempt) + Math.floor(Math.random() * 300);
        await sleep(backoffMs);
      }
    }
  }

  throw lastError;
}

async function fetchBinanceLeadTraders(params: LeadTraderSearchParams): Promise<{
  traders: StandardizedLeadTrader[];
  fromCache: boolean;
  rateLimited?: boolean;
  cooldownRemainingMs?: number;
}> {
  pruneCache(binanceCache);
  const period: SearchPeriod = params.period || '30D';
  const rawKeyword = String(params.keyword || '').trim();
  const parsedQuery = parseLeadTraderSearchInput(rawKeyword);
  const searchTerm = parsedQuery.searchTerm;
  const sortMap: Record<string, string> = {
    periodRoi: 'ROI',
    roi7d: 'ROI',
    roi30d: 'ROI',
    winRate: 'WIN_RATE',
    aum: 'AUM',
    scoutScore: 'ROI',
    maxDrawdown: 'MDD',
    leadDays: 'ROI',
    sharpeRatio: 'SHARP_RATIO',
    calmarRatio: 'ROI',
    copyTraderPnl: 'COPIER_PNL',
  };
  const dataType = sortMap[params.sortBy || 'scoutScore'] || 'ROI';

  // 若为链接或纯 ID 检索，非强制刷新时优先命中已有榜单缓存；未命中或强制刷新时交由单人详情接口直查，避免浪费节流配额
  if (parsedQuery.isDirectId) {
    if (!params.forceRefresh) {
      const targetLower = searchTerm.toLowerCase();
      for (const entry of binanceCache.values()) {
        if (entry.expiresAt > Date.now()) {
          const hit = entry.data.find((t) => t.traderId.toLowerCase() === targetLower);
          if (hit) {
            return { traders: [hit], fromCache: true };
          }
        }
      }
    }
    return { traders: [], fromCache: false };
  }

  // 远程关键词搜索模式：放宽 timeRange (至少 90D) 与 hideFull=false、pageSize=30、portfolioType=ALL
  const isKeywordSearch = parsedQuery.queryType === 'KEYWORD' && Boolean(searchTerm);
  const effectiveTimeRange: SearchPeriod = isKeywordSearch
    ? period === '180D'
      ? '180D'
      : '90D'
    : period;
  const hideFull = isKeywordSearch ? false : Boolean(params.onlyNotFull);
  const cacheKey = `BINANCE:${effectiveTimeRange}:${dataType}:${hideFull ? '1' : '0'}:${searchTerm.toLowerCase()}`;

  const cached = binanceCache.get(cacheKey);
  if (!params.forceRefresh && cached && cached.data.length > 0 && cached.expiresAt > Date.now()) {
    return { traders: cached.data, fromCache: true };
  }

  const staleFallback = lastBinanceSuccessCache.get(cacheKey) || cached;
  const cdNow = getBinanceRateLimitState();
  if (cdNow.active) {
    if (staleFallback?.data && staleFallback.data.length > 0) {
      return {
        traders: staleFallback.data,
        fromCache: true,
        rateLimited: true,
        cooldownRemainingMs: cdNow.remainingMs,
      };
    }
    throw new BinanceRateLimitError(BINANCE_RATE_LIMIT_FRIENDLY_MSG, cdNow.remainingMs);
  }

  let inflight = params.forceRefresh ? undefined : binanceInflight.get(cacheKey);
  if (!inflight) {
    const runBinanceQuery = async (): Promise<StandardizedLeadTrader[]> => {
      if (isKeywordSearch) {
        activePriorityBinanceSearchCount += 1;
      }
      try {
        const basePayload: Record<string, any> = {
          pageNumber: 1,
          pageSize: 30,
          timeRange: effectiveTimeRange,
          dataType,
          favoriteOnly: false,
          hideFull,
          portfolioType: 'ALL',
          ...(isKeywordSearch ? { nickname: searchTerm } : {}),
        };
        const page1Traders = await fetchBinanceWithRetry(
          basePayload,
          isKeywordSearch ? effectiveTimeRange : period,
          Boolean(params.forceRefresh),
          isKeywordSearch
        );
        if (!isKeywordSearch || page1Traders.length < 30) {
          return page1Traders;
        }
        const searchLower = searchTerm.toLowerCase();
        const hasExactHit = page1Traders.some(
          (t) =>
            t.nickname.toLowerCase() === searchLower ||
            t.traderId.toLowerCase() === searchLower
        );
        if (hasExactHit || getBinanceRateLimitState().active) {
          return page1Traders;
        }
        // 关键词模糊匹配超过 30 条时补充拉取第 2 页并去重，降低第 31 名以后带单员漏检概率
        try {
          const page2Traders = await fetchBinanceWithRetry(
            { ...basePayload, pageNumber: 2 },
            effectiveTimeRange,
            Boolean(params.forceRefresh),
            isKeywordSearch
          );
          const dedup = new Map<string, StandardizedLeadTrader>();
          for (const t of [...page1Traders, ...page2Traders]) {
            if (!dedup.has(t.traderId)) dedup.set(t.traderId, t);
          }
          return Array.from(dedup.values());
        } catch {
          return page1Traders;
        }
      } finally {
        if (isKeywordSearch) {
          activePriorityBinanceSearchCount = Math.max(0, activePriorityBinanceSearchCount - 1);
        }
      }
    };
    inflight = runBinanceQuery();
    binanceInflight.set(cacheKey, inflight);
  }

  try {
    const traders = await inflight;
    // 禁止缓存结果为空（length === 0）的响应，仅有效数据时写入 5 分钟强缓存与降级兜底缓存
    if (traders.length > 0) {
      const now = Date.now();
      const entry: CacheEntry = {
        data: traders,
        fetchedAt: now,
        expiresAt: now + CACHE_TTL_MS,
      };
      binanceCache.set(cacheKey, entry);
      lastBinanceSuccessCache.set(cacheKey, entry);
    }
    return { traders, fromCache: false };
  } catch (err) {
    const cdAfterErr = getBinanceRateLimitState();
    const isRl = err instanceof BinanceRateLimitError || cdAfterErr.active;
    if (staleFallback?.data && staleFallback.data.length > 0 && (isRl || !params.forceRefresh)) {
      return {
        traders: staleFallback.data,
        fromCache: true,
        ...(isRl
          ? {
              rateLimited: true,
              cooldownRemainingMs:
                err instanceof BinanceRateLimitError ? err.remainingMs : cdAfterErr.remainingMs,
            }
          : {}),
      };
    }
    throw err;
  } finally {
    if (binanceInflight.get(cacheKey) === inflight) {
      binanceInflight.delete(cacheKey);
    }
  }
}

export interface ParsedLeadTraderQuery {
  raw: string;
  queryType: 'NONE' | 'URL' | 'ID' | 'KEYWORD';
  searchTerm: string;
  resolvedExchange?: LeadTraderExchange;
  isNumericId: boolean;
  isHexId: boolean;
  isDirectId: boolean;
  isAlphanumericCodeCandidate?: boolean;
  looksLikeAccountUid?: boolean;
}

export function parseLeadTraderSearchInput(rawInput: string): ParsedLeadTraderQuery {
  // 清洗零宽字符/BOM 与常见复制前缀（如 "带单ID: 4123..."、"uniqueCode: ..."）
  const cleanedRaw = String(rawInput || '')
    .replace(/[\u200B-\u200D\uFEFF\u2060]/g, '')
    .trim();
  const raw = cleanedRaw
    .replace(
      /^(?:带单(?:员)?(?:ID|编号|号)|项目(?:ID|编号)|UID|ID|portfolioId|leadPortfolioId|uniqueCode|uniqueName)\s*[:：=]\s*/i,
      ''
    )
    .trim();

  if (!raw) {
    return {
      raw: '',
      queryType: 'NONE',
      searchTerm: '',
      isNumericId: false,
      isHexId: false,
      isDirectId: false,
    };
  }

  // 1. 尝试识别币安 / 欧易带单员分享链接（含私域/邀请链接）
  const looksLikeUrl =
    /^https?:\/\//i.test(raw) ||
    /(?:binance\.com|okx\.com|lead-details|copy-trading\/account|copy-trading\/private|portfolioId=|leadPortfolioId=|uniqueCode=)/i.test(
      raw
    );

  if (looksLikeUrl) {
    let parsedUrl: URL | null = null;
    try {
      parsedUrl = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    } catch {
      parsedUrl = null;
    }

    const host = parsedUrl?.hostname.toLowerCase() || '';
    const fullStr = raw;

    // 币安 URL 提取 portfolioId
    const bnParamId =
      parsedUrl?.searchParams.get('portfolioId') ||
      parsedUrl?.searchParams.get('leadPortfolioId') ||
      '';
    const bnPathMatch =
      fullStr.match(/\/lead-details\/(\d{6,24})/i) ||
      fullStr.match(/\/copy-trading\/private\/(\d{6,24})/i) ||
      fullStr.match(/[?&](?:leadPortfolioId|portfolioId)=(\d{6,24})/i) ||
      (host.includes('binance') ? fullStr.match(/\b(\d{12,24})\b/) : null);
    const bnId = /^\d{6,24}$/.test(bnParamId)
      ? bnParamId
      : bnPathMatch?.[1] || '';

    if (bnId && (host.includes('binance') || /lead-details|portfolioId|copy-trading\/private/i.test(fullStr))) {
      return {
        raw,
        queryType: 'URL',
        searchTerm: bnId,
        resolvedExchange: 'BINANCE',
        isNumericId: true,
        isHexId: false,
        isDirectId: true,
      };
    }

    // 欧易 URL 提取 uniqueCode
    const okxParamCode = parsedUrl?.searchParams.get('uniqueCode') || '';
    const okxPathMatch =
      fullStr.match(/\/copy-trading\/(?:account|private|trader)\/([0-9a-zA-Z_-]{6,64})/i) ||
      fullStr.match(/[?&]uniqueCode=([0-9a-zA-Z_-]{6,64})/i) ||
      (host.includes('okx')
        ? fullStr.match(/\b([0-9a-fA-F]{12,24})\b/) || fullStr.match(/\b(\d{12,24})\b/)
        : null);
    const okxCode = /^[0-9a-zA-Z_-]{6,64}$/.test(okxParamCode)
      ? okxParamCode
      : okxPathMatch?.[1] || '';

    if (okxCode && (host.includes('okx') || /\/account\/|\/private\/|\/trader\/|uniqueCode/i.test(fullStr))) {
      const isNum = /^\d+$/.test(okxCode);
      const isHex = !isNum && /^[0-9a-fA-F]{8,32}$/.test(okxCode);
      return {
        raw,
        queryType: 'URL',
        searchTerm: okxCode,
        resolvedExchange: 'OKX',
        isNumericId: isNum,
        isHexId: isHex,
        isDirectId: true,
      };
    }
  }

  // 2. 纯 ID 识别（兼顾从带单分享文案中提取嵌入的长数字 ID 或 16 位 Hex uniqueCode，如 "带单号：5150593587398540544，"）
  const embeddedLongNumericId =
    !/^\d+$/.test(raw) && raw.match(/(?:^|[^\dA-Za-z])(\d{15,24})(?:$|[^\dA-Za-z])/)?.[1];
  if (embeddedLongNumericId) {
    const hintsBinance = /binance|币安|portfolioId|leadPortfolioId/i.test(raw);
    const hintsOkx = /okx|欧易|uniqueCode/i.test(raw);
    return {
      raw,
      queryType: 'ID',
      searchTerm: embeddedLongNumericId,
      ...(hintsBinance && !hintsOkx
        ? { resolvedExchange: 'BINANCE' as const }
        : hintsOkx && !hintsBinance
          ? { resolvedExchange: 'OKX' as const }
          : {}),
      isNumericId: true,
      isHexId: false,
      isDirectId: true,
    };
  }

  const embeddedHexId =
    !/^[0-9a-fA-F]{12,24}$/.test(raw) &&
    raw.match(/(?:^|[^0-9a-fA-F])([0-9a-fA-F]{16})(?:$|[^0-9a-fA-F])/)?.[1];
  if (embeddedHexId && /[a-fA-F]/.test(embeddedHexId) && /\d/.test(embeddedHexId)) {
    return {
      raw,
      queryType: 'ID',
      searchTerm: embeddedHexId,
      resolvedExchange: 'OKX',
      isNumericId: false,
      isHexId: true,
      isDirectId: true,
    };
  }

  const isNumericId = /^\d{6,24}$/.test(raw);
  const isHexId = !isNumericId && /^[0-9a-fA-F]{12,24}$/.test(raw);
  if (isNumericId || isHexId) {
    return {
      raw,
      queryType: 'ID',
      searchTerm: raw,
      resolvedExchange: isHexId ? 'OKX' : undefined,
      isNumericId,
      isHexId,
      isDirectId: true,
      looksLikeAccountUid: isNumericId && /^\d{7,11}$/.test(raw),
    };
  }

  // 3. 普通中英文昵称关键词（同步标记非纯 Hex 的欧易 uniqueCode 候选以便关键词未命中时兜底直查）
  const normalizedTerm = raw.startsWith('@') && raw.length > 1 ? raw.slice(1).trim() : raw;
  const isAlphanumericCodeCandidate =
    /^[A-Za-z0-9_-]{8,32}$/.test(normalizedTerm) &&
    /[A-Za-z]/.test(normalizedTerm) &&
    /\d/.test(normalizedTerm);

  return {
    raw,
    queryType: 'KEYWORD',
    searchTerm: normalizedTerm || raw,
    isNumericId: false,
    isHexId: false,
    isDirectId: false,
    ...(isAlphanumericCodeCandidate ? { isAlphanumericCodeCandidate: true } : {}),
  };
}

async function fetchBinanceTraderById(
  portfolioId: string,
  period: SearchPeriod,
  forceRefresh = false
): Promise<StandardizedLeadTrader | null> {
  pruneMapByExpiry(directTraderIdCache, 160);
  const cleanId = String(portfolioId || '').trim();
  if (!cleanId) return null;

  const cacheKey = `BINANCE:${cleanId}:${period}`;
  const cachedDirect = directTraderIdCache.get(cacheKey);
  if (!forceRefresh && cachedDirect && cachedDirect.expiresAt > Date.now()) {
    return cachedDirect.trader;
  }

  if (!forceRefresh) {
    const existingInflight = directTraderInflight.get(cacheKey);
    if (existingInflight) {
      return existingInflight;
    }
  }

  const runDirectFetch = async (): Promise<StandardizedLeadTrader | null> => {
    activePriorityBinanceSearchCount += 1;
    try {
      const detail = await fetchBinanceLeadPortfolioDetailDirect(cleanId, {
        timeoutMs: 7000,
        forceRefresh,
      });
      if (!detail.success) {
        if (detail.rateLimited) {
          throw new BinanceRateLimitError(
            detail.error || BINANCE_RATE_LIMIT_FRIENDLY_MSG,
            detail.cooldownRemainingMs || 30_000
          );
        }
        if (detail.status === 404) {
          directTraderIdCache.set(cacheKey, { trader: null, expiresAt: Date.now() + 8_000 });
        }
        return null;
      }

  let perfData: any = null;
  if (!getBinanceRateLimitState().active) {
    try {
      await acquireBinanceThrottleSlot();
      const perfUrl = `https://www.binance.com/bapi/futures/v1/public/future/copy-trade/lead-portfolio/performance?portfolioId=${encodeURIComponent(
        cleanId
      )}&timeRange=${encodeURIComponent(period)}`;
      const perfRes = await fetchJsonWithTimeout(
        perfUrl,
        {
          method: 'GET',
          headers: {
            ...BINANCE_PUBLIC_HEADERS,
            Referer: `https://www.binance.com/zh-CN/copy-trading/lead-details/${encodeURIComponent(
              cleanId
            )}`,
          },
        },
        6000
      );
      if (isBinanceRateLimitPayload(perfRes.status, perfRes.data, perfRes.rawText)) {
        triggerBinanceRateLimitCooldown();
      } else if (
        perfRes.ok &&
        perfRes.data &&
        (perfRes.data.code === '000000' || perfRes.data.success === true) &&
        perfRes.data.data
      ) {
        resetBinanceRateLimitCooldown();
        perfData = perfRes.data.data;
      }
    } catch {
      // performance 拉取失败不阻断单人详情卡片展示
    }
  }

  const detailEntry: BinanceDetailCacheEntry = binanceDetailCache.get(cleanId) || {
    nickname: detail.nickname,
    avatarUrl: detail.avatarUrl,
    aumAmount: detail.aumAmount ?? null,
    startTime: detail.startTime ?? null,
    currentCopyCount: detail.currentCopyCount ?? 0,
    maxCopyCount: detail.maxCopyCount ?? 0,
    positionShow: detail.positionShow,
    portfolioType: detail.portfolioType,
    publicLeadPortfolioId: detail.publicLeadPortfolioId ?? null,
    leadTraderEquity: detail.leadTraderEquity ?? null,
    copierPnl: detail.copierPnl ?? null,
    sharpRatio: detail.sharpRatio ?? null,
    fetchedAt: Date.now(),
    expiresAt: Date.now() + DETAIL_CACHE_TTL_MS,
  };

  const rawItem = {
    leadPortfolioId: cleanId,
    nickname: detail.nickname || `BN_${cleanId.slice(-6)}`,
    avatarUrl: detail.avatarUrl || '',
    roi: perfData?.roi ?? 0,
    winRate: perfData?.winRate ?? 0,
    mdd: perfData?.mdd ?? 0,
    aum: detail.aumAmount ?? 0,
    startTime: detail.startTime ?? undefined,
    currentCopyCount: detail.currentCopyCount ?? 0,
    maxCopyCount: detail.maxCopyCount ?? 0,
    positionShow: detail.positionShow,
    portfolioType: detail.portfolioType,
    copierPnl: perfData?.copierPnl ?? detail.copierPnl,
    sharpRatio: perfData?.sharpRatio ?? detail.sharpRatio,
    marginBalance: detail.leadTraderEquity,
  };

    const mapped = mapBinanceItem(rawItem, period, detailEntry);
    if (mapped) {
      directTraderIdCache.set(cacheKey, {
        trader: mapped,
        expiresAt: Date.now() + CACHE_TTL_MS,
      });
    }
    return mapped;
    } finally {
      activePriorityBinanceSearchCount = Math.max(0, activePriorityBinanceSearchCount - 1);
    }
  };

  const inflightPromise = runDirectFetch();
  if (!forceRefresh) {
    directTraderInflight.set(cacheKey, inflightPromise);
  }
  try {
    return await inflightPromise;
  } finally {
    if (directTraderInflight.get(cacheKey) === inflightPromise) {
      directTraderInflight.delete(cacheKey);
    }
  }
}

async function fetchOkxTraderById(
  uniqueCode: string,
  period: SearchPeriod,
  forceRefresh = false
): Promise<StandardizedLeadTrader | null> {
  pruneMapByExpiry(directTraderIdCache, 160);
  const cleanCode = String(uniqueCode || '').trim();
  if (!cleanCode) return null;

  const cacheKey = `OKX:${cleanCode}:${period}`;
  const cachedDirect = directTraderIdCache.get(cacheKey);
  if (!forceRefresh && cachedDirect && cachedDirect.expiresAt > Date.now()) {
    return cachedDirect.trader;
  }

  if (!forceRefresh) {
    const existingInflight = directTraderInflight.get(cacheKey);
    if (existingInflight) {
      return existingInflight;
    }
  }

  const runOkxDirect = async (): Promise<StandardizedLeadTrader | null> => {
  const lastDaysMap: Record<SearchPeriod, string> = {
    '7D': '1',
    '30D': '2',
    '90D': '3',
    '180D': '4',
  };
  const lastDays = lastDaysMap[period] || '2';

  const statsUrl = `https://www.okx.com/api/v5/copytrading/public-stats?instType=SWAP&uniqueCode=${encodeURIComponent(
    cleanCode
  )}&lastDays=${lastDays}`;
  const pnlUrl = `https://www.okx.com/api/v5/copytrading/public-pnl?instType=SWAP&uniqueCode=${encodeURIComponent(
    cleanCode
  )}&lastDays=${lastDays}`;
  const posUrl = `https://www.okx.com/api/v5/copytrading/public-current-subpositions?instType=SWAP&uniqueCode=${encodeURIComponent(
    cleanCode
  )}`;

  const [statsRes, pnlRes, posRes] = await Promise.all([
    fetchJsonWithTimeout(statsUrl, { method: 'GET', headers: OKX_PUBLIC_HEADERS }, 6000).catch(
      () => null
    ),
    fetchJsonWithTimeout(pnlUrl, { method: 'GET', headers: OKX_PUBLIC_HEADERS }, 6000).catch(
      () => null
    ),
    fetchJsonWithTimeout(posUrl, { method: 'GET', headers: OKX_PUBLIC_HEADERS }, 5000).catch(
      () => null
    ),
  ]);

  if (
    statsRes?.status === 429 ||
    String(statsRes?.data?.code) === '50011' ||
    pnlRes?.status === 429 ||
    String(pnlRes?.data?.code) === '50011'
  ) {
    throw new Error('OKX 公开接口触发限流 (50011)，请稍后再试');
  }

  const statsApiOk =
    Boolean(statsRes?.ok) && (statsRes?.data?.code === '0' || statsRes?.data?.code === 0);
  const pnlApiOk =
    Boolean(pnlRes?.ok) && (pnlRes?.data?.code === '0' || pnlRes?.data?.code === 0);
  const posApiOk =
    Boolean(posRes?.ok) && (posRes?.data?.code === '0' || posRes?.data?.code === 0);

  const statsOk =
    statsApiOk && Array.isArray(statsRes?.data?.data) && statsRes.data.data.length > 0;
  const pnlOk =
    pnlApiOk && Array.isArray(pnlRes?.data?.data) && pnlRes.data.data.length > 0;

  // 允许刚开通尚未产生曲线点或平仓记录的合法 uniqueCode（接口返回 code='0' 即视为有效带单号）
  if (!statsOk && !pnlOk && !(posApiOk && (statsApiOk || pnlApiOk))) {
    if (
      String(statsRes?.data?.code || '') === '51000' ||
      String(pnlRes?.data?.code || '') === '51000'
    ) {
      directTraderIdCache.set(cacheKey, { trader: null, expiresAt: Date.now() + 10_000 });
    }
    return null;
  }

  const statObj = statsOk ? statsRes!.data.data[0] : null;
  const pnlCurve: any[] = pnlOk ? pnlRes!.data.data : [];

  const posCode = String(posRes?.data?.code || '');
  const posMsg = String(posRes?.data?.msg || posRes?.data?.message || '');
  const posHttpStatus = Number(posRes?.status || 0);
  const copyModeLower = String(statObj?.copyMode || statObj?.leadMode || '').toLowerCase();
  const isPrivateOkx = Boolean(
    statObj?.isPrivate === true ||
      statObj?.inviteOnly === true ||
      copyModeLower === 'private' ||
      posCode === '51008' ||
      /private|invite/i.test(posMsg)
  );
  const isPosHidden =
    isPrivateOkx ||
    posCode === '51008' ||
    posHttpStatus === 401 ||
    posHttpStatus === 403 ||
    /private|hidden|not public|permission|forbidden|unauthorized|未公开|隐藏|权限/i.test(posMsg);
  const isPositionPublic = !isPosHidden;
  const privateDetectReason = isPrivateOkx
    ? copyModeLower === 'private' || statObj?.isPrivate === true || statObj?.inviteOnly === true
      ? '欧易带单项目类型为私域带单 (private)，需邀请码并在欧易 App/Web 用小号受邀加入'
      : `欧易公开持仓接口受限 (${posCode || posMsg || '51008'})，若为私域带单请填写邀请码并在欧易 App 受邀加入`
    : undefined;

  const sortedPoints = pnlCurve
    .map((p: any) => ({
      ts: parseNumeric(p?.beginTs ?? p?.ts, 0),
      pnlRatio: parseNumeric(p?.pnlRatio, 0),
    }))
    .filter((p) => p.ts > 0)
    .sort((a, b) => a.ts - b.ts);

  const latestCumulativeRoi =
    sortedPoints.length > 0 ? round2(sortedPoints[sortedPoints.length - 1].pnlRatio * 100) : 0;
  const curveStats = analyzeOkxPnlCurve(pnlCurve);
  const periodRoi =
    period === '7D'
      ? curveStats.roi7d ?? latestCumulativeRoi
      : period === '30D'
        ? curveStats.roi30d ?? latestCumulativeRoi
        : latestCumulativeRoi;

  const winRate = normalizeBoundedPercent(statObj?.winRatio ?? 0);
  const maxDrawdown = curveStats.maxDrawdown;
  const copyTraderPnl = parseNullableNumeric(statObj?.curCopyTraderPnl);
  const leadTraderEquity = parseNullableNumeric(statObj?.investAmt);
  const aum = leadTraderEquity !== null && leadTraderEquity > 0 ? round2(leadTraderEquity) : 0;

  const statDays =
    Math.max(0, Math.floor(parseNumeric(statObj?.profitDays, 0))) +
    Math.max(0, Math.floor(parseNumeric(statObj?.lossDays, 0)));
  const curveSpanDays =
    sortedPoints.length >= 2
      ? Math.max(
          1,
          Math.round((sortedPoints[sortedPoints.length - 1].ts - sortedPoints[0].ts) / (24 * 3600 * 1000))
        )
      : 0;
  const leadDays = Math.max(statDays, curveSpanDays);

  const sharpeRatio =
    curveStats.sharpeRatio ?? estimateSharpeFromRoiAndMdd(periodRoi, maxDrawdown, period);
  const calmarRatio = computeCalmarRatio(periodRoi, maxDrawdown);
  const scoutScore = computeScoutScore({
    periodRoi,
    roi7d: curveStats.roi7d,
    roi30d: curveStats.roi30d,
    winRate,
    maxDrawdown,
    aum,
    leadDays,
    isPositionPublic,
    copyTraderPnl,
    sharpeRatio,
  });
  const { aiTags, aiSummary } = evaluateTraderAiProfile({
    period,
    periodRoi,
    winRate,
    maxDrawdown,
    aum,
    leadDays,
    copyTraderPnl,
    sharpeRatio,
    calmarRatio,
  });

  let knownNickname = String(statObj?.nickName || statObj?.nickname || '').trim() || `OKX_${cleanCode.slice(0, 8)}`;
  let knownAvatar = '';
  let cachedIsPrivate = false;
  const codeLower = cleanCode.toLowerCase();
  for (const entry of okxCache.values()) {
    const matched = entry.data.find((item) => item.traderId.toLowerCase() === codeLower);
    if (matched) {
      if (matched.nickname) knownNickname = matched.nickname;
      if (matched.avatar) knownAvatar = matched.avatar;
      if (matched.isPrivate) cachedIsPrivate = true;
      break;
    }
  }

  const finalIsPrivate = isPrivateOkx || cachedIsPrivate;
  const trader: StandardizedLeadTrader = {
    exchange: 'OKX',
    traderId: cleanCode,
    nickname: knownNickname,
    avatar: knownAvatar,
    period,
    periodRoi,
    ...(curveStats.roi7d !== undefined ? { roi7d: curveStats.roi7d } : {}),
    ...(curveStats.roi30d !== undefined ? { roi30d: curveStats.roi30d } : {}),
    winRate,
    maxDrawdown,
    aum,
    leadDays,
    isFull: false,
    isPositionPublic,
    scoutScore,
    copyTraderPnl: copyTraderPnl !== null ? round2(copyTraderPnl) : null,
    sharpeRatio,
    calmarRatio,
    leadTraderEquity:
      leadTraderEquity !== null && leadTraderEquity > 0 ? round2(leadTraderEquity) : null,
    aiTags,
    aiSummary,
    ...(finalIsPrivate
      ? {
          isPrivate: true,
          privateDetectReason:
            privateDetectReason ||
            '欧易带单项目类型为私域带单 (private)，需邀请码并在欧易 App/Web 用小号受邀加入',
        }
      : {}),
  };

  directTraderIdCache.set(cacheKey, {
    trader,
    expiresAt: Date.now() + CACHE_TTL_MS,
  });
  return trader;
  };

  const inflightPromise = runOkxDirect();
  if (!forceRefresh) {
    directTraderInflight.set(cacheKey, inflightPromise);
  }
  try {
    return await inflightPromise;
  } finally {
    if (directTraderInflight.get(cacheKey) === inflightPromise) {
      directTraderInflight.delete(cacheKey);
    }
  }
}

function computeTraderMatchScore(
  trader: StandardizedLeadTrader,
  termLower: string
): number {
  if (!termLower) return 0;
  const idLower = trader.traderId.toLowerCase();
  const nameLower = trader.nickname.toLowerCase();
  if (idLower === termLower || nameLower === termLower) return 3;
  if (nameLower.startsWith(termLower) || idLower.startsWith(termLower)) return 2;
  if (nameLower.includes(termLower) || idLower.includes(termLower)) return 1;
  return 0;
}

function collectCachedLeadTradersMatching(
  termLower: string,
  exchangeFilter: SearchExchangeFilter
): StandardizedLeadTrader[] {
  if (!termLower) return [];
  const hits: StandardizedLeadTrader[] = [];
  const now = Date.now();

  if (exchangeFilter === 'ALL' || exchangeFilter === 'OKX') {
    for (const entry of okxCache.values()) {
      if (entry.expiresAt <= now) continue;
      for (const t of entry.data) {
        if (
          t.nickname.toLowerCase().includes(termLower) ||
          t.traderId.toLowerCase().includes(termLower)
        ) {
          hits.push(t);
        }
      }
    }
  }

  if (exchangeFilter === 'ALL' || exchangeFilter === 'BINANCE') {
    for (const entry of binanceCache.values()) {
      if (entry.expiresAt <= now) continue;
      for (const t of entry.data) {
        if (
          t.nickname.toLowerCase().includes(termLower) ||
          t.traderId.toLowerCase().includes(termLower)
        ) {
          hits.push(t);
        }
      }
    }
  }

  return hits;
}

const RELAY_REQUEST_TIMEOUT_MS = 6000;
const RELAY_FALLBACK_NOTICE = '云端加速暂不可用，已自动切回本地直连';

export function normalizeRelayBaseUrl(rawUrl?: string): string {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export interface RelayHealthCheckResult {
  ok: boolean;
  status: number;
  latencyMs: number;
  cachedCount?: number;
  boardEntries?: number;
  lastUpdatedAt?: number | null;
  binanceCooldownActive?: boolean;
  message: string;
  error?: string;
}

export async function checkCommercialRelayHealth(
  relayUrl: string,
  accessToken?: string
): Promise<RelayHealthCheckResult> {
  const baseUrl = normalizeRelayBaseUrl(relayUrl);
  if (!baseUrl) {
    return {
      ok: false,
      status: 400,
      latencyMs: 0,
      message: '请填写合法的 http:// 或 https:// 中转服务器地址',
      error: '请填写合法的 http:// 或 https:// 中转服务器地址',
    };
  }

  const startedAt = Date.now();
  try {
    const headers: Record<string, string> = { Accept: 'application/json' };
    const cleanToken = String(accessToken || '').trim();
    if (cleanToken) {
      headers['x-relay-token'] = cleanToken;
    }
    const res = await fetchJsonWithTimeout(
      `${baseUrl}/health`,
      { method: 'GET', headers },
      RELAY_REQUEST_TIMEOUT_MS
    );
    const latencyMs = Math.max(1, Date.now() - startedAt);
    if (!res.ok || !res.data || (res.data.status !== 'ok' && res.data.success !== true)) {
      const errMsg =
        res.data?.error ||
        (res.status === 401
          ? 'Access Token 鉴权失败 (HTTP 401)'
          : `中转服务响应异常 (HTTP ${res.status || 'ERR'})`);
      return {
        ok: false,
        status: res.status || 0,
        latencyMs,
        message: errMsg,
        error: errMsg,
      };
    }

    const cachedCount = Number(res.data.cachedCount ?? 0);
    const boardEntries = Number(res.data.boardEntries ?? 0);
    const lastUpdatedAt =
      typeof res.data.lastUpdatedAt === 'number' ? res.data.lastUpdatedAt : null;
    const binanceCooldownActive = Boolean(res.data?.binanceCooldown?.active);

    return {
      ok: true,
      status: res.status,
      latencyMs,
      cachedCount: Number.isFinite(cachedCount) ? cachedCount : 0,
      boardEntries: Number.isFinite(boardEntries) ? boardEntries : 0,
      lastUpdatedAt,
      binanceCooldownActive,
      message: `连通成功 (${latencyMs}ms) · 已缓存 ${
        Number.isFinite(cachedCount) ? cachedCount : 0
      } 位带单员`,
    };
  } catch (err: any) {
    const latencyMs = Math.max(1, Date.now() - startedAt);
    const rawMsg =
      err?.name === 'AbortError'
        ? '连接超时 (>6s)'
        : err?.message || '无法连接中转服务器';
    return {
      ok: false,
      status: 0,
      latencyMs,
      message: rawMsg,
      error: rawMsg,
    };
  }
}

async function fetchFromCommercialRelay(options: {
  relayBaseUrl: string;
  accessToken?: string;
  exchangeFilter: SearchExchangeFilter;
  period: SearchPeriod;
  sortBy: SearchSortBy;
  rawKeyword: string;
  isActiveSearch: boolean;
  forceRefresh: boolean;
}): Promise<{
  ok: boolean;
  traders: StandardizedLeadTrader[];
  fromCache: { OKX: boolean; BINANCE: boolean };
  exchangeErrors: Partial<Record<LeadTraderExchange, string>>;
  binanceCooldown?: { active: boolean; remainingMs: number; cooldownUntil: number };
  latencyMs: number;
  cacheUpdatedAt?: number | null;
}> {
  const endpointPath = options.isActiveSearch ? '/api/relay/search' : '/api/relay/traders';
  const qs = new URLSearchParams({
    exchange: options.exchangeFilter,
    period: options.period,
    sortBy: options.sortBy,
  });
  if (options.isActiveSearch && options.rawKeyword) {
    qs.set('keyword', options.rawKeyword);
  }
  if (options.forceRefresh) {
    qs.set('forceRefresh', 'true');
  }
  const headers: Record<string, string> = { Accept: 'application/json' };
  const cleanToken = String(options.accessToken || '').trim();
  if (cleanToken) {
    headers['x-relay-token'] = cleanToken;
  }

  const startedAt = Date.now();
  const res = await fetchJsonWithTimeout(
    `${options.relayBaseUrl}${endpointPath}?${qs.toString()}`,
    { method: 'GET', headers },
    RELAY_REQUEST_TIMEOUT_MS
  );
  const latencyMs = Math.max(1, Date.now() - startedAt);

  if (
    !res.ok ||
    res.status >= 500 ||
    !res.data ||
    !Array.isArray(res.data.traders) ||
    res.data.success === false
  ) {
    return {
      ok: false,
      traders: [],
      fromCache: { OKX: false, BINANCE: false },
      exchangeErrors: {},
      latencyMs,
    };
  }

  return {
    ok: true,
    traders: res.data.traders as StandardizedLeadTrader[],
    fromCache: {
      OKX: Boolean(res.data?.fromCache?.OKX),
      BINANCE: Boolean(res.data?.fromCache?.BINANCE),
    },
    exchangeErrors: (res.data?.exchangeErrors || {}) as Partial<Record<LeadTraderExchange, string>>,
    ...(res.data?.binanceCooldown?.active
      ? { binanceCooldown: res.data.binanceCooldown }
      : {}),
    latencyMs,
    cacheUpdatedAt:
      typeof res.data.cacheUpdatedAt === 'number' ? res.data.cacheUpdatedAt : null,
  };
}

export async function searchLeadTraders(
  params: LeadTraderSearchParams
): Promise<LeadTraderSearchResult> {
  const forceRefresh = Boolean(params.forceRefresh);
  const relayBaseUrl =
    params.relayConfig?.mode === 'CLOUD_RELAY'
      ? normalizeRelayBaseUrl(params.relayConfig.relayUrl)
      : '';
  const inflightKey = JSON.stringify({
    exchange: params.exchange || 'ALL',
    keyword: String(params.keyword || '').trim().toLowerCase(),
    period: params.period || '30D',
    sortBy: params.sortBy || 'scoutScore',
    positionVisibility: params.positionVisibility || (params.onlyPublicPosition ? 'public' : 'all'),
    onlyNotFull: Boolean(params.onlyNotFull),
    smartAiFilter: Boolean(params.smartAiFilter),
    minLeadDays: params.minLeadDays || 0,
    maxDrawdownLimit: params.maxDrawdownLimit || 0,
    minAum: params.minAum || 0,
    onlyCopyTraderProfitable: Boolean(params.onlyCopyTraderProfitable),
    minSharpe: params.minSharpe ?? null,
    excludeSuspectedMartingale: Boolean(params.excludeSuspectedMartingale),
    relayMode: relayBaseUrl ? 'CLOUD_RELAY' : 'LOCAL_DIRECT',
    relayUrl: relayBaseUrl,
  });

  if (!forceRefresh) {
    const existing = searchInflight.get(inflightKey);
    if (existing) {
      return existing;
    }
  }

  const runPromise = executeSearchLeadTraders(params);
  if (!forceRefresh) {
    searchInflight.set(inflightKey, runPromise);
  }
  try {
    return await runPromise;
  } finally {
    if (searchInflight.get(inflightKey) === runPromise) {
      searchInflight.delete(inflightKey);
    }
  }
}

async function executeSearchLeadTraders(
  params: LeadTraderSearchParams
): Promise<LeadTraderSearchResult> {
  const requestedExchangeFilter: SearchExchangeFilter =
    params.exchange === 'OKX' || params.exchange === 'BINANCE' ? params.exchange : 'ALL';
  const period: SearchPeriod =
    params.period === '7D' ||
    params.period === '30D' ||
    params.period === '90D' ||
    params.period === '180D'
      ? params.period
      : '30D';
  const sortBy: SearchSortBy = params.sortBy || 'scoutScore';
  const rawKeyword = String(params.keyword || '').trim();
  const parsedQuery = parseLeadTraderSearchInput(rawKeyword);
  const searchTerm = parsedQuery.searchTerm;
  const searchTermLower = searchTerm.toLowerCase();
  const isActiveSearch = parsedQuery.queryType !== 'NONE';

  // 若 URL 或典型 16 位 Hex ID 明确指明了交易所，自动路由到目标交易所防止跨平台空转
  const exchangeFilter: SearchExchangeFilter =
    (parsedQuery.queryType === 'URL' || (parsedQuery.queryType === 'ID' && parsedQuery.isHexId)) &&
    parsedQuery.resolvedExchange
      ? parsedQuery.resolvedExchange
      : requestedExchangeFilter;

  const rawVis = String(params.positionVisibility || '').trim().toLowerCase();
  const positionVisibility: PositionVisibilityFilter =
    rawVis === 'public' || rawVis === 'hidden' || rawVis === 'all'
      ? rawVis
      : params.onlyPublicPosition
        ? 'public'
        : 'all';
  const onlyPublicPosition = positionVisibility === 'public';
  const onlyNotFull = Boolean(params.onlyNotFull);
  const forceRefresh = Boolean(params.forceRefresh);
  const smartAiFilter = Boolean(params.smartAiFilter);
  const minLeadDays =
    typeof params.minLeadDays === 'number' && params.minLeadDays > 0 ? params.minLeadDays : 0;
  const maxDrawdownLimit =
    typeof params.maxDrawdownLimit === 'number' && params.maxDrawdownLimit > 0
      ? params.maxDrawdownLimit
      : 0;
  const minAum = typeof params.minAum === 'number' && params.minAum > 0 ? params.minAum : 0;
  const onlyCopyTraderProfitable = Boolean(params.onlyCopyTraderProfitable);
  const minSharpe =
    typeof params.minSharpe === 'number' && Number.isFinite(params.minSharpe)
      ? params.minSharpe
      : undefined;
  const excludeSuspectedMartingale = Boolean(params.excludeSuspectedMartingale);

  // 🌐 商业化云端中转加速通道优先分发（仅当显式开启 CLOUD_RELAY 且填写合法 Relay URL 时启用）
  const relayBaseUrl =
    params.relayConfig?.mode === 'CLOUD_RELAY'
      ? normalizeRelayBaseUrl(params.relayConfig.relayUrl)
      : '';
  let relayFallbackNotice: string | undefined;

  if (relayBaseUrl) {
    try {
      const relayRes = await fetchFromCommercialRelay({
        relayBaseUrl,
        accessToken: params.relayConfig?.accessToken,
        exchangeFilter,
        period,
        sortBy,
        rawKeyword,
        isActiveSearch,
        forceRefresh,
      });

      if (relayRes.ok) {
        let filteredRelay = relayRes.traders.filter((trader) => {
          if (isActiveSearch) {
            if (parsedQuery.isDirectId && trader.traderId.toLowerCase() === searchTermLower) {
              return true;
            }
            return (
              trader.nickname.toLowerCase().includes(searchTermLower) ||
              trader.traderId.toLowerCase().includes(searchTermLower)
            );
          }
          if (positionVisibility === 'public' && !trader.isPositionPublic) return false;
          if (positionVisibility === 'hidden' && trader.isPositionPublic) return false;
          if (onlyNotFull && trader.isFull) return false;
          if (smartAiFilter) {
            if (trader.leadDays < 30) return false;
            if (trader.maxDrawdown > 15) return false;
            if (trader.copyTraderPnl !== null && trader.copyTraderPnl < 0) return false;
            if (isSuspectedMartingaleTrader(trader)) return false;
          }
          if (minLeadDays > 0 && trader.leadDays < minLeadDays) return false;
          if (maxDrawdownLimit > 0 && trader.maxDrawdown > maxDrawdownLimit) return false;
          if (minAum > 0 && trader.aum < minAum) return false;
          if (
            onlyCopyTraderProfitable &&
            (trader.copyTraderPnl === null || trader.copyTraderPnl <= 0)
          ) {
            return false;
          }
          if (minSharpe !== undefined && (trader.sharpeRatio === null || trader.sharpeRatio < minSharpe)) {
            return false;
          }
          if (excludeSuspectedMartingale && isSuspectedMartingaleTrader(trader)) return false;
          return true;
        });

        filteredRelay = filteredRelay.sort((a, b) => {
          if (isActiveSearch) {
            const scoreDiff =
              computeTraderMatchScore(b, searchTermLower) -
              computeTraderMatchScore(a, searchTermLower);
            if (scoreDiff !== 0) return scoreDiff;
          }
          switch (sortBy) {
            case 'periodRoi':
              return b.periodRoi - a.periodRoi;
            case 'roi7d':
              return (b.roi7d ?? -Infinity) - (a.roi7d ?? -Infinity);
            case 'roi30d':
              return (b.roi30d ?? -Infinity) - (a.roi30d ?? -Infinity);
            case 'winRate':
              return b.winRate - a.winRate;
            case 'aum':
              return b.aum - a.aum;
            case 'leadDays':
              return b.leadDays - a.leadDays;
            case 'maxDrawdown':
              return a.maxDrawdown - b.maxDrawdown;
            case 'sharpeRatio':
              return (b.sharpeRatio ?? -Infinity) - (a.sharpeRatio ?? -Infinity);
            case 'calmarRatio':
              return (b.calmarRatio ?? -Infinity) - (a.calmarRatio ?? -Infinity);
            case 'copyTraderPnl':
              return (b.copyTraderPnl ?? -Infinity) - (a.copyTraderPnl ?? -Infinity);
            case 'scoutScore':
            default:
              return b.scoutScore - a.scoutScore;
          }
        });

        return {
          success: true,
          traders: filteredRelay,
          total: filteredRelay.length,
          fromCache: relayRes.fromCache,
          exchangeErrors: relayRes.exchangeErrors,
          ...(relayRes.binanceCooldown ? { binanceCooldown: relayRes.binanceCooldown } : {}),
          relayMeta: {
            usedRelay: true,
            latencyMs: relayRes.latencyMs,
            cacheUpdatedAt: relayRes.cacheUpdatedAt ?? null,
          },
          searchMeta: {
            isActiveSearch,
            queryType: parsedQuery.queryType,
            rawQuery: rawKeyword,
            ...(parsedQuery.isDirectId ? { resolvedId: parsedQuery.searchTerm } : {}),
            ...(parsedQuery.resolvedExchange ? { resolvedExchange: parsedQuery.resolvedExchange } : {}),
            ...(parsedQuery.looksLikeAccountUid ? { looksLikeAccountUid: true } : {}),
            bypassedFilters: isActiveSearch,
          },
        };
      }

      relayFallbackNotice = RELAY_FALLBACK_NOTICE;
    } catch {
      relayFallbackNotice = RELAY_FALLBACK_NOTICE;
    }
  }

  const normalizedParams: LeadTraderSearchParams = {
    exchange: exchangeFilter,
    keyword: searchTerm,
    period,
    sortBy,
    positionVisibility,
    onlyPublicPosition,
    onlyNotFull,
    forceRefresh,
  };

  const fromCache = { OKX: false, BINANCE: false };
  const exchangeErrors: Partial<Record<LeadTraderExchange, string>> = {};
  const merged: StandardizedLeadTrader[] = [];
  const remoteMatchedKeys = new Set<string>();

  const tasks: Array<Promise<void>> = [];

  if (exchangeFilter === 'ALL' || exchangeFilter === 'OKX') {
    tasks.push(
      fetchOkxLeadTraders(normalizedParams)
        .then((res) => {
          fromCache.OKX = res.fromCache;
          for (const t of res.traders) {
            merged.push(t);
            if (isActiveSearch) {
              remoteMatchedKeys.add(`${t.exchange}:${t.traderId.toLowerCase()}`);
            }
          }
          if (res.traders.length === 0 && !isActiveSearch) {
            exchangeErrors.OKX = 'OKX 公开带单接口返回空列表，请稍后点击刷新重试';
          }
        })
        .catch((err: any) => {
          exchangeErrors.OKX = err?.message || 'OKX 带单员搜索失败';
        })
    );
  }

  if (exchangeFilter === 'ALL' || exchangeFilter === 'BINANCE') {
    tasks.push(
      fetchBinanceLeadTraders(normalizedParams)
        .then((res) => {
          fromCache.BINANCE = res.fromCache;
          for (const t of res.traders) {
            merged.push(t);
            if (isActiveSearch) {
              remoteMatchedKeys.add(`${t.exchange}:${t.traderId.toLowerCase()}`);
            }
          }
          if (res.rateLimited) {
            exchangeErrors.BINANCE = BINANCE_RATE_LIMIT_FRIENDLY_MSG;
          } else if (res.traders.length === 0 && !isActiveSearch) {
            exchangeErrors.BINANCE = '币安跟单广场返回空列表，可能受地区网络或接口风控限制';
          }
        })
        .catch((err: any) => {
          exchangeErrors.BINANCE = err?.message || 'Binance 带单员搜索失败';
        })
    );
  }

  await Promise.all(tasks);

  // 合并本地已缓存榜单中匹配当前搜索词的带单员（强制刷新单人 ID 时跳过旧缓存以确保拉取最新快照）
  if (isActiveSearch && !(forceRefresh && parsedQuery.isDirectId)) {
    const cachedMatches = collectCachedLeadTradersMatching(searchTermLower, exchangeFilter);
    for (const hit of cachedMatches) {
      merged.push(hit);
    }
  }

  // 🔎 链接 / 任意 ID（含非纯 Hex 字母数字组合码）精准直查：若列表未命中，自动直连单人详情接口补全卡片
  const shouldTryDirectLookup =
    parsedQuery.isDirectId || Boolean(parsedQuery.isAlphanumericCodeCandidate);
  if (shouldTryDirectLookup) {
    const hasExactInMerged = merged.some(
      (t) =>
        t.traderId.toLowerCase() === searchTermLower &&
        (!parsedQuery.resolvedExchange || t.exchange === parsedQuery.resolvedExchange)
    );
    if (!hasExactInMerged) {
      const directTasks: Array<Promise<void>> = [];

      const shouldQueryBinance =
        parsedQuery.isDirectId &&
        (exchangeFilter === 'ALL' || exchangeFilter === 'BINANCE') &&
        parsedQuery.isNumericId &&
        (!parsedQuery.resolvedExchange || parsedQuery.resolvedExchange === 'BINANCE');
      const shouldQueryOkx =
        (parsedQuery.isDirectId || Boolean(parsedQuery.isAlphanumericCodeCandidate)) &&
        (exchangeFilter === 'ALL' || exchangeFilter === 'OKX') &&
        (!parsedQuery.resolvedExchange || parsedQuery.resolvedExchange === 'OKX');

      if (shouldQueryBinance) {
        directTasks.push(
          fetchBinanceTraderById(searchTerm, period, forceRefresh)
            .then((found) => {
              if (found) {
                merged.push(found);
                remoteMatchedKeys.add(`${found.exchange}:${found.traderId.toLowerCase()}`);
                delete exchangeErrors.BINANCE;
              }
            })
            .catch((err: any) => {
              if (!exchangeErrors.BINANCE) {
                exchangeErrors.BINANCE = err?.message || '币安单人详情直查失败';
              }
            })
        );
      }

      if (shouldQueryOkx) {
        directTasks.push(
          fetchOkxTraderById(searchTerm, period, forceRefresh)
            .then((found) => {
              if (found) {
                merged.push(found);
                remoteMatchedKeys.add(`${found.exchange}:${found.traderId.toLowerCase()}`);
                delete exchangeErrors.OKX;
              }
            })
            .catch((err: any) => {
              if (parsedQuery.isDirectId && !exchangeErrors.OKX) {
                exchangeErrors.OKX = err?.message || 'OKX 单人详情直查失败';
              }
            })
        );
      }

      await Promise.all(directTasks);
    }
  }

  // 去重（同一交易所 + traderId 仅保留一条，优先保留信息更丰富的条目）
  const dedupedMap = new Map<string, StandardizedLeadTrader>();
  for (const t of merged) {
    const k = `${t.exchange}:${t.traderId.toLowerCase()}`;
    const existing = dedupedMap.get(k);
    if (!existing) {
      dedupedMap.set(k, t);
    } else if (!existing.avatar && t.avatar) {
      dedupedMap.set(k, t);
    }
  }
  const dedupedMerged = Array.from(dedupedMap.values());

  // 防筛选误杀：主动关键词/ID/链接搜索模式下跳过所有常规筛选条件（AI严选、回撤、带单天数、仅看公开等）
  let filtered = dedupedMerged.filter((trader) => {
    const key = `${trader.exchange}:${trader.traderId.toLowerCase()}`;

    if (isActiveSearch) {
      if (parsedQuery.isDirectId && trader.traderId.toLowerCase() === searchTermLower) {
        return true;
      }
      if (remoteMatchedKeys.has(key)) {
        return true;
      }
      return (
        trader.nickname.toLowerCase().includes(searchTermLower) ||
        trader.traderId.toLowerCase().includes(searchTermLower)
      );
    }

    if (positionVisibility === 'public' && !trader.isPositionPublic) return false;
    if (positionVisibility === 'hidden' && trader.isPositionPublic) return false;
    if (onlyNotFull && trader.isFull) return false;

    // AI 智能严选自动门禁：剔除带单<30天、最大回撤>15%、跟单者总盈亏<0、疑似扛单账号
    if (smartAiFilter) {
      if (trader.leadDays < 30) return false;
      if (trader.maxDrawdown > 15) return false;
      if (trader.copyTraderPnl !== null && trader.copyTraderPnl < 0) return false;
      if (isSuspectedMartingaleTrader(trader)) return false;
    }

    // 高级量化筛选叠加门禁
    if (minLeadDays > 0 && trader.leadDays < minLeadDays) return false;
    if (maxDrawdownLimit > 0 && trader.maxDrawdown > maxDrawdownLimit) return false;
    if (minAum > 0 && trader.aum < minAum) return false;
    if (
      onlyCopyTraderProfitable &&
      (trader.copyTraderPnl === null || trader.copyTraderPnl <= 0)
    ) {
      return false;
    }
    if (minSharpe !== undefined && (trader.sharpeRatio === null || trader.sharpeRatio < minSharpe)) {
      return false;
    }
    if (excludeSuspectedMartingale && isSuspectedMartingaleTrader(trader)) return false;

    return true;
  });

  filtered = filtered.sort((a, b) => {
    if (isActiveSearch) {
      const scoreDiff =
        computeTraderMatchScore(b, searchTermLower) -
        computeTraderMatchScore(a, searchTermLower);
      if (scoreDiff !== 0) return scoreDiff;
    }

    switch (sortBy) {
      case 'periodRoi':
        return b.periodRoi - a.periodRoi;
      case 'roi7d':
        return (b.roi7d ?? -Infinity) - (a.roi7d ?? -Infinity);
      case 'roi30d':
        return (b.roi30d ?? -Infinity) - (a.roi30d ?? -Infinity);
      case 'winRate':
        return b.winRate - a.winRate;
      case 'aum':
        return b.aum - a.aum;
      case 'leadDays':
        return b.leadDays - a.leadDays;
      case 'maxDrawdown':
        return a.maxDrawdown - b.maxDrawdown;
      case 'sharpeRatio':
        return (b.sharpeRatio ?? -Infinity) - (a.sharpeRatio ?? -Infinity);
      case 'calmarRatio':
        return (b.calmarRatio ?? -Infinity) - (a.calmarRatio ?? -Infinity);
      case 'copyTraderPnl':
        return (b.copyTraderPnl ?? -Infinity) - (a.copyTraderPnl ?? -Infinity);
      case 'scoutScore':
      default:
        return b.scoutScore - a.scoutScore;
    }
  });

  const requestedCount = exchangeFilter === 'ALL' ? 2 : 1;
  const errorCount = Object.keys(exchangeErrors).length;
  const binanceCooldownState = getBinanceRateLimitState();

  return {
    success: filtered.length > 0 || errorCount < requestedCount,
    traders: filtered,
    total: filtered.length,
    fromCache,
    exchangeErrors,
    ...(binanceCooldownState.active && (exchangeFilter === 'ALL' || exchangeFilter === 'BINANCE')
      ? {
          binanceCooldown: {
            active: true,
            remainingMs: binanceCooldownState.remainingMs,
            cooldownUntil: binanceCooldownState.cooldownUntil,
          },
        }
      : {}),
    ...(relayFallbackNotice
      ? {
          relayMeta: {
            usedRelay: false,
            fallbackToLocal: true,
            notice: relayFallbackNotice,
          },
        }
      : {}),
    searchMeta: {
      isActiveSearch,
      queryType: parsedQuery.queryType,
      rawQuery: rawKeyword,
      ...(parsedQuery.isDirectId ? { resolvedId: parsedQuery.searchTerm } : {}),
      ...(parsedQuery.resolvedExchange ? { resolvedExchange: parsedQuery.resolvedExchange } : {}),
      ...(parsedQuery.looksLikeAccountUid ? { looksLikeAccountUid: true } : {}),
      bypassedFilters: isActiveSearch,
    },
  };
}

// ============================================================================
// 📊 按需实时持仓查询（用户点击展开后按需拉取 + 15 秒内存缓存 + 绝不批量并发）
// ============================================================================

export interface StandardizedLeadPosition {
  symbol: string;
  side: 'LONG' | 'SHORT';
  leverage: number;
  entryPrice: number | null;
  markPrice: number | null;
  unrealizedPnl: number;
  roePercent: number;
  marginOrSize: number;
  openTime: number | null;
}

export type LeadTraderPositionsStatus = 'ok' | 'hidden' | 'error';

export interface LeadTraderPositionsResult {
  success: boolean;
  status: LeadTraderPositionsStatus;
  exchange: LeadTraderExchange;
  traderId: string;
  positions: StandardizedLeadPosition[];
  fromCache: boolean;
  fetchedAt: number;
  warning?: string;
  errorMessage?: string;
  error?: string;
  rateLimited?: boolean;
  cooldownRemainingMs?: number;
  lastPositions?: StandardizedLeadPosition[];
  lastPositionsFetchedAt?: number;
}

interface PositionsCacheEntry {
  status: LeadTraderPositionsStatus;
  positions: StandardizedLeadPosition[];
  warning?: string;
  fetchedAt: number;
  expiresAt: number;
}

interface LastSuccessPositionsEntry {
  positions: StandardizedLeadPosition[];
  warning?: string;
  fetchedAt: number;
}

const POSITIONS_CACHE_TTL_MS = 4 * 1000; // 4 秒短时持仓缓存合并，防止 30 秒陈旧缓存滞留已平仓位
const LAST_POSITIONS_RETAIN_MS = 30 * 60 * 1000; // 冷却兜底保留最近 30 分钟内最后一次成功持仓快照
const positionsCache = new Map<string, PositionsCacheEntry>();
const lastSuccessPositionsMap = new Map<string, LastSuccessPositionsEntry>();
const positionsInflight = new Map<string, Promise<LeadTraderPositionsResult>>();

function prunePositionsCache() {
  const now = Date.now();
  for (const [k, v] of positionsCache.entries()) {
    if (v.expiresAt <= now) {
      positionsCache.delete(k);
    }
  }
  while (positionsCache.size > 160) {
    const oldestKey = positionsCache.keys().next().value;
    if (!oldestKey) break;
    positionsCache.delete(oldestKey);
  }
  for (const [k, v] of lastSuccessPositionsMap.entries()) {
    if (now - v.fetchedAt > LAST_POSITIONS_RETAIN_MS) {
      lastSuccessPositionsMap.delete(k);
    }
  }
  while (lastSuccessPositionsMap.size > 160) {
    const oldestKey = lastSuccessPositionsMap.keys().next().value;
    if (!oldestKey) break;
    lastSuccessPositionsMap.delete(oldestKey);
  }
}

async function fetchOkxPublicPositions(
  traderId: string
): Promise<LeadTraderPositionsResult> {
  const fetchedAt = Date.now();
  try {
    let usedPayload: any = null;
    const ecoUrl = `https://www.okx.com/priapi/v5/ecotrade/public/trader/position-detail?uniqueName=${encodeURIComponent(
      traderId
    )}&instType=SWAP`;
    const ecoRes = await fetchJsonWithTimeout(
      ecoUrl,
      { method: 'GET', headers: OKX_PUBLIC_HEADERS },
      6000
    ).catch(() => null);

    if (ecoRes?.status === 429 || String(ecoRes?.data?.code) === '50011') {
      const msg = '欧易公开持仓接口触发限流 (50011)，请稍候 5 秒后点击刷新重试';
      return {
        success: false,
        status: 'error',
        exchange: 'OKX',
        traderId,
        positions: [],
        fromCache: false,
        fetchedAt,
        rateLimited: true,
        errorMessage: msg,
        error: msg,
      };
    }

    if (ecoRes?.ok && ecoRes?.data && (ecoRes.data.code === '0' || ecoRes.data.code === 0) && Array.isArray(ecoRes.data.data) && ecoRes.data.data.length > 0) {
      usedPayload = ecoRes.data;
    }

    let res: { ok: boolean; status: number; data: any } | null = null;
    if (!usedPayload) {
      const url = `https://www.okx.com/api/v5/copytrading/public-current-subpositions?instType=SWAP&uniqueCode=${encodeURIComponent(
        traderId
      )}`;
      res = await fetchJsonWithTimeout(
        url,
        { method: 'GET', headers: OKX_PUBLIC_HEADERS },
        7000
      );

      if (res.status === 429 || String(res.data?.code) === '50011') {
        const msg = '欧易公开持仓接口触发限流 (50011)，请稍候 5 秒后点击刷新重试';
        return {
          success: false,
          status: 'error',
          exchange: 'OKX',
          traderId,
          positions: [],
          fromCache: false,
          fetchedAt,
          rateLimited: true,
          errorMessage: msg,
          error: msg,
        };
      }

      if (res.ok && res.data && (res.data.code === '0' || res.data.code === 0)) {
        usedPayload = res.data;
      } else if (ecoRes?.ok && ecoRes?.data && (ecoRes.data.code === '0' || ecoRes.data.code === 0)) {
        usedPayload = ecoRes.data;
      }
    }

    if (!usedPayload) {
      const msg = res?.data?.msg || res?.data?.message || `HTTP ${res?.status || 'ERR'}`;
      const httpStatus = Number(res?.status || 0);
      const isHidden =
        String(res?.data?.code || '') === '51008' ||
        httpStatus === 401 ||
        httpStatus === 403 ||
        /private|hidden|not public|permission|forbidden|unauthorized|未公开|隐藏|权限/i.test(
          String(msg)
        );
      const formatted = isHidden
        ? `带单员已隐藏持仓/权限受限（${msg}）`
        : `欧易公开持仓查询失败：${msg}`;
      return {
        success: false,
        status: isHidden ? 'hidden' : 'error',
        exchange: 'OKX',
        traderId,
        positions: [],
        fromCache: false,
        fetchedAt,
        errorMessage: formatted,
        error: formatted,
      };
    }

    const rawRows: any[] = Array.isArray(usedPayload?.data) ? usedPayload.data : [];
    const positions: StandardizedLeadPosition[] = [];
    let hasPartialMaskedRow = false;

    for (const row of rawRows) {
      if (!row || typeof row !== 'object') continue;
      const rawInstId = String(row.instId || '').trim();
      if (!rawInstId) {
        hasPartialMaskedRow = true;
      }
      const symbol = rawInstId ? rawInstId.replace(/-SWAP$/i, '') : '隐私合约';
      const rawSide = String(row.posSide || '').toLowerCase();
      const rawSubPos = parseNumeric(row.subPos ?? row.pos, 0);
      const side: 'LONG' | 'SHORT' =
        rawSide === 'short'
          ? 'SHORT'
          : rawSide === 'long'
            ? 'LONG'
            : rawSubPos < 0
              ? 'SHORT'
              : 'LONG';

      const leverage = Math.max(1, round2(parseNumeric(row.lever, 1)));
      const rawEntry = parseNullableNumeric(row.openAvgPx ?? row.avgPx);
      const rawMark = parseNullableNumeric(row.markPx);
      const entryPrice = rawEntry !== null && rawEntry > 0 ? rawEntry : null;
      const markPrice = rawMark !== null && rawMark > 0 ? rawMark : null;
      const unrealizedPnl = round2(parseNumeric(row.upl ?? row.pnl, 0));
      const rawRoeRatio = parseNumeric(row.uplRatio ?? row.pnlRatio, 0);
      const rawMargin = parseNumeric(row.margin ?? row.imr, 0);
      const rawNotional = parseNumeric(row.notionalUsd, 0);
      // 严格遵循真实价差比例铁律（优先按浮盈亏/名义价值计算，其次按收益比除以杠杆还原）
      const roePercent =
        rawNotional > 0 && unrealizedPnl !== 0
          ? round2((unrealizedPnl / rawNotional) * 100)
          : round2((rawRoeRatio / Math.max(1, leverage)) * 100);
      const marginOrSize =
        rawMargin > 0
          ? round2(rawMargin)
          : rawNotional > 0
            ? round2(rawNotional)
            : round2(Math.abs(rawSubPos));
      const rawOpenTime = Math.floor(parseNumeric(row.openTime ?? row.cTime, 0));

      positions.push({
        symbol,
        side,
        leverage,
        entryPrice,
        markPrice,
        unrealizedPnl,
        roePercent,
        marginOrSize,
        openTime: rawOpenTime > 0 ? rawOpenTime : null,
      });
    }

    return {
      success: true,
      status: 'ok',
      exchange: 'OKX',
      traderId,
      positions,
      fromCache: false,
      fetchedAt,
      ...(hasPartialMaskedRow
        ? { warning: '该带单员开启了部分隐私隐藏，仅展示方向、杠杆与保证金浮盈' }
        : {}),
    };
  } catch (err: any) {
    const msg = err?.message || '欧易公开持仓请求异常，请稍后重试';
    return {
      success: false,
      status: 'error',
      exchange: 'OKX',
      traderId,
      positions: [],
      fromCache: false,
      fetchedAt,
      errorMessage: msg,
      error: msg,
    };
  }
}

export interface BinanceDirectPositionItem {
  symbol: string;
  positionSide: 'LONG' | 'SHORT';
  positionAmt: number;
  entryPrice: number;
  markPrice: number;
  unRealizedProfit: number;
  leverage: number;
  roePercent: number;
  marginOrSize: number;
  marginMode?: 'CROSS' | 'ISOLATED';
  liquidationPrice?: number;
  notionalUsdt?: number;
  updateTime: number;
  openTime: number | null;
}

export interface BinanceDirectPositionsResult {
  success: boolean;
  status: number;
  code?: string;
  traderId: string;
  positions: BinanceDirectPositionItem[];
  rawRowCount?: number;
  fetchedAt: number;
  rateLimited?: boolean;
  cooldownRemainingMs?: number;
  proxyNode?: string;
  rotatedToHost?: string | null;
  error?: string;
}

export interface BinanceLeadDetailResult {
  success: boolean;
  status: number;
  code?: string;
  traderId: string;
  nickname?: string;
  avatarUrl?: string;
  aumAmount?: number | null;
  startTime?: number | null;
  currentCopyCount?: number;
  maxCopyCount?: number;
  leadTraderEquity?: number | null;
  copierPnl?: number | null;
  sharpRatio?: number | null;
  positionShow?: boolean;
  portfolioType?: string;
  publicLeadPortfolioId?: string | null;
  rateLimited?: boolean;
  cooldownRemainingMs?: number;
  proxyNode?: string;
  rotatedToHost?: string | null;
  error?: string;
}

export function sanitizeBinanceRawMessage(rawMsg: unknown): string {
  const msg = String(rawMsg ?? '').trim();
  if (!msg) return '';
  if (
    /^(no message available|not found|none|null|undefined|unknown error|error|bad request)$/i.test(
      msg
    )
  ) {
    return '';
  }
  return msg;
}

export function formatBinanceHttpError(
  status: number,
  stage: string,
  rawMsg?: unknown,
  code?: unknown
): string {
  const cleanMsg = sanitizeBinanceRawMessage(rawMsg);
  const codeStr =
    code !== undefined && code !== null ? String(code).trim() : '';
  const codeSuffix =
    codeStr && codeStr !== '000000' ? ` [code=${codeStr}]` : '';

  if (
    status === 429 ||
    codeStr === '90801003' ||
    /90801003|too many requests|rate limit/i.test(cleanMsg)
  ) {
    return BINANCE_RATE_LIMIT_FRIENDLY_MSG;
  }

  const lower = cleanMsg.toLowerCase();
  if (lower.includes('portfolio is closed')) {
    return `HTTP ${status || 200}${codeSuffix}（阶段：${stage}）：该带单项目已关闭或带单 ID 无效 (${cleanMsg})`;
  }
  if (status === 403 || status === 451) {
    return `HTTP ${status}${codeSuffix}（阶段：${stage}）：币安接口风控或地区网络拦截${
      cleanMsg ? `（${cleanMsg}）` : ''
    }，请检查网络代理后重试`;
  }
  if (status === 404) {
    return `HTTP 404${codeSuffix}（阶段：${stage}）：币安公开接口路径不可用或该带单员不存在/已关闭公开持仓${
      cleanMsg ? `（${cleanMsg}）` : ''
    }`;
  }
  if (status >= 500) {
    return `HTTP ${status}${codeSuffix}（阶段：${stage}）：币安服务端暂时异常${
      cleanMsg ? `（${cleanMsg}）` : ''
    }，请稍后重试`;
  }
  if (cleanMsg) {
    return `HTTP ${status || 'ERR'}${codeSuffix}（阶段：${stage}）：${cleanMsg}`;
  }
  return `HTTP ${status || 'ERR'}${codeSuffix}（阶段：${stage}）：币安公开接口返回异常，可能该带单员已关闭公开持仓或触发风控拦截`;
}

export async function fetchBinanceLeadPortfolioDetailDirect(
  portfolioId: string,
  options?: { timeoutMs?: number; forceRefresh?: boolean; proxyUrl?: string }
): Promise<BinanceLeadDetailResult> {
  const cleanId = String(portfolioId || '').trim();
  if (!cleanId) {
    return {
      success: false,
      status: 400,
      traderId: '',
      error: '缺少带单员 ID，无法读取带单员详情',
    };
  }

  const cached = binanceDetailCache.get(cleanId);
  if (
    !options?.forceRefresh &&
    cached &&
    cached.expiresAt > Date.now()
  ) {
    return {
      success: true,
      status: 200,
      code: '000000',
      traderId: cleanId,
      nickname: cached.nickname,
      avatarUrl: cached.avatarUrl,
      aumAmount: cached.aumAmount,
      startTime: cached.startTime,
      currentCopyCount: cached.currentCopyCount,
      maxCopyCount: cached.maxCopyCount,
      leadTraderEquity: cached.leadTraderEquity,
      copierPnl: cached.copierPnl,
      sharpRatio: cached.sharpRatio,
      positionShow: cached.positionShow,
      portfolioType: cached.portfolioType,
      publicLeadPortfolioId: cached.publicLeadPortfolioId,
    };
  }

  const node = getEffectiveBinanceProxyUrl(options?.proxyUrl);
  const cd = getBinanceRateLimitState();
  const nodeCdUntil = binanceProxyNodeCooldowns.get(node.nodeKey) || 0;
  const nodeCdRemaining = Math.max(0, nodeCdUntil - Date.now());
  if ((cd.active && !options?.proxyUrl) || (options?.proxyUrl && nodeCdRemaining > 0)) {
    return {
      success: false,
      status: 429,
      code: '90801003',
      traderId: cleanId,
      rateLimited: true,
      cooldownRemainingMs: options?.proxyUrl ? nodeCdRemaining : cd.remainingMs,
      proxyNode: node.nodeLabel,
      error: BINANCE_RATE_LIMIT_FRIENDLY_MSG,
    };
  }

  if (!options?.forceRefresh && !options?.proxyUrl) {
    const existingDetailInflight = binanceDetailInflight.get(cleanId);
    if (existingDetailInflight) {
      return existingDetailInflight;
    }
  }

  const runDetailRequest = async (): Promise<BinanceLeadDetailResult> => {
  try {
    await acquireBinanceThrottleSlot('SEARCH', Boolean(options?.proxyUrl));
    const detailUrl = `https://www.binance.com/bapi/futures/v1/friendly/future/copy-trade/lead-portfolio/detail?portfolioId=${encodeURIComponent(
      cleanId
    )}`;
    const res = await fetchJsonWithTimeout(
      detailUrl,
      {
        method: 'GET',
        headers: {
          ...BINANCE_PUBLIC_HEADERS,
          Referer: `https://www.binance.com/zh-CN/copy-trading/lead-details/${encodeURIComponent(
            cleanId
          )}`,
        },
      },
      options?.timeoutMs ?? 6000,
      node.proxyUrl || undefined
    );

    if (isBinanceRateLimitPayload(res.status, res.data, res.rawText)) {
      const triggered = triggerBinanceRateLimitCooldown(node.nodeKey);
      return {
        success: false,
        status: 429,
        code: '90801003',
        traderId: cleanId,
        rateLimited: true,
        cooldownRemainingMs: triggered.cooldownMs,
        proxyNode: node.nodeLabel,
        rotatedToHost: triggered.rotatedToHost ?? null,
        error: triggered.rotatedToHost
          ? `${BINANCE_RATE_LIMIT_FRIENDLY_MSG}（已自动切换至节点 ${triggered.rotatedToHost}）`
          : BINANCE_RATE_LIMIT_FRIENDLY_MSG,
      };
    }

    if (!res.ok || !res.data || (res.data.code !== '000000' && res.data.success !== true)) {
      return {
        success: false,
        status: res.status,
        code: res.data?.code !== undefined ? String(res.data.code) : undefined,
        traderId: cleanId,
        error: formatBinanceHttpError(
          res.status,
          '拉取带单员详情',
          res.data?.message ?? res.data?.msg,
          res.data?.code
        ),
      };
    }

    resetBinanceRateLimitCooldown();

    const dObj = res.data?.data;
    const nickname =
      dObj && typeof dObj.nickname === 'string' && dObj.nickname.trim()
        ? dObj.nickname.trim()
        : undefined;
    const avatarUrl =
      dObj && typeof dObj.avatarUrl === 'string' && dObj.avatarUrl.trim()
        ? dObj.avatarUrl.trim()
        : undefined;
    const aumAmount = dObj ? parseNullableNumeric(dObj.aumAmount ?? dObj.aum) : null;
    const startTime = dObj ? parseNullableNumeric(dObj.startTime ?? dObj.createTime) : null;
    const currentCopyCount = dObj
      ? Math.max(0, Math.floor(parseNumeric(dObj.currentCopyCount ?? dObj.copyCount, 0)))
      : 0;
    const maxCopyCount = dObj ? Math.max(0, Math.floor(parseNumeric(dObj.maxCopyCount, 0))) : 0;
    const leadTraderEquity = dObj ? parseNullableNumeric(dObj.marginBalance) : null;
    const copierPnl = dObj ? parseNullableNumeric(dObj.copierPnl) : null;
    const sharpRatio = dObj ? parseNullableNumeric(dObj.sharpRatio ?? dObj.sharpeRatio) : null;
    const positionShow =
      dObj && dObj.positionShow !== undefined && dObj.positionShow !== null
        ? dObj.positionShow === true ||
          dObj.positionShow === 1 ||
          dObj.positionShow === 'true' ||
          dObj.positionShow === '1'
        : undefined;
    const portfolioType =
      dObj && typeof dObj.portfolioType === 'string' && dObj.portfolioType.trim()
        ? dObj.portfolioType.trim().toUpperCase()
        : undefined;
    const publicLeadPortfolioId =
      dObj && typeof dObj.publicLeadPortfolioId === 'string' && dObj.publicLeadPortfolioId.trim()
        ? dObj.publicLeadPortfolioId.trim()
        : null;

    if (dObj && typeof dObj === 'object') {
      binanceDetailCache.set(cleanId, {
        nickname,
        avatarUrl,
        aumAmount,
        startTime,
        currentCopyCount,
        maxCopyCount,
        positionShow,
        portfolioType,
        publicLeadPortfolioId,
        leadTraderEquity,
        copierPnl,
        sharpRatio,
        fetchedAt: Date.now(),
        expiresAt: Date.now() + DETAIL_CACHE_TTL_MS,
      });
    }

    return {
      success: true,
      status: res.status,
      code: String(res.data.code || '000000'),
      traderId: cleanId,
      nickname,
      avatarUrl,
      aumAmount,
      startTime,
      currentCopyCount,
      maxCopyCount,
      leadTraderEquity,
      copierPnl,
      sharpRatio,
      positionShow,
      portfolioType,
      publicLeadPortfolioId,
    };
  } catch (err: any) {
    if (err instanceof BinanceRateLimitError) {
      return {
        success: false,
        status: 429,
        code: '90801003',
        traderId: cleanId,
        rateLimited: true,
        cooldownRemainingMs: err.remainingMs,
        error: BINANCE_RATE_LIMIT_FRIENDLY_MSG,
      };
    }
    const rawErr = sanitizeBinanceRawMessage(err?.message);
    return {
      success: false,
      status: 0,
      traderId: cleanId,
      error: rawErr
        ? `拉取带单员详情请求异常（阶段：拉取带单员详情）：${rawErr}`
        : '拉取带单员详情请求异常（阶段：拉取带单员详情），请检查网络连接',
    };
  }
  };

  const detailPromise = runDetailRequest();
  if (!options?.forceRefresh) {
    binanceDetailInflight.set(cleanId, detailPromise);
  }
  try {
    return await detailPromise;
  } finally {
    if (binanceDetailInflight.get(cleanId) === detailPromise) {
      binanceDetailInflight.delete(cleanId);
    }
  }
}

export async function fetchBinancePublicLeadPositionsDirect(
  portfolioId: string,
  options?: {
    throttle?: boolean;
    mergeBySide?: boolean;
    timeoutMs?: number;
    forceRefresh?: boolean;
    proxyUrl?: string;
  }
): Promise<BinanceDirectPositionsResult> {
  const cleanId = String(portfolioId || '').trim();
  const fetchedAt = Date.now();
  if (!cleanId) {
    return {
      success: false,
      status: 400,
      traderId: '',
      positions: [],
      fetchedAt,
      error: '缺少带单员 ID (portfolioId)，无法拉取币安公开持仓',
    };
  }

  const node = getEffectiveBinanceProxyUrl(options?.proxyUrl);
  const reqKey = `${cleanId}:${options?.mergeBySide ? 'M' : 'R'}:${node.nodeLabel}`;
  pruneMapByExpiry(directPositionsCache, 120);
  if (!options?.forceRefresh) {
    const cached = directPositionsCache.get(reqKey);
    if (cached && cached.expiresAt > fetchedAt) {
      return cached.result;
    }
  }

  const cd = getBinancePositionRateLimitState();
  const nodeCdRemaining = Math.max(0, (binanceProxyNodeCooldowns.get(node.nodeKey) || 0) - fetchedAt);
  if ((cd.active && !options?.proxyUrl) || (options?.proxyUrl && nodeCdRemaining > 0)) {
    return {
      success: false,
      status: 429,
      code: '90801003',
      traderId: cleanId,
      positions: [],
      fetchedAt,
      rateLimited: true,
      cooldownRemainingMs: options?.proxyUrl ? nodeCdRemaining : cd.remainingMs,
      proxyNode: node.nodeLabel,
      error: BINANCE_RATE_LIMIT_FRIENDLY_MSG,
    };
  }

  const existingInflight = directPositionsInflight.get(reqKey);
  if (existingInflight) {
    return existingInflight;
  }

  const runPromise = (async (): Promise<BinanceDirectPositionsResult> => {
    try {
      // 走独立的 POSITIONS 车道（2.5s + 抖动 串行节流），避免多侦察兵并发撞击 90801003
      await acquireBinanceThrottleSlot('POSITIONS', Boolean(options?.proxyUrl));

    const url = `https://www.binance.com/bapi/futures/v1/friendly/future/copy-trade/lead-data/positions?portfolioId=${encodeURIComponent(
      cleanId
    )}`;
    const res = await fetchJsonWithTimeout(
      url,
      {
        method: 'GET',
        headers: {
          ...BINANCE_PUBLIC_HEADERS,
          Referer: `https://www.binance.com/zh-CN/copy-trading/lead-details/${encodeURIComponent(
            cleanId
          )}`,
        },
      },
      options?.timeoutMs ?? 8000,
      node.proxyUrl || undefined
    );

    if (isBinanceRateLimitPayload(res.status, res.data, res.rawText)) {
      const triggered = triggerBinancePositionRateLimitCooldown(node.nodeKey);
      return {
        success: false,
        status: 429,
        code: '90801003',
        traderId: cleanId,
        positions: [],
        fetchedAt,
        rateLimited: true,
        cooldownRemainingMs: triggered.cooldownMs,
        proxyNode: node.nodeLabel,
        rotatedToHost: triggered.rotatedToHost ?? null,
        error: triggered.rotatedToHost
          ? `${BINANCE_RATE_LIMIT_FRIENDLY_MSG}（已自动切换至节点 ${triggered.rotatedToHost}）`
          : BINANCE_RATE_LIMIT_FRIENDLY_MSG,
      };
    }

    if (!res.ok || !res.data || (res.data.code !== '000000' && res.data.success !== true)) {
      const code =
        res.data?.code !== undefined
          ? String(res.data.code)
          : String(res.status || 'ERR');
      return {
        success: false,
        status: res.status,
        code,
        traderId: cleanId,
        positions: [],
        fetchedAt,
        proxyNode: node.nodeLabel,
        error: formatBinanceHttpError(
          res.status,
          '拉取公开持仓',
          res.data?.message ?? res.data?.msg,
          res.data?.code
        ),
      };
    }

    if (!Array.isArray(res.data?.data) && !Array.isArray(res.data?.data?.list)) {
      return {
        success: false,
        status: res.status,
        code: String(res.data?.code || res.status || 'ERR'),
        traderId: cleanId,
        positions: [],
        fetchedAt,
        proxyNode: node.nodeLabel,
        error: `HTTP ${res.status || 200}（阶段：解析公开持仓）：币安返回结构异常（data 非持仓数组），已阻止伪装空仓`,
      };
    }

    resetBinancePositionRateLimitCooldown(node.nodeKey);

    const rawRows: any[] = Array.isArray(res.data?.data)
      ? res.data.data
      : res.data.data.list;

    const positions: BinanceDirectPositionItem[] = [];
    const mergedMap = new Map<string, BinanceDirectPositionItem>();

    for (const row of rawRows) {
      if (!row || typeof row !== 'object') continue;
      const rawAmt = parseNumeric(
        row.positionAmount ?? row.positionAmt ?? row.amount ?? row.qty,
        0
      );
      if (!Number.isFinite(rawAmt) || rawAmt === 0) continue;

      const symbol = String(row.symbol || row.pair || '').trim().toUpperCase();
      if (!symbol) continue;

      const rawSide = String(row.positionSide || row.side || 'BOTH').toUpperCase();
      const positionSide: 'LONG' | 'SHORT' =
        rawSide === 'LONG' || rawSide === 'BUY'
          ? 'LONG'
          : rawSide === 'SHORT' || rawSide === 'SELL'
            ? 'SHORT'
            : rawAmt >= 0
              ? 'LONG'
              : 'SHORT';

      const leverage = Math.max(1, round2(parseNumeric(row.leverage, 1)));
      const rawEntry = parseNullableNumeric(row.entryPrice ?? row.avgCost);
      const rawMark = parseNullableNumeric(row.markPrice);
      const entryPrice = rawEntry !== null && rawEntry > 0 ? rawEntry : 0;
      const markPrice = rawMark !== null && rawMark > 0 ? rawMark : entryPrice;
      const unRealizedProfit = round2(
        parseNumeric(row.unrealizedProfit ?? row.unRealizedProfit ?? row.pnl, 0)
      );
      const coinQty = Math.abs(rawAmt);

      const notional =
        Math.abs(parseNumeric(row.notionalValue, 0)) ||
        coinQty * (markPrice || entryPrice || 0);
      const isolatedMargin = parseNumeric(row.isolatedWallet ?? row.initialMargin, 0);
      const margin =
        isolatedMargin > 0
          ? isolatedMargin
          : notional > 0 && leverage > 0
            ? notional / leverage
            : 0;

      let roePercent = 0;
      const explicitRoe = parseNullableNumeric(row.roe);
      if (explicitRoe !== null) {
        roePercent =
          Math.abs(explicitRoe) <= 5 ? round2(explicitRoe * 100) : round2(explicitRoe);
      } else if (margin > 0) {
        roePercent = round2((unRealizedProfit / margin) * 100);
      } else if (entryPrice > 0 && markPrice > 0) {
        const diffRatio =
          positionSide === 'LONG'
            ? (markPrice - entryPrice) / entryPrice
            : (entryPrice - markPrice) / entryPrice;
        roePercent = round2(diffRatio * leverage * 100);
      }

      const marginOrSize = margin > 0 ? round2(margin) : round2(notional);
      const rawOpenTime = Math.floor(
        parseNumeric(row.updateTime ?? row.openTime ?? row.time, 0)
      );
      const updateTime = rawOpenTime > 0 ? rawOpenTime : Date.now();
      const openTime = rawOpenTime > 0 ? rawOpenTime : null;

      const rawMarginMode = String(row.marginType ?? row.marginMode ?? '').toLowerCase();
      const marginMode: 'CROSS' | 'ISOLATED' | undefined =
        rawMarginMode === 'isolated' || row.isolated === true
          ? 'ISOLATED'
          : rawMarginMode === 'cross' || row.isolated === false
            ? 'CROSS'
            : undefined;
      const rawLiq = parseNullableNumeric(row.liquidationPrice ?? row.liqPx);
      const liquidationPrice = rawLiq !== null && rawLiq > 0 ? rawLiq : undefined;

      const item: BinanceDirectPositionItem = {
        symbol,
        positionSide,
        positionAmt: coinQty,
        entryPrice,
        markPrice,
        unRealizedProfit,
        leverage,
        roePercent,
        marginOrSize,
        ...(marginMode ? { marginMode } : {}),
        ...(liquidationPrice !== undefined ? { liquidationPrice } : {}),
        ...(notional > 0 ? { notionalUsdt: round2(notional) } : {}),
        updateTime,
        openTime,
      };

      if (options?.mergeBySide) {
        const mergeKey = `${symbol}_${positionSide}`;
        const prev = mergedMap.get(mergeKey);
        if (!prev) {
          mergedMap.set(mergeKey, item);
        } else {
          const nextAmt = prev.positionAmt + coinQty;
          const weightedEntry =
            nextAmt > 0
              ? (prev.entryPrice * prev.positionAmt + entryPrice * coinQty) / nextAmt
              : entryPrice;
          mergedMap.set(mergeKey, {
            ...prev,
            positionAmt: nextAmt,
            entryPrice: weightedEntry,
            markPrice: markPrice || prev.markPrice,
            unRealizedProfit: round2(prev.unRealizedProfit + unRealizedProfit),
            marginOrSize: round2(prev.marginOrSize + marginOrSize),
            updateTime: Math.max(prev.updateTime, updateTime),
            openTime: prev.openTime ?? openTime,
          });
        }
      } else {
        positions.push(item);
      }
    }

    const successResult: BinanceDirectPositionsResult = {
      success: true,
      status: res.status,
      code: String(res.data.code || '000000'),
      traderId: cleanId,
      positions: options?.mergeBySide ? Array.from(mergedMap.values()) : positions,
      rawRowCount: rawRows.length,
      fetchedAt,
      proxyNode: node.nodeLabel,
    };
    directPositionsCache.set(reqKey, {
      result: successResult,
      expiresAt: Date.now() + BINANCE_DIRECT_POS_CACHE_TTL_MS,
    });
    return successResult;
  } catch (err: any) {
    if (err instanceof BinanceRateLimitError) {
      return {
        success: false,
        status: 429,
        code: '90801003',
        traderId: cleanId,
        positions: [],
        fetchedAt,
        rateLimited: true,
        cooldownRemainingMs: err.remainingMs,
        error: BINANCE_RATE_LIMIT_FRIENDLY_MSG,
      };
    }
    const rawErr = sanitizeBinanceRawMessage(err?.message);
    return {
      success: false,
      status: 0,
      traderId: cleanId,
      positions: [],
      fetchedAt,
      error: rawErr
        ? `拉取币安公开持仓异常（阶段：拉取公开持仓）：${rawErr}`
        : '拉取币安公开持仓异常（阶段：拉取公开持仓），请检查网络连接后重试',
    };
  }
  })();

  directPositionsInflight.set(reqKey, runPromise);
  try {
    return await runPromise;
  } finally {
    if (directPositionsInflight.get(reqKey) === runPromise) {
      directPositionsInflight.delete(reqKey);
    }
  }
}

async function fetchBinancePublicPositions(
  traderId: string
): Promise<LeadTraderPositionsResult> {
  const direct = await fetchBinancePublicLeadPositionsDirect(traderId, {
    throttle: true,
    mergeBySide: false,
    timeoutMs: 7000,
  });

  if (!direct.success) {
    const errMsg = direct.error || '币安公开持仓接口请求失败，请稍后重试';
    return {
      success: false,
      status: 'error',
      exchange: 'BINANCE',
      traderId: direct.traderId || traderId,
      positions: [],
      fromCache: false,
      fetchedAt: direct.fetchedAt,
      errorMessage: errMsg,
      error: errMsg,
      ...(direct.rateLimited ? { rateLimited: true } : {}),
      ...(direct.cooldownRemainingMs !== undefined
        ? { cooldownRemainingMs: direct.cooldownRemainingMs }
        : {}),
    };
  }

  const positions: StandardizedLeadPosition[] = direct.positions.map((item) => ({
    symbol: item.symbol,
    side: item.positionSide,
    leverage: item.leverage,
    entryPrice: item.entryPrice > 0 ? item.entryPrice : null,
    markPrice: item.markPrice > 0 ? item.markPrice : null,
    unrealizedPnl: item.unRealizedProfit,
    roePercent: item.roePercent,
    marginOrSize: item.marginOrSize,
    openTime: item.openTime,
  }));

  // 若返回原始合约快照行（rawRowCount > 0）或存在非零活跃持仓，说明确实已公开实时持仓
  if (positions.length > 0 || (direct.rawRowCount ?? 0) > 0) {
    return {
      success: true,
      status: 'ok',
      exchange: 'BINANCE',
      traderId: direct.traderId,
      positions,
      fromCache: false,
      fetchedAt: direct.fetchedAt,
    };
  }

  // 当 rawRowCount === 0（data: []）时，币安对 PRIVATE 私域项目或 positionShow=false 会静默返回 []；必须二次核验 detail 严防伪装为空仓
  const cachedDetail = binanceDetailCache.get(direct.traderId);
  const detail: BinanceLeadDetailResult =
    cachedDetail && cachedDetail.expiresAt > Date.now()
      ? {
          success: true,
          status: 200,
          code: '000000',
          traderId: direct.traderId,
          positionShow: cachedDetail.positionShow,
          portfolioType: cachedDetail.portfolioType,
          publicLeadPortfolioId: cachedDetail.publicLeadPortfolioId,
        }
      : await fetchBinanceLeadPortfolioDetailDirect(direct.traderId, { timeoutMs: 6000 });

  if (!detail.success) {
    const errMsg = detail.error || '未能确认币安带单员持仓公开状态，请点击重试';
    return {
      success: false,
      status: 'error',
      exchange: 'BINANCE',
      traderId: direct.traderId,
      positions: [],
      fromCache: false,
      fetchedAt: direct.fetchedAt,
      errorMessage: errMsg,
      error: errMsg,
      ...(detail.rateLimited ? { rateLimited: true } : {}),
      ...(detail.cooldownRemainingMs !== undefined
        ? { cooldownRemainingMs: detail.cooldownRemainingMs }
        : {}),
    };
  }

  if (detail.portfolioType === 'PRIVATE') {
    const linkedHint = detail.publicLeadPortfolioId
      ? `（该交易员另有关联公域带单 ID: ${detail.publicLeadPortfolioId}）`
      : '';
    const hiddenMsg = `该带单员为私域带单项目 (PRIVATE)，币安公域接口未公开其实时持仓，需通过小号只读 API 监听${linkedHint}`;
    return {
      success: false,
      status: 'hidden',
      exchange: 'BINANCE',
      traderId: direct.traderId,
      positions: [],
      fromCache: false,
      fetchedAt: direct.fetchedAt,
      errorMessage: hiddenMsg,
      error: hiddenMsg,
    };
  }

  if (detail.positionShow === false) {
    const hiddenMsg = '该带单员未公开实时持仓 (positionShow=false)，无法通过公域接口读取';
    return {
      success: false,
      status: 'hidden',
      exchange: 'BINANCE',
      traderId: direct.traderId,
      positions: [],
      fromCache: false,
      fetchedAt: direct.fetchedAt,
      errorMessage: hiddenMsg,
      error: hiddenMsg,
    };
  }

  return {
    success: true,
    status: 'ok',
    exchange: 'BINANCE',
    traderId: direct.traderId,
    positions: [],
    fromCache: false,
    fetchedAt: direct.fetchedAt,
  };
}

export async function getLeadTraderPositions(
  exchange: 'okx' | 'binance' | 'OKX' | 'BINANCE',
  traderId: string,
  forceRefresh = false
): Promise<LeadTraderPositionsResult> {
  prunePositionsCache();
  const normalizedExchange: LeadTraderExchange =
    String(exchange || '').trim().toUpperCase() === 'BINANCE' ? 'BINANCE' : 'OKX';
  const cleanId = String(traderId || '').trim();

  if (!cleanId) {
    const msg = '缺少带单员 ID，无法查询公开持仓';
    return {
      success: false,
      status: 'error',
      exchange: normalizedExchange,
      traderId: '',
      positions: [],
      fromCache: false,
      fetchedAt: Date.now(),
      errorMessage: msg,
      error: msg,
    };
  }

  const cacheKey = `${normalizedExchange}:${cleanId}`;
  const cached = positionsCache.get(cacheKey);
  const now = Date.now();
  const canReuseCache = Boolean(!forceRefresh && cached && cached.expiresAt > now);

  if (canReuseCache) {
    return {
      success: true,
      status: cached.status,
      exchange: normalizedExchange,
      traderId: cleanId,
      positions: cached.positions,
      fromCache: true,
      fetchedAt: cached.fetchedAt,
      ...(cached.warning ? { warning: cached.warning } : {}),
    };
  }

  const lastSnapshot = lastSuccessPositionsMap.get(cacheKey);
  const attachLastSnapshot = (res: LeadTraderPositionsResult): LeadTraderPositionsResult => {
    if (res.status !== 'error' || !lastSnapshot) return res;
    return {
      ...res,
      lastPositions: lastSnapshot.positions,
      lastPositionsFetchedAt: lastSnapshot.fetchedAt,
    };
  };

  if (normalizedExchange === 'BINANCE') {
    const cd = getBinancePositionRateLimitState();
    if (cd.active) {
      return attachLastSnapshot({
        success: false,
        status: 'error',
        exchange: 'BINANCE',
        traderId: cleanId,
        positions: [],
        fromCache: false,
        fetchedAt: now,
        rateLimited: true,
        cooldownRemainingMs: cd.remainingMs,
        errorMessage: BINANCE_RATE_LIMIT_FRIENDLY_MSG,
        error: BINANCE_RATE_LIMIT_FRIENDLY_MSG,
      });
    }
  }

  let inflight = forceRefresh ? undefined : positionsInflight.get(cacheKey);
  if (!inflight) {
    inflight =
      normalizedExchange === 'OKX'
        ? fetchOkxPublicPositions(cleanId)
        : fetchBinancePublicPositions(cleanId);
    positionsInflight.set(cacheKey, inflight);
  }

  try {
    const result = await inflight;
    if (result.success && result.status === 'ok') {
      positionsCache.set(cacheKey, {
        status: result.status,
        positions: result.positions,
        warning: result.warning,
        fetchedAt: result.fetchedAt,
        expiresAt: Date.now() + POSITIONS_CACHE_TTL_MS,
      });
      lastSuccessPositionsMap.set(cacheKey, {
        positions: result.positions,
        warning: result.warning,
        fetchedAt: result.fetchedAt,
      });
    }
    return attachLastSnapshot(result);
  } finally {
    if (positionsInflight.get(cacheKey) === inflight) {
      positionsInflight.delete(cacheKey);
    }
  }
}

