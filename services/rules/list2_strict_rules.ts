import {
    Ema20FilterMode,
    List2Config,
    MarketRegimeMode,
    ScanConfig,
    StrictRulesConfig,
} from '../../components/Scanner/scannerTypes';
import { fetchWithFallback } from '../apiService';
import { formatToBinanceSymbol, normalizeSymbol } from '../symbolUtils';

export type ConcreteRegimeMode = Exclude<MarketRegimeMode, 'auto'>;

export interface StrictRulesPreset {
    minAmplitudePct: number;
    maxAmplitudePct: number;
    minBodyPct: number;
    lookbackBars: number;
    volumeMultiplier: number;
    minPeriodTurnoverU: number;
    oiChange1hThresholdPct: number;
    fundingRateThresholdPct: number;
    ema20FilterMode: Ema20FilterMode;
}

export const STRICT_RULES_REGIME_LABELS: Record<MarketRegimeMode, string> = {
    auto: '自动联动列表1',
    bottom_reversal: '抄底反转',
    top_short: '抄顶做空',
    range_breakout: '横盘突破',
    intraday_trend: '日内顺势',
};

export const EMA20_FILTER_MODE_LABELS: Record<Ema20FilterMode, string> = {
    above_ema20: '站稳 EMA20',
    below_ema20: '跌破 EMA20',
    pullback_ema10: '回踩 EMA10',
    off: '不限制',
};

export const STRICT_RULES_REGIME_PRESETS: Record<ConcreteRegimeMode, StrictRulesPreset> = {
    bottom_reversal: {
        minAmplitudePct: 0.8,
        maxAmplitudePct: 5.0,
        minBodyPct: 65,
        lookbackBars: 5,
        volumeMultiplier: 2.5,
        minPeriodTurnoverU: 300000,
        oiChange1hThresholdPct: 4.0,
        fundingRateThresholdPct: 0.01,
        ema20FilterMode: 'above_ema20',
    },
    top_short: {
        minAmplitudePct: 1.2,
        maxAmplitudePct: 6.5,
        minBodyPct: 60,
        lookbackBars: 5,
        volumeMultiplier: 2.2,
        minPeriodTurnoverU: 800000,
        oiChange1hThresholdPct: -2.0,
        fundingRateThresholdPct: 0.03,
        ema20FilterMode: 'below_ema20',
    },
    range_breakout: {
        minAmplitudePct: 1.0,
        maxAmplitudePct: 5.5,
        minBodyPct: 70,
        lookbackBars: 5,
        volumeMultiplier: 3.0,
        minPeriodTurnoverU: 500000,
        oiChange1hThresholdPct: 5.0,
        fundingRateThresholdPct: 0.02,
        ema20FilterMode: 'above_ema20',
    },
    intraday_trend: {
        minAmplitudePct: 0.6,
        maxAmplitudePct: 3.5,
        minBodyPct: 60,
        lookbackBars: 3,
        volumeMultiplier: 2.0,
        minPeriodTurnoverU: 1000000,
        oiChange1hThresholdPct: 3.0,
        fundingRateThresholdPct: 0.025,
        ema20FilterMode: 'pullback_ema10',
    },
};

/**
 * 根据列表1当前开启的场景过滤特征，自动识别并映射到对应的行情场景预设
 */
export function detectList1RegimeMode(scanConfig?: Partial<ScanConfig> | null): ConcreteRegimeMode {
    if (!scanConfig) return 'intraday_trend';

    const mt = scanConfig.majorTrend;
    const hasBreakout = Boolean(scanConfig.breakoutFilter?.enabled || mt?.breakoutFilter?.enabled);

    if (mt?.enabled) {
        const hasLookback = mt.enableLookbackFilter !== false && (mt.lookbackDays ?? 300) >= 30;
        const hasSideways = mt.enableSideways !== false;
        const hasStartLong = Boolean(mt.enableStartTrend && mt.enableStartTrendLong);
        const hasStartShort = Boolean(mt.enableStartTrend && mt.enableStartTrendShort);

        if (hasBreakout) return 'range_breakout';

        // 300天暴跌 / 底部反弹 (偏多) -> 抄底反转
        if (hasLookback && mt.enableLong !== false && mt.enableShort === false) {
            return 'bottom_reversal';
        }
        // 高位做空 -> 抄顶做空
        if (mt.enableShort && mt.enableLong === false) {
            return 'top_short';
        }
        if (hasStartShort && !hasStartLong) {
            return 'top_short';
        }
        if (hasLookback && !hasSideways) {
            return 'bottom_reversal';
        }
        if (hasSideways) {
            return 'range_breakout';
        }
        if (hasStartLong) {
            return 'bottom_reversal';
        }
        if (hasLookback) {
            return 'bottom_reversal';
        }
    }

    if (hasBreakout) {
        return 'range_breakout';
    }

    // 常规模式：24H 暴涨回调做空 / 跌幅榜
    const chgThreshold = scanConfig.minGainChange ?? scanConfig.minChange ?? 0;
    if (
        scanConfig.source === 'LOSERS' ||
        (scanConfig.timeBasis === '24H' && scanConfig.source === 'GAINERS' && chgThreshold >= 10)
    ) {
        return 'top_short';
    }

    return 'intraday_trend';
}

