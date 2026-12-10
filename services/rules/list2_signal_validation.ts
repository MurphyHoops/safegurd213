import { List2GroupedResult } from '../../components/Scanner/scannerTypes';

export interface FinalSignalCandleAlignmentInput {
    direction: 'LONG' | 'SHORT';
    open: number;
    close: number;
    initialSignalClose?: number | null;
    /**
     * 当确认 K 线发生在初始触发/观察起点之后（即等待区或观察期后续 K 线确认），
     * 必须额外校验收盘价相对初始信号 K 线收盘价（initialSignalClose）的方向性位移：
     * - 做多：close > initialSignalClose
     * - 做空：close < initialSignalClose
     */
    requireDisplacementFromInitial: boolean;
}

export interface FinalSignalCandleAlignmentResult {
    passed: boolean;
    directionAligned: boolean;
    displacementAligned: boolean;
    blockReason?: string;
}

/**
 * 列表 2 正式「信号 K 线」最终确认统一校验门禁：
 * 1. 方向阴阳强校验：做多必须阳线收盘 (close > open)，做空必须阴线收盘 (close < open)；
 * 2. 相对初始信号 K 线收盘价位移强校验（后续/等待区确认时）：
 *    做多必须高于初始信号 K 线收盘价 (close > initialSignalClose)，
 *    做空必须低于初始信号 K 线收盘价 (close < initialSignalClose)。
 */
export function validateFinalSignalCandleAlignment(
    input: FinalSignalCandleAlignmentInput
): FinalSignalCandleAlignmentResult {
    const { direction, open, close, initialSignalClose, requireDisplacementFromInitial } = input;

    if (!Number.isFinite(open) || !Number.isFinite(close) || open <= 0 || close <= 0) {
        return {
            passed: false,
            directionAligned: false,
            displacementAligned: false,
            blockReason: 'K线价格无效',
        };
    }

    const directionAligned = direction === 'LONG' ? close > open : close < open;

    let displacementAligned = true;
    if (requireDisplacementFromInitial) {
        if (typeof initialSignalClose === 'number' && Number.isFinite(initialSignalClose) && initialSignalClose > 0) {
            displacementAligned = direction === 'LONG'
                ? close > initialSignalClose
                : close < initialSignalClose;
        } else {
            displacementAligned = false;
        }
    }

    const passed = directionAligned && displacementAligned;
    let blockReason: string | undefined;
    if (!passed) {
        const parts: string[] = [];
        if (!directionAligned) {
            parts.push(direction === 'LONG' ? '待阳线确认' : '待阴线确认');
        }
        if (!displacementAligned) {
            parts.push(direction === 'LONG' ? '待收高于初始信号收盘' : '待收低于初始信号收盘');
        }
        blockReason = parts.join(' · ');
    }

    return {
        passed,
        directionAligned,
        displacementAligned,
        blockReason,
    };
}

/**
 * 对已产出的 List2GroupedResult 正式信号执行组合条件核验，
 * 防止任意旁路或缓存恢复将未达标信号推入列表 3 / 列表 4。
 */
export function validateList2GroupedResultAlignment(
    res: List2GroupedResult
): FinalSignalCandleAlignmentResult {
    if (res.direction !== 'LONG' && res.direction !== 'SHORT') {
        return {
            passed: false,
            directionAligned: false,
            displacementAligned: false,
            blockReason: '信号方向缺失',
        };
    }

    const open = res.kOpen ?? 0;
    const close = res.kClose ?? 0;
    const initialSignalClose = res.initialSignalClose ?? res.crossBarClose;
    const sigTime =
        res.signalTime ??
        (res.crossingTimes && res.crossingTimes.length > 0 ? Math.max(...res.crossingTimes) : 0);
    const triggerBarTime = res.triggerBarTime ?? 0;
    const isSubsequentBar = sigTime > 0 && triggerBarTime > 0 && sigTime > triggerBarTime;

    return validateFinalSignalCandleAlignment({
        direction: res.direction,
        open,
        close,
        initialSignalClose,
        requireDisplacementFromInitial: isSubsequentBar,
    });
}
