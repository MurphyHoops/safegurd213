
// 🔒 LOCKED_MODULE: LIST 3 [结构深度审计 UI 模块]
// @LOCKED: 严格原子化单独锁定。未经用户明确的专属书面指令，严禁擅自修改、重构或变动任何功能与代码。

import React, { useEffect, useMemo, useRef } from 'react';
import { useStructureAudit } from './useStructureAudit';
import { ScannerItem, List3Config, List3SignalResult, ActionConfig } from '../../components/Scanner/scannerTypes';
import { PositionSide, Position } from '../../types';
import { normalizeSymbol } from '../../services/symbolUtils';
import { priceRegistry } from '../../services/priceRegistry';
import { eventBus } from '../../core/EventBus';
import { checkList3SignalPasses } from '../../services/rules/list3_structure';
import List3_Structure from './components/List3_Structure';

interface Props {
    candidates: ScannerItem[]; // From List 2
    onResultsUpdate: (results: ScannerItem[]) => void; // To List 4
    onConfigUpdate: (config: List3Config) => void; // Sync config to Parent
    onRemoveSignalReady?: (fn: (uniqueId: string) => void) => void;
    realPrices: Record<string, number>;
    setChartData: (data: any) => void;
    executeTradeSafe: (symbol: string, side: PositionSide, price: number, reason: string, signalTf?: string, signalCandle?: any, entryEmas?: any) => boolean;
    activePositions: Position[];
    directMode?: boolean;
    actionConfig?: ActionConfig | null;
    strategyId?: string;
    isBackground?: boolean;
    isActive?: boolean;
}

const DEFAULT_CONFIG: List3Config = { 
    timeframes: ['1m', '3m', '5m', '10m', '15m', '30m', '1h', '2h', '4h', '8h', '1d', '3d'], 
    enableAmplitudeAudit: false,
    enableMultiResonance: false,
    minResonanceCount: 2,
    strictTrend: false,
    checkCandleColor: false, 
    maxBBW: 1.0, 
    validityPeriod: 5, 
    sameColorCross: false, 
    lookback: 80, 
    minCrossCount: 0, 
    maxLocation: 100, 
    rsiLongMin: 40, 
    rsiLongMax: 90, 
    rsiShortMin: 10, 
    rsiShortMax: 60, 
    enableRsi: false,
    autoSimOpen: false,
    enableAdvancedFilter: true,
    filterPeriodMode: 'AUTO_LIST2',
    filterKLinePeriod: '1h',
    filterEmaPeriod: 80,
    filterTimeParam: 100,
    filterCrossingCount: 2,
    enablePriorReverseDivergence: false,
    priorReverseLookbackBars: 20,
    priorReverseMode: 'BOTH'
};

const LIST3_LOCK_TTL_MS = 24 * 60 * 60 * 1000;

interface List3ExecutionLockRecord {
    status: 'SUCCESS' | number;
    timestamp: number;
    confirmedInPositions?: boolean;
}

const getList3ExecutionLocksKey = (strategyId?: string) =>
    strategyId ? `SCANNER_LIST3_EXECUTION_LOCKS_${strategyId}` : 'SCANNER_LIST3_EXECUTION_LOCKS';

const loadList3ExecutionLocks = (strategyId?: string): Map<string, List3ExecutionLockRecord> => {
    try {
        const raw = localStorage.getItem(getList3ExecutionLocksKey(strategyId));
        if (!raw) return new Map();
        const parsed = JSON.parse(raw);
        const now = Date.now();
        const validEntries = Object.entries(parsed).filter(
            ([_, val]: [string, any]) =>
                val && typeof val === 'object' && typeof val.timestamp === 'number' && (now - val.timestamp < LIST3_LOCK_TTL_MS)
        );
        return new Map(validEntries as [string, List3ExecutionLockRecord][]);
    } catch {
        return new Map();
    }
};

const saveList3ExecutionLocks = (map: Map<string, List3ExecutionLockRecord>, strategyId?: string) => {
    try {
        const obj: Record<string, List3ExecutionLockRecord> = {};
        const now = Date.now();
        map.forEach((val, key) => {
            if (val && typeof val === 'object' && typeof val.timestamp === 'number' && (now - val.timestamp < LIST3_LOCK_TTL_MS)) {
                obj[key] = val;
            }
        });
        localStorage.setItem(getList3ExecutionLocksKey(strategyId), JSON.stringify(obj));
    } catch (_) {}
};

const getList3SignalTimeSec = (res: List3SignalResult): number => {
    const rawTime = res.structure?.signalTime;
    if (typeof rawTime === 'number' && !isNaN(rawTime) && rawTime > 0) {
        return rawTime > 1e11 ? Math.floor(rawTime / 1000) : Math.floor(rawTime);
    }
    return 0;
};