export function resolveEffectiveRegimeMode(
    config?: Partial<List2Config> | null,
    scanConfig?: Partial<ScanConfig> | null
): ConcreteRegimeMode {
    const mode = config?.regimeMode ?? config?.strictRules?.regimeMode ?? 'auto';
    if (mode === 'auto') {
        return detectList1RegimeMode(scanConfig);
    }
    return mode;
}

const finiteOr = (val: unknown, fallback: number): number => {
    return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
};

/**
 * 向后兼容地将 List2Config 规范化为完整 StrictRulesConfig
 */
export function normalizeStrictRulesConfig(
    config: Partial<List2Config>,
    scanConfig?: Partial<ScanConfig> | null
): StrictRulesConfig {
    const regimeMode: MarketRegimeMode = config.regimeMode ?? config.strictRules?.regimeMode ?? 'auto';
    const effective = regimeMode === 'auto' ? detectList1RegimeMode(scanConfig) : regimeMode;
    const preset = STRICT_RULES_REGIME_PRESETS[effective];

    return {
        enabled: config.strictFiltering !== undefined ? Boolean(config.strictFiltering) : (config.strictRules?.enabled ?? true),
        regimeMode,
        minAmplitudePct: finiteOr(config.squeezeThreshold ?? config.strictRules?.minAmplitudePct, preset.minAmplitudePct),
        maxAmplitudePct: finiteOr(config.maxAmplitude ?? config.strictRules?.maxAmplitudePct, preset.maxAmplitudePct),
        minBodyPct: finiteOr(config.minBodyRatio ?? config.strictRules?.minBodyPct, preset.minBodyPct),
        lookbackBars: Math.max(1, Math.round(finiteOr(config.strictVolWindow ?? config.strictRules?.lookbackBars, preset.lookbackBars))),
        volumeMultiplier: finiteOr(config.volMultiplier ?? config.strictRules?.volumeMultiplier, preset.volumeMultiplier),
        minPeriodTurnoverU: Math.max(0, finiteOr(config.strictMinQuoteVolume ?? config.strictRules?.minPeriodTurnoverU, preset.minPeriodTurnoverU)),
        autoScaleTurnoverByTimeframe: config.autoScaleTurnoverByTimeframe ?? config.strictRules?.autoScaleTurnoverByTimeframe ?? true,
        baseTurnoverPerMinuteU: Math.max(0, finiteOr(config.baseTurnoverPerMinuteU ?? config.strictRules?.baseTurnoverPerMinuteU, 10000)),
        autoScaleAmplitudeByTimeframe: config.autoScaleAmplitudeByTimeframe ?? config.strictRules?.autoScaleAmplitudeByTimeframe ?? true,
        oiChange1hThresholdPct: finiteOr(config.oiChange1hThresholdPct ?? config.strictRules?.oiChange1hThresholdPct, preset.oiChange1hThresholdPct),
        fundingRateThresholdPct: finiteOr(config.fundingRateThresholdPct ?? config.strictRules?.fundingRateThresholdPct, preset.fundingRateThresholdPct),
        ema20FilterMode: config.ema20FilterMode ?? config.strictRules?.ema20FilterMode ?? preset.ema20FilterMode,
        dragonHeadEnabled: config.enableConsecutiveVolRise !== undefined ? Boolean(config.enableConsecutiveVolRise) : (config.strictRules?.dragonHeadEnabled ?? true),
        consecutiveVolBars: Math.min(5, Math.max(2, Math.round(finiteOr(config.consecutiveVolBars ?? config.strictRules?.consecutiveVolBars, 2)))),
    };
}

/**
 * 解析 K 线周期字符串为分钟数（支持 1m/3m/5m/15m/30m/1h/2h/4h/1d/1w/1M 等）
 */
