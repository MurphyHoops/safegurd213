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
import axios from 'axios';
import WebSocket from 'ws';
import { HttpsProxyAgent } from 'https-proxy-agent';

export type PrivateWsExchange = 'OKX' | 'BINANCE';
export type PrivateWsChannelState =
  | 'WS_CONNECTED'
  | 'REST_FALLBACK'
  | 'AUTH_OR_NET_ERROR'
  | 'DISCONNECTED';

export interface PrivateAccountBalance {
  availableUsdt: number | null;
  totalWalletUsdt: number | null;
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
  updateTime: number;
  source: string;
  isOneWayZero?: boolean; // 单向持仓归零时同时检查 LONG/SHORT 键
}

export interface PrivateWsSessionConfig {
  scoutId: string;
  exchange: PrivateWsExchange;
  apiKey: string;
  apiSecret: string;
  passphrase?: string;
  okxCtValLookup?: (instId: string) => number;
}

export interface PrivateWsSessionCallbacks {
  onPositionDeltas: (deltas: PrivateWsPositionDelta[]) => void;
  onOrderFillHint: (hint: { symbol: string; positionSide?: 'LONG' | 'SHORT'; timestamp: number }) => void;
  onBalanceUpdate: (balance: PrivateAccountBalance) => void;
  onReconnectReconcile: () => void;
  onStateChange: (info: PrivateWsRuntimeInfo) => void;
}

export interface PrivateWsRuntimeInfo {
  channelState: PrivateWsChannelState;
  wsConnected: boolean;
  lastWsHeartbeatAt?: number;
  lastWsMessageAt?: number;
  reconnectAttempts: number;
  errorDetail?: string;
}

export interface PrivateHttpResponse {
  ok: boolean;
  status: number;
  data: any;
}

const OKX_PRIVATE_WS_URL = 'wss://ws.okx.com:8443/ws/v5/private';
const BINANCE_FAPI_BASE = 'https://fapi.binance.com';
const BINANCE_FSTREAM_WS_BASE = 'wss://fstream.binance.com/ws';

const WS_PING_INTERVAL_MS = 20_000; // 每 20 秒发送心跳 ping
const WS_PONG_TIMEOUT_MS = 45_000; // 超 45 秒未收到 pong 判定为僵尸连接
const BINANCE_LISTEN_KEY_RENEW_MS = 25 * 60 * 1000; // 每 25 分钟续期 listenKey（防止 60 分钟过期）
const RECONNECT_CALIBRATION_DELAY_MS = 1_000; // 重连订阅成功后第 1 秒强制触发 REST 全量快照对账
const RECONNECT_BACKOFF_STEPS_MS = [5_000, 15_000, 30_000, 60_000];
const OKX_1000_BASES = new Set(['PEPE', 'SHIB', 'BONK', 'FLOKI', 'LUNC', 'RATS', 'SATS', 'XEC']);

const proxyAgentCache = new Map<string, HttpsProxyAgent<string>>();

export function getConfiguredProxyUrl(): string {
  return String(
    process.env.HTTPS_PROXY ||
      process.env.https_proxy ||
      process.env.HTTP_PROXY ||
      process.env.http_proxy ||
      process.env.ALL_PROXY ||
      process.env.all_proxy ||
      ''
  ).trim();
}

export function getSharedProxyAgent(): HttpsProxyAgent<string> | undefined {
  const proxyUrl = getConfiguredProxyUrl();
  if (!proxyUrl) return undefined;
  let agent = proxyAgentCache.get(proxyUrl);
  if (!agent) {
    agent = new HttpsProxyAgent(proxyUrl);
    proxyAgentCache.set(proxyUrl, agent);
  }
  return agent;
}

/**
 * 兼容系统代理环境变量的私有 REST 请求封装（遵循 HTTPS_PROXY / HTTP_PROXY / ALL_PROXY）
 */
