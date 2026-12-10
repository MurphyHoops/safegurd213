import { recordFlightActionThrottled } from '../services/flightRecorder';

export const deepMerge = (target: any, source: any): any => {
    if (source === null || source === undefined) return target;
    if (target === null || target === undefined) return source;
    
    // Type mismatch check - if source is different type, overwrite unless it is an object mismatch
    if (typeof target !== typeof source) return source; 
    
    // Primitive handling
    if (typeof target !== 'object') return source; 
    
    // Array handling - we overwrite arrays rather than merging them to avoid duplicates/corruption
    if (Array.isArray(target) || Array.isArray(source)) return source;
    
    const output = { ...target };
    
    try {
        for (const key of Object.keys(source)) {
            const sourceValue = source[key];
            
            if (sourceValue === undefined || sourceValue === null) {
                continue;
            }
            
            if (key in target) {
                const targetValue = target[key];
                if (typeof targetValue === 'object' && targetValue !== null && !Array.isArray(targetValue)) {
                    output[key] = deepMerge(targetValue, sourceValue);
                } else {
                    output[key] = sourceValue;
                }
            } else {
                output[key] = sourceValue;
            }
        }
    } catch (e) {
        console.error("[Persistence] Recovery failed during deepMerge, using raw source", e);
        return source;
    }
    
    return output;
};

export const loadState = <T,>(key: string, defaultVal: T): T => {
    try {
        if (typeof window === 'undefined') return defaultVal;
        
        const saved = localStorage.getItem(key);
        if (!saved) return defaultVal;
        
        let parsed;
        try {
            parsed = JSON.parse(saved);
        } catch (parseError) {
            console.error(`[Persistence] JSON parse error for key "${key}". Clearing corrupted data.`, parseError);
            localStorage.removeItem(key);
            return defaultVal;
        }
        
        if (parsed === null || parsed === undefined) return defaultVal;

        // If it's a primitive, just return it
        if (typeof defaultVal !== 'object' || defaultVal === null) {
            return (typeof parsed === typeof defaultVal) ? parsed : defaultVal;
        }
        
        // Array handling
        if (Array.isArray(defaultVal)) {
            return (Array.isArray(parsed) ? parsed : defaultVal) as T;
        }
        
        // Complex Object Deep Merge
        return deepMerge(defaultVal, parsed) as T;
    } catch (e) {
        console.warn(`[Persistence] Unexpected error loading ${key}`, e);
        return defaultVal;
    }
};

/**
 * Clean helper to strip massive historical arrays from candidate payloads before saving to localStorage.
 * Transient high/low arrays (over 1000 items) are kept in memory but stripped from persistent disk storage.
 */
const cleanPayloadForPersistence = (key: string, data: any): any => {
    if (!data) return data;
    try {
        const cleanItem = (item: any): any => {
            if (!item || typeof item !== 'object') return item;
            
            const newItem = { ...item };
            
            // Clean historyExtremes (truncate raw array lists to last 2300 items to support advanced filtering while saving space)
            if (newItem.historyExtremes && typeof newItem.historyExtremes === 'object') {
                newItem.historyExtremes = {
                    scalars: newItem.historyExtremes.scalars,
                    highs1h: newItem.historyExtremes.highs1h ? newItem.historyExtremes.highs1h.slice(-2300) : undefined,
                    lows1h: newItem.historyExtremes.lows1h ? newItem.historyExtremes.lows1h.slice(-2300) : undefined
                };
            }
            return newItem;
        };

        if (key === 'SCANNER_RAW_DATA_CACHE' && Array.isArray(data)) {
            if (typeof window !== 'undefined') {
                (window as any).__SCANNER_RAW_DATA_MEM__ = data;
            }
            return data.map((d: any) => {
                if (!d || typeof d !== 'object') return d;
                return {
                    symbol: d.symbol,
                    lastPrice: d.lastPrice,
                    priceChangePercent: d.priceChangePercent,
                    quoteVolume: d.quoteVolume,
                    volume: d.volume,
                    highPrice: d.highPrice,
                    lowPrice: d.lowPrice,
                    openPrice: d.openPrice
                };
            });
        }

        if (key.includes('SCANNER_LIST2') || key.includes('SCANNER_LIST3') || key.includes('SCANNER_LIST4')) {
            if (Array.isArray(data)) {
                return data.map(item => {
                    if (item && typeof item === 'object') {
                        if ('key' in item && 'value' in item) {
                            return { key: item.key, value: cleanItem(item.value) };
                        }
                        return cleanItem(item);
                    }
                    return item;
                });
            } else if (typeof data === 'object') {
                return cleanItem(data);
            }
        }
    } catch (e) {
        console.error('[Persistence] Error cleaning payload', e);
    }
    return data;
};

