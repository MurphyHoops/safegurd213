import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
    Layers,
    RefreshCw,
    Sliders,
    Trash2,
    PlusCircle,
    X,
    RotateCcw,
    ChevronDown,
    ChevronRight,
    CheckSquare,
    Square,
    ArrowUpRight,
    ArrowDownRight,
    Activity,
    EyeOff,
    Clock,
    Maximize2,
    Send,
    Check,
    Filter,
} from 'lucide-react';
import { klineDailyStore } from '../../../services/klineDailyStore';
import {
    DEFAULT_FOLDED_ZONE_FILTERS,
    FOLDED_ZONE_META,
    FoldedAutoFeedTargetZone,
    FoldedLookbackWindow,
    FoldedZoneEntry,
    FoldedZoneFilterConfig,
    FoldedZoneRulesConfig,
    FoldedZoneType,
} from './foldedZoneTypes';
import { useFoldedZones } from './foldedZoneStore';
import {
    computeFoldedEntryWindowMetrics,
    FoldedEntryWindowMetrics,
    formatFoldedExtremeBadge,
    matchesFoldedZoneFilter,
    normalizeFoldedSymbol,
    stripUsdt,
} from './foldedZoneEvaluator';
import { ScannerVisualizerModal, VisualizerItem } from '../../../components/ScannerVisualizerModal';

interface FoldedZonePanelProps {
    currentPrices?: Record<string, number>;
    onOpenChart?: (symbol: string, timeframe?: string) => void;
    pushedSymbolSet?: Set<string>;
    onRunPatrolAndFeed?: () => void;
    screenerMatchCount?: number;
    actionFeedback?: string | null;
}

const ZONE_ORDER: FoldedZoneType[] = ['BOTTOM', 'TOP', 'SIDEWAYS'];
const WINDOW_OPTIONS: FoldedLookbackWindow[] = ['24H', '7D', '30D'];

function formatAgeHours(enteredAt: number): string {
    const diffMs = Math.max(0, Date.now() - enteredAt);
    const hours = diffMs / 3600_000;
    if (hours < 1) {
        const mins = Math.max(1, Math.floor(diffMs / 60_000));
        return `${mins}m`;
    }
    return `${hours.toFixed(1)}h`;
}

