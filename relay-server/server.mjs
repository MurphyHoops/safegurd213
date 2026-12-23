/**
 * 🌐 商业化云端榜单中转加速服务端 (Standalone Commercial Relay Server)
 * relay-server/server.mjs
 *
 * 特性：
 * - 纯 Node.js (>= 18) 原生实现，零第三方依赖，与主程序完全解耦
 * - 启动后自动预热，并每隔 5 分钟串行刷新欧易 (OKX) 与币安 (Binance) 热门榜单 (7D/30D/90D)
 * - 内置全局单车道硬限流队列 (并发=1, 间隔 >= 2600ms + 随机抖动) 与 90801003 指数退避 (60s -> 120s)
 * - 对外提供 3 个 CORS 接口（支持可选 RELAY_TOKEN 鉴权）：
 *   1) GET /health
 *   2) GET /api/relay/traders
 *   3) GET /api/relay/search
 */

import http from 'node:http';

const PORT = Math.max(1, Number(process.env.PORT || 3888));
const HOST = process.env.HOST || '0.0.0.0';
const RELAY_TOKEN = String(process.env.RELAY_TOKEN || '').trim();
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 分钟强缓存
const WARM_INTERVAL_MS = 5 * 60 * 1000; // 每 5 分钟定时预热
const BINANCE_THROTTLE_MS = 2600; // 单车道最小间隔 >= 2.5s
const BINANCE_THROTTLE_JITTER_MS = 350;
const BINANCE_COOLDOWN_STEPS_MS = [60_000, 120_000];
const UPSTREAM_TIMEOUT_MS = 8500;
const OKX_PAGE_LIMIT = 20;

