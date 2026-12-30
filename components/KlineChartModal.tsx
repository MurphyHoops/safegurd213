
import React, { useEffect, useState, useRef, useMemo, useCallback } from 'react';
import { X, Loader2, Move, ZoomIn, ZoomOut, RefreshCw, AlertTriangle, WifiOff, Activity, ArrowRight, ArrowUp, ArrowDown, BarChart2, Ruler, Zap, Check, CheckCircle2, Clock, Layers } from 'lucide-react';
import { calculateEMA } from '../services/indicators';
import { fetchWithFallback } from '../services/apiService';
import { analyzeList2Crossing } from '../services/rules/list2_crossing'; // Import Rule Logic
import { List2Config, TriggerSourceType } from './Scanner/scannerTypes';
import { useOptionalBacktest } from '../modules/backtester/BacktestContext';
import { formatPrice, normalizeSymbol, formatToBinanceSymbol } from '../services/symbolUtils';
import { KLineSynthesizer } from '../services/klineSynthesizer';
import { binanceKlineWs, WsKlineUpdate } from '../services/binanceKlineWs';
import { klineDailyStore } from '../services/klineDailyStore';
import { klineMultiTfStore, timeframeToMs } from '../services/klineMultiTfStore';
import { positionKlineStore } from '../services/positionKlineStore';
import { priceRegistry } from '../services/priceRegistry';
import { fetchVolume8amBatch, getVolume8am, isCurrentTradingDay } from '../services/volume8amService';
import { BinanceTradingViewChart } from './BinanceTradingViewChart';
import { LightweightKlineChart } from './LightweightKlineChart';
import { TriggerSourceBadges } from './TriggerSourceBadges';
import {
  mergeTriggerSources,
  normalizeTriggerSources,
  resolveTriggerSourcesFromGroupedResult,
} from '../services/triggerSourceUtils';

interface Signal {
    time: number;
    type: 'LONG' | 'SHORT';
}

interface ComputedSignal extends Signal {
    signalIdx?: number;
    midPrice?: number;
    breakthroughPrice?: number;
    breakoutThreshold?: number;
    midlineThreshold?: number;
    ampVal?: number;
    volRatioVal?: number;
    bodyRatioVal?: number;
    drop300?: number;
    rise300?: number;
    openRiseFromMin?: number;
    openDropFromMax?: number;
}

interface ExtraLine {
    price: number;
    label: string;
    color: string;
    style?: 'solid' | 'dashed';
}

interface Props {
  symbol: string;
  initialTimeframe?: string;
  signals?: Signal[]; 
  direction?: 'LONG' | 'SHORT' | string;
  side?: 'LONG' | 'SHORT' | string;
  entryPrice?: number; 
  entryTime?: number; 
  signalCandle?: {
    high: number;
    low: number;
    close: number;
    open: number;
    amplitude?: number;
    time?: number;
  };
  currentPrice?: number; // New prop for accurate simulation target
  scanWindow?: number; 
  list2Config?: List2Config; 
  list4Config?: any;
  highlightTime?: number; // Time to highlight (Vertical Line)
  extraLines?: ExtraLine[]; // New: Dynamic visual lines (Trigger/Defense)
  directMode?: boolean; // Added directMode for fast fetching
  limit?: number; // Added dynamic limit
  disablePortal?: boolean; // Allow embedding in parents
  highlightTf?: string; // Timeframe to highlight (Brightened)
  showAuditLines?: boolean; // New: Only show "Audit" specific markers (List 4/5)
  tradeLogs?: TradeLog[]; // Added tradeLogs prop
  appearedTime?: number; // Time the signal appeared
  disappearedTime?: number; // Time the signal disappeared
  source?: 'list1' | 'list2' | 'list2_prewait' | 'list3' | 'list4' | 'list5' | 'positions' | 'tradelogs' | string;
  isPreWait?: boolean;
  triggerSources?: TriggerSourceType[];
  viewMode?: 'SIGNAL' | 'TRADE';
  onClose: () => void;
  onTimeframeChange?: (timeframe: string) => void;
  lookbackDays?: number;
  sidewaysDays?: number;
  hasPrev?: boolean;
  hasNext?: boolean;
  currentIndexLabel?: string;
  onPrev?: () => void;
  onNext?: () => void;
  symbolList?: string[];
  symbolIndex?: number;
  onSymbolChange?: (symbol: string, tf?: string) => void;
  executeTradeSafe?: (symbol: string, side: any, price: number, reason: string, signalTf?: string, signalCandle?: any, entryEmas?: any) => boolean;
  tradeLogDefaults?: TradeLogChartDefaults;
  onQuickOpenFromTradeLog?: (symbol: string, side: PositionSide, qty: number, price: number, amountUsdt?: number) => Promise<void> | void;
  onEmaSnapshot?: (snapshot: { symbol: string; timeframe: string; ema10: number | null; ema20: number | null; ema30: number | null; ema40: number | null; close: number; time: number } | null) => void;
}

interface KlineData {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  quoteVolume?: number;
}

const formatCompactUsdt = (val: number | null | undefined): string => {
    if (val === null || val === undefined || !Number.isFinite(val) || val <= 0) return '--';
    if (val >= 1e9) return `$${(val / 1e9).toFixed(2)}B`;
    if (val >= 1e6) return `$${(val / 1e6).toFixed(2)}M`;
    if (val >= 1e3) return `$${(val / 1e3).toFixed(1)}K`;
    return `$${val.toFixed(0)}`;
};

const formatSignedPct = (val: number | null | undefined, digits = 2): string => {
    if (val === null || val === undefined || !Number.isFinite(val)) return '--';
    if (Math.abs(val) < 0.005) return `0.${'0'.repeat(digits)}%`;
    return `${val > 0 ? '+' : ''}${val.toFixed(digits)}%`;
};

const getBarQuoteVolume = (bar: KlineData | undefined): { value: number; estimated: boolean } => {
    if (!bar) return { value: 0, estimated: false };
    if (typeof bar.quoteVolume === 'number' && Number.isFinite(bar.quoteVolume) && bar.quoteVolume > 0) {
        return { value: bar.quoteVolume, estimated: false };
    }
    const est = (Number(bar.volume) || 0) * (Number(bar.close) || 0);
    if (Number.isFinite(est) && est > 0) {
        return { value: est, estimated: true };
    }
    return { value: 0, estimated: false };
};

const TIMEFRAMES = ['15s', '30s', '1m', '3m', '5m', '10m', '15m', '30m', '1h', '2h', '4h', '8h', '1d', '1w', '1M', '3M'];

const sanitizeTf = (tf: string): string => {
    if (!tf) return '15m';
    const match = tf.match(/(\d+[smhd])/i);
    if (match) {
        const clean = match[1].toLowerCase();
        if (TIMEFRAMES.includes(clean)) return clean;
    }
    return '15m';
};

// Binance Colors & Theme
const COLOR_UP = '#0ECB81'; // Green
const COLOR_DOWN = '#F6465D'; // Red
const COLOR_BG = '#161A25'; // Dark BG
const COLOR_GRID = '#2B3139'; // Grid Lines
const COLOR_TEXT = '#848E9C';
const COLOR_CROSSHAIR = '#FFFFFF';

const MIN_CANDLES_VISIBLE = 20;
const MAX_CANDLES_VISIBLE = 500; 

// Replicate Helper: Generate Mock Kline Data
const getTfMinutes = (tf: string) => {
    if (!tf) return 15;
    const unit = tf.slice(-1);
    const val = parseInt(tf);
    if (unit === 's') return val / 60;
    if (unit === 'm') return val;
    if (unit === 'h') return val * 60;
    if (unit === 'd') return val * 1440;
    if (unit === 'w') return val * 10080;
    if (unit === 'M') return val * 43200;
    return 15;
};

import { TradeLog, PositionSide, TradeLogChartDefaults } from '../types';
import { createPortal } from 'react-dom';

async function fetchKlinesViaWebSocket(safeSymbol: string, timeframe: string, limit: number, isFutures: boolean, delayMs: number = 0): Promise<{ data: any[][], source: string }> {
    if (delayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, delayMs));
    }
    if (typeof WebSocket === 'undefined') {
        throw new Error('WebSocket not supported in this environment');
    }
    return new Promise((resolve, reject) => {
        const primaryUrl = isFutures ? 'wss://ws-fapi.binance.com/ws-fapi/v1' : 'wss://ws-api.binance.com/ws-api/v3';
        const backupUrl = isFutures ? 'wss://ws-fapi.binance.me/ws-fapi/v1' : 'wss://ws-api.binance.me/ws-api/v3';
        
        let ws: WebSocket;
        let activeDomain = isFutures ? 'ws-fapi.binance.com' : 'ws-api.binance.com';
        
        try {
            ws = new WebSocket(primaryUrl);
        } catch (e) {
            try {
                activeDomain = isFutures ? 'ws-fapi.binance.me' : 'ws-api.binance.me';
                ws = new WebSocket(backupUrl);
            } catch (e2: any) {
                reject(e2);
                return;
            }
        }

        const reqId = "ws_" + Math.random().toString(36).substring(2, 11);
        
        const timeoutId = setTimeout(() => {
            try { ws.close(); } catch(e){}
            reject(new Error(`WebSocket timeout (${activeDomain})`));
        }, 2500); // Strict 2.5s timeout for the WS request

        ws.onopen = () => {
            const payload = {
                id: reqId,
                method: "klines",
                params: {
                    symbol: safeSymbol,
                    interval: timeframe,
                    limit: limit
                }
            };
            try {
                ws.send(JSON.stringify(payload));
            } catch (e: any) {
                clearTimeout(timeoutId);
                try { ws.close(); } catch(err){}
                reject(e);
            }
        };

        ws.onmessage = (event) => {
            try {
                const response = JSON.parse(event.data);
                if (response.id === reqId) {
                    clearTimeout(timeoutId);
                    try { ws.close(); } catch(e){}
                    if (response.status === 200 && Array.isArray(response.result)) {
                        console.log(`[KlineWS] Winner via ${activeDomain}! Loaded ${response.result.length} klines.`);
                        resolve({ data: response.result, source: `WS-${isFutures ? 'Futures' : 'Spot'}` });
                    } else if (response.error) {
                        reject(new Error(`WS Error: ${response.error.message || 'Unknown error'}`));
                    } else {
                        reject(new Error('Invalid WS structure'));
                    }
                }
            } catch (e: any) {
                clearTimeout(timeoutId);
                try { ws.close(); } catch(err){}
                reject(e);
            }
        };

        ws.onerror = (err) => {
            clearTimeout(timeoutId);
            try { ws.close(); } catch(e){}
            reject(new Error(`WebSocket error on ${activeDomain}`));
        };

        ws.onclose = () => {
            clearTimeout(timeoutId);
            reject(new Error(`WebSocket closed on ${activeDomain}`));
        };
    });
}

async function fetchFirstValid(channels: Array<Promise<{ data: any[][], source: string }>>): Promise<{ data: any[][], source: string }> {
    return new Promise((resolve, reject) => {
        let rejectedCount = 0;
        let isResolved = false;
        const total = channels.length;
        if (total === 0) {
            reject(new Error("No channels provided"));
            return;
        }
        channels.forEach((p) => {
            p.then((res) => {
                if (!isResolved && res && Array.isArray(res.data) && res.data.length > 0) {
                    isResolved = true;
                    resolve(res);
                } else {
                    rejectedCount++;
                    if (rejectedCount >= total && !isResolved) {
                        reject(new Error("All channels returned invalid or empty data"));
                    }
                }
            }).catch(() => {
                rejectedCount++;
                if (rejectedCount >= total && !isResolved) {
                    reject(new Error("All racing channels failed"));
                }
            });
        });
    });
}

async function raceFetchKlines(safeSymbol: string, timeframe: string, limit: number): Promise<{ data: any[][], source: string }> {
    // 15s and 30s synthesized seconds klines
    if ((timeframe === '15s' || timeframe === '30s') && !/[\u4e00-\u9fa5]/.test(safeSymbol)) {
        const targetMin = timeframe === '15s' ? 0.25 : 0.5;
        const spot1sUrl = `https://api.binance.com/api/v3/klines?symbol=${safeSymbol}&interval=1s&limit=1000`;
        try {
            const res = await fetchWithFallback(spot1sUrl, { priority: 'HIGH', timeout: 5000 });
            if (res.ok) {
                const raw = await res.json();
                if (Array.isArray(raw) && raw.length > 0) {
                    const secKlines = raw.map((k: any) => ({
                        time: Number(k[0]),
                        open: parseFloat(k[1]),
                        high: parseFloat(k[2]),
                        low: parseFloat(k[3]),
                        close: parseFloat(k[4]),
                        volume: parseFloat(k[5]),
                    }));
                    const synthesized = KLineSynthesizer.synthesize(secKlines, targetMin);
                    if (synthesized.length > 0) {
                        return {
                            data: synthesized.map(k => [k.time, k.open, k.high, k.low, k.close, k.volume]),
                            source: 'Spot-1s-Synthesized'
                        };
                    }
                }
            }
        } catch (e) {
            console.warn("[KlineRace] 1s synthesis fetch failed, continuing to standard kline race", e);
        }
    }

    // 10m synthesized from 5m klines
    if (timeframe === '10m' && !/[\u4e00-\u9fa5]/.test(safeSymbol)) {
        try {
            const res5m = await raceFetchKlines(safeSymbol, '5m', Math.min(1000, limit * 2));
            if (res5m && res5m.data && res5m.data.length > 0) {
                const klines5m = res5m.data.map((k: any) => ({
                    time: Number(k[0]),
                    open: parseFloat(k[1]),
                    high: parseFloat(k[2]),
                    low: parseFloat(k[3]),
                    close: parseFloat(k[4]),
                    volume: parseFloat(k[5]),
                }));
                const synthesized = KLineSynthesizer.synthesize(klines5m, 10);
                if (synthesized.length > 0) {
                    return {
                        data: synthesized.map(k => [k.time, k.open, k.high, k.low, k.close, k.volume]),
                        source: `${res5m.source}-Synth10m`
                    };
                }
            }
        } catch (e) {
            console.warn("[KlineRace] 10m synthesis fetch failed", e);
        }
    }

    const cleanBase = safeSymbol.toUpperCase().replace(/^1000/, '').replace(/USDT$/, '');
    const scaleMemeSymbols = ['PEPE', 'SHIB', 'BONK', 'FLOKI', 'LUNC', 'SATS', 'RATS', 'XEC', 'BABYDOGE', 'CATI', 'CAT'];
    const isMeme = scaleMemeSymbols.includes(cleanBase);
    const futuresSymbol = isMeme && !safeSymbol.startsWith('1000') ? `1000${cleanBase}USDT` : safeSymbol;
    const spotSymbol = safeSymbol.startsWith('1000') ? `${cleanBase}USDT` : safeSymbol;

    const futuresUrl = `https://fapi.binance.com/fapi/v1/klines?symbol=${futuresSymbol}&interval=${timeframe}&limit=${limit}`;
    const spotUrl = `https://api.binance.com/api/v3/klines?symbol=${spotSymbol}&interval=${timeframe}&limit=${limit}`;

    const fetchWithTimeout = async (url: string, sourceName: string, timeout = 5000): Promise<{ data: any[][], source: string }> => {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeout);
        try {
            const res = await fetch(url, { signal: controller.signal });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            if (Array.isArray(data) && data.length > 0) {
                return { data, source: sourceName };
            }
            throw new Error('Empty data');
        } finally {
            clearTimeout(timeoutId);
        }
    };

    const fetchViaFallbackService = async (url: string, sourceName: string): Promise<{ data: any[][], source: string }> => {
        const res = await fetchWithFallback(url, { priority: 'HIGH', timeout: 6000 });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (Array.isArray(data) && data.length > 0) {
            return { data, source: sourceName };
        }
        throw new Error('Empty data');
    };

    // Parallel multi-channel racing (Prioritize ultra-fast local backend proxy & direct REST endpoints)
    const raceChannels: Array<Promise<{ data: any[][], source: string }>> = [
        // 1. 本地高可用代理通道 (Futures) - 毫秒级直达后端
        fetchWithTimeout(`/api/proxy?url=${encodeURIComponent(futuresUrl)}&priority=high`, 'Local-Proxy-Futures', 5000),
        // 2. 本地高可用代理通道 (Spot)
        fetchWithTimeout(`/api/proxy?url=${encodeURIComponent(spotUrl)}&priority=high`, 'Local-Proxy-Spot', 5000),
        // 3. Fallback 智能轮询服务 (Futures)
        fetchViaFallbackService(futuresUrl, 'FallbackService-Futures'),
        // 4. Fallback 智能轮询服务 (Spot)
        fetchViaFallbackService(spotUrl, 'FallbackService-Spot'),
        // 5. Direct Futures WebSocket API
        fetchKlinesViaWebSocket(futuresSymbol, timeframe, limit, true, 3000),
        // 6. Direct Spot WebSocket API
        fetchKlinesViaWebSocket(spotSymbol, timeframe, limit, false, 3000)
    ];

    if (futuresSymbol !== safeSymbol) {
        raceChannels.push(
            fetchWithTimeout(`/api/proxy?url=${encodeURIComponent(`https://fapi.binance.com/fapi/v1/klines?symbol=${safeSymbol}&interval=${timeframe}&limit=${limit}`)}&priority=high`, 'Local-Proxy-RawFutures', 5000)
        );
    }

    try {
        const winner = await fetchFirstValid(raceChannels);
        return winner;
    } catch (raceErr) {
        console.warn("[KlineRace] All fast race channels failed, trying final fallback sequence...");
    }

    // Final fallback sequence
    try {
        const res = await fetchWithFallback(futuresUrl, { priority: 'HIGH', timeout: 8000 });
        const data = await res.json();
        if (Array.isArray(data) && data.length > 0) {
            return { data, source: 'Final-Fallback-Futures' };
        }
    } catch (e) {}

    try {
        const res = await fetchWithFallback(spotUrl, { priority: 'HIGH', timeout: 8000 });
        const data = await res.json();
        if (Array.isArray(data) && data.length > 0) {
            return { data, source: 'Final-Fallback-Spot' };
        }
    } catch (e) {}

    throw new Error(`无法获取 ${safeSymbol} 的 K 线数据，请检查网络连接或稍后重试`);
}

