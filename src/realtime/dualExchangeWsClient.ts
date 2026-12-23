/**
 * 🌐 [Full-Coverage Dual-Exchange Real-Time WebSocket Client]
 * src/realtime/dualExchangeWsClient.ts
 *
 * Covers BOTH Main Account (主账号) AND Scout Accounts (跟单号) across BOTH Binance & OKX:
 * 1. Main Account OKX: Browser-direct OKX V5 Private WebSocket (HMAC-SHA256 via Web Crypto API)
 *    subscribing positions / orders / balance_and_position / account / fills, with 20s ping/45s pong
 *    zombie detection, simulated-trading URL support, and automatic exponential backoff reconnect.
 * 2. Main Account Binance: Integrates App.tsx's UserData Stream WS (ORDER_TRADE_UPDATE / ACCOUNT_UPDATE /
 *    TRADE_LITE / BINANCE_USER_STREAM_RECOVERED) into unified diagnostics & standardized Event Bus.
 * 3. Scout Accounts (OKX & Binance):
 *    - Browser-direct OKX V5 Private WS for OKX HIDDEN_API scouts (millisecond local push + dedup)
 *    - Backend MonitorSnapshot ingestion for all Binance & OKX scouts (including Binance listenKey WS
 *      and proxy-aware Node WS channels), forwarding backend recentWsEvents straight into Event Bus.
 */

import {
  encodeCompositeScoutTargetId,
  formatScoutDisplayLabel,
  normalizeFollowTargets,
  parseScoutTargetKey,
  ScoutAccountConfig,
} from '../copySignal/copySignalTypes';
import type {
  UnifiedRealtimeEvent,
  UnifiedRealtimeEventType,
  WsAccountRole,
  WsChannelConnectionStatus,
  WsChannelDiagnostic,
  WsExchange,
} from './realtimeWsTypes';
import { scoutRealtimeEventBus } from './scoutRealtimeEventBus';
import {
  formatOkxIpWhitelistMessage,
  isOkxIpWhitelistError,
} from '../../utils/okxIpWhitelist';
import { resolveApiUrl } from '../utils/apiFetch';

interface BrowserServerEgressCache {
  expectedIp: string | null;
  proxyConfigured: boolean;
  proxyHost: string | null;
  fetchedAt: number;
}

let cachedBrowserServerEgress: BrowserServerEgressCache = {
  expectedIp: null,
  proxyConfigured: false,
  proxyHost: null,
  fetchedAt: 0,
};
let browserEgressInFlight: Promise<BrowserServerEgressCache> | null = null;

async function fetchServerOkxEgressInfo(forceRefresh = false): Promise<BrowserServerEgressCache> {
  if (typeof window === 'undefined' || typeof fetch === 'undefined') {
    return cachedBrowserServerEgress;
  }
  const now = Date.now();
  if (
    !forceRefresh &&
    cachedBrowserServerEgress.fetchedAt > 0 &&
    now - cachedBrowserServerEgress.fetchedAt < 60_000
  ) {
    return cachedBrowserServerEgress;
  }
  if (browserEgressInFlight) return browserEgressInFlight;
  browserEgressInFlight = (async () => {
    try {
      const res = await fetch(resolveApiUrl(`/api/okx/egress-info${forceRefresh ? '?refresh=true' : ''}`));
      if (res.ok) {
        const json = await res.json().catch(() => null);
        if (json?.success) {
          cachedBrowserServerEgress = {
            expectedIp: json.expectedIp || null,
            proxyConfigured: Boolean(json.proxyConfigured),
            proxyHost: json.proxyHost || null,
            fetchedAt: Date.now(),
          };
        }
      }
    } catch {
      // ignore fetch failures in offline/non-server environments
    }
    return cachedBrowserServerEgress;
  })();
  try {
    return await browserEgressInFlight;
  } finally {
    browserEgressInFlight = null;
  }
}

const OKX_PRIVATE_WS_URL = 'wss://ws.okx.com:8443/ws/v5/private';
const OKX_SIMULATED_PRIVATE_WS_URL = 'wss://wspap.okx.com:8443/ws/v5/private?brokerId=9999';
const OKX_PUBLIC_INSTRUMENTS_URL = 'https://www.okx.com/api/v5/public/instruments?instType=SWAP';

const WS_PING_INTERVAL_MS = 20_000;
const WS_PONG_TIMEOUT_MS = 45_000;
const RECONNECT_BACKOFF_MS = [3_000, 8_000, 15_000, 30_000];
const OKX_1000_BASES = new Set(['PEPE', 'SHIB', 'BONK', 'FLOKI', 'LUNC', 'RATS', 'SATS', 'XEC']);

export interface BrowserOkxParsedPosition {
  symbol: string;
  positionSide: 'LONG' | 'SHORT';
  positionAmt: number;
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
  instId: string;
  contracts?: number;
  isHistorical?: boolean;
}

export interface WsLivePositionRecord {
  key: string;
  accountRole: WsAccountRole;
  scoutId?: string;
  parentScoutId?: string;
  traderId?: string;
  traderNickname?: string;
  scoutLabel?: string;
  exchange: WsExchange;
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
  lastWsPushAt: number;
  channel: string;
  source: string;
  isHistorical?: boolean;
  isPrivacyMasked?: boolean;
  plaintextRestoredFrom?: string;
}

export interface MainOkxCredentialsConfig {
  enabled: boolean;
  apiKey: string;
  apiSecret: string;
  passphrase: string;
  isSimulated: boolean;
}

export interface MainOkxRealtimeCallbacks {
  onPositionsDelta?: (positions: BrowserOkxParsedPosition[]) => void;
  onBalanceUpdate?: (bal: {
    availableUsdt: number;
    totalWalletUsdt: number;
    usedMarginUsdt?: number;
    updatedAt: number;
  }) => void;
  onOrderOrFill?: (evt: UnifiedRealtimeEvent) => void;
  onReconnectReconcile?: () => void;
}

export interface BackendMonitorTaskLike {
  scoutId: string;
  parentScoutId?: string;
  scoutName: string;
  runMode?: 'SIMULATION' | 'LIVE';
  exchange: 'OKX' | 'BINANCE';
  connectionMode: 'PUBLIC_DIRECT' | 'HIDDEN_API';
  leadPortfolioId?: string;
  boundTraderNickname?: string;
  status: string;
  rateLimited?: boolean;
  fallbackRateLimited?: boolean;
  fallbackCooldownRemainingMs?: number;
  fallbackErrorDetail?: string;
  baselineInitialized?: boolean;
  lastSuccessAt?: number;
  lastError?: string;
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
  binanceSapiStatusNote?: string;
  subAccountAvailableUsdt?: number | null;
  subAccountTotalUsdt?: number | null;
  subAccountFundingUsdt?: number | null;
  subAccountUsedMarginUsdt?: number | null;
  subAccountBalanceError?: string;
  lastProbeTrace?: string[];
  lastProbeAt?: number;
  okx59263FallbackActive?: boolean;
  detectedPositions?: Array<{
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
  }>;
}

export interface BackendMonitorSnapshotLike {
  updatedAt: number;
  tasks: BackendMonitorTaskLike[];
  recentWsEvents?: UnifiedRealtimeEvent[];
}

function normalizeOkxInstToSymbol(rawInstId: string): string {
  const instId = String(rawInstId || '').toUpperCase();
  if (!instId.includes('-USDT')) return '';
  const base = instId.split('-')[0];
  return OKX_1000_BASES.has(base) ? `1000${base}USDT` : `${base}USDT`;
}

function isPermanentOkxAuthError(code?: string | number, msg?: string): boolean {
  const c = String(code ?? '').trim();
  const text = String(msg ?? '').toLowerCase();
  if (['60004', '60005', '60006', '60007', '60009', '60012', '60024', '50110', '50111', '50113', '50114', '50115'].includes(c)) {
    return true;
  }
  return /invalid sign|api key|passphrase|ip.*whitelist|not included in your api key|permission/i.test(text);
}