export function parseTimeframeMinutes(timeframe: string): number {
    const raw = (timeframe || '').trim();
    if (!raw) return 15;
    const match = raw.match(/^(\d+(?:\.\d+)?)\s*([a-zA-Z]+)$/);
    if (!match) {
        const numeric = parseFloat(raw);
        return Number.isFinite(numeric) && numeric > 0 ? numeric : 15;
    }
    const val = parseFloat(match[1]);
    const unit = match[2];
    if (!Number.isFinite(val) || val <= 0) return 15;
    if (unit === 'M') return val * 43200;
    switch (unit.toLowerCase()) {
        case 'm':
            return val;
        case 'h':
            return val * 60;
        case 'd':
            return val * 1440;
        case 'w':
            return val * 10080;
        default:
            return val;
    }
}

/**
 * 格式化成交额为简洁万U文本（如 1.5万 / 15万 / 500万 / 8500）
 */
export function formatTurnoverCompact(val: number): string {
    if (!Number.isFinite(val) || val <= 0) return '0';
    if (val >= 10000) {
        const wan = val / 10000;
        const formatted = Number.isInteger(wan) ? String(wan) : String(Number(wan.toFixed(1)));
        return `${formatted}万`;
    }
    return `${Math.round(val)}`;
}

/**
 * 多周期自适应最低成交额计算：
 * 兼顾超短线防滑点（1m 默认 1.5 万U）与大周期防误杀（1D 默认 500 万U）
 */
export function getEffectiveMinTurnoverU(config: StrictRulesConfig, timeframe: string): number {
    if (config.autoScaleTurnoverByTimeframe === false) {
        return Math.max(0, Number.isFinite(config.minPeriodTurnoverU) ? config.minPeriodTurnoverU : 0);
    }

    const base = config.baseTurnoverPerMinuteU || 10000;
    const minutes = parseTimeframeMinutes(timeframe);

    switch (minutes) {
        case 1:
            return Math.round(base * 1.5);
        case 3:
            return Math.round(base * 3.5);
        case 5:
            return Math.round(base * 5);
        case 15:
            return Math.round(base * 15);
        case 30:
            return Math.round(base * 25);
        case 60:
            return Math.round(base * 45);
        case 240:
            return Math.round(base * 150);
        case 1440:
            return Math.round(base * 500);
        default:
            return minutes <= 15
                ? Math.round(base * minutes)
                : Math.round(base * Math.pow(minutes, 0.85));
    }
}

/**
 * 计算相对于 15m 基准周期的波动率缩放倍率（15m = 1.0x）
 */
export function getTimeframeAmplitudeMultiplier(timeframe: string): number {
    const minutes = parseTimeframeMinutes(timeframe);
    switch (minutes) {
        case 1:
            return 0.30;
        case 3:
            return 0.45;
        case 5:
            return 0.60;
        case 15:
            return 1.00;
        case 30:
            return 1.35;
        case 60:
            return 1.80;
        case 240:
            return 2.80;
        case 1440:
            return 4.00;
        default:
            return Math.pow(minutes / 15, 0.45);
    }
}

/**
 * 多周期自适应振幅上下限计算：
 * 以输入框中的 minAmplitudePct / maxAmplitudePct 作为 15m 基准值 (1.0x)，
 * 按时间平方根波动率倍率对各周期进行平滑缩放
 */
export function getEffectiveAmplitudeRange(
    config: StrictRulesConfig,
    timeframe: string
): { min: number; max: number } {
    if (config.autoScaleAmplitudeByTimeframe === false) {
        return {
            min: config.minAmplitudePct,
            max: config.maxAmplitudePct,
        };
    }

    const ratio = getTimeframeAmplitudeMultiplier(timeframe);

    return {
        min: +(config.minAmplitudePct * ratio).toFixed(2),
        max: +(config.maxAmplitudePct * ratio).toFixed(2),
    };
}

/**
 * 切换场景预设并同步更新 9 项参数到 List2Config
 */
