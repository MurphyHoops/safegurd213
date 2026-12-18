import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ScannerItem } from '../components/Scanner/scannerTypes';
import { Position, PositionSide } from '../types';
import { binanceKlineWs, WsKlineUpdate } from '../services/binanceKlineWs';
import { klineMultiTfStore } from '../services/klineMultiTfStore';
import { fetchWithFallback } from '../services/apiService';
import { formatToBinanceSymbol, normalizeSymbol } from '../services/symbolUtils';
import {
  calcRealtimeChangePct,
  ExternalFilterDirection,
  GOLDEN_SURGE_CONFIG_EVENT,
  GOLDEN_SURGE_EXTERNAL_DIRECTION_EVENT,
  GoldenSurgeConfig,
  GoldenSurgeDirectionMode,
  GoldenSurgeRuntimeContext,
  GoldenSurgeTriggerEngine,
  goldenSurgeTimeframeToMs,
  publishGoldenSurgeRuntimeStatus,
  readExternalFilterDirection,
  readGoldenSurgeConfig,
  sanitizeExternalFilterDirection,
  toBinanceKlineInterval,
} from '../services/goldenSurgeEngine';

export interface UseGoldenSurgeRunnerParams {
  strategyId: string;
  runnerActive: boolean;
  isGlobalOpenEnabled: boolean;
  externalDirection?: ExternalFilterDirection;
  candidates: ScannerItem[];
  activePositions: Position[];
  currentPrices: Record<string, number>;
  directMode?: boolean;
  onLog?: (type: 'INFO' | 'SUCCESS' | 'WARNING' | 'DANGER', message: string) => void;
  isBlockedByRiskOrCooldown: (symbol: string) => boolean;
  onTriggerOpen: (payload: {
    symbol: string;
    side: 'LONG' | 'SHORT';
    directionMode: GoldenSurgeDirectionMode;
    externalDirection: ExternalFilterDirection;
    timeframe: string;
    changePct: number;
    thresholdPct: number;
    openTime: number;
    openPrice: number;
    currentPrice: number;
    reason: string;
  }) => Promise<boolean> | boolean;
}

interface CachedLiveBar {
  openTime: number;
  openPrice: number;
  closePrice: number;
}

const LOG_THROTTLE_MS = 60_000;
const STATUS_PUBLISH_THROTTLE_MS = 1_200;
const REST_WARMUP_DELAY_MS = 2_500;
const REST_SWEEP_INTERVAL_MS = 4_000;
const REST_PAIR_COOLDOWN_MS = 45_000;
const REST_MAX_PAIRS_PER_ROUND = 12;
const REST_PACING_MS = 350;

const REJECT_REASON_LABELS: Record<string, string> = {
  DIRECTION_NOT_ALLOWED: '方向被过滤',
  POSITION_ALREADY_EXISTS: '已有活跃持仓',
  RISK_OR_COOLDOWN_BLOCKED: '冷却/在途风控拦截',
  OPEN_REJECTED: '列表6风控或下单校验未通过',
  GLOBAL_OPEN_OFF: '策略/列表6总开关未开启',
};

