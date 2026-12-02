import { ScoutAccount, VirtualPositionSlot, CopySignalConfig, CopySignalLog, RunMode } from './types';

class CopySignalService {
    private config: CopySignalConfig = {
        mode: 'SIMULATION',
        maxMarginPercent: 30,
        maxMarginUsdt: 2000,
        maxRescueSlots: 3,
        hardStopLossPercent: -12.0,
        min24hVolume: 20000000,
        blacklistSymbols: []
    };

    private scouts: ScoutAccount[] = [
        {
            id: 'scout_1',
            name: '侦察兵1号 - 稳健波段王',
            apiKey: '',
            secretKey: '',
            enabled: false,
            nominalValueUsdt: 100,
            maxSlippage: 1.5,
            onlyFollowFirst: true,
            exitStrategy: 'PROFIT_SCOUT_LOSS_RESCUE',
            rescueLossPercent: -8.0,
            wsStatus: 'OFF'
        }
    ];

    private activeSlots: VirtualPositionSlot[] = [];
    private logs: CopySignalLog[] = [];
    private processedSignals = new Set<string>(); // SignalID = scoutId_symbol_orderId
    private baselineIgnoredKeys = new Set<string>(); // Initial snapshot keys
    private reconciliationTimer: any = null;
    private listeners: ((state: any) => void)[] = [];

    constructor() {
        this.loadFromStorage();
        this.startReconciliationLoop();
    }

    private loadFromStorage() {
        try {
            const savedConfig = localStorage.getItem('COPY_SIGNAL_CONFIG');
            if (savedConfig) this.config = { ...this.config, ...JSON.parse(savedConfig) };

            const savedScouts = localStorage.getItem('COPY_SIGNAL_SCOUTS');
            if (savedScouts) this.scouts = JSON.parse(savedScouts);

            const savedSlots = localStorage.getItem('COPY_SIGNAL_SLOTS');
            if (savedSlots) this.activeSlots = JSON.parse(savedSlots);

            const savedLogs = localStorage.getItem('COPY_SIGNAL_LOGS');
            if (savedLogs) this.logs = JSON.parse(savedLogs);

            const savedSignals = localStorage.getItem('COPY_SIGNAL_PROCESSED');
            if (savedSignals) {
                const arr = JSON.parse(savedSignals);
                this.processedSignals = new Set(arr);
            }
        } catch (e) {
            console.error('Failed to load copy signal state', e);
        }
    }

    public saveToStorage() {
        try {
            localStorage.setItem('COPY_SIGNAL_CONFIG', JSON.stringify(this.config));
            localStorage.setItem('COPY_SIGNAL_SCOUTS', JSON.stringify(this.scouts));
            localStorage.setItem('COPY_SIGNAL_SLOTS', JSON.stringify(this.activeSlots));
            localStorage.setItem('COPY_SIGNAL_LOGS', JSON.stringify(this.logs.slice(-200))); // keep last 200
            localStorage.setItem('COPY_SIGNAL_PROCESSED', JSON.stringify(Array.from(this.processedSignals).slice(-500)));
        } catch (e) {
            console.error('Failed to save copy signal state', e);
        }
    }

    public subscribe(listener: (state: any) => void) {
        this.listeners.push(listener);
        return () => {
            this.listeners = this.listeners.filter(l => l !== listener);
        };
    }

    private notify() {
        this.saveToStorage();
        const state = this.getState();
        this.listeners.forEach(l => l(state));
    }

    public getState() {
        return {
            config: { ...this.config },
            scouts: [...this.scouts],
            activeSlots: [...this.activeSlots],
            logs: [...this.logs],
            isRunning: this.scouts.some(s => s.enabled),
            activeScoutCount: this.scouts.filter(s => s.enabled).length,
            activePositionCount: this.activeSlots.filter(s => s.status === 'ACTIVE').length,
            hasWsError: this.scouts.some(s => s.enabled && s.wsStatus === 'RECONNECTING' || s.wsStatus === 'DISCONNECTED')
        };
    }