export function applyStrictRegimePreset(
    prev: List2Config,
    mode: MarketRegimeMode,
    scanConfig?: Partial<ScanConfig> | null
): List2Config {
    const effective: ConcreteRegimeMode = mode === 'auto' ? detectList1RegimeMode(scanConfig) : mode;
    const preset = STRICT_RULES_REGIME_PRESETS[effective];
    const shouldForceDragonHead = mode === 'range_breakout' || (mode === 'auto' && effective === 'range_breakout');

    const nextConsecutiveEnable = shouldForceDragonHead ? true : (prev.enableConsecutiveVolRise ?? true);
    const nextConsecutiveBars = shouldForceDragonHead ? 2 : (prev.consecutiveVolBars ?? 2);
    const nextAutoScale = prev.autoScaleTurnoverByTimeframe ?? prev.strictRules?.autoScaleTurnoverByTimeframe ?? true;
    const nextBasePerMin = Math.max(0, finiteOr(prev.baseTurnoverPerMinuteU ?? prev.strictRules?.baseTurnoverPerMinuteU, 10000));
    const nextAutoScaleAmp = prev.autoScaleAmplitudeByTimeframe ?? prev.strictRules?.autoScaleAmplitudeByTimeframe ?? true;

    const strictRules: StrictRulesConfig = {
        enabled: prev.strictFiltering ?? true,
        regimeMode: mode,
        minAmplitudePct: preset.minAmplitudePct,
        maxAmplitudePct: preset.maxAmplitudePct,
        minBodyPct: preset.minBodyPct,
        lookbackBars: preset.lookbackBars,
        volumeMultiplier: preset.volumeMultiplier,
        minPeriodTurnoverU: preset.minPeriodTurnoverU,
        autoScaleTurnoverByTimeframe: nextAutoScale,
        baseTurnoverPerMinuteU: nextBasePerMin,
        autoScaleAmplitudeByTimeframe: nextAutoScaleAmp,
        oiChange1hThresholdPct: preset.oiChange1hThresholdPct,
        fundingRateThresholdPct: preset.fundingRateThresholdPct,
        ema20FilterMode: preset.ema20FilterMode,
        dragonHeadEnabled: nextConsecutiveEnable,
        consecutiveVolBars: nextConsecutiveBars,
    };

    return {
        ...prev,
        regimeMode: mode,
        squeezeThreshold: preset.minAmplitudePct,
        maxAmplitude: preset.maxAmplitudePct,
        minBodyRatio: preset.minBodyPct,
        strictVolWindow: preset.lookbackBars,
        volMultiplier: preset.volumeMultiplier,
        strictMinQuoteVolume: preset.minPeriodTurnoverU,
        autoScaleTurnoverByTimeframe: nextAutoScale,
        baseTurnoverPerMinuteU: nextBasePerMin,
        autoScaleAmplitudeByTimeframe: nextAutoScaleAmp,
        oiChange1hThresholdPct: preset.oiChange1hThresholdPct,
        fundingRateThresholdPct: preset.fundingRateThresholdPct,
        ema20FilterMode: preset.ema20FilterMode,
        enableConsecutiveVolRise: nextConsecutiveEnable,
        consecutiveVolBars: nextConsecutiveBars,
        strictRules,
    };
}

// =============================================================================
// 合约资金与持仓量实时缓存 (Funding Rate + 1H OI Change %)
// =============================================================================

export interface StrictMarketMetrics {
    fundingRatePct?: number;
    oiChange1hPct?: number;
    fundingUpdatedAt?: number;
    oiUpdatedAt?: number;
}

class StrictMarketMetricsCache {
    private fundingCache: Map<string, { ratePct: number; updatedAt: number }> = new Map();
    private oiCache: Map<string, { change1hPct: number; updatedAt: number }> = new Map();
    private lastFundingBatchAt = 0;
    private fundingPromise: Promise<void> | null = null;
    private inflightOi: Set<string> = new Set();

    private readonly FUNDING_TTL_MS = 60_000;
    private readonly OI_TTL_MS = 180_000;

    public getCachedMetrics(symbol: string): StrictMarketMetrics | null {
        const norm = normalizeSymbol(symbol);
        const safe = formatToBinanceSymbol(symbol);
        const f = this.fundingCache.get(norm) || this.fundingCache.get(safe);
        const oi = this.oiCache.get(norm) || this.oiCache.get(safe);
        const now = Date.now();

        const validFunding = f && now - f.updatedAt < this.FUNDING_TTL_MS * 5 ? f : undefined;
        const validOi = oi && now - oi.updatedAt < this.OI_TTL_MS * 3 ? oi : undefined;

        if (!validFunding && !validOi) return null;
        return {
            fundingRatePct: validFunding?.ratePct,
            fundingUpdatedAt: validFunding?.updatedAt,
            oiChange1hPct: validOi?.change1hPct,
            oiUpdatedAt: validOi?.updatedAt,
        };
    }

