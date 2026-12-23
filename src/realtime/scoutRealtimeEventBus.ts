/**
 * ⚡ [Scout Unified Dual-Exchange Real-Time Event Bus]
 * src/realtime/scoutRealtimeEventBus.ts
 *
 * Central in-memory event bus & diagnostics store bridging:
 * - Main Account Binance User Data Stream (server-relayed WS)
 * - Main Account OKX Private WebSocket (browser V5 Private WS + REST fallback)
 * - Scout Accounts on Binance & OKX (browser OKX Private WS + backend scoutPrivateWsManager)
 *
 * Guarantees:
 * - Immediate unthrottled delivery to execution/engine subscribers
 * - LRU deduplication by dedupKey/eventId to prevent double triggers across hybrid paths
 * - Throttled diagnostic snapshot notifications (~150ms coalescing) so UI stays crisp without re-render storms
 */

import type {
  DualExchangeWsDiagnosticsSnapshot,
  UnifiedRealtimeEvent,
  WsChannelDiagnostic,
} from './realtimeWsTypes';

type RealtimeEventListener = (event: UnifiedRealtimeEvent) => void;
type DiagnosticsListener = (snapshot: DualExchangeWsDiagnosticsSnapshot) => void;

const MAX_RECENT_EVENTS = 60;
const MAX_DEDUP_KEYS = 600;
const DEDUP_WINDOW_MS = 4000;
const DIAGNOSTICS_EMIT_COALESCE_MS = 120;

class ScoutRealtimeEventBus {
  private eventListeners = new Set<RealtimeEventListener>();
  private diagnosticsListeners = new Set<DiagnosticsListener>();
  private channels = new Map<string, WsChannelDiagnostic>();
  private recentEvents: UnifiedRealtimeEvent[] = [];
  private seenDedupMap = new Map<string, number>();
  private notifyTimer: number | null = null;
  private cachedSnapshot: DualExchangeWsDiagnosticsSnapshot = {
    updatedAt: Date.now(),
    channels: [],
    recentEvents: [],
  };

  public subscribeEvents(listener: RealtimeEventListener): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  public subscribeDiagnostics(listener: DiagnosticsListener): () => void {
    this.diagnosticsListeners.add(listener);
    try {
      listener(this.getSnapshot());
    } catch {}
    return () => {
      this.diagnosticsListeners.delete(listener);
    };
  }

  public getSnapshot(): DualExchangeWsDiagnosticsSnapshot {
    return this.cachedSnapshot;
  }

  public getChannel(channelKey: string): WsChannelDiagnostic | undefined {
    return this.channels.get(channelKey);
  }

  public upsertChannel(diag: WsChannelDiagnostic): void {
    const prev = this.channels.get(diag.channelKey);
    const merged: WsChannelDiagnostic = {
      ...prev,
      ...diag,
      lastEventAt: diag.lastEventAt ?? prev?.lastEventAt,
      lastHeartbeatAt: diag.lastHeartbeatAt ?? prev?.lastHeartbeatAt,
      lastReconcileAt: diag.lastReconcileAt ?? prev?.lastReconcileAt,
      availableUsdt:
        diag.availableUsdt !== undefined ? diag.availableUsdt : prev?.availableUsdt,
      totalWalletUsdt:
        diag.totalWalletUsdt !== undefined ? diag.totalWalletUsdt : prev?.totalWalletUsdt,
      fundingUsdt:
        diag.fundingUsdt !== undefined ? diag.fundingUsdt : prev?.fundingUsdt,
      usedMarginUsdt:
        diag.usedMarginUsdt !== undefined ? diag.usedMarginUsdt : prev?.usedMarginUsdt,
      balanceError:
        diag.balanceError !== undefined ? diag.balanceError : prev?.balanceError,
      updatedAt: Date.now(),
    };
    this.channels.set(diag.channelKey, merged);
    this.scheduleDiagnosticsNotify();
  }

  public removeChannel(channelKey: string): void {
    if (this.channels.delete(channelKey)) {
      this.scheduleDiagnosticsNotify();
    }
  }

