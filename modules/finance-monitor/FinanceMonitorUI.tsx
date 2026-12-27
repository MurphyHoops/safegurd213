
import React from 'react';
import { FinanceMonitorProps } from './types';
import { FinanceStatsPanel } from './components/FinanceStatsPanel';
import { GlobalActionsPanel } from './components/GlobalActionsPanel';
import { useFinanceMonitorLogic } from './useFinanceMonitorLogic';

export const FinanceMonitorModule: React.FC<FinanceMonitorProps> = ({ 
    account, positions, tradeLogs, realPrices, isSimulating, 
    onToggleSimulation, onBatchClose, onOpenTradeModal, onResetBalance, networkStatus, isOnline,
    settings, onOpenScanner, onUpdateSettings
}) => {
    const {
        totalPnL,
        walletBalance,
        totalPnLPercentage,
        totalPositionValue,
        longValue,
        shortValue,
        availableMarginWithLeverage,
        calculatedMarginRatio,
        totalHedgeSLAmount
    } = useFinanceMonitorLogic(account, positions, realPrices);

    return (
        <div className="grid grid-cols-1 md:grid-cols-5 gap-2 shrink-0 min-h-[74px] h-[76px]">
            <div className="md:col-span-3 h-full">
                <FinanceStatsPanel 
                    account={account}
                    availableMarginWithLeverage={availableMarginWithLeverage}
                    walletBalance={walletBalance}
                    calculatedMarginRatio={calculatedMarginRatio}
                    totalPnL={totalPnL}
                    totalPnLPercentage={totalPnLPercentage}
                    totalPositionValue={totalPositionValue}
                    longValue={longValue}
                    shortValue={shortValue}
                    totalHedgeSLAmount={totalHedgeSLAmount}
                    onResetBalance={onResetBalance}
                    settings={settings}
                />
            </div>
            <div className="md:col-span-2 h-full">
                <GlobalActionsPanel 
                    networkStatus={networkStatus || 'unknown'}
                    isOnline={isOnline}
                    realPricesCount={realPrices && typeof realPrices === 'object' ? Object.keys(realPrices).length : 0}
                    isSimulating={isSimulating}
                    onToggleSimulation={onToggleSimulation}
                    settings={settings}
                    onOpenScanner={onOpenScanner}
                    onUpdateSettings={onUpdateSettings}
                    positions={positions}
                    tradeLogs={tradeLogs}
                    realPrices={realPrices}
                />
            </div>
        </div>
    );
};
