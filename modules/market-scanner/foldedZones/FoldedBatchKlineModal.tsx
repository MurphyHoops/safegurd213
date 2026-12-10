import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
    createChart,
    CandlestickSeries,
    HistogramSeries,
    LineSeries,
    ColorType,
    CrosshairMode,
    IChartApi,
    ISeriesApi,
    CandlestickData,
    HistogramData,
    LineData,
    UTCTimestamp,
} from 'lightweight-charts';
import {
    X,
    ChevronLeft,
    ChevronRight,
    RefreshCw,
    Maximize2,
    Send,
    Check,
    Trash2,
    Loader2,
    Layers,
    Pause,
    Play,
    Timer,
} from 'lucide-react';
import { calculateEMA } from '../../../services/indicators';
import { fetchWithFallback } from '../../../services/apiService';
import { binanceRateLimiter } from '../../../services/binanceRateLimiter';
import { klineDailyStore } from '../../../services/klineDailyStore';
import { formatPrice } from '../../../services/symbolUtils';
import {
    FOLDED_ZONE_META,
    FoldedZoneEntry,
    FoldedZoneType,
} from './foldedZoneTypes';
import {
    calcEmaSeries,
    FoldedEntryWindowMetrics,
    formatFoldedExtremeBadge,
    normalizeFoldedSymbol,
    normalizeKlines,
    ParsedKlineBar,
    stripUsdt,
} from './foldedZoneEvaluator';

export interface FoldedBatchModalItem {
    entry: FoldedZoneEntry;
    metrics: FoldedEntryWindowMetrics;
    isPushedToList2: boolean;
}

interface FoldedBatchKlineModalProps {
    isOpen: boolean;
    scopeId?: string;
    scopeLabel: string;
    items: FoldedBatchModalItem[];
    onClose: () => void;
    onOpenSingleChart?: (symbol: string, timeframe: string) => void;
    onPushToList2: (zone: FoldedZoneType, symbol: string) => void;
    onMoveToZone: (fromZone: FoldedZoneType, symbol: string, toZone: FoldedZoneType) => void;
    onRemoveFromZone: (zone: FoldedZoneType, symbol: string) => void;
}

const DEFAULT_PAGE_SIZE = 6;
const MIN_PAGE_SIZE = 1;
const MAX_PAGE_SIZE = 24;
const DEFAULT_AUTO_FLIP_SECONDS = 20;
const MIN_AUTO_FLIP_SECONDS = 0;
const MAX_AUTO_FLIP_SECONDS = 600;
const PAGE_SIZE_STORAGE_KEY = 'SAVIOR_FOLDED_BATCH_PAGE_SIZE_V1';
const AUTO_FLIP_STORAGE_KEY = 'SAVIOR_FOLDED_BATCH_AUTO_FLIP_SEC_V1';

const TIMEFRAME_OPTIONS = ['15m', '1h', '4h', '1d'] as const;
const ALL_ZONES: FoldedZoneType[] = ['BOTTOM', 'TOP', 'SIDEWAYS'];

function clampInt(val: number, min: number, max: number, fallback: number): number {
    if (!Number.isFinite(val)) return fallback;
    return Math.max(min, Math.min(max, Math.round(val)));
}

function loadStoredInt(key: string, min: number, max: number, fallback: number): number {
    try {
        const raw = window.localStorage.getItem(key);
        if (raw === null) return fallback;
        return clampInt(Number(raw), min, max, fallback);
    } catch {
        return fallback;
    }
}

function saveStoredInt(key: string, value: number): void {
    try {
        window.localStorage.setItem(key, String(value));
    } catch {
        // ignore storage quota errors
    }
}

interface MiniChartProps {
    symbol: string;
    timeframe: string;
    bars: ParsedKlineBar[];
    loading: boolean;
    error: string | null;
    onRetry: () => void;
}