export const useGoldenSurgeRunner = ({
  strategyId,
  runnerActive,
  isGlobalOpenEnabled,
  externalDirection,
  candidates,
  activePositions,
  currentPrices,
  directMode = false,
  onLog,
  isBlockedByRiskOrCooldown,
  onTriggerOpen,
}: UseGoldenSurgeRunnerParams): void => {
  const cleanStrategyId = (strategyId || 'strat-1').trim() || 'strat-1';
  const sourceKey = `golden_surge_${cleanStrategyId}`;

  const [config, setConfig] = useState<GoldenSurgeConfig>(() =>
    readGoldenSurgeConfig(cleanStrategyId)
  );
  const [externalDirState, setExternalDirState] = useState<ExternalFilterDirection>(() =>
    externalDirection !== undefined
      ? sanitizeExternalFilterDirection(externalDirection)
      : readExternalFilterDirection(cleanStrategyId)
  );

  // 策略切换或同页卡片/顶部筛选方向修改配置时即时同步
  useEffect(() => {
    setConfig(readGoldenSurgeConfig(cleanStrategyId));
    setExternalDirState(
      externalDirection !== undefined
        ? sanitizeExternalFilterDirection(externalDirection)
        : readExternalFilterDirection(cleanStrategyId)
    );

    const onConfigEvent = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (!detail || (detail.strategyId || 'strat-1') !== cleanStrategyId) return;
      setConfig(readGoldenSurgeConfig(cleanStrategyId));
    };

    const onExternalDirEvent = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (!detail || (detail.strategyId || 'strat-1') !== cleanStrategyId) return;
      setExternalDirState(sanitizeExternalFilterDirection(detail.externalDirection));
    };

    const onStorage = (e: StorageEvent) => {
      if (e.key === `GOLDEN_SURGE_CONFIG_${cleanStrategyId}`) {
        setConfig(readGoldenSurgeConfig(cleanStrategyId));
      }
      if (
        e.key === `SCANNER_LIST2_CONFIG_${cleanStrategyId}` ||
        (cleanStrategyId === 'strat-1' && e.key === 'SCANNER_LIST2_CONFIG')
      ) {
        setExternalDirState(readExternalFilterDirection(cleanStrategyId));
      }
    };

    window.addEventListener(GOLDEN_SURGE_CONFIG_EVENT, onConfigEvent);
    window.addEventListener(GOLDEN_SURGE_EXTERNAL_DIRECTION_EVENT, onExternalDirEvent);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(GOLDEN_SURGE_CONFIG_EVENT, onConfigEvent);
      window.removeEventListener(GOLDEN_SURGE_EXTERNAL_DIRECTION_EVENT, onExternalDirEvent);
      window.removeEventListener('storage', onStorage);
    };
  }, [cleanStrategyId]);

  useEffect(() => {
    if (externalDirection !== undefined) {
      setExternalDirState(sanitizeExternalFilterDirection(externalDirection));
    }
  }, [externalDirection]);

  const engineRef = useRef<GoldenSurgeTriggerEngine>(new GoldenSurgeTriggerEngine());
  const latestBarsRef = useRef<Map<string, CachedLiveBar>>(new Map());
  const lastEvaluatedTickRef = useRef<Map<string, string>>(new Map());
  const restAttemptedRef = useRef<Map<string, { bucket: number; at: number }>>(new Map());
  const logThrottleMapRef = useRef<Map<string, number>>(new Map());

  const wsFrameCountRef = useRef(0);
  const restSeededCountRef = useRef(0);
  const maxAbsChangeRef = useRef<{ abs: number; signed: number; symbol: string; resetAt: number }>({
    abs: 0,
    signed: 0,
    symbol: '',
    resetAt: Date.now(),
  });
  const lastRejectReasonRef = useRef<string | null>(null);
  const lastStatusPublishAtRef = useRef(0);

  const configRef = useRef(config);
  configRef.current = config;

  const externalDirectionRef = useRef<ExternalFilterDirection>(externalDirState);
  externalDirectionRef.current = externalDirState;

  const runnerActiveRef = useRef(runnerActive);
  runnerActiveRef.current = runnerActive;

  const isGlobalOpenEnabledRef = useRef(isGlobalOpenEnabled);
  isGlobalOpenEnabledRef.current = isGlobalOpenEnabled;

  const activePositionsRef = useRef(activePositions);
  activePositionsRef.current = activePositions;

  const currentPricesRef = useRef(currentPrices);
  currentPricesRef.current = currentPrices;

  const directModeRef = useRef(directMode);
  directModeRef.current = directMode;

  const onLogRef = useRef(onLog);
  onLogRef.current = onLog;

  const isBlockedRef = useRef(isBlockedByRiskOrCooldown);
  isBlockedRef.current = isBlockedByRiskOrCooldown;

  const onTriggerOpenRef = useRef(onTriggerOpen);
  onTriggerOpenRef.current = onTriggerOpen;

  const candidateSymbols = useMemo(() => {
    const set = new Set<string>();
    (candidates || []).forEach((c) => {
      if (c && c.symbol) {
        const norm = normalizeSymbol(c.symbol);
        if (norm) set.add(norm);
      }
    });
    return Array.from(set).sort();
  }, [candidates]);

  const candidateSymbolsRef = useRef<string[]>(candidateSymbols);
  candidateSymbolsRef.current = candidateSymbols;

  const candidateSymbolSetRef = useRef<Set<string>>(new Set());
  candidateSymbolSetRef.current = useMemo(() => new Set(candidateSymbols), [candidateSymbols]);

  const candidateSymbolsKey = candidateSymbols.join(',');
  const configTfsKey = (config.timeframes || []).join(',');

  const logThrottled = useCallback(
    (key: string, type: 'INFO' | 'SUCCESS' | 'WARNING' | 'DANGER', message: string) => {
      if (!onLogRef.current) return;
      const now = Date.now();
      const prev = logThrottleMapRef.current.get(key) || 0;
      if (now - prev < LOG_THROTTLE_MS) return;
      logThrottleMapRef.current.set(key, now);
      onLogRef.current(type, message);
    },
    []
  );

  const resolveCurrentBar = useCallback((sym: string, userTf: string, now: number): { openTime: number; openPrice: number } => {
    const binanceTf = toBinanceKlineInterval(userTf);
    const tfMs = goldenSurgeTimeframeToMs(userTf);
    if (!binanceTf || tfMs <= 0) return { openTime: 0, openPrice: 0 };
    const currentBucket = Math.floor(now / tfMs) * tfMs;
    const cached = latestBarsRef.current.get(`${sym}|${binanceTf}`);
    if (cached && cached.openTime === currentBucket && cached.openPrice > 0) {
      return { openTime: cached.openTime, openPrice: cached.openPrice };
    }
    const storeBar = klineMultiTfStore.getLatestKline(sym, binanceTf);
    if (storeBar && storeBar.time === currentBucket && storeBar.open > 0) {
      return { openTime: storeBar.time, openPrice: storeBar.open };
    }
    return { openTime: 0, openPrice: 0 };
  }, []);

  const publishStatus = useCallback(
    (force = false) => {
      const now = Date.now();
      if (!force && now - lastStatusPublishAtRef.current < STATUS_PUBLISH_THROTTLE_MS) {
        return;
      }
      lastStatusPublishAtRef.current = now;
      const cfg = configRef.current;
      const syms = candidateSymbolsRef.current;
      const tfs = cfg.timeframes || [];
      let readyPairCount = 0;
      const totalPairCount = syms.length * tfs.length;
      if (cfg.enabled && runnerActiveRef.current && totalPairCount > 0) {
        for (const sym of syms) {
          for (const tf of tfs) {
            const bar = resolveCurrentBar(sym, tf, now);
            if (bar.openTime > 0 && bar.openPrice > 0) readyPairCount += 1;
          }
        }
      }

      if (now - maxAbsChangeRef.current.resetAt > 60_000) {
        maxAbsChangeRef.current = { abs: 0, signed: 0, symbol: '', resetAt: now };
      }

      let stateLabel = '未开启';
      if (cfg.enabled) {
        if (!runnerActiveRef.current) stateLabel = '待机(非运行态)';
        else if (!isGlobalOpenEnabledRef.current) stateLabel = '待机(策略或列表6开关关闭)';
        else if (syms.length === 0) stateLabel = '待机(列表1无候选币)';
        else if (tfs.length === 0) stateLabel = '待机(未选K线周期)';
        else if (readyPairCount === 0) stateLabel = '同步K线开盘价中';
        else stateLabel = '实时监听中';
      }

      publishGoldenSurgeRuntimeStatus(cleanStrategyId, {
        strategyId: cleanStrategyId,
        enabled: cfg.enabled,
        runnerActive: runnerActiveRef.current,
        globalOpenEnabled: isGlobalOpenEnabledRef.current,
        candidateCount: syms.length,
        readyPairCount,
        totalPairCount,
        wsFrameCount: wsFrameCountRef.current,
        restSeededCount: restSeededCountRef.current,
        maxAbsChangePct: maxAbsChangeRef.current.abs > 0 ? maxAbsChangeRef.current.signed : null,
        maxChangeSymbol: maxAbsChangeRef.current.symbol || null,
        lastRejectReason: lastRejectReasonRef.current,
        stateLabel,
        updatedAt: now,
      });
    },
    [cleanStrategyId, resolveCurrentBar]
  );

  const trackAndEvaluate = useCallback(
    (sym: string, userTf: string, openTime: number, openPrice: number, currentPrice: number) => {
      const cfg = configRef.current;
      const changePct = calcRealtimeChangePct(openPrice, currentPrice);
      if (changePct !== null) {
        const now = Date.now();
        if (now - maxAbsChangeRef.current.resetAt > 60_000) {
          maxAbsChangeRef.current = { abs: 0, signed: 0, symbol: '', resetAt: now };
        }
        const abs = Math.abs(changePct);
        if (abs > maxAbsChangeRef.current.abs) {
          maxAbsChangeRef.current = {
            abs,
            signed: changePct,
            symbol: sym,
            resetAt: maxAbsChangeRef.current.resetAt,
          };
        }
      }

      const ctx: GoldenSurgeRuntimeContext = {
        isGlobalOpenEnabled: isGlobalOpenEnabledRef.current,
        externalDirection: externalDirectionRef.current,
        hasActivePosition: (s: string) => {
          const norm = normalizeSymbol(s);
          const globalSet: Set<string> | undefined =
            typeof window !== 'undefined' ? (window as any).ACTIVE_POSITIONS_SET : undefined;
          if (globalSet && globalSet.has(norm)) return true;
          return (activePositionsRef.current || []).some(
            (p) =>
              p &&
              normalizeSymbol(p.symbol) === norm &&
              (p.amount || 0) > 0 &&
              !p.isAmputatedToZero &&
              !p.isBeingClosed
          );
        },
        isBlockedByRiskOrCooldown: (s: string) => isBlockedRef.current(normalizeSymbol(s)),
        onTriggerOpen: (payload) =>
          onTriggerOpenRef.current({
            ...payload,
            openPrice,
            currentPrice,
          }),
      };

      void engineRef.current
        .evaluateKline(
          {
            symbol: sym,
            timeframe: userTf,
            openTime,
            openPrice,
            currentPrice,
          },
          cfg,
          ctx
        )
        .then((res) => {
          if (res.triggered) {
            lastRejectReasonRef.current = null;
            publishStatus(true);
            return;
          }
          if (res.reason && REJECT_REASON_LABELS[res.reason]) {
            const label = REJECT_REASON_LABELS[res.reason];
            lastRejectReasonRef.current = `${sym} [${userTf}] ${label}`;
            const pctStr = changePct !== null ? `${changePct >= 0 ? '+' : ''}${changePct.toFixed(2)}%` : '';
            logThrottled(
              `reject|${cleanStrategyId}|${sym}|${res.reason}`,
              'WARNING',
              `🪙 [黄金涨跌幅拦截] ${sym} (${userTf} ${pctStr}) 触发阈值但未开仓: ${label}`
            );
            publishStatus(false);
          }
        });
    },
    [cleanStrategyId, logThrottled, publishStatus]
  );

  // 状态变化及时广播（供 GoldenSurgeCard 实时显示状态）
  useEffect(() => {
    if (config.enabled && runnerActive && !isGlobalOpenEnabled) {
      logThrottled(
        `global_off|${cleanStrategyId}`,
        'WARNING',
        `🪙 [黄金涨跌幅待机] 策略(${cleanStrategyId})当前无法自动开仓：请确认策略已开启且列表6总开关与自动开仓开关处于开启状态。`
      );
    } else if (config.enabled && runnerActive && isGlobalOpenEnabled && candidateSymbols.length > 0 && config.timeframes.length > 0) {
      logThrottled(
        `active|${cleanStrategyId}|${candidateSymbols.length}|${configTfsKey}|${config.thresholdPct}`,
        'INFO',
        `🪙 [黄金涨跌幅监听启动] 候选 ${candidateSymbols.length} 币种 · 周期 ${config.timeframes.join('/')} · 阈值 ±${config.thresholdPct}%`
      );
    }
    publishStatus(true);
  }, [
    cleanStrategyId,
    config.enabled,
    config.thresholdPct,
    config.directionMode,
    configTfsKey,
    externalDirState,
    runnerActive,
    isGlobalOpenEnabled,
    candidateSymbols.length,
    logThrottled,
    publishStatus,
  ]);

  // 1. 按当前启用状态与候选池、选中周期同步 WS K 线流订阅（与 List 2 主流完全隔离）
  useEffect(() => {
    if (!runnerActive || !config.enabled || candidateSymbols.length === 0 || config.timeframes.length === 0) {
      binanceKlineWs.syncExtraSubscriptions(sourceKey, []);
      return;
    }

    const pairs: { symbol: string; tf: string }[] = [];
    const seenPairs = new Set<string>();
    for (const sym of candidateSymbols) {
      for (const rawTf of config.timeframes) {
        const binanceTf = toBinanceKlineInterval(rawTf);
        if (!binanceTf) continue;
        const k = `${sym}|${binanceTf}`;
        if (seenPairs.has(k)) continue;
        seenPairs.add(k);
        pairs.push({ symbol: sym, tf: binanceTf });
      }
    }

    binanceKlineWs.syncExtraSubscriptions(sourceKey, pairs);

    return () => {
      binanceKlineWs.syncExtraSubscriptions(sourceKey, []);
    };
  }, [sourceKey, runnerActive, config.enabled, candidateSymbolsKey, configTfsKey]);

  // 2. 接管实时 WS K 线流评估
  useEffect(() => {
    if (!runnerActive || !config.enabled) return;

    const unsubscribe = binanceKlineWs.addListener((update: WsKlineUpdate) => {
      const cfg = configRef.current;
      if (!cfg.enabled || !runnerActiveRef.current) return;

      const normSym = normalizeSymbol(update.symbol);
      if (!normSym || !candidateSymbolSetRef.current.has(normSym)) return;
      if (!Number.isFinite(update.open) || !Number.isFinite(update.close) || update.open <= 0 || update.close <= 0) {
        return;
      }

      const incomingTf = (update.tf || '').toLowerCase();
      latestBarsRef.current.set(`${normSym}|${incomingTf}`, {
        openTime: update.time,
        openPrice: update.open,
        closePrice: update.close,
      });

      const matchingUserTfs = (cfg.timeframes || []).filter(
        (userTf) => toBinanceKlineInterval(userTf) === incomingTf
      );
      if (matchingUserTfs.length === 0) return;

      wsFrameCountRef.current += 1;

      if (!isGlobalOpenEnabledRef.current) {
        publishStatus(false);
        return;
      }

      for (const userTf of matchingUserTfs) {
        trackAndEvaluate(normSym, userTf, update.time, update.open, update.close);
      }
      publishStatus(false);
    });

    const pruneTimer = setInterval(() => {
      engineRef.current.pruneOldKeys();
      const expireBefore = Date.now() - 10 * 60 * 1000;
      for (const [k, v] of restAttemptedRef.current.entries()) {
        if (v.at < expireBefore) restAttemptedRef.current.delete(k);
      }
      if (lastEvaluatedTickRef.current.size > 4000) {
        lastEvaluatedTickRef.current.clear();
      }
    }, 5 * 60 * 1000);

    return () => {
      unsubscribe();
      clearInterval(pruneTimer);
    };
  }, [runnerActive, config.enabled, publishStatus, trackAndEvaluate]);

  // 2.5. 低频轻量 REST 当前根 K 线兜底补齐：当代理环境直连 WS 不通或 WS 尚未推回某周期当前根 openPrice 时自动补齐
  useEffect(() => {
    if (!runnerActive || !config.enabled || !isGlobalOpenEnabled || candidateSymbols.length === 0 || config.timeframes.length === 0) {
      return;
    }

    let cancelled = false;
    let sweepInFlight = false;
    let sweepTimer: ReturnType<typeof setInterval> | null = null;

    const runRestBackfillSweep = async () => {
      if (cancelled || sweepInFlight) return;
      const cfg = configRef.current;
      if (!cfg.enabled || !runnerActiveRef.current || !isGlobalOpenEnabledRef.current) return;

      sweepInFlight = true;
      try {
        const now = Date.now();
        const syms = candidateSymbolsRef.current;
        const tfs = cfg.timeframes || [];
        const missing: { sym: string; binanceTf: string; currentBucket: number; userTfs: string[] }[] = [];
        const seenBinancePair = new Map<string, { sym: string; binanceTf: string; currentBucket: number; userTfs: string[] }>();

        for (const sym of syms) {
          for (const userTf of tfs) {
            const binanceTf = toBinanceKlineInterval(userTf);
            const tfMs = goldenSurgeTimeframeToMs(userTf);
            if (!binanceTf || tfMs <= 0) continue;
            const currentBucket = Math.floor(now / tfMs) * tfMs;
            const bar = resolveCurrentBar(sym, userTf, now);
            if (bar.openTime === currentBucket && bar.openPrice > 0) continue;

            const pairKey = `${sym}|${binanceTf}`;
            const attempted = restAttemptedRef.current.get(pairKey);
            if (attempted && attempted.bucket === currentBucket && now - attempted.at < REST_PAIR_COOLDOWN_MS) {
              continue;
            }
            const existing = seenBinancePair.get(pairKey);
            if (existing) {
              existing.userTfs.push(userTf);
            } else {
              const entry = { sym, binanceTf, currentBucket, userTfs: [userTf] };
              seenBinancePair.set(pairKey, entry);
              missing.push(entry);
            }
          }
        }

        if (missing.length === 0) return;

        const batch = missing.slice(0, REST_MAX_PAIRS_PER_ROUND);
        for (let i = 0; i < batch.length; i++) {
          if (cancelled || !configRef.current.enabled || !runnerActiveRef.current) break;
          const target = batch[i];
          const pairKey = `${target.sym}|${target.binanceTf}`;
          restAttemptedRef.current.set(pairKey, { bucket: target.currentBucket, at: Date.now() });

          try {
            const apiSym = formatToBinanceSymbol(target.sym);
            const url = `https://fapi.binance.com/fapi/v1/klines?symbol=${apiSym}&interval=${target.binanceTf}&limit=2&_t=${Date.now()}`;
            const res = await fetchWithFallback(
              url,
              { cache: 'no-store', timeout: 5000, priority: 'LOW' },
              (d) => Array.isArray(d),
              directModeRef.current
            );
            if (res.ok) {
              const raw = await res.json();
              if (Array.isArray(raw) && raw.length > 0) {
                for (let j = raw.length - 1; j >= 0; j--) {
                  const row = raw[j];
                  if (!Array.isArray(row) || row.length < 5) continue;
                  const openTime = Number(row[0]);
                  const openPrice = parseFloat(row[1]);
                  const closePrice = parseFloat(row[4]);
                  if (openTime === target.currentBucket && openPrice > 0 && closePrice > 0) {
                    latestBarsRef.current.set(pairKey, { openTime, openPrice, closePrice });
                    restSeededCountRef.current += 1;
                    const priceMap = currentPricesRef.current;
                    const livePrice = priceMap[target.sym] ?? priceMap[apiSym] ?? closePrice;
                    const evalPrice = Number.isFinite(livePrice) && livePrice > 0 ? livePrice : closePrice;
                    for (const uTf of target.userTfs) {
                      trackAndEvaluate(target.sym, uTf, openTime, openPrice, evalPrice);
                    }
                    publishStatus(false);
                    break;
                  }
                }
              }
            }
          } catch {
            // 忽略单次 REST 兜底失败，等待下一轮重试
          }

          if (i < batch.length - 1 && !cancelled) {
            await new Promise((r) => setTimeout(r, REST_PACING_MS));
          }
        }
      } finally {
        sweepInFlight = false;
      }
    };

    const warmupTimer = setTimeout(() => {
      if (!cancelled) {
        void runRestBackfillSweep();
        sweepTimer = setInterval(() => {
          void runRestBackfillSweep();
        }, REST_SWEEP_INTERVAL_MS);
      }
    }, REST_WARMUP_DELAY_MS);

    return () => {
      cancelled = true;
      clearTimeout(warmupTimer);
      if (sweepTimer) clearInterval(sweepTimer);
    };
  }, [
    runnerActive,
    config.enabled,
    isGlobalOpenEnabled,
    candidateSymbolsKey,
    configTfsKey,
    publishStatus,
    resolveCurrentBar,
    trackAndEvaluate,
  ]);

  // 3. 高频 Ticker 报价补充触发：确认当前K线已有开盘价后才标记已评估签名，且参数/方向变更立即重算
  useEffect(() => {
    const cfg = configRef.current;
    if (!runnerActive || !cfg.enabled || !isGlobalOpenEnabled || candidateSymbols.length === 0) {
      return;
    }

    const now = Date.now();
    const internalMode = cfg.directionMode ?? 'FOLLOW_FILTER';
    const externalDir = externalDirectionRef.current;

    for (const sym of candidateSymbols) {
      const livePrice = currentPrices[sym] ?? currentPrices[formatToBinanceSymbol(sym)];
      if (!Number.isFinite(livePrice) || livePrice <= 0) continue;

      for (const userTf of cfg.timeframes) {
        const { openTime, openPrice } = resolveCurrentBar(sym, userTf, now);
        if (openTime <= 0 || openPrice <= 0) {
          continue;
        }

        const evalSig = `${openTime}|${livePrice}|${cfg.thresholdPct}|${internalMode}|${externalDir}`;
        const tickKey = `${sym}|${userTf}`;
        if (lastEvaluatedTickRef.current.get(tickKey) === evalSig) {
          continue;
        }
        lastEvaluatedTickRef.current.set(tickKey, evalSig);

        trackAndEvaluate(sym, userTf, openTime, openPrice, livePrice);
      }
    }
    publishStatus(false);
  }, [
    runnerActive,
    config.enabled,
    config.thresholdPct,
    config.directionMode,
    configTfsKey,
    externalDirState,
    isGlobalOpenEnabled,
    candidateSymbols,
    currentPrices,
    publishStatus,
    resolveCurrentBar,
    trackAndEvaluate,
  ]);
};

export { PositionSide };
