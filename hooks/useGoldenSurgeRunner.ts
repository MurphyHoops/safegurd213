import { useEffect, useMemo, useRef, useState } from 'react';
import { ScannerItem } from '../components/Scanner/scannerTypes';
import { Position, PositionSide } from '../types';
import { binanceKlineWs, WsKlineUpdate } from '../services/binanceKlineWs';
import { klineMultiTfStore } from '../services/klineMultiTfStore';
import { normalizeSymbol } from '../services/symbolUtils';
import {
  ExternalFilterDirection,
  GOLDEN_SURGE_CONFIG_EVENT,
  GOLDEN_SURGE_EXTERNAL_DIRECTION_EVENT,
  GoldenSurgeConfig,
  GoldenSurgeDirectionMode,
  GoldenSurgeRuntimeContext,
  GoldenSurgeTriggerEngine,
  goldenSurgeTimeframeToMs,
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

export const useGoldenSurgeRunner = ({
  strategyId,
  runnerActive,
  isGlobalOpenEnabled,
  externalDirection,
  candidates,
  activePositions,
  currentPrices,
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
  const lastEvaluatedPriceRef = useRef<Map<string, number>>(new Map());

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

  const candidateSymbolSetRef = useRef<Set<string>>(new Set());
  candidateSymbolSetRef.current = useMemo(() => new Set(candidateSymbols), [candidateSymbols]);

  const candidateSymbolsKey = candidateSymbols.join(',');
  const configTfsKey = (config.timeframes || []).join(',');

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

  // 2. 构造运行时上下文并接管实时 K 线流评估
  useEffect(() => {
    if (!runnerActive || !config.enabled) return;

    const buildContext = (openPrice: number, currentPrice: number): GoldenSurgeRuntimeContext => ({
      isGlobalOpenEnabled: isGlobalOpenEnabledRef.current,
      externalDirection: externalDirectionRef.current,
      hasActivePosition: (sym: string) => {
        const norm = normalizeSymbol(sym);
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
      isBlockedByRiskOrCooldown: (sym: string) => {
        return isBlockedRef.current(normalizeSymbol(sym));
      },
      onTriggerOpen: (payload) => {
        return onTriggerOpenRef.current({
          ...payload,
          openPrice,
          currentPrice,
        });
      },
    });

    const unsubscribe = binanceKlineWs.addListener((update: WsKlineUpdate) => {
      const cfg = configRef.current;
      if (!cfg.enabled || !runnerActiveRef.current || !isGlobalOpenEnabledRef.current) return;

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

      const ctx = buildContext(update.open, update.close);
      for (const userTf of matchingUserTfs) {
        void engineRef.current.evaluateKline(
          {
            symbol: normSym,
            timeframe: userTf,
            openTime: update.time,
            openPrice: update.open,
            currentPrice: update.close,
          },
          cfg,
          ctx
        );
      }
    });

    const pruneTimer = setInterval(() => {
      engineRef.current.pruneOldKeys();
    }, 5 * 60 * 1000);

    return () => {
      unsubscribe();
      clearInterval(pruneTimer);
    };
  }, [runnerActive, config.enabled]);

  // 3. 高频 Ticker 报价补充触发：利用当前同一 K 线周期已确立的 openPrice 与最新实时价格秒级评估
  useEffect(() => {
    const cfg = configRef.current;
    if (!runnerActive || !cfg.enabled || !isGlobalOpenEnabled || candidateSymbols.length === 0) {
      return;
    }

    const now = Date.now();
    for (const sym of candidateSymbols) {
      const livePrice = currentPrices[sym];
      if (!Number.isFinite(livePrice) || livePrice <= 0) continue;

      const prevPrice = lastEvaluatedPriceRef.current.get(sym);
      if (prevPrice === livePrice) continue;
      lastEvaluatedPriceRef.current.set(sym, livePrice);

      for (const userTf of cfg.timeframes) {
        const binanceTf = toBinanceKlineInterval(userTf);
        const tfMs = goldenSurgeTimeframeToMs(userTf);
        if (!binanceTf || tfMs <= 0) continue;

        const currentBucket = Math.floor(now / tfMs) * tfMs;
        const cached = latestBarsRef.current.get(`${sym}|${binanceTf}`);
        let openTime = 0;
        let openPrice = 0;

        if (cached && cached.openTime === currentBucket && cached.openPrice > 0) {
          openTime = cached.openTime;
          openPrice = cached.openPrice;
        } else {
          const storeBar = klineMultiTfStore.getLatestKline(sym, binanceTf);
          if (storeBar && storeBar.time === currentBucket && storeBar.open > 0) {
            openTime = storeBar.time;
            openPrice = storeBar.open;
          }
        }

        if (openTime > 0 && openPrice > 0) {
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
                currentPrice: livePrice,
              }),
          };

          void engineRef.current.evaluateKline(
            {
              symbol: sym,
              timeframe: userTf,
              openTime,
              openPrice,
              currentPrice: livePrice,
            },
            cfg,
            ctx
          );
        }
      }
    }
  }, [runnerActive, config.enabled, isGlobalOpenEnabled, candidateSymbols, currentPrices]);
};

export { PositionSide };
