/**
 * 🔍 [OKX Follower Private Plaintext Resolver]
 * services/okxFollowerPlaintextResolver.ts
 *
 * 当欧易小号触发 59263（普通跟单受限）且带单员开启合约隐私保护（ecotrade 返回 instId: ""）时，
 * 通过小号自身账号权限不受带单员隐私限制的 5 维私有数据源还原明文标的、真实开仓均价、张数/币数与真实开仓时间：
 * 1) 私有 WS 实时缓存：balance_and_position (posData) / orders / fills / positions
 * 2) 私有成交明细：GET /api/v5/trade/fills & /api/v5/trade/fills-history
 * 3) 私有订单历史/挂单：GET /api/v5/trade/orders-history & orders-pending & orders-history-archive
 * 4) 账户账单流水：GET /api/v5/account/bills & bills-archive
 * 5) 历史仓位/历史跟单：GET /api/v5/account/positions-history & /api/v5/copytrading/subpositions-history
 */

import { privateHttpRequest, registerOkxRawWsTap } from './scoutPrivateWsManager';

const OKX_1000_BASES = new Set(['PEPE', 'SHIB', 'BONK', 'FLOKI', 'LUNC', 'RATS', 'SATS', 'XEC']);
const SWAP_TICKERS_TTL_MS = 1_500;
const PRIVATE_REST_CACHE_TTL_MS = 4_500;
const ARCHIVE_PROBE_TTL_MS = 30_000;
const POS_HISTORY_TTL_MS = 10_000;
const COPY_SUB_HISTORY_TTL_MS = 15_000;
const COPY_SUB_59263_COOLDOWN_MS = 60_000;

export type PlaintextSourceTag =
  | 'OKX_WS_POSDATA'
  | 'OKX_TRADE_FILLS'
  | 'OKX_ORDERS_HISTORY'
  | 'OKX_ACCOUNT_BILLS';

export interface OkxWsPosDataEntry {
  instId: string;
  symbol: string;
  positionSide: 'LONG' | 'SHORT';
  contracts: number;
  coinQty: number;
  entryPrice: number;
  markPrice: number;
  unRealizedProfit: number;
  leverage?: number;
  marginMode?: 'CROSS' | 'ISOLATED';
  marginUsdt?: number;
  notionalUsdt?: number;
  openTime?: number;
  updateTime: number;
}

export interface OkxWsOrderEvent {
  instId: string;
  symbol: string;
  ordId: string;
  side: 'buy' | 'sell';
  posSide: 'long' | 'short' | 'net';
  accFillSz: number;
  fillSz: number;
  avgPx: number;
  fillPx: number;
  lever?: number;
  mgnMode?: 'cross' | 'isolated';
  reduceOnly?: boolean;
  pnl?: number;
  cTime: number;
  uTime: number;
  state: string;
}

export interface OkxWsFillEvent {
  instId: string;
  symbol: string;
  tradeId: string;
  ordId: string;
  side: 'buy' | 'sell';
  posSide: 'long' | 'short' | 'net';
  fillSz: number;
  fillPx: number;
  fillPnl?: number;
  ts: number;
}

interface AccountWsBuffer {
  posDataMap: Map<string, OkxWsPosDataEntry>;
  closedPosMap: Map<string, number>; // key: `${instId}_${positionSide}` -> closedTs
  orders: Map<string, OkxWsOrderEvent>;
  fills: Map<string, OkxWsFillEvent>;
  lastWsEventAt: number;
}

export interface OkxFollowerPlaintextPosition {
  instId: string;
  symbol: string;
  positionSide: 'LONG' | 'SHORT';
  contracts: number;
  positionAmt: number;
  entryPrice: number;
  markPrice: number;
  unRealizedProfit: number;
  leverage?: number;
  marginMode?: 'CROSS' | 'ISOLATED';
  marginUsdt?: number;
  notionalUsdt?: number;
  openTime: number;
  updateTime: number;
  restoredFrom: PlaintextSourceTag;
  sourceLabel: string;
}

export interface OkxPlaintextProbeDiagnostics {
  wsPosDataCount: number;
  wsOrdersCount: number;
  wsFillsCount: number;
  fillsStatus: string;
  ordersStatus: string;
  billsStatus: string;
  posHistoryStatus: string;
  copySubHistoryStatus: string;
  matchedCount: number;
  traceLines: string[];
}

export interface OkxMaskedLeadHint {
  symbol: string;
  positionSide: 'LONG' | 'SHORT';
  leverage?: number;
  marginMode?: 'CROSS' | 'ISOLATED';
  marginUsdt?: number;
  notionalUsdt?: number;
  unRealizedProfit: number;
  openTime?: number;
}

export interface OkxSwapTickerInfo {
  instId: string;
  last: number;
  ts: number;
}

interface AccountRestCache {
  cachedAt: number;
  lastWsSeenAt: number;
  leadHintSig: string;
  plaintextPositions: OkxFollowerPlaintextPosition[];
  diagnostics: OkxPlaintextProbeDiagnostics;
  archiveCheckedAt: number;
  cachedFillsHistoryRows: any[];
  cachedOrdersArchiveRows: any[];
  cachedBillsArchiveRows: any[];
  posHistoryCheckedAt: number;
  cachedPosHistoryRows: any[];
  copySubHistoryCheckedAt: number;
  copySubHistory59263Until: number;
  cachedCopySubHistoryRows: any[];
}

export type OkxSignedFetcher = (
  requestPath: string
) => Promise<{ ok: boolean; status: number; data: any }>;

const wsBuffersByApiKey = new Map<string, AccountWsBuffer>();
const restCacheByApiKey = new Map<string, AccountRestCache>();

let swapTickersCache: Map<string, OkxSwapTickerInfo> = new Map();
let swapTickersExpiresAt = 0;
let swapTickersInflight: Promise<Map<string, OkxSwapTickerInfo>> | null = null;

function getOrCreateWsBuffer(apiKey: string): AccountWsBuffer {
  const key = String(apiKey || '').trim();
  let buf = wsBuffersByApiKey.get(key);
  if (!buf) {
    buf = {
      posDataMap: new Map(),
      closedPosMap: new Map(),
      orders: new Map(),
      fills: new Map(),
      lastWsEventAt: 0,
    };
    wsBuffersByApiKey.set(key, buf);
  }
  return buf;
}

function getOrCreateRestCache(apiKey: string): AccountRestCache {
  const key = String(apiKey || '').trim();
  let cache = restCacheByApiKey.get(key);
  if (!cache) {
    cache = {
      cachedAt: 0,
      lastWsSeenAt: 0,
      leadHintSig: '',
      plaintextPositions: [],
      diagnostics: {
        wsPosDataCount: 0,
        wsOrdersCount: 0,
        wsFillsCount: 0,
        fillsStatus: '未探测',
        ordersStatus: '未探测',
        billsStatus: '未探测',
        posHistoryStatus: '未探测',
        copySubHistoryStatus: '未探测',
        matchedCount: 0,
        traceLines: [],
      },
      archiveCheckedAt: 0,
      cachedFillsHistoryRows: [],
      cachedOrdersArchiveRows: [],
      cachedBillsArchiveRows: [],
      posHistoryCheckedAt: 0,
      cachedPosHistoryRows: [],
      copySubHistoryCheckedAt: 0,
      copySubHistory59263Until: 0,
      cachedCopySubHistoryRows: [],
    };
    restCacheByApiKey.set(key, cache);
  }
  return cache;
}

export function normalizeOkxSwapInstToSymbol(rawInstId: string): string {
  const instId = String(rawInstId || '').toUpperCase().trim();
  if (!instId.includes('-USDT')) return '';
  const rawBase = instId.split('-')[0];
  return OKX_1000_BASES.has(rawBase) ? `1000${rawBase}USDT` : `${rawBase}USDT`;
}

export function symbolToOkxSwapInstId(symbol: string): string {
  const clean = String(symbol || '').toUpperCase().trim();
  if (!clean) return '';
  if (clean.includes('-USDT')) {
    return clean.endsWith('-SWAP') ? clean : `${clean}-SWAP`;
  }
  const baseNoUsdt = clean.replace(/USDT$/, '');
  const rawBase =
    baseNoUsdt.startsWith('1000') && OKX_1000_BASES.has(baseNoUsdt.slice(4))
      ? baseNoUsdt.slice(4)
      : baseNoUsdt;
  return `${rawBase}-USDT-SWAP`;
}