    public async prefetchFundingRates(directMode: boolean = false): Promise<void> {
        const now = Date.now();
        if (now - this.lastFundingBatchAt < this.FUNDING_TTL_MS) return;
        if (this.fundingPromise) return this.fundingPromise;

        this.fundingPromise = (async () => {
            try {
                const url = 'https://fapi.binance.com/fapi/v1/premiumIndex';
                const res = await fetchWithFallback(
                    url,
                    { cache: 'no-store', timeout: 6000, priority: 'NORMAL' },
                    (d) => Array.isArray(d) || (d && typeof d.lastFundingRate !== 'undefined'),
                    directMode
                );
                if (!res.ok) return;
                const data = await res.json();
                const ts = Date.now();
                if (Array.isArray(data)) {
                    for (const row of data) {
                        if (!row?.symbol) continue;
                        const rate = parseFloat(row.lastFundingRate);
                        if (!Number.isFinite(rate)) continue;
                        const ratePct = rate * 100;
                        const safe = formatToBinanceSymbol(row.symbol);
                        const norm = normalizeSymbol(row.symbol);
                        this.fundingCache.set(safe, { ratePct, updatedAt: ts });
                        if (norm) this.fundingCache.set(norm, { ratePct, updatedAt: ts });
                    }
                    this.lastFundingBatchAt = ts;
                }
            } catch {
                // 静默容错：不阻断主扫描链路
            } finally {
                this.fundingPromise = null;
            }
        })();

        return this.fundingPromise;
    }

    public async prefetchSymbolOi1h(symbol: string, directMode: boolean = false): Promise<void> {
        const safe = formatToBinanceSymbol(symbol);
        const norm = normalizeSymbol(symbol);
        if (!safe || !norm) return;

        const now = Date.now();
        const existing = this.oiCache.get(norm) || this.oiCache.get(safe);
        if (existing && now - existing.updatedAt < this.OI_TTL_MS) return;
        if (this.inflightOi.has(safe)) return;

        this.inflightOi.add(safe);
        try {
            const url = `https://fapi.binance.com/futures/data/openInterestHist?symbol=${safe}&period=1h&limit=2`;
            const res = await fetchWithFallback(
                url,
                { cache: 'no-store', timeout: 5000, priority: 'NORMAL' },
                (d) => Array.isArray(d),
                directMode
            );
            if (!res.ok) return;
            const rows = await res.json();
            if (Array.isArray(rows) && rows.length >= 2) {
                const prevOi = parseFloat(rows[rows.length - 2]?.sumOpenInterestValue ?? rows[rows.length - 2]?.sumOpenInterest);
                const curOi = parseFloat(rows[rows.length - 1]?.sumOpenInterestValue ?? rows[rows.length - 1]?.sumOpenInterest);
                if (Number.isFinite(prevOi) && Number.isFinite(curOi) && prevOi > 0) {
                    const change1hPct = ((curOi - prevOi) / prevOi) * 100;
                    const ts = Date.now();
                    this.oiCache.set(safe, { change1hPct, updatedAt: ts });
                    this.oiCache.set(norm, { change1hPct, updatedAt: ts });
                }
            }
        } catch {
            // 静默容错：未拉取到 OI 时跳过该项拦截
        } finally {
            this.inflightOi.delete(safe);
        }
    }
}

export const strictMarketMetricsCache = new StrictMarketMetricsCache();

// =============================================================================
// 严格过滤条件 (STRICT RULES) 核心评估函数
// =============================================================================

export interface StrictRulesEvalInput {
    symbol: string;
    timeframe?: string;
    direction?: 'LONG' | 'SHORT' | 'NEUTRAL';
    config: List2Config;
    scanConfig?: Partial<ScanConfig> | null;
    // 第 1 & 2 排指标（可选传入；list2_crossing 已核验部分若未传则视为通过）
    ampPct?: number;
    bodyPct?: number;
    volValid?: boolean;
    maxVolRatio?: number;
    maxQuoteVol?: number;
    isConsecutiveRising?: boolean;
    // 第 3 排指标
    closePrice?: number;
    ema10?: number;
    ema20?: number;
    oiChange1hPct?: number;
    fundingRatePct?: number;
}

export interface StrictRuleCheckItem {
    key: 'ampMin' | 'ampMax' | 'body' | 'volume' | 'turnover' | 'oi1h' | 'funding' | 'ema20';
    label: string;
    passed: boolean;
    skipped?: boolean;
    reason?: string;
    targetAmountU?: number;
    targetPct?: number;
}

export interface StrictRulesEvalResult {
    passed: boolean;
    effectiveRegime: ConcreteRegimeMode;
    failedReasons: string[];
    checks: StrictRuleCheckItem[];
}

