/**
 * 🛡️ [Resilient API Fetch Helper]
 * src/utils/apiFetch.ts
 *
 * 解决桌面端 (file:// / Electron) 与云端网关/本地服务瞬时重连下的 `Failed to fetch`：
 * 1. 自动识别 file:// 非 HTTP 宿主环境并补齐 http://127.0.0.1:3000 基底地址；
 * 2. 内置 AbortController 超时控制与瞬断/502-504 自动退避重试；
 * 3. 在重试耗尽后自动探测 /api/health，将笼统的 `Failed to fetch` 转换为可诊断中文提示。
 */

export interface ResilientFetchOptions extends RequestInit {
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
  skipHealthProbeOnFail?: boolean;
}

export function resolveApiUrl(path: string): string {
  if (!path) return path;
  if (/^https?:\/\//i.test(path)) return path;
  if (typeof window !== 'undefined' && window.location) {
    const isFileProtocol =
      window.location.protocol === 'file:' || !window.location.origin.startsWith('http');
    if (isFileProtocol) {
      const normalized = path.startsWith('/') ? path : `/${path}`;
      return `http://127.0.0.1:3000${normalized}`;
    }
  }
  return path;
}

export function isTransientNetworkError(err: unknown): boolean {
  if (!err) return false;
  const name = typeof (err as any).name === 'string' ? (err as any).name : '';
  const msg =
    typeof err === 'string'
      ? err
      : typeof (err as any).message === 'string'
        ? (err as any).message
        : '';
  return (
    name === 'TypeError' ||
    name === 'AbortError' ||
    /failed to fetch|networkerror|load failed|network request failed|err_connection|econnreset|econnrefused|fetch failed|aborted|timeout/i.test(
      msg
    )
  );
}

export function formatFetchErrorMessage(
  err: unknown,
  fallback = '后台接口请求异常，请稍后重试'
): string {
  const msg =
    typeof err === 'string'
      ? err.trim()
      : typeof (err as any)?.message === 'string'
        ? String((err as any).message).trim()
        : '';
  const name = typeof (err as any)?.name === 'string' ? (err as any).name : '';

  if (name === 'AbortError' || /timeout|timed out|aborted|超时/i.test(msg)) {
    return msg && /[\u4e00-\u9fa5]/.test(msg)
      ? msg
      : '请求后台服务超时，可能是交易所响应较慢或本地服务繁忙，请稍后重试';
  }
  if (/failed to fetch|networkerror|load failed|network request failed|fetch failed/i.test(msg)) {
    return '无法连接本地交易引擎服务（服务可能正在重启或网络连接瞬断），请稍候点击重试';
  }
  return msg || fallback;
}

export function parseRetryAfterMs(resp: Response, maxMs = 60000): number | null {
  try {
    const raw = resp.headers?.get?.('Retry-After');
    if (!raw) return null;
    const trimmed = raw.trim();
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(maxMs, Math.ceil(seconds * 1000));
    }
    const dateMs = Date.parse(trimmed);
    if (Number.isFinite(dateMs)) {
      const delta = dateMs - Date.now();
      if (delta > 0) return Math.min(maxMs, delta);
    }
  } catch {}
  return null;
}

const HEALTH_PROBE_MIN_INTERVAL_MS = 3000;
const HEALTH_429_BASE_COOLDOWN_MS = 10000;
const HEALTH_429_MAX_COOLDOWN_MS = 60000;

let healthProbeInFlight: Promise<boolean> | null = null;
let lastHealthProbeAt = 0;
let lastHealthProbeResult = true;
let healthCooldownUntil = 0;
let healthConsecutive429 = 0;

