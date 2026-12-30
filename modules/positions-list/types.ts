
import { Position, PositionSide, AppSettings } from '../../types';
import type { HedgeCycleState } from '../../services/staircaseHedge/strategyEngine';

export interface PositionsListProps {
    positions: Position[];
    realPrices: Record<string, number>;
    walletBalance: number;
    settings: AppSettings;
    staircaseStates?: Record<string, HedgeCycleState>;
    onRowLongPress: () => void;
    onShowHistory: (symbol: string) => void;
    onClosePosition: (symbol: string, side: PositionSide) => void;
    onOpenChart: (symbol: string, entryPrice?: number, entryTime?: number, timeframe?: string, side?: PositionSide | string, source?: string, signalCandle?: any) => void;
    onOpenScanner: () => void;
    onOpenTradeModal: () => void;
    onBatchClose: () => void;
    onClearRecords: () => void;
    onUpdateCustomSettings?: (symbol: string, customSettings?: any) => void;
    onVerifyPosition: (position: Position | string) => void;
    onManualHedge?: (position: Position) => void;
    onManualAmputate?: (position: Position) => void;
    onManualRefill?: (position: Position, refillOptionsOrUsdt?: { customQty?: number; tier?: 1 | 2 | 3 } | number) => void;
    onManualClosePair?: (position: Position) => void;
    onAddPosition?: (symbol: string, side: PositionSide, amountUsdt: number, customPrice: number) => void;
    onUpdateSettings?: (section: keyof AppSettings, key: string, value: any) => void;
    networkStatus: 'healthy' | 'delayed' | 'disconnected';
    isOnline: boolean;
    manuallyClosedSymbols: Set<string>;
}
