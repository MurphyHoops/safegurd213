import { AppSettings } from '../types';
import { DEFAULT_FOUR_TIER_VOLATILITY_CONFIG } from '../services/staircaseHedge/fourTierVolatility';

export const DEFAULT_SETTINGS: AppSettings = {
    profit: {
        enabled: true,
        profitMode: 'SMART',
        oEnabledMap: {
            SMART: true
        },
        conventional: { 
            minPosition: 0, 
            profitPercent: 5, 
            callbackPercent: 1, 
            closePercent: 100, 
            trailingEnabled: false, 
            trailingTriggerProfit: 1, 
            trailingRemainingProfit: 2,
            trailingTiers: [
                { threshold: 6, floor: 2 },
                { threshold: 12, floor: 4 },
                { threshold: 24, floor: 8 },
                { threshold: 48, floor: 16 }
            ],
            variableTrailingTiers: [
                { minProfit: 1, maxProfit: 10, retentionPercent: 30 },
                { minProfit: 10, maxProfit: 30, retentionPercent: 33 },
                { minProfit: 30, maxProfit: 50, retentionPercent: 35 },
                { minProfit: 50, maxProfit: 70, retentionPercent: 40 },
                { minProfit: 70, maxProfit: 100, retentionPercent: 45 },
                { minProfit: 100, maxProfit: 150, retentionPercent: 50 },
                { minProfit: 150, maxProfit: 250, retentionPercent: 55 },
                { minProfit: 250, maxProfit: 400, retentionPercent: 60 },
                { minProfit: 400, maxProfit: 600, retentionPercent: 65 },
                { minProfit: 600, maxProfit: 900, retentionPercent: 70 },
                { minProfit: 900, maxProfit: 3000, retentionPercent: 75 }
            ]
        },
        atr: { 
            multiplier: 3.0, 
            volatilityPercent: 1.0,
            chandelierEnabled: true,
            emaEnabled: false,
            emaPeriod: 80,
            emaTimeframe: 'AUTO'
        },
        smart: { 
            enabled: true,
            minPosition: 0,
            activationProfit: 5, 
            conventionalEnabled: true, 
            decayEnabled: true,
            tiers: [
                { threshold: 2, callback: 0.5, expiry: 5 },
                { threshold: 5, callback: 1, expiry: 10 },
                { threshold: 10, callback: 2, expiry: 20 },
                { threshold: 20, callback: 4, expiry: 40 },
                { threshold: 40, callback: 8, expiry: 60 }
            ]
        },
        ai: { sensitivity: 5, aggressiveness: 5, minPosition: 0, activationProfit: 5 },
        global: { 
            profitPercent: 0, 
            lossPercent: 0, 
            profitAmount: 0, 
            lossAmount: 0,
            conventionalEnabled: false,
            tiers: [
                { threshold: 2, callback: 0.5, expiry: 5 },
                { threshold: 5, callback: 1, expiry: 10 },
                { threshold: 10, callback: 2, expiry: 20 },
                { threshold: 20, callback: 4, expiry: 40 },
                { threshold: 40, callback: 8, expiry: 60 }
            ]
        },
        stopLoss: { enabled: false, minPosition: 0, lossPercent: 5, closePercent: 100 }
    },
    hedging: {
        enabled: true,
        triggerLossPercent: 1,
        triggerLossEnabled: true,
        hedgeRatio: 100,
        minPosition: 10,
        safeClearEnabled: false,
        safeClearProfit: 10,
        safeClearLoss: 10,
        oscillationCheck: false,
        oscillationTimeWindow: 60,
        boxThreshold: 1,
        touchCount: 3,
        trendHedgeEnabled: false,
        trendHedgeEmaPeriod: 80,
        breakKLineEnabled: false,
        breakKLineRatio: 20,
        ema10Cross20BreakEnabled: false
    },
    stopLoss: {
        hedgeProfitClear: false,
        hedgeOpenRatio: 150,
        hedgeCoverPercent: 10,
        hedgeProfitClearStopLoss: 2,
        callbackProfitClear: true,
        callbackHedgeRatio: 150,
        callbackCoverPercent: 10,
        callbackTargetProfit: 10,
        callbackRate: 2,
        callbackStopLoss: 2,
        staircaseAntiLiqEnabled: false,
        staircaseMaxRounds: 3,
        staircaseProfitBufferPct: 5,
        staircaseHedgeProfitTargetPct: 6,
        staircaseHedgeDrawdownPct: 2,
        staircaseAmpMinPct: 1.5,
        staircaseAmpMaxPct: 3.0,
        staircaseNodeTriggerStartPct: 2,
        staircaseFourTierConfig: DEFAULT_FOUR_TIER_VOLATILITY_CONFIG,
        staircaseDisableLegB: false,
        staircaseTwoLegProfitBufferPct: 1,
        staircaseTwoLegTier3RemainPct: 0.5,
        amputationEnabled: false,
        amputationTriggerProfit: 2,
        amputationRatio: 50,
        amputationVictoryBuffer: 10,
        amputationBreathingSpace: 1,
        amputationReopenEnabled: false,
        amputationHedgeOnlyExit: false,
        amputationRefillTarget: 'SELF_OR_OPPOSITE',
        fuseEnabled: false,
        maxHedgeRetries: 3,
        fuseActionMode: 'MANUAL',
        fuseAlertEnabled: true,
        fuseFailStopPercent: 30,
        advisor: { enabled: true, autoSwitch: false, minConfidence: 70 }
    },
    martingale: {
        enabled: false,
        triggerMode: 'LOSS_PCT',
        triggerLossPercent: 2.0,
        emaPeriod: 30,
        callbackPercent: 0.3,
        baseRef: 'INITIAL_QTY',
        ratioPercent: 100,
        maxCount: 2,
        maxTotalUsdt: 500,
        cooldownSeconds: 30,
        hedgeSafeDistancePercent: 1.0,
        circuitBreakerVolPercent: 3.0,
        breakevenTakeProfitPercent: 0.5,
        dynamicHedgeShiftEnabled: true
    },
    system: { binanceApiKey: '', binanceApiSecret: '', directMode: true, realTrading: false, symbolBlacklist: ['XMR', 'LIT'], voiceBroadcast: true, enableAutoTransfer: false, autoTransferThreshold: 1000, autoTransferAmount: 200, autoSyncEnabled: true, autoSyncIntervalMinutes: 60, syncHistoryLookbackHours: 1, activeExchange: 'BINANCE', okxApiKey: '', okxApiSecret: '', okxPassphrase: '', okxSimulated: false },
    scanner: {
        minVolume: 1, 
        maxVolume: 0,
        minChange: 1,
        minGainChange: 1,
        minLossChange: 1,
        source: 'BOTH',
        timeBasis: '24H',
        limit: 520,   
        customSymbols: '',
        useCustomOnly: false,
        batchSize: 40,
        scanInterval: 10
    },
    trendHunter: { enabled: false }
};