export async function privateHttpRequest(
  url: string,
  options: {
    method: 'GET' | 'POST' | 'PUT' | 'DELETE';
    headers?: Record<string, string>;
    signal?: AbortSignal;
    timeoutMs?: number;
  }
): Promise<PrivateHttpResponse> {
  const agent = getSharedProxyAgent();
  const res = await axios.request({
    url,
    method: options.method,
    headers: options.headers,
    timeout: options.timeoutMs ?? 8000,
    signal: options.signal,
    validateStatus: () => true,
    ...(agent ? { httpsAgent: agent, proxy: false as const } : {}),
  });
  return {
    ok: res.status >= 200 && res.status < 300,
    status: res.status,
    data: res.data,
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
    if (['60004', '60005', '60006', '60007', '60009', '60012', '60024', '50111', '50113', '50114', '50115'].includes(codeStr)) {
      return true;
    }
    return /invalid sign|api key|passphrase|ip.*whitelist|permission/i.test(text);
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

  private currentListenKey: string | null = null;
  private lastPongAt = 0;
  private lastWsHeartbeatAt?: number;
  private lastWsMessageAt?: number;
  private reconnectAttempts = 0;
  private channelState: PrivateWsChannelState = 'REST_FALLBACK';
  private wsConnected = false;
  private errorDetail?: string;
  private connectingFlag = false;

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

  public getRuntimeInfo(): PrivateWsRuntimeInfo {
    return {
      channelState: this.channelState,
      wsConnected: this.wsConnected,
      lastWsHeartbeatAt: this.lastWsHeartbeatAt,
      lastWsMessageAt: this.lastWsMessageAt,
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
      if (this.config.exchange === 'OKX') {
        this.connectOkxPrivateWs();
      } else {
        await this.connectBinanceUserStream();
      }
    } finally {
      this.connectingFlag = false;
    }
  }

  private connectOkxPrivateWs(): void {
    if (this.disposed) return;
    const agent = getSharedProxyAgent();
    const ws = new WebSocket(OKX_PRIVATE_WS_URL, {
      ...(agent ? { agent } : {}),
      handshakeTimeout: 10_000,
    });
    this.ws = ws;
    this.lastPongAt = Date.now();

    ws.on('open', () => {
      if (this.disposed || this.ws !== ws) return;
      this.lastPongAt = Date.now();
      const timestamp = Math.floor(Date.now() / 1000).toString();
      const sign = crypto
        .createHmac('sha256', this.config.apiSecret)
        .update(`${timestamp}GET/users/self/verify`)
        .digest('base64');
      try {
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
        this.errorDetail = `欧易 WS 发送鉴权包失败: ${err?.message || '未知错误'}`;
        this.scheduleReconnect(false);
      }
    });

    ws.on('message', (rawData: WebSocket.RawData) => {
      if (this.disposed || this.ws !== ws) return;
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
          try {
            ws.send(
              JSON.stringify({
                op: 'subscribe',
                args: [
                  { channel: 'positions', instType: 'SWAP' },
                  { channel: 'orders', instType: 'SWAP' },
                ],
              })
            );
          } catch {}
        } else {
          const isAuth = isPermanentAuthError('OKX', msg.code, msg.msg);
          this.errorDetail = `欧易私有 WS 鉴权失败 [${msg.code || 'ERR'}]: ${
            msg.msg || '请检查只读 API Key / Secret / Passphrase'
          }`;
          this.cleanupSocketOnly();
          this.scheduleReconnect(isAuth);
        }
        return;
      }

      if (msg.event === 'subscribe') {
        this.wsConnected = true;
        this.channelState = 'WS_CONNECTED';
        this.reconnectAttempts = 0;
        this.errorDetail = undefined;
        this.lastPongAt = now;
        this.lastWsHeartbeatAt = now;
        this.emitState();
        // 每次订阅成功第 1 秒强制触发一次私有 REST 全量对账
        this.scheduleReconnectReconcile();
        return;
      }

      if (msg.event === 'error') {
        const isAuth = isPermanentAuthError('OKX', msg.code, msg.msg);
        this.errorDetail = `欧易私有 WS 通道报错 [${msg.code || 'ERR'}]: ${msg.msg || '连接异常'}`;
        if (isAuth) {
          this.channelState = 'AUTH_OR_NET_ERROR';
        }
        this.emitState();
        return;
      }

      const channel = String(msg.arg?.channel || '').toLowerCase();
      if (channel === 'positions' && Array.isArray(msg.data)) {
        this.lastPongAt = now;
        this.lastWsHeartbeatAt = now;
        const deltas = this.parseOkxPositionDeltas(msg.data);
        if (deltas.length > 0) {
          this.callbacks.onPositionDeltas(deltas);
        }
      } else if (channel === 'orders' && Array.isArray(msg.data)) {
        this.lastPongAt = now;
        this.lastWsHeartbeatAt = now;
        for (const ord of msg.data) {
          const st = String(ord?.state || '').toLowerCase();
          if (st === 'filled' || st === 'partially_filled') {
            const sym = this.normalizeOkxSymbol(String(ord?.instId || ''));
            if (sym) {
              const pSideRaw = String(ord?.posSide || '').toLowerCase();
              const pSide =
                pSideRaw === 'long' ? 'LONG' : pSideRaw === 'short' ? 'SHORT' : undefined;
              this.callbacks.onOrderFillHint({
                symbol: sym,
                positionSide: pSide,
                timestamp: Number(ord?.uTime || now) || now,
              });
            }
          }
        }
      }
    });

    ws.on('error', (err: any) => {
      if (this.disposed || this.ws !== ws) return;
      this.errorDetail = `欧易私有 WS 网络异常: ${err?.message || '连接中断'}`;
    });

    ws.on('close', (code: number) => {
      if (this.disposed || this.ws !== ws) return;
      if (!this.errorDetail) {
        this.errorDetail = `欧易私有 WS 连接断开 (code ${code})，已切换 REST 兜底并自动重连`;
      }
      this.cleanupSocketOnly();
      const isAuth = /鉴权失败|6000|5011/.test(this.errorDetail);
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

    const agent = getSharedProxyAgent();
    const wsUrl = `${BINANCE_FSTREAM_WS_BASE}/${encodeURIComponent(listenKey)}`;
    const ws = new WebSocket(wsUrl, {
      ...(agent ? { agent } : {}),
      handshakeTimeout: 10_000,
    });
    this.ws = ws;
    this.lastPongAt = Date.now();

    ws.on('open', () => {
      if (this.disposed || this.ws !== ws) return;
      const now = Date.now();
      this.wsConnected = true;
      this.channelState = 'WS_CONNECTED';
      this.reconnectAttempts = 0;
      this.errorDetail = undefined;
      this.lastPongAt = now;
      this.lastWsHeartbeatAt = now;
      this.emitState();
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
        const positionsRaw = Array.isArray(msg.a?.P) ? msg.a.P : [];
        if (positionsRaw.length > 0) {
          const deltas = this.parseBinanceAccountUpdatePositions(positionsRaw, Number(msg.E || now));
          if (deltas.length > 0) {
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
          }
        }
        return;
      }

      if (eventType === 'ORDER_TRADE_UPDATE') {
        const o = msg.o;
        const execStatus = String(o?.X || '').toUpperCase();
        if (execStatus === 'FILLED' || execStatus === 'PARTIALLY_FILLED') {
          const sym = normalizeBinanceSymbol(String(o?.s || ''));
          if (sym) {
            const psRaw = String(o?.ps || 'BOTH').toUpperCase();
            const pSide =
              psRaw === 'LONG' ? 'LONG' : psRaw === 'SHORT' ? 'SHORT' : undefined;
            this.callbacks.onOrderFillHint({
              symbol: sym,
              positionSide: pSide,
              timestamp: Number(msg.E || o?.T || now) || now,
            });
          }
        }
      }
    });

    ws.on('error', (err: any) => {
      if (this.disposed || this.ws !== ws) return;
      this.errorDetail = `币安 UserStream WS 网络异常: ${err?.message || '连接中断'}`;
    });

    ws.on('close', (code: number) => {
      if (this.disposed || this.ws !== ws) return;
      if (!this.errorDetail) {
        this.errorDetail = `币安 UserStream WS 断开 (code ${code})，已切换 REST 兜底并自动重连`;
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
          if (!renewRes.ok && renewRes.data?.code === -1125) {
            this.errorDetail = '币安 listenKey 续期失效 (-1125)，正在自动重建连接...';
            this.currentListenKey = null;
            this.cleanupSocketOnly();
            this.scheduleReconnect(false, true);
          }
        } catch {}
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

      if (Math.abs(rawPos) === 0) {
        if (rawSide === 'long' || rawSide === 'short') {
          const pSide: 'LONG' | 'SHORT' = rawSide === 'long' ? 'LONG' : 'SHORT';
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
          // 单向净持仓模式平仓归零：标记双向平仓检查
          deltas.push({
            key: `${cleanSymbol}_LONG`,
            symbol: cleanSymbol,
            positionSide: 'LONG',
            positionAmt: 0,
            entryPrice,
            markPrice,
            unRealizedProfit: 0,
            updateTime,
            source: '欧易私有WS推送',
            isOneWayZero: true,
          });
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

      deltas.push({
        key: `${cleanSymbol}_${positionSide}`,
        symbol: cleanSymbol,
        positionSide,
        positionAmt: qty,
        entryPrice,
        markPrice,
        unRealizedProfit,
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
    return `${cfg.exchange}|${cfg.apiKey}|${cfg.apiSecret}|${cfg.passphrase || ''}`;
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
}

export const scoutPrivateWsManager = new ScoutPrivateWsManager();