function pickFinite(...vals: unknown[]): number | null {
  for (const v of vals) {
    if (v === null || v === undefined) continue;
    const s = String(v).trim();
    if (!s) continue;
    const n = Number(s);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function pickNonZero(...vals: unknown[]): number {
  for (const v of vals) {
    if (v === null || v === undefined) continue;
    const s = String(v).trim();
    if (!s) continue;
    const n = Number(s);
    if (Number.isFinite(n) && Math.abs(n) > 0) return n;
  }
  return 0;
}

function trimMapKeepLatest<T>(map: Map<string, T>, maxEntries: number): void {
  while (map.size > maxEntries) {
    const firstKey = map.keys().next().value;
    if (firstKey === undefined) break;
    map.delete(firstKey);
  }
}

export function recordOkxWsPosDataRows(
  apiKey: string,
  rows: any[],
  ctValLookup: (instId: string) => number
): void {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey || !Array.isArray(rows) || rows.length === 0) return;
  const buf = getOrCreateWsBuffer(cleanKey);
  const now = Date.now();

  for (const item of rows) {
    if (!item || typeof item !== 'object') continue;
    const instId = String(item.instId || '').toUpperCase().trim();
    if (!instId.includes('-USDT')) continue;
    const symbol = normalizeOkxSwapInstToSymbol(instId);
    if (!symbol) continue;

    const rawPos = parseFloat(String(item.pos ?? item.availPos ?? '0'));
    if (!Number.isFinite(rawPos)) continue;
    const rawSide = String(item.posSide || 'net').toLowerCase();
    const updateTime = Number(item.uTime || item.cTime || now) || now;

    if (Math.abs(rawPos) <= 1e-10) {
      if (rawSide === 'long' || rawSide === 'short') {
        const pSide = rawSide === 'long' ? 'LONG' : 'SHORT';
        const k = `${instId}_${pSide}`;
        buf.posDataMap.delete(k);
        buf.closedPosMap.set(k, updateTime);
      } else {
        for (const pSide of ['LONG', 'SHORT'] as const) {
          const k = `${instId}_${pSide}`;
          buf.posDataMap.delete(k);
          buf.closedPosMap.set(k, updateTime);
        }
      }
      buf.lastWsEventAt = now;
      continue;
    }

    const positionSide: 'LONG' | 'SHORT' =
      rawSide === 'long' ? 'LONG' : rawSide === 'short' ? 'SHORT' : rawPos >= 0 ? 'LONG' : 'SHORT';
    const isMapped1000 = !instId.startsWith('1000') && symbol.startsWith('1000');
    const scaleFactor = isMapped1000 ? 1000 : 1;
    const ctVal = Math.max(1e-9, ctValLookup(instId) || 1);
    const contracts = Math.abs(rawPos);
    const coinQty = (contracts * ctVal) / scaleFactor;
    const rawEntry = pickNonZero(item.avgPx, item.openAvgPx);
    const rawMark = pickNonZero(item.markPx, item.last, rawEntry) || rawEntry;
    const entryPrice = rawEntry * scaleFactor;
    const markPrice = rawMark * scaleFactor;
    const unRealizedProfit = pickFinite(item.upl, item.pnl) ?? 0;
    const rawLever = pickNonZero(item.lever);
    const rawMgnMode = String(item.mgnMode || '').toLowerCase();
    const marginMode: 'CROSS' | 'ISOLATED' | undefined =
      rawMgnMode === 'isolated' ? 'ISOLATED' : rawMgnMode === 'cross' ? 'CROSS' : undefined;
    const marginUsdt = pickNonZero(item.imr, item.margin) || undefined;
    const notionalUsdt = pickNonZero(item.notionalUsd) || undefined;
    const openTimeRaw = Number(item.cTime || item.openTime || 0);
    const openTime = Number.isFinite(openTimeRaw) && openTimeRaw > 0 ? openTimeRaw : undefined;

    const k = `${instId}_${positionSide}`;
    buf.closedPosMap.delete(k);
    buf.posDataMap.set(k, {
      instId,
      symbol,
      positionSide,
      contracts,
      coinQty,
      entryPrice,
      markPrice,
      unRealizedProfit,
      ...(rawLever > 0 ? { leverage: rawLever } : {}),
      ...(marginMode ? { marginMode } : {}),
      ...(marginUsdt ? { marginUsdt } : {}),
      ...(notionalUsdt ? { notionalUsdt } : {}),
      ...(openTime ? { openTime } : {}),
      updateTime,
    });
    buf.lastWsEventAt = now;
  }
}

export function recordOkxWsOrderEvent(apiKey: string, ord: any): void {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey || !ord || typeof ord !== 'object') return;
  const instId = String(ord.instId || '').toUpperCase().trim();
  if (!instId.includes('-USDT')) return;
  const symbol = normalizeOkxSwapInstToSymbol(instId);
  if (!symbol) return;

  const accFillSz = pickNonZero(ord.accFillSz, ord.fillSz);
  const fillSz = pickNonZero(ord.fillSz, ord.accFillSz);
  if (accFillSz <= 0 && fillSz <= 0) return;

  const sideRaw = String(ord.side || '').toLowerCase();
  const side: 'buy' | 'sell' = sideRaw === 'sell' ? 'sell' : 'buy';
  const psRaw = String(ord.posSide || 'net').toLowerCase();
  const posSide: 'long' | 'short' | 'net' =
    psRaw === 'long' ? 'long' : psRaw === 'short' ? 'short' : 'net';
  const ordId = String(ord.ordId || `${instId}_${ord.uTime || Date.now()}`).trim();
  const avgPx = pickNonZero(ord.avgPx, ord.fillPx, ord.px);
  const fillPx = pickNonZero(ord.fillPx, ord.avgPx, ord.px);
  const lever = pickNonZero(ord.lever) || undefined;
  const mgnRaw = String(ord.mgnMode || '').toLowerCase();
  const mgnMode: 'cross' | 'isolated' | undefined =
    mgnRaw === 'isolated' ? 'isolated' : mgnRaw === 'cross' ? 'cross' : undefined;
  const reduceOnly = ord.reduceOnly === true || String(ord.reduceOnly).toLowerCase() === 'true';
  const pnl = pickFinite(ord.pnl) ?? undefined;
  const cTime = Number(ord.cTime || ord.uTime || Date.now()) || Date.now();
  const uTime = Number(ord.uTime || ord.cTime || Date.now()) || Date.now();

  const buf = getOrCreateWsBuffer(cleanKey);
  buf.orders.set(ordId, {
    instId,
    symbol,
    ordId,
    side,
    posSide,
    accFillSz,
    fillSz,
    avgPx,
    fillPx,
    ...(lever ? { lever } : {}),
    ...(mgnMode ? { mgnMode } : {}),
    ...(reduceOnly ? { reduceOnly } : {}),
    ...(pnl !== undefined ? { pnl } : {}),
    cTime,
    uTime,
    state: String(ord.state || '').toLowerCase(),
  });
  trimMapKeepLatest(buf.orders, 200);
  buf.lastWsEventAt = Date.now();
}

export function recordOkxWsFillEvent(apiKey: string, fill: any): void {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey || !fill || typeof fill !== 'object') return;
  const instId = String(fill.instId || '').toUpperCase().trim();
  if (!instId.includes('-USDT')) return;
  const symbol = normalizeOkxSwapInstToSymbol(instId);
  if (!symbol) return;

  const fillSz = pickNonZero(fill.fillSz, fill.sz);
  const fillPx = pickNonZero(fill.fillPx, fill.px);
  if (fillSz <= 0 || fillPx <= 0) return;

  const sideRaw = String(fill.side || '').toLowerCase();
  const side: 'buy' | 'sell' = sideRaw === 'sell' ? 'sell' : 'buy';
  const psRaw = String(fill.posSide || 'net').toLowerCase();
  const posSide: 'long' | 'short' | 'net' =
    psRaw === 'long' ? 'long' : psRaw === 'short' ? 'short' : 'net';
  const ts = Number(fill.ts || Date.now()) || Date.now();
  const tradeId = String(
    fill.tradeId || fill.billId || `${fill.ordId || instId}_${ts}_${fillSz}`
  ).trim();
  const fillPnl = pickFinite(fill.fillPnl, fill.pnl) ?? undefined;

  const buf = getOrCreateWsBuffer(cleanKey);
  buf.fills.set(tradeId, {
    instId,
    symbol,
    tradeId,
    ordId: String(fill.ordId || '').trim(),
    side,
    posSide,
    fillSz,
    fillPx,
    ...(fillPnl !== undefined ? { fillPnl } : {}),
    ts,
  });
  trimMapKeepLatest(buf.fills, 250);
  buf.lastWsEventAt = Date.now();
}

