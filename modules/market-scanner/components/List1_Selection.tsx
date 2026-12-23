
// @LOCKED: 市场初筛列表增删对比更新规则已锁定（最后一项过滤规则执行完后比对增删，永不清零），未经用户明确专项指令严禁修改
import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { Loader2, AlertTriangle, RotateCw, Maximize2, Upload, Download, Plus, Trash2, Edit3, Check, X as XIcon, Zap, ArrowUpDown, Filter, ChevronDown, ChevronRight, Send, Sliders, Layers } from 'lucide-react';
import { fetchWithFallback } from '../../../services/apiService';
import { StrategyItem } from '../../../types';
import { ScanConfig, ScannerItem, COLUMN_WIDTH_CLASS } from '../../../components/Scanner/scannerTypes';
import { List1Control } from './Control';
import { List1Item } from './Item';
import { ScannerVisualizerModal } from '../../../components/ScannerVisualizerModal';
import { getVolume8am, fetchVolume8amBatch, checkVolumeRule } from '../../../services/volume8amService';
import { klineDailyStore } from '../../../services/klineDailyStore';
import { SymbolFilterDiagnosticBar } from '../../../components/SymbolFilterDiagnosticBar';
import { FoldedZonePanel } from '../foldedZones/FoldedZonePanel';
import { useFoldedZones } from '../foldedZones/foldedZoneStore';
import { FoldedZoneEntry, FoldedZoneType, FOLDED_ZONE_META, List1SelectionMode } from '../foldedZones/foldedZoneTypes';
import { normalizeFoldedSymbol, stripUsdt } from '../foldedZones/foldedZoneEvaluator';


interface Props {
    scanConfig: ScanConfig;
    setScanConfig: React.Dispatch<React.SetStateAction<ScanConfig>>;
    isScanning: boolean;
    scanStatusText: string;
    isPaused: boolean;
    setIsPaused: (v: boolean) => void;
    list1: ScannerItem[];
    onScan: () => void;
    nextScanTime?: number; 
    fixedModeView: 'MONITOR' | 'SEARCH';
    setFixedModeView: (v: 'MONITOR' | 'SEARCH') => void;
    scanInterval: number;
    setScanInterval: (v: number) => void;
    customSymbolSet: Set<string>;
    onToggleSymbol: (symbol: string) => void;
    onSelectAll: () => void;
    onDeselectAll: () => void;
    onDeleteSymbol: (symbol: string) => void;
    onClearBlacklist: () => void;
    marketStats: any;
    setChartData: (data: any) => void;
    mode?: 'LIVE' | 'BACKTEST' | 'SMART';
    downloadProgressMap?: Record<string, number>;
    onDownload?: (symbol: string) => void;
    // New Props
    scannerMode?: 'LIVE' | 'BACKTEST' | 'SMART';
    setScannerMode?: (mode: 'LIVE' | 'BACKTEST' | 'SMART') => void;
    // Major Trend Props
    isMajorScanning?: boolean;
    majorProgress?: any;
    runMajorTrendDiscovery?: () => void;
    cancelMajorScan?: () => void;
    backtestProps?: {
        speed: number;
        setSpeed: (s: number) => void;
        intervals: string[];
        setIntervals: (tf: string[]) => void;
        isPlaying: boolean;
        onStart: () => void;
        onStop: () => void;
        downloadRange: { start: string, end: string };
        setDownloadRange: (range: { start: string, end: string }) => void;
        onDownload: () => void;
        isDownloading: boolean;
        syncProgress: { current: number, total: number, percent: number } | null;
        virtualTime: number;
        customSymbols: string;
        setCustomSymbols: (s: string) => void;
        useCustomOnly: boolean;
        setUseCustomOnly: (v: boolean) => void;
    };
    // Strategy Props
    strategies?: StrategyItem[];
    selectedStrategyId?: string;
    activeStrategyId?: string;
    onSelectStrategy?: (id: string) => void;
    onAddStrategy?: () => void;
    onDeleteStrategy?: (id: string) => void;
    onRenameStrategy?: (id: string, name: string) => void;
    onExportStrategy?: (id: string, customName?: string) => void;
    onImportStrategy?: (id: string, file: File) => void;
    isRotationEnabled?: boolean;
    rotationIntervalMinutes?: number;
    rotationTimeLeft?: number;
    onToggleRotation?: (enabled: boolean) => void;
    onChangeRotationInterval?: (minutes: number) => void;
    majorTrendCandidates?: Set<string>;
    onFilteredUpdate?: (list: ScannerItem[]) => void;
    onInstantCandidatesUpdate?: (list: ScannerItem[]) => void;
    directMode?: boolean;
    list2Results?: ScannerItem[];
    list3Results?: ScannerItem[];
    list3Config?: any;
    currentPrices?: Record<string, number>;
    executeTradeSafe?: (symbol: string, side: any, price: number, reason: string, signalTf?: string, signalCandle?: any, entryEmas?: any) => boolean;
}

// 🔒 统一标准化币种代码辅助函数 (去除下划线、斜杠、USDT后缀与方向标识)，实现跨模块、跨底池 100% 绝对一致匹配
export const normalizeSym = (s: string) => {
    if (!s) return '';
    return s.toUpperCase().replace(/_LONG$|_SHORT$/i, '').replace(/[\/_]/g, '').replace(/USDT$/i, '').trim();
};

// 🔒 校验大行情候选集条目与币种是否匹配（支持方向校验）
export const isCandidateMatched = (candStr: string, itemSymbol: string, enableLong: boolean, enableShort: boolean) => {
    if (!candStr || !itemSymbol) return false;
    const isLongCand = candStr.endsWith('_LONG');
    const isShortCand = candStr.endsWith('_SHORT');
    if (isLongCand && !enableLong) return false;
    if (isShortCand && !enableShort) return false;

    const normCand = candStr.toUpperCase().replace(/_LONG$|_SHORT$/i, '').replace(/[\/_]/g, '').replace(/USDT$/i, '').trim();
    const normSym = itemSymbol.toUpperCase().replace(/[\/_]/g, '').replace(/USDT$/i, '').trim();
    return normCand === normSym;
};

