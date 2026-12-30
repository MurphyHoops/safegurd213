import { normalizeSymbol } from './symbolUtils';
import { priceRegistry } from './priceRegistry';

type OkxPriceCallback = (prices: Record<string, number>) => void;

const OKX_PUBLIC_WS_URL = 'wss://ws.okx.com:8443/ws/v5/public';
const PING_INTERVAL_MS = 20000;
const SILENCE_TIMEOUT_MS = 35000;

function toOkxSwapInstId(symbol: string): string {
    const clean = normalizeSymbol(symbol);
    if (!clean) return '';
    return `${clean}-USDT-SWAP`;
}

function fromOkxInstId(instId: string): string {
    if (!instId || typeof instId !== 'string') return '';
    const base = instId.toUpperCase().replace(/-USDT-SWAP$/, '').replace(/-SWAP$/, '');
    return normalizeSymbol(base);
}

/**
 * Lightweight OKX public market ticker WebSocket client.
 * - Subscribes strictly to active OKX position symbols (`tickers` channel).
 * - Writes all prices into the isolated `OKX:` namespace in `priceRegistry`.
 * - Never touches OKX private account/order WebSocket or Binance price keys.
 */
class OkxPublicWebSocket {
    private ws: WebSocket | null = null;
    private subscribedInstIds = new Set<string>();
    private desiredInstIds = new Set<string>();
    private callbacks = new Set<OkxPriceCallback>();
    private isIntentionalClose = false;
    private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    private pingTimer: ReturnType<typeof setInterval> | null = null;
    private watchdogTimer: ReturnType<typeof setInterval> | null = null;
    private reconnectAttempt = 0;
    private lastMessageTime = 0;
    private pendingPrices: Record<string, number> = {};
    private flushHandle: any = null;
    private flushUsesRaf = false;
    private onlineListener: (() => void) | null = null;
    private visibilityListener: (() => void) | null = null;

    constructor() {
        this.setupListeners();
    }

    private setupListeners() {
        if (typeof window === 'undefined') return;
        if (!this.onlineListener) {
            this.onlineListener = () => {
                if (this.desiredInstIds.size > 0) {
                    this.forceReconnect();
                }
            };
            window.addEventListener('online', this.onlineListener);
        }
        if (!this.visibilityListener && typeof document !== 'undefined') {
            this.visibilityListener = () => {
                if (
                    document.visibilityState === 'visible' &&
                    this.desiredInstIds.size > 0 &&
                    Date.now() - this.lastMessageTime > 12000
                ) {
                    this.forceReconnect();
                }
            };
            document.addEventListener('visibilitychange', this.visibilityListener);
        }
    }

