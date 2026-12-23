
import React, { useState, useEffect } from 'react';
import { useGrandCrossing } from './useGrandCrossing';
import { ScannerItem, ScanConfig, List2Config } from '../../components/Scanner/scannerTypes';
import List2_GrandCrossing from './components/List2_GrandCrossing';
import { normalizeSymbol } from '../../services/symbolUtils';
import { applyStrictRegimePreset, detectList1RegimeMode } from '../../services/rules/list2_strict_rules';
import { validateList2GroupedResultAlignment } from '../../services/rules/list2_signal_validation';
import {
    applyPatternGridWaitWindowToList2Result,
    DEFAULT_PATTERN_GRID_WAIT_BARS,
} from '../../services/rules/patternGridWaitWindow';

interface Props {
    networkStatus?: 'healthy' | 'delayed' | 'disconnected';
    candidates: ScannerItem[]; // Input from List 1
    onResultsUpdate: (results: ScannerItem[]) => void; // Output to Dashboard -> List 3
    scanConfig: ScanConfig; // Just for display (batch size etc)
    setScanConfig: any;
    setChartData: (data: any) => void;
    
    // Initial Config
    initialConfig?: List2Config;
    directMode?: boolean;
    onLog?: (type: 'INFO' | 'SUCCESS' | 'WARNING' | 'DANGER', message: string) => void;
    onRemoveSignalReady?: (fn: (uniqueId: string) => void) => void;
    strategyId?: string;
    isBackground?: boolean;
    activePositions?: any[]; // Active positions for standby buffer
    executeTradeSafe?: (symbol: string, side: any, price: number, reason: string, signalTf?: string, signalCandle?: any, entryEmas?: any) => boolean;
    onAllList2Update?: (items: ScannerItem[], config: List2Config) => void;
}

const DEFAULT_CONFIG: List2Config = {
    timeframes: ['1m', '3m', '5m', '10m', '15m', '30m', '1h', '2h', '4h', '8h', '1d', '3d'],
    newModeRetention: 9,
    lookbackBars: 5,
    volMultiplier: 1.0,
    squeezeThreshold: 0.5,
    maxAmplitude: 50,
    minBodyRatio: 60,
    enableFlatFilter: true,
    flatLookback: 50,
    flatThreshold: 5,
    checkEma80Conflict: false,
    sortMode: 'MOST',
    requireCrossing: true,
    requireAlignment: false,
    crossingDivergenceLogic: 'AND',
    enableDivergenceCrossCheck: true,
    divergenceLookbackBars: 20,
    enableSignalDeviationFilter: false,
    maxSignalDeviationPercent: 50,
    strictFiltering: true,
    patternGridWaitBars: DEFAULT_PATTERN_GRID_WAIT_BARS,
    strictVolWindow: 3,
    strictMinQuoteVolume: 100000,
    autoScaleTurnoverByTimeframe: true,
    baseTurnoverPerMinuteU: 10000,
    autoScaleAmplitudeByTimeframe: true,
    enableConsecutiveVolRise: true,
    consecutiveVolBars: 2,
    viewMode: 'ALL',
    syncDirectionFilterToList3: false,
    autoPopupMode: 'on_cross',
    enableEma30PreWait: true,
    ema30PreWaitBars: 5,
    maCrossMode: 'ema10_cross_ema30',
    enableEma10CrossEma30: true,
    enableSingleKCross4Ema: false,
    crossHoldBars: 4,
    requireFollowThroughCandleDirection: true,
    requireSignalBeyondCrossClose: true,
    regimeMode: 'auto',
    oiChange1hThresholdPct: 3.0,
    fundingRateThresholdPct: 0.025,
    ema20FilterMode: 'pullback_ema10',
    requireAntAccumulation: false,
    antLookbackBars: 16,
    antMinRSquared: 0.70,
    antMinTakerImbalancePct: 54,
    antMinSlopePct: 1.5,
    antMaxSlopePct: 7.0,
    antMinAvgTurnoverPerMinU: 5000
};

