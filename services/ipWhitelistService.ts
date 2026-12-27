/**
 * Rolling 35-IP Historical Whitelist Service (LRU)
 *
 * Maintains a persistent LRU pool of up to 35 confirmed outbound IPs.
 * - Hit Refresh: If a detected IP is already in the pool, moves it to most-recent
 *   (index 0) without triggering IP change alerts.
 * - New IP Insertion: If a detected IP is unseen, prepends it to index 0, evicts
 *   the oldest IP when exceeding 35 entries, and flags it as new.
 * - 60s Alert Debounce: Enforces a 60-second cooldown per IP (and across rapid flaps)
 *   so modals and voice notifications never spam.
 */

export const IP_WHITELIST_STORAGE_KEY = 'SAVIOR_CONFIRMED_IPS_LRU';
export const LEGACY_CONFIRMED_IP_KEY = 'SAVIOR_LAST_CONFIRMED_IP';
export const SKIPPED_IP_SESSION_KEY = 'SAVIOR_SKIPPED_IP';
export const MAX_IP_WHITELIST_SIZE = 35;
export const IP_ALERT_DEBOUNCE_MS = 60_000;
export const IP_WHITELIST_UPDATED_EVENT = 'savior_ip_whitelist_updated';
import {
  clearApiRateLimit,
  isApiRateLimited,
  markApiRateLimited,
} from '../src/utils/apiFetch';

const PLACEHOLDER_IPS = new Set([
  '',
  '未知',
  '未检测到',
  '未记录/初始IP',
  '未确认',
  '获取失败',
  '获取异常',
  '异常',
  '正在探测中...',
]);

const lastAlertByIp = new Map<string, number>();
let lastGlobalAlertAt = 0;

export function normalizeIp(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim();
}

export function isValidIpAddress(raw: unknown): boolean {
  const ip = normalizeIp(raw);
  if (!ip || PLACEHOLDER_IPS.has(ip)) return false;
  // IPv4 or IPv6 sanity check
  const ipv4Regex = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
  const ipv6Regex = /^[0-9a-fA-F:]{3,}$/;
  return ipv4Regex.test(ip) || (ip.includes(':') && ipv6Regex.test(ip));
}

function dispatchWhitelistUpdated(pool: string[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.dispatchEvent(
      new CustomEvent(IP_WHITELIST_UPDATED_EVENT, {
        detail: { pool: [...pool], count: pool.length, max: MAX_IP_WHITELIST_SIZE },
      })
    );
  } catch (_) {}
}

function persistPool(pool: string[]): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(IP_WHITELIST_STORAGE_KEY, JSON.stringify(pool));
    if (pool.length > 0) {
      localStorage.setItem(LEGACY_CONFIRMED_IP_KEY, pool[0]);
    } else {
      localStorage.removeItem(LEGACY_CONFIRMED_IP_KEY);
    }
  } catch (_) {}
}

export function getIpWhitelist(): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = localStorage.getItem(IP_WHITELIST_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const deduped: string[] = [];
        const seen = new Set<string>();
        for (const item of parsed) {
          const clean = normalizeIp(item);
          if (isValidIpAddress(clean) && !seen.has(clean)) {
            seen.add(clean);
            deduped.push(clean);
            if (deduped.length >= MAX_IP_WHITELIST_SIZE) break;
          }
        }
        return deduped;
      }
    }
    // Seamless migration from legacy single-IP storage
    const legacy = normalizeIp(localStorage.getItem(LEGACY_CONFIRMED_IP_KEY));
    if (isValidIpAddress(legacy)) {
      const migrated = [legacy];
      persistPool(migrated);
      return migrated;
    }
  } catch (_) {}
  return [];
}

export function getIpWhitelistCount(): number {
  return getIpWhitelist().length;
}

export function isIpInWhitelist(rawIp: string): boolean {
  const ip = normalizeIp(rawIp);
  if (!isValidIpAddress(ip)) return false;
  return getIpWhitelist().includes(ip);
}

export interface RecordIpResult {
  valid: boolean;
  ip: string;
  isInitialSeed: boolean;
  hit: boolean;
  isNew: boolean;
  previousLatestIp: string;
  evictedIp: string | null;
  pool: string[];
  count: number;
}

/**
 * Records or LRU-refreshes an outbound IP in the rolling 35-IP whitelist.
 */