  public pruneScoutChannels(keepChannelKeys: Set<string>): void {
    let changed = false;
    for (const [key, ch] of this.channels.entries()) {
      if (ch.accountRole === 'SCOUT' && !keepChannelKeys.has(key)) {
        this.channels.delete(key);
        changed = true;
      }
    }
    if (changed) {
      this.scheduleDiagnosticsNotify();
    }
  }

  public publish(event: UnifiedRealtimeEvent): boolean {
    const now = Date.now();
    const dedupKey = event.dedupKey || event.eventId;
    if (dedupKey) {
      const prevTs = this.seenDedupMap.get(dedupKey);
      if (prevTs && now - prevTs < DEDUP_WINDOW_MS) {
        return false;
      }
      this.seenDedupMap.set(dedupKey, now);
      if (this.seenDedupMap.size > MAX_DEDUP_KEYS) {
        const excess = this.seenDedupMap.size - MAX_DEDUP_KEYS;
        let removed = 0;
        for (const k of this.seenDedupMap.keys()) {
          this.seenDedupMap.delete(k);
          removed += 1;
          if (removed >= excess) break;
        }
      }
    }

    // Also update lastEventAt on matching channel if present
    const targetChannelKey =
      event.accountRole === 'MAIN_ACCOUNT'
        ? `MAIN::${event.exchange}`
        : event.scoutId
          ? `SCOUT::${event.scoutId}::${event.exchange}`
          : '';
    let prevChannelAvail: number | undefined;
    if (targetChannelKey) {
      const existing = this.channels.get(targetChannelKey);
      prevChannelAvail = existing?.availableUsdt;
      if (existing) {
        this.channels.set(targetChannelKey, {
          ...existing,
          lastEventAt: event.timestamp || now,
          ...(typeof event.availableUsdt === 'number' && Number.isFinite(event.availableUsdt)
            ? { availableUsdt: event.availableUsdt }
            : {}),
          updatedAt: now,
        });
      }
    }

    const hasMeaningfulScoutBalDelta =
      typeof prevChannelAvail === 'number' &&
      typeof event.availableUsdt === 'number' &&
      Number.isFinite(event.availableUsdt) &&
      Math.abs(event.availableUsdt - prevChannelAvail) >= 0.01;

    // Keep recent non-trivial events in the ring buffer for diagnostics UI
    if (
      event.eventType !== 'BALANCE_UPDATE' ||
      event.accountRole === 'MAIN_ACCOUNT' ||
      hasMeaningfulScoutBalDelta
    ) {
      this.recentEvents = [event, ...this.recentEvents].slice(0, MAX_RECENT_EVENTS);
    }

    // Immediate unthrottled dispatch to execution/sync consumers
    for (const listener of this.eventListeners) {
      try {
        listener(event);
      } catch (err) {
        console.warn('[ScoutRealtimeEventBus] listener error:', err);
      }
    }

    this.scheduleDiagnosticsNotify();
    return true;
  }

  private rebuildSnapshot(): DualExchangeWsDiagnosticsSnapshot {
    const sortedChannels = Array.from(this.channels.values()).sort((a, b) => {
      if (a.accountRole !== b.accountRole) {
        return a.accountRole === 'MAIN_ACCOUNT' ? -1 : 1;
      }
      if (a.accountRole === 'MAIN_ACCOUNT' && a.exchange !== b.exchange) {
        return a.exchange === 'BINANCE' ? -1 : 1;
      }
      return a.label.localeCompare(b.label, 'zh-CN');
    });
    this.cachedSnapshot = {
      updatedAt: Date.now(),
      channels: sortedChannels,
      recentEvents: this.recentEvents,
    };
    return this.cachedSnapshot;
  }

  private scheduleDiagnosticsNotify(): void {
    if (typeof window === 'undefined') {
      const snap = this.rebuildSnapshot();
      for (const listener of this.diagnosticsListeners) {
        try {
          listener(snap);
        } catch {}
      }
      return;
    }

    if (this.notifyTimer !== null) return;
    this.notifyTimer = window.setTimeout(() => {
      this.notifyTimer = null;
      const snap = this.rebuildSnapshot();
      for (const listener of this.diagnosticsListeners) {
        try {
          listener(snap);
        } catch {}
      }
    }, DIAGNOSTICS_EMIT_COALESCE_MS);
  }
}

export const scoutRealtimeEventBus = new ScoutRealtimeEventBus();