async function probeLocalBackendHealth(): Promise<boolean> {
  if (typeof window === 'undefined' || typeof fetch === 'undefined') return false;
  const now = Date.now();
  if (now < healthCooldownUntil) {
    // 429 冷却期内说明网关/服务可达但限流中，不继续发探针刺激 429
    return true;
  }
  if (healthProbeInFlight) {
    return healthProbeInFlight;
  }
  if (now - lastHealthProbeAt < HEALTH_PROBE_MIN_INTERVAL_MS) {
    return lastHealthProbeResult;
  }

  lastHealthProbeAt = now;
  const task = (async () => {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? window.setTimeout(() => controller.abort(), 2500) : null;
    try {
      const resp = await fetch(resolveApiUrl('/api/health'), {
        method: 'GET',
        cache: 'no-store',
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (resp.status === 429) {
        healthConsecutive429 += 1;
        const retryAfter = parseRetryAfterMs(resp, HEALTH_429_MAX_COOLDOWN_MS) ?? 0;
        const expWait = Math.min(
          HEALTH_429_MAX_COOLDOWN_MS,
          HEALTH_429_BASE_COOLDOWN_MS * Math.pow(2, Math.max(0, healthConsecutive429 - 1))
        );
        healthCooldownUntil = Date.now() + Math.max(expWait, retryAfter);
        markGatewayRateLimited(resp, HEALTH_429_BASE_COOLDOWN_MS, HEALTH_429_MAX_COOLDOWN_MS);
        lastHealthProbeResult = true;
        return true;
      }
      if (resp.ok) {
        healthConsecutive429 = 0;
        healthCooldownUntil = 0;
      }
      lastHealthProbeResult = resp.ok;
      return resp.ok;
    } catch {
      lastHealthProbeResult = false;
      return false;
    } finally {
      if (timer !== null) window.clearTimeout(timer);
      healthProbeInFlight = null;
    }
  })();

  healthProbeInFlight = task;
  return task;
}

export interface ServerIpResult {
  success: boolean;
  ip?: string;
  rateLimited?: boolean;
}

const GATEWAY_429_BASE_COOLDOWN_MS = 15000;
const GATEWAY_429_MAX_COOLDOWN_MS = 60000;
let gatewayCooldownUntil = 0;
let gatewayConsecutive429 = 0;

export function getGatewayRateLimitRemainingMs(): number {
  return gatewayCooldownUntil > Date.now() ? gatewayCooldownUntil - Date.now() : 0;
}

export function isGatewayRateLimited(): boolean {
  return getGatewayRateLimitRemainingMs() > 0;
}

export function markGatewayRateLimited(
  resp?: Response | null,
  baseMs = GATEWAY_429_BASE_COOLDOWN_MS,
  maxMs = GATEWAY_429_MAX_COOLDOWN_MS
): number {
  const now = Date.now();
  // 短窗口内并发触发的多个 429 合并计为同一波，避免瞬间把退避拉满到上限
  if (gatewayCooldownUntil > now + 2000 && !resp?.headers?.get?.('Retry-After')) {
    return gatewayCooldownUntil - now;
  }
  gatewayConsecutive429 += 1;
  const retryAfter = resp ? parseRetryAfterMs(resp, maxMs) ?? 0 : 0;
  const expWait = Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, gatewayConsecutive429 - 1)));
  const jitter = Math.floor(Math.random() * 1000);
  const waitMs = Math.max(expWait, retryAfter) + jitter;
  gatewayCooldownUntil = Math.max(gatewayCooldownUntil, now + waitMs);
  return gatewayCooldownUntil - now;
}

export function clearGatewayRateLimit(): void {
  if (gatewayCooldownUntil > Date.now()) {
    return;
  }
  gatewayConsecutive429 = 0;
  gatewayCooldownUntil = 0;
}

const apiCooldownUntilByScope = new Map<string, number>();
const apiConsecutive429ByScope = new Map<string, number>();

export function getApiRateLimitRemainingMs(scope: string): number {
  const scopedUntil = apiCooldownUntilByScope.get(scope) || 0;
  const effectiveUntil = Math.max(scopedUntil, gatewayCooldownUntil);
  return effectiveUntil > Date.now() ? effectiveUntil - Date.now() : 0;
}

export function isApiRateLimited(scope: string): boolean {
  return getApiRateLimitRemainingMs(scope) > 0;
}

export function markApiRateLimited(
  scope: string,
  resp?: Response | null,
  baseMs = 15000,
  maxMs = 90000
): number {
  const prevStreak = apiConsecutive429ByScope.get(scope) || 0;
  const nextStreak = prevStreak + 1;
  apiConsecutive429ByScope.set(scope, nextStreak);
  const retryAfter = resp ? parseRetryAfterMs(resp, maxMs) ?? 0 : 0;
  const expWait = Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, nextStreak - 1)));
  const jitter = Math.floor(Math.random() * 1000);
  const waitMs = Math.max(expWait, retryAfter) + jitter;
  apiCooldownUntilByScope.set(scope, Date.now() + waitMs);
  markGatewayRateLimited(resp, Math.min(baseMs, GATEWAY_429_BASE_COOLDOWN_MS), Math.min(maxMs, GATEWAY_429_MAX_COOLDOWN_MS));
  return Math.max(waitMs, getGatewayRateLimitRemainingMs());
}

export function clearApiRateLimit(scope: string): void {
  apiConsecutive429ByScope.delete(scope);
  apiCooldownUntilByScope.delete(scope);
  clearGatewayRateLimit();
}

