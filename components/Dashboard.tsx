
import React from 'react';
import { AccountData, Position, TradeLog, AppSettings, PositionSide } from '../types';
import type { HedgeCycleState } from '../services/staircaseHedge/strategyEngine';
import { FinanceMonitorModule } from '../modules/finance-monitor';
import { PositionsListModule } from '../modules/positions-list';
import { MainStreamStatusBanner } from './MainStreamStatusBanner';

interface Props {
    account: AccountData;
    positions: Position[];
    tradeLogs: TradeLog[];
    staircaseStates?: Record<string, HedgeCycleState>;
    realPrices: Record<string, number>;
    onRowLongPress: () => void;
    onShowHistory: (symbol: string) => void;
    hasHistory: () => boolean;
    onClearPositions: () => void;
    onClosePosition: (symbol: string, side: PositionSide) => void;
    onDeletePosition: (symbol: string, side: PositionSide) => void;
    onBatchClose: () => void;
    onClearRecords: () => void;
    onUpdateCustomSettings?: (symbol: string, customSettings?: any) => void;
    onResetBalance: (amount: number) => void;
    onOpenChart: (symbol: string, entryPrice?: number, entryTime?: number, timeframe?: string) => void;
    onVerifyPosition: (position: Position | string) => void;
    onManualHedge?: (position: Position) => void;
    onManualAmputate?: (position: Position) => void;
    onManualRefill?: (position: Position, refillOptionsOrUsdt?: { customQty?: number; tier?: 1 | 2 | 3 } | number) => void;
    onManualClosePair?: (position: Position) => void;
    onAddPosition?: (symbol: string, side: PositionSide, amountUsdt: number, customPrice: number) => void;
    onUpdateSettings?: (section: keyof AppSettings, key: string, value: any) => void;
    onOpenLogs: () => void;
    onOpenTradeModal: () => void;
    isSimulating: boolean;
    onToggleSimulation: () => void;
    onShowSymbolTradeLogs: (symbol: string) => void;
    globalAutoReopen: boolean;
    onToggleLoop: () => void;
    onOpenScanner: () => void;
    settings: AppSettings;
    networkStatus: 'healthy' | 'delayed' | 'disconnected';
    isOnline: boolean;
    manuallyClosedSymbols?: Set<string>;
}

const Dashboard: React.FC<Props> = ({
    account,
    positions,
    tradeLogs,
    staircaseStates,
    realPrices,
    isSimulating,
    onToggleSimulation,
    onBatchClose,
    onClearRecords,
    onResetBalance,
    onOpenTradeModal,
    onClosePosition,
    onShowHistory,
    onOpenChart,
    onVerifyPosition,
    onManualHedge,
    onManualAmputate,
    onManualRefill,
    onManualClosePair,
    onAddPosition,
    settings,
    onOpenScanner,
    onRowLongPress,
    networkStatus,
    isOnline,
    onUpdateCustomSettings,
    onUpdateSettings,
    manuallyClosedSymbols = new Set<string>()
}) => {
    const safePositions = Array.isArray(positions) ? positions : [];
    const safeTradeLogs = Array.isArray(tradeLogs) ? tradeLogs : [];
    const safeRealPrices = realPrices && typeof realPrices === 'object' ? realPrices : {};
    const safeWalletBalance = typeof account?.marginBalance === 'number' && Number.isFinite(account.marginBalance) ? account.marginBalance : 0;
    const safeManuallyClosed = manuallyClosedSymbols instanceof Set ? manuallyClosedSymbols : new Set<string>();
    
    return (
        <div className="flex flex-col h-full gap-2">
            {/* MODULE A: FINANCE MONITOR (Stats & Global Actions) */}
            <FinanceMonitorModule 
                account={account}
                positions={safePositions}
                tradeLogs={safeTradeLogs}
                realPrices={safeRealPrices}
                isSimulating={isSimulating}
                onToggleSimulation={onToggleSimulation}
                onBatchClose={onBatchClose}
                onOpenTradeModal={onOpenTradeModal}
                onResetBalance={onResetBalance}
                networkStatus={networkStatus}
                isOnline={isOnline}
                settings={settings}
                onOpenScanner={onOpenScanner}
                onUpdateSettings={onUpdateSettings}
            />

            <MainStreamStatusBanner settings={settings} />

            {/* MODULE B: POSITIONS LIST (Active Trades) */}
            <PositionsListModule 
                positions={safePositions}
                realPrices={safeRealPrices}
                walletBalance={safeWalletBalance}
                settings={settings}
                staircaseStates={staircaseStates}
                onRowLongPress={onRowLongPress}
                onShowHistory={onShowHistory}
                onClosePosition={onClosePosition}
                onOpenChart={onOpenChart}
                onVerifyPosition={onVerifyPosition}
                onManualHedge={onManualHedge}
                onManualAmputate={onManualAmputate}
                onManualRefill={onManualRefill}
                onManualClosePair={onManualClosePair}
                onAddPosition={onAddPosition}
                onOpenScanner={onOpenScanner}
                onOpenTradeModal={onOpenTradeModal}
                onBatchClose={onBatchClose}
                onClearRecords={onClearRecords}
                onUpdateCustomSettings={onUpdateCustomSettings}
                onUpdateSettings={onUpdateSettings}
                networkStatus={networkStatus}
                isOnline={isOnline}
                manuallyClosedSymbols={safeManuallyClosed}
            />
        </div>
    );
};

export default Dashboard;
