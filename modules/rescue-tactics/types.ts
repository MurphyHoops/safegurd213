
import { StopLossSettings } from '../../types';
import type { DirectionState } from '../../services/staircaseHedge/strategyEngine';

export interface RescueTacticsProps {
    settings: StopLossSettings;
    onChange: (key: string, value: any) => void;
    toggleFeature: (feature: keyof StopLossSettings) => void;
    onShowStrategyInfo: () => void;
    slotTotalAmountU?: number;
    hasLiveSlotTotal?: boolean;
    detectedDirection?: DirectionState;
}