export function clearOkxWsPosData(apiKey: string): void {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) return;
  const buf = getOrCreateWsBuffer(cleanKey);
  if (buf.posDataMap.size > 0) {
    buf.posDataMap.clear();
  }
  buf.lastWsEventAt = Date.now();
}

registerOkxRawWsTap((apiKey, payload) => {
  if (payload.kind === 'posData') {
    recordOkxWsPosDataRows(
      apiKey,
      payload.rows,
      payload.ctValLookup || (() => 1)
    );
  } else if (payload.kind === 'posSnapshotEmpty') {
    clearOkxWsPosData(apiKey);
  } else if (payload.kind === 'order') {
    for (const ord of payload.rows) {
      recordOkxWsOrderEvent(apiKey, ord);
    }
  } else if (payload.kind === 'fill') {
    for (const fill of payload.rows) {
      recordOkxWsFillEvent(apiKey, fill);
    }
  }
});

export async function fetchOkxSwapTickersMap(
  signal?: AbortSignal
): Promise<Map<string, OkxSwapTickerInfo>> {
  const now = Date.now();
  if (swapTickersCache.size > 0 && now < swapTickersExpiresAt) {
    return swapTickersCache;
  }
  if (swapTickersInflight) {
    return swapTickersInflight;
  }

  swapTickersInflight = (async () => {
    try {
      const res = await privateHttpRequest(
        'https://www.okx.com/api/v5/market/tickers?instType=SWAP',
        {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal,
          timeoutMs: 6000,
        }
      );
      if (res.ok && String(res.data?.code) === '0' && Array.isArray(res.data?.data)) {
        const nextMap = new Map<string, OkxSwapTickerInfo>();
        for (const row of res.data.data) {
          const instId = String(row?.instId || '').toUpperCase().trim();
          if (!instId.includes('-USDT')) continue;
          const last = pickNonZero(row?.last, row?.askPx, row?.bidPx);
          if (last <= 0) continue;
          nextMap.set(instId, {
            instId,
            last,
            ts: Number(row?.ts || Date.now()) || Date.now(),
          });
        }
        if (nextMap.size > 0) {
          swapTickersCache = nextMap;
          swapTickersExpiresAt = Date.now() + SWAP_TICKERS_TTL_MS;
        }
      }
    } catch {
      // 保留上一次 ticker 缓存
    } finally {
      swapTickersInflight = null;
    }
    return swapTickersCache;
  })();

  return swapTickersInflight;
}

interface ExecEvent {
  dedupKey: string;
  instId: string;
  ordId: string;
  side: 'buy' | 'sell';
  posSide: 'long' | 'short' | 'net';
  sz: number;
  px: number;
  ts: number;
  lever?: number;
  mgnMode?: 'cross' | 'isolated';
  reduceOnly?: boolean;
  pnl?: number;
  source: PlaintextSourceTag;
}

interface NetLegState {
  instId: string;
  symbol: string;
  positionSide: 'LONG' | 'SHORT';
  contracts: number;
  avgPx: number;
  openTime: number;
  lastTs: number;
  lever?: number;
  mgnMode?: 'cross' | 'isolated';
  source: PlaintextSourceTag;
}

function replayExecEventsToOpenLegs(
  events: ExecEvent[],
  closedByHistoryMap: Map<string, number>,
  ctValLookup: (instId: string) => number,
  tickersMap: Map<string, OkxSwapTickerInfo>,
  sourceLabelMap: Record<PlaintextSourceTag, string>
): OkxFollowerPlaintextPosition[] {
  const sorted = [...events].sort((a, b) => a.ts - b.ts);

  // 分离 long / short / net 账本
  const hedgedState = new Map<
    string,
    {
      instId: string;
      side: 'LONG' | 'SHORT';
      contracts: number;
      avgPx: number;
      openTime: number;
      lastTs: number;
      lever?: number;
      mgnMode?: 'cross' | 'isolated';
      source: PlaintextSourceTag;
    }
  >();

  const netState = new Map<
    string,
    {
      instId: string;
      signedContracts: number;
      avgPx: number;
      openTime: number;
      lastTs: number;
      lever?: number;
      mgnMode?: 'cross' | 'isolated';
      source: PlaintextSourceTag;
    }
  >();

  for (const ev of sorted) {
    if (!ev.instId.includes('-USDT') || ev.sz <= 0 || ev.px <= 0) continue;

    if (ev.posSide === 'long' || ev.posSide === 'short') {
      const side: 'LONG' | 'SHORT' = ev.posSide === 'long' ? 'LONG' : 'SHORT';
      const key = `${ev.instId}_${side}`;
      const isOpening =
        (side === 'LONG' && ev.side === 'buy') || (side === 'SHORT' && ev.side === 'sell');
      const prev = hedgedState.get(key) || {
        instId: ev.instId,
        side,
        contracts: 0,
        avgPx: 0,
        openTime: ev.ts,
        lastTs: ev.ts,
        source: ev.source,
      };

      if (isOpening) {
        const nextQty = prev.contracts + ev.sz;
        const nextAvg =
          nextQty > 0 ? (prev.avgPx * prev.contracts + ev.px * ev.sz) / nextQty : ev.px;
        hedgedState.set(key, {
          instId: ev.instId,
          side,
          contracts: nextQty,
          avgPx: nextAvg,
          openTime: prev.contracts <= 1e-8 ? ev.ts : prev.openTime,
          lastTs: ev.ts,
          lever: ev.lever ?? prev.lever,
          mgnMode: ev.mgnMode ?? prev.mgnMode,
          source: ev.source,
        });
      } else {
        const nextQty = Math.max(0, prev.contracts - ev.sz);
        if (nextQty <= 1e-8) {
          hedgedState.delete(key);
        } else {
          hedgedState.set(key, {
            ...prev,
            contracts: nextQty,
            lastTs: ev.ts,
            lever: ev.lever ?? prev.lever,
            mgnMode: ev.mgnMode ?? prev.mgnMode,
          });
        }
      }
    } else {
      const prev = netState.get(ev.instId) || {
        instId: ev.instId,
        signedContracts: 0,
        avgPx: 0,
        openTime: ev.ts,
        lastTs: ev.ts,
        source: ev.source,
      };
      const delta = ev.side === 'buy' ? ev.sz : -ev.sz;
      const nextSigned = prev.signedContracts + delta;
      if (Math.abs(nextSigned) <= 1e-8) {
        netState.delete(ev.instId);
      } else if (prev.signedContracts === 0 || Math.sign(prev.signedContracts) !== Math.sign(nextSigned)) {
        // 新建仓或反手穿仓
        netState.set(ev.instId, {
          instId: ev.instId,
          signedContracts: nextSigned,
          avgPx: ev.px,
          openTime: ev.ts,
          lastTs: ev.ts,
          lever: ev.lever ?? prev.lever,
          mgnMode: ev.mgnMode ?? prev.mgnMode,
          source: ev.source,
        });
      } else if (Math.sign(delta) === Math.sign(prev.signedContracts)) {
        // 同向加仓
        const absPrev = Math.abs(prev.signedContracts);
        const absNext = Math.abs(nextSigned);
        const nextAvg = (prev.avgPx * absPrev + ev.px * ev.sz) / absNext;
        netState.set(ev.instId, {
          ...prev,
          signedContracts: nextSigned,
          avgPx: nextAvg,
          lastTs: ev.ts,
          lever: ev.lever ?? prev.lever,
          mgnMode: ev.mgnMode ?? prev.mgnMode,
          source: ev.source,
        });
      } else {
        // 减仓未清零
        netState.set(ev.instId, {
          ...prev,
          signedContracts: nextSigned,
          lastTs: ev.ts,
          lever: ev.lever ?? prev.lever,
          mgnMode: ev.mgnMode ?? prev.mgnMode,
        });
      }
    }
  }

  const legs: NetLegState[] = [];
  for (const s of hedgedState.values()) {
    const sym = normalizeOkxSwapInstToSymbol(s.instId);
    if (!sym || s.contracts <= 1e-8) continue;
    legs.push({
      instId: s.instId,
      symbol: sym,
      positionSide: s.side,
      contracts: s.contracts,
      avgPx: s.avgPx,
      openTime: s.openTime,
      lastTs: s.lastTs,
      lever: s.lever,
      mgnMode: s.mgnMode,
      source: s.source,
    });
  }
  for (const n of netState.values()) {
    const sym = normalizeOkxSwapInstToSymbol(n.instId);
    if (!sym || Math.abs(n.signedContracts) <= 1e-8) continue;
    legs.push({
      instId: n.instId,
      symbol: sym,
      positionSide: n.signedContracts >= 0 ? 'LONG' : 'SHORT',
      contracts: Math.abs(n.signedContracts),
      avgPx: n.avgPx,
      openTime: n.openTime,
      lastTs: n.lastTs,
      lever: n.lever,
      mgnMode: n.mgnMode,
      source: n.source,
    });
  }

  const results: OkxFollowerPlaintextPosition[] = [];
  for (const leg of legs) {
    const histCloseTs = Math.max(
      closedByHistoryMap.get(`${leg.instId}_${leg.positionSide}`) || 0,
      closedByHistoryMap.get(`${leg.instId}_NET`) || 0
    );
    if (histCloseTs > 0 && histCloseTs >= leg.lastTs - 1_500) {
      continue;
    }

    const isMapped1000 = !leg.instId.startsWith('1000') && leg.symbol.startsWith('1000');
    const scaleFactor = isMapped1000 ? 1000 : 1;
    const ctVal = Math.max(1e-9, ctValLookup(leg.instId) || 1);
    const coinQty = (leg.contracts * ctVal) / scaleFactor;
    if (coinQty <= 0) continue;

    const ticker = tickersMap.get(leg.instId);
    const rawMark = ticker && ticker.last > 0 ? ticker.last : leg.avgPx;
    const entryPrice = leg.avgPx * scaleFactor;
    const markPrice = rawMark * scaleFactor;
    const notionalUsdt = coinQty * (markPrice || entryPrice || 0);
    const sideSign = leg.positionSide === 'LONG' ? 1 : -1;
    const unRealizedProfit =
      entryPrice > 0 && markPrice > 0 ? (markPrice - entryPrice) * sideSign * coinQty : 0;
    const marginMode: 'CROSS' | 'ISOLATED' | undefined =
      leg.mgnMode === 'isolated' ? 'ISOLATED' : leg.mgnMode === 'cross' ? 'CROSS' : undefined;
    const marginUsdt =
      leg.lever && leg.lever > 0 && notionalUsdt > 0 ? notionalUsdt / leg.lever : undefined;

    results.push({
      instId: leg.instId,
      symbol: leg.symbol,
      positionSide: leg.positionSide,
      contracts: leg.contracts,
      positionAmt: coinQty,
      entryPrice,
      markPrice,
      unRealizedProfit,
      ...(leg.lever && leg.lever > 0 ? { leverage: leg.lever } : {}),
      ...(marginMode ? { marginMode } : {}),
      ...(marginUsdt ? { marginUsdt } : {}),
      ...(notionalUsdt > 0 ? { notionalUsdt } : {}),
      openTime: leg.openTime,
      updateTime: Math.max(leg.lastTs, ticker?.ts || 0),
      restoredFrom: leg.source,
      sourceLabel: sourceLabelMap[leg.source],
    });
  }

  return results;
}