const MiniKlineCanvas: React.FC<MiniChartProps> = ({
    bars,
    loading,
    error,
    onRetry,
}) => {
    const containerRef = useRef<HTMLDivElement>(null);
    const chartRef = useRef<IChartApi | null>(null);
    const candleRef = useRef<ISeriesApi<any> | null>(null);
    const volRef = useRef<ISeriesApi<any> | null>(null);
    const ema10Ref = useRef<ISeriesApi<any> | null>(null);
    const ema20Ref = useRef<ISeriesApi<any> | null>(null);
    const ema30Ref = useRef<ISeriesApi<any> | null>(null);
    const ema40Ref = useRef<ISeriesApi<any> | null>(null);
    const [hoverOhlc, setHoverOhlc] = useState<{
        open: number;
        high: number;
        low: number;
        close: number;
    } | null>(null);

    useEffect(() => {
        const el = containerRef.current;
        if (!el) return;
        el.innerHTML = '';

        const chart = createChart(el, {
            width: el.clientWidth || 320,
            height: el.clientHeight || 210,
            layout: {
                background: { type: ColorType.Solid, color: '#111622' },
                textColor: '#848E9C',
                fontSize: 10,
            },
            grid: {
                vertLines: { color: 'rgba(43, 49, 57, 0.35)' },
                horzLines: { color: 'rgba(43, 49, 57, 0.35)' },
            },
            crosshair: {
                mode: CrosshairMode.Normal,
                vertLine: { color: '#64748B', width: 1, style: 3, labelBackgroundColor: '#1E293B' },
                horzLine: { color: '#64748B', width: 1, style: 3, labelBackgroundColor: '#1E293B' },
            },
            timeScale: {
                borderColor: '#1E293B',
                timeVisible: true,
                secondsVisible: false,
            },
            rightPriceScale: {
                borderColor: '#1E293B',
                autoScale: true,
            },
        });

        const candleSeries = chart.addSeries(CandlestickSeries, {
            upColor: '#0ECB81',
            downColor: '#F6465D',
            borderVisible: false,
            wickUpColor: '#0ECB81',
            wickDownColor: '#F6465D',
        });

        const volumeSeries = chart.addSeries(HistogramSeries, {
            color: '#26a69a',
            priceFormat: { type: 'volume' },
            priceScaleId: 'volume',
        });
        chart.priceScale('volume').applyOptions({
            scaleMargins: { top: 0.82, bottom: 0 },
        });

        const ema10 = chart.addSeries(LineSeries, { color: '#FACC15', lineWidth: 1, priceLineVisible: false });
        const ema20 = chart.addSeries(LineSeries, { color: '#A855F7', lineWidth: 1, priceLineVisible: false });
        const ema30 = chart.addSeries(LineSeries, { color: '#3B82F6', lineWidth: 1, priceLineVisible: false });
        const ema40 = chart.addSeries(LineSeries, { color: '#F97316', lineWidth: 1, priceLineVisible: false });

        chartRef.current = chart;
        candleRef.current = candleSeries;
        volRef.current = volumeSeries;
        ema10Ref.current = ema10;
        ema20Ref.current = ema20;
        ema30Ref.current = ema30;
        ema40Ref.current = ema40;

        chart.subscribeCrosshairMove((param) => {
            if (!param || !param.time || !param.seriesData) {
                setHoverOhlc(null);
                return;
            }
            const c = param.seriesData.get(candleSeries) as any;
            if (c) {
                setHoverOhlc({ open: c.open, high: c.high, low: c.low, close: c.close });
            }
        });

        const ro = new ResizeObserver((entries) => {
            if (entries.length > 0 && chartRef.current) {
                const { width, height } = entries[0].contentRect;
                if (width > 20 && height > 20) {
                    chartRef.current.applyOptions({ width, height });
                    chartRef.current.timeScale().fitContent();
                }
            }
        });
        ro.observe(el);

        return () => {
            ro.disconnect();
            chart.remove();
            chartRef.current = null;
            candleRef.current = null;
            volRef.current = null;
            ema10Ref.current = null;
            ema20Ref.current = null;
            ema30Ref.current = null;
            ema40Ref.current = null;
        };
    }, []);

    useEffect(() => {
        if (!candleRef.current || !volRef.current || bars.length === 0) return;

        const sorted = [...bars].sort((a, b) => a.time - b.time);
        const seen = new Set<number>();
        const deduped: ParsedKlineBar[] = [];
        for (const k of sorted) {
            const sec = Math.floor(k.time / 1000);
            if (!Number.isFinite(sec) || sec <= 0 || seen.has(sec)) continue;
            seen.add(sec);
            deduped.push(k);
        }
        if (deduped.length === 0) return;

        const candles: CandlestickData<UTCTimestamp>[] = deduped.map((k) => ({
            time: Math.floor(k.time / 1000) as UTCTimestamp,
            open: k.open,
            high: k.high,
            low: k.low,
            close: k.close,
        }));
        const vols: HistogramData<UTCTimestamp>[] = deduped.map((k) => ({
            time: Math.floor(k.time / 1000) as UTCTimestamp,
            value: k.volume,
            color: k.close >= k.open ? 'rgba(14, 203, 129, 0.35)' : 'rgba(246, 70, 93, 0.35)',
        }));

        candleRef.current.setData(candles);
        volRef.current.setData(vols);

        const closes = deduped.map((k) => k.close);
        const buildEma = (period: number): LineData<UTCTimestamp>[] => {
            const vals = calculateEMA(closes, period);
            const out: LineData<UTCTimestamp>[] = [];
            if (vals.length > 0) {
                const startOffset = period - 1;
                vals.forEach((v, idx) => {
                    const bar = deduped[idx + startOffset];
                    if (bar && v !== undefined && Number.isFinite(v)) {
                        out.push({ time: Math.floor(bar.time / 1000) as UTCTimestamp, value: v });
                    }
                });
            } else if (closes.length > 0) {
                const fallback = calcEmaSeries(closes, period);
                deduped.forEach((bar, idx) => {
                    const v = fallback[idx];
                    if (v !== undefined && Number.isFinite(v)) {
                        out.push({ time: Math.floor(bar.time / 1000) as UTCTimestamp, value: v });
                    }
                });
            }
            return out;
        };

        ema10Ref.current?.setData(buildEma(10));
        ema20Ref.current?.setData(buildEma(20));
        ema30Ref.current?.setData(buildEma(30));
        ema40Ref.current?.setData(buildEma(40));

        chartRef.current?.timeScale().fitContent();
    }, [bars]);

    const latestBar = bars.length > 0 ? bars[bars.length - 1] : null;
    const shownBar = hoverOhlc || latestBar;

    return (
        <div className="relative w-full flex-1 min-h-[150px] bg-[#111622] overflow-hidden">
            {shownBar && (
                <div className="absolute top-1.5 left-2 z-10 pointer-events-none flex items-center gap-2 px-2 py-0.5 rounded bg-slate-950/75 text-[10px] font-mono tabular-nums text-slate-300">
                    <span>现:{formatPrice(shownBar.close)}</span>
                    <span className="text-emerald-400">高:{formatPrice(shownBar.high)}</span>
                    <span className="text-rose-400">低:{formatPrice(shownBar.low)}</span>
                </div>
            )}

            <div ref={containerRef} className="w-full h-full" />

            {loading && bars.length === 0 && (
                <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-[#111622]/90 text-slate-400 gap-1.5">
                    <Loader2 size={18} className="animate-spin text-cyan-400" />
                    <span className="text-[10px]">加载K线中...</span>
                </div>
            )}

            {!loading && error && bars.length === 0 && (
                <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-[#111622]/90 text-slate-400 gap-2 px-3 text-center">
                    <span className="text-[10px] text-amber-300">{error}</span>
                    <button
                        type="button"
                        onClick={onRetry}
                        className="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[10px] text-cyan-300 cursor-pointer"
                    >
                        重试加载
                    </button>
                </div>
            )}
        </div>
    );
};

export const FoldedBatchKlineModal: React.FC<FoldedBatchKlineModalProps> = ({
    isOpen,
    scopeId,
    scopeLabel,
    items,
    onClose,
    onOpenSingleChart,
    onPushToList2,
    onMoveToZone,
    onRemoveFromZone,
}) => {
    const [timeframe, setTimeframe] = useState<(typeof TIMEFRAME_OPTIONS)[number]>('1h');

    const [pageSize, setPageSize] = useState<number>(() =>
        loadStoredInt(PAGE_SIZE_STORAGE_KEY, MIN_PAGE_SIZE, MAX_PAGE_SIZE, DEFAULT_PAGE_SIZE)
    );
    const [pageSizeInput, setPageSizeInput] = useState<string>(() =>
        String(loadStoredInt(PAGE_SIZE_STORAGE_KEY, MIN_PAGE_SIZE, MAX_PAGE_SIZE, DEFAULT_PAGE_SIZE))
    );

    const [autoFlipSeconds, setAutoFlipSeconds] = useState<number>(() =>
        loadStoredInt(
            AUTO_FLIP_STORAGE_KEY,
            MIN_AUTO_FLIP_SECONDS,
            MAX_AUTO_FLIP_SECONDS,
            DEFAULT_AUTO_FLIP_SECONDS
        )
    );
    const [autoFlipInput, setAutoFlipInput] = useState<string>(() =>
        String(
            loadStoredInt(
                AUTO_FLIP_STORAGE_KEY,
                MIN_AUTO_FLIP_SECONDS,
                MAX_AUTO_FLIP_SECONDS,
                DEFAULT_AUTO_FLIP_SECONDS
            )
        )
    );
    const [isAutoFlipPaused, setIsAutoFlipPaused] = useState(false);

    const scopeKey = isOpen ? (scopeId || scopeLabel) : '__closed__';
    const [pagerState, setPagerState] = useState<{
        scopeKey: string;
        page: number;
        sec: number;
    }>(() => ({
        scopeKey: '__closed__',
        page: 1,
        sec: loadStoredInt(
            AUTO_FLIP_STORAGE_KEY,
            MIN_AUTO_FLIP_SECONDS,
            MAX_AUTO_FLIP_SECONDS,
            DEFAULT_AUTO_FLIP_SECONDS
        ),
    }));

    const [refreshNonce, setRefreshNonce] = useState(0);
    const lastConsumedRefreshNonceRef = useRef(0);
    const [klinesMap, setKlinesMap] = useState<Record<string, ParsedKlineBar[]>>({});
    const [loadingMap, setLoadingMap] = useState<Record<string, boolean>>({});
    const [errorMap, setErrorMap] = useState<Record<string, string | null>>({});

    const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
    const effectivePage =
        pagerState.scopeKey === scopeKey
            ? Math.max(1, Math.min(pagerState.page, totalPages))
            : 1;
    const effectiveCountdown =
        pagerState.scopeKey === scopeKey
            ? Math.max(1, Math.min(pagerState.sec, autoFlipSeconds || 1))
            : autoFlipSeconds;

    const goToPage = useCallback(
        (nextPage: number) => {
            const clamped = Math.max(1, Math.min(totalPages, nextPage));
            setPagerState({
                scopeKey,
                page: clamped,
                sec: autoFlipSeconds,
            });
        },
        [scopeKey, totalPages, autoFlipSeconds]
    );

    const handlePageSizeInputChange = (raw: string) => {
        setPageSizeInput(raw);
        if (raw.trim() === '') return;
        const parsed = parseInt(raw, 10);
        if (!Number.isFinite(parsed)) return;
        const clamped = clampInt(parsed, MIN_PAGE_SIZE, MAX_PAGE_SIZE, pageSize);
        setPageSize(clamped);
        saveStoredInt(PAGE_SIZE_STORAGE_KEY, clamped);
        setPagerState({
            scopeKey,
            page: 1,
            sec: autoFlipSeconds,
        });
    };

    const handlePageSizeBlur = () => {
        const parsed = parseInt(pageSizeInput, 10);
        const clamped = clampInt(parsed, MIN_PAGE_SIZE, MAX_PAGE_SIZE, pageSize);
        setPageSize(clamped);
        setPageSizeInput(String(clamped));
        saveStoredInt(PAGE_SIZE_STORAGE_KEY, clamped);
    };

    const handleAutoFlipInputChange = (raw: string) => {
        setAutoFlipInput(raw);
        if (raw.trim() === '') return;
        const parsed = parseInt(raw, 10);
        if (!Number.isFinite(parsed)) return;
        const clamped = clampInt(parsed, MIN_AUTO_FLIP_SECONDS, MAX_AUTO_FLIP_SECONDS, autoFlipSeconds);
        setAutoFlipSeconds(clamped);
        saveStoredInt(AUTO_FLIP_STORAGE_KEY, clamped);
        setPagerState((prev) => ({
            scopeKey,
            page: prev.scopeKey === scopeKey ? Math.max(1, Math.min(prev.page, totalPages)) : 1,
            sec: clamped,
        }));
    };

    const handleAutoFlipBlur = () => {
        const parsed = parseInt(autoFlipInput, 10);
        const clamped = clampInt(parsed, MIN_AUTO_FLIP_SECONDS, MAX_AUTO_FLIP_SECONDS, autoFlipSeconds);
        setAutoFlipSeconds(clamped);
        setAutoFlipInput(String(clamped));
        saveStoredInt(AUTO_FLIP_STORAGE_KEY, clamped);
    };

    // 自动翻页定时器
    useEffect(() => {
        if (!isOpen || autoFlipSeconds <= 0 || isAutoFlipPaused || totalPages <= 1) return;
        const timer = window.setInterval(() => {
            setPagerState((prev) => {
                const curPage =
                    prev.scopeKey === scopeKey
                        ? Math.max(1, Math.min(prev.page, totalPages))
                        : 1;
                const curSec =
                    prev.scopeKey === scopeKey
                        ? Math.min(prev.sec, autoFlipSeconds)
                        : autoFlipSeconds;
                if (curSec <= 1) {
                    const nextPage = curPage >= totalPages ? 1 : curPage + 1;
                    return { scopeKey, page: nextPage, sec: autoFlipSeconds };
                }
                return { scopeKey, page: curPage, sec: curSec - 1 };
            });
        }, 1000);
        return () => window.clearInterval(timer);
    }, [isOpen, autoFlipSeconds, isAutoFlipPaused, totalPages, scopeKey]);

    useEffect(() => {
        if (!isOpen) return;
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') onClose();
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [isOpen, onClose]);

    const pageStart = (effectivePage - 1) * pageSize;
    const visibleItems = useMemo(
        () => items.slice(pageStart, pageStart + pageSize),
        [items, pageStart, pageSize]
    );
    const visibleSymbolsKey = useMemo(
        () => visibleItems.map((it) => normalizeFoldedSymbol(it.entry.symbol)).join(','),
        [visibleItems]
    );

    const fetchSingleSymbolKlines = useCallback(
        async (symbol: string, tf: string, forceNetwork = false): Promise<ParsedKlineBar[] | null> => {
            const norm = normalizeFoldedSymbol(symbol);
            if (!norm) return null;

            if (!forceNetwork) {
                const cachedShortlist = klineDailyStore.getShortlistKlineSync(norm, tf, 60);
                if (Array.isArray(cachedShortlist) && cachedShortlist.length >= 60) {
                    const parsed = normalizeKlines(cachedShortlist).slice(-150);
                    if (parsed.length >= 60) return parsed;
                }
                if (tf === '1d') {
                    const cachedDaily = klineDailyStore.getCachedKlinesSync(norm, 60);
                    if (Array.isArray(cachedDaily) && cachedDaily.length >= 60) {
                        return normalizeKlines(cachedDaily).slice(-150);
                    }
                }
            }

            const limiter = binanceRateLimiter.getStatus();
            if (limiter.isFrozen || limiter.isHighWeight) {
                throw new Error('触发币安限频保护，请稍后重试');
            }

            const url = `https://fapi.binance.com/fapi/v1/klines?symbol=${norm}&interval=${tf}&limit=150&isScanner=true`;
            const res = await fetchWithFallback(
                url,
                { timeout: 9000 },
                (d) => Array.isArray(d) && d.length > 0
            );
            const raw = await res.json();
            if (!Array.isArray(raw) || raw.length === 0) {
                throw new Error('暂无K线数据');
            }
            if (tf === '1d') {
                klineDailyStore.saveKlines(norm, raw, 150);
            } else {
                klineDailyStore.saveShortlistMultiTfKlines(norm, tf, raw);
            }
            return normalizeKlines(raw).slice(-150);
        },
        []
    );

    // 并发受限分段加载（3 个一批 + 120ms 间隔），避免限频或主线程卡顿
    useEffect(() => {
        if (!isOpen || !visibleSymbolsKey) return;
        let cancelled = false;
        const symbols = visibleSymbolsKey.split(',').filter(Boolean);
        if (symbols.length === 0) return;

        const forceRefreshNow = refreshNonce !== lastConsumedRefreshNonceRef.current;
        if (forceRefreshNow) {
            lastConsumedRefreshNonceRef.current = refreshNonce;
        }

        const loadBatch = async () => {
            const initLoading: Record<string, boolean> = {};
            const initBars: Record<string, ParsedKlineBar[]> = {};
            const toFetch: string[] = [];

            for (const sym of symbols) {
                const key = `${sym}_${timeframe}`;
                if (!forceRefreshNow) {
                    const cachedShortlist = klineDailyStore.getShortlistKlineSync(sym, timeframe, 60);
                    const cachedDaily = timeframe === '1d' ? klineDailyStore.getCachedKlinesSync(sym, 60) : null;
                    const cached = cachedShortlist || cachedDaily;
                    if (Array.isArray(cached) && cached.length >= 60) {
                        initBars[key] = normalizeKlines(cached).slice(-150);
                        continue;
                    }
                }
                initLoading[key] = true;
                toFetch.push(sym);
            }

            if (Object.keys(initBars).length > 0) {
                setKlinesMap((prev) => ({ ...prev, ...initBars }));
            }
            if (toFetch.length === 0) return;

            setLoadingMap((prev) => ({ ...prev, ...initLoading }));
            setErrorMap((prev) => {
                const next = { ...prev };
                toFetch.forEach((s) => {
                    next[`${s}_${timeframe}`] = null;
                });
                return next;
            });

            const BATCH_SIZE = 3;
            for (let i = 0; i < toFetch.length; i += BATCH_SIZE) {
                if (cancelled) break;
                const chunk = toFetch.slice(i, i + BATCH_SIZE);
                await Promise.all(
                    chunk.map(async (sym) => {
                        const key = `${sym}_${timeframe}`;
                        try {
                            const bars = await fetchSingleSymbolKlines(sym, timeframe, forceRefreshNow);
                            if (cancelled) return;
                            if (bars && bars.length > 0) {
                                setKlinesMap((prev) => ({ ...prev, [key]: bars }));
                            }
                        } catch (err: any) {
                            if (cancelled) return;
                            setErrorMap((prev) => ({
                                ...prev,
                                [key]: err?.message || 'K线获取失败',
                            }));
                        } finally {
                            if (!cancelled) {
                                setLoadingMap((prev) => ({ ...prev, [key]: false }));
                            }
                        }
                    })
                );
                if (i + BATCH_SIZE < toFetch.length && !cancelled) {
                    await new Promise((r) => setTimeout(r, 120));
                }
            }
        };

        loadBatch();
        return () => {
            cancelled = true;
        };
    }, [isOpen, timeframe, visibleSymbolsKey, refreshNonce, fetchSingleSymbolKlines]);

    const handleRetryCard = useCallback(
        async (symbol: string) => {
            const norm = normalizeFoldedSymbol(symbol);
            const key = `${norm}_${timeframe}`;
            setLoadingMap((prev) => ({ ...prev, [key]: true }));
            setErrorMap((prev) => ({ ...prev, [key]: null }));
            try {
                const bars = await fetchSingleSymbolKlines(norm, timeframe, true);
                if (bars && bars.length > 0) {
                    setKlinesMap((prev) => ({ ...prev, [key]: bars }));
                }
            } catch (err: any) {
                setErrorMap((prev) => ({ ...prev, [key]: err?.message || '重试失败' }));
            } finally {
                setLoadingMap((prev) => ({ ...prev, [key]: false }));
            }
        },
        [timeframe, fetchSingleSymbolKlines]
    );

    if (!isOpen) return null;

    const displayCount = visibleItems.length;
    const gridLayoutClass =
        displayCount <= 1
            ? 'grid-cols-1 grid-rows-1 h-full'
            : displayCount === 2
              ? 'grid-cols-1 md:grid-cols-2 grid-rows-2 md:grid-rows-1 h-full'
              : displayCount === 3
                ? 'grid-cols-1 md:grid-cols-3 md:grid-rows-1 md:h-full min-h-full auto-rows-[minmax(240px,1fr)]'
                : displayCount === 4
                  ? 'grid-cols-1 md:grid-cols-2 md:grid-rows-2 md:h-full min-h-full auto-rows-[minmax(240px,1fr)]'
                  : displayCount <= 6
                    ? 'grid-cols-1 md:grid-cols-2 xl:grid-cols-3 xl:grid-rows-2 xl:h-full min-h-full auto-rows-[minmax(220px,1fr)]'
                    : displayCount <= 8
                      ? 'grid-cols-1 md:grid-cols-2 xl:grid-cols-4 xl:grid-rows-2 xl:h-full min-h-full auto-rows-[minmax(210px,1fr)]'
                      : displayCount === 9
                        ? 'grid-cols-1 md:grid-cols-3 xl:grid-cols-3 xl:grid-rows-3 xl:h-full min-h-full auto-rows-[minmax(200px,1fr)]'
                        : displayCount <= 12
                          ? 'grid-cols-1 md:grid-cols-2 xl:grid-cols-4 xl:grid-rows-3 xl:h-full min-h-full auto-rows-[minmax(195px,1fr)]'
                          : displayCount <= 16
                            ? 'grid-cols-1 md:grid-cols-2 xl:grid-cols-4 xl:grid-rows-4 xl:h-full min-h-full auto-rows-[minmax(185px,1fr)]'
                            : 'grid-cols-1 md:grid-cols-2 xl:grid-cols-4 2xl:grid-cols-6 2xl:grid-rows-4 2xl:h-full min-h-full auto-rows-[minmax(180px,1fr)]';

    return createPortal(
        <div
            className="fixed inset-0 z-[1100] flex items-center justify-center bg-black/90 backdrop-blur-md p-1.5 sm:p-2"
            onClick={onClose}
        >
            <div
                className="w-full h-full bg-[#0B0E14] border border-slate-700/70 rounded-xl shadow-2xl flex flex-col overflow-hidden"
                onClick={(e) => e.stopPropagation()}
            >
                {/* 顶部控制栏 */}
                <div className="px-4 py-2.5 bg-[#141923] border-b border-slate-800 flex flex-wrap items-center justify-between gap-2.5 shrink-0">
                    <div className="flex flex-wrap items-center gap-2.5">
                        <div className="p-1.5 rounded-lg bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 shrink-0">
                            <Layers size={16} />
                        </div>
                        <div className="flex items-center gap-2 flex-wrap">
                            <h2 className="text-sm font-bold text-white whitespace-nowrap">
                                批量放大看 K 线 · {scopeLabel}
                            </h2>
                            <span className="px-2 py-0.5 rounded bg-slate-900 border border-slate-700 text-[11px] font-mono tabular-nums text-cyan-300 whitespace-nowrap">
                                共 {items.length} 个 · 本页展示 {visibleItems.length} 个
                            </span>
                            {totalPages > 1 && (
                                <span
                                    className="px-2 py-0.5 rounded bg-amber-950/50 border border-amber-500/35 text-[10.5px] font-bold text-amber-200 whitespace-nowrap"
                                    title={`共 ${items.length} 个币种，当前按每页 ${pageSize} 个分批加载，避免同时拉取过多 K 线引发卡顿或限频`}
                                >
                                    超出 {pageSize} 个已分页防限频
                                </span>
                            )}
                            {pageSize > 12 && (
                                <span
                                    className="px-1.5 py-0.5 rounded bg-rose-950/50 border border-rose-500/35 text-[10px] text-rose-300 whitespace-nowrap"
                                    title="单页超过 12 个会增加瞬时 K 线请求量，建议保持 6~12 个"
                                >
                                    建议 ≤12 防限频
                                </span>
                            )}

                            {/* 每页显示个数设置 */}
                            <label
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-slate-950 border border-slate-700/80 text-[11px]"
                                title={`设置每页显示币种个数 (${MIN_PAGE_SIZE} ~ ${MAX_PAGE_SIZE})`}
                            >
                                <span className="text-slate-400 whitespace-nowrap">每页显示</span>
                                <input
                                    type="number"
                                    min={MIN_PAGE_SIZE}
                                    max={MAX_PAGE_SIZE}
                                    step={1}
                                    value={pageSizeInput}
                                    onChange={(e) => handlePageSizeInputChange(e.target.value)}
                                    onBlur={handlePageSizeBlur}
                                    className="w-11 bg-slate-900 border border-slate-700 rounded px-1 py-0.5 text-center font-mono tabular-nums text-cyan-300 font-bold outline-none focus:border-cyan-400"
                                />
                                <span className="text-slate-400 whitespace-nowrap">个</span>
                            </label>

                            {/* 每页自动切换停留时间（秒）设置 */}
                            <div
                                className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-lg bg-slate-950 border border-slate-700/80 text-[11px]"
                                title={`设置每页自动切换停留时间（0 ~ ${MAX_AUTO_FLIP_SECONDS} 秒，设为 0 关闭自动翻页）`}
                            >
                                <Timer
                                    size={12}
                                    className={
                                        autoFlipSeconds > 0 && !isAutoFlipPaused && totalPages > 1
                                            ? 'text-emerald-400 shrink-0'
                                            : 'text-slate-500 shrink-0'
                                    }
                                />
                                <span className="text-slate-400 whitespace-nowrap">自动切换停留</span>
                                <input
                                    type="number"
                                    min={MIN_AUTO_FLIP_SECONDS}
                                    max={MAX_AUTO_FLIP_SECONDS}
                                    step={1}
                                    value={autoFlipInput}
                                    onChange={(e) => handleAutoFlipInputChange(e.target.value)}
                                    onBlur={handleAutoFlipBlur}
                                    className="w-12 bg-slate-900 border border-slate-700 rounded px-1 py-0.5 text-center font-mono tabular-nums text-emerald-300 font-bold outline-none focus:border-emerald-400"
                                />
                                <span className="text-slate-400 whitespace-nowrap">秒</span>

                                {autoFlipSeconds <= 0 ? (
                                    <span className="text-[10px] text-slate-500 whitespace-nowrap">(已关)</span>
                                ) : totalPages > 1 ? (
                                    <>
                                        <span className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700/70 font-mono tabular-nums text-[10px] text-emerald-300 whitespace-nowrap">
                                            {isAutoFlipPaused ? '已暂停' : `${effectiveCountdown}s`}
                                        </span>
                                        <button
                                            type="button"
                                            onClick={() => setIsAutoFlipPaused((p) => !p)}
                                            className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-slate-900 hover:bg-slate-800 border border-slate-700 text-[10px] font-bold text-slate-200 cursor-pointer whitespace-nowrap"
                                            title={isAutoFlipPaused ? '继续自动翻页' : '暂停自动翻页'}
                                        >
                                            {isAutoFlipPaused ? <Play size={10} /> : <Pause size={10} />}
                                            <span>{isAutoFlipPaused ? '继续' : '暂停'}</span>
                                        </button>
                                    </>
                                ) : (
                                    <span className="text-[10px] text-slate-500 whitespace-nowrap">(仅1页)</span>
                                )}
                            </div>
                        </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                        {/* 周期切换 */}
                        <div className="flex items-center bg-slate-950 p-0.5 rounded-lg border border-slate-700/80">
                            <span className="text-[10px] text-slate-400 px-1.5 font-bold">周期</span>
                            {TIMEFRAME_OPTIONS.map((tf) => (
                                <button
                                    key={tf}
                                    type="button"
                                    onClick={() => setTimeframe(tf)}
                                    className={`px-2 py-1 rounded text-[11px] font-mono font-bold transition-colors cursor-pointer ${
                                        timeframe === tf
                                            ? 'bg-indigo-600 text-white'
                                            : 'text-slate-400 hover:text-white'
                                    }`}
                                >
                                    {tf}
                                </button>
                            ))}
                        </div>

                        {/* 分页切换 */}
                        {totalPages > 1 && (
                            <div className="flex items-center gap-1 bg-slate-950 px-1.5 py-0.5 rounded-lg border border-slate-700/80">
                                <button
                                    type="button"
                                    disabled={effectivePage <= 1}
                                    onClick={() => goToPage(effectivePage - 1)}
                                    className="p-1 rounded text-slate-300 hover:bg-slate-800 disabled:opacity-35 cursor-pointer"
                                    title="上一页"
                                >
                                    <ChevronLeft size={14} />
                                </button>
                                <span className="text-[11px] font-mono tabular-nums text-slate-200 px-1 whitespace-nowrap">
                                    {effectivePage} / {totalPages}
                                </span>
                                <button
                                    type="button"
                                    disabled={effectivePage >= totalPages}
                                    onClick={() => goToPage(effectivePage + 1)}
                                    className="p-1 rounded text-slate-300 hover:bg-slate-800 disabled:opacity-35 cursor-pointer"
                                    title="下一页"
                                >
                                    <ChevronRight size={14} />
                                </button>
                            </div>
                        )}

                        <button
                            type="button"
                            onClick={() => setRefreshNonce((n) => n + 1)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-xs font-bold text-cyan-300 cursor-pointer whitespace-nowrap"
                            title="重新拉取本页 K 线"
                        >
                            <RefreshCw size={12} />
                            <span>刷新本页</span>
                        </button>

                        <button
                            type="button"
                            onClick={onClose}
                            className="p-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-400 hover:text-white cursor-pointer"
                            title="关闭 (Esc)"
                        >
                            <X size={16} />
                        </button>
                    </div>
                </div>

                {/* 多 K 线网格主视图 */}
                <div className="flex-1 min-h-0 overflow-y-auto p-2 bg-[#0B0E14]">
                    {visibleItems.length === 0 ? (
                        <div className="h-full flex flex-col items-center justify-center text-slate-500 gap-2">
                            <span className="text-sm font-bold text-slate-400">当前分类 / 筛选条件下暂无币种</span>
                            <span className="text-xs text-slate-500">可调整筛选条件或向该区投喂币种后再批量查看</span>
                        </div>
                    ) : (
                        <div className={`grid ${gridLayoutClass} gap-2.5`}>
                            {visibleItems.map(({ entry, metrics, isPushedToList2 }) => {
                                const norm = normalizeFoldedSymbol(entry.symbol);
                                const shortSym = stripUsdt(norm);
                                const meta = FOLDED_ZONE_META[entry.zone];
                                const key = `${norm}_${timeframe}`;
                                const bars = klinesMap[key] || [];
                                const isLoading = Boolean(loadingMap[key]);
                                const errMsg = errorMap[key] || null;
                                const extBadge = formatFoldedExtremeBadge(entry.zone, metrics);
                                const otherZones = ALL_ZONES.filter((z) => z !== entry.zone);

                                const zoneBadgeCls =
                                    entry.zone === 'BOTTOM'
                                        ? 'bg-emerald-950/70 border-emerald-500/40 text-emerald-300'
                                        : entry.zone === 'TOP'
                                          ? 'bg-rose-950/70 border-rose-500/40 text-rose-300'
                                          : 'bg-amber-950/70 border-amber-500/40 text-amber-300';

                                return (
                                    <div
                                        key={`${entry.zone}-${norm}`}
                                        className="min-w-0 min-h-0 h-full rounded-lg border border-slate-800 bg-[#121722] overflow-hidden flex flex-col shadow-lg"
                                    >
                                        {/* 卡片顶部：币种、24H 成交额、极值涨跌幅、所属折叠区 */}
                                        <div className="px-2.5 py-1.5 bg-[#171D2B] border-b border-slate-800 flex items-center justify-between gap-1.5 shrink-0">
                                            <div className="flex items-center gap-1.5 min-w-0">
                                                <button
                                                    type="button"
                                                    onClick={() => onOpenSingleChart?.(norm, timeframe)}
                                                    className="inline-flex items-center gap-1 font-mono font-black text-xs text-white hover:text-cyan-300 cursor-pointer truncate"
                                                    title="点击打开单币全屏分析"
                                                >
                                                    <span>{shortSym}</span>
                                                    <Maximize2 size={10} className="text-slate-500 shrink-0" />
                                                </button>
                                                <span
                                                    className={`px-1.5 py-0.5 rounded border text-[9.5px] font-bold whitespace-nowrap shrink-0 ${zoneBadgeCls}`}
                                                >
                                                    {meta.emoji} {meta.label}
                                                </span>
                                            </div>

                                            <div className="flex items-center gap-1 shrink-0 font-mono tabular-nums text-[10px]">
                                                <span
                                                    className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700/80 text-slate-200 font-bold"
                                                    title="24H 成交额"
                                                >
                                                    {metrics.volume24hM > 0
                                                        ? `${metrics.volume24hM >= 100 ? metrics.volume24hM.toFixed(0) : metrics.volume24hM.toFixed(1)}M`
                                                        : '--'}
                                                </span>
                                                <span
                                                    className={`px-1.5 py-0.5 rounded border font-bold ${extBadge.toneClass}`}
                                                    title={extBadge.title}
                                                >
                                                    {extBadge.text}
                                                </span>
                                            </div>
                                        </div>

                                        {/* Canvas K 线主图 */}
                                        <MiniKlineCanvas
                                            symbol={norm}
                                            timeframe={timeframe}
                                            bars={bars}
                                            loading={isLoading}
                                            error={errMsg}
                                            onRetry={() => handleRetryCard(norm)}
                                        />

                                        {/* 卡片底部快捷按钮：推入列表2、迁入其他区、移出本区 */}
                                        <div className="px-2 py-1.5 bg-[#151B28] border-t border-slate-800 flex flex-wrap items-center justify-between gap-1.5 text-[10.5px] shrink-0">
                                            <button
                                                type="button"
                                                onClick={() => onPushToList2(entry.zone, norm)}
                                                className={`inline-flex items-center gap-1 px-2 py-1 rounded border font-bold cursor-pointer transition-colors whitespace-nowrap ${
                                                    isPushedToList2
                                                        ? 'bg-indigo-600/35 border-indigo-400 text-indigo-200'
                                                        : 'bg-slate-900 hover:bg-indigo-950/70 border-slate-700 hover:border-indigo-500/60 text-indigo-300'
                                                }`}
                                                title={isPushedToList2 ? '已在列表 2 推送池，点击切换手动推送状态' : '立即手动推入列表 2'}
                                            >
                                                {isPushedToList2 ? <Check size={11} /> : <Send size={10} />}
                                                <span>{isPushedToList2 ? '已推列表2' : '推入列表2'}</span>
                                            </button>

                                            <div className="flex items-center gap-1 flex-wrap">
                                                {otherZones.map((tz) => {
                                                    const tMeta = FOLDED_ZONE_META[tz];
                                                    const btnCls =
                                                        tz === 'BOTTOM'
                                                            ? 'text-emerald-300 border-emerald-500/35 hover:bg-emerald-950/70'
                                                            : tz === 'TOP'
                                                              ? 'text-rose-300 border-rose-500/35 hover:bg-rose-950/70'
                                                              : 'text-amber-300 border-amber-500/35 hover:bg-amber-950/70';
                                                    return (
                                                        <button
                                                            key={tz}
                                                            type="button"
                                                            onClick={() => onMoveToZone(entry.zone, norm, tz)}
                                                            className={`px-1.5 py-1 rounded border bg-slate-900 font-bold cursor-pointer transition-colors whitespace-nowrap ${btnCls}`}
                                                            title={`迁入${tMeta.label}`}
                                                        >
                                                            →{tMeta.shortLabel}
                                                        </button>
                                                    );
                                                })}

                                                <button
                                                    type="button"
                                                    onClick={() => onRemoveFromZone(entry.zone, norm)}
                                                    className="inline-flex items-center gap-0.5 px-1.5 py-1 rounded border border-rose-500/35 bg-rose-950/40 hover:bg-rose-900/70 text-rose-300 font-bold cursor-pointer whitespace-nowrap"
                                                    title={`从${meta.label}移出本区`}
                                                >
                                                    <Trash2 size={10} />
                                                    <span>移出本区</span>
                                                </button>
                                            </div>
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </div>
            </div>
        </div>,
        document.body
    );
};

export default FoldedBatchKlineModal;