export function evaluateStrictRules(input: StrictRulesEvalInput): StrictRulesEvalResult {
    const effectiveRegime = resolveEffectiveRegimeMode(input.config, input.scanConfig);
    const rules = normalizeStrictRulesConfig(input.config, input.scanConfig);

    // 核心兜底：关闭「严格过滤开关」时必须完全恢复原样，不拦截任何信号
    if (!rules.enabled) {
        return {
            passed: true,
            effectiveRegime,
            failedReasons: [],
            checks: [],
        };
    }

    const checks: StrictRuleCheckItem[] = [];
    const failedReasons: string[] = [];

    // 第 1 排：K线形态防伪（支持多周期自适应振幅范围）
    const effectiveAmpRange = getEffectiveAmplitudeRange(rules, input.timeframe || '15m');
    if (typeof input.ampPct === 'number' && Number.isFinite(input.ampPct)) {
        const okMin = input.ampPct >= effectiveAmpRange.min;
        const okMax = input.ampPct <= effectiveAmpRange.max;
        checks.push({
            key: 'ampMin',
            label: `振幅 ≥ ${effectiveAmpRange.min}%`,
            passed: okMin,
            targetPct: effectiveAmpRange.min,
            reason: okMin ? undefined : `振幅不足 (${input.ampPct.toFixed(2)}% < ${effectiveAmpRange.min}%)`,
        });
        checks.push({
            key: 'ampMax',
            label: `振幅 ≤ ${effectiveAmpRange.max}%`,
            passed: okMax,
            targetPct: effectiveAmpRange.max,
            reason: okMax ? undefined : `振幅超标 (${input.ampPct.toFixed(2)}% > ${effectiveAmpRange.max}%)`,
        });
        if (!okMin) failedReasons.push(`振幅不足 (${input.ampPct.toFixed(2)}% < ${effectiveAmpRange.min}%)`);
        if (!okMax) failedReasons.push(`振幅超标 (${input.ampPct.toFixed(2)}% > ${effectiveAmpRange.max}%)`);
    }

    if (typeof input.bodyPct === 'number' && Number.isFinite(input.bodyPct)) {
        const okBody = input.bodyPct >= rules.minBodyPct;
        checks.push({
            key: 'body',
            label: `实体 ≥ ${rules.minBodyPct}%`,
            passed: okBody,
            reason: okBody ? undefined : `实体比例不足 (${input.bodyPct.toFixed(1)}% < ${rules.minBodyPct}%)`,
        });
        if (!okBody) failedReasons.push(`实体比例不足 (${input.bodyPct.toFixed(1)}% < ${rules.minBodyPct}%)`);
    }

    // 第 2 排：量能与流动性（优先按实时放量倍数 + 当前双轨开关动态判定，避免旧信号缓存布尔值遮蔽热更新）
    if (typeof input.maxVolRatio === 'number' && Number.isFinite(input.maxVolRatio)) {
        const okVol =
            input.maxVolRatio >= Math.max(0.1, rules.volumeMultiplier) ||
            Boolean(rules.dragonHeadEnabled && input.isConsecutiveRising);
        checks.push({
            key: 'volume',
            label: `放量倍数 ≥ ${rules.volumeMultiplier}x`,
            passed: okVol,
            reason: okVol
                ? undefined
                : (rules.dragonHeadEnabled
                    ? `放量不足 (${input.maxVolRatio.toFixed(2)}x < ${rules.volumeMultiplier}x)`
                    : `放量不足 (${input.maxVolRatio.toFixed(2)}x < ${rules.volumeMultiplier}x · 仅单根)`),
        });
        if (!okVol) {
            failedReasons.push(
                rules.dragonHeadEnabled
                    ? `放量不足 (${input.maxVolRatio.toFixed(2)}x < ${rules.volumeMultiplier}x)`
                    : `放量不足 (${input.maxVolRatio.toFixed(2)}x < ${rules.volumeMultiplier}x · 仅单根)`
            );
        }
    } else if (typeof input.volValid === 'boolean') {
        const okVol = input.volValid;
        checks.push({
            key: 'volume',
            label: `放量倍数 ≥ ${rules.volumeMultiplier}x`,
            passed: okVol,
            reason: okVol ? undefined : `放量或成交额未达标`,
        });
        if (!okVol) failedReasons.push(`放量或周期成交额未达标`);
    }

    const effectiveMinTurnoverU = getEffectiveMinTurnoverU(rules, input.timeframe || '15m');
    if (effectiveMinTurnoverU > 0 && typeof input.maxQuoteVol === 'number' && Number.isFinite(input.maxQuoteVol)) {
        const okTurnover = input.maxQuoteVol >= effectiveMinTurnoverU;
        const targetLabel = `${formatTurnoverCompact(effectiveMinTurnoverU)}U`;
        checks.push({
            key: 'turnover',
            label: `周期额 ≥ ${targetLabel}`,
            passed: okTurnover,
            targetAmountU: effectiveMinTurnoverU,
            reason: okTurnover ? undefined : `周期成交额不足 (${input.maxQuoteVol.toFixed(0)}U < ${targetLabel})`,
        });
        if (!okTurnover) failedReasons.push(`周期成交额不足 (<${targetLabel})`);
    }

    // 读取缓存的合约 OI 与资金费率（若未传显式值）
    const cached = strictMarketMetricsCache.getCachedMetrics(input.symbol);
    const oiChange1h = typeof input.oiChange1hPct === 'number' && Number.isFinite(input.oiChange1hPct)
        ? input.oiChange1hPct
        : cached?.oiChange1hPct;
    const fundingRate = typeof input.fundingRatePct === 'number' && Number.isFinite(input.fundingRatePct)
        ? input.fundingRatePct
        : cached?.fundingRatePct;

    const isShortBias = effectiveRegime === 'top_short' || (input.direction === 'SHORT' && rules.oiChange1hThresholdPct < 0);

    // 第 3 排 7：1H持仓(OI)变化 (%) —— 若暂未拉取到该币种 OI，优雅跳过不报错、不阻塞
    if (typeof oiChange1h === 'number' && Number.isFinite(oiChange1h)) {
        const oiOk = isShortBias
            ? oiChange1h <= rules.oiChange1hThresholdPct
            : oiChange1h >= rules.oiChange1hThresholdPct;
        const dirText = isShortBias ? `≤ ${rules.oiChange1hThresholdPct}%` : `≥ ${rules.oiChange1hThresholdPct}%`;
        checks.push({
            key: 'oi1h',
            label: `1H OI ${dirText}`,
            passed: oiOk,
            reason: oiOk ? undefined : `1H OI 变化未达标 (${oiChange1h >= 0 ? '+' : ''}${oiChange1h.toFixed(2)}% 需 ${dirText})`,
        });
        if (!oiOk) failedReasons.push(`1H OI 变化未达标 (${oiChange1h.toFixed(2)}%)`);
    } else {
        checks.push({
            key: 'oi1h',
            label: '1H OI 变化',
            passed: true,
            skipped: true,
        });
    }

    // 第 3 排 8：资金费率阈值 (%) —— 若暂未拉取到费率，优雅跳过不阻塞
    if (typeof fundingRate === 'number' && Number.isFinite(fundingRate)) {
        const isShortFundingCheck = effectiveRegime === 'top_short' || (input.direction === 'SHORT' && effectiveRegime !== 'bottom_reversal');
        const fundingOk = isShortFundingCheck
            ? fundingRate >= rules.fundingRateThresholdPct
            : fundingRate <= rules.fundingRateThresholdPct;
        const fDirText = isShortFundingCheck ? `≥ ${rules.fundingRateThresholdPct}%` : `≤ ${rules.fundingRateThresholdPct}%`;
        checks.push({
            key: 'funding',
            label: `资金费率 ${fDirText}`,
            passed: fundingOk,
            reason: fundingOk ? undefined : `资金费率未达标 (${fundingRate >= 0 ? '+' : ''}${fundingRate.toFixed(4)}% 需 ${fDirText})`,
        });
        if (!fundingOk) failedReasons.push(`资金费率未达标 (${fundingRate.toFixed(4)}%)`);
    } else {
        checks.push({
            key: 'funding',
            label: '资金费率阈值',
            passed: true,
            skipped: true,
        });
    }

    // 第 3 排 9：短线均线确认
    if (rules.ema20FilterMode !== 'off' && typeof input.closePrice === 'number' && Number.isFinite(input.closePrice)) {
        const price = input.closePrice;
        const e10 = input.ema10;
        const e20 = input.ema20;
        let emaOk = true;
        let emaReason = '';

        if (rules.ema20FilterMode === 'above_ema20') {
            if (typeof e20 === 'number' && Number.isFinite(e20) && e20 > 0) {
                emaOk = price > e20;
                if (!emaOk) emaReason = `现价未站稳 EMA20 (${price.toPrecision(5)} ≤ ${e20.toPrecision(5)})`;
            }
        } else if (rules.ema20FilterMode === 'below_ema20') {
            if (typeof e20 === 'number' && Number.isFinite(e20) && e20 > 0) {
                emaOk = price < e20;
                if (!emaOk) emaReason = `现价未跌破 EMA20 (${price.toPrecision(5)} ≥ ${e20.toPrecision(5)})`;
            }
        } else if (rules.ema20FilterMode === 'pullback_ema10') {
            if (typeof e10 === 'number' && Number.isFinite(e10) && e10 > 0 && typeof e20 === 'number' && Number.isFinite(e20) && e20 > 0) {
                if (input.direction === 'SHORT') {
                    emaOk = price <= e10 * 1.005 && price < e20;
                    if (!emaOk) emaReason = `空头未回踩确认 EMA10/EMA20`;
                } else {
                    emaOk = price >= e10 * 0.995 && price > e20;
                    if (!emaOk) emaReason = `多头未回踩确认 EMA10/EMA20`;
                }
            }
        }

        checks.push({
            key: 'ema20',
            label: EMA20_FILTER_MODE_LABELS[rules.ema20FilterMode],
            passed: emaOk,
            reason: emaOk ? undefined : emaReason,
        });
        if (!emaOk && emaReason) failedReasons.push(emaReason);
    } else {
        checks.push({
            key: 'ema20',
            label: EMA20_FILTER_MODE_LABELS[rules.ema20FilterMode],
            passed: true,
            skipped: rules.ema20FilterMode === 'off',
        });
    }

    return {
        passed: failedReasons.length === 0,
        effectiveRegime,
        failedReasons,
        checks,
    };
}

