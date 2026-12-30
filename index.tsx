if (typeof window !== 'undefined') {
    (window as any).__ENTRY_SCRIPT_EXECUTED__ = true;
}
// --- 0. DEBUG PERFORMANCE.MEASURE ---
if (typeof window !== 'undefined' && window.performance && typeof window.performance.measure === 'function') {
    const originalMeasure = window.performance.measure;
    window.performance.measure = function(name: string, startMark?: string | PerformanceMeasureOptions, endMark?: string) {
        try {
            return originalMeasure.apply(this, arguments as any);
        } catch (e) {
            console.warn('🛡️ [Performance Monitor] Bypassed measure error (non-fatal):', name, e);
            // DO NOT rethrow the exception. Performance measure errors should never crash the application.
        }
    };
}
// --- 1. SETUP PERSISTENT RAW SYSTEM LOG INTERCEPTOR (NON-BLOCKING RING BUFFER) ---
const RAW_LOG_STORAGE_KEY = 'SAVIOR_SYSTEM_MONITOR_LOGS';
const MAX_RAW_MONITOR_LOGS = 120;
let rawLogBuffer: any[] | null = null;
let rawLogFlushTimer: ReturnType<typeof setTimeout> | null = null;
let rawLogDirty = false;

const ensureRawLogBuffer = (): any[] => {
    if (rawLogBuffer !== null) return rawLogBuffer;
    let initial: any[] = [];
    try {
        if (typeof window !== 'undefined') {
            const raw = localStorage.getItem(RAW_LOG_STORAGE_KEY);
            if (raw) {
                const parsed = JSON.parse(raw);
                if (Array.isArray(parsed)) {
                    initial = parsed.slice(0, MAX_RAW_MONITOR_LOGS);
                }
            }
        }
    } catch (_) {
        initial = [];
    }
    rawLogBuffer = initial;
    return rawLogBuffer;
};

const flushRawLogBufferSync = () => {
    if (rawLogFlushTimer !== null) {
        clearTimeout(rawLogFlushTimer);
        rawLogFlushTimer = null;
    }
    if (!rawLogDirty || rawLogBuffer === null || typeof window === 'undefined') return;
    rawLogDirty = false;
    try {
        localStorage.setItem(RAW_LOG_STORAGE_KEY, JSON.stringify(rawLogBuffer.slice(0, MAX_RAW_MONITOR_LOGS)));
    } catch (e) {
        console.warn('[Panic Shield] LocalStorage sync log failed:', e);
    }
};

const persistRawSystemLog = (level: 'INFO' | 'WARN' | 'ERROR' | 'PERF', module: string, message: string, details?: any) => {
    try {
        if (typeof window === 'undefined') return;
        const buf = ensureRawLogBuffer();
        let compactDetails = details;
        if (details && typeof details === 'object' && typeof details.stack === 'string' && details.stack.length > 1500) {
            compactDetails = { ...details, stack: details.stack.slice(0, 1500) };
        }
        const newLog = {
            id: Math.random().toString(36).substring(2, 9),
            timestamp: Date.now(),
            level,
            module,
            message: String(message || '').slice(0, 500),
            details: compactDetails
        };
        buf.unshift(newLog);
        if (buf.length > MAX_RAW_MONITOR_LOGS) {
            buf.length = MAX_RAW_MONITOR_LOGS;
        }
        rawLogDirty = true;
        if (rawLogFlushTimer === null) {
            rawLogFlushTimer = setTimeout(flushRawLogBufferSync, 800);
        }
    } catch (e) {
        console.warn('[Panic Shield] Memory ring log failed:', e);
    }
};

// --- 2. SETUP PANIC HANDLER (CORE EMERGENCY UI) ---
const reportPanic = (message: string, source?: string, lineno?: number) => {
    let displayMsg = String(message || 'Unknown Execution Error');
    if (displayMsg === 'Script error.') {
        displayMsg = '浏览器的安全策略隐藏了具体错误原因 (CORS Masked Error). 这通常由动态脚本加载中断引起。';
    }
    console.warn('🛡️ [System Guard] Runtime exception safely isolated:', displayMsg, source, lineno);
    persistRawSystemLog('WARN', 'SHIELD', `【运行时隔离保护】${displayMsg}`, { source, lineno, time: new Date().toISOString() });
};