const SOURCE_LABEL_MAP: Record<PlaintextSourceTag, string> = {
  OKX_WS_POSDATA: '小号WS实时持仓',
  OKX_TRADE_FILLS: '小号成交明细还原',
  OKX_ORDERS_HISTORY: '小号历史订单还原',
  OKX_ACCOUNT_BILLS: '小号账单流水还原',
};

function parseBillsDirectionAndAction(bill: any): {
  side: 'buy' | 'sell';
  posSide: 'long' | 'short' | 'net';
} | null {
  const subType = String(bill?.subType || '').trim();
  const billSide = String(bill?.side || '').toLowerCase().trim();
  const billPosSide = String(bill?.posSide || '').toLowerCase().trim();
  if (billSide === 'buy' || billSide === 'sell') {
    const ps: 'long' | 'short' | 'net' =
      billPosSide === 'long' ? 'long' : billPosSide === 'short' ? 'short' : 'net';
    return { side: billSide, posSide: ps };
  }
  // OKX account/bills subType 标准枚举:
  // 1=Buy, 2=Sell, 3=Open long, 4=Open short, 5=Close long, 6=Close short
  // 100=Partial liq close long, 101=Partial liq close short, 102=Liq close long, 103=Liq close short
  if (subType === '1') return { side: 'buy', posSide: 'net' };
  if (subType === '2') return { side: 'sell', posSide: 'net' };
  if (subType === '3') return { side: 'buy', posSide: 'long' };
  if (subType === '4') return { side: 'sell', posSide: 'short' };
  if (subType === '5' || subType === '100' || subType === '102') {
    return { side: 'sell', posSide: 'long' };
  }
  if (subType === '6' || subType === '101' || subType === '103') {
    return { side: 'buy', posSide: 'short' };
  }
  return null;
}

