export interface ReadOnlyApiPoolAccount {
  id: string;
  label: string;
  exchange: 'OKX' | 'BINANCE';
  apiKey: string;
  apiSecret: string;
  passphrase?: string;
  lastTestedAt?: number;
  lastBalanceUsdt?: number | null;
  lastPositionsCount?: number;
  lastStatus?: 'OK' | 'ERROR' | 'UNTESTED';
  lastMessage?: string;
}

export interface LeadTraderModeConfig {
  enabled: boolean;
  exchange: 'OKX' | 'BINANCE';
  leadTraderId: string;
}

const READONLY_POOL_STORAGE_KEY = 'SAVIOR_SCOUT_READONLY_POOL_V1';
const LEAD_TRADER_MODE_STORAGE_KEY = 'SAVIOR_SCOUT_LEAD_TRADER_MODE_V1';
export const READONLY_POOL_UPDATED_EVENT = 'SAVIOR_SCOUT_READONLY_POOL_UPDATED';
export const LEAD_TRADER_MODE_UPDATED_EVENT = 'SAVIOR_SCOUT_LEAD_TRADER_MODE_UPDATED';

export function loadReadOnlyApiPool(): ReadOnlyApiPoolAccount[] {
  try {
    const raw = localStorage.getItem(READONLY_POOL_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x) => x && typeof x === 'object' && typeof x.id === 'string')
      .map((x) => ({
        id: String(x.id),
        label: String(x.label || '只读小号'),
        exchange: x.exchange === 'BINANCE' ? 'BINANCE' : 'OKX',
        apiKey: String(x.apiKey || ''),
        apiSecret: String(x.apiSecret || ''),
        passphrase: x.passphrase ? String(x.passphrase) : '',
        lastTestedAt: typeof x.lastTestedAt === 'number' ? x.lastTestedAt : undefined,
        lastBalanceUsdt:
          typeof x.lastBalanceUsdt === 'number' && Number.isFinite(x.lastBalanceUsdt)
            ? x.lastBalanceUsdt
            : null,
        lastPositionsCount:
          typeof x.lastPositionsCount === 'number' ? x.lastPositionsCount : undefined,
        lastStatus:
          x.lastStatus === 'OK' || x.lastStatus === 'ERROR' ? x.lastStatus : 'UNTESTED',
        lastMessage: typeof x.lastMessage === 'string' ? x.lastMessage : undefined,
      }));
  } catch {
    return [];
  }
}

export function saveReadOnlyApiPool(
  pool: ReadOnlyApiPoolAccount[],
  sourceId?: string
): void {
  try {
    localStorage.setItem(READONLY_POOL_STORAGE_KEY, JSON.stringify(pool));
    window.dispatchEvent(
      new CustomEvent(READONLY_POOL_UPDATED_EVENT, { detail: { pool, sourceId } })
    );
  } catch {}
}

export function loadLeadTraderModeConfig(): LeadTraderModeConfig {
  try {
    const raw = localStorage.getItem(LEAD_TRADER_MODE_STORAGE_KEY);
    if (!raw) {
      return { enabled: false, exchange: 'BINANCE', leadTraderId: '' };
    }
    const parsed = JSON.parse(raw);
    return {
      enabled: Boolean(parsed?.enabled),
      exchange: parsed?.exchange === 'OKX' ? 'OKX' : 'BINANCE',
      leadTraderId: String(parsed?.leadTraderId || ''),
    };
  } catch {
    return { enabled: false, exchange: 'BINANCE', leadTraderId: '' };
  }
}

export function saveLeadTraderModeConfig(
  cfg: LeadTraderModeConfig,
  sourceId?: string
): void {
  try {
    localStorage.setItem(LEAD_TRADER_MODE_STORAGE_KEY, JSON.stringify(cfg));
    window.dispatchEvent(
      new CustomEvent(LEAD_TRADER_MODE_UPDATED_EVENT, { detail: { cfg, sourceId } })
    );
  } catch {}
}

export type CommercialRelayMode = 'LOCAL_DIRECT' | 'CLOUD_RELAY';

export interface CommercialRelayConfig {
  mode: CommercialRelayMode;
  relayUrl: string;
  accessToken: string;
}

const COMMERCIAL_RELAY_STORAGE_KEY = 'SAVIOR_SCOUT_COMMERCIAL_RELAY_V1';
export const COMMERCIAL_RELAY_UPDATED_EVENT = 'SAVIOR_SCOUT_COMMERCIAL_RELAY_UPDATED';

export function normalizeCommercialRelayUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export function loadCommercialRelayConfig(): CommercialRelayConfig {
  try {
    const raw = localStorage.getItem(COMMERCIAL_RELAY_STORAGE_KEY);
    if (!raw) {
      return { mode: 'LOCAL_DIRECT', relayUrl: '', accessToken: '' };
    }
    const parsed = JSON.parse(raw);
    return {
      mode: parsed?.mode === 'CLOUD_RELAY' ? 'CLOUD_RELAY' : 'LOCAL_DIRECT',
      relayUrl: String(parsed?.relayUrl || ''),
      accessToken: String(parsed?.accessToken || ''),
    };
  } catch {
    return { mode: 'LOCAL_DIRECT', relayUrl: '', accessToken: '' };
  }
}

export function saveCommercialRelayConfig(
  cfg: CommercialRelayConfig,
  sourceId?: string
): void {
  try {
    const normalized: CommercialRelayConfig = {
      mode: cfg.mode === 'CLOUD_RELAY' ? 'CLOUD_RELAY' : 'LOCAL_DIRECT',
      relayUrl: String(cfg.relayUrl || '').trim(),
      accessToken: String(cfg.accessToken || ''),
    };
    localStorage.setItem(COMMERCIAL_RELAY_STORAGE_KEY, JSON.stringify(normalized));
    window.dispatchEvent(
      new CustomEvent(COMMERCIAL_RELAY_UPDATED_EVENT, { detail: { cfg: normalized, sourceId } })
    );
  } catch {}
}