// --- 3. REGISTER LISTENERS IMMEDIATELY (ZERO INTERRUPTION TO APP) ---
try {
    const rawBox = localStorage.getItem('SAVIOR_CRASH_BLACKBOX');
    if (rawBox) {
        const parsed = JSON.parse(rawBox);
        if (Array.isArray(parsed)) {
            const filtered = parsed.filter((x: any) =>
                x &&
                !String(x?.message || '').includes('isAnyFuseEnabled') &&
                !String(x?.message || '').includes('handleDragonHeadUpdate') &&
                !(x?.type === 'BROWSER_TAB_KILL' && (!x?.memory || x?.memory?.percent < 80))
            );
            localStorage.setItem('SAVIOR_CRASH_BLACKBOX', JSON.stringify(filtered.slice(0, 15)));
        }
    }
} catch (_) {}

const recentBlackboxKeys = new Map<string, number>();
const isDuplicateBlackboxWrite = (key: string): boolean => {
    const now = Date.now();
    const prev = recentBlackboxKeys.get(key) || 0;
    if (now - prev < 3000) return true;
    recentBlackboxKeys.set(key, now);
    if (recentBlackboxKeys.size > 50) {
        const oldest = recentBlackboxKeys.keys().next().value;
        if (oldest) recentBlackboxKeys.delete(oldest);
    }
    return false;
};

if (typeof window !== 'undefined' && !(window as any).__SAVIOR_GLOBAL_SHIELD_ATTACHED__) {
    (window as any).__SAVIOR_GLOBAL_SHIELD_ATTACHED__ = true;

    window.addEventListener('pagehide', flushRawLogBufferSync);
    window.addEventListener('beforeunload', flushRawLogBufferSync);

    window.addEventListener('error', (event) => {
        try {
            const errorEvent = event as any;
            const msg = errorEvent?.message || errorEvent?.error?.message || 'Global Window Error';
            if (String(msg).includes('isAnyFuseEnabled') || String(msg).includes('ResizeObserver loop')) return;
            const stack = typeof errorEvent?.error?.stack === 'string' ? errorEvent.error.stack.slice(0, 1500) : undefined;
            console.warn('🛡️ [System Shield] Isolated window error (non-fatal):', msg);
            if (isDuplicateBlackboxWrite(`ERR:${String(msg).slice(0, 100)}`)) return;
            persistRawSystemLog('ERROR', 'SHIELD', `【全局错误拦截】${msg}`, { stack, filename: errorEvent?.filename, lineno: errorEvent?.lineno });

            try {
                const rawBox = localStorage.getItem('SAVIOR_CRASH_BLACKBOX');
                const box = rawBox ? JSON.parse(rawBox) : [];
                if (Array.isArray(box)) {
                    box.unshift({
                        id: 'err_' + Date.now().toString(36),
                        timestamp: Date.now(),
                        timeStr: new Date().toLocaleString(),
                        module: 'WINDOW_GLOBAL',
                        message: String(msg).slice(0, 400),
                        stack: stack || `${errorEvent?.filename}:${errorEvent?.lineno}:${errorEvent?.colno}`,
                        type: 'UNHANDLED_ERROR'
                    });
                    localStorage.setItem('SAVIOR_CRASH_BLACKBOX', JSON.stringify(box.slice(0, 20)));
                }
            } catch (_) {}
        } catch (_) {}
    });

    window.addEventListener('unhandledrejection', (event) => {
        try {
            const reasonText = event?.reason instanceof Error ? event.reason.message : String(event?.reason || '');
            const stack = event?.reason instanceof Error && typeof event.reason.stack === 'string'
                ? event.reason.stack.slice(0, 1500)
                : undefined;

            // 🔒 [HMR & Dev Socket Ignore]: Vite HMR WebSocket issues are non-fatal development artifacts and must not trigger crashes
            if (
                reasonText.includes('WebSocket closed without opened') ||
                reasonText.includes('@vite/client') ||
                (stack && stack.includes('@vite/client'))
            ) {
                if (event && typeof event.preventDefault === 'function') event.preventDefault();
                console.warn('🛡️ [System Guard] Bypassed dev HMR WebSocket failure (non-fatal):', reasonText);
                return;
            }

            if (event && typeof event.preventDefault === 'function') event.preventDefault();
            console.warn('⚠️ [System Guard] Background async failure isolated:', reasonText);
            if (isDuplicateBlackboxWrite(`REJ:${String(reasonText).slice(0, 100)}`)) return;
            persistRawSystemLog('WARN', 'SHIELD', `【背景异步限扰】时效任务或接口异常: ${reasonText}`);

            if (reasonText && !reasonText.includes('Network is offline') && !reasonText.includes('Failed to fetch')) {
                try {
                    const rawBox = localStorage.getItem('SAVIOR_CRASH_BLACKBOX');
                    const box = rawBox ? JSON.parse(rawBox) : [];
                    if (Array.isArray(box)) {
                        box.unshift({
                            id: 'rej_' + Date.now().toString(36),
                            timestamp: Date.now(),
                            timeStr: new Date().toLocaleString(),
                            module: 'PROMISE_REJECTION',
                            message: String(reasonText).slice(0, 400),
                            stack,
                            type: 'UNHANDLED_REJECTION'
                        });
                        localStorage.setItem('SAVIOR_CRASH_BLACKBOX', JSON.stringify(box.slice(0, 20)));
                    }
                } catch (_) {}
            }
        } catch (_) {}
    });
}

