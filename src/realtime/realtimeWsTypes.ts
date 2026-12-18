/**
 * 🛰️ [Unified Dual-Exchange WebSocket Real-Time Event & Diagnostics Types]
 * src/realtime/realtimeWsTypes.ts
 *
 * Shared across browser WS client, event bus, backend private WS manager,
 * scout signal monitor, and Zone 1/3/4 diagnostic UI.
 */

export type WsExchange = 'BINANCE' | 'OKX';

export type WsAccountRole = 'MAIN_ACCOUNT' | 'SCOUT';

export type WsChannelConnectionStatus =
  | 'CONNECTED'
  | 'CONNECTING'
  | 'RECONNECTING'
  | 'REST_FALLBACK'
  | 'AUTH_ERROR'
  | 'DISCONNECTED';

export type UnifiedRealtimeEventType =
  | 'OPEN'
  | 'ADD'
  | 'REDUCE'
  | 'CLOSE'
  | 'ORDER_UPDATE'
  | 'FILL'
  | 'POSITION_SNAPSHOT'
  | 'BALANCE_UPDATE'
  | 'STATUS_CHANGE'
  | 'RECONNECT_RECONCILE';

export interface UnifiedRealtimeEvent {
  eventId: string;
  accountRole: WsAccountRole;
  exchange: WsExchange;
  channel: string;
  eventType: UnifiedRealtimeEventType;
  scoutId?: string;
  parentScoutId?: string;
  scoutLabel?: string;
  traderId?: string;
  traderNickname?: string;
  symbol: string;
  positionSide?: 'LONG' | 'SHORT';
  positionAmt?: number;
  deltaQty?: number;
  price?: number;
  entryPrice?: number;
  markPrice?: number;
  leverage?: number;
  marginMode?: 'CROSS' | 'ISOLATED';
  marginUsdt?: number;
  notionalUsdt?: number;
  liquidationPrice?: number;
  openTime?: number;
  realizedPnl?: number;
  availableUsdt?: number;
  orderId?: string;
  orderStatus?: string;
  source: 'BROWSER_OKX_PRIVATE_WS' | 'BACKEND_OKX_PRIVATE_WS' | 'SERVER_BINANCE_USER_STREAM' | 'BACKEND_SCOUT_WS';
  timestamp: number;
  isHistorical?: boolean;
  dedupKey?: string;
  detail?: string;
}

export interface WsChannelDiagnostic {
  channelKey: string;
  accountRole: WsAccountRole;
  exchange: WsExchange;
  label: string;
  scoutId?: string;
  parentScoutId?: string;
  traderNickname?: string;
  connectionMode: 'WS_PRIVATE' | 'USER_STREAM' | 'PUBLIC_DIRECT';
  status: WsChannelConnectionStatus;
  statusText: string;
  subscribedChannels: string[];
  endpoint?: string;
  simulated?: boolean;
  lastHeartbeatAt?: number;
  lastEventAt?: number;
  lastReconcileAt?: number;
  reconnectAttempts: number;
  availableUsdt?: number | null;
  totalWalletUsdt?: number | null;
  fundingUsdt?: number | null;
  usedMarginUsdt?: number | null;
  balanceError?: string;
  errorDetail?: string;
  errorCode?: string | number;
  requestIp?: string | null;
  expectedEgressIp?: string | null;
  transportSource: 'DIRECT_BROWSER_WS' | 'BACKEND_PROXY_WS' | 'HYBRID';
  updatedAt: number;
}

export interface DualExchangeWsDiagnosticsSnapshot {
  updatedAt: number;
  channels: WsChannelDiagnostic[];
  recentEvents: UnifiedRealtimeEvent[];
}