export const getRawDataCacheSync = (): any[] => {
    if (typeof window === 'undefined') return [];
    const mem = (window as any).__SCANNER_RAW_DATA_MEM__;
    if (Array.isArray(mem) && mem.length > 0) {
        return mem;
    }
    try {
        const raw = localStorage.getItem('SCANNER_RAW_DATA_CACHE');
        if (raw) {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) {
                (window as any).__SCANNER_RAW_DATA_MEM__ = parsed;
                return parsed;
            }
        }
    } catch (_) {}
    return [];
};

/**
 * 🛡️ [跨端配置自愈守卫 (Runtime Config Sync Guard)]
 * 深度解析并修复 localStorage 中所有 Object 配置：
 * 1. 递归清洗所有 NaN, Infinity, 'NaN', null 字段；
 * 2. 补齐缺失配置项，确保 PC 端与 Web 端 100% 规则对齐零错漏；
 * 3. 自动版本提升与冷启动清渣。
 */
export const sanitizeConfigObject = (obj: any): any => {
    if (obj === null || obj === undefined) return obj;
    if (typeof obj === 'number') {
        return (isNaN(obj) || !isFinite(obj)) ? 0 : obj;
    }
    if (typeof obj === 'string') {
        if (obj === 'NaN' || obj === 'null' || obj === 'undefined') return '';
        return obj;
    }
    if (Array.isArray(obj)) {
        return obj.map(item => sanitizeConfigObject(item));
    }
    if (typeof obj === 'object') {
        const cleaned: any = {};
        for (const k of Object.keys(obj)) {
            cleaned[k] = sanitizeConfigObject(obj[k]);
        }
        return cleaned;
    }
    return obj;
};

/**
 * Saves data to localStorage with a safety check for quota and size.
 * If quota is exceeded, it attempts to clear non-critical caches.
 */
export const autoHealLocalStorage = () => {
    try {
        if (typeof window === 'undefined') return;
        const CURRENT_APP_VERSION = '2026.11.05.v5_AUTO_HEAL_SYNC';
        const storedVersion = localStorage.getItem('SAVIOR_APP_VERSION');
        if (storedVersion !== CURRENT_APP_VERSION) {
            console.warn(`[AutoHeal] Version change detected (${storedVersion} -> ${CURRENT_APP_VERSION}). Purging stale caches and sanitizing configs...`);
            const keysToRemove: string[] = [];
            for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                if (k && (k.includes('SCANNER_CACHE') || k.includes('CACHE_MAP') || k.includes('EXPIRED') || k.includes('CAPTURED') || k.includes('SAVIOR_LOGS') || k.includes('SAVIOR_SYSTEM_MONITOR_LOGS') || k.includes('SAVIOR_CRASH_BLACKBOX'))) {
                    if (!k.includes('CONFIG') && !k.includes('BLACKLIST') && !k.includes('SETTINGS') && !k.includes('POSITIONS') && !k.includes('ACCOUNT') && !k.includes('TRADELOGS')) {
                        keysToRemove.push(k);
                    }
                }
            }
            keysToRemove.forEach(k => {
                try { localStorage.removeItem(k); } catch (e) {}
            });
            localStorage.setItem('SAVIOR_APP_VERSION', CURRENT_APP_VERSION);
        }

        // 🛡️ 遍历所有配置项，进行跨版本 NaN 与脏数据强清洗
        const configKeys = ['SAVIOR_SETTINGS', 'SCANNER_CONFIG', 'SCANNER_ANTI_CHASE_CONFIG', 'SCANNER_BREAKOUT_CONFIG'];
        configKeys.forEach(key => {
            try {
                const raw = localStorage.getItem(key);
                if (raw) {
                    const parsed = JSON.parse(raw);
                    const sanitized = sanitizeConfigObject(parsed);
                    localStorage.setItem(key, JSON.stringify(sanitized));
                }
            } catch (_) {}
        });
    } catch (e) {
        console.error('[AutoHeal] Failed during autoHealLocalStorage:', e);
    }
};