console.log('🚀 [Boot] Panic Shield Active.');
persistRawSystemLog('INFO', 'BOOT', '🛡️ 应急恢复系统启动 (Panic Shield Active)');

// --- Log initial browser diagnostic info (deferred after mount to avoid blocking first paint) ---
setTimeout(() => {
    try {
        const lStorageSize = Object.keys(localStorage).reduce((sum, key) => sum + (localStorage.getItem(key) || '').length, 0);
        const diagnostics = {
            userAgent: navigator.userAgent,
            screen: `${window.screen.width}x${window.screen.height}`,
            viewport: `${window.innerWidth}x${window.innerHeight}`,
            devicePixelRatio: window.devicePixelRatio,
            localStorageUsedBytes: lStorageSize,
            cookieEnabled: navigator.cookieEnabled,
            online: navigator.onLine,
            webSocketSupport: 'WebSocket' in window
        };
        persistRawSystemLog('INFO', 'BOOT', `【设备自检】环境自检录入。已用缓存: ${(lStorageSize/1024).toFixed(1)} KB`, diagnostics);
    } catch (e) {
        console.warn('Failed to log browser diagnostics:', e);
    }
}, 2000);

import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { ErrorBoundary } from './components/ErrorBoundary';

console.log('🚀 [Boot] Entry point modules importing...');
persistRawSystemLog('INFO', 'BOOT', '🚀 载入主入口文件 (Entry point modules importing)');


// --- 4. MOUNT REACT ---
const rootElement = document.getElementById('root');
if (!rootElement) {
    persistRawSystemLog('ERROR', 'BOOT', '❌ 缺失 #root 主渲染节点');
    reportPanic("Missing #root element");
} else {
    console.log('🚀 [Boot] Mounting React...');
    persistRawSystemLog('INFO', 'BOOT', '🚀 启动 React 渲染引擎挂载 (Mounting React)');
    (window as any).isReactReady = true;
    (window as any).__MAIN_APP_MOUNTED__ = true;

    // 清理启动遮罩并向看门狗广播应用就绪
    try {
        window.dispatchEvent(new Event('SAVIOR_APP_READY'));
        if (typeof (window as any).__SAVIOR_DISMISS_SHIELD__ === 'function') {
            (window as any).__SAVIOR_DISMISS_SHIELD__();
        } else {
            const shield = document.getElementById('boot-shield');
            if (shield) {
                shield.style.transition = 'opacity 0.2s ease';
                shield.style.opacity = '0';
                setTimeout(() => {
                    try {
                        if (shield && shield.parentNode) shield.parentNode.removeChild(shield);
                    } catch (e) {}
                }, 200);
            }
        }
    } catch (e) {}

    ReactDOM.createRoot(rootElement).render(
        <ErrorBoundary moduleName="Root Shield">
            <App />
        </ErrorBoundary>
    );
    persistRawSystemLog('INFO', 'BOOT', '✅ React 成功执行并挂载完成');
}
