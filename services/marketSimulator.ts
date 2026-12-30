
import { AccountData, Position, AppSettings, TradeLog, LogEntry, SystemEvent, PositionSide, SimulationSettings } from '../types';
import { checkIndividualPositionRules, checkGlobalRules } from './rules/profit_loss_rules';
import { checkHedgingRules, checkSafeClearRules } from './rules/hedging_rules';
import { checkRescueRules } from './rules/rescue_rules';
import { checkDcaRules } from './rules/dca_rules';
import { checkStrategy5_OscillationGuard } from './rules/rescue/strategy5_oscillationGuard';
import { fetchWithFallback } from './apiService';
import { getLatestEMA, calculateRSI, calculateATR } from './indicators';
import { db, auth } from '../firebase';
import { collection, addDoc } from 'firebase/firestore';
import { normalizeSymbol, isMajorCoin, resolvePrice } from './symbolUtils';
import { klineMultiTfStore } from './klineMultiTfStore';
import { audioService } from './audioService';
import { checkAutoReopenRules } from './rules/reopen_rules';
import { ActionConfig } from '../components/Scanner/scannerTypes';
import { debtManager } from './debtManager';
import { isCutLogEntry, isRefillLogEntry, isHedgeLogEntry } from './tradeLogClassifier';
import { recordFlightActionThrottled } from './flightRecorder';
import {
    StaircaseSimBridge,
    SEVEN_NODE_LEG_B_PREFIX,
    SEVEN_NODE_LEG_B_TAG,
    type StaircaseLiveOrderRequest,
    type StaircaseLiveOrderResult,
    type StaircaseLiveTradeLogEvent,
} from './staircaseHedge/simBridge';
import type { HedgeCycleState } from './staircaseHedge/strategyEngine';
import { buildNodeThresholdsFromStartPct } from './staircaseHedge/sevenNodeCycle';
import { normalizeFourTierVolatilityConfig } from './staircaseHedge/fourTierVolatility';

export class MarketSimulator {
    private account: AccountData;
    private positions: Position[];
    private settings: AppSettings;
    private updateCallback: (account: AccountData, positions: Position[], logs: LogEntry[], hedgeRecord: any, tradeLogs: TradeLog[], systemEvents: SystemEvent[], notification: any, rec: any) => void;
    public tradeLogs: TradeLog[];
    private systemEvents: SystemEvent[];
    private logs: LogEntry[];
    public realPrices: Record<string, number> = {};
    public realMarkPrices: Record<string, number> = {};
    public realFundingRates: Record<string, number> = {};
    private symbolsWithFreshPrice: Set<string> = new Set();
    private bootTime: number = Date.now();
    private WARMUP_PERIOD = 2000; // 2s lock after boot to prevent stale data spikes
    public clearedTradeLogsTimestamp: number = 0;
    
    // Real trading automated execution callbacks
    public onRealHedge?: (position: Position, side: PositionSide, amountUsdt: number, reason: string, exactQty?: number) => Promise<void>;
    public onRealClose?: (position: Position, reason: string, customAmount?: number, ratio?: number) => Promise<boolean | void>;
    public onRealOpen?: (position: Position, quantity: number, reason: string) => Promise<void>;
    public onRealReopen?: (symbol: string, side: PositionSide, amountUsdt: number, reason: string, extraProps?: Partial<Position>) => Promise<void>;
    public onRealStaircaseOrder?: (req: StaircaseLiveOrderRequest) => Promise<StaircaseLiveOrderResult>;
    public onStaircaseStateSynced?: (symbol: string, state: HedgeCycleState) => void;
    public onLog?: (type: 'INFO' | 'SUCCESS' | 'WARNING' | 'DANGER', message: string, immediate?: boolean) => void;
    public readonly staircaseSimBridge: StaircaseSimBridge = new StaircaseSimBridge();
    
    private lastHeartbeatTime: number = 0;
    private lastEmaCheckTime: number = 0;
    private lastIndicatorCheckTime: number = 0;
    private lastAdvisorTime: number = 0;
    private isNetworkHealthy: boolean = true;
    private lastNetworkStatusLogTime: number = 0;
    private isUpdatingEma: boolean = false;
    private isUpdatingIndicators: boolean = false;
    private lastEmitTime: number = 0;
    private pendingUpdate: boolean = false;
    private updateTimer: any = null;

    private cooldowns: Record<string, number> = {};
    private maxGlobalPnlPercent: number = 0;
    private pendingAutoOpens: Array<{ symbol: string; side: PositionSide; amount: number; extremePrice: number; pullbackPercent: number; mainEntryId: string }> = [];
    private lastReopenTimes: Record<string, number> = {};
    private autoReopenHandledEntryIds: Set<string> = new Set(); // 防同一笔平仓并发重复触发自动复开
    private initialSyncCompleted: boolean = false;
    private pendingRealOpenProps: Record<string, Partial<Position>> = {};
    private amputatedSymbolsInCycle: Set<string> = new Set();
    private recentlyClosedKeys: Map<string, number> = new Map(); // key -> closedTimestamp (防幽灵复活墓地池)
    public knownOrderIds: Set<string> = new Set();
    private processedExternalPnlOrders: Set<string> = new Set();
    private processedDebtOrderKeys: Set<string> = new Set(); // 🔒【负债账单只记入一次铁律】已记入负债的砍仓订单与事件Key注册表

    public registerExecutedOrderId(orderId?: string | number) {
        if (orderId) {
            this.knownOrderIds.add(String(orderId));
        }
    }
    // 🔒 [平仓在途缓冲与自愈重试池]
    private inFlightClosingPool: Map<string, { symbol: string; side: PositionSide; amount: number; requestTime: number; retryCount: number }> = new Map();

    // 🔒 [断臂砍仓在途快照保护池] 防止 WebSocket (ORDER_TRADE_UPDATE / ACCOUNT_UPDATE) 或 REST 轮询在 handleRealAmputationSuccess 前抢先删改仓位导致丢负债
    private inFlightAmputationPool: Map<string, { symbol: string; side: PositionSide; cutAmount: number; ratio: number; clientOrderId?: string; snapshotPos: Position; timestamp: number }> = new Map();

    // 🔒 [防连续重复补仓三层硬锁 - 内核级在途锁与持久冷却时间戳]
    public inFlightRefillPool: Set<string> = new Set();
    public lastRefillTimestampMap: Map<string, number> = new Map();

    public registerInFlightAmputation(position: Position, cutAmount: number, ratio: number, clientOrderId?: string) {
        const cleanSym = normalizeSymbol(position.symbol);
        const key = `${cleanSym}_${position.side}`;
        const record = {
            symbol: cleanSym,
            side: position.side,
            cutAmount,
            ratio,
            clientOrderId,
            snapshotPos: { ...position },
            timestamp: Date.now()
        };
        this.inFlightAmputationPool.set(key, record);
        this.inFlightAmputationPool.set(cleanSym, record);
    }

    public clearInFlightAmputation(symbol: string, side?: PositionSide) {
        const cleanSym = normalizeSymbol(symbol);
        this.inFlightAmputationPool.delete(cleanSym);
        if (side) {
            this.inFlightAmputationPool.delete(`${cleanSym}_${side}`);
        } else {
            this.inFlightAmputationPool.delete(`${cleanSym}_${PositionSide.LONG}`);
            this.inFlightAmputationPool.delete(`${cleanSym}_${PositionSide.SHORT}`);
        }
    }

    public isInFlightAmputation(symbol: string, side?: PositionSide): boolean {
        const cleanSym = normalizeSymbol(symbol);
        const now = Date.now();
        const checkKey = (k: string) => {
            const rec = this.inFlightAmputationPool.get(k);
            if (!rec) return false;
            if (now - rec.timestamp > 30000) {
                this.inFlightAmputationPool.delete(k);
                return false;
            }
            return true;
        };
        if (side) {
            return checkKey(`${cleanSym}_${side}`) || checkKey(cleanSym);
        }
        return checkKey(cleanSym) || checkKey(`${cleanSym}_${PositionSide.LONG}`) || checkKey(`${cleanSym}_${PositionSide.SHORT}`);
    }

    // 🔒 [日线极值缓存与限流防打爆冷却池]
    private extremeCache: Map<string, { lowest: number; highest: number; timestamp: number }> = new Map();
    private extremeFetchCooldown: Map<string, number> = new Map();

    public isInFlightClosing(symbol: string, side?: PositionSide): boolean {
        const cleanSymbol = normalizeSymbol(symbol);
        if (side) {
            const key = `${cleanSymbol}_${side}`;
            return this.inFlightClosingPool.has(key);
        }
        return this.inFlightClosingPool.has(cleanSymbol) || 
               this.inFlightClosingPool.has(`${cleanSymbol}_${PositionSide.LONG}`) || 
               this.inFlightClosingPool.has(`${cleanSymbol}_${PositionSide.SHORT}`);
    }

    public clearInFlightClosing(symbol: string, side?: PositionSide) {
        const cleanSymbol = normalizeSymbol(symbol);
        this.inFlightClosingPool.delete(cleanSymbol);
        if (side) {
            this.inFlightClosingPool.delete(`${cleanSymbol}_${side}`);
        } else {
            this.inFlightClosingPool.delete(`${cleanSymbol}_${PositionSide.LONG}`);
            this.inFlightClosingPool.delete(`${cleanSymbol}_${PositionSide.SHORT}`);
        }
    }

    public isRecentlyClosed(symbol: string, side?: PositionSide): boolean {
        const cleanSymbol = normalizeSymbol(symbol);
        const now = Date.now();
        const bufferMs = this.settings?.system?.realTrading ? 8000 : 60000;
        if (side) {
            const key = `${cleanSymbol}_${side}`;
            const t = this.recentlyClosedKeys.get(key);
            return !!(t && (now - t < bufferMs));
        }
        const t1 = this.recentlyClosedKeys.get(`${cleanSymbol}_${PositionSide.LONG}`);
        const t2 = this.recentlyClosedKeys.get(`${cleanSymbol}_${PositionSide.SHORT}`);
        const t3 = this.recentlyClosedKeys.get(cleanSymbol);
        return !!((t1 && (now - t1 < bufferMs)) || (t2 && (now - t2 < bufferMs)) || (t3 && (now - t3 < bufferMs)));
    }

    /**
     * 🔓 当实盘平仓失败或币安权威核验发现仓位仍未平掉时，立即解除该仓位的在途平仓掩码与墓地锁，确保界面 100% 真实回显未平持仓
     */
    public unmarkPositionClosed(symbol: string, side?: PositionSide) {
        const cleanSymbol = normalizeSymbol(symbol);
        this.inFlightClosingPool.delete(cleanSymbol);
        this.recentlyClosedKeys.delete(cleanSymbol);
        if (side) {
            const key = `${cleanSymbol}_${side}`;
            this.inFlightClosingPool.delete(key);
            this.recentlyClosedKeys.delete(key);
        } else {
            this.inFlightClosingPool.delete(`${cleanSymbol}_${PositionSide.LONG}`);
            this.inFlightClosingPool.delete(`${cleanSymbol}_${PositionSide.SHORT}`);
            this.recentlyClosedKeys.delete(`${cleanSymbol}_${PositionSide.LONG}`);
            this.recentlyClosedKeys.delete(`${cleanSymbol}_${PositionSide.SHORT}`);
        }
        this.positions.forEach(p => {
            if (normalizeSymbol(p.symbol) === cleanSymbol && (!side || p.side === side)) {
                p.isClosing = false;
                p.isBeingClosed = false;
            }
        });
        try {
            if (typeof window !== 'undefined' && window.localStorage) {
                localStorage.removeItem('SAVIOR_LAST_BATCH_CLOSE_TS');
            }
        } catch (e) {}
        this.saveRecentlyClosedKeys();
    }

    public registerInFlightClosing(symbol: string, side: PositionSide, amount: number, retainLocally: boolean = false) {
        const cleanSymbol = normalizeSymbol(symbol);
        const key = `${cleanSymbol}_${side}`;
        const now = Date.now();
        const record = {
            symbol: cleanSymbol,
            side,
            amount,
            requestTime: now,
            retryCount: 0
        };
        // 仅按方向维度锁入在途平仓池与墓地池，防止双向持仓平多误伤空单
        this.inFlightClosingPool.set(key, record);
        this.recentlyClosedKeys.set(key, now);
        
        // 🔒 立即给内存持仓打上在途平仓状态标记，全系统策略立即感知拦截
        const targetPos = this.positions.find(p => normalizeSymbol(p.symbol) === cleanSymbol && (p.side === side || (p.side as any) === 'BOTH'));
        if (targetPos) {
            targetPos.isClosing = true;
            targetPos.isBeingClosed = true;
        }

        if (!retainLocally) {
            this.removePositionLocally(cleanSymbol, side);
        }
    }

    public registerInFlightBatchClose(positionsToClose: Position[]) {
        const now = Date.now();
        positionsToClose.forEach(pos => {
            const cleanSymbol = normalizeSymbol(pos.symbol);
            const key = `${cleanSymbol}_${pos.side}`;
            const record = {
                symbol: cleanSymbol,
                side: pos.side,
                amount: pos.amount,
                requestTime: now,
                retryCount: 0
            };
            this.inFlightClosingPool.set(key, record);
            this.recentlyClosedKeys.set(key, now);
            this.removePositionLocally(cleanSymbol, pos.side);
        });
    }

    public registerPendingRealOpenProps(symbol: string, side: PositionSide, props: Partial<Position>) {
        const key = `${normalizeSymbol(symbol)}_${side}`;
        this.pendingRealOpenProps[key] = {
            ...this.pendingRealOpenProps[key],
            ...props
        };
    }

    constructor(
        account: AccountData,
        positions: Position[],
        settings: AppSettings,
        updateCallback: any,
        tradeLogs: TradeLog[],
        systemEvents: SystemEvent[],
        logs: LogEntry[]
    ) {
        this.account = account;
        this.positions = positions;
        this.settings = settings;
        this.updateCallback = updateCallback;
        this.tradeLogs = tradeLogs;
        this.systemEvents = systemEvents;
        this.logs = logs;

        // Load persisted cleared trade logs timestamp
        try {
            const savedClearedTime = localStorage.getItem('SAVIOR_CLEARED_TRADELOGS_TIME');
            if (savedClearedTime) {
                this.clearedTradeLogsTimestamp = Number(savedClearedTime);
                if (this.clearedTradeLogsTimestamp > 0) {
                    this.tradeLogs = this.tradeLogs.filter(l => 
                        (l.exit_timestamp || l.entry_timestamp || 0) > this.clearedTradeLogsTimestamp
                    );
                }
            }
        } catch (e) {}

        // Load persisted max global pnl
        try {
            const savedMax = localStorage.getItem('SAVIOR_MAX_GLOBAL_PNL');
            if (savedMax) {
                this.maxGlobalPnlPercent = Number(savedMax);
            }
        } catch (e) {}

        // Load persisted cooldowns
        try {
            const saved = localStorage.getItem('SAVIOR_COOLDOWNS');
            if (saved) {
                const parsed = JSON.parse(saved);
                const now = Date.now();
                this.cooldowns = {};
                for (const key in parsed) {
                    if (parsed[key] > now) {
                        this.cooldowns[key] = parsed[key];
                    }
                }
            }
        } catch (e) {}

        // Load persisted recently closed graveyard keys
        this.loadRecentlyClosedKeys();

        // Load persisted pending auto opens (Rule A)
        this.loadPendingAutoOpens();
    }

    private loadRecentlyClosedKeys() {
        try {
            const saved = localStorage.getItem('SAVIOR_RECENTLY_CLOSED_KEYS');
            if (saved) {
                const parsed = JSON.parse(saved);
                if (Array.isArray(parsed)) {
                    const now = Date.now();
                    parsed.forEach(([key, timestamp]: [string, number]) => {
                        if (now - timestamp < 43200000) { // 12 hours graveyard memory
                            this.recentlyClosedKeys.set(key, timestamp);
                        }
                    });
                }
            }
        } catch (e) {}
    }

    public saveRecentlyClosedKeys() {
        try {
            const now = Date.now();
            for (const [key, ts] of this.recentlyClosedKeys.entries()) {
                if (now - ts > 43200000) {
                    this.recentlyClosedKeys.delete(key);
                }
            }
            const arr = Array.from(this.recentlyClosedKeys.entries());
            localStorage.setItem('SAVIOR_RECENTLY_CLOSED_KEYS', JSON.stringify(arr));
        } catch (e) {}
    }

    public markKeyRecentlyClosed(symbol: string, side?: PositionSide) {
        const cleanSymbol = normalizeSymbol(symbol);
        const now = Date.now();
        if (side) {
            this.recentlyClosedKeys.set(`${cleanSymbol}_${side}`, now);
        } else {
            this.recentlyClosedKeys.set(`${cleanSymbol}_${PositionSide.LONG}`, now);
            this.recentlyClosedKeys.set(`${cleanSymbol}_${PositionSide.SHORT}`, now);
            this.recentlyClosedKeys.set(cleanSymbol, now);
        }
        this.saveRecentlyClosedKeys();
    }

    /**
     * 🔒 同步当前内存持仓至 localStorage 与后端磁盘 /data/positions.json，杜绝平仓后重启幽灵复活
     */
    public syncPositionsToStorage(isBatchClear: boolean = false) {
        const now = Date.now();
        const activeList = isBatchClear
            ? []
            : this.positions.filter(p => p && (p.amount || 0) > 0.0001 && !p.isBeingClosed && !p.isAmputatedToZero);
        try {
            if (typeof window !== 'undefined' && window.localStorage) {
                const serialized = JSON.stringify(activeList);
                if (isBatchClear || activeList.length === 0) {
                    localStorage.setItem('SAVIOR_POSITIONS_LIVE', '[]');
                    localStorage.setItem('SAVIOR_POSITIONS_SIM', '[]');
                    localStorage.setItem('SAVIOR_POSITIONS', '[]');
                    localStorage.setItem('SAVIOR_LAST_BATCH_CLOSE_TS', String(now));
                } else {
                    const isReal = !!this.settings?.system?.realTrading;
                    const modeKey = isReal ? 'SAVIOR_POSITIONS_LIVE' : 'SAVIOR_POSITIONS_SIM';
                    localStorage.setItem(modeKey, serialized);
                    localStorage.setItem('SAVIOR_POSITIONS', serialized);
                }
            }
        } catch (e) {}

        try {
            if (typeof fetch !== 'undefined') {
                fetch('/api/daemon/save-state', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        key: 'positions',
                        data: activeList,
                        clearedAt: activeList.length === 0 ? now : undefined
                    })
                }).catch(() => {});
            }
        } catch (e) {}
    }

    private savePendingAutoOpens() {
        try {
            localStorage.setItem('SAVIOR_PENDING_AUTO_OPENS', JSON.stringify(this.pendingAutoOpens));
        } catch (e) {}
    }

    private loadPendingAutoOpens() {
        try {
            const saved = localStorage.getItem('SAVIOR_PENDING_AUTO_OPENS');
            if (saved) {
                this.pendingAutoOpens = JSON.parse(saved);
            }
        } catch (e) {}
    }

    private checkPendingAutoOpens(): boolean {
        if (this.pendingAutoOpens.length === 0) return false;

        let stateChanged = false;
        const triggeredIndices: number[] = [];

        this.pendingAutoOpens.forEach((task, index) => {
            const normalizedSymbol = normalizeSymbol(task.symbol);
            const currentPrice = this.realPrices[normalizedSymbol];
            if (!currentPrice || isNaN(currentPrice) || currentPrice <= 0) return;

            if (task.side === PositionSide.LONG) {
                // Original was LONG, hedge was SHORT. Extreme price is lowest price.
                if (currentPrice < task.extremePrice) {
                    task.extremePrice = currentPrice;
                    stateChanged = true;
                }
                
                // Rebound/pullback up by pullbackPercent
                const triggerPrice = task.extremePrice * (1 + task.pullbackPercent / 100);
                if (currentPrice >= triggerPrice) {
                    this.triggerReopen(task);
                    triggeredIndices.push(index);
                    stateChanged = true;
                }
            } else {
                // Original was SHORT, hedge was LONG. Extreme price is highest price.
                if (currentPrice > task.extremePrice) {
                    task.extremePrice = currentPrice;
                    stateChanged = true;
                }

                // Rebound/pullback down by pullbackPercent
                const triggerPrice = task.extremePrice * (1 - task.pullbackPercent / 100);
                if (currentPrice <= triggerPrice) {
                    this.triggerReopen(task);
                    triggeredIndices.push(index);
                    stateChanged = true;
                }
            }
        });

        if (triggeredIndices.length > 0) {
            this.pendingAutoOpens = this.pendingAutoOpens.filter((_, idx) => !triggeredIndices.includes(idx));
            this.savePendingAutoOpens();
            stateChanged = true;
        }

        return stateChanged;
    }

    private triggerReopen(task: any) {
        const symbolKey = normalizeSymbol(task.symbol);
        const price = this.realPrices[symbolKey] || task.extremePrice || 1;
        const initialUsdtCost = task.amount || 100;
        this.addLog('SUCCESS', `🚀 [对冲盈利解套回调复开] 触发复开: ${task.symbol} ${task.side} | 原始本金: ${initialUsdtCost.toFixed(2)} USDT | 当前价: ${price.toFixed(4)} (自极值 ${task.extremePrice.toFixed(4)} 回调确认)`);
        
        const mockPos: Partial<Position> = {
            symbol: task.symbol,
            side: task.side,
            initialAmount: initialUsdtCost / price,
            amount: initialUsdtCost / price,
            entryPrice: price,
            markPrice: price,
            entryId: task.mainEntryId || `reopen_${Date.now()}`,
            reopenCount: 0,
            signalTf: '1m'
        };
        this.reopenPosition(mockPos as Position, '对冲盈利解套回调自动复开');
    }

    private saveCooldowns() {
        try {
            localStorage.setItem('SAVIOR_COOLDOWNS', JSON.stringify(this.cooldowns));
        } catch (e) {}
    }

    // Cooldown system to prevent immediate re-opening of positions after a manual/global clear
    public getPositions(): Position[] {
        return this.positions.filter(p => p && (p.amount || 0) > 0.0001 && !p.isAmputatedToZero && !p.isBeingClosed);
    }

    public setPositions(newPositions: Position[]) {
        const oldPositions = [...this.positions];
        const updatedPositions: Position[] = [];

        const isReal = this.settings.system?.realTrading;
        const isFirstSync = isReal && !this.initialSyncCompleted;

        // 0. Filter out positions that are still in-flight closing (within buffer window)
        const now = Date.now();
        const filteredNewPositions: Position[] = [];
        const validNewPositions = (newPositions || []).filter(np => np && (np.amount || 0) > 0.0001 && !np.isAmputatedToZero && !np.isBeingClosed);

        let lastBatchCloseTs = 0;
        try {
            if (typeof window !== 'undefined' && window.localStorage) {
                lastBatchCloseTs = Number(localStorage.getItem('SAVIOR_LAST_BATCH_CLOSE_TS') || 0);
            }
        } catch (e) {}

        for (const np of validNewPositions) {
            const sym = normalizeSymbol(np.symbol);
            const key = `${sym}_${np.side}`;
            const inFlight = this.inFlightClosingPool.get(key);
            const closedTimestamp = Math.max(
                this.recentlyClosedKeys.get(key) || 0,
                this.recentlyClosedKeys.get(sym) || 0,
                lastBatchCloseTs
            );

            if (isReal) {
                // 🛡️ 实盘模式铁律：绝不允许用过时的平仓墓地锁屏蔽交易所权威确认的新开仓！
                // 若交易所返回的 entryTime 晚于本地记录的平仓时间（>1000ms），说明是平仓后快速新开的持仓，立即放行并清理墓地锁。
                const activeCloseWindowMs = 8000;
                const inFlightWindowMs = 12000;
                const isFreshExchangeReopen = Boolean(
                    np.entryTime && closedTimestamp > 0 && np.entryTime > closedTimestamp + 1000
                );
                const isWithinCloseBuffer =
                    !isFreshExchangeReopen &&
                    closedTimestamp > 0 &&
                    now - closedTimestamp < activeCloseWindowMs;
                const isWithinInFlight = !isFreshExchangeReopen && !!(inFlight && now - inFlight.requestTime < inFlightWindowMs);

                if (isWithinCloseBuffer || isWithinInFlight) {
                    console.log(`[MarketSimulator] Real-mode transient close buffer active for ${sym} (${np.side}) [elapsed=${now - (closedTimestamp || inFlight?.requestTime || now)}ms].`);
                    continue;
                }

                // 缓冲期已过或确认属于平仓后的新开持仓 -> 自动清理残留墓地标记，确保前端界面与手机 App 100% 一致
                if (closedTimestamp > 0 || inFlight) {
                    this.inFlightClosingPool.delete(key);
                    this.inFlightClosingPool.delete(sym);
                    this.recentlyClosedKeys.delete(key);
                    this.recentlyClosedKeys.delete(sym);
                    this.saveRecentlyClosedKeys();
                }
            } else {
                // 🔒 模拟盘墓地关卡：处于 60 秒平仓保护期内，或该持仓的开仓时间早于/等于已记录的平仓时间戳（旧缓存快照），物理拦截
                if (closedTimestamp > 0 && ((now - closedTimestamp < 60000) || (np.entryTime && np.entryTime <= closedTimestamp))) {
                    console.log(`[MarketSimulator] Sim graveyard active for ${sym} (${np.side}) [closedTs=${closedTimestamp}, entryTime=${np.entryTime || 0}]. Suppressing stale position.`);
                    continue;
                }

                if (inFlight) {
                    const elapsed = now - inFlight.requestTime;
                    const isAlreadyClosed = this.isRecentlyClosed(sym, np.side) || this.tradeLogs.some(l => 
                        normalizeSymbol(l.symbol) === sym && 
                        l.status === 'CLOSED' && 
                        l.direction === np.side && 
                        !l.exit_reason?.includes('砍仓') &&
                        !l.exit_reason?.includes('断臂') &&
                        !l.exit_reason?.includes('减仓') &&
                        (now - (l.exit_timestamp || 0) < 60000)
                    );

                    if (isAlreadyClosed || elapsed < 60000) {
                        continue;
                    } else {
                        this.inFlightClosingPool.delete(key);
                        this.inFlightClosingPool.delete(sym);
                    }
                }
            }
            filteredNewPositions.push(np);
        }

        let shouldForcePersistAmputationLock = false;

        // 1. Process and match new/existing positions
        for (const newPos of filteredNewPositions) {
            const symbolKey = normalizeSymbol(newPos.symbol);
            const lookupKey = `${symbolKey}_${newPos.side}`;
            const pendingProps = this.pendingRealOpenProps ? this.pendingRealOpenProps[lookupKey] : undefined;

            // Find ALL local positions that match this symbol and side
            // CRITICAL DEFENSE: If there is a pending real open prop (indicating we just triggered a new open/reopen order),
            // we MUST NOT match this incoming position with any old/stale position.
            // This ensures the new position gets registered with a fresh entryTime and entryId, rather than inheriting stale ones.
            const newPosEx = newPos.exchange || 'BINANCE';
            const hasPendingOpen = !!pendingProps;
            const isRecentlyClosed = this.recentlyClosedKeys.has(`${symbolKey}_${newPos.side}`);
            // 🔒 只有在无活动持仓或确实全额清仓时才使用 isRecentlyClosed 隔离；若实盘持仓仍然有效存在，必须正常匹配以保全救世策略元数据与砍仓锁
            const matchingOldPositions = hasPendingOpen
                ? []
                : oldPositions.filter(p => normalizeSymbol(p.symbol) === symbolKey && p.side === newPos.side && (p.exchange || 'BINANCE') === newPosEx && (p.amount > 0 || p.isAmputated || (p.amputatedAmount || 0) > 0 || p.isHedged || !!p.mainPositionId));
            
            if (matchingOldPositions.length > 0) {
                // 🔒 [单币同向绝对聚合] 币安/欧易每个交易对同方向为唯一净持仓，绝对保证一个 newPos 对应一条合并后的 position，严禁拆分成多条！
                const primaryOldPos = matchingOldPositions.find(p => p.entryId === newPos.entryId) ||
                    matchingOldPositions.find(p => p.mainPositionId) ||
                    matchingOldPositions[0];

                const cleanSym = normalizeSymbol(newPos.symbol);
                const symbolAllOld = oldPositions.filter(p => normalizeSymbol(p.symbol) === cleanSym && (p.exchange || 'BINANCE') === newPosEx);
                
                const isOldSymbolUnderActiveHedge = symbolAllOld.some(p => p.isHedged || !!p.mainPositionId || (p.isAmputated && (p.amputatedAmount || 0) > 0) || (p.cumulativeAmputationLoss || 0) > 0 || (p.cumulativeHedgeLoss || 0) > 0) ||
                    !!newPos.isHedged || !!newPos.mainPositionId || (newPos.cumulativeAmputationLoss || 0) > 0 || (newPos.cumulativeHedgeLoss || 0) > 0 || this.amputatedSymbolsInCycle.has(cleanSym);
                
                const maxSymbolAmpLoss = Math.max(
                    0, 
                    ...symbolAllOld.map(p => p.cumulativeAmputationLoss || 0), 
                    ...matchingOldPositions.map(p => p.cumulativeAmputationLoss || 0),
                    newPos.cumulativeAmputationLoss || 0
                );
                const maxSymbolHedgeLoss = Math.max(
                    0, 
                    ...symbolAllOld.map(p => p.cumulativeHedgeLoss || 0), 
                    ...matchingOldPositions.map(p => p.cumulativeHedgeLoss || 0),
                    newPos.cumulativeHedgeLoss || 0
                );
                const maxSymbolAmpCount = Math.max(
                    0, 
                    ...symbolAllOld.map(p => p.amputationCount || 0), 
                    ...matchingOldPositions.map(p => p.amputationCount || 0),
                    newPos.amputationCount || 0
                );
                const maxSymbolRefillCount = Math.max(
                    0,
                    ...symbolAllOld.map(p => p.refillCount || 0),
                    ...matchingOldPositions.map(p => p.refillCount || 0),
                    newPos.refillCount || 0
                );
                const isRefillQuotaExhausted = maxSymbolAmpCount > 0 && maxSymbolRefillCount >= maxSymbolAmpCount;
                
                // 🔒 精确识别被砍仓位本方：只要该方向自身处于砍仓标记或有砍仓扣减数量，且两边不处于等量对冲时即保持 isAmputatedState
                const opposingInOld = symbolAllOld.find(p => p.side !== newPos.side);
                const opposingInNew = filteredNewPositions.find(p => normalizeSymbol(p.symbol) === cleanSym && (p.exchange || 'BINANCE') === newPosEx && p.side !== newPos.side);
                const effectiveOpposingAmt = opposingInNew ? opposingInNew.amount : (opposingInOld ? opposingInOld.amount : 0);
                const isOpposingEqual = effectiveOpposingAmt > 0 && Math.abs(newPos.amount - effectiveOpposingAmt) <= Math.max(newPos.amount, effectiveOpposingAmt) * 0.05;

                let mySideAmpAmount = matchingOldPositions.find(p => (p.amputatedAmount || 0) > 0)?.amputatedAmount || (primaryOldPos.isAmputated ? (primaryOldPos.amputatedAmount || 0) : 0);
                let isAmputatedState = !isOpposingEqual && !isRefillQuotaExhausted && (primaryOldPos.isAmputated && mySideAmpAmount > 0);

                // 🔒 [一砍一补硬计数器门禁]：当补仓次数已追平或超过砍仓次数时，强制锁定 isAmputated = false、amputatedAmount = 0，并标记立即持久化落盘
                if (isRefillQuotaExhausted && (primaryOldPos.isAmputated || mySideAmpAmount > 0 || isAmputatedState)) {
                    primaryOldPos.isAmputated = false;
                    primaryOldPos.amputatedAmount = 0;
                    delete primaryOldPos.amputationEntryPrice;
                    mySideAmpAmount = 0;
                    isAmputatedState = false;
                    this.amputatedSymbolsInCycle.delete(cleanSym);
                    shouldForcePersistAmputationLock = true;
                }

                // 🔒 [方案3：实盘持仓恢复平衡权威自愈引擎]
                // 当币安实盘双向持仓数量已对称平衡，但本地仍残留被砍标记时，权威证实补仓已成交，立即自愈解除待补状态！
                if (isOpposingEqual && (primaryOldPos.isAmputated || mySideAmpAmount > 0)) {
                    console.log(`[MarketSimulator GroundTruth Self-Heal] 🛡️ 权威检测到币安实盘 ${cleanSym} 双向持仓已恢复平衡 (${newPos.amount})，证实补仓已成功！自动解除待补状态。`);
                    primaryOldPos.isAmputated = false;
                    primaryOldPos.amputatedAmount = 0;
                    delete primaryOldPos.amputationEntryPrice;
                    mySideAmpAmount = 0;
                    isAmputatedState = false;
                    this.inFlightRefillPool.delete(`${cleanSym}_${newPos.side}`);
                    this.lastRefillTimestampMap.set(`${cleanSym}_${newPos.side}`, Date.now());
                    this.amputatedSymbolsInCycle.delete(cleanSym);
                    shouldForcePersistAmputationLock = true;

                    const hasRecentRefillLog = this.tradeLogs.some(l => 
                        normalizeSymbol(l.symbol) === cleanSym && 
                        l.direction === newPos.side && 
                        (l.exit_reason?.includes('补仓') || l.events?.some(e => e.action?.includes('补仓'))) &&
                        (Date.now() - (l.entry_timestamp || 0) < 120000)
                    );
                    if (!hasRecentRefillLog) {
                        const now = Date.now();
                        const isHedgePos = this.isHedgePosition(primaryOldPos);
                        const refillActionName = isHedgePos ? '防爆对冲补仓' : '原仓位补仓';
                        const refillLogEntry: TradeLog = {
                            symbol: newPos.symbol,
                            entry_id: `${primaryOldPos.entryId || newPos.symbol}_heal_refill_${now}`,
                            parent_entry_id: primaryOldPos.entryId,
                            status: 'OPEN',
                            is_hedge: isHedgePos,
                            entry_timestamp: now,
                            direction: newPos.side,
                            cost_usdt: newPos.amount * (newPos.markPrice || newPos.entryPrice),
                            entry_price: newPos.markPrice || newPos.entryPrice,
                            current_amount: newPos.amount,
                            exit_reason: `${refillActionName} (实盘持仓平衡自愈对账)`,
                            events: [{
                                timestamp: now,
                                action: refillActionName,
                                price: newPos.markPrice || newPos.entryPrice,
                                amount: newPos.amount,
                                reason: '实盘持仓平衡自愈对账'
                            }]
                        };
                        this.tradeLogs.unshift(refillLogEntry);
                    }
                }

                // 🔒 [自愈兜底恢复]：如果原标记因网络重连或重启刷新丢失，严格比对最新真实 CLOSED 砍仓与最新补仓流水时间
                // 铁律：若补仓次数已追平砍仓次数 (isRefillQuotaExhausted)，绝对禁止自愈恢复 isAmputated！
                if (!isRefillQuotaExhausted && !isAmputatedState && !primaryOldPos.isAmputated && opposingInOld && (opposingInOld.amount - newPos.amount) > (opposingInOld.amount * 0.2)) {
                    const latestCutLog = this.tradeLogs.find(l => 
                        normalizeSymbol(l.symbol) === cleanSym && 
                        l.direction === newPos.side && 
                        l.status === 'CLOSED' &&
                        !l.exit_reason?.includes('补仓') &&
                        !l.entry_id?.includes('_refill_') &&
                        (l.exit_reason?.includes('砍仓') || l.exit_reason?.includes('断臂'))
                    );
                    const latestRefillLog = this.tradeLogs.find(l => 
                        normalizeSymbol(l.symbol) === cleanSym && 
                        l.direction === newPos.side && 
                        (l.exit_reason?.includes('补仓') || l.entry_id?.includes('_refill_') || l.entry_id?.includes('_heal_refill_'))
                    );
                    const cutTime = latestCutLog?.exit_timestamp || latestCutLog?.entry_timestamp || 0;
                    const refillTime = latestRefillLog?.entry_timestamp || latestRefillLog?.exit_timestamp || 0;
                    // 仅当砍仓明确发生在补仓之后（即存在尚未补仓的真实砍仓），且真实流水中有记录砍掉数量时才恢复
                    if (latestCutLog && (!latestRefillLog || cutTime > refillTime)) {
                        const recoveredCutQty = (latestCutLog.current_amount && latestCutLog.current_amount > 0) ? latestCutLog.current_amount : 0;
                        if (recoveredCutQty > 0) {
                            isAmputatedState = true;
                            mySideAmpAmount = recoveredCutQty;
                        }
                    }
                }

                const finalAmpAmount = isAmputatedState ? (mySideAmpAmount || (primaryOldPos.amputatedAmount || 0)) : 0;
                
                if (isAmputatedState) {
                    this.amputatedSymbolsInCycle.add(cleanSym);
                } else if (isOpposingEqual || !opposingInNew || isRefillQuotaExhausted) {
                    this.amputatedSymbolsInCycle.delete(cleanSym);
                }

                const realWsPrice = this.realPrices[cleanSym];

                // Preserve original entry ID, time, and custom local attributes
                const preservedChainId = primaryOldPos.chainId || matchingOldPositions.find(p => p.chainId)?.chainId || newPos.chainId || `CHAIN_${cleanSym}_${primaryOldPos.entryTime || Date.now()}`;
                
                // ⚡【智能补仓 DCA 均价继承】：若已有 DCA 纪录或补仓次数 > 0，优先锁定最新加权均价，防止实盘轮询同步重置为初始首单开仓价
                const latestDcaRecordPrice = (primaryOldPos.dcaRecords && primaryOldPos.dcaRecords.length > 0)
                    ? primaryOldPos.dcaRecords[primaryOldPos.dcaRecords.length - 1]?.newEntryPrice
                    : undefined;
                const resolvedDcaEntryPrice = (latestDcaRecordPrice && latestDcaRecordPrice > 0)
                    ? latestDcaRecordPrice
                    : ((primaryOldPos.dcaCount && primaryOldPos.dcaCount > 0 && primaryOldPos.entryPrice > 0) ? primaryOldPos.entryPrice : undefined);

                const mergedPos: Position = {
                    ...newPos,
                    chainId: preservedChainId,
                    entryId: primaryOldPos.entryId || newPos.entryId,
                    entryTime: primaryOldPos.entryTime || newPos.entryTime,
                    amount: newPos.amount, // 保持实盘或最新来源的真实完整仓位，严禁碎片化
                    entryPrice: resolvedDcaEntryPrice || newPos.entryPrice,
                    cost_usdt: newPos.cost_usdt || primaryOldPos.cost_usdt,
                    markPrice: (realWsPrice && realWsPrice > 0)
                        ? realWsPrice
                        : (primaryOldPos.markPrice > 0 ? primaryOldPos.markPrice : newPos.markPrice),
                    amputationEntryPrice: isAmputatedState ? primaryOldPos.amputationEntryPrice : undefined,
                    originalEntryPrice: primaryOldPos.originalEntryPrice || primaryOldPos.entryPrice || newPos.entryPrice,
                    signalTf: primaryOldPos.signalTf || newPos.signalTf,
                    signalCandle: primaryOldPos.signalCandle || newPos.signalCandle,
                    entryEmas: primaryOldPos.entryEmas || newPos.entryEmas,
                    isHedged: isOldSymbolUnderActiveHedge || matchingOldPositions.some(p => p.isHedged) || !!primaryOldPos.isHedged || (!!opposingInOld && (opposingInOld.amount || 0) > 0.0001),
                    mainPositionId: matchingOldPositions.find(p => p.mainPositionId)?.mainPositionId || primaryOldPos.mainPositionId,
                    hedgeSignalTriggered: primaryOldPos.hedgeSignalTriggered,
                    hedgeOrderInFlight: primaryOldPos.hedgeOrderInFlight,
                    hedgeOrderInFlightTime: primaryOldPos.hedgeOrderInFlightTime,
                    isReopened: primaryOldPos.isReopened,
                    reopenCount: primaryOldPos.reopenCount,
                    refillCount: maxSymbolRefillCount,
                    lastRefillTime: Math.max(primaryOldPos.lastRefillTime || 0, this.lastRefillTimestampMap.get(`${cleanSym}_${newPos.side}`) || 0),
                    isOscillationLocked: primaryOldPos.isOscillationLocked || matchingOldPositions.some(p => p.isOscillationLocked),
                    triggerReason: primaryOldPos.triggerReason,
                    correlationId: primaryOldPos.correlationId,
                    hedgeRetries: primaryOldPos.hedgeRetries,
                    amputationCount: maxSymbolAmpCount,
                    cumulativeHedgeLoss: maxSymbolHedgeLoss,
                    cumulativeHedgeProfit: primaryOldPos.cumulativeHedgeProfit,
                    cumulativeAmputationLoss: maxSymbolAmpLoss,
                    cumulativeAmputationProfit: primaryOldPos.cumulativeAmputationProfit,
                    lastAmputationTime: primaryOldPos.lastAmputationTime,
                    amputationTriggered: primaryOldPos.amputationTriggered || matchingOldPositions.some(p => p.amputationTriggered),
                    maxPnLAfterAmputationTrigger: primaryOldPos.maxPnLAfterAmputationTrigger ?? matchingOldPositions.find(p => p.maxPnLAfterAmputationTrigger !== undefined)?.maxPnLAfterAmputationTrigger,
                    maxPnLPercentAfterAmputationTrigger: primaryOldPos.maxPnLPercentAfterAmputationTrigger ?? matchingOldPositions.find(p => p.maxPnLPercentAfterAmputationTrigger !== undefined)?.maxPnLPercentAfterAmputationTrigger,
                    lastLoggedPeakPercent: primaryOldPos.lastLoggedPeakPercent ?? matchingOldPositions.find(p => p.lastLoggedPeakPercent !== undefined)?.lastLoggedPeakPercent,
                    isUnshackled: primaryOldPos.isUnshackled,
                    isAmputated: isAmputatedState,
                    amputatedAmount: finalAmpAmount,
                    maxPnLPercent: primaryOldPos.maxPnLPercent,
                    variableTrailingWasEnabled: primaryOldPos.variableTrailingWasEnabled,
                    variableTrailingActivated: primaryOldPos.variableTrailingActivated,
                    variableTrailingMaxPnl: primaryOldPos.variableTrailingMaxPnl,
                    variableTrailingEnabledAt: primaryOldPos.variableTrailingEnabledAt,
                    variableTrailingActivatedAt: primaryOldPos.variableTrailingActivatedAt,
                    variableTrailingEntryPrice: primaryOldPos.variableTrailingEntryPrice,
                    customProfitSettings: 'customProfitSettings' in newPos ? newPos.customProfitSettings : primaryOldPos.customProfitSettings,
                    // ⚡【智能补仓 DCA 状态持久化继承】：防止每秒实盘轮询同步时重置极值与次数
                    dcaExtremePrice: primaryOldPos.dcaExtremePrice,
                    dcaCount: primaryOldPos.dcaCount,
                    initialAmount: primaryOldPos.initialAmount,
                    initialEntryPrice: primaryOldPos.initialEntryPrice,
                    initialAmountUsdt: primaryOldPos.initialAmountUsdt,
                    lastDcaAt: primaryOldPos.lastDcaAt,
                    lastDcaPrice: primaryOldPos.lastDcaPrice,
                    dcaRecords: primaryOldPos.dcaRecords
                 };
                updatedPositions.push(mergedPos);
            } else {
                // Brand new position discovered
                const entryTime = Date.now();
                const entryId = newPos.entryId || `real_${newPos.symbol}_${newPos.side}_${entryTime}`;
                
                const symbolKey = normalizeSymbol(newPos.symbol);
                const lookupKey = `${symbolKey}_${newPos.side}`;
                this.recentlyClosedKeys.delete(lookupKey);
                this.recentlyClosedKeys.delete(symbolKey);
                this.inFlightClosingPool.delete(lookupKey);
                this.inFlightClosingPool.delete(symbolKey);
                const pendingProps = this.pendingRealOpenProps ? this.pendingRealOpenProps[lookupKey] : undefined;

                const newChainId = newPos.chainId || pendingProps?.chainId || `CHAIN_${symbolKey}_${entryTime}`;
                const processedPos: Position = {
                    ...newPos,
                    chainId: newChainId,
                    entryId,
                    entryTime,
                    originalEntryPrice: newPos.entryPrice,
                    signalTf: newPos.signalTf || '5m', // Default TF if not provided
                    maxPnLPercent: newPos.maxPnLPercent !== undefined ? newPos.maxPnLPercent : (newPos.unrealizedPnLPercentage > 0 ? newPos.unrealizedPnLPercentage : 0),
                    ...pendingProps
                };

                if (pendingProps) {
                    delete this.pendingRealOpenProps[lookupKey];
                    this.addLog('SUCCESS', `🔄 [恢复开仓/复开标记] 成功为新同步的持仓 ${newPos.symbol} ${newPos.side} 恢复自定义属性 (复开: ${pendingProps.isReopened ? '是' : '否'}, 次数: ${pendingProps.reopenCount || 0})`);
                }

                updatedPositions.push(processedPos);
            }
        }

        // 1.8 无论模拟模式还是实盘交易，保全处于被砍待补仓状态 (isAmputated 且 amputatedAmount > 0) 的活跃被砍仓位，确保回踩补仓引擎能够持续监听并即时补回
        // 🔒 [实盘幽灵仓位止血]: 在实盘模式下，若币安权威持仓列表已不存在该方向仓位，仅允许在【在途订单或砍仓后15秒异步缓冲窗内】短暂保全；
        // 一旦超过缓冲窗且币安仍无持仓，严禁凭空复活幽灵残仓，直接收敛为归零状态！
        const syncNow = Date.now();
        for (const oldPos of oldPositions) {
            const cleanSym = normalizeSymbol(oldPos.symbol);
            const oldPosEx = oldPos.exchange || 'BINANCE';
            const lookupKey = `${cleanSym}_${oldPos.side}`;
            const alreadyUpdated = updatedPositions.some(p => normalizeSymbol(p.symbol) === cleanSym && p.side === oldPos.side && (p.exchange || 'BINANCE') === oldPosEx);
            const isRecentlyClosed = this.recentlyClosedKeys.has(lookupKey);
            const isInFlightOp = this.isInFlightAmputation(cleanSym, oldPos.side) || this.isInFlightClosing(cleanSym, oldPos.side);
            const isWithinRealAmpGrace = !isReal || isInFlightOp || (syncNow - (oldPos.lastAmputationTime || 0) < 15000);

            const isUnderActiveAmp = (oldPos.isAmputated && (oldPos.amputatedAmount || 0) > 0 && (oldPos.amount || 0) > 0.0001 && !oldPos.isAmputatedToZero && isWithinRealAmpGrace) &&
                updatedPositions.some(p => normalizeSymbol(p.symbol) === cleanSym && (p.exchange || 'BINANCE') === oldPosEx && p.side !== oldPos.side && p.amount > 0);
            const isUnderSimActiveHedge = !isReal && (oldPos.isHedged || !!oldPos.mainPositionId) && (oldPos.amount || 0) > 0.0001;
            // 🛡️ 实盘对冲仓位在途与初建保全：若该对冲仓位是在最近 25 秒内创建/更新的，在币安 REST 尚未返回该对冲仓位前，严格予以保全，严禁被暂时的 REST 延迟或缓存覆盖冲掉
            const isRecentRealHedge = isReal && (oldPos.isHedged || !!oldPos.mainPositionId || oldPos.entryId?.includes('hedge') || oldPos.entryId?.includes('instant_open') || oldPos.entryId?.includes('acc_open_')) && (syncNow - (oldPos.entryTime || 0) < 25000) && (oldPos.amount || 0) > 0.0001;

            if ((isUnderActiveAmp || isUnderSimActiveHedge || isRecentRealHedge) && !alreadyUpdated && !isRecentlyClosed) {
                console.log(`[MarketSimulator] 🛡️ 保全被砍待补或新建立对冲仓位: ${oldPos.symbol} (${oldPos.side}) | 待补/对冲数量: ${oldPos.amputatedAmount || oldPos.amount}`);
                updatedPositions.push(oldPos);
            } else if (isReal && !alreadyUpdated && oldPos.isAmputated && !isWithinRealAmpGrace) {
                // 币安真实持仓已彻底不存在且超出异步缓冲窗，收敛本地残余状态防止幽灵循环
                oldPos.amount = 0;
                oldPos.amputatedAmount = 0;
                oldPos.isAmputated = false;
                oldPos.isAmputatedToZero = true;
                this.amputatedSymbolsInCycle.delete(cleanSym);
            }
        }

        // 1.5 Auto-pairing of main and hedge positions (Real Trading Self-Healing Shield)
        // Ensure that if a symbol has two opposing positions (one LONG, one SHORT) in real trading,
        // they are robustly paired up so that Savior's rule engines track them as a parent-child hedge.
        // This is a CRITICAL self-healing layer that guarantees they are NEVER orphaned or split.
        const symbolGroups: Record<string, Position[]> = {};
        for (const p of updatedPositions) {
            const groupKey = `${normalizeSymbol(p.symbol)}::${p.exchange || 'BINANCE'}`;
            if (!symbolGroups[groupKey]) symbolGroups[groupKey] = [];
            symbolGroups[groupKey].push(p);
        }

        for (const [groupKey, posList] of Object.entries(symbolGroups)) {
            const sym = groupKey.split('::')[0];
            if (posList.length === 2) {
                const posA = posList[0];
                const posB = posList[1];
                if (posA.side !== posB.side) {
                    let main: Position | null = null;
                    let hedge: Position | null = null;

                    // A. Identify based on existing parent/child relationship
                    if (posA.mainPositionId === posB.entryId) {
                        main = posB;
                        hedge = posA;
                    } else if (posB.mainPositionId === posA.entryId) {
                        main = posA;
                        hedge = posB;
                    } 
                    // B. Identify based on startsWith('HEDGE_')
                    else if (posA.entryId?.startsWith('HEDGE_')) {
                        main = posB;
                        hedge = posA;
                    } else if (posB.entryId?.startsWith('HEDGE_')) {
                        main = posA;
                        hedge = posB;
                    }
                    // C. Identify based on memory state before sync
                    else {
                        const memPosA = this.positions.find(p => p.entryId === posA.entryId || (normalizeSymbol(p.symbol) === sym && p.side === posA.side));
                        const memPosB = this.positions.find(p => p.entryId === posB.entryId || (normalizeSymbol(p.symbol) === sym && p.side === posB.side));
                        if (memPosA?.mainPositionId) {
                            main = posB;
                            hedge = posA;
                        } else if (memPosB?.mainPositionId) {
                            main = posA;
                            hedge = posB;
                        } else if (memPosA?.triggerReason?.includes('防爆对冲') && !memPosB?.triggerReason?.includes('防爆对冲')) {
                            hedge = posA;
                            main = posB;
                        } else if (memPosB?.triggerReason?.includes('防爆对冲') && !memPosA?.triggerReason?.includes('防爆对冲')) {
                            hedge = posB;
                            main = posA;
                        } else {
                            const hedgeLog = this.tradeLogs.find(l => 
                                l.symbol && normalizeSymbol(l.symbol) === normalizeSymbol(sym) && 
                                l.status === 'OPEN' && l.is_hedge === true
                            );
                            if (hedgeLog) {
                                if (posA.side === hedgeLog.direction) {
                                    hedge = posA;
                                    main = posB;
                                } else if (posB.side === hedgeLog.direction) {
                                    hedge = posB;
                                    main = posA;
                                }
                            } else if ((posA.entryTime || 0) < (posB.entryTime || 0)) {
                                main = posA;
                                hedge = posB;
                            } else if ((posB.entryTime || 0) < (posA.entryTime || 0)) {
                                main = posB;
                                hedge = posA;
                            }
                        }
                    }

                    // 🔒 [严格区分] 严禁盲目使用时间或数量盲目将非防爆对冲引发的双向仓位强行配对为对冲仓！
                    // 只有当 A、B、C 明确识别出由防爆对冲触发的主对冲关系时，才进行配对与标记。
                    // 否则保持为独立的“标准风控”仓位，各自按止盈止损规则独立运行。
                    if (main && hedge) {
                        main.isHedged = true;
                        main.hedgeSignalTriggered = true;
                        delete main.hedgeOrderInFlight;
                        delete main.hedgeOrderInFlightTime;
                        if (main.mainPositionId) {
                            delete main.mainPositionId;
                        }
                        hedge.mainPositionId = main.entryId;
                        hedge.isHedged = true;
                        
                        // Heal and propagate triggerReason
                        if (!hedge.triggerReason && main.triggerReason) {
                            hedge.triggerReason = main.triggerReason;
                        } else if (!main.triggerReason && hedge.triggerReason) {
                            main.triggerReason = hedge.triggerReason;
                        }
                        
                        // 同步冲顶解套与步进日志记录状态，确保主仓统筹时不丢失冲顶和步进进度
                        if (!main.amputationTriggered && hedge.amputationTriggered) {
                            main.amputationTriggered = true;
                            main.maxPnLAfterAmputationTrigger = hedge.maxPnLAfterAmputationTrigger;
                            main.maxPnLPercentAfterAmputationTrigger = hedge.maxPnLPercentAfterAmputationTrigger;
                            main.lastLoggedPeakPercent = hedge.lastLoggedPeakPercent;
                        } else if (main.amputationTriggered && !hedge.amputationTriggered) {
                            hedge.amputationTriggered = true;
                            hedge.maxPnLAfterAmputationTrigger = main.maxPnLAfterAmputationTrigger;
                            hedge.maxPnLPercentAfterAmputationTrigger = main.maxPnLPercentAfterAmputationTrigger;
                            hedge.lastLoggedPeakPercent = main.lastLoggedPeakPercent;
                        } else if (main.amputationTriggered && hedge.amputationTriggered) {
                            const higherPeakPercent = Math.max(main.maxPnLPercentAfterAmputationTrigger || 0, hedge.maxPnLPercentAfterAmputationTrigger || 0);
                            main.maxPnLPercentAfterAmputationTrigger = higherPeakPercent;
                            hedge.maxPnLPercentAfterAmputationTrigger = higherPeakPercent;
                            const higherLogged = Math.max(main.lastLoggedPeakPercent || 0, hedge.lastLoggedPeakPercent || 0);
                            if (higherLogged > 0) {
                                main.lastLoggedPeakPercent = higherLogged;
                                hedge.lastLoggedPeakPercent = higherLogged;
                            }
                        }
                        
                        // Do not mutate existing OPEN log flags (is_hedge / main_entry_id) per user absolute rule:
                        // Existing open logs must remain immutable and keep their original open status/identity.
                        let hedgeLog = this.tradeLogs.find(l => 
                            (l.entry_id === hedge.entryId || (normalizeSymbol(l.symbol) === sym && l.direction === hedge.side)) && 
                            l.status === 'OPEN'
                        );
                        if (hedgeLog) {
                            const logReason = hedgeLog.events?.find(e => e.reason && e.reason !== '实盘发现/触发开仓' && e.reason !== '自动防爆对冲')?.reason || hedgeLog.events?.[0]?.reason;
                            if (logReason && !main.triggerReason) {
                                main.triggerReason = logReason;
                                hedge.triggerReason = logReason;
                            }
                        } else {
                            // Automatically record OPEN log for hedge position so it appears in transaction history as '防爆对冲开仓'
                            const hedgeOpenLog: TradeLog = {
                                symbol: hedge.symbol,
                                entry_id: hedge.entryId || `HEDGE_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`,
                                status: 'OPEN',
                                is_hedge: true,
                                main_entry_id: main.entryId,
                                entry_timestamp: hedge.entryTime || Date.now(),
                                direction: hedge.side,
                                cost_usdt: (hedge.amount || 0) * (hedge.entryPrice || 0),
                                entry_price: hedge.entryPrice || 0,
                                current_amount: hedge.amount || 0,
                                timeframe: hedge.signalTf || '5m',
                                events: [{
                                    timestamp: hedge.entryTime || Date.now(),
                                    action: `防爆对冲开仓 (${hedge.side})`,
                                    price: hedge.entryPrice || 0,
                                    amount: hedge.amount || 0,
                                    reason: hedge.triggerReason || '防爆对冲开仓'
                                }]
                            };
                            this.tradeLogs.unshift(hedgeOpenLog);
                        }

                        // Also ensure main position has an OPEN log
                        let mainLog = this.tradeLogs.find(l => 
                            (l.entry_id === main.entryId || (normalizeSymbol(l.symbol) === sym && l.direction === main.side)) && 
                            l.status === 'OPEN'
                        );
                        if (!mainLog) {
                            const mainOpenLog: TradeLog = {
                                symbol: main.symbol,
                                entry_id: main.entryId || `MAIN_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`,
                                status: 'OPEN',
                                is_hedge: false,
                                entry_timestamp: main.entryTime || Date.now(),
                                direction: main.side,
                                cost_usdt: (main.amount || 0) * (main.entryPrice || 0),
                                entry_price: main.entryPrice || 0,
                                current_amount: main.amount || 0,
                                timeframe: main.signalTf || '5m',
                                events: [{
                                    timestamp: main.entryTime || Date.now(),
                                    action: `实盘开仓 (${main.side})`,
                                    price: main.entryPrice || 0,
                                    amount: main.amount || 0,
                                    reason: main.triggerReason || '实盘发现/触发开仓'
                                }]
                            };
                            this.tradeLogs.unshift(mainOpenLog);
                        }
                        
                        console.log(`[Self-Healing Pairing] Successfully paired opposing positions for ${sym}: Main=${main.side} (${main.entryId}), Hedge=${hedge.side} (${hedge.entryId})`);
                    }
                }
            } else if (posList.length === 1) {
                // If there's only 1 position for the symbol, keep its existing mainPositionId/isHedged identity
                // per user instruction so that the remaining side is still marked as 'Hedged position' or 'Original position'.
                const singlePos = posList[0];
                const hasOpenLog = this.tradeLogs.some(l => 
                    (l.entry_id === singlePos.entryId || (normalizeSymbol(l.symbol) === sym && l.direction === singlePos.side)) && 
                    l.status === 'OPEN'
                );
                if (!hasOpenLog && (singlePos.amount || 0) > 0.0001) {
                    const isHedge = !!singlePos.mainPositionId || singlePos.entryId?.startsWith('HEDGE_');
                    const singleOpenLog: TradeLog = {
                        symbol: singlePos.symbol,
                        entry_id: singlePos.entryId || `POS_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`,
                        status: 'OPEN',
                        is_hedge: isHedge,
                        main_entry_id: singlePos.mainPositionId,
                        entry_timestamp: singlePos.entryTime || Date.now(),
                        direction: singlePos.side,
                        cost_usdt: (singlePos.amount || 0) * (singlePos.entryPrice || 0),
                        entry_price: singlePos.entryPrice || 0,
                        current_amount: singlePos.amount || 0,
                        timeframe: singlePos.signalTf || '5m',
                        events: [{
                            timestamp: singlePos.entryTime || Date.now(),
                            action: isHedge ? `防爆对冲开仓 (${singlePos.side})` : `实盘开仓 (${singlePos.side})`,
                            price: singlePos.entryPrice || 0,
                            amount: singlePos.amount || 0,
                            reason: singlePos.triggerReason || (isHedge ? '防爆对冲开仓' : '实盘发现/触发开仓')
                        }]
                    };
                    this.tradeLogs.unshift(singleOpenLog);
                }
            }
        }

        // 2. Detect closed positions
        for (const oldPos of oldPositions) {
            const oldPosEx = oldPos.exchange || 'BINANCE';
            const existsInNew = newPositions.some(p => normalizeSymbol(p.symbol) === normalizeSymbol(oldPos.symbol) && p.side === oldPos.side && (p.exchange || 'BINANCE') === oldPosEx);
            const existsInUpdated = updatedPositions.some(p => normalizeSymbol(p.symbol) === normalizeSymbol(oldPos.symbol) && p.side === oldPos.side && (p.exchange || 'BINANCE') === oldPosEx);
            if (!existsInNew && !existsInUpdated) {
                // If in real trading, only sync-close positions that are actually real (starts with 'real_' or 'HEDGE_')
                const isRealPos = oldPos.entryId?.startsWith('real_') || oldPos.entryId?.startsWith('HEDGE_') || oldPos.isPendingSync;
                if (isReal && !isRealPos) {
                    // Ignore simulation positions during real-trading sync
                    console.log(`[MarketSimulator] Ignoring simulated position ${oldPos.symbol} during real-trading position sync.`);
                    continue;
                }

                // 🔒 [平仓墓地拦截池检测]：如果此仓位最近被执行过主动平仓，严禁复活！
                const now = Date.now();
                const posKey = `${normalizeSymbol(oldPos.symbol)}_${oldPos.side}`;
                const closedAt = this.recentlyClosedKeys.get(posKey) || 0;
                if (now - closedAt < 60000) {
                    console.log(`[MarketSimulator] Blocked ghost position resurrection for recently closed ${oldPos.symbol} (${oldPos.side})`);
                    continue;
                }

                // If this is a real position but was recently opened within 30000ms, preserve it in the list! (to prevent Binance REST API polling lag purging)
                const isRecentlyOpened = (now - (oldPos.entryTime || 0) < 30000);
                if (isReal && !oldPos.isBeingClosed && isRecentlyOpened) {
                    console.log(`[MarketSimulator] Preserving recently submitted open/hedge position ${oldPos.symbol} (${oldPos.side}) during API sync transition`);
                    updatedPositions.push(oldPos);
                    continue;
                }

                // 🔒 [严禁持仓为0残留铁律] 若持仓已砍仓至0或数量为0，直接移出持仓，绝对不在持仓列表中保留0数量条目
                if (oldPos.isAmputatedToZero || (oldPos.amount || 0) <= 0.0001) {
                    continue;
                }

                // If this is the initial sync after program restart, do NOT log close to prevent ghost closing records from stale local cache on boot.
                if (isFirstSync) {
                    console.log(`[MarketSimulator] Initial sync: omitting close log for ${oldPos.symbol} as it was not found in active real positions`);
                    continue;
                }

                // Position has been closed! Check if we already logged a full close for this cycle
                // 🔒 铁律：校验 entry_id、parent_entry_id（recordRealTradeLog 会将原 entryId 存入 parent_entry_id）及同开仓时间戳，彻底杜绝 60 秒后重复写入幽灵平仓
                const normOldSym = normalizeSymbol(oldPos.symbol);
                const alreadyClosed = this.tradeLogs.some(l => {
                    if (l.status !== 'CLOSED') return false;
                    const isPartialCutOrRefill = l.entry_id?.includes('_cut_') || l.entry_id?.includes('_refill_') || l.exit_reason?.includes('砍仓') || l.exit_reason?.includes('减仓') || l.exit_reason?.includes('补仓');
                    if (isPartialCutOrRefill) return false;
                    if (oldPos.entryId && (l.entry_id === oldPos.entryId || l.parent_entry_id === oldPos.entryId)) return true;
                    if (normalizeSymbol(l.symbol) === normOldSym && l.direction === oldPos.side) {
                        if ((oldPos.entryTime || 0) > 0 && (l.entry_timestamp || 0) > 0 && Math.abs((l.entry_timestamp || 0) - (oldPos.entryTime || 0)) < 5000) {
                            return true;
                        }
                        if (Math.abs((l.exit_timestamp || 0) - now) < 60000) {
                            return true;
                        }
                    }
                    return false;
                });
                if (!alreadyClosed && !isRecentlyOpened && (now - (oldPos.entryTime || 0) > 30000)) {
                    const isHedgePos = this.isHedgePosition(oldPos);
                    const defaultExitReason = isHedgePos ? '实盘防爆对冲仓位平仓' : '实盘平仓 / 止盈止损已执行';
                    this.recordRealTradeLog(oldPos, defaultExitReason);
                }
            }
        }

        if (isReal && !this.initialSyncCompleted) {
            this.initialSyncCompleted = true;
            console.log("[MarketSimulator] Real-trading initial sync completed successfully. Ghost log defense activated.");
        }

        // 🔒 [开平仓独立铁律] OPEN 状态的开仓记录永久保持独立，严禁在持仓平仓时被改写为 CLOSED 记录
        // Deduplicate identical trade logs (protecting both OPEN and CLOSED logs)
        const seenLogKeys = new Set<string>();
        this.tradeLogs = this.tradeLogs.filter(l => {
            if (!l) return false;
            if (this.clearedTradeLogsTimestamp && (l.exit_timestamp || l.entry_timestamp || 0) <= this.clearedTradeLogsTimestamp) {
                return false;
            }
            const logKey = `${l.status}_${l.binance_order_id || l.entry_id || ''}_${l.entry_timestamp || 0}_${l.exit_timestamp || 0}`;
            if (seenLogKeys.has(logKey)) {
                return false;
            }
            seenLogKeys.add(logKey);
            return true;
        });

        // 🛡️ [JS 堆硬上限 Ring Buffer 防护]: 保留全部 OPEN 活跃仓位日志，历史 CLOSED 日志封顶在 400 条，杜绝长期运行 V8 内存爆堆
        if (this.tradeLogs.length > 500) {
            const openTrades = this.tradeLogs.filter(l => l.status === 'OPEN');
            const closedTrades = this.tradeLogs.filter(l => l.status === 'CLOSED').slice(0, 400);
            this.tradeLogs = [...openTrades, ...closedTrades];
        }

        // 🔒 严格去重与清理：确保每个交易对+方向在持仓列表中唯一，严禁重复堆积零持仓/对冲仓位
        const uniquePosMap = new Map<string, Position>();
        for (const p of updatedPositions) {
            const key = `${normalizeSymbol(p.symbol)}_${p.side}_${p.entryId || ''}`;
            if (!uniquePosMap.has(key)) {
                uniquePosMap.set(key, p);
            } else {
                const existing = uniquePosMap.get(key)!;
                if ((p.amount || 0) > (existing.amount || 0)) {
                    uniquePosMap.set(key, p);
                }
            }
        }

        const finalPositions: Position[] = [];
        for (const p of uniquePosMap.values()) {
            if (p && (p.amount || 0) > 0.0001 && !p.isAmputatedToZero && !p.isBeingClosed) {
                finalPositions.push(p);
            }
        }

        const hadPositions = oldPositions.length > 0;
        const countChanged = oldPositions.length !== finalPositions.length;
        this.positions = finalPositions;
        const activeStaircaseSyms = new Set<string>(
            finalPositions
                .filter(p => p && (p.amount || 0) > 0.0001 && !p.isAmputatedToZero)
                .map(p => normalizeSymbol(p.symbol))
        );
        if (!this.settings.system?.realTrading || this.initialSyncCompleted) {
            this.staircaseSimBridge.reconcileActiveSymbols(activeStaircaseSyms, Boolean(this.settings.system?.realTrading));
        }
        if (countChanged || shouldForcePersistAmputationLock) {
            this.syncPositionsToStorage(hadPositions && finalPositions.length === 0);
        }
        
        // 🔒【负债账单只记入一次与防重复污染校准】
        // 针对当前处于对冲中的币种，自动按唯一真实的砍仓流水核算负债，坚决剔除任何因历史轮询重复叠加造成的虚高污染
        const hedgedSyms = new Set<string>();
        for (const p of this.positions) {
            if (p.isHedged || !!p.mainPositionId || (p.isAmputated && (p.amputatedAmount || 0) > 0)) {
                hedgedSyms.add(normalizeSymbol(p.symbol));
            }
        }
        for (const sym of hedgedSyms) {
            this.recalculateSymbolAmputationDebt(sym);
        }
        
        // 🔒 [断网重连与仓位同步即时救世策略触发]
        // 当币安仓位同步/断网恢复完成后，立即对具有有效标记价/入场价的持仓执行一次盈亏核算与策略扫描，
        // 确保达到断臂求生/救世策略阈值的仓位无需等待下一次 WebSocket 推送即刻被触发！
        for (const p of this.positions) {
            const symKey = normalizeSymbol(p.symbol);
            if (!this.symbolsWithFreshPrice.has(symKey) && p.markPrice > 0 && p.entryPrice > 0) {
                this.symbolsWithFreshPrice.add(symKey);
            }
            if (p.markPrice > 0 && p.entryPrice > 0) {
                const isLong = p.side === PositionSide.LONG;
                p.unrealizedPnLPercentage = isLong 
                    ? ((p.markPrice - p.entryPrice) / p.entryPrice) * 100 
                    : ((p.entryPrice - p.markPrice) / p.entryPrice) * 100;
                p.unrealizedPnL = isLong
                    ? (p.markPrice - p.entryPrice) * p.amount
                    : (p.entryPrice - p.markPrice) * p.amount;
            }
        }
        this.checkStrategies();
        this.emitUpdate(true);
    }

    /**
     * 🔒【负债账单权威核算与防重复校准铁律 - 原子化委托】
     * 砍仓过后的亏损金额记入“负债”账单，【只记入一次】，不得重复记入！
     * 委托至独立原子模块 DebtManager 执行精确去重与防污染校准。
     */
    public recalculateSymbolAmputationDebt(symbol: string): number {
        const hasInFlightAmp = this.isInFlightAmputation(symbol);
        return debtManager.recalculateSymbolAmputationDebt(
            symbol,
            this.positions,
            this.tradeLogs,
            (msg) => this.addLog('INFO', msg),
            hasInFlightAmp
        );
    }

    /**
     * 🔒【周期数据彻底封存】：盈利平仓或解套盈利清仓后，将该币种之前的所有数据全部封存，严禁与新一轮开仓负债关联
     */
    public sealSymbolCycle(symbol: string): void {
        debtManager.sealSymbolCycle(symbol, this.tradeLogs);
        this.addLog('INFO', `🔒 [周期封存] ${symbol} 盈利清仓结算完成，前序对冲止损数据已全额物理封存，新周期开仓零负债起步！`);
    }

    public cleanAmputatedPositionsForSymbol(symbol: string) {
        const cleanSymbol = normalizeSymbol(symbol);
        // 🔒 [彻底清除0持仓铁律] 任何数量归零或标记为0的持仓，立即移出持仓列表
        this.positions = this.positions.filter(p => p && !(normalizeSymbol(p.symbol) === cleanSymbol && ((p.amount || 0) <= 0.0001 || p.isAmputatedToZero || p.isBeingClosed)));
        // Check if there are any ACTIVE (non-zero amount and not being closed) positions left for this symbol
        const hasActive = this.positions.some(p => normalizeSymbol(p.symbol) === cleanSymbol && (p.amount || 0) > 0.0001 && !p.isBeingClosed && !p.isAmputatedToZero);
        if (!hasActive) {
            this.positions = this.positions.filter(p => normalizeSymbol(p.symbol) !== cleanSymbol);
            // 🔒 当该币种所有持仓均已彻底清空时，完全重置该币种的砍仓一票制锁，允许未来全新开仓周期正常使用
            this.amputatedSymbolsInCycle.delete(cleanSymbol);
        }
        this.positions = this.positions.filter(p => p && (p.amount || 0) > 0.0001 && !p.isAmputatedToZero && !p.isBeingClosed);
    }

    public removePositionLocally(symbol: string, side?: PositionSide) {
        const cleanSymbol = normalizeSymbol(symbol);
        const now = Date.now();
        if (side) {
            this.recentlyClosedKeys.set(`${cleanSymbol}_${side}`, now);
        } else {
            this.recentlyClosedKeys.set(`${cleanSymbol}_${PositionSide.LONG}`, now);
            this.recentlyClosedKeys.set(`${cleanSymbol}_${PositionSide.SHORT}`, now);
            this.recentlyClosedKeys.set(cleanSymbol, now);
        }
        this.saveRecentlyClosedKeys();
        this.positions.forEach(p => {
            if (normalizeSymbol(p.symbol) === cleanSymbol && (!side || p.side === side)) {
                p.isBeingClosed = true;
            }
        });
        this.positions = this.positions.filter(p => !(normalizeSymbol(p.symbol) === cleanSymbol && (!side || p.side === side)));
        this.cleanAmputatedPositionsForSymbol(symbol);
        const hasRemainingForSym = this.positions.some(
            p => normalizeSymbol(p.symbol) === cleanSymbol && (p.amount || 0) > 0.0001 && !p.isAmputatedToZero
        );
        if (!hasRemainingForSym && !this.staircaseSimBridge.isSymbolLiveInFlight(cleanSymbol)) {
            this.staircaseSimBridge.resetSymbol(cleanSymbol, Boolean(this.settings.system?.realTrading));
        }
        this.syncPositionsToStorage(this.positions.length === 0);
        this.emitUpdate(true);
    }

    public resetMarginBalance(amount: number) {
        this.account.marginBalance = amount;
        this.account.totalBalance = amount;
        this.addLog('INFO', `钱包余额已恢复为 ${amount} U`);
        this.emitUpdate(true);
    }

    public updateNetworkStatus(isHealthy: boolean) {
        if (this.isNetworkHealthy !== isHealthy) {
            this.isNetworkHealthy = isHealthy;
            const now = Date.now();
            if (now - this.lastNetworkStatusLogTime > 4000) {
                this.lastNetworkStatusLogTime = now;
                if (!isHealthy) {
                    this.addLog('WARNING', '⚠️ 检测到网络延迟或断开，已自动暂停所有开新仓策略（平仓不受影响）');
                } else {
                    this.addLog('SUCCESS', '✅ 网络连接恢复正常，开仓策略已重新激活');
                }
            }
        }
    }

    public updateMarkPrices(markPrices: Record<string, number>, fundingRates?: Record<string, number>) {
        if (markPrices) {
            for (const symbol in markPrices) {
                const mp = Number(markPrices[symbol]);
                if (Number.isFinite(mp) && mp > 0) {
                    const normalized = normalizeSymbol(symbol);
                    this.realMarkPrices[normalized] = mp;
                    this.symbolsWithFreshPrice.add(normalized);
                }
            }
        }
        if (fundingRates) {
            for (const symbol in fundingRates) {
                const fr = Number(fundingRates[symbol]);
                if (Number.isFinite(fr)) {
                    const normalized = normalizeSymbol(symbol);
                    this.realFundingRates[normalized] = fr;
                }
            }
        }
    }

    public updateRealPrices(prices: Record<string, number>) {
        let hasActivePosPriceUpdate = false;
        if (this.positions && this.positions.length > 0) {
            for (let i = 0; i < this.positions.length; i++) {
                const normSym = normalizeSymbol(this.positions[i].symbol);
                if (prices[normSym] !== undefined || 
                    (normSym.startsWith('1000') && prices[normSym.replace(/^1000/, '')] !== undefined) || 
                    prices['1000' + normSym] !== undefined) {
                    hasActivePosPriceUpdate = true;
                    break;
                }
            }
        }

        // Just merge the prices. The caller (binanceWs) already normalized keys in its internal notify loop,
        // but we'll normalize here again for absolute safety.
        for (const symbol in prices) {
            const normalized = normalizeSymbol(symbol);
            this.realPrices[normalized] = prices[symbol];
            this.symbolsWithFreshPrice.add(normalized);
        }

        // ⚡【微秒级极速响应】持仓币种最新价格一到达，立即在微任务内无延迟执行策略核算，向币安极速触发对冲/平仓信号
        if (hasActivePosPriceUpdate && this.positions && this.positions.length > 0) {
            try {
                this.tick(true);
            } catch (err) {
                console.error("[InstantPriceTick] Error in instant tick:", err);
            }
        }
    }

    private deepMerge(target: any, source: any): any {
        if (source === null || source === undefined) return target;
        if (target === null || target === undefined) return source;
        if (typeof target !== typeof source) return target;
        if (typeof target !== 'object') return source;
        if (Array.isArray(target) !== Array.isArray(source)) return target;
        if (Array.isArray(target)) return source;
        
        const result = { ...target };
        for (const key in source) {
            if (Object.prototype.hasOwnProperty.call(source, key)) {
                result[key] = this.deepMerge(target[key], source[key]);
            }
        }
        return result;
    }

    private isOscillationFuseActive(): boolean {
        return Boolean(
            this.settings?.stopLoss?.fuseEnabled &&
            !this.settings?.stopLoss?.staircaseAntiLiqEnabled
        );
    }

    public updateSettings(settings: AppSettings) {
        const oldRealTrading = this.settings.system?.realTrading;
        const oldStaircaseEnabled = Boolean(this.settings.stopLoss?.staircaseAntiLiqEnabled);
        this.settings = this.deepMerge(this.settings, settings);
        const newRealTrading = this.settings.system?.realTrading;
        const newStaircaseEnabled = Boolean(this.settings.stopLoss?.staircaseAntiLiqEnabled);

        if (newStaircaseEnabled) {
            if (this.settings.stopLoss) {
                this.settings.stopLoss.fuseEnabled = false;
            }
            for (const p of this.positions) {
                if (p && p.isOscillationLocked) {
                    p.isOscillationLocked = false;
                }
            }
        }

        if (oldStaircaseEnabled && !newStaircaseEnabled) {
            this.staircaseSimBridge.resetAll(Boolean(newRealTrading));
        }
        
        if (oldRealTrading !== newRealTrading) {
            if (newRealTrading) {
                const hasKeys = !!(this.settings.system.binanceApiKey && this.settings.system.binanceApiSecret);
                if (hasKeys) {
                    this.addLog('SUCCESS', '🟢 实盘 API 交易模式已成功对接 Binance 行情与交易接口！');
                } else {
                    this.addLog('WARNING', '🟡 实盘交易模式已激活，但未检测到 Binance API 密钥。已自动转为[实盘模拟]模式。');
                }
            } else {
                this.addLog('INFO', '⚪ 已切回标准模拟交易模式。');
            }
        }
    }

    public swapModeState(isReal: boolean, newAccount: AccountData, newPositions: Position[], newTradeLogs: TradeLog[]) {
        this.account = { ...newAccount };
        this.positions = [ ...newPositions ];
        this.tradeLogs = [ ...newTradeLogs ];
    }

    public addTradeEvent(pos: Position, action: string, price: number, amount: number, reason: string, pnl?: number, auditProps?: Record<string, any>) {
        const event = {
            timestamp: Date.now(),
            action,
            price,
            amount,
            reason,
            pnl,
            ...(auditProps || {})
        };

        // Find the main log entry for this position
        // If it's a hedge, we want the main position's log
        const mainId = pos.mainPositionId || pos.entryId;
        const normSym = normalizeSymbol(pos.symbol);
        let mainLog = this.tradeLogs.find(l => l.entry_id === mainId && l.status === 'OPEN');
        if (!mainLog) {
            mainLog = this.tradeLogs.find(l => l.entry_id === mainId);
        }
        if (!mainLog) {
            mainLog = this.tradeLogs.find(l => normalizeSymbol(l.symbol) === normSym && l.direction === pos.side && l.status === 'OPEN');
        }
        
        if (mainLog) {
            if (!mainLog.events) mainLog.events = [];
            mainLog.events.push(event);
            if (pos.dcaRecords && pos.dcaRecords.length > 0) {
                mainLog.dcaRecords = [...pos.dcaRecords];
            }
        }
    }

    public openPosition(symbol: string, side: PositionSide, amount: number, price: number, signalTf?: string, signalCandle?: any, entryEmas?: any, extraProps?: Partial<Position>) {
        this.addLog('INFO', `[调试] 进入 openPosition: ${symbol} ${side} amount: ${amount} price: ${price}`);
        if (!this.isNetworkHealthy) {
            this.addLog('WARNING', `网络异常拦截: 拒绝开仓 ${symbol} ${side}`);
            return;
        }

        const upperSymbol = normalizeSymbol(symbol);
        
        if (this.settings.system.symbolBlacklist?.includes(upperSymbol)) {
            this.addLog('WARNING', `⚠️ 黑名单拦截: 拒绝开仓 ${upperSymbol}`);
            return;
        }

        // Robust real-time execution price check:
        // Use the actual current real-time market price if available to prevent opening at stale discovery prices.
        let executionPrice = price;
        let wsPrice = this.realPrices[upperSymbol];
        
        const isMajorCoinVal = isMajorCoin(upperSymbol);

        if (!wsPrice) {
            if (!isMajorCoinVal) {
                if (upperSymbol.startsWith('1000')) {
                    const base = upperSymbol.replace(/^1000/, '');
                    if (this.realPrices[base]) wsPrice = this.realPrices[base] * 1000;
                } else {
                    const scaled = '1000' + upperSymbol;
                    if (this.realPrices[scaled]) wsPrice = this.realPrices[scaled] / 1000;
                }
            }
        }

        if (wsPrice && !isNaN(wsPrice) && wsPrice > 0) {
            executionPrice = wsPrice;
        }

        if (!executionPrice || isNaN(executionPrice) || executionPrice <= 0) {
            this.addLog('DANGER', `拒绝开仓 ${upperSymbol}: 无效的价格 (${executionPrice})`);
            return;
        }

        // Check cooldown to prevent "popping back" after clear (Bypass completely for manual opens!)
        const cooldownKey = `${upperSymbol}_${side}`;
        if (!extraProps?.isManual && this.cooldowns[cooldownKey] && Date.now() < this.cooldowns[cooldownKey] && !extraProps?.isReopened) {
            if (Date.now() - this.lastEmitTime < 10000) { 
                return;
            }
        }

        const existingPosition = this.positions.find(p => p.symbol === upperSymbol && p.side === side && p.entryId !== extraProps?.parentEntryId);
        if (existingPosition) {
            this.addLog('WARNING', `Duplicate position blocked: ${side} on ${upperSymbol} already exists.`);
            return;
        }

        const entryId = Date.now().toString() + '_' + Math.random().toString(36).substring(2, 9);
        const simulatedAmplitude = 0.02;
        const finalSignalCandle = signalCandle || {
            open: executionPrice,
            close: executionPrice,
            high: executionPrice * (1 + simulatedAmplitude/2),
            low: executionPrice * (1 - simulatedAmplitude/2),
            amplitude: simulatedAmplitude
        };

        const trendFactor = side === PositionSide.LONG ? -1 : 1;
        const finalEntryEmas = entryEmas || {
            ema10: executionPrice * (1 + trendFactor * 0.05),
            ema20: executionPrice * (1 + trendFactor * 0.1),
            ema40: executionPrice * (1 + trendFactor * 0.2),
            ema80: executionPrice * (1 + trendFactor * 0.4)
        };

        const finalAmount = extraProps?.amount !== undefined ? extraProps.amount : (amount / executionPrice);
        const finalCostUsdt = extraProps?.amount !== undefined ? (extraProps.amount * executionPrice) : amount;

        if (!finalAmount || isNaN(finalAmount) || finalAmount <= 0) {
            this.addLog('DANGER', `拒绝开仓 ${upperSymbol}: 算出的开仓数量非法或为0 (${finalAmount})`);
            return;
        }

        const newPos: Position = {
            symbol: upperSymbol,
            side,
            amount: finalAmount,
            initialAmount: extraProps?.initialAmount !== undefined ? extraProps.initialAmount : finalAmount,
            entryPrice: executionPrice,
            markPrice: executionPrice,
            liquidationPrice: side === PositionSide.LONG ? executionPrice * 0.5 : executionPrice * 1.5,
            unrealizedPnL: 0,
            unrealizedPnLPercentage: 0,
            entryId,
            entryTime: Date.now(),
            signalTf: signalTf,
            signalCandle: finalSignalCandle,
            entryEmas: finalEntryEmas,
            ema10Cross20Price: extraProps?.ema10Cross20Price || finalEntryEmas?.ema20 || finalEntryEmas?.ema10 || executionPrice,
            leverage: extraProps?.leverage || 20,
            ...extraProps
        };
        this.recentlyClosedKeys.delete(`${upperSymbol}_${side}`);
        this.recentlyClosedKeys.delete(upperSymbol);
        this.inFlightClosingPool.delete(`${upperSymbol}_${side}`);
        this.inFlightClosingPool.delete(upperSymbol);
        this.positions.push(newPos);
        this.symbolsWithFreshPrice.add(upperSymbol);
        
        // Record Initial Log with events array initialized
        const isNormalAutoReopenOrigin = Boolean(extraProps?.triggerReason?.startsWith('平仓后自动复开'));
        const initialReason = extraProps?.triggerReason || (extraProps?.isManual ? '手动开仓' : (extraProps?.isReopened ? '解套复开' : (signalTf ? `信号初筛开仓 (${signalTf})` : '初始进场')));
        const openActionName = isNormalAutoReopenOrigin
            ? '平仓后自动复开'
            : (extraProps?.isReopened ? '解套复开' : '主仓开仓');
        this.tradeLogs.unshift({
            symbol: upperSymbol,
            entry_id: entryId,
            status: 'OPEN',
            is_hedge: false,
            entry_timestamp: newPos.entryTime,
            direction: side,
            cost_usdt: finalCostUsdt,
            entry_price: executionPrice,
            current_amount: newPos.amount,
            correlationId: newPos.correlationId,
            is_reopened: newPos.isReopened,
            reopenCount: newPos.reopenCount,
            timeframe: signalTf,
            exit_reason: initialReason,
            signal_details: (extraProps as any)?.signalDetails || (initialReason ? { reason: initialReason } : undefined),
            events: [{
                timestamp: newPos.entryTime,
                action: openActionName,
                price: executionPrice,
                amount: newPos.amount,
                reason: initialReason
            }]
        });

        this.addLog('SUCCESS', `Opened ${side} on ${upperSymbol} at ${executionPrice} ${signalTf ? `(${signalTf})` : ''}`);
        this.emitUpdate(true);
    }

    public increasePosition(symbol: string, side: PositionSide, addAmountUsdt: number, customPrice?: number) {
        const upperSymbol = normalizeSymbol(symbol);
        let livePrice = customPrice || this.realPrices[upperSymbol] || this.positions.find(p => p.symbol === upperSymbol && p.side === side)?.markPrice || 0;
        
        if (!livePrice || isNaN(livePrice) || livePrice <= 0) {
            this.addLog('DANGER', `加仓失败 ${upperSymbol}: 无效的实时价格`);
            return false;
        }

        const targetPos = this.positions.find(p => p.symbol === upperSymbol && p.side === side);
        if (!targetPos) {
            // 如果不存在同向持仓，直接以手动模式开立新仓位
            this.openPosition(upperSymbol, side, addAmountUsdt, livePrice, undefined, undefined, undefined, { isManual: true });
            return true;
        }

        const deltaTokenAmount = addAmountUsdt / livePrice;
        const oldTokenAmount = targetPos.amount || 0;
        const oldEntryPrice = targetPos.entryPrice || livePrice;
        const newTokenAmount = oldTokenAmount + deltaTokenAmount;
        
        if (newTokenAmount <= 0) return false;

        // 加权重新计算开仓均价 (Weighted Average Entry Price)
        const newWeightedEntryPrice = ((oldTokenAmount * oldEntryPrice) + (deltaTokenAmount * livePrice)) / newTokenAmount;

        targetPos.amount = newTokenAmount;
        targetPos.initialAmount = (targetPos.initialAmount || oldTokenAmount) + deltaTokenAmount;
        targetPos.entryPrice = newWeightedEntryPrice;
        targetPos.markPrice = livePrice;
        
        // 重新计算即时未实现盈亏与收益率
        const diff = side === PositionSide.LONG ? (livePrice - newWeightedEntryPrice) : (newWeightedEntryPrice - livePrice);
        targetPos.unrealizedPnL = diff * newTokenAmount;
        targetPos.unrealizedPnLPercentage = newWeightedEntryPrice > 0 ? (diff / newWeightedEntryPrice) * 100 : 0;
        targetPos.maxPnLPercent = targetPos.unrealizedPnLPercentage;

        // 记录在交易流水事件中
        const now = Date.now();
        const log = this.tradeLogs.find(l => l.symbol === upperSymbol && l.direction === side && l.status === 'OPEN');
        if (log) {
            log.current_amount = newTokenAmount;
            log.entry_price = newWeightedEntryPrice;
            if (!log.events) log.events = [];
            log.events.push({
                timestamp: now,
                action: '加仓',
                price: livePrice,
                amount: deltaTokenAmount,
                reason: `手动加仓 ${addAmountUsdt.toFixed(2)} USDT`
            });
        }

        // 📜 压入独立加仓流水纪录到交易日志列表
        this.tradeLogs.unshift({
            symbol: upperSymbol,
            entry_id: `${targetPos.entryId}_refill_${now}`,
            parent_entry_id: targetPos.entryId,
            status: 'OPEN',
            is_hedge: false,
            entry_timestamp: now,
            direction: side,
            cost_usdt: addAmountUsdt,
            entry_price: livePrice,
            current_amount: deltaTokenAmount,
            timeframe: targetPos.signalTf || '5m',
            exit_reason: `手动加仓 (${addAmountUsdt.toFixed(2)} USDT)`,
            events: [{
                timestamp: now,
                action: '原仓位加仓',
                price: livePrice,
                amount: deltaTokenAmount,
                reason: `手动加仓 ${addAmountUsdt.toFixed(2)} USDT`
            }]
        });

        this.addLog('SUCCESS', `⚡ [手动加仓成功] ${upperSymbol} (${side}) 成功加仓 ${addAmountUsdt.toFixed(2)} USDT (增加数量: ${deltaTokenAmount.toFixed(4)}), 加权新均价: ${newWeightedEntryPrice.toFixed(6)}`);
        audioService.speak(`${upperSymbol} 已成功加仓`);
        this.emitUpdate(true);
        return true;
    }

    private shouldDispatchExchangeOrder(pos?: Partial<Position>): boolean {
        const sys = this.settings?.system;
        if (sys?.realTrading) return true;
        const posEx = pos?.exchange || sys?.activeExchange || 'BINANCE';
        return Boolean(sys?.okxSimulated && posEx === 'OKX');
    }

    public openHedgePosition(mainPosition: Position, side: PositionSide, amount: number, price: number, reason?: string) {
        if (!this.isNetworkHealthy) {
            this.addLog('WARNING', `网络异常拦截: 拒绝开对冲仓 ${mainPosition.symbol} ${side}`);
            return;
        }

        const upperSymbol = normalizeSymbol(mainPosition.symbol);

        // 🔒 [在途平仓物理绝对拦截 (In-Flight Closing Guard)]
        // 若该主仓正在平仓中（已向币安发送平仓请求但尚未收到最终成交确认），100% 绝对物理拦截防爆对冲开仓！
        // 核心铁律：若主仓为新开有效持仓（entryTime 晚于历史平仓记录），严禁被历史残留锁阻拦！
        const closingKey = `${upperSymbol}_${mainPosition.side}`;
        const closedTimestamp = this.recentlyClosedKeys.get(closingKey) || this.recentlyClosedKeys.get(upperSymbol) || 0;
        const inFlightRecord = this.inFlightClosingPool.get(closingKey) || this.inFlightClosingPool.get(upperSymbol);

        const isStaleInFlight = inFlightRecord && mainPosition.entryTime && (mainPosition.entryTime > inFlightRecord.requestTime);
        const isStaleRecentlyClosed = closedTimestamp > 0 && mainPosition.entryTime && (mainPosition.entryTime > closedTimestamp);

        if (isStaleInFlight) {
            this.inFlightClosingPool.delete(closingKey);
            this.inFlightClosingPool.delete(upperSymbol);
        }
        if (isStaleRecentlyClosed) {
            this.recentlyClosedKeys.delete(closingKey);
            this.recentlyClosedKeys.delete(upperSymbol);
        }

        const isCurrentlyClosing = (
            mainPosition.isClosing || 
            mainPosition.isBeingClosed ||
            (!isStaleInFlight && (this.inFlightClosingPool.has(closingKey) || this.inFlightClosingPool.has(upperSymbol))) ||
            (!isStaleRecentlyClosed && closedTimestamp > 0 && (Date.now() - closedTimestamp < 25000))
        );

        if (isCurrentlyClosing) {
            this.addLog('WARNING', `🛡️ [在途平仓互斥拦截] ${upperSymbol} (${mainPosition.side}) 正在向币安平仓中或刚平仓，绝对禁止发起防爆对冲开仓！`);
            return;
        }

        // 🔒 [单主仓单次对冲开仓信号终极锁 (Single-Signal Guarantee)]
        // 只要该主仓已经发起过对冲信号或在途，严禁再次发起第二次开仓信号！
        if (mainPosition.hedgeSignalTriggered || mainPosition.hedgeOrderInFlight) {
            this.addLog('WARNING', `🛡️ [对冲信号单发保护] ${upperSymbol} 主仓已发起过对冲开仓信号 (在途/已触发)，绝对拦截重复开仓！`);
            return;
        }

        // 🛡️ [Strict Duplicate Hedge Guard: Any opposing position on same symbol]
        const existingOpposing = this.positions.find(p => 
            normalizeSymbol(p.symbol) === upperSymbol && 
            p.side === side && 
            p.amount > 0
        );
        if (mainPosition.isHedged || existingOpposing) {
            this.addLog('WARNING', `🛡️ [对冲重复拦截] ${upperSymbol} 已被标记为已对冲，或已存在活跃对冲单 ${existingOpposing?.entryId || ''}，拦截本次重复对冲开仓。`);
            mainPosition.isHedged = true; // Repair flag
            mainPosition.hedgeSignalTriggered = true;
            return;
        }

        // 立即给主仓打上在途锁和单次信号触发锁
        mainPosition.hedgeSignalTriggered = true;
        mainPosition.hedgeOrderInFlight = true;
        mainPosition.hedgeOrderInFlightTime = Date.now();
        mainPosition.isHedged = true;
        delete mainPosition.isUnshackled;

        // Robust real-time execution price check:
        let executionPrice = price;
        let wsPrice = this.realPrices[upperSymbol];
        
        const isMajorCoinVal = isMajorCoin(upperSymbol);

        if (!wsPrice) {
            if (!isMajorCoinVal) {
                if (upperSymbol.startsWith('1000')) {
                    const base = upperSymbol.replace(/^1000/, '');
                    if (this.realPrices[base]) wsPrice = this.realPrices[base] * 1000;
                } else {
                    const scaled = '1000' + upperSymbol;
                    if (this.realPrices[scaled]) wsPrice = this.realPrices[scaled] / 1000;
                }
            }
        }

        if (wsPrice && !isNaN(wsPrice) && wsPrice > 0) {
            executionPrice = wsPrice;
        }

        // 补仓后按最新持仓总量 (mainPosition.amount) 计算对冲金额；若未补仓则 mainPosition.amount 等于初始开仓量
        const currentQty = (mainPosition.amount && mainPosition.amount > 0) ? mainPosition.amount : (mainPosition.initialAmount || 0);
        
        const hedgeSettings = this.settings.hedging;
        let activeHedgeRatio = hedgeSettings?.enabled ? hedgeSettings.hedgeRatio : 100;

        const slSettings = this.settings.stopLoss;
        if (slSettings.hedgeProfitClear) {
            activeHedgeRatio = slSettings.hedgeOpenRatio; // Strategy 2 Override
        } else if (slSettings.callbackProfitClear) {
            activeHedgeRatio = slSettings.callbackHedgeRatio; // Strategy 3 Override
        }

        const currentCostUsdt = currentQty * (mainPosition.entryPrice || executionPrice);
        const exactUsdtAmount = (slSettings.staircaseAntiLiqEnabled && amount > 0 && reason?.includes('阶梯防爆'))
            ? amount
            : currentCostUsdt * (activeHedgeRatio / 100);
        const exactQty = executionPrice > 0 ? (exactUsdtAmount / executionPrice) : (currentQty * (activeHedgeRatio / 100));

        if (this.shouldDispatchExchangeOrder(mainPosition) && this.onRealHedge) {
            this.onRealHedge(mainPosition, side, exactUsdtAmount, reason || '自动防爆对冲', exactQty);
            mainPosition.isHedged = true;
            delete mainPosition.isUnshackled;
            mainPosition.hedgeRetries = (mainPosition.hedgeRetries || 0) + 1;
            // 🔒 清空对冲发生前的主仓历史波峰与旧断臂触发标记
            mainPosition.amputationTriggered = false;
            delete mainPosition.maxPnLAfterAmputationTrigger;
            delete mainPosition.maxPnLPercentAfterAmputationTrigger;
            delete mainPosition.lastLoggedPeakPercent;
            delete (mainPosition as any).maxPnLPercent;
            this.emitUpdate(true);
            return;
        }

        const entryId = 'HEDGE_' + Date.now().toString() + '_' + Math.random().toString(36).substring(2, 9);
        const newPos: Position = {
            symbol: mainPosition.symbol,
            side,
            amount: exactQty,
            initialAmount: exactQty,
            entryPrice: executionPrice,
            markPrice: executionPrice,
            liquidationPrice: side === PositionSide.LONG ? executionPrice * 0.5 : executionPrice * 1.5,
            unrealizedPnL: 0,
            unrealizedPnLPercentage: 0,
            entryId,
            entryTime: Date.now(),
            isHedged: true,
            isPendingSync: this.shouldDispatchExchangeOrder(mainPosition) ? true : undefined,
            mainPositionId: mainPosition.entryId,
            triggerReason: reason,
            correlationId: mainPosition.correlationId,
            reopenCount: mainPosition.reopenCount,
            leverage: mainPosition.leverage || 20,
            exchange: mainPosition.exchange || this.settings?.system?.activeExchange || 'BINANCE'
        };
        
        mainPosition.isHedged = true;
        if (!(slSettings.staircaseAntiLiqEnabled && reason?.includes('阶梯防爆'))) {
            mainPosition.triggerReason = reason;
        }
        delete mainPosition.isUnshackled;
        mainPosition.hedgeRetries = (mainPosition.hedgeRetries || 0) + 1;
        // 🔒 清空对冲发生前的主仓历史波峰与旧断臂触发标记
        mainPosition.amputationTriggered = false;
        delete mainPosition.maxPnLAfterAmputationTrigger;
        delete mainPosition.maxPnLPercentAfterAmputationTrigger;
        delete mainPosition.lastLoggedPeakPercent;
        delete (mainPosition as any).maxPnLPercent;
        this.positions.push(newPos);
        this.symbolsWithFreshPrice.add(upperSymbol);

        // Record OPEN trade log for successful simulated hedge open
        if (!this.tradeLogs.some(l => l.entry_id === entryId && l.status === 'OPEN')) {
            this.tradeLogs.unshift({
                symbol: newPos.symbol,
                entry_id: entryId,
                status: 'OPEN',
                is_hedge: true,
                entry_timestamp: newPos.entryTime,
                direction: side,
                cost_usdt: exactUsdtAmount,
                entry_price: executionPrice,
                current_amount: newPos.amount,
                main_entry_id: mainPosition.entryId,
                correlationId: newPos.correlationId,
                timeframe: mainPosition.signalTf || '5m',
                events: [{
                    timestamp: newPos.entryTime,
                    action: `防爆对冲开仓 (${side})`,
                    price: executionPrice,
                    amount: newPos.amount,
                    reason: reason || '对冲策略触发'
                }]
            });
        }

        // Automated hedge open log is isolated in background logs

        // Add sub-event to main log
        this.addTradeEvent(mainPosition, `原仓位`, executionPrice, newPos.amount, reason || '对冲策略触发');

        // Voice announcement for simulated hedge
        const cleanSym = mainPosition.symbol.replace('USDT', '');
        const sideName = mainPosition.side === 'LONG' ? '多' : '空';
        const isSecondary = reason && (reason.includes('二次') || reason.includes('Secondary') || reason.includes('2'));
        const speechText = `${cleanSym}${sideName}方向${isSecondary ? '二次' : ''}对冲已开启`;
        audioService.speak(speechText, true);

        // Do not display in system logs as per user request, but log to console for development
        console.log(`[Hedge] 🛡️ 对冲触发: 为 ${mainPosition.symbol} ${mainPosition.side} 开启反向对冲 ${side} (${reason || '未知原因'})`);
        this.emitUpdate(true);
    }

    public closePosition(symbol: string, side: PositionSide, reason: string, entryId?: string) {
        const cleanTarget = normalizeSymbol(symbol);
        const pos = entryId 
            ? this.positions.find(p => p.entryId === entryId)
            : this.positions.find(p => (p.symbol === symbol || normalizeSymbol(p.symbol) === cleanTarget) && p.side === side);
        if (pos) {
            // 🔒【防爆对冲周期禁止常规单边平仓铁律】：
            // 凡是启动了防爆对冲的交易对，’止盈止损‘常规平仓规则彻底失效！
            // 若检测到该币种存在活跃反向持仓，且平仓原因非救世策略/一键清仓/手动指令，坚决拦截，杜绝单边平仓导致孤儿单！
            const hasActiveOpposing = this.positions.some(p => 
                normalizeSymbol(p.symbol) === cleanTarget && 
                p.side !== pos.side && 
                p.amount > 0.0001
            );
            const isHedgingOrRescueReason = 
                reason.includes('4.2') || 
                reason.includes('4.3') || 
                reason.includes('解套') || 
                reason.includes('断臂') || 
                reason.includes('熔断') || 
                reason.includes('救世') || 
                reason.includes('对冲') || 
                reason.includes('回调') || 
                reason.includes('手动') || 
                reason.includes('一键') || 
                reason.includes('全平') || 
                reason.includes('批量') ||
                reason.includes('全部清仓');

            if (hasActiveOpposing && !isHedgingOrRescueReason) {
                console.warn(`[Close Intercept] 🛡️ 拦截常规单边平仓: ${symbol} ${side} 当前处于防爆对冲双向持仓中，常规止盈止损已失效，拒绝单边平仓！(原因: ${reason})`);
                this.addLog('WARNING', `🛡️ [平仓拦截] ${symbol} ${side} 当前处于防爆对冲双向持仓中，已由防爆对冲盈利出局规则全面接管，拦截常规单边平仓（原因: ${reason}）。`);
                return;
            }

            pos.isBeingClosed = true;
            const nowClose = Date.now();
            this.recentlyClosedKeys.set(`${cleanTarget}_${pos.side}`, nowClose);
            this.saveRecentlyClosedKeys();

            if (this.shouldDispatchExchangeOrder(pos) && this.onRealClose) {
                const closePromise = Promise.resolve(this.onRealClose(pos, reason));
                this.recordTradeLog(pos, reason);
                // Filter out immediately locally to avoid double-triggering before sync
                this.positions = this.positions.filter(p => p.entryId !== pos.entryId);
                this.cleanAmputatedPositionsForSymbol(pos.symbol);
                this.syncPositionsToStorage(this.positions.length === 0);
                this.emitUpdate(true);

                void closePromise.then((closedOk) => {
                    if (closedOk === false) {
                        return;
                    }
                    // 🔒 [盈利清仓即时封存] 仅在实盘确认平仓成交后清理周期并评估自动复开，防竞态抢跑
                    const remainingSameSymbolReal = this.positions.filter(
                        p => normalizeSymbol(p.symbol) === cleanTarget && (p.amount || 0) > 0.0001
                    );
                    if (remainingSameSymbolReal.length === 0 && !this.staircaseSimBridge.isSymbolLiveInFlight(cleanTarget)) {
                        if (!reason.includes('阶梯防爆7节点全平重建')) {
                            this.staircaseSimBridge.resetSymbol(pos.symbol, true);
                        }
                        if ((pos.unrealizedPnL || 0) >= 0) {
                            this.sealSymbolCycle(pos.symbol);
                        }
                    }
                    this.checkAndTriggerAutoReopen(pos, reason);
                    this.syncPositionsToStorage(this.positions.length === 0);
                    this.emitUpdate(true);
                }).catch(() => {});
                return;
            }

            // Record trade log and filter out the closed position
            this.recordTradeLog(pos, reason);
            this.positions = this.positions.filter(p => p.entryId !== pos.entryId);
            this.cleanAmputatedPositionsForSymbol(pos.symbol);

            // 🔒 [盈利清仓即时封存] 若为盈利平仓且该币种持仓已完全清空，立即执行单币周期物理封存
            const remainingSameSymbolSim = this.positions.filter(p => normalizeSymbol(p.symbol) === cleanTarget && (p.amount || 0) > 0.0001);
            if (remainingSameSymbolSim.length === 0) {
                if (!reason.includes('阶梯防爆7节点全平重建')) {
                    this.staircaseSimBridge.resetSymbol(pos.symbol, false);
                }
                if ((pos.unrealizedPnL || 0) >= 0) {
                    this.sealSymbolCycle(pos.symbol);
                }
            }

            // Voice announcement for simulated close
            const cleanSym = pos.symbol.replace('USDT', '');
            if (pos.isHedged && pos.mainPositionId) {
                audioService.speak(`${cleanSym}对冲单已平仓`, true);
            } else {
                const sideName = pos.side === 'LONG' ? '多' : '空';
                audioService.speak(`${cleanSym}${sideName}方向已平仓`, true);
            }

            this.cooldowns[`${pos.symbol}_${pos.side}`] = Date.now() + 60000;
            this.saveCooldowns();
            this.addLog('INFO', `Closed Position on ${pos.symbol}: ${reason}`);

            this.checkAndTriggerAutoReopen(pos, reason);
            this.syncPositionsToStorage(this.positions.length === 0);

            this.emitUpdate(true);
        }
    }

    private getActionConfig(pos?: Position): ActionConfig | null {
        if (typeof window === 'undefined' || !window.localStorage) return null;
        try {
            let globalCfg: ActionConfig | null = null;
            const globalRaw = localStorage.getItem("SCANNER_ACTION_CONFIG");
            if (globalRaw) {
                try { globalCfg = JSON.parse(globalRaw); } catch (e) {}
            }

            let stratCfg: ActionConfig | null = null;
            if (pos?.strategyId) {
                const stratRaw = localStorage.getItem(`SCANNER_ACTION_CONFIG_${pos.strategyId}`);
                if (stratRaw) {
                    try { stratCfg = JSON.parse(stratRaw); } catch (e) {}
                }
            }

            // 当存在策略专属配置和全局配置时，优先继承全局【当前持仓 -> 自动复开】的设置
            if (stratCfg && globalCfg) {
                return {
                    ...stratCfg,
                    autoReopenEnabled: globalCfg.autoReopenEnabled ?? stratCfg.autoReopenEnabled,
                    unconditionalReopen: globalCfg.unconditionalReopen ?? stratCfg.unconditionalReopen,
                    reopenBullBearFilter: globalCfg.reopenBullBearFilter ?? stratCfg.reopenBullBearFilter,
                    reopenPullbackLimitPct: globalCfg.reopenPullbackLimitPct ?? stratCfg.reopenPullbackLimitPct,
                    reopenTakeProfitOnly: globalCfg.reopenTakeProfitOnly ?? stratCfg.reopenTakeProfitOnly,
                    reopenMaxConsecutiveLosses: globalCfg.reopenMaxConsecutiveLosses ?? stratCfg.reopenMaxConsecutiveLosses,
                    reopenLongLimitEnabled: globalCfg.reopenLongLimitEnabled ?? stratCfg.reopenLongLimitEnabled,
                    reopenLongLimitDays: globalCfg.reopenLongLimitDays ?? stratCfg.reopenLongLimitDays,
                    reopenLongLimitPct: globalCfg.reopenLongLimitPct ?? stratCfg.reopenLongLimitPct,
                    reopenShortLimitEnabled: globalCfg.reopenShortLimitEnabled ?? stratCfg.reopenShortLimitEnabled,
                    reopenShortLimitDays: globalCfg.reopenShortLimitDays ?? stratCfg.reopenShortLimitDays,
                    reopenShortLimitPct: globalCfg.reopenShortLimitPct ?? stratCfg.reopenShortLimitPct,
                };
            }

            if (stratCfg) return stratCfg;
            if (globalCfg) return globalCfg;

            for (let i = 0; i < localStorage.length; i++) {
                const key = localStorage.key(i);
                if (key && key.startsWith("SCANNER_ACTION_CONFIG")) {
                    const val = localStorage.getItem(key);
                    if (val) {
                        const parsed = JSON.parse(val);
                        if (parsed) return parsed;
                    }
                }
            }
        } catch (e) {}
        return null;
    }

    private checkAndTriggerAutoReopen(closedPos: Position, closeReason: string) {
        // 🔒 对冲单与从仓位不触发平仓后自动复开
        if (closedPos.isHedge || closedPos.mainPositionId) {
            return;
        }

        const actionConfig = this.getActionConfig(closedPos);
        if (!actionConfig || !actionConfig.autoReopenEnabled) {
            this.addLog('INFO', `ℹ️ [平仓复开检查] ${closedPos.symbol} 已平仓 (${closeReason})。当前【当前持仓 -> 平仓后自动复开 (Reopen)】开关处于【未开启】状态，跳过自动复开。`);
            return;
        }

        const realPrice = (closedPos.markPrice && closedPos.markPrice > 0) ? closedPos.markPrice : (closedPos.entryPrice || 0);
        if (realPrice <= 0) {
            this.addLog('WARNING', `⚠️ [平仓复开检查] ${closedPos.symbol} 当前价格异常 ($${realPrice})，跳过自动复开。`);
            return;
        }

        if (!closedPos.triggerReason) {
            closedPos.triggerReason = closeReason;
        }

        // 基础防重入锁：防止同一笔平仓 entryId 并发/重复触发多单复开
        const closedEntryId = closedPos.entryId ? String(closedPos.entryId) : '';
        if (closedEntryId && this.autoReopenHandledEntryIds.has(closedEntryId)) {
            this.addLog('INFO', `ℹ️ [平仓复开防重入] ${closedPos.symbol} (${closedEntryId}) 已触发过自动复开，跳过重复下单。`);
            return;
        }

        const markReopenHandled = () => {
            if (!closedEntryId) return;
            this.autoReopenHandledEntryIds.add(closedEntryId);
            if (this.autoReopenHandledEntryIds.size > 500) {
                const oldest = this.autoReopenHandledEntryIds.values().next().value;
                if (oldest) this.autoReopenHandledEntryIds.delete(oldest);
            }
        };

        // 🚀 无条件复开快速通道：跳过全部 6 项门禁/熔断/止盈与历史归档检查，直接执行复开（仅保留防重入锁）
        if (actionConfig.unconditionalReopen === true) {
            markReopenHandled();
            const bypassResult = checkAutoReopenRules(
                closedPos,
                actionConfig,
                this.settings,
                realPrice,
                undefined,
                0
            );
            this.addLog('SUCCESS', `⚡ [平仓后无条件复开放行] ${closedPos.symbol} ${closedPos.side} | 原因: ${bypassResult.reason} | 启动即时复开！`);
            audioService.speak(`${closedPos.symbol.replace('USDT', '')}平仓后自动复开`, true);
            this.reopenPosition(closedPos, `平仓后自动复开 [无条件复开 | ${closeReason}]`, { isNormalAutoReopen: true });
            return;
        }

        let consecutiveLosses = 0;
        const normTarget = normalizeSymbol(closedPos.symbol);
        const sealedCutoff = debtManager.getCycleSealedTimestamp(normTarget);
        const symLogs = this.tradeLogs
            .filter(l =>
                normalizeSymbol(l.symbol) === normTarget &&
                l.status === 'CLOSED' &&
                !l.cycle_sealed &&
                (sealedCutoff === 0 || (l.exit_timestamp || l.entry_timestamp || 0) > sealedCutoff) &&
                l.log_role !== 'PROCESS_CUT' &&
                l.log_role !== 'PROCESS_REFILL' &&
                !isCutLogEntry(l) &&
                !isRefillLogEntry(l) &&
                !isHedgeLogEntry(l) &&
                !l.is_hedge &&
                !l.main_entry_id
            )
            .sort((a, b) => (b.exit_timestamp || b.entry_timestamp || 0) - (a.exit_timestamp || a.entry_timestamp || 0));
        for (const log of symLogs) {
            if ((log.profit_usdt || 0) < 0 || (log.profit_percent || 0) < 0) {
                consecutiveLosses++;
            } else {
                break;
            }
        }

        const getEmaVal = (symbol: string, tf: string, period: number): number => {
            const klines = klineMultiTfStore.getKlinesSync(symbol, tf, 250);
            if (!klines || klines.length < period) return 0;
            const closes = klines.map(k => k.close);
            return getLatestEMA(closes, period);
        };

        const klines1h = klineMultiTfStore.getKlinesSync(closedPos.symbol, '1h', 30) || klineMultiTfStore.getKlinesSync(closedPos.symbol, '15m', 30);
        const peakHigh = klines1h && klines1h.length > 0 ? Math.max(...klines1h.map(k => k.high), realPrice) : realPrice;
        const valleyLow = klines1h && klines1h.length > 0 ? Math.min(...klines1h.map(k => k.low), realPrice) : realPrice;

        const longDays = actionConfig.reopenLongLimitDays ?? 3;
        const shortDays = actionConfig.reopenShortLimitDays ?? 3;
        const maxDays = Math.max(longDays, shortDays);

        const klines1d = klineMultiTfStore.getKlinesSync(closedPos.symbol, '1d', maxDays + 2) || [];
        const klines1hForNDays = klineMultiTfStore.getKlinesSync(closedPos.symbol, '1h', maxDays * 24 + 10) || [];

        let longStartPrice = 0;
        if (klines1d.length >= longDays) {
            longStartPrice = klines1d[klines1d.length - 1 - longDays]?.open || klines1d[0]?.open || 0;
        } else if (klines1hForNDays.length >= longDays * 24) {
            longStartPrice = klines1hForNDays[klines1hForNDays.length - 1 - longDays * 24]?.open || klines1hForNDays[0]?.open || 0;
        }

        let shortStartPrice = 0;
        if (klines1d.length >= shortDays) {
            shortStartPrice = klines1d[klines1d.length - 1 - shortDays]?.open || klines1d[0]?.open || 0;
        } else if (klines1hForNDays.length >= shortDays * 24) {
            shortStartPrice = klines1hForNDays[klines1hForNDays.length - 1 - shortDays * 24]?.open || klines1hForNDays[0]?.open || 0;
        }

        const longNDaysChangePct = longStartPrice > 0 ? ((realPrice - longStartPrice) / longStartPrice) * 100 : 0;
        const shortNDaysChangePct = shortStartPrice > 0 ? ((shortStartPrice - realPrice) / shortStartPrice) * 100 : 0;

        const klineDetails = {
            peakHigh,
            valleyLow,
            ema80_15m: getEmaVal(closedPos.symbol, '15m', 80),
            ema80_1h: getEmaVal(closedPos.symbol, '1h', 80),
            ema200_1h: getEmaVal(closedPos.symbol, '1h', 200),
            ema80_4h: getEmaVal(closedPos.symbol, '4h', 80) || getEmaVal(closedPos.symbol, '1h', 80),
            longNDaysChangePct,
            shortNDaysChangePct
        };

        const reopenResult = checkAutoReopenRules(
            closedPos,
            actionConfig,
            this.settings,
            realPrice,
            klineDetails,
            consecutiveLosses
        );

        if (reopenResult.eligible) {
            markReopenHandled();
            this.addLog('SUCCESS', `🔄 [平仓后自动复开放行] ${closedPos.symbol} ${closedPos.side} | 原因: ${reopenResult.reason} | 启动即时复开！`);
            audioService.speak(`${closedPos.symbol.replace('USDT', '')}平仓后自动复开`, true);
            this.reopenPosition(closedPos, `平仓后自动复开 [${closeReason}]`, { isNormalAutoReopen: true });
        } else {
            this.addLog('WARNING', `🛡️ [平仓后自动复开拦截] ${closedPos.symbol} ${closedPos.side} | 拦截原因: ${reopenResult.reason}`);
        }
    }

    public closePair(mainId: string, hedgeId: string, reason: string) {
        const main = this.positions.find(p => p.entryId === mainId);
        const hedge = hedgeId ? this.positions.find(p => p.entryId === hedgeId) : undefined;
        const isAmputationProfitExit = reason.includes('断臂') || reason.toLowerCase().includes('amputation');
        
        if (main) {
            main.isBeingClosed = true;
            const cleanMainSym = normalizeSymbol(main.symbol);
            const now = Date.now();
            this.recentlyClosedKeys.set(`${cleanMainSym}_${main.side}`, now);
            this.cooldowns[`${main.symbol}_${main.side}`] = now + 60000;

            if (hedge) {
                hedge.isBeingClosed = true;
                const cleanHedgeSym = normalizeSymbol(hedge.symbol);
                this.recentlyClosedKeys.set(`${cleanHedgeSym}_${hedge.side}`, now);
                this.cooldowns[`${hedge.symbol}_${hedge.side}`] = now + 60000;
            }
            this.saveRecentlyClosedKeys();

            // Record initial profitability states BEFORE closing positions
            const isHedgeProfitable = hedge ? (hedge.unrealizedPnL || 0) > 0 : false;
            const isMainProfitable = (main.unrealizedPnL || 0) > 0;

            // Real-trading close dispatch
            if ((this.shouldDispatchExchangeOrder(main) || (hedge && this.shouldDispatchExchangeOrder(hedge))) && this.onRealClose) {
                if (isAmputationProfitExit) {
                    const positionsToClose = this.positions.filter(p => normalizeSymbol(p.symbol) === cleanMainSym);
                    for (const p of positionsToClose) {
                        if (p.amount > 0.0001) {
                            this.onRealClose(p, reason + ' (断臂全清)');
                        }
                    }
                } else {
                    if (hedge && hedge.amount > 0.0001) {
                        this.onRealClose(hedge, reason);
                    }
                    if (main && main.amount > 0.0001) {
                        this.onRealClose(main, reason);
                    }
                }
            }

            // Close positions: Clean up positions
            if (isAmputationProfitExit) {
                // Clear ALL positions for this symbol if Amputation
                const positionsToClose = this.positions.filter(p => normalizeSymbol(p.symbol) === cleanMainSym);
                for (const p of positionsToClose) {
                    this.recordTradeLog(p, reason + ' (断臂全清)');
                }
                this.positions = this.positions.filter(p => normalizeSymbol(p.symbol) !== cleanMainSym);
                this.addLog('INFO', `[断臂全清] 已清除所有 ${main.symbol} 相关仓位: ${reason}`);
                this.saveCooldowns();
            } else {
                // Close positions: Clean up both main and hedge positions cleanly from state
                if (hedge) {
                    this.recordTradeLog(hedge, reason);
                    this.positions = this.positions.filter(p => p.entryId !== hedge.entryId && !(normalizeSymbol(p.symbol) === cleanMainSym && p.side === hedge.side));
                    this.addLog('INFO', `Closed Hedge ${hedge.side} on ${hedge.symbol}: ${reason}`);
                }
                
                this.recordTradeLog(main, reason);
                this.positions = this.positions.filter(p => p.entryId !== main.entryId && !(normalizeSymbol(p.symbol) === cleanMainSym && p.side === main.side));
                this.saveCooldowns();
                this.addLog('INFO', `Closed Main ${main.side} on ${main.symbol}: ${reason}`);
            }

            this.cleanAmputatedPositionsForSymbol(main.symbol);
            this.positions = this.positions.filter(p => p && (p.amount || 0) > 0.0001 && !p.isAmputatedToZero && !p.isBeingClosed);

            // 🔒 [核心封存] 对冲盈利解套清仓或断臂清仓成功，将该币种前序所有止损/砍仓数据彻底封存隔离！
            if (!reason.includes('阶梯防爆7节点全平重建') && !this.positions.some(p => normalizeSymbol(p.symbol) === cleanMainSym && (p.amount || 0) > 0.0001)) {
                this.staircaseSimBridge.resetSymbol(main.symbol, Boolean(this.settings.system?.realTrading));
            }
            this.sealSymbolCycle(main.symbol);

            // Voice announcement for simulated closePair
            const cleanSym = main.symbol.replace('USDT', '');
            if (isAmputationProfitExit) {
                audioService.speak(`${cleanSym}断臂求生清仓成功`, true);
            } else {
                audioService.speak(`${cleanSym}对冲盈利解套清仓成功`, true);
            }

            this.addLog('INFO', `[调试] 当前剩余仓位数量: ${this.positions.length}`);

            // -------------------------------------------------------------
            // 🔒 [原仓位完全复开核心铁律 (防重复开仓绝对防线)]
            // 必须且仅在防爆对冲开启、【对冲仓位盈利解套】（对冲浮盈覆盖总亏损）平仓出局且仓位已清空的条件下，才允许将原仓位复开！
            // 原主仓自身盈利（isMainProfitable）或对冲未盈利时，绝对严禁触发任何形式的复开！
            // -------------------------------------------------------------
            if (isHedgeProfitable && !isMainProfitable && !this.settings.stopLoss?.staircaseAntiLiqEnabled) {
                if (this.settings.stopLoss.amputationReopenEnabled) {
                    const reopenReason = isAmputationProfitExit
                        ? `断臂求生对冲仓盈利解套自动复开`
                        : `对冲盈利解套清仓后原仓位自动完全复开`;
                    this.addLog('INFO', `🔄 [完全复开触发] 对冲仓位盈利解套且账户仓位已全部清空。执行原仓位初始开仓数量和方向的完全复开。`);
                    this.reopenPosition(main, reopenReason);
                }
            } else {
                if (isMainProfitable) {
                    this.addLog('INFO', `ℹ️ [复开跳过] 原仓位自身盈利解套，已交给「只清对冲、主仓续航」或常规平仓管理，不执行原仓位完全复开`);
                } else {
                    this.addLog('INFO', `ℹ️ [复开跳过] 未满足【对冲仓位盈利解套】的前提条件，不执行原仓位完全复开`);
                }
            }

            this.syncPositionsToStorage(this.positions.length === 0);
            this.emitUpdate(true);
        }
    }

    public reopenPosition(pos: Position, reason: string, options?: { isNormalAutoReopen?: boolean }) {
        this.addLog('INFO', `[调试] 进入 reopenPosition: ${pos.symbol} ${pos.side} reason: ${reason}`);
        const symbolKey = normalizeSymbol(pos.symbol);
        const throttleKey = `${symbolKey}_${pos.side}`;
        const now = Date.now();
        const isNormalAutoReopen = Boolean(options?.isNormalAutoReopen || reason.startsWith('平仓后自动复开'));
        const isStaircaseActive = Boolean(this.settings?.stopLoss?.staircaseAntiLiqEnabled);

        // 1. Cooldown / Throttle check: Prevent multiple reopens in the same second (1000ms)
        if (this.lastReopenTimes[throttleKey] && now - this.lastReopenTimes[throttleKey] < 1000) {
            this.addLog('WARNING', `⚠️ [原仓位复开] 拦截: ${pos.symbol} ${pos.side} 复开频率过高 (1秒内禁止重复复开)`);
            return;
        }

        // 2. Max Reopen Count & Fuse Check (仅限防爆/断臂解套复开；平仓后自动复开由7道护城河独立管控，启动阶梯防爆时震荡熔断失效)
        const maxReopen = this.settings.stopLoss?.maxReopenCount ?? 3;
        const nextReopenCount = (pos.reopenCount || 0) + 1;
        const currentRefillCount = pos.refillCount || 0;
        const fuseEnabled = this.isOscillationFuseActive();
        const maxRetries = this.settings?.stopLoss?.maxHedgeRetries || 3;

        if (!isNormalAutoReopen && !isStaircaseActive) {
            if (pos.isOscillationLocked) {
                this.addLog('WARNING', `⚠️ [原仓位复开] 拦截: ${pos.symbol} ${pos.side} 已触发震荡磨损保护熔断锁定，停止自动复开！`);
                return;
            }

            if (nextReopenCount > maxReopen) {
                this.addLog('WARNING', `⚠️ [原仓位复开] 拦截: ${pos.symbol} ${pos.side} 复开次数 (${nextReopenCount}) 超过最大限制 (${maxReopen})`);
                return;
            }
        }

        const nextTotalRefill = isNormalAutoReopen ? 0 : (currentRefillCount + 1);
        this.lastReopenTimes[throttleKey] = now;

        // 根据 Option A（选项 A）：
        // 初始的 USDT 本金金额（如 100 U）保持完全一致，币数根据当前最新价格重新计算。
        // 原仓位第一次开仓的币数 * 原仓位第一次开仓的价格 = 初始的 USDT 本金金额
        const originalInitialQty = pos.initialAmount !== undefined ? pos.initialAmount : (pos.amount + (pos.amputatedAmount || 0));
        const originalEntryPrice = pos.entryPrice || pos.markPrice;
        const initialUsdtCost = originalInitialQty * originalEntryPrice;

        const corrId = pos.correlationId || nextReopenCount;

        const refPrice = pos.markPrice || pos.entryPrice || 0;
        const extraProps: Partial<Position> = {
            isReopened: true,
            reopenCount: nextReopenCount,
            refillCount: nextTotalRefill,
            correlationId: corrId,
            parentEntryId: pos.entryId,
            entryPrice: refPrice > 0 ? refPrice : undefined,
            markPrice: refPrice > 0 ? refPrice : undefined,
            triggerReason: isNormalAutoReopen ? reason : undefined,
            // 🔒 [新周期绝对零负债] 复开属于全新一轮开仓生命周期，坚决物理隔离历史负债
            cumulativeAmputationLoss: 0,
            cumulativeHedgeLoss: 0,
            cumulativeAmputationProfit: 0,
            cumulativeHedgeProfit: 0,
            isAmputated: false,
            amputatedAmount: 0,
            isHedged: false,
            isOscillationLocked: false,
            ema10Cross20Price: pos.ema10Cross20Price || pos.entryEmas?.ema20 || pos.entryEmas?.ema10 || refPrice,
            exchange: pos.exchange || this.settings?.system?.activeExchange || 'BINANCE'
        };

        // 检查复开后是否达到熔断上限（仅防爆/断臂解套复开且未开启阶梯防爆时生效）
        if (!isNormalAutoReopen && fuseEnabled && nextTotalRefill >= maxRetries) {
            extraProps.isOscillationLocked = true;
            const mode = this.settings?.stopLoss?.fuseActionMode || 'MANUAL';
            const alertEnabled = this.settings?.stopLoss?.fuseAlertEnabled !== false;
            const displaySym = pos.symbol.replace('USDT', '');

            if (mode === 'AUTO_CLOSE') {
                if (alertEnabled) {
                    audioService.speakRepeatedly(`${displaySym}防爆对冲已经达到${nextTotalRefill}次补仓，已自动清仓止损`, 3, 1800);
                }
                this.addLog('WARNING', `🛡️ [震荡磨损熔断] ${pos.symbol} 对冲解套复开累计达到上限(${nextTotalRefill}次)，模式为【自动清仓止损】，正在市价全平该币仓位！`);
                if (typeof window !== 'undefined') {
                    window.dispatchEvent(new CustomEvent('savior_fuse_alert', {
                        detail: { symbol: pos.symbol, count: nextTotalRefill, mode: 'AUTO_CLOSE' }
                    }));
                }
                setTimeout(() => {
                    this.closeAllPositionsForSymbol(pos.symbol, `震荡磨损熔断自动清仓止损 (累计补仓/复开达${nextTotalRefill}次)`);
                }, 400);
            } else {
                if (alertEnabled) {
                    audioService.speakRepeatedly(`${displaySym}防爆对冲已经达到${nextTotalRefill}次补仓，请人工尽快处理`, 3, 1800);
                }
                this.addLog('WARNING', `🛡️ [震荡磨损熔断] ${pos.symbol} 对冲解套复开累计达到上限(${nextTotalRefill}次)，模式为【人工介入处理】，已停止后续自动砍仓与复开！`);
                if (typeof window !== 'undefined') {
                    window.dispatchEvent(new CustomEvent('savior_fuse_alert', {
                        detail: { symbol: pos.symbol, count: nextTotalRefill, mode: 'MANUAL' }
                    }));
                }
            }
        }

        if (this.shouldDispatchExchangeOrder(pos) && this.onRealReopen) {
            this.registerPendingRealOpenProps(pos.symbol, pos.side, extraProps);
            this.addLog('INFO', `⚡ [实盘自动复开触发] 正在向币安发送原仓位复开指令: ${pos.symbol} ${pos.side} | 原始金额: ${initialUsdtCost.toFixed(2)} USDT | 原因: ${reason}`);
            this.onRealReopen(pos.symbol, pos.side, initialUsdtCost, reason, extraProps);
            return;
        }

        // 调用 openPosition，不传入额外的 amount 和 initialAmount 覆盖属性，
        // 这样 openPosition 会基于 initialUsdtCost 自动根据当前最新执行价格（executionPrice）计算出全新的币数并将其作为 amount 与 initialAmount 存入新仓位。
        this.openPosition(
            pos.symbol, 
            pos.side, 
            initialUsdtCost, 
            pos.markPrice, 
            pos.signalTf || '1m', 
            undefined, 
            undefined, 
            extraProps
        );
        this.addLog('SUCCESS', `🔄 [原仓位复开] 已开启独立复开仓位: ${pos.symbol} ${pos.side} | 原始金额: ${initialUsdtCost.toFixed(2)} USDT | 原因: ${reason} | 复开次数: ${nextReopenCount}`);
        
        // Voice announcement for simulated reopen
        const cleanSym = pos.symbol.replace('USDT', '');
        audioService.speak(`${cleanSym}对冲仓盈利解套，主仓位已自动复开`, true);

        this.emitUpdate(true);
    }

    /**
     * 精确判定仓位是否为防爆对冲仓位（对冲从仓）还是原仓位（主仓）
     */
    private isHedgePosition(pos: Position): boolean {
        if (!pos) return false;
        // 1. 显式对冲主仓引用或 HEDGE 前缀
        if (pos.mainPositionId || pos.entryId?.startsWith('HEDGE_') || (pos as any).is_hedge === true) {
            return true;
        }
        // 2. 显式对冲触发标记
        if (pos.triggerReason?.includes('防爆对冲') || pos.triggerReason?.includes('对冲开仓')) {
            return true;
        }
        // 3. 关联同币种对手单判定
        const cleanSym = normalizeSymbol(pos.symbol);
        const opposing = this.positions.find(p => normalizeSymbol(p.symbol) === cleanSym && p.side !== pos.side && (p.amount > 0 || p.isAmputated));
        if (opposing) {
            if (opposing.mainPositionId === pos.entryId) {
                return false; // opposing 对冲了 pos，所以 pos 是主仓
            }
            if (pos.mainPositionId === opposing.entryId) {
                return true; // pos 对冲了 opposing，所以 pos 是对冲仓
            }
            if (opposing.triggerReason?.includes('防爆对冲') && !pos.triggerReason?.includes('防爆对冲')) {
                return false;
            }
            if (pos.triggerReason?.includes('防爆对冲') && !opposing.triggerReason?.includes('防爆对冲')) {
                return true;
            }
            // 开仓时间晚的为对冲仓
            if ((pos.entryTime || 0) > (opposing.entryTime || 0) + 1000) {
                return true;
            }
            if ((opposing.entryTime || 0) > (pos.entryTime || 0) + 1000) {
                return false;
            }
        }
        // 4. 检查关联交易日志
        const myOpenLog = this.tradeLogs.find(l => (l.entry_id === pos.entryId || (normalizeSymbol(l.symbol) === cleanSym && l.direction === pos.side)) && l.status === 'OPEN');
        if (myOpenLog) {
            if (myOpenLog.is_hedge) return true;
            if (myOpenLog.exit_reason?.includes('防爆对冲') || (myOpenLog as any).action?.includes('防爆对冲')) return true;
        }
        return false;
    }

    // 🔒 @LOCKED: [断臂求生 - 砍仓执行内核] 严禁在未获用户直接指令前修改本方法
    public amputate(position: Position, ratio: number, reason: string, isManual: boolean = false) {
        const cleanSym = normalizeSymbol(position.symbol);
        const isManualOp = isManual || reason.includes('手动');

        // 🔒 [断臂求生双边完整对冲硬锁] 
        // 铁律 1：如果任一方处于被砍待补仓状态 (isAmputated 为 true 或待补仓数量 > 0)，绝对严禁发起连续二次砍仓！
        const opposingPos = this.positions.find(p => normalizeSymbol(p.symbol) === cleanSym && p.side !== position.side);
        if (!opposingPos || position.amount <= 0.0001 || opposingPos.amount <= 0.0001) {
            console.warn(`[Amputation Lock] 🛡️ 拦截砍仓: ${position.symbol} 对手仓位不存在或数量为0`);
            return;
        }

        const totalAmpCount = Math.max(position.amputationCount || 0, opposingPos.amputationCount || 0);
        const totalRefillCount = Math.max(position.refillCount || 0, opposingPos.refillCount || 0);
        const isAnyAmputated = totalAmpCount > totalRefillCount ||
            this.amputatedSymbolsInCycle.has(cleanSym) ||
            !!position.isAmputated || (position.amputatedAmount || 0) > 0 ||
            !!opposingPos.isAmputated || (opposingPos.amputatedAmount || 0) > 0;
        if (!isManualOp && isAnyAmputated) {
            console.warn(`[Amputation Lock] 🛡️ 拦截二次砍仓: ${position.symbol} 前次砍仓尚未完成回踩补仓 (砍仓:${totalAmpCount}次 vs 补仓:${totalRefillCount}次)，必须等回踩补仓恢复后方可再次砍仓！`);
            return;
        }

        // 铁律 2：数量比例防御 (双保险，防止大幅失衡仍未补仓时误砍)
        const maxAmt = Math.max(position.amount, opposingPos.amount);
        const minAmt = Math.min(position.amount, opposingPos.amount);
        if (!isManualOp && maxAmt > 0 && ((maxAmt - minAmt) / maxAmt) > 0.45) {
            console.warn(`[Amputation Lock] 🛡️ 拦截二次砍仓: ${position.symbol} 两边数量相差悬殊(当前:${position.amount.toFixed(4)} vs 对手:${opposingPos.amount.toFixed(4)})，说明有减仓未补齐，严禁连续砍仓！`);
            return;
        }

        // 🔒 [震荡磨损保护熔断机制] 检查当前币种熔断状态与循环次数（交易员手动砍仓特权放行；启动阶梯防爆时失效）
        const currentAmpCount = position.amputationCount || 0;
        const currentRefillCount = position.refillCount || 0;
        const maxRetries = this.settings?.stopLoss?.maxHedgeRetries || 3;
        if (
            !isManualOp &&
            !this.settings?.stopLoss?.staircaseAntiLiqEnabled &&
            (position.isOscillationLocked || (this.isOscillationFuseActive() && (currentAmpCount >= maxRetries || currentRefillCount >= maxRetries)))
        ) {
            console.warn(`[Amputation Fuse] 🛡️ 震荡磨损保护熔断拦截: ${position.symbol} 已触发熔断(补仓${currentRefillCount}次/砍仓${currentAmpCount}次)，停止继续砍仓！`);
            return;
        }

        // 🔒 [断臂求生防重复砍仓安全锁] 8秒内不允许对同一仓位进行二次砍仓，留足币安执行与API同步时间
        const now = Date.now();
        const lastAmp = position.lastAmputationTime || 0;
        if (now - lastAmp < 8000) {
            console.warn(`[Amputation Cooldown] 🛡️ 拦截重复砍仓触发: ${position.symbol} ${position.side} 处于8秒冷却中(上次砍仓: ${now - lastAmp}ms前)`);
            return;
        }

        const cutAmount = position.amount * (ratio / 100);

        if (this.shouldDispatchExchangeOrder(position)) {
            if (this.isInFlightAmputation(cleanSym, position.side) || this.isInFlightClosing(cleanSym, position.side)) {
                console.warn(`[Amputation Lock] 🛡️ 拦截并发砍仓请求: ${position.symbol} ${position.side} 已有在途平仓/砍仓执行中`);
                return;
            }
            // 🔒【实盘绝对零虚假铁律】在实盘模式下，严禁提前修改 position.isAmputated、amputatedAmount、amputationCount 等状态！
            // 仅记录在途触发时间戳防止短时间重复提交，一切持仓扣减、标记与负债记录严格等待 handleRealAmputationSuccess 收到币安真实成功回执后执行！
            position.lastAmputationTime = now;
            if (this.onRealClose) {
                this.onRealClose(position, reason, cutAmount, ratio);
            }
            return;
        }
        
        position.lastAmputationTime = now;
        this.amputatedSymbolsInCycle.add(cleanSym);
        
        // 模拟模式下立即同步标记已砍仓与被砍数量
        position.isAmputated = true;
        position.isHedged = true;
        position.amputationEntryPrice = position.entryPrice;
        if (!position.originalEntryPrice) {
            position.originalEntryPrice = position.entryPrice;
        }
        position.amputatedAmount = (position.amputatedAmount || 0) + cutAmount;
        position.amputationCount = currentAmpCount + 1;
        if (opposingPos) {
            opposingPos.amputationCount = position.amputationCount;
            opposingPos.isHedged = true;
        }
        
        // 记录砍仓的实际盈亏 (严格基于实际被砍数量 cutAmount 及基准开仓价与最新标记价之差精确核算)
        const isLong = position.side === PositionSide.LONG;
        const currentMark = position.markPrice || position.entryPrice;
        const priceDiff = isLong ? (currentMark - position.entryPrice) : (position.entryPrice - currentMark);
        const cutProfitPercent = position.entryPrice > 0 ? (priceDiff / position.entryPrice) * 100 : (position.unrealizedPnLPercentage || 0);
        const realizedPnL = priceDiff * cutAmount;
        
        position.amount -= cutAmount;
        if (position.amount <= 0.0001) {
            position.amount = 0;
            position.isAmputatedToZero = true;
            this.positions = this.positions.filter(p => p.entryId !== position.entryId);
        }
        
        if (realizedPnL < 0) {
            position.cumulativeAmputationLoss = (position.cumulativeAmputationLoss || 0) + Math.abs(realizedPnL);
            // 🔒 [单币负债继承] 如果存在对冲对手单（存活仓位），立即将本次砍仓亏损负债同步继承给对手单
            if (opposingPos) {
                opposingPos.cumulativeAmputationLoss = (opposingPos.cumulativeAmputationLoss || 0) + Math.abs(realizedPnL);
            }
        } else {
            position.cumulativeAmputationProfit = (position.cumulativeAmputationProfit || 0) + realizedPnL;
            if (opposingPos) {
                opposingPos.cumulativeAmputationProfit = (opposingPos.cumulativeAmputationProfit || 0) + realizedPnL;
            }
        }
        
        // now is already declared at the top of amputate method
        const isStopLoss = realizedPnL < 0;
        const wasEverHedged = position.isHedged || (position.hedgeRetries || 0) > 0 || !!position.mainPositionId || (position.cumulativeHedgeLoss || 0) > 0 || (position.cumulativeHedgeProfit || 0) > 0;

        const isHedgePos = this.isHedgePosition(position);
        const cutActionName = isHedgePos ? `防爆对冲砍仓 (${ratio}%)` : `原仓位砍仓 (${ratio}%)`;

        // 🔒 [止损砍仓独立记录流水铁律]
        const cutCostUsdt = cutAmount * position.entryPrice;
        const cutLogEntry: TradeLog = {
            symbol: position.symbol,
            entry_id: `${position.entryId || position.symbol}_cut_${now}`,
            parent_entry_id: position.entryId,
            status: 'CLOSED',
            profit_usdt: realizedPnL,
            profit_percent: cutProfitPercent,
            exit_reason: reason || cutActionName,
            is_hedge: isHedgePos,
            entry_timestamp: position.entryTime || now,
            exit_timestamp: now,
            direction: position.side,
            cost_usdt: cutCostUsdt,
            entry_price: position.entryPrice,
            exit_price: position.markPrice || position.entryPrice,
            current_amount: cutAmount,
            timeframe: (position as any).timeframe
        };
        this.tradeLogs.unshift(cutLogEntry);

        // 🔒 原仓位的开仓价值即时扣减为留存金额（严禁命中补仓子流水）
        const parentOpenLog = this.tradeLogs.find(l =>
            l.status === 'OPEN' &&
            !l.parent_entry_id &&
            !l.exit_reason?.includes('补仓') &&
            !l.entry_id?.includes('_refill_') &&
            !l.entry_id?.includes('_heal_refill_') &&
            (l.entry_id === position.entryId || (normalizeSymbol(l.symbol) === cleanSym && l.direction === position.side))
        );
        if (parentOpenLog) {
            parentOpenLog.cost_usdt = Math.max(0, parentOpenLog.cost_usdt - cutCostUsdt);
            parentOpenLog.current_amount = position.amount;
        }

        // Add sub-event to main log
        this.addTradeEvent(position, cutActionName, position.markPrice, cutAmount, reason, realizedPnL);

        // 真实扣除或增加账户余额
        this.account.marginBalance += realizedPnL;
        this.account.totalBalance = this.account.marginBalance;
        
        if (realizedPnL >= 0) {
            this.addLog('SUCCESS', `💰 部分止盈: ${position.symbol} ${position.side} 减仓 ${ratio}% | 数量: ${cutAmount.toFixed(4)} (约 ${cutCostUsdt.toFixed(2)} USDT) | 实现盈利: +${realizedPnL.toFixed(2)} USDT | ${reason}`);
        } else {
            this.addLog('WARNING', `✂️ 部分止损: ${position.symbol} ${position.side} 减仓 ${ratio}% | 数量: ${cutAmount.toFixed(4)} (约 ${cutCostUsdt.toFixed(2)} USDT) | 实现亏损: ${realizedPnL.toFixed(2)} USDT | ${reason}`);
        }
        this.syncPositionsToStorage(false);
        this.emitUpdate(true);
    }

    public handleRealAmputationSuccess(
        symbol: string, 
        side: PositionSide, 
        cutAmount: number, 
        ratio: number, 
        reason: string, 
        realizedPnL: number,
        execData?: { orderId?: string | number, price?: number, qty?: number, realizedPnl?: number },
        fallbackPosition?: Position
    ) {
        const cleanSym = normalizeSymbol(symbol);
        this.amputatedSymbolsInCycle.add(cleanSym);
        const ampKey = `${cleanSym}_${side}`;
        const inFlightAmp = this.inFlightAmputationPool.get(ampKey) || this.inFlightAmputationPool.get(cleanSym);
        this.clearInFlightAmputation(cleanSym, side);

        let position = this.positions.find(p => normalizeSymbol(p.symbol) === cleanSym && p.side === side);
        const opposingPos = this.positions.find(p => normalizeSymbol(p.symbol) === cleanSym && p.side !== side);

        // 🔒 [强兜底防丢负债] 即使 position 刚好被其它异步通道先移除，仍从在途快照、入参 fallbackPosition 或 OPEN 流水恢复被砍仓对象，确保 100% 记入对手仓负债与 cutLogEntry！
        const wasAlreadyRemoved = !position;
        if (!position) {
            if (inFlightAmp && inFlightAmp.side === side && inFlightAmp.snapshotPos) {
                position = { ...inFlightAmp.snapshotPos };
            } else if (fallbackPosition) {
                position = { ...fallbackPosition };
            } else {
                const openLog = this.tradeLogs.find(l =>
                    normalizeSymbol(l.symbol) === cleanSym &&
                    l.direction === side &&
                    l.status === 'OPEN' &&
                    !l.parent_entry_id &&
                    !l.exit_reason?.includes('补仓') &&
                    !l.entry_id?.includes('_refill_')
                );
                if (openLog || opposingPos) {
                    position = {
                        symbol: opposingPos?.symbol || openLog?.symbol || symbol,
                        side,
                        amount: cutAmount,
                        entryPrice: openLog?.entry_price || execData?.price || opposingPos?.entryPrice || 0,
                        markPrice: execData?.price || opposingPos?.markPrice || openLog?.entry_price || 0,
                        liquidationPrice: 0,
                        unrealizedPnL: realizedPnL,
                        unrealizedPnLPercentage: 0,
                        entryId: openLog?.entry_id || `amp_fallback_${cleanSym}_${side}_${Date.now()}`,
                        entryTime: openLog?.entry_timestamp || opposingPos?.entryTime || Date.now(),
                        isHedged: true,
                        mainPositionId: openLog?.main_entry_id,
                        leverage: opposingPos?.leverage || 20
                    };
                }
            }
        }
        if (!position) return;

        const now = Date.now();
        if (execData?.orderId) {
            this.registerExecutedOrderId(execData.orderId);
        }
        position.lastAmputationTime = now;
        position.isAmputated = true;
        position.isHedged = true;
        position.amputationEntryPrice = position.entryPrice;
        if (!position.originalEntryPrice) {
            position.originalEntryPrice = position.entryPrice;
        }
        const currentAmpCount = Math.max(position.amputationCount || 0, opposingPos?.amputationCount || 0);
        position.amputationCount = currentAmpCount + 1;
        if (opposingPos) {
            opposingPos.amputationCount = position.amputationCount;
            opposingPos.isHedged = true;
        }
        
        position.amount = wasAlreadyRemoved ? 0 : Math.max(0, position.amount - cutAmount);
        if (position.amount <= 0.0001) {
            position.amount = 0;
            position.isAmputatedToZero = true;
            position.amputatedAmount = 0;
            this.recentlyClosedKeys.set(`${cleanSym}_${side}`, now);
            this.positions = this.positions.filter(p => p.entryId !== position!.entryId && !(normalizeSymbol(p.symbol) === cleanSym && p.side === side));
        } else {
            position.amputatedAmount = (position.amputatedAmount || 0) + cutAmount;
        }

        if (realizedPnL < 0) {
            const cutOrderId = execData?.orderId ? String(execData.orderId) : `${position.entryId || position.symbol}_cut_${now}`;
            if (!this.processedDebtOrderKeys.has(cutOrderId)) {
                this.processedDebtOrderKeys.add(cutOrderId);
                position.cumulativeAmputationLoss = (position.cumulativeAmputationLoss || 0) + Math.abs(realizedPnL);
                // 🔒 [单币负债继承] 如果存在对冲对手单（存活仓位），立即将本次砍仓亏损负债同步继承给对手单，确保砍仓后负债不随仓位归零而丢失
                if (opposingPos) {
                    opposingPos.cumulativeAmputationLoss = (opposingPos.cumulativeAmputationLoss || 0) + Math.abs(realizedPnL);
                }
            }
        } else {
            position.cumulativeAmputationProfit = (position.cumulativeAmputationProfit || 0) + realizedPnL;
            if (opposingPos) {
                opposingPos.cumulativeAmputationProfit = (opposingPos.cumulativeAmputationProfit || 0) + realizedPnL;
            }
        }

        const isHedgePos = this.isHedgePosition(position);
        const cutActionName = isHedgePos ? `防爆对冲砍仓 (${ratio}%)` : `原仓位砍仓 (${ratio}%)`;

        // 🔒 [实盘独立记录止损砍仓流水铁律]
        const isLong = position.side === PositionSide.LONG;
        const execMark = execData?.price || position.markPrice || position.entryPrice;
        const priceDiff = isLong ? (execMark - position.entryPrice) : (position.entryPrice - execMark);
        const cutProfitPercent = position.entryPrice > 0 ? (priceDiff / position.entryPrice) * 100 : (position.unrealizedPnLPercentage || 0);

        const cutCostUsdt = cutAmount * position.entryPrice;
        const orderIdStr = execData?.orderId ? String(execData.orderId) : undefined;

        // 检查是否已被其它通道抢先生成了同 orderId 的 CLOSED 日志，若有则直接升级为规范的砍仓流水标签与金额
        const existingOrderLog = orderIdStr
            ? this.tradeLogs.find(l => l.status === 'CLOSED' && l.binance_order_id && String(l.binance_order_id) === orderIdStr)
            : undefined;

        if (existingOrderLog) {
            existingOrderLog.parent_entry_id = existingOrderLog.parent_entry_id || position.entryId;
            existingOrderLog.profit_usdt = realizedPnL;
            existingOrderLog.profit_percent = cutProfitPercent;
            existingOrderLog.exit_reason = reason || cutActionName;
            existingOrderLog.is_hedge = isHedgePos;
            existingOrderLog.cost_usdt = cutCostUsdt;
            existingOrderLog.entry_price = position.entryPrice;
            existingOrderLog.exit_price = execMark;
            existingOrderLog.current_amount = cutAmount;
        } else {
            const cutLogEntry: TradeLog = {
                symbol: position.symbol,
                entry_id: `${position.entryId || position.symbol}_cut_${now}`,
                binance_order_id: orderIdStr,
                parent_entry_id: position.entryId,
                status: 'CLOSED',
                profit_usdt: realizedPnL,
                profit_percent: cutProfitPercent,
                exit_reason: reason || cutActionName,
                is_hedge: isHedgePos,
                entry_timestamp: position.entryTime || now,
                exit_timestamp: now,
                direction: position.side,
                cost_usdt: cutCostUsdt,
                entry_price: position.entryPrice,
                exit_price: execMark,
                current_amount: cutAmount,
                timeframe: (position as any).timeframe
            };
            this.tradeLogs.unshift(cutLogEntry);
        }

        // 🔒 原仓位的开仓价值即时扣减为留存金额（严禁命中补仓子流水）
        const parentOpenLog = this.tradeLogs.find(l =>
            l.status === 'OPEN' &&
            !l.parent_entry_id &&
            !l.exit_reason?.includes('补仓') &&
            !l.entry_id?.includes('_refill_') &&
            !l.entry_id?.includes('_heal_refill_') &&
            (l.entry_id === position!.entryId || (normalizeSymbol(l.symbol) === cleanSym && l.direction === position!.side))
        );
        if (parentOpenLog) {
            parentOpenLog.cost_usdt = Math.max(0, parentOpenLog.cost_usdt - cutCostUsdt);
            parentOpenLog.current_amount = position.amount;
        }

        // Add sub-event to main log
        this.addTradeEvent(position, cutActionName, position.markPrice || position.entryPrice, cutAmount, reason, realizedPnL);

        // 真实扣除或增加账户余额
        this.account.marginBalance += realizedPnL;
        this.account.totalBalance = this.account.marginBalance;
        
        if (realizedPnL >= 0) {
            this.addLog('SUCCESS', `💰 [实盘部分止盈成功] ${position.symbol} ${position.side} 减仓 ${ratio}% | 数量: ${cutAmount.toFixed(4)} (约 ${cutCostUsdt.toFixed(2)} USDT) | 实现盈利: +${realizedPnL.toFixed(2)} USDT | ${reason}`);
        } else {
            this.addLog('WARNING', `✂️ [实盘部分止损成功] ${position.symbol} ${position.side} 减仓 ${ratio}% | 数量: ${cutAmount.toFixed(4)} (约 ${cutCostUsdt.toFixed(2)} USDT) | 实现亏损: ${realizedPnL.toFixed(2)} USDT | ${reason}`);
            // 🔒【负债账单只记入一次】立即核准并同步双方负债
            this.recalculateSymbolAmputationDebt(cleanSym);
        }
        this.syncPositionsToStorage(false);
        this.emitUpdate(true);
    }

    // 🔒 @LOCKED: [断臂求生/回踩补仓 - 执行内核] 严禁在未获用户直接指令前修改本方法
    public refill(position: Position, reason: string, customRefillQty?: number | boolean, isManualParam?: boolean) {
        if (!this.isNetworkHealthy) {
            this.addLog('WARNING', `网络异常拦截: 拒绝补仓 ${position.symbol} ${position.side}`);
            return;
        }

        const isManual = typeof customRefillQty === 'boolean' ? customRefillQty : (isManualParam ?? reason.includes('手动'));
        const explicitQty = typeof customRefillQty === 'number' ? customRefillQty : undefined;

        const cleanSym = normalizeSymbol(position.symbol);
        const lockKey = `${cleanSym}_${position.side}`;

        // 🛡️ [Hedge State Lock for Refill]
        const upperSymbol = position.symbol.toUpperCase();
        const oppositePos = this.positions.find(p => 
            p.symbol.toUpperCase() === upperSymbol && 
            p.side !== position.side && 
            p.amount > 0
        );

        const isRescueRefill = isManual || reason.includes('断臂') || reason.includes('求生');

        // 🔒 [一砍一补硬计数器门禁]：砍仓1次严格只允许补仓1次！若补仓次数已追平或超过砍仓次数，强制锁定并持久化落盘
        const totalAmpCount = Math.max(position.amputationCount || 0, oppositePos?.amputationCount || 0);
        const totalRefillCount = Math.max(position.refillCount || 0, oppositePos?.refillCount || 0);
        if (!isManual && totalAmpCount > 0 && totalRefillCount >= totalAmpCount) {
            if (position.isAmputated || (position.amputatedAmount || 0) > 0) {
                position.isAmputated = false;
                position.amputatedAmount = 0;
                delete position.amputationEntryPrice;
                this.amputatedSymbolsInCycle.delete(cleanSym);
                this.syncPositionsToStorage(false);
            }
            console.warn(`[Refill Quota Intercepted] 🛡️ 一砍一补硬锁拦截: ${position.symbol} ${position.side} 补仓次数(${totalRefillCount})已达到砍仓次数(${totalAmpCount})，拒绝重复补仓！`);
            return;
        }

        // 🔒 [有效对冲绝对禁补铁律]：当原仓位与对冲仓位数量一样多时（处于有效等额对冲），非断臂救世补仓绝对严禁补仓！
        if (oppositePos && !isRescueRefill && Math.abs(position.amount - oppositePos.amount) <= Math.max(position.amount, oppositePos.amount) * 0.05) {
            this.addLog('WARNING', `🛡️ [有效对冲禁补] ${position.symbol} 原仓位与对冲仓位数量一致(${position.amount.toFixed(4)})处于有效对冲状态，安全铁律拦截，绝对严禁补仓！`);
            return;
        }

        if (oppositePos && !isRescueRefill) {
            this.addLog('WARNING', `🛡️ [对冲补仓拦截] ${position.symbol} 处于双向持仓对冲状态，安全锁已激活，拒绝自动补仓！只有等断臂砍仓/平对冲之后才能补仓。`);
            return;
        }

        // 🔒 [精确补仓铁律：只补砍掉部分]
        // 自动断臂补仓必须严格处于 isAmputated 且仅补回被砍掉的真实数量，严禁在无被砍数量时用对冲差额乱补！
        if (!isManual && isRescueRefill && (!position.isAmputated || (position.amputatedAmount || 0) <= 0)) {
            console.warn(`[Refill Skipped] 🛡️ 自动断臂补仓拦截: ${position.symbol} ${position.side} 当前未处于被砍待补状态 (isAmputated=${position.isAmputated}, amputatedAmount=${position.amputatedAmount})`);
            return;
        }

        let refillAmount = (typeof explicitQty === 'number' && explicitQty > 0)
            ? explicitQty
            : (position.amputatedAmount || 0);

        if (!isManual && isRescueRefill && (position.amputatedAmount || 0) > 0) {
            // 自动断臂补仓数量严格封顶为实际被砍数量，确保“只补砍掉部分”
            refillAmount = Math.min(refillAmount, position.amputatedAmount!);
        } else if (isManual && refillAmount <= 0 && oppositePos && oppositePos.amount > position.amount) {
            refillAmount = Math.max(0, oppositePos.amount - position.amount);
        }

        if (refillAmount <= 0) {
            console.warn(`[Refill Skipped] 🛡️ 补仓数量计算为0: ${position.symbol} ${position.side} (customRefillQty=${explicitQty}, amputatedAmount=${position.amputatedAmount})`);
            return;
        }

        // 🔒 [震荡磨损保护熔断机制 Strategy 5] 熔断锁检测（交易员手动补仓特权放行；启动阶梯防爆时失效）
        const fuseEnabled = this.isOscillationFuseActive();
        const maxRetries = this.settings?.stopLoss?.maxHedgeRetries || 3;
        const currentRefillCount = position.refillCount || 0;
        if (
            !isManual &&
            !this.settings?.stopLoss?.staircaseAntiLiqEnabled &&
            (position.isOscillationLocked || (fuseEnabled && currentRefillCount >= maxRetries))
        ) {
            console.warn(`[Refill Locked] 🛡️ 拦截补仓: ${position.symbol} ${position.side} 已处于震荡磨损熔断锁定状态(补仓次数: ${currentRefillCount}/${maxRetries})`);
            return;
        }

        // 🔒 [第一层：在途并发锁] 防止网络请求耗时期间行情毫秒级跳动造成瞬间重复提交
        if (this.inFlightRefillPool.has(lockKey)) {
            console.warn(`[Refill In-Flight] 🛡️ 拦截重复补仓: ${position.symbol} ${position.side} 补仓正在在途处理中，严禁重复提交！`);
            return;
        }

        // 🔒 针对自动补仓增加15秒安全防抖冷却（手动操作保留3秒防连击），杜绝限频期间高频重发
        const now = Date.now();
        const lastRefill = Math.max(
            position.lastRefillTime || 0,
            this.lastRefillTimestampMap.get(lockKey) || 0
        );
        const cooldownThreshold = isManual ? 3000 : 15000;
        if (now - lastRefill < cooldownThreshold) {
            console.warn(`[Refill Cooldown] 🛡️ 补仓防抖中: ${position.symbol} ${position.side} (${now - lastRefill}ms)`);
            return;
        }

        if (this.shouldDispatchExchangeOrder(position)) {
            // 🔒【实盘绝对零虚假铁律】在实盘模式下，严禁提前清空 position.isAmputated、amputatedAmount！
            // 立即加上在途锁与持久时间戳，一切持仓增加、标记清空与流水记录严格等待 handleRealRefillSuccess 收到币安真实成功回执后执行！
            this.inFlightRefillPool.add(lockKey);
            this.lastRefillTimestampMap.set(lockKey, now);
            position.lastRefillTime = now;

            // 15秒安全超时防死锁（与实盘下单6s + 反查探针周期对齐，防止过早释放）
            setTimeout(() => {
                this.inFlightRefillPool.delete(lockKey);
            }, 15000);

            if (this.onRealOpen) {
                this.onRealOpen(position, refillAmount, reason);
            }
            return;
        }

        // 模拟模式下同步记录时间戳
        this.lastRefillTimestampMap.set(lockKey, now);
        position.lastRefillTime = now;

        // 🔒 [只补一次防重锁] 仅在模拟模式下立即清空被砍记录与待补仓数量，杜绝重复补仓
        position.isAmputated = false;
        position.amputatedAmount = 0;
        delete position.amputationEntryPrice;
        this.amputatedSymbolsInCycle.delete(normalizeSymbol(position.symbol));
        delete (position as any)._slTriggered;
        
        // Calculate new average entry price
        const currentTotalValue = position.amount * position.entryPrice;
        const refillValue = refillAmount * position.markPrice;
        const newTotalAmount = position.amount + refillAmount;
        const newEntryPrice = (currentTotalValue + refillValue) / newTotalAmount;
        
        position.entryPrice = newEntryPrice;
        position.amount = newTotalAmount;
        
        const wasEverHedged = position.isHedged || (position.hedgeRetries || 0) > 0 || !!position.mainPositionId || (position.cumulativeHedgeLoss || 0) > 0 || (position.cumulativeHedgeProfit || 0) > 0;

        // 🔒 [回踩补仓恢复母仓开仓价值]（严格排除任何补仓子流水，防止篡改历史补仓记录的金额与数量）
        const parentOpenLog = this.tradeLogs.find(l =>
            l.status === 'OPEN' &&
            !l.parent_entry_id &&
            !l.exit_reason?.includes('补仓') &&
            !l.entry_id?.includes('_refill_') &&
            !l.entry_id?.includes('_heal_refill_') &&
            (l.entry_id === position.entryId || (normalizeSymbol(l.symbol) === cleanSym && l.direction === position.side))
        );
        if (parentOpenLog) {
            parentOpenLog.cost_usdt = (parentOpenLog.cost_usdt || 0) + (refillAmount * position.entryPrice);
            parentOpenLog.current_amount = position.amount;
        }

        const isHedgePos = this.isHedgePosition(position);
        const refillActionName = isHedgePos ? '防爆对冲补仓' : '原仓位补仓';

        // Add sub-event to main log
        this.addTradeEvent(position, refillActionName, position.markPrice, refillAmount, reason);

        // 🔒 [实盘独立记录防爆对冲补仓流水铁律]
        const refillCostUsdt = refillAmount * (position.markPrice || position.entryPrice);
        const refillLogEntry: TradeLog = {
            symbol: position.symbol,
            entry_id: `${position.entryId || position.symbol}_refill_${now}`,
            parent_entry_id: position.entryId,
            status: 'OPEN',
            is_hedge: isHedgePos,
            entry_timestamp: now,
            direction: position.side,
            cost_usdt: refillCostUsdt,
            entry_price: position.markPrice || position.entryPrice,
            current_amount: refillAmount,
            timeframe: (position as any).timeframe,
            exit_reason: `${refillActionName} (${reason || '回踩补回'})`,
            events: [{
                timestamp: now,
                action: refillActionName,
                price: position.markPrice || position.entryPrice,
                amount: refillAmount,
                reason: reason || '回踩补回'
            }]
        };
        this.tradeLogs.unshift(refillLogEntry);

        // 重置砍仓记录，但保留历史亏损记录用于算总账
        position.isAmputated = false;
        position.amputatedAmount = 0;
        this.amputatedSymbolsInCycle.delete(normalizeSymbol(position.symbol));
        // 重置止损标记，允许再次触发止损
        delete (position as any)._slTriggered;

        // 🔒 [震荡磨损熔断统计] 累计补仓次数与双向同步
        const nextRefillCount = Math.max(position.refillCount || 0, oppositePos?.refillCount || 0) + 1;
        position.refillCount = nextRefillCount;
        if (oppositePos) {
            oppositePos.refillCount = nextRefillCount;
            oppositePos.lastRefillTime = now;
        }

        // 立即持久化落盘，防止重启后从缓存读回旧状态
        this.syncPositionsToStorage(false);

        // 🔒 检查震荡磨损熔断机制
        if (fuseEnabled && nextRefillCount >= maxRetries) {
            position.isOscillationLocked = true;
            if (oppositePos) oppositePos.isOscillationLocked = true;

            const mode = this.settings?.stopLoss?.fuseActionMode || 'MANUAL';
            const alertEnabled = this.settings?.stopLoss?.fuseAlertEnabled !== false;
            const displaySym = position.symbol.replace('USDT', '');

            if (mode === 'AUTO_CLOSE') {
                if (alertEnabled) {
                    audioService.speakRepeatedly(`${displaySym}防爆对冲已经达到${nextRefillCount}次补仓，已自动清仓止损`, 3, 1800);
                }
                this.addLog('WARNING', `🛡️ [震荡磨损熔断] ${position.symbol} 补仓达到上限(${nextRefillCount}次)，模式为【自动清仓止损】，正在市价全平该币双向仓位！`);
                if (typeof window !== 'undefined') {
                    window.dispatchEvent(new CustomEvent('savior_fuse_alert', {
                        detail: { symbol: position.symbol, count: nextRefillCount, mode: 'AUTO_CLOSE' }
                    }));
                }
                setTimeout(() => {
                    this.closeAllPositionsForSymbol(position.symbol, `震荡磨损熔断自动清仓止损 (补仓已达${nextRefillCount}次)`);
                }, 400);
            } else {
                if (alertEnabled) {
                    audioService.speakRepeatedly(`${displaySym}防爆对冲已经达到${nextRefillCount}次补仓，请人工尽快处理`, 3, 1800);
                }
                this.addLog('WARNING', `🛡️ [震荡磨损熔断] ${position.symbol} 补仓达到上限(${nextRefillCount}次)，模式为【人工介入处理】，已停止自动砍仓与补仓，等待人工处理！`);
                if (typeof window !== 'undefined') {
                    window.dispatchEvent(new CustomEvent('savior_fuse_alert', {
                        detail: { symbol: position.symbol, count: nextRefillCount, mode: 'MANUAL' }
                    }));
                }
            }
        }
        
        this.addLog('INFO', `🔄 补回仓位: ${position.symbol} ${position.side} 补回 ${refillAmount.toFixed(4)} (累计第${nextRefillCount}次补仓) | 新均价: ${newEntryPrice.toFixed(4)} | ${reason}`);
        this.emitUpdate(true);
    }

    /**
     * 手动/异常释放补仓在途锁（支持传入限频/失败退避冷却毫秒数）
     */
    public releaseInFlightRefill(symbol: string, side: PositionSide, backoffMs: number = 0) {
        const cleanSym = normalizeSymbol(symbol);
        const lockKey = `${cleanSym}_${side}`;
        this.inFlightRefillPool.delete(lockKey);
        if (backoffMs > 0) {
            // 基础防抖为 15000ms，偏移时间戳使实际冷却延长至 backoffMs
            const targetTimestamp = Date.now() + Math.max(0, backoffMs - 15000);
            this.lastRefillTimestampMap.set(lockKey, targetTimestamp);
            const position = this.positions.find(p => normalizeSymbol(p.symbol) === cleanSym && p.side === side);
            if (position) {
                position.lastRefillTime = targetTimestamp;
            }
        }
    }

    /**
     * 实盘补仓成功回调
     */
    public handleRealRefillSuccess(symbol: string, side: PositionSide, refillAmount: number, reason: string) {
        const cleanSym = normalizeSymbol(symbol);
        const lockKey = `${cleanSym}_${side}`;
        this.inFlightRefillPool.delete(lockKey);
        const successNow = Date.now();
        this.lastRefillTimestampMap.set(lockKey, successNow);

        const position = this.positions.find(p => normalizeSymbol(p.symbol) === cleanSym && p.side === side);
        const opposingPos = this.positions.find(p => normalizeSymbol(p.symbol) === cleanSym && p.side !== side);
        
        const totalAmpCount = Math.max(position?.amputationCount || 0, opposingPos?.amputationCount || 0);
        const currentMaxRefill = Math.max(position?.refillCount || 0, opposingPos?.refillCount || 0);
        const nextRefillCount = Math.max(currentMaxRefill + 1, totalAmpCount);
        
        if (position) {
            position.lastRefillTime = successNow;
            position.isAmputated = false;
            position.amputatedAmount = 0;
            delete position.amputationEntryPrice;
            position.refillCount = nextRefillCount;
            position.amount += refillAmount;
            delete (position as any)._slTriggered;

            // 🔒 [实盘回踩补仓恢复母仓开仓价值]（严格排除任何补仓子流水，防止将本次金额累加到上一条补仓记录上）
            const parentOpenLog = this.tradeLogs.find(l =>
                l.status === 'OPEN' &&
                !l.parent_entry_id &&
                !l.exit_reason?.includes('补仓') &&
                !l.entry_id?.includes('_refill_') &&
                !l.entry_id?.includes('_heal_refill_') &&
                (l.entry_id === position.entryId || (normalizeSymbol(l.symbol) === cleanSym && l.direction === side))
            );
            if (parentOpenLog) {
                parentOpenLog.cost_usdt = (parentOpenLog.cost_usdt || 0) + (refillAmount * position.entryPrice);
                parentOpenLog.current_amount = position.amount;
            }

            // 🔒 [实盘独立记录防爆对冲补仓流水铁律]
            const now = Date.now();
            const isHedgePos = position ? this.isHedgePosition(position) : false;
            const refillActionName = isHedgePos ? '防爆对冲补仓' : '原仓位补仓';
            const refillCostUsdt = refillAmount * (position.markPrice || position.entryPrice);
            const refillLogEntry: TradeLog = {
                symbol: symbol,
                entry_id: `${position.entryId || symbol}_refill_${now}`,
                parent_entry_id: position.entryId,
                status: 'OPEN',
                is_hedge: isHedgePos,
                entry_timestamp: now,
                direction: side,
                cost_usdt: refillCostUsdt,
                entry_price: position.markPrice || position.entryPrice,
                current_amount: refillAmount,
                timeframe: (position as any).timeframe,
                exit_reason: `${refillActionName} (${reason || '实盘回踩补回'})`,
                events: [{
                    timestamp: now,
                    action: refillActionName,
                    price: position.markPrice || position.entryPrice,
                    amount: refillAmount,
                    reason: reason || '实盘回踩补回'
                }]
            };
            this.tradeLogs.unshift(refillLogEntry);
            this.addTradeEvent(position, refillActionName, position.markPrice || position.entryPrice, refillAmount, reason);
        }
        if (opposingPos) {
            opposingPos.refillCount = nextRefillCount;
            opposingPos.lastRefillTime = successNow;
        }
        this.amputatedSymbolsInCycle.delete(cleanSym);

        // 🔒 当 totalRefillCount >= totalAmpCount 强制锁定 isAmputated = false 和 amputatedAmount = 0 时，立即持久化落盘
        this.syncPositionsToStorage(false);

        const fuseEnabled = this.isOscillationFuseActive();
        const maxRetries = this.settings?.stopLoss?.maxHedgeRetries || 3;

        if (fuseEnabled && nextRefillCount >= maxRetries) {
            if (position) position.isOscillationLocked = true;
            if (opposingPos) opposingPos.isOscillationLocked = true;

            const mode = this.settings?.stopLoss?.fuseActionMode || 'MANUAL';
            const alertEnabled = this.settings?.stopLoss?.fuseAlertEnabled !== false;
            const displaySym = symbol.replace('USDT', '');

            if (mode === 'AUTO_CLOSE') {
                if (alertEnabled) {
                    audioService.speakRepeatedly(`${displaySym}防爆对冲已经达到${nextRefillCount}次补仓，已自动清仓止损`, 3, 1800);
                }
                this.addLog('WARNING', `🛡️ [震荡磨损熔断] ${symbol} 实盘补仓达到上限(${nextRefillCount}次)，模式为【自动清仓止损】，正在市价全平该币双向仓位！`);
                if (typeof window !== 'undefined') {
                    window.dispatchEvent(new CustomEvent('savior_fuse_alert', {
                        detail: { symbol: symbol, count: nextRefillCount, mode: 'AUTO_CLOSE' }
                    }));
                }
                setTimeout(() => {
                    this.closeAllPositionsForSymbol(symbol, `震荡磨损熔断自动清仓止损 (补仓已达${nextRefillCount}次)`);
                }, 400);
            } else {
                if (alertEnabled) {
                    audioService.speakRepeatedly(`${displaySym}防爆对冲已经达到${nextRefillCount}次补仓，请人工尽快处理`, 3, 1800);
                }
                this.addLog('WARNING', `🛡️ [震荡磨损熔断] ${symbol} 实盘补仓达到上限(${nextRefillCount}次)，模式为【人工介入处理】，已停止自动砍仓与补仓，等待人工处理！`);
                if (typeof window !== 'undefined') {
                    window.dispatchEvent(new CustomEvent('savior_fuse_alert', {
                        detail: { symbol: symbol, count: nextRefillCount, mode: 'MANUAL' }
                    }));
                }
            }
        }

        this.emitUpdate(true);
    }

    /**
     * 一键全平指定币种的双向全部仓位 (用于熔断自动清仓或人工一键清仓)
     */
    public closeAllPositionsForSymbol(symbol: string, reason: string) {
        const cleanSym = normalizeSymbol(symbol);
        const matchingPositions = this.positions.filter(p => normalizeSymbol(p.symbol) === cleanSym);
        if (matchingPositions.length === 0) return;

        for (const pos of matchingPositions) {
            pos.isBeingClosed = true;
            if (this.shouldDispatchExchangeOrder(pos) && this.onRealClose) {
                this.onRealClose(pos, reason);
            }
            this.recordTradeLog(pos, reason);
        }

        this.positions = this.positions.filter(p => normalizeSymbol(p.symbol) !== cleanSym);
        this.cleanAmputatedPositionsForSymbol(symbol);
        this.amputatedSymbolsInCycle.delete(cleanSym);

        // 🔒 [一键全平/熔断清仓封存] 仓位已全部出局，彻底封存前序周期所有负债数据
        this.sealSymbolCycle(symbol);

        this.emitUpdate(true);
    }

    /**
     * 重置指定币种的震荡磨损熔断锁定状态与补仓/砍仓计数
     */
    public resetOscillationLock(symbol: string) {
        const cleanSym = normalizeSymbol(symbol);
        this.positions.forEach(p => {
            if (normalizeSymbol(p.symbol) === cleanSym) {
                p.isOscillationLocked = false;
                p.refillCount = 0;
                p.amputationCount = 0;
                p.hedgeRetries = 0;
            }
        });
        this.amputatedSymbolsInCycle.delete(cleanSym);
        this.addLog('INFO', `🔄 [震荡熔断已解除] ${symbol} 补仓与砍仓计数已重置为0，已恢复自动策略托管。`);
        this.emitUpdate(true);
    }

    public closeHedgeOnly(hedgeId: string, profit: number, reason: string) {
        const hedge = this.positions.find(p => p.entryId === hedgeId);
        if (hedge && hedge.mainPositionId) {
            hedge.isBeingClosed = true;
            const cleanHedgeSym = normalizeSymbol(hedge.symbol);
            const now = Date.now();
            this.recentlyClosedKeys.set(`${cleanHedgeSym}_${hedge.side}`, now);
            this.cooldowns[`${hedge.symbol}_${hedge.side}`] = now + 60000;
            this.saveCooldowns();
            const main = this.positions.find(p => p.entryId === hedge.mainPositionId);
            
            if (this.shouldDispatchExchangeOrder(hedge) && this.onRealClose) {
                this.onRealClose(hedge, reason);
            }

            if (main) {
                if (profit >= 0) {
                    main.cumulativeHedgeProfit = (main.cumulativeHedgeProfit || 0) + profit;
                    main.hedgeRetries = 0; // Reset consecutive failures on success
                } else {
                    main.cumulativeHedgeLoss = (main.cumulativeHedgeLoss || 0) + Math.abs(profit);
                }

                // 转移对冲单在期间通过断臂砍仓已经发生的累计损失（取极大值保全单币池唯一负债）
                if (hedge.cumulativeAmputationLoss) {
                    main.cumulativeAmputationLoss = Math.max(main.cumulativeAmputationLoss || 0, hedge.cumulativeAmputationLoss);
                }
                if (hedge.cumulativeAmputationProfit) {
                    main.cumulativeAmputationProfit = Math.max(main.cumulativeAmputationProfit || 0, hedge.cumulativeAmputationProfit);
                }

                // Do not reset isHedged to false, keep it marked as 'Original position'
                main.isHedged = true;
                main.isUnshackled = true; // 标记为主仓已解套并放行，全面允许标准止盈止损平仓
                
                // 标记对冲单平仓时间戳，启动 30 秒强制冷却
                main.lastHedgeClosedAt = Date.now();
                delete main.hedgeOrderInFlight;
                delete main.hedgeOrderInFlightTime;
                delete main.hedgeSignalTriggered;

                // 记录对冲单期间达到的极限价格，以及平仓时的标记价格，作为下一次必须突破的极值屏障
                const maxPnL = hedge.maxPnLPercent || 0;
                let newExtreme = 0;
                const currentMark = hedge.markPrice || hedge.entryPrice;
                if (hedge.side === PositionSide.SHORT) {
                    // 空对冲单盈利对应的是行情更低价格，极值为对冲期间最低价与当前价的更低者
                    newExtreme = hedge.entryPrice * (1 - maxPnL / 100);
                    const effectiveLowest = Math.min(newExtreme, currentMark);
                    if (main.extremePrice === undefined || effectiveLowest < main.extremePrice) {
                        main.extremePrice = effectiveLowest;
                    }
                } else {
                    // 多对冲单盈利对应的是行情更高价格，极值为对冲期间最高价与当前价的更高者
                    newExtreme = hedge.entryPrice * (1 + maxPnL / 100);
                    const effectiveHighest = Math.max(newExtreme, currentMark);
                    if (main.extremePrice === undefined || effectiveHighest > main.extremePrice) {
                        main.extremePrice = effectiveHighest;
                    }
                }
            }
            this.recordTradeLog(hedge, reason);

            // Add sub-event to main log
            const mainPos = this.positions.find(p => p.entryId === hedge.mainPositionId);
            if (mainPos) {
                this.addTradeEvent(mainPos, profit >= 0 ? '盈利平仓' : '止损平仓', hedge.markPrice, hedge.amount, reason, profit);
            }

            this.positions = this.positions.filter(p => p.entryId !== hedgeId && !(normalizeSymbol(p.symbol) === cleanHedgeSym && p.side === hedge.side));
            this.cleanAmputatedPositionsForSymbol(hedge.symbol);
            this.positions = this.positions.filter(p => p && (p.amount || 0) > 0.0001 && !p.isAmputatedToZero && !p.isBeingClosed);
            if (profit >= 0) {
                this.addLog('SUCCESS', `🐜 蚂蚁搬家: 对冲单止盈 | ${reason}`);
            } else {
                this.addLog('WARNING', `⚠️ 对冲单止损: ${reason}`);
            }
            this.emitUpdate(true);
        }
    }

    private findPrimaryOpenTradeLog(entryId: string | undefined, symKey: string, side: PositionSide): TradeLog | undefined {
        const isPrimaryCandidate = (l: TradeLog) =>
            l.status === 'OPEN' &&
            !l.parent_entry_id &&
            l.log_role !== 'PROCESS_REFILL' &&
            l.log_role !== 'PROCESS_CUT' &&
            !l.exit_reason?.includes('补仓') &&
            !l.exit_reason?.includes('加仓') &&
            !l.entry_id?.includes('_refill_') &&
            !l.entry_id?.includes('_heal_refill_');
        if (entryId) {
            const exact = this.tradeLogs.find(l => l.entry_id === entryId && isPrimaryCandidate(l));
            if (exact) return exact;
        }
        return this.tradeLogs.find(l => isPrimaryCandidate(l) && normalizeSymbol(l.symbol) === symKey && l.direction === side);
    }

    /**
     * 阶梯防爆解套还原专用：按精确数量部分减仓主仓（保留初始数量），结算对应比例盈亏并还原普通标记。
     */
    private trimMainPositionQuantity(
        mainPos: Position,
        closeQty: number,
        execPrice: number,
        reason: string
    ): { filledQty: number; avgPrice: number; filledAmountU: number } | null {
        const liveMain = this.positions.find(p => p.entryId === mainPos.entryId);
        if (!liveMain || !(liveMain.amount > 0) || !(closeQty > 0) || !(execPrice > 0)) {
            return null;
        }
        const safeKeepMin = 0.0001;
        const actualCloseQty = Math.min(closeQty, Math.max(0, liveMain.amount - safeKeepMin));
        if (!(actualCloseQty > 0)) {
            return null;
        }

        const priceDelta = liveMain.side === PositionSide.LONG
            ? execPrice - liveMain.entryPrice
            : liveMain.entryPrice - execPrice;
        const realizedPnl = priceDelta * actualCloseQty;
        this.account.marginBalance += realizedPnl;
        this.account.totalBalance = this.account.marginBalance;

        const now = Date.now();
        const entryPx = liveMain.entryPrice || execPrice;
        const trimCostUsdt = actualCloseQty * entryPx;
        const trimProfitPercent = entryPx > 0 ? (priceDelta / entryPx) * 100 : 0;
        const isHedgePos = this.isHedgePosition(liveMain);
        const trimActionName = realizedPnl >= 0 ? '清退还原减仓' : '清退还原止损';
        const cleanSym = normalizeSymbol(liveMain.symbol);

        liveMain.amount = Math.max(safeKeepMin, liveMain.amount - actualCloseQty);
        liveMain.cost_usdt = Math.round(liveMain.amount * liveMain.entryPrice * 100) / 100;
        liveMain.markPrice = execPrice;
        liveMain.unrealizedPnL = priceDelta * liveMain.amount;
        liveMain.unrealizedPnLPercentage = liveMain.entryPrice > 0
            ? (priceDelta / liveMain.entryPrice) * 100
            : 0;
        liveMain.isHedged = false;
        liveMain.isUnshackled = true;
        delete liveMain.hedgeSignalTriggered;

        this.tradeLogs.unshift({
            symbol: liveMain.symbol,
            entry_id: `${liveMain.entryId || liveMain.symbol}_cut_${now}_${Math.random().toString(36).slice(2, 6)}`,
            parent_entry_id: liveMain.entryId,
            status: 'CLOSED',
            log_role: 'PROCESS_CUT',
            profit_usdt: realizedPnl,
            profit_percent: trimProfitPercent,
            exit_reason: reason || trimActionName,
            is_hedge: isHedgePos,
            entry_timestamp: liveMain.entryTime || now,
            exit_timestamp: now,
            direction: liveMain.side,
            cost_usdt: trimCostUsdt,
            entry_price: liveMain.entryPrice,
            exit_price: execPrice,
            current_amount: actualCloseQty,
            correlationId: liveMain.correlationId,
            timeframe: (liveMain as any).signalTf || (liveMain as any).timeframe,
            events: [{
                timestamp: now,
                action: trimActionName,
                price: execPrice,
                amount: actualCloseQty,
                reason: reason || trimActionName,
                pnl: realizedPnl
            }]
        });

        const parentOpenLog = this.findPrimaryOpenTradeLog(liveMain.entryId, cleanSym, liveMain.side);
        if (parentOpenLog) {
            parentOpenLog.current_amount = liveMain.amount;
        }

        const filledAmountU = Math.round(actualCloseQty * execPrice * 100) / 100;
        this.addTradeEvent(
            liveMain,
            realizedPnl >= 0 ? '盈利平仓' : '止损平仓',
            execPrice,
            actualCloseQty,
            reason,
            realizedPnl
        );
        this.addLog(
            realizedPnl >= 0 ? 'SUCCESS' : 'INFO',
            `[阶梯防爆解套还原] ${liveMain.symbol} 部分清退新增主仓 ${actualCloseQty.toFixed(6)}，保留 ${liveMain.amount.toFixed(6)}，已实现 ${realizedPnl.toFixed(4)}U`
        );
        this.syncPositionsToStorage(false);
        this.emitUpdate(true);
        return { filledQty: actualCloseQty, avgPrice: execPrice, filledAmountU };
    }

    /**
     * 阶梯防爆 7 节点专用：按金额砍仓原 A（节点 7 允许归零），精确扣减 qty 并结算实际亏损。
     */
    private cutMainAForSevenNode(
        mainPos: Position,
        cutAmountU: number,
        execPrice: number,
        reason: string
    ): { filledQty: number; avgPrice: number; filledAmountU: number } | null {
        const liveMain = this.positions.find(p => p.entryId === mainPos.entryId);
        if (!liveMain || !(liveMain.amount > 0) || !(cutAmountU > 0) || !(execPrice > 0)) {
            return null;
        }
        const curCostU = Number(liveMain.cost_usdt) > 0
            ? Number(liveMain.cost_usdt)
            : liveMain.amount * (liveMain.entryPrice || execPrice);
        const actualCutU = Math.min(cutAmountU, curCostU);
        const ratio = curCostU > 0 ? actualCutU / curCostU : 0;
        const cutQty = ratio >= 0.9999 ? liveMain.amount : liveMain.amount * ratio;
        if (!(cutQty > 0)) return null;

        const priceDelta = liveMain.side === PositionSide.LONG
            ? execPrice - liveMain.entryPrice
            : liveMain.entryPrice - execPrice;
        const realizedPnl = priceDelta * cutQty;
        this.account.marginBalance += realizedPnl;
        this.account.totalBalance = this.account.marginBalance;

        const now = Date.now();
        const entryPx = liveMain.entryPrice || execPrice;
        const cutCostUsdt = cutQty * entryPx;
        const cutProfitPercent = entryPx > 0 ? (priceDelta / entryPx) * 100 : 0;
        const isHedgePos = this.isHedgePosition(liveMain);
        const cutActionName = isHedgePos ? '防爆对冲砍仓' : '原仓位砍仓';
        const cleanSym = normalizeSymbol(liveMain.symbol);

        const remainingQty = Math.max(0, liveMain.amount - cutQty);
        const remainingValU = remainingQty * (execPrice || liveMain.entryPrice || 0);
        const isFullCut = ratio >= 0.9999 || remainingQty <= 1e-9 || remainingValU <= 0.01;

        this.tradeLogs.unshift({
            symbol: liveMain.symbol,
            entry_id: `${liveMain.entryId || liveMain.symbol}_cut_${now}_${Math.random().toString(36).slice(2, 6)}`,
            parent_entry_id: liveMain.entryId,
            status: 'CLOSED',
            log_role: 'PROCESS_CUT',
            profit_usdt: realizedPnl,
            profit_percent: cutProfitPercent,
            exit_reason: reason || cutActionName,
            is_hedge: isHedgePos,
            entry_timestamp: liveMain.entryTime || now,
            exit_timestamp: now,
            direction: liveMain.side,
            cost_usdt: cutCostUsdt,
            entry_price: liveMain.entryPrice,
            exit_price: execPrice,
            current_amount: cutQty,
            correlationId: liveMain.correlationId,
            timeframe: (liveMain as any).signalTf || (liveMain as any).timeframe,
            events: [{
                timestamp: now,
                action: cutActionName,
                price: execPrice,
                amount: cutQty,
                reason: reason || cutActionName,
                pnl: realizedPnl
            }]
        });

        const parentOpenLog = this.findPrimaryOpenTradeLog(liveMain.entryId, cleanSym, liveMain.side);
        if (parentOpenLog) {
            parentOpenLog.current_amount = isFullCut ? 0 : remainingQty;
        }

        this.addTradeEvent(
            liveMain,
            realizedPnl >= 0 ? '盈利平仓' : '止损平仓',
            execPrice,
            cutQty,
            reason,
            realizedPnl
        );
        if (isFullCut) {
            this.positions = this.positions.filter(p => p.entryId !== liveMain.entryId);
        } else {
            liveMain.amount = remainingQty;
            liveMain.cost_usdt = Math.max(0, Math.round((curCostU - actualCutU) * 100) / 100);
            liveMain.markPrice = execPrice;
            liveMain.unrealizedPnL = priceDelta * remainingQty;
            liveMain.unrealizedPnLPercentage = liveMain.entryPrice > 0
                ? (priceDelta / liveMain.entryPrice) * 100
                : 0;
        }
        this.addLog('INFO', `[阶梯防爆7节点] ${liveMain.symbol} 砍仓原A ${actualCutU.toFixed(2)}U（剩余 ${remainingQty.toFixed(6)}），已实现 ${realizedPnl.toFixed(4)}U`);
        this.syncPositionsToStorage(this.positions.length === 0);
        this.emitUpdate(true);
        return { filledQty: cutQty, avgPrice: execPrice, filledAmountU: Math.round(actualCutU * 100) / 100 };
    }

    /**
     * 阶梯防爆 7 节点专用：独立子账本原 B 开仓/加仓（严禁与原 A 合并，直到触发合并/晋升条件）。
     */
    private openOrAddLegBForSevenNode(
        symKey: string,
        side: PositionSide,
        addAmountU: number,
        execPrice: number,
        reason: string,
        leverage: number,
        exchange: 'BINANCE' | 'OKX'
    ): { filledQty: number; avgPrice: number; filledAmountU: number } | null {
        if (!(addAmountU > 0) || !(execPrice > 0)) return null;
        const addQty = addAmountU / execPrice;
        const now = Date.now();
        const roundedAddU = Math.round(addAmountU * 100) / 100;

        const anchorMainPos = this.positions.find(
            p => normalizeSymbol(p.symbol) === symKey &&
                p.side === side &&
                !p.mainPositionId &&
                !String(p.entryId || '').startsWith(SEVEN_NODE_LEG_B_PREFIX) &&
                !String(p.triggerReason || '').includes(SEVEN_NODE_LEG_B_TAG)
        );
        const anchorMainOpenLog = this.findPrimaryOpenTradeLog(anchorMainPos?.entryId, symKey, side);
        const anchorMainId = anchorMainPos?.entryId || anchorMainOpenLog?.entry_id;
        const anchorCorrelationId = anchorMainPos?.correlationId || anchorMainOpenLog?.correlationId;
        const anchorTimeframe = (anchorMainPos as any)?.signalTf || anchorMainOpenLog?.timeframe;

        const existingB = this.positions.find(
            p => normalizeSymbol(p.symbol) === symKey &&
                p.side === side &&
                !p.mainPositionId &&
                (String(p.entryId || '').startsWith(SEVEN_NODE_LEG_B_PREFIX) || String(p.triggerReason || '').includes(SEVEN_NODE_LEG_B_TAG)) &&
                p.amount > 0 &&
                !p.isBeingClosed
        );
        if (existingB) {
            const oldQty = Number(existingB.amount || 0);
            const prevEntryPrice = Number(existingB.entryPrice || 0);
            const newQty = oldQty + addQty;
            existingB.entryPrice = newQty > 0
                ? (oldQty * prevEntryPrice + addQty * execPrice) / newQty
                : execPrice;
            existingB.amount = newQty;
            existingB.cost_usdt = Math.round(((Number(existingB.cost_usdt) || oldQty * prevEntryPrice) + addAmountU) * 100) / 100;
            existingB.markPrice = execPrice;
            existingB.triggerReason = reason;

            const parentRefId = existingB.parentEntryId || anchorMainId || existingB.entryId;
            this.tradeLogs.unshift({
                symbol: existingB.symbol,
                entry_id: `${existingB.entryId}_refill_${now}_${Math.random().toString(36).slice(2, 6)}`,
                parent_entry_id: parentRefId,
                status: 'OPEN',
                log_role: 'PROCESS_REFILL',
                is_hedge: false,
                entry_timestamp: now,
                direction: side,
                cost_usdt: roundedAddU,
                entry_price: execPrice,
                current_amount: addQty,
                correlationId: existingB.correlationId || anchorCorrelationId,
                timeframe: (existingB as any).signalTf || anchorTimeframe,
                exit_reason: reason || `原仓位B加仓 (${roundedAddU.toFixed(2)} U)`,
                events: [{
                    timestamp: now,
                    action: '原仓位B加仓',
                    price: execPrice,
                    amount: addQty,
                    reason: reason || `原仓位B加仓 ${roundedAddU.toFixed(2)} U`
                }]
            });
            const existingBOpenLog = this.tradeLogs.find(l => l.entry_id === existingB.entryId && l.status === 'OPEN');
            if (existingBOpenLog) {
                existingBOpenLog.current_amount = newQty;
                existingBOpenLog.entry_price = existingB.entryPrice;
                existingBOpenLog.cost_usdt = existingB.cost_usdt;
            }

            this.addTradeEvent(existingB, '补仓加码', execPrice, addQty, reason);
            this.syncPositionsToStorage(false);
            this.emitUpdate(true);
            return { filledQty: addQty, avgPrice: execPrice, filledAmountU: roundedAddU };
        }
        const entryId = `${SEVEN_NODE_LEG_B_PREFIX}${now}_${Math.random().toString(36).slice(2, 8)}`;
        const posB: Position = {
            symbol: symKey,
            side,
            amount: addQty,
            initialAmount: addQty,
            entryPrice: execPrice,
            markPrice: execPrice,
            liquidationPrice: side === PositionSide.LONG ? execPrice * 0.5 : execPrice * 1.5,
            unrealizedPnL: 0,
            unrealizedPnLPercentage: 0,
            entryId,
            entryTime: now,
            cost_usdt: roundedAddU,
            leverage,
            exchange,
            triggerReason: reason,
            ...(anchorMainId ? { parentEntryId: anchorMainId } : {}),
            ...(anchorCorrelationId !== undefined ? { correlationId: anchorCorrelationId } : {}),
            ...(anchorTimeframe ? { signalTf: anchorTimeframe } : {}),
        };
        this.positions.push(posB);

        this.tradeLogs.unshift({
            symbol: posB.symbol,
            entry_id: entryId,
            ...(anchorMainId ? { parent_entry_id: anchorMainId } : {}),
            status: 'OPEN',
            log_role: 'PROCESS_REFILL',
            is_hedge: false,
            entry_timestamp: now,
            direction: side,
            cost_usdt: roundedAddU,
            entry_price: execPrice,
            current_amount: addQty,
            correlationId: anchorCorrelationId,
            timeframe: anchorTimeframe,
            exit_reason: reason || `原仓位B开仓 (${roundedAddU.toFixed(2)} U)`,
            events: [{
                timestamp: now,
                action: '原仓位B开仓',
                price: execPrice,
                amount: addQty,
                reason: reason || `原仓位B开仓 ${roundedAddU.toFixed(2)} U`
            }]
        });

        this.addTradeEvent(posB, '策略开仓', execPrice, addQty, reason);
        this.syncPositionsToStorage(false);
        this.emitUpdate(true);
        return { filledQty: addQty, avgPrice: execPrice, filledAmountU: roundedAddU };
    }

    /**
     * 阶梯防爆 7 节点专用：解套还原时合并 B->A、节点 7 晋升 B 为普通 A，或节点 1/3/5 补足 A 至初始金额。
     */
    private mergeOrRestoreLegAForSevenNode(
        symKey: string,
        side: PositionSide,
        mainPos: Position | null,
        legBPos: Position | null,
        restoreToAmountU: number | null,
        promoteBToA: boolean,
        execPrice: number,
        reason: string
    ): boolean {
        let liveA = mainPos ? this.positions.find(p => p.entryId === mainPos.entryId && p.amount > 0) ?? null : null;
        let liveB = legBPos ? this.positions.find(p => p.entryId === legBPos.entryId && p.amount > 0) ?? null : null;

        if (promoteBToA && liveB) {
            const now = Date.now();
            const oldBEntryId = liveB.entryId;
            const promotedEntryId = `MAIN_${now}_${Math.random().toString(36).slice(2, 8)}`;
            const promotedCostU = Math.round((Number(liveB.cost_usdt) || liveB.amount * liveB.entryPrice) * 100) / 100;
            this.addTradeEvent(liveB, '清退还原晋升主仓', execPrice, liveB.amount, reason);

            liveB.entryId = promotedEntryId;
            liveB.isHedged = false;
            liveB.isUnshackled = true;
            liveB.triggerReason = reason;
            this.positions = this.positions.filter(p => !liveA || p.entryId !== liveA.entryId);

            this.tradeLogs.unshift({
                symbol: liveB.symbol,
                entry_id: promotedEntryId,
                parent_entry_id: oldBEntryId,
                status: 'OPEN',
                log_role: 'MAIN_OPEN',
                is_hedge: false,
                entry_timestamp: now,
                direction: liveB.side,
                cost_usdt: promotedCostU,
                entry_price: liveB.entryPrice,
                current_amount: liveB.amount,
                correlationId: liveB.correlationId,
                timeframe: (liveB as any).signalTf,
                exit_reason: reason || '阶梯防爆解套还原：原B晋升为主仓A',
                events: [{
                    timestamp: now,
                    action: '清退还原晋升主仓',
                    price: execPrice,
                    amount: liveB.amount,
                    reason: reason || '阶梯防爆解套还原：原B晋升为主仓A'
                }]
            });

            if (restoreToAmountU && restoreToAmountU > 0 && execPrice > 0) {
                // 节点 7 晋升且尚有缺口时，转为 liveA 继续走下方补仓链路，同时清空 liveB 防止重复合并
                liveA = liveB;
                liveB = null;
            } else {
                this.syncPositionsToStorage(false);
                this.emitUpdate(true);
                return true;
            }
        }

        if (liveA && liveB) {
            const totalQty = liveA.amount + liveB.amount;
            const weightedEntry = totalQty > 0
                ? (liveA.amount * liveA.entryPrice + liveB.amount * liveB.entryPrice) / totalQty
                : liveA.entryPrice;
            const costA = Number(liveA.cost_usdt) || liveA.amount * liveA.entryPrice;
            const costB = Number(liveB.cost_usdt) || liveB.amount * liveB.entryPrice;
            const mergedBQty = liveB.amount;
            liveA.amount = totalQty;
            liveA.entryPrice = weightedEntry;
            liveA.cost_usdt = Math.round((costA + costB) * 100) / 100;
            this.positions = this.positions.filter(p => p.entryId !== liveB.entryId);

            const parentOpenLog = this.findPrimaryOpenTradeLog(liveA.entryId, symKey, liveA.side);
            if (parentOpenLog) {
                parentOpenLog.current_amount = totalQty;
                parentOpenLog.entry_price = liveA.entryPrice;
                parentOpenLog.cost_usdt = liveA.cost_usdt;
            }
            this.addTradeEvent(liveA, '清退还原合并', execPrice, mergedBQty, reason);
        }

        if (liveA && restoreToAmountU && restoreToAmountU > 0 && execPrice > 0) {
            const now = Date.now();
            const addQty = restoreToAmountU / execPrice;
            const totalQty = liveA.amount + addQty;
            const roundedRestoreU = Math.round(restoreToAmountU * 100) / 100;
            liveA.entryPrice = totalQty > 0
                ? (liveA.amount * liveA.entryPrice + addQty * execPrice) / totalQty
                : execPrice;
            liveA.amount = totalQty;
            liveA.cost_usdt = Math.round(((Number(liveA.cost_usdt) || 0) + restoreToAmountU) * 100) / 100;

            this.tradeLogs.unshift({
                symbol: liveA.symbol,
                entry_id: `${liveA.entryId}_refill_${now}_${Math.random().toString(36).slice(2, 6)}`,
                parent_entry_id: liveA.entryId,
                status: 'OPEN',
                log_role: 'PROCESS_REFILL',
                is_hedge: false,
                entry_timestamp: now,
                direction: liveA.side,
                cost_usdt: roundedRestoreU,
                entry_price: execPrice,
                current_amount: addQty,
                correlationId: liveA.correlationId,
                timeframe: (liveA as any).signalTf,
                exit_reason: reason || `原仓位清退还原补仓 (${roundedRestoreU.toFixed(2)} U)`,
                events: [{
                    timestamp: now,
                    action: '原仓位清退还原补仓',
                    price: execPrice,
                    amount: addQty,
                    reason: reason || `原仓位清退还原补仓 ${roundedRestoreU.toFixed(2)} U`
                }]
            });
            const parentOpenLog = this.findPrimaryOpenTradeLog(liveA.entryId, symKey, liveA.side);
            if (parentOpenLog) {
                parentOpenLog.current_amount = liveA.amount;
                parentOpenLog.entry_price = liveA.entryPrice;
                parentOpenLog.cost_usdt = liveA.cost_usdt;
            }
            this.addTradeEvent(liveA, '补仓加码', execPrice, addQty, reason);
        } else if (!liveA && !liveB && restoreToAmountU && restoreToAmountU > 0 && execPrice > 0) {
            // 纯两仓模式节点 7（原 A 归零）回到原开仓价时，平对冲后直接重建满额原 A
            this.openPosition(
                symKey,
                side,
                restoreToAmountU,
                execPrice,
                undefined,
                undefined,
                undefined,
                {
                    isReopened: true,
                    isUnshackled: true,
                    triggerReason: reason,
                }
            );
            const reopenedA = this.positions.find(
                p => normalizeSymbol(p.symbol) === symKey && p.side === side && p.amount > 0 && !p.isBeingClosed && !p.mainPositionId
            );
            if (reopenedA) {
                reopenedA.isHedged = false;
                reopenedA.isUnshackled = true;
                reopenedA.triggerReason = reason;
                delete reopenedA.hedgeSignalTriggered;
            }
            this.syncPositionsToStorage(false);
            this.emitUpdate(true);
            return Boolean(reopenedA);
        }

        const target = liveA ?? (liveB && !promoteBToA ? liveB : null);
        if (target) {
            target.isHedged = false;
            target.isUnshackled = true;
            target.triggerReason = reason;
            delete target.hedgeSignalTriggered;
        }
        this.syncPositionsToStorage(false);
        this.emitUpdate(true);
        return Boolean(target || (!liveA && !liveB && symKey && side));
    }

    /**
     * 阶梯防爆 7 节点专用：节点 7 续行达标时全平该币 A/B/对冲 并新建原 A。
     */
    private fullClearAndReopenAForSevenNode(
        symKey: string,
        side: PositionSide,
        reopenAmountU: number,
        execPrice: number,
        reason: string,
        leverage: number,
        exchange: 'BINANCE' | 'OKX'
    ): boolean {
        if (!(execPrice > 0)) return false;
        const targets = this.positions.filter(p => normalizeSymbol(p.symbol) === symKey && p.amount > 0);
        for (const p of targets) {
            this.recordTradeLog(p, reason);
        }
        this.positions = this.positions.filter(p => normalizeSymbol(p.symbol) !== symKey);
        if (!(reopenAmountU > 0)) {
            this.emitUpdate(true);
            return !this.positions.some(p => normalizeSymbol(p.symbol) === symKey && p.amount > 0);
        }
        this.openPosition(symKey, side, reopenAmountU, execPrice, undefined, undefined, undefined, {
            isReopened: true,
            leverage,
            exchange,
            triggerReason: reason,
        });
        this.emitUpdate(true);
        return this.positions.some(p => normalizeSymbol(p.symbol) === symKey && p.side === side && p.amount > 0);
    }

    /**
     * 阶梯防爆 7 节点实盘专用流水入库：为砍仓、对冲开加平、原B开加、原A还原/全平/复开写入精确角色与订单ID，
     * 避免实盘回执被判为外部手工单，同时支持 300ms 整单 realizedPnl 对账自动回填。
     */
    private recordLiveStaircaseTradeLog(evt: StaircaseLiveTradeLogEvent): void {
        const normSym = normalizeSymbol(evt.symbol);
        if (!normSym) return;
        const now = Date.now();
        const orderIdStr = evt.orderId ? String(evt.orderId) : undefined;
        if (orderIdStr) {
            this.registerExecutedOrderId(orderIdStr);
            const dupLog = this.tradeLogs.find(l => l.binance_order_id && String(l.binance_order_id) === orderIdStr);
            if (dupLog) {
                if (!dupLog.exit_reason) dupLog.exit_reason = evt.reason;
                this.emitUpdate(true);
                return;
            }
        }

        const isHedgePurpose = evt.purpose === 'OPEN_HEDGE' || evt.purpose === 'CLOSE_HEDGE';
        const existingMainOpen = this.tradeLogs.find(l =>
            normalizeSymbol(l.symbol) === normSym &&
            l.status === 'OPEN' &&
            !l.is_hedge &&
            !l.cycle_sealed &&
            !this.tradeLogs.some(c =>
                c.status === 'CLOSED' &&
                c.log_role === 'MAIN_CLOSE' &&
                (c.parent_entry_id === l.entry_id ||
                    (normalizeSymbol(c.symbol) === normSym &&
                        c.direction === l.direction &&
                        (c.exit_timestamp || 0) >= (l.entry_timestamp || 0)))
            )
        );
        const existingHedgeOpen = this.tradeLogs.find(l =>
            normalizeSymbol(l.symbol) === normSym &&
            l.status === 'OPEN' &&
            !!l.is_hedge &&
            l.direction === evt.side &&
            !l.cycle_sealed &&
            !this.tradeLogs.some(c =>
                c.status === 'CLOSED' &&
                c.log_role === 'HEDGE_CLOSE' &&
                (c.parent_entry_id === l.entry_id ||
                    (normalizeSymbol(c.symbol) === normSym &&
                        c.direction === evt.side &&
                        (c.exit_timestamp || 0) >= (l.entry_timestamp || 0)))
            )
        );

        let logRole: TradeLog['log_role'] = 'MAIN_OPEN';
        let isHedge = false;
        let actionLabel = '实盘成交';
        let entryIdPrefix = `STR_${normSym}`;
        let parentEntryId: string | undefined = evt.mainEntryIdHint || existingMainOpen?.entry_id;
        let mainEntryId: string | undefined = evt.mainEntryIdHint || existingMainOpen?.entry_id;

        if (evt.purpose === 'CUT_A') {
            logRole = 'PROCESS_CUT';
            isHedge = false;
            actionLabel = '原仓位砍仓';
            entryIdPrefix = `${parentEntryId || `MAIN_${normSym}`}_cut_live`;
        } else if (evt.purpose === 'OPEN_HEDGE') {
            isHedge = true;
            if (existingHedgeOpen) {
                logRole = 'PROCESS_REFILL';
                actionLabel = '防爆对冲补仓';
                parentEntryId = existingHedgeOpen.entry_id;
                mainEntryId = evt.mainEntryIdHint || existingHedgeOpen.main_entry_id || existingMainOpen?.entry_id;
                entryIdPrefix = `${existingHedgeOpen.entry_id}_refill_live`;
            } else {
                logRole = 'HEDGE_OPEN';
                actionLabel = '防爆对冲开仓';
                parentEntryId = undefined;
                mainEntryId = evt.mainEntryIdHint || existingMainOpen?.entry_id;
                entryIdPrefix = `HEDGE_LIVE_${normSym}`;
            }
        } else if (evt.purpose === 'OPEN_B' || evt.purpose === 'ADD_B' || evt.purpose === 'RESTORE_A') {
            logRole = 'PROCESS_REFILL';
            isHedge = false;
            actionLabel =
                evt.purpose === 'OPEN_B'
                    ? '原仓位B开仓'
                    : evt.purpose === 'ADD_B'
                        ? '原仓位B加仓'
                        : '原仓位清退还原补仓';
            entryIdPrefix = `${parentEntryId || `MAIN_${normSym}`}_refill_live`;
        } else if (evt.purpose === 'REOPEN_A') {
            logRole = 'MAIN_OPEN';
            isHedge = false;
            actionLabel = '原仓位复开';
            parentEntryId = undefined;
            mainEntryId = undefined;
            entryIdPrefix = `MAIN_LIVE_${normSym}`;
        } else if (evt.purpose === 'CLOSE_HEDGE') {
            logRole = 'HEDGE_CLOSE';
            isHedge = true;
            actionLabel = '防爆对冲平仓';
            parentEntryId = existingHedgeOpen?.entry_id;
            mainEntryId = evt.mainEntryIdHint || existingHedgeOpen?.main_entry_id || existingMainOpen?.entry_id;
            entryIdPrefix = `${existingHedgeOpen?.entry_id || `HEDGE_${normSym}`}_close_live`;
        } else if (evt.purpose === 'CLOSE_MAIN') {
            logRole = 'MAIN_CLOSE';
            isHedge = false;
            actionLabel = '原仓位全平';
            entryIdPrefix = `${parentEntryId || `MAIN_${normSym}`}_close_live`;
        }

        const execPrice = Number(evt.avgPrice || 0);
        const qty = Number(evt.filledQty || 0);
        const costUsdt = Number(evt.filledAmountU || 0) > 0
            ? Number(evt.filledAmountU)
            : (qty > 0 && execPrice > 0 ? qty * execPrice : 0);
        const entryPrice = evt.action === 'CLOSE'
            ? Number(evt.entryPriceHint || (isHedgePurpose ? existingHedgeOpen?.entry_price : existingMainOpen?.entry_price) || execPrice)
            : execPrice;

        let prelimPnl: number | undefined;
        let prelimPct: number | undefined;
        if (evt.action === 'CLOSE') {
            const basisCost = qty > 0 && entryPrice > 0 ? qty * entryPrice : costUsdt;
            const diffRatio = entryPrice > 0 && execPrice > 0
                ? (evt.side === PositionSide.LONG ? (execPrice - entryPrice) / entryPrice : (entryPrice - execPrice) / entryPrice)
                : 0;
            prelimPnl = Math.round(basisCost * diffRatio * 10000) / 10000;
            prelimPct = Math.round(diffRatio * 10000) / 100;
        }

        const randSuffix = Math.random().toString(36).substring(2, 6);
        this.tradeLogs.unshift({
            symbol: normSym,
            entry_id: `${entryIdPrefix}_${now}_${randSuffix}`,
            binance_order_id: orderIdStr,
            status: evt.action === 'CLOSE' ? 'CLOSED' : 'OPEN',
            log_role: logRole,
            is_hedge: isHedge,
            is_reopened: evt.purpose === 'REOPEN_A' ? true : undefined,
            parent_entry_id: parentEntryId,
            main_entry_id: mainEntryId,
            entry_timestamp: now,
            exit_timestamp: evt.action === 'CLOSE' ? now : undefined,
            direction: evt.side,
            cost_usdt: costUsdt,
            entry_price: entryPrice,
            exit_price: evt.action === 'CLOSE' ? execPrice : undefined,
            current_amount: evt.action === 'OPEN' ? qty : undefined,
            profit_usdt: prelimPnl,
            profit_percent: prelimPct,
            exit_reason: evt.reason,
            events: [{
                timestamp: now,
                action: actionLabel,
                price: execPrice,
                amount: qty,
                reason: evt.reason,
                pnl: prelimPnl,
            }],
        });

        this.emitUpdate(true);
    }

    private recordTradeLog(p: Position, reason: string) {
        // 🔒 [拦截空仓/虚假平仓日志] 若该仓位持仓数量已为 0 或已通过防爆对冲砍仓完成结单，严禁再次生成冗余的“止损平仓”日志
        if (!p || p.isAmputatedToZero || p.amount <= 0.00001) {
            return;
        }

        // 真实扣除或增加账户余额 (Realize PnL)
        this.account.marginBalance += p.unrealizedPnL;
        this.account.totalBalance = this.account.marginBalance;

        // 🔒 [信号过渡提示拦截] 仅拦截正在向交易所发送请求等在途过渡提示，所有实际成交/平仓/策略清仓操作一律忠实全量入库
        if (reason.includes('正在向') || reason.includes('发送中') || reason.includes('触发请求中')) {
            return;
        }

        const now = Date.now();
        const finalReason = reason || (p.unrealizedPnL >= 0 ? '止盈平仓' : '止损平仓');
        const isStopLoss = finalReason.includes('止损') || p.unrealizedPnL < 0;

        const isHedgePos = !!p.mainPositionId || (p.entryId && p.entryId.startsWith('HEDGE_'));

        const parentLog = this.tradeLogs.find(l => (l.entry_id === p.entryId || (normalizeSymbol(l.symbol) === normalizeSymbol(p.symbol) && l.direction === p.side)) && l.status === 'OPEN');
        const closeEvent = {
            timestamp: now,
            action: finalReason.includes('砍仓') ? '防爆对冲砍仓' : (finalReason.includes('清仓') ? '防爆清仓' : (finalReason.includes('止盈') ? '止盈平仓' : (finalReason.includes('止损') ? '止损平仓' : '平仓'))),
            price: p.markPrice || p.entryPrice,
            amount: p.amount,
            reason: finalReason,
            pnl: p.unrealizedPnL
        };
        const inheritedEvents = parentLog?.events ? [...parentLog.events, closeEvent] : [closeEvent];
        const inheritedDcaRecords = p.dcaRecords ? [...p.dcaRecords] : (parentLog?.dcaRecords ? [...parentLog.dcaRecords] : undefined);

        // 🔒【独立记录与禁止篡改铁律】生成全新独立平仓日志，绝不篡改历史开仓记录
        this.tradeLogs.unshift({
            symbol: p.symbol,
            entry_id: `${p.entryId || p.symbol}_close_${now}`,
            parent_entry_id: p.entryId,
            status: 'CLOSED',
            profit_usdt: p.unrealizedPnL,
            exit_reason: finalReason,
            is_hedge: isHedgePos,
            entry_timestamp: p.entryTime || now,
            exit_timestamp: now,
            direction: p.side,
            cost_usdt: p.amount * p.entryPrice,
            entry_price: p.entryPrice,
            exit_price: p.markPrice || p.entryPrice,
            profit_percent: p.unrealizedPnLPercentage || 0,
            main_entry_id: p.mainPositionId,
            correlationId: p.correlationId,
            reopenCount: p.reopenCount,
            is_reopened: !!p.isReopened,
            timeframe: p.signalTf,
            last_stop_loss_time: isStopLoss ? now : undefined,
            stop_loss_rule: isStopLoss ? finalReason : undefined,
            dcaRecords: inheritedDcaRecords,
            events: inheritedEvents
        });

        // Add final exit event to parent open log's event array if exists
        if (parentLog) {
            if (!parentLog.events) parentLog.events = [];
            parentLog.events.push({
                timestamp: now,
                action: '最终平仓',
                price: p.markPrice,
                amount: p.amount,
                reason: finalReason,
                pnl: p.unrealizedPnL
            });
            if (p.dcaRecords && p.dcaRecords.length > 0) {
                parentLog.dcaRecords = [...p.dcaRecords];
            }
        }

        // --- SAVIOR LAB: Record Trade DNA to Firebase ---
        if (auth.currentUser && !p.isHedged && !p.mainPositionId) {
            const dnaData = {
                uid: auth.currentUser.uid,
                symbol: p.symbol,
                side: p.side,
                entryPrice: p.entryPrice,
                exitPrice: p.markPrice,
                maxProfitPercent: p.maxPnLPercent || 0,
                finalProfitPercent: p.unrealizedPnLPercentage,
                entryTimestamp: p.entryTime,
                exitTimestamp: now,
                exitReason: finalReason,
                indicatorsAtEntry: {
                    rsi: p.currentIndicators?.rsi || 50,
                    volatility: p.currentIndicators?.volatility || 0,
                    deviation: p.currentIndicators?.deviation || 0,
                    emaDistance: p.currentIndicators?.emaDistance || 0,
                    volumeSwell: p.currentIndicators?.volumeSwell || 1
                },
                aiSettings: {
                    sensitivity: this.settings.profit.ai?.sensitivity || 5,
                    aggressiveness: this.settings.profit.ai?.aggressiveness || 5
                },
                recordedAt: now
            };
            
            addDoc(collection(db, 'trade_dna'), dnaData).catch(err => {
                console.error('Failed to record Trade DNA:', err);
            });
        }
    }

    public recordRealTradeLog(p: Position, reason: string, execData?: { orderId?: string, price?: number, qty?: number, realizedPnl?: number, updateTime?: number }) {
        // 🔒 [拦截空仓/虚假平仓日志] 若该仓位持仓数量已为 0 或已通过防爆对冲砍仓完成结单，严禁再次生成冗余的“止损平仓”日志
        if (!p || p.isAmputatedToZero) {
            return;
        }

        // 🔒 [信号过渡提示拦截] 仅拦截正在向交易所发送请求等在途过渡提示，所有实际成交/平仓/策略清仓操作一律忠实全量入库
        if (reason.includes('正在向') || reason.includes('发送中') || reason.includes('触发请求中')) {
            return;
        }

        const now = (execData as any)?.updateTime || Date.now();
        const execPrice = (execData?.price && execData.price > 0) ? execData.price : (p.markPrice || p.entryPrice || 0);
        const execQty = (execData?.qty && execData.qty > 0) ? execData.qty : (p.amount || 0);

        // 🔒【真实盈亏核算铁律】优先以持仓均价、平仓价与成交量现场精准核算真实 USDT 盈亏；避免交易所单笔回报 realizedPnl 偏离导致显示不一致
        let calculatedPnl = 0;
        if (p.entryPrice > 0 && execPrice > 0 && execQty > 0) {
            calculatedPnl = p.side === PositionSide.LONG
                ? (execPrice - p.entryPrice) * execQty
                : (p.entryPrice - execPrice) * execQty;
        } else if (p.unrealizedPnL !== undefined && p.unrealizedPnL !== 0) {
            calculatedPnl = p.unrealizedPnL;
        }

        let pnl = (calculatedPnl !== 0) 
            ? calculatedPnl 
            : ((execData?.realizedPnl !== undefined && execData.realizedPnl !== 0) ? execData.realizedPnl : 0);

        const finalReason = reason || (pnl >= 0 ? '实盘止盈平仓' : '实盘止损平仓');
        const isStopLoss = finalReason.includes('止损') || finalReason.includes('砍仓') || pnl < 0;

        const isHedgePos = !!p.mainPositionId || (p.entryId && p.entryId.startsWith('HEDGE_'));

        // Check if an instant WebSocket closed log was already created for this execution,
        // or if a sync-detected close without an exchange orderId already exists for this exact position lifecycle
        const orderIdStr = execData?.orderId ? String(execData.orderId) : "";
        const normPSym = normalizeSymbol(p.symbol);
        const existingInstantClosed = this.tradeLogs.find(l => {
            if (l.status !== 'CLOSED') return false;
            if (orderIdStr && l.binance_order_id && String(l.binance_order_id) === orderIdStr) return true;
            if (normalizeSymbol(l.symbol) === normPSym && l.direction === p.side && Math.abs((l.exit_timestamp || 0) - now) < 5000) return true;
            if (!orderIdStr) {
                const isPartial = l.entry_id?.includes('_cut_') || l.entry_id?.includes('_refill_') || l.exit_reason?.includes('砍仓') || l.exit_reason?.includes('减仓') || l.exit_reason?.includes('补仓');
                if (!isPartial && p.entryId && (l.entry_id === p.entryId || l.parent_entry_id === p.entryId)) {
                    return true;
                }
            }
            return false;
        });

        if (existingInstantClosed) {
            if (orderIdStr) existingInstantClosed.binance_order_id = orderIdStr;
            if (pnl !== undefined && pnl !== 0 && existingInstantClosed.profit_usdt === 0) existingInstantClosed.profit_usdt = pnl;
            if (execPrice > 0) existingInstantClosed.exit_price = execPrice;
            if (execQty > 0 && (!existingInstantClosed.current_amount || existingInstantClosed.current_amount <= 0)) {
                existingInstantClosed.current_amount = execQty;
            }
            if (finalReason) existingInstantClosed.exit_reason = finalReason;
            this.emitUpdate(true);
            return;
        }

        // Ensure matching OPEN log exists so trade lifecycle is complete and traceable
        const hasOpenLog = this.tradeLogs.some(l => 
            (l.entry_id === p.entryId || (normalizeSymbol(l.symbol) === normalizeSymbol(p.symbol) && l.direction === p.side)) && 
            l.status === 'OPEN'
        );

        if (!hasOpenLog) {
            this.tradeLogs.push({
                symbol: p.symbol,
                entry_id: p.entryId || (`real_${p.symbol}_${p.side}_${p.entryTime || now}`),
                status: 'OPEN',
                is_hedge: isHedgePos,
                main_entry_id: p.mainPositionId,
                entry_timestamp: p.entryTime || now,
                direction: p.side,
                cost_usdt: execQty * p.entryPrice,
                entry_price: p.entryPrice,
                current_amount: execQty,
                timeframe: p.signalTf || '5m',
                exit_reason: isHedgePos ? (p.triggerReason || '防爆对冲开仓') : '实盘开仓进场',
                events: [{
                    timestamp: p.entryTime || now,
                    action: isHedgePos ? `防爆对冲开仓 (${p.side})` : `实盘开仓 (${p.side})`,
                    price: p.entryPrice,
                    amount: execQty,
                    reason: isHedgePos ? (p.triggerReason || '防爆对冲开仓') : '实盘开仓进场'
                }]
            });
        }

        const openLog = this.tradeLogs.find(l => 
            (l.entry_id === p.entryId || (normalizeSymbol(l.symbol) === normalizeSymbol(p.symbol) && l.direction === p.side)) && 
            l.status === 'OPEN'
        );
        const realCloseEvent = {
            timestamp: now,
            action: finalReason.includes('砍仓') ? '防爆对冲砍仓成交回报' : (finalReason.includes('清仓') ? '防爆清仓成交回报' : '交易所平仓成交回报'),
            price: execPrice,
            amount: execQty,
            reason: finalReason,
            pnl
        };
        const inheritedEvents = openLog?.events ? [...openLog.events, realCloseEvent] : [realCloseEvent];
        const inheritedDcaRecords = p.dcaRecords ? [...p.dcaRecords] : (openLog?.dcaRecords ? [...openLog.dcaRecords] : undefined);

        // Record a separate CLOSE log with actual exchange feedback data
        this.tradeLogs.unshift({
            symbol: p.symbol,
            entry_id: `${p.entryId || p.symbol}_close_${now}`,
            parent_entry_id: p.entryId,
            binance_order_id: execData?.orderId ? String(execData.orderId) : undefined,
            status: 'CLOSED',
            profit_usdt: pnl,
            exit_reason: finalReason,
            is_hedge: isHedgePos,
            entry_timestamp: p.entryTime || now,
            exit_timestamp: now,
            direction: p.side,
            cost_usdt: execQty * p.entryPrice,
            current_amount: execQty,
            entry_price: p.entryPrice,
            exit_price: execPrice,
            profit_percent: p.entryPrice > 0 ? (pnl / (execQty * p.entryPrice)) * 100 : (p.unrealizedPnLPercentage || 0),
            main_entry_id: p.mainPositionId,
            correlationId: p.correlationId,
            reopenCount: p.reopenCount,
            is_reopened: !!p.isReopened,
            timeframe: p.signalTf,
            last_stop_loss_time: isStopLoss ? now : undefined,
            stop_loss_rule: isStopLoss ? finalReason : undefined,
            dcaRecords: inheritedDcaRecords,
            events: inheritedEvents
        });

        const pnlFormatted = pnl >= 0 ? `+${pnl.toFixed(4)}` : `${pnl.toFixed(4)}`;
        this.addLog(
            pnl >= 0 ? 'SUCCESS' : 'WARNING',
            `⚡ [币安平仓成交反馈] ${p.symbol} ${p.side} 仓位已平仓 | 成交均价: ${execPrice.toFixed(4)} | 数量: ${execQty.toFixed(4)} | 盈亏: ${pnlFormatted} USDT | 原因: ${finalReason}`
        );

        this.emitUpdate(true);
    }

    /**
     * 🔒 币安官方实盘成交账单 (userTrades) 对账与状态保全引擎
     * 自动从币安官方拉取的真实成交流水进行对账，自动补全 App 手动平仓/条件单平仓记录，
     * 并将实际已实现盈亏 (realizedPnl) 与单币负债池绝对对齐，释放补仓锁与幽灵单。
     */
    public reconcileRealTradesFromBinance(binanceTrades: any[]) {
        if (!Array.isArray(binanceTrades) || binanceTrades.length === 0) return;

        let hasNewUpdates = false;

        // 🔒【分笔成交按 orderId 先聚合铁律】
        // 币安 userTrades 接口会按单笔成交(Fill)拆成多条记录返回（同一 orderId 对应多条 fill）。
        // 遍历前必须先按 symbol + orderId 将全部 fills 聚合求和（去重 trade.id 后累加 qty、quote、realizedPnl、commission），
        // 严禁逐笔覆盖 existingLog.profit_usdt 或用单笔分笔金额触发负债校准！
        interface AggregatedBinanceOrderTrade {
            symbol: string;
            orderId: string;
            side: string;
            positionSide: string;
            price: number;
            qty: number;
            quoteQty: number;
            realizedPnl: number;
            commission: number;
            time: number;
            seenTradeIds: Set<string>;
        }

        const aggregatedMap = new Map<string, AggregatedBinanceOrderTrade>();
        for (let idx = 0; idx < binanceTrades.length; idx++) {
            const raw = binanceTrades[idx];
            if (!raw || !raw.symbol) continue;

            const rawPrice = parseFloat(raw.price || "0");
            const rawQty = parseFloat(raw.qty || "0");
            if (rawPrice <= 0 || rawQty <= 0 || raw.incomeType) continue;

            const norm = normalizeSymbol(raw.symbol);
            const rawTime = parseInt(raw.time || raw.timestamp || "0") || Date.now();
            if (this.clearedTradeLogsTimestamp && rawTime <= this.clearedTradeLogsTimestamp) continue;

            const rawOrderId = raw.orderId ? String(raw.orderId) : "";
            const tradeUniqueId = raw.id !== undefined && raw.id !== null ? String(raw.id) : `idx_${idx}`;
            const groupKey = rawOrderId ? `${norm}_${rawOrderId}` : `${norm}_SINGLE_${tradeUniqueId}`;

            const rawPnl = parseFloat(raw.realizedPnl || "0") || 0;
            const rawComm = parseFloat(raw.commission || "0") || 0;
            const rawSide = raw.side === "BUY" ? "BUY" : "SELL";
            const rawPosSide = raw.positionSide || "BOTH";

            const existingGroup = aggregatedMap.get(groupKey);
            if (!existingGroup) {
                const seenIds = new Set<string>();
                if (raw.id !== undefined && raw.id !== null) seenIds.add(tradeUniqueId);
                aggregatedMap.set(groupKey, {
                    symbol: raw.symbol,
                    orderId: rawOrderId || String(raw.id || ""),
                    side: rawSide,
                    positionSide: rawPosSide,
                    price: rawPrice,
                    qty: rawQty,
                    quoteQty: rawPrice * rawQty,
                    realizedPnl: rawPnl,
                    commission: rawComm,
                    time: rawTime,
                    seenTradeIds: seenIds
                });
            } else {
                if (raw.id !== undefined && raw.id !== null && existingGroup.seenTradeIds.has(tradeUniqueId)) {
                    continue;
                }
                if (raw.id !== undefined && raw.id !== null) existingGroup.seenTradeIds.add(tradeUniqueId);
                existingGroup.qty += rawQty;
                existingGroup.quoteQty += rawPrice * rawQty;
                existingGroup.price = existingGroup.qty > 0 ? (existingGroup.quoteQty / existingGroup.qty) : rawPrice;
                existingGroup.realizedPnl += rawPnl;
                existingGroup.commission += rawComm;
                if (rawTime > existingGroup.time) existingGroup.time = rawTime;
            }
        }

        for (const trade of aggregatedMap.values()) {
            const rawSymbol = trade.symbol;
            const price = trade.price;
            const qty = trade.qty;
            if (price <= 0 || qty <= 0) continue;

            const normSym = normalizeSymbol(rawSymbol);
            const tradeTime = trade.time;
            const realizedPnl = trade.realizedPnl;
            const commission = trade.commission;
            const side = trade.side; // BUY or SELL
            const positionSide = trade.positionSide; // LONG, SHORT, BOTH
            const orderId = trade.orderId;

            if (realizedPnl !== 0) {
                const inferredDirection = (positionSide === "LONG" || (positionSide === "BOTH" && side === "SELL")) ? PositionSide.LONG : PositionSide.SHORT;
                const logReason = realizedPnl >= 0 ? '实盘止盈 / App平仓 (币安对账)' : '实盘止损 / App平仓 (币安对账)';

                // 1. 优先根据 binance_order_id 精确匹配已有的 CLOSED 日志
                let existingLog = orderId ? this.tradeLogs.find(l => l.binance_order_id && String(l.binance_order_id) === orderId) : undefined;

                // 2. 检查是否为同币种已平仓记录但尚未关联 binance_order_id
                if (!existingLog) {
                    existingLog = this.tradeLogs.find(l => 
                        !l.binance_order_id &&
                        normalizeSymbol(l.symbol) === normSym &&
                        l.status === 'CLOSED' &&
                        (l.direction === inferredDirection || positionSide === "BOTH") &&
                        Math.abs((l.exit_timestamp || 0) - tradeTime) < 120000
                    );
                }

                // 3. 检查是否为最近 180 秒内程序执行的砍仓/断臂求生/对冲结单流水
                if (!existingLog) {
                    existingLog = this.tradeLogs.find(l =>
                        !l.binance_order_id &&
                        normalizeSymbol(l.symbol) === normSym &&
                        l.status === 'CLOSED' &&
                        (l.exit_reason?.includes('砍仓') || l.exit_reason?.includes('断臂求生') || l.exit_reason?.includes('对冲')) &&
                        Math.abs((l.exit_timestamp || 0) - tradeTime) < 180000
                    );
                }

                const isKnownInternalOrder = orderId ? this.knownOrderIds.has(orderId) : false;

                if (existingLog) {
                    // Update existing log with aggregated order realized PnL from Binance when fills are complete
                    if (orderId) {
                        existingLog.binance_order_id = orderId;
                        this.knownOrderIds.add(orderId);
                    }
                    if (price > 0 && (!existingLog.exit_price || existingLog.exit_price === existingLog.entry_price)) {
                        existingLog.exit_price = price;
                    }
                    if (commission > 0) {
                        existingLog.commission = Math.max(existingLog.commission || 0, commission);
                    }
                    if (qty > 0 && (!existingLog.current_amount || existingLog.current_amount <= 0)) {
                        existingLog.current_amount = qty;
                    }

                    const expectedLogQty = existingLog.current_amount || 0;
                    const isPartialFillSlice = expectedLogQty > 0 && qty < expectedLogQty * 0.95;

                    if (!isPartialFillSlice) {
                        const isExistingPartial = Boolean(
                            existingLog.parent_entry_id ||
                            existingLog.entry_id?.includes('_cut_') ||
                            existingLog.exit_reason?.includes('减仓') ||
                            existingLog.exit_reason?.includes('部分平仓')
                        );
                        if (isExistingPartial && existingLog.entry_price > 0 && qty > 0) {
                            const sliceCost = qty * existingLog.entry_price;
                            if (existingLog.cost_usdt <= 0 || Math.abs(existingLog.cost_usdt - sliceCost) > 0.01) {
                                existingLog.cost_usdt = sliceCost;
                                hasNewUpdates = true;
                            }
                        }
                    }

                    if (!isPartialFillSlice && (existingLog.profit_usdt === undefined || Math.abs(existingLog.profit_usdt - realizedPnl) > 0.001)) {
                        existingLog.profit_usdt = realizedPnl;
                        if (existingLog.cost_usdt > 0) {
                            existingLog.profit_percent = (realizedPnl / existingLog.cost_usdt) * 100;
                        }
                        hasNewUpdates = true;

                        // 🔒【官方账单负债校准 - 只记入一次铁律】
                        // 已按 orderId 聚合全部 fills，负债金额只记入一次，由权威去重函数统一核准，严禁重复累加或分笔覆盖
                        if (realizedPnl < 0) {
                            if (orderId) this.processedDebtOrderKeys.add(orderId);
                            this.recalculateSymbolAmputationDebt(normSym);
                        }
                    }
                } else if (isKnownInternalOrder && this.tradeLogs.some(l => l.binance_order_id && String(l.binance_order_id) === orderId && l.status === 'CLOSED')) {
                    // 内部已知订单且已有 CLOSED 日志，直接忽略避免重复生成
                    this.knownOrderIds.add(orderId);
                } else {
                    // 4. 检查是否有一条 OPEN 状态的日志属于这次平仓
                    // 🔒 铁律防护：若该币种当前在实盘持仓中依然存活处于活动持仓状态 (amount > 0)，且未处于在途平仓状态，严禁将进行中的活动持仓日志关闭为已完结平仓！
                    const isCurrentlyActiveInPositions = this.positions.some(p => 
                        normalizeSymbol(p.symbol) === normSym && 
                        (p.side === inferredDirection || positionSide === "BOTH") && 
                        (p.amount || 0) > 0.0001
                    );
                    const inFlightClosing = this.inFlightClosingPool.has(`${normSym}_${inferredDirection}`) || this.inFlightClosingPool.has(normSym);

                    const matchingOpenLog = this.tradeLogs.find(l => 
                        normalizeSymbol(l.symbol) === normSym && 
                        l.status === 'OPEN' && 
                        (l.direction === inferredDirection || positionSide === "BOTH") &&
                        (l.entry_timestamp || 0) <= tradeTime &&
                        (tradeTime - (l.entry_timestamp || 0) >= 3000 || inFlightClosing || !isCurrentlyActiveInPositions) // 杜绝开仓瞬间的并发回放与同秒假平仓
                    );

                    // 🔒 [开平仓独立铁律] 任何平仓都生成独立的 CLOSED 交易记录，绝对严禁改写或破坏原有的 OPEN 开仓记录
                    const duplicateLog = this.tradeLogs.find(l => l.binance_order_id && String(l.binance_order_id) === orderId && l.status === 'CLOSED');
                    if (duplicateLog) {
                        this.knownOrderIds.add(orderId);
                        continue;
                    }

                    const isPartialClose = isCurrentlyActiveInPositions;
                    const finalLogReason = isPartialClose ? "实盘减仓(部分平仓) / 币安对账" : logReason;

                    if (!isCurrentlyActiveInPositions || inFlightClosing || (tradeTime - (matchingOpenLog?.entry_timestamp || 0) >= 3000)) {
                        const entryPrice = (matchingOpenLog && matchingOpenLog.entry_price > 0) ? matchingOpenLog.entry_price : price;
                        // 🔒 部分平仓/减仓严禁整仓继承 matchingOpenLog.cost_usdt，必须按本次实际平仓数量计算对应开仓成本
                        const sliceOpenCost = (qty > 0 && entryPrice > 0) ? (qty * entryPrice) : 0;
                        const costUsdt = sliceOpenCost > 0
                            ? sliceOpenCost
                            : (matchingOpenLog ? (matchingOpenLog.cost_usdt || (qty * price)) : (qty * price));
                        const profitPercent = costUsdt > 0 ? (realizedPnl / costUsdt) * 100 : 0;
                        const entryTime = matchingOpenLog ? matchingOpenLog.entry_timestamp : tradeTime;
                        const isHedgeLog = matchingOpenLog ? matchingOpenLog.is_hedge : false;
                        const mainEntryId = matchingOpenLog ? matchingOpenLog.main_entry_id : undefined;

                        // 🔒【官方账单负债回填 - 只记入一次铁律】
                        // 无论轮询多少次，负债金额严格只记入一次，由权威去重函数统一核算与同步
                        if (realizedPnl < 0 && !this.processedDebtOrderKeys.has(orderId)) {
                            this.processedDebtOrderKeys.add(orderId);
                            this.processedExternalPnlOrders.add(orderId);
                            this.recalculateSymbolAmputationDebt(normSym);
                        }

                        // 生成完全独立的平仓/减仓交易流水，不破坏已有开仓记录
                        this.tradeLogs.unshift({
                            symbol: rawSymbol.toUpperCase(),
                            entry_id: matchingOpenLog?.entry_id || `binance_trade_${orderId}_${tradeTime}`,
                            parent_entry_id: isPartialClose ? matchingOpenLog?.entry_id : undefined,
                            binance_order_id: orderId,
                            status: 'CLOSED',
                            profit_usdt: realizedPnl,
                            exit_reason: finalLogReason,
                            is_hedge: isHedgeLog,
                            main_entry_id: mainEntryId,
                            timeframe: matchingOpenLog?.timeframe,
                            entry_timestamp: entryTime,
                            exit_timestamp: tradeTime,
                            direction: inferredDirection,
                            cost_usdt: costUsdt,
                            current_amount: qty,
                            entry_price: entryPrice,
                            exit_price: price,
                            profit_percent: profitPercent,
                            commission: commission,
                            events: [{
                                timestamp: tradeTime,
                                action: isPartialClose ? `部分减仓 (${realizedPnl >= 0 ? '盈利' : '亏损'})` : (realizedPnl >= 0 ? '盈利平仓' : '止损平仓'),
                                price: price,
                                amount: qty,
                                reason: finalLogReason,
                                pnl: realizedPnl
                            }]
                        });

                        this.knownOrderIds.add(orderId);
                        hasNewUpdates = true;
                    }

                    // 同步系统日志提示，标明是完全平仓还是减仓
                    if (isPartialClose) {
                        this.addLog(
                            realizedPnl >= 0 ? 'SUCCESS' : 'WARNING',
                            `🟡 [减仓对账同步] 自动同步减仓(部分平仓)明细: ${rawSymbol} ${inferredDirection} | 减仓价: ${price.toFixed(4)} | 数量: ${qty} | 减仓价值: ${(qty * price).toFixed(2)} USDT | 实际盈亏: ${realizedPnl >= 0 ? '+' : ''}${realizedPnl.toFixed(4)} USDT`
                        );
                    } else {
                        this.addLog(
                            realizedPnl >= 0 ? 'SUCCESS' : 'WARNING',
                            `${realizedPnl >= 0 ? '🟢' : '🔴'} [平仓对账同步] 自动同步完全平仓明细: ${rawSymbol} ${inferredDirection} | 平仓价: ${price.toFixed(4)} | 数量: ${qty} | 平仓价值: ${(qty * price).toFixed(2)} USDT | 实际盈亏: ${realizedPnl >= 0 ? '+' : ''}${realizedPnl.toFixed(4)} USDT`
                        );
                    }
                }
            } else {
                // Binance trade execution for opening position (realizedPnl === 0)
                const inferredDirection = (positionSide === "LONG" || (positionSide === "BOTH" && side === "BUY")) ? PositionSide.LONG : PositionSide.SHORT;
                
                // 🔒【开仓唯一性与外部开仓全保全铁律】
                // 精准根据 orderId 或 10秒内同币同向匹配检查是否已有该开仓记录
                const existingOpenLog = this.tradeLogs.find(l => 
                    (orderId && l.binance_order_id && String(l.binance_order_id) === orderId && l.status === 'OPEN') ||
                    (orderId && this.knownOrderIds.has(orderId) && l.binance_order_id && String(l.binance_order_id) === orderId) ||
                    (normalizeSymbol(l.symbol) === normSym && l.direction === inferredDirection && l.status === 'OPEN' && Math.abs((l.entry_timestamp || 0) - tradeTime) < 10000)
                );

                const activePos = this.positions.find(p => 
                    normalizeSymbol(p.symbol) === normSym && 
                    p.side === inferredDirection && 
                    (p.amount || 0) > 0.0001
                );

                const isRefill = !!activePos && ((tradeTime - (activePos.entryTime || 0)) > 3000);

                if (!existingOpenLog) {
                    // 无论本系统开仓、手机APP开仓还是其它程序开仓，只要发生真实开仓成交，100%忠实记录到交易日志与历史流水
                    const opposingPos = this.positions.find(p => normalizeSymbol(p.symbol) === normSym && p.side !== inferredDirection);
                    const isHedge = !!opposingPos || this.tradeLogs.some(l => normalizeSymbol(l.symbol) === normSym && l.status === 'OPEN' && l.direction !== inferredDirection);
                    const mainPos = opposingPos || this.positions.find(p => normalizeSymbol(p.symbol) === normSym);

                    // 优先挂接当前活跃仓位 entryId，若手机APP开仓尚未同步持仓则生成专有外部开仓标识
                    const entryId = activePos?.entryId || `external_open_${normSym}_${inferredDirection}_${orderId || tradeTime}`;

                    const actionLabel = isRefill 
                        ? `实盘补仓/加仓 (${inferredDirection})` 
                        : (isHedge ? `防爆对冲开仓 (${inferredDirection})` : `实盘开仓 (${inferredDirection})`);
                    const reasonLabel = isRefill
                        ? '币安实盘成交回报 (手机APP/外部/系统补仓)'
                        : (isHedge ? '防爆对冲即时成交开仓回报' : '币安实盘成交回报 (手机APP/外部/系统开仓)');

                    this.tradeLogs.unshift({
                        symbol: rawSymbol.toUpperCase(),
                        entry_id: entryId,
                        binance_order_id: orderId || undefined,
                        status: 'OPEN',
                        is_hedge: isHedge,
                        main_entry_id: isHedge ? mainPos?.entryId : undefined,
                        entry_timestamp: tradeTime,
                        direction: inferredDirection,
                        cost_usdt: qty * price,
                        entry_price: price,
                        current_amount: qty,
                        timeframe: '5m',
                        events: [{
                            timestamp: tradeTime,
                            action: actionLabel,
                            price: price,
                            amount: qty,
                            reason: reasonLabel
                        }]
                    });
                    if (orderId) this.knownOrderIds.add(orderId);
                    hasNewUpdates = true;

                    // 若持仓列表当前尚未有此持仓（如手机APP刚开仓），立即自动同步加入持仓列表
                    if (!activePos) {
                        this.positions.unshift({
                            symbol: rawSymbol.toUpperCase(),
                            side: inferredDirection,
                            amount: qty,
                            entryPrice: price,
                            markPrice: price,
                            liquidationPrice: 0,
                            unrealizedPnL: 0,
                            unrealizedPnLPercentage: 0,
                            entryId,
                            entryTime: tradeTime,
                            isPendingSync: false,
                            isHedged: isHedge,
                            mainPositionId: isHedge ? mainPos?.entryId : undefined,
                            leverage: 20
                        });
                    }

                    if (isRefill) {
                        this.addLog(
                            'SUCCESS',
                            `🔵 [补仓对账同步] 成功记录补仓流水: ${rawSymbol} ${inferredDirection} | 补仓价: ${price.toFixed(4)} | 数量: ${qty} | 补仓价值: ${(qty * price).toFixed(2)} USDT`
                        );
                    } else {
                        this.addLog(
                            'SUCCESS',
                            `🟢 [开仓对账同步] 成功记录开仓流水: ${rawSymbol} ${inferredDirection} | 开仓价: ${price.toFixed(4)} | 数量: ${qty} | 开仓价值: ${(qty * price).toFixed(2)} USDT`
                        );
                    }
                } else {
                    // 已有该开仓记录，若为分批成交则补充累计成交量与金额
                    if (qty > (existingOpenLog.current_amount || 0)) {
                        existingOpenLog.current_amount = qty;
                        existingOpenLog.cost_usdt = qty * (existingOpenLog.entry_price || price);
                        hasNewUpdates = true;
                    }
                    if (!existingOpenLog.binance_order_id && orderId) {
                        existingOpenLog.binance_order_id = orderId;
                        this.knownOrderIds.add(orderId);
                        hasNewUpdates = true;
                    }
                }
            }
        }

        if (hasNewUpdates) {
            // Deduplicate logs: ensure strictly at most 1 OPEN log per unique orderId or active position
            const seenKeys = new Set<string>();
            const seenOpenEntries = new Set<string>();

            this.tradeLogs = this.tradeLogs.filter(l => {
                if (!l) return false;
                if (this.clearedTradeLogsTimestamp && (l.exit_timestamp || l.entry_timestamp || 0) <= this.clearedTradeLogsTimestamp) {
                    return false;
                }

                if (l.status === 'OPEN') {
                    const norm = normalizeSymbol(l.symbol);
                    const openKey = l.binance_order_id 
                        ? `OPEN_ORDER_${l.binance_order_id}` 
                        : (l.entry_id ? `OPEN_ID_${l.entry_id}` : `OPEN_SYM_${norm}_${l.direction}_${l.entry_timestamp || 0}`);
                    if (seenOpenEntries.has(openKey)) {
                        return false;
                    }
                    seenOpenEntries.add(openKey);
                    return true;
                }

                const key = `${l.status}_${l.binance_order_id || l.entry_id || ''}_${l.exit_timestamp || l.entry_timestamp || 0}`;
                if (seenKeys.has(key)) return false;
                seenKeys.add(key);
                return true;
            });

            this.emitUpdate(true);
        }
    }

    /**
     * ⚡ 币安 User Data Stream WebSocket 即时成交流水与订单回报接入通道
     * 毫秒级接收币安服务器推送的 ORDER_TRADE_UPDATE，自动生成独立的开/平仓流水，绝不漏记或延时
     */
    public handleInstantBinanceTrade(trade: {
        symbol: string;
        clientOrderId?: string;
        side: string; // "BUY" | "SELL"
        orderType?: string;
        origQty?: number;
        price?: number;
        avgPrice?: number;
        executionType?: string;
        orderStatus?: string;
        orderId?: string | number;
        lastFilledQty?: number;
        cumFilledQty?: number;
        lastFilledPrice?: number;
        commission?: number;
        commissionAsset?: string;
        tradeTime?: number;
        tradeId?: number;
        positionSide?: string;
        realizedPnl?: number;
        action?: string; // "OPEN" | "CLOSE"
    }) {
        if (!trade || !trade.symbol) return;
        const rawSymbol = trade.symbol.toUpperCase();
        const normSym = normalizeSymbol(rawSymbol);
        const orderId = String(trade.orderId || "");
        const tradeTime = trade.tradeTime || Date.now();
        if (this.clearedTradeLogsTimestamp && tradeTime <= this.clearedTradeLogsTimestamp) return;

        const avgPrice = trade.avgPrice || trade.lastFilledPrice || trade.price || 0;
        const qty = trade.cumFilledQty || trade.lastFilledQty || trade.origQty || 0;
        if (avgPrice <= 0 || qty <= 0) return;

        const orderStatus = trade.orderStatus || "FILLED";
        // 🔒【严禁分笔抢跑铁律】过滤掉 PARTIALLY_FILLED 分笔成交，仅处理终态 FILLED / CLOSED，杜绝单笔分笔 o.rp 抢先污染流水与持仓
        if (orderStatus !== "FILLED" && orderStatus !== "CLOSED") return;

        const realizedPnl = trade.realizedPnl || 0;
        const isAggregatedOrderPnl = Boolean((trade as any).isAggregatedOrderPnl);
        const side = trade.side === "BUY" ? "BUY" : "SELL";
        const positionSide = trade.positionSide || (side === "BUY" ? "LONG" : "SHORT");

        // 判断是平仓还是开仓（兼容单向持仓 BOTH 模式下零盈亏平仓及 TRADE_LITE 无 realizedPnl 场景）
        const existingOppositeInBothMode =
            positionSide === "BOTH"
                ? this.positions.find(
                      (p) =>
                          normalizeSymbol(p.symbol) === normSym &&
                          p.amount > 0.0001 &&
                          ((side === "SELL" && p.side === PositionSide.LONG) ||
                              (side === "BUY" && p.side === PositionSide.SHORT))
                  )
                : undefined;

        const isInferredClose =
            trade.action !== "OPEN" &&
            (trade.action === "CLOSE" ||
                Boolean((trade as any).reduceOnly) ||
                Boolean((trade as any).closePosition) ||
                realizedPnl !== 0 ||
                (positionSide === "LONG" && side === "SELL") ||
                (positionSide === "SHORT" && side === "BUY") ||
                Boolean(existingOppositeInBothMode));

        if (isInferredClose) {
            const inferredDirection =
                positionSide === "LONG" || (positionSide === "BOTH" && side === "SELL")
                    ? PositionSide.LONG
                    : PositionSide.SHORT;
            const clientOrdId = String(trade.clientOrderId || "");
            const isInternalInFlightCloseOrAmp =
                clientOrdId.startsWith("AMP_") ||
                clientOrdId.startsWith("CLS_") ||
                this.isInFlightAmputation(normSym, inferredDirection) ||
                this.isInFlightClosing(normSym, inferredDirection) ||
                (orderId !== "" && this.knownOrderIds.has(orderId));
            
            // 检查是否已有该 orderId 的 CLOSED 记录
            const existingClosed = this.tradeLogs.find(l => 
                (orderId && l.binance_order_id && String(l.binance_order_id) === orderId && l.status === 'CLOSED') ||
                (normalizeSymbol(l.symbol) === normSym && l.status === 'CLOSED' && l.direction === inferredDirection && Math.abs((l.exit_timestamp || 0) - tradeTime) < 2000)
            );

            if (existingClosed) {
                if (orderId) existingClosed.binance_order_id = orderId;
                if (qty > 0 && (!existingClosed.current_amount || existingClosed.current_amount <= 0)) {
                    existingClosed.current_amount = qty;
                }
                // 🔒 仅当收到服务端 300ms 汇总整单 fills 后的权威 realizedPnl（或原先为0）时才更新并触发负债校准
                if (realizedPnl !== 0 && (isAggregatedOrderPnl || existingClosed.profit_usdt === 0)) {
                    existingClosed.profit_usdt = realizedPnl;
                    if (existingClosed.cost_usdt > 0) {
                        existingClosed.profit_percent = (realizedPnl / existingClosed.cost_usdt) * 100;
                    }
                    if (realizedPnl < 0) {
                        if (orderId) this.processedDebtOrderKeys.add(orderId);
                        this.recalculateSymbolAmputationDebt(normSym);
                    }
                }
                if (trade.commission) {
                    existingClosed.commission = isAggregatedOrderPnl
                        ? trade.commission
                        : Math.max(existingClosed.commission || 0, trade.commission);
                }
                if (orderId) this.knownOrderIds.add(orderId);
                this.emitUpdate(true);
                return;
            }

            // 🔒【在途砍仓/平仓原子保护铁律】
            // 若该订单属于本系统正在执行的砍仓/平仓（AMP_ / CLS_ / inFlightAmputationPool / inFlightClosingPool），
            // 严禁在此处抢先扣减/删除 this.positions 或生成无“砍仓/断臂”标签的普通平仓流水！
            // 一切持仓扣减、流水落库与对手仓负债继承统一交由 handleAutoClose -> handleRealAmputationSuccess / recordRealTradeLog 原子执行。
            if (isInternalInFlightCloseOrAmp) {
                if (orderId) this.knownOrderIds.add(orderId);
                return;
            }

            // 寻找对应的 OPEN 开仓记录 (保持开仓记录不被改写)
            const matchingOpenLog = this.tradeLogs.find(l => 
                normalizeSymbol(l.symbol) === normSym && 
                l.status === 'OPEN' && 
                (l.direction === inferredDirection || positionSide === "BOTH")
            );

            const targetPos = this.positions.find(p => 
                normalizeSymbol(p.symbol) === normSym && 
                (p.side === inferredDirection || positionSide === "BOTH")
            );
            const isPartialClose = !!targetPos && (targetPos.amount - qty > 0.0001);
            const entryPrice = (matchingOpenLog && matchingOpenLog.entry_price > 0)
                ? matchingOpenLog.entry_price
                : ((targetPos && targetPos.entryPrice > 0) ? targetPos.entryPrice : avgPrice);
            // 🔒 部分平仓/减仓严禁整仓继承 matchingOpenLog.cost_usdt，必须按本次实际平仓数量计算对应开仓成本
            const sliceOpenCost = (qty > 0 && entryPrice > 0) ? (qty * entryPrice) : 0;
            const costUsdt = sliceOpenCost > 0
                ? sliceOpenCost
                : (matchingOpenLog ? (matchingOpenLog.cost_usdt || (qty * avgPrice)) : (qty * avgPrice));
            const entryTime = matchingOpenLog ? matchingOpenLog.entry_timestamp : tradeTime;
            const isHedgeLog = matchingOpenLog ? matchingOpenLog.is_hedge : false;
            const mainEntryId = matchingOpenLog ? matchingOpenLog.main_entry_id : undefined;

            // 🔒【真实盈亏核算铁律】若 WebSocket 即时回报 realizedPnl 为 0，根据开平仓价差精确核算 USDT 真实盈亏
            let finalPnl = (realizedPnl !== undefined && realizedPnl !== 0) ? realizedPnl : 0;
            if (finalPnl === 0 && entryPrice > 0 && avgPrice > 0) {
                if (inferredDirection === PositionSide.LONG) {
                    finalPnl = (avgPrice - entryPrice) * qty;
                } else {
                    finalPnl = (entryPrice - avgPrice) * qty;
                }
            } else if (finalPnl === 0 && targetPos && targetPos.unrealizedPnL !== 0) {
                finalPnl = targetPos.unrealizedPnL;
            }

            const exitReason = isPartialClose
                ? "实盘减仓(部分平仓) / 手机APP/外部/系统平仓"
                : (trade.action === "CLOSE" ? "实盘完全平仓 / 手机APP/外部/系统平仓" : (finalPnl >= 0 ? "实盘止盈平仓 / 手机APP/外部/系统平仓" : "实盘止损平仓 / 手机APP/外部/系统平仓"));
            const profitPercent = costUsdt > 0 ? (finalPnl / costUsdt) * 100 : (entryPrice > 0 ? ((avgPrice - entryPrice) / entryPrice) * (inferredDirection === PositionSide.LONG ? 100 : -100) : 0);

            const instantCloseEvent = {
                timestamp: tradeTime,
                action: isPartialClose ? `部分减仓 (${finalPnl >= 0 ? '盈利' : '亏损'})` : (finalPnl >= 0 ? '盈利平仓' : '止损平仓'),
                price: avgPrice,
                amount: qty,
                reason: exitReason,
                pnl: finalPnl
            };
            const inheritedInstantEvents = matchingOpenLog?.events ? [...matchingOpenLog.events, instantCloseEvent] : [instantCloseEvent];
            const inheritedInstantDcaRecords = targetPos?.dcaRecords ? [...targetPos.dcaRecords] : (matchingOpenLog?.dcaRecords ? [...matchingOpenLog.dcaRecords] : undefined);

            // 生成完全独立的 CLOSED 交易流水
            this.tradeLogs.unshift({
                symbol: rawSymbol,
                entry_id: matchingOpenLog?.entry_id || `instant_close_${orderId || Date.now()}`,
                parent_entry_id: isPartialClose ? matchingOpenLog?.entry_id : undefined,
                binance_order_id: orderId || undefined,
                status: 'CLOSED',
                profit_usdt: finalPnl,
                exit_reason: exitReason,
                is_hedge: isHedgeLog,
                main_entry_id: mainEntryId,
                timeframe: matchingOpenLog?.timeframe || '5m',
                entry_timestamp: entryTime,
                exit_timestamp: tradeTime,
                direction: inferredDirection,
                cost_usdt: costUsdt,
                current_amount: qty,
                entry_price: entryPrice,
                exit_price: avgPrice,
                profit_percent: profitPercent,
                commission: trade.commission || 0,
                dcaRecords: inheritedInstantDcaRecords,
                events: inheritedInstantEvents
            });

            if (orderId) this.knownOrderIds.add(orderId);

            // ⚡ [即时持仓同步] 收到币安成交回报后，毫秒级直接从持仓列表扣减或彻底移除已平仓位！
            const lookupKey = `${normSym}_${inferredDirection}`;
            this.recentlyClosedKeys.set(lookupKey, tradeTime);
            this.saveRecentlyClosedKeys();
            this.inFlightClosingPool.delete(lookupKey);
            this.inFlightClosingPool.delete(normSym);

            let remainingAmount = 0;
            const posIdx = this.positions.findIndex(p => 
                normalizeSymbol(p.symbol) === normSym && 
                (p.side === inferredDirection || positionSide === "BOTH")
            );

            if (posIdx >= 0) {
                const currentPos = this.positions[posIdx];
                remainingAmount = Math.max(0, currentPos.amount - qty);
                if (remainingAmount <= 0.0001) {
                    console.log(`⚡ [Instant Position Removal] Completely removed closed position ${rawSymbol} (${inferredDirection}) via WebSocket fill`);
                    this.positions.splice(posIdx, 1);
                } else {
                    console.log(`⚡ [Instant Position Deduct] Deducted ${qty} from ${rawSymbol} (${inferredDirection}), remaining: ${remainingAmount}`);
                    this.positions[posIdx] = {
                        ...currentPos,
                        amount: remainingAmount
                    };
                }
            }

            // 检查该币种是否已无任何持仓，清理对冲标记
            if (!this.positions.some(p => normalizeSymbol(p.symbol) === normSym && p.amount > 0.0001)) {
                this.amputatedSymbolsInCycle.delete(normSym);
            }

            const pnlFormatted = finalPnl >= 0 ? `+${finalPnl.toFixed(4)}` : `${finalPnl.toFixed(4)}`;
            if (isPartialClose) {
                this.addLog(
                    finalPnl >= 0 ? 'SUCCESS' : 'WARNING',
                    `🟡 [减仓成交] 收到减仓(部分平仓)成交回报: ${rawSymbol} ${inferredDirection} | 减仓价: ${avgPrice.toFixed(4)} | 数量: ${qty} | 减仓价值: ${(qty * avgPrice).toFixed(2)} USDT | 实现盈亏: ${pnlFormatted} USDT | 剩余持仓: ${remainingAmount} (来源: 手机APP/外部/系统)`
                );
            } else {
                this.addLog(
                    finalPnl >= 0 ? 'SUCCESS' : 'WARNING',
                    `${finalPnl >= 0 ? '🟢' : '🔴'} [完全平仓] 收到完全平仓成交回报: ${rawSymbol} ${inferredDirection} | 平仓价: ${avgPrice.toFixed(4)} | 数量: ${qty} | 平仓价值: ${(qty * avgPrice).toFixed(2)} USDT | 实现盈亏: ${pnlFormatted} USDT | 仓位已完全平仓出局 (来源: 手机APP/外部/系统)`
                );
            }

            this.syncPositionsToStorage(this.positions.length === 0);
            this.emitUpdate(true);
        } else {
            // 开仓/加仓成交回报
            const inferredDirection = (positionSide === "SHORT" || (positionSide === "BOTH" && side === "SELL")) ? PositionSide.SHORT : PositionSide.LONG;
            
            // 判断当前持仓列表中是否已有该币种该方向的持仓（属于加仓/补仓还是全新开仓）
            const existingPosIdx = this.positions.findIndex(p => 
                normalizeSymbol(p.symbol) === normSym && 
                (p.exchange || 'BINANCE') === 'BINANCE' &&
                p.side === inferredDirection &&
                p.amount > 0.0001
            );
            const isRefill = existingPosIdx >= 0;

            // 检查该 orderId 或 10秒内同币同向是否已存在开仓流水记录
            const clientOrdId = String(trade.clientOrderId || '');
            const isStaircaseOpen = clientOrdId.startsWith('STR_');
            const alreadyHasOpen = this.tradeLogs.find(l => 
                ((orderId && l.binance_order_id && String(l.binance_order_id) === orderId) ||
                 (!isStaircaseOpen && normalizeSymbol(l.symbol) === normSym && l.direction === inferredDirection && Math.abs((l.entry_timestamp || 0) - tradeTime) < 10000)) &&
                l.status === 'OPEN'
            );

            if (alreadyHasOpen) {
                // 部分成交 (PARTIALLY_FILLED -> FILLED 累计) 或补充记录更新
                alreadyHasOpen.current_amount = qty;
                alreadyHasOpen.cost_usdt = qty * (avgPrice || alreadyHasOpen.entry_price || 0);
                if (avgPrice > 0) alreadyHasOpen.entry_price = avgPrice;
                if (orderId) this.knownOrderIds.add(orderId);
            } else if (!isStaircaseOpen) {
                // 崭新独立开仓/补仓流水记录
                const opposingPos = this.positions.find(p => normalizeSymbol(p.symbol) === normSym && (p.exchange || 'BINANCE') === 'BINANCE' && p.side !== inferredDirection);
                const isHedge = !!opposingPos || this.tradeLogs.some(l => normalizeSymbol(l.symbol) === normSym && l.status === 'OPEN' && l.direction !== inferredDirection);
                const mainPos = opposingPos || this.positions.find(p => normalizeSymbol(p.symbol) === normSym && (p.exchange || 'BINANCE') === 'BINANCE');

                const actionLabel = isRefill
                    ? `实盘补仓/加仓 (${inferredDirection})`
                    : (isHedge ? `防爆对冲开仓 (${inferredDirection})` : `实盘开仓 (${inferredDirection})`);
                const reasonLabel = isRefill
                    ? '币安即时成交补仓/加仓回报 (手机APP/外部/系统)'
                    : (isHedge ? '防爆对冲即时成交开仓回报' : '币安即时成交开仓回报 (手机APP/外部/系统)');

                this.tradeLogs.unshift({
                    symbol: rawSymbol,
                    entry_id: isRefill ? `refill_${normSym}_${inferredDirection}_${orderId || tradeTime}` : `instant_open_${normSym}_${inferredDirection}_${orderId || tradeTime}`,
                    binance_order_id: orderId || undefined,
                    status: 'OPEN',
                    is_hedge: isHedge,
                    main_entry_id: isHedge ? mainPos?.entryId : undefined,
                    entry_timestamp: tradeTime,
                    direction: inferredDirection,
                    cost_usdt: qty * avgPrice,
                    entry_price: avgPrice,
                    current_amount: qty,
                    timeframe: '5m',
                    events: [{
                        timestamp: tradeTime,
                        action: actionLabel,
                        price: avgPrice,
                        amount: qty,
                        reason: reasonLabel
                    }]
                });

                if (orderId) this.knownOrderIds.add(orderId);
            } else if (orderId) {
                this.knownOrderIds.add(orderId);
            }

            // ⚡ 核心提速：收到 WebSocket 开仓/加仓成交回报后，毫秒级清理墓地锁并更新/插入持仓列表 (0ms即刻上屏)
            const openLookupKey = `${normSym}_${inferredDirection}`;
            this.recentlyClosedKeys.delete(openLookupKey);
            this.recentlyClosedKeys.delete(normSym);
            try {
                if (typeof window !== 'undefined' && window.localStorage) {
                    localStorage.removeItem('SAVIOR_LAST_BATCH_CLOSE_TS');
                }
            } catch (_) {}
            this.saveRecentlyClosedKeys();
            this.inFlightRefillPool.delete(openLookupKey);
            this.inFlightRefillPool.delete(normSym);
            this.inFlightClosingPool.delete(openLookupKey);
            this.inFlightClosingPool.delete(normSym);

            if (isRefill) {
                // 已有持仓 (加仓、补仓或累计成交更新)
                const existingPos = this.positions[existingPosIdx];
                const newTotalQty = existingPos.amount + qty;
                const newEntryPrice = ((existingPos.amount * existingPos.entryPrice) + (qty * avgPrice)) / newTotalQty;
                this.positions[existingPosIdx] = {
                    ...existingPos,
                    exchange: 'BINANCE',
                    amount: newTotalQty,
                    entryPrice: newEntryPrice,
                    markPrice: avgPrice > 0 ? avgPrice : existingPos.markPrice,
                    isPendingSync: false
                };

                if (!isStaircaseOpen) {
                    this.addLog('SUCCESS', `🔵 [补仓成交] 收到补仓/加仓成交回报: ${rawSymbol} ${inferredDirection} | 补仓价: ${avgPrice.toFixed(4)} | 补仓数量: ${qty} | 补仓价值: ${(qty * avgPrice).toFixed(2)} USDT | 补仓后总持仓: ${newTotalQty} (新均价: ${newEntryPrice.toFixed(4)}) (来源: 手机APP/外部/系统)`);
                }
            } else {
                // 全新开仓，立即插入到持仓列表中
                const opposingPos = this.positions.find(p => normalizeSymbol(p.symbol) === normSym && (p.exchange || 'BINANCE') === 'BINANCE' && p.side !== inferredDirection);
                const isHedge = !!opposingPos || this.tradeLogs.some(l => normalizeSymbol(l.symbol) === normSym && l.status === 'OPEN' && l.direction !== inferredDirection);
                const mainPos = opposingPos || this.positions.find(p => normalizeSymbol(p.symbol) === normSym && (p.exchange || 'BINANCE') === 'BINANCE');

                const newPosition: Position = {
                    symbol: rawSymbol,
                    side: inferredDirection,
                    amount: qty,
                    entryPrice: avgPrice,
                    markPrice: avgPrice,
                    liquidationPrice: 0,
                    unrealizedPnL: 0,
                    unrealizedPnLPercentage: 0,
                    entryId: `instant_open_${normSym}_${inferredDirection}_${orderId || tradeTime}`,
                    entryTime: tradeTime,
                    isPendingSync: false,
                    isHedged: isHedge,
                    mainPositionId: isHedge ? mainPos?.entryId : undefined,
                    leverage: 20,
                    exchange: 'BINANCE'
                };
                this.positions.unshift(newPosition);

                if (!isStaircaseOpen) {
                    this.addLog('SUCCESS', `🟢 [开仓成交] 收到新开仓成交回报: ${rawSymbol} ${inferredDirection} | 开仓价: ${avgPrice.toFixed(4)} | 开仓数量: ${qty} | 开仓价值: ${(qty * avgPrice).toFixed(2)} USDT (来源: 手机APP/外部/系统开仓)`);
                }
            }
            this.syncPositionsToStorage(false);
            this.emitUpdate(true);
        }
    }

    /**
     * ⚡ 币安 User Data Stream WebSocket 即时账户与持仓变动 (ACCOUNT_UPDATE)
     * 毫秒级同步手机 App 或交易所端一键全平、保证金、钱包余额与持仓量变化
     */
    public handleInstantAccountUpdate(accData: {
        m?: string; // event reason type
        B?: Array<{ a: string; wb: string; cw: string; bc?: string }>; // Balances
        P?: Array<{ s: string; pa: string; ep: string; cr: string; up: string; mt: string; iw: string; ps: string; ma?: string }>; // Positions
    }) {
        if (!accData) return;

        // 1. 同步钱包与可用保证金余额
        if (accData.B && Array.isArray(accData.B)) {
            const usdtBal = accData.B.find(b => b.a === 'USDT');
            if (usdtBal) {
                const wb = parseFloat(usdtBal.wb || "0");
                const cw = parseFloat(usdtBal.cw || "0");
                const activeBal = cw > 0 ? cw : wb;
                if (activeBal > 0) {
                    this.updateRealBalance(activeBal);
                }
            }
        }

        // 2. 即时更新或移除变动持仓 (特别是手机端一键平仓 pa === "0")
        if (accData.P && Array.isArray(accData.P)) {
            let positionsChanged = false;
            for (const pos of accData.P) {
                const normSym = normalizeSymbol(pos.s);
                const posAmount = parseFloat(pos.pa || "0");
                const posSideStr = pos.ps || "BOTH";
                let inferredSide = posSideStr === "LONG" ? PositionSide.LONG : (posSideStr === "SHORT" ? PositionSide.SHORT : undefined);
                if (!inferredSide) {
                    inferredSide = posAmount > 0 ? PositionSide.LONG : (posAmount < 0 ? PositionSide.SHORT : undefined);
                }

                if (Math.abs(posAmount) <= 0.00001) {
                    const matchedToRemove = this.positions.filter(p => {
                        if (normalizeSymbol(p.symbol) !== normSym) return false;
                        if ((p.exchange || 'BINANCE') !== 'BINANCE') return false;
                        if (inferredSide && p.side !== inferredSide) return false;
                        return true;
                    });
                    // 🔒 若当前币种方向正处于本系统在途断臂砍仓/平仓中，禁止 ACCOUNT_UPDATE 抢先删除 position
                    const blockedByInFlight =
                        this.isInFlightAmputation(normSym, inferredSide) ||
                        this.isInFlightClosing(normSym, inferredSide) ||
                        matchedToRemove.some(p => this.isInFlightAmputation(normSym, p.side) || this.isInFlightClosing(normSym, p.side));
                    if (blockedByInFlight) {
                        continue;
                    }
                    // 交易所端已彻底清仓该方向持仓 (如手机 App 一键全平，兼容 Hedge 与 BOTH 模式)
                    if (matchedToRemove.length > 0) {
                        const closeTs = Date.now();
                        this.positions = this.positions.filter(p => {
                            if (normalizeSymbol(p.symbol) !== normSym) return true;
                            if ((p.exchange || 'BINANCE') !== 'BINANCE') return true;
                            if (inferredSide && p.side !== inferredSide) return true;
                            return false;
                        });
                        positionsChanged = true;
                        for (const removed of matchedToRemove) {
                            const rKey = `${normSym}_${removed.side}`;
                            const prevClosedTs = this.recentlyClosedKeys.get(rKey) || 0;
                            this.recentlyClosedKeys.set(rKey, closeTs);
                            this.inFlightClosingPool.delete(rKey);
                            this.inFlightRefillPool.delete(rKey);

                            const isSubLegB =
                                String(removed.entryId || '').startsWith(SEVEN_NODE_LEG_B_PREFIX) ||
                                String(removed.triggerReason || '').includes(SEVEN_NODE_LEG_B_TAG);
                            const isStaircaseOwned = Boolean(
                                this.settings.stopLoss?.staircaseAntiLiqEnabled &&
                                this.staircaseSimBridge.getSymbolState(normSym, true)
                            );
                            const alreadyClosedLocally = prevClosedTs > 0 && closeTs - prevClosedTs < 8000;
                            if (
                                accData.m !== 'FUNDING_FEE' &&
                                !removed.isHedge &&
                                !removed.mainPositionId &&
                                !isSubLegB &&
                                !isStaircaseOwned &&
                                !alreadyClosedLocally
                            ) {
                                const resolvedPx =
                                    resolvePrice(normSym, this.realMarkPrices) ||
                                    resolvePrice(normSym, this.realPrices) ||
                                    removed.markPrice ||
                                    removed.entryPrice;
                                const posForReopen: Position = {
                                    ...removed,
                                    markPrice: resolvedPx,
                                };
                                this.checkAndTriggerAutoReopen(posForReopen, '交易所实盘止盈/止损/外部全平');
                            }
                        }
                        if (!inferredSide) {
                            this.inFlightClosingPool.delete(normSym);
                            this.inFlightRefillPool.delete(normSym);
                        }
                        this.saveRecentlyClosedKeys();
                        console.log(`⚡ [ACCOUNT_UPDATE] 立即移除已全平仓位: ${pos.s} ${inferredSide || 'BOTH'}`);
                        this.addLog('INFO', `⚪ [账户变动同步] 手机APP/外部全平: ${pos.s} ${inferredSide || ''} 持仓已完全平仓归零，已同步从持仓列表移除`);
                    }
                    // 检查该币种是否已无任何持仓
                    if (!this.positions.some(p => normalizeSymbol(p.symbol) === normSym && (p.exchange || 'BINANCE') === 'BINANCE')) {
                        this.amputatedSymbolsInCycle.delete(normSym);
                    }
                } else if (inferredSide) {
                    // 🔒 若该方向正处于本系统在途砍仓中，禁止 ACCOUNT_UPDATE 提前改写 amount，避免 handleRealAmputationSuccess 二次扣减
                    if (this.isInFlightAmputation(normSym, inferredSide)) {
                        continue;
                    }
                    // 单向持仓 (BOTH) 反手开仓时，立即移除同币安账户对侧旧仓位防止幽灵残留
                    if (posSideStr === 'BOTH') {
                        const beforeLen = this.positions.length;
                        this.positions = this.positions.filter(p => !(
                            normalizeSymbol(p.symbol) === normSym &&
                            (p.exchange || 'BINANCE') === 'BINANCE' &&
                            p.side !== inferredSide
                        ));
                        if (this.positions.length !== beforeLen) {
                            positionsChanged = true;
                        }
                    }

                    try {
                        if (typeof window !== 'undefined' && window.localStorage) {
                            localStorage.removeItem('SAVIOR_LAST_BATCH_CLOSE_TS');
                        }
                    } catch (_) {}

                    // 持仓量发生变化 (部分平仓或加仓或新开)
                    const existingIdx = this.positions.findIndex(p => normalizeSymbol(p.symbol) === normSym && (p.exchange || 'BINANCE') === 'BINANCE' && p.side === inferredSide);
                    const ep = parseFloat(pos.ep || "0");
                    const up = parseFloat(pos.up || "0");
                    const absQty = Math.abs(posAmount);

                    if (existingIdx >= 0) {
                        const oldQty = this.positions[existingIdx].amount;
                        this.positions[existingIdx] = {
                            ...this.positions[existingIdx],
                            exchange: 'BINANCE',
                            amount: absQty,
                            entryPrice: ep > 0 ? ep : this.positions[existingIdx].entryPrice,
                            unrealizedPnL: up
                        };
                        positionsChanged = true;

                        if (absQty < oldQty - 0.0001) {
                            this.addLog('WARNING', `🟡 [账户变动同步] 手机APP/外部减仓: ${pos.s} ${inferredSide} 持仓量由 ${oldQty} 减少至 ${absQty} (减少: ${(oldQty - absQty).toFixed(4)})`);
                        } else if (absQty > oldQty + 0.0001) {
                            this.addLog('SUCCESS', `🔵 [账户变动同步] 手机APP/外部补仓/加仓: ${pos.s} ${inferredSide} 持仓量由 ${oldQty} 增加至 ${absQty} (增加: ${(absQty - oldQty).toFixed(4)})`);
                        }
                    } else if (absQty > 0.00001) {
                        const key = `${normSym}_${inferredSide}`;
                        const inFlight = this.inFlightClosingPool.get(key);
                        // ACCOUNT_UPDATE 是交易所实时推送的权威事件（非陈旧 REST 缓存），仅在极短在途平仓请求中防护
                        if (inFlight && Date.now() - inFlight.requestTime < 10000) {
                            console.log(`[MarketSimulator ACCOUNT_UPDATE] Deferring open while local close is in-flight for ${normSym} ${inferredSide}`);
                            continue;
                        }
                        if (this.recentlyClosedKeys.has(key) || this.recentlyClosedKeys.has(normSym)) {
                            this.recentlyClosedKeys.delete(key);
                            this.recentlyClosedKeys.delete(normSym);
                            this.saveRecentlyClosedKeys();
                        }

                        const opposingPos = this.positions.find(p => normalizeSymbol(p.symbol) === normSym && (p.exchange || 'BINANCE') === 'BINANCE' && p.side !== inferredSide);
                        const isHedge = !!opposingPos;
                        const entryId = `acc_open_${normSym}_${inferredSide}_${Date.now()}`;
                        const entryPrice = ep > 0 ? ep : 0;
                        this.positions.unshift({
                            symbol: pos.s,
                            side: inferredSide,
                            amount: absQty,
                            entryPrice: entryPrice,
                            markPrice: entryPrice,
                            liquidationPrice: 0,
                            unrealizedPnL: up,
                            unrealizedPnLPercentage: 0,
                            entryId,
                            entryTime: Date.now(),
                            isPendingSync: false,
                            isHedged: isHedge,
                            mainPositionId: isHedge ? opposingPos?.entryId : undefined,
                            leverage: 20,
                            exchange: 'BINANCE'
                        });
                        positionsChanged = true;

                        this.addLog('SUCCESS', `🟢 [账户变动同步] 手机APP/外部新开持仓: ${pos.s} ${inferredSide} | 数量: ${absQty} | 均价: ${entryPrice > 0 ? entryPrice.toFixed(4) : '0'} | 价值: ${(absQty * entryPrice).toFixed(2)} USDT，已即时同步至持仓列表`);

                        const hasOpen = this.tradeLogs.some(l => normalizeSymbol(l.symbol) === normSym && l.status === 'OPEN' && l.direction === inferredSide);
                        if (!hasOpen) {
                            this.tradeLogs.unshift({
                                symbol: pos.s,
                                entry_id: entryId,
                                status: 'OPEN',
                                is_hedge: isHedge,
                                main_entry_id: isHedge ? opposingPos?.entryId : undefined,
                                entry_timestamp: Date.now(),
                                direction: inferredSide,
                                cost_usdt: absQty * entryPrice,
                                entry_price: entryPrice,
                                current_amount: absQty,
                                timeframe: '5m',
                                events: [{
                                    timestamp: Date.now(),
                                    action: isHedge ? `防爆对冲开仓 (${inferredSide})` : `实盘开仓 (${inferredSide})`,
                                    price: entryPrice,
                                    amount: absQty,
                                    reason: '手机APP/外部新开仓 (账户变动同步)'
                                }]
                            });
                        }
                    }
                }
            }

            if (positionsChanged) {
                this.syncPositionsToStorage(this.positions.length === 0);
                this.emitUpdate(true);
            }
        }
    }

    public clearTradeLogs(customTimestamp?: number) {
        const timestamp = customTimestamp || Date.now();
        this.tradeLogs = [];
        this.systemEvents = [];
        this.clearedTradeLogsTimestamp = timestamp;
        this.processedExternalPnlOrders.clear();
        this.processedDebtOrderKeys.clear();
        this.knownOrderIds.clear();
        try {
            localStorage.setItem('SAVIOR_CLEARED_TRADELOGS_TIME', String(timestamp));
            const isReal = this.settings?.system?.realTrading;
            localStorage.removeItem(isReal ? 'SAVIOR_TRADELOGS_LIVE' : 'SAVIOR_TRADELOGS_SIM');
            localStorage.removeItem('SAVIOR_TRADELOGS');
        } catch (e) {}
        this.emitUpdate(true);
    }

    public openBatchPositions(symbol: string, mode: string, count: number, amount: number, hedge: boolean, source: string, timeframe: string, limit: number) {
        this.addLog('INFO', 'Batch open simulation triggered');
    }

    public applyStrategyRecommendation(rec: any) {
        this.addLog('INFO', `Applied strategy recommendation for ${rec.symbol}`);
    }

    public addLog(type: 'INFO' | 'SUCCESS' | 'WARNING' | 'DANGER', message: string) {
        let finalMessage = message;
        if (this.settings?.system?.realTrading) {
            const hasKeys = !!(this.settings.system.binanceApiKey && this.settings.system.binanceApiSecret);
            const prefix = hasKeys ? '⚡ [实盘 API] ' : '🛡️ [实盘模拟] ';
            
            if (message.startsWith('Opened ')) {
                finalMessage = prefix + message.replace('Opened', 'Binance 挂单成交 (市价)')
                    .replace(' on ', ' ')
                    .replace(' at ', '，成交均价: ');
            } else if (message.startsWith('Closed ')) {
                finalMessage = prefix + message.replace('Closed', 'Binance 仓位已平仓')
                    .replace(' on ', ' ')
                    .replace(':', '，原因:');
            } else if (message.includes('对冲触发') || message.includes('补回仓位') || message.includes('部分止盈') || message.includes('部分止损') || message.includes('累计盈利清仓') || message.includes('全部平仓')) {
                finalMessage = prefix + message;
            } else if (message.includes('系统心跳')) {
                finalMessage = message.replace('系统心跳:', '🟢 Binance API 实时长连接正常 | 心跳:');
            } else {
                finalMessage = prefix + message;
            }
        }
        this.logs.unshift({
            id: Date.now().toString() + Math.random(),
            timestamp: new Date(),
            type,
            message: finalMessage
        });
        if (this.logs.length > 200) this.logs.pop();

        if (this.onLog) {
            try {
                this.onLog(type, finalMessage, true);
            } catch (e) {}
        }
    }

    private getAutoTimeframe(entryTf: string): string {
        const tfMap: Record<string, string> = {
            '1m': '3m',
            '3m': '5m',
            '5m': '15m',
            '15m': '30m',
            '30m': '1h',
            '1h': '2h',
            '2h': '4h',
            '4h': '8h',
            '8h': '1d',
            '1d': '1d'
        };
        return tfMap[entryTf] || '1h';
    }

    private async updateIndicators() {
        if (this.positions.length === 0 || this.isUpdatingIndicators) return;
        
        // 只有当开启了 AI 止盈模式的总开关时，才需要更新这些高级指标
        const isAiActive = this.settings.profit.enabled && !!(this.settings.profit.oEnabledMap && this.settings.profit.oEnabledMap['AI']);
        if (!isAiActive) return;

        this.isUpdatingIndicators = true;
        
        try {
            const symbols = Array.from(new Set(this.positions.filter(p => p && p.amount > 0.0001).map(p => p.symbol)));
            
            for (const symbol of symbols) {
                try {
                    const normSym = normalizeSymbol(symbol);
                    // 100% 本地 0ms 数据库同步读取，彻底消除 HTTP 网络请求
                    const searchTfs = ['1h', '15m', '5m', '1m'];
                    let klines: any[] = [];
                    for (const tf of searchTfs) {
                        const list = klineMultiTfStore.getKlinesSync(normSym, tf, 100) || klineMultiTfStore.getKlinesSync(normSym, tf, 14);
                        if (list && list.length >= 14) {
                            klines = list;
                            break;
                        }
                    }
                    
                    if (klines && klines.length >= 14) {
                        const closes = klines.map((d: any) => d.close);
                        const highs = klines.map((d: any) => d.high);
                        const lows = klines.map((d: any) => d.low);
                        const rsi = calculateRSI(closes, 14).pop() || 50;
                        const ema80 = getLatestEMA(closes, 80);
                        const currentPrice = this.realPrices[normSym] || closes[closes.length - 1];
                        
                        const emaDist = ema80 > 0 ? ((currentPrice - ema80) / ema80) * 100 : 0;
                        const ema20 = getLatestEMA(closes, 20);
                        const deviation = ema20 > 0 ? ((currentPrice - ema20) / ema20) * 100 : 0;
                        
                        const atrs = calculateATR(highs, lows, closes, 14);
                        const atr = atrs[atrs.length - 1] || 0;
                        const volatility = currentPrice > 0 ? (atr / currentPrice) * 100 : 0;

                        const volumes = klines.map((d: any) => d.volume);
                        const avgVol = volumes.length >= 20 ? (volumes.slice(-20, -1).reduce((a: number, b: number) => a + b, 0) / 19) : 1;
                        const volumeSwell = avgVol > 0 ? volumes[volumes.length - 1] / avgVol : 1;

                        this.positions.forEach(p => {
                            if (normalizeSymbol(p.symbol) === normSym) {
                                p.currentIndicators = {
                                    rsi,
                                    volatility,
                                    deviation,
                                    emaDistance: emaDist,
                                    volumeSwell
                                };
                            }
                        });
                    }
                } catch (e) {
                    // 单个币种失败不影响其他
                }
            }
        } catch (err) {
            console.error('Failed to update indicators locally:', err);
        } finally {
            this.isUpdatingIndicators = false;
        }
    }

    private emaCacheMap = new Map<string, { value: number, time: number }>();

    private async updateEmaCache() {
        if (this.positions.length === 0 || this.isUpdatingEma) return;
        
        const profitSettings = this.settings.profit;
        if (!profitSettings.enabled) return;

        // Check if ATR mode is active (必须且仅当【趋势】总开关开启时)
        const isAtrActive = profitSettings.enabled && !!(profitSettings.oEnabledMap && profitSettings.oEnabledMap['ATR']);
        if (!isAtrActive) return;

        const atrSettings = profitSettings.atr;
        if (!atrSettings || !atrSettings.emaEnabled) return;

        this.isUpdatingEma = true;
        try {
            const now = Date.now();
            const validPositions = this.positions.filter(pos => 
                pos && pos.symbol && pos.symbol !== 'USDT' && pos.symbol.trim() !== '' && 
                pos.amount > 0.0001 && !pos.isHedged && !pos.mainPositionId
            );
            
            for (const pos of validPositions) {
                try {
                    const normSym = normalizeSymbol(pos.symbol);
                    let tf = atrSettings.emaTimeframe;
                    if (tf === 'AUTO') {
                        tf = this.getAutoTimeframe(pos.signalTf || '15m');
                    }

                    const cacheKey = `${normSym}_${tf}_${atrSettings.emaPeriod}`;
                    const cached = this.emaCacheMap.get(cacheKey);
                    if (cached && (now - cached.time < 900)) {
                        pos.currentEmaValue = cached.value;
                        continue;
                    }

                    // 从本地 klineMultiTfStore 0ms 读取 K 线，完全避免网络请求
                    const klines = klineMultiTfStore.getKlinesSync(normSym, tf, 120);
                    if (klines && klines.length >= 10) {
                        const closes = klines.slice(0, -1).map((d: any) => d.close);
                        const emaValue = getLatestEMA(closes, atrSettings.emaPeriod);
                        pos.currentEmaValue = emaValue;
                        this.emaCacheMap.set(cacheKey, { value: emaValue, time: now });
                    }
                } catch (error) {
                    // Silent fail
                }
            }
        } finally {
            this.isUpdatingEma = false;
        }
    }

    private async fetchExtreme300Price(pos: Position) {
        // [已按指令移除 300天极值比例对冲 功能] 零网络开销
        return;
    }

    private async fetchShortTermExtremePrice(pos: Position) {
        // [已按指令彻底移除 短期极值比例对冲 功能] 零日K网络开销与零背景查询
        return;
    }

    private runStrategyAnalysis() {
        // Placeholder
    }

    private checkStrategies(): boolean {
        let actionTaken = false;

        if (this.positions.length === 0) {
            if (this.maxGlobalPnlPercent !== 0) {
                this.maxGlobalPnlPercent = 0;
                try {
                    localStorage.removeItem('SAVIOR_MAX_GLOBAL_PNL');
                } catch (e) {}
            }
        }

        // 0. BOOT WARMUP: Prevent accidental close on system reload/boot (15s lock)
        if (Date.now() - this.bootTime < this.WARMUP_PERIOD) {
            return false;
        }

        // 1. WARM-UP CHECK: Ensure all active positions have at least one live price update
        // This prevents "Stale Close" on app restart/refresh
        const positionsReady = this.positions.every(p => this.symbolsWithFreshPrice.has(normalizeSymbol(p.symbol)));
        
        // 1. Check Global Rules (Priority)
        // Only if Global Mode master switch is enabled (oEnabledMap['GLOBAL'] === true)
        const profitSettings = this.settings.profit;
        const isGlobalEnabled = profitSettings.enabled && !!(profitSettings.oEnabledMap && profitSettings.oEnabledMap['GLOBAL']);
        
        if (isGlobalEnabled && positionsReady) {
            const triggered = checkGlobalRules(
                this.positions,
                this.account,
                this.settings,
                (reason) => {
                    // 修改：触发全局平仓时，平掉所有仓位（包括对冲中和未对冲的）
                    this.batchCloseAllPositions(reason);
                    this.addLog('SUCCESS', `全局止盈/止损触发: 已平仓所有持仓 | ${reason}`);
                },
                this.maxGlobalPnlPercent,
                (val) => {
                    this.maxGlobalPnlPercent = val;
                    try {
                        localStorage.setItem('SAVIOR_MAX_GLOBAL_PNL', val.toString());
                    } catch (e) {}
                }
            );
            if (triggered) return true; // Global close clears unhedged, return immediately
        }

        // Pre-index positions by symbol for O(1) instant opposing lookup when holding 20+ positions
        const posBySymbolMap = new Map<string, Position[]>();
        for (let k = 0; k < this.positions.length; k++) {
            const p = this.positions[k];
            if (!p || !p.symbol) continue;
            const sym = normalizeSymbol(p.symbol);
            let arr = posBySymbolMap.get(sym);
            if (!arr) {
                arr = [];
                posBySymbolMap.set(sym, arr);
            }
            arr.push(p);
        }

        // 2. Check Individual Position Rules
        // We iterate backwards to safely remove items while iterating
        for (let i = this.positions.length - 1; i >= 0; i--) {
            const position = this.positions[i];
            if (!position || !position.symbol) {
                continue;
            }
            const symbolKey = normalizeSymbol(position.symbol);
            
            // CRITICAL: Skip strategy checking if we don't have fresh price for this specific symbol yet
            const hasPrice = this.symbolsWithFreshPrice.has(symbolKey) || (position.markPrice > 0 && position.entryPrice > 0);
            if (!hasPrice) {
                continue;
            }

            // 🔒【对冲与救世周期绝对单边平仓铁律】：
            // 凡是该币种存在反向活跃仓位 (双向持仓)、处于对冲状态 (isHedged)、处于被砍仓待回踩状态 (isAmputated / amputatedAmount > 0)、处于对冲周期集合中、或作为对冲从仓 (mainPositionId)，
            // 模块1常规止盈止损 / 单边安全清仓 一律 100% 物理失效！绝对严禁擅自单平一方（包括砍仓剩余的10%底仓）导致另一方沦为孤儿单！
            const sameSymPositions = posBySymbolMap.get(symbolKey) || [];
            const hasActiveOpposing = sameSymPositions.some(p => 
                p.side !== position.side && 
                p.amount > 0.0001
            );
            const isUnderHedgeOrAmp = hasActiveOpposing || 
                (position.isHedged && hasActiveOpposing) || 
                !!position.mainPositionId || 
                position.isAmputated || 
                (position.amputatedAmount || 0) > 0 ||
                (this.amputatedSymbolsInCycle.has(symbolKey) && hasActiveOpposing);

            if (isUnderHedgeOrAmp && !position.isUnshackled) {
                // 处于对冲或断臂求生周期中，严禁单边止盈止损与单边清仓！
                continue;
            }
            
            // 2.1 Standard Profit/Loss Rules
            let triggered = checkIndividualPositionRules(
                position,
                this.settings,
                (symbol, side, reason, ratio) => {
                    if (ratio && ratio < 100) {
                        this.amputate(position, ratio, reason);
                        // Prevent TP infinite loop by resetting maxPnL for trailing
                        position.maxPnLPercent = position.unrealizedPnLPercentage;
                        // Prevent SL infinite loop by marking it
                        if (reason.includes('止损')) {
                            (position as any)._slTriggered = true;
                        }
                    } else {
                        this.closePosition(symbol, side, reason, position.entryId);
                    }
                    actionTaken = true;
                },
                this.positions
            );
            
            // 2.2 Hedge Guardian Safe Clear Rules (New)
            if (!triggered) {
                triggered = checkSafeClearRules(
                    position,
                    this.settings,
                    (symbol, side, reason) => {
                        this.closePosition(symbol, side, reason, position.entryId);
                        actionTaken = true;
                    },
                    this.positions
                );
            }

            // 2.3 Oscillation Guard (Strategy 5)
            if (!triggered) {
                triggered = checkStrategy5_OscillationGuard(
                    position,
                    this.settings,
                    (symbol, side, reason) => {
                        this.closePosition(symbol, side, reason, position.entryId);
                        actionTaken = true;
                    }
                );
            }
        }

        // 3. Check Hedging Rules (一级防爆对冲检测)
        for (let i = this.positions.length - 1; i >= 0; i--) {
            const position = this.positions[i];
            if (!position || !position.symbol) {
                continue;
            }
            const symbolKey = normalizeSymbol(position.symbol);

            // Check price readiness: fresh price or valid active mark & entry prices
            const hasPrice = this.symbolsWithFreshPrice.has(symbolKey) || (position.markPrice > 0 && position.entryPrice > 0);
            if (!hasPrice) {
                continue;
            }

            // Check if position is actually protected by an opposing hedge
            const sameSymPositions = posBySymbolMap.get(symbolKey) || [];
            const hasOpposingHedge = sameSymPositions.some(p => 
                p.side !== position.side && 
                p.amount > 0
            );

            // Self-heal stale in-flight state if no active opposing hedge exists
            // 🔒 [防重保护] 只有在超过 60 秒且确实没有任何在途订单与对冲仓位时才允许安全重置
            if (!hasOpposingHedge && !position.mainPositionId) {
                const isStaleFlight = position.hedgeOrderInFlightTime && (Date.now() - position.hedgeOrderInFlightTime > 60000);
                if (isStaleFlight) {
                    delete position.hedgeOrderInFlight;
                    delete position.hedgeOrderInFlightTime;
                    delete position.hedgeSignalTriggered;
                    position.isHedged = false;
                }
            }

            // 🔒 [平仓冷却保护] 30秒内刚平仓过对冲单，不强行抹去状态或重开
            if (position.lastHedgeClosedAt && (Date.now() - position.lastHedgeClosedAt) < 30000) {
                continue;
            }

            // ⚡ [智能补仓 / DCA 策略] 批处理引擎 (支持最大同时补仓币种数限制 & 最亏优先竞逐)
            if (this.settings.martingale?.enabled && !position.isHedge && !position.isHedged) {
                const cfg = this.settings.martingale;
                const maxCoins = (cfg.maxAddingCoinsCount && cfg.maxAddingCoinsCount > 0) ? cfg.maxAddingCoinsCount : 0;
                const priorityMetric = cfg.addPriorityMetric || 'pnl_usdt';

                // 统计全盘当前处于已补仓状态(dcaCount > 0)的独立主持仓数量（包含处于防爆对冲状态但尚未平仓解套的币种，严禁对冲币规避计数）
                const activeDcaPositions = this.positions.filter(p => !p.isHedge && (p.dcaCount || 0) > 0);
                const currentAddingCount = activeDcaPositions.length;
                let availableSlots = maxCoins > 0 ? Math.max(0, maxCoins - currentAddingCount) : 999;

                // 判断当前仓位是首次补仓还是已有补仓
                const isFirstDca = (position.dcaCount || 0) === 0;

                // 如果是首次补仓且设置了名额限制，并且当前名额已满，判断是否能获得名额
                let canProceedWithDca = true;
                if (isFirstDca && maxCoins > 0 && availableSlots <= 0) {
                    canProceedWithDca = false;
                    const now = Date.now();
                    const lastLogTime = (position as any)._lastDcaQueueLogTime || 0;
                    if (now - lastLogTime > 30000) {
                        (position as any)._lastDcaQueueLogTime = now;
                        this.addLog(
                            'WARNING',
                            `⏳ 智能补仓排队中: ${position.symbol} [无可用补仓名额 ${currentAddingCount}/${maxCoins}]，需优先配给最亏币种或等平仓释位`
                        );
                    }
                }

                if (canProceedWithDca) {
                    // 使用精准的 0 延迟实时价格解析器
                    const currentPrice = resolvePrice(position.symbol, this.realPrices, position.markPrice || position.entryPrice);
                    
                    // 从共享内存池中提取最新多周期 K线与 EMA 均线数据
                    const targetTf = position.signalTf || '15m';
                    const searchTfs = [targetTf, '1m', '5m', '15m'];
                    let klines: any[] = [];
                    for (const tf of searchTfs) {
                        const list = klineMultiTfStore.getKlinesSync(position.symbol, tf, 10);
                        if (list && list.length >= 5) {
                            klines = list;
                            break;
                        }
                    }
                    let klineData: any = undefined;

                    if (klines && klines.length >= 5) {
                        const lastCandle = klines[klines.length - 1];
                        const closes = klines.map(k => k.close);
                        if (closes.length > 0) closes[closes.length - 1] = currentPrice;

                        const relevantTime = Math.max(position.entryTime || 0, position.lastDcaAt || 0, position.lastRefillTime || 0);
                        const recentCandles = klines.filter(k => (k.time || 0) >= (relevantTime - 60000));
                        const extremeLow = recentCandles.length > 0 ? Math.min(...recentCandles.map(k => k.low), currentPrice) : currentPrice;
                        const extremeHigh = recentCandles.length > 0 ? Math.max(...recentCandles.map(k => k.high), currentPrice) : currentPrice;

                        klineData = {
                            open: lastCandle.open,
                            high: Math.max(lastCandle.high, currentPrice),
                            low: Math.min(lastCandle.low, currentPrice),
                            close: currentPrice,
                            extremeLow,
                            extremeHigh,
                            emaDetails: {
                                ema10: getLatestEMA(closes, 10),
                                ema20: getLatestEMA(closes, 20),
                                ema30: getLatestEMA(closes, 30),
                                ema40: getLatestEMA(closes, 40),
                                ema80: getLatestEMA(closes, 80)
                            }
                        };
                    } else {
                        klineData = {
                            open: currentPrice,
                            high: currentPrice,
                            low: currentPrice,
                            close: currentPrice,
                            extremeLow: currentPrice,
                            extremeHigh: currentPrice
                        };
                    }

                    const dcaResult = checkDcaRules(position, this.settings, currentPrice, klineData);
                    
                    if (dcaResult.triggered && dcaResult.addAmountUsdt > 0) {
                        // 首次补仓竞争逻辑：如果在本轮 Tick 中有多个首次补仓触发，按最亏优先逻辑校验
                        if (isFirstDca && maxCoins > 0) {
                            // 检查全盘是否有比当前币种更亏且同样触发补仓的候选币
                            const otherFirstDcaCandidates = this.positions.filter(p => 
                                !p.isHedge && !p.isHedged && 
                                (p.dcaCount || 0) === 0 && 
                                p.entryId !== position.entryId
                            );

                            let hasWorseCandidate = false;
                            const oldQty = position.amount;
                            const oldPrice = position.entryPrice;
                            const isLong = position.side === 'LONG';
                            const myLossUsdt = Math.max(0, isLong ? (oldPrice - currentPrice) * oldQty : (currentPrice - oldPrice) * oldQty);
                            const myLossPct = Math.max(0, isLong ? ((oldPrice - currentPrice) / oldPrice) * 100 : ((currentPrice - oldPrice) / oldPrice) * 100);

                            for (const otherPos of otherFirstDcaCandidates) {
                                const otherPrice = resolvePrice(otherPos.symbol, this.realPrices, otherPos.markPrice || otherPos.entryPrice);
                                const otherRes = checkDcaRules(otherPos, this.settings, otherPrice, undefined);
                                if (otherRes.triggered && otherRes.addAmountUsdt > 0) {
                                    const otherQty = otherPos.amount;
                                    const otherEntry = otherPos.entryPrice;
                                    const otherIsLong = otherPos.side === 'LONG';
                                    const otherLossUsdt = Math.max(0, otherIsLong ? (otherEntry - otherPrice) * otherQty : (otherPrice - otherEntry) * otherQty);
                                    const otherLossPct = Math.max(0, otherIsLong ? ((otherEntry - otherPrice) / otherEntry) * 100 : ((otherPrice - otherEntry) / otherEntry) * 100);

                                    if (priorityMetric === 'pnl_percent') {
                                        if (otherLossPct > myLossPct) {
                                            hasWorseCandidate = true;
                                            break;
                                        }
                                    } else {
                                        if (otherLossUsdt > myLossUsdt) {
                                            hasWorseCandidate = true;
                                            break;
                                        }
                                    }
                                }
                            }

                            if (hasWorseCandidate && availableSlots <= 1) {
                                // 有比自己更亏的币种触发，让出配额
                                const now = Date.now();
                                const lastLogTime = (position as any)._lastDcaQueueLogTime || 0;
                                if (now - lastLogTime > 30000) {
                                    (position as any)._lastDcaQueueLogTime = now;
                                    this.addLog(
                                        'WARNING',
                                        `⏳ 智能补仓避让: ${position.symbol} 已达补仓门槛，但有更亏的币种优先补仓，配额避让中`
                                    );
                                }
                                canProceedWithDca = false;
                            }
                        }

                        if (canProceedWithDca) {
                            const oldQty = position.amount;
                            const oldPrice = position.entryPrice;
                            const addQty = dcaResult.addAmountUsdt / currentPrice;
                            const newAmount = oldQty + addQty;
                            const newEntryPrice = dcaResult.newEntryPrice || ((oldQty * oldPrice + dcaResult.addAmountUsdt) / newAmount);

                            const initialQty = position.initialAmount !== undefined ? position.initialAmount : oldQty;
                            const initialPrice = position.initialEntryPrice || oldPrice;
                            position.initialAmount = initialQty;
                            position.initialEntryPrice = initialPrice;
                            position.initialAmountUsdt = initialQty * initialPrice;
                            const newDcaCount = (position.dcaCount || 0) + 1;
                            position.amount = newAmount;
                            position.entryPrice = newEntryPrice;
                            position.dcaCount = newDcaCount;
                            position.lastDcaAt = Date.now();
                            position.lastDcaPrice = currentPrice;

                            // 📜 记录本次补仓的全维度物理信号、极值时间点与资金变动审计
                            const isLongSide = position.side === 'LONG';
                            const preRefillPnLPct = isLongSide 
                                ? ((oldPrice - currentPrice) / oldPrice) * -100 
                                : ((currentPrice - oldPrice) / oldPrice) * -100;
                            const preRefillPnLUsdt = isLongSide 
                                ? (currentPrice - oldPrice) * oldQty 
                                : (oldPrice - currentPrice) * oldQty;

                            const extPrice = position.lastDcaExtremePrice || position.dcaExtremePrice || currentPrice;
                            const extTimeMs = position.dcaExtremeTime || Date.now();
                            const nowMs = Date.now();
                            const extTimeStr = new Date(extTimeMs).toLocaleTimeString('zh-CN', { hour12: false });
                            const execTimeStr = new Date(nowMs).toLocaleTimeString('zh-CN', { hour12: false });

                            const pullbackPct = isLongSide 
                                ? (extPrice > 0 ? ((currentPrice - extPrice) / extPrice) * 100 : 0) 
                                : (extPrice > 0 ? ((extPrice - currentPrice) / extPrice) * 100 : 0);

                            const postRefillPnLPct = isLongSide 
                                ? ((newEntryPrice - currentPrice) / newEntryPrice) * -100 
                                : ((currentPrice - newEntryPrice) / newEntryPrice) * -100;
                            const postRefillPnLUsdt = preRefillPnLUsdt;

                            const newRecord = {
                                id: `dca_${nowMs}_${Math.random().toString(36).substring(2, 7)}`,
                                timestamp: nowMs,
                                count: newDcaCount,
                                triggerMode: dcaResult.triggerMode || 'LOSS_PCT',
                                triggerModeLabel: dcaResult.triggerModeLabel || '智能补仓',
                                reason: dcaResult.reason,
                                signalDetail: dcaResult.signalDetail || dcaResult.reason,
                                addAmountUsdt: dcaResult.addAmountUsdt,
                                price: currentPrice,
                                executionTimeStr: execTimeStr,
                                oldEntryPrice: oldPrice,
                                newEntryPrice: newEntryPrice,
                                oldAmountTokens: oldQty,
                                newAmountTokens: newAmount,
                                preRefillPnLPct,
                                preRefillPnLUsdt,
                                extremePrice: extPrice,
                                extremeTimeStr: extTimeStr,
                                pullbackPct,
                                postRefillPnLPct,
                                postRefillPnLUsdt
                            };

                            position.dcaRecords = [...(position.dcaRecords || []), newRecord];

                            // 📜 实时生成并压入交易日志表独立补仓流水记录 (显示在历史流水/交易日志列表中)
                            const dcaLogEntry: TradeLog = {
                                symbol: position.symbol,
                                entry_id: `${position.entryId || position.symbol}_dca_${nowMs}`,
                                parent_entry_id: position.entryId,
                                status: 'OPEN',
                                is_hedge: false,
                                entry_timestamp: nowMs,
                                direction: position.side,
                                cost_usdt: dcaResult.addAmountUsdt,
                                entry_price: currentPrice,
                                current_amount: addQty,
                                timeframe: position.signalTf || '5m',
                                exit_reason: `智能补仓 (第 ${newDcaCount} 次 | ${newRecord.triggerModeLabel})`,
                                dcaRecords: [newRecord],
                                events: [{
                                    timestamp: nowMs,
                                    action: '原仓位补仓',
                                    price: currentPrice,
                                    amount: addQty,
                                    reason: `DCA 智能补仓 (第 ${newDcaCount} 次 | ${newRecord.triggerModeLabel})`,
                                    preRefillPnLPct,
                                    preRefillPnLUsdt,
                                    extremePrice: extPrice,
                                    extremeTimeStr: extTimeStr,
                                    executionTimeStr: execTimeStr,
                                    pullbackPct,
                                    postRefillPnLPct,
                                    postRefillPnLUsdt,
                                    newEntryPrice
                                }]
                            };
                            this.tradeLogs.unshift(dcaLogEntry);

                            // 记录生命周期全过程审计事件
                            this.addTradeEvent(
                                position, 
                                '原仓位补仓', 
                                currentPrice, 
                                addQty, 
                                `DCA 智能补仓 (第 ${newDcaCount} 次 | ${newRecord.triggerModeLabel})`, 
                                undefined, 
                                {
                                    preRefillPnLPct,
                                    preRefillPnLUsdt,
                                    extremePrice: extPrice,
                                    extremeTimeStr: extTimeStr,
                                    executionTimeStr: execTimeStr,
                                    pullbackPct,
                                    postRefillPnLPct,
                                    postRefillPnLUsdt,
                                    newEntryPrice
                                }
                            );

                            // 实盘加仓动作分发
                            if (this.shouldDispatchExchangeOrder(position) && this.onRealOpen) {
                                const qty = dcaResult.addAmountUsdt / currentPrice;
                                this.onRealOpen(position, qty, `⚡ DCA 智能补仓 (第 ${newDcaCount} 次 | ${newRecord.triggerModeLabel})`);
                            }

                            const maxLimitTag = maxCoins > 0 ? ` | 全盘控数: ${currentAddingCount + 1}/${maxCoins}` : '';
                            this.addLog('SUCCESS', `⚡ 智能补仓触发 [第 ${newDcaCount}/${this.settings.martingale?.maxCount ?? 2} 次${maxLimitTag} | ${newRecord.triggerModeLabel}]: ${position.symbol} | 亏损: ${preRefillPnLPct.toFixed(2)}% ($${preRefillPnLUsdt.toFixed(2)} U) | 极值: $${extPrice.toFixed(4)} [${extTimeStr}] (反弹 ${pullbackPct.toFixed(2)}%) | 补仓价 $${currentPrice.toFixed(4)} [${execTimeStr}] | 均价: $${oldPrice.toFixed(4)} ➔ $${newEntryPrice.toFixed(4)} (亏损拉低至 ${postRefillPnLPct.toFixed(2)}%)`);
                            audioService.speak('智能补仓触发');
                            actionTaken = true;
                        }
                    }
                }
            }

            const triggered = checkHedgingRules(
                position,
                this.settings,
                (symbol, side, amount, price, reason) => {
                    this.openHedgePosition(position, side, amount, price, reason);
                    actionTaken = true;
                }
            );

            // Debug Logging for Failed Triggers
            if (!triggered && this.settings.hedging.enabled && this.settings.hedging.triggerLossEnabled !== false) {
                const pnlPercent = position.unrealizedPnLPercentage;
                const threshold = -Math.abs(this.settings.hedging.triggerLossPercent);
                
                if (pnlPercent <= threshold && !position.isHedged) {
                    // Loss condition met, but not triggered. Why?
                    const entryValue = position.amount * position.entryPrice;
                    let reason = "Unknown";
                    
                    if (entryValue < this.settings.hedging.minPosition) reason = `Entry Value (${entryValue.toFixed(2)}) < Min (${this.settings.hedging.minPosition})`;
                    else if (this.isOscillationFuseActive() && (position.hedgeRetries || 0) >= this.settings.stopLoss.maxHedgeRetries) reason = "Fuse Tripped";
                    
                    // Only log periodically to avoid spam
                    if (!(position as any)._hasLoggedHedgeSkip) { (position as any)._hasLoggedHedgeSkip = true;
                         this.addLog('WARNING', `⚠️ 对冲未触发: ${position.symbol} 亏损 ${pnlPercent.toFixed(2)}% | 原因: ${reason}`);
                    }
                }
            }
        }

        // 3.5 二次检测启动防爆对冲 (Backup Secondary Detection & Forced Hedging)
        // If a position should be hedged but somehow wasn't, or primary check was bypassed/blocked,
        // this fallback loop executes immediately to guarantee the position is hedged.
        for (let i = this.positions.length - 1; i >= 0; i--) {
            const position = this.positions[i];
            if (!position || !position.symbol) continue;
            const symbolKey = normalizeSymbol(position.symbol);

            const hasPrice = this.symbolsWithFreshPrice.has(symbolKey) || (position.markPrice > 0 && position.entryPrice > 0);
            if (!hasPrice) continue;

            // Check if active opposing hedge exists
            const sameSymPositions = posBySymbolMap.get(symbolKey) || [];
            const hasOpposingHedge = sameSymPositions.some(p => 
                p.side !== position.side && 
                p.amount > 0
            );
            if (hasOpposingHedge || position.mainPositionId) {
                continue;
            }

            // Self-heal stale in-flight state if no active opposing hedge exists
            // 🔒 [防重保护] 只有在超过 60 秒且确实没有任何在途订单与对冲仓位时才允许安全重置
            if (!hasOpposingHedge && !position.mainPositionId) {
                const isStaleFlight = position.hedgeOrderInFlightTime && (Date.now() - position.hedgeOrderInFlightTime > 60000);
                if (isStaleFlight) {
                    delete position.hedgeOrderInFlight;
                    delete position.hedgeOrderInFlightTime;
                    delete position.hedgeSignalTriggered;
                    position.isHedged = false;
                }
            }

            // 🔒 [平仓冷却拦截] 30秒内刚平过对冲，坚决不重开
            if (position.lastHedgeClosedAt && (Date.now() - position.lastHedgeClosedAt) < 30000) {
                continue;
            }

            // 🔒 [单主仓单次对冲开仓信号终极锁] 如果在途或已触发对冲信号，坚决不重开
            if (position.hedgeSignalTriggered || position.hedgeOrderInFlight) {
                continue;
            }

            const hedgeSettings = this.settings.hedging;
            if (!hedgeSettings.enabled || this.settings.stopLoss?.staircaseAntiLiqEnabled) {
                continue;
            }

            // 🛡️ [Minimum Position Size Safeguard]
            const mark = (position.markPrice && position.markPrice > 0) ? position.markPrice : (position.entryPrice || 1);
            const entry = (position.entryPrice && position.entryPrice > 0) ? position.entryPrice : mark;
            const positionValue = position.amount * mark;
            const entryValue = position.amount * entry;
            const initialValue = position.initialAmount ? position.initialAmount * entry : 0;
            const effectiveValue = Math.max(entryValue, positionValue, initialValue, (position.cost_usdt || 0));
            const minPositionThreshold = Number(hedgeSettings.minPosition ?? 10);
            if (effectiveValue < minPositionThreshold) {
                continue;
            }

            // Fuse Check (Secondary bypass if needed, but respect user maxHedgeRetries settings)
            const slSettings = this.settings.stopLoss;
            if (this.isOscillationFuseActive() && (position.hedgeRetries || 0) >= slSettings.maxHedgeRetries) {
                continue;
            }

            const pnlPercent = position.unrealizedPnLPercentage;

            // 🔒 [SECURITY_LOCK]: ABSOLUTE LOSS SAFEGUARD
            // We must absolutely block secondary fallback hedging if the position is in profit or breaking even (unrealizedPnLPercentage >= 0).
            // This prevents counter-trend automatic hedging errors on winning trades under any circumstances.
            if (pnlPercent >= 0) {
                continue;
            }

            // 🛡️ [Extreme Price/PnL Anomaly Safeguard]
            if (pnlPercent < -95) {
                console.warn(`[Secondary Hedge Blocked] Anomaly detected for ${position.symbol}: Calculated loss is ${pnlPercent.toFixed(2)}%, which exceeds the -95% safety ceiling. Blocking auto-hedge.`);
                continue;
            }

            let secondaryTriggered = false;
            let secondaryReason = "";

            // A. Check Loss Condition (亏损值触发二次检测 - Bypasses historical extreme to guarantee anti-explosion)
            if (hedgeSettings.triggerLossEnabled !== false && pnlPercent <= -Math.abs(hedgeSettings.triggerLossPercent) + 0.001) {
                secondaryTriggered = true;
                secondaryReason = `[二次防爆检测] 亏损达到 ${hedgeSettings.triggerLossPercent}% 强制触发`;
            }

            // Shared combined loss limit check
            let combinedLossLimitMet = true;
            if (hedgeSettings.combinedLossLimitEnabled && hedgeSettings.combinedLossLimitPercent !== undefined) {
                const combinedLossLimitValue = Number(hedgeSettings.combinedLossLimitPercent);
                if (pnlPercent > -Math.abs(combinedLossLimitValue)) {
                    combinedLossLimitMet = false;
                }
            }

            // B. Trend Firewall (趋势防火墙二次检测)
            if (!secondaryTriggered && combinedLossLimitMet && hedgeSettings.trendHedgeEnabled && position.entryEmas) {
                let firewallPrice = 0;
                const period = hedgeSettings.trendHedgeEmaPeriod || 80;
                switch (period) {
                    case 10: firewallPrice = position.entryEmas.ema10; break;
                    case 20: firewallPrice = position.entryEmas.ema20; break;
                    case 40: firewallPrice = position.entryEmas.ema40; break;
                    case 80: firewallPrice = position.entryEmas.ema80; break;
                    default: firewallPrice = position.entryEmas.ema80;
                }
                if (position.side === PositionSide.LONG) {
                    if (position.markPrice <= firewallPrice) {
                        secondaryTriggered = true;
                        secondaryReason = `[二次防爆检测] 价格跌破 EMA${period} 防火墙 强制触发`;
                    }
                } else {
                    if (position.markPrice >= firewallPrice) {
                        secondaryTriggered = true;
                        secondaryReason = `[二次防爆检测] 价格突破 EMA${period} 防火墙 强制触发`;
                    }
                }
            }

            // C. Break K-Line (破位大K线二次检测)
            if (!secondaryTriggered && combinedLossLimitMet && hedgeSettings.breakKLineEnabled && position.signalCandle) {
                const signalHigh = position.signalCandle.high;
                const signalLow = position.signalCandle.low;
                const ratio = Number(hedgeSettings.breakKLineRatio ?? 20) / 100;
                const triggerDistanceAbsolute = (signalHigh - signalLow) * (1 + ratio);
                if (position.side === PositionSide.LONG) {
                    if (position.markPrice <= signalHigh - triggerDistanceAbsolute) {
                        secondaryTriggered = true;
                        secondaryReason = `[二次防爆检测] 跌破信号K线振幅 ${hedgeSettings.breakKLineRatio}% 强制触发`;
                    }
                } else {
                    if (position.markPrice >= signalLow + triggerDistanceAbsolute) {
                        secondaryTriggered = true;
                        secondaryReason = `[二次防爆检测] 突破信号K线振幅 ${hedgeSettings.breakKLineRatio}% 强制触发`;
                    }
                }
            }

            // D. EMA10破EMA20 (EMA10穿EMA20基准防线二次检测)
            const secondaryEmaCrossPrice = position.ema10Cross20Price || position.entryEmas?.ema20 || position.entryEmas?.ema10 || position.entryPrice;
            if (!secondaryTriggered && hedgeSettings.ema10Cross20BreakEnabled && secondaryEmaCrossPrice && secondaryEmaCrossPrice > 0) {
                const lossLimitPercent = (hedgeSettings.combinedLossLimitPercent !== undefined && !Number.isNaN(hedgeSettings.combinedLossLimitPercent))
                    ? Math.abs(Number(hedgeSettings.combinedLossLimitPercent))
                    : 2.0;
                const isLossLimitMet = position.unrealizedPnLPercentage <= -lossLimitPercent + 0.001;

                if (isLossLimitMet) {
                    if (position.side === PositionSide.LONG) {
                        if (position.markPrice <= secondaryEmaCrossPrice) {
                            secondaryTriggered = true;
                            secondaryReason = `[二次防爆检测] 价格跌破开仓EMA10穿EMA20基准防线(${secondaryEmaCrossPrice.toFixed(4)}) 且亏损超 ${lossLimitPercent}% 强制触发`;
                        }
                    } else {
                        if (position.markPrice >= secondaryEmaCrossPrice) {
                            secondaryTriggered = true;
                            secondaryReason = `[二次防爆检测] 价格突破开仓EMA10穿EMA20基准防线(${secondaryEmaCrossPrice.toFixed(4)}) 且亏损超 ${lossLimitPercent}% 强制触发`;
                        }
                    }
                }
            }

            if (secondaryTriggered) {
                // Respect oscillationCheck and extremePrice to prevent unauthorized re-opening of closed hedges,
                // except for extreme 300-day value trigger where historical extreme is bypassed by design.
                let isWorseThanExtreme = true;
                const isExtremeHedge = secondaryReason.includes('300天极值');
                
                if (!isExtremeHedge && hedgeSettings.oscillationCheck === true && position.extremePrice !== undefined) {
                    if (position.side === PositionSide.LONG) {
                        isWorseThanExtreme = position.markPrice < position.extremePrice;
                    } else {
                        isWorseThanExtreme = position.markPrice > position.extremePrice;
                    }
                }

                if (!isWorseThanExtreme) {
                    console.log(`[Secondary Detection Blocked] 🛡️ ${position.symbol} 二次检测对冲被拦截: 开启了震荡防重开保护，且未突破历史极值价格 ${position.extremePrice}`);
                    secondaryTriggered = false;
                }
            }

            if (secondaryTriggered) {
                const hedgeSide = position.side === PositionSide.LONG ? PositionSide.SHORT : PositionSide.LONG;
                let activeHedgeRatio = hedgeSettings.hedgeRatio;
                if (slSettings.hedgeProfitClear) {
                    activeHedgeRatio = slSettings.hedgeOpenRatio;
                } else if (slSettings.callbackProfitClear) {
                    activeHedgeRatio = slSettings.callbackHedgeRatio;
                }

                const originalQty = position.initialAmount !== undefined ? position.initialAmount : position.amount;
                const initialCostUsdt = originalQty * (position.entryPrice || position.markPrice);
                const hedgeAmount = initialCostUsdt * (activeHedgeRatio / 100);

                console.log(`[Backup Hedge Trigger] ⚡ ${position.symbol} triggers backup secondary hedge: ${secondaryReason}`);
                this.openHedgePosition(position, hedgeSide, hedgeAmount, position.markPrice, secondaryReason);
                actionTaken = true;
            }
        }

        // 3.6 三次多重检测启动防爆对冲 (Tertiary Multi-Check Watchdog Loop)
        // Dedicated scan to guarantee no losing position misses hedge execution while strictly respecting extreme price & cooldown
        for (let i = this.positions.length - 1; i >= 0; i--) {
            const position = this.positions[i];
            if (!position || !position.symbol || position.mainPositionId) continue;
            const symbolKey = normalizeSymbol(position.symbol);

            const hasOpposingHedge = this.positions.some(p => 
                normalizeSymbol(p.symbol) === symbolKey && 
                p.side !== position.side && 
                p.amount > 0
            );
            if (hasOpposingHedge) continue;

            // 🔒 [平仓冷却拦截] 30秒内刚平过对冲，坚决不重开
            if (position.lastHedgeClosedAt && (Date.now() - position.lastHedgeClosedAt) < 30000) {
                continue;
            }

            // 🔒 [单主仓单次对冲开仓信号终极锁] 如果在途或已触发对冲信号，坚决不重开
            if (position.hedgeSignalTriggered || position.hedgeOrderInFlight) {
                continue;
            }

            const hedgeSettings = this.settings.hedging;
            if (!hedgeSettings || !hedgeSettings.enabled || this.settings.stopLoss?.staircaseAntiLiqEnabled) continue;
            if (hedgeSettings.triggerLossEnabled === false) continue;

            const entryValue = position.amount * position.entryPrice;
            const minPositionThreshold = Number(hedgeSettings.minPosition ?? 10);
            if (entryValue < minPositionThreshold) continue;

            const slSettings = this.settings.stopLoss;
            if (this.isOscillationFuseActive() && (position.hedgeRetries || 0) >= (slSettings?.maxHedgeRetries || 3)) {
                continue;
            }

            const pnlPercent = position.unrealizedPnLPercentage;
            const triggerLoss = Number(hedgeSettings.triggerLossPercent ?? 1.0);

            // If loss meets or exceeds the trigger threshold and is within valid bounds
            if (pnlPercent < 0 && pnlPercent >= -95 && pnlPercent <= -Math.abs(triggerLoss) + 0.001) {
                // 🔒 [震荡防重开检查] 必须突破历史极值价格才允许二次对冲
                let isWorseThanExtreme = true;
                if (hedgeSettings.oscillationCheck === true && position.extremePrice !== undefined) {
                    if (position.side === PositionSide.LONG) {
                        isWorseThanExtreme = (position.markPrice || position.entryPrice) < position.extremePrice;
                    } else {
                        isWorseThanExtreme = (position.markPrice || position.entryPrice) > position.extremePrice;
                    }
                }

                if (!isWorseThanExtreme) {
                    continue;
                }

                position.isHedged = false; // Reset flag only after all validation passes
                const hedgeSide = position.side === PositionSide.LONG ? PositionSide.SHORT : PositionSide.LONG;
                let activeHedgeRatio = hedgeSettings.hedgeRatio || 100;
                if (slSettings?.hedgeProfitClear) {
                    activeHedgeRatio = slSettings.hedgeOpenRatio || 100;
                } else if (slSettings?.callbackProfitClear) {
                    activeHedgeRatio = slSettings.callbackHedgeRatio || 100;
                }

                const originalQty = position.initialAmount !== undefined ? position.initialAmount : position.amount;
                const initialCostUsdt = originalQty * (position.entryPrice || position.markPrice);
                const hedgeAmount = initialCostUsdt * (activeHedgeRatio / 100);
                const reason = `[三次多重防爆检测] ${position.symbol} 实际亏损 ${pnlPercent.toFixed(2)}% 已达到防爆阈值 -${triggerLoss}%${position.extremePrice !== undefined ? ' 且突破历史极值' : ''} 立即开仓对冲`;

                console.log(`[Tertiary Hedge Watchdog] ⚡ ${reason}`);
                this.openHedgePosition(position, hedgeSide, hedgeAmount, position.markPrice || position.entryPrice, reason);
                actionTaken = true;
            }
        }

        // 4. Check Rescue Rules
        if (this.settings.stopLoss?.staircaseAntiLiqEnabled) {
            if (!(this.settings.system?.realTrading && !this.initialSyncCompleted)) {
                const activeStaircaseSyms = new Set<string>(
                    this.positions
                        .filter(p => p && p.symbol && Number(p.amount) > 0.0001 && !p.isAmputatedToZero)
                        .map(p => normalizeSymbol(p.symbol))
                );
                this.staircaseSimBridge.reconcileActiveSymbols(activeStaircaseSyms, Boolean(this.settings.system?.realTrading));
            }
            const simSymbols = new Map<string, Position[]>();
            const liveSymbols = new Map<string, Position[]>();
            for (const pos of this.positions) {
                if (!pos || !pos.symbol || Number(pos.amount) <= 0 || pos.isBeingClosed || pos.isClosing) {
                    continue;
                }
                const symKey = normalizeSymbol(pos.symbol);
                if (this.shouldDispatchExchangeOrder(pos)) {
                    const liveList = liveSymbols.get(symKey) || [];
                    liveList.push(pos);
                    liveSymbols.set(symKey, liveList);
                    continue;
                }
                const list = simSymbols.get(symKey) || [];
                list.push(pos);
                simSymbols.set(symKey, list);
            }

            const nowMs = Date.now();
            const maxRounds = Math.max(1, Math.floor(Number(this.settings.stopLoss.staircaseMaxRounds ?? 3) || 3));

            // A) 模拟盘阶梯闭环
            for (const [symKey, sameSymPositions] of simSymbols.entries()) {
                // 若同币种中混有实盘分发仓位则跳过，防止误操作
                if (liveSymbols.has(symKey) || sameSymPositions.some(p => this.shouldDispatchExchangeOrder(p))) {
                    continue;
                }
                const primary = sameSymPositions.find(p => !p.mainPositionId) || sameSymPositions[0];
                const hasPrice = this.symbolsWithFreshPrice.has(symKey) || (primary.markPrice > 0 && primary.entryPrice > 0);
                if (!hasPrice) continue;

                const markPrice = Number(primary.markPrice || resolvePrice(symKey, this.realPrices) || primary.entryPrice || 0);
                const slotAmountU = Number(primary.cost_usdt) > 0
                    ? Number(primary.cost_usdt)
                    : Number(primary.initialAmountUsdt) > 0
                        ? Number(primary.initialAmountUsdt)
                        : Number(primary.amount || 0) * Number(primary.entryPrice || markPrice || 0);

                const slCfg = this.settings.stopLoss;
                const profitBufferPct = Number(slCfg.staircaseProfitBufferPct);
                const twoLegProfitBufferPct = Number(slCfg.staircaseTwoLegProfitBufferPct);
                const twoLegTier3RemainPct = Number(slCfg.staircaseTwoLegTier3RemainPct);
                const hedgeProfitTargetPct = Number(slCfg.staircaseHedgeProfitTargetPct);
                const hedgeDrawdownPct = Number(slCfg.staircaseHedgeDrawdownPct);
                const ampMinPct = Number(slCfg.staircaseAmpMinPct);
                const ampMaxPct = Number(slCfg.staircaseAmpMaxPct);
                const fourTierCfg = normalizeFourTierVolatilityConfig(slCfg.staircaseFourTierConfig);

                const res = this.staircaseSimBridge.stepSymbol({
                    symbol: symKey,
                    sameSymbolPositions: sameSymPositions,
                    markPrice,
                    maxRounds,
                    slotTotalAmountU: slotAmountU,
                    fourTierVolatilityConfig: fourTierCfg,
                    sevenNodeConfig: {
                        profitBufferRatio:
                            Number.isFinite(profitBufferPct) && profitBufferPct >= 0 ? profitBufferPct / 100 : 0.05,
                        twoLegProfitBufferRatio:
                            Number.isFinite(twoLegProfitBufferPct) && twoLegProfitBufferPct >= 0 ? twoLegProfitBufferPct / 100 : 0.01,
                        twoLegTier3RemainProfitRatio:
                            Number.isFinite(twoLegTier3RemainPct) && twoLegTier3RemainPct >= 0 ? twoLegTier3RemainPct / 100 : 0.005,
                        hedgeProfitTargetRatio:
                            Number.isFinite(hedgeProfitTargetPct) && hedgeProfitTargetPct >= 0 ? hedgeProfitTargetPct / 100 : 0.06,
                        hedgeDrawdownRatioForFullClear:
                            Number.isFinite(hedgeDrawdownPct) && hedgeDrawdownPct >= 0 ? hedgeDrawdownPct / 100 : 0.02,
                        maxCutHedgeSteps: 4,
                        disableLegB: Boolean(slCfg.staircaseDisableLegB),
                    },
                    amplitudeRange: {
                        minPct: Number.isFinite(ampMinPct) && ampMinPct > 0 ? ampMinPct : 1.5,
                        maxPct: Number.isFinite(ampMaxPct) && ampMaxPct > 0 ? ampMaxPct : 3.0,
                    },
                    enabled: true,
                    now: nowMs,
                    actions: {
                        openHedge: (mainPos, hedgeSide, amountU, execPrice, reason) => {
                            const existingHedge = this.positions.find(
                                p => normalizeSymbol(p.symbol) === symKey && p.side === hedgeSide && p.amount > 0 && !p.isBeingClosed
                            );
                            if (existingHedge && execPrice > 0 && amountU > 0) {
                                const now = Date.now();
                                const addQty = amountU / execPrice;
                                const oldQty = Number(existingHedge.amount || 0);
                                const prevEntryPrice = Number(existingHedge.entryPrice || 0);
                                const newQty = oldQty + addQty;
                                const roundedAddU = Math.round(amountU * 100) / 100;
                                existingHedge.entryPrice = newQty > 0
                                    ? (oldQty * prevEntryPrice + addQty * execPrice) / newQty
                                    : execPrice;
                                existingHedge.amount = newQty;
                                existingHedge.cost_usdt = Math.round(((Number(existingHedge.cost_usdt) || oldQty * prevEntryPrice) + amountU) * 100) / 100;
                                existingHedge.markPrice = execPrice;
                                existingHedge.triggerReason = reason;
                                mainPos.isHedged = true;

                                this.tradeLogs.unshift({
                                    symbol: existingHedge.symbol,
                                    entry_id: `${existingHedge.entryId}_refill_${now}_${Math.random().toString(36).slice(2, 6)}`,
                                    parent_entry_id: existingHedge.entryId,
                                    main_entry_id: mainPos.entryId,
                                    status: 'OPEN',
                                    log_role: 'PROCESS_REFILL',
                                    is_hedge: true,
                                    entry_timestamp: now,
                                    direction: existingHedge.side,
                                    cost_usdt: roundedAddU,
                                    entry_price: execPrice,
                                    current_amount: addQty,
                                    correlationId: existingHedge.correlationId || mainPos.correlationId,
                                    timeframe: (existingHedge as any).signalTf || mainPos.signalTf || '5m',
                                    exit_reason: reason || `防爆对冲加仓 (${roundedAddU.toFixed(2)} U)`,
                                    events: [{
                                        timestamp: now,
                                        action: '防爆对冲补仓',
                                        price: execPrice,
                                        amount: addQty,
                                        reason: reason || `防爆对冲加仓 ${roundedAddU.toFixed(2)} U`
                                    }]
                                });
                                const hedgeOpenLog = this.findPrimaryOpenTradeLog(existingHedge.entryId, symKey, hedgeSide);
                                if (hedgeOpenLog) {
                                    hedgeOpenLog.current_amount = newQty;
                                    hedgeOpenLog.entry_price = existingHedge.entryPrice;
                                    hedgeOpenLog.cost_usdt = existingHedge.cost_usdt;
                                }

                                this.addTradeEvent(existingHedge, '补仓加码', execPrice, addQty, reason);
                                this.syncPositionsToStorage(false);
                                this.emitUpdate(true);
                                return true;
                            }
                            this.openHedgePosition(mainPos, hedgeSide, amountU, execPrice, reason);
                            return this.positions.some(
                                p => normalizeSymbol(p.symbol) === symKey && p.side === hedgeSide && p.amount > 0 && !p.isBeingClosed
                            );
                        },
                        closeHedge: (hedgePos, reason) => {
                            this.closeHedgeOnly(hedgePos.entryId, hedgePos.unrealizedPnL || 0, reason);
                            return !this.positions.some(p => p.entryId === hedgePos.entryId && p.amount > 0 && !p.isBeingClosed);
                        },
                        closeMain: (mainPos, reason) => {
                            this.closePosition(mainPos.symbol, mainPos.side, reason, mainPos.entryId);
                            return !this.positions.some(p => p.entryId === mainPos.entryId && p.amount > 0 && !p.isBeingClosed);
                        },
                        closePair: (mainPos, hedgePos, reason) => {
                            this.closePair(mainPos.entryId, hedgePos.entryId, reason);
                            const mainAlive = this.positions.some(p => p.entryId === mainPos.entryId && p.amount > 0 && !p.isBeingClosed);
                            const hedgeAlive = this.positions.some(p => p.entryId === hedgePos.entryId && p.amount > 0 && !p.isBeingClosed);
                            return !mainAlive && !hedgeAlive;
                        },
                        addMainLeg: (mainPos, addAmountU, execPrice, reason) => {
                            const addQty = execPrice > 0 ? addAmountU / execPrice : 0;
                            if (!(addQty > 0)) return null;
                            const beforeQty = Number(mainPos.amount || 0);
                            this.refill(mainPos, reason, addQty);
                            const afterPos = this.positions.find(p => p.entryId === mainPos.entryId);
                            const afterQty = Number(afterPos?.amount || 0);
                            const deltaQty = afterQty - beforeQty;
                            if (deltaQty > 0) {
                                return {
                                    filledQty: deltaQty,
                                    avgPrice: execPrice,
                                    filledAmountU: Math.round(deltaQty * execPrice * 100) / 100,
                                };
                            }
                            return null;
                        },
                        trimMain: (mainPos, closeQty, execPrice, reason) => {
                            return this.trimMainPositionQuantity(mainPos, closeQty, execPrice, reason);
                        },
                        cutMainA: (mainPos, cutAmountU, execPrice, reason) => {
                            return this.cutMainAForSevenNode(mainPos, cutAmountU, execPrice, reason);
                        },
                        openOrAddSubLedgerB: (sym, side, addAmountU, execPrice, reason) => {
                            return this.openOrAddLegBForSevenNode(
                                sym,
                                side,
                                addAmountU,
                                execPrice,
                                reason,
                                primary.leverage || 20,
                                (primary.exchange || 'BINANCE') as 'BINANCE' | 'OKX'
                            );
                        },
                        mergeBIntoMainA: (sym, side, mainPos, legBPos, restoreToAmountU, promoteBToA, execPrice, reason) => {
                            return this.mergeOrRestoreLegAForSevenNode(
                                sym,
                                side,
                                mainPos,
                                legBPos,
                                restoreToAmountU,
                                promoteBToA,
                                execPrice,
                                reason
                            );
                        },
                        fullClearAndReopenA: (sym, side, reopenAmountU, execPrice, reason) => {
                            return this.fullClearAndReopenAForSevenNode(
                                sym,
                                side,
                                reopenAmountU,
                                execPrice,
                                reason,
                                primary.leverage || 20,
                                (primary.exchange || 'BINANCE') as 'BINANCE' | 'OKX'
                            );
                        },
                        reverseOpenMain: (sym, side, amountU, execPrice, reason) => {
                            if (!(amountU > 0) || !(execPrice > 0)) return null;
                            this.openPosition(
                                sym,
                                side,
                                amountU,
                                execPrice,
                                undefined,
                                undefined,
                                undefined,
                                {
                                    isReopened: true,
                                    leverage: primary.leverage || 20,
                                    exchange: primary.exchange || 'BINANCE',
                                    triggerReason: reason,
                                }
                            );
                            const opened = this.positions.find(
                                p => normalizeSymbol(p.symbol) === sym && p.side === side && p.amount > 0 && !p.isBeingClosed
                            );
                            if (opened) {
                                return {
                                    filledQty: Number(opened.amount || 0),
                                    avgPrice: Number(opened.entryPrice || execPrice),
                                    filledAmountU: Math.round(Number(opened.amount || 0) * Number(opened.entryPrice || execPrice) * 100) / 100,
                                };
                            }
                            return null;
                        },
                        getLivePositions: () => this.positions,
                        onLog: (level, message) => {
                            this.addLog(level, message);
                        },
                    },
                });

                if (res?.actionTaken) {
                    actionTaken = true;
                }
            }

            // B) 实盘 7 节点异步闭环（通过前端授权密钥通道 /api/binance/order & /api/okx/order 执行，带单币在途互斥锁）
            if (this.onRealStaircaseOrder && liveSymbols.size > 0) {
                const slCfg = this.settings.stopLoss;
                const profitBufferPct = Number(slCfg.staircaseProfitBufferPct);
                const twoLegProfitBufferPct = Number(slCfg.staircaseTwoLegProfitBufferPct);
                const twoLegTier3RemainPct = Number(slCfg.staircaseTwoLegTier3RemainPct);
                const hedgeProfitTargetPct = Number(slCfg.staircaseHedgeProfitTargetPct);
                const hedgeDrawdownPct = Number(slCfg.staircaseHedgeDrawdownPct);
                const ampMinPct = Number(slCfg.staircaseAmpMinPct);
                const ampMaxPct = Number(slCfg.staircaseAmpMaxPct);
                const fourTierCfg = normalizeFourTierVolatilityConfig(slCfg.staircaseFourTierConfig);

                for (const [symKey, sameSymPositions] of liveSymbols.entries()) {
                    const primary = sameSymPositions.find(p => !p.mainPositionId) || sameSymPositions[0];
                    const hasPrice = this.symbolsWithFreshPrice.has(symKey) || (primary.markPrice > 0 && primary.entryPrice > 0);
                    if (!hasPrice) continue;

                    // 实盘优先采用币安 Mark Price（!markPrice@arr@1s），回退到持仓标记价/Last Price
                    const markPrice = Number(
                        resolvePrice(symKey, this.realMarkPrices) ||
                        primary.markPrice ||
                        resolvePrice(symKey, this.realPrices) ||
                        primary.entryPrice ||
                        0
                    );
                    if (!(markPrice > 0)) continue;

                    const slotAmountU = Number(primary.cost_usdt) > 0
                        ? Number(primary.cost_usdt)
                        : Number(primary.initialAmountUsdt) > 0
                            ? Number(primary.initialAmountUsdt)
                            : Number(primary.amount || 0) * Number(primary.entryPrice || markPrice || 0);
                    const exchange: 'BINANCE' | 'OKX' = primary.exchange === 'OKX' ? 'OKX' : 'BINANCE';
                    const leverage = Math.max(1, Math.floor(Number(primary.leverage || 20) || 20));
                    const symFundingRate = this.realFundingRates[symKey];

                    void this.staircaseSimBridge.stepLiveSymbol({
                        symbol: symKey,
                        sameSymbolPositions: sameSymPositions,
                        markPrice,
                        exchange,
                        leverage,
                        maxRounds,
                        slotTotalAmountU: slotAmountU,
                        fourTierVolatilityConfig: fourTierCfg,
                        sevenNodeConfig: {
                            profitBufferRatio:
                                Number.isFinite(profitBufferPct) && profitBufferPct >= 0 ? profitBufferPct / 100 : 0.05,
                            twoLegProfitBufferRatio:
                                Number.isFinite(twoLegProfitBufferPct) && twoLegProfitBufferPct >= 0 ? twoLegProfitBufferPct / 100 : 0.01,
                            twoLegTier3RemainProfitRatio:
                                Number.isFinite(twoLegTier3RemainPct) && twoLegTier3RemainPct >= 0 ? twoLegTier3RemainPct / 100 : 0.005,
                            hedgeProfitTargetRatio:
                                Number.isFinite(hedgeProfitTargetPct) && hedgeProfitTargetPct >= 0 ? hedgeProfitTargetPct / 100 : 0.06,
                            hedgeDrawdownRatioForFullClear:
                                Number.isFinite(hedgeDrawdownPct) && hedgeDrawdownPct >= 0 ? hedgeDrawdownPct / 100 : 0.02,
                            maxCutHedgeSteps: 4,
                            disableLegB: Boolean(slCfg.staircaseDisableLegB),
                            estimatedRoundTripFeeRate: 0.001,
                            estimatedFundingRate: Number.isFinite(symFundingRate) ? symFundingRate : undefined,
                        },
                        amplitudeRange: {
                            minPct: Number.isFinite(ampMinPct) && ampMinPct > 0 ? ampMinPct : 1.5,
                            maxPct: Number.isFinite(ampMaxPct) && ampMaxPct > 0 ? ampMaxPct : 3.0,
                        },
                        spikeDebounceTicks: 2,
                        enabled: true,
                        now: nowMs,
                        executeOrder: this.onRealStaircaseOrder,
                        onLog: (level, message) => {
                            this.addLog(level, message);
                        },
                        onLiveTradeLog: (evt) => {
                            this.recordLiveStaircaseTradeLog(evt);
                        },
                        onStateSynced: (sym, st) => {
                            this.onStaircaseStateSynced?.(sym, st);
                        },
                        onLegClosed: (closedSym, closedSide) => {
                            this.removePositionLocally(closedSym, closedSide);
                        },
                        onPositionReopened: (payload) => {
                            const normReSym = normalizeSymbol(payload.symbol);
                            const tsNow = Date.now();
                            // 清除该币种旧双边仓位并写入短保护期，防止异步 triggerApiSync 滞后时旧持仓/对冲覆盖新原A
                            const opposite = payload.side === PositionSide.LONG ? PositionSide.SHORT : PositionSide.LONG;
                            this.recentlyClosedKeys.set(`${normReSym}_${opposite}`, tsNow);
                            this.saveRecentlyClosedKeys();
                            const remainingOthers = this.positions.filter(p => normalizeSymbol(p.symbol) !== normReSym);
                            const reopenedPos: Position = {
                                id: `${normReSym}_${payload.side}_${payload.entryId}`,
                                entryId: payload.entryId,
                                symbol: normReSym,
                                side: payload.side,
                                amount: payload.qty,
                                entryPrice: payload.entryPrice,
                                markPrice: payload.entryPrice,
                                cost_usdt: payload.amountU,
                                initialAmountUsdt: payload.amountU,
                                initialAmount: payload.qty,
                                leverage: payload.leverage,
                                unrealizedPnL: 0,
                                unrealizedPnLPercentage: 0,
                                liquidationPrice: 0,
                                entryTime: tsNow,
                                isReopened: true,
                                isHedged: false,
                                exchange,
                                triggerReason: '阶梯防爆9.6%后全平重建原A',
                            };
                            this.positions = [...remainingOthers, reopenedPos];
                            this.syncPositionsToStorage(false);
                            this.emitUpdate(true);
                        },
                    }).catch((err: unknown) => {
                        this.addLog('WARNING', `[阶梯防爆实盘异常] ${symKey}: ${err instanceof Error ? err.message : String(err)}`);
                    });
                }
            }

            return actionTaken;
        }

        for (let i = this.positions.length - 1; i >= 0; i--) {
            const position = this.positions[i];
            if (!position || !position.symbol) {
                continue;
            }
            const symbolKey = normalizeSymbol(position.symbol);

            // CRITICAL: Skip rescue if no fresh price yet
            const hasPrice = this.symbolsWithFreshPrice.has(symbolKey) || (position.markPrice > 0 && position.entryPrice > 0);
            if (!hasPrice) {
                continue;
            }

            const triggered = checkRescueRules(
                position,
                this.positions,
                this.settings,
                (mainId, hedgeId, reason) => {
                    this.closePair(mainId, hedgeId, reason);
                    actionTaken = true;
                },
                (pos, ratio, reason) => {
                    this.amputate(pos, ratio, reason);
                    actionTaken = true;
                },
                (pos, reason, customQty) => {
                    this.refill(pos, reason, customQty);
                    actionTaken = true;
                },
                (hedgeId, profit, reason) => {
                    this.closeHedgeOnly(hedgeId, profit, reason);
                    actionTaken = true;
                },
                (pos, reason) => {
                    // Note: Reopen rule now triggers exclusively on "断臂求生盈利清仓" inside closePair.
                    // This old callback is ignored to prevent reopening on amputation cuts.
                },
                (type, message) => {
                    this.addLog(type as any, message);
                }
            );
        }

        return actionTaken;
    }

    public batchCloseAllPositions(reason: string | boolean = 'Manual Batch Close') {
        const isSilent = reason === true;
        const reasonStr = isSilent ? 'Hard Reset Clear' : (reason as string);
        const totalPnL = this.positions.reduce((sum, p) => sum + p.unrealizedPnL, 0);
        const now = Date.now();

        // Create trade logs for all positions and register graveyard keys
        this.positions.forEach(p => {
            if (!isSilent) {
                this.recordTradeLog(p, reasonStr);
            }
            const cleanSym = normalizeSymbol(p.symbol);
            this.recentlyClosedKeys.set(`${cleanSym}_${p.side}`, now);
            this.recentlyClosedKeys.set(cleanSym, now);
            // Add to cooldown to prevent immediate re-open if scanner finds same signal
            this.cooldowns[`${p.symbol}_${p.side}`] = now + 120000;
        });
        
        this.saveRecentlyClosedKeys();
        this.saveCooldowns();
        this.positions = [];
        this.staircaseSimBridge.reconcileActiveSymbols(new Set<string>(), Boolean(this.settings.system?.realTrading));

        // 🔒 强制清理 localStorage 与后端磁盘 /data/positions.json 中的所有持仓缓存
        this.syncPositionsToStorage(true);

        this.addLog('WARNING', `全部平仓: ${reasonStr}${!isSilent ? ` (总盈亏: ${totalPnL.toFixed(2)})` : ''}`);
        this.emitUpdate(true);
    }

    private updateAccountStats() {
        // Placeholder
        const totalUnrealizedPnL = this.positions.reduce((acc, p) => acc + p.unrealizedPnL, 0);
        this.account.totalBalance = this.account.marginBalance + totalUnrealizedPnL;
    }

    public emitUpdate(forceInstant: boolean = false) {
        if (forceInstant) {
            if (this.updateTimer) {
                clearTimeout(this.updateTimer);
                this.updateTimer = null;
            }
            this.pendingUpdate = false;
        }

        if (this.pendingUpdate) return;
        
        const now = Date.now();
        const throttleMs = 300; // UI 刷新节流：300ms (防止多持仓密集 re-render 打爆主线程)
        
        const doUpdate = () => {
            this.pendingUpdate = false;
            this.lastEmitTime = Date.now();
            
            const posList = this.getPositions();

            // ⚡ 全局 O(1) 持仓 Set 实时同步，供 List 1 / List 2 / List 3 秒级检索
            try {
                const activeSet = new Set<string>();
                for (let i = 0; i < posList.length; i++) {
                    const p = posList[i];
                    if (p && p.symbol) {
                        activeSet.add(normalizeSymbol(p.symbol));
                    }
                }
                (window as any).ACTIVE_POSITIONS_SET = activeSet;
            } catch (_) {}

            if (this.updateCallback) {
                // 限制发送到 UI 的日志数量，减少序列化压力
                const limitedTradeLogs = this.tradeLogs.slice(0, 2000);
                const limitedLogs = this.logs.slice(0, 500);

                this.updateCallback(
                    { ...this.account },
                    posList,
                    limitedLogs,
                    null,
                    limitedTradeLogs,
                    [ ...this.systemEvents ],
                    null,
                    null
                );
            }
        };

        if (forceInstant) {
            doUpdate();
            return;
        }

        if (now - this.lastEmitTime > throttleMs) {
            this.pendingUpdate = true;
            // 使用 microtask 确保在当前逻辑执行完后立即更新
            Promise.resolve().then(doUpdate);
        } else {
            if (this.updateTimer) return;
            this.pendingUpdate = true;
            this.updateTimer = setTimeout(() => {
                this.updateTimer = null;
                doUpdate();
            }, throttleMs - (now - this.lastEmitTime));
        }
    }

    public tick(enableStrategies: boolean = true) {
      const now = Date.now();
      let stateChanged = false;
      if (this.positions.length > 0 || enableStrategies) {
          recordFlightActionThrottled('RISK_RECONCILE_START', {
              source: 'marketSimulator:tick',
              positionCount: this.positions.length,
              enableStrategies
          }, 30000);
      }

      // --- 0. SYSTEM HEARTBEAT LOG ---
      if (now - this.lastHeartbeatTime > 60000) {
          this.lastHeartbeatTime = now;
          if (this.positions.length > 0 || enableStrategies) {
              const activeCount = this.positions.length;
              this.addLog('INFO', `🟢 系统心跳: 引擎运行正常 | 监控: ${activeCount} | 延迟: <100ms`);
              stateChanged = true;
          }
      }

      // --- 0.1 EMA CACHE UPDATE (1s pure local refresh + immediate for new positions) ---
      const isAtrEmaEnabled = !!(this.settings.profit?.enabled && this.settings.profit.oEnabledMap?.['ATR'] && this.settings.profit.atr?.emaEnabled);
      const hasMissingEma = isAtrEmaEnabled && this.positions.some(p => p && p.amount > 0.0001 && !p.isHedged && !p.mainPositionId && !p.currentEmaValue);
      if (hasMissingEma || (now - this.lastEmaCheckTime >= 1000)) { 
          this.lastEmaCheckTime = now;
          this.updateEmaCache();
      }

      // --- 0.2 INDICATOR UPDATE (4s anti-glitch local cadence + immediate for new positions) ---
      const isAiEnabled = !!(this.settings.profit?.enabled && this.settings.profit.oEnabledMap?.['AI']);
      const hasMissingIndicators = isAiEnabled && this.positions.some(p => p && p.amount > 0.0001 && !p.currentIndicators);
      if (hasMissingIndicators || (now - this.lastIndicatorCheckTime >= 4000)) {
          this.lastIndicatorCheckTime = now;
          this.updateIndicators();
      }

      // --- STRATEGY ADVISOR LOOP ---
      if (this.settings.stopLoss.advisor?.enabled && (now - this.lastAdvisorTime > 15000)) {
          this.lastAdvisorTime = now;
          this.runStrategyAnalysis(); 
      }

      // 1. Update Prices & PnL
      let foundPricesCount = 0;
      this.positions.forEach(p => {
          // Robust Price Fallback: Real > Mark > Entry
          const normalizedSymbol = normalizeSymbol(p.symbol);
          let wsPrice = this.realPrices[normalizedSymbol];
          
          const isMajorCoinVal = isMajorCoin(normalizedSymbol);

          if (!wsPrice) {
              // Only try 1000x fallback for non-major coins to prevent accidental magnitude errors for things like XMR/BTC
              if (!isMajorCoinVal) {
                  if (normalizedSymbol.startsWith('1000')) {
                     const base = normalizedSymbol.replace(/^1000/, '');
                     if (this.realPrices[base]) wsPrice = this.realPrices[base] * 1000;
                  } else {
                     const scaled = '1000' + normalizedSymbol;
                     if (this.realPrices[scaled]) wsPrice = this.realPrices[scaled] / 1000;
                  }
              }
          }

          if (wsPrice && p.entryPrice > 0) {
              const ratio = wsPrice / p.entryPrice;
              // If it's a major coin, we usually don't scale. 
              // HOWEVER, if the ratio is EXACTLY ~1000 or ~0.001, it's almost certainly a decimal error from a bad data source.
              // We should fix it anyway if it leads to insane PNL (>500% or <-90%).
              const isInsane = ratio > 500 || ratio < 0.002;
              
              if (isInsane) {
                  if (!isMajorCoinVal) {
                      if (ratio > 500) wsPrice = wsPrice / 1000;
                      else if (ratio < 0.002) wsPrice = wsPrice * 1000;
                  } else {
                      // For major coins, only scale if it's a blatant mistake (ratio ~1000)
                      // This prevents "2000U loss" on XMR if a bad price of 0.16 comes in while entry was 160.
                      if (ratio > 500 || ratio < 0.002) {
                           const corrected = ratio > 500 ? wsPrice / 1000 : wsPrice * 1000;
                           const correctedRatio = corrected / p.entryPrice;
                           // If correction brings us back to reasonable territory (within 20% of entry), apply it.
                           if (correctedRatio > 0.5 && correctedRatio < 2.0) {
                                wsPrice = corrected;
                                if (now - ((p as any)._lastScaleLog || 0) > 60000) {
                                    console.warn(`[Simulator] Forced magnitude correction for major coin ${p.symbol}: ${p.markPrice} -> ${wsPrice} (Entry: ${p.entryPrice})`);
                                    (p as any)._lastScaleLog = now;
                                }
                           }
                      }
                  }
              }
          }
          
          if (wsPrice) {
            foundPricesCount++;
            p.markPrice = wsPrice;
          } else {
             // Diagnostic for missing prices
             if (now - ((p as any)._lastLookupLog || 0) > 30000) {
                 const availableCount = Object.keys(this.realPrices).length;
                 const sampleSymbols = Object.keys(this.realPrices).slice(0, 5).join(', ');
                 console.warn(`[Simulator] Missing price for ${normalizedSymbol}. Found ${availableCount} other symbols. (Samples: ${sampleSymbols})`);
                 (p as any)._lastLookupLog = now;
             }
          }

          const currentPrice = wsPrice || p.markPrice || p.entryPrice;

          // Check if price valid to prevent NaN/Crash
          if (currentPrice > 0) { 
              this.symbolsWithFreshPrice.add(normalizedSymbol);
              const priceChanged = Math.abs(p.markPrice - currentPrice) > 0.000000000001;
              const isInitial = p.unrealizedPnL === 0;

              p.markPrice = currentPrice;

              // 1. Calculate Price Difference based on Direction
              const priceDiff = p.side === PositionSide.LONG
                  ? currentPrice - p.entryPrice
                  : p.entryPrice - currentPrice;

              // 2. Calculate PnL Value (USDT)
              // Ensure amount is valid
              if (isNaN(p.amount)) {
                  const fallbackAmount = 100 / (p.entryPrice || 60000); // 100U fallback if quantity is lost
                  p.amount = fallbackAmount;
              }
              
              p.unrealizedPnL = priceDiff * p.amount;

              // 3. Calculate PnL Percentage (Raw Price Change % ONLY, NO LEVERAGE)
              if (p.entryPrice > 0) {
                  const rawPct = (priceDiff / p.entryPrice) * 100;
                  p.unrealizedPnLPercentage = isFinite(rawPct) ? rawPct : 0;
                  
                  // CRITICAL: Diagnostic for extreme PNL
                  if (Math.abs(p.unrealizedPnLPercentage) > 500 || (p.symbol === 'AERGO' && Math.abs(p.unrealizedPnLPercentage) > 20)) {
                    if (now - ((p as any)._lastExtremePnlLog || 0) > 10000) {
                       console.error(`[Simulator] Extreme PNL Alert: ${p.symbol} ${p.side} | PNL: ${p.unrealizedPnLPercentage.toFixed(2)}% | Mark: ${p.markPrice} | Entry: ${p.entryPrice}`);
                       (p as any)._lastExtremePnlLog = now;
                    }
                  }
              } else {
                  p.unrealizedPnLPercentage = 0;
              }

              // Diagnostic: If price is significantly different from entry but PnL is still 0
              if (Math.abs(priceDiff) > 0.000001 && Math.abs(p.unrealizedPnL) < 0.000001) {
                  if (now - (p as any)._lastDiagLog > 30000) {
                      this.addLog('WARNING', `⚠️ 盈亏计算异常: ${p.symbol} 价格波动 ${priceDiff.toFixed(4)}, 但盈亏为0 (数量: ${p.amount})`);
                      (p as any)._lastDiagLog = now;
                  }
              }

              // Update Max PnL for trailing
              if (p.unrealizedPnLPercentage > 0) {
                  if (p.maxPnLPercent === undefined || p.unrealizedPnLPercentage > p.maxPnLPercent) {
                      p.maxPnLPercent = p.unrealizedPnLPercentage;
                  }
              }

              // 🔒 K-line Ground Truth: 依次从 1m, 5m, 15m K 线同步校准历史真实极值，节流至每3秒最多巡检一次，杜绝每100ms密集数组过滤与Max运算
              if (p.entryPrice > 0 && (now - ((p as any)._lastKlinePeakCheck || 0) > 3000)) {
                  (p as any)._lastKlinePeakCheck = now;
                  const relevantTime = Math.max(p.entryTime || 0, p.lastRefillTime || 0, p.lastDcaAt || 0);
                  const tfs = ['1m', '5m', '15m'];
                  for (const tf of tfs) {
                      const klines = klineMultiTfStore.getKlinesSync(p.symbol, tf);
                      if (klines && klines.length > 0) {
                          // 🔒【开仓后真实极值过滤】：仅包含在持仓发生 (relevantTime) 之后开盘的 K 线，杜绝开仓前历史影线/高点污染最高收益
                          const candlesSinceEntry = klines.filter(k => k.time >= relevantTime);
                          if (candlesSinceEntry.length > 0) {
                              if (p.side === PositionSide.LONG) {
                                  const peakHigh = Math.max(...candlesSinceEntry.map(k => k.high));
                                  if (peakHigh > 0) {
                                      const klineMaxPnl = ((peakHigh - p.entryPrice) / p.entryPrice) * 100;
                                      if (klineMaxPnl > (p.maxPnLPercent || 0)) {
                                          p.maxPnLPercent = klineMaxPnl;
                                      }
                                  }
                              } else if (p.side === PositionSide.SHORT) {
                                  const lowestLow = Math.min(...candlesSinceEntry.map(k => k.low));
                                  if (lowestLow > 0) {
                                      const klineMaxPnl = ((p.entryPrice - lowestLow) / p.entryPrice) * 100;
                                      if (klineMaxPnl > (p.maxPnLPercent || 0)) {
                                          p.maxPnLPercent = klineMaxPnl;
                                      }
                                  }
                              }
                              break;
                          }
                      }
                  }
              }

              // Always consider state changed if we have any active positions being calculated
              stateChanged = true;
          } else {
              // Price is 0 or invalid
              if (now - (p as any)._lastPriceErrLog > 30000) {
                  this.addLog('DANGER', `❌ 错误: 无法获取 ${p.symbol} 的有效价格`);
                  (p as any)._lastPriceErrLog = now;
              }
          }
      });

      // 1.5 Check Pending Auto Opens (Rule A)
      if (this.checkPendingAutoOpens()) {
          stateChanged = true;
      }

      // 1.6 Orphan Hedge Guard Check (每5秒巡检孤儿对冲单)
      if (now - this.lastOrphanCheckTime > 5000) {
          this.lastOrphanCheckTime = now;
          this.checkOrphanHedges();
      }

      // 2. Check Strategies
      // Always check strategies if there are active positions (to ensure Hedge Guardian works)
      // We run strategy checks in both simulated and real-trading modes. In real trading mode,
      // the triggered strategies will execute real orders on Binance via the registered callbacks.
      if (enableStrategies || this.positions.length > 0) {
          if (this.checkStrategies()) {
              stateChanged = true;
          }
      }

      // 3. Update Account & Emit
      if (stateChanged) {
          this.updateAccountStats();
          this.emitUpdate();
      }
  }

    private hasWeightedPriceHistory(pos: Position, refilledParentIds: Set<string>): boolean {
        const entryId = String(pos.entryId || '');
        if (entryId.startsWith('HEDGE_') || Boolean(pos.mainPositionId)) return true;
        if (entryId.startsWith(SEVEN_NODE_LEG_B_PREFIX) || String(pos.triggerReason || '').includes(SEVEN_NODE_LEG_B_TAG)) return true;
        if ((pos.dcaCount || 0) > 0 || (pos.dcaRecords && pos.dcaRecords.length > 0) || (pos.refillCount || 0) > 0) return true;
        if (entryId && refilledParentIds.has(entryId)) return true;
        return false;
    }

    public verifyPositions(tradeLogs: TradeLog[]) {
        if (!this.positions || this.positions.length === 0 || !Array.isArray(tradeLogs) || tradeLogs.length === 0) {
            return;
        }
        recordFlightActionThrottled('RISK_RECONCILE_START', {
            source: 'marketSimulator:verifyPositions',
            positionCount: this.positions.length,
            tradeLogCount: tradeLogs.length
        }, 30000);

        const logMap = new Map<string, TradeLog>();
        const refilledParentIds = new Set<string>();
        for (let i = 0; i < tradeLogs.length; i++) {
            const log = tradeLogs[i];
            if (log && log.entry_id && !logMap.has(log.entry_id)) {
                logMap.set(log.entry_id, log);
            }
            if (log && log.log_role === 'PROCESS_REFILL' && log.parent_entry_id) {
                refilledParentIds.add(String(log.parent_entry_id));
            }
        }

        let updatedAny = false;
        const nextPositions = this.positions.map(pos => {
            // 跳过发生过加权合并/补仓的对冲仓与阶梯仓位，严禁旧首单日志反向覆盖实时加权均价
            if (this.hasWeightedPriceHistory(pos, refilledParentIds)) {
                return pos;
            }
            const log = logMap.get(pos.entryId);
            if (log && Math.abs(log.entry_price - pos.entryPrice) > 0.000001) {
                const oldPrice = pos.entryPrice;
                updatedAny = true;
                this.addLog('SUCCESS', `价格手动/自动修正: ${pos.symbol} (${pos.side}) 开仓价格已从 ${oldPrice.toFixed(4)} 修正为 ${log.entry_price.toFixed(4)} (基于原始交易记录)`);
                return { ...pos, entryPrice: log.entry_price };
            }
            return pos;
        });

        if (updatedAny) {
            this.positions = nextPositions;
            this.emitUpdate(true);
        }
    }

    public updateRealBalance(balance: number) {
        this.account.marginBalance = balance;
        this.account.binanceRealBalance = balance;
    }

    public verifyPosition(pos: Position, tradeLogs: TradeLog[]) {
        const refilledParentIds = new Set<string>();
        for (let i = 0; i < tradeLogs.length; i++) {
            const l = tradeLogs[i];
            if (l && l.log_role === 'PROCESS_REFILL' && l.parent_entry_id) {
                refilledParentIds.add(String(l.parent_entry_id));
            }
        }
        if (this.hasWeightedPriceHistory(pos, refilledParentIds)) {
            console.log(`[Price Verification] Skip weighted-average position ${pos.symbol} (${pos.entryId}) to preserve live avg entry price ${pos.entryPrice}`);
            return;
        }
        const log = tradeLogs.find(l => l.entry_id === pos.entryId);
        if (log) {
            console.log(`[Price Verification] Symbol: ${pos.symbol}, PosEntry: ${pos.entryPrice}, LogEntry: ${log.entry_price}, entryId: ${pos.entryId}, LogEntryId: ${log.entry_id}`);
            if (Math.abs(log.entry_price - pos.entryPrice) > 0.000001) { // Use a small epsilon for float comparison
                const oldPrice = pos.entryPrice;
                
                // Replace the position object with a new reference
                const newPos = { ...pos, entryPrice: log.entry_price };
                console.log(`[Price Verification] Updating ${pos.symbol} price to ${log.entry_price}`);
                this.positions = this.positions.map(p => p.entryId === pos.entryId ? newPos : p);
                console.log(`[Price Verification] New positions length: ${this.positions.length}, Found: ${this.positions.some(p => p.entryId === pos.entryId && p.entryPrice === log.entry_price)}`);
                
                this.addLog('SUCCESS', `价格手动/自动修正: ${pos.symbol} (${pos.side}) 开仓价格已从 ${oldPrice.toFixed(4)} 修正为 ${log.entry_price.toFixed(4)} (基于原始交易记录)`);
                this.emitUpdate(true);
            } else {
                console.log(`[Price Verification] Prices match for ${pos.symbol}`);
            }
        } else {
            console.warn(`[Price Verification] No trade log found for position entryId: ${pos.entryId}. Available log ids: ${tradeLogs.map(l => l.entry_id).slice(0, 5).join(', ')}...`);
        }
    }

    private lastOrphanCheckTime: number = 0;
    public checkOrphanHedges() {
        const symbolMap = new Map<string, Position[]>();
        for (const p of this.positions) {
            if (p.amount <= 0.00001) continue;
            const sym = normalizeSymbol(p.symbol);
            if (!symbolMap.has(sym)) symbolMap.set(sym, []);
            symbolMap.get(sym)!.push(p);
        }

        for (const [sym, list] of symbolMap.entries()) {
            if (list.length === 1) {
                const p = list[0];
                const isHedge = p.entryId?.startsWith('HEDGE_') || (p as any).is_hedge === true || !!p.mainPositionId;
                if (isHedge) {
                    p.isOrphanHedge = true;
                    if (!(p as any)._orphanReported) {
                        (p as any)._orphanReported = true;
                        this.addLog('WARNING', `⚠️ [孤儿对冲单安全警报] 检测到 ${sym} (${p.side}) 存在单边孤儿对冲仓位 (原主仓已平仓)。请注意风控管理！`);
                    }
                } else {
                    p.isOrphanHedge = false;
                }
            } else {
                list.forEach(p => { p.isOrphanHedge = false; });
            }
        }
    }
}