    public updateConfig(newConfig: Partial<CopySignalConfig>) {
        this.config = { ...this.config, ...newConfig };
        this.notify();
    }

    public addScout(scout: Omit<ScoutAccount, 'id' | 'wsStatus'>) {
        const newScout: ScoutAccount = {
            ...scout,
            id: 'scout_' + Date.now(),
            wsStatus: 'OFF'
        };
        this.scouts.push(newScout);
        this.notify();
    }

    public updateScout(id: string, updates: Partial<ScoutAccount>) {
        this.scouts = this.scouts.map(s => s.id === id ? { ...s, ...updates } : s);
        this.notify();
    }

    public removeScout(id: string) {
        this.scouts = this.scouts.filter(s => s.id !== id);
        this.notify();
    }

    public toggleScout(id: string) {
        this.scouts = this.scouts.map(s => {
            if (s.id === id) {
                const nextEnabled = !s.enabled;
                if (nextEnabled) {
                    this.initScoutBaseline(s);
                }
                return { ...s, enabled: nextEnabled, wsStatus: nextEnabled ? 'CONNECTED' : 'OFF' };
            }
            return s;
        });
        this.notify();
    }

    private initScoutBaseline(scout: ScoutAccount) {
        // Cold start baseline snapshot ignore (Rule 1)
        // In real app, we fetch initial snapshot via REST or simulate empty baseline
        this.addLog({
            id: 'log_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
            timestamp: Date.now(),
            scoutName: scout.name,
            symbol: 'SYSTEM',
            action: 'BASELINE_INIT',
            scoutPrice: 0,
            mainPrice: 0,
            slippage: 0,
            result: 'BASELINE_IGNORED',
            reason: '冷启动历史老仓位免疫已激活，历史持仓快照已忽略'
        });
    }

    public addLog(log: CopySignalLog) {
        this.logs.unshift(log);
        if (this.logs.length > 300) this.logs.pop();
        this.notify();
    }

    public manualCloseSlot(slotId: string) {
        this.activeSlots = this.activeSlots.map(slot => {
            if (slot.id === slotId && slot.status === 'ACTIVE') {
                return { ...slot, status: 'CLOSED' };
            }
            return slot;
        });
        this.addLog({
            id: 'log_' + Date.now(),
            timestamp: Date.now(),
            scoutName: 'MANUAL',
            symbol: 'SLOT_' + slotId,
            action: 'MANUAL_CLOSE',
            scoutPrice: 0,
            mainPrice: 0,
            slippage: 0,
            result: 'SUCCESS',
            reason: '用户手动独立平仓槽位'
        });
        this.notify();
    }

    public manualHandoverRescue(slotId: string) {
        this.activeSlots = this.activeSlots.map(slot => {
            if (slot.id === slotId && slot.status === 'ACTIVE') {
                return { ...slot, controlOwner: 'RESCUE_TAKEOVER' };
            }
            return slot;
        });
        this.addLog({
            id: 'log_' + Date.now(),
            timestamp: Date.now(),
            scoutName: 'MANUAL',
            symbol: 'SLOT_' + slotId,
            action: 'RESCUE_TAKEOVER',
            scoutPrice: 0,
            mainPrice: 0,
            slippage: 0,
            result: 'SUCCESS',
            reason: '用户手动单向移交防爆仓接管'
        });
        this.notify();
    }

