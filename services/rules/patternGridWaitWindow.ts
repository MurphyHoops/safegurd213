import { List2Config, List2GroupedResult } from '../../components/Scanner/scannerTypes';

export type PatternWaitRuleType = 'KLINE_CROSS' | 'MA_CROSS' | 'MA_DIVERGE';

export const DEFAULT_PATTERN_GRID_WAIT_BARS = 5;
export const MIN_PATTERN_GRID_WAIT_BARS = 1;
export const MAX_PATTERN_GRID_WAIT_BARS = 100;

export function sanitizePatternGridWaitBars(
    value: unknown,
    fallback: number = DEFAULT_PATTERN_GRID_WAIT_BARS
): number {
    const numFallback = Number(fallback);
    const safeFallback = Number.isFinite(numFallback)
        ? Math.max(
            MIN_PATTERN_GRID_WAIT_BARS,
            Math.min(MAX_PATTERN_GRID_WAIT_BARS, Math.round(numFallback))
        )
        : DEFAULT_PATTERN_GRID_WAIT_BARS;

    if (value === null || value === undefined || value === '') {
        return safeFallback;
    }

    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < MIN_PATTERN_GRID_WAIT_BARS) {
        return safeFallback;
    }

    return Math.max(
        MIN_PATTERN_GRID_WAIT_BARS,
        Math.min(MAX_PATTERN_GRID_WAIT_BARS, Math.round(parsed))
    );
}

export interface PatternGridWaitInput {
    ruleType: PatternWaitRuleType;
    patternBarIndex: number;
    currentBarIndex: number;
    maxWaitBars?: number;
    gridAllMatched: boolean;
    patternStillValid?: boolean;
}

export type PatternGridWaitStatus =
    | 'WAITING_AFTER_PATTERN'
    | 'CONFIRMED_IN_WINDOW'
    | 'EXPIRED_TIMEOUT'
    | 'INVALID_PATTERN';

export interface PatternGridWaitResult {
    status: PatternGridWaitStatus;
    ruleType: PatternWaitRuleType;
    elapsedBars: number;
    remainingBars: number;
    maxWaitBars: number;
    shouldMarkSignalCandle: boolean;
    shouldStayInList2: boolean;
}

/**
 * 形态后 9 宫格等待窗口判定引擎：
 * - 从形态 K 线（patternBarIndex）之后的第 1 根 K 线开始计算已过根数 elapsedBars = currentBarIndex - patternBarIndex
 * - 在 1 <= elapsedBars <= maxWaitBars 内满足 9 宫格全部条件，才标记为信号 K 线并允许进入列表 2
 * - 若超出 maxWaitBars 仍未满足（或确认发生时已超出窗口），则超时失效、不得留在列表 2
 */
export function evaluatePatternGridWaitWindow(
    input: PatternGridWaitInput
): PatternGridWaitResult {
    const maxWaitBars = sanitizePatternGridWaitBars(
        input.maxWaitBars,
        DEFAULT_PATTERN_GRID_WAIT_BARS
    );
    const rawElapsed = input.currentBarIndex - input.patternBarIndex;
    const elapsedBars = Number.isFinite(rawElapsed) ? Math.max(0, Math.floor(rawElapsed)) : 0;

    if (input.patternStillValid === false) {
        return {
            status: 'INVALID_PATTERN',
            ruleType: input.ruleType,
            elapsedBars,
            remainingBars: 0,
            maxWaitBars,
            shouldMarkSignalCandle: false,
            shouldStayInList2: false,
        };
    }

    if (elapsedBars < 1) {
        return {
            status: 'WAITING_AFTER_PATTERN',
            ruleType: input.ruleType,
            elapsedBars,
            remainingBars: maxWaitBars,
            maxWaitBars,
            shouldMarkSignalCandle: false,
            shouldStayInList2: false,
        };
    }

    if (elapsedBars <= maxWaitBars) {
        if (input.gridAllMatched) {
            return {
                status: 'CONFIRMED_IN_WINDOW',
                ruleType: input.ruleType,
                elapsedBars,
                remainingBars: Math.max(0, maxWaitBars - elapsedBars),
                maxWaitBars,
                shouldMarkSignalCandle: true,
                shouldStayInList2: true,
            };
        }

        return {
            status: 'WAITING_AFTER_PATTERN',
            ruleType: input.ruleType,
            elapsedBars,
            remainingBars: Math.max(0, maxWaitBars - elapsedBars),
            maxWaitBars,
            shouldMarkSignalCandle: false,
            shouldStayInList2: false,
        };
    }

    return {
        status: 'EXPIRED_TIMEOUT',
        ruleType: input.ruleType,
        elapsedBars,
        remainingBars: 0,
        maxWaitBars,
        shouldMarkSignalCandle: false,
        shouldStayInList2: false,
    };
}

