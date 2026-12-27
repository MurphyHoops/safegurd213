// @LOCKED: List 1 行情启动趋势底池扫描与过滤规则已锁定，未经用户明确专项指令严禁修改
import React, { useState, useEffect, useMemo, useRef } from 'react';
import { ScanConfig, StartTrendGroup } from '../../../components/Scanner/scannerTypes';
import { Play, ChevronDown, ChevronUp, Copy, Check, RefreshCw, Search, Flame, ArrowUpRight, ArrowDownRight, Clock, Trash2 } from 'lucide-react';
import { usePersistedState } from '../../../hooks/usePersistedState';
import { pipelineCoordinator } from '../../../services/pipelineQueue';
import { fetchWithFallback } from '../../../services/apiService';
import { klineDailyStore } from '../../../services/klineDailyStore';

interface Props {
    scanConfig: ScanConfig;
}

export interface StartTrendPoolItem {
    symbol: string;
    direction: 'LONG' | 'SHORT' | 'BOTH';
    changePct: number;
    pullbackPct: number;
    matchedGroup: number;
    price: number;
}

export const StartTrendPoolBox: React.FC<Props> = ({ scanConfig }) => {
    const [isCollapsed, setIsCollapsed] = usePersistedState<boolean>('SCANNER_START_TREND_POOL_COLLAPSED', false);
    const [searchTerm, setSearchTerm] = useState('');
    const [copied, setCopied] = useState(false);
    const [showAllPool, setShowAllPool] = useState(false);
    const [isScanning, setIsScanning] = useState(false);
    const [progress, setProgress] = useState({ current: 0, total: 0, passed: 0, currentSymbol: '' });
    const [isAutoScan, setIsAutoScan] = usePersistedState<boolean>('SCANNER_START_TREND_AUTO_SCAN', true);
    const [syncIntervalSec, setSyncIntervalSec] = usePersistedState<number>('SCANNER_START_TREND_SYNC_INTERVAL_SEC', 1);
    const [isEditingInterval, setIsEditingInterval] = useState(false);
    const [pool, setPool] = usePersistedState<StartTrendPoolItem[]>('SCANNER_START_TREND_POOL', []);
    const isMountedRef = useRef(true);
    const isScanningRef = useRef(false);
    isScanningRef.current = isScanning;
    const scanConfigRef = useRef(scanConfig);
    scanConfigRef.current = scanConfig;
    const isAutoScanRef = useRef(isAutoScan);
    isAutoScanRef.current = isAutoScan;
    const syncIntervalSecRef = useRef(syncIntervalSec);
    syncIntervalSecRef.current = syncIntervalSec;
    const klinesCacheRef = useRef<Map<string, { klines: any[], timestamp: number }>>(new Map());

    useEffect(() => {
        isMountedRef.current = true;
        return () => { isMountedRef.current = false; };
    }, []);

    // 监听交易额底池更新与挂载对齐：即时从行情启动底池中剔除已不在交易额白名单内的孤儿币种
    useEffect(() => {
        const handleVolumePoolSync = () => {
            const currentCandidates = getCandidateSymbols();
            if (currentCandidates.length === 0) {
                // 若交易额过滤底池暂无币种，行情启动底池彻底清零，不叠加或残留任何历史老数据
                try {
                    const raw = localStorage.getItem('SCANNER_START_TREND_POOL');
                    const prevPool: StartTrendPoolItem[] = raw ? JSON.parse(raw) : [];
                    if (Array.isArray(prevPool) && prevPool.length > 0) {
                        localStorage.setItem('SCANNER_START_TREND_POOL', JSON.stringify([]));
                        setPool(prev => prev.length === 0 ? prev : []);
                        setTimeout(() => {
                            window.dispatchEvent(new CustomEvent('scanner_start_trend_pool_updated', { detail: [] }));
                        }, 0);
                    } else {
                        setPool(prev => prev.length === 0 ? prev : []);
                    }
                } catch (_) {}
                return;
            }
            const validSet = new Set(currentCandidates);
            
            try {
                const raw = localStorage.getItem('SCANNER_START_TREND_POOL');
                const prevPool: StartTrendPoolItem[] = raw ? JSON.parse(raw) : [];
                if (Array.isArray(prevPool)) {
                    const filtered = prevPool.filter(item => validSet.has(item.symbol));
                    if (filtered.length !== prevPool.length) {
                        localStorage.setItem('SCANNER_START_TREND_POOL', JSON.stringify(filtered));
                        setPool(prev => JSON.stringify(prev) === JSON.stringify(filtered) ? prev : filtered);
                        setTimeout(() => {
                            window.dispatchEvent(new CustomEvent('scanner_start_trend_pool_updated', { detail: filtered }));
                        }, 0);
                    }
                }
            } catch (_) {}
        };

        window.addEventListener('scanner_volume_pool_updated', handleVolumePoolSync);
        handleVolumePoolSync();
        return () => {
            window.removeEventListener('scanner_volume_pool_updated', handleVolumePoolSync);
        };
    }, [setPool]);

    // 🔒【数据源绑定】：当“涨跌幅过滤”开关开启时，从涨跌幅过滤底池(SCANNER_CHANGE_FILTERED_POOL)获取；若关闭则从交易额过滤底池(SCANNER_VOLUME_FILTERED_POOL)获取
    const getCandidateSymbols = (): string[] => {
        try {
            const enableChangeFilter = scanConfig.enableChangeFilter !== false;
            const poolKey = enableChangeFilter ? 'SCANNER_CHANGE_FILTERED_POOL' : 'SCANNER_VOLUME_FILTERED_POOL';
            const rawPool = localStorage.getItem(poolKey) || localStorage.getItem('SCANNER_VOLUME_FILTERED_POOL');
            if (rawPool) {
                const parsed = JSON.parse(rawPool);
                if (Array.isArray(parsed) && parsed.length > 0) {
                    return parsed.map((item: any) => typeof item === 'string' ? item : item?.symbol).filter(Boolean);
                }
            }
        } catch (_) {}

        try {
            const rawVol = localStorage.getItem('SCANNER_VOLUME_FILTERED_POOL');
            if (rawVol) {
                const parsed = JSON.parse(rawVol);
                if (Array.isArray(parsed) && parsed.length > 0) return parsed;
            }
        } catch (_) {}

        return [];
    };

    // High-speed daily (1d) kline fetch with multi-fallback proxy and 24-hour global cache
    const fetch1dKlines = async (symbol: string, maxWaitMs = 6000): Promise<{ klines: any[] | null; isCacheHit: boolean }> => {
        const rawSym = symbol || '';
        const safeSym = rawSym.toUpperCase().replace(/_LONG$|_SHORT$/i, '').replace(/[\/_]/g, '').trim();
        if (!safeSym) return { klines: null, isCacheHit: false };

        const nowTime = Date.now();
        const storeCached = klineDailyStore.getCachedKlinesSync(symbol, 3) || klineDailyStore.getCachedKlinesSync(safeSym, 3);
        if (storeCached && storeCached.length >= 3) {
            return { klines: storeCached, isCacheHit: true };
        }

        const cached = klinesCacheRef.current.get(symbol) || klinesCacheRef.current.get(safeSym);
        // 🔒 [日K全天常驻缓存与零重复拉取]: 历史日K在当天（8:00 AM 至次日 8:00 AM）完全不可变，缓存有效期设为全天 (24小时/86400000ms)
        const CACHE_VALIDITY_1D = 86400000;
        if (cached && (nowTime - cached.timestamp < CACHE_VALIDITY_1D) && Array.isArray(cached.klines) && cached.klines.length > 0) {
            return { klines: cached.klines, isCacheHit: true };
        }
        const globalCache = (window as any).KLINE_LIMIT_CACHE || ((window as any).KLINE_LIMIT_CACHE = {});
        if (globalCache[`${safeSym}_1d`] && Array.isArray(globalCache[`${safeSym}_1d`]) && globalCache[`${safeSym}_1d`].length >= 3) {
            return { klines: globalCache[`${safeSym}_1d`], isCacheHit: true };
        }
        if (globalCache[`${symbol}_1d`] && Array.isArray(globalCache[`${symbol}_1d`]) && globalCache[`${symbol}_1d`].length >= 3) {
            return { klines: globalCache[`${symbol}_1d`], isCacheHit: true };
        }
        if (globalCache[safeSym]) {
            if (globalCache[safeSym]['1d'] && Array.isArray(globalCache[safeSym]['1d'].klines) && globalCache[safeSym]['1d'].klines.length >= 3 && (nowTime - (globalCache[safeSym]['1d'].timestamp || 0) < CACHE_VALIDITY_1D)) {
                return { klines: globalCache[safeSym]['1d'].klines, isCacheHit: true };
            }
            const keys = Object.keys(globalCache[safeSym]);
            for (const k of keys) {
                if (Array.isArray(globalCache[safeSym][k]?.klines) && globalCache[safeSym][k].klines.length >= 3) {
                    return { klines: globalCache[safeSym][k].klines, isCacheHit: true };
                }
            }
        }
        if (globalCache[symbol]) {
            if (globalCache[symbol]['1d'] && Array.isArray(globalCache[symbol]['1d'].klines) && globalCache[symbol]['1d'].klines.length >= 3 && (nowTime - (globalCache[symbol]['1d'].timestamp || 0) < CACHE_VALIDITY_1D)) {
                return { klines: globalCache[symbol]['1d'].klines, isCacheHit: true };
            }
            const keys = Object.keys(globalCache[symbol]);
            for (const k of keys) {
                if (Array.isArray(globalCache[symbol][k]?.klines) && globalCache[symbol][k].klines.length >= 3) {
                    return { klines: globalCache[symbol][k].klines, isCacheHit: true };
                }
            }
        }

        // ⚡ 极速轻量拉取：仅拉取最新 10 根日K线 (limit=10)，完全覆盖今日、昨日、前天及多日组合
        const futuresUrl = `https://fapi.binance.com/fapi/v1/klines?symbol=${safeSym}&interval=1d&limit=10`;
        try {
            const controller = new AbortController();
            const timeoutTimer = setTimeout(() => {
                try { controller.abort(); } catch (_) {}
            }, Math.min(6000, Math.max(1500, maxWaitMs)));

            const res = await fetch(`/api/proxy?url=${encodeURIComponent(futuresUrl)}&priority=high`, {
                signal: controller.signal
            }).finally(() => clearTimeout(timeoutTimer));

            if (res.ok) {
                const klinesData = await res.json();
                if (klinesData && Array.isArray(klinesData) && klinesData.length > 0) {
                    klinesCacheRef.current.set(symbol, { klines: klinesData, timestamp: Date.now() });
                    klinesCacheRef.current.set(safeSym, { klines: klinesData, timestamp: Date.now() });
                    if (!globalCache[safeSym]) globalCache[safeSym] = {};
                    if (!globalCache[symbol]) globalCache[symbol] = {};
                    globalCache[safeSym]['10d'] = { klines: klinesData, timestamp: Date.now() };
                    globalCache[symbol]['10d'] = { klines: klinesData, timestamp: Date.now() };
                    // 🔒 只有在K线数据确实达到200根以上时才写入全量日K缓存，杜绝10根小数组污染300天大回溯
                    if (klinesData.length >= 200) {
                        globalCache[`${safeSym}_1d`] = klinesData;
                        globalCache[`${symbol}_1d`] = klinesData;
                        globalCache[safeSym][300] = { klines: klinesData, timestamp: Date.now() };
                        globalCache[symbol][300] = { klines: klinesData, timestamp: Date.now() };
                        globalCache[safeSym]['1d'] = { klines: klinesData, timestamp: Date.now() };
                        globalCache[symbol]['1d'] = { klines: klinesData, timestamp: Date.now() };
                    }
                    return { klines: klinesData, isCacheHit: false };
                }
            }
        } catch (_) {}

        // ⚡ 2. 备用通道：通过 fetchWithFallback 高优先级兜底
        try {
            const res = await fetchWithFallback(futuresUrl, { timeout: 4000, priority: 'HIGH' }, (d) => Array.isArray(d) && d.length > 0);
            const klinesData = await res.json();
            if (klinesData && Array.isArray(klinesData) && klinesData.length > 0) {
                klinesCacheRef.current.set(symbol, { klines: klinesData, timestamp: Date.now() });
                klinesCacheRef.current.set(safeSym, { klines: klinesData, timestamp: Date.now() });
                if (!globalCache[safeSym]) globalCache[safeSym] = {};
                if (!globalCache[symbol]) globalCache[symbol] = {};
                globalCache[safeSym]['10d'] = { klines: klinesData, timestamp: Date.now() };
                globalCache[symbol]['10d'] = { klines: klinesData, timestamp: Date.now() };
                if (klinesData.length >= 200) {
                    globalCache[`${safeSym}_1d`] = klinesData;
                    globalCache[`${symbol}_1d`] = klinesData;
                    globalCache[safeSym][300] = { klines: klinesData, timestamp: Date.now() };
                    globalCache[symbol][300] = { klines: klinesData, timestamp: Date.now() };
                    globalCache[safeSym]['1d'] = { klines: klinesData, timestamp: Date.now() };
                    globalCache[symbol]['1d'] = { klines: klinesData, timestamp: Date.now() };
                }
                return { klines: klinesData, isCacheHit: false };
            }
        } catch (_) {}

        return { klines: null, isCacheHit: false };
    };

    // Run Start Trend Algorithm on candidate symbols from "交易额过滤底池"
    const runStartTrendScan = async (isManual = false) => {
        if (isScanningRef.current) return;

        // 🔒 [时间先后·互斥安全锁]: 若大行情正在扫描，检查是否为卡死僵尸锁（超过180秒），若是则自动破锁自愈
        if ((window as any).IS_MAJOR_TREND_SCANNING) {
            const majorLockTime = (window as any).IS_MAJOR_TREND_SCANNING_TIME || 0;
            if (Date.now() - majorLockTime > 180000) {
                console.warn("[StartTrendPool] 检测到大行情扫描互斥锁超时(>180s)，自动清除死锁并恢复启动趋势扫描...");
                (window as any).IS_MAJOR_TREND_SCANNING = false;
                (window as any).IS_MAJOR_TREND_SCANNING_TIME = 0;
            } else {
                if (isManual) {
                    alert('“大行情发现（横盘蓄势/回溯周期）”正在扫描中，系统严格按流水线顺序执行，请等待大行情扫描完成后自动接力运行！');
                } else {
                    console.log("[StartTrendPool] 大行情正在扫描中，行情启动趋势严格排队等待大行情扫描完成后接力启动...");
                }
                return;
            }
        }

        const candidates = getCandidateSymbols();
        if (candidates.length === 0) {
            if (isManual) {
                alert('交易额过滤底池暂无币种，请先刷新交易额底池或调整成交范围过滤参数！');
            }
            window.dispatchEvent(new CustomEvent('scanner_start_trend_pool_completed', { detail: [] }));
            return;
        }

        const currentCfg = scanConfigRef.current;
        const cfg = currentCfg.majorTrend;
        const enableLong = cfg?.enableStartTrendLong ?? false;
        const enableShort = cfg?.enableStartTrendShort ?? false;

        if (!enableLong && !enableShort) {
            if (isManual) {
                alert('请先在“行情启动趋势”中开启【做多开关】或【做空开关】！');
            } else {
                // 若未开启行情启动多空开关，直接平滑透传交易额候选币给后续横盘蓄势/回溯周期，保证流水线闭环持续畅通
                window.dispatchEvent(new CustomEvent('scanner_start_trend_pool_completed', { detail: candidates }));
            }
            return;
        }

        const allGroups = cfg?.startTrendGroups || [
            { enabled: true, days: 1, minLong: 1, maxLong: 9, maxPullbackLong: 5, minShort: 1, maxShort: 9, maxPullbackShort: 5 }
        ];
        let activeGroups = allGroups.map((g, idx) => ({ ...g, idx })).filter(g => g.enabled);

        if (activeGroups.length === 0) {
            // 自动启用第 1 个默认组合 (组合0，1天) 确保过滤规则不被跳过
            activeGroups = [{ enabled: true, days: 1, minLong: 1, maxLong: 9, maxPullbackLong: 5, minShort: 1, maxShort: 9, maxPullbackShort: 5, idx: 0 }];
        }

        isScanningRef.current = true;
        (window as any).IS_START_TREND_SCANNING = true;
        (window as any).IS_START_TREND_SCANNING_TIME = Date.now();
        setIsScanning(true);

        // 🔒【纯净数据源·无历史老数据叠加】：每次运行完全从空白开始，严格仅由本轮交易额底池候选币重新匹配产生，彻底杜绝老数据叠加
        const poolMap = new Map<string, StartTrendPoolItem>();
        setProgress({ current: 1, total: candidates.length, passed: 0, currentSymbol: '' });

        try {
            // ⚡ [极速并发通道]: 6 协程高并发流水线 + 实时单币进阶跳动，200 多个币仅需 1~2 秒全量极速扫完
            const CONCURRENCY = 6;
            let candidateIdx = 0;
            let processedCount = 0;

            const processCoin = async (symbol: string): Promise<boolean> => {
                if (!isMountedRef.current || !isScanningRef.current) return true;

                if (isMountedRef.current) {
                    setProgress({
                        current: processedCount + 1,
                        total: candidates.length,
                        passed: poolMap.size,
                        currentSymbol: symbol
                    });
                }

                let isCacheHit = true;
                try {
                    const fetchRes = await fetch1dKlines(symbol, 2000);
                    const klines = fetchRes.klines;
                    isCacheHit = fetchRes.isCacheHit;

                    if (Array.isArray(klines) && klines.length > 0) {
                        const currentPrice = parseFloat(klines[klines.length - 1][4]);
                        if (!isNaN(currentPrice) && currentPrice > 0) {
                            let matched = false;
                            let matchedItem: StartTrendPoolItem | null = null;

                            for (const group of activeGroups) {
                                let lastCandles: any[] = [];
                                if (group.idx === 0) {
                                    // 组合0：今日日K线 (最新一根日K)
                                    lastCandles = [klines[klines.length - 1]];
                                } else {
                                    const groupDays = group.days !== undefined ? group.days : (group.idx === 1 ? 2 : (group.idx === 2 ? 3 : 7));
                                    const requiredDays = Math.max(groupDays, 1);
                                    lastCandles = klines.slice(-Math.min(requiredDays, klines.length));
                                }

                                if (lastCandles.length === 0) continue;

                                // Check Long Start Trend
                                if (enableLong) {
                                    const periodHighs = lastCandles.map((k: any) => parseFloat(k[2])).filter(val => !isNaN(val) && val > 0);
                                    if (periodHighs.length > 0) {
                                        const periodMaxHigh = Math.max(...periodHighs);
                                        const baseOpen = parseFloat(lastCandles[0][1]);

                                        // 🔒 严格基于基准开盘价计算涨幅，且必须当前价格高于基准开盘价（日K或多日周期收涨/阳线），彻底杜绝最低点插针反弹误判
                                        if (baseOpen > 0 && currentPrice > baseOpen) {
                                            const changePct = ((currentPrice - baseOpen) / baseOpen) * 100;
                                            const pullbackPct = periodMaxHigh > 0 ? ((periodMaxHigh - currentPrice) / periodMaxHigh) * 100 : 0;
                                            const maxPullbackLong = group.maxPullbackLong !== undefined ? group.maxPullbackLong : 5;

                                            // 极值向右变幅限制 (做多：最低点向右最高价涨幅)
                                            let longRightValid = true;
                                            const isExtremeLimitActive = group.enableExtremeRangeLimit ?? cfg?.enableExtremeRangeLimit;
                                            if (isExtremeLimitActive) {
                                                const lows = lastCandles.map((k: any) => parseFloat(k[3])).filter(val => !isNaN(val) && val > 0);
                                                if (lows.length > 0) {
                                                    const periodMinLow = Math.min(...lows);
                                                    const minLowIdx = lows.indexOf(periodMinLow);
                                                    if (minLowIdx !== -1) {
                                                        const rightHighs = lastCandles.slice(minLowIdx).map((k: any) => parseFloat(k[2])).filter(val => !isNaN(val) && val > 0);
                                                        const maxHighAfterLow = rightHighs.length > 0 ? Math.max(...rightHighs) : periodMinLow;
                                                        const rightIncreasePct = periodMinLow > 0 ? ((maxHighAfterLow - periodMinLow) / periodMinLow) * 100 : 0;
                                                        const maxLongRightLimit = group.maxLongRightIncreasePct ?? cfg?.maxLongRightIncreasePct ?? 5.0;
                                                        if (rightIncreasePct > maxLongRightLimit) {
                                                            longRightValid = false;
                                                        }
                                                    }
                                                }
                                            }

                                            if (longRightValid && !isNaN(changePct) && changePct >= group.minLong && changePct <= group.maxLong &&
                                                !isNaN(pullbackPct) && pullbackPct <= maxPullbackLong) {
                                                matchedItem = {
                                                    symbol,
                                                    direction: 'LONG',
                                                    changePct: +changePct.toFixed(2),
                                                    pullbackPct: +pullbackPct.toFixed(2),
                                                    matchedGroup: group.idx,
                                                    price: currentPrice
                                                };
                                                matched = true;
                                                break;
                                            }
                                        }
                                    }
                                }

                                // Check Short Start Trend
                                if (enableShort) {
                                    const periodLows = lastCandles.map((k: any) => parseFloat(k[3])).filter(val => !isNaN(val) && val > 0);
                                    if (periodLows.length > 0) {
                                        const periodMinLow = Math.min(...periodLows);
                                        const baseOpen = parseFloat(lastCandles[0][1]);

                                        // 🔒 严格基于基准开盘价计算跌幅，且必须当前价格低于基准开盘价（日K或多日周期收跌/阴线），彻底杜绝最高点插针回落误判
                                        if (baseOpen > 0 && currentPrice < baseOpen) {
                                            const dropPct = ((baseOpen - currentPrice) / baseOpen) * 100;
                                            const pullbackPct = periodMinLow > 0 ? ((currentPrice - periodMinLow) / periodMinLow) * 100 : 0;
                                            const maxPullbackShort = group.maxPullbackShort !== undefined ? group.maxPullbackShort : 5;

                                            // 极值向右变幅限制 (做空：最高点向右最低价跌幅)
                                            let shortRightValid = true;
                                            const isExtremeLimitActive = group.enableExtremeRangeLimit ?? cfg?.enableExtremeRangeLimit;
                                            if (isExtremeLimitActive) {
                                                const highs = lastCandles.map((k: any) => parseFloat(k[2])).filter(val => !isNaN(val) && val > 0);
                                                if (highs.length > 0) {
                                                    const periodMaxHigh = Math.max(...highs);
                                                    const maxHighIdx = highs.indexOf(periodMaxHigh);
                                                    if (maxHighIdx !== -1) {
                                                        const rightLows = lastCandles.slice(maxHighIdx).map((k: any) => parseFloat(k[3])).filter(val => !isNaN(val) && val > 0);
                                                        const minLowAfterHigh = rightLows.length > 0 ? Math.min(...rightLows) : periodMaxHigh;
                                                        const rightDecreasePct = periodMaxHigh > 0 ? ((periodMaxHigh - minLowAfterHigh) / periodMaxHigh) * 100 : 0;
                                                        const maxShortRightLimit = group.maxShortRightDecreasePct ?? cfg?.maxShortRightDecreasePct ?? 5.0;
                                                        if (rightDecreasePct > maxShortRightLimit) {
                                                            shortRightValid = false;
                                                        }
                                                    }
                                                }
                                            }

                                            if (shortRightValid && !isNaN(dropPct) && dropPct >= group.minShort && dropPct <= group.maxShort &&
                                                !isNaN(pullbackPct) && pullbackPct <= maxPullbackShort) {
                                                matchedItem = {
                                                    symbol,
                                                    direction: 'SHORT',
                                                    changePct: -Math.abs(+dropPct.toFixed(2)),
                                                    pullbackPct: +pullbackPct.toFixed(2),
                                                    matchedGroup: group.idx,
                                                    price: currentPrice
                                                };
                                                matched = true;
                                                break;
                                            }
                                        }
                                    }
                                }
                            }

                            if (matched && matchedItem) {
                                poolMap.set(symbol, matchedItem);
                            } else if (poolMap.has(symbol)) {
                                poolMap.delete(symbol);
                            }
                        }
                    }
                } catch (err) {
                    console.warn(`[StartTrendPool] Error scanning ${symbol}:`, err);
                } finally {
                    processedCount++;
                    if (isMountedRef.current) {
                        setProgress({
                            current: processedCount,
                            total: candidates.length,
                            passed: poolMap.size,
                            currentSymbol: symbol
                        });
                    }
                }
                return isCacheHit;
            };

            // 🏛️ 中央日K总线后台平滑预热，确保候选币种日K无缝直读
            klineDailyStore.syncAllDailyKlines(candidates).catch(() => {});

            // 🚀【低内存平滑平稳并发扫描 - 行情启动趋势】:
            // 限制并发数为 5，平滑并发，彻底切断底层 C++ 网络栈 Buffer 堆积
            const BATCH_SIZE = 5;
            const scanStageStart = Date.now();

            for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
                if (!isMountedRef.current || !isScanningRef.current) break;

                // ⏸️ 暂停检查：如果全局暂停，则在此等待直到用户点击继续
                while ((window as any).IS_SCANNER_PIPELINE_PAUSED && isMountedRef.current && isScanningRef.current) {
                    await new Promise(resolve => setTimeout(resolve, 200));
                }
                if (!isMountedRef.current || !isScanningRef.current) break;

                const batch = candidates.slice(i, i + BATCH_SIZE);
                await Promise.all(batch.map(sym => processCoin(sym)));
                await new Promise(resolve => setTimeout(resolve, 5));
            }

            if (isMountedRef.current) {
                const finalList = Array.from(poolMap.values());
                setPool(finalList);
                setProgress({ current: candidates.length, total: candidates.length, passed: finalList.length, currentSymbol: '' });
                try {
                    localStorage.setItem('SCANNER_START_TREND_POOL', JSON.stringify(finalList));
                    window.dispatchEvent(new CustomEvent('scanner_start_trend_pool_updated', { detail: finalList }));
                } catch (_) {}
            }
        } finally {
            isScanningRef.current = false;
            (window as any).IS_START_TREND_SCANNING = false;
            (window as any).IS_START_TREND_SCANNING_TIME = 0;
            if (isMountedRef.current) {
                setIsScanning(false);
            }
            // 🔒 [时间先后·接力赛]: 无论是否异常中断，在 finally 中100%保证派发完成事件，确保接力交接给大行情发现
            try {
                const currentPool = Array.from(poolMap.values());
                window.dispatchEvent(new CustomEvent('scanner_start_trend_pool_completed', { detail: currentPool }));
            } catch (_) {}
        }
    };

    // Pipeline-aware scan execution
    const triggerScheduledScan = () => {
        // 清理超时的僵尸锁 (>180s)
        if ((window as any).IS_MAJOR_TREND_SCANNING && Date.now() - ((window as any).IS_MAJOR_TREND_SCANNING_TIME || 0) > 180000) {
            (window as any).IS_MAJOR_TREND_SCANNING = false;
            (window as any).IS_MAJOR_TREND_SCANNING_TIME = 0;
        }
        if (isScanningRef.current) return;
        pipelineCoordinator.enqueue('start_trend', async () => {
            await runStartTrendScan(true);
        });
    };

    // Auto Scan Trigger when isAutoScan is enabled - Sequential relay closed-loop
    useEffect(() => {
        let isLoopActive = true;
        let scanTimer: any = null;
        let lastFinishedAt = Date.now();

        const scheduleNext = (delayMs: number) => {
            if (!isLoopActive) return;
            if (scanTimer) clearTimeout(scanTimer);
            scanTimer = setTimeout(() => {
                if (!isLoopActive || !isMountedRef.current) return;
                if (isAutoScanRef.current && !isScanningRef.current) {
                    // ⏸️ 暂停检查：若处于暂停状态，稍后重试调度，不启动新扫描
                    if ((window as any).IS_SCANNER_PIPELINE_PAUSED) {
                        scheduleNext(1000);
                        return;
                    }
                    // 🔒 [时间先后·互斥安全锁]: 若大行情（横盘蓄势/回溯周期）正在扫描，让行等待
                    if ((window as any).IS_MAJOR_TREND_SCANNING) {
                        scheduleNext(1500);
                        return;
                    }
                    pipelineCoordinator.enqueue('start_trend', async () => {
                        await runStartTrendScan(false);
                        lastFinishedAt = Date.now();
                    });
                }
            }, delayMs);
        };

        // 初始开机：800ms 后触发第 1 棒扫描（读取交易额过滤底池）
        scheduleNext(800);

        // 🔒 [时间先后·闭环接力赛]: 
        // 列表1里“回溯周期过滤”扫描完毕后，派发 scanner_major_trend_completed，
        // 保持既有底池数据无缝平滑流转（绝不清零），冷却指定秒数后重新读取“交易额过滤底池”开始新一轮扫描！
        const handleMajorTrendCompleted = () => {
            if (!isLoopActive || !isMountedRef.current) return;

            // 🔒【永不清零铁律】: 严禁在接力时清空行情启动底池，采用双缓冲无缝原子替换机制，避免下级回溯周期抓到空池或半成品数据
            if (!isAutoScanRef.current || isScanningRef.current) return;

            const roundIntervalMs = Math.max(1, syncIntervalSecRef.current ?? 3) * 1000;
            console.log(`[StartTrendPool] 回溯周期过滤扫描完毕！底池保持平滑生效，冷却 ${syncIntervalSecRef.current ?? 3} 秒后读取“交易额过滤底池”开始新一轮闭环扫描...`);
            scheduleNext(roundIntervalMs);
        };
        window.addEventListener('scanner_major_trend_completed', handleMajorTrendCompleted);

        // 🔒 [循环看门狗守护器与死锁自愈]:
        // 每 3 秒巡检一次，自动发现并破除超时死锁，若两端均空闲超指定秒数则主动唤醒新一轮扫描，杜绝管道卡死！
        const watchdog = setInterval(() => {
            if (!isLoopActive || !isMountedRef.current) return;
            
            // 自动清理大行情残留死锁 (>180s)
            if ((window as any).IS_MAJOR_TREND_SCANNING) {
                const majorLockTime = (window as any).IS_MAJOR_TREND_SCANNING_TIME || 0;
                if (Date.now() - majorLockTime > 180000) {
                    console.warn("[StartTrendPool Watchdog] 大行情锁超时(>180s)，强制解锁！");
                    (window as any).IS_MAJOR_TREND_SCANNING = false;
                    (window as any).IS_MAJOR_TREND_SCANNING_TIME = 0;
                }
            }

            // 自动清理行情启动残留死锁
            if ((window as any).IS_START_TREND_SCANNING && !isScanningRef.current) {
                (window as any).IS_START_TREND_SCANNING = false;
                (window as any).IS_START_TREND_SCANNING_TIME = 0;
            }

            if (isAutoScanRef.current && !isScanningRef.current && !(window as any).IS_MAJOR_TREND_SCANNING) {
                const idleLimit = Math.max(10000, ((syncIntervalSecRef.current ?? 3) + 5) * 1000);
                if (Date.now() - lastFinishedAt > idleLimit) {
                    console.log("[StartTrendPool] 闭环看门狗检测到空闲，主动唤醒行情启动趋势开始新一轮扫描...");
                    lastFinishedAt = Date.now();
                    scheduleNext(100);
                }
            }
        }, 3000);

        return () => {
            isLoopActive = false;
            if (scanTimer) clearTimeout(scanTimer);
            clearInterval(watchdog);
            window.removeEventListener('scanner_major_trend_completed', handleMajorTrendCompleted);
        };
    }, []);

    const [volumeCandidatesCount, setVolumeCandidatesCount] = useState<number>(() => getCandidateSymbols().length);

    // ⚡ [参数变动敏捷响应]: 当行情启动趋势的做多/做空开关或组合参数变更时，自动触发防抖极速重扫
    const configHash = useMemo(() => {
        const mt = scanConfig.majorTrend;
        return `${mt?.enableStartTrendLong}_${mt?.enableStartTrendShort}_${JSON.stringify(mt?.startTrendGroups || [])}`;
    }, [scanConfig.majorTrend]);

    const isFirstMountRef = useRef(true);
    useEffect(() => {
        if (isFirstMountRef.current) {
            isFirstMountRef.current = false;
            return;
        }
        const mt = scanConfig.majorTrend;
        if (mt?.enableStartTrendLong || mt?.enableStartTrendShort) {
            const timer = setTimeout(() => {
                if (isMountedRef.current && !isScanningRef.current) {
                    runStartTrendScan(false);
                }
            }, 300);
            return () => clearTimeout(timer);
        }
    }, [configHash]);

    useEffect(() => {
        const updateCandidates = () => {
            setVolumeCandidatesCount(getCandidateSymbols().length);
        };
        window.addEventListener('scanner_volume_pool_updated', updateCandidates);
        window.addEventListener('storage', updateCandidates);
        const timer = setInterval(updateCandidates, 2000);
        return () => {
            window.removeEventListener('scanner_volume_pool_updated', updateCandidates);
            window.removeEventListener('storage', updateCandidates);
            clearInterval(timer);
        };
    }, []);

    // Filtered by search keyword
    const displayList = useMemo(() => {
        if (!searchTerm.trim()) return pool;
        const term = searchTerm.trim().toUpperCase();
        return pool.filter(item => item.symbol.includes(term));
    }, [pool, searchTerm]);

    const totalCandidates = progress.total > 0 ? progress.total : volumeCandidatesCount;
    const currentScanPos = isScanning ? progress.current : totalCandidates;

    const handleCopyAll = (e: React.MouseEvent) => {
        e.stopPropagation();
        if (pool.length === 0) return;
        const text = pool.map(i => i.symbol).join(', ');
        navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
    };

    const handleClearPool = (e: React.MouseEvent) => {
        e.stopPropagation();
        try {
            localStorage.setItem('SCANNER_START_TREND_POOL', JSON.stringify([]));
            setPool([]);
            window.dispatchEvent(new CustomEvent('scanner_start_trend_pool_updated', { detail: [] }));
        } catch (_) {}
    };

    return (
        <div className="border border-slate-700/80 rounded-lg bg-[#151922] overflow-hidden shadow-sm transition-all duration-200">
            {/* Header with Title, Count Badge, (Manual/Auto), Speed (3m), Scan Trigger, and Collapse Button */}
            <div 
                onClick={() => setIsCollapsed(!isCollapsed)}
                className="p-2 bg-slate-800/60 hover:bg-slate-800/90 flex items-center justify-between cursor-pointer transition-colors select-none gap-2"
            >
                <div className="flex items-center gap-1.5 min-w-0 shrink-0">
                    <span className="text-[10.5px] font-bold text-white tracking-wide whitespace-nowrap">
                        行情启动底池
                    </span>
                    {/* 三段式显示: 【交易额过滤底池数量 / 正在扫描位置 / 本轮行情启动趋势过滤入选数量】 */}
                    <span 
                        className="px-1.5 py-0.5 rounded bg-amber-900/60 border border-amber-700/60 text-amber-300 font-mono font-bold text-[9px] tracking-tight flex items-center gap-1 whitespace-nowrap shrink-0"
                        title="【交易额过滤底池数量 / 正在扫描位置 / 本轮行情启动趋势过滤结果数量】"
                    >
                        <span>
                            {totalCandidates} / {isScanning ? progress.current : totalCandidates} / {isScanning ? progress.passed : pool.length}
                        </span>
                        {isScanning && progress.currentSymbol && (
                            <span className="text-[8px] text-amber-200 bg-amber-950/80 px-1 rounded animate-pulse font-sans">
                                {progress.currentSymbol.replace('USDT', '')}
                            </span>
                        )}
                    </span>
                </div>

                <div className="flex items-center gap-1.5 shrink-0" onClick={e => e.stopPropagation()}>
                    {/* (手动/自动) 读取开关 */}
                    <div className="flex items-center bg-slate-950/80 rounded border border-slate-700/80 p-0.5" title="行情启动底池扫描模式：自动实时跟踪交易额底池 / 手动单次扫描">
                        <button
                            type="button"
                            onClick={(e) => {
                                e.stopPropagation();
                                setIsAutoScan(false);
                            }}
                            className={`px-1.5 py-0.5 rounded text-[8.5px] font-bold transition-all ${
                                !isAutoScan 
                                    ? 'bg-amber-600 text-white shadow-sm' 
                                    : 'text-slate-400 hover:text-slate-200'
                            }`}
                        >
                            手动
                        </button>
                        <button
                            type="button"
                            onClick={(e) => {
                                e.stopPropagation();
                                setIsAutoScan(true);
                            }}
                            className={`px-1.5 py-0.5 rounded text-[8.5px] font-bold transition-all ${
                                isAutoScan 
                                    ? 'bg-indigo-600 text-white shadow-sm' 
                                    : 'text-slate-400 hover:text-slate-200'
                            }`}
                        >
                            自动
                        </button>
                    </div>

                    {/* 每轮扫描冷却间隔时间按钮 (默认3秒) */}
                    <div 
                        className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700 hover:border-amber-500/60 text-[9px] text-slate-300 cursor-pointer transition-colors"
                        title="点击调整每轮全量扫描完成后的冷却间隔时间(秒)"
                        onClick={(e) => {
                            e.stopPropagation();
                            setIsEditingInterval(!isEditingInterval);
                        }}
                    >
                        <Clock size={10} className="text-amber-400" />
                        {isEditingInterval ? (
                            <input
                                type="number"
                                min={1}
                                max={60}
                                value={syncIntervalSec}
                                onChange={(e) => setSyncIntervalSec(Math.max(1, parseInt(e.target.value) || 1))}
                                onBlur={() => setIsEditingInterval(false)}
                                autoFocus
                                onClick={(e) => e.stopPropagation()}
                                className="w-8 bg-slate-950 text-white font-mono text-center text-[9px] outline-none border-b border-amber-500"
                            />
                        ) : (
                            <span className="font-mono font-bold text-amber-300">
                                ({syncIntervalSec})秒
                            </span>
                        )}
                    </div>

                    {/* Scan / Refresh Trigger Button */}
                    <button
                        onClick={triggerScheduledScan}
                        disabled={isScanning}
                        title="从交易额过滤底池执行行情启动趋势扫描"
                        className={`flex items-center gap-1 px-2 py-0.5 rounded text-white text-[9px] font-bold transition-all disabled:opacity-50 shadow-sm ${
                            isAutoScan ? 'bg-slate-700 hover:bg-slate-600' : 'bg-indigo-600 hover:bg-indigo-500'
                        }`}
                    >
                        {isScanning ? (
                            <>
                                <RefreshCw size={10} className="animate-spin" />
                                <span>{currentScanPos}/{totalCandidates}</span>
                            </>
                        ) : (
                            <>
                                <Play size={9} className="fill-current" />
                                <span>{isAutoScan ? '刷新' : '执行扫描'}</span>
                            </>
                        )}
                    </button>

                    {/* Clear Pool Button */}
                    <button
                        onClick={handleClearPool}
                        title="一键清空行情启动底池数据"
                        className="p-1 rounded bg-slate-700/60 hover:bg-rose-900/60 text-slate-300 hover:text-rose-300 transition-colors"
                    >
                        <Trash2 size={11} />
                    </button>

                    {/* Copy All Symbols */}
                    <button
                        onClick={handleCopyAll}
                        title="复制启动底池全部币名"
                        className="p-1 rounded bg-slate-700/60 hover:bg-slate-700 text-slate-300 hover:text-white transition-colors"
                    >
                        {copied ? <Check size={11} className="text-emerald-400" /> : <Copy size={11} />}
                    </button>

                    {/* Collapse Button */}
                    <button
                        onClick={() => setIsCollapsed(!isCollapsed)}
                        className="text-slate-400 hover:text-white p-0.5 transition-colors"
                    >
                        {isCollapsed ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
                    </button>
                </div>
            </div>

            {/* Expandable Content */}
            {!isCollapsed && (
                <div className="p-2 space-y-2 border-t border-slate-800 bg-[#0e1219]/90 animate-in slide-in-from-top-1 duration-200">
                    {/* Search & Info Row */}
                    <div className="flex items-center justify-between gap-2">
                        <div className="relative flex-1">
                            <input
                                type="text"
                                value={searchTerm}
                                onChange={(e) => setSearchTerm(e.target.value)}
                                placeholder="在行情启动底池中搜索..."
                                className="w-full bg-slate-900 border border-slate-700/70 rounded px-2 py-0.5 text-[9px] text-white placeholder:text-slate-500 focus:outline-none focus:border-amber-500 font-mono"
                            />
                            <Search size={10} className="absolute right-1.5 top-1/2 -translate-y-1/2 text-slate-500" />
                        </div>
                        <div className="text-[9px] text-slate-400 font-mono flex-shrink-0">
                            显示: <strong className="text-white">{displayList.length}</strong> / {pool.length}
                        </div>
                    </div>

                    {/* Coins Grid */}
                    <div className="max-h-36 overflow-y-auto pr-1 flex flex-wrap gap-1 custom-scrollbar">
                        {displayList.length === 0 ? (
                            <div className="w-full py-4 text-center text-slate-500 text-[10px] italic">
                                {pool.length === 0 
                                    ? (isScanning ? '正在扫描交易额底池币种的K线形态...' : '暂无启动底池数据，点击右上角【执行启动扫描】直接读取交易额底池并计算') 
                                    : '未找到匹配搜索条件的币种'}
                            </div>
                        ) : (
                            <>
                                {(showAllPool ? displayList : displayList.slice(0, 40)).map((item, idx) => (
                                    <div 
                                        key={`${item.symbol || 'item'}-${item.direction || 'dir'}-${idx}`}
                                        className={`px-1.5 py-0.5 rounded border transition-all flex items-center gap-1 group cursor-default ${
                                            item.direction === 'LONG' 
                                                ? 'bg-emerald-950/40 border-emerald-800/60 hover:border-emerald-500 text-emerald-300' 
                                                : 'bg-rose-950/40 border-rose-800/60 hover:border-rose-500 text-rose-300'
                                        }`}
                                        title={`${item.symbol}: 启动方向 ${item.direction === 'LONG' ? '做多' : '做空'} | 涨跌幅 ${item.changePct}% | 回撤 ${item.pullbackPct}% (命中组合${item.matchedGroup})`}
                                    >
                                        {item.direction === 'LONG' ? (
                                            <ArrowUpRight size={11} className="text-emerald-400 shrink-0" />
                                        ) : (
                                            <ArrowDownRight size={11} className="text-rose-400 shrink-0" />
                                        )}
                                        <span className="font-mono font-bold text-[9px]">
                                            {item.symbol}
                                        </span>
                                        <span className="font-mono text-[8px] opacity-80">
                                            {item.changePct > 0 ? `+${item.changePct}%` : `${item.changePct}%`}
                                        </span>
                                    </div>
                                ))}
                                {displayList.length > 40 && (
                                    <button
                                        type="button"
                                        onClick={() => setShowAllPool(p => !p)}
                                        className="px-1.5 py-0.5 rounded border border-amber-700/50 bg-amber-950/40 text-[9px] text-amber-300 hover:bg-amber-900/50 cursor-pointer"
                                    >
                                        {showAllPool ? '收起至40项' : `展开全部(${displayList.length})`}
                                    </button>
                                )}
                            </>
                        )}
                    </div>
                </div>
            )}
        </div>
    );
};