const List1_Selection: React.FC<Props> = ({ 
    scanConfig, setScanConfig, isScanning, scanStatusText, isPaused, setIsPaused, list1, onScan, 
    fixedModeView, setFixedModeView, scanInterval, setScanInterval, customSymbolSet,
    onToggleSymbol, onSelectAll, onDeselectAll, onDeleteSymbol, onClearBlacklist, marketStats, nextScanTime, setChartData,
    mode = 'LIVE', downloadProgressMap = {}, onDownload,
    scannerMode, setScannerMode, isMajorScanning, majorProgress, runMajorTrendDiscovery, cancelMajorScan, backtestProps,
    strategies = [], selectedStrategyId = '', activeStrategyId = '', onSelectStrategy = () => {}, onAddStrategy = () => {}, onDeleteStrategy = () => {}, onRenameStrategy = () => {}, onExportStrategy, onImportStrategy,
    isRotationEnabled = false,
    rotationIntervalMinutes = 5,
    rotationTimeLeft = 0,
    onToggleRotation = () => {},
    onChangeRotationInterval = () => {},
    majorTrendCandidates = new Set(),
    onFilteredUpdate,
    onInstantCandidatesUpdate,
    directMode,
    list2Results = [],
    list3Results = [],
    list3Config = null,
    currentPrices = {},
    executeTradeSafe
}) => {
    const [showVisualizer, setShowVisualizer] = useState(false);
    const [editingId, setEditingId] = useState<string | null>(null);
    const [editName, setEditName] = useState('');
    const { state: foldedState, totalCount: foldedTotalCount, symbolZoneMap, store: foldedStore } = useFoldedZones();
    const [foldedActionFeedback, setFoldedActionFeedback] = useState<string | null>(null);
    const foldedFeedbackTimerRef = useRef<number | null>(null);
    const showFoldedFeedback = useCallback((msg: string) => {
        setFoldedActionFeedback(msg);
        if (foldedFeedbackTimerRef.current) {
            window.clearTimeout(foldedFeedbackTimerRef.current);
        }
        foldedFeedbackTimerRef.current = window.setTimeout(() => {
            setFoldedActionFeedback(null);
            foldedFeedbackTimerRef.current = null;
        }, 2800);
    }, []);
    useEffect(() => {
        return () => {
            if (foldedFeedbackTimerRef.current) {
                window.clearTimeout(foldedFeedbackTimerRef.current);
            }
        };
    }, []);
    const selectionMode: List1SelectionMode = useMemo(() => {
        if (scanConfig.selectionMode === 'FOLDED') return 'FOLDED';
        if (scanConfig.selectionMode === 'FIXED' || scanConfig.useCustomOnly) return 'FIXED';
        return 'AUTO';
    }, [scanConfig.selectionMode, scanConfig.useCustomOnly]);

    const handleSaveRename = (id: string) => {
        if (editName.trim()) {
            onRenameStrategy(id, editName.trim());
        }
        setEditingId(null);
    };

    const [showExportModal, setShowExportModal] = useState(false);
    const [exportCustomName, setExportCustomName] = useState('');

    const handleOpenExportModal = () => {
        const curStrat = strategies.find(s => s.id === selectedStrategyId);
        const defaultName = curStrat ? curStrat.name : (selectedStrategyId || 'Strategy_1');
        setExportCustomName(defaultName);
        setShowExportModal(true);
    };

    const handleConfirmExport = () => {
        onExportStrategy?.(selectedStrategyId, exportCustomName.trim());
        setShowExportModal(false);
    };

    // --- 📊 List 1 Smart Multi-Sorting States & Logic ---
    const [activeSorts, setActiveSorts] = useState<number[]>([]); // active sort criteria IDs: 1 (24H涨跌幅), 2 (8H涨跌幅), 3 (24H交易额), 4 (8H交易额)
    const [sortOrders, setSortOrders] = useState<Record<number, 'asc' | 'desc'>>({
        1: 'desc',
        2: 'desc',
        3: 'desc',
        4: 'desc'
    });

    const [metricsCache, setMetricsCache] = useState<Record<string, {
        maxDeclinePct: number;
        maxIncreasePct: number;
        lowToCurrentIncreasePct: number;
        highToCurrentDeclinePct: number;
        lowDaysAgo: number;
        highDaysAgo: number;
        isSidewaysMatch?: boolean;
        startTrendValid?: boolean;
        startTrendValidLong?: boolean;
        startTrendValidShort?: boolean;
        loading: boolean;
        minPeriodLow?: number;
        maxPeriodHigh?: number;
    }>>({});

    // 🚀 定向推送至列表2控制面板折叠/展开状态
    const [isPushConfigOpen, setIsPushConfigOpen] = useState(true);
    // 🎯 是否仅在列表1中查看定向截取推送池
    const [viewOnlyPushed, setViewOnlyPushed] = useState(false);

    // 🛡️ [方案 1: DOM 节点防爆与按需物理渲染上限 - 默认初始渲染前 40 张卡片，杜绝超万级 DOM 导致 Chromium 强杀]
    const [visibleCardLimit, setVisibleCardLimit] = useState(40);

    useEffect(() => {
        const handleCapLimit = (e: any) => {
            const lim = e.detail?.limit || 40;
            setVisibleCardLimit(lim);
        };
        window.addEventListener('savior_cap_list1_limit', handleCapLimit);
        return () => window.removeEventListener('savior_cap_list1_limit', handleCapLimit);
    }, []);

    // 🌊 行情启动底池数据监听 (用于当未开启大行情发现时，市场初筛列表直接展示行情启动底池里的币)
    const [startTrendPool, setStartTrendPool] = useState<any[]>(() => {
        try {
            const raw = localStorage.getItem('SCANNER_START_TREND_POOL');
            return raw ? JSON.parse(raw) : [];
        } catch (_) {
            return [];
        }
    });

    // 🌊 横盘蓄势过滤底池数据监听 (用于当开启大行情发现且仅开启横盘蓄势时，市场初筛列表直接展示横盘底池里的币)
    const [sidewaysPool, setSidewaysPool] = useState<any[]>(() => {
        try {
            const raw = localStorage.getItem('SCANNER_SIDEWAYS_FILTERED_POOL');
            return raw ? JSON.parse(raw) : [];
        } catch (_) {
            return [];
        }
    });

    // 🌊 趋势爆发综合过滤底池数据监听 (用于当开启趋势爆发综合过滤时，市场初筛列表展示爆发合格币)
    const [breakoutPool, setBreakoutPool] = useState<string[]>(() => {
        try {
            const raw = localStorage.getItem('SCANNER_BREAKOUT_FILTERED_POOL');
            return raw ? JSON.parse(raw) : [];
        } catch (_) {
            return [];
        }
    });

    // 🌊 回溯周期过滤底池数据监听 (用于当开启回溯周期过滤时，市场初筛列表展示回溯合格币)
    const [lookbackPool, setLookbackPool] = useState<any[]>(() => {
        try {
            const raw = localStorage.getItem('SCANNER_LOOKBACK_FILTERED_POOL');
            return raw ? JSON.parse(raw) : [];
        } catch (_) {
            return [];
        }
    });

    // 🛡️ 防追高熔断过滤底池数据监听 (第三组：用于当开启防追高熔断时，市场初筛列表展示合格币)
    const [antiChasePool, setAntiChasePool] = useState<any[]>(() => {
        try {
            const raw = localStorage.getItem('SCANNER_ANTI_CHASE_FILTERED_POOL');
            return raw ? JSON.parse(raw) : [];
        } catch (_) {
            return [];
        }
    });



    // 🌊 回溯周期大行情候选池数据本地监听 (确保实时极速毫秒级响应，与扫描线程绝对零延迟同步)
    const [localMajorTrendCandidates, setLocalMajorTrendCandidates] = useState<Set<string>>(() => {
        try {
            const key = selectedStrategyId ? `SCANNER_MAJOR_TREND_CANDIDATES_${selectedStrategyId}` : 'SCANNER_MAJOR_TREND_CANDIDATES';
            const raw = localStorage.getItem(key);
            if (raw) {
                const parsed = JSON.parse(raw);
                return new Set(Array.isArray(parsed) ? parsed : []);
            }
            return new Set();
        } catch (_) {
            return new Set();
        }
    });

    const [hasRunMajorTrend, setHasRunMajorTrend] = useState<boolean>(() => {
        try {
            const suffix = selectedStrategyId ? `_${selectedStrategyId}` : '';
            return localStorage.getItem(`SCANNER_HAS_RUN_MAJOR${suffix}`) === 'true';
        } catch (_) {
            return false;
        }
    });

    useEffect(() => {
        const suffix = selectedStrategyId ? `_${selectedStrategyId}` : '';
        const runState = localStorage.getItem(`SCANNER_HAS_RUN_MAJOR${suffix}`) === 'true';
        setHasRunMajorTrend(prev => prev === runState ? prev : runState);

        const key = selectedStrategyId ? `SCANNER_MAJOR_TREND_CANDIDATES_${selectedStrategyId}` : 'SCANNER_MAJOR_TREND_CANDIDATES';
        const raw = localStorage.getItem(key) || (selectedStrategyId === 'strat-1' ? localStorage.getItem('SCANNER_MAJOR_TREND_CANDIDATES') : null);
        try {
            const parsed = raw ? JSON.parse(raw) : [];
            const nextSet = new Set<string>(Array.isArray(parsed) ? parsed : []);
            setLocalMajorTrendCandidates(prev => {
                if (prev.size === nextSet.size && Array.from(prev).every(x => nextSet.has(x))) return prev;
                return nextSet;
            });
        } catch (_) {
            setLocalMajorTrendCandidates(prev => prev.size === 0 ? prev : new Set());
        }

        const sidewaysKey = selectedStrategyId ? `SCANNER_SIDEWAYS_FILTERED_POOL_${selectedStrategyId}` : 'SCANNER_SIDEWAYS_FILTERED_POOL';
        const rawSideways = localStorage.getItem(sidewaysKey) || (selectedStrategyId === 'strat-1' ? localStorage.getItem('SCANNER_SIDEWAYS_FILTERED_POOL') : null);
        try {
            const nextSideways = rawSideways ? JSON.parse(rawSideways) : [];
            setSidewaysPool(prev => JSON.stringify(prev) === JSON.stringify(nextSideways) ? prev : nextSideways);
        } catch (_) {
            setSidewaysPool(prev => prev.length === 0 ? prev : []);
        }
    }, [selectedStrategyId]);

    useEffect(() => {
        const lastRawByKey = new Map<string, string | null>();
        const hasRawChanged = (storageKey: string, raw: string | null): boolean => {
            if (lastRawByKey.has(storageKey) && lastRawByKey.get(storageKey) === raw) {
                return false;
            }
            lastRawByKey.set(storageKey, raw);
            return true;
        };

        const handleStartTrendUpdate = () => {
            try {
                const raw = localStorage.getItem('SCANNER_START_TREND_POOL');
                if (!hasRawChanged('SCANNER_START_TREND_POOL', raw)) return;
                const parsed = raw ? JSON.parse(raw) : [];
                setStartTrendPool(prev => JSON.stringify(prev) === JSON.stringify(parsed) ? prev : parsed);
            } catch (_) {}
        };
        const handleSidewaysUpdate = (e?: any) => {
            try {
                let targetPool: any[] = [];
                if (e?.detail) {
                    if (e.detail.strategyId && e.detail.strategyId !== (selectedStrategyId || 'strat-1')) {
                        return; // 忽略其他策略的横盘底池事件
                    }
                    if (Array.isArray(e.detail.pool)) {
                        targetPool = e.detail.pool;
                    } else if (Array.isArray(e.detail)) {
                        if (!selectedStrategyId || selectedStrategyId === 'strat-1') {
                            targetPool = e.detail;
                        }
                    }
                }
                if (targetPool.length === 0) {
                    const key = selectedStrategyId ? `SCANNER_SIDEWAYS_FILTERED_POOL_${selectedStrategyId}` : 'SCANNER_SIDEWAYS_FILTERED_POOL';
                    const raw = localStorage.getItem(key) || (selectedStrategyId === 'strat-1' ? localStorage.getItem('SCANNER_SIDEWAYS_FILTERED_POOL') : null);
                    if (!hasRawChanged(key, raw)) return;
                    targetPool = raw ? JSON.parse(raw) : [];
                }
                setSidewaysPool(prev => JSON.stringify(prev) === JSON.stringify(targetPool) ? prev : targetPool);
            } catch (_) {}
        };
        const handleBreakoutUpdate = (e?: any) => {
            try {
                let targetPool: any[] = [];
                if (e?.detail && Array.isArray(e.detail)) {
                    targetPool = e.detail;
                } else {
                    const raw = localStorage.getItem('SCANNER_BREAKOUT_FILTERED_POOL');
                    if (!hasRawChanged('SCANNER_BREAKOUT_FILTERED_POOL', raw)) return;
                    targetPool = raw ? JSON.parse(raw) : [];
                }
                const serializeStable = (arr: any[]) => JSON.stringify((arr || []).map(({ timestamp, ...rest }) => rest));
                setBreakoutPool(prev => serializeStable(prev) === serializeStable(targetPool) ? prev : targetPool);
            } catch (_) {}
        };

        const handleLookbackPoolUpdate = (e?: any) => {
            try {
                let targetPool: any[] = [];
                if (e?.detail) {
                    if (e.detail.strategyId && e.detail.strategyId !== (selectedStrategyId || 'strat-1')) return;
                    if (Array.isArray(e.detail.pool)) {
                        targetPool = e.detail.pool;
                    } else if (Array.isArray(e.detail)) {
                        targetPool = e.detail;
                    }
                }
                if (targetPool.length === 0) {
                    const raw = localStorage.getItem('SCANNER_LOOKBACK_FILTERED_POOL');
                    if (!hasRawChanged('SCANNER_LOOKBACK_FILTERED_POOL', raw)) return;
                    targetPool = raw ? JSON.parse(raw) : [];
                }
                const serializeStable = (arr: any[]) => JSON.stringify((arr || []).map(({ timestamp, ...rest }) => rest));
                setLookbackPool(prev => serializeStable(prev) === serializeStable(targetPool) ? prev : targetPool);
            } catch (_) {}
        };

        const handleAntiChasePoolUpdate = (e?: any) => {
            try {
                let targetPool: any[] = [];
                if (e?.detail) {
                    if (Array.isArray(e.detail.pool)) {
                        targetPool = e.detail.pool;
                    } else if (Array.isArray(e.detail)) {
                        targetPool = e.detail;
                    }
                }
                if (targetPool.length === 0) {
                    const raw = localStorage.getItem('SCANNER_ANTI_CHASE_FILTERED_POOL');
                    if (!hasRawChanged('SCANNER_ANTI_CHASE_FILTERED_POOL', raw)) return;
                    targetPool = raw ? JSON.parse(raw) : [];
                }
                const serializeStable = (arr: any[]) => JSON.stringify((arr || []).map(({ timestamp, ...rest }) => rest));
                setAntiChasePool(prev => serializeStable(prev) === serializeStable(targetPool) ? prev : targetPool);
            } catch (_) {}
        };

        const updateCandidatesSet = (arr: string[]) => {
            setLocalMajorTrendCandidates(prev => {
                const nextSet = new Set(arr);
                if (prev.size === nextSet.size && Array.from(prev).every(x => nextSet.has(x))) {
                    return prev;
                }
                return nextSet;
            });
        };

        const handleMajorTrendUpdate = (e?: any) => {
            try {
                if (e?.detail) {
                    // 如果事件指定了 strategyId，且与当前选中的策略不一致，严禁跨策略覆盖
                    if (e.detail.strategyId && e.detail.strategyId !== (selectedStrategyId || 'strat-1')) {
                        return;
                    }
                    if (Array.isArray(e.detail.candidates)) {
                        updateCandidatesSet(e.detail.candidates);
                        setHasRunMajorTrend(prev => prev === true ? prev : true);
                        return;
                    }
                    if (Array.isArray(e.detail)) {
                        if (!selectedStrategyId || selectedStrategyId === 'strat-1') {
                            updateCandidatesSet(e.detail);
                            setHasRunMajorTrend(prev => prev === true ? prev : true);
                            return;
                        }
                    }
                }
                const key = selectedStrategyId ? `SCANNER_MAJOR_TREND_CANDIDATES_${selectedStrategyId}` : 'SCANNER_MAJOR_TREND_CANDIDATES';
                const raw = localStorage.getItem(key) || (selectedStrategyId === 'strat-1' ? localStorage.getItem('SCANNER_MAJOR_TREND_CANDIDATES') : null);
                const suffix = selectedStrategyId ? `_${selectedStrategyId}` : '';
                const runFlagRaw = localStorage.getItem(`SCANNER_HAS_RUN_MAJOR${suffix}`);
                if (!hasRawChanged(`${key}__raw`, `${raw || ''}__${runFlagRaw || ''}`)) return;

                if (raw) {
                    const parsed = JSON.parse(raw);
                    updateCandidatesSet(Array.isArray(parsed) ? parsed : []);
                }
                if (runFlagRaw === 'true') {
                    setHasRunMajorTrend(prev => prev === true ? prev : true);
                }
            } catch (_) {}
        };

        window.addEventListener('storage', handleStartTrendUpdate);
        window.addEventListener('storage', handleSidewaysUpdate);
        window.addEventListener('storage', handleBreakoutUpdate);
        window.addEventListener('storage', handleAntiChasePoolUpdate);
        window.addEventListener('storage', handleMajorTrendUpdate);
        window.addEventListener('storage', handleLookbackPoolUpdate);
        window.addEventListener('scanner_start_trend_pool_updated', handleStartTrendUpdate);
        window.addEventListener('scanner_sideways_pool_updated', handleSidewaysUpdate);
        window.addEventListener('scanner_anti_chase_pool_updated', handleAntiChasePoolUpdate);
        window.addEventListener('scanner_breakout_pool_updated', handleBreakoutUpdate);
        window.addEventListener('scanner_lookback_pool_updated', handleLookbackPoolUpdate);
        window.addEventListener('scanner_major_trend_candidates_updated', handleMajorTrendUpdate);
        window.addEventListener('scanner_major_trend_completed', handleMajorTrendUpdate);
        const timer = setInterval(() => {
            handleStartTrendUpdate();
            handleSidewaysUpdate();
            handleLookbackPoolUpdate();
            handleAntiChasePoolUpdate();
            handleBreakoutUpdate();
            handleMajorTrendUpdate();
        }, 10000);
        return () => {
            window.removeEventListener('storage', handleStartTrendUpdate);
            window.removeEventListener('storage', handleSidewaysUpdate);
            window.removeEventListener('storage', handleBreakoutUpdate);
            window.removeEventListener('storage', handleAntiChasePoolUpdate);
            window.removeEventListener('storage', handleMajorTrendUpdate);
            window.removeEventListener('storage', handleLookbackPoolUpdate);
            window.removeEventListener('scanner_start_trend_pool_updated', handleStartTrendUpdate);
            window.removeEventListener('scanner_sideways_pool_updated', handleSidewaysUpdate);
            window.removeEventListener('scanner_anti_chase_pool_updated', handleAntiChasePoolUpdate);
            window.removeEventListener('scanner_breakout_pool_updated', handleBreakoutUpdate);
            window.removeEventListener('scanner_lookback_pool_updated', handleLookbackPoolUpdate);
            window.removeEventListener('scanner_major_trend_candidates_updated', handleMajorTrendUpdate);
            window.removeEventListener('scanner_major_trend_completed', handleMajorTrendUpdate);
            clearInterval(timer);
        };
    }, [selectedStrategyId]);

    // 🔒 权威大行情候选集（优先使用父级 Props 传递的最新差量结果，若为空则降级采用本地监听加载的专属候选集）
    const effectiveMajorCandidates = useMemo(() => {
        if (majorTrendCandidates && majorTrendCandidates.size > 0) {
            return majorTrendCandidates;
        }
        return localMajorTrendCandidates;
    }, [majorTrendCandidates, localMajorTrendCandidates]);

    const majorCandidatesStr = useMemo(() => {
        return Array.from(majorTrendCandidates || []).sort().join(',');
    }, [majorTrendCandidates]);

    useEffect(() => {
        if (majorTrendCandidates && majorTrendCandidates.size > 0) {
            setLocalMajorTrendCandidates(prev => {
                if (prev.size === majorTrendCandidates.size && Array.from(prev).every(x => majorTrendCandidates.has(x))) {
                    return prev;
                }
                return majorTrendCandidates;
            });
        }
    }, [majorCandidatesStr]);

    const lookbackDays = scanConfig.majorTrend?.lookbackDays || 300;
    const enableLong = scanConfig.majorTrend?.enableLong !== false;
    const enableShort = scanConfig.majorTrend?.enableShort !== false;

    let isLong = (scanConfig.instantOpenDirection || 'LONG') === 'LONG';
    if (scanConfig.majorTrend?.enabled) {
        if (enableLong && !enableShort) {
            isLong = true;
        } else if (!enableLong && enableShort) {
            isLong = false;
        }
    }

    const list1Ref = useRef(list1);
    useEffect(() => {
        list1Ref.current = list1;
    }, [list1]);

    const metricsCacheRef = useRef(metricsCache);
    useEffect(() => {
        metricsCacheRef.current = metricsCache;
    }, [metricsCache]);

    // 🔒 [SECURITY_LOCK]: DO NOT RESET FULL CACHE EXCEPT WHEN LOOKBACK DAYS CHANGE to ensure warm cache hit-rates.
    const lastLookbackDaysRef = useRef(lookbackDays);
    const majorTrendConfigStr = JSON.stringify({
        ...scanConfig.majorTrend,
        lookbackDays: undefined
    });
    const lastMajorTrendConfigStrRef = useRef(majorTrendConfigStr);

    useEffect(() => {
        if (lastLookbackDaysRef.current !== lookbackDays) {
            lastLookbackDaysRef.current = lookbackDays;
            metricsCacheRef.current = {};
            setMetricsCache({});
        } else if (lastMajorTrendConfigStrRef.current !== majorTrendConfigStr) {
            lastMajorTrendConfigStrRef.current = majorTrendConfigStr;
            setMetricsCache(prev => {
                const updated = { ...prev };
                Object.keys(updated).forEach(symbol => {
                    updated[symbol] = {
                        ...updated[symbol],
                        isSidewaysMatch: undefined,
                        startTrendValidLong: undefined,
                        startTrendValidShort: undefined,
                    };
                });
                metricsCacheRef.current = updated;
                return updated;
            });
        }
    }, [majorTrendConfigStr, lookbackDays]);
    // 🔒 [END_SECURITY_LOCK]

    const fetchingSymbolsRef = useRef<Set<string>>(new Set());

    // 📡 监听早上8点起缓存数据实时更新事件
    const [_8amUpdateTick, set8amUpdateTick] = useState(0);
    useEffect(() => {
        const handle8amUpdate = () => {
            set8amUpdateTick(t => t + 1);
        };
        window.addEventListener('scanner_8am_cache_updated', handle8amUpdate);
        return () => {
            window.removeEventListener('scanner_8am_cache_updated', handle8amUpdate);
        };
    }, []);

    const baseList = useMemo(() => {
        // 🔒 无论是否开启大行情发现，列表1的基础底池均由行情启动底池（startTrendPool）支撑
        const poolMap = new Map<string, any>();
        const startTrendSymbolSet = startTrendPool && startTrendPool.length > 0 ? new Set(startTrendPool.map(p => typeof p === 'string' ? p : p?.symbol).filter(Boolean)) : null;

        // 辅助读取 24H 原始数据缓存以补齐价格、最低价、最高价与 24H 交易额（优先直读 0ms 内存单例，杜绝 209KB JSON.parse 阻塞主线程）
        const rawCacheMap = new Map<string, { volM: number, price: number, change: number, lowPrice: number, highPrice: number }>();
        try {
            let parsed: any = (typeof window !== 'undefined' && Array.isArray((window as any).__SCANNER_RAW_DATA_MEM__))
                ? (window as any).__SCANNER_RAW_DATA_MEM__
                : null;
            if (!parsed) {
                const rawCache = localStorage.getItem('SCANNER_RAW_DATA_CACHE');
                if (rawCache) {
                    parsed = JSON.parse(rawCache);
                    if (Array.isArray(parsed) && typeof window !== 'undefined') {
                        (window as any).__SCANNER_RAW_DATA_MEM__ = parsed;
                    }
                }
            }
            if (Array.isArray(parsed)) {
                parsed.forEach((d: any) => {
                    if (d && d.symbol) {
                        rawCacheMap.set(d.symbol, {
                            volM: +(parseFloat(d.quoteVolume || '0') / 1000000).toFixed(2),
                            price: parseFloat(d.lastPrice || '0') || 0,
                            change: parseFloat(d.priceChangePercent || '0') || 0,
                            lowPrice: parseFloat(d.lowPrice || '0') || 0,
                            highPrice: parseFloat(d.highPrice || '0') || 0
                        });
                    }
                });
            }
        } catch (_) {}

        const enrichItem = (sym: string, partial?: any) => {
            const norm = normalizeSym(sym);
            const existing = list1.find(item => normalizeSym(item.symbol) === norm);
            const startItem = startTrendPool?.find(p => normalizeSym(p.symbol) === norm);
            const sidewaysItem = sidewaysPool?.find(p => normalizeSym(p.symbol) === norm);
            const raw = rawCacheMap.get(sym) || rawCacheMap.get(`${norm}USDT`) || rawCacheMap.get(norm);
            const cached8am = getVolume8am(sym) || getVolume8am(`${norm}USDT`);

            let price = partial?.price || startItem?.price || sidewaysItem?.currentPrice || existing?.price || raw?.price || 0;
            let change = partial?.changePct !== undefined ? partial.changePct : (partial?.change !== undefined ? partial.change : (startItem?.changePct !== undefined ? startItem.changePct : (existing?.change !== undefined ? existing.change : (raw?.change || 0))));
            let volume24h = partial?.volume24h !== undefined ? partial.volume24h : (existing?.volume24h !== undefined ? existing.volume24h : (raw?.volM || 0));
            let volume8am = partial?.volume8am !== undefined ? partial.volume8am : (existing?.volume8am !== undefined ? existing.volume8am : cached8am?.volume8am);
            let change8am = partial?.change8am !== undefined ? partial.change8am : (existing?.change8am !== undefined ? existing.change8am : cached8am?.change8am);
            let lowPrice = partial?.lowPrice || existing?.lowPrice || raw?.lowPrice || 0;
            let highPrice = partial?.highPrice || existing?.highPrice || raw?.highPrice || 0;
            let lowPrice8am = partial?.lowPrice8am || (existing as any)?.lowPrice8am || cached8am?.lowPrice || 0;
            let highPrice8am = partial?.highPrice8am || (existing as any)?.highPrice8am || cached8am?.highPrice || 0;

            const displaySymbol = existing?.symbol || startItem?.symbol || (sym.includes('/') ? sym : `${norm}/USDT`);

            return {
                ...existing,
                ...startItem,
                ...(sidewaysItem ? { sidewaysDrop: sidewaysItem.dropFromMax, sidewaysRise: sidewaysItem.riseFromMin } : {}),
                ...partial,
                symbol: displaySymbol,
                price: price || existing?.price || raw?.price || 0,
                change: change !== undefined ? change : (existing?.change !== undefined ? existing.change : (raw?.change || 0)),
                volume24h: (volume24h !== undefined && volume24h > 0) ? volume24h : (existing?.volume24h || raw?.volM || 0),
                volume: existing?.volume || raw?.volM,
                volume8am: volume8am !== undefined ? Number(volume8am) : undefined,
                change8am: change8am !== undefined ? Number(change8am) : undefined,
                lowPrice: lowPrice > 0 ? Number(lowPrice) : undefined,
                highPrice: highPrice > 0 ? Number(highPrice) : undefined,
                lowPrice8am: lowPrice8am > 0 ? Number(lowPrice8am) : undefined,
                highPrice8am: highPrice8am > 0 ? Number(highPrice8am) : undefined,
            };
        };

        // 🔒【市场初筛核心底池】：必须首先载入 list1 的全部初筛币种，绝不允许因启动底池有币而丢弃初筛基础数据
        list1.forEach(item => {
            const norm = normalizeSym(item.symbol);
            if (norm) {
                poolMap.set(norm, enrichItem(item.symbol, item));
            }
        });

        // 补齐行情启动底池中的币种及属性 (仅在非固定选币模式下生效)
        if (!scanConfig.useCustomOnly && startTrendPool && startTrendPool.length > 0) {
            startTrendPool.forEach(p => {
                const norm = normalizeSym(p.symbol);
                if (norm && !poolMap.has(norm)) {
                    poolMap.set(norm, enrichItem(p.symbol, p));
                }
            });
        }

        // 补齐横盘底池中的币种及属性 (仅在非固定选币模式下生效)
        if (!scanConfig.useCustomOnly && sidewaysPool && sidewaysPool.length > 0) {
            sidewaysPool.forEach(p => {
                const norm = normalizeSym(p.symbol);
                if (norm && !poolMap.has(norm)) {
                    poolMap.set(norm, enrichItem(p.symbol, p));
                }
            });
        }

        // 补齐大行情候选池中的币种 (仅在非固定选币模式下生效)
        if (!scanConfig.useCustomOnly && effectiveMajorCandidates && effectiveMajorCandidates.size > 0) {
            effectiveMajorCandidates.forEach(cand => {
                const sym = cand.replace(/_LONG$|_SHORT$/i, '').trim();
                const norm = normalizeSym(sym);
                if (norm && !poolMap.has(norm)) {
                    poolMap.set(norm, enrichItem(sym));
                }
            });
        }

        // 补齐趋势爆发底池中的币种 (仅在非固定选币模式下生效)
        if (!scanConfig.useCustomOnly && breakoutPool && breakoutPool.length > 0) {
            breakoutPool.forEach(sym => {
                const norm = normalizeSym(sym);
                if (norm && !poolMap.has(norm)) {
                    poolMap.set(norm, enrichItem(sym));
                }
            });
        }

        // 补齐回溯周期底池中的币种 (仅在非固定选币模式下生效)
        if (!scanConfig.useCustomOnly && lookbackPool && lookbackPool.length > 0) {
            lookbackPool.forEach(p => {
                const sym = typeof p === 'string' ? p : p.symbol || p.fullSymbol;
                const norm = normalizeSym(sym);
                if (norm && !poolMap.has(norm)) {
                    poolMap.set(norm, enrichItem(sym, p));
                }
            });
        }

        // 补齐防追高熔断底池中的币种 (仅在非固定选币模式下生效)
        if (!scanConfig.useCustomOnly && antiChasePool && antiChasePool.length > 0) {
            antiChasePool.forEach(p => {
                const sym = typeof p === 'string' ? p : p.symbol || p.fullSymbol;
                const norm = normalizeSym(sym);
                if (norm && !poolMap.has(norm)) {
                    poolMap.set(norm, enrichItem(sym, p));
                }
            });
        }

        return Array.from(poolMap.values());
    }, [startTrendPool, sidewaysPool, breakoutPool, lookbackPool, antiChasePool, list1, effectiveMajorCandidates, scanConfig.useCustomOnly]);

    const list1SymbolsStr = baseList.map(item => item.symbol).join(',');

    useEffect(() => {
        let active = true;
        const limit = lookbackDays + 20;

        const fetchMetricsForList = async () => {
            const KLINE_LIMIT_CACHE = (window as any).KLINE_LIMIT_CACHE = (window as any).KLINE_LIMIT_CACHE || {};

            const currentList = baseList;
            const symbolsToFetch = currentList.filter(item => {
                const symbol = item.symbol;
                if (!symbol) return false;

                // Skip if already computed and not loading, unless required fields are undefined
                const cachedMetrics = metricsCacheRef.current[symbol];
                if (cachedMetrics && !cachedMetrics.loading) {
                    const isMajorActive = scanConfig.majorTrend?.enabled;
                    if (isMajorActive) {
                        if (cachedMetrics.minPeriodLow !== undefined && cachedMetrics.isSidewaysMatch !== undefined) {
                            return false;
                        }
                    } else {
                        const hasTrendActive = scanConfig.majorTrend?.enableStartTrendLong || scanConfig.majorTrend?.enableStartTrendShort;
                        if (!hasTrendActive || (cachedMetrics.startTrendValidLong !== undefined && cachedMetrics.startTrendValidShort !== undefined)) {
                            return false;
                        }
                    }
                }

                // Skip if already being fetched
                if (fetchingSymbolsRef.current.has(symbol)) {
                    return false;
                }

                return true;
            });

            if (symbolsToFetch.length === 0) return;

            // Mark all as fetching
            symbolsToFetch.forEach(item => fetchingSymbolsRef.current.add(item.symbol));

            // ⚡ [Time Slicing & Main Thread Liberation]: 采用严格时间分片与微任务让渡 (batchSize=2 且每批次间隔 15ms)，彻底根除 MAIN_THREAD_LAG 卡死
            const batchSize = 2;
            for (let i = 0; i < symbolsToFetch.length; i += batchSize) {
                if (!active) break;
                const batch = symbolsToFetch.slice(i, i + batchSize);
                await Promise.all(batch.map(async (item) => {
                    if (!active) return;
                    const symbol = item.symbol;

                try {
                    const now = Date.now();
                    let data: any[] | null = null;

                    const safeSymbol = symbol.toUpperCase().replace(/_LONG$|_SHORT$/i, '').replace(/[\/_]/g, '').trim();
                    const cached = KLINE_LIMIT_CACHE[symbol]?.[lookbackDays] || KLINE_LIMIT_CACHE[safeSymbol]?.[lookbackDays] || KLINE_LIMIT_CACHE[symbol]?.['1d'] || KLINE_LIMIT_CACHE[safeSymbol]?.['1d'];
                    if (cached && now - (cached.timestamp || 0) < 10 * 60 * 1000 && Array.isArray(cached.klines) && cached.klines.length >= lookbackDays) {
                        data = cached.klines;
                    } else if ((KLINE_LIMIT_CACHE[`${symbol}_1d`] || KLINE_LIMIT_CACHE[`${safeSymbol}_1d`]) && Array.isArray(KLINE_LIMIT_CACHE[`${symbol}_1d`] || KLINE_LIMIT_CACHE[`${safeSymbol}_1d`]) && (KLINE_LIMIT_CACHE[`${symbol}_1d`] || KLINE_LIMIT_CACHE[`${safeSymbol}_1d`]).length >= lookbackDays) {
                        data = KLINE_LIMIT_CACHE[`${symbol}_1d`] || KLINE_LIMIT_CACHE[`${safeSymbol}_1d`];
                    } else {
                        const url = `https://fapi.binance.com/fapi/v1/klines?symbol=${safeSymbol}&interval=1d&limit=${limit}`;
                        const res = await fetchWithFallback(url, { timeout: 15000 }, (d) => Array.isArray(d) && d.length > 0, directMode);
                        data = await res.json();
                        if (Array.isArray(data) && data.length > 0) {
                            if (!KLINE_LIMIT_CACHE[symbol]) KLINE_LIMIT_CACHE[symbol] = {};
                            if (!KLINE_LIMIT_CACHE[safeSymbol]) KLINE_LIMIT_CACHE[safeSymbol] = {};
                            KLINE_LIMIT_CACHE[symbol][lookbackDays] = {
                                timestamp: now,
                                klines: data
                            };
                            KLINE_LIMIT_CACHE[safeSymbol][lookbackDays] = {
                                timestamp: now,
                                klines: data
                            };
                            KLINE_LIMIT_CACHE[`${symbol}_1d`] = data;
                            KLINE_LIMIT_CACHE[`${safeSymbol}_1d`] = data;
                            KLINE_LIMIT_CACHE[symbol]['1d'] = {
                                timestamp: now,
                                klines: data
                            };
                            KLINE_LIMIT_CACHE[safeSymbol]['1d'] = {
                                timestamp: now,
                                klines: data
                            };
                        }
                    }

                    if (Array.isArray(data) && data.length > 0 && active) {
                        const periodKlines = data.slice(-lookbackDays);
                        const highs = periodKlines.map((k: any) => parseFloat(k[2]));
                        const lows = periodKlines.map((k: any) => parseFloat(k[3]));

                        const currentPrice = item.price;
                        const enableSideways = scanConfig.majorTrend?.enabled && scanConfig.majorTrend?.enableSideways !== false;
                        const sidewaysDays = scanConfig.majorTrend?.sidewaysDays ?? 7;

                        let histHighs = highs;
                        let histLows = lows;
                        if (enableSideways && highs.length > sidewaysDays) {
                            const endIdx = Math.max(1, highs.length - sidewaysDays);
                            histHighs = highs.slice(0, endIdx);
                            histLows = lows.slice(0, endIdx);
                        }

                        let isSidewaysMatch = true;
                        let maxZ = currentPrice;
                        let minZ = currentPrice;
                        if (enableSideways && highs.length > sidewaysDays) {
                            const sidewaysHighs = highs.slice(-sidewaysDays);
                            const sidewaysLows = lows.slice(-sidewaysDays);
                            maxZ = sidewaysHighs.length > 0 ? Math.max(...sidewaysHighs) : currentPrice;
                            minZ = sidewaysLows.length > 0 ? Math.min(...sidewaysLows) : currentPrice;

                            const dropFromMax = ((maxZ - currentPrice) / maxZ) * 100;
                            const riseFromMin = ((currentPrice - minZ) / minZ) * 100;

                            if (dropFromMax >= (scanConfig.majorTrend?.sidewaysMaxDrop ?? 10) || 
                                riseFromMin >= (scanConfig.majorTrend?.sidewaysMaxPump ?? 10)) {
                                isSidewaysMatch = false;
                            }
                        }

                        const rawMaxPeriodHigh = histHighs.length > 0 ? Math.max(...histHighs) : currentPrice;
                        const rawMinPeriodLow = histLows.length > 0 ? Math.min(...histLows) : currentPrice;
                        const maxPeriodHigh = Math.max(rawMaxPeriodHigh, maxZ, currentPrice);
                        const minPeriodLow = Math.min(rawMinPeriodLow, minZ, currentPrice);

                        const safeNum = (v: number) => (isNaN(v) || !isFinite(v)) ? 0 : v;
                        const maxDeclinePct = safeNum(maxPeriodHigh > 0 ? ((minPeriodLow - maxPeriodHigh) / maxPeriodHigh) * 100 : 0);
                        const highToCurrentDeclinePct = safeNum(maxPeriodHigh > 0 ? Math.max(0, ((maxPeriodHigh - currentPrice) / maxPeriodHigh) * 100) : 0);
                        const maxIncreasePct = safeNum(minPeriodLow > 0 ? ((maxPeriodHigh - minPeriodLow) / minPeriodLow) * 100 : 0);
                        const lowToCurrentIncreasePct = safeNum(minPeriodLow > 0 ? Math.max(0, ((currentPrice - minPeriodLow) / minPeriodLow) * 100) : 0);

                        let lowDaysAgo = 0;
                        if (minPeriodLow === currentPrice || minPeriodLow === minZ) {
                            const sidewaysLows = lows.slice(-sidewaysDays);
                            const sIdx = sidewaysLows.lastIndexOf(minPeriodLow);
                            lowDaysAgo = sIdx !== -1 ? (sidewaysLows.length - 1 - sIdx) : 0;
                        } else {
                            const minLowIdx = histLows.indexOf(minPeriodLow);
                            lowDaysAgo = minLowIdx !== -1 ? (periodKlines.length - 1 - minLowIdx) : 0;
                        }

                        let highDaysAgo = 0;
                        if (maxPeriodHigh === currentPrice || maxPeriodHigh === maxZ) {
                            const sidewaysHighs = highs.slice(-sidewaysDays);
                            const sIdx = sidewaysHighs.lastIndexOf(maxPeriodHigh);
                            highDaysAgo = sIdx !== -1 ? (sidewaysHighs.length - 1 - sIdx) : 0;
                        } else {
                            const maxHighIdx = histHighs.indexOf(maxPeriodHigh);
                            highDaysAgo = maxHighIdx !== -1 ? (periodKlines.length - 1 - maxHighIdx) : 0;
                        }

                        // ⚡ [日K极速扫描方案]: 直接复用已拉取的日K数据(data)，零网络额外开销零阻塞
                        const startTrendGroups = scanConfig.majorTrend?.startTrendGroups || [];
                        const enableStartTrendLong = scanConfig.majorTrend?.enableStartTrendLong;
                        const enableStartTrendShort = scanConfig.majorTrend?.enableStartTrendShort;
                        const hasActiveGroups = startTrendGroups.some(g => g.enabled);

                        let startTrendValidLong = true;
                        let startTrendValidShort = true;

                        if ((enableStartTrendLong || enableStartTrendShort) && hasActiveGroups && Array.isArray(data) && data.length > 0) {
                            try {
                                const activeGroups = startTrendGroups.map((g, idx) => ({ ...g, idx })).filter(g => g.enabled);
                                const lastDayCandle = data[data.length - 1];
                                const lastPrice = currentPrice > 0 ? currentPrice : parseFloat(lastDayCandle[4]);

                                if (!isNaN(lastPrice) && lastPrice > 0) {
                                    let isLongTrendValid = false;
                                    let isShortTrendValid = false;

                                    for (const group of activeGroups) {
                                        let lastCandles: any[] = [];
                                        if (group.idx === 0) {
                                            // 组合0：今日日K线 (从今日08:00开盘起)
                                            lastCandles = [lastDayCandle];
                                        } else {
                                            const groupDays = group.days !== undefined ? group.days : (group.idx === 1 ? 2 : (group.idx === 2 ? 3 : 7));
                                            const requiredDays = Math.max(groupDays, 1);
                                            lastCandles = data.slice(-Math.min(requiredDays, data.length));
                                        }

                                        if (lastCandles.length === 0) continue;

                                        if (enableStartTrendLong) {
                                            const periodLows = lastCandles.map((k: any) => parseFloat(k[3])).filter(val => !isNaN(val) && val > 0);
                                            const periodHighs = lastCandles.map((k: any) => parseFloat(k[2])).filter(val => !isNaN(val) && val > 0);
                                            if (periodLows.length > 0 && periodHighs.length > 0) {
                                                const periodMinLow = Math.min(...periodLows);
                                                const periodMaxHigh = Math.max(...periodHighs);
                                                const baseOpen = parseFloat(lastCandles[0][1]);
                                                
                                                const changePct = ((lastPrice - baseOpen) / baseOpen) * 100;
                                                const changePctFromLow = ((lastPrice - periodMinLow) / periodMinLow) * 100;
                                                const effectiveChange = Math.max(changePct, changePctFromLow);
                                                
                                                const pullbackPct = ((periodMaxHigh - lastPrice) / periodMaxHigh) * 100;
                                                const maxPullbackLong = group.maxPullbackLong !== undefined ? group.maxPullbackLong : 5;
                                                
                                                if (!isNaN(effectiveChange) && effectiveChange >= group.minLong && effectiveChange <= group.maxLong && !isNaN(pullbackPct) && pullbackPct <= maxPullbackLong) {
                                                    isLongTrendValid = true;
                                                }
                                            }
                                        }

                                        if (enableStartTrendShort) {
                                            const periodHighs = lastCandles.map((k: any) => parseFloat(k[2])).filter(val => !isNaN(val) && val > 0);
                                            const periodLows = lastCandles.map((k: any) => parseFloat(k[3])).filter(val => !isNaN(val) && val > 0);
                                            if (periodHighs.length > 0 && periodLows.length > 0) {
                                                const periodMaxHigh = Math.max(...periodHighs);
                                                const periodMinLow = Math.min(...periodLows);
                                                const baseOpen = parseFloat(lastCandles[0][1]);
                                                
                                                const dropPct = ((baseOpen - lastPrice) / baseOpen) * 100;
                                                const dropPctFromHigh = ((periodMaxHigh - lastPrice) / periodMaxHigh) * 100;
                                                const effectiveDrop = Math.max(dropPct, dropPctFromHigh);
                                                
                                                const bouncePct = ((lastPrice - periodMinLow) / periodMinLow) * 100;
                                                const maxPullbackShort = group.maxPullbackShort !== undefined ? group.maxPullbackShort : 5;
                                                
                                                if (!isNaN(effectiveDrop) && effectiveDrop >= group.minShort && effectiveDrop <= group.maxShort && !isNaN(bouncePct) && bouncePct <= maxPullbackShort) {
                                                    isShortTrendValid = true;
                                                }
                                            }
                                        }
                                    }

                                    startTrendValidLong = enableStartTrendLong ? isLongTrendValid : true;
                                    startTrendValidShort = enableStartTrendShort ? isShortTrendValid : true;
                                } else {
                                    startTrendValidLong = !enableStartTrendLong;
                                    startTrendValidShort = !enableStartTrendShort;
                                }
                            } catch (err1d) {
                                console.warn("[StartTrend list views] Calculate 1d error: ", err1d);
                                startTrendValidLong = true;
                                startTrendValidShort = true;
                            }
                        }

                        setMetricsCache(prev => ({
                            ...prev,
                            [symbol]: {
                                maxDeclinePct,
                                maxIncreasePct,
                                lowToCurrentIncreasePct,
                                highToCurrentDeclinePct,
                                lowDaysAgo,
                                highDaysAgo,
                                isSidewaysMatch,
                                startTrendValidLong,
                                startTrendValidShort,
                                loading: false,
                                minPeriodLow,
                                maxPeriodHigh
                            }
                        }));
                    }
                    fetchingSymbolsRef.current.delete(symbol);
                } catch (err: any) {
                    console.warn(`[Metrics] Skipped metrics calculation for ${symbol}: ${err?.message || err}`);
                    fetchingSymbolsRef.current.delete(symbol);
                    setMetricsCache(prev => ({
                        ...prev,
                        [symbol]: {
                            ...(prev[symbol] || {
                                maxDeclinePct: 0,
                                maxIncreasePct: 0,
                                lowToCurrentIncreasePct: 0,
                                highToCurrentDeclinePct: 0,
                                lowDaysAgo: 0,
                                highDaysAgo: 0,
                            }),
                            loading: false
                        }
                    }));
                }
            }));
            await new Promise(r => setTimeout(r, 15)); // 让出主线程执行权，彻底消除卡顿
        }
    };

        fetchMetricsForList();

        return () => {
            active = false;
        };
    }, [list1SymbolsStr, lookbackDays, majorTrendConfigStr]);

    const getSortValue = (item: ScannerItem, criterionId: number) => {
        const cached8am = getVolume8am(item.symbol);
        if (criterionId === 1) {
            // 24H 涨跌幅
            return item.change !== undefined && item.change !== null ? Number(item.change) : 0;
        } else if (criterionId === 2) {
            // 8H 涨跌幅 (今早8点起涨跌幅)
            const chg8am = item.change8am !== undefined && item.change8am !== null ? Number(item.change8am) : cached8am?.change8am;
            return chg8am !== undefined && !isNaN(chg8am) ? Number(chg8am) : (item.change !== undefined ? Number(item.change) : 0);
        } else if (criterionId === 3) {
            // 24H 交易额 (USDT, 百万M为单位)
            return Number(item.volume24h) || (Number(item.quoteVolume) ? Number(item.quoteVolume) / 1000000 : 0);
        } else if (criterionId === 4) {
            // 8H 交易额 (今早8点起交易额 USDT, 百万M为单位)
            const vol8am = item.volume8am !== undefined && item.volume8am !== null ? Number(item.volume8am) : cached8am?.volume8am;
            return vol8am !== undefined && !isNaN(vol8am) ? Number(vol8am) : 0;
        }
        return 0;
    };

    const sortedList1 = [...baseList].sort((a, b) => {
        if (activeSorts.length === 0) return 0;

        for (const sortId of activeSorts) {
            const valA = getSortValue(a, sortId);
            const valB = getSortValue(b, sortId);

            if (valA !== valB) {
                const order = sortOrders[sortId] || 'desc';
                if (order === 'asc') {
                    return valA < valB ? -1 : 1;
                } else {
                    return valA > valB ? -1 : 1;
                }
            }
        }
        return 0;
    });

    const sortedSymbolsKey = useMemo(() => sortedList1.map(i => i.symbol).filter(Boolean).join(','), [sortedList1]);

    // 保证总是批量拉取日K线获取真实8点数据以呈现在列表中，并支持8H涨跌幅/8H交易额/8AM最低反弹过滤与排序
    useEffect(() => {
        const symbols = sortedList1.map(i => `${normalizeSym(i.symbol)}USDT`).filter(Boolean);
        if (symbols.length > 0) {
            fetchVolume8amBatch(symbols);
        }
    }, [sortedSymbolsKey, scanConfig.enableVol8am, scanConfig.timeBasis, scanConfig.list2PushConfig?.topNSortKey, scanConfig.list2PushConfig?.enableTopN, scanConfig.list2PushConfig?.enableChg8am, scanConfig.list2PushConfig?.enableBounce8am]);

    const buildFoldedScannerItem = useCallback((entry: FoldedZoneEntry): ScannerItem => {
        const norm = stripUsdt(entry.symbol);
        const existing = list1.find(item => normalizeSym(item.symbol) === norm);
        let rawVolM = 0;
        let rawPrice = 0;
        let rawChange = 0;
        let rawLow = 0;
        let rawHigh = 0;
        try {
            const rawArr =
                typeof window !== 'undefined' && Array.isArray((window as any).__SCANNER_RAW_DATA_MEM__)
                    ? (window as any).__SCANNER_RAW_DATA_MEM__
                    : null;
            if (Array.isArray(rawArr)) {
                const matched = rawArr.find((d: any) => d && (d.symbol === `${norm}USDT` || normalizeSym(d.symbol) === norm));
                if (matched) {
                    rawVolM = +(parseFloat(matched.quoteVolume || '0') / 1_000_000).toFixed(2);
                    rawPrice = parseFloat(matched.lastPrice || '0') || 0;
                    rawChange = parseFloat(matched.priceChangePercent || '0') || 0;
                    rawLow = parseFloat(matched.lowPrice || '0') || 0;
                    rawHigh = parseFloat(matched.highPrice || '0') || 0;
                }
            }
        } catch {}
        const cached8am = getVolume8am(entry.symbol) || getVolume8am(`${norm}USDT`);
        const livePrice =
            currentPrices?.[entry.symbol] ||
            currentPrices?.[`${norm}USDT`] ||
            currentPrices?.[norm] ||
            existing?.price ||
            rawPrice ||
            entry.lastPrice ||
            entry.enteredPrice ||
            0;
        const chg24 = existing?.change ?? (rawPrice > 0 ? rawChange : undefined) ?? entry.change24h ?? 0;
        const vol24 = existing?.volume24h ?? (rawVolM > 0 ? rawVolM : undefined) ?? entry.volume24hM ?? 0;
        const dir: 'LONG' | 'SHORT' =
            entry.signalDirection ||
            (entry.zone === 'BOTTOM' ? 'LONG' : entry.zone === 'TOP' ? 'SHORT' : chg24 >= 0 ? 'LONG' : 'SHORT');

        return {
            ...existing,
            symbol: `${norm}/USDT`,
            price: Number(livePrice) || 0,
            change: Number(chg24) || 0,
            volume24h: Number(vol24) || 0,
            volume: existing?.volume,
            volume8am: cached8am?.volume8am ?? existing?.volume8am,
            change8am: cached8am?.change8am ?? existing?.change8am,
            lowPrice: existing?.lowPrice || (rawLow > 0 ? rawLow : undefined),
            highPrice: existing?.highPrice || (rawHigh > 0 ? rawHigh : undefined),
            direction: dir,
            isNew: Boolean(entry.signalReady),
        };
    }, [list1, currentPrices]);

    // 个性化规则筛币主池（AUTO / FOLDED 共用同一套个性化筛选流水线，FIXED 走固定监控直通）
    const screenerMatchedList = useMemo(() => {
        // 🔒 [固定选币直通放行核心规则 (用户明确授权修改)]:
        // 在固定选币时 (useCustomOnly === true)：
        // 1. 若当前监控列表未输入任何币 (customSymbols 为空)，市场初筛默认为 0，清空状态；
        // 2. 不需要其它自动选币的筛选条件 (成交额、涨跌幅、行情启动趋势、横盘蓄势、回溯周期等全部跳过)；
        // 3. 用户输入的币直接进入市场初筛列表，直通放行！
        if (scanConfig.useCustomOnly && fixedModeView === 'MONITOR') {
            const rawCustomStr = scanConfig.customSymbols || '';
            const customSet = new Set(
                rawCustomStr
                    .split(/[,，\s]+/)
                    .map(s => normalizeSym(s))
                    .filter(Boolean)
            );
            if (customSet.size === 0) {
                return [];
            }
            const matchedList = sortedList1.filter(item => customSet.has(normalizeSym(item.symbol)));
            const matchedNorms = new Set(matchedList.map(i => normalizeSym(i.symbol)));
            const missing = Array.from(customSet).filter(sym => !matchedNorms.has(sym));
            if (missing.length > 0) {
                const additional: ScannerItem[] = [];
                missing.forEach(sym => {
                    const found = baseList.find(b => normalizeSym(b.symbol) === sym);
                    if (found) {
                        additional.push(found);
                    } else {
                        additional.push({
                            symbol: `${sym}/USDT`,
                            price: 0,
                            volume24h: 0,
                            change: 0,
                            isNew: false
                        });
                    }
                });
                return [...matchedList, ...additional];
            }
            return matchedList;
        }

        // 🔒 [第一步严格 24H 交易额与早上8点起交易额刚性拦截与过滤]:
        // 无论何种模式（是否开启大行情发现、启动趋势池等），在列表1向外输出的最终集合中，
        // 凡开启了 24H 交易额过滤（如 5M - 0），必须严格通过 24H 交易额区间校验，低于 minVolume 或高于 maxVolume 者一票否决！
        // 凡开启了早上8点起交易额过滤，必须严格通过北京时间早上8点到当前的交易额区间校验，后面为0无上限！
        const volumeFilteredList = sortedList1.filter(item => {
            return checkVolumeRule(item, scanConfig);
        });

        // 📊 [第二步：涨跌幅过滤底池 (Change Filter Pool)]
        const enableChangeFilter = scanConfig.enableChangeFilter !== false;
        const enableGainers = scanConfig.enableGainers !== false;
        const enableLosers = scanConfig.enableLosers !== false;
        const minGain = scanConfig.minGainChange !== undefined ? Number(scanConfig.minGainChange) : (scanConfig.minChange !== undefined ? Number(scanConfig.minChange) : 1);
        const minLoss = scanConfig.minLossChange !== undefined ? Number(scanConfig.minLossChange) : (scanConfig.minChange !== undefined ? Number(scanConfig.minChange) : 1);

        const changeFilteredPoolItems: any[] = [];
        const changeFilteredList = volumeFilteredList.filter(item => {
            if (!enableChangeFilter) return true;
            const chg = item.change !== undefined ? item.change : 0;
            const absChg = Math.abs(chg);
            let matches = false;
            let type: 'GAINERS' | 'LOSERS' = 'GAINERS';

            if (chg >= 0) {
                if (enableGainers && chg >= minGain) {
                    matches = true;
                    type = 'GAINERS';
                }
            } else {
                if (enableLosers && absChg >= minLoss) {
                    matches = true;
                    type = 'LOSERS';
                }
            }

            if (matches) {
                changeFilteredPoolItems.push({
                    symbol: item.symbol,
                    change: chg,
                    price: item.price || 0,
                    type
                });
            }
            return matches;
        });

        // 判断“行情启动趋势”是否处于活动状态（必须在大行情发现模式开启且 enableStartTrend 总开关开启，且多或空至少开启一个）
        const isMajorTrendActive = Boolean(scanConfig.majorTrend?.enabled && scanConfig.timeBasis !== '8AM');
        const isStartTrendActive = Boolean(
            isMajorTrendActive &&
            scanConfig.majorTrend?.enableStartTrend &&
            (scanConfig.majorTrend?.enableStartTrendLong || scanConfig.majorTrend?.enableStartTrendShort)
        );
        const startTrendNormalizedSet = (isStartTrendActive && startTrendPool && startTrendPool.length > 0)
            ? new Set(startTrendPool.map(p => normalizeSym(typeof p === 'string' ? p : p?.symbol)).filter(Boolean))
            : null;

        // 🔒【行情启动趋势底池前置过滤】：
        const startTrendFilteredList = startTrendNormalizedSet
            ? changeFilteredList.filter(item => startTrendNormalizedSet.has(normalizeSym(item.symbol)) || (startTrendPool && startTrendPool.some(p => (typeof p === 'string' ? p : p?.symbol) === item.symbol)))
            : changeFilteredList;

        // =========================================================================
        // 🌊 状态 1：当【配置 A (常规模式)】（即大行情发现未激活）时：
        // 市场初筛列表彻底放行，100% 仅由成交范围过滤（24H 交易额/早上8点起交易额）与涨跌幅决定，
        // 绝不被大行情发现模式中的“行情启动底池”拦截，确保全市场币种完整呈现！
        // =========================================================================
        let finalResult: ScannerItem[] = [];

        if (!isMajorTrendActive) {
            finalResult = changeFilteredList;
        } else {
            // =========================================================================
            // 🌊 状态 2：当【大行情发现】开启时！
            // 🔒 [严格遵循数据流水线 - 用户指定规则]:
            // 1. ”成交额范围过滤“ 筛选出的符合规则币进入 ”交易额过滤底池“ (volumeFilteredList)
            // 2. ”行情启动趋势“ 读取 ”交易额过滤底池“ 的数据，筛选后的币进入 ”行情启动底池“ (startTrendFilteredList)
            // 3. ”大行情发现“ 的第一步，”横盘蓄势过滤“ 读取 ”行情启动底池“ 的数据，符合规则的币进入 ”横盘蓄势过滤底池“ (sidewaysFilteredList)
            // 4. ”回溯周期过滤“ 读取 “横盘蓄势过滤底池” 数据，符合规则的数据进入 “市场初筛” 列表！
            //
            // 🔒【用户指定明确规则】：
            // 情况 A（同时开启“横盘蓄势过滤”和“回溯周期过滤”）：最后一项为“回溯周期过滤”；
            // 情况 B（开启“横盘蓄势过滤”，未开启“回溯周期过滤”）：最后一项为“横盘蓄势过滤”；
            // 情况 C（两者均未开启）：直接读取“行情启动底池”数据；
            // 市场初筛列表的币在扫描过程中绝不清零，必须等所选最后一项过滤规则运行完成后执行原子差量更新！
            // =========================================================================
            const cfg = (scanConfig.majorTrend || {}) as any;
            const enableLong = cfg.enableLong !== false;
            const enableShort = cfg.enableShort !== false;
            const enableSideways = cfg.enableSideways !== false; // 横盘蓄势开关
            const enableLookbackFilter = cfg.enableLookbackFilter !== false; // 回溯周期开关
            const enableStartTrend = Boolean(cfg.enableStartTrendLong || cfg.enableStartTrendShort); // 行情启动开关
            const isBreakoutActive = Boolean(
                scanConfig.breakoutFilter?.enabled || 
                scanConfig.majorTrend?.breakoutFilter?.enabled
            );
            let isAntiChaseActive = false;
            if (scanConfig.antiChaseFilter?.enabled !== undefined) {
                isAntiChaseActive = Boolean(scanConfig.antiChaseFilter.enabled);
            } else if (scanConfig.majorTrend?.antiChaseFilter?.enabled !== undefined) {
                isAntiChaseActive = Boolean(scanConfig.majorTrend.antiChaseFilter.enabled);
            } else {
                try {
                    const storedAntiChase = localStorage.getItem('SCANNER_ANTI_CHASE_CONFIG');
                    if (storedAntiChase) {
                        const parsed = JSON.parse(storedAntiChase);
                        if (parsed && typeof parsed.enabled === 'boolean') {
                            isAntiChaseActive = parsed.enabled;
                        }
                    }
                } catch (_) {}
            }

            // 🎯【自底向上（从后往前）动态开关侦测与首个可用底池穿透机制】:
            // 严格遵循 5 大递进底池优先级（从末级 5 初筛极值拦截到底池 1 交易额过滤底池），
            // 依序检测各级开关与底池可用性，实行首个可用底池穿透与平滑回退级联机制。
            const buildPoolResult = (rawPool: any[], isDirectional = false): ScannerItem[] | null => {
                if (!rawPool || rawPool.length === 0) return null;
                const poolNormSet = new Set<string>();
                rawPool.forEach(p => {
                    const sym = typeof p === 'string' ? p : p?.symbol || p?.fullSymbol;
                    const dir = typeof p === 'object' ? (p.direction || p?.auditResult?.qualifiedDirection) : undefined;
                    if (isDirectional) {
                        const isLong = sym?.endsWith('_LONG') || dir === 'LONG';
                        const isShort = sym?.endsWith('_SHORT') || dir === 'SHORT';
                        if (isLong && !enableLong) return;
                        if (isShort && !enableShort) return;
                    }
                    if (sym) poolNormSet.add(normalizeSym(sym));
                });
                if (poolNormSet.size === 0) return null;

                const matchedList = sortedList1.filter(item => poolNormSet.has(normalizeSym(item.symbol)));
                const matchedNorms = new Set(matchedList.map(i => normalizeSym(i.symbol)));
                const additional: any[] = [];
                poolNormSet.forEach(norm => {
                    if (!matchedNorms.has(norm)) {
                        const found = baseList.find(b => normalizeSym(b.symbol) === norm);
                        if (found) additional.push(found);
                    }
                });
                const res = [...matchedList, ...additional];
                return res.length > 0 ? res : null;
            };

            let resolvedResult: ScannerItem[] | null = null;

            // 1. 尝试末级 5：初筛极值拦截底池 / 趋势爆发综合过滤（若对应开关开启）
            if (!resolvedResult && (isBreakoutActive || isAntiChaseActive)) {
                let effectivePool = breakoutPool || [];
                if (isBreakoutActive && isAntiChaseActive) {
                    let activeAntiPool = antiChasePool;
                    if (!activeAntiPool || activeAntiPool.length === 0) {
                        try {
                            const key = selectedStrategyId ? `SCANNER_ANTI_CHASE_FILTERED_POOL_${selectedStrategyId}` : 'SCANNER_ANTI_CHASE_FILTERED_POOL';
                            const raw = localStorage.getItem(key) || localStorage.getItem('SCANNER_ANTI_CHASE_FILTERED_POOL');
                            if (raw) {
                                const parsed = JSON.parse(raw);
                                if (Array.isArray(parsed) && parsed.length > 0) activeAntiPool = parsed;
                            }
                        } catch (_) {}
                    }
                    if (activeAntiPool && activeAntiPool.length > 0) {
                        const antiChaseValidSet = new Set<string>();
                        activeAntiPool.forEach(item => {
                            const sym = typeof item === 'string' ? item : item.fullSymbol || item.symbol;
                            const dir = typeof item === 'object' ? (item.direction || item.auditResult?.qualifiedDirection) : undefined;
                            const isLong = sym?.endsWith('_LONG') || dir === 'LONG';
                            const isShort = sym?.endsWith('_SHORT') || dir === 'SHORT';
                            if (isLong && !enableLong) return;
                            if (isShort && !enableShort) return;
                            const norm = normalizeSym(sym);
                            if (norm) antiChaseValidSet.add(norm);
                        });
                        effectivePool = effectivePool.filter(sym => antiChaseValidSet.has(normalizeSym(sym)));
                    }
                } else if (isAntiChaseActive) {
                    let activeAntiPool = antiChasePool;
                    if (!activeAntiPool || activeAntiPool.length === 0) {
                        try {
                            const key = selectedStrategyId ? `SCANNER_ANTI_CHASE_FILTERED_POOL_${selectedStrategyId}` : 'SCANNER_ANTI_CHASE_FILTERED_POOL';
                            const raw = localStorage.getItem(key) || localStorage.getItem('SCANNER_ANTI_CHASE_FILTERED_POOL');
                            if (raw) {
                                const parsed = JSON.parse(raw);
                                if (Array.isArray(parsed) && parsed.length > 0) activeAntiPool = parsed;
                            }
                        } catch (_) {}
                    }
                    effectivePool = activeAntiPool || [];
                }
                resolvedResult = buildPoolResult(effectivePool, true);
            }

            // 2. 尝试级联 4：回溯周期过滤底池（若开关开启）
            if (!resolvedResult && enableLookbackFilter) {
                const lookbackCombined: any[] = [];
                if (effectiveMajorCandidates && effectiveMajorCandidates.size > 0) {
                    effectiveMajorCandidates.forEach(cand => {
                        if (isCandidateMatched(cand, cand.replace(/_LONG$|_SHORT$/i, ''), enableLong, enableShort)) {
                            lookbackCombined.push(cand);
                        }
                    });
                }
                if (lookbackPool && lookbackPool.length > 0) {
                    lookbackPool.forEach(item => lookbackCombined.push(item));
                }
                resolvedResult = buildPoolResult(lookbackCombined, true);
            }

            // 3. 尝试级联 3：横盘蓄势过滤底池（若开关开启）
            if (!resolvedResult && enableSideways) {
                if (sidewaysPool && sidewaysPool.length > 0) {
                    resolvedResult = buildPoolResult(sidewaysPool, false);
                } else {
                    const matchedSideways = sortedList1.filter(item => {
                        const metrics = metricsCache[item.symbol];
                        return metrics && !metrics.loading && metrics.isSidewaysMatch === true;
                    });
                    if (matchedSideways.length > 0) resolvedResult = matchedSideways;
                }
            }

            // 4. 尝试级联 2：行情启动底池（若开关开启）
            if (!resolvedResult && enableStartTrend) {
                resolvedResult = buildPoolResult(startTrendPool, false);
            }

            // 5. 尝试级联 1.5：涨跌幅过滤底池（若开关开启）
            if (!resolvedResult && enableChangeFilter) {
                resolvedResult = buildPoolResult(changeFilteredPoolItems, false);
            }

            // 6. 基础层 1：交易额过滤底池 (终极兜底保底)
            finalResult = resolvedResult && resolvedResult.length > 0 ? resolvedResult : changeFilteredList;
        }

        // 🔒 [严格数量限制 (Limit)]: 若设置了数量限制 (limit > 0)，截取前 limit 个初筛币种展示与输出
        const limit = Number(scanConfig.limit);
        if (limit > 0 && finalResult.length > limit) {
            return finalResult.slice(0, limit);
        }

        return finalResult;
    }, [sortedList1, scanConfig.enableVol24h, scanConfig.minVolume, scanConfig.maxVolume, scanConfig.enableVol8am, scanConfig.minVolume8am, scanConfig.maxVolume8am, scanConfig.enableChangeFilter, scanConfig.enableGainers, scanConfig.enableLosers, scanConfig.minChange, scanConfig.minGainChange, scanConfig.minLossChange, scanConfig.timeBasis, scanConfig.limit, scanConfig.majorTrend, scanConfig.breakoutFilter, scanConfig.antiChaseFilter, isLong, metricsCache, majorTrendCandidates, localMajorTrendCandidates, effectiveMajorCandidates, hasRunMajorTrend, startTrendPool, sidewaysPool, lookbackPool, antiChasePool, breakoutPool, isMajorScanning, _8amUpdateTick, scanConfig.useCustomOnly, scanConfig.customSymbols, fixedModeView, baseList]);

    // 折叠区选币模式下：保留全部个性化命中结果用于展示与自动投喂；开启「隐藏已投喂」时仅在下方初筛列表中隐藏已入任意区的币
    const filteredList = useMemo(() => {
        if (selectionMode === 'FOLDED' && foldedState.hideFedInScreener) {
            return screenerMatchedList.filter((item) => !symbolZoneMap.has(normalizeFoldedSymbol(item.symbol)));
        }
        return screenerMatchedList;
    }, [selectionMode, foldedState.hideFedInScreener, screenerMatchedList, symbolZoneMap]);

    const screenerFeedCandidates = useMemo(
        () =>
            screenerMatchedList.map((item) => ({
                symbol: item.symbol,
                price: item.price,
                change24h: item.change,
                volume24hM: item.volume24h,
            })),
        [screenerMatchedList]
    );
    const screenerFeedCandidatesRef = useRef(screenerFeedCandidates);
    screenerFeedCandidatesRef.current = screenerFeedCandidates;

    const handleRunFoldedPatrolAndFeed = useCallback(async () => {
        await foldedStore.runPoolLifecyclePatrolNow(true);
        const res = await foldedStore.feedFromCustomScreenerCandidates(screenerFeedCandidatesRef.current, {
            forceRun: true,
        });
        if (res.ran) {
            showFoldedFeedback(
                `筛选喂区完成：新喂 +${res.added}${res.migrated > 0 ? `，迁区 ${res.migrated}` : ''}${res.skippedCooldown > 0 ? `，冷却跳过 ${res.skippedCooldown}` : ''}`
            );
        }
    }, [foldedStore, showFoldedFeedback]);

    // 折叠区自动筛选喂区驱动器（低频节流 + 45 秒周期自动将上方个性化初筛结果投喂至目标子区）
    useEffect(() => {
        if (selectionMode !== 'FOLDED' || !foldedState.autoFeedFromCustomFilter) return;
        if (screenerFeedCandidatesRef.current.length > 0) {
            foldedStore.feedFromCustomScreenerCandidates(screenerFeedCandidatesRef.current);
        }
        const timer = window.setInterval(() => {
            if (screenerFeedCandidatesRef.current.length > 0) {
                foldedStore.feedFromCustomScreenerCandidates(screenerFeedCandidatesRef.current);
            }
        }, 45_000);
        return () => window.clearInterval(timer);
    }, [
        selectionMode,
        foldedState.autoFeedFromCustomFilter,
        foldedState.autoFeedTargetZone,
        screenerFeedCandidates.length > 0,
        foldedStore,
    ]);

    const lastDispatchedChangePoolRef = useRef<string>('');
    useEffect(() => {
        try {
            const enableChangeFilter = scanConfig.enableChangeFilter !== false;
            const enableGainers = scanConfig.enableGainers !== false;
            const enableLosers = scanConfig.enableLosers !== false;
            const minGain = scanConfig.minGainChange !== undefined ? Number(scanConfig.minGainChange) : (scanConfig.minChange !== undefined ? Number(scanConfig.minChange) : 1);
            const minLoss = scanConfig.minLossChange !== undefined ? Number(scanConfig.minLossChange) : (scanConfig.minChange !== undefined ? Number(scanConfig.minChange) : 1);

            const volumeFilteredList = sortedList1.filter(item => checkVolumeRule(item, scanConfig));
            const changeFilteredPoolItems: any[] = [];
            volumeFilteredList.forEach(item => {
                if (!enableChangeFilter) return;
                const chg = item.change !== undefined ? item.change : 0;
                const absChg = Math.abs(chg);
                let matches = false;
                let type: 'GAINERS' | 'LOSERS' = 'GAINERS';

                if (chg >= 0) {
                    if (enableGainers && chg >= minGain) {
                        matches = true;
                        type = 'GAINERS';
                    }
                } else {
                    if (enableLosers && absChg >= minLoss) {
                        matches = true;
                        type = 'LOSERS';
                    }
                }

                if (matches) {
                    changeFilteredPoolItems.push({
                        symbol: item.symbol,
                        change: chg,
                        price: item.price || 0,
                        type
                    });
                }
            });

            const jsonStr = JSON.stringify(changeFilteredPoolItems);
            if (jsonStr === lastDispatchedChangePoolRef.current) return;
            lastDispatchedChangePoolRef.current = jsonStr;

            const changeKey = selectedStrategyId ? `SCANNER_CHANGE_FILTERED_POOL_${selectedStrategyId}` : 'SCANNER_CHANGE_FILTERED_POOL';
            localStorage.setItem(changeKey, jsonStr);
            localStorage.setItem('SCANNER_CHANGE_FILTERED_POOL', jsonStr);
            setTimeout(() => {
                window.dispatchEvent(new CustomEvent('scanner_change_pool_updated', {
                    detail: { pool: changeFilteredPoolItems, strategyId: selectedStrategyId || 'strat-1' }
                }));
            }, 0);
        } catch (_) {}
    }, [sortedSymbolsKey, scanConfig.enableChangeFilter, scanConfig.enableGainers, scanConfig.enableLosers, scanConfig.minChange, scanConfig.minGainChange, scanConfig.minLossChange, selectedStrategyId]);

    const klineKeepSymbols = useMemo(() => {
        const set = new Set<string>();
        (filteredList || []).forEach((item) => {
            if (item?.symbol) set.add(item.symbol);
        });
        if (selectionMode === 'FOLDED') {
            (['BOTTOM', 'TOP', 'SIDEWAYS'] as FoldedZoneType[]).forEach((z) => {
                (foldedState.pools[z] || []).forEach((e) => {
                    if (e?.symbol) set.add(`${stripUsdt(e.symbol)}/USDT`);
                });
            });
        }
        return Array.from(set);
    }, [filteredList, selectionMode, foldedState.pools]);

    const klineKeepSymbolsKey = useMemo(() => [...klineKeepSymbols].sort().join(','), [klineKeepSymbols]);

    // 🏛️ [中央行情数据总线]: 只要列表1 (市场初筛列表) 或折叠三区池发生变动，自动同步预热入选币种在列表2所选周期 (300 根) 基线 K 线，并执行退池即焚
    useEffect(() => {
        if (klineKeepSymbols.length > 0) {
            const timer = setTimeout(() => {
                klineDailyStore.syncShortlistMultiTfKlines(klineKeepSymbols);
                klineDailyStore.evictStaleCandidates(klineKeepSymbols);
            }, 150);
            return () => clearTimeout(timer);
        } else {
            klineDailyStore.evictStaleCandidates([]);
        }
    }, [klineKeepSymbolsKey]);

    // 🚀 [核心引擎: 定向推送至列表2智能漏斗与选币过滤]
    const pushConfig = scanConfig.list2PushConfig;
    const requireTrendThreshold = Boolean(scanConfig.instantOpenEnabled || scanConfig.instantReopenEnabled);
    const hasAnyPushSubRule = Boolean(
        pushConfig?.enableTopN || pushConfig?.enableChg24h || pushConfig?.enableChg8am || 
        pushConfig?.enableVol24h || pushConfig?.enableVol8am || pushConfig?.enableBounce8am || pushConfig?.enableBounce24h
    );
    const isPushEffectivelyEnabled = Boolean(
        (pushConfig?.enabled !== false && hasAnyPushSubRule) || 
        pushConfig?.enabled || 
        scanConfig.instantOpenEnabled ||
        scanConfig.instantReopenEnabled
    );

    const { list2PushCandidates, list2InstantPoolCandidates } = useMemo(() => {
        // 🔒 [折叠区选币联动推送至列表2]：已手动推入列表2，或已勾选「推列表2」的子区中出现有效拐点(signalReady)且满足最低流动性底线(minPushLiquidityM)的币种
        if (selectionMode === 'FOLDED') {
            const minLiqM = Math.max(0, Number(foldedState.zoneRulesConfig.minPushLiquidityM) || 0);
            const seen = new Set<string>();
            const pushed: ScannerItem[] = [];
            (['BOTTOM', 'TOP', 'SIDEWAYS'] as FoldedZoneType[]).forEach((z) => {
                (foldedState.pools[z] || []).forEach((entry) => {
                    const isManualPush = Boolean(entry.manualPushedToList2);
                    const isAutoPush = Boolean(foldedState.pushToList2Zones[z] && entry.signalReady);
                    if (!isManualPush && !isAutoPush) return;
                    const norm = stripUsdt(entry.symbol);
                    if (!norm || seen.has(norm)) return;
                    const item = buildFoldedScannerItem(entry);
                    const volM = Number(item.volume24h) || 0;
                    if (!isManualPush && minLiqM > 0 && volM < minLiqM) return;
                    seen.add(norm);
                    pushed.push(item);
                });
            });
            return { list2PushCandidates: pushed, list2InstantPoolCandidates: pushed };
        }

        // 🔒 [固定选币直通放行]: 固定选币模式下（且未开启立即开精筛时），市场初筛中的币种直接进入列表2进行扫描
        if (scanConfig.useCustomOnly && fixedModeView === 'MONITOR' && !scanConfig.instantOpenEnabled && !scanConfig.instantReopenEnabled && !scanConfig.instantOpenUsePushFilter) {
            return { list2PushCandidates: filteredList, list2InstantPoolCandidates: filteredList };
        }

        if (!pushConfig || !isPushEffectivelyEnabled) {
            if (requireTrendThreshold) return { list2PushCandidates: [], list2InstantPoolCandidates: [] };
            // 未启用定向推送时，默认初筛列表全量直接进入列表2
            return { list2PushCandidates: filteredList, list2InstantPoolCandidates: filteredList };
        }

        const isShortMode = scanConfig.instantOpenDirection === 'SHORT';

        const minChg24 = Math.abs(Number(pushConfig.minChg24h) || 0);
        const minChg8am = Math.abs(Number(pushConfig.minChg8am) || 0);
        const minVol24 = Number(pushConfig.minVol24h) || 0;
        const minVol8am = Number(pushConfig.minVol8am) || 0;
        const minBounce24 = Math.abs(Number(pushConfig.minBounce24h) || 0);
        const minBounce8am = Math.abs(Number(pushConfig.minBounce8am) || 0);

        const hasValidTrendRule = Boolean(
            (pushConfig.enableChg24h && minChg24 > 0) ||
            (pushConfig.enableChg8am && minChg8am > 0) ||
            (pushConfig.enableBounce24h && minBounce24 > 0) ||
            (pushConfig.enableBounce8am && minBounce8am > 0)
        );

        // 🔒 核心铁律：只要开启“立即开”或“平仓后续开”，必须绑定并启用至少一项有效的【趋势涨跌幅/极值涨跌幅】过滤条件
        if (requireTrendThreshold && !hasValidTrendRule) {
            return { list2PushCandidates: [], list2InstantPoolCandidates: [] };
        }

        // 读取全量行情缓存中的 24H 最高/最低价兜底映射，与 ScannerDashboard 保持 100% 一致
        const rawLowMap: Record<string, number> = {};
        const rawHighMap: Record<string, number> = {};
        try {
            let parsed: any = (typeof window !== 'undefined' && Array.isArray((window as any).__SCANNER_RAW_DATA_MEM__))
                ? (window as any).__SCANNER_RAW_DATA_MEM__
                : null;
            if (!parsed) {
                const rawCache = localStorage.getItem('SCANNER_RAW_DATA_CACHE');
                if (rawCache) {
                    parsed = JSON.parse(rawCache);
                    if (Array.isArray(parsed) && typeof window !== 'undefined') {
                        (window as any).__SCANNER_RAW_DATA_MEM__ = parsed;
                    }
                }
            }
            if (Array.isArray(parsed)) {
                for (let i = 0; i < parsed.length; i++) {
                    const d = parsed[i];
                    if (d && d.symbol) {
                        const norm = normalizeSym(d.symbol);
                        const lp = parseFloat(d.lowPrice);
                        if (lp > 0) {
                            rawLowMap[norm] = lp;
                            rawLowMap[`${norm}USDT`] = lp;
                        }
                        const hp = parseFloat(d.highPrice);
                        if (hp > 0) {
                            rawHighMap[norm] = hp;
                            rawHighMap[`${norm}USDT`] = hp;
                        }
                    }
                }
            }
        } catch (_) {}

        // 统一提取24H交易额 (单位: 百万M USDT)
        const getVol24 = (item: ScannerItem): number => {
            if (item.volume24h !== undefined && item.volume24h !== null && !isNaN(Number(item.volume24h)) && Number(item.volume24h) > 0) {
                return Number(item.volume24h);
            }
            if (item.quoteVolume !== undefined && item.quoteVolume !== null && !isNaN(Number(item.quoteVolume))) {
                const qv = Number(item.quoteVolume);
                return !isNaN(qv) ? qv / 1_000_000 : 0;
            }
            if (item.price && item.volume) {
                const pv = Number(item.price) * Number(item.volume);
                return !isNaN(pv) ? pv / 1_000_000 : 0;
            }
            return 0;
        };

        // 统一提取8AM交易额 (单位: 百万M USDT)
        const getVol8 = (item: ScannerItem): number => {
            const normSym = `${normalizeSym(item.symbol)}USDT`;
            const v8 = getVolume8am(item.symbol) || getVolume8am(normSym);
            if (v8?.volume8am !== undefined && !isNaN(Number(v8.volume8am))) {
                return Number(v8.volume8am);
            }
            if (item.volume8am !== undefined && item.volume8am !== null && !isNaN(Number(item.volume8am))) {
                return Number(item.volume8am);
            }
            return 0;
        };

        // 统一提取24H涨跌幅 (%)
        const getChg24 = (item: ScannerItem): number | null => {
            const it = item as any;
            if (item.change !== undefined && item.change !== null && !isNaN(Number(item.change))) return Number(item.change);
            if (it.chg24h !== undefined && !isNaN(Number(it.chg24h))) return Number(it.chg24h);
            if (it.priceChangePercent !== undefined && !isNaN(Number(it.priceChangePercent))) return Number(it.priceChangePercent);
            return null;
        };

        // 🔒 统一提取8AM涨跌幅 (%)：严禁在8AM数据未加载完成时拿24H涨跌幅冒充兜底，缺失时必须返回 null
        const getChg8 = (item: ScannerItem): number | null => {
            const normSym = `${normalizeSym(item.symbol)}USDT`;
            const v8 = getVolume8am(item.symbol) || getVolume8am(normSym);
            if (v8?.change8am !== undefined && v8?.change8am !== null && !isNaN(Number(v8.change8am))) {
                return Number(v8.change8am);
            }
            if (item.change8am !== undefined && item.change8am !== null && !isNaN(Number(item.change8am))) {
                return Number(item.change8am);
            }
            const it = item as any;
            if (it.chg8am !== undefined && it.chg8am !== null && !isNaN(Number(it.chg8am))) {
                return Number(it.chg8am);
            }
            return null;
        };

        const resolveLivePrice = (item: ScannerItem, fallback: number): number => {
            if (currentPrices) {
                const rawSym = item.symbol;
                const norm = normalizeSym(rawSym);
                const p = currentPrices[rawSym] || currentPrices[`${norm}USDT`] || currentPrices[norm];
                if (p !== undefined && p > 0) return Number(p);
            }
            return fallback;
        };

        // 做多：8AM最低点到当前的涨幅；做空：8AM最高点到当前的跌幅
        const getBounce8am = (item: ScannerItem): number | null => {
            const normSym = `${normalizeSym(item.symbol)}USDT`;
            const v8 = getVolume8am(item.symbol) || getVolume8am(normSym);
            const curPrice = resolveLivePrice(item, Number(item.price || v8?.lastPrice || 0));
            if (isShortMode) {
                const high8 = Number(v8?.highPrice || (item as any).highPrice8am || 0);
                if (high8 > 0 && curPrice > 0) {
                    return ((high8 - curPrice) / high8) * 100;
                }
                return null;
            } else {
                const low8 = Number(v8?.lowPrice || (item as any).lowPrice8am || 0);
                if (low8 > 0 && curPrice > 0) {
                    return ((curPrice - low8) / low8) * 100;
                }
                return null;
            }
        };

        // 做多：24H最低点到当前的涨幅；做空：24H最高点到当前的跌幅
        const getBounce24h = (item: ScannerItem): number | null => {
            const norm = normalizeSym(item.symbol);
            const curPrice = resolveLivePrice(item, Number(item.price || 0));
            if (isShortMode) {
                const high24 = Number(item.highPrice || (item as any).high || rawHighMap[norm] || rawHighMap[`${norm}USDT`] || 0);
                if (high24 > 0 && curPrice > 0) {
                    return ((high24 - curPrice) / high24) * 100;
                }
                return null;
            } else {
                const low24 = Number(item.lowPrice || (item as any).low || rawLowMap[norm] || rawLowMap[`${norm}USDT`] || 0);
                if (low24 > 0 && curPrice > 0) {
                    return ((curPrice - low24) / low24) * 100;
                }
                return null;
            }
        };

        // 1. 拆分【趋势涨跌幅门槛】与【成交额门槛】判断条件（随“多/空”方向严格联动涨幅/跌幅）
        const trendFilterChecks: ((item: ScannerItem) => boolean)[] = [];
        const volFilterChecks: ((item: ScannerItem) => boolean)[] = [];

        if (pushConfig.enableChg24h) {
            trendFilterChecks.push((item) => {
                if (minChg24 <= 0) return false;
                const c24 = getChg24(item);
                if (c24 === null) return false;
                return isShortMode ? (-c24 >= minChg24) : (c24 >= minChg24);
            });
        }

        if (pushConfig.enableChg8am) {
            trendFilterChecks.push((item) => {
                if (minChg8am <= 0) return false;
                const c8 = getChg8(item);
                if (c8 === null) return false;
                return isShortMode ? (-c8 >= minChg8am) : (c8 >= minChg8am);
            });
        }

        if (pushConfig.enableBounce24h) {
            trendFilterChecks.push((item) => {
                if (minBounce24 <= 0) return false;
                const b24 = getBounce24h(item);
                if (b24 === null) return false;
                return b24 >= minBounce24;
            });
        }

        if (pushConfig.enableBounce8am) {
            trendFilterChecks.push((item) => {
                if (minBounce8am <= 0) return false;
                const b8 = getBounce8am(item);
                if (b8 === null) return false;
                return b8 >= minBounce8am;
            });
        }

        if (pushConfig.enableVol24h) {
            volFilterChecks.push((item) => {
                return minVol24 > 0 && getVol24(item) >= minVol24;
            });
        }

        if (pushConfig.enableVol8am) {
            volFilterChecks.push((item) => {
                return minVol8am > 0 && getVol8(item) >= minVol8am;
            });
        }

        // 第一步：根据 OR / AND 模式执行指标阈值过滤
        let candidates = filteredList.filter(item => {
            if (requireTrendThreshold) {
                if (trendFilterChecks.length === 0) return false;
                if (pushConfig.mode === 'AND') {
                    return trendFilterChecks.every(check => check(item)) && volFilterChecks.every(check => check(item));
                } else {
                    // OR 模式下：开启“立即开”时，必须至少满足一项已勾选的【趋势涨跌幅/极值涨跌幅】条件
                    return trendFilterChecks.some(check => check(item));
                }
            }

            const allFilterChecks = [...trendFilterChecks, ...volFilterChecks];
            if (allFilterChecks.length === 0) {
                // 未勾选任何门槛条件时，仅当开启了 TopN 排序截取时允许进入第二步截取；否则返回 false 避免全量假命中
                return Boolean(pushConfig.enableTopN);
            }
            if (pushConfig.mode === 'AND') {
                return allFilterChecks.every(check => check(item));
            } else {
                return allFilterChecks.some(check => check(item));
            }
        });

        // 保留 TopN 截取前的完整初筛门槛池，供“立即开”按 [下限~上限] 区间精筛（避免被超高涨幅币占满 TopN 后挤出区间币种）
        const preTopNCandidates = candidates;

        // 第二步：根据头部排序规则进行 Top N 排名截取（供列表 2 观察池使用）
        if (pushConfig.enableTopN && candidates.length > 0) {
            const sortKey = pushConfig.topNSortKey || 'CHG_8AM_ABS';
            const count = Math.max(1, Number(pushConfig.topNCount) || 10);

            const sorted = [...candidates].sort((a, b) => {
                const chg24_a = getChg24(a) ?? 0;
                const chg24_b = getChg24(b) ?? 0;
                const chg8_a = getChg8(a) ?? 0;
                const chg8_b = getChg8(b) ?? 0;
                const vol24_a = getVol24(a);
                const vol24_b = getVol24(b);
                const vol8_a = getVol8(a);
                const vol8_b = getVol8(b);

                let diff = 0;
                switch (sortKey) {
                    case 'CHG_24H_ABS':
                        diff = Math.abs(chg24_b) - Math.abs(chg24_a);
                        break;
                    case 'CHG_8AM_ABS':
                        diff = Math.abs(chg8_b) - Math.abs(chg8_a);
                        break;
                    case 'VOL_24H':
                        diff = vol24_b - vol24_a;
                        break;
                    case 'VOL_8AM':
                        diff = vol8_b - vol8_a;
                        break;
                    case 'CHG_24H_DESC':
                        diff = chg24_b - chg24_a;
                        break;
                    case 'CHG_24H_ASC':
                        diff = chg24_a - chg24_b;
                        break;
                    case 'CHG_8AM_DESC':
                        diff = chg8_b - chg8_a;
                        break;
                    case 'CHG_8AM_ASC':
                        diff = chg8_a - chg8_b;
                        break;
                    case 'BOUNCE_8AM':
                        diff = (getBounce8am(b) ?? 0) - (getBounce8am(a) ?? 0);
                        break;
                    case 'BOUNCE_24H':
                        diff = (getBounce24h(b) ?? 0) - (getBounce24h(a) ?? 0);
                        break;
                    default:
                        diff = Math.abs(chg8_b) - Math.abs(chg8_a);
                        break;
                }

                if (diff !== 0) return diff;
                // 次级排序：交易额兜底，保证排序稳定性
                const secDiff = vol24_b - vol24_a;
                if (secDiff !== 0) return secDiff;
                return a.symbol.localeCompare(b.symbol);
            });

            candidates = sorted.slice(0, count);
        }

        return { list2PushCandidates: candidates, list2InstantPoolCandidates: preTopNCandidates };
    }, [selectionMode, foldedState, buildFoldedScannerItem, filteredList, pushConfig, isPushEffectivelyEnabled, requireTrendThreshold, _8amUpdateTick, scanConfig.useCustomOnly, scanConfig.instantOpenDirection, fixedModeView, currentPrices]);

    const foldedPushedSymbolSet = useMemo(() => {
        if (selectionMode !== 'FOLDED') return undefined;
        return new Set(list2PushCandidates.map(item => `${normalizeSym(item.symbol)}USDT`));
    }, [selectionMode, list2PushCandidates]);

    // 映射 Top N 排名 (用于在初筛卡片上醒目标注 #1, #2, ...)
    const pushRankMap = useMemo(() => {
        const map = new Map<string, number>();
        if (pushConfig?.enableTopN || isPushEffectivelyEnabled) {
            list2PushCandidates.forEach((item, index) => {
                map.set(item.symbol, index + 1);
            });
        }
        return map;
    }, [list2PushCandidates, pushConfig?.enableTopN, isPushEffectivelyEnabled]);

    const lastFilteredStrRef = useRef<string | null>(null);
    const lastInstantPoolStrRef = useRef<string | null>(null);

    useEffect(() => {
        if (onFilteredUpdate) {
            const str = list2PushCandidates.map(i => `${i.symbol}_${i.price || 0}_${i.change || 0}_${i.change8am || 0}_${i.volume24h || 0}_${i.volume8am || 0}_${i.lowPrice || 0}_${i.highPrice || 0}`).join('|');
            if (str !== lastFilteredStrRef.current) {
                lastFilteredStrRef.current = str;
                onFilteredUpdate(list2PushCandidates);
                if (typeof window !== 'undefined') {
                    const stratKey = activeStrategyId || selectedStrategyId || 'default';
                    if (!(window as any).__SAVIOR_LIST1_SNAPSHOTS__) {
                        (window as any).__SAVIOR_LIST1_SNAPSHOTS__ = {};
                    }
                    (window as any).__SAVIOR_LIST1_SNAPSHOTS__[stratKey] = {
                        rawList1: list1 || [],
                        filteredList: filteredList || [],
                        preTopNCandidates: list2InstantPoolCandidates || [],
                        pushedCandidates: list2PushCandidates || [],
                        pushConfig: pushConfig || {},
                        isPushEffectivelyEnabled: !!isPushEffectivelyEnabled,
                        updatedAt: Date.now()
                    };
                }
            }
        }
        if (onInstantCandidatesUpdate) {
            const instantStr = list2InstantPoolCandidates.map(i => `${i.symbol}_${i.price || 0}_${i.change || 0}_${i.change8am || 0}_${i.volume24h || 0}_${i.volume8am || 0}_${i.lowPrice || 0}_${i.highPrice || 0}`).join('|');
            if (instantStr !== lastInstantPoolStrRef.current) {
                lastInstantPoolStrRef.current = instantStr;
                onInstantCandidatesUpdate(list2InstantPoolCandidates);
            }
        }
    }, [list2PushCandidates, list2InstantPoolCandidates, onFilteredUpdate, onInstantCandidatesUpdate, list1, filteredList, pushConfig, isPushEffectivelyEnabled, activeStrategyId, selectedStrategyId]);

    return (
        <div className={`flex flex-col h-full bg-slate-900 border-r border-slate-800 flex-1 min-w-[380px] overflow-y-auto custom-scrollbar`}>
            {/* 🎯 多策略并发监控控制面板 */}
            <div className="p-3 bg-slate-950/60 border-b border-slate-800 space-y-2 shrink-0">
                <div className="flex items-center justify-between">
                    <span className="text-[10px] font-bold text-indigo-400 flex items-center gap-1.5 uppercase tracking-wider">
                        <Zap size={11} className="text-indigo-400 animate-pulse fill-indigo-400/20" /> 多策略并发监控
                    </span>
                    {/* Export / Import Strategy config */}
                    <div className="flex gap-1.5">
                        <button
                            onClick={handleOpenExportModal}
                            className="bg-slate-800 hover:bg-slate-700 hover:text-white text-slate-300 rounded px-1.5 py-0.5 text-[9px] font-bold transition-all cursor-pointer flex items-center gap-1 border border-slate-700/50"
                            title="导出当前选中的自动选币策略配置 (可自定义全名，Lists 1-6)"
                        >
                            <Download size={8} /> 导出
                        </button>
                        <label className="bg-slate-800 hover:bg-slate-700 hover:text-white text-slate-300 rounded px-1.5 py-0.5 text-[9px] font-bold transition-all cursor-pointer flex items-center gap-1 border border-slate-700/50">
                            <Upload size={8} /> 导入
                            <input
                                type="file"
                                accept=".json"
                                onChange={(e) => {
                                    const file = e.target.files?.[0];
                                    if (file && onImportStrategy) {
                                        onImportStrategy(selectedStrategyId, file);
                                    }
                                    e.target.value = ''; // Reset input
                                }}
                                className="hidden"
                            />
                        </label>
                    </div>
                </div>

                {/* ⏳ Auto-Rotation Switch & Interval Control */}
                <div className="flex items-center justify-between bg-slate-900/60 p-1.5 rounded border border-slate-800 text-[10px] gap-2">
                    <div className="flex items-center gap-1.5">
                        <label className="relative inline-flex items-center cursor-pointer select-none">
                            <input 
                                type="checkbox" 
                                checked={isRotationEnabled} 
                                onChange={(e) => onToggleRotation(e.target.checked)}
                                className="sr-only peer"
                            />
                            <div className="w-7 h-4 bg-slate-800 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-slate-400 after:border-slate-300 after:border after:rounded-full after:h-3 after:w-3 after:transition-all peer-checked:bg-indigo-600 peer-checked:after:bg-white"></div>
                            <span className="ml-1.5 font-bold text-slate-300">自动轮循</span>
                        </label>
                    </div>

                    {isRotationEnabled && (
                        <div className="text-slate-500 font-bold shrink-0">
                            倒计时: <span className="text-amber-400 font-mono">{Math.floor(rotationTimeLeft / 60)}分{String(rotationTimeLeft % 60).padStart(2, '0')}秒</span>
                        </div>
                    )}

                    <div className="flex items-center gap-1 text-slate-400">
                        <span className="shrink-0">间隔:</span>
                        <input
                            type="number"
                            min={1}
                            max={120}
                            value={rotationIntervalMinutes}
                            onChange={(e) => {
                                const val = Math.max(1, parseInt(e.target.value) || 1);
                                onChangeRotationInterval(val);
                            }}
                            className="bg-slate-950 border border-slate-800 rounded px-1 py-0.5 text-slate-200 font-mono text-[9px] font-bold w-10 text-center focus:outline-none focus:border-indigo-500"
                            title="每个策略轮流扫描的时间（分钟）"
                        />
                        <span className="shrink-0 text-slate-500">分</span>
                    </div>
                </div>

                {/* Strategy Tabs */}
                <div className="flex flex-wrap gap-1 items-center">
                    {strategies.map((strat) => {
                        const isSelected = strat.id === selectedStrategyId;
                        const isEditing = editingId === strat.id;

                        return (
                            <div
                                key={strat.id}
                                className={`flex items-center gap-1 rounded px-2 py-0.5 text-[10px] font-bold transition-all border ${
                                    isSelected
                                        ? "bg-indigo-600/10 text-indigo-300 border-indigo-500/50"
                                        : "bg-slate-800/40 text-slate-400 border-transparent hover:bg-slate-800 hover:text-slate-200"
                                }`}
                            >
                                {isEditing ? (
                                    <input
                                        type="text"
                                        value={editName}
                                        onChange={(e) => setEditName(e.target.value)}
                                        onKeyDown={(e) => {
                                            if (e.key === 'Enter') handleSaveRename(strat.id);
                                            if (e.key === 'Escape') setEditingId(null);
                                        }}
                                        className="bg-slate-900 border border-slate-700 rounded px-1 text-[10px] text-white font-bold w-16 focus:outline-none focus:border-indigo-500"
                                        autoFocus
                                    />
                                ) : (
                                    <span
                                        className="cursor-pointer select-none py-0.5 flex items-center gap-1"
                                        onClick={() => onSelectStrategy(strat.id)}
                                    >
                                        {activeStrategyId === strat.id && (
                                            <div className="flex items-center gap-1 shrink-0">
                                                <div className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                                                {isRotationEnabled && (
                                                    <RotateCw size={9} className="text-emerald-400 animate-spin" />
                                                )}
                                            </div>
                                        )}
                                        {strat.name}
                                    </span>
                                )}

                                {/* Inline Actions */}
                                <div className="flex items-center gap-0.5 ml-1">
                                    {isEditing ? (
                                        <>
                                            <button
                                                onClick={() => handleSaveRename(strat.id)}
                                                className="text-emerald-400 hover:text-white p-0.5 rounded cursor-pointer"
                                            >
                                                <Check size={9} />
                                            </button>
                                            <button
                                                onClick={() => setEditingId(null)}
                                                className="text-red-400 hover:text-white p-0.5 rounded cursor-pointer"
                                            >
                                                <XIcon size={9} />
                                            </button>
                                        </>
                                    ) : (
                                        <>
                                            <button
                                                onClick={() => {
                                                    setEditingId(strat.id);
                                                    setEditName(strat.name);
                                                }}
                                                className="text-slate-500 hover:text-slate-200 p-0.5 rounded cursor-pointer"
                                                title="重命名"
                                            >
                                                <Edit3 size={9} />
                                            </button>
                                            {strategies.length > 1 && (
                                                <button
                                                    type="button"
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        onDeleteStrategy(strat.id);
                                                    }}
                                                    className="text-slate-500 hover:text-red-400 p-0.5 rounded cursor-pointer transition-colors"
                                                    title="删除此策略"
                                                >
                                                    <Trash2 size={9} />
                                                </button>
                                            )}
                                        </>
                                    )}
                                </div>
                            </div>
                        );
                    })}

                    {/* Add Strategy Button */}
                    <button
                        type="button"
                        onClick={(e) => {
                            e.stopPropagation();
                            onAddStrategy();
                        }}
                        className="bg-slate-800/60 hover:bg-slate-800 hover:text-indigo-400 text-slate-400 rounded p-1 transition-all cursor-pointer border border-transparent hover:border-indigo-500/20 flex items-center justify-center"
                        title="添加新选币策略"
                    >
                        <Plus size={10} />
                    </button>
                </div>
            </div>

            {/* 🔒 单币全链路穿透诊断 (左右压缩，按手绘格式布局，牵移到列表上“市场初筛”上方) */}
            <SymbolFilterDiagnosticBar
                scanConfig={scanConfig}
                list1Candidates={list1}
                list2Results={list2Results}
                list3Results={list3Results}
                list3Config={list3Config}
                currentPrices={currentPrices}
            />

            <List1Control
                scanConfig={scanConfig} setScanConfig={setScanConfig} isScanning={isScanning} 
                scanStatusText={scanStatusText} isPaused={isPaused} setIsPaused={setIsPaused} onScan={onScan} 
                fixedModeView={fixedModeView} setFixedModeView={setFixedModeView} 
                onClearWatchlist={() => setScanConfig(p => ({...p, customSymbols: ''}))} 
                onClearBlacklist={onClearBlacklist}
                scanInterval={scanInterval} setScanInterval={setScanInterval}
                marketStats={marketStats}
                nextScanTime={nextScanTime}
                scannerMode={scannerMode}
                setScannerMode={setScannerMode}
                isMajorScanning={isMajorScanning}
                majorProgress={majorProgress}
                runMajorTrendDiscovery={runMajorTrendDiscovery}
                cancelMajorScan={cancelMajorScan}
                backtestProps={backtestProps}
            />
            <div className="px-3 py-2 bg-slate-950 border-b border-slate-800 flex flex-wrap items-center justify-between gap-y-2 sticky top-0 z-10">
                <div className="flex items-center gap-2">
                    <div className="text-[10px] font-bold text-slate-500 uppercase">1. 市场初筛</div>
                    <div className="text-xs font-mono font-bold text-white bg-slate-900 px-1.5 py-0.5 rounded border border-slate-800">{filteredList.length}</div>
                    <button 
                        onClick={() => setShowVisualizer(true)}
                        className="p-1 hover:bg-slate-800 rounded text-slate-400 hover:text-indigo-400 transition-all border border-transparent hover:border-indigo-500/30"
                        title="放大查看 K 线大图"
                    >
                        <Maximize2 size={12} />
                    </button>

                    {/* 选币模式默认主控开关：自动选币 | 固定选币 | 折叠区选币 */}
                    <div className="flex bg-slate-900 p-0.5 rounded border border-slate-800 items-center">
                        <button
                            type="button"
                            onClick={() => setScanConfig(p => ({ ...p, selectionMode: 'AUTO', useCustomOnly: false }))}
                            className={`px-1.5 py-0.5 rounded text-[8px] font-bold transition-all flex items-center gap-1 whitespace-nowrap cursor-pointer ${
                                selectionMode === 'AUTO'
                                    ? 'bg-indigo-600 text-white shadow'
                                    : 'text-slate-500 hover:text-slate-300'
                            }`}
                            title="自动选币：全市场多级漏斗自动筛选"
                        >
                            <span>自动选币</span>
                            <span className={`text-[7px] px-0.5 rounded ${selectionMode === 'AUTO' ? 'bg-emerald-500/20 text-emerald-300' : 'bg-slate-800 text-slate-500'}`}>
                                {selectionMode === 'AUTO' ? '运行中' : '停止'}
                            </span>
                        </button>
                        <button
                            type="button"
                            onClick={() => {
                                setScanConfig(p => ({ ...p, selectionMode: 'FIXED', useCustomOnly: true }));
                                setFixedModeView('MONITOR');
                            }}
                            className={`px-1.5 py-0.5 rounded text-[8px] font-bold transition-all flex items-center gap-1 whitespace-nowrap cursor-pointer ${
                                selectionMode === 'FIXED'
                                    ? 'bg-cyan-600 text-white shadow'
                                    : 'text-slate-500 hover:text-slate-300'
                            }`}
                            title="固定选币：监控池直通放行 (禁止其它非监控币开仓)"
                        >
                            <span>固定选币</span>
                            <span className={`text-[7px] px-0.5 rounded ${selectionMode === 'FIXED' ? 'bg-emerald-500/20 text-emerald-300' : 'bg-slate-800 text-slate-500'}`}>
                                {selectionMode === 'FIXED' ? '运行中' : '停止'}
                            </span>
                        </button>
                        <button
                            type="button"
                            onClick={() => setScanConfig(p => ({ ...p, selectionMode: 'FOLDED', useCustomOnly: false }))}
                            className={`px-1.5 py-0.5 rounded text-[8px] font-bold transition-all flex items-center gap-1 whitespace-nowrap cursor-pointer ${
                                selectionMode === 'FOLDED'
                                    ? 'bg-emerald-600 text-white shadow'
                                    : 'text-slate-500 hover:text-slate-300'
                            }`}
                            title="折叠区选币：按个性化规则筛币，自动/手动投喂至抄底/抄顶/横盘三区"
                        >
                            <Layers size={8.5} />
                            <span>折叠区选币</span>
                            <span className={`text-[7px] px-0.5 rounded font-mono tabular-nums ${selectionMode === 'FOLDED' ? 'bg-emerald-950/60 text-emerald-200' : 'bg-slate-800 text-slate-400'}`}>
                                {foldedTotalCount}
                            </span>
                        </button>
                    </div>

                    {selectionMode === 'FIXED' && (
                        <span className="hidden md:inline-flex items-center gap-1 text-[8px] bg-cyan-950/60 border border-cyan-500/40 text-cyan-300 px-1.5 py-0.5 rounded font-mono">
                            🛡️ 独占开仓保护已生效 (禁止非监控币开仓)
                        </span>
                    )}
                    {selectionMode === 'FOLDED' && (
                        <span className="hidden md:inline-flex items-center gap-1 text-[8px] bg-emerald-950/60 border border-emerald-500/40 text-emerald-300 px-1.5 py-0.5 rounded font-mono">
                            按个性化规则筛币 → 自动/手动投喂三区
                        </span>
                    )}
                    {selectionMode === 'FIXED' && fixedModeView === 'SEARCH' && (
                        <div className="flex gap-1 animate-in fade-in">
                            <button onClick={onSelectAll} className="text-[9px] bg-slate-800 border border-slate-700 px-1.5 py-0.5 rounded text-cyan-400 hover:bg-slate-700 transition-colors">全选</button>
                            <button onClick={onDeselectAll} className="text-[9px] bg-slate-800 border border-slate-700 px-1.5 py-0.5 rounded text-slate-400 hover:text-white hover:bg-slate-700 transition-colors">取消</button>
                        </div>
                    )}
                </div>
                <div className="flex items-center gap-2 flex-wrap text-[9px]">
                    {/* 开仓方向 */}
                    <div className="flex bg-slate-900 p-0.5 rounded border border-slate-800 items-center">
                        <span className="text-[8px] text-slate-500 px-1 font-bold">方向</span>
                        <button
                            onClick={() => setScanConfig(p => ({ ...p, instantOpenDirection: 'LONG' }))}
                            className={`px-1.5 py-0.5 rounded text-[8px] font-bold transition-all ${scanConfig.instantOpenDirection === 'LONG' || !scanConfig.instantOpenDirection ? 'bg-emerald-600 text-white' : 'text-slate-500 hover:text-slate-300'}`}
                            title="开仓方向: 多"
                        >
                            多
                        </button>
                        <button
                            onClick={() => setScanConfig(p => ({ ...p, instantOpenDirection: 'SHORT' }))}
                            className={`px-1.5 py-0.5 rounded text-[8px] font-bold transition-all ${scanConfig.instantOpenDirection === 'SHORT' ? 'bg-rose-600 text-white' : 'text-slate-500 hover:text-slate-300'}`}
                            title="开仓方向: 空"
                        >
                            空
                        </button>
                    </div>

                    {/* 立即开仓 */}
                    <div className="flex items-center gap-1.5 bg-slate-900 px-2 py-0.5 rounded border border-slate-800" title="有新币进入初筛列表时立即开仓（强制绑定定向推送至列表2的趋势门槛过滤条件）">
                        <span className="text-[8px] text-slate-400 font-bold">立即开</span>
                        <button
                            onClick={() => {
                                setIsPushConfigOpen(true);
                                setScanConfig(p => {
                                    const nextInstantOpen = !p.instantOpenEnabled;
                                    const prevPush = p.list2PushConfig;
                                    const hasAnyTrendChecked = Boolean(
                                        prevPush?.enableChg24h ||
                                        prevPush?.enableChg8am ||
                                        prevPush?.enableBounce24h ||
                                        prevPush?.enableBounce8am
                                    );
                                    return { 
                                        ...p, 
                                        instantOpenEnabled: nextInstantOpen,
                                        instantOpenUsePushFilter: nextInstantOpen ? true : p.instantOpenUsePushFilter,
                                        list2PushConfig: nextInstantOpen
                                            ? {
                                                mode: prevPush?.mode || 'OR',
                                                enableChg24h: prevPush?.enableChg24h ?? false,
                                                minChg24h: (prevPush?.minChg24h && prevPush.minChg24h > 0) ? prevPush.minChg24h : 5.0,
                                                // 若此前4项趋势涨跌幅门槛均未勾选，开启“立即开”时自动勾选 8AM 涨幅/跌幅 ≥ 3%
                                                enableChg8am: hasAnyTrendChecked ? Boolean(prevPush?.enableChg8am) : true,
                                                minChg8am: (prevPush?.minChg8am && prevPush.minChg8am > 0) ? prevPush.minChg8am : 3.0,
                                                enableVol24h: prevPush?.enableVol24h ?? false,
                                                minVol24h: prevPush?.minVol24h ?? 30.0,
                                                enableVol8am: prevPush?.enableVol8am ?? false,
                                                minVol8am: prevPush?.minVol8am ?? 15.0,
                                                enableBounce24h: prevPush?.enableBounce24h ?? false,
                                                minBounce24h: (prevPush?.minBounce24h && prevPush.minBounce24h > 0) ? prevPush.minBounce24h : 10.0,
                                                enableBounce8am: prevPush?.enableBounce8am ?? false,
                                                minBounce8am: (prevPush?.minBounce8am && prevPush.minBounce8am > 0) ? prevPush.minBounce8am : 10.0,
                                                enableTopN: prevPush?.enableTopN ?? true,
                                                topNCount: prevPush?.topNCount ?? 10,
                                                topNSortKey: prevPush?.topNSortKey || 'CHG_8AM_ABS',
                                                enabled: true,
                                            }
                                            : p.list2PushConfig
                                    };
                                });
                            }}
                            className={`relative inline-flex h-3.5 w-7 shrink-0 cursor-pointer rounded-full border-transparent transition-colors duration-200 ease-in-out focus:outline-none ${scanConfig.instantOpenEnabled ? 'bg-emerald-500' : 'bg-slate-700'}`}
                        >
                            <span
                                className={`pointer-events-none inline-block h-2.5 w-2.5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out mt-[1px] ${scanConfig.instantOpenEnabled ? 'translate-x-3.5' : 'translate-x-0.5'}`}
                            />
                        </button>
                    </div>

                    {/* 平仓后立即开仓 */}
                    <div className="flex items-center gap-1.5 bg-slate-900 px-2 py-0.5 rounded border border-slate-800" title="持仓平仓后，如果仍满足初筛条件则立即重新开仓">
                        <span className="text-[8px] text-slate-400 font-bold">平仓后续开</span>
                        <button
                            onClick={() => setScanConfig(p => ({ ...p, instantReopenEnabled: !p.instantReopenEnabled }))}
                            className={`relative inline-flex h-3.5 w-7 shrink-0 cursor-pointer rounded-full border-transparent transition-colors duration-200 ease-in-out focus:outline-none ${scanConfig.instantReopenEnabled ? 'bg-blue-500' : 'bg-slate-700'}`}
                        >
                            <span
                                className={`pointer-events-none inline-block h-2.5 w-2.5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out mt-[2px] ${scanConfig.instantReopenEnabled ? 'translate-x-3.5' : 'translate-x-0.5'}`}
                            />
                        </button>
                    </div>

                    {/* 🎯 按定向推送至列表2的规则条件精筛开仓 */}
                    {(() => {
                        const isPushActive = scanConfig.instantOpenUsePushFilter || scanConfig.instantOpenEnabled;
                        return (
                            <div 
                                className={`flex items-center gap-1 px-2 py-0.5 rounded border cursor-pointer transition-all ${isPushActive ? 'bg-indigo-950/60 border-indigo-500/50 text-indigo-300' : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'}`}
                                onClick={() => setScanConfig(p => ({ ...p, instantOpenUsePushFilter: !p.instantOpenUsePushFilter }))}
                                title="开启后，“立即开”与“平仓后续开”将严格经过‘定向推送至列表2’漏斗（如交易额、涨跌幅、Top N 截取等）规则精筛过滤后再触发开仓"
                            >
                                <span className="text-[8px] font-bold">🎯 按定向推送精筛开仓</span>
                                <span className={`text-[8px] font-mono px-1 rounded ${isPushActive ? 'bg-indigo-500 text-white font-bold' : 'bg-slate-800 text-slate-500'}`}>
                                    {isPushActive ? '开启' : '关闭'}
                                </span>
                            </div>
                        );
                    })()}

                    {/* 数量提示 */}
                    <div 
                        className="bg-slate-800/50 border border-slate-700/40 text-[8px] text-slate-400 px-1.5 py-0.5 rounded"
                        title="开仓数量、杠杆以及单仓金额等由列表 6 (战术终端) 的设置决定"
                    >
                        数量由列表6设置
                    </div>
                </div>
            </div>
            
            {showVisualizer && (
                <ScannerVisualizerModal 
                    title="1. 市场初筛"
                    items={filteredList.map(i => ({ symbol: i.symbol, timeframe: scanConfig.list1DefaultTf || '1d', source: 'list1' }))}
                    defaultTf={scanConfig.list1DefaultTf || '1d'}
                    defaultLimit={500}
                    watchlist={
                        scannerMode === 'BACKTEST' && backtestProps
                            ? (backtestProps.customSymbols || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
                            : Array.from(customSymbolSet)
                    }
                    onAddToWatchlist={(symbol) => {
                        const cleanSym = symbol.replace('USDT', '').toUpperCase();
                        if (scannerMode === 'BACKTEST' && backtestProps) {
                            const current = (backtestProps.customSymbols || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
                            const set = new Set(current);
                            set.add(cleanSym);
                            backtestProps.setCustomSymbols(Array.from(set).join(', '));
                        } else {
                            onToggleSymbol(symbol);
                        }
                    }}
                    executeTradeSafe={executeTradeSafe}
                    onClose={() => setShowVisualizer(false)}
                />
            )}

            {selectionMode === 'FOLDED' ? (
                <FoldedZonePanel
                    currentPrices={currentPrices}
                    pushedSymbolSet={foldedPushedSymbolSet}
                    onRunPatrolAndFeed={handleRunFoldedPatrolAndFeed}
                    screenerMatchCount={screenerMatchedList.length}
                    actionFeedback={foldedActionFeedback}
                    onOpenChart={(sym, tf) =>
                        setChartData({
                            symbol: sym,
                            tf: tf || scanConfig.list1DefaultTf || '1d',
                            timeframe: tf || scanConfig.list1DefaultTf || '1d',
                            lookbackDays,
                            source: 'list1',
                        })
                    }
                />
            ) : (
            <>
            {/* 🚀 定向推送至列表2 (扫描漏斗总控面板) */}
            <div className="px-3 py-2 bg-slate-950/80 border-b border-indigo-900/40 text-[10px] space-y-2">
                <div className="flex items-center justify-between">
                    <div className="flex items-center gap-1.5 cursor-pointer select-none" onClick={() => setIsPushConfigOpen(!isPushConfigOpen)}>
                        <button 
                            type="button"
                            className="text-slate-400 hover:text-slate-200 transition-transform"
                        >
                            {isPushConfigOpen ? <ChevronDown size={13} className="text-indigo-400" /> : <ChevronRight size={13} className="text-indigo-400" />}
                        </button>
                        <span className="font-extrabold text-indigo-300 flex items-center gap-1 text-[10.5px]">
                            <Send size={11} className="text-indigo-400" /> 定向推送至列表2 (趋势漏斗)
                        </span>
                    </div>

                    <div className="flex items-center gap-2">
                        {/* 实时命中统计反馈 (可点击切换：仅看推送截取 / 查看全量初筛) */}
                        <button
                            type="button"
                            onClick={() => setViewOnlyPushed(prev => !prev)}
                            className={`flex items-center gap-1 text-[9.5px] font-mono px-1.5 py-0.5 rounded border transition-all cursor-pointer ${
                                viewOnlyPushed 
                                    ? 'bg-amber-950/60 border-amber-500/60 text-amber-300 ring-1 ring-amber-500/40' 
                                    : 'bg-slate-900 border-slate-800 hover:border-slate-700'
                            }`}
                            title={viewOnlyPushed ? "当前为仅看推送截取币种，点击切回全量初筛" : "点击仅看定向截取推送池"}
                        >
                            <span className="text-slate-500">推送池:</span>
                            <span className={`text-[12px] font-black tabular-nums leading-none ${isPushEffectivelyEnabled ? 'text-amber-400' : 'text-slate-200'}`}>
                                {list2PushCandidates.length}
                            </span>
                            <span className="text-slate-600">/</span>
                            <span className="text-[11px] font-bold tabular-nums leading-none text-slate-300">{filteredList.length}</span>
                            <span className="text-slate-400">币</span>
                            {viewOnlyPushed && <span className="text-[7.5px] bg-amber-500 text-black px-1 rounded font-black ml-0.5">仅看推送</span>}
                        </button>

                        {/* 定向推送总开关 */}
                        <label className="flex items-center gap-1 cursor-pointer select-none">
                            <input 
                                type="checkbox"
                                checked={isPushEffectivelyEnabled}
                                onChange={(e) => {
                                    const checked = e.target.checked;
                                    setScanConfig(prev => ({
                                        ...prev,
                                        list2PushConfig: {
                                            ...(prev.list2PushConfig || {
                                                mode: 'OR',
                                                enableChg24h: false,
                                                minChg24h: 5.0,
                                                enableChg8am: true,
                                                minChg8am: 3.0,
                                                enableVol24h: false,
                                                minVol24h: 30.0,
                                                enableVol8am: false,
                                                minVol8am: 15.0,
                                                enableBounce24h: false,
                                                minBounce24h: 10.0,
                                                enableBounce8am: false,
                                                minBounce8am: 10.0,
                                                topNCount: 10,
                                                topNSortKey: 'CHG_8AM_ABS',
                                            }),
                                            enabled: checked,
                                            enableTopN: checked ? (prev.list2PushConfig?.enableTopN ?? true) : false,
                                        }
                                    }));
                                }}
                                className="w-3.5 h-3.5 rounded text-indigo-600 focus:ring-indigo-500 border-slate-700 bg-slate-800 accent-indigo-500 cursor-pointer"
                            />
                            <span className={`font-bold text-[9.5px] ${isPushEffectivelyEnabled ? 'text-indigo-300' : 'text-slate-400'}`}>
                                {isPushEffectivelyEnabled ? '已开启定向' : '全量直推'}
                            </span>
                        </label>
                    </div>
                </div>

                {isPushConfigOpen && (
                    <div className="pt-1.5 border-t border-slate-800/60 space-y-2 animate-in fade-in">
                        {/* 1. 过滤逻辑模式 (单选/多选 + OR/AND) */}
                        <div className="flex items-center justify-between text-[9px]">
                            <span className="text-slate-400 font-bold flex items-center gap-1">
                                <Filter size={10} className="text-indigo-400" /> ① 趋势门槛过滤 (多选/单选):
                            </span>
                            <div className="flex items-center gap-1 bg-slate-900 p-0.5 rounded border border-slate-800">
                                <button
                                    type="button"
                                    onClick={() => setScanConfig(prev => ({
                                        ...prev,
                                        list2PushConfig: {
                                            ...(prev.list2PushConfig || {
                                                enabled: true,
                                                enableChg24h: false, minChg24h: 5.0,
                                                enableChg8am: true, minChg8am: 3.0,
                                                enableVol24h: false, minVol24h: 30.0,
                                                enableVol8am: false, minVol8am: 15.0,
                                                enableBounce24h: false, minBounce24h: 10.0,
                                                enableBounce8am: false, minBounce8am: 10.0,
                                                enableTopN: true, topNCount: 10, topNSortKey: 'CHG_8AM_ABS'
                                            }),
                                            enabled: true,
                                            mode: 'OR'
                                        }
                                    }))}
                                    className={`px-1.5 py-0.5 rounded text-[8.5px] font-bold transition-all ${pushConfig?.mode !== 'AND' ? 'bg-indigo-600 text-white shadow' : 'text-slate-400 hover:text-slate-200'}`}
                                    title="满足任意勾选的一项即推入列表2"
                                >
                                    任意满足 (OR)
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setScanConfig(prev => ({
                                        ...prev,
                                        list2PushConfig: {
                                            ...(prev.list2PushConfig || {
                                                enabled: true,
                                                enableChg24h: false, minChg24h: 5.0,
                                                enableChg8am: true, minChg8am: 3.0,
                                                enableVol24h: false, minVol24h: 30.0,
                                                enableVol8am: false, minVol8am: 15.0,
                                                enableBounce24h: false, minBounce24h: 10.0,
                                                enableBounce8am: false, minBounce8am: 10.0,
                                                enableTopN: true, topNCount: 10, topNSortKey: 'CHG_8AM_ABS'
                                            }),
                                            enabled: true,
                                            mode: 'AND'
                                        }
                                    }))}
                                    className={`px-1.5 py-0.5 rounded text-[8.5px] font-bold transition-all ${pushConfig?.mode === 'AND' ? 'bg-indigo-600 text-white shadow' : 'text-slate-400 hover:text-slate-200'}`}
                                    title="必须同时满足所有已勾选的条件才推入列表2"
                                >
                                    全部满足 (AND)
                                </button>
                            </div>
                        </div>

                        {/* 六项独立可配指标卡片 */}
                        <div className="grid grid-cols-2 gap-1.5">
                            {/* 条件 1: 24H 涨幅 (多) / 24H 跌幅 (空) [下限 ~ 上限] */}
                            <div className={`p-1.5 rounded border transition-all flex items-center justify-between gap-1 ${pushConfig?.enableChg24h ? 'bg-indigo-950/20 border-indigo-500/40' : 'bg-slate-900/50 border-slate-800/80'}`}>
                                <label className="flex items-center gap-1 cursor-pointer select-none shrink-0" title="落在 [下限~上限] 范围内时列表1立即开仓；超出上限则列表1不开仓，交给列表2观察 (上限填0代表不封顶)">
                                    <input 
                                        type="checkbox"
                                        checked={!!pushConfig?.enableChg24h}
                                        onChange={(e) => {
                                            const val = e.target.checked;
                                            setScanConfig(prev => ({
                                                ...prev,
                                                list2PushConfig: {
                                                    ...(prev.list2PushConfig || {
                                                        enabled: true, mode: 'OR', minChg24h: 5.0, maxChg24h: 0, enableChg8am: true, minChg8am: 3.0, maxChg8am: 0, enableVol24h: false, minVol24h: 30.0, enableVol8am: false, minVol8am: 15.0, enableBounce24h: false, minBounce24h: 10.0, maxBounce24h: 0, enableBounce8am: false, minBounce8am: 10.0, maxBounce8am: 0, enableTopN: true, topNCount: 10, topNSortKey: 'CHG_8AM_ABS'
                                                    }),
                                                    enabled: val ? true : (prev.list2PushConfig?.enabled ?? true),
                                                    enableChg24h: val
                                                }
                                            }));
                                        }}
                                        className="w-3 h-3 rounded accent-indigo-500 cursor-pointer"
                                    />
                                    <span className={`text-[8.5px] font-bold ${scanConfig.instantOpenDirection === 'SHORT' ? 'text-rose-300' : 'text-slate-300'}`}>
                                        {scanConfig.instantOpenDirection === 'SHORT' ? '24H 跌幅:' : '24H 涨幅:'}
                                    </span>
                                </label>
                                <div className="flex items-center gap-0.5 shrink-0">
                                    <input 
                                        type="number"
                                        step="0.5"
                                        title="触发下限 (%)"
                                        value={pushConfig?.minChg24h ?? 5.0}
                                        onChange={(e) => {
                                            const v = parseFloat(e.target.value) || 0;
                                            setScanConfig(prev => ({
                                                ...prev,
                                                list2PushConfig: {
                                                    ...(prev.list2PushConfig || {
                                                        enabled: true, mode: 'OR', enableChg24h: true, enableChg8am: true, minChg8am: 3.0, enableVol24h: false, minVol24h: 30.0, enableVol8am: false, minVol8am: 15.0, enableBounce24h: false, minBounce24h: 10.0, enableBounce8am: false, minBounce8am: 10.0, enableTopN: true, topNCount: 10, topNSortKey: 'CHG_8AM_ABS'
                                                    }),
                                                    enabled: true,
                                                    minChg24h: v
                                                }
                                            }));
                                        }}
                                        className="w-8 bg-slate-950 border border-slate-700 text-indigo-300 font-mono font-bold tabular-nums text-[11px] leading-tight text-center px-[1px] py-[1px] rounded [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                                    />
                                    <span className="text-[9px] text-slate-500 font-bold">~</span>
                                    <input 
                                        type="number"
                                        step="0.5"
                                        placeholder="上限"
                                        title="列表1直开上限 (%)：超出此上限则列表1不直开，直接交给列表2观察 (填0或不填代表不设上限)"
                                        value={pushConfig?.maxChg24h || ''}
                                        onChange={(e) => {
                                            const v = parseFloat(e.target.value) || 0;
                                            setScanConfig(prev => ({
                                                ...prev,
                                                list2PushConfig: {
                                                    ...(prev.list2PushConfig || {
                                                        enabled: true, mode: 'OR', enableChg24h: true, minChg24h: 5.0, enableChg8am: true, minChg8am: 3.0, enableVol24h: false, minVol24h: 30.0, enableVol8am: false, minVol8am: 15.0, enableBounce24h: false, minBounce24h: 10.0, enableBounce8am: false, minBounce8am: 10.0, enableTopN: true, topNCount: 10, topNSortKey: 'CHG_8AM_ABS'
                                                    }),
                                                    enabled: true,
                                                    maxChg24h: v
                                                }
                                            }));
                                        }}
                                        className="w-8 bg-slate-950 border border-slate-700 text-amber-300 placeholder-slate-600 placeholder:text-[8.5px] placeholder:font-normal font-mono font-bold tabular-nums text-[11px] leading-tight text-center px-[1px] py-[1px] rounded [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                                    />
                                    <span className="text-[9px] text-slate-400 font-bold">%</span>
                                </div>
                            </div>

                            {/* 条件 2: 8AM 涨幅 (多) / 8AM 跌幅 (空) [下限 ~ 上限] */}
                            <div className={`p-1.5 rounded border transition-all flex items-center justify-between gap-1 ${pushConfig?.enableChg8am ? 'bg-indigo-950/20 border-indigo-500/40' : 'bg-slate-900/50 border-slate-800/80'}`}>
                                <label className="flex items-center gap-1 cursor-pointer select-none shrink-0" title="落在 [下限~上限] 范围内时列表1立即开仓；超出上限则列表1不开仓，交给列表2观察 (上限填0代表不封顶)">
                                    <input 
                                        type="checkbox"
                                        checked={!!pushConfig?.enableChg8am}
                                        onChange={(e) => {
                                            const val = e.target.checked;
                                            setScanConfig(prev => ({
                                                ...prev,
                                                list2PushConfig: {
                                                    ...(prev.list2PushConfig || {
                                                        enabled: true, mode: 'OR', enableChg24h: false, minChg24h: 5.0, minChg8am: 3.0, maxChg8am: 0, enableVol24h: false, minVol24h: 30.0, enableVol8am: false, minVol8am: 15.0, enableBounce24h: false, minBounce24h: 10.0, enableBounce8am: false, minBounce8am: 10.0, enableTopN: true, topNCount: 10, topNSortKey: 'CHG_8AM_ABS'
                                                    }),
                                                    enabled: val ? true : (prev.list2PushConfig?.enabled ?? true),
                                                    enableChg8am: val
                                                }
                                            }));
                                        }}
                                        className="w-3 h-3 rounded accent-indigo-500 cursor-pointer"
                                    />
                                    <span className={`text-[8.5px] font-bold ${scanConfig.instantOpenDirection === 'SHORT' ? 'text-rose-300' : 'text-blue-300'}`}>
                                        {scanConfig.instantOpenDirection === 'SHORT' ? '8AM 跌幅:' : '8AM 涨幅:'}
                                    </span>
                                </label>
                                <div className="flex items-center gap-0.5 shrink-0">
                                    <input 
                                        type="number"
                                        step="0.5"
                                        title="触发下限 (%)"
                                        value={pushConfig?.minChg8am ?? 3.0}
                                        onChange={(e) => {
                                            const v = parseFloat(e.target.value) || 0;
                                            setScanConfig(prev => ({
                                                ...prev,
                                                list2PushConfig: {
                                                    ...(prev.list2PushConfig || {
                                                        enabled: true, mode: 'OR', enableChg24h: false, minChg24h: 5.0, enableChg8am: true, enableVol24h: false, minVol24h: 30.0, enableVol8am: false, minVol8am: 15.0, enableBounce24h: false, minBounce24h: 10.0, enableBounce8am: false, minBounce8am: 10.0, enableTopN: true, topNCount: 10, topNSortKey: 'CHG_8AM_ABS'
                                                    }),
                                                    enabled: true,
                                                    minChg8am: v
                                                }
                                            }));
                                        }}
                                        className="w-8 bg-slate-950 border border-slate-700 text-blue-300 font-mono font-bold tabular-nums text-[11px] leading-tight text-center px-[1px] py-[1px] rounded [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                                    />
                                    <span className="text-[9px] text-slate-500 font-bold">~</span>
                                    <input 
                                        type="number"
                                        step="0.5"
                                        placeholder="上限"
                                        title="列表1直开上限 (%)：超出此上限则列表1不直开，直接交给列表2观察 (填0或不填代表不设上限)"
                                        value={pushConfig?.maxChg8am || ''}
                                        onChange={(e) => {
                                            const v = parseFloat(e.target.value) || 0;
                                            setScanConfig(prev => ({
                                                ...prev,
                                                list2PushConfig: {
                                                    ...(prev.list2PushConfig || {
                                                        enabled: true, mode: 'OR', enableChg24h: false, minChg24h: 5.0, enableChg8am: true, minChg8am: 3.0, enableVol24h: false, minVol24h: 30.0, enableVol8am: false, minVol8am: 15.0, enableBounce24h: false, minBounce24h: 10.0, enableBounce8am: false, minBounce8am: 10.0, enableTopN: true, topNCount: 10, topNSortKey: 'CHG_8AM_ABS'
                                                    }),
                                                    enabled: true,
                                                    maxChg8am: v
                                                }
                                            }));
                                        }}
                                        className="w-8 bg-slate-950 border border-slate-700 text-amber-300 placeholder-slate-600 placeholder:text-[8.5px] placeholder:font-normal font-mono font-bold tabular-nums text-[11px] leading-tight text-center px-[1px] py-[1px] rounded [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                                    />
                                    <span className="text-[9px] text-slate-400 font-bold">%</span>
                                </div>
                            </div>

                            {/* 条件 3: 24H 交易额 */}
                            <div className={`p-1.5 rounded border transition-all flex items-center justify-between ${pushConfig?.enableVol24h ? 'bg-indigo-950/20 border-indigo-500/40' : 'bg-slate-900/50 border-slate-800/80'}`}>
                                <label className="flex items-center gap-1 cursor-pointer select-none">
                                    <input 
                                        type="checkbox"
                                        checked={!!pushConfig?.enableVol24h}
                                        onChange={(e) => {
                                            const val = e.target.checked;
                                            setScanConfig(prev => ({
                                                ...prev,
                                                list2PushConfig: {
                                                    ...(prev.list2PushConfig || {
                                                        enabled: true, mode: 'OR', enableChg24h: false, minChg24h: 5.0, enableChg8am: true, minChg8am: 3.0, minVol24h: 30.0, enableVol8am: false, minVol8am: 15.0, enableBounce24h: false, minBounce24h: 10.0, enableBounce8am: false, minBounce8am: 10.0, enableTopN: true, topNCount: 10, topNSortKey: 'CHG_8AM_ABS'
                                                    }),
                                                    enabled: val ? true : (prev.list2PushConfig?.enabled ?? true),
                                                    enableVol24h: val
                                                }
                                            }));
                                        }}
                                        className="w-3 h-3 rounded accent-indigo-500 cursor-pointer"
                                    />
                                    <span className="text-[9px] font-bold text-slate-300">24H 交易额 ≥</span>
                                </label>
                                <div className="flex items-center gap-0.5">
                                    <input 
                                        type="number"
                                        step="5"
                                        value={pushConfig?.minVol24h ?? 30.0}
                                        onChange={(e) => {
                                            const v = parseFloat(e.target.value) || 0;
                                            setScanConfig(prev => ({
                                                ...prev,
                                                list2PushConfig: {
                                                    ...(prev.list2PushConfig || {
                                                        enabled: true, mode: 'OR', enableChg24h: false, minChg24h: 5.0, enableChg8am: true, minChg8am: 3.0, enableVol24h: true, enableVol8am: false, minVol8am: 15.0, enableBounce24h: false, minBounce24h: 10.0, enableBounce8am: false, minBounce8am: 10.0, enableTopN: true, topNCount: 10, topNSortKey: 'CHG_8AM_ABS'
                                                    }),
                                                    enabled: true,
                                                    minVol24h: v
                                                }
                                            }));
                                        }}
                                        className="w-10 bg-slate-950 border border-slate-700 text-indigo-300 font-mono font-bold tabular-nums text-[11.5px] leading-tight text-center px-0.5 py-[1px] rounded [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                                    />
                                    <span className="text-[9.5px] text-slate-400 font-bold">M</span>
                                </div>
                            </div>

                            {/* 条件 4: 8AM 交易额 */}
                            <div className={`p-1.5 rounded border transition-all flex items-center justify-between ${pushConfig?.enableVol8am ? 'bg-indigo-950/20 border-indigo-500/40' : 'bg-slate-900/50 border-slate-800/80'}`}>
                                <label className="flex items-center gap-1 cursor-pointer select-none">
                                    <input 
                                        type="checkbox"
                                        checked={!!pushConfig?.enableVol8am}
                                        onChange={(e) => {
                                            const val = e.target.checked;
                                            setScanConfig(prev => ({
                                                ...prev,
                                                list2PushConfig: {
                                                    ...(prev.list2PushConfig || {
                                                        enabled: true, mode: 'OR', enableChg24h: false, minChg24h: 5.0, enableChg8am: true, minChg8am: 3.0, enableVol24h: false, minVol24h: 30.0, minVol8am: 15.0, enableBounce24h: false, minBounce24h: 10.0, enableBounce8am: false, minBounce8am: 10.0, enableTopN: true, topNCount: 10, topNSortKey: 'CHG_8AM_ABS'
                                                    }),
                                                    enabled: val ? true : (prev.list2PushConfig?.enabled ?? true),
                                                    enableVol8am: val
                                                }
                                            }));
                                        }}
                                        className="w-3 h-3 rounded accent-indigo-500 cursor-pointer"
                                    />
                                    <span className="text-[9px] font-bold text-blue-300">8AM 交易额 ≥</span>
                                </label>
                                <div className="flex items-center gap-0.5">
                                    <input 
                                        type="number"
                                        step="5"
                                        value={pushConfig?.minVol8am ?? 15.0}
                                        onChange={(e) => {
                                            const v = parseFloat(e.target.value) || 0;
                                            setScanConfig(prev => ({
                                                ...prev,
                                                list2PushConfig: {
                                                    ...(prev.list2PushConfig || {
                                                        enabled: true, mode: 'OR', enableChg24h: false, minChg24h: 5.0, enableChg8am: true, minChg8am: 3.0, enableVol24h: false, minVol24h: 30.0, enableVol8am: true, enableBounce24h: false, minBounce24h: 10.0, enableBounce8am: false, minBounce8am: 10.0, enableTopN: true, topNCount: 10, topNSortKey: 'CHG_8AM_ABS'
                                                    }),
                                                    enabled: true,
                                                    minVol8am: v
                                                }
                                            }));
                                        }}
                                        className="w-10 bg-slate-950 border border-slate-700 text-blue-300 font-mono font-bold tabular-nums text-[11.5px] leading-tight text-center px-0.5 py-[1px] rounded [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                                    />
                                    <span className="text-[9.5px] text-slate-400 font-bold">M</span>
                                </div>
                            </div>

                            {/* 条件 5: 24H 最低点涨幅 (多) / 24H 最高点跌幅 (空) [下限 ~ 上限] */}
                            <div className={`p-1.5 rounded border transition-all flex items-center justify-between gap-1 ${pushConfig?.enableBounce24h ? 'bg-indigo-950/20 border-indigo-500/40' : 'bg-slate-900/50 border-slate-800/80'}`}>
                                <label className="flex items-center gap-1 cursor-pointer select-none shrink-0" title="落在 [下限~上限] 范围内时列表1立即开仓；超出上限则列表1不开仓，交给列表2观察 (上限填0代表不封顶)">
                                    <input 
                                        type="checkbox"
                                        checked={!!pushConfig?.enableBounce24h}
                                        onChange={(e) => {
                                            const val = e.target.checked;
                                            setScanConfig(prev => ({
                                                ...prev,
                                                list2PushConfig: {
                                                    ...(prev.list2PushConfig || {
                                                        enabled: true, mode: 'OR', enableChg24h: false, minChg24h: 5.0, enableChg8am: true, minChg8am: 3.0, enableVol24h: false, minVol24h: 30.0, enableVol8am: false, minVol8am: 15.0, enableBounce8am: false, minBounce8am: 10.0, maxBounce8am: 0, enableBounce24h: false, minBounce24h: 10.0, maxBounce24h: 0, enableTopN: true, topNCount: 10, topNSortKey: 'CHG_8AM_ABS'
                                                    }),
                                                    enabled: val ? true : (prev.list2PushConfig?.enabled ?? true),
                                                    enableBounce24h: val
                                                }
                                            }));
                                        }}
                                        className="w-3 h-3 rounded accent-indigo-500 cursor-pointer"
                                    />
                                    <span className={`text-[8.5px] font-bold ${scanConfig.instantOpenDirection === 'SHORT' ? 'text-rose-300' : 'text-teal-300'}`}>
                                        {scanConfig.instantOpenDirection === 'SHORT' ? '24H高点跌:' : '24H低点涨:'}
                                    </span>
                                </label>
                                <div className="flex items-center gap-0.5 shrink-0">
                                    <input 
                                        type="number"
                                        step="1"
                                        title="触发下限 (%)"
                                        value={pushConfig?.minBounce24h ?? 10.0}
                                        onChange={(e) => {
                                            const v = parseFloat(e.target.value) || 0;
                                            setScanConfig(prev => ({
                                                ...prev,
                                                list2PushConfig: {
                                                    ...(prev.list2PushConfig || {
                                                        enabled: true, mode: 'OR', enableChg24h: false, minChg24h: 5.0, enableChg8am: true, minChg8am: 3.0, enableVol24h: false, minVol24h: 30.0, enableVol8am: false, minVol8am: 15.0, enableBounce8am: false, minBounce8am: 10.0, enableBounce24h: true, minBounce24h: 10.0, enableTopN: true, topNCount: 10, topNSortKey: 'CHG_8AM_ABS'
                                                    }),
                                                    enabled: true,
                                                    minBounce24h: v
                                                }
                                            }));
                                        }}
                                        className="w-8 bg-slate-950 border border-slate-700 text-teal-300 font-mono font-bold tabular-nums text-[11px] leading-tight text-center px-[1px] py-[1px] rounded [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                                    />
                                    <span className="text-[9px] text-slate-500 font-bold">~</span>
                                    <input 
                                        type="number"
                                        step="1"
                                        placeholder="上限"
                                        title="列表1直开上限 (%)：超出此上限则列表1不直开，直接交给列表2观察 (填0或不填代表不设上限)"
                                        value={pushConfig?.maxBounce24h || ''}
                                        onChange={(e) => {
                                            const v = parseFloat(e.target.value) || 0;
                                            setScanConfig(prev => ({
                                                ...prev,
                                                list2PushConfig: {
                                                    ...(prev.list2PushConfig || {
                                                        enabled: true, mode: 'OR', enableChg24h: false, minChg24h: 5.0, enableChg8am: true, minChg8am: 3.0, enableVol24h: false, minVol24h: 30.0, enableVol8am: false, minVol8am: 15.0, enableBounce8am: false, minBounce8am: 10.0, enableBounce24h: true, minBounce24h: 10.0, enableTopN: true, topNCount: 10, topNSortKey: 'CHG_8AM_ABS'
                                                    }),
                                                    enabled: true,
                                                    maxBounce24h: v
                                                }
                                            }));
                                        }}
                                        className="w-8 bg-slate-950 border border-slate-700 text-amber-300 placeholder-slate-600 placeholder:text-[8.5px] placeholder:font-normal font-mono font-bold tabular-nums text-[11px] leading-tight text-center px-[1px] py-[1px] rounded [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                                    />
                                    <span className="text-[9px] text-slate-400 font-bold">%</span>
                                </div>
                            </div>

                            {/* 条件 6: 8AM 最低点涨幅 (多) / 8AM 最高点跌幅 (空) [下限 ~ 上限] */}
                            <div className={`p-1.5 rounded border transition-all flex items-center justify-between gap-1 ${pushConfig?.enableBounce8am ? 'bg-indigo-950/20 border-indigo-500/40' : 'bg-slate-900/50 border-slate-800/80'}`}>
                                <label className="flex items-center gap-1 cursor-pointer select-none shrink-0" title="落在 [下限~上限] 范围内时列表1立即开仓；超出上限则列表1不开仓，交给列表2观察 (上限填0代表不封顶)">
                                    <input 
                                        type="checkbox"
                                        checked={!!pushConfig?.enableBounce8am}
                                        onChange={(e) => {
                                            const val = e.target.checked;
                                            setScanConfig(prev => ({
                                                ...prev,
                                                list2PushConfig: {
                                                    ...(prev.list2PushConfig || {
                                                        enabled: true, mode: 'OR', enableChg24h: false, minChg24h: 5.0, enableChg8am: true, minChg8am: 3.0, enableVol24h: false, minVol24h: 30.0, enableVol8am: false, minVol8am: 15.0, enableBounce8am: false, minBounce8am: 10.0, maxBounce8am: 0, enableBounce24h: false, minBounce24h: 10.0, maxBounce24h: 0, enableTopN: true, topNCount: 10, topNSortKey: 'CHG_8AM_ABS'
                                                    }),
                                                    enabled: val ? true : (prev.list2PushConfig?.enabled ?? true),
                                                    enableBounce8am: val
                                                }
                                            }));
                                        }}
                                        className="w-3 h-3 rounded accent-indigo-500 cursor-pointer"
                                    />
                                    <span className={`text-[8.5px] font-bold ${scanConfig.instantOpenDirection === 'SHORT' ? 'text-rose-300' : 'text-emerald-300'}`}>
                                        {scanConfig.instantOpenDirection === 'SHORT' ? '8AM高点跌:' : '8AM低点涨:'}
                                    </span>
                                </label>
                                <div className="flex items-center gap-0.5 shrink-0">
                                    <input 
                                        type="number"
                                        step="1"
                                        title="触发下限 (%)"
                                        value={pushConfig?.minBounce8am ?? 10.0}
                                        onChange={(e) => {
                                            const v = parseFloat(e.target.value) || 0;
                                            setScanConfig(prev => ({
                                                ...prev,
                                                list2PushConfig: {
                                                    ...(prev.list2PushConfig || {
                                                        enabled: true, mode: 'OR', enableChg24h: false, minChg24h: 5.0, enableChg8am: true, minChg8am: 3.0, enableVol24h: false, minVol24h: 30.0, enableVol8am: false, minVol8am: 15.0, enableBounce8am: true, minBounce8am: 10.0, enableBounce24h: false, minBounce24h: 10.0, enableTopN: true, topNCount: 10, topNSortKey: 'CHG_8AM_ABS'
                                                    }),
                                                    enabled: true,
                                                    minBounce8am: v
                                                }
                                            }));
                                        }}
                                        className="w-8 bg-slate-950 border border-slate-700 text-emerald-300 font-mono font-bold tabular-nums text-[11px] leading-tight text-center px-[1px] py-[1px] rounded [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                                    />
                                    <span className="text-[9px] text-slate-500 font-bold">~</span>
                                    <input 
                                        type="number"
                                        step="1"
                                        placeholder="上限"
                                        title="列表1直开上限 (%)：超出此上限则列表1不直开，直接交给列表2观察 (填0或不填代表不设上限)"
                                        value={pushConfig?.maxBounce8am || ''}
                                        onChange={(e) => {
                                            const v = parseFloat(e.target.value) || 0;
                                            setScanConfig(prev => ({
                                                ...prev,
                                                list2PushConfig: {
                                                    ...(prev.list2PushConfig || {
                                                        enabled: true, mode: 'OR', enableChg24h: false, minChg24h: 5.0, enableChg8am: true, minChg8am: 3.0, enableVol24h: false, minVol24h: 30.0, enableVol8am: false, minVol8am: 15.0, enableBounce8am: true, minBounce8am: 10.0, enableBounce24h: false, minBounce24h: 10.0, enableTopN: true, topNCount: 10, topNSortKey: 'CHG_8AM_ABS'
                                                    }),
                                                    enabled: true,
                                                    maxBounce8am: v
                                                }
                                            }));
                                        }}
                                        className="w-8 bg-slate-950 border border-slate-700 text-amber-300 placeholder-slate-600 placeholder:text-[8.5px] placeholder:font-normal font-mono font-bold tabular-nums text-[11px] leading-tight text-center px-[1px] py-[1px] rounded [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                                    />
                                    <span className="text-[9px] text-slate-400 font-bold">%</span>
                                </div>
                            </div>
                        </div>

                        {/* 2. Top N 头部排名截取 */}
                        <div className={`p-1.5 rounded border transition-all flex flex-col sm:flex-row sm:items-center justify-between gap-1.5 ${pushConfig?.enableTopN ? 'bg-indigo-950/30 border-indigo-500/50' : 'bg-slate-900/50 border-slate-800/80'}`}>
                            <label className="flex items-center gap-1.5 cursor-pointer select-none">
                                <input 
                                    type="checkbox"
                                    checked={!!pushConfig?.enableTopN}
                                    onChange={(e) => {
                                        const val = e.target.checked;
                                        setScanConfig(prev => ({
                                            ...prev,
                                            list2PushConfig: {
                                                ...(prev.list2PushConfig || {
                                                    enabled: true, mode: 'OR', enableChg24h: false, minChg24h: 5.0, enableChg8am: true, minChg8am: 3.0, enableVol24h: false, minVol24h: 30.0, enableVol8am: false, minVol8am: 15.0, topNCount: 10, topNSortKey: 'CHG_8AM_ABS'
                                                }),
                                                enabled: val ? true : (prev.list2PushConfig?.enabled ?? true),
                                                enableTopN: val
                                            }
                                        }));
                                    }}
                                    className="w-3.5 h-3.5 rounded accent-indigo-500 cursor-pointer"
                                />
                                <span className="text-[9.5px] font-extrabold text-amber-300">② 排列前几位截取 (Top N):</span>
                            </label>

                            <div className="flex items-center gap-1.5">
                                <select
                                    value={pushConfig?.topNSortKey || 'CHG_8AM_ABS'}
                                    onChange={(e) => {
                                        const key = e.target.value as any;
                                        setScanConfig(prev => ({
                                            ...prev,
                                            list2PushConfig: {
                                                ...(prev.list2PushConfig || {
                                                    enabled: true, mode: 'OR', enableChg24h: false, minChg24h: 5.0, enableChg8am: true, minChg8am: 3.0, enableVol24h: false, minVol24h: 30.0, enableVol8am: false, minVol8am: 15.0, enableTopN: true, topNCount: 10
                                                }),
                                                topNSortKey: key
                                            }
                                        }));
                                    }}
                                    className="bg-slate-950 border border-slate-700 text-slate-200 text-[9px] font-bold rounded px-1.5 py-0.5 outline-none"
                                >
                                    <option value="CHG_8AM_ABS">8AM 涨跌幅绝对值 (动能)</option>
                                    <option value="BOUNCE_8AM">{scanConfig.instantOpenDirection === 'SHORT' ? '8AM 最高点跌幅 (自日内高点回落)' : '8AM 最低点涨幅 (自日内底上涨)'}</option>
                                    <option value="BOUNCE_24H">{scanConfig.instantOpenDirection === 'SHORT' ? '24H 最高点跌幅 (自24H高点回落)' : '24H 最低点涨幅 (自24H底上涨)'}</option>
                                    <option value="CHG_24H_ABS">24H 涨跌幅绝对值 (全天)</option>
                                    <option value="VOL_8AM">8AM 成交额 (今日热钱)</option>
                                    <option value="VOL_24H">24H 成交额 (全天流动性)</option>
                                    <option value="CHG_8AM_DESC">8AM 纯涨幅 (多头最强)</option>
                                    <option value="CHG_8AM_ASC">8AM 纯跌幅 (空头最强)</option>
                                    <option value="CHG_24H_DESC">24H 纯涨幅 (涨幅榜)</option>
                                    <option value="CHG_24H_ASC">24H 纯跌幅 (跌幅榜)</option>
                                </select>

                                <div className="flex items-center gap-1">
                                    <span className="text-[9px] text-slate-400 font-bold">前</span>
                                    <input 
                                        type="number"
                                        min="1"
                                        max="100"
                                        value={pushConfig?.topNCount ?? 10}
                                        onChange={(e) => {
                                            const v = Math.max(1, parseInt(e.target.value) || 1);
                                            setScanConfig(prev => ({
                                                ...prev,
                                                list2PushConfig: {
                                                    ...(prev.list2PushConfig || {
                                                        enabled: true, mode: 'OR', enableChg24h: false, minChg24h: 5.0, enableChg8am: true, minChg8am: 3.0, enableVol24h: false, minVol24h: 30.0, enableVol8am: false, minVol8am: 15.0, enableTopN: true, topNSortKey: 'CHG_8AM_ABS'
                                                    }),
                                                    topNCount: v
                                                }
                                            }));
                                        }}
                                        className="w-10 bg-slate-950 border border-slate-700 text-amber-300 font-mono text-[11.5px] leading-tight text-center px-0.5 py-[1px] rounded font-bold tabular-nums [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                                    />
                                    <span className="text-[9px] text-slate-400 font-bold">名</span>
                                </div>
                            </div>
                        </div>
                    </div>
                )}
            </div>
            </>
            )}

            {/* 📊 智能多重排序控制面板 */}
            {list1.length > 0 && (
                <div className="px-3 py-1.5 bg-slate-950/70 border-b border-slate-800/60 flex flex-col gap-1 animate-in fade-in">
                    <div className="flex items-center justify-between text-[8px] font-bold text-slate-400 uppercase tracking-wider">
                        <span>智能排序 (可多选排序优先级)</span>
                        {activeSorts.length > 0 && (
                            <button 
                                onClick={() => setActiveSorts([])}
                                className="text-indigo-400 hover:text-indigo-300 font-bold transition-all"
                            >
                                重置排序
                            </button>
                        )}
                    </div>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-1">
                        {[
                            { id: 1, label: '24H涨跌幅', fullLabel: '24小时涨跌幅 (支持 ↑ 从小到大 / ↓ 从大到小)' },
                            { id: 2, label: '8H涨跌幅', fullLabel: '北京时间今早8点起涨跌幅 (支持 ↑ 从小到大 / ↓ 从大到小)' },
                            { id: 3, label: '24H交易额', fullLabel: '过去24小时全量交易额 (支持 ↑ 从小到大 / ↓ 从大到小)' },
                            { id: 4, label: '8H交易额', fullLabel: '北京时间今早8点起交易额 (支持 ↑ 从小到大 / ↓ 从大到小)' }
                        ].map((btn) => {
                            const activeIdx = activeSorts.indexOf(btn.id);
                            const isActive = activeIdx !== -1;
                            const order = sortOrders[btn.id] || 'desc';

                            return (
                                <div 
                                    key={btn.id}
                                    className={`flex items-center justify-between p-1 rounded text-[8px] font-bold transition-all border ${
                                        isActive 
                                            ? 'bg-indigo-650/10 border-indigo-500 text-indigo-300' 
                                            : 'bg-slate-900 border-slate-800 text-slate-500 hover:bg-slate-800 hover:text-slate-300'
                                    }`}
                                >
                                    <button
                                        onClick={() => {
                                            setActiveSorts(prev => {
                                                if (prev.includes(btn.id)) {
                                                    return prev.filter(id => id !== btn.id);
                                                } else {
                                                    return [...prev, btn.id];
                                                }
                                            });
                                        }}
                                        className="flex-1 text-left whitespace-nowrap overflow-hidden text-ellipsis mr-0.5"
                                        title={btn.fullLabel}
                                    >
                                        <span className="flex items-center gap-0.5">
                                            {isActive && (
                                                <span className="bg-indigo-500 text-slate-950 rounded-full w-3.5 h-3.5 flex items-center justify-center font-black text-[7px] shrink-0">
                                                    {activeIdx + 1}
                                                </span>
                                            )}
                                            {btn.label}
                                        </span>
                                    </button>
                                    <button
                                        onClick={(e) => {
                                            e.stopPropagation();
                                            setSortOrders(prev => ({
                                                ...prev,
                                                [btn.id]: prev[btn.id] === 'asc' ? 'desc' : 'asc'
                                            }));
                                            if (!isActive) {
                                                setActiveSorts(prev => [...prev, btn.id]);
                                            }
                                        }}
                                        className={`p-0.5 rounded transition-all hover:bg-slate-800 ${isActive ? 'text-indigo-400' : 'text-slate-600 hover:text-slate-300'}`}
                                        title={order === 'asc' ? '从小到大 (↑)' : '从大到小 (↓)'}
                                    >
                                        {order === 'asc' ? '↑' : '↓'}
                                    </button>
                                </div>
                            );
                        })}
                    </div>
                </div>
            )}

            {/* 定向推送与趋势门槛生效提示条 */}
            {selectionMode !== 'FOLDED' && (pushConfig?.enableTopN || isPushEffectivelyEnabled) && (
                <div className="flex items-center justify-between px-3 py-1 bg-indigo-950/40 border-b border-indigo-500/30 text-[9px] gap-2">
                    <div className="flex items-center gap-1 text-slate-300 font-mono flex-wrap">
                        <span className="text-amber-300 font-bold">
                            🎯 {pushConfig?.enableTopN ? `Top ${pushConfig?.topNCount || 10} 截取生效:` : '定向推送规则生效:'}
                        </span>
                        <span className="text-indigo-200 font-bold">
                            {(() => {
                                const isShort = scanConfig.instantOpenDirection === 'SHORT';
                                const dirTag = isShort ? '[空·跌幅]' : '[多·涨幅]';
                                const activeRules: string[] = [];
                                if (pushConfig?.enableChg24h && Number(pushConfig?.minChg24h) > 0) {
                                    const maxV = Number(pushConfig?.maxChg24h) || 0;
                                    activeRules.push(maxV >= Number(pushConfig.minChg24h)
                                        ? `${isShort ? '24H跌幅' : '24H涨幅'}:${pushConfig.minChg24h}~${maxV}%(${isShort ? '仅下破直开/超限或反弹转L2' : '仅上穿直开/超限或回落转L2'})`
                                        : `${isShort ? '24H跌幅' : '24H涨幅'}≥${pushConfig.minChg24h}%`);
                                }
                                if (pushConfig?.enableChg8am && Number(pushConfig?.minChg8am) > 0) {
                                    const maxV = Number(pushConfig?.maxChg8am) || 0;
                                    activeRules.push(maxV >= Number(pushConfig.minChg8am)
                                        ? `${isShort ? '8AM跌幅' : '8AM涨幅'}:${pushConfig.minChg8am}~${maxV}%(${isShort ? '仅下破直开/超限或反弹转L2' : '仅上穿直开/超限或回落转L2'})`
                                        : `${isShort ? '8AM跌幅' : '8AM涨幅'}≥${pushConfig.minChg8am}%`);
                                }
                                if (pushConfig?.enableBounce24h && Number(pushConfig?.minBounce24h) > 0) {
                                    const maxV = Number(pushConfig?.maxBounce24h) || 0;
                                    activeRules.push(maxV >= Number(pushConfig.minBounce24h)
                                        ? `${isShort ? '24H高点跌幅' : '24H低点涨幅'}:${pushConfig.minBounce24h}~${maxV}%(${isShort ? '仅下破直开/超限或反弹转L2' : '仅上穿直开/超限或回落转L2'})`
                                        : `${isShort ? '24H高点跌幅' : '24H低点涨幅'}≥${pushConfig.minBounce24h}%`);
                                }
                                if (pushConfig?.enableBounce8am && Number(pushConfig?.minBounce8am) > 0) {
                                    const maxV = Number(pushConfig?.maxBounce8am) || 0;
                                    activeRules.push(maxV >= Number(pushConfig.minBounce8am)
                                        ? `${isShort ? '8AM高点跌幅' : '8AM低点涨幅'}:${pushConfig.minBounce8am}~${maxV}%(${isShort ? '仅下破直开/超限或反弹转L2' : '仅上穿直开/超限或回落转L2'})`
                                        : `${isShort ? '8AM高点跌幅' : '8AM低点涨幅'}≥${pushConfig.minBounce8am}%`);
                                }
                                if (pushConfig?.enableVol24h && Number(pushConfig?.minVol24h) > 0) {
                                    activeRules.push(`24H额≥${pushConfig.minVol24h}M`);
                                }
                                if (pushConfig?.enableVol8am && Number(pushConfig?.minVol8am) > 0) {
                                    activeRules.push(`8AM额≥${pushConfig.minVol8am}M`);
                                }

                                const hasTrendRule = Boolean(
                                    (pushConfig?.enableChg24h && Number(pushConfig?.minChg24h) > 0) ||
                                    (pushConfig?.enableChg8am && Number(pushConfig?.minChg8am) > 0) ||
                                    (pushConfig?.enableBounce24h && Number(pushConfig?.minBounce24h) > 0) ||
                                    (pushConfig?.enableBounce8am && Number(pushConfig?.minBounce8am) > 0)
                                );

                                if (requireTrendThreshold && !hasTrendRule) {
                                    return '⚠️ 立即开已开启：请至少勾选一项涨跌幅/极值涨跌幅门槛(>0%)，当前已硬性拦截自动开仓';
                                }

                                const joiner = pushConfig?.mode === 'AND' ? ' AND ' : ' OR ';
                                const ruleText = activeRules.length > 0 ? `${dirTag} ${activeRules.join(joiner)}` : '';

                                let sortLabel = '';
                                if (pushConfig?.enableTopN) {
                                    switch (pushConfig?.topNSortKey) {
                                        case 'CHG_8AM_ABS': sortLabel = '8AM涨跌幅绝对值'; break;
                                        case 'BOUNCE_8AM': sortLabel = isShort ? '8AM最高点跌幅' : '8AM最低点涨幅'; break;
                                        case 'BOUNCE_24H': sortLabel = isShort ? '24H最高点跌幅' : '24H最低点涨幅'; break;
                                        case 'CHG_24H_ABS': sortLabel = '24H涨跌幅绝对值'; break;
                                        case 'VOL_8AM': sortLabel = '8AM成交额'; break;
                                        case 'VOL_24H': sortLabel = '24H成交额'; break;
                                        case 'CHG_8AM_DESC': sortLabel = '8AM纯涨幅'; break;
                                        case 'CHG_8AM_ASC': sortLabel = '8AM纯跌幅'; break;
                                        case 'CHG_24H_DESC': sortLabel = '24H纯涨幅'; break;
                                        case 'CHG_24H_ASC': sortLabel = '24H纯跌幅'; break;
                                        default: sortLabel = '8AM涨跌幅绝对值'; break;
                                    }
                                }

                                if (ruleText && sortLabel) return `${ruleText} | 排序:${sortLabel}`;
                                if (ruleText) return ruleText;
                                if (sortLabel) return `按 ${sortLabel} 截取`;
                                return '⚠️ 未勾选任何门槛或TopN条件 (0 币推送)';
                            })()}
                        </span>
                        <span className="text-slate-400 font-normal">({list2PushCandidates.length} 币命中推向列表2)</span>
                    </div>
                    <button
                        type="button"
                        onClick={() => setViewOnlyPushed(p => !p)}
                        className={`text-[8.5px] font-bold px-1.5 py-0.5 rounded border transition-colors cursor-pointer shrink-0 ${
                            viewOnlyPushed 
                                ? 'bg-amber-600 text-white border-amber-400 shadow-sm' 
                                : 'bg-slate-800 text-slate-300 border-slate-700 hover:text-white'
                        }`}
                        title={viewOnlyPushed ? "点击查看全量初筛列表" : "点击仅查看被截取推入列表2的币种"}
                    >
                        {viewOnlyPushed ? '切回全量初筛' : '仅看推送截取'}
                    </button>
                </div>
            )}

            {filteredList.length > 0 && (
                <div className="px-[8px] py-1 bg-slate-900/60 border-b border-slate-800/80 flex items-center flex-nowrap whitespace-nowrap gap-0.5 text-[8.5px] font-bold text-slate-400 font-mono overflow-hidden">
                    <div className="w-[26px] shrink-0 text-left text-slate-500">#</div>
                    <div className="w-[42px] shrink-0 text-left text-slate-300">币种</div>
                    <div className="w-[74px] shrink-0 text-center text-slate-300">24H(涨跌/额)</div>
                    <span className="w-[10px] text-center text-slate-700 font-normal shrink-0">|</span>
                    <div className="w-[74px] shrink-0 text-center text-blue-300/90">8AM(涨跌/额)</div>
                    <span className="w-[10px] text-center text-slate-700 font-normal shrink-0">|</span>
                    <div className="flex-1 min-w-[84px] text-center text-teal-300/90 tracking-tighter text-[8px] truncate" title="24H8AM最低/高到当前的涨跌幅">
                        24H8AM最低/高到当前的涨跌幅
                    </div>
                </div>
            )}

            <div className="p-1.5 space-y-1 bg-slate-950/20">
                {filteredList.length === 0 ? (
                    <div className="flex flex-col items-center justify-center h-full min-h-[200px] text-slate-500 gap-3 animate-in fade-in">
                        {selectionMode === 'FOLDED' ? (
                            <div className="text-center p-4 space-y-1.5">
                                <span className="text-xs font-bold block text-emerald-300">
                                    {screenerMatchedList.length > 0 && foldedState.hideFedInScreener
                                        ? '当前规则命中的币种均已投喂入区（已被「隐藏已投喂」过滤）'
                                        : '当前暂无符合上方个性化规则的初筛币种'}
                                </span>
                                <span className="text-[10.5px] text-slate-400 block max-w-xs mx-auto leading-relaxed">
                                    {screenerMatchedList.length > 0 && foldedState.hideFedInScreener
                                        ? '可取消勾选上方「隐藏已投喂」查看全部命中币种，或调整区间/特征阈值继续发现新币。'
                                        : '请调整上方交易额、涨跌幅或大行情规则条件，满足条件的币种将在此展示，并可自动或手动指定喂入抄底/抄顶/横盘三区。'}
                                </span>
                            </div>
                        ) : isScanning ? (
                            <>
                                <Loader2 size={32} className="animate-spin text-indigo-500 opacity-80" />
                                <span className="text-xs font-bold animate-pulse">正在获取数据...</span>
                            </>
                        ) : list1.length > 0 ? (
                            <div className="text-center p-4">
                                <span className="text-xs font-bold block text-slate-400">
                                    {!scanConfig.majorTrend?.enabled ? '行情启动底池：暂无匹配币种' : '大行情筛选：无匹配项'}
                                </span>
                                <span className="text-[10px] opacity-60 block mt-1">
                                    {!scanConfig.majorTrend?.enabled ? '请在左侧“行情启动底池”中点击启动扫描或开启大行情发现' : '当前没有满足大行情发现条件的币'}
                                </span>
                            </div>
                        ) : (
                            <>
                                <div className="p-3 bg-slate-900 rounded-full border border-slate-800">
                                    <AlertTriangle size={24} className="opacity-50 text-amber-500" />
                                </div>
                                <div className="text-center">
                                    <span className="text-xs font-bold block text-slate-400">暂无数据 / 获取失败</span>
                                    <span className="text-[10px] opacity-60 block mt-1">请检查网络或点击重试</span>
                                </div>
                                <button 
                                    onClick={onScan}
                                    className="px-4 py-1.5 bg-slate-800 hover:bg-indigo-600 hover:text-white text-slate-400 rounded text-xs font-bold transition-all border border-slate-700 flex items-center gap-1.5 shadow-lg mt-2"
                                >
                                    <RotateCw size={12} /> 点击重试
                                </button>
                            </>
                        )}
                    </div>
                ) : (
                    (() => {
                        const currentItems = (selectionMode !== 'FOLDED' && viewOnlyPushed) ? list2PushCandidates : filteredList;
                        const currentSymbols = currentItems.map(x => x.symbol);
                        const displayedItems = currentItems.slice(0, visibleCardLimit);
                        return (
                            <>
                                <div id="submodule-list1-items" className="contents">
                                    {displayedItems.map((item, idx) => {
                                        const norm = normalizeSym(item.symbol);
                                        const livePrice = currentPrices?.[item.symbol] || currentPrices?.[`${norm}USDT`] || currentPrices?.[norm] || item.price;
                                        const foldedNorm = normalizeFoldedSymbol(item.symbol);
                                        const currentFoldedZone =
                                            selectionMode === 'FOLDED' ? symbolZoneMap.get(foldedNorm) ?? null : null;
                                        return (
                                            <List1Item 
                                                key={`${item.symbol || 'item'}-${idx}`}
                                                item={livePrice && livePrice > 0 ? { ...item, price: livePrice } : item}
                                                idx={idx}
                                                symbolList={currentSymbols}
                                                scanConfig={scanConfig}
                                                fixedModeView={fixedModeView}
                                                customSymbolSet={customSymbolSet}
                                                onToggleSymbol={onToggleSymbol}
                                                onDeleteSymbol={
                                                    selectionMode === 'FOLDED'
                                                        ? (sym) => {
                                                              const prevZone = foldedStore.getSymbolZone(sym);
                                                              if (prevZone) {
                                                                  foldedStore.removeSymbolFromAllZones(sym);
                                                                  showFoldedFeedback(
                                                                      `${stripUsdt(sym)} 已移出${FOLDED_ZONE_META[prevZone].label}（进入防刷冷却）`
                                                                  );
                                                              } else {
                                                                  onDeleteSymbol(sym);
                                                              }
                                                          }
                                                        : onDeleteSymbol
                                                }
                                                setChartData={setChartData}
                                                mode={scannerMode || mode}
                                                extremeMetrics={metricsCache[item.symbol]}
                                                downloadProgress={downloadProgressMap[item.symbol]}
                                                onDownload={onDownload}
                                                pushRank={pushRankMap.get(item.symbol)}
                                                isFoldedMode={selectionMode === 'FOLDED'}
                                                currentFoldedZone={currentFoldedZone}
                                                onFeedToZone={(sym, zone, marketInfo) => {
                                                    const prevZone = foldedStore.getSymbolZone(sym);
                                                    foldedStore.addManualSymbol(sym, zone, marketInfo);
                                                    const coin = stripUsdt(sym);
                                                    const targetLabel = FOLDED_ZONE_META[zone].label;
                                                    if (prevZone && prevZone !== zone) {
                                                        showFoldedFeedback(
                                                            `${coin} 已从${FOLDED_ZONE_META[prevZone].label}迁移至${targetLabel}`
                                                        );
                                                    } else {
                                                        showFoldedFeedback(`${coin} 已手动喂入${targetLabel}`);
                                                    }
                                                }}
                                            />
                                        );
                                    })}
                                </div>

                                {currentItems.length > visibleCardLimit && (
                                    <div className="py-2.5 px-3 bg-slate-900/90 border border-slate-800 rounded-lg flex flex-col sm:flex-row items-center justify-between gap-2 text-xs text-slate-400 mt-2 shadow-inner">
                                        <div className="flex items-center gap-2">
                                            <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                                            <span>
                                                已物理渲染前 <b>{visibleCardLimit}</b> 项 / 底池全量共 <b>{currentItems.length}</b> 项 (后台全量并发计算中)
                                            </span>
                                        </div>
                                        <div className="flex items-center gap-1.5 shrink-0">
                                            <button
                                                type="button"
                                                onClick={() => setVisibleCardLimit(prev => Math.min(prev + 40, currentItems.length))}
                                                className="px-2 py-1 bg-slate-800 hover:bg-slate-700 text-indigo-300 rounded border border-slate-700 hover:border-indigo-500 text-[11px] font-bold transition-all cursor-pointer"
                                            >
                                                加载更多 (+40)
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => setVisibleCardLimit(currentItems.length)}
                                                className="px-2 py-1 bg-indigo-600/30 hover:bg-indigo-600 text-indigo-200 hover:text-white rounded border border-indigo-500/40 text-[11px] font-bold transition-all cursor-pointer"
                                            >
                                                展开全部 ({currentItems.length})
                                            </button>
                                        </div>
                                    </div>
                                )}

                                {visibleCardLimit > 40 && currentItems.length > 40 && (
                                    <div className="py-1.5 px-3 bg-slate-900/60 border border-slate-800/80 rounded-lg flex items-center justify-between text-xs text-slate-400 mt-2">
                                        <span className="text-[11px]">当前已展开显示全部 {displayedItems.length} 项</span>
                                        <button
                                            type="button"
                                            onClick={() => setVisibleCardLimit(40)}
                                            className="px-2.5 py-0.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-[11px] font-medium transition-all border border-slate-700 cursor-pointer"
                                        >
                                            收起至前 40 项 (防爆优化)
                                        </button>
                                    </div>
                                )}
                            </>
                        );
                    })()
                )}
            </div>

            {/* 🎯 策略导出自定义全名弹窗 (Strategy Export Custom Name Modal) */}
            {showExportModal && (
                <div 
                    className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/75 backdrop-blur-sm p-4 animate-fadeIn"
                    onClick={() => setShowExportModal(false)}
                >
                    <div 
                        className="bg-slate-900 border border-indigo-500/40 rounded-xl shadow-2xl max-w-sm w-full p-4 space-y-3.5 text-slate-200"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                            <div className="flex items-center gap-2">
                                <span className="p-1 rounded bg-indigo-500/20 text-indigo-400">
                                    <Download size={14} />
                                </span>
                                <h3 className="text-xs font-bold text-white tracking-wide">导出策略配置 (自定义全名)</h3>
                            </div>
                            <button
                                onClick={() => setShowExportModal(false)}
                                className="text-slate-400 hover:text-white transition-colors p-1 rounded hover:bg-slate-800"
                            >
                                <XIcon size={14} />
                            </button>
                        </div>

                        <div className="space-y-1.5">
                            <label className="text-[10px] text-slate-400 font-medium block">
                                自定义文件名 (包含 Lists 1-6 全套流水线规则)：
                            </label>
                            <div className="relative">
                                <input
                                    type="text"
                                    autoFocus
                                    value={exportCustomName}
                                    onChange={(e) => setExportCustomName(e.target.value)}
                                    onKeyDown={(e) => {
                                        if (e.key === 'Enter') handleConfirmExport();
                                        if (e.key === 'Escape') setShowExportModal(false);
                                    }}
                                    placeholder="输入自定义名称，如：300天深跌抄底启动模型_v1"
                                    className="w-full bg-slate-950 border border-slate-700 focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 rounded px-2.5 py-1.5 text-xs text-white placeholder-slate-600 outline-none font-mono"
                                />
                                <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[10px] text-slate-500 font-mono select-none pointer-events-none">
                                    .json
                                </span>
                            </div>
                            <p className="text-[9px] text-slate-500 leading-relaxed">
                                💡 提示：按回车键或点击下方按钮即可立即导出，导出的 JSON 文件可在任何环境下通过【导入】按钮一键还原。
                            </p>
                        </div>

                        <div className="flex items-center justify-end gap-2 pt-1 border-t border-slate-800">
                            <button
                                type="button"
                                onClick={() => setShowExportModal(false)}
                                className="px-3 py-1.5 rounded text-[10px] font-bold text-slate-400 hover:text-slate-200 hover:bg-slate-800 transition-colors"
                            >
                                取消
                            </button>
                            <button
                                type="button"
                                onClick={handleConfirmExport}
                                className="px-3.5 py-1.5 rounded text-[10px] font-bold bg-indigo-600 hover:bg-indigo-500 text-white transition-colors flex items-center gap-1.5 shadow-lg shadow-indigo-900/30"
                            >
                                <Download size={11} /> 确认导出
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};

export default List1_Selection;