export function getTimeframeDurationMs(tf: string): number {
    const trimmed = (tf || '15m').trim();
    const unit = trimmed.slice(-1);
    const val = parseInt(trimmed, 10);
    if (!Number.isFinite(val) || val <= 0) return 15 * 60 * 1000;
    switch (unit) {
        case 's':
            return val * 1000;
        case 'm':
            return val * 60 * 1000;
        case 'h':
            return val * 60 * 60 * 1000;
        case 'd':
            return val * 24 * 60 * 60 * 1000;
        case 'w':
            return val * 7 * 24 * 60 * 60 * 1000;
        case 'M':
            return val * 30 * 24 * 60 * 60 * 1000;
        default:
            return 15 * 60 * 1000;
    }
}

export function resolvePatternWaitRuleType(
    res: List2GroupedResult
): PatternWaitRuleType | null {
    if (!res || res.isAntAccumulation || res.crossType === 'ant_accumulation') {
        return null;
    }
    if (
        res.crossType === 'candle_range' ||
        res.isCandleCrossed ||
        res.triggerSources?.includes('candle_range')
    ) {
        return 'KLINE_CROSS';
    }
    if (
        res.crossType === 'ema10_30' ||
        res.crossType === 'ema10_20' ||
        res.crossType === 'ema4_candle' ||
        res.isMaCrossed ||
        res.triggerSources?.includes('ema_cross')
    ) {
        return 'MA_CROSS';
    }
    if (
        res.isAligned ||
        res.isSqueeze ||
        res.isWaitDivergencePending ||
        res.triggerSources?.includes('ema_divergence')
    ) {
        return 'MA_DIVERGE';
    }
    return null;
}

export interface List2PatternWaitEvaluation {
    applicable: boolean;
    keepInList2: boolean;
    result: List2GroupedResult;
    waitResult?: PatternGridWaitResult;
}

/**
 * 针对列表 2 分组周期结果执行非侵入式等待窗口校验：
 * - 仅作用于「K线穿越」「均线穿越」「均线发散」，严格跳过「蚂蚁建仓」
 * - 已在窗口 [1, maxWaitBars] 内确认成为正式信号 K 线的标的，后续存续期仍完全交由“信号存续”(newModeRetention)控制
 * - 尚处于等待/未达 9 宫格状态且超出 maxWaitBars 的标的，立即淘汰（不得留在列表 2）
 * - 在窗口内且处于折叠等待区 (isPreWaitEma30) 的候选，同步刷新其 remainingBars/preWaitTotalBars，但绝不提前标为正式信号 K 线
 */
