
/**
 * @file useMomentumAudit.ts
 * @description List 4 Real-time Filter & Breakout Audit Logic
 * @status STRICTLY LOCKED - DO NOT MODIFY WITHOUT EXPLICIT AUTHORIZATION
 */

import { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { priceRegistry } from '../../services/priceRegistry';
import { usePersistedState } from '../../hooks/usePersistedState';
import { ScannerItem, List4Config, List3Config } from '../../components/Scanner/scannerTypes';
import { analyzeList4Momentum } from '../../services/rules/list4_momentum';
import { checkList3SignalPasses } from '../../services/rules/list3_structure';
import { Position } from '../../types';
import { normalizeSymbol, resolvePrice } from '../../services/symbolUtils';
import { fetchWithFallback } from '../../services/apiService';
import { saveState, saveStateDebounced } from '../../utils/persistence';
import { recordFlightActionThrottled } from '../../services/flightRecorder';
import { db, auth } from '../../firebase';
import { collection, addDoc } from 'firebase/firestore';
import { useAutoHistoryLogger } from './components/ScannerHistoryModal';
import { klineMultiTfStore } from '../../services/klineMultiTfStore';
import { klineDailyStore } from '../../services/klineDailyStore';
import { KLine } from '../../types';
import { getLatestEMA } from '../../services/indicators';
import { eventBus } from '../../core/EventBus';
import {
    resolveTriggerSourcesFromGroupedResult,
    resolveTriggerSourcesFromItem,
    resolveTriggerSourcesFromList3Result,
} from '../../services/triggerSourceUtils';

// Helper to get minutes from tf string
const getTfMinutes = (tf: string) => {
    const unit = tf.slice(-1);
    const val = parseInt(tf);
    if (unit === 'm') return val;
    if (unit === 'h') return val * 60;
    if (unit === 'd') return val * 1440;
    return 15;
};

const EXPIRED_SIGNAL_STORAGE_KEY = 'SCANNER_EXPIRED_SIGNAL_CACHE';
const EXPIRED_CACHE_TTL_MS = 12 * 60 * 60 * 1000; // 12小时内禁止同一结构死灰复燃

// 从 localStorage 恢复已过期/已平仓的信号黑名单
const getInitialExpiredSignalCache = (): Set<string> => {
  try {
    const raw = localStorage.getItem(EXPIRED_SIGNAL_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: Record<string, number> = JSON.parse(raw);
    const now = Date.now();
    const validKeys = Object.entries(parsed)
      .filter(([_, ts]) => typeof ts === 'number' && (now - ts < EXPIRED_CACHE_TTL_MS))
      .map(([k]) => k);
    return new Set(validKeys);
  } catch {
    return new Set();
  }
};

// 将过期/已平仓信号同步持久化到 localStorage
export const persistExpiredSignalKey = (key: string, cacheSet?: Set<string>) => {
  try {
    if (cacheSet) cacheSet.add(key);
    const raw = localStorage.getItem(EXPIRED_SIGNAL_STORAGE_KEY);
    const parsed: Record<string, number> = raw ? JSON.parse(raw) : {};
    const now = Date.now();
    parsed[key] = now;
    // 顺带清理超过 12 小时的旧记录
    Object.keys(parsed).forEach(k => {
      if (now - parsed[k] >= EXPIRED_CACHE_TTL_MS) {
        delete parsed[k];
      }
    });
    localStorage.setItem(EXPIRED_SIGNAL_STORAGE_KEY, JSON.stringify(parsed));
  } catch (_) {}
};

// 生成不依赖可变时间戳的“结构级唯一键”（币种-周期-方向）
export const getStructureLockKey = (symbol: string, tf: string = '15m', direction: string = 'LONG'): string => {
  const cleanSym = symbol.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  return `${cleanSym}-${tf}-${direction.toUpperCase()}`;
};

// 检查黑名单 Set 是否命中；未命中时从 localStorage 降级兜底读取校验，若找到则补入内存 Set
export const checkAndSyncExpiredSignalKey = (key: string, cacheSet: Set<string>): boolean => {
  if (cacheSet.has(key)) return true;
  try {
    const raw = localStorage.getItem(EXPIRED_SIGNAL_STORAGE_KEY);
    if (raw) {
      const parsed: Record<string, number> = JSON.parse(raw);
      const now = Date.now();
      const ts = parsed[key];
      if (typeof ts === 'number' && (now - ts < EXPIRED_CACHE_TTL_MS)) {
        cacheSet.add(key);
        return true;
      }
    }
  } catch (_) {}
  return false;
};

export const useMomentumAudit = (
    candidates: ScannerItem[], // Input from List 3 (Raw)
    initialConfig: List4Config,
    list3Config: List3Config | null, // Allow null type here
    realPrices: Record<string, number>, // Live Price Feed
    activePositions: Position[] = [], // Active positions
    onRemoveSignal?: (uniqueId: string) => void, // Callback to remove from List 3
    strategyId?: string,
    currentTime?: number // Virtual time for backtesting
) => {
    const suffix = strategyId ? `_${strategyId}` : '';
    const configKey = `SCANNER_LIST4_CONFIG${suffix}`;
    const resultsKey = `SCANNER_LIST4_RESULTS${suffix}`;
    const advFilterBlockTsKey = `SCANNER_LIST4_ADV_FILTER_BLOCK_TS${suffix}`;
    const fuseLatchKey = `SCANNER_LIST4_FUSE_LATCH${suffix}`;
    const expiredSignalsKey = `SCANNER_LIST4_EXPIRED_SIGNALS${suffix}`;

    const [config, setConfig] = usePersistedState<List4Config>(configKey, initialConfig);
    const [list4, setList4] = useState<ScannerItem[]>(() => {
        try {
            const saved = localStorage.getItem(resultsKey);
            if (saved) {
                const parsed = JSON.parse(saved);
                return Array.isArray(parsed) ? parsed : [];
            }
        } catch (e) {}
        return [];
    });
    
    // --- REFS ---
    const realPricesRef = useRef(realPrices);
    const candidatesRef = useRef(candidates);
    const configRef = useRef(config);
    const list3ConfigRef = useRef(list3Config);
    const activePositionsRef = useRef(activePositions);
    const onRemoveSignalRef = useRef(onRemoveSignal);
    const currentTimeRef = useRef(currentTime);
    const lastRunRef = useRef(0);

    // Cache for retention logic
    const invalidSignalCacheRef = useRef<Map<string, number>>(new Map());
    const dormantSignalCacheRef = useRef<Map<string, number>>(new Map());
    const tradedSignalCacheRef = useRef<Map<string, number>>(new Map());
    const triggeredSignalCacheRef = useRef<Map<string, number>>(new Map());
    const fuseBlockedSignalCacheRef = useRef<Map<string, number>>(new Map());
    const advancedFilterBlockedSignalCacheRef = useRef<Map<string, number>>(new Map(
        (() => {
            try {
                const saved = localStorage.getItem(advFilterBlockTsKey);
                if (saved) {
                    const parsed = JSON.parse(saved);
                    return Array.isArray(parsed) ? parsed.map((i: any) => [i.key, i.value]) : [];
                }
            } catch (e) {}
            return [];
        })()
    ));
    const fuseAuditLatchRef = useRef<Map<string, { blocked: boolean, reason: string, details?: any }>>(new Map(
        (() => {
            try {
                const saved = localStorage.getItem(fuseLatchKey);
                if (saved) {
                    const parsed = JSON.parse(saved);
                    return Array.isArray(parsed) ? parsed.map((i: any) => [i.key, i.value]) : [];
                }
            } catch (e) {}
            return [];
        })()
    ));
    const expiredSignalCacheRef = useRef<Set<string>>(getInitialExpiredSignalCache());

    // 🔒 [列表4独立常驻候选记忆池] 杜绝上游一帧刷新或重算导致列表中处于等待的币突然“闪退”
    const list4CacheRef = useRef<Map<string, ScannerItem>>(new Map(
        (() => {
            try {
                const saved = localStorage.getItem(resultsKey);
                if (saved) {
                    const parsed = JSON.parse(saved);
                    if (Array.isArray(parsed)) {
                        const entries: [string, ScannerItem][] = [];
                        const seen = new Set<string>();
                        for (const item of parsed) {
                            if (!item || !item.symbol) continue;
                            const normKey = `${normalizeSymbol(item.symbol)}-${item.tf}-${item.direction}`;
                            if (!seen.has(normKey)) {
                                seen.add(normKey);
                                entries.push([normKey, item]);
                            }
                        }
                        return entries;
                    }
                }
            } catch (e) {}
            return [];
        })()
    ));

    // 🔒 [独立 K 线高保真收盘价/开盘价缓存通道] 列表 4 独立直连币安抓取对应周期真实已收盘 K 线
    const list4KlinesCacheRef = useRef<Map<string, { closes: number[], opens?: number[], timestamp: number }>>(new Map());
    const activeFetchingKeysRef = useRef<Set<string>>(new Set());

    const fetchList4Klines = useCallback(async (symbol: string, tf: string) => {
        const cleanSym = normalizeSymbol(symbol);
        const key = `${cleanSym}-${tf}`;
        const now = Date.now();

        // ⚡ [0-MS RING BUFFER QUERY]: Check global multi-TF ring buffer & Central Bus Shortlist Store
        const persistentKlines = klineMultiTfStore.getKlinesSync(cleanSym, tf, 20) ||
                                 klineDailyStore.getShortlistKlineSync(cleanSym, tf, 20) ||
                                 (tf === '1d' ? klineDailyStore.getCachedKlinesSync(cleanSym, 30) : null);
        if (persistentKlines && persistentKlines.length >= 20) {
            const allCloses = persistentKlines.map((k: any) => typeof k.close === 'number' ? k.close : parseFloat(k[4]) || 0).filter((v: any) => !isNaN(v) && v > 0);
            const allOpens = persistentKlines.map((k: any) => typeof k.open === 'number' ? k.open : parseFloat(k[1]) || 0).filter((v: any) => !isNaN(v) && v > 0);
            const priorCloses = allCloses.length > 1 ? allCloses.slice(0, -1) : allCloses;
            const priorOpens = allOpens.length > 1 ? allOpens.slice(0, -1) : allOpens;
            list4KlinesCacheRef.current.set(key, { closes: priorCloses, opens: priorOpens, timestamp: Date.now() });
            return priorCloses;
        }

        const cached = list4KlinesCacheRef.current.get(key);
        if (cached && now - cached.timestamp < 10000) {
            return cached.closes;
        }
        if (activeFetchingKeysRef.current.has(key)) {
            return cached?.closes || [];
        }
        activeFetchingKeysRef.current.add(key);
        try {
            const safeSym = cleanSym.endsWith('USDT') ? cleanSym : `${cleanSym}USDT`;
            const url = `https://fapi.binance.com/fapi/v1/klines?symbol=${safeSym}&interval=${tf}&limit=60&_t=${now}`;
            const res = await fetchWithFallback(url, { cache: 'no-store' }, (d) => Array.isArray(d));
            if (res.ok) {
                const raw = await res.json();
                if (Array.isArray(raw) && raw.length > 0) {
                    const klines: KLine[] = raw.map((k: any) => ({
                        time: Number(k[0]),
                        open: parseFloat(k[1]),
                        high: parseFloat(k[2]),
                        low: parseFloat(k[3]),
                        close: parseFloat(k[4]),
                        volume: parseFloat(k[5]),
                    }));
                    klineMultiTfStore.saveKlines(safeSym, tf, klines);

                    const allCloses = raw.map((k: any) => parseFloat(k[4]) || 0).filter((v: number) => !isNaN(v) && v > 0);
                    const allOpens = raw.map((k: any) => parseFloat(k[1]) || 0).filter((v: number) => !isNaN(v) && v > 0);
                    // 仅提取已收盘的前序K线切片（剔除正在形成的最后一根）
                    const priorCloses = allCloses.length > 1 ? allCloses.slice(0, -1) : allCloses;
                    const priorOpens = allOpens.length > 1 ? allOpens.slice(0, -1) : allOpens;
                    list4KlinesCacheRef.current.set(key, { closes: priorCloses, opens: priorOpens, timestamp: Date.now() });
                    // 异步拿到最新K线后立即重新计算列表4动能，秒级解锁
                    runMomentumAnalysis.current();
                    return priorCloses;
                }
            }
        } catch (e) {
            // silent fallback
        } finally {
            activeFetchingKeysRef.current.delete(key);
        }
        return cached?.closes || [];
    }, []);

    // Keep refs synced
    configRef.current = config;
    useEffect(() => { realPricesRef.current = realPrices; }, [realPrices]);
    useEffect(() => { candidatesRef.current = candidates; }, [candidates]);
    useEffect(() => { 
        configRef.current = config; 
        fuseAuditLatchRef.current.clear();
        fuseBlockedSignalCacheRef.current.clear();
        list4CacheRef.current.forEach((cached) => {
            cached.fuseBlocked = false;
            cached.fuseReason = '';
            cached.fuseDetails = undefined;
            cached.fuseLatched = false;
            delete cached.fuseEnteredAt;
            delete cached.fuseCountdownMs;
        });
        recordFlightActionThrottled('LIST4_FUSE_CONFIG', {
            enableAntiChase: config?.enableAntiChase === true,
            enable1440Fuse: config?.enable1440Fuse === true,
            enableThrust: config?.enableThrust === true,
            enableAutoDirGuard: config?.enableAutoDirGuard === true,
        }, 3000);
        try { localStorage.removeItem(fuseLatchKey); } catch (_) {}
        saveState(configKey, config);
        if (!strategyId || strategyId === 'strat-1') {
            saveState('SCANNER_LIST4_CONFIG', config);
        }
    }, [config, configKey, fuseLatchKey, strategyId]);

    // 🔄 [列表4与列表3自动开仓开关已解除强制联动，支持完全独立自主控制]
    useEffect(() => { list3ConfigRef.current = list3Config; }, [list3Config]);
    useEffect(() => { activePositionsRef.current = activePositions; }, [activePositions]);
    useEffect(() => { onRemoveSignalRef.current = onRemoveSignal; }, [onRemoveSignal]);
    useEffect(() => { currentTimeRef.current = currentTime; }, [currentTime]);
    const list4Ref = useRef(list4);
    useEffect(() => { list4Ref.current = list4; }, [list4]);

    // Track active List 4 signals and automatically log them to history
    useAutoHistoryLogger('LIST4', list4, activePositions);

    // --- CORE LOGIC: Analysis ---
    // Using refs for core logic to ensure stability and avoid re-renders
    const runMomentumAnalysis = useRef(() => {
        const isLive = currentTimeRef.current === undefined;
        const livePrices = isLive ? priceRegistry.getAllPrices() : {};
        const currentPrices = isLive && Object.keys(livePrices).length > 0 ? livePrices : realPricesRef.current;
        const currentCandidates = candidatesRef.current;
        const currentConfig = configRef.current;
        const currentPositions = activePositionsRef.current;
        const now = currentTimeRef.current ?? Date.now();

        const thresholdsEnabled = currentConfig.enableThresholds === true;
        const antiChaseEnabled = currentConfig.enableAntiChase === true;
        const fuse1440Enabled = currentConfig.enable1440Fuse === true;
        const isAnyFuseEnabled = !!(antiChaseEnabled || currentConfig.enableThrust === true || currentConfig.enableAutoDirGuard === true || currentConfig.enableAdvancedFilter === true || fuse1440Enabled);
        const canKeepCachedFuse = (blocked?: boolean, reason?: string) => {
            if (!isAnyFuseEnabled || !blocked) return false;
            const r = reason || '';
            if (!antiChaseEnabled && (r.includes('追高') || r.includes('追跌'))) return false;
            if (!thresholdsEnabled && r.includes('偏离过大')) return false;
            if (!fuse1440Enabled && (r.includes('1440M') || r.includes('1440分钟'))) return false;
            return true;
        };

        // 🔒 [上游淘汰联动同步]: 收集上游列表3当前放行的合法 uniqueId
        const validIncomingIds = new Set<string>();
        currentCandidates.forEach(item => {
            if (item.list3Results && item.list3Results.length > 0) {
                item.list3Results.forEach(res => {
                    const isLatched = currentConfig.enableThresholds === false ||
                                      res.latched === true || 
                                      (list3Config ? checkList3SignalPasses(res, list3Config) : true) ||
                                      true;
                    if (isLatched) {
                        const cleanSym = normalizeSymbol(item.symbol);
                        validIncomingIds.add(`${cleanSym}-${res.tf}-${res.direction}`);
                    }
                });
            } else if (item.groupedResults && item.groupedResults.length > 0) {
                item.groupedResults.forEach(gr => {
                    const cleanSym = normalizeSymbol(item.symbol);
                    validIncomingIds.add(`${cleanSym}-${gr.tf}-${gr.direction}`);
                });
            } else if (item.tf && item.direction) {
                const cleanSym = normalizeSymbol(item.symbol);
                validIncomingIds.add(`${cleanSym}-${item.tf}-${item.direction}`);
            }
        });

        // 仅在当前有上游候选流入且已放行时剔除已被上游物理清空的数据，避免界面抖动或全清
        if (currentCandidates.length > 0 && validIncomingIds.size > 0) {
            for (const key of Array.from(list4CacheRef.current.keys())) {
                if (!validIncomingIds.has(key)) {
                    list4CacheRef.current.delete(key);
                }
            }
        }

        // 1. Maintain & Ingest Candidates into list4CacheRef
        currentCandidates.forEach(item => {
            // 1. 如果源数据本身已被标记为已消费（_consumed），直接跳过，绝不重新计算为 TRIGGERED
            if ((item as any)._consumed || item.momentum?.status === 'CONSUMED') {
                return;
            }

            const livePrice = resolvePrice(item.symbol, currentPrices, item.price);

            if (item.list3Results && item.list3Results.length > 0) {
                item.list3Results.forEach(res => {
                    // 🎯 列表3放行信号全量进入列表4候选池：只要位于 list3Results 中即视为合法放行流入
                    const isLatched = currentConfig.enableThresholds === false ||
                                      res.latched === true || 
                                      (list3Config ? checkList3SignalPasses(res, list3Config) : true) ||
                                      true;
                    if (!isLatched) return;
                    
                    const cleanSym = normalizeSymbol(item.symbol);
                    const uniqueId = `${cleanSym}-${res.tf}-${res.direction}`;
                    const structKey = getStructureLockKey(cleanSym, res.tf || '15m', res.direction || 'LONG');
                    
                    // 🔒 防复开保护：不再因上游候选扫描而误删 expiredSignalCacheRef，防止已平仓/已出场的信号被重新恢复引发复开
                    if (currentConfig.enableThresholds === false) {
                        expiredSignalCacheRef.current.delete(uniqueId);
                        expiredSignalCacheRef.current.delete(structKey);
                        fuseAuditLatchRef.current.delete(uniqueId);
                        fuseBlockedSignalCacheRef.current.delete(uniqueId);
                    } else {
                        // 2. 同时拦截 uniqueId 与 结构级 structKey（包含从 localStorage 降级兜底读盘）
                        if (
                            checkAndSyncExpiredSignalKey(uniqueId, expiredSignalCacheRef.current) ||
                            checkAndSyncExpiredSignalKey(structKey, expiredSignalCacheRef.current)
                        ) {
                            return; // 彻底阻断已平仓/已过期信号借由重启轮询“死灰复燃”
                        }
                    }
                    
                    const klineKey = `${cleanSym}-${res.tf}`;

                    // 🎯 列表4独立K线补全：确保 recentCloses 100% 存在且为该周期真实已收盘K线
                    let resolvedCloses = res.structure?.recentCloses;
                    if (!resolvedCloses || resolvedCloses.length === 0) {
                        const cachedObj = list4KlinesCacheRef.current.get(klineKey);
                        if (cachedObj && cachedObj.closes.length > 0) {
                            resolvedCloses = cachedObj.closes;
                        } else {
                            fetchList4Klines(item.symbol, res.tf);
                        }
                    } else {
                        list4KlinesCacheRef.current.set(klineKey, { closes: resolvedCloses, timestamp: Date.now() });
                    }

                    let structureEnriched = res.structure ? {
                        ...res.structure,
                        recentCloses: resolvedCloses || []
                    } : res.structure;

                    if (structureEnriched) {
                        let dynamicLag = structureEnriched.lag;
                        if (structureEnriched.signalTime && structureEnriched.signalTime > 0) {
                            const sigMs = structureEnriched.signalTime > 1e11 ? structureEnriched.signalTime : structureEnriched.signalTime * 1000;
                            const tfMs = getTfMinutes(res.tf || '15m') * 60 * 1000;
                            if (tfMs > 0) {
                                dynamicLag = Math.max(structureEnriched.lag || 0, (now - sigMs) / tfMs);
                            }
                        }

                        if (resolvedCloses && resolvedCloses.length >= 30) {
                            const dynamicEma10 = getLatestEMA(resolvedCloses, 10);
                            const dynamicEma20 = getLatestEMA(resolvedCloses, 20);
                            const dynamicEma30 = getLatestEMA(resolvedCloses, 30);
                            const dynamicEma40 = resolvedCloses.length >= 40 ? getLatestEMA(resolvedCloses, 40) : structureEnriched.ema40;
                            const dynamicEma80 = resolvedCloses.length >= 80 ? getLatestEMA(resolvedCloses, 80) : structureEnriched.ema80;

                            structureEnriched = {
                                ...structureEnriched,
                                ema10: dynamicEma10 || structureEnriched.ema10,
                                ema20: dynamicEma20 || structureEnriched.ema20,
                                ema30: dynamicEma30 || structureEnriched.ema30,
                                ema40: dynamicEma40,
                                ema80: dynamicEma80,
                                lag: dynamicLag
                            };
                        } else {
                            structureEnriched = {
                                ...structureEnriched,
                                lag: dynamicLag
                            };
                        }
                    }
                    
                    const tfSources = resolveTriggerSourcesFromList3Result(res, item);
                    if (tfSources.length > 0 && structureEnriched) {
                        structureEnriched = {
                            ...structureEnriched,
                            triggerSources: tfSources,
                        };
                    }

                    const latchedAudit = fuseAuditLatchRef.current.get(uniqueId);
                    const existing = list4CacheRef.current.get(uniqueId);
                    const inheritedBlocked = existing?.fuseBlocked ?? latchedAudit?.blocked ?? false;
                    const inheritedReason = existing?.fuseReason ?? latchedAudit?.reason ?? '';
                    const allowInherited = canKeepCachedFuse(inheritedBlocked, inheritedReason);

                    list4CacheRef.current.set(uniqueId, {
                        ...item,
                        price: livePrice,
                        direction: res.direction,
                        tf: res.tf,
                        lag: structureEnriched?.lag ?? item.lag,
                        structure: structureEnriched,
                        triggerSources: tfSources.length > 0 ? tfSources : existing?.triggerSources,
                        historyExtremes: item.historyExtremes,
                        fuseBlocked: allowInherited,
                        fuseReason: allowInherited ? inheritedReason : '',
                        fuseDetails: allowInherited ? (existing?.fuseDetails ?? latchedAudit?.details) : undefined,
                        fuseLatched: allowInherited ? (latchedAudit?.blocked || false) : false
                    });
                });
            } else if (item.groupedResults && item.groupedResults.length > 0) {
                item.groupedResults.forEach((gr: any) => {
                    const cleanSym = normalizeSymbol(item.symbol);
                    const grTf = gr.tf || '15m';
                    const grDir = gr.direction || 'LONG';
                    const uniqueId = `${cleanSym}-${grTf}-${grDir}`;
                    
                    const structKey = getStructureLockKey(cleanSym, grTf, grDir);
                    if (currentConfig.enableThresholds === false) {
                        expiredSignalCacheRef.current.delete(uniqueId);
                        expiredSignalCacheRef.current.delete(structKey);
                        fuseAuditLatchRef.current.delete(uniqueId);
                        fuseBlockedSignalCacheRef.current.delete(uniqueId);
                    } else {
                        if (
                            checkAndSyncExpiredSignalKey(uniqueId, expiredSignalCacheRef.current) ||
                            checkAndSyncExpiredSignalKey(structKey, expiredSignalCacheRef.current)
                        ) {
                            return;
                        }
                    }
                    
                    const existing = list4CacheRef.current.get(uniqueId);
                    const grSources = resolveTriggerSourcesFromGroupedResult(gr);
                    const finalSources = grSources.length > 0
                        ? grSources
                        : resolveTriggerSourcesFromItem(item, grTf, grDir);
                    const grAllowInherited = canKeepCachedFuse(existing?.fuseBlocked, existing?.fuseReason);
                    list4CacheRef.current.set(uniqueId, {
                        ...item,
                        price: livePrice,
                        direction: grDir,
                        tf: grTf,
                        structure: item.structure
                            ? { ...item.structure, triggerSources: finalSources.length > 0 ? finalSources : item.structure.triggerSources }
                            : item.structure,
                        triggerSources: finalSources.length > 0 ? finalSources : existing?.triggerSources,
                        historyExtremes: item.historyExtremes,
                        fuseBlocked: grAllowInherited,
                        fuseReason: grAllowInherited ? (existing?.fuseReason ?? '') : '',
                        fuseLatched: false
                    });
                });
            } else if (item.tf && item.direction) {
                const cleanSym = normalizeSymbol(item.symbol);
                const uniqueId = `${cleanSym}-${item.tf}-${item.direction}`;
                const structKey = getStructureLockKey(cleanSym, item.tf, item.direction);
                
                if (currentConfig.enableThresholds === false) {
                    expiredSignalCacheRef.current.delete(uniqueId);
                    expiredSignalCacheRef.current.delete(structKey);
                    fuseAuditLatchRef.current.delete(uniqueId);
                    fuseBlockedSignalCacheRef.current.delete(uniqueId);
                } else {
                    if (
                        checkAndSyncExpiredSignalKey(uniqueId, expiredSignalCacheRef.current) ||
                        checkAndSyncExpiredSignalKey(structKey, expiredSignalCacheRef.current)
                    ) {
                        return;
                    }
                }
                
                const itemSources = resolveTriggerSourcesFromItem(item, item.tf, item.direction);
                const itemAllowInherited = canKeepCachedFuse(item.fuseBlocked || item.fuseLatched, item.fuseReason);
                list4CacheRef.current.set(uniqueId, {
                    ...item,
                    price: livePrice,
                    direction: item.direction,
                    tf: item.tf,
                    structure: item.structure
                        ? { ...item.structure, triggerSources: itemSources.length > 0 ? itemSources : item.structure.triggerSources }
                        : item.structure,
                    triggerSources: itemSources.length > 0 ? itemSources : item.triggerSources,
                    historyExtremes: item.historyExtremes,
                    fuseBlocked: itemAllowInherited,
                    fuseReason: itemAllowInherited ? (item.fuseReason || '') : '',
                    fuseLatched: itemAllowInherited ? (item.fuseLatched || false) : false
                });
            }
        });

        // 🔄 更新常驻池中所有标的实时最新价格与动态 EMA 均线以及实时 Lag
        list4CacheRef.current.forEach((cachedItem) => {
            cachedItem.price = resolvePrice(cachedItem.symbol, currentPrices, cachedItem.price);
            if (cachedItem.structure && cachedItem.tf) {
                const kKey = `${normalizeSymbol(cachedItem.symbol)}-${cachedItem.tf}`;
                const cachedKlines = list4KlinesCacheRef.current.get(kKey);
                const closes = cachedKlines?.closes || cachedItem.structure.recentCloses;
                
                // 1. 动态 Lag 计算：无论 K 线 closes 是否已抓取，结合真实流逝时间自增
                const signalTime = cachedItem.structure.signalTime || 0;
                const sigMs = signalTime > 1e11 ? signalTime : signalTime * 1000;
                const tfMinutes = getTfMinutes(cachedItem.tf || '15m');
                const realTimeLag = (sigMs > 0 && tfMinutes > 0)
                    ? (now - sigMs) / (tfMinutes * 60 * 1000)
                    : (cachedItem.structure.lag || 0);
                const dynLag = Math.max(cachedItem.structure.lag || 0, cachedItem.lag || 0, realTimeLag);

                if (closes && closes.length >= 30) {
                    const dyn10 = getLatestEMA(closes, 10);
                    const dyn20 = getLatestEMA(closes, 20);
                    const dyn30 = getLatestEMA(closes, 30);
                    const dyn40 = closes.length >= 40 ? getLatestEMA(closes, 40) : cachedItem.structure.ema40;
                    const dyn80 = closes.length >= 80 ? getLatestEMA(closes, 80) : cachedItem.structure.ema80;

                    cachedItem.structure = {
                        ...cachedItem.structure,
                        recentCloses: closes,
                        ema10: dyn10 || cachedItem.structure.ema10,
                        ema20: dyn20 || cachedItem.structure.ema20,
                        ema30: dyn30 || cachedItem.structure.ema30,
                        ema40: dyn40,
                        ema80: dyn80,
                        lag: dynLag
                    };
                    cachedItem.lag = dynLag;
                } else {
                    cachedItem.structure = {
                        ...cachedItem.structure,
                        lag: dynLag
                    };
                    cachedItem.lag = dynLag;
                    if (!cachedKlines || Date.now() - cachedKlines.timestamp > 15000) {
                        fetchList4Klines(cachedItem.symbol, cachedItem.tf);
                    }
                }
            }
        });

        const flatCandidates = Array.from(list4CacheRef.current.values());
        if (flatCandidates.length > 0) {
            recordFlightActionThrottled('KLINE_CALC_START', { source: 'useMomentumAudit', count: flatCandidates.length }, 30000);
        }

        // 2. Run Momentum Math
        const analyzedItems = analyzeList4Momentum(flatCandidates, currentConfig);

        // 3. Apply Removal Logic
        const finalItems: ScannerItem[] = [];
        const seenFinalKeys = new Set<string>();
        
        const safeRemoveSignal = (uniqueId: string) => {
            queueMicrotask(() => {
                onRemoveSignalRef.current?.(uniqueId);
            });
        };

        analyzedItems.forEach(item => {
            const cleanSym = normalizeSymbol(item.symbol);
            const uniqueId = `${cleanSym}-${item.tf}-${item.direction}`;
            const structKey = getStructureLockKey(cleanSym, item.tf || '15m', item.direction || 'LONG');
            
            // If already permanently expired, skip (unless enableThresholds is OFF, in which case we clear cache and allow passthrough)
            if (
                checkAndSyncExpiredSignalKey(uniqueId, expiredSignalCacheRef.current) ||
                checkAndSyncExpiredSignalKey(structKey, expiredSignalCacheRef.current)
            ) {
                if (currentConfig.enableThresholds === false) {
                    expiredSignalCacheRef.current.delete(uniqueId);
                    expiredSignalCacheRef.current.delete(structKey);
                } else {
                    list4CacheRef.current.delete(uniqueId);
                    return;
                }
            }
            
            let shouldKeep = true;
            const tfMinutes = getTfMinutes(item.tf || '15m');
            
            // Check "Structure Broken" (INVALID) - 均线瓦解与偏离过大拦截
            // 🎯 核心铁律：破中轴且EMA10穿越EMA30、达到寿命根数、或突破偏离过大超出上限，当机立断直接彻底清除！
            if (item.momentum?.status === 'INVALID') {
                const reason = item.momentum.invalidReason || '';
                const isOverDeviatedInvalid = thresholdsEnabled && reason.includes('突破偏离过大');
                const isTerminalClear = currentConfig.enableThresholds !== false && (
                                        reason.includes('中轴防守瓦解') || 
                                        reason.includes('信号寿命耗尽') || 
                                        reason.includes('彻底清除') || 
                                        isOverDeviatedInvalid);

                if (isTerminalClear) {
                    shouldKeep = false;
                    item.removalReason = reason || '中轴防守瓦解或突破偏离过大彻底清除';
                    expiredSignalCacheRef.current.add(uniqueId);
                    saveStateDebounced(expiredSignalsKey, Array.from(expiredSignalCacheRef.current), 1500, 1000);
                    list4CacheRef.current.delete(uniqueId);
                    safeRemoveSignal(uniqueId);
                    logToHistory(item, item.removalReason);

                    // 🔒 联动清除与本轮终结：若属于突破偏离过大拦截，向全域广播联动清除与周期锁定指令
                    if (isOverDeviatedInvalid) {
                        recordFlightActionThrottled(`LIST4_OVERDEVIATED_BLOCK_${uniqueId}`, {
                            symbol: item.symbol,
                            tf: item.tf,
                            direction: item.direction,
                            enableThresholds: thresholdsEnabled,
                            reason,
                        }, 15000);
                        const sigTime = item.structure?.signalTime || item.structure?.timestamp || 0;
                        eventBus.emit('SIGNAL_OVERDEVIATED_PURGE', {
                            symbol: item.symbol,
                            cleanSym,
                            tf: item.tf,
                            direction: item.direction,
                            signalTime: sigTime,
                            uniqueId
                        });
                    }

                    return; // 立即剔除，绝不存入 finalItems
                } else {
                    item.fuseBlocked = true;
                    item.fuseReason = reason;
                }
            }

            // Check "Dormant Retention" (DORMANT) - 破中轴进入保留期，限制最大寿命K线根数 (默认20根)
            if (item.momentum?.status === 'DORMANT' && !item.fuseBlocked) {
                if (!dormantSignalCacheRef.current.has(uniqueId)) {
                    dormantSignalCacheRef.current.set(uniqueId, now);
                }

                const maxCandles = currentConfig.dormantRetentionCandles ?? 20;
                if (maxCandles > 0) {
                    const enterDormantTime = dormantSignalCacheRef.current.get(uniqueId) || now;
                    const elapsedMs = now - enterDormantTime;
                    const maxMs = maxCandles * tfMinutes * 60 * 1000;

                    if (elapsedMs >= maxMs) {
                        expiredSignalCacheRef.current.add(uniqueId);
                        saveStateDebounced(expiredSignalsKey, Array.from(expiredSignalCacheRef.current), 1500, 1000);
                        shouldKeep = false;
                        item.removalReason = `破中轴休眠超期彻底清除 [已休眠 ${Math.round(elapsedMs / (tfMinutes * 60 * 1000))} / ${maxCandles} 根K线]`;
                        list4CacheRef.current.delete(uniqueId);
                        safeRemoveSignal(uniqueId);
                        logToHistory(item, item.removalReason);
                        return;
                    }
                }
            } else {
                // When signal is REVIVED, PENDING, or TRIGGERED, clear dormant timer
                dormantSignalCacheRef.current.delete(uniqueId);
            }
            
            // Check "Triggered" (TRIGGERED)
            if (item.momentum?.status === 'TRIGGERED' && !item.fuseBlocked) {
                if (!triggeredSignalCacheRef.current.has(uniqueId)) {
                    triggeredSignalCacheRef.current.set(uniqueId, now);
                }
                
                if (currentConfig.removeTriggeredMinutes && currentConfig.removeTriggeredMinutes > 0) {
                    const triggeredTime = triggeredSignalCacheRef.current.get(uniqueId) || now;
                    const elapsedMs = now - triggeredTime;
                    const maxMs = currentConfig.removeTriggeredMinutes * 60 * 1000;
                    
                    if (elapsedMs >= maxMs) {
                        expiredSignalCacheRef.current.add(uniqueId);
                        saveStateDebounced(expiredSignalsKey, Array.from(expiredSignalCacheRef.current), 1500, 1000);
                        shouldKeep = false;
                        item.removalReason = `由列表4触发后超时规则删除 [已持续: ${Math.round(elapsedMs / 60000)}分钟]`;
                        list4CacheRef.current.delete(uniqueId);
                        safeRemoveSignal(uniqueId);
                        return;
                    }
                }
            } else {
                triggeredSignalCacheRef.current.delete(uniqueId);
            }

            // Check "Fuse Blocked" (fuseBlocked) - 包含防追高熔断、动态方向锁、高级过滤、偏离熔断等所有规则拦截
            if (isAnyFuseEnabled && item.fuseBlocked) {
                if (!fuseBlockedSignalCacheRef.current.has(uniqueId)) {
                    fuseBlockedSignalCacheRef.current.set(uniqueId, now);
                }
                const enterFuseTime = fuseBlockedSignalCacheRef.current.get(uniqueId) || now;
                const elapsedMs = now - enterFuseTime;
                
                // 用户配置的熔断拦截清除分钟数，默认15分钟
                const fuseMinutes = (currentConfig.removeFuseMinutes && currentConfig.removeFuseMinutes > 0)
                    ? currentConfig.removeFuseMinutes
                    : 15;
                const maxMs = fuseMinutes * 60 * 1000;
                
                item.fuseEnteredAt = enterFuseTime;
                item.fuseTotalMs = maxMs;
                item.fuseCountdownMs = Math.max(0, maxMs - elapsedMs);

                // Latch into fuseAuditLatchRef & update memory cache so fuseDetails persists across cycles
                fuseAuditLatchRef.current.set(uniqueId, { 
                    blocked: true, 
                    reason: item.fuseReason || '',
                    details: item.fuseDetails
                });
                const cachedItem = list4CacheRef.current.get(uniqueId);
                if (cachedItem) {
                    cachedItem.fuseBlocked = true;
                    cachedItem.fuseReason = item.fuseReason;
                    cachedItem.fuseDetails = item.fuseDetails;
                }

                if (elapsedMs >= maxMs) {
                    expiredSignalCacheRef.current.add(uniqueId);
                    saveStateDebounced(expiredSignalsKey, Array.from(expiredSignalCacheRef.current), 1500, 1000);
                    shouldKeep = false;
                    item.removalReason = item.fuseReason || `由列表4防追高/方向锁/高级过滤规则超时清除 [已持续: ${Math.round(elapsedMs / 60000)}分钟]`;
                    
                    // Clear from latch to be safe
                    fuseAuditLatchRef.current.delete(uniqueId);
                    fuseBlockedSignalCacheRef.current.delete(uniqueId);
                    list4CacheRef.current.delete(uniqueId);
                    
                    // Remove from upstream List 3 structure audit and cache (联动清除列表3与列表2)
                    safeRemoveSignal(uniqueId);
                    
                    // Background log to history
                    logToHistory(item, item.removalReason);
                    return;
                } else {
                    // 🎯 在倒计时未结束前，绝对保留在列表4中，由前端展示为浅黄色并提示倒计时！绝不瞬时闪退！
                    shouldKeep = true;
                }
            } else {
                fuseBlockedSignalCacheRef.current.delete(uniqueId);
                advancedFilterBlockedSignalCacheRef.current.delete(uniqueId);
            }

            // Check "Position Opened" (TRADED) - 🎯 核心铁律：一旦开仓建立仓位，立即彻底清除！同时三级联动彻底清除列表3与列表2的数据！
            const normItemSym = normalizeSymbol(item.symbol);
            const hasPosition = currentPositions.some(p => normalizeSymbol(p.symbol) === normItemSym && p.side === item.direction);
            if (hasPosition) {
                shouldKeep = false;
                item.removalReason = `满足动能突破开仓成功，已建立仓位，立即彻底清除 [已联动移出列表4、3、2]`;
                expiredSignalCacheRef.current.add(uniqueId);
                saveStateDebounced(expiredSignalsKey, Array.from(expiredSignalCacheRef.current), 1500, 1000);
                tradedSignalCacheRef.current.delete(uniqueId);
                list4CacheRef.current.delete(uniqueId);
                safeRemoveSignal(uniqueId);
                logToHistory(item, item.removalReason);
                return; // 零延迟立即移出，绝不存入 finalItems
            } else {
                // Reset if position is closed
                tradedSignalCacheRef.current.delete(uniqueId);
            }
            
            if (shouldKeep) {
                if (!seenFinalKeys.has(uniqueId)) {
                    seenFinalKeys.add(uniqueId);
                    finalItems.push(item);
                }
            } else {
                list4CacheRef.current.delete(uniqueId);
            }
        });

        // Clean up caches for items that are no longer in the pipeline
        const currentIds = new Set(analyzedItems.map(item => `${normalizeSymbol(item.symbol)}-${item.tf}-${item.direction}`));
        for (const key of invalidSignalCacheRef.current.keys()) {
            if (!currentIds.has(key)) invalidSignalCacheRef.current.delete(key);
        }
        for (const key of dormantSignalCacheRef.current.keys()) {
            if (!currentIds.has(key)) dormantSignalCacheRef.current.delete(key);
        }
        for (const key of tradedSignalCacheRef.current.keys()) {
            if (!currentIds.has(key)) tradedSignalCacheRef.current.delete(key);
        }
        for (const key of triggeredSignalCacheRef.current.keys()) {
            if (!currentIds.has(key)) triggeredSignalCacheRef.current.delete(key);
        }
        for (const key of fuseBlockedSignalCacheRef.current.keys()) {
            if (!currentIds.has(key)) fuseBlockedSignalCacheRef.current.delete(key);
        }
        for (const key of expiredSignalCacheRef.current.keys()) {
            if (!currentIds.has(key)) expiredSignalCacheRef.current.delete(key);
        }

        // 4. Update State
        const prevList = list4Ref.current;
        const sameLength = prevList.length === finalItems.length;
        
        let shouldUpdateState = !sameLength;
        if (!shouldUpdateState) {
            for (let i = 0; i < finalItems.length; i++) {
                const prev = prevList[i];
                const next = finalItems[i];
                if (
                    `${normalizeSymbol(prev.symbol)}-${prev.tf}-${prev.direction}` !== `${normalizeSymbol(next.symbol)}-${next.tf}-${next.direction}` ||
                    prev.price !== next.price ||
                    prev.momentum?.status !== next.momentum?.status ||
                    prev.momentum?.entryTrigger !== next.momentum?.entryTrigger ||
                    prev.momentum?.midPoint !== next.momentum?.midPoint ||
                    prev.fuseBlocked !== next.fuseBlocked ||
                    prev.fuseReason !== next.fuseReason ||
                    JSON.stringify(prev.fuseDetails) !== JSON.stringify(next.fuseDetails) ||
                    prev.isTraded !== next.isTraded ||
                    prev.fuseEnteredAt !== next.fuseEnteredAt ||
                    prev.tradedAt !== next.tradedAt
                ) {
                    shouldUpdateState = true;
                    break;
                }
            }
        }

        if (shouldUpdateState) {
            setList4(finalItems);
        }

        // Persistence (every 10s, debounced idle write)
        const persistenceKey = 'SCANNER_LIST4_PERSIST_TS';
        const lastPersist = Number(sessionStorage.getItem(persistenceKey) || 0);
        if (now - lastPersist > 10000) {
            saveStateDebounced(resultsKey, finalItems, 1500, 100);
            saveStateDebounced(fuseLatchKey, Array.from(fuseAuditLatchRef.current.entries()).map(([key, value]) => ({ key, value })), 1500, 500);
            saveStateDebounced(advFilterBlockTsKey, Array.from(advancedFilterBlockedSignalCacheRef.current.entries()).map(([key, value]) => ({ key, value })), 1500, 1000);
            saveStateDebounced(expiredSignalsKey, Array.from(expiredSignalCacheRef.current), 1500, 1000);
            sessionStorage.setItem(persistenceKey, now.toString());
        }
    });
    // Run analysis synchronously and immediately for millisecond-level execution speed
    const runAnalysisSync = useCallback(() => {
        const selectedId = typeof window !== 'undefined' ? localStorage.getItem('SCANNER_SELECTED_STRATEGY_ID') : '';
        const isBg = strategyId && selectedId ? strategyId !== selectedId : false;
        if (isBg) {
            const now = Date.now();
            if (now - lastRunRef.current < 5000) {
                return;
            }
            lastRunRef.current = now;
        }
        runMomentumAnalysis.current();
    }, [strategyId]);

    const candidatesKey = useMemo(() => {
        return (candidates || []).map(c => `${c.symbol}_${c.direction}_${c.tf}_${c.enterList4Time || c.lastUpdated || c.structure?.signalTime || 0}`).join('|');
    }, [candidates]);

    const serializedConfigKey = useMemo(() => JSON.stringify(config || {}), [config]);

    // CRITICAL LATENCY REFIX: Re-run analysis with strict debounce when list 3 candidates or config updates
    const debounceTimerRef = useRef<any>(null);
    useEffect(() => {
        if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = setTimeout(() => {
            runAnalysisSync();
        }, 150);
        return () => {
            if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
        };
    }, [candidatesKey, serializedConfigKey, runAnalysisSync]);

    const logToHistory = useCallback(async (item: ScannerItem, reason: string) => {
        if (!auth.currentUser) return;
        try {
            await addDoc(collection(db, 'momentum_history'), {
                symbol: item.symbol,
                direction: item.direction,
                price: item.price,
                timestamp: Date.now(),
                listType: 'LIST4',
                uid: auth.currentUser.uid,
                reason: reason,
                itemData: {
                    symbol: item.symbol,
                    price: item.price,
                    tf: item.tf || '',
                    direction: item.direction || ''
                }
            });
        } catch (e) {
            console.error('Failed to log to history:', e);
        }
    }, []);

    // --- MANUAL ACTIONS ---
    const removeSymbol = useCallback((symbol: string) => {
        // Since List 4 is derived from List 3, we tell List 3 to remove this symbol
        // We do this by calling onRemoveSignal for every item in list4 that matches this symbol
        const normTarget = normalizeSymbol(symbol);
        const itemsToRemove = list4.filter(item => normalizeSymbol(item.symbol) === normTarget);
        itemsToRemove.forEach(item => {
            const uniqueId = `${normalizeSymbol(item.symbol)}-${item.tf}-${item.direction}`;
            list4CacheRef.current.delete(uniqueId);
            fuseBlockedSignalCacheRef.current.delete(uniqueId);
            tradedSignalCacheRef.current.delete(uniqueId);
            dormantSignalCacheRef.current.delete(uniqueId);
            expiredSignalCacheRef.current.add(uniqueId);
            onRemoveSignalRef.current?.(uniqueId);
        });
        setList4(prev => prev.filter(i => normalizeSymbol(i.symbol) !== normTarget));
    }, [list4]);

    const clearItems = useCallback(() => {
        // Clear all List 4 signals from List 3
        list4CacheRef.current.clear();
        fuseBlockedSignalCacheRef.current.clear();
        tradedSignalCacheRef.current.clear();
        dormantSignalCacheRef.current.clear();
        expiredSignalCacheRef.current.clear();
        list4.forEach(item => {
            const uniqueId = `${normalizeSymbol(item.symbol)}-${item.tf}-${item.direction}`;
            onRemoveSignalRef.current?.(uniqueId);
        });
        setList4([]);
    }, [list4]);

    // --- HEARTBEAT & DUAL-INSURANCE PULSE TIMER ---
    // 🔒 [双保险触发体系] WebSocket 极速事件直通 + 500ms 兜底心跳脉冲，彻底免疫网络重连或瞬时静默
    useEffect(() => {
        // 1. WebSocket 毫秒级极速事件监听
        const unsubscribe = priceRegistry.registerListener(() => {
            runAnalysisSync();
        });

        // 直通开仓管道 (Fast-Track Pipeline): 监听来自 List2FastScanner 的直发信号
        const unsubDirectTrigger = eventBus.subscribe('DIRECT_TRIGGER_TO_LIST4', (payload: any) => {
            if (!payload || !payload.symbol) return;
            console.log(`⚡ [List4 直通管道接收] 收到直发开仓信号: ${payload.symbol} ${payload.direction} 触发价: ${payload.triggerPrice}`);
            runAnalysisSync();
        });

        // 2. 500ms 兜底安全心跳脉冲（即使 WS 短暂断连或重连中，也保证秒级轮询判定开仓）
        const intervalTimer = setInterval(() => {
            runAnalysisSync();
        }, 500);

        // 3. 初始挂载立即执行一次
        runAnalysisSync();

        return () => {
            unsubscribe();
            unsubDirectTrigger();
            clearInterval(intervalTimer);
        };
    }, [runAnalysisSync]);
    // ^ Removed candidates, config, list3Config because runMomentumAnalysis relies on refs, 
    // and runMomentumAnalysis itself is memoized.

    return {
        config,
        setConfig,
        list4,
        removeSymbol,
        clearItems
    };
};
