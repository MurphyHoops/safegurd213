
/**
 * [REAL-TIME MODE CODE LOCK - LIST 2 (GRAND CROSSING)]
 * CRITICAL: The core rules, logic, and configuration for List 2 (Grand Crossing)
 * are now STRICTLY LOCKED and MUST NOT be modified under any circumstances.
 * Secondary and double-verification filters are fully completed and locked.
 */

import { calculateEMA } from '../indicators';
import { List2Config, List2GroupedResult, ScanConfig, TriggerSourceType } from '../../components/Scanner/scannerTypes';
import {
    evaluateStrictRules,
    formatStrictBlockReason,
    getEffectiveAmplitudeRange,
    getEffectiveMinTurnoverU,
    normalizeStrictRulesConfig,
} from './list2_strict_rules';
import { evaluateAntAccumulation } from './list2_ant';
import { validateCandleCrossEma4Alignment, validateFinalSignalCandleAlignment } from './list2_signal_validation';
import {
    mergeTriggerSources,
    normalizeTriggerSources,
    resolveEma10x30Enabled,
    resolveSingleK4EmaEnabled,
    resolveTriggerSourcesFromGroupedResult,
} from '../triggerSourceUtils';

/**
 * 🔒 [收盘确立时刻计算]：计算已收盘信号K线的真实收盘时间（而非开盘时间），
 * 确保在K线收盘确立信号的瞬间进入列表时，信号发生时间与进入列表时间精准对齐。
 */
export function getCandleCloseTime(targetIdx: number, timestamps: number[], tf?: string): number {
    if (!timestamps || timestamps.length === 0 || targetIdx < 0) return Date.now();
    // 🔒 确立信号K线起始时间戳，确保在全系统各列表及K线图弹窗中100%严丝合缝对齐到该K线（杜绝后移一根）
    return timestamps[targetIdx] || Date.now();
}

export interface List2KlineExtras {
    quoteVolumes?: number[];
    takerBuyBaseVolumes?: number[];
    takerBuyQuoteVolumes?: number[];
}