// Run auto-heal immediately on module load
autoHealLocalStorage();

const saveStateDebounceTimers: Map<string, any> = new Map();
const saveStatePendingPayloads: Map<string, { data: any; maxSizeRows: number }> = new Map();

export const saveState = (key: string, data: any, maxSizeRows: number = 800): boolean => {
    // Cancel any stale pending debounced write for the same key so synchronous saves always win
    if (saveStateDebounceTimers.has(key)) {
        clearTimeout(saveStateDebounceTimers.get(key));
        saveStateDebounceTimers.delete(key);
    }
    saveStatePendingPayloads.delete(key);

    let payload = cleanPayloadForPersistence(key, data);
    let serialized = '';
    try {
        // Capping strategy: if it's an array, we slice it to prevent infinite growth
        if (Array.isArray(payload)) {
            // Positions are CRITICAL, we keep all of them (they are usually few anyway)
            if (key === 'SAVIOR_POSITIONS' || key === 'SAVIOR_POSITIONS_LIVE' || key === 'SAVIOR_POSITIONS_SIM') {
                // No cap for positions unless they are truly massive
            } else if (payload.length > maxSizeRows) {
                payload = payload.slice(0, maxSizeRows);
            }
        }
        
        serialized = JSON.stringify(payload);
        
        // Basic size check (roughly 2.5MB limit per entry)
        if (serialized.length > 2.5 * 1024 * 1024) {
            console.warn(`[Persistence] Payload for ${key} is too large (${(serialized.length / 1024).toFixed(1)}KB). Capping...`);
            if (Array.isArray(payload) && key !== 'SAVIOR_POSITIONS' && key !== 'SAVIOR_POSITIONS_LIVE' && key !== 'SAVIOR_POSITIONS_SIM') {
                payload = payload.slice(0, Math.floor(payload.length / 2));
                serialized = JSON.stringify(payload);
            }
        }

        if (serialized.length > 16384 && key !== 'SAVIOR_FLIGHT_RECORDER') {
            recordFlightActionThrottled('STATE_PERSIST_START', {
                key,
                sizeKB: Math.round(serialized.length / 1024)
            }, 30000);
        }
        
        localStorage.setItem(key, serialized);
        return true;
    } catch (e: any) {
        if (e.name === 'QuotaExceededError' || e.name === 'NS_ERROR_DOM_QUOTA_REACHED' || e.code === 22) {
            console.warn(`[Persistence] LocalStorage Quota Exceeded for ${key}! Attempting Emergency Cleanup...`);
            
            // PRIORITY CLEANUP:
            // 1. All non-config Scanner Caches, History Caches, and Heavy Lists (Temporary data that gets rebuilt)
            const isProtectedKey = (k: string) =>
                k.includes('CONFIG') ||
                k.includes('BLACKLIST') ||
                k.includes('WHITELIST') ||
                k.includes('SETTINGS') ||
                k.includes('POSITIONS') ||
                k.includes('ACCOUNT') ||
                k.includes('TRADELOGS') ||
                k.includes('STRATEGIES') ||
                k.includes('SELECTED_STRATEGY');

            const scannerKeys = Object.keys(localStorage).filter(k =>
                !isProtectedKey(k) && (
                    k.startsWith('scanner_history_') ||
                    k.startsWith('SCANNER_SIDEWAYS') ||
                    k.startsWith('SCANNER_LIST1') ||
                    k.startsWith('SCANNER_LIST2') ||
                    k.startsWith('SCANNER_LIST3') ||
                    k.startsWith('SCANNER_LIST4_RESULTS') ||
                    k.startsWith('SCANNER_LIST4_FUSE_LATCH') ||
                    k.startsWith('SCANNER_LIST4_ADV_FILTER') ||
                    (k.startsWith('SCANNER_') && k.includes('CACHE')) || 
                    k.includes('CACHE_MAP') || 
                    k.includes('RESULTS') || 
                    k.includes('EXPIRED') || 
                    k.includes('CAPTURED') ||
                    k === 'SAVIOR_FLIGHT_RECORDER' ||
                    k === 'SAVIOR_CRASH_BLACKBOX' ||
                    k === 'SAVIOR_SYSTEM_MONITOR_LOGS'
                )
            );
            scannerKeys.forEach(k => {
                if (k !== key) {
                    try { localStorage.removeItem(k); } catch (_) {}
                }
            });
            
            // 2. Old Logs (SAVIOR_LOGS)
            try { localStorage.removeItem('SAVIOR_LOGS'); } catch (_) {}
            
            // 3. Trade logs (Only if still needed, but keep at least 50)
            const tradeLogs = localStorage.getItem('SAVIOR_TRADELOGS');
            if (tradeLogs) {
                try {
                    const parsed = JSON.parse(tradeLogs);
                    if (Array.isArray(parsed) && parsed.length > 50) {
                        localStorage.setItem('SAVIOR_TRADELOGS', JSON.stringify(parsed.slice(0, 50)));
                    }
                } catch(err) {
                    localStorage.removeItem('SAVIOR_TRADELOGS');
                }
            }

            // 4. Try saving the CRITICAL data again
            try {
                localStorage.setItem(key, serialized || JSON.stringify(payload));
                return true;
            } catch(inner) {
                console.warn(`[Persistence] Emergency cleanup failed to free enough space for ${key}`);
                return false;
            }
        } else {
            console.error(`[Persistence] Failed to save ${key}`, e);
        }
        return false;
    }
};

