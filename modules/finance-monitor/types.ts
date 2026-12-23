
import { AccountData, Position, AppSettings, TradeLog } from '../../types';

export interface FinanceMonitorProps {
    account: AccountData;
    positions: Position[];
    tradeLogs?: TradeLog[];
    realPrices: Record<string, number>;
    isSimulating: boolean;
    onToggleSimulation: () => void;
    onBatchClose: () => void;
    onOpenTradeModal: () => void;
    onResetBalance?: (amount: number) => void;
    networkStatus: 'healthy' | 'delayed' | 'disconnected';
    isOnline: boolean;
    settings: AppSettings;
    onOpenScanner?: () => void;
    onUpdateSettings?: (section: keyof AppSettings, key: string, value: any) => void;
}
