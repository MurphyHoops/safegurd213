export type HedgeLegRole = 'MAIN_OPEN' | 'HEDGE_OPEN';

export interface HedgeLegValueInput {
    role: HedgeLegRole;
    initialValueUsdt: number;
    remainingValueUsdt?: number | null;
    cutValueUsdt?: number | null;
}

export interface HedgeLegDisplayResult {
    role: HedgeLegRole;
    initialValueUsdt: number;
    remainingValueUsdt: number;
    cutValueUsdt: number;
    hasCut: boolean;
    hasRemaining: boolean;
    hasPartialCutWithRemaining: boolean;
    displayValueUsdt: number;
    primaryText: string;
    cutNoteText: string;
    combinedText: string;
}

const sanitizeNonNegative = (val?: number | null): number => {
    if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) return 0;
    return val;
};

export const formatUsdtNumber = (value: number): string => {
    const safe = sanitizeNonNegative(value);
    if (safe === 0) return '0';
    if (safe >= 0.01) {
        return String(Number(safe.toFixed(2)));
    }
    return String(Number(safe.toFixed(4)));
};

export const resolveHedgeLegRemainingDisplay = (
    input: HedgeLegValueInput
): HedgeLegDisplayResult => {
    const initialValueUsdt = sanitizeNonNegative(input.initialValueUsdt);
    const hasExplicitRemaining =
        input.remainingValueUsdt !== undefined && input.remainingValueUsdt !== null;
    const hasExplicitCut =
        input.cutValueUsdt !== undefined && input.cutValueUsdt !== null;

    const cutValueUsdt = hasExplicitCut
        ? sanitizeNonNegative(input.cutValueUsdt)
        : (hasExplicitRemaining
            ? Math.max(0, initialValueUsdt - sanitizeNonNegative(input.remainingValueUsdt))
            : 0);

    const remainingValueUsdt = hasExplicitRemaining
        ? sanitizeNonNegative(input.remainingValueUsdt)
        : Math.max(0, initialValueUsdt - cutValueUsdt);

    const hasCut = cutValueUsdt > 1e-8;
    const hasRemaining = remainingValueUsdt > 1e-8;
    const hasPartialCutWithRemaining = hasCut && hasRemaining;

    const displayValueUsdt = hasCut ? remainingValueUsdt : initialValueUsdt;
    const primaryText = `${formatUsdtNumber(displayValueUsdt)} U`;
    const cutNoteText = hasCut ? `已砍 ${formatUsdtNumber(cutValueUsdt)} U` : '';
    const combinedText = cutNoteText ? `${primaryText}（${cutNoteText}）` : primaryText;

    return {
        role: input.role,
        initialValueUsdt,
        remainingValueUsdt,
        cutValueUsdt,
        hasCut,
        hasRemaining,
        hasPartialCutWithRemaining,
        displayValueUsdt,
        primaryText,
        cutNoteText,
        combinedText
    };
};
