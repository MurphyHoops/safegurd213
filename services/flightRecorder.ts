/**
 * 🛡️ [SAVIOR FLIGHT RECORDER]: 轻量级前端主线程飞行记录仪 (Ring Buffer 50 条)
 * 
 * 核心能力：
 * 1. 采用容量 50 的固定环形缓冲区 (Ring Buffer)，记录核心操作轨迹 (路由、开仓、对冲、配置变更、网络请求)
 * 2. 准实时非阻塞写 LocalStorage ('SAVIOR_FLIGHT_RECORDER') 与服务端 /api/telemetry/flight-recorder
 * 3. 维持 1 秒高频心跳包 (/api/telemetry/heartbeat)，供服务端看门狗检测 Renderer 无响应或暴毙
 */

import {
  clearGatewayRateLimit,
  isGatewayRateLimited,
  markGatewayRateLimited,
} from '../src/utils/apiFetch';

export interface FlightAction {
  id: string;
  timestamp: number;
  timeStr: string;
  actionType: string;
  details: string;
}

const MAX_RING_BUFFER = 50;
const FLIGHT_RECORDER_STORAGE_KEY = 'SAVIOR_FLIGHT_RECORDER';
const REMOTE_ACTION_MIN_GAP_MS = 1500;
let flightBuffer: FlightAction[] = [];
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let lastRemoteActionPushAt = 0;
const throttledActionTimestamps = new Map<string, number>();

// 初始化读取
try {
  if (typeof window !== 'undefined') {
    const raw = localStorage.getItem(FLIGHT_RECORDER_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        flightBuffer = parsed.slice(-MAX_RING_BUFFER);
      }
    }
  }
} catch (_) {}

const flushFlightBufferToStorage = () => {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  try {
    if (typeof window !== 'undefined') {
      localStorage.setItem(FLIGHT_RECORDER_STORAGE_KEY, JSON.stringify(flightBuffer));
    }
  } catch (_) {}
};

const scheduleFlightBufferPersist = () => {
  if (typeof window === 'undefined' || persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    try {
      localStorage.setItem(FLIGHT_RECORDER_STORAGE_KEY, JSON.stringify(flightBuffer));
    } catch (_) {}
  }, 400);
};

/**
 * 记录一条飞行行为事件
 */
export const recordFlightAction = (actionType: string, details: string | object) => {
  try {
    const now = Date.now();
    const detailsStr = typeof details === 'object' ? JSON.stringify(details) : String(details);
    const entry: FlightAction = {
      id: 'fa_' + now.toString(36) + '_' + Math.random().toString(36).substring(2, 6),
      timestamp: now,
      timeStr: new Date(now).toLocaleTimeString(),
      actionType,
      details: detailsStr
    };

    flightBuffer.push(entry);
    if (flightBuffer.length > MAX_RING_BUFFER) {
      flightBuffer = flightBuffer.slice(-MAX_RING_BUFFER);
    }

    // 异步防抖写 LocalStorage，绝不阻塞当前计算主线程
    scheduleFlightBufferPersist();

    // 异步非阻塞推送到服务端遥测接口（429 冷却期内与高频突发窗口仅保留本地缓冲，避免打满网关）
    const nowTs = Date.now();
    if (
      nowTs >= telemetryCooldownUntil &&
      !isGatewayRateLimited() &&
      nowTs - lastRemoteActionPushAt >= REMOTE_ACTION_MIN_GAP_MS
    ) {
      lastRemoteActionPushAt = nowTs;
      fetch('/api/telemetry/flight-recorder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(entry)
      })
        .then((res) => {
          if (res.status === 429) noteTelemetry429(res);
          else if (res.ok) resetTelemetry429();
        })
        .catch(() => {});
    }
  } catch (_) {}
};

/**
 * 带高频防重节流的自动化流水线轨迹埋点（默认同类型 30 秒内只记录一次）
 */
export const recordFlightActionThrottled = (
  actionType: string,
  details: string | object,
  cooldownMs: number = 30000
) => {
  try {
    const now = Date.now();
    const lastTs = throttledActionTimestamps.get(actionType) || 0;
    if (now - lastTs < cooldownMs) {
      return;
    }
    throttledActionTimestamps.set(actionType, now);
    recordFlightAction(actionType, details);
  } catch (_) {}
};

/**
 * 获取当前飞行轨迹
 */
export const getFlightBuffer = (): FlightAction[] => {
  return [...flightBuffer];
};

/**
 * 清空飞行轨迹
 */
export const clearFlightBuffer = () => {
  flightBuffer = [];
  throttledActionTimestamps.clear();
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  try {
    if (typeof window !== 'undefined') {
      localStorage.removeItem(FLIGHT_RECORDER_STORAGE_KEY);
    }
  } catch (_) {}
};

/**
 * 高频心跳定时器（每 1000ms 触发一次）
 */
const HEARTBEAT_INTERVAL_MS = 20000;
const HEARTBEAT_BOOT_DELAY_MS = 4000;
const HEARTBEAT_429_BASE_MS = 15000;
const HEARTBEAT_429_MAX_MS = 60000;

let heartbeatIntervalTimer: ReturnType<typeof setInterval> | null = null;
let heartbeatBootDelayTimer: ReturnType<typeof setTimeout> | null = null;
let heartbeatLifecycleBound = false;
let isHeartbeatInFlight = false;
let lastHeartbeatInFlightSince = 0;
let lastHeartbeatLoopAt = 0;
let telemetryCooldownUntil = 0;
let telemetryConsecutive429 = 0;

