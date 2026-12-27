
import React, { useState, useMemo, useEffect, useRef } from 'react';
import { List2Config, ScannerItem, ScanConfig, COLUMN_WIDTH_CLASS } from '../../../components/Scanner/scannerTypes';
import { List2Control } from './Control';
import { List2Item } from './Item';
import { Shield, Loader2, Layers, TrendingUp, TrendingDown, Maximize2, Trash2, AlertCircle, History, ArrowUpDown, Lock, Tv, Clock, Zap, X, Search, Copy, Check } from 'lucide-react';
import { ScannerVisualizerModal } from '../../../components/ScannerVisualizerModal';
import { ScannerHistoryModal, useAutoHistoryLogger } from '../../momentum-audit/components/ScannerHistoryModal';
import { TimeframeDiagnosticRecord } from '../types';
import { normalizeSymbol } from '../../../services/symbolUtils';
import KlineChartModal from '../../../components/KlineChartModal';
import { audioService } from '../../../services/audioService';
import { TriggerSourceBadges } from '../../../components/TriggerSourceBadges';
import { resolveTriggerSourcesFromGroupedResult, resolveTriggerSourcesFromItem } from '../../../services/triggerSourceUtils';

interface Props {
    networkStatus?: 'healthy' | 'delayed' | 'disconnected';
    config: List2Config;
    setConfig: React.Dispatch<React.SetStateAction<List2Config>>;
    scanConfig: ScanConfig;
    setScanConfig: React.Dispatch<React.SetStateAction<ScanConfig>>;
    countdowns: Record<string, string>; 
    tfCounts: Record<string, number>; 
    activeFilterTf: string | null;
    isLocked: boolean;
    onTfInteraction: (tf: string, type: 'SINGLE' | 'LONG_2' | 'LONG_3' | 'RESET') => void;
    filteredList2: ScannerItem[];
    allList2?: ScannerItem[];
    setChartData: (data: any) => void;
    pollingStatus?: string; 
    activeScanTfs?: Set<string>; // New prop
    scanningSymbols?: Record<string, string>;
    diagnostics?: Record<string, TimeframeDiagnosticRecord>;
    totalScanCount?: number;
    scanStats?: {
        ok: number;
        failed: number;
        retried: number;
        perTfOk?: Record<string, number>;
        perTfFailed?: Record<string, number>;
        lastError?: string;
        lastErrorTf?: string;
        lastErrorSymbol?: string;
        lastErrorAt?: number;
    };
    onRemoveItem: (symbol: string) => void;
    onClearItems: () => void;
    activePositions?: any[];
    onDiagnoseSingleSymbol?: (symbol: string, tf: string) => Promise<{ reportText: string; summaryPass: boolean }>;
    executeTradeSafe?: (symbol: string, side: any, price: number, reason: string, signalTf?: string, signalCandle?: any, entryEmas?: any) => boolean;
    strategyId?: string;
}

const TF_ORDER = ['1m', '3m', '5m', '10m', '15m', '30m', '1h', '2h', '4h', '8h', '1d', '3d'];
const getTfWeight = (tf: string) => {
    const idx = TF_ORDER.indexOf(tf);
    return idx !== -1 ? idx : 99;
};

