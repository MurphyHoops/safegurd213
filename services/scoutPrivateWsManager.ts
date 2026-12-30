/**
 * 🛰️ [Dual-Exchange Private WebSocket & Proxy-Aware REST Transport Manager]
 * services/scoutPrivateWsManager.ts
 *
 * 工业级小号只读 API 私有推送客户端：
 * - OKX Private WS: wss://ws.okx.com:8443/ws/v5/private (HMAC-SHA256 login + positions/orders SWAP + 20s ping / 45s pong 僵尸检测)
 * - Binance USD-M Futures User Data Stream: POST/PUT /fapi/v1/listenKey (25 分钟自动续期) + wss://fstream.binance.com/ws/<listenKey> (ACCOUNT_UPDATE / ORDER_TRADE_UPDATE / listenKeyExpired)
 * - 代理环境完全兼容：自动识别 HTTPS_PROXY / HTTP_PROXY / ALL_PROXY 并挂载 HttpsProxyAgent 到 ws 与私有 REST 请求
 * - 断线指数退避重连：5s → 15s → 30s → 60s，每次重连并订阅成功第 1 秒触发全量 REST 对账回调
 */

import crypto from 'crypto';
import dns from 'dns';
import http from 'http';
import https from 'https';
import net from 'net';
import axios from 'axios';
import WebSocket from 'ws';
import { HttpsProxyAgent } from 'https-proxy-agent';
import type {
  UnifiedRealtimeEvent,
  UnifiedRealtimeEventType,
  WsAccountRole,
} from '../src/realtime/realtimeWsTypes';
import {
  formatOkxIpWhitelistMessage,
  isOkxIpWhitelistError,
  normalizeIpCandidate,
} from '../utils/okxIpWhitelist';

export type PrivateWsExchange = 'OKX' | 'BINANCE';
export type PrivateWsChannelState =
  | 'WS_CONNECTED'
  | 'REST_FALLBACK'
  | 'AUTH_OR_NET_ERROR'
  | 'DISCONNECTED';

export interface PrivateAccountBalance {
  availableUsdt: number | null;
  totalWalletUsdt: number | null;
  fundingUsdt?: number | null;
  usedMarginUsdt?: number | null;
  balanceError?: string;
  updatedAt: number;
}

export interface PrivateWsPositionDelta {
  key: string; // `${symbol}_${positionSide}`
  symbol: string;
  positionSide: 'LONG' | 'SHORT';
  positionAmt: number; // 0 表示明确平仓归零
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
  source: string;
  isOneWayZero?: boolean; // 单向持仓归零时同时检查 LONG/SHORT 键
}

export interface PrivateWsSessionConfig {
  scoutId: string;
  parentScoutId?: string;
  label?: string;
  accountRole?: WsAccountRole;
  exchange: PrivateWsExchange;
  apiKey: string;
  apiSecret: string;
  passphrase?: string;
  isSimulated?: boolean;
  enableFillsChannel?: boolean;
  okxCtValLookup?: (instId: string) => number;
  ensureOkxInstruments?: () => Promise<void>;
}

export interface PrivateWsSessionCallbacks {
  onPositionDeltas: (deltas: PrivateWsPositionDelta[]) => void;
  onOrderFillHint: (hint: {
    symbol: string;
    positionSide?: 'LONG' | 'SHORT';
    reduceOnly?: boolean;
    realizedPnl?: number;
    timestamp: number;
  }) => void;
  onBalanceUpdate: (balance: PrivateAccountBalance) => void;
  onReconnectReconcile: () => void;
  onStateChange: (info: PrivateWsRuntimeInfo) => void;
  onUnifiedEvent?: (event: UnifiedRealtimeEvent) => void;
}

export interface PrivateWsRuntimeInfo {
  channelState: PrivateWsChannelState;
  wsConnected: boolean;
  accountRole: WsAccountRole;
  subscribedChannels: string[];
  endpoint?: string;
  lastWsHeartbeatAt?: number;
  lastWsMessageAt?: number;
  lastWsEventAt?: number;
  reconnectAttempts: number;
  errorDetail?: string;
}

export interface PrivateHttpResponse {
  ok: boolean;
  status: number;
  data: any;
  headers?: Record<string, any>;
}

export type OkxRawWsTapListener = (
  apiKey: string,
  payload: {
    kind: 'posData' | 'order' | 'fill' | 'posSnapshotEmpty';
    rows: any[];
    ctValLookup?: (instId: string) => number;
  }
) => void;

const okxRawWsTapListeners = new Set<OkxRawWsTapListener>();

export function registerOkxRawWsTap(listener: OkxRawWsTapListener): () => void {
  okxRawWsTapListeners.add(listener);
  return () => okxRawWsTapListeners.delete(listener);
}

function emitOkxRawWsTap(
  apiKey: string,
  kind: 'posData' | 'order' | 'fill' | 'posSnapshotEmpty',
  rows: any[],
  ctValLookup?: (instId: string) => number
): void {
  if (!apiKey) return;
  if (kind !== 'posSnapshotEmpty' && (!Array.isArray(rows) || rows.length === 0)) return;
  for (const listener of okxRawWsTapListeners) {
    try {
      listener(apiKey, { kind, rows, ctValLookup });
    } catch {}
  }
}

const OKX_PRIVATE_WS_URL = 'wss://ws.okx.com:8443/ws/v5/private';
const OKX_SIMULATED_PRIVATE_WS_URL = 'wss://wspap.okx.com:8443/ws/v5/private?brokerId=9999';
const BINANCE_FAPI_BASE = 'https://fapi.binance.com';
const BINANCE_FSTREAM_WS_BASES = [
  'wss://fstream.binance.com/ws',
  'wss://fstream1.binance.com/ws',
  'wss://fstream3.binance.com/ws',
];

const WS_PING_INTERVAL_MS = 15_000; // 每 15 秒发送心跳 ping
const WS_PONG_TIMEOUT_MS = 30_000; // 超 30 秒未收到 pong 判定为僵尸连接
const BINANCE_LISTEN_KEY_RENEW_MS = 25 * 60 * 1000; // 每 25 分钟续期 listenKey（防止 60 分钟过期）
const RECONNECT_CALIBRATION_DELAY_MS = 350; // 重连订阅成功后 350ms 强制触发 REST 全量快照对账
const RECONNECT_BACKOFF_STEPS_MS = [2_000, 5_000, 12_000, 25_000];
const OKX_1000_BASES = new Set(['PEPE', 'SHIB', 'BONK', 'FLOKI', 'LUNC', 'RATS', 'SATS', 'XEC']);

const ipv4DnsCache = new Map<string, { ip: string; expiresAt: number }>();
const IPV4_DNS_CACHE_TTL_MS = 60_000;

const IPV4_DNS_TIMEOUT_MS = 2_500;

function withDnsTimeout<T>(promise: Promise<T>, ms = IPV4_DNS_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const timeoutErr = new Error(`DNS resolution timed out after ${ms}ms`);
      (timeoutErr as NodeJS.ErrnoException).code = 'ETIMEDOUT';
      reject(timeoutErr);
    }, ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function resolveHostToIpv4(host: string): Promise<string | null> {
  const clean = String(host || '').trim();
  if (!clean) return null;
  if (net.isIP(clean) === 4) return clean;
  if (net.isIP(clean) === 6) return null;

  const cached = ipv4DnsCache.get(clean);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.ip;
  }

  try {
    const records = await withDnsTimeout(dns.promises.resolve4(clean), IPV4_DNS_TIMEOUT_MS);
    if (Array.isArray(records) && records.length > 0 && net.isIP(records[0]) === 4) {
      ipv4DnsCache.set(clean, { ip: records[0], expiresAt: Date.now() + IPV4_DNS_CACHE_TTL_MS });
      return records[0];
    }
  } catch {
    // Fallback to OS resolver with family=4
  }

  try {
    const looked = await withDnsTimeout(
      dns.promises.lookup(clean, { family: 4 }),
      IPV4_DNS_TIMEOUT_MS
    );
    if (looked?.address && net.isIP(looked.address) === 4) {
      ipv4DnsCache.set(clean, { ip: looked.address, expiresAt: Date.now() + IPV4_DNS_CACHE_TTL_MS });
      return looked.address;
    }
  } catch {
    // Keep previous cached entry if available
  }

  return cached?.ip ?? null;
}

function createIpv4PinnedLookup(): net.LookupFunction {
  return (hostname, options, callback) => {
    let settled = false;
    const done = (
      err: NodeJS.ErrnoException | null,
      addressOrList: string | dns.LookupAddress[],
      family?: number
    ) => {
      if (settled) return;
      settled = true;
      (callback as unknown as (e: NodeJS.ErrnoException | null, a: any, f?: number) => void)(
        err,
        addressOrList,
        family
      );
    };

    const wantAll =
      typeof options === 'object' && options !== null && Boolean((options as dns.LookupAllOptions).all);
    const clean = String(hostname || '').trim();
    if (net.isIP(clean) === 4) {
      if (wantAll) {
        done(null, [{ address: clean, family: 4 }]);
      } else {
        done(null, clean, 4);
      }
      return;
    }

    const fallbackTimer = setTimeout(() => {
      const err = new Error(`IPv4 DNS lookup timed out for ${clean}`) as NodeJS.ErrnoException;
      err.code = 'ETIMEDOUT';
      done(err, wantAll ? [] : '', 4);
    }, IPV4_DNS_TIMEOUT_MS * 2 + 500);

    resolveHostToIpv4(clean)
      .then((ip) => {
        clearTimeout(fallbackTimer);
        if (settled) return;
        if (ip) {
          if (wantAll) {
            done(null, [{ address: ip, family: 4 }]);
          } else {
            done(null, ip, 4);
          }
          return;
        }
        try {
          dns.lookup(hostname, { family: 4, all: wantAll } as any, (err, addr, fam) => {
            done(err, addr as any, fam);
          });
        } catch (syncErr) {
          done(syncErr as NodeJS.ErrnoException, wantAll ? [] : '', 4);
        }
      })
      .catch((err) => {
        clearTimeout(fallbackTimer);
        done(err as NodeJS.ErrnoException, wantAll ? [] : '', 4);
      });
  };
}

