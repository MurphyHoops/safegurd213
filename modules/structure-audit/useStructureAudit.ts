// 🔒 LOCKED_MODULE: LIST 3 [结构深度审计 逻辑与状态管理 Hook]
// @LOCKED: 严格原子化单独锁定。未经用户明确的专属书面指令，严禁擅自修改、重构或变动任何功能与代码。

import { useState, useRef, useEffect, useCallback, useMemo } from "react";
import { usePersistedState } from "../../hooks/usePersistedState";
import {
  ScannerItem,
  List3Config,
  List3SignalResult,
  StructureScanStatus,
} from "../../components/Scanner/scannerTypes";
import { analyzeList3Structure, checkList3SignalPasses, getList3SignalRejectReason } from "../../services/rules/list3_structure";
import { checkEmaDivergence } from "../../services/indicators";
import { fetchWithFallback } from "../../services/apiService";
import { KLineSynthesizer } from "../../services/klineSynthesizer";
import { KLine } from "../../types";
import { saveState, saveStateDebounced } from "../../utils/persistence";
import { recordFlightActionThrottled } from "../../services/flightRecorder";
import { normalizeSymbol } from "../../services/symbolUtils";
import { priceRegistry } from "../../services/priceRegistry";
import { klineMultiTfStore } from "../../services/klineMultiTfStore";
import { klineDailyStore } from "../../services/klineDailyStore";
import { eventBus } from "../../core/EventBus";
import {
  mergeTriggerSources,
  resolveTriggerSourcesFromGroupedResult,
  resolveTriggerSourcesFromItem,
  resolveTriggerSourcesFromList3Result,
} from "../../services/triggerSourceUtils";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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