export const GrandCrossingModule: React.FC<Props> = ({ 
    networkStatus, candidates, onResultsUpdate, scanConfig, setScanConfig, setChartData, initialConfig, directMode = false, onLog, onRemoveSignalReady, strategyId, isBackground = false, activePositions, executeTradeSafe, onAllList2Update
}) => {
    
    // 🔒 [DATA INTEGRITY]: 列表2直接无缝承接列表1（市场初筛）推送的全部候选币种进行全周期多维穿透扫描
    const { 
        config, setConfig, list2, status, scanText, countdowns, tfCounts, activeScanTfs, scanningSymbols, lastScanTime, diagnostics, totalScanCount, scanStats, removeItem, clearItems, removeSignal, diagnoseSingleSymbol
    } = useGrandCrossing(candidates || [], initialConfig || DEFAULT_CONFIG, directMode, onLog, strategyId, scanConfig);

    const onRemoveSignalReadyRef = React.useRef(onRemoveSignalReady);
    onRemoveSignalReadyRef.current = onRemoveSignalReady;

    const onResultsUpdateRef = React.useRef(onResultsUpdate);
    onResultsUpdateRef.current = onResultsUpdate;

    const onAllList2UpdateRef = React.useRef(onAllList2Update);
    onAllList2UpdateRef.current = onAllList2Update;

    // Expose removeSignal to parent
    useEffect(() => {
        if (onRemoveSignalReadyRef.current && removeSignal) {
            onRemoveSignalReadyRef.current(removeSignal);
        }
    }, [removeSignal]);

    // ⚡ [全域缓存总线联动]: 实时同步列表2勾选周期给全局中央缓存引擎
    useEffect(() => {
        if (typeof window !== 'undefined' && config?.timeframes && config.timeframes.length > 0) {
            (window as any).SAVIOR_LIST2_ACTIVE_TIMEFRAMES = config.timeframes;
        }
    }, [config?.timeframes]);

    // 🔗 [STRICT RULES 场景自动联动]: 当处于 auto 模式时，监听列表1场景变化或旧配置首次补全，自动应用对应预设
    const detectedList1Regime = React.useMemo(() => detectList1RegimeMode(scanConfig), [scanConfig]);
    const lastDetectedRegimeRef = React.useRef<string | null>(null);
    useEffect(() => {
        const activeRegimeMode = config?.regimeMode ?? 'auto';
        const needsLegacyHydration =
            config?.oiChange1hThresholdPct === undefined ||
            config?.fundingRateThresholdPct === undefined ||
            config?.ema20FilterMode === undefined;

        if (activeRegimeMode === 'auto') {
            const regimeChanged =
                lastDetectedRegimeRef.current !== null &&
                lastDetectedRegimeRef.current !== detectedList1Regime;

            if (needsLegacyHydration || regimeChanged) {
                setConfig((prev) => applyStrictRegimePreset(prev, 'auto', scanConfig));
            }
        }
        lastDetectedRegimeRef.current = detectedList1Regime;
    }, [
        detectedList1Regime,
        config?.regimeMode,
        config?.oiChange1hThresholdPct,
        config?.fundingRateThresholdPct,
        config?.ema20FilterMode,
        scanConfig,
        setConfig,
    ]);

    // Active open position symbols for position standby buffer (stabilized string hash key to avoid Set reference churn)
    const openPositionSymbolsKey = React.useMemo(() => {
        const arr: string[] = [];
        (activePositions || []).forEach(p => {
            if (p && p.symbol) {
                const isHolding = (typeof p.amount === 'number' && p.amount > 0) ||
                                  (typeof p.contracts === 'number' && Math.abs(p.contracts) > 0) ||
                                  (typeof p.positionAmt === 'number' && Math.abs(p.positionAmt) > 0);
                if (isHolding) {
                    arr.push(normalizeSymbol(p.symbol));
                }
            }
        });
        return arr.sort().join(',');
    }, [activePositions]);

    const openPositionSymbols = React.useMemo(() => {
        return new Set(openPositionSymbolsKey ? openPositionSymbolsKey.split(',') : []);
    }, [openPositionSymbolsKey]);

    // 🔒 [USER MANDATORY RULE - 列表2独立生命周期与信号存续]:
    // 只要进入列表2的币种与信号，其存续期完全由“信号存续/寿命根数”(newModeRetention)独立控制。
    const sanitizedList2 = React.useMemo(() => {
        const retention = config?.newModeRetention ?? 9;
        const now = Date.now();
        const getTfM = (tf: string) => {
            const unit = tf.slice(-1);
            const val = parseInt(tf);
            if (unit === 's') return val / 60;
            if (unit === 'm') return val;
            if (unit === 'h') return val * 60;
            if (unit === 'd') return val * 1440;
            return 15;
        };

        return (list2 || [])
            .filter(item => item && item.symbol)
            .map(item => {
                if (!item.groupedResults || item.groupedResults.length === 0) return null;
                const unexpiredGrouped = item.groupedResults
                    .filter(r => {
                        const sigT = r.crossingTimes && r.crossingTimes.length > 0 ? Math.max(...r.crossingTimes) : (r.signalTime ?? 0);
                        const tfM = getTfM(r.tf || '15m');
                        const rtLag = (sigT > 0 && tfM > 0) ? (now - sigT) / (tfM * 60 * 1000) : (r.lag || 0);
                        const effLag = Math.max(r.lag || 0, rtLag);
                        return effLag < retention;
                    })
                    .map(r => applyPatternGridWaitWindowToList2Result(r, config, now))
                    .filter(ev => ev.keepInList2)
                    .map(ev => ev.result);
                if (unexpiredGrouped.length === 0) return null;
                return {
                    ...item,
                    groupedResults: unexpiredGrouped
                };
            })
            .filter(Boolean) as ScannerItem[];
    }, [list2, config?.newModeRetention, config?.patternGridWaitBars, config?.strictFiltering]);

    // --- SYNC OUTPUT (All non-pending signals pass to List 3, EXCLUDING open position symbols) ---
    const lastListSigRef = React.useRef<string>('');
    useEffect(() => {
        let outputList = sanitizedList2 || [];

        // 🔒 [持仓避让门禁]：已开仓持仓的币种暂不向列表3推送下发，避让至列表2底部临时存放表，防止重复开仓
        outputList = outputList.filter(item => {
            const norm = normalizeSymbol(item.symbol);
            return !openPositionSymbols.has(norm);
        });

        // 🔒 [USER MANDATORY RULE] 列表3承接列表2所有“非待定、非折叠等待且通过最终信号K线组合门禁”的数据
        outputList = outputList.map(item => {
            if (!item || !item.groupedResults || item.groupedResults.length === 0) return null;
            const validResults = item.groupedResults.filter(
                r => !r.isPendingGray && !r.isPreWaitEma30 && !r.isWaitDivergencePending && validateList2GroupedResultAlignment(r).passed
            );
            if (validResults.length === 0) return null;
            return {
                ...item,
                groupedResults: validResults
            };
        }).filter(Boolean) as ScannerItem[];

        // 🔒 [方向严格门禁] 若列表2指定了 [多] (LONG) 或 [空] (SHORT)，则无论独立同步开关状态如何，均严格只向下游列表3输送对应方向的标的与内部周期信号
        const activeDir = config?.viewMode || 'ALL';
        if (activeDir === 'LONG' || activeDir === 'SHORT') {
            outputList = outputList.map(item => {
                if (!item || !item.groupedResults) return null;
                // 仅保留与筛选方向完全一致的周期信号
                const matchingResults = item.groupedResults.filter(r => r.direction === activeDir);
                if (matchingResults.length === 0) return null;
                // 选取首选方向一致的最新信号作为主呈现，更新 item.direction 与周期列表
                const primaryResult = matchingResults[0];
                return {
                    ...item,
                    direction: activeDir,
                    tf: primaryResult.tf || item.tf,
                    groupedResults: matchingResults
                };
            }).filter(Boolean) as ScannerItem[];
        }

        // 🔒 [STRUCTURAL SIGNATURE]: 仅在结构性标的、周期、方向或待定状态发生实质变更时向下游派发，彻底隔离毫秒级行情报价波动导致的循环重渲染
        const sig = outputList.map(item => {
            const sigs = (item.groupedResults || [])
                .map(r => `${r.tf}_${r.direction}_${r.isPendingGray ? 1 : 0}_${r.signalTime ?? 0}_${r.crossType || ''}_${(r.triggerSources || []).join('+')}`)
                .join(';');
            return `${item.symbol}:${item.direction}:${sigs}`;
        }).join('|');

        if (sig !== lastListSigRef.current) {
            lastListSigRef.current = sig;
            onResultsUpdateRef.current?.(outputList);
        }
    }, [sanitizedList2, config?.syncDirectionFilterToList3, config?.viewMode, openPositionSymbolsKey]);

    // 🔍 只读全量列表2快照同步（包含蓄势等待/等待发散/变灰待定/持仓避让，仅用于漏斗卡点透视，不影响任何下游流转）
    const lastAllList2SigRef = React.useRef<string>('');
    useEffect(() => {
        if (isBackground || !onAllList2UpdateRef.current) return;
        const listSig = (sanitizedList2 || []).map(item => {
            const sigs = (item.groupedResults || [])
                .map(r => `${r.tf}_${r.direction}_${r.isPendingGray ? 1 : 0}_${r.isPreWaitEma30 ? 1 : 0}_${r.isWaitDivergencePending ? 1 : 0}_${r.signalTime ?? 0}`)
                .join(';');
            return `${item.symbol}:${item.direction}:${item.isPreWaitEma30 ? 1 : 0}:${sigs}`;
        }).join('|');
        const cfgSig = `${config?.viewMode || 'ALL'}_${config?.syncDirectionFilterToList3 ? 1 : 0}_${config?.enableEma30PreWait ? 1 : 0}_${(config?.timeframes || []).join(',')}`;
        const fullSig = `${cfgSig}::${listSig}`;
        if (fullSig !== lastAllList2SigRef.current) {
            lastAllList2SigRef.current = fullSig;
            onAllList2UpdateRef.current(sanitizedList2, config);
        }
    }, [isBackground, sanitizedList2, config]);

    // --- LOCAL UI STATE ---
    const [activeFilterTf, setActiveFilterTf] = useState<string | null>(null);
    const [isLocked, setIsLocked] = useState(false);

    // --- HANDLERS ---
    const handleTfInteraction = (tf: string, type: 'SINGLE' | 'LONG_2' | 'LONG_3' | 'RESET') => {
        if (type === 'RESET') { 
            setActiveFilterTf(null); 
            setIsLocked(false); 
        } else if (type === 'SINGLE') {
            // Toggle timeframe activation in config
            setConfig(p => ({
                ...p, 
                timeframes: p.timeframes.includes(tf) 
                    ? p.timeframes.filter(t => t !== tf) 
                    : [...p.timeframes, tf]
            }));
        } else if (type === 'LONG_3') { 
            setActiveFilterTf(tf); 
            setIsLocked(true); 
        } else if (type === 'LONG_2') { 
            setActiveFilterTf(activeFilterTf === tf ? null : tf); 
            setIsLocked(false); 
        }
    };

    // Filter list for display (memoized to prevent child prop reference churn)
    const filteredList = React.useMemo(() => {
        let list = activeFilterTf 
            ? sanitizedList2.filter(item => item.groupedResults?.some(r => r.tf === activeFilterTf))
            : sanitizedList2;

        const activeViewMode = config?.viewMode || 'ALL';
        if (activeViewMode === 'LONG') {
            return list.map(item => {
                const longResults = (item.groupedResults || []).filter(r => r.direction === 'LONG');
                return {
                    ...item,
                    direction: 'LONG' as const,
                    groupedResults: longResults
                };
            }).filter(item => item.groupedResults && item.groupedResults.length > 0);
        } else if (activeViewMode === 'SHORT') {
            return list.map(item => {
                const shortResults = (item.groupedResults || []).filter(r => r.direction === 'SHORT');
                return {
                    ...item,
                    direction: 'SHORT' as const,
                    groupedResults: shortResults
                };
            }).filter(item => item.groupedResults && item.groupedResults.length > 0);
        }
        return list;
    }, [sanitizedList2, activeFilterTf, config?.viewMode]);

    if (isBackground) {
        return null;
    }

    return (
        <List2_GrandCrossing 
            networkStatus={networkStatus}
            config={config} setConfig={setConfig}
            scanConfig={scanConfig} setScanConfig={setScanConfig}
            countdowns={countdowns} tfCounts={tfCounts}
            activeFilterTf={activeFilterTf} isLocked={isLocked}
            onTfInteraction={handleTfInteraction}
            filteredList2={filteredList}
            allList2={sanitizedList2}
            setChartData={setChartData}
            pollingStatus={status === 'SCANNING' ? scanText : (lastScanTime ? `最后扫描: ${new Date(lastScanTime).toLocaleTimeString()}` : undefined)}
            activeScanTfs={activeScanTfs}
            scanningSymbols={scanningSymbols}
            diagnostics={diagnostics}
            totalScanCount={totalScanCount}
            scanStats={scanStats}
            onRemoveItem={removeItem}
            onClearItems={clearItems}
            activePositions={activePositions}
            onDiagnoseSingleSymbol={diagnoseSingleSymbol}
            executeTradeSafe={executeTradeSafe}
            strategyId={strategyId}
        />
    );
};
