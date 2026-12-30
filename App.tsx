
import React, { useState, useEffect, useRef, useCallback } from 'react';
import { AppSettings, AccountData, Position, TradeLog, LogEntry, SystemEvent, PositionSide, SimulationSettings, TradeLogChartDefaults } from './types';
import { MarketSimulator } from './services/marketSimulator';
import Dashboard from './components/Dashboard';
import SettingsPanel from './components/SettingsPanel';
import { LogCenterModule } from './modules/log-center'; 
import TradeLogModal from './components/TradeLogModal';
import { ScannerDashboard } from './components/ScannerDashboard';
import { SaviorLab } from './components/SaviorLab';
import TrendHunterPanel from './components/TrendHunterPanel';
import UserManualModal from './components/UserManualModal';
import StrategyAdvisorWidget from './components/StrategyAdvisorWidget';
import { fetchWithFallback } from './services/apiService'; 
import { audioService } from './services/audioService';
import { logger } from './services/monitor/monitorService';
import { MarketProvider } from './store/MarketContext';
import { BackgroundTimer } from './services/backgroundTask'; 
import { ErrorBoundary } from './components/ErrorBoundary';
import { usePersistedState } from './hooks/usePersistedState';
import { binanceWs } from './services/binanceWs';
import { okxPublicWs } from './services/okxPublicWs';
import { normalizeSymbol, normalizePriceKey, resolvePrice, isMajorCoin, isMemeScaledCoin } from './services/symbolUtils';
import { priceRegistry } from './services/priceRegistry';
import { browserKeepAlive } from './services/browserKeepAlive';
import { positionKlineStore } from './services/positionKlineStore';
import type { StaircaseLiveOrderRequest, StaircaseLiveOrderResult } from './services/staircaseHedge/simBridge';
import type { HedgeCycleState } from './services/staircaseHedge/strategyEngine';
import KlineChartModal from './components/KlineChartModal';
import { FuseAlertModal, FuseAlertData } from './components/FuseAlertModal';
import { IpChangeAlertModal, IpChangeAlertData } from './components/IpChangeAlertModal';
import IpOutageAlertModal from './components/IpOutageAlertModal';
import { startHeartbeatWatchdog, recordFlightAction, recordFlightActionThrottled, getFlightBuffer } from './services/flightRecorder';
import { startClientForensicProbe } from './services/clientForensicProbe';
import { CrashRecoveryModal, CrashDumpRecord } from './components/CrashRecoveryModal';
import { RefreshCw, ShieldAlert, Loader2, Zap, Trash2 } from 'lucide-react';
import {
    getIpWhitelist,
    isIpInWhitelist,
    recordOrRefreshIp,
    canTriggerIpAlert,
    markIpAlertTriggered,
    hydrateIpWhitelistFromServer,
    syncIpWhitelistToServer,
    SKIPPED_IP_SESSION_KEY,
    IP_WHITELIST_UPDATED_EVENT
} from './services/ipWhitelistService';
import { 
    setBinanceLogSink, 
    installBinanceFetchInterceptor, 
    logBinancePushEvent, 
    logBinanceOutboundRequest, 
    logBinanceInboundResponse, 
    translateBinanceError, 
    formatCoin,
    binanceFetch
} from './services/binanceLogger';

// 🔒 @LOCKED: 模块内部直接绑定币安审计 Fetch，防范特定浏览器/iframe环境对 window.fetch 的只读限制
import { resolveApiUrl } from './src/utils/apiFetch';
const fetch: typeof binanceFetch = (input, init) => {
    const resolved = typeof input === 'string' && input.startsWith('/api/') ? resolveApiUrl(input) : input;
    return binanceFetch(resolved as RequestInfo | URL, init);
};
const resolveWsUrl = (path = ''): string => {
    if (typeof window === 'undefined' || !window.location) return `ws://127.0.0.1:3000${path}`;
    if (window.location.protocol === 'file:' || !window.location.origin.startsWith('http')) {
        return `ws://127.0.0.1:3000${path}`;
    }
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${protocol}//${window.location.host}${path}`;
};

import { DEFAULT_SETTINGS } from './config/defaultSettings';

import { deepMerge, loadState, saveState, saveStateDebounced } from './utils/persistence';
import { copySignalEngine, MainAccountBridgeAdapter } from './src/copySignal/copySignalEngine';
import { copySignalStore } from './src/copySignal/copySignalStore';
import { scoutLiveConsumer } from './src/copySignal/scoutLiveConsumer';
import {
    OpenChannelSource,
    checkChannelMutexBeforeOpen,
    collectActivePositionChannelsForSymbol,
    shouldEmitChannelMutexLog
} from './services/channelMutexGuard';
import {
    buildScoutMonitorSyncBundle,
    DEFAULT_EXTRA_CONFIG,
    loadProExtrasMap
} from './components/ScoutConfigPanel';
import {
    computeMainAccountSingleOrderSizing,
    isMainScoutSignalSourceAllowed,
    isMainTargetScoutAllowed,
    loadMainAccountControl,
    MAIN_ACCOUNT_DEFAULT_LEVERAGE
} from './components/scout/scoutOpenParamsStorage';
import { dualExchangeWsClient } from './src/realtime/dualExchangeWsClient';
import { scoutRealtimeEventBus } from './src/realtime/scoutRealtimeEventBus';
import { scoutSseClient } from './src/realtime/scoutSseClient';
import {
    clearApiRateLimit,
    fetchServerIpShared,
    isApiRateLimited,
    isGatewayRateLimited,
    markApiRateLimited,
    markGatewayRateLimited,
    parseRetryAfterMs,
    resilientFetch
} from './src/utils/apiFetch';
import { sanitizeApiCredential } from './utils/binanceIpWhitelist';

const arePositionsEqual = (prev: Position[], next: Position[]): boolean => {
    if (prev.length !== next.length) return false;
    for (let i = 0; i < prev.length; i++) {
        const p = prev[i];
        const n = next[i];
        if (
            p.entryId !== n.entryId ||
            p.symbol !== n.symbol ||
            p.side !== n.side ||
            p.exchange !== n.exchange ||
            p.amount !== n.amount ||
            p.entryPrice !== n.entryPrice ||
            p.markPrice !== n.markPrice ||
            p.liquidationPrice !== n.liquidationPrice ||
            p.leverage !== n.leverage ||
            p.isBeingClosed !== n.isBeingClosed ||
            p.unrealizedPnL !== n.unrealizedPnL ||
            p.isHedged !== n.isHedged ||
            p.mainPositionId !== n.mainPositionId ||
            p.isReopened !== n.isReopened ||
            p.reopenCount !== n.reopenCount ||
            p.cumulativeHedgeProfit !== n.cumulativeHedgeProfit ||
            p.cumulativeHedgeLoss !== n.cumulativeHedgeLoss ||
            p.cumulativeAmputationLoss !== n.cumulativeAmputationLoss ||
            p.cumulativeAmputationProfit !== n.cumulativeAmputationProfit ||
            p.maxPnLPercent !== n.maxPnLPercent ||
            JSON.stringify(p.customProfitSettings) !== JSON.stringify(n.customProfitSettings)
        ) {
            return false;
        }
    }
    return true;
};

const AppContent: React.FC = () => {

    const [settings, setSettings] = useState<AppSettings>(() => {
        try {
            console.log("[Boot] Loading settings...");
            logger.info('BOOT', '正在加载系统设置...');
            return loadState('SAVIOR_SETTINGS', DEFAULT_SETTINGS);
        } catch (e) {
            console.error("[Boot] Settings load crash", e);
            return DEFAULT_SETTINGS;
        }
    });

    const [account, setAccount] = useState<AccountData>(() => {
        try {
            console.log("[Boot] Loading account data...");
            const savedSettings = loadState<any>('SAVIOR_SETTINGS', null);
            const isReal = savedSettings?.system?.realTrading;
            const key = isReal ? 'SAVIOR_ACCOUNT_LIVE' : 'SAVIOR_ACCOUNT_SIM';
            const fallbackKey = 'SAVIOR_ACCOUNT';
            const raw = loadState<any>(key, loadState<any>(fallbackKey, { marginBalance: 10000, totalBalance: 10000, maintenanceMargin: 0, marginRatio: 999 }));
            return {
                ...raw,
                marginBalance: typeof raw?.marginBalance === 'number' && !isNaN(raw.marginBalance) ? raw.marginBalance : 10000,
                totalBalance: typeof raw?.totalBalance === 'number' && !isNaN(raw.totalBalance) ? raw.totalBalance : 10000,
                maintenanceMargin: typeof raw?.maintenanceMargin === 'number' && !isNaN(raw.maintenanceMargin) ? raw.maintenanceMargin : 0,
                marginRatio: typeof raw?.marginRatio === 'number' && !isNaN(raw.marginRatio) ? raw.marginRatio : 999
            };
        } catch (e) {
            console.error("[Boot] Account load crash", e);
            return { marginBalance: 10000, totalBalance: 10000, maintenanceMargin: 0, marginRatio: 999 };
        }
    });

    const [positions, setPositions] = useState<Position[]>(() => {
        try {
            console.log("[Boot] Loading positions...");
            const savedSettings = loadState<any>('SAVIOR_SETTINGS', null);
            const isReal = savedSettings?.system?.realTrading;
            const key = isReal ? 'SAVIOR_POSITIONS_LIVE' : 'SAVIOR_POSITIONS_SIM';
            const fallbackKey = 'SAVIOR_POSITIONS';
            const rawPrimary = typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
            let saved: Position[] = [];

            if (rawPrimary !== null) {
                // Primary mode key explicitly exists (even if '[]' after batch close) — respect it as authoritative and do NOT fallback to stale altKey
                saved = loadState<Position[]>(key, []);
            } else {
                saved = loadState<Position[]>(fallbackKey, []);
                if (!Array.isArray(saved) || saved.length === 0) {
                    const altKey = isReal ? 'SAVIOR_POSITIONS_SIM' : 'SAVIOR_POSITIONS_LIVE';
                    const altSaved = loadState<Position[]>(altKey, []);
                    if (Array.isArray(altSaved) && altSaved.length > 0) {
                        saved = altSaved;
                    }
                }
            }
            if (!Array.isArray(saved)) return [];

            // Read recently closed graveyard keys & last batch close timestamp:
            let recentlyClosedMap = new Map<string, number>();
            let lastBatchCloseTs = 0;
            try {
                lastBatchCloseTs = Number(localStorage.getItem('SAVIOR_LAST_BATCH_CLOSE_TS') || 0);
                const closedSaved = localStorage.getItem('SAVIOR_RECENTLY_CLOSED_KEYS');
                if (closedSaved) {
                    const parsed = JSON.parse(closedSaved);
                    if (Array.isArray(parsed)) {
                        const now = Date.now();
                        parsed.forEach(([k, ts]: [string, number]) => {
                            if (now - ts < 43200000) { // 12 hours graveyard memory
                                recentlyClosedMap.set(k, ts);
                            }
                        });
                    }
                }
            } catch (e) {}

            return saved
                .filter(p => p && typeof p === 'object' && p.symbol && (p.amount || 0) > 0.0001 && !p.isBeingClosed && !p.isAmputatedToZero)
                .filter(p => {
                    const cleanSym = normalizeSymbol(p.symbol);
                    const lookupKey = `${cleanSym}_${p.side}`;
                    const closedTs = Math.max(
                        recentlyClosedMap.get(lookupKey) || 0,
                        recentlyClosedMap.get(cleanSym) || 0,
                        lastBatchCloseTs
                    );
                    // Suppress if there is a recorded close timestamp AND the position has no entryTime or was entered BEFORE/AT that close
                    if (closedTs > 0 && (!p.entryTime || p.entryTime <= closedTs)) {
                        console.log(`[Boot Filter] Suppressing genuinely stale closed position ${cleanSym} (${p.side}), closed at ${closedTs}, entered at ${p.entryTime || 0}`);
                        return false;
                    }
                    return true;
                })
                .map(p => ({
                    ...p,
                    symbol: normalizeSymbol(p.symbol || ''),
                    amount: Number(p.amount) || 0,
                    entryPrice: Number(p.entryPrice) || 0,
                    markPrice: Number(p.markPrice) || Number(p.entryPrice) || 0,
                    unrealizedPnL: Number(p.unrealizedPnL) || 0,
                    unrealizedPnLPercentage: Number(p.unrealizedPnLPercentage) || 0,
                    cumulativeAmputationLoss: Number(p.cumulativeAmputationLoss) || 0,
                    cumulativeHedgeLoss: Number(p.cumulativeHedgeLoss) || 0,
                }));
        } catch (e) {
            console.error("[Boot] Positions load crash", e);
            return [];
        }
    });

    const [logs, setLogs] = useState<LogEntry[]>(() => {
        try {
            console.log("[Boot] Loading logs...");
            const saved = loadState<LogEntry[]>('SAVIOR_LOGS', []);
            // Revive dates safely (capped to 500 Ring Buffer)
            return (saved.slice(0, 500) as LogEntry[]).map(l => {
                if (!l || typeof l !== 'object') return null;
                return { ...l, timestamp: new Date(l.timestamp || Date.now()) };
            }).filter(Boolean) as LogEntry[];
        } catch (e) {
            console.error("[Boot] Logs load crash", e);
            return [];
        }
    });
    const [tradeLogs, setTradeLogs] = useState<TradeLog[]>(() => {
        try {
            console.log("[Boot] Loading trade logs...");
            const savedSettings = loadState<any>('SAVIOR_SETTINGS', null);
            const isReal = savedSettings?.system?.realTrading;
            const key = isReal ? 'SAVIOR_TRADELOGS_LIVE' : 'SAVIOR_TRADELOGS_SIM';
            const fallbackKey = 'SAVIOR_TRADELOGS';
            const saved = loadState<TradeLog[]>(key, loadState<TradeLog[]>(fallbackKey, []));
            if (!Array.isArray(saved)) return [];
            return saved.filter(l => l !== null && typeof l === 'object');
        } catch (e) {
            console.error("[Boot] Trade logs load crash", e);
            return [];
        }
    });
    const [systemEvents, setSystemEvents] = useState<SystemEvent[]>([]);
    const [realPrices, setRealPrices] = useState<Record<string, number>>({});
    const lastUiUpdateRef = useRef<number>(0);
    const lastInstantTickRef = useRef<number>(0);
    const priceBufferRef = useRef<Record<string, number>>({});
    const simulatorBootTimeRef = useRef<number>(Date.now());
    const [networkStatus, setNetworkStatus] = useState<'healthy' | 'delayed' | 'disconnected'>('disconnected');
    const [backtestPositions, setBacktestPositions] = useState<Position[]>([]);
    const [binanceRealPositions, setBinanceRealPositions] = useState<Position[]>([]);
    const [rawExchangePositions, setRawExchangePositions] = useState<Position[]>([]);
    const [crashRecoveryData, setCrashRecoveryData] = useState<{ crash: CrashDumpRecord; actions: any[] } | null>(null);
    
    const handleBacktestPositionsUpdate = useCallback((newPos: Position[]) => {
        setTimeout(() => {
            setBacktestPositions(prev => {
                if (JSON.stringify(prev) === JSON.stringify(newPos)) {
                    return prev;
                }
                return newPos;
            });
        }, 0);
    }, []);
    
    // Stabilize positions array to prevent infinite loops in effects
    const combinedPositions = React.useMemo(() => {
        const safePositions = Array.isArray(positions) ? positions : [];
        const safeBacktestPositions = Array.isArray(backtestPositions) ? backtestPositions : [];
        const isOkxSimActive = !!settings.system.okxSimulated && (settings.system.activeExchange || 'BINANCE') === 'OKX';
        if (settings.system.realTrading || isOkxSimActive) {
            return safePositions.filter(p => p && (p.amount || 0) > 0.0001 && !p.isAmputatedToZero && !p.isBeingClosed);
        }
        return [...safePositions, ...safeBacktestPositions].filter(p => p && (p.amount || 0) > 0.0001 && !p.isAmputatedToZero && !p.isBeingClosed);
    }, [settings.system.realTrading, settings.system.okxSimulated, settings.system.activeExchange, positions, backtestPositions]);

    // 🛡️ 交易日志专用持仓快照：保留 0.1 U 等极小残值（只要 > 0 即视为未完全平仓），防止残值仓位在日志中被误标为“已完结仓位”
    const tradeLogPositions = React.useMemo(() => {
        const safePositions = Array.isArray(positions) ? positions : [];
        const safeBacktestPositions = Array.isArray(backtestPositions) ? backtestPositions : [];
        const safeRawExchangePositions = Array.isArray(rawExchangePositions) ? rawExchangePositions : [];
        const isOkxSimActive = !!settings.system.okxSimulated && (settings.system.activeExchange || 'BINANCE') === 'OKX';
        const baseList = (settings.system.realTrading || isOkxSimActive)
            ? safePositions
            : [...safePositions, ...safeBacktestPositions];
        const mergedMap = new Map<string, Position>();
        for (const p of baseList) {
            if (!p || (p.amount || 0) <= 0 || p.isAmputatedToZero || p.isBeingClosed) continue;
            const key = `${p.exchange || 'BINANCE'}_${normalizeSymbol(p.symbol)}_${p.side}`;
            mergedMap.set(key, p);
        }
        if (settings.system.realTrading || isOkxSimActive) {
            for (const ep of safeRawExchangePositions) {
                if (!ep || (ep.amount || 0) <= 0 || ep.isAmputatedToZero || ep.isBeingClosed) continue;
                const key = `${ep.exchange || 'BINANCE'}_${normalizeSymbol(ep.symbol)}_${ep.side}`;
                if (!mergedMap.has(key)) {
                    mergedMap.set(key, ep);
                }
            }
        }
        return Array.from(mergedMap.values());
    }, [settings.system.realTrading, settings.system.okxSimulated, settings.system.activeExchange, positions, backtestPositions, rawExchangePositions]);

    // ⚡ 全局持仓 Set 同步供全系统 O(1) 检索
    useEffect(() => {
        try {
            const set = new Set<string>();
            for (let i = 0; i < combinedPositions.length; i++) {
                const p = combinedPositions[i];
                if (p && p.symbol) {
                    set.add(normalizeSymbol(p.symbol));
                }
            }
            (window as any).ACTIVE_POSITIONS_SET = set;
        } catch (_) {}
    }, [combinedPositions]);

    const logsPendingRef = useRef<LogEntry[]>([]);
    const lastLogUpdateRef = useRef<number>(0);
    const logBufferTimerRef = useRef<any>(null);
    const logDiskQueueRef = useRef<Array<{ timestamp: number; type: LogEntry['type']; message: string; category?: string; chainId?: string }>>([]);
    const logDiskFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const flushLogDiskQueue = useCallback((useBeacon = false) => {
        if (logDiskFlushTimerRef.current !== null) {
            clearTimeout(logDiskFlushTimerRef.current);
            logDiskFlushTimerRef.current = null;
        }
        if (logDiskQueueRef.current.length === 0) return;
        if (isApiRateLimited('logger-stream')) {
            // 429 冷却期内仅保留最近 50 条待落盘，避免无界增长与重复刺激网关
            if (logDiskQueueRef.current.length > 50) {
                logDiskQueueRef.current = logDiskQueueRef.current.slice(-50);
            }
            return;
        }
        const batch = logDiskQueueRef.current.splice(0, logDiskQueueRef.current.length);
        try {
            const payload = JSON.stringify(batch);
            if (useBeacon && typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
                const blob = new Blob([payload], { type: 'application/json' });
                navigator.sendBeacon('/api/logger/stream', blob);
                return;
            }
            if (typeof fetch !== 'undefined') {
                fetch('/api/logger/stream', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: payload
                })
                    .then((res) => {
                        if (res.status === 429) {
                            markApiRateLimited('logger-stream', res, 15000, 60000);
                        } else if (res.ok) {
                            clearApiRateLimit('logger-stream');
                        }
                    })
                    .catch(() => {});
            }
        } catch (_) {}
    }, []);

    useEffect(() => {
        const handleFlushOnExit = () => flushLogDiskQueue(true);
        window.addEventListener('pagehide', handleFlushOnExit);
        window.addEventListener('beforeunload', handleFlushOnExit);
        return () => {
            window.removeEventListener('pagehide', handleFlushOnExit);
            window.removeEventListener('beforeunload', handleFlushOnExit);
            flushLogDiskQueue(false);
        };
    }, [flushLogDiskQueue]);

    // 🛡️ [STREAM LOG TO DISK]: 微批次合并异步落盘到后台磁盘 trading_audit.log（2s 或满 10 条发 1 次，避免突发日志打满网关 429）
    const streamLogToDisk = useCallback((entry: LogEntry) => {
        try {
            logDiskQueueRef.current.push({
                timestamp: entry.timestamp instanceof Date ? entry.timestamp.getTime() : Date.now(),
                type: entry.type,
                message: entry.message,
                category: entry.category,
                chainId: entry.chainId
            });
            if (logDiskQueueRef.current.length > 100) {
                logDiskQueueRef.current = logDiskQueueRef.current.slice(-100);
            }
            if (logDiskQueueRef.current.length >= 10 && !isApiRateLimited('logger-stream')) {
                flushLogDiskQueue(false);
                return;
            }
            if (logDiskFlushTimerRef.current === null) {
                logDiskFlushTimerRef.current = setTimeout(() => {
                    logDiskFlushTimerRef.current = null;
                    flushLogDiskQueue(false);
                }, 2000);
            }
        } catch (_) {}
    }, [flushLogDiskQueue]);

    const updateLogsFromBuffer = useCallback(() => {
        if (logsPendingRef.current.length === 0) return;
        
        const batch = [...logsPendingRef.current];
        logsPendingRef.current = [];
        lastLogUpdateRef.current = Date.now();

        // 🔒 [100条硬上限 Ring Buffer]: 内存中仅保留最近 100 条日志，大幅度削减内存开销与 DOM 调和压力
        setLogs(prev => [...batch, ...prev].slice(0, 100));
    }, []);

    const handleLog = useCallback((type: 'INFO' | 'SUCCESS' | 'WARNING' | 'DANGER', message: string, immediate = false, extraMeta?: Partial<LogEntry>) => {
        // 自动解析链路 Chain ID
        let detectedChainId = extraMeta?.chainId;
        if (!detectedChainId) {
            const chainMatch = message.match(/CHAIN-[A-Z0-9]+-[0-9]+/i) || message.match(/CHAIN_[A-Z0-9]+_[0-9]+/i);
            if (chainMatch) detectedChainId = chainMatch[0];
        }

        // 自动解析分类 Category
        let detectedCategory = extraMeta?.category;
        if (!detectedCategory) {
            if (type === 'DANGER' || message.includes('异常') || message.includes('拒绝') || message.includes('报错') || message.includes('拦截')) {
                detectedCategory = 'ERROR';
            } else if (message.includes('实现盈亏') || message.includes('毛盈亏') || message.includes('纯利') || message.includes('平仓')) {
                detectedCategory = 'PNL';
            } else if (message.includes('对冲') || message.includes('断臂') || message.includes('砍仓') || message.includes('补仓') || message.includes('救赎') || message.includes('净敞口')) {
                detectedCategory = 'HEDGE';
            } else if (message.includes('【手动') || message.includes('手动操作') || message.includes('手动市价')) {
                detectedCategory = 'MANUAL';
            } else if (message.includes('【自动') || message.includes('策略信号') || message.includes('自动策略')) {
                detectedCategory = 'AUTO';
            } else {
                detectedCategory = 'ALL';
            }
        }

        const newEntry: LogEntry = {
            id: Date.now().toString() + Math.random(),
            timestamp: new Date(),
            type,
            message,
            category: detectedCategory,
            chainId: detectedChainId,
            ...extraMeta
        };

        // 1. 同步流式落盘到本地持久化文件 trading_audit.log
        streamLogToDisk(newEntry);

        // 2. 区分【真正成交/开平仓动作】与【高频未触发/常规巡检日志】
        const isRoutineCheck = message.includes('未触发') || message.includes('巡检') || message.includes('心跳');
        const isRealTradeExecution = !isRoutineCheck && (
            immediate || 
            message.includes('开仓') || 
            message.includes('平仓') || 
            message.includes('已触发') || 
            message.includes('补仓') || 
            message.includes('砍仓') || 
            message.includes('清仓') || 
            message.includes('断臂') || 
            message.includes('救赎') || 
            message.includes('币安') || 
            message.includes('成交') || 
            message.includes('订单')
        );

        if (isRealTradeExecution) {
            // 🔒 [真实交易穿透] 关键成交动作直推 UI，限制在 100 条 Ring Buffer
            setLogs(prev => [newEntry, ...prev].slice(0, 100));
            lastLogUpdateRef.current = Date.now();
            return;
        }

        // 常规审计日志进入微批次缓冲队列，250ms 批量合并更新一次
        logsPendingRef.current.unshift(newEntry);
        // 🔒 [硬上限内存队列]: 防止短时间内大量日志瞬间挤占 V8 堆内存
        if (logsPendingRef.current.length > 100) {
            logsPendingRef.current.length = 100;
        }
        
        const now = Date.now();
        if (now - lastLogUpdateRef.current > 250) {
            if (logBufferTimerRef.current) clearTimeout(logBufferTimerRef.current);
            logBufferTimerRef.current = setTimeout(() => {
                updateLogsFromBuffer();
            }, 50);
        }
    }, [updateLogsFromBuffer, streamLogToDisk]);

    // 🔒 @LOCKED: 币安全域请求与响应中文日志审计注册与浏览器专属防挂起保活启动
    useEffect(() => {
        setBinanceLogSink(handleLog);
        installBinanceFetchInterceptor();
        browserKeepAlive.init();
    }, [handleLog]);

    // 补偿定时器：物理解耦，使用 tradeLogsRef 规避 tradeLogs 变动反复重启定时器，并借助空闲时间片执行避免阻塞 5 分钟整点主线程
    useEffect(() => {
        let scheduledTaskId: any = null;
        let usesIdleCallback = false;

        const interval = setInterval(() => {
            const runVerify = () => {
                scheduledTaskId = null;
                recordFlightActionThrottled('RISK_RECONCILE_START', {
                    source: 'App:5mVerifyPositions',
                    posCount: positionsRef.current?.length || 0
                }, 30000);
                simulatorRef.current?.verifyPositions(tradeLogsRef.current);
            };

            if (typeof (window as any).requestIdleCallback === 'function' && (typeof document === 'undefined' || !document.hidden)) {
                usesIdleCallback = true;
                scheduledTaskId = (window as any).requestIdleCallback(runVerify, { timeout: 2000 });
            } else {
                usesIdleCallback = false;
                scheduledTaskId = setTimeout(runVerify, 0);
            }
        }, 5 * 60 * 1000);

        return () => {
            clearInterval(interval);
            if (scheduledTaskId !== null) {
                if (usesIdleCallback && typeof (window as any).cancelIdleCallback === 'function') {
                    (window as any).cancelIdleCallback(scheduledTaskId);
                } else {
                    clearTimeout(scheduledTaskId);
                }
            }
        };
    }, []);

    // 🛡️ [7x24 内存与长跑定时清扫守护]: 每 2 分钟清理过期开仓保护锁并限制系统事件长度，防止长跑膨胀
    useEffect(() => {
        const housekeepingTimer = setInterval(() => {
            try {
                const now = Date.now();
                recentlyOpenedPositionsRef.current.forEach((ts, key) => {
                    if (now - ts > 10 * 60 * 1000) {
                        recentlyOpenedPositionsRef.current.delete(key);
                    }
                });
                setSystemEvents(prev => (prev.length > 100 ? prev.slice(0, 100) : prev));
            } catch (_) {}
        }, 120000);
        return () => clearInterval(housekeepingTimer);
    }, []);

    useEffect(() => {
        const timer = setInterval(() => {
            if (logsPendingRef.current.length > 0) {
                updateLogsFromBuffer();
            }
        }, 1000);
        return () => clearInterval(timer);
    }, [updateLogsFromBuffer]);

    const [isSimulating, setIsSimulating] = usePersistedState('SAVIOR_IS_SIMULATING', false);
    
    // --- SAFEGUARD: FORCE DISABLE SIMULATION IN REAL TRADING MODE ---
    useEffect(() => {
        if (settings.system.realTrading && isSimulating) {
            setIsSimulating(false);
            handleLog('WARNING', '⚠️ 当前已启用实盘交易模式！为了确保您的真实资金与交易绝对安全，系统已自动停用并锁定本地模拟仿真引擎。');
        }
    }, [settings.system.realTrading, isSimulating, setIsSimulating, handleLog]);
    const [showLogs, setShowLogs] = useState(true);
    const [logPanelHeight, setLogPanelHeight] = usePersistedState<number>('SAVIOR_LOG_PANEL_HEIGHT', 220);
    const isDraggingLogPanelRef = useRef<boolean>(false);
    const logDragStartYRef = useRef<number>(0);
    const logDragStartHeightRef = useRef<number>(220);

    const handleLogPanelMouseDown = useCallback((e: React.MouseEvent) => {
        e.preventDefault();
        isDraggingLogPanelRef.current = true;
        logDragStartYRef.current = e.clientY;
        logDragStartHeightRef.current = logPanelHeight;

        const handleMouseMove = (moveEvent: MouseEvent) => {
            if (!isDraggingLogPanelRef.current) return;
            const deltaY = moveEvent.clientY - logDragStartYRef.current;
            // 向上拖拽 (deltaY < 0) => 高度变大；向下拖拽 (deltaY > 0) => 高度变小
            const newHeight = Math.min(Math.max(logDragStartHeightRef.current - deltaY, 120), 750);
            setLogPanelHeight(newHeight);
        };

        const handleMouseUp = () => {
            isDraggingLogPanelRef.current = false;
            window.removeEventListener('mousemove', handleMouseMove);
            window.removeEventListener('mouseup', handleMouseUp);
        };

        window.addEventListener('mousemove', handleMouseMove);
        window.addEventListener('mouseup', handleMouseUp);
    }, [logPanelHeight, setLogPanelHeight]);
    const [showTradeLogModal, setShowTradeLogModal] = useState(false);
    const [tradeLogSearchSymbol, setTradeLogSearchSymbol] = useState<string>('');
    const [fuseAlertData, setFuseAlertData] = useState<FuseAlertData | null>(null);
    const [ipChangeAlertData, setIpChangeAlertData] = useState<IpChangeAlertData | null>(null);
    const [currentServerIp, setCurrentServerIp] = useState<string>('');
    const [ipWhitelistState, setIpWhitelistState] = useState<string[]>(() => getIpWhitelist());
    const [unconfirmedNewIp, setUnconfirmedNewIp] = useState<string>('');
    const skippedIpRef = useRef<string>(typeof window !== 'undefined' ? (sessionStorage.getItem(SKIPPED_IP_SESSION_KEY) || '') : '');

    const isBinanceRealMode = Boolean(settings.system.realTrading && (settings.system.activeExchange || 'BINANCE') !== 'OKX');
    const isIpUnconfirmed = Boolean(
        isBinanceRealMode &&
        currentServerIp &&
        (unconfirmedNewIp === currentServerIp || (ipWhitelistState.length > 0 && !isIpInWhitelist(currentServerIp)))
    );

    // --- FUSE ALERT EVENT LISTENER ---
    useEffect(() => {
        const handleFuseAlert = (e: any) => {
            if (e.detail) {
                setFuseAlertData(e.detail);
            }
        };
        window.addEventListener('savior_fuse_alert', handleFuseAlert);
        return () => {
            window.removeEventListener('savior_fuse_alert', handleFuseAlert);
        };
    }, []);

    // --- SYNC 35-IP LRU WHITELIST & MODE FLAG WITH SERVER ---
    const ipWhitelistHydratedRef = useRef<boolean>(false);
    useEffect(() => {
        let cancelled = false;
        const onWhitelistUpdated = (e: any) => {
            const nextPool = Array.isArray(e?.detail?.pool) ? e.detail.pool : getIpWhitelist();
            setIpWhitelistState(nextPool);
            if (nextPool.length === 0) {
                setUnconfirmedNewIp('');
            }
        };
        window.addEventListener(IP_WHITELIST_UPDATED_EVENT, onWhitelistUpdated);
        // 启动错峰 2.8s 再拉取并同步白名单，避免首帧并发触发 HTTP 429
        const hydrateTimer = setTimeout(() => {
            if (cancelled) return;
            hydrateIpWhitelistFromServer().then((merged) => {
                if (cancelled) return;
                ipWhitelistHydratedRef.current = true;
                setIpWhitelistState(merged);
                void syncIpWhitelistToServer(
                    merged,
                    Boolean(settingsRef.current.system.realTrading && (settingsRef.current.system.activeExchange || 'BINANCE') !== 'OKX')
                );
            }).catch(() => {
                ipWhitelistHydratedRef.current = true;
            });
        }, 2800);
        return () => {
            cancelled = true;
            clearTimeout(hydrateTimer);
            window.removeEventListener(IP_WHITELIST_UPDATED_EVENT, onWhitelistUpdated);
        };
    }, []);

    useEffect(() => {
        if (!ipWhitelistHydratedRef.current) return;
        void syncIpWhitelistToServer(ipWhitelistState, isBinanceRealMode);
    }, [isBinanceRealMode, ipWhitelistState]);

    // --- IP CHANGE MONITOR & ALERTS (ROLLING 35-IP LRU + REAL-TRADING GATE + 60s DEBOUNCE) ---
    useEffect(() => {
        const checkServerIp = async () => {
            if (typeof document !== 'undefined' && document.hidden) return;
            try {
                const data = await fetchServerIpShared(false);
                if (data && data.success && data.ip) {
                    const currentIp = String(data.ip).trim();
                    setCurrentServerIp(currentIp);

                    const lruRes = recordOrRefreshIp(currentIp);
                    if (!lruRes.valid) return;

                    // 命中历史 35 个 IP 白名单池或首次静默初始化：LRU 自动刷新，绝不报警
                    if (!lruRes.isNew) {
                        setUnconfirmedNewIp(prev => (prev && prev !== currentIp && isIpInWhitelist(currentIp) ? '' : prev));
                        return;
                    }

                    // 🔒 业务铁律：仅在“币安实盘”下检测到全新未知 IP 才弹窗/语音告警；模拟盘或 OKX 模式保持 100% 静默
                    const sys = settingsRef.current.system;
                    const isReal = sys.realTrading;
                    const isOkxBypass = (sys.activeExchange || 'BINANCE') === 'OKX';
                    if (!isReal || isOkxBypass) {
                        return;
                    }

                    setUnconfirmedNewIp(currentIp);

                    // 检查用户是否在此会话中已主动点击了“跳过/暂不修改”
                    let skipped = skippedIpRef.current;
                    try {
                        if (!skipped) {
                            skipped = sessionStorage.getItem(SKIPPED_IP_SESSION_KEY) || '';
                            skippedIpRef.current = skipped;
                        }
                    } catch (_) {}

                    if (skipped && skipped.trim() === currentIp) {
                        return;
                    }

                    // 60 秒告警防抖：防止同 IP 或短时频繁波动导致弹窗与语音轰炸
                    if (!canTriggerIpAlert(currentIp, 60000)) {
                        return;
                    }
                    markIpAlertTriggered(currentIp);

                    const oldIpLabel = lruRes.previousLatestIp || '未记录/初始IP';
                    setIpChangeAlertData({
                        oldIp: oldIpLabel,
                        newIp: currentIp
                    });
                    audioService.speak('提示：检测到全新服务器出口 IP，请确认币安实盘 API 白名单已收录！', true);
                    handleLog(
                        'WARNING',
                        `⚠️ 【全新出口 IP 提示】当前出口 IP [${currentIp}] 不在最近 35 个历史白名单池中（上一活跃 IP: ${oldIpLabel}${lruRes.evictedIp ? `，已淘汰最旧 IP: ${lruRes.evictedIp}` : ''}），开启/继续币安实盘请确认白名单！`
                    );
                }
            } catch (e) {
                // 静默容错
            }
        };

        const ipBootTimer = setTimeout(() => {
            void checkServerIp();
        }, 2500);
        const ipCheckInterval = setInterval(() => {
            void checkServerIp();
        }, 60000);

        // 监听全局币安 API -2015 错误事件（仅在币安实盘开启且超过 60s 防抖周期时提示）
        const handleIpEvent = (e: any) => {
            const sys = settingsRef.current.system;
            if (!sys.realTrading || (sys.activeExchange || 'BINANCE') === 'OKX') {
                return;
            }
            if (e.detail?.newIp) {
                const newIp = String(e.detail.newIp).trim();
                let skipped = skippedIpRef.current;
                try {
                    if (!skipped) {
                        skipped = sessionStorage.getItem(SKIPPED_IP_SESSION_KEY) || '';
                        skippedIpRef.current = skipped;
                    }
                } catch (_) {}

                if (newIp === skipped) return;
                if (!canTriggerIpAlert(newIp, 60000)) return;
                markIpAlertTriggered(newIp);
                setUnconfirmedNewIp(newIp);

                const lruRes = recordOrRefreshIp(newIp);
                setIpChangeAlertData({
                    oldIp: lruRes.previousLatestIp || getIpWhitelist()[0] || '未确认',
                    newIp
                });
                audioService.speak('提示：检测到币安 API 白名单校验告警，请确认最新出口 IP！', true);
            }
        };
        window.addEventListener('savior_ip_change_alert', handleIpEvent);

        return () => {
            clearTimeout(ipBootTimer);
            clearInterval(ipCheckInterval);
            window.removeEventListener('savior_ip_change_alert', handleIpEvent);
        };
    }, []);
    
    // --- STATE: UI Visibility (Persisted) ---
    const [showScanner, setShowScanner] = useState(() => {
        return localStorage.getItem('SCANNER_VISIBLE') === 'true';
    });
    const [saviorLabOpen, setSaviorLabOpen] = useState(false);
    const [saviorLabTab, setSaviorLabTab] = useState<'DNA' | 'BACKTEST'>('DNA');

    const openSaviorLab = (tab: 'DNA' | 'BACKTEST') => {
        setSaviorLabTab(tab);
        setSaviorLabOpen(true);
    };

    const [isInitializing, setIsInitializing] = useState(false);
    const [bootError, setBootError] = useState<string | null>(null);

    // --- MAIN MOUNTED FLAG & PANIC SELF-HEALING ---
    useEffect(() => {
        (window as any).__MAIN_APP_MOUNTED__ = true;
        (window as any).isReactReady = true;
        try {
            window.dispatchEvent(new Event('SAVIOR_APP_READY'));
        } catch (_) {}
        console.log("🛡️ [System Guard] Main app successfully mounted. Clearing any false-alarm panic UI.");
        const panic = document.getElementById('panic-ui');
        if (panic) {
            panic.remove();
        }
        const shield = document.getElementById('boot-shield');
        if (shield) {
            shield.style.transition = 'opacity 0.2s ease';
            shield.style.opacity = '0';
            setTimeout(() => {
                try {
                    if (shield && shield.parentNode) shield.parentNode.removeChild(shield);
                } catch (e) {}
            }, 200);
        }
    }, []);

    // --- EMERGENCY TIMEOUT (8秒硬跳过) ---
    useEffect(() => {
        const timer = setTimeout(() => {
            if (isInitializing) {
                console.warn("⚠️ System initialization is taking too long. Forcing UI load...");
                setIsInitializing(false);
                handleLog('WARNING', '系统初始化超时，已切换至紧急强制启动模式');
            }
        }, 8000);
        return () => clearTimeout(timer);
    }, [isInitializing, handleLog]);

    // --- WEBSOCKET CONNECTION & AUTO-RECOVERY ---
    useEffect(() => {
        // @ts-ignore
        window.openPositionManual = async (symbol: string, side: PositionSide, qty: number, customPrice?: number, amountUsdt?: number, leverage?: number) => {
            const cleanSymbol = normalizeSymbol(symbol);
            if (!cleanSymbol || cleanSymbol.trim() === '') {
                alert(`⚠️ 币种识别错误: 无法识别币种 "${symbol}"，请输入有效英文代码（如 LOBSTER 或 BTC）！`);
                handleLog("DANGER", `⚠️ 手动开仓失败: 无法识别币种 "${symbol}"`, true);
                if (simulatorRef.current) {
                    simulatorRef.current.addLog("DANGER", `⚠️ 手动开仓失败: 无法识别币种 "${symbol}"`);
                }
                return;
            }
            const blacklist = settingsRef.current.system.symbolBlacklist || [];
            if (blacklist.includes(cleanSymbol)) {
                alert(`⚠️ 币种拦截: ${cleanSymbol} 处于黑名单中，拒绝手动开仓！`);
                handleLog("WARNING", `⚠️ 手动开仓被拦截: ${cleanSymbol} 处于黑名单中`, true);
                if (simulatorRef.current) {
                    simulatorRef.current.addLog("WARNING", `⚠️ 手动开仓被拦截: ${cleanSymbol} 处于黑名单中`);
                }
                return;
            }
            const activePositionsForManualMutex = simulatorRef.current ? simulatorRef.current.getPositions() : positionsRef.current;
            const activeScoutSymbolsForManualMutex = [
                ...copySignalStore.getState().slots.filter(s => s.status === 'ACTIVE').map(s => s.symbol),
                ...scoutLiveConsumer.getActiveSlotSymbols()
            ];
            const manualMutex = checkChannelMutexBeforeOpen(
                'MANUAL',
                collectActivePositionChannelsForSymbol(cleanSymbol, activePositionsForManualMutex, activeScoutSymbolsForManualMutex)
            );
            if (!manualMutex.allowed) {
                const blockMsg = `🛡️ [通道互斥拦截] ${cleanSymbol} | ${manualMutex.message}`;
                if (shouldEmitChannelMutexLog(`manual_mutex_${cleanSymbol}`)) {
                    handleLog("WARNING", blockMsg, true);
                    if (simulatorRef.current) {
                        simulatorRef.current.addLog("WARNING", blockMsg);
                    }
                }
                return;
            }
            const isReal = settingsRef.current.system.realTrading;
            const activeExchange: 'BINANCE' | 'OKX' = settingsRef.current.system.activeExchange || 'BINANCE';
            const isOkxSimulated = !!settingsRef.current.system.okxSimulated;
            const isOkxRoute = activeExchange === 'OKX' && (isReal || isOkxSimulated);
            const isBinanceRoute = activeExchange === 'BINANCE' && isReal;

            if (isOkxRoute) {
                const okxApiKey = settingsRef.current.system.okxApiKey;
                const okxApiSecret = settingsRef.current.system.okxApiSecret;
                const okxPassphrase = settingsRef.current.system.okxPassphrase;
                if (!okxApiKey || !okxApiSecret || !okxPassphrase) {
                    alert(`错误: 欧易 (OKX${isOkxSimulated ? '·模拟盘' : ''}) 已激活，但未配置欧易 API Key、Secret Key 或 Passphrase！`);
                    handleLog("DANGER", "手动开仓失败: 未配置欧易 API 密钥", true);
                    if (simulatorRef.current) {
                        simulatorRef.current.addLog("DANGER", "手动开仓失败: 未配置欧易 API 密钥");
                    }
                    return;
                }

                const okxEnvLabel = isOkxSimulated ? '欧易模拟盘' : '欧易实盘';
                const selectedLev = leverage || settingsRef.current.system.defaultLeverage || 20;
                const estCostUsdt = Number(amountUsdt || (qty * (customPrice || priceBufferRef.current[cleanSymbol] || 1)) || 0).toFixed(2);
                const estQtyStr = qty ? `${qty}` : (amountUsdt && customPrice ? (amountUsdt / customPrice).toFixed(4) : '--');
                const sendMsg = `[${okxEnvLabel}开仓] 正在向欧易发送手动市价开仓请求: ${cleanSymbol} ${side} | 杠杆: ${selectedLev}x | 数量: ${estQtyStr} (约 ${estCostUsdt} USDT)`;
                handleLog("INFO", sendMsg, true);
                if (simulatorRef.current) {
                    simulatorRef.current.addLog("INFO", sendMsg);
                }

                try {
                    const reqBody: any = {
                        apiKey: okxApiKey,
                        apiSecret: okxApiSecret,
                        passphrase: okxPassphrase,
                        isSimulated: isOkxSimulated,
                        symbol: cleanSymbol,
                        side,
                        action: "OPEN",
                        leverage: selectedLev,
                    };
                    if (amountUsdt) {
                        reqBody.amountUsdt = amountUsdt;
                    } else {
                        reqBody.quantity = qty;
                    }

                    const controller = new AbortController();
                    const timeoutId = setTimeout(() => controller.abort(), 12000);
                    const response = await fetch("/api/okx/order", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify(reqBody),
                        signal: controller.signal
                    });
                    clearTimeout(timeoutId);

                    const resData = await response.json();
                    if (response.ok && resData.success) {
                        const finalPrice = resData.price || customPrice || priceBufferRef.current[cleanSymbol] || 0;
                        const finalQty = Number(resData.qty || qty || ((amountUsdt || 0) / (finalPrice || 1)) || 0);
                        const finalCost = Number(amountUsdt || (finalQty * finalPrice) || 0);
                        const successMsg = `⚡ [${okxEnvLabel}] 手动开仓成功: ${cleanSymbol} ${side} | 数量: ${finalQty.toFixed(4)} (约 ${finalCost.toFixed(2)} USDT) | 开仓均价: ${Number(finalPrice).toFixed(4)} | ID: ${resData.orderId}`;
                        handleLog("SUCCESS", successMsg, true);
                        if (simulatorRef.current) {
                            if (resData.orderId) {
                                simulatorRef.current.registerExecutedOrderId(resData.orderId);
                            }
                            simulatorRef.current.addLog("SUCCESS", successMsg);
                        }
                        audioService.speak("欧易开仓执行成功");

                        if (simulatorRef.current) {
                            const finalLev = resData.leverage || selectedLev;
                            const entryId = resData.orderId ? `okx_${cleanSymbol}_${side}_${resData.orderId}` : `okx_manual_${cleanSymbol}_${side}_${Date.now()}`;
                            const manualLogItem: TradeLog = {
                                symbol: cleanSymbol,
                                entry_id: entryId,
                                binance_order_id: resData.orderId ? String(resData.orderId) : undefined,
                                status: 'OPEN',
                                is_hedge: false,
                                log_role: 'MAIN_OPEN',
                                entry_timestamp: Date.now(),
                                direction: side,
                                cost_usdt: finalCost,
                                entry_price: finalPrice,
                                current_amount: finalQty,
                                events: [{
                                    timestamp: Date.now(),
                                    action: `${okxEnvLabel}主仓开仓`,
                                    price: finalPrice,
                                    amount: finalQty,
                                    reason: '手动欧易开仓'
                                }]
                            };

                            const newOkxPos: Position = {
                                symbol: cleanSymbol,
                                side,
                                amount: finalQty,
                                entryPrice: finalPrice,
                                markPrice: finalPrice,
                                liquidationPrice: 0,
                                unrealizedPnL: 0,
                                unrealizedPnLPercentage: 0,
                                entryId,
                                entryTime: Date.now(),
                                leverage: finalLev,
                                isManual: true,
                                isHedged: false,
                                reopenCount: 0,
                                exchange: 'OKX',
                                sourceChannel: 'MANUAL'
                            };

                            const curPositions = simulatorRef.current.getPositions();
                            const existingIdx = curPositions.findIndex(p => normalizeSymbol(p.symbol) === cleanSymbol && p.side === side && (p.exchange || 'BINANCE') === 'OKX');
                            let nextPositions: Position[];
                            if (existingIdx >= 0) {
                                nextPositions = [...curPositions];
                                nextPositions[existingIdx] = {
                                    ...nextPositions[existingIdx],
                                    amount: nextPositions[existingIdx].amount + finalQty,
                                    entryPrice: finalPrice,
                                    markPrice: finalPrice,
                                    exchange: 'OKX'
                                };
                            } else {
                                nextPositions = [newOkxPos, ...curPositions];
                            }

                            simulatorRef.current.tradeLogs.unshift(manualLogItem);
                            simulatorRef.current.setPositions(nextPositions);
                            setPositions(nextPositions);
                            positionsRef.current = nextPositions;
                            setBinanceRealPositions(nextPositions);
                            setTradeLogs(prev => [manualLogItem, ...prev]);
                            simulatorRef.current.emitUpdate(true);

                            saveState(isReal ? 'SAVIOR_POSITIONS_LIVE' : 'SAVIOR_POSITIONS_SIM', nextPositions);
                            saveState('SAVIOR_POSITIONS', nextPositions);
                            saveState(isReal ? 'SAVIOR_TRADELOGS_LIVE' : 'SAVIOR_TRADELOGS_SIM', simulatorRef.current.tradeLogs, 800);
                            saveState('SAVIOR_TRADELOGS', simulatorRef.current.tradeLogs, 800);
                        }

                        if (typeof (window as any).triggerOkxSync === "function") {
                            (window as any).triggerOkxSync(true);
                        }
                    } else {
                        const errMsg = resData?.error || "未知欧易错误";
                        const failMsg = `⚡ [${okxEnvLabel}] 手动开仓失败: ${errMsg}`;
                        handleLog("DANGER", failMsg, true);
                        if (simulatorRef.current) {
                            simulatorRef.current.addLog("DANGER", failMsg);
                        }
                        alert(`${okxEnvLabel}开仓失败:\n${errMsg}`);
                        audioService.speak("欧易开仓失败");
                    }
                } catch (e: any) {
                    const netErrMsg = `⚡ [${okxEnvLabel}] 手动开仓网络异常: ${e.message || e}`;
                    handleLog("DANGER", netErrMsg, true);
                    if (simulatorRef.current) {
                        simulatorRef.current.addLog("DANGER", netErrMsg);
                    }
                    alert(`${okxEnvLabel}开仓网络异常:\n${e.message || e}`);
                }
            } else if (isBinanceRoute) {
                if (isIpUnconfirmed) {
                    alert(`⚠️ 实盘下单拦截: 当前服务器出口 IP [${currentServerIp}] 未在币安 API 白名单中确认加白！禁止发送真实资金订单。请先配置 IP 白名单。`);
                    handleLog("DANGER", `⚠️ 实盘下单失败: 出口 IP [${currentServerIp}] 未确认加白`, true);
                    setIpChangeAlertData({ oldIp: ipWhitelistState[0] || '未确认', newIp: currentServerIp });
                    return;
                }
                const apiKey = settingsRef.current.system.binanceApiKey;
                const apiSecret = settingsRef.current.system.binanceApiSecret;
                if (!apiKey || !apiSecret) {
                    alert("错误: 实盘交易已开启，但未配置币安 API Key 或 Secret Key！");
                    handleLog("DANGER", "手动开仓失败: 未配置实盘 API 密钥", true);
                    if (simulatorRef.current) {
                        simulatorRef.current.addLog("DANGER", "手动开仓失败: 未配置实盘 API 密钥");
                    }
                    return;
                }

                const estCostUsdt = Number(amountUsdt || (qty * (customPrice || priceBufferRef.current[cleanSymbol] || 1)) || 0).toFixed(2);
                const estQtyStr = qty ? `${qty}` : (amountUsdt && customPrice ? (amountUsdt / customPrice).toFixed(4) : '--');
                const sendMsg = `[实盘开仓] 正在向币安发送手动市价开仓请求: ${cleanSymbol} ${side} | 杠杆: ${leverage || 20}x | 数量: ${estQtyStr} (约 ${estCostUsdt} USDT) | 预估金额: ${estCostUsdt} USDT`;
                handleLog("INFO", sendMsg, true);
                if (simulatorRef.current) {
                    simulatorRef.current.addLog("INFO", sendMsg);
                }

                try {
                    const reqBody: any = {
                        apiKey,
                        apiSecret,
                        symbol: cleanSymbol,
                        side: side,
                        action: "OPEN",
                        leverage: leverage || 20,
                        isManual: true,
                        reason: `用户手动市价开仓 (${side === 'LONG' ? '做多' : '做空'})`
                    };
                    
                    if (amountUsdt) {
                        reqBody.amountUsdt = amountUsdt;
                    } else {
                        reqBody.quantity = qty;
                    }

                    const controller = new AbortController();
                    const timeoutId = setTimeout(() => controller.abort(), 12000);

                    const response = await fetch("/api/binance/order", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify(reqBody),
                        signal: controller.signal
                    });
                    clearTimeout(timeoutId);

                    const resData = await response.json();
                    if (response.ok && resData.success) {
                        const finalPrice = resData.price || customPrice || priceBufferRef.current[cleanSymbol] || 0;
                        const finalCost = Number(resData.cumQuote || amountUsdt || (qty * finalPrice) || 0);
                        const finalQty = Number(resData.qty || qty || (finalCost / (finalPrice || 1)) || 0);
                        const successMsg = `⚡ [币安实盘] 手动开仓成功: ${cleanSymbol} ${side} | 数量: ${finalQty.toFixed(4)} (约 ${finalCost.toFixed(2)} USDT) | 开仓均价: ${finalPrice.toFixed(4)} | ID: ${resData.orderId}`;
                        handleLog("SUCCESS", successMsg, true);
                        if (simulatorRef.current) {
                            if (resData.orderId) {
                                simulatorRef.current.registerExecutedOrderId(resData.orderId);
                            }
                            simulatorRef.current.addLog("SUCCESS", successMsg);
                        }
                        audioService.speak("实盘开仓执行成功");

                        // Add manual log and optimistic position to simulator and React state immediately
                        if (simulatorRef.current) {
                            const finalLev = resData.leverage || leverage || 20;
                            const entryId = resData.orderId ? `real_${cleanSymbol}_${side}_${resData.orderId}` : `real_manual_${cleanSymbol}_${side}_${Date.now()}`;

                            const manualLogItem: TradeLog = {
                                symbol: cleanSymbol,
                                entry_id: resData.orderId ? String(resData.orderId) : `MANUAL_${Date.now()}`,
                                binance_order_id: resData.orderId ? String(resData.orderId) : undefined,
                                status: 'OPEN',
                                is_hedge: false,
                                log_role: 'MAIN_OPEN',
                                entry_timestamp: Date.now(),
                                direction: side,
                                cost_usdt: finalCost,
                                entry_price: finalPrice,
                                current_amount: finalQty,
                                events: [{
                                    timestamp: Date.now(),
                                    action: '主仓开仓',
                                    price: finalPrice,
                                    amount: finalQty,
                                    reason: '手动实盘开仓'
                                }]
                            };

                            const newRealPos: Position = {
                                symbol: cleanSymbol,
                                side: side,
                                amount: finalQty,
                                entryPrice: finalPrice,
                                markPrice: finalPrice,
                                liquidationPrice: 0,
                                unrealizedPnL: 0,
                                unrealizedPnLPercentage: 0,
                                entryId: entryId,
                                entryTime: Date.now(),
                                leverage: finalLev,
                                isManual: true,
                                isHedged: false,
                                reopenCount: 0,
                                exchange: 'BINANCE',
                                sourceChannel: 'MANUAL'
                            };

                            const curPositions = simulatorRef.current.getPositions();
                            const existingIdx = curPositions.findIndex(p => normalizeSymbol(p.symbol) === cleanSymbol && p.side === side && (p.exchange || 'BINANCE') === 'BINANCE');
                            let nextPositions: Position[];
                            if (existingIdx >= 0) {
                                nextPositions = [...curPositions];
                                nextPositions[existingIdx] = {
                                    ...nextPositions[existingIdx],
                                    amount: nextPositions[existingIdx].amount + finalQty,
                                    entryPrice: finalPrice,
                                    markPrice: finalPrice
                                };
                            } else {
                                nextPositions = [newRealPos, ...curPositions];
                            }

                            simulatorRef.current.tradeLogs.unshift(manualLogItem);
                            simulatorRef.current.setPositions(nextPositions);
                            setPositions(nextPositions);
                            positionsRef.current = nextPositions;
                            setBinanceRealPositions(nextPositions);
                            setTradeLogs(prev => [manualLogItem, ...prev]);
                            simulatorRef.current.emitUpdate(true);

                            // ⚡ 即刻双轨持久化 (LocalStorage + 服务端物理磁盘 /data/positions.json)
                            saveState('SAVIOR_POSITIONS_LIVE', nextPositions);
                            saveState('SAVIOR_POSITIONS', nextPositions);
                            saveState('SAVIOR_TRADELOGS_LIVE', simulatorRef.current.tradeLogs, 800);
                            saveState('SAVIOR_TRADELOGS', simulatorRef.current.tradeLogs, 800);
                            try {
                                fetch('/api/daemon/save-state', {
                                    method: 'POST',
                                    headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({ key: 'positions', data: nextPositions })
                                }).catch(() => {});
                            } catch (_) {}
                        }

                        // Sync real-time positions instantly after order placement with cache bypass
                        if (typeof (window as any).triggerApiSync === "function") {
                            (window as any).triggerApiSync(true);
                        }
                    } else {
                        const errMsg = resData.error || "未知交易所错误";
                        const failMsg = `⚡ [币安实盘] 手动开仓失败: ${errMsg}`;
                        handleLog("DANGER", failMsg, true);
                        if (simulatorRef.current) {
                            simulatorRef.current.addLog("DANGER", failMsg);
                        }
                        alert(`币安实盘开仓失败:\n${errMsg}`);
                        audioService.speak("实盘开仓失败");
                    }
                } catch (e: any) {
                    const netErrMsg = `⚡ [币安实盘] 手动开仓网络异常: ${e.message || e}`;
                    handleLog("DANGER", netErrMsg, true);
                    if (simulatorRef.current) {
                        simulatorRef.current.addLog("DANGER", netErrMsg);
                    }
                    alert(`币安实盘开仓网络异常:\n${e.message || e}`);
                }
            } else {
                if (simulatorRef.current) {
                    let livePrice = simulatorRef.current.realPrices[cleanSymbol] || customPrice;
                    const isMajorCoinVal = isMajorCoin(cleanSymbol);
                    if (!livePrice) {
                        if (!isMajorCoinVal) {
                            if (cleanSymbol.startsWith('1000')) {
                                const base = cleanSymbol.replace(/^1000/, '');
                                if (simulatorRef.current.realPrices[base]) {
                                    livePrice = simulatorRef.current.realPrices[base] * 1000;
                                }
                            } else {
                                const scaled = '1000' + cleanSymbol;
                                if (simulatorRef.current.realPrices[scaled]) {
                                    livePrice = simulatorRef.current.realPrices[scaled] / 1000;
                                }
                            }
                        }
                    }
                    const finalPrice = livePrice && livePrice > 0 ? livePrice : 1;
                    const costUsdt = qty * finalPrice;
                    
                    const rawStrategyId = localStorage.getItem("SCANNER_SELECTED_STRATEGY_ID");
                    let activeStrategyId = "strat-1";
                    if (rawStrategyId) {
                        try {
                            activeStrategyId = JSON.parse(rawStrategyId);
                        } catch (e) {
                            activeStrategyId = rawStrategyId;
                        }
                    }

                    handleLog("INFO", `[模拟开仓] 正在执行手动市价开仓: ${cleanSymbol} ${side} | 预估金额: ${costUsdt.toFixed(2)} U`, true);

                    simulatorRef.current.openPosition(cleanSymbol, side, costUsdt, finalPrice, '1m', undefined, undefined, { 
                        isReopened: false,
                        strategyId: activeStrategyId,
                        isManual: true,
                        sourceChannel: 'MANUAL'
                    });
                    const updatedSimPositions = [...simulatorRef.current.getPositions()];
                    setPositions(updatedSimPositions);
                    positionsRef.current = updatedSimPositions;

                    // ⚡ 即刻双轨持久化 (LocalStorage + 服务端物理磁盘 /data/positions.json)
                    saveState('SAVIOR_POSITIONS_SIM', updatedSimPositions);
                    saveState('SAVIOR_POSITIONS', updatedSimPositions);
                    saveState('SAVIOR_TRADELOGS_SIM', simulatorRef.current.tradeLogs, 800);
                    saveState('SAVIOR_TRADELOGS', simulatorRef.current.tradeLogs, 800);
                    try {
                        fetch('/api/daemon/save-state', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ key: 'positions', data: updatedSimPositions })
                        }).catch(() => {});
                    } catch (_) {}

                    const simUsdt = (costUsdt).toFixed(2);
                    handleLog("SUCCESS", `🛡️ [模拟开仓] 手动开仓成功: ${cleanSymbol} ${side} | 数量: ${(costUsdt / (finalPrice || 1)).toFixed(4)} (约 ${simUsdt} USDT) | 成交价: ${finalPrice}`, true);
                }
            }
        }; // 🔒 [LOCKED - MANUAL ORDER OPENING & MILLISECOND LOG ENGINE]

        // 🛡️ [Client Boot Autopsy] 冷启动自动拉取并打印最后法医指标
        const checkLastForensicMetrics = async () => {
            try {
                const res = await fetch('/api/telemetry/last-forensic', { signal: AbortSignal.timeout(2000) });
                if (res.ok) {
                    const json = await res.json();
                    if (json && json.success && Array.isArray(json.lastRecords) && json.lastRecords.length > 0) {
                        console.group('🔍 【法医级崩溃前时序指标回放】(Forensic Autopsy Report)');
                        console.warn('以下为程序自动退出或重启前最后几秒钟的物理指标，请检查是否有某项数值突变：');
                        
                        json.lastRecords.forEach((record: any, idx: number) => {
                            const isLast = idx === json.lastRecords.length - 1;
                            const prefix = isLast ? '🚨 [临终前最后秒]' : '⏱️';
                            console.log(
                                `${prefix} [${record.timeStr}] | 节点DOM数: ${record.domNodeCount} | 客户端Heap: ${record.clientHeapMB}MB | 服务端RSS: ${record.serverRssMB}MB | 状态: ${record.customNote}`
                            );
                        });
                        console.groupEnd();
                    }
                }
            } catch (_) {}
        };

        let bootForensicTimer: any = null;
        let bootCrashTimer: any = null;
        let bootLoadPosTimer: any = null;

        const initSystem = () => {
            console.log("[Boot] Initializing system services (Non-blocking)...");
            try {
                // 🛡️ 启动轻量级心跳看门狗与飞行记录仪（内部已错峰延迟启动）
                startHeartbeatWatchdog();
                startClientForensicProbe();
                recordFlightAction('BOOT_INIT', '主系统引导加载，黑匣子飞行记录仪已启动');

                // 立即推高就绪标识，解除首屏阻塞
                setIsInitializing(false);

                // 🛡️ [非阻塞错峰后台流]: 错开启动首帧，避免重启瞬间并发请求打满网关触发 Rate exceeded
                bootForensicTimer = setTimeout(() => {
                    bootForensicTimer = null;
                    void checkLastForensicMetrics();
                }, 6000);

                bootCrashTimer = setTimeout(() => {
                    bootCrashTimer = null;
                    fetch('/api/telemetry/last-crash', { signal: AbortSignal.timeout(2500) })
                        .then(res => res.ok ? res.json() : null)
                        .then(crashJson => {
                            if (crashJson && crashJson.hasCrash && crashJson.crash) {
                                setCrashRecoveryData({
                                    crash: crashJson.crash,
                                    actions: crashJson.flightActions || getFlightBuffer()
                                });
                            }
                        }).catch(() => {});
                }, 4500);

                bootLoadPosTimer = setTimeout(() => {
                    bootLoadPosTimer = null;
                    ((!positionsRef.current || positionsRef.current.length === 0)
                        ? fetch('/api/daemon/load-state?key=positions', { signal: AbortSignal.timeout(2500) })
                            .then(res => res.ok ? res.json() : null)
                            .then(dJson => {
                                if (dJson && Array.isArray(dJson.positions) && dJson.positions.length > 0) {
                                    const isReal = settingsRef.current?.system?.realTrading;
                                    const key = isReal ? 'SAVIOR_POSITIONS_LIVE' : 'SAVIOR_POSITIONS_SIM';
                                    const rawLocalMode = typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
                                    const lastBatchCloseTs = Number(typeof localStorage !== 'undefined' ? (localStorage.getItem('SAVIOR_LAST_BATCH_CLOSE_TS') || 0) : 0);
                                    const daemonUpdatedAt = Number(dJson.updatedAt) || 0;
                                    const daemonClearedAt = Number(dJson.clearedAt) || 0;

                                    // 🛡️ 防幽灵复活门禁 1：如果本地已明确记录一键清仓/空持仓 ('[]')，或清仓时间戳晚于/等于磁盘快照更新时间，绝不从旧磁盘快照恢复，并主动修正磁盘快照为空！
                                    if (
                                        rawLocalMode === '[]' ||
                                        (daemonClearedAt > 0 && daemonClearedAt >= daemonUpdatedAt) ||
                                        (lastBatchCloseTs > 0 && (daemonUpdatedAt === 0 || lastBatchCloseTs >= daemonUpdatedAt))
                                    ) {
                                        console.log(`[Boot Recovery] Intercepted stale disk positions (/data/positions.json) after explicit position clear (lastBatchCloseTs=${lastBatchCloseTs}, daemonUpdatedAt=${daemonUpdatedAt}). Purging stale disk file.`);
                                        fetch('/api/daemon/save-state', {
                                            method: 'POST',
                                            headers: { 'Content-Type': 'application/json' },
                                            body: JSON.stringify({ key: 'positions', data: [], clearedAt: Date.now() })
                                        }).catch(() => {});
                                        return;
                                    }

                                    // 🛡️ 防幽灵复活门禁 2：逐笔比对 SAVIOR_RECENTLY_CLOSED_KEYS 墓地时间戳与 SAVIOR_LAST_BATCH_CLOSE_TS
                                    const closedMap = new Map<string, number>();
                                    try {
                                        const closedSaved = localStorage.getItem('SAVIOR_RECENTLY_CLOSED_KEYS');
                                        if (closedSaved) {
                                            const parsed = JSON.parse(closedSaved);
                                            if (Array.isArray(parsed)) {
                                                const now = Date.now();
                                                parsed.forEach(([k, ts]: [string, number]) => {
                                                    if (now - ts < 43200000) closedMap.set(k, ts);
                                                });
                                            }
                                        }
                                    } catch (_) {}

                                    const restored = dJson.positions.filter((p: any) => {
                                        if (!p || (p.amount || 0) <= 0.0001 || p.isBeingClosed || p.isAmputatedToZero) return false;
                                        const cleanSym = normalizeSymbol(p.symbol || '');
                                        const lookupKey = `${cleanSym}_${p.side}`;
                                        const closedTs = Math.max(
                                            closedMap.get(lookupKey) || 0,
                                            closedMap.get(cleanSym) || 0,
                                            lastBatchCloseTs
                                        );
                                        if (closedTs > 0 && (!p.entryTime || p.entryTime <= closedTs)) {
                                            console.log(`[Boot Recovery] Suppressing closed position from disk: ${cleanSym} (${p.side}), closedTs=${closedTs}, entryTime=${p.entryTime || 0}`);
                                            return false;
                                        }
                                        return true;
                                    });

                                    if (restored.length > 0) {
                                        console.log(`[Boot Recovery] Restored ${restored.length} active positions from server disk (/data/positions.json)`);
                                        setPositions(restored);
                                        positionsRef.current = restored;
                                        if (simulatorRef.current) {
                                            simulatorRef.current.setPositions(restored);
                                        }
                                        saveState(key, restored);
                                        saveState('SAVIOR_POSITIONS', restored);
                                    } else {
                                        // 磁盘快照中所有持仓均已被平仓过滤，立即覆盖修复磁盘文件为空数组
                                        fetch('/api/daemon/save-state', {
                                            method: 'POST',
                                            headers: { 'Content-Type': 'application/json' },
                                            body: JSON.stringify({ key: 'positions', data: [], clearedAt: Date.now() })
                                        }).catch(() => {});
                                    }
                                }
                            }).catch(() => {})
                        : Promise.resolve()).catch(() => {});
                }, 1200);

                // Ensure audio is ready in background
                audioService.checkAndResume().catch((e) => {
                    console.warn("[Boot] Audio resume warning", e);
                });
                
                console.log("[Boot] System initialized successfully.");
            } catch (err) {
                console.error("[Boot] System boot error (Non-fatal):", err);
                setIsInitializing(false);
            }
        };

        initSystem();

        let ws: WebSocket;
        let reconnectTimer: any;
        let heartbeatInterval: any;
        let isIntentionalClose = false;
        let hasConnectedOnce = false;
        let disconnectLogTimer: any = null;
        let wsReconnectAttempts = 0;

        const connectWebSocket = () => {
            ws = new WebSocket(resolveWsUrl());
            
            ws.onopen = () => {
                wsReconnectAttempts = 0;
                console.log('✅ Connected to Trading Engine Server');
                logger.info('WS', 'WebSocket 交易引擎已连接');
                
                // If a disconnect warning was queued, cancel it since we reconnected quickly
                if (disconnectLogTimer) {
                    clearTimeout(disconnectLogTimer);
                    disconnectLogTimer = null;
                }

                // Active keepalive heartbeat every 12 seconds to prevent Cloud Run / proxy idle timeouts
                clearInterval(heartbeatInterval);
                heartbeatInterval = setInterval(() => {
                    if (ws && ws.readyState === WebSocket.OPEN) {
                        try {
                            ws.send(JSON.stringify({ type: 'PING' }));
                            const curSys = settingsRef.current?.system;
                            const cleanBnKey = sanitizeApiCredential(curSys?.binanceApiKey);
                            if (curSys?.realTrading && cleanBnKey) {
                                ws.send(JSON.stringify({ type: 'REGISTER_BINANCE_API', apiKey: cleanBnKey }));
                            }
                            if ((curSys?.realTrading || curSys?.okxSimulated) && curSys?.okxApiKey && curSys?.okxApiSecret && curSys?.okxPassphrase) {
                                ws.send(JSON.stringify({
                                    type: 'REGISTER_OKX_API',
                                    apiKey: curSys.okxApiKey,
                                    apiSecret: curSys.okxApiSecret,
                                    passphrase: curSys.okxPassphrase,
                                    isSimulated: Boolean(curSys.okxSimulated),
                                }));
                            }
                        } catch (e) {}
                    }
                }, 12000);
                
                // If we are reconnecting after a drop, just log it once & trigger real-trading snapshot sync
                if (hasConnectedOnce) {
                    console.log('🔄 Server is back online. WebSocket reconnected.');
                    triggerNetworkRecoverySnapshotSyncRef.current('交易引擎WS重连');
                }
                
                hasConnectedOnce = true;
                setLogs(prev => [{
                    id: `ws-open-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
                    timestamp: new Date(),
                    type: 'SUCCESS',
                    message: '已连接到云端交易引擎 (WebSocket)'
                }, ...prev]);
            };

            ws.onmessage = (event) => {
                try {
                    const data = JSON.parse(event.data);
                    if (data.type === 'SYSTEM') {
                        console.log('Server message:', data.message);
                    } else if (data.type === 'BINANCE_USER_STREAM_RECOVERED') {
                        triggerNetworkRecoverySnapshotSyncRef.current('币安用户流重连');
                        dualExchangeWsClient.reportBinanceMainEvent('USER_STREAM_RECOVERED', data);
                    } else if (data.type === 'BINANCE_TRADE_LITE' && data.data) {
                        const hasDedicatedStream = Boolean(settingsRef.current?.system?.realTrading && settingsRef.current?.system?.binanceApiKey);
                        if (!hasDedicatedStream) {
                            dualExchangeWsClient.reportBinanceMainEvent('TRADE_LITE', data.data);
                        }
                    } else if (data.type === 'BINANCE_ORDER_TRADE_UPDATE' && data.data) {
                        // 实盘已启用专属 UserStream WS 监听时，避免两条 WS 对同一事件重复触发 UI 派发与日志写入
                        const hasDedicatedStream = Boolean(settingsRef.current?.system?.realTrading && settingsRef.current?.system?.binanceApiKey);
                        if (!hasDedicatedStream) {
                            logBinancePushEvent('TRADE_UPDATE', data.data);
                            dualExchangeWsClient.reportBinanceMainEvent('ORDER_TRADE_UPDATE', data.data);
                            try {
                                window.dispatchEvent(new CustomEvent("BINANCE_TRADE_CONFIRMED", { detail: data.data }));
                            } catch (e) {}
                        }
                    } else if (data.type === 'BINANCE_ACCOUNT_UPDATE' && data.data) {
                        const hasDedicatedStream = Boolean(settingsRef.current?.system?.realTrading && settingsRef.current?.system?.binanceApiKey);
                        if (!hasDedicatedStream) {
                            logBinancePushEvent('ACCOUNT_UPDATE', data.data);
                            dualExchangeWsClient.reportBinanceMainEvent('ACCOUNT_UPDATE', data.data);
                        }
                    }
                } catch (e) {
                    console.error('Failed to parse WS message', e);
                }
            };

            ws.onclose = () => {
                clearInterval(heartbeatInterval);
                if (isIntentionalClose) return;
                
                console.log('❌ Disconnected from Trading Engine Server. Attempting to reconnect...');
                logger.warn('WS', 'WebSocket 掉线，正在尝试自动重连...');
                
                // Anti-flapping: only push warning to log if disconnect persists for > 4 seconds
                if (!disconnectLogTimer) {
                    disconnectLogTimer = setTimeout(() => {
                        setLogs(prev => [{
                            id: `ws-close-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
                            timestamp: new Date(),
                            type: 'DANGER',
                            message: '与云端交易引擎断开连接，正在尝试重新连接...'
                        }, ...prev]);
                        disconnectLogTimer = null;
                    }, 4000);
                }
                
                // Exponential backoff reconnect (2.5s -> 5s -> 10s -> 20s -> max 30s + jitter)
                clearTimeout(reconnectTimer);
                wsReconnectAttempts += 1;
                const backoffDelay = Math.min(30000, 2500 * Math.pow(2, Math.max(0, wsReconnectAttempts - 1)));
                const jitter = Math.floor(Math.random() * 1000);
                reconnectTimer = setTimeout(connectWebSocket, backoffDelay + jitter);
            };
            
            ws.onerror = (error) => {
                console.warn('WebSocket connection status update:', error);
                ws.close(); // Force close to trigger reconnect
            };
        };

        // 🚀 非阻塞错峰延迟 350ms 建立 WebSocket，保障首屏 DOM Paint 与网关启动余量
        const bootWsTimer = setTimeout(connectWebSocket, 350);

        return () => {
            isIntentionalClose = true;
            clearTimeout(bootForensicTimer);
            clearTimeout(bootCrashTimer);
            clearTimeout(bootLoadPosTimer);
            clearTimeout(bootWsTimer);
            clearInterval(heartbeatInterval);
            clearTimeout(reconnectTimer);
            if (disconnectLogTimer) clearTimeout(disconnectLogTimer);
            if (ws) ws.close();
        };
    }, []);

    // --- BINANCE WEBSOCKET SUBSCRIPTION ---
    useEffect(() => {
        const unsubscribePrices = binanceWs.subscribe((newPrices) => {
            // 1. Normalize for Internal Simulator
            const normalized: Record<string, number> = {};
            for (const s in newPrices) {
                normalized[normalizeSymbol(s)] = newPrices[s];
            }
            
            // 2. Update buffer for UI
            Object.assign(priceBufferRef.current, normalized);
            
            // 3. ALWAYS update simulator (logic thread)
            if (simulatorRef.current) {
                simulatorRef.current.updateRealPrices(normalized);
                
                // CRITICAL INSTANT-TICK (Throttled to 120ms max to prevent CPU thread starvation when holding 20+ positions):
                const simPositionsCount = simulatorRef.current.getPositions().length;
                const nowTick = Date.now();
                if ((simPositionsCount > 0 || activePositionsRef.current.length > 0) && (nowTick - lastInstantTickRef.current >= 120)) {
                    lastInstantTickRef.current = nowTick;
                    try {
                        simulatorRef.current.tick(true);
                    } catch (tickErr) {
                        console.error("[InstantTick] Error in instant simulator execution:", tickErr);
                    }
                }
            }

            // 4. THROTTLE UI UPDATE: Max ~3.3Hz (300ms) when visible, 5000ms when hidden
            // 后台逻辑线程 (simulatorRef.updateRealPrices / tick) 已在上一步全速更新，此处仅节流根组件 UI 广播以兼顾实时性与低 GC 抖动
            const now = Date.now();
            const isTabHidden = typeof document !== 'undefined' && document.hidden;
            const throttleLimit = isTabHidden ? 5000 : 300;
            if (Object.keys(normalized).length > 0 && now - lastUiUpdateRef.current > throttleLimit) {
                lastUiUpdateRef.current = now;
                const schedule = typeof requestAnimationFrame !== 'undefined' ? requestAnimationFrame : (fn: () => void) => setTimeout(fn, 0);
                schedule(() => {
                    setRealPrices({ ...priceBufferRef.current });
                });
            }
        });

        // OKX public real-time ticker broadcast (strictly isolated under OKX: namespace in priceBufferRef)
        const unsubscribeOkxPrices = okxPublicWs.subscribe((okxPrices) => {
            let added = false;
            for (const s in okxPrices) {
                const okxKey = normalizePriceKey(s, 'OKX');
                if (okxKey && okxPrices[s] > 0) {
                    priceBufferRef.current[okxKey] = okxPrices[s];
                    added = true;
                }
            }
            if (!added) return;
            const now = Date.now();
            const isTabHidden = typeof document !== 'undefined' && document.hidden;
            const throttleLimit = isTabHidden ? 5000 : 300;
            if (now - lastUiUpdateRef.current > throttleLimit) {
                lastUiUpdateRef.current = now;
                const schedule = typeof requestAnimationFrame !== 'undefined' ? requestAnimationFrame : (fn: () => void) => setTimeout(fn, 0);
                schedule(() => {
                    setRealPrices({ ...priceBufferRef.current });
                });
            }
        });

        const unsubscribeMarkPrices = binanceWs.subscribeMarkPrices((marks, fundingRates) => {
            if (simulatorRef.current) {
                simulatorRef.current.updateMarkPrices(marks, fundingRates);
            }
        });

        // Instant refresh when returning from background tab
        const handleVisibilityChange = () => {
            if (typeof document !== 'undefined' && !document.hidden && (Date.now() - lastUiUpdateRef.current > 350)) {
                setRealPrices({ ...priceBufferRef.current });
                lastUiUpdateRef.current = Date.now();
            }
        };
        if (typeof document !== 'undefined') {
            document.addEventListener('visibilitychange', handleVisibilityChange);
        }

        let networkHealthDebounceTimer: any = null;
        let lastReportedHealthState: boolean | null = null;

        const unsubscribeStatus = binanceWs.subscribeStatus((status) => {
            const timeSinceLastMessage = status.lastMessageTime > 0 ? (Date.now() - status.lastMessageTime) : 0;
            // As long as we receive data (via WS or REST fallback) within 60s, engine handles it as healthy/delayed
            const isHealthy = status.isConnected || (status.lastMessageTime > 0 && timeSinceLastMessage < 60000);
            
            setNetworkStatus(prev => {
                let nextStatus: 'healthy' | 'delayed' | 'disconnected' = 'disconnected';
                if (status.isConnected && timeSinceLastMessage < 20000) nextStatus = 'healthy';
                else if (timeSinceLastMessage < 60000) nextStatus = 'delayed';
                else nextStatus = 'disconnected';
                return prev === nextStatus ? prev : nextStatus;
            });

            // Anti-jitter hysteresis filter:
            // If connection is healthy, restore immediately (0ms) and cancel any pending disconnect alert
            if (isHealthy) {
                if (networkHealthDebounceTimer) {
                    clearTimeout(networkHealthDebounceTimer);
                    networkHealthDebounceTimer = null;
                }
                if (lastReportedHealthState !== true) {
                    lastReportedHealthState = true;
                    if (simulatorRef.current) {
                        simulatorRef.current.updateNetworkStatus(true);
                    }
                }
            } else {
                // If temporarily unhealthy, require at least 5 seconds of sustained disconnect to avoid 50ms socket flapping
                if (!networkHealthDebounceTimer && lastReportedHealthState !== false) {
                    networkHealthDebounceTimer = setTimeout(() => {
                        lastReportedHealthState = false;
                        if (simulatorRef.current) {
                            simulatorRef.current.updateNetworkStatus(false);
                        }
                        networkHealthDebounceTimer = null;
                    }, 5000);
                }
            }
        });

        return () => {
            if (typeof document !== 'undefined') {
                document.removeEventListener('visibilitychange', handleVisibilityChange);
            }
            if (networkHealthDebounceTimer) clearTimeout(networkHealthDebounceTimer);
            unsubscribePrices();
            unsubscribeOkxPrices();
            unsubscribeMarkPrices();
            unsubscribeStatus();
        };
    }, []);

    // --- VIP DEDICATED WEBSOCKET STREAMS FOR ACTIVE POSITIONS ---
    const activeBinanceSymbolsKey = React.useMemo(() => {
        return combinedPositions
            .filter(p => p.exchange !== 'OKX')
            .map(p => p.symbol)
            .filter(Boolean)
            .sort()
            .join(',');
    }, [combinedPositions]);

    const activeOkxSymbolsKey = React.useMemo(() => {
        return combinedPositions
            .filter(p => p.exchange === 'OKX')
            .map(p => p.symbol)
            .filter(Boolean)
            .sort()
            .join(',');
    }, [combinedPositions]);

    useEffect(() => {
        const symbols = activeBinanceSymbolsKey ? activeBinanceSymbolsKey.split(',') : [];
        binanceWs.syncActivePositions(symbols);
    }, [activeBinanceSymbolsKey]);

    useEffect(() => {
        const symbols = activeOkxSymbolsKey ? activeOkxSymbolsKey.split(',') : [];
        okxPublicWs.syncSymbols(symbols);
    }, [activeOkxSymbolsKey]);

    // --- AUTO-MIGRATION FOR NEW DEFAULTS (One-time check) ---
    useEffect(() => {
        setSettings(prev => {
            const newStopLoss = { ...prev.stopLoss };
            let modified = false;

            // Check for old defaults and update to new requirements
            if (newStopLoss.hedgeOpenRatio === 100) {
                newStopLoss.hedgeOpenRatio = 150;
                modified = true;
            }
            if (newStopLoss.callbackHedgeRatio === 100) {
                newStopLoss.callbackHedgeRatio = 150;
                modified = true;
            }
            if (newStopLoss.amputationTriggerProfit === 50) {
                newStopLoss.amputationTriggerProfit = 2;
                modified = true;
            }
            
            // Only disable fuse if it looks like we are running on old defaults (modified is true)
            // AND it is currently enabled.
            if (modified && newStopLoss.fuseEnabled === true) {
                newStopLoss.fuseEnabled = false;
            }
            if (newStopLoss.staircaseAntiLiqEnabled && newStopLoss.fuseEnabled) {
                newStopLoss.fuseEnabled = false;
                modified = true;
            }

            const newSystem = { ...prev.system };
            const blacklist = newSystem.symbolBlacklist || [];
            if (!blacklist.includes('XMR')) {
                blacklist.push('XMR');
                modified = true;
            }
            if (!blacklist.includes('LIT')) {
                blacklist.push('LIT');
                modified = true;
            }
            newSystem.symbolBlacklist = blacklist;

            if (modified) {
                return { ...prev, stopLoss: newStopLoss, system: newSystem };
            }
            return prev;
        });
    }, []);

    useEffect(() => {
        localStorage.setItem('SCANNER_VISIBLE', String(showScanner));
    }, [showScanner]);

    // Persist Settings on Change
    // Removed immediate localStorage.setItem('SAVIOR_SETTINGS', JSON.stringify(settings));

    const [showTrendHunter, setShowTrendHunter] = useState(false);
    const [showUserManual, setShowUserManual] = useState(false);
    const [chartSymbol, setChartSymbol] = useState<string | null>(null);
    const [chartEntryPrice, setChartEntryPrice] = useState<number | undefined>(undefined);
    const [chartEntryTime, setChartEntryTime] = useState<number | undefined>(undefined);
    const [chartDirection, setChartDirection] = useState<'LONG' | 'SHORT' | undefined>(undefined);
    const [chartTimeframe, setChartTimeframe] = useState<string>('15m');
    const [chartSource, setChartSource] = useState<string | undefined>('positions');
    const [chartSignalCandle, setChartSignalCandle] = useState<any>(undefined);
    const [chartTradeLogDefaults, setChartTradeLogDefaults] = useState<TradeLogChartDefaults | undefined>(undefined);
    const [recommendation, setRecommendation] = useState<any>(null);

    const handleOpenChart = useCallback((symbol: string, entryPrice?: number, entryTime?: number, timeframe?: string, side?: any, source: string = 'positions', signalCandle?: any, tradeLogDefaults?: TradeLogChartDefaults) => {
        setChartSymbol(symbol);
        setChartEntryPrice(entryPrice);
        setChartEntryTime(entryTime);
        setChartSource(source);
        setChartTradeLogDefaults(tradeLogDefaults);
        const matchedPos = activePositionsRef.current?.find(p => p.symbol === symbol || p.symbol === `${symbol}USDT` || p.symbol.replace(/USDT$/, '') === symbol.replace(/USDT$/, ''));
        setChartSignalCandle(signalCandle || matchedPos?.signalCandle);
        if (side) {
            const isLong = side === PositionSide.LONG || (side as any) === 'LONG' || (side as any) === 'BUY';
            setChartDirection(isLong ? 'LONG' : 'SHORT');
        } else if (matchedPos?.side) {
            setChartDirection(matchedPos.side === PositionSide.LONG ? 'LONG' : 'SHORT');
        } else {
            setChartDirection(undefined);
        }
        if (timeframe) setChartTimeframe(timeframe);
        else if (matchedPos?.signalTf) setChartTimeframe(matchedPos.signalTf);
    }, []);

    const [isOnline, setIsOnline] = useState(typeof navigator !== 'undefined' ? navigator.onLine : true);

    // --- REFERENCES FOR STABLE BACKGROUND TASKS & CALLBACKS ---
    const settingsRef = useRef(settings);
    const accountRef = useRef(account);
    const positionsRef = useRef(positions);
    const logsRef = useRef(logs);
    const tradeLogsRef = useRef(tradeLogs);
    const systemEventsRef = useRef(systemEvents);
    const realPricesRef = useRef(realPrices);
    const isSimulatingRef = useRef(isSimulating);
    const showScannerRef = useRef(showScanner);
    const activePositionsRef = useRef(combinedPositions);

    // Keep refs in sync with latest state
    useEffect(() => {
        settingsRef.current = settings;
        accountRef.current = account;
        positionsRef.current = positions;
        logsRef.current = logs;
        tradeLogsRef.current = tradeLogs;
        systemEventsRef.current = systemEvents;
        realPricesRef.current = realPrices;
        isSimulatingRef.current = isSimulating;
        showScannerRef.current = showScanner;
        activePositionsRef.current = combinedPositions;
    }, [settings, account, positions, logs, tradeLogs, systemEvents, realPrices, isSimulating, showScanner, combinedPositions]);

    const lastNetworkRecoverySyncRef = useRef<number>(0);
    const isNetworkRecoverySyncInFlightRef = useRef<boolean>(false);
    const triggerNetworkRecoverySnapshotSyncRef = useRef<(source: string) => void>(() => {});

    // 🛡️ [断网/休眠恢复自动对齐持仓与账户快照]：仅在真实实盘模式下触发，内置 5 秒防抖与在途锁，绝不绕过平仓防复活锁
    const triggerNetworkRecoverySnapshotSync = useCallback((source: string) => {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
        const sys = settingsRef.current?.system;
        if (!sys || !sys.realTrading) return;

        const hasBinanceLive = Boolean(sys.binanceApiKey && sys.binanceApiSecret);
        const hasOkxLive = Boolean(sys.okxApiKey && sys.okxApiSecret && sys.okxPassphrase && !sys.okxSimulated);
        if (!hasBinanceLive && !hasOkxLive) return;

        const now = Date.now();
        if (isNetworkRecoverySyncInFlightRef.current) return;
        if (now - lastNetworkRecoverySyncRef.current < 5000) return;

        lastNetworkRecoverySyncRef.current = now;
        isNetworkRecoverySyncInFlightRef.current = true;

        (async () => {
            try {
                const tasks: Promise<boolean>[] = [];
                if (hasBinanceLive && typeof (window as any).triggerApiSync === 'function') {
                    tasks.push(Promise.resolve((window as any).triggerApiSync(true)).then((ok) => ok === true));
                }
                if (hasOkxLive && typeof (window as any).triggerOkxSync === 'function') {
                    tasks.push(Promise.resolve((window as any).triggerOkxSync(true)).then((ok) => ok === true));
                }
                if (tasks.length === 0) return;

                const results = await Promise.all(tasks);
                if (results.some(Boolean)) {
                    const msg = `网络已恢复（${source}），已完成实盘持仓与账户快照对齐`;
                    handleLog('SUCCESS', `🔄 ${msg}`);
                    simulatorRef.current?.addLog('SUCCESS', `🔄 ${msg}`);
                }
            } catch (_) {
                // 静默容错，绝不影响主循环与核心交易引擎
            } finally {
                isNetworkRecoverySyncInFlightRef.current = false;
            }
        })();
    }, [handleLog]);

    useEffect(() => {
        triggerNetworkRecoverySnapshotSyncRef.current = triggerNetworkRecoverySnapshotSync;
    }, [triggerNetworkRecoverySnapshotSync]);

    useEffect(() => {
        const handleOnline = () => {
            setIsOnline(true);
            handleLog('SUCCESS', '本地互联网已连接');
            triggerNetworkRecoverySnapshotSyncRef.current('本地网络恢复');
        };
        const handleOffline = () => { setIsOnline(false); handleLog('DANGER', '本地互联网已断开，请检查网线或路由器'); };
        window.addEventListener('online', handleOnline);
        window.addEventListener('offline', handleOffline);
        return () => {
            window.removeEventListener('online', handleOnline);
            window.removeEventListener('offline', handleOffline);
        };
    }, [handleLog]);


    // --- IMMORTAL NETWORK GUARD (防崩溃网络守护) ---
    // REMOVED: isNetworkPaused state to prevent any "paused" UI.
    const failCountRef = useRef(0);
    const lastAutoRetryRef = useRef(0);
    const lastTickTimestampRef = useRef(0); 
    const lastInstantTickTimeRef = useRef(0);
    const MAX_RETRIES = 5; 

    // --- CONCURRENCY LOCK (Prevents Task Stacking Crash) ---
    const isProcessingRef = useRef(false);
    const lastHeartbeatRef = useRef(Date.now()); // For Watchdog
    const lastBackgroundTimeRef = useRef(0);

    const simulatorRef = useRef<MarketSimulator | null>(null);
    const timerRef = useRef<BackgroundTimer | null>(null);
    
    // Latest refs for real trading automated execution
    const onRealHedgeRef = useRef<any>(null);
    const onRealCloseRef = useRef<any>(null);
    const onRealOpenRef = useRef<any>(null);
    const onRealReopenRef = useRef<any>(null);
    const onRealStaircaseOrderRef = useRef<((req: StaircaseLiveOrderRequest) => Promise<StaircaseLiveOrderResult>) | null>(null);
    const onStaircaseStateSyncedRef = useRef<((symbol: string, state: HedgeCycleState) => void) | null>(null);
    const pendingHedgesRef = useRef<Set<string>>(new Set());
    const pendingClosesRef = useRef<Set<string>>(new Set());
    const lastBinanceWsMutationAtRef = useRef<number>(0);
    const lastOkxWsMutationAtRef = useRef<number>(0);
    const recentlyOpenedHedgesRef = useRef<Map<string, number>>(new Map());
    const recentlyClosedPositionsRef = useRef<Map<string, number>>(new Map());
    const recentlyOpenedPositionsRef = useRef<Map<string, number>>(new Map());
    const pendingOpenPositionsRef = useRef<Set<string>>(new Set());
    const hasHydratedStaircaseServerRef = useRef<boolean>(false);
    const lastHedgeAttemptRef = useRef<Map<string, number>>(new Map());
    const lastAutoTransferTimeRef = useRef<number>(0);
    // 🔒 [第二层：前端自动补仓10秒防抖硬锁]
    const inFlightRefillRef = useRef<Map<string, number>>(new Map());
    
    // Manual or Auto Retry Handler
    const handleRetryConnection = () => {
        failCountRef.current = 0;
        lastAutoRetryRef.current = Date.now();
        audioService.checkAndResume(); 
        audioService.speak("正在尝试重连");
    };

    // --- THE IMMORTAL LOOP LOGIC ---
    // Critical: No dependencies, uses Refs to ensure the timer always uses latest data
    const handleTick = useCallback(async () => {
        const now = Date.now();

        // 0. THROTTLE: 200ms loop
        const diff = now - lastTickTimestampRef.current;
        if (diff < 200 && diff >= 0) {
            return;
        }
        lastTickTimestampRef.current = now;

        // 1. CONCURRENCY CHECK
        if (isProcessingRef.current) {
            if (now - lastHeartbeatRef.current > 30000) {
                isProcessingRef.current = false;
            } else {
                return;
            }
        }
        
        isProcessingRef.current = true;
        lastHeartbeatRef.current = now;

        try {
            // 2. ENGINE TICK (Safeguarded)
            if (simulatorRef.current) {
                try {
                    // Update engine with latest prices before tick (Directly from priceBufferRef.current for sub-millisecond sync!)
                    simulatorRef.current.updateRealPrices(priceBufferRef.current);
                    simulatorRef.current.tick(isSimulatingRef.current);
                } catch (err) {
                    console.error("Simulator engine error:", err);
                }
            }

        } catch (fatalError) {
            console.error("FATAL LOOP ERROR:", fatalError);
        } finally {
            isProcessingRef.current = false;
        }
    }, []); 

    // --- MULTIDIMENSIONAL ACTIVE WATCHDOG & SELF-HEALING SYSTEM (多维自愈与卡停恢复监控系统) ---
    useEffect(() => {
        const watchdogInterval = setInterval(() => {
            const now = Date.now();
            const lastTick = lastTickTimestampRef.current;
            
            // 1. If still initializing or simulator not loaded, skip
            if (isInitializing || !simulatorRef.current) return;
            
            const secondsSinceLastTick = Math.round((now - lastTick) / 1000);
            
            // 2. Threshold for freeze detection: 15 seconds
            if (secondsSinceLastTick >= 15 && lastTick > 0) {
                // Determine potential freeze cause
                let reasons: string[] = [];
                
                if (isProcessingRef.current) {
                    reasons.push("并发处理锁 (Concurrency Lock) 被长期占用");
                }
                
                const timeSinceLastWsMsg = Math.round((now - binanceWs.lastMessageTime) / 1000);
                if (timeSinceLastWsMsg > 15) {
                    reasons.push(`行情接收中断 (自上次行情接收已过去 ${timeSinceLastWsMsg} 秒)`);
                }
                
                if (document.hidden) {
                    reasons.push("浏览器标签页处于后台挂起/休眠状态");
                } else {
                    reasons.push("后台定时器线程 (Web Worker) 或主循环遭遇异常阻塞");
                }
                
                const freezeReasonStr = reasons.join("、");
                
                // Print detailed alert in logs to let the user know what happened
                const diagnosticMsg = `⚠️ 检测到主运行循环异常卡停已达 ${secondsSinceLastTick} 秒！ [自愈系统激活] 卡停原因分析: ${freezeReasonStr}。系统正在执行深度热重启，保障策略持续监控...`;
                handleLog('WARNING', diagnosticMsg);
                if (simulatorRef.current) {
                    simulatorRef.current.addLog('WARNING', diagnosticMsg);
                }
                
                // 3. Perform Healing Actions
                // a. Release the concurrency lock
                isProcessingRef.current = false;
                lastHeartbeatRef.current = now;
                lastTickTimestampRef.current = now;
                
                // b. Re-initialize / Restart the Background Timer
                try {
                    console.log("♻️ Watchdog: Stopping stale background timer and restarting a new one...");
                    timerRef.current?.stop();
                    timerRef.current = new BackgroundTimer(() => handleTick());
                    timerRef.current.start();
                } catch (timerErr) {
                    console.error("♻️ Watchdog: Failed to restart background timer:", timerErr);
                }
                
                // c. Force Reconnect the WebSocket
                try {
                    console.log("♻️ Watchdog: Forcing reconnect on WebSocket connection...");
                    binanceWs.forceReconnect();
                } catch (wsErr) {
                    console.error("♻️ Watchdog: Failed to force WebSocket reconnect:", wsErr);
                }
                
                // d. Trigger immediate manual tick & sync
                try {
                    console.log("♻️ Watchdog: Executing manual instant recovery tick...");
                    handleTick();
                    simulatorRef.current?.emitUpdate(true);
                } catch (tickErr) {
                    console.error("♻️ Watchdog: Failed to execute immediate recovery tick:", tickErr);
                }
                
                const recoverSuccessMsg = `🟢 【自愈系统】热重启执行完毕。已强制清除死锁、重建定时器线程、强制重连 WebSocket 并补齐数据，引擎已重新恢复监控运行！`;
                handleLog('SUCCESS', recoverSuccessMsg);
                if (simulatorRef.current) {
                    simulatorRef.current.addLog('SUCCESS', recoverSuccessMsg);
                }
                triggerNetworkRecoverySnapshotSyncRef.current('看门狗热重启恢复');
                
                audioService.speak("系统卡停已自动修复", true);
            }
        }, 10000); // Check every 10 seconds
        
        return () => clearInterval(watchdogInterval);
    }, [isInitializing, handleTick, handleLog]);

    // --- VISIBILITY HANDLER (Prevent Wake-up Crash & Sync UI) ---
    useEffect(() => {
        const handleVisibilityChange = () => {
            const now = Date.now();
            if (document.hidden) {
                // Background: KEEP the timer running so that safety monitoring (Hedge, Stop Loss, Take Profit) remains active!
                lastBackgroundTimeRef.current = now;
                console.log("💤 App Hidden - Entering background mode. Keeping safety engine active to protect positions.");
            } else {
                // Foreground: Reset timestamp to prevent "catch-up" burst
                const bgDurationMs = lastBackgroundTimeRef.current > 0 ? now - lastBackgroundTimeRef.current : 0;
                lastTickTimestampRef.current = now;
                lastBackgroundTimeRef.current = 0;
                
                console.log("👀 App Visible - Resumed active rendering & forcing instant UI sync");
                if (bgDurationMs > 5000) {
                    const bgMinutes = (bgDurationMs / 60000).toFixed(1);
                    const resumeMsg = `💤 检测到浏览器标签页曾进入后台运行模式 [状态恢复]: 持续时长 ${bgMinutes} 分钟。安全对齐引擎时间戳，主循环继续全速续航。`;
                    console.log(resumeMsg);
                    handleLog('INFO', resumeMsg);
                    if (simulatorRef.current) {
                        simulatorRef.current.addLog('INFO', resumeMsg);
                    }
                }
                if (bgDurationMs > 15000) {
                    triggerNetworkRecoverySnapshotSyncRef.current('休眠/后台唤醒');
                }
                
                // Force timer start just in case it was stopped
                timerRef.current?.start();
                // Force an immediate UI synchronization from the simulator to get 100% correct positions list
                simulatorRef.current?.emitUpdate(true);
            }
        };
        document.addEventListener("visibilitychange", handleVisibilityChange);
        return () => document.removeEventListener("visibilitychange", handleVisibilityChange);
    }, [handleLog]);

    // Initialize Simulator & Worker
    useEffect(() => {
        const updateCallback = (
            newAccount: AccountData, 
            newPositions: Position[], 
            newLogs: LogEntry[], 
            _hedgeRecord: any, 
            newTradeLogs: TradeLog[], 
            newEvents: SystemEvent[], 
            _notification: any, 
            newRec: any
        ) => {
            // PERFORMANCE: Guard state updates by checking for material changes
            // This prevents "depth exceeded" issues if updates are rapid
            setAccount(prev => {
                const sys = settingsRef.current.system;
                const activeEx = sys.activeExchange || 'BINANCE';
                const isOkxSimWithSyncedBalance = activeEx === 'OKX' && !!sys.okxSimulated && typeof prev.okxRealBalance === 'number';
                if (sys.realTrading || isOkxSimWithSyncedBalance) {
                    const realPositions = activePositionsRef.current;
                    const totalUnrealizedPnL = realPositions.reduce((sum, p) => sum + (p.unrealizedPnL || 0), 0);
                    const realBalance = activeEx === 'OKX'
                        ? (typeof prev.okxRealBalance === 'number' ? prev.okxRealBalance : (prev.marginBalance || 0))
                        : (typeof prev.binanceRealBalance === 'number' ? prev.binanceRealBalance : (prev.marginBalance || 0));
                    // 欧易统一账户 okxRealBalance (eq) 已包含未实现盈亏，严禁再次累加 totalUnrealizedPnL
                    const totalBalance = activeEx === 'OKX' ? realBalance : (realBalance + totalUnrealizedPnL);
                    const maintMargin = realPositions.reduce((sum: number, p: any) => sum + (p.maintMargin || 0), 0);
                    const marginRatio = realBalance > 0 ? (maintMargin / realBalance * 100) : 0;
                    
                    if (
                        Math.abs((prev.totalBalance || 0) - totalBalance) < 0.001 &&
                        Math.abs((prev.unrealizedPnL || 0) - totalUnrealizedPnL) < 0.001 &&
                        Math.abs((prev.marginBalance || 0) - realBalance) < 0.001 &&
                        Math.abs((prev.maintenanceMargin || 0) - maintMargin) < 0.001 &&
                        Math.abs((prev.marginRatio || 0) - marginRatio) < 0.01
                    ) {
                        return prev;
                    }

                    return {
                        ...prev,
                        totalBalance,
                        unrealizedPnL: totalUnrealizedPnL,
                        marginBalance: realBalance,
                        ...(activeEx === 'OKX' ? { okxRealBalance: realBalance } : { binanceRealBalance: realBalance }),
                        maintenanceMargin: maintMargin,
                        marginRatio: marginRatio
                    };
                }
                if (Math.abs(prev.marginBalance - newAccount.marginBalance) < 0.01 && 
                    Math.abs(prev.marginRatio - newAccount.marginRatio) < 0.01 &&
                    Math.abs(prev.totalBalance - newAccount.totalBalance) < 0.01 &&
                    Math.abs(prev.unrealizedPnL - (newAccount.unrealizedPnL || 0)) < 0.01) {
                    return prev;
                }
                return { ...newAccount };
            });

            setPositions(prev => {
                const nonZero = newPositions.filter(p => (p.amount || 0) > 0.0001);
                const sanitized = nonZero.map(p => {
                    const existing = prev.find(ep => ep.entryId === p.entryId);
                    return {
                        ...p,
                        symbol: normalizeSymbol(p.symbol),
                        customProfitSettings: p.customProfitSettings || existing?.customProfitSettings
                    };
                });
                
                // GUARDIAN: Prevent the simulator from accidentally wiping positions during a race OR stale data state
                // Only allow wiping if the user specifically cleared it (e.g. via batchClose)
                // We check if prev had data but new set is empty WITHOUT an explicit clear reason
                if (prev.length > 0 && sanitized.length === 0) {
                    const hasActiveTrade = newTradeLogs && newTradeLogs.length > 0 && newTradeLogs[0].status === 'CLOSED';
                    // If trade logs show no recent clear action, this might be a stale empty update
                    if (!hasActiveTrade && (Date.now() - simulatorBootTimeRef.current < 2000)) {
                        console.warn("[Guardian] Intercepted stale empty positions update during boot");
                        return prev;
                    }
                }

                // Compare to previous sanitized state to avoid useless renders
                if (arePositionsEqual(prev, sanitized)) {
                    return prev;
                }
                
                return sanitized;
            });

            setLogs(prev => {
                if (prev.length === newLogs.length && (prev.length === 0 || prev[0].id === newLogs[0]?.id)) return prev;
                return newLogs;
            });
            
            setTradeLogs(prev => {
                const incoming = newTradeLogs || [];
                
                // GUARDIAN: Prevent the simulator from accidentally wiping trade logs during a race
                if (prev.length > 0 && incoming.length === 0 && (Date.now() - simulatorBootTimeRef.current < 2000)) {
                    console.warn("[Guardian] Intercepted stale empty trade logs update during boot");
                    return prev;
                }

                // Deep check: If length is same AND every log has same status, id, hedge flag, and pnl
                if (prev.length === incoming.length && prev.length > 0) {
                    const isIdentical = prev.every((p, idx) => {
                        const i = incoming[idx];
                        return i &&
                               p.entry_id === i.entry_id && 
                               p.status === i.status &&
                               p.is_hedge === i.is_hedge &&
                               p.main_entry_id === i.main_entry_id &&
                               p.binance_order_id === i.binance_order_id &&
                               p.profit_usdt === i.profit_usdt && 
                               (p.events?.length || 0) === (i.events?.length || 0);
                    });
                    if (isIdentical) return prev;
                } else if (prev.length === 0 && incoming.length === 0) {
                    return prev;
                }

                return incoming;
            });

            setSystemEvents(prev => {
                const incoming = (newEvents || []).slice(0, 100);
                if (prev.length === incoming.length && (prev.length === 0 || prev[0].id === incoming[0]?.id)) return prev;
                return incoming;
            });

            if(newRec) {
                setRecommendation(prev => {
                    if (JSON.stringify(prev) === JSON.stringify(newRec)) return prev;
                    return newRec;
                });
            }
        };

        // Create simulator with current boot state
        simulatorBootTimeRef.current = Date.now();
        const sim = new MarketSimulator(
            accountRef.current, 
            positionsRef.current, 
            settingsRef.current, 
            updateCallback, 
            tradeLogsRef.current, 
            systemEventsRef.current, 
            logsRef.current
        );

        // Link real trading automated execution callbacks via refs to prevent stale closure issues
        sim.onRealHedge = async (pos, side, amountUsdt, reason, exactQty) => {
            if (onRealHedgeRef.current) {
                await onRealHedgeRef.current(pos, side, amountUsdt, reason, exactQty);
            }
        };
        sim.onRealClose = async (pos, reason, customAmount, ratio) => {
            if (onRealCloseRef.current) {
                return await onRealCloseRef.current(pos, reason, customAmount, ratio);
            }
            return true;
        };
        sim.onRealOpen = async (pos, quantity, reason) => {
            if (onRealOpenRef.current) {
                await onRealOpenRef.current(pos, quantity, reason);
            }
        };
        sim.onRealReopen = async (symbol, side, amountUsdt, reason, extraProps) => {
            if (onRealReopenRef.current) {
                await onRealReopenRef.current(symbol, side, amountUsdt, reason, extraProps);
            }
        };
        sim.onRealStaircaseOrder = async (req) => {
            if (!onRealStaircaseOrderRef.current) {
                return {
                    success: false,
                    filledQty: 0,
                    avgPrice: 0,
                    filledAmountU: 0,
                    error: '实盘7节点下单通道尚未就绪',
                };
            }
            return await onRealStaircaseOrderRef.current(req);
        };
        sim.onStaircaseStateSynced = (symbol, state) => {
            onStaircaseStateSyncedRef.current?.(symbol, state);
        };
        sim.onLog = (type, message, immediate) => {
            handleLog(type, message, immediate);
        };

        simulatorRef.current = sim;
        
        // Timer always calls the same handleTick wrapper
        timerRef.current = new BackgroundTimer(() => handleTick());
        timerRef.current.start();

        return () => {
            if (timerRef.current) timerRef.current.stop();
        };
    }, []); 

    // Important: Propagate settings changes to the engine
    useEffect(() => {
        if (simulatorRef.current) {
            simulatorRef.current.updateSettings(settings);
        }
    }, [settings]);

    // 实盘模式下从服务端恢复 7/8 节点阶梯状态快照（防止清缓存/多端刷新导致状态丢失）
    useEffect(() => {
        if (!settings.system.realTrading) {
            hasHydratedStaircaseServerRef.current = false;
            return;
        }
        let cancelled = false;
        const controller = new AbortController();
        void (async () => {
            try {
                const resp = await fetch('/api/staircase/status', {
                    cache: 'no-store',
                    signal: controller.signal,
                });
                if (!resp.ok || cancelled) return;
                const data = await resp.json().catch(() => null);
                if (cancelled || !data?.success || !data?.states || !simulatorRef.current) return;
                const activeSyms = new Set(
                    simulatorRef.current
                        .getPositions()
                        .map((p) => normalizeSymbol(p.symbol))
                        .filter(Boolean)
                );
                simulatorRef.current.staircaseSimBridge.hydrateLiveStatesFromServer(
                    data.states,
                    activeSyms.size > 0 ? activeSyms : undefined
                );
            } catch {
                // 忽略启动水合瞬断
            }
        })();
        return () => {
            cancelled = true;
            controller.abort();
        };
    }, [settings.system.realTrading]);

    // --- ⚡ REAL-TIME DUAL-EXCHANGE USER DATA STREAM (Binance + OKX Backend Proxy WS + SSE Wakeup) ---
    useEffect(() => {
        const apiKey = sanitizeApiCredential(settings.system.binanceApiKey);
        const okxApiKey = sanitizeApiCredential(settings.system.okxApiKey);
        const okxApiSecret = sanitizeApiCredential(settings.system.okxApiSecret);
        const okxPassphrase = sanitizeApiCredential(settings.system.okxPassphrase);
        const isReal = settings.system.realTrading;
        const isOkxSimulated = !!settings.system.okxSimulated;

        const binanceStreamActive = Boolean(isReal && apiKey);
        const okxStreamActive = Boolean((isReal || isOkxSimulated) && okxApiKey && okxApiSecret && okxPassphrase);

        if (!binanceStreamActive) {
            dualExchangeWsClient.registerBinanceMainReconnectHandler(null);
            dualExchangeWsClient.reportBinanceMainStatus({
                status: 'DISCONNECTED',
                statusText: '⚪ 未配置币安主账户密钥或未启用实盘',
                configured: false,
            });
        }
        if (!okxStreamActive) {
            dualExchangeWsClient.registerOkxMainBackendReconnectHandler(null);
            fetch('/api/okx/user-stream/stop', { method: 'POST' }).catch(() => {});
        }

        if (!binanceStreamActive && !okxStreamActive) {
            return;
        }

        const startBackendBinanceUserStream = (forceReset = false) => {
            if (!binanceStreamActive || !apiKey) return;
            fetch('/api/binance/user-stream/start', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ apiKey, force: forceReset }),
            })
                .then((r) => r.json().catch(() => null))
                .then((res) => {
                    if (res?.status) {
                        applyServerBinanceStreamStatus(res.status);
                    }
                })
                .catch((err) => console.warn('[User Stream Start Error]:', err));
        };

        const startBackendOkxUserStream = () => {
            if (!okxStreamActive || !okxApiKey || !okxApiSecret || !okxPassphrase) return;
            fetch('/api/okx/user-stream/start', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    apiKey: okxApiKey,
                    apiSecret: okxApiSecret,
                    passphrase: okxPassphrase,
                    isSimulated: isOkxSimulated,
                }),
            })
                .then((r) => r.json().catch(() => null))
                .then((res) => {
                    if (res?.status) {
                        dualExchangeWsClient.reportOkxMainBackendStatus(res.status);
                    }
                })
                .catch((err) => console.warn('[OKX Main Stream Start Error]:', err));
        };

        const applyServerBinanceStreamStatus = (payload: any) => {
            if (!payload || typeof payload !== 'object' || !binanceStreamActive) return;
            const rawStatus = String(payload.status || 'CONNECTING').toUpperCase();
            const mappedStatus =
                rawStatus === 'CONNECTED'
                    ? 'CONNECTED'
                    : rawStatus === 'AUTH_ERROR'
                      ? 'AUTH_ERROR'
                      : rawStatus === 'RECONNECTING'
                        ? 'RECONNECTING'
                        : rawStatus === 'DISCONNECTED'
                          ? 'DISCONNECTED'
                          : 'CONNECTING';
            dualExchangeWsClient.reportBinanceMainStatus({
                status: mappedStatus,
                statusText: payload.statusText || '🟡 等待币安 UserData Stream 状态...',
                lastHeartbeatAt: payload.lastHeartbeatAt || payload.lastConnectedAt,
                lastReconcileAt: payload.lastEventAt,
                reconnectAttempts: payload.reconnectAttempts ?? 0,
                errorDetail: payload.errorDetail,
                errorCode: payload.errorCode,
                requestIp: payload.requestIp ?? null,
                expectedEgressIp: payload.expectedEgressIp ?? null,
            });
        };

        // 1. Trigger backend stream startups immediately
        startBackendBinanceUserStream(false);
        startBackendOkxUserStream();

        // 2. Connect to backend WebSocket to receive instant BINANCE_* & OKX_MAIN_* events
        let ws: WebSocket | null = null;
        let reconnectTimer: any = null;
        let pingTimer: any = null;
        let isClosed = false;
        let hasConnectedUserStreamOnce = false;
        let reconnectAttempts = 0;

        if (binanceStreamActive) {
            dualExchangeWsClient.reportBinanceMainStatus({
                status: 'CONNECTING',
                statusText: '🟡 正在建立币安 UserData Stream WS...',
                reconnectAttempts: 0,
            });
        }

        const getNextBackoffMs = (attempt: number) => {
            const base = Math.min(1000 * Math.pow(1.6, Math.min(Math.max(0, attempt - 1), 5)), 15000);
            return Math.round(base + Math.random() * 500);
        };

        const cleanupCurrentWs = () => {
            if (ws) {
                try {
                    ws.onopen = null;
                    ws.onmessage = null;
                    ws.onerror = null;
                    ws.onclose = null;
                    ws.close();
                } catch (e) {}
                ws = null;
            }
        };

        const registerChannelsOnSocket = (socket: WebSocket) => {
            if (socket.readyState !== WebSocket.OPEN) return;
            try {
                if (binanceStreamActive && apiKey) {
                    socket.send(JSON.stringify({ type: 'REGISTER_BINANCE_API', apiKey }));
                }
                if (okxStreamActive && okxApiKey && okxApiSecret && okxPassphrase) {
                    socket.send(
                        JSON.stringify({
                            type: 'REGISTER_OKX_API',
                            apiKey: okxApiKey,
                            apiSecret: okxApiSecret,
                            passphrase: okxPassphrase,
                            isSimulated: isOkxSimulated,
                        })
                    );
                }
            } catch (e) {}
        };

        const connectStreamWs = () => {
            if (isClosed) return;
            cleanupCurrentWs();
            try {
                const wsUrl = resolveWsUrl();
                const nextWs = new WebSocket(wsUrl);
                ws = nextWs;

                nextWs.onopen = () => {
                    if (isClosed || ws !== nextWs) return;
                    console.log('⚡ [Main UserStream WS] Connected to backend real-time gateway');
                    reconnectAttempts = 0;
                    // 只说明本地后端网关已连接，币安上游 UserDataStream 真实状态由服务端 BINANCE_USER_STREAM_STATUS 权威驱动，严禁假绿
                    if (binanceStreamActive && scoutRealtimeEventBus.getChannel('MAIN::BINANCE')?.status !== 'CONNECTED') {
                        dualExchangeWsClient.reportBinanceMainStatus({
                            status: 'CONNECTING',
                            statusText: '🟡 网关已连，等待币安 listenKey UserStream 就绪...',
                            reconnectAttempts: 0,
                        });
                    }
                    if (hasConnectedUserStreamOnce) {
                        triggerNetworkRecoverySnapshotSyncRef.current('主账号实时流重连');
                    }
                    hasConnectedUserStreamOnce = true;
                    registerChannelsOnSocket(nextWs);
                    if (pingTimer) clearInterval(pingTimer);
                    pingTimer = setInterval(() => {
                        if (ws === nextWs && nextWs.readyState === WebSocket.OPEN) {
                            try {
                                nextWs.send(JSON.stringify({ type: 'PING' }));
                                registerChannelsOnSocket(nextWs);
                            } catch (e) {}
                        }
                    }, 8000);
                };

                nextWs.onmessage = (event) => {
                    if (isClosed || ws !== nextWs) return;
                    try {
                        const msg = JSON.parse(event.data);
                        if (msg.type === 'PONG') {
                            if (binanceStreamActive) {
                                const cur = scoutRealtimeEventBus.getChannel('MAIN::BINANCE');
                                if (cur && cur.status === 'CONNECTED') {
                                    dualExchangeWsClient.reportBinanceMainStatus({
                                        status: 'CONNECTED',
                                        statusText: cur.statusText || '🟢 币安 UserData Stream 实时推送中',
                                        lastHeartbeatAt: Date.now(),
                                        reconnectAttempts: 0,
                                    });
                                }
                            }
                            return;
                        }
                        if (msg.type === 'BINANCE_USER_STREAM_STATUS' && msg.data) {
                            applyServerBinanceStreamStatus(msg.data);
                            return;
                        }
                        if (msg.type === 'OKX_MAIN_STREAM_STATUS' && msg.data) {
                            dualExchangeWsClient.reportOkxMainBackendStatus(msg.data);
                            return;
                        }
                        if (msg.type === 'OKX_MAIN_POSITIONS_DELTA' && Array.isArray(msg.data)) {
                            dualExchangeWsClient.reportOkxMainBackendPositions(msg.data);
                            return;
                        }
                        if (msg.type === 'OKX_MAIN_BALANCE_UPDATE' && msg.data) {
                            dualExchangeWsClient.reportOkxMainBackendBalance(msg.data);
                            return;
                        }
                        if (msg.type === 'OKX_MAIN_ORDER_EVENT' && msg.data) {
                            dualExchangeWsClient.reportOkxMainBackendOrder(msg.data);
                            return;
                        }
                        if (msg.type === 'OKX_MAIN_RECOVERED') {
                            dualExchangeWsClient.reportOkxMainBackendRecovered();
                            return;
                        }
                        if (msg.type === 'BINANCE_USER_STREAM_RECOVERED' && binanceStreamActive) {
                            dualExchangeWsClient.reportBinanceMainStatus({
                                status: 'CONNECTED',
                                statusText: '🟢 币安 UserData Stream 已重连并同步',
                                lastHeartbeatAt: Date.now(),
                                lastReconcileAt: Date.now(),
                                reconnectAttempts: 0,
                            });
                            dualExchangeWsClient.reportBinanceMainEvent('USER_STREAM_RECOVERED', msg);
                            triggerNetworkRecoverySnapshotSyncRef.current('币安用户流重连');
                            return;
                        }
                        if (msg.type === 'BINANCE_TRADE_LITE' && msg.data && binanceStreamActive) {
                            dualExchangeWsClient.reportBinanceMainEvent('TRADE_LITE', msg.data);
                            return;
                        }
                        if (msg.type === 'BINANCE_ORDER_TRADE_UPDATE' && msg.data && binanceStreamActive) {
                            const tradeData = msg.data;
                            console.log('⚡ [Binance Instant Execution]:', tradeData);
                            logBinancePushEvent('TRADE_UPDATE', tradeData);
                            dualExchangeWsClient.reportBinanceMainEvent('ORDER_TRADE_UPDATE', tradeData);
                            try {
                                window.dispatchEvent(new CustomEvent('BINANCE_TRADE_CONFIRMED', { detail: tradeData }));
                            } catch (e) {}
                            const cleanSym = normalizeSymbol(tradeData.symbol);
                            const clientOrdId = String(tradeData.clientOrderId || '');
                            const rawPosSide = String(tradeData.positionSide || '').toUpperCase();
                            const tradePosSide =
                                rawPosSide === 'LONG' || rawPosSide === 'SHORT'
                                    ? rawPosSide
                                    : String(tradeData.side || '').toUpperCase() === 'BUY'
                                        ? 'LONG'
                                        : 'SHORT';
                            const sideLockKey = `${cleanSym}_${tradePosSide}`;
                            const hasPendingLocalClose =
                                pendingClosesRef.current.has(sideLockKey) ||
                                clientOrdId.startsWith('AMP_') ||
                                clientOrdId.startsWith('CLS_');

                            if (!hasPendingLocalClose && tradeData.action !== 'CLOSE') {
                                recentlyClosedPositionsRef.current.delete(cleanSym);
                                recentlyClosedPositionsRef.current.delete(sideLockKey);
                                pendingClosesRef.current.delete(sideLockKey);
                                pendingClosesRef.current.delete(cleanSym);
                                setManuallyClosedSymbols(prev => {
                                    if (!prev.has(cleanSym)) return prev;
                                    const next = new Set(prev);
                                    next.delete(cleanSym);
                                    return next;
                                });
                                try { localStorage.removeItem('SAVIOR_LAST_BATCH_CLOSE_TS'); } catch (_) {}
                            }

                            if (simulatorRef.current) {
                                // 🔒 若该推送属于本系统在途砍仓/平仓，仅在已生成砍仓流水后允许 300ms 整单汇总 realizedPnl 对账更新
                                if (!hasPendingLocalClose || tradeData.isAggregatedOrderPnl) {
                                    lastBinanceWsMutationAtRef.current = Date.now();
                                    simulatorRef.current.handleInstantBinanceTrade(tradeData);
                                    setTradeLogs([...simulatorRef.current.tradeLogs]);
                                    tradeLogsRef.current = [...simulatorRef.current.tradeLogs];
                                    const updatedList = simulatorRef.current.getPositions();
                                    setPositions([...updatedList]);
                                    setBinanceRealPositions([...updatedList]);
                                }

                                // ⚡ 0毫秒立即释放开仓/补仓在途锁（平仓/砍仓锁由平仓流程统一释放）
                                pendingHedgesRef.current.delete(cleanSym);
                                pendingHedgesRef.current.delete(`${cleanSym}_LONG`);
                                pendingHedgesRef.current.delete(`${cleanSym}_SHORT`);
                                inFlightRefillRef.current.delete(`${cleanSym}_LONG`);
                                inFlightRefillRef.current.delete(`${cleanSym}_SHORT`);
                                if (!hasPendingLocalClose) {
                                    pendingClosesRef.current.delete(sideLockKey);
                                    pendingClosesRef.current.delete(cleanSym);
                                }
                                simulatorRef.current.emitUpdate(true);
                            }

                            // 外部/手机App成交触发缓存旁路对账，毫秒级对齐资金与字段，杜绝命中旧缓存
                            if (typeof (window as any).triggerApiSync === 'function') {
                                (window as any).triggerApiSync(false, cleanSym, !hasPendingLocalClose, tradeData.orderId);
                            }
                        } else if (msg.type === 'BINANCE_ACCOUNT_UPDATE' && msg.data && binanceStreamActive) {
                            const accData = msg.data;
                            console.log('⚡ [Binance Instant Account Update]:', accData);
                            logBinancePushEvent('ACCOUNT_UPDATE', accData);
                            dualExchangeWsClient.reportBinanceMainEvent('ACCOUNT_UPDATE', accData);
                            const now = Date.now();
                            if (Array.isArray(accData.P) && accData.P.length > 0) {
                                lastBinanceWsMutationAtRef.current = now;
                                for (const p of accData.P) {
                                    const cleanSym = normalizeSymbol(p?.s || '');
                                    if (!cleanSym) continue;
                                    const amt = parseFloat(String(p?.pa ?? '0'));
                                    const ps = String(p?.ps || 'BOTH').toUpperCase();
                                    if (Math.abs(amt) <= 0.00001) {
                                        recentlyOpenedPositionsRef.current.delete(cleanSym);
                                        recentlyOpenedPositionsRef.current.delete(`BINANCE_${cleanSym}`);
                                        if (ps === 'LONG' || ps === 'SHORT') {
                                            recentlyClosedPositionsRef.current.set(`${cleanSym}_${ps}`, now);
                                        } else {
                                            recentlyClosedPositionsRef.current.set(`${cleanSym}_LONG`, now);
                                            recentlyClosedPositionsRef.current.set(`${cleanSym}_SHORT`, now);
                                            recentlyClosedPositionsRef.current.set(cleanSym, now);
                                        }
                                    } else {
                                        const inferredSide =
                                            ps === 'LONG' ? 'LONG' : ps === 'SHORT' ? 'SHORT' : amt > 0 ? 'LONG' : 'SHORT';
                                        recentlyClosedPositionsRef.current.delete(`${cleanSym}_${inferredSide}`);
                                        recentlyClosedPositionsRef.current.delete(cleanSym);
                                        pendingClosesRef.current.delete(`${cleanSym}_${inferredSide}`);
                                        pendingClosesRef.current.delete(cleanSym);
                                        setManuallyClosedSymbols(prev => {
                                            if (!prev.has(cleanSym)) return prev;
                                            const next = new Set(prev);
                                            next.delete(cleanSym);
                                            return next;
                                        });
                                        try { localStorage.removeItem('SAVIOR_LAST_BATCH_CLOSE_TS'); } catch (_) {}
                                    }
                                }
                            }
                            if (simulatorRef.current) {
                                simulatorRef.current.handleInstantAccountUpdate(accData);
                                const updatedList = simulatorRef.current.getPositions();
                                setPositions([...updatedList]);
                                setBinanceRealPositions([...updatedList]);
                            }
                            if (Array.isArray(accData.P) && accData.P.length > 0 && typeof (window as any).triggerApiSync === 'function') {
                                (window as any).triggerApiSync(false, undefined, true);
                            }
                        }
                    } catch (e) {}
                };

                nextWs.onerror = () => {
                    if (isClosed || ws !== nextWs) return;
                    if (binanceStreamActive) {
                        dualExchangeWsClient.reportBinanceMainStatus({
                            status: 'RECONNECTING',
                            statusText: '🟡 币安 UserData Stream 本地网关波动，自动重连中...',
                            reconnectAttempts,
                            errorDetail: 'WebSocket 连接异常，已自动切换 5s REST 对账兜底',
                        });
                    }
                    try { nextWs.close(); } catch (e) {}
                };

                nextWs.onclose = () => {
                    if (pingTimer) {
                        clearInterval(pingTimer);
                        pingTimer = null;
                    }
                    if (!isClosed && ws === nextWs) {
                        ws = null;
                        reconnectAttempts += 1;
                        if (binanceStreamActive) {
                            dualExchangeWsClient.reportBinanceMainStatus({
                                status: 'RECONNECTING',
                                statusText: `🟡 币安 UserData Stream 网关重连中 (第 ${reconnectAttempts} 次)`,
                                reconnectAttempts,
                            });
                        }
                        if (reconnectTimer) clearTimeout(reconnectTimer);
                        reconnectTimer = setTimeout(connectStreamWs, getNextBackoffMs(reconnectAttempts));
                    }
                };
            } catch (err) {
                if (pingTimer) {
                    clearInterval(pingTimer);
                    pingTimer = null;
                }
                if (!isClosed) {
                    reconnectAttempts += 1;
                    if (reconnectTimer) clearTimeout(reconnectTimer);
                    reconnectTimer = setTimeout(connectStreamWs, getNextBackoffMs(reconnectAttempts));
                }
            }
        };

        const forceReconnectStream = () => {
            if (isClosed) return;
            reconnectAttempts = 0;
            if (binanceStreamActive) {
                dualExchangeWsClient.reportBinanceMainStatus({
                    status: 'CONNECTING',
                    statusText: '🟡 正在清除错误锁并重新申请币安 listenKey...',
                    reconnectAttempts: 0,
                    errorDetail: undefined,
                    errorCode: undefined,
                    requestIp: null,
                    expectedEgressIp: null,
                });
            }
            startBackendBinanceUserStream(true);
            startBackendOkxUserStream();
            if (reconnectTimer) {
                clearTimeout(reconnectTimer);
                reconnectTimer = null;
            }
            if (pingTimer) {
                clearInterval(pingTimer);
                pingTimer = null;
            }
            connectStreamWs();
        };

        if (binanceStreamActive) {
            dualExchangeWsClient.registerBinanceMainReconnectHandler(forceReconnectStream);
        }
        if (okxStreamActive) {
            dualExchangeWsClient.registerOkxMainBackendReconnectHandler(startBackendOkxUserStream);
        }

        // Redundant SSE channel wakeup for main_binance / main_okx in case WS misses a packet
        const unsubSse = scoutSseClient.subscribe((evt) => {
            if (isClosed) return;
            if (evt.kind === 'main_binance' && binanceStreamActive) {
                const subEv = evt.data?.event;
                if (subEv === 'ORDER_TRADE_UPDATE' || subEv === 'ACCOUNT_UPDATE' || subEv === 'RECOVERED') {
                    if (typeof (window as any).triggerApiSync === 'function') {
                        (window as any).triggerApiSync(false, undefined, true);
                    }
                }
            } else if (evt.kind === 'main_okx' && okxStreamActive) {
                const subEv = evt.data?.event;
                if (subEv === 'RECOVERED' && typeof (window as any).triggerOkxSync === 'function') {
                    (window as any).triggerOkxSync(true);
                }
            }
        });

        window.addEventListener('savior-power-resume', forceReconnectStream);
        window.addEventListener('online', forceReconnectStream);

        connectStreamWs();

        return () => {
            isClosed = true;
            unsubSse();
            dualExchangeWsClient.registerBinanceMainReconnectHandler(null);
            dualExchangeWsClient.registerOkxMainBackendReconnectHandler(null);
            window.removeEventListener('savior-power-resume', forceReconnectStream);
            window.removeEventListener('online', forceReconnectStream);
            if (pingTimer) clearInterval(pingTimer);
            if (reconnectTimer) clearTimeout(reconnectTimer);
            cleanupCurrentWs();
        };
    }, [
        settings.system.binanceApiKey,
        settings.system.okxApiKey,
        settings.system.okxApiSecret,
        settings.system.okxPassphrase,
        settings.system.okxSimulated,
        settings.system.realTrading,
    ]);

    // --- GLOBAL BINANCE BACKGROUND SYNC ---
    // Polls Binance Futures balance and positions every 8 seconds when realTrading is active.
    // This runs globally in the background so sync never stops when panels are closed!
    useEffect(() => {
        const apiKey = sanitizeApiCredential(settings.system.binanceApiKey);
        const apiSecret = sanitizeApiCredential(settings.system.binanceApiSecret);
        const isReal = settings.system.realTrading;

        if (!isReal || !apiKey || !apiSecret) {
            return;
        }

        let isUnmounted = false;
        let isSyncing = false;
        let rateLimitBackoffUntil = 0;
        let lastUserTradesFetchTime = 0;

        const isTransientConnectionFailure = (err: any): boolean => {
            if (!err) return false;
            if (err.name === 'AbortError') return false;
            const msg = String(err.message || err || '').toLowerCase();
            if (msg.includes('abort')) return false;
            return (
                err.name === 'TypeError' ||
                msg.includes('failed to fetch') ||
                msg.includes('fetch failed') ||
                msg.includes('networkerror') ||
                msg.includes('load failed')
            );
        };

        const fetchRealState = async (silent = true, force = false, bypassBalanceCache = false) => {
            if (isSyncing && !force && !bypassBalanceCache) return { success: false };
            if (Date.now() < rateLimitBackoffUntil && !force) {
                return { success: false };
            }

            isSyncing = true;
            const reqStartedAt = Date.now();
            recordFlightActionThrottled('RISK_RECONCILE_START', { source: 'App:fetchRealState', force }, 30000);
            try {
                let response: Response | null = null;
                const maxAttempts = 2;
                for (let attempt = 1; attempt <= maxAttempts; attempt++) {
                    const controller = new AbortController();
                    const timeout = setTimeout(() => controller.abort(), 16000); // 16s timeout (覆盖后端时间同步6s+账户查询8s)
                    try {
                        response = await fetch("/api/binance/validate-and-balance", {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ apiKey, apiSecret, force, bypassCache: Boolean(force || bypassBalanceCache) }),
                            signal: controller.signal
                        });
                        break;
                    } catch (fetchErr: any) {
                        const canRetry =
                            attempt < maxAttempts &&
                            !isUnmounted &&
                            Date.now() >= rateLimitBackoffUntil &&
                            isTransientConnectionFailure(fetchErr);
                        if (!canRetry) {
                            throw fetchErr;
                        }
                        console.warn(`[Binance Background Sync] Transient connection failure (${fetchErr?.message || fetchErr}), retrying once in 1.2s...`);
                        await new Promise<void>(resolve => setTimeout(resolve, 1200));
                        if (isUnmounted) {
                            return { success: false };
                        }
                    } finally {
                        clearTimeout(timeout);
                    }
                }
                if (!response) {
                    return { success: false };
                }
                
                if (response.ok) {
                    const text = await response.text();
                    if (!text || !text.trim()) {
                        return { success: false };
                    }
                    if (text.trim().startsWith('<') || text.toLowerCase().includes('doctype html')) {
                        console.warn("[Binance Background Sync] Received HTML error page instead of JSON. Server might be restarting or unresponsive.");
                        return { success: false };
                    }
                    let data: any = null;
                    try {
                        data = JSON.parse(text);
                    } catch (parseErr) {
                        console.warn("[Binance Background Sync] JSON parse error:", parseErr);
                        return { success: false, error: "JSON parse error" };
                    }
                    if (data && data.success) {
                        if (data.silentSkip || typeof data.marginBalance !== 'number') {
                            return { success: true, silentSkip: true };
                        }
                        const balance = data.marginBalance;
                        const realPositions = data.activePositions || [];
                        
                        const activeEx = settingsRef.current.system.activeExchange || 'BINANCE';
                        const taggedBinancePositions = realPositions.map((p: any) => ({ ...p, exchange: 'BINANCE' as const }));
                        if (simulatorRef.current) {
                            if (activeEx === 'BINANCE') {
                                simulatorRef.current.updateRealBalance(balance);
                            }
                        }
                        
                        setAccount(prev => ({
                            ...prev,
                            binanceRealBalance: balance,
                            ...(activeEx === 'BINANCE' ? {
                                marginBalance: balance,
                                totalBalance: balance,
                                maintenanceMargin: realPositions.reduce((sum: number, p: any) => sum + (p.maintMargin || 0), 0),
                                marginRatio: (realPositions.length > 0 && balance > 0) ? (realPositions.reduce((sum: number, p: any) => sum + (p.maintMargin || 0), 0) / balance * 100) : 0
                            } : {})
                        }));
                        
                        if (lastBinanceWsMutationAtRef.current > reqStartedAt) {
                            setTimeout(() => {
                                void (window as any).triggerApiSync?.(false, undefined, true);
                            }, 350);
                        } else if (simulatorRef.current) {
                            setRawExchangePositions(prev => [
                                ...prev.filter(p => p && (p.exchange || 'BINANCE') !== 'BINANCE'),
                                ...taggedBinancePositions.filter((p: Position) => p && (p.amount || 0) > 0 && !p.isAmputatedToZero && !p.isBeingClosed)
                            ]);
                            const preservedOkxPositions = simulatorRef.current.getPositions().filter(
                                p => p && p.exchange === 'OKX' && !p.isBeingClosed && !p.isAmputatedToZero && (p.amount || 0) > 0.0001
                            );
                            simulatorRef.current.setPositions([...taggedBinancePositions, ...preservedOkxPositions]);
                            if (!hasHydratedStaircaseServerRef.current) {
                                hasHydratedStaircaseServerRef.current = true;
                                const activeHydrateSyms = new Set(
                                    [...taggedBinancePositions, ...preservedOkxPositions]
                                        .map((p: Position) => normalizeSymbol(p.symbol))
                                        .filter(Boolean)
                                );
                                void fetch('/api/staircase/status', { cache: 'no-store' })
                                    .then((r) => (r.ok ? r.json() : null))
                                    .then((stData) => {
                                        if (stData?.success && stData?.states && simulatorRef.current) {
                                            simulatorRef.current.staircaseSimBridge.hydrateLiveStatesFromServer(
                                                stData.states,
                                                activeHydrateSyms.size > 0 ? activeHydrateSyms : undefined
                                            );
                                        }
                                    })
                                    .catch(() => {});
                            }
                            const enrichedPositions = simulatorRef.current.getPositions();
                            setBinanceRealPositions(enrichedPositions);
                            setPositions(enrichedPositions);
                        } else {
                            setRawExchangePositions(prev => [
                                ...prev.filter(p => p && (p.exchange || 'BINANCE') !== 'BINANCE'),
                                ...taggedBinancePositions.filter((p: Position) => p && (p.amount || 0) > 0 && !p.isAmputatedToZero && !p.isBeingClosed)
                            ]);
                            setBinanceRealPositions(taggedBinancePositions);
                            setPositions(taggedBinancePositions);
                        }

                        // --- 🔒 REAL TRADES RECONCILIATION FROM BINANCE (userTrades) ---
                        // Fetch official executed trades from Binance (throttled to once per 180s in background to preserve rate limits, instant on force, skipped if rateLimited fallback)
                        const shouldFetchTrades = !data.rateLimited && (force || (Date.now() - lastUserTradesFetchTime > 180000));
                        if (shouldFetchTrades) {
                            lastUserTradesFetchTime = Date.now();
                            // 异步非阻塞执行流水核对，让基础持仓与资金状态先行秒级响应完成，彻底杜绝转圈卡死
                            (async () => {
                                try {
                                    const lookbackHours = settingsRef.current?.system?.syncHistoryLookbackHours || 1;
                                    const lookbackMs = lookbackHours * 3600 * 1000;
                                    const recentLogSymbols = simulatorRef.current 
                                        ? simulatorRef.current.tradeLogs.slice(0, 10).map(l => l.symbol).filter(Boolean)
                                        : [];
                                    const activeSymbols = Array.from(new Set([
                                        ...realPositions.map((p: any) => p.symbol),
                                        ...recentLogSymbols,
                                        ...(tradeLogSearchSymbol ? [tradeLogSearchSymbol] : [])
                                    ].filter(Boolean))).slice(0, 15);

                                    if (activeSymbols.length > 0) {
                                        const controller = new AbortController();
                                        const fetchTimeout = setTimeout(() => controller.abort(), 6000);
                                        const tradeResp = await fetch("/api/binance/user-trades", {
                                            method: "POST",
                                            headers: { "Content-Type": "application/json" },
                                            body: JSON.stringify({
                                                apiKey,
                                                apiSecret,
                                                symbols: activeSymbols,
                                                startTime: Math.max(
                                                    simulatorRef.current?.clearedTradeLogsTimestamp || 0,
                                                    Date.now() - lookbackMs // 可配置流水回溯（默认1小时），数据精炼响应极速
                                                ),
                                                limit: 50
                                            }),
                                            signal: controller.signal
                                        });
                                        clearTimeout(fetchTimeout);
                                        if (tradeResp.ok) {
                                            const tradeJson = await tradeResp.json();
                                            if (tradeJson && tradeJson.success && Array.isArray(tradeJson.trades)) {
                                                if (simulatorRef.current) {
                                                    simulatorRef.current.reconcileRealTradesFromBinance(tradeJson.trades);
                                                    setTradeLogs([...simulatorRef.current.tradeLogs]);
                                                    tradeLogsRef.current = [...simulatorRef.current.tradeLogs];
                                                }
                                            }
                                        }
                                    }
                                } catch (tradeErr) {
                                    console.warn("[Binance Background Sync] userTrades reconcile warning:", tradeErr);
                                }
                            })();
                        }

                        // --- AUTO TRANSFER TRIGGER ---
                        const latestSystem = settingsRef.current?.system;
                        const autoTransferEnabled = !!latestSystem?.enableAutoTransfer;
                        const threshold = latestSystem?.autoTransferThreshold || 1000;
                        const amount = latestSystem?.autoTransferAmount || 200;
                        
                        if (autoTransferEnabled && typeof balance === 'number' && balance > threshold) {
                            const now = Date.now();
                            // 5 minutes cooldown between auto-transfers to prevent double-triggering
                            if (now - lastAutoTransferTimeRef.current > 5 * 60 * 1000) {
                                lastAutoTransferTimeRef.current = now;
                                handleLog('INFO', `🚀 [自动资金划转] 检测到合约可用账户余额 (${balance.toFixed(2)} USDT) 已超过设定的阈值 (${threshold} USDT)，开始执行自动划转：划转 ${amount} USDT 到现货账户...`);
                                
                                fetch("/api/binance/transfer", {
                                    method: "POST",
                                    headers: { "Content-Type": "application/json" },
                                    body: JSON.stringify({
                                        apiKey,
                                        apiSecret,
                                        asset: "USDT",
                                        amount: amount,
                                        type: "UMFUTURE_MAIN" // Futures to Spot
                                    })
                                })
                                .then(async r => {
                                    const result = await r.json();
                                    if (r.ok && result.success) {
                                        handleLog('SUCCESS', `🟢 [自动资金划转成功] 已成功从合约账户划转 ${amount} USDT 到现货账户！(流水号: ${result.tranId})`);
                                        audioService.speak(`自动划转成功，已将 ${amount} 美元划转至现货账户`);
                                    } else {
                                        handleLog('DANGER', `❌ [自动资金划转失败] 划转执行失败: ${result.error || '未知网络错误'}`);
                                        audioService.speak("自动资金划转失败，请检查账户可用额度或API权限", true);
                                    }
                                })
                                .catch(err => {
                                    handleLog('DANGER', `❌ [自动资金划转异常] 划转请求遇到网络异常: ${err.message || err}`);
                                });
                            }
                        }
                        return data;
                    } else {
                        if (data && data.rateLimited) {
                            rateLimitBackoffUntil = Date.now() + 20000;
                            console.warn("[Binance Background Sync] Rate limit reached. Backing off for 20s...");
                        } else {
                            if (data?.error) {
                                console.warn("[Binance Background Sync] API Sync Notice:", data.error);
                            }
                            if (data && (data.code === -2015 || (typeof data.error === 'string' && (data.error.includes('-2015') || data.error.includes('权限不足'))))) {
                                handleLog('DANGER', '⚠️ 币安 API 密钥无效或权限不足！请检查是否已正确开启“期货交易 (Enable Futures)”权限，并检查 IP 白名单设置。');
                                const ipMatch = String(data.error || '').match(/request ip:\s*([\d\.]+)/i) || String(data.msg || '').match(/request ip:\s*([\d\.]+)/i);
                                if (ipMatch && ipMatch[1]) {
                                    window.dispatchEvent(new CustomEvent('savior_ip_change_alert', { detail: { newIp: ipMatch[1] } }));
                                }
                            }
                        }
                        return data || { success: false };
                    }
                } else if (response.status === 429) {
                    rateLimitBackoffUntil = Date.now() + 20000;
                    console.warn("[Binance Background Sync] HTTP 429 Rate limit exceeded. Backing off for 20s...");
                    return { success: false, rateLimited: true };
                } else {
                    const errorText = await response.text();
                    console.warn("[Binance Background Sync] Request Notice:", response.status, errorText);
                    return { success: false, error: errorText };
                }
            } catch (err: any) {
                if (err && (err.name === 'AbortError' || err.message?.includes('aborted') || err.message?.includes('abort'))) {
                    console.log("[Binance Background Sync] Request was aborted gracefully.");
                } else {
                    console.warn("[Binance Background Sync] Sync transient failure:", err.message || err);
                }
                return { success: false, error: err?.message || String(err) };
            } finally {
                isSyncing = false;
            }
        };

        // ⚡ 极速主动抓取指定币种成交记录通道 (Fast-Track Trade Fetching)
        const fetchInstantTradeRecords = async (targetSymbol: string, orderId?: string | number, action?: string): Promise<boolean> => {
            if (!targetSymbol) return false;
            const cleanSym = normalizeSymbol(targetSymbol);
            const apiKey = settingsRef.current.system.binanceApiKey;
            const apiSecret = settingsRef.current.system.binanceApiSecret;
            if (!apiKey || !apiSecret || !settingsRef.current.system.realTrading) return false;

            try {
                const resp = await fetch("/api/binance/fast-user-trades", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        apiKey,
                        apiSecret,
                        symbol: cleanSym,
                        limit: 10
                    })
                });
                if (resp.ok) {
                    const data = await resp.json();
                    if (data && data.success && Array.isArray(data.trades) && data.trades.length > 0) {
                        if (simulatorRef.current) {
                            simulatorRef.current.reconcileRealTradesFromBinance(data.trades);
                            setTradeLogs([...simulatorRef.current.tradeLogs]);
                            tradeLogsRef.current = [...simulatorRef.current.tradeLogs];
                            setPositions([...simulatorRef.current.getPositions()]);
                            setBinanceRealPositions([...simulatorRef.current.getPositions()]);

                            // ⚡ 0毫秒立即释放该币种在途锁并唤醒策略引擎
                            pendingHedgesRef.current.delete(cleanSym);
                            pendingHedgesRef.current.delete(`${cleanSym}_LONG`);
                            pendingHedgesRef.current.delete(`${cleanSym}_SHORT`);
                            inFlightRefillRef.current.delete(`${cleanSym}_LONG`);
                            inFlightRefillRef.current.delete(`${cleanSym}_SHORT`);
                            pendingClosesRef.current.delete(`${cleanSym}_LONG`);
                            pendingClosesRef.current.delete(`${cleanSym}_SHORT`);
                            simulatorRef.current.emitUpdate(true);
                        }
                        // 如果指定了 orderId，且已成功匹配对账，返回 true 提示已确认；若未匹配则返回 false 继续探针
                        if (orderId && Array.isArray(data.trades)) {
                            const matched = data.trades.some((t: any) => String(t.orderId) === String(orderId));
                            if (matched) return true;
                            return false;
                        }
                        return true;
                    }
                }
            } catch (e) {
                // Background safe probe catch
            }
            return false;
        };

        // 存储当前正在轮询中的币种定时器与关联 orderId，严格防止单币并发定时器风暴与丢失已入账订单编号
        const activePollingSymbols = new Map<string, { timer: any; orderId?: string | number }>();

        const triggerInstantTradeFetch = (targetSymbol: string, orderId?: string | number, action?: string) => {
            if (!targetSymbol) return;
            const cleanSym = normalizeSymbol(targetSymbol);

            // 🛡️ 防重机制：如果该币种已存在轮询定时器，清除旧定时器但保留既有 orderId，避免后续无 orderId 触发覆盖掉跳过依据
            const prevEntry = activePollingSymbols.get(cleanSym);
            if (prevEntry) {
                clearTimeout(prevEntry.timer);
                activePollingSymbols.delete(cleanSym);
            }
            const effectiveOrderId =
                orderId !== undefined && orderId !== null && String(orderId).trim() !== ''
                    ? orderId
                    : prevEntry?.orderId;

            // ⚡ 单次轻量级延迟对账（服务端 /api/binance/order 已内置 0ms WS 推送与 300ms 流水补齐，此处仅在 800ms 后做一次兜底确认，杜绝高频连发）
            const singleTimer = setTimeout(async () => {
                activePollingSymbols.delete(cleanSym);
                try {
                    if (effectiveOrderId && simulatorRef.current?.tradeLogs) {
                        const orderIdStr = String(effectiveOrderId);
                        const isConfirmed = simulatorRef.current.tradeLogs.some(l => 
                            (l.binance_order_id && String(l.binance_order_id) === orderIdStr)
                        );
                        if (isConfirmed) return;
                    }
                    await fetchInstantTradeRecords(targetSymbol, effectiveOrderId, action);
                } catch (_) {}
            }, 800);

            activePollingSymbols.set(cleanSym, { timer: singleTimer, orderId: effectiveOrderId });
        };

        (window as any).fetchInstantTradeRecords = triggerInstantTradeFetch;

        let syncDebounceTimer: any = null;
        let syncDebounceDueAt = 0;
        let syncPendingForce = false;
        let syncPendingBypass = false;
        let syncPendingResolvers: Array<(ok: boolean) => void> = [];
        const resolveSyncWaiters = (ok: boolean) => {
            const waiters = syncPendingResolvers.splice(0, syncPendingResolvers.length);
            waiters.forEach(resolve => resolve(ok));
        };
        // Expose a global function to trigger sync with primary WS & debounced REST fallback
        (window as any).triggerApiSync = (force = false, targetSymbol?: string, bypassBalanceCache = false, orderId?: string | number): Promise<boolean> => {
            if (targetSymbol) {
                triggerInstantTradeFetch(targetSymbol, orderId);
            }
            // 当指定了单币 targetSymbol 时，避免使用 force=true 强制穿透全量历史流水缓存，保护 IP 权重
            const callEffectiveForce = targetSymbol ? false : Boolean(force);
            const callEffectiveBypass = Boolean(force || bypassBalanceCache);
            syncPendingForce = syncPendingForce || callEffectiveForce;
            syncPendingBypass = syncPendingBypass || callEffectiveBypass;

            const now = Date.now();
            const desiredDueAt = now + (targetSymbol ? 500 : 700);

            return new Promise<boolean>((resolve) => {
                syncPendingResolvers.push(resolve);
                // 🛡️ 若已有更早（或相同）截止时间的防抖定时器（如 ORDER_TRADE_UPDATE 500ms 后紧跟 ACCOUNT_UPDATE 700ms），
                // 严禁把到期时间向后推迟到 700ms，仅合并 force/bypass 标记并沿用原更早计时器
                if (syncDebounceTimer !== null && syncDebounceDueAt > 0 && syncDebounceDueAt <= desiredDueAt) {
                    return;
                }
                if (syncDebounceTimer !== null) {
                    clearTimeout(syncDebounceTimer);
                }
                syncDebounceDueAt = desiredDueAt;
                const delayMs = Math.max(0, desiredDueAt - now);
                syncDebounceTimer = setTimeout(async () => {
                    syncDebounceTimer = null;
                    syncDebounceDueAt = 0;
                    const runForce = syncPendingForce;
                    const runBypass = syncPendingBypass;
                    syncPendingForce = false;
                    syncPendingBypass = false;
                    const res = await fetchRealState(true, runForce, runBypass);
                    resolveSyncWaiters(Boolean(res && res.success && !res.silentSkip));
                }, delayMs);
            });
        };

        // Initial staggered sync (1500ms) to avoid boot request burst
        const timer = setTimeout(() => {
            fetchRealState(false, true, true);
        }, 1500);

        // Adaptive fallback loop: 45s quiet reconciliation when UserDataStream WS is connected, 5s fast fallback if WS drops/errored
        let lastBinanceRestSyncAt = Date.now();
        const interval = setInterval(() => {
            const wsHealthy = dualExchangeWsClient.isMainChannelConnected('BINANCE');
            const minGapMs = wsHealthy ? 45000 : 5000;
            if (Date.now() - lastBinanceRestSyncAt >= minGapMs) {
                lastBinanceRestSyncAt = Date.now();
                void fetchRealState(true, false, !wsHealthy);
            }
        }, 5000);

        return () => {
            isUnmounted = true;
            clearTimeout(timer);
            clearInterval(interval);
            if (syncDebounceTimer) clearTimeout(syncDebounceTimer);
            syncDebounceTimer = null;
            syncDebounceDueAt = 0;
            syncPendingForce = false;
            syncPendingBypass = false;
            resolveSyncWaiters(false);
            for (const [, entry] of activePollingSymbols.entries()) {
                clearTimeout(entry.timer);
            }
            activePollingSymbols.clear();
            delete (window as any).triggerApiSync;
            delete (window as any).fetchInstantTradeRecords;
        };
    }, [settings.system.realTrading, settings.system.binanceApiKey, settings.system.binanceApiSecret]);

    // --- GLOBAL OKX BACKGROUND SYNC + REAL-TIME PRIVATE WS ---
    // Connects OKX V5 Private WebSocket for instant main-account updates, with adaptive REST fallback reconciliation.
    useEffect(() => {
        const okxApiKey = settings.system.okxApiKey;
        const okxApiSecret = settings.system.okxApiSecret;
        const okxPassphrase = settings.system.okxPassphrase;
        const isReal = settings.system.realTrading;
        const isOkxSimulated = !!settings.system.okxSimulated;

        if ((!isReal && !isOkxSimulated) || !okxApiKey || !okxApiSecret || !okxPassphrase) {
            dualExchangeWsClient.syncMainOkxCredentials(
                {
                    enabled: false,
                    apiKey: okxApiKey || '',
                    apiSecret: okxApiSecret || '',
                    passphrase: okxPassphrase || '',
                    isSimulated: isOkxSimulated,
                },
                {}
            );
            return;
        }

        let isSyncingOkx = false;
        let lastOkxRestSyncAt = 0;

        let okxRateLimitBackoffUntil = 0;

        const fetchOkxState = async (): Promise<boolean> => {
            if (isSyncingOkx) return false;
            if (Date.now() < okxRateLimitBackoffUntil || isGatewayRateLimited()) return false;
            isSyncingOkx = true;
            const reqStartedAt = Date.now();
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 10000);
            try {
                const resp = await fetch("/api/okx/account", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        apiKey: okxApiKey,
                        apiSecret: okxApiSecret,
                        passphrase: okxPassphrase,
                        isSimulated: isOkxSimulated
                    }),
                    signal: controller.signal
                });
                if (resp.status === 429) {
                    const waitMs = markGatewayRateLimited(resp, 15000, 60000);
                    okxRateLimitBackoffUntil = Date.now() + waitMs;
                    return false;
                }
                if (!resp.ok) return false;
                const data = await resp.json().catch(() => null);
                if (!data || !data.success) return false;
                okxRateLimitBackoffUntil = 0;
                lastOkxRestSyncAt = Date.now();

                const okxBalance = typeof data.marginBalance === 'number' ? data.marginBalance : 0;
                const okxAvailable = typeof data.availableBalance === 'number' ? data.availableBalance : okxBalance;
                const activeEx = settingsRef.current.system.activeExchange || 'BINANCE';
                const taggedOkxPositions: Position[] = (Array.isArray(data.activePositions) ? data.activePositions : []).map((p: any) => ({
                    ...p,
                    exchange: 'OKX' as const
                }));
                const okxMaintMargin = taggedOkxPositions.reduce((sum: number, p: any) => sum + (p.maintMargin || 0), 0);

                if ((activeEx === 'OKX' || !settingsRef.current.system.binanceApiKey) && simulatorRef.current && Number.isFinite(okxBalance)) {
                    simulatorRef.current.updateRealBalance(okxBalance);
                }
                setAccount(prev => ({
                    ...prev,
                    okxRealBalance: okxBalance,
                    okxAvailableBalance: okxAvailable,
                    ...((activeEx === 'OKX' || !settingsRef.current.system.binanceApiKey) ? {
                        marginBalance: okxBalance,
                        totalBalance: okxBalance,
                        maintenanceMargin: okxMaintMargin,
                        marginRatio: okxBalance > 0 && taggedOkxPositions.length > 0 ? (okxMaintMargin / okxBalance * 100) : 0
                    } : {})
                }));

                if (lastOkxWsMutationAtRef.current > reqStartedAt) {
                    setTimeout(() => {
                        void (window as any).triggerOkxSync?.(false);
                    }, 350);
                } else if (simulatorRef.current) {
                    const currentAll = simulatorRef.current.getPositions();
                    const nonOkxPositions = currentAll.filter(p => p && p.exchange !== 'OKX');
                    // 过滤掉刚平仓在途的 OKX 仓位（若交易所 entryTime 晚于平仓时间则视为快速重开立即放行）；同时保留刚开仓 < 8 秒且交易所尚未同步返回的 OKX 仓位
                    const now = Date.now();
                    const filteredOkx = taggedOkxPositions.filter(op => {
                        const cleanSym = normalizeSymbol(op.symbol);
                        const lk = `${cleanSym}_${op.side}`;
                        const closedTs = recentlyClosedPositionsRef.current.get(lk) || recentlyClosedPositionsRef.current.get(cleanSym) || 0;
                        const isFreshApiOpen = Boolean(op.entryTime && closedTs > 0 && op.entryTime > closedTs + 1000);
                        if (isFreshApiOpen && !pendingClosesRef.current.has(lk)) {
                            recentlyClosedPositionsRef.current.delete(lk);
                            recentlyClosedPositionsRef.current.delete(cleanSym);
                            return true;
                        }
                        return !(pendingClosesRef.current.has(lk) || (closedTs > 0 && now - closedTs < 8000));
                    });
                    const recentLocalOkx = currentAll.filter(p => {
                        if (!p || p.exchange !== 'OKX' || p.isBeingClosed || (p.amount || 0) <= 0.0001) return false;
                        const cleanSym = normalizeSymbol(p.symbol);
                        const alreadyInApi = filteredOkx.some(op => normalizeSymbol(op.symbol) === cleanSym && op.side === p.side);
                        if (alreadyInApi) return false;
                        const lastOpen = recentlyOpenedPositionsRef.current.get(`OKX_${cleanSym}`) || 0;
                        return now - lastOpen < 8000;
                    });
                    const merged = [...nonOkxPositions, ...filteredOkx, ...recentLocalOkx];
                    setRawExchangePositions(prev => [
                        ...prev.filter(p => p && p.exchange !== 'OKX'),
                        ...filteredOkx.filter(p => p && (p.amount || 0) > 0 && !p.isAmputatedToZero && !p.isBeingClosed)
                    ]);
                    simulatorRef.current.setPositions(merged);
                    const enriched = simulatorRef.current.getPositions();
                    setBinanceRealPositions(enriched);
                    setPositions(enriched);
                }
                return true;
            } catch (_) {
                // Silent background catch for OKX polling
                return false;
            } finally {
                clearTimeout(timeout);
                isSyncingOkx = false;
            }
        };

        let okxSyncTimer: any = null;
        let okxSyncPendingResolvers: Array<(ok: boolean) => void> = [];
        const resolveOkxSyncWaiters = (ok: boolean) => {
            const waiters = okxSyncPendingResolvers.splice(0, okxSyncPendingResolvers.length);
            waiters.forEach(resolve => resolve(ok));
        };
        (window as any).triggerOkxSync = (immediate = false): Promise<boolean> => {
            if (okxSyncTimer) clearTimeout(okxSyncTimer);
            return new Promise<boolean>((resolve) => {
                okxSyncPendingResolvers.push(resolve);
                okxSyncTimer = setTimeout(async () => {
                    okxSyncTimer = null;
                    const ok = await fetchOkxState();
                    resolveOkxSyncWaiters(Boolean(ok));
                }, immediate ? 300 : 1000);
            });
        };

        // ⚡ Connect Main Account OKX Private WebSocket for sub-second push
        dualExchangeWsClient.syncMainOkxCredentials(
            {
                enabled: true,
                apiKey: okxApiKey,
                apiSecret: okxApiSecret,
                passphrase: okxPassphrase,
                isSimulated: isOkxSimulated,
            },
            {
                onBalanceUpdate: ({ availableUsdt, totalWalletUsdt }) => {
                    const activeEx = settingsRef.current.system.activeExchange || 'BINANCE';
                    const shouldMirrorMain = activeEx === 'OKX' || !settingsRef.current.system.binanceApiKey;
                    if (shouldMirrorMain && simulatorRef.current && Number.isFinite(totalWalletUsdt)) {
                        simulatorRef.current.updateRealBalance(totalWalletUsdt);
                    }
                    setAccount(prev => ({
                        ...prev,
                        okxRealBalance: totalWalletUsdt,
                        okxAvailableBalance: availableUsdt,
                        ...(shouldMirrorMain
                            ? {
                                  marginBalance: totalWalletUsdt,
                                  totalBalance: totalWalletUsdt,
                              }
                            : {}),
                    }));
                },
                onPositionsDelta: (wsPositions) => {
                    if (!simulatorRef.current || wsPositions.length === 0) return;
                    const now = Date.now();
                    const currentAll = simulatorRef.current.getPositions();
                    const nonOkxPositions = currentAll.filter(p => p && p.exchange !== 'OKX');
                    const okxMap = new Map<string, Position>();
                    for (const p of currentAll) {
                        if (!p || p.exchange !== 'OKX') continue;
                        const lk = `${normalizeSymbol(p.symbol)}_${p.side}`;
                        okxMap.set(lk, p);
                    }

                    let changed = false;
                    for (const wp of wsPositions) {
                        const cleanSym = normalizeSymbol(wp.symbol);
                        const side = wp.positionSide === 'SHORT' ? PositionSide.SHORT : PositionSide.LONG;
                        const lk = `${cleanSym}_${side}`;
                        const existing = okxMap.get(lk);

                        if (wp.positionAmt <= 0) {
                            const lastOpen = recentlyOpenedPositionsRef.current.get(`OKX_${cleanSym}`) || 0;
                            const isStaleZeroBeforeOpen = Boolean(wp.updateTime && lastOpen > 0 && wp.updateTime < lastOpen - 1000);
                            if (!isStaleZeroBeforeOpen) {
                                recentlyOpenedPositionsRef.current.delete(`OKX_${cleanSym}`);
                                recentlyClosedPositionsRef.current.set(lk, now);
                                pendingClosesRef.current.delete(lk);
                                pendingClosesRef.current.delete(cleanSym);
                                simulatorRef.current.markKeyRecentlyClosed(cleanSym, side);
                                simulatorRef.current.clearInFlightClosing(cleanSym, side);
                                lastOkxWsMutationAtRef.current = now;
                                if (existing) {
                                    okxMap.delete(lk);
                                    changed = true;
                                }
                            }
                            continue;
                        }

                        const closedTs = recentlyClosedPositionsRef.current.get(lk) || recentlyClosedPositionsRef.current.get(cleanSym) || 0;
                        const isFreshWsOpen = Boolean(wp.updateTime && closedTs > 0 && wp.updateTime > closedTs + 500);
                        if (pendingClosesRef.current.has(lk) || (!isFreshWsOpen && closedTs > 0 && now - closedTs < 8000)) {
                            continue;
                        }
                        recentlyClosedPositionsRef.current.delete(lk);
                        recentlyClosedPositionsRef.current.delete(cleanSym);
                        pendingClosesRef.current.delete(lk);
                        pendingClosesRef.current.delete(cleanSym);
                        setManuallyClosedSymbols(prev => {
                            if (!prev.has(cleanSym)) return prev;
                            const next = new Set(prev);
                            next.delete(cleanSym);
                            return next;
                        });
                        try { localStorage.removeItem('SAVIOR_LAST_BATCH_CLOSE_TS'); } catch (_) {}

                        const refEntry = wp.entryPrice || existing?.entryPrice || wp.markPrice || 0;
                        const refMark = wp.markPrice || existing?.markPrice || refEntry;
                        // 严格遵循价格真实变动百分比计算，不接入杠杆倍数
                        const rawPct =
                            refEntry > 0
                                ? side === PositionSide.LONG
                                    ? ((refMark - refEntry) / refEntry) * 100
                                    : ((refEntry - refMark) / refEntry) * 100
                                : 0;

                        if (existing) {
                            okxMap.set(lk, {
                                ...existing,
                                exchange: 'OKX',
                                amount: wp.positionAmt,
                                entryPrice: refEntry,
                                markPrice: refMark,
                                currentPrice: refMark,
                                unrealizedPnL: wp.unRealizedProfit,
                                unrealizedPnLPercentage: rawPct,
                                ...(wp.leverage !== undefined ? { leverage: wp.leverage } : {}),
                                ...(wp.liquidationPrice !== undefined ? { liquidationPrice: wp.liquidationPrice } : {}),
                            });
                            changed = true;
                        } else {
                            okxMap.set(lk, {
                                id: `OKX_${cleanSym}_${side}`,
                                entryId: `OKX_${cleanSym}_${side}_${wp.updateTime || now}`,
                                symbol: cleanSym,
                                side,
                                amount: wp.positionAmt,
                                entryPrice: refEntry,
                                markPrice: refMark,
                                currentPrice: refMark,
                                liquidationPrice: wp.liquidationPrice || 0,
                                unrealizedPnL: wp.unRealizedProfit,
                                unrealizedPnLPercentage: rawPct,
                                entryTime: wp.openTime || wp.updateTime || now,
                                leverage: wp.leverage || 20,
                                exchange: 'OKX',
                            });
                            changed = true;
                        }
                    }

                    if (changed) {
                        lastOkxWsMutationAtRef.current = now;
                        const merged = [...nonOkxPositions, ...Array.from(okxMap.values())];
                        simulatorRef.current.setPositions(merged);
                        const enriched = simulatorRef.current.getPositions();
                        setBinanceRealPositions(enriched);
                        setPositions(enriched);
                        simulatorRef.current.emitUpdate(true);
                    }
                },
                onOrderOrFill: (evt) => {
                    try {
                        window.dispatchEvent(new CustomEvent('OKX_TRADE_CONFIRMED', { detail: evt }));
                    } catch {}
                    if (evt.eventType === 'FILL' || evt.eventType === 'CLOSE') {
                        void (window as any).triggerOkxSync?.(true);
                    }
                },
                onReconnectReconcile: () => {
                    void fetchOkxState();
                },
            }
        );

        const initTimer = setTimeout(() => {
            fetchOkxState();
        }, 2200);
        // Adaptive fallback loop: 20s reconciliation when OKX Private WS is healthy, 3s fast fallback if WS drops
        const interval = setInterval(() => {
            const wsHealthy = dualExchangeWsClient.isMainChannelConnected('OKX');
            const minGapMs = wsHealthy ? 20000 : 3000;
            if (Date.now() - lastOkxRestSyncAt >= minGapMs) {
                void fetchOkxState();
            }
        }, 3000);

        return () => {
            clearTimeout(initTimer);
            clearInterval(interval);
            if (okxSyncTimer) clearTimeout(okxSyncTimer);
            resolveOkxSyncWaiters(false);
            delete (window as any).triggerOkxSync;
            dualExchangeWsClient.syncMainOkxCredentials(
                {
                    enabled: false,
                    apiKey: '',
                    apiSecret: '',
                    passphrase: '',
                    isSimulated: false,
                },
                {}
            );
        };
    }, [
        settings.system.realTrading,
        settings.system.okxSimulated,
        settings.system.okxApiKey,
        settings.system.okxApiSecret,
        settings.system.okxPassphrase,
        settings.system.activeExchange
    ]);

    // 🔒【全账户定时自动对账引擎（默认1小时可调）】
    useEffect(() => {
        const isReal = settings.system.realTrading;
        const autoSyncEnabled = settings.system.autoSyncEnabled ?? true;
        const intervalMinutes = settings.system.autoSyncIntervalMinutes ?? 60;
        const lookbackHours = settings.system.syncHistoryLookbackHours ?? 1;

        if (!isReal || !autoSyncEnabled || intervalMinutes <= 0) return;

        const intervalMs = intervalMinutes * 60 * 1000;
        const autoSyncTimer = setInterval(() => {
            try {
                simulatorRef.current?.addLog('INFO', `⏰ [自动定时同步] 触发 ${intervalMinutes} 分钟周期实盘对账 (覆盖手机APP/外部开平仓，回溯 ${lookbackHours} 小时流水)...`);
                if (typeof (window as any).triggerApiSync === 'function') {
                    (window as any).triggerApiSync(true);
                }
            } catch (err) {
                console.warn('[AutoSync] Periodic sync warning:', err);
            }
        }, intervalMs);

        return () => clearInterval(autoSyncTimer);
    }, [settings.system.realTrading, settings.system.autoSyncEnabled, settings.system.autoSyncIntervalMinutes, settings.system.syncHistoryLookbackHours]);

    const handleSettingsChange = (section: keyof AppSettings, key: string, value: any) => {
        if (section === 'system' && key === 'realTrading') {
            const nextRealTrading = !!value;
            const prevRealTrading = settings.system.realTrading;
            const isOkxMode = (settings.system.activeExchange || 'BINANCE') === 'OKX';

            const isIpBlockedForLive = Boolean(
                currentServerIp &&
                (unconfirmedNewIp === currentServerIp || (ipWhitelistState.length > 0 && !isIpInWhitelist(currentServerIp)))
            );
            if (nextRealTrading && isIpBlockedForLive && !isOkxMode) {
                const latestKnownIp = ipWhitelistState[0] || '未确认';
                alert(`⚠️ 实盘开启拦截: 检测到当前服务器出口 IP [${currentServerIp}] 尚未在币安 API 白名单中确认加白 (最近记录 IP: ${latestKnownIp})。\n\n模拟运行不受任何限制可正常运行；为了保障真实资金安全，禁止在未确认新 IP 时直接开启实盘。请先更新 IP 白名单或确认最新 IP！`);
                handleLog('DANGER', `⚠️ 阻止开启实盘: 当前出口 IP [${currentServerIp}] 尚未确认加白！`, true);
                setIpChangeAlertData({
                    oldIp: latestKnownIp,
                    newIp: currentServerIp
                });
                return;
            }
            if (nextRealTrading && !isOkxMode && currentServerIp && ipWhitelistState.length === 0) {
                recordOrRefreshIp(currentServerIp);
            }

            if (prevRealTrading !== nextRealTrading) {
                // 1. Save current states before transitioning
                const prevAccountKey = prevRealTrading ? 'SAVIOR_ACCOUNT_LIVE' : 'SAVIOR_ACCOUNT_SIM';
                const prevPositionsKey = prevRealTrading ? 'SAVIOR_POSITIONS_LIVE' : 'SAVIOR_POSITIONS_SIM';
                const prevTradeLogsKey = prevRealTrading ? 'SAVIOR_TRADELOGS_LIVE' : 'SAVIOR_TRADELOGS_SIM';
                
                saveState(prevAccountKey, accountRef.current);
                saveState(prevPositionsKey, positionsRef.current);
                saveState(prevTradeLogsKey, tradeLogsRef.current);
                
                // Backup to standard legacy keys as well
                saveState('SAVIOR_ACCOUNT', accountRef.current);
                saveState('SAVIOR_POSITIONS', positionsRef.current);
                saveState('SAVIOR_TRADELOGS', tradeLogsRef.current);
                
                // 2. Load the states for the target mode
                const nextAccountKey = nextRealTrading ? 'SAVIOR_ACCOUNT_LIVE' : 'SAVIOR_ACCOUNT_SIM';
                const nextPositionsKey = nextRealTrading ? 'SAVIOR_POSITIONS_LIVE' : 'SAVIOR_POSITIONS_SIM';
                const nextTradeLogsKey = nextRealTrading ? 'SAVIOR_TRADELOGS_LIVE' : 'SAVIOR_TRADELOGS_SIM';
                
                const defaultSimAccount = { marginBalance: 10000, totalBalance: 10000, maintenanceMargin: 0, marginRatio: 999 };
                const defaultLiveAccount = { marginBalance: 10000, totalBalance: 10000, maintenanceMargin: 0, marginRatio: 999 };
                
                const nextAccount = loadState(nextAccountKey, loadState('SAVIOR_ACCOUNT', nextRealTrading ? defaultLiveAccount : defaultSimAccount));
                const nextPositions = loadState<Position[]>(nextPositionsKey, loadState<Position[]>('SAVIOR_POSITIONS', []));
                const nextTradeLogs = loadState<TradeLog[]>(nextTradeLogsKey, loadState<TradeLog[]>('SAVIOR_TRADELOGS', []));
                
                // 3. Set React states
                setAccount(nextAccount);
                setPositions(nextPositions);
                setTradeLogs(nextTradeLogs);
                
                // Sync refs instantly
                accountRef.current = nextAccount;
                positionsRef.current = nextPositions;
                tradeLogsRef.current = nextTradeLogs;
                
                // 4. Swap Simulator engine memory instantly
                if (simulatorRef.current) {
                    simulatorRef.current.swapModeState(nextRealTrading, nextAccount, nextPositions, nextTradeLogs);
                }
                
                const modeStr = nextRealTrading ? "实盘/实盘模拟" : "标准模拟";
                handleLog('SUCCESS', `🔄 切换交易模式为【${modeStr}】，已成功加载并隔离当前模式的持仓与财务状态！`);
                if (simulatorRef.current) {
                    simulatorRef.current.addLog('SUCCESS', `🔄 切换交易模式为【${modeStr}】，已成功加载并隔离当前模式的持仓与财务状态！`);
                    simulatorRef.current.emitUpdate(true);
                }
            }
        }

        if (section === 'system' && (key === 'activeExchange' || key === 'okxSimulated')) {
            const nextActiveExchange: 'BINANCE' | 'OKX' = key === 'activeExchange'
                ? (value === 'OKX' ? 'OKX' : 'BINANCE')
                : (settings.system.activeExchange || 'BINANCE');
            const nextOkxSimulated = key === 'okxSimulated' ? !!value : !!settings.system.okxSimulated;

            if (nextActiveExchange === 'OKX') {
                setIpChangeAlertData(null);
            }

            if (key === 'activeExchange') {
                setAccount(prev => {
                    const cachedTarget = nextActiveExchange === 'OKX' ? prev.okxRealBalance : prev.binanceRealBalance;
                    if (typeof cachedTarget === 'number' && !Number.isNaN(cachedTarget)) {
                        if (simulatorRef.current) {
                            simulatorRef.current.updateRealBalance(cachedTarget);
                        }
                        return {
                            ...prev,
                            marginBalance: cachedTarget,
                            totalBalance: cachedTarget
                        };
                    }
                    return prev;
                });

                const exLabel = nextActiveExchange === 'OKX'
                    ? (nextOkxSimulated ? '欧易 OKX（模拟盘）' : '欧易 OKX')
                    : '币安 Binance';
                handleLog('SUCCESS', `🔄 已全局切换主交易平台为【${exLabel}】`);

                setTimeout(() => {
                    if (nextActiveExchange === 'OKX' && typeof (window as any).triggerOkxSync === 'function') {
                        (window as any).triggerOkxSync(true);
                    } else if (nextActiveExchange === 'BINANCE' && typeof (window as any).triggerApiSync === 'function') {
                        (window as any).triggerApiSync(true);
                    }
                }, 100);
            }
        }

        setSettings(prev => ({
            ...prev,
            [section]: {
                ...prev[section],
                [key]: value
            }
        }));
    };

    const handleOpenPosition = useCallback(async (symbol: string, side: PositionSide, amount: number, price: number, signalTf?: string, signalCandle?: any, entryEmas?: any, extraProps?: Partial<Position> & { targetExchange?: 'BINANCE' | 'OKX' }): Promise<boolean> => {
        const cleanSymbol = normalizeSymbol(symbol);
        const { targetExchange: explicitTargetExchange, ...cleanExtraProps } = extraProps || {};
        const resolvedExchange: 'BINANCE' | 'OKX' = explicitTargetExchange || cleanExtraProps?.exchange || settingsRef.current.system.activeExchange || 'BINANCE';
        const openLockKey = `${resolvedExchange}_${cleanSymbol}`;
        const blacklist = settingsRef.current.system.symbolBlacklist || [];
        if (blacklist.includes(cleanSymbol)) {
            if (simulatorRef.current) {
                simulatorRef.current.addLog("WARNING", `⚠️ 黑名单拦截: 拒绝开仓 ${cleanSymbol}`);
            }
            return false;
        }

        // 🔒 [固定选币独占安全护栏: 当处于固定选币模式时，绝对禁止其它任何地方开仓]
        try {
            const currentStratId = (() => {
                try {
                    const rawId = localStorage.getItem("SCANNER_SELECTED_STRATEGY_ID");
                    return rawId ? JSON.parse(rawId) : "strat-1";
                } catch { return "strat-1"; }
            })();
            const rawConfig = localStorage.getItem(`SCANNER_CONFIG_24H_${currentStratId}`) || localStorage.getItem("SCANNER_CONFIG_24H");
            if (rawConfig) {
                const parsedConfig = JSON.parse(rawConfig);
                if (parsedConfig && parsedConfig.useCustomOnly) {
                    const rawCustom = parsedConfig.customSymbols || "";
                    const allowedFixedSymbols = new Set(
                        rawCustom
                            .split(/[,，\s]+/)
                            .map((s: string) => normalizeSymbol(s).replace("USDT", ""))
                            .filter(Boolean)
                    );
                    const symbolBase = cleanSymbol.replace("USDT", "");
                    if (!allowedFixedSymbols.has(symbolBase)) {
                        if (simulatorRef.current) {
                            simulatorRef.current.addLog("WARNING", `🛡️ [固定选币独占门禁拦截] 当前处于【固定选币】模式，【自动选币】已停止运行。${cleanSymbol} 不在固定监控池中，绝对禁止其它任何地方开仓！`);
                        }
                        console.warn(`[Trade Reject App] Fixed selection exclusive: blocked ${cleanSymbol}, not in customSymbols.`);
                        return false;
                    }
                }
            }
        } catch (e) {
            console.error("Error checking fixed selection guard in handleOpenPosition:", e);
        }

        // 🔒 [侦察兵通道 与 主账号（手动 + 全域扫描终端）同币种双向互斥拦截锁]
        const isManualSignal = (extraProps as any)?.isManual === true || ((extraProps as any)?.reason && typeof (extraProps as any).reason === 'string' && (extraProps as any).reason.includes("Manual"));
        const requestedChannel: OpenChannelSource =
            cleanExtraProps?.sourceChannel === 'SCOUT' ||
            cleanExtraProps?.sourceChannel === 'MANUAL' ||
            cleanExtraProps?.sourceChannel === 'SCANNER_TERMINAL'
                ? cleanExtraProps.sourceChannel
                : (isManualSignal ? 'MANUAL' : 'SCANNER_TERMINAL');
        const stampedExtraProps: Partial<Position> = {
            ...cleanExtraProps,
            sourceChannel: requestedChannel,
        };
        const activePositionsForMutex = simulatorRef.current ? simulatorRef.current.getPositions() : positionsRef.current;
        const activeScoutSymbolsForMutex = [
            ...copySignalStore.getState().slots.filter(s => s.status === 'ACTIVE').map(s => s.symbol),
            ...scoutLiveConsumer.getActiveSlotSymbols()
        ];
        const channelMutex = checkChannelMutexBeforeOpen(
            requestedChannel,
            collectActivePositionChannelsForSymbol(cleanSymbol, activePositionsForMutex, activeScoutSymbolsForMutex)
        );
        if (!channelMutex.allowed) {
            if (shouldEmitChannelMutexLog(`open_mutex_${requestedChannel}_${cleanSymbol}`)) {
                const blockMsg = `🛡️ [通道互斥拦截] ${cleanSymbol} (${requestedChannel}) | ${channelMutex.message}`;
                if (simulatorRef.current) {
                    simulatorRef.current.addLog("WARNING", blockMsg);
                }
            }
            console.warn(`[Channel Mutex Reject] ${cleanSymbol} (${requestedChannel}): ${channelMutex.reasonCode}`);
            return false;
        }

        // 🛡️ [Anti-Double Open & Hedging Protection]
        if (simulatorRef.current) {
            const activePositions = simulatorRef.current.getPositions();
            
            // 🛑 STRICT HEDGE LOCK: If hedged, block automatic open/reopen/refill, BUT ALLOW MANUAL OPEN!
            const isManual = isManualSignal;
            if (!isManual && !extraProps?.isReopened) {
                const isSymbolHedged = activePositions.some(p => 
                    normalizeSymbol(p.symbol) === cleanSymbol && 
                    !p.isBeingClosed && (p.amount || 0) > 0.0001 &&
                    (p.isHedged || p.mainPositionId || activePositions.some(h => h.mainPositionId === p.entryId))
                );
                if (isSymbolHedged) {
                    simulatorRef.current.addLog("WARNING", `🛡️ [防爆对冲严格锁拦截] ${cleanSymbol} 当前正处于对冲保护状态（未解套/未盈利砍仓），程序严禁自动开仓或补仓！`);
                    return false;
                }
            }

            const existing = activePositions.find(p => normalizeSymbol(p.symbol) === cleanSymbol && (p.exchange || 'BINANCE') === resolvedExchange);
            if (existing) {
                if (cleanExtraProps?.isReopened && (existing.isBeingClosed || existing.amount === 0)) {
                    simulatorRef.current.addLog("INFO", `🔄 [复开安全通道] 检测到 ${cleanSymbol} (${resolvedExchange}) 存在持仓，但由于是自动复开且原仓位正在平仓/已平仓，允许执行复开。`);
                } else {
                    simulatorRef.current.addLog("WARNING", `🛡️ [防重复开仓拦截] 实盘/模拟开仓指令被拦截: ${cleanSymbol} (${resolvedExchange}) 已经存在持仓 (${existing.side}，数量 ${existing.amount.toFixed(4)})，防止重复开仓及对冲异常。`);
                    return false;
                }
            }

            // Also check for pending hedges in progress
            const hasPendingHedge = Array.from(pendingHedgesRef.current.keys()).some(k => k.startsWith(cleanSymbol));
            if (hasPendingHedge) {
                simulatorRef.current.addLog("WARNING", `🛡️ [防重复开仓拦截] 实盘开仓指令被拦截: ${cleanSymbol} 正在进行自动对冲，禁止此时开立新的标准仓位。`);
                return false;
            }
        }

        // 🛡️ [Anti-Double Open: In-Flight Request & Replication Lag Guard]
        if (pendingOpenPositionsRef.current.has(openLockKey) && !cleanExtraProps?.isReopened) {
            if (simulatorRef.current) {
                simulatorRef.current.addLog("WARNING", `🛡️ [开仓在途拦截] ${cleanSymbol} (${resolvedExchange}) 当前正有开仓指令在向交易所发送处理中，严禁并发重复开仓！`);
            }
            return false;
        }

        const lastOpenTime = recentlyOpenedPositionsRef.current.get(openLockKey);
        if (lastOpenTime && Date.now() - lastOpenTime < 10000 && !cleanExtraProps?.isReopened) {
            if (simulatorRef.current) {
                simulatorRef.current.addLog("WARNING", `🛡️ [开仓延迟拦截] ${cleanSymbol} (${resolvedExchange}) 的开仓指令于 ${((Date.now() - lastOpenTime)/1000).toFixed(1)} 秒前执行成功，仍在等待持仓同步，拦截本次重复触发。`);
            }
            return false;
        }

        const speakOpenPosition = () => {
            try {
                const stratId = extraProps?.strategyId || 'strat-1';
                const stratNum = stratId.replace('strat-', '');
                const cleanSym = cleanSymbol.replace('USDT', '');
                
                let isDivergence = false;
                const cacheKey = `SCANNER_LIST2_CACHE_MAP_${stratId}`;
                const saved = localStorage.getItem(cacheKey);
                if (saved) {
                    const cacheArray = JSON.parse(saved);
                    if (Array.isArray(cacheArray)) {
                        const item = cacheArray.find((entry: any) => entry.key === `${cleanSymbol}-FULL`);
                        if (item && item.value && item.value.groupedResults && item.value.groupedResults.length > 0) {
                            const matchingSignal = item.value.groupedResults.find((r: any) => r.direction === side);
                            if (matchingSignal) {
                                isDivergence = !!matchingSignal.isAligned;
                            } else {
                                isDivergence = !!item.value.groupedResults[0].isAligned;
                            }
                        }
                    }
                }
                const conditionName = isDivergence ? '发散' : '穿越';
                const directionName = side === 'LONG' ? '多' : '空';
                const speechText = `来自自动选币${stratNum}${cleanSym}符合${conditionName}条件，${directionName}方向已开仓${amount.toFixed(0)}U请密切关注行情走向`;
                audioService.speak(speechText, true);
            } catch (err) {
                console.warn("Error in speakOpenPosition:", err);
            }
        };

        const clearCloseMasksOnOpen = () => {
            const sideLock = `${cleanSymbol}_${side}`;
            pendingClosesRef.current.delete(sideLock);
            pendingClosesRef.current.delete(cleanSymbol);
            recentlyClosedPositionsRef.current.delete(sideLock);
            recentlyClosedPositionsRef.current.delete(cleanSymbol);
            simulatorRef.current?.clearInFlightClosing(cleanSymbol, side);
            simulatorRef.current?.unmarkPositionClosed(cleanSymbol, side);
            setManuallyClosedSymbols(prev => {
                if (!prev.has(cleanSymbol)) return prev;
                const next = new Set(prev);
                next.delete(cleanSymbol);
                return next;
            });
            try { localStorage.removeItem('SAVIOR_LAST_BATCH_CLOSE_TS'); } catch (_) {}
        };

        const isReal = settingsRef.current.system.realTrading;
        const isOkxSimulated = !!settingsRef.current.system.okxSimulated;
        const isOkxRoute = resolvedExchange === 'OKX' && (isReal || isOkxSimulated);
        const isBinanceRoute = resolvedExchange === 'BINANCE' && isReal;

        if (isOkxRoute) {
            const okxApiKey = settingsRef.current.system.okxApiKey;
            const okxApiSecret = settingsRef.current.system.okxApiSecret;
            const okxPassphrase = settingsRef.current.system.okxPassphrase;
            if (!okxApiKey || !okxApiSecret || !okxPassphrase) {
                if (simulatorRef.current) {
                    simulatorRef.current.addLog("DANGER", `自动开仓拦截: 目标平台为欧易 (OKX${isOkxSimulated ? '·模拟盘' : ''})，但未配置欧易 API Key / Secret / Passphrase`);
                }
                return false;
            }

            const isManualOpen = !!(cleanExtraProps as any)?.isManual;
            const signalTag = isManualOpen ? '【手动操作】' : '【自动策略信号】';
            const stratName = (cleanExtraProps as any)?.strategyName || (cleanExtraProps as any)?.reason || (isManualOpen ? '用户手动开仓' : '选币扫描策略自动开仓');
            const selectedLeverage = cleanExtraProps?.leverage || settingsRef.current.system.defaultLeverage || 20;
            const okxEnvLabel = isOkxSimulated ? '欧易模拟盘' : '欧易实盘';

            if (simulatorRef.current) {
                simulatorRef.current.registerPendingRealOpenProps(cleanSymbol, side, {
                    signalTf,
                    signalCandle,
                    entryEmas,
                    leverage: selectedLeverage,
                    ...stampedExtraProps,
                    exchange: 'OKX'
                });
                simulatorRef.current.addLog("INFO", `⚡ [${okxEnvLabel}开仓触发] ${signalTag}|【市价开仓】|【原主仓位】| 币种: ${formatCoin(cleanSymbol)} | 方向: ${side === 'LONG' ? '买入做多 (LONG)' : '卖出做空 (SHORT)'} | 杠杆: ${selectedLeverage}x | 委托金额: ${amount} USDT | 策略来源: ${stratName}`);
            }

            pendingOpenPositionsRef.current.add(openLockKey);
            recentlyOpenedPositionsRef.current.set(openLockKey, Date.now());

            try {
                const fetchPromise = fetch("/api/okx/order", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        apiKey: okxApiKey,
                        apiSecret: okxApiSecret,
                        passphrase: okxPassphrase,
                        isSimulated: isOkxSimulated,
                        symbol: cleanSymbol,
                        side,
                        action: "OPEN",
                        amountUsdt: amount,
                        leverage: selectedLeverage
                    })
                });
                const timeoutPromise = new Promise<never>((_, reject) =>
                    setTimeout(() => reject(new Error("欧易接口网络响应超时 (25秒)，请检查API或网络连接")), 25000)
                );
                let response = await Promise.race([fetchPromise, timeoutPromise]) as Response;
                let resData = await response.json();
                let appliedOkxLev = selectedLeverage;
                let appliedOkxAmount = amount;

                // 🛡️ 仅当调用方显式启用 autoAdaptLeverage（如侦察兵主账号开仓）时，遇欧易最大杠杆/档位限制自动向下适配重试
                if (!resData?.success && (cleanExtraProps as any)?.autoAdaptLeverage) {
                    const firstErrMsg = String(resData?.error || resData?.message || '');
                    const isLevErr = /59109|51115|51000.*lever|max.*lev|最大杠杆|超过.*杠杆|leverage.*exceed|仓位档位|tier/i.test(firstErrMsg);
                    if (isLevErr && selectedLeverage > 1) {
                        const parsedMaxMatch = firstErrMsg.match(/(?:max|最大|上限|exceed)[^\d]{0,12}(\d{1,3})/i);
                        const parsedMax = parsedMaxMatch ? parseInt(parsedMaxMatch[1], 10) : 0;
                        const stepCandidates = [15, 10, 5, 3, 2, 1].filter((l) => l < selectedLeverage);
                        const candidates = parsedMax > 0 && parsedMax < selectedLeverage
                            ? [parsedMax, ...stepCandidates.filter((l) => l < parsedMax)]
                            : stepCandidates;
                        for (const retryLev of candidates) {
                            const retryAmount = Math.max(5, Math.round((amount * (retryLev / selectedLeverage)) * 100) / 100);
                            simulatorRef.current?.addLog(
                                'WARNING',
                                `⚙️ [欧易杠杆自动适配] ${formatCoin(cleanSymbol)} 不支持 ${appliedOkxLev}x，自动降至 ${retryLev}x 重试（等比保证金下名义金额调整为 ${retryAmount} USDT）`
                            );
                            const retryRes = await fetch('/api/okx/order', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({
                                    apiKey: okxApiKey,
                                    apiSecret: okxApiSecret,
                                    passphrase: okxPassphrase,
                                    isSimulated: isOkxSimulated,
                                    symbol: cleanSymbol,
                                    side,
                                    action: 'OPEN',
                                    amountUsdt: retryAmount,
                                    leverage: retryLev
                                })
                            });
                            const retryData = await retryRes.json();
                            response = retryRes;
                            resData = retryData;
                            appliedOkxLev = retryLev;
                            appliedOkxAmount = retryAmount;
                            if (retryRes.ok && retryData?.success) {
                                break;
                            }
                            const nextErrMsg = String(retryData?.error || retryData?.message || '');
                            if (!/59109|51115|51000.*lever|max.*lev|最大杠杆|超过.*杠杆|leverage.*exceed|仓位档位|tier/i.test(nextErrMsg)) {
                                break;
                            }
                        }
                    }
                }

                if (response.ok && resData.success) {
                    clearCloseMasksOnOpen();
                    recentlyOpenedPositionsRef.current.set(openLockKey, Date.now());
                    const finalLev = resData.leverage || appliedOkxLev || 20;
                    const tradeTime = Date.now();
                    const orderId = resData.orderId ? String(resData.orderId) : `okx_open_${tradeTime}`;
                    const positionEntryId = `okx_${cleanSymbol}_${side}_${orderId}`;

                    if (simulatorRef.current) {
                        const regPrice = priceRegistry.getPrice(cleanSymbol) || 0;
                        const fallbackRefPrice = price > 0 ? price : (priceBufferRef.current[cleanSymbol] || realPrices[cleanSymbol] || regPrice || (cleanExtraProps?.entryPrice && cleanExtraProps.entryPrice > 0 ? cleanExtraProps.entryPrice : 0));
                        const finalPrice = (resData.price && parseFloat(resData.price) > 0) ? parseFloat(resData.price) : (fallbackRefPrice > 0 ? fallbackRefPrice : regPrice);
                        const finalQty = resData.qty || (appliedOkxAmount / (finalPrice || 1));

                        const openReasonText = (cleanExtraProps as any)?.reason || (cleanExtraProps as any)?.triggerReason || '侦察兵/策略欧易开仓成交';
                        const openSignalDetails = (cleanExtraProps as any)?.signalDetails || (openReasonText ? { reason: openReasonText } : undefined);

                        const openLogItem: TradeLog = {
                            symbol: cleanSymbol,
                            entry_id: positionEntryId,
                            binance_order_id: orderId,
                            status: 'OPEN',
                            is_hedge: !!cleanExtraProps?.mainPositionId,
                            log_role: (cleanExtraProps as any)?.isRefill ? 'PROCESS_REFILL' : (cleanExtraProps?.mainPositionId ? 'HEDGE_OPEN' : 'MAIN_OPEN'),
                            entry_timestamp: tradeTime,
                            direction: side,
                            cost_usdt: amount,
                            entry_price: finalPrice,
                            timeframe: signalTf || '5m',
                            exit_reason: openReasonText,
                            signal_details: openSignalDetails,
                            events: [{
                                timestamp: tradeTime,
                                action: `${okxEnvLabel}开仓下单成功`,
                                price: finalPrice,
                                amount: finalQty,
                                reason: openReasonText
                            }]
                        };

                        const autoOkxPos: Position = {
                            symbol: cleanSymbol,
                            side,
                            amount: finalQty,
                            entryPrice: finalPrice,
                            markPrice: finalPrice,
                            liquidationPrice: 0,
                            unrealizedPnL: 0,
                            unrealizedPnLPercentage: 0,
                            entryId: positionEntryId,
                            entryTime: tradeTime,
                            isPendingSync: true,
                            leverage: finalLev,
                            signalTf,
                            signalCandle,
                            entryEmas,
                            isHedged: !!cleanExtraProps?.mainPositionId,
                            mainPositionId: cleanExtraProps?.mainPositionId,
                            strategyId: cleanExtraProps?.strategyId,
                            reopenCount: cleanExtraProps?.reopenCount || 0,
                            ...stampedExtraProps,
                            exchange: 'OKX'
                        };

                        simulatorRef.current.tradeLogs.unshift(openLogItem);
                        setTradeLogs([...simulatorRef.current.tradeLogs]);
                        simulatorRef.current.registerPendingRealOpenProps(cleanSymbol, side, {
                            signalTf,
                            signalCandle,
                            entryEmas,
                            leverage: finalLev,
                            ...stampedExtraProps,
                            exchange: 'OKX'
                        });

                        const curPositions = simulatorRef.current.getPositions();
                        const existingIdx = curPositions.findIndex(p => normalizeSymbol(p.symbol) === cleanSymbol && p.side === side && (p.exchange || 'BINANCE') === 'OKX');
                        let nextPositions: Position[];
                        if (existingIdx >= 0) {
                            nextPositions = [...curPositions];
                            nextPositions[existingIdx] = {
                                ...nextPositions[existingIdx],
                                amount: nextPositions[existingIdx].amount + finalQty,
                                entryPrice: finalPrice,
                                markPrice: finalPrice,
                                exchange: 'OKX'
                            };
                        } else {
                            nextPositions = [autoOkxPos, ...curPositions];
                        }

                        simulatorRef.current.setPositions(nextPositions);
                        setPositions(nextPositions);
                        setBinanceRealPositions(nextPositions);
                        saveState(isReal ? 'SAVIOR_POSITIONS_LIVE' : 'SAVIOR_POSITIONS_SIM', nextPositions);
                        saveState('SAVIOR_POSITIONS', nextPositions);
                        if (resData.orderId) {
                            simulatorRef.current.registerExecutedOrderId(resData.orderId);
                        }
                        const finalCostUsdt = (finalQty * finalPrice).toFixed(2);
                        simulatorRef.current.addLog("SUCCESS", `⚡ [${okxEnvLabel}确认] ${signalTag}|【市价开仓】|【原主仓位】| 币种: ${formatCoin(cleanSymbol)} | 方向: ${side === 'LONG' ? '买入做多 (LONG)' : '卖出做空 (SHORT)'} | 杠杆: ${finalLev}x | 成交均价: ${finalPrice} USDT | 成交数量: ${finalQty.toFixed(4)} | 成交金额: ${finalCostUsdt} USDT | 欧易订单号: ${orderId}`);
                        simulatorRef.current.emitUpdate(true);
                    }
                    speakOpenPosition();
                    if (typeof (window as any).triggerOkxSync === "function") {
                        (window as any).triggerOkxSync(true);
                    }
                    return true;
                } else {
                    const errMsg = resData?.error || resData?.message || "未知欧易错误";
                    if (simulatorRef.current) {
                        simulatorRef.current.addLog("DANGER", `⚡ [${okxEnvLabel}] 自动开仓失败: ${errMsg}`);
                    }
                    audioService.speak("欧易开仓失败");
                    return false;
                }
            } catch (e: any) {
                if (simulatorRef.current) {
                    simulatorRef.current.addLog("DANGER", `⚡ [${okxEnvLabel}] 自动开仓网络/超时异常: ${e.message || e}`);
                }
                audioService.speak("欧易开仓网络异常");
                return false;
            } finally {
                pendingOpenPositionsRef.current.delete(openLockKey);
            }
        } else if (isBinanceRoute) {
            if (isIpUnconfirmed) {
                if (simulatorRef.current) {
                    simulatorRef.current.addLog("DANGER", `自动实盘开仓拦截: 当前出口 IP [${currentServerIp}] 未确认加入币安白名单，拒绝发送实盘指令！`);
                }
                return false;
            }
            const apiKey = settingsRef.current.system.binanceApiKey;
            const apiSecret = settingsRef.current.system.binanceApiSecret;
            if (!apiKey || !apiSecret) {
                if (simulatorRef.current) {
                    simulatorRef.current.addLog("DANGER", `自动开仓拦截: 账户处于实盘交易模式，但未配置 API 密钥`);
                }
                return false;
            }

            const isManualOpen = !!(cleanExtraProps as any)?.isManual;
            const signalTag = isManualOpen ? '【手动操作】' : '【自动策略信号】';
            const stratName = (cleanExtraProps as any)?.strategyName || (cleanExtraProps as any)?.reason || (isManualOpen ? '用户手动开仓' : '选币扫描策略自动开仓');

            const selectedLeverage = cleanExtraProps?.leverage || settingsRef.current.system.defaultLeverage || 20;

            if (simulatorRef.current) {
                simulatorRef.current.registerPendingRealOpenProps(cleanSymbol, side, {
                    signalTf,
                    signalCandle,
                    entryEmas,
                    leverage: selectedLeverage,
                    ...stampedExtraProps,
                    exchange: 'BINANCE'
                });
                simulatorRef.current.addLog("INFO", `⚡ [实盘开仓触发] ${signalTag}|【市价开仓】|【原主仓位】| 币种: ${formatCoin(cleanSymbol)} | 方向: ${side === 'LONG' ? '买入做多 (LONG)' : '卖出做空 (SHORT)'} | 杠杆: ${selectedLeverage}x | 委托金额: ${amount} USDT | 策略来源: ${stratName}`);
            }

            // 🛡️ [前置打入在途锁与防重冷却锁，杜绝异步等待期并发穿透]
            pendingOpenPositionsRef.current.add(openLockKey);
            recentlyOpenedPositionsRef.current.set(openLockKey, Date.now());

            try {
                const fetchPromise = fetch("/api/binance/order", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        apiKey,
                        apiSecret,
                        symbol: cleanSymbol,
                        side: side,
                        action: "OPEN",
                        amountUsdt: amount,
                        price: price || priceBufferRef.current[cleanSymbol] || 0,
                        leverage: selectedLeverage,
                        isManual: isManualOpen,
                        isHedge: false,
                        reason: stratName,
                        isReopened: !!cleanExtraProps?.isReopened,
                        allowExisting: !!cleanExtraProps?.isReopened || !!(cleanExtraProps as any)?.allowExisting || !!(cleanExtraProps as any)?.isRefill
                    })
                });

                const timeoutPromise = new Promise<never>((_, reject) =>
                    setTimeout(() => reject(new Error("币安接口网络响应超时 (25秒)，请检查API或网络连接")), 25000)
                );

                const response = await Promise.race([fetchPromise, timeoutPromise]) as Response;
                const resData = await response.json();
                if (response.ok && resData.success) {
                    clearCloseMasksOnOpen();
                    recentlyOpenedPositionsRef.current.set(openLockKey, Date.now());
                    const finalLev = resData.leverage || cleanExtraProps?.leverage || 20;
                    const tradeTime = Date.now();
                    const orderId = resData.orderId ? String(resData.orderId) : `real_open_${tradeTime}`;
                    const positionEntryId = `real_${cleanSymbol}_${side}_${orderId}`;
                    
                    if (simulatorRef.current) {
                        const regPrice = priceRegistry.getPrice(cleanSymbol) || 0;
                        const fallbackRefPrice = price > 0 ? price : (priceBufferRef.current[cleanSymbol] || realPrices[cleanSymbol] || regPrice || (cleanExtraProps?.entryPrice && cleanExtraProps.entryPrice > 0 ? cleanExtraProps.entryPrice : 0));
                        const finalPrice = (resData.price && parseFloat(resData.price) > 0) ? parseFloat(resData.price) : (fallbackRefPrice > 0 ? fallbackRefPrice : regPrice);
                        const finalCost = resData.cumQuote || amount || (resData.qty * finalPrice);
                        const finalQty = resData.qty || (amount / (finalPrice || 1));

                        const openReasonText = (cleanExtraProps as any)?.reason || (cleanExtraProps as any)?.triggerReason || '列表1批量/立即开仓成交';
                        const openSignalDetails = (cleanExtraProps as any)?.signalDetails || (openReasonText ? { reason: openReasonText } : undefined);

                        const openLogItem: TradeLog = {
                            symbol: cleanSymbol,
                            entry_id: positionEntryId,
                            binance_order_id: orderId,
                            status: 'OPEN',
                            is_hedge: !!cleanExtraProps?.mainPositionId,
                            log_role: (cleanExtraProps as any)?.isRefill ? 'PROCESS_REFILL' : (cleanExtraProps?.mainPositionId ? 'HEDGE_OPEN' : 'MAIN_OPEN'),
                            entry_timestamp: tradeTime,
                            direction: side,
                            cost_usdt: amount,
                            entry_price: finalPrice,
                            timeframe: signalTf || '5m',
                            exit_reason: openReasonText,
                            signal_details: openSignalDetails,
                            events: [{
                                timestamp: tradeTime,
                                action: '实盘开仓下单成功',
                                price: finalPrice,
                                amount: resData.qty || (amount / (finalPrice || 1)),
                                reason: openReasonText
                            }]
                        };

                        const autoRealPos: Position = {
                            symbol: cleanSymbol,
                            side: side,
                            amount: finalQty,
                            entryPrice: finalPrice,
                            markPrice: finalPrice,
                            liquidationPrice: 0,
                            unrealizedPnL: 0,
                            unrealizedPnLPercentage: 0,
                            entryId: positionEntryId,
                            entryTime: tradeTime,
                            isPendingSync: true,
                            leverage: finalLev,
                            signalTf: signalTf,
                            signalCandle: signalCandle,
                            entryEmas: entryEmas,
                            isHedged: !!cleanExtraProps?.mainPositionId,
                            mainPositionId: cleanExtraProps?.mainPositionId,
                            strategyId: cleanExtraProps?.strategyId,
                            reopenCount: cleanExtraProps?.reopenCount || 0,
                            ...stampedExtraProps,
                            exchange: 'BINANCE'
                        };

                        // 🔒【双通道竞速幂等防重】检查是否已被 WebSocket 极速流抢先记录
                        const existingOpenLog = simulatorRef.current.tradeLogs.find(l =>
                            (resData.orderId && l.binance_order_id && String(l.binance_order_id) === String(resData.orderId)) ||
                            (l.entry_id === positionEntryId) ||
                            (normalizeSymbol(l.symbol) === cleanSymbol && l.direction === side && l.status === 'OPEN' && Math.abs((l.entry_timestamp || 0) - tradeTime) < 10000)
                        );

                        if (existingOpenLog) {
                            existingOpenLog.binance_order_id = String(resData.orderId || "");
                            if (finalPrice > 0) existingOpenLog.entry_price = finalPrice;
                            if (finalQty > 0) existingOpenLog.current_amount = finalQty;
                            existingOpenLog.cost_usdt = finalCost;
                            if (openSignalDetails) {
                                existingOpenLog.signal_details = openSignalDetails;
                            }
                            if (openReasonText && (openSignalDetails?.type === 'LIST1_INSTANT_OPEN' || !existingOpenLog.exit_reason)) {
                                existingOpenLog.exit_reason = openReasonText;
                            }
                            if (openReasonText && existingOpenLog.events && existingOpenLog.events.length > 0) {
                                if (openSignalDetails?.type === 'LIST1_INSTANT_OPEN' || !existingOpenLog.events[0].reason) {
                                    existingOpenLog.events[0].reason = openReasonText;
                                }
                            }
                        } else {
                            simulatorRef.current.tradeLogs.unshift(openLogItem);
                        }
                        setTradeLogs([...simulatorRef.current.tradeLogs]);
                        simulatorRef.current.registerPendingRealOpenProps(cleanSymbol, side, {
                            signalTf,
                            signalCandle,
                            entryEmas,
                            leverage: finalLev,
                            ...stampedExtraProps,
                            exchange: 'BINANCE'
                        });

                        const curPositions = simulatorRef.current.getPositions();
                        const existingIdx = curPositions.findIndex(p => normalizeSymbol(p.symbol) === cleanSymbol && p.side === side && (p.exchange || 'BINANCE') === 'BINANCE');
                        let nextPositions: Position[];
                        if (existingIdx >= 0) {
                            nextPositions = [...curPositions];
                            nextPositions[existingIdx] = {
                                ...nextPositions[existingIdx],
                                amount: nextPositions[existingIdx].amount + finalQty,
                                entryPrice: finalPrice,
                                markPrice: finalPrice
                            };
                        } else {
                            nextPositions = [autoRealPos, ...curPositions];
                        }

                        simulatorRef.current.setPositions(nextPositions);
                        setPositions(nextPositions);
                        setBinanceRealPositions(nextPositions);
                        saveState('SAVIOR_POSITIONS_LIVE', nextPositions);
                        saveState('SAVIOR_POSITIONS', nextPositions);
                        if (resData.orderId) {
                            simulatorRef.current.registerExecutedOrderId(resData.orderId);
                        }
                        const finalCostUsdt = (finalQty * finalPrice).toFixed(2);
                        simulatorRef.current.addLog("SUCCESS", `⚡ [币安实盘确认] ${signalTag}|【市价开仓】|【原主仓位】| 币种: ${formatCoin(cleanSymbol)} | 方向: ${side === 'LONG' ? '买入做多 (LONG)' : '卖出做空 (SHORT)'} | 杠杆: ${finalLev}x | 成交均价: ${finalPrice} USDT | 成交数量: ${finalQty.toFixed(4)} | 成交金额: ${finalCostUsdt} USDT | 币安订单号: ${resData.orderId}`);
                        if (resData.trades && Array.isArray(resData.trades) && resData.trades.length > 0) {
                            simulatorRef.current.reconcileRealTradesFromBinance(resData.trades);
                        } else if (resData.latestTrade) {
                            simulatorRef.current.reconcileRealTradesFromBinance([resData.latestTrade]);
                        }
                        simulatorRef.current.emitUpdate(true);
                    }
                    speakOpenPosition();

                    // Sync real-time positions & fast-grab trade records instantly after order placement
                    if (typeof (window as any).triggerApiSync === "function") {
                        (window as any).triggerApiSync(true, cleanSymbol, false, resData?.orderId);
                    }
                    return true;
                } else if (resData.intercepted) {
                    if (simulatorRef.current) {
                        simulatorRef.current.addLog("WARNING", resData.error || `🛡️ [防重复开仓] 服务端拦截了 ${cleanSymbol} 的重复开仓请求`);
                    }
                    return false;
                } else {
                    const errMsg = resData.error || resData.message || "未知交易所错误";
                    const isRateLimited = Boolean(
                        resData?.rateLimited ||
                        resData?.code === -1003 ||
                        resData?.code === -1015 ||
                        String(errMsg).includes("-1003") ||
                        String(errMsg).includes("rate-limited") ||
                        String(errMsg).includes("限频") ||
                        String(errMsg).includes("418")
                    );
                    if (isRateLimited) {
                        // 限频保护期内延长该币开仓冷却 60 秒，严禁触发二次对账请求风暴
                        recentlyOpenedPositionsRef.current.set(openLockKey, Date.now() + 50000);
                        if (simulatorRef.current) {
                            simulatorRef.current.addLog("DANGER", `🚨 [币安实盘限频退避] 自动开仓被限频拦截 (${errMsg})，已暂停该币重复开仓与反查 60 秒！`);
                        }
                    } else {
                        if (simulatorRef.current) {
                            simulatorRef.current.addLog("DANGER", `⚡ [币安实盘] 自动开仓未获成功确认: ${errMsg}，正在启动对账同步...`);
                        }
                        if (typeof (window as any).triggerApiSync === "function") {
                            (window as any).triggerApiSync(false, cleanSymbol);
                        }
                    }
                    audioService.speak("自动开仓失败");
                    return false;
                }
            } catch (e: any) {
                if (simulatorRef.current) {
                    simulatorRef.current.addLog("DANGER", `⚡ [币安实盘] 自动开仓网络/超时异常: ${e.message || e}，正在启动对账同步...`);
                }
                if (typeof (window as any).triggerApiSync === "function") {
                    (window as any).triggerApiSync(true, cleanSymbol);
                }
                audioService.speak("自动开仓网络异常");
                return false;
            } finally {
                pendingOpenPositionsRef.current.delete(openLockKey);
            }
        } else {
            clearCloseMasksOnOpen();
            if (simulatorRef.current) {
                simulatorRef.current.openPosition(cleanSymbol, side, amount, price, signalTf, signalCandle, entryEmas, { ...stampedExtraProps, exchange: resolvedExchange });
                const updatedPositions = [...simulatorRef.current.getPositions()];
                setPositions(updatedPositions);
                const isRealMode = settingsRef.current.system.realTrading;
                const posKey = isRealMode ? 'SAVIOR_POSITIONS_LIVE' : 'SAVIOR_POSITIONS_SIM';
                saveState(posKey, updatedPositions);
                saveState('SAVIOR_POSITIONS', updatedPositions);
            }
            speakOpenPosition();
            return true;
        }
    }, []);

    const handleAutoHedge = useCallback(async (position: Position, side: PositionSide, amountUsdt: number, reason: string, exactQty?: number) => {
        const cleanSymbol = normalizeSymbol(position.symbol);
        const posExchange: 'BINANCE' | 'OKX' = position.exchange || settingsRef.current.system.activeExchange || 'BINANCE';
        const isOkxSimulated = !!settingsRef.current.system.okxSimulated;
        const apiKey = posExchange === 'OKX' ? settingsRef.current.system.okxApiKey : settingsRef.current.system.binanceApiKey;
        const apiSecret = posExchange === 'OKX' ? settingsRef.current.system.okxApiSecret : settingsRef.current.system.binanceApiSecret;
        const okxPassphrase = settingsRef.current.system.okxPassphrase;
        if (!apiKey || !apiSecret || (posExchange === 'OKX' && !okxPassphrase)) {
            console.error(`[Auto Hedge] ${posExchange} API keys not configured`);
            return;
        }

        // 🛡️ [Minimum Position Size Safeguard]
        const hedgeSettings = settingsRef.current.hedging;
        const entryValue = position.amount * position.entryPrice;
        const minPositionThreshold = Number(hedgeSettings?.minPosition ?? 10);
        if (entryValue < minPositionThreshold) {
            if (simulatorRef.current) {
                simulatorRef.current.addLog("WARNING", `🛡️ [对冲金额拦截] ${cleanSymbol} 持仓金额 ${entryValue.toFixed(2)} USDT 小于设定的对冲起步金额 ${minPositionThreshold} USDT，拦截本次自动对冲开仓。`);
            }
            return;
        }

        // 🛡️ [Extreme Price/PnL Anomaly Safeguard]
        const pnlPercent = position.unrealizedPnLPercentage;
        if (pnlPercent < -95) {
            if (simulatorRef.current) {
                simulatorRef.current.addLog("DANGER", `🛡️ [对冲异常拦截] ${cleanSymbol} 亏损计算异常 (${pnlPercent.toFixed(2)}%)，超过跌幅95%安全红线，怀疑为价格源精度/异常抖动，拒绝向币安发送对冲订单！`);
            }
            return;
        }

        // 1. Double-open safety check against local state & global locks
        const lockKey = `${cleanSymbol}_${side}`;
        const symbolLockKey = cleanSymbol;

        if (simulatorRef.current) {
            const activePositions = simulatorRef.current.getPositions();
            const existingOpposite = activePositions.find(p => 
                normalizeSymbol(p.symbol) === cleanSymbol && p.side === side
            );
            if (existingOpposite) {
                simulatorRef.current.addLog("WARNING", `🛡️ [对冲重复拦截] 检测到 ${cleanSymbol} 已存在 ${side} 方向对冲仓位，拦截本次自动开对冲动作。`);
                return;
            }
        }

        // 2. Concurrency lock for pending requests (both direction & symbol-wide)
        if (pendingHedgesRef.current.has(lockKey) || pendingHedgesRef.current.has(symbolLockKey)) {
            if (simulatorRef.current) {
                simulatorRef.current.addLog("WARNING", `🛡️ [对冲并发拦截] 正在处理 ${cleanSymbol} 的开对冲请求（在途中），严禁重复发送！`);
            }
            return;
        }

        // 3. Rate Limit Protection (5 seconds between attempts)
        const lastAttemptTime = Math.max(
            lastHedgeAttemptRef.current.get(lockKey) || 0,
            lastHedgeAttemptRef.current.get(symbolLockKey) || 0
        );
        if (lastAttemptTime && Date.now() - lastAttemptTime < 5000) {
            if (simulatorRef.current) {
                simulatorRef.current.addLog("WARNING", `🛡️ [对冲高频拦截] ${cleanSymbol} ${side} 的自动对冲请求距离上次触发太近 (< 5秒)，强制等待冷却。`);
            }
            return;
        }

        // 4. Replication Lag Protection (5 seconds after hedge trigger to prevent duplicate firing during transit)
        const lastHedgeTime = Math.max(
            recentlyOpenedHedgesRef.current.get(lockKey) || 0,
            recentlyOpenedHedgesRef.current.get(symbolLockKey) || 0
        );
        if (lastHedgeTime && Date.now() - lastHedgeTime < 5000) {
            if (simulatorRef.current) {
                simulatorRef.current.addLog("WARNING", `🛡️ [对冲在途拦截] ${cleanSymbol} ${side} 的自动对冲指令于 ${((Date.now() - lastHedgeTime)/1000).toFixed(1)} 秒前已发送，处于单次对冲保护期中，拦截本次重复触发。`);
            }
            return;
        }

        // 🔒 [前置原子即时加锁] 在发起异步请求前的第一行立即打入全局在途锁与并发锁，杜绝任何微秒/毫秒并发穿透
        recentlyOpenedHedgesRef.current.set(lockKey, Date.now());
        recentlyOpenedHedgesRef.current.set(symbolLockKey, Date.now());
        lastHedgeAttemptRef.current.set(lockKey, Date.now());
        lastHedgeAttemptRef.current.set(symbolLockKey, Date.now());
        pendingHedgesRef.current.add(lockKey);
        pendingHedgesRef.current.add(symbolLockKey);

        // 5. Post-Close Cooldown Protection (30 seconds after close/amputation of any position for this symbol)
        // 🔒 [平仓-开对冲交叉锁] 检查该币种的平仓记录，若 30 秒内刚平仓/砍仓过对冲单，严禁立即重新向币安发送对冲开仓指令
        const lastCloseTime = recentlyClosedPositionsRef.current.get(lockKey) || recentlyClosedPositionsRef.current.get(`${cleanSymbol}_${position.side}`);
        const isNewPositionAfterClose = position.entryTime && lastCloseTime && position.entryTime > lastCloseTime;
        const isFreshPosition = !position.lastHedgeClosedAt && !position.isReopened;
        if (!isNewPositionAfterClose && !isFreshPosition && lastCloseTime && Date.now() - lastCloseTime < 30000) {
            const remainingSec = ((30000 - (Date.now() - lastCloseTime)) / 1000).toFixed(1);
            if (simulatorRef.current) {
                simulatorRef.current.addLog("WARNING", `🛡️ [对冲平仓冷却拦截] ${cleanSymbol} ${side} 在 ${((Date.now() - lastCloseTime)/1000).toFixed(1)} 秒前刚执行过平仓/砍仓，处于 30 秒防重开冷却保护期中（剩余 ${remainingSec}s），拒绝向币安重开对冲单！`);
            }
            pendingHedgesRef.current.delete(lockKey);
            pendingHedgesRef.current.delete(symbolLockKey);
            return;
        }

        const hedgePrice = position.markPrice || position.entryPrice || 1;
        const estimatedHedgeQty = exactQty !== undefined ? exactQty : (amountUsdt / hedgePrice);
        const optimisticEntryId = 'HEDGE_' + Date.now().toString() + '_' + Math.random().toString(36).substring(2, 9);

        // 🔒 [0毫秒乐观即时渲染] 发送币安指令的同一毫秒，立即在本地状态中展示防爆对冲开仓
        if (simulatorRef.current) {
            const hedgeUsdtVal = exactQty !== undefined ? (exactQty * hedgePrice).toFixed(2) : amountUsdt.toFixed(2);
            const hedgeQtyVal = exactQty !== undefined ? exactQty.toFixed(4) : estimatedHedgeQty.toFixed(4);
            simulatorRef.current.addLog("INFO", `⚡ [自动对冲触发] 【自动策略信号】|【防爆对冲开仓】|【防爆对冲仓位】| 币种: ${formatCoin(cleanSymbol)} | 方向: ${side === 'LONG' ? '买入做多 (LONG)' : '卖出做空 (SHORT)'} | 数量: ${hedgeQtyVal} (约 ${hedgeUsdtVal} USDT) | 原因: ${reason || '主仓浮亏达到对冲阈值'}`);

            const simPositions = simulatorRef.current.getPositions();
            const mainPos = simPositions.find(p => p.entryId === position.entryId || (normalizeSymbol(p.symbol) === cleanSymbol && p.side === position.side));
            if (mainPos) {
                mainPos.isHedged = true;
                mainPos.hedgeSignalTriggered = true;
                // 🔒 清空对冲发生前的主仓历史波峰与旧断臂触发标记
                mainPos.amputationTriggered = false;
                delete mainPos.maxPnLAfterAmputationTrigger;
                delete mainPos.maxPnLPercentAfterAmputationTrigger;
                delete mainPos.lastLoggedPeakPercent;
                delete (mainPos as any).maxPnLPercent;
            }

            const optimisticHedge: Position = {
                symbol: position.symbol,
                side: side,
                amount: estimatedHedgeQty,
                entryPrice: hedgePrice,
                markPrice: hedgePrice,
                liquidationPrice: side === PositionSide.LONG ? hedgePrice * 0.5 : hedgePrice * 1.5,
                unrealizedPnL: 0,
                unrealizedPnLPercentage: 0,
                entryId: optimisticEntryId,
                entryTime: Date.now(),
                isHedged: true,
                mainPositionId: position.entryId,
                triggerReason: reason || '自动防爆对冲',
                correlationId: position.correlationId,
                reopenCount: position.reopenCount,
                leverage: position.leverage || 20,
                exchange: posExchange
            };

            const existingHedgeIdx = simPositions.findIndex(p => normalizeSymbol(p.symbol) === cleanSymbol && p.side === side);
            if (existingHedgeIdx >= 0) {
                simPositions[existingHedgeIdx] = optimisticHedge;
            } else {
                simPositions.push(optimisticHedge);
            }
            simulatorRef.current.setPositions(simPositions);
            const enrichedOptimistic = simulatorRef.current.getPositions();
            simulatorRef.current.emitUpdate(true);
            setPositions([...enrichedOptimistic]);
            setBinanceRealPositions([...enrichedOptimistic]);
        }

        let isSuccess = false;
        try {
            // Set up fetch with 20000ms timeout to support backend multi-node fallbacks
            const fetchPromise = posExchange === 'OKX'
                ? fetch("/api/okx/order", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        apiKey,
                        apiSecret,
                        passphrase: okxPassphrase,
                        isSimulated: isOkxSimulated,
                        symbol: cleanSymbol,
                        side: side,
                        action: "OPEN",
                        quantity: exactQty,
                        amountUsdt: exactQty !== undefined ? undefined : amountUsdt,
                        leverage: position.leverage || 20
                    })
                })
                : fetch("/api/binance/order", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        apiKey,
                        apiSecret,
                        symbol: cleanSymbol,
                        side: side,
                        action: "OPEN",
                        quantity: exactQty,
                        amountUsdt: exactQty !== undefined ? undefined : amountUsdt,
                        leverage: position.leverage || 20,
                        isHedge: true,
                        isManual: false,
                        reason: '自动防爆对冲策略开仓',
                        price: hedgePrice
                    })
                });

            const timeoutPromise = new Promise<never>((_, reject) =>
                setTimeout(() => reject(new Error("Timeout")), 20000)
            );

            // Race fetch against 20-second timeout
            const response = await Promise.race([fetchPromise, timeoutPromise]) as Response;

            const resData = await response.json();
            if (response.ok && resData.success) {
                isSuccess = true;
                recentlyOpenedHedgesRef.current.set(lockKey, Date.now());
                if (simulatorRef.current) {
                    if (resData.orderId) {
                        simulatorRef.current.registerExecutedOrderId(resData.orderId);
                    }
                    const finalHedgePrice = resData.price || hedgePrice;
                    const finalHedgeQty = Number(resData.qty || estimatedHedgeQty || 0);
                    const finalHedgeUsdt = (finalHedgeQty * finalHedgePrice).toFixed(2);
                    const exSuccessTag = posExchange === 'OKX' ? (isOkxSimulated ? '欧易模拟盘确认' : '欧易实盘确认') : '币安实盘确认';
                    simulatorRef.current.addLog("SUCCESS", `⚡ [${exSuccessTag}] 【自动策略信号】|【防爆对冲开仓】|【防爆对冲仓位】| 币种: ${formatCoin(cleanSymbol)} | 方向: ${side === 'LONG' ? '买入做多 (LONG)' : '卖出做空 (SHORT)'} | 杠杆: ${position.leverage || 20}x | 成交均价: ${finalHedgePrice} USDT | 成交数量: ${finalHedgeQty.toFixed(4)} | 成交金额: ${finalHedgeUsdt} USDT | 订单号: ${resData.orderId}`);
                    
                    const simPositions = simulatorRef.current.getPositions();
                    const mainPos = simPositions.find(p => p.entryId === position.entryId || (normalizeSymbol(p.symbol) === cleanSymbol && p.side === position.side));
                    if (mainPos) {
                        mainPos.isHedged = true;
                    }

                    const entryId = optimisticEntryId;
                    const newHedge: Position = {
                        symbol: position.symbol,
                        side: side,
                        amount: finalHedgeQty,
                        entryPrice: finalHedgePrice,
                        markPrice: finalHedgePrice,
                        liquidationPrice: side === PositionSide.LONG ? finalHedgePrice * 0.5 : finalHedgePrice * 1.5,
                        unrealizedPnL: 0,
                        unrealizedPnLPercentage: 0,
                        entryId,
                        entryTime: Date.now(),
                        isHedged: true,
                        mainPositionId: position.entryId,
                        triggerReason: reason || '自动防爆对冲',
                        correlationId: position.correlationId,
                        reopenCount: position.reopenCount,
                        leverage: position.leverage || 20,
                        exchange: posExchange
                    };

                    const finalHedgeCost = finalHedgeQty * finalHedgePrice;
                    const hedgeTradeTime = Date.now();
                    const hedgeOrderId = resData.orderId ? String(resData.orderId) : `real_hedge_${hedgeTradeTime}`;

                    const hedgeLogItem: TradeLog = {
                        symbol: position.symbol,
                        entry_id: entryId,
                        binance_order_id: hedgeOrderId,
                        status: 'OPEN',
                        is_hedge: true,
                        log_role: 'HEDGE_OPEN',
                        entry_timestamp: hedgeTradeTime,
                        direction: side,
                        cost_usdt: finalHedgeCost,
                        entry_price: finalHedgePrice,
                        current_amount: finalHedgeQty,
                        main_entry_id: position.entryId,
                        correlationId: position.correlationId,
                        reopenCount: position.reopenCount,
                        timeframe: position.signalTf || '5m',
                        events: [{
                            timestamp: hedgeTradeTime,
                            action: `防爆对冲开仓 (${side})`,
                            price: finalHedgePrice,
                            amount: finalHedgeQty,
                            reason: reason || '自动防爆对冲'
                        }]
                    };

                    // 🔒【双通道竞速幂等防重】检查是否已被 WebSocket 极速流抢先记录
                    const existingOpenLog = simulatorRef.current.tradeLogs.find(l =>
                        (resData.orderId && l.binance_order_id && String(l.binance_order_id) === String(resData.orderId)) ||
                        (l.entry_id === entryId) ||
                        (normalizeSymbol(l.symbol) === cleanSymbol && l.direction === side && l.status === 'OPEN' && Math.abs((l.entry_timestamp || 0) - hedgeTradeTime) < 10000)
                    );

                    if (existingOpenLog) {
                        existingOpenLog.binance_order_id = hedgeOrderId;
                        if (finalHedgePrice > 0) existingOpenLog.entry_price = finalHedgePrice;
                        if (finalHedgeQty > 0) existingOpenLog.current_amount = finalHedgeQty;
                        existingOpenLog.cost_usdt = finalHedgeCost;
                        if (reason && existingOpenLog.events?.[0]) {
                            existingOpenLog.events[0].reason = reason;
                            existingOpenLog.events[0].action = `防爆对冲开仓 (${side})`;
                        }
                    } else {
                        simulatorRef.current.tradeLogs.unshift(hedgeLogItem);
                    }
                    setTradeLogs([...simulatorRef.current.tradeLogs]);
                    simulatorRef.current.addTradeEvent(position, `开启对冲单 (${side})`, finalHedgePrice, finalHedgeQty, reason || '自动防爆对冲');

                    const existingHedgeIdx = simPositions.findIndex(p => normalizeSymbol(p.symbol) === cleanSymbol && p.side === side);
                    if (existingHedgeIdx >= 0) {
                        simPositions[existingHedgeIdx] = newHedge;
                    } else {
                        simPositions.push(newHedge);
                    }
                    if (resData.trades && Array.isArray(resData.trades) && resData.trades.length > 0) {
                        simulatorRef.current.reconcileRealTradesFromBinance(resData.trades);
                    } else if (resData.latestTrade) {
                        simulatorRef.current.reconcileRealTradesFromBinance([resData.latestTrade]);
                    }
                    simulatorRef.current.setPositions(simPositions);
                    const enrichedSuccess = simulatorRef.current.getPositions();
                    simulatorRef.current.emitUpdate(true);
                    setPositions([...enrichedSuccess]);
                    setBinanceRealPositions([...enrichedSuccess]);
                }
                
                const cleanSym = position.symbol.replace('USDT', '');
                const sideName = position.side === 'LONG' ? '多' : '空';
                const isSecondary = reason && (reason.includes('二次') || reason.includes('Secondary') || reason.includes('2'));
                const speechText = `${cleanSym}${sideName}方向${isSecondary ? '二次' : ''}对冲已开启`;
                audioService.speak(speechText, true);

                if (posExchange === 'OKX') {
                    if (typeof (window as any).triggerOkxSync === "function") {
                        (window as any).triggerOkxSync(true);
                    }
                } else if (typeof (window as any).triggerApiSync === "function") {
                    (window as any).triggerApiSync(true, cleanSymbol, false, resData?.orderId);
                }
            } else {
                const errMsg = resData.error || "未知交易所错误";
                const isRateLimited = Boolean(
                    resData?.rateLimited ||
                    resData?.code === -1003 ||
                    resData?.code === -1015 ||
                    String(errMsg).includes("-1003") ||
                    String(errMsg).includes("rate-limited") ||
                    String(errMsg).includes("限频") ||
                    String(errMsg).includes("418")
                );
                if (isRateLimited) {
                    lastHedgeAttemptRef.current.set(lockKey, Date.now() + 55000);
                    lastHedgeAttemptRef.current.set(symbolLockKey, Date.now() + 55000);
                }
                if (simulatorRef.current) {
                    simulatorRef.current.addLog("DANGER", `🚨 [对冲响应失败] 自动对冲开仓失败: ${errMsg}${isRateLimited ? ' (触发币安限频，已开启60秒退避保护)' : '，正在启动对账同步...'}`);
                    if (!isRateLimited) {
                        if (posExchange === 'OKX') {
                            if (typeof (window as any).triggerOkxSync === "function") (window as any).triggerOkxSync(false);
                        } else if (typeof (window as any).triggerApiSync === "function") {
                            (window as any).triggerApiSync(false, cleanSymbol);
                        }
                    }
                    // Reset main position isHedged flag so future ticks/scans can retry after cooldown
                    const simPositions = simulatorRef.current.getPositions();
                    const mainPos = simPositions.find(p => p.entryId === position.entryId || (normalizeSymbol(p.symbol) === cleanSymbol && p.side === position.side));
                    if (mainPos && !simPositions.some(p => normalizeSymbol(p.symbol) === cleanSymbol && p.side !== position.side)) {
                        mainPos.isHedged = false;
                        delete mainPos.hedgeOrderInFlight;
                        delete mainPos.hedgeOrderInFlightTime;
                        delete mainPos.hedgeSignalTriggered;
                    }
                    simulatorRef.current.emitUpdate(true);
                }
                audioService.speak("警报，对冲开仓指令执行失败，请手动检查仓位", true);
            }
        } catch (e: any) {
            if (simulatorRef.current) {
                simulatorRef.current.addLog("DANGER", `🚨 [对冲响应异常] 自动对冲网络异常或未收到响应: ${e.message || e}，正在启动对账同步...`);
                if (posExchange === 'OKX') {
                    if (typeof (window as any).triggerOkxSync === "function") (window as any).triggerOkxSync(true);
                } else if (typeof (window as any).triggerApiSync === "function") {
                    (window as any).triggerApiSync(true, cleanSymbol);
                }
                // Reset main position isHedged flag on network error so future ticks/scans can retry
                const simPositions = simulatorRef.current.getPositions();
                const mainPos = simPositions.find(p => p.entryId === position.entryId || (normalizeSymbol(p.symbol) === cleanSymbol && p.side === position.side));
                if (mainPos && !simPositions.some(p => normalizeSymbol(p.symbol) === cleanSymbol && p.side !== position.side)) {
                    mainPos.isHedged = false;
                    delete mainPos.hedgeOrderInFlight;
                    delete mainPos.hedgeOrderInFlightTime;
                    delete mainPos.hedgeSignalTriggered;
                }
                simulatorRef.current.emitUpdate(true);
            }
            audioService.speak("警报，对冲网络异常，未收到回复指令，请立即手动核对仓位", true);
        } finally {
            // ⚡【一键清仓级极速释放】立即清理在途锁，杜绝无意义的睡眠等待
            pendingHedgesRef.current.delete(lockKey);
            pendingHedgesRef.current.delete(symbolLockKey);
        }
    }, []);

    const handleAutoClose = useCallback(async (position: Position, reason: string, customQty?: number, ratio?: number, isManual = false): Promise<boolean> => {
        const cleanSymbol = normalizeSymbol(position.symbol);
        const posExchange: 'BINANCE' | 'OKX' = position.exchange || settingsRef.current.system.activeExchange || 'BINANCE';
        const isOkxSimulated = !!settingsRef.current.system.okxSimulated;
        const apiKey = posExchange === 'OKX' ? settingsRef.current.system.okxApiKey : settingsRef.current.system.binanceApiKey;
        const apiSecret = posExchange === 'OKX' ? settingsRef.current.system.okxApiSecret : settingsRef.current.system.binanceApiSecret;
        const okxPassphrase = settingsRef.current.system.okxPassphrase;
        if (!apiKey || !apiSecret || (posExchange === 'OKX' && !okxPassphrase)) {
            console.error(`[Auto Close] ${posExchange} API keys not configured`);
            return false;
        }

        const lockKey = `${cleanSymbol}_${position.side}`;
        const isInFlightAmp = customQty !== undefined && ratio !== undefined && simulatorRef.current?.isInFlightAmputation(cleanSymbol, position.side);
        if (pendingClosesRef.current.has(lockKey) || isInFlightAmp) {
            if (simulatorRef.current) {
                simulatorRef.current.addLog("INFO", `⚡ [自动平仓拦截] ${cleanSymbol} 平仓/砍仓正在处理中，拒绝重复提交。`);
            }
            return false;
        }

        const isManualOp = isManual || reason.includes('手动');

        // 🔒 [断臂求生在途与防重复砍仓安全锁] 若为砍仓请求且非交易员手动操作，检查该仓位是否触发震荡熔断（手动特权放行）
        if (!isManualOp && customQty !== undefined && ratio !== undefined) {
            const currentPositions = simulatorRef.current ? simulatorRef.current.getPositions() : positions;
            
            // 🔒 [震荡磨损保护熔断检查]（启动阶梯防爆换仓循环时自动失效）
            const maxAmpCount = Math.max(0, ...currentPositions.filter(p => normalizeSymbol(p.symbol) === cleanSymbol).map(p => p.amputationCount || 0));
            if (!settingsRef.current.stopLoss?.staircaseAntiLiqEnabled && settingsRef.current.stopLoss?.fuseEnabled && maxAmpCount >= (settingsRef.current.stopLoss?.maxHedgeRetries || 3)) {
                if (simulatorRef.current) {
                    simulatorRef.current.addLog("WARNING", `🛡️ [震荡磨损保护熔断] ${cleanSymbol} 砍仓次数已达上限(${maxAmpCount}次)，停止继续砍仓！`);
                }
                return false;
            }
        }

        // Debounce: prevent triggering within 5 seconds if a close was triggered recently
        const lastCloseTime = recentlyClosedPositionsRef.current.get(lockKey);
        if (!isManualOp && lastCloseTime && Date.now() - lastCloseTime < 5000) {
            if (simulatorRef.current) {
                simulatorRef.current.addLog("INFO", `⚡ [自动平仓拦截] ${cleanSymbol} 5秒内已平仓/砍仓过，锁定冷却中。`);
            }
            return false;
        }

        pendingClosesRef.current.add(lockKey);

        const closeQty = customQty !== undefined ? customQty : position.amount;

        const isHedge = !!position.isHedge || !!position.mainPositionId;
        const posTag = isHedge ? '【防爆对冲仓位】' : '【原主仓位】';
        const isAmputation = ratio !== undefined;
        const actLabel = isAmputation ? (isManualOp ? '【手动断臂求生减仓】' : '【断臂求生减仓】') : (isHedge ? '【防爆对冲减仓/平仓】' : (isManualOp ? '【手动市价平仓】' : '【市价平仓】'));

        // 🔒【绝对零虚假铁律】指令发送阶段仅记录正在向币安发送请求，严禁提前修改/扣减持仓！
        if (simulatorRef.current) {
            const closePrice = position.markPrice || position.entryPrice || 0;
            const closeUsdtVal = (closeQty * closePrice).toFixed(2);
            simulatorRef.current.addLog("INFO", `⚡ [${isManualOp ? '手动' : '自动'}平仓触发] ${isManualOp ? '【手动操作】' : '【自动策略信号】'}|${actLabel}|${posTag}| 币种: ${formatCoin(cleanSymbol)} | 方向: ${position.side === 'LONG' ? '卖出平多 (平多)' : '买入平空 (平空)'} | 委托数量: ${closeQty.toFixed(4)} | 委托金额: ${closeUsdtVal} USDT | 触发原因: ${reason}`);
            simulatorRef.current.emitUpdate(true);
        }

        let isSuccess = false;
        const clientOrderId = (ratio !== undefined
            ? `AMP_${cleanSymbol}_${position.side}_${Date.now()}`
            : `CLS_${cleanSymbol}_${position.side}_${Date.now()}`).slice(0, 36);

        if (simulatorRef.current && customQty !== undefined && ratio !== undefined) {
            simulatorRef.current.registerInFlightAmputation(position, closeQty, ratio, clientOrderId);
        }

        try {
            // Set up fetch with 25000ms timeout to support backend multi-node fallbacks
            const fetchPromise = (posExchange === 'OKX'
                ? fetch("/api/okx/order", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        apiKey,
                        apiSecret,
                        passphrase: okxPassphrase,
                        isSimulated: isOkxSimulated,
                        symbol: cleanSymbol,
                        side: position.side,
                        action: "CLOSE",
                        quantity: closeQty
                    })
                })
                : fetch("/api/binance/order", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        apiKey,
                        apiSecret,
                        symbol: cleanSymbol,
                        side: position.side,
                        action: "CLOSE",
                        quantity: closeQty,
                        price: position.markPrice || position.entryPrice,
                        isHedge,
                        isAmputation: ratio !== undefined,
                        amputationRatio: ratio,
                        isManual: isManualOp,
                        reason: ratio !== undefined ? (isManualOp ? `手动断臂求生减仓 ${ratio}%` : `自动断臂求生减仓 ${ratio}%`) : (isHedge ? '自动对冲平仓/止盈止损' : (isManualOp ? '手动市价平仓' : '自动止盈止损策略平仓')),
                        clientOrderId
                    })
                })
            ).then(async res => {
                const ok = res.ok;
                const json = await res.json().catch(() => null);
                return { isFromWs: false, ok, data: json };
            }).catch(err => ({ isFromWs: false, ok: false, data: null, error: err }));

            // ⚡ 双通道毫秒级竞速确认：仅在订单终态 FILLED 且成交量完整时抢先完成平仓/砍仓确认，防止分笔 PARTIALLY_FILLED 抢跑！
            let cleanupTradeListener: (() => void) | null = null;
            const wsFastTrackPromise = posExchange === 'BINANCE'
                ? new Promise<any>((resolve) => {
                    const onTrade = (e: Event) => {
                        const trade = (e as CustomEvent).detail;
                        if (!trade || normalizeSymbol(trade.symbol) !== cleanSymbol) return;
                        if (trade.action === "OPEN") return;

                        const expectedOrderSide = position.side === PositionSide.LONG ? 'SELL' : 'BUY';
                        const isSameDirection = !trade.side || trade.side === expectedOrderSide;
                        const isMatchClientOrder = Boolean(trade.clientOrderId && trade.clientOrderId === clientOrderId);
                        const isOrderFilled = trade.orderStatus === "FILLED" || trade.orderStatus === "CLOSED";
                        const cumQty = Number(trade.cumFilledQty || 0);
                        const expectedQty = Number(trade.origQty || closeQty || 0);
                        const isQtyComplete = expectedQty <= 0 || (cumQty > 0 && cumQty >= expectedQty * 0.99);
                        const isClose = isMatchClientOrder || trade.action === "CLOSE" || trade.reduceOnly || trade.closePosition || (trade.realizedPnl !== undefined && trade.realizedPnl !== 0);

                        if (isSameDirection && isClose && isOrderFilled && isQtyComplete) {
                            resolve({
                                isFromWs: true,
                                ok: true,
                                data: {
                                    success: true,
                                    orderId: trade.orderId,
                                    price: trade.avgPrice || trade.lastFilledPrice || trade.price,
                                    qty: cumQty > 0 ? cumQty : expectedQty,
                                    // 🔒 币安 ORDER_TRADE_UPDATE 的 o.rp 仅代表单笔分笔成交盈亏，严禁未经全单汇总直接透传覆盖整单亏损
                                    realizedPnl: trade.isAggregatedOrderPnl ? trade.realizedPnl : 0,
                                    isAggregatedOrderPnl: Boolean(trade.isAggregatedOrderPnl),
                                    isFromWs: true,
                                    tradeData: trade
                                }
                            });
                        }
                    };
                    window.addEventListener("BINANCE_TRADE_CONFIRMED", onTrade);
                    cleanupTradeListener = () => window.removeEventListener("BINANCE_TRADE_CONFIRMED", onTrade);
                })
                : new Promise<any>(() => {});

            const timeoutPromise = new Promise<{ isFromWs: false, ok: false, data: null, error: any }>((_, reject) =>
                setTimeout(() => reject(new Error("Timeout")), 25000)
            );

            // Race fetch, WS fast-track, and timeout
            const raceResult: any = await Promise.race([fetchPromise, wsFastTrackPromise, timeoutPromise]);
            if (cleanupTradeListener) cleanupTradeListener();

            const resData = raceResult?.data || {};
            const isResponseOk = raceResult?.ok && resData?.success;

            if (isResponseOk) {
                isSuccess = true;
                const remainingEstAfterOrder = Math.max(0, (position.amount || 0) - Number(resData.qty || customQty || 0));
                if (ratio === undefined || ratio >= 99.999 || remainingEstAfterOrder <= 1e-8) {
                    recentlyClosedPositionsRef.current.set(lockKey, Date.now());
                }
                if (simulatorRef.current) {
                    if (resData.orderId) {
                        simulatorRef.current.registerExecutedOrderId(resData.orderId);
                    }
                    const execClosePrice = resData.price || position.markPrice || position.entryPrice || 0;
                    const execCloseQty = Number(resData.qty || closeQty || 0);
                    const execCloseUsdt = (execCloseQty * execClosePrice).toFixed(2);
                    const exCloseTag = posExchange === 'OKX' ? (isOkxSimulated ? '欧易模拟盘确认' : '欧易实盘确认') : '币安实盘确认';
                    simulatorRef.current.addLog("SUCCESS", `⚡ [${exCloseTag}] 【自动策略信号】|${actLabel}|${posTag}| 币种: ${formatCoin(cleanSymbol)} | 方向: ${position.side === 'LONG' ? '卖出平多 (平多)' : '买入平空 (平空)'} | 成交均价: ${execClosePrice} USDT | 成交数量: ${execCloseQty.toFixed(4)} | 成交金额: ${execCloseUsdt} USDT | 订单号: ${resData.orderId}${raceResult?.isFromWs ? ' (WebSocket极速直通)' : ''}`);
                    if (customQty !== undefined && ratio !== undefined) {
                        // 🔒 [断臂求生实盘成功回调] 精确计算砍仓亏损金额并100%计入单币独立负债
                        const currentMark = resData.price || realPrices[cleanSymbol] || position.markPrice || position.entryPrice;
                        const priceDiff = position.side === 'LONG' ? currentMark - position.entryPrice : position.entryPrice - currentMark;
                        const cutAmount = Number(resData.qty || customQty || 0);
                        const calculatedPnl = priceDiff * cutAmount;

                        let aggregatedTradesPnl: number | undefined;
                        if (Array.isArray(resData.trades) && resData.trades.length > 0 && resData.orderId) {
                            const sameOrderFills = resData.trades.filter((t: any) => String(t.orderId) === String(resData.orderId));
                            const fillsQty = sameOrderFills.reduce((sum: number, t: any) => sum + parseFloat(t.qty || '0'), 0);
                            if (sameOrderFills.length > 0 && (cutAmount <= 0 || fillsQty >= cutAmount * 0.99)) {
                                aggregatedTradesPnl = sameOrderFills.reduce((sum: number, t: any) => sum + parseFloat(t.realizedPnl || '0'), 0);
                            }
                        }

                        // 🔒 仅当确认是按 orderId 汇总全部 fills 后的整单已实现盈亏时才采信外部 realizedPnl；绝不允许单笔分笔 o.rp 覆盖 calculatedPnl！
                        const realizedPnL = (aggregatedTradesPnl !== undefined && aggregatedTradesPnl !== 0)
                            ? aggregatedTradesPnl
                            : ((resData.isAggregatedOrderPnl && resData.realizedPnl !== undefined && resData.realizedPnl !== 0)
                                ? resData.realizedPnl
                                : calculatedPnl);

                        simulatorRef.current.handleRealAmputationSuccess(
                            cleanSymbol,
                            position.side,
                            cutAmount,
                            ratio,
                            reason,
                            realizedPnL,
                            resData,
                            position
                        );
                        // 🔒 判定是否全额砍光归零：严格核验剩余持仓是否真正归零（<= 1e-8），残留 0.1 U 等小仓位绝不删除/误标完结
                        const execCutAmount = Number(resData.qty || customQty || 0);
                        const remainingAfterAmp = Math.max(0, (position.amount || 0) - execCutAmount);
                        const updatedPosAfterAmp = simulatorRef.current.getPositions().find(p => normalizeSymbol(p.symbol) === cleanSymbol && p.side === position.side);
                        const simRemainingAmount = updatedPosAfterAmp ? (updatedPosAfterAmp.amount || 0) : 0;
                        const authoritativeRemainingAmount = Math.max(simRemainingAmount, remainingAfterAmp);
                        const isFullyAmputated = (ratio !== undefined && ratio >= 99.999) || (!updatedPosAfterAmp && remainingAfterAmp <= 1e-8) || authoritativeRemainingAmount <= 1e-8;
                        if (isFullyAmputated) {
                            recentlyClosedPositionsRef.current.set(lockKey, Date.now());
                            // 🔒 100%全额砍仓：记录全额砍仓负债，并同步给该币对手单，然后移除已砍光仓位
                            simulatorRef.current.removePositionLocally(cleanSymbol, position.side);
                            const updatedSimPositions = simulatorRef.current.getPositions();
                            setBinanceRealPositions(updatedSimPositions);
                            setPositions(updatedSimPositions);
                            setRawExchangePositions(prev => prev.filter(p => !(normalizeSymbol(p.symbol) === cleanSymbol && p.side === position.side && (p.exchange || 'BINANCE') === posExchange)));
                        } else {
                            // 🔒 部分砍仓（含砍后仅剩 0.1 U 等极小残值）：必须保全剩余持仓，严禁误标完结！
                            const updatedSimPositions = simulatorRef.current.getPositions();
                            setBinanceRealPositions(updatedSimPositions);
                            setPositions(updatedSimPositions);
                            if (authoritativeRemainingAmount > 1e-8) {
                                const residualPos: Position = updatedPosAfterAmp
                                    ? { ...updatedPosAfterAmp, amount: authoritativeRemainingAmount, isAmputatedToZero: false, isBeingClosed: false }
                                    : { ...position, amount: authoritativeRemainingAmount, isAmputatedToZero: false, isBeingClosed: false };
                                setRawExchangePositions(prev => [
                                    ...prev.filter(p => !(normalizeSymbol(p.symbol) === cleanSymbol && p.side === position.side && (p.exchange || 'BINANCE') === posExchange)),
                                    residualPos
                                ]);
                            }
                        }
                        // 🔒 [关键修复] 立即同步更新前端交易日志状态，确保砍仓流水即时在日志面板与负债统计中可见！
                        setTradeLogs([...simulatorRef.current.tradeLogs]);
                    } else {
                        // 🔒 全额平仓：记录整仓关闭流水
                        const okxCalcPnl = posExchange === 'OKX' && resData.realizedPnl === undefined && position.entryPrice > 0 && execClosePrice > 0
                            ? (position.side === PositionSide.LONG ? (execClosePrice - position.entryPrice) * execCloseQty : (position.entryPrice - execClosePrice) * execCloseQty)
                            : resData.realizedPnl;
                        const closePayload = posExchange === 'OKX' ? { ...resData, realizedPnl: okxCalcPnl } : resData;
                        simulatorRef.current.recordRealTradeLog(position, reason, closePayload);
                        setTradeLogs([...simulatorRef.current.tradeLogs]);
                        const remainingAfterClose = Math.max(0, (position.amount || 0) - execCloseQty);
                        if (execCloseQty >= (position.amount * 0.999999) || remainingAfterClose <= 1e-8) {
                            simulatorRef.current.removePositionLocally(cleanSymbol, position.side);
                            setBinanceRealPositions(prev => prev.filter(p => !(normalizeSymbol(p.symbol) === cleanSymbol && p.side === position.side && (p.exchange || 'BINANCE') === posExchange)));
                            setPositions(prev => prev.filter(p => !(normalizeSymbol(p.symbol) === cleanSymbol && p.side === position.side && (p.exchange || 'BINANCE') === posExchange)));
                            setRawExchangePositions(prev => prev.filter(p => !(normalizeSymbol(p.symbol) === cleanSymbol && p.side === position.side && (p.exchange || 'BINANCE') === posExchange)));
                        } else if (remainingAfterClose > 1e-8) {
                            setRawExchangePositions(prev => [
                                ...prev.filter(p => !(normalizeSymbol(p.symbol) === cleanSymbol && p.side === position.side && (p.exchange || 'BINANCE') === posExchange)),
                                { ...position, amount: remainingAfterClose, isAmputatedToZero: false, isBeingClosed: false }
                            ]);
                        }
                    }
                    if (resData.trades && Array.isArray(resData.trades) && resData.trades.length > 0) {
                        simulatorRef.current.reconcileRealTradesFromBinance(resData.trades);
                    } else if (resData.latestTrade) {
                        simulatorRef.current.reconcileRealTradesFromBinance([resData.latestTrade]);
                    }
                    simulatorRef.current.emitUpdate(true);
                }
                
                const cleanSym = position.symbol.replace('USDT', '');
                if (position.isHedged && position.mainPositionId) {
                    audioService.speak(`${cleanSym}对冲单已平仓`, true);
                } else {
                    const sideName = position.side === 'LONG' ? '多' : '空';
                    audioService.speak(`${cleanSym}${sideName}方向已平仓`, true);
                }

                if (posExchange === 'OKX') {
                    if (typeof (window as any).triggerOkxSync === "function") {
                        (window as any).triggerOkxSync(false);
                    }
                } else if (typeof (window as any).triggerApiSync === "function") {
                    (window as any).triggerApiSync(false, cleanSymbol, false, resData?.orderId);
                }
            } else {
                const errMsg = resData.error || "未知交易所错误";
                const isRateLimitedClose = Boolean(
                    resData?.rateLimited ||
                    resData?.code === -1003 ||
                    resData?.code === -1015 ||
                    String(errMsg).includes("-1003") ||
                    String(errMsg).includes("rate-limited") ||
                    String(errMsg).includes("限频") ||
                    String(errMsg).includes("418")
                );
                // 失败或限频时强制写入防重冷却时间戳（限频退避 60 秒，普通失败退避 15 秒），严禁下一毫秒再次强行提交平仓
                recentlyClosedPositionsRef.current.set(lockKey, Date.now() + (isRateLimitedClose ? 55000 : 10000));

                // 🛡️ [实盘超时/未获确认主动对账保全引擎]（若明确因 -1003 限频被拒，严禁继续发射反查探针风暴）
                let reconciled = false;
                if (posExchange === 'BINANCE' && apiKey && apiSecret && !isRateLimitedClose) {
                    try {
                        if (simulatorRef.current) {
                            simulatorRef.current.addLog("WARNING", `⚠️ [平仓未获确认] 正在启动对账通道核查币安实盘执行状态: ${cleanSymbol}...`);
                        }
                        // 🛡️ 探针 1: 按 clientOrderId 精确反查币安订单成交状态
                        let queriedOrder: any = null;
                        try {
                            const qResp = await fetch("/api/binance/query-order", {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({ apiKey, apiSecret, symbol: cleanSymbol, origClientOrderId: clientOrderId })
                            }).then(r => r.json()).catch(() => null);
                            if (qResp && qResp.success && qResp.order && qResp.order.status === "FILLED") {
                                queriedOrder = qResp.order;
                            }
                        } catch (qErr) {}

                        const fastResp = await fetch("/api/binance/fast-user-trades", {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ apiKey, apiSecret, symbol: cleanSymbol, limit: 10 })
                        }).then(r => r.json()).catch(() => null);

                        const now = Date.now();
                        const recentTrades = (fastResp && fastResp.success && Array.isArray(fastResp.trades)) ? fastResp.trades : [];
                        const closeSide = position.side === PositionSide.LONG ? 'SELL' : 'BUY';
                        const matchingTrade = recentTrades.find((t: any) => {
                            const tTime = parseInt(t.time || t.timestamp || '0');
                            const isRecent = now - tTime < 75000;
                            const isCloseSide = (t.side === closeSide) || (t.positionSide && t.positionSide === position.side && t.side === closeSide);
                            const hasPnl = parseFloat(t.realizedPnl || '0') !== 0;
                            return isRecent && (isCloseSide || hasPnl);
                        });

                        const balanceResp = await fetch("/api/binance/validate-and-balance", {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ apiKey, apiSecret, force: true })
                        }).then(r => r.json()).catch(() => null);

                        const activePositions = (balanceResp && balanceResp.success && Array.isArray(balanceResp.activePositions)) ? balanceResp.activePositions : [];
                        const livePos = activePositions.find((p: any) => normalizeSymbol(p.symbol) === cleanSymbol && p.side === position.side);
                        const currentLiveAmount = livePos ? livePos.amount : 0;
                        const amountDecreased = (position.amount - currentLiveAmount) >= (closeQty * 0.7);

                        if (queriedOrder || matchingTrade || amountDecreased) {
                            reconciled = true;
                            isSuccess = true;
                            const execOrderId = queriedOrder ? String(queriedOrder.orderId) : (matchingTrade ? String(matchingTrade.orderId || matchingTrade.id || '') : undefined);
                            const orderFills = execOrderId
                                ? recentTrades.filter((t: any) => String(t.orderId || '') === execOrderId)
                                : (matchingTrade ? [matchingTrade] : []);
                            const fillsTotalQty = orderFills.reduce((sum: number, t: any) => sum + parseFloat(t.qty || '0'), 0);
                            const fillsTotalQuote = orderFills.reduce((sum: number, t: any) => sum + (parseFloat(t.price || '0') * parseFloat(t.qty || '0')), 0);
                            const fillsTotalPnl = orderFills.reduce((sum: number, t: any) => sum + parseFloat(t.realizedPnl || '0'), 0);

                            const execPrice = queriedOrder
                                ? parseFloat(queriedOrder.avgPrice || queriedOrder.price || '0')
                                : ((fillsTotalQty > 0 && fillsTotalQuote > 0) ? (fillsTotalQuote / fillsTotalQty) : (matchingTrade ? parseFloat(matchingTrade.price || '0') : (position.markPrice || position.entryPrice)));
                            const execQty = queriedOrder
                                ? parseFloat(queriedOrder.executedQty || closeQty)
                                : (fillsTotalQty > 0 ? fillsTotalQty : (position.amount - currentLiveAmount));
                            const isFillsComplete = orderFills.length > 0 && (execQty <= 0 || fillsTotalQty >= execQty * 0.99);
                            const tradePnl = isFillsComplete ? fillsTotalPnl : 0;

                            const reconData = {
                                success: true,
                                orderId: execOrderId || `recon_${Date.now()}`,
                                price: execPrice,
                                qty: execQty,
                                realizedPnl: tradePnl,
                                isAggregatedOrderPnl: isFillsComplete,
                                trades: orderFills
                            };

                            if (simulatorRef.current) {
                                if (execOrderId) {
                                    simulatorRef.current.registerExecutedOrderId(execOrderId);
                                }
                                const execUsdtVal = (execQty * execPrice).toFixed(2);
                                const displayReconPnl = isFillsComplete ? tradePnl : ((position.side === 'LONG' ? execPrice - position.entryPrice : position.entryPrice - execPrice) * execQty);
                                simulatorRef.current.addLog("SUCCESS", `⚡ [实盘对账成功] 证实币安已真实成交: ${cleanSymbol} ${position.side} | 数量: ${execQty.toFixed(4)} (约 ${execUsdtVal} USDT) | 真实盈亏: ${displayReconPnl >= 0 ? '+' : ''}${displayReconPnl.toFixed(4)} USDT | 立即补全系统负债与流水！`);

                                if (customQty !== undefined && ratio !== undefined) {
                                    const currentMark = execPrice || realPrices[cleanSymbol] || position.markPrice || position.entryPrice;
                                    const priceDiff = position.side === 'LONG' ? currentMark - position.entryPrice : position.entryPrice - currentMark;
                                    const cutAmount = execQty > 0 ? execQty : customQty;
                                    const calculatedPnl = priceDiff * cutAmount;
                                    const realizedPnL = (isFillsComplete && tradePnl !== 0) ? tradePnl : calculatedPnl;

                                    simulatorRef.current.handleRealAmputationSuccess(
                                        cleanSymbol,
                                        position.side,
                                        cutAmount,
                                        ratio,
                                        reason,
                                        realizedPnL,
                                        reconData,
                                        position
                                    );

                                    const updatedSimAfterAmp = simulatorRef.current.getPositions().find(p => normalizeSymbol(p.symbol) === cleanSymbol && p.side === position.side);
                                    const remainingLiveOrEst = livePos ? currentLiveAmount : Math.max(0, (position.amount || 0) - cutAmount);
                                    const authoritativeRemaining = Math.max(updatedSimAfterAmp?.amount || 0, remainingLiveOrEst);
                                    const isFullyAmputated = ((ratio !== undefined && ratio >= 99.999) && remainingLiveOrEst <= 1e-8) || authoritativeRemaining <= 1e-8;
                                    if (isFullyAmputated) {
                                        simulatorRef.current.removePositionLocally(cleanSymbol, position.side);
                                        setRawExchangePositions(prev => prev.filter(p => !(normalizeSymbol(p.symbol) === cleanSymbol && p.side === position.side && (p.exchange || 'BINANCE') === posExchange)));
                                    } else if (authoritativeRemaining > 1e-8) {
                                        const residualPos: Position = livePos
                                            ? { ...livePos, exchange: 'BINANCE' as const }
                                            : { ...position, amount: authoritativeRemaining, isAmputatedToZero: false, isBeingClosed: false };
                                        setRawExchangePositions(prev => [
                                            ...prev.filter(p => !(normalizeSymbol(p.symbol) === cleanSymbol && p.side === position.side && (p.exchange || 'BINANCE') === posExchange)),
                                            residualPos
                                        ]);
                                    }
                                    const updatedSimPositions = simulatorRef.current.getPositions();
                                    setBinanceRealPositions(updatedSimPositions);
                                    setPositions(updatedSimPositions);
                                    setTradeLogs([...simulatorRef.current.tradeLogs]);
                                } else {
                                    simulatorRef.current.recordRealTradeLog(position, reason, reconData);
                                    setTradeLogs([...simulatorRef.current.tradeLogs]);
                                    const remainingLiveOrEst = livePos ? currentLiveAmount : Math.max(0, (position.amount || 0) - execQty);
                                    if (remainingLiveOrEst <= 1e-8 && closeQty >= (position.amount * 0.999999)) {
                                        simulatorRef.current.removePositionLocally(cleanSymbol, position.side);
                                        setBinanceRealPositions(prev => prev.filter(p => !(normalizeSymbol(p.symbol) === cleanSymbol && p.side === position.side)));
                                        setPositions(prev => prev.filter(p => !(normalizeSymbol(p.symbol) === cleanSymbol && p.side === position.side)));
                                        setRawExchangePositions(prev => prev.filter(p => !(normalizeSymbol(p.symbol) === cleanSymbol && p.side === position.side && (p.exchange || 'BINANCE') === posExchange)));
                                    } else if (remainingLiveOrEst > 1e-8) {
                                        const residualPos: Position = livePos
                                            ? { ...livePos, exchange: 'BINANCE' as const }
                                            : { ...position, amount: remainingLiveOrEst, isAmputatedToZero: false, isBeingClosed: false };
                                        setRawExchangePositions(prev => [
                                            ...prev.filter(p => !(normalizeSymbol(p.symbol) === cleanSymbol && p.side === position.side && (p.exchange || 'BINANCE') === posExchange)),
                                            residualPos
                                        ]);
                                    }
                                }
                                if (orderFills.length > 0) {
                                    simulatorRef.current.reconcileRealTradesFromBinance(orderFills);
                                }
                                simulatorRef.current.emitUpdate(true);
                            }
                            if (typeof (window as any).triggerApiSync === "function") {
                                (window as any).triggerApiSync(true, cleanSymbol);
                            }
                        }
                    } catch (reconErr: any) {
                        console.warn("[Failure Reconciliation Error]:", reconErr);
                    }
                }

                if (!reconciled) {
                    if (simulatorRef.current) {
                        simulatorRef.current.addLog("DANGER", `🚨 [平仓响应失败] 自动平仓失败: ${errMsg}`);
                        simulatorRef.current.emitUpdate(true);
                    }
                    audioService.speak("警报，平仓/砍仓指令执行失败，请手动检查仓位", true);
                }
            }
        } catch (e: any) {
            // 🛡️ [实盘超时/异常主动对账保全引擎]
            let reconciled = false;
            if (posExchange === 'BINANCE' && apiKey && apiSecret) {
                try {
                    if (simulatorRef.current) {
                        simulatorRef.current.addLog("WARNING", `⚠️ [平仓网络超时/异常] 正在启动对账通道核查币安实盘执行状态: ${cleanSymbol} (${e.message || e})...`);
                    }
                    // 🛡️ 探针 1: 按 clientOrderId 精确反查币安订单成交状态
                    let queriedOrder: any = null;
                    try {
                        const qResp = await fetch("/api/binance/query-order", {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ apiKey, apiSecret, symbol: cleanSymbol, origClientOrderId: clientOrderId })
                        }).then(r => r.json()).catch(() => null);
                        if (qResp && qResp.success && qResp.order && qResp.order.status === "FILLED") {
                            queriedOrder = qResp.order;
                        }
                    } catch (qErr) {}

                    const fastResp = await fetch("/api/binance/fast-user-trades", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ apiKey, apiSecret, symbol: cleanSymbol, limit: 10 })
                    }).then(r => r.json()).catch(() => null);

                    const now = Date.now();
                    const recentTrades = (fastResp && fastResp.success && Array.isArray(fastResp.trades)) ? fastResp.trades : [];
                    const closeSide = position.side === PositionSide.LONG ? 'SELL' : 'BUY';
                    const matchingTrade = recentTrades.find((t: any) => {
                        const tTime = parseInt(t.time || t.timestamp || '0');
                        const isRecent = now - tTime < 75000;
                        const isCloseSide = (t.side === closeSide) || (t.positionSide && t.positionSide === position.side && t.side === closeSide);
                        const hasPnl = parseFloat(t.realizedPnl || '0') !== 0;
                        return isRecent && (isCloseSide || hasPnl);
                    });

                    const balanceResp = await fetch("/api/binance/validate-and-balance", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ apiKey, apiSecret, force: true })
                    }).then(r => r.json()).catch(() => null);

                    const activePositions = (balanceResp && balanceResp.success && Array.isArray(balanceResp.activePositions)) ? balanceResp.activePositions : [];
                    const livePos = activePositions.find((p: any) => normalizeSymbol(p.symbol) === cleanSymbol && p.side === position.side);
                    const currentLiveAmount = livePos ? livePos.amount : 0;
                    const amountDecreased = (position.amount - currentLiveAmount) >= (closeQty * 0.7);

                    if (queriedOrder || matchingTrade || amountDecreased) {
                        reconciled = true;
                        isSuccess = true;
                        const execOrderId = queriedOrder ? String(queriedOrder.orderId) : (matchingTrade ? String(matchingTrade.orderId || matchingTrade.id || '') : undefined);
                        const orderFills = execOrderId
                            ? recentTrades.filter((t: any) => String(t.orderId || '') === execOrderId)
                            : (matchingTrade ? [matchingTrade] : []);
                        const fillsTotalQty = orderFills.reduce((sum: number, t: any) => sum + parseFloat(t.qty || '0'), 0);
                        const fillsTotalQuote = orderFills.reduce((sum: number, t: any) => sum + (parseFloat(t.price || '0') * parseFloat(t.qty || '0')), 0);
                        const fillsTotalPnl = orderFills.reduce((sum: number, t: any) => sum + parseFloat(t.realizedPnl || '0'), 0);

                        const execPrice = queriedOrder
                            ? parseFloat(queriedOrder.avgPrice || queriedOrder.price || '0')
                            : ((fillsTotalQty > 0 && fillsTotalQuote > 0) ? (fillsTotalQuote / fillsTotalQty) : (matchingTrade ? parseFloat(matchingTrade.price || '0') : (position.markPrice || position.entryPrice)));
                        const execQty = queriedOrder
                            ? parseFloat(queriedOrder.executedQty || closeQty)
                            : (fillsTotalQty > 0 ? fillsTotalQty : (position.amount - currentLiveAmount));
                        const isFillsComplete = orderFills.length > 0 && (execQty <= 0 || fillsTotalQty >= execQty * 0.99);
                        const tradePnl = isFillsComplete ? fillsTotalPnl : 0;

                        const reconData = {
                            success: true,
                            orderId: execOrderId || `recon_${Date.now()}`,
                            price: execPrice,
                            qty: execQty,
                            realizedPnl: tradePnl,
                            isAggregatedOrderPnl: isFillsComplete,
                            trades: orderFills
                        };

                        if (simulatorRef.current) {
                            if (execOrderId) {
                                simulatorRef.current.registerExecutedOrderId(execOrderId);
                            }
                            const execUsdtVal = (execQty * execPrice).toFixed(2);
                            const displayReconPnl = isFillsComplete ? tradePnl : ((position.side === 'LONG' ? execPrice - position.entryPrice : position.entryPrice - execPrice) * execQty);
                            simulatorRef.current.addLog("SUCCESS", `⚡ [实盘超时对账成功] 证实币安已真实成交: ${cleanSymbol} ${position.side} | 数量: ${execQty.toFixed(4)} (约 ${execUsdtVal} USDT) | 真实盈亏: ${displayReconPnl >= 0 ? '+' : ''}${displayReconPnl.toFixed(4)} USDT | 立即补全系统负债与流水！`);

                            if (customQty !== undefined && ratio !== undefined) {
                                const currentMark = execPrice || realPrices[cleanSymbol] || position.markPrice || position.entryPrice;
                                const priceDiff = position.side === 'LONG' ? currentMark - position.entryPrice : position.entryPrice - currentMark;
                                const cutAmount = execQty > 0 ? execQty : customQty;
                                const calculatedPnl = priceDiff * cutAmount;
                                const realizedPnL = (isFillsComplete && tradePnl !== 0) ? tradePnl : calculatedPnl;

                                simulatorRef.current.handleRealAmputationSuccess(
                                    cleanSymbol,
                                    position.side,
                                    cutAmount,
                                    ratio,
                                    reason,
                                    realizedPnL,
                                    reconData,
                                    position
                                );

                                const updatedSimAfterAmp = simulatorRef.current.getPositions().find(p => normalizeSymbol(p.symbol) === cleanSymbol && p.side === position.side);
                                const remainingLiveOrEst = livePos ? currentLiveAmount : Math.max(0, (position.amount || 0) - cutAmount);
                                const authoritativeRemaining = Math.max(updatedSimAfterAmp?.amount || 0, remainingLiveOrEst);
                                const isFullyAmputated = ((ratio !== undefined && ratio >= 99.999) && remainingLiveOrEst <= 1e-8) || authoritativeRemaining <= 1e-8;
                                if (isFullyAmputated) {
                                    simulatorRef.current.removePositionLocally(cleanSymbol, position.side);
                                    setRawExchangePositions(prev => prev.filter(p => !(normalizeSymbol(p.symbol) === cleanSymbol && p.side === position.side && (p.exchange || 'BINANCE') === posExchange)));
                                } else if (authoritativeRemaining > 1e-8) {
                                    const residualPos: Position = livePos
                                        ? { ...livePos, exchange: 'BINANCE' as const }
                                        : { ...position, amount: authoritativeRemaining, isAmputatedToZero: false, isBeingClosed: false };
                                    setRawExchangePositions(prev => [
                                        ...prev.filter(p => !(normalizeSymbol(p.symbol) === cleanSymbol && p.side === position.side && (p.exchange || 'BINANCE') === posExchange)),
                                        residualPos
                                    ]);
                                }
                                const updatedSimPositions = simulatorRef.current.getPositions();
                                setBinanceRealPositions(updatedSimPositions);
                                setPositions(updatedSimPositions);
                                setTradeLogs([...simulatorRef.current.tradeLogs]);
                            } else {
                                simulatorRef.current.recordRealTradeLog(position, reason, reconData);
                                setTradeLogs([...simulatorRef.current.tradeLogs]);
                                const remainingLiveOrEst = livePos ? currentLiveAmount : Math.max(0, (position.amount || 0) - execQty);
                                if (remainingLiveOrEst <= 1e-8 && closeQty >= (position.amount * 0.999999)) {
                                    simulatorRef.current.removePositionLocally(cleanSymbol, position.side);
                                    setBinanceRealPositions(prev => prev.filter(p => !(normalizeSymbol(p.symbol) === cleanSymbol && p.side === position.side)));
                                    setPositions(prev => prev.filter(p => !(normalizeSymbol(p.symbol) === cleanSymbol && p.side === position.side)));
                                    setRawExchangePositions(prev => prev.filter(p => !(normalizeSymbol(p.symbol) === cleanSymbol && p.side === position.side && (p.exchange || 'BINANCE') === posExchange)));
                                } else if (remainingLiveOrEst > 1e-8) {
                                    const residualPos: Position = livePos
                                        ? { ...livePos, exchange: 'BINANCE' as const }
                                        : { ...position, amount: remainingLiveOrEst, isAmputatedToZero: false, isBeingClosed: false };
                                    setRawExchangePositions(prev => [
                                        ...prev.filter(p => !(normalizeSymbol(p.symbol) === cleanSymbol && p.side === position.side && (p.exchange || 'BINANCE') === posExchange)),
                                        residualPos
                                    ]);
                                }
                            }
                            if (orderFills.length > 0) {
                                simulatorRef.current.reconcileRealTradesFromBinance(orderFills);
                            }
                            simulatorRef.current.emitUpdate(true);
                        }
                        if (typeof (window as any).triggerApiSync === "function") {
                            (window as any).triggerApiSync(true, cleanSymbol);
                        }
                    }
                } catch (reconErr: any) {
                    console.warn("[Timeout Reconciliation Error]:", reconErr);
                }
            }

            if (!reconciled) {
                if (simulatorRef.current) {
                    simulatorRef.current.addLog("DANGER", `🚨 [平仓响应异常] 自动平仓网络异常或未收到响应: ${e.message || e}`);
                    simulatorRef.current.emitUpdate(true);
                }
                audioService.speak("警报，平仓网络异常，未收到回复指令，请立即手动核对仓位", true);
            }
        } finally {
            // ⚡【一键清仓级极速释放】立即清理在途锁，杜绝无意义的2秒睡眠等待
            pendingClosesRef.current.delete(lockKey);
            if (simulatorRef.current && customQty !== undefined && ratio !== undefined) {
                simulatorRef.current.clearInFlightAmputation(cleanSymbol, position.side);
            }
        }
        return isSuccess;
    }, []);

    const handleAutoOpenRefill = useCallback(async (position: Position, qty: number, reason: string, isManual = false) => {
        const cleanSymbol = normalizeSymbol(position.symbol);
        const refillLockKey = `${cleanSymbol}_${position.side}`;
        const isManualOp = isManual || reason.includes('手动');
        const isRescueRefill = isManualOp || reason.includes('断臂') || reason.includes('求生');
        const now = Date.now();
        const lastRefillTime = inFlightRefillRef.current.get(refillLockKey) || 0;
        const cooldownThreshold = isManualOp ? 3000 : 15000;
        if (!isManualOp && now - lastRefillTime < cooldownThreshold) {
            console.warn(`[Auto Refill Intercepted] 🛡️ 补仓防抖拦截: ${cleanSymbol} ${position.side} (${now - lastRefillTime}ms)`);
            return;
        }
        inFlightRefillRef.current.set(refillLockKey, now);

        const posExchange: 'BINANCE' | 'OKX' = position.exchange || settingsRef.current.system.activeExchange || 'BINANCE';
        const isOkxSimulated = !!settingsRef.current.system.okxSimulated;
        const apiKey = posExchange === 'OKX' ? settingsRef.current.system.okxApiKey : settingsRef.current.system.binanceApiKey;
        const apiSecret = posExchange === 'OKX' ? settingsRef.current.system.okxApiSecret : settingsRef.current.system.binanceApiSecret;
        const okxPassphrase = settingsRef.current.system.okxPassphrase;
        if (!apiKey || !apiSecret || (posExchange === 'OKX' && !okxPassphrase)) {
            console.error(`[Auto Refill] ${posExchange} API keys not configured`);
            return;
        }

        // 🛡️ [Hedge State & 1-Cut-1-Refill Hard Lock for Real Refill]
        if (simulatorRef.current) {
            const activePositions = simulatorRef.current.getPositions();
            const liveSelfPos = activePositions.find(p =>
                normalizeSymbol(p.symbol) === cleanSymbol &&
                p.side === position.side
            );
            const oppositePos = activePositions.find(p => 
                normalizeSymbol(p.symbol) === cleanSymbol && 
                p.side !== position.side && 
                p.amount > 0
            );

            const totalAmpCount = Math.max(
                position.amputationCount || 0,
                liveSelfPos?.amputationCount || 0,
                oppositePos?.amputationCount || 0
            );
            const totalRefillCount = Math.max(
                position.refillCount || 0,
                liveSelfPos?.refillCount || 0,
                oppositePos?.refillCount || 0
            );

            if (!isManualOp && totalAmpCount > 0 && totalRefillCount >= totalAmpCount) {
                position.isAmputated = false;
                position.amputatedAmount = 0;
                if (liveSelfPos) {
                    liveSelfPos.isAmputated = false;
                    liveSelfPos.amputatedAmount = 0;
                    delete liveSelfPos.amputationEntryPrice;
                }
                simulatorRef.current.syncPositionsToStorage(false);
                console.warn(`[Auto Refill Intercepted] 🛡️ 一砍一补实盘门禁拦截: ${cleanSymbol} ${position.side} 补仓次数(${totalRefillCount})已达到砍仓次数(${totalAmpCount})，已清零待补标记并持久化落盘！`);
                return;
            }

            if (!isManualOp && isRescueRefill) {
                const selfAmputatedAmt = Math.max(position.amputatedAmount || 0, liveSelfPos?.amputatedAmount || 0);
                if ((!position.isAmputated && !liveSelfPos?.isAmputated) || selfAmputatedAmt <= 0) {
                    console.warn(`[Auto Refill Intercepted] 🛡️ 实盘断臂补仓拦截: ${cleanSymbol} ${position.side} 当前未处于被砍待补状态`);
                    return;
                }
            }

            if (!isRescueRefill) {
                if (oppositePos && Math.abs(position.amount - oppositePos.amount) <= Math.max(position.amount, oppositePos.amount) * 0.05) {
                    simulatorRef.current.addLog("WARNING", `🛡️ [有效对冲禁补] ${cleanSymbol} 原仓位与对冲仓位数量一致(${position.amount.toFixed(4)})处于有效对冲状态，安全铁律拦截，绝对严禁补仓！`);
                    return;
                }

                if (oppositePos) {
                    simulatorRef.current.addLog("WARNING", `🛡️ [对冲实盘补仓拦截] ${cleanSymbol} 处于双向持仓对冲状态，安全锁已激活，拒绝发送补仓指令。`);
                    return;
                }
            }
        }

        // 🔒【绝对零虚假铁律】补仓指令发送阶段仅记录正在向币安发送请求，严禁提前修改持仓！
        if (simulatorRef.current) {
            const refillPrice = position.markPrice || position.entryPrice || 0;
            const refillUsdt = (qty * refillPrice).toFixed(2);
            simulatorRef.current.addLog("INFO", `⚡ [${isManualOp ? '手动' : '自动'}补仓触发] ${isManualOp ? '【手动操作】' : '【自动策略信号】'}|【策略加仓补位】|【原主仓位】| 币种: ${formatCoin(cleanSymbol)} | 方向: ${position.side === 'LONG' ? '买入做多 (LONG)' : '卖出做空 (SHORT)'} | 委托数量: ${qty.toFixed(4)} | 委托金额: ${refillUsdt} USDT | 触发原因: ${reason}`);
        }

        const clientOrderId = `REF_${cleanSymbol}_${position.side}_${Date.now()}`.slice(0, 36);
        let cleanupTradeListener: (() => void) | null = null;
        let refillBackoffMs = 15000;

        try {
            const fetchPromise = (posExchange === 'OKX'
                ? fetch("/api/okx/order", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        apiKey,
                        apiSecret,
                        passphrase: okxPassphrase,
                        isSimulated: isOkxSimulated,
                        symbol: cleanSymbol,
                        side: position.side,
                        action: "OPEN",
                        quantity: qty,
                        amountUsdt: qty * (position.markPrice || position.entryPrice || 0),
                        leverage: position.leverage || 20
                    })
                })
                : fetch("/api/binance/order", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        apiKey,
                        apiSecret,
                        symbol: cleanSymbol,
                        side: position.side,
                        action: "OPEN",
                        quantity: qty,
                        amountUsdt: qty * (position.markPrice || position.entryPrice || 0),
                        isRefill: true,
                        allowExisting: true,
                        isManual: isManualOp,
                        reason: isManualOp ? '交易员手动回踩补仓' : '策略自动加仓补位',
                        clientOrderId
                    })
                })
            ).then(async res => {
                const ok = res.ok;
                const json = await res.json().catch(() => null);
                return { isFromWs: false, ok, data: json };
            }).catch(err => ({ isFromWs: false, ok: false, data: null, error: err }));

            // ⚡ 双通道毫秒级竞速确认：只要 WebSocket 监听到成交 (通常仅需 20~50ms)，立即抢先完成补仓确认！
            const wsFastTrackPromise = posExchange === 'BINANCE'
                ? new Promise<any>((resolve) => {
                    const onTrade = (e: Event) => {
                        const trade = (e as CustomEvent).detail;
                        if (!trade || normalizeSymbol(trade.symbol) !== cleanSymbol) return;
                        const isMatchClientOrder = trade.clientOrderId && trade.clientOrderId === clientOrderId;
                        const targetSide = position.side === 'LONG' ? 'BUY' : 'SELL';
                        const isMatchSide = (trade.side === targetSide) || (trade.positionSide === position.side && trade.side === targetSide);
                        const isFill = trade.orderStatus === "FILLED" || trade.executionType === "TRADE" || (trade.lastFilledQty && trade.lastFilledQty > 0);
                        if ((isMatchClientOrder || isMatchSide) && isFill) {
                            resolve({
                                isFromWs: true,
                                ok: true,
                                data: {
                                    success: true,
                                    orderId: trade.orderId,
                                    price: trade.lastFilledPrice || trade.avgPrice,
                                    qty: trade.cumFilledQty || trade.lastFilledQty || qty,
                                    isFromWs: true,
                                    tradeData: trade
                                }
                            });
                        }
                    };
                    window.addEventListener("BINANCE_TRADE_CONFIRMED", onTrade);
                    cleanupTradeListener = () => window.removeEventListener("BINANCE_TRADE_CONFIRMED", onTrade);
                })
                : new Promise<any>(() => {});

            const timeoutPromise = new Promise<{ isFromWs: false, ok: false, data: null, error: any }>((_, reject) =>
                setTimeout(() => reject(new Error("Timeout")), 6000)
            );

            // Race fetch, WS fast-track, and 6000ms timeout
            let raceResult: any = null;
            try {
                raceResult = await Promise.race([fetchPromise, wsFastTrackPromise, timeoutPromise]);
            } catch (err) {
                raceResult = { isFromWs: false, ok: false, data: null, error: err };
            }
            if (cleanupTradeListener) cleanupTradeListener();

            const resData = raceResult?.data || {};
            let isRefillConfirmed = raceResult?.ok && resData?.success && resData?.orderId && resData?.orderId !== "EXISTING_POSITION_INTERCEPTED";

            const errStr = String(resData?.error || raceResult?.error?.message || "");
            const isRateLimitedRefill = Boolean(
                resData?.rateLimited ||
                resData?.code === -1003 ||
                resData?.code === -1015 ||
                errStr.includes("-1003") ||
                errStr.includes("rate-limited") ||
                errStr.includes("限频") ||
                errStr.includes("418")
            );
            if (isRateLimitedRefill) {
                refillBackoffMs = 60000;
            }

            // 🛡️【方案1+方案2：超时/未获确认启动主动精准探针反查】
            // ⚠️ 关键护栏：若明确是因为 -1003 IP 限频被拒，严禁启动反查探针与全量对账，杜绝在限频期间连环发包轰炸！
            let reconData: any = resData;
            let execRefillQty = Number(resData?.qty || qty || 0);
            let execRefillPrice = Number(resData?.price || position.markPrice || position.entryPrice || 0);
            let execOrderId = resData?.orderId;

            if (!isRefillConfirmed && !isRateLimitedRefill && posExchange === 'BINANCE') {
                if (simulatorRef.current) {
                    simulatorRef.current.addLog("WARNING", `⚠️ [补仓探针启动] 正在向币安反查订单(${clientOrderId})与实盘持仓以确认补仓状态: ${cleanSymbol}...`);
                }

                // 探针途径 1: 按 clientOrderId 精准反查币安订单状态
                try {
                    const queryResp = await fetch("/api/binance/query-order", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ apiKey, apiSecret, symbol: cleanSymbol, origClientOrderId: clientOrderId })
                    }).then(r => r.json()).catch(() => null);

                    if (queryResp && queryResp.success && queryResp.order && queryResp.order.status === "FILLED") {
                        isRefillConfirmed = true;
                        execOrderId = queryResp.order.orderId;
                        execRefillQty = parseFloat(queryResp.order.executedQty || qty);
                        execRefillPrice = parseFloat(queryResp.order.avgPrice || position.markPrice || position.entryPrice);
                        reconData = queryResp.order;
                        if (simulatorRef.current) {
                            simulatorRef.current.addLog("SUCCESS", `⚡ [订单精准反查证实] 币安官方证实补仓订单已完全成交 (ID: ${execOrderId}, 数量: ${execRefillQty})！`);
                        }
                    }
                } catch (qErr) {}

                // 探针途径 2: 若订单查询未果，查询单币实盘持仓是否已增加或恢复平衡
                if (!isRefillConfirmed) {
                    try {
                        const balResp = await fetch("/api/binance/symbol-position", {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ apiKey, apiSecret, symbol: cleanSymbol })
                        }).then(r => r.json()).catch(() => null);

                        if (balResp && balResp.success && Array.isArray(balResp.positions)) {
                            const liveSidePos = balResp.positions.find((p: any) => p.side === position.side);
                            const currentLiveAmt = liveSidePos ? parseFloat(liveSidePos.amount || '0') : 0;
                            const opposingSidePos = balResp.positions.find((p: any) => p.side !== position.side);
                            const opposingLiveAmt = opposingSidePos ? parseFloat(opposingSidePos.amount || '0') : 0;
                            const isBalanced = opposingLiveAmt > 0 && Math.abs(currentLiveAmt - opposingLiveAmt) <= Math.max(currentLiveAmt, opposingLiveAmt) * 0.05;
                            const amountIncreased = (currentLiveAmt - position.amount) >= (qty * 0.7);

                            if (isBalanced || amountIncreased) {
                                isRefillConfirmed = true;
                                execRefillQty = qty;
                                execRefillPrice = position.markPrice || position.entryPrice || 0;
                                if (simulatorRef.current) {
                                    simulatorRef.current.addLog("SUCCESS", `⚡ [实盘持仓对账证实] 币安实盘持仓已增加至 ${currentLiveAmt}，权威证实补仓已成功！`);
                                }
                            }
                        }
                    } catch (bErr) {}
                }
            }

            if (isRefillConfirmed) {
                refillBackoffMs = 15000;
                if (simulatorRef.current) {
                    if (execOrderId) {
                        simulatorRef.current.registerExecutedOrderId(execOrderId);
                    }
                    const finalRefillUsdt = (execRefillQty * execRefillPrice).toFixed(2);
                    simulatorRef.current.addLog("SUCCESS", `⚡ [币安实盘确认] 【自动策略信号】|【策略加仓补位】|【原主仓位】| 币种: ${formatCoin(cleanSymbol)} | 方向: ${position.side === 'LONG' ? '买入做多 (LONG)' : '卖出做空 (SHORT)'} | 成交均价: ${execRefillPrice} USDT | 补仓数量: ${execRefillQty.toFixed(4)} | 补仓金额: ${finalRefillUsdt} USDT | 币安订单号: ${execOrderId || clientOrderId}${raceResult?.isFromWs ? ' (WebSocket极速直通)' : ''}`);
                    if (reconData?.trades && Array.isArray(reconData.trades) && reconData.trades.length > 0) {
                        simulatorRef.current.reconcileRealTradesFromBinance(reconData.trades);
                    } else if (reconData?.latestTrade) {
                        simulatorRef.current.reconcileRealTradesFromBinance([reconData.latestTrade]);
                    }
                    simulatorRef.current.handleRealRefillSuccess(position.symbol, position.side, execRefillQty, reason);
                    const updatedSimPositions = simulatorRef.current.getPositions();
                    setPositions(updatedSimPositions);
                }
                
                const cleanSym = position.symbol.replace('USDT', '');
                audioService.speak(`${cleanSym}已自动补仓`, true);

                if (posExchange === 'OKX') {
                    if (typeof (window as any).triggerOkxSync === "function") {
                        (window as any).triggerOkxSync(false);
                    }
                } else if (typeof (window as any).triggerApiSync === "function") {
                    (window as any).triggerApiSync(false, cleanSymbol);
                }
            } else {
                const errMsg = resData.error || (resData.orderId === "EXISTING_POSITION_INTERCEPTED" ? "币安持仓拦截" : "未获交易所成交确认");
                if (isRateLimitedRefill) {
                    if (simulatorRef.current) {
                        simulatorRef.current.addLog("DANGER", `🚨 [币安实盘限频退避] ${cleanSymbol} 自动补仓触发币安 IP 频率限制 (-1003)，已暂停该币补仓与反查探针 60 秒！`);
                    }
                } else {
                    if (simulatorRef.current) {
                        simulatorRef.current.addLog("DANGER", `⚡ [${posExchange === 'OKX' ? '欧易' : '币安'}] 自动补位未获确认: ${errMsg}，将在冷却后对账同步...`);
                    }
                    if (posExchange === 'OKX') {
                        if (typeof (window as any).triggerOkxSync === "function") (window as any).triggerOkxSync(false);
                    } else if (typeof (window as any).triggerApiSync === "function") {
                        (window as any).triggerApiSync(false, cleanSymbol);
                    }
                }
                audioService.speak("自动补仓未获确认");
            }
        } catch (e: any) {
            if (simulatorRef.current) {
                simulatorRef.current.addLog("DANGER", `⚡ [${posExchange === 'OKX' ? '欧易' : '币安'}] 自动补位网络异常: ${e.message || e}`);
            }
        } finally {
            if (cleanupTradeListener) cleanupTradeListener();
            // 🔒 保留并延长冷却时间戳（普通 15s，限频 60s），严禁直接 delete 导致下一秒立即重发！
            inFlightRefillRef.current.set(refillLockKey, Date.now() + Math.max(0, refillBackoffMs - 15000));
            if (simulatorRef.current) {
                simulatorRef.current.releaseInFlightRefill(position.symbol, position.side, refillBackoffMs);
            }
        }
    }, []);

    const handleAutoReopen = useCallback(async (symbol: string, side: PositionSide, amountUsdt: number, reason: string, extraProps?: Partial<Position>) => {
        const cleanSymbol = normalizeSymbol(symbol);
        const posExchange: 'BINANCE' | 'OKX' = extraProps?.exchange || settingsRef.current.system.activeExchange || 'BINANCE';
        const apiKey = posExchange === 'OKX' ? settingsRef.current.system.okxApiKey : settingsRef.current.system.binanceApiKey;
        const apiSecret = posExchange === 'OKX' ? settingsRef.current.system.okxApiSecret : settingsRef.current.system.binanceApiSecret;
        const okxPassphrase = settingsRef.current.system.okxPassphrase;
        if (!apiKey || !apiSecret || (posExchange === 'OKX' && !okxPassphrase)) {
            console.error(`[Auto Reopen] ${posExchange} API keys not configured`);
            return;
        }

        // ⚡【平仓同时秒级同步复开】彻底移除轮询卡顿等待，平仓触发的瞬间同步毫秒级提交复开订单！
        if (simulatorRef.current) {
            simulatorRef.current.addLog("INFO", `⚡ [自动复开极速触发] 平仓已发出，正在向${posExchange === 'OKX' ? '欧易' : '币安'}无缝提交开仓指令以完全复开原仓位: ${cleanSymbol} ${side} | 原始金额: ${amountUsdt.toFixed(2)} USDT | 原因: ${reason}`);
        }

        // 🔒 [开仓参考价准确抓取] 优先使用平仓价或最新实时推送价作为基准，彻底消除开仓价显示 0.00000000 问题
        const regPrice = priceRegistry.getPrice(cleanSymbol) || 0;
        const refPrice = (extraProps?.entryPrice && extraProps.entryPrice > 0)
            ? extraProps.entryPrice
            : (realPrices[cleanSymbol] || priceBufferRef.current[cleanSymbol] || regPrice || 0);

        try {
            await handleOpenPosition(cleanSymbol, side, amountUsdt, refPrice, '1m', undefined, undefined, {
                ...extraProps,
                exchange: posExchange,
                targetExchange: posExchange,
                isReopened: true,
                entryPrice: refPrice > 0 ? refPrice : (regPrice > 0 ? regPrice : undefined)
            });
        } catch (e: any) {
            if (simulatorRef.current) {
                simulatorRef.current.addLog("DANGER", `🚨 [自动复开异常] 发送开仓指令失败: ${e.message || e}`);
            }
        }
    }, [handleOpenPosition, realPrices]);

    // 7 节点阶梯防爆实盘专属执行通道（绕过旧版单次对冲/一砍一补锁，严守凭证检查、超时与成交确认后再推进状态机）
    const handleRealStaircaseOrder = useCallback(async (req: StaircaseLiveOrderRequest): Promise<StaircaseLiveOrderResult> => {
        const cleanSymbol = normalizeSymbol(req.symbol);
        const posExchange: 'BINANCE' | 'OKX' = req.exchange === 'OKX' ? 'OKX' : 'BINANCE';
        const isOkxSimulated = !!settingsRef.current.system.okxSimulated;
        const apiKey = posExchange === 'OKX' ? settingsRef.current.system.okxApiKey : settingsRef.current.system.binanceApiKey;
        const apiSecret = posExchange === 'OKX' ? settingsRef.current.system.okxApiSecret : settingsRef.current.system.binanceApiSecret;
        const okxPassphrase = settingsRef.current.system.okxPassphrase;

        if (!apiKey || !apiSecret || (posExchange === 'OKX' && !okxPassphrase)) {
            return {
                success: false,
                filledQty: 0,
                avgPrice: 0,
                filledAmountU: 0,
                error: `${posExchange} API 密钥未配置`,
            };
        }

        const isOpen = req.action === 'OPEN';
        const isHedgeOrder = req.purpose === 'OPEN_HEDGE';
        const isCutOrder = req.purpose === 'CUT_A';
        const isRefillOrBOrder = req.purpose === 'OPEN_B' || req.purpose === 'ADD_B' || req.purpose === 'RESTORE_A';
        const isReopenOrder = req.purpose === 'REOPEN_A';
        const refPrice = priceRegistry.getPrice(cleanSymbol) || realPrices[cleanSymbol] || 0;
        const stairCidPrefix = isOpen ? 'STR_' : isCutOrder ? 'AMP_S_' : 'CLS_S_';
        const stairClientOrderId = `${stairCidPrefix}${cleanSymbol.slice(0, 8)}_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 6)}`.slice(0, 36);

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 25000);
        try {
            const resp = posExchange === 'OKX'
                ? await fetch('/api/okx/order', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    signal: controller.signal,
                    body: JSON.stringify({
                        apiKey,
                        apiSecret,
                        passphrase: okxPassphrase,
                        isSimulated: isOkxSimulated,
                        symbol: cleanSymbol,
                        side: req.side,
                        action: req.action,
                        quantity: req.quantity,
                        amountUsdt: req.amountUsdt,
                        leverage: Math.max(1, Math.floor(req.leverage || 20)),
                    }),
                })
                : await fetch('/api/binance/order', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    signal: controller.signal,
                    body: JSON.stringify({
                        apiKey,
                        apiSecret,
                        symbol: cleanSymbol,
                        side: req.side,
                        action: req.action,
                        quantity: req.quantity,
                        amountUsdt: req.amountUsdt,
                        leverage: Math.max(1, Math.floor(req.leverage || 20)),
                        clientOrderId: stairClientOrderId,
                        isStaircaseOrder: true,
                        isHedge: isHedgeOrder,
                        isAmputation: isCutOrder,
                        isRefill: isRefillOrBOrder,
                        isReopened: isReopenOrder,
                        allowExisting: isOpen && (isHedgeOrder || isRefillOrBOrder || isReopenOrder),
                        isManual: false,
                        reason: req.reason,
                        price: refPrice > 0 ? refPrice : undefined,
                    }),
                });

            const resData = await resp.json().catch(() => ({}));
            if (resp.ok && resData?.success) {
                const rawExecQty = Number(resData.executedQty ?? resData.qty ?? 0);
                const rawFilledConfirmed = resData.filledConfirmed !== undefined
                    ? Boolean(resData.filledConfirmed)
                    : rawExecQty > 0;
                if (!rawFilledConfirmed || !(rawExecQty > 0)) {
                    const fallbackPrice = Number(resData.avgPrice || resData.price || refPrice || 0);
                    return {
                        success: false,
                        filledQty: 0,
                        avgPrice: fallbackPrice,
                        filledAmountU: 0,
                        orderId: resData.orderId ? String(resData.orderId) : undefined,
                        filledConfirmed: false,
                        unconfirmedFill: Boolean(resData.unconfirmedFill ?? true),
                        error: String(resData?.error || '交易所尚未确认实际成交数量，拒绝记入满额账本'),
                    };
                }

                const filledQty = rawExecQty;
                const avgPrice = Number(resData.avgPrice || resData.price || refPrice || 0);
                const filledAmountU =
                    Number(resData.cumQuote) > 0
                        ? Number(resData.cumQuote)
                        : filledQty > 0 && avgPrice > 0
                            ? filledQty * avgPrice
                            : Number(req.amountUsdt || 0);
                const orderIdStr = resData.orderId ? String(resData.orderId) : undefined;
                if (orderIdStr && simulatorRef.current) {
                    simulatorRef.current.registerExecutedOrderId(orderIdStr);
                }
                const deferredTimers = (window as any).__staircaseDeferredSyncTimers || ((window as any).__staircaseDeferredSyncTimers = new Map<string, ReturnType<typeof setTimeout>>());
                const prevTimer = deferredTimers.get(cleanSymbol);
                if (prevTimer) {
                    clearTimeout(prevTimer);
                    deferredTimers.delete(cleanSymbol);
                }
                const fireSyncNow = () => {
                    if (posExchange === 'OKX') {
                        if (typeof (window as any).triggerOkxSync === 'function') {
                            void (window as any).triggerOkxSync(false);
                        }
                    } else if (typeof (window as any).triggerApiSync === 'function') {
                        void (window as any).triggerApiSync(false, cleanSymbol, false, orderIdStr);
                    }
                };
                if (req.deferSync) {
                    const fallbackTimer = setTimeout(() => {
                        deferredTimers.delete(cleanSymbol);
                        fireSyncNow();
                    }, 3500);
                    deferredTimers.set(cleanSymbol, fallbackTimer);
                } else {
                    fireSyncNow();
                }
                return {
                    success: true,
                    filledQty,
                    avgPrice,
                    filledAmountU: Math.round(filledAmountU * 100) / 100,
                    orderId: orderIdStr,
                    filledConfirmed: true,
                    isPartialFill: Boolean(resData.isPartialFill),
                    adjustedByMinNotional: Boolean(resData.adjustedByMinNotional),
                    minNotional: typeof resData.minNotional === 'number' ? resData.minNotional : undefined,
                };
            }
            return {
                success: false,
                filledQty: 0,
                avgPrice: 0,
                filledAmountU: 0,
                error: String(resData?.error || `HTTP ${resp.status}`),
            };
        } catch (err: unknown) {
            const isAbort = err instanceof Error && err.name === 'AbortError';
            return {
                success: false,
                filledQty: 0,
                avgPrice: 0,
                filledAmountU: 0,
                error: isAbort ? '实盘下单请求超时 (25s)' : err instanceof Error ? err.message : String(err),
            };
        } finally {
            clearTimeout(timeoutId);
        }
    }, [realPrices]);

    const handleStaircaseStateSynced = useCallback((symbol: string, state: HedgeCycleState) => {
        void fetch('/api/staircase/live-state', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                symbol,
                state,
            }),
        }).catch(() => {});
    }, []);

    // Keep execution refs up to date on every render cycle to avoid stale closures
    onRealHedgeRef.current = handleAutoHedge;
    onRealCloseRef.current = handleAutoClose;
    onRealOpenRef.current = handleAutoOpenRefill;
    onRealReopenRef.current = handleAutoReopen;
    onRealStaircaseOrderRef.current = handleRealStaircaseOrder;
    onStaircaseStateSyncedRef.current = handleStaircaseStateSynced;

    // @LOCKED: Manually closed state logic
const [manuallyClosedSymbols, setManuallyClosedSymbols] = useState<Set<string>>(new Set());

    const handleClosePosition = useCallback(async (symbol: string, side: PositionSide, targetExchange?: 'BINANCE' | 'OKX') => {
        const cleanSymbol = normalizeSymbol(symbol);
        const lockKey = `${cleanSymbol}_${side}`;
        const now = Date.now();

        // Get position to close to find exact quantity & exchange from latest synced state or active UI positions
        const posToClose =
            combinedPositions.find(p => normalizeSymbol(p.symbol) === cleanSymbol && p.side === side && (!targetExchange || (p.exchange || 'BINANCE') === targetExchange)) ||
            binanceRealPositions.find(p => normalizeSymbol(p.symbol) === cleanSymbol && p.side === side && (!targetExchange || (p.exchange || 'BINANCE') === targetExchange)) ||
            simulatorRef.current?.getPositions().find(p => normalizeSymbol(p.symbol) === cleanSymbol && p.side === side && (!targetExchange || (p.exchange || 'BINANCE') === targetExchange));

        const resolvedExchange: 'BINANCE' | 'OKX' = targetExchange || posToClose?.exchange || settingsRef.current.system.activeExchange || 'BINANCE';
        const isReal = settingsRef.current.system.realTrading;
        const isOkxSimulated = !!settingsRef.current.system.okxSimulated;
        const isOkxRoute = resolvedExchange === 'OKX' && (isReal || isOkxSimulated);
        const isBinanceRoute = resolvedExchange === 'BINANCE' && isReal;

        const hasRemainingSameSymbol = positionsRef.current.some(
            p =>
                normalizeSymbol(p.symbol) === cleanSymbol &&
                !(p.side === side && (p.exchange || 'BINANCE') === resolvedExchange) &&
                (p.amount || 0) > 0.0001 &&
                !p.isBeingClosed
        );

        if (isOkxRoute || isBinanceRoute) {
            const apiKey = isOkxRoute ? settingsRef.current.system.okxApiKey : settingsRef.current.system.binanceApiKey;
            const apiSecret = isOkxRoute ? settingsRef.current.system.okxApiSecret : settingsRef.current.system.binanceApiSecret;
            const okxPassphrase = settingsRef.current.system.okxPassphrase;
            if (!apiKey || !apiSecret || (isOkxRoute && !okxPassphrase)) {
                alert(`错误: ${isOkxRoute ? '欧易 (OKX)' : '币安'}交易已激活，但未配置完整 API 密钥${isOkxRoute ? '与 Passphrase' : ''}！`);
                if (simulatorRef.current) {
                    simulatorRef.current.addLog("DANGER", `手动平仓失败: 未配置 ${resolvedExchange} API 密钥`);
                }
                return;
            }

            if (!posToClose) {
                alert("错误: 未在当前持仓中找到该仓位！");
                return;
            }

            recentlyClosedPositionsRef.current.set(lockKey, now);
            pendingClosesRef.current.add(lockKey);

            if (!hasRemainingSameSymbol) {
                setManuallyClosedSymbols(prev => new Set(prev).add(cleanSymbol));
                setTimeout(() => setManuallyClosedSymbols(prev => {
                    const next = new Set(prev);
                    next.delete(cleanSymbol);
                    return next;
                }), 15000);
            }

            const isHedge = !!posToClose.isHedge || !!posToClose.mainPositionId;
            const posTag = isHedge ? '【防爆对冲仓位】' : '【原主仓位】';
            const actLabel = isHedge ? '【防爆对冲减仓/平仓】' : '【市价平仓】';
            const exDisplayName = isOkxRoute ? (isOkxSimulated ? '欧易模拟盘' : '欧易实盘') : '币安实盘';

            // ⚡【一键清仓级极速响应】立即进行前端与本地内存毫秒级物理预清空，并同步落盘，UI零卡顿零延迟！
            setBinanceRealPositions(prev => prev.filter(p => !(normalizeSymbol(p.symbol) === cleanSymbol && p.side === side && (p.exchange || 'BINANCE') === resolvedExchange)));
            const remainingRealPositions = positionsRef.current.filter(p => !(normalizeSymbol(p.symbol) === cleanSymbol && p.side === side && (p.exchange || 'BINANCE') === resolvedExchange));
            positionsRef.current = remainingRealPositions;
            setPositions(remainingRealPositions);
            saveState(isReal ? 'SAVIOR_POSITIONS_LIVE' : 'SAVIOR_POSITIONS_SIM', remainingRealPositions);
            saveState('SAVIOR_POSITIONS', remainingRealPositions);
            if (remainingRealPositions.length === 0) {
                try {
                    localStorage.setItem('SAVIOR_POSITIONS_SIM', '[]');
                    localStorage.setItem('SAVIOR_LAST_BATCH_CLOSE_TS', String(Date.now()));
                } catch (_) {}
            }
            fetch('/api/daemon/save-state', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    key: 'positions',
                    data: remainingRealPositions,
                    clearedAt: remainingRealPositions.length === 0 ? Date.now() : undefined
                })
            }).catch(() => {});
            try {
                window.dispatchEvent(new CustomEvent('SAVIOR_POSITIONS_CLEARED', { detail: { symbols: [cleanSymbol], reasonType: 'NORMAL' } }));
            } catch (_) {}

            if (simulatorRef.current) {
                simulatorRef.current.registerInFlightClosing(cleanSymbol, side, posToClose.amount);
                simulatorRef.current.removePositionLocally(cleanSymbol, side);
                const closePrice = posToClose.markPrice || posToClose.entryPrice || 0;
                const closeUsdt = (posToClose.amount * closePrice).toFixed(2);
                simulatorRef.current.addLog("INFO", `⚡ [${exDisplayName}平仓直通] 【手动操作】|${actLabel}|${posTag}| 币种: ${formatCoin(cleanSymbol)} | 方向: ${side === 'LONG' ? '卖出平多 (平多)' : '买入平空 (平空)'} | 数量: ${posToClose.amount.toFixed(4)} (约 ${closeUsdt} USDT)`);
            }

            audioService.speak("平仓指令已发送");

            try {
                const fetchPromise = isOkxRoute
                    ? fetch("/api/okx/order", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            apiKey,
                            apiSecret,
                            passphrase: okxPassphrase,
                            isSimulated: isOkxSimulated,
                            symbol: cleanSymbol,
                            side: side,
                            action: "CLOSE",
                            quantity: posToClose.amount
                        })
                    })
                    : fetch("/api/binance/order", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            apiKey,
                            apiSecret,
                            symbol: cleanSymbol,
                            side: side,
                            action: "CLOSE",
                            quantity: posToClose.amount,
                            isManual: true,
                            isHedge,
                            reason: `用户手动市价平仓 (${isHedge ? '平对冲仓' : '平原主仓'})`
                        })
                    });

                // ⚡ 双通道毫秒级竞速确认：只要 WebSocket 监听到成交 (通常仅需 20~50ms)，立即抢先完成平仓确认！
                let cleanupTradeListener: (() => void) | null = null;
                const wsFastTrackPromise = isBinanceRoute
                    ? new Promise<any>((resolve) => {
                        const onTrade = (e: Event) => {
                            const trade = (e as CustomEvent).detail;
                            if (!trade || normalizeSymbol(trade.symbol) !== cleanSymbol) return;
                            const isClose = trade.action === "CLOSE" || trade.reduceOnly || trade.closePosition || (trade.realizedPnl !== 0) || (trade.orderStatus === "FILLED");
                            if (isClose) {
                                resolve({
                                    success: true,
                                    orderId: trade.orderId,
                                    isFromWs: true,
                                    tradeData: trade
                                });
                            }
                        };
                        window.addEventListener("BINANCE_TRADE_CONFIRMED", onTrade);
                        cleanupTradeListener = () => window.removeEventListener("BINANCE_TRADE_CONFIRMED", onTrade);
                    })
                    : new Promise<any>(() => {});

                const fetchWrapPromise = fetchPromise.then(async res => {
                    const ok = res.ok;
                    const json = await res.json().catch(() => null);
                    return { ok, success: ok && json?.success, resData: json, isFromHttp: true };
                }).catch(err => ({ ok: false, success: false, error: err.message || err }));

                const timeoutPromise = new Promise<any>(resolve =>
                    setTimeout(() => resolve({ isTimeout: true, error: `${exDisplayName}平仓网络响应超时 (25秒)，请检查网络连接或持仓状态` }), 25000)
                );

                const winner = await Promise.race([
                    wsFastTrackPromise,
                    fetchWrapPromise,
                    timeoutPromise
                ]);

                if (cleanupTradeListener) cleanupTradeListener();

                if (winner && winner.success) {
                    pendingClosesRef.current.delete(lockKey);
                    pendingClosesRef.current.delete(cleanSymbol);
                    simulatorRef.current?.clearInFlightClosing(cleanSymbol, side);
                    const finalOrderId = winner.orderId || winner.resData?.orderId || "";
                    if (simulatorRef.current) {
                        if (finalOrderId) {
                            simulatorRef.current.registerExecutedOrderId(finalOrderId);
                        }
                        const channelTag = winner.isFromWs ? "⚡ [极速流通道]" : `⚡ [${exDisplayName}直通]`;
                        const closePrice = (winner.tradeData?.price || winner.resData?.price) || posToClose.markPrice || posToClose.entryPrice || 0;
                        const closeUsdt = (posToClose.amount * closePrice).toFixed(2);

                        let calcPnl = (winner.tradeData?.realizedPnl !== undefined && winner.tradeData.realizedPnl !== 0)
                            ? winner.tradeData.realizedPnl
                            : ((winner.resData?.realizedPnl !== undefined && winner.resData.realizedPnl !== 0)
                                ? winner.resData.realizedPnl
                                : (posToClose.unrealizedPnL || 0));

                        if (calcPnl === 0 && posToClose.entryPrice > 0 && closePrice > 0) {
                            if (side === PositionSide.LONG) {
                                calcPnl = (closePrice - posToClose.entryPrice) * posToClose.amount;
                            } else {
                                calcPnl = (posToClose.entryPrice - closePrice) * posToClose.amount;
                            }
                        }

                        const pnlFormatted = calcPnl >= 0 ? `+${calcPnl.toFixed(4)}` : `${calcPnl.toFixed(4)}`;
                        simulatorRef.current.addLog("SUCCESS", `${channelTag} 【手动操作】|${actLabel}|${posTag}| 币种: ${formatCoin(cleanSymbol)} | 方向: ${side === 'LONG' ? '卖出平多 (平多)' : '买入平空 (平空)'} | 成交均价: ${closePrice} USDT | 成交数量: ${posToClose.amount.toFixed(4)} | 成交金额: ${closeUsdt} USDT | 实际盈亏: ${pnlFormatted} USDT | 订单号: ${finalOrderId}`);
                        
                        const execPayload = {
                            ...(winner.resData || winner.tradeData || {}),
                            price: closePrice,
                            qty: posToClose.amount,
                            realizedPnl: calcPnl
                        };
                        simulatorRef.current.recordRealTradeLog(posToClose, '手动平仓', execPayload);
                        if (winner.resData?.trades && Array.isArray(winner.resData.trades) && winner.resData.trades.length > 0) {
                            simulatorRef.current.reconcileRealTradesFromBinance(winner.resData.trades);
                        } else if (winner.resData?.latestTrade) {
                            simulatorRef.current.reconcileRealTradesFromBinance([winner.resData.latestTrade]);
                        }
                        setTradeLogs([...simulatorRef.current.tradeLogs]);
                        setRawExchangePositions(prev => prev.filter(p => !(normalizeSymbol(p.symbol) === cleanSymbol && p.side === side && (p.exchange || 'BINANCE') === resolvedExchange)));
                    }
                    audioService.speak(isOkxRoute ? "欧易平仓执行成功" : "实盘平仓执行成功");

                    // Sync real-time positions & fast-grab trade records instantly after order placement
                    if (isOkxRoute) {
                        if (typeof (window as any).triggerOkxSync === "function") {
                            (window as any).triggerOkxSync(true);
                        }
                    } else if (typeof (window as any).triggerApiSync === "function") {
                        (window as any).triggerApiSync(true, cleanSymbol, false, finalOrderId || undefined);
                    }
                } else {
                    // 🔓 单笔平仓超时或未获成功确认：立即解除本地墓地锁并回滚显示，随后触发实盘对账同步
                    recentlyClosedPositionsRef.current.delete(lockKey);
                    recentlyClosedPositionsRef.current.delete(cleanSymbol);
                    pendingClosesRef.current.delete(lockKey);
                    pendingClosesRef.current.delete(cleanSymbol);
                    setManuallyClosedSymbols(prev => {
                        if (!prev.has(cleanSymbol)) return prev;
                        const next = new Set(prev);
                        next.delete(cleanSymbol);
                        return next;
                    });
                    if (simulatorRef.current) {
                        simulatorRef.current.unmarkPositionClosed(cleanSymbol, side);
                    }
                    const restoredPos = { ...posToClose, isClosing: false, isBeingClosed: false };
                    const restoredList = [
                        ...positionsRef.current.filter(p => !(normalizeSymbol(p.symbol) === cleanSymbol && p.side === side && (p.exchange || 'BINANCE') === resolvedExchange)),
                        restoredPos
                    ];
                    positionsRef.current = restoredList;
                    setPositions(restoredList);
                    setBinanceRealPositions(restoredList);

                    if (winner && winner.isTimeout) {
                        if (simulatorRef.current) {
                            simulatorRef.current.addLog("DANGER", `⚡ [${exDisplayName}] 平仓网络/超时异常: ${winner.error}，已解除本地平仓锁并启动对账同步...`);
                        }
                        if (isOkxRoute) {
                            if (typeof (window as any).triggerOkxSync === "function") (window as any).triggerOkxSync(true);
                        } else if (typeof (window as any).triggerApiSync === "function") {
                            (window as any).triggerApiSync(true, cleanSymbol);
                        }
                        alert(`${exDisplayName}平仓网络/超时异常:\n${winner.error}`);
                    } else {
                        const errMsg = winner?.resData?.error || winner?.resData?.message || winner?.error || "未知交易所错误";
                        if (simulatorRef.current) {
                            simulatorRef.current.addLog("DANGER", `⚡ [${exDisplayName}] 平仓未获成功确认: ${errMsg}，已在持仓列表回显该仓位`);
                        }
                        if (isOkxRoute) {
                            if (typeof (window as any).triggerOkxSync === "function") (window as any).triggerOkxSync(true);
                        } else if (typeof (window as any).triggerApiSync === "function") {
                            (window as any).triggerApiSync(true, cleanSymbol);
                        }
                        alert(`${exDisplayName}平仓未获成功确认:\n${errMsg}`);
                        audioService.speak("实盘平仓失败");
                    }
                }
            } catch (e: any) {
                recentlyClosedPositionsRef.current.delete(lockKey);
                recentlyClosedPositionsRef.current.delete(cleanSymbol);
                pendingClosesRef.current.delete(lockKey);
                pendingClosesRef.current.delete(cleanSymbol);
                setManuallyClosedSymbols(prev => {
                    if (!prev.has(cleanSymbol)) return prev;
                    const next = new Set(prev);
                    next.delete(cleanSymbol);
                    return next;
                });
                if (simulatorRef.current) {
                    simulatorRef.current.unmarkPositionClosed(cleanSymbol, side);
                    simulatorRef.current.addLog("DANGER", `⚡ [${exDisplayName}] 平仓网络/超时异常: ${e.message || e}，已在持仓列表回显该仓位`);
                }
                const restoredPos = { ...posToClose, isClosing: false, isBeingClosed: false };
                const restoredList = [
                    ...positionsRef.current.filter(p => !(normalizeSymbol(p.symbol) === cleanSymbol && p.side === side && (p.exchange || 'BINANCE') === resolvedExchange)),
                    restoredPos
                ];
                positionsRef.current = restoredList;
                setPositions(restoredList);
                setBinanceRealPositions(restoredList);
                if (isOkxRoute) {
                    if (typeof (window as any).triggerOkxSync === "function") (window as any).triggerOkxSync(true);
                } else if (typeof (window as any).triggerApiSync === "function") {
                    (window as any).triggerApiSync(true, cleanSymbol);
                }
                alert(`${exDisplayName}平仓网络/超时异常:\n${e.message || e}`);
            }
        } else {
            simulatorRef.current?.closePosition(cleanSymbol, side, 'MANUAL');
            pendingClosesRef.current.delete(lockKey);
            pendingClosesRef.current.delete(cleanSymbol);
            simulatorRef.current?.clearInFlightClosing(cleanSymbol, side);
            const remainingSimPositions = (simulatorRef.current ? simulatorRef.current.getPositions() : positionsRef.current)
                .filter(p => !(normalizeSymbol(p.symbol) === cleanSymbol && p.side === side));
            positionsRef.current = remainingSimPositions;
            setPositions(remainingSimPositions);
            saveState('SAVIOR_POSITIONS_SIM', remainingSimPositions);
            saveState('SAVIOR_POSITIONS', remainingSimPositions);
            if (remainingSimPositions.length === 0) {
                try {
                    localStorage.setItem('SAVIOR_POSITIONS_LIVE', '[]');
                    localStorage.setItem('SAVIOR_LAST_BATCH_CLOSE_TS', String(Date.now()));
                } catch (_) {}
            }
            fetch('/api/daemon/save-state', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    key: 'positions',
                    data: remainingSimPositions,
                    clearedAt: remainingSimPositions.length === 0 ? Date.now() : undefined
                })
            }).catch(() => {});
            try {
                window.dispatchEvent(new CustomEvent('SAVIOR_POSITIONS_CLEARED', { detail: { symbols: [cleanSymbol], reasonType: 'NORMAL' } }));
            } catch (_) {}
        }
    }, [combinedPositions, binanceRealPositions]);

    const handleCloseAllForSymbol = useCallback(async (symbol: string) => {
        const cleanSymbol = normalizeSymbol(symbol);
        const targets = positions.filter(p => normalizeSymbol(p.symbol) === cleanSymbol && p.amount > 0);
        if (targets.length === 0) return;
        
        handleLog('WARNING', `⚠️ [一键全平] 正在市价全平 ${symbol} 的所有仓位 (共 ${targets.length} 笔，全并发执行)...`);
        // ⚡【一键清仓级全并发双向秒平】杜绝串行循环，全部并发提交
        await Promise.all(targets.map(pos => handleClosePosition(pos.symbol, pos.side)));
        if (simulatorRef.current) {
            simulatorRef.current.closeAllPositionsForSymbol(symbol, '人工全平 (震荡熔断响应)');
        }
    }, [positions, handleClosePosition, handleLog]);

    // 🛰️ 保存最新 account 与 handleOpenPosition 引用，确保 registerAdapter 仅在挂载时执行一次（防 WS 重复重启）
    const accountForCopyRef = useRef(account);
    accountForCopyRef.current = account;
    const handleOpenPositionForCopyRef = useRef(handleOpenPosition);
    handleOpenPositionForCopyRef.current = handleOpenPosition;
    const exchangeSymbolFiltersRef = useRef<Map<string, { stepSize: number; minQty: number; minNotional: number }>>(new Map());
    const scoutSymbolMaxLevCacheRef = useRef<Map<string, { maxLeverage: number; timestamp: number }>>(new Map());

    // 🛰️ 注册「侦察兵跟单映射 (Copy-Signal Bridge)」主账号适配器（生命周期仅注册一次）
    useEffect(() => {
        // 加载并异步预热币安合约 exchangeInfo 的真实 stepSize 与 minNotional 缓存
        try {
            const cachedRaw = localStorage.getItem('SAVIOR_EXCHANGE_SYMBOL_FILTERS_V1');
            if (cachedRaw) {
                const parsed = JSON.parse(cachedRaw);
                if (parsed && Array.isArray(parsed.entries)) {
                    exchangeSymbolFiltersRef.current = new Map(parsed.entries);
                }
            }
        } catch (_) {}

        (async () => {
            try {
                // 优先读取后端已缓存的轻量级过滤规则，避免启动时重复直接下载 ~2MB exchangeInfo 或因浏览器直连超时阻塞
                const localRes = await fetch('/api/binance/symbol-filters');
                if (localRes.ok) {
                    const localData = await localRes.json();
                    if (localData && localData.success && localData.filters && typeof localData.filters === 'object') {
                        const nextMap = new Map<string, { stepSize: number; minQty: number; minNotional: number }>();
                        for (const [sym, info] of Object.entries<any>(localData.filters)) {
                            if (info && Number(info.stepSize) > 0) {
                                nextMap.set(normalizeSymbol(sym), {
                                    stepSize: Number(info.stepSize),
                                    minQty: Number.isFinite(Number(info.minQty)) && Number(info.minQty) > 0 ? Number(info.minQty) : Number(info.stepSize),
                                    minNotional: Number.isFinite(Number(info.minNotional)) && Number(info.minNotional) > 0 ? Math.max(5, Number(info.minNotional)) : 5
                                });
                            }
                        }
                        if (nextMap.size > 0) {
                            exchangeSymbolFiltersRef.current = nextMap;
                            try {
                                localStorage.setItem('SAVIOR_EXCHANGE_SYMBOL_FILTERS_V1', JSON.stringify({
                                    timestamp: Date.now(),
                                    entries: Array.from(nextMap.entries())
                                }));
                            } catch (_) {}
                            return;
                        }
                    }
                }
            } catch (_) {}

            try {
                const res = await fetch('https://fapi.binance.com/fapi/v1/exchangeInfo', { signal: AbortSignal.timeout(8000) });
                if (!res.ok) return;
                const data = await res.json();
                if (data && Array.isArray(data.symbols)) {
                    const nextMap = new Map<string, { stepSize: number; minQty: number; minNotional: number }>();
                    for (const s of data.symbols) {
                        if (!s || !s.symbol) continue;
                        const cleanSym = normalizeSymbol(String(s.symbol));
                        const lotFilter = Array.isArray(s.filters) ? s.filters.find((f: any) => f.filterType === 'LOT_SIZE') : null;
                        const notionalFilter = Array.isArray(s.filters) ? s.filters.find((f: any) => f.filterType === 'NOTIONAL' || f.filterType === 'MIN_NOTIONAL') : null;
                        const stepSize = lotFilter ? parseFloat(lotFilter.stepSize || '0') : 0;
                        const minQty = lotFilter ? parseFloat(lotFilter.minQty || '0') : 0;
                        const minNotional = notionalFilter ? parseFloat(notionalFilter.notional || notionalFilter.minNotional || '5') : 5;
                        if (stepSize > 0) {
                            nextMap.set(cleanSym, {
                                stepSize,
                                minQty: Number.isFinite(minQty) && minQty > 0 ? minQty : stepSize,
                                minNotional: Number.isFinite(minNotional) && minNotional > 0 ? Math.max(5, minNotional) : 5
                            });
                        }
                    }
                    if (nextMap.size > 0) {
                        exchangeSymbolFiltersRef.current = nextMap;
                        try {
                            localStorage.setItem('SAVIOR_EXCHANGE_SYMBOL_FILTERS_V1', JSON.stringify({
                                timestamp: Date.now(),
                                entries: Array.from(nextMap.entries())
                            }));
                        } catch (_) {}
                    }
                }
            } catch (_) {}
        })();

        const sharedScoutBridgeAdapter: MainAccountBridgeAdapter = {
            getMarkPrice: (symbol: string) => {
                const cleanSym = normalizeSymbol(symbol);
                return priceRegistry.getPrice(cleanSym) || priceBufferRef.current[cleanSym];
            },
            get24hVolumeUsdt: (symbol: string) => {
                const cleanSym = normalizeSymbol(symbol);
                const tickers = priceRegistry.getMarketTickers();
                const found = tickers.find(t => t && normalizeSymbol(t.symbol) === cleanSym);
                if (!found) return undefined;
                const vol = parseFloat(found.quoteVolume || found.quoteAssetVolume || '0');
                return Number.isFinite(vol) && vol > 0 ? vol : undefined;
            },
            getMarginStatus: () => {
                const curAcc = accountForCopyRef.current;
                const totalMarginUsdt = curAcc.marginBalance || curAcc.totalBalance || 10000;
                const lev = settingsRef.current?.system?.defaultLeverage || 20;
                const activeSlots = copySignalStore.getState().slots.filter(s => s.status === 'ACTIVE');
                const usedCopyMarginUsdt = activeSlots.reduce((sum, s) => {
                    const mark = priceRegistry.getPrice(normalizeSymbol(s.symbol)) || s.entryPrice || 0;
                    return sum + (s.exactQty * mark) / Math.max(1, lev);
                }, 0);
                return { totalMarginUsdt, usedCopyMarginUsdt };
            },
            getMainAccountActualQty: (symbol: string, side: 'LONG' | 'SHORT', targetExchange?: 'BINANCE' | 'OKX') => {
                const cleanSym = normalizeSymbol(symbol);
                const activeList = simulatorRef.current ? simulatorRef.current.getPositions() : positionsRef.current;
                const matched = activeList.find(p =>
                    normalizeSymbol(p.symbol) === cleanSym &&
                    p.side === side &&
                    !p.isBeingClosed &&
                    (!targetExchange || (p.exchange || 'BINANCE') === targetExchange)
                );
                return matched ? Number(matched.amount || 0) : 0;
            },
            isMainAccountHedgeMode: async () => {
                return true;
            },
            isMainAccountLive: () => Boolean(settingsRef.current.system.realTrading),
            formatOrderQty: (symbol: string, rawQty: number, price: number) => {
                if (!Number.isFinite(rawQty) || rawQty <= 0 || !Number.isFinite(price) || price <= 0) return 0;
                const cleanSym = normalizeSymbol(symbol);
                const filter = exchangeSymbolFiltersRef.current.get(cleanSym);

                if (filter && filter.stepSize > 0) {
                    const { stepSize, minQty, minNotional } = filter;
                    const stepStr = stepSize.toString();
                    const decimals = stepStr.includes('e-')
                        ? parseInt(stepStr.split('e-')[1], 10)
                        : (stepStr.split('.')[1]?.replace(/0+$/, '').length || 0);
                    const aligned = Number((Math.floor(rawQty / stepSize) * stepSize).toFixed(Math.min(8, decimals)));
                    const effectiveMinNotional = Math.max(5, minNotional || 5);
                    if (aligned < minQty || aligned * price < effectiveMinNotional) return 0;
                    return aligned;
                }

                // 无 exchangeInfo 缓存时的降级逻辑
                if (rawQty * price < 5) return 0;
                const factor = price >= 1000 ? 1000 : price >= 10 ? 100 : price >= 1 ? 10 : 1;
                const rounded = Math.floor(rawQty * factor) / factor;
                return rounded * price >= 5 ? rounded : 0;
            },
            executeMainOpenOrder: async ({ symbol, side, qty, targetNotionalUsdt, targetExchange, signalChannel, scoutId }) => {
                const cleanSym = normalizeSymbol(symbol);
                const resolvedSignalChannel: 'SIMULATION' | 'LIVE' =
                    signalChannel === 'SIMULATION' ? 'SIMULATION' : 'LIVE';
                if (!isMainScoutSignalSourceAllowed(resolvedSignalChannel)) {
                    const blockedMsg =
                        resolvedSignalChannel === 'SIMULATION'
                            ? '主账号信号源已锁定为「仅侦察兵实盘跟单数据」，已拦截侦察兵模拟通道开仓信号'
                            : '主账号信号源已锁定为「仅侦察兵模拟数据」，已拦截侦察兵实盘通道开仓信号';
                    simulatorRef.current?.addLog('INFO', `🛡️ [信号源互斥拦截] ${cleanSym} | ${blockedMsg}`);
                    throw new Error(blockedMsg);
                }
                const mainModeForScoutFilter: 'SIMULATION' | 'LIVE' = settingsRef.current.system.realTrading ? 'LIVE' : 'SIMULATION';
                if (!isMainTargetScoutAllowed(mainModeForScoutFilter, scoutId)) {
                    const blockedMsg = `主账号${mainModeForScoutFilter === 'LIVE' ? '实盘' : '模拟'}已限定仅跟随勾选的单带单侦察兵，已拦截该侦察兵开仓信号`;
                    simulatorRef.current?.addLog('INFO', `🛡️ [指定侦察兵过滤拦截] ${cleanSym} | ${blockedMsg}`);
                    throw new Error(blockedMsg);
                }
                const refPrice =
                    priceRegistry.getPrice(cleanSym) ||
                    priceBufferRef.current[cleanSym] ||
                    (qty > 0 && typeof targetNotionalUsdt === 'number' && targetNotionalUsdt > 0
                        ? targetNotionalUsdt / qty
                        : 0);
                const posSide = side === 'LONG' ? PositionSide.LONG : PositionSide.SHORT;
                const resolvedExchange: 'BINANCE' | 'OKX' = targetExchange || settingsRef.current.system.activeExchange || 'BINANCE';
                const isReal = settingsRef.current.system.realTrading;
                const isOkxSimulated = !!settingsRef.current.system.okxSimulated;

                // 🛡️ 读取 ③ 区「主账号实盘开仓总控」的单币单笔开仓数量（保证金口径）+ 默认 20x 杠杆，并严格受安全缓冲金与单币种总仓位上限双重约束
                const mainCtrl = loadMainAccountControl();
                const levCacheKey = `${resolvedExchange}:${cleanSym}`;
                const cachedLevEntry = scoutSymbolMaxLevCacheRef.current.get(levCacheKey);
                const cachedMaxLev =
                    cachedLevEntry &&
                    cachedLevEntry.maxLeverage > 0 &&
                    Date.now() - cachedLevEntry.timestamp < 12 * 3600 * 1000
                        ? cachedLevEntry.maxLeverage
                        : undefined;
                const curAccForSizing = accountForCopyRef.current;
                const totalMarginUsdt = curAccForSizing.marginBalance || curAccForSizing.totalBalance || 10000;
                const baseLevForMargin = cachedMaxLev ?? (mainCtrl.defaultLeverage || MAIN_ACCOUNT_DEFAULT_LEVERAGE);
                const activeSlotsForMargin = copySignalStore.getState().slots.filter((s) => s.status === 'ACTIVE');
                const usedCopyMarginUsdt = activeSlotsForMargin.reduce((sum, s) => {
                    const mark = priceRegistry.getPrice(normalizeSymbol(s.symbol)) || s.entryPrice || 0;
                    return sum + (s.exactQty * mark) / Math.max(1, baseLevForMargin);
                }, 0);
                const activeMainPositions = simulatorRef.current ? simulatorRef.current.getPositions() : positionsRef.current;
                const existingSymbolNotionalUsdt = activeMainPositions
                    .filter(
                        (p) =>
                            normalizeSymbol(p.symbol) === cleanSym &&
                            !p.isBeingClosed &&
                            (p.amount || 0) > 0 &&
                            (p.exchange || 'BINANCE') === resolvedExchange
                    )
                    .reduce((sum, p) => {
                        const mark = priceRegistry.getPrice(cleanSym) || p.markPrice || p.entryPrice || refPrice || 0;
                        return sum + Number(p.amount || 0) * mark;
                    }, 0);

                const sizing = computeMainAccountSingleOrderSizing({
                    control: mainCtrl,
                    totalMarginUsdt,
                    usedMarginUsdt: usedCopyMarginUsdt,
                    existingSymbolNotionalUsdt,
                    leverageOverride: cachedMaxLev,
                });
                if (!sizing.allowed) {
                    const msg = sizing.reason || '主账号单笔开仓资金闸门拦截';
                    simulatorRef.current?.addLog('WARNING', `🛡️ [主账号开仓总控拦截] ${cleanSym} | ${msg}`);
                    throw new Error(msg);
                }
                const amountUsdt = sizing.finalNotionalUsdt;
                const effectiveLeverage = sizing.targetLeverage;
                if (sizing.clampedByBuffer || sizing.clampedBySymbolCap || cachedMaxLev) {
                    simulatorRef.current?.addLog(
                        'INFO',
                        `⚙️ [主账号开仓换算] ${cleanSym} (${resolvedExchange}) | 模式: ${sizing.sizingMode === 'MARGIN_PERCENT' ? `${mainCtrl.singleOrderMarginPct ?? 5}%` : `${mainCtrl.singleOrderFixedUsdt ?? 20}U`} | 杠杆: ${effectiveLeverage}x${cachedMaxLev ? ' (已按交易所上限适配)' : ''} | 最终名义额: ${amountUsdt.toFixed(2)}U${sizing.clampedByBuffer ? ' [受缓冲金限额]' : ''}${sizing.clampedBySymbolCap ? ' [受单币上限约束]' : ''}`
                    );
                }

                // 🔒 对齐主界面实盘总开关安全校验：既非实盘、又非欧易官方模拟盘时，仅走本地模拟器开仓
                if (!isReal && !(resolvedExchange === 'OKX' && isOkxSimulated)) {
                    const activePositionsForScoutMutex = simulatorRef.current ? simulatorRef.current.getPositions() : positionsRef.current;
                    const scoutMutex = checkChannelMutexBeforeOpen(
                        'SCOUT',
                        collectActivePositionChannelsForSymbol(cleanSym, activePositionsForScoutMutex)
                    );
                    if (!scoutMutex.allowed) {
                        if (shouldEmitChannelMutexLog(`scout_sim_mutex_${cleanSym}`)) {
                            simulatorRef.current?.addLog('WARNING', `🛡️ [通道互斥拦截] ${cleanSym} (SCOUT) | ${scoutMutex.message}`);
                        }
                        throw new Error(scoutMutex.message);
                    }
                    simulatorRef.current?.openPosition(
                        cleanSym,
                        posSide,
                        amountUsdt,
                        refPrice,
                        '5m',
                        undefined,
                        undefined,
                        {
                            exchange: resolvedExchange,
                            leverage: effectiveLeverage,
                            strategyId: '侦察兵映射跟单',
                            triggerReason: '侦察兵信号同步开仓',
                            isHedged: false,
                            isUnshackled: false,
                            sourceChannel: 'SCOUT'
                        }
                    );
                    const simQty = refPrice > 0 ? amountUsdt / refPrice : qty;
                    return { filledQty: simQty, avgPrice: refPrice, targetExchange: resolvedExchange };
                }

                const opened = await handleOpenPositionForCopyRef.current(cleanSym, posSide, amountUsdt, refPrice, '5m', undefined, undefined, {
                    targetExchange: resolvedExchange,
                    exchange: resolvedExchange,
                    leverage: effectiveLeverage,
                    autoAdaptLeverage: true,
                    isManual: false,
                    strategyName: '侦察兵映射跟单',
                    reason: '侦察兵信号同步开仓',
                    allowExisting: true,
                    isHedged: false,
                    isUnshackled: false,
                    sourceChannel: 'SCOUT'
                } as any);
                if (!opened) {
                    throw new Error(`${resolvedExchange} 主账号开仓被拦截或下单失败，已取消创建虚拟槽位`);
                }

                const openedPos = simulatorRef.current?.getPositions().find(
                    (p) =>
                        normalizeSymbol(p.symbol) === cleanSym &&
                        p.side === posSide &&
                        !p.isBeingClosed &&
                        (p.exchange || 'BINANCE') === resolvedExchange
                );
                const appliedLev = Number(openedPos?.leverage || 0);
                if (appliedLev > 0 && appliedLev < (mainCtrl.defaultLeverage || MAIN_ACCOUNT_DEFAULT_LEVERAGE)) {
                    scoutSymbolMaxLevCacheRef.current.set(levCacheKey, {
                        maxLeverage: appliedLev,
                        timestamp: Date.now(),
                    });
                }

                const recentLog = simulatorRef.current?.tradeLogs?.find(
                    (l) =>
                        normalizeSymbol(l.symbol) === cleanSym &&
                        l.direction === posSide &&
                        l.status === 'OPEN' &&
                        Date.now() - (l.entry_timestamp || 0) < 15000
                );
                const recordedQty = Number(recentLog?.current_amount || recentLog?.events?.[0]?.amount || 0);
                const recordedPrice = Number(recentLog?.entry_price || 0);
                const fillPrice = recordedPrice > 0 ? recordedPrice : (priceRegistry.getPrice(cleanSym) || refPrice);
                const actualFilledQty = recordedQty > 0 ? recordedQty : (fillPrice > 0 ? amountUsdt / fillPrice : qty);

                return { filledQty: actualFilledQty, avgPrice: fillPrice, targetExchange: resolvedExchange };
            },
            executeMainCloseOrder: async ({ symbol, side, qty, targetExchange, signalChannel, scoutId }) => {
                const cleanSym = normalizeSymbol(symbol);
                const resolvedSignalChannel: 'SIMULATION' | 'LIVE' =
                    signalChannel === 'SIMULATION' ? 'SIMULATION' : 'LIVE';
                if (!isMainScoutSignalSourceAllowed(resolvedSignalChannel)) {
                    const blockedMsg =
                        resolvedSignalChannel === 'SIMULATION'
                            ? '主账号信号源已锁定为「仅侦察兵实盘跟单数据」，已拦截侦察兵模拟通道平仓信号'
                            : '主账号信号源已锁定为「仅侦察兵模拟数据」，已拦截侦察兵实盘通道平仓信号';
                    simulatorRef.current?.addLog('INFO', `🛡️ [信号源互斥拦截] ${cleanSym} | ${blockedMsg}`);
                    return false;
                }
                const mainModeForScoutFilter: 'SIMULATION' | 'LIVE' = settingsRef.current.system.realTrading ? 'LIVE' : 'SIMULATION';
                if (!isMainTargetScoutAllowed(mainModeForScoutFilter, scoutId)) {
                    const blockedMsg = `主账号${mainModeForScoutFilter === 'LIVE' ? '实盘' : '模拟'}已限定仅跟随勾选的单带单侦察兵，已拦截该侦察兵平仓信号`;
                    simulatorRef.current?.addLog('INFO', `🛡️ [指定侦察兵过滤拦截] ${cleanSym} | ${blockedMsg}`);
                    return false;
                }
                const posSide = side === 'LONG' ? PositionSide.LONG : PositionSide.SHORT;
                const resolvedExchange: 'BINANCE' | 'OKX' = targetExchange || settingsRef.current.system.activeExchange || 'BINANCE';
                const isReal = settingsRef.current.system.realTrading;
                const isOkxSimulated = !!settingsRef.current.system.okxSimulated;

                if (resolvedExchange === 'OKX' && (isReal || isOkxSimulated)) {
                    const apiKey = settingsRef.current.system.okxApiKey;
                    const apiSecret = settingsRef.current.system.okxApiSecret;
                    const passphrase = settingsRef.current.system.okxPassphrase;
                    if (!apiKey || !apiSecret || !passphrase) return false;
                    const response = await fetch("/api/okx/order", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            apiKey,
                            apiSecret,
                            passphrase,
                            isSimulated: isOkxSimulated,
                            symbol: cleanSym,
                            side: posSide,
                            action: "CLOSE",
                            quantity: qty
                        })
                    });
                    const resData = await response.json();
                    const ok = Boolean(response.ok && resData.success);
                    if (ok) {
                        simulatorRef.current?.removePositionLocally(cleanSym, posSide);
                        if (simulatorRef.current) {
                            const updated = simulatorRef.current.getPositions();
                            setPositions(updated);
                            setBinanceRealPositions(updated);
                        }
                        if (typeof (window as any).triggerOkxSync === "function") {
                            (window as any).triggerOkxSync(true);
                        }
                    }
                    return ok;
                }

                if (isReal) {
                    const apiKey = settingsRef.current.system.binanceApiKey;
                    const apiSecret = settingsRef.current.system.binanceApiSecret;
                    if (!apiKey || !apiSecret) return false;
                    const response = await fetch("/api/binance/order", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            apiKey,
                            apiSecret,
                            symbol: cleanSym,
                            side: posSide,
                            action: "CLOSE",
                            quantity: qty,
                            isManual: true,
                            isHedge: false,
                            reason: "侦察兵独立槽位平仓 (COPY_SIGNAL)"
                        })
                    });
                    const resData = await response.json();
                    const ok = Boolean(response.ok && resData.success);
                    if (ok && typeof (window as any).triggerApiSync === "function") {
                        (window as any).triggerApiSync(true, cleanSym, false, resData?.orderId);
                    }
                    return ok;
                } else {
                    simulatorRef.current?.closePosition(cleanSym, posSide, 'COPY_SIGNAL_CLOSE');
                    return true;
                }
            },
            handoffToAntiLiquidationEngine: (slot) => {
                const cleanSym = normalizeSymbol(slot.symbol);
                const posSide = slot.positionSide === 'LONG' ? PositionSide.LONG : PositionSide.SHORT;
                const resolvedExchange = slot.targetExchange || settingsRef.current.system.activeExchange || 'BINANCE';
                if (simulatorRef.current) {
                    simulatorRef.current.addLog(
                        'WARNING',
                        `🛡️ [侦察兵防爆仓单向接管] ${slot.scoutName} 的 ${cleanSym} (${slot.positionSide} · ${resolvedExchange}) 槽位已移交主系统防爆仓/动态补仓队列托管`
                    );
                    const simPositions = simulatorRef.current.getPositions();
                    const existing = simPositions.find(
                        p => normalizeSymbol(p.symbol) === cleanSym && p.side === posSide && !p.isBeingClosed && (p.amount || 0) > 0.0001
                    );
                    if (existing) {
                        const hasActiveOpposing = simPositions.some(
                            p => normalizeSymbol(p.symbol) === cleanSym && p.side !== posSide && (p.amount || 0) > 0.0001
                        );
                        if (!hasActiveOpposing) {
                            existing.isHedged = false;
                        }
                        existing.isUnshackled = false;
                        if (slot.targetExchange) existing.exchange = slot.targetExchange;
                        simulatorRef.current.setPositions([...simPositions]);
                        simulatorRef.current.emitUpdate(true);
                    } else if (!settingsRef.current.system.realTrading && !(resolvedExchange === 'OKX' && settingsRef.current.system.okxSimulated)) {
                        simulatorRef.current.openPosition(
                            cleanSym,
                            posSide,
                            slot.exactQty * slot.entryPrice,
                            slot.entryPrice,
                            '5m',
                            undefined,
                            undefined,
                            {
                                exchange: resolvedExchange,
                                triggerReason: `侦察兵防爆接管: ${slot.scoutName}`,
                                isHedged: false,
                                isUnshackled: false,
                                sourceChannel: 'SCOUT'
                            }
                        );
                    }
                }
            }
        };
        copySignalEngine.registerAdapter(sharedScoutBridgeAdapter, { autoStartWatchers: false });
        scoutLiveConsumer.registerAdapter(sharedScoutBridgeAdapter);

        // 启动全局侦察兵双所 WS 通道同步 + 后台事件流桥接（即使侦察兵弹窗关闭也持续秒级推送）
        let scoutBridgeUnmounted = false;
        let sseRefreshTimer: number | null = null;
        const bootState = copySignalStore.getState();
        dualExchangeWsClient.syncScouts(bootState.scouts);
        const unsubScoutWsSync = copySignalStore.subscribe((next) => {
            dualExchangeWsClient.syncScouts(next.scouts);
        });
        const unsubBackendWatcher = dualExchangeWsClient.subscribeBackendSnapshot((snap) => {
            const tasks = snap.tasks || [];
            void copySignalEngine.syncLeadCloseWatchers(
                tasks,
                dualExchangeWsClient.getLiveWsPositionsSnapshot()
            );
            // 当服务端已确认某侦察兵全部平仓或处于停用状态时，及时清理 localStorage 中残留的旧 detectedPositions
            const currentScouts = copySignalStore.getState().scouts;
            for (const sc of currentScouts) {
                if (!Array.isArray(sc.detectedPositions) || sc.detectedPositions.length === 0) continue;
                if (!sc.enabled) {
                    copySignalStore.updateScoutPatch(sc.id, { detectedPositions: [] });
                    continue;
                }
                const scTasks = tasks.filter(
                    (t) => t.parentScoutId === sc.id || t.scoutId === sc.id || t.scoutId.startsWith(`${sc.id}__TRG__`)
                );
                if (scTasks.length === 0) continue;
                const allConfirmedEmpty = scTasks.every(
                    (t) =>
                        t.status !== 'CONNECTING' &&
                        !t.rateLimited &&
                        (!Array.isArray(t.detectedPositions) || t.detectedPositions.length === 0)
                );
                if (allConfirmedEmpty) {
                    copySignalStore.updateScoutPatch(sc.id, { detectedPositions: [] });
                }
            }
        });
        let bgMonitorInFlight = false;
        let bgMonitorLastAt = 0;
        let bgMonitorLastSseAt = 0;
        let bgMonitorCooldownUntil = 0;
        let bgMonitorConsecutive429 = 0;
        let bgMonitorConsecutiveFail = 0;
        let bootSyncTimer: number | null = null;
        let bootSyncCooldownUntil = 0;

        const fetchAndIngestBackendMonitorState = () => {
            if (scoutBridgeUnmounted) return;
            const curScouts = copySignalStore.getState().scouts;
            if (!curScouts.some((s) => s.enabled)) return;
            const now = Date.now();
            if (bgMonitorInFlight || now < bgMonitorCooldownUntil || isGatewayRateLimited() || now - bgMonitorLastAt < 2500) {
                return;
            }
            if (bgMonitorLastSseAt > 0 && now - bgMonitorLastSseAt < 6000) {
                return;
            }
            bgMonitorInFlight = true;
            bgMonitorLastAt = now;
            void resilientFetch('/api/scout/monitor/state', {
                timeoutMs: 15000,
                retries: 0,
                skipHealthProbeOnFail: true,
            })
                .then((r) => {
                    if (r.status === 429) {
                        bgMonitorConsecutive429 += 1;
                        const retryAfter = parseRetryAfterMs(r, 60000) ?? 0;
                        const expWait = Math.min(60000, 10000 * Math.pow(2, Math.max(0, bgMonitorConsecutive429 - 1)));
                        bgMonitorCooldownUntil = Date.now() + Math.max(expWait, retryAfter);
                        return null;
                    }
                    if (r.ok) {
                        bgMonitorConsecutive429 = 0;
                        bgMonitorConsecutiveFail = 0;
                        bgMonitorCooldownUntil = 0;
                        return r.json().catch(() => null);
                    }
                    bgMonitorConsecutiveFail += 1;
                    bgMonitorCooldownUntil =
                        Date.now() + Math.min(30000, 5000 * Math.pow(2, Math.max(0, bgMonitorConsecutiveFail - 1)));
                    return null;
                })
                .then((monJson) => {
                    if (!scoutBridgeUnmounted && monJson?.success) {
                        dualExchangeWsClient.ingestBackendSnapshot(monJson);
                    }
                })
                .catch(() => {
                    bgMonitorConsecutiveFail += 1;
                    bgMonitorCooldownUntil =
                        Date.now() + Math.min(30000, 5000 * Math.pow(2, Math.max(0, bgMonitorConsecutiveFail - 1)));
                })
                .finally(() => {
                    bgMonitorInFlight = false;
                });
        };
        const unsubScoutSse = scoutSseClient.subscribe((msg) => {
            if (msg.kind === 'monitor' && msg.data && Array.isArray(msg.data.tasks)) {
                bgMonitorLastSseAt = Date.now();
                bgMonitorConsecutiveFail = 0;
                bgMonitorCooldownUntil = 0;
                dualExchangeWsClient.ingestBackendSnapshot(msg.data);
                return;
            }
            if (msg.kind !== 'monitor' && msg.kind !== 'live') return;
            if (sseRefreshTimer !== null || Date.now() < bgMonitorCooldownUntil) return;
            sseRefreshTimer = window.setTimeout(() => {
                sseRefreshTimer = null;
                fetchAndIngestBackendMonitorState();
            }, 150);
        });
        const bgMonitorIngestTimer = window.setInterval(() => {
            if (typeof document !== 'undefined' && document.hidden) return;
            if (isGatewayRateLimited()) return;
            fetchAndIngestBackendMonitorState();
        }, 20000);

        // 启动时错峰延迟同步开启中的侦察兵至服务端采集器，避免更新/重启首帧请求风暴触发 HTTP 429
        const runBootScoutSync = () => {
            if (scoutBridgeUnmounted || Date.now() < bootSyncCooldownUntil) return;
            try {
                const latestState = copySignalStore.getState();
                if (!latestState.scouts.some((s) => s.enabled)) return;
                const extras = loadProExtrasMap();
                const latestMainCtrl = loadMainAccountControl();
                const syncBundle = buildScoutMonitorSyncBundle(
                    latestState.scouts,
                    extras,
                    latestState.globalConfig.symbolBlacklist || [],
                    latestState.globalConfig.runMode,
                    latestMainCtrl
                );
                void resilientFetch('/api/scout/monitor/sync', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        runMode: latestState.globalConfig.runMode,
                        globalBlacklist: latestState.globalConfig.symbolBlacklist || [],
                        mainControl: syncBundle.mainControlWithMeta,
                        scouts: syncBundle.taskPayloads,
                    }),
                    timeoutMs: 18000,
                    retries: 0,
                    skipHealthProbeOnFail: true,
                }).then((r) => {
                    if (r.status === 429) {
                        const retryAfter = parseRetryAfterMs(r, 60000) ?? 15000;
                        bootSyncCooldownUntil = Date.now() + retryAfter;
                        console.warn(`[BootScoutSync] 触发 HTTP 429 限流，已自动退避 ${Math.ceil(retryAfter / 1000)}s`);
                        if (!scoutBridgeUnmounted) {
                            bootSyncTimer = window.setTimeout(() => {
                                bootSyncTimer = null;
                                runBootScoutSync();
                            }, retryAfter + 200);
                        }
                        return null;
                    }
                    if (!r.ok) {
                        console.warn(`[BootScoutSync] 服务端侦察兵同步返回异常 HTTP ${r.status}`);
                    }
                    return r.ok ? r.json().catch(() => null) : null;
                }).then((data) => {
                    if (!scoutBridgeUnmounted && data?.success && data.monitor) {
                        dualExchangeWsClient.ingestBackendSnapshot(data.monitor);
                    }
                }).catch((err) => {
                    console.warn('[BootScoutSync] 启动自动同步侦察兵任务失败:', err);
                });
            } catch (err) {
                console.warn('[BootScoutSync] 构建启动侦察兵同步参数异常:', err);
            }
        };
        if (bootState.scouts.some((s) => s.enabled)) {
            bootSyncTimer = window.setTimeout(() => {
                bootSyncTimer = null;
                runBootScoutSync();
            }, 4500);
        }

        return () => {
            scoutBridgeUnmounted = true;
            if (sseRefreshTimer !== null) {
                window.clearTimeout(sseRefreshTimer);
                sseRefreshTimer = null;
            }
            if (bootSyncTimer !== null) {
                window.clearTimeout(bootSyncTimer);
                bootSyncTimer = null;
            }
            unsubScoutSse();
            unsubScoutWsSync();
            unsubBackendWatcher();
            window.clearInterval(bgMonitorIngestTimer);
            scoutLiveConsumer.stop();
        };
    }, []);

    const handleBatchClose = useCallback(async () => {
        const isReal = settingsRef.current.system.realTrading;
        const isOkxSimulated = !!settingsRef.current.system.okxSimulated;
        const activeEx = settingsRef.current.system.activeExchange || 'BINANCE';
        const positionsToClose = combinedPositions.length > 0 ? combinedPositions : binanceRealPositions;
        const activePositionsToClose = positionsToClose.filter(p => p && p.amount > 0 && !p.isAmputatedToZero);
        const hasOkxPositions = activePositionsToClose.some(p => (p.exchange || activeEx) === 'OKX');
        const hasBinancePositions = activePositionsToClose.some(p => (p.exchange || activeEx) === 'BINANCE');

        if (isReal || (isOkxSimulated && (activeEx === 'OKX' || hasOkxPositions))) {
            const apiKey = settingsRef.current.system.binanceApiKey;
            const apiSecret = settingsRef.current.system.binanceApiSecret;
            const okxApiKey = settingsRef.current.system.okxApiKey;
            const okxApiSecret = settingsRef.current.system.okxApiSecret;
            const okxPassphrase = settingsRef.current.system.okxPassphrase;
            if ((hasBinancePositions || (isReal && activeEx === 'BINANCE' && !hasOkxPositions)) && (!apiKey || !apiSecret)) {
                alert("错误: 实盘交易已开启，但未配置币安 API Key 或 Secret Key！");
                return;
            }
            if ((hasOkxPositions || activeEx === 'OKX') && (!okxApiKey || !okxApiSecret || !okxPassphrase)) {
                alert("错误: 存在欧易 (OKX) 持仓，但未配置欧易 API Key / Secret / Passphrase！");
                return;
            }

            const now = Date.now();
            if (activePositionsToClose.length > 0) {
                activePositionsToClose.forEach(pos => {
                    const cleanSymbol = normalizeSymbol(pos.symbol);
                    const lockKey = `${cleanSymbol}_${pos.side}`;
                    recentlyClosedPositionsRef.current.set(lockKey, now);
                    pendingClosesRef.current.add(lockKey);
                });

                setManuallyClosedSymbols(prev => {
                    const next = new Set(prev);
                    activePositionsToClose.forEach(p => next.add(normalizeSymbol(p.symbol)));
                    return next;
                });
                setTimeout(() => {
                    setManuallyClosedSymbols(prev => {
                        const next = new Set(prev);
                        activePositionsToClose.forEach(p => next.delete(normalizeSymbol(p.symbol)));
                        return next;
                    });
                }, 20000);

                if (simulatorRef.current) {
                    simulatorRef.current.addLog("INFO", `[实盘一键清仓] 启动全量极速平仓，共 ${activePositionsToClose.length} 个仓位，全并发实时平仓提交...`);
                    simulatorRef.current.registerInFlightBatchClose(activePositionsToClose);
                }
            } else if (isReal && apiKey && apiSecret) {
                if (simulatorRef.current) {
                    simulatorRef.current.addLog("INFO", `[实盘一键清仓] 本地列表当前为空，正在直接穿透核验币安合约底层账本 (/fapi/v2/positionRisk) 并强制清剿任何残留仓位...`);
                }
            }
            positionsRef.current = [];
            setBinanceRealPositions([]);
            setPositions([]);
            try {
                const clearedSyms = activePositionsToClose.map(p => normalizeSymbol(p.symbol));
                window.dispatchEvent(new CustomEvent('SAVIOR_POSITIONS_CLEARED', { detail: { symbols: clearedSyms, reasonType: 'PANIC' } }));
            } catch (_) {}
            audioService.speak("全部持仓平仓指令已发送");

            const failedClosePositions: Position[] = [];

            // 🔒【分时段批量清仓与防拥塞引擎】：每批最多6个币，严格等待1秒间隔后再提交下一批6个币
            const BATCH_SIZE = 6;
            for (let i = 0; i < activePositionsToClose.length; i += BATCH_SIZE) {
                const batch = activePositionsToClose.slice(i, i + BATCH_SIZE);
                await Promise.all(batch.map(async (pos) => {
                    const cleanSymbol = normalizeSymbol(pos.symbol);
                    const lockKey = `${cleanSymbol}_${pos.side}`;
                    const isHedge = !!pos.isHedge || !!pos.mainPositionId;
                    const posTag = isHedge ? '【防爆对冲仓位】' : '【原主仓位】';
                    const posMarkEst = pos.markPrice || pos.entryPrice || 0;
                    const posUsdtEst = (pos.amount * posMarkEst).toFixed(2);
                    const posEx: 'BINANCE' | 'OKX' = pos.exchange || activeEx || 'BINANCE';
                    try {
                        if (simulatorRef.current) {
                            simulatorRef.current.addLog("INFO", `⚡ [${posEx === 'OKX' ? '欧易' : '币安'}一键清仓] 【手动操作】|【一键全量批量平仓】|${posTag}| 币种: ${formatCoin(cleanSymbol)} | 方向: ${pos.side === 'LONG' ? '卖出平多 (平多)' : '买入平空 (平空)'} | 数量: ${pos.amount.toFixed(4)} (约 ${posUsdtEst} USDT)`);
                        }
                        const fetchPromise = posEx === 'OKX'
                            ? fetch("/api/okx/order", {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({
                                    apiKey: okxApiKey,
                                    apiSecret: okxApiSecret,
                                    passphrase: okxPassphrase,
                                    isSimulated: isOkxSimulated,
                                    symbol: cleanSymbol,
                                    side: pos.side,
                                    action: "CLOSE",
                                    quantity: pos.amount
                                })
                            })
                            : fetch("/api/binance/order", {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({
                                    apiKey,
                                    apiSecret,
                                    symbol: cleanSymbol,
                                    side: pos.side,
                                    action: "CLOSE",
                                    quantity: pos.amount,
                                    isManual: true,
                                    isHedge,
                                    isBatch: true,
                                    reason: `一键全量批量平仓 (${isHedge ? '平对冲仓' : '平原主仓'})`
                                })
                            });

                        // ⚡ 双通道毫秒级竞速确认：仅币安仓位监听币安 WebSocket 极速确认，欧易仓位等待 /api/okx/order 返回
                        let cleanupTradeListener: (() => void) | null = null;
                        const wsFastTrackPromise = posEx === 'BINANCE'
                            ? new Promise<any>((resolve) => {
                                const onTrade = (e: Event) => {
                                    const trade = (e as CustomEvent).detail;
                                    if (!trade || normalizeSymbol(trade.symbol) !== cleanSymbol) return;
                                    const isClose = trade.action === "CLOSE" || trade.reduceOnly || trade.closePosition || (trade.realizedPnl !== 0) || (trade.orderStatus === "FILLED");
                                    if (isClose) {
                                        resolve({
                                            success: true,
                                            orderId: trade.orderId,
                                            isFromWs: true,
                                            tradeData: trade
                                        });
                                    }
                                };
                                window.addEventListener("BINANCE_TRADE_CONFIRMED", onTrade);
                                cleanupTradeListener = () => window.removeEventListener("BINANCE_TRADE_CONFIRMED", onTrade);
                            })
                            : new Promise<any>(() => {});

                        const fetchWrapPromise = fetchPromise.then(async res => {
                            const ok = res.ok;
                            const json = await res.json().catch(() => null);
                            return { ok, success: ok && json?.success, resData: json, isFromHttp: true };
                        }).catch(err => ({ ok: false, success: false, error: err.message || err }));

                        const timeoutPromise = new Promise<any>(resolve =>
                            setTimeout(() => resolve({ isTimeout: true, error: "平仓网络响应超时 (25秒)" }), 25000)
                        );

                        const winner = await Promise.race([
                            wsFastTrackPromise,
                            fetchWrapPromise,
                            timeoutPromise
                        ]);

                        if (cleanupTradeListener) cleanupTradeListener();

                        if (winner && winner.success) {
                            const finalOrderId = winner.orderId || winner.resData?.orderId || "";
                            if (simulatorRef.current) {
                                if (finalOrderId) {
                                    simulatorRef.current.registerExecutedOrderId(finalOrderId);
                                }
                                const channelTag = winner.isFromWs ? "⚡ [极速流通道]" : "⚡ [API直通]";
                                const posMark = (winner.tradeData?.price || winner.resData?.price) || pos.markPrice || pos.entryPrice || 0;
                                const posUsdt = (pos.amount * posMark).toFixed(2);
                                
                                let calcPnl = (winner.tradeData?.realizedPnl !== undefined && winner.tradeData.realizedPnl !== 0)
                                    ? winner.tradeData.realizedPnl
                                    : ((winner.resData?.realizedPnl !== undefined && winner.resData.realizedPnl !== 0)
                                        ? winner.resData.realizedPnl
                                        : (pos.unrealizedPnL || 0));

                                if (calcPnl === 0 && pos.entryPrice > 0 && posMark > 0) {
                                    if (pos.side === PositionSide.LONG) {
                                        calcPnl = (posMark - pos.entryPrice) * pos.amount;
                                    } else {
                                        calcPnl = (pos.entryPrice - posMark) * pos.amount;
                                    }
                                }

                                const pnlFormatted = calcPnl >= 0 ? `+${calcPnl.toFixed(4)}` : `${calcPnl.toFixed(4)}`;
                                simulatorRef.current.addLog("SUCCESS", `${channelTag} 【手动操作】|【一键全量批量平仓】|${posTag}| 币种: ${formatCoin(cleanSymbol)} | 方向: ${pos.side === 'LONG' ? '卖出平多 (平多)' : '买入平空 (平空)'} | 成交均价: ${posMark.toFixed(4)} USDT | 成交数量: ${pos.amount.toFixed(4)} | 成交金额: ${posUsdt} USDT | 实际盈亏: ${pnlFormatted} USDT | 币安订单号: ${finalOrderId}`);
                                
                                const execPayload = {
                                    ...(winner.resData || winner.tradeData || {}),
                                    price: posMark,
                                    qty: pos.amount,
                                    realizedPnl: calcPnl
                                };
                                simulatorRef.current.recordRealTradeLog(pos, '一键全平', execPayload);
                                if (winner.resData?.trades && Array.isArray(winner.resData.trades) && winner.resData.trades.length > 0) {
                                    simulatorRef.current.reconcileRealTradesFromBinance(winner.resData.trades);
                                } else if (winner.resData?.latestTrade) {
                                    simulatorRef.current.reconcileRealTradesFromBinance([winner.resData.latestTrade]);
                                }
                                simulatorRef.current.removePositionLocally(cleanSymbol, pos.side);
                                setRawExchangePositions(prev => prev.filter(p => !(normalizeSymbol(p.symbol) === cleanSymbol && p.side === pos.side && (p.exchange || 'BINANCE') === posEx)));
                            }
                        } else {
                            const errMsg = winner?.resData?.error || winner?.resData?.message || winner?.error || "未知交易所错误";
                            failedClosePositions.push({ ...pos, isClosing: false, isBeingClosed: false });
                            recentlyClosedPositionsRef.current.delete(lockKey);
                            recentlyClosedPositionsRef.current.delete(cleanSymbol);
                            pendingClosesRef.current.delete(lockKey);
                            pendingClosesRef.current.delete(cleanSymbol);
                            if (simulatorRef.current) {
                                simulatorRef.current.unmarkPositionClosed(cleanSymbol, pos.side);
                                simulatorRef.current.addLog("WARNING", `⚡ [币安实盘] 首轮平仓未获确认: ${cleanSymbol} (${errMsg})，即将由服务端权威全仓核验引擎二次追平...`);
                            }
                        }
                    } catch (e: any) {
                        failedClosePositions.push({ ...pos, isClosing: false, isBeingClosed: false });
                        recentlyClosedPositionsRef.current.delete(lockKey);
                        recentlyClosedPositionsRef.current.delete(cleanSymbol);
                        pendingClosesRef.current.delete(lockKey);
                        pendingClosesRef.current.delete(cleanSymbol);
                        if (simulatorRef.current) {
                            simulatorRef.current.unmarkPositionClosed(cleanSymbol, pos.side);
                            simulatorRef.current.addLog("WARNING", `⚡ [币安实盘] 首轮平仓网络异常: ${pos.symbol} (${e.message || e})，即将由服务端权威全仓核验引擎二次追平...`);
                        }
                    }
                }));
                if (i + BATCH_SIZE < activePositionsToClose.length) {
                    await new Promise(resolve => setTimeout(resolve, 1000));
                }
            }

            // 🛡️ 【服务端权威全仓核验与兜底追平闭环】：仅在存在币安持仓或币安为主平台且已配置币安密钥时执行币安清剿
            let remainingOnBinance: Position[] | null = null;
            if (isReal && apiKey && apiSecret && (hasBinancePositions || activeEx === 'BINANCE')) {
                try {
                    const sweepRes = await fetch("/api/binance/close-all-positions", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ apiKey, apiSecret }),
                        signal: AbortSignal.timeout(25000)
                    });
                    if (sweepRes.ok) {
                        const sweepJson = await sweepRes.json().catch(() => null);
                        if (sweepJson && Array.isArray(sweepJson.closedPositions) && sweepJson.closedPositions.length > 0) {
                            sweepJson.closedPositions.forEach((cp: any) => {
                                if (simulatorRef.current && cp.orderId && cp.orderId !== "ALREADY_CLOSED") {
                                    simulatorRef.current.addLog(
                                        "SUCCESS",
                                        `🛡️ [服务端权威兜底追平成功] 币种: ${formatCoin(cp.symbol)} | 方向: ${cp.side} | 真实平仓数量: ${cp.qty} | 订单号: ${cp.orderId}`
                                    );
                                }
                            });
                        }
                        if (sweepJson && Array.isArray(sweepJson.remainingPositions)) {
                            remainingOnBinance = sweepJson.remainingPositions.map((p: any) => ({ ...p, exchange: 'BINANCE' as const }));
                        }
                    }
                } catch (sweepErr: any) {
                    console.warn("[BatchClose] Authoritative close-all sweep warning:", sweepErr?.message || sweepErr);
                }
            }

            const failedOkxPositions = failedClosePositions.filter(p => (p.exchange || activeEx) === 'OKX');
            const finalRemainingPositions = remainingOnBinance !== null
                ? [...remainingOnBinance, ...failedOkxPositions]
                : failedClosePositions;

            if (finalRemainingPositions.length === 0) {
                activePositionsToClose.forEach(p => {
                    const cleanSym = normalizeSymbol(p.symbol);
                    pendingClosesRef.current.delete(`${cleanSym}_${p.side}`);
                    pendingClosesRef.current.delete(cleanSym);
                    simulatorRef.current?.clearInFlightClosing(cleanSym, p.side);
                });
                // ✅ 100% 权威确认币安合约账户已无任何残留持仓！
                audioService.speak("实盘批量平仓全部完成");
                if (simulatorRef.current) {
                    simulatorRef.current.batchCloseAllPositions('一键全量批量平仓');
                    simulatorRef.current.addLog("SUCCESS", "✅ [币安权威账本核验] 币安合约账户真实持仓已 100% 清零，与手机 App 完全一致！");
                }
                const clearDoneTs = Date.now();
                try {
                    localStorage.setItem('SAVIOR_POSITIONS_LIVE', '[]');
                    localStorage.setItem('SAVIOR_POSITIONS_SIM', '[]');
                    localStorage.setItem('SAVIOR_POSITIONS', '[]');
                    localStorage.setItem('SAVIOR_LAST_BATCH_CLOSE_TS', String(clearDoneTs));
                } catch (e) {}
                positionsRef.current = [];
                setPositions([]);
                setBinanceRealPositions([]);
                setRawExchangePositions([]);
                fetch('/api/daemon/save-state', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ key: 'positions', data: [], clearedAt: clearDoneTs })
                }).catch(() => {});
            } else {
                // 🚨 仍有部分仓位在币安未能平掉：严禁假装已平仓！立即解除墓地锁并原样回显至“当前持仓”列表！
                const remSyms = finalRemainingPositions.map(p => `${formatCoin(normalizeSymbol(p.symbol))}(${p.side})`).join(', ');
                try {
                    localStorage.removeItem('SAVIOR_LAST_BATCH_CLOSE_TS');
                } catch (e) {}
                finalRemainingPositions.forEach(rem => {
                    const cleanSym = normalizeSymbol(rem.symbol);
                    const lk = `${cleanSym}_${rem.side}`;
                    recentlyClosedPositionsRef.current.delete(lk);
                    recentlyClosedPositionsRef.current.delete(cleanSym);
                    pendingClosesRef.current.delete(lk);
                    pendingClosesRef.current.delete(cleanSym);
                    setManuallyClosedSymbols(prev => {
                        if (!prev.has(cleanSym)) return prev;
                        const next = new Set(prev);
                        next.delete(cleanSym);
                        return next;
                    });
                    simulatorRef.current?.unmarkPositionClosed(cleanSym, rem.side);
                });
                if (simulatorRef.current) {
                    simulatorRef.current.setPositions(finalRemainingPositions);
                    const activeRestored = simulatorRef.current.getPositions();
                    positionsRef.current = activeRestored.length > 0 ? activeRestored : finalRemainingPositions;
                    setPositions(positionsRef.current);
                    setBinanceRealPositions(positionsRef.current);
                    simulatorRef.current.addLog("DANGER", `🚨 [币安权威核验告警] 检测到币安账户仍有 ${finalRemainingPositions.length} 个仓位未能平掉: ${remSyms}！已自动解除屏蔽并在“当前持仓”列表回显，请立即检查或再次点击平仓！`);
                } else {
                    positionsRef.current = finalRemainingPositions;
                    setPositions(finalRemainingPositions);
                    setBinanceRealPositions(finalRemainingPositions);
                }
                saveState('SAVIOR_POSITIONS_LIVE', positionsRef.current);
                saveState('SAVIOR_POSITIONS', positionsRef.current);
                fetch('/api/daemon/save-state', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ key: 'positions', data: positionsRef.current })
                }).catch(() => {});
                audioService.speak(`注意，仍有 ${finalRemainingPositions.length} 个仓位未能平仓，已在持仓列表回显`);
            }

            // Sync real-time positions instantly after order placement
            if ((hasBinancePositions || activeEx === 'BINANCE') && typeof (window as any).triggerApiSync === "function") {
                (window as any).triggerApiSync(true);
            }
            if ((hasOkxPositions || activeEx === 'OKX') && typeof (window as any).triggerOkxSync === "function") {
                (window as any).triggerOkxSync(true);
            }
        } else {
            // Simulated Batch Close
            const clearSimTs = Date.now();
            const simClosedSyms = (positionsRef.current || []).map(p => normalizeSymbol(p.symbol));
            simulatorRef.current?.batchCloseAllPositions('一键全量批量平仓');
            try {
                localStorage.setItem('SAVIOR_POSITIONS_LIVE', '[]');
                localStorage.setItem('SAVIOR_POSITIONS_SIM', '[]');
                localStorage.setItem('SAVIOR_POSITIONS', '[]');
                localStorage.setItem('SAVIOR_LAST_BATCH_CLOSE_TS', String(clearSimTs));
            } catch (e) {}
            positionsRef.current = [];
            setPositions([]);
            setBinanceRealPositions([]);
            fetch('/api/daemon/save-state', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ key: 'positions', data: [], clearedAt: clearSimTs })
            }).catch(() => {});
            try {
                window.dispatchEvent(new CustomEvent('SAVIOR_POSITIONS_CLEARED', { detail: { symbols: simClosedSyms, reasonType: 'PANIC' } }));
            } catch (_) {}
            audioService.speak("全部持仓已平仓", true);
        }
    }, [combinedPositions, binanceRealPositions]);

    const handleUpdateCustomSettings = useCallback((symbol: string, customSettings?: any) => {
        if (symbol === 'GLOBAL_MASTER_TOGGLE' || symbol === 'GLOBAL_CUSTODY_MODE') {
            setSettings(prev => {
                const next = {
                    ...prev,
                    profit: {
                        ...prev.profit,
                        ...customSettings
                    }
                };
                saveState('SAVIOR_SETTINGS', next);
                return next;
            });
            return;
        }

        if (symbol === 'GLOBAL_DEFAULT') {
            setSettings(prev => {
                const next = {
                    ...prev,
                    profit: {
                        ...prev.profit,
                        ...customSettings
                    }
                };
                saveState('SAVIOR_SETTINGS', next);
                return next;
            });
            return;
        }

        const cleanSymbol = normalizeSymbol(symbol);
        setPositions(prev => {
            const next = prev.map(p => normalizeSymbol(p.symbol) === cleanSymbol ? { ...p, customProfitSettings: customSettings } : p);
            const isReal = settingsRef.current.system.realTrading;
            const key = isReal ? 'SAVIOR_POSITIONS_LIVE' : 'SAVIOR_POSITIONS_SIM';
            localStorage.setItem(key, JSON.stringify(next));
            localStorage.setItem('SAVIOR_POSITIONS', JSON.stringify(next));
            return next;
        });
        if (simulatorRef.current) {
            const simPositions = simulatorRef.current.getPositions();
            const updated = simPositions.map(p => normalizeSymbol(p.symbol) === cleanSymbol ? { ...p, customProfitSettings: customSettings } : p);
            simulatorRef.current.setPositions(updated);
            const isReal = settingsRef.current.system.realTrading;
            const key = isReal ? 'SAVIOR_POSITIONS_LIVE' : 'SAVIOR_POSITIONS_SIM';
            localStorage.setItem(key, JSON.stringify(updated));
            localStorage.setItem('SAVIOR_POSITIONS', JSON.stringify(updated));
        }
    }, []);

    const handleBatchOpen = (simSettings: SimulationSettings) => {
        simulatorRef.current?.openBatchPositions('BTCUSDT', 'RANDOM', 5, 100, false, 'BOTH', '24H', 10);
    };

    // 🔒【单币主动刷新与币安/欧易实际持仓/流水对账引擎】
    const handleVerifyPosition = async (position: Position | string) => {
        let cleanSymbol = typeof position === 'string' ? normalizeSymbol(position) : normalizeSymbol(position.symbol);
        if (isMemeScaledCoin(cleanSymbol) && !cleanSymbol.startsWith('1000')) {
            cleanSymbol = '1000' + cleanSymbol;
        }
        const isReal = settingsRef.current.system.realTrading;
        const posExchange: 'BINANCE' | 'OKX' =
            (typeof position !== 'string' ? position.exchange : undefined) ||
            settingsRef.current.system.activeExchange ||
            'BINANCE';
        const isOkxSimulated = !!settingsRef.current.system.okxSimulated;
        const isOkxRoute = posExchange === 'OKX' && (isReal || isOkxSimulated);

        if (!isReal && !isOkxRoute) {
            // 模拟模式：核对本地交易记录与持仓开仓价
            if (typeof position !== 'string') {
                simulatorRef.current?.verifyPosition(position, tradeLogs);
                simulatorRef.current?.addLog('INFO', `ℹ️ [模拟模式] 已核验 ${cleanSymbol} 模拟仓位开仓均价与本地交易记录`);
            } else {
                const simPos = simulatorRef.current?.getPositions().find(p => normalizeSymbol(p.symbol) === cleanSymbol || normalizeSymbol(p.symbol) === normalizeSymbol(position));
                if (simPos) {
                    simulatorRef.current?.verifyPosition(simPos, tradeLogs);
                    simulatorRef.current?.addLog('INFO', `ℹ️ [模拟模式] 已核验 ${cleanSymbol} 模拟仓位开仓均价与本地交易记录`);
                } else {
                    simulatorRef.current?.addLog('INFO', `ℹ️ [模拟模式] 已查询 ${cleanSymbol}：当前本地无此币模拟持仓记录`);
                }
            }
            return;
        }

        if (isOkxRoute) {
            const okxApiKey = settingsRef.current.system.okxApiKey;
            const okxApiSecret = settingsRef.current.system.okxApiSecret;
            const okxPassphrase = settingsRef.current.system.okxPassphrase;
            if (!okxApiKey || !okxApiSecret || !okxPassphrase) {
                simulatorRef.current?.addLog('WARNING', `⚠️ [单币对账] 欧易 (${isOkxSimulated ? '模拟盘' : '实盘'}) 已开启，但未配置完整欧易 API 密钥与 Passphrase`);
                return;
            }
            simulatorRef.current?.addLog('INFO', `🔄 [欧易单币主动对账] 正在向欧易${isOkxSimulated ? '模拟盘' : '实盘'}核对 ${cleanSymbol} 的真实 SWAP 持仓...`);
            try {
                const okxRes = await fetch('/api/okx/account', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        apiKey: okxApiKey,
                        apiSecret: okxApiSecret,
                        passphrase: okxPassphrase,
                        isSimulated: isOkxSimulated
                    })
                }).then(r => r.json()).catch(err => ({ success: false, error: err.message || err }));

                if (okxRes && okxRes.success && Array.isArray(okxRes.activePositions)) {
                    const matched = okxRes.activePositions
                        .filter((p: any) => normalizeSymbol(String(p.symbol || '')) === cleanSymbol && Number(p.amount || 0) > 0.000001)
                        .map((p: any) => ({ ...p, exchange: 'OKX' as const }));

                    if (simulatorRef.current) {
                        const currentPositions = simulatorRef.current.getPositions();
                        const otherPositions = currentPositions.filter(
                            p => !(normalizeSymbol(p.symbol) === cleanSymbol && (p.exchange || 'BINANCE') === 'OKX')
                        );
                        if (matched.length > 0) {
                            const combined = [...otherPositions, ...matched];
                            simulatorRef.current.setPositions(combined);
                            const enriched = simulatorRef.current.getPositions();
                            setBinanceRealPositions(enriched);
                            setPositions(enriched);
                            matched.forEach((mp: any) => {
                                simulatorRef.current?.addLog('SUCCESS', `🟢 [欧易单币对账成功] 持有 ${cleanSymbol} ${mp.side} | 数量: ${mp.amount} | 开仓均价: ${mp.entryPrice} | 浮盈: ${mp.unrealizedPnL >= 0 ? '+' : ''}${Number(mp.unrealizedPnL || 0).toFixed(4)} USDT`);
                            });
                            audioService.speak(`${cleanSymbol}已同步欧易持仓`);
                        } else {
                            simulatorRef.current.addLog('INFO', `⚪ [欧易单币对账反馈] 欧易实际持仓为 0：${cleanSymbol} 当前无 SWAP 持仓`);
                            const existing = currentPositions.find(p => normalizeSymbol(p.symbol) === cleanSymbol && (p.exchange || 'BINANCE') === 'OKX');
                            const isRecentlyOpened = existing && existing.entryTime && (Date.now() - existing.entryTime < 30000);
                            if (existing && !isRecentlyOpened) {
                                simulatorRef.current.setPositions(otherPositions);
                                const enriched = simulatorRef.current.getPositions();
                                setBinanceRealPositions(enriched);
                                setPositions(enriched);
                                simulatorRef.current.addLog('WARNING', `⚠️ [欧易单币对账校准] 检测到 ${cleanSymbol} 在欧易实际持仓为 0，已同步清理本地悬空持仓`);
                            }
                        }
                    }
                } else {
                    const err = okxRes?.error || '欧易账户查询异常';
                    simulatorRef.current?.addLog('WARNING', `⚠️ [欧易单币对账提示] ${err}`);
                }
            } catch (e: any) {
                simulatorRef.current?.addLog('DANGER', `🚨 [欧易单币对账失败] 主动刷新异常: ${e.message || e}`);
            }
            return;
        }

        const apiKey = settingsRef.current.system.binanceApiKey;
        const apiSecret = settingsRef.current.system.binanceApiSecret;
        if (!apiKey || !apiSecret) {
            simulatorRef.current?.addLog('WARNING', `⚠️ [单币对账] 实盘模式已开启，但未配置有效的 API 密钥，无法向币安拉取实盘数据`);
            return;
        }

        simulatorRef.current?.addLog('INFO', `🔄 [单币主动对账] 正在向币安交易所核对 ${cleanSymbol} 的实际持仓数据与成交流水...`);

        try {
            // 并发双通道穿透：单币持仓 (/api/binance/symbol-position) + 单币成交流水 (/api/binance/fast-user-trades)
            const [posRes, tradeRes] = await Promise.all([
                fetch("/api/binance/symbol-position", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ apiKey, apiSecret, symbol: cleanSymbol })
                }).then(r => r.json()).catch(err => ({ success: false, error: err.message || err })),
                
                fetch("/api/binance/fast-user-trades", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ apiKey, apiSecret, symbol: cleanSymbol, limit: 50 })
                }).then(r => r.json()).catch(err => ({ success: false, error: err.message || err }))
            ]);

            // 1. 处理最新成交记录并自动补齐交易日志
            if (tradeRes && tradeRes.success && Array.isArray(tradeRes.trades) && tradeRes.trades.length > 0) {
                if (simulatorRef.current) {
                    simulatorRef.current.reconcileRealTradesFromBinance(tradeRes.trades);
                    setTradeLogs([...simulatorRef.current.tradeLogs]);
                    tradeLogsRef.current = [...simulatorRef.current.tradeLogs];
                }
            }

            // 2. 处理单币实际持仓
            if (posRes && posRes.success && Array.isArray(posRes.positions)) {
                // 筛选非零真实持仓
                const activeBinancePositions = posRes.positions.filter((p: any) => {
                    const amt = parseFloat(p.positionAmt || "0");
                    return Math.abs(amt) > 0.000001;
                });

                if (activeBinancePositions.length > 0) {
                    // 币安实际持有该币仓位，精准构建持仓对象
                    const incomingPositions: Position[] = [];
                    for (const bp of activeBinancePositions) {
                        const amt = Math.abs(parseFloat(bp.positionAmt || "0"));
                        const side = (bp.positionSide === 'LONG' || (bp.positionSide === 'BOTH' && parseFloat(bp.positionAmt) > 0)) 
                            ? PositionSide.LONG 
                            : PositionSide.SHORT;
                        const entryPrice = parseFloat(bp.entryPrice || "0");
                        const unPnl = parseFloat(bp.unRealizedProfit || "0");
                        const markPrice = parseFloat(bp.markPrice || "0") || entryPrice;
                        const liqPrice = parseFloat(bp.liquidationPrice || "0");
                        const leverage = parseFloat(bp.leverage || "20");
                        const maintMargin = parseFloat(bp.maintMargin || "0");
                        const totalVal = (amt * (entryPrice || markPrice)).toFixed(2);

                        incomingPositions.push({
                            entryId: `${cleanSymbol}_${side}_REAL_${Date.now()}`,
                            symbol: cleanSymbol,
                            side,
                            amount: amt,
                            entryPrice,
                            markPrice,
                            liquidationPrice: liqPrice,
                            unrealizedPnL: unPnl,
                            unrealizedPnLPercentage: (entryPrice > 0) ? (unPnl / (amt * entryPrice)) * 100 : 0,
                            leverage,
                            maintMargin,
                            entryTime: Date.now(),
                            exchange: 'BINANCE'
                        } as Position);

                        simulatorRef.current?.addLog('SUCCESS', `🟢 [单币对账成功] 币安实际持有 ${cleanSymbol} ${side} | 数量: ${amt} (约 ${totalVal} USDT) | 开仓均价: ${entryPrice} | 浮动盈亏: ${unPnl >= 0 ? '+' : ''}${unPnl.toFixed(4)} USDT | 已精准同步持仓与流水！`);
                    }

                    // 保留其他币种与其他交易所持仓不变，仅更新/替换该指定币种的币安真实持仓
                    if (simulatorRef.current) {
                        const currentPositions = simulatorRef.current.getPositions();
                        const otherPositions = currentPositions.filter(p => !(normalizeSymbol(p.symbol) === cleanSymbol && (p.exchange || 'BINANCE') === 'BINANCE'));
                        const combined = [...otherPositions, ...incomingPositions];
                        simulatorRef.current.setPositions(combined);
                        const enriched = simulatorRef.current.getPositions();
                        setBinanceRealPositions(enriched);
                        setPositions(enriched);
                    }
                    audioService.speak(`${cleanSymbol}已同步币安持仓`);
                } else {
                    // 币安实际持仓为 0
                    simulatorRef.current?.addLog('INFO', `⚪ [单币对账反馈] 币安实际持仓为 0：${cleanSymbol} 当前无实盘持仓 (此前开仓请求未在交易所成交或已平仓)`);
                    
                    // 检查本地若存在超过 30 秒的悬空持仓，则同步校准清理
                    if (simulatorRef.current) {
                        const existing = simulatorRef.current.getPositions().find(p => normalizeSymbol(p.symbol) === cleanSymbol && (p.exchange || 'BINANCE') === 'BINANCE');
                        const isRecentlyOpened = existing && existing.entryTime && (Date.now() - existing.entryTime < 30000);
                        if (existing && !isRecentlyOpened) {
                            simulatorRef.current.removePositionLocally(cleanSymbol, existing.side);
                            const enriched = simulatorRef.current.getPositions();
                            setBinanceRealPositions(enriched);
                            setPositions(enriched);
                            simulatorRef.current.addLog('WARNING', `⚠️ [单币对账校准] 检测到 ${cleanSymbol} 在币安实际持仓为 0，已同步清理本地悬空持仓`);
                        }
                    }
                }
            } else {
                const err = posRes?.error || "未知网络异常";
                simulatorRef.current?.addLog('WARNING', `⚠️ [单币对账提示] 查询币安持仓响应异常: ${err}，已触发后台对账通道`);
                if (typeof (window as any).triggerApiSync === "function") {
                    (window as any).triggerApiSync(true, cleanSymbol);
                }
            }
        } catch (e: any) {
            simulatorRef.current?.addLog('DANGER', `🚨 [单币对账失败] 主动刷新异常: ${e.message || e}`);
        }
    };

    // 🔒【全账户成交流水主动对账与补齐（全面覆盖手机APP/外部程序/本系统开平仓）】
    const handleSyncAllTrades = async () => {
        const apiKey = settingsRef.current.system.binanceApiKey;
        const apiSecret = settingsRef.current.system.binanceApiSecret;
        if (!apiKey || !apiSecret || !settingsRef.current.system.realTrading) return;

        try {
            const currentPositions = simulatorRef.current ? simulatorRef.current.getPositions() : [];
            const recentSymbols = simulatorRef.current 
                ? simulatorRef.current.tradeLogs.slice(0, 15).map(l => l.symbol).filter(Boolean)
                : [];
            const targetSymbols = Array.from(new Set([
                ...currentPositions.map(p => p.symbol),
                ...recentSymbols,
                ...(tradeLogSearchSymbol ? [tradeLogSearchSymbol] : []),
                'SCRUSDT' // 确保手机APP开仓币种必定被全覆盖对账
            ].filter(Boolean))).slice(0, 25);

            if (targetSymbols.length === 0) return;

            simulatorRef.current?.addLog('INFO', `🔄 [流水对账] 正在向币安抓取最新成交流水 (覆盖手机APP/外部程序开仓)...`);

            const tradeResp = await fetch("/api/binance/user-trades", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    apiKey,
                    apiSecret,
                    symbols: targetSymbols,
                    startTime: Math.max(
                        simulatorRef.current?.clearedTradeLogsTimestamp || 0,
                        Date.now() - ((settingsRef.current.system.syncHistoryLookbackHours || 1) * 3600000) // 可配置流水回溯（默认1小时），提升对账速度
                    ),
                    limit: 50
                })
            });

            if (tradeResp.ok) {
                const tradeJson = await tradeResp.json();
                if (tradeJson && tradeJson.success && Array.isArray(tradeJson.trades) && tradeJson.trades.length > 0) {
                    if (simulatorRef.current) {
                        simulatorRef.current.reconcileRealTradesFromBinance(tradeJson.trades);
                        setTradeLogs([...simulatorRef.current.tradeLogs]);
                        tradeLogsRef.current = [...simulatorRef.current.tradeLogs];
                        setPositions([...simulatorRef.current.getPositions()]);
                        setBinanceRealPositions([...simulatorRef.current.getPositions()]);
                    }
                }
            }
        } catch (e: any) {
            console.warn("[AllTrades Sync] Failed to sync user trades:", e);
        }
    };

    const handleManualHedge = async (position: Position) => {
        const cleanSymbol = normalizeSymbol(position.symbol);
        const hedgeSide = position.side === PositionSide.LONG ? PositionSide.SHORT : PositionSide.LONG;
        const posExchange: 'BINANCE' | 'OKX' = position.exchange || settingsRef.current.system.activeExchange || 'BINANCE';
        const isReal = settings.system.realTrading;
        const isOkxSimulated = !!settings.system.okxSimulated;
        const isOkxRoute = posExchange === 'OKX' && (isReal || isOkxSimulated);
        const isBinanceRoute = posExchange === 'BINANCE' && isReal;
        
        // Prevent manual hedge duplication
        if (simulatorRef.current) {
            const activePositions = simulatorRef.current.getPositions();
            const existingHedge = activePositions.find(p => 
                normalizeSymbol(p.symbol) === cleanSymbol && 
                p.side === hedgeSide &&
                (p.exchange || 'BINANCE') === posExchange
            );
            if (existingHedge) {
                alert(`🛡️ [手动对冲拦截] 该品种 (${posExchange}) 已存在 ${hedgeSide} 方向的对冲单，请勿重复开仓！`);
                return;
            }
        }

        let activeHedgeRatio = settings.hedging?.hedgeRatio || 100;
        if (settings.stopLoss?.hedgeProfitClear) {
            activeHedgeRatio = settings.stopLoss?.hedgeOpenRatio || 100;
        } else if (settings.stopLoss?.callbackProfitClear) {
            activeHedgeRatio = settings.stopLoss?.callbackHedgeRatio || 100;
        }
        
        const livePrice = resolvePrice(position.symbol, realPrices, position.markPrice || position.entryPrice);
        const originalQty = position.initialAmount !== undefined ? position.initialAmount : position.amount;
        const initialCostUsdt = originalQty * (position.entryPrice || livePrice);
        const hedgeAmountUsdt = initialCostUsdt * (activeHedgeRatio / 100);

        if (isOkxRoute || isBinanceRoute) {
            const apiKey = isOkxRoute ? settings.system.okxApiKey : settings.system.binanceApiKey;
            const apiSecret = isOkxRoute ? settings.system.okxApiSecret : settings.system.binanceApiSecret;
            const okxPassphrase = settings.system.okxPassphrase;
            if (!apiKey || !apiSecret || (isOkxRoute && !okxPassphrase)) {
                alert(`错误: ${isOkxRoute ? '欧易 (OKX)' : '币安'}交易已激活，但未配置完整 API 密钥${isOkxRoute ? '与 Passphrase' : ''}！`);
                if (simulatorRef.current) {
                    simulatorRef.current.addLog("DANGER", `手动对冲失败: 未配置 ${posExchange} API 密钥`);
                }
                return;
            }

            const exLabel = isOkxRoute ? (isOkxSimulated ? '欧易模拟盘' : '欧易实盘') : '币安实盘';
            if (simulatorRef.current) {
                const estQty = (hedgeAmountUsdt / (livePrice || 1)).toFixed(4);
                simulatorRef.current.addLog("INFO", `⚡ [${exLabel}手动对冲] 【手动操作】|【防爆对冲开仓】|【防爆对冲仓位】| 币种: ${formatCoin(cleanSymbol)} | 方向: ${hedgeSide === 'LONG' ? '买入做多 (LONG)' : '卖出做空 (SHORT)'} | 委托数量: ${estQty} | 委托金额: ${hedgeAmountUsdt.toFixed(2)} USDT`);
            }

            try {
                const response = isOkxRoute
                    ? await fetch("/api/okx/order", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            apiKey,
                            apiSecret,
                            passphrase: okxPassphrase,
                            isSimulated: isOkxSimulated,
                            symbol: cleanSymbol,
                            side: hedgeSide,
                            action: "OPEN",
                            amountUsdt: hedgeAmountUsdt,
                            leverage: position.leverage || settings.system.defaultLeverage || 20
                        })
                    })
                    : await fetch("/api/binance/order", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            apiKey,
                            apiSecret,
                            symbol: cleanSymbol,
                            side: hedgeSide,
                            action: "OPEN",
                            amountUsdt: hedgeAmountUsdt,
                            isManual: true,
                            isHedge: true,
                            reason: `用户手动防爆对冲开仓 (${hedgeSide === 'LONG' ? '做多' : '做空'})`
                        })
                    });

                const resData = await response.json();
                if (response.ok && resData.success) {
                    if (simulatorRef.current) {
                        if (resData.orderId) {
                            simulatorRef.current.registerExecutedOrderId(resData.orderId);
                        }
                        const hedgePrice = resData.price || livePrice;
                        const hedgeQty = Number(resData.qty || (hedgeAmountUsdt / hedgePrice) || 0);
                        const hedgeUsdt = (hedgeQty * hedgePrice).toFixed(2);
                        simulatorRef.current.addLog("SUCCESS", `⚡ [${exLabel}确认] 【手动操作】|【防爆对冲开仓】|【防爆对冲仓位】| 币种: ${formatCoin(cleanSymbol)} | 方向: ${hedgeSide === 'LONG' ? '买入做多 (LONG)' : '卖出做空 (SHORT)'} | 成交均价: ${hedgePrice} USDT | 成交数量: ${hedgeQty.toFixed(4)} | 成交金额: ${hedgeUsdt} USDT | 订单号: ${resData.orderId}`);
                    }
                    audioService.speak("手动对冲成功");

                    if (isOkxRoute && typeof (window as any).triggerOkxSync === "function") {
                        (window as any).triggerOkxSync(true);
                    } else if (!isOkxRoute && typeof (window as any).triggerApiSync === "function") {
                        (window as any).triggerApiSync();
                    }

                    if (simulatorRef.current) {
                        const simPositions = simulatorRef.current.getPositions();
                        const found = simPositions.find(p => p.entryId === position.entryId);
                        if (found) {
                            found.isHedged = true;
                            if ('isUnshackled' in found) {
                                delete (found as any).isUnshackled;
                            }
                        }
                        
                        const entryId = 'HEDGE_' + Date.now().toString() + '_' + Math.random().toString(36).substring(2, 9);
                        const hedgePrice = resData.price || livePrice;
                        const hedgeQty = resData.qty || (hedgeAmountUsdt / hedgePrice);
                        const newHedge: Position = {
                            symbol: position.symbol,
                            side: hedgeSide,
                            amount: hedgeQty,
                            entryPrice: hedgePrice,
                            markPrice: hedgePrice,
                            liquidationPrice: hedgeSide === PositionSide.LONG ? hedgePrice * 0.5 : hedgePrice * 1.5,
                            unrealizedPnL: 0,
                            unrealizedPnLPercentage: 0,
                            entryId,
                            entryTime: Date.now(),
                            isHedged: true,
                            mainPositionId: position.entryId,
                            triggerReason: '手动点击对冲',
                            correlationId: position.correlationId,
                            reopenCount: position.reopenCount,
                            exchange: posExchange
                        };
                        
                        // Add single unified TradeLog for the hedge position BEFORE setPositions to prevent duplicate creation
                        const manualHedgeLog: TradeLog = {
                            symbol: cleanSymbol,
                            entry_id: entryId,
                            status: 'OPEN',
                            is_hedge: true,
                            log_role: 'HEDGE_OPEN',
                            main_entry_id: position.entryId,
                            entry_timestamp: Date.now(),
                            direction: hedgeSide,
                            cost_usdt: hedgeAmountUsdt,
                            entry_price: hedgePrice,
                            current_amount: hedgeQty,
                            correlationId: position.correlationId,
                            reopenCount: position.reopenCount,
                            events: [{
                                timestamp: Date.now(),
                                action: `防爆对冲开仓 (${hedgeSide})`,
                                price: hedgePrice,
                                amount: hedgeQty,
                                reason: '手动对冲开仓'
                            }]
                        };
                        simulatorRef.current.tradeLogs.unshift(manualHedgeLog);
                        setTradeLogs(prev => [manualHedgeLog, ...prev]);

                        // Add sub-event to main position log if it exists
                        const mainLog = simulatorRef.current.tradeLogs.find(l => l.entry_id === position.entryId);
                        if (mainLog) {
                            if (!mainLog.events) mainLog.events = [];
                            mainLog.events.push({
                                timestamp: Date.now(),
                                action: `对冲开启 (${hedgeSide})`,
                                price: hedgePrice,
                                amount: hedgeQty,
                                reason: '手动对冲开仓'
                            });
                        }

                        simPositions.push(newHedge);
                        simulatorRef.current.setPositions(simPositions);
                        const updatedPositions = simulatorRef.current.getPositions();
                        simulatorRef.current.emitUpdate(true);
                        setPositions([...updatedPositions]);
                        setBinanceRealPositions([...updatedPositions]);

                        if (isOkxRoute && typeof (window as any).triggerOkxSync === "function") {
                            (window as any).triggerOkxSync(true);
                        } else if (!isOkxRoute && typeof (window as any).triggerApiSync === "function") {
                            (window as any).triggerApiSync(true, cleanSymbol, false, resData?.orderId);
                        }
                    }
                } else {
                    const errMsg = resData.error || "未知交易所错误";
                    if (simulatorRef.current) {
                        simulatorRef.current.addLog("DANGER", `⚡ [${exLabel}] 手动对冲失败: ${errMsg}`);
                    }
                    alert(`${exLabel}手动对冲失败:\n${errMsg}`);
                }
            } catch (e: any) {
                if (simulatorRef.current) {
                    simulatorRef.current.addLog("DANGER", `⚡ [${exLabel}] 手动对冲网络异常: ${e.message || e}`);
                }
                alert(`${exLabel}手动对冲网络异常:\n${e.message || e}`);
            }
        } else {
            if (simulatorRef.current) {
                simulatorRef.current.addLog("INFO", `[模拟对冲] 手动触发对冲: ${cleanSymbol} ${hedgeSide} | 金额: ${hedgeAmountUsdt.toFixed(2)} U`);
                simulatorRef.current.openHedgePosition(position, hedgeSide, hedgeAmountUsdt, livePrice, '手动对冲');
                setPositions([...simulatorRef.current.getPositions()]);
            }
        }
    };

    // 🔒 [手动断臂求生：砍仓]
    const handleManualAmputate = async (position: Position) => {
        const cleanSymbol = normalizeSymbol(position.symbol);
        const cutRatio = settingsRef.current.stopLoss?.amputationRatio || 50;
        const currentAmount = position.amount;
        if (currentAmount <= 0.0001) {
            alert(`⚠️ [手动砍仓拦截] ${cleanSymbol} 当前持仓数量为0或过小，无法砍仓！`);
            return;
        }
        const cutAmount = currentAmount * (cutRatio / 100);
        const posExchange: 'BINANCE' | 'OKX' = position.exchange || settingsRef.current.system.activeExchange || 'BINANCE';
        const shouldDispatch = settingsRef.current.system.realTrading || (posExchange === 'OKX' && !!settingsRef.current.system.okxSimulated);
        
        if (shouldDispatch) {
            simulatorRef.current?.addLog("INFO", `⚡ [手动断臂求生] 正在向${posExchange === 'OKX' ? '欧易' : '币安'}发送市价砍仓请求: ${cleanSymbol} ${position.side} | 削减比例: ${cutRatio}% | 数量: ${cutAmount.toFixed(4)}...`);
            audioService.speak(`${cleanSymbol}手动断臂砍仓`);
            await handleAutoClose(position, `3. 手动断臂求生: 交易员手动砍仓 ${cutRatio}%`, cutAmount, cutRatio, true);
        } else {
            if (simulatorRef.current) {
                simulatorRef.current.amputate(position, cutRatio, `3. 手动断臂求生: 交易员手动砍仓 ${cutRatio}%`, true);
                const updated = simulatorRef.current.getPositions();
                setPositions(updated);
                setTradeLogs([...simulatorRef.current.tradeLogs]);
                simulatorRef.current.addLog("SUCCESS", `⚡ [模拟断臂求生] 手动砍仓完成: ${cleanSymbol} ${position.side} | 削减: ${cutRatio}% | 数量: ${cutAmount.toFixed(4)} | 亏损已记入负债池并开启回踩补仓`);
            }
            audioService.speak(`${cleanSymbol}已手动砍仓`);
        }
    };

    // 🔒 [手动断臂求生：补仓]
    const handleManualRefill = async (
        position: Position,
        refillOptionsOrUsdt?: { customQty?: number; tier?: 1 | 2 | 3 } | number
    ) => {
        const cleanSymbol = normalizeSymbol(position.symbol);
        const posExchange: 'BINANCE' | 'OKX' = position.exchange || settingsRef.current.system.activeExchange || 'BINANCE';
        const allPositions = simulatorRef.current ? simulatorRef.current.getPositions() : positions;
        const opposingPos = allPositions.find(p => normalizeSymbol(p.symbol) === cleanSymbol && p.side !== position.side && (p.exchange || 'BINANCE') === posExchange);
        
        const customQty = (refillOptionsOrUsdt && typeof refillOptionsOrUsdt === 'object' && typeof refillOptionsOrUsdt.customQty === 'number' && refillOptionsOrUsdt.customQty > 0)
            ? refillOptionsOrUsdt.customQty
            : 0;
        const customTier = (refillOptionsOrUsdt && typeof refillOptionsOrUsdt === 'object') ? refillOptionsOrUsdt.tier : undefined;

        let refillAmount = customQty;
        if (refillAmount <= 0) {
            refillAmount = position.amputatedAmount || 0;
            if (refillAmount <= 0.0001 && opposingPos && opposingPos.amount > position.amount) {
                refillAmount = opposingPos.amount - position.amount;
            }
            if (refillAmount <= 0.0001) {
                refillAmount = position.amount > 0 ? position.amount : 0;
            }
        }

        if (refillAmount <= 0.00001) {
            alert(`⚠️ [手动补仓提示] ${cleanSymbol} 未检测到有效补仓数量！`);
            return;
        }

        const tierLabelSuffix = customTier ? ` (第${customTier}级)` : '';
        const manualRefillReason = `3. 手动断臂求生: 交易员手动回踩补仓${tierLabelSuffix}`;

        const shouldDispatch = settingsRef.current.system.realTrading || (posExchange === 'OKX' && !!settingsRef.current.system.okxSimulated);
        if (shouldDispatch) {
            simulatorRef.current?.addLog("INFO", `⚡ [手动断臂求生${tierLabelSuffix}] 正在向${posExchange === 'OKX' ? '欧易' : '币安'}发送市价补仓请求: ${cleanSymbol} ${position.side} | 补仓数量: ${refillAmount.toFixed(4)}...`);
            audioService.speak(`${cleanSymbol}手动回踩补仓`);
            await handleAutoOpenRefill(position, refillAmount, manualRefillReason, true);
        } else {
            if (simulatorRef.current) {
                if (!position.amputatedAmount) {
                    position.amputatedAmount = refillAmount;
                }
                simulatorRef.current.refill(position, manualRefillReason, refillAmount, true);
                const updated = simulatorRef.current.getPositions();
                setPositions(updated);
                setTradeLogs([...simulatorRef.current.tradeLogs]);
                simulatorRef.current.addLog("SUCCESS", `⚡ [模拟断臂求生${tierLabelSuffix}] 手动回踩补仓完成: ${cleanSymbol} ${position.side} | 补仓数量: ${refillAmount.toFixed(4)}`);
            }
            audioService.speak(`${cleanSymbol}已手动补仓`);
        }
    };

    // 🔒 [手动断臂求生：成对清仓]
    const handleManualClosePair = async (position: Position) => {
        const cleanSymbol = normalizeSymbol(position.symbol);
        const posExchange: 'BINANCE' | 'OKX' = position.exchange || settingsRef.current.system.activeExchange || 'BINANCE';
        const allPositions = simulatorRef.current ? simulatorRef.current.getPositions() : positions;
        const opposingPos = allPositions.find(p => normalizeSymbol(p.symbol) === cleanSymbol && p.side !== position.side && (p.exchange || 'BINANCE') === posExchange);
        
        audioService.speak(`${cleanSymbol}手动成对清仓`);
        simulatorRef.current?.addLog("INFO", `⚡ [手动断臂求生] 正在对 ${cleanSymbol} (${posExchange}) 执行成对双向清仓...`);

        const shouldDispatch = settingsRef.current.system.realTrading || (posExchange === 'OKX' && !!settingsRef.current.system.okxSimulated);
        if (shouldDispatch) {
            const promises: Promise<any>[] = [];
            if (opposingPos && opposingPos.amount > 0.0001) {
                promises.push(handleClosePosition(opposingPos.symbol, opposingPos.side, opposingPos.exchange || posExchange));
            }
            if (position.amount > 0.0001) {
                promises.push(handleClosePosition(position.symbol, position.side, position.exchange || posExchange));
            }
            await Promise.all(promises);
            if (simulatorRef.current) {
                simulatorRef.current.closePair(position.entryId, opposingPos ? opposingPos.entryId : '', '3. 手动断臂求生: 交易员手动成对清仓');
                const updated = simulatorRef.current.getPositions();
                setBinanceRealPositions(updated);
                setPositions(updated);
                setTradeLogs([...simulatorRef.current.tradeLogs]);
            }
            if (posExchange === 'OKX' && typeof (window as any).triggerOkxSync === "function") {
                (window as any).triggerOkxSync(true);
            } else if (posExchange === 'BINANCE' && typeof (window as any).triggerApiSync === "function") {
                (window as any).triggerApiSync(true, cleanSymbol);
            }
        } else {
            if (simulatorRef.current) {
                simulatorRef.current.closePair(position.entryId, opposingPos ? opposingPos.entryId : '', '3. 手动断臂求生: 交易员手动成对清仓');
                const updated = simulatorRef.current.getPositions();
                setPositions(updated);
                setTradeLogs([...simulatorRef.current.tradeLogs]);
            }
        }
    };

    const handleApplyRecommendation = (rec: any) => {
        simulatorRef.current?.applyStrategyRecommendation(rec);
        setRecommendation(null);
    };

    // Periodic persistence (Dirty-checked + debounced idle writes to eliminate 5s 8x sync JSON blocking)
    useEffect(() => {
        let lastSyncedDaemonEmpty = false;
        let lastDaemonSyncAt = 0;
        let lastSavedIsReal: boolean | null = null;
        let lastSavedAccount: any = null;
        let lastSavedPositions: any = null;
        let lastSavedTradeLogs: any = null;
        let lastSavedLogs: any = null;
        let lastSavedSettings: any = null;
        let lastSavedDaemonPositions: any = null;

        const interval = setInterval(() => {
            const now = Date.now();
            const isReal = settingsRef.current.system.realTrading;
            const modeChanged = lastSavedIsReal !== isReal;
            lastSavedIsReal = isReal;

            // Determine active keys
            const accountKey = isReal ? 'SAVIOR_ACCOUNT_LIVE' : 'SAVIOR_ACCOUNT_SIM';
            const positionsKey = isReal ? 'SAVIOR_POSITIONS_LIVE' : 'SAVIOR_POSITIONS_SIM';
            const tradeLogsKey = isReal ? 'SAVIOR_TRADELOGS_LIVE' : 'SAVIOR_TRADELOGS_SIM';

            let persistedAny = false;

            if (modeChanged || accountRef.current !== lastSavedAccount) {
                lastSavedAccount = accountRef.current;
                saveStateDebounced(accountKey, accountRef.current, 1000);
                saveStateDebounced('SAVIOR_ACCOUNT', accountRef.current, 1000);
                persistedAny = true;
            }

            const currentPosList = positionsRef.current || [];
            if (modeChanged || currentPosList !== lastSavedPositions) {
                lastSavedPositions = currentPosList;
                saveStateDebounced(positionsKey, currentPosList, 1000);
                saveStateDebounced('SAVIOR_POSITIONS', currentPosList, 1000);
                persistedAny = true;
            }

            if (modeChanged || tradeLogsRef.current !== lastSavedTradeLogs) {
                lastSavedTradeLogs = tradeLogsRef.current;
                saveStateDebounced(tradeLogsKey, tradeLogsRef.current, 1200, 800);
                saveStateDebounced('SAVIOR_TRADELOGS', tradeLogsRef.current, 1200, 800);
                persistedAny = true;
            }

            if (logsRef.current !== lastSavedLogs) {
                lastSavedLogs = logsRef.current;
                saveStateDebounced('SAVIOR_LOGS', logsRef.current, 1500, 150);
                persistedAny = true;
            }

            if (settingsRef.current !== lastSavedSettings) {
                lastSavedSettings = settingsRef.current;
                saveStateDebounced('SAVIOR_SETTINGS', settingsRef.current, 1000);
                persistedAny = true;
            }

            if (persistedAny) {
                recordFlightActionThrottled('STATE_PERSIST_START', {
                    source: 'App:periodicPersist',
                    posCount: currentPosList.length,
                    tradeLogCount: tradeLogsRef.current?.length || 0
                }, 30000);
            }

            // 🛡️ 服务端物理磁盘双轨落盘备份 (/data/positions.json)
            // 仅当持仓变化（或每 30 秒心跳同步一次活跃持仓），以及持仓归零未同步时同步服务端，减少无效全量序列化
            const posDirtyForDaemon = currentPosList !== lastSavedDaemonPositions || (currentPosList.length > 0 && now - lastDaemonSyncAt > 30000);
            if (!isGatewayRateLimited() && ((currentPosList.length > 0 && posDirtyForDaemon) || (currentPosList.length === 0 && !lastSyncedDaemonEmpty))) {
                lastSavedDaemonPositions = currentPosList;
                lastDaemonSyncAt = now;
                lastSyncedDaemonEmpty = currentPosList.length === 0;
                try {
                    fetch('/api/daemon/save-state', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            key: 'positions',
                            data: currentPosList,
                            clearedAt: currentPosList.length === 0 ? now : undefined
                        })
                    }).then((res) => {
                        if (res.status === 429) {
                            markGatewayRateLimited(res, 15000, 60000);
                            lastSavedDaemonPositions = null;
                        }
                    }).catch(() => {});
                } catch (_) {}
            }
        }, 5000);
        
        // Immediate persistence on unload
        const handleBeforeUnload = () => {
            const isReal = settingsRef.current.system.realTrading;
            
            const accountKey = isReal ? 'SAVIOR_ACCOUNT_LIVE' : 'SAVIOR_ACCOUNT_SIM';
            const positionsKey = isReal ? 'SAVIOR_POSITIONS_LIVE' : 'SAVIOR_POSITIONS_SIM';
            const tradeLogsKey = isReal ? 'SAVIOR_TRADELOGS_LIVE' : 'SAVIOR_TRADELOGS_SIM';
            
            const currentPosList = positionsRef.current || [];
            saveState(accountKey, accountRef.current);
            saveState(positionsKey, currentPosList);
            saveState(tradeLogsKey, tradeLogsRef.current, 800);
            
            saveState('SAVIOR_ACCOUNT', accountRef.current);
            saveState('SAVIOR_POSITIONS', currentPosList);
            saveState('SAVIOR_TRADELOGS', tradeLogsRef.current, 800);
            
            saveState('SAVIOR_LOGS', logsRef.current, 150);
            saveState('SAVIOR_SETTINGS', settingsRef.current);

            try {
                const payload = JSON.stringify({
                    key: 'positions',
                    data: currentPosList,
                    clearedAt: currentPosList.length === 0 ? Date.now() : undefined
                });
                const blob = new Blob([payload], { type: 'application/json' });
                navigator.sendBeacon('/api/daemon/save-state', blob);
            } catch (_) {}
        };
        window.addEventListener('beforeunload', handleBeforeUnload);
        
        return () => {
            clearInterval(interval);
            window.removeEventListener('beforeunload', handleBeforeUnload);
        };
    }, []); // Run once at mount

    // --- NETWORK STATUS LOGGING & AUTO-RECOVERY ---
    const prevNetworkStatusRef = useRef(networkStatus);
    useEffect(() => {
        if (networkStatus !== prevNetworkStatusRef.current) {
            if (networkStatus === 'disconnected') {
                handleLog('DANGER', '行情连接延迟，系统正在尝试自动重连...');
                audioService.speak("提示：行情网络延迟，正在尝试后台自动重连", true);
                audioService.playAlert();
            } else if (networkStatus === 'healthy' && prevNetworkStatusRef.current === 'disconnected') {
                handleLog('SUCCESS', '行情连接已恢复正常');
                audioService.speak("网络已恢复", true);
                triggerNetworkRecoverySnapshotSyncRef.current('行情网络重连');
            }
            prevNetworkStatusRef.current = networkStatus;
        }
    }, [networkStatus, handleLog]);

    // --- AUTO-REFRESH ON PROLONGED DISCONNECTION (REMOVED) ---
    // Prevented auto-reloading to avoid white screens when network is down. 
    // The system will just pause and wait for reconnection.

    // Update settings in simulator when they change in UI
    useEffect(() => {
        if(simulatorRef.current) {
            simulatorRef.current.updateSettings(settings);
        }
    }, [settings]);

    // 同步当前活跃持仓到独立 K 线数据库（预存 300 根信号/通用周期 K 线并守护 WS 广播流）
    useEffect(() => {
        positionKlineStore.syncActivePositions(positions);
    }, [positions]);

    if (bootError) {
        return (
            <div className="h-screen w-full bg-slate-950 flex flex-col items-center justify-center p-6 text-center">
                <div className="p-4 bg-red-900/10 border border-red-500/20 rounded-2xl max-w-lg shadow-2xl backdrop-blur-xl">
                    <div className="bg-red-500/20 w-20 h-20 rounded-full flex items-center justify-center mx-auto mb-6 border border-red-500/30">
                        <ShieldAlert className="text-red-500" size={40} />
                    </div>
                    <h1 className="text-white font-black text-2xl mb-2 tracking-tighter">系统引导受阻 (BOOT SUSPENDED)</h1>
                    <p className="text-slate-400 text-sm mb-8 leading-relaxed">
                        检测到初始化异常。这通常是由极端网络环境或浏览器缓存溢出引起的。<br/>
                        <b>白屏修正对策已激活</b>：您可以选择重置扫描缓存或恢复出厂设置。
                    </p>
                    
                    <div className="flex flex-col gap-3">
                        <button 
                            onClick={() => { setBootError(null); setIsInitializing(false); }}
                            className="w-full py-3 bg-slate-800 hover:bg-slate-700 text-white rounded-xl font-bold transition-all flex items-center justify-center gap-2 border border-slate-700"
                        >
                            <Zap size={18} className="text-amber-400" /> 继续运行 (忽略异常并尝试加载数据)
                        </button>
                        <button 
                            onClick={() => { 
                                // SAFE RESET: Only clears temporary scanner caches and main logs, but PRESERVES POSITIONS
                                const scannerKeys = Object.keys(localStorage).filter(k => k.startsWith('SCANNER_CACHE') || k.includes('CACHE_MAP'));
                                scannerKeys.forEach(k => localStorage.removeItem(k));
                                localStorage.removeItem('SAVIOR_LOGS');
                                window.location.reload(); 
                            }}
                            className="w-full py-3 bg-slate-700 hover:bg-slate-600 text-white rounded-xl font-bold transition-all flex items-center justify-center gap-2 border border-slate-600"
                        >
                            <RefreshCw size={18} className="text-indigo-400" /> 安全清理缓存 (保留持仓与日志)
                        </button>
                        <button 
                            onClick={() => { 
                                if (window.confirm('⚠️ 警告：这将从浏览器中彻底擦除所有持仓记录和交易历史。确定吗？')) {
                                    localStorage.clear(); 
                                    window.location.reload(); 
                                }
                            }}
                            className="w-full py-3 bg-red-900/40 hover:bg-red-800 text-white rounded-xl font-bold transition-all flex items-center justify-center gap-2 border border-red-500/30 shadow-lg"
                        >
                            <Trash2 size={18} /> 深度重置 (清理所有持仓与流水)
                        </button>
                    </div>
                </div>
            </div>
        );
    }

    if (isInitializing) {
        return (
            <div className="h-screen w-full bg-slate-950 flex items-center justify-center">
                <div className="flex flex-col items-center gap-4">
                    <div className="relative">
                        <Loader2 className="text-indigo-500 animate-spin" size={48} />
                        <Zap className="text-indigo-400 absolute inset-0 m-auto animate-pulse" size={20} />
                    </div>
                    <div className="text-indigo-500 font-mono text-xs tracking-widest animate-pulse">SYSTEM BOOTING...</div>
                </div>
            </div>
        );
    }

    return (
        <div className="flex h-screen bg-slate-950 text-slate-200 overflow-hidden font-sans relative">
            
            <div className="flex flex-1 min-w-0 transition-all duration-300">
            <div className="w-80 border-r border-slate-800 flex-shrink-0">
                <SettingsPanel 
                    settings={settings} 
                    handleChange={handleSettingsChange}
                    onFactoryReset={() => {
                        if (window.confirm('🚨 确定要恢复出厂设置吗？\n警告：这将清空所有配置、持仓和交易记录，系统将彻底重启。')) {
                            localStorage.clear();
                            window.location.reload();
                        }
                    }}
                    onOpenScanner={() => setShowScanner(true)}
                    onToggleSim={() => setIsSimulating(!isSimulating)}
                    isSimulating={isSimulating}
                    previewData={[]}
                    activePositions={combinedPositions}
                    activeTradeLogs={tradeLogs}
                    realPrices={realPrices}
                    systemStats={{ balance: account.totalBalance, positionCount: positions.length, tradeCount: tradeLogs.length, logCount: logs.length }}
                    onOpenManual={() => setShowUserManual(true)}
                    onRestoreSettings={(s) => setSettings(prev => deepMerge(prev, s))}
                    onBatchOpen={handleBatchOpen}
                    onOpenSaviorLab={openSaviorLab}
                    onUpdateBinanceRealBalance={(balance, realPositions) => {
                        const safeBalance = typeof balance === 'number' && !isNaN(balance) ? balance : (Number(balance) || 0);
                        if (simulatorRef.current) {
                            simulatorRef.current.updateRealBalance(safeBalance);
                        }
                        setAccount(prev => ({
                            ...prev,
                            binanceRealBalance: safeBalance,
                            marginBalance: safeBalance,
                            totalBalance: safeBalance,
                            maintenanceMargin: realPositions ? realPositions.reduce((sum: number, p: any) => sum + (p.maintMargin || 0), 0) : 0,
                            marginRatio: realPositions && realPositions.length > 0 && safeBalance > 0 ? (realPositions.reduce((sum: number, p: any) => sum + (p.maintMargin || 0), 0) / safeBalance * 100) : 0
                        }));
                        if (realPositions) {
                            setBinanceRealPositions(realPositions);
                        }
                    }}
                    onUpdateOkxRealBalance={(equity, available, realPositions) => {
                        const safeEquity = typeof equity === 'number' && !isNaN(equity) ? equity : (Number(equity) || 0);
                        const safeAvail = typeof available === 'number' && !isNaN(available) ? available : safeEquity;
                        const activeEx = settingsRef.current.system.activeExchange || 'BINANCE';
                        if (simulatorRef.current && activeEx === 'OKX' && safeEquity > 0) {
                            simulatorRef.current.updateRealBalance(safeEquity);
                        }
                        setAccount(prev => ({
                            ...prev,
                            okxRealBalance: safeEquity,
                            okxAvailableBalance: safeAvail,
                            ...(activeEx === 'OKX' ? {
                                marginBalance: safeEquity,
                                totalBalance: safeEquity,
                                maintenanceMargin: realPositions ? realPositions.reduce((sum: number, p: any) => sum + (p.maintMargin || 0), 0) : 0,
                                marginRatio: realPositions && realPositions.length > 0 && safeEquity > 0 ? (realPositions.reduce((sum: number, p: any) => sum + (p.maintMargin || 0), 0) / safeEquity * 100) : 0
                            } : {})
                        }));
                        if (realPositions && simulatorRef.current) {
                            const taggedOkx = realPositions.map((p: any) => ({ ...p, exchange: 'OKX' as const }));
                            const nonOkx = simulatorRef.current.getPositions().filter(p => p && p.exchange !== 'OKX');
                            simulatorRef.current.setPositions([...nonOkx, ...taggedOkx]);
                            const enriched = simulatorRef.current.getPositions();
                            setBinanceRealPositions(enriched);
                            setPositions(enriched);
                        }
                    }}
                />
            </div>

            <div className="flex-1 flex flex-col min-w-0 relative">
                
                <div className="flex-1 overflow-auto p-2 pt-2"> 
                    <ErrorBoundary moduleName="交易主监控 (Main Tracker)">
                        <Dashboard 
                            account={account}
                            positions={combinedPositions}
                            tradeLogs={tradeLogs}
                            staircaseStates={simulatorRef.current?.staircaseSimBridge.getAllStates(settings.system.realTrading)}
                            realPrices={realPrices}
                            networkStatus={networkStatus}
                            isOnline={isOnline}
                            onRowLongPress={() => {}}
                            onVerifyPosition={handleVerifyPosition}
                            onManualHedge={handleManualHedge}
                            onManualAmputate={handleManualAmputate}
                            onManualRefill={handleManualRefill}
                            onManualClosePair={handleManualClosePair}
                            onAddPosition={(symbol, side, amountUsdt, customPrice) => {
                                if (simulatorRef.current) {
                                    simulatorRef.current.increasePosition(symbol, side, amountUsdt, customPrice);
                                }
                            }}
                            onShowHistory={(symbol) => {
                                setTradeLogSearchSymbol(symbol);
                                setShowTradeLogModal(true);
                            }}
                            hasHistory={() => Array.isArray(tradeLogs) && tradeLogs.length > 0}
                            manuallyClosedSymbols={manuallyClosedSymbols}
                            onClearPositions={handleBatchClose}
                            onClosePosition={handleClosePosition}
                            onDeletePosition={handleClosePosition}
                            onBatchClose={handleBatchClose}
                            onResetBalance={(amount) => simulatorRef.current?.resetMarginBalance(amount)}
                            onClearRecords={() => {
                                setTradeLogs([]);
                                setSystemEvents([]);
                                const isReal = settingsRef.current.system.realTrading;
                                localStorage.removeItem(isReal ? 'SAVIOR_TRADELOGS_LIVE' : 'SAVIOR_TRADELOGS_SIM');
                                localStorage.removeItem('SAVIOR_TRADELOGS');
                                simulatorRef.current?.clearTradeLogs();
                                handleLog('SUCCESS', '交易流水记录已清空');
                            }}
                            onOpenChart={handleOpenChart}
                            onOpenLogs={() => setShowLogs(!showLogs)}
                            onOpenTradeModal={() => {
                                setTradeLogSearchSymbol('');
                                setShowTradeLogModal(true);
                                handleSyncAllTrades();
                            }}
                            isSimulating={isSimulating}
                            onToggleSimulation={() => setIsSimulating(!isSimulating)}
                            onShowSymbolTradeLogs={(symbol) => {
                                setTradeLogSearchSymbol(symbol);
                                setShowTradeLogModal(true);
                                if (symbol) {
                                    if (typeof (window as any).fetchInstantTradeRecords === 'function') {
                                        (window as any).fetchInstantTradeRecords(symbol);
                                    }
                                }
                            }}
                            globalAutoReopen={false}
                            onToggleLoop={() => {}}
                            onOpenScanner={() => setShowScanner(true)}
                            settings={settings}
                            onUpdateCustomSettings={handleUpdateCustomSettings}
                            onUpdateSettings={handleSettingsChange}
                        />
                    </ErrorBoundary>
                </div>
                {showLogs && (
                    <>
                        {/* ↕️ 可拖拽高度调节分割线 (Vertical Resizable Splitter) */}
                        <div
                            onMouseDown={handleLogPanelMouseDown}
                            className="group relative h-2 -my-1 z-30 cursor-row-resize flex items-center justify-center select-none transition-all hover:h-2.5"
                            title="按住鼠标左键上下拖动，调整系统日志与当前持仓面板的高度大小"
                        >
                            {/* Visual indicator bar */}
                            <div className="w-full h-[1px] bg-slate-800 group-hover:bg-indigo-500 group-hover:h-[2px] transition-all" />
                            {/* Center drag pill handle */}
                            <div className="absolute px-3 py-0.5 rounded-full bg-slate-900 border border-slate-700 text-slate-500 group-hover:text-indigo-300 group-hover:border-indigo-500 group-hover:bg-slate-800 text-[9px] font-mono flex items-center gap-1 shadow-md transition-all">
                                <span className="text-[10px] leading-none">⋮⋮</span>
                                <span className="text-[9px] scale-90">上下拖动调整日志高度</span>
                                <span className="text-[10px] leading-none">⋮⋮</span>
                            </div>
                        </div>

                        <div 
                            style={{ height: `${logPanelHeight}px` }} 
                            className="border-t border-slate-800/80 flex-shrink-0 min-h-[120px] max-h-[750px] transition-[height] duration-75 overflow-hidden"
                        >
                            <LogCenterModule 
                                logs={logs} 
                                onOpenChart={handleOpenChart}
                                onClearLogs={() => setLogs([])}
                            />
                        </div>
                    </>
                )}
            </div>
            </div>

            {/* KEEP-ALIVE SCANNER */}
            <ErrorBoundary moduleName="全域扫描终端 (Scanner Core)">
                <ScannerDashboard 
                    networkStatus={networkStatus}
                    isOnline={isOnline}
                    settings={settings.scanner} 
                    isVisible={showScanner}
                    onClose={() => setShowScanner(false)}
                    onOpenPosition={handleOpenPosition}
                    onClosePosition={handleClosePosition}
                    onBatchClose={handleBatchClose}
                    realPrices={realPrices}
                    activePositions={combinedPositions}
                    balance={account.marginBalance}
                    directMode={settings.system.directMode}
                    onLog={handleLog}
                    logs={logs}
                    tradeLogs={tradeLogs}
                    onBacktestPositionsUpdate={handleBacktestPositionsUpdate}
                    isRealTrading={settings.system.realTrading}
                    onAddTradeLog={(logItem: TradeLog) => {
                        setTradeLogs(prev => [logItem, ...prev]);
                        if (simulatorRef.current) {
                            simulatorRef.current.tradeLogs.unshift(logItem);
                            simulatorRef.current.emitUpdate(true);
                        }
                    }}
                />
            </ErrorBoundary>
            
            {showTrendHunter && (
                <TrendHunterPanel
                    settings={settings.trendHunter}
                    positions={positions}
                    onUpdateSettings={(k, v) => handleSettingsChange('trendHunter', k as string, v)}
                    onClose={() => setShowTrendHunter(false)}
                    onExecute={(s, side, p, atr, auto) => {
                        let dynamicAmount = 10;
                        try {
                            const stratId = localStorage.getItem("SCANNER_SELECTED_STRATEGY_ID")
                                ? JSON.parse(localStorage.getItem("SCANNER_SELECTED_STRATEGY_ID") as string)
                                : "strat-1";
                            const raw = localStorage.getItem(`SCANNER_ACTION_CONFIG_${stratId}`) || localStorage.getItem("SCANNER_ACTION_CONFIG");
                            if (raw) {
                                const parsed = JSON.parse(raw);
                                if (typeof parsed.openAmount === 'number' && parsed.openAmount > 0) {
                                    dynamicAmount = parsed.openAmount;
                                }
                            }
                        } catch {}
                        handleOpenPosition(s, side, dynamicAmount, p);
                    }}
                    onClosePosition={handleClosePosition}
                />
            )}

            {showTradeLogModal && (
                <TradeLogModal 
                    tradeLogs={tradeLogs} 
                    positions={tradeLogPositions}
                    systemEvents={systemEvents}
                    initialSearch={tradeLogSearchSymbol}
                    onClose={() => setShowTradeLogModal(false)} 
                    onOpenChart={handleOpenChart}
                    onRefresh={handleSyncAllTrades}
                    onClearHistory={() => {
                        if (window.confirm('确定要清空所有交易历史记录吗？此操作不可恢复。')) {
                            setTradeLogs([]);
                            setSystemEvents([]);
                            const isReal = settingsRef.current.system.realTrading;
                            localStorage.removeItem(isReal ? 'SAVIOR_TRADELOGS_LIVE' : 'SAVIOR_TRADELOGS_SIM');
                            localStorage.removeItem('SAVIOR_TRADELOGS');
                            simulatorRef.current?.clearTradeLogs();
                            handleLog('SUCCESS', '交易历史记录已清空');
                        }
                    }}
                />
            )}

            {showUserManual && <UserManualModal onClose={() => setShowUserManual(false)} />}
            

            {chartSymbol && (
                <KlineChartModal
                    key={chartSymbol}
                    symbol={chartSymbol}
                    initialTimeframe={chartTimeframe}
                    direction={chartDirection}
                    side={chartDirection}
                    onTimeframeChange={setChartTimeframe}
                    directMode={settings.system.directMode}
                    entryPrice={chartEntryPrice}
                    entryTime={chartEntryTime}
                    signalCandle={chartSignalCandle}
                    tradeLogs={tradeLogs} // Added this
                    source={chartSource || 'positions'}
                    tradeLogDefaults={chartTradeLogDefaults}
                    onQuickOpenFromTradeLog={(sym, openSide, qty, price, amountUsdt) => {
                        return (window as any).openPositionManual?.(sym, openSide, qty, price, amountUsdt);
                    }}
                    onClose={() => {
                        setChartSymbol(null);
                        setChartEntryPrice(undefined);
                        setChartEntryTime(undefined);
                        setChartDirection(undefined);
                        setChartSource(undefined);
                        setChartSignalCandle(undefined);
                        setChartTradeLogDefaults(undefined);
                    }}
                />
            )}

            <StrategyAdvisorWidget 
                recommendation={recommendation}
                onApply={handleApplyRecommendation}
                onIgnore={() => setRecommendation(null)}
            />
            {saviorLabOpen && (
                <SaviorLab 
                    isOpen={saviorLabOpen} 
                    onClose={() => setSaviorLabOpen(false)} 
                    settings={settings}
                    initialTab={saviorLabTab}
                />
            )}

            {fuseAlertData && (
                <FuseAlertModal 
                    data={fuseAlertData}
                    onClose={() => setFuseAlertData(null)}
                    onCloseAll={handleCloseAllForSymbol}
                    onResetAndResume={(sym) => {
                        simulatorRef.current?.resetOscillationLock(sym);
                        handleLog('SUCCESS', `已重置 ${sym} 震荡磨损熔断计数并恢复自动策略监控`);
                    }}
                />
            )}

            {/* 🛡️ IP 未加白提醒与复现入口（仅在币安实盘模式下显示，模拟盘与欧易模式完全静默） */}
            {isIpUnconfirmed && !ipChangeAlertData && isBinanceRealMode && (
                <div className="fixed top-3 right-20 z-[9990] animate-in fade-in duration-300">
                    <button
                        type="button"
                        onClick={() => {
                            setIpChangeAlertData({
                                oldIp: ipWhitelistState[0] || '未确认',
                                newIp: currentServerIp
                            });
                        }}
                        className="bg-amber-950/90 hover:bg-amber-900 border-2 border-amber-500/70 text-amber-300 px-3 py-1.5 rounded-xl text-xs font-bold flex items-center gap-2 shadow-xl shadow-amber-950/60 transition-all cursor-pointer hover:scale-105 active:scale-95"
                        title="点击查看 IP 变动信息并配置币安出口 IP 白名单"
                    >
                        <span className="w-2.5 h-2.5 rounded-full bg-amber-400 animate-ping shrink-0" />
                        <span>⚠️ IP未确认 ({ipWhitelistState.length}/35)</span>
                    </button>
                </div>
            )}

            {ipChangeAlertData && (
                <IpChangeAlertModal 
                    data={ipChangeAlertData}
                    onClose={(skippedIp) => {
                        const ipToSkip = (typeof skippedIp === 'string' && skippedIp.trim()) ? skippedIp.trim() : (ipChangeAlertData?.newIp ? ipChangeAlertData.newIp.trim() : '');
                        if (ipToSkip) {
                            try {
                                sessionStorage.setItem(SKIPPED_IP_SESSION_KEY, ipToSkip);
                            } catch (_) {}
                            skippedIpRef.current = ipToSkip;
                            handleLog('INFO', `已暂缓出口 IP [${ipToSkip}] 白名单更新提醒，本会话内不再重复弹窗`);
                        }
                        setIpChangeAlertData(null);
                    }}
                    onAcknowledge={(newIp) => {
                        const validIp = String(newIp).trim();
                        const res = recordOrRefreshIp(validIp);
                        syncIpWhitelistToServer(res.pool, isBinanceRealMode);
                        setUnconfirmedNewIp('');
                        try {
                            sessionStorage.removeItem(SKIPPED_IP_SESSION_KEY);
                        } catch (_) {}
                        skippedIpRef.current = '';
                        setIpChangeAlertData(null);
                        handleLog('SUCCESS', `已确认并将出口 IP [${validIp}] 收录至滚动 35 个历史白名单池 (${res.count}/35)`);
                        audioService.speak('已确认更新出口IP白名单', true);
                    }}
                    onWhitelistCleared={() => {
                        setUnconfirmedNewIp('');
                        skippedIpRef.current = '';
                        syncIpWhitelistToServer([], isBinanceRealMode);
                        handleLog('INFO', '已清空滚动历史 IP 白名单池 (0/35)');
                    }}
                />
            )}

            {/* 🛡️ 全局 IP 漂移受控锁与断网熔断热自愈悬浮面板 (非阻断模式，支持跳过进入主界面) */}
            <IpOutageAlertModal
                isRealTradingBinance={isBinanceRealMode}
                onClose={() => setIpChangeAlertData(null)}
            />

            {/* 🛡️ 启动自检与灾难恢复弹窗 (Crash Recovery & Telemetry Modal) */}
            {crashRecoveryData && (
                <CrashRecoveryModal
                    crashData={crashRecoveryData.crash}
                    flightActions={crashRecoveryData.actions}
                    onClose={() => setCrashRecoveryData(null)}
                />
            )}
        </div>
    );
};

const App: React.FC = () => {
    return (
        <ErrorBoundary moduleName="系统核心救世之星 (System Root)">
            <MarketProvider>
                <AppContent />
            </MarketProvider>
        </ErrorBoundary>
    );
};

export default App;
