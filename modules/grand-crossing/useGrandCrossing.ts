/**
 * [REAL-TIME MODE CODE LOCK - LIST 2 (GRAND CROSSING)]
 * CRITICAL: The core rules, logic, and configuration for List 2 (Grand Crossing)
 * are now STRICTLY LOCKED and MUST NOT be modified under any circumstances.
 * Secondary and double-verification filters are fully completed and locked.
 */

import { useState, useRef, useEffect, useCallback, useMemo } from "react";
import { usePersistedState } from "../../hooks/usePersistedState";
import {
  List2Config,
  ScanConfig,
  ScannerItem,
} from "../../components/Scanner/scannerTypes";
import { analyzeList2Crossing } from "../../services/rules/list2_crossing";
import {
  evaluateConsecutiveVolRiseAtIndex,
  evaluateStrictRules,
  getEffectiveAmplitudeRange,
  getEffectiveMinTurnoverU,
  normalizeStrictRulesConfig,
  STRICT_RULES_REGIME_LABELS,
  strictMarketMetricsCache,
} from "../../services/rules/list2_strict_rules";
import {
  validateCandleCrossEma4Alignment,
  validateFinalSignalCandleAlignment,
  validateList2GroupedResultAlignment,
} from "../../services/rules/list2_signal_validation";
import { fetchWithFallback } from "../../services/apiService";
import { KLineSynthesizer } from "../../services/klineSynthesizer";
import { KLine } from "../../types";
import { saveState, saveStateDebounced } from "../../utils/persistence";
import { audioService } from "../../services/audioService";
import { recordFlightActionThrottled } from "../../services/flightRecorder";
import { priceRegistry } from "../../services/priceRegistry";
import { normalizeSymbol, formatToBinanceSymbol, isValidSymbolFormat } from "../../services/symbolUtils";
import { TimeframeDiagnosticRecord, PatternOccurrenceRecord } from "./types";
import { getLatestEMA } from "../../services/indicators";
import { binanceKlineWs, WsKlineUpdate } from "../../services/binanceKlineWs";
import { klineDailyStore } from "../../services/klineDailyStore";
import { klineMultiTfStore } from "../../services/klineMultiTfStore";
import { l234DataStore } from "../../services/l234DataStore";
import { eventBus } from "../../core/EventBus";
import { list2FastScanner } from "../../services/list2FastScanner";
import {
  resolveEma10x30Enabled,
  resolveSingleK4EmaEnabled,
  resolveTriggerSourcesFromGroupedResult,
  mergeTriggerSources,
} from "../../services/triggerSourceUtils";

// Helper to calculate aligned EMA array matching each candle index
const getAlignedEMA = (prices: number[], period: number): (number | null)[] => {
  if (prices.length < period) return new Array(prices.length).fill(null);
  const result: (number | null)[] = new Array(prices.length).fill(null);
  const k = 2 / (period + 1);
  let sum = 0;
  for (let i = 0; i < period; i++) {
    sum += prices[i];
  }
  let ema = sum / period;
  result[period - 1] = ema;
  for (let i = period; i < prices.length; i++) {
    ema = (prices[i] * k) + (ema * (1 - k));
    result[i] = ema;
  }
  return result;
};

const getTfMinutes = (tf: string) => {
  const unit = tf.slice(-1);
  const val = parseInt(tf);
  if (unit === "m") return val;
  if (unit === "h") return val * 60;
  if (unit === "d") return val * 1440;
  if (unit === "w") return val * 10080;
  if (unit === "M") return val * 43200;
  return 0;
};

const ALL_ORDERED_TIMEFRAMES = [
  "1m",
  "3m",
  "5m",
  "10m",
  "15m",
  "30m",
  "1h",
  "2h",
  "4h",
  "8h",
  "1d",
  "3d",
];