export async function probeOkxFollowerPlaintextPositions(params: {
  apiKey: string;
  fetchSigned: OkxSignedFetcher;
  ctValLookup: (instId: string) => number;
  leadMaskedHints?: OkxMaskedLeadHint[];
  followerUsedMarginUsdt?: number | null;
  forceRefresh?: boolean;
  signal?: AbortSignal;
}): Promise<{
  positions: OkxFollowerPlaintextPosition[];
  diagnostics: OkxPlaintextProbeDiagnostics;
}> {
  const cleanKey = String(params.apiKey || '').trim();
  const wsBuf = getOrCreateWsBuffer(cleanKey);
  const cache = getOrCreateRestCache(cleanKey);
  const now = Date.now();
  const leadHints = params.leadMaskedHints || [];
  const leadHintSig = leadHints
    .map((h) => `${h.symbol}:${h.positionSide}:${h.leverage || 0}`)
    .sort()
    .join('|');

  const tickersMap = await fetchOkxSwapTickersMap(params.signal);

  const canReuseRestCache =
    !params.forceRefresh &&
    cache.cachedAt > 0 &&
    now - cache.cachedAt < PRIVATE_REST_CACHE_TTL_MS &&
    cache.lastWsSeenAt === wsBuf.lastWsEventAt &&
    cache.leadHintSig === leadHintSig;

  if (canReuseRestCache) {
    // 刷新缓存结果中的最新现价与实时未实现盈亏
    const refreshed = cache.plaintextPositions.map((p) => {
      const ticker = tickersMap.get(p.instId);
      const isMapped1000 = !p.instId.startsWith('1000') && p.symbol.startsWith('1000');
      const scaleFactor = isMapped1000 ? 1000 : 1;
      const markPrice = ticker && ticker.last > 0 ? ticker.last * scaleFactor : p.markPrice;
      const notionalUsdt =
        markPrice > 0 ? p.positionAmt * markPrice : p.notionalUsdt;
      const sideSign = p.positionSide === 'LONG' ? 1 : -1;
      const unRealizedProfit =
        p.entryPrice > 0 && markPrice > 0
          ? (markPrice - p.entryPrice) * sideSign * p.positionAmt
          : p.unRealizedProfit;
      return {
        ...p,
        markPrice,
        unRealizedProfit,
        ...(notionalUsdt && notionalUsdt > 0 ? { notionalUsdt } : {}),
      };
    });
    return { positions: refreshed, diagnostics: cache.diagnostics };
  }

  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  const safeSignedGet = async (
    path: string
  ): Promise<{ ok: boolean; status: number; code: string; msg: string; rows: any[] }> => {
    if (params.signal?.aborted) {
      return { ok: false, status: 0, code: 'ABORT', msg: 'aborted', rows: [] };
    }
    try {
      const res = await params.fetchSigned(path);
      const code = String(res?.data?.code ?? res?.status ?? 'ERR');
      const msg = String(res?.data?.msg || '').trim();
      const ok = Boolean(res?.ok && code === '0');
      const rows = ok && Array.isArray(res?.data?.data) ? res.data.data : [];
      return { ok, status: res?.status || 0, code, msg, rows };
    } catch (e: any) {
      return {
        ok: false,
        status: 0,
        code: 'ERR',
        msg: e?.message || 'request failed',
        rows: [],
      };
    }
  };

  // 1. 拉取近期成交、历史订单（含杠杆/保证金模式）、挂单、账单流水
  let fillsRes = await safeSignedGet('/api/v5/trade/fills?instType=SWAP&limit=100');
  if (fillsRes.ok && fillsRes.rows.length === 0) {
    await sleep(40);
    const fillsAllRes = await safeSignedGet('/api/v5/trade/fills?limit=100');
    if (fillsAllRes.ok && fillsAllRes.rows.length > 0) {
      fillsRes = fillsAllRes;
    }
  }
  let fillsRows = fillsRes.rows;
  let fillsStatus = fillsRes.ok
    ? `fills:${fillsRows.length}条`
    : `fills:失败(${fillsRes.code})`;

  await sleep(45);
  let ordersHistRes = await safeSignedGet('/api/v5/trade/orders-history?instType=SWAP&limit=100');
  if (ordersHistRes.ok && ordersHistRes.rows.length === 0) {
    await sleep(40);
    const ordersAllRes = await safeSignedGet('/api/v5/trade/orders-history?limit=100');
    if (ordersAllRes.ok && ordersAllRes.rows.length > 0) {
      ordersHistRes = ordersAllRes;
    }
  }
  let ordersRows = ordersHistRes.rows;
  let ordersStatus = ordersHistRes.ok
    ? `orders:${ordersRows.length}条`
    : `orders:失败(${ordersHistRes.code})`;

  await sleep(45);
  const pendingRes = await safeSignedGet('/api/v5/trade/orders-pending?instType=SWAP&limit=100');
  if (pendingRes.ok && pendingRes.rows.length > 0) {
    ordersRows = [...ordersRows, ...pendingRes.rows];
    ordersStatus += `+pending:${pendingRes.rows.length}`;
  }

  await sleep(45);
  let billsRes = await safeSignedGet('/api/v5/account/bills?instType=SWAP&limit=100');
  if (billsRes.ok && billsRes.rows.length === 0) {
    await sleep(45);
    const billsAllRes = await safeSignedGet('/api/v5/account/bills?limit=100');
    if (billsAllRes.ok && billsAllRes.rows.length > 0) {
      billsRes = billsAllRes;
    }
  }
  let billsRows = billsRes.rows;
  let billsStatus = billsRes.ok
    ? `bills:${billsRows.length}条`
    : `bills:失败(${billsRes.code})`;

  // 2. 仓位历史（确认已平仓，避免已平仓订单残留）
  let posHistRows = cache.cachedPosHistoryRows;
  let posHistoryStatus = `posHist:${posHistRows.length}条(缓存)`;
  if (params.forceRefresh || now - cache.posHistoryCheckedAt >= POS_HISTORY_TTL_MS) {
    await sleep(45);
    const posHistRes = await safeSignedGet('/api/v5/account/positions-history?instType=SWAP&limit=50');
    cache.posHistoryCheckedAt = Date.now();
    if (posHistRes.ok) {
      posHistRows = posHistRes.rows;
      cache.cachedPosHistoryRows = posHistRows;
      posHistoryStatus = `posHist:${posHistRows.length}条`;
    } else {
      posHistoryStatus = `posHist:失败(${posHistRes.code})`;
    }
  }

  // 3. 跟单子仓历史（若未命中 59263，则补充辅助平仓时间校对）
  let copySubHistRows = cache.cachedCopySubHistoryRows;
  let copySubHistoryStatus =
    now < cache.copySubHistory59263Until
      ? 'copySubHist:59263受限(冷却)'
      : `copySubHist:${copySubHistRows.length}条(缓存)`;
  if (
    now >= cache.copySubHistory59263Until &&
    (params.forceRefresh || now - cache.copySubHistoryCheckedAt >= COPY_SUB_HISTORY_TTL_MS)
  ) {
    await sleep(45);
    const copySubHistRes = await safeSignedGet(
      '/api/v5/copytrading/subpositions-history?instType=SWAP&subPosType=copy&limit=50'
    );
    cache.copySubHistoryCheckedAt = Date.now();
    if (copySubHistRes.ok) {
      copySubHistRows = copySubHistRes.rows;
      cache.cachedCopySubHistoryRows = copySubHistRows;
      copySubHistoryStatus = `copySubHist:${copySubHistRows.length}条`;
    } else {
      if (copySubHistRes.code === '59263' || /allowlist/i.test(copySubHistRes.msg)) {
        cache.copySubHistory59263Until = Date.now() + COPY_SUB_59263_COOLDOWN_MS;
      }
      copySubHistoryStatus = `copySubHist:失败(${copySubHistRes.code})`;
    }
  }

  // 4. 若 3~7 天窗口均为空且带单/余额有占用，补充查 3 个月 archive 接口（每 30 秒最多 1 次）
  const needArchiveFallback =
    fillsRows.length === 0 &&
    ordersRows.length === 0 &&
    (leadHints.length > 0 || (params.followerUsedMarginUsdt ?? 0) > 1);
  if (
    needArchiveFallback &&
    (params.forceRefresh || now - cache.archiveCheckedAt >= ARCHIVE_PROBE_TTL_MS)
  ) {
    cache.archiveCheckedAt = Date.now();
    await sleep(45);
    const fhRes = await safeSignedGet('/api/v5/trade/fills-history?instType=SWAP&limit=100');
    if (fhRes.ok) {
      cache.cachedFillsHistoryRows = fhRes.rows;
      if (fhRes.rows.length > 0) fillsStatus += `+hist:${fhRes.rows.length}`;
    }
    await sleep(45);
    const oaRes = await safeSignedGet('/api/v5/trade/orders-history-archive?instType=SWAP&limit=100');
    if (oaRes.ok) {
      cache.cachedOrdersArchiveRows = oaRes.rows;
      if (oaRes.rows.length > 0) ordersStatus += `+arch:${oaRes.rows.length}`;
    }
    if (billsRows.length === 0) {
      await sleep(45);
      const baRes = await safeSignedGet('/api/v5/account/bills-archive?instType=SWAP&limit=100');
      if (baRes.ok) {
        cache.cachedBillsArchiveRows = baRes.rows;
        if (baRes.rows.length > 0) billsStatus += `+arch:${baRes.rows.length}`;
      }
    }
  }

  const allFillsRows = [...fillsRows, ...cache.cachedFillsHistoryRows];
  const allOrdersRows = [...ordersRows, ...cache.cachedOrdersArchiveRows];
  const allBillsRows = [...billsRows, ...cache.cachedBillsArchiveRows];

  // 构建已平仓时间戳索引（来自 WS closedPosMap + REST positions-history + subpositions-history）
  const closedByHistoryMap = new Map<string, number>(wsBuf.closedPosMap);
  for (const ph of posHistRows) {
    const instId = String(ph?.instId || '').toUpperCase().trim();
    if (!instId.includes('-USDT')) continue;
    const psRaw = String(ph?.posSide || ph?.direction || 'net').toLowerCase().trim();
    const closeTs = Number(ph?.uTime || ph?.cTime || 0);
    if (!Number.isFinite(closeTs) || closeTs <= 0) continue;
    // 只有当残余持仓接近 0 时才认定为全部平仓
    const remainingOpen = pickFinite(ph?.openMaxPos, ph?.pos);
    const closedTotal = pickNonZero(ph?.closeTotalPos);
    if (closedTotal > 0 || remainingOpen === 0) {
      const k =
        psRaw === 'long'
          ? `${instId}_LONG`
          : psRaw === 'short'
            ? `${instId}_SHORT`
            : `${instId}_NET`;
      closedByHistoryMap.set(k, Math.max(closedByHistoryMap.get(k) || 0, closeTs));
    }
  }
  for (const sh of copySubHistRows) {
    const instId = String(sh?.instId || '').toUpperCase().trim();
    if (!instId.includes('-USDT')) continue;
    const psRaw = String(sh?.posSide || 'net').toLowerCase().trim();
    const closeTs = Number(sh?.closeTime || sh?.uTime || 0);
    if (!Number.isFinite(closeTs) || closeTs <= 0) continue;
    const k =
      psRaw === 'long'
        ? `${instId}_LONG`
        : psRaw === 'short'
          ? `${instId}_SHORT`
          : `${instId}_NET`;
    closedByHistoryMap.set(k, Math.max(closedByHistoryMap.get(k) || 0, closeTs));
  }

  // 构建订单元信息映射（ordId -> lever, mgnMode, reduceOnly）
  const orderMetaByOrdId = new Map<
    string,
    { lever?: number; mgnMode?: 'cross' | 'isolated'; reduceOnly?: boolean }
  >();
  for (const wo of wsBuf.orders.values()) {
    orderMetaByOrdId.set(wo.ordId, {
      lever: wo.lever,
      mgnMode: wo.mgnMode,
      reduceOnly: wo.reduceOnly,
    });
  }
  for (const ro of allOrdersRows) {
    const ordId = String(ro?.ordId || '').trim();
    if (!ordId) continue;
    const lever = pickNonZero(ro?.lever) || undefined;
    const mgnRaw = String(ro?.mgnMode || '').toLowerCase();
    const mgnMode: 'cross' | 'isolated' | undefined =
      mgnRaw === 'isolated' ? 'isolated' : mgnRaw === 'cross' ? 'cross' : undefined;
    const reduceOnly = ro?.reduceOnly === true || String(ro?.reduceOnly).toLowerCase() === 'true';
    const prev = orderMetaByOrdId.get(ordId);
    orderMetaByOrdId.set(ordId, {
      lever: lever ?? prev?.lever,
      mgnMode: mgnMode ?? prev?.mgnMode,
      reduceOnly: reduceOnly || prev?.reduceOnly,
    });
  }

  // ==================== 层 A：私有 WS balance_and_position (posData) ====================
  const candidateMap = new Map<string, OkxFollowerPlaintextPosition>();
  for (const wsPos of wsBuf.posDataMap.values()) {
    const histClose = Math.max(
      closedByHistoryMap.get(`${wsPos.instId}_${wsPos.positionSide}`) || 0,
      closedByHistoryMap.get(`${wsPos.instId}_NET`) || 0
    );
    if (histClose > 0 && histClose > wsPos.updateTime + 1_500) continue;
    const ticker = tickersMap.get(wsPos.instId);
    const isMapped1000 = !wsPos.instId.startsWith('1000') && wsPos.symbol.startsWith('1000');
    const scaleFactor = isMapped1000 ? 1000 : 1;
    const markPrice =
      ticker && ticker.last > 0 ? ticker.last * scaleFactor : wsPos.markPrice || wsPos.entryPrice;
    const notionalUsdt =
      wsPos.notionalUsdt && wsPos.notionalUsdt > 0
        ? wsPos.notionalUsdt
        : markPrice > 0
          ? wsPos.coinQty * markPrice
          : 0;
    const sideSign = wsPos.positionSide === 'LONG' ? 1 : -1;
    const unRealizedProfit =
      wsPos.entryPrice > 0 && markPrice > 0
        ? (markPrice - wsPos.entryPrice) * sideSign * wsPos.coinQty
        : wsPos.unRealizedProfit;

    // 从同币种订单补充 lever / mgnMode / 真实 openTime
    let matchedOrderLever = wsPos.leverage;
    let matchedMgnMode = wsPos.marginMode;
    for (const ro of allOrdersRows) {
      if (String(ro?.instId || '').toUpperCase().trim() === wsPos.instId) {
        const lv = pickNonZero(ro?.lever);
        if (!matchedOrderLever && lv > 0) matchedOrderLever = lv;
        const mm = String(ro?.mgnMode || '').toLowerCase();
        if (!matchedMgnMode && (mm === 'cross' || mm === 'isolated')) {
          matchedMgnMode = mm === 'isolated' ? 'ISOLATED' : 'CROSS';
        }
      }
    }

    candidateMap.set(`${wsPos.symbol}_${wsPos.positionSide}`, {
      instId: wsPos.instId,
      symbol: wsPos.symbol,
      positionSide: wsPos.positionSide,
      contracts: wsPos.contracts,
      positionAmt: wsPos.coinQty,
      entryPrice: wsPos.entryPrice,
      markPrice,
      unRealizedProfit,
      ...(matchedOrderLever ? { leverage: matchedOrderLever } : {}),
      ...(matchedMgnMode ? { marginMode: matchedMgnMode } : {}),
      ...(wsPos.marginUsdt
        ? { marginUsdt: wsPos.marginUsdt }
        : matchedOrderLever && notionalUsdt > 0
          ? { marginUsdt: notionalUsdt / matchedOrderLever }
          : {}),
      ...(notionalUsdt > 0 ? { notionalUsdt } : {}),
      openTime: wsPos.openTime || wsPos.updateTime,
      updateTime: Math.max(wsPos.updateTime, ticker?.ts || 0),
      restoredFrom: 'OKX_WS_POSDATA',
      sourceLabel: SOURCE_LABEL_MAP.OKX_WS_POSDATA,
    });
  }

  // ==================== 层 B：trade/fills + WS fills 精确净仓重放 ====================
  const fillEventsMap = new Map<string, ExecEvent>();
  for (const wf of wsBuf.fills.values()) {
    const meta = orderMetaByOrdId.get(wf.ordId);
    fillEventsMap.set(wf.tradeId, {
      dedupKey: wf.tradeId,
      instId: wf.instId,
      ordId: wf.ordId,
      side: wf.side,
      posSide: wf.posSide,
      sz: wf.fillSz,
      px: wf.fillPx,
      ts: wf.ts,
      lever: meta?.lever,
      mgnMode: meta?.mgnMode,
      reduceOnly: meta?.reduceOnly,
      pnl: wf.fillPnl,
      source: 'OKX_TRADE_FILLS',
    });
  }
  for (const rf of allFillsRows) {
    const instId = String(rf?.instId || '').toUpperCase().trim();
    if (!instId.includes('-USDT')) continue;
    const sz = pickNonZero(rf?.fillSz, rf?.sz);
    const px = pickNonZero(rf?.fillPx, rf?.px);
    if (sz <= 0 || px <= 0) continue;
    const ts = Number(rf?.ts || 0) || Date.now();
    const ordId = String(rf?.ordId || '').trim();
    const dedupKey = String(
      rf?.tradeId || rf?.billId || `${ordId || instId}_${ts}_${sz}_${px}`
    ).trim();
    const sideRaw = String(rf?.side || '').toLowerCase();
    const side: 'buy' | 'sell' = sideRaw === 'sell' ? 'sell' : 'buy';
    const psRaw = String(rf?.posSide || 'net').toLowerCase();
    const posSide: 'long' | 'short' | 'net' =
      psRaw === 'long' ? 'long' : psRaw === 'short' ? 'short' : 'net';
    const meta = orderMetaByOrdId.get(ordId);
    fillEventsMap.set(dedupKey, {
      dedupKey,
      instId,
      ordId,
      side,
      posSide,
      sz,
      px,
      ts,
      lever: meta?.lever,
      mgnMode: meta?.mgnMode,
      reduceOnly: meta?.reduceOnly,
      pnl: pickFinite(rf?.fillPnl, rf?.pnl) ?? undefined,
      source: 'OKX_TRADE_FILLS',
    });
  }

  // 记录 fills 已覆盖的 ordId，避免同订单在 orders-history 中重复计算
  const coveredOrdIds = new Set<string>();
  for (const fe of fillEventsMap.values()) {
    if (fe.ordId) coveredOrdIds.add(fe.ordId);
  }

  if (fillEventsMap.size > 0) {
    const fromFills = replayExecEventsToOpenLegs(
      Array.from(fillEventsMap.values()),
      closedByHistoryMap,
      params.ctValLookup,
      tickersMap,
      SOURCE_LABEL_MAP
    );
    for (const p of fromFills) {
      const k = `${p.symbol}_${p.positionSide}`;
      if (!candidateMap.has(k)) {
        candidateMap.set(k, p);
      }
    }
  }

  // ==================== 层 C：orders-history + WS orders 补充重放 ====================
  const orderOnlyEvents: ExecEvent[] = [];
  const seenOrdIdsForReplay = new Set<string>(coveredOrdIds);
  const combinedOrders = [
    ...Array.from(wsBuf.orders.values()),
    ...allOrdersRows.map((ro: any) => ({
      instId: String(ro?.instId || '').toUpperCase().trim(),
      ordId: String(ro?.ordId || '').trim(),
      side: (String(ro?.side || '').toLowerCase() === 'sell' ? 'sell' : 'buy') as 'buy' | 'sell',
      posSide: (String(ro?.posSide || 'net').toLowerCase() === 'long'
        ? 'long'
        : String(ro?.posSide || 'net').toLowerCase() === 'short'
          ? 'short'
          : 'net') as 'long' | 'short' | 'net',
      accFillSz: pickNonZero(ro?.accFillSz, ro?.fillSz),
      avgPx: pickNonZero(ro?.avgPx, ro?.fillPx, ro?.px),
      lever: pickNonZero(ro?.lever) || undefined,
      mgnMode: (String(ro?.mgnMode || '').toLowerCase() === 'isolated'
        ? 'isolated'
        : String(ro?.mgnMode || '').toLowerCase() === 'cross'
          ? 'cross'
          : undefined) as 'cross' | 'isolated' | undefined,
      reduceOnly: ro?.reduceOnly === true || String(ro?.reduceOnly).toLowerCase() === 'true',
      pnl: pickFinite(ro?.pnl) ?? undefined,
      uTime: Number(ro?.uTime || ro?.cTime || 0) || Date.now(),
    })),
  ];

  for (const ord of combinedOrders) {
    if (!ord.instId.includes('-USDT') || ord.accFillSz <= 0 || ord.avgPx <= 0) continue;
    if (ord.ordId && seenOrdIdsForReplay.has(ord.ordId)) continue;
    if (ord.ordId) seenOrdIdsForReplay.add(ord.ordId);
    orderOnlyEvents.push({
      dedupKey: ord.ordId || `${ord.instId}_${ord.uTime}_${ord.accFillSz}`,
      instId: ord.instId,
      ordId: ord.ordId || '',
      side: ord.side,
      posSide: ord.posSide,
      sz: ord.accFillSz,
      px: ord.avgPx,
      ts: ord.uTime,
      lever: ord.lever,
      mgnMode: ord.mgnMode,
      reduceOnly: ord.reduceOnly,
      pnl: ord.pnl,
      source: 'OKX_ORDERS_HISTORY',
    });
  }

  if (orderOnlyEvents.length > 0) {
    const fromOrders = replayExecEventsToOpenLegs(
      orderOnlyEvents,
      closedByHistoryMap,
      params.ctValLookup,
      tickersMap,
      SOURCE_LABEL_MAP
    );
    for (const p of fromOrders) {
      const k = `${p.symbol}_${p.positionSide}`;
      if (!candidateMap.has(k)) {
        candidateMap.set(k, p);
      }
    }
  }

  // ==================== 层 D：account/bills 账单流水兜底还原 ====================
  if (candidateMap.size === 0 && allBillsRows.length > 0) {
    const billExecEvents: ExecEvent[] = [];
    const fundingClues = new Map<string, { instId: string; sz: number; ts: number }>();

    for (const b of allBillsRows) {
      const instId = String(b?.instId || '').toUpperCase().trim();
      if (!instId.includes('-USDT')) continue;
      const bType = String(b?.type || '').trim();
      const ts = Number(b?.ts || 0) || Date.now();
      if (bType === '8') {
        // 资金费账单：证明在 ts 时刻该合约仓位处于活跃持有状态
        const sz = pickNonZero(b?.sz);
        const prevClue = fundingClues.get(instId);
        if (!prevClue || ts > prevClue.ts) {
          fundingClues.set(instId, { instId, sz, ts });
        }
        continue;
      }
      if (bType !== '2') continue;
      const parsedDir = parseBillsDirectionAndAction(b);
      if (!parsedDir) continue;
      const sz = pickNonZero(b?.sz);
      const px = pickNonZero(b?.px);
      if (sz <= 0 || px <= 0) continue;
      const ordId = String(b?.ordId || '').trim();
      const meta = ordId ? orderMetaByOrdId.get(ordId) : undefined;
      billExecEvents.push({
        dedupKey: String(b?.billId || `${instId}_${ts}_${sz}`),
        instId,
        ordId,
        side: parsedDir.side,
        posSide: parsedDir.posSide,
        sz,
        px,
        ts,
        lever: meta?.lever,
        mgnMode: meta?.mgnMode,
        pnl: pickFinite(b?.pnl) ?? undefined,
        source: 'OKX_ACCOUNT_BILLS',
      });
    }

    if (billExecEvents.length > 0) {
      const fromBills = replayExecEventsToOpenLegs(
        billExecEvents,
        closedByHistoryMap,
        params.ctValLookup,
        tickersMap,
        SOURCE_LABEL_MAP
      );
      for (const p of fromBills) {
        const k = `${p.symbol}_${p.positionSide}`;
        if (!candidateMap.has(k)) {
          candidateMap.set(k, p);
        }
      }
    }

    // 若 trade bill 也未闭环，但最近 10 小时有未平仓资金费率流水，结合唯一方向线索兜底标注合约
    if (candidateMap.size === 0 && fundingClues.size > 0 && leadHints.length === 1) {
      const hint = leadHints[0];
      const latestFunding = Array.from(fundingClues.values()).sort((a, b) => b.ts - a.ts)[0];
      const histClose = Math.max(
        closedByHistoryMap.get(`${latestFunding.instId}_${hint.positionSide}`) || 0,
        closedByHistoryMap.get(`${latestFunding.instId}_NET`) || 0
      );
      if (
        now - latestFunding.ts < 10 * 60 * 60 * 1000 &&
        !(histClose > 0 && histClose >= latestFunding.ts)
      ) {
        const sym = normalizeOkxSwapInstToSymbol(latestFunding.instId);
        const ticker = tickersMap.get(latestFunding.instId);
        const isMapped1000 = !latestFunding.instId.startsWith('1000') && sym.startsWith('1000');
        const scaleFactor = isMapped1000 ? 1000 : 1;
        const ctVal = Math.max(1e-9, params.ctValLookup(latestFunding.instId) || 1);
        const contracts = latestFunding.sz > 0 ? latestFunding.sz : 1;
        const coinQty = (contracts * ctVal) / scaleFactor;
        const markPrice = ticker && ticker.last > 0 ? ticker.last * scaleFactor : 0;
        if (sym && markPrice > 0) {
          candidateMap.set(`${sym}_${hint.positionSide}`, {
            instId: latestFunding.instId,
            symbol: sym,
            positionSide: hint.positionSide,
            contracts,
            positionAmt: coinQty,
            entryPrice: markPrice,
            markPrice,
            unRealizedProfit: hint.unRealizedProfit,
            ...(hint.leverage ? { leverage: hint.leverage } : {}),
            ...(hint.marginMode ? { marginMode: hint.marginMode } : {}),
            ...(hint.marginUsdt ? { marginUsdt: hint.marginUsdt } : {}),
            notionalUsdt: coinQty * markPrice,
            openTime: latestFunding.ts,
            updateTime: now,
            restoredFrom: 'OKX_ACCOUNT_BILLS',
            sourceLabel: SOURCE_LABEL_MAP.OKX_ACCOUNT_BILLS,
          });
        }
      }
    }
  }

  const plaintextPositions = Array.from(candidateMap.values());
  const wsSummary = `WS(pos:${wsBuf.posDataMap.size},ord:${wsBuf.orders.size},fill:${wsBuf.fills.size})`;
  const sampleSyms = plaintextPositions
    .slice(0, 3)
    .map((p) => `${p.instId}:${p.positionSide}:${p.contracts}张`)
    .join(',');

  const traceLines = [
    `${wsSummary}`,
    fillsStatus,
    ordersStatus,
    billsStatus,
    posHistoryStatus,
    copySubHistoryStatus,
    plaintextPositions.length > 0
      ? `明文还原: ${plaintextPositions.length}仓(${sampleSyms})`
      : '明文还原: 0仓',
  ];

  const diagnostics: OkxPlaintextProbeDiagnostics = {
    wsPosDataCount: wsBuf.posDataMap.size,
    wsOrdersCount: wsBuf.orders.size,
    wsFillsCount: wsBuf.fills.size,
    fillsStatus,
    ordersStatus,
    billsStatus,
    posHistoryStatus,
    copySubHistoryStatus,
    matchedCount: plaintextPositions.length,
    traceLines,
  };

  cache.cachedAt = Date.now();
  cache.lastWsSeenAt = wsBuf.lastWsEventAt;
  cache.leadHintSig = leadHintSig;
  cache.plaintextPositions = plaintextPositions;
  cache.diagnostics = diagnostics;

  return { positions: plaintextPositions, diagnostics };
}