const BINANCE_PUBLIC_HEADERS = {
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

const OKX_PUBLIC_HEADERS = {
  Accept: 'application/json',
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
};

// ============================================================================
// 内存缓存 & 全局单车道限流状态
// ============================================================================
const okxBoardCache = new Map(); // key: `${period}:${sortBy}` -> { traders, fetchedAt, expiresAt }
const binanceBoardCache = new Map(); // key: `${period}:${sortBy}` -> { traders, fetchedAt, expiresAt }
const searchCache = new Map(); // key: `${exchange}:${period}:${keywordLower}` -> { result, fetchedAt, expiresAt }
const binanceDetailCache = new Map(); // key: portfolioId -> { ...detail, expiresAt }
const inflightRequests = new Map();

let lastWarmUpdatedAt = null;
let warmInProgress = false;

let lastBinanceReqAt = 0;
let binanceQueueChain = Promise.resolve();
let binanceRateLimitStreak = 0;
let binanceCooldownUntil = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round2 = (n) => (Number.isFinite(n) ? Math.round(n * 100) / 100 : 0);

function parseNum(v, fallback = 0) {
  if (v === null || v === undefined || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function parseNullableNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function normalizeBoundedPercent(raw) {
  const n = parseNum(raw, 0);
  if (Math.abs(n) <= 1) return round2(Math.max(0, Math.min(100, n * 100)));
  return round2(Math.max(0, Math.min(100, n)));
}

function getBinanceCooldownState() {
  const remainingMs = Math.max(0, binanceCooldownUntil - Date.now());
  return {
    active: remainingMs > 0,
    remainingMs,
    cooldownUntil: binanceCooldownUntil,
  };
}

function triggerBinanceCooldown() {
  const now = Date.now();
  if (binanceCooldownUntil > now + 5000) {
    return getBinanceCooldownState();
  }
  const idx = Math.min(binanceRateLimitStreak, BINANCE_COOLDOWN_STEPS_MS.length - 1);
  const ms = BINANCE_COOLDOWN_STEPS_MS[idx];
  binanceRateLimitStreak = Math.min(
    binanceRateLimitStreak + 1,
    BINANCE_COOLDOWN_STEPS_MS.length
  );
  binanceCooldownUntil = now + ms;
  console.warn(
    `[Relay] Binance 触发 90801003/429，进入 ${Math.round(ms / 1000)}s 冷却期 (streak=${binanceRateLimitStreak})`
  );
  return getBinanceCooldownState();
}

function resetBinanceCooldown() {
  binanceRateLimitStreak = 0;
  binanceCooldownUntil = 0;
}

function isBinanceRateLimit(status, data, rawText = '') {
  if (status === 429) return true;
  const codeStr = data?.code !== undefined && data?.code !== null ? String(data.code).trim() : '';
  if (codeStr === '90801003') return true;
  const msg = String(data?.message ?? data?.msg ?? rawText ?? '');
  return /90801003|too many requests|rate limit/i.test(msg);
}

async function acquireBinanceThrottleSlot() {
  const task = binanceQueueChain.then(async () => {
    const cd = getBinanceCooldownState();
    if (cd.active) {
      const err = new Error('币安公开接口冷却中 (90801003)');
      err.isRateLimit = true;
      err.remainingMs = cd.remainingMs;
      throw err;
    }
    const jitter = Math.floor(Math.random() * BINANCE_THROTTLE_JITTER_MS);
    const waitMs = Math.max(0, BINANCE_THROTTLE_MS + jitter - (Date.now() - lastBinanceReqAt));
    if (waitMs > 0) {
      await sleep(waitMs);
    }
    const cdAfter = getBinanceCooldownState();
    if (cdAfter.active) {
      const err = new Error('币安公开接口冷却中 (90801003)');
      err.isRateLimit = true;
      err.remainingMs = cdAfter.remainingMs;
      throw err;
    }
    lastBinanceReqAt = Date.now();
  });
  binanceQueueChain = task.catch(() => {});
  return task;
}

async function fetchJsonWithTimeout(url, init = {}, timeoutMs = UPSTREAM_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { ...init, signal: controller.signal });
    const rawText = await resp.text();
    let data = null;
    try {
      data = rawText ? JSON.parse(rawText) : null;
    } catch {
      data = null;
    }
    return { ok: resp.ok, status: resp.status, data, rawText };
  } finally {
    clearTimeout(timer);
  }
}

// ============================================================================
// 标准化评分与标签
// ============================================================================
function computeScoutScore(m) {
  const roiBase = Math.max(-50, Math.min(200, m.periodRoi));
  const roiScore = Math.max(0, Math.min(30, ((roiBase + 20) / 140) * 30));
  const mddScore = Math.max(0, Math.min(25, (1 - Math.min(m.maxDrawdown, 50) / 50) * 25));
  const daysScore = Math.max(0, Math.min(15, (Math.min(m.leadDays, 180) / 180) * 15));
  const copierScore =
    m.copyTraderPnl === null
      ? 6
      : m.copyTraderPnl > 0
        ? Math.min(15, 7 + Math.log10(1 + m.copyTraderPnl / 1000) * 4)
        : Math.max(0, 4 - Math.log10(1 + Math.abs(m.copyTraderPnl) / 1000) * 2.5);
  const sharpeScore =
    m.sharpeRatio === null
      ? Math.max(0, Math.min(10, (m.winRate / 100) * 10))
      : Math.max(0, Math.min(10, (Math.max(0, m.sharpeRatio) / 3) * 10));
  const publicBonus = m.isPositionPublic ? 5 : 0;
  return Math.max(
    0,
    Math.min(100, Math.round(roiScore + mddScore + daysScore + copierScore + sharpeScore + publicBonus))
  );
}

function buildAiProfile({ periodRoi, winRate, maxDrawdown, leadDays, copyTraderPnl }) {
  const tags = [];
  if (leadDays < 14 && winRate >= 95) tags.push('⚠️ 疑似短周期扛单号');
  if (copyTraderPnl !== null && copyTraderPnl < 0) tags.push('⚠️ 跟单者整体亏损');
  if (maxDrawdown <= 10 && leadDays >= 30) tags.push('🛡️ 稳健低回撤');
  if (leadDays >= 180) tags.push('🏛️ 半年老将');
  if (copyTraderPnl !== null && copyTraderPnl >= 10_000) tags.push('💰 跟单者盈利丰厚');
  if (tags.length === 0) {
    tags.push(periodRoi >= 20 ? '📈 稳中进取' : '⚖️ 均衡观察');
  }
  const summary = `带单 ${leadDays} 天，最大回撤 ${maxDrawdown.toFixed(1)}%，胜率 ${winRate.toFixed(1)}%。`;
  return { aiTags: tags.slice(0, 4), aiSummary: summary };
}

function parseSearchInput(rawInput) {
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
    return { raw: '', queryType: 'NONE', searchTerm: '', isDirectId: false, isNumericId: false };
  }
  const looksLikeUrl =
    /^https?:\/\//i.test(raw) ||
    /(?:binance\.com|okx\.com|lead-details|copy-trading\/account|copy-trading\/private|portfolioId=|leadPortfolioId=|uniqueCode=)/i.test(
      raw
    );
  if (looksLikeUrl) {
    const bnMatch =
      raw.match(/\/lead-details\/(\d{6,24})/i) ||
      raw.match(/\/copy-trading\/private\/(\d{6,24})/i) ||
      raw.match(/[?&](?:leadPortfolioId|portfolioId)=(\d{6,24})/i);
    if (bnMatch?.[1]) {
      return {
        raw,
        queryType: 'URL',
        searchTerm: bnMatch[1],
        resolvedExchange: 'BINANCE',
        isDirectId: true,
        isNumericId: true,
      };
    }
    const okxMatch =
      raw.match(/\/copy-trading\/(?:account|private)\/([0-9a-zA-Z_-]{8,32})/i) ||
      raw.match(/[?&]uniqueCode=([0-9a-zA-Z_-]{8,32})/i);
    if (okxMatch?.[1]) {
      return {
        raw,
        queryType: 'URL',
        searchTerm: okxMatch[1],
        resolvedExchange: 'OKX',
        isDirectId: true,
        isNumericId: /^\d+$/.test(okxMatch[1]),
      };
    }
  }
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
        ? { resolvedExchange: 'BINANCE' }
        : hintsOkx && !hintsBinance
          ? { resolvedExchange: 'OKX' }
          : {}),
      isDirectId: true,
      isNumericId: true,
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
      isDirectId: true,
      isNumericId: false,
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
      isDirectId: true,
      isNumericId,
    };
  }
  const normalizedTerm = raw.startsWith('@') && raw.length > 1 ? raw.slice(1).trim() : raw;
  return { raw, queryType: 'KEYWORD', searchTerm: normalizedTerm || raw, isDirectId: false, isNumericId: false };
}

// ============================================================================
// OKX 拉取逻辑
// ============================================================================
function analyzeOkxPnlRatios(pnlRatios) {
  if (!Array.isArray(pnlRatios) || pnlRatios.length === 0) {
    return { maxDrawdown: 0, roi7d: undefined, roi30d: undefined, sharpeRatio: null };
  }
  const pts = pnlRatios
    .map((p) => ({
      ts: parseNum(p?.beginTs ?? p?.ts, 0),
      ratio: parseNum(p?.pnlRatio, 0),
    }))
    .filter((p) => p.ts > 0)
    .sort((a, b) => a.ts - b.ts);
  if (pts.length === 0) {
    return { maxDrawdown: 0, roi7d: undefined, roi30d: undefined, sharpeRatio: null };
  }
  let peakNav = 1;
  let maxDd = 0;
  const dailyRets = [];
  let prevNav = 1;
  for (let i = 0; i < pts.length; i++) {
    const nav = Math.max(0.01, 1 + pts[i].ratio);
    if (nav > peakNav) peakNav = nav;
    const dd = peakNav > 0 ? ((peakNav - nav) / peakNav) * 100 : 0;
    if (dd > maxDd) maxDd = dd;
    if (i > 0 && prevNav > 0) dailyRets.push((nav - prevNav) / prevNav);
    prevNav = nav;
  }
  const latest = pts[pts.length - 1];
  const calcWindow = (days) => {
    const cutoff = latest.ts - days * 24 * 3600 * 1000;
    let base = pts[0];
    for (const pt of pts) {
      if (pt.ts <= cutoff) base = pt;
      else break;
    }
    const baseNav = 1 + base.ratio;
    const endNav = 1 + latest.ratio;
    return baseNav > 0 ? round2(((endNav / baseNav) - 1) * 100) : round2(latest.ratio * 100);
  };
  let sharpeRatio = null;
  if (dailyRets.length >= 5) {
    const mean = dailyRets.reduce((a, b) => a + b, 0) / dailyRets.length;
    const variance =
      dailyRets.reduce((s, r) => s + Math.pow(r - mean, 2), 0) / (dailyRets.length - 1);
    const std = Math.sqrt(variance);
    if (std > 1e-8) sharpeRatio = round2((mean / std) * Math.sqrt(365));
  }
  return {
    maxDrawdown: round2(Math.max(0, Math.min(100, maxDd))),
    roi7d: pts.length >= 2 ? calcWindow(7) : undefined,
    roi30d: pts.length >= 2 ? calcWindow(30) : undefined,
    sharpeRatio,
  };
}