const STRICT_BLOCK_LABELS: Record<StrictRuleCheckItem['key'], string> = {
    volume: '待放量',
    turnover: '待成交额',
    oi1h: '待OI达标',
    funding: '待费率达标',
    ema20: '待均线确认',
    body: '实体不足',
    ampMin: '振幅不足',
    ampMax: '振幅过大',
};

/**
 * 生成折叠等待区卡片展示用的简短卡点诊断
 */
export function formatStrictBlockReason(checks: StrictRuleCheckItem[]): string | undefined {
    const failedLabels = checks
        .filter((c) => !c.passed && !c.skipped)
        .map((c) => {
            if (c.key === 'turnover' && c.targetAmountU && c.targetAmountU > 0) {
                return `待成交额≥${formatTurnoverCompact(c.targetAmountU)}U`;
            }
            if (c.key === 'ampMin' && c.targetPct !== undefined) {
                return `振幅<${c.targetPct}%`;
            }
            if (c.key === 'ampMax' && c.targetPct !== undefined) {
                return `振幅>${c.targetPct}%`;
            }
            return STRICT_BLOCK_LABELS[c.key];
        });
    if (failedLabels.length === 0) return undefined;
    const unique = Array.from(failedLabels.length > 0 ? new Set(failedLabels) : []);
    return unique.slice(0, 2).join(' · ');
}

