export type RunMode = 'SIMULATION' | 'LIVE';

export type ExitStrategyMode = 'PROFIT_SCOUT_LOSS_RESCUE' | 'SYNC_SCOUT_EXIT' | 'RESCUE_TAKEOVER_ONLY';

export interface ScoutAccount {
    id: string;
    name: string;
    apiKey: string;
    secretKey: string;
    enabled: boolean;
    nominalValueUsdt: number; // 默认 100
    maxSlippage: number; // 默认 1.5%
    onlyFollowFirst: boolean; // 默认 true
    exitStrategy: ExitStrategyMode; // 默认 'PROFIT_SCOUT_LOSS_RESCUE'
    rescueLossPercent: number; // 默认 -8.0%
    wsStatus: 'CONNECTED' | 'DISCONNECTED' | 'RECONNECTING' | 'OFF';
}

export interface VirtualPositionSlot {
    id: string;
    scoutId: string;
    scoutName: string;
    symbol: string;
    side: 'LONG' | 'SHORT';
    entryPrice: number;
    exactQty: number;
    notionalUsdt: number;
    markPrice: number;
    pnl: number;
    pnlPercent: number;
    controlOwner: 'SCOUT_CONTROL' | 'RESCUE_TAKEOVER';
    status: 'ACTIVE' | 'CLOSED' | 'CLOSED_EXTERNALLY';
    createdAt: number;
}

export interface CopySignalConfig {
    mode: RunMode;
    maxMarginPercent: number; // 默认 30%
    maxMarginUsdt: number; // 默认 2000 USDT
    maxRescueSlots: number; // 默认 3
    hardStopLossPercent: number; // 默认 -12%
    min24hVolume: number; // 默认 2000万 USDT
    blacklistSymbols: string[]; // 自定义黑名单
}

export interface CopySignalLog {
    id: string;
    timestamp: number;
    scoutName: string;
    symbol: string;
    action: string;
    scoutPrice: number;
    mainPrice: number;
    slippage: number;
    result: 'SUCCESS' | 'BLOCKED' | 'FAILED' | 'BASELINE_IGNORED';
    reason: string;
}