function mapOkxItem(item, period) {
  const traderId = String(item?.uniqueCode || item?.traderId || item?.id || '').trim();
  if (!traderId) return null;
  const nickname = String(item.nickName || item.nickname || `OKX_${traderId.slice(0, 6)}`).trim();
  const avatar = String(item.portLink || item.avatar || '').trim();
  const curve = analyzeOkxPnlRatios(item.pnlRatios);
  const rawRoi = parseNum(item.pnlRatio, 0) * 100;
  const periodRoi = round2(
    period === '7D' ? curve.roi7d ?? rawRoi : period === '30D' ? curve.roi30d ?? rawRoi : rawRoi
  );
  const winRate = normalizeBoundedPercent(item.winRatio ?? item.winRate ?? 0);
  const maxDrawdown =
    curve.maxDrawdown > 0 ? curve.maxDrawdown : normalizeBoundedPercent(item.maxDrawdown ?? 0);
  const aum = round2(parseNum(item.aum, 0));
  const leadDays = Math.max(0, Math.floor(parseNum(item.leadDays, 0)));
  const copyTraderNum = Math.max(0, Math.floor(parseNum(item.copyTraderNum, 0)));
  const maxCopyTraderNum = Math.max(0, Math.floor(parseNum(item.maxCopyTraderNum, 0)));
  const isFull = maxCopyTraderNum > 0 && copyTraderNum >= maxCopyTraderNum;
  const isPositionPublic =
    item.posShow === undefined ? true : item.posShow === true || item.posShow === 'true';
  const copyTraderPnl = parseNullableNum(item.curCopyTraderPnl ?? item.copyTraderPnl);
  const sharpeRatio = curve.sharpeRatio;
  const calmarRatio = maxDrawdown > 0 ? round2(periodRoi / maxDrawdown) : null;
  const scoutScore = computeScoutScore({
    periodRoi,
    winRate,
    maxDrawdown,
    leadDays,
    isPositionPublic,
    copyTraderPnl,
    sharpeRatio,
  });
  const { aiTags, aiSummary } = buildAiProfile({
    periodRoi,
    winRate,
    maxDrawdown,
    leadDays,
    copyTraderPnl,
  });

  return {
    exchange: 'OKX',
    traderId,
    nickname,
    avatar,
    period,
    periodRoi,
    ...(curve.roi7d !== undefined ? { roi7d: curve.roi7d } : {}),
    ...(curve.roi30d !== undefined ? { roi30d: curve.roi30d } : {}),
    winRate,
    maxDrawdown,
    aum,
    leadDays,
    isFull,
    isPositionPublic,
    scoutScore,
    copyTraderCount: copyTraderNum,
    maxCopyTraderCount: maxCopyTraderNum,
    copyTraderPnl: copyTraderPnl !== null ? round2(copyTraderPnl) : null,
    sharpeRatio,
    calmarRatio,
    leadTraderEquity: null,
    aiTags,
    aiSummary,
  };
}

async function fetchOkxLeaderboard(period = '30D', sortBy = 'scoutScore', keyword = '') {
  const dataRangeMap = { '7D': '7d', '30D': '30d', '90D': '90d', '180D': '180d' };
  const sortMap = {
    periodRoi: 'pnl_ratio',
    roi7d: 'pnl_ratio',
    roi30d: 'pnl_ratio',
    winRate: 'win_ratio',
    aum: 'aum',
    copyTraderPnl: 'pnl',
    scoutScore: 'overview',
  };
  const dataRange = dataRangeMap[period] || '30d';
  const sortType = sortMap[sortBy] || 'overview';
  const results = [];

  for (const page of [1, 2]) {
    const qs = new URLSearchParams({
      instType: 'SWAP',
      sortType,
      dataRange,
      page: String(page),
      limit: String(OKX_PAGE_LIMIT),
    });
    if (keyword) qs.set('nickName', keyword);
    const url = `https://www.okx.com/api/v5/copytrading/public-lead-traders?${qs.toString()}`;
    const res = await fetchJsonWithTimeout(url, { method: 'GET', headers: OKX_PUBLIC_HEADERS });
    if (!res.ok || !res.data || (res.data.code !== '0' && res.data.code !== 0)) {
      if (page === 1) {
        throw new Error(`OKX 接口异常 (${res.data?.msg || `HTTP ${res.status}`})`);
      }
      break;
    }
    const first = Array.isArray(res.data?.data) ? res.data.data[0] : null;
    const ranks = Array.isArray(first?.ranks)
      ? first.ranks
      : Array.isArray(res.data?.data)
        ? res.data.data
        : [];
    for (const item of ranks) {
      const mapped = mapOkxItem(item, period);
      if (mapped) results.push(mapped);
    }
    if (ranks.length < OKX_PAGE_LIMIT) break;
    await sleep(220);
  }
  return results;
}