export function recordOrRefreshIp(rawIp: string): RecordIpResult {
  const ip = normalizeIp(rawIp);
  const currentPool = getIpWhitelist();

  if (!isValidIpAddress(ip)) {
    return {
      valid: false,
      ip,
      isInitialSeed: false,
      hit: false,
      isNew: false,
      previousLatestIp: currentPool[0] || '',
      evictedIp: null,
      pool: currentPool,
      count: currentPool.length,
    };
  }

  // Initial seed when pool is empty -> silent initialization, no alert
  if (currentPool.length === 0) {
    const nextPool = [ip];
    persistPool(nextPool);
    dispatchWhitelistUpdated(nextPool);
    return {
      valid: true,
      ip,
      isInitialSeed: true,
      hit: true,
      isNew: false,
      previousLatestIp: '',
      evictedIp: null,
      pool: nextPool,
      count: 1,
    };
  }

  const existingIndex = currentPool.indexOf(ip);
  if (existingIndex >= 0) {
    // LRU hit: move to MRU position (index 0), never alert
    let nextPool = currentPool;
    if (existingIndex > 0) {
      nextPool = [ip, ...currentPool.filter((_, idx) => idx !== existingIndex)];
      persistPool(nextPool);
      dispatchWhitelistUpdated(nextPool);
    } else if (localStorage.getItem(LEGACY_CONFIRMED_IP_KEY) !== ip) {
      persistPool(nextPool);
    }
    return {
      valid: true,
      ip,
      isInitialSeed: false,
      hit: true,
      isNew: false,
      previousLatestIp: currentPool[0] || '',
      evictedIp: null,
      pool: nextPool,
      count: nextPool.length,
    };
  }

  // Brand new IP: prepend and evict oldest if exceeding 35
  const previousLatestIp = currentPool[0] || '';
  const combined = [ip, ...currentPool];
  let evictedIp: string | null = null;
  if (combined.length > MAX_IP_WHITELIST_SIZE) {
    evictedIp = combined[MAX_IP_WHITELIST_SIZE];
  }
  const nextPool = combined.slice(0, MAX_IP_WHITELIST_SIZE);
  persistPool(nextPool);
  dispatchWhitelistUpdated(nextPool);

  return {
    valid: true,
    ip,
    isInitialSeed: false,
    hit: false,
    isNew: true,
    previousLatestIp,
    evictedIp,
    pool: nextPool,
    count: nextPool.length,
  };
}

/**
 * 60-second debounce check to avoid repeated IP-change modal or voice popups.
 */
export function canTriggerIpAlert(rawIp: string, cooldownMs: number = IP_ALERT_DEBOUNCE_MS): boolean {
  const ip = normalizeIp(rawIp);
  if (!isValidIpAddress(ip)) return false;
  const now = Date.now();
  const lastIpAlert = lastAlertByIp.get(ip) || 0;
  if (now - lastIpAlert < cooldownMs) return false;
  if (now - lastGlobalAlertAt < cooldownMs) return false;
  return true;
}

export function markIpAlertTriggered(rawIp: string): void {
  const ip = normalizeIp(rawIp);
  if (!ip) return;
  const now = Date.now();
  lastAlertByIp.set(ip, now);
  lastGlobalAlertAt = now;
  // Keep debounce map bounded
  if (lastAlertByIp.size > 100) {
    const oldestKey = lastAlertByIp.keys().next().value;
    if (oldestKey) lastAlertByIp.delete(oldestKey);
  }
}

export function clearIpWhitelist(): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.removeItem(IP_WHITELIST_STORAGE_KEY);
    localStorage.removeItem(LEGACY_CONFIRMED_IP_KEY);
    sessionStorage.removeItem(SKIPPED_IP_SESSION_KEY);
  } catch (_) {}
  lastAlertByIp.clear();
  lastGlobalAlertAt = 0;
  dispatchWhitelistUpdated([]);
  if (typeof fetch !== 'undefined') {
    fetch('/api/ip-whitelist', { method: 'DELETE' }).catch(() => {});
  }
}

export async function syncIpWhitelistToServer(
  pool: string[],
  realTradingBinanceActive?: boolean
): Promise<void> {
  if (typeof fetch === 'undefined' || isApiRateLimited('ip-whitelist-sync')) return;
  try {
    const res = await fetch('/api/ip-whitelist/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pool: pool.slice(0, MAX_IP_WHITELIST_SIZE),
        realTradingBinanceActive,
      }),
    });
    if (res.status === 429) {
      markApiRateLimited('ip-whitelist-sync', res, 20000, 90000);
    } else if (res.ok) {
      clearApiRateLimit('ip-whitelist-sync');
    }
  } catch (_) {}
}

export async function hydrateIpWhitelistFromServer(): Promise<string[]> {
  const local = getIpWhitelist();
  if (typeof fetch === 'undefined' || isApiRateLimited('ip-whitelist')) return local;
  try {
    const res = await fetch('/api/ip-whitelist');
    if (res.status === 429) {
      markApiRateLimited('ip-whitelist', res, 20000, 90000);
      return local;
    }
    if (!res.ok) return local;
    clearApiRateLimit('ip-whitelist');
    const data = await res.json();
    if (data && data.success && Array.isArray(data.pool)) {
      const merged: string[] = [];
      const seen = new Set<string>();
      for (const ip of [...local, ...data.pool]) {
        const clean = normalizeIp(ip);
        if (isValidIpAddress(clean) && !seen.has(clean)) {
          seen.add(clean);
          merged.push(clean);
          if (merged.length >= MAX_IP_WHITELIST_SIZE) break;
        }
      }
      if (merged.length > 0) {
        persistPool(merged);
        dispatchWhitelistUpdated(merged);
      }
      return merged;
    }
  } catch (_) {}
  return local;
}