/**
 * 在代理 CONNECT 阶段提前将双栈域名解析为 IPv4 字面量，避免代理服务器（如 127.0.0.1:20550）自行走 IPv6 AAAA 出口；
 * 同时保留原始 host 的 TLS servername 与 HTTP Host 头，确保证书校验与虚拟主机路由正常。
 */
const PROXY_DNS_PROBE_TIMEOUT_MS = 800;

class Ipv4PinnedHttpsProxyAgent<Uri extends string> extends HttpsProxyAgent<Uri> {
  override async connect(
    req: http.ClientRequest,
    opts: Parameters<HttpsProxyAgent<Uri>['connect']>[1]
  ): Promise<net.Socket> {
    const rawHost = typeof opts.host === 'string' ? opts.host.trim() : '';
    if (rawHost && net.isIP(rawHost) === 0) {
      let ipv4: string | null = null;
      try {
        ipv4 = await withDnsTimeout(resolveHostToIpv4(rawHost), PROXY_DNS_PROBE_TIMEOUT_MS);
      } catch {
        ipv4 = null;
      }
      if (ipv4) {
        const nextOpts = {
          ...opts,
          host: ipv4,
          servername: (opts as { servername?: string }).servername || rawHost,
        };
        return super.connect(req, nextOpts);
      }
    }
    return super.connect(req, opts);
  }
}

const proxyAgentCache = new Map<string, HttpsProxyAgent<string>>();
let okxDirectIpv4Agent: https.Agent | null = null;

export interface OkxExpectedEgressInfo {
  expectedIp: string | null;
  proxyConfigured: boolean;
  proxyHost: string | null;
  source: 'ENV' | 'PROBE' | 'CACHE' | 'UNAVAILABLE';
  checkedAt: number;
}

let cachedExpectedEgressInfo: OkxExpectedEgressInfo = {
  expectedIp: null,
  proxyConfigured: false,
  proxyHost: null,
  source: 'UNAVAILABLE',
  checkedAt: 0,
};
let egressProbeInFlight: Promise<OkxExpectedEgressInfo> | null = null;
const EGRESS_CACHE_TTL_MS = 60_000;

let proxyPoolIndex = 0;

function normalizeHttpProxyUrl(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return trimmed;
  } catch {
    return '';
  }
}

export function getSafeProxyHost(proxyUrl?: string | null): string | null {
  const raw = normalizeHttpProxyUrl(String(proxyUrl || ''));
  if (!raw) return null;
  try {
    return new URL(raw).host || null;
  } catch {
    return null;
  }
}

export function getConfiguredProxyPool(): string[] {
  const multiRaw = String(
    process.env.SCOUT_PROXY_URLS ||
      process.env.BINANCE_BAPI_PROXY_URLS ||
      process.env.PROXY_URLS ||
      ''
  ).trim();
  const singleRaw = String(
    process.env.HTTPS_PROXY ||
      process.env.https_proxy ||
      process.env.HTTP_PROXY ||
      process.env.http_proxy ||
      process.env.ALL_PROXY ||
      process.env.all_proxy ||
      ''
  ).trim();
  const unique: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string) => {
    const norm = normalizeHttpProxyUrl(candidate);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      unique.push(norm);
    }
  };
  if (multiRaw) {
    for (const part of multiRaw.split(/[\s,;]+/)) {
      add(part);
    }
  }
  add(singleRaw);
  return unique;
}

export function getConfiguredProxyUrl(): string {
  const pool = getConfiguredProxyPool();
  if (pool.length === 0) return '';
  return pool[proxyPoolIndex % pool.length] || pool[0] || '';
}

export function rotateConfiguredProxyNode(): {
  rotated: boolean;
  activeHost: string | null;
  poolSize: number;
  activeIndex: number;
} {
  const pool = getConfiguredProxyPool();
  if (pool.length <= 1) {
    return {
      rotated: false,
      activeHost: getSafeProxyHost(pool[0]),
      poolSize: pool.length,
      activeIndex: 0,
    };
  }
  proxyPoolIndex = (proxyPoolIndex + 1) % pool.length;
  return {
    rotated: true,
    activeHost: getSafeProxyHost(pool[proxyPoolIndex]),
    poolSize: pool.length,
    activeIndex: proxyPoolIndex,
  };
}

export function getProxyPoolSummary(): {
  poolSize: number;
  activeIndex: number;
  activeHost: string | null;
  hosts: string[];
} {
  const pool = getConfiguredProxyPool();
  const activeIndex = pool.length > 0 ? proxyPoolIndex % pool.length : 0;
  return {
    poolSize: pool.length,
    activeIndex,
    activeHost: pool.length > 0 ? getSafeProxyHost(pool[activeIndex]) : null,
    hosts: pool.map((u) => getSafeProxyHost(u) || 'proxy'),
  };
}

export function getSafeProxyMeta(): { proxyConfigured: boolean; proxyHost: string | null } {
  const raw = getConfiguredProxyUrl();
  if (!raw) return { proxyConfigured: false, proxyHost: null };
  return { proxyConfigured: true, proxyHost: getSafeProxyHost(raw) };
}

export function getProxyAgentForUrl(proxyUrl?: string | null): HttpsProxyAgent<string> | undefined {
  const cleanUrl = normalizeHttpProxyUrl(String(proxyUrl || ''));
  if (!cleanUrl) return undefined;
  let agent = proxyAgentCache.get(cleanUrl);
  if (!agent) {
    agent = new Ipv4PinnedHttpsProxyAgent(cleanUrl);
    proxyAgentCache.set(cleanUrl, agent);
  }
  return agent;
}

export function getSharedProxyAgent(): HttpsProxyAgent<string> | undefined {
  const proxyUrl = getConfiguredProxyUrl();
  if (!proxyUrl) return undefined;
  return getProxyAgentForUrl(proxyUrl);
}

/**
 * 强制走 IPv4 的直连 HTTPS Agent（通过自定义 IPv4 DNS lookup 杜绝双栈网络漂移到 IPv6 导致欧易 50110 频发）
 */
export function getOkxDirectIpv4HttpsAgent(): https.Agent {
  if (!okxDirectIpv4Agent) {
    okxDirectIpv4Agent = new https.Agent({
      keepAlive: true,
      maxSockets: 16,
      maxFreeSockets: 4,
      family: 4,
      lookup: createIpv4PinnedLookup(),
    });
  }
  return okxDirectIpv4Agent;
}

export function getOkxTransportAgent(proxyUrl?: string | null): HttpsProxyAgent<string> | https.Agent {
  if (proxyUrl) {
    const explicitAgent = getProxyAgentForUrl(proxyUrl);
    if (explicitAgent) return explicitAgent;
  }
  return getSharedProxyAgent() || getOkxDirectIpv4HttpsAgent();
}

export function getCachedOkxExpectedEgressInfo(): OkxExpectedEgressInfo {
  const envIp = normalizeIpCandidate(process.env.OKX_EGRESS_IP || process.env.OUTBOUND_IP);
  const { proxyConfigured, proxyHost } = getSafeProxyMeta();
  if (envIp) {
    return {
      expectedIp: envIp,
      proxyConfigured,
      proxyHost,
      source: 'ENV',
      checkedAt: Date.now(),
    };
  }
  return {
    ...cachedExpectedEgressInfo,
    proxyConfigured,
    proxyHost,
  };
}