const SERVER_IP_CACHE_TTL_MS = 45000;
const SERVER_IP_SCOPE = 'server-ip';
let serverIpInFlight: Promise<ServerIpResult> | null = null;
let cachedServerIp: { ip: string; ts: number } | null = null;

export async function fetchServerIpShared(force = false): Promise<ServerIpResult> {
  const now = Date.now();
  if (!force && cachedServerIp && now - cachedServerIp.ts < SERVER_IP_CACHE_TTL_MS) {
    return { success: true, ip: cachedServerIp.ip };
  }
  if (!force && isApiRateLimited(SERVER_IP_SCOPE)) {
    return cachedServerIp
      ? { success: true, ip: cachedServerIp.ip, rateLimited: true }
      : { success: false, rateLimited: true };
  }
  if (serverIpInFlight) {
    return serverIpInFlight;
  }

  const task = (async (): Promise<ServerIpResult> => {
    try {
      const res = await fetch(resolveApiUrl('/api/server-ip'));
      if (res.status === 429) {
        markApiRateLimited(SERVER_IP_SCOPE, res, 20000, 90000);
        return cachedServerIp
          ? { success: true, ip: cachedServerIp.ip, rateLimited: true }
          : { success: false, rateLimited: true };
      }
      if (!res.ok) {
        return { success: false };
      }
      const data = await res.json().catch(() => null);
      if (data && data.success && data.ip) {
        clearApiRateLimit(SERVER_IP_SCOPE);
        const ip = String(data.ip).trim();
        cachedServerIp = { ip, ts: Date.now() };
        return { success: true, ip };
      }
      return { success: false };
    } catch {
      return { success: false };
    } finally {
      serverIpInFlight = null;
    }
  })();

  serverIpInFlight = task;
  return task;
}

export async function resilientFetch(
  inputPath: string,
  options: ResilientFetchOptions = {}
): Promise<Response> {
  const {
    timeoutMs = 15000,
    retries = 1,
    retryDelayMs = 450,
    skipHealthProbeOnFail = false,
    signal: externalSignal,
    ...fetchInit
  } = options;

  const targetUrl = resolveApiUrl(inputPath);
  const scopeKey = `resilient:${String(inputPath || '').split('?')[0]}`;
  const maxAttempts = Math.max(1, 1 + Math.max(0, retries));
  let lastError: unknown = null;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (externalSignal?.aborted) {
      const abortErr = new Error('请求已取消');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let timedOut = false;
    let timeoutTimer: number | null = null;
    let onExternalAbort: (() => void) | null = null;

    if (controller) {
      if (timeoutMs > 0 && typeof window !== 'undefined') {
        timeoutTimer = window.setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs);
      }
      if (externalSignal) {
        onExternalAbort = () => controller.abort();
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    try {
      const resp = await fetch(targetUrl, {
        ...fetchInit,
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (resp.status === 429) {
        markApiRateLimited(scopeKey, resp, 12000, 60000);
        return resp;
      }
      if (resp.ok) {
        clearApiRateLimit(scopeKey);
      }
      if ((resp.status === 502 || resp.status === 503 || resp.status === 504) && attempt + 1 < maxAttempts) {
        await new Promise((r) => setTimeout(r, retryDelayMs * Math.pow(2, attempt)));
        continue;
      }
      return resp;
    } catch (err: any) {
      if (externalSignal?.aborted && !timedOut) {
        throw err;
      }
      if (timedOut) {
        const timeoutErr = new Error(
          `请求后台接口超时 (${Math.max(1, Math.round(timeoutMs / 1000))}s)`
        );
        timeoutErr.name = 'AbortError';
        lastError = timeoutErr;
      } else {
        lastError = err;
      }

      if (!timedOut && attempt + 1 < maxAttempts && isTransientNetworkError(lastError)) {
        await new Promise((r) => setTimeout(r, retryDelayMs * Math.pow(2, attempt)));
        continue;
      }
      break;
    } finally {
      if (timeoutTimer !== null && typeof window !== 'undefined') {
        window.clearTimeout(timeoutTimer);
      }
      if (externalSignal && onExternalAbort) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  if (lastError && (lastError as any).name === 'AbortError') {
    throw lastError;
  }

  if (!skipHealthProbeOnFail && isTransientNetworkError(lastError)) {
    const healthy = await probeLocalBackendHealth();
    if (!healthy) {
      throw new Error(
        '无法连接本地交易引擎服务（服务未就绪或正在重启，请确认程序正常开启后点击重试）'
      );
    }
    throw new Error('本地后台连接瞬断（服务当前在线，可能是网络波动或代理重置），请点击重试');
  }

  throw new Error(formatFetchErrorMessage(lastError));
}