/**
 * 🐉 龙抬头递增放量判定（供缓存信号在参数热切换时复核 consecutiveVolBars ∈ [2, 5]）
 */
export function evaluateConsecutiveVolRiseAtIndex(
    volumes: number[],
    targetIdx: number,
    lookbackBars: number,
    consecutiveVolBars: number
): boolean {
    if (!volumes || volumes.length === 0 || targetIdx < 0 || targetIdx >= volumes.length) return false;
    const bars = Math.min(5, Math.max(2, Math.round(consecutiveVolBars || 2)));
    const winBars = Math.max(1, Math.round(lookbackBars || 3));
    const winStart = Math.max(0, targetIdx - winBars + 1);
    const baseVolStart = Math.max(0, winStart - 20);
    const baseVolSlice = volumes.slice(baseVolStart, winStart);
    const avgBaseVol = baseVolSlice.length > 0
        ? baseVolSlice.reduce((a, b) => a + b, 0) / baseVolSlice.length
        : (volumes[winStart] || 1);
    const checkVolStart = Math.max(bars - 1, winStart);
    for (let w = checkVolStart; w <= targetIdx; w++) {
        let isStepOk = true;
        for (let step = 0; step < bars - 1; step++) {
            const curBar = w - step;
            const prevBar = curBar - 1;
            const curV = volumes[curBar] || 0;
            const prevV = volumes[prevBar] || 0;
            if (!(curV > prevV * 1.02 && curV >= avgBaseVol * 1.2 && prevV >= avgBaseVol * 0.9)) {
                isStepOk = false;
                break;
            }
        }
        if (isStepOk) return true;
    }
    return false;
}