const KlineChartModal: React.FC<Props> = ({ 
  symbol: propSymbol, 
  initialTimeframe = '15m', 
  symbolList,
  symbolIndex,
  onSymbolChange,
  signals = [], 
  direction: propDirection, 
  side: propSide, 
  entryPrice, 
  entryTime, 
  signalCandle,
  currentPrice, 
  scanWindow = 9, 
  list2Config: propList2Config, 
  list4Config: propList4Config, 
  highlightTime, 
  extraLines, 
  directMode = false, 
  limit = 299, 
  disablePortal = false, 
  highlightTf, 
  showAuditLines = false, 
  tradeLogs = [], 
  appearedTime, 
  disappearedTime, 
  source, 
  isPreWait = false,
  triggerSources: propTriggerSources,
  viewMode, 
  onClose, 
  onTimeframeChange, 
  lookbackDays: propLookbackDays, 
  sidewaysDays: propSidewaysDays, 
  hasPrev, 
  hasNext, 
  currentIndexLabel, 
  onPrev, 
  onNext,
  executeTradeSafe,
  tradeLogDefaults,
  onQuickOpenFromTradeLog,
  onEmaSnapshot
}) => {
  const backtest = useOptionalBacktest();
  const [isQuickOpening, setIsQuickOpening] = useState(false);

  const isTradeLogSource = useMemo(() => {
    const s = String(source || '').toLowerCase();
    return s === 'tradelogs' || s === 'trade_logs' || s === 'trades' || s === 'history';
  }, [source]);

  const formatQuickQty = useCallback((qtyVal: number): string => {
    if (!Number.isFinite(qtyVal) || qtyVal <= 0) return '';
    if (qtyVal >= 1000) return qtyVal.toFixed(2);
    if (qtyVal >= 1) return qtyVal.toFixed(4);
    return Number(qtyVal.toPrecision(6)).toString();
  }, []);

  const resolvedTradeLogQuickDefaults = useMemo(() => {
    const rawDir = tradeLogDefaults?.defaultSide || propDirection || propSide || PositionSide.LONG;
    const defaultSide: PositionSide = String(rawDir).toUpperCase() === 'SHORT' || String(rawDir) === '空'
      ? PositionSide.SHORT
      : PositionSide.LONG;
    const defaultQty = (tradeLogDefaults?.defaultQty && tradeLogDefaults.defaultQty > 0)
      ? tradeLogDefaults.defaultQty
      : 0;
    const defaultAmountUsdt = (tradeLogDefaults?.defaultAmountUsdt && tradeLogDefaults.defaultAmountUsdt > 0)
      ? tradeLogDefaults.defaultAmountUsdt
      : 0;
    const closePrice = (tradeLogDefaults?.closePrice && tradeLogDefaults.closePrice > 0)
      ? tradeLogDefaults.closePrice
      : (entryPrice && entryPrice > 0 ? entryPrice : 0);
    return {
      defaultSide,
      defaultQty: defaultQty > 0 ? defaultQty : (closePrice > 0 && defaultAmountUsdt > 0 ? defaultAmountUsdt / closePrice : 0),
      defaultAmountUsdt,
      closePrice,
      isFromClosed: Boolean(tradeLogDefaults?.isFromClosed)
    };
  }, [tradeLogDefaults, propDirection, propSide, entryPrice]);

  const [showTradeLogQuickOpen, setShowTradeLogQuickOpen] = useState(false);
  const [tradeLogQuickSide, setTradeLogQuickSide] = useState<PositionSide>(resolvedTradeLogQuickDefaults.defaultSide);
  const [tradeLogQuickQtyStr, setTradeLogQuickQtyStr] = useState<string>(() => formatQuickQty(resolvedTradeLogQuickDefaults.defaultQty));
  const [tradeLogQuickUsdtStr, setTradeLogQuickUsdtStr] = useState<string>(() =>
    resolvedTradeLogQuickDefaults.defaultAmountUsdt > 0 ? resolvedTradeLogQuickDefaults.defaultAmountUsdt.toFixed(2) : ''
  );
  const [tradeLogQuickEditMode, setTradeLogQuickEditMode] = useState<'QTY' | 'USDT'>(
    resolvedTradeLogQuickDefaults.defaultQty > 0 ? 'QTY' : 'USDT'
  );
  const [tradeLogUserEdited, setTradeLogUserEdited] = useState(false);

  useEffect(() => {
    setTradeLogQuickSide(resolvedTradeLogQuickDefaults.defaultSide);
    setTradeLogQuickQtyStr(formatQuickQty(resolvedTradeLogQuickDefaults.defaultQty));
    setTradeLogQuickUsdtStr(
      resolvedTradeLogQuickDefaults.defaultAmountUsdt > 0
        ? resolvedTradeLogQuickDefaults.defaultAmountUsdt.toFixed(2)
        : ''
    );
    setTradeLogQuickEditMode(resolvedTradeLogQuickDefaults.defaultQty > 0 ? 'QTY' : 'USDT');
    setTradeLogUserEdited(false);
    setShowTradeLogQuickOpen(false);
  }, [propSymbol, resolvedTradeLogQuickDefaults, formatQuickQty]);

  // ⚡ 响应式当前活跃币种（支持在弹窗内无缝巡检切换）
  const [activeSymbol, setActiveSymbol] = useState(propSymbol);

  useEffect(() => {
    if (propSymbol && propSymbol !== activeSymbol) {
      setActiveSymbol(propSymbol);
    }
  }, [propSymbol]);

  const symbol = activeSymbol;
  const [timeframe, setTimeframe] = useState(() => sanitizeTf(initialTimeframe));

  // 从 props 或 localStorage 自动解析列表2配置，确保从当前持仓列表/列表5进入时也能完整计算与保留信号K线标记
  const list2Config = useMemo<List2Config>(() => {
    if (propList2Config) return propList2Config;
    try {
      const rawId = typeof window !== 'undefined' ? localStorage.getItem('SCANNER_SELECTED_STRATEGY_ID') : '';
      const cleanId = rawId ? (rawId.startsWith('"') ? JSON.parse(rawId) : rawId) : '';
      const savedL2 = (cleanId ? localStorage.getItem(`SCANNER_LIST2_CONFIG_${cleanId}`) : null) ||
                      localStorage.getItem('SCANNER_LIST2_CONFIG') ||
                      localStorage.getItem('SCANNER_LIST2_CONFIG_strat-1');
      if (savedL2) {
        const parsed = JSON.parse(savedL2);
        if (parsed && typeof parsed === 'object') return parsed;
      }
    } catch (e) {}
    return {
      timeframes: ['3m', '5m', '15m', '30m', '1h', '2h', '4h', '1d'],
      maxLag: 5,
      volMultiplier: 1.0,
      squeezeThreshold: 1.5,
      maxAmplitude: 25,
      minBodyRatio: 10,
      enableFlatFilter: false,
      flatLookback: 50,
      flatThreshold: 5,
      checkEma80Conflict: false,
      triggerMode: 'NEW',
      requireCrossing: true,
      requireCandleCross: false,
      requireMaCross: true,
      strictness: 'LOOSE'
    } as any;
  }, [propList2Config]);

  const serializedConfig = JSON.stringify(list2Config);

  // 🎯 方案 C：多周期巡检选中的周期列表 (支持多选并持久化保存用户习惯)
  const [inspectionTfs, setInspectionTfs] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem('SAVIOR_INSPECTION_TIMEFRAMES_V2');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          const valid = parsed.filter(t => TIMEFRAMES.includes(t));
          if (valid.length > 0) return valid;
        }
      }
    } catch (e) {}
    return ['15m', '1h', '4h', '1d'];
  });

  // 保存巡检周期偏好
  const updateInspectionTfs = useCallback((newTfs: string[]) => {
    const clean = newTfs.filter(t => TIMEFRAMES.includes(t));
    if (clean.length === 0) return;
    setInspectionTfs(clean);
    try {
      localStorage.setItem('SAVIOR_INSPECTION_TIMEFRAMES_V2', JSON.stringify(clean));
    } catch (e) {}
  }, []);

  // 切换单一周期的巡检选中状态
  const toggleInspectionTf = useCallback((tf: string) => {
    setInspectionTfs(prev => {
      let next: string[];
      if (prev.includes(tf)) {
        if (prev.length <= 1) return prev; // 至少保留一个周期
        next = prev.filter(t => t !== tf);
      } else {
        next = [...prev, tf].sort((a, b) => TIMEFRAMES.indexOf(a) - TIMEFRAMES.indexOf(b));
      }
      try {
        localStorage.setItem('SAVIOR_INSPECTION_TIMEFRAMES_V2', JSON.stringify(next));
      } catch (e) {}
      return next;
    });
  }, []);

  // 币种列表与当前下标
  const effectiveSymbolList = useMemo(() => {
    if (Array.isArray(symbolList) && symbolList.length > 0) {
      return symbolList;
    }
    return [activeSymbol];
  }, [symbolList, activeSymbol]);

  const currentSymIdx = useMemo(() => {
    const found = effectiveSymbolList.indexOf(activeSymbol);
    return found >= 0 ? found : (typeof symbolIndex === 'number' ? symbolIndex : 0);
  }, [effectiveSymbolList, activeSymbol, symbolIndex]);

  // 核心步进函数：下一个 (↓ / ArrowDown)
  const handleNextStep = useCallback(() => {
    if (inspectionTfs.length > 1) {
      const curIdx = inspectionTfs.indexOf(timeframe);
      if (curIdx >= 0 && curIdx < inspectionTfs.length - 1) {
        // 1. 同一币种，切换到下一个所选周期！
        const nextTf = inspectionTfs[curIdx + 1];
        setTimeframe(nextTf);
        if (onTimeframeChange) onTimeframeChange(nextTf);
        return;
      }
      
      // 2. 当前币种的所有所选周期已全部显示完！切换到下一个币种，并重置为所选第1个周期！
      if (effectiveSymbolList.length > 1) {
        const nextSymIdx = (currentSymIdx + 1) % effectiveSymbolList.length;
        const nextSym = effectiveSymbolList[nextSymIdx];
        const firstTf = inspectionTfs[0] || '1d';
        setActiveSymbol(nextSym);
        setTimeframe(firstTf);
        if (onSymbolChange) onSymbolChange(nextSym, firstTf);
        if (onTimeframeChange) onTimeframeChange(firstTf);
        return;
      }
    }

    // 单周期巡检或常规模式：直接切换到下一个币种
    if (effectiveSymbolList.length > 1) {
      const nextSymIdx = (currentSymIdx + 1) % effectiveSymbolList.length;
      const nextSym = effectiveSymbolList[nextSymIdx];
      setActiveSymbol(nextSym);
      if (onSymbolChange) onSymbolChange(nextSym, timeframe);
      return;
    }

    if (onNext) onNext();
  }, [inspectionTfs, timeframe, effectiveSymbolList, currentSymIdx, onTimeframeChange, onSymbolChange, onNext]);

  // 核心步进函数：上一个 (↑ / ArrowUp)
  const handlePrevStep = useCallback(() => {
    if (inspectionTfs.length > 1) {
      const curIdx = inspectionTfs.indexOf(timeframe);
      if (curIdx > 0) {
        // 1. 同一币种，切换到上一个所选周期！
        const prevTf = inspectionTfs[curIdx - 1];
        setTimeframe(prevTf);
        if (onTimeframeChange) onTimeframeChange(prevTf);
        return;
      }
      
      // 2. 当前在第1个周期，切换到上一个币种，并跳转到上一个币种的所选最后一个周期！
      if (effectiveSymbolList.length > 1) {
        const prevSymIdx = (currentSymIdx - 1 + effectiveSymbolList.length) % effectiveSymbolList.length;
        const prevSym = effectiveSymbolList[prevSymIdx];
        const lastTf = inspectionTfs[inspectionTfs.length - 1] || '1d';
        setActiveSymbol(prevSym);
        setTimeframe(lastTf);
        if (onSymbolChange) onSymbolChange(prevSym, lastTf);
        if (onTimeframeChange) onTimeframeChange(lastTf);
        return;
      }
    }

    // 单周期巡检或常规模式：直接切换到上一个币种
    if (effectiveSymbolList.length > 1) {
      const prevSymIdx = (currentSymIdx - 1 + effectiveSymbolList.length) % effectiveSymbolList.length;
      const prevSym = effectiveSymbolList[prevSymIdx];
      setActiveSymbol(prevSym);
      if (onSymbolChange) onSymbolChange(prevSym, timeframe);
      return;
    }

    if (onPrev) onPrev();
  }, [inspectionTfs, timeframe, effectiveSymbolList, currentSymIdx, onTimeframeChange, onSymbolChange, onPrev]);

  // 🔒 [SECURITY_LOCK: KLINE_KEYBOARD_NAV] 键盘上下箭头快捷巡检
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (['INPUT', 'TEXTAREA'].includes((e.target as HTMLElement)?.tagName)) return;
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        handlePrevStep();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        handleNextStep();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handlePrevStep, handleNextStep]);

  // ⚡ 币安自研原生战术标绘 / Lightweight Canvas / TradingView 多引擎模式
  type ChartEngine = 'TRADINGVIEW' | 'LIGHTWEIGHT' | 'TACTICAL';
  const [chartEngine, setChartEngine] = useState<ChartEngine>(() => {
    try {
      const saved = localStorage.getItem('SAVIOR_CHART_ENGINE_PREF_V2');
      if (saved === 'TRADINGVIEW' || saved === 'LIGHTWEIGHT' || saved === 'TACTICAL') {
        return saved;
      }
    } catch (e) {}
    // 方案 1：默认锁定为系统原生【战术标绘/审计】引擎，绝对固定在当前页面不跳动、不跳转外部网页
    return 'TACTICAL';
  });

  // 🎯 View Mode Determination:
  // - 列表 1, 2, 3, 4 进入：信号分析模式（不标记开仓、补仓、砍仓、平仓、清仓等交易流水信息，只标记策略信号/突破/防守/等待开仓决策框）
  // - 列表 5、当前持仓列表、交易日志进入：实盘/持仓交易模式（同时保留信号K线标记，并标记开仓、补仓、砍仓、平仓、清仓及持仓开仓线）
  const isTradeViewMode = useMemo(() => {
    if (viewMode === 'SIGNAL') return false;
    if (viewMode === 'TRADE') return true;
    const s = (source || '').toString().toLowerCase();
    if (s === 'list1' || s === 'list2' || s === 'list3' || s === 'list4') {
      return false;
    }
    if (s === 'list5' || s === 'positions' || s === 'tradelogs' || s === 'trade_logs' || s === 'trades' || s === 'history') {
      return true;
    }
    // Infer if source not explicitly passed
    if (signals && signals.length > 0 && (signals[0] as any).source) {
      const sigSrc = String((signals[0] as any).source).toLowerCase();
      if (sigSrc.includes('list1') || sigSrc.includes('list2') || sigSrc.includes('list3') || sigSrc.includes('list4')) return false;
      if (sigSrc.includes('list5')) return true;
    }
    if (propList2Config || propList4Config) {
      return false;
    }
    return false;
  }, [viewMode, source, signals, propList2Config, propList4Config, entryPrice, entryTime, showAuditLines]);

  // 🎯 判断是否是从列表 1 (初筛列表 / 行情扫描) 进入的 K 线图
  const isFromList1 = useMemo(() => {
    const s = (source || '').toString().toLowerCase();
    if (s === 'list1' || s === 'market_scanner' || s === 'scanner' || s === 'list1_selection') {
      return true;
    }
    if (signals && signals.length > 0 && (signals[0] as any).source) {
      const sigSrc = String((signals[0] as any).source).toLowerCase();
      if (sigSrc.includes('list1') || sigSrc.includes('scanner')) {
        return true;
      }
    }
    return false;
  }, [source, signals]);

  const extraLinesKey = useMemo(() => {
    return (extraLines || []).map(l => `${l.price}_${l.label}_${l.color}`).join('|');
  }, [extraLines]);


  
  // Sync timeframe with initialTimeframe if it changes (e.g. when clicking a different row for same symbol)
  useEffect(() => {
    const cleanTf = sanitizeTf(initialTimeframe);
    if (cleanTf && cleanTf !== timeframe) {
      setTimeframe(cleanTf);
    }
  }, [initialTimeframe]);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const [fullData, setFullData] = useState<KlineData[]>([]);
  const [emaData, setEmaData] = useState<Record<number, number[]>>({});
  const [lastUpdated, setLastUpdated] = useState<number>(0);
  const [showDivergenceMarkers, setShowDivergenceMarkers] = useState<boolean>(true);
  
  // Computed Signals State (Full History)
  const [computedSignals, setComputedSignals] = useState<Signal[]>([]);

  // List 2 EMA Alignment & Divergence Markers across full candlestick history (ONLY the 1st candle of each divergence run that passes crossing validation)
  const divergenceMarkers = useMemo(() => {
      if (fullData.length === 0) return [];
      const markers: {
          index: number;
          time: number;
          direction: 'LONG' | 'SHORT';
          isStart: boolean;
          divergenceStartIdx?: number;
          delayBars?: number;
          e10: number;
          e20: number;
          e30: number;
          e40: number;
          e80?: number;
      }[] = [];

      const getEmaAt = (period: number, idx: number) => {
          const arr = emaData[period];
          if (!arr) return null;
          const offsetIdx = idx - (period - 1);
          return (offsetIdx >= 0 && offsetIdx < arr.length) ? arr[offsetIdx] : null;
      };

      const enableDivergenceCrossCheck = list2Config?.enableDivergenceCrossCheck !== undefined ? !!list2Config.enableDivergenceCrossCheck : true;
      const divergenceLookbackBars = (list2Config?.divergenceLookbackBars !== undefined && !Number.isNaN(list2Config.divergenceLookbackBars)) 
          ? Math.max(1, list2Config.divergenceLookbackBars) 
          : 20;
      const scanLookbackLimit = (list2Config?.lookbackLimit !== undefined && !Number.isNaN(list2Config.lookbackLimit)) 
          ? Math.max(1, list2Config.lookbackLimit) 
          : 8;

      let prevDir: 'LONG' | 'SHORT' | null = null;

      for (let i = 0; i < fullData.length; i++) {
          const e10 = getEmaAt(10, i);
          const e20 = getEmaAt(20, i);
          const e30 = getEmaAt(30, i);
          const e40 = getEmaAt(40, i);
          const e80 = getEmaAt(80, i);

          if (e10 === null || e20 === null || e30 === null || e40 === null) {
              prevDir = null;
              continue;
          }

          // Bullish alignment: 10 > 20 > 30 > 40
          const isLongDiv = e10 > e20 && e20 > e30 && e30 > e40;
          // Bearish alignment: 10 < 20 < 30 < 40
          const isShortDiv = e10 < e20 && e20 < e30 && e30 < e40;

          if (isLongDiv) {
              const isStart = prevDir !== 'LONG';
              if (isStart) {
                  let crossedAllL = true;
                  if (enableDivergenceCrossCheck) {
                      let cross20IdxL: number | null = null;
                      let cross30IdxL: number | null = null;
                      let cross40IdxL: number | null = null;

                      const searchLimitL = Math.max(0, i - divergenceLookbackBars - 60);
                      for (let bIdx = i; bIdx >= searchLimitL; bIdx--) {
                          const cur10 = getEmaAt(10, bIdx);
                          const prev10 = getEmaAt(10, bIdx - 1);
                          if (cur10 === null || prev10 === null) continue;

                          if (cross20IdxL === null) {
                              const cur20 = getEmaAt(20, bIdx);
                              const prev20 = getEmaAt(20, bIdx - 1);
                              if (cur20 !== null && prev20 !== null && ((prev10 <= prev20 && cur10 > cur20) || (prev10 < prev20 && cur10 >= cur20))) {
                                  cross20IdxL = bIdx;
                              }
                          }

                          if (cross30IdxL === null) {
                              const cur30 = getEmaAt(30, bIdx);
                              const prev30 = getEmaAt(30, bIdx - 1);
                              if (cur30 !== null && prev30 !== null && ((prev10 <= prev30 && cur10 > cur30) || (prev10 < prev30 && cur10 >= cur30))) {
                                  cross30IdxL = bIdx;
                              }
                          }

                          if (cross40IdxL === null) {
                              const cur40 = getEmaAt(40, bIdx);
                              const prev40 = getEmaAt(40, bIdx - 1);
                              if (cur40 !== null && prev40 !== null && ((prev10 <= prev40 && cur10 > cur40) || (prev10 < prev40 && cur10 >= cur40))) {
                                  cross40IdxL = bIdx;
                              }
                          }

                          if (cross20IdxL !== null && cross30IdxL !== null && cross40IdxL !== null) break;
                      }

                      if (cross20IdxL !== null && cross30IdxL !== null && cross40IdxL !== null) {
                          const firstCrossIdxL = Math.min(cross20IdxL, cross30IdxL, cross40IdxL);
                          const distFromCurrentL = (fullData.length - 1) - firstCrossIdxL;
                          crossedAllL = distFromCurrentL <= divergenceLookbackBars;
                      } else {
                          crossedAllL = false;
                      }
                  }

                  if (crossedAllL) {
                      // 🔒 [USER MANDATORY RULE] 发散K线同向确认：必须为阳线(Close > Open)。
                      // 若发散起点为阴线，在 scanLookbackLimit 内寻找第一根收阳K线确认；超时未收阳则作废不予标记。
                      if (fullData[i].close > fullData[i].open) {
                          markers.push({
                              index: i,
                              time: fullData[i].time,
                              direction: 'LONG',
                              isStart: true,
                              e10,
                              e20,
                              e30,
                              e40,
                              e80: e80 !== null ? e80 : undefined
                          });
                      } else {
                          const maxForward = Math.min(fullData.length - 1, i + scanLookbackLimit);
                          let foundIdx = -1;
                          for (let j = i + 1; j <= maxForward; j++) {
                              const j10 = getEmaAt(10, j);
                              const j20 = getEmaAt(20, j);
                              const j30 = getEmaAt(30, j);
                              // 🔒 铁律门禁：向后确认期间若多头形态破坏，立即终止并作废
                              if (j10 === null || j20 === null || j10 <= j20 || (j30 !== null && j10 <= j30)) {
                                  break;
                              }
                              if (fullData[j].close > fullData[j].open) {
                                  foundIdx = j;
                                  break;
                              }
                          }
                          if (foundIdx !== -1) {
                              markers.push({
                                  index: foundIdx,
                                  time: fullData[foundIdx].time,
                                  direction: 'LONG',
                                  isStart: true,
                                  divergenceStartIdx: i,
                                  delayBars: foundIdx - i,
                                  e10,
                                  e20,
                                  e30,
                                  e40,
                                  e80: e80 !== null ? e80 : undefined
                              });
                          }
                      }
                  }
              }
              prevDir = 'LONG';
          } else if (isShortDiv) {
              const isStart = prevDir !== 'SHORT';
              if (isStart) {
                  let crossedAllS = true;
                  if (enableDivergenceCrossCheck) {
                      let cross20IdxS: number | null = null;
                      let cross30IdxS: number | null = null;
                      let cross40IdxS: number | null = null;

                      const searchLimitS = Math.max(0, i - divergenceLookbackBars - 60);
                      for (let bIdx = i; bIdx >= searchLimitS; bIdx--) {
                          const cur10 = getEmaAt(10, bIdx);
                          const prev10 = getEmaAt(10, bIdx - 1);
                          if (cur10 === null || prev10 === null) continue;

                          if (cross20IdxS === null) {
                              const cur20 = getEmaAt(20, bIdx);
                              const prev20 = getEmaAt(20, bIdx - 1);
                              if (cur20 !== null && prev20 !== null && ((prev10 >= prev20 && cur10 < cur20) || (prev10 > prev20 && cur10 <= cur20))) {
                                  cross20IdxS = bIdx;
                              }
                          }

                          if (cross30IdxS === null) {
                              const cur30 = getEmaAt(30, bIdx);
                              const prev30 = getEmaAt(30, bIdx - 1);
                              if (cur30 !== null && prev30 !== null && ((prev10 >= prev30 && cur10 < cur30) || (prev10 > prev30 && cur10 <= cur30))) {
                                  cross30IdxS = bIdx;
                              }
                          }

                          if (cross40IdxS === null) {
                              const cur40 = getEmaAt(40, bIdx);
                              const prev40 = getEmaAt(40, bIdx - 1);
                              if (cur40 !== null && prev40 !== null && ((prev10 >= prev40 && cur10 < cur40) || (prev10 > prev40 && cur10 <= cur40))) {
                                  cross40IdxS = bIdx;
                              }
                          }

                          if (cross20IdxS !== null && cross30IdxS !== null && cross40IdxS !== null) break;
                      }

                      if (cross20IdxS !== null && cross30IdxS !== null && cross40IdxS !== null) {
                          const firstCrossIdxS = Math.min(cross20IdxS, cross30IdxS, cross40IdxS);
                          const distFromCurrentS = (fullData.length - 1) - firstCrossIdxS;
                          crossedAllS = distFromCurrentS <= divergenceLookbackBars;
                      } else {
                          crossedAllS = false;
                      }
                  }

                  if (crossedAllS) {
                      // 🔒 [USER MANDATORY RULE] 发散K线同向确认：必须为阴线(Close < Open)。
                      // 若发散起点为阳线，在 scanLookbackLimit 内寻找第一根收阴K线确认；超时未收阴则作废不予标记。
                      if (fullData[i].close < fullData[i].open) {
                          markers.push({
                              index: i,
                              time: fullData[i].time,
                              direction: 'SHORT',
                              isStart: true,
                              e10,
                              e20,
                              e30,
                              e40,
                              e80: e80 !== null ? e80 : undefined
                          });
                      } else {
                          const maxForward = Math.min(fullData.length - 1, i + scanLookbackLimit);
                          let foundIdx = -1;
                          for (let j = i + 1; j <= maxForward; j++) {
                              const j10 = getEmaAt(10, j);
                              const j20 = getEmaAt(20, j);
                              const j30 = getEmaAt(30, j);
                              // 🔒 铁律门禁：向后确认期间若空头形态破坏，立即终止并作废
                              if (j10 === null || j20 === null || j10 >= j20 || (j30 !== null && j10 >= j30)) {
                                  break;
                              }
                              if (fullData[j].close < fullData[j].open) {
                                  foundIdx = j;
                                  break;
                              }
                          }
                          if (foundIdx !== -1) {
                              markers.push({
                                  index: foundIdx,
                                  time: fullData[foundIdx].time,
                                  direction: 'SHORT',
                                  isStart: true,
                                  divergenceStartIdx: i,
                                  delayBars: foundIdx - i,
                                  e10,
                                  e20,
                                  e30,
                                  e40,
                                  e80: e80 !== null ? e80 : undefined
                              });
                          }
                      }
                  }
              }
              prevDir = 'SHORT';
          } else {
              prevDir = null;
          }
      }

      // Deduplicate divergence markers by direction + index so each onset is unique
      const uniqueMarkers = new Map<string, typeof markers[0]>();
      markers.forEach(m => {
          const key = `${m.direction}_${m.index}`;
          if (!uniqueMarkers.has(key)) {
              uniqueMarkers.set(key, m);
          }
      });

      return Array.from(uniqueMarkers.values());
  }, [fullData, emaData, list2Config]);

  const bullishDivergenceCount = useMemo(() => divergenceMarkers.filter(m => m.direction === 'LONG').length, [divergenceMarkers]);
  const bearishDivergenceCount = useMemo(() => divergenceMarkers.filter(m => m.direction === 'SHORT').length, [divergenceMarkers]);

  // Optimized O(log N) candle index lookup helper using binary search on timestamps
  const getCandleIdxFast = useCallback((time: number, data: KlineData[] = fullData): number => {
      if (data.length === 0) return -1;
      let left = 0;
      let right = data.length - 1;
      while (left <= right) {
          const mid = Math.floor((left + right) / 2);
          if (data[mid].time === time) return mid;
          if (data[mid].time < time) left = mid + 1;
          else right = mid - 1;
      }
      // If exact timestamp not found, check closest neighbor within interval tolerance
      const tfMinutes = getTfMinutes(timeframe);
      const intervalMs = tfMinutes * 60 * 1000;
      const tolerance = intervalMs * 0.8;
      let bestIdx = -1;
      let minDiff = Infinity;
      const candidates = [left - 1, left, left + 1];
      for (const idx of candidates) {
          if (idx >= 0 && idx < data.length) {
              const diff = Math.abs(data[idx].time - time);
              if (diff <= tolerance && diff < minDiff) {
                  minDiff = diff;
                  bestIdx = idx;
              }
          }
      }
      if (bestIdx !== -1) return bestIdx;
      // Fallback: check if time falls within candle duration
      for (let i = Math.max(0, left - 2); i <= Math.min(data.length - 1, left + 2); i++) {
          if (time >= data[i].time && time < data[i].time + intervalMs) {
              return i;
          }
      }
      // Final fallback: closest existing candle
      if (left >= 0 && left < data.length) return left;
      if (left - 1 >= 0) return left - 1;
      return -1;
  }, [fullData, timeframe]);

  // 🎯 精准解析持仓对应的真实信号K线下标 (支持列表5及当前持仓列表进入时定位并永久保留信号K线标记)
  const resolvedPositionSignalIdx = useMemo(() => {
      if (fullData.length === 0) return -1;
      let effCandle = signalCandle;
      if (!effCandle && isTradeViewMode) {
          try {
              const normSym = normalizeSymbol(symbol);
              const savedStr = localStorage.getItem('SAVIOR_POSITIONS_LIVE') || localStorage.getItem('SAVIOR_POSITIONS') || localStorage.getItem('SAVIOR_POSITIONS_SIM');
              if (savedStr) {
                  const arr = JSON.parse(savedStr);
                  if (Array.isArray(arr)) {
                      const found = arr.find((p: any) => p && normalizeSymbol(p.symbol || '') === normSym);
                      if (found && found.signalCandle) {
                          effCandle = found.signalCandle;
                      }
                  }
              }
          } catch (e) {}
      }
      if (!effCandle) return -1;
      if (typeof effCandle.time === 'number' && effCandle.time > 0) {
          const tIdx = getCandleIdxFast(effCandle.time, fullData);
          if (tIdx !== -1) return tIdx;
      }
      if (typeof effCandle.high === 'number' && effCandle.high > 0 && typeof effCandle.low === 'number' && effCandle.low > 0) {
          // 排除模拟引擎生成的虚拟默认2%振幅假K线 (open === close 且 high === open*1.01, low === open*0.99)
          const isSyntheticDefault =
              effCandle.open === effCandle.close &&
              effCandle.open > 0 &&
              Math.abs(effCandle.high - effCandle.open * 1.01) / effCandle.open < 1e-5 &&
              Math.abs(effCandle.low - effCandle.open * 0.99) / effCandle.open < 1e-5;
          if (!isSyntheticDefault) {
              const maxSearchIdx = (entryTime && entryTime > 0)
                  ? Math.min(fullData.length - 1, Math.max(0, getCandleIdxFast(entryTime, fullData) + 1))
                  : (fullData.length - 1);
              for (let i = maxSearchIdx; i >= 0; i--) {
                  const k = fullData[i];
                  const highDiff = Math.abs(k.high - effCandle.high) / effCandle.high;
                  const lowDiff = Math.abs(k.low - effCandle.low) / effCandle.low;
                  if (highDiff <= 0.0008 && lowDiff <= 0.0008) {
                      return i;
                  }
              }
          }
      }
      return -1;
  }, [fullData, signalCandle, isTradeViewMode, symbol, entryTime, getCandleIdxFast]);

  // Analyze whether the current coin/timeframe signal is Crossing (穿越) or Divergence/Spread (发散) & exact TriggerSources
  const computedTriggerSources = useMemo<TriggerSourceType[]>(() => {
      if (fullData.length === 0 || !list2Config) return [];
      try {
          const closes = fullData.map(k => k.close);
          const highs = fullData.map(k => k.high);
          const lows = fullData.map(k => k.low);
          const opens = fullData.map(k => k.open);
          const volumes = fullData.map(k => k.volume);
          const timestamps = fullData.map(k => k.time);
          const scanConfig = { ...list2Config, maxLag: Math.max(list2Config.newModeRetention || 5, 9) };
          const results = analyzeList2Crossing(symbol, timeframe, closes, highs, lows, opens, volumes, timestamps, scanConfig);
          if (results && results.length > 0) {
              const targetDir = (propDirection || propSide || '').toUpperCase();
              const dirFiltered = (targetDir === 'LONG' || targetDir === 'SHORT')
                  ? results.filter(r => r.direction === targetDir)
                  : results;
              const pool = dirFiltered.length > 0 ? dirFiltered : results;
              return mergeTriggerSources(...pool.map(r => resolveTriggerSourcesFromGroupedResult(r)));
          }
      } catch (e) {
          // fallback
      }
      return [];
  }, [fullData, serializedConfig, symbol, timeframe, propDirection, propSide]);

  const resolvedTriggerSources = useMemo<TriggerSourceType[]>(() => {
      const normalizedProp = normalizeTriggerSources(propTriggerSources);
      const isInitialTarget =
          normalizeSymbol(symbol) === normalizeSymbol(propSymbol) &&
          timeframe === sanitizeTf(initialTimeframe);
      if (isInitialTarget && normalizedProp.length > 0) {
          return normalizedProp;
      }
      if (computedTriggerSources.length > 0) {
          return computedTriggerSources;
      }
      return isInitialTarget ? normalizedProp : [];
  }, [propTriggerSources, computedTriggerSources, symbol, propSymbol, timeframe, initialTimeframe]);

  const signalPattern = useMemo(() => {
      if (resolvedTriggerSources.length > 0) return null;
      if (fullData.length === 0 || !list2Config) return null;
      try {
          const closes = fullData.map(k => k.close);
          const highs = fullData.map(k => k.high);
          const lows = fullData.map(k => k.low);
          const opens = fullData.map(k => k.open);
          const volumes = fullData.map(k => k.volume);
          const timestamps = fullData.map(k => k.time);
          const scanConfig = { ...list2Config, maxLag: 9 };
          const results = analyzeList2Crossing(symbol, timeframe, closes, highs, lows, opens, volumes, timestamps, scanConfig);
          if (results && results.length > 0) {
              const hasAligned = results.some(r => r.isAligned);
              const hasCrossing = results.some(r => !r.isAligned && r.crossingTimes && r.crossingTimes.length > 0);
              if (hasAligned && hasCrossing) return '穿越/发散';
              if (hasAligned) return '发散';
              return '穿越';
          }
      } catch (e) {
          // fallback
      }
      return null;
  }, [resolvedTriggerSources.length, fullData, serializedConfig, symbol, timeframe]);

  // Memoize signal statistics calculation to prevent heavy re-calculation on every mouse move
  const computedSignalsWithStats = useMemo<ComputedSignal[]>(() => {
      if (computedSignals.length === 0 || fullData.length === 0) return [];
      
      return computedSignals.map((sig) => {
          const signalIdx = getCandleIdxFast(sig.time, fullData);
          if (signalIdx === -1) {
              return { ...sig, signalIdx: -1 };
          }

          const d = fullData[signalIdx];
          let isLong = sig.type === 'LONG';
          if (entryTime && Math.abs(sig.time - entryTime) < 60000 && (propDirection || propSide)) {
              const explicit = (propDirection || propSide || '').toUpperCase();
              if (explicit === 'LONG' || explicit === 'BUY' || explicit === '多') isLong = true;
              else if (explicit === 'SHORT' || explicit === 'SELL' || explicit === '空') isLong = false;
          }
          
          // Calculate amplitude with safe minimum threshold matching list4_momentum.ts
          const signalHigh = d.high;
          const signalLow = d.low;
          const amplitude = signalHigh - signalLow;
          const safeAmplitude = amplitude > (d.close * 0.0005) ? amplitude : (d.close * 0.0005);
          
          let list4Config: any = propList4Config || null;
          if (!list4Config) {
            try {
              const rawId = typeof window !== 'undefined' ? localStorage.getItem('SCANNER_SELECTED_STRATEGY_ID') : '';
              const cleanId = rawId ? (rawId.startsWith('"') ? JSON.parse(rawId) : rawId) : '';
              const savedL4 = (cleanId ? localStorage.getItem(`SCANNER_LIST4_CONFIG_${cleanId}`) : null) || 
                              localStorage.getItem('SCANNER_LIST4_CONFIG');
              if (savedL4) list4Config = JSON.parse(savedL4);
            } catch(e) {}
          }

          const midlineThreshold = (list4Config && typeof list4Config.midlineThreshold === 'number' && !isNaN(list4Config.midlineThreshold)) ? list4Config.midlineThreshold : 80;
          const breakoutThreshold = (list4Config && typeof list4Config.breakoutThreshold === 'number' && !isNaN(list4Config.breakoutThreshold)) ? list4Config.breakoutThreshold : 10;
          
          const high = signalHigh;
          const low = signalLow;
          const price_range = safeAmplitude;
          const breakout_pct = breakoutThreshold / 100;
          const defense_pct = midlineThreshold / 100;

          // 进攻突破价格计算
          // long_breakout = high + price_range * breakout_pct
          // short_breakout = low - price_range * breakout_pct
          const long_breakout = high + price_range * breakout_pct;
          const short_breakout = low - price_range * breakout_pct;

          // 中轴防守价格计算
          // long_defense = high - price_range * defense_pct
          // short_defense = low + price_range * defense_pct
          const long_defense = high - price_range * defense_pct;
          const short_defense = low + price_range * defense_pct;

          // 优先采用从外部卡片传入的精确进攻与防守线价格（仅对当前聚焦的信号生效）
          const triggerExtra = extraLines?.find(l => l.label && (l.label.includes('TRIGGER') || l.label.includes('攻') || l.label.includes('突破')));
          const defenseExtra = extraLines?.find(l => l.label && (l.label.includes('DEFENSE') || l.label.includes('守') || l.label.includes('防守')));

          const isCurrentSignal = entryTime ? sig.time === entryTime : true;
          const midPrice = (isCurrentSignal && defenseExtra && defenseExtra.price > 0) ? defenseExtra.price : (isLong ? long_defense : short_defense);
          const breakthroughPrice = (isCurrentSignal && triggerExtra && triggerExtra.price > 0) ? triggerExtra.price : (isLong ? long_breakout : short_breakout);

          // Compute signal parameters
          const refPrice = (signalIdx > 0 && fullData[signalIdx - 1]) ? fullData[signalIdx - 1].close : d.open;
          const ampVal = refPrice > 0 ? ((d.high - d.low) / refPrice) * 100 : 0;
          
          const volumeLookback = 20;
          let sumVol = 0;
          let countVol = 0;
          const lookbackStart = Math.max(0, signalIdx - volumeLookback);
          for (let idx = lookbackStart; idx < signalIdx; idx++) {
              sumVol += fullData[idx].volume;
              countVol++;
          }
          const avgVol = countVol > 0 ? (sumVol / countVol) : d.volume;
          const volRatioVal = avgVol > 0 ? (d.volume / avgVol) * 100 : 100;
          
          const bodyRatioVal = d.high > d.low ? (Math.abs(d.close - d.open) / (d.high - d.low)) * 100 : 0;
          
          let maxHigh300 = d.high;
          let minLow300 = d.low;
          const lookback300Start = Math.max(0, signalIdx - 300);
          for (let idx = lookback300Start; idx <= signalIdx; idx++) {
              if (fullData[idx].high > maxHigh300) {
                  maxHigh300 = fullData[idx].high;
              }
              if (fullData[idx].low < minLow300) {
                  minLow300 = fullData[idx].low;
              }
          }
          
          const drop300 = maxHigh300 > 0 ? ((maxHigh300 - d.close) / maxHigh300) * 100 : 0;
          const rise300 = minLow300 > 0 ? ((d.close - minLow300) / minLow300) * 100 : 0;
          
          const openRiseFromMin = minLow300 > 0 ? ((d.open - minLow300) / minLow300) * 100 : 0;
          const openDropFromMax = maxHigh300 > 0 ? ((maxHigh300 - d.open) / maxHigh300) * 100 : 0;

          return {
              ...sig,
              signalIdx,
              midPrice,
              breakthroughPrice,
              breakoutThreshold,
              midlineThreshold,
              ampVal,
              volRatioVal,
              bodyRatioVal,
              drop300,
              rise300,
              openRiseFromMin,
              openDropFromMax
          };
      });
  }, [computedSignals, fullData, timeframe, getCandleIdxFast, extraLinesKey, propList4Config]);

  // Daily (Major Trend) Stats State
  interface DailyStats {
      lookbackDays: number;
      sidewaysDays?: number;
      maxDrop: number;
      maxPump: number;
      extremeRise: number;
      extremeDrop: number;
      sidewaysRise: number;
      sidewaysDrop: number;
      ema80Dev: number;
      volRatio: number;
      quoteVol24h?: number | null;
      quoteVol8am?: number | null;
      latestDailyTime?: number | null;
      latestDailyOpen?: number | null;
      latestDailyHigh?: number | null;
      latestDailyLow?: number | null;
      latestDailyClose?: number | null;
      periodMinLow?: number | null;
      periodMinLowTime?: number | null;
      periodMinLowDays?: number | null;
  }
  const [dailyStats, setDailyStats] = useState<DailyStats | null>(null);
  const [vol8amTick, setVol8amTick] = useState(0);

  // 监听 8 点起交易额后台更新事件（仅读缓存，不修改锁定模块）
  useEffect(() => {
      const handle8amUpdated = () => setVol8amTick((t) => t + 1);
      window.addEventListener('scanner_8am_cache_updated', handle8amUpdated);
      return () => window.removeEventListener('scanner_8am_cache_updated', handle8amUpdated);
  }, []);

  // Background fetch of daily (1d) klines for Major Trend Statistics Dashboard
  useEffect(() => {
      if (loading) return;
      
      let isMounted = true;
      let timerId: any;
      
      const calculateDailyStats = async () => {
          let lookbackDays = propLookbackDays || 300;
          let sidewaysDays = propSidewaysDays !== undefined ? propSidewaysDays : 7;
          
          if (!propLookbackDays) {
              try {
                  const savedConfig = localStorage.getItem('SCANNER_CONFIG_24H');
                  if (savedConfig) {
                      const parsed = JSON.parse(savedConfig);
                      if (parsed && parsed.majorTrend) {
                          lookbackDays = parsed.majorTrend.lookbackDays || 300;
                          sidewaysDays = parsed.majorTrend.sidewaysDays !== undefined ? parsed.majorTrend.sidewaysDays : 7;
                      }
                  }
              } catch (e) {
                  console.warn("[KlineChart] Failed to parse major trend configuration from localStorage:", e);
              }
          }

          const limit = lookbackDays + 25;
          const cleanSym = formatToBinanceSymbol(symbol) || (symbol.endsWith('USDT') ? symbol : `${symbol}USDT`);
          const safeSymbol = cleanSym.replace(/[\(（][^\)）]*[\)）]/g, '').trim();
          let dailyKlines: KlineData[] = [];

          // 🔒 优先从常驻日K缓存获取，0毫秒返回，杜绝20+持仓时并发打满网络连接
          const cachedDaily = klineDailyStore.getCachedKlinesSync(safeSymbol, Math.min(lookbackDays, 200));
          if (cachedDaily && Array.isArray(cachedDaily) && cachedDaily.length >= Math.min(lookbackDays, 50)) {
              dailyKlines = cachedDaily.map((k: any) => {
                  const qv = parseFloat(k[7] ?? k.quoteVolume ?? k.quoteAssetVolume);
                  return {
                      time: k[0],
                      open: parseFloat(k[1]) || 0,
                      high: parseFloat(k[2]) || 0,
                      low: parseFloat(k[3]) || 0,
                      close: parseFloat(k[4]) || 0,
                      volume: parseFloat(k[5]) || 0,
                      quoteVolume: Number.isFinite(qv) && qv > 0 ? qv : undefined,
                  };
              });
          } else if (backtest && backtest.isPlaying) {
              try {
                  const virtualDaily = await backtest.fetchVirtualKlines(symbol, '1d', limit);
                  dailyKlines = virtualDaily.map(k => ({
                      time: k.time,
                      open: k.open,
                      high: k.high,
                      low: k.low,
                      close: k.close,
                      volume: k.volume
                  }));
              } catch (e) {
                  console.warn("[KlineChart] Failed to load virtual daily stats:", e);
              }
          } else {
              try {
                  const { data: json, source } = await raceFetchKlines(safeSymbol, '1d', limit);
                  console.log(`[KlineChart] Loaded daily stats from ${source}, ${json.length} records`);
                  if (Array.isArray(json) && json.length > 0) {
                      dailyKlines = json.map((k: any) => {
                          const qv = parseFloat(k[7] ?? k.quoteVolume ?? k.quoteAssetVolume);
                          return {
                              time: k[0],
                              open: parseFloat(k[1]) || 0,
                              high: parseFloat(k[2]) || 0,
                              low: parseFloat(k[3]) || 0,
                              close: parseFloat(k[4]) || 0,
                              volume: parseFloat(k[5]) || 0,
                              quoteVolume: Number.isFinite(qv) && qv > 0 ? qv : undefined,
                          };
                      });
                  }
              } catch (e) {
                  console.warn("[KlineChart] Failed to load real daily stats:", e);
              }
          }

          if (!isMounted || dailyKlines.length === 0) return;

          try {
              const currentPrice = dailyKlines[dailyKlines.length - 1].close;
              
              // Align with Item.tsx: slice to exactly lookbackDays
              const periodKlines = dailyKlines.slice(-lookbackDays);
              const historySlice = periodKlines.slice(0, Math.max(1, periodKlines.length - sidewaysDays));
              const maxHigh = historySlice.length > 0 ? Math.max(...historySlice.map(c => c.high)) : currentPrice;
              const minLow = historySlice.length > 0 ? Math.min(...historySlice.map(c => c.low)) : currentPrice;

              const actualDrop = maxHigh > 0 ? ((maxHigh - currentPrice) / maxHigh) * 100 : 0;
              const actualPump = minLow > 0 ? ((currentPrice - minLow) / minLow) * 100 : 0;

              // Extreme ranges
              const extremeRise = minLow > 0 ? ((maxHigh - minLow) / minLow) * 100 : 0;
              const extremeDrop = maxHigh > 0 ? ((maxHigh - minLow) / maxHigh) * 100 : 0;

              // Sideways stats
              let sidewaysRise = 0;
              let sidewaysDrop = 0;
              const sidewaysIndex = dailyKlines.length - 1 - sidewaysDays;
              if (sidewaysIndex >= 0) {
                  const referencePrice = dailyKlines[sidewaysIndex].close;
                  const sidewaysSlice = dailyKlines.slice(sidewaysIndex);
                  const sidewaysHigh = Math.max(...sidewaysSlice.map(c => c.high));
                  const sidewaysLow = Math.min(...sidewaysSlice.map(c => c.low));
                  sidewaysRise = referencePrice > 0 ? ((sidewaysHigh - referencePrice) / referencePrice) * 100 : 0;
                  sidewaysDrop = referencePrice > 0 ? ((referencePrice - sidewaysLow) / referencePrice) * 100 : 0;
              }

              // Indicators & suggestions
              const dailyCloses = dailyKlines.map(k => k.close);
              const ema80Array = calculateEMA(dailyCloses, 80);
              const currentEma80 = ema80Array[ema80Array.length - 1];
              const ema80Dev = currentEma80 ? ((currentPrice - currentEma80) / currentEma80) * 100 : 0;

              const lastVol = dailyKlines[dailyKlines.length - 1].volume;
              const volSlice = dailyKlines.slice(-20);
              const volAvg20 = volSlice.reduce((sum, k) => sum + k.volume, 0) / volSlice.length;
              const volRatio = volAvg20 > 0 ? (lastVol / volAvg20) : 1;

              // 24H 滚存交易额 & 今天 8 点起（UTC+8 08:00）累计交易额（只读既有缓存与日K）
              const ticker24h =
                  klineDailyStore.get24hTickerSync(safeSymbol) ||
                  klineDailyStore.get24hTickerSync(normalizeSymbol(safeSymbol));
              const rawTickerQv = ticker24h ? parseFloat(ticker24h.quoteVolume) : NaN;
              const quoteVol24h = Number.isFinite(rawTickerQv) && rawTickerQv > 0 ? rawTickerQv : null;

              const cached8am = getVolume8am(safeSymbol) || getVolume8am(normalizeSymbol(safeSymbol));
              const lastDaily = dailyKlines[dailyKlines.length - 1];
              let quoteVol8am: number | null = null;
              if (cached8am && isCurrentTradingDay(cached8am.openTime) && cached8am.volume8am > 0) {
                  quoteVol8am = cached8am.volume8am * 1_000_000;
              } else if (lastDaily && isCurrentTradingDay(Number(lastDaily.time)) && lastDaily.quoteVolume && lastDaily.quoteVolume > 0) {
                  quoteVol8am = lastDaily.quoteVolume;
              } else if (!(backtest && backtest.isPlaying)) {
                  fetchVolume8amBatch([safeSymbol]).catch(() => {});
              }

              let periodMinLow: number | null = null;
              let periodMinLowTime: number | null = null;
              let periodMinLowIdx = -1;
              for (let i = 0; i < periodKlines.length; i++) {
                  const bar = periodKlines[i];
                  if (Number.isFinite(bar.low) && bar.low > 0 && (periodMinLow === null || bar.low < periodMinLow)) {
                      periodMinLow = bar.low;
                      periodMinLowTime = Number(bar.time);
                      periodMinLowIdx = i;
                  }
              }
              const periodMinLowDays =
                  periodMinLowIdx >= 0 && periodKlines.length > 0
                      ? Math.max(0, periodKlines.length - 1 - periodMinLowIdx)
                      : null;

              setDailyStats({
                  lookbackDays,
                  sidewaysDays,
                  maxDrop: actualDrop,
                  maxPump: actualPump,
                  extremeRise,
                  extremeDrop,
                  sidewaysRise,
                  sidewaysDrop,
                  ema80Dev,
                  volRatio,
                  quoteVol24h,
                  quoteVol8am,
                  latestDailyTime: lastDaily ? Number(lastDaily.time) : null,
                  latestDailyOpen: lastDaily && lastDaily.open > 0 ? lastDaily.open : null,
                  latestDailyHigh: lastDaily && lastDaily.high > 0 ? lastDaily.high : null,
                  latestDailyLow: lastDaily && lastDaily.low > 0 ? lastDaily.low : null,
                  latestDailyClose: lastDaily && lastDaily.close > 0 ? lastDaily.close : null,
                  periodMinLow,
                  periodMinLowTime,
                  periodMinLowDays,
              });
          } catch (e) {
              console.error("[KlineChart] Daily stats calculation error:", e);
          }
      };

      timerId = setTimeout(() => {
          calculateDailyStats();
      }, 300);

      return () => {
          isMounted = false;
          clearTimeout(timerId);
      };
  }, [symbol, backtest?.isPlaying, directMode, loading, propLookbackDays, propSidewaysDays, vol8amTick]);

  // 🎯 计算 24H/8AM(UTC+8) 交易额与涨跌幅、极值到当前涨跌幅、前20根K线均额及比值
  const quoteVolumeOverlayStats = useMemo(() => {
      const cleanRawSym = symbol.replace(/_(LONG|SHORT|多|空)$/i, '').replace(/[\(（][^\)）]*[\)）]/g, '').trim();
      const safeSymbol = (formatToBinanceSymbol(cleanRawSym) || (cleanRawSym.endsWith('USDT') ? cleanRawSym : `${cleanRawSym}USDT`)).trim();
      const normSym = normalizeSymbol(safeSymbol);
      const isBacktestPlaying = !!(backtest && backtest.isPlaying);
      const lastBar = fullData.length > 0 ? fullData[fullData.length - 1] : undefined;
      const t24 = !isBacktestPlaying ? (klineDailyStore.get24hTickerSync(safeSymbol) || klineDailyStore.get24hTickerSync(normSym)) : null;

      // 0) 当前最新价（优先采用图表最新 K 线实时收盘价，保持与画布一致）
      const regPrice = !isBacktestPlaying ? (priceRegistry.getPrice(normSym) ?? priceRegistry.getPrice(safeSymbol)) : null;
      const t24Last = t24 ? parseFloat(t24.lastPrice) : NaN;
      const latestPrice: number | null =
          (lastBar && Number.isFinite(lastBar.close) && lastBar.close > 0) ? lastBar.close :
          (typeof regPrice === 'number' && Number.isFinite(regPrice) && regPrice > 0) ? regPrice :
          (typeof currentPrice === 'number' && Number.isFinite(currentPrice) && currentPrice > 0) ? currentPrice :
          (dailyStats?.latestDailyClose && dailyStats.latestDailyClose > 0) ? dailyStats.latestDailyClose :
          (Number.isFinite(t24Last) && t24Last > 0) ? t24Last : null;

      // 1) 24H 滚存交易额
      let quoteVol24h: number | null = dailyStats?.quoteVol24h ?? null;
      if (quoteVol24h === null && t24) {
          const qv = parseFloat(t24.quoteVolume);
          if (Number.isFinite(qv) && qv > 0) quoteVol24h = qv;
      }

      // 2) 今天 8 点起交易额 (北京时间 UTC+8 08:00 起累计)
      const v8 = !isBacktestPlaying ? (getVolume8am(safeSymbol) || getVolume8am(normSym)) : undefined;
      const v8Valid = !!(v8 && isCurrentTradingDay(v8.openTime));
      let quoteVol8am: number | null = dailyStats?.quoteVol8am ?? null;
      if (quoteVol8am === null && v8Valid && v8 && v8.volume8am > 0) {
          quoteVol8am = v8.volume8am * 1_000_000;
      }

      // 3) 24小时涨跌幅 / 24小时最低到当前 / 24小时最高到当前
      const tOpen24 = t24 ? parseFloat(t24.openPrice) : NaN;
      const tLow24 = t24 ? parseFloat(t24.lowPrice) : NaN;
      const tHigh24 = t24 ? parseFloat(t24.highPrice) : NaN;
      const tChg24 = t24 ? parseFloat(t24.priceChangePercent) : NaN;

      let open24h: number | null = Number.isFinite(tOpen24) && tOpen24 > 0 ? tOpen24 : null;
      let low24h: number | null = Number.isFinite(tLow24) && tLow24 > 0 ? tLow24 : null;
      let high24h: number | null = Number.isFinite(tHigh24) && tHigh24 > 0 ? tHigh24 : null;

      const tfMs = timeframeToMs(timeframe);
      if ((open24h === null || low24h === null || high24h === null || isBacktestPlaying) && fullData.length >= 2 && tfMs > 0 && tfMs < 86_400_000 && lastBar) {
          const anchorTs = lastBar.time;
          if (fullData[0].time <= anchorTs - 22 * 3_600_000) {
              const cutoff24h = anchorTs - 24 * 3_600_000;
              let barOpen24: number | null = null;
              let barLow24: number | null = null;
              let barHigh24: number | null = null;
              for (let i = 0; i < fullData.length; i++) {
                  const b = fullData[i];
                  if (b.time < cutoff24h) continue;
                  if (barOpen24 === null && b.open > 0) barOpen24 = b.open;
                  if (b.low > 0) barLow24 = barLow24 === null ? b.low : Math.min(barLow24, b.low);
                  if (b.high > 0) barHigh24 = barHigh24 === null ? b.high : Math.max(barHigh24, b.high);
              }
              if (open24h === null || isBacktestPlaying) open24h = barOpen24;
              if (low24h === null || isBacktestPlaying) low24h = barLow24;
              if (high24h === null || isBacktestPlaying) high24h = barHigh24;
          }
      }

      if (low24h !== null && latestPrice !== null) low24h = Math.min(low24h, latestPrice);
      if (high24h !== null && latestPrice !== null) high24h = Math.max(high24h, latestPrice);

      const chg24hPct: number | null =
          (latestPrice !== null && open24h !== null && open24h > 0)
              ? ((latestPrice - open24h) / open24h) * 100
              : (!isBacktestPlaying && Number.isFinite(tChg24) ? tChg24 : null);
      const fromLow24hPct: number | null =
          (latestPrice !== null && low24h !== null && low24h > 0)
              ? ((latestPrice - low24h) / low24h) * 100
              : null;
      const fromHigh24hPct: number | null =
          (latestPrice !== null && high24h !== null && high24h > 0)
              ? ((latestPrice - high24h) / high24h) * 100
              : null;

      // 4) 8AM起（北京时间 UTC+8 08:00 = UTC 00:00）涨跌幅 & 区间最低/最高到当前涨跌幅
      const refMs = isBacktestPlaying && lastBar ? lastBar.time : Date.now();
      const refDate = new Date(refMs);
      const day00Utc = Date.UTC(refDate.getUTCFullYear(), refDate.getUTCMonth(), refDate.getUTCDate(), 0, 0, 0, 0);
      const dayEndUtc = day00Utc + 86_400_000;

      let dOpen8: number | null = null;
      let dLow8: number | null = null;
      let dHigh8: number | null = null;
      if (dailyStats?.latestDailyTime && dailyStats.latestDailyTime >= day00Utc && dailyStats.latestDailyTime < dayEndUtc) {
          dOpen8 = dailyStats.latestDailyOpen ?? null;
          dLow8 = dailyStats.latestDailyLow ?? null;
          dHigh8 = dailyStats.latestDailyHigh ?? null;
      } else if (!isBacktestPlaying) {
          const cachedDaily = klineDailyStore.getCachedKlinesSync(safeSymbol, 2);
          if (cachedDaily && cachedDaily.length > 0) {
              const lastRaw = cachedDaily[cachedDaily.length - 1];
              const dt = Number(lastRaw[0]);
              if (dt >= day00Utc && dt < dayEndUtc) {
                  const ro = parseFloat(lastRaw[1]);
                  const rh = parseFloat(lastRaw[2]);
                  const rl = parseFloat(lastRaw[3]);
                  if (Number.isFinite(ro) && ro > 0) dOpen8 = ro;
                  if (Number.isFinite(rh) && rh > 0) dHigh8 = rh;
                  if (Number.isFinite(rl) && rl > 0) dLow8 = rl;
              }
          }
      }

      const v8Open = v8Valid && v8 && v8.openPrice > 0 ? v8.openPrice : null;
      const v8Low = v8Valid && v8 && v8.lowPrice > 0 ? v8.lowPrice : null;
      const v8High = v8Valid && v8 && v8.highPrice > 0 ? v8.highPrice : null;

      let intraOpen8: number | null = null;
      let intraLow8: number | null = null;
      let intraHigh8: number | null = null;
      let intradayCoversOpen = false;
      if (fullData.length > 0 && tfMs > 0 && tfMs < 86_400_000) {
          const todayBars = fullData.filter(b => b.time >= day00Utc && b.time < dayEndUtc);
          if (todayBars.length > 0) {
              intradayCoversOpen = todayBars[0].time <= day00Utc + tfMs || fullData[0].time < day00Utc;
              if (intradayCoversOpen && todayBars[0].open > 0) {
                  intraOpen8 = todayBars[0].open;
              }
              for (let i = 0; i < todayBars.length; i++) {
                  const b = todayBars[i];
                  if (b.low > 0) intraLow8 = intraLow8 === null ? b.low : Math.min(intraLow8, b.low);
                  if (b.high > 0) intraHigh8 = intraHigh8 === null ? b.high : Math.max(intraHigh8, b.high);
              }
          }
      }

      const open8am: number | null = dOpen8 ?? v8Open ?? intraOpen8 ?? null;
      const hasFull8amWindow = dLow8 !== null || v8Low !== null || intradayCoversOpen;
      let low8am: number | null = null;
      let high8am: number | null = null;
      if (hasFull8amWindow) {
          const lowCandidates = [dLow8, v8Low, intraLow8, latestPrice].filter((v): v is number => v !== null && Number.isFinite(v) && v > 0);
          const highCandidates = [dHigh8, v8High, intraHigh8, latestPrice].filter((v): v is number => v !== null && Number.isFinite(v) && v > 0);
          if (lowCandidates.length > 0) low8am = Math.min(...lowCandidates);
          if (highCandidates.length > 0) high8am = Math.max(...highCandidates);
      }

      const chg8amPct: number | null =
          (latestPrice !== null && open8am !== null && open8am > 0)
              ? ((latestPrice - open8am) / open8am) * 100
              : null;
      const fromLow8amPct: number | null =
          (latestPrice !== null && low8am !== null && low8am > 0)
              ? ((latestPrice - low8am) / low8am) * 100
              : null;
      const fromHigh8amPct: number | null =
          (latestPrice !== null && high8am !== null && high8am > 0)
              ? ((latestPrice - high8am) / high8am) * 100
              : null;

      // 5) 定位信号K线（若无则仅以当前最新K线作为锚点计算前20根均额，比值安全显示 --）
      let signalIdx = -1;
      if (fullData.length > 0) {
          const explicitDir = (propDirection || propSide || '').toUpperCase();
          const hasExplicitDir =
              explicitDir === 'LONG' || explicitDir === 'BUY' || explicitDir === '多' ||
              explicitDir === 'SHORT' || explicitDir === 'SELL' || explicitDir === '空';
          const targetSigType: 'LONG' | 'SHORT' =
              (explicitDir === 'SHORT' || explicitDir === 'SELL' || explicitDir === '空') ? 'SHORT' : 'LONG';
          const isNativeTf = !initialTimeframe || timeframe === initialTimeframe;

          if (isTradeViewMode) {
              const entryCandleIdx = (entryTime && entryTime > 0) ? getCandleIdxFast(entryTime, fullData) : (fullData.length - 1);
              if (resolvedPositionSignalIdx !== -1 && isNativeTf) {
                  signalIdx = resolvedPositionSignalIdx;
              } else if (computedSignalsWithStats.length > 0) {
                  const sameDirBeforeEntry = computedSignalsWithStats.filter(
                      s => s.type === targetSigType && s.signalIdx !== undefined && s.signalIdx !== -1 && s.signalIdx <= entryCandleIdx + 1
                  );
                  const anySameDir = computedSignalsWithStats.filter(
                      s => s.type === targetSigType && s.signalIdx !== undefined && s.signalIdx !== -1
                  );
                  const chosen = sameDirBeforeEntry.length > 0
                      ? sameDirBeforeEntry[sameDirBeforeEntry.length - 1]
                      : (anySameDir.length > 0 ? anySameDir[anySameDir.length - 1] : computedSignalsWithStats[computedSignalsWithStats.length - 1]);
                  signalIdx = chosen.signalIdx ?? getCandleIdxFast(chosen.time, fullData);
              }
          } else {
              const focalTime: number | null = entryTime || appearedTime || (isNativeTf ? highlightTime : null) || null;
              signalIdx = focalTime ? getCandleIdxFast(focalTime, fullData) : -1;
              if (signalIdx === -1 && computedSignalsWithStats.length > 0) {
                  const dirMatched = (hasExplicitDir && isNativeTf)
                      ? computedSignalsWithStats.filter(s => s.type === targetSigType)
                      : [];
                  const pool = dirMatched.length > 0 ? dirMatched : computedSignalsWithStats;
                  const latest = pool[pool.length - 1];
                  signalIdx = latest.signalIdx ?? getCandleIdxFast(latest.time, fullData);
              }
          }
      }

      const hasSignalCandle = signalIdx >= 0 && signalIdx < fullData.length;
      const anchorIdx = hasSignalCandle ? signalIdx : (fullData.length > 0 ? fullData.length - 1 : -1);

      let prev20AvgQuoteVol: number | null = null;
      let prev20UsedCount = 0;
      let prev20AnyEstimated = false;
      if (anchorIdx > 0) {
          const start = Math.max(0, anchorIdx - 20);
          let sum = 0;
          let count = 0;
          for (let i = start; i < anchorIdx; i++) {
              const barQv = getBarQuoteVolume(fullData[i]);
              if (barQv.value > 0) {
                  sum += barQv.value;
                  count += 1;
                  if (barQv.estimated) prev20AnyEstimated = true;
              }
          }
          if (count > 0) {
              prev20AvgQuoteVol = sum / count;
              prev20UsedCount = count;
          }
      }

      const signalQvInfo = hasSignalCandle ? getBarQuoteVolume(fullData[signalIdx]) : { value: 0, estimated: false };
      const signalQuoteVol = signalQvInfo.value > 0 ? signalQvInfo.value : null;
      const signalToPrev20Ratio =
          hasSignalCandle && signalQuoteVol !== null && signalQuoteVol > 0 && prev20AvgQuoteVol !== null && prev20AvgQuoteVol > 0
              ? signalQuoteVol / prev20AvgQuoteVol
              : null;

      // 6) 回溯/区间最低点到现在天数 & 最低点到现在涨幅
      let effectiveLowPrice: number | null =
          dailyStats?.periodMinLow && dailyStats.periodMinLow > 0 ? dailyStats.periodMinLow : null;
      let effectiveLowTime: number | null =
          dailyStats?.periodMinLowTime && dailyStats.periodMinLowTime > 0 ? dailyStats.periodMinLowTime : null;
      let lowSourceLabel = '回溯日线区间';
      let isFromDailyPeriod = effectiveLowPrice !== null;

      if (isFromDailyPeriod && lastBar && Number.isFinite(lastBar.low) && lastBar.low > 0 && effectiveLowPrice !== null && lastBar.low < effectiveLowPrice) {
          effectiveLowPrice = lastBar.low;
          effectiveLowTime = lastBar.time;
          lowSourceLabel = '当前实时区间';
          isFromDailyPeriod = false;
      }

      if (effectiveLowPrice === null && fullData.length > 0) {
          let barMinLow: number | null = null;
          let barMinLowTime: number | null = null;
          for (let i = 0; i < fullData.length; i++) {
              const b = fullData[i];
              if (Number.isFinite(b.low) && b.low > 0 && (barMinLow === null || b.low < barMinLow)) {
                  barMinLow = b.low;
                  barMinLowTime = Number(b.time);
              }
          }
          if (barMinLow !== null) {
              effectiveLowPrice = barMinLow;
              effectiveLowTime = barMinLowTime;
              lowSourceLabel = '当前图表区间';
          }
      }

      if (effectiveLowPrice !== null && latestPrice !== null && latestPrice > 0 && latestPrice < effectiveLowPrice) {
          effectiveLowPrice = latestPrice;
          effectiveLowTime = lastBar ? Number(lastBar.time) : refMs;
          isFromDailyPeriod = false;
      }

      let lowToNowDays: number | null = null;
      let lowToNowExactDays: number | null = null;
      if (effectiveLowTime !== null && Number.isFinite(effectiveLowTime)) {
          const anchorNowTs =
              isBacktestPlaying && lastBar
                  ? Number(lastBar.time)
                  : lastBar && Number.isFinite(lastBar.time)
                      ? Math.max(Date.now(), Number(lastBar.time))
                      : Date.now();
          const diffDays = Math.max(0, (anchorNowTs - effectiveLowTime) / 86_400_000);
          lowToNowExactDays = diffDays;

          if (timeframe === '1d') {
              if (isFromDailyPeriod && dailyStats?.periodMinLowDays !== null && dailyStats?.periodMinLowDays !== undefined) {
                  lowToNowDays = dailyStats.periodMinLowDays;
              } else if (dailyStats?.latestDailyTime && isFromDailyPeriod) {
                  lowToNowDays = Math.max(0, Math.round((dailyStats.latestDailyTime - effectiveLowTime) / 86_400_000));
              } else {
                  lowToNowDays = Math.max(0, Math.floor(diffDays));
              }
          } else {
              lowToNowDays = Math.max(0, Math.floor(diffDays));
          }
      }

      const lowToNowPct: number | null =
          latestPrice !== null && latestPrice > 0 && effectiveLowPrice !== null && effectiveLowPrice > 0
              ? ((latestPrice - effectiveLowPrice) / effectiveLowPrice) * 100
              : null;

      return {
          latestPrice,
          quoteVol24h,
          quoteVol8am,
          open24h,
          low24h,
          high24h,
          chg24hPct,
          fromLow24hPct,
          fromHigh24hPct,
          open8am,
          low8am,
          high8am,
          chg8amPct,
          fromLow8amPct,
          fromHigh8amPct,
          prev20AvgQuoteVol,
          prev20UsedCount,
          prev20AnyEstimated,
          hasSignalCandle,
          signalQuoteVol,
          signalQuoteVolEstimated: signalQvInfo.estimated,
          signalToPrev20Ratio,
          effectiveLowPrice,
          effectiveLowTime,
          lowSourceLabel,
          lowToNowDays,
          lowToNowExactDays,
          lowToNowPct,
      };
  }, [
      symbol,
      dailyStats,
      vol8amTick,
      fullData,
      currentPrice,
      backtest?.isPlaying,
      propDirection,
      propSide,
      initialTimeframe,
      timeframe,
      isTradeViewMode,
      entryTime,
      appearedTime,
      highlightTime,
      resolvedPositionSignalIdx,
      computedSignalsWithStats,
      getCandleIdxFast,
  ]);


  // Viewport State
  const [visibleCount, setVisibleCount] = useState(200); 
  const [startIndex, setStartIndex] = useState(0); 
  const [hoverIndex, setHoverIndex] = useState<number | null>(null); 
  const [mouseY, setMouseY] = useState<number | null>(null); 
  const [isAutoScroll, setIsAutoScroll] = useState(true); 
  
  // Drag State
  const [isDragging, setIsDragging] = useState(false);

  // Measure State
  const [isMeasuring, setIsMeasuring] = useState(false);
  const [measureStart, setMeasureStart] = useState<{x: number, y: number, price: number, index: number} | null>(null);
  const [measureEnd, setMeasureEnd] = useState<{x: number, y: number, price: number, index: number} | null>(null);
  const dragStartX = useRef<number>(0);
  const startIndexRef = useRef<number>(0);

  const containerRef = useRef<HTMLDivElement>(null);
  const [dimensions, setDimensions] = useState({ width: 800, height: 500 });

  useEffect(() => {
    if (!containerRef.current) return;
    let animationFrameId: number;
    const observer = new ResizeObserver((entries) => {
      if (!entries || entries.length === 0) return;
      const { width, height } = entries[0].contentRect;
      cancelAnimationFrame(animationFrameId);
      animationFrameId = requestAnimationFrame(() => {
        const nextW = Math.round(width || 800);
        const nextH = Math.round(height || 500);
        setDimensions(prev => (prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH }));
      });
    });
    observer.observe(containerRef.current);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(animationFrameId);
    };
  }, []);

  // Recalculate signals whenever fullData or config changes
  useEffect(() => {
      if (fullData.length === 0 || !list2Config) {
          // If no config provided, fallback to props signals or empty
          if (signals.length > 0) {
              setComputedSignals(prev => {
                  if (JSON.stringify(prev) === JSON.stringify(signals)) return prev;
                  return signals;
              });
          }
          return;
      }

      // Re-run the core rule logic strictly according to the user settings (MaxLag)
      const closes = fullData.map(k => k.close);
      const highs = fullData.map(k => k.high);
      const lows = fullData.map(k => k.low);
      const opens = fullData.map(k => k.open);
      const volumes = fullData.map(k => k.volume);
      const timestamps = fullData.map(k => k.time);

      const maxScanLag = (source === 'list2' || source === 'list2_prewait')
          ? Math.max(list2Config.lookbackBars ?? 5, list2Config.newModeRetention ?? 9)
          : (list2Config.lookbackBars ?? 5);
      const results = analyzeList2Crossing(
          symbol, 
          timeframe, 
          closes, 
          highs, 
          lows, 
          opens, 
          volumes, 
          timestamps, 
          list2Config,
          maxScanLag
      );
      
      const allSignals: Signal[] = [];
      results.forEach(res => {
          if (res.isPreWaitEma30 || res.isWaitDivergencePending) return;
          if (res.crossingTimes) {
              res.crossingTimes.forEach(t => {
                  allSignals.push({ time: t, type: res.direction || 'LONG' });
              });
          }
      });

      // 🔒 若从列表5或当前持仓列表进入 (isTradeViewMode)，且持仓开仓时间较早（信号K线已超出最新 lookbackBars 窗口），
      // 额外针对开仓时间点 (entryTime) 所在历史切片回溯分析一次，确保持仓入场前的历史信号K线标记永不因时间推移而消失
      if (isTradeViewMode && entryTime && entryTime > 0) {
          const entryIdx = getCandleIdxFast(entryTime, fullData);
          if (entryIdx >= 35 && entryIdx < fullData.length - 1) {
              const histResults = analyzeList2Crossing(
                  symbol,
                  timeframe,
                  closes.slice(0, entryIdx + 1),
                  highs.slice(0, entryIdx + 1),
                  lows.slice(0, entryIdx + 1),
                  opens.slice(0, entryIdx + 1),
                  volumes.slice(0, entryIdx + 1),
                  timestamps.slice(0, entryIdx + 1),
                  list2Config,
                  Math.max(list2Config.lookbackBars ?? 5, 15)
              );
              histResults.forEach(res => {
                  if (res.crossingTimes) {
                      res.crossingTimes.forEach(t => {
                          const exists = allSignals.some(existing => Math.abs(existing.time - t) < 1000 && existing.type === (res.direction || 'LONG'));
                          if (!exists) {
                              allSignals.push({ time: t, type: res.direction || 'LONG' });
                          }
                      });
                  }
              });
          }
      }

      // 🔒 若持仓自身携带有精确匹配的信号K线 (resolvedPositionSignalIdx)，在原生周期下强制保留该信号K线标记
      if (resolvedPositionSignalIdx !== -1 && (!initialTimeframe || timeframe === initialTimeframe)) {
          const sigCandleData = fullData[resolvedPositionSignalIdx];
          if (sigCandleData) {
              const explicitDir = (propDirection || propSide || '').toUpperCase();
              const posType: 'LONG' | 'SHORT' = (explicitDir === 'SHORT' || explicitDir === 'SELL' || explicitDir === '空') ? 'SHORT' : 'LONG';
              const exists = allSignals.some(existing => Math.abs(existing.time - sigCandleData.time) < 1000 && existing.type === posType);
              if (!exists) {
                  allSignals.push({ time: sigCandleData.time, type: posType });
              }
          }
      }

      // NEW: Merge signals passed from parent (Scanner) to ensure consistency
      // Only merge if we are on the initial requested timeframe to avoid polluting other TFs
      if (timeframe === initialTimeframe && signals && signals.length > 0) {
          const e10Arr = calculateEMA(closes, 10);
          const e20Arr = calculateEMA(closes, 20);
          const e30Arr = calculateEMA(closes, 30);
          const e40Arr = calculateEMA(closes, 40);
          signals.forEach(s => {
              if (!isTradeViewMode && ((s as any).isPreWait || (s as any).isPreWaitEma30 || (s as any).isWaitDivergencePending)) {
                  return;
              }
              const rawType = (s.type || (s as any).direction || '').toUpperCase();
              const sType: 'LONG' | 'SHORT' = (rawType === 'LONG' || rawType === 'BUY' || rawType === '多') ? 'LONG' : 'SHORT';
              const normSignal = { ...s, type: sType };
              const sIdx = getCandleIdxFast(s.time, fullData);
              if (sIdx !== -1) {
                  const d = fullData[sIdx];
                  // 🔒 [USER MANDATORY RULE] 做多信号K线必须是阳线 (Close >= Open)，做空信号K线必须是阴线 (Close <= Open)
                  if (sType === 'LONG' && d.close < d.open && sIdx < fullData.length - 1) {
                      return;
                  }
                  if (sType === 'SHORT' && d.close > d.open && sIdx < fullData.length - 1) {
                      return;
                  }

                  if (!isTradeViewMode && sIdx >= 39) {
                      const val10 = e10Arr[sIdx - 9];
                      const val20 = e20Arr[sIdx - 19];
                      const val30 = e30Arr[sIdx - 29];
                      const val40 = e40Arr[sIdx - 39];
                      if (val10 === undefined || val20 === undefined || val30 === undefined || val40 === undefined) {
                          return;
                      }
                      const chartReqAlign = list2Config?.requireAlignment ?? false;
                      const chartReqMa = list2Config?.requireMaCross ?? false;
                      const chartReqCandle = list2Config?.requireCandleCross !== undefined ? list2Config.requireCandleCross : (list2Config?.requireCrossing ?? true);
                      const chartLogic = list2Config?.crossingDivergenceLogic || 'AND';
                      const chartNeedStrictAlign = chartReqAlign ? (chartLogic !== 'OR' || !chartReqMa) : (!chartReqCandle && !chartReqMa);
                      const isPureCandleCrossChart = chartReqCandle && !chartReqMa && !chartReqAlign;

                      // 🔒 铁律门禁：仅当要求均线穿越或均线发散时，校验信号K线 EMA10 立于 EMA20/30/40 三线最外侧；纯K线穿越不强制要求当根EMA10已处于最外侧
                      if (sType === 'LONG') {
                          if (!isPureCandleCrossChart && !(val10 > val20 && val10 > val30 && val10 > val40)) return;
                          if (chartNeedStrictAlign && !(val20 > val30 && val30 > val40)) return;
                      } else {
                          if (!isPureCandleCrossChart && !(val10 < val20 && val10 < val30 && val10 < val40)) return;
                          if (chartNeedStrictAlign && !(val20 < val30 && val30 < val40)) return;
                      }
                      if (!isPureCandleCrossChart) {
                          for (let f = sIdx + 1; f <= fullData.length - 2; f++) {
                              const f10 = e10Arr[f - 9];
                              const f20 = e20Arr[f - 19];
                              const f30 = e30Arr[f - 29];
                              const f40 = e40Arr[f - 39];
                              if (sType === 'LONG' && f10 !== undefined && ((f20 !== undefined && f10 <= f20) || (f30 !== undefined && f10 <= f30) || (f40 !== undefined && f10 <= f40))) {
                                  return;
                              }
                              if (sType === 'SHORT' && f10 !== undefined && ((f20 !== undefined && f10 >= f20) || (f30 !== undefined && f10 >= f30) || (f40 !== undefined && f10 >= f40))) {
                                  return;
                              }
                          }
                      }
                  } else if (sIdx >= 30) {
                      const val10 = e10Arr[sIdx - 9];
                      const val20 = e20Arr[sIdx - 19];
                      const val30 = e30Arr[sIdx - 29];
                      if (val10 !== undefined && val20 !== undefined) {
                          // 🔒 铁律门禁：做多信号所在K线绝不可处于空头死叉 (EMA10 < EMA20 且 EMA10 < EMA30)
                          if (sType === 'LONG' && val10 < val20 && (val30 === undefined || val10 < val30)) {
                              return;
                          }
                          // 做空信号所在K线绝不可处于多头金叉 (EMA10 > EMA20 且 EMA10 > EMA30)
                          if (sType === 'SHORT' && val10 > val20 && (val30 === undefined || val10 > val30)) {
                              return;
                          }
                      }
                  }
              }
              // Avoid exact duplicates
              const exists = allSignals.some(existing => Math.abs(existing.time - s.time) < 1000 && existing.type === sType);
              if (!exists) {
                  allSignals.push(normSignal);
              }
          });
      }

      // De-duplicate signals by time AND type (allow both Long and Short at same time)
      const uniqueSignals = Array.from(new Map(allSignals.map(item => [`${item.time}-${item.type}`, item])).values());
      setComputedSignals(prev => {
          if (JSON.stringify(prev) === JSON.stringify(uniqueSignals)) return prev;
          return uniqueSignals;
      });

  }, [fullData, serializedConfig, symbol, timeframe, isTradeViewMode, entryTime, resolvedPositionSignalIdx, initialTimeframe, propDirection, propSide]); // signals prop is merged along with position signal candle

  useEffect(() => {
    console.log("[KlineChart] Effect running with dependencies:", {symbol, timeframe, retryCount});
    let isMounted = true;
    let timerId: any;

    const fetchData = async (isInitialLoad: boolean) => {
        console.log(`[KlineChart] Fetching data for ${symbol} ${timeframe}, initial: ${isInitialLoad}, directMode: ${directMode}, time: ${new Date().toISOString()}`);
        
        // IF BACKTEST MODE: Use virtual data
        if (backtest && backtest.isPlaying) {
            if (isInitialLoad) setLoading(true);
            try {
                const klines = await backtest.fetchVirtualKlines(symbol, timeframe, 300);
                if (isMounted) {
                    const mappedKlines: KlineData[] = klines.map(k => {
                        const rawQv = Number((k as any).quoteVolume);
                        return {
                            time: k.time,
                            open: k.open,
                            high: k.high,
                            low: k.low,
                            close: k.close,
                            volume: k.volume,
                            quoteVolume: Number.isFinite(rawQv) && rawQv > 0 ? rawQv : undefined,
                        };
                    });
                    
                    const closes = mappedKlines.map(k => k.close);
                    const emas = {
                        10: calculateEMA(closes, 10),
                        20: calculateEMA(closes, 20),
                        30: calculateEMA(closes, 30),
                        40: calculateEMA(closes, 40),
                        80: calculateEMA(closes, 80)
                    };

                    setFullData(mappedKlines);
                    setEmaData(emas);
                    setError(null);
                    setLastUpdated(Date.now());

                    if (isInitialLoad) {
                        const defaultVisible = showAuditLines ? 120 : 200;
                        setVisibleCount(defaultVisible);
                        setStartIndex(Math.max(0, mappedKlines.length - defaultVisible));
                        setIsAutoScroll(true);
                    }
                }
            } catch (e) {
                console.error("[KlineChart] Backtest fetch error:", e);
                if (isMounted) setError("无法获取回测K线数据");
            } finally {
                if (isMounted) {
                    if (isInitialLoad) setLoading(false);
                    // In backtest mode, poll more frequently to sync with simulation
                    timerId = setTimeout(() => fetchData(false), 2000); 
                }
            }
            return;
        }

        // Fix missing USDT issue and strip Chinese parenthesis & direction suffixes
        const cleanRawSym = symbol.replace(/_(LONG|SHORT|多|空)$/i, '').replace(/[\(（][^\)）]*[\)）]/g, '').trim();
        const cleanSym = formatToBinanceSymbol(cleanRawSym) || (cleanRawSym.endsWith('USDT') ? cleanRawSym : `${cleanRawSym}USDT`);
        const safeSymbol = cleanSym.trim();

        // 🚀 0ms 瞬间秒开直调本地缓存通道 (优先直读持仓独立 300 根 K 线库 -> 多周期内存 -> 日K/初筛库)
        let cachedLocalKlines: any[] | null = positionKlineStore.getKlinesSync(safeSymbol, timeframe, 20) ||
                                              klineMultiTfStore.getKlinesSync(safeSymbol, timeframe, 20) ||
                                              klineDailyStore.getShortlistKlineSync(safeSymbol, timeframe, 20);
        if (!cachedLocalKlines && timeframe === '10m') {
            const cached5m = positionKlineStore.getKlinesSync(safeSymbol, '5m', 40) ||
                             klineMultiTfStore.getKlinesSync(safeSymbol, '5m', 40) ||
                             klineDailyStore.getShortlistKlineSync(safeSymbol, '5m', 40);
            if (cached5m && cached5m.length >= 40) {
                const synth = KLineSynthesizer.synthesize(cached5m, 10);
                if (synth && synth.length >= 20) {
                    cachedLocalKlines = synth;
                }
            }
        }
        if (!cachedLocalKlines && (timeframe === '1d' || timeframe === '1D')) {
            cachedLocalKlines = klineDailyStore.getCachedKlinesSync(safeSymbol, 30);
        }

        let hasLoadedFromLocal = false;
        let skipRestFetch = false;
        if (cachedLocalKlines && Array.isArray(cachedLocalKlines) && cachedLocalKlines.length >= 20) {
            const localMapped: KlineData[] = cachedLocalKlines
                .filter((k: any) => k && (k.time !== undefined || k[0] !== undefined))
                .map((k: any, kIdx: number) => {
                    const parsed = Number(k.time ?? k[0]);
                    const safeTime = (!isNaN(parsed) && parsed > 0) ? parsed : (Date.now() - (cachedLocalKlines!.length - kIdx) * 60000);
                    const parsedQv = parseFloat(k[7] ?? k.quoteVolume ?? k.quoteAssetVolume);
                    return {
                        time: safeTime,
                        open: parseFloat(k.open || k[1]) || 0,
                        high: parseFloat(k.high || k[2]) || 0,
                        low: parseFloat(k.low || k[3]) || 0,
                        close: parseFloat(k.close || k[4]) || 0,
                        volume: parseFloat(k.volume || k[5]) || 0,
                        quoteVolume: Number.isFinite(parsedQv) && parsedQv > 0 ? parsedQv : undefined,
                    };
                });

            // 叠加 Ticker 最新广播价到最新一根未收盘 K 线
            const liveTickerPrice = priceRegistry.getPrice(safeSymbol);
            const tfMs = timeframeToMs(timeframe);
            if (liveTickerPrice && liveTickerPrice > 0 && localMapped.length > 0 && tfMs > 0) {
                const lastIdx = localMapped.length - 1;
                const lastBar = localMapped[lastIdx];
                const curBucket = Math.floor(Date.now() / tfMs) * tfMs;
                if (lastBar.time === curBucket) {
                    localMapped[lastIdx] = {
                        ...lastBar,
                        high: Math.max(lastBar.high, liveTickerPrice),
                        low: Math.min(lastBar.low, liveTickerPrice),
                        close: liveTickerPrice
                    };
                }
            }

            const closes = localMapped.map(k => k.close);
            const emas = {
                10: calculateEMA(closes, 10),
                20: calculateEMA(closes, 20),
                30: calculateEMA(closes, 30),
                40: calculateEMA(closes, 40),
                80: calculateEMA(closes, 80)
            };

            setFullData(localMapped);
            setEmaData(emas);
            setError(null);
            setLoading(false); // ⚡ 瞬间消除 Loading，0ms 秒开呈现
            setLastUpdated(Date.now());
            hasLoadedFromLocal = true;

            if (isInitialLoad) {
                const defaultVisible = 200;
                setVisibleCount(defaultVisible);
                setStartIndex(Math.max(0, localMapped.length - defaultVisible));
                setIsAutoScroll(true);

                // 若持仓独立库已预存足量 (>=280根) 且时间新鲜，直接跳过冗余 REST 请求
                if (retryCount === 0 && localMapped.length >= 280 && tfMs > 0) {
                    const lastTime = localMapped[localMapped.length - 1].time;
                    const curBucket = Math.floor(Date.now() / tfMs) * tfMs;
                    const isFresh = (curBucket - lastTime) <= tfMs * 2;
                    if (isFresh && (positionKlineStore.isSymbolTfProtected(safeSymbol, timeframe) || binanceKlineWs.isProtectedStream(safeSymbol, timeframe))) {
                        skipRestFetch = true;
                    }
                }
            }
        }

        if (skipRestFetch) {
            return;
        }

        if (isInitialLoad && !hasLoadedFromLocal) {
            setLoading(true);
            setError(null);
        }

        try {
            console.log(`[KlineChart] Starting parallel race fetch for ${safeSymbol} (${timeframe})`);
            const { data: json, source } = await raceFetchKlines(safeSymbol, timeframe, limit);
            console.log(`[KlineChart] Winner of race: ${source}, loaded ${json.length} records`);
            
            if (isMounted) {
                if (Array.isArray(json) && json.length > 0) {
                    klineMultiTfStore.saveKlines(safeSymbol, timeframe, json);
                    const klines: KlineData[] = json
                        .filter((k: any) => k && (k.time !== undefined || k[0] !== undefined))
                        .map((k: any, kIdx: number) => {
                            const parsed = Number(k[0] ?? k.time);
                            const safeTime = (!isNaN(parsed) && parsed > 0) ? parsed : (Date.now() - (json.length - kIdx) * 60000);
                            const parsedQv = parseFloat(k[7] ?? k.quoteVolume ?? k.quoteAssetVolume);
                            return {
                                time: safeTime,
                                open: parseFloat(k[1] || k.open) || 0,
                                high: parseFloat(k[2] || k.high) || 0,
                                low: parseFloat(k[3] || k.low) || 0,
                                close: parseFloat(k[4] || k.close) || 0, 
                                volume: parseFloat(k[5] || k.volume) || 0,
                                quoteVolume: Number.isFinite(parsedQv) && parsedQv > 0 ? parsedQv : undefined,
                            };
                        });
                    
                    const closes = klines.map(k => k.close);
                    const emas = {
                        10: calculateEMA(closes, 10),
                        20: calculateEMA(closes, 20),
                        30: calculateEMA(closes, 30),
                        40: calculateEMA(closes, 40),
                        80: calculateEMA(closes, 80)
                    };

                    setFullData(klines);
                    setEmaData(emas);
                    setError(null);
                    setLastUpdated(Date.now());

                    if (isInitialLoad && !hasLoadedFromLocal) {
                        const defaultVisible = 200;
                        setVisibleCount(defaultVisible);
                        setStartIndex(Math.max(0, klines.length - defaultVisible));
                        setIsAutoScroll(true);
                    }
                } else {
                    throw new Error("Empty data returned");
                }
            }
        } catch (e: any) {
            console.warn(`[KlineChart] Failed to fetch real kline data for ${symbol}:`, e);
            if (isMounted) {
                if (isInitialLoad && !hasLoadedFromLocal) {
                    if (e.isInvalidSymbol || e.message?.includes("400")) {
                        setError(`交易对 ${symbol} 在币安暂未上市或不支持，暂无K线数据。`);
                    } else {
                        // 方案 1：保持在系统原生图表模式，提示网络加载重试，严禁自动静默切换到外部 TradingView 导致页面乱跳
                        setError(`网络连接响应稍慢，点击刷新即可重新获取 K 线数据。`);
                    }
                    setFullData([]);
                }
                setLoading(false);
            }
        } finally {
            if (isMounted) {
                if (isInitialLoad) setLoading(false);
                // 🔒 [锁定绝对不跳动]: 初始K线拉取完成后，全面交由 WebSocket 实时静默增量更新
                // 严禁启动周期性全量拉取覆盖 fullData，彻底消除 K 线图隔几秒跳动的问题
            }
        }
    };

    fetchData(true);
    return () => { 
        console.log(`[KlineChart] Effect cleanup for ${symbol}`);
        isMounted = false; 
        clearTimeout(timerId); 
    };
  }, [symbol, timeframe, retryCount]);

  // ⚡ [REALTIME_WEBSOCKET] Continuous Live K-Line Push Stream
  useEffect(() => {
    if (backtest) return;
    const safeSymbol = formatToBinanceSymbol(symbol);
    if (!safeSymbol) return;

    // Direct active subscribe on Binance Kline WebSocket
    binanceKlineWs.subscribe(safeSymbol, timeframe);

    const unsubscribe = binanceKlineWs.addListener((update: WsKlineUpdate) => {
      const updateSym = formatToBinanceSymbol(update.symbol);
      if (updateSym === safeSymbol && update.tf.toLowerCase() === timeframe.toLowerCase()) {
        setFullData((prev) => {
          if (!prev || prev.length === 0) return prev;
          const lastIdx = prev.length - 1;
          const last = prev[lastIdx];

          let updatedList: KlineData[];
          if (last.time === update.time) {
            // Real-time update of current in-progress candle
            const updatedCandle: KlineData = {
              time: update.time,
              open: update.open,
              high: Math.max(last.high, update.high),
              low: Math.min(last.low, update.low),
              close: update.close,
              volume: update.volume,
              quoteVolume: last.quoteVolume,
            };
            updatedList = [...prev.slice(0, lastIdx), updatedCandle];
          } else if (update.time > last.time) {
            // Brand new candle initialized via WS
            const newCandle: KlineData = {
              time: update.time,
              open: update.open,
              high: update.high,
              low: update.low,
              close: update.close,
              volume: update.volume,
            };
            updatedList = [...prev, newCandle];
            if (updatedList.length > 500) {
              updatedList = updatedList.slice(updatedList.length - 500);
            }
          } else {
            return prev;
          }

          // Recalculate EMA smoothly with real-time close prices
          const closes = updatedList.map((k) => k.close);
          const emas = {
            10: calculateEMA(closes, 10),
            20: calculateEMA(closes, 20),
            30: calculateEMA(closes, 30),
            40: calculateEMA(closes, 40),
            80: calculateEMA(closes, 80),
          };
          setEmaData(emas);
          return updatedList;
        });
      }
    });

    let lastTickerApplyAt = 0;
    const normSym = normalizeSymbol(safeSymbol).toUpperCase();
    const unsubscribeTicker = priceRegistry.registerListener(() => {
      const now = Date.now();
      if (now - lastTickerApplyAt < 200) return;
      const livePrice = priceRegistry.getPrice(normSym) ?? priceRegistry.getPrice(safeSymbol);
      const tfMs = timeframeToMs(timeframe);
      if (!livePrice || livePrice <= 0 || tfMs <= 0) return;
      lastTickerApplyAt = now;

      setFullData((prev) => {
        if (!prev || prev.length === 0) return prev;
        const lastIdx = prev.length - 1;
        const last = prev[lastIdx];
        const curBucket = Math.floor(now / tfMs) * tfMs;
        if (last.time !== curBucket) return prev;
        if (last.close === livePrice && livePrice <= last.high && livePrice >= last.low) {
          return prev;
        }
        const updatedCandle: KlineData = {
          ...last,
          high: Math.max(last.high, livePrice),
          low: Math.min(last.low, livePrice),
          close: livePrice,
        };
        const updatedList = [...prev.slice(0, lastIdx), updatedCandle];
        const closes = updatedList.map((k) => k.close);
        setEmaData({
          10: calculateEMA(closes, 10),
          20: calculateEMA(closes, 20),
          30: calculateEMA(closes, 30),
          40: calculateEMA(closes, 40),
          80: calculateEMA(closes, 80),
        });
        return updatedList;
      });
    });

    return () => {
      unsubscribe();
      unsubscribeTicker();
      // 活跃持仓受保护周期由 positionKlineStore 长驻守护，关闭弹窗不触发退订
      if (!binanceKlineWs.isProtectedStream(safeSymbol, timeframe)) {
        binanceKlineWs.unsubscribe(safeSymbol, timeframe);
      }
    };
  }, [symbol, timeframe, backtest]);

  // Auto-scroll
  useEffect(() => {
      if (fullData.length > 0 && isAutoScroll && !isDragging) {
          setStartIndex(Math.max(0, fullData.length - visibleCount));
      }
  }, [fullData.length, visibleCount, isAutoScroll, isDragging]);

  const visibleData = useMemo(() => {
      const end = Math.min(startIndex + visibleCount, fullData.length);
      return fullData.slice(startIndex, end);
  }, [fullData, startIndex, visibleCount]);

  const infoData = useMemo(() => {
      const targetIndex = hoverIndex !== null ? hoverIndex : (fullData.length - 1);
      const kline = fullData[targetIndex];
      if (!kline) return null;
      const getEma = (period: number) => {
          const arr = emaData[period];
          if (!arr) return 0;
          const offsetIdx = targetIndex - (period - 1);
          return (offsetIdx >= 0 && offsetIdx < arr.length) ? arr[offsetIdx] : null;
      };
      const amplitude = ((kline.high - kline.low) / kline.open) * 100;
      const e10 = getEma(10);
      const e20 = getEma(20);
      const e30 = getEma(30);
      const e40 = getEma(40);
      const e80 = getEma(80);

      let divergenceStatus: 'LONG' | 'SHORT' | null = null;
      if (e10 !== null && e20 !== null && e30 !== null && e40 !== null && e10 > 0 && e20 > 0 && e30 > 0 && e40 > 0) {
          if (e10 > e20 && e20 > e30 && e30 > e40) divergenceStatus = 'LONG';
          else if (e10 < e20 && e20 < e30 && e30 < e40) divergenceStatus = 'SHORT';
      }

      return {
          kline, amplitude,
          ema10: e10, ema20: e20, ema30: e30, ema40: e40, ema80: e80,
          divergenceStatus
      };
  }, [fullData, emaData, hoverIndex]);

  const onEmaSnapshotRef = useRef(onEmaSnapshot);
  onEmaSnapshotRef.current = onEmaSnapshot;

  useEffect(() => {
      if (!onEmaSnapshotRef.current) return;
      if (fullData.length === 0) {
          onEmaSnapshotRef.current(null);
          return;
      }
      const lastIdx = fullData.length - 1;
      const lastKline = fullData[lastIdx];
      const getLatestEma = (period: number): number | null => {
          const arr = emaData[period];
          if (!arr) return null;
          const offsetIdx = lastIdx - (period - 1);
          const val = (offsetIdx >= 0 && offsetIdx < arr.length) ? arr[offsetIdx] : null;
          return typeof val === 'number' && Number.isFinite(val) ? val : null;
      };
      onEmaSnapshotRef.current({
          symbol,
          timeframe,
          ema10: getLatestEma(10),
          ema20: getLatestEma(20),
          ema30: getLatestEma(30),
          ema40: getLatestEma(40),
          close: Number(lastKline?.close || 0),
          time: Number(lastKline?.time || 0)
      });
  }, [symbol, timeframe, fullData, emaData]);

  // Mouse Handlers
  const handleMouseDown = (e: React.MouseEvent) => {
      setIsDragging(true);
      setIsAutoScroll(false); 
      dragStartX.current = e.clientX;
      startIndexRef.current = startIndex;
  };
  const handleMouseMove = (e: React.MouseEvent) => {
      if (!containerRef.current || fullData.length === 0) return;
      const rect = containerRef.current.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const width = rect.width;
      const paddingRight = 80; 
      const chartWidth = width - paddingRight;
      const rightBuffer = 20;
      const effectiveCount = visibleCount + rightBuffer;
      setMouseY(y);
      if (x >= 0 && x <= chartWidth) {
          const ratio = x / chartWidth;
          const relativeIdx = Math.floor(ratio * effectiveCount);
          const actualIdx = startIndex + relativeIdx;
          if (actualIdx >= startIndex && actualIdx < startIndex + visibleCount && actualIdx < fullData.length) {
              setHoverIndex(actualIdx);
          } else { setHoverIndex(null); }
      } else { setHoverIndex(null); }
      if (isDragging) {
          const deltaX = e.clientX - dragStartX.current;
          const candleWidth = chartWidth / visibleCount;
          const deltaCandles = Math.round(deltaX / candleWidth);
          let newStart = startIndexRef.current - deltaCandles;
          newStart = Math.max(0, newStart);
          newStart = Math.min(newStart, fullData.length - visibleCount);
          setStartIndex(newStart);
      }
  };
  const handleMouseUp = () => setIsDragging(false);
  const handleResetToLatest = () => { setIsAutoScroll(true); setStartIndex(Math.max(0, fullData.length - visibleCount)); };
  const handleWheel = (e: React.WheelEvent) => {
      e.preventDefault(); // Prevent page scroll
      const delta = Math.sign(e.deltaY); 
      // Scale zoom speed by current visible count for smoother feel
      const zoomStep = Math.max(2, Math.floor(visibleCount / 20));
      let newCount = visibleCount + (delta * zoomStep * 2);
      newCount = Math.max(MIN_CANDLES_VISIBLE, Math.min(newCount, MAX_CANDLES_VISIBLE));
      
      if (newCount !== visibleCount) {
          // Adjust start index to keep the right side mostly fixed while zooming
          let newStart = startIndex + (delta > 0 ? -Math.floor(zoomStep) : Math.floor(zoomStep)); 
          newStart = Math.max(0, Math.min(newStart, fullData.length - newCount));
          setVisibleCount(newCount);
          setStartIndex(newStart);
          setIsAutoScroll(false); 
      }
  };

  // 🔒 LOCKED_MODULE: TRADE_LOGS_KLINE_MARKERS
  // Trade Logs Marker Logic (仅在从列表5、持仓列表、交易日志等交易相关入口进入时标记)
  const tradeMarkers = useMemo(() => {
      if (!isTradeViewMode) return [];
      interface ResolvedMarker {
          time: number;
          type: string;
          label: string;
          actionText: string;
          direction: 'LONG' | 'SHORT';
          price?: number;
      }
      const markers: ResolvedMarker[] = [];
      
      // Load trade logs from props or fallback to localStorage if props are empty
      let logsToScan = tradeLogs;
      if (!logsToScan || logsToScan.length === 0) {
          try {
              const saved = localStorage.getItem('SAVIOR_TRADELOGS') || localStorage.getItem('SAVIOR_TRADELOGS_LIVE') || localStorage.getItem('SAVIOR_TRADELOGS_SIM');
              if (saved) {
                  const parsed = JSON.parse(saved);
                  if (Array.isArray(parsed)) {
                      logsToScan = parsed;
                  }
              }
          } catch (e) {}
      }
      if (!logsToScan || logsToScan.length === 0) return markers;

      const normTarget = normalizeSymbol(symbol);
      const matchedLogs = logsToScan.filter(l => {
          if (!l || !l.symbol) return false;
          const normL = normalizeSymbol(l.symbol);
          return normL === normTarget || l.symbol.toUpperCase() === symbol.toUpperCase() || normL === symbol.toUpperCase();
      });

      const resolveDirection = (l: TradeLog | any, fallbackText?: string): '多' | '空' => {
          const rawDir = (l.direction || l.side || '') as string;
          if (rawDir === PositionSide.SHORT || rawDir === 'SHORT' || rawDir === '空') return '空';
          if (rawDir === PositionSide.LONG || rawDir === 'LONG' || rawDir === '多') return '多';

          const allText = `${l.exit_reason || ''} ${l.entry_id || ''} ${fallbackText || ''} ${l.events?.map((e: any) => `${e.action || ''} ${e.reason || ''}`).join(' ') || ''}`;
          if (/做空|空单|平空|空头|\(空\)|_SHORT_/i.test(allText)) return '空';
          if (/做多|多单|平多|多头|\(多\)|_LONG_/i.test(allText)) return '多';

          if (rawDir === 'BUY') {
              if (l.status === 'CLOSED' || l.entry_id?.includes('_cut_') || /砍仓|减仓|平仓|断臂|止损|止盈/.test(allText)) {
                  return '空';
              }
              return '多';
          }
          if (rawDir === 'SELL') {
              if (l.status === 'CLOSED' || l.entry_id?.includes('_cut_') || /砍仓|减仓|平仓|断臂|止损|止盈/.test(allText)) {
                  return '多';
              }
              return '空';
          }

          if (allText.includes('空')) return '空';
          return '多';
      };

      const formatUsdtBadge = (cost?: number, qty?: number, price?: number): string => {
          let val = cost;
          if ((val === undefined || isNaN(val) || val <= 0) && qty && qty > 0) {
              val = (price && price > 0) ? qty * price : qty;
          }
          if (val === undefined || isNaN(val) || val <= 0) return '';
          const rounded = Math.round(val);
          if (Math.abs(val - rounded) < 0.2) {
              return `（${rounded}U）`;
          }
          return `（${val.toFixed(1)}U）`;
      };

      matchedLogs.forEach(l => {
          const dirLabel = resolveDirection(l);
          const isHedge = (
              l.is_hedge === true ||
              !!l.main_entry_id ||
              l.entry_id?.startsWith('HEDGE_') ||
              (l.exit_reason?.startsWith('防爆对冲') && !l.exit_reason?.includes('原仓位'))
          ) && !(l.exit_reason?.includes('原仓位') || l.events?.some((e: any) => e.action?.includes('原仓位') || e.action?.includes('实盘开仓') || e.action?.includes('主仓开仓')));

          const isRefill = l.entry_id?.includes('_refill_') || (l.exit_reason?.includes('补仓') && !l.exit_reason?.includes('砍仓'));
          const isCut = !isRefill && (l.entry_id?.includes('_cut_') || l.entry_id?.includes('_amputate_') || /砍仓|断臂砍仓|部分止损|减仓/i.test(l.exit_reason || ''));
          const isClear = (
              !isCut && !isRefill && (
                  /解套|断臂全清|断臂盈利清仓|对冲清仓|防爆安全|成对清仓|双向清仓|保本清仓/i.test(l.exit_reason || '')
              )
          );

          const direction: 'LONG' | 'SHORT' = dirLabel === '多' ? 'LONG' : 'SHORT';

          if (isCut) {
              // 砍仓标记：区分原仓位砍仓与防爆对冲砍仓 (直接对齐交易日志表格行)
              const cutTime = l.exit_timestamp || l.entry_timestamp;
              if (cutTime) {
                  const prefix = isHedge ? '防爆对冲砍仓' : '原仓位砍仓';
                  const uBadge = formatUsdtBadge(l.cost_usdt, l.current_amount, l.exit_price || l.entry_price);
                  const actionText = `${prefix}${uBadge}`;
                  markers.push({ 
                      time: cutTime, 
                      type: 'HEDGE_CUT', 
                      label: `${prefix}(${dirLabel})`, 
                      actionText,
                      direction,
                      price: l.exit_price || l.entry_price 
                  });
              }
          } else if (isRefill) {
              // 补仓标记：区分原仓位补仓与防爆对冲补仓 (直接对齐交易日志表格行)
              const refillTime = l.entry_timestamp || l.exit_timestamp;
              if (refillTime) {
                  const prefix = isHedge ? '防爆对冲补仓' : '原仓位补仓';
                  const uBadge = formatUsdtBadge(l.cost_usdt, l.current_amount, l.entry_price || l.exit_price);
                  const actionText = `${prefix}${uBadge}`;
                  markers.push({ 
                      time: refillTime, 
                      type: 'HEDGE_REFILL', 
                      label: `${prefix}(${dirLabel})`, 
                      actionText,
                      direction,
                      price: l.entry_price || l.exit_price 
                  });
              }
          } else {
              // 普通开仓 / 防爆对冲开仓
              if (l.entry_timestamp) {
                  const uBadge = formatUsdtBadge(l.cost_usdt, l.current_amount, l.entry_price);
                  if (isHedge) {
                      const actionText = dirLabel === '多' ? `防爆对冲多开仓${uBadge}` : `防爆对冲空开仓${uBadge}`;
                      markers.push({ 
                          time: l.entry_timestamp, 
                          type: 'HEDGE_OPEN', 
                          label: `防爆对冲(${dirLabel})`, 
                          actionText,
                          direction,
                          price: l.entry_price 
                      });
                  } else {
                      const actionText = dirLabel === '多' ? `做多开仓${uBadge}` : `做空开仓${uBadge}`;
                      markers.push({ 
                          time: l.entry_timestamp, 
                          type: 'OPEN', 
                          label: `开仓(${dirLabel})`, 
                          actionText,
                          direction,
                          price: l.entry_price 
                      });
                  }
              }
              // 普通平仓 / 对冲清仓
              if (l.exit_timestamp && l.status === 'CLOSED') {
                  if (isClear) {
                      markers.push({ 
                          time: l.exit_timestamp, 
                          type: 'HEDGE_CLEAR', 
                          label: `防爆对冲清仓(${dirLabel})`, 
                          actionText: '防爆对冲清仓',
                          direction,
                          price: l.exit_price || l.entry_price || 0 
                      });
                  } else if (l.profit_usdt !== undefined && l.profit_usdt >= 0) {
                      const pnlBadge = l.profit_usdt > 0 ? `（+${l.profit_usdt.toFixed(1)}U）` : '';
                      markers.push({ 
                          time: l.exit_timestamp, 
                          type: 'PROFIT_CLOSE', 
                          label: `盈利平仓(${dirLabel})`, 
                          actionText: `盈利平${dirLabel}${pnlBadge}`,
                          direction,
                          price: l.exit_price || l.entry_price || 0 
                      });
                  } else {
                      const lossVal = l.profit_usdt !== undefined ? Math.abs(l.profit_usdt) : 0;
                      const pnlBadge = lossVal > 0 ? `（-${lossVal.toFixed(1)}U）` : '';
                      markers.push({ 
                          time: l.exit_timestamp, 
                          type: 'LOSS_CLOSE', 
                          label: `止损平仓(${dirLabel})`, 
                          actionText: `止损平${dirLabel}${pnlBadge}`,
                          direction,
                          price: l.exit_price || l.entry_price || 0 
                      });
                  }
              }
          }
      });

      // 🔒 严格时空去重：同一时间窗口(±2500ms)内同一方向的同类动作，强制只保留1个主流水记录
      // 彻底消除由于事件子列表折算造成的幽灵重复项 (如 9U 与 8.7U、0U 并存问题)
      const uniqueMarkers: ResolvedMarker[] = [];
      markers.forEach(m => {
          const existingIdx = uniqueMarkers.findIndex(existing => {
              const timeDiff = Math.abs(existing.time - m.time);
              if (timeDiff <= 2500) {
                  if (existing.direction === m.direction) {
                      if (existing.actionText.includes('砍仓') && m.actionText.includes('砍仓')) return true;
                      if (existing.actionText.includes('补仓') && m.actionText.includes('补仓')) return true;
                      if (existing.actionText.includes('开仓') && m.actionText.includes('开仓')) return true;
                      if (existing.type === m.type) return true;
                  }
              }
              return false;
          });

          if (existingIdx === -1) {
              uniqueMarkers.push(m);
          } else {
              const existing = uniqueMarkers[existingIdx];
              // 优先保留带有准确价格与正金额的权威流水
              if ((!existing.price || existing.price === 0) && m.price && m.price > 0) {
                  uniqueMarkers[existingIdx] = m;
              } else if (existing.actionText.includes('0U') && !m.actionText.includes('0U')) {
                  uniqueMarkers[existingIdx] = m;
              }
          }
      });

      return uniqueMarkers.sort((a, b) => a.time - b.time);
  }, [tradeLogs, symbol, isTradeViewMode]);
  
  const getCandleIdx = (time: number) => {
      return getCandleIdxFast(time, fullData);
  };
  
  const renderChart = () => {
      if (visibleData.length === 0) return null;
      const { width, height } = dimensions;
      if (width === 0 || height === 0) return null;

      const chartHeight = height * 0.8;
      const volumeHeight = height * 0.2;
      const padding = { top: 30, right: 80, bottom: 20, left: 0 };
      const rightBuffer = 20;
      const effectiveCount = visibleCount + rightBuffer;

      let minPrice = Infinity, maxPrice = -Infinity, maxVol = 0;
      visibleData.forEach(d => {
          if (d.low < minPrice) minPrice = d.low;
          if (d.high > maxPrice) maxPrice = d.high;
          if (d.volume > maxVol) maxVol = d.volume;
      });
      
      // Ensure Entry Price and Extra Lines / Defense / Breakout lines are visible in scale
      if (entryPrice && entryPrice > 0) {
          minPrice = Math.min(minPrice, entryPrice * 0.995);
          maxPrice = Math.max(maxPrice, entryPrice * 1.005);
      }
      
      if (extraLines && extraLines.length > 0) {
          extraLines.forEach(line => {
              if (line.price && line.price > 0) {
                  minPrice = Math.min(minPrice, line.price * 0.995);
                  maxPrice = Math.max(maxPrice, line.price * 1.005);
              }
          });
      }
      
      const priceRange = maxPrice - minPrice;
      minPrice -= priceRange * 0.05; maxPrice += priceRange * 0.05;
      const safePriceRange = (maxPrice - minPrice) || 1; 

      const getX = (index: number) => (index / effectiveCount) * (width - padding.right);
      const getY = (price: number) => chartHeight - ((price - minPrice) / safePriceRange) * (chartHeight - padding.top) + padding.top;
      const getPriceByY = (y: number) => {
          const ratio = (chartHeight - y + padding.top) / (chartHeight - padding.top);
          return minPrice + ratio * safePriceRange;
      };
      const candleWidth = Math.max(1, (width - padding.right) / effectiveCount * 0.7);

      const candles = visibleData.map((d, i) => {
          const x = getX(i);
          const yOpen = getY(d.open);
          const yClose = getY(d.close);
          const yHigh = getY(d.high);
          const yLow = getY(d.low);
          if (isNaN(x) || isNaN(yOpen) || isNaN(yClose) || isNaN(yHigh) || isNaN(yLow)) return null;
          const isUp = d.close >= d.open;
          const color = isUp ? COLOR_UP : COLOR_DOWN;
          const vHeight = maxVol > 0 ? (d.volume / maxVol) * (volumeHeight - 5) : 0;
          const vy = height - padding.bottom - vHeight;
          const safeKey = (d && d.time !== undefined && !isNaN(d.time) && d.time > 0)
              ? `candle-${d.time}-${startIndex + i}`
              : `candle-idx-${startIndex + i}`;
          return (
              <g key={safeKey}>
                  <rect x={x} y={vy} width={candleWidth} height={vHeight} fill={color} opacity={0.3} />
                  <line x1={x + candleWidth/2} y1={yHigh} x2={x + candleWidth/2} y2={yLow} stroke={color} strokeWidth={1} />
                  <rect x={x} y={Math.min(yOpen, yClose)} width={candleWidth} height={Math.max(1, Math.abs(yOpen - yClose))} fill={color} />
              </g>
          );
      });

      const renderEMA = (period: number, color: string) => {
          const arr = emaData[period];
          if (!arr) return null;
          let dPath = "";
          let first = true;
          visibleData.forEach((d, i) => {
              const fullIdx = startIndex + i;
              const emaIdx = fullIdx - (period - 1);
              if (emaIdx >= 0 && emaIdx < arr.length) {
                  const val = arr[emaIdx];
                  if (val !== undefined && !isNaN(val)) {
                      const x = getX(i) + candleWidth / 2;
                      const y = getY(val);
                      if (!isNaN(x) && !isNaN(y)) {
                          if (first) { dPath += `M ${x} ${y}`; first = false; } else { dPath += ` L ${x} ${y}`; }
                      }
                  }
              }
          });
          return dPath ? <path d={dPath} fill="none" stroke={color} strokeWidth={1.5} /> : null;
      };

      const yLabels = [0, 0.2, 0.4, 0.6, 0.8, 1].map((pct, pIdx) => {
          const val = maxPrice - (pct * safePriceRange);
          const y = getY(val);
          if (isNaN(y)) return null;
          return (
              <g key={`ylabel-${pIdx}-${pct}`}>
                  <line x1={0} y1={y} x2={width - padding.right} stroke={COLOR_GRID} strokeDasharray="3 3" />
                  <text x={width - 75} y={y + 3} fill={COLOR_TEXT} fontSize="9" style={{ fontFamily: 'monospace' }}>{val.toFixed(8)}</text>
              </g>
          );
      });

      // -------------------------------------------------------------
      // Precise Signal Markers & Defense/Breakout Ray Calculations
      // -------------------------------------------------------------
      const signalMarkers: React.ReactNode[] = [];
      let signalsToShow = [...computedSignalsWithStats];

      // Identify the single Focal Signal to anchor defense & breakout lines
      let focalIdx = -1;
      if (isTradeViewMode) {
          // 列表5与当前持仓列表进入时：优先锁定真实信号K线 (resolvedPositionSignalIdx)，其次锁定开仓前同向信号K线，避免误把实盘成交时间(entryTime)当成信号K线
          const explicitDir = (propDirection || propSide || '').toUpperCase();
          const targetSigType: 'LONG' | 'SHORT' = (explicitDir === 'SHORT' || explicitDir === 'SELL' || explicitDir === '空') ? 'SHORT' : 'LONG';
          const entryCandleIdx = (entryTime && entryTime > 0) ? getCandleIdxFast(entryTime, fullData) : (fullData.length - 1);

          if (resolvedPositionSignalIdx !== -1 && (!initialTimeframe || timeframe === initialTimeframe)) {
              focalIdx = resolvedPositionSignalIdx;
          } else if (signalsToShow.length > 0) {
              const sameDirBeforeEntry = signalsToShow.filter(s => s.type === targetSigType && s.signalIdx !== undefined && s.signalIdx !== -1 && s.signalIdx <= entryCandleIdx + 1);
              const anySameDir = signalsToShow.filter(s => s.type === targetSigType && s.signalIdx !== undefined && s.signalIdx !== -1);
              const chosen = sameDirBeforeEntry.length > 0
                  ? sameDirBeforeEntry[sameDirBeforeEntry.length - 1]
                  : (anySameDir.length > 0 ? anySameDir[anySameDir.length - 1] : signalsToShow[signalsToShow.length - 1]);
              focalIdx = chosen.signalIdx ?? getCandleIdxFast(chosen.time, fullData);
          } else if (divergenceMarkers.length > 0) {
              const sameDirDivBeforeEntry = divergenceMarkers.filter(m => m.direction === targetSigType && m.index <= entryCandleIdx + 1);
              const anySameDirDiv = divergenceMarkers.filter(m => m.direction === targetSigType);
              const chosenDiv = sameDirDivBeforeEntry.length > 0
                  ? sameDirDivBeforeEntry[sameDirDivBeforeEntry.length - 1]
                  : (anySameDirDiv.length > 0 ? anySameDirDiv[anySameDirDiv.length - 1] : divergenceMarkers[divergenceMarkers.length - 1]);
              if (chosenDiv) {
                  focalIdx = chosenDiv.index;
              }
          }

          // 确保 focalIdx 对应的信号K线始终存在于 signalsToShow 中，从而必渲染“做多信号 / 做空信号”标记
          if (focalIdx !== -1 && focalIdx < fullData.length && !signalsToShow.some(s => s.signalIdx === focalIdx)) {
              const fd = fullData[focalIdx];
              signalsToShow.push({
                  time: fd.time,
                  type: targetSigType,
                  signalIdx: focalIdx
              });
          }
      } else {
          const explicitDir = (propDirection || propSide || '').toUpperCase();
          const hasExplicitDir = explicitDir === 'LONG' || explicitDir === 'BUY' || explicitDir === '多' || explicitDir === 'SHORT' || explicitDir === 'SELL' || explicitDir === '空';
          const targetSigType: 'LONG' | 'SHORT' = (explicitDir === 'SHORT' || explicitDir === 'SELL' || explicitDir === '空') ? 'SHORT' : 'LONG';
          const isNativeTf = !initialTimeframe || timeframe === initialTimeframe;

          let focalTime: number | null = entryTime || appearedTime || (isNativeTf ? highlightTime : null) || null;
          focalIdx = focalTime ? getCandleIdxFast(focalTime, fullData) : -1;

          if (focalIdx === -1 && signalsToShow.length > 0) {
              const dirMatched = (hasExplicitDir && isNativeTf)
                  ? signalsToShow.filter(s => s.type === targetSigType)
                  : [];
              const pool = dirMatched.length > 0 ? dirMatched : signalsToShow;
              const latest = pool[pool.length - 1];
              focalIdx = latest.signalIdx ?? getCandleIdxFast(latest.time, fullData);
          }
          if (focalIdx === -1 && (showAuditLines || source === 'list4' || propList4Config) && fullData.length > 0) {
              focalIdx = fullData.length - 1;
          }

          // 确保在原生周期且明确传入方向 (如列表2点击“空”信号进入) 时，focalIdx 对应的信号K线标记必然存在且方向严格一致
          if (focalIdx !== -1 && focalIdx < fullData.length && hasExplicitDir && isNativeTf) {
              const existingAtFocal = signalsToShow.find(s => s.signalIdx === focalIdx);
              if (!existingAtFocal) {
                  const fd = fullData[focalIdx];
                  signalsToShow.push({
                      time: fd.time,
                      type: targetSigType,
                      signalIdx: focalIdx
                  });
              } else if (existingAtFocal.type !== targetSigType) {
                  existingAtFocal.type = targetSigType;
              }
          }
      }

      // Calculate the exact prices for the focal signal
      let focalDefensePrice: number | null = null;
      let focalBreakoutPrice: number | null = null;
      let focalIsLong = true;
      let focalMidlinePct = 80;
      let focalBreakoutPct = 10;
      let focalX: number | null = null;

      if (focalIdx !== -1 && focalIdx < fullData.length) {
          const fd = fullData[focalIdx];
          const matchedSig = signalsToShow.find(s => s.signalIdx === focalIdx);

          // 🔒 精准决策多空方向（避免被历史死叉反向篡改）
          const explicitDir = (propDirection || propSide || '').toUpperCase();
          if (explicitDir === 'LONG' || explicitDir === 'BUY' || explicitDir === '多') {
              focalIsLong = true;
          } else if (explicitDir === 'SHORT' || explicitDir === 'SELL' || explicitDir === '空') {
              focalIsLong = false;
          } else if (extraLines && extraLines.length > 0) {
              const hasLongExtra = extraLines.some(l => l.label && (l.label.includes('多') || l.label.includes('LONG') || l.label.includes('买')));
              const hasShortExtra = extraLines.some(l => l.label && (l.label.includes('空') || l.label.includes('SHORT') || l.label.includes('卖')));
              if (hasLongExtra && !hasShortExtra) focalIsLong = true;
              else if (hasShortExtra && !hasLongExtra) focalIsLong = false;
              else if (matchedSig) focalIsLong = matchedSig.type === 'LONG';
              else focalIsLong = true;
          } else if (matchedSig) {
              focalIsLong = matchedSig.type === 'LONG';
          } else {
              focalIsLong = true;
          }

          const amp = fd.high - fd.low;
          const safeAmp = amp > (fd.close * 0.0005) ? amp : (fd.close * 0.0005);

          focalMidlinePct = matchedSig?.midlineThreshold ?? (propList4Config?.midlineThreshold ?? 80);
          focalBreakoutPct = matchedSig?.breakoutThreshold ?? (propList4Config?.breakoutThreshold ?? 10);

          const triggerExtra = extraLines?.find(l => l.label && (l.label.includes('TRIGGER') || l.label.includes('攻') || l.label.includes('突破')));
          const defenseExtra = extraLines?.find(l => l.label && (l.label.includes('DEFENSE') || l.label.includes('守') || l.label.includes('防守')));

          focalBreakoutPrice = (triggerExtra && triggerExtra.price > 0)
              ? triggerExtra.price
              : (focalIsLong ? fd.high + safeAmp * (focalBreakoutPct / 100) : fd.low - safeAmp * (focalBreakoutPct / 100));

          focalDefensePrice = (defenseExtra && defenseExtra.price > 0)
              ? defenseExtra.price
              : (focalIsLong ? fd.high - safeAmp * (focalMidlinePct / 100) : fd.low + safeAmp * (focalMidlinePct / 100));

          if (focalIdx >= startIndex && focalIdx < startIndex + visibleCount) {
              focalX = getX(focalIdx - startIndex) + candleWidth / 2;
          }
      }

      // 🎯 通用标记空间布局与避障计算函数 (纵向保留1~3厘米距离，避开K线及EMA均线，多在下方，空在上方)
      const placedLongMarkerLabels: { x: number; tier: number }[] = [];
      const placedShortMarkerLabels: { x: number; tier: number }[] = [];

      const getLabelTierForX = (x: number, isLong: boolean) => {
          const arr = isLong ? placedLongMarkerLabels : placedShortMarkerLabels;
          const colliding = arr.filter(p => Math.abs(x - p.x) < 45);
          const tier = colliding.length > 0 ? Math.max(...colliding.map(p => p.tier)) + 1 : 0;
          arr.push({ x, tier });
          return tier;
      };

      const getMarkerLayout = (
          candleIdx: number,
          dir: 'LONG' | 'SHORT',
          candle: { high: number; low: number },
          tier: number = 0
      ) => {
          const gap1to3cm = 48; // 纵向靠近K线的一端保留1~3厘米(~48px)距离
          const tierSpacing = tier * 38; // 每多一层预留 1 厘米 (~38px) 的避障间距
          const yHigh = getY(candle.high);
          const yLow = getY(candle.low);

          if (dir === 'LONG') {
              // 多方标记：置于K线及所有EMA均线下方
              let lowestEmaY = yLow;
              [10, 20, 30, 40, 80].forEach(p => {
                  const arr = emaData[p];
                  if (!arr) return;
                  for (let offset = -2; offset <= 2; offset++) {
                      const sIdx = candleIdx + offset;
                      const eIdx = sIdx - (p - 1);
                      if (eIdx >= 0 && eIdx < arr.length) {
                          const val = arr[eIdx];
                          if (val !== undefined && !isNaN(val)) {
                              const yE = getY(val);
                              if (!isNaN(yE) && yE > lowestEmaY) {
                                  lowestEmaY = yE;
                              }
                          }
                      }
                  }
              });

              const dashStartY = yLow + gap1to3cm + tierSpacing;
              const labelY = Math.min(chartHeight - 12, Math.max(dashStartY + 26, lowestEmaY + 28 + tierSpacing));
              const dashEndY = Math.max(dashStartY, labelY - 6);

              return {
                  dashStartY,
                  dashEndY,
                  labelY,
                  hasDashedLine: dashEndY > dashStartY
              };
          } else {
              // 空方标记：置于K线及所有EMA均线上方
              let highestEmaY = yHigh;
              [10, 20, 30, 40, 80].forEach(p => {
                  const arr = emaData[p];
                  if (!arr) return;
                  for (let offset = -2; offset <= 2; offset++) {
                      const sIdx = candleIdx + offset;
                      const eIdx = sIdx - (p - 1);
                      if (eIdx >= 0 && eIdx < arr.length) {
                          const val = arr[eIdx];
                          if (val !== undefined && !isNaN(val)) {
                              const yE = getY(val);
                              if (!isNaN(yE) && yE < highestEmaY) {
                                  highestEmaY = yE;
                              }
                          }
                      }
                  }
              });

              const dashStartY = yHigh - gap1to3cm - tierSpacing;
              const labelY = Math.max(padding.top + 12, Math.min(dashStartY - 26, highestEmaY - 28 - tierSpacing));
              const dashEndY = Math.min(dashStartY, labelY + 6);

              return {
                  dashStartY,
                  dashEndY,
                  labelY,
                  hasDashedLine: dashEndY < dashStartY
              };
          }
      };

      // 1. List 2 Divergence (发散) Visual Markers - Processed first to occupy Tier 0 (closer to K-line)
      const divergenceVisuals: React.ReactNode[] = [];
      if (showDivergenceMarkers && divergenceMarkers.length > 0) {
          divergenceMarkers.forEach((m, idx) => {
              if (m.index >= startIndex && m.index < startIndex + visibleCount) {
                  const i = m.index - startIndex;
                  const x = getX(i) + candleWidth / 2;
                  const d = fullData[m.index];
                  if (!d) return;

                  const isLong = m.direction === 'LONG';
                  const tier = getLabelTierForX(x, isLong);
                  const layout = getMarkerLayout(m.index, isLong ? 'LONG' : 'SHORT', d, tier);
                  const color = isLong ? '#10B981' : '#F43F5E';
                  const textLabel = isLong ? '▲ 多发散' : '▼ 空发散';

                  divergenceVisuals.push(
                      <g key={`div-start-${isLong ? 'long' : 'short'}-${m.index}-${m.time}-${idx}`} pointerEvents="none">
                          {/* 纵向指引虚线 (靠近K线的一端保留1~3cm距离) */}
                          {layout.hasDashedLine && (
                              <line 
                                  x1={x} 
                                  y1={layout.dashStartY} 
                                  x2={x} 
                                  y2={layout.dashEndY} 
                                  stroke={color} 
                                  strokeWidth={1.2} 
                                  strokeDasharray="3 2" 
                                  opacity={0.75} 
                              />
                          )}
                          {/* 指引小三角 */}
                          {isLong ? (
                              <polygon 
                                  points={`${x},${layout.dashStartY - 3} ${x - 3.5},${layout.dashStartY + 3} ${x + 3.5},${layout.dashStartY + 3}`} 
                                  fill={color} 
                              />
                          ) : (
                              <polygon 
                                  points={`${x},${layout.dashStartY + 3} ${x - 3.5},${layout.dashStartY - 3} ${x + 3.5},${layout.dashStartY - 3}`} 
                                  fill={color} 
                              />
                          )}
                          {/* 纯文字标记 (无背景、无边框) */}
                          <text 
                              x={x} 
                              y={isLong ? layout.labelY + 2 : layout.labelY - 2} 
                              fill={color} 
                              fontSize="9.5" 
                              fontWeight="bold" 
                              textAnchor="middle" 
                              fontFamily="monospace"
                          >
                              {textLabel}
                          </text>
                      </g>
                  );
              }
          });
      }

      // 2. Render all signal markers - Processed second to occupy Tier 1 (1cm below/above Tier 0)
      signalsToShow.forEach((sig, idx) => {
          const signalIdx = sig.signalIdx ?? -1;
          if (signalIdx === -1 || signalIdx < startIndex || signalIdx >= startIndex + visibleCount) return;

          const i = signalIdx - startIndex;
          const d = fullData[signalIdx];
          if (!d) return;

          const x = getX(i) + candleWidth / 2;
          const isFocal = signalIdx === focalIdx;
          const isLong = isFocal ? focalIsLong : (sig.type === 'LONG');
          const guideColor = isLong ? '#0ECB81' : '#F6465D';
          const tier = getLabelTierForX(x, isLong);
          const layout = getMarkerLayout(signalIdx, isLong ? 'LONG' : 'SHORT', d, tier);

          if (isFocal) {
              const isNativeTf = !initialTimeframe || timeframe === initialTimeframe;
              const badgeText = isLong 
                  ? (isNativeTf ? '做多信号' : `做多信号 (${initialTimeframe}原生)`) 
                  : (isNativeTf ? '做空信号' : `做空信号 (${initialTimeframe}原生)`);

              signalMarkers.push(
                  <g key={`sig-focal-anchor-${idx}`} pointerEvents="none">
                      {/* 纵向指引虚线 */}
                      {layout.hasDashedLine && (
                          <line 
                              x1={x} 
                              y1={layout.dashStartY} 
                              x2={x} 
                              y2={layout.dashEndY} 
                              stroke={guideColor} 
                              strokeWidth={1.5} 
                              strokeDasharray="4 2" 
                              opacity={0.85} 
                          />
                      )}
                      {/* 箭头指引 (做多指向K线底部↑，做空指向K线顶部↓) */}
                      {isLong ? (
                          <polygon 
                              points={`${x},${layout.dashStartY - 3} ${x - 3.5},${layout.dashStartY + 3} ${x + 3.5},${layout.dashStartY + 3}`} 
                              fill={guideColor} 
                          />
                      ) : (
                          <polygon 
                              points={`${x},${layout.dashStartY + 3} ${x - 3.5},${layout.dashStartY - 3} ${x + 3.5},${layout.dashStartY - 3}`} 
                              fill={guideColor} 
                          />
                      )}
                      {/* 纯文字标记 (做多在下方，做空在上方) */}
                      <text 
                          x={x} 
                          y={isLong ? layout.labelY + 2 : layout.labelY - 2} 
                          fill={guideColor} 
                          fontSize="10.5" 
                          fontWeight="bold" 
                          textAnchor="middle" 
                          fontFamily="monospace"
                      >
                          {badgeText}
                      </text>
                  </g>
              );
          } else {
              // 历史非焦点信号 (做多在下方，做空在上方)
              signalMarkers.push(
                  <g key={`sig-historical-${idx}`} pointerEvents="none">
                      {layout.hasDashedLine && (
                          <line 
                              x1={x} 
                              y1={layout.dashStartY} 
                              x2={x} 
                              y2={layout.dashEndY} 
                              stroke={guideColor} 
                              strokeWidth={1.2} 
                              strokeDasharray="3 2" 
                              opacity={0.65} 
                          />
                      )}
                      {isLong ? (
                          <polygon 
                              points={`${x},${layout.dashStartY - 2} ${x - 3},${layout.dashStartY + 3} ${x + 3},${layout.dashStartY + 3}`} 
                              fill={guideColor} 
                              opacity={0.8}
                          />
                      ) : (
                          <polygon 
                              points={`${x},${layout.dashStartY + 2} ${x - 3},${layout.dashStartY - 3} ${x + 3},${layout.dashStartY - 3}`} 
                              fill={guideColor} 
                              opacity={0.8}
                          />
                      )}
                      <text 
                          x={x} 
                          y={isLong ? layout.labelY + 2 : layout.labelY - 2} 
                          fill={guideColor} 
                          fontSize="9.5" 
                          textAnchor="middle" 
                          fontWeight="bold" 
                          fontFamily="monospace"
                      >
                          {isLong ? '▲ 多' : '▼ 空'}
                      </text>
                  </g>
              );
          }
      });

      // 根据手绘图格式渲染 进攻突破线 & 中轴防守线 阶梯折弯结构
      // 做多形态: 上方为 进攻突破线 (向上折弯)，下方为 中轴防守线 (向下折弯)
      // 做空形态: 上方为 中轴防守线 (向上折弯)，下方为 进攻突破线 (向下折弯)
      // 🔒【跨模块权限隔离与显隐门禁】：
      // 1. 列表 2 进入的币种：凡处于“等待折叠区”(isPreWait === true 或 source === 'list2_prewait')的币种，绝对禁止标记“进攻突破线”和“中轴防守线”！
      // 2. 只有正式列表 2 币种或列表 3 进入的币种，才正常绘制标记。
      const isWaitingFoldedArea = Boolean(
          isPreWait === true || 
          source === 'list2_prewait' || 
          source === 'prewait' ||
          (signals && signals.length > 0 && signals.every((s: any) => s.isPreWaitEma30 || s.isPreWait))
      );
      const isLinesAllowed = !isWaitingFoldedArea;

      let focalLinesVisual: React.ReactNode = null;
      if (isLinesAllowed && focalBreakoutPrice !== null) {
          const yBreakout = getY(focalBreakoutPrice);
          const yDefense = focalDefensePrice !== null ? getY(focalDefensePrice) : NaN;
          const xEnd = width - padding.right;

          // Colors
          const breakoutColor = focalIsLong ? '#10B981' : '#F43F5E';
          const defenseColor = '#F59E0B';

          if (!isNaN(yBreakout)) {
              // 水平线起笔位置: 从信号K线右侧平移 1 根 K 线开始
              const candleStep = (width - padding.right) / (effectiveCount || 1);
              const shift1Candle = candleStep * 1;
              const xLineStart = focalX !== null ? Math.min(xEnd - 60, focalX + shift1Candle) : 0;

              // 折弯拐点位置: 向右精准平移 20 根 K 线位置才向上和向下折弯
              const shift20Candles = candleStep * 20;
              const xTurn = focalX !== null ? Math.min(xEnd - 50, focalX + shift20Candles) : (xLineStart + candleStep * 19);

              // 垂直折弯延长高度 (约 2 厘米视觉高度 ~38-40px)
              const vOffset = 38;

              // 确定进攻突破线折弯方向:
              const yBreakoutVertical = focalIsLong 
                  ? Math.max(padding.top + 32, yBreakout - vOffset) 
                  : Math.min(chartHeight - 32, yBreakout + vOffset);

              const breakoutTitle = `${focalIsLong ? '多' : '空'}进攻突破线`;
              const breakoutValue = `${formatPrice(focalBreakoutPrice)} (${focalIsLong ? '+' : '-'}${focalBreakoutPct}%)`;

              // 中轴防守线 (仅在非 List 5 界面展示)
              let defenseVisual = null;
              if (!isTradeViewMode && !isNaN(yDefense)) {
                  const yDefenseVertical = focalIsLong 
                      ? Math.min(chartHeight - 32, yDefense + vOffset) 
                      : Math.max(padding.top + 32, yDefense - vOffset);

                  const defenseTitle = '中轴防守线';
                  const defenseValue = `${formatPrice(focalDefensePrice!)} (${focalMidlinePct}%)`;

                  defenseVisual = (
                      <g key="focal-defense-line">
                          {/* 从信号K线右侧起的水平虚线 */}
                          <line 
                              x1={xLineStart} 
                              y1={yDefense} 
                              x2={xTurn} 
                              y2={yDefense} 
                              stroke={defenseColor} 
                              strokeWidth={1.8} 
                              strokeDasharray="5 3" 
                              opacity={0.95} 
                          />
                          {/* 拐点圆点 */}
                          <circle cx={xTurn} cy={yDefense} r={3} fill={defenseColor} />
                          {/* 垂直折弯虚线 */}
                          <line 
                              x1={xTurn} 
                              y1={yDefense} 
                              x2={xTurn} 
                              y2={yDefenseVertical} 
                              stroke={defenseColor} 
                              strokeWidth={1.8} 
                              strokeDasharray="4 2" 
                              opacity={0.95} 
                          />
                          {/* 防守线两行纯文字文本 (第一行名称，第二行价格与比例) */}
                          <g transform={`translate(${xTurn}, ${yDefenseVertical})`}>
                              <text 
                                  x={0} 
                                  y={focalIsLong ? 14 : -16} 
                                  fill={defenseColor} 
                                  fontSize="10.5" 
                                  fontWeight="bold" 
                                  textAnchor="middle" 
                              >
                                  {defenseTitle}
                              </text>
                              <text 
                                  x={0} 
                                  y={focalIsLong ? 27 : -3} 
                                  fill={defenseColor} 
                                  fontSize="10" 
                                  fontWeight="bold" 
                                  textAnchor="middle" 
                                  fontFamily="monospace"
                              >
                                  {defenseValue}
                              </text>
                          </g>
                      </g>
                  );
              }

              focalLinesVisual = (
                  <g key="focal-defense-breakout-handdrawn-stepped-group" pointerEvents="none">
                      {/* --- 1. 进攻突破线 --- */}
                      {/* 从信号K线右侧起的水平虚线 */}
                      <line 
                          x1={xLineStart} 
                          y1={yBreakout} 
                          x2={xTurn} 
                          y2={yBreakout} 
                          stroke={breakoutColor} 
                          strokeWidth={1.8} 
                          strokeDasharray="5 3" 
                          opacity={0.95} 
                      />
                      {/* 拐点圆点 */}
                      <circle cx={xTurn} cy={yBreakout} r={3} fill={breakoutColor} />
                      {/* 垂直折弯虚线 */}
                      <line 
                          x1={xTurn} 
                          y1={yBreakout} 
                          x2={xTurn} 
                          y2={yBreakoutVertical} 
                          stroke={breakoutColor} 
                          strokeWidth={1.8} 
                          strokeDasharray="4 2" 
                          opacity={0.95} 
                      />
                      {/* 突破线两行纯文字文本 (第一行名称，第二行价格与比例) */}
                      <g transform={`translate(${xTurn}, ${yBreakoutVertical})`}>
                          <text 
                              x={0} 
                              y={focalIsLong ? -16 : 14} 
                              fill={breakoutColor} 
                              fontSize="10.5" 
                              fontWeight="bold" 
                              textAnchor="middle" 
                          >
                              {breakoutTitle}
                          </text>
                          <text 
                              x={0} 
                              y={focalIsLong ? -3 : 27} 
                              fill={breakoutColor} 
                              fontSize="10" 
                              fontWeight="bold" 
                              textAnchor="middle" 
                              fontFamily="monospace"
                          >
                              {breakoutValue}
                          </text>
                      </g>

                      {/* --- 2. 中轴防守线 (仅在非列表 5 界面渲染) --- */}
                      {defenseVisual}
                  </g>
              );
          }
      }



      // 🔒 LOCKED_MODULE: TRADE_MARKERS_RENDER
      // Render Trade Markers (严格空间几何：箭头距离最高/最低价1.5~2cm，虚线另一端距汉字0.5cm，时序早的靠近K线，每层上下间距0.5cm，右侧附带执行价格)
      const placedShortMarkers: { x: number; mIdx: number; tier: number }[] = [];
      const placedLongMarkers: { x: number; mIdx: number; tier: number }[] = [];

      tradeMarkers.forEach((m, idx) => {
          let mIdx = getCandleIdx(m.time);
          if (mIdx !== -1 && mIdx >= startIndex && mIdx < startIndex + visibleCount) {
              const i = mIdx - startIndex;
              const x = getX(i) + candleWidth / 2;
              const d = fullData[mIdx];
              if (!d) return;

              const price = m.price || d.close;
              const yPrice = getY(price);
              
              let color = '#22d3ee';
              if (m.type === 'OPEN') {
                  color = '#22d3ee'; // cyan
              } else if (m.type === 'PROFIT_CLOSE') {
                  color = '#10b981'; // emerald
              } else if (m.type === 'LOSS_CLOSE') {
                  color = '#ef4444'; // red
              } else if (m.type === 'HEDGE_OPEN') {
                  color = '#c084fc'; // purple
              } else if (m.type === 'HEDGE_CUT' || m.actionText.includes('砍仓')) {
                  color = '#fb923c'; // orange
              } else if (m.type === 'HEDGE_REFILL' || m.actionText.includes('补仓')) {
                  color = '#60a5fa'; // blue
              } else if (m.type === 'HEDGE_CLEAR' || m.actionText.includes('清仓')) {
                  color = '#34d399'; // teal
              } else if (m.type === 'HEDGE_CLOSE') {
                  color = '#c084fc'; // purple
              } else if (m.type === 'CLOSE') {
                  color = '#fbbf24'; // amber
              } else if (m.type === 'SIGNAL') {
                  color = '#34d399';
              }

              // 判断多空归属：多单在下方，空单在上方
              const isShort = m.direction === 'SHORT';
              const yHigh = getY(d.high);
              const yLow = getY(d.low);

              // 物理尺寸精准换算 (标准屏幕 96 DPI：1cm ≈ 38px)
              const arrowGap = 62;   // 1.5 ~ 2 厘米安全距离 (~62px)
              const gapHalfCm = 19;  // 0.5 厘米净空与分层步进 (~19px)

              if (isShort) {
                  // 空单标记：置于 K 线最高价及所有 EMA 均线上方
                  let highestObstacleY = yHigh;
                  [10, 20, 30, 40, 80].forEach(p => {
                      const arr = emaData[p];
                      if (!arr) return;
                      for (let offset = -2; offset <= 2; offset++) {
                          const sIdx = mIdx + offset;
                          const eIdx = sIdx - (p - 1);
                          if (eIdx >= 0 && eIdx < arr.length) {
                              const val = arr[eIdx];
                              if (val !== undefined && !isNaN(val)) {
                                  const yE = getY(val);
                                  if (!isNaN(yE) && yE < highestObstacleY) {
                                      highestObstacleY = yE;
                                  }
                              }
                          }
                      }
                  });

                  // 时序阶梯判定：由于 tradeMarkers 按时间升序排序，时间越早的先处理
                  // 同一根 K 线或相邻横向重叠区 (<70px) 内，与已有信号标记及交易标记联合避障，较晚的动作 tier 逐级递增（离 K 线越远）
                  const collidingTrade = placedShortMarkers.filter(p => p.mIdx === mIdx || Math.abs(x - p.x) < 70);
                  const collidingSig = placedShortMarkerLabels.filter(p => Math.abs(x - p.x) < 70);
                  const maxExistingTier = Math.max(
                      -1,
                      ...collidingTrade.map(p => p.tier),
                      ...collidingSig.map(p => p.tier)
                  );
                  const tier = maxExistingTier + 1;
                  placedShortMarkers.push({ x, mIdx, tier });

                  // 1. 箭头尖端位置距离最高点严格保持 1.5~2 厘米 (~62px)
                  const arrowTipY = highestObstacleY - arrowGap;
                  const arrowBaseY = arrowTipY - 7;

                  // 2. 标记汉字位置：最早的 (tier 0) 紧贴虚线端头留白 0.5 厘米；越迟的动作向上每层再保留 0.5 厘米
                  const labelY = Math.max(padding.top + 14, arrowBaseY - gapHalfCm - (tier * gapHalfCm));
                  
                  // 3. 虚线另一端和标记汉字保留 0.5 厘米距离 (虚线端点位于 labelY + gapHalfCm)
                  const dashTopY = labelY + gapHalfCm;

                  signalMarkers.push(
                      <g key={`trade-${m.type}-${m.time}-${idx}`} pointerEvents="none">
                          {/* 执行价格锚点 (实盘点位) */}
                          <circle cx={x} cy={yPrice} r={3} fill={color} opacity={0.85} />
                          {/* 价格锚点到最高障碍物的纵向微辅助虚线 */}
                          <line 
                              x1={x} 
                              y1={yPrice} 
                              x2={x} 
                              y2={highestObstacleY} 
                              stroke={color} 
                              strokeWidth={1} 
                              strokeDasharray="2 2" 
                              opacity={0.35} 
                          />
                          {/* 虚线指引：从箭尾延伸至文字下方，虚线端头距文字保持 0.5 厘米 (19px) */}
                          {dashTopY < arrowBaseY && (
                              <line 
                                  x1={x} 
                                  y1={dashTopY} 
                                  x2={x} 
                                  y2={arrowBaseY} 
                                  stroke={color} 
                                  strokeWidth={1.2} 
                                  strokeDasharray="3 2" 
                                  opacity={0.75} 
                              />
                          )}
                          {/* 指引箭头：尖端距离最高价保持 1.5~2 厘米，向下精准指向 K 线最高价 */}
                          <polygon 
                              points={`${x},${arrowTipY} ${x - 3.5},${arrowBaseY} ${x + 3.5},${arrowBaseY}`} 
                              fill={color} 
                          />
                          {/* 动作文字及右侧执行价格 */}
                          <text 
                              x={x} 
                              y={labelY} 
                              textAnchor="middle" 
                              fontFamily="monospace"
                          >
                              <tspan 
                                  fill={color} 
                                  fontSize="10" 
                                  fontWeight="bold"
                                  stroke="#0b0e14"
                                  strokeWidth="2.5"
                                  paintOrder="stroke fill"
                              >
                                  {m.actionText}
                              </tspan>
                              {m.price !== undefined && m.price > 0 && (
                                  <tspan 
                                      dx="6" 
                                      fill="#facc15" 
                                      fontSize="9.5" 
                                      fontWeight="bold"
                                      stroke="#0b0e14"
                                      strokeWidth="2.5"
                                      paintOrder="stroke fill"
                                  >
                                      {formatPrice(m.price)}
                                  </tspan>
                              )}
                          </text>
                      </g>
                  );
              } else {
                  // 多单标记：置于 K 线最低价及所有 EMA 均线下方
                  let lowestObstacleY = yLow;
                  [10, 20, 30, 40, 80].forEach(p => {
                      const arr = emaData[p];
                      if (!arr) return;
                      for (let offset = -2; offset <= 2; offset++) {
                          const sIdx = mIdx + offset;
                          const eIdx = sIdx - (p - 1);
                          if (eIdx >= 0 && eIdx < arr.length) {
                              const val = arr[eIdx];
                              if (val !== undefined && !isNaN(val)) {
                                  const yE = getY(val);
                                  if (!isNaN(yE) && yE > lowestObstacleY) {
                                      lowestObstacleY = yE;
                                  }
                              }
                          }
                      }
                  });

                  // 时序阶梯判定：由于 tradeMarkers 按时间升序排序，时间越早的先处理
                  // 同一根 K 线或相邻横向重叠区 (<70px) 内，与已有信号标记及交易标记联合避障，较晚的动作 tier 逐级递增（向下离 K 线越远）
                  const collidingTrade = placedLongMarkers.filter(p => p.mIdx === mIdx || Math.abs(x - p.x) < 70);
                  const collidingSig = placedLongMarkerLabels.filter(p => Math.abs(x - p.x) < 70);
                  const maxExistingTier = Math.max(
                      -1,
                      ...collidingTrade.map(p => p.tier),
                      ...collidingSig.map(p => p.tier)
                  );
                  const tier = maxExistingTier + 1;
                  placedLongMarkers.push({ x, mIdx, tier });

                  // 1. 箭头尖端位置距离最低点严格保持 1.5~2 厘米 (~62px)
                  const arrowTipY = lowestObstacleY + arrowGap;
                  const arrowBaseY = arrowTipY + 7;

                  // 2. 标记汉字位置：最早的 (tier 0) 紧贴虚线端头留白 0.5 厘米；越迟的动作向下每层再保留 0.5 厘米
                  const labelY = Math.min(chartHeight - 12, arrowBaseY + gapHalfCm + (tier * gapHalfCm));
                  
                  // 3. 虚线另一端和标记汉字保留 0.5 厘米距离 (虚线端点位于 labelY - gapHalfCm)
                  const dashBottomY = labelY - gapHalfCm;

                  signalMarkers.push(
                      <g key={`trade-${m.type}-${m.time}-${idx}`} pointerEvents="none">
                          {/* 执行价格锚点 (实盘点位) */}
                          <circle cx={x} cy={yPrice} r={3} fill={color} opacity={0.85} />
                          {/* 价格锚点到最低障碍物的纵向微辅助虚线 */}
                          <line 
                              x1={x} 
                              y1={yPrice} 
                              x2={x} 
                              y2={lowestObstacleY} 
                              stroke={color} 
                              strokeWidth={1} 
                              strokeDasharray="2 2" 
                              opacity={0.35} 
                          />
                          {/* 虚线指引：从箭尾向下延伸至文字上方，虚线端头距文字保持 0.5 厘米 (19px) */}
                          {dashBottomY > arrowBaseY && (
                              <line 
                                  x1={x} 
                                  y1={arrowBaseY} 
                                  x2={x} 
                                  y2={dashBottomY} 
                                  stroke={color} 
                                  strokeWidth={1.2} 
                                  strokeDasharray="3 2" 
                                  opacity={0.75} 
                              />
                          )}
                          {/* 指引箭头：尖端距离最低价保持 1.5~2 厘米，向上精准指向 K 线最低价 */}
                          <polygon 
                              points={`${x},${arrowTipY} ${x - 3.5},${arrowBaseY} ${x + 3.5},${arrowBaseY}`} 
                              fill={color} 
                          />
                          {/* 动作文字及右侧执行价格 */}
                          <text 
                              x={x} 
                              y={labelY} 
                              textAnchor="middle" 
                              fontFamily="monospace"
                          >
                              <tspan 
                                  fill={color} 
                                  fontSize="10" 
                                  fontWeight="bold"
                                  stroke="#0b0e14"
                                  strokeWidth="2.5"
                                  paintOrder="stroke fill"
                              >
                                  {m.actionText}
                              </tspan>
                              {m.price !== undefined && m.price > 0 && (
                                  <tspan 
                                      dx="6" 
                                      fill="#facc15" 
                                      fontSize="9.5" 
                                      fontWeight="bold"
                                      stroke="#0b0e14"
                                      strokeWidth="2.5"
                                      paintOrder="stroke fill"
                                  >
                                      {formatPrice(m.price)}
                                  </tspan>
                              )}
                          </text>
                      </g>
                  );
              }
          }
      });

      // Highlight Time Line (L4 Entry)
      let highlightLine = null;
      if (!isTradeViewMode && showAuditLines && highlightTime) {
          const hlIdx = getCandleIdxFast(highlightTime, fullData);

          if (hlIdx !== -1 && hlIdx !== focalIdx && hlIdx >= startIndex && hlIdx < startIndex + visibleCount) {
              const i = hlIdx - startIndex;
              const x = getX(i) + candleWidth / 2;
              highlightLine = (
                  <g pointerEvents="none">
                      <line x1={x} y1={padding.top} x2={x} y2={padding.top + 45} stroke="#A855F7" strokeWidth={1.5} strokeDasharray="4 2" opacity={0.8} />
                      <text x={x} y={padding.top + 12} fill="#C084FC" fontSize="9.5" fontWeight="bold" textAnchor="middle" fontFamily="monospace">L4 ENTRY</text>
                  </g>
              );
          }
      }

      // Appeared Line (发生) - 无背景无边框
      let appearedLine = null;
      if (!isTradeViewMode && appearedTime) {
          const hlIdx = getCandleIdxFast(appearedTime, fullData);

          if (hlIdx !== -1 && hlIdx >= startIndex && hlIdx < startIndex + visibleCount) {
              const i = hlIdx - startIndex;
              const x = getX(i) + candleWidth / 2;
              appearedLine = (
                  <g pointerEvents="none">
                      <line x1={x} y1={padding.top + 5} x2={x} y2={padding.top + 42} stroke="#0ECB81" strokeWidth={1.2} strokeDasharray="3 3" opacity={0.8} />
                      <text x={x} y={padding.top + 14} fill="#0ECB81" fontSize="9.5" fontWeight="bold" textAnchor="middle" fontFamily="monospace">发生</text>
                  </g>
              );
          }
      }

      // Disappeared Line (消失) - 无背景无边框
      let disappearedLine = null;
      if (!isTradeViewMode && disappearedTime) {
          const hlIdx = getCandleIdxFast(disappearedTime, fullData);

          if (hlIdx !== -1 && hlIdx >= startIndex && hlIdx < startIndex + visibleCount) {
              const i = hlIdx - startIndex;
              const x = getX(i) + candleWidth / 2;
              disappearedLine = (
                  <g pointerEvents="none">
                      <line x1={x} y1={padding.top + 5} x2={x} y2={padding.top + 42} stroke="#F6465D" strokeWidth={1.2} strokeDasharray="3 3" opacity={0.8} />
                      <text x={x} y={padding.top + 14} fill="#F6465D" fontSize="9.5" fontWeight="bold" textAnchor="middle" fontFamily="monospace">消失</text>
                  </g>
              );
          }
      }

      // Waiting / Triggered Line (等待 / 已触发 - for active coins in list) - 带智能决策悬浮卡片 (仅非列表1展示)
      let waitingLine = null;
      if (!isTradeViewMode && !isFromList1 && !disappearedTime && fullData.length > 0 && !isWaitingFoldedArea) {
          const lastIdx = fullData.length - 1;
          if (lastIdx >= startIndex && lastIdx < startIndex + visibleCount) {
              const i = lastIdx - startIndex;
              const x = getX(i) + candleWidth / 2;
              
              // 1. 动态加载列表4最新配置
              let list4Cfg: any = propList4Config || null;
              if (!list4Cfg) {
                  try {
                      const rawId = typeof window !== 'undefined' ? localStorage.getItem('SCANNER_SELECTED_STRATEGY_ID') : '';
                      const cleanId = rawId ? (rawId.startsWith('"') ? JSON.parse(rawId) : rawId) : '';
                      const savedL4 = (cleanId ? localStorage.getItem(`SCANNER_LIST4_CONFIG_${cleanId}`) : null) || 
                                      localStorage.getItem('SCANNER_LIST4_CONFIG');
                      if (savedL4) list4Cfg = JSON.parse(savedL4);
                  } catch(e) {}
              }
              const kCount = Math.max(1, Math.min(50, list4Cfg?.rev3KCandles ?? 3));
              const enableRev3K = list4Cfg?.enableRev3K === true;

              // 2. 判定方向与计算实时价格 (优先采用当前 WebSocket 秒级实时 K 线的最新收盘价)
              const isLong = focalIsLong;
              const lastCandle = fullData[lastIdx];
              const livePrice = (lastCandle && typeof lastCandle.close === 'number' && lastCandle.close > 0) 
                  ? lastCandle.close 
                  : ((typeof currentPrice === 'number' && currentPrice > 0) ? currentPrice : 0);

              // 3. 计算进攻突破价格
              const triggerLine = extraLines?.find(l => l.label && (l.label.includes('突破') || l.label.includes('Trigger') || l.label.includes('TRIGGER') || l.label.includes('攻')));
              const triggerPrice = (triggerLine && triggerLine.price > 0) 
                  ? triggerLine.price 
                  : (focalBreakoutPrice !== null && focalBreakoutPrice > 0 ? focalBreakoutPrice : 0);

              // 4. 计算前 N 根 K 线的收盘价极值 (严格以当前最新K线为锚点向左看，回溯其前 N 根已收盘K线极值)
              const sigCandleIdx = (focalIdx !== -1 && focalIdx <= lastIdx) ? focalIdx : lastIdx;
              const sliceCandles = (lastIdx > 0)
                  ? fullData.slice(Math.max(0, lastIdx - kCount), lastIdx)
                  : [];
              const sliceCloses = sliceCandles.map(c => c.close).filter(v => typeof v === 'number' && !isNaN(v) && v > 0);
              const maxCloseN = sliceCloses.length > 0 ? Math.max(...sliceCloses) : (lastCandle?.close || 0);
              const minCloseN = sliceCloses.length > 0 ? Math.min(...sliceCloses) : (lastCandle?.close || 0);
              const targetKClose = isLong ? maxCloseN : minCloseN;
              const targetKLabel = isLong ? `前${kCount}K最高收盘价` : `前${kCount}K最低收盘价`;

              // 5. 判断是否达标
              const triggerEpsilon = (livePrice || 1) * 0.00001;
              const isBreakoutPass = triggerPrice > 0 
                  ? (isLong ? livePrice >= (triggerPrice - triggerEpsilon) : livePrice <= (triggerPrice + triggerEpsilon)) 
                  : true;
              const isKClosePass = targetKClose > 0
                  ? (isLong ? livePrice > targetKClose : livePrice < targetKClose)
                  : true;
              const isTriggeredByChart = isBreakoutPass && (enableRev3K ? isKClosePass : true);

              const tagText = isTriggeredByChart ? "已触发" : "等待";
              const tagColor = isTriggeredByChart ? "#0ECB81" : "#FACC15";

              // 6. 悬浮气泡/卡片布局定位 (靠在最底下，彻底避开K线主体与EMA指标)
              const bubbleWidth = 240;
              const bubbleHeight = 84;
              const anchorCandle = fullData[sigCandleIdx] || lastCandle;
              const anchorX = (sigCandleIdx >= startIndex && sigCandleIdx < startIndex + visibleCount)
                  ? getX(sigCandleIdx - startIndex) + candleWidth / 2
                  : x;
              const bubbleX = Math.max(padding.left + 5, Math.min(width - padding.right - bubbleWidth - 5, anchorX - bubbleWidth / 2));

              // 靠在最底部展示 (位于成交量与图表最底沿上方，确保不遮挡主K线且清晰可见)
              const maxBottom = (chartHeight + volumeHeight) - padding.bottom - 4;
              const bubbleY = Math.max(padding.top + 30, maxBottom - bubbleHeight);
              const tagY = Math.max(padding.top + 14, bubbleY - 8);

              const candleAnchorY = isLong ? getY(anchorCandle.low) : getY(anchorCandle.high);
              const guideLineY1 = isLong ? candleAnchorY + 4 : candleAnchorY + 6;
              const guideLineY2 = Math.max(guideLineY1, tagY - 10);

              waitingLine = (
                  <g pointerEvents="none">
                      {/* 信号指示导向虚线 */}
                      {guideLineY2 > guideLineY1 && (
                          <line 
                              x1={anchorX} 
                              y1={guideLineY1} 
                              x2={anchorX} 
                              y2={guideLineY2} 
                              stroke={tagColor} 
                              strokeWidth={1.2} 
                              strokeDasharray="2 2" 
                              opacity={0.8} 
                          />
                      )}

                      {/* “等待” / “已触发” 状态标签 */}
                      <text 
                          x={anchorX} 
                          y={tagY} 
                          fill={tagColor} 
                          fontSize="10" 
                          fontWeight="bold" 
                          textAnchor="middle" 
                          fontFamily="monospace"
                      >
                          {tagText}
                      </text>

                      {/* 悬浮决策气泡卡片 */}
                      <rect 
                          x={bubbleX} 
                          y={bubbleY} 
                          width={bubbleWidth} 
                          height={bubbleHeight} 
                          rx={5} 
                          fill="#0b0f19" 
                          fillOpacity={0.95} 
                          stroke={tagColor} 
                          strokeWidth={1.2} 
                          strokeOpacity={0.85} 
                      />

                      {/* 标题栏 */}
                      <text x={bubbleX + 10} y={bubbleY + 15} fill={tagColor} fontSize="10.5" fontWeight="bold">
                          ● {isLong ? '做多等待开仓' : '做空等待开仓'} {isTriggeredByChart ? '(已满足条件)' : '(等待突破)'}
                      </text>

                      {/* 当前实时价格 */}
                      <text x={bubbleX + 10} y={bubbleY + 31} fill="#94a3b8" fontSize="9.5">
                          当前实时价: <tspan fill="#38bdf8" fontWeight="bold">{formatPrice(livePrice)}</tspan>
                      </text>

                      {/* 进攻突破价 */}
                      <text x={bubbleX + 10} y={bubbleY + 48} fill="#94a3b8" fontSize="9.5">
                          进攻突破价: <tspan fill={isBreakoutPass ? '#10b981' : '#f87171'} fontWeight="bold">{formatPrice(triggerPrice)}</tspan>
                          <tspan fill={isBreakoutPass ? '#10b981' : '#f87171'} fontSize="8.5"> {isBreakoutPass ? ' [已突破]' : ' [未突破]'}</tspan>
                      </text>

                      {/* 前NK收盘价 (常驻显示) */}
                      <text x={bubbleX + 10} y={bubbleY + 65} fill="#94a3b8" fontSize="9.5">
                          {targetKLabel}: <tspan fill={isKClosePass ? '#10b981' : '#f87171'} fontWeight="bold">{formatPrice(targetKClose)}</tspan>
                          <tspan fill={isKClosePass ? '#10b981' : '#f87171'} fontSize="8.5"> {isLong ? (isKClosePass ? ' [已超越]' : ' [未超越]') : (isKClosePass ? ' [已跌破]' : ' [未跌破]')}</tspan>
                      </text>
                  </g>
              );
          }
      }

      // Current Price Line
      let currentPriceLine = null;
      if (fullData.length > 0) {
          const lastCandle = fullData[fullData.length - 1];
          const yCurrent = getY(lastCandle.close);
          if (!isNaN(yCurrent)) {
              currentPriceLine = (
                  <g>
                      <line x1={0} y1={yCurrent} x2={width - padding.right} stroke={lastCandle.close >= lastCandle.open ? COLOR_UP : COLOR_DOWN} strokeDasharray="2 2" opacity={0.7} />
                      <rect x={width - 80} y={yCurrent - 10} width={80} height={20} fill={lastCandle.close >= lastCandle.open ? COLOR_UP : COLOR_DOWN} rx={2} />
                      <text x={width - 40} y={yCurrent + 4} fill="black" fontSize="10" fontWeight="bold" textAnchor="middle">{lastCandle.close.toFixed(8)}</text>
                  </g>
              );
          }
      }

      // ENTRY PRICE & TIME VISUALIZATION (开仓信号线与开仓位置标注 - 仅在实盘/持仓/交易模式 List 5 下展示)
      let entryVisuals = null;
      if (isTradeViewMode && entryPrice && entryPrice > 0) {
          const yEntry = getY(entryPrice);
          if (!isNaN(yEntry)) {
              const isLongSide = propDirection === 'LONG' || propSide === 'LONG' || (propSide as any) === 'BUY';
              const isShortSide = propDirection === 'SHORT' || propSide === 'SHORT' || (propSide as any) === 'SELL';
              const entryColor = isLongSide ? '#10b981' : isShortSide ? '#ef4444' : '#22d3ee';
              
              let entryX = -1;

              // Find Entry Candle X if visible
              if (entryTime) {
                  const eIdx = getCandleIdxFast(entryTime, fullData);
                  if (eIdx !== -1 && eIdx >= startIndex && eIdx < startIndex + visibleCount) {
                      entryX = getX(eIdx - startIndex) + candleWidth / 2;
                  }
              }

              const xEnd = width - padding.right;
              const candleStep = (width - padding.right) / (effectiveCount || 1);
              
              // 45 度斜线起笔位置: 若开仓信号K线在视口内则以 entryX 为准，否则从左边缘 (padding.left) 开始
              const xLineStart = (entryX !== -1 && !isNaN(entryX)) ? entryX : padding.left;

              // 折弯拐点 X 位置: 从起笔点向右平移 20 根 K 线距离
              const shift20Candles = candleStep * 20;
              const xTurn = Math.min(xEnd - 50, xLineStart + shift20Candles);

              // 45 度斜向右延伸的 X 轴增量 dx
              const dx = Math.max(0, xTurn - xLineStart);

              // 45 度斜线 Y 轴拐点计算 (画布坐标系统中 Y 轴向下递增)：
              // 做多：45度斜向右上方 (yEntry - dx)
              // 做空：45度斜向右下方 (yEntry + dx)
              const rawYTurn = isLongSide ? (yEntry - dx) : (yEntry + dx);
              const yTurn = Math.max(padding.top + 20, Math.min(chartHeight - 20, rawYTurn));

              // 垂直折弯延长高度 (约 2 厘米视觉高度 ~38px)
              const vOffset = 38;

              // 拐点处与横向水平线垂直折弯方向: 做多向下折弯 (yTurn + vOffset)，做空向上折弯 (yTurn - vOffset)
              const yEntryVertical = isLongSide 
                  ? Math.min(chartHeight - 32, yTurn + vOffset)
                  : Math.max(padding.top + 32, yTurn - vOffset);

              const entryTitle = `${isLongSide ? '做多' : isShortSide ? '做空' : ''}开仓`;
              const entryValue = formatPrice(entryPrice);

              entryVisuals = (
                  <g key="trade-entry-stepped-45deg-group" pointerEvents="none">
                      {/* 若开仓K线在屏幕内，展示精准开仓点锚点 */}
                      {entryX !== -1 && !isNaN(entryX) && (
                          <g>
                              <circle cx={entryX} cy={yEntry} r={4} fill={entryColor} />
                              <circle cx={entryX} cy={yEntry} r={8} stroke={entryColor} strokeWidth={1.2} fill="none" opacity={0.75} />
                          </g>
                      )}

                      {/* 从开仓价格点 (entryX, yEntry) 出发，呈 45 度斜向右延伸 20 根 K 线距离到达拐点 xTurn */}
                      <line 
                          x1={xLineStart} 
                          y1={yEntry} 
                          x2={xTurn} 
                          y2={yTurn} 
                          stroke={entryColor} 
                          strokeWidth={1.8} 
                          strokeDasharray="5 3" 
                          opacity={0.95} 
                      />
                      {/* 45 度斜线拐点圆点 */}
                      <circle cx={xTurn} cy={yTurn} r={3} fill={entryColor} />
                      {/* 在拐点处垂直折弯 2 厘米 (~38px) (多向下、空向上折弯) */}
                      <line 
                          x1={xTurn} 
                          y1={yTurn} 
                          x2={xTurn} 
                          y2={yEntryVertical} 
                          stroke={entryColor} 
                          strokeWidth={1.8} 
                          strokeDasharray="4 2" 
                          opacity={0.95} 
                      />
                      {/* 在垂直端点处呈现两行纯文本标记：第一行做多/空开仓，第二行开仓价格 */}
                      <g transform={`translate(${xTurn}, ${yEntryVertical})`}>
                          <text 
                              x={0} 
                              y={isLongSide ? 14 : -16} 
                              fill={entryColor} 
                              fontSize="10.5" 
                              fontWeight="bold" 
                              textAnchor="middle" 
                          >
                              {entryTitle}
                          </text>
                          <text 
                              x={0} 
                              y={isLongSide ? 27 : -3} 
                              fill={entryColor} 
                              fontSize="10" 
                              fontWeight="bold" 
                              textAnchor="middle" 
                              fontFamily="monospace"
                          >
                              {entryValue}
                          </text>
                      </g>
                  </g>
              );
          }
      }

      // EXTRA LINES (Other custom indicators: Breakout / Defense lines)
      const extraVisuals = (showAuditLines || source === 'list3' || (extraLines && extraLines.length > 0)) ? extraLines?.map((line, idx) => {
          if (!line.price || line.price <= 0) return null;
          // Skip if in List 2 waiting area
          if (isWaitingFoldedArea) {
              return null;
          }
          const y = getY(line.price);
          if (isNaN(y)) return null;
          const dash = line.style === 'dashed' ? '6 4' : undefined;
          
          return (
              <g key={`extra-${idx}`} pointerEvents="none">
                  <line x1={0} y1={y} x2={width - padding.right} y2={y} stroke={line.color} strokeWidth={1.5} strokeDasharray={dash} opacity={0.9} />
              </g>
          );
      }) : null;

      let crosshair: React.ReactNode = null;
      if (hoverIndex !== null && hoverIndex >= startIndex && hoverIndex < startIndex + visibleCount && mouseY !== null) {
          const i = hoverIndex - startIndex;
          const x = getX(i) + candleWidth / 2;
          const d = fullData[hoverIndex];

          const ratio = (chartHeight - mouseY + padding.top) / (chartHeight - padding.top);
          const price = minPrice + ratio * safePriceRange;
          const timeStr = d ? new Date(d.time).toLocaleTimeString([], {month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit'}) : '';

          crosshair = (
              <g pointerEvents="none">
                  <line x1={0} y1={mouseY} x2={width - padding.right} y2={mouseY} stroke={COLOR_CROSSHAIR} strokeDasharray="3 3" opacity={0.5} />
                  <line x1={x} y1={0} x2={x} y2={height - padding.bottom} stroke={COLOR_CROSSHAIR} strokeDasharray="3 3" opacity={0.5} />
                  <line x1={width - padding.right} y1={mouseY} x2={width} y2={mouseY} stroke={COLOR_CROSSHAIR} strokeDasharray="1 2" opacity={0.3} />
                  <g transform={`translate(${width - padding.right}, ${mouseY})`}>
                      <path d="M 0 0 L 6 -10 L 80 -10 L 80 10 L 6 10 Z" fill="#363A45" />
                      <text x="43" y="4" fill="white" fontSize="10" textAnchor="middle" fontWeight="bold" fontFamily="monospace">
                          {formatPrice(price)}
                      </text>
                  </g>
                  {d && (
                      <g transform={`translate(${x}, ${height - padding.bottom + 2})`}>
                          <rect x="-40" y="0" width="80" height="16" fill="#363A45" rx="2" />
                          <text x="0" y="11" fill="white" fontSize="10" textAnchor="middle" fontWeight="bold" fontFamily="monospace">
                              {timeStr}
                          </text>
                      </g>
                  )}
              </g>
          );
      }

      // Measurement Visuals
      let measurementLines = null;
      if (measureStart) {
          const x1 = measureStart.x;
          const y1 = measureStart.y;
          
          let x2 = x1, y2 = y1;
          if (measureEnd) {
              x2 = measureEnd.x;
              y2 = measureEnd.y;
          } else if (hoverIndex !== null && containerRef.current) {
               // Show live line
               const rect = containerRef.current.getBoundingClientRect();
               // Need to map hoverIndex back to X/Y
               // This is tricky inside renderChart scoped. Let's just use mouse position if available.
          }
          
          if (measureEnd) {
             const price1 = measureStart.price;
             const price2 = measureEnd.price;
             const diff = ((price2 - price1) / price1) * 100;
             const color = diff >= 0 ? COLOR_UP : COLOR_DOWN;
             
             measurementLines = (
                 <g pointerEvents="none">
                     <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={color} strokeWidth={2} />
                     <circle cx={x1} cy={y1} r={4} fill={color} />
                     <circle cx={x2} cy={y2} r={4} fill={color} />
                     <text x={x2} y={y2 + 20} fill={color} fontSize="12" fontWeight="bold" textAnchor="middle">
                         {diff.toFixed(2)}%
                     </text>
                 </g>
             );
          } else {
             measurementLines = (
                 <g pointerEvents="none">
                     <circle cx={x1} cy={y1} r={4} fill="#FACC15" />
                 </g>
             );
          }
      }

      return (
          <svg width="100%" height="100%" className="overflow-visible" onClick={(e) => {
              if (!isMeasuring || !containerRef.current) return;
              const rect = containerRef.current.getBoundingClientRect();
              const x = e.clientX - rect.left;
              const y = e.clientY - rect.top;
              const price = getPriceByY(y);
              
              if (!measureStart) {
                  setMeasureStart({x, y, price, index: 0});
              } else {
                  setMeasureEnd({x, y, price, index: 0});
              }
          }}>
              {yLabels}
              {candles}
              {renderEMA(10, '#FACC15')}
              {renderEMA(20, '#A855F7')}
              {renderEMA(30, '#3B82F6')}
              {renderEMA(40, '#F97316')}
              {renderEMA(80, '#06B6D4')}
              {divergenceVisuals}
              {signalMarkers}
              {focalLinesVisual}
              {highlightLine}
              {appearedLine}
              {disappearedLine}
              {waitingLine}
              {entryVisuals}
              {extraVisuals}
              {measurementLines}
              {currentPriceLine}
              {crosshair}
          </svg>
      );
  };

  const modalContent = (
    <div className={`${disablePortal ? 'relative w-full h-full' : 'fixed inset-0 flex items-center justify-center bg-black/98 backdrop-blur-xl p-2'} `} style={{ zIndex: disablePortal ? 1 : 2147483647 }} onClick={onClose}>
      <div className={`bg-[#161A25] border border-slate-700/50 rounded-lg shadow-2xl flex flex-col ${disablePortal ? 'w-full h-full' : 'w-[95vw] h-[85vh]'} overflow-hidden shadow-[0_0_50px_rgba(0,0,0,0.8)]`} onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div className="flex items-center justify-between p-3 border-b border-slate-800 bg-[#1E2329] shrink-0">
           <div className="flex items-center gap-2.5 flex-wrap">
               <div className="flex items-center gap-2">
                   <h2 className="text-lg font-bold text-slate-100 flex items-center gap-1.5">
                       <span>{symbol}</span>
                   </h2>

                   {/* 🎯 方案 C：上下箭头巡检导航控制组件 */}
                   <div className="flex items-center gap-1 bg-slate-900/95 px-1.5 py-0.5 rounded border border-slate-700/80 shadow-inner">
                       <button 
                           onClick={handlePrevStep}
                           className="flex items-center gap-0.5 px-2 py-1 bg-slate-800 hover:bg-indigo-600 text-slate-200 hover:text-white rounded text-[11px] font-bold border border-slate-700 hover:border-indigo-400 transition-all shadow-sm active:scale-95"
                           title="上一个 (可按键盘 ↑ 上箭头)：同一币前一周期 / 前一个币最后周期"
                       >
                           <ArrowUp size={13} className="text-cyan-400 stroke-[2.5]" />
                           <span>上一看 (↑)</span>
                       </button>
                       
                       <button 
                           onClick={handleNextStep}
                           className="flex items-center gap-0.5 px-2 py-1 bg-slate-800 hover:bg-indigo-600 text-slate-200 hover:text-white rounded text-[11px] font-bold border border-slate-700 hover:border-indigo-400 transition-all shadow-sm active:scale-95"
                           title="下一个 (可按键盘 ↓ 下箭头)：同一币下一周期 / 下一个币首个周期"
                       >
                           <ArrowDown size={13} className="text-amber-400 stroke-[2.5]" />
                           <span>下一看 (↓)</span>
                       </button>

                       {/* 进度计数器 */}
                       <div className="flex items-center gap-1.5 text-[10px] font-mono px-2 py-0.5 bg-slate-950/80 rounded border border-slate-800 text-slate-300">
                           <span className="text-indigo-400 font-bold">{symbol}</span>
                           <span className="text-slate-500">[{effectiveSymbolList.length > 0 ? `${currentSymIdx + 1}/${effectiveSymbolList.length}` : '1/1'}]</span>
                           <span className="text-slate-600">·</span>
                           <span className="text-amber-300 font-bold">{timeframe}</span>
                           {inspectionTfs.length > 0 && (
                               <span className="text-emerald-400 font-semibold">[{inspectionTfs.indexOf(timeframe) >= 0 ? inspectionTfs.indexOf(timeframe) + 1 : 1}/{inspectionTfs.length} 周期]</span>
                           )}
                       </div>
                   </div>

                    {/* ⚡ 系统原生战术标绘与多引擎极速切换 */}
                    <div className="flex items-center bg-slate-900/90 p-0.5 rounded-lg border border-slate-700/80 shadow-inner">
                        <button
                            onClick={() => { setChartEngine('TACTICAL'); localStorage.setItem('SAVIOR_CHART_ENGINE_PREF_V2', 'TACTICAL'); }}
                            className={`flex items-center gap-1 px-2.5 py-1 rounded text-[10px] font-bold transition-all ${
                                chartEngine === 'TACTICAL'
                                    ? 'bg-gradient-to-r from-indigo-600 to-purple-600 text-white shadow-md shadow-indigo-950/60 ring-1 ring-indigo-400'
                                    : 'text-slate-400 hover:text-slate-200'
                            }`}
                            title="系统原生战术标绘图（推荐）：固定在当前页面不跳动，高精展示首根发散/穿越形态、List4突破与防守决策线及实况审计"
                        >
                            <Activity size={11} className={chartEngine === 'TACTICAL' ? 'text-indigo-200' : 'text-slate-400'} />
                            <span>战术标绘/审计 (原生推荐)</span>
                        </button>
                        <button
                            onClick={() => { setChartEngine('LIGHTWEIGHT'); localStorage.setItem('SAVIOR_CHART_ENGINE_PREF_V2', 'LIGHTWEIGHT'); }}
                            className={`flex items-center gap-1 px-2 py-1 rounded text-[10px] font-bold transition-all ${
                                chartEngine === 'LIGHTWEIGHT'
                                    ? 'bg-gradient-to-r from-emerald-600 to-teal-600 text-white shadow-md shadow-emerald-950/60 ring-1 ring-emerald-400'
                                    : 'text-slate-400 hover:text-slate-200'
                            }`}
                            title="TradingView 官方 Lightweight Charts：HTML5 Canvas 硬件加速 60FPS 极速渲染，本地固定窗口"
                        >
                            <Zap size={11} className={chartEngine === 'LIGHTWEIGHT' ? 'text-emerald-200' : 'text-slate-400'} />
                            <span>极速 Canvas (60帧)</span>
                        </button>
                        <button
                            onClick={() => { setChartEngine('TRADINGVIEW'); localStorage.setItem('SAVIOR_CHART_ENGINE_PREF_V2', 'TRADINGVIEW'); }}
                            className={`flex items-center gap-1 px-2 py-1 rounded text-[10px] font-bold transition-all ${
                                chartEngine === 'TRADINGVIEW'
                                    ? 'bg-gradient-to-r from-cyan-600 to-blue-600 text-white shadow-md shadow-cyan-950/60 ring-1 ring-cyan-400'
                                    : 'text-slate-400 hover:text-slate-200'
                            }`}
                            title="币安 TradingView 外部嵌入图表（包含外部链接与跨域脚本）"
                        >
                            <BarChart2 size={11} className={chartEngine === 'TRADINGVIEW' ? 'text-cyan-200' : 'text-slate-400'} />
                            <span>币安 TradingView (外部)</span>
                        </button>
                    </div>

                    {!isTradeViewMode && resolvedTriggerSources.length > 0 && (
                        <div className="flex items-center gap-1 px-2 py-0.5 rounded border border-slate-700/80 bg-slate-900/90 shadow-sm">
                            <TriggerSourceBadges sources={resolvedTriggerSources} variant="header" prefix="🎯 触发来源:" />
                        </div>
                    )}
                    {!isTradeViewMode && resolvedTriggerSources.length === 0 && signalPattern && (
                        <span className={`text-[10px] font-bold px-2 py-0.5 rounded border shadow-sm ${signalPattern === "发散" ? "bg-cyan-500/20 text-cyan-300 border-cyan-500/40" : signalPattern === "穿越" ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/40" : "bg-indigo-500/20 text-indigo-300 border-indigo-500/40"}`}>
                            🎯 信号源: {signalPattern}
                        </span>
                    )}
                    {!isTradeViewMode && initialTimeframe && timeframe !== initialTimeframe && (
                        <span className="text-[10px] font-bold px-2 py-0.5 rounded border bg-amber-500/20 text-amber-300 border-amber-500/40 shadow-sm flex items-center gap-1" title={`当前查看周期为 ${timeframe}，突破/防守决策线由 ${initialTimeframe} 原生信号映射`}>
                            <AlertTriangle size={11} className="text-amber-400" />
                            <span>原生周期: {initialTimeframe} (当前为 {timeframe} 映射)</span>
                        </span>
                    )}
                    {!isTradeViewMode && initialTimeframe && timeframe === initialTimeframe && (
                        <span className="text-[10px] font-bold px-2 py-0.5 rounded border bg-emerald-500/20 text-emerald-300 border-emerald-500/40 shadow-sm flex items-center gap-1">
                            <CheckCircle2 size={11} className="text-emerald-400" />
                            <span>信号原生周期 ({timeframe})</span>
                        </span>
                    )}
                    {isTradeViewMode && (
                        <span className="text-[10px] font-bold px-2 py-0.5 rounded border bg-indigo-500/20 text-indigo-300 border-indigo-500/40 shadow-sm">
                            💼 交易与持仓流水
                        </span>
                    )}
                   <button 
                       onClick={() => {
                           setIsMeasuring(!isMeasuring);
                           setMeasureStart(null);
                           setMeasureEnd(null);
                       }} 
                       className={`p-1 rounded ${isMeasuring ? 'bg-amber-600 text-white' : 'bg-slate-700 text-slate-300'}`}
                       title="测量涨跌幅"
                   >
                       <Ruler size={14} />
                   </button>
                   <button
                       onClick={() => setShowDivergenceMarkers(!showDivergenceMarkers)}
                       className={`flex items-center gap-1.5 px-2 py-1 rounded text-[10px] font-bold transition-all border ${
                           showDivergenceMarkers 
                               ? 'bg-cyan-950/70 border-cyan-500/50 text-cyan-300 shadow-[0_0_10px_rgba(6,182,212,0.2)]' 
                               : 'bg-slate-800 border-slate-700 text-slate-400 hover:text-slate-200'
                       }`}
                       title="在K线图上标记列表2多/空发散形态的第1根K线（多在下方，空在上方）"
                   >
                       <Zap size={11} className={showDivergenceMarkers ? 'text-cyan-400 fill-cyan-400' : 'text-slate-500'} />
                       <span>首根发散: {showDivergenceMarkers ? '开启' : '关闭'}</span>
                       {showDivergenceMarkers && (
                           <span className="flex items-center gap-1 ml-0.5 text-[9px] font-mono">
                               <span className="text-emerald-400">多{bullishDivergenceCount}</span>
                               <span className="text-slate-500">/</span>
                               <span className="text-rose-400">空{bearishDivergenceCount}</span>
                           </span>
                       )}
                   </button>
                   <span className="text-[10px] text-slate-400 bg-slate-800 px-1 rounded">永续合约</span>
                   <span className={`text-[9px] px-2 py-0.5 rounded border flex items-center gap-1 transition-colors ${lastUpdated > Date.now() - 10000 ? 'bg-emerald-950/80 border-emerald-500/50 text-emerald-400 shadow-[0_0_8px_rgba(16,185,129,0.2)]' : 'bg-slate-800 border-slate-600 text-slate-500'}`}>
                       <Zap size={10} className={lastUpdated > Date.now() - 10000 ? 'animate-pulse text-emerald-400 fill-emerald-400' : 'text-slate-500'}/>
                       {lastUpdated > Date.now() - 10000 ? '⚡ WS实时推流' : '连接中...'}
                   </span>
               </div>
           </div>

           <div className="flex items-center gap-2">
               {source === 'list4' && !disablePortal && executeTradeSafe && (() => {
                   const rawDir = String(propDirection || propSide || 'LONG').toUpperCase();
                   const isShortDir = rawDir === 'SHORT' || rawDir === '空' || rawDir.includes('SHORT');
                   const tradeSide = isShortDir ? PositionSide.SHORT : PositionSide.LONG;
                   let autoAmtText = '自动数量';
                   try {
                       const rawId = typeof window !== 'undefined' ? localStorage.getItem('SCANNER_SELECTED_STRATEGY_ID') : '';
                       const cleanId = rawId ? (rawId.startsWith('"') ? JSON.parse(rawId) : rawId) : '';
                       const savedAction = (cleanId ? localStorage.getItem(`SCANNER_ACTION_CONFIG_${cleanId}`) : null) ||
                                           localStorage.getItem('SCANNER_ACTION_CONFIG') ||
                                           localStorage.getItem('SCANNER_ACTION_CONFIG_strat-1');
                       if (savedAction) {
                           const parsed = JSON.parse(savedAction);
                           if (parsed && typeof parsed === 'object') {
                               autoAmtText = parsed.positionSizeMode === 'VARIABLE'
                                   ? `${parsed.variablePercentage || 2}%`
                                   : `${parsed.openAmount || 10}U`;
                           }
                       }
                   } catch (e) {}

                   const latestCandleClose = fullData.length > 0 ? fullData[fullData.length - 1].close : 0;
                   const targetPrice = Number(latestCandleClose || currentPrice || entryPrice || 0);

                   return (
                       <>
                           <button
                               onClick={() => {
                                   if (isQuickOpening) return;
                                   setIsQuickOpening(true);
                                   setTimeout(() => setIsQuickOpening(false), 2000);
                                   executeTradeSafe(
                                       symbol,
                                       tradeSide,
                                       targetPrice,
                                       "[列表4一键开仓] Manual L4 Force",
                                       initialTimeframe || timeframe,
                                       signalCandle
                                   );
                               }}
                               disabled={isQuickOpening}
                               title={`按当前策略自动开仓方向(${isShortDir ? '做空' : '做多'})与数量(${autoAmtText})立即一键开仓`}
                               className={`flex items-center gap-1 px-2.5 py-1 rounded text-[10px] font-bold transition-all border shadow-sm ${
                                   isQuickOpening
                                       ? 'bg-slate-800 border-slate-600 text-slate-300 cursor-not-allowed'
                                       : isShortDir
                                           ? 'bg-rose-600 hover:bg-rose-500 border-rose-400/50 text-white shadow-rose-950/50 active:scale-95 cursor-pointer'
                                           : 'bg-emerald-600 hover:bg-emerald-500 border-emerald-400/50 text-white shadow-emerald-950/50 active:scale-95 cursor-pointer'
                               }`}
                           >
                               {isQuickOpening ? <Check size={11} className="text-emerald-400" /> : <Zap size={11} className="fill-current" />}
                               <span>
                                   {isQuickOpening ? '已发开仓指令' : `一键开仓 (${isShortDir ? '空' : '多'} · ${autoAmtText})`}
                               </span>
                           </button>
                           <div className="px-2.5 py-0.5 bg-[#0b0e11] border border-slate-700/60 rounded flex flex-col justify-center leading-tight">
                               <span className="text-[8px] text-slate-500 font-mono leading-none">正在查看</span>
                               <span className="text-[10px] font-bold text-white font-mono tracking-wider leading-tight">{symbol.replace('USDT', '')}</span>
                           </div>
                       </>
                   );
               })()}
               {isTradeLogSource && !disablePortal && onQuickOpenFromTradeLog && (() => {
                   const coinSym = symbol.replace(/USDT$/i, '');
                   const latestCandleClose = fullData.length > 0 ? fullData[fullData.length - 1].close : 0;
                   const targetPrice = Number(
                       latestCandleClose || currentPrice || resolvedTradeLogQuickDefaults.closePrice || entryPrice || 0
                   );
                   const parsedQty = Math.max(0, parseFloat(tradeLogQuickQtyStr) || 0);
                   const parsedUsdt = Math.max(0, parseFloat(tradeLogQuickUsdtStr) || 0);
                   const effectiveQty = tradeLogQuickEditMode === 'USDT'
                       ? (targetPrice > 0 && parsedUsdt > 0 ? parsedUsdt / targetPrice : 0)
                       : parsedQty;
                   const effectiveUsdt = tradeLogQuickEditMode === 'USDT'
                       ? parsedUsdt
                       : (targetPrice > 0 && parsedQty > 0 ? parsedQty * targetPrice : resolvedTradeLogQuickDefaults.defaultAmountUsdt);

                   const displayQtyText = effectiveQty > 0
                       ? `${formatQuickQty(effectiveQty)} ${coinSym}`
                       : (effectiveUsdt > 0 ? `${effectiveUsdt.toFixed(1)}U` : '设置数量');
                   const isShortSelected = tradeLogQuickSide === PositionSide.SHORT;

                   const applyQuickQty = (nextQty: number) => {
                       setTradeLogUserEdited(true);
                       setTradeLogQuickEditMode('QTY');
                       setTradeLogQuickQtyStr(formatQuickQty(nextQty));
                       if (targetPrice > 0 && nextQty > 0) {
                           setTradeLogQuickUsdtStr((nextQty * targetPrice).toFixed(2));
                       }
                   };

                   const applyQuickUsdt = (nextUsdt: number) => {
                       setTradeLogUserEdited(true);
                       setTradeLogQuickEditMode('USDT');
                       setTradeLogQuickUsdtStr(nextUsdt > 0 ? nextUsdt.toFixed(2) : '');
                       if (targetPrice > 0 && nextUsdt > 0) {
                           setTradeLogQuickQtyStr(formatQuickQty(nextUsdt / targetPrice));
                       }
                   };

                   const handleResetDefaults = () => {
                       const defQty = resolvedTradeLogQuickDefaults.defaultQty;
                       const defUsdt = resolvedTradeLogQuickDefaults.defaultAmountUsdt > 0
                           ? resolvedTradeLogQuickDefaults.defaultAmountUsdt
                           : (targetPrice > 0 && defQty > 0 ? defQty * targetPrice : 0);
                       setTradeLogQuickSide(resolvedTradeLogQuickDefaults.defaultSide);
                       setTradeLogQuickQtyStr(formatQuickQty(defQty));
                       setTradeLogQuickUsdtStr(defUsdt > 0 ? defUsdt.toFixed(2) : '');
                       setTradeLogQuickEditMode(defQty > 0 ? 'QTY' : 'USDT');
                       setTradeLogUserEdited(false);
                   };

                   const handleConfirmQuickOpen = () => {
                       if (isQuickOpening) return;
                       if (effectiveQty <= 0 || targetPrice <= 0) return;
                       setIsQuickOpening(true);
                       setTimeout(() => setIsQuickOpening(false), 2000);
                       setShowTradeLogQuickOpen(false);
                       onQuickOpenFromTradeLog(
                           symbol,
                           tradeLogQuickSide,
                           effectiveQty,
                           targetPrice,
                           tradeLogQuickEditMode === 'USDT' && effectiveUsdt > 0 ? effectiveUsdt : undefined
                       );
                   };

                   const effectiveDisplayUsdt = !tradeLogUserEdited && tradeLogQuickEditMode === 'QTY' && targetPrice > 0 && parsedQty > 0
                       ? parsedQty * targetPrice
                       : effectiveUsdt;

                   return (
                       <div className="relative">
                           <button
                               type="button"
                               onClick={() => {
                                   if (!tradeLogUserEdited && targetPrice > 0 && parsedQty > 0 && !tradeLogQuickUsdtStr) {
                                       setTradeLogQuickUsdtStr((parsedQty * targetPrice).toFixed(2));
                                   } else if (!tradeLogUserEdited && targetPrice > 0 && parsedQty <= 0 && parsedUsdt <= 0) {
                                       applyQuickUsdt(10);
                                       setTradeLogUserEdited(false);
                                   }
                                   setShowTradeLogQuickOpen(prev => !prev);
                               }}
                               disabled={isQuickOpening}
                               title="默认按该交易日志平仓时的方向与数量一键开仓，点击可查看或修改方向和数量"
                               className={`flex items-center gap-1 px-2.5 py-1 rounded text-[10px] font-bold transition-all border shadow-sm ${
                                   isQuickOpening
                                       ? 'bg-slate-800 border-slate-600 text-slate-300 cursor-not-allowed'
                                       : isShortSelected
                                           ? 'bg-rose-600 hover:bg-rose-500 border-rose-400/50 text-white shadow-rose-950/50 active:scale-95 cursor-pointer'
                                           : 'bg-emerald-600 hover:bg-emerald-500 border-emerald-400/50 text-white shadow-emerald-950/50 active:scale-95 cursor-pointer'
                               }`}
                           >
                               {isQuickOpening ? <Check size={11} className="text-emerald-400" /> : <Zap size={11} className="fill-current" />}
                               <span>
                                   {isQuickOpening
                                       ? '已发开仓指令'
                                       : `一键开仓 (${isShortSelected ? '空' : '多'} · ${displayQtyText})`}
                               </span>
                           </button>

                           {showTradeLogQuickOpen && (
                               <div
                                   className="absolute right-0 top-full mt-2 z-[120] w-80 bg-[#0f172a] border border-slate-700 rounded-xl shadow-2xl p-3.5 space-y-3 text-slate-200"
                                   onClick={(e) => e.stopPropagation()}
                               >
                                   <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                                       <div>
                                           <div className="text-xs font-bold text-white flex items-center gap-1.5">
                                               <Zap size={12} className="text-amber-400" />
                                               <span>一键开仓 · {coinSym}</span>
                                           </div>
                                           <div className="text-[10px] text-slate-400 mt-0.5">
                                               {resolvedTradeLogQuickDefaults.isFromClosed
                                                   ? '默认带入平仓时方向与数量，可随时修改'
                                                   : '默认带入当前日志方向与数量，可随时修改'}
                                           </div>
                                       </div>
                                       <button
                                           type="button"
                                           onClick={() => setShowTradeLogQuickOpen(false)}
                                           className="p-1 text-slate-400 hover:text-white rounded hover:bg-slate-800"
                                       >
                                           <X size={14} />
                                       </button>
                                   </div>

                                   {resolvedTradeLogQuickDefaults.defaultQty > 0 && (
                                       <div className="px-2.5 py-1.5 rounded-lg bg-slate-900/90 border border-slate-800 flex items-center justify-between text-[10px]">
                                           <span className="text-slate-400">
                                               {resolvedTradeLogQuickDefaults.isFromClosed ? '平仓原记录:' : '日志原记录:'}
                                           </span>
                                           <span className="font-mono font-bold text-slate-200">
                                               {resolvedTradeLogQuickDefaults.defaultSide === PositionSide.SHORT ? '空' : '多'} · {formatQuickQty(resolvedTradeLogQuickDefaults.defaultQty)} {coinSym}
                                               {resolvedTradeLogQuickDefaults.defaultAmountUsdt > 0 && (
                                                   <span className="text-cyan-400 ml-1">
                                                       (≈{resolvedTradeLogQuickDefaults.defaultAmountUsdt.toFixed(2)} U)
                                                   </span>
                                               )}
                                           </span>
                                       </div>
                                   )}

                                   <div className="space-y-1">
                                       <div className="text-[10px] font-bold text-slate-400">开仓方向（可修改）</div>
                                       <div className="grid grid-cols-2 gap-1.5">
                                           <button
                                               type="button"
                                               onClick={() => { setTradeLogQuickSide(PositionSide.LONG); setTradeLogUserEdited(true); }}
                                               className={`py-1.5 rounded-lg text-xs font-bold border transition-all ${
                                                   tradeLogQuickSide === PositionSide.LONG
                                                       ? 'bg-emerald-600 text-white border-emerald-400 shadow-sm'
                                                       : 'bg-slate-800/70 text-slate-400 border-slate-700 hover:text-white'
                                               }`}
                                           >
                                               做多 (LONG)
                                           </button>
                                           <button
                                               type="button"
                                               onClick={() => { setTradeLogQuickSide(PositionSide.SHORT); setTradeLogUserEdited(true); }}
                                               className={`py-1.5 rounded-lg text-xs font-bold border transition-all ${
                                                   tradeLogQuickSide === PositionSide.SHORT
                                                       ? 'bg-rose-600 text-white border-rose-400 shadow-sm'
                                                       : 'bg-slate-800/70 text-slate-400 border-slate-700 hover:text-white'
                                               }`}
                                           >
                                               做空 (SHORT)
                                           </button>
                                       </div>
                                   </div>

                                   <div className="space-y-2">
                                       <div className="flex items-center justify-between text-[10px]">
                                           <span className="font-bold text-slate-400">开仓数量 / 金额（可修改）</span>
                                           <span className="font-mono text-cyan-400">
                                               现价: {targetPrice > 0 ? formatPrice(targetPrice) : '--'}
                                           </span>
                                       </div>
                                       <div className="grid grid-cols-2 gap-2">
                                           <div>
                                               <label className="block text-[9px] text-slate-400 mb-0.5">币数量 ({coinSym})</label>
                                               <input
                                                   type="number"
                                                   step="any"
                                                   min="0"
                                                   value={tradeLogQuickQtyStr}
                                                   onChange={(e) => {
                                                       const raw = e.target.value;
                                                       setTradeLogUserEdited(true);
                                                       setTradeLogQuickEditMode('QTY');
                                                       setTradeLogQuickQtyStr(raw);
                                                       const val = parseFloat(raw) || 0;
                                                       if (targetPrice > 0 && val > 0) {
                                                           setTradeLogQuickUsdtStr((val * targetPrice).toFixed(2));
                                                       } else {
                                                           setTradeLogQuickUsdtStr('');
                                                       }
                                                   }}
                                                   placeholder="输入币数"
                                                   className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs font-mono font-bold text-white focus:outline-none focus:border-emerald-500"
                                               />
                                           </div>
                                           <div>
                                               <label className="block text-[9px] text-slate-400 mb-0.5">折合价值 (USDT)</label>
                                               <input
                                                   type="number"
                                                   step="any"
                                                   min="0"
                                                   value={tradeLogQuickUsdtStr || (effectiveDisplayUsdt > 0 ? effectiveDisplayUsdt.toFixed(2) : '')}
                                                   onChange={(e) => {
                                                       const raw = e.target.value;
                                                       setTradeLogUserEdited(true);
                                                       setTradeLogQuickEditMode('USDT');
                                                       setTradeLogQuickUsdtStr(raw);
                                                       const val = parseFloat(raw) || 0;
                                                       if (targetPrice > 0 && val > 0) {
                                                           setTradeLogQuickQtyStr(formatQuickQty(val / targetPrice));
                                                       } else {
                                                           setTradeLogQuickQtyStr('');
                                                       }
                                                   }}
                                                   placeholder="输入U金额"
                                                   className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs font-mono font-bold text-white focus:outline-none focus:border-emerald-500"
                                               />
                                           </div>
                                       </div>

                                       <div className="flex flex-wrap gap-1">
                                           {resolvedTradeLogQuickDefaults.defaultQty > 0 && (
                                               <button
                                                   type="button"
                                                   onClick={handleResetDefaults}
                                                   className="px-1.5 py-0.5 bg-indigo-950/70 hover:bg-indigo-800/70 text-indigo-300 rounded text-[10px] border border-indigo-700/60"
                                               >
                                                   恢复默认
                                               </button>
                                           )}
                                           {resolvedTradeLogQuickDefaults.defaultQty > 0 && (
                                               <>
                                                   <button type="button" onClick={() => applyQuickQty(resolvedTradeLogQuickDefaults.defaultQty * 0.5)} className="px-1.5 py-0.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-[10px] font-mono border border-slate-700">0.5×</button>
                                                   <button type="button" onClick={() => applyQuickQty(resolvedTradeLogQuickDefaults.defaultQty)} className="px-1.5 py-0.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-[10px] font-mono border border-slate-700">1×</button>
                                                   <button type="button" onClick={() => applyQuickQty(resolvedTradeLogQuickDefaults.defaultQty * 2)} className="px-1.5 py-0.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-[10px] font-mono border border-slate-700">2×</button>
                                               </>
                                           )}
                                           <button type="button" onClick={() => applyQuickUsdt(10)} className="px-1.5 py-0.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-[10px] font-mono border border-slate-700">10U</button>
                                           <button type="button" onClick={() => applyQuickUsdt(20)} className="px-1.5 py-0.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-[10px] font-mono border border-slate-700">20U</button>
                                           <button type="button" onClick={() => applyQuickUsdt(50)} className="px-1.5 py-0.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-[10px] font-mono border border-slate-700">50U</button>
                                           <button type="button" onClick={() => applyQuickUsdt(100)} className="px-1.5 py-0.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-[10px] font-mono border border-slate-700">100U</button>
                                       </div>
                                   </div>

                                   <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-800">
                                       <button
                                           type="button"
                                           onClick={() => setShowTradeLogQuickOpen(false)}
                                           className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg text-[11px] font-bold"
                                       >
                                           取消
                                       </button>
                                       <button
                                           type="button"
                                           onClick={handleConfirmQuickOpen}
                                           disabled={effectiveQty <= 0 || targetPrice <= 0 || isQuickOpening}
                                           className={`px-3.5 py-1.5 rounded-lg text-[11px] font-bold text-white flex items-center gap-1 shadow-md disabled:opacity-50 disabled:cursor-not-allowed ${
                                               isShortSelected
                                                   ? 'bg-rose-600 hover:bg-rose-500'
                                                   : 'bg-emerald-600 hover:bg-emerald-500'
                                           }`}
                                       >
                                           <Zap size={12} className="fill-current" />
                                           <span>
                                               立即开仓 ({isShortSelected ? '空' : '多'} · {effectiveDisplayUsdt > 0 ? `${effectiveDisplayUsdt.toFixed(2)} U` : `${formatQuickQty(effectiveQty)} ${coinSym}`})
                                           </span>
                                       </button>
                                   </div>
                               </div>
                           )}
                       </div>
                   );
               })()}
               {!isAutoScroll && (
                   <button 
                       onClick={handleResetToLatest}
                       className="flex items-center gap-1 bg-indigo-600 hover:bg-indigo-500 text-white px-2 py-1 rounded text-[10px] font-bold transition-colors animate-pulse"
                   >
                       <ArrowRight size={10} /> 回到最新
                   </button>
               )}
               <button 
                   onClick={() => { setFullData([]); setStartIndex(0); setError(null); setLoading(true); }}
                   className="flex items-center gap-1 bg-slate-800 hover:bg-slate-700 text-white px-2 py-1 rounded text-[10px] font-bold transition-colors"
               >
                   <RefreshCw size={10} /> 刷新
               </button>
               <button 
                   onClick={() => (window as any).setManualSymbol(symbol)}
                   className="flex items-center gap-1 bg-amber-600 hover:bg-amber-500 text-white px-2 py-1 rounded text-[10px] font-bold transition-colors"
                   title="币名转移到手动开仓"
               >
                   <ArrowRight size={10} /> 币名转移
               </button>
               <button onClick={() => { onClose(); }} className="p-1.5 hover:bg-slate-700 rounded text-slate-400 hover:text-white"><X size={18} /></button>
           </div>
        </div>

        {/* 🎯 方案 C：多周期巡检选择工具栏 (Multi-Timeframe Inspection Toolbar) */}
        <div className="flex flex-wrap items-center justify-between px-3 py-1 bg-[#141820] border-b border-slate-800 text-[11px] gap-2 shrink-0">
            {/* 快速直切当前周期 */}
            <div className="flex items-center gap-2 flex-wrap">
                <span className="text-[10px] text-slate-400 font-bold flex items-center gap-1">
                    <Clock size={11} className="text-amber-400" />
                    <span>查看周期:</span>
                </span>
                <div className="flex items-center gap-1 flex-wrap">
                    {TIMEFRAMES.map(tf => {
                        const isActive = timeframe === tf;
                        const isChecked = inspectionTfs.includes(tf);
                        const isTriggered = highlightTf === tf;
                        const isOriginTf = initialTimeframe === tf;
                        return (
                            <button
                                key={tf}
                                onClick={() => {
                                    setTimeframe(tf);
                                    if (onTimeframeChange) onTimeframeChange(tf);
                                }}
                                className={`px-2 py-0.5 rounded text-[10px] font-bold transition-all relative flex items-center gap-0.5 ${
                                    isActive
                                        ? 'bg-indigo-600 text-white shadow-sm ring-1 ring-indigo-400'
                                        : isOriginTf
                                            ? 'bg-emerald-950/80 text-emerald-400 border border-emerald-500/60 hover:bg-emerald-900/60 shadow-sm'
                                            : isChecked
                                                ? 'bg-slate-800 text-amber-300 border border-amber-500/40 hover:bg-slate-700'
                                                : isTriggered
                                                    ? 'text-indigo-400 bg-indigo-500/10'
                                                    : 'text-slate-400 hover:text-slate-200 bg-slate-900/60'
                                }`}
                                title={isOriginTf ? `信号原生周期: ${tf}` : `点击切换到 ${tf} 周期`}
                            >
                                <span>{tf}</span>
                                {isOriginTf && (
                                    <span className="text-[9px] px-1 py-0.2 rounded bg-emerald-500/25 text-emerald-300 font-normal">源</span>
                                )}
                                {isChecked && !isOriginTf && (
                                    <span className="w-1.5 h-1.5 rounded-full bg-amber-400 inline-block ml-0.5" title="已加入上下箭头巡检" />
                                )}
                            </button>
                        );
                    })}
                </div>
            </div>

            {/* 方案C 核心：巡检周期多选与预设 */}
            <div className="flex items-center gap-2">
                <div className="flex items-center gap-1.5 bg-slate-900/90 px-2 py-0.5 rounded border border-indigo-500/30">
                    <span className="text-[10px] text-indigo-300 font-bold flex items-center gap-1">
                        <Layers size={11} className="text-indigo-400" />
                        <span>上下箭头巡检周期多选:</span>
                    </span>

                    <div className="flex items-center gap-1">
                        {['15s', '1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '1d', '1w'].map(tf => {
                            const isChecked = inspectionTfs.includes(tf);
                            return (
                                <button
                                    key={tf}
                                    onClick={() => toggleInspectionTf(tf)}
                                    className={`px-1.5 py-0.5 rounded text-[9px] font-bold transition-all flex items-center gap-0.5 border ${
                                        isChecked
                                            ? 'bg-emerald-950/80 border-emerald-500/60 text-emerald-300 shadow-[0_0_6px_rgba(16,185,129,0.2)]'
                                            : 'bg-slate-950/40 border-slate-800 text-slate-500 hover:text-slate-300 hover:border-slate-700'
                                    }`}
                                    title={`点击将 ${tf} 勾选入上下键巡检序列`}
                                >
                                    {isChecked ? <Check size={8} className="text-emerald-400 stroke-[3]" /> : <span className="w-2 inline-block" />}
                                    <span>{tf}</span>
                                </button>
                            );
                        })}
                    </div>

                    <div className="flex items-center gap-1 ml-1 border-l border-slate-700/80 pl-1.5">
                        <button
                            onClick={() => updateInspectionTfs(['15m', '1h', '4h'])}
                            className="px-1.5 py-0.5 bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white rounded text-[9px] transition-colors border border-slate-700"
                            title="设置巡检周期：15m + 1h + 4h"
                        >
                            短线
                        </button>
                        <button
                            onClick={() => updateInspectionTfs(['1h', '4h', '1d'])}
                            className="px-1.5 py-0.5 bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white rounded text-[9px] transition-colors border border-slate-700"
                            title="设置巡检周期：1h + 4h + 1d"
                        >
                            趋势
                        </button>
                        <button
                            onClick={() => updateInspectionTfs(['15m', '1h', '4h', '1d', '1w'])}
                            className="px-1.5 py-0.5 bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white rounded text-[9px] transition-colors border border-slate-700"
                            title="设置巡检周期：全波段"
                        >
                            全波段
                        </button>
                        <button
                            onClick={() => updateInspectionTfs([timeframe || '1d'])}
                            className="px-1.5 py-0.5 bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white rounded text-[9px] transition-colors border border-slate-700"
                            title="仅巡检当前周期"
                        >
                            单周期
                        </button>
                    </div>
                </div>
            </div>
        </div>

        {/* Chart Area */}
        {chartEngine === 'TRADINGVIEW' ? (
            <div className="flex-1 w-full h-full relative overflow-hidden bg-[#161A25]">
                <BinanceTradingViewChart
                    symbol={symbol}
                    timeframe={timeframe}
                    isFutures={true}
                    entryPrice={entryPrice}
                    entryTime={entryTime}
                    side={propSide || propDirection}
                />
            </div>
        ) : chartEngine === 'LIGHTWEIGHT' ? (
            <div className="flex-1 w-full h-full relative overflow-hidden bg-[#161A25]">
                <LightweightKlineChart
                    symbol={symbol}
                    timeframe={timeframe}
                    klines={fullData}
                    entryPrice={entryPrice}
                    side={propSide || propDirection}
                    extraLines={extraLines}
                    onRefresh={() => setRetryCount(c => c + 1)}
                />
            </div>
        ) : (
        <div 
            ref={containerRef} 
            className={`flex-1 relative w-full h-full select-none touch-none ${isDragging ? 'cursor-grabbing' : 'cursor-grab'} ${loading ? 'opacity-70 pointer-events-none' : ''}`} 
            onMouseDown={handleMouseDown} 
            onMouseMove={handleMouseMove} 
            onMouseUp={handleMouseUp} 
            onMouseLeave={() => { handleMouseUp(); setHoverIndex(null); setMouseY(null); }} 
            onWheel={handleWheel}
        >
            {/* Bottom-Left Square Statistics Table Overlay */}
            {!error && (dailyStats || fullData.length > 0) && (
                <div
                    onMouseDown={(e) => e.stopPropagation()}
                    className="absolute bottom-7 left-2.5 z-30 w-fit max-w-[min(600px,calc(100%-96px))] bg-[#161c28]/95 border border-slate-700/80 rounded-md shadow-2xl overflow-hidden text-[10px] font-mono text-slate-300 pointer-events-auto select-text backdrop-blur-sm"
                >
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-px bg-slate-800/90 tabular-nums">
                        <div className="bg-[#161c28] flex flex-col justify-center divide-y divide-slate-800/70">
                            <div
                                className="px-2 py-1 flex items-center justify-between gap-2 whitespace-nowrap"
                                title={
                                    dailyStats
                                        ? `口径：日线统计回溯天数 = ${dailyStats.lookbackDays} 天（横盘窗口：近 ${dailyStats.sidewaysDays ?? 7} 天），用于计算历史极值、回撤跌幅与横盘涨跌`
                                        : '日线回溯周期加载中，显示 --'
                                }
                            >
                                <span className="text-slate-400 font-semibold">回测周期</span>
                                <span className="text-yellow-400 font-bold">{dailyStats ? `${dailyStats.lookbackDays}天` : '--'}</span>
                            </div>
                            <div
                                className="px-2 py-1 flex items-center justify-between gap-2 whitespace-nowrap"
                                title={
                                    quoteVolumeOverlayStats.lowToNowDays !== null && quoteVolumeOverlayStats.effectiveLowTime !== null
                                        ? `口径：从${quoteVolumeOverlayStats.lowSourceLabel}（含全部回溯期及实时新低）最低点到当前最新时间经过自然日天数；日线按K线间距折算，非日线按 (当前时间戳 - 最低点时间戳) / 86400000 向下取整 | 最低点日期：${new Date(quoteVolumeOverlayStats.effectiveLowTime).toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai' })} | 精确经过：${quoteVolumeOverlayStats.lowToNowExactDays !== null ? quoteVolumeOverlayStats.lowToNowExactDays.toFixed(1) : quoteVolumeOverlayStats.lowToNowDays} 天`
                                        : '最低点时间或当前时间缺失，显示 --'
                                }
                            >
                                <span className="text-slate-400 font-semibold">最低点到现在</span>
                                <span className={quoteVolumeOverlayStats.lowToNowDays !== null ? 'text-sky-300 font-bold' : 'text-slate-500 font-bold'}>
                                    {quoteVolumeOverlayStats.lowToNowDays !== null ? `${quoteVolumeOverlayStats.lowToNowDays} 天` : '--'}
                                </span>
                            </div>
                        </div>
                        <div className="bg-[#161c28] flex flex-col justify-center divide-y divide-slate-800/70">
                            <div
                                className="px-2 py-1 flex items-center justify-between gap-2 whitespace-nowrap"
                                title={
                                    dailyStats
                                        ? `口径：(前史最高价 - 最新日线收盘价) / 前史最高价 × 100%（取回溯 ${dailyStats.lookbackDays} 天内排除近 ${dailyStats.sidewaysDays ?? 7} 天横盘后的前史最高价到当前日线收盘价回撤幅度，区别于“实际极值涨跌”的最高到最低振幅）`
                                        : '历史实际跌幅加载中，显示 --'
                                }
                            >
                                <span className="text-slate-400 font-semibold">历史实际跌幅</span>
                                <span className="text-rose-400 font-bold">{dailyStats ? `${(dailyStats.maxDrop ?? 0).toFixed(2)}%` : '--'}</span>
                            </div>
                            <div
                                className="px-2 py-1 flex items-center justify-between gap-2 whitespace-nowrap"
                                title={
                                    quoteVolumeOverlayStats.lowToNowPct !== null && quoteVolumeOverlayStats.effectiveLowPrice !== null
                                        ? `口径：(当前实时最新价 - ${quoteVolumeOverlayStats.lowSourceLabel}最低点价) / 最低点价 × 100%（包含近 ${dailyStats?.sidewaysDays ?? 7} 天及盘中实时最低点，区别于“历史实际涨幅”） | 最低点价：${formatPrice(quoteVolumeOverlayStats.effectiveLowPrice)}`
                                        : '最低点价格或当前最新价缺失（或 <= 0），显示 --'
                                }
                            >
                                <span className="text-slate-400 font-semibold">最低点到现在涨幅</span>
                                <span className={`font-bold ${quoteVolumeOverlayStats.lowToNowPct === null ? 'text-slate-500' : quoteVolumeOverlayStats.lowToNowPct > 0 ? 'text-emerald-400' : quoteVolumeOverlayStats.lowToNowPct < 0 ? 'text-rose-400' : 'text-slate-300'}`}>
                                    {formatSignedPct(quoteVolumeOverlayStats.lowToNowPct)}
                                </span>
                            </div>
                        </div>
                        <div
                            className="bg-[#161c28] px-2 py-1 flex items-center justify-between gap-2 whitespace-nowrap"
                            title={
                                dailyStats
                                    ? `口径：(最新日线收盘价 - 前史最低价) / 前史最低价 × 100%（取回溯 ${dailyStats.lookbackDays} 天内排除近 ${dailyStats.sidewaysDays ?? 7} 天横盘后的前史最低价到日线收盘价涨幅，与含近期及实时最低点的“最低点到现在涨幅”口径不同）`
                                    : '历史实际涨幅加载中，显示 --'
                            }
                        >
                            <span className="text-slate-400 font-semibold">历史实际涨幅</span>
                            <span className="text-emerald-400 font-bold">{dailyStats ? `${(dailyStats.maxPump ?? 0).toFixed(2)}%` : '--'}</span>
                        </div>

                        <div
                            className="bg-[#161c28] px-2 py-1 flex items-center justify-between gap-2 whitespace-nowrap"
                            title={
                                dailyStats
                                    ? `口径：前史区间（回溯 ${dailyStats.lookbackDays} 天排除近 ${dailyStats.sidewaysDays ?? 7} 天横盘）极值振幅 | 极值涨 = (前史最高 - 前史最低) / 前史最低 × 100%；极值跌 = (前史最高 - 前史最低) / 前史最高 × 100%`
                                    : '实际极值涨跌加载中，显示 --'
                            }
                        >
                            <span className="text-slate-400 font-semibold">实际极值涨跌</span>
                            {dailyStats ? (
                                <span className="font-bold">
                                    <span className="text-emerald-500">+{(dailyStats.extremeRise ?? 0).toFixed(2)}%</span>
                                    <span className="text-slate-600 mx-0.5">/</span>
                                    <span className="text-rose-500">-{(dailyStats.extremeDrop ?? 0).toFixed(2)}%</span>
                                </span>
                            ) : (
                                <span className="text-slate-500 font-bold">--</span>
                            )}
                        </div>
                        <div
                            className="bg-[#161c28] px-2 py-1 flex items-center justify-between gap-2 whitespace-nowrap"
                            title={
                                dailyStats
                                    ? `口径：以 ${dailyStats.sidewaysDays ?? 7} 天前日线收盘价为基准，统计近 ${dailyStats.sidewaysDays ?? 7} 天横盘窗口内最大波动 | 涨 = (横盘最高 - 基准价) / 基准价 × 100%；跌 = (基准价 - 横盘最低) / 基准价 × 100%`
                                    : '横盘内涨跌加载中，显示 --'
                            }
                        >
                            <span className="text-slate-400 font-semibold">横盘内涨跌</span>
                            {dailyStats ? (
                                <span className="font-bold">
                                    <span className={(dailyStats.sidewaysRise ?? 0) > 0 ? 'text-emerald-400' : 'text-slate-400'}>+{(dailyStats.sidewaysRise ?? 0).toFixed(2)}%</span>
                                    <span className="text-slate-600 mx-0.5">/</span>
                                    <span className={(dailyStats.sidewaysDrop ?? 0) > 0 ? 'text-rose-400' : 'text-slate-400'}>-{(dailyStats.sidewaysDrop ?? 0).toFixed(2)}%</span>
                                </span>
                            ) : (
                                <span className="text-slate-500 font-bold">--</span>
                            )}
                        </div>
                        <div
                            className="bg-[#161c28] px-2 py-1 flex items-center justify-between gap-2 whitespace-nowrap"
                            title={
                                dailyStats
                                    ? '口径：(最新日线收盘价 - 日线 EMA80) / 日线 EMA80 × 100%，衡量日线价格相对 EMA80 均线的偏离程度'
                                    : 'EMA80偏离度加载中，显示 --'
                            }
                        >
                            <span className="text-slate-400 font-semibold">EMA80偏离度</span>
                            {dailyStats ? (
                                <span className={`font-bold ${(dailyStats.ema80Dev ?? 0) >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                                    {(dailyStats.ema80Dev ?? 0) >= 0 ? '+' : ''}{(dailyStats.ema80Dev ?? 0).toFixed(2)}%
                                </span>
                            ) : (
                                <span className="text-slate-500 font-bold">--</span>
                            )}
                        </div>

                        <div className="bg-[#161c28] flex flex-col justify-center divide-y divide-slate-800/70">
                            <div
                                className="px-2 py-1 flex items-center justify-between gap-2 whitespace-nowrap"
                                title={
                                    dailyStats
                                        ? '口径：最近 1 根日线成交量 / 最近 20 根日线成交量均值（按基础币成交量计算倍数，≥1.5x 高亮提示放量）'
                                        : '今日量能比加载中，显示 --'
                                }
                            >
                                <span className="text-slate-400 font-semibold">今日量能比</span>
                                {dailyStats ? (
                                    <span className={`font-bold ${(dailyStats.volRatio ?? 0) >= 1.5 ? 'text-yellow-400 animate-pulse' : 'text-sky-400'}`}>
                                        {(dailyStats.volRatio ?? 0).toFixed(2)}x
                                    </span>
                                ) : (
                                    <span className="text-slate-500 font-bold">--</span>
                                )}
                            </div>
                            <div
                                className="px-2 py-1 flex items-center justify-between gap-2 whitespace-nowrap"
                                title={
                                    quoteVolumeOverlayStats.signalToPrev20Ratio !== null
                                        ? `口径：信号K线成交额 / 信号K线前 ${quoteVolumeOverlayStats.prev20UsedCount} 根${quoteVolumeOverlayStats.prev20UsedCount < 20 ? '（不足20根，按实际可用根数）' : ''}K线成交额均值 = ${Math.round(quoteVolumeOverlayStats.signalQuoteVol || 0).toLocaleString()} / ${Math.round(quoteVolumeOverlayStats.prev20AvgQuoteVol || 0).toLocaleString()} USDT${quoteVolumeOverlayStats.prev20AnyEstimated || quoteVolumeOverlayStats.signalQuoteVolEstimated ? '（含成交量×收盘价估算）' : ''}`
                                        : !quoteVolumeOverlayStats.hasSignalCandle
                                            ? '当前图表无锚定信号K线，信号/前20均额显示 --'
                                            : quoteVolumeOverlayStats.signalQuoteVol === null
                                                ? '信号K线交易额缺失或为 0，信号/前20均额显示 --'
                                                : '信号K线前20根成交额均值缺失或为 0，显示 --'
                                }
                            >
                                <span className="text-slate-400 font-semibold">
                                    信号/前20{quoteVolumeOverlayStats.prev20UsedCount > 0 && quoteVolumeOverlayStats.prev20UsedCount < 20 ? `(${quoteVolumeOverlayStats.prev20UsedCount})` : '均额'}
                                </span>
                                <span className={`font-bold ${quoteVolumeOverlayStats.signalToPrev20Ratio === null ? 'text-slate-500' : quoteVolumeOverlayStats.signalToPrev20Ratio >= 2 ? 'text-amber-300' : 'text-violet-300'}`}>
                                    {quoteVolumeOverlayStats.signalToPrev20Ratio !== null ? `${quoteVolumeOverlayStats.signalToPrev20Ratio.toFixed(2)}x` : '--'}
                                </span>
                            </div>
                        </div>
                        <div
                            className="bg-[#161c28] px-2 py-1 flex items-center justify-between gap-2 whitespace-nowrap"
                            title={
                                quoteVolumeOverlayStats.quoteVol24h !== null
                                    ? `口径：滚动 24 小时累计成交额（USDT，取 24H ticker quoteVolume）= ${Math.round(quoteVolumeOverlayStats.quoteVol24h).toLocaleString()} USDT`
                                    : '暂未获取到滚动 24H 交易额缓存，显示 --'
                            }
                        >
                            <span className="text-slate-400 font-semibold">24小时交易额</span>
                            <span className={quoteVolumeOverlayStats.quoteVol24h !== null ? 'text-cyan-300 font-bold' : 'text-slate-500 font-bold'}>
                                {formatCompactUsdt(quoteVolumeOverlayStats.quoteVol24h)}
                            </span>
                        </div>
                        <div
                            className="bg-[#161c28] px-2 py-1 flex items-center justify-between gap-2 whitespace-nowrap"
                            title={
                                quoteVolumeOverlayStats.quoteVol8am !== null
                                    ? `口径：北京时间 (UTC+8) 当日 08:00（即 UTC 00:00）起累计成交额（USDT）= ${Math.round(quoteVolumeOverlayStats.quoteVol8am).toLocaleString()} USDT`
                                    : '暂未获取到今天 08:00 (UTC+8) 起交易额缓存，显示 --'
                            }
                        >
                            <span className="text-slate-400 font-semibold">今天8点起交易额</span>
                            <span className={quoteVolumeOverlayStats.quoteVol8am !== null ? 'text-amber-300 font-bold' : 'text-slate-500 font-bold'}>
                                {formatCompactUsdt(quoteVolumeOverlayStats.quoteVol8am)}
                            </span>
                        </div>

                        <div
                            className="bg-[#161c28] px-2 py-1 flex items-center justify-between gap-2 whitespace-nowrap"
                            title={
                                quoteVolumeOverlayStats.chg24hPct !== null
                                    ? `口径：(当前最新价 - 24H基准价) / 24H基准价 × 100%${quoteVolumeOverlayStats.open24h ? ` | 24H基准价：${formatPrice(quoteVolumeOverlayStats.open24h)}` : ''}`
                                    : '24小时基准价或当前最新价缺失，显示 --'
                            }
                        >
                            <span className="text-slate-400 font-semibold">24小时涨跌幅</span>
                            <span className={`font-bold ${quoteVolumeOverlayStats.chg24hPct === null ? 'text-slate-500' : quoteVolumeOverlayStats.chg24hPct > 0 ? 'text-emerald-400' : quoteVolumeOverlayStats.chg24hPct < 0 ? 'text-rose-400' : 'text-slate-300'}`}>
                                {formatSignedPct(quoteVolumeOverlayStats.chg24hPct)}
                            </span>
                        </div>
                        <div
                            className="bg-[#161c28] px-2 py-1 flex items-center justify-between gap-2 whitespace-nowrap"
                            title={
                                quoteVolumeOverlayStats.fromLow24hPct !== null
                                    ? `口径：(当前最新价 - 24H最低价) / 24H最低价 × 100% | 24H最低：${formatPrice(quoteVolumeOverlayStats.low24h || 0)}`
                                    : '24小时最低价缺失或为 0，显示 --'
                            }
                        >
                            <span className="text-slate-400 font-semibold">24H 最低→当前</span>
                            <span className={`font-bold ${quoteVolumeOverlayStats.fromLow24hPct === null ? 'text-slate-500' : quoteVolumeOverlayStats.fromLow24hPct > 0 ? 'text-emerald-400' : quoteVolumeOverlayStats.fromLow24hPct < 0 ? 'text-rose-400' : 'text-slate-300'}`}>
                                {formatSignedPct(quoteVolumeOverlayStats.fromLow24hPct)}
                            </span>
                        </div>
                        <div
                            className="bg-[#161c28] px-2 py-1 flex items-center justify-between gap-2 whitespace-nowrap"
                            title={
                                quoteVolumeOverlayStats.fromHigh24hPct !== null
                                    ? `口径：(当前最新价 - 24H最高价) / 24H最高价 × 100% | 24H最高：${formatPrice(quoteVolumeOverlayStats.high24h || 0)}`
                                    : '24小时最高价缺失或为 0，显示 --'
                            }
                        >
                            <span className="text-slate-400 font-semibold">24H 最高→当前</span>
                            <span className={`font-bold ${quoteVolumeOverlayStats.fromHigh24hPct === null ? 'text-slate-500' : quoteVolumeOverlayStats.fromHigh24hPct > 0 ? 'text-emerald-400' : quoteVolumeOverlayStats.fromHigh24hPct < 0 ? 'text-rose-400' : 'text-slate-300'}`}>
                                {formatSignedPct(quoteVolumeOverlayStats.fromHigh24hPct)}
                            </span>
                        </div>

                        <div
                            className="bg-[#161c28] px-2 py-1 flex items-center justify-between gap-2 whitespace-nowrap"
                            title={
                                quoteVolumeOverlayStats.chg8amPct !== null
                                    ? `口径：(当前最新价 - 今日08:00 UTC+8开盘价) / 今日08:00开盘价 × 100% | 8AM基准价：${formatPrice(quoteVolumeOverlayStats.open8am || 0)}`
                                    : '今日 08:00 (UTC+8) 基准价缺失或为 0，显示 --'
                            }
                        >
                            <span className="text-slate-400 font-semibold">8AM起涨跌幅</span>
                            <span className={`font-bold ${quoteVolumeOverlayStats.chg8amPct === null ? 'text-slate-500' : quoteVolumeOverlayStats.chg8amPct > 0 ? 'text-emerald-400' : quoteVolumeOverlayStats.chg8amPct < 0 ? 'text-rose-400' : 'text-slate-300'}`}>
                                {formatSignedPct(quoteVolumeOverlayStats.chg8amPct)}
                            </span>
                        </div>
                        <div
                            className="bg-[#161c28] px-2 py-1 flex items-center justify-between gap-2 whitespace-nowrap"
                            title={
                                quoteVolumeOverlayStats.fromLow8amPct !== null
                                    ? `口径：(当前最新价 - 8AM起区间最低价) / 8AM起区间最低价 × 100% | 8AM最低：${formatPrice(quoteVolumeOverlayStats.low8am || 0)}`
                                    : '今日 08:00 (UTC+8) 起区间最低价数据不足，显示 --'
                            }
                        >
                            <span className="text-slate-400 font-semibold">8AM 最低→当前</span>
                            <span className={`font-bold ${quoteVolumeOverlayStats.fromLow8amPct === null ? 'text-slate-500' : quoteVolumeOverlayStats.fromLow8amPct > 0 ? 'text-emerald-400' : quoteVolumeOverlayStats.fromLow8amPct < 0 ? 'text-rose-400' : 'text-slate-300'}`}>
                                {formatSignedPct(quoteVolumeOverlayStats.fromLow8amPct)}
                            </span>
                        </div>
                        <div
                            className="bg-[#161c28] px-2 py-1 flex items-center justify-between gap-2 whitespace-nowrap"
                            title={
                                quoteVolumeOverlayStats.fromHigh8amPct !== null
                                    ? `口径：(当前最新价 - 8AM起区间最高价) / 8AM起区间最高价 × 100% | 8AM最高：${formatPrice(quoteVolumeOverlayStats.high8am || 0)}`
                                    : '今日 08:00 (UTC+8) 起区间最高价数据不足，显示 --'
                            }
                        >
                            <span className="text-slate-400 font-semibold">8AM 最高→当前</span>
                            <span className={`font-bold ${quoteVolumeOverlayStats.fromHigh8amPct === null ? 'text-slate-500' : quoteVolumeOverlayStats.fromHigh8amPct > 0 ? 'text-emerald-400' : quoteVolumeOverlayStats.fromHigh8amPct < 0 ? 'text-rose-400' : 'text-slate-300'}`}>
                                {formatSignedPct(quoteVolumeOverlayStats.fromHigh8amPct)}
                            </span>
                        </div>
                    </div>
                </div>
            )}

            {loading && !error && fullData.length === 0 && (
                <div className="absolute inset-0 flex flex-col items-center justify-center z-20 bg-[#161A25]/90">
                    <Loader2 size={32} className="animate-spin text-[#FCD535] mb-2" />
                    <span className="text-xs text-slate-400">正在连接节点加载数据...</span>
                </div>
            )}
            
            {loading && !error && fullData.length > 0 && (
                <div className="absolute top-4 right-4 flex items-center gap-2 z-20 bg-slate-800/80 px-3 py-1.5 rounded-full border border-slate-700 shadow-lg backdrop-blur-sm">
                    <Loader2 size={14} className="animate-spin text-[#FCD535]" />
                    <span className="text-[10px] font-bold text-slate-300">切换周期中...</span>
                </div>
            )}
            
            {!loading && !error && fullData.length === 0 && (
                <div className="absolute inset-0 flex flex-col items-center justify-center z-20 text-slate-500">
                    <BarChart2 size={40} className="mb-2 opacity-50" />
                    <span className="text-xs font-bold">暂无 K 线数据</span>
                    <span className="text-[10px] mt-1">请尝试切换周期或刷新</span>
                </div>
            )}
            
            {error && fullData.length === 0 && (
                <div className="absolute inset-0 flex flex-col items-center justify-center z-20 bg-[#161A25]/95 p-6">
                    <AlertTriangle size={32} className="text-amber-400 mb-2 animate-bounce" />
                    <span className="text-sm font-bold text-slate-200 mb-1">{error}</span>
                    <span className="text-[11px] text-slate-400 mb-4">网络请求通道更新中，可刷新重试或切换图表引擎</span>
                    
                    <div className="flex flex-wrap items-center justify-center gap-3">
                        <button 
                            onClick={() => { 
                                setError(null); 
                                setLoading(true); 
                                setRetryCount(c => c + 1); 
                            }} 
                            className="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded text-xs font-bold transition-all shadow-md shadow-indigo-900/40 flex items-center gap-1.5"
                        >
                            <RefreshCw size={12} />
                            <span>重试加载 K 线数据</span>
                        </button>
                        <button 
                            onClick={() => {
                                setError(null);
                                setChartEngine('LIGHTWEIGHT');
                                localStorage.setItem('SAVIOR_CHART_ENGINE_PREF_V2', 'LIGHTWEIGHT');
                            }} 
                            className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white rounded text-xs font-bold transition-all border border-slate-700 flex items-center gap-1.5"
                        >
                            <Zap size={12} className="text-emerald-400" />
                            <span>切换至【极速 Canvas (60帧)】</span>
                        </button>
                    </div>
                </div>
            )}

            {/* Hover Info */}
            {infoData && !loading && !error && (
                <div className="absolute top-4 left-4 z-10 text-[11px] font-mono bg-[#1E2329]/90 p-3 rounded border border-slate-700 shadow-lg pointer-events-none transition-opacity duration-200">
                    <div className="flex gap-4 mb-2">
                        <span className={`font-bold ${infoData.kline.close >= infoData.kline.open ? 'text-[#0ECB81]' : 'text-[#F6465D]'}`}>O: {infoData.kline.open.toFixed(8)}</span>
                        <span className={`font-bold ${infoData.kline.close >= infoData.kline.open ? 'text-[#0ECB81]' : 'text-[#F6465D]'}`}>H: {infoData.kline.high.toFixed(8)}</span>
                        <span className={`font-bold ${infoData.kline.close >= infoData.kline.open ? 'text-[#0ECB81]' : 'text-[#F6465D]'}`}>L: {infoData.kline.low.toFixed(8)}</span>
                        <span className={`font-bold ${infoData.kline.close >= infoData.kline.open ? 'text-[#0ECB81]' : 'text-[#F6465D]'}`}>C: {infoData.kline.close.toFixed(8)}</span>
                    </div>
                    <div className="flex gap-3 text-[10px] opacity-80">
                        <span className="text-[#FACC15]">EMA10: {infoData.ema10?.toFixed(8) || '-'}</span>
                        <span className="text-[#A855F7]">EMA20: {infoData.ema20?.toFixed(8) || '-'}</span>
                        <span className="text-[#3B82F6]">EMA30: {infoData.ema30?.toFixed(8) || '-'}</span>
                        <span className="text-[#F97316]">EMA40: {infoData.ema40?.toFixed(8) || '-'}</span>
                        <span className="text-[#06B6D4]">EMA80: {infoData.ema80?.toFixed(8) || '-'}</span>
                    </div>
                    {infoData.divergenceStatus && (
                        <div className="mt-1.5 flex items-center gap-1.5">
                            {infoData.divergenceStatus === 'LONG' ? (
                                <span className="px-1.5 py-0.5 rounded text-[9.5px] font-bold bg-emerald-950/80 text-emerald-400 border border-emerald-500/50 flex items-center gap-1">
                                    <span>▲</span> 列表2多头发散 (10 &gt; 20 &gt; 30 &gt; 40)
                                </span>
                            ) : (
                                <span className="px-1.5 py-0.5 rounded text-[9.5px] font-bold bg-rose-950/80 text-rose-400 border border-rose-500/50 flex items-center gap-1">
                                    <span>▼</span> 列表2空头发散 (10 &lt; 20 &lt; 30 &lt; 40)
                                </span>
                            )}
                        </div>
                    )}
                    <div className="mt-2 text-[9px] text-slate-500">时间: {new Date(infoData.kline.time).toLocaleString()} | 量: {infoData.kline.volume.toFixed(2)} | 振幅: {infoData.amplitude.toFixed(2)}%</div>
                </div>
            )}
            
            {!loading && !error && renderChart()}
        </div>
        )}
      </div>
    </div>
  );

  if (disablePortal) return modalContent;
  return createPortal(modalContent, document.body);
};

export default React.memo(KlineChartModal);