export const useStructureAudit = (
  candidates: ScannerItem[], // Input from List 2
  initialConfig: List3Config,
  realPrices: Record<string, number>,
  directMode: boolean = false,
  strategyId?: string,
) => {
  const suffix = strategyId ? `_${strategyId}` : "";
  const configKey = `SCANNER_LIST3_CONFIG${suffix}`;
  const cacheMapKey = `SCANNER_LIST3_CACHE_MAP${suffix}`;
  const expiredSignalsKey = `SCANNER_LIST3_EXPIRED_SIGNALS${suffix}`;

  // --- STATE ---
  const [config, setConfig] = usePersistedState<List3Config>(
    configKey,
    initialConfig,
  );

  const configKeyJson = useMemo(() => JSON.stringify(config || {}), [config]);

  // Ensure timeframes is sanitized & never empty, and obsolete 15s/30s are stripped
  useEffect(() => {
    const tfs = config.timeframes || [];
    if (tfs.length === 0 || tfs.includes("15s") || tfs.includes("30s")) {
      const sanitized = tfs.length === 0 
        ? ["1m", "3m", "5m", "10m", "15m", "30m", "1h", "2h", "4h", "8h", "1d", "3d"]
        : tfs.filter((tf) => tf !== "15s" && tf !== "30s");
      
      if (JSON.stringify(tfs) !== JSON.stringify(sanitized)) {
        setConfig((prev) => ({
          ...prev,
          timeframes: sanitized,
        }));
      }
    }
  }, [config.timeframes, setConfig]);

  const [list3, setList3] = useState<ScannerItem[]>(() => {
    try {
      const saved = localStorage.getItem(cacheMapKey);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) {
          const dedupedMap = new Map<string, ScannerItem>();
          parsed.forEach((item: any) => {
            const val = item.value;
            if (!val || !val.symbol) return;
            const norm = normalizeSymbol(val.symbol);
            if (!dedupedMap.has(norm)) {
              dedupedMap.set(norm, val);
            }
          });
          const allItems = Array.from(dedupedMap.values());
          allItems.sort(
            (a: any, b: any) =>
              (b.list3Results?.length || 0) - (a.list3Results?.length || 0),
          );
          return allItems;
        }
      }
    } catch (e) {}
    return [];
  });
  const [isScanning, setIsScanning] = useState(false);
  const [scanStatus, setScanStatus] = useState<StructureScanStatus | null>(
    null,
  );
  const [countdowns, setCountdowns] = useState<Record<string, string>>({});

  // --- REFS ---
  const cacheRef = useRef<Map<string, ScannerItem>>(
    new Map(
      (() => {
        try {
          const saved = localStorage.getItem(cacheMapKey);
          if (saved) {
            const parsed = JSON.parse(saved);
            if (Array.isArray(parsed)) {
              const dedupedMap = new Map<string, ScannerItem>();
              parsed.forEach((item: any) => {
                const val = item.value;
                if (!val || !val.symbol) return;
                const norm = normalizeSymbol(val.symbol);
                if (!dedupedMap.has(norm)) {
                  dedupedMap.set(norm, val);
                }
              });
              return Array.from(dedupedMap.entries());
            }
          }
        } catch (e) {}
        return [];
      })(),
    ),
  );
  const lastUpdateRef = useRef<string>("");
  const configRef = useRef(config);
  const candidatesRef = useRef(candidates);
  const isScanningRef = useRef(false);
  const pendingItemsRef = useRef<ScannerItem[]>([]);
  const lastCandleScanRef = useRef<Map<string, number>>(new Map());
  const prevConfigStrRef = useRef<string>("");
  const expiredSignalCacheRef = useRef<Set<string>>(
    new Set(
      (() => {
        try {
          const saved = localStorage.getItem(expiredSignalsKey);
          if (saved) {
            const parsed = JSON.parse(saved);
            if (Array.isArray(parsed)) {
              return parsed.filter((i) => typeof i === "string");
            }
          }
          return [];
        } catch (e) {
          return [];
        }
      })(),
    ),
  ); // Track permanently removed signals
  // 🔒 [突破偏离过大·本轮周期锁]: 记录下游列表4广播的偏离跑飞淘汰信号
  const overDeviatedLockRef = useRef<Map<string, number>>(new Map());
  const structureHashRef = useRef<Map<string, string>>(
    new Map(
      (() => {
        try {
          const saved = localStorage.getItem(cacheMapKey);
          if (saved) {
            const parsed = JSON.parse(saved);
            return Array.isArray(parsed)
              ? parsed.map((item: any) => {
                  const hash = item.value.groupedResults
                    ? item.value.groupedResults
                        .map(
                          (r: any) =>
                            `${r.tf}:${r.direction}:${r.crossingCount}`,
                        )
                        .join("|")
                    : "";
                  return [item.key, hash];
                })
              : [];
          }
        } catch (e) {}
        return [];
      })(),
    ),
  );

  // PERFORMANCE FIX: Use Ref for prices to prevent re-creating runAnalysisInternal on every tick
  const realPricesRef = useRef(realPrices);

  // EXTREMES CACHE: Cache 1h/1m historical extremes in memory to prevent hammering Binance REST endpoints
  const extremesCacheRef = useRef<Map<string, any>>(new Map());

  const updateList3FromCache = useCallback(() => {
    // 🔒 [STRICT DE-DUPLICATION]: 绝对保证列表3每个币种只保留唯一实例，同币种同周期绝不重复显示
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
        // 周期去重：确保单币种内同一个周期绝不重复存在
        if (item.list3Results && item.list3Results.length > 0) {
          const tfMap = new Map<string, List3SignalResult>();
          item.list3Results.forEach((r) => {
            const tfKey = `${r.tf}_${r.direction || 'LONG'}`;
            const cur = tfMap.get(tfKey);
            if (!cur || (r.structure?.lag || 0) <= (cur.structure?.lag || 0)) {
              tfMap.set(tfKey, r);
            }
          });
          item.list3Results = Array.from(tfMap.values());
        }
        dedupedItemsMap.set(norm, item);
      } else {
        // 重复币种检测：合并 list3Results 并按周期严格去重
        redundantKeysToDelete.push(k);
        const tfMap = new Map<string, List3SignalResult>();
        (existing.list3Results || []).forEach((r) => {
          tfMap.set(`${r.tf}_${r.direction || 'LONG'}`, r);
        });
        (item.list3Results || []).forEach((r) => {
          const tfKey = `${r.tf}_${r.direction || 'LONG'}`;
          const cur = tfMap.get(tfKey);
          if (!cur || (r.structure?.lag || 0) <= (cur.structure?.lag || 0)) {
            tfMap.set(tfKey, r);
          }
        });
        existing.list3Results = Array.from(tfMap.values());
      }
    });

    redundantKeysToDelete.forEach((k) => cacheRef.current.delete(k));

    const allItems: ScannerItem[] = Array.from(dedupedItemsMap.values());
    allItems.sort(
      (a, b) => (b.list3Results?.length || 0) - (a.list3Results?.length || 0),
    );

    // Lightweight fingerprint check without deep-serializing huge historyExtremes arrays
    const currentListStr = allItems
      .map((item) => {
        const resSig = (item.list3Results || [])
          .map((r) => `${r.tf}:${r.direction}:${r.latched ? 1 : 0}:${Math.floor(r.structure?.lag || 0)}:${(r.triggerSources || []).join('+')}`)
          .join(",");
        return `${item.symbol}=${item.price || 0}=${resSig}`;
      })
      .join("|");
    if (currentListStr !== lastUpdateRef.current) {
      setList3(allItems);
      lastUpdateRef.current = currentListStr;
    }

    // Async debounced persist to localStorage (prevents blocking UI thread with large JSON payloads)
    const cacheArray = Array.from(cacheRef.current.entries()).map(
      ([key, value]) => ({ key, value }),
    );
    saveStateDebounced(cacheMapKey, cacheArray, 2000, 200); // Cap list 3 cache
    saveStateDebounced(
      expiredSignalsKey,
      Array.from(expiredSignalCacheRef.current),
      2000,
      1000,
    ); // Cap expired
  }, [cacheMapKey, expiredSignalsKey]);

  useEffect(() => {
    const configStr = JSON.stringify(config);
    if (configStr === prevConfigStrRef.current) {
      return;
    }
    prevConfigStrRef.current = configStr;
    configRef.current = config;
    
    let changed = false;
    const curCandidates = candidatesRef.current || [];
    curCandidates.forEach((c) => {
      if (!c.symbol) return;
      const normSym = normalizeSymbol(c.symbol);
      const validGrouped = (c.groupedResults || []).filter(r => !r.isPendingGray);
      if (validGrouped.length === 0) return;

      const cached = cacheRef.current.get(normSym) || cacheRef.current.get(c.symbol);
      if (!cached) {
        // Deduplicate validGrouped by tf + direction
        const dedupedGrouped = new Map<string, any>();
        validGrouped.forEach((r) => {
          const key = `${r.tf}_${r.direction || 'LONG'}`;
          if (!dedupedGrouped.has(key)) {
            dedupedGrouped.set(key, r);
          }
        });

        const mappedResults = Array.from(dedupedGrouped.values()).map((r) => {
          const tfSources = resolveTriggerSourcesFromGroupedResult(r);
          const defaultStructure = {
            rsi: 50,
            bbw: 0.1,
            crossCount: 2,
            locationPct: 10,
            thrustValid: true,
            isStrictTrend: true,
            isColorValid: true,
            lag: r.lag || 0,
            signalTime: (r.crossingTimes && r.crossingTimes.length > 0) ? Math.max(...r.crossingTimes) : (r.signalTime ?? 0),
            signalPrice: c.price,
            signalHigh: r.kHigh ?? c.price,
            signalLow: r.kLow ?? c.price,
            ema10: c.emaDetails?.ema10 || c.price,
            ema20: c.emaDetails?.ema20 || c.price,
            ema30: c.emaDetails?.ema30 || c.price,
            ema40: c.emaDetails?.ema40 || c.price,
            ema80: c.emaDetails?.ema80 || c.price,
            ema80Intersections: 0,
            isPriorReverseFound: r.isPriorReverseFound ?? true,
            triggerSources: tfSources,
          };
          return {
            tf: r.tf,
            direction: r.direction || 'LONG',
            structure: defaultStructure,
            triggerSources: tfSources,
            latched: checkList3SignalPasses({ tf: r.tf, direction: r.direction || 'LONG', structure: defaultStructure }, config),
          };
        }).filter(r => {
          const k1 = `${c.symbol}-${r.tf}-${r.direction}`;
          const k2 = `${normSym}-${r.tf}-${r.direction}`;
          const lockedTime = overDeviatedLockRef.current.get(k2) ?? overDeviatedLockRef.current.get(k1);
          if (lockedTime !== undefined) {
            const sigT = r.structure?.signalTime || 0;
            if (sigT <= lockedTime) {
              return false; // 本轮同一信号被锁定，绝不重新放行
            } else {
              // EMA10 产生新一轮穿越，解除锁定
              overDeviatedLockRef.current.delete(k1);
              overDeviatedLockRef.current.delete(k2);
              expiredSignalCacheRef.current.delete(k1);
              expiredSignalCacheRef.current.delete(k2);
            }
          }
          return !expiredSignalCacheRef.current.has(k1) && 
                 !expiredSignalCacheRef.current.has(k2);
        });

        if (mappedResults.length > 0) {
          cacheRef.current.set(normSym, {
            ...c,
            triggerSources: mergeTriggerSources(c.triggerSources, ...mappedResults.map((mr) => mr.triggerSources)),
            list3Results: mappedResults,
          });
          changed = true;
        }
      }
    });

    // Re-evaluate latched status for all items currently in cache
    cacheRef.current.forEach((cachedItem) => {
      if (cachedItem.list3Results) {
        cachedItem.list3Results.forEach((r) => {
          const newPasses = checkList3SignalPasses(r, config, cachedItem.adjacentStrictTrends);
          if (r.latched !== newPasses) {
            r.latched = newPasses;
            changed = true;
          }
        });
      }
    });

    if (changed) {
      updateList3FromCache();
    }
  }, [configKeyJson, updateList3FromCache]);

  const candidatesKey = useMemo(() => (candidates || []).map(c => `${c.symbol}_${c.price || 0}`).join('|'), [candidates]);
  useEffect(() => {
    candidatesRef.current = candidates;
  }, [candidatesKey]);
  useEffect(() => {
    realPricesRef.current = realPrices;
  }, [realPrices]);

  const getStructureHash = (item: ScannerItem) => {
    if (!item.groupedResults) return "";
    // Include crossingLags to detect signal "aging" (e.g. from lag 0 to lag 1 on candle close)
    return item.groupedResults
      .map((r) => `${r.tf}:${r.direction}:${r.crossingLags?.join(",")}`)
      .join("|");
  };

  const processStructureForTf = (
    item: ScannerItem,
    tf: string,
    klines: KLine[],
    livePrice: number,
    historyExtremes?: any,
  ) => {
    const closes = klines.map((k: any) => k.close);
    const highs = klines.map((k: any) => k.high);
    const lows = klines.map((k: any) => k.low);
    const opens = klines.map((k: any) => k.open);
    const volumes = klines.map((k: any) => k.volume);

    let periodChange = 0;
    if (closes.length > 0)
      periodChange =
        ((closes[closes.length - 1] - closes[0]) / closes[0]) * 100;

    const resultsForTf = item
      .groupedResults!.filter((r) => r.tf === tf)
      .sort((a, b) => (b.lag || 0) - (a.lag || 0));

    for (const gr of resultsForTf) {
      const uniqueId = `${item.symbol}-${tf}-${gr.direction}`;
      if (expiredSignalCacheRef.current.has(uniqueId)) {
        continue;
      }

      const latestTime = (gr.crossingTimes && gr.crossingTimes.length > 0)
        ? Math.max(...gr.crossingTimes)
        : (gr.signalTime || (klines.length > 0 ? klines[klines.length - 1].time : Date.now()));

      // Re-map KLine back to Binance raw format for internal rule consumption if needed
      // (The rules often expectation raw array format [time, open, high, low, close, vol])
      const rawKlines = klines.map((k) => [
        k.time,
        k.open,
        k.high,
        k.low,
        k.close,
        k.volume,
      ]);

      const result3 = analyzeList3Structure(
        {
          symbol: item.symbol,
          tf,
          direction: gr.direction!,
          time: latestTime,
          price: livePrice,
          periodChange,
          isPriorReverseFound: gr.isPriorReverseFound,
        },
        closes,
        highs,
        lows,
        opens,
        volumes,
        configRef.current,
        rawKlines as any,
      );

      if (result3) {
        const normSym = normalizeSymbol(item.symbol);
        let cached: ScannerItem = cacheRef.current.get(normSym) || cacheRef.current.get(item.symbol) || {
          ...item,
          list3Results: [],
        };
        if (!cached.list3Results) cached.list3Results = [];

        const tfSources = resolveTriggerSourcesFromItem(item, result3.tf!, result3.direction!);
        const enrichedStructure = {
          ...result3.structure!,
          triggerSources: tfSources.length > 0 ? tfSources : result3.structure!.triggerSources,
        };

        const entry: List3SignalResult = {
          tf: result3.tf!,
          direction: result3.direction! as any,
          structure: enrichedStructure,
          triggerSources: enrichedStructure.triggerSources,
          lastCandleTime: klines.length > 0 ? klines[klines.length - 1].time : undefined,
        };

        const rejectReason = getList3SignalRejectReason(
          entry,
          configRef.current,
          cached.adjacentStrictTrends,
        );
        const passes = rejectReason === null;
        if (!passes && rejectReason) {
          entry.removalReason = rejectReason;
          cached.removalReason = rejectReason;
        }

        const idx = cached.list3Results.findIndex(
          (r) => r.tf === entry.tf && (r.direction || 'LONG') === (entry.direction || 'LONG'),
        );
        if (idx >= 0) {
          entry.latched = passes;
          if ((!entry.triggerSources || entry.triggerSources.length === 0) && cached.list3Results[idx].triggerSources) {
            entry.triggerSources = cached.list3Results[idx].triggerSources;
            entry.structure = { ...entry.structure, triggerSources: entry.triggerSources };
          }
          cached.list3Results[idx] = entry;
        } else {
          entry.latched = passes;
          cached.list3Results.push(entry);
        }

        cached.price = livePrice;
        cached.triggerSources = mergeTriggerSources(
          item.triggerSources,
          ...cached.list3Results.map((r) => resolveTriggerSourcesFromList3Result(r, cached)),
        );
        if (historyExtremes) cached.historyExtremes = historyExtremes;
        cacheRef.current.set(normSym, cached);
      }
    }

    if (configRef.current.enableMultiResonance) {
      const normSym = normalizeSymbol(item.symbol);
      const rawKlines = klines.map((k) => [
        k.time,
        k.open,
        k.high,
        k.low,
        k.close,
        k.volume,
      ]);
      let cached: ScannerItem = cacheRef.current.get(normSym) || cacheRef.current.get(item.symbol) || {
        ...item,
        list3Results: [],
      };
      if (!cached.adjacentStrictTrends) cached.adjacentStrictTrends = {};

      // Evaluate LONG trend for this tf
      const resultLong = analyzeList3Structure(
        {
          symbol: item.symbol,
          tf,
          direction: "LONG",
          time: klines[klines.length - 1].time,
          price: livePrice,
          periodChange,
        },
        closes,
        highs,
        lows,
        opens,
        volumes,
        configRef.current,
        rawKlines as any,
      );
      const divMode = checkEmaDivergence(closes, [10, 20, 30, 40]);
      if (divMode === "LONG" || resultLong?.structure?.isStrictTrend) {
        cached.adjacentStrictTrends[`${tf}-LONG`] = true;
      } else {
        cached.adjacentStrictTrends[`${tf}-LONG`] = false;
      }

      // Evaluate SHORT trend for this tf
      const resultShort = analyzeList3Structure(
        {
          symbol: item.symbol,
          tf,
          direction: "SHORT",
          time: klines[klines.length - 1].time,
          price: livePrice,
          periodChange,
        },
        closes,
        highs,
        lows,
        opens,
        volumes,
        configRef.current,
        rawKlines as any,
      );
      if (divMode === "SHORT" || resultShort?.structure?.isStrictTrend) {
        cached.adjacentStrictTrends[`${tf}-SHORT`] = true;
      } else {
        cached.adjacentStrictTrends[`${tf}-SHORT`] = false;
      }

      cacheRef.current.set(normSym, cached);
    }
  };

  // --- EFFECT: UI Countdowns ---
  useEffect(() => {
    const selectedId = typeof window !== 'undefined' ? localStorage.getItem('SCANNER_SELECTED_STRATEGY_ID') : '';
    const isBg = strategyId && selectedId ? strategyId !== selectedId : false;
    if (isBg) return;

    const ALL_TFS = ["1m", "3m", "5m", "10m", "15m", "30m", "1h", "2h", "4h", "8h", "1d", "3d"];
    const timer = setInterval(() => {
      const now = Date.now();
      const newCounts: Record<string, string> = {};
      ALL_TFS.forEach((tf) => {
        const tfMinutes = getTfMinutes(tf);
        if (tfMinutes > 0) {
          const intervalMs = tfMinutes * 60 * 1000;
          const nextClose = Math.ceil(now / intervalMs) * intervalMs;
          const diff = nextClose - now;
          newCounts[tf] =
            diff > 0
              ? `${Math.floor(diff / 60000)
                  .toString()
                  .padStart(2, "0")}:${Math.floor((diff % 60000) / 1000)
                  .toString()
                  .padStart(2, "0")}`
              : "00:00";
        }
      });
      setCountdowns(newCounts);
    }, 1000);
    return () => clearInterval(timer);
  }, [strategyId]);

  // --- PRIORITY DIRECT ANALYZER (No block, no batching, full parallel timeframe/item requests for zero latency) ---
  const runPriorityAnalysisInternal = useCallback(
    async (itemsToScan: ScannerItem[], triggerReason: string) => {
      if (itemsToScan.length === 0) return;

      const cfg = configRef.current;
      const areAllRulesOff = !cfg.strictTrend && !cfg.checkCandleColor && !cfg.enableAmplitudeAudit && (cfg.enableRsi === false) && !cfg.enableMultiResonance && !cfg.enableAdvancedFilter && !cfg.enablePriorReverseDivergence;
      if (areAllRulesOff) {
        return; // 限制规则未开启时绝对禁止后台执行审计
      }

      recordFlightActionThrottled('KLINE_CALC_START', { source: 'useStructureAudit:priority', count: itemsToScan.length, reason: triggerReason }, 30000);
      console.log(`[List3 Priority] Starting ultra-fast priority analysis for ${itemsToScan.length} items. Reason: ${triggerReason}`);

      try {
        let hasChanges = false;
        // 🔒 [CONCURRENCY POOL]: 限制优先审计并发数最多为 4，切断全网多币种突发并发撑爆底层 C++ Socket Buffer 内存
        const BATCH_SIZE_PRIORITY = 4;
        for (let batchIdx = 0; batchIdx < itemsToScan.length; batchIdx += BATCH_SIZE_PRIORITY) {
          const batchItems = itemsToScan.slice(batchIdx, batchIdx + BATCH_SIZE_PRIORITY);
          await Promise.all(
            batchItems.map(async (item) => {
            if (!item.symbol || item.symbol === "USDT" || item.symbol.trim() === "") return;
            if (!item.groupedResults) return;

            const neededTFs = new Set<string>();
            item.groupedResults.forEach((r) => {
              if (configRef.current.timeframes.includes(r.tf)) {
                neededTFs.add(r.tf);
                if (configRef.current.enableMultiResonance) {
                  const ALL_TFS = [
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
                  const idx = ALL_TFS.indexOf(r.tf);
                  if (idx > 0) neededTFs.add(ALL_TFS[idx - 1]);
                  if (idx > 1) neededTFs.add(ALL_TFS[idx - 2]);
                }
              }
            });

            if (neededTFs.size === 0) return;

            const registryPrices = priceRegistry.getAllPrices();
            const livePrice =
              registryPrices[normalizeSymbol(item.symbol)] ||
              registryPrices[item.symbol] ||
              realPricesRef.current[normalizeSymbol(item.symbol)] ||
              realPricesRef.current[item.symbol] ||
              item.price;

            // Fetch history extremes (for Anti-Chase)
            const cachedItem = cacheRef.current.get(item.symbol);
            let historyExtremes =
              item.historyExtremes || cachedItem?.historyExtremes;

            if (!historyExtremes) {
              try {
                const safeSymbol = item.symbol.endsWith("USDT")
                  ? item.symbol
                  : `${item.symbol}USDT`;
                const url1h = `https://fapi.binance.com/fapi/v1/klines?symbol=${safeSymbol}&interval=1h&limit=1000&_t=${Date.now()}`;
                const url4h = `https://fapi.binance.com/fapi/v1/klines?symbol=${safeSymbol}&interval=4h&limit=540&_t=${Date.now()}`;
                const url1m = `https://fapi.binance.com/fapi/v1/klines?symbol=${safeSymbol}&interval=1m&limit=1440&_t=${Date.now()}`;

                const [res1h, res4h, res1m] = await Promise.all([
                  fetchWithFallback(
                    url1h,
                    { cache: "no-store" },
                    (d) => Array.isArray(d),
                    directMode,
                  ),
                  fetchWithFallback(
                    url4h,
                    { cache: "no-store" },
                    (d) => Array.isArray(d),
                    directMode,
                  ),
                  fetchWithFallback(
                    url1m,
                    { cache: "no-store" },
                    (d) => Array.isArray(d),
                    directMode,
                  ),
                ]);

                const raw1h = await res1h.json();
                const raw4h = await res4h.json();
                const raw1m = await res1m.json();

                const h1h = raw1h.map((k: any) => parseFloat(k[2]));
                const l1h = raw1h.map((k: any) => parseFloat(k[3]));
                const h1m = raw1m.map((k: any) => parseFloat(k[2]));
                const l1m = raw1m.map((k: any) => parseFloat(k[3]));

                const oldest1hTime = raw1h.length > 0 ? raw1h[0][0] : Date.now();
                const olderHighs: number[] = [];
                const olderLows: number[] = [];

                raw4h.forEach((k: any) => {
                  if (k[0] < oldest1hTime) {
                    const h = parseFloat(k[2]);
                    const l = parseFloat(k[3]);
                    for (let j = 0; j < 4; j++) {
                      olderHighs.push(h);
                      olderLows.push(l);
                    }
                  }
                });

                const combinedHighs = [...olderHighs, ...h1h].slice(-2200);
                const combinedLows = [...olderLows, ...l1h].slice(-2200);

                const calcExtreme = (
                  arr: number[],
                  candles: number,
                  type: "MAX" | "MIN",
                ) => {
                  if (!arr || arr.length === 0) return 0;
                  const slice = arr.slice(-candles);
                  return type === "MAX"
                    ? Math.max(...slice)
                    : Math.min(...slice);
                };

                historyExtremes = {
                  highs1h: combinedHighs,
                  lows1h: combinedLows,
                  highs1m: h1m,
                  lows1m: l1m,
                  scalars: {
                    low_5m: calcExtreme(l1m, 5, "MIN"),
                    high_5m: calcExtreme(h1m, 5, "MAX"),
                    low_60m: calcExtreme(l1m, 60, "MIN"),
                    high_60m: calcExtreme(h1m, 60, "MAX"),
                    low_240m: calcExtreme(l1m, 240, "MIN"),
                    high_240m: calcExtreme(h1m, 240, "MAX"),
                    low_1440m: calcExtreme(l1m, 1440, "MIN"),
                    high_1440m: calcExtreme(h1m, 1440, "MAX"),
                    low_10080m: calcExtreme(combinedLows, 168, "MIN"),
                    high_10080m: calcExtreme(combinedHighs, 168, "MAX"),
                    low_43200m: calcExtreme(combinedLows, 720, "MIN"),
                    high_43200m: calcExtreme(combinedHighs, 720, "MAX"),
                  },
                };
              } catch (e) {
                console.warn(
                  `[List3 Priority] Failed to fetch extremes for ${item.symbol}`
                );
              }
            }

            const tfList = Array.from(neededTFs);
            const synthesizable = tfList.filter(
              (tf) => (tf === '1m' || tf === '3m' || tf === '5m' || tf === '10m')
            );
            const remotes = tfList.filter((tf) => getTfMinutes(tf) > 5 && tf !== '10m');

            let cache1m: KLine[] | null = null;

            // A. Synthesizable (1m, 3m, 5m) - Process concurrently
            if (synthesizable.length > 0) {
              try {
                const safeSymbol = item.symbol.endsWith("USDT")
                  ? item.symbol
                  : `${item.symbol}USDT`;
                const url1m = `https://fapi.binance.com/fapi/v1/klines?symbol=${safeSymbol}&interval=1m&limit=1000&_t=${Date.now()}`;
                const res1m = await fetchWithFallback(
                  url1m,
                  { cache: "no-store" },
                  (d) => Array.isArray(d),
                  directMode,
                );
                if (res1m.ok) {
                  const raw1m = await res1m.json();
                  cache1m = raw1m.map((k: any) => ({
                    time: Number(k[0]),
                    open: parseFloat(k[1]),
                    high: parseFloat(k[2]),
                    low: parseFloat(k[3]),
                    close: parseFloat(k[4]),
                    volume: parseFloat(k[5]),
                  }));

                  synthesizable.forEach((tf) => {
                    lastCandleScanRef.current.set(
                      `${item.symbol}-${tf}`,
                      Date.now(),
                    );
                    const synthKlines = KLineSynthesizer.synthesize(
                      cache1m!,
                      getTfMinutes(tf),
                    );
                    processStructureForTf(
                      item,
                      tf,
                      synthKlines,
                      livePrice,
                      historyExtremes,
                    );
                    hasChanges = true;
                  });
                }
              } catch (e) {}
            }

            // B. Remotes (> 5m) - Fetch and analyze ALL remote timeframes in parallel!
            if (remotes.length > 0) {
              await Promise.all(
                remotes.map(async (tf) => {
                  lastCandleScanRef.current.set(
                    `${item.symbol}-${tf}`,
                    Date.now(),
                  );
                  try {
                    const safeSymbol = item.symbol.endsWith("USDT")
                      ? item.symbol
                      : `${item.symbol}USDT`;

                    // ⚡ [中央行情数据总线 0ms 直读通道]: 优先从本地中央总线获取该周期数据 (要求至少80根以保障EMA40/EMA80及前置反发散探针精度)
                    const busCached = klineMultiTfStore.getKlinesSync(safeSymbol, tf, 80) ||
                                      klineDailyStore.getShortlistKlineSync(safeSymbol, tf, 80) ||
                                      (tf === '1d' ? klineDailyStore.getCachedKlinesSync(safeSymbol, 80) : null);
                    if (busCached && Array.isArray(busCached) && busCached.length >= 80) {
                      const klines: KLine[] = busCached.map((k: any) => ({
                        time: Number(k.time || k[0]),
                        open: parseFloat(k.open || k[1]) || 0,
                        high: parseFloat(k.high || k[2]) || 0,
                        low: parseFloat(k.low || k[3]) || 0,
                        close: parseFloat(k.close || k[4]) || 0,
                        volume: parseFloat(k.volume || k[5]) || 0,
                      }));
                      processStructureForTf(
                        item,
                        tf,
                        klines,
                        livePrice,
                        historyExtremes,
                      );
                      hasChanges = true;
                      return;
                    }

                    const url = `https://fapi.binance.com/fapi/v1/klines?symbol=${safeSymbol}&interval=${tf}&limit=500&_t=${Date.now()}`;
                    const res = await fetchWithFallback(
                      url,
                      { cache: "no-store" },
                      (d) => Array.isArray(d),
                      directMode,
                    );
                    if (res.ok) {
                      const raw = await res.json();
                      const klines: KLine[] = raw.map((k: any) => ({
                        time: Number(k[0]),
                        open: parseFloat(k[1]),
                        high: parseFloat(k[2]),
                        low: parseFloat(k[3]),
                        close: parseFloat(k[4]),
                        volume: parseFloat(k[5]),
                      }));
                      klineMultiTfStore.saveKlines(safeSymbol, tf, klines);
                      processStructureForTf(
                        item,
                        tf,
                        klines,
                        livePrice,
                        historyExtremes,
                      );
                      hasChanges = true;
                    }
                  } catch (e) {}
                })
              );
            }

            structureHashRef.current.set(item.symbol, getStructureHash(item));
          })
        );
      }

        if (hasChanges) {
          updateList3FromCache();
        }
      } catch (e) {
        console.error("[List3 Priority] Priority scan error:", e);
      }
    },
    [updateList3FromCache]
  );

  // --- CORE LOGIC: Analysis ---
  const runAnalysisInternal = useCallback(
    async (itemsToScan: ScannerItem[], triggerReason: string) => {
      if (itemsToScan.length === 0) return;

      const cfg = configRef.current;
      const areAllRulesOff = !cfg.strictTrend && !cfg.checkCandleColor && !cfg.enableAmplitudeAudit && (cfg.enableRsi === false) && !cfg.enableMultiResonance && !cfg.enableAdvancedFilter && !cfg.enablePriorReverseDivergence;
      if (areAllRulesOff) {
        return; // 限制规则未开启时绝对禁止后台执行审计
      }

      // If already scanning, add to pending and return
      if (isScanningRef.current) {
        const currentPending = pendingItemsRef.current;
        const newPending = [...currentPending];
        itemsToScan.forEach((item) => {
          if (!newPending.some((p) => p.symbol === item.symbol)) {
            newPending.push(item);
          }
        });
        pendingItemsRef.current = newPending;
        console.log(
          `[List3] Busy. Queued ${itemsToScan.length} items for later audit.`,
        );
        return;
      }

      recordFlightActionThrottled('KLINE_CALC_START', { source: 'useStructureAudit:batch', count: itemsToScan.length, reason: triggerReason }, 30000);
      isScanningRef.current = true;
      setIsScanning(true);

      setScanStatus({
        symbols: itemsToScan.map((i) => i.symbol),
        tfs: configRef.current.timeframes,
        current: 0,
        total: itemsToScan.length,
        currentAction: triggerReason,
      });

      try {
        let hasChanges = false;
        const batchSize = 3; // Reduced batch size to smooth out burst loads

        for (let i = 0; i < itemsToScan.length; i += batchSize) {
          if (!candidatesRef.current || candidatesRef.current.length === 0)
            break;

          const batch = itemsToScan.slice(i, i + batchSize);

          await Promise.all(
            batch.map(async (item) => {
              if (!item.symbol || item.symbol === "USDT" || item.symbol.trim() === "") return;
              if (!item.groupedResults) return;

              const neededTFs = new Set<string>();
              item.groupedResults.forEach((r) => {
                if (configRef.current.timeframes.includes(r.tf)) {
                  neededTFs.add(r.tf);
                  if (configRef.current.enableMultiResonance) {
                    const ALL_TFS = [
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
                    const idx = ALL_TFS.indexOf(r.tf);
                    if (idx > 0) neededTFs.add(ALL_TFS[idx - 1]);
                    if (idx > 1) neededTFs.add(ALL_TFS[idx - 2]);
                  }
                }
              });

              if (neededTFs.size === 0) return;

              const registryPrices = priceRegistry.getAllPrices();
              const livePrice =
                registryPrices[normalizeSymbol(item.symbol)] ||
                registryPrices[item.symbol] ||
                realPricesRef.current[normalizeSymbol(item.symbol)] ||
                realPricesRef.current[item.symbol] ||
                item.price;

              // NEW: Fetch/Enrich History Extremes for Anti-Chase
              // Optimization: Check cache first to avoid re-fetching heavy extremes
              const cachedItem = cacheRef.current.get(item.symbol);
              let historyExtremes =
                item.historyExtremes || cachedItem?.historyExtremes;

              if (!historyExtremes) {
                try {
                  const safeSymbol = item.symbol.endsWith("USDT")
                    ? item.symbol
                    : `${item.symbol}USDT`;
                  // Fetch up to 1000h of 1h data, 540 of 4h data (equivalent to 2160 hours), and 24 hours of 1m data (1440m)
                  const url1h = `https://fapi.binance.com/fapi/v1/klines?symbol=${safeSymbol}&interval=1h&limit=1000&_t=${Date.now()}`;
                  const url4h = `https://fapi.binance.com/fapi/v1/klines?symbol=${safeSymbol}&interval=4h&limit=540&_t=${Date.now()}`;
                  const url1m = `https://fapi.binance.com/fapi/v1/klines?symbol=${safeSymbol}&interval=1m&limit=1440&_t=${Date.now()}`;
                  
                  const [res1h, res4h, res1m] = await Promise.all([
                    fetchWithFallback(
                      url1h,
                      { cache: "no-store" },
                      (d) => Array.isArray(d),
                      directMode,
                    ),
                    fetchWithFallback(
                      url4h,
                      { cache: "no-store" },
                      (d) => Array.isArray(d),
                      directMode,
                    ),
                    fetchWithFallback(
                      url1m,
                      { cache: "no-store" },
                      (d) => Array.isArray(d),
                      directMode,
                    ),
                  ]);

                  const raw1h = await res1h.json();
                  const raw4h = await res4h.json();
                  const raw1m = await res1m.json();

                  const h1h = raw1h.map((k: any) => parseFloat(k[2]));
                  const l1h = raw1h.map((k: any) => parseFloat(k[3]));
                  const h1m = raw1m.map((k: any) => parseFloat(k[2]));
                  const l1m = raw1m.map((k: any) => parseFloat(k[3]));

                  // Construct up-sampled historical 1h arrays using 4h data to cover the full 1Q window (2160 hours)
                  const oldest1hTime = raw1h.length > 0 ? raw1h[0][0] : Date.now();
                  const olderHighs: number[] = [];
                  const olderLows: number[] = [];
                  
                  raw4h.forEach((k: any) => {
                    if (k[0] < oldest1hTime) {
                      const h = parseFloat(k[2]);
                      const l = parseFloat(k[3]);
                      for (let j = 0; j < 4; j++) {
                        olderHighs.push(h);
                        olderLows.push(l);
                      }
                    }
                  });

                  const combinedHighs = [...olderHighs, ...h1h].slice(-2200);
                  const combinedLows = [...olderLows, ...l1h].slice(-2200);

                  // PRE-CALCULATE EXTREMES (SCALAR)
                  // This avoids expensive slice/Math.max in list4_momentum every tick
                  const calcExtreme = (
                    arr: number[],
                    candles: number,
                    type: "MAX" | "MIN",
                  ) => {
                    if (!arr || arr.length === 0) return 0;
                    const slice = arr.slice(-candles);
                    return type === "MAX"
                      ? Math.max(...slice)
                      : Math.min(...slice);
                  };

                  historyExtremes = {
                    highs1h: combinedHighs,
                    lows1h: combinedLows,
                    highs1m: h1m,
                    lows1m: l1m,
                    // Pre-calculated results for quick lookup
                    scalars: {
                      low_5m: calcExtreme(l1m, 5, "MIN"),
                      high_5m: calcExtreme(h1m, 5, "MAX"),
                      low_60m: calcExtreme(l1m, 60, "MIN"),
                      high_60m: calcExtreme(h1m, 60, "MAX"),
                      low_240m: calcExtreme(l1m, 240, "MIN"),
                      high_240m: calcExtreme(h1m, 240, "MAX"),
                      low_1440m: calcExtreme(l1m, 1440, "MIN"),
                      high_1440m: calcExtreme(h1m, 1440, "MAX"),
                      low_10080m: calcExtreme(combinedLows, 168, "MIN"), // 7 days
                      high_10080m: calcExtreme(combinedHighs, 168, "MAX"),
                      low_43200m: calcExtreme(combinedLows, 720, "MIN"), // 30 days (720 hours)
                      high_43200m: calcExtreme(combinedHighs, 720, "MAX"),
                    },
                  };
                } catch (e) {
                  console.warn(
                    `[List3] Failed to fetch extremes for ${item.symbol}`,
                  );
                }
              }

              const tfList = Array.from(neededTFs);
              const synthesizable = tfList.filter(
                (tf) => (tf === '1m' || tf === '3m' || tf === '5m' || tf === '10m'),
              );
              const remotes = tfList.filter((tf) => getTfMinutes(tf) > 5 && tf !== '10m');

              let cache1m: KLine[] | null = null;

              // A. 处理可合成周期 (1m, 3m, 5m)
              if (synthesizable.length > 0) {
                try {
                  const safeSymbol = item.symbol.endsWith("USDT")
                    ? item.symbol
                    : `${item.symbol}USDT`;
                  const url1m = `https://fapi.binance.com/fapi/v1/klines?symbol=${safeSymbol}&interval=1m&limit=1000&_t=${Date.now()}`;
                  const res1m = await fetchWithFallback(
                    url1m,
                    { cache: "no-store" },
                    (d) => Array.isArray(d),
                    directMode,
                  );
                  if (res1m.ok) {
                    const raw1m = await res1m.json();
                    cache1m = raw1m.map((k: any) => ({
                      time: Number(k[0]),
                      open: parseFloat(k[1]),
                      high: parseFloat(k[2]),
                      low: parseFloat(k[3]),
                      close: parseFloat(k[4]),
                      volume: parseFloat(k[5]),
                    }));

                    for (const tf of synthesizable) {
                      lastCandleScanRef.current.set(
                        `${item.symbol}-${tf}`,
                        Date.now(),
                      );
                      const synthKlines = KLineSynthesizer.synthesize(
                        cache1m!,
                        getTfMinutes(tf),
                      );
                      processStructureForTf(
                        item,
                        tf,
                        synthKlines,
                        livePrice,
                        historyExtremes,
                      );
                      hasChanges = true;
                    }
                  }
                } catch (e) {}
              }

              // B. 处理必须远端抓取的周期
              for (const tf of remotes) {
                lastCandleScanRef.current.set(
                  `${item.symbol}-${tf}`,
                  Date.now(),
                );
                try {
                  const safeSymbol = item.symbol.endsWith("USDT")
                    ? item.symbol
                    : `${item.symbol}USDT`;

                  // ⚡ [中央行情数据总线 0ms 直读通道]: 优先从本地中央总线获取该周期数据
                  const busCached = klineMultiTfStore.getKlinesSync(safeSymbol, tf, 100) ||
                                    klineDailyStore.getShortlistKlineSync(safeSymbol, tf, 100) ||
                                    (tf === '1d' ? klineDailyStore.getCachedKlinesSync(safeSymbol, 60) : null);
                  if (busCached && Array.isArray(busCached) && busCached.length >= 60) {
                    const klines: KLine[] = busCached.map((k: any) => ({
                      time: Number(k.time || k[0]),
                      open: parseFloat(k.open || k[1]) || 0,
                      high: parseFloat(k.high || k[2]) || 0,
                      low: parseFloat(k.low || k[3]) || 0,
                      close: parseFloat(k.close || k[4]) || 0,
                      volume: parseFloat(k.volume || k[5]) || 0,
                    }));
                    processStructureForTf(
                      item,
                      tf,
                      klines,
                      livePrice,
                      historyExtremes,
                    );
                    hasChanges = true;
                    continue;
                  }

                  const url = `https://fapi.binance.com/fapi/v1/klines?symbol=${safeSymbol}&interval=${tf}&limit=500&_t=${Date.now()}`;
                  const res = await fetchWithFallback(
                    url,
                    { cache: "no-store" },
                    (d) => Array.isArray(d),
                    directMode,
                  );
                  if (res.ok) {
                    const raw = await res.json();
                    const klines: KLine[] = raw.map((k: any) => ({
                      time: Number(k[0]),
                      open: parseFloat(k[1]),
                      high: parseFloat(k[2]),
                      low: parseFloat(k[3]),
                      close: parseFloat(k[4]),
                      volume: parseFloat(k[5]),
                    }));
                    klineMultiTfStore.saveKlines(safeSymbol, tf, klines);
                    processStructureForTf(
                      item,
                      tf,
                      klines,
                      livePrice,
                      historyExtremes,
                    );
                    hasChanges = true;
                  }
                } catch (e) {}
              }
              structureHashRef.current.set(item.symbol, getStructureHash(item));
            }),
          );

          if (i % 20 === 0 || i + batchSize >= itemsToScan.length) {
            setScanStatus((p) =>
              p
                ? {
                    ...p,
                    current: Math.min(p.total, i + batchSize),
                    currentAction: "深度结构审计中...",
                  }
                : null,
            );
          }

          if (hasChanges && i % 20 === 0) updateList3FromCache();

          // Only delay for scheduled bulk scans, not for new item incremental scans
          if (triggerReason.includes("审计")) {
            await delay(150); // Reverted delay
          }
        }

        if (hasChanges) updateList3FromCache();
      } finally {
        isScanningRef.current = false;
        setIsScanning(false);
        setScanStatus(null);

        // Handle pending items that arrived during scan
        if (pendingItemsRef.current.length > 0) {
          const itemsToProcess = [...pendingItemsRef.current];
          pendingItemsRef.current = [];
          console.log(
            `[List3] Processing ${itemsToProcess.length} pending items after scan.`,
          );
          runAnalysisInternal(itemsToProcess, "后续补录扫描");
        }
      }
    },
    [updateList3FromCache],
  ); // Removed realPrices from here

  // --- TRIGGERS ---
  const prevCandidatesSignatureRef = useRef<string>('');
  useEffect(() => {
    // Generate signature based on symbols, tfs, directions and non-gray states (excluding real-time price fluctuations)
    const currentSig = (candidates || [])
      .map(
        (c) =>
          `${c.symbol}:${(c.groupedResults || [])
            .filter((r) => !r.isPendingGray)
            .map((r) => `${r.tf}_${r.direction}_${r.signalTime ?? 0}_${(r.triggerSources || []).join('+')}`)
            .join(",")}`,
      )
      .join("|");

    if (currentSig === prevCandidatesSignatureRef.current) {
      return;
    }
    prevCandidatesSignatureRef.current = currentSig;

    // Sync Cache Removal & Expired Signals Cleanup with strict List 2 inheritance
    const candMap = new Map<string, ScannerItem>();
    candidates.forEach((c) => {
      if (c.symbol) {
        candMap.set(c.symbol, c);
        candMap.set(normalizeSymbol(c.symbol), c);
      }
    });

    let cleaned = false;
    for (const [symbol, cached] of Array.from(cacheRef.current.entries())) {
      const normSym = normalizeSymbol(symbol);
      const matchingCandidate = candMap.get(symbol) || candMap.get(normSym);

      if (!matchingCandidate) {
        cacheRef.current.delete(symbol);
        structureHashRef.current.delete(symbol);
        cleaned = true;
      } else {
        // Strict inheritance: Candidate is the sole source of truth for symbol, timeframe, and direction
        const activeCandSignals = new Set(
          (matchingCandidate.groupedResults || [])
            .filter((r) => !r.isPendingGray)
            .map((r) => `${r.tf}_${r.direction || 'LONG'}`),
        );

        // Synchronize candidate groupedResults and base properties
        cached.symbol = matchingCandidate.symbol;
        cached.tf = matchingCandidate.tf;
        cached.groupedResults = matchingCandidate.groupedResults;
        cached.triggerSources = mergeTriggerSources(
          matchingCandidate.triggerSources,
          resolveTriggerSourcesFromItem(matchingCandidate),
        );

        if (cached.list3Results && cached.list3Results.length > 0) {
          const initialLen = cached.list3Results.length;
          // Filter out any timeframe/direction that does not exist in List 2 candidate and deduplicate by tf + direction
          const tfMap = new Map<string, List3SignalResult>();
          cached.list3Results.forEach((r) => {
            const sigKey = `${r.tf}_${r.direction || 'LONG'}`;
            if (activeCandSignals.has(sigKey)) {
              const candMatched = (matchingCandidate.groupedResults || []).find(
                (g) => g.tf === r.tf && (g.direction || 'LONG') === (r.direction || 'LONG') && !g.isPendingGray,
              );
              const syncedSources = candMatched
                ? resolveTriggerSourcesFromGroupedResult(candMatched)
                : resolveTriggerSourcesFromList3Result(r, matchingCandidate);
              const syncedR: List3SignalResult = syncedSources.length > 0
                ? {
                    ...r,
                    triggerSources: syncedSources,
                    structure: r.structure ? { ...r.structure, triggerSources: syncedSources } : r.structure,
                  }
                : r;
              if (syncedSources.join('+') !== (r.triggerSources || []).join('+')) {
                cleaned = true;
              }
              const cur = tfMap.get(sigKey);
              if (!cur || (syncedR.structure?.lag || 0) <= (cur.structure?.lag || 0)) {
                tfMap.set(sigKey, syncedR);
              }
            }
          });
          cached.list3Results = Array.from(tfMap.values());

          if (cached.list3Results.length !== initialLen) {
            cleaned = true;
          }
        }

        // If list3Results is empty or all previous timeframes were purged, re-seed from candidate's active signals
        if (!cached.list3Results || cached.list3Results.length === 0) {
          const nonGrayGrouped = (matchingCandidate.groupedResults || []).filter((r) => !r.isPendingGray);
          if (nonGrayGrouped.length > 0) {
            // Deduplicate nonGrayGrouped by tf + direction
            const dedupedGrouped = new Map<string, any>();
            nonGrayGrouped.forEach((r) => {
              const key = `${r.tf}_${r.direction || 'LONG'}`;
              if (!dedupedGrouped.has(key)) {
                dedupedGrouped.set(key, r);
              }
            });

            cached.list3Results = Array.from(dedupedGrouped.values()).map((r) => {
              const tfSources = resolveTriggerSourcesFromGroupedResult(r);
              const defaultStructure = {
                rsi: 50,
                bbw: 0.1,
                crossCount: 2,
                locationPct: 10,
                thrustValid: true,
                isStrictTrend: true,
                isColorValid: true,
                isBreakout3K: false,
                lag: r.lag || 0,
                signalTime: (r.crossingTimes && r.crossingTimes.length > 0) ? Math.max(...r.crossingTimes) : (r.signalTime ?? 0),
                signalPrice: matchingCandidate.price,
                signalHigh: r.kHigh ?? matchingCandidate.price,
                signalLow: r.kLow ?? matchingCandidate.price,
                ema10: matchingCandidate.emaDetails?.ema10 || matchingCandidate.price,
                ema20: matchingCandidate.emaDetails?.ema20 || matchingCandidate.price,
                ema30: matchingCandidate.emaDetails?.ema30 || matchingCandidate.price,
                ema40: matchingCandidate.emaDetails?.ema40 || matchingCandidate.price,
                ema80: matchingCandidate.emaDetails?.ema80 || matchingCandidate.price,
                ema80Intersections: 0,
                isPriorReverseFound: true,
                triggerSources: tfSources,
              };
              return {
                tf: r.tf,
                direction: r.direction || 'LONG',
                structure: defaultStructure,
                triggerSources: tfSources,
                latched: checkList3SignalPasses({ symbol: matchingCandidate.symbol, price: matchingCandidate.price, tf: r.tf, direction: r.direction || 'LONG', structure: defaultStructure } as any, configRef.current),
              };
            });
            cleaned = true;
          } else {
            cacheRef.current.delete(symbol);
            structureHashRef.current.delete(symbol);
            cleaned = true;
          }
        }
      }
    }

    // Clean up expiredSignalCacheRef for signals that are no longer in candidates
    const validUniqueIds = new Set<string>();
    candidates.forEach((c) => {
      c.groupedResults?.forEach((r) => {
        if (!r.isPendingGray) {
          validUniqueIds.add(`${c.symbol}-${r.tf}-${r.direction || 'LONG'}`);
          validUniqueIds.add(`${normalizeSymbol(c.symbol)}-${r.tf}-${r.direction || 'LONG'}`);
        }
      });
    });

    for (const uniqueId of Array.from(expiredSignalCacheRef.current)) {
      if (!validUniqueIds.has(uniqueId) && !overDeviatedLockRef.current.has(uniqueId)) {
        expiredSignalCacheRef.current.delete(uniqueId);
      }
    }

    const cfg = configRef.current;
    const areAllRulesOff = !cfg.strictTrend && !cfg.checkCandleColor && !cfg.enableAmplitudeAudit && (cfg.enableRsi === false) && !cfg.enableMultiResonance && !cfg.enableAdvancedFilter && !cfg.enablePriorReverseDivergence;

    // Identify New/Changed Candidates
    const itemsToScan: ScannerItem[] = [];
    let instantAdded = false;

    candidates.forEach((c) => {
      if (!c.symbol) return;
      const normSym = normalizeSymbol(c.symbol);
      const currentHash = getStructureHash(c);
      const lastHash = structureHashRef.current.get(normSym) || structureHashRef.current.get(c.symbol);
      const cached = cacheRef.current.get(normSym) || cacheRef.current.get(c.symbol);

      const nonGrayGrouped = (c.groupedResults || []).filter(r => !r.isPendingGray);
      if (nonGrayGrouped.length === 0) return;

      if (!cached || !cached.list3Results || cached.list3Results.length === 0) {
        // Deduplicate nonGrayGrouped by tf + direction
        const dedupedNonGray = new Map<string, any>();
        nonGrayGrouped.forEach((r) => {
          const key = `${r.tf}_${r.direction || 'LONG'}`;
          if (!dedupedNonGray.has(key)) {
            dedupedNonGray.set(key, r);
          }
        });

        const results = Array.from(dedupedNonGray.values()).map((r) => {
          const tfSources = resolveTriggerSourcesFromGroupedResult(r);
          const defaultStructure = {
            rsi: 50,
            bbw: 0.1,
            crossCount: 2,
            locationPct: 10,
            thrustValid: true,
            isStrictTrend: true,
            isColorValid: true,
            isBreakout3K: false,
            lag: r.lag || 0,
            signalTime: (r.crossingTimes && r.crossingTimes.length > 0) ? Math.max(...r.crossingTimes) : (r.signalTime ?? 0),
            signalPrice: c.price,
            signalHigh: r.kHigh ?? c.price,
            signalLow: r.kLow ?? c.price,
            ema10: c.emaDetails?.ema10 || c.price,
            ema20: c.emaDetails?.ema20 || c.price,
            ema30: c.emaDetails?.ema30 || c.price,
            ema40: c.emaDetails?.ema40 || c.price,
            ema80: c.emaDetails?.ema80 || c.price,
            ema80Intersections: 0,
            isPriorReverseFound: true,
            triggerSources: tfSources,
          };
          return {
            tf: r.tf,
            direction: r.direction || 'LONG',
            structure: defaultStructure,
            triggerSources: tfSources,
            latched: checkList3SignalPasses({ symbol: c.symbol, price: c.price, tf: r.tf, direction: r.direction || 'LONG', structure: defaultStructure } as any, cfg),
          };
        }).filter((r) => {
          const uniqueId = `${c.symbol}-${r.tf}-${r.direction}`;
          const normUniqueId = `${normSym}-${r.tf}-${r.direction}`;
          const lockedTime = overDeviatedLockRef.current.get(normUniqueId) ?? overDeviatedLockRef.current.get(uniqueId);
          if (lockedTime !== undefined) {
            const sigT = r.structure?.signalTime || 0;
            if (sigT <= lockedTime) {
              return false; // 本轮同一信号被锁定，绝不放行
            } else {
              // EMA10 产生新一轮穿越，解除锁定
              overDeviatedLockRef.current.delete(uniqueId);
              overDeviatedLockRef.current.delete(normUniqueId);
              expiredSignalCacheRef.current.delete(uniqueId);
              expiredSignalCacheRef.current.delete(normUniqueId);
            }
          }
          return !expiredSignalCacheRef.current.has(uniqueId) && 
                 !expiredSignalCacheRef.current.has(normUniqueId);
        });

        if (results.length > 0) {
          const immediateItem: ScannerItem = {
            ...c,
            triggerSources: mergeTriggerSources(c.triggerSources, ...results.map((mr) => mr.triggerSources)),
            list3Results: results,
          };
          cacheRef.current.set(normSym, immediateItem);
          instantAdded = true;
        }
        if (!areAllRulesOff) {
          itemsToScan.push(c);
        }
      } else {
        // If cached exists, sync any new timeframes
        let addedTf = false;
        nonGrayGrouped.forEach((r) => {
          const rDir = r.direction || 'LONG';
          const exists = cached.list3Results?.some(cr => cr.tf === r.tf && (cr.direction || 'LONG') === rDir);
          if (!exists) {
            const uniqueId = `${c.symbol}-${r.tf}-${rDir}`;
            const normUniqueId = `${normSym}-${r.tf}-${rDir}`;
            const lockedTime = overDeviatedLockRef.current.get(normUniqueId) ?? overDeviatedLockRef.current.get(uniqueId);
            let isLocked = false;
            if (lockedTime !== undefined) {
              const sigT = (r.crossingTimes && r.crossingTimes.length > 0) ? Math.max(...r.crossingTimes) : (r.signalTime ?? 0);
              if (sigT <= lockedTime) {
                isLocked = true;
              } else {
                overDeviatedLockRef.current.delete(uniqueId);
                overDeviatedLockRef.current.delete(normUniqueId);
                expiredSignalCacheRef.current.delete(uniqueId);
                expiredSignalCacheRef.current.delete(normUniqueId);
              }
            }
            if (
              !isLocked &&
              !expiredSignalCacheRef.current.has(uniqueId) && 
              !expiredSignalCacheRef.current.has(normUniqueId)
            ) {
              const tfSources = resolveTriggerSourcesFromGroupedResult(r);
              const defaultStructure = {
                rsi: 50,
                bbw: 0.1,
                crossCount: 2,
                locationPct: 10,
                thrustValid: true,
                isStrictTrend: true,
                isColorValid: true,
                lag: r.lag || 0,
                signalTime: (r.crossingTimes && r.crossingTimes.length > 0) ? Math.max(...r.crossingTimes) : (r.signalTime ?? 0),
                signalPrice: c.price,
                signalHigh: r.kHigh ?? c.price,
                signalLow: r.kLow ?? c.price,
                ema10: c.emaDetails?.ema10 || c.price,
                ema20: c.emaDetails?.ema20 || c.price,
                ema30: c.emaDetails?.ema30 || c.price,
                ema40: c.emaDetails?.ema40 || c.price,
                ema80: c.emaDetails?.ema80 || c.price,
                ema80Intersections: 0,
                isPriorReverseFound: true,
                triggerSources: tfSources,
              };
              cached.list3Results?.push({
                tf: r.tf,
                direction: rDir,
                structure: defaultStructure,
                triggerSources: tfSources,
                latched: checkList3SignalPasses({ tf: r.tf, direction: rDir, structure: defaultStructure }, cfg, cached.adjacentStrictTrends),
              });
              addedTf = true;
            }
          }
        });
        if (addedTf) {
          cached.triggerSources = mergeTriggerSources(
            cached.triggerSources,
            ...(cached.list3Results || []).map((mr) => mr.triggerSources),
          );
          cacheRef.current.set(normSym, cached);
          instantAdded = true;
        }

        if (currentHash !== lastHash && !areAllRulesOff) {
          itemsToScan.push(c);
        }
      }
    });

    if (instantAdded || cleaned) {
      updateList3FromCache();
    }

    if (!areAllRulesOff && itemsToScan.length > 0) {
      runPriorityAnalysisInternal(itemsToScan, `增量分析 (${itemsToScan.length})`);
    }
  }, [candidates, runPriorityAnalysisInternal, updateList3FromCache]);

  useEffect(() => {
    let verifyCounter = 0;
    const checkTimer = setInterval(() => {
      const cfg = configRef.current;
      const areAllRulesOff = !cfg.strictTrend && !cfg.checkCandleColor && !cfg.enableAmplitudeAudit && (cfg.enableRsi === false) && !cfg.enableMultiResonance && !cfg.enableAdvancedFilter && !cfg.enablePriorReverseDivergence;
      if (areAllRulesOff) {
        return; // 列表3限制规则未开启时，绝对禁止在后台执行高频动态审计
      }

      const selectedId = typeof window !== 'undefined' ? localStorage.getItem('SCANNER_SELECTED_STRATEGY_ID') : '';
      const isBg = strategyId && selectedId ? strategyId !== selectedId : false;
      if (isBg) {
        verifyCounter++;
        if (verifyCounter % 12 !== 0) {
          return; // Skip 11 out of 12 runs (run once per minute) in background
        }
      }

      if (
        isScanningRef.current ||
        !candidatesRef.current ||
        candidatesRef.current.length === 0
      )
        return;
      const now = Date.now();
      const reScanCandidates: ScannerItem[] = [];

      candidatesRef.current.forEach((c) => {
        let needsUpdate = false;

        // [CRITICAL OPTIMIZATION]
        // If a symbol is in candidates but NOT yet latched in List 3,
        // re-audit it to catch intra-candle status changes.
        const cached = cacheRef.current.get(c.symbol);
        const hasUnlatchedSignal =
          cached?.list3Results?.some((r) => !r.latched) ||
          !cached?.list3Results;

        c.groupedResults?.forEach((r) => {
          const tf = r.tf;
          const intervalMs = getTfMinutes(tf) * 60000;
          if (intervalMs === 0) return;

          const currentCandleStart = Math.floor(now / intervalMs) * intervalMs;
          const key = `${c.symbol}-${tf}`;
          const lastScan = lastCandleScanRef.current.get(key) || 0;

          // Re-audit if:
          // 1. A new candle started
          // 2. OR it hasn't passed audit yet and last scan was > 15s ago (Reduced frequency)
          if (lastScan < currentCandleStart) {
            needsUpdate = true;
          } else if (hasUnlatchedSignal && now - lastScan > 15000) {
            needsUpdate = true;
          }
        });
        if (needsUpdate) reScanCandidates.push(c);
      });

      if (reScanCandidates.length > 0) {
        runAnalysisInternal(reScanCandidates, "高频动态合规审计");
      }
    }, 5000); // Reduced frequency to 5s
    return () => clearInterval(checkTimer);
  }, [runAnalysisInternal]);

  // --- MANUAL ACTIONS ---
  const removeItem = useCallback(
    (symbol: string) => {
      // Find the item and add all its signals to expired signals so they don't get re-added!
      const normSym = normalizeSymbol(symbol);
      const cached = cacheRef.current.get(normSym) || cacheRef.current.get(symbol);
      if (cached && cached.list3Results) {
        cached.list3Results.forEach((r) => {
          const uniqueId = `${symbol}-${r.tf}-${r.direction}`;
          const normUniqueId = `${normSym}-${r.tf}-${r.direction}`;
          expiredSignalCacheRef.current.add(uniqueId);
          expiredSignalCacheRef.current.add(normUniqueId);
        });
      } else {
        // Fallback: if not in cache, find in candidates and expire all its potential signals
        const cand = candidatesRef.current.find((c) => c.symbol === symbol || normalizeSymbol(c.symbol) === normSym);
        if (cand && cand.groupedResults) {
          cand.groupedResults.forEach((r) => {
            const uniqueId = `${symbol}-${r.tf}-${r.direction || 'LONG'}`;
            const normUniqueId = `${normSym}-${r.tf}-${r.direction || 'LONG'}`;
            expiredSignalCacheRef.current.add(uniqueId);
            expiredSignalCacheRef.current.add(normUniqueId);
          });
        }
      }
      cacheRef.current.delete(normSym);
      cacheRef.current.delete(symbol);
      structureHashRef.current.delete(normSym);
      structureHashRef.current.delete(symbol);
      updateList3FromCache();
    },
    [updateList3FromCache],
  );

  const clearItems = useCallback(() => {
    // Expire all signals currently in cache and candidates
    cacheRef.current.forEach((item, symbol) => {
      if (item.list3Results) {
        item.list3Results.forEach((r) => {
          const uniqueId = `${symbol}-${r.tf}-${r.direction}`;
          expiredSignalCacheRef.current.add(uniqueId);
        });
      }
    });
    candidatesRef.current.forEach((c) => {
      if (c.groupedResults) {
        c.groupedResults.forEach((r) => {
          const uniqueId = `${c.symbol}-${r.tf}-${r.direction || 'LONG'}`;
          expiredSignalCacheRef.current.add(uniqueId);
        });
      }
    });
    cacheRef.current.clear();
    structureHashRef.current.clear();
    updateList3FromCache();
  }, [updateList3FromCache]);

  // --- REMOVE SIGNAL ---
  // Called by List 4 when a signal is permanently invalidated or traded
  const removeSignal = useCallback(
    (uniqueId: string) => {
      // uniqueId format: "SYMBOL-TF-DIRECTION"
      const parts = uniqueId.split("-");
      if (parts.length < 3) return;

      const symbol = parts[0];
      const tf = parts[1];
      const direction = parts[2];
      const normSym = normalizeSymbol(symbol);

      const normUniqueId = `${normSym}-${tf}-${direction}`;
      expiredSignalCacheRef.current.add(uniqueId);
      expiredSignalCacheRef.current.add(normUniqueId);

      const cached = cacheRef.current.get(normSym) || cacheRef.current.get(symbol);
      if (cached && cached.list3Results) {
        // Filter out the specific signal
        cached.list3Results = cached.list3Results.filter(
          (r) => !(r.tf === tf && r.direction === direction),
        );

        // If no signals left for this symbol, remove it entirely
        if (cached.list3Results.length === 0) {
          cacheRef.current.delete(normSym);
          cacheRef.current.delete(symbol);
        } else {
          cacheRef.current.set(normSym, cached);
        }

        // Update UI
        updateList3FromCache();
      }
    },
    [updateList3FromCache],
  );

  // 🔒 [突破偏离过大联动清除与本轮锁]: 接收下游列表4的联动指令，立即清除列表3并上锁
  useEffect(() => {
    const unsub = eventBus.subscribe('SIGNAL_OVERDEVIATED_PURGE', (payload: any) => {
      if (!payload || !payload.cleanSym) return;
      const normSym = normalizeSymbol(payload.cleanSym);
      const rawSym = payload.symbol ? payload.symbol : normSym;
      const key1 = `${rawSym}-${payload.tf}-${payload.direction}`;
      const key2 = `${normSym}-${payload.tf}-${payload.direction}`;
      const sigTime = payload.signalTime || Date.now();

      overDeviatedLockRef.current.set(key1, sigTime);
      overDeviatedLockRef.current.set(key2, sigTime);

      expiredSignalCacheRef.current.add(key1);
      expiredSignalCacheRef.current.add(key2);

      removeSignal(payload.uniqueId || key2);
    });
    return () => unsub();
  }, [removeSignal]);

  // 🔄 [列表3 <-> 列表4 自动开仓开关联动同步]
  const targetStratKey = strategyId || 'strat-1';
  const list4CfgKey = strategyId ? `SCANNER_LIST4_CONFIG_${strategyId}` : 'SCANNER_LIST4_CONFIG';
  const lastSyncedAutoSimOpenRef = useRef<boolean | undefined>(config.autoSimOpen);

  // Align List 3 display on mount with List 4 authoritative autoExecute state
  useEffect(() => {
    try {
      const rawL4 = localStorage.getItem(list4CfgKey) ||
                    (targetStratKey === 'strat-1' ? localStorage.getItem('SCANNER_LIST4_CONFIG') : null);
      if (rawL4) {
        const parsedL4 = JSON.parse(rawL4);
        if (parsedL4 && typeof parsedL4.autoExecute === 'boolean' && parsedL4.autoExecute !== config.autoSimOpen) {
          lastSyncedAutoSimOpenRef.current = parsedL4.autoExecute;
          setConfig(prev => prev.autoSimOpen === parsedL4.autoExecute ? prev : { ...prev, autoSimOpen: parsedL4.autoExecute });
        }
      }
    } catch (_) {}
  }, [list4CfgKey, targetStratKey]);

  useEffect(() => {
    const unsub = eventBus.subscribe('SYNC_STRATEGY_AUTO_OPEN', (payload: any) => {
      if (!payload || payload.source === 'LIST3') return;
      const payloadStrat = payload.strategyId || 'strat-1';
      if (payloadStrat !== targetStratKey) return;
      const nextVal = Boolean(payload.enabled);
      lastSyncedAutoSimOpenRef.current = nextVal;
      setConfig(prev => prev.autoSimOpen === nextVal ? prev : { ...prev, autoSimOpen: nextVal });
    });
    return () => unsub();
  }, [targetStratKey, setConfig]);

  useEffect(() => {
    if (lastSyncedAutoSimOpenRef.current !== config.autoSimOpen) {
      lastSyncedAutoSimOpenRef.current = config.autoSimOpen;
      const enabled = Boolean(config.autoSimOpen);
      // Directly update List 4 config in localStorage as well in case List 4 is not mounted
      try {
        const rawL4 = localStorage.getItem(list4CfgKey);
        if (rawL4) {
          const parsedL4 = JSON.parse(rawL4);
          if (parsedL4 && typeof parsedL4 === 'object' && parsedL4.autoExecute !== enabled) {
            saveState(list4CfgKey, { ...parsedL4, autoExecute: enabled });
            if (targetStratKey === 'strat-1') {
              saveState('SCANNER_LIST4_CONFIG', { ...parsedL4, autoExecute: enabled });
            }
          }
        }
      } catch (_) {}
      eventBus.emit('SYNC_STRATEGY_AUTO_OPEN', {
        strategyId: targetStratKey,
        enabled,
        source: 'LIST3'
      });
    }
  }, [config.autoSimOpen, targetStratKey, list4CfgKey]);

  return {
    config,
    setConfig,
    list3,
    isScanning,
    scanStatus,
    countdowns,
    removeSignal,
    removeItem,
    clearItems,
  };
};