export function analyzeList2Crossing(
    symbol: string,
    tf: string,
    closes: number[],
    highs: number[],
    lows: number[],
    opens: number[],
    volumes: number[],
    timestamps: number[],
    config: List2Config,
    maxNewLag: number = 1, // Added for backtest catchup
    scanConfig?: Partial<ScanConfig> | null,
    klineExtras?: List2KlineExtras
): List2GroupedResult[] {
    
    const idx = closes.length - 1;
    const normalizedStrictRules = normalizeStrictRulesConfig(config, scanConfig);
    const volMultiplier = normalizedStrictRules.volumeMultiplier;
    const effectiveAmpRange = getEffectiveAmplitudeRange(normalizedStrictRules, tf);
    const squeezeThreshold = effectiveAmpRange.min;
    const maxAmplitude = effectiveAmpRange.max;
    const minBodyRatio = normalizedStrictRules.minBodyPct;
    const strictVolWindow = normalizedStrictRules.lookbackBars;
    const strictMinQuoteVolume = getEffectiveMinTurnoverU(normalizedStrictRules, tf);
    const enableConsecutiveVolRise = normalizedStrictRules.dragonHeadEnabled;
    const consecutiveVolBars = normalizedStrictRules.consecutiveVolBars;
    const checkEma80Conflict = !!config.checkEma80Conflict;
    const enableFlatFilter = !!config.enableFlatFilter;
    const flatLookback = config.flatLookback !== undefined ? config.flatLookback : 50;
    const flatThreshold = config.flatThreshold !== undefined ? config.flatThreshold : 5;
    const strictFiltering = config.strictFiltering !== undefined ? config.strictFiltering : true;
    const enableDivergenceCrossCheck = config.enableDivergenceCrossCheck !== undefined ? !!config.enableDivergenceCrossCheck : true;
    const divergenceLookbackBars = (config.divergenceLookbackBars !== undefined && !Number.isNaN(config.divergenceLookbackBars)) ? Math.max(1, config.divergenceLookbackBars) : 20;
    const enableSignalDeviationFilter = !!config.enableSignalDeviationFilter;
    const maxSignalDeviationPercent = (config.maxSignalDeviationPercent !== undefined && !Number.isNaN(config.maxSignalDeviationPercent)) ? Math.max(0, config.maxSignalDeviationPercent) : 50;
    const enablePriorReverseDivergence = !!config.enablePriorReverseDivergence;
    const priorReverseLookbackBars = (config.priorReverseLookbackBars !== undefined && !Number.isNaN(config.priorReverseLookbackBars)) ? Math.max(1, config.priorReverseLookbackBars) : 20;
    const priorReverseMode = config.priorReverseMode || 'BOTH';
    const currentPrice = closes[idx];
    
    // 🔒 [USER MANDATORY RULE - 信号存续 (Retention & Lookback)]
    // 1. 访问过去 (Lookback): 寻找过去设定值 K 线根数内符合穿越/发散的币，并以该符合条件的K线标记为信号K线
    const lookbackLimit = (config.lookbackBars !== undefined && !Number.isNaN(config.lookbackBars))
        ? Math.max(1, config.lookbackBars)
        : 5;
    const scanLookbackLimit = (maxNewLag !== undefined && maxNewLag > lookbackLimit) 
        ? maxNewLag 
        : lookbackLimit;

    // 2. 寿命根数 (Retention): 信号K线生成后存留有效根数
    const retentionThreshold = (config.newModeRetention !== undefined && !Number.isNaN(config.newModeRetention))
        ? Math.max(1, config.newModeRetention)
        : ((config as any).maxLag !== undefined ? (config as any).maxLag : 9);
    
    // We scan deeper to correctly identify the START of continuous signals (like alignment)
    // so we can expire them after 'retentionThreshold' bars.
    const effectiveScanRange = 120; 

    // 1. Flat Filter (Zombie Coin Check) - Applies whenever enableFlatFilter is enabled
    if (enableFlatFilter) {
        let flatCount = 0;
        const checkStart = Math.max(0, idx - flatLookback);
        
        // Frequency Maps for Detecting Price Pinning (Ceiling/Floor)
        const highCounts: Record<number, number> = {};
        const lowCounts: Record<number, number> = {};

        for (let k = checkStart; k <= idx; k++) {
            const o = opens[k] || 0;
            const h = highs[k] || 0;
            const l = lows[k] || 0;
            const c = closes[k] || 0;
            const v = volumes[k] || 0;
            const epsilon = o > 0 ? (o * 0.00001) : 0.0000001;

            // A. Standard Flat Candle Check (Zero volume or pure flat horizontal line with no wick/range)
            // Note: Standard Doji candlestick (high > low, open == close) is a normal market candlestick, NOT a zombie flat bar.
            if (v <= 0 || h === l || ((h - l) <= epsilon)) {
                flatCount++;
            }

            // B. Repeated Price Check (Detecting Algo Control / Pinning when candle has no range)
            if (h === l || (h - l) <= epsilon) {
                highCounts[h] = (highCounts[h] || 0) + 1;
                lowCounts[l] = (lowCounts[l] || 0) + 1;
            }
        }

        // Check A Result: Flat candles reach or exceed threshold
        if (flatCount >= flatThreshold) return [];

        // Check B Result: If same High or Low repeats >= Threshold * 3 times
        const maxRepeatedHigh = Object.keys(highCounts).length > 0 ? Math.max(...Object.values(highCounts)) : 0;
        const maxRepeatedLow = Object.keys(lowCounts).length > 0 ? Math.max(...Object.values(lowCounts)) : 0;

        if (maxRepeatedHigh >= flatThreshold * 3 || maxRepeatedLow >= flatThreshold * 3) {
            return []; // Rejected: Price Pinning Detected
        }
    }

    // 2. Indicator Calculation
    // Ensure we have enough data (40 bars for EMA10/20/30/40, or 80 bars if EMA80 trend check is enabled)
    const minHistoryNeeded = checkEma80Conflict ? 80 : 40;
    if (closes.length < minHistoryNeeded) return [];

    const ema10 = calculateEMA(closes, 10);
    const ema20 = calculateEMA(closes, 20);
    const ema30 = calculateEMA(closes, 30);
    const ema40 = calculateEMA(closes, 40);
    const ema80 = checkEma80Conflict ? calculateEMA(closes, 80) : [];

    const getEmaVal = (arr: number[], index: number, period: number) => {
        const offset = index - (period - 1);
        return (offset >= 0 && offset < arr.length) ? arr[offset] : null;
    };

    const reqCandleEntry = config.requireCandleCross !== undefined ? config.requireCandleCross : (config.requireCrossing ?? true);
    const reqMaEntry = config.requireMaCross ?? false;
    const reqAlignEntry = config.requireAlignment ?? false;
    const reqAntEntry = !!config.requireAntAccumulation;
    const enableEma10x30Entry = resolveEma10x30Enabled(config);
    const enableSingleK4EmaEntry = resolveSingleK4EmaEnabled(config);
    const reqMaEffectiveEntry = reqMaEntry && (enableEma10x30Entry || enableSingleK4EmaEntry);
    const logicModeEntry = config.crossingDivergenceLogic || 'AND';
    const reqFollowThroughCandleDir = config.requireFollowThroughCandleDirection !== undefined
        ? !!config.requireFollowThroughCandleDirection
        : true;
    const reqSignalBeyondCrossClose = config.requireSignalBeyondCrossClose !== undefined
        ? !!config.requireSignalBeyondCrossClose
        : true;

    // 若仅开启【蚂蚁建仓】独立通道（未开启另外三项规则），直接走蚂蚁建仓专属发现引擎并跳过 9 宫格
    if (reqAntEntry && !reqCandleEntry && !reqMaEffectiveEntry && !reqAlignEntry) {
        return evaluateAntAccumulation({
            symbol,
            tf,
            closes,
            highs,
            lows,
            opens,
            volumes,
            timestamps,
            config,
            scanConfig,
            maxNewLag,
            quoteVolumes: klineExtras?.quoteVolumes,
            takerBuyBaseVolumes: klineExtras?.takerBuyBaseVolumes,
            takerBuyQuoteVolumes: klineExtras?.takerBuyQuoteVolumes,
        });
    }

    // 【K线穿越】独立+折叠等待区流程：4 根均线全位于已收盘 K 线 [low, high] 区间内
    const isCandleRangeStandaloneFlow =
        reqCandleEntry &&
        (!reqAlignEntry || logicModeEntry === 'OR') &&
        (!reqMaEffectiveEntry || logicModeEntry === 'OR');

    // 【均线穿越 -> 单K穿 10/20/30/40】独立+折叠等待区流程：同一根已收盘 K 线收盘同时穿越四条 EMA
    const isEma4CandleStandaloneFlow =
        reqMaEntry &&
        enableSingleK4EmaEntry &&
        (!reqAlignEntry || logicModeEntry === 'OR') &&
        (!reqCandleEntry || logicModeEntry === 'OR');

    /**
     * 【K线穿越】准确定义（不影响均线穿越与均线发散）：
     * 在已收盘 K 线 (barIdx < idx) 收盘时，4 根均线（EMA10/20/30/40）全部位于该根 K 线的 [low, high] 之间：
     * low <= min(EMA10..40) 且 max(EMA10..40) <= high，并配合对应方向的已收盘阳线/阴线。
     */
    const checkRangeCandleCross4Ema = (barIdx: number, dir: 'LONG' | 'SHORT'): boolean => {
        if (closes.length < 40 || barIdx <= 0 || barIdx >= idx) return false;
        const bE10 = getEmaVal(ema10, barIdx, 10);
        const bE20 = getEmaVal(ema20, barIdx, 20);
        const bE30 = getEmaVal(ema30, barIdx, 30);
        const bE40 = getEmaVal(ema40, barIdx, 40);
        const ema4Check = validateCandleCrossEma4Alignment({
            direction: dir,
            open: opens[barIdx],
            close: closes[barIdx],
            ema10: bE10,
            ema20: bE20,
            ema30: bE30,
            ema40: bE40,
            klineCount: closes.length,
        });
        if (!ema4Check.passed || bE10 === null || bE20 === null || bE30 === null || bE40 === null) {
            return false;
        }

        const bLow = lows[barIdx];
        const bHigh = highs[barIdx];
        const bOpen = opens[barIdx];
        const bClose = closes[barIdx];
        if (!Number.isFinite(bLow) || !Number.isFinite(bHigh) || !Number.isFinite(bOpen) || !Number.isFinite(bClose)) {
            return false;
        }

        const bMinEma = Math.min(bE10, bE20, bE30, bE40);
        const bMaxEma = Math.max(bE10, bE20, bE30, bE40);
        const inRange = bLow <= bMinEma && bMaxEma <= bHigh;
        if (!inRange) return false;

        return dir === 'LONG' ? bClose > bOpen : bClose < bOpen;
    };

    /**
     * 严格判定“同一根已收盘 K 线同时穿越 EMA10、EMA20、EMA30、EMA40”：
     * - 做多：前一根收盘或本根开盘/最低价在四条 EMA 之下，且本根已收盘阳线 close 同时高于 EMA10/20/30/40
     * - 做空：前一根收盘或本根开盘/最高价在四条 EMA 之上，且本根已收盘阴线 close 同时低于 EMA10/20/30/40
     */
    const checkStrictCandleCross4Ema = (barIdx: number, dir: 'LONG' | 'SHORT'): boolean => {
        if (barIdx <= 0 || barIdx >= idx) return false; // 必须是已收盘 K 线
        const bE10 = getEmaVal(ema10, barIdx, 10);
        const bE20 = getEmaVal(ema20, barIdx, 20);
        const bE30 = getEmaVal(ema30, barIdx, 30);
        const bE40 = getEmaVal(ema40, barIdx, 40);
        if (bE10 === null || bE20 === null || bE30 === null || bE40 === null) return false;

        const bMaxEma = Math.max(bE10, bE20, bE30, bE40);
        const bMinEma = Math.min(bE10, bE20, bE30, bE40);

        const pE10 = getEmaVal(ema10, barIdx - 1, 10);
        const pE20 = getEmaVal(ema20, barIdx - 1, 20);
        const pE30 = getEmaVal(ema30, barIdx - 1, 30);
        const pE40 = getEmaVal(ema40, barIdx - 1, 40);
        const hasPrevEmas = pE10 !== null && pE20 !== null && pE30 !== null && pE40 !== null;
        const pMinEma = hasPrevEmas ? Math.min(pE10, pE20, pE30, pE40) : null;
        const pMaxEma = hasPrevEmas ? Math.max(pE10, pE20, pE30, pE40) : null;

        const bOpen = opens[barIdx];
        const bClose = closes[barIdx];
        const bHigh = highs[barIdx];
        const bLow = lows[barIdx];
        const prevClose = closes[barIdx - 1];

        if (dir === 'LONG') {
            const startedBelowAll4 =
                (pMinEma !== null && prevClose < pMinEma) ||
                bOpen < bMinEma ||
                bLow < bMinEma;
            return startedBelowAll4 && bClose > bOpen && bClose > bMaxEma;
        }

        const startedAboveAll4 =
            (pMaxEma !== null && prevClose > pMaxEma) ||
            bOpen > bMaxEma ||
            bHigh > bMaxEma;
        return startedAboveAll4 && bClose < bOpen && bClose < bMinEma;
    };

    const longSignals: { 
        lag: number; 
        direction: 'LONG'; 
        amp: number; 
        time: number; 
        bodyRatio: number; 
        isAligned: boolean;
        isCandleCrossed?: boolean;
        isMaCrossed?: boolean;
        isFirstMaCross?: boolean;
        ampValid: boolean;
        volValid: boolean;
        maxVolRatio?: number;
        maxQuoteVol?: number;
        isConsecutiveRising?: boolean;
        bodyValid: boolean;
        isClosed: boolean;
        isPendingGray: boolean;
        isWaitDivergencePending?: boolean;
        waitElapsedBars?: number;
        waitTotalBars?: number;
        isPriorReverseFound?: boolean;
        priorReverseType?: 'V_REVERSAL_LONG' | 'V_REVERSAL_SHORT';
        initialSignalClose?: number;
        crossBarClose?: number;
        triggerBarTime?: number;
        crossType?: 'ema10_20' | 'ema10_30' | 'ema4_candle' | 'candle_range' | 'ant_accumulation';
        triggerSources?: TriggerSourceType[];
        kHigh: number;
        kLow: number;
        kClose: number;
        kOpen: number;
    }[] = [];
    const shortSignals: { 
        lag: number; 
        direction: 'SHORT'; 
        amp: number; 
        time: number; 
        bodyRatio: number; 
        isAligned: boolean;
        isCandleCrossed?: boolean;
        isMaCrossed?: boolean;
        isFirstMaCross?: boolean;
        ampValid: boolean;
        volValid: boolean;
        maxVolRatio?: number;
        maxQuoteVol?: number;
        isConsecutiveRising?: boolean;
        bodyValid: boolean;
        isClosed: boolean;
        isPendingGray: boolean;
        isWaitDivergencePending?: boolean;
        waitElapsedBars?: number;
        waitTotalBars?: number;
        isPriorReverseFound?: boolean;
        priorReverseType?: 'V_REVERSAL_LONG' | 'V_REVERSAL_SHORT';
        initialSignalClose?: number;
        crossBarClose?: number;
        triggerBarTime?: number;
        crossType?: 'ema10_20' | 'ema10_30' | 'ema4_candle' | 'candle_range' | 'ant_accumulation';
        triggerSources?: TriggerSourceType[];
        kHigh: number;
        kLow: number;
        kClose: number;
        kOpen: number;
    }[] = [];

    // 3. Loop through Lag Window (Scanning backwards from current candle)
    for (let lag = 0; lag <= effectiveScanRange; lag++) {
        const checkIdx = idx - lag;
        // Safety check: Ensure enough history for EMA calculations at this point
        if (checkIdx < minHistoryNeeded) continue; 

        const e10 = getEmaVal(ema10, checkIdx, 10);
        const e20 = getEmaVal(ema20, checkIdx, 20);
        const e30 = getEmaVal(ema30, checkIdx, 30);
        const e40 = getEmaVal(ema40, checkIdx, 40);
        const e80 = checkEma80Conflict ? getEmaVal(ema80, checkIdx, 80) : null;

        if (e10 !== null && e20 !== null && e30 !== null && e40 !== null) {
            const maxEma = Math.max(e10, e20, e30, e40);
            const minEma = Math.min(e10, e20, e30, e40);
            const kHigh = highs[checkIdx];
            const kLow = lows[checkIdx];
            const kClose = closes[checkIdx];
            const kOpen = opens[checkIdx];
            const kTime = timestamps[checkIdx];

            // 1. EMA80 Baseline Trend Check (Evaluated separately per direction to prevent single-candle color misjudging trend)
            let conflictL = false;
            let conflictS = false;
            if (checkEma80Conflict) {
                if (e80 === null) {
                    conflictL = true;
                    conflictS = true;
                } else {
                    // LONG: EMA80 must be strictly BELOW the lowest short-term EMA (minEma).
                    if (e80 >= minEma) conflictL = true; 
                    
                    // SHORT: EMA80 must be strictly ABOVE the highest short-term EMA (maxEma).
                    if (e80 <= maxEma) conflictS = true;   
                }
            }

            // =========================================================================
            // 🔒 @LOCKED_MODULE: LIST2_DIVERGENCE_RULES (列表2均线发散规则永久硬锁定)
            // 严禁未授权修改：没有用户明确下达指令，绝对不能触碰关于“发散”规则的所有代码和任何规则！
            // 包含：EMA10/20/30/40发散形态、同向收盘确立信号K线、信号存续访问过去范围、发散回溯穿越、起爆原点Genesis锁定等全部逻辑
            // =========================================================================
            // 🔒 [USER MANDATORY RULE - 核心前置门禁 (Core Gate 1 & Gate 2)]
            // 核心原则：
            // 步骤一：只在“信号存续/访问过去”设定值（lookbackLimit）内检查是否有 EMA10/20/30/40 呈发散形态
            // 步骤二：若满足发散，再在“发散回溯穿越”设定值（divergenceLookbackBars）内检查 EMA10 穿越 EMA20/30/40
            // 这两个是绝对核心条件，必须首先同时满足，再进行其它已选过滤条件（振幅、实体比例、成交量等）
            // =========================================================================

            // Core Condition 1: 均线发散形态 (EMA10 > 20 > 30 > 40 多 / EMA10 < 20 < 30 < 40 空)
            const isAlignedLong = e10 > e20 && e20 > e30 && e30 > e40;
            const isAlignedShort = e10 < e20 && e20 < e30 && e30 < e40;

            const isAlignedL = isAlignedLong && !conflictL;
            const isAlignedS = isAlignedShort && !conflictS;

            let crossedAllL = !enableDivergenceCrossCheck;
            let crossedAllS = !enableDivergenceCrossCheck;

            // =========================================================================
            // 🔒 [USER MANDATORY RULE - 两大场景均线发散首发起爆与收盘确认机制]
            // 核心铁律：坚决只找龙头，不吃鱼身！
            // 场景 1 (冷启动/重启程序):
            //   - 发散回溯穿越: 起爆原点前 divergenceLookbackBars 根内，EMA10必须穿越EMA20/30/40
            //   - 信号存续访问过去: 起爆原点距最新K线必须严格 <= scanLookbackLimit (访问过去N根)
            // 场景 2 (程序常驻实时运行):
            //   - 最新出现的发散形态，起爆原点前 divergenceLookbackBars 根内有穿越，即作为一手新信号入榜
            //   - 信号入选后，在 retentionThreshold (寿命根数L根) 内合法存续，超出寿命自然淘汰
            // =========================================================================
            let divergenceValidL = false;
            let divConfirmedLagL = lag;
            let divConfirmedIdxL = checkIdx;
            let divOriginIdxL = checkIdx;
            let divInitialCloseL: number | undefined = undefined;
            let divIsPendingGrayL = false;
            let isPriorReverseFoundL = false;
            let priorReverseTypeL: 'V_REVERSAL_LONG' | undefined = undefined;

            if (isAlignedL && lag > 0) {
                // 1. 追溯本轮多头发散的初生起爆原点 (Genesis Bar K0)
                let genesisIdxL = checkIdx;
                for (let g = checkIdx - 1; g >= Math.max(0, checkIdx - 100); g--) {
                    const gE10 = getEmaVal(ema10, g, 10);
                    const gE20 = getEmaVal(ema20, g, 20);
                    const gE30 = getEmaVal(ema30, g, 30);
                    const gE40 = getEmaVal(ema40, g, 40);
                    const gE80 = checkEma80Conflict ? getEmaVal(ema80, g, 80) : null;

                    if (gE10 === null || gE20 === null || gE30 === null || gE40 === null) break;
                    const gMin = Math.min(gE10, gE20, gE30, gE40);
                    const gConflict = checkEma80Conflict && (gE80 === null || gE80 >= gMin);
                    const gIsAligned = gE10 > gE20 && gE20 > gE30 && gE30 > gE40 && !gConflict;

                    if (gIsAligned) {
                        genesisIdxL = g;
                    } else {
                        // 前一根K线不满足多头发散，确定 genesisIdxL 为本轮发散的首次确立原点
                        break;
                    }
                }

                const genesisAgeL = idx - genesisIdxL;

                // 2. 追溯发散起爆原点之前 N 根K线内是否存在反向发散 (空头发散: EMA10 < 20 < 30 < 40 - 诱空洗盘)
                const effLookbackL = Math.max(priorReverseLookbackBars, 80);
                const searchEndL = Math.max(minHistoryNeeded, genesisIdxL - effLookbackL);
                for (let rIdx = genesisIdxL - 1; rIdx >= searchEndL; rIdx--) {
                    const rE10 = getEmaVal(ema10, rIdx, 10);
                    const rE20 = getEmaVal(ema20, rIdx, 20);
                    const rE30 = getEmaVal(ema30, rIdx, 30);
                    const rE40 = getEmaVal(ema40, rIdx, 40);
                    if (rE10 !== null && rE20 !== null && rE30 !== null && rE40 !== null) {
                        if ((rE10 < rE20 && rE20 < rE30 && rE30 < rE40) || (rE10 < rE20 && rE20 < rE30)) {
                            isPriorReverseFoundL = true;
                            priorReverseTypeL = 'V_REVERSAL_LONG';
                            break;
                        }
                    }
                }

                // 前置洗盘反发散门禁转移至列表3执行；列表2仅记录并透传 isPriorReverseFound 状态
                let passPriorReverseL = true;

                // 3. 龙头寿命门禁与洗盘/V反门禁
                // 坚决只抓龙头，超出寿命根数 (> retentionThreshold) 或未通过前置洗盘发散门禁的过滤淘汰！
                const isGenesisEligibleL = (genesisAgeL <= retentionThreshold) && passPriorReverseL;

                if (isGenesisEligibleL) {
                    // 3. 🔒 [USER MANDATORY RULE - 发散回溯穿越硬门禁]
                    // 以【当前K线 (idx)】起算，向前追溯 EMA10 向上金叉穿越 EMA20/30/40 第一根EMA均线的确切K线 (firstCrossIdxL)。
                    // 门禁铁律：当前K线距离第一根穿越均线的根数 (idx - firstCrossIdxL) 不得大于 divergenceLookbackBars (如35根)。
                    // 若大于了，直接过滤淘汰 (crossedAllL = false)，绝对不进入列表2！
                    crossedAllL = true;
                    if (enableDivergenceCrossCheck) {
                        let cross20IdxL: number | null = null;
                        let cross30IdxL: number | null = null;
                        let cross40IdxL: number | null = null;

                        // 从起爆原点向历史深处追溯穿越点
                        const searchLimitL = Math.max(minHistoryNeeded, idx - divergenceLookbackBars - 60);
                        for (let bIdx = genesisIdxL; bIdx >= searchLimitL; bIdx--) {
                            const cur10 = getEmaVal(ema10, bIdx, 10);
                            const prev10 = getEmaVal(ema10, bIdx - 1, 10);
                            if (cur10 === null || prev10 === null) continue;

                            // EMA10 向上金叉穿越 EMA20
                            if (cross20IdxL === null) {
                                const cur20 = getEmaVal(ema20, bIdx, 20);
                                const prev20 = getEmaVal(ema20, bIdx - 1, 20);
                                if (cur20 !== null && prev20 !== null) {
                                    if ((prev10 <= prev20 && cur10 > cur20) || (prev10 < prev20 && cur10 >= cur20)) {
                                        cross20IdxL = bIdx;
                                    }
                                }
                            }

                            // EMA10 向上金叉穿越 EMA30
                            if (cross30IdxL === null) {
                                const cur30 = getEmaVal(ema30, bIdx, 30);
                                const prev30 = getEmaVal(ema30, bIdx - 1, 30);
                                if (cur30 !== null && prev30 !== null) {
                                    if ((prev10 <= prev30 && cur10 > cur30) || (prev10 < prev30 && cur10 >= cur30)) {
                                        cross30IdxL = bIdx;
                                    }
                                }
                            }

                            // EMA10 向上金叉穿越 EMA40
                            if (cross40IdxL === null) {
                                const cur40 = getEmaVal(ema40, bIdx, 40);
                                const prev40 = getEmaVal(ema40, bIdx - 1, 40);
                                if (cur40 !== null && prev40 !== null) {
                                    if ((prev10 <= prev40 && cur10 > cur40) || (prev10 < prev40 && cur10 >= cur40)) {
                                        cross40IdxL = bIdx;
                                    }
                                }
                            }

                            // 若三根均线的金叉穿越均已锁定，提前退出搜索
                            if (cross20IdxL !== null && cross30IdxL !== null && cross40IdxL !== null) {
                                break;
                            }
                        }

                        // 必须全部完成对 EMA20/30/40 的方向性穿越（不苛求缠绕期 20/30/40 的先后穿越顺序，只要三线在回溯窗口内全部完成同向金叉且当前已形成顺序发散排列即可）
                        if (cross20IdxL !== null && cross30IdxL !== null && cross40IdxL !== null) {
                            // 第一根被穿越的EMA均线（取三次金叉中发生最早的那根K线）
                            const firstCrossIdxL = Math.min(cross20IdxL, cross30IdxL, cross40IdxL);
                            const distFromCurrentL = idx - firstCrossIdxL;

                            // 🔒 铁律门禁：当前K线距离第一根穿越均线不得大于 divergenceLookbackBars 根K线
                            if (distFromCurrentL <= divergenceLookbackBars) {
                                crossedAllL = true;
                            } else {
                                crossedAllL = false; // 距离大于设定值，直接过滤掉，不进列表2！
                            }
                        } else {
                            // 规定搜索窗口内未找到对三条均线的完整金叉穿越，直接淘汰！
                            crossedAllL = false;
                        }
                    }

                    if (crossedAllL) {
                        // 4. 从起爆原点向右寻找第一根已收盘阳线作为确认点
                        let foundBullish = false;
                        const maxForwardIdx = Math.min(idx - 1, genesisIdxL + retentionThreshold);

                        for (let fIdx = genesisIdxL; fIdx <= maxForwardIdx; fIdx++) {
                            const fE10 = getEmaVal(ema10, fIdx, 10);
                            const fE20 = getEmaVal(ema20, fIdx, 20);
                            const fE30 = getEmaVal(ema30, fIdx, 30);

                            // 🔒 铁律门禁：向后寻找确认阳线期间，均线多头形态绝不可被破坏
                            if (fE10 === null || fE20 === null || fE10 <= fE20 || (fE30 !== null && fE10 <= fE30)) {
                                break;
                            }

                            const divAlignL = validateFinalSignalCandleAlignment({
                                direction: 'LONG',
                                open: opens[fIdx],
                                close: closes[fIdx],
                                initialSignalClose: closes[genesisIdxL],
                                requireDisplacementFromInitial: fIdx > genesisIdxL,
                            });
                            if (divAlignL.passed) {
                                const isStillBullish = fE30 !== null ? (fE10 > fE20 && fE20 > fE30) : (fE10 > fE20);
                                const sigLagL = idx - fIdx;
                                if (isStillBullish && sigLagL <= retentionThreshold && sigLagL > 0) {
                                    // 🔒 [STRICT BODY GATE]: 若开启严格过滤，确认阳线实体比例必须达到设定阈值
                                    const fRangeL = highs[fIdx] - lows[fIdx];
                                    const fBodyRatioL = fRangeL > 0 ? (closes[fIdx] - opens[fIdx]) / fRangeL * 100 : 0;
                                    if (strictFiltering && fBodyRatioL < minBodyRatio) {
                                        continue;
                                    }
                                    divergenceValidL = true;
                                    divConfirmedIdxL = fIdx;
                                    divOriginIdxL = genesisIdxL;
                                    divInitialCloseL = closes[genesisIdxL];
                                    divConfirmedLagL = sigLagL;
                                    divIsPendingGrayL = false;
                                    foundBullish = true;
                                    break;
                                }
                            }
                        }

                        if (!foundBullish) {
                            divergenceValidL = false;
                        }
                    }
                }
            }

            let divergenceValidS = false;
            let divConfirmedLagS = lag;
            let divConfirmedIdxS = checkIdx;
            let divOriginIdxS = checkIdx;
            let divInitialCloseS: number | undefined = undefined;
            let divIsPendingGrayS = false;
            let isPriorReverseFoundS = false;
            let priorReverseTypeS: 'V_REVERSAL_SHORT' | undefined = undefined;

            if (isAlignedS && lag > 0) {
                // 1. 追溯本轮空头发散的初生起爆原点 (Genesis Bar K0)
                let genesisIdxS = checkIdx;
                for (let g = checkIdx - 1; g >= Math.max(0, checkIdx - 100); g--) {
                    const gE10 = getEmaVal(ema10, g, 10);
                    const gE20 = getEmaVal(ema20, g, 20);
                    const gE30 = getEmaVal(ema30, g, 30);
                    const gE40 = getEmaVal(ema40, g, 40);
                    const gE80 = checkEma80Conflict ? getEmaVal(ema80, g, 80) : null;

                    if (gE10 === null || gE20 === null || gE30 === null || gE40 === null) break;
                    const gMax = Math.max(gE10, gE20, gE30, gE40);
                    const gConflict = checkEma80Conflict && (gE80 === null || gE80 <= gMax);
                    const gIsAligned = gE10 < gE20 && gE20 < gE30 && gE30 < gE40 && !gConflict;

                    if (gIsAligned) {
                        genesisIdxS = g;
                    } else {
                        // 前一根K线不满足空头发散，确定 genesisIdxS 为本轮发散的首次确立原点
                        break;
                    }
                }

                const genesisAgeS = idx - genesisIdxS;

                // 2. 追溯发散起爆原点之前 N 根K线内是否存在反向发散 (多头发散: EMA10 > 20 > 30 > 40 - 诱多洗盘)
                const effLookbackS = Math.max(priorReverseLookbackBars, 80);
                const searchEndS = Math.max(minHistoryNeeded, genesisIdxS - effLookbackS);
                for (let rIdx = genesisIdxS - 1; rIdx >= searchEndS; rIdx--) {
                    const rE10 = getEmaVal(ema10, rIdx, 10);
                    const rE20 = getEmaVal(ema20, rIdx, 20);
                    const rE30 = getEmaVal(ema30, rIdx, 30);
                    const rE40 = getEmaVal(ema40, rIdx, 40);
                    if (rE10 !== null && rE20 !== null && rE30 !== null && rE40 !== null) {
                        if ((rE10 > rE20 && rE20 > rE30 && rE30 > rE40) || (rE10 > rE20 && rE20 > rE30)) {
                            isPriorReverseFoundS = true;
                            priorReverseTypeS = 'V_REVERSAL_SHORT';
                            break;
                        }
                    }
                }

                // 前置洗盘反发散门禁转移至列表3执行；列表2仅记录并透传 isPriorReverseFound 状态
                let passPriorReverseS = true;

                // 3. 龙头寿命门禁与洗盘/V反门禁
                // 坚决只抓龙头，超出寿命根数 (> retentionThreshold) 或未通过前置洗盘发散门禁的过滤淘汰！
                const isGenesisEligibleS = (genesisAgeS <= retentionThreshold) && passPriorReverseS;

                if (isGenesisEligibleS) {
                    // 3. 🔒 [USER MANDATORY RULE - 发散回溯穿越硬门禁]
                    // 以【当前K线 (idx)】起算，向前追溯 EMA10 向下死叉穿越 EMA20/30/40 第一根EMA均线的确切K线 (firstCrossIdxS)。
                    // 门禁铁律：当前K线距离第一根穿越均线的根数 (idx - firstCrossIdxS) 不得大于 divergenceLookbackBars (如35根)。
                    // 若大于了，直接过滤淘汰 (crossedAllS = false)，绝对不进入列表2！
                    crossedAllS = true;
                    if (enableDivergenceCrossCheck) {
                        let cross20IdxS: number | null = null;
                        let cross30IdxS: number | null = null;
                        let cross40IdxS: number | null = null;

                        // 从起爆原点向历史深处追溯穿越点
                        const searchLimitS = Math.max(minHistoryNeeded, idx - divergenceLookbackBars - 60);
                        for (let bIdx = genesisIdxS; bIdx >= searchLimitS; bIdx--) {
                            const cur10 = getEmaVal(ema10, bIdx, 10);
                            const prev10 = getEmaVal(ema10, bIdx - 1, 10);
                            if (cur10 === null || prev10 === null) continue;

                            // EMA10 向下死叉穿越 EMA20
                            if (cross20IdxS === null) {
                                const cur20 = getEmaVal(ema20, bIdx, 20);
                                const prev20 = getEmaVal(ema20, bIdx - 1, 20);
                                if (cur20 !== null && prev20 !== null) {
                                    if ((prev10 >= prev20 && cur10 < cur20) || (prev10 > prev20 && cur10 <= cur20)) {
                                        cross20IdxS = bIdx;
                                    }
                                }
                            }

                            // EMA10 向下死叉穿越 EMA30
                            if (cross30IdxS === null) {
                                const cur30 = getEmaVal(ema30, bIdx, 30);
                                const prev30 = getEmaVal(ema30, bIdx - 1, 30);
                                if (cur30 !== null && prev30 !== null) {
                                    if ((prev10 >= prev30 && cur10 < cur30) || (prev10 > prev30 && cur10 <= cur30)) {
                                        cross30IdxS = bIdx;
                                    }
                                }
                            }

                            // EMA10 向下死叉穿越 EMA40
                            if (cross40IdxS === null) {
                                const cur40 = getEmaVal(ema40, bIdx, 40);
                                const prev40 = getEmaVal(ema40, bIdx - 1, 40);
                                if (cur40 !== null && prev40 !== null) {
                                    if ((prev10 >= prev40 && cur10 < cur40) || (prev10 > prev40 && cur10 <= cur40)) {
                                        cross40IdxS = bIdx;
                                    }
                                }
                            }

                            // 若三根均线的死叉穿越均已锁定，提前退出搜索
                            if (cross20IdxS !== null && cross30IdxS !== null && cross40IdxS !== null) {
                                break;
                            }
                        }

                        // 必须全部完成对 EMA20/30/40 的方向性穿越（不苛求缠绕期 20/30/40 的先后穿越顺序，只要三线在回溯窗口内全部完成同向死叉且当前已形成顺序发散排列即可）
                        if (cross20IdxS !== null && cross30IdxS !== null && cross40IdxS !== null) {
                            // 第一根被穿越的EMA均线（取三次死叉中发生最早的那根K线）
                            const firstCrossIdxS = Math.min(cross20IdxS, cross30IdxS, cross40IdxS);
                            const distFromCurrentS = idx - firstCrossIdxS;

                            // 🔒 铁律门禁：当前K线距离第一根穿越均线不得大于 divergenceLookbackBars 根K线
                            if (distFromCurrentS <= divergenceLookbackBars) {
                                crossedAllS = true;
                            } else {
                                crossedAllS = false; // 距离大于设定值，直接过滤掉，不进列表2！
                            }
                        } else {
                            // 规定搜索窗口内未找到对三条均线的完整死叉穿越，直接淘汰！
                            crossedAllS = false;
                        }
                    }

                    if (crossedAllS) {
                        // 4. 从起爆原点向右寻找第一根已收盘阴线作为确认点
                        let foundBearish = false;
                        const maxForwardIdx = Math.min(idx - 1, genesisIdxS + retentionThreshold);

                        for (let fIdx = genesisIdxS; fIdx <= maxForwardIdx; fIdx++) {
                            const fE10 = getEmaVal(ema10, fIdx, 10);
                            const fE20 = getEmaVal(ema20, fIdx, 20);
                            const fE30 = getEmaVal(ema30, fIdx, 30);

                            // 🔒 铁律门禁：向后寻找确认阴线期间，均线空头形态绝不可被破坏
                            if (fE10 === null || fE20 === null || fE10 >= fE20 || (fE30 !== null && fE10 >= fE30)) {
                                break;
                            }

                            const divAlignS = validateFinalSignalCandleAlignment({
                                direction: 'SHORT',
                                open: opens[fIdx],
                                close: closes[fIdx],
                                initialSignalClose: closes[genesisIdxS],
                                requireDisplacementFromInitial: fIdx > genesisIdxS,
                            });
                            if (divAlignS.passed) {
                                const isStillBearish = fE30 !== null ? (fE10 < fE20 && fE20 < fE30) : (fE10 < fE20);
                                const sigLagS = idx - fIdx;
                                if (isStillBearish && sigLagS <= retentionThreshold && sigLagS > 0) {
                                    // 🔒 [STRICT BODY GATE]: 若开启严格过滤，确认阴线实体比例必须达到设定阈值
                                    const fRangeS = highs[fIdx] - lows[fIdx];
                                    const fBodyRatioS = fRangeS > 0 ? (opens[fIdx] - closes[fIdx]) / fRangeS * 100 : 0;
                                    if (strictFiltering && fBodyRatioS < minBodyRatio) {
                                        continue;
                                    }
                                    divergenceValidS = true;
                                    divConfirmedIdxS = fIdx;
                                    divOriginIdxS = genesisIdxS;
                                    divInitialCloseS = closes[genesisIdxS];
                                    divConfirmedLagS = sigLagS;
                                    divIsPendingGrayS = false;
                                    foundBearish = true;
                                    break;
                                }
                            }
                        }

                        if (!foundBearish) {
                            divergenceValidS = false;
                        }
                    }
                }
            }

            // 【K线穿越】：已收盘 K 线的 [low, high] 区间完整覆盖 EMA10/20/30/40（做多收阳，做空收阴）
            const isCandleCrossLong = checkRangeCandleCross4Ema(checkIdx, 'LONG');
            const isCandleCrossShort = checkRangeCandleCross4Ema(checkIdx, 'SHORT');
            const isCrossing = isCandleCrossLong || isCandleCrossShort;
            
            // 🔒 [USER MANDATORY RULE - 收盘确认] 做多信号K线必须是已收盘阳线 (Close > Open 且 lag > 0)；做空信号K线必须是已收盘阴线 (Close < Open 且 lag > 0)
            const crossingIsBullish = closes[checkIdx] > opens[checkIdx] && lag > 0;
            const crossingIsBearish = closes[checkIdx] < opens[checkIdx] && lag > 0;

            const reqMa = config.requireMaCross ?? false;

            // 均线连续穿越：EMA10 在设定 N 根 K 线内顺次连续穿越 EMA20/30/40
            const prevE10 = getEmaVal(ema10, checkIdx - 1, 10);
            const prevE20 = getEmaVal(ema20, checkIdx - 1, 20);
            const prevE30 = getEmaVal(ema30, checkIdx - 1, 30);
            const prevE40 = getEmaVal(ema40, checkIdx - 1, 40);

            let isMaCross10x30Long = false;
            let isMaCross10x30Short = false;
            let isFirstMaCross10x30Long = false;
            let isFirstMaCross10x30Short = false;
            let maCrossConfirmedIdx10x30L: number | null = null;
            let maCrossConfirmedIdx10x30S: number | null = null;
            let maCrossBarCloseL: number | undefined = undefined;
            let maCrossBarCloseS: number | undefined = undefined;

            let isMaCross4CandleLong = false;
            let isMaCross4CandleShort = false;
            let isFirstMaCross4CandleLong = false;
            let isFirstMaCross4CandleShort = false;
            let maCrossConfirmedIdx4CandleL: number | null = null;
            let maCrossConfirmedIdx4CandleS: number | null = null;

            const maLookbackLimit = (config.maCrossLookbackBars !== undefined && !Number.isNaN(config.maCrossLookbackBars))
                ? Math.max(1, config.maCrossLookbackBars)
                : 15;

            if (enableEma10x30Entry && e10 !== null && prevE10 !== null && e30 !== null && prevE30 !== null) {
                // EMA10 x EMA30 mode when combined with AND/WAIT (standalone/OR mode handled by dedicated 9-grid fast flow below)
                const c30L = (prevE10 <= prevE30 && e10 > e30) || (prevE10 < prevE30 && e10 >= e30);
                if (c30L) {
                    const crossCloseL = closes[checkIdx];
                    maCrossBarCloseL = crossCloseL;
                    const maxForwardL = Math.min(idx - 1, checkIdx + retentionThreshold);
                    for (let f = checkIdx; f <= maxForwardL; f++) {
                        const fE10 = getEmaVal(ema10, f, 10);
                        const fE30 = getEmaVal(ema30, f, 30);
                        if (fE10 === null || fE30 === null) break;
                        if (f > checkIdx && fE10 <= fE30) break;
                        const alignMainL = validateFinalSignalCandleAlignment({
                            direction: 'LONG',
                            open: opens[f],
                            close: closes[f],
                            initialSignalClose: crossCloseL,
                            requireDisplacementFromInitial: f > checkIdx,
                        });
                        if (alignMainL.passed) {
                            maCrossConfirmedIdx10x30L = f;
                            break;
                        }
                    }
                    if (maCrossConfirmedIdx10x30L !== null) {
                        isMaCross10x30Long = true;
                        let wasBelow = true;
                        const checkBackLimit = Math.max(0, checkIdx - 8);
                        for (let b = checkIdx - 2; b >= checkBackLimit; b--) {
                            const b10 = getEmaVal(ema10, b, 10);
                            const b30 = getEmaVal(ema30, b, 30);
                            if (b10 !== null && b30 !== null && b10 > b30) {
                                wasBelow = false;
                                break;
                            }
                        }
                        isFirstMaCross10x30Long = wasBelow;
                    }
                }

                const c30S = (prevE10 >= prevE30 && e10 < e30) || (prevE10 > prevE30 && e10 <= e30);
                if (c30S) {
                    const crossCloseS = closes[checkIdx];
                    maCrossBarCloseS = crossCloseS;
                    const maxForwardS = Math.min(idx - 1, checkIdx + retentionThreshold);
                    for (let f = checkIdx; f <= maxForwardS; f++) {
                        const fE10 = getEmaVal(ema10, f, 10);
                        const fE30 = getEmaVal(ema30, f, 30);
                        if (fE10 === null || fE30 === null) break;
                        if (f > checkIdx && fE10 >= fE30) break;
                        const alignMainS = validateFinalSignalCandleAlignment({
                            direction: 'SHORT',
                            open: opens[f],
                            close: closes[f],
                            initialSignalClose: crossCloseS,
                            requireDisplacementFromInitial: f > checkIdx,
                        });
                        if (alignMainS.passed) {
                            maCrossConfirmedIdx10x30S = f;
                            break;
                        }
                    }
                    if (maCrossConfirmedIdx10x30S !== null) {
                        isMaCross10x30Short = true;
                        let wasAbove = true;
                        const checkBackLimit = Math.max(0, checkIdx - 8);
                        for (let b = checkIdx - 2; b >= checkBackLimit; b--) {
                            const b10 = getEmaVal(ema10, b, 10);
                            const b30 = getEmaVal(ema30, b, 30);
                            if (b10 !== null && b30 !== null && b10 < b30) {
                                wasAbove = false;
                                break;
                            }
                        }
                        isFirstMaCross10x30Short = wasAbove;
                    }
                }
            }

            if (enableSingleK4EmaEntry) {
                // 严格判定“同一根已收盘 K 线同时穿越 EMA10/20/30/40”（可与 EMA10×EMA30 同时独立开启）
                if (checkStrictCandleCross4Ema(checkIdx, 'LONG')) {
                    isMaCross4CandleLong = true;
                    maCrossConfirmedIdx4CandleL = checkIdx;
                    let isFreshL = true;
                    if (prevE10 !== null && prevE20 !== null && prevE30 !== null && prevE40 !== null) {
                        const prevMax4 = Math.max(prevE10, prevE20, prevE30, prevE40);
                        if (closes[checkIdx - 1] > prevMax4) isFreshL = false;
                    }
                    if (isFreshL) {
                        const checkBackLimit = Math.max(1, checkIdx - 8);
                        for (let b = checkIdx - 1; b >= checkBackLimit; b--) {
                            if (checkStrictCandleCross4Ema(b, 'LONG')) {
                                isFreshL = false;
                                break;
                            }
                        }
                    }
                    isFirstMaCross4CandleLong = isFreshL;
                }

                if (checkStrictCandleCross4Ema(checkIdx, 'SHORT')) {
                    isMaCross4CandleShort = true;
                    maCrossConfirmedIdx4CandleS = checkIdx;
                    let isFreshS = true;
                    if (prevE10 !== null && prevE20 !== null && prevE30 !== null && prevE40 !== null) {
                        const prevMin4 = Math.min(prevE10, prevE20, prevE30, prevE40);
                        if (closes[checkIdx - 1] < prevMin4) isFreshS = false;
                    }
                    if (isFreshS) {
                        const checkBackLimit = Math.max(1, checkIdx - 8);
                        for (let b = checkIdx - 1; b >= checkBackLimit; b--) {
                            if (checkStrictCandleCross4Ema(b, 'SHORT')) {
                                isFreshS = false;
                                break;
                            }
                        }
                    }
                    isFirstMaCross4CandleShort = isFreshS;
                }
            }

            const isMaCrossLong = isMaCross10x30Long || isMaCross4CandleLong;
            const isMaCrossShort = isMaCross10x30Short || isMaCross4CandleShort;
            const isFirstMaCrossLong = isFirstMaCross10x30Long || isFirstMaCross4CandleLong;
            const isFirstMaCrossShort = isFirstMaCross10x30Short || isFirstMaCross4CandleShort;
            const maCrossConfirmedIdxL = maCrossConfirmedIdx10x30L ?? maCrossConfirmedIdx4CandleL;
            const maCrossConfirmedIdxS = maCrossConfirmedIdx10x30S ?? maCrossConfirmedIdx4CandleS;

            // 锁定做多与做空的目标确认K线索引 (当开启【均线穿越】时，优先定位为穿越时或穿越后第一根同向确立K线)
            let targetIdxL = checkIdx;
            if (reqMaEffectiveEntry && isMaCrossLong && maCrossConfirmedIdxL !== null) {
                targetIdxL = maCrossConfirmedIdxL;
            } else if (config.requireAlignment && !config.requireCrossing && !reqMaEffectiveEntry) {
                targetIdxL = divConfirmedIdxL;
            } else if (divergenceValidL && !(isCrossing && closes[checkIdx] > opens[checkIdx]) && !reqMaEffectiveEntry) {
                targetIdxL = divConfirmedIdxL;
            } else {
                targetIdxL = checkIdx;
            }

            let targetIdxS = checkIdx;
            if (reqMa && isMaCrossShort && maCrossConfirmedIdxS !== null) {
                targetIdxS = maCrossConfirmedIdxS;
            } else if (config.requireAlignment && !config.requireCrossing && !reqMa) {
                targetIdxS = divConfirmedIdxS;
            } else if (divergenceValidS && !(isCrossing && closes[checkIdx] < opens[checkIdx]) && !reqMa) {
                targetIdxS = divConfirmedIdxS;
            } else {
                targetIdxS = checkIdx;
            }

            // 🔒 [STRICT RULES - 严格过滤升级：形态振幅与周期点火放量双轮驱动]
            // 1. 振幅 (Amplitude) 针对信号K线 (targetIdxL / targetIdxS)
            const candleRangeL = highs[targetIdxL] - lows[targetIdxL];
            const ampL = opens[targetIdxL] > 0 ? (candleRangeL / opens[targetIdxL]) * 100 : 0;
            const ampValidL = ampL >= squeezeThreshold && ampL <= maxAmplitude;

            const candleRangeS = highs[targetIdxS] - lows[targetIdxS];
            const ampS = opens[targetIdxS] > 0 ? (candleRangeS / opens[targetIdxS]) * 100 : 0;
            const ampValidS = ampS >= squeezeThreshold && ampS <= maxAmplitude;

            // 2. 周期点火放量 (Volume Ignition): 考察窗口最新K线及前 strictVolWindow 根K线
            const winBars = Math.max(1, strictVolWindow);
            const winStart = Math.max(0, idx - winBars + 1);
            const baseVolStart = Math.max(0, winStart - 20);
            const baseVolSlice = volumes.slice(baseVolStart, winStart);
            const avgBaseVol = baseVolSlice.length > 0 ? (baseVolSlice.reduce((a, b) => a + b, 0) / baseVolSlice.length) : (volumes[winStart] || 1);

            // 做多：考察窗口 [winStart, idx] 以及信号K线 targetIdxL 的最大放量倍数与最大单根成交额(USDT)
            let maxVolRatioL = 0;
            let maxQuoteVolL = 0;
            for (let w = winStart; w <= idx; w++) {
                const cVol = volumes[w] || 0;
                const cQuote = (closes[w] || 0) * cVol;
                const r = avgBaseVol > 0 ? cVol / avgBaseVol : 0;
                if (r > maxVolRatioL) maxVolRatioL = r;
                if (cQuote > maxQuoteVolL) maxQuoteVolL = cQuote;
            }
            if (targetIdxL < winStart) {
                const tVolL = volumes[targetIdxL] || 0;
                const tQuoteL = (closes[targetIdxL] || 0) * tVolL;
                const trL = avgBaseVol > 0 ? tVolL / avgBaseVol : 0;
                if (trL > maxVolRatioL) maxVolRatioL = trL;
                if (tQuoteL > maxQuoteVolL) maxQuoteVolL = tQuoteL;
            }

            // 🐉【龙抬头防伪双轨制 - 做多】
            // 轨 1：单根爆发放量 (>= volMultiplier)
            const isSingleExplosionL = maxVolRatioL >= Math.max(0.1, volMultiplier);
            // 轨 2：连续 N 根温和阶梯递增放量 (龙抬头)
            let isConsecutiveRisingL = false;
            if (enableConsecutiveVolRise) {
                const checkVolStartL = Math.max(consecutiveVolBars - 1, Math.min(winStart, targetIdxL));
                for (let w = checkVolStartL; w <= idx; w++) {
                    let isStepOk = true;
                    for (let step = 0; step < consecutiveVolBars - 1; step++) {
                        const curBar = w - step;
                        const prevBar = curBar - 1;
                        const curV = volumes[curBar] || 0;
                        const prevV = volumes[prevBar] || 0;
                        if (!(curV > prevV * 1.02 && curV >= avgBaseVol * 1.2 && prevV >= avgBaseVol * 0.9)) {
                            isStepOk = false;
                            break;
                        }
                    }
                    if (isStepOk) {
                        isConsecutiveRisingL = true;
                        break;
                    }
                }
            }
            const isVolIgnitedL = isSingleExplosionL || isConsecutiveRisingL;
            const volValidL = isVolIgnitedL && (strictMinQuoteVolume <= 0 || maxQuoteVolL >= strictMinQuoteVolume);

            // 做空：考察窗口 [winStart, idx] 以及信号K线 targetIdxS 的最大放量倍数与最大单根成交额(USDT)
            let maxVolRatioS = 0;
            let maxQuoteVolS = 0;
            for (let w = winStart; w <= idx; w++) {
                const cVol = volumes[w] || 0;
                const cQuote = (closes[w] || 0) * cVol;
                const r = avgBaseVol > 0 ? cVol / avgBaseVol : 0;
                if (r > maxVolRatioS) maxVolRatioS = r;
                if (cQuote > maxQuoteVolS) maxQuoteVolS = cQuote;
            }
            if (targetIdxS < winStart) {
                const tVolS = volumes[targetIdxS] || 0;
                const tQuoteS = (closes[targetIdxS] || 0) * tVolS;
                const trS = avgBaseVol > 0 ? tVolS / avgBaseVol : 0;
                if (trS > maxVolRatioS) maxVolRatioS = trS;
                if (tQuoteS > maxQuoteVolS) maxQuoteVolS = tQuoteS;
            }

            // 🐉【龙抬头防伪双轨制 - 做空】
            // 轨 1：单根爆发放量 (>= volMultiplier)
            const isSingleExplosionS = maxVolRatioS >= Math.max(0.1, volMultiplier);
            // 轨 2：连续 N 根温和阶梯递增放量 (龙抬头)
            let isConsecutiveRisingS = false;
            if (enableConsecutiveVolRise) {
                const checkVolStartS = Math.max(consecutiveVolBars - 1, Math.min(winStart, targetIdxS));
                for (let w = checkVolStartS; w <= idx; w++) {
                    let isStepOk = true;
                    for (let step = 0; step < consecutiveVolBars - 1; step++) {
                        const curBar = w - step;
                        const prevBar = curBar - 1;
                        const curV = volumes[curBar] || 0;
                        const prevV = volumes[prevBar] || 0;
                        if (!(curV > prevV * 1.02 && curV >= avgBaseVol * 1.2 && prevV >= avgBaseVol * 0.9)) {
                            isStepOk = false;
                            break;
                        }
                    }
                    if (isStepOk) {
                        isConsecutiveRisingS = true;
                        break;
                    }
                }
            }
            const isVolIgnitedS = isSingleExplosionS || isConsecutiveRisingS;
            const volValidS = isVolIgnitedS && (strictMinQuoteVolume <= 0 || maxQuoteVolS >= strictMinQuoteVolume);

            // Calculate body ratio for targetIdxL and targetIdxS
            const cHighL = highs[targetIdxL];
            const cLowL = lows[targetIdxL];
            const cCloseL = closes[targetIdxL];
            const cOpenL = opens[targetIdxL];
            const cCandleRangeL = cHighL - cLowL;
            const cIsLongL = cCloseL >= cOpenL;
            let bodyRatioL = 0;
            if (cCandleRangeL > 0) {
                bodyRatioL = (cIsLongL ? (cCloseL - cOpenL) : (cOpenL - cCloseL)) / cCandleRangeL * 100;
            }

            const cHighS = highs[targetIdxS];
            const cLowS = lows[targetIdxS];
            const cCloseS = closes[targetIdxS];
            const cOpenS = opens[targetIdxS];
            const cCandleRangeS = cHighS - cLowS;
            const cIsLongS = cCloseS >= cOpenS;
            let bodyRatioS = 0;
            if (cCandleRangeS > 0) {
                bodyRatioS = (cIsLongS ? (cCloseS - cOpenS) : (cOpenS - cCloseS)) / cCandleRangeS * 100;
            }

            const bodyValidL = bodyRatioL >= minBodyRatio;
            const bodyValidS = bodyRatioS >= minBodyRatio;



            // 规则独立开关提取
            const reqCandle = config.requireCandleCross !== undefined ? config.requireCandleCross : (config.requireCrossing ?? true);
            // reqMa already extracted above
            const reqAlign = config.requireAlignment ?? false;
            const reqFirstMaOnly = config.requireFirstMaCrossOnly ?? false;

            // 🔒 核心方向门禁（收紧）：
            // 做多信号要求当根均线至少处于 EMA10 > EMA20 且 EMA10 > EMA30 的多头向好状态（绝不允许在 EMA10 已下穿 EMA20 的死叉拐头途中触发做多）
            // 做空信号要求当根均线至少处于 EMA10 < EMA20 且 EMA10 < EMA30 的空头向好状态
            const directionGuardL = e10 > e20 && (e30 === null || e10 > e30);
            const directionGuardS = e10 < e20 && (e30 === null || e10 < e30);

            // 🔒 严格过滤条件 (严格趋势/严格过滤)：振幅范围、放量倍数与实体比例
            const strictOkL = !strictFiltering || (ampValidL && volValidL && bodyValidL);
            const strictOkS = !strictFiltering || (ampValidS && volValidS && bodyValidS);

            const maCrossValid10x30L = isMaCross10x30Long && (!reqFirstMaOnly || isFirstMaCross10x30Long) && !conflictL && strictOkL && directionGuardL && (maCrossConfirmedIdx10x30L !== null);
            const maCrossValid4CandleL = isMaCross4CandleLong && (!reqFirstMaOnly || isFirstMaCross4CandleLong) && !conflictL && strictOkL && (maCrossConfirmedIdx4CandleL !== null);
            const maCrossValidL = maCrossValid10x30L || maCrossValid4CandleL;

            const maCrossValid10x30S = isMaCross10x30Short && (!reqFirstMaOnly || isFirstMaCross10x30Short) && !conflictS && strictOkS && directionGuardS && (maCrossConfirmedIdx10x30S !== null);
            const maCrossValid4CandleS = isMaCross4CandleShort && (!reqFirstMaOnly || isFirstMaCross4CandleShort) && !conflictS && strictOkS && (maCrossConfirmedIdx4CandleS !== null);
            const maCrossValidS = maCrossValid10x30S || maCrossValid4CandleS;

            const isMa4CandleOnlyHitL = maCrossValid4CandleL && !maCrossValid10x30L;
            const isMa4CandleOnlyHitS = maCrossValid4CandleS && !maCrossValid10x30S;

            // 各条件独立有效性计算（单根 K 线收盘同时穿越 4 根 EMA 自身已具备方向确认，不额外被 EMA10>20/30 阻断）
            const crossingValidL = isCandleCrossLong && !conflictL && strictOkL;
            const crossingValidS = isCandleCrossShort && !conflictS && strictOkS;

            const divergenceStrictValidL = divergenceValidL && strictOkL;
            const divergenceStrictValidS = divergenceValidS && strictOkS && isAlignedShort;

            let patternMatchedL = false;
            let patternMatchedS = false;
            const logicMode = config.crossingDivergenceLogic || 'AND';

            // 🔒 [USER MANDATORY RULE - 先穿越后等待发散模式 (WAIT MODE)]
            let isWaitPendingL = false;
            let waitElapsedL = 0;
            let waitTotalL = 0;

            let isWaitPendingS = false;
            let waitElapsedS = 0;
            let waitTotalS = 0;

            if (logicMode === 'WAIT') {
                const waitBars = Math.max(1, config.waitDivergenceBars ?? 5);

                const hasCrossL = (reqCandle && isCandleCrossLong) || (reqMa && isMaCrossLong);
                const hasCrossS = (reqCandle && isCandleCrossShort) || (reqMa && isMaCrossShort);

                // 做多：当前发生穿越且已收盘收阳，向后等待发散
                if (hasCrossL && crossingIsBullish && !conflictL && strictOkL && directionGuardL) {
                    const elapsedBars = idx - checkIdx;
                    if (elapsedBars <= waitBars) {
                        let waitDivergenceFoundL = false;
                        let waitDivergenceIdxL = checkIdx;

                        const maxForwardIdx = Math.min(idx - 1, checkIdx + waitBars);
                        for (let fIdx = checkIdx; fIdx <= maxForwardIdx; fIdx++) {
                            const fE10 = getEmaVal(ema10, fIdx, 10);
                            const fE20 = getEmaVal(ema20, fIdx, 20);
                            const fE30 = getEmaVal(ema30, fIdx, 30);
                            const fE40 = getEmaVal(ema40, fIdx, 40);

                            if (fE10 === null || fE20 === null || fE10 <= fE20 || (fE30 !== null && fE10 <= fE30)) {
                                if (fIdx > checkIdx) break;
                            }

                            const isBulldiv = fE10 !== null && fE20 !== null && fE10 > fE20 &&
                                (fE30 === null || fE20 > fE30) &&
                                (fE40 === null || (fE30 !== null && fE30 > fE40));

                            const waitAlignL = validateFinalSignalCandleAlignment({
                                direction: 'LONG',
                                open: opens[fIdx],
                                close: closes[fIdx],
                                initialSignalClose: closes[checkIdx],
                                requireDisplacementFromInitial: fIdx > checkIdx,
                            });
                            if (isBulldiv && waitAlignL.passed && (idx - fIdx > 0)) {
                                const fRangeL = highs[fIdx] - lows[fIdx];
                                const fBodyRatioL = fRangeL > 0 ? (closes[fIdx] - opens[fIdx]) / fRangeL * 100 : 0;
                                if (strictFiltering && fBodyRatioL < minBodyRatio) {
                                    continue;
                                }
                                waitDivergenceFoundL = true;
                                waitDivergenceIdxL = fIdx;
                                break;
                            }
                        }

                        if (waitDivergenceFoundL) {
                            targetIdxL = waitDivergenceIdxL;
                            patternMatchedL = true;
                            isWaitPendingL = false;
                        } else {
                            let isNotDeadCrossed = true;
                            for (let f = checkIdx; f <= idx; f++) {
                                const fE10 = getEmaVal(ema10, f, 10);
                                const fE20 = getEmaVal(ema20, f, 20);
                                const fE30 = getEmaVal(ema30, f, 30);
                                if (fE10 === null || fE20 === null || fE10 <= fE20 || (fE30 !== null && fE10 <= fE30)) {
                                    isNotDeadCrossed = false;
                                    break;
                                }
                            }

                            if (isNotDeadCrossed) {
                                targetIdxL = checkIdx;
                                patternMatchedL = true;
                                isWaitPendingL = true;
                                waitElapsedL = elapsedBars;
                                waitTotalL = waitBars;
                            }
                        }
                    }
                }

                // 做空：当前发生穿越且已收盘收阴，向后等待发散
                if (hasCrossS && crossingIsBearish && !conflictS && strictOkS && directionGuardS) {
                    const elapsedBars = idx - checkIdx;
                    if (elapsedBars <= waitBars) {
                        let waitDivergenceFoundS = false;
                        let waitDivergenceIdxS = checkIdx;

                        const maxForwardIdx = Math.min(idx - 1, checkIdx + waitBars);
                        for (let fIdx = checkIdx; fIdx <= maxForwardIdx; fIdx++) {
                            const fE10 = getEmaVal(ema10, fIdx, 10);
                            const fE20 = getEmaVal(ema20, fIdx, 20);
                            const fE30 = getEmaVal(ema30, fIdx, 30);
                            const fE40 = getEmaVal(ema40, fIdx, 40);

                            if (fE10 === null || fE20 === null || fE10 >= fE20 || (fE30 !== null && fE10 >= fE30)) {
                                if (fIdx > checkIdx) break;
                            }

                            const isBearDiv = fE10 !== null && fE20 !== null && fE10 < fE20 &&
                                (fE30 === null || fE20 < fE30) &&
                                (fE40 === null || (fE30 !== null && fE30 < fE40));

                            const waitAlignS = validateFinalSignalCandleAlignment({
                                direction: 'SHORT',
                                open: opens[fIdx],
                                close: closes[fIdx],
                                initialSignalClose: closes[checkIdx],
                                requireDisplacementFromInitial: fIdx > checkIdx,
                            });
                            if (isBearDiv && waitAlignS.passed && (idx - fIdx > 0)) {
                                const fRangeS = highs[fIdx] - lows[fIdx];
                                const fBodyRatioS = fRangeS > 0 ? (opens[fIdx] - closes[fIdx]) / fRangeS * 100 : 0;
                                if (strictFiltering && fBodyRatioS < minBodyRatio) {
                                    continue;
                                }
                                waitDivergenceFoundS = true;
                                waitDivergenceIdxS = fIdx;
                                break;
                            }
                        }

                        if (waitDivergenceFoundS) {
                            targetIdxS = waitDivergenceIdxS;
                            patternMatchedS = true;
                            isWaitPendingS = false;
                        } else {
                            let isNotGoldenCrossed = true;
                            for (let f = checkIdx; f <= idx; f++) {
                                const fE10 = getEmaVal(ema10, f, 10);
                                const fE20 = getEmaVal(ema20, f, 20);
                                const fE30 = getEmaVal(ema30, f, 30);
                                if (fE10 === null || fE20 === null || fE10 >= fE20 || (fE30 !== null && fE10 >= fE30)) {
                                    isNotGoldenCrossed = false;
                                    break;
                                }
                            }

                            if (isNotGoldenCrossed) {
                                targetIdxS = checkIdx;
                                patternMatchedS = true;
                                isWaitPendingS = true;
                                waitElapsedS = elapsedBars;
                                waitTotalS = waitBars;
                            }
                        }
                    }
                }
            } else if (logicMode === 'OR') {
                let matchL = false;
                let matchS = false;
                // 由独立 9 宫格+折叠等待区接管的分支由下方专属模块评估，此处保留传统主循环分支（均线发散等）
                if (reqCandle && !isCandleRangeStandaloneFlow) { matchL = matchL || crossingValidL; matchS = matchS || crossingValidS; }
                if (reqMaEffectiveEntry && !isEma4CandleStandaloneFlow && enableSingleK4EmaEntry && !enableEma10x30Entry) {
                    matchL = matchL || maCrossValid4CandleL;
                    matchS = matchS || maCrossValid4CandleS;
                }
                if (reqAlign) { matchL = matchL || divergenceStrictValidL; matchS = matchS || divergenceStrictValidS; }
                if (!reqCandle && !reqMaEffectiveEntry && !reqAlign) {
                    matchL = strictOkL && !conflictL && isAlignedLong && crossingIsBullish;
                    matchS = strictOkS && !conflictS && isAlignedShort && crossingIsBearish;
                }
                patternMatchedL = matchL;
                patternMatchedS = matchS;
            } else {
                // AND (全套共振)
                let matchL = true;
                let matchS = true;
                let countActive = 0;
                if (reqCandle) { matchL = matchL && crossingValidL; matchS = matchS && crossingValidS; countActive++; }
                if (reqMaEffectiveEntry) { matchL = matchL && maCrossValidL; matchS = matchS && maCrossValidS; countActive++; }
                if (reqAlign) { matchL = matchL && divergenceStrictValidL; matchS = matchS && divergenceStrictValidS; countActive++; }
                if ((isCandleRangeStandaloneFlow || (isEma4CandleStandaloneFlow && !enableEma10x30Entry)) && !reqAlign && !(reqCandle && reqMaEffectiveEntry)) {
                    // 单项独立模式（未勾选均线发散且非多条件AND）统一交由下方专属 9 宫格+折叠等待区评估
                    matchL = false;
                    matchS = false;
                } else if (countActive === 0) {
                    matchL = strictOkL && !conflictL && isAlignedLong && crossingIsBullish;
                    matchS = strictOkS && !conflictS && isAlignedShort && crossingIsBearish;
                }
                patternMatchedL = matchL;
                patternMatchedS = matchS;
            }

            // (折叠等待区已完全收口至下方专属区块，带 isPreWaitEma30: true 标记隔离，绝不混入正式主池)

            // 🔒 [USER MANDATORY RULE] 做多与做空方向守卫：若要求均线发散必须严格满足四线发散，否则单K穿4线由收盘穿4线确认，其余满足同向守卫
            const isFourEmaCandleHitL = (reqCandle && crossingValidL) || (reqMaEffectiveEntry && maCrossValid4CandleL);
            const isFourEmaCandleHitS = (reqCandle && crossingValidS) || (reqMaEffectiveEntry && maCrossValid4CandleS);
            const alignOkOrOverrideL = reqAlign
                ? (logicMode === 'OR' ? (isAlignedLong || isFourEmaCandleHitL || (reqMaEffectiveEntry && maCrossValidL)) : isAlignedLong)
                : (isFourEmaCandleHitL || directionGuardL);
            const alignOkOrOverrideS = reqAlign
                ? (logicMode === 'OR' ? (isAlignedShort || isFourEmaCandleHitS || (reqMaEffectiveEntry && maCrossValidS)) : isAlignedShort)
                : (isFourEmaCandleHitS || directionGuardS);
            patternMatchedL = patternMatchedL && alignOkOrOverrideL;
            patternMatchedS = patternMatchedS && alignOkOrOverrideS;

            // 🔒 [USER MANDATORY RULE] 若开启“发散回溯穿越”开关，所有信号必须严格经过方向性穿越校验过滤
            if (enableDivergenceCrossCheck && config.requireAlignment && logicMode !== 'OR') {
                patternMatchedL = patternMatchedL && crossedAllL;
                patternMatchedS = patternMatchedS && crossedAllS;
            } else if (enableDivergenceCrossCheck && config.requireAlignment && logicMode === 'OR' && !isFourEmaCandleHitL && !(reqMaEffectiveEntry && maCrossValidL)) {
                patternMatchedL = patternMatchedL && crossedAllL;
            }
            if (enableDivergenceCrossCheck && config.requireAlignment && logicMode === 'OR' && !isFourEmaCandleHitS && !(reqMaEffectiveEntry && maCrossValidS)) {
                patternMatchedS = patternMatchedS && crossedAllS;
            }

            // 🔒 [USER MANDATORY RULE - 收盘确认] 做多信号K线必须是已收盘阳线，做空信号K线必须是已收盘阴线；等待挂起状态直接放行进入等待折叠区
            let isValidL = false;
            let isPendingGrayL = false;
            if (patternMatchedL) {
                const targetCloseL = closes[targetIdxL];
                const targetOpenL = opens[targetIdxL];
                const targetLagL = idx - targetIdxL;

                // 只有已收盘的K线 (targetLagL > 0) 且收阳方可确立为正式信号K线；等待折叠直接确立
                if (isWaitPendingL || (targetLagL > 0 && targetCloseL > targetOpenL)) {
                    isValidL = true;
                    isPendingGrayL = false;
                } else {
                    isValidL = false;
                    isPendingGrayL = false;
                }
            }

            let isValidS = false;
            let isPendingGrayS = false;
            if (patternMatchedS) {
                const targetCloseS = closes[targetIdxS];
                const targetOpenS = opens[targetIdxS];
                const targetLagS = idx - targetIdxS;

                // 只有已收盘的K线 (targetLagS > 0) 且收阴方可确立为正式信号K线；等待折叠直接确立
                if (isWaitPendingS || (targetLagS > 0 && targetCloseS < targetOpenS)) {
                    isValidS = true;
                    isPendingGrayS = false;
                } else {
                    isValidS = false;
                    isPendingGrayS = false;
                }
            }

            const needStrictAlignL = reqAlign ? (logicMode !== 'OR' || !(reqMaEffectiveEntry && maCrossValidL)) : (!reqCandle && !reqMaEffectiveEntry);
            // 判定是否为纯“K线穿越 / 单K穿4线”命中（不强制当根 EMA10 已站上 EMA20/30/40）
            const isPureCandleCrossL =
                (reqCandle && crossingValidL && ((!reqMaEffectiveEntry && !reqAlign) || (logicMode === 'OR' && !(reqMaEffectiveEntry && maCrossValid10x30L) && !(reqAlign && divergenceStrictValidL)))) ||
                (reqMaEffectiveEntry && isMa4CandleOnlyHitL && (!reqAlign || (logicMode === 'OR' && !divergenceStrictValidL)));
            const originIdxL =
                reqMaEffectiveEntry && isMaCrossLong && maCrossConfirmedIdxL !== null
                    ? checkIdx
                    : divergenceValidL && targetIdxL === divConfirmedIdxL && !isWaitPendingL
                        ? divOriginIdxL
                        : checkIdx;
            const initialSignalCloseL =
                reqMaEffectiveEntry && isMaCrossLong && maCrossConfirmedIdxL !== null
                    ? (maCrossBarCloseL ?? closes[checkIdx])
                    : divergenceValidL && targetIdxL === divConfirmedIdxL && !isWaitPendingL
                        ? (divInitialCloseL ?? closes[divOriginIdxL])
                        : closes[checkIdx];
            const triggerBarTimeL = getCandleCloseTime(originIdxL, timestamps, tf);

            if (isValidL) {
                if (!isWaitPendingL) {
                    const finalAlignL = validateFinalSignalCandleAlignment({
                        direction: 'LONG',
                        open: opens[targetIdxL],
                        close: closes[targetIdxL],
                        initialSignalClose: initialSignalCloseL,
                        requireDisplacementFromInitial: targetIdxL > originIdxL,
                    });
                    const targetE10L = getEmaVal(ema10, targetIdxL, 10);
                    const targetE20L = getEmaVal(ema20, targetIdxL, 20);
                    const targetE30L = getEmaVal(ema30, targetIdxL, 30);
                    const targetE40L = getEmaVal(ema40, targetIdxL, 40);
                    const isOutermostL =
                        isPureCandleCrossL ||
                        (targetE10L !== null && targetE20L !== null && targetE30L !== null && targetE40L !== null &&
                        targetE10L > targetE20L && targetE10L > targetE30L && targetE10L > targetE40L);
                    const isSeqAlignL = isPureCandleCrossL || !needStrictAlignL || (targetE20L !== null && targetE30L !== null && targetE40L !== null && targetE20L > targetE30L && targetE30L > targetE40L);
                    if (!isOutermostL || !isSeqAlignL || !finalAlignL.passed) {
                        isValidL = false;
                    }
                }
                if (isValidL && !isPureCandleCrossL) {
                    for (let f = targetIdxL + 1; f <= idx - 1; f++) {
                        const fE10 = getEmaVal(ema10, f, 10);
                        const fE20 = getEmaVal(ema20, f, 20);
                        const fE30 = getEmaVal(ema30, f, 30);
                        const fE40 = getEmaVal(ema40, f, 40);
                        if (
                            fE10 !== null &&
                            ((fE20 !== null && fE10 <= fE20) || (fE30 !== null && fE10 <= fE30) || (fE40 !== null && fE10 <= fE40))
                        ) {
                            isValidL = false;
                            break;
                        }
                    }
                } else if (isValidL && isPureCandleCrossL) {
                    for (let f = targetIdxL + 1; f <= idx - 1; f++) {
                        const fE10 = getEmaVal(ema10, f, 10);
                        const fE20 = getEmaVal(ema20, f, 20);
                        const fE30 = getEmaVal(ema30, f, 30);
                        const fE40 = getEmaVal(ema40, f, 40);
                        if (fE10 !== null && fE20 !== null && fE30 !== null && fE40 !== null) {
                            const oppCross = reqCandle ? checkRangeCandleCross4Ema(f, 'SHORT') : checkStrictCandleCross4Ema(f, 'SHORT');
                            if (closes[f] < Math.min(fE10, fE20, fE30, fE40) || oppCross) {
                                isValidL = false;
                                break;
                            }
                        }
                    }
                }
            }

            const needStrictAlignS = reqAlign ? (logicMode !== 'OR' || !(reqMaEffectiveEntry && maCrossValidS)) : (!reqCandle && !reqMaEffectiveEntry);
            const isPureCandleCrossS =
                (reqCandle && crossingValidS && ((!reqMaEffectiveEntry && !reqAlign) || (logicMode === 'OR' && !(reqMaEffectiveEntry && maCrossValid10x30S) && !(reqAlign && divergenceStrictValidS)))) ||
                (reqMaEffectiveEntry && isMa4CandleOnlyHitS && (!reqAlign || (logicMode === 'OR' && !divergenceStrictValidS)));
            const originIdxS =
                reqMa && isMaCrossShort && maCrossConfirmedIdxS !== null
                    ? checkIdx
                    : divergenceValidS && targetIdxS === divConfirmedIdxS && !isWaitPendingS
                        ? divOriginIdxS
                        : checkIdx;
            const initialSignalCloseS =
                reqMa && isMaCrossShort && maCrossConfirmedIdxS !== null
                    ? (maCrossBarCloseS ?? closes[checkIdx])
                    : divergenceValidS && targetIdxS === divConfirmedIdxS && !isWaitPendingS
                        ? (divInitialCloseS ?? closes[divOriginIdxS])
                        : closes[checkIdx];
            const triggerBarTimeS = getCandleCloseTime(originIdxS, timestamps, tf);

            if (isValidS) {
                if (!isWaitPendingS) {
                    const finalAlignS = validateFinalSignalCandleAlignment({
                        direction: 'SHORT',
                        open: opens[targetIdxS],
                        close: closes[targetIdxS],
                        initialSignalClose: initialSignalCloseS,
                        requireDisplacementFromInitial: targetIdxS > originIdxS,
                    });
                    const targetE10S = getEmaVal(ema10, targetIdxS, 10);
                    const targetE20S = getEmaVal(ema20, targetIdxS, 20);
                    const targetE30S = getEmaVal(ema30, targetIdxS, 30);
                    const targetE40S = getEmaVal(ema40, targetIdxS, 40);
                    const isOutermostS =
                        isPureCandleCrossS ||
                        (targetE10S !== null && targetE20S !== null && targetE30S !== null && targetE40S !== null &&
                        targetE10S < targetE20S && targetE10S < targetE30S && targetE10S < targetE40S);
                    const isSeqAlignS = isPureCandleCrossS || !needStrictAlignS || (targetE20S !== null && targetE30S !== null && targetE40S !== null && targetE20S < targetE30S && targetE30S < targetE40S);
                    if (!isOutermostS || !isSeqAlignS || !finalAlignS.passed) {
                        isValidS = false;
                    }
                }
                if (isValidS && !isPureCandleCrossS) {
                    for (let f = targetIdxS + 1; f <= idx - 1; f++) {
                        const fE10 = getEmaVal(ema10, f, 10);
                        const fE20 = getEmaVal(ema20, f, 20);
                        const fE30 = getEmaVal(ema30, f, 30);
                        const fE40 = getEmaVal(ema40, f, 40);
                        if (
                            fE10 !== null &&
                            ((fE20 !== null && fE10 >= fE20) || (fE30 !== null && fE10 >= fE30) || (fE40 !== null && fE10 >= fE40))
                        ) {
                            isValidS = false;
                            break;
                        }
                    }
                } else if (isValidS && isPureCandleCrossS) {
                    for (let f = targetIdxS + 1; f <= idx - 1; f++) {
                        const fE10 = getEmaVal(ema10, f, 10);
                        const fE20 = getEmaVal(ema20, f, 20);
                        const fE30 = getEmaVal(ema30, f, 30);
                        const fE40 = getEmaVal(ema40, f, 40);
                        if (fE10 !== null && fE20 !== null && fE30 !== null && fE40 !== null) {
                            const oppCross = reqCandle ? checkRangeCandleCross4Ema(f, 'LONG') : checkStrictCandleCross4Ema(f, 'LONG');
                            if (closes[f] > Math.max(fE10, fE20, fE30, fE40) || oppCross) {
                                isValidS = false;
                                break;
                            }
                        }
                    }
                }
            }

            if (isValidL) {
                // 🔒 [STRICT RE-CHECK]: 对最终标记确立的信号K线 (targetIdxL) 终极核验完整 9 宫格规则与 K线穿越 EMA10/20/30/40 反向排列过滤
                const finalRangeL = highs[targetIdxL] - lows[targetIdxL];
                const finalAmpL = opens[targetIdxL] > 0 ? (finalRangeL / opens[targetIdxL]) * 100 : 0;
                const finalIsLongL = closes[targetIdxL] >= opens[targetIdxL];
                let finalBodyRatioL = 0;
                if (finalRangeL > 0) {
                    finalBodyRatioL = (finalIsLongL ? (closes[targetIdxL] - opens[targetIdxL]) : (opens[targetIdxL] - closes[targetIdxL])) / finalRangeL * 100;
                }
                const finalBodyValidL = finalBodyRatioL >= minBodyRatio;
                const finalAmpValidL = finalAmpL >= squeezeThreshold && finalAmpL <= maxAmplitude;

                const tE10L = getEmaVal(ema10, targetIdxL, 10);
                const tE20L = getEmaVal(ema20, targetIdxL, 20);
                const tE30L = getEmaVal(ema30, targetIdxL, 30);
                const tE40L = getEmaVal(ema40, targetIdxL, 40);
                const curIdxE10L = getEmaVal(ema10, idx, 10);
                const curIdxE20L = getEmaVal(ema20, idx, 20);
                const curIdxE30L = getEmaVal(ema30, idx, 30);
                const curIdxE40L = getEmaVal(ema40, idx, 40);

                const isCandleCrossInvolvedL = reqCandle && crossingValidL;
                const candleEma4TargetPassL = !isCandleCrossInvolvedL || validateCandleCrossEma4Alignment({
                    direction: 'LONG',
                    open: opens[targetIdxL],
                    close: closes[targetIdxL],
                    ema10: tE10L,
                    ema20: tE20L,
                    ema30: tE30L,
                    ema40: tE40L,
                    klineCount: closes.length,
                }).passed;
                const candleEma4CurPassL = !isCandleCrossInvolvedL || validateCandleCrossEma4Alignment({
                    direction: 'LONG',
                    open: opens[idx],
                    close: closes[idx],
                    ema10: curIdxE10L,
                    ema20: curIdxE20L,
                    ema30: curIdxE30L,
                    ema40: curIdxE40L,
                    klineCount: closes.length,
                }).passed;

                const strictMainL = (!strictFiltering || isWaitPendingL)
                    ? { passed: true }
                    : evaluateStrictRules({
                        symbol,
                        timeframe: tf,
                        direction: 'LONG',
                        config,
                        scanConfig,
                        ampPct: finalAmpL,
                        bodyPct: finalBodyRatioL,
                        volValid: isVolIgnitedL,
                        maxVolRatio: maxVolRatioL,
                        maxQuoteVol: maxQuoteVolL,
                        isConsecutiveRising: isConsecutiveRisingL,
                        closePrice: closes[targetIdxL],
                        ema10: tE10L ?? undefined,
                        ema20: tE20L ?? undefined,
                    });

                if (!candleEma4TargetPassL || !candleEma4CurPassL || (strictFiltering && (!finalBodyValidL || !finalAmpValidL || !volValidL || !strictMainL.passed))) {
                    isValidL = false;
                } else {
                    const signalLagL = idx - targetIdxL;
                    // 🔒 [收盘确立时刻]：记录K线收盘闭合的瞬间，杜绝在开盘时就记录老旧时间戳
                    const signalTimeL = getCandleCloseTime(targetIdxL, timestamps, tf);
                    const targetAlignedLong = (tE10L !== null && tE20L !== null && tE30L !== null && tE40L !== null)
                        ? (tE10L > tE20L && tE20L > tE30L && tE30L > tE40L)
                        : isAlignedLong;
                    const sourcesL: TriggerSourceType[] = [];
                    if (reqMaEffectiveEntry && maCrossValidL) sourcesL.push('ema_cross');
                    if (reqCandle && crossingValidL) sourcesL.push('candle_range');
                    if (reqAlign && !isWaitPendingL && targetAlignedLong) sourcesL.push('ema_divergence');
                    else if (!reqCandle && !reqMaEffectiveEntry && !reqAlign && targetAlignedLong) sourcesL.push('ema_divergence');
                    const crossTypeL = (reqMaEffectiveEntry && maCrossValidL)
                        ? (maCrossValid10x30L ? 'ema10_30' : 'ema4_candle')
                        : ((reqCandle && crossingValidL) ? 'candle_range' : undefined);
                    longSignals.push({ 
                        lag: signalLagL, 
                        direction: 'LONG', 
                        amp: finalAmpL, 
                        time: signalTimeL, 
                        bodyRatio: finalBodyRatioL, 
                        isAligned: targetAlignedLong,
                        isCandleCrossed: reqCandle ? crossingValidL : false,
                        isMaCrossed: reqMaEffectiveEntry ? maCrossValidL : false,
                        isFirstMaCross: isFirstMaCrossLong,
                        ampValid: finalAmpValidL,
                        volValid: volValidL,
                        maxVolRatio: maxVolRatioL,
                        maxQuoteVol: maxQuoteVolL,
                        isConsecutiveRising: isConsecutiveRisingL,
                        bodyValid: finalBodyValidL,
                        isClosed: true,
                        isPendingGray: false,
                        isWaitDivergencePending: isWaitPendingL,
                        waitElapsedBars: waitElapsedL,
                        waitTotalBars: waitTotalL,
                        isPriorReverseFound: isPriorReverseFoundL,
                        priorReverseType: priorReverseTypeL,
                        initialSignalClose: initialSignalCloseL,
                        crossBarClose: maCrossBarCloseL ?? initialSignalCloseL,
                        triggerBarTime: triggerBarTimeL,
                        crossType: crossTypeL,
                        triggerSources: normalizeTriggerSources(sourcesL),
                        kHigh: highs[targetIdxL],
                        kLow: lows[targetIdxL],
                        kClose: closes[targetIdxL],
                        kOpen: opens[targetIdxL]
                    });
                }
            }

            if (isValidS) {
                // 🔒 [STRICT RE-CHECK]: 对最终标记确立的信号K线 (targetIdxS) 终极核验完整 9 宫格规则与 K线穿越 EMA10/20/30/40 反向排列过滤
                const finalRangeS = highs[targetIdxS] - lows[targetIdxS];
                const finalAmpS = opens[targetIdxS] > 0 ? (finalRangeS / opens[targetIdxS]) * 100 : 0;
                const finalIsLongS = closes[targetIdxS] >= opens[targetIdxS];
                let finalBodyRatioS = 0;
                if (finalRangeS > 0) {
                    finalBodyRatioS = (finalIsLongS ? (closes[targetIdxS] - opens[targetIdxS]) : (opens[targetIdxS] - closes[targetIdxS])) / finalRangeS * 100;
                }
                const finalBodyValidS = finalBodyRatioS >= minBodyRatio;
                const finalAmpValidS = finalAmpS >= squeezeThreshold && finalAmpS <= maxAmplitude;

                const tE10S = getEmaVal(ema10, targetIdxS, 10);
                const tE20S = getEmaVal(ema20, targetIdxS, 20);
                const tE30S = getEmaVal(ema30, targetIdxS, 30);
                const tE40S = getEmaVal(ema40, targetIdxS, 40);
                const curIdxE10S = getEmaVal(ema10, idx, 10);
                const curIdxE20S = getEmaVal(ema20, idx, 20);
                const curIdxE30S = getEmaVal(ema30, idx, 30);
                const curIdxE40S = getEmaVal(ema40, idx, 40);

                const isCandleCrossInvolvedS = reqCandle && crossingValidS;
                const candleEma4TargetPassS = !isCandleCrossInvolvedS || validateCandleCrossEma4Alignment({
                    direction: 'SHORT',
                    open: opens[targetIdxS],
                    close: closes[targetIdxS],
                    ema10: tE10S,
                    ema20: tE20S,
                    ema30: tE30S,
                    ema40: tE40S,
                    klineCount: closes.length,
                }).passed;
                const candleEma4CurPassS = !isCandleCrossInvolvedS || validateCandleCrossEma4Alignment({
                    direction: 'SHORT',
                    open: opens[idx],
                    close: closes[idx],
                    ema10: curIdxE10S,
                    ema20: curIdxE20S,
                    ema30: curIdxE30S,
                    ema40: curIdxE40S,
                    klineCount: closes.length,
                }).passed;

                const strictMainS = (!strictFiltering || isWaitPendingS)
                    ? { passed: true }
                    : evaluateStrictRules({
                        symbol,
                        timeframe: tf,
                        direction: 'SHORT',
                        config,
                        scanConfig,
                        ampPct: finalAmpS,
                        bodyPct: finalBodyRatioS,
                        volValid: isVolIgnitedS,
                        maxVolRatio: maxVolRatioS,
                        maxQuoteVol: maxQuoteVolS,
                        isConsecutiveRising: isConsecutiveRisingS,
                        closePrice: closes[targetIdxS],
                        ema10: tE10S ?? undefined,
                        ema20: tE20S ?? undefined,
                    });

                if (!candleEma4TargetPassS || !candleEma4CurPassS || (strictFiltering && (!finalBodyValidS || !finalAmpValidS || !volValidS || !strictMainS.passed))) {
                    isValidS = false;
                } else {
                    const signalLagS = idx - targetIdxS;
                    // 🔒 [收盘确立时刻]：记录K线收盘闭合的瞬间，杜绝在开盘时就记录老旧时间戳
                    const signalTimeS = getCandleCloseTime(targetIdxS, timestamps, tf);
                    const targetAlignedShort = (tE10S !== null && tE20S !== null && tE30S !== null && tE40S !== null)
                        ? (tE10S < tE20S && tE20S < tE30S && tE30S < tE40S)
                        : isAlignedShort;
                    const sourcesS: TriggerSourceType[] = [];
                    if (reqMaEffectiveEntry && maCrossValidS) sourcesS.push('ema_cross');
                    if (reqCandle && crossingValidS) sourcesS.push('candle_range');
                    if (reqAlign && !isWaitPendingS && targetAlignedShort) sourcesS.push('ema_divergence');
                    else if (!reqCandle && !reqMaEffectiveEntry && !reqAlign && targetAlignedShort) sourcesS.push('ema_divergence');
                    const crossTypeS = (reqMaEffectiveEntry && maCrossValidS)
                        ? (maCrossValid10x30S ? 'ema10_30' : 'ema4_candle')
                        : ((reqCandle && crossingValidS) ? 'candle_range' : undefined);
                    shortSignals.push({ 
                        lag: signalLagS, 
                        direction: 'SHORT', 
                        amp: finalAmpS, 
                        time: signalTimeS, 
                        bodyRatio: finalBodyRatioS, 
                        isAligned: targetAlignedShort,
                        isCandleCrossed: reqCandle ? crossingValidS : false,
                        isMaCrossed: reqMaEffectiveEntry ? maCrossValidS : false,
                        isFirstMaCross: isFirstMaCrossShort,
                        ampValid: finalAmpValidS,
                        volValid: volValidS,
                        maxVolRatio: maxVolRatioS,
                        maxQuoteVol: maxQuoteVolS,
                        isConsecutiveRising: isConsecutiveRisingS,
                        bodyValid: finalBodyValidS,
                        isClosed: true,
                        isPendingGray: false,
                        isWaitDivergencePending: isWaitPendingS,
                        waitElapsedBars: waitElapsedS,
                        waitTotalBars: waitTotalS,
                        isPriorReverseFound: isPriorReverseFoundS,
                        priorReverseType: priorReverseTypeS,
                        initialSignalClose: initialSignalCloseS,
                        crossBarClose: maCrossBarCloseS ?? initialSignalCloseS,
                        triggerBarTime: triggerBarTimeS,
                        crossType: crossTypeS,
                        triggerSources: normalizeTriggerSources(sourcesS),
                        kHigh: highs[targetIdxS],
                        kLow: lows[targetIdxS],
                        kClose: closes[targetIdxS],
                        kOpen: opens[targetIdxS]
                    });
                }
            }
        }
    }

    const results: List2GroupedResult[] = [];
    const upsertList2Result = (targetResults: List2GroupedResult[], candRes: List2GroupedResult) => {
        const candSources = resolveTriggerSourcesFromGroupedResult(candRes);
        const candWithSources: List2GroupedResult = {
            ...candRes,
            triggerSources: candSources,
        };
        const existingFormalIdx = targetResults.findIndex(
            (r) => r.direction === candWithSources.direction && !r.isPreWaitEma30 && !r.isWaitDivergencePending
        );
        if (!candWithSources.isPreWaitEma30 && !candWithSources.isWaitDivergencePending) {
            if (existingFormalIdx >= 0) {
                const existing = targetResults[existingFormalIdx];
                targetResults[existingFormalIdx] = {
                    ...existing,
                    initialSignalClose: existing.initialSignalClose ?? candWithSources.initialSignalClose,
                    crossBarClose: existing.crossBarClose ?? candWithSources.crossBarClose,
                    triggerBarTime: existing.triggerBarTime ?? candWithSources.triggerBarTime,
                    isCandleCrossed: existing.isCandleCrossed || candWithSources.isCandleCrossed,
                    isMaCrossed: existing.isMaCrossed || candWithSources.isMaCrossed,
                    isFirstMaCross: existing.isFirstMaCross || candWithSources.isFirstMaCross,
                    isAligned: existing.isAligned || candWithSources.isAligned,
                    isAntAccumulation: existing.isAntAccumulation || candWithSources.isAntAccumulation,
                    triggerSources: mergeTriggerSources(existing.triggerSources, candSources),
                };
                return;
            }
            for (let ri = targetResults.length - 1; ri >= 0; ri--) {
                if (targetResults[ri].direction === candWithSources.direction && targetResults[ri].isPreWaitEma30) {
                    targetResults.splice(ri, 1);
                }
            }
            targetResults.push(candWithSources);
            return;
        }
        if (existingFormalIdx >= 0) {
            return;
        }
        const existingWaitIdx = targetResults.findIndex((r) => r.direction === candWithSources.direction);
        if (existingWaitIdx >= 0) {
            const existingWait = targetResults[existingWaitIdx];
            targetResults[existingWaitIdx] = {
                ...existingWait,
                isCandleCrossed: existingWait.isCandleCrossed || candWithSources.isCandleCrossed,
                isMaCrossed: existingWait.isMaCrossed || candWithSources.isMaCrossed,
                triggerSources: mergeTriggerSources(existingWait.triggerSources, candSources),
            };
            return;
        }
        targetResults.push(candWithSources);
    };

    // 4. Construct Result Array and Filter by Trigger Mode
    
    // Sort signals by lag ascending (0 is current)
    longSignals.sort((a, b) => a.lag - b.lag);
    shortSignals.sort((a, b) => a.lag - b.lag);

    // Helper to get ALL clusters of signals
    const getAllClusters = (signals: {
        lag: number;
        direction: string;
        amp: number;
        time: number;
        bodyRatio: number;
        isAligned: boolean;
        ampValid: boolean;
        volValid: boolean;
        bodyValid: boolean;
        isWaitDivergencePending?: boolean;
        waitElapsedBars?: number;
        waitTotalBars?: number;
        initialSignalClose?: number;
        crossBarClose?: number;
        triggerBarTime?: number;
        kHigh: number;
        kLow: number;
        kClose: number;
        kOpen: number;
    }[]) => {
        if (signals.length === 0) return [];
        const clusters = [];
        let currentCluster = [signals[0]];
        for (let i = 1; i < signals.length; i++) {
            // If gap is <= 3 candles, consider it part of the same squeeze cluster
            if (signals[i].lag - signals[i-1].lag <= 3) {
                currentCluster.push(signals[i]);
            } else {
                clusters.push(currentCluster);
                currentCluster = [signals[i]];
            }
        }
        clusters.push(currentCluster);
        return clusters;
    };

    const longClusters = getAllClusters(longSignals);
    const shortClusters = getAllClusters(shortSignals);

    const reqCandleGlobal = config.requireCandleCross !== undefined ? config.requireCandleCross : (config.requireCrossing ?? true);
    const reqMaGlobal = config.requireMaCross ?? false;
    const reqAlignGlobal = config.requireAlignment ?? false;

    // [CRITICAL UPDATE] Only take the MOST RECENT cluster (the one with the smallest lag)
    // to satisfy the requirement: "当有重复行情（穿越）出现时，一定显示最新（穿越）时间的信号"
    
    if (longClusters.length > 0) {
        // Filter clusters that satisfy the 'new' requirement (backtest/real-time catchup)
        // AND satisfy the retention requirement:
        // - A cluster of divergence/crossing signals is valid if its latest confirmed candle is within scanLookbackLimit and active within retentionThreshold.
        const isAlignmentModeL = (reqAlignGlobal && !reqCandleGlobal && !reqMaGlobal) || (!reqCandleGlobal && !reqMaGlobal && !reqAlignGlobal);
        const validClusters = longClusters.filter(cluster => {
            const latestMember = cluster[0];
            const isWithinRetention = latestMember.lag <= retentionThreshold;
            if (isAlignmentModeL) {
                return isWithinRetention;
            }
            const isWithinLookback = latestMember.lag <= scanLookbackLimit;
            return isWithinLookback && isWithinRetention;
        });

        if (validClusters.length > 0) {
            validClusters.sort((a, b) => a[0].lag - b[0].lag);
            const cluster = validClusters[0];
            
            // CRITICAL: Determine Lag & Properties for results
            // Use the latest confirmed signal candle in the active cluster
            const targetMember = cluster[0];
            const signalMember = targetMember;

            // 方式 A (振幅偏离限制 - LONG): 当前价格高于信号K线最高价超过其振幅的 X% 时，不进入列表2
            let passDeviationFilterL = true;
            if (enableSignalDeviationFilter) {
                const signalCandleRange = Math.max(0, signalMember.kHigh - signalMember.kLow);
                const maxAllowedPriceL = signalMember.kHigh + (signalCandleRange * (maxSignalDeviationPercent / 100));
                if (currentPrice > maxAllowedPriceL) {
                    passDeviationFilterL = false;
                }
            }

            if (passDeviationFilterL) {
                const reportLags = isAlignmentModeL 
                    ? [signalMember.lag]
                    : cluster.map(s => s.lag);
                    
                const reportTimes = isAlignmentModeL
                    ? [signalMember.time]
                    : cluster.map(s => s.time);

                const mainSourcesL = resolveTriggerSourcesFromGroupedResult(signalMember as any);
                results.push({
                    tf,
                    lag: signalMember.lag, 
                    crossingCount: cluster.length,
                    isSqueeze: !reqCandleGlobal && !reqMaEffectiveEntry && !reqAlignGlobal, 
                    squeezeVal: signalMember.amp,
                    direction: 'LONG',
                    crossingLags: reportLags,
                    crossingTimes: reportTimes,
                    bodyRatio: signalMember.bodyRatio,
                    ampValid: signalMember.ampValid,
                    volValid: signalMember.volValid,
                    maxVolRatio: signalMember.maxVolRatio,
                    maxQuoteVol: signalMember.maxQuoteVol,
                    isConsecutiveRising: signalMember.isConsecutiveRising,
                    bodyValid: signalMember.bodyValid,
                    isAligned: signalMember.isAligned,
                    isCandleCrossed: signalMember.isCandleCrossed,
                    isMaCrossed: signalMember.isMaCrossed,
                    isFirstMaCross: signalMember.isFirstMaCross,
                    isClosed: signalMember.isClosed,
                    isPendingGray: signalMember.isPendingGray,
                    isWaitDivergencePending: signalMember.isWaitDivergencePending,
                    waitElapsedBars: signalMember.waitElapsedBars,
                    waitTotalBars: signalMember.waitTotalBars,
                    isPriorReverseFound: signalMember.isPriorReverseFound,
                    priorReverseType: signalMember.priorReverseType,
                    initialSignalClose: signalMember.initialSignalClose,
                    crossBarClose: signalMember.crossBarClose,
                    triggerBarTime: signalMember.triggerBarTime,
                    crossType: signalMember.crossType ?? (signalMember.isMaCrossed ? (enableEma10x30Entry ? 'ema10_30' : 'ema4_candle') : undefined),
                    triggerSources: mainSourcesL,
                    kOpen: signalMember.kOpen,
                    kClose: signalMember.kClose,
                    kHigh: signalMember.kHigh,
                    kLow: signalMember.kLow,
                    signalTime: signalMember.time
                });
            }
        }
    }

    if (shortClusters.length > 0) {
        const isAlignmentModeS = (reqAlignGlobal && !reqCandleGlobal && !reqMaEffectiveEntry) || (!reqCandleGlobal && !reqMaEffectiveEntry && !reqAlignGlobal);
        const validClusters = shortClusters.filter(cluster => {
            const latestMember = cluster[0];
            const isWithinRetention = latestMember.lag <= retentionThreshold;
            if (isAlignmentModeS) {
                return isWithinRetention;
            }
            const isWithinLookback = latestMember.lag <= scanLookbackLimit;
            return isWithinLookback && isWithinRetention;
        });

        if (validClusters.length > 0) {
            validClusters.sort((a, b) => a[0].lag - b[0].lag);
            const cluster = validClusters[0];
            
            // CRITICAL: Determine Lag & Properties for results
            const targetMember = cluster[0];
            const signalMember = targetMember;

            // 方式 A (振幅偏离限制 - SHORT): 当前价格低于信号K线最低价超过其振幅的 X% 时，不进入列表2
            let passDeviationFilterS = true;
            if (enableSignalDeviationFilter) {
                const signalCandleRange = Math.max(0, signalMember.kHigh - signalMember.kLow);
                const minAllowedPriceS = signalMember.kLow - (signalCandleRange * (maxSignalDeviationPercent / 100));
                if (currentPrice < minAllowedPriceS) {
                    passDeviationFilterS = false;
                }
            }

            if (passDeviationFilterS) {
                const reportLags = isAlignmentModeS 
                    ? [signalMember.lag]
                    : cluster.map(s => s.lag);

                const reportTimes = isAlignmentModeS
                    ? [signalMember.time]
                    : cluster.map(s => s.time);

                const mainSourcesS = resolveTriggerSourcesFromGroupedResult(signalMember as any);
                results.push({
                    tf,
                    lag: signalMember.lag, 
                    crossingCount: cluster.length,
                    isSqueeze: !reqCandleGlobal && !reqMaEffectiveEntry && !reqAlignGlobal, 
                    squeezeVal: signalMember.amp,
                    direction: 'SHORT',
                    crossingLags: reportLags,
                    crossingTimes: reportTimes,
                    bodyRatio: signalMember.bodyRatio,
                    ampValid: signalMember.ampValid,
                    volValid: signalMember.volValid,
                    maxVolRatio: signalMember.maxVolRatio,
                    maxQuoteVol: signalMember.maxQuoteVol,
                    isConsecutiveRising: signalMember.isConsecutiveRising,
                    bodyValid: signalMember.bodyValid,
                    isAligned: signalMember.isAligned,
                    isCandleCrossed: signalMember.isCandleCrossed,
                    isMaCrossed: signalMember.isMaCrossed,
                    isFirstMaCross: signalMember.isFirstMaCross,
                    isClosed: signalMember.isClosed,
                    isPendingGray: signalMember.isPendingGray,
                    isWaitDivergencePending: signalMember.isWaitDivergencePending,
                    waitElapsedBars: signalMember.waitElapsedBars,
                    waitTotalBars: signalMember.waitTotalBars,
                    isPriorReverseFound: signalMember.isPriorReverseFound,
                    priorReverseType: signalMember.priorReverseType,
                    initialSignalClose: signalMember.initialSignalClose,
                    crossBarClose: signalMember.crossBarClose,
                    triggerBarTime: signalMember.triggerBarTime,
                    crossType: signalMember.crossType ?? (signalMember.isMaCrossed ? (enableEma10x30Entry ? 'ema10_30' : 'ema4_candle') : undefined),
                    triggerSources: mainSourcesS,
                    kOpen: signalMember.kOpen,
                    kClose: signalMember.kClose,
                    kHigh: signalMember.kHigh,
                    kLow: signalMember.kLow,
                    signalTime: signalMember.time
                });
            }
        }
    }

    // =========================================================================
    // ⚡ [EMA10 穿 EMA30 快速发现 + 顺势阴阳/越过穿越收盘 + 复用折叠等待区 9 宫格延迟确认]
    // 1. 以 EMA10 上穿/下穿 EMA30 作为触发基准，记录穿越对应 K 线收盘价 crossBarClose；
    // 2. 当根及等待观察期内逐根检查：9 宫格（开启时）、顺势 K 线阴阳方向、顺向越过 crossBarClose；
    // 3. 全部达标立即标为正式信号 K 线推入列表 3/4；未达标则进入折叠等待区 (crossType: 'ema10_30', isMaCrossed: true)；
    // 4. 反向交叉或剩余 K 线归零超时，立即移出等待区清除。
    // =========================================================================
    const crossHoldBars = (config.crossHoldBars !== undefined && !Number.isNaN(config.crossHoldBars))
        ? Math.max(1, Math.min(20, Math.round(config.crossHoldBars)))
        : 4;
    const logicModeGlobal = config.crossingDivergenceLogic || 'AND';
    const isEma10x30StandaloneFlow = reqMaGlobal &&
        enableEma10x30Entry &&
        ((!reqCandleGlobal && !reqAlignGlobal) || logicModeGlobal === 'OR');

    if (isEma10x30StandaloneFlow && closes.length >= 35) {
        const eval10x30Direction = (dir: 'LONG' | 'SHORT'): List2GroupedResult | null => {

            const curE10 = getEmaVal(ema10, idx, 10);
            const curE20 = getEmaVal(ema20, idx, 20);
            const curE30 = getEmaVal(ema30, idx, 30);
            const curE40 = getEmaVal(ema40, idx, 40);
            const curE80 = checkEma80Conflict ? getEmaVal(ema80, idx, 80) : null;

            if (curE10 === null || curE30 === null) return null;
            if (dir === 'LONG' && curE10 <= curE30) return null;
            if (dir === 'SHORT' && curE10 >= curE30) return null;

            if (checkEma80Conflict) {
                const refMin = Math.min(curE10, curE30);
                const refMax = Math.max(curE10, curE30);
                if (dir === 'LONG' && (curE80 === null || curE80 >= refMin)) return null;
                if (dir === 'SHORT' && (curE80 === null || curE80 <= refMax)) return null;
            }

            // 寻找最近一次未被反向破坏的 EMA10 x EMA30 交叉 K 线 (crossIdx)
            const maxScanBack = crossHoldBars + retentionThreshold;
            const minCrossSearchIdx = Math.max(minHistoryNeeded + 1, idx - maxScanBack);
            let crossIdx: number | null = null;

            for (let c = idx; c >= minCrossSearchIdx; c--) {
                const cE10 = getEmaVal(ema10, c, 10);
                const cE30 = getEmaVal(ema30, c, 30);
                const pE10 = getEmaVal(ema10, c - 1, 10);
                const pE30 = getEmaVal(ema30, c - 1, 30);
                if (cE10 === null || cE30 === null || pE10 === null || pE30 === null) continue;

                const isCross = dir === 'LONG'
                    ? ((pE10 <= pE30 && cE10 > cE30) || (pE10 < pE30 && cE10 >= cE30))
                    : ((pE10 >= pE30 && cE10 < cE30) || (pE10 > pE30 && cE10 <= cE30));

                if (isCross) {
                    crossIdx = c;
                    break;
                }
            }

            if (crossIdx === null) return null;

            // 二次确认：从 crossIdx + 1 到 idx 期间 EMA10/EMA30 方向绝未破坏
            for (let f = crossIdx + 1; f <= idx; f++) {
                const fE10 = getEmaVal(ema10, f, 10);
                const fE30 = getEmaVal(ema30, f, 30);
                if (fE10 === null || fE30 === null) return null;
                if (dir === 'LONG' && fE10 <= fE30) return null;
                if (dir === 'SHORT' && fE10 >= fE30) return null;
            }

            // 仅限首次穿越校验
            let isFirstCross = true;
            const firstCheckStart = Math.max(0, crossIdx - 8);
            for (let b = crossIdx - 2; b >= firstCheckStart; b--) {
                const b10 = getEmaVal(ema10, b, 10);
                const b30 = getEmaVal(ema30, b, 30);
                if (b10 !== null && b30 !== null) {
                    if (dir === 'LONG' && b10 > b30) {
                        isFirstCross = false;
                        break;
                    }
                    if (dir === 'SHORT' && b10 < b30) {
                        isFirstCross = false;
                        break;
                    }
                }
            }
            if (config.requireFirstMaCrossOnly && !isFirstCross) return null;

            const crossBarClose = closes[crossIdx];
            const initialSignalClose = crossBarClose;
            if (!(initialSignalClose > 0)) return null;

            const triggerBarTime = getCandleCloseTime(crossIdx, timestamps, tf);
            const windowEnd = Math.min(idx, crossIdx + crossHoldBars - 1);
            const winBars = Math.max(1, strictVolWindow);

            let latestBlockReason: string | undefined = undefined;
            let latestMetrics = {
                ampPct: 0,
                bodyPct: 0,
                maxVolRatio: 0,
                maxQuoteVol: 0,
                isConsecutiveRising: false,
                volValid: true,
                ampOk: true,
                bodyOk: true,
            };

            // 从 crossIdx 顺次向后逐根检查统一信号K线确认门禁（同向阴阳 + 相对初始信号收盘价位移）与 9 宫格：命中第一根即停
            for (let k = crossIdx; k <= windowEnd; k++) {
                const kRange = Math.max(0, highs[k] - lows[k]);
                const ampPct = opens[k] > 0 ? (kRange / opens[k]) * 100 : 0;
                const alignmentCheck = validateFinalSignalCandleAlignment({
                    direction: dir,
                    open: opens[k],
                    close: closes[k],
                    initialSignalClose,
                    requireDisplacementFromInitial: k > crossIdx,
                });
                const dirOk = alignmentCheck.directionAligned;
                const beyondCrossCloseOk = alignmentCheck.displacementAligned;
                const bodyRaw = dir === 'LONG' ? (closes[k] - opens[k]) : (opens[k] - closes[k]);
                const bodyPct = kRange > 0 ? (Math.max(0, bodyRaw) / kRange) * 100 : 0;

                const winStart = Math.max(0, k - winBars + 1);
                const baseVolStart = Math.max(0, winStart - 20);
                const baseVolSlice = volumes.slice(baseVolStart, winStart);
                const avgBaseVol = baseVolSlice.length > 0
                    ? baseVolSlice.reduce((a, b) => a + b, 0) / baseVolSlice.length
                    : (volumes[winStart] || 1);

                let maxVolRatio = 0;
                let maxQuoteVol = 0;
                for (let w = winStart; w <= k; w++) {
                    const cVol = volumes[w] || 0;
                    const cQuote = (closes[w] || 0) * cVol;
                    const r = avgBaseVol > 0 ? cVol / avgBaseVol : 0;
                    if (r > maxVolRatio) maxVolRatio = r;
                    if (cQuote > maxQuoteVol) maxQuoteVol = cQuote;
                }

                const isSingleExplosion = maxVolRatio >= Math.max(0.1, volMultiplier);
                let isConsecutiveRising = false;
                if (enableConsecutiveVolRise) {
                    const checkVolStart = Math.max(consecutiveVolBars - 1, winStart);
                    for (let w = checkVolStart; w <= k; w++) {
                        let isStepOk = true;
                        for (let step = 0; step < consecutiveVolBars - 1; step++) {
                            const curBar = w - step;
                            const prevBar = curBar - 1;
                            const curV = volumes[curBar] || 0;
                            const prevV = volumes[prevBar] || 0;
                            if (!(curV > prevV * 1.02 && curV >= avgBaseVol * 1.2 && prevV >= avgBaseVol * 0.9)) {
                                isStepOk = false;
                                break;
                            }
                        }
                        if (isStepOk) {
                            isConsecutiveRising = true;
                            break;
                        }
                    }
                }
                const isVolIgnited = isSingleExplosion || isConsecutiveRising;
                const volValid = isVolIgnited && (strictMinQuoteVolume <= 0 || maxQuoteVol >= strictMinQuoteVolume);

                const kE10 = getEmaVal(ema10, k, 10) ?? undefined;
                const kE20 = getEmaVal(ema20, k, 20) ?? undefined;

                const strictEval = evaluateStrictRules({
                    symbol,
                    timeframe: tf,
                    direction: dir,
                    config,
                    scanConfig,
                    ampPct,
                    bodyPct,
                    volValid: isVolIgnited,
                    maxVolRatio,
                    maxQuoteVol,
                    isConsecutiveRising,
                    closePrice: closes[k],
                    ema10: kE10,
                    ema20: kE20,
                });

                const ampCheck = strictEval.checks.find((c) => c.key === 'ampMin')?.passed !== false &&
                    strictEval.checks.find((c) => c.key === 'ampMax')?.passed !== false;
                const bodyCheck = strictEval.checks.find((c) => c.key === 'body')?.passed !== false;

                if (k === idx || k === windowEnd) {
                    latestMetrics = {
                        ampPct,
                        bodyPct,
                        maxVolRatio,
                        maxQuoteVol,
                        isConsecutiveRising,
                        volValid,
                        ampOk: ampCheck,
                        bodyOk: bodyCheck,
                    };
                    const reasonParts: string[] = [];
                    if (!dirOk) {
                        reasonParts.push(dir === 'LONG' ? '待阳线确认' : '待阴线确认');
                    }
                    if (!beyondCrossCloseOk) {
                        reasonParts.push(dir === 'LONG' ? '待收高于穿越收' : '待收低于穿越收');
                    }
                    if (strictFiltering && !strictEval.passed) {
                        const strictReason = formatStrictBlockReason(strictEval.checks);
                        reasonParts.push(strictReason || '待9宫格达标');
                    }
                    latestBlockReason = reasonParts.join(' · ') || undefined;
                }

                const strictOk = !strictFiltering || strictEval.passed;
                const barPassed = dirOk && beyondCrossCloseOk && strictOk;
                if (barPassed) {
                    const sigLag = idx - k;
                    if (sigLag > retentionThreshold) {
                        return null;
                    }
                    // 若是交叉当根超出初始回溯但处于有效观察期内仍允许进入；若早已脱离波段回溯则跳过
                    if (idx - crossIdx > Math.max(crossHoldBars - 1, scanLookbackLimit) && sigLag > scanLookbackLimit) {
                        return null;
                    }

                    if (enableSignalDeviationFilter) {
                        const sigRange = Math.max(0, highs[k] - lows[k]);
                        if (dir === 'LONG') {
                            const maxAllowed = highs[k] + sigRange * (maxSignalDeviationPercent / 100);
                            if (currentPrice > maxAllowed) return null;
                        } else {
                            const minAllowed = lows[k] - sigRange * (maxSignalDeviationPercent / 100);
                            if (currentPrice < minAllowed) return null;
                        }
                    }

                    const sigTime = getCandleCloseTime(k, timestamps, tf);
                    const isAlignedNow = curE20 !== null && curE40 !== null
                        ? (dir === 'LONG'
                            ? (curE10 > curE20 && curE20 > curE30 && curE30 > curE40)
                            : (curE10 < curE20 && curE20 < curE30 && curE30 < curE40))
                        : false;

                    return {
                        tf,
                        lag: sigLag,
                        crossingCount: 1,
                        isSqueeze: false,
                        squeezeVal: ampPct,
                        direction: dir,
                        crossingLags: [sigLag],
                        crossingTimes: [sigTime],
                        bodyRatio: bodyPct,
                        ampValid: true,
                        volValid: true,
                        maxVolRatio,
                        maxQuoteVol,
                        isConsecutiveRising,
                        bodyValid: true,
                        isAligned: isAlignedNow,
                        isCandleCrossed: false,
                        isMaCrossed: true,
                        isFirstMaCross: isFirstCross,
                        isPreWaitEma30: false,
                        crossType: 'ema10_30',
                        triggerSources: ['ema_cross'],
                        initialSignalClose,
                        crossBarClose,
                        triggerBarTime,
                        isClosed: true,
                        isPendingGray: false,
                        kOpen: opens[k],
                        kClose: closes[k],
                        kHigh: highs[k],
                        kLow: lows[k],
                        signalTime: sigTime,
                    };
                }
            }

            // 情况 B：尚未全部达标，检查剩余观察 K 线根数
            const elapsedBars = idx - crossIdx;
            const remainingBars = crossHoldBars - elapsedBars;
            if (remainingBars > 0) {
                return {
                    tf,
                    lag: elapsedBars,
                    crossingCount: 1,
                    isSqueeze: false,
                    squeezeVal: latestMetrics.ampPct,
                    direction: dir,
                    crossingLags: [elapsedBars],
                    crossingTimes: [triggerBarTime],
                    bodyRatio: latestMetrics.bodyPct,
                    ampValid: latestMetrics.ampOk,
                    volValid: latestMetrics.volValid,
                    maxVolRatio: latestMetrics.maxVolRatio,
                    maxQuoteVol: latestMetrics.maxQuoteVol,
                    isConsecutiveRising: latestMetrics.isConsecutiveRising,
                    bodyValid: latestMetrics.bodyOk,
                    isAligned: false,
                    isCandleCrossed: false,
                    isMaCrossed: true,
                    isFirstMaCross: isFirstCross,
                    isPreWaitEma30: true,
                    crossType: 'ema10_30',
                    triggerSources: ['ema_cross'],
                    initialSignalClose,
                    crossBarClose,
                    remainingBars,
                    blockReason: latestBlockReason || '待9宫格与顺势达标',
                    triggerBarTime,
                    preWaitElapsedBars: elapsedBars,
                    preWaitTotalBars: crossHoldBars,
                    isClosed: false,
                    isPendingGray: false,
                    kOpen: opens[idx],
                    kClose: closes[idx],
                    kHigh: highs[idx],
                    kLow: lows[idx],
                    signalTime: triggerBarTime,
                };
            }

            return null;
        };

        const res10x30L = eval10x30Direction('LONG');
        const res10x30S = eval10x30Direction('SHORT');
        if (res10x30L) upsertList2Result(results, res10x30L);
        if (res10x30S) upsertList2Result(results, res10x30S);
    }

    // =========================================================================
    // ⚡ [单根 K 线收盘同时穿越 4 根 EMA10/20/30/40 + 复用折叠等待区 9 宫格延迟确认]
    // 1. 严格判定同一根已收盘 K 线同时穿越 EMA10/20/30/40（做多：前收或本开/最低 < 四线且收盘 > 四线；做空反向）；
    // 2. 当根达标 9 宫格（或关闭严格过滤）立即标为信号 K 线推入列表 3/4；
    // 3. 未过 9 宫格则进入折叠等待区 (crossType: 'ema4_candle', remainingBars, blockReason)；
    // 4. 在观察期内价格未反向跌破/升破四线且未出现反向穿越，逐根送入 9 宫格，达标即标为信号 K 线进列表 3/4；
    // 5. 超时（remainingBars <= 0）或失效（收盘反向穿回四线/反向4线穿越），立即移出等待区销毁。
    // =========================================================================
    if (isEma4CandleStandaloneFlow && closes.length >= 41) {
        const eval4EmaCandleCrossDirection = (dir: 'LONG' | 'SHORT'): List2GroupedResult | null => {

            const curE10 = getEmaVal(ema10, idx, 10);
            const curE20 = getEmaVal(ema20, idx, 20);
            const curE30 = getEmaVal(ema30, idx, 30);
            const curE40 = getEmaVal(ema40, idx, 40);
            const curE80 = checkEma80Conflict ? getEmaVal(ema80, idx, 80) : null;
            if (curE10 === null || curE20 === null || curE30 === null || curE40 === null) return null;

            const curMinEma = Math.min(curE10, curE20, curE30, curE40);
            const curMaxEma = Math.max(curE10, curE20, curE30, curE40);

            if (checkEma80Conflict) {
                if (dir === 'LONG' && (curE80 === null || curE80 >= curMinEma)) return null;
                if (dir === 'SHORT' && (curE80 === null || curE80 <= curMaxEma)) return null;
            }

            // 仅扫描已收盘 K 线 (idx - 1 往前)，严格定位同一根收盘同时穿越 4 条 EMA 的起爆 K 线
            const maxScanBack = crossHoldBars + retentionThreshold;
            const minCrossSearchIdx = Math.max(minHistoryNeeded, idx - maxScanBack);
            let crossIdx: number | null = null;

            for (let c = idx - 1; c >= minCrossSearchIdx; c--) {
                if (checkStrictCandleCross4Ema(c, dir)) {
                    crossIdx = c;
                    break;
                }
            }

            if (crossIdx === null) return null;

            // 首次穿越校验（仅在开启均线穿越 20/30/40 且开启“仅限首次穿越”时生效）
            let isFirstCross = true;
            const prevCrossE10 = getEmaVal(ema10, crossIdx - 1, 10);
            const prevCrossE20 = getEmaVal(ema20, crossIdx - 1, 20);
            const prevCrossE30 = getEmaVal(ema30, crossIdx - 1, 30);
            const prevCrossE40 = getEmaVal(ema40, crossIdx - 1, 40);
            if (prevCrossE10 !== null && prevCrossE20 !== null && prevCrossE30 !== null && prevCrossE40 !== null) {
                if (dir === 'LONG' && closes[crossIdx - 1] > Math.max(prevCrossE10, prevCrossE20, prevCrossE30, prevCrossE40)) {
                    isFirstCross = false;
                }
                if (dir === 'SHORT' && closes[crossIdx - 1] < Math.min(prevCrossE10, prevCrossE20, prevCrossE30, prevCrossE40)) {
                    isFirstCross = false;
                }
            }
            if (isFirstCross) {
                const firstCheckStart = Math.max(1, crossIdx - 8);
                for (let b = crossIdx - 1; b >= firstCheckStart; b--) {
                    if (checkStrictCandleCross4Ema(b, dir)) {
                        isFirstCross = false;
                        break;
                    }
                }
            }
            if (reqMaGlobal && enableSingleK4EmaEntry && config.requireFirstMaCrossOnly && !isFirstCross) {
                return null;
            }

            // 失效检查：从 crossIdx + 1 到最新已收盘 K 线 (idx - 1) 之间，若出现反向4线穿越或收盘完全退回四线另一侧，立即失效清除
            const oppositeDir: 'LONG' | 'SHORT' = dir === 'LONG' ? 'SHORT' : 'LONG';
            for (let f = crossIdx + 1; f <= idx - 1; f++) {
                if (checkStrictCandleCross4Ema(f, oppositeDir)) return null;
                const fE10 = getEmaVal(ema10, f, 10);
                const fE20 = getEmaVal(ema20, f, 20);
                const fE30 = getEmaVal(ema30, f, 30);
                const fE40 = getEmaVal(ema40, f, 40);
                if (fE10 === null || fE20 === null || fE30 === null || fE40 === null) return null;
                const fMin = Math.min(fE10, fE20, fE30, fE40);
                const fMax = Math.max(fE10, fE20, fE30, fE40);
                if (dir === 'LONG' && closes[f] < fMin) return null;
                if (dir === 'SHORT' && closes[f] > fMax) return null;
            }

            const initialSignalClose = closes[crossIdx];
            if (!(initialSignalClose > 0)) return null;

            const triggerBarTime = getCandleCloseTime(crossIdx, timestamps, tf);
            const windowEnd = Math.min(idx, crossIdx + crossHoldBars - 1);
            const winBars = Math.max(1, strictVolWindow);

            let latestBlockReason: string | undefined = undefined;
            let latestMetrics = {
                ampPct: 0,
                bodyPct: 0,
                maxVolRatio: 0,
                maxQuoteVol: 0,
                isConsecutiveRising: false,
                volValid: true,
                ampOk: true,
                bodyOk: true,
            };

            // 从 crossIdx 顺次向后逐根检查统一信号K线确认门禁与 9 宫格：命中第一根即停，确保同一波穿越只生成 1 根信号 K 线
            for (let k = crossIdx; k <= windowEnd; k++) {
                const kRange = Math.max(0, highs[k] - lows[k]);
                const ampPct = opens[k] > 0 ? (kRange / opens[k]) * 100 : 0;
                const alignmentCheck = validateFinalSignalCandleAlignment({
                    direction: dir,
                    open: opens[k],
                    close: closes[k],
                    initialSignalClose,
                    requireDisplacementFromInitial: k > crossIdx,
                });
                const bodyRaw = dir === 'LONG' ? (closes[k] - opens[k]) : (opens[k] - closes[k]);
                const bodyPct = kRange > 0 ? (Math.max(0, bodyRaw) / kRange) * 100 : 0;

                const kE10 = getEmaVal(ema10, k, 10);
                const kE20 = getEmaVal(ema20, k, 20);
                const kE30 = getEmaVal(ema30, k, 30);
                const kE40 = getEmaVal(ema40, k, 40);
                const hasAll4 = kE10 !== null && kE20 !== null && kE30 !== null && kE40 !== null;
                const kMaxEma = hasAll4 ? Math.max(kE10, kE20, kE30, kE40) : null;
                const kMinEma = hasAll4 ? Math.min(kE10, kE20, kE30, kE40) : null;
                const holdsAll4 = hasAll4 && (
                    dir === 'LONG' ? closes[k] > (kMaxEma as number) : closes[k] < (kMinEma as number)
                );

                const winStart = Math.max(0, k - winBars + 1);
                const baseVolStart = Math.max(0, winStart - 20);
                const baseVolSlice = volumes.slice(baseVolStart, winStart);
                const avgBaseVol = baseVolSlice.length > 0
                    ? baseVolSlice.reduce((a, b) => a + b, 0) / baseVolSlice.length
                    : (volumes[winStart] || 1);

                let maxVolRatio = 0;
                let maxQuoteVol = 0;
                for (let w = winStart; w <= k; w++) {
                    const cVol = volumes[w] || 0;
                    const cQuote = (closes[w] || 0) * cVol;
                    const r = avgBaseVol > 0 ? cVol / avgBaseVol : 0;
                    if (r > maxVolRatio) maxVolRatio = r;
                    if (cQuote > maxQuoteVol) maxQuoteVol = cQuote;
                }

                const isSingleExplosion = maxVolRatio >= Math.max(0.1, volMultiplier);
                let isConsecutiveRising = false;
                if (enableConsecutiveVolRise) {
                    const checkVolStart = Math.max(consecutiveVolBars - 1, winStart);
                    for (let w = checkVolStart; w <= k; w++) {
                        let isStepOk = true;
                        for (let step = 0; step < consecutiveVolBars - 1; step++) {
                            const curBar = w - step;
                            const prevBar = curBar - 1;
                            const curV = volumes[curBar] || 0;
                            const prevV = volumes[prevBar] || 0;
                            if (!(curV > prevV * 1.02 && curV >= avgBaseVol * 1.2 && prevV >= avgBaseVol * 0.9)) {
                                isStepOk = false;
                                break;
                            }
                        }
                        if (isStepOk) {
                            isConsecutiveRising = true;
                            break;
                        }
                    }
                }
                const isVolIgnited = isSingleExplosion || isConsecutiveRising;
                const volValid = isVolIgnited && (strictMinQuoteVolume <= 0 || maxQuoteVol >= strictMinQuoteVolume);

                const strictEval = evaluateStrictRules({
                    symbol,
                    timeframe: tf,
                    direction: dir,
                    config,
                    scanConfig,
                    ampPct,
                    bodyPct,
                    volValid: isVolIgnited,
                    maxVolRatio,
                    maxQuoteVol,
                    isConsecutiveRising,
                    closePrice: closes[k],
                    ema10: kE10 ?? undefined,
                    ema20: kE20 ?? undefined,
                });

                const ampCheck = strictEval.checks.find((c) => c.key === 'ampMin')?.passed !== false &&
                    strictEval.checks.find((c) => c.key === 'ampMax')?.passed !== false;
                const bodyCheck = strictEval.checks.find((c) => c.key === 'body')?.passed !== false;

                if (k === idx || k === windowEnd) {
                    latestMetrics = {
                        ampPct,
                        bodyPct,
                        maxVolRatio,
                        maxQuoteVol,
                        isConsecutiveRising,
                        volValid,
                        ampOk: ampCheck,
                        bodyOk: bodyCheck,
                    };
                    const strictReason = strictFiltering ? formatStrictBlockReason(strictEval.checks) : undefined;
                    const reasonParts: string[] = [];
                    if (strictFiltering && !holdsAll4) {
                        reasonParts.push(dir === 'LONG' ? '待站稳4线' : '待跌破4线');
                    }
                    if (!alignmentCheck.directionAligned) {
                        reasonParts.push(dir === 'LONG' ? '待阳线确认' : '待阴线确认');
                    }
                    if (!alignmentCheck.displacementAligned) {
                        reasonParts.push(dir === 'LONG' ? '待收高于初始信号收盘' : '待收低于初始信号收盘');
                    }
                    if (strictReason) {
                        reasonParts.push(strictReason);
                    }
                    latestBlockReason = reasonParts.join(' · ') || (strictFiltering ? '待9宫格达标' : undefined);
                }

                const strictOk = !strictFiltering || (holdsAll4 && strictEval.passed);
                const barPassed = alignmentCheck.passed && strictOk;
                if (barPassed) {
                    const sigLag = idx - k;
                    if (sigLag > retentionThreshold) {
                        return null;
                    }
                    if (idx - crossIdx > Math.max(crossHoldBars - 1, scanLookbackLimit) && sigLag > scanLookbackLimit) {
                        return null;
                    }

                    if (enableSignalDeviationFilter) {
                        const sigRange = Math.max(0, highs[k] - lows[k]);
                        if (dir === 'LONG') {
                            const maxAllowed = highs[k] + sigRange * (maxSignalDeviationPercent / 100);
                            if (currentPrice > maxAllowed) return null;
                        } else {
                            const minAllowed = lows[k] - sigRange * (maxSignalDeviationPercent / 100);
                            if (currentPrice < minAllowed) return null;
                        }
                    }

                    const sigTime = getCandleCloseTime(k, timestamps, tf);
                    const isAlignedNow = dir === 'LONG'
                        ? (curE10 > curE20 && curE20 > curE30 && curE30 > curE40)
                        : (curE10 < curE20 && curE20 < curE30 && curE30 < curE40);

                    return {
                        tf,
                        lag: sigLag,
                        crossingCount: 1,
                        isSqueeze: false,
                        squeezeVal: ampPct,
                        direction: dir,
                        crossingLags: [sigLag],
                        crossingTimes: [sigTime],
                        bodyRatio: bodyPct,
                        ampValid: true,
                        volValid: true,
                        maxVolRatio,
                        maxQuoteVol,
                        isConsecutiveRising,
                        bodyValid: true,
                        isAligned: isAlignedNow,
                        isCandleCrossed: false,
                        isMaCrossed: true,
                        isFirstMaCross: isFirstCross,
                        isPreWaitEma30: false,
                        crossType: 'ema4_candle',
                        triggerSources: ['ema_cross'],
                        initialSignalClose,
                        crossBarClose: initialSignalClose,
                        triggerBarTime,
                        isClosed: true,
                        isPendingGray: false,
                        kOpen: opens[k],
                        kClose: closes[k],
                        kHigh: highs[k],
                        kLow: lows[k],
                        signalTime: sigTime,
                    };
                }
            }

            // 未达 9 宫格或未达组合确认条件：若最新价已完全穿回四线另一侧则失效清除，否则在观察窗口内进入折叠等待区
            if ((dir === 'LONG' && closes[idx] < curMinEma) || (dir === 'SHORT' && closes[idx] > curMaxEma)) {
                return null;
            }

            const elapsedBars = idx - crossIdx;
            const remainingBars = crossHoldBars - elapsedBars;
            if (remainingBars > 0) {
                return {
                    tf,
                    lag: elapsedBars,
                    crossingCount: 1,
                    isSqueeze: false,
                    squeezeVal: latestMetrics.ampPct,
                    direction: dir,
                    crossingLags: [elapsedBars],
                    crossingTimes: [triggerBarTime],
                    bodyRatio: latestMetrics.bodyPct,
                    ampValid: latestMetrics.ampOk,
                    volValid: latestMetrics.volValid,
                    maxVolRatio: latestMetrics.maxVolRatio,
                    maxQuoteVol: latestMetrics.maxQuoteVol,
                    isConsecutiveRising: latestMetrics.isConsecutiveRising,
                    bodyValid: latestMetrics.bodyOk,
                    isAligned: false,
                    isCandleCrossed: false,
                    isMaCrossed: true,
                    isFirstMaCross: isFirstCross,
                    isPreWaitEma30: true,
                    crossType: 'ema4_candle',
                    triggerSources: ['ema_cross'],
                    initialSignalClose,
                    crossBarClose: initialSignalClose,
                    remainingBars,
                    blockReason: latestBlockReason || '待9宫格与顺势达标',
                    triggerBarTime,
                    preWaitElapsedBars: elapsedBars,
                    preWaitTotalBars: crossHoldBars,
                    isClosed: false,
                    isPendingGray: false,
                    kOpen: opens[idx],
                    kClose: closes[idx],
                    kHigh: highs[idx],
                    kLow: lows[idx],
                    signalTime: triggerBarTime,
                };
            }

            return null;
        };

        const res4EmaL = eval4EmaCandleCrossDirection('LONG');
        const res4EmaS = eval4EmaCandleCrossDirection('SHORT');
        if (res4EmaL) upsertList2Result(results, res4EmaL);
        if (res4EmaS) upsertList2Result(results, res4EmaS);
    }

    // =========================================================================
    // ⚡ [K线穿越准确定义：4 根均线全在 K 线 [low, high] 之间 + 9宫格 + 折叠等待区]
    // 1. 已收盘 K 线满足 low <= min(EMA10..40) 且 max(EMA10..40) <= high（做多收阳 / 做空收阴）；
    // 2. 当根即通过 9 宫格严格过滤（或关闭严格过滤），立即标为正式信号 K 线推入列表 3/4；
    // 3. 未通过 9 宫格则进入「均线穿越信号折叠等待区」(crossType: 'candle_range')，显示卡点与剩余 K 线数；
    // 4. 在 crossHoldBars 窗口内逐根送入 9 宫格，达标即标为正式信号 K 线进列表 3/4；超时或失效则清除。
    // =========================================================================
    if (isCandleRangeStandaloneFlow && closes.length >= 41) {
        const evalCandleRangeCrossDirection = (dir: 'LONG' | 'SHORT'): List2GroupedResult | null => {

            const curE10 = getEmaVal(ema10, idx, 10);
            const curE20 = getEmaVal(ema20, idx, 20);
            const curE30 = getEmaVal(ema30, idx, 30);
            const curE40 = getEmaVal(ema40, idx, 40);
            const curE80 = checkEma80Conflict ? getEmaVal(ema80, idx, 80) : null;
            const curEma4Align = validateCandleCrossEma4Alignment({
                direction: dir,
                open: opens[idx],
                close: closes[idx],
                ema10: curE10,
                ema20: curE20,
                ema30: curE30,
                ema40: curE40,
                klineCount: closes.length,
            });
            if (!curEma4Align.passed || curE10 === null || curE20 === null || curE30 === null || curE40 === null) {
                return null;
            }

            const curMinEma = Math.min(curE10, curE20, curE30, curE40);
            const curMaxEma = Math.max(curE10, curE20, curE30, curE40);

            if (checkEma80Conflict) {
                if (dir === 'LONG' && (curE80 === null || curE80 >= curMinEma)) return null;
                if (dir === 'SHORT' && (curE80 === null || curE80 <= curMaxEma)) return null;
            }

            const maxScanBack = crossHoldBars + retentionThreshold;
            const minCrossSearchIdx = Math.max(minHistoryNeeded, idx - maxScanBack);
            let crossIdx: number | null = null;

            for (let c = idx - 1; c >= minCrossSearchIdx; c--) {
                if (checkRangeCandleCross4Ema(c, dir)) {
                    crossIdx = c;
                    break;
                }
            }
            if (crossIdx === null) return null;

            // 失效检查：crossIdx 之后若有反向 K线穿越 或 后续已收盘K线收盘跌破四线最低(多)/升破四线最高(空)，立即失效清除
            const oppositeDir: 'LONG' | 'SHORT' = dir === 'LONG' ? 'SHORT' : 'LONG';
            for (let f = crossIdx + 1; f <= idx - 1; f++) {
                if (checkRangeCandleCross4Ema(f, oppositeDir)) return null;
                const fE10 = getEmaVal(ema10, f, 10);
                const fE20 = getEmaVal(ema20, f, 20);
                const fE30 = getEmaVal(ema30, f, 30);
                const fE40 = getEmaVal(ema40, f, 40);
                if (fE10 === null || fE20 === null || fE30 === null || fE40 === null) return null;
                const fMin = Math.min(fE10, fE20, fE30, fE40);
                const fMax = Math.max(fE10, fE20, fE30, fE40);
                if (dir === 'LONG' && closes[f] < fMin) return null;
                if (dir === 'SHORT' && closes[f] > fMax) return null;
            }

            const initialSignalClose = closes[crossIdx];
            if (!(initialSignalClose > 0)) return null;

            const triggerBarTime = getCandleCloseTime(crossIdx, timestamps, tf);
            const windowEnd = Math.min(idx, crossIdx + crossHoldBars - 1);
            const winBars = Math.max(1, strictVolWindow);

            let latestBlockReason: string | undefined = undefined;
            let latestMetrics = {
                ampPct: 0,
                bodyPct: 0,
                maxVolRatio: 0,
                maxQuoteVol: 0,
                isConsecutiveRising: false,
                volValid: true,
                ampOk: true,
                bodyOk: true,
            };

            for (let k = crossIdx; k <= windowEnd; k++) {
                const kRange = Math.max(0, highs[k] - lows[k]);
                const ampPct = opens[k] > 0 ? (kRange / opens[k]) * 100 : 0;
                const alignmentCheck = validateFinalSignalCandleAlignment({
                    direction: dir,
                    open: opens[k],
                    close: closes[k],
                    initialSignalClose,
                    requireDisplacementFromInitial: k > crossIdx,
                });
                const bodyRaw = dir === 'LONG' ? (closes[k] - opens[k]) : (opens[k] - closes[k]);
                const bodyPct = kRange > 0 ? (Math.max(0, bodyRaw) / kRange) * 100 : 0;

                const kE10 = getEmaVal(ema10, k, 10);
                const kE20 = getEmaVal(ema20, k, 20);
                const kE30 = getEmaVal(ema30, k, 30);
                const kE40 = getEmaVal(ema40, k, 40);
                const kEma4Align = validateCandleCrossEma4Alignment({
                    direction: dir,
                    open: opens[k],
                    close: closes[k],
                    ema10: kE10,
                    ema20: kE20,
                    ema30: kE30,
                    ema40: kE40,
                    klineCount: closes.length,
                });

                const winStart = Math.max(0, k - winBars + 1);
                const baseVolStart = Math.max(0, winStart - 20);
                const baseVolSlice = volumes.slice(baseVolStart, winStart);
                const avgBaseVol = baseVolSlice.length > 0
                    ? baseVolSlice.reduce((a, b) => a + b, 0) / baseVolSlice.length
                    : (volumes[winStart] || 1);

                let maxVolRatio = 0;
                let maxQuoteVol = 0;
                for (let w = winStart; w <= k; w++) {
                    const cVol = volumes[w] || 0;
                    const cQuote = (closes[w] || 0) * cVol;
                    const r = avgBaseVol > 0 ? cVol / avgBaseVol : 0;
                    if (r > maxVolRatio) maxVolRatio = r;
                    if (cQuote > maxQuoteVol) maxQuoteVol = cQuote;
                }

                const isSingleExplosion = maxVolRatio >= Math.max(0.1, volMultiplier);
                let isConsecutiveRising = false;
                if (enableConsecutiveVolRise) {
                    const checkVolStart = Math.max(consecutiveVolBars - 1, winStart);
                    for (let w = checkVolStart; w <= k; w++) {
                        let isStepOk = true;
                        for (let step = 0; step < consecutiveVolBars - 1; step++) {
                            const curBar = w - step;
                            const prevBar = curBar - 1;
                            const curV = volumes[curBar] || 0;
                            const prevV = volumes[prevBar] || 0;
                            if (!(curV > prevV * 1.02 && curV >= avgBaseVol * 1.2 && prevV >= avgBaseVol * 0.9)) {
                                isStepOk = false;
                                break;
                            }
                        }
                        if (isStepOk) {
                            isConsecutiveRising = true;
                            break;
                        }
                    }
                }
                const isVolIgnited = isSingleExplosion || isConsecutiveRising;
                const volValid = isVolIgnited && (strictMinQuoteVolume <= 0 || maxQuoteVol >= strictMinQuoteVolume);

                const strictEval = evaluateStrictRules({
                    symbol,
                    timeframe: tf,
                    direction: dir,
                    config,
                    scanConfig,
                    ampPct,
                    bodyPct,
                    volValid: isVolIgnited,
                    maxVolRatio,
                    maxQuoteVol,
                    isConsecutiveRising,
                    closePrice: closes[k],
                    ema10: kE10 ?? undefined,
                    ema20: kE20 ?? undefined,
                });

                const ampCheck = strictEval.checks.find((c) => c.key === 'ampMin')?.passed !== false &&
                    strictEval.checks.find((c) => c.key === 'ampMax')?.passed !== false;
                const bodyCheck = strictEval.checks.find((c) => c.key === 'body')?.passed !== false;

                if (k === idx || k === windowEnd) {
                    latestMetrics = {
                        ampPct,
                        bodyPct,
                        maxVolRatio,
                        maxQuoteVol,
                        isConsecutiveRising,
                        volValid,
                        ampOk: ampCheck,
                        bodyOk: bodyCheck,
                    };
                    const strictReason = strictFiltering ? formatStrictBlockReason(strictEval.checks) : undefined;
                    const reasonParts: string[] = [];
                    if (!kEma4Align.passed && kEma4Align.blockReason) {
                        reasonParts.push(kEma4Align.blockReason);
                    }
                    if (!alignmentCheck.directionAligned) {
                        reasonParts.push(dir === 'LONG' ? '待阳线确认' : '待阴线确认');
                    }
                    if (!alignmentCheck.displacementAligned) {
                        reasonParts.push(dir === 'LONG' ? '待收高于初始信号收盘' : '待收低于初始信号收盘');
                    }
                    if (strictReason) {
                        reasonParts.push(strictReason);
                    }
                    latestBlockReason = reasonParts.join(' · ') || (strictFiltering ? '待9宫格达标' : undefined);
                }

                const strictOk = !strictFiltering || strictEval.passed;
                const barPassed = kEma4Align.passed && alignmentCheck.passed && strictOk;
                if (barPassed) {
                    const sigLag = idx - k;
                    if (sigLag > retentionThreshold) return null;
                    if (idx - crossIdx > Math.max(crossHoldBars - 1, scanLookbackLimit) && sigLag > scanLookbackLimit) {
                        return null;
                    }

                    if (enableSignalDeviationFilter) {
                        const sigRange = Math.max(0, highs[k] - lows[k]);
                        if (dir === 'LONG') {
                            const maxAllowed = highs[k] + sigRange * (maxSignalDeviationPercent / 100);
                            if (currentPrice > maxAllowed) return null;
                        } else {
                            const minAllowed = lows[k] - sigRange * (maxSignalDeviationPercent / 100);
                            if (currentPrice < minAllowed) return null;
                        }
                    }

                    const sigTime = getCandleCloseTime(k, timestamps, tf);
                    const isAlignedNow = dir === 'LONG'
                        ? (curE10 > curE20 && curE20 > curE30 && curE30 > curE40)
                        : (curE10 < curE20 && curE20 < curE30 && curE30 < curE40);

                    return {
                        tf,
                        lag: sigLag,
                        crossingCount: 1,
                        isSqueeze: false,
                        squeezeVal: ampPct,
                        direction: dir,
                        crossingLags: [sigLag],
                        crossingTimes: [sigTime],
                        bodyRatio: bodyPct,
                        ampValid: true,
                        volValid: true,
                        maxVolRatio,
                        maxQuoteVol,
                        isConsecutiveRising,
                        bodyValid: true,
                        isAligned: isAlignedNow,
                        isCandleCrossed: true,
                        isMaCrossed: false,
                        isPreWaitEma30: false,
                        crossType: 'candle_range',
                        triggerSources: ['candle_range'],
                        initialSignalClose,
                        crossBarClose: initialSignalClose,
                        triggerBarTime,
                        isClosed: true,
                        isPendingGray: false,
                        kOpen: opens[k],
                        kClose: closes[k],
                        kHigh: highs[k],
                        kLow: lows[k],
                        signalTime: sigTime,
                    };
                }
            }

            if ((dir === 'LONG' && closes[idx] < curMinEma) || (dir === 'SHORT' && closes[idx] > curMaxEma)) {
                return null;
            }

            const elapsedBars = idx - crossIdx;
            const remainingBars = crossHoldBars - elapsedBars;
            if (remainingBars > 0) {
                return {
                    tf,
                    lag: elapsedBars,
                    crossingCount: 1,
                    isSqueeze: false,
                    squeezeVal: latestMetrics.ampPct,
                    direction: dir,
                    crossingLags: [elapsedBars],
                    crossingTimes: [triggerBarTime],
                    bodyRatio: latestMetrics.bodyPct,
                    ampValid: latestMetrics.ampOk,
                    volValid: latestMetrics.volValid,
                    maxVolRatio: latestMetrics.maxVolRatio,
                    maxQuoteVol: latestMetrics.maxQuoteVol,
                    isConsecutiveRising: latestMetrics.isConsecutiveRising,
                    bodyValid: latestMetrics.bodyOk,
                    isAligned: false,
                    isCandleCrossed: true,
                    isMaCrossed: false,
                    isPreWaitEma30: true,
                    crossType: 'candle_range',
                    triggerSources: ['candle_range'],
                    initialSignalClose,
                    crossBarClose: initialSignalClose,
                    remainingBars,
                    blockReason: latestBlockReason || '待9宫格与顺势达标',
                    triggerBarTime,
                    preWaitElapsedBars: elapsedBars,
                    preWaitTotalBars: crossHoldBars,
                    isClosed: false,
                    isPendingGray: false,
                    kOpen: opens[idx],
                    kClose: closes[idx],
                    kHigh: highs[idx],
                    kLow: lows[idx],
                    signalTime: triggerBarTime,
                };
            }

            return null;
        };

        const resCandleL = evalCandleRangeCrossDirection('LONG');
        const resCandleS = evalCandleRangeCrossDirection('SHORT');
        for (const candRes of [resCandleL, resCandleS]) {
            if (!candRes) continue;
            upsertList2Result(results, candRes);
        }
    }

    // =========================================================================
    // ⚡ [USER MANDATORY RULE - EMA10穿越EMA30前置折叠等待蓄势区]
    // 核心逻辑：若常规发散/穿越尚未正式成立 (或EMA40尚未穿越)，检查过去设定根数 (ema30PreWaitBars) 内
    // 是否发生过 EMA10 穿越 EMA30 且当前均线未被破坏。
    // 若满足，则进入列表2折叠等待区域，提前纳入毫秒级VIP监听池！
    // 一旦EMA40穿越完成且对应K线收盘，直接无缝晋升为正式信号！
    // =========================================================================
    const enableEma30PreWait = config.enableEma30PreWait !== undefined ? !!config.enableEma30PreWait : true;
    const ema30PreWaitBars = (config.ema30PreWaitBars !== undefined && !Number.isNaN(config.ema30PreWaitBars))
        ? Math.max(1, config.ema30PreWaitBars)
        : 5;

    if (results.length === 0 && enableEma30PreWait && closes.length >= 40 && !isEma10x30StandaloneFlow && !isEma4CandleStandaloneFlow && !isCandleRangeStandaloneFlow) {
        // 从当前K线往前追溯 EMA10 穿越 EMA30 / EMA40
        const maxCheckLag = Math.min(ema30PreWaitBars, closes.length - 35);
        const maLookbackLimitPreWait = (config.maCrossLookbackBars !== undefined && !Number.isNaN(config.maCrossLookbackBars))
            ? Math.max(1, config.maCrossLookbackBars)
            : 15;
        const reqFirstMaOnlyPreWait = config.requireFirstMaCrossOnly ?? false;

        let foundPreWaitL = false;
        let foundPreWaitS = false;
        let preWaitLagL = 0;
        let preWaitLagS = 0;
        let preWaitInitialIdxL = idx;
        let preWaitInitialIdxS = idx;
        let preWaitInitialCloseL: number | undefined = undefined;
        let preWaitInitialCloseS: number | undefined = undefined;

        let foundPromotedL = false;
        let foundPromotedS = false;
        let promotedLagL = 0;
        let promotedLagS = 0;
        let promotedTimeL = 0;
        let promotedTimeS = 0;
        let confirmedIdxL = idx;
        let confirmedIdxS = idx;
        let promotedInitialIdxL = idx;
        let promotedInitialIdxS = idx;
        let promotedInitialCloseL: number | undefined = undefined;
        let promotedInitialCloseS: number | undefined = undefined;
        let promotedBodyRatioL = 100;
        let promotedBodyRatioS = 100;
        let promotedAmpL = 1;
        let promotedAmpS = 1;
        let promotedFirstMaCrossL = false;
        let promotedFirstMaCrossS = false;

        // 当前 EMA 状态
        const curE10 = getEmaVal(ema10, idx, 10);
        const curE20 = getEmaVal(ema20, idx, 20);
        const curE30 = getEmaVal(ema30, idx, 30);
        const curE40 = getEmaVal(ema40, idx, 40);
        const curE80 = checkEma80Conflict ? getEmaVal(ema80, idx, 80) : null;

        if (curE10 !== null && curE30 !== null && curE40 !== null) {
            const curMinEma = curE20 !== null ? Math.min(curE10, curE20, curE30, curE40) : Math.min(curE10, curE30, curE40);
            const curMaxEma = curE20 !== null ? Math.max(curE10, curE20, curE30, curE40) : Math.max(curE10, curE30, curE40);
            const curConflictL = checkEma80Conflict && (curE80 === null || curE80 >= curMinEma);
            const curConflictS = checkEma80Conflict && (curE80 === null || curE80 <= curMaxEma);

            const needStrictAlignPreWait = reqAlignGlobal
                ? ((config.crossingDivergenceLogic || 'AND') !== 'OR' || !reqMaGlobal)
                : (!reqCandleGlobal && !reqMaGlobal);

            // =================================================================
            // 多头分支
            // =================================================================
            // 阶段 1：多头蓄势折叠区 (EMA10 > EMA30 但尚未完成 EMA40 穿越, 即 curE10 <= curE40)
            if (!curConflictL && curE10 > curE30 && curE10 <= curE40 && (curE20 === null || curE10 > curE20)) {
                for (let pLag = 1; pLag <= maxCheckLag; pLag++) {
                    const cIdx = idx - pLag;
                    const pE10 = getEmaVal(ema10, cIdx, 10);
                    const pE30 = getEmaVal(ema30, cIdx, 30);
                    const prevE10 = getEmaVal(ema10, cIdx - 1, 10);
                    const prevE30 = getEmaVal(ema30, cIdx - 1, 30);
                    if (pE10 !== null && pE30 !== null && prevE10 !== null && prevE30 !== null) {
                        // 发生金叉穿越
                        if ((prevE10 <= prevE30 && pE10 > pE30) || (prevE10 < prevE30 && pE10 >= pE30)) {
                            foundPreWaitL = true;
                            preWaitLagL = pLag;
                            preWaitInitialIdxL = cIdx;
                            preWaitInitialCloseL = closes[cIdx];
                            break;
                        }
                    }
                }
            }
            // 阶段 2：多头无缝自动晋升 (EMA10 向上穿越 EMA40，且回溯窗口内已完成 EMA20/30 穿越 + EMA10 站稳三线之上 + 已收盘阳线 + 严格过滤门禁)
            else if (!curConflictL && curE10 > curE40 && curE10 > curE30 && curE20 !== null && curE10 > curE20) {
                // 仅在已收盘K线 (pLag >= 1) 中追溯过去设定根数内 EMA10 向上金叉穿越 EMA40
                for (let pLag = 1; pLag <= maxCheckLag; pLag++) {
                    const cIdx = idx - pLag;
                    const pE10 = getEmaVal(ema10, cIdx, 10);
                    const pE40 = getEmaVal(ema40, cIdx, 40);
                    const prevE10 = getEmaVal(ema10, cIdx - 1, 10);
                    const prevE40 = getEmaVal(ema40, cIdx - 1, 40);
                    if (pE10 !== null && pE40 !== null && prevE10 !== null && prevE40 !== null) {
                        if ((prevE10 <= prevE40 && pE10 > pE40) || (prevE10 < prevE40 && pE10 >= pE40)) {
                            // 1. 核验过去 maLookbackLimitPreWait 根 K 线内是否完成 EMA20 与 EMA30 金叉穿越
                            let cross20IdxL: number | null = null;
                            let cross30IdxL: number | null = null;
                            const searchMinIdxL = Math.max(minHistoryNeeded, cIdx - maLookbackLimitPreWait);
                            for (let b = cIdx; b >= searchMinIdxL; b--) {
                                const bE10 = getEmaVal(ema10, b, 10);
                                const pbE10 = getEmaVal(ema10, b - 1, 10);
                                if (bE10 === null || pbE10 === null) continue;
                                if (cross20IdxL === null) {
                                    const bE20 = getEmaVal(ema20, b, 20);
                                    const pbE20 = getEmaVal(ema20, b - 1, 20);
                                    if (bE20 !== null && pbE20 !== null && pbE10 <= pbE20 && bE10 > bE20) cross20IdxL = b;
                                }
                                if (cross30IdxL === null) {
                                    const bE30 = getEmaVal(ema30, b, 30);
                                    const pbE30 = getEmaVal(ema30, b - 1, 30);
                                    if (bE30 !== null && pbE30 !== null && pbE10 <= pbE30 && bE10 > bE30) cross30IdxL = b;
                                }
                                if (cross20IdxL !== null && cross30IdxL !== null) break;
                            }
                            const hasCrossedAllL = cross20IdxL !== null && cross30IdxL !== null && cross20IdxL <= cIdx && cross30IdxL <= cIdx;
                            if (!hasCrossedAllL) continue;

                            // 2. 核验【仅限首次穿越】
                            let wasBelowL = true;
                            const checkBackLimitL = Math.max(0, cIdx - 8);
                            for (let b = cIdx - 2; b >= checkBackLimitL; b--) {
                                const b10 = getEmaVal(ema10, b, 10);
                                const b40 = getEmaVal(ema40, b, 40);
                                if (b10 !== null && b40 !== null && b10 > b40) {
                                    wasBelowL = false;
                                    break;
                                }
                            }
                            if (reqFirstMaOnlyPreWait && !wasBelowL) continue;

                            // 3. 🔒【同向收盘 + 相对初始信号收盘价位移确认铁律】：EMA10 站稳三线之上 + 已收盘阳线且收高于初始信号K线收盘价
                            const initialIdxL = cross30IdxL as number;
                            const initialCloseL = closes[initialIdxL];
                            const searchEnd = idx - 1;
                            let foundBull = false;
                            let cTarget = cIdx;
                            let aborted = false;
                            for (let f = cIdx; f <= searchEnd; f++) {
                                const fE10 = getEmaVal(ema10, f, 10);
                                const fE20 = getEmaVal(ema20, f, 20);
                                const fE30 = getEmaVal(ema30, f, 30);
                                const fE40 = getEmaVal(ema40, f, 40);
                                if (fE10 === null || fE20 === null || fE30 === null || fE40 === null) {
                                    aborted = true;
                                    break;
                                }
                                if (fE10 <= fE20 || fE10 <= fE30 || fE10 <= fE40) {
                                    aborted = true;
                                    break;
                                }
                                const isSeqOk = !needStrictAlignPreWait || (fE20 > fE30 && fE30 > fE40);
                                const alignPromL = validateFinalSignalCandleAlignment({
                                    direction: 'LONG',
                                    open: opens[f],
                                    close: closes[f],
                                    initialSignalClose: initialCloseL,
                                    requireDisplacementFromInitial: f > initialIdxL,
                                });
                                if (isSeqOk && alignPromL.passed) {
                                    cTarget = f;
                                    foundBull = true;
                                    break;
                                }
                            }

                            // 确保从确认 K 线 cTarget 到最新 K 线期间 EMA10 未跌破 20/30/40 任一均线
                            if (foundBull && !aborted) {
                                for (let f = cTarget + 1; f <= idx; f++) {
                                    const fE10 = getEmaVal(ema10, f, 10);
                                    const fE20 = getEmaVal(ema20, f, 20);
                                    const fE30 = getEmaVal(ema30, f, 30);
                                    const fE40 = getEmaVal(ema40, f, 40);
                                    if (fE10 !== null && ((fE20 !== null && fE10 <= fE20) || (fE30 !== null && fE10 <= fE30) || (fE40 !== null && fE10 <= fE40))) {
                                        aborted = true;
                                        break;
                                    }
                                }
                            }

                            const isCurrentBullReady = curE20 !== null && curE10 > curE20 && curE10 > curE30 && curE10 > curE40 && (!needStrictAlignPreWait || (curE20 > curE30 && curE30 > curE40));
                            if (foundBull && !aborted && isCurrentBullReady) {
                                // 4. 严格过滤条件核验 (振幅、实体占比、周期放量)
                                const cRangeL = Math.max(0, highs[cTarget] - lows[cTarget]);
                                const cAmpL = opens[cTarget] > 0 ? (cRangeL / opens[cTarget]) * 100 : 0;
                                const cBodyRatioL = cRangeL > 0 ? ((closes[cTarget] - opens[cTarget]) / cRangeL) * 100 : 0;
                                const cAmpOkL = cAmpL >= squeezeThreshold && cAmpL <= maxAmplitude;
                                const cBodyOkL = cBodyRatioL >= minBodyRatio;

                                const winBars = Math.max(1, strictVolWindow);
                                const winStart = Math.max(0, idx - winBars + 1);
                                const baseVolStart = Math.max(0, winStart - 20);
                                const baseVolSlice = volumes.slice(baseVolStart, winStart);
                                const avgBaseVol = baseVolSlice.length > 0 ? (baseVolSlice.reduce((a, b) => a + b, 0) / baseVolSlice.length) : (volumes[winStart] || 1);
                                let maxVolRatioL = 0;
                                let maxQuoteVolL = 0;
                                for (let w = Math.min(winStart, cTarget); w <= idx; w++) {
                                    const cVol = volumes[w] || 0;
                                    const cQuote = (closes[w] || 0) * cVol;
                                    const r = avgBaseVol > 0 ? cVol / avgBaseVol : 0;
                                    if (r > maxVolRatioL) maxVolRatioL = r;
                                    if (cQuote > maxQuoteVolL) maxQuoteVolL = cQuote;
                                }
                                const cVolOkL = maxVolRatioL >= Math.max(0.1, volMultiplier) && (strictMinQuoteVolume <= 0 || maxQuoteVolL >= strictMinQuoteVolume);

                                if (!strictFiltering || (cAmpOkL && cBodyOkL && cVolOkL)) {
                                    foundPromotedL = true;
                                    promotedLagL = Math.max(1, idx - cTarget);
                                    confirmedIdxL = cTarget;
                                    promotedInitialIdxL = initialIdxL;
                                    promotedInitialCloseL = initialCloseL;
                                    promotedTimeL = getCandleCloseTime(cTarget, timestamps, tf);
                                    promotedAmpL = cAmpL;
                                    promotedBodyRatioL = cBodyRatioL;
                                    promotedFirstMaCrossL = wasBelowL;
                                    break;
                                }
                            } else if (!aborted) {
                                // 穿越已发生但对应K线方向相反/未越过初始收盘价或尚未收出同向阳线：继续留在折叠等待区等待确认
                                foundPreWaitL = true;
                                preWaitLagL = Math.max(1, idx - initialIdxL);
                                preWaitInitialIdxL = initialIdxL;
                                preWaitInitialCloseL = initialCloseL;
                                break;
                            }
                        }
                    }
                }
            }

            // =================================================================
            // 空头分支
            // =================================================================
            // 阶段 1：空头蓄势折叠区 (EMA10 < EMA30 但尚未完成 EMA40 穿越, 即 curE10 >= curE40)
            if (!curConflictS && curE10 < curE30 && curE10 >= curE40 && (curE20 === null || curE10 < curE20)) {
                for (let pLag = 1; pLag <= maxCheckLag; pLag++) {
                    const cIdx = idx - pLag;
                    const pE10 = getEmaVal(ema10, cIdx, 10);
                    const pE30 = getEmaVal(ema30, cIdx, 30);
                    const prevE10 = getEmaVal(ema10, cIdx - 1, 10);
                    const prevE30 = getEmaVal(ema30, cIdx - 1, 30);
                    if (pE10 !== null && pE30 !== null && prevE10 !== null && prevE30 !== null) {
                        // 发生死叉穿越
                        if ((prevE10 >= prevE30 && pE10 < pE30) || (prevE10 > prevE30 && pE10 <= pE30)) {
                            foundPreWaitS = true;
                            preWaitLagS = pLag;
                            preWaitInitialIdxS = cIdx;
                            preWaitInitialCloseS = closes[cIdx];
                            break;
                        }
                    }
                }
            }
            // 阶段 2：空头无缝自动晋升 (EMA10 向下死叉穿越 EMA40，且回溯窗口内已完成 EMA20/30 穿越 + EMA10 立于三线之下 + 已收盘阴线 + 严格过滤门禁)
            else if (!curConflictS && curE10 < curE40 && curE10 < curE30 && curE20 !== null && curE10 < curE20) {
                // 仅在已收盘K线 (pLag >= 1) 中追溯过去设定根数内 EMA10 向下死叉穿越 EMA40
                for (let pLag = 1; pLag <= maxCheckLag; pLag++) {
                    const cIdx = idx - pLag;
                    const pE10 = getEmaVal(ema10, cIdx, 10);
                    const pE40 = getEmaVal(ema40, cIdx, 40);
                    const prevE10 = getEmaVal(ema10, cIdx - 1, 10);
                    const prevE40 = getEmaVal(ema40, cIdx - 1, 40);
                    if (pE10 !== null && pE40 !== null && prevE10 !== null && prevE40 !== null) {
                        if ((prevE10 >= prevE40 && pE10 < pE40) || (prevE10 > prevE40 && pE10 <= pE40)) {
                            // 1. 核验过去 maLookbackLimitPreWait 根 K 线内是否完成 EMA20 与 EMA30 死叉穿越
                            let cross20IdxS: number | null = null;
                            let cross30IdxS: number | null = null;
                            const searchMinIdxS = Math.max(minHistoryNeeded, cIdx - maLookbackLimitPreWait);
                            for (let b = cIdx; b >= searchMinIdxS; b--) {
                                const bE10 = getEmaVal(ema10, b, 10);
                                const pbE10 = getEmaVal(ema10, b - 1, 10);
                                if (bE10 === null || pbE10 === null) continue;
                                if (cross20IdxS === null) {
                                    const bE20 = getEmaVal(ema20, b, 20);
                                    const pbE20 = getEmaVal(ema20, b - 1, 20);
                                    if (bE20 !== null && pbE20 !== null && pbE10 >= pbE20 && bE10 < bE20) cross20IdxS = b;
                                }
                                if (cross30IdxS === null) {
                                    const bE30 = getEmaVal(ema30, b, 30);
                                    const pbE30 = getEmaVal(ema30, b - 1, 30);
                                    if (bE30 !== null && pbE30 !== null && pbE10 >= pbE30 && bE10 < bE30) cross30IdxS = b;
                                }
                                if (cross20IdxS !== null && cross30IdxS !== null) break;
                            }
                            const hasCrossedAllS = cross20IdxS !== null && cross30IdxS !== null && cross20IdxS <= cIdx && cross30IdxS <= cIdx;
                            if (!hasCrossedAllS) continue;

                            // 2. 核验【仅限首次穿越】
                            let wasAboveS = true;
                            const checkBackLimitS = Math.max(0, cIdx - 8);
                            for (let b = cIdx - 2; b >= checkBackLimitS; b--) {
                                const b10 = getEmaVal(ema10, b, 10);
                                const b40 = getEmaVal(ema40, b, 40);
                                if (b10 !== null && b40 !== null && b10 < b40) {
                                    wasAboveS = false;
                                    break;
                                }
                            }
                            if (reqFirstMaOnlyPreWait && !wasAboveS) continue;

                            // 3. 🔒【同向收盘 + 相对初始信号收盘价位移确认铁律】：EMA10 站稳三线之下 + 已收盘阴线且收低于初始信号K线收盘价
                            const initialIdxS = cross30IdxS as number;
                            const initialCloseS = closes[initialIdxS];
                            const searchEnd = idx - 1;
                            let foundBear = false;
                            let cTarget = cIdx;
                            let aborted = false;
                            for (let f = cIdx; f <= searchEnd; f++) {
                                const fE10 = getEmaVal(ema10, f, 10);
                                const fE20 = getEmaVal(ema20, f, 20);
                                const fE30 = getEmaVal(ema30, f, 30);
                                const fE40 = getEmaVal(ema40, f, 40);
                                if (fE10 === null || fE20 === null || fE30 === null || fE40 === null) {
                                    aborted = true;
                                    break;
                                }
                                if (fE10 >= fE20 || fE10 >= fE30 || fE10 >= fE40) {
                                    aborted = true;
                                    break;
                                }
                                const isSeqOk = !needStrictAlignPreWait || (fE20 < fE30 && fE30 < fE40);
                                const alignPromS = validateFinalSignalCandleAlignment({
                                    direction: 'SHORT',
                                    open: opens[f],
                                    close: closes[f],
                                    initialSignalClose: initialCloseS,
                                    requireDisplacementFromInitial: f > initialIdxS,
                                });
                                if (isSeqOk && alignPromS.passed) {
                                    cTarget = f;
                                    foundBear = true;
                                    break;
                                }
                            }

                            // 确保从确认 K 线 cTarget 到最新 K 线期间 EMA10 未升破 20/30/40 任一均线
                            if (foundBear && !aborted) {
                                for (let f = cTarget + 1; f <= idx; f++) {
                                    const fE10 = getEmaVal(ema10, f, 10);
                                    const fE20 = getEmaVal(ema20, f, 20);
                                    const fE30 = getEmaVal(ema30, f, 30);
                                    const fE40 = getEmaVal(ema40, f, 40);
                                    if (fE10 !== null && ((fE20 !== null && fE10 >= fE20) || (fE30 !== null && fE10 >= fE30) || (fE40 !== null && fE10 >= fE40))) {
                                        aborted = true;
                                        break;
                                    }
                                }
                            }

                            const isCurrentBearReady = curE20 !== null && curE10 < curE20 && curE10 < curE30 && curE10 < curE40 && (!needStrictAlignPreWait || (curE20 < curE30 && curE30 < curE40));
                            if (foundBear && !aborted && isCurrentBearReady) {
                                // 4. 严格过滤条件核验 (振幅、实体占比、周期放量)
                                const cRangeS = Math.max(0, highs[cTarget] - lows[cTarget]);
                                const cAmpS = opens[cTarget] > 0 ? (cRangeS / opens[cTarget]) * 100 : 0;
                                const cBodyRatioS = cRangeS > 0 ? ((opens[cTarget] - closes[cTarget]) / cRangeS) * 100 : 0;
                                const cAmpOkS = cAmpS >= squeezeThreshold && cAmpS <= maxAmplitude;
                                const cBodyOkS = cBodyRatioS >= minBodyRatio;

                                const winBars = Math.max(1, strictVolWindow);
                                const winStart = Math.max(0, idx - winBars + 1);
                                const baseVolStart = Math.max(0, winStart - 20);
                                const baseVolSlice = volumes.slice(baseVolStart, winStart);
                                const avgBaseVol = baseVolSlice.length > 0 ? (baseVolSlice.reduce((a, b) => a + b, 0) / baseVolSlice.length) : (volumes[winStart] || 1);
                                let maxVolRatioS = 0;
                                let maxQuoteVolS = 0;
                                for (let w = Math.min(winStart, cTarget); w <= idx; w++) {
                                    const cVol = volumes[w] || 0;
                                    const cQuote = (closes[w] || 0) * cVol;
                                    const r = avgBaseVol > 0 ? cVol / avgBaseVol : 0;
                                    if (r > maxVolRatioS) maxVolRatioS = r;
                                    if (cQuote > maxQuoteVolS) maxQuoteVolS = cQuote;
                                }
                                const cVolOkS = maxVolRatioS >= Math.max(0.1, volMultiplier) && (strictMinQuoteVolume <= 0 || maxQuoteVolS >= strictMinQuoteVolume);

                                if (!strictFiltering || (cAmpOkS && cBodyOkS && cVolOkS)) {
                                    foundPromotedS = true;
                                    promotedLagS = Math.max(1, idx - cTarget);
                                    confirmedIdxS = cTarget;
                                    promotedInitialIdxS = initialIdxS;
                                    promotedInitialCloseS = initialCloseS;
                                    promotedTimeS = getCandleCloseTime(cTarget, timestamps, tf);
                                    promotedAmpS = cAmpS;
                                    promotedBodyRatioS = cBodyRatioS;
                                    promotedFirstMaCrossS = wasAboveS;
                                    break;
                                }
                            } else if (!aborted) {
                                // 穿越已发生但对应K线方向相反/未越过初始收盘价或尚未收出同向阴线：继续留在折叠等待区等待确认
                                foundPreWaitS = true;
                                preWaitLagS = Math.max(1, idx - initialIdxS);
                                preWaitInitialIdxS = initialIdxS;
                                preWaitInitialCloseS = initialCloseS;
                                break;
                            }
                        }
                    }
                }
            }
        }

        // 优先推送已正式晋升的标准显示区信号 (isPreWaitEma30: false)
        if (foundPromotedL) {
            const promotedAlignedL = curE10 !== null && curE20 !== null && curE30 !== null && curE40 !== null && curE10 > curE20 && curE20 > curE30 && curE30 > curE40;
            results.push({
                tf,
                lag: promotedLagL,
                crossingCount: 1,
                isSqueeze: false,
                squeezeVal: promotedAmpL,
                direction: 'LONG',
                crossingLags: [promotedLagL],
                crossingTimes: [promotedTimeL],
                bodyRatio: promotedBodyRatioL,
                ampValid: true,
                volValid: true,
                bodyValid: true,
                isAligned: promotedAlignedL,
                isCandleCrossed: false,
                isMaCrossed: true,
                isFirstMaCross: promotedFirstMaCrossL,
                isPreWaitEma30: false, // ⚡ 彻底解除折叠等待状态，正式晋升为列表2标准显示区！
                crossType: 'ema10_30',
                initialSignalClose: promotedInitialCloseL,
                crossBarClose: promotedInitialCloseL,
                triggerBarTime: getCandleCloseTime(promotedInitialIdxL, timestamps, tf),
                triggerSources: normalizeTriggerSources(['ema_cross', promotedAlignedL && reqAlignGlobal ? 'ema_divergence' : undefined]),
                isClosed: true,
                kOpen: opens[confirmedIdxL],
                kClose: closes[confirmedIdxL],
                kHigh: highs[confirmedIdxL],
                kLow: lows[confirmedIdxL],
                signalTime: promotedTimeL
            });
        } else if (foundPromotedS) {
            const promotedAlignedS = curE10 !== null && curE20 !== null && curE30 !== null && curE40 !== null && curE10 < curE20 && curE20 < curE30 && curE30 < curE40;
            results.push({
                tf,
                lag: promotedLagS,
                crossingCount: 1,
                isSqueeze: false,
                squeezeVal: promotedAmpS,
                direction: 'SHORT',
                crossingLags: [promotedLagS],
                crossingTimes: [promotedTimeS],
                bodyRatio: promotedBodyRatioS,
                ampValid: true,
                volValid: true,
                bodyValid: true,
                isAligned: promotedAlignedS,
                isCandleCrossed: false,
                isMaCrossed: true,
                isFirstMaCross: promotedFirstMaCrossS,
                isPreWaitEma30: false, // ⚡ 彻底解除折叠等待状态，正式晋升为列表2标准显示区！
                crossType: 'ema10_30',
                initialSignalClose: promotedInitialCloseS,
                crossBarClose: promotedInitialCloseS,
                triggerBarTime: getCandleCloseTime(promotedInitialIdxS, timestamps, tf),
                triggerSources: normalizeTriggerSources(['ema_cross', promotedAlignedS && reqAlignGlobal ? 'ema_divergence' : undefined]),
                isClosed: true,
                kOpen: opens[confirmedIdxS],
                kClose: closes[confirmedIdxS],
                kHigh: highs[confirmedIdxS],
                kLow: lows[confirmedIdxS],
                signalTime: promotedTimeS
            });
        } else if (foundPreWaitL) {
            const candleRangeL = Math.max(0, highs[idx] - lows[idx]);
            const ampL = opens[idx] > 0 ? (candleRangeL / opens[idx]) * 100 : 1;
            const waitTriggerTimeL = getCandleCloseTime(preWaitInitialIdxL, timestamps, tf);
            results.push({
                tf,
                lag: preWaitLagL,
                crossingCount: 1,
                isSqueeze: false,
                squeezeVal: ampL,
                direction: 'LONG',
                crossingLags: [preWaitLagL],
                crossingTimes: [waitTriggerTimeL],
                bodyRatio: 100,
                ampValid: true,
                volValid: true,
                bodyValid: true,
                isAligned: false,
                isPreWaitEma30: true,
                crossType: 'ema10_30',
                initialSignalClose: preWaitInitialCloseL,
                crossBarClose: preWaitInitialCloseL,
                triggerSources: ['ema_cross'],
                remainingBars: Math.max(0, ema30PreWaitBars - preWaitLagL),
                triggerBarTime: waitTriggerTimeL,
                preWaitElapsedBars: preWaitLagL,
                preWaitTotalBars: ema30PreWaitBars,
                isClosed: false,
                kOpen: opens[idx],
                kClose: closes[idx],
                kHigh: highs[idx],
                kLow: lows[idx],
                signalTime: waitTriggerTimeL
            });
        } else if (foundPreWaitS) {
            const candleRangeS = Math.max(0, highs[idx] - lows[idx]);
            const ampS = opens[idx] > 0 ? (candleRangeS / opens[idx]) * 100 : 1;
            const waitTriggerTimeS = getCandleCloseTime(preWaitInitialIdxS, timestamps, tf);
            results.push({
                tf,
                lag: preWaitLagS,
                crossingCount: 1,
                isSqueeze: false,
                squeezeVal: ampS,
                direction: 'SHORT',
                crossingLags: [preWaitLagS],
                crossingTimes: [waitTriggerTimeS],
                bodyRatio: 100,
                ampValid: true,
                volValid: true,
                bodyValid: true,
                isAligned: false,
                isPreWaitEma30: true,
                crossType: 'ema10_30',
                initialSignalClose: preWaitInitialCloseS,
                crossBarClose: preWaitInitialCloseS,
                triggerSources: ['ema_cross'],
                remainingBars: Math.max(0, ema30PreWaitBars - preWaitLagS),
                triggerBarTime: waitTriggerTimeS,
                preWaitElapsedBars: preWaitLagS,
                preWaitTotalBars: ema30PreWaitBars,
                isClosed: false,
                kOpen: opens[idx],
                kClose: closes[idx],
                kHigh: highs[idx],
                kLow: lows[idx],
                signalTime: waitTriggerTimeS
            });
        }
    }

    // =========================================================================
    // 🐜 [并列独立规则：蚂蚁建仓 (Ant Accumulation)]
    // 与 K线穿越 / 均线穿越 / 均线发散 完全同步上游 K 线源；触发时跳过 9 宫格直达信号 K 线/列表3-4
    // =========================================================================
    if (reqAntEntry) {
        const antResults = evaluateAntAccumulation({
            symbol,
            tf,
            closes,
            highs,
            lows,
            opens,
            volumes,
            timestamps,
            config,
            scanConfig,
            maxNewLag,
            quoteVolumes: klineExtras?.quoteVolumes,
            takerBuyBaseVolumes: klineExtras?.takerBuyBaseVolumes,
            takerBuyQuoteVolumes: klineExtras?.takerBuyQuoteVolumes,
        });
        for (const antSig of antResults) {
            upsertList2Result(results, antSig);
        }
    }

    // Final filter: If we found nothing relevant to the trigger mode, return empty
    if (results.length === 0) return [];

    return results;
}