export async function resolveOkxExpectedEgressIp(
  forceRefresh = false
): Promise<OkxExpectedEgressInfo> {
  const { proxyConfigured, proxyHost } = getSafeProxyMeta();
  const envIp = normalizeIpCandidate(process.env.OKX_EGRESS_IP || process.env.OUTBOUND_IP);
  if (envIp) {
    const info: OkxExpectedEgressInfo = {
      expectedIp: envIp,
      proxyConfigured,
      proxyHost,
      source: 'ENV',
      checkedAt: Date.now(),
    };
    cachedExpectedEgressInfo = info;
    return info;
  }

  const now = Date.now();
  if (
    !forceRefresh &&
    cachedExpectedEgressInfo.expectedIp &&
    cachedExpectedEgressInfo.proxyConfigured === proxyConfigured &&
    cachedExpectedEgressInfo.proxyHost === proxyHost &&
    now - cachedExpectedEgressInfo.checkedAt < EGRESS_CACHE_TTL_MS
  ) {
    return {
      ...cachedExpectedEgressInfo,
      source: 'CACHE',
    };
  }

  if (egressProbeInFlight) {
    return egressProbeInFlight;
  }

  egressProbeInFlight = (async () => {
    const agent = getOkxTransportAgent();
    // 优先探测双栈域名 api64.ipify.org 验证实际双栈通道是否已锁定为 IPv4，再回退纯 IPv4 探测源
    const probeUrls = [
      'https://api64.ipify.org?format=json',
      'https://api4.ipify.org?format=json',
      'https://ipv4.icanhazip.com',
    ];
    let detectedIp: string | null = null;
    for (const probeUrl of probeUrls) {
      try {
        const res = await axios.request({
          url: probeUrl,
          method: 'GET',
          timeout: 3500,
          httpsAgent: agent,
          proxy: false as const,
          validateStatus: () => true,
        });
        if (res.status >= 200 && res.status < 300) {
          const rawCandidate =
            typeof res.data === 'object' && res.data !== null
              ? res.data.ip
              : String(res.data || '');
          const parsed = normalizeIpCandidate(rawCandidate);
          if (parsed) {
            detectedIp = parsed;
            break;
          }
        }
      } catch {
        // try next probe
      }
    }

    const nextInfo: OkxExpectedEgressInfo = {
      expectedIp: detectedIp || cachedExpectedEgressInfo.expectedIp || null,
      proxyConfigured,
      proxyHost,
      source: detectedIp ? 'PROBE' : cachedExpectedEgressInfo.expectedIp ? 'CACHE' : 'UNAVAILABLE',
      checkedAt: Date.now(),
    };
    cachedExpectedEgressInfo = nextInfo;
    return nextInfo;
  })();

  try {
    return await egressProbeInFlight;
  } finally {
    egressProbeInFlight = null;
  }
}

/**
 * 兼容系统代理环境变量且固定 IPv4 出口的私有 REST 请求封装（遵循 HTTPS_PROXY / HTTP_PROXY / ALL_PROXY）
 */
export async function privateHttpRequest(
  url: string,
  options: {
    method: 'GET' | 'POST' | 'PUT' | 'DELETE';
    headers?: Record<string, string>;
    body?: any;
    signal?: AbortSignal;
    timeoutMs?: number;
  }
): Promise<PrivateHttpResponse> {
  const agent = getOkxTransportAgent();
  const res = await axios.request({
    url,
    method: options.method,
    headers: options.headers,
    ...(options.body !== undefined ? { data: options.body } : {}),
    timeout: options.timeoutMs ?? 8000,
    signal: options.signal,
    validateStatus: () => true,
    httpsAgent: agent,
    proxy: false as const,
  });
  return {
    ok: res.status >= 200 && res.status < 300,
    status: res.status,
    data: res.data,
    headers: res.headers as Record<string, any>,
  };
}

function normalizeBinanceSymbol(raw: string): string {
  const clean = String(raw || '').trim().toUpperCase();
  if (!clean) return '';
  return clean.endsWith('USDT') ? clean : `${clean}USDT`;
}

function isPermanentAuthError(exchange: PrivateWsExchange, code?: string | number, msg?: string): boolean {
  const codeStr = String(code ?? '').trim();
  const text = String(msg ?? '').toLowerCase();
  if (exchange === 'OKX') {
    if (['60004', '60005', '60006', '60007', '60009', '60012', '60024', '50110', '50111', '50113', '50114', '50115'].includes(codeStr)) {
      return true;
    }
    return /invalid sign|api key|passphrase|ip.*whitelist|not included in your api key|permission/i.test(text);
  }
  if (['-2014', '-2015', '-1022', '-2010'].includes(codeStr)) {
    return true;
  }
  return /invalid api-key|api-key format invalid|signature for this request|permissions for action/i.test(text);
}

class ScoutPrivateWsSession {
  public readonly config: PrivateWsSessionConfig;
  public readonly credentialFingerprint: string;
  private readonly callbacks: PrivateWsSessionCallbacks;

  private ws: WebSocket | null = null;
  private disposed = false;
  private pingTimer: NodeJS.Timeout | null = null;
  private listenKeyRenewTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconcileDelayTimer: NodeJS.Timeout | null = null;
  private handshakeTimer: NodeJS.Timeout | null = null;

  private currentListenKey: string | null = null;
  private lastPongAt = 0;
  private lastWsHeartbeatAt?: number;
  private lastWsMessageAt?: number;
  private lastWsEventAt?: number;
  private reconnectAttempts = 0;
  private channelState: PrivateWsChannelState = 'REST_FALLBACK';
  private wsConnected = false;
  private errorDetail?: string;
  private connectingFlag = false;
  private binanceHostIndex = 0;
  private subscribedChannels = new Set<string>();
  private endpointUrl?: string;
  private knownPositionAmts = new Map<string, number>();
  private knownOkxPositions = new Map<string, { symbol: string; positionSide: 'LONG' | 'SHORT' }>();

  constructor(
    config: PrivateWsSessionConfig,
    callbacks: PrivateWsSessionCallbacks,
    credentialFingerprint: string
  ) {
    this.config = config;
    this.callbacks = callbacks;
    this.credentialFingerprint = credentialFingerprint;
  }

  public start(): void {
    if (this.disposed) return;
    this.emitState();
    void this.connect();
  }

  public forceReconnect(): void {
    if (this.disposed) return;
    this.reconnectAttempts = 0;
    this.errorDetail = undefined;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.cleanupSocketOnly();
    this.wsConnected = false;
    this.channelState = 'REST_FALLBACK';
    this.emitState();
    void this.connect();
  }

  public getRuntimeInfo(): PrivateWsRuntimeInfo {
    return {
      channelState: this.channelState,
      wsConnected: this.wsConnected,
      accountRole: this.config.accountRole || 'SCOUT',
      subscribedChannels: Array.from(this.subscribedChannels),
      endpoint: this.endpointUrl,
      lastWsHeartbeatAt: this.lastWsHeartbeatAt,
      lastWsMessageAt: this.lastWsMessageAt,
      lastWsEventAt: this.lastWsEventAt,
      reconnectAttempts: this.reconnectAttempts,
      errorDetail: this.errorDetail,
    };
  }

  public dispose(): void {
    this.disposed = true;
    this.clearAllTimers();
    const listenKeyToDelete = this.currentListenKey;
    this.currentListenKey = null;
    this.cleanupSocketOnly();
    this.wsConnected = false;
    this.channelState = 'DISCONNECTED';

    if (this.config.exchange === 'BINANCE' && listenKeyToDelete && this.config.apiKey) {
      void privateHttpRequest(
        `${BINANCE_FAPI_BASE}/fapi/v1/listenKey?listenKey=${encodeURIComponent(listenKeyToDelete)}`,
        {
          method: 'DELETE',
          headers: { 'X-MBX-APIKEY': this.config.apiKey },
          timeoutMs: 4000,
        }
      ).catch(() => {});
    }
  }

  private emitState(): void {
    if (this.disposed) return;
    this.callbacks.onStateChange(this.getRuntimeInfo());
  }

