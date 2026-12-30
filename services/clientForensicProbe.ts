/**
 * 🛡️ [Client Forensic Probe - Ultimate Version] 前端终极法医探针
 * services/clientForensicProbe.ts
 * 
 * 浏览器兼容：纯客户端代码，不依赖 Node.js 的 fs/path 模块。
 * 包含：
 * 1. 基础物理指标采集（DOM数、堆内存）
 * 2. 探针 1：主线程卡顿与延迟探测（Event Loop Lag - 检测假死）
 * 3. 探针 2：全局异常捕获钩子（Fatal JS Error & Unhandled Rejection - 捕获代码崩溃）
 * 4. 探针 3：页面卸载诱因标记（Unload / Close Tracker - 追踪退出原因）
 */

import {
  clearGatewayRateLimit,
  isGatewayRateLimited,
  markGatewayRateLimited,
} from '../src/utils/apiFetch';

const PROBE_INTERVAL_MS = 60000;
const DOM_SAMPLE_INTERVAL_MS = 60000;
const PROBE_429_BASE_MS = 30000;
const PROBE_429_MAX_MS = 120000;

let isProbeStarted = false;
let probeTimer: ReturnType<typeof setInterval> | null = null;
let metricInFlight = false;
let probeCooldownUntil = 0;
let probeConsecutive429 = 0;
let cachedDomCount = 0;
let lastDomSampleAt = 0;
let onErrorHandler: ((event: ErrorEvent) => void) | null = null;
let onRejectionHandler: ((event: PromiseRejectionEvent) => void) | null = null;
let onBeforeUnloadHandler: (() => void) | null = null;

function readHeapMB(): number {
  const perfMem = (performance as any)?.memory;
  return perfMem ? Math.round(perfMem.usedJSHeapSize / 1024 / 1024) : 0;
}

function getSampledDomCount(force = false): number {
  const now = Date.now();
  if (force || cachedDomCount === 0 || now - lastDomSampleAt >= DOM_SAMPLE_INTERVAL_MS) {
    cachedDomCount = typeof document !== 'undefined' ? document.getElementsByTagName('*').length : 0;
    lastDomSampleAt = now;
  }
  return cachedDomCount;
}

export const stopClientForensicProbe = () => {
  if (probeTimer !== null) {
    clearInterval(probeTimer);
    probeTimer = null;
  }
  if (typeof window !== 'undefined') {
    if (onErrorHandler) window.removeEventListener('error', onErrorHandler);
    if (onRejectionHandler) window.removeEventListener('unhandledrejection', onRejectionHandler);
    if (onBeforeUnloadHandler) window.removeEventListener('beforeunload', onBeforeUnloadHandler);
  }
  onErrorHandler = null;
  onRejectionHandler = null;
  onBeforeUnloadHandler = null;
  metricInFlight = false;
  probeCooldownUntil = 0;
  probeConsecutive429 = 0;
  isProbeStarted = false;
};

export const startClientForensicProbe = () => {
  if (typeof window === 'undefined' || isProbeStarted) return;
  isProbeStarted = true;

  let lastTickTime = Date.now();

  probeTimer = setInterval(() => {
    try {
      const now = Date.now();
      const delta = now - lastTickTime;
      lastTickTime = now;

      if (metricInFlight || now < probeCooldownUntil || isGatewayRateLimited()) return;

      const lagMs = delta - PROBE_INTERVAL_MS;
      const isMainThreadBlocked = lagMs > 2500;

      // 隐藏状态下仅在高延迟时上报，减少后台连接占用
      if (typeof document !== 'undefined' && document.hidden && !isMainThreadBlocked) {
        return;
      }

      const domCount = getSampledDomCount(false);
      const heapMB = readHeapMB();

      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timeoutId = controller ? setTimeout(() => controller.abort(), 3000) : null;
      metricInFlight = true;

      fetch('/api/telemetry/forensic-metric', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller?.signal,
        body: JSON.stringify({
          clientHeapMB: heapMB,
          domNodeCount: domCount,
          customNote: isMainThreadBlocked
            ? `⚠️_MAIN_THREAD_LAG_${lagMs}ms`
            : window.location.hash || window.location.pathname || 'MAIN_VIEW'
        })
      })
        .then((res) => {
          if (res.status === 429) {
            probeConsecutive429 += 1;
            const rawRetry = res.headers?.get?.('Retry-After');
            const retrySec = rawRetry ? Number(rawRetry.trim()) : 0;
            const retryMs = Number.isFinite(retrySec) && retrySec > 0 ? Math.min(PROBE_429_MAX_MS, Math.ceil(retrySec * 1000)) : 0;
            const expWait = Math.min(PROBE_429_MAX_MS, PROBE_429_BASE_MS * Math.pow(2, Math.max(0, probeConsecutive429 - 1)));
            probeCooldownUntil = Date.now() + Math.max(expWait, retryMs) + Math.floor(Math.random() * 1000);
            markGatewayRateLimited(res, PROBE_429_BASE_MS, PROBE_429_MAX_MS);
          } else if (res.ok) {
            probeConsecutive429 = 0;
            probeCooldownUntil = 0;
            clearGatewayRateLimit();
          }
        })
        .catch(() => {})
        .finally(() => {
          if (timeoutId !== null) clearTimeout(timeoutId);
          metricInFlight = false;
        });
    } catch (_) {
      metricInFlight = false;
    }
  }, PROBE_INTERVAL_MS);

  onErrorHandler = (event: ErrorEvent) => {
    try {
      const errorPayload = {
        clientHeapMB: readHeapMB(),
        domNodeCount: cachedDomCount || getSampledDomCount(true),
        customNote: `❌_FATAL_ERROR: ${event.message || 'Unknown'} at ${event.filename || 'unknown'}:${event.lineno || 0}`
      };
      if (navigator.sendBeacon) {
        navigator.sendBeacon('/api/telemetry/forensic-metric', JSON.stringify(errorPayload));
      }
    } catch (_) {}
  };

  onRejectionHandler = (event: PromiseRejectionEvent) => {
    try {
      const reason = event.reason?.message || String(event.reason || 'Unknown Promise Rejection');
      const errorPayload = {
        clientHeapMB: readHeapMB(),
        domNodeCount: cachedDomCount || getSampledDomCount(true),
        customNote: `❌_UNHANDLED_REJECTION: ${reason.substring(0, 100)}`
      };
      if (navigator.sendBeacon) {
        navigator.sendBeacon('/api/telemetry/forensic-metric', JSON.stringify(errorPayload));
      }
    } catch (_) {}
  };

  onBeforeUnloadHandler = () => {
    try {
      const unloadPayload = {
        clientHeapMB: readHeapMB(),
        domNodeCount: cachedDomCount,
        customNote: '🛑_PAGE_BEFORE_UNLOAD'
      };
      if (navigator.sendBeacon) {
        navigator.sendBeacon('/api/telemetry/forensic-metric', JSON.stringify(unloadPayload));
      }
    } catch (_) {}
  };

  window.addEventListener('error', onErrorHandler);
  window.addEventListener('unhandledrejection', onRejectionHandler);
  window.addEventListener('beforeunload', onBeforeUnloadHandler);
};
