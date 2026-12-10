import { calculateEMA } from '../indicators';
import { List2Config, List2GroupedResult, ScanConfig } from '../../components/Scanner/scannerTypes';
import {
    getEffectiveAmplitudeRange,
    getEffectiveMinTurnoverU,
    getTimeframeAmplitudeMultiplier,
    normalizeStrictRulesConfig,
    parseTimeframeMinutes,
} from './list2_strict_rules';
import { validateFinalSignalCandleAlignment } from './list2_signal_validation';

export const ANT_ACCUMULATION_PARAM_BOUNDS = {
    lookbackBars: { min: 8, max: 30, step: 1, defaultValue: 16 },
    minRSquared: { min: 0.45, max: 0.92, step: 0.01, defaultValue: 0.70 },
    minTakerImbalancePct: { min: 50, max: 70, step: 1, defaultValue: 54 },
    minSlopePct: { min: 0.5, max: 5.0, step: 0.1, defaultValue: 1.5 },
    maxSlopePct: { min: 3.0, max: 20.0, step: 0.5, defaultValue: 7.0 },
    minAvgTurnoverPerMinU: { min: 1000, max: 50000, step: 500, defaultValue: 5000 },
} as const;

export interface AntAccumulationInput {
    symbol: string;
    tf: string;
    closes: number[];
    highs: number[];
    lows: number[];
    opens: number[];
    volumes: number[];
    timestamps: number[];
    config: List2Config;
    scanConfig?: Partial<ScanConfig> | null;
    maxNewLag?: number;
    quoteVolumes?: number[];
    takerBuyBaseVolumes?: number[];
    takerBuyQuoteVolumes?: number[];
}

const clampNumber = (val: unknown, min: number, max: number, fallback: number): number => {
    if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
    return Math.min(max, Math.max(min, val));
};

export interface NormalizedAntAccumulationConfig {
    lookbackBars: number;
    minRSquared: number;
    minTakerImbalancePct: number;
    minSlopePct: number;
    maxSlopePct: number;
    minAvgTurnoverPerMinU: number;
}

export function normalizeAntAccumulationConfig(config: Partial<List2Config>): NormalizedAntAccumulationConfig {
    const b = ANT_ACCUMULATION_PARAM_BOUNDS;
    const lookbackBars = Math.round(clampNumber(config.antLookbackBars, b.lookbackBars.min, b.lookbackBars.max, b.lookbackBars.defaultValue));
    const minRSquared = +clampNumber(config.antMinRSquared, b.minRSquared.min, b.minRSquared.max, b.minRSquared.defaultValue).toFixed(2);
    const minTakerImbalancePct = Math.round(clampNumber(config.antMinTakerImbalancePct, b.minTakerImbalancePct.min, b.minTakerImbalancePct.max, b.minTakerImbalancePct.defaultValue));
    const minSlopePct = +clampNumber(config.antMinSlopePct, b.minSlopePct.min, b.minSlopePct.max, b.minSlopePct.defaultValue).toFixed(1);
    const rawMaxSlope = +clampNumber(config.antMaxSlopePct, b.maxSlopePct.min, b.maxSlopePct.max, b.maxSlopePct.defaultValue).toFixed(1);
    const maxSlopePct = Math.max(minSlopePct + 0.5, rawMaxSlope);
    const minAvgTurnoverPerMinU = Math.round(clampNumber(config.antMinAvgTurnoverPerMinU, b.minAvgTurnoverPerMinU.min, b.minAvgTurnoverPerMinU.max, b.minAvgTurnoverPerMinU.defaultValue));

    return {
        lookbackBars,
        minRSquared,
        minTakerImbalancePct,
        minSlopePct,
        maxSlopePct,
        minAvgTurnoverPerMinU,
    };
}

interface AntWindowAudit {
    passed: boolean;
    direction: 'LONG' | 'SHORT';
    rSquared: number;
    takerImbalancePct: number;
    slopePct: number;
    avgTurnoverPerMinU: number;
    maxBarAmpPct: number;
}