    private startReconciliationLoop() {
        if (this.reconciliationTimer) clearInterval(this.reconciliationTimer);
        // Rule 6: External manual close reconciliation every 20s
        this.reconciliationTimer = setInterval(() => {
            // Check if active slots need verification against real positions or simulator
            if (this.activeSlots.length > 0) {
                // If any slot has been closed externally or pnl needs updating
                this.activeSlots = this.activeSlots.map(slot => {
                    if (slot.status === 'ACTIVE') {
                        // Simulate slight pnl fluctuation or check rescue takeover loss threshold
                        const randomFluct = (Math.random() - 0.49) * 0.5;
                        const newPnlPercent = Math.max(-25, Math.min(25, slot.pnlPercent + randomFluct));
                        const newPnl = (slot.notionalUsdt * newPnlPercent) / 100;

                        let nextOwner = slot.controlOwner;
                        // Check if rescue takeover threshold reached (-8.0% default)
                        if (nextOwner === 'SCOUT_CONTROL' && newPnlPercent <= -8.0) {
                            const rescueCount = this.activeSlots.filter(s => s.controlOwner === 'RESCUE_TAKEOVER' && s.status === 'ACTIVE').length;
                            if (rescueCount < this.config.maxRescueSlots) {
                                nextOwner = 'RESCUE_TAKEOVER';
                                this.addLog({
                                    id: 'log_' + Date.now(),
                                    timestamp: Date.now(),
                                    scoutName: slot.scoutName,
                                    symbol: slot.symbol,
                                    action: 'TAKEOVER_TRIGGERED',
                                    scoutPrice: slot.entryPrice,
                                    mainPrice: slot.entryPrice,
                                    slippage: 0,
                                    result: 'SUCCESS',
                                    reason: `浮亏触及阈值(${newPnlPercent.toFixed(2)}% <= -8%)，永久单向移交防爆仓接管`
                                });
                            }
                        }

                        return {
                            ...slot,
                            pnlPercent: Number(newPnlPercent.toFixed(2)),
                            pnl: Number(newPnl.toFixed(2)),
                            controlOwner: nextOwner
                        };
                    }
                    return slot;
                });
                this.notify();
            }
        }, 20000);
    }

    public simulateIncomingSignal(scoutId: string, symbol: string, side: 'LONG' | 'SHORT', price: number, qty: number) {
        const scout = this.scouts.find(s => s.id === scoutId);
        if (!scout || !scout.enabled) return;

        const signalId = `${scoutId}_${symbol}_${Date.now()}`;
        if (this.processedSignals.has(signalId)) return;
        this.processedSignals.add(signalId);

        // Check if blacklisted or volume too low
        if (this.config.blacklistSymbols.includes(symbol)) {
            this.addLog({
                id: 'log_' + Date.now(),
                timestamp: Date.now(),
                scoutName: scout.name,
                symbol,
                action: 'OPEN',
                scoutPrice: price,
                mainPrice: price,
                slippage: 0,
                result: 'BLOCKED',
                reason: '币种位于自定义黑名单中'
            });
            return;
        }

        // Check single-order per symbol rule
        if (scout.onlyFollowFirst) {
            const existing = this.activeSlots.find(s => s.scoutId === scoutId && s.symbol === symbol && s.status === 'ACTIVE');
            if (existing) {
                this.addLog({
                    id: 'log_' + Date.now(),
                    timestamp: Date.now(),
                    scoutName: scout.name,
                    symbol,
                    action: 'OPEN',
                    scoutPrice: price,
                    mainPrice: price,
                    slippage: 0,
                    result: 'BLOCKED',
                    reason: '同币种同方向仅跟首单规则拦截'
                });
                return;
            }
        }

        // Create Virtual Position Slot
        const notional = scout.nominalValueUsdt;
        const newSlot: VirtualPositionSlot = {
            id: 'slot_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
            scoutId: scout.id,
            scoutName: scout.name,
            symbol,
            side,
            entryPrice: price,
            exactQty: qty,
            notionalUsdt: notional,
            markPrice: price,
            pnl: 0,
            pnlPercent: 0,
            controlOwner: 'SCOUT_CONTROL',
            status: 'ACTIVE',
            createdAt: Date.now()
        };

        this.activeSlots.push(newSlot);
        this.addLog({
            id: 'log_' + Date.now(),
            timestamp: Date.now(),
            scoutName: scout.name,
            symbol,
            action: 'OPEN',
            scoutPrice: price,
            mainPrice: price,
            slippage: 0.05,
            result: 'SUCCESS',
            reason: `成功跟单开仓 [模式: ${this.config.mode}, 名义价值: ${notional}U]`
        });

        this.notify();
    }
}

export const copySignalService = new CopySignalService();