export interface HybridMergeResultPosition {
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
  isPrivacyMasked?: boolean;
  plaintextRestoredFrom?: PlaintextSourceTag | string;
}

/**
 * 将带单员公域直读（可能含 PRIVACY_* 脱敏占位）与小号私有明文还原仓位进行智能关联匹配：
 * - 同向优先（LONG/SHORT）
 * - 杠杆倍数一致加权
 * - 实盘真实价差 ROE% 与带单员回报率对齐校验
 * - 一旦匹配成功，彻底替换为明文币种、小号真实开仓均价、真实张数/币数与真实开仓时间
 */
export function mergeMaskedLeadWithFollowerPlaintext<T extends HybridMergeResultPosition>(params: {
  leadPositions: T[];
  followerPlaintext: OkxFollowerPlaintextPosition[];
  followerUsedMarginUsdt?: number | null;
}): { merged: T[]; matchedCount: number } {
  const { leadPositions, followerPlaintext, followerUsedMarginUsdt } = params;
  const usedPlaintextIndices = new Set<number>();
  let matchedCount = 0;

  const scoreCandidate = (lead: T, priv: OkxFollowerPlaintextPosition): number => {
    if (lead.positionSide !== priv.positionSide) return -1e6;
    let score = 100;

    if (lead.leverage && priv.leverage) {
      if (Math.abs(lead.leverage - priv.leverage) <= 0.1) score += 50;
      else score -= 35;
    }

    // 用去杠杆价格变动百分比对齐（严禁把杠杆乘数混入盈亏%）
    const leadRawPct =
      lead.notionalUsdt && lead.notionalUsdt > 0
        ? (lead.unRealizedProfit / lead.notionalUsdt) * 100
        : null;
    const privNotional =
      priv.notionalUsdt ||
      (priv.positionAmt > 0 && (priv.markPrice || priv.entryPrice) > 0
        ? priv.positionAmt * (priv.markPrice || priv.entryPrice)
        : 0);
    const privRawPct =
      privNotional > 0 ? (priv.unRealizedProfit / privNotional) * 100 : null;
    if (leadRawPct !== null && privRawPct !== null) {
      const diff = Math.abs(leadRawPct - privRawPct);
      if (diff <= 0.6) score += 60;
      else if (diff <= 1.5) score += 35;
      else if (diff <= 4.0) score += 10;
      else score -= 20;
    }

    if (lead.openTime && priv.openTime) {
      if (priv.openTime >= lead.openTime - 86_400_000) score += 15;
    }

    return score;
  };

  const merged: T[] = [];

  for (const lead of leadPositions) {
    const isMasked = Boolean(lead.isPrivacyMasked || String(lead.symbol || '').startsWith('PRIVACY_'));
    if (!isMasked) {
      // 带单员未隐藏币种：直接保留带单明文（若小号同币同向还原出了实际张数/开仓均价，可同步补充真实小号开仓时间/张数）
      const sameIdx = followerPlaintext.findIndex(
        (fp, idx) =>
          !usedPlaintextIndices.has(idx) &&
          fp.symbol === lead.symbol &&
          fp.positionSide === lead.positionSide
      );
      if (sameIdx >= 0) {
        usedPlaintextIndices.add(sameIdx);
      }
      merged.push(lead);
      continue;
    }

    // 公域持仓为隐私脱敏占位 -> 从小号私有明文仓位中挑选得分最高的一笔
    let bestIdx = -1;
    let bestScore = -1e5;
    for (let i = 0; i < followerPlaintext.length; i += 1) {
      if (usedPlaintextIndices.has(i)) continue;
      const sc = scoreCandidate(lead, followerPlaintext[i]);
      if (sc > bestScore) {
        bestScore = sc;
        bestIdx = i;
      }
    }

    if (bestIdx >= 0 && bestScore > 0) {
      const matched = followerPlaintext[bestIdx];
      usedPlaintextIndices.add(bestIdx);
      matchedCount += 1;

      const resolvedLeverage = matched.leverage || lead.leverage;
      const resolvedMarginMode = matched.marginMode || lead.marginMode;
      const resolvedMark =
        matched.markPrice > 0 ? matched.markPrice : matched.entryPrice;
      const resolvedNotional =
        matched.notionalUsdt && matched.notionalUsdt > 0
          ? matched.notionalUsdt
          : resolvedMark > 0
            ? matched.positionAmt * resolvedMark
            : lead.notionalUsdt || 0;
      const resolvedMargin =
        matched.marginUsdt && matched.marginUsdt > 0
          ? matched.marginUsdt
          : resolvedLeverage && resolvedLeverage > 0 && resolvedNotional > 0
            ? resolvedNotional / resolvedLeverage
            : followerUsedMarginUsdt && followerUsedMarginUsdt > 0 && leadPositions.length === 1
              ? followerUsedMarginUsdt
              : undefined;

      merged.push({
        ...lead,
        symbol: matched.symbol,
        instId: matched.instId,
        positionSide: matched.positionSide,
        positionAmt: matched.positionAmt,
        contracts: matched.contracts,
        entryPrice: matched.entryPrice,
        markPrice: resolvedMark,
        unRealizedProfit: matched.unRealizedProfit,
        ...(resolvedLeverage ? { leverage: resolvedLeverage } : {}),
        ...(resolvedMarginMode ? { marginMode: resolvedMarginMode } : {}),
        ...(resolvedMargin !== undefined ? { marginUsdt: resolvedMargin } : {}),
        ...(resolvedNotional > 0 ? { notionalUsdt: resolvedNotional } : {}),
        openTime: matched.openTime,
        updateTime: Math.max(matched.updateTime, lead.updateTime || 0, Date.now()),
        source: matched.sourceLabel,
        isPrivacyMasked: false,
        plaintextRestoredFrom: matched.restoredFrom,
      });
    } else {
      merged.push(lead);
    }
  }

  // 若带单员直读暂时返回空（如接口短暂延迟），但小号私有通道有明文持仓且交易账户确实存在占用保证金（> 1U），也补全呈现
  if (
    leadPositions.length === 0 &&
    followerPlaintext.length > 0 &&
    (followerUsedMarginUsdt ?? 0) > 1
  ) {
    for (let i = 0; i < followerPlaintext.length; i += 1) {
      if (usedPlaintextIndices.has(i)) continue;
      const fp = followerPlaintext[i];
      matchedCount += 1;
      merged.push({
        symbol: fp.symbol,
        instId: fp.instId,
        positionSide: fp.positionSide,
        positionAmt: fp.positionAmt,
        contracts: fp.contracts,
        entryPrice: fp.entryPrice,
        markPrice: fp.markPrice,
        unRealizedProfit: fp.unRealizedProfit,
        ...(fp.leverage ? { leverage: fp.leverage } : {}),
        ...(fp.marginMode ? { marginMode: fp.marginMode } : {}),
        ...(fp.marginUsdt ? { marginUsdt: fp.marginUsdt } : {}),
        ...(fp.notionalUsdt ? { notionalUsdt: fp.notionalUsdt } : {}),
        openTime: fp.openTime,
        updateTime: fp.updateTime,
        source: fp.sourceLabel,
        isPrivacyMasked: false,
        plaintextRestoredFrom: fp.restoredFrom,
      } as T);
    }
  }

  return { merged, matchedCount };
}