async function fetchOkxTraderDirect(uniqueCode, period = '30D') {
  const lastDaysMap = { '7D': '1', '30D': '2', '90D': '3', '180D': '4' };
  const lastDays = lastDaysMap[period] || '2';
  const statsUrl = `https://www.okx.com/api/v5/copytrading/public-stats?instType=SWAP&uniqueCode=${encodeURIComponent(uniqueCode)}&lastDays=${lastDays}`;
  const pnlUrl = `https://www.okx.com/api/v5/copytrading/public-pnl?instType=SWAP&uniqueCode=${encodeURIComponent(uniqueCode)}&lastDays=${lastDays}`;
  const [statsRes, pnlRes] = await Promise.all([
    fetchJsonWithTimeout(statsUrl, { method: 'GET', headers: OKX_PUBLIC_HEADERS }, 6000).catch(() => null),
    fetchJsonWithTimeout(pnlUrl, { method: 'GET', headers: OKX_PUBLIC_HEADERS }, 6000).catch(() => null),
  ]);
  const statObj =
    statsRes?.ok && (statsRes.data?.code === '0' || statsRes.data?.code === 0)
      ? statsRes.data?.data?.[0]
      : null;
  const pnlCurve =
    pnlRes?.ok && (pnlRes.data?.code === '0' || pnlRes.data?.code === 0)
      ? pnlRes.data?.data || []
      : [];
  if (!statObj && pnlCurve.length === 0) return null;

  const curve = analyzeOkxPnlRatios(pnlCurve);
  const latestRoi =
    pnlCurve.length > 0 ? round2(parseNum(pnlCurve[pnlCurve.length - 1]?.pnlRatio, 0) * 100) : 0;
  const periodRoi = period === '7D' ? curve.roi7d ?? latestRoi : period === '30D' ? curve.roi30d ?? latestRoi : latestRoi;
  const winRate = normalizeBoundedPercent(statObj?.winRatio ?? 0);
  const maxDrawdown = curve.maxDrawdown;
  const copyTraderPnl = parseNullableNum(statObj?.curCopyTraderPnl);
  const investAmt = parseNullableNum(statObj?.investAmt);
  const aum = investAmt !== null && investAmt > 0 ? round2(investAmt) : 0;
  const leadDays =
    Math.max(0, Math.floor(parseNum(statObj?.profitDays, 0))) +
    Math.max(0, Math.floor(parseNum(statObj?.lossDays, 0)));
  const calmarRatio = maxDrawdown > 0 ? round2(periodRoi / maxDrawdown) : null;
  const scoutScore = computeScoutScore({
    periodRoi,
    winRate,
    maxDrawdown,
    leadDays,
    isPositionPublic: true,
    copyTraderPnl,
    sharpeRatio: curve.sharpeRatio,
  });
  const { aiTags, aiSummary } = buildAiProfile({
    periodRoi,
    winRate,
    maxDrawdown,
    leadDays,
    copyTraderPnl,
  });

  return {
    exchange: 'OKX',
    traderId: uniqueCode,
    nickname: `OKX_${uniqueCode.slice(0, 8)}`,
    avatar: '',
    period,
    periodRoi,
    ...(curve.roi7d !== undefined ? { roi7d: curve.roi7d } : {}),
    ...(curve.roi30d !== undefined ? { roi30d: curve.roi30d } : {}),
    winRate,
    maxDrawdown,
    aum,
    leadDays,
    isFull: false,
    isPositionPublic: true,
    scoutScore,
    copyTraderPnl: copyTraderPnl !== null ? round2(copyTraderPnl) : null,
    sharpeRatio: curve.sharpeRatio,
    calmarRatio,
    leadTraderEquity: aum > 0 ? aum : null,
    aiTags,
    aiSummary,
  };
}

// ============================================================================
// Binance 拉取逻辑（单车道硬限流 + 90801003 退避）
// ============================================================================
function mapBinanceItem(item, period, detail = null) {
  const traderId = String(item?.leadPortfolioId || item?.portfolioId || item?.id || '').trim();
  if (!traderId) return null;
  const nickname = String(item.nickname || detail?.nickname || `BN_${traderId.slice(-6)}`).trim();
  const avatar = String(item.avatarUrl || item.avatar || detail?.avatarUrl || '').trim();
  const periodRoi = round2(parseNum(item.roi, 0));
  const winRate = normalizeBoundedPercent(item.winRate ?? item.winRatio ?? 0);
  const maxDrawdown = normalizeBoundedPercent(item.mdd ?? item.maxDrawdown ?? 0);
  const aum = round2(parseNum(item.aum ?? detail?.aumAmount, 0));
  let leadDays = Math.floor(parseNum(item.leadDays, -1));
  if (leadDays < 0) {
    const startTs = parseNum(item.startTime ?? item.createTime ?? detail?.startTime, 0);
    leadDays =
      startTs > 0 ? Math.max(0, Math.floor((Date.now() - startTs) / (24 * 3600 * 1000))) : 0;
  }
  const copyTraderCount = Math.max(0, Math.floor(parseNum(item.currentCopyCount ?? detail?.currentCopyCount, 0)));
  const maxCopyTraderCount = Math.max(0, Math.floor(parseNum(item.maxCopyCount ?? detail?.maxCopyCount, 0)));
  const isFull =
    item.isFull === true ||
    (maxCopyTraderCount > 0 && copyTraderCount >= maxCopyTraderCount);
  const portfolioType = String(item.portfolioType || detail?.portfolioType || '').toUpperCase();
  const explicitShow = item.positionShow ?? detail?.positionShow;
  const isPositionPublic =
    portfolioType === 'PRIVATE'
      ? false
      : explicitShow !== undefined && explicitShow !== null
        ? Boolean(explicitShow === true || explicitShow === 1 || explicitShow === 'true')
        : portfolioType === 'PUBLIC';
  const copyTraderPnl = parseNullableNum(item.copierPnl ?? detail?.copierPnl);
  const sharpeRatio = parseNullableNum(item.sharpRatio ?? item.sharpeRatio ?? detail?.sharpRatio);
  const calmarRatio = maxDrawdown > 0 ? round2(periodRoi / maxDrawdown) : null;
  const leadTraderEquity = parseNullableNum(item.marginBalance ?? detail?.leadTraderEquity);
  const scoutScore = computeScoutScore({
    periodRoi,
    winRate,
    maxDrawdown,
    leadDays,
    isPositionPublic,
    copyTraderPnl,
    sharpeRatio,
  });
  const { aiTags, aiSummary } = buildAiProfile({
    periodRoi,
    winRate,
    maxDrawdown,
    leadDays,
    copyTraderPnl,
  });

  return {
    exchange: 'BINANCE',
    traderId,
    nickname,
    avatar,
    period,
    periodRoi,
    ...(period === '7D' ? { roi7d: periodRoi } : {}),
    ...(period === '30D' ? { roi30d: periodRoi } : {}),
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
    sharpeRatio: sharpeRatio !== null ? round2(sharpeRatio) : null,
    calmarRatio,
    leadTraderEquity: leadTraderEquity !== null && leadTraderEquity > 0 ? round2(leadTraderEquity) : null,
    aiTags,
    aiSummary,
  };
}