async function signOkxWsLogin(secret: string, timestamp: string): Promise<string> {
  const message = `${timestamp}GET/users/self/verify`;
  const enc = new TextEncoder();
  const key = await window.crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuffer = await window.crypto.subtle.sign('HMAC', key, enc.encode(message));
  const bytes = new Uint8Array(sigBuffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return window.btoa(binary);
}

interface OkxBrowserSessionOptions {
  channelKey: string;
  accountRole: WsAccountRole;
  label: string;
  scoutId?: string;
  parentScoutId?: string;
  traderId?: string;
  traderNickname?: string;
  apiKey: string;
  apiSecret: string;
  passphrase: string;
  isSimulated: boolean;
  getCtVal: (instId: string) => number;
  ensureCtValReady?: () => Promise<void>;
  onPositionsDelta?: (positions: BrowserOkxParsedPosition[]) => void;
  onBalanceUpdate?: (bal: {
    availableUsdt: number;
    totalWalletUsdt: number;
    usedMarginUsdt?: number;
    updatedAt: number;
  }) => void;
  onOrderOrFill?: (evt: UnifiedRealtimeEvent) => void;
  onReconnectReconcile?: () => void;
  onDiagnostic?: (diag: WsChannelDiagnostic) => void;
}

class OkxBrowserPrivateWsSession {
  public readonly fingerprint: string;
  private readonly opts: OkxBrowserSessionOptions;
  private ws: WebSocket | null = null;
  private disposed = false;
  private pingTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private reconcileTimer: number | null = null;
  private handshakeTimer: number | null = null;
  private connectingFlag = false;
  private lastPongAt = 0;
  private lastHeartbeatAt?: number;
  private lastEventAt?: number;
  private lastReconcileAt?: number;
  private reconnectAttempts = 0;
  private status: WsChannelConnectionStatus = 'CONNECTING';
  private errorDetail?: string;
  private availableUsdt: number | null = null;
  private totalWalletUsdt: number | null = null;
  private usedMarginUsdt: number | null = null;
  private subscribedChannels = new Set<string>();
  private knownPositions = new Map<string, number>();
  private initialSnapshotDone = false;
  private baselineKeys = new Set<string>();

  constructor(opts: OkxBrowserSessionOptions, fingerprint: string) {
    this.opts = opts;
    this.fingerprint = fingerprint;
  }

  public start(): void {
    if (this.disposed) return;
    this.pushDiagnostic();
    void this.connect();
  }

  public forceReconnect(): void {
    if (this.disposed) return;
    this.reconnectAttempts = 0;
    this.errorDetail = undefined;
    this.cleanupSocketOnly();
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.status = 'CONNECTING';
    this.pushDiagnostic();
    void this.connect();
  }

  public isConnected(): boolean {
    return this.status === 'CONNECTED' && this.ws?.readyState === WebSocket.OPEN;
  }

  public dispose(removeChannel = false): void {
    this.disposed = true;
    this.clearAllTimers();
    this.cleanupSocketOnly();
    this.status = 'DISCONNECTED';
    if (removeChannel) {
      scoutRealtimeEventBus.removeChannel(this.opts.channelKey);
    } else {
      this.pushDiagnostic();
    }
  }

  private getStatusText(): string {
    if (this.status === 'CONNECTED') return '🟢 Private WS 毫秒推送中';
    if (this.status === 'CONNECTING') return '🟡 正在建立欧易 Private WS...';
    if (this.status === 'RECONNECTING') {
      return `🟡 断线重连中 (第 ${this.reconnectAttempts} 次 · REST 热备)`;
    }
    if (this.status === 'REST_FALLBACK') return '🟡 REST 兜底/对账同步中';
    if (this.status === 'AUTH_ERROR') return '🔴 欧易密钥/Passphrase或权限异常';
    return '⚪ Private WS 未启动';
  }

  private pushDiagnostic(): void {
    if (this.disposed && this.status !== 'DISCONNECTED') return;
    const diag: WsChannelDiagnostic = {
      channelKey: this.opts.channelKey,
      accountRole: this.opts.accountRole,
      exchange: 'OKX',
      label: this.opts.label,
      scoutId: this.opts.scoutId,
      parentScoutId: this.opts.parentScoutId,
      traderNickname: this.opts.traderNickname,
      connectionMode: 'WS_PRIVATE',
      status: this.status,
      statusText: this.getStatusText(),
      subscribedChannels: Array.from(this.subscribedChannels),
      endpoint: this.opts.isSimulated ? OKX_SIMULATED_PRIVATE_WS_URL : OKX_PRIVATE_WS_URL,
      simulated: this.opts.isSimulated,
      lastHeartbeatAt: this.lastHeartbeatAt,
      lastEventAt: this.lastEventAt,
      lastReconcileAt: this.lastReconcileAt,
      reconnectAttempts: this.reconnectAttempts,
      availableUsdt: this.availableUsdt,
      ...(this.totalWalletUsdt !== null ? { totalWalletUsdt: this.totalWalletUsdt } : {}),
      ...(this.usedMarginUsdt !== null ? { usedMarginUsdt: this.usedMarginUsdt } : {}),
      errorDetail: this.errorDetail,
      transportSource: this.opts.accountRole === 'MAIN_ACCOUNT' ? 'DIRECT_BROWSER_WS' : 'HYBRID',
      updatedAt: Date.now(),
    };
    if (this.opts.onDiagnostic) {
      this.opts.onDiagnostic(diag);
    } else {
      scoutRealtimeEventBus.upsertChannel(diag);
    }
  }

  private clearAllTimers(): void {
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.reconcileTimer !== null) {
      window.clearTimeout(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    if (this.handshakeTimer !== null) {
      window.clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  private cleanupSocketOnly(): void {
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.reconcileTimer !== null) {
      window.clearTimeout(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    if (this.handshakeTimer !== null) {
      window.clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.onopen = null;
        this.ws.onmessage = null;
        this.ws.onerror = null;
        this.ws.onclose = null;
        if (
          this.ws.readyState === WebSocket.OPEN ||
          this.ws.readyState === WebSocket.CONNECTING
        ) {
          this.ws.close();
        }
      } catch {}
      this.ws = null;
    }
  }

  private scheduleReconnect(authError = false): void {
    if (this.disposed) return;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.status = authError ? 'AUTH_ERROR' : 'RECONNECTING';
    const idx = Math.min(this.reconnectAttempts, RECONNECT_BACKOFF_MS.length - 1);
    const delayMs = authError ? 30_000 : RECONNECT_BACKOFF_MS[idx];
    this.reconnectAttempts += 1;
    this.pushDiagnostic();

    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.disposed) {
        void this.connect();
      }
    }, delayMs);
  }

  private scheduleReconnectReconcile(): void {
    if (this.disposed) return;
    if (this.reconcileTimer !== null) {
      window.clearTimeout(this.reconcileTimer);
    }
    this.reconcileTimer = window.setTimeout(() => {
      this.reconcileTimer = null;
      if (this.disposed) return;
      this.lastReconcileAt = Date.now();
      this.pushDiagnostic();
      this.opts.onReconnectReconcile?.();
    }, 500);
  }

  private async connect(): Promise<void> {
    if (this.disposed || this.connectingFlag || typeof WebSocket === 'undefined') return;
    this.connectingFlag = true;
    try {
      this.cleanupSocketOnly();
      this.errorDetail = undefined;
      this.subscribedChannels.clear();
      this.status = this.reconnectAttempts > 0 ? 'RECONNECTING' : 'CONNECTING';
      this.pushDiagnostic();

      if (this.opts.ensureCtValReady) {
        try {
          await Promise.race([
            this.opts.ensureCtValReady().catch(() => {}),
            new Promise<void>((resolve) => window.setTimeout(resolve, 4_000)),
          ]);
        } catch {}
        if (this.disposed) return;
      }

      void fetchServerOkxEgressInfo(false);
      const targetUrl = this.opts.isSimulated
        ? OKX_SIMULATED_PRIVATE_WS_URL
        : OKX_PRIVATE_WS_URL;
      const ws = new WebSocket(targetUrl);
      this.ws = ws;
      this.lastPongAt = Date.now();

      this.handshakeTimer = window.setTimeout(() => {
        this.handshakeTimer = null;
        if (this.disposed || this.ws !== ws) return;
        if (ws.readyState === WebSocket.CONNECTING) {
          this.errorDetail = '欧易 Private WS 握手超时 (>15s)，强制重连';
          this.cleanupSocketOnly();
          this.scheduleReconnect(false);
        }
      }, 15_000);

      ws.onopen = async () => {
        if (this.handshakeTimer !== null) {
          window.clearTimeout(this.handshakeTimer);
          this.handshakeTimer = null;
        }
        if (this.disposed || this.ws !== ws) return;
        this.lastPongAt = Date.now();
        try {
          const timestamp = Math.floor(Date.now() / 1000).toString();
          const sign = await signOkxWsLogin(this.opts.apiSecret, timestamp);
          if (this.disposed || this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
          ws.send(
            JSON.stringify({
              op: 'login',
              args: [
                {
                  apiKey: this.opts.apiKey,
                  passphrase: this.opts.passphrase,
                  timestamp,
                  sign,
                },
              ],
            })
          );
        } catch (err: any) {
          this.errorDetail = `欧易 WS 鉴权签名异常: ${err?.message || 'Crypto 签名失败'}`;
          this.cleanupSocketOnly();
          this.scheduleReconnect(false);
        }
      };

      ws.onmessage = (event) => {
        if (this.disposed || this.ws !== ws) return;
        try {
          const text = typeof event.data === 'string' ? event.data : '';
          if (!text) return;
          const now = Date.now();
          this.lastPongAt = now;
          this.lastHeartbeatAt = now;

          if (text === 'pong') {
            this.pushDiagnostic();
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
            try {
              ws.send(
                JSON.stringify({
                  op: 'subscribe',
                  args: [
                    { channel: 'positions', instType: 'SWAP' },
                    { channel: 'orders', instType: 'SWAP' },
                    { channel: 'balance_and_position' },
                    { channel: 'account', ccy: 'USDT' },
                  ],
                })
              );
              ws.send(
                JSON.stringify({
                  op: 'subscribe',
                  args: [{ channel: 'fills', instType: 'SWAP' }],
                })
              );
            } catch {}
          } else {
            const isAuth = isPermanentOkxAuthError(msg.code, msg.msg);
            if (isOkxIpWhitelistError(msg.code, msg.msg)) {
              const buildWsIpDetail = (egress: BrowserServerEgressCache) =>
                formatOkxIpWhitelistMessage({
                  prefix: '欧易 WS IP 白名单拦截',
                  errCode: msg.code || '50110',
                  rawMessage: String(msg.msg || ''),
                  expectedEgressIp: egress.expectedIp,
                  proxyConfigured: egress.proxyConfigured,
                  proxyHost: egress.proxyHost,
                  channelHint:
                    '（当前为浏览器直连 WS 通道，若与预期出口不一致，请将该 IP 也加入欧易白名单或检查本机 IPv6/代理分流）',
                });
              this.errorDetail = buildWsIpDetail(cachedBrowserServerEgress);
              if (!cachedBrowserServerEgress.expectedIp) {
                void fetchServerOkxEgressInfo(true).then((fresh) => {
                  if (!this.disposed && fresh.expectedIp && this.errorDetail?.includes('50110')) {
                    this.errorDetail = buildWsIpDetail(fresh);
                    this.pushDiagnostic();
                  }
                });
              }
            } else {
              this.errorDetail = `欧易 WS 鉴权失败 [${msg.code || 'ERR'}]: ${
                msg.msg || '请检查 API Key / Secret / Passphrase'
              }`;
            }
            this.cleanupSocketOnly();
            this.scheduleReconnect(isAuth);
          }
          return;
        }

        if (msg.event === 'subscribe') {
          const ch = String(msg.arg?.channel || '').toLowerCase();
          if (ch) this.subscribedChannels.add(ch);
          const wasConnected = this.status === 'CONNECTED';
          this.status = 'CONNECTED';
          this.reconnectAttempts = 0;
          this.errorDetail = undefined;
          this.pushDiagnostic();
          if (!wasConnected) {
            this.publishEvent({
              channel: ch || 'system',
              eventType: 'RECONNECT_RECONCILE',
              symbol: 'SYSTEM',
              timestamp: now,
              dedupKey: `${this.opts.channelKey}:CONNECTED:${Math.floor(now / 1500)}`,
              detail: `${this.opts.label} 已建立欧易 WS 实时推送`,
            });
            this.scheduleReconnectReconcile();
          }
          return;
        }

        if (msg.event === 'error') {
          const errCh = String(msg.arg?.channel || '').toLowerCase();
          if (errCh === 'fills') {
            return;
          }
          const isAuth = isPermanentOkxAuthError(msg.code, msg.msg);
          if (isOkxIpWhitelistError(msg.code, msg.msg)) {
            this.errorDetail = formatOkxIpWhitelistMessage({
              prefix: '欧易 WS 频道 IP 受限',
              errCode: msg.code || '50110',
              rawMessage: String(msg.msg || ''),
              expectedEgressIp: cachedBrowserServerEgress.expectedIp,
              proxyConfigured: cachedBrowserServerEgress.proxyConfigured,
              proxyHost: cachedBrowserServerEgress.proxyHost,
              channelHint:
                '（当前为浏览器直连 WS 通道，若与预期出口不一致，请将该 IP 也加入欧易白名单）',
            });
          } else {
            this.errorDetail = `欧易 WS 频道异常 [${msg.code || 'ERR'}]: ${msg.msg || '订阅失败'}`;
          }
          if (isAuth) {
            this.status = 'AUTH_ERROR';
          }
          this.pushDiagnostic();
          return;
        }

        const channel = String(msg.arg?.channel || '').toLowerCase();
        if (channel === 'positions' && Array.isArray(msg.data)) {
          this.handleOkxPositionsRows('positions', msg.data, now);
        } else if (channel === 'balance_and_position' && Array.isArray(msg.data)) {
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
                  this.availableUsdt = avail;
                  this.totalWalletUsdt = total;
                  if (used !== undefined) this.usedMarginUsdt = used;
                  this.opts.onBalanceUpdate?.({
                    availableUsdt: avail,
                    totalWalletUsdt: total,
                    ...(used !== undefined ? { usedMarginUsdt: used } : {}),
                    updatedAt: now,
                  });
                  this.publishEvent({
                    channel: 'balance_and_position',
                    eventType: 'BALANCE_UPDATE',
                    symbol: 'USDT',
                    availableUsdt: avail,
                    timestamp: Number(row?.pTime || now) || now,
                    dedupKey: `${this.opts.channelKey}:BAL:${Math.floor(now / 1000)}`,
                  });
                }
              }
            }
            if (Array.isArray(row?.posData) && row.posData.length > 0) {
              this.handleOkxPositionsRows('balance_and_position', row.posData, now);
            }
          }
          this.pushDiagnostic();
        } else if (channel === 'account' && Array.isArray(msg.data)) {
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
            const usdt = details.find(
              (d: any) => String(d?.ccy || '').toUpperCase() === 'USDT'
            );
            if (usdt || pickFinite(row?.totalEq) !== null) {
              const avail = pickFinite(usdt?.availEq, usdt?.availBal, row?.availEq, usdt?.cashBal);
              const eq = pickFinite(usdt?.eq, row?.totalEq, usdt?.cashBal, avail);
              const usedMargin = pickFinite(usdt?.frozenBal, usdt?.imr, usdt?.isoEq, row?.isoEq);
              if (avail !== null || eq !== null) {
                const resolvedAvail = Math.round((avail ?? eq ?? 0) * 100) / 100;
                const resolvedTotal = Math.round((eq ?? resolvedAvail) * 100) / 100;
                const resolvedUsed = usedMargin !== null ? Math.round(usedMargin * 100) / 100 : undefined;
                const ts = Number(row?.uTime || now) || now;
                this.availableUsdt = resolvedAvail;
                this.totalWalletUsdt = resolvedTotal;
                if (resolvedUsed !== undefined) this.usedMarginUsdt = resolvedUsed;
                this.opts.onBalanceUpdate?.({
                  availableUsdt: resolvedAvail,
                  totalWalletUsdt: resolvedTotal,
                  ...(resolvedUsed !== undefined ? { usedMarginUsdt: resolvedUsed } : {}),
                  updatedAt: ts,
                });
                this.publishEvent({
                  channel: 'account',
                  eventType: 'BALANCE_UPDATE',
                  symbol: 'USDT',
                  availableUsdt: resolvedAvail,
                  timestamp: ts,
                  dedupKey: `${this.opts.channelKey}:ACCT:${Math.floor(now / 1000)}`,
                });
              }
            }
          }
          this.pushDiagnostic();
        } else if (channel === 'orders' && Array.isArray(msg.data)) {
          for (const ord of msg.data) {
            const st = String(ord?.state || '').toLowerCase();
            const sym = normalizeOkxInstToSymbol(String(ord?.instId || ''));
            if (!sym) continue;
            const pSideRaw = String(ord?.posSide || '').toLowerCase();
            const pSide =
              pSideRaw === 'long' ? 'LONG' : pSideRaw === 'short' ? 'SHORT' : undefined;
            const ts = Number(ord?.uTime || now) || now;
            const evt = this.publishEvent({
              channel: 'orders',
              eventType:
                st === 'filled' || st === 'partially_filled' ? 'FILL' : 'ORDER_UPDATE',
              symbol: sym,
              positionSide: pSide,
              price: parseFloat(String(ord?.avgPx || ord?.px || '0')) || undefined,
              deltaQty: parseFloat(String(ord?.fillSz || ord?.sz || '0')) || undefined,
              realizedPnl: parseFloat(String(ord?.pnl || '0')) || undefined,
              orderId: String(ord?.ordId || ''),
              orderStatus: st.toUpperCase(),
              timestamp: ts,
              dedupKey: `${this.opts.channelKey}:ORD:${ord?.ordId || sym}:${st}:${ord?.fillSz || '0'}`,
              detail: `OKX 订单 ${sym} ${pSide || ''} [${st}]`,
            });
            if (evt) {
              this.opts.onOrderOrFill?.(evt);
            }
          }
          this.pushDiagnostic();
        } else if (channel === 'fills' && Array.isArray(msg.data)) {
          for (const fill of msg.data) {
            const sym = normalizeOkxInstToSymbol(String(fill?.instId || ''));
            if (!sym) continue;
            const pSideRaw = String(fill?.posSide || '').toLowerCase();
            const pSide =
              pSideRaw === 'long' ? 'LONG' : pSideRaw === 'short' ? 'SHORT' : undefined;
            const ts = Number(fill?.ts || now) || now;
            const evt = this.publishEvent({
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
              dedupKey: `${this.opts.channelKey}:FILL:${fill?.tradeId || fill?.ordId || sym}:${ts}`,
              detail: `OKX 成交 ${sym} ${pSide || ''} @ ${fill?.fillPx || '--'}`,
            });
            if (evt) {
              this.opts.onOrderOrFill?.(evt);
            }
          }
          this.pushDiagnostic();
        }
        } catch (err: any) {
          this.errorDetail = `欧易 WS 消息处理异常: ${err?.message || '数据异常'}`;
        }
      };

      ws.onerror = () => {
        if (this.disposed || this.ws !== ws) return;
        this.errorDetail = '欧易 Private WS 网络受限或连接中断（自动切换 REST 兜底并重连）';
      };

      ws.onclose = (ev) => {
        if (this.handshakeTimer !== null) {
          window.clearTimeout(this.handshakeTimer);
          this.handshakeTimer = null;
        }
        if (this.disposed || this.ws !== ws) return;
        if (!this.errorDetail) {
          this.errorDetail = `欧易 WS 连接断开 (code ${ev.code})，自动切换 REST 对账并重连`;
        }
        const isAuth = /鉴权失败|6000|5011/.test(this.errorDetail);
        this.cleanupSocketOnly();
        this.scheduleReconnect(isAuth);
      };

      this.pingTimer = window.setInterval(() => {
        if (this.disposed || this.ws !== ws) return;
        if (Date.now() - this.lastPongAt > WS_PONG_TIMEOUT_MS) {
          this.errorDetail = '欧易 WS 心跳超时 (>45s 无响应)，强制重连';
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
    } finally {
      this.connectingFlag = false;
    }
  }

  private handleOkxPositionsRows(channel: string, rows: any[], now: number): void {
    const isInitialPositionsSnapshot = channel === 'positions' && !this.initialSnapshotDone;
    if (isInitialPositionsSnapshot) {
      this.initialSnapshotDone = true;
    }
    const parsedList: BrowserOkxParsedPosition[] = [];
    if (channel === 'positions' && rows.length === 0 && this.knownPositions.size > 0) {
      for (const [key, prevAmt] of Array.from(this.knownPositions.entries())) {
        const splitIdx = key.lastIndexOf('_');
        if (splitIdx <= 0) continue;
        const cleanSymbol = key.slice(0, splitIdx);
        const sideRaw = key.slice(splitIdx + 1);
        const side: 'LONG' | 'SHORT' = sideRaw === 'SHORT' ? 'SHORT' : 'LONG';
        this.knownPositions.delete(key);
        this.baselineKeys.delete(key);
        parsedList.push({
          symbol: cleanSymbol,
          positionSide: side,
          positionAmt: 0,
          entryPrice: 0,
          markPrice: 0,
          unRealizedProfit: 0,
          updateTime: now,
          instId: `${cleanSymbol.replace(/USDT$/, '')}-USDT-SWAP`,
          isHistorical: false,
        });
        if (prevAmt > 0) {
          this.publishEvent({
            channel,
            eventType: 'CLOSE',
            symbol: cleanSymbol,
            positionSide: side,
            positionAmt: 0,
            deltaQty: prevAmt,
            price: 0,
            entryPrice: 0,
            markPrice: 0,
            timestamp: now,
            dedupKey: `${this.opts.channelKey}:POS:${key}:CLOSE:${now}`,
            detail: `欧易空快照仓位清零平仓 ${cleanSymbol} ${side}`,
          });
        }
      }
      if (parsedList.length > 0) {
        this.opts.onPositionsDelta?.(parsedList);
        this.pushDiagnostic();
      }
      return;
    }
    for (const item of rows) {
      if (!item || typeof item !== 'object') continue;
      const instId = String(item.instId || '').toUpperCase();
      if (!instId.includes('-USDT')) continue;
      const cleanSymbol = normalizeOkxInstToSymbol(instId);
      if (!cleanSymbol) continue;
      const rawPos = parseFloat(String(item.pos ?? item.availPos ?? '0'));
      if (!Number.isFinite(rawPos)) continue;

      const isMapped1000 = !instId.startsWith('1000') && cleanSymbol.startsWith('1000');
      const scaleFactor = isMapped1000 ? 1000 : 1;
      const ctVal = this.opts.getCtVal(instId);
      const qty = (Math.abs(rawPos) * ctVal) / scaleFactor;

      const rawSide = String(item.posSide || 'net').toLowerCase();
      const rawEntry = parseFloat(String(item.avgPx || item.openAvgPx || '0')) || 0;
      const rawMark = parseFloat(String(item.markPx || item.last || rawEntry || '0')) || rawEntry;
      const entryPrice = rawEntry * scaleFactor;
      const markPrice = rawMark * scaleFactor;
      const unRealizedProfit = parseFloat(String(item.upl || '0')) || 0;
      const updateTime = Number(item.uTime || item.cTime || now) || now;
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
        const sidesToClose: Array<'LONG' | 'SHORT'> =
          rawSide === 'long'
            ? ['LONG']
            : rawSide === 'short'
              ? ['SHORT']
              : ['LONG', 'SHORT'];
        for (const side of sidesToClose) {
          const key = `${cleanSymbol}_${side}`;
          const prevAmt = this.knownPositions.get(key);
          this.knownPositions.delete(key);
          this.baselineKeys.delete(key);
          parsedList.push({
            symbol: cleanSymbol,
            positionSide: side,
            positionAmt: 0,
            entryPrice,
            markPrice,
            unRealizedProfit: 0,
            updateTime,
            instId,
            isHistorical: false,
          });
          if (rawSide === 'long' || rawSide === 'short' || (prevAmt && prevAmt > 0)) {
            this.publishEvent({
              channel,
              eventType: 'CLOSE',
              symbol: cleanSymbol,
              positionSide: side,
              positionAmt: 0,
              deltaQty: prevAmt || 0,
              price: markPrice || entryPrice,
              entryPrice,
              markPrice,
              timestamp: updateTime,
              dedupKey: `${this.opts.channelKey}:POS:${key}:CLOSE:${updateTime}`,
              detail: `欧易仓位归零平仓 ${cleanSymbol} ${side}`,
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

      const key = `${cleanSymbol}_${positionSide}`;
      const prevAmt = this.knownPositions.get(key);
      this.knownPositions.set(key, qty);
      if (isInitialPositionsSnapshot) {
        this.baselineKeys.add(key);
      }
      const isHistorical = this.baselineKeys.has(key);

      parsedList.push({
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
        instId,
        contracts: Math.abs(rawPos),
        isHistorical,
      });

      let eventType: UnifiedRealtimeEventType | null = null;
      let deltaQty = qty;
      if (isInitialPositionsSnapshot) {
        eventType = 'POSITION_SNAPSHOT';
      } else if (prevAmt === undefined) {
        eventType = 'OPEN';
      } else if (qty > prevAmt * 1.005) {
        eventType = 'ADD';
        deltaQty = qty - prevAmt;
      } else if (qty < prevAmt * 0.995) {
        eventType = 'REDUCE';
        deltaQty = prevAmt - qty;
      }

      if (eventType) {
        this.publishEvent({
          channel,
          eventType,
          symbol: cleanSymbol,
          positionSide,
          positionAmt: qty,
          deltaQty,
          price: markPrice || entryPrice,
          entryPrice,
          markPrice,
          isHistorical,
          ...(leverage !== undefined ? { leverage } : {}),
          ...(marginMode ? { marginMode } : {}),
          ...(marginUsdt !== undefined ? { marginUsdt } : {}),
          ...(notionalUsdt !== undefined ? { notionalUsdt } : {}),
          ...(liquidationPrice !== undefined ? { liquidationPrice } : {}),
          ...(openTime !== undefined ? { openTime } : {}),
          timestamp: updateTime,
          dedupKey: `${this.opts.channelKey}:POS:${key}:${eventType}:${qty.toFixed(4)}`,
          detail:
            eventType === 'POSITION_SNAPSHOT'
              ? `欧易首轮存量快照（老数据）${cleanSymbol} ${positionSide} (${qty})`
              : `欧易仓位变更 ${cleanSymbol} ${positionSide} (${eventType} -> ${qty})`,
        });
      }
    }

    if (parsedList.length > 0) {
      this.opts.onPositionsDelta?.(parsedList);
      this.pushDiagnostic();
    }
  }

  private publishEvent(
    partial: Omit<
      UnifiedRealtimeEvent,
      | 'eventId'
      | 'accountRole'
      | 'exchange'
      | 'scoutId'
      | 'parentScoutId'
      | 'scoutLabel'
      | 'traderId'
      | 'traderNickname'
      | 'source'
    >
  ): UnifiedRealtimeEvent | null {
    const now = partial.timestamp || Date.now();
    this.lastEventAt = now;
    const fullEvent: UnifiedRealtimeEvent = {
      ...partial,
      eventId: `BRW_OKX_${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      accountRole: this.opts.accountRole,
      exchange: 'OKX',
      scoutId: this.opts.scoutId,
      parentScoutId: this.opts.parentScoutId,
      scoutLabel: this.opts.label,
      traderId: this.opts.traderId,
      traderNickname: this.opts.traderNickname,
      source: 'BROWSER_OKX_PRIVATE_WS',
      timestamp: now,
    };
    const accepted = scoutRealtimeEventBus.publish(fullEvent);
    return accepted ? fullEvent : null;
  }
}

class DualExchangeWsClient {
  private mainOkxSession: OkxBrowserPrivateWsSession | null = null;
  private mainOkxCallbacks: MainOkxRealtimeCallbacks = {};
  private mainOkxCreds: MainOkxCredentialsConfig | null = null;
  private mainOkxBrowserDiag: WsChannelDiagnostic | null = null;
  private mainOkxBackendConnected = false;
  private mainOkxBackendInfo: {
    channelState?: string;
    wsConnected?: boolean;
    subscribedChannels?: string[];
    endpoint?: string;
    lastWsHeartbeatAt?: number;
    lastWsEventAt?: number;
    reconnectAttempts?: number;
    errorDetail?: string;
    availableUsdt?: number | null;
    totalWalletUsdt?: number | null;
    usedMarginUsdt?: number | null;
  } | null = null;
  private mainOkxBackendReconnectHandler: (() => void) | null = null;

  private scoutOkxSessions = new Map<string, OkxBrowserPrivateWsSession>();
  private scoutOkxBrowserDiags = new Map<string, WsChannelDiagnostic>();
  private scoutBackendReconnectHandler: (() => void) | null = null;
  private okxCtValMap = new Map<string, number>();
  private okxCtValSyncedAt = 0;
  private okxCtValPromise: Promise<void> | null = null;

  private binanceReconnectHandler: (() => void) | null = null;
  private seenBackendEventIds = new Set<string>();
  private latestBackendTasks = new Map<string, BackendMonitorTaskLike>();
  private latestScoutConfigs = new Map<string, { label: string; exchange: WsExchange; enabled: boolean }>();
  private liveWsPositions = new Map<string, WsLivePositionRecord>();
  private wsPositionListeners = new Set<() => void>();
  private backendSnapshotListeners = new Set<(snap: BackendMonitorSnapshotLike) => void>();
  private cachedWsPositionsSnapshot: WsLivePositionRecord[] = [];
  private wsPositionsEmitTimer: number | null = null;
  private powerResumeListener: (() => void) | null = null;
  private onlineListener: (() => void) | null = null;

  constructor() {
    if (typeof window !== 'undefined') {
      const handleWakeOrOnline = () => {
        this.reconnectAll();
      };
      this.powerResumeListener = handleWakeOrOnline;
      this.onlineListener = handleWakeOrOnline;
      window.addEventListener('savior-power-resume', handleWakeOrOnline);
      window.addEventListener('online', handleWakeOrOnline);
    }
  }

  public subscribeBackendSnapshot(listener: (snap: BackendMonitorSnapshotLike) => void): () => void {
    this.backendSnapshotListeners.add(listener);
    return () => {
      this.backendSnapshotListeners.delete(listener);
    };
  }

  public subscribeWsPositions(listener: () => void): () => void {
    this.wsPositionListeners.add(listener);
    return () => {
      this.wsPositionListeners.delete(listener);
    };
  }

  public getLiveWsPositionsSnapshot(): WsLivePositionRecord[] {
    return this.cachedWsPositionsSnapshot;
  }

  private scheduleWsPositionsNotify(): void {
    if (typeof window === 'undefined') {
      this.cachedWsPositionsSnapshot = Array.from(this.liveWsPositions.values());
      for (const l of this.wsPositionListeners) {
        try {
          l();
        } catch {}
      }
      return;
    }
    if (this.wsPositionsEmitTimer !== null) return;
    // 0ms 微任务合批：同帧内多次 upsert 合并为一次零延迟通知，移除 60ms 人为阻塞
    this.wsPositionsEmitTimer = 1;
    queueMicrotask(() => {
      if (this.wsPositionsEmitTimer === null) return;
      this.wsPositionsEmitTimer = null;
      this.cachedWsPositionsSnapshot = Array.from(this.liveWsPositions.values());
      for (const l of this.wsPositionListeners) {
        try {
          l();
        } catch {}
      }
    });
  }

  private upsertWsPositionDelta(record: WsLivePositionRecord): void {
    if (record.positionAmt <= 0.0000001) {
      if (this.liveWsPositions.delete(record.key)) {
        this.scheduleWsPositionsNotify();
      }
      return;
    }
    const prev = this.liveWsPositions.get(record.key);
    const resolvedIsHistorical =
      record.source === 'BROWSER_OKX_PRIVATE_WS'
        ? (prev?.isHistorical !== undefined ? prev.isHistorical : record.isHistorical)
        : (record.isHistorical ?? prev?.isHistorical);
    const merged: WsLivePositionRecord = {
      ...prev,
      ...record,
      instId: record.instId ?? prev?.instId,
      contracts: record.contracts ?? prev?.contracts,
      leverage: record.leverage ?? prev?.leverage,
      marginMode: record.marginMode ?? prev?.marginMode,
      marginUsdt: record.marginUsdt ?? prev?.marginUsdt,
      notionalUsdt: record.notionalUsdt ?? prev?.notionalUsdt,
      liquidationPrice: record.liquidationPrice ?? prev?.liquidationPrice,
      openTime: record.openTime ?? prev?.openTime ?? record.updateTime,
      isHistorical: resolvedIsHistorical,
      isPrivacyMasked: Boolean(record.isPrivacyMasked),
      plaintextRestoredFrom: record.plaintextRestoredFrom ?? prev?.plaintextRestoredFrom,
    };
    this.liveWsPositions.set(record.key, merged);
    this.scheduleWsPositionsNotify();
  }

  public async ensureOkxCtValLoaded(): Promise<void> {
    if (this.okxCtValMap.size > 0 && Date.now() - this.okxCtValSyncedAt < 10 * 60 * 1000) {
      return;
    }
    if (this.okxCtValPromise) {
      return this.okxCtValPromise;
    }
    this.okxCtValPromise = (async () => {
      const next = new Map<string, number>();
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = controller ? window.setTimeout(() => controller.abort(), 5_000) : null;
      try {
        const res = await fetch(OKX_PUBLIC_INSTRUMENTS_URL, controller ? { signal: controller.signal } : undefined);
        const json = await res.json().catch(() => null);
        if (res.ok && json?.code === '0' && Array.isArray(json.data)) {
          for (const item of json.data) {
            const instId = String(item?.instId || '').toUpperCase();
            const ctVal = parseFloat(String(item?.ctVal || '1'));
            if (instId && Number.isFinite(ctVal) && ctVal > 0) {
              next.set(instId, ctVal);
            }
          }
        }
      } catch {
        // Fallback to local cached endpoint below
      } finally {
        if (timer !== null) {
          window.clearTimeout(timer);
        }
      }

      if (next.size === 0) {
        const fallbackController = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const fallbackTimer = fallbackController ? window.setTimeout(() => fallbackController.abort(), 5_000) : null;
        try {
          const localRes = await fetch('/api/okx/instruments', fallbackController ? { signal: fallbackController.signal } : undefined);
          const localJson = await localRes.json().catch(() => null);
          if (localRes.ok && localJson?.success && Array.isArray(localJson.instruments)) {
            for (const item of localJson.instruments) {
              const instId = String(item?.instId || '').toUpperCase();
              const ctVal = parseFloat(String(item?.ctVal || '1'));
              if (instId && Number.isFinite(ctVal) && ctVal > 0) {
                next.set(instId, ctVal);
              }
            }
          }
        } catch {
          // Fallback ctVal = 1 silently
        } finally {
          if (fallbackTimer !== null) {
            window.clearTimeout(fallbackTimer);
          }
        }
      }

      if (next.size > 0) {
        this.okxCtValMap = next;
        this.okxCtValSyncedAt = Date.now();
      }
      this.okxCtValPromise = null;
    })();
    return this.okxCtValPromise;
  }

  private lookupOkxCtVal = (instId: string): number => {
    const clean = String(instId || '').toUpperCase();
    return this.okxCtValMap.get(clean) || this.okxCtValMap.get(`${clean}-SWAP`) || 1;
  };

  public registerBinanceMainReconnectHandler(handler: (() => void) | null): void {
    this.binanceReconnectHandler = handler;
  }

  public registerOkxMainBackendReconnectHandler(handler: (() => void) | null): void {
    this.mainOkxBackendReconnectHandler = handler;
  }

  public registerScoutBackendReconnectHandler(handler: (() => void) | null): void {
    this.scoutBackendReconnectHandler = handler;
  }

  /**
   * Report Main Account Binance User Data Stream status & events from App.tsx
   */
  public reportBinanceMainStatus(patch: {
    status: WsChannelConnectionStatus;
    statusText: string;
    lastHeartbeatAt?: number;
    lastReconcileAt?: number;
    reconnectAttempts?: number;
    availableUsdt?: number | null;
    errorDetail?: string;
    errorCode?: string | number;
    requestIp?: string | null;
    expectedEgressIp?: string | null;
    configured?: boolean;
  }): void {
    if (patch.configured === false) {
      scoutRealtimeEventBus.upsertChannel({
        channelKey: 'MAIN::BINANCE',
        accountRole: 'MAIN_ACCOUNT',
        exchange: 'BINANCE',
        label: '主账户 · 币安 Binance',
        connectionMode: 'USER_STREAM',
        status: 'DISCONNECTED',
        statusText: '⚪ 未配置币安主账户密钥或未启用实时流',
        subscribedChannels: ['ORDER_TRADE_UPDATE', 'ACCOUNT_UPDATE', 'TRADE_LITE'],
        errorDetail: undefined,
        errorCode: undefined,
        requestIp: null,
        expectedEgressIp: null,
        reconnectAttempts: 0,
        transportSource: 'BACKEND_PROXY_WS',
        updatedAt: Date.now(),
      });
      return;
    }

    scoutRealtimeEventBus.upsertChannel({
      channelKey: 'MAIN::BINANCE',
      accountRole: 'MAIN_ACCOUNT',
      exchange: 'BINANCE',
      label: '主账户 · 币安 Binance',
      connectionMode: 'USER_STREAM',
      status: patch.status,
      statusText: patch.statusText,
      subscribedChannels: ['ORDER_TRADE_UPDATE', 'ACCOUNT_UPDATE', 'TRADE_LITE'],
      endpoint: 'wss://fstream.binance.com/ws/<listenKey>',
      lastHeartbeatAt: patch.lastHeartbeatAt,
      lastReconcileAt: patch.lastReconcileAt,
      reconnectAttempts: patch.reconnectAttempts ?? 0,
      availableUsdt: patch.availableUsdt,
      errorDetail: patch.errorDetail,
      errorCode: patch.errorCode,
      requestIp: patch.requestIp,
      expectedEgressIp: patch.expectedEgressIp,
      transportSource: 'BACKEND_PROXY_WS',
      updatedAt: Date.now(),
    });
  }

  public reportBinanceMainEvent(
    kind: 'ORDER_TRADE_UPDATE' | 'ACCOUNT_UPDATE' | 'USER_STREAM_RECOVERED' | 'TRADE_LITE',
    raw: any
  ): void {
    const now = Date.now();
    if (kind === 'TRADE_LITE' && raw) {
      const sym = String(raw.symbol || '').toUpperCase();
      scoutRealtimeEventBus.publish({
        eventId: `MAIN_BN_TL_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        accountRole: 'MAIN_ACCOUNT',
        exchange: 'BINANCE',
        channel: 'TRADE_LITE',
        eventType: 'FILL',
        symbol: sym || 'UNKNOWN',
        price: Number(raw.lastFilledPrice || 0) || undefined,
        deltaQty: Number(raw.lastFilledQty || 0) || undefined,
        orderId: String(raw.orderId || ''),
        orderStatus: 'FILLED',
        source: 'SERVER_BINANCE_USER_STREAM',
        timestamp: Number(raw.tradeTime || now) || now,
        dedupKey: `MAIN::BINANCE:TL:${raw.orderId || sym}:${raw.tradeId || raw.lastFilledQty || 0}`,
        detail: `主账户币安极速成交通知 ${sym} (${raw.side || ''})`,
      });
      return;
    }
    if (kind === 'USER_STREAM_RECOVERED') {
      scoutRealtimeEventBus.publish({
        eventId: `MAIN_BN_REC_${now.toString(36)}`,
        accountRole: 'MAIN_ACCOUNT',
        exchange: 'BINANCE',
        channel: 'USER_DATA_STREAM',
        eventType: 'RECONNECT_RECONCILE',
        symbol: 'SYSTEM',
        source: 'SERVER_BINANCE_USER_STREAM',
        timestamp: now,
        dedupKey: `MAIN::BINANCE:RECOVERED:${Math.floor(now / 1500)}`,
        detail: '币安主账户 UserData Stream 已重连并触发快照对齐',
      });
      return;
    }

    if (kind === 'ORDER_TRADE_UPDATE' && raw) {
      const sym = String(raw.symbol || '').toUpperCase();
      const status = String(raw.orderStatus || '').toUpperCase();
      const side = raw.positionSide === 'LONG' || raw.positionSide === 'SHORT' ? raw.positionSide : undefined;
      const isFilled = status === 'FILLED' || status === 'PARTIALLY_FILLED';
      scoutRealtimeEventBus.publish({
        eventId: `MAIN_BN_ORD_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        accountRole: 'MAIN_ACCOUNT',
        exchange: 'BINANCE',
        channel: 'ORDER_TRADE_UPDATE',
        eventType: isFilled ? 'FILL' : 'ORDER_UPDATE',
        symbol: sym || 'UNKNOWN',
        positionSide: side,
        price: Number(raw.avgPrice || raw.lastFilledPrice || raw.price || 0) || undefined,
        deltaQty: Number(raw.lastFilledQty || raw.cumFilledQty || raw.origQty || 0) || undefined,
        realizedPnl: Number(raw.realizedPnl || 0) || undefined,
        orderId: String(raw.orderId || ''),
        orderStatus: status,
        source: 'SERVER_BINANCE_USER_STREAM',
        timestamp: Number(raw.tradeTime || now) || now,
        dedupKey: `MAIN::BINANCE:ORD:${raw.orderId || sym}:${status}:${raw.cumFilledQty || 0}`,
        detail: `主账户币安 ${sym} ${side || ''} [${status}]`,
      });
      return;
    }

    if (kind === 'ACCOUNT_UPDATE' && raw) {
      const balances = Array.isArray(raw.B) ? raw.B : [];
      const usdtBal = balances.find((b: any) => String(b?.a || '').toUpperCase() === 'USDT');
      const avail = usdtBal ? parseFloat(String(usdtBal.cw ?? usdtBal.wb ?? '')) : NaN;
      const positions = Array.isArray(raw.P) ? raw.P : [];
      if (positions.length > 0) {
        for (const p of positions) {
          const sym = String(p?.s || '').toUpperCase();
          if (!sym) continue;
          const amt = parseFloat(String(p?.pa ?? '0'));
          const ps = String(p?.ps || 'BOTH').toUpperCase();
          const entryPrice = parseFloat(String(p?.ep || '0')) || 0;
          const upnl = parseFloat(String(p?.up || '0')) || 0;
          const mtRaw = String(p?.mt || '').toLowerCase();
          const marginMode: 'CROSS' | 'ISOLATED' | undefined =
            mtRaw === 'isolated' ? 'ISOLATED' : mtRaw === 'cross' ? 'CROSS' : undefined;
          const iw = parseFloat(String(p?.iw || ''));
          const marginUsdt =
            marginMode === 'ISOLATED' && Number.isFinite(iw) && iw > 0 ? iw : undefined;

          const sidesToEmit: Array<'LONG' | 'SHORT'> =
            ps === 'LONG'
              ? ['LONG']
              : ps === 'SHORT'
                ? ['SHORT']
                : Math.abs(amt) <= 0.000001
                  ? ['LONG', 'SHORT']
                  : [amt >= 0 ? 'LONG' : 'SHORT'];

          for (const side of sidesToEmit) {
            const recKey = `MAIN_ACCOUNT::MAIN::BINANCE::${sym}_${side}`;
            const hadPos = this.liveWsPositions.has(recKey);
            this.upsertWsPositionDelta({
              key: recKey,
              accountRole: 'MAIN_ACCOUNT',
              scoutLabel: '主账户 · 币安 Binance',
              exchange: 'BINANCE',
              symbol: sym,
              positionSide: side,
              positionAmt: Math.abs(amt),
              entryPrice,
              markPrice: entryPrice,
              unRealizedProfit: upnl,
              ...(marginMode ? { marginMode } : {}),
              ...(marginUsdt !== undefined ? { marginUsdt } : {}),
              updateTime: now,
              lastWsPushAt: now,
              channel: 'ACCOUNT_UPDATE',
              source: 'SERVER_BINANCE_USER_STREAM',
            });

            if (Math.abs(amt) > 0.000001 || ps === 'LONG' || ps === 'SHORT' || hadPos || side === 'LONG') {
              scoutRealtimeEventBus.publish({
                eventId: `MAIN_BN_POS_${now.toString(36)}_${side}_${Math.random().toString(36).slice(2, 6)}`,
                accountRole: 'MAIN_ACCOUNT',
                exchange: 'BINANCE',
                channel: 'ACCOUNT_UPDATE',
                eventType: Math.abs(amt) <= 0.000001 ? 'CLOSE' : 'POSITION_SNAPSHOT',
                symbol: sym,
                positionSide: side,
                positionAmt: Math.abs(amt),
                entryPrice: entryPrice || undefined,
                ...(marginMode ? { marginMode } : {}),
                ...(marginUsdt !== undefined ? { marginUsdt } : {}),
                availableUsdt: Number.isFinite(avail) ? avail : undefined,
                source: 'SERVER_BINANCE_USER_STREAM',
                timestamp: now,
                dedupKey: `MAIN::BINANCE:POS:${sym}_${side}:${Math.abs(amt).toFixed(4)}`,
                detail: `主账户币安仓位变化 ${sym} ${side} -> ${Math.abs(amt)}`,
              });
            }
          }
        }
      } else if (Number.isFinite(avail)) {
        scoutRealtimeEventBus.publish({
          eventId: `MAIN_BN_BAL_${now.toString(36)}`,
          accountRole: 'MAIN_ACCOUNT',
          exchange: 'BINANCE',
          channel: 'ACCOUNT_UPDATE',
          eventType: 'BALANCE_UPDATE',
          symbol: 'USDT',
          availableUsdt: avail,
          source: 'SERVER_BINANCE_USER_STREAM',
          timestamp: now,
          dedupKey: `MAIN::BINANCE:BAL:${Math.floor(now / 1000)}`,
        });
      }
    }
  }

  private syncMainOkxDiagnostic(): void {
    if (!this.mainOkxCreds?.enabled) return;
    const browserDiag = this.mainOkxBrowserDiag;
    const backend = this.mainOkxBackendInfo;
    const browserConnected = Boolean(this.mainOkxSession?.isConnected() || browserDiag?.status === 'CONNECTED');
    const backendConnected = Boolean(backend?.wsConnected || backend?.channelState === 'WS_CONNECTED');
    this.mainOkxBackendConnected = backendConnected;

    let status: WsChannelConnectionStatus = 'CONNECTING';
    let statusText = '🟡 正在建立欧易 Private WS...';

    if (browserConnected && backendConnected) {
      status = 'CONNECTED';
      statusText = '🟢 双通道 WS 毫秒推送中 (前端+后端代理)';
    } else if (backendConnected) {
      status = 'CONNECTED';
      statusText = '🟢 后端代理 OKX Private WS 毫秒推送中';
    } else if (browserConnected) {
      status = 'CONNECTED';
      statusText = '🟢 前端直连 OKX Private WS 毫秒推送中';
    } else if (
      browserDiag?.status === 'AUTH_ERROR' ||
      backend?.channelState === 'AUTH_OR_NET_ERROR'
    ) {
      status = 'AUTH_ERROR';
      statusText = '🔴 欧易主账户鉴权/IP白名单/代理异常';
    } else if (
      browserDiag?.status === 'RECONNECTING' ||
      backend?.channelState === 'REST_FALLBACK'
    ) {
      status = 'RECONNECTING';
      const attempts = Math.max(browserDiag?.reconnectAttempts || 0, backend?.reconnectAttempts || 0);
      statusText = `🟡 断线重连中 (第 ${attempts} 次 · REST 热备)`;
    }

    const subscribed = Array.from(
      new Set([
        ...(browserDiag?.subscribedChannels || []),
        ...(backend?.subscribedChannels || []),
      ])
    );
    const lastHeartbeatAt = Math.max(
      browserDiag?.lastHeartbeatAt || 0,
      backend?.lastWsHeartbeatAt || 0
    ) || undefined;
    const lastEventAt = Math.max(
      browserDiag?.lastEventAt || 0,
      backend?.lastWsEventAt || 0
    ) || undefined;

    scoutRealtimeEventBus.upsertChannel({
      channelKey: 'MAIN::OKX',
      accountRole: 'MAIN_ACCOUNT',
      exchange: 'OKX',
      label: this.mainOkxCreds.isSimulated ? '主账户 · 欧易 OKX (模拟盘)' : '主账户 · 欧易 OKX',
      connectionMode: 'WS_PRIVATE',
      status,
      statusText,
      subscribedChannels: subscribed.length > 0 ? subscribed : ['positions', 'orders', 'balance_and_position', 'account', 'fills'],
      endpoint: backend?.endpoint || browserDiag?.endpoint || OKX_PRIVATE_WS_URL,
      simulated: this.mainOkxCreds.isSimulated,
      lastHeartbeatAt,
      lastEventAt,
      lastReconcileAt: browserDiag?.lastReconcileAt,
      reconnectAttempts: Math.max(browserDiag?.reconnectAttempts || 0, backend?.reconnectAttempts || 0),
      availableUsdt: backend?.availableUsdt ?? browserDiag?.availableUsdt,
      totalWalletUsdt: backend?.totalWalletUsdt ?? browserDiag?.totalWalletUsdt,
      usedMarginUsdt: backend?.usedMarginUsdt ?? browserDiag?.usedMarginUsdt,
      errorDetail:
        status === 'CONNECTED'
          ? undefined
          : backend?.errorDetail || browserDiag?.errorDetail,
      transportSource: 'HYBRID',
      updatedAt: Date.now(),
    });
  }

  public reportOkxMainBackendStatus(info: any): void {
    if (!info || typeof info !== 'object') return;
    this.mainOkxBackendInfo = {
      ...(this.mainOkxBackendInfo || {}),
      ...info,
    };
    this.mainOkxBackendConnected = Boolean(info.wsConnected || info.channelState === 'WS_CONNECTED');
    this.syncMainOkxDiagnostic();
  }

  public reportOkxMainBackendBalance(bal: {
    availableUsdt?: number | null;
    totalWalletUsdt?: number | null;
    usedMarginUsdt?: number | null;
    updatedAt?: number;
  }): void {
    if (!bal) return;
    const availableUsdt = typeof bal.availableUsdt === 'number' ? bal.availableUsdt : NaN;
    const totalWalletUsdt = typeof bal.totalWalletUsdt === 'number' ? bal.totalWalletUsdt : availableUsdt;
    if (!Number.isFinite(availableUsdt) && !Number.isFinite(totalWalletUsdt)) return;
    this.mainOkxBackendInfo = {
      ...(this.mainOkxBackendInfo || {}),
      availableUsdt: Number.isFinite(availableUsdt) ? availableUsdt : totalWalletUsdt,
      totalWalletUsdt: Number.isFinite(totalWalletUsdt) ? totalWalletUsdt : availableUsdt,
      ...(typeof bal.usedMarginUsdt === 'number' ? { usedMarginUsdt: bal.usedMarginUsdt } : {}),
      lastWsEventAt: bal.updatedAt || Date.now(),
    };
    this.syncMainOkxDiagnostic();
    this.mainOkxCallbacks.onBalanceUpdate?.({
      availableUsdt: Number.isFinite(availableUsdt) ? availableUsdt : totalWalletUsdt,
      totalWalletUsdt: Number.isFinite(totalWalletUsdt) ? totalWalletUsdt : availableUsdt,
      ...(typeof bal.usedMarginUsdt === 'number' ? { usedMarginUsdt: bal.usedMarginUsdt } : {}),
      updatedAt: bal.updatedAt || Date.now(),
    });
  }

  public reportOkxMainBackendPositions(deltas: any[]): void {
    if (!Array.isArray(deltas) || deltas.length === 0) return;
    const now = Date.now();
    const label = this.mainOkxCreds?.isSimulated ? '主账户 · 欧易 OKX (模拟盘)' : '主账户 · 欧易 OKX';
    const converted: BrowserOkxParsedPosition[] = [];
    for (const d of deltas) {
      if (!d || !d.symbol) continue;
      const cleanSymbol = String(d.symbol).toUpperCase();
      const positionSide: 'LONG' | 'SHORT' = d.positionSide === 'SHORT' ? 'SHORT' : 'LONG';
      const amt = Math.abs(Number(d.positionAmt || 0));
      const updateTime = Number(d.updateTime || now) || now;
      const recKey = `MAIN_ACCOUNT::MAIN::OKX::${cleanSymbol}_${positionSide}`;
      const hadPos = this.liveWsPositions.has(recKey);
      const parsed: BrowserOkxParsedPosition = {
        symbol: cleanSymbol,
        positionSide,
        positionAmt: amt,
        entryPrice: Number(d.entryPrice || 0) || 0,
        markPrice: Number(d.markPrice || d.entryPrice || 0) || 0,
        unRealizedProfit: Number(d.unRealizedProfit || 0) || 0,
        ...(typeof d.leverage === 'number' ? { leverage: d.leverage } : {}),
        ...(d.marginMode ? { marginMode: d.marginMode } : {}),
        ...(typeof d.marginUsdt === 'number' ? { marginUsdt: d.marginUsdt } : {}),
        ...(typeof d.notionalUsdt === 'number' ? { notionalUsdt: d.notionalUsdt } : {}),
        ...(typeof d.liquidationPrice === 'number' ? { liquidationPrice: d.liquidationPrice } : {}),
        ...(typeof d.openTime === 'number' ? { openTime: d.openTime } : {}),
        updateTime,
        instId: `${cleanSymbol.replace(/USDT$/, '')}-USDT-SWAP`,
        isHistorical: false,
      };
      converted.push(parsed);
      this.upsertWsPositionDelta({
        key: recKey,
        accountRole: 'MAIN_ACCOUNT',
        scoutLabel: label,
        exchange: 'OKX',
        symbol: cleanSymbol,
        positionSide,
        positionAmt: amt,
        entryPrice: parsed.entryPrice,
        markPrice: parsed.markPrice,
        unRealizedProfit: parsed.unRealizedProfit,
        leverage: parsed.leverage,
        marginMode: parsed.marginMode,
        marginUsdt: parsed.marginUsdt,
        notionalUsdt: parsed.notionalUsdt,
        liquidationPrice: parsed.liquidationPrice,
        openTime: parsed.openTime,
        updateTime,
        lastWsPushAt: now,
        channel: 'positions',
        source: String(d.source || 'BACKEND_OKX_PRIVATE_WS'),
      });
      if (amt > 0 || !d.isOneWayZero || hadPos) {
        scoutRealtimeEventBus.publish({
          eventId: `MAIN_OKX_POS_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          accountRole: 'MAIN_ACCOUNT',
          exchange: 'OKX',
          channel: 'positions',
          eventType: amt <= 0.000001 ? 'CLOSE' : 'POSITION_SNAPSHOT',
          symbol: cleanSymbol,
          positionSide,
          positionAmt: amt,
          entryPrice: parsed.entryPrice || undefined,
          markPrice: parsed.markPrice || undefined,
          source: 'BACKEND_OKX_PRIVATE_WS',
          timestamp: updateTime,
          dedupKey: `MAIN::OKX:POS:${cleanSymbol}_${positionSide}:${amt.toFixed(4)}`,
          detail: amt <= 0.000001
            ? `欧易主账户仓位归零平仓 ${cleanSymbol} ${positionSide}`
            : `欧易主账户仓位更新 ${cleanSymbol} ${positionSide} -> ${amt}`,
        });
      }
    }
    if (converted.length > 0) {
      this.mainOkxBackendInfo = {
        ...(this.mainOkxBackendInfo || {}),
        lastWsEventAt: now,
      };
      this.syncMainOkxDiagnostic();
      this.mainOkxCallbacks.onPositionsDelta?.(converted);
    }
  }

  public reportOkxMainBackendOrder(hint: any): void {
    if (!hint || !hint.symbol) return;
    const now = Number(hint.timestamp || Date.now()) || Date.now();
    const sym = String(hint.symbol).toUpperCase();
    const side: 'LONG' | 'SHORT' | undefined =
      hint.positionSide === 'LONG' || hint.positionSide === 'SHORT' ? hint.positionSide : undefined;
    const evt: UnifiedRealtimeEvent = {
      eventId: `MAIN_OKX_ORD_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      accountRole: 'MAIN_ACCOUNT',
      exchange: 'OKX',
      channel: 'orders',
      eventType: 'FILL',
      symbol: sym,
      positionSide: side,
      orderStatus: 'FILLED',
      source: 'BACKEND_OKX_PRIVATE_WS',
      timestamp: now,
      dedupKey: `MAIN::OKX:FILL:${sym}:${side || 'NET'}:${Math.floor(now / 1500)}`,
      detail: `欧易主账户成交通知 ${sym} ${side || ''}`,
    };
    const accepted = scoutRealtimeEventBus.publish(evt);
    if (accepted) {
      this.mainOkxCallbacks.onOrderOrFill?.(evt);
    }
  }

  public reportOkxMainBackendRecovered(): void {
    const now = Date.now();
    scoutRealtimeEventBus.publish({
      eventId: `MAIN_OKX_REC_${now.toString(36)}`,
      accountRole: 'MAIN_ACCOUNT',
      exchange: 'OKX',
      channel: 'positions',
      eventType: 'RECONNECT_RECONCILE',
      symbol: 'SYSTEM',
      source: 'BACKEND_OKX_PRIVATE_WS',
      timestamp: now,
      dedupKey: `MAIN::OKX:RECOVERED:${Math.floor(now / 1500)}`,
      detail: '欧易主账户后端 WS 重连并触发对账同步',
    });
    this.mainOkxCallbacks.onReconnectReconcile?.();
  }

  /**
   * Sync Main Account OKX Private WebSocket lifecycle
   */
  public syncMainOkxCredentials(
    creds: MainOkxCredentialsConfig,
    callbacks: MainOkxRealtimeCallbacks
  ): void {
    this.mainOkxCreds = creds;
    this.mainOkxCallbacks = callbacks;

    const apiKey = creds.apiKey.trim();
    const apiSecret = creds.apiSecret.trim();
    const passphrase = creds.passphrase.trim();
    const shouldConnect = creds.enabled && Boolean(apiKey && apiSecret && passphrase);

    if (!shouldConnect) {
      this.mainOkxBrowserDiag = null;
      this.mainOkxBackendConnected = false;
      this.mainOkxBackendInfo = null;
      if (this.mainOkxSession) {
        this.mainOkxSession.dispose(false);
        this.mainOkxSession = null;
      }
      scoutRealtimeEventBus.upsertChannel({
        channelKey: 'MAIN::OKX',
        accountRole: 'MAIN_ACCOUNT',
        exchange: 'OKX',
        label: '主账户 · 欧易 OKX',
        connectionMode: 'WS_PRIVATE',
        status: 'DISCONNECTED',
        statusText:
          apiKey && apiSecret && passphrase
            ? '⚪ 未开启实盘/模拟盘运行开关'
            : '⚪ 未配置欧易主账户完整密钥',
        subscribedChannels: ['positions', 'orders', 'balance_and_position', 'account', 'fills'],
        simulated: creds.isSimulated,
        reconnectAttempts: 0,
        transportSource: 'HYBRID',
        updatedAt: Date.now(),
      });
      return;
    }

    const fp = `MAIN|OKX|${creds.isSimulated ? 'SIM' : 'LIVE'}|${apiKey}|${apiSecret}|${passphrase}`;
    if (this.mainOkxSession && this.mainOkxSession.fingerprint === fp) {
      return;
    }

    if (this.mainOkxSession) {
      this.mainOkxSession.dispose(false);
      this.mainOkxSession = null;
    }

    void this.ensureOkxCtValLoaded();

    this.mainOkxSession = new OkxBrowserPrivateWsSession(
      {
        channelKey: 'MAIN::OKX',
        accountRole: 'MAIN_ACCOUNT',
        label: creds.isSimulated ? '主账户 · 欧易 OKX (模拟盘)' : '主账户 · 欧易 OKX',
        apiKey,
        apiSecret,
        passphrase,
        isSimulated: creds.isSimulated,
        getCtVal: this.lookupOkxCtVal,
        ensureCtValReady: () => this.ensureOkxCtValLoaded(),
        onDiagnostic: (diag) => {
          this.mainOkxBrowserDiag = diag;
          this.syncMainOkxDiagnostic();
        },
        onPositionsDelta: (positions) => {
          const now = Date.now();
          for (const pos of positions) {
            this.upsertWsPositionDelta({
              key: `MAIN_ACCOUNT::MAIN::OKX::${pos.symbol}_${pos.positionSide}`,
              accountRole: 'MAIN_ACCOUNT',
              scoutLabel: creds.isSimulated ? '主账户 · 欧易 OKX (模拟盘)' : '主账户 · 欧易 OKX',
              exchange: 'OKX',
              symbol: pos.symbol,
              positionSide: pos.positionSide,
              positionAmt: pos.positionAmt,
              entryPrice: pos.entryPrice,
              markPrice: pos.markPrice,
              unRealizedProfit: pos.unRealizedProfit,
              leverage: pos.leverage,
              marginMode: pos.marginMode,
              marginUsdt: pos.marginUsdt,
              notionalUsdt: pos.notionalUsdt,
              liquidationPrice: pos.liquidationPrice,
              openTime: pos.openTime,
              updateTime: pos.updateTime,
              lastWsPushAt: now,
              channel: 'positions',
              source: 'BROWSER_OKX_PRIVATE_WS',
            });
          }
          this.mainOkxCallbacks.onPositionsDelta?.(positions);
        },
        onBalanceUpdate: (bal) => this.mainOkxCallbacks.onBalanceUpdate?.(bal),
        onOrderOrFill: (evt) => this.mainOkxCallbacks.onOrderOrFill?.(evt),
        onReconnectReconcile: () => this.mainOkxCallbacks.onReconnectReconcile?.(),
      },
      fp
    );
    this.mainOkxSession.start();
  }

  public isMainChannelConnected(exchange: WsExchange): boolean {
    if (exchange === 'OKX') {
      return Boolean(this.mainOkxSession?.isConnected() || this.mainOkxBackendConnected);
    }
    return scoutRealtimeEventBus.getChannel('MAIN::BINANCE')?.status === 'CONNECTED';
  }

  /**
   * Sync Scout Accounts (OKX HIDDEN_API browser direct WS + Binance/OKX channel registry)
   */
  public syncScouts(scouts: ScoutAccountConfig[]): void {
    const desiredOkxSessions = new Map<string, OkxBrowserSessionOptions & { fp: string }>();
    const activeChannelKeys = new Set<string>();
    this.latestScoutConfigs.clear();

    for (const scout of scouts) {
      const scoutLabel = formatScoutDisplayLabel(scout);
      const targets = normalizeFollowTargets(scout);
      const activeTargets = targets.filter(
        (t) => t.status === 'ACTIVE' || t.status === 'DRAINING_CLOSE_ONLY'
      );

      if (activeTargets.length > 0) {
        const useLegacySingle =
          activeTargets.length === 1 &&
          activeTargets[0].status === 'ACTIVE' &&
          targets.length === 1;

        for (const target of activeTargets) {
          const taskId = useLegacySingle
            ? scout.id
            : encodeCompositeScoutTargetId(scout.id, target.traderId);
          const ex: WsExchange = target.exchange === 'OKX' ? 'OKX' : 'BINANCE';
          const channelKey = `SCOUT::${taskId}::${ex}`;
          const label = `${scoutLabel} · ${target.nickname || target.traderId}`;
          this.latestScoutConfigs.set(taskId, { label, exchange: ex, enabled: scout.enabled });
          activeChannelKeys.add(channelKey);

          const apiKey = (target.apiKey || scout.apiKey || '').trim();
          const apiSecret = (target.apiSecret || scout.apiSecret || '').trim();
          const passphrase = (target.passphrase || scout.passphrase || '').trim();

          if (
            scout.enabled &&
            ex === 'OKX' &&
            target.connectionMode === 'HIDDEN_API' &&
            apiKey &&
            apiSecret &&
            passphrase
          ) {
            const fp = `SCOUT|${taskId}|OKX|${apiKey}|${apiSecret}|${passphrase}`;
            desiredOkxSessions.set(taskId, {
              channelKey,
              accountRole: 'SCOUT',
              label,
              scoutId: taskId,
              parentScoutId: scout.id,
              traderId: target.traderId,
              traderNickname: target.nickname,
              apiKey,
              apiSecret,
              passphrase,
              isSimulated: false,
              getCtVal: this.lookupOkxCtVal,
              onDiagnostic: (diag) => {
                this.scoutOkxBrowserDiags.set(taskId, diag);
                this.syncScoutOkxDiagnostic(taskId, label);
              },
              onPositionsDelta: (positions) => {
                const now = Date.now();
                for (const pos of positions) {
                  this.upsertWsPositionDelta({
                    key: `SCOUT::${taskId}::OKX::${pos.symbol}_${pos.positionSide}`,
                    accountRole: 'SCOUT',
                    scoutId: taskId,
                    parentScoutId: scout.id,
                    traderId: target.traderId,
                    traderNickname: target.nickname,
                    scoutLabel: label,
                    exchange: 'OKX',
                    symbol: pos.symbol,
                    instId: pos.instId,
                    positionSide: pos.positionSide,
                    positionAmt: pos.positionAmt,
                    contracts: pos.contracts,
                    entryPrice: pos.entryPrice,
                    markPrice: pos.markPrice,
                    unRealizedProfit: pos.unRealizedProfit,
                    leverage: pos.leverage,
                    marginMode: pos.marginMode,
                    marginUsdt: pos.marginUsdt,
                    notionalUsdt: pos.notionalUsdt,
                    liquidationPrice: pos.liquidationPrice,
                    openTime: pos.openTime,
                    updateTime: pos.updateTime,
                    lastWsPushAt: now,
                    channel: 'positions',
                    source: 'BROWSER_OKX_PRIVATE_WS',
                    isHistorical: pos.isHistorical,
                  });
                }
              },
              onBalanceUpdate: () => {
                this.syncScoutOkxDiagnostic(taskId, label);
              },
              fp,
            });
          } else {
            this.upsertScoutFallbackChannel(
              channelKey,
              taskId,
              scout.id,
              ex,
              label,
              target.nickname,
              target.connectionMode === 'HIDDEN_API' ? 'WS_PRIVATE' : 'PUBLIC_DIRECT',
              scout.enabled
            );
          }
        }
      } else {
        const ex: WsExchange = scout.exchange === 'OKX' ? 'OKX' : 'BINANCE';
        const channelKey = `SCOUT::${scout.id}::${ex}`;
        const label = scoutLabel;
        const isHidden =
          ex === 'OKX' ||
          Boolean((scout.apiKey || '').trim() && (scout.apiSecret || '').trim() && scout.exchange !== 'BINANCE_LEAD');
        this.latestScoutConfigs.set(scout.id, { label, exchange: ex, enabled: scout.enabled });
        activeChannelKeys.add(channelKey);

        const apiKey = (scout.apiKey || '').trim();
        const apiSecret = (scout.apiSecret || '').trim();
        const passphrase = (scout.passphrase || '').trim();
        if (scout.enabled && ex === 'OKX' && isHidden && apiKey && apiSecret && passphrase) {
          const fp = `SCOUT|${scout.id}|OKX|${apiKey}|${apiSecret}|${passphrase}`;
          desiredOkxSessions.set(scout.id, {
            channelKey,
            accountRole: 'SCOUT',
            label,
            scoutId: scout.id,
            parentScoutId: scout.id,
            traderId: scout.leadTraderId || scout.leadPortfolioId || undefined,
            traderNickname: scout.leadTraderName || scout.leadInfo?.nickname || undefined,
            apiKey,
            apiSecret,
            passphrase,
            isSimulated: false,
            getCtVal: this.lookupOkxCtVal,
            onDiagnostic: (diag) => {
              this.scoutOkxBrowserDiags.set(scout.id, diag);
              this.syncScoutOkxDiagnostic(scout.id, label);
            },
            onPositionsDelta: (positions) => {
              const now = Date.now();
              for (const pos of positions) {
                this.upsertWsPositionDelta({
                  key: `SCOUT::${scout.id}::OKX::${pos.symbol}_${pos.positionSide}`,
                  accountRole: 'SCOUT',
                  scoutId: scout.id,
                  parentScoutId: scout.id,
                  traderId: scout.leadTraderId || scout.leadPortfolioId || undefined,
                  traderNickname: scout.leadTraderName || scout.leadInfo?.nickname || undefined,
                  scoutLabel: label,
                  exchange: 'OKX',
                  symbol: pos.symbol,
                  instId: pos.instId,
                  positionSide: pos.positionSide,
                  positionAmt: pos.positionAmt,
                  contracts: pos.contracts,
                  entryPrice: pos.entryPrice,
                  markPrice: pos.markPrice,
                  unRealizedProfit: pos.unRealizedProfit,
                  leverage: pos.leverage,
                  marginMode: pos.marginMode,
                  marginUsdt: pos.marginUsdt,
                  notionalUsdt: pos.notionalUsdt,
                  liquidationPrice: pos.liquidationPrice,
                  openTime: pos.openTime,
                  updateTime: pos.updateTime,
                  lastWsPushAt: now,
                  channel: 'positions',
                  source: 'BROWSER_OKX_PRIVATE_WS',
                  isHistorical: pos.isHistorical,
                });
              }
            },
            onBalanceUpdate: () => {
              this.syncScoutOkxDiagnostic(scout.id, label);
            },
            fp,
          });
        } else {
          this.upsertScoutFallbackChannel(
            channelKey,
            scout.id,
            scout.id,
            ex,
            label,
            scout.leadTraderName || scout.leadInfo?.nickname,
            isHidden ? 'WS_PRIVATE' : 'PUBLIC_DIRECT',
            scout.enabled
          );
        }
      }
    }

    // Stop removed/disabled browser OKX scout sessions
    for (const [taskId, session] of this.scoutOkxSessions.entries()) {
      const desired = desiredOkxSessions.get(taskId);
      if (!desired || desired.fp !== session.fingerprint) {
        session.dispose(false);
        this.scoutOkxSessions.delete(taskId);
        this.scoutOkxBrowserDiags.delete(taskId);
      }
    }

    if (desiredOkxSessions.size > 0) {
      void this.ensureOkxCtValLoaded();
    }

    for (const [taskId, opts] of desiredOkxSessions.entries()) {
      if (!this.scoutOkxSessions.has(taskId)) {
        const { fp, ...sessionOpts } = opts;
        const session = new OkxBrowserPrivateWsSession(sessionOpts, fp);
        this.scoutOkxSessions.set(taskId, session);
        session.start();
      }
    }

    scoutRealtimeEventBus.pruneScoutChannels(activeChannelKeys);
  }

  private upsertScoutFallbackChannel(
    channelKey: string,
    scoutId: string,
    parentScoutId: string,
    exchange: WsExchange,
    label: string,
    traderNickname: string | undefined,
    connectionMode: 'WS_PRIVATE' | 'PUBLIC_DIRECT',
    enabled: boolean
  ): void {
    const backendTask = this.latestBackendTasks.get(scoutId);
    if (backendTask) {
      this.applyBackendTaskToBus(backendTask, label);
      return;
    }

    scoutRealtimeEventBus.upsertChannel({
      channelKey,
      accountRole: 'SCOUT',
      exchange,
      label,
      scoutId,
      parentScoutId,
      traderNickname,
      connectionMode,
      status: enabled ? 'CONNECTING' : 'DISCONNECTED',
      statusText: !enabled
        ? '⚪ 未启动监听'
        : connectionMode === 'PUBLIC_DIRECT'
          ? '🟢 公域带单直连采集'
          : exchange === 'BINANCE'
            ? '🟡 等待后端币安 UserStream WS...'
            : '🟡 准备建连私有 WS...',
      subscribedChannels:
        connectionMode === 'PUBLIC_DIRECT'
          ? ['PUBLIC_LEAD_POLL']
          : exchange === 'OKX'
            ? ['positions', 'orders', 'balance_and_position', 'account']
            : ['ACCOUNT_UPDATE', 'ORDER_TRADE_UPDATE', 'TRADE_LITE'],
      reconnectAttempts: 0,
      transportSource: 'BACKEND_PROXY_WS',
      updatedAt: Date.now(),
    });
  }

  /**
   * Ingest backend /api/scout/monitor/state snapshot (covers Binance scouts + Node-proxy OKX scouts + recentWsEvents)
   */
  public ingestBackendSnapshot(snapshot: BackendMonitorSnapshotLike | null | undefined): void {
    if (!snapshot) return;

    if (Array.isArray(snapshot.tasks)) {
      this.latestBackendTasks.clear();
      const activeBackendLiveScoutPrefixes = new Set<string>();
      for (const task of snapshot.tasks) {
        this.latestBackendTasks.set(task.scoutId, task);
        const cfg = this.latestScoutConfigs.get(task.scoutId);
        const label =
          cfg?.label ||
          (task.boundTraderNickname ? `${task.scoutName} · ${task.boundTraderNickname}` : task.scoutName);
        this.applyBackendTaskToBus(task, label);

        if (task.connectionMode === 'HIDDEN_API' || task.runMode === 'LIVE') {
          const ex: WsExchange = task.exchange === 'OKX' ? 'OKX' : 'BINANCE';
          const prefix = `SCOUT::${task.scoutId}::${ex}::`;
          const isTaskPaused = task.status === 'PAUSED';
          if (!isTaskPaused) {
            activeBackendLiveScoutPrefixes.add(prefix);
          }
          const seenForTask = new Set<string>();
          const pushTs = task.lastWsEventAt || task.lastSuccessAt || snapshot.updatedAt || Date.now();
          if (!isTaskPaused && Array.isArray(task.detectedPositions)) {
            for (const pos of task.detectedPositions) {
              if (!pos || pos.positionAmt <= 0) continue;
              const recKey = `${prefix}${pos.symbol}_${pos.positionSide}`;
              seenForTask.add(recKey);
              if (pos.plaintextRestoredFrom && !pos.isPrivacyMasked && !String(pos.symbol || '').startsWith('PRIVACY_')) {
                for (const existingKey of Array.from(this.liveWsPositions.keys())) {
                  if (
                    existingKey.startsWith(`${prefix}PRIVACY_`) &&
                    existingKey.endsWith(`_${pos.positionSide}`)
                  ) {
                    this.liveWsPositions.delete(existingKey);
                  }
                }
              }
              const isLeadOrCopyFallback = Boolean(
                (ex === 'BINANCE' && task.binanceCopyWalletOnly) ||
                  /带单直读兜底|公域|REST/.test(String(pos.source || ''))
              );
              this.upsertWsPositionDelta({
                key: recKey,
                accountRole: 'SCOUT',
                scoutId: task.scoutId,
                parentScoutId: task.parentScoutId || parseScoutTargetKey(task.scoutId).parentScoutId,
                traderId: parseScoutTargetKey(task.scoutId).targetTraderId || task.leadPortfolioId,
                traderNickname: task.boundTraderNickname,
                scoutLabel: label,
                exchange: ex,
                symbol: pos.symbol,
                instId: pos.instId,
                positionSide: pos.positionSide,
                positionAmt: pos.positionAmt,
                contracts: pos.contracts,
                entryPrice: pos.entryPrice,
                markPrice: pos.markPrice,
                unRealizedProfit: pos.unRealizedProfit,
                leverage: pos.leverage,
                marginMode: pos.marginMode,
                marginUsdt: pos.marginUsdt,
                notionalUsdt: pos.notionalUsdt,
                liquidationPrice: pos.liquidationPrice,
                openTime: pos.openTime,
                updateTime: pos.updateTime,
                lastWsPushAt: pushTs,
                channel: task.wsConnected && !isLeadOrCopyFallback ? 'WS_STREAM' : 'REST_RECONCILE',
                source:
                  pos.source ||
                  (task.wsConnected && !isLeadOrCopyFallback ? 'BACKEND_SCOUT_WS' : 'REST热备'),
                isHistorical: pos.isHistorical,
                isPrivacyMasked: Boolean(pos.isPrivacyMasked),
                plaintextRestoredFrom: pos.plaintextRestoredFrom,
              });
            }
          }
          // 若后端对账快照已无某持仓（或任务已暂停），立即清理已平仓残留；浏览器仅负责普通 SWAP WS 时仍允许清理已平跟单子仓
          const browserSession = ex === 'OKX' ? this.scoutOkxSessions.get(task.scoutId) : undefined;
          const browserConnected = Boolean(browserSession?.isConnected());
          const snapshotBoundary = (snapshot.updatedAt || Date.now()) + 1500;
          for (const [k, v] of this.liveWsPositions.entries()) {
            if (!k.startsWith(prefix) || seenForTask.has(k)) continue;
            const shouldPrune =
              isTaskPaused ||
              !browserConnected ||
              v.source !== 'BROWSER_OKX_PRIVATE_WS' ||
              v.lastWsPushAt <= snapshotBoundary;
            if (shouldPrune) {
              this.liveWsPositions.delete(k);
              this.scheduleWsPositionsNotify();
            }
          }
        }
      }
      // 清理已停止/移除的后端侦察兵仓位
      for (const k of this.liveWsPositions.keys()) {
        if (k.startsWith('SCOUT::')) {
          const parts = k.split('::');
          const taskPrefix = `${parts[0]}::${parts[1]}::${parts[2]}::`;
          const taskId = parts[1];
          const browserConnected = this.scoutOkxSessions.get(taskId)?.isConnected();
          if (!activeBackendLiveScoutPrefixes.has(taskPrefix) && !browserConnected) {
            this.liveWsPositions.delete(k);
            this.scheduleWsPositionsNotify();
          }
        }
      }
    }

    if (Array.isArray(snapshot.recentWsEvents)) {
      // Oldest first so chronological publish order is preserved
      const ordered = [...snapshot.recentWsEvents].reverse();
      for (const evt of ordered) {
        if (!evt?.eventId || this.seenBackendEventIds.has(evt.eventId)) continue;
        this.seenBackendEventIds.add(evt.eventId);
        if (this.seenBackendEventIds.size > 400) {
          const first = this.seenBackendEventIds.values().next().value;
          if (first) this.seenBackendEventIds.delete(first);
        }
        const taskRef = evt.scoutId ? this.latestBackendTasks.get(evt.scoutId) : undefined;
        const allowWsPosUpsert =
          !taskRef || taskRef.connectionMode === 'HIDDEN_API' || taskRef.runMode === 'LIVE';
        if (
          allowWsPosUpsert &&
          evt.accountRole === 'SCOUT' &&
          evt.scoutId &&
          evt.symbol &&
          evt.symbol !== 'SYSTEM' &&
          evt.symbol !== 'USDT' &&
          evt.positionSide &&
          (evt.eventType === 'OPEN' ||
            evt.eventType === 'ADD' ||
            evt.eventType === 'REDUCE' ||
            evt.eventType === 'CLOSE' ||
            evt.eventType === 'POSITION_SNAPSHOT')
        ) {
          const amt = evt.eventType === 'CLOSE' ? 0 : Number(evt.positionAmt ?? 0);
          // 严禁历史 recentWsEvents 在对账快照已清空该持仓后将其“复活”写入 liveWsPositions
          const isStillInAuthoritativeTask =
            !taskRef ||
            (taskRef.status !== 'PAUSED' &&
              Array.isArray(taskRef.detectedPositions) &&
              taskRef.detectedPositions.some(
                (p) =>
                  p.symbol === evt.symbol &&
                  p.positionSide === evt.positionSide &&
                  p.positionAmt > 0
              ));
          if (amt === 0 || isStillInAuthoritativeTask) {
            this.upsertWsPositionDelta({
              key: `SCOUT::${evt.scoutId}::${evt.exchange}::${evt.symbol}_${evt.positionSide}`,
              accountRole: 'SCOUT',
              scoutId: evt.scoutId,
              parentScoutId: evt.parentScoutId || parseScoutTargetKey(evt.scoutId).parentScoutId,
              traderId: evt.traderId,
              traderNickname: evt.traderNickname,
              scoutLabel: evt.scoutLabel,
              exchange: evt.exchange,
              symbol: evt.symbol,
              positionSide: evt.positionSide,
              positionAmt: amt,
              entryPrice: evt.entryPrice ?? evt.price ?? 0,
              markPrice: evt.markPrice ?? evt.price ?? evt.entryPrice ?? 0,
              unRealizedProfit: evt.realizedPnl ?? 0,
              leverage: evt.leverage,
              marginMode: evt.marginMode,
              marginUsdt: evt.marginUsdt,
              notionalUsdt: evt.notionalUsdt,
              liquidationPrice: evt.liquidationPrice,
              openTime: evt.openTime,
              updateTime: evt.timestamp,
              lastWsPushAt: evt.timestamp,
              channel: evt.channel,
              source: evt.source,
              isHistorical: evt.isHistorical,
            });
          }
        }
        scoutRealtimeEventBus.publish(evt);
      }
    }

    for (const listener of this.backendSnapshotListeners) {
      try {
        listener(snapshot);
      } catch {}
    }
  }

  private syncScoutOkxDiagnostic(taskId: string, label: string): void {
    const channelKey = `SCOUT::${taskId}::OKX`;
    const browserOkxSession = this.scoutOkxSessions.get(taskId);
    const browserDiag = this.scoutOkxBrowserDiags.get(taskId);
    const task = this.latestBackendTasks.get(taskId);
    const existingDiag = scoutRealtimeEventBus.getChannel(channelKey);
    const cfg = this.latestScoutConfigs.get(taskId);
    const resolvedLabel = label || cfg?.label || existingDiag?.label || taskId;

    const browserConnected = Boolean(
      browserOkxSession?.isConnected() || browserDiag?.status === 'CONNECTED'
    );
    const backendConnected = Boolean(
      task && (task.channelMode === 'WS_PUSH' || task.wsConnected)
    );
    const isPaused = Boolean(
      (task && (task.status === 'PAUSED' || task.status === 'IDLE')) ||
        (cfg && !cfg.enabled)
    );

    let status: WsChannelConnectionStatus = 'CONNECTING';
    let statusText = '🟡 准备建连欧易 Private WS...';

    if (isPaused) {
      status = 'DISCONNECTED';
      statusText = '⚪ 监听已暂停';
    } else if (task?.okx59263FallbackActive && task.status === 'RUNNING') {
      status = 'CONNECTED';
      statusText = backendConnected
        ? '🟢 私有WS实时广播中 · 59263明文融合'
        : '🟢 59263降级·带单员直读高频同步 (1.8s)';
    } else if (browserConnected && backendConnected) {
      status = 'CONNECTED';
      statusText = '🟢 私有WS实时广播中 (前端+后端双通道)';
    } else if (backendConnected) {
      status = 'CONNECTED';
      statusText = '🟢 私有WS实时广播中 (后端代理WS)';
    } else if (browserConnected) {
      status = 'CONNECTED';
      statusText = '🟢 私有WS实时广播中 (前端直连WS)';
    } else if (task?.channelMode === 'AUTH_ERROR' || task?.status === 'ERROR') {
      status = 'AUTH_ERROR';
      statusText = task?.channelStatusLabel || '🔴 WS受阻（鉴权或网络异常）';
    } else if (browserDiag?.status === 'AUTH_ERROR' && !task) {
      status = 'AUTH_ERROR';
      statusText = '🔴 WS受阻（密钥或IP白名单异常）';
    } else if (
      task?.channelMode === 'REST_FALLBACK' ||
      task?.status === 'CONNECTING' ||
      task?.status === 'RUNNING' ||
      browserDiag?.status === 'RECONNECTING'
    ) {
      const attempts = Math.max(
        task?.wsReconnectAttempts ?? 0,
        browserDiag?.reconnectAttempts ?? 0
      );
      status = 'REST_FALLBACK';
      statusText =
        attempts > 0
          ? `🟡 WS重连中 (第 ${attempts} 次)`
          : '🟡 WS重连中';
    } else if (browserDiag) {
      status = browserDiag.status;
      statusText = browserDiag.statusText;
    }

    const subscribed = Array.from(
      new Set([
        ...(task?.wsSubscribedChannels || []),
        ...(browserDiag?.subscribedChannels || []),
      ])
    );

    const lastHeartbeatAt =
      Math.max(
        task?.lastWsHeartbeatAt || task?.lastSuccessAt || 0,
        browserDiag?.lastHeartbeatAt || 0
      ) || undefined;
    const lastEventAt =
      Math.max(
        task?.lastWsEventAt || 0,
        browserDiag?.lastEventAt || 0,
        existingDiag?.lastEventAt || 0
      ) || undefined;

    scoutRealtimeEventBus.upsertChannel({
      channelKey,
      accountRole: 'SCOUT',
      exchange: 'OKX',
      label: resolvedLabel,
      scoutId: taskId,
      parentScoutId:
        task?.parentScoutId ||
        browserDiag?.parentScoutId ||
        parseScoutTargetKey(taskId).parentScoutId,
      traderNickname:
        task?.boundTraderNickname || browserDiag?.traderNickname || existingDiag?.traderNickname,
      connectionMode: 'WS_PRIVATE',
      status,
      statusText,
      subscribedChannels:
        subscribed.length > 0
          ? subscribed
          : ['positions', 'orders', 'balance_and_position', 'account'],
      endpoint: task?.wsEndpoint || browserDiag?.endpoint || OKX_PRIVATE_WS_URL,
      lastHeartbeatAt,
      lastEventAt,
      lastReconcileAt:
        task?.lastReconcileAt ||
        task?.lastSuccessAt ||
        browserDiag?.lastReconcileAt ||
        existingDiag?.lastReconcileAt,
      reconnectAttempts: Math.max(
        task?.wsReconnectAttempts ?? 0,
        browserDiag?.reconnectAttempts ?? 0
      ),
      availableUsdt:
        typeof task?.subAccountAvailableUsdt === 'number'
          ? task.subAccountAvailableUsdt
          : browserDiag?.availableUsdt ?? existingDiag?.availableUsdt,
      totalWalletUsdt:
        typeof task?.subAccountTotalUsdt === 'number'
          ? task.subAccountTotalUsdt
          : browserDiag?.totalWalletUsdt ?? existingDiag?.totalWalletUsdt,
      fundingUsdt:
        typeof task?.subAccountFundingUsdt === 'number'
          ? task.subAccountFundingUsdt
          : existingDiag?.fundingUsdt,
      usedMarginUsdt:
        typeof task?.subAccountUsedMarginUsdt === 'number'
          ? task.subAccountUsedMarginUsdt
          : browserDiag?.usedMarginUsdt ?? existingDiag?.usedMarginUsdt,
      balanceError: task?.subAccountBalanceError,
      errorDetail:
        status === 'CONNECTED'
          ? undefined
          : task?.channelErrorDetail || task?.lastError || browserDiag?.errorDetail,
      transportSource: browserOkxSession ? 'HYBRID' : 'BACKEND_PROXY_WS',
      updatedAt: Date.now(),
    });
  }

  private applyBackendTaskToBus(task: BackendMonitorTaskLike, label: string): void {
    const ex: WsExchange = task.exchange === 'OKX' ? 'OKX' : 'BINANCE';
    if (ex === 'OKX' && task.connectionMode === 'HIDDEN_API') {
      this.syncScoutOkxDiagnostic(task.scoutId, label);
      return;
    }

    const channelKey = `SCOUT::${task.scoutId}::${ex}`;
    const existingDiag = scoutRealtimeEventBus.getChannel(channelKey);

    let status: WsChannelConnectionStatus = 'DISCONNECTED';
    let statusText = '⚪ 通道未启动';

    if (task.status === 'PAUSED' || task.status === 'IDLE') {
      status = 'DISCONNECTED';
      statusText = '⚪ 监听已暂停';
    } else if (task.connectionMode === 'PUBLIC_DIRECT') {
      if (task.status === 'ERROR' || task.status === 'FUSED_DISCONNECTED') {
        status = 'RECONNECTING';
        statusText = '🔴 公域轮询异常，重试中';
      } else if (task.status === 'RUNNING') {
        status = 'CONNECTED';
        statusText = '🟢 公域带单高速直连中';
      } else {
        status = 'CONNECTING';
        statusText = '🟡 公域直连初始化...';
      }
    } else if (task.channelMode === 'WS_PUSH' || task.wsConnected) {
      status = 'CONNECTED';
      const hasCopyWalletFunds =
        ex === 'BINANCE' &&
        typeof task.binanceCopyWalletUsdt === 'number' &&
        task.binanceCopyWalletUsdt > 0;
      const isCopyWalletEmptyRestricted = Boolean(
        ex === 'BINANCE' &&
          (task.binanceCopyWalletOnly || hasCopyWalletFunds) &&
          (!Array.isArray(task.detectedPositions) || task.detectedPositions.length === 0)
      );
      statusText = task.binanceCopyWalletOnly || hasCopyWalletFunds
        ? task.fallbackRateLimited
          ? '🟡 带单兜底冷却中 · 小号WS在线'
          : isCopyWalletEmptyRestricted && hasCopyWalletFunds
            ? `💼 跟单钱包 ${task.binanceCopyWalletUsdt!.toFixed(2)}U · 持仓只读受限`
            : '🟡 跟单子钱包补充对账 (小号WS优先)'
        : task.channelStatusLabel || '🟢 私有WS实时广播中';
    } else if (task.channelMode === 'AUTH_ERROR' || task.status === 'ERROR') {
      status = 'AUTH_ERROR';
      statusText = task.channelStatusLabel || '🔴 WS受阻（鉴权或网络异常）';
    } else if (task.channelMode === 'REST_FALLBACK' || task.status === 'CONNECTING' || task.status === 'RUNNING') {
      status = 'REST_FALLBACK';
      statusText =
        (task.wsReconnectAttempts || 0) > 0
          ? `🟡 WS重连中 (第 ${task.wsReconnectAttempts} 次)`
          : '🟡 WS重连中';
    }

    scoutRealtimeEventBus.upsertChannel({
      channelKey,
      accountRole: 'SCOUT',
      exchange: ex,
      label,
      scoutId: task.scoutId,
      parentScoutId: task.parentScoutId || parseScoutTargetKey(task.scoutId).parentScoutId,
      traderNickname: task.boundTraderNickname,
      connectionMode: task.connectionMode === 'PUBLIC_DIRECT' ? 'PUBLIC_DIRECT' : 'WS_PRIVATE',
      status,
      statusText,
      subscribedChannels:
        task.wsSubscribedChannels && task.wsSubscribedChannels.length > 0
          ? task.wsSubscribedChannels
          : task.connectionMode === 'PUBLIC_DIRECT'
            ? ['PUBLIC_LEAD_POLL']
            : ex === 'OKX'
              ? ['positions', 'orders', 'balance_and_position', 'account']
              : ['ACCOUNT_UPDATE', 'ORDER_TRADE_UPDATE', 'TRADE_LITE'],
      endpoint: task.wsEndpoint,
      lastHeartbeatAt: task.lastWsHeartbeatAt || task.lastSuccessAt,
      lastEventAt: task.lastWsEventAt ?? existingDiag?.lastEventAt,
      lastReconcileAt: task.lastReconcileAt || task.lastSuccessAt,
      reconnectAttempts: task.wsReconnectAttempts ?? 0,
      availableUsdt: task.subAccountAvailableUsdt,
      totalWalletUsdt: task.subAccountTotalUsdt,
      fundingUsdt: task.subAccountFundingUsdt,
      usedMarginUsdt: task.subAccountUsedMarginUsdt,
      balanceError: task.subAccountBalanceError,
      errorDetail: status === 'CONNECTED' ? undefined : task.channelErrorDetail || task.lastError,
      transportSource: 'BACKEND_PROXY_WS',
      updatedAt: Date.now(),
    });
  }

  public reconnectChannel(channelKey: string): void {
    if (channelKey === 'MAIN::OKX') {
      this.mainOkxSession?.forceReconnect();
      this.mainOkxBackendReconnectHandler?.();
      return;
    }
    if (channelKey === 'MAIN::BINANCE') {
      this.binanceReconnectHandler?.();
      return;
    }
    if (channelKey.startsWith('SCOUT::')) {
      const parts = channelKey.split('::');
      const taskId = parts[1];
      const session = taskId ? this.scoutOkxSessions.get(taskId) : undefined;
      session?.forceReconnect();
      this.scoutBackendReconnectHandler?.();
    }
  }

  public reconnectAll(): void {
    this.mainOkxSession?.forceReconnect();
    this.mainOkxBackendReconnectHandler?.();
    this.binanceReconnectHandler?.();
    for (const session of this.scoutOkxSessions.values()) {
      session.forceReconnect();
    }
    this.scoutBackendReconnectHandler?.();
  }

  public disposeAll(): void {
    if (typeof window !== 'undefined') {
      if (this.powerResumeListener) {
        window.removeEventListener('savior-power-resume', this.powerResumeListener);
        this.powerResumeListener = null;
      }
      if (this.onlineListener) {
        window.removeEventListener('online', this.onlineListener);
        this.onlineListener = null;
      }
    }
    this.wsPositionsEmitTimer = null;
    if (this.mainOkxSession) {
      this.mainOkxSession.dispose(true);
      this.mainOkxSession = null;
    }
    for (const session of this.scoutOkxSessions.values()) {
      session.dispose(true);
    }
    this.scoutOkxSessions.clear();
  }
}

export const dualExchangeWsClient = new DualExchangeWsClient();