export function applyPatternGridWaitWindowToList2Result(
    res: List2GroupedResult,
    config: Partial<List2Config> | undefined,
    nowMs: number
): List2PatternWaitEvaluation {
    const ruleType = resolvePatternWaitRuleType(res);
    if (!ruleType) {
        return { applicable: false, keepInList2: true, result: res };
    }

    const maxWaitBars = sanitizePatternGridWaitBars(
        config?.patternGridWaitBars,
        DEFAULT_PATTERN_GRID_WAIT_BARS
    );
    const tfMs = getTimeframeDurationMs(res.tf || '15m');

    const sigT =
        res.signalTime && res.signalTime > 0
            ? res.signalTime
            : res.crossingTimes && res.crossingTimes.length > 0
                ? Math.max(...res.crossingTimes)
                : 0;
    const genesisFallbackT =
        res.genesisAge !== undefined && res.genesisAge >= 0 && tfMs > 0
            ? Math.floor(nowMs / tfMs) * tfMs - res.genesisAge * tfMs
            : 0;
    const patternT =
        res.triggerBarTime && res.triggerBarTime > 0
            ? res.triggerBarTime
            : genesisFallbackT > 0
                ? genesisFallbackT
                : res.crossingTimes && res.crossingTimes.length > 0
                    ? Math.min(...res.crossingTimes)
                    : sigT;

    if (!(patternT > 0)) {
        return { applicable: false, keepInList2: true, result: res };
    }

    const strictFiltering = config?.strictFiltering !== false;
    const strictGridOk =
        !strictFiltering ||
        (res.ampValid !== false && res.volValid !== false && res.bodyValid !== false);
    const isPreWait = Boolean(res.isPreWaitEma30);
    const isWaitDiv = Boolean(res.isWaitDivergencePending);
    const isPendingGray = Boolean(res.isPendingGray);
    const isConfirmedFormal = !isPreWait && !isWaitDiv && !isPendingGray && strictGridOk;

    const rawConfirmOffset =
        sigT > 0 && patternT > 0 && sigT >= patternT
            ? Math.round((sigT - patternT) / tfMs)
            : 0;
    const lagBars = Math.max(0, Math.round(res.lag ?? 0));
    const liveElapsedFromClock = Math.max(0, Math.floor((nowMs - patternT) / tfMs));
    const liveElapsedBars = Math.max(
        liveElapsedFromClock,
        rawConfirmOffset + lagBars,
        Math.max(0, Math.round(res.preWaitElapsedBars ?? 0)),
        Math.max(0, Math.round(res.waitElapsedBars ?? 0))
    );

    if (isConfirmedFormal) {
        // 形态 K 线自身尚未收盘走到“形态后第 1 根 K 线”前，不提前释放进列表 2
        if (liveElapsedBars < 1) {
            const waitRes = evaluatePatternGridWaitWindow({
                ruleType,
                patternBarIndex: 0,
                currentBarIndex: 0,
                maxWaitBars,
                gridAllMatched: true,
            });
            return { applicable: true, keepInList2: false, result: res, waitResult: waitRes };
        }

        // 若在形态闭合同时已完成 9 宫格达标（rawConfirmOffset === 0）且已进入形态后第 1+ 根 K 线，视为第 1 根起算达标；
        // 若在形态后第 K 根完成 9 宫格达标（rawConfirmOffset >= 1），严格核验 1 <= rawConfirmOffset <= maxWaitBars。
        // 已在窗口内确认的信号，后续寿命继续交由“信号存续”(newModeRetention)控制，不被后续K线超时误杀。
        const confirmBarIndex = Math.max(1, rawConfirmOffset);
        const waitRes = evaluatePatternGridWaitWindow({
            ruleType,
            patternBarIndex: 0,
            currentBarIndex: confirmBarIndex,
            maxWaitBars,
            gridAllMatched: true,
        });

        return {
            applicable: true,
            keepInList2: waitRes.shouldMarkSignalCandle && waitRes.shouldStayInList2,
            result: res,
            waitResult: waitRes,
        };
    }

    // 尚未全部满足 9 宫格或处于等待态：从形态后第 1 根起算已过根数
    const waitRes = evaluatePatternGridWaitWindow({
        ruleType,
        patternBarIndex: 0,
        currentBarIndex: liveElapsedBars,
        maxWaitBars,
        gridAllMatched: false,
    });

    if (waitRes.status === 'EXPIRED_TIMEOUT') {
        return {
            applicable: true,
            keepInList2: false,
            result: res,
            waitResult: waitRes,
        };
    }

    // 仍在等待窗内的折叠等待区条目（isPreWaitEma30）仅留于折叠等待区观察，绝不标为正式信号 K 线，并同步最新剩余根数
    if (isPreWait) {
        return {
            applicable: true,
            keepInList2: true,
            result: {
                ...res,
                remainingBars: waitRes.remainingBars,
                preWaitElapsedBars: waitRes.elapsedBars,
                preWaitTotalBars: waitRes.maxWaitBars,
            },
            waitResult: waitRes,
        };
    }

    // 普通列表2中的待定/未过9宫格条目（非折叠等待区）：未在窗口内满足 9 宫格全部条件前，不得进入列表 2
    return {
        applicable: true,
        keepInList2: waitRes.shouldStayInList2,
        result: res,
        waitResult: waitRes,
    };
}