const getTfScanIntervalMs = (tf: string): number => {
  switch (tf) {
    case "1m":
      return 3000;
    case "3m":
      return 4000;
    case "5m":
      return 5000;
    case "10m":
      return 6000;
    case "15m":
      return 7000;
    case "30m":
      return 8000;
    case "1h":
      return 10000;
    case "2h":
      return 12000;
    case "4h":
      return 15000;
    case "8h":
      return 20000;
    case "1d":
      return 30000;
    case "3d":
      return 60000;
    default:
      return 5000;
  }
};

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const useGrandCrossing = (
  candidates: ScannerItem[],
  initialConfig: List2Config,
  directMode: boolean = false,
  onLog?: (
    type: "INFO" | "SUCCESS" | "WARNING" | "DANGER",
    message: string,
  ) => void,
  strategyId?: string,
  scanConfig?: ScanConfig,
) => {
  const suffix = strategyId ? `_${strategyId}` : "";
  const configKey = `SCANNER_LIST2_CONFIG${suffix}`;
  const cacheMapKey = `SCANNER_LIST2_CACHE_MAP${suffix}`;
  const capturedSignalsKey = `SCANNER_LIST2_CAPTURED_SIGNALS${suffix}`;
  const expiredSignalsKey = `SCANNER_LIST2_EXPIRED_SIGNALS${suffix}`;

  // --- ATOMIC STATE ---
  const [config, setConfig] = usePersistedState<List2Config>(
    configKey,
    initialConfig,
  );
  // Ensure timeframes is sanitized & never empty
  useEffect(() => {
    const tfs = config.timeframes || [];
    if (tfs.length === 0) {
      const sanitized = ["1m", "3m", "5m", "10m", "15m", "30m", "1h", "2h", "4h", "8h", "1d", "3d"];
      if (JSON.stringify(tfs) !== JSON.stringify(sanitized)) {
        setConfig((prev) => ({
          ...prev,
          timeframes: sanitized,
        }));
      }
    }
  }, [config.timeframes, setConfig]);

  // 🔒 [DATA INTEGRITY]: 列表2初始化严格为空数组，完全由列表1（市场初筛）的实时输入来驱动，严禁盲读本地旧缓存
  const [list2, setList2] = useState<ScannerItem[]>([]);

  // Initial update of sorted candidates from list1 candidates on mount
  useEffect(() => {
    if (candidatesRef.current && candidatesRef.current.length > 0) {
      sortedCandidatesRef.current = [...candidatesRef.current].sort(
        (a, b) => parseFloat(b.volume || "0") - parseFloat(a.volume || "0"),
      );
    } else {
      sortedCandidatesRef.current = [];
    }
  }, []);
  const [status, setStatus] = useState<"IDLE" | "SCANNING">("IDLE");
  const statusRef = useRef<"IDLE" | "SCANNING">("IDLE");
  useEffect(() => {
    statusRef.current = status;
  }, [status]);
  const [scanText, setScanText] = useState("监控中...");
  const [countdowns, setCountdowns] = useState<Record<string, string>>({});
  const [tfCounts, setTfCounts] = useState<Record<string, number>>({});

  // Track individual scanning timeframes and current symbol for UI feedback
  const [activeScanTfs, setActiveScanTfs] = useState<Set<string>>(new Set());
  const [scanningSymbols, setScanningSymbols] = useState<Record<string, string>>({});
  const [lastScanTime, setLastScanTime] = useState<number | null>(null);
  const [totalScanCount, setTotalScanCount] = useState<number>(0);

  // 🔍 [SCAN HEALTH TELEMETRY]: Compact runtime counters for multi-TF scan reliability
  const [scanStats, setScanStats] = useState<{
    ok: number;
    failed: number;
    retried: number;
    perTfOk: Record<string, number>;
    perTfFailed: Record<string, number>;
    lastError?: string;
    lastErrorTf?: string;
    lastErrorSymbol?: string;
    lastErrorAt?: number;
  }>({ ok: 0, failed: 0, retried: 0, perTfOk: {}, perTfFailed: {} });
  const scanStatsRef = useRef<{
    ok: number;
    failed: number;
    retried: number;
    perTfOk: Record<string, number>;
    perTfFailed: Record<string, number>;
    lastError?: string;
    lastErrorTf?: string;
    lastErrorSymbol?: string;
    lastErrorAt?: number;
  }>({ ok: 0, failed: 0, retried: 0, perTfOk: {}, perTfFailed: {} });
  const scanStatsThrottleRef = useRef<NodeJS.Timeout | null>(null);
  const triggerScanStatsSync = useCallback(() => {
    if (!scanStatsThrottleRef.current) {
      scanStatsThrottleRef.current = setTimeout(() => {
        scanStatsThrottleRef.current = null;
        setScanStats({
          ...scanStatsRef.current,
          perTfOk: { ...scanStatsRef.current.perTfOk },
          perTfFailed: { ...scanStatsRef.current.perTfFailed },
        });
      }, 1500);
    }
  }, []);

  // 🔍 [DIAGNOSTICS TELEMETRY]: Real-time multi-period data and rejection audit records
  const [diagnostics, setDiagnostics] = useState<Record<string, TimeframeDiagnosticRecord>>({});
  const diagnosticsRef = useRef<Record<string, TimeframeDiagnosticRecord>>({});
  const diagnosticsThrottleTimerRef = useRef<NodeJS.Timeout | null>(null);
  const triggerDiagnosticsSync = useCallback(() => {
    if (!diagnosticsThrottleTimerRef.current) {
      diagnosticsThrottleTimerRef.current = setTimeout(() => {
        diagnosticsThrottleTimerRef.current = null;
        setDiagnostics({ ...diagnosticsRef.current });
      }, 1500);
    }
  }, []);
  useEffect(() => {
    return () => {
      if (diagnosticsThrottleTimerRef.current) {
        clearTimeout(diagnosticsThrottleTimerRef.current);
        diagnosticsThrottleTimerRef.current = null;
      }
      if (scanStatsThrottleRef.current) {
        clearTimeout(scanStatsThrottleRef.current);
        scanStatsThrottleRef.current = null;
      }
    };
  }, []);
  // ⚡ Short-term in-memory K-line cache (bounded LRU/TTL) to prevent unbounded heap growth across concurrent timeframes
  const klineMemCacheRef = useRef<Map<string, { data: KLine[]; time: number }>>(new Map());
  const setKlineMemCache = (key: string, data: KLine[]) => {
    const map = klineMemCacheRef.current;
    const nowTs = Date.now();
    // Refresh insertion order for lightweight LRU eviction
    if (map.has(key)) map.delete(key);
    map.set(key, { data, time: nowTs });
    const MAX_MEM_CACHE_ENTRIES = 360;
    if (map.size > MAX_MEM_CACHE_ENTRIES) {
      for (const [k, v] of map.entries()) {
        if (nowTs - v.time > 90_000 || map.size > MAX_MEM_CACHE_ENTRIES) {
          map.delete(k);
        }
        if (map.size <= 300) break;
      }
    }
  };

  const fetchKlinesForTf = async (
    rawSymbol: string,
    tf: string,
    limit: number = 300,
    signal?: AbortSignal
  ): Promise<{ klines: KLine[]; errorReason?: string; latency: number }> => {
    const fetchStart = Date.now();
    const safeSymbol = formatToBinanceSymbol(rawSymbol);

    if (!safeSymbol || !isValidSymbolFormat(safeSymbol)) {
      return {
        klines: [],
        errorReason: `【400/无效币种】非标准交易对名称或格式错误 (${rawSymbol})`,
        latency: 0,
      };
    }

    const now = Date.now();
    const cacheKey = `${safeSymbol}-${tf}-${limit}`;
    const cached = klineMemCacheRef.current.get(cacheKey);
    const isHighTf = ['1h', '2h', '4h', '8h', '1d', '3d'].includes(tf);
    const cacheTTL = isHighTf ? 20000 : 3000;
    const tfMinutes = getTfMinutes(tf);
    const tfMs = (tfMinutes > 0 ? tfMinutes : 15) * 60 * 1000;

    // 校验最后一根K线是否仍在当前周期窗口内（一旦跨过当前K线收盘时间 + 2000ms，判定为已收新线，强制刷新）
    const isKlineArrayFresh = (arr: any[]): boolean => {
      if (!arr || arr.length === 0) return false;
      const lastBar = arr[arr.length - 1];
      const lastBarTime = Number(lastBar?.time ?? lastBar?.[0] ?? 0);
      if (!lastBarTime || isNaN(lastBarTime)) return false;
      return Date.now() < lastBarTime + tfMs + 2000;
    };

    const minRequiredHistory = configRef.current?.checkEma80Conflict ? 80 : 40;
    if (cached && now - cached.time < cacheTTL && cached.data.length >= minRequiredHistory && isKlineArrayFresh(cached.data)) {
      return { klines: cached.data, latency: 0 };
    }

    // ⚡ [中央行情数据总线 0ms 直读通道]: 优先从中央多周期高速总线及初筛 300 根数据读取
    // 必须同时校验周期收盘时间新鲜度：若当前时间已跨过缓存最后一根K线的周期窗口，强制绕过旧缓存走 REST 拉取新线并回写
    const busKlines = klineDailyStore.getShortlistKlineSync(safeSymbol, tf, minRequiredHistory) || 
                      klineDailyStore.getShortlistKlineSync(rawSymbol, tf, minRequiredHistory) ||
                      klineMultiTfStore.getKlinesSync(safeSymbol, tf, minRequiredHistory) ||
                      klineMultiTfStore.getKlinesSync(rawSymbol, tf, minRequiredHistory);
    if (busKlines && Array.isArray(busKlines) && busKlines.length >= minRequiredHistory && isKlineArrayFresh(busKlines)) {
      const klines: KLine[] = busKlines.map((k: any) => ({
        time: Number(k.time || k[0]),
        open: parseFloat(k.open || k[1]) || 0,
        high: parseFloat(k.high || k[2]) || 0,
        low: parseFloat(k.low || k[3]) || 0,
        close: parseFloat(k.close || k[4]) || 0,
        volume: parseFloat(k.volume || k[5]) || 0,
        quoteVolume: parseFloat(k.quoteVolume ?? k[7]) || undefined,
        takerBuyBaseVolume: parseFloat(k.takerBuyBaseVolume ?? k[9]) || undefined,
        takerBuyQuoteVolume: parseFloat(k.takerBuyQuoteVolume ?? k[10]) || undefined,
      }));
      setKlineMemCache(cacheKey, klines);
      return { klines, latency: 0 };
    }

    // ⚡ [日K本地存储秒级直通]: 若请求 1d 周期且仍在当日K线周期窗口内，优先从 24小时持久化存储中 0ms 命中
    if (tf === '1d') {
      const storeCached = klineDailyStore.getCachedKlinesSync(safeSymbol, limit) || klineDailyStore.getCachedKlinesSync(rawSymbol, limit);
      if (storeCached && Array.isArray(storeCached) && storeCached.length >= 30 && isKlineArrayFresh(storeCached)) {
        const klines: KLine[] = storeCached.map((k: any) => ({
          time: Number(k[0]),
          open: parseFloat(k[1]),
          high: parseFloat(k[2]),
          low: parseFloat(k[3]),
          close: parseFloat(k[4]),
          volume: parseFloat(k[5]),
          quoteVolume: parseFloat(k[7]) || undefined,
          takerBuyBaseVolume: parseFloat(k[9]) || undefined,
          takerBuyQuoteVolume: parseFloat(k[10]) || undefined,
        }));
        setKlineMemCache(cacheKey, klines);
        return { klines, latency: 0 };
      }
    }

    // ⚡ [10m 纯数学无损快速合成]: 基于 5m 基线数据无损合成 10m K线
    if (tf === '10m') {
      const fetch5mRes = await fetchKlinesForTf(rawSymbol, '5m', Math.min(limit * 2, 500), signal);
      if (fetch5mRes.klines && fetch5mRes.klines.length >= 2) {
        const synth10m = KLineSynthesizer.synthesize(fetch5mRes.klines, 10);
        if (synth10m.length >= Math.min(minRequiredHistory, 40)) {
          setKlineMemCache(cacheKey, synth10m);
          klineMultiTfStore.saveKlines(safeSymbol, '10m', synth10m);
          return { klines: synth10m, latency: Date.now() - fetchStart };
        }
        return { klines: [], errorReason: `【10m合成】5m基线合成根数不足 (${synth10m.length})`, latency: Date.now() - fetchStart };
      }
      return { klines: [], errorReason: fetch5mRes.errorReason || '【10m合成】无可用5m基线数据', latency: Date.now() - fetchStart };
    }

    const tryFetch = async (sym: string, attempt: number = 0): Promise<{ data: KLine[]; reason?: string }> => {
      try {
        const url = `https://fapi.binance.com/fapi/v1/klines?symbol=${sym}&interval=${tf}&limit=${limit}&_t=${Date.now()}`;
        const res = await fetchWithFallback(url, { cache: "no-store", timeout: 5000, priority: 'HIGH', signal }, (d) => Array.isArray(d), directMode);
        if (res.ok) {
          const raw = await res.json();
          if (Array.isArray(raw) && raw.length > 0) {
            return {
              data: raw.map((k: any) => ({
                time: Number(k[0]),
                open: parseFloat(k[1]),
                high: parseFloat(k[2]),
                low: parseFloat(k[3]),
                close: parseFloat(k[4]),
                volume: parseFloat(k[5]),
                quoteVolume: parseFloat(k[7]) || undefined,
                takerBuyBaseVolume: parseFloat(k[9]) || undefined,
                takerBuyQuoteVolume: parseFloat(k[10]) || undefined,
              })),
            };
          }
          return { data: [], reason: '【空数据】交易所暂无历史 K 线' };
        } else {
          if (res.status === 400) {
            return { data: [], reason: `【400/无效币种】非币安永续/现货标准交易对 (${sym})` };
          } else if (res.status === 429 || res.status === 418) {
            return { data: [], reason: '【429/触发限流】交易所 IP 频率保护' };
          } else {
            if (attempt < 1 && (!signal || !signal.aborted)) {
              await delay(250);
              return tryFetch(sym, attempt + 1);
            }
            return { data: [], reason: `【HTTP ${res.status}】上游服务响应异常` };
          }
        }
      } catch (e: any) {
        if (attempt < 1 && (!signal || !signal.aborted)) {
          await delay(250);
          return tryFetch(sym, attempt + 1);
        }
        if (e.name === 'AbortError' || (signal && signal.aborted)) {
          return { data: [], reason: `【网络超时】请求超过阈值 (${Date.now() - fetchStart}ms)` };
        }
        return { data: [], reason: `【网络异常】${e.message || '请求失败'}` };
      }
    };

    let fetchRes = await tryFetch(safeSymbol);
    // 仅当并非限流错误，且币种属于已知 1000 倍缩放 Meme 币列表时，才尝试 1000 前缀互转（杜绝盲目拼接 1000SOXLUSDT 等非法币种触发 400 惩罚）
    const isChinese = /[\u4e00-\u9fa5]/.test(safeSymbol);
    const isRateLimitedErr = fetchRes.reason?.includes('429') || fetchRes.reason?.includes('限流');
    if (!isChinese && !isRateLimitedErr && fetchRes.data.length === 0 && (!signal || !signal.aborted)) {
      if (safeSymbol.startsWith('1000')) {
        const base = safeSymbol.replace(/^1000/, '');
        const fallbackRes = await tryFetch(base);
        if (fallbackRes.data.length > 0) fetchRes = fallbackRes;
      } else {
        const KNOWN_1000_BASES = new Set([
          'PEPE', 'SHIB', 'BONK', 'FLOKI', 'LUNC', 'SATS', 'RATS',
          'XEC', 'BABYDOGE', 'CATI', 'CAT', 'CHEEMS', 'WHY', 'MOG'
        ]);
        const rawBase = safeSymbol.replace(/USDT$/i, '');
        if (KNOWN_1000_BASES.has(rawBase)) {
          const scaled = '1000' + safeSymbol;
          const fallbackRes = await tryFetch(scaled);
          if (fallbackRes.data.length > 0) fetchRes = fallbackRes;
        }
      }
    }

    const latency = Date.now() - fetchStart;
    if (fetchRes.data.length > 0) {
      setKlineMemCache(cacheKey, fetchRes.data);
      // ⚡ REST 拉取新K线成功后，立即回写更新中央总线内存缓存 (klineDailyStore.getShortlistKlineSync 优先直读 klineMultiTfStore)
      klineMultiTfStore.saveKlines(safeSymbol, tf, fetchRes.data);
      return { klines: fetchRes.data, latency };
    }
    return { klines: [], errorReason: fetchRes.reason || '【获取失败】K线未返回数据', latency };
  };

  const startScanTf = useCallback((tf: string, symbol?: string) => {
    setActiveScanTfs((prev) => {
      const next = new Set(prev);
      next.add(tf);
      return next;
    });
    if (symbol) {
      const cleanSym = symbol.replace(/USDT$/i, "");
      setScanningSymbols((prev) => ({ ...prev, [tf]: cleanSym }));
    }
    setTotalScanCount((prev) => prev + 1);
    setStatus("SCANNING");
    setLastScanTime(Date.now());
  }, []);

  const endScanTf = useCallback((tf: string) => {
    setActiveScanTfs((prev) => {
      const next = new Set(prev);
      next.delete(tf);
      if (next.size === 0) {
        setStatus("IDLE");
      }
      return next;
    });
  }, []);

  // --- ROLLING SCAN REFS ---
  const indicesRef = useRef<Record<string, number>>({
    "15s": 0,
    "30s": 0,
    "1m": 0,
    "3m": 0,
    "5m": 0,
    "15m": 0,
    "30m": 0,
    "1h": 0,
    "2h": 0,
    "4h": 0,
    "8h": 0,
    "1d": 0,
  });
  const workersRef = useRef<Record<string, boolean>>({});
  const sortedCandidatesRef = useRef<ScannerItem[]>([]);

  // --- REFS ---
  const configRef = useRef(config); // For async access
  configRef.current = config;
  const candidatesRef = useRef(candidates);
  candidatesRef.current = candidates;
  const scanConfigRef = useRef<ScanConfig | undefined>(scanConfig);
  scanConfigRef.current = scanConfig;

  // 后台定时预热合约资金费率缓存（仅在开启严格过滤时执行，静默容错）
  useEffect(() => {
    if (!config?.strictFiltering) return;
    void strictMarketMetricsCache.prefetchFundingRates(directMode);
    const timer = setInterval(() => {
      if (configRef.current?.strictFiltering) {
        void strictMarketMetricsCache.prefetchFundingRates(directMode);
      }
    }, 60_000);
    return () => clearInterval(timer);
  }, [config?.strictFiltering, directMode]);

  // 🔒 [DATA INTEGRITY]: 列表2缓存初始化严格为空Map，完全由列表1（市场初筛）的实时输入来驱动，严禁盲读本地旧缓存
  const cacheRef = useRef<Map<string, ScannerItem>>(new Map());
  const tfLastScanRef = useRef<Record<string, number>>({});
  const symbolTfLastFetchRef = useRef<Map<string, number>>(new Map()); // symbol-tf -> timestamp
  // ⚡ [VIP 极速优先通道]: 记录当前处于【EMA10穿EMA30折叠等待蓄势区】的币种及其周期，调度器每轮优先定向盯盘
  const preWaitVipSetRef = useRef<Map<string, { symbol: string; tf: string; enteredAt: number }>>(new Map());

  // --- PERFORMANCE REFS ---
  const lastUpdateTimestampRef = useRef<number>(0);
  const lastPersistTimeRef = useRef<number>(0);
  const pendingUpdateRef = useRef<boolean>(false);
  const scheduleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastListLengthRef = useRef<number>(list2.length);
  const lastStructuralHashRef = useRef<string>("");
  const lastListSignalsHashRef = useRef<string>(
    list2
      .map(
        (i) =>
          `${i.symbol}-${i.groupedResults?.length}-${i.groupedResults?.map((r) => `${r.tf}-${r.direction}-${Math.floor(r.lag || 0)}-${r.isPendingGray ? 1 : 0}`).join(",")}-${i.lastUpdated}-${i.price}-${i.change}`,
      )
      .join("|"),
  ); // For lightweight change detection

  // --- CONCURRENCY LOCK ---
  const isScanningRef = useRef(false);

  // --- CAPTURED SIGNALS REF ---
  const capturedSignalsRef = useRef<Set<string>>(
    new Set(
      (() => {
        try {
          const saved = localStorage.getItem(capturedSignalsKey);
          if (saved) {
            const parsed = JSON.parse(saved);
            if (Array.isArray(parsed)) {
              return parsed.filter((i) => typeof i === "string");
            }
          }
        } catch (e) {
          console.error("Failed to load captured signals", e);
        }
        return [];
      })(),
    ),
  );
  const expiredList2SignalCacheRef = useRef<Set<string>>(
    new Set(
      (() => {
        try {
          const saved = localStorage.getItem(expiredSignalsKey);
          if (saved) {
            const parsed = JSON.parse(saved);
            if (Array.isArray(parsed)) {
              const nowMs = Date.now();
              // 🔒 仅保留带信号确立时间戳的四段式唯一键 (${symbol}-${tf}-${dir}-${signalTime})，且自动清理超过 7 天的过期记录，彻底根除无时间戳旧键导致的永久拉黑死锁
              return parsed.filter((i) => {
                if (typeof i !== "string") return false;
                const parts = i.split("-");
                if (parts.length < 4) return false;
                const ts = Number(parts[parts.length - 1]);
                return !isNaN(ts) && ts > 1000000000000 && nowMs - ts < 7 * 24 * 3600 * 1000;
              });
            }
          }
          return [];
        } catch (e) {
          return [];
        }
      })()
    )
  );

  // 🔒 [突破偏离过大·本轮周期锁]: 记录被下游判定为偏离过大清除的信号时间戳
  // 铁律：同一K线周期在这一轮（EMA10再次穿越203040之前）里不再出现
  const overDeviatedLockRef = useRef<Map<string, number>>(new Map());
  // 🔒 [EMA10穿EMA30同波次去重锁]: 同一交叉原点(triggerBarTime)在有效期内最多产出1根信号K线
  const emittedEma10x20WavesRef = useRef<Map<string, number>>(new Map());

  // --- CORE: Update Output List (Logic Hub) ---
  const tfCountsRef = useRef<Record<string, number>>({});
  const performUpdate = useCallback(() => {
    const now = Date.now();
    // [AUDIT] Improved lag compensation: Cap the compensation to 3 minutes of "lost time"
    // to prevent immediate signal purge on app restart after long downtime.
    const lastUpdate = lastUpdateTimestampRef.current || now - 3000;
    let timeDiffMs = Math.max(0, now - lastUpdate);
    if (timeDiffMs > 180000) timeDiffMs = 180000; // Max 3 minutes of catch-up aging

    const currentCandidates = candidatesRef.current || [];
    const allowedNorm = new Set(currentCandidates.map((c) => normalizeSymbol(c.symbol)));

    // 🔒 [USER MANDATORY RULE - 列表2独立生命周期与信号存续]:
    // 只要进入列表2的币种与信号，其存续期完全由“信号存续/寿命根数”(newModeRetention)独立控制，
    // 不受列表1市场初筛瞬时变动的影响。只有当寿命根数耗尽、或被列表3/4过滤、或开仓联动时才主动移除。
    let itemEntries: [string, ScannerItem][] = [];
    try {
      itemEntries = Array.from(cacheRef.current.entries()).filter(
        ([, item]) => item && item.symbol
      );
    } catch (e) {
      console.error("Cache iteration error", e);
      return;
    }
    let items = itemEntries.map(([, item]) => item);

    const cfg = configRef.current;
    const retention = cfg.newModeRetention ?? 9;

    // 1. Lag Compensation & Expired Cleanup from Cache
    const itemIdsToDelete: string[] = [];

    itemEntries.forEach(([mapKey, item]) => {
      if (!item || !item.symbol || !item.groupedResults) return;

      const validSignals = item.groupedResults.filter((r) => {
        if (!r) return false;

        // 确保周期仍在当前配置项中 (例如：排出没有选中的 1m, 3m 周期效果)
        const tfs = cfg.timeframes || [];
        if (!tfs.includes(r.tf || "")) return false;

        // Real-time aging (Corrected: Per-signal TF)
        const tfMinutes = getTfMinutes(r.tf || "1m");
        const lagIncrease =
          tfMinutes > 0 ? timeDiffMs / (tfMinutes * 60 * 1000) : 0;
        r.lag = (r.lag || 0) + lagIncrease;

        // 严格寿命根数检查：结合真实流逝时间与 r.lag 双重核验
        const signalTime =
          r.crossingTimes && r.crossingTimes.length > 0
            ? Math.max(...r.crossingTimes)
            : (r.signalTime ?? 0);
        const realTimeLag = (signalTime > 0 && tfMinutes > 0)
          ? (Date.now() - signalTime) / (tfMinutes * 60 * 1000)
          : (r.lag || 0);
        const effectiveLag = Math.max(r.lag || 0, realTimeLag);

        if (effectiveLag >= retention) {
          const id = `${item.symbol}-${r.tf}-${r.direction}-${signalTime}`;
          capturedSignalsRef.current.delete(id);
          return false;
        }

        const normSym = normalizeSymbol(item.symbol);
        const safeSym = formatToBinanceSymbol(item.symbol);
        const k1 = `${item.symbol}-${r.tf}-${r.direction}`;
        const k2 = `${normSym}-${r.tf}-${r.direction}`;
        const k3 = `${safeSym}-${r.tf}-${r.direction}`;
        const k4 = `BINANCE:${normSym}-${r.tf}-${r.direction}`;
        const sigT = r.crossingTimes && r.crossingTimes.length > 0 ? Math.max(...r.crossingTimes) : (r.signalTime ?? 0);

        const tsKey1 = `${k1}-${sigT}`;
        const tsKey2 = `${k2}-${sigT}`;
        const tsKey3 = `${k3}-${sigT}`;
        const tsKey4 = `${k4}-${sigT}`;

        // 1. 校验带信号确立时间戳的唯一键：仅当是同一根信号K线时才拦截
        if (
          sigT > 0 &&
          (expiredList2SignalCacheRef.current.has(tsKey1) ||
            expiredList2SignalCacheRef.current.has(tsKey2) ||
            expiredList2SignalCacheRef.current.has(tsKey3) ||
            expiredList2SignalCacheRef.current.has(tsKey4))
        ) {
          return false;
        }

        // 2. 校验本轮防追高偏离周期锁
        const lockedTime = overDeviatedLockRef.current.get(k2) ?? overDeviatedLockRef.current.get(k1) ?? overDeviatedLockRef.current.get(k3);
        if (lockedTime !== undefined) {
          if (sigT > 0 && sigT <= lockedTime) {
            return false; // 本轮同一信号被锁定，绝不重新入榜
          } else if (sigT > lockedTime) {
            // EMA10 产生新一轮穿越信号（时间戳更新），自动解除旧锁
            overDeviatedLockRef.current.delete(k1);
            overDeviatedLockRef.current.delete(k2);
            overDeviatedLockRef.current.delete(k3);
            overDeviatedLockRef.current.delete(k4);
          }
        }

        // --- RE-FILTERING LOGIC (Reactive to Config Changes) ---
        // If strict filtering is ON, strictly verify all conditions (body ratio, amplitude bounds, volume); skip for Ant Accumulation & PreWait
        if (cfg.strictFiltering && !r.isPreWaitEma30 && !r.isAntAccumulation && r.crossType !== 'ant_accumulation') {
          const ratio = r.bodyRatio ?? 0; // Set default to 0 to be strictly compliant and filter out malformed/legacy signals
          if (ratio < (cfg.minBodyRatio || 0)) return false;

          // 1. Check body ratio flag if defined
          if (r.bodyValid !== undefined && !r.bodyValid) return false;

          // 2. Check ampValid and dynamic volValid (support instant hot-toggle of 双轨开启/仅单根 & consecutiveVolBars)
          if (r.ampValid !== undefined && !r.ampValid) return false;
          const hasLiveVolMetrics = typeof r.maxVolRatio === 'number' && Number.isFinite(r.maxVolRatio);
          if (!hasLiveVolMetrics && r.volValid !== undefined && !r.volValid) return false;

          // 3. Check amplitude bounds (with adaptive timeframe scaling)
          const strictCfgPerform = normalizeStrictRulesConfig(cfg, scanConfigRef.current);
          const squeezeVal = r.squeezeVal ?? 0;
          const effAmpPerform = getEffectiveAmplitudeRange(strictCfgPerform, r.tf || "15m");
          if (squeezeVal < effAmpPerform.min || squeezeVal > effAmpPerform.max) return false;

          const cachedKlines = r.tf
            ? (klineStoreRef.current.get(`${normSym}-${r.tf}`) ||
               klineStoreRef.current.get(`${safeSym}-${r.tf}`))
            : undefined;
          const sigTMatchVol =
            r.signalTime ||
            (r.crossingTimes && r.crossingTimes.length > 0 ? Math.max(...r.crossingTimes) : 0);

          // If local klines are cached and dragonHead is enabled, re-evaluate isConsecutiveRising against current consecutiveVolBars (2..5)
          let effectiveIsConsecutiveRising = !!r.isConsecutiveRising;
          if (strictCfgPerform.dragonHeadEnabled && cachedKlines && cachedKlines.length > 0 && sigTMatchVol > 0) {
            const barIdx = cachedKlines.findIndex((k) => k.time === sigTMatchVol);
            if (barIdx >= 0) {
              effectiveIsConsecutiveRising = evaluateConsecutiveVolRiseAtIndex(
                cachedKlines.map((k) => k.volume || 0),
                barIdx,
                strictCfgPerform.lookbackBars,
                strictCfgPerform.consecutiveVolBars,
              );
            }
          }

          let perfClosePrice: number | undefined = typeof r.kClose === 'number' && Number.isFinite(r.kClose) ? r.kClose : undefined;
          let perfEma10: number | undefined = undefined;
          let perfEma20: number | undefined = undefined;
          let perfEma30: number | undefined = undefined;
          let perfEma40: number | undefined = undefined;
          const cachedCloses = cachedKlines && cachedKlines.length > 0 ? cachedKlines.map((k) => k.close) : [];
          if (cachedCloses.length > 0) {
            if (perfClosePrice === undefined) {
              perfClosePrice = cachedCloses[cachedCloses.length - 1];
            }
            if (cachedCloses.length >= 10) perfEma10 = getLatestEMA(cachedCloses, 10);
            if (cachedCloses.length >= 20) perfEma20 = getLatestEMA(cachedCloses, 20);
            if (cachedCloses.length >= 30) perfEma30 = getLatestEMA(cachedCloses, 30);
            if (cachedCloses.length >= 40) perfEma40 = getLatestEMA(cachedCloses, 40);
          }

          // 4. Evaluate full Row 1-3 strict rules (including Grid #9 ema20FilterMode when klines cached)
          const strictEv = evaluateStrictRules({
            symbol: item.symbol,
            timeframe: r.tf,
            direction: r.direction,
            config: cfg,
            scanConfig: scanConfigRef.current,
            ampPct: r.squeezeVal,
            bodyPct: r.bodyRatio,
            volValid: hasLiveVolMetrics ? undefined : r.volValid,
            maxVolRatio: r.maxVolRatio,
            maxQuoteVol: r.maxQuoteVol,
            isConsecutiveRising: strictCfgPerform.dragonHeadEnabled ? effectiveIsConsecutiveRising : false,
            closePrice: perfClosePrice,
            ema10: perfEma10,
            ema20: perfEma20,
          });
          if (!strictEv.passed) return false;

          // 5. K线穿越 EMA10/20/30/40 反向排列硬过滤校验（缓存更新/配置热切换场景同步生效）
          if ((r.crossType === 'candle_range' || r.isCandleCrossed) && cachedCloses.length > 0 && (r.direction === 'LONG' || r.direction === 'SHORT')) {
            const perfOpenPrice: number | undefined =
              typeof r.kOpen === 'number' && Number.isFinite(r.kOpen)
                ? r.kOpen
                : (cachedKlines && cachedKlines.length > 0 ? cachedKlines[cachedKlines.length - 1]?.open : undefined);
            const perfEma4Check = validateCandleCrossEma4Alignment({
              direction: r.direction,
              open: perfOpenPrice,
              close: perfClosePrice,
              ema10: perfEma10,
              ema20: perfEma20,
              ema30: perfEma30,
              ema40: perfEma40,
              klineCount: cachedCloses.length,
            });
            if (!perfEma4Check.passed) {
              recordFlightActionThrottled(`LIST2_PERF_EMA4_BLOCK_${normSym}_${r.tf}`, {
                symbol: item.symbol,
                tf: r.tf,
                direction: r.direction,
                reason: perfEma4Check.blockReason,
              }, 15000);
              return false;
            }
          }
        }

        // 全链路正式信号 K 线最终确认组合门禁：做多阳线且高于初始信号收盘价 / 做空阴线且低于初始信号收盘价
        if (!r.isPreWaitEma30 && !r.isWaitDivergencePending) {
          if (!validateList2GroupedResultAlignment(r).passed) {
            return false;
          }
          if (r.tf) {
            const storedKlines =
              klineStoreRef.current.get(`${normSym}-${r.tf}`) ||
              klineStoreRef.current.get(`${safeSym}-${r.tf}`);
            const sigTMatch =
              r.signalTime ||
              (r.crossingTimes && r.crossingTimes.length > 0 ? Math.max(...r.crossingTimes) : 0);
            const matchedK = storedKlines && sigTMatch > 0
              ? storedKlines.find((k) => k.time === sigTMatch)
              : undefined;
            if (matchedK && (r.direction === 'LONG' || r.direction === 'SHORT')) {
              const anchorClose = r.initialSignalClose ?? r.crossBarClose;
              const isSubsequentBar =
                r.triggerBarTime !== undefined &&
                r.triggerBarTime > 0 &&
                sigTMatch > r.triggerBarTime;
              const kAlign = validateFinalSignalCandleAlignment({
                direction: r.direction,
                open: matchedK.open,
                close: matchedK.close,
                initialSignalClose: anchorClose,
                requireDisplacementFromInitial: isSubsequentBar,
              });
              if (!kAlign.passed) return false;
            }
          }
        }

        // 压缩信号过滤 / 触发器过滤（完整覆盖 K线穿越、均线穿越、仅限首次穿越、均线发散、蚂蚁建仓 及 AND/OR/WAIT 组合关系）
        const reqCandle = cfg.requireCandleCross !== undefined ? cfg.requireCandleCross : (cfg.requireCrossing ?? true);
        const enableEma10x30 = resolveEma10x30Enabled(cfg);
        const enableSingleK4Ema = resolveSingleK4EmaEnabled(cfg);
        const reqMaRaw = cfg.requireMaCross ?? false;
        const reqMa = reqMaRaw && (enableEma10x30 || enableSingleK4Ema);
        const reqAlign = cfg.requireAlignment ?? false;
        const reqAnt = !!cfg.requireAntAccumulation;
        const reqFirstMaOnly = cfg.requireFirstMaCrossOnly ?? false;
        const logicMode = cfg.crossingDivergenceLogic || 'AND';

        let satisfiesTrigger = false;
        const candleOk = !!r.isCandleCrossed || (!r.isSqueeze && r.isCandleCrossed === undefined && !r.isMaCrossed);
        const maSubOk =
          r.crossType === 'ema4_candle'
            ? enableSingleK4Ema
            : (r.crossType === 'ema10_30' || r.crossType === 'ema10_20')
              ? enableEma10x30
              : true;
        const maOk = !!r.isMaCrossed && maSubOk && (!reqFirstMaOnly || !!r.isFirstMaCross);
        const alignOk = !!r.isAligned;

        if (r.isAntAccumulation || r.crossType === 'ant_accumulation') {
          satisfiesTrigger = reqAnt;
        } else if (r.isPreWaitEma30) {
          satisfiesTrigger = (r.crossType === 'ema10_20' || (r.crossType === 'ema10_30' && !!r.isMaCrossed))
            ? (reqMaRaw && enableEma10x30)
            : r.crossType === 'ema4_candle'
              ? (reqMaRaw && enableSingleK4Ema)
              : r.crossType === 'candle_range'
                ? reqCandle
                : (cfg.enableEma30PreWait ?? true);
        } else if (r.isWaitDivergencePending) {
          satisfiesTrigger = logicMode === 'WAIT' && ((reqCandle && candleOk) || (reqMa && maOk));
        } else if (!reqCandle && !reqMaRaw && !reqAlign) {
          // 均未勾选时：若开启蚂蚁建仓则拦截旧版通用压缩信号，否则经典压缩常规模式直接放行
          satisfiesTrigger = !reqAnt;
        } else if (!reqCandle && !reqMa && !reqAlign && reqMaRaw) {
          // 勾选了均线穿越但两个子开关均关闭，不放行
          satisfiesTrigger = false;
        } else {
          if (logicMode === 'OR') {
            if (reqCandle && candleOk) satisfiesTrigger = true;
            if (reqMa && maOk) satisfiesTrigger = true;
            if (reqAlign && alignOk) satisfiesTrigger = true;
          } else if (logicMode === 'WAIT') {
            const crossOk = (reqCandle && candleOk) || (reqMa && maOk);
            satisfiesTrigger = crossOk && alignOk;
          } else {
            // AND
            satisfiesTrigger = true;
            if (reqCandle && !candleOk) satisfiesTrigger = false;
            if (reqMa && !maOk) satisfiesTrigger = false;
            if (reqAlign && !alignOk) satisfiesTrigger = false;
          }
        }

        if (!satisfiesTrigger) return false;

        // 2. 实时交叉判定 (必须在寿命内)
        const hasRecentCrossing =
          r.crossingLags && r.crossingLags.some((l) => l <= 1.05); // Small buffer for network latency
        if (hasRecentCrossing && effectiveLag < retention) return true;

        // 3. 捕获信号校验 (基于 K 线时间的持久化 ID，绝不可超出生效寿命)
        const id = `${item.symbol}-${r.tf}-${r.direction}-${signalTime}`;
        if (capturedSignalsRef.current.has(id)) {
          if (effectiveLag < retention) return true;
          capturedSignalsRef.current.delete(id);
          return false;
        }

        // 4. 在有效滞后容忍根数内且满足触发规则的信号持续有效留存
        if (effectiveLag < retention) return true;

        return false;
      });

      if (validSignals.length === 0) {
        itemIdsToDelete.push(mapKey);
        const normKey = `${normalizeSymbol(item.symbol)}-FULL`;
        if (normKey !== mapKey) itemIdsToDelete.push(normKey);
      } else {
        // [DE-DUPLICATION] 同一币种同一周期只保留最新方向信号（杜绝同周期一多一空同时残留在卡片上）
        const dedupedMap = new Map<string, any>();
        validSignals.forEach((s) => {
          const key = `${s.tf}`;
          const current = dedupedMap.get(key);
          if (!current || (s.lag || 0) < (current.lag || 0)) {
            dedupedMap.set(key, s);
          }
        });
        const finalValidSignals = Array.from(dedupedMap.values());

        // Sort by newest lag first
        finalValidSignals.sort((a, b) => (a.lag || 0) - (b.lag || 0));

        // Ensure triggerSources are populated cleanly on each groupedResult and top-level item
        const normalizedValidSignals = finalValidSignals.map((sig) => ({
          ...sig,
          triggerSources: resolveTriggerSourcesFromGroupedResult(sig),
        }));

        // Update item with valid signals and keep it in cache
        item.groupedResults = normalizedValidSignals;
        item.triggerSources = mergeTriggerSources(...normalizedValidSignals.map((sig) => sig.triggerSources));
        item.direction = normalizedValidSignals[0].direction;
        item.tf = normalizedValidSignals[0].tf;
        item.lag = normalizedValidSignals[0].lag;
      }
    });

    // Delete fully expired items
    itemIdsToDelete.forEach((id) => cacheRef.current.delete(id));

    // 🔒 [USER MANDATORY RULE - 列表2独立生命周期与信号存续]:
    // 只要进入列表2的币种与信号，其存续期完全由“信号存续/寿命根数”(newModeRetention)独立控制，
    // 严禁因列表1初筛池的瞬时浮动而过滤或删除。
    // 🔒 [STRICT DE-DUPLICATION]: 绝对保证列表2每个币种只保留唯一实例，绝不重复显示
    const dedupedItemsMap = new Map<string, ScannerItem>();
    const redundantKeysToDelete: string[] = [];

    cacheRef.current.forEach((item, k) => {
      if (!item || !item.symbol) {
        redundantKeysToDelete.push(k);
        return;
      }
      const norm = normalizeSymbol(item.symbol);
      const existing = dedupedItemsMap.get(norm);
      if (!existing) {
        dedupedItemsMap.set(norm, item);
      } else {
        // Merge groupedResults from duplicate entries
        const mergedSigMap = new Map<string, any>();
        (existing.groupedResults || []).forEach((r) => mergedSigMap.set(`${r.tf}`, r));
        (item.groupedResults || []).forEach((r) => {
          const sigKey = `${r.tf}`;
          const cur = mergedSigMap.get(sigKey);
          if (!cur || (r.lag || 0) < (cur.lag || 0)) {
            mergedSigMap.set(sigKey, r);
          }
        });
        const mergedList = Array.from(mergedSigMap.values()).map((sig) => ({
          ...sig,
          triggerSources: resolveTriggerSourcesFromGroupedResult(sig),
        }));
        mergedList.sort((a, b) => (a.lag || 0) - (b.lag || 0));
        existing.groupedResults = mergedList;
        existing.triggerSources = mergeTriggerSources(...mergedList.map((sig) => sig.triggerSources));
        if (k !== `${norm}-FULL`) {
          redundantKeysToDelete.push(k);
        }
      }
    });

    redundantKeysToDelete.forEach((k) => cacheRef.current.delete(k));
    items = Array.from(dedupedItemsMap.values());

    const sortMode = cfg.sortMode;

    // --- 0. UPDATE PRICES (Lightweight pointer lookup + priceRegistry fallback) ---
    const priceMap = new Map(currentCandidates.map((c) => [normalizeSymbol(c.symbol), c]));
    const realPrices = priceRegistry.getAllPrices();

    items = items.map((item) => {
        const normSym = normalizeSymbol(item.symbol);
        const candidate = priceMap.get(normSym);
        const regPrice = realPrices[normSym];
        const updatedPrice = candidate
          ? Number(candidate.price) || item.price
          : regPrice !== undefined && regPrice > 0
            ? Number(regPrice)
            : item.price;

        // 实时K线价格动态校验：当实时价不满足阳线(多)/阴线(空)或后续确认位移时，动态切换为灰色待定态
        let updatedGroupedResults = item.groupedResults;
        if (updatedGroupedResults && updatedPrice > 0) {
          updatedGroupedResults = updatedGroupedResults.map((r) => {
            if (!r.isPreWaitEma30 && !r.isWaitDivergencePending && r.lag !== undefined && r.lag < 1.0 && r.kOpen !== undefined && r.kOpen > 0 && (r.direction === "LONG" || r.direction === "SHORT")) {
              const sigT = r.signalTime ?? (r.crossingTimes && r.crossingTimes.length > 0 ? Math.max(...r.crossingTimes) : 0);
              const isSubsequent = (r.triggerBarTime ?? 0) > 0 && sigT > (r.triggerBarTime ?? 0);
              const liveAlign = validateFinalSignalCandleAlignment({
                direction: r.direction,
                open: r.kOpen,
                close: updatedPrice,
                initialSignalClose: r.initialSignalClose ?? r.crossBarClose,
                requireDisplacementFromInitial: isSubsequent,
              });
              const isPendingGray = !liveAlign.passed;
              if (r.isPendingGray !== isPendingGray) {
                return { ...r, isPendingGray };
              }
            }
            return r;
          });
        }

        if (candidate) {
          return {
            ...item,
            price: updatedPrice,
            change: candidate.change,
            volume: candidate.volume,
            groupedResults: updatedGroupedResults,
          };
        } else if (regPrice !== undefined && regPrice > 0) {
          return {
            ...item,
            price: updatedPrice,
            groupedResults: updatedGroupedResults,
          };
        }
        return {
          ...item,
          groupedResults: updatedGroupedResults,
        };
      });

    // --- 2. FAST HASH CHECK (Separate Structural Hash from Price-Tick Hash to eliminate disk I/O storms) ---
    const structuralHash = items
      .map(
        (i) =>
          `${i.symbol}-${i.groupedResults?.length}-${i.groupedResults?.map((r) => `${r.tf}-${r.direction}-${Math.floor(r.lag || 0)}-${r.signalTime ?? 0}-${r.isPendingGray ? 1 : 0}-${r.isPreWaitEma30 ? 1 : 0}-${r.isWaitDivergencePending ? 1 : 0}-${(r.triggerSources || []).join('+')}`).join(",")}-${i.lastUpdated}`,
      )
      .join("|");
    const currentSignalsHash = items
      .map(
        (i) =>
          `${i.symbol}-${i.groupedResults?.length}-${i.groupedResults?.map((r) => `${r.tf}-${r.direction}-${Math.floor(r.lag || 0)}-${r.signalTime ?? 0}-${r.isPendingGray ? 1 : 0}-${r.isPreWaitEma30 ? 1 : 0}-${r.isWaitDivergencePending ? 1 : 0}-${(r.triggerSources || []).join('+')}`).join(",")}-${i.lastUpdated}-${i.price}-${i.change}`,
      )
      .join("|");
    const hasStructuralDataChange =
      items.length !== lastListLengthRef.current ||
      structuralHash !== lastStructuralHashRef.current;
    const hasStructuralChange =
      hasStructuralDataChange ||
      currentSignalsHash !== lastListSignalsHashRef.current;

    if (hasStructuralChange) {
      // Sort
      const TF_ORDER = ['1m', '3m', '5m', '10m', '15m', '30m', '1h', '2h', '4h', '8h', '1d', '3d'];
      const getTfWeight = (tf: string) => {
        const idx = TF_ORDER.indexOf(tf);
        return idx !== -1 ? idx : 99;
      };
      const isDesc = configRef.current.tfSortOrder === 'desc';

      items.sort((a, b) => {
        if (sortMode === "MOST") {
          const countA = a.groupedResults?.length || 0;
          const countB = b.groupedResults?.length || 0;
          if (countA !== countB) return countB - countA;
        } else if (sortMode === "TIMEFRAME") {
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
        const getMinLag = (item: ScannerItem) => {
          if (!item.groupedResults || item.groupedResults.length === 0)
            return 999;
          return Math.min(
            ...item.groupedResults.map((r) => {
              if (r.crossingLags && r.crossingLags.length > 0)
                return Math.min(...r.crossingLags);
              return r.lag || 999;
            }),
          );
        };
        return getMinLag(a) - getMinLag(b);
      });

      setList2(items);
      lastListLengthRef.current = items.length;
      lastStructuralHashRef.current = structuralHash;
      lastListSignalsHashRef.current = currentSignalsHash;

      // Stats update
      const counts: Record<string, number> = {};
      items.forEach((item) => {
        item.groupedResults?.forEach((r) => {
          if (r.tf) counts[r.tf] = (counts[r.tf] || 0) + 1;
        });
      });

      // Shallow comparison for tfCounts to avoid unnecessary renders
      const countsStr = JSON.stringify(counts);
      const prevCountsStr = JSON.stringify(tfCountsRef.current);
      if (countsStr !== prevCountsStr) {
        setTfCounts(counts);
        tfCountsRef.current = counts;
      }
    }

    // 仅在信号结构发生实际变化(>=2s冷却)或每 15 秒才防抖落盘一次，彻底消除行情价格跳动引起的全量 JSON 阻塞
    const lastPersist = lastPersistTimeRef.current || 0;
    if ((hasStructuralDataChange && now - lastPersist > 2000) || now - lastPersist > 15000) {
      lastPersistTimeRef.current = now;
      const cacheArray = Array.from(cacheRef.current.entries()).map(
        ([key, value]) => ({ key, value }),
      );
      saveStateDebounced(cacheMapKey, cacheArray, 1500, 300); // Cap list 2 cache
      saveStateDebounced(
        capturedSignalsKey,
        Array.from(capturedSignalsRef.current),
        1500,
        500,
      ); // Cap signals
      saveStateDebounced(
        expiredSignalsKey,
        Array.from(expiredList2SignalCacheRef.current),
        1500,
        1000,
      ); // Cap expired
    }

    pendingUpdateRef.current = false;
    lastUpdateTimestampRef.current = now;
  }, [cacheMapKey, capturedSignalsKey, expiredSignalsKey]);

  // --- THROTTLE SCHEDULER ---
  const scheduleUpdate = useCallback(() => {
    const now = Date.now();
    const lastUpdate = lastUpdateTimestampRef.current || 0;
    const timeSinceLast = now - lastUpdate;
    const throttleMs = 500; // 🔒 [500ms UI 节流机制]: 固定每 500ms 将数据批量更新至 React 视图，保持 60 帧极速流畅

    if (timeSinceLast > throttleMs) {
      if (scheduleTimerRef.current) {
        clearTimeout(scheduleTimerRef.current);
        scheduleTimerRef.current = null;
      }
      performUpdate();
    } else if (!pendingUpdateRef.current) {
      pendingUpdateRef.current = true;
      scheduleTimerRef.current = setTimeout(() => {
        scheduleTimerRef.current = null;
        performUpdate();
      }, throttleMs - timeSinceLast);
    }
  }, [performUpdate]);

  useEffect(() => {
    return () => {
      if (scheduleTimerRef.current) {
        clearTimeout(scheduleTimerRef.current);
        scheduleTimerRef.current = null;
      }
    };
  }, []);

  // --- MANUAL ACTIONS ---
  const removeItem = useCallback(
    (symbol: string) => {
      const normSym = normalizeSymbol(symbol);
      const safeSym = formatToBinanceSymbol(symbol);

      // Clean up all key variations from cache
      cacheRef.current.delete(`${symbol}-FULL`);
      cacheRef.current.delete(`${normSym}-FULL`);
      cacheRef.current.delete(`${safeSym}-FULL`);
      cacheRef.current.delete(symbol);
      cacheRef.current.delete(normSym);
      cacheRef.current.delete(safeSym);

      Array.from(cacheRef.current.keys()).forEach((key) => {
        if (
          key.startsWith(`${symbol}-`) ||
          key.startsWith(`${normSym}-`) ||
          key.startsWith(`${safeSym}-`) ||
          normalizeSymbol(key.replace('-FULL', '')) === normSym
        ) {
          cacheRef.current.delete(key);
        }
      });

      // Remove related captured signals
      const captured = Array.from(capturedSignalsRef.current);
      let removedCount = 0;
      captured.forEach((id) => {
        if (
          id.startsWith(`${symbol}-`) ||
          id.startsWith(`${normSym}-`) ||
          id.startsWith(`${safeSym}-`)
        ) {
          capturedSignalsRef.current.delete(id);
          removedCount++;
        }
      });

      // Force UI state to drop the item immediately
      setList2((prev) => prev.filter((i) => normalizeSymbol(i.symbol) !== normSym));

      // Reset hash so performUpdate will force-trigger setList2 and re-evaluate stats
      lastListSignalsHashRef.current = "";
      lastListLengthRef.current = -1;

      // 释放极速扫描锁
      list2FastScanner.releaseLock(symbol);

      performUpdate();
      onLog?.(
        "INFO",
        `[列表2] 手动移除币种: ${symbol} (清除及 ${removedCount} 个捕获信号)`,
      );
    },
    [performUpdate, onLog],
  );

  const removeSignal = useCallback(
    (uniqueId: string) => {
      // uniqueId format: "SYMBOL-TF-DIRECTION" or "SYMBOL-TF-DIRECTION-SIGNALTIME"
      const parts = uniqueId.split("-");
      if (parts.length < 3) return;
      const symbol = parts[0];
      const normSym = normalizeSymbol(symbol);
      const safeSym = formatToBinanceSymbol(symbol);
      const tf = parts[1];
      const dir = parts[2];
      const explicitSigTime = parts.length >= 4 ? Number(parts[3]) : 0;

      // 查找当前缓存中的币种实例及目标周期信号的确立时间戳
      const fullKeys = [
        `${normSym}-FULL`,
        `${symbol}-FULL`,
        `${safeSym}-FULL`,
        `BINANCE:${normSym}-FULL`,
        normSym,
        symbol,
        safeSym,
      ];

      let matchedSigTime = explicitSigTime > 0 && !isNaN(explicitSigTime) ? explicitSigTime : 0;
      let remainingGroupedResults: any[] = [];
      let baseItem: ScannerItem | undefined = undefined;

      fullKeys.forEach((key) => {
        const cachedItem = cacheRef.current.get(key);
        if (cachedItem && cachedItem.groupedResults) {
          if (!baseItem) baseItem = cachedItem;
          cachedItem.groupedResults.forEach((r) => {
            if (r.tf === tf && (!dir || r.direction === dir)) {
              const rSigT = r.crossingTimes && r.crossingTimes.length > 0 ? Math.max(...r.crossingTimes) : (r.signalTime ?? 0);
              if (rSigT > 0) matchedSigTime = rSigT;
            }
          });
        }
      });

      // 仅当获取到确切信号时间戳时，才将带时间戳的四段式唯一键写入 expiredList2SignalCacheRef（严禁将不含时间戳的三段式键永久锁死）
      if (matchedSigTime > 0) {
        expiredList2SignalCacheRef.current.add(`${symbol}-${tf}-${dir}-${matchedSigTime}`);
        expiredList2SignalCacheRef.current.add(`${normSym}-${tf}-${dir}-${matchedSigTime}`);
        expiredList2SignalCacheRef.current.add(`${safeSym}-${tf}-${dir}-${matchedSigTime}`);
        expiredList2SignalCacheRef.current.add(`BINANCE:${normSym}-${tf}-${dir}-${matchedSigTime}`);
        // 控制黑名单集合容量上限，自动淘汰最早的旧记录
        if (expiredList2SignalCacheRef.current.size > 1200) {
          const oldestKey = expiredList2SignalCacheRef.current.values().next().value;
          if (oldestKey) expiredList2SignalCacheRef.current.delete(oldestKey);
        }
      }

      // 仅移除对应周期 (tf) 与方向 (dir) 的 capturedSignals，保留该币种其他周期及其他方向的捕获记录
      const dirSuffix = dir ? `${dir}-` : '';
      Array.from(capturedSignalsRef.current).forEach((id) => {
        if (
          id.startsWith(`${symbol}-${tf}-${dirSuffix}`) ||
          id.startsWith(`${normSym}-${tf}-${dirSuffix}`) ||
          id.startsWith(`${safeSym}-${tf}-${dirSuffix}`)
        ) {
          capturedSignalsRef.current.delete(id);
        }
      });

      preWaitVipSetRef.current.delete(`${normSym}-${tf}`);

      // 从该币种的 groupedResults 中仅剔除目标周期 tf，保留其余有效周期
      if (baseItem && (baseItem as ScannerItem).groupedResults) {
        remainingGroupedResults = ((baseItem as ScannerItem).groupedResults || []).filter(
          (r) => !(r.tf === tf && (!dir || r.direction === dir))
        );
      }

      // 清理非规范化的冗余键
      fullKeys.forEach((k) => cacheRef.current.delete(k));

      if (baseItem && remainingGroupedResults.length > 0) {
        remainingGroupedResults.sort((a, b) => (a.lag || 0) - (b.lag || 0));
        const updatedItem: ScannerItem = {
          ...(baseItem as ScannerItem),
          groupedResults: remainingGroupedResults,
          direction: remainingGroupedResults[0].direction,
          tf: remainingGroupedResults[0].tf,
          lag: remainingGroupedResults[0].lag,
          lastUpdated: Date.now(),
        };
        cacheRef.current.set(`${normSym}-FULL`, updatedItem);
        setList2((prev) =>
          prev.map((i) => (normalizeSymbol(i.symbol) === normSym ? updatedItem : i))
        );
      } else {
        // 仅当该币种所有周期的信号均被清空 (remainingGroupedResults.length === 0) 时，才从列表2移除整币
        setList2((prev) => prev.filter((i) => normalizeSymbol(i.symbol) !== normSym));
      }

      lastListSignalsHashRef.current = "";
      lastListLengthRef.current = -1;

      performUpdate();
    },
    [performUpdate],
  );

  // 🔒 [突破偏离过大联动清除与本轮锁]: 接收下游列表4的联动指令，立即清除列表2对应周期并上锁
  useEffect(() => {
    const unsub = eventBus.subscribe('SIGNAL_OVERDEVIATED_PURGE', (payload: any) => {
      if (!payload || !payload.cleanSym) return;
      const normSym = normalizeSymbol(payload.cleanSym);
      const rawSym = payload.symbol ? payload.symbol : normSym;
      const safeSym = formatToBinanceSymbol(normSym);
      
      const k1 = `${rawSym}-${payload.tf}-${payload.direction}`;
      const k2 = `${normSym}-${payload.tf}-${payload.direction}`;
      const k3 = `${safeSym}-${payload.tf}-${payload.direction}`;
      const k4 = `BINANCE:${normSym}-${payload.tf}-${payload.direction}`;
      const sigTime = payload.signalTime || Date.now();

      overDeviatedLockRef.current.set(k1, sigTime);
      overDeviatedLockRef.current.set(k2, sigTime);
      overDeviatedLockRef.current.set(k3, sigTime);
      overDeviatedLockRef.current.set(k4, sigTime);

      expiredList2SignalCacheRef.current.add(`${k1}-${sigTime}`);
      expiredList2SignalCacheRef.current.add(`${k2}-${sigTime}`);
      expiredList2SignalCacheRef.current.add(`${k3}-${sigTime}`);
      expiredList2SignalCacheRef.current.add(`${k4}-${sigTime}`);

      removeSignal(`${k2}-${sigTime}`);
    });
    return () => unsub();
  }, [removeSignal]);

  const clearItems = useCallback(() => {
    const count = cacheRef.current.size;
    list2FastScanner.clearAll();
    cacheRef.current.clear();
    capturedSignalsRef.current.clear();
    symbolTfLastFetchRef.current.clear();
    lastListSignalsHashRef.current = "";
    lastListLengthRef.current = 0;
    setList2([]);
    setTfCounts({});
    setCountdowns({});
    try {
      localStorage.removeItem(cacheMapKey);
      if (strategyId) {
        localStorage.removeItem(`SCANNER_LIST2_CACHE_MAP_${strategyId}`);
        localStorage.removeItem(`SCANNER_LIST2_${strategyId}`);
      }
      localStorage.removeItem("SCANNER_LIST2_CACHE_MAP");
      localStorage.removeItem("SCANNER_LIST2");
    } catch (e) {
      console.error("[useGrandCrossing] Failed to remove cache keys on clear:", e);
    }
    performUpdate();
    onLog?.("INFO", `[列表2] 手动清空所有信号 (共移除 ${count} 个币种)`);
  }, [performUpdate, onLog, cacheMapKey, strategyId]);

  // --- DOUBLE VERIFICATION (二次验证机制) ---
  useEffect(() => {
    let active = true;
    let verifyCounter = 0;
    const doubleVerifyTimer = setInterval(async () => {
      const selectedId = typeof window !== 'undefined' ? localStorage.getItem('SCANNER_SELECTED_STRATEGY_ID') : '';
      const isBg = strategyId && selectedId ? strategyId !== selectedId : false;
      if (isBg) {
        verifyCounter++;
        if (verifyCounter % 4 !== 0) {
          return; // Skip 3 out of 4 runs in background (making it effectively 180s instead of 45s)
        }
      }

      // 🔒 [USER MANDATORY RULE - 列表2独立生命周期]: 只要进入列表2，不因离开列表1而被移出
      const activeItems = Array.from(cacheRef.current.values()).filter(
        (item) => item && item.symbol
      );
      if (activeItems.length === 0) {
        performUpdate();
        return;
      }

      console.log(`[List 2 Double Verify] Starting verification for ${activeItems.length} active items...`);
      onLog?.("INFO", `[列表2] 启动定时二次规则校验模式 (对当前 ${activeItems.length} 个币种执行穿透核验)...`);

      let changed = false;

      for (const item of activeItems) {
        if (!active) break;
        if (!item.groupedResults || item.groupedResults.length === 0) continue;
        await delay(5); // 让出主线程事件循环时间片，防止大批量缓存命中时同步微任务阻塞心跳
        if (!active) break;
        const itemVerifyStartAt = Date.now();
        let itemChanged = false;
        const normItemSym = normalizeSymbol(item.symbol);
        const normCacheKey = `${normItemSym}-FULL`;

        const updatedResults = [];
        for (const r of item.groupedResults) {
          const tf = r.tf || "15m";
          
          // 如果该周期已从配置中移除，直接丢弃该信号进行清理，无需再发包计算
          if (!configRef.current.timeframes.includes(tf)) {
            itemChanged = true;
            changed = true;
            continue;
          }

          // 折叠等待区信号由高频扫描路径逐K维护，跳过45s二次防抖清理
          if (r.isPreWaitEma30) {
            updatedResults.push(r);
            continue;
          }

          const safeSymbol = formatToBinanceSymbol(item.symbol);
          try {
            const fetchRes = await fetchKlinesForTf(safeSymbol, tf, 300);
            const klines: KLine[] = fetchRes.klines;

            if (klines.length > 0) {
              const freshSignals = analyzeList2Crossing(
                item.symbol,
                tf,
                klines.map((k) => k.close),
                klines.map((k) => k.high),
                klines.map((k) => k.low),
                klines.map((k) => k.open),
                klines.map((k) => k.volume),
                klines.map((k) => k.time),
                configRef.current,
                configRef.current.newModeRetention ?? 9,
                scanConfigRef.current,
                {
                  quoteVolumes: klines.map((k) => k.quoteVolume ?? 0),
                  takerBuyBaseVolumes: klines.map((k) => k.takerBuyBaseVolume ?? -1),
                  takerBuyQuoteVolumes: klines.map((k) => k.takerBuyQuoteVolume ?? -1),
                },
              );

              // Check if any of the fresh signals match duration & direction
              // Verify the latest signal inside the retention window
              const match = freshSignals.find((fs) => fs.direction === r.direction);
              let isValid = false;
              let actualBodyRatio = r.bodyRatio ?? 0;
              let matchDetails: any = {};

              if (match) {
                const currentMinBody = configRef.current.minBodyRatio || 0;
                actualBodyRatio = match.bodyRatio ?? 0;
                const isAntSignal = Boolean(match.isAntAccumulation || match.crossType === 'ant_accumulation');

                let isStrictValid = true;
                if (isAntSignal) {
                  // 蚂蚁建仓跳过 9 宫格，完全由专属引擎判定放行
                  isStrictValid = true;
                } else if (configRef.current.strictFiltering) {
                  if (actualBodyRatio < currentMinBody) isStrictValid = false;
                  if (match.ampValid !== undefined && !match.ampValid) isStrictValid = false;
                  if (match.volValid !== undefined && !match.volValid) isStrictValid = false;
                  if (match.bodyValid !== undefined && !match.bodyValid) isStrictValid = false;
                  const squeezeVal = match.squeezeVal ?? 0;
                  const effAmpDv = getEffectiveAmplitudeRange(normalizeStrictRulesConfig(configRef.current, scanConfigRef.current), tf);
                  if (squeezeVal < effAmpDv.min || squeezeVal > effAmpDv.max) {
                    isStrictValid = false;
                  }
                  if (
                    isStrictValid &&
                    !match.isPreWaitEma30 &&
                    match.crossType !== 'ema10_20' &&
                    !(match.crossType === 'ema10_30' && match.isMaCrossed) &&
                    match.crossType !== 'ema4_candle' &&
                    match.crossType !== 'candle_range' &&
                    klines.length > 0
                  ) {
                    const dvCloses = klines.map((k) => k.close);
                    const dvLatestClose = dvCloses[dvCloses.length - 1];
                    const dvE10 = getLatestEMA(dvCloses, 10);
                    const dvE20 = getLatestEMA(dvCloses, 20);
                    const strictEv = evaluateStrictRules({
                      symbol: item.symbol,
                      timeframe: r.tf,
                      direction: r.direction,
                      config: configRef.current,
                      scanConfig: scanConfigRef.current,
                      ampPct: match.squeezeVal,
                      bodyPct: match.bodyRatio,
                      volValid: match.volValid,
                      maxVolRatio: match.maxVolRatio,
                      maxQuoteVol: match.maxQuoteVol,
                      isConsecutiveRising: match.isConsecutiveRising,
                      closePrice: dvLatestClose,
                      ema10: dvE10,
                      ema20: dvE20,
                    });
                    if (!strictEv.passed) {
                      isStrictValid = false;
                    }
                  }
                } else {
                  if (actualBodyRatio < currentMinBody) isStrictValid = false;
                }

                if (isStrictValid) {
                  isValid = true;
                  matchDetails = {
                    bodyRatio: actualBodyRatio,
                    lag: match.lag,
                    isAligned: match.isAligned,
                    isSqueeze: match.isSqueeze,
                    ampValid: match.ampValid,
                    volValid: match.volValid,
                    bodyValid: match.bodyValid,
                    squeezeVal: match.squeezeVal ?? 0,
                    initialSignalClose: r.initialSignalClose ?? match.initialSignalClose,
                    crossBarClose: r.crossBarClose ?? match.crossBarClose,
                    triggerBarTime: r.triggerBarTime ?? match.triggerBarTime,
                  };
                } else {
                  console.log(`[Double Verify] ${item.symbol} ${tf} ${r.direction} failed strict check (Body: ${actualBodyRatio.toFixed(1)}% vs Min ${currentMinBody}%). Entering buffer...`);
                }
              } else {
                console.log(`[Double Verify] ${item.symbol} ${tf} ${r.direction} signal no longer active in active window. Entering buffer...`);
              }

              if (isValid) {
                // Keep it and reset consecutive fail counter
                updatedResults.push({
                  ...r,
                  ...matchDetails,
                  failedVerifyCount: 0,
                });
              } else {
                // Apply "信号消失缓冲防抖": Allow up to 2 times consecutive failed checks before purging
                const failedCount = (r.failedVerifyCount || 0) + 1;
                const maxAllowedFailures = 2; // ~90s grace period since verification runs every 45s

                if (failedCount <= maxAllowedFailures) {
                  console.log(`[Double Verify Buffer] ${item.symbol} ${tf} ${r.direction} entered stabilization buffer (${failedCount}/${maxAllowedFailures})`);
                  onLog?.("INFO", `[列表2 - 二次穿透核验] ${item.symbol} (${tf}) 穿越/实体发生瞬时波动，已启动信号消失缓冲防抖机制 (${failedCount}/${maxAllowedFailures})`);
                  updatedResults.push({
                    ...r,
                    failedVerifyCount: failedCount,
                  });
                } else {
                  console.log(`[Double Verify Purged] ${item.symbol} ${tf} ${r.direction} exceeded de-bounce buffer (${failedCount}/${maxAllowedFailures}). Purging.`);
                  onLog?.("WARNING", `[列表2 - 二次穿透核验] ${item.symbol} (${tf}) 连续 ${failedCount} 次穿透核验不符合标准，正式剔除该币`);
                  itemChanged = true;
                  changed = true;
                }
              }
            } else {
              // API fetch fail, retain original to avoid UI flicker
              updatedResults.push(r);
            }
          } catch (err) {
            console.warn(`[Double Verify] Error verifying ${item.symbol} ${tf}:`, err);
            updatedResults.push(r);
          }
        }

        // 若核验期间实时扫描/WS 已写入更新鲜的数据，避免用旧快照反向覆盖
        const latestCacheEntry = cacheRef.current.get(normCacheKey) || cacheRef.current.get(`${item.symbol}-FULL`);
        if (latestCacheEntry && (latestCacheEntry.lastUpdated || 0) > itemVerifyStartAt) {
          continue;
        }

        const legacyCacheKey = `${item.symbol}-FULL`;
        if (updatedResults.length === 0) {
          cacheRef.current.delete(normCacheKey);
          if (legacyCacheKey !== normCacheKey) cacheRef.current.delete(legacyCacheKey);
          changed = true;
        } else if (updatedResults.length !== item.groupedResults.length || itemChanged) {
          if (legacyCacheKey !== normCacheKey) cacheRef.current.delete(legacyCacheKey);
          cacheRef.current.set(normCacheKey, {
            ...item,
            groupedResults: updatedResults,
            triggerSources: mergeTriggerSources(...updatedResults.map((sig) => resolveTriggerSourcesFromGroupedResult(sig))),
            direction: updatedResults[0].direction,
            tf: updatedResults[0].tf,
            lastUpdated: Date.now(),
          });
          changed = true;
        }
      }

      if (changed && active) {
        performUpdate();
      }
    }, 45000); // 45s interval combines strong real-time responsiveness with extremely safe API rate-limit headroom

    return () => {
      active = false;
      clearInterval(doubleVerifyTimer);
    };
  }, [performUpdate, onLog, directMode]);

  const candidatesKey = useMemo(() => (candidates || []).map(c => `${c.symbol}_${c.price || 0}`).join('|'), [candidates]);
  const configKeyJson = useMemo(() => JSON.stringify(config || {}), [config]);

  // --- EFFECT: Sync Ref & Pulse ---
  useEffect(() => {
    configRef.current = config;
  }, [configKeyJson]);
  useEffect(() => {
    candidatesRef.current = candidates;

    // ⚡ 同步 300 币初筛池至 list2FastScanner 0ms 内存极速索引
    list2FastScanner.syncList1Pool(candidates);

    // 🔒 [USER MANDATORY RULE - 列表1仅作为发现新币源，不控制列表2存续币的删减]:
    // 只要币进入列表2，其生命周期严格由自身设置的寿命根数(retention)控制。
    // 列表1 candidates 刷新时，严禁清退已入驻列表2的币种和捕获信号。
    if (candidates.length > 0) {
      sortedCandidatesRef.current = [...candidates].sort((a, b) => {
        const volA = parseFloat(a.volume || "0");
        const volB = parseFloat(b.volume || "0");
        return volB - volA;
      });
    } else {
      sortedCandidatesRef.current = [];
    }

    // Rapid throttled response for candidates
    scheduleUpdate();
  }, [candidatesKey, scheduleUpdate]);

  // ⚡ 订阅毫秒级 Tick 价格流：直接推动 list2FastScanner 执行 0ms 判定与直通派发
  useEffect(() => {
    const unsubscribe = priceRegistry.registerListener((prices) => {
      for (const [sym, price] of Object.entries(prices)) {
        list2FastScanner.onPriceUpdate(sym, price);
      }
    });
    return () => {
      unsubscribe();
    };
  }, []);

  const lastCandidatesPulseRef = useRef("");
  useEffect(() => {
    const pulse = JSON.stringify(candidates.map((c) => c.symbol));
    if (pulse !== lastCandidatesPulseRef.current) {
      lastCandidatesPulseRef.current = pulse;
      performUpdate();
    }
  }, [candidatesKey, performUpdate]);

  useEffect(() => {
    performUpdate();
  }, [configKeyJson, performUpdate]);

  // --- DATA REFRESH ---
  useEffect(() => {
    // Always schedule update to reflect latest prices from candidates
    scheduleUpdate();
  }, [candidatesKey, scheduleUpdate]);

  // ⚡ Persistent In-Memory Kline Ring-Buffer: key is `${symbol}-${tf}`
  const klineStoreRef = useRef<Map<string, KLine[]>>(new Map());
  const inFlightPrefetchKeysRef = useRef<Set<string>>(new Set());

  // --- CORE: Pure Local Mathematical Evaluation Engine (0ms Latency) ---
  const evaluateKlines = useCallback((
    symbol: string,
    tf: string,
    klines: KLine[],
    latency: number = 0,
    errorReason?: string
  ) => {
    const normSym = normalizeSymbol(symbol);
    const candidateItem = candidatesRef.current.find(
      (c) => normalizeSymbol(c.symbol) === normSym,
    );
    const safeSym = formatToBinanceSymbol(symbol);
    const cacheKey = `${normSym}-FULL`;
    const existingItem = cacheRef.current.get(cacheKey) || cacheRef.current.get(`${safeSym}-FULL`) || cacheRef.current.get(`${symbol}-FULL`);
    const item = candidateItem || existingItem;
    if (!item) return;

    recordFlightActionThrottled('KLINE_CALC_START', { source: 'useGrandCrossing', symbol, tf }, 30000);

    const retention = configRef.current.newModeRetention ?? 9;

    try {
      let mergedResults = [...(existingItem?.groupedResults || [])];

      if (!klines || klines.length === 0) {
        const diagKey = `${symbol}-${tf}`;
        const finalReason = errorReason || 'K线接口未返回数据 (请检查币种或网络)';
        const isFetchFailure = Boolean(errorReason && !errorReason.includes('空数据'));
        const record: TimeframeDiagnosticRecord = {
          symbol,
          tf,
          fetchStatus: isFetchFailure ? 'FAILED' : 'EMPTY',
          fetchLatencyMs: latency,
          klineCount: 0,
          latestPrice: Number(item.price) || 0,
          kOpen: 0,
          kHigh: 0,
          kLow: 0,
          kClose: 0,
          ema10: 0,
          ema20: 0,
          ema30: 0,
          ema40: 0,
          ema80: 0,
          divergenceState: 'NONE',
          isCrossing: false,
          isPassed: false,
          rejectionReason: finalReason,
          timestamp: Date.now(),
        };
        diagnosticsRef.current[diagKey] = record;
        triggerDiagnosticsSync();
        return;
      }

      const closes = klines.map((k) => k.close);
      const highs = klines.map((k) => k.high);
      const lows = klines.map((k) => k.low);
      const opens = klines.map((k) => k.open);
      const volumes = klines.map((k) => k.volume);
      const times = klines.map((k) => k.time);

      const latestIdx = closes.length - 1;
      const latestClose = closes[latestIdx] || 0;
      const latestOpen = opens[latestIdx] || 0;
      const latestHigh = highs[latestIdx] || 0;
      const latestLow = lows[latestIdx] || 0;

      const e10 = getLatestEMA(closes, 10);
      const e20 = getLatestEMA(closes, 20);
      const e30 = getLatestEMA(closes, 30);
      const e40 = getLatestEMA(closes, 40);
      const e80 = getLatestEMA(closes, 80);

      const isLongDivergence = e10 > e20 && e20 > e30 && e30 > e40;
      const isShortDivergence = e10 < e20 && e20 < e30 && e30 < e40;
      const divState = isLongDivergence ? 'BULLISH' : isShortDivergence ? 'BEARISH' : 'NONE';

      const maxEma = Math.max(e10, e20, e30, e40);
      const minEma = Math.min(e10, e20, e30, e40);
      const isCrossing = latestHigh >= maxEma && latestLow <= minEma;

      const hasExistingSignal = existingItem?.groupedResults?.some((r) => r.tf === tf);
      const rawLookback = configRef.current.lookbackBars;
      const safeLookback =
        typeof rawLookback === 'number' && Number.isFinite(rawLookback) && rawLookback > 0
          ? rawLookback
          : Math.max(3, Math.min(retention, 5));
      // 单周期独立评估：该周期首次扫出时按 safeLookback 兜底容错，已入榜存续期内按 retention 维持
      const effectiveMaxLag = hasExistingSignal ? retention : safeLookback;

      const rawResults = analyzeList2Crossing(
        symbol,
        tf,
        closes,
        highs,
        lows,
        opens,
        volumes,
        times,
        configRef.current,
        effectiveMaxLag,
        scanConfigRef.current,
        {
          quoteVolumes: klines.map((k) => k.quoteVolume ?? 0),
          takerBuyBaseVolumes: klines.map((k) => k.takerBuyBaseVolume ?? -1),
          takerBuyQuoteVolumes: klines.map((k) => k.takerBuyQuoteVolume ?? -1),
        },
      );

      let strictRow3FailReason = '';
      if (
        configRef.current.strictFiltering &&
        rawResults.some((r) => !r.isAntAccumulation && r.crossType !== 'ant_accumulation')
      ) {
        void strictMarketMetricsCache.prefetchSymbolOi1h(symbol, directMode);
      }
      let ema4FilterBlockReason = '';
      const strictCheckedResults = rawResults.filter((r) => {
        if ((r.crossType === 'candle_range' || r.isCandleCrossed) && (r.direction === 'LONG' || r.direction === 'SHORT')) {
          const curEma4Guard = validateCandleCrossEma4Alignment({
            direction: r.direction,
            open: r.kOpen ?? latestOpen,
            close: r.kClose ?? latestClose,
            ema10: e10,
            ema20: e20,
            ema30: e30,
            ema40: e40,
            klineCount: closes.length,
          });
          if (!curEma4Guard.passed) {
            if (!ema4FilterBlockReason && curEma4Guard.blockReason) {
              ema4FilterBlockReason = curEma4Guard.blockReason;
            }
            recordFlightActionThrottled(`LIST2_CANDLE_EMA4_BLOCK_${symbol}_${tf}_${r.direction}`, {
              symbol,
              tf,
              direction: r.direction,
              reason: curEma4Guard.blockReason,
            }, 15000);
            return false;
          }
        }
        if (!configRef.current.strictFiltering) return true;
        // 折叠等待区信号、蚂蚁建仓独立通道、以及已在引擎内逐K做过完整9宫格校验的信号直接保留
        if (
          r.isPreWaitEma30 ||
          r.isAntAccumulation ||
          r.crossType === 'ant_accumulation' ||
          r.crossType === 'ema10_20' ||
          (r.crossType === 'ema10_30' && r.isMaCrossed) ||
          r.crossType === 'ema4_candle' ||
          r.crossType === 'candle_range'
        ) {
          return true;
        }
        const strictEv = evaluateStrictRules({
          symbol,
          timeframe: tf,
          direction: r.direction,
          config: configRef.current,
          scanConfig: scanConfigRef.current,
          ampPct: r.squeezeVal,
          bodyPct: r.bodyRatio,
          volValid: r.volValid,
          maxVolRatio: r.maxVolRatio,
          maxQuoteVol: r.maxQuoteVol,
          isConsecutiveRising: r.isConsecutiveRising,
          closePrice: latestClose,
          ema10: e10,
          ema20: e20,
        });
        if (!strictEv.passed && !strictRow3FailReason && strictEv.failedReasons.length > 0) {
          strictRow3FailReason = strictEv.failedReasons.join('；');
        }
        return strictEv.passed;
      });

      // 🔒 [同波次去重]: 同一穿越/建仓原点 (triggerBarTime) 仅允许产出 1 根正式信号 K 线，避免指标波动重复入榜或退回等待区
      // 注意：此处仅执行过滤判定，真正写入锁移至 checkSignalLocked 放行之后，避免被拦截的信号误封杀同波次后续有效K线
      const normSymForWave = normalizeSymbol(symbol);
      const pendingWaveCommits: { waveKey: string; sigT: number }[] = [];
      const results = strictCheckedResults.filter((r) => {
        if (
          (r.crossType !== 'ema10_20' &&
            !(r.crossType === 'ema10_30' && r.isMaCrossed) &&
            r.crossType !== 'ema4_candle' &&
            r.crossType !== 'candle_range' &&
            r.crossType !== 'ant_accumulation') ||
          !r.triggerBarTime
        ) {
          return true;
        }
        const waveKey = `${normSymForWave}-${tf}-${r.direction}-${r.crossType}-${r.triggerBarTime}`;
        const emittedSigTime = emittedEma10x20WavesRef.current.get(waveKey);
        if (r.isPreWaitEma30) {
          return emittedSigTime === undefined;
        }
        const sigT = r.signalTime ?? (r.crossingTimes && r.crossingTimes.length > 0 ? Math.max(...r.crossingTimes) : 0);
        if (emittedSigTime !== undefined && emittedSigTime !== sigT) {
          return false;
        }
        if (emittedSigTime === undefined && sigT > 0) {
          pendingWaveCommits.push({ waveKey, sigT });
        }
        return true;
      });

      // 🔍 [200 根 K 线形态序列预计算]
      const ema10Series = getAlignedEMA(closes, 10);
      const ema20Series = getAlignedEMA(closes, 20);
      const ema30Series = getAlignedEMA(closes, 30);
      const ema40Series = getAlignedEMA(closes, 40);
      const ema80Series = getAlignedEMA(closes, 80);

      // Audit Rejection Reason for Diagnostics Panel
      let diagReason = '';
      if (results.length > 0) {
        const top = results[0];
        if (
          top.isPreWaitEma30 &&
          (top.crossType === 'ema10_20' || (top.crossType === 'ema10_30' && top.isMaCrossed) || top.crossType === 'ema4_candle' || top.crossType === 'candle_range')
        ) {
          const tag =
            top.crossType === 'candle_range'
              ? 'K线穿越等待'
              : top.crossType === 'ema4_candle'
                ? '穿4线等待'
                : 'EMA10×EMA30折叠等待';
          diagReason = `⏳ ${tag} [${top.direction === 'LONG' ? '多' : '空'} · ${top.blockReason || '待9宫格达标'} · 剩 ${top.remainingBars ?? 1} 根K线]`;
        } else if (top.isAntAccumulation || top.crossType === 'ant_accumulation') {
          diagReason = `✅ 蚂蚁建仓入榜 [${top.direction === 'LONG' ? '多' : '空'} · R² ${(top.antRSquared ?? 0).toFixed(2)} · 主动流 ${(top.antTakerImbalancePct ?? 0).toFixed(0)}%]`;
        } else {
          diagReason = `✅ 成功入榜 [${top.direction === 'LONG' ? '多' : '空'} - 滞后 ${top.lag ?? 0} 根]`;
        }
      } else if (ema4FilterBlockReason) {
        diagReason = `❌ K线穿越均线过滤 (${ema4FilterBlockReason})`;
      } else if (rawResults.length > 0 && strictRow3FailReason) {
        diagReason = `严苛过滤拦截 (${strictRow3FailReason})`;
      } else {
        const reqCandleDiag = configRef.current.requireCandleCross !== undefined
          ? configRef.current.requireCandleCross
          : (configRef.current.requireCrossing ?? true);
        let candleCrossEma4Reject = '';
        if (reqCandleDiag && closes.length >= 40) {
          const diagLb = Math.max(1, configRef.current.lookbackBars ?? 5);
          for (let b = 1; b <= diagLb && latestIdx - b > 0; b++) {
            const bi = latestIdx - b;
            const bE10 = ema10Series[bi];
            const bE20 = ema20Series[bi];
            const bE30 = ema30Series[bi];
            const bE40 = ema40Series[bi];
            if (bE10 === null || bE20 === null || bE30 === null || bE40 === null) continue;
            const bMin = Math.min(bE10, bE20, bE30, bE40);
            const bMax = Math.max(bE10, bE20, bE30, bE40);
            if (lows[bi] <= bMin && bMax <= highs[bi]) {
              const barDir: 'LONG' | 'SHORT' | null = closes[bi] > opens[bi] ? 'LONG' : (closes[bi] < opens[bi] ? 'SHORT' : null);
              if (barDir) {
                const barCheck = validateCandleCrossEma4Alignment({
                  direction: barDir,
                  open: opens[bi],
                  close: closes[bi],
                  ema10: bE10,
                  ema20: bE20,
                  ema30: bE30,
                  ema40: bE40,
                  klineCount: closes.length,
                });
                const curCheck = validateCandleCrossEma4Alignment({
                  direction: barDir,
                  open: latestOpen,
                  close: latestClose,
                  ema10: e10,
                  ema20: e20,
                  ema30: e30,
                  ema40: e40,
                  klineCount: closes.length,
                });
                if (!barCheck.passed || !curCheck.passed) {
                  candleCrossEma4Reject = barCheck.blockReason || curCheck.blockReason || 'EMA10/20/30/40 反向排列过滤';
                  break;
                }
              }
            }
          }
        }
        if (candleCrossEma4Reject) {
          diagReason = `❌ K线穿越均线过滤 (${candleCrossEma4Reject})`;
          recordFlightActionThrottled(`LIST2_CANDLE_CROSS_EMA4_REJECT_${symbol}_${tf}`, {
            symbol,
            tf,
            reason: candleCrossEma4Reject,
          }, 15000);
        } else if (!isLongDivergence && !isShortDivergence && !isCrossing) {
          diagReason = '均线未顺序发散 (EMA10/20/30/40 处于缠绕交叉)';
        } else if (configRef.current.requireCrossing && configRef.current.requireAlignment && (configRef.current.crossingDivergenceLogic || 'AND') === 'AND' && !isCrossing) {
          diagReason = '未满足 AND 条件 (已发散，但 K 线未物理穿透全部均线)';
        } else if (configRef.current.checkEma80Conflict && ((isLongDivergence && e80 >= minEma) || (isShortDivergence && e80 <= maxEma))) {
          diagReason = 'EMA80 大趋势方向冲突拦截';
        } else if (configRef.current.enableDivergenceCrossCheck && configRef.current.requireAlignment) {
          diagReason = '回溯窗口内未满足 EMA10 穿越全部均线条件';
        } else if (configRef.current.strictFiltering) {
          diagReason = '严苛过滤拦截 (实体比例不足或振幅未达标)';
        } else {
          diagReason = '未满足当前所选过滤规则组合或已过存续期';
        }
      }

      const historyOccurrences: PatternOccurrenceRecord[] = [];
      let histCrossingCount = 0;
      let histBullDivCount = 0;
      let histBearDivCount = 0;
      let latestCrossingBarsAgo: number | undefined = undefined;
      let latestCrossingTime: number | undefined = undefined;
      let latestDivergenceBarsAgo: number | undefined = undefined;
      let latestDivergenceTime: number | undefined = undefined;

      const totalCandles = closes.length;
      for (let i = 0; i < totalCandles; i++) {
        const e10Val = ema10Series[i];
        const e20Val = ema20Series[i];
        const e30Val = ema30Series[i];
        const e40Val = ema40Series[i];
        const e80Val = ema80Series[i] ?? undefined;

        if (e10Val === null || e20Val === null || e30Val === null || e40Val === null) {
          continue;
        }

        const maxE = Math.max(e10Val, e20Val, e30Val, e40Val);
        const minE = Math.min(e10Val, e20Val, e30Val, e40Val);
        const barHigh = highs[i] || 0;
        const barLow = lows[i] || 0;
        const barOpen = opens[i] || 0;
        const barClose = closes[i] || 0;
        const barTime = times[i] || 0;
        const barsAgo = totalCandles - 1 - i;

        const isBarCrossing = barHigh >= maxE && barLow <= minE;
        const isBarBullDiv = e10Val > e20Val && e20Val > e30Val && e30Val > e40Val;
        const isBarBearDiv = e10Val < e20Val && e20Val < e30Val && e30Val < e40Val;

        if (isBarCrossing) {
          histCrossingCount++;
          latestCrossingBarsAgo = barsAgo;
          latestCrossingTime = barTime;
        }

        if (isBarBullDiv) {
          histBullDivCount++;
          latestDivergenceBarsAgo = barsAgo;
          latestDivergenceTime = barTime;
        } else if (isBarBearDiv) {
          histBearDivCount++;
          latestDivergenceBarsAgo = barsAgo;
          latestDivergenceTime = barTime;
        }

        if (isBarCrossing || isBarBullDiv || isBarBearDiv) {
          let patternType: PatternOccurrenceRecord['patternType'] = 'CROSSING';
          if (isBarCrossing && isBarBullDiv) {
            patternType = 'CROSS_AND_BULL_DIV';
          } else if (isBarCrossing && isBarBearDiv) {
            patternType = 'CROSS_AND_BEAR_DIV';
          } else if (isBarBullDiv) {
            patternType = 'BULL_DIV';
          } else if (isBarBearDiv) {
            patternType = 'BEAR_DIV';
          }

          let isEma80Aligned: boolean | undefined = undefined;
          if (e80Val !== undefined) {
            if (isBarBullDiv) isEma80Aligned = e40Val > e80Val;
            if (isBarBearDiv) isEma80Aligned = e40Val < e80Val;
          }

          const dateObj = new Date(barTime);
          const timeText = !isNaN(dateObj.getTime())
            ? `${String(dateObj.getMonth() + 1).padStart(2, '0')}-${String(dateObj.getDate()).padStart(2, '0')} ${String(dateObj.getHours()).padStart(2, '0')}:${String(dateObj.getMinutes()).padStart(2, '0')}`
            : '--:--';

          let note = '';
          if (barsAgo === 0) {
            note = '最新实时K线';
          } else if (barsAgo <= 3) {
            note = `近期刚启动 (${barsAgo}根K前)`;
          } else {
            note = `历史形态 (${barsAgo}根K前)`;
          }

          historyOccurrences.push({
            barIndex: i,
            barsAgo,
            timestamp: barTime,
            timeText,
            isCrossing: isBarCrossing,
            divergenceType: isBarBullDiv ? 'BULLISH' : isBarBearDiv ? 'BEARISH' : 'NONE',
            patternType,
            open: barOpen,
            high: barHigh,
            low: barLow,
            close: barClose,
            ema10: e10Val,
            ema20: e20Val,
            ema30: e30Val,
            ema40: e40Val,
            ema80: e80Val,
            isEma80Aligned,
            note,
          });
        }
      }

      const diagKey = `${symbol}-${tf}`;
      const record: TimeframeDiagnosticRecord = {
        symbol,
        tf,
        fetchStatus: 'SUCCESS',
        fetchLatencyMs: latency,
        klineCount: klines.length,
        latestPrice: latestClose,
        kOpen: latestOpen,
        kHigh: latestHigh,
        kLow: latestLow,
        kClose: latestClose,
        ema10: e10,
        ema20: e20,
        ema30: e30,
        ema40: e40,
        ema80: e80,
        divergenceState: divState,
        isCrossing,
        isPassed: results.length > 0,
        rejectionReason: diagReason,
        timestamp: Date.now(),
        // 🔍 200 根 K 线形态轨迹与统计
        crossingCount: histCrossingCount,
        divergenceCount: histBullDivCount + histBearDivCount,
        bullDivergenceCount: histBullDivCount,
        bearDivergenceCount: histBearDivCount,
        latestCrossingBarsAgo,
        latestCrossingTime,
        latestDivergenceBarsAgo,
        latestDivergenceTime,
        historyOccurrences: historyOccurrences.reverse().slice(0, 30), // ⚡ 仅保留最新 30 根历史记录，避免几百个对象造成巨大堆内存与渲染负担
      };
      diagnosticsRef.current[diagKey] = record;
      // ⚡ [诊断数据定时节流同步]: 避免每次 evaluateKlines 都触发 React state 昂贵重绘，每 1500ms 批量合并同步一次
      triggerDiagnosticsSync();

      // 🔒 [突破偏离过大·本轮周期锁过滤门禁]: 
      // 铁律：仅拦截同一根已被标记过期的信号K线（带时间戳）或处于本轮防追高偏离锁内的同轮信号
      const checkSignalLocked = (r: typeof results[0]) => {
        const nSym = normalizeSymbol(symbol);
        const sSym = formatToBinanceSymbol(symbol);
        const k1 = `${symbol}-${r.tf}-${r.direction}`;
        const k2 = `${nSym}-${r.tf}-${r.direction}`;
        const k3 = `${sSym}-${r.tf}-${r.direction}`;
        const k4 = `BINANCE:${nSym}-${r.tf}-${r.direction}`;
        const sigT = r.crossingTimes && r.crossingTimes.length > 0 ? Math.max(...r.crossingTimes) : (r.signalTime ?? 0);

        const tsKey1 = `${k1}-${sigT}`;
        const tsKey2 = `${k2}-${sigT}`;
        const tsKey3 = `${k3}-${sigT}`;
        const tsKey4 = `${k4}-${sigT}`;

        if (
          sigT > 0 &&
          (expiredList2SignalCacheRef.current.has(tsKey1) ||
            expiredList2SignalCacheRef.current.has(tsKey2) ||
            expiredList2SignalCacheRef.current.has(tsKey3) ||
            expiredList2SignalCacheRef.current.has(tsKey4))
        ) {
          return true;
        }

        const lockedT = overDeviatedLockRef.current.get(k2) ?? overDeviatedLockRef.current.get(k1) ?? overDeviatedLockRef.current.get(k3);
        if (lockedT !== undefined) {
          if (sigT > 0 && sigT <= lockedT) {
            return true; // 锁定中：同一轮信号不再出现
          } else if (sigT > lockedT) {
            // EMA10 产生新一轮穿越信号（时间戳更新），解除旧锁
            overDeviatedLockRef.current.delete(k1);
            overDeviatedLockRef.current.delete(k2);
            overDeviatedLockRef.current.delete(k3);
            overDeviatedLockRef.current.delete(k4);
            return false;
          }
        }
        return false;
      };

      const filteredResults = results.filter((r) => !checkSignalLocked(r));

      // ✅ 仅在通过 checkSignalLocked 放行后才提交同波次锁，杜绝被锁信号误封杀后续有效确认K线
      if (filteredResults.length > 0 && pendingWaveCommits.length > 0) {
        const acceptedWaveKeys = new Set(
          filteredResults
            .filter((r) => r.triggerBarTime)
            .map((r) => `${normSymForWave}-${tf}-${r.direction}-${r.crossType}-${r.triggerBarTime}`)
        );
        pendingWaveCommits.forEach(({ waveKey, sigT }) => {
          if (!acceptedWaveKeys.has(waveKey)) return;
          if (emittedEma10x20WavesRef.current.size > 5000) {
            const firstKey = emittedEma10x20WavesRef.current.keys().next().value;
            if (firstKey !== undefined) emittedEma10x20WavesRef.current.delete(firstKey);
          }
          emittedEma10x20WavesRef.current.set(waveKey, sigT);
        });
      }

      if (filteredResults.length > 0) {
        // 🔒 同周期反方向旧信号互斥淘汰：同周期出现最新方向信号时，清理该周期旧信号，杜绝同屏多空打架
        mergedResults = mergedResults.filter(
          (r) => r.tf !== tf
        );
        mergedResults.push(...filteredResults);

        filteredResults.forEach((res) => {
          const signalTime =
            res.crossingTimes && res.crossingTimes.length > 0
              ? Math.max(...res.crossingTimes)
              : (res.signalTime || res.triggerBarTime || 0);
          const id = `${normSymForWave}-${tf}-${res.direction}-${signalTime}`;
          const legacyId = `${symbol}-${tf}-${res.direction}-${signalTime}`;

          const prefix = `${normSymForWave}-${tf}-${res.direction}-`;
          const legacyPrefix = `${symbol}-${tf}-${res.direction}-`;
          Array.from(capturedSignalsRef.current).forEach((existingId) => {
            if (
              (existingId.startsWith(prefix) && existingId !== id) ||
              (existingId.startsWith(legacyPrefix) && existingId !== id && existingId !== legacyId)
            ) {
              capturedSignalsRef.current.delete(existingId);
            }
          });

          if (!capturedSignalsRef.current.has(id) && !capturedSignalsRef.current.has(legacyId)) {
            capturedSignalsRef.current.add(id);
            console.log(
              `[List2 Captured] ${symbol} ${tf} ${res.direction} at ${signalTime > 0 ? new Date(signalTime).toLocaleTimeString() : 'N/A'}`,
            );
            try {
              const cleanSym = symbol.replace('USDT', '');
              const patternName = res.isAntAccumulation ? '蚂蚁建仓' : res.isAligned ? '发散' : '穿越';
              const dirText = res.direction === 'LONG' ? '多头' : '空头';
              const speechText = `${cleanSym}出现${dirText}${patternName}结构，请及时关注，祝你把握机会每次交易都多赢喔`;
              audioService.speak(speechText, true);
            } catch (speechErr) {
              console.warn("Speech synthesis error inside List 2", speechErr);
            }
          }
        });
      }

      const normSym = normalizeSymbol(symbol);
      const safeSym = formatToBinanceSymbol(symbol);
      const finalCacheKey = `${normSym}-FULL`;
      const latestItem = cacheRef.current.get(finalCacheKey) || cacheRef.current.get(`${symbol}-FULL`) || cacheRef.current.get(`${safeSym}-FULL`) || item;

      // 🔒 [防忽闪/反向死叉终极门禁]: 本周期 (tf) 已存在于列表2的信号，在存续周期内，只要均线未发生真正的反向交叉/死叉破坏，保持挂载在列表2中
      const sameTfSignals = (latestItem?.groupedResults || []).filter((r) => r.tf === tf);
      const preservedSameTfSignals: typeof results = [];

      if (results.length === 0 && sameTfSignals.length > 0 && klines.length >= 40) {
        const closes = klines.map((k) => k.close);
        const ema10 = getLatestEMA(closes, 10);
        const ema20 = getLatestEMA(closes, 20);
        const ema30 = getLatestEMA(closes, 30);
        const ema40 = getLatestEMA(closes, 40);

        sameTfSignals.forEach((prevSig) => {
          // ema10_30(isMaCrossed) / ema10_20 / ema4_candle / candle_range 折叠等待区由 analyzeList2Crossing 实时判定，若未返回（说明超时或方向破坏）立即移出等待区，禁止保留或按旧版10穿30待40规则晋升
          if (
            prevSig.isPreWaitEma30 &&
            (prevSig.crossType === 'ema10_20' || (prevSig.crossType === 'ema10_30' && !!prevSig.isMaCrossed) || prevSig.crossType === 'ema4_candle' || prevSig.crossType === 'candle_range')
          ) {
            return;
          }

          let currentSig = prevSig;
          // ⚡ 状态自愈与即时晋升：若历史缓存中的上一代信号为 preWait 折叠态 (isPreWaitEma30: true)，
          // 必须同时满足均线站位 + 最新已收盘 K 线通过「同向阴阳 + 高于/低于初始信号收盘价」组合校验，才允许解除折叠态晋升
          if (prevSig.isPreWaitEma30 && klines.length >= 2 && (prevSig.direction === 'LONG' || prevSig.direction === 'SHORT')) {
            const pCfg = configRef.current;
            const pNeedStrictAlign = (pCfg.requireAlignment ?? false) && ((pCfg.crossingDivergenceLogic || 'AND') !== 'OR' || !(pCfg.requireMaCross ?? false));
            const confirmBar = klines[klines.length - 2];
            const anchorClose = prevSig.initialSignalClose ?? prevSig.crossBarClose ?? prevSig.kClose;
            const isSubsequentBar = prevSig.triggerBarTime !== undefined && prevSig.triggerBarTime > 0
              ? confirmBar.time > prevSig.triggerBarTime
              : true;
            const alignRes = validateFinalSignalCandleAlignment({
              direction: prevSig.direction,
              open: confirmBar.open,
              close: confirmBar.close,
              initialSignalClose: anchorClose,
              requireDisplacementFromInitial: isSubsequentBar,
            });
            const emaReadyLong =
              prevSig.direction === 'LONG' &&
              ema10 !== undefined && ema20 !== undefined && ema30 !== undefined && ema40 !== undefined &&
              !isNaN(ema10) && !isNaN(ema20) && !isNaN(ema30) && !isNaN(ema40) &&
              ema10 > ema20 && ema10 > ema30 && ema10 > ema40 &&
              (!pNeedStrictAlign || (ema20 > ema30 && ema30 > ema40));
            const emaReadyShort =
              prevSig.direction === 'SHORT' &&
              ema10 !== undefined && ema20 !== undefined && ema30 !== undefined && ema40 !== undefined &&
              !isNaN(ema10) && !isNaN(ema20) && !isNaN(ema30) && !isNaN(ema40) &&
              ema10 < ema20 && ema10 < ema30 && ema10 < ema40 &&
              (!pNeedStrictAlign || (ema20 < ema30 && ema30 < ema40));

            if ((emaReadyLong || emaReadyShort) && alignRes.passed) {
              const confirmRange = Math.max(0, confirmBar.high - confirmBar.low);
              const confirmAmp = confirmBar.open > 0 ? (confirmRange / confirmBar.open) * 100 : (prevSig.squeezeVal ?? 0);
              const confirmBodyRaw = prevSig.direction === 'LONG'
                ? (confirmBar.close - confirmBar.open)
                : (confirmBar.open - confirmBar.close);
              const confirmBodyRatio = confirmRange > 0 ? (Math.max(0, confirmBodyRaw) / confirmRange) * 100 : (prevSig.bodyRatio ?? 0);
              currentSig = {
                ...prevSig,
                isPreWaitEma30: false,
                isMaCrossed: true,
                isClosed: true,
                initialSignalClose: anchorClose,
                crossBarClose: prevSig.crossBarClose ?? anchorClose,
                lag: 1,
                crossingLags: [1],
                crossingTimes: [confirmBar.time],
                signalTime: confirmBar.time,
                kOpen: confirmBar.open,
                kClose: confirmBar.close,
                kHigh: confirmBar.high,
                kLow: confirmBar.low,
                squeezeVal: confirmAmp,
                bodyRatio: confirmBodyRatio,
              };
            } else if (!alignRes.passed && alignRes.blockReason) {
              currentSig = {
                ...prevSig,
                blockReason: alignRes.blockReason,
              };
            }
          }

          const sigT = currentSig.crossingTimes && currentSig.crossingTimes.length > 0 ? Math.max(...currentSig.crossingTimes) : (currentSig.signalTime ?? 0);
          const tfM = getTfMinutes(currentSig.tf || "1m");
          const rtLag = (sigT > 0 && tfM > 0) ? (Date.now() - sigT) / (tfM * 60 * 1000) : (currentSig.lag || 0);
          const effLag = Math.max(currentSig.lag || 0, rtLag);

          if (effLag < retention && (currentSig.lag || 0) < retention) {
            let isTrulyDestroyed = false;
            const curCfg = configRef.current;
            const isEma10x30Formal = !currentSig.isPreWaitEma30 && (currentSig.crossType === 'ema10_20' || (currentSig.crossType === 'ema10_30' && !!currentSig.isMaCrossed));
            const isEma4CandleFormal = !currentSig.isPreWaitEma30 && (currentSig.crossType === 'ema4_candle' || currentSig.crossType === 'candle_range');
            const isAntFormal = !currentSig.isPreWaitEma30 && (currentSig.isAntAccumulation || currentSig.crossType === 'ant_accumulation');
            const lastClosedPrice = closes.length >= 2 ? closes[closes.length - 2] : closes[closes.length - 1];
            const hasAll4Now = ema10 !== undefined && ema20 !== undefined && ema30 !== undefined && ema40 !== undefined &&
              !isNaN(ema10) && !isNaN(ema20) && !isNaN(ema30) && !isNaN(ema40);
            if (!currentSig.isPreWaitEma30 && !currentSig.isWaitDivergencePending && !validateList2GroupedResultAlignment(currentSig).passed) {
              isTrulyDestroyed = true;
            } else if (currentSig.isPreWaitEma30 && !(curCfg.enableEma30PreWait ?? true)) {
              isTrulyDestroyed = true;
            } else if (currentSig.isWaitDivergencePending && (curCfg.crossingDivergenceLogic || 'AND') !== 'WAIT') {
              isTrulyDestroyed = true;
            } else if (isAntFormal) {
              if (!curCfg.requireAntAccumulation) {
                isTrulyDestroyed = true;
              } else if (currentSig.direction === 'LONG' && ema10 !== undefined && ema20 !== undefined && !isNaN(ema10) && !isNaN(ema20) && ema10 <= ema20) {
                isTrulyDestroyed = true;
              } else if (currentSig.direction === 'SHORT' && ema10 !== undefined && ema20 !== undefined && !isNaN(ema10) && !isNaN(ema20) && ema10 >= ema20) {
                isTrulyDestroyed = true;
              }
            } else if (isEma4CandleFormal) {
              if ((currentSig.crossType === 'candle_range' || currentSig.isCandleCrossed) && (currentSig.direction === 'LONG' || currentSig.direction === 'SHORT')) {
                const preserveEma4Check = validateCandleCrossEma4Alignment({
                  direction: currentSig.direction,
                  open: currentSig.kOpen ?? latestOpen,
                  close: currentSig.kClose ?? latestClose,
                  ema10,
                  ema20,
                  ema30,
                  ema40,
                  klineCount: closes.length,
                });
                if (!preserveEma4Check.passed) {
                  isTrulyDestroyed = true;
                }
              }
              if (!isTrulyDestroyed && hasAll4Now && lastClosedPrice !== undefined) {
                const min4 = Math.min(ema10, ema20, ema30, ema40);
                const max4 = Math.max(ema10, ema20, ema30, ema40);
                if (currentSig.direction === 'LONG' && lastClosedPrice < min4) isTrulyDestroyed = true;
                if (currentSig.direction === 'SHORT' && lastClosedPrice > max4) isTrulyDestroyed = true;
              }
            } else if (isEma10x30Formal) {
              // EMA10 穿 EMA30 正式信号仅在 EMA10 反向跌破/升破 EMA30 时破坏，不要求 EMA40
              if (currentSig.direction === 'LONG') {
                if (ema10 !== undefined && ema30 !== undefined && !isNaN(ema10) && !isNaN(ema30) && ema10 <= ema30) {
                  isTrulyDestroyed = true;
                }
              } else if (currentSig.direction === 'SHORT') {
                if (ema10 !== undefined && ema30 !== undefined && !isNaN(ema10) && !isNaN(ema30) && ema10 >= ema30) {
                  isTrulyDestroyed = true;
                }
              }
            } else if (currentSig.direction === 'LONG') {
              // 做多单形态破坏条件：EMA10 下穿 EMA20 或 EMA30；若为正式确认信号，EMA10 亦不可位于 EMA40 下方
              if (
                (ema10 !== undefined && ema20 !== undefined && !isNaN(ema10) && !isNaN(ema20) && ema10 <= ema20) ||
                (ema10 !== undefined && ema30 !== undefined && !isNaN(ema10) && !isNaN(ema30) && ema10 <= ema30) ||
                (!currentSig.isPreWaitEma30 && !currentSig.isWaitDivergencePending && ema10 !== undefined && ema40 !== undefined && !isNaN(ema10) && !isNaN(ema40) && ema10 <= ema40)
              ) {
                isTrulyDestroyed = true;
              }
            } else if (currentSig.direction === 'SHORT') {
              // 做空单形态破坏条件：EMA10 上穿 EMA20 或 EMA30；若为正式确认信号，EMA10 亦不可位于 EMA40 上方
              if (
                (ema10 !== undefined && ema20 !== undefined && !isNaN(ema10) && !isNaN(ema20) && ema10 >= ema20) ||
                (ema10 !== undefined && ema30 !== undefined && !isNaN(ema10) && !isNaN(ema30) && ema10 >= ema30) ||
                (!currentSig.isPreWaitEma30 && !currentSig.isWaitDivergencePending && ema10 !== undefined && ema40 !== undefined && !isNaN(ema10) && !isNaN(ema40) && ema10 >= ema40)
              ) {
                isTrulyDestroyed = true;
              }
            }

            if (!isTrulyDestroyed) {
              preservedSameTfSignals.push(currentSig);
            }
          }
        });
      }

      const otherTfSignals = (latestItem?.groupedResults || []).filter((r) => r.tf !== tf);
      const activeOtherTfSignals = otherTfSignals.filter((r) => {
        const sigT = r.crossingTimes && r.crossingTimes.length > 0 ? Math.max(...r.crossingTimes) : (r.signalTime ?? 0);
        const tfM = getTfMinutes(r.tf || "1m");
        const rtLag = (sigT > 0 && tfM > 0) ? (Date.now() - sigT) / (tfM * 60 * 1000) : (r.lag || 0);
        const effLag = Math.max(r.lag || 0, rtLag);
        return effLag < retention && (r.lag || 0) < retention;
      });

      let finalResults = [...results, ...preservedSameTfSignals, ...activeOtherTfSignals];

      // 🔒 寿命根数与本轮锁终极安全门禁：剔除所有已超出寿命根数或被本轮锁定的信号
      finalResults = finalResults.filter((r) => {
        if (checkSignalLocked(r)) return false;
        const sigT = r.crossingTimes && r.crossingTimes.length > 0 ? Math.max(...r.crossingTimes) : (r.signalTime ?? 0);
        const tfM = getTfMinutes(r.tf || "1m");
        const rtLag = (sigT > 0 && tfM > 0) ? (Date.now() - sigT) / (tfM * 60 * 1000) : (r.lag || 0);
        const effLag = Math.max(r.lag || 0, rtLag);
        return effLag < retention && (r.lag || 0) < retention;
      });

      if (finalResults.length > 0) {
        finalResults = finalResults.map((sig) => ({
          ...sig,
          triggerSources: resolveTriggerSourcesFromGroupedResult(sig),
        }));
        finalResults.sort((a, b) => (a.lag || 0) - (b.lag || 0));
        const livePrice = priceRegistry.getAllPrices()[normSym];
        // Clean up any non-normalized legacy keys
        cacheRef.current.delete(`${symbol}-FULL`);
        cacheRef.current.delete(`${safeSym}-FULL`);
        cacheRef.current.set(finalCacheKey, {
          ...item,
          groupedResults: finalResults,
          triggerSources: mergeTriggerSources(...finalResults.map((sig) => sig.triggerSources)),
          direction: finalResults[0].direction,
          tf: finalResults[0].tf,
          price: livePrice !== undefined && livePrice > 0 ? Number(livePrice) : Number(item.price),
          lastUpdated: Date.now(),
        });

        // 维护 VIP 预警优先盯盘池
        const hasPreWait = finalResults.some(r => r.isPreWaitEma30);
        const vipKey = `${normSym}-${tf}`;
        if (hasPreWait) {
          preWaitVipSetRef.current.set(vipKey, { symbol, tf, enteredAt: Date.now() });
        } else {
          preWaitVipSetRef.current.delete(vipKey);
        }

        try {
          l234DataStore.registerSymbol(symbol);
        } catch (_) {}
        scheduleUpdate();
      } else {
        cacheRef.current.delete(finalCacheKey);
        cacheRef.current.delete(`${symbol}-FULL`);
        cacheRef.current.delete(`${safeSym}-FULL`);
        cacheRef.current.delete(symbol);
        cacheRef.current.delete(normSym);
        preWaitVipSetRef.current.delete(`${normSym}-${tf}`);
        setList2((prev) => prev.filter((i) => normalizeSymbol(i.symbol) !== normSym));
        scheduleUpdate();
      }
    } catch (e: any) {
      console.warn(`[Local Eval] Error ${symbol} ${tf}:`, e.message);
    }
  }, [scheduleUpdate]);

  // Stable symbol keys to prevent WebSocket subscription effect from cycling on price or lag updates
  const list2SymbolsKey = useMemo(() => {
    return (list2 || []).map((i) => i.symbol).sort().join(',');
  }, [list2]);

  const candidatesSymbolsKey = useMemo(() => {
    return (candidates || []).map((c) => c.symbol).sort().join(',');
  }, [candidates]);

  const timeframesKey = useMemo(() => {
    return (config.timeframes || []).filter((tf) => ALL_ORDERED_TIMEFRAMES.includes(tf)).sort().join(',');
  }, [config.timeframes]);

  const evaluateKlinesRef = useRef(evaluateKlines);
  useEffect(() => {
    evaluateKlinesRef.current = evaluateKlines;
  }, [evaluateKlines]);

  // ⚡ WEBSOCKET LIVE STREAMING INGESTION & TWO-TIER FUNNEL DYNAMIC STREAM LIFECYCLE
  useEffect(() => {
    const activeTfs = (configRef.current.timeframes || []).filter((tf) => ALL_ORDERED_TIMEFRAMES.includes(tf));
    const pairs: { symbol: string; tf: string }[] = [];
    
    // 1. 初筛池 (300币规模): 默认仅监听 15m 核心基准流
    for (const c of candidatesRef.current) {
      pairs.push({ symbol: c.symbol, tf: '15m' });
    }

    // 2. 二级临界池 (进入 List 2 的 15~30 个币): 动态追加 30m/1h/4h 等高周期流
    const highTfs = activeTfs.filter(tf => tf !== '15m');
    const list2Symbols = list2SymbolsKey ? list2SymbolsKey.split(',') : [];

    for (const sym of list2Symbols) {
      for (const tf of highTfs) {
        pairs.push({ symbol: sym, tf });
      }
    }

    // 3. 驱动 WS 分片连接池进行同步订阅与自动退订卸载
    binanceKlineWs.syncSubscriptions(pairs);

    const lastWsEvalTimeMap = new Map<string, number>();

    const unsubscribe = binanceKlineWs.addListener((update: WsKlineUpdate) => {
      if (configRef.current.isStopped) return;
      const { symbol, tf, time, open, high, low, close, volume } = update;
      const normSym = normalizeSymbol(symbol);
      const safeSym = formatToBinanceSymbol(symbol);
      const key = `${normSym}-${tf}`;
      const safeKey = `${symbol}-${tf}`;

      let currentKlines = klineStoreRef.current.get(key) || klineStoreRef.current.get(safeKey);
      
      // 🛡️ [Self-Healing On-Demand Baseline Fetch]: 若本地未完成该周期的300根K线预热，绝不静默放弃，立即发起一次极速补拉
      if (!currentKlines || currentKlines.length < 40) {
        const fetchKey = `${normSym}-${tf}`;
        if (!inFlightPrefetchKeysRef.current.has(fetchKey)) {
          inFlightPrefetchKeysRef.current.add(fetchKey);
          fetchKlinesForTf(safeSym, tf, 300).then((res) => {
            inFlightPrefetchKeysRef.current.delete(fetchKey);
            if (res.klines && res.klines.length >= 40) {
              klineStoreRef.current.set(key, res.klines);
              klineStoreRef.current.set(safeKey, res.klines);
              klineMultiTfStore.saveKlines(symbol, tf, res.klines);
              evaluateKlinesRef.current(symbol, tf, res.klines, 0);
            }
          }).catch(() => {
            inFlightPrefetchKeysRef.current.delete(fetchKey);
          });
        }
        return;
      }

      const updated = [...currentKlines];
      const lastIdx = updated.length - 1;
      const last = updated[lastIdx];

      if (last && last.time === time) {
        if (tf === '10m' && update.isPartialSecondHalf) {
          // 【中途启动兜底】：软件在 10m 窗口后半段才启动，尚无前半根 5m 快照
          // 保留本地已有 REST 10m K 线的开盘价与极值，仅更新 close 和新极值，待下一个完整 10m 窗口起完全由双 5m 精确合成
          updated[lastIdx] = {
            time,
            open: last.open > 0 ? last.open : open,
            high: Math.max(last.high, high),
            low: last.low > 0 ? Math.min(last.low, low) : low,
            close,
            volume: Math.max(last.volume, volume),
          };
        } else {
          updated[lastIdx] = { time, open, high, low, close, volume };
        }
      } else if (last && time > last.time) {
        updated.push({ time, open, high, low, close, volume });
        // 🔒 [保留最多最新 300 根基线]: 保持最新 300 根环形队列
        if (updated.length > 300) {
          updated.shift();
        }
      }

      const latestMergedBar = updated[updated.length - 1] || { time, open, high, low, close, volume };
      klineStoreRef.current.set(key, updated);
      klineStoreRef.current.set(safeKey, updated);
      klineMultiTfStore.updateRealtimeKline(symbol, tf, latestMergedBar, update.isFinal);

      // 🛡️ [内存卫兵]: 按活跃币种与所选周期数动态设定缓存上限，避免多周期缓存频繁驱逐引发重复拉取
      const maxStoreEntries = Math.min(
        2400,
        Math.max(1200, candidatesRef.current.length * Math.max(2, activeTfs.length) * 2 + 200)
      );
      if (klineStoreRef.current.size > maxStoreEntries) {
        const activeSyms = new Set(candidatesRef.current.map(c => normalizeSymbol(c.symbol)));
        for (const k of klineStoreRef.current.keys()) {
          const sepIdx = k.lastIndexOf('-');
          const sym = sepIdx > 0 ? k.slice(0, sepIdx) : k;
          if (sym && !activeSyms.has(normalizeSymbol(sym))) {
            klineStoreRef.current.delete(k);
          }
        }
      }

      // ⚡ [WebSocket 计算高频防抖节流]: 同一币种同一周期 250ms 内只重新评估一次（收盘帧直接放行），避免密集计算把主线程打满
      const now = Date.now();
      const lastEval = lastWsEvalTimeMap.get(key) || 0;
      if (update.isFinal || now - lastEval >= 250) {
        lastWsEvalTimeMap.set(key, now);
        evaluateKlinesRef.current(symbol, tf, updated, 0);
      }
    });

    return () => {
      unsubscribe();
    };
  }, [candidatesSymbolsKey, list2SymbolsKey, timeframesKey]);

  // --- CORE: Scan Logic (Direct Fetching for Cold-Start / Polling) ---
  const processSymbol = async (
    symbol: string,
    tf: string,
    signal?: AbortSignal,
    isRetry: boolean = false,
    isPrefetch: boolean = false,
  ): Promise<{ ok: boolean; skipped?: boolean; errorReason?: string; isRateLimited?: boolean; isInvalidSymbol?: boolean }> => {
    if (configRef.current.isStopped) return { ok: false, skipped: true };
    const normSym = normalizeSymbol(symbol);
    const candidateItem = candidatesRef.current.find(
      (c) => normalizeSymbol(c.symbol) === normSym,
    );
    const safeSym = formatToBinanceSymbol(symbol);
    const existingItem =
      cacheRef.current.get(`${normSym}-FULL`) ||
      cacheRef.current.get(`${safeSym}-FULL`) ||
      cacheRef.current.get(`${symbol}-FULL`);
    const item = candidateItem || existingItem;
    if (!item) return { ok: false, skipped: true };

    const now = Date.now();
    const fetchKey = `${normSym}-${tf}`;
    const lastFetch = symbolTfLastFetchRef.current.get(fetchKey) || 0;
    const minFetchInterval = (candidatesRef.current || []).length <= 3 ? 500 : 1500;
    if (!isRetry && !isPrefetch && now - lastFetch < minFetchInterval) {
      return { ok: true, skipped: true };
    }
    symbolTfLastFetchRef.current.set(fetchKey, now);
    if (isRetry) {
      scanStatsRef.current.retried += 1;
    }

    try {
      const fetchRes = await fetchKlinesForTf(safeSym, tf, 300, signal);
      const klines = fetchRes.klines;
      const latency = fetchRes.latency;

      if (klines && klines.length > 0) {
        klineStoreRef.current.set(`${normSym}-${tf}`, klines);
        klineStoreRef.current.set(`${safeSym}-${tf}`, klines);
        if (klineStoreRef.current.size > 1200) {
          const activeSyms = new Set(candidatesRef.current.map(c => normalizeSymbol(c.symbol)));
          for (const k of klineStoreRef.current.keys()) {
            const sepIdx = k.lastIndexOf('-');
            const sym = sepIdx > 0 ? k.slice(0, sepIdx) : k;
            if (sym && !activeSyms.has(normalizeSymbol(sym))) {
              klineStoreRef.current.delete(k);
            }
            if (klineStoreRef.current.size <= 1000) break;
          }
          // 若活跃集合本身仍超硬上限 1800，按插入顺序剔除最早项
          if (klineStoreRef.current.size > 1800) {
            for (const k of klineStoreRef.current.keys()) {
              klineStoreRef.current.delete(k);
              if (klineStoreRef.current.size <= 1500) break;
            }
          }
        }
        klineMultiTfStore.saveKlines(symbol, tf, klines);
        scanStatsRef.current.ok += 1;
        scanStatsRef.current.perTfOk[tf] = (scanStatsRef.current.perTfOk[tf] || 0) + 1;
        triggerScanStatsSync();
        evaluateKlines(symbol, tf, klines, latency, fetchRes.errorReason);
        return { ok: true };
      }

      const reason = fetchRes.errorReason || '【空数据】K线未返回数据';
      const isRateLimited = reason.includes('429') || reason.includes('限流');
      const isInvalidSymbol = reason.includes('400') || reason.includes('无效币种');
      scanStatsRef.current.failed += 1;
      scanStatsRef.current.perTfFailed[tf] = (scanStatsRef.current.perTfFailed[tf] || 0) + 1;
      scanStatsRef.current.lastError = reason;
      scanStatsRef.current.lastErrorTf = tf;
      scanStatsRef.current.lastErrorSymbol = symbol;
      scanStatsRef.current.lastErrorAt = Date.now();
      triggerScanStatsSync();
      evaluateKlines(symbol, tf, klines, latency, reason);
      return { ok: false, errorReason: reason, isRateLimited, isInvalidSymbol };
    } catch (e: any) {
      const reason = `【网络异常】${e?.message || '未知错误'}`;
      console.warn(`[Rolling] Skip ${symbol} ${tf}:`, e?.message);
      scanStatsRef.current.failed += 1;
      scanStatsRef.current.perTfFailed[tf] = (scanStatsRef.current.perTfFailed[tf] || 0) + 1;
      scanStatsRef.current.lastError = reason;
      scanStatsRef.current.lastErrorTf = tf;
      scanStatsRef.current.lastErrorSymbol = symbol;
      scanStatsRef.current.lastErrorAt = Date.now();
      triggerScanStatsSync();
      return { ok: false, errorReason: reason };
    }
  };

  // ⚡ [Instant Prefetch 瞬时高并发保底预热流水线]: 
  // 当列表1产生候选币时，采用小周期优先 + 差量去重并发预热，绝不粗暴中断已在进行的任务
  const prefetchCandidates = useCallback(async (currentCandidates: ScannerItem[]) => {
    if (!currentCandidates || currentCandidates.length === 0 || configRef.current.isStopped) return;

    const activeTfs = (configRef.current.timeframes || []).filter((tf) => ALL_ORDERED_TIMEFRAMES.includes(tf));
    if (activeTfs.length === 0) return;

    // 按小周期优先排序（1m, 3m, 5m, 10m, 15m, 30m 优先预热完成）
    const PRIORITY_ORDER = ['1m', '3m', '5m', '10m', '15m', '30m', '1h', '2h', '4h', '8h', '1d', '3d'];
    const sortedTfs = [...activeTfs].sort((a, b) => {
      const idxA = PRIORITY_ORDER.indexOf(a);
      const idxB = PRIORITY_ORDER.indexOf(b);
      return (idxA !== -1 ? idxA : 99) - (idxB !== -1 ? idxB : 99);
    });

    const minPrefetchLen = configRef.current?.checkEma80Conflict ? 80 : 50;
    const tasks: { symbol: string; tf: string }[] = [];
    for (const item of currentCandidates) {
      if (!item || !item.symbol) continue;
      const normSym = normalizeSymbol(item.symbol);
      const safeSym = formatToBinanceSymbol(item.symbol);
      for (const tf of sortedTfs) {
        const key = `${normSym}-${tf}`;
        const safeKey = `${safeSym}-${tf}`;
        const existing = klineStoreRef.current.get(key) || klineStoreRef.current.get(safeKey);
        if (!existing || existing.length < minPrefetchLen) {
          if (!inFlightPrefetchKeysRef.current.has(key)) {
            tasks.push({ symbol: item.symbol, tf });
          }
        }
      }
    }

    if (tasks.length === 0) return;

    // 🚀 6 协程高并发差量预热，配合 50ms 防抖节流，并针对瞬时失败任务执行 1 轮低并发安全补拉
    const CONCURRENCY = 6;
    let taskIdx = 0;
    const failedTasks: { symbol: string; tf: string }[] = [];

    const worker = async () => {
      while (taskIdx < tasks.length) {
        const currentTask = tasks[taskIdx++];
        if (!currentTask || configRef.current.isStopped) break;
        const taskKey = `${normalizeSymbol(currentTask.symbol)}-${currentTask.tf}`;
        inFlightPrefetchKeysRef.current.add(taskKey);
        try {
          const res = await processSymbol(currentTask.symbol, currentTask.tf, undefined, false, true);
          if (!res.ok && !res.skipped && !res.isRateLimited && !res.isInvalidSymbol) {
            failedTasks.push(currentTask);
          }
          await delay(50); // 50ms 间隔并发节流，彻底杜绝币安 REST 429 权重超标
        } catch (_) {
          failedTasks.push(currentTask);
        } finally {
          inFlightPrefetchKeysRef.current.delete(taskKey);
        }
      }
    };

    const pool = Array.from({ length: Math.min(CONCURRENCY, tasks.length) }, () => worker());
    await Promise.all(pool);

    // 针对冷启动瞬时超时/异常的单币周期执行 1 次温和补拉（限流或无效币种不重试）
    if (failedTasks.length > 0 && !configRef.current.isStopped) {
      let retryIdx = 0;
      const retryWorker = async () => {
        while (retryIdx < failedTasks.length) {
          const retryTask = failedTasks[retryIdx++];
          if (!retryTask || configRef.current.isStopped) break;
          const taskKey = `${normalizeSymbol(retryTask.symbol)}-${retryTask.tf}`;
          if (inFlightPrefetchKeysRef.current.has(taskKey)) continue;
          inFlightPrefetchKeysRef.current.add(taskKey);
          try {
            await delay(300);
            await processSymbol(retryTask.symbol, retryTask.tf, undefined, true, true);
          } catch (_) {
          } finally {
            inFlightPrefetchKeysRef.current.delete(taskKey);
          }
        }
      };
      const retryPool = Array.from({ length: Math.min(2, failedTasks.length) }, () => retryWorker());
      await Promise.all(retryPool);
    }
  }, []);

  // ⚡ [Instant Prefetch Trigger]: 当初筛列表更新或新勾选目标周期时，高并发立即差量预热缺失周期
  const prevCandidatePulseRef = useRef<string>("");
  useEffect(() => {
    const tfsKey = [...(config.timeframes || [])].sort().join(",");
    const symbolsKey = (candidates || []).map((c) => c.symbol).join(",");
    const pulse = `${tfsKey}::${symbolsKey}`;
    if (pulse !== prevCandidatePulseRef.current && candidates && candidates.length > 0) {
      prevCandidatePulseRef.current = pulse;
      prefetchCandidates(candidates);
    }
  }, [candidates, config.timeframes, prefetchCandidates]);

  // --- 🔒 [GLOBAL SINGLE-SECOND PRIORITY TOKEN BUCKET SCHEDULER] ---
  // 全局唯一单秒调度器：严格按照 1 秒 1 个币的物理节奏发包，彻底杜绝 IP 封控与带宽争抢。
  // 多周期调度规则：
  // 1. 小周期（15s, 30s, 1m, 3m, 5m）走得快，优先扫描。
  // 2. 防饿死保护（Anti-Starvation）：每连续调度 2 次小周期任务，若有大周期（15m, 30m, 1h, 2h, 4h, 8h, 1d）排队，强制插入 1 次大周期扫描，确保大周期稳步前进。
  // 3. 单币请求设 1.8s 极速超时保护，超时或失败最多重试 1 次即自动跳过，永不阻塞调度节拍！
  const tfCoinPointersRef = useRef<Record<string, number>>({});
  const smallTfRoundIndexRef = useRef<number>(0);
  const bigTfRoundIndexRef = useRef<number>(0);
  const smallTfStreakRef = useRef<number>(0);

  useEffect(() => {
    let isRunning = true;

    const runGlobalScheduler = async () => {
      const SMALL_TFS = ['1m', '3m', '5m', '10m'];
      const BIG_TFS = ['15m', '30m', '1h', '2h', '4h', '8h', '1d', '3d'];

      while (isRunning) {
        try {
          if (configRef.current.isStopped) {
            if (statusRef.current !== 'IDLE') setStatus('IDLE');
            setScanText('已停止运行');
            await delay(1000);
            continue;
          }

          const activeTfs = (config.timeframes || []).filter((tf) => ALL_ORDERED_TIMEFRAMES.includes(tf));
          const candidates = sortedCandidatesRef.current || [];

          if (activeTfs.length === 0 || candidates.length === 0) {
            await delay(1000);
            continue;
          }

          const activeSmall = activeTfs.filter((tf) => SMALL_TFS.includes(tf));
          const activeBig = activeTfs.filter((tf) => BIG_TFS.includes(tf));

          let selectedTf: string | null = null;

          if (activeSmall.length > 0 && activeBig.length === 0) {
            // 仅开启小周期
            const sIdx = smallTfRoundIndexRef.current % activeSmall.length;
            selectedTf = activeSmall[sIdx];
            smallTfRoundIndexRef.current = (sIdx + 1) % activeSmall.length;
          } else if (activeSmall.length === 0 && activeBig.length > 0) {
            // 仅开启大周期
            const bIdx = bigTfRoundIndexRef.current % activeBig.length;
            selectedTf = activeBig[bIdx];
            bigTfRoundIndexRef.current = (bIdx + 1) % activeBig.length;
          } else if (activeSmall.length > 0 && activeBig.length > 0) {
            // 动态防饿死轮转：当开启的大周期数量多于小周期时切换为 1:1，确保各周期均稳步推进；否则维持 2:1 小周期优先
            const maxSmallStreak = activeBig.length > activeSmall.length ? 1 : 2;
            if (smallTfStreakRef.current < maxSmallStreak) {
              const sIdx = smallTfRoundIndexRef.current % activeSmall.length;
              selectedTf = activeSmall[sIdx];
              smallTfRoundIndexRef.current = (sIdx + 1) % activeSmall.length;
              smallTfStreakRef.current += 1;
            } else {
              // 防饿死：插入 1 次大周期排队的币
              const bIdx = bigTfRoundIndexRef.current % activeBig.length;
              selectedTf = activeBig[bIdx];
              bigTfRoundIndexRef.current = (bIdx + 1) % activeBig.length;
              smallTfStreakRef.current = 0;
            }
          }

          if (!selectedTf) {
            await delay(1000);
            continue;
          }

          // 每次调度并发处理 3 个币，兼顾极致时效与平稳网络节拍
          const BATCH_SIZE = Math.min(3, candidates.length);
          const batchTargets: { target: ScannerItem; tf: string }[] = [];
          
          for (let b = 0; b < BATCH_SIZE; b++) {
            const curPtr = (tfCoinPointersRef.current[selectedTf] || 0) % candidates.length;
            const target = candidates[curPtr];
            tfCoinPointersRef.current[selectedTf] = (curPtr + 1) % candidates.length;
            if (target && target.symbol) {
              batchTargets.push({ target, tf: selectedTf });
            }
          }

          // ⚡ [VIP 极速优先通道]: 优先调度处于【EMA10穿EMA30折叠等待蓄势区】的预警币种，绝不等待大周期排队！
          if (preWaitVipSetRef.current.size > 0) {
            const vipEntries = Array.from(preWaitVipSetRef.current.values());
            // 每次提取 1 个预警币插入本次扫描并发通道，实现毫秒级定向盯盘
            const vipEntry = vipEntries[Math.floor(Math.random() * vipEntries.length)];
            if (vipEntry) {
              const matchedCand = candidates.find(c => normalizeSymbol(c.symbol) === normalizeSymbol(vipEntry.symbol));
              if (matchedCand) {
                // 确保不重复添加
                const alreadyInBatch = batchTargets.some(b => normalizeSymbol(b.target.symbol) === normalizeSymbol(vipEntry.symbol) && b.tf === vipEntry.tf);
                if (!alreadyInBatch) {
                  batchTargets.unshift({ target: matchedCand, tf: vipEntry.tf });
                }
              }
            }
          }

          const slotStartTime = Date.now();

          await Promise.all(
            batchTargets.map(async ({ target, tf }) => {
              const normSym = normalizeSymbol(target.symbol);
              const isStillCandidate = (candidatesRef.current || []).some(
                (c) => normalizeSymbol(c.symbol) === normSym
              );
              if (!isStillCandidate) return;

              startScanTf(tf, target.symbol);
              const ac = new AbortController();
              const timerId = setTimeout(() => ac.abort(), 6000);
              try {
                const res = await processSymbol(target.symbol, tf, ac.signal, false);
                // 仅对瞬时拉取失败/超时/合成失败执行 1 次安全重试（限流 429 与无效币种 400 直接跳过，杜绝雪崩）
                if (!res.ok && !res.skipped && !res.isRateLimited && !res.isInvalidSymbol && !configRef.current.isStopped) {
                  await delay(250);
                  const retryAc = new AbortController();
                  const retryTimerId = setTimeout(() => retryAc.abort(), 4500);
                  try {
                    await processSymbol(target.symbol, tf, retryAc.signal, true);
                  } catch (_) {
                    // 快速熔断跳过，永不阻塞全局节拍
                  } finally {
                    clearTimeout(retryTimerId);
                  }
                }
              } catch (err) {
                if (!configRef.current.isStopped) {
                  await delay(250);
                  const retryAc = new AbortController();
                  const retryTimerId = setTimeout(() => retryAc.abort(), 4500);
                  try {
                    await processSymbol(target.symbol, tf, retryAc.signal, true);
                  } catch (_) {
                    // 快速熔断跳过，永不阻塞全局节拍
                  } finally {
                    clearTimeout(retryTimerId);
                  }
                }
              } finally {
                clearTimeout(timerId);
                endScanTf(tf);
              }
            })
          );

          const elapsed = Date.now() - slotStartTime;
          // 保持每批次 250ms~300ms 快速平滑滚动节拍
          const remainingDelay = Math.max(50, 300 - elapsed);
          await delay(remainingDelay);
        } catch (schedulerErr) {
          console.error('[List2 Scheduler Watchdog] Error in runGlobalScheduler:', schedulerErr);
          await delay(1000);
        }
      }
    };

    runGlobalScheduler();

    return () => {
      isRunning = false;
      setActiveScanTfs(new Set());
    };
  }, [config.timeframes, startScanTf, endScanTf, strategyId]);

  // 状态轮询更新 UI
  useEffect(() => {
    const selectedId = typeof window !== 'undefined' ? localStorage.getItem('SCANNER_SELECTED_STRATEGY_ID') : '';
    const isBg = strategyId && selectedId ? strategyId !== selectedId : false;
    const intervalMs = isBg ? 15000 : 3000;

    const timer = setInterval(() => {
      scheduleUpdate();
    }, intervalMs);
    return () => clearInterval(timer);
  }, [scheduleUpdate, strategyId]);

  // --- HEARTBEAT & COUNTDOWNS ---
  useEffect(() => {
    const selectedId = typeof window !== 'undefined' ? localStorage.getItem('SCANNER_SELECTED_STRATEGY_ID') : '';
    const isBg = strategyId && selectedId ? strategyId !== selectedId : false;
    if (isBg) return;

    const timer = setInterval(() => {
      const now = Date.now();
      const newCountdowns: Record<string, string> = {};

      configRef.current.timeframes.forEach((tf) => {
        const tfMinutes = getTfMinutes(tf);
        if (tfMinutes === 0) return;
        const intervalMs = tfMinutes * 60 * 1000;

        const nextClose = Math.ceil(now / intervalMs) * intervalMs;
        const diff = nextClose - now;

        if (diff > 0) {
          const m = Math.floor(diff / 60000)
            .toString()
            .padStart(2, "0");
          const s = Math.floor((diff % 60000) / 1000)
            .toString()
            .padStart(2, "0");
          newCountdowns[tf] = `${m}:${s}`;
        } else {
          newCountdowns[tf] = "SCAN";
        }
      });

      setCountdowns(prev => {
        if (JSON.stringify(prev) === JSON.stringify(newCountdowns)) return prev;
        return newCountdowns;
      });
    }, 1000);

    return () => clearInterval(timer);
  }, [strategyId]);

  // 🔍 [按需触发单币漏扫全链路 5 层精准诊断器]: 平时扫描主循环零开销，仅在用户点击「立即诊断」或控制台调用时运行
  const diagnoseSingleSymbol = useCallback(
    async (rawInputSymbol: string, targetTf: string): Promise<{ reportText: string; summaryPass: boolean }> => {
      const cleanInput = (rawInputSymbol || "").trim().toUpperCase().replace(/\s+/g, "");
      if (!cleanInput) {
        return { reportText: "⚠️ 请输入有效的币种名称（例如：SOL 或 SOLUSDT）", summaryPass: false };
      }
      const normSym = normalizeSymbol(cleanInput);
      const safeSym = formatToBinanceSymbol(normSym);
      const tf = (targetTf || "15m").trim();
      const cfg = configRef.current;
      const now = Date.now();
      const fmtTime = (ms: number) => {
        if (!ms || isNaN(ms)) return "N/A";
        const d = new Date(ms);
        return `${d.toLocaleDateString()} ${d.toLocaleTimeString()}`;
      };
      const fmtNum = (n: number | null | undefined, digits = 6) =>
        n === null || n === undefined || isNaN(n) ? "NaN" : Number(n).toFixed(digits);

      const lines: string[] = [];
      lines.push(`====================================================`);
      lines.push(`🔍 【列表1 → 列表2 单币漏扫全链路精准诊断报告】`);
      lines.push(`诊断目标: ${safeSym} | 周期: ${tf} | 诊断时间: ${fmtTime(now)}`);
      lines.push(`策略ID: ${strategyId || "默认主策略"}`);
      lines.push(`====================================================\n`);

      // ① 【列表1交接层】
      lines.push(`① 【列表1交接层】`);
      const inCandidatesRef = (candidatesRef.current || []).find(
        (c) => normalizeSymbol(c.symbol) === normSym
      );
      const candIndex = (candidatesRef.current || []).findIndex(
        (c) => normalizeSymbol(c.symbol) === normSym
      );

      const snapshotsMap = typeof window !== "undefined" ? (window as any).__SAVIOR_LIST1_SNAPSHOTS__ : undefined;
      const snap =
        snapshotsMap?.[strategyId || ""] ||
        snapshotsMap?.["default"] ||
        (snapshotsMap ? Object.values(snapshotsMap)[0] : null);

      if (inCandidatesRef) {
        lines.push(`  ✅ [已进入列表2扫描队列]: 存在于 candidatesRef 中 (当前排第 #${candIndex + 1} 位 / 共 ${candidatesRef.current.length} 个候选币)`);
      } else {
        lines.push(`  ❌ [未进入列表2扫描队列]: 当前不在传给列表2的 candidatesRef (共 ${candidatesRef.current.length} 个币) 中！`);
      }

      if (snap) {
        const inRaw = (snap.rawList1 || []).find((c: any) => normalizeSymbol(c.symbol) === normSym);
        const inFiltered = (snap.filteredList || []).find((c: any) => normalizeSymbol(c.symbol) === normSym);
        const inPreTopN = (snap.preTopNCandidates || []).find((c: any) => normalizeSymbol(c.symbol) === normSym);
        const inPushed = (snap.pushedCandidates || []).find((c: any) => normalizeSymbol(c.symbol) === normSym);
        const pCfg = snap.pushConfig || {};

        lines.push(`  - 列表1原始底池 (list1): ${inRaw ? `✅ 存在 (价格: ${inRaw.price}, 24H涨跌: ${inRaw.change}%, 24H额: ${Number(inRaw.volume24h || inRaw.volume || 0).toFixed(0)}U)` : "❌ 不在列表1原始扫描池中（被列表1 24H成交额/8点成交额/涨跌幅/黑名单初筛拦截）"}`);
        if (inRaw && !inFiltered) {
          lines.push(`  - 列表1展示池 (filteredList): ❌ 在原始池中，但被列表1视图过滤或自定义币种勾选拦截`);
        } else if (inFiltered && !inPreTopN) {
          const activeGates: string[] = [];
          if (pCfg.enableChg24h) activeGates.push(`24H涨跌幅>=${pCfg.minChg24h}%`);
          if (pCfg.enableChg8am) activeGates.push(`8AM涨跌幅>=${pCfg.minChg8am}%`);
          if (pCfg.enableVol24h) activeGates.push(`24H成交额>=${pCfg.minVol24h}万`);
          if (pCfg.enableVol8am) activeGates.push(`8AM成交额>=${pCfg.minVol8am}万`);
          if (pCfg.enableBounce8am) activeGates.push(`8AM反弹/回撤>=${pCfg.minBounce8am}%`);
          if (pCfg.enableBounce24h) activeGates.push(`24H反弹/回撤>=${pCfg.minBounce24h}%`);
          lines.push(`  - 列表2推送门禁拦截: ❌ 已被列表1的【推送列表2附加门禁】过滤拦截！当前开启的门禁: [${activeGates.join(", ") || "方向/直通门槛"}]`);
        } else if (inPreTopN && !inPushed) {
          lines.push(`  - TopN 截断拦截: ❌ 已通过推送门禁，但被【TopN 截断 (仅推送前 ${pCfg.topNCount || 10} 名，按 ${pCfg.sortBy || "默认"} 排序)】截断在名额之外！`);
        }
      } else {
        lines.push(`  - 列表1快照状态: 暂无列表1推送快照记录`);
      }

      const isTfSelected = (cfg.timeframes || []).includes(tf);
      lines.push(`  - 周期勾选状态: ${isTfSelected ? `✅ 周期 [${tf}] 已在列表2中开启` : `❌ 周期 [${tf}] 未在列表2顶部勾选开启（已选: ${(cfg.timeframes || []).join(", ")}）`}\n`);

      // ② 【K线新鲜度层】
      lines.push(`② 【K线新鲜度层】`);
      const wsRingKlines = klineStoreRef.current.get(`${normSym}-${tf}`) || klineStoreRef.current.get(`${safeSym}-${tf}`);
      const multiBusKlines = klineMultiTfStore.getKlinesSync(safeSym, tf, 20);
      const shortlistBusKlines = klineDailyStore.getShortlistKlineSync(safeSym, tf, 20);

      let dataSource = "REST 实时拉取";
      if (wsRingKlines && wsRingKlines.length >= 40) {
        dataSource = "WebSocket 实时内存环形缓存 (klineStoreRef)";
      } else if (multiBusKlines && multiBusKlines.length >= 40) {
        dataSource = "中央多周期内存总线 (klineMultiTfStore)";
      } else if (shortlistBusKlines && shortlistBusKlines.length >= 40) {
        dataSource = "初筛基线缓存总线 (klineDailyStore)";
      }

      const fetchRes = await fetchKlinesForTf(safeSym, tf, 300);
      const klines = fetchRes.klines || [];
      if (fetchRes.latency > 0) {
        dataSource = `REST API 实时重拉 (耗时 ${fetchRes.latency}ms)`;
      }

      lines.push(`  - 数据来源: ${dataSource}`);
      lines.push(`  - K线总根数: ${klines.length} 根 ${fetchRes.errorReason ? `(异常信息: ${fetchRes.errorReason})` : ""}`);

      if (klines.length < 40) {
        lines.push(`  ❌ K线数量不足 40 根，无法计算 EMA10/20/30/40！`);
        const finalReport = lines.join("\n");
        console.log(finalReport);
        return { reportText: finalReport, summaryPass: false };
      }

      const idx = klines.length - 1;
      const barLag0 = klines[idx];
      const barLag1 = klines[idx - 1];
      const tfMinutes = getTfMinutes(tf);
      const tfMs = (tfMinutes > 0 ? tfMinutes : 15) * 60 * 1000;
      const diffLag0Sec = ((now - barLag0.time) / 1000).toFixed(1);
      const diffLag1Sec = ((now - barLag1.time) / 1000).toFixed(1);
      const isLag0Fresh = now < barLag0.time + tfMs + 2000;

      lines.push(`  - 最新未收盘 K 线 (lag=0, idx=${idx}): 开盘时间 ${fmtTime(barLag0.time)} (距今 ${diffLag0Sec}秒 | ${isLag0Fresh ? "✅ 处于当前周期鲜活窗口内" : "⚠️ 已跨周期过期"})`);
      lines.push(`  - 上一根已收盘 K 线 (lag=1, idx=${idx - 1}): 开盘时间 ${fmtTime(barLag1.time)} | 收盘时间 ${fmtTime(barLag1.time + tfMs)} (距今 ${diffLag1Sec}秒)\n`);

      // ③ 【均线快照层】
      lines.push(`③ 【均线快照层】`);
      const closes = klines.map((k) => k.close);
      const highs = klines.map((k) => k.high);
      const lows = klines.map((k) => k.low);
      const opens = klines.map((k) => k.open);
      const volumes = klines.map((k) => k.volume);
      const times = klines.map((k) => k.time);

      const ema10Arr = getAlignedEMA(closes, 10);
      const ema20Arr = getAlignedEMA(closes, 20);
      const ema30Arr = getAlignedEMA(closes, 30);
      const ema40Arr = getAlignedEMA(closes, 40);
      const ema80Arr = getAlignedEMA(closes, 80);

      const printBarSnapshot = (label: string, bIdx: number) => {
        const b = klines[bIdx];
        const e10 = ema10Arr[bIdx];
        const e20 = ema20Arr[bIdx];
        const e30 = ema30Arr[bIdx];
        const e40 = ema40Arr[bIdx];
        const e80 = ema80Arr[bIdx];
        const range = b.high - b.low;
        const bodyRatio = range > 0 ? (Math.abs(b.close - b.open) / range) * 100 : 0;
        const amp = b.open > 0 ? (range / b.open) * 100 : 0;
        const candleDir = b.close > b.open ? "阳线(多)" : b.close < b.open ? "阴线(空)" : "十字平盘";
        const isBullAlign = e10 !== null && e20 !== null && e30 !== null && e40 !== null && e10 > e20 && e20 > e30 && e30 > e40;
        const isBearAlign = e10 !== null && e20 !== null && e30 !== null && e40 !== null && e10 < e20 && e20 < e30 && e30 < e40;
        lines.push(`  [${label} | 时间: ${fmtTime(b.time)} | ${candleDir}]`);
        lines.push(`    OHLC : O=${fmtNum(b.open)} | H=${fmtNum(b.high)} | L=${fmtNum(b.low)} | C=${fmtNum(b.close)} | Vol=${b.volume.toFixed(2)}`);
        lines.push(`    形态 : 实体占比=${bodyRatio.toFixed(1)}% | 振幅=${amp.toFixed(2)}% | 成交额≈${(b.volume * b.close).toFixed(0)} USDT`);
        lines.push(`    EMA  : EMA10=${fmtNum(e10)} | EMA20=${fmtNum(e20)} | EMA30=${fmtNum(e30)} | EMA40=${fmtNum(e40)} | EMA80=${fmtNum(e80)}`);
        lines.push(`    排列 : ${isBullAlign ? "📈 多头顺序发散 (10>20>30>40)" : isBearAlign ? "📉 空头顺序发散 (10<20<30<40)" : "〰️ 均线缠绕/未顺序发散"}`);
      };

      printBarSnapshot("上一根已收盘 K 线 (lag=1)", idx - 1);
      printBarSnapshot("当前最新未收盘 K 线 (lag=0)", idx);
      lines.push("");

      // ④ 【形态判定与过滤层】
      lines.push(`④ 【形态判定与过滤层】`);
      const reqCandle = cfg.requireCandleCross !== undefined ? cfg.requireCandleCross : (cfg.requireCrossing ?? true);
      const reqMa = cfg.requireMaCross ?? false;
      const reqAlign = cfg.requireAlignment ?? false;
      const logicMode = cfg.crossingDivergenceLogic || "AND";
      const lookbackBars = cfg.lookbackBars ?? 5;
      const retentionBars = cfg.newModeRetention ?? 9;

      const existingItem = cacheRef.current.get(`${normSym}-FULL`) || cacheRef.current.get(`${safeSym}-FULL`);
      const hasExistingSignal = existingItem?.groupedResults?.some((r) => r.tf === tf);
      const effectiveMaxLag = hasExistingSignal ? retentionBars : lookbackBars;

      const strictNorm = normalizeStrictRulesConfig(cfg, scanConfigRef.current);
      const effMinTurnoverDiag = getEffectiveMinTurnoverU(strictNorm, tf);
      const effAmpDiag = getEffectiveAmplitudeRange(strictNorm, tf);
      lines.push(`  - 当前生效规则组合: K线穿越=${reqCandle ? "开" : "关"} | 均线穿越=${reqMa ? "开" : "关"} | 均线发散=${reqAlign ? "开" : "关"} | 组合逻辑=${logicMode}`);
      lines.push(`  - 回溯/存续窗口: 初扫回溯=${lookbackBars}根 | 信号存续=${retentionBars}根 | 当前生效上限(effectiveMaxLag)=${effectiveMaxLag}根`);
      lines.push(`  - 严格过滤(strictFiltering): ${cfg.strictFiltering ? `开启 [场景=${STRICT_RULES_REGIME_LABELS[strictNorm.regimeMode]}] (振幅=${effAmpDiag.min}%~${effAmpDiag.max}%${strictNorm.autoScaleAmplitudeByTimeframe !== false ? '[自适应]' : ''}, 实体>=${strictNorm.minBodyPct}%, 回溯=${strictNorm.lookbackBars}K, 放量>=${strictNorm.volumeMultiplier}x, 周期额>=${effMinTurnoverDiag}U${strictNorm.autoScaleTurnoverByTimeframe !== false ? '[自适应]' : ''}, 1H OI=${strictNorm.oiChange1hThresholdPct}%, 费率=${strictNorm.fundingRateThresholdPct}%, 均线=${strictNorm.ema20FilterMode})` : "关闭"}`);

      // 逐根检视最近 lookback 窗口内的已收盘 K 线 (lag = 1 .. Math.min(retentionBars, 8))
      const inspectWindow = Math.min(Math.max(effectiveMaxLag, 5), 10);
      lines.push(`  - 最近 ${inspectWindow} 根已收盘 K 线 (lag=1..${inspectWindow}) 逐根闯关详情:`);

      for (let lag = 1; lag <= inspectWindow; lag++) {
        const cIdx = idx - lag;
        if (cIdx < 20) break;
        const b = klines[cIdx];
        const e10 = ema10Arr[cIdx]!;
        const e20 = ema20Arr[cIdx]!;
        const e30 = ema30Arr[cIdx]!;
        const e40 = ema40Arr[cIdx]!;
        if (e10 === null || e20 === null || e30 === null || e40 === null) continue;

        const maxE = Math.max(e10, e20, e30, e40);
        const minE = Math.min(e10, e20, e30, e40);
        const isCandleCrossAll = b.high >= maxE && b.low <= minE;
        const isBullDiv = e10 > e20 && e20 > e30 && e30 > e40;
        const isBearDiv = e10 < e20 && e20 < e30 && e30 < e40;
        const isBullBar = b.close > b.open;
        const isBearBar = b.close < b.open;

        const range = b.high - b.low;
        const bodyRatio = range > 0 ? (Math.abs(b.close - b.open) / range) * 100 : 0;
        const amp = b.open > 0 ? (range / b.open) * 100 : 0;

        // 计算 20 根均量与 3 根最大成交额
        let sumVol20 = 0;
        for (let v = cIdx - 20; v < cIdx; v++) sumVol20 += volumes[v] || 0;
        const avgVol20 = sumVol20 / 20;
        const volRatio = avgVol20 > 0 ? b.volume / avgVol20 : 1;

        const volWin = cfg.strictVolWindow ?? 3;
        let maxQuoteVol3 = 0;
        for (let w = Math.max(0, cIdx - volWin + 1); w <= cIdx; w++) {
          const qv = (volumes[w] || 0) * (closes[w] || 0);
          if (qv > maxQuoteVol3) maxQuoteVol3 = qv;
        }

        const strictFails: string[] = [];
        if (cfg.strictFiltering) {
          if (bodyRatio < (cfg.minBodyRatio ?? 60)) {
            strictFails.push(`实体占比不足(${bodyRatio.toFixed(1)}% < ${cfg.minBodyRatio ?? 60}%)`);
          }
          if (amp < effAmpDiag.min || amp > effAmpDiag.max) {
            strictFails.push(`振幅超界(${amp.toFixed(2)}% 不在 ${effAmpDiag.min}%~${effAmpDiag.max}%)`);
          }
          if (effMinTurnoverDiag > 0 && maxQuoteVol3 < effMinTurnoverDiag) {
            strictFails.push(`近${volWin}根最大成交额不足(${maxQuoteVol3.toFixed(0)}U < ${effMinTurnoverDiag}U)`);
          }
          if (volRatio < (cfg.volMultiplier ?? 1.0)) {
            strictFails.push(`单根量比(${volRatio.toFixed(2)}x < ${cfg.volMultiplier ?? 1.0}x，需依赖连续增量才可放行)`);
          }
        }

        let candleEma4RejectNote = '';
        if (reqCandle && isCandleCrossAll && (isBullBar || isBearBar)) {
          const barDir: 'LONG' | 'SHORT' = isBullBar ? 'LONG' : 'SHORT';
          const barEma4 = validateCandleCrossEma4Alignment({
            direction: barDir,
            ema10: e10,
            ema20: e20,
            ema30: e30,
            ema40: e40,
            klineCount: closes.length,
          });
          if (!barEma4.passed && barEma4.blockReason) {
            candleEma4RejectNote = ` | ⛔ ${barEma4.blockReason}`;
          }
        }

        lines.push(
          `    • [lag=${lag} | ${fmtTime(b.time)}]: ${isBullBar ? "阳" : isBearBar ? "阴" : "平"} | K穿四线=${isCandleCrossAll ? "✅是" : "否"} | 发散=${isBullDiv ? "✅多头发散" : isBearDiv ? "✅空头发散" : "否"} | 实体=${bodyRatio.toFixed(1)}% | 量比=${volRatio.toFixed(2)}x | 3K最大额=${maxQuoteVol3.toFixed(0)}U${strictFails.length > 0 ? ` | ⚠️ 严苛校验提示: ${strictFails.join("; ")}` : " | ✅ 严苛指标达标"}${candleEma4RejectNote}`
        );
      }

      // 调用正式引擎 analyzeList2Crossing 获取真实判定输出
      const diagExtras = {
        quoteVolumes: klines.map((k) => k.quoteVolume ?? 0),
        takerBuyBaseVolumes: klines.map((k) => k.takerBuyBaseVolume ?? -1),
        takerBuyQuoteVolumes: klines.map((k) => k.takerBuyQuoteVolume ?? -1),
      };
      const rawEngineResults = analyzeList2Crossing(
        safeSym,
        tf,
        closes,
        highs,
        lows,
        opens,
        volumes,
        times,
        cfg,
        effectiveMaxLag,
        scanConfigRef.current,
        diagExtras,
      );

      if (rawEngineResults.length > 0) {
        lines.push(`  ✅ [形态引擎 analyzeList2Crossing 判定通过]: 共捕获 ${rawEngineResults.length} 个有效信号:`);
        rawEngineResults.forEach((sig, sIdx) => {
          const sigTime = sig.crossingTimes && sig.crossingTimes.length > 0 ? Math.max(...sig.crossingTimes) : (sig.signalTime ?? 0);
          lines.push(
            `    #${sIdx + 1}: 方向=${sig.direction} | lag=${sig.lag}根 | 信号时间=${fmtTime(sigTime)} | K线穿越=${!!sig.isCandleCrossed} | 均线穿越=${!!sig.isMaCrossed} | 均线发散=${!!sig.isAligned} | 蚂蚁建仓=${!!sig.isAntAccumulation} | 折叠等待=${!!sig.isPreWaitEma30}`
          );
        });
      } else {
        // 如果放宽 strictFiltering 再测一次，精准定位是否被 strictFiltering 拦截
        const relaxedResults = cfg.strictFiltering
          ? analyzeList2Crossing(
              safeSym,
              tf,
              closes,
              highs,
              lows,
              opens,
              volumes,
              times,
              { ...cfg, strictFiltering: false, minBodyRatio: 0 },
              effectiveMaxLag,
              scanConfigRef.current,
              diagExtras,
            )
          : [];
        // 如果放宽 effectiveMaxLag 到 retentionBars 再测一次，精准定位是否被初扫回溯根数拦截
        const widerLagResults =
          effectiveMaxLag < retentionBars
            ? analyzeList2Crossing(safeSym, tf, closes, highs, lows, opens, volumes, times, cfg, retentionBars, scanConfigRef.current, diagExtras)
            : [];

        if (relaxedResults.length > 0) {
          lines.push(
            `  ❌ [形态已命中，但被 strictFiltering (严苛过滤) 拦截！]: 关闭 strictFiltering 后可命中 [${relaxedResults[0].direction} lag=${relaxedResults[0].lag}]。请对照上方 lag=${relaxedResults[0].lag} 的【实体占比 / 3K最大成交额 / 量比】实际值与阈值！`
          );
        } else if (widerLagResults.length > 0) {
          lines.push(
            `  ❌ [形态已命中，但被初扫回溯窗口 (lookbackBars=${lookbackBars}) 拦截！]: 信号发生在 lag=${widerLagResults[0].lag} 根前，大于初扫回溯上限 ${effectiveMaxLag} 根。`
          );
        } else {
          lines.push(
            `  ❌ [形态引擎未命中]: 在最近 ${effectiveMaxLag} 根已收盘 K 线内，未满足当前所选的【${[
              reqCandle ? "K线穿越" : "",
              reqMa ? "均线穿越" : "",
              reqAlign ? "均线发散" : "",
              cfg.requireAntAccumulation ? "蚂蚁建仓" : "",
            ]
              .filter(Boolean)
              .join(` ${logicMode} `)}】规则（注意：当前未收盘的 lag=0 实时 K 线需等收线成为 lag=1 后才参与正式信号确立）。`
          );
        }
      }
      lines.push("");

      // ⑤ 【后置锁定层】
      lines.push(`⑤ 【后置锁定层 (黑名单 / 偏离锁 / 寿命门禁)】`);
      if (rawEngineResults.length === 0) {
        lines.push(`  - 前置形态引擎未产出信号，无需进入后置锁定校验。`);
      } else {
        rawEngineResults.forEach((r) => {
          const sigT = r.crossingTimes && r.crossingTimes.length > 0 ? Math.max(...r.crossingTimes) : (r.signalTime ?? 0);
          const k1 = `${safeSym}-${r.tf}-${r.direction}`;
          const k2 = `${normSym}-${r.tf}-${r.direction}`;
          const tsKey1 = `${k1}-${sigT}`;
          const tsKey2 = `${k2}-${sigT}`;

          const isExpiredBlacklisted =
            sigT > 0 &&
            (expiredList2SignalCacheRef.current.has(tsKey1) ||
              expiredList2SignalCacheRef.current.has(tsKey2));
          const lockedT =
            overDeviatedLockRef.current.get(k2) ??
            overDeviatedLockRef.current.get(k1);
          const isOverDeviatedLocked = lockedT !== undefined && sigT > 0 && sigT <= lockedT;

          const rtLag = sigT > 0 && tfMinutes > 0 ? (now - sigT) / (tfMinutes * 60 * 1000) : (r.lag || 0);
          const effLag = Math.max(r.lag || 0, rtLag);
          const isRetentionExpired = effLag >= retentionBars;

          lines.push(`  - 信号 [${r.direction} | lag=${r.lag} | 时间=${fmtTime(sigT)}]:`);
          lines.push(`    • expiredList2SignalCacheRef (已淘汰信号缓存): ${isExpiredBlacklisted ? "❌ 已被标记为淘汰/消费" : "✅ 未拦截"}`);
          lines.push(`    • overDeviatedLockRef (突破偏离过大本轮锁): ${isOverDeviatedLocked ? `❌ 锁定中 (锁时间戳: ${fmtTime(lockedT!)})` : "✅ 未锁定"}`);
          lines.push(`    • effectiveLag 寿命核验: 实际折算滞后=${effLag.toFixed(2)}根 vs 存续上限=${retentionBars}根 -> ${isRetentionExpired ? "❌ 已超寿命上限" : "✅ 寿命有效"}`);
        });
      }

      const finalPass =
        !!inCandidatesRef &&
        isTfSelected &&
        rawEngineResults.length > 0;

      lines.push(`\n====================================================`);
      lines.push(`🏁 【最终诊断结论】: ${finalPass ? "✅ 该币种在该周期完全满足条件，已可正常入榜列表2！" : "❌ 该币种当前未能入榜列表2，具体拦截节点请查看上方 ❌ 标记项。"}`);
      lines.push(`====================================================`);

      const reportText = lines.join("\n");
      console.groupCollapsed(`[List2 漏扫诊断] ${safeSym} [${tf}]`);
      console.log(reportText);
      console.groupEnd();

      return { reportText, summaryPass: finalPass };
    },
    [strategyId]
  );

  // 兼容控制台 window.__WATCH_LIST2__ = { symbol: 'SOLUSDT', tf: '5m' } 快捷诊断调用
  useEffect(() => {
    if (typeof window !== "undefined") {
      (window as any).__DIAGNOSE_LIST2__ = diagnoseSingleSymbol;
      if ((window as any).__WATCH_LIST2__?.symbol) {
        const w = (window as any).__WATCH_LIST2__;
        diagnoseSingleSymbol(w.symbol, w.tf || "15m");
      }
    }
  }, [diagnoseSingleSymbol]);

  return {
    config,
    setConfig,
    list2,
    status,
    scanText,
    countdowns,
    tfCounts,
    activeScanTfs,
    scanningSymbols,
    lastScanTime,
    diagnostics,
    totalScanCount,
    scanStats,
    removeItem,
    clearItems,
    removeSignal,
    diagnoseSingleSymbol,
  };
};