async function fetchBinanceLeaderboard(period = '30D', sortBy = 'scoutScore', keyword = '') {
  const sortMap = {
    periodRoi: 'ROI',
    roi7d: 'ROI',
    roi30d: 'ROI',
    winRate: 'WIN_RATE',
    aum: 'AUM',
    maxDrawdown: 'MDD',
    sharpeRatio: 'SHARP_RATIO',
    copyTraderPnl: 'COPIER_PNL',
    scoutScore: 'ROI',
  };
  const dataType = sortMap[sortBy] || 'ROI';
  const isKeyword = Boolean(keyword);
  const effectiveRange = isKeyword ? (period === '180D' ? '180D' : '90D') : period;

  await acquireBinanceThrottleSlot();
  const res = await fetchJsonWithTimeout(
    'https://www.binance.com/bapi/futures/v1/friendly/future/copy-trade/home-page/query-list',
    {
      method: 'POST',
      headers: BINANCE_PUBLIC_HEADERS,
      body: JSON.stringify({
        pageNumber: 1,
        pageSize: 30,
        timeRange: effectiveRange,
        dataType,
        favoriteOnly: false,
        hideFull: false,
        portfolioType: 'ALL',
        ...(isKeyword ? { nickname: keyword } : {}),
      }),
    }
  );

  if (isBinanceRateLimit(res.status, res.data, res.rawText)) {
    const cd = triggerBinanceCooldown();
    const err = new Error('币安触发 90801003 频率限制，已自动冷却');
    err.isRateLimit = true;
    err.remainingMs = cd.remainingMs;
    throw err;
  }

  if (!res.ok || !res.data || (res.data.code !== '000000' && res.data.success !== true)) {
    throw new Error(`币安接口返回异常 (HTTP ${res.status}, code=${res.data?.code ?? 'ERR'})`);
  }

  resetBinanceCooldown();
  const list = Array.isArray(res.data?.data?.list)
    ? res.data.data.list
    : Array.isArray(res.data?.data)
      ? res.data.data
      : [];
  return list.map((item) => mapBinanceItem(item, period)).filter(Boolean);
}

async function fetchBinanceTraderDirect(portfolioId, period = '30D') {
  const cachedDetail = binanceDetailCache.get(portfolioId);
  let detail = cachedDetail && cachedDetail.expiresAt > Date.now() ? cachedDetail : null;

  if (!detail) {
    await acquireBinanceThrottleSlot();
    const detailRes = await fetchJsonWithTimeout(
      `https://www.binance.com/bapi/futures/v1/friendly/future/copy-trade/lead-portfolio/detail?portfolioId=${encodeURIComponent(portfolioId)}`,
      {
        method: 'GET',
        headers: {
          ...BINANCE_PUBLIC_HEADERS,
          Referer: `https://www.binance.com/zh-CN/copy-trading/lead-details/${encodeURIComponent(portfolioId)}`,
        },
      },
      6000
    );
    if (isBinanceRateLimit(detailRes.status, detailRes.data, detailRes.rawText)) {
      const cd = triggerBinanceCooldown();
      const err = new Error('币安触发 90801003 频率限制，已自动冷却');
      err.isRateLimit = true;
      err.remainingMs = cd.remainingMs;
      throw err;
    }
    if (!detailRes.ok || !detailRes.data || (detailRes.data.code !== '000000' && detailRes.data.success !== true)) {
      return null;
    }
    resetBinanceCooldown();
    detail = {
      ...(detailRes.data.data || {}),
      expiresAt: Date.now() + CACHE_TTL_MS,
    };
    binanceDetailCache.set(portfolioId, detail);
  }

  let perf = null;
  if (!getBinanceCooldownState().active) {
    try {
      await acquireBinanceThrottleSlot();
      const perfRes = await fetchJsonWithTimeout(
        `https://www.binance.com/bapi/futures/v1/public/future/copy-trade/lead-portfolio/performance?portfolioId=${encodeURIComponent(portfolioId)}&timeRange=${encodeURIComponent(period)}`,
        { method: 'GET', headers: BINANCE_PUBLIC_HEADERS },
        6000
      );
      if (isBinanceRateLimit(perfRes.status, perfRes.data, perfRes.rawText)) {
        triggerBinanceCooldown();
      } else if (perfRes.ok && perfRes.data?.code === '000000' && perfRes.data?.data) {
        resetBinanceCooldown();
        perf = perfRes.data.data;
      }
    } catch {
      // performance 失败不阻断详情卡片
    }
  }

  return mapBinanceItem(
    {
      leadPortfolioId: portfolioId,
      nickname: detail.nickname,
      avatarUrl: detail.avatarUrl,
      roi: perf?.roi ?? 0,
      winRate: perf?.winRate ?? 0,
      mdd: perf?.mdd ?? 0,
      aum: detail.aumAmount ?? 0,
      startTime: detail.startTime,
      currentCopyCount: detail.currentCopyCount,
      maxCopyCount: detail.maxCopyCount,
      positionShow: detail.positionShow,
      portfolioType: detail.portfolioType,
      copierPnl: perf?.copierPnl ?? detail.copierPnl,
      sharpRatio: perf?.sharpRatio ?? detail.sharpRatio,
      marginBalance: detail.marginBalance,
    },
    period,
    detail
  );
}

