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

  public subscribe(listener: SseListener): () => void {
    this.listeners.add(listener);
    this.ensureConnected();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.disconnect();
      }
    };
  }

  private ensureConnected(): void {
    if (typeof window === 'undefined' || typeof EventSource === 'undefined') return;
    if (this.source || this.listeners.size === 0) return;

    try {
      const es = new EventSource(resolveApiUrl('/api/scout/events'));
      this.source = es;

      es.onmessage = (evt) => {
        if (!evt.data) return;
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
          this.reconnectTimer = window.setTimeout(() => {
            this.reconnectTimer = null;
            this.ensureConnected();
          }, 3000);
        }
      };
    } catch {
      this.source = null;
    }
  }

  private disconnect(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.source) {
      this.source.close();
      this.source = null;
    }
  }
}

export const scoutSseClient = new ScoutSseClient();