const parseRetryAfterMsLocal = (resp: Response, maxMs: number): number => {
  try {
    const raw = resp.headers?.get?.('Retry-After');
    if (!raw) return 0;
    const trimmed = raw.trim();
    const sec = Number(trimmed);
    if (Number.isFinite(sec) && sec > 0) return Math.min(maxMs, Math.ceil(sec * 1000));
    const dateMs = Date.parse(trimmed);
    if (Number.isFinite(dateMs) && dateMs > Date.now()) return Math.min(maxMs, dateMs - Date.now());
  } catch (_) {}
  return 0;
};

const noteTelemetry429 = (resp?: Response | null) => {
  telemetryConsecutive429 += 1;
  const retryAfter = resp ? parseRetryAfterMsLocal(resp, HEARTBEAT_429_MAX_MS) : 0;
  const expWait = Math.min(
    HEARTBEAT_429_MAX_MS,
    HEARTBEAT_429_BASE_MS * Math.pow(2, Math.max(0, telemetryConsecutive429 - 1))
  );
  const jitter = Math.floor(Math.random() * 1000);
  telemetryCooldownUntil = Date.now() + Math.max(expWait, retryAfter) + jitter;
  markGatewayRateLimited(resp, HEARTBEAT_429_BASE_MS, HEARTBEAT_429_MAX_MS);
};

const resetTelemetry429 = () => {
  telemetryConsecutive429 = 0;
  telemetryCooldownUntil = 0;
  clearGatewayRateLimit();
};

const sendHeartbeatPauseSignal = () => {
  flushFlightBufferToStorage();
  if (Date.now() < telemetryCooldownUntil || isGatewayRateLimited()) return;
  try {
    const payload = JSON.stringify({ timestamp: Date.now(), paused: true });
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      const blob = new Blob([payload], { type: 'application/json' });
      navigator.sendBeacon('/api/telemetry/heartbeat', blob);
    } else {
      fetch('/api/telemetry/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        keepalive: true
      }).catch(() => {});
    }
  } catch (_) {}
};

export const startHeartbeatWatchdog = () => {
  if (heartbeatIntervalTimer || heartbeatBootDelayTimer) return;
  lastHeartbeatLoopAt = Date.now();

  const sendHeartbeat = () => {
    try {
      const now = Date.now();
      const loopDelta = lastHeartbeatLoopAt > 0 ? now - lastHeartbeatLoopAt : HEARTBEAT_INTERVAL_MS;
      lastHeartbeatLoopAt = now;
      const clockJumpDetected = loopDelta > 18000;

      if (typeof document !== 'undefined' && document.hidden) {
        return;
      }
      if (now < telemetryCooldownUntil || isGatewayRateLimited()) {
        return;
      }
      // 🛡️ 防止同源 HTTP 连接池排队导致 isHeartbeatInFlight 长期锁死：超过 12s 自动破锁重发
      if (isHeartbeatInFlight && (now - lastHeartbeatInFlightSince < 12000)) {
        return;
      }

      let heapMB = 0;
      if (typeof performance !== 'undefined' && (performance as any).memory) {
        heapMB = Math.round(((performance as any).memory.usedJSHeapSize || 0) / 1024 / 1024);
      }

      const lastAction = flightBuffer.length > 0 ? flightBuffer[flightBuffer.length - 1] : null;
      isHeartbeatInFlight = true;
      lastHeartbeatInFlightSince = now;

      const abortSignal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(5000)
        : undefined;

      fetch('/api/telemetry/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: abortSignal,
        body: JSON.stringify({
          timestamp: now,
          heapMB,
          paused: false,
          clockJumpDetected,
          url: typeof window !== 'undefined' ? window.location.hash || window.location.pathname : '',
          lastAction
        })
      })
        .then((res) => {
          if (res.status === 429) {
            noteTelemetry429(res);
          } else if (res.ok) {
            resetTelemetry429();
          }
        })
        .catch(() => {})
        .finally(() => {
          isHeartbeatInFlight = false;
        });
    } catch (_) {
      isHeartbeatInFlight = false;
    }
  };

  if (!heartbeatLifecycleBound && typeof window !== 'undefined') {
    heartbeatLifecycleBound = true;
    window.addEventListener('beforeunload', sendHeartbeatPauseSignal);
    window.addEventListener('pagehide', sendHeartbeatPauseSignal);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
          sendHeartbeatPauseSignal();
        } else {
          lastHeartbeatLoopAt = Date.now();
          if (Date.now() >= telemetryCooldownUntil) {
            sendHeartbeat();
          }
        }
      });
    }
  }

  // 启动错峰延迟 4s 后再发首包心跳，避开首屏加载与重启瞬时限流窗口（远低于服务端 25s 看门狗阈值）
  heartbeatBootDelayTimer = setTimeout(() => {
    heartbeatBootDelayTimer = null;
    sendHeartbeat();
    heartbeatIntervalTimer = setInterval(sendHeartbeat, HEARTBEAT_INTERVAL_MS);
  }, HEARTBEAT_BOOT_DELAY_MS);
};

export const stopHeartbeatWatchdog = () => {
  if (heartbeatBootDelayTimer) {
    clearTimeout(heartbeatBootDelayTimer);
    heartbeatBootDelayTimer = null;
  }
  if (heartbeatIntervalTimer) {
    clearInterval(heartbeatIntervalTimer);
    heartbeatIntervalTimer = null;
  }
  sendHeartbeatPauseSignal();
};


