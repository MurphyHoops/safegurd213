/**
 * 📡 [Shared Scout SSE Client]
 * src/realtime/scoutSseClient.ts
 *
 * 复用单一 EventSource('/api/scout/events') 接收后端瞬时状态变更推送（monitor / live / sim），
 * 消除前端 2.5s~3.5s 轮询盲区，支持引用计数自动清理连接与断线平滑重连。
 */

import { resolveApiUrl } from '../utils/apiFetch';

export type ScoutSseEventKind =
  | 'connected'
  | 'monitor'
  | 'live'
  | 'sim'
  | 'scout_records'
  | 'main_binance'
  | 'main_okx';

export interface ScoutSseMessage {
  kind: ScoutSseEventKind;
  ts: number;
  data?: any;
}

type SseListener = (msg: ScoutSseMessage) => void;

class ScoutSseClient {
  private source: EventSource | null = null;
  private listeners = new Set<SseListener>();
  private reconnectTimer: number | null = null;
  private connectDelayTimer: number | null = null;
  private reconnectAttempts = 0;

  public subscribe(listener: SseListener): () => void {
    this.listeners.add(listener);
    this.scheduleConnect(this.source ? 0 : 1500);
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.disconnect();
      }
    };
  }

  private scheduleConnect(delayMs: number): void {
    if (typeof window === 'undefined' || typeof EventSource === 'undefined') return;
    if (this.source || this.listeners.size === 0) return;
    if (delayMs <= 0) {
      this.ensureConnected();
      return;
    }
    if (this.connectDelayTimer !== null || this.reconnectTimer !== null) return;
    this.connectDelayTimer = window.setTimeout(() => {
      this.connectDelayTimer = null;
      this.ensureConnected();
    }, delayMs);
  }

  private ensureConnected(): void {
    if (typeof window === 'undefined' || typeof EventSource === 'undefined') return;
    if (this.source || this.listeners.size === 0) return;

    try {
      const es = new EventSource(resolveApiUrl('/api/scout/events'));
      this.source = es;

      es.onopen = () => {
        this.reconnectAttempts = 0;
      };

      es.onmessage = (evt) => {
        if (!evt.data) return;
        this.reconnectAttempts = 0;
        try {
          const parsed = JSON.parse(evt.data) as ScoutSseMessage;
          if (!parsed || !parsed.kind) return;
          for (const listener of this.listeners) {
            try {
              listener(parsed);
            } catch {}
          }
        } catch {}
      };

      es.onerror = () => {
        if (this.source === es) {
          es.close();
          this.source = null;
        }
        if (this.listeners.size > 0 && this.reconnectTimer === null) {
          this.reconnectAttempts += 1;
          const expWait = Math.min(30000, 3000 * Math.pow(2, Math.max(0, this.reconnectAttempts - 1)));
          const jitter = Math.floor(Math.random() * 1000);
          this.reconnectTimer = window.setTimeout(() => {
            this.reconnectTimer = null;
            this.ensureConnected();
          }, expWait + jitter);
        }
      };
    } catch {
      this.source = null;
    }
  }

  private disconnect(): void {
    if (this.connectDelayTimer !== null) {
      window.clearTimeout(this.connectDelayTimer);
      this.connectDelayTimer = null;
    }
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.source) {
      this.source.close();
      this.source = null;
    }
    this.reconnectAttempts = 0;
  }
}

export const scoutSseClient = new ScoutSseClient();