/**
 * ⚡ 防抖 + 浏览器空闲时间片异步落盘，消除高频同步 JSON 序列化阻塞主线程
 */
export const saveStateDebounced = (key: string, data: any, delayMs: number = 2000, maxSizeRows: number = 800) => {
    if (key === 'SCANNER_RAW_DATA_CACHE' && Array.isArray(data) && typeof window !== 'undefined') {
        (window as any).__SCANNER_RAW_DATA_MEM__ = data;
    }
    const effectiveDelay = key === 'SCANNER_RAW_DATA_CACHE' ? Math.max(delayMs, 12000) : delayMs;
    saveStatePendingPayloads.set(key, { data, maxSizeRows });
    if (saveStateDebounceTimers.has(key)) {
        clearTimeout(saveStateDebounceTimers.get(key));
    }
    const timer = setTimeout(() => {
        saveStateDebounceTimers.delete(key);
        const pending = saveStatePendingPayloads.get(key);
        saveStatePendingPayloads.delete(key);
        if (!pending) return;

        const runFlush = () => {
            saveState(key, pending.data, pending.maxSizeRows);
        };

        if (typeof window !== 'undefined' && typeof (window as any).requestIdleCallback === 'function' && (typeof document === 'undefined' || !document.hidden)) {
            (window as any).requestIdleCallback(runFlush, { timeout: 2500 });
        } else {
            runFlush();
        }
    }, effectiveDelay);
    saveStateDebounceTimers.set(key, timer);
};