export const FoldedZonePanel: React.FC<FoldedZonePanelProps> = ({
    currentPrices = {},
    onOpenChart,
    pushedSymbolSet,
    onRunPatrolAndFeed,
    screenerMatchCount,
    actionFeedback,
}) => {
    const { state, isPatrolling, totalCount, store } = useFoldedZones();

    // 次要/高级配置折叠开关（保持三层主视图清爽）
    const [showMoreConditions, setShowMoreConditions] = useState(false);
    const [showAdvancedFeedPanel, setShowAdvancedFeedPanel] = useState(false);
    const [showRules, setShowRules] = useState(false);
    const [manualInput, setManualInput] = useState('');
    const [manualTargetZone, setManualTargetZone] = useState<FoldedZoneType>('BOTTOM');

    // 当处于 'ALL' 页签时，指定第二层当前编辑哪一个区的独立筛选条件
    const [allTabEditZone, setAllTabEditZone] = useState<FoldedZoneType>('BOTTOM');

    // 7D/30D 日K线加载状态与刷新计数
    const [isQuerySyncing, setIsQuerySyncing] = useState(false);
    const [dailySyncTick, setDailySyncTick] = useState(0);

    // 放大查看 K 线图弹窗范围：某个区 / 全部 / 当前筛选命中（默认进入单图详看）
    const [batchModalScope, setBatchModalScope] = useState<
        null | { type: 'ZONE'; zone: FoldedZoneType } | { type: 'FILTERED' }
    >(null);
    const [emptyVisualizerNotice, setEmptyVisualizerNotice] = useState<string | null>(null);

    const {
        autoFeedFromCustomFilter,
        autoFeedTargetZone,
        hideFedInScreener,
        feedCooldowns,
        pushToList2Zones,
        activeZoneTab,
        pools,
        zoneRulesConfig,
        zoneFilterConfigs,
        lastFeedSummary,
    } = state;

    const editingZone: FoldedZoneType = activeZoneTab === 'ALL' ? allTabEditZone : activeZoneTab;
    const activeFilterConfig: FoldedZoneFilterConfig =
        zoneFilterConfigs?.[editingZone] || DEFAULT_FOLDED_ZONE_FILTERS[editingZone];

    // 数值筛选输入框本地草稿（支持清空、负号 '-' 与小数点平滑输入，失焦自动归一）
    const [filterDrafts, setFilterDrafts] = useState<Record<string, string>>(() => ({
        minVolume24hM: String(activeFilterConfig.minVolume24hM),
        bottomGainMinPct: String(activeFilterConfig.bottomGainMinPct),
        bottomGainMaxPct: String(activeFilterConfig.bottomGainMaxPct),
        topChangeMinPct: String(activeFilterConfig.topChangeMinPct),
        topChangeMaxPct: String(activeFilterConfig.topChangeMaxPct),
        sidewaysMaxRangePct: String(activeFilterConfig.sidewaysMaxRangePct),
        minVolumeChangePct:
            activeFilterConfig.minVolumeChangePct === null ? '' : String(activeFilterConfig.minVolumeChangePct),
    }));

    useEffect(() => {
        setFilterDrafts({
            minVolume24hM: String(activeFilterConfig.minVolume24hM),
            bottomGainMinPct: String(activeFilterConfig.bottomGainMinPct),
            bottomGainMaxPct: String(activeFilterConfig.bottomGainMaxPct),
            topChangeMinPct: String(activeFilterConfig.topChangeMinPct),
            topChangeMaxPct: String(activeFilterConfig.topChangeMaxPct),
            sidewaysMaxRangePct: String(activeFilterConfig.sidewaysMaxRangePct),
            minVolumeChangePct:
                activeFilterConfig.minVolumeChangePct === null ? '' : String(activeFilterConfig.minVolumeChangePct),
        });
    }, [
        editingZone,
        activeFilterConfig.minVolume24hM,
        activeFilterConfig.bottomGainMinPct,
        activeFilterConfig.bottomGainMaxPct,
        activeFilterConfig.topChangeMinPct,
        activeFilterConfig.topChangeMaxPct,
        activeFilterConfig.sidewaysMaxRangePct,
        activeFilterConfig.minVolumeChangePct,
    ]);

    const [nowMs, setNowMs] = useState<number>(() => Date.now());

    useEffect(() => {
        const timer = window.setInterval(() => {
            setNowMs(Date.now());
        }, 30_000);
        const onDailyUpdated = () => {
            setDailySyncTick((t) => t + 1);
            setNowMs(Date.now());
        };
        window.addEventListener('CENTRAL_DAILY_KLINES_UPDATED', onDailyUpdated);
        return () => {
            window.clearInterval(timer);
            window.removeEventListener('CENTRAL_DAILY_KLINES_UPDATED', onDailyUpdated);
        };
    }, []);

    const activeCooldownCount = Object.values(feedCooldowns || {}).filter((ts) => ts > nowMs).length;

    const handleManualAdd = () => {
        const parts = manualInput
            .toUpperCase()
            .split(/[,，\s]+/)
            .map((s) => s.trim())
            .filter(Boolean);
        if (parts.length === 0) return;
        parts.forEach((sym) => {
            store.addManualSymbol(sym, manualTargetZone);
        });
        setManualInput('');
    };

    const resolveLivePrice = useCallback(
        (sym: string): number | undefined => {
            const norm = normalizeFoldedSymbol(sym);
            const shortSym = stripUsdt(norm);
            const p =
                currentPrices[norm] ||
                currentPrices[sym] ||
                currentPrices[shortSym] ||
                currentPrices[`${shortSym}/USDT`];
            return p && Number.isFinite(Number(p)) && Number(p) > 0 ? Number(p) : undefined;
        },
        [currentPrices]
    );

    const isEntryPushedToList2 = useCallback(
        (entry: FoldedZoneEntry, volM: number): boolean => {
            if (entry.manualPushedToList2) return true;
            if (pushedSymbolSet) {
                return pushedSymbolSet.has(normalizeFoldedSymbol(entry.symbol));
            }
            const meetsLiquidity = volM >= (zoneRulesConfig.minPushLiquidityM || 0);
            return Boolean(entry.signalReady && pushToList2Zones[entry.zone] && meetsLiquidity);
        },
        [pushedSymbolSet, zoneRulesConfig.minPushLiquidityM, pushToList2Zones]
    );

    // 针对所有三区条目计算窗口指标与命中状态（依赖当前区独立持久化筛选参数）
    const evaluatedByZone = useMemo(() => {
        void dailySyncTick;
        const tickerMap = store.getCachedTickerMapPublic();
        const result: Record<
            FoldedZoneType,
            Array<{
                entry: FoldedZoneEntry;
                metrics: FoldedEntryWindowMetrics;
                matched: boolean;
                isPushedToList2: boolean;
            }>
        > = {
            BOTTOM: [],
            TOP: [],
            SIDEWAYS: [],
        };

        ZONE_ORDER.forEach((z) => {
            const cfg = zoneFilterConfigs?.[z] || DEFAULT_FOLDED_ZONE_FILTERS[z];
            const list = [...(pools[z] || [])].sort((a, b) => {
                if (a.signalReady !== b.signalReady) return a.signalReady ? -1 : 1;
                return b.updatedAt - a.updatedAt;
            });
            result[z] = list.map((entry) => {
                const norm = normalizeFoldedSymbol(entry.symbol);
                const ticker = tickerMap.get(norm);
                const dailyBars = klineDailyStore.getDailyKlinesSliceSync(norm, 35);
                const livePx = resolveLivePrice(norm);
                const metrics = computeFoldedEntryWindowMetrics(
                    entry,
                    ticker,
                    dailyBars,
                    cfg.lookbackWindow,
                    livePx
                );
                const matched = matchesFoldedZoneFilter(z, metrics, cfg);
                const isPushed = isEntryPushedToList2(entry, metrics.volume24hM);
                return {
                    entry,
                    metrics,
                    matched,
                    isPushedToList2: isPushed,
                };
            });
        });

        return result;
    }, [
        pools,
        zoneFilterConfigs,
        store,
        resolveLivePrice,
        isEntryPushedToList2,
        dailySyncTick,
    ]);

    // 当前视图总条目与筛选命中条目
    const activeAllEvaluated = useMemo(() => {
        if (activeZoneTab === 'ALL') {
            return [
                ...evaluatedByZone.BOTTOM,
                ...evaluatedByZone.TOP,
                ...evaluatedByZone.SIDEWAYS,
            ].sort((a, b) => {
                if (a.isPushedToList2 !== b.isPushedToList2) return a.isPushedToList2 ? -1 : 1;
                if (a.entry.signalReady !== b.entry.signalReady) return a.entry.signalReady ? -1 : 1;
                return b.entry.updatedAt - a.entry.updatedAt;
            });
        }
        return evaluatedByZone[activeZoneTab] || [];
    }, [activeZoneTab, evaluatedByZone]);

    const filteredEvaluated = useMemo(
        () => activeAllEvaluated.filter((item) => item.matched),
        [activeAllEvaluated]
    );

    const missingDailyCount = useMemo(
        () =>
            activeAllEvaluated.filter(
                (item) =>
                    (zoneFilterConfigs?.[item.entry.zone]?.lookbackWindow || '30D') !== '24H' &&
                    !item.metrics.hasWindowKlines
            ).length,
        [activeAllEvaluated, zoneFilterConfigs]
    );

    const signalReadyCount = useMemo(
        () => activeAllEvaluated.filter((e) => e.entry.signalReady).length,
        [activeAllEvaluated]
    );
    const pushedToList2Count = pushedSymbolSet
        ? pushedSymbolSet.size
        : [...evaluatedByZone.BOTTOM, ...evaluatedByZone.TOP, ...evaluatedByZone.SIDEWAYS].filter(
              (x) => x.isPushedToList2
          ).length;

    // 点击「查询筛选」：补齐缺失的 7D/30D 日K线并触发重算
    const handleQueryFilter = async () => {
        const symsToCheck = activeAllEvaluated.map((item) => normalizeFoldedSymbol(item.entry.symbol));
        const missing = symsToCheck.filter((sym) => !klineDailyStore.hasSymbolDailyKlines(sym, 7));
        if (missing.length > 0) {
            setIsQuerySyncing(true);
            try {
                await klineDailyStore.syncAllDailyKlines(missing, false);
            } finally {
                setIsQuerySyncing(false);
                setDailySyncTick((t) => t + 1);
            }
        } else {
            store.refreshExistingEntriesFromSnapshotOnly();
            setDailySyncTick((t) => t + 1);
        }
    };

    const handleFilterDraftChange = (
        key: keyof FoldedZoneFilterConfig,
        rawVal: string,
        allowNegative = false,
        nullable = false
    ) => {
        setFilterDrafts((prev) => ({ ...prev, [key]: rawVal }));
        const trimmed = rawVal.trim();
        if (nullable && trimmed === '') {
            store.updateZoneFilterConfig(editingZone, { [key]: null } as Partial<FoldedZoneFilterConfig>);
            return;
        }
        if (trimmed === '' || trimmed === '-' || trimmed === '.' || trimmed === '-.') {
            return;
        }
        const parsed = Number(trimmed);
        if (!Number.isFinite(parsed)) return;
        const safeVal = allowNegative ? parsed : Math.max(0, parsed);
        store.updateZoneFilterConfig(editingZone, { [key]: safeVal } as Partial<FoldedZoneFilterConfig>);
    };

    const handleFilterDraftBlur = (
        key: keyof FoldedZoneFilterConfig,
        allowNegative = false,
        nullable = false
    ) => {
        const raw = (filterDrafts[key] ?? '').trim();
        if (nullable && raw === '') {
            store.updateZoneFilterConfig(editingZone, { [key]: null } as Partial<FoldedZoneFilterConfig>);
            setFilterDrafts((prev) => ({ ...prev, [key]: '' }));
            return;
        }
        const parsed = Number(raw);
        if (raw === '' || !Number.isFinite(parsed)) {
            const fallback = activeFilterConfig[key];
            setFilterDrafts((prev) => ({
                ...prev,
                [key]: fallback === null || fallback === undefined ? '' : String(fallback),
            }));
            return;
        }
        const safeVal = allowNegative ? parsed : Math.max(0, parsed);
        store.updateZoneFilterConfig(editingZone, { [key]: safeVal } as Partial<FoldedZoneFilterConfig>);
        setFilterDrafts((prev) => ({ ...prev, [key]: String(safeVal) }));
    };

    const updateRuleNum = (key: keyof FoldedZoneRulesConfig, rawVal: string, min = 0) => {
        const val = parseFloat(rawVal);
        if (!Number.isFinite(val)) return;
        store.updateRulesConfig({ [key]: Math.max(min, val) } as Partial<FoldedZoneRulesConfig>);
    };

    // 放大查看 K 线图弹窗数据源（复用市场初筛同款 ScannerVisualizerModal，默认单图详看）
    const batchModalData = useMemo((): { scopeLabel: string; items: VisualizerItem[] } => {
        if (!batchModalScope) return { scopeLabel: '', items: [] };
        const toVisualizerItem = ({
            entry,
            metrics,
        }: {
            entry: FoldedZoneEntry;
            metrics: FoldedEntryWindowMetrics;
        }): VisualizerItem => ({
            symbol: entry.symbol,
            timeframe: '1d',
            currentPrice:
                metrics.currentPrice > 0
                    ? metrics.currentPrice
                    : resolveLivePrice(entry.symbol) || undefined,
            source: 'list1',
            direction: entry.signalDirection || undefined,
        });

        if (batchModalScope.type === 'ZONE') {
            const z = batchModalScope.zone;
            const zoneItems = evaluatedByZone[z] || [];
            // 若该区筛选后有命中则优先展示命中，否则展示全区池内币种
            const matchedInZone = zoneItems.filter((x) => x.matched);
            const chosen = matchedInZone.length > 0 ? matchedInZone : zoneItems;
            return {
                scopeLabel: `${FOLDED_ZONE_META[z].emoji} ${FOLDED_ZONE_META[z].label} (${matchedInZone.length}/${zoneItems.length})`,
                items: chosen.map(toVisualizerItem),
            };
        }
        const tabLabel =
            activeZoneTab === 'ALL'
                ? '全部折叠区筛选命中'
                : `${FOLDED_ZONE_META[activeZoneTab].emoji} ${FOLDED_ZONE_META[activeZoneTab].label}筛选命中`;
        return {
            scopeLabel: `${tabLabel} (${filteredEvaluated.length}/${activeAllEvaluated.length})`,
            items: filteredEvaluated.map(toVisualizerItem),
        };
    }, [batchModalScope, evaluatedByZone, activeZoneTab, filteredEvaluated, activeAllEvaluated, resolveLivePrice]);

    const handleOpenVisualizer = useCallback(
        (scope: { type: 'ZONE'; zone: FoldedZoneType } | { type: 'FILTERED' }, itemCount: number) => {
            if (itemCount <= 0) {
                setEmptyVisualizerNotice('当前命中列表为空，暂无可放大的 K 线图');
                window.setTimeout(() => setEmptyVisualizerNotice(null), 2200);
                return;
            }
            setEmptyVisualizerNotice(null);
            setBatchModalScope(scope);
        },
        []
    );

    return (
        <div className="bg-slate-950/85 border-b border-emerald-500/25 px-2.5 py-2 space-y-2 text-xs select-none">
            {/* 顶部精简标题栏 */}
            <div className="flex flex-wrap items-center justify-between gap-1.5">
                <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                    <Layers size={14} className="text-emerald-400 shrink-0" />
                    <span className="text-xs font-bold text-emerald-300 whitespace-nowrap">
                        折叠区选币控制台
                    </span>
                    <span className="text-[10.5px] font-mono tabular-nums text-slate-400">
                        总池 {totalCount} · 拐点 {signalReadyCount} · 推L2 {pushedToList2Count}
                        {screenerMatchCount !== undefined ? ` · 初筛 ${screenerMatchCount}` : ''}
                    </span>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                    <button
                        type="button"
                        onClick={() =>
                            onRunPatrolAndFeed ? onRunPatrolAndFeed() : store.runPoolLifecyclePatrolNow(true)
                        }
                        disabled={isPatrolling}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded bg-slate-900 hover:bg-slate-800 border border-slate-700 text-[10.5px] font-bold text-cyan-300 cursor-pointer disabled:opacity-50 whitespace-nowrap"
                        title="立即按个性化筛选规则喂区，并刷新三区拐点信号"
                    >
                        <RefreshCw size={10.5} className={isPatrolling ? 'animate-spin' : ''} />
                        <span>{isPatrolling ? '喂区中...' : '立即筛选喂区'}</span>
                    </button>

                    <button
                        type="button"
                        onClick={() => setShowAdvancedFeedPanel((v) => !v)}
                        className={`inline-flex items-center gap-1 px-2 py-1 rounded border text-[10.5px] font-bold cursor-pointer whitespace-nowrap ${
                            showAdvancedFeedPanel
                                ? 'bg-emerald-950/60 border-emerald-500/60 text-emerald-200'
                                : 'bg-slate-900 hover:bg-slate-800 border-slate-700 text-slate-300'
                        }`}
                        title="展开/收起：自动喂区、隐藏已投喂、手动送入与入池淘汰阈值"
                    >
                        <Sliders size={10.5} />
                        <span>喂区/阈值</span>
                        {showAdvancedFeedPanel ? <ChevronDown size={10.5} /> : <ChevronRight size={10.5} />}
                    </button>
                </div>
            </div>

            {/* 可折叠：喂区开关、手动入池与阈值微调 */}
            {showAdvancedFeedPanel && (
                <div className="p-2 rounded bg-slate-900/90 border border-slate-800 space-y-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                        <label
                            className="inline-flex items-center gap-1.5 px-2 py-1 rounded bg-slate-950 border border-slate-700/80 cursor-pointer"
                            title="开启后每40秒按下方个性化筛选规则自动筛币，并投喂进选定目标区"
                        >
                            <input
                                type="checkbox"
                                checked={autoFeedFromCustomFilter}
                                onChange={(e) => store.setAutoFeedFromCustomFilter(e.target.checked)}
                                className="w-3 h-3 accent-emerald-500 cursor-pointer"
                            />
                            <span className="text-[10.5px] font-bold text-emerald-200 whitespace-nowrap">
                                自动筛选并喂区
                            </span>
                        </label>

                        <select
                            value={autoFeedTargetZone}
                            onChange={(e) => store.setAutoFeedTargetZone(e.target.value as FoldedAutoFeedTargetZone)}
                            className="bg-slate-950 border border-slate-700 rounded px-2 py-1 text-[10.5px] text-slate-100 font-bold outline-none focus:border-emerald-500 cursor-pointer"
                        >
                            <option value="AUTO_CLASSIFY">按特征自动分流</option>
                            <option value="BOTTOM">统一喂入抄底区</option>
                            <option value="TOP">统一喂入抄顶区</option>
                            <option value="SIDEWAYS">统一喂入横盘区</option>
                        </select>

                        <label
                            className="inline-flex items-center gap-1 px-2 py-1 rounded bg-slate-950 border border-slate-700/80 cursor-pointer"
                            title="开启后，下方「市场初筛」列表隐藏已投喂进三区的币种"
                        >
                            <input
                                type="checkbox"
                                checked={hideFedInScreener}
                                onChange={(e) => store.setHideFedInScreener(e.target.checked)}
                                className="w-3 h-3 accent-amber-500 cursor-pointer"
                            />
                            <EyeOff size={10.5} className={hideFedInScreener ? 'text-amber-400' : 'text-slate-500'} />
                            <span className={`text-[10.5px] font-bold whitespace-nowrap ${hideFedInScreener ? 'text-amber-300' : 'text-slate-300'}`}>
                                隐藏已投喂
                            </span>
                        </label>

                        {activeCooldownCount > 0 && (
                            <button
                                type="button"
                                onClick={() => store.clearAllCooldowns()}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded bg-slate-950 hover:bg-slate-800 border border-slate-700/80 text-[10px] text-slate-400 hover:text-amber-300 cursor-pointer whitespace-nowrap"
                            >
                                <Clock size={10} />
                                <span>冷却 {activeCooldownCount} (清空)</span>
                            </button>
                        )}

                        <button
                            type="button"
                            onClick={() => setShowRules((v) => !v)}
                            className="ml-auto inline-flex items-center gap-1 px-2 py-1 rounded bg-slate-950 hover:bg-slate-800 border border-indigo-500/35 text-[10px] font-bold text-indigo-300 cursor-pointer whitespace-nowrap"
                        >
                            <span>入池/淘汰阈值</span>
                            {showRules ? <ChevronDown size={10} /> : <ChevronRight size={10} />}
                        </button>
                    </div>

                    {/* 手动快速入池输入栏 */}
                    <div className="flex flex-wrap items-center gap-1.5">
                        <input
                            type="text"
                            value={manualInput}
                            onChange={(e) => setManualInput(e.target.value)}
                            onKeyDown={(e) => e.key === 'Enter' && handleManualAdd()}
                            placeholder="手动指定币种入区 (如 BTC, SOL)"
                            className="flex-1 min-w-[140px] bg-slate-950 border border-slate-700 rounded px-2 py-1 text-[10.5px] text-white placeholder-slate-500 outline-none focus:border-emerald-500 uppercase"
                        />
                        <select
                            value={manualTargetZone}
                            onChange={(e) => setManualTargetZone(e.target.value as FoldedZoneType)}
                            className="bg-slate-950 border border-slate-700 rounded px-2 py-1 text-[10.5px] text-slate-200 font-bold outline-none focus:border-emerald-500"
                        >
                            <option value="BOTTOM">🟢 抄底区</option>
                            <option value="TOP">🔴 抄顶区</option>
                            <option value="SIDEWAYS">🟡 横盘区</option>
                        </select>
                        <button
                            type="button"
                            onClick={handleManualAdd}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded bg-emerald-700 hover:bg-emerald-600 text-white text-[10.5px] font-bold cursor-pointer whitespace-nowrap"
                        >
                            <PlusCircle size={11} />
                            <span>手动送入</span>
                        </button>
                    </div>

                    {(actionFeedback || lastFeedSummary) && (
                        <div className="text-[10px] font-mono tabular-nums text-emerald-300/90">
                            {actionFeedback ? `✓ ${actionFeedback}` : `同步：${lastFeedSummary}`}
                            {!actionFeedback && state.lastFeedRunAt > 0
                                ? ` (${new Date(state.lastFeedRunAt).toLocaleTimeString()})`
                                : ''}
                        </div>
                    )}

                    {showRules && (
                        <div className="p-2 rounded bg-slate-950/90 border border-indigo-500/30 space-y-2 text-[10px]">
                            <div className="flex items-center justify-between border-b border-slate-800 pb-1">
                                <span className="font-bold text-indigo-300">三区容量、冷却与推L2底线</span>
                                <button
                                    type="button"
                                    onClick={() => store.resetRulesConfig()}
                                    className="inline-flex items-center gap-1 text-[10px] text-slate-400 hover:text-white cursor-pointer"
                                >
                                    <RotateCcw size={10} />
                                    <span>恢复默认</span>
                                </button>
                            </div>
                            <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
                                <label className="space-y-0.5">
                                    <span className="text-slate-400 block">单区上限</span>
                                    <input
                                        type="number"
                                        min={5}
                                        max={200}
                                        value={zoneRulesConfig.maxCapacityPerZone}
                                        onChange={(e) => updateRuleNum('maxCapacityPerZone', e.target.value, 5)}
                                        className="w-full bg-slate-900 border border-slate-700 rounded px-1.5 py-0.5 font-mono text-white"
                                    />
                                </label>
                                <label className="space-y-0.5">
                                    <span className="text-slate-400 block">超期淘汰(h)</span>
                                    <input
                                        type="number"
                                        min={1}
                                        max={240}
                                        value={zoneRulesConfig.expireHours}
                                        onChange={(e) => updateRuleNum('expireHours', e.target.value, 1)}
                                        className="w-full bg-slate-900 border border-slate-700 rounded px-1.5 py-0.5 font-mono text-white"
                                    />
                                </label>
                                <label className="space-y-0.5">
                                    <span className="text-slate-400 block">防刷冷却(h)</span>
                                    <input
                                        type="number"
                                        min={0}
                                        max={168}
                                        step={0.5}
                                        value={zoneRulesConfig.feedCooldownHours}
                                        onChange={(e) => updateRuleNum('feedCooldownHours', e.target.value, 0)}
                                        className="w-full bg-slate-900 border border-slate-700 rounded px-1.5 py-0.5 font-mono text-cyan-300"
                                    />
                                </label>
                                <label className="space-y-0.5">
                                    <span className="text-slate-400 block">推L2最小额(M)</span>
                                    <input
                                        type="number"
                                        min={0}
                                        step={1}
                                        value={zoneRulesConfig.minPushLiquidityM}
                                        onChange={(e) => updateRuleNum('minPushLiquidityM', e.target.value, 0)}
                                        className="w-full bg-slate-900 border border-slate-700 rounded px-1.5 py-0.5 font-mono text-amber-300"
                                    />
                                </label>
                            </div>
                        </div>
                    )}
                </div>
            )}

            {/* =====================================================================
                第一层：三区 Tab + 推列表 2 开关 + 批量看 K 线
               ===================================================================== */}
            <div className="space-y-1">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                    {ZONE_ORDER.map((z) => {
                        const meta = FOLDED_ZONE_META[z];
                        const count = pools[z].length;
                        const matchedCount = (evaluatedByZone[z] || []).filter((x) => x.matched).length;
                        const isTabActive = activeZoneTab === z;
                        const isPushChecked = Boolean(pushToList2Zones[z]);

                        const activeBorder =
                            z === 'BOTTOM'
                                ? 'border-emerald-500/80 bg-emerald-950/35 ring-1 ring-emerald-500/25'
                                : z === 'TOP'
                                  ? 'border-rose-500/80 bg-rose-950/35 ring-1 ring-rose-500/25'
                                  : 'border-amber-500/80 bg-amber-950/35 ring-1 ring-amber-500/25';

                        return (
                            <div
                                key={z}
                                className={`min-w-0 overflow-hidden rounded-md border p-1.5 transition-colors flex flex-col gap-1.5 ${
                                    isTabActive
                                        ? activeBorder
                                        : 'border-slate-800 bg-slate-900/60 hover:border-slate-700'
                                }`}
                            >
                                {/* 顶部行：Tab 切换 + 命中/数量 + 清空 */}
                                <div className="flex items-center justify-between gap-1 min-w-0">
                                    <button
                                        type="button"
                                        onClick={() => store.setActiveZoneTab(z)}
                                        className="flex items-center gap-1 text-left cursor-pointer font-bold text-[11px] text-slate-100 min-w-0 flex-1"
                                        title={`点击切换到${meta.label}，自动带出该区独立筛选条件`}
                                    >
                                        <span className="shrink-0">{meta.emoji}</span>
                                        <span className="truncate">{meta.label}</span>
                                        <span className="font-mono tabular-nums text-[10px] text-slate-300 shrink-0 whitespace-nowrap">
                                            ({count})
                                        </span>
                                        {count > 0 && (
                                            <span
                                                className="font-mono tabular-nums text-[9.5px] text-cyan-300/90 shrink-0 whitespace-nowrap"
                                                title={`命中 ${matchedCount} / 总数 ${count}`}
                                            >
                                                ·中{matchedCount}
                                            </span>
                                        )}
                                    </button>

                                    {count > 0 && (
                                        <button
                                            type="button"
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                store.clearZone(z);
                                            }}
                                            className="inline-flex items-center gap-0.5 px-1 py-0.5 rounded bg-rose-950/45 hover:bg-rose-900/70 border border-rose-500/35 text-rose-300 text-[9.5px] font-bold cursor-pointer shrink-0 whitespace-nowrap"
                                            title={`清空${meta.label}`}
                                        >
                                            <Trash2 size={9.5} />
                                            <span>清空</span>
                                        </button>
                                    )}
                                </div>

                                {/* 底部行：[✓] 推列表2 + 🔍 批量看K线 */}
                                <div className="flex items-center justify-between gap-1 pt-1 border-t border-slate-800/70 min-w-0">
                                    <button
                                        type="button"
                                        onClick={() => store.setPushToList2Zone(z, !isPushChecked)}
                                        className={`inline-flex items-center gap-1 text-[10px] font-bold cursor-pointer min-w-0 ${
                                            isPushChecked ? 'text-indigo-300' : 'text-slate-500 hover:text-slate-300'
                                        }`}
                                        title={`勾选后，${meta.label}拐点达标币种自动推入列表 2`}
                                    >
                                        {isPushChecked ? (
                                            <CheckSquare size={11.5} className="text-indigo-400 shrink-0" />
                                        ) : (
                                            <Square size={11.5} className="shrink-0" />
                                        )}
                                        <span className="truncate">推列表2</span>
                                    </button>

                                    <button
                                        type="button"
                                        onClick={() => handleOpenVisualizer({ type: 'ZONE', zone: z }, count)}
                                        disabled={count === 0}
                                        className="p-1 hover:bg-slate-800 rounded text-slate-400 hover:text-indigo-400 transition-all border border-transparent hover:border-indigo-500/30 cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed shrink-0"
                                        title={`放大查看${meta.label} K 线图（默认单图详看）`}
                                        aria-label="放大查看K线图"
                                    >
                                        <Maximize2 size={12} />
                                    </button>
                                </div>
                            </div>
                        );
                    })}

                    {/* 全部页签卡片 */}
                    <div
                        className={`min-w-0 overflow-hidden rounded-md border p-1.5 transition-colors flex flex-col justify-between gap-1.5 ${
                            activeZoneTab === 'ALL'
                                ? 'border-cyan-500/80 bg-cyan-950/35 ring-1 ring-cyan-500/25'
                                : 'border-slate-800 bg-slate-900/60 hover:border-slate-700'
                        }`}
                    >
                        <button
                            type="button"
                            onClick={() => store.setActiveZoneTab('ALL')}
                            className="flex items-center justify-between gap-1 w-full min-w-0 font-bold text-[11px] text-slate-100 text-left cursor-pointer"
                            title="汇总查看全部三个折叠区"
                        >
                            <span className="truncate">全部</span>
                            <span className="font-mono tabular-nums text-[10px] text-cyan-300 shrink-0 whitespace-nowrap">
                                ({totalCount} 币)
                            </span>
                        </button>

                        <div className="flex items-center justify-between gap-1 pt-1 border-t border-slate-800/70 min-w-0">
                            <span className="text-[10px] text-slate-400 truncate">
                                推L2:
                                {ZONE_ORDER.filter((z) => pushToList2Zones[z])
                                    .map((z) => FOLDED_ZONE_META[z].shortLabel)
                                    .join('+') || '未勾'}
                            </span>

                            <button
                                type="button"
                                onClick={() => handleOpenVisualizer({ type: 'FILTERED' }, filteredEvaluated.length)}
                                disabled={filteredEvaluated.length === 0}
                                className="p-1 hover:bg-slate-800 rounded text-slate-400 hover:text-indigo-400 transition-all border border-transparent hover:border-indigo-500/30 cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed shrink-0"
                                title="放大查看当前筛选命中币种 K 线图（默认单图详看）"
                                aria-label="放大查看K线图"
                            >
                                <Maximize2 size={12} />
                            </button>
                        </div>
                    </div>
                </div>
            </div>

            {/* =====================================================================
                第二层：紧凑多条件筛选栏（去重：只管位置与流动性，严禁引入均线结构条件）
               ===================================================================== */}
            <div className="p-2 rounded-md bg-slate-900/85 border border-indigo-500/25 space-y-2">
                {/* 若处于「全部」页签，允许直接切换编辑哪一区的独立条件 */}
                {activeZoneTab === 'ALL' && (
                    <div className="flex flex-wrap items-center justify-between gap-1.5 pb-1.5 border-b border-slate-800/80">
                        <span className="text-[10px] text-slate-400 font-bold flex items-center gap-1">
                            <Filter size={10} className="text-indigo-400" />
                            <span>当前编辑条件：</span>
                        </span>
                        <div className="flex items-center gap-1">
                            {ZONE_ORDER.map((z) => {
                                const m = FOLDED_ZONE_META[z];
                                const active = allTabEditZone === z;
                                return (
                                    <button
                                        key={z}
                                        type="button"
                                        onClick={() => setAllTabEditZone(z)}
                                        className={`px-1.5 py-0.5 rounded border text-[10px] font-bold cursor-pointer whitespace-nowrap ${
                                            active
                                                ? 'bg-indigo-600/35 border-indigo-400 text-white'
                                                : 'bg-slate-950 border-slate-700 text-slate-400 hover:text-slate-200'
                                        }`}
                                    >
                                        {m.emoji} {m.label}
                                    </button>
                                );
                            })}
                        </div>
                    </div>
                )}

                {/* 主条件行：24H成交额、极值窗口、当前区位置涨跌幅/振幅 */}
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-[10.5px]">
                    {/* 24H成交额底线 */}
                    <label
                        className="inline-flex items-center gap-1 bg-slate-950 px-1.5 py-1 rounded border border-slate-700/80"
                        title="24H 成交额下限 (百万 USDT M)，设为 0 表示不限"
                    >
                        <span className="text-slate-400 whitespace-nowrap">24H额 ≥</span>
                        <input
                            type="number"
                            min={0}
                            step={1}
                            value={filterDrafts.minVolume24hM ?? String(activeFilterConfig.minVolume24hM)}
                            onChange={(e) => handleFilterDraftChange('minVolume24hM', e.target.value, false)}
                            onBlur={() => handleFilterDraftBlur('minVolume24hM', false)}
                            className="w-11 bg-slate-900 border border-slate-700 rounded px-1 py-0.5 text-center font-mono tabular-nums text-amber-300 font-bold outline-none focus:border-amber-400"
                        />
                        <span className="text-slate-400 font-mono">M</span>
                    </label>

                    {/* 极值窗口：24H / 7D / 30D */}
                    <div className="inline-flex items-center gap-1 bg-slate-950 px-1.5 py-1 rounded border border-slate-700/80">
                        <span className="text-slate-400 whitespace-nowrap">极值窗口</span>
                        <div className="flex items-center gap-0.5">
                            {WINDOW_OPTIONS.map((w) => (
                                <button
                                    key={w}
                                    type="button"
                                    onClick={() =>
                                        store.updateZoneFilterConfig(editingZone, { lookbackWindow: w })
                                    }
                                    className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-bold cursor-pointer transition-colors ${
                                        activeFilterConfig.lookbackWindow === w
                                            ? 'bg-cyan-600 text-white'
                                            : 'bg-slate-900 text-slate-400 hover:text-white'
                                    }`}
                                >
                                    {w}
                                </button>
                            ))}
                        </div>
                    </div>

                    {/* 抄底区：最低点 -> 当前价格 涨幅区间 % */}
                    {editingZone === 'BOTTOM' && (
                        <div className="inline-flex items-center gap-1 bg-slate-950 px-1.5 py-1 rounded border border-emerald-500/35">
                            <span className="text-emerald-300 font-bold whitespace-nowrap">最低→现涨幅</span>
                            <input
                                type="number"
                                step={0.5}
                                value={filterDrafts.bottomGainMinPct ?? String(activeFilterConfig.bottomGainMinPct)}
                                onChange={(e) => handleFilterDraftChange('bottomGainMinPct', e.target.value, true)}
                                onBlur={() => handleFilterDraftBlur('bottomGainMinPct', true)}
                                className="w-11 bg-slate-900 border border-slate-700 rounded px-1 py-0.5 text-center font-mono tabular-nums text-emerald-300 font-bold outline-none focus:border-emerald-400"
                            />
                            <span className="text-slate-500">~</span>
                            <input
                                type="number"
                                step={0.5}
                                value={filterDrafts.bottomGainMaxPct ?? String(activeFilterConfig.bottomGainMaxPct)}
                                onChange={(e) => handleFilterDraftChange('bottomGainMaxPct', e.target.value, true)}
                                onBlur={() => handleFilterDraftBlur('bottomGainMaxPct', true)}
                                className="w-11 bg-slate-900 border border-slate-700 rounded px-1 py-0.5 text-center font-mono tabular-nums text-emerald-300 font-bold outline-none focus:border-emerald-400"
                            />
                            <span className="text-slate-400">%</span>
                        </div>
                    )}

                    {/* 抄顶区：最高点 -> 当前价格 涨跌幅区间 % */}
                    {editingZone === 'TOP' && (
                        <div className="inline-flex items-center gap-1 bg-slate-950 px-1.5 py-1 rounded border border-rose-500/35">
                            <span className="text-rose-300 font-bold whitespace-nowrap">最高→现涨跌</span>
                            <input
                                type="number"
                                step={0.5}
                                value={filterDrafts.topChangeMinPct ?? String(activeFilterConfig.topChangeMinPct)}
                                onChange={(e) => handleFilterDraftChange('topChangeMinPct', e.target.value, true)}
                                onBlur={() => handleFilterDraftBlur('topChangeMinPct', true)}
                                className="w-11 bg-slate-900 border border-slate-700 rounded px-1 py-0.5 text-center font-mono tabular-nums text-rose-300 font-bold outline-none focus:border-rose-400"
                            />
                            <span className="text-slate-500">~</span>
                            <input
                                type="number"
                                step={0.5}
                                value={filterDrafts.topChangeMaxPct ?? String(activeFilterConfig.topChangeMaxPct)}
                                onChange={(e) => handleFilterDraftChange('topChangeMaxPct', e.target.value, true)}
                                onBlur={() => handleFilterDraftBlur('topChangeMaxPct', true)}
                                className="w-11 bg-slate-900 border border-slate-700 rounded px-1 py-0.5 text-center font-mono tabular-nums text-rose-300 font-bold outline-none focus:border-rose-400"
                            />
                            <span className="text-slate-400">%</span>
                        </div>
                    )}

                    {/* 横盘区：阶段高低点振幅上限 % */}
                    {editingZone === 'SIDEWAYS' && (
                        <label className="inline-flex items-center gap-1 bg-slate-950 px-1.5 py-1 rounded border border-amber-500/35">
                            <span className="text-amber-300 font-bold whitespace-nowrap">阶段振幅 ≤</span>
                            <input
                                type="number"
                                min={0.5}
                                step={0.5}
                                value={filterDrafts.sidewaysMaxRangePct ?? String(activeFilterConfig.sidewaysMaxRangePct)}
                                onChange={(e) => handleFilterDraftChange('sidewaysMaxRangePct', e.target.value, false)}
                                onBlur={() => handleFilterDraftBlur('sidewaysMaxRangePct', false)}
                                className="w-11 bg-slate-900 border border-slate-700 rounded px-1 py-0.5 text-center font-mono tabular-nums text-amber-300 font-bold outline-none focus:border-amber-400"
                            />
                            <span className="text-slate-400">%</span>
                        </label>
                    )}
                </div>

                {/* 查询筛选 + 重置 + 更多条件 + 命中 X/Y + 筛选结果批量看 K 线 */}
                <div className="flex flex-wrap items-center justify-between gap-1.5 pt-1 border-t border-slate-800/70">
                    <div className="flex flex-wrap items-center gap-1.5">
                        <button
                            type="button"
                            onClick={handleQueryFilter}
                            disabled={isQuerySyncing}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded bg-indigo-600 hover:bg-indigo-500 text-white text-[10.5px] font-bold cursor-pointer disabled:opacity-50 whitespace-nowrap"
                            title="按当前区条件重新查询，并自动补齐缺失的 7D/30D 日K极值数据"
                        >
                            <RefreshCw size={10} className={isQuerySyncing ? 'animate-spin' : ''} />
                            <span>{isQuerySyncing ? '查询中...' : '查询筛选'}</span>
                        </button>

                        <button
                            type="button"
                            onClick={() => store.resetZoneFilterConfig(editingZone)}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded bg-slate-950 hover:bg-slate-800 border border-slate-700 text-[10.5px] font-bold text-slate-300 cursor-pointer whitespace-nowrap"
                            title={`重置${FOLDED_ZONE_META[editingZone].label}筛选条件为默认值`}
                        >
                            <RotateCcw size={10} />
                            <span>重置条件</span>
                        </button>

                        <button
                            type="button"
                            onClick={() => setShowMoreConditions((v) => !v)}
                            className={`inline-flex items-center gap-0.5 px-1.5 py-1 rounded border text-[10px] font-bold cursor-pointer whitespace-nowrap ${
                                showMoreConditions || activeFilterConfig.minVolumeChangePct !== null
                                    ? 'bg-slate-800 border-cyan-500/45 text-cyan-300'
                                    : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
                            }`}
                        >
                            <span>更多条件</span>
                            {showMoreConditions ? <ChevronDown size={10} /> : <ChevronRight size={10} />}
                        </button>
                    </div>

                    <div className="flex items-center gap-1.5 flex-wrap">
                        <span
                            className="px-2 py-0.5 rounded bg-slate-950 border border-slate-700/80 text-[10.5px] font-mono tabular-nums text-emerald-300 font-bold whitespace-nowrap"
                            title={
                                missingDailyCount > 0
                                    ? `有 ${missingDailyCount} 个币暂缺多日K线，可点「查询筛选」自动补齐`
                                    : undefined
                            }
                        >
                            命中 {filteredEvaluated.length} / 总数 {activeAllEvaluated.length} 个
                        </span>

                        {missingDailyCount > 0 && (
                            <button
                                type="button"
                                onClick={handleQueryFilter}
                                disabled={isQuerySyncing}
                                className="px-1.5 py-0.5 rounded bg-amber-950/60 hover:bg-amber-900/70 border border-amber-500/40 text-[10px] font-bold text-amber-200 cursor-pointer disabled:opacity-50 whitespace-nowrap"
                                title="部分币种尚缺 7D/30D 日K极值缓存，点击立即补齐并重算"
                            >
                                {isQuerySyncing ? '补齐中...' : `缺${missingDailyCount}币日K·点此补齐`}
                            </button>
                        )}

                        <button
                            type="button"
                            onClick={() => handleOpenVisualizer({ type: 'FILTERED' }, filteredEvaluated.length)}
                            disabled={filteredEvaluated.length === 0}
                            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-900 hover:bg-slate-800 border border-slate-700/80 hover:border-indigo-500/40 text-slate-300 hover:text-indigo-400 text-[10px] font-bold transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap shrink-0"
                            title="放大查看 K 线大图（默认进入单图详看，可切换多图）"
                        >
                            <Maximize2 size={12} />
                            <span>放大查看K线图</span>
                        </button>

                        {emptyVisualizerNotice && (
                            <span className="text-[10px] text-amber-300 whitespace-nowrap">
                                {emptyVisualizerNotice}
                            </span>
                        )}
                    </div>
                </div>

                {/* 可选展开：更多条件（24H 成交额/量能变化门槛） */}
                {showMoreConditions && (
                    <div className="pt-1.5 border-t border-slate-800/80 flex flex-wrap items-center gap-2 text-[10.5px]">
                        <label
                            className="inline-flex items-center gap-1.5 bg-slate-950 px-2 py-1 rounded border border-slate-700/80"
                            title="当前 24H 成交额相对近 7 日日均成交额的变化率门槛 (%)；留空表示不限"
                        >
                            <span className="text-slate-400 whitespace-nowrap">24H量能变化 ≥</span>
                            <input
                                type="number"
                                step={5}
                                placeholder="不限"
                                value={
                                    filterDrafts.minVolumeChangePct ??
                                    (activeFilterConfig.minVolumeChangePct === null
                                        ? ''
                                        : String(activeFilterConfig.minVolumeChangePct))
                                }
                                onChange={(e) => handleFilterDraftChange('minVolumeChangePct', e.target.value, true, true)}
                                onBlur={() => handleFilterDraftBlur('minVolumeChangePct', true, true)}
                                className="w-16 bg-slate-900 border border-slate-700 rounded px-1.5 py-0.5 text-center font-mono tabular-nums text-cyan-300 font-bold placeholder-slate-600 outline-none focus:border-cyan-400"
                            />
                            <span className="text-slate-400">% (选填)</span>
                        </label>
                        {activeFilterConfig.minVolumeChangePct !== null && (
                            <button
                                type="button"
                                onClick={() =>
                                    store.updateZoneFilterConfig(editingZone, { minVolumeChangePct: null })
                                }
                                className="text-[10px] text-slate-400 hover:text-white cursor-pointer underline"
                            >
                                清除量能条件
                            </button>
                        )}
                    </div>
                )}
            </div>

            {/* =====================================================================
                第三层：池内币种 / 筛选结果列表与通俗说明
               ===================================================================== */}
            <div className="rounded-md border border-slate-800 bg-slate-900/55 overflow-hidden">
                <div className="px-2.5 py-1.5 bg-slate-900/95 border-b border-slate-800 flex flex-wrap items-center justify-between gap-1.5 text-[10.5px]">
                    <span className="text-slate-300 leading-snug">
                        <span className="font-bold text-emerald-300 mr-1">说明:</span>
                        折叠区只管阶段位置（极值涨跌幅/振幅）与流动性筛币；均线交叉与蓄势结构交由列表 2/3/4 确认。
                    </span>
                </div>

                {activeAllEvaluated.length === 0 ? (
                    <div className="px-3 py-3 text-center text-[11px] text-slate-400">
                        当前折叠区暂无币种。可在下方「市场初筛」点击{' '}
                        <span className="text-emerald-300 font-bold">→ 抄底 / → 抄顶 / → 横盘</span> 送入，或点右上「喂区/阈值」手动添加。
                    </div>
                ) : filteredEvaluated.length === 0 ? (
                    <div className="px-3 py-3 text-center text-[11px] text-slate-400 space-y-1.5">
                        <div>
                            池内共 <span className="font-mono font-bold text-white">{activeAllEvaluated.length}</span> 个币，当前条件命中{' '}
                            <span className="font-mono font-bold text-amber-300">0</span> 个。
                        </div>
                        <button
                            type="button"
                            onClick={() => store.resetZoneFilterConfig(editingZone)}
                            className="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[10.5px] text-cyan-300 font-bold cursor-pointer"
                        >
                            重置条件查看全部
                        </button>
                    </div>
                ) : (
                    <div className="max-h-[240px] overflow-y-auto divide-y divide-slate-800/70">
                        {filteredEvaluated.map(({ entry, metrics, isPushedToList2 }) => {
                            const meta = FOLDED_ZONE_META[entry.zone];
                            const shortSym = stripUsdt(entry.symbol);
                            const extBadge = formatFoldedExtremeBadge(entry.zone, metrics);
                            const otherZones = ZONE_ORDER.filter((z) => z !== entry.zone);

                            return (
                                <div
                                    key={`${entry.zone}-${entry.symbol}`}
                                    onClick={() => onOpenChart?.(entry.symbol)}
                                    className="px-2 py-1.5 flex flex-wrap items-center justify-between gap-1.5 hover:bg-slate-800/60 transition-colors cursor-pointer text-[11px]"
                                >
                                    {/* 左侧：区徽章 + 币种 + 成交额 + 极值涨跌幅 + 状态 */}
                                    <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                                        <span className="shrink-0" title={meta.label}>
                                            {meta.emoji}
                                        </span>
                                        <span className="font-mono font-bold text-slate-100">
                                            {shortSym}
                                        </span>
                                        <span className="text-[9.5px] text-slate-500 font-mono tabular-nums">
                                            {formatAgeHours(entry.enteredAt)}
                                        </span>

                                        {/* 24H 成交额 */}
                                        <span
                                            className="px-1 py-0.5 rounded bg-slate-950 border border-slate-800 text-[9.5px] font-mono tabular-nums text-slate-200"
                                            title="24H 成交额"
                                        >
                                            {metrics.volume24hM > 0
                                                ? `${metrics.volume24hM >= 100 ? metrics.volume24hM.toFixed(0) : metrics.volume24hM.toFixed(1)}M`
                                                : '--'}
                                        </span>

                                        {/* 极值涨跌幅 */}
                                        <span
                                            className={`px-1 py-0.5 rounded border text-[9.5px] font-mono font-bold tabular-nums ${extBadge.toneClass}`}
                                            title={extBadge.title}
                                        >
                                            {extBadge.text}
                                        </span>

                                        {/* 状态 */}
                                        {entry.signalReady ? (
                                            <span
                                                className={`inline-flex items-center gap-0.5 font-bold text-[9.5px] whitespace-nowrap ${
                                                    entry.signalDirection === 'SHORT'
                                                        ? 'text-rose-400'
                                                        : 'text-emerald-400'
                                                }`}
                                                title={entry.signalReason || '已出现拐点信号'}
                                            >
                                                {entry.signalDirection === 'SHORT' ? (
                                                    <ArrowDownRight size={10} />
                                                ) : (
                                                    <ArrowUpRight size={10} />
                                                )}
                                                <span>{entry.signalDirection === 'SHORT' ? '空拐点' : '多拐点'}</span>
                                            </span>
                                        ) : (
                                            <span className="inline-flex items-center gap-0.5 text-[9.5px] text-slate-400 whitespace-nowrap">
                                                <Activity size={9.5} />
                                                <span>观察中</span>
                                            </span>
                                        )}
                                    </div>

                                    {/* 右侧快捷操作：→ 列表2 / 迁区 / 移出 */}
                                    <div
                                        className="flex items-center gap-1 shrink-0 ml-auto"
                                        onClick={(e) => e.stopPropagation()}
                                    >
                                        <button
                                            type="button"
                                            onClick={() => store.toggleManualPushToList2(entry.zone, entry.symbol)}
                                            className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border text-[9.5px] font-bold cursor-pointer whitespace-nowrap transition-colors ${
                                                isPushedToList2
                                                    ? 'bg-indigo-600/35 border-indigo-400 text-indigo-200'
                                                    : 'bg-slate-950 hover:bg-indigo-950/70 border-slate-700 hover:border-indigo-500/60 text-indigo-300'
                                            }`}
                                            title={
                                                isPushedToList2
                                                    ? '已在列表 2 推送池，点击切换手动推送'
                                                    : '手动推入列表 2 进行均线结构确认'
                                            }
                                        >
                                            {isPushedToList2 ? <Check size={9.5} /> : <Send size={9} />}
                                            <span>{isPushedToList2 ? '已推L2' : '→ 列表2'}</span>
                                        </button>

                                        <select
                                            value=""
                                            onChange={(e) => {
                                                const tz = e.target.value as FoldedZoneType;
                                                if (tz && tz !== entry.zone) {
                                                    store.moveEntryToZone(entry.zone, entry.symbol, tz);
                                                }
                                            }}
                                            className="bg-slate-950 hover:bg-slate-800 border border-slate-700 rounded px-1 py-0.5 text-[9.5px] font-bold text-slate-300 outline-none cursor-pointer"
                                            title="迁移到其他折叠区"
                                        >
                                            <option value="" disabled>
                                                迁区
                                            </option>
                                            {otherZones.map((tz) => (
                                                <option key={tz} value={tz}>
                                                    → {FOLDED_ZONE_META[tz].label}
                                                </option>
                                            ))}
                                        </select>

                                        <button
                                            type="button"
                                            onClick={() => store.removeEntry(entry.zone, entry.symbol)}
                                            className="inline-flex items-center gap-0.5 px-1 py-0.5 rounded bg-slate-950 hover:bg-rose-950/70 border border-slate-800 hover:border-rose-500/40 text-slate-400 hover:text-rose-300 text-[9.5px] font-bold cursor-pointer whitespace-nowrap"
                                            title={`从${meta.label}移出 ${shortSym}`}
                                        >
                                            <X size={10} />
                                            <span>移出</span>
                                        </button>
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                )}
            </div>

            {/* 放大查看 K 线大图弹窗（复用市场初筛同款 ScannerVisualizerModal，默认单图详看带左侧币种列表切换） */}
            {batchModalScope !== null && batchModalData.items.length > 0 && (
                <ScannerVisualizerModal
                    title={batchModalData.scopeLabel}
                    items={batchModalData.items}
                    defaultTf="1d"
                    defaultLimit={500}
                    onClose={() => setBatchModalScope(null)}
                />
            )}
        </div>
    );
};