export const StructureAuditModule: React.FC<Props> = ({ candidates, onResultsUpdate, onConfigUpdate, onRemoveSignalReady, realPrices, setChartData, executeTradeSafe, activePositions, directMode = false, actionConfig, strategyId, isBackground = false, isActive = true }) => {
    
    const { config, setConfig, list3, isScanning, scanStatus, countdowns, removeSignal, removeItem, clearItems } = useStructureAudit(candidates, DEFAULT_CONFIG, realPrices, directMode, strategyId);
    
    // Stabilize callbacks using refs
    const onResultsUpdateRef = useRef(onResultsUpdate);
    onResultsUpdateRef.current = onResultsUpdate;

    const onConfigUpdateRef = useRef(onConfigUpdate);
    onConfigUpdateRef.current = onConfigUpdate;

    const onRemoveSignalReadyRef = useRef(onRemoveSignalReady);
    onRemoveSignalReadyRef.current = onRemoveSignalReady;

    // Expose removeSignal to parent
    useEffect(() => {
        if (onRemoveSignalReadyRef.current) {
            onRemoveSignalReadyRef.current(removeSignal);
        }
    }, [removeSignal]);

    // 与 List3_Structure 完全一致的实时过滤与币种去重结果，作为列表 3 自动全开仓依据
    const filteredList = useMemo(() => {
        if (!list3) return [];
        const dedupedCoinsMap = new Map<string, ScannerItem>();

        list3.forEach((item) => {
            if (!item || !item.symbol || !item.list3Results) return;
            const validResults = item.list3Results.filter((r) =>
                checkList3SignalPasses(r, config, item.adjacentStrictTrends)
            );
            if (validResults.length === 0) return;

            const tfMap = new Map<string, List3SignalResult>();
            validResults.forEach((r) => {
                const sigKey = `${r.tf}_${r.direction || 'LONG'}`;
                const cur = tfMap.get(sigKey);
                if (!cur || (r.structure?.lag || 0) <= (cur.structure?.lag || 0)) {
                    tfMap.set(sigKey, r);
                }
            });
            const uniqueResults = Array.from(tfMap.values());
            if (uniqueResults.length === 0) return;

            const norm = normalizeSymbol(item.symbol);
            const existing = dedupedCoinsMap.get(norm);
            if (!existing) {
                dedupedCoinsMap.set(norm, { ...item, list3Results: uniqueResults });
            } else {
                const mergedMap = new Map<string, List3SignalResult>();
                (existing.list3Results || []).forEach((r) => {
                    mergedMap.set(`${r.tf}_${r.direction || 'LONG'}`, r);
                });
                uniqueResults.forEach((r) => {
                    const sigKey = `${r.tf}_${r.direction || 'LONG'}`;
                    const cur = mergedMap.get(sigKey);
                    if (!cur || (r.structure?.lag || 0) <= (cur.structure?.lag || 0)) {
                        mergedMap.set(sigKey, r);
                    }
                });
                existing.list3Results = Array.from(mergedMap.values());
            }
        });

        return Array.from(dedupedCoinsMap.values());
    }, [list3, config]);

    // 持久化与并发防重锁（方式A：同一信号开仓后持久化锁定，平仓后不对同一旧信号重复开仓）
    const strategyKeyRef = useRef<string>(strategyId || 'strat-1');
    const executionStatusRef = useRef<Map<string, List3ExecutionLockRecord>>(loadList3ExecutionLocks(strategyId));
    const symbolLastExecutedRef = useRef<Map<string, number>>(new Map());
    const lastOrderFiredAtRef = useRef<number>(0);
    const lastPriceCheckAtRef = useRef<number>(0);
    const batchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const mountTimeRef = useRef<number>(Date.now());

    const filteredListRef = useRef(filteredList);
    const activePositionsRef = useRef(activePositions);
    const executeTradeSafeRef = useRef(executeTradeSafe);
    const configRef = useRef(config);
    const realPricesRef = useRef(realPrices);
    const isActiveRef = useRef(isActive);

    filteredListRef.current = filteredList;
    activePositionsRef.current = activePositions;
    executeTradeSafeRef.current = executeTradeSafe;
    configRef.current = config;
    realPricesRef.current = realPrices;
    isActiveRef.current = isActive;

    useEffect(() => {
        const nextStrat = strategyId || 'strat-1';
        if (strategyKeyRef.current !== nextStrat) {
            strategyKeyRef.current = nextStrat;
            executionStatusRef.current = loadList3ExecutionLocks(strategyId);
            symbolLastExecutedRef.current.clear();
        }
    }, [strategyId]);

    // 异步拒单回滚：若底层 handleOpenPosition 异步返回 false，立即解锁在途状态并将 SUCCESS 锁回退为 10 秒重试冷却
    useEffect(() => {
        const unsub = eventBus.subscribe('TRADE_OPEN_ASYNC_REJECTED', (payload: any) => {
            if (!payload || !payload.symbol) return;
            const payloadStrat = payload.strategyId || 'strat-1';
            if (payloadStrat !== strategyKeyRef.current) return;
            const cleanSym = normalizeSymbol(payload.symbol);
            symbolLastExecutedRef.current.delete(cleanSym);
            const nowTs = Date.now();
            let modified = false;
            executionStatusRef.current.forEach((rec, key) => {
                if (key.startsWith(`${cleanSym}-`) && rec.status === 'SUCCESS' && !rec.confirmedInPositions) {
                    executionStatusRef.current.set(key, { status: nowTs, timestamp: nowTs });
                    modified = true;
                }
            });
            if (modified) {
                saveList3ExecutionLocks(executionStatusRef.current, strategyKeyRef.current);
            }
        });
        return () => unsub();
    }, []);
    
    // Fix: Store previous config string to prevent infinite loops
    const prevConfigStrRef = useRef('');

    // Sync Output (Structural Signature comparison to isolate real-time price fluctuations)
    const lastListSigRef = useRef<string>('');
    useEffect(() => {
        const sig = (list3 || []).map(item => {
            const res = (item.list3Results || item.groupedResults || []).map(r => `${r.tf}_${r.direction}_${r.signalTime ?? 0}`).join(';');
            return `${item.symbol}:${item.direction}:${res}`;
        }).join('|');

        if (sig !== lastListSigRef.current) {
            lastListSigRef.current = sig;
            onResultsUpdateRef.current?.(list3);
        }
    }, [list3]);

    // Sync Config synchronously after commit (placed before auto-execute effect so parent snapshot matches)
    useEffect(() => {
        const str = JSON.stringify(config);
        if (str !== prevConfigStrRef.current) {
            prevConfigStrRef.current = str;
            onConfigUpdateRef.current?.(config);
        }
    }, [config]);

    const checkAndExecuteList3Trades = useRef(() => {
        if (isActiveRef.current === false) return;
        if (Date.now() - mountTimeRef.current < 2500) return;

        const curConfig = configRef.current;
        if (curConfig?.autoSimOpen !== true) return;

        const now = Date.now();
        const currentItems = filteredListRef.current || [];
        if (currentItems.length === 0) return;

        const currentPositions = activePositionsRef.current || [];
        let locksChanged = false;

        for (const item of currentItems) {
            const results = item.list3Results || [];
            if (results.length === 0) continue;

            // 同币多周期时选取滞后最小/最新的信号作为本次自动开仓主周期
            const sortedResults = [...results].sort((a, b) => {
                const lagDiff = (a.structure?.lag ?? 9999) - (b.structure?.lag ?? 9999);
                if (lagDiff !== 0) return lagDiff;
                return (b.structure?.signalTime ?? 0) - (a.structure?.signalTime ?? 0);
            });
            const targetRes = sortedResults[0];
            if (!targetRes) continue;

            const cleanSym = normalizeSymbol(item.symbol || '');
            if (!cleanSym) continue;
            const direction = (targetRes.direction || item.direction || 'LONG') as PositionSide;
            const candleTimeSec = getList3SignalTimeSec(targetRes);
            const uniqueId = `${cleanSym}-${targetRes.tf}-${direction}-${candleTimeSec}`;
            const zeroTimeKey = `${cleanSym}-${targetRes.tf}-${direction}-0`;

            const hasAnyPositionForSymbol = currentPositions.some(p => normalizeSymbol(p.symbol) === cleanSym);
            const execRecord = executionStatusRef.current.get(uniqueId);

            if (hasAnyPositionForSymbol) {
                if (candleTimeSec > 0 && executionStatusRef.current.get(zeroTimeKey)?.status === 'SUCCESS' && execRecord?.status !== 'SUCCESS') {
                    executionStatusRef.current.set(uniqueId, { status: 'SUCCESS', timestamp: now, confirmedInPositions: true });
                    locksChanged = true;
                } else if (execRecord && execRecord.status === 'SUCCESS' && !execRecord.confirmedInPositions) {
                    execRecord.confirmedInPositions = true;
                    locksChanged = true;
                }
                continue;
            }

            // 方式 A：一旦该信号成功开仓，即使后续平仓但仍留在列表 3，也保留持久化锁，不反复刷单
            if (execRecord && execRecord.status === 'SUCCESS') {
                if (!execRecord.confirmedInPositions) {
                    execRecord.confirmedInPositions = true;
                    locksChanged = true;
                }
                continue;
            }
            if (execRecord && typeof execRecord.status === 'number' && now - execRecord.status < 10000) {
                continue;
            }

            const lastExecutedTime = symbolLastExecutedRef.current.get(cleanSym) || 0;
            if (now - lastExecutedTime < 120000) {
                continue;
            }

            // 批量全开节流：每笔成功下单间隔 160ms，确保持仓数/总资金/风险敞口风控在每笔间准确同步
            if (now - lastOrderFiredAtRef.current < 160) {
                if (!batchTimerRef.current) {
                    const waitMs = Math.max(20, 160 - (now - lastOrderFiredAtRef.current));
                    batchTimerRef.current = setTimeout(() => {
                        batchTimerRef.current = null;
                        checkAndExecuteList3Trades.current();
                    }, waitMs);
                }
                break;
            }

            const rawLive = priceRegistry.getPrice(cleanSym) || realPricesRef.current[cleanSym] || item.price;
            const livePrice = (typeof rawLive === 'number' && rawLive > 0) ? rawLive : item.price;
            if (!livePrice || livePrice <= 0) {
                continue;
            }

            const signalCandle = targetRes.structure ? {
                high: targetRes.structure.signalHigh,
                low: targetRes.structure.signalLow,
                close: targetRes.structure.signalPrice,
                open: targetRes.structure.signalPrice,
                amplitude: targetRes.structure.signalLow > 0
                    ? (targetRes.structure.signalHigh - targetRes.structure.signalLow) / targetRes.structure.signalLow
                    : 0,
            } : undefined;

            const entryEmas = targetRes.structure ? {
                ema10: targetRes.structure.ema10,
                ema20: targetRes.structure.ema20,
                ema30: targetRes.structure.ema30,
                ema40: targetRes.structure.ema40,
                ema80: targetRes.structure.ema80,
            } : undefined;

            const tradeReason = `[列表3·自动策略] [Auto] ${direction === PositionSide.LONG ? '做多' : '做空'} (${targetRes.tf})`;
            symbolLastExecutedRef.current.set(cleanSym, now);
            lastOrderFiredAtRef.current = now;

            const success = executeTradeSafeRef.current(
                cleanSym,
                direction,
                livePrice,
                tradeReason,
                targetRes.tf,
                signalCandle,
                entryEmas,
            );

            if (success) {
                executionStatusRef.current.set(uniqueId, { status: 'SUCCESS', timestamp: now, confirmedInPositions: false });
                locksChanged = true;
                if (!batchTimerRef.current) {
                    batchTimerRef.current = setTimeout(() => {
                        batchTimerRef.current = null;
                        checkAndExecuteList3Trades.current();
                    }, 160);
                }
                break;
            } else {
                symbolLastExecutedRef.current.delete(cleanSym);
                lastOrderFiredAtRef.current = 0;
                executionStatusRef.current.set(uniqueId, { status: now, timestamp: now });
                locksChanged = true;
            }
        }

        if (locksChanged) {
            saveList3ExecutionLocks(executionStatusRef.current, strategyKeyRef.current);
        }
    });

    // 列表 3 自动策略开仓双驱动（前台与后台策略均可运行）
    useEffect(() => {
        if (!isActive || config.autoSimOpen !== true) {
            if (batchTimerRef.current) {
                clearTimeout(batchTimerRef.current);
                batchTimerRef.current = null;
            }
            return;
        }

        // 开关开启或列表3更新时立即检查执行
        checkAndExecuteList3Trades.current();

        const unsubscribe = priceRegistry.registerListener(() => {
            const now = Date.now();
            if (now - lastPriceCheckAtRef.current < 250) return;
            lastPriceCheckAtRef.current = now;
            checkAndExecuteList3Trades.current();
        });
        const pulseTimer = setInterval(() => {
            checkAndExecuteList3Trades.current();
        }, 500);

        return () => {
            unsubscribe();
            clearInterval(pulseTimer);
            if (batchTimerRef.current) {
                clearTimeout(batchTimerRef.current);
                batchTimerRef.current = null;
            }
        };
    }, [isActive, config.autoSimOpen, filteredList, activePositions]);

    if (isBackground) {
        return null;
    }

    return (
        <List3_Structure 
            config={config} 
            setConfig={setConfig} 
            countdowns={countdowns} 
            list3={list3} 
            setChartData={setChartData} 
            executeTradeSafe={executeTradeSafe} 
            actionConfig={actionConfig || ({ enabled: false } as any)} 
            scanningStatus={scanStatus}
            activePositions={activePositions}
            onRemoveItem={removeItem}
            onClearItems={clearItems}
        />
    );
};