const List2_GrandCrossing: React.FC<Props> = ({ networkStatus = 'disconnected', config, setConfig, scanConfig, setScanConfig, countdowns, tfCounts, activeFilterTf, isLocked, onTfInteraction, filteredList2, allList2, setChartData, pollingStatus, activeScanTfs, scanningSymbols, diagnostics, totalScanCount = 0, scanStats, onRemoveItem, onClearItems, activePositions, onDiagnoseSingleSymbol, executeTradeSafe, strategyId }) => {
    
    // Auto History Logger for List 2 (Grand Crossing) - track all active signals across all timeframes
    useAutoHistoryLogger('LIST2', allList2 || filteredList2 || []);

    // View Mode State: ALL | LONG | SHORT (synced with config, fallback to 'ALL')
    const viewMode = config?.viewMode || 'ALL';
    const setViewMode = (mode: 'ALL' | 'LONG' | 'SHORT') => {
        setConfig(prev => ({ ...prev, viewMode: mode }));
    };
    const [showVisualizer, setShowVisualizer] = useState(false);
    const [showHistory, setShowHistory] = useState(false);
    const [isHoldingStandbyExpanded, setIsHoldingStandbyExpanded] = useState(true);
    const [isPreWaitExpanded, setIsPreWaitExpanded] = useState(true);

    // 🔍 单币漏扫按需精准诊断轻量状态
    const [showDiagModal, setShowDiagModal] = useState(false);
    const [diagInputSymbol, setDiagInputSymbol] = useState('');
    const [diagSelectedTf, setDiagSelectedTf] = useState<string>('15m');
    const [isDiagnosing, setIsDiagnosing] = useState(false);
    const [diagReportText, setDiagReportText] = useState<string>('');
    const [diagPassed, setDiagPassed] = useState<boolean | null>(null);
    const [diagCopied, setDiagCopied] = useState(false);

    const handleRunSingleDiagnosis = async () => {
        if (!onDiagnoseSingleSymbol) return;
        const clean = diagInputSymbol.trim().toUpperCase();
        if (!clean) return;
        setIsDiagnosing(true);
        setDiagCopied(false);
        try {
            const res = await onDiagnoseSingleSymbol(clean, diagSelectedTf);
            setDiagReportText(res.reportText);
            setDiagPassed(res.summaryPass);
        } catch (err: any) {
            setDiagReportText(`诊断执行异常: ${err?.message || '未知错误'}`);
            setDiagPassed(false);
        } finally {
            setIsDiagnosing(false);
        }
    };

    const handleCopyDiagReport = () => {
        if (!diagReportText) return;
        navigator.clipboard?.writeText(diagReportText);
        setDiagCopied(true);
        setTimeout(() => setDiagCopied(false), 2000);
    };

    // --- 🖥️ LIST 2 AUTO K-LINE POPUP STATE & TIMER (5-Minute Inactivity Countdown) ---
    type AutoPopupTriggerMode = 'on_cross' | 'on_all_filters_passed';
    const [enableAutoPopup, setEnableAutoPopup] = useState<boolean>(() => {
        if (config?.enableAutoPopup !== undefined) return config.enableAutoPopup;
        try {
            return localStorage.getItem('SAVIOR_LIST2_AUTO_POPUP') === 'true';
        } catch (e) {
            return false;
        }
    });

    const [autoPopupMode, setAutoPopupMode] = useState<AutoPopupTriggerMode>(() => {
        if (config?.autoPopupMode === 'on_all_filters_passed' || config?.autoPopupMode === 'on_cross') {
            return config.autoPopupMode;
        }
        try {
            return localStorage.getItem('SAVIOR_LIST2_AUTO_POPUP_MODE') === 'on_all_filters_passed'
                ? 'on_all_filters_passed'
                : 'on_cross';
        } catch (e) {
            return 'on_cross';
        }
    });

    useEffect(() => {
        if (config?.autoPopupMode === 'on_all_filters_passed' || config?.autoPopupMode === 'on_cross') {
            setAutoPopupMode(config.autoPopupMode);
        }
    }, [config?.autoPopupMode]);

    const [autoPopupItem, setAutoPopupItem] = useState<ScannerItem | null>(null);
    const [popupTimeLeft, setPopupTimeLeft] = useState<number>(300); // 300 seconds = 5 minutes
    const seenSignalKeysRef = useRef<Set<string>>(new Set());
    const isFirstLoadRef = useRef<boolean>(true);

    const isResultEligibleForPopup = (res: any, mode: AutoPopupTriggerMode): boolean => {
        if (!res) return false;
        if (mode === 'on_cross') return true;
        // 'on_all_filters_passed'：必须通过列表2当前启用的所有过滤条件（非未收盘待定、非折叠等待、非等待发散、严格过滤达标）
        if (res.isPendingGray || res.isPreWaitEma30 || res.isWaitDivergencePending) return false;
        if (res.isAntAccumulation || res.crossType === 'ant_accumulation') return true;
        if (config?.strictFiltering) {
            if (res.ampValid === false || res.volValid === false || res.bodyValid === false) return false;
        }
        return true;
    };

    const isLegacyItemEligibleForPopup = (item: ScannerItem, mode: AutoPopupTriggerMode): boolean => {
        if (mode === 'on_cross') return true;
        return !item.isPreWaitEma30;
    };

    const seedExistingSignalsForMode = (list: ScannerItem[], mode: AutoPopupTriggerMode) => {
        list.forEach(item => {
            if (!item || !item.symbol) return;
            const norm = normalizeSymbol(item.symbol);
            if (item.groupedResults && item.groupedResults.length > 0) {
                item.groupedResults.forEach(r => {
                    if (r.direction && isResultEligibleForPopup(r, mode)) {
                        const tf = r.tf || item.tf || '15m';
                        const sigT = r.signalTime || r.triggerBarTime || (r.crossingTimes && r.crossingTimes.length > 0 ? Math.max(...r.crossingTimes) : 0);
                        seenSignalKeysRef.current.add(`${norm}-${tf}-${r.direction}-${sigT}:${mode}`);
                    }
                });
            } else if (item.direction && isLegacyItemEligibleForPopup(item, mode)) {
                const tf = item.tf || '15m';
                seenSignalKeysRef.current.add(`${norm}-${tf}-${item.direction}-0:${mode}`);
            } else if (isLegacyItemEligibleForPopup(item, mode)) {
                seenSignalKeysRef.current.add(`${norm}:${mode}`);
            }
        });
    };

    // Toggle switch handler
    const handleToggleAutoPopup = () => {
        const nextVal = !enableAutoPopup;
        setEnableAutoPopup(nextVal);
        if (!nextVal) {
            setAutoPopupItem(null);
        }
        try {
            localStorage.setItem('SAVIOR_LIST2_AUTO_POPUP', String(nextVal));
        } catch (e) {}
        setConfig(prev => ({ ...prev, enableAutoPopup: nextVal }));
    };

    const handleSelectAutoPopupMode = (nextMode: AutoPopupTriggerMode) => {
        setAutoPopupMode(nextMode);
        try {
            localStorage.setItem('SAVIOR_LIST2_AUTO_POPUP_MODE', nextMode);
        } catch (e) {}
        setConfig(prev => ({ ...prev, autoPopupMode: nextMode }));
        // 切换模式时将当前已在榜并已符合新模式的信号标记为已见过，避免历史信号瞬间连弹
        seedExistingSignalsForMode(allList2 || filteredList2 || [], nextMode);
    };

    // Track new coins/signals entering List 2 and pop up K-line according to autoPopupMode and viewMode (ALL | LONG | SHORT)
    useEffect(() => {
        const currentList = allList2 || filteredList2 || [];
        if (!currentList || currentList.length === 0) return;

        // On initial mount, seed seenSignalKeysRef with existing eligible signal keys so page refresh doesn't trigger mass popups
        if (isFirstLoadRef.current) {
            seedExistingSignalsForMode(currentList, autoPopupMode);
            isFirstLoadRef.current = false;
            return;
        }

        // Prevent unbounded memory growth in long-running sessions
        if (seenSignalKeysRef.current.size > 5000) {
            const recent = Array.from(seenSignalKeysRef.current).slice(-2500);
            seenSignalKeysRef.current = new Set(recent);
        }

        // Detect new eligible signals appearing in List 2
        for (const item of currentList) {
            if (!item || !item.symbol) continue;
            const norm = normalizeSymbol(item.symbol);
            const results = item.groupedResults || [];

            if (results.length > 0) {
                for (const r of results) {
                    if (!isResultEligibleForPopup(r, autoPopupMode)) continue;

                    const dir = r.direction || 'LONG';
                    const tf = r.tf || item.tf || '15m';
                    const sigT = r.signalTime || r.triggerBarTime || (r.crossingTimes && r.crossingTimes.length > 0 ? Math.max(...r.crossingTimes) : 0);
                    const signalKey = `${norm}-${tf}-${dir}-${sigT}:${autoPopupMode}`;

                    if (!seenSignalKeysRef.current.has(signalKey)) {
                        seenSignalKeysRef.current.add(signalKey);

                        // 🔒 [USER MANDATORY RULE]: 配合方向选项 (ALL | LONG | SHORT)
                        // 当只选多 (LONG) 时只弹出向上发散(多)的K线图，当只选空 (SHORT) 时只弹出向下发散(空)的K线图
                        const isDirectionMatch = viewMode === 'ALL' || viewMode === dir;

                        if (enableAutoPopup && isDirectionMatch) {
                            const matchingResults = results.filter(
                                res => (viewMode === 'ALL' || res.direction === dir) && isResultEligibleForPopup(res, autoPopupMode)
                            );
                            const popupItemToSet: ScannerItem = {
                                ...item,
                                direction: dir,
                                tf,
                                groupedResults: matchingResults.length > 0 ? matchingResults : [r]
                            };
                            setAutoPopupItem(popupItemToSet);
                            setPopupTimeLeft(300); // 300 seconds (5 minutes)
                            try {
                                const dirText = dir === 'LONG' ? '多头' : '空头';
                                const modePrefix = autoPopupMode === 'on_all_filters_passed' ? '全过达标' : '均线穿越';
                                audioService.speak(`列表2${modePrefix}${dirText}自动弹窗: ${norm}`, true);
                            } catch (e) {}
                            return;
                        }
                    }
                }
            } else if (isLegacyItemEligibleForPopup(item, autoPopupMode)) {
                const dir = item.direction || 'LONG';
                const tf = item.tf || '15m';
                const signalKey = `${norm}-${tf}-${dir}-0:${autoPopupMode}`;
                if (!seenSignalKeysRef.current.has(signalKey)) {
                    seenSignalKeysRef.current.add(signalKey);
                    const isDirectionMatch = viewMode === 'ALL' || viewMode === dir;
                    if (enableAutoPopup && isDirectionMatch) {
                        setAutoPopupItem(item);
                        setPopupTimeLeft(300);
                        try {
                            const dirText = dir === 'LONG' ? '多头' : '空头';
                            const modePrefix = autoPopupMode === 'on_all_filters_passed' ? '全过达标' : '均线穿越';
                            audioService.speak(`列表2${modePrefix}${dirText}自动弹窗: ${norm}`, true);
                        } catch (e) {}
                        return;
                    }
                }
            }
        }
    }, [filteredList2, allList2, enableAutoPopup, autoPopupMode, config?.strictFiltering, viewMode]);

    // 5-minute countdown timer (Auto close after 300s of inactivity)
    useEffect(() => {
        if (!autoPopupItem) return;

        const timer = setInterval(() => {
            setPopupTimeLeft(prev => {
                if (prev <= 1) {
                    return 0;
                }
                return prev - 1;
            });
        }, 1000);

        return () => clearInterval(timer);
    }, [autoPopupItem]);

    useEffect(() => {
        if (popupTimeLeft === 0 && autoPopupItem) {
            setAutoPopupItem(null);
        }
    }, [popupTimeLeft, autoPopupItem]);

    // Reset timer back to 300s on user operation inside modal
    const handleModalInteraction = () => {
        setPopupTimeLeft(300);
    };

    // 🛡️ [方案 1: DOM 节点防爆与按需物理渲染上限 - 默认初始显示前 30 个信号卡片]
    const [visibleCount, setVisibleCount] = useState(30);
    const [visiblePreWaitCount, setVisiblePreWaitCount] = useState(30);
    const [visibleStandbyCount, setVisibleStandbyCount] = useState(30);

    // Separate Lists and filter groupedResults by direction for strict separation with 100% deduplication
    const { longs, shorts } = useMemo(() => {
        const l: ScannerItem[] = [];
        const s: ScannerItem[] = [];
        const seenLongs = new Set<string>();
        const seenShorts = new Set<string>();

        (filteredList2 || []).forEach(item => {
            if (!item || !item.symbol) return;
            const norm = normalizeSymbol(item.symbol);
            const longResults = (item.groupedResults || []).filter(r => r.direction === 'LONG');
            const shortResults = (item.groupedResults || []).filter(r => r.direction === 'SHORT');

            if (longResults.length > 0 && !seenLongs.has(norm)) {
                seenLongs.add(norm);
                l.push({
                    ...item,
                    direction: 'LONG',
                    groupedResults: longResults
                });
            }
            if (shortResults.length > 0 && !seenShorts.has(norm)) {
                seenShorts.add(norm);
                s.push({
                    ...item,
                    direction: 'SHORT',
                    groupedResults: shortResults
                });
            }
        });
        return { longs: l, shorts: s };
    }, [filteredList2]);

    const allDeduped = useMemo(() => {
        const seen = new Set<string>();
        const res: ScannerItem[] = [];
        (filteredList2 || []).forEach(item => {
            if (!item || !item.symbol) return;
            const norm = normalizeSymbol(item.symbol);
            if (!seen.has(norm)) {
                seen.add(norm);
                res.push(item);
            }
        });
        return res;
    }, [filteredList2]);

    // Determine display list
    const rawDisplayList = viewMode === 'LONG' ? longs : viewMode === 'SHORT' ? shorts : allDeduped;

    // 📊 列表2 智能排序计算（支持 最新、最多、K线周期从小到大/从大到小）
    const displayList = useMemo(() => {
        const list = [...rawDisplayList];
        const mode = config?.sortMode || 'LATEST';
        const isDesc = config?.tfSortOrder === 'desc';

        list.sort((a, b) => {
            if (mode === 'MOST') {
                const countA = a.groupedResults?.length || 0;
                const countB = b.groupedResults?.length || 0;
                if (countA !== countB) return countB - countA;
            } else if (mode === 'TIMEFRAME') {
                const getWeights = (item: ScannerItem) => {
                    if (!item.groupedResults || item.groupedResults.length === 0) return [99];
                    return item.groupedResults.map(r => getTfWeight(r.tf || '15m'));
                };
                const weightA = isDesc ? Math.max(...getWeights(a)) : Math.min(...getWeights(a));
                const weightB = isDesc ? Math.max(...getWeights(b)) : Math.min(...getWeights(b));
                if (weightA !== weightB) {
                    return isDesc ? weightB - weightA : weightA - weightB;
                }
            }

            // 默认 / 最新模式：按最新信号K线或最小滞后根数 (lag) 排序
            const getMinLag = (item: ScannerItem) => {
                if (!item.groupedResults || item.groupedResults.length === 0) return 999;
                return Math.min(...item.groupedResults.map(r => r.lag ?? 999));
            };
            return getMinLag(a) - getMinLag(b);
        });

        return list;
    }, [rawDisplayList, config?.sortMode, config?.tfSortOrder]);

    // Active open position symbols for position standby buffer
    const openPositionSymbols = useMemo(() => {
        const set = new Set<string>();
        (activePositions || []).forEach(p => {
            if (p && p.symbol) {
                const isHolding = (typeof p.amount === 'number' && p.amount > 0) ||
                                  (typeof p.contracts === 'number' && Math.abs(p.contracts) > 0) ||
                                  (typeof p.positionAmt === 'number' && Math.abs(p.positionAmt) > 0);
                if (isHolding) {
                    set.add(normalizeSymbol(p.symbol));
                }
            }
        });
        return set;
    }, [activePositions]);

    // Separate displayList into normalList, holdingStandbyList and preWaitList (EMA10穿EMA30折叠等待蓄势区)
    const { normalList, holdingStandbyList, preWaitList } = useMemo(() => {
        const norm: ScannerItem[] = [];
        const hold: ScannerItem[] = [];
        const preWait: ScannerItem[] = [];

        (displayList || []).forEach(item => {
            if (!item || !item.symbol) return;
            const normSym = normalizeSymbol(item.symbol);
            if (openPositionSymbols.has(normSym)) {
                hold.push(item);
                return;
            }
            // 若全部周期结果均为 EMA10穿EMA30折叠等待蓄势状态，则归入 preWaitList
            const isAllPreWait = item.groupedResults && item.groupedResults.length > 0 && item.groupedResults.every(r => !!r.isPreWaitEma30);
            if (isAllPreWait) {
                preWait.push(item);
            } else {
                norm.push(item);
            }
        });
        return { normalList: norm, holdingStandbyList: hold, preWaitList: preWait };
    }, [displayList, openPositionSymbols]);

    // 阶段统计（正式已达标 vs 蓄势待命 vs 观察待定 vs 持仓避让）
    const stageCounts = useMemo(() => {
        let formal = 0;
        let observe = 0;
        normalList.forEach(item => {
            const g = item.groupedResults || [];
            const hasFormal = g.some(r => !r.isPreWaitEma30 && !r.isWaitDivergencePending && !r.isPendingGray);
            if (hasFormal) formal++;
            else observe++;
        });
        return {
            formal,
            preWait: preWaitList.length,
            observe,
            holding: holdingStandbyList.length
        };
    }, [normalList, preWaitList, holdingStandbyList]);

    // Defensive: Handle missing config
    if (!config) return <div className="p-4 text-xs text-red-500">List 2 Config Error</div>;

    return (
        <div className="flex flex-col h-full bg-slate-900 border-r border-slate-800 flex-[1.3] min-w-[320px] 2xl:min-w-[350px]">
            
            {/* Polling Status Bar */}
            {pollingStatus && (
                <div className="bg-indigo-900/20 border-b border-indigo-500/20 px-2 py-1 text-[9px] text-indigo-300 flex items-center justify-between gap-1.5 flex-wrap animate-in fade-in">
                    <div className="flex items-center gap-1 min-w-0">
                        {pollingStatus.includes('最后扫描') ? null : <Loader2 size={8} className="animate-spin shrink-0"/>}
                        <span className="font-bold shrink-0">{pollingStatus.includes('最后扫描') ? '轮询待机中:' : '基于时间切片轮询中:'}</span>
                        <span className="opacity-80 truncate max-w-[120px]">{pollingStatus}</span>
                    </div>
                    {scanStats && (scanStats.ok > 0 || scanStats.failed > 0 || scanStats.retried > 0) && (() => {
                        const tfSummary = TF_ORDER
                            .filter(tf => (scanStats.perTfOk?.[tf] || 0) > 0 || (scanStats.perTfFailed?.[tf] || 0) > 0)
                            .map(tf => `${tf}:✓${scanStats.perTfOk?.[tf] || 0}${(scanStats.perTfFailed?.[tf] || 0) > 0 ? `/✗${scanStats.perTfFailed?.[tf]}` : ''}`)
                            .join('  ');
                        const errTip = scanStats.lastError
                            ? `最近异常 (${scanStats.lastErrorSymbol || ''} ${scanStats.lastErrorTf || ''}): ${scanStats.lastError}`
                            : '多周期扫描运行正常';
                        const fullTip = tfSummary ? `${errTip}\n各周期覆盖: ${tfSummary}` : errTip;
                        return (
                            <div
                                className="flex items-center gap-1.5 font-mono text-[8.5px] shrink-0"
                                title={fullTip}
                            >
                                <span className="text-emerald-300/90">已扫:{scanStats.ok}</span>
                                {scanStats.retried > 0 && (
                                    <span className="text-amber-300/90">重试:{scanStats.retried}</span>
                                )}
                                {scanStats.failed > 0 && (
                                    <span className="text-rose-300 font-bold">异常:{scanStats.failed}</span>
                                )}
                            </div>
                        );
                    })()}
                </div>
            )}

            <List2Control
                config={config} setConfig={setConfig} 
                scanConfig={scanConfig} setScanConfig={setScanConfig}
                countdowns={countdowns} tfCounts={tfCounts} 
                activeFilterTf={activeFilterTf} isLocked={isLocked} onTfInteraction={onTfInteraction}
                activeScanTfs={activeScanTfs}
                scanningSymbols={scanningSymbols}
                pollingStatus={pollingStatus}
                diagnostics={diagnostics}
                totalScanCount={totalScanCount}
                list2Items={allList2 || filteredList2}
                setChartData={setChartData}
                strategyId={strategyId}
            />
            
            {/* Header & Filter Tabs */}
            <div className="bg-slate-950/50 border-b border-slate-800 sticky top-0 z-10 flex flex-col">
                {/* Title */}
                <div className="px-3 py-2 flex flex-wrap items-center justify-between gap-1.5">
                    <div className="text-[10px] font-bold text-slate-500 uppercase flex items-center gap-1.5 shrink-0">
                        <Shield size={12} className="text-indigo-500"/> 
                        <span>2. 绝对防御</span>
                    </div>
                    <div className="flex flex-wrap items-center justify-end gap-1">
                        <button
                            type="button"
                            onClick={handleToggleAutoPopup}
                            className={`flex items-center gap-1 px-2 py-1 rounded border text-[10px] font-bold transition-all cursor-pointer ${
                                enableAutoPopup 
                                    ? 'bg-indigo-900/50 text-indigo-300 border-indigo-500/60 shadow-[0_0_8px_rgba(99,102,241,0.3)]' 
                                    : 'bg-slate-800 text-slate-500 border-slate-700 hover:text-slate-300'
                            }`}
                            title={enableAutoPopup
                                ? `自动弹窗已开启 (${autoPopupMode === 'on_all_filters_passed' ? '全过再弹：通过列表2全部过滤条件后再弹K线图' : '穿越即弹：均线穿越即弹K线图'})`
                                : "点击开启：列表2触发信号时自动在桌面上弹出K线图5分钟 (无操作自动关闭)"}
                        >
                            <Tv size={12} className={enableAutoPopup ? "text-indigo-400 animate-pulse" : "text-slate-500"} />
                            <span>自动弹窗: {enableAutoPopup ? '开' : '关'}</span>
                        </button>
                        {enableAutoPopup && (
                            <div className="flex items-center bg-slate-900 border border-indigo-500/40 rounded overflow-hidden shrink-0 animate-in fade-in">
                                <button
                                    type="button"
                                    onClick={() => handleSelectAutoPopupMode('on_cross')}
                                    className={`px-1.5 py-1 text-[9px] font-bold transition-colors cursor-pointer whitespace-nowrap ${
                                        autoPopupMode === 'on_cross'
                                            ? 'bg-indigo-600 text-white'
                                            : 'text-slate-400 hover:text-slate-200'
                                    }`}
                                    title="均线穿越即弹K线图"
                                >
                                    穿越即弹
                                </button>
                                <button
                                    type="button"
                                    onClick={() => handleSelectAutoPopupMode('on_all_filters_passed')}
                                    className={`px-1.5 py-1 text-[9px] font-bold transition-colors cursor-pointer whitespace-nowrap border-l border-slate-700/80 ${
                                        autoPopupMode === 'on_all_filters_passed'
                                            ? 'bg-emerald-600 text-white'
                                            : 'text-slate-400 hover:text-slate-200'
                                    }`}
                                    title="通过列表2全部过滤条件后再弹K线图"
                                >
                                    全过再弹
                                </button>
                            </div>
                        )}
                        <button 
                            onClick={(e) => {
                                e.stopPropagation();
                                onClearItems();
                            }}
                            className="flex items-center gap-1.5 px-2 py-1 bg-red-900/20 hover:bg-red-900/40 rounded border border-red-500/30 text-red-400 transition-all text-[10px] font-bold mr-1"
                            title="清空当前所有信号"
                        >
                            <Trash2 size={12} />
                            <span>清空</span>
                        </button>
                        <button 
                            onClick={() => {
                                if (activeFilterTf) setDiagSelectedTf(activeFilterTf);
                                else if (config?.timeframes?.length > 0 && !config.timeframes.includes(diagSelectedTf)) {
                                    setDiagSelectedTf(config.timeframes[0]);
                                }
                                setShowDiagModal(true);
                            }}
                            className="flex items-center gap-1 px-2 py-1 bg-amber-900/20 hover:bg-amber-900/40 rounded border border-amber-500/40 text-amber-300 transition-all text-[10px] font-bold mr-1 cursor-pointer"
                            title="按需对单个币种执行列表1→列表2全链路5层漏扫精准诊断"
                        >
                            <Search size={11} />
                            <span>漏扫诊断</span>
                        </button>
                        <button 
                            onClick={() => setShowHistory(true)}
                            className="flex items-center gap-1.5 px-2 py-1 bg-slate-800 hover:bg-emerald-900/50 rounded border border-emerald-500/30 text-emerald-500 transition-all text-[10px] font-bold mr-1"
                            title="查看历史记录"
                        >
                            <History size={12} />
                            <span>历史</span>
                        </button>
                        <button 
                            onClick={() => setShowVisualizer(true)}
                            className="flex items-center gap-1 px-2 py-1 bg-indigo-950/40 hover:bg-indigo-900/50 rounded text-indigo-300 hover:text-white transition-all border border-indigo-500/30 hover:border-indigo-400/60 text-[10px] font-bold cursor-pointer"
                            title="打开单图详看 / 多图网格快速扫图"
                        >
                            <Maximize2 size={11} />
                            <span>多图</span>
                        </button>
                    </div>
                </div>

                {showVisualizer && (
                    <ScannerVisualizerModal 
                        title="2. 绝对防御"
                        items={displayList.map(i => {
                            const tf = activeFilterTf || i.groupedResults?.[0]?.tf || i.tf || '15m';
                            const matchedRes = i.groupedResults?.find(r => r.tf === tf && (!i.direction || r.direction === i.direction))
                                || i.groupedResults?.find(r => r.tf === tf)
                                || i.groupedResults?.[0];
                            const targetDir: 'LONG' | 'SHORT' = (matchedRes?.direction || i.direction || 'LONG') === 'SHORT' ? 'SHORT' : 'LONG';
                            const signals: { time: number, type: 'LONG' | 'SHORT', isPreWait?: boolean }[] = [];
                            i.groupedResults?.forEach(res => {
                                const resDir: 'LONG' | 'SHORT' = (res.direction || 'LONG') === 'SHORT' ? 'SHORT' : 'LONG';
                                if (res.tf === tf && resDir === targetDir) {
                                    if (res.crossingTimes && res.crossingTimes.length > 0) {
                                        res.crossingTimes.forEach(t => {
                                            signals.push({ 
                                                time: t, 
                                                type: resDir,
                                                isPreWait: !!res.isPreWaitEma30
                                            });
                                        });
                                    } else if (res.signalTime && res.signalTime > 0) {
                                        signals.push({
                                            time: res.signalTime,
                                            type: resDir,
                                            isPreWait: !!res.isPreWaitEma30
                                        });
                                    }
                                }
                            });
                            const latestSigTime = signals.length > 0
                                ? Math.max(...signals.map(s => s.time))
                                : (matchedRes?.signalTime || undefined);
                            // 精准识别币种是否属于“蓄势折叠区 (预警待命)”
                            const isPreWaitItem = Boolean(
                                i.isPreWaitEma30 ||
                                (i as any).isPreWait ||
                                (i.groupedResults && i.groupedResults.length > 0 && i.groupedResults.every(r => !!r.isPreWaitEma30)) ||
                                preWaitList.some(p => p.symbol === i.symbol)
                            );
                            const g = i.groupedResults || [];
                            const hasFormal = g.some(r => !r.isPreWaitEma30 && !r.isWaitDivergencePending && !r.isPendingGray);
                            const isWaitDivItem = !isPreWaitItem && !hasFormal && g.some(r => !!r.isWaitDivergencePending);
                            const isGrayItem = !isPreWaitItem && !hasFormal && !isWaitDivItem && g.length > 0 && g.every(r => !!r.isPendingGray);
                            const stageLabel = isPreWaitItem
                                ? '蓄势等待'
                                : isWaitDivItem
                                    ? '等待发散'
                                    : isGrayItem
                                        ? '未收盘待定'
                                        : '正式达标';
                            const matchedSources = matchedRes
                                ? resolveTriggerSourcesFromGroupedResult(matchedRes)
                                : resolveTriggerSourcesFromItem(i, tf, targetDir);
                            return {
                                symbol: i.symbol,
                                timeframe: tf,
                                signals: signals,
                                direction: targetDir,
                                side: targetDir,
                                highlightTime: latestSigTime,
                                currentPrice: i.price,
                                showAuditLines: false,
                                entryPrice: i.price, // Same as currentPrice as list2 entry representation
                                isPreWait: isPreWaitItem,
                                isWaitDivergencePending: isWaitDivItem,
                                isPendingGray: isGrayItem,
                                stageLabel,
                                triggerSources: matchedSources,
                                source: isPreWaitItem ? 'list2_prewait' : 'list2',
                            };
                        })}
                        defaultTf={activeFilterTf || '15m'}
                        list2Config={config}
                        executeTradeSafe={executeTradeSafe}
                        onClose={() => setShowVisualizer(false)}
                    />
                )}
                {showHistory && <ScannerHistoryModal listType="LIST2" setChartData={setChartData} onClose={() => setShowHistory(false)} />}

                {/* Filter Tabs */}
                <div className="flex px-2 pb-2 gap-1">
                    <button 
                        onClick={() => setViewMode('ALL')}
                        className={`flex-1 py-1 rounded text-[9px] font-bold flex items-center justify-center gap-1 transition-all border ${
                            viewMode === 'ALL' 
                            ? 'bg-slate-700 text-white border-slate-600' 
                            : 'bg-slate-800 text-slate-500 border-slate-700 hover:text-slate-300'
                        }`}
                    >
                        <Layers size={10} /> 全部 ({(filteredList2 || []).length})
                    </button>
                    <button 
                        onClick={() => setViewMode('LONG')}
                        className={`flex-1 py-1 rounded text-[9px] font-bold flex items-center justify-center gap-1 transition-all border ${
                            viewMode === 'LONG' 
                            ? 'bg-emerald-900/40 text-emerald-400 border-emerald-500/50 shadow-[0_0_8px_rgba(16,185,129,0.2)]' 
                            : 'bg-slate-800 text-slate-500 border-slate-700 hover:text-emerald-400 hover:border-emerald-500/30'
                        }`}
                    >
                        <TrendingUp size={10} /> 多 ({longs.length})
                    </button>
                    <button 
                        onClick={() => setViewMode('SHORT')}
                        className={`flex-1 py-1 rounded text-[9px] font-bold flex items-center justify-center gap-1 transition-all border ${
                            viewMode === 'SHORT' 
                            ? 'bg-red-900/40 text-red-400 border-red-500/50 shadow-[0_0_8px_rgba(239,68,68,0.2)]' 
                            : 'bg-slate-800 text-slate-500 border-slate-700 hover:text-red-400 hover:border-red-500/30'
                        }`}
                    >
                        <TrendingDown size={10} /> 空 ({shorts.length})
                    </button>
                </div>

                {/* Live Stage Breakdown Summary */}
                <div className="px-2.5 pb-1.5 flex items-center justify-between flex-wrap gap-1 text-[9px] font-mono">
                    <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="px-1.5 py-0.5 rounded bg-emerald-950/50 border border-emerald-500/30 text-emerald-300 font-bold" title="已收盘确立，正在推送列表3">
                            正式 {stageCounts.formal}
                        </span>
                        <span className="px-1.5 py-0.5 rounded bg-cyan-950/50 border border-cyan-500/30 text-cyan-300 font-bold" title="均线穿越信号折叠等待区（EMA10穿EMA30 观察9宫格与顺势确认 / 蓄势待命），暂未推列表3">
                            等待 {stageCounts.preWait}
                        </span>
                        <span className="px-1.5 py-0.5 rounded bg-slate-800 border border-slate-700 text-slate-300 font-bold" title="等待发散或K线收盘待定，暂不推列表3">
                            观察 {stageCounts.observe}
                        </span>
                        {stageCounts.holding > 0 && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-950/50 border border-amber-500/30 text-amber-300 font-bold" title="已有持仓避让不重复推列表3">
                                避让 {stageCounts.holding}
                            </span>
                        )}
                    </div>
                    {viewMode !== 'ALL' && (
                        <span className={`px-1.5 py-0.5 rounded border font-bold ${viewMode === 'LONG' ? 'bg-emerald-950/60 border-emerald-500/40 text-emerald-300' : 'bg-rose-950/60 border-rose-500/40 text-rose-300'}`}>
                            仅推{viewMode === 'LONG' ? '多' : '空'}→L3
                        </span>
                    )}
                </div>

                {/* Sync Filter Switch */}
                <div className="flex items-center justify-between px-3 pb-2 pt-1 text-[10px] text-slate-400 border-t border-slate-800/40">
                    <span className="flex items-center gap-1">
                        <AlertCircle size={10} className="text-slate-500" />
                        <span>多空过滤同步至列表3</span>
                    </span>
                    <button
                        onClick={() => {
                            setConfig(prev => ({
                                ...prev,
                                syncDirectionFilterToList3: !prev.syncDirectionFilterToList3
                            }));
                        }}
                        className={`relative inline-flex h-4 w-8 shrink-0 cursor-pointer rounded-full border border-transparent transition-colors duration-200 ease-in-out focus:outline-none ${
                            config?.syncDirectionFilterToList3 ? 'bg-indigo-500' : 'bg-slate-700'
                        }`}
                        title="开启后，若当前选择只看“多”或“空”，下级列表3及后续流程将只接收该方向的信号；若选择“全部”或关闭此开关，则同时读取多空"
                    >
                        <span
                            className={`pointer-events-none inline-block h-3 w-3 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                                config?.syncDirectionFilterToList3 ? 'translate-x-4' : 'translate-x-0'
                            }`}
                        />
                    </button>
                </div>
            </div>

            {/* 📊 列表2 智能排序控制面板 (仿照列表1样式与位置，置于列表上方) */}
            <div className="px-3 py-1.5 bg-slate-950/70 border-b border-slate-800/60 flex flex-col gap-1 animate-in fade-in shrink-0">
                <div className="flex items-center justify-between text-[8px] font-bold text-slate-400 uppercase tracking-wider">
                    <span>列表排序</span>
                    <span className="text-[7.5px] text-slate-500 font-mono">
                        {config.sortMode === 'MOST' 
                            ? '触发周期数量 (最多)' 
                            : config.sortMode === 'TIMEFRAME' 
                                ? `K线周期 (${config.tfSortOrder === 'desc' ? '大→小' : '小→大'})` 
                                : '最新信号 (时间优先)'}
                    </span>
                </div>
                <div className="grid grid-cols-3 gap-1">
                    {/* 最新 */}
                    <button
                        type="button"
                        onClick={() => setConfig(p => ({ ...p, sortMode: 'LATEST' }))}
                        className={`flex items-center justify-center py-1 px-1.5 rounded text-[8.5px] font-bold transition-all border cursor-pointer ${
                            (!config.sortMode || config.sortMode === 'LATEST')
                                ? 'bg-indigo-650/20 bg-indigo-600/20 border-indigo-500 text-indigo-300 shadow-[0_0_8px_rgba(99,102,241,0.2)]'
                                : 'bg-slate-900 border-slate-800 text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                        }`}
                        title="按最新信号K线时间或最小滞后根数 (lag) 排序"
                    >
                        最新
                    </button>

                    {/* 最多 */}
                    <button
                        type="button"
                        onClick={() => setConfig(p => ({ ...p, sortMode: 'MOST' }))}
                        className={`flex items-center justify-center py-1 px-1.5 rounded text-[8.5px] font-bold transition-all border cursor-pointer ${
                            config.sortMode === 'MOST'
                                ? 'bg-indigo-650/20 bg-indigo-600/20 border-indigo-500 text-indigo-300 shadow-[0_0_8px_rgba(99,102,241,0.2)]'
                                : 'bg-slate-900 border-slate-800 text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                        }`}
                        title="按命中触发的周期总数量从多到少排序"
                    >
                        最多
                    </button>

                    {/* K线周期 */}
                    <div
                        className={`flex items-center justify-between py-1 px-1.5 rounded text-[8.5px] font-bold transition-all border ${
                            config.sortMode === 'TIMEFRAME'
                                ? 'bg-indigo-650/20 bg-indigo-600/20 border-indigo-500 text-indigo-300 shadow-[0_0_8px_rgba(99,102,241,0.2)]'
                                : 'bg-slate-900 border-slate-800 text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                        }`}
                    >
                        <button
                            type="button"
                            onClick={() => setConfig(p => ({ ...p, sortMode: 'TIMEFRAME' }))}
                            className="flex-1 text-left truncate mr-0.5 cursor-pointer"
                            title="按K线周期大小排序"
                        >
                            K线周期
                        </button>
                        <button
                            type="button"
                            onClick={(e) => {
                                e.stopPropagation();
                                const newOrder = config.tfSortOrder === 'desc' ? 'asc' : 'desc';
                                setConfig(p => ({ ...p, sortMode: 'TIMEFRAME', tfSortOrder: newOrder }));
                            }}
                            className={`p-0.5 rounded cursor-pointer transition-colors flex items-center justify-center ${
                                config.sortMode === 'TIMEFRAME'
                                    ? 'text-indigo-200 hover:text-white bg-indigo-500/40'
                                    : 'text-slate-500 hover:text-slate-300 bg-slate-800'
                            }`}
                            title={`当前为: ${config.tfSortOrder === 'desc' ? '由大到小 (3d → 1m)' : '由小到大 (1m → 3d)'}，点击切换`}
                        >
                            <ArrowUpDown size={10} />
                        </button>
                    </div>
                </div>
            </div>

            <div className="flex-1 overflow-y-auto p-2 space-y-1.5 custom-scrollbar bg-slate-950/20">
                {/* ⚡ [均线穿越信号折叠等待区 - EMA10穿EMA30 9宫格与顺势确认观察] */}
                {preWaitList.length > 0 && (
                    <div className="mb-2.5 animate-in fade-in">
                        <button
                            type="button"
                            onClick={() => setIsPreWaitExpanded(p => !p)}
                            className="w-full bg-cyan-950/40 hover:bg-cyan-900/50 border border-cyan-500/40 p-2 rounded-lg flex items-center justify-between transition-all cursor-pointer shadow-[0_0_12px_rgba(6,182,212,0.15)] mb-1.5"
                        >
                            <div className="flex items-center gap-1.5 text-[10px] font-bold text-cyan-300">
                                <Zap size={13} className="text-cyan-400 animate-pulse" />
                                <span>⚡ 均线穿越信号折叠等待区</span>
                                <span className="px-1.5 py-0.2 bg-cyan-500/30 text-cyan-200 rounded text-[9px] font-mono font-bold border border-cyan-400/40 shadow-sm">
                                    {preWaitList.length}
                                </span>
                            </div>
                            <span className="text-[9px] text-cyan-400/90 font-mono">
                                {isPreWaitExpanded ? '点击折叠 ▲' : '点击展开 ▼'}
                            </span>
                        </button>

                        {isPreWaitExpanded && (
                            <div className="space-y-1.5 pl-1.5 border-l-2 border-cyan-500/40 mb-2">
                                <div className="text-[8.5px] text-cyan-400/80 px-1 mb-1 font-mono flex items-center gap-1">
                                    <span>※</span>
                                    <span>穿越候选观察中（K线穿4线 / EMA10×EMA30 / 单K穿4线 待9宫格与顺势确认达标 · 10穿30待EMA40确认），达标后立即标为信号K线推入列表3/4</span>
                                </div>
                                {preWaitList.slice(0, visiblePreWaitCount).map((item, idx) => {
                                    if (!item) return null;
                                    const primaryWait = item.groupedResults?.[0];
                                    const is10x30Cross = primaryWait?.crossType === 'ema10_20' || (primaryWait?.crossType === 'ema10_30' && !!primaryWait?.isMaCrossed);
                                    const is4Ema = primaryWait?.crossType === 'ema4_candle';
                                    const isCandleRangeWait = primaryWait?.crossType === 'candle_range';
                                    const isHoldWait = is10x30Cross || is4Ema || isCandleRangeWait;
                                    const dirLabel = item.direction === 'SHORT' ? '空' : '多';
                                    const remBars = primaryWait?.remainingBars ?? Math.max(
                                        1,
                                        (isHoldWait ? (config?.crossHoldBars ?? 4) : (config?.ema30PreWaitBars ?? 5)) - (primaryWait?.preWaitElapsedBars ?? 0)
                                    );
                                    const blockReason = primaryWait?.blockReason;
                                    return (
                                        <div key={`prewait-${item.symbol}-${idx}`} className={`relative rounded-lg border p-1 shadow-sm ${isHoldWait ? 'border-purple-500/40 bg-purple-950/15' : 'border-cyan-500/40 bg-cyan-950/20'}`}>
                                            <div className={`flex items-center justify-between gap-1 text-[8.5px] font-bold px-2 py-0.5 rounded mb-1 border ${isHoldWait ? 'text-purple-200 bg-purple-900/35 border-purple-500/30' : 'text-cyan-300 bg-cyan-900/40 border-cyan-500/30'}`}>
                                                <span className="flex items-center gap-1 min-w-0 truncate">
                                                    <Zap size={9} className={isHoldWait ? 'text-purple-300 shrink-0' : 'text-cyan-400 shrink-0'} />
                                                    <span
                                                        className={`px-1 rounded text-[8px] font-mono ${isHoldWait ? 'bg-purple-500/30 text-purple-100' : 'bg-cyan-500/25 text-cyan-200'}`}
                                                        title={primaryWait?.crossBarClose !== undefined ? `穿越K线收盘价: ${primaryWait.crossBarClose}` : undefined}
                                                    >
                                                        {isCandleRangeWait ? 'K线穿4线' : is4Ema ? '穿4线' : is10x30Cross ? 'EMA10×EMA30' : '10穿30'}
                                                    </span>
                                                    <span className={item.direction === 'SHORT' ? 'text-rose-300' : 'text-emerald-300'}>
                                                        {dirLabel}
                                                    </span>
                                                    {blockReason && (
                                                        <span className="px-1 rounded bg-amber-500/20 text-amber-300 border border-amber-500/30 text-[8px] truncate">
                                                            {blockReason}
                                                        </span>
                                                    )}
                                                </span>
                                                <span className="text-cyan-200/90 font-mono shrink-0">
                                                    剩 {remBars} 根K线
                                                </span>
                                            </div>
                                            <List2Item 
                                                item={item}
                                                config={config}
                                                activeFilterTf={activeFilterTf}
                                                setChartData={setChartData}
                                                onRemove={() => onRemoveItem(item.symbol)}
                                                idx={idx}
                                            />
                                        </div>
                                    );
                                })}
                                {preWaitList.length > visiblePreWaitCount && (
                                    <div className="py-1.5 px-2 bg-cyan-950/30 border border-cyan-500/30 rounded flex items-center justify-between text-[9px] text-cyan-300">
                                        <span>已显示前 {visiblePreWaitCount} / {preWaitList.length} 项</span>
                                        <div className="flex items-center gap-1">
                                            <button
                                                type="button"
                                                onClick={() => setVisiblePreWaitCount(p => Math.min(p + 30, preWaitList.length))}
                                                className="px-1.5 py-0.5 bg-cyan-900/50 hover:bg-cyan-800/60 rounded border border-cyan-500/40 cursor-pointer"
                                            >
                                                +30
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => setVisiblePreWaitCount(preWaitList.length)}
                                                className="px-1.5 py-0.5 bg-cyan-600/30 hover:bg-cyan-600/60 rounded border border-cyan-400/40 cursor-pointer"
                                            >
                                                全部
                                            </button>
                                        </div>
                                    </div>
                                )}
                            </div>
                        )}
                    </div>
                )}

                {normalList.slice(0, visibleCount).map((item, idx) => (
                    item ? (
                        <List2Item 
                            key={`${item.symbol}-${item.direction || 'ALL'}-${idx}`} 
                            item={item}
                            config={config}
                            activeFilterTf={activeFilterTf}
                            setChartData={setChartData}
                            onRemove={() => onRemoveItem(item.symbol)}
                            idx={idx}
                        />
                    ) : null
                ))}

                {normalList.length > visibleCount && (
                    <div className="py-2 px-3 bg-slate-900/80 border border-slate-800 rounded-lg flex items-center justify-between text-xs text-slate-400 mt-1 shadow-inner">
                        <span className="text-[10px]">已显示前 {visibleCount} 项 / 共 {normalList.length} 项信号</span>
                        <div className="flex items-center gap-1.5">
                            <button
                                type="button"
                                onClick={() => setVisibleCount(prev => Math.min(prev + 30, normalList.length))}
                                className="px-2 py-0.5 bg-slate-800 hover:bg-slate-700 text-indigo-300 rounded border border-slate-700 text-[10px] font-bold transition-all cursor-pointer"
                            >
                                更多 (+30)
                            </button>
                            <button
                                type="button"
                                onClick={() => setVisibleCount(normalList.length)}
                                className="px-2 py-0.5 bg-indigo-600/30 hover:bg-indigo-600 text-indigo-200 hover:text-white rounded border border-indigo-500/40 text-[10px] font-bold transition-all cursor-pointer"
                            >
                                展开全部
                            </button>
                        </div>
                    </div>
                )}

                {normalList.length === 0 && holdingStandbyList.length === 0 && preWaitList.length === 0 && (
                    <div className="flex flex-col items-center justify-center h-24 text-slate-600 opacity-50">
                        <span className="text-[10px]">该方向暂无信号</span>
                    </div>
                )}

                {/* 🔒 [持仓中形态避让 - 临时存放表格]: 已开仓币种避让暂停下发列表3/4，遵从列表2同款存续与死叉规则 */}
                {holdingStandbyList.length > 0 && (
                    <div className="mt-3 border-t border-amber-500/30 pt-2 animate-in fade-in">
                        <button
                            type="button"
                            onClick={() => setIsHoldingStandbyExpanded(p => !p)}
                            className="w-full bg-amber-950/40 hover:bg-amber-900/50 border border-amber-500/40 p-2 rounded-lg flex items-center justify-between transition-all cursor-pointer shadow-inner mb-2"
                        >
                            <div className="flex items-center gap-1.5 text-[10px] font-bold text-amber-300">
                                <Lock size={12} className="text-amber-400 animate-pulse" />
                                <span>🔒 持仓中形态避让 (临时存放)</span>
                                <span className="px-1.5 py-0.2 bg-amber-500/30 text-amber-200 rounded text-[9px] font-mono font-bold border border-amber-400/30">
                                    {holdingStandbyList.length}
                                </span>
                            </div>
                            <span className="text-[9px] text-amber-400/80 font-mono">
                                {isHoldingStandbyExpanded ? '点击折叠 ▲' : '点击展开 ▼'}
                            </span>
                        </button>

                        {isHoldingStandbyExpanded && (
                            <div className="space-y-1.5 pl-1 border-l-2 border-amber-500/30">
                                <div className="text-[8.5px] text-amber-400/70 px-1 mb-1 font-mono">
                                    ※ 已开仓币种避让暂停下发列表3/4，遵从列表2同款寿命根数与反向死叉清理规则
                                </div>
                                {holdingStandbyList.slice(0, visibleStandbyCount).map((item, idx) => (
                                    item ? (
                                        <div key={`standby-${item.symbol}-${idx}`} className="relative rounded-lg border border-amber-500/40 bg-amber-950/20 p-1 shadow-sm">
                                            <div className="flex items-center justify-between text-[8.5px] font-bold text-amber-300 bg-amber-900/40 px-2 py-0.5 rounded mb-1 border border-amber-500/30">
                                                <span className="flex items-center gap-1">
                                                    <Lock size={9} />
                                                    <span>持仓避让中 (已建仓)</span>
                                                </span>
                                                <span className="opacity-80">多周期发散观察中</span>
                                            </div>
                                            <List2Item 
                                                item={item}
                                                config={config}
                                                activeFilterTf={activeFilterTf}
                                                setChartData={setChartData}
                                                onRemove={() => onRemoveItem(item.symbol)}
                                                idx={idx}
                                            />
                                        </div>
                                    ) : null
                                ))}
                                {holdingStandbyList.length > visibleStandbyCount && (
                                    <div className="py-1.5 px-2 bg-amber-950/30 border border-amber-500/30 rounded flex items-center justify-between text-[9px] text-amber-300">
                                        <span>已显示前 {visibleStandbyCount} / {holdingStandbyList.length} 项</span>
                                        <div className="flex items-center gap-1">
                                            <button
                                                type="button"
                                                onClick={() => setVisibleStandbyCount(p => Math.min(p + 30, holdingStandbyList.length))}
                                                className="px-1.5 py-0.5 bg-amber-900/50 hover:bg-amber-800/60 rounded border border-amber-500/40 cursor-pointer"
                                            >
                                                +30
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => setVisibleStandbyCount(holdingStandbyList.length)}
                                                className="px-1.5 py-0.5 bg-amber-600/30 hover:bg-amber-600/60 rounded border border-amber-400/40 cursor-pointer"
                                            >
                                                全部
                                            </button>
                                        </div>
                                    </div>
                                )}
                            </div>
                        )}
                    </div>
                )}
            </div>

            {/* 🖥️ 列表2 新币桌面自动弹出 K线图 (支持5分钟无操作自动关闭与手工操作续期) */}
            {autoPopupItem && (
                <div 
                    onMouseMove={handleModalInteraction} 
                    onClick={handleModalInteraction} 
                    onKeyDown={handleModalInteraction}
                    onScroll={handleModalInteraction}
                    className="relative"
                >
                    {/* Floating Top Inactivity Countdown Bar Overlay */}
                    {(() => {
                        const isPreWait = Boolean(autoPopupItem.isPreWaitEma30 || (autoPopupItem.groupedResults && autoPopupItem.groupedResults.length > 0 && autoPopupItem.groupedResults.every(r => !!r.isPreWaitEma30)));
                        const defaultTf = autoPopupItem.groupedResults?.[0]?.tf || activeFilterTf || '15m';
                        const matchedRes = autoPopupItem.groupedResults?.find(r => r.tf === defaultTf && (!autoPopupItem.direction || r.direction === autoPopupItem.direction))
                            || autoPopupItem.groupedResults?.find(r => r.tf === defaultTf)
                            || autoPopupItem.groupedResults?.[0];
                        const targetDir: 'LONG' | 'SHORT' = (matchedRes?.direction || autoPopupItem.direction || 'LONG') === 'SHORT' ? 'SHORT' : 'LONG';
                        const sigs: { time: number, type: 'LONG' | 'SHORT' }[] = [];
                        autoPopupItem.groupedResults?.forEach(res => {
                            const resDir: 'LONG' | 'SHORT' = (res.direction || 'LONG') === 'SHORT' ? 'SHORT' : 'LONG';
                            if (res.tf === defaultTf && resDir === targetDir) {
                                if (res.crossingTimes && res.crossingTimes.length > 0) {
                                    res.crossingTimes.forEach(t => {
                                        sigs.push({ time: t, type: resDir });
                                    });
                                } else if (res.signalTime && res.signalTime > 0) {
                                    sigs.push({ time: res.signalTime, type: resDir });
                                }
                            }
                        });
                        const latestSigTime = sigs.length > 0
                            ? Math.max(...sigs.map(s => s.time))
                            : (matchedRes?.signalTime || undefined);
                        const popupTriggerSources = matchedRes
                            ? resolveTriggerSourcesFromGroupedResult(matchedRes)
                            : resolveTriggerSourcesFromItem(autoPopupItem, defaultTf, targetDir);

                        return (
                            <>
                                <div className="fixed top-3 left-1/2 -translate-x-1/2 z-[100000] bg-slate-950/90 border border-indigo-500/80 px-4 py-1.5 rounded-full shadow-[0_0_25px_rgba(99,102,241,0.6)] flex items-center flex-wrap gap-2.5 text-xs font-bold text-white backdrop-blur-md animate-in fade-in slide-in-from-top-2 max-w-[95vw]">
                                    <span className="flex items-center gap-1.5 text-indigo-300">
                                        <Zap size={14} className="text-amber-400 animate-pulse" />
                                        <span>{autoPopupMode === 'on_all_filters_passed' ? '列表2全过达标弹出' : '列表2穿越自动弹出'}: <strong className="text-amber-300 font-mono text-sm">{normalizeSymbol(autoPopupItem.symbol)}</strong> {autoPopupItem.direction === 'LONG' ? <span className="text-emerald-400 bg-emerald-950/80 border border-emerald-500/40 px-1.5 py-0.5 rounded text-[10px] ml-1">向上发散(多)</span> : autoPopupItem.direction === 'SHORT' ? <span className="text-red-400 bg-red-950/80 border border-red-500/40 px-1.5 py-0.5 rounded text-[10px] ml-1">向下发散(空)</span> : null}</span>
                                    </span>
                                    <TriggerSourceBadges sources={popupTriggerSources} variant="header" prefix="来源:" />
                                    <span className="font-mono bg-indigo-900/80 border border-indigo-500/50 px-2.5 py-0.5 rounded-full text-amber-300 flex items-center gap-1.5 shadow-inner">
                                        <Clock size={12} className="text-amber-400 animate-spin" style={{ animationDuration: '4s' }} />
                                        <span>⏱️ {Math.floor(popupTimeLeft / 60)}:{(popupTimeLeft % 60).toString().padStart(2, '0')}</span>
                                        <span className="text-[10px] text-slate-400 font-sans font-normal ml-0.5">(无操作 5 分钟自动关闭)</span>
                                    </span>
                                    <button
                                        type="button"
                                        onClick={(e) => {
                                            e.stopPropagation();
                                            setAutoPopupItem(null);
                                        }}
                                        className="bg-slate-800 hover:bg-red-900/60 p-1 rounded-full text-slate-300 hover:text-white transition-all border border-slate-700 hover:border-red-500/50 ml-1 cursor-pointer"
                                        title="手动关闭弹窗"
                                    >
                                        <X size={14} />
                                    </button>
                                </div>

                                <KlineChartModal
                                    symbol={autoPopupItem.symbol}
                                    initialTimeframe={defaultTf}
                                    signals={sigs}
                                    direction={targetDir}
                                    side={targetDir}
                                    highlightTime={latestSigTime}
                                    currentPrice={autoPopupItem.price}
                                    list2Config={config}
                                    triggerSources={popupTriggerSources}
                                    showAuditLines={false}
                                    source={isPreWait ? 'list2_prewait' : 'list2'}
                                    isPreWait={isPreWait}
                                    onClose={() => setAutoPopupItem(null)}
                                />
                            </>
                        );
                    })()}
                </div>
            )}

            {/* 🔍 列表2 单币漏扫按需精准诊断弹窗 */}
            {showDiagModal && (
                <div
                    className="fixed inset-0 z-[100001] bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
                    onClick={() => setShowDiagModal(false)}
                >
                    <div
                        className="bg-slate-900 border border-amber-500/40 rounded-lg shadow-2xl w-full max-w-3xl max-h-[85vh] flex flex-col overflow-hidden"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <div className="px-4 py-2.5 bg-slate-950 border-b border-slate-800 flex items-center justify-between">
                            <div className="flex items-center gap-2">
                                <Search size={14} className="text-amber-400" />
                                <span className="text-xs font-bold text-amber-300">
                                    列表1 → 列表2 单币漏扫全链路精准诊断 (按需零开销)
                                </span>
                            </div>
                            <button
                                type="button"
                                onClick={() => setShowDiagModal(false)}
                                className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-white cursor-pointer"
                            >
                                <X size={14} />
                            </button>
                        </div>

                        <div className="p-3 bg-slate-950/60 border-b border-slate-800 flex flex-wrap items-center gap-2">
                            <div className="flex items-center gap-1.5">
                                <span className="text-[11px] text-slate-400 font-bold">币种:</span>
                                <input
                                    type="text"
                                    value={diagInputSymbol}
                                    onChange={(e) => setDiagInputSymbol(e.target.value.toUpperCase())}
                                    onKeyDown={(e) => {
                                        if (e.key === 'Enter') handleRunSingleDiagnosis();
                                    }}
                                    placeholder="如 SOL 或 SOLUSDT"
                                    className="bg-slate-900 border border-slate-700 focus:border-amber-500 rounded px-2.5 py-1 text-xs font-mono text-white w-36 outline-none"
                                />
                            </div>

                            <div className="flex items-center gap-1.5">
                                <span className="text-[11px] text-slate-400 font-bold">K线周期:</span>
                                <select
                                    value={diagSelectedTf}
                                    onChange={(e) => setDiagSelectedTf(e.target.value)}
                                    className="bg-slate-900 border border-slate-700 focus:border-amber-500 rounded px-2 py-1 text-xs font-mono text-white outline-none cursor-pointer"
                                >
                                    {TF_ORDER.map((tf) => (
                                        <option key={tf} value={tf}>
                                            {tf} {config?.timeframes?.includes(tf) ? '✓' : '(未勾选)'}
                                        </option>
                                    ))}
                                </select>
                            </div>

                            <button
                                type="button"
                                onClick={handleRunSingleDiagnosis}
                                disabled={isDiagnosing || !diagInputSymbol.trim()}
                                className="flex items-center gap-1.5 px-3 py-1 bg-amber-600 hover:bg-amber-500 disabled:opacity-40 text-slate-950 font-bold text-xs rounded transition-all cursor-pointer"
                            >
                                {isDiagnosing ? <Loader2 size={12} className="animate-spin" /> : <Search size={12} />}
                                <span>{isDiagnosing ? '正在穿透诊断...' : '立即诊断'}</span>
                            </button>

                            {diagReportText && (
                                <button
                                    type="button"
                                    onClick={handleCopyDiagReport}
                                    className="ml-auto flex items-center gap-1 px-2.5 py-1 bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-bold rounded transition-all cursor-pointer"
                                >
                                    {diagCopied ? <Check size={12} className="text-emerald-400" /> : <Copy size={12} />}
                                    <span>{diagCopied ? '已复制文本' : '一键复制报告'}</span>
                                </button>
                            )}
                        </div>

                        <div className="p-3 overflow-y-auto flex-1 bg-slate-950/90 font-mono text-[11px] leading-relaxed text-slate-200 whitespace-pre-wrap select-text">
                            {diagReportText ? (
                                diagReportText
                            ) : (
                                <div className="text-slate-500 py-10 text-center font-sans text-xs">
                                    输入币种名称（如 <span className="text-amber-400 font-mono">SOL</span>，自动补全 <span className="text-amber-400 font-mono">SOLUSDT</span>）并选择 K 线周期后点击「立即诊断」。
                                    <div className="mt-1.5 text-[11px] text-slate-600">
                                        将逐层透视：①列表1交接层 → ②K线新鲜度层 → ③均线快照层 → ④形态判定与严苛过滤层 → ⑤后置锁定层
                                    </div>
                                </div>
                            )}
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};

export default List2_GrandCrossing;