    private startTimers() {
        if (!this.pingTimer) {
            this.pingTimer = setInterval(() => {
                if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                    try {
                        this.ws.send('ping');
                    } catch (_) {}
                }
            }, PING_INTERVAL_MS);
        }
        if (!this.watchdogTimer) {
            this.watchdogTimer = setInterval(() => {
                if (this.desiredInstIds.size === 0 || this.isIntentionalClose) return;
                if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                    const silent = Date.now() - this.lastMessageTime;
                    if (this.lastMessageTime > 0 && silent > SILENCE_TIMEOUT_MS) {
                        this.forceReconnect();
                    }
                }
            }, 5000);
        }
    }

    private stopTimers() {
        if (this.pingTimer) {
            clearInterval(this.pingTimer);
            this.pingTimer = null;
        }
        if (this.watchdogTimer) {
            clearInterval(this.watchdogTimer);
            this.watchdogTimer = null;
        }
    }

    private sendArgs(op: 'subscribe' | 'unsubscribe', instIds: string[]) {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN || instIds.length === 0) return;
        const args = instIds.map((instId) => ({ channel: 'tickers', instId }));
        try {
            this.ws.send(JSON.stringify({ op, args }));
        } catch (_) {}
    }

    private connect() {
        if (typeof window === 'undefined' || this.desiredInstIds.size === 0) return;
        if (this.ws && (this.ws.readyState === WebSocket.CONNECTING || this.ws.readyState === WebSocket.OPEN)) {
            return;
        }

        this.isIntentionalClose = false;
        this.cleanupSocket();

        try {
            const ws = new WebSocket(OKX_PUBLIC_WS_URL);
            this.ws = ws;

            ws.onopen = () => {
                if (this.ws !== ws) return;
                this.reconnectAttempt = 0;
                this.lastMessageTime = Date.now();
                this.subscribedInstIds.clear();
                const all = Array.from(this.desiredInstIds);
                this.sendArgs('subscribe', all);
                all.forEach((id) => this.subscribedInstIds.add(id));
                this.startTimers();
            };

            ws.onmessage = (event) => {
                if (this.ws !== ws) return;
                this.lastMessageTime = Date.now();
                if (event.data === 'pong') return;

                try {
                    const msg = JSON.parse(event.data);
                    if (!msg || !Array.isArray(msg.data) || msg.arg?.channel !== 'tickers') return;

                    const batch: Record<string, number> = {};
                    for (let i = 0; i < msg.data.length; i++) {
                        const item = msg.data[i];
                        if (!item || !item.instId) continue;
                        const sym = fromOkxInstId(item.instId);
                        if (!sym) continue;

                        let price = parseFloat(item.last || '0');
                        if (!Number.isFinite(price) || price <= 0) {
                            const bid = parseFloat(item.bidPx || '0');
                            const ask = parseFloat(item.askPx || '0');
                            if (bid > 0 && ask > 0) {
                                price = (bid + ask) / 2;
                            }
                        }
                        if (Number.isFinite(price) && price > 0) {
                            batch[sym] = price;
                        }
                    }

                    if (Object.keys(batch).length > 0) {
                        this.enqueue(batch);
                    }
                } catch (_) {}
            };

            ws.onclose = () => {
                if (this.ws !== ws) return;
                this.subscribedInstIds.clear();
                if (!this.isIntentionalClose && this.desiredInstIds.size > 0) {
                    this.scheduleReconnect();
                }
            };

            ws.onerror = () => {
                if (this.ws !== ws) return;
                try { ws.close(); } catch (_) {}
            };
        } catch (_) {
            if (this.desiredInstIds.size > 0) {
                this.scheduleReconnect();
            }
        }
    }

    private scheduleReconnect() {
        if (this.reconnectTimer || this.desiredInstIds.size === 0) return;
        const delay = Math.min(15000, 1000 * Math.pow(1.6, Math.min(this.reconnectAttempt, 6)));
        this.reconnectAttempt++;
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.connect();
        }, delay);
    }

    private enqueue(batch: Record<string, number>) {
        Object.assign(this.pendingPrices, batch);
        if (this.flushHandle !== null) return;

        if (typeof document !== 'undefined' && document.hidden) {
            this.flushUsesRaf = false;
            this.flushHandle = setTimeout(() => this.flush(), 100);
        } else if (typeof requestAnimationFrame !== 'undefined') {
            this.flushUsesRaf = true;
            this.flushHandle = requestAnimationFrame(() => this.flush());
        } else {
            this.flushUsesRaf = false;
            this.flushHandle = setTimeout(() => this.flush(), 16);
        }
    }

    private flush() {
        this.flushHandle = null;
        this.flushUsesRaf = false;
        const batch = this.pendingPrices;
        this.pendingPrices = {};
        if (Object.keys(batch).length === 0) return;

        // Strictly isolated into OKX: namespace in priceRegistry
        priceRegistry.updatePrices(batch, 'OKX');

        this.callbacks.forEach((cb) => {
            try { cb(batch); } catch (_) {}
        });
    }

    private cleanupSocket() {
        if (this.ws) {
            try {
                this.ws.onopen = null;
                this.ws.onmessage = null;
                this.ws.onerror = null;
                this.ws.onclose = null;
                this.ws.close();
            } catch (_) {}
            this.ws = null;
        }
        this.subscribedInstIds.clear();
    }

    public syncSymbols(symbols: string[]) {
        const nextSet = new Set<string>();
        for (const s of symbols || []) {
            const instId = toOkxSwapInstId(s);
            if (instId) nextSet.add(instId);
        }

        if (nextSet.size === 0) {
            this.desiredInstIds.clear();
            this.disconnect(false);
            return;
        }

        const toSubscribe: string[] = [];
        const toUnsubscribe: string[] = [];

        nextSet.forEach((id) => {
            if (!this.subscribedInstIds.has(id)) {
                toSubscribe.push(id);
            }
        });
        this.subscribedInstIds.forEach((id) => {
            if (!nextSet.has(id)) {
                toUnsubscribe.push(id);
            }
        });

        this.desiredInstIds = nextSet;
        this.setupListeners();

        if (!this.ws || this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING) {
            this.connect();
            return;
        }

        if (this.ws.readyState === WebSocket.OPEN) {
            if (toUnsubscribe.length > 0) {
                this.sendArgs('unsubscribe', toUnsubscribe);
                toUnsubscribe.forEach((id) => this.subscribedInstIds.delete(id));
            }
            if (toSubscribe.length > 0) {
                this.sendArgs('subscribe', toSubscribe);
                toSubscribe.forEach((id) => this.subscribedInstIds.add(id));
            }
        }
    }

    public subscribe(callback: OkxPriceCallback) {
        this.callbacks.add(callback);
        return () => {
            this.callbacks.delete(callback);
        };
    }

    public forceReconnect() {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        this.cleanupSocket();
        if (this.desiredInstIds.size > 0) {
            this.connect();
        }
    }

    public disconnect(clearListeners = true) {
        this.isIntentionalClose = true;
        this.stopTimers();
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        if (this.flushHandle !== null) {
            if (this.flushUsesRaf && typeof cancelAnimationFrame !== 'undefined') {
                cancelAnimationFrame(this.flushHandle);
            } else {
                clearTimeout(this.flushHandle);
            }
            this.flushHandle = null;
            this.flushUsesRaf = false;
        }
        this.pendingPrices = {};
        this.cleanupSocket();

        if (clearListeners) {
            if (typeof window !== 'undefined' && this.onlineListener) {
                window.removeEventListener('online', this.onlineListener);
                this.onlineListener = null;
            }
            if (typeof document !== 'undefined' && this.visibilityListener) {
                document.removeEventListener('visibilitychange', this.visibilityListener);
                this.visibilityListener = null;
            }
        }
    }
}

export const okxPublicWs = new OkxPublicWebSocket();