/**
 * 蚂蚁建仓（Ant Accumulation）独立发现引擎：
 * 1. 读取与其余三项完全同步的上游 K 线，跳过 9 宫格直接走专属条件；
 * 2. 以线性回归 R²、温和稳步累计坡度、单根防插针振幅上限、主动买卖失衡占比、
 *    周期自适应均分钟成交额及紧凑 EMA 支撑/压制共同判定隐蔽建仓波段；
 * 3. 同波次自动防重复，达标即标为正式信号 K 线推入列表 3 / 列表 4。
 */
export function evaluateAntAccumulation(input: AntAccumulationInput): List2GroupedResult[] {
    const {
        tf,
        closes,
        highs,
        lows,
        opens,
        volumes,
        timestamps,
        config,
        scanConfig,
        maxNewLag = 1,
        quoteVolumes,
        takerBuyBaseVolumes,
        takerBuyQuoteVolumes,
    } = input;

    if (!config.requireAntAccumulation) return [];

    const idx = closes.length - 1;
    const minHistoryNeeded = config.checkEma80Conflict ? 80 : 40;
    const antCfg = normalizeAntAccumulationConfig(config);
    const lookback = antCfg.lookbackBars;

    if (closes.length < Math.max(minHistoryNeeded, lookback + 5)) return [];

    const ema10 = calculateEMA(closes, 10);
    const ema20 = calculateEMA(closes, 20);
    const ema30 = calculateEMA(closes, 30);
    const ema40 = calculateEMA(closes, 40);
    const ema80 = config.checkEma80Conflict ? calculateEMA(closes, 80) : [];

    const getEmaVal = (arr: number[], index: number, period: number): number | null => {
        const offset = index - (period - 1);
        return offset >= 0 && offset < arr.length ? arr[offset] : null;
    };

    const tfMinutes = Math.max(1, parseTimeframeMinutes(tf));
    const tfAmpMult = getTimeframeAmplitudeMultiplier(tf);
    const effMinSlopePct = +(antCfg.minSlopePct * tfAmpMult).toFixed(2);
    const effMaxSlopePct = +(antCfg.maxSlopePct * tfAmpMult).toFixed(2);

    const normalizedStrict = normalizeStrictRulesConfig(config, scanConfig);
    const adaptiveAmpRange = getEffectiveAmplitudeRange(
        { ...normalizedStrict, autoScaleAmplitudeByTimeframe: true },
        tf
    );
    // 窗口内单根K线最大振幅不超过当前周期的自适应振幅上限（保底不低于温和坡度上限，避免预设极小时误杀）
    const maxSingleBarAmpCapPct = Math.max(adaptiveAmpRange.max, effMaxSlopePct * 0.85);

    // 周期自适应最低每分钟成交额
    const effWindowTurnoverRefU = getEffectiveMinTurnoverU(
        {
            ...normalizedStrict,
            autoScaleTurnoverByTimeframe: true,
            baseTurnoverPerMinuteU: antCfg.minAvgTurnoverPerMinU,
        },
        tf
    );
    const effMinTurnoverPerMinU = effWindowTurnoverRefU / tfMinutes;

    const retentionThreshold = (config.newModeRetention !== undefined && !Number.isNaN(config.newModeRetention))
        ? Math.max(1, config.newModeRetention)
        : 9;
    const lookbackLimit = (config.lookbackBars !== undefined && !Number.isNaN(config.lookbackBars))
        ? Math.max(1, config.lookbackBars)
        : 5;
    const scanLookbackLimit = Math.max(lookbackLimit, maxNewLag);
    const enableSignalDeviationFilter = !!config.enableSignalDeviationFilter;
    const maxSignalDeviationPercent = (config.maxSignalDeviationPercent !== undefined && !Number.isNaN(config.maxSignalDeviationPercent))
        ? Math.max(0, config.maxSignalDeviationPercent)
        : 50;
    const currentPrice = closes[idx] || 0;

    const auditWindowAtEnd = (endIdx: number, dir: 'LONG' | 'SHORT'): AntWindowAudit | null => {
        const startIdx = endIdx - lookback + 1;
        if (startIdx < minHistoryNeeded - lookback || endIdx >= idx || startIdx < 0) return null;

        const startClose = closes[startIdx];
        const endClose = closes[endIdx];
        if (!(startClose > 0 && endClose > 0)) return null;

        // 1. 线性回归 R² 与趋势斜率方向
        const n = lookback;
        const meanX = (n - 1) / 2;
        let sumY = 0;
        for (let i = 0; i < n; i++) {
            sumY += closes[startIdx + i];
        }
        const meanY = sumY / n;

        let sxx = 0;
        let sxy = 0;
        let syy = 0;
        for (let i = 0; i < n; i++) {
            const dx = i - meanX;
            const dy = closes[startIdx + i] - meanY;
            sxx += dx * dx;
            sxy += dx * dy;
            syy += dy * dy;
        }
        if (sxx <= 0 || syy <= 0) return null;

        const regSlope = sxy / sxx;
        const rSquared = Math.min(1, Math.max(0, (sxy * sxy) / (sxx * syy)));
        if (rSquared < antCfg.minRSquared) return null;

        const rawCumPct = ((endClose - startClose) / startClose) * 100;
        if (dir === 'LONG' && (regSlope <= 0 || rawCumPct <= 0)) return null;
        if (dir === 'SHORT' && (regSlope >= 0 || rawCumPct >= 0)) return null;

        const absSlopePct = Math.abs(rawCumPct);
        if (absSlopePct < effMinSlopePct || absSlopePct > effMaxSlopePct) return null;

        // 2. 单根K线最大振幅限制 + 成交额 + 主动买卖失衡统计
        let maxBarAmpPct = 0;
        let totalQuoteVol = 0;
        let totalBaseVol = 0;
        let realTakerBuyQuoteVol = 0;
        let realTakerBuyBaseVol = 0;
        let hasRealTakerQuote = true;
        let hasRealTakerBase = true;
        let estBuyQuoteVol = 0;

        for (let k = startIdx; k <= endIdx; k++) {
            const o = opens[k] || 0;
            const h = highs[k] || 0;
            const l = lows[k] || 0;
            const c = closes[k] || 0;
            const v = volumes[k] || 0;

            const barRange = Math.max(0, h - l);
            const barAmp = o > 0 ? (barRange / o) * 100 : 0;
            if (barAmp > maxBarAmpPct) maxBarAmpPct = barAmp;
            if (maxSingleBarAmpCapPct > 0 && barAmp > maxSingleBarAmpCapPct) {
                return null;
            }

            const qVol = (quoteVolumes && quoteVolumes[k] > 0) ? quoteVolumes[k] : c * v;
            totalQuoteVol += qVol;
            totalBaseVol += v;

            const tbQ = takerBuyQuoteVolumes?.[k];
            if (typeof tbQ === 'number' && Number.isFinite(tbQ) && tbQ >= 0 && qVol > 0 && tbQ <= qVol * 1.01) {
                realTakerBuyQuoteVol += Math.min(qVol, tbQ);
            } else {
                hasRealTakerQuote = false;
            }

            const tbB = takerBuyBaseVolumes?.[k];
            if (typeof tbB === 'number' && Number.isFinite(tbB) && tbB >= 0 && v > 0 && tbB <= v * 1.01) {
                realTakerBuyBaseVol += Math.min(v, tbB);
            } else {
                hasRealTakerBase = false;
            }

            // 价格-成交量方向不对称性兜底（用于合成周期如 10m 或无 taker 字段的历史数据）
            const clv = barRange > 0 ? (c - l) / barRange : (c >= o ? 0.65 : 0.35);
            const bodyDirBias = c > o ? 0.12 : c < o ? -0.12 : 0;
            const buyWeight = Math.min(0.92, Math.max(0.08, clv * 0.8 + 0.1 + bodyDirBias));
            estBuyQuoteVol += qVol * buyWeight;
        }

        const totalMinutes = n * tfMinutes;
        const avgTurnoverPerMinU = totalMinutes > 0 ? totalQuoteVol / totalMinutes : 0;
        if (avgTurnoverPerMinU < effMinTurnoverPerMinU) return null;

        let takerBuyPct = 50;
        if (hasRealTakerQuote && totalQuoteVol > 0) {
            takerBuyPct = (realTakerBuyQuoteVol / totalQuoteVol) * 100;
        } else if (hasRealTakerBase && totalBaseVol > 0) {
            takerBuyPct = (realTakerBuyBaseVol / totalBaseVol) * 100;
        } else if (totalQuoteVol > 0) {
            takerBuyPct = (estBuyQuoteVol / totalQuoteVol) * 100;
        }

        const takerImbalancePct = dir === 'LONG' ? takerBuyPct : (100 - takerBuyPct);
        if (takerImbalancePct < antCfg.minTakerImbalancePct) return null;

        // 3. 紧凑 EMA 支撑/压制检验
        const e10 = getEmaVal(ema10, endIdx, 10);
        const e20 = getEmaVal(ema20, endIdx, 20);
        const e80 = config.checkEma80Conflict ? getEmaVal(ema80, endIdx, 80) : null;
        if (e10 === null || e20 === null) return null;

        if (dir === 'LONG') {
            if (!(endClose > e20 && e10 >= e20 * 0.998)) return null;
            if (config.checkEma80Conflict && (e80 === null || e80 >= Math.min(e10, e20))) return null;
        } else {
            if (!(endClose < e20 && e10 <= e20 * 1.002)) return null;
            if (config.checkEma80Conflict && (e80 === null || e80 <= Math.max(e10, e20))) return null;
        }

        return {
            passed: true,
            direction: dir,
            rSquared,
            takerImbalancePct,
            slopePct: rawCumPct,
            avgTurnoverPerMinU,
            maxBarAmpPct,
        };
    };

    const evalDirection = (dir: 'LONG' | 'SHORT'): List2GroupedResult | null => {
        const curE10 = getEmaVal(ema10, idx, 10);
        const curE20 = getEmaVal(ema20, idx, 20);
        const curE30 = getEmaVal(ema30, idx, 30);
        const curE40 = getEmaVal(ema40, idx, 40);
        if (curE10 === null || curE20 === null) return null;
        if (dir === 'LONG' && curE10 <= curE20) return null;
        if (dir === 'SHORT' && curE10 >= curE20) return null;

        // 扫描最近滞后区间内的已收盘K线，寻找最新的有效蚂蚁建仓波段
        const maxLagAllowed = Math.min(retentionThreshold, Math.max(scanLookbackLimit, retentionThreshold));
        const earliestCandidate = Math.max(minHistoryNeeded, idx - maxLagAllowed);

        let latestMatchEndIdx: number | null = null;
        let latestAudit: AntWindowAudit | null = null;
        for (let endIdx = idx - 1; endIdx >= earliestCandidate; endIdx--) {
            const audit = auditWindowAtEnd(endIdx, dir);
            if (audit) {
                latestMatchEndIdx = endIdx;
                latestAudit = audit;
                break;
            }
        }
        if (latestMatchEndIdx === null || !latestAudit) return null;

        // 向前追溯本轮蚂蚁建仓波段的起爆原点（防连续K线重复生成新信号）
        let waveOriginIdx = latestMatchEndIdx;
        const maxWaveTraceBack = Math.max(minHistoryNeeded, latestMatchEndIdx - retentionThreshold);
        for (let b = latestMatchEndIdx - 1; b >= maxWaveTraceBack; b--) {
            const prevAudit = auditWindowAtEnd(b, dir);
            if (prevAudit) {
                waveOriginIdx = b;
            } else {
                break;
            }
        }

        // 锁定最开始的初始建仓观察起点收盘价（严禁被后续中间过渡 K 线覆盖）
        const initialSignalClose = closes[waveOriginIdx];
        if (!(initialSignalClose > 0)) return null;

        // 在 [waveOriginIdx .. latestMatchEndIdx] 中锁定第一根同时满足「同向阴阳 + 相对初始信号收盘价位移」的已收盘 K 线作为正式信号 K 线
        let sigBarIdx = waveOriginIdx;
        let foundConfirmedBar = false;
        for (let k = waveOriginIdx; k <= latestMatchEndIdx; k++) {
            const alignRes = validateFinalSignalCandleAlignment({
                direction: dir,
                open: opens[k],
                close: closes[k],
                initialSignalClose,
                requireDisplacementFromInitial: k > waveOriginIdx,
            });
            if (alignRes.passed) {
                sigBarIdx = k;
                foundConfirmedBar = true;
                break;
            }
        }
        // 未满足组合确认条件时严禁强制降级标记为正式信号 K 线；继续等待后续 K 线观察
        if (!foundConfirmedBar) {
            return null;
        }

        const sigLag = idx - sigBarIdx;
        if (sigLag <= 0 || sigLag > retentionThreshold) return null;
        // 初次发现仅在访问过去 lookback 窗口内触发；同波次一旦确立则在 retention 寿命内平滑存续
        if (waveOriginIdx === latestMatchEndIdx && sigLag > scanLookbackLimit) return null;

        // 确认从 sigBarIdx 到 idx 期间短线结构未被反向破坏
        for (let f = sigBarIdx + 1; f <= idx; f++) {
            const f10 = getEmaVal(ema10, f, 10);
            const f20 = getEmaVal(ema20, f, 20);
            if (f10 === null || f20 === null) return null;
            if (dir === 'LONG' && f10 <= f20) return null;
            if (dir === 'SHORT' && f10 >= f20) return null;
        }

        if (enableSignalDeviationFilter) {
            const sigRange = Math.max(0, highs[sigBarIdx] - lows[sigBarIdx]);
            if (dir === 'LONG') {
                const maxAllowed = highs[sigBarIdx] + sigRange * (maxSignalDeviationPercent / 100);
                if (currentPrice > maxAllowed) return null;
            } else {
                const minAllowed = lows[sigBarIdx] - sigRange * (maxSignalDeviationPercent / 100);
                if (currentPrice < minAllowed) return null;
            }
        }

        const sigRange = Math.max(0, highs[sigBarIdx] - lows[sigBarIdx]);
        const ampPct = opens[sigBarIdx] > 0 ? (sigRange / opens[sigBarIdx]) * 100 : 0;
        const bodyRaw = dir === 'LONG' ? (closes[sigBarIdx] - opens[sigBarIdx]) : (opens[sigBarIdx] - closes[sigBarIdx]);
        const bodyRatio = sigRange > 0 ? (Math.max(0, bodyRaw) / sigRange) * 100 : 0;

        const sigTime = timestamps[sigBarIdx] || Date.now();
        const triggerBarTime = timestamps[waveOriginIdx] || sigTime;
        const isAlignedNow = curE30 !== null && curE40 !== null
            ? (dir === 'LONG'
                ? (curE10 > curE20 && curE20 > curE30 && curE30 > curE40)
                : (curE10 < curE20 && curE20 < curE30 && curE30 < curE40))
            : false;

        return {
            tf,
            lag: sigLag,
            crossingCount: 1,
            isSqueeze: false,
            squeezeVal: +ampPct.toFixed(2),
            direction: dir,
            crossingLags: [sigLag],
            crossingTimes: [sigTime],
            bodyRatio: +bodyRatio.toFixed(1),
            ampValid: true,
            volValid: true,
            bodyValid: true,
            isAligned: isAlignedNow,
            isCandleCrossed: false,
            isMaCrossed: false,
            isPreWaitEma30: false,
            crossType: 'ant_accumulation',
            initialSignalClose,
            crossBarClose: initialSignalClose,
            triggerBarTime,
            isClosed: true,
            isPendingGray: false,
            isAntAccumulation: true,
            triggerSources: ['ant_accumulation'],
            antRSquared: +latestAudit.rSquared.toFixed(2),
            antTakerImbalancePct: +latestAudit.takerImbalancePct.toFixed(1),
            antSlopePct: +latestAudit.slopePct.toFixed(2),
            antAvgTurnoverPerMinU: Math.round(latestAudit.avgTurnoverPerMinU),
            kOpen: opens[sigBarIdx],
            kClose: closes[sigBarIdx],
            kHigh: highs[sigBarIdx],
            kLow: lows[sigBarIdx],
            signalTime: sigTime,
        };
    };

    const results: List2GroupedResult[] = [];
    const longRes = evalDirection('LONG');
    const shortRes = evalDirection('SHORT');
    if (longRes) results.push(longRes);
    if (shortRes) results.push(shortRes);
    return results;
}