  private emitUnified(
    partial: Omit<UnifiedRealtimeEvent, 'eventId' | 'accountRole' | 'exchange' | 'source'>
  ): void {
    if (this.disposed) return;
    this.lastWsEventAt = partial.timestamp || Date.now();
    if (!this.callbacks.onUnifiedEvent) return;
    const now = partial.timestamp || Date.now();
    this.callbacks.onUnifiedEvent({
      ...partial,
      eventId: `WS_${this.config.exchange}_${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      accountRole: this.config.accountRole || 'SCOUT',
      exchange: this.config.exchange,
      scoutId: this.config.accountRole === 'MAIN_ACCOUNT' ? undefined : this.config.scoutId,
      parentScoutId:
        this.config.accountRole === 'MAIN_ACCOUNT'
          ? undefined
          : this.config.parentScoutId || this.config.scoutId,
      scoutLabel: this.config.label || this.config.scoutId,
      source: 'BACKEND_SCOUT_WS',
      timestamp: now,
    });
  }

  private emitPositionDeltasUnified(channel: string, deltas: PrivateWsPositionDelta[]): void {
    for (const d of deltas) {
      if (d.isOneWayZero && d.positionAmt <= 0) {
        const longKey = `${d.symbol}_LONG`;
        const shortKey = `${d.symbol}_SHORT`;
        const matchedKeys: Array<{ key: string; side: 'LONG' | 'SHORT'; prevAmt: number }> = [];
        for (const [k, side] of [
          [longKey, 'LONG'],
          [shortKey, 'SHORT'],
        ] as const) {
          const amt = this.knownPositionAmts.get(k);
          if (amt !== undefined && amt > 0) {
            matchedKeys.push({ key: k, side, prevAmt: amt });
          }
          this.knownPositionAmts.delete(k);
        }
        const toEmit =
          matchedKeys.length > 0
            ? matchedKeys
            : [{ key: d.key, side: d.positionSide, prevAmt: 0 }];
        for (const item of toEmit) {
          this.emitUnified({
            channel,
            eventType: 'CLOSE',
            symbol: d.symbol,
            positionSide: item.side,
            positionAmt: 0,
            deltaQty: item.prevAmt,
            price: d.markPrice || d.entryPrice,
            entryPrice: d.entryPrice,
            markPrice: d.markPrice,
            leverage: d.leverage,
            marginMode: d.marginMode,
            marginUsdt: d.marginUsdt,
            notionalUsdt: d.notionalUsdt,
            liquidationPrice: d.liquidationPrice,
            openTime: d.openTime,
            timestamp: d.updateTime || Date.now(),
            dedupKey: `${this.config.scoutId}:${this.config.exchange}:${channel}:${item.key}:CLOSE:0`,
            detail: `${d.source} ${d.symbol} ${item.side} (CLOSE -> 0)`,
          });
        }
        continue;
      }

      const prevAmt = this.knownPositionAmts.get(d.key);
      let eventType: UnifiedRealtimeEventType = 'POSITION_SNAPSHOT';
      let deltaQty = d.positionAmt;
      if (d.positionAmt <= 0) {
        eventType = 'CLOSE';
        deltaQty = prevAmt || 0;
        this.knownPositionAmts.delete(d.key);
      } else if (prevAmt === undefined) {
        eventType = 'OPEN';
        this.knownPositionAmts.set(d.key, d.positionAmt);
      } else if (d.positionAmt > prevAmt * 1.005) {
        eventType = 'ADD';
        deltaQty = Math.abs(d.positionAmt - prevAmt);
        this.knownPositionAmts.set(d.key, d.positionAmt);
      } else if (d.positionAmt < prevAmt * 0.995) {
        eventType = 'REDUCE';
        deltaQty = Math.abs(prevAmt - d.positionAmt);
        this.knownPositionAmts.set(d.key, d.positionAmt);
      } else {
        this.knownPositionAmts.set(d.key, d.positionAmt);
        continue;
      }

      this.emitUnified({
        channel,
        eventType,
        symbol: d.symbol,
        positionSide: d.positionSide,
        positionAmt: d.positionAmt,
        deltaQty,
        price: d.markPrice || d.entryPrice,
        entryPrice: d.entryPrice,
        markPrice: d.markPrice,
        leverage: d.leverage,
        marginMode: d.marginMode,
        marginUsdt: d.marginUsdt,
        notionalUsdt: d.notionalUsdt,
        liquidationPrice: d.liquidationPrice,
        openTime: d.openTime,
        timestamp: d.updateTime || Date.now(),
        dedupKey: `${this.config.scoutId}:${this.config.exchange}:${channel}:${d.key}:${eventType}:${d.positionAmt}`,
        detail: `${d.source} ${d.symbol} ${d.positionSide} (${eventType} -> ${d.positionAmt})`,
      });
    }
  }

  private clearAllTimers(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.listenKeyRenewTimer) {
      clearInterval(this.listenKeyRenewTimer);
      this.listenKeyRenewTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.reconcileDelayTimer) {
      clearTimeout(this.reconcileDelayTimer);
      this.reconcileDelayTimer = null;
    }
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  private cleanupSocketOnly(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.listenKeyRenewTimer) {
      clearInterval(this.listenKeyRenewTimer);
      this.listenKeyRenewTimer = null;
    }
    if (this.reconcileDelayTimer) {
      clearTimeout(this.reconcileDelayTimer);
      this.reconcileDelayTimer = null;
    }
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.removeAllListeners();
        if (
          this.ws.readyState === WebSocket.OPEN ||
          this.ws.readyState === WebSocket.CONNECTING
        ) {
          this.ws.terminate();
        }
      } catch {}
      this.ws = null;
    }
  }

  private scheduleReconnect(authError = false, immediate = false): void {
    if (this.disposed) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.wsConnected = false;
    this.channelState = authError ? 'AUTH_OR_NET_ERROR' : 'REST_FALLBACK';
    this.emitState();

    const idx = Math.min(this.reconnectAttempts, RECONNECT_BACKOFF_STEPS_MS.length - 1);
    const baseWait = immediate ? 600 : RECONNECT_BACKOFF_STEPS_MS[idx];
    if (!immediate) {
      this.reconnectAttempts += 1;
    }

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.disposed) {
        void this.connect();
      }
    }, baseWait);
  }

  private scheduleReconnectReconcile(): void {
    if (this.disposed) return;
    if (this.reconcileDelayTimer) {
      clearTimeout(this.reconcileDelayTimer);
    }
    this.reconcileDelayTimer = setTimeout(() => {
      this.reconcileDelayTimer = null;
      if (!this.disposed) {
        this.callbacks.onReconnectReconcile();
      }
    }, RECONNECT_CALIBRATION_DELAY_MS);
  }

  private async connect(): Promise<void> {
    if (this.disposed || this.connectingFlag) return;
    this.connectingFlag = true;
    try {
      this.cleanupSocketOnly();
      this.errorDetail = undefined;
      if (this.config.exchange === 'OKX') {
        await this.connectOkxPrivateWs();
      } else {
        await this.connectBinanceUserStream();
      }
    } catch (err: any) {
      this.errorDetail = `私有 WS 建连异常: ${err?.message || '未知错误'}`;
      this.scheduleReconnect(false);
    } finally {
      this.connectingFlag = false;
    }
  }

  private async connectOkxPrivateWs(): Promise<void> {
    if (this.disposed) return;
    // 确保面值规格缓存已就绪，避免冷启动首帧 positions 推送误按 ctVal=1 换算数量
    if (this.config.ensureOkxInstruments) {
      try {
        await Promise.race([
          this.config.ensureOkxInstruments().catch(() => {}),
          new Promise<void>((resolve) => setTimeout(resolve, 4000)),
        ]);
      } catch {}
      if (this.disposed) return;
    }
    // 预热出口 IP 缓存，以便 50110 报错时能同步给出“配置/预期出口 IP”对比
    void resolveOkxExpectedEgressIp().catch(() => {});
    const agent = getOkxTransportAgent();
    const targetUrl = this.config.isSimulated ? OKX_SIMULATED_PRIVATE_WS_URL : OKX_PRIVATE_WS_URL;
    this.endpointUrl = targetUrl;
    this.subscribedChannels.clear();
    const ws = new WebSocket(targetUrl, {
      agent,
      family: 4,
      lookup: createIpv4PinnedLookup(),
      handshakeTimeout: 10_000,
    });
    this.ws = ws;
    this.lastPongAt = Date.now();

    // 握手看门狗：避免代理或半开套接字长期卡死在 CONNECTING 状态
    this.handshakeTimer = setTimeout(() => {
      this.handshakeTimer = null;
      if (this.disposed || this.ws !== ws) return;
      if (ws.readyState === WebSocket.CONNECTING) {
        this.errorDetail = '欧易私有 WS 握手超时 (>15s)，强制重连';
        this.cleanupSocketOnly();
        this.scheduleReconnect(false);
      }
    }, 15_000);
    this.handshakeTimer.unref?.();

    ws.on('open', () => {
      if (this.handshakeTimer) {
        clearTimeout(this.handshakeTimer);
        this.handshakeTimer = null;
      }
      if (this.disposed || this.ws !== ws) return;
      this.lastPongAt = Date.now();
      try {
        const timestamp = Math.floor(Date.now() / 1000).toString();
        const sign = crypto
          .createHmac('sha256', this.config.apiSecret)
          .update(`${timestamp}GET/users/self/verify`)
          .digest('base64');
        ws.send(
          JSON.stringify({
            op: 'login',
            args: [
              {
                apiKey: this.config.apiKey,
                passphrase: this.config.passphrase || '',
                timestamp,
                sign,
              },
            ],
          })
        );
      } catch (err: any) {
        this.errorDetail = `欧易 WS 鉴权签名或发送失败: ${err?.message || '未知错误'}`;
        this.cleanupSocketOnly();
        this.scheduleReconnect(false);
      }
    });

    ws.on('message', (rawData: WebSocket.RawData) => {
      if (this.disposed || this.ws !== ws) return;
      try {
        const text = typeof rawData === 'string' ? rawData : rawData.toString('utf8');
        const now = Date.now();
        this.lastWsMessageAt = now;

        if (text === 'pong') {
          this.lastPongAt = now;
          this.lastWsHeartbeatAt = now;
          this.emitState();
          return;
        }

      let msg: any = null;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.event === 'login') {
        if (String(msg.code) === '0') {
          this.errorDetail = undefined;
          this.lastPongAt = now;
          this.lastWsHeartbeatAt = now;
          const coreArgs: Array<Record<string, string>> = [
            { channel: 'positions', instType: 'SWAP' },
            { channel: 'orders', instType: 'SWAP' },
            { channel: 'balance_and_position' },
            { channel: 'account', ccy: 'USDT' },
          ];
          try {
            ws.send(
              JSON.stringify({
                op: 'subscribe',
                args: coreArgs,
              })
            );
            // 可选订阅 fills 成交明细频道（单独发送，避免若账户权限不支持 fills 时连带拒绝核心频道）
            if (this.config.enableFillsChannel !== false) {
              ws.send(
                JSON.stringify({
                  op: 'subscribe',
                  args: [{ channel: 'fills', instType: 'SWAP' }],
                })
              );
            }
          } catch {}
        } else {
          const isAuth = isPermanentAuthError('OKX', msg.code, msg.msg);
          if (isOkxIpWhitelistError(msg.code, msg.msg)) {
            const egress = getCachedOkxExpectedEgressInfo();
            this.errorDetail = formatOkxIpWhitelistMessage({
              prefix: '欧易私有 WS IP 白名单拦截',
              errCode: msg.code || '50110',
              rawMessage: String(msg.msg || ''),
              expectedEgressIp: egress.expectedIp,
              proxyConfigured: egress.proxyConfigured,
              proxyHost: egress.proxyHost,
            });
            if (!egress.expectedIp) {
              void resolveOkxExpectedEgressIp(true).then((fresh) => {
                if (!this.disposed && fresh.expectedIp && this.errorDetail?.includes('50110')) {
                  this.errorDetail = formatOkxIpWhitelistMessage({
                    prefix: '欧易私有 WS IP 白名单拦截',
                    errCode: msg.code || '50110',
                    rawMessage: String(msg.msg || ''),
                    expectedEgressIp: fresh.expectedIp,
                    proxyConfigured: fresh.proxyConfigured,
                    proxyHost: fresh.proxyHost,
                  });
                  this.emitState();
                }
              }).catch(() => {});
            }
          } else {
            this.errorDetail = `欧易私有 WS 鉴权失败 [${msg.code || 'ERR'}]: ${
              msg.msg || '请检查只读 API Key / Secret / Passphrase'
            }`;
          }
          this.cleanupSocketOnly();
          this.scheduleReconnect(isAuth);
        }
        return;
      }

      if (msg.event === 'subscribe') {
        const subChannel = String(msg.arg?.channel || '').toLowerCase();
        if (subChannel) {
          this.subscribedChannels.add(subChannel);
        }
        const wasConnected = this.wsConnected;
        this.wsConnected = true;
        this.channelState = 'WS_CONNECTED';
        this.reconnectAttempts = 0;
        this.errorDetail = undefined;
        this.lastPongAt = now;
        this.lastWsHeartbeatAt = now;
        this.emitState();
        if (!wasConnected) {
          this.emitUnified({
            channel: subChannel || 'system',
            eventType: 'RECONNECT_RECONCILE',
            symbol: 'SYSTEM',
            timestamp: now,
            dedupKey: `${this.config.scoutId}:OKX:CONNECTED:${Math.floor(now / 1500)}`,
            detail: `欧易私有 WS 已订阅 [${Array.from(this.subscribedChannels).join(', ')}]`,
          });
          // 每次订阅成功第 1 秒强制触发一次私有 REST 全量对账
          this.scheduleReconnectReconcile();
        }
        return;
      }

      if (msg.event === 'error') {
        const errChannel = String(msg.arg?.channel || '').toLowerCase();
        // fills 属于增强型辅助成交通道；若仅 fills 订阅被账号权限或平台拒绝，不影响核心仓位/订单实时推送
        if (errChannel === 'fills') {
          this.emitState();
          return;
        }
        const isAuth = isPermanentAuthError('OKX', msg.code, msg.msg);
        if (isOkxIpWhitelistError(msg.code, msg.msg)) {
          const egress = getCachedOkxExpectedEgressInfo();
          this.errorDetail = formatOkxIpWhitelistMessage({
            prefix: '欧易私有 WS 通道 IP 受限',
            errCode: msg.code || '50110',
            rawMessage: String(msg.msg || ''),
            expectedEgressIp: egress.expectedIp,
            proxyConfigured: egress.proxyConfigured,
            proxyHost: egress.proxyHost,
          });
          if (!egress.expectedIp) {
            void resolveOkxExpectedEgressIp(true).then((fresh) => {
              if (!this.disposed && fresh.expectedIp && this.errorDetail?.includes('50110')) {
                this.errorDetail = formatOkxIpWhitelistMessage({
                  prefix: '欧易私有 WS 通道 IP 受限',
                  errCode: msg.code || '50110',
                  rawMessage: String(msg.msg || ''),
                  expectedEgressIp: fresh.expectedIp,
                  proxyConfigured: fresh.proxyConfigured,
                  proxyHost: fresh.proxyHost,
                });
                this.emitState();
              }
            }).catch(() => {});
          }
        } else {
          this.errorDetail = `欧易私有 WS 通道报错 [${msg.code || 'ERR'}]: ${msg.msg || '连接异常'}`;
        }
        const isCoreChannel =
          !errChannel ||
          errChannel === 'positions' ||
          errChannel === 'orders' ||
          errChannel === 'balance_and_position' ||
          errChannel === 'account';
        if (isAuth) {
          this.channelState = 'AUTH_OR_NET_ERROR';
        }
        if (!this.wsConnected || isAuth || isCoreChannel) {
          this.wsConnected = false;
          this.cleanupSocketOnly();
          this.scheduleReconnect(isAuth);
          return;
        }
        this.emitState();
        return;
      }

      const channel = String(msg.arg?.channel || '').toLowerCase();
      if (channel === 'positions' && Array.isArray(msg.data)) {
        this.lastPongAt = now;
        this.lastWsHeartbeatAt = now;
        this.lastWsEventAt = now;
        if (msg.data.length > 0) {
          emitOkxRawWsTap(this.config.apiKey, 'posData', msg.data, this.config.okxCtValLookup);
        } else {
          emitOkxRawWsTap(this.config.apiKey, 'posSnapshotEmpty', [], this.config.okxCtValLookup);
        }
        let deltas = this.parseOkxPositionDeltas(msg.data);
        if (msg.data.length === 0 && this.knownOkxPositions.size > 0) {
          const cleared: PrivateWsPositionDelta[] = [];
          for (const [k, meta] of this.knownOkxPositions.entries()) {
            cleared.push({
              key: k,
              symbol: meta.symbol,
              positionSide: meta.positionSide,
              positionAmt: 0,
              entryPrice: 0,
              markPrice: 0,
              unRealizedProfit: 0,
              updateTime: now,
              source: '欧易私有WS推送',
            });
          }
          this.knownOkxPositions.clear();
          deltas = cleared;
        }
        if (deltas.length > 0) {
          this.emitPositionDeltasUnified('positions', deltas);
          this.callbacks.onPositionDeltas(deltas);
        } else {
          this.emitState();
        }
      } else if (channel === 'balance_and_position' && Array.isArray(msg.data)) {
        this.lastPongAt = now;
        this.lastWsHeartbeatAt = now;
        const pickFinite = (...vals: unknown[]): number | null => {
          for (const v of vals) {
            if (v === null || v === undefined) continue;
            const s = String(v).trim();
            if (!s) continue;
            const n = Number(s);
            if (Number.isFinite(n)) return n;
          }
          return null;
        };
        for (const row of msg.data) {
          if (Array.isArray(row?.balData)) {
            const usdt = row.balData.find(
              (b: any) => String(b?.ccy || '').toUpperCase() === 'USDT'
            );
            if (usdt) {
              const cashBal = pickFinite(usdt.cashBal, usdt.eq);
              const availBal = pickFinite(usdt.availEq, usdt.availBal, usdt.cashBal);
              const usedMargin = pickFinite(usdt.frozenBal, usdt.imr, usdt.isoEq);
              if (availBal !== null || cashBal !== null) {
                const avail = Math.round((availBal ?? cashBal ?? 0) * 100) / 100;
                const total = Math.round((cashBal ?? avail) * 100) / 100;
                const used = usedMargin !== null ? Math.round(usedMargin * 100) / 100 : undefined;
                this.callbacks.onBalanceUpdate({
                  availableUsdt: avail,
                  totalWalletUsdt: total,
                  ...(used !== undefined ? { usedMarginUsdt: used } : {}),
                  updatedAt: now,
                });
                this.emitUnified({
                  channel: 'balance_and_position',
                  eventType: 'BALANCE_UPDATE',
                  symbol: 'USDT',
                  availableUsdt: avail,
                  timestamp: Number(row?.pTime || now) || now,
                  dedupKey: `${this.config.scoutId}:OKX:BAL:${Math.floor(now / 1000)}`,
                });
              }
            }
          }
          if (Array.isArray(row?.posData) && row.posData.length > 0) {
            emitOkxRawWsTap(this.config.apiKey, 'posData', row.posData, this.config.okxCtValLookup);
            const deltas = this.parseOkxPositionDeltas(row.posData);
            if (deltas.length > 0) {
              this.emitPositionDeltasUnified('balance_and_position', deltas);
              this.callbacks.onPositionDeltas(deltas);
            }
          }
        }
      } else if (channel === 'account' && Array.isArray(msg.data)) {
        this.lastPongAt = now;
        this.lastWsHeartbeatAt = now;
        const pickFinite = (...vals: unknown[]): number | null => {
          for (const v of vals) {
            if (v === null || v === undefined) continue;
            const s = String(v).trim();
            if (!s) continue;
            const n = Number(s);
            if (Number.isFinite(n)) return n;
          }
          return null;
        };
        for (const row of msg.data) {
          const details = Array.isArray(row?.details) ? row.details : [];
          const usdt = details.find((d: any) => String(d?.ccy || '').toUpperCase() === 'USDT');
          if (usdt || pickFinite(row?.totalEq) !== null) {
            const avail = pickFinite(usdt?.availEq, usdt?.availBal, row?.availEq, usdt?.cashBal);
            const eq = pickFinite(usdt?.eq, row?.totalEq, usdt?.cashBal, avail);
            const usedMargin = pickFinite(usdt?.frozenBal, usdt?.imr, usdt?.isoEq, row?.isoEq);
            if (avail !== null || eq !== null) {
              const resolvedAvail = Math.round((avail ?? eq ?? 0) * 100) / 100;
              const resolvedTotal = Math.round((eq ?? resolvedAvail) * 100) / 100;
              const resolvedUsed = usedMargin !== null ? Math.round(usedMargin * 100) / 100 : undefined;
              const ts = Number(row?.uTime || now) || now;
              this.callbacks.onBalanceUpdate({
                availableUsdt: resolvedAvail,
                totalWalletUsdt: resolvedTotal,
                ...(resolvedUsed !== undefined ? { usedMarginUsdt: resolvedUsed } : {}),
                updatedAt: ts,
              });
              this.emitUnified({
                channel: 'account',
                eventType: 'BALANCE_UPDATE',
                symbol: 'USDT',
                availableUsdt: resolvedAvail,
                timestamp: ts,
                dedupKey: `${this.config.scoutId}:OKX:ACCT:${Math.floor(now / 1000)}`,
              });
            }
          }
        }
      } else if (channel === 'orders' && Array.isArray(msg.data)) {
        this.lastPongAt = now;
        this.lastWsHeartbeatAt = now;
        emitOkxRawWsTap(this.config.apiKey, 'order', msg.data);
        for (const ord of msg.data) {
          const st = String(ord?.state || '').toLowerCase();
          const sym = this.normalizeOkxSymbol(String(ord?.instId || ''));
          const pSideRaw = String(ord?.posSide || '').toLowerCase();
          const pSide =
            pSideRaw === 'long' ? 'LONG' : pSideRaw === 'short' ? 'SHORT' : undefined;
          const ordTime = Number(ord?.uTime || now) || now;
          if (sym) {
            this.emitUnified({
              channel: 'orders',
              eventType: st === 'filled' || st === 'partially_filled' ? 'FILL' : 'ORDER_UPDATE',
              symbol: sym,
              positionSide: pSide,
              price: parseFloat(String(ord?.avgPx || ord?.px || '0')) || undefined,
              deltaQty: parseFloat(String(ord?.fillSz || ord?.sz || '0')) || undefined,
              realizedPnl: parseFloat(String(ord?.pnl || '0')) || undefined,
              orderId: String(ord?.ordId || ''),
              orderStatus: st.toUpperCase(),
              timestamp: ordTime,
              dedupKey: `${this.config.scoutId}:OKX:ORD:${ord?.ordId || sym}:${st}:${ord?.fillSz || '0'}`,
              detail: `OKX 订单 ${sym} ${pSide || ''} [${st}]`,
            });
          }
          if (st === 'filled' || st === 'partially_filled') {
            if (sym) {
              this.callbacks.onOrderFillHint({
                symbol: sym,
                positionSide: pSide,
                timestamp: ordTime,
              });
            }
          }
        }
      } else if (channel === 'fills' && Array.isArray(msg.data)) {
        this.lastPongAt = now;
        this.lastWsHeartbeatAt = now;
        emitOkxRawWsTap(this.config.apiKey, 'fill', msg.data);
        for (const fill of msg.data) {
          const sym = this.normalizeOkxSymbol(String(fill?.instId || ''));
          if (!sym) continue;
          const pSideRaw = String(fill?.posSide || '').toLowerCase();
          const pSide =
            pSideRaw === 'long' ? 'LONG' : pSideRaw === 'short' ? 'SHORT' : undefined;
          const ts = Number(fill?.ts || now) || now;
          this.emitUnified({
            channel: 'fills',
            eventType: 'FILL',
            symbol: sym,
            positionSide: pSide,
            price: parseFloat(String(fill?.fillPx || '0')) || undefined,
            deltaQty: parseFloat(String(fill?.fillSz || '0')) || undefined,
            realizedPnl: parseFloat(String(fill?.fillPnl || '0')) || undefined,
            orderId: String(fill?.ordId || ''),
            orderStatus: 'FILLED',
            timestamp: ts,
            dedupKey: `${this.config.scoutId}:OKX:FILL:${fill?.tradeId || fill?.ordId || sym}:${ts}`,
            detail: `OKX 成交 ${sym} ${pSide || ''} @ ${fill?.fillPx || '--'}`,
          });
          this.callbacks.onOrderFillHint({
            symbol: sym,
            positionSide: pSide,
            timestamp: ts,
          });
        }
      }
      } catch (err: any) {
        this.errorDetail = `欧易 WS 消息解析异常: ${err?.message || '数据异常'}`;
      }
    });

    ws.on('error', (err: any) => {
      if (this.disposed || this.ws !== ws) return;
      this.errorDetail = `欧易私有 WS 网络异常: ${err?.message || '连接中断'}`;
    });

    ws.on('close', (code: number) => {
      if (this.handshakeTimer) {
        clearTimeout(this.handshakeTimer);
        this.handshakeTimer = null;
      }
      if (this.disposed || this.ws !== ws) return;
      if (!this.errorDetail) {
        this.errorDetail = `欧易私有 WS 连接断开 (code ${code})，已切换 REST 兜底并自动重连`;
      }
      this.cleanupSocketOnly();
      const isAuth = /鉴权失败|6000|5011|白名单|whitelist/i.test(this.errorDetail);
      this.scheduleReconnect(isAuth);
    });

    // 每 20 秒发送应用层 'ping'，超过 45 秒未收到 'pong' 判定为僵尸连接强制重连
    this.pingTimer = setInterval(() => {
      if (this.disposed || this.ws !== ws) return;
      const elapsed = Date.now() - this.lastPongAt;
      if (elapsed > WS_PONG_TIMEOUT_MS) {
        this.errorDetail = '欧易私有 WS 心跳超时（>45秒无pong），判定僵尸连接已强制重连';
        this.cleanupSocketOnly();
        this.scheduleReconnect(false);
        return;
      }
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send('ping');
        } catch {}
      }
    }, WS_PING_INTERVAL_MS);
    this.pingTimer.unref?.();
  }

  private async connectBinanceUserStream(): Promise<void> {
    if (this.disposed) return;
    let listenKey = '';
    try {
      const res = await privateHttpRequest(`${BINANCE_FAPI_BASE}/fapi/v1/listenKey`, {
        method: 'POST',
        headers: { 'X-MBX-APIKEY': this.config.apiKey },
        timeoutMs: 8000,
      });
      if (!res.ok || !res.data?.listenKey) {
        const code = res.data?.code ?? res.status;
        const msg = res.data?.msg || res.data?.message || `HTTP ${res.status}`;
        const isAuth = res.status === 401 || res.status === 403 || isPermanentAuthError('BINANCE', code, msg);
        this.errorDetail = isAuth
          ? `币安只读 API 鉴权或 IP 白名单异常 [${code}]: ${msg}`
          : `币安申请 UserStream listenKey 失败 [${code}]: ${msg}`;
        this.scheduleReconnect(isAuth);
        return;
      }
      listenKey = String(res.data.listenKey).trim();
    } catch (err: any) {
      this.errorDetail = `币安申请 UserStream listenKey 网络异常: ${err?.message || '请求超时'}`;
      this.scheduleReconnect(false);
      return;
    }

    if (this.disposed) return;
    this.currentListenKey = listenKey;

    const agent = getOkxTransportAgent();
    const baseWs = BINANCE_FSTREAM_WS_BASES[this.binanceHostIndex % BINANCE_FSTREAM_WS_BASES.length];
    const wsUrl = `${baseWs}/${encodeURIComponent(listenKey)}`;
    this.endpointUrl = baseWs;
    this.subscribedChannels = new Set(['ACCOUNT_UPDATE', 'ORDER_TRADE_UPDATE', 'TRADE_LITE']);
    const ws = new WebSocket(wsUrl, {
      agent,
      family: 4,
      lookup: createIpv4PinnedLookup(),
      handshakeTimeout: 10_000,
    });
    this.ws = ws;
    this.lastPongAt = Date.now();

    // 握手看门狗：防止网络挂起导致长期停留在 CONNECTING
    this.handshakeTimer = setTimeout(() => {
      this.handshakeTimer = null;
      if (this.disposed || this.ws !== ws) return;
      if (ws.readyState === WebSocket.CONNECTING) {
        this.errorDetail = '币安 UserStream WS 握手超时 (>15s)，强制重连';
        this.cleanupSocketOnly();
        this.scheduleReconnect(false);
      }
    }, 15_000);
    this.handshakeTimer.unref?.();

    ws.on('open', () => {
      if (this.handshakeTimer) {
        clearTimeout(this.handshakeTimer);
        this.handshakeTimer = null;
      }
      if (this.disposed || this.ws !== ws) return;
      const now = Date.now();
      this.wsConnected = true;
      this.channelState = 'WS_CONNECTED';
      this.reconnectAttempts = 0;
      this.errorDetail = undefined;
      this.lastPongAt = now;
      this.lastWsHeartbeatAt = now;
      this.emitState();
      this.emitUnified({
        channel: 'USER_DATA_STREAM',
        eventType: 'RECONNECT_RECONCILE',
        symbol: 'SYSTEM',
        timestamp: now,
        dedupKey: `${this.config.scoutId}:BINANCE:CONNECTED:${Math.floor(now / 1500)}`,
        detail: `币安 UserStream WS 已连通 (${baseWs})`,
      });
      // 每次连接/重连成功第 1 秒强制触发 REST 全量对账
      this.scheduleReconnectReconcile();
    });

    ws.on('pong', () => {
      if (this.disposed || this.ws !== ws) return;
      const now = Date.now();
      this.lastPongAt = now;
      this.lastWsHeartbeatAt = now;
      this.emitState();
    });

    ws.on('message', (rawData: WebSocket.RawData) => {
      if (this.disposed || this.ws !== ws) return;
      try {
        const text = typeof rawData === 'string' ? rawData : rawData.toString('utf8');
        const now = Date.now();
        this.lastWsMessageAt = now;
        this.lastPongAt = now;
        this.lastWsHeartbeatAt = now;

      let msg: any = null;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      const eventType = String(msg.e || '');
      if (eventType === 'listenKeyExpired') {
        this.errorDetail = '币安 UserStream listenKey 已过期，正在自动重建连接...';
        this.currentListenKey = null;
        this.cleanupSocketOnly();
        this.scheduleReconnect(false, true);
        return;
      }

      if (eventType === 'ACCOUNT_UPDATE') {
        this.lastWsEventAt = Number(msg.E || now) || now;
        const positionsRaw = Array.isArray(msg.a?.P) ? msg.a.P : [];
        if (positionsRaw.length > 0) {
          const deltas = this.parseBinanceAccountUpdatePositions(positionsRaw, Number(msg.E || now));
          if (deltas.length > 0) {
            this.emitPositionDeltasUnified('ACCOUNT_UPDATE', deltas);
            this.callbacks.onPositionDeltas(deltas);
          }
        }
        const balancesRaw = Array.isArray(msg.a?.B) ? msg.a.B : [];
        const usdtBal = balancesRaw.find(
          (b: any) => String(b?.a || '').toUpperCase() === 'USDT'
        );
        if (usdtBal) {
          const wallet = parseFloat(String(usdtBal.wb ?? ''));
          const crossWallet = parseFloat(String(usdtBal.cw ?? ''));
          const avail = Number.isFinite(crossWallet)
            ? crossWallet
            : Number.isFinite(wallet)
              ? wallet
              : null;
          if (avail !== null) {
            this.callbacks.onBalanceUpdate({
              availableUsdt: avail,
              totalWalletUsdt: Number.isFinite(wallet) ? wallet : avail,
              updatedAt: now,
            });
            this.emitUnified({
              channel: 'ACCOUNT_UPDATE',
              eventType: 'BALANCE_UPDATE',
              symbol: 'USDT',
              availableUsdt: avail,
              timestamp: Number(msg.E || now) || now,
              dedupKey: `${this.config.scoutId}:BINANCE:BAL:${Math.floor(now / 1000)}`,
            });
          }
        }
        this.emitState();
        return;
      }

      if (eventType === 'ORDER_TRADE_UPDATE') {
        const o = msg.o;
        const execStatus = String(o?.X || '').toUpperCase();
        const sym = normalizeBinanceSymbol(String(o?.s || ''));
        const psRaw = String(o?.ps || 'BOTH').toUpperCase();
        const pSide = psRaw === 'LONG' ? 'LONG' : psRaw === 'SHORT' ? 'SHORT' : undefined;
        const ts = Number(msg.E || o?.T || now) || now;
        if (sym) {
          this.emitUnified({
            channel: 'ORDER_TRADE_UPDATE',
            eventType: execStatus === 'FILLED' || execStatus === 'PARTIALLY_FILLED' ? 'FILL' : 'ORDER_UPDATE',
            symbol: sym,
            positionSide: pSide,
            price: parseFloat(String(o?.ap || o?.L || o?.p || '0')) || undefined,
            deltaQty: parseFloat(String(o?.l || o?.z || o?.q || '0')) || undefined,
            realizedPnl: parseFloat(String(o?.rp || '0')) || undefined,
            orderId: String(o?.i || ''),
            orderStatus: execStatus,
            timestamp: ts,
            dedupKey: `${this.config.scoutId}:BINANCE:ORD:${o?.i || sym}:${execStatus}:${o?.z || '0'}`,
            detail: `币安订单 ${sym} ${pSide || ''} [${execStatus}]`,
          });
        }
        if (execStatus === 'FILLED' || execStatus === 'PARTIALLY_FILLED') {
          if (sym) {
            const rpNum = parseFloat(String(o?.rp ?? '0'));
            this.callbacks.onOrderFillHint({
              symbol: sym,
              positionSide: pSide,
              reduceOnly: Boolean(o?.R),
              realizedPnl: Number.isFinite(rpNum) ? rpNum : undefined,
              timestamp: ts,
            });
          }
        }
        return;
      }

      if (eventType === 'TRADE_LITE') {
        const sym = normalizeBinanceSymbol(String(msg.s || ''));
        if (sym) {
          const ts = Number(msg.E || msg.T || now) || now;
          this.emitUnified({
            channel: 'TRADE_LITE',
            eventType: 'FILL',
            symbol: sym,
            price: parseFloat(String(msg.L || msg.p || '0')) || undefined,
            deltaQty: parseFloat(String(msg.l || msg.q || '0')) || undefined,
            orderId: String(msg.i || ''),
            orderStatus: 'FILLED',
            timestamp: ts,
            dedupKey: `${this.config.scoutId}:BINANCE:TL:${msg.t || msg.i || sym}:${ts}`,
            detail: `币安极速成交 ${sym} @ ${msg.L || msg.p || '--'}`,
          });
          this.callbacks.onOrderFillHint({
            symbol: sym,
            timestamp: ts,
          });
        }
      }
      } catch (err: any) {
        this.errorDetail = `币安 UserStream WS 消息解析异常: ${err?.message || '数据异常'}`;
      }
    });

    ws.on('error', (err: any) => {
      if (this.disposed || this.ws !== ws) return;
      this.errorDetail = `币安 UserStream WS 网络异常: ${err?.message || '连接中断'}`;
    });

    ws.on('close', (code: number) => {
      if (this.handshakeTimer) {
        clearTimeout(this.handshakeTimer);
        this.handshakeTimer = null;
      }
      if (this.disposed || this.ws !== ws) return;
      this.binanceHostIndex += 1;
      if (!this.errorDetail) {
        this.errorDetail = `币安 UserStream WS 断开 (code ${code})，已切换备用节点与 REST 兜底自动重连`;
      }
      this.cleanupSocketOnly();
      this.scheduleReconnect(false);
    });

    // WS 帧级保活心跳（20s ping / 45s 僵尸检测）
    this.pingTimer = setInterval(() => {
      if (this.disposed || this.ws !== ws) return;
      if (Date.now() - this.lastPongAt > WS_PONG_TIMEOUT_MS) {
        this.errorDetail = '币安 UserStream WS 心跳超时（>45秒无响应），强制重建连接';
        this.cleanupSocketOnly();
        this.scheduleReconnect(false);
        return;
      }
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.ping();
        } catch {}
      }
    }, WS_PING_INTERVAL_MS);
    this.pingTimer.unref?.();

    // 每 25 分钟自动 PUT /fapi/v1/listenKey 续期
    this.listenKeyRenewTimer = setInterval(() => {
      if (this.disposed || !this.currentListenKey) return;
      void (async () => {
        try {
          const renewRes = await privateHttpRequest(
            `${BINANCE_FAPI_BASE}/fapi/v1/listenKey?listenKey=${encodeURIComponent(
              this.currentListenKey || ''
            )}`,
            {
              method: 'PUT',
              headers: { 'X-MBX-APIKEY': this.config.apiKey },
              timeoutMs: 8000,
            }
          );
          const hasErrCode = typeof renewRes.data?.code === 'number' && renewRes.data.code < 0;
          if (!renewRes.ok || hasErrCode) {
            const code = renewRes.data?.code ?? renewRes.status;
            const msg = renewRes.data?.msg || renewRes.data?.message || `HTTP ${renewRes.status}`;
            const isAuth =
              renewRes.status === 401 ||
              renewRes.status === 403 ||
              isPermanentAuthError('BINANCE', code, msg);
            this.errorDetail = isAuth
              ? `币安 listenKey 续期鉴权/IP异常 [${code}]: ${msg}`
              : `币安 listenKey 续期失效 [${code}]: ${msg}，正在自动重建连接...`;
            this.currentListenKey = null;
            this.wsConnected = false;
            this.cleanupSocketOnly();
            this.scheduleReconnect(isAuth, true);
          }
        } catch (err: any) {
          this.errorDetail = `币安 listenKey 续期网络异常: ${err?.message || '请求超时'}，准备重连`;
        }
      })();
    }, BINANCE_LISTEN_KEY_RENEW_MS);
    this.listenKeyRenewTimer.unref?.();
  }

  private normalizeOkxSymbol(rawInstId: string): string {
    const instId = String(rawInstId || '').toUpperCase();
    if (!instId.includes('-USDT')) return '';
    const rawBase = instId.split('-')[0];
    return OKX_1000_BASES.has(rawBase) ? `1000${rawBase}USDT` : `${rawBase}USDT`;
  }

  private parseOkxPositionDeltas(rows: any[]): PrivateWsPositionDelta[] {
    const deltas: PrivateWsPositionDelta[] = [];
    for (const item of rows) {
      if (!item || typeof item !== 'object') continue;
      const instId = String(item.instId || '').toUpperCase();
      if (!instId.includes('-USDT')) continue;
      const cleanSymbol = this.normalizeOkxSymbol(instId);
      if (!cleanSymbol) continue;

      const rawPos = parseFloat(String(item.pos ?? item.availPos ?? '0'));
      if (!Number.isFinite(rawPos)) continue;

      const rawBase = instId.split('-')[0];
      const isMapped1000 = !instId.startsWith('1000') && cleanSymbol.startsWith('1000');
      const scaleFactor = isMapped1000 ? 1000 : 1;
      const ctVal = this.config.okxCtValLookup ? this.config.okxCtValLookup(instId) : 1;
      const qty = (Math.abs(rawPos) * ctVal) / scaleFactor;

      const rawSide = String(item.posSide || 'net').toLowerCase();
      const rawEntry = parseFloat(String(item.avgPx || item.openAvgPx || '0')) || 0;
      const rawMark = parseFloat(String(item.markPx || item.last || rawEntry || '0')) || rawEntry;
      const entryPrice = rawEntry * scaleFactor;
      const markPrice = rawMark * scaleFactor;
      const unRealizedProfit = parseFloat(String(item.upl || '0')) || 0;
      const updateTime = Number(item.uTime || item.cTime || Date.now()) || Date.now();
      const rawOpenTime = Number(item.cTime || item.openTime || 0);
      const openTime = Number.isFinite(rawOpenTime) && rawOpenTime > 0 ? rawOpenTime : undefined;
      const rawLever = parseFloat(String(item.lever ?? ''));
      const leverage = Number.isFinite(rawLever) && rawLever > 0 ? rawLever : undefined;
      const rawMgnMode = String(item.mgnMode || '').toLowerCase();
      const marginMode: 'CROSS' | 'ISOLATED' | undefined =
        rawMgnMode === 'isolated' ? 'ISOLATED' : rawMgnMode === 'cross' ? 'CROSS' : undefined;
      const rawMargin = parseFloat(String(item.imr ?? item.margin ?? ''));
      const marginUsdt = Number.isFinite(rawMargin) && rawMargin > 0 ? rawMargin : undefined;
      const rawLiq = parseFloat(String(item.liqPx ?? ''));
      const liquidationPrice =
        Number.isFinite(rawLiq) && rawLiq > 0 ? rawLiq * scaleFactor : undefined;
      const rawNotional = parseFloat(String(item.notionalUsd ?? ''));
      const notionalUsdt =
        Number.isFinite(rawNotional) && rawNotional > 0 ? rawNotional : undefined;

      if (Math.abs(rawPos) === 0) {
        if (rawSide === 'long' || rawSide === 'short') {
          const pSide: 'LONG' | 'SHORT' = rawSide === 'long' ? 'LONG' : 'SHORT';
          this.knownOkxPositions.delete(`${cleanSymbol}_${pSide}`);
          deltas.push({
            key: `${cleanSymbol}_${pSide}`,
            symbol: cleanSymbol,
            positionSide: pSide,
            positionAmt: 0,
            entryPrice,
            markPrice,
            unRealizedProfit: 0,
            updateTime,
            source: '欧易私有WS推送',
          });
        } else {
          // 单向净持仓模式平仓归零：明确推送多/空双键归零，确保无论此前推导为何方向均立即清理
          for (const pSide of ['LONG', 'SHORT'] as const) {
            this.knownOkxPositions.delete(`${cleanSymbol}_${pSide}`);
            deltas.push({
              key: `${cleanSymbol}_${pSide}`,
              symbol: cleanSymbol,
              positionSide: pSide,
              positionAmt: 0,
              entryPrice,
              markPrice,
              unRealizedProfit: 0,
              updateTime,
              source: '欧易私有WS推送',
              isOneWayZero: true,
            });
          }
        }
        continue;
      }

      const positionSide: 'LONG' | 'SHORT' =
        rawSide === 'long'
          ? 'LONG'
          : rawSide === 'short'
            ? 'SHORT'
            : rawPos > 0
              ? 'LONG'
              : 'SHORT';

      const posKey = `${cleanSymbol}_${positionSide}`;
      this.knownOkxPositions.set(posKey, { symbol: cleanSymbol, positionSide });

      deltas.push({
        key: posKey,
        symbol: cleanSymbol,
        positionSide,
        positionAmt: qty,
        entryPrice,
        markPrice,
        unRealizedProfit,
        ...(leverage !== undefined ? { leverage } : {}),
        ...(marginMode ? { marginMode } : {}),
        ...(marginUsdt !== undefined ? { marginUsdt } : {}),
        ...(notionalUsdt !== undefined ? { notionalUsdt } : {}),
        ...(liquidationPrice !== undefined ? { liquidationPrice } : {}),
        ...(openTime !== undefined ? { openTime } : {}),
        updateTime,
        source: '欧易私有WS推送',
      });
    }
    return deltas;
  }

  private parseBinanceAccountUpdatePositions(
    rows: any[],
    eventTime: number
  ): PrivateWsPositionDelta[] {
    const deltas: PrivateWsPositionDelta[] = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const symbol = normalizeBinanceSymbol(String(row.s || ''));
      if (!symbol) continue;

      const rawAmt = parseFloat(String(row.pa ?? '0'));
      if (!Number.isFinite(rawAmt)) continue;

      const psRaw = String(row.ps || 'BOTH').toUpperCase();
      const entryPrice = parseFloat(String(row.ep ?? '0')) || 0;
      const unRealizedProfit = parseFloat(String(row.up ?? '0')) || 0;
      const updateTime = Number(eventTime || Date.now()) || Date.now();
      const rawMt = String(row.mt || '').toLowerCase();
      const marginMode: 'CROSS' | 'ISOLATED' | undefined =
        rawMt === 'isolated' ? 'ISOLATED' : rawMt === 'cross' ? 'CROSS' : undefined;
      const rawIw = parseFloat(String(row.iw ?? ''));
      const marginUsdt =
        marginMode === 'ISOLATED' && Number.isFinite(rawIw) && rawIw > 0 ? rawIw : undefined;

      if (Math.abs(rawAmt) === 0) {
        if (psRaw === 'LONG' || psRaw === 'SHORT') {
          deltas.push({
            key: `${symbol}_${psRaw}`,
            symbol,
            positionSide: psRaw,
            positionAmt: 0,
            entryPrice,
            markPrice: entryPrice,
            unRealizedProfit: 0,
            updateTime,
            source: '币安私有WS推送',
          });
        } else {
          deltas.push({
            key: `${symbol}_LONG`,
            symbol,
            positionSide: 'LONG',
            positionAmt: 0,
            entryPrice,
            markPrice: entryPrice,
            unRealizedProfit: 0,
            updateTime,
            source: '币安私有WS推送',
            isOneWayZero: true,
          });
        }
        continue;
      }

      const positionSide: 'LONG' | 'SHORT' =
        psRaw === 'LONG'
          ? 'LONG'
          : psRaw === 'SHORT'
            ? 'SHORT'
            : rawAmt > 0
              ? 'LONG'
              : 'SHORT';

      deltas.push({
        key: `${symbol}_${positionSide}`,
        symbol,
        positionSide,
        positionAmt: Math.abs(rawAmt),
        entryPrice,
        markPrice: entryPrice,
        unRealizedProfit,
        ...(marginMode ? { marginMode } : {}),
        ...(marginUsdt !== undefined ? { marginUsdt } : {}),
        updateTime,
        source: '币安私有WS推送',
      });
    }
    return deltas;
  }
}

export class ScoutPrivateWsManager {
  private sessions = new Map<string, ScoutPrivateWsSession>();

  private buildFingerprint(cfg: PrivateWsSessionConfig): string {
    return `${cfg.accountRole || 'SCOUT'}|${cfg.exchange}|${cfg.isSimulated ? 'SIM' : 'LIVE'}|${cfg.apiKey}|${cfg.apiSecret}|${cfg.passphrase || ''}`;
  }

  public ensureSession(
    config: PrivateWsSessionConfig,
    callbacks: PrivateWsSessionCallbacks
  ): void {
    const fp = this.buildFingerprint(config);
    const existing = this.sessions.get(config.scoutId);
    if (existing && existing.credentialFingerprint === fp) {
      return;
    }
    if (existing) {
      existing.dispose();
      this.sessions.delete(config.scoutId);
    }
    const session = new ScoutPrivateWsSession(config, callbacks, fp);
    this.sessions.set(config.scoutId, session);
    session.start();
  }

  public stopSession(scoutId: string): void {
    const existing = this.sessions.get(scoutId);
    if (existing) {
      existing.dispose();
      this.sessions.delete(scoutId);
    }
  }

  public stopAll(): void {
    for (const session of this.sessions.values()) {
      session.dispose();
    }
    this.sessions.clear();
  }

  public getSessionInfo(scoutId: string): PrivateWsRuntimeInfo | null {
    return this.sessions.get(scoutId)?.getRuntimeInfo() ?? null;
  }

  public forceReconnectSession(scoutId: string): boolean {
    const cleanId = String(scoutId || '').trim();
    if (!cleanId) return false;
    let matched = false;
    const direct = this.sessions.get(cleanId);
    if (direct) {
      direct.forceReconnect();
      matched = true;
    }
    const prefix = `${cleanId}::`;
    for (const [id, session] of this.sessions.entries()) {
      if (id !== cleanId && (id.startsWith(prefix) || session.config.parentScoutId === cleanId)) {
        session.forceReconnect();
        matched = true;
      }
    }
    return matched;
  }

  public forceReconnectAll(): void {
    for (const session of this.sessions.values()) {
      session.forceReconnect();
    }
  }
}

export const scoutPrivateWsManager = new ScoutPrivateWsManager();