// ============================================================================
// 定时预热引擎（每 5 分钟串行拉取 OKX + Binance 7D/30D/90D）
// ============================================================================
async function getOrFetchBoard(exchange, period, sortBy = 'scoutScore', forceRefresh = false) {
  const cacheMap = exchange === 'OKX' ? okxBoardCache : binanceBoardCache;
  const key = `${period}:${sortBy}`;
  const cached = cacheMap.get(key);
  const now = Date.now();
  if (!forceRefresh && cached && cached.expiresAt > now && cached.traders.length > 0) {
    return { traders: cached.traders, fromCache: true, fetchedAt: cached.fetchedAt };
  }

  const inflightKey = `board:${exchange}:${key}`;
  if (!forceRefresh && inflightRequests.has(inflightKey)) {
    return inflightRequests.get(inflightKey);
  }

  const promise = (async () => {
    try {
      const traders =
        exchange === 'OKX'
          ? await fetchOkxLeaderboard(period, sortBy)
          : await fetchBinanceLeaderboard(period, sortBy);
      if (traders.length > 0) {
        const ts = Date.now();
        cacheMap.set(key, { traders, fetchedAt: ts, expiresAt: ts + CACHE_TTL_MS });
        lastWarmUpdatedAt = ts;
      }
      return { traders, fromCache: false, fetchedAt: Date.now() };
    } catch (err) {
      if (cached && cached.traders.length > 0) {
        return {
          traders: cached.traders,
          fromCache: true,
          fetchedAt: cached.fetchedAt,
          rateLimited: Boolean(err?.isRateLimit),
          error: err?.message,
        };
      }
      throw err;
    } finally {
      inflightRequests.delete(inflightKey);
    }
  })();

  inflightRequests.set(inflightKey, promise);
  return promise;
}

async function runWarmupCycle() {
  if (warmInProgress) return;
  warmInProgress = true;
  const periods = ['30D', '7D', '90D'];
  console.log(`[Relay] 开始定时预热榜单缓存 (${periods.join('/')})...`);

  try {
    for (const p of periods) {
      try {
        const r = await getOrFetchBoard('OKX', p, 'scoutScore', true);
        console.log(`[Relay] OKX ${p} 预热完成：${r.traders.length} 条`);
      } catch (err) {
        console.warn(`[Relay] OKX ${p} 预热失败：${err?.message || err}`);
      }
      await sleep(500);
    }

    for (const p of periods) {
      if (getBinanceCooldownState().active) {
        console.warn(`[Relay] 币安处于冷却期，跳过本轮 ${p} 预热`);
        break;
      }
      try {
        const r = await getOrFetchBoard('BINANCE', p, 'scoutScore', true);
        console.log(`[Relay] BINANCE ${p} 预热完成：${r.traders.length} 条`);
      } catch (err) {
        console.warn(`[Relay] BINANCE ${p} 预热失败：${err?.message || err}`);
        if (err?.isRateLimit) break;
      }
    }
    lastWarmUpdatedAt = Date.now();
  } finally {
    warmInProgress = false;
  }
}

function collectAllCachedTraders(exchangeFilter = 'ALL') {
  const map = new Map();
  const addFrom = (cache) => {
    for (const entry of cache.values()) {
      for (const t of entry.traders) {
        const k = `${t.exchange}:${t.traderId.toLowerCase()}`;
        if (!map.has(k)) map.set(k, t);
      }
    }
  };
  if (exchangeFilter === 'ALL' || exchangeFilter === 'OKX') addFrom(okxBoardCache);
  if (exchangeFilter === 'ALL' || exchangeFilter === 'BINANCE') addFrom(binanceBoardCache);
  return Array.from(map.values());
}

function sortTraders(list, sortBy = 'scoutScore') {
  return [...list].sort((a, b) => {
    switch (sortBy) {
      case 'periodRoi':
        return (b.periodRoi ?? -Infinity) - (a.periodRoi ?? -Infinity);
      case 'winRate':
        return b.winRate - a.winRate;
      case 'aum':
        return b.aum - a.aum;
      case 'maxDrawdown':
        return a.maxDrawdown - b.maxDrawdown;
      case 'leadDays':
        return b.leadDays - a.leadDays;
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
}

// ============================================================================
// HTTP 接口处理 (CORS + Token 鉴权 + 3 大极简路由)
// ============================================================================
function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, x-relay-token',
  });
  res.end(JSON.stringify(data));
}

function checkAuth(req) {
  if (!RELAY_TOKEN) return true;
  const headerToken = String(req.headers['x-relay-token'] || '').trim();
  return headerToken === RELAY_TOKEN;
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, x-relay-token',
    });
    res.end();
    return;
  }

  const reqUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
  const pathname = reqUrl.pathname;

  if (!checkAuth(req)) {
    sendJson(res, 401, {
      success: false,
      error: 'Access Token 无效或缺失 (请核对 x-relay-token)',
    });
    return;
  }

  // 1. GET /health
  if (req.method === 'GET' && pathname === '/health') {
    let okxCount = 0;
    let binanceCount = 0;
    for (const e of okxBoardCache.values()) okxCount += e.traders.length;
    for (const e of binanceBoardCache.values()) binanceCount += e.traders.length;
    const totalUnique = collectAllCachedTraders('ALL').length;
    sendJson(res, 200, {
      success: true,
      status: 'ok',
      service: 'savior-lead-trader-relay',
      lastUpdatedAt: lastWarmUpdatedAt,
      cachedCount: totalUnique,
      boardEntries: okxBoardCache.size + binanceBoardCache.size,
      exchanges: {
        OKX: { entries: okxBoardCache.size, rows: okxCount },
        BINANCE: { entries: binanceBoardCache.size, rows: binanceCount },
      },
      binanceCooldown: getBinanceCooldownState(),
      warming: warmInProgress,
      uptimeSec: Math.floor(process.uptime()),
    });
    return;
  }

  // 2. GET /api/relay/traders
  if (req.method === 'GET' && pathname === '/api/relay/traders') {
    try {
      const rawEx = String(reqUrl.searchParams.get('exchange') || 'ALL').trim().toUpperCase();
      const exchange = rawEx === 'OKX' || rawEx === 'BINANCE' ? rawEx : 'ALL';
      const rawPeriod = String(reqUrl.searchParams.get('period') || '30D').trim().toUpperCase();
      const period = ['7D', '30D', '90D', '180D'].includes(rawPeriod) ? rawPeriod : '30D';
      const sortBy = String(reqUrl.searchParams.get('sortBy') || 'scoutScore').trim();
      const forceRefresh =
        reqUrl.searchParams.get('forceRefresh') === 'true' ||
        reqUrl.searchParams.get('forceRefresh') === '1';

      const fromCache = { OKX: false, BINANCE: false };
      const exchangeErrors = {};
      const merged = [];

      const tasks = [];
      if (exchange === 'ALL' || exchange === 'OKX') {
        tasks.push(
          getOrFetchBoard('OKX', period, 'scoutScore', forceRefresh)
            .then((r) => {
              fromCache.OKX = r.fromCache;
              merged.push(...r.traders);
            })
            .catch((e) => {
              exchangeErrors.OKX = e?.message || 'OKX 榜单拉取失败';
            })
        );
      }
      if (exchange === 'ALL' || exchange === 'BINANCE') {
        tasks.push(
          getOrFetchBoard('BINANCE', period, 'scoutScore', forceRefresh)
            .then((r) => {
              fromCache.BINANCE = r.fromCache;
              merged.push(...r.traders);
              if (r.rateLimited) {
                exchangeErrors.BINANCE = r.error || '币安触发 90801003 冷却中（展示中转缓存）';
              }
            })
            .catch((e) => {
              exchangeErrors.BINANCE = e?.message || '币安榜单拉取失败';
            })
        );
      }

      await Promise.all(tasks);
      const sorted = sortTraders(merged, sortBy);
      const cd = getBinanceCooldownState();

      sendJson(res, 200, {
        success: sorted.length > 0 || Object.keys(exchangeErrors).length === 0,
        traders: sorted,
        total: sorted.length,
        fromCache,
        exchangeErrors,
        ...(cd.active && (exchange === 'ALL' || exchange === 'BINANCE')
          ? { binanceCooldown: cd }
          : {}),
        cacheUpdatedAt: lastWarmUpdatedAt,
      });
    } catch (err) {
      sendJson(res, 500, {
        success: false,
        traders: [],
        total: 0,
        error: err?.message || '中转榜单服务异常',
      });
    }
    return;
  }

  // 3. GET /api/relay/search
  if (req.method === 'GET' && pathname === '/api/relay/search') {
    try {
      const rawEx = String(reqUrl.searchParams.get('exchange') || 'ALL').trim().toUpperCase();
      const requestedEx = rawEx === 'OKX' || rawEx === 'BINANCE' ? rawEx : 'ALL';
      const rawPeriod = String(reqUrl.searchParams.get('period') || '30D').trim().toUpperCase();
      const period = ['7D', '30D', '90D', '180D'].includes(rawPeriod) ? rawPeriod : '30D';
      const sortBy = String(reqUrl.searchParams.get('sortBy') || 'scoutScore').trim();
      const rawKeyword = String(reqUrl.searchParams.get('keyword') || '').trim();
      const forceRefresh =
        reqUrl.searchParams.get('forceRefresh') === 'true' ||
        reqUrl.searchParams.get('forceRefresh') === '1';

      const parsed = parseSearchInput(rawKeyword);
      const effectiveEx =
        parsed.queryType === 'URL' && parsed.resolvedExchange
          ? parsed.resolvedExchange
          : requestedEx;
      const termLower = parsed.searchTerm.toLowerCase();

      if (parsed.queryType === 'NONE') {
        reqUrl.searchParams.set('exchange', effectiveEx);
        const cacheUrl = new URL(reqUrl.toString());
        cacheUrl.pathname = '/api/relay/traders';
        const merged = [];
        const fromCache = { OKX: false, BINANCE: false };
        const exchangeErrors = {};
        if (effectiveEx === 'ALL' || effectiveEx === 'OKX') {
          await getOrFetchBoard('OKX', period, 'scoutScore', forceRefresh)
            .then((r) => {
              fromCache.OKX = r.fromCache;
              merged.push(...r.traders);
            })
            .catch((e) => {
              exchangeErrors.OKX = e?.message || 'OKX 榜单失败';
            });
        }
        if (effectiveEx === 'ALL' || effectiveEx === 'BINANCE') {
          await getOrFetchBoard('BINANCE', period, 'scoutScore', forceRefresh)
            .then((r) => {
              fromCache.BINANCE = r.fromCache;
              merged.push(...r.traders);
            })
            .catch((e) => {
              exchangeErrors.BINANCE = e?.message || '币安榜单失败';
            });
        }
        const sorted = sortTraders(merged, sortBy);
        sendJson(res, 200, {
          success: sorted.length > 0 || Object.keys(exchangeErrors).length === 0,
          traders: sorted,
          total: sorted.length,
          fromCache,
          exchangeErrors,
          cacheUpdatedAt: lastWarmUpdatedAt,
        });
        return;
      }

      const sKey = `${effectiveEx}:${period}:${termLower}`;
      const cachedSearch = searchCache.get(sKey);
      if (!forceRefresh && cachedSearch && cachedSearch.expiresAt > Date.now()) {
        sendJson(res, 200, {
          ...cachedSearch.result,
          traders: sortTraders(cachedSearch.result.traders, sortBy),
          fromCache: { OKX: true, BINANCE: true },
        });
        return;
      }

      // 优先查内存预热缓存
      const pool = collectAllCachedTraders(effectiveEx);
      const memoryHits = pool.filter(
        (t) =>
          t.traderId.toLowerCase().includes(termLower) ||
          t.nickname.toLowerCase().includes(termLower)
      );

      const mergedMap = new Map();
      if (!forceRefresh) {
        for (const t of memoryHits) {
          mergedMap.set(`${t.exchange}:${t.traderId.toLowerCase()}`, t);
        }
      }

      const fromCache = { OKX: memoryHits.length > 0, BINANCE: memoryHits.length > 0 };
      const exchangeErrors = {};

      const hasExactMemoryMatch = Array.from(mergedMap.values()).some(
        (t) =>
          t.traderId.toLowerCase() === termLower ||
          t.nickname.toLowerCase() === termLower
      );
      const needsRemoteQuery =
        forceRefresh ||
        mergedMap.size === 0 ||
        (parsed.isDirectId && !hasExactMemoryMatch) ||
        (!parsed.isDirectId && !hasExactMemoryMatch);

      if (needsRemoteQuery) {
        const tasks = [];
        if (parsed.isDirectId) {
          if (
            (effectiveEx === 'ALL' || effectiveEx === 'BINANCE') &&
            parsed.isNumericId &&
            (!parsed.resolvedExchange || parsed.resolvedExchange === 'BINANCE')
          ) {
            tasks.push(
              fetchBinanceTraderDirect(parsed.searchTerm, period)
                .then((found) => {
                  if (found) {
                    mergedMap.set(`${found.exchange}:${found.traderId.toLowerCase()}`, found);
                    fromCache.BINANCE = false;
                  }
                })
                .catch((e) => {
                  exchangeErrors.BINANCE = e?.message || '币安单人详情直查失败';
                })
            );
          }
          if (
            (effectiveEx === 'ALL' || effectiveEx === 'OKX') &&
            (!parsed.resolvedExchange || parsed.resolvedExchange === 'OKX')
          ) {
            tasks.push(
              fetchOkxTraderDirect(parsed.searchTerm, period)
                .then((found) => {
                  if (found) {
                    mergedMap.set(`${found.exchange}:${found.traderId.toLowerCase()}`, found);
                    fromCache.OKX = false;
                  }
                })
                .catch((e) => {
                  exchangeErrors.OKX = e?.message || 'OKX 单人详情直查失败';
                })
            );
          }
        } else {
          if (effectiveEx === 'ALL' || effectiveEx === 'OKX') {
            tasks.push(
              fetchOkxLeaderboard(period, 'scoutScore', parsed.searchTerm)
                .then((rows) => {
                  fromCache.OKX = false;
                  for (const t of rows) {
                    if (
                      t.nickname.toLowerCase().includes(termLower) ||
                      t.traderId.toLowerCase().includes(termLower)
                    ) {
                      mergedMap.set(`${t.exchange}:${t.traderId.toLowerCase()}`, t);
                    }
                  }
                })
                .catch((e) => {
                  exchangeErrors.OKX = e?.message || 'OKX 关键词检索失败';
                })
            );
          }
          if (effectiveEx === 'ALL' || effectiveEx === 'BINANCE') {
            tasks.push(
              fetchBinanceLeaderboard(period, 'scoutScore', parsed.searchTerm)
                .then((rows) => {
                  fromCache.BINANCE = false;
                  for (const t of rows) {
                    if (
                      t.nickname.toLowerCase().includes(termLower) ||
                      t.traderId.toLowerCase().includes(termLower)
                    ) {
                      mergedMap.set(`${t.exchange}:${t.traderId.toLowerCase()}`, t);
                    }
                  }
                })
                .catch((e) => {
                  exchangeErrors.BINANCE = e?.message || '币安关键词检索失败';
                })
            );
          }
        }
        await Promise.all(tasks);
      }

      const finalTraders = sortTraders(Array.from(mergedMap.values()), sortBy);
      const cd = getBinanceCooldownState();
      const payload = {
        success: finalTraders.length > 0 || Object.keys(exchangeErrors).length === 0,
        traders: finalTraders,
        total: finalTraders.length,
        fromCache,
        exchangeErrors,
        ...(cd.active && (effectiveEx === 'ALL' || effectiveEx === 'BINANCE')
          ? { binanceCooldown: cd }
          : {}),
        searchMeta: {
          isActiveSearch: true,
          queryType: parsed.queryType,
          rawQuery: rawKeyword,
          ...(parsed.isDirectId ? { resolvedId: parsed.searchTerm } : {}),
          ...(parsed.resolvedExchange ? { resolvedExchange: parsed.resolvedExchange } : {}),
          bypassedFilters: true,
        },
        cacheUpdatedAt: lastWarmUpdatedAt,
      };

      if (finalTraders.length > 0 && Object.keys(exchangeErrors).length === 0) {
        searchCache.set(sKey, {
          result: payload,
          fetchedAt: Date.now(),
          expiresAt: Date.now() + CACHE_TTL_MS,
        });
      }
      sendJson(res, 200, payload);
    } catch (err) {
      sendJson(res, 500, {
        success: false,
        traders: [],
        total: 0,
        error: err?.message || '中转检索服务异常',
      });
    }
    return;
  }

  sendJson(res, 404, { success: false, error: '未找到接口路径，可用路径：/health, /api/relay/traders, /api/relay/search' });
});

server.listen(PORT, HOST, () => {
  console.log(`🌐 Commercial Relay Server 已启动: http://${HOST}:${PORT}`);
  console.log(`🔐 Token 鉴权状态: ${RELAY_TOKEN ? '已开启 (需请求头 x-relay-token)' : '未设置 (开放模式)'}`);
  setTimeout(() => {
    void runWarmupCycle();
  }, 400);
  setInterval(() => {
    void runWarmupCycle();
  }, WARM_INTERVAL_MS);
});
