import type {
    List2Config,
    List2GroupedResult,
    List3SignalResult,
    ScannerItem,
    TriggerSourceType,
} from '../components/Scanner/scannerTypes';

export const TRIGGER_SOURCE_ORDER: TriggerSourceType[] = [
    'ema_cross',
    'candle_range',
    'ant_accumulation',
    'ema_divergence',
];

export interface TriggerSourceMeta {
    key: TriggerSourceType;
    label: string;
    shortLabel: string;
    badgeCls: string;
    title: string;
}

export const TRIGGER_SOURCE_META: Record<TriggerSourceType, TriggerSourceMeta> = {
    ema_cross: {
        key: 'ema_cross',
        label: '均线穿越',
        shortLabel: '均线穿越',
        badgeCls: 'bg-purple-500/20 text-purple-300 border-purple-500/45',
        title: '触发来源：均线穿越 (EMA10 穿 EMA30 / 单K穿 EMA10-20-30-40)',
    },
    candle_range: {
        key: 'candle_range',
        label: 'K线穿越',
        shortLabel: 'K线穿越',
        badgeCls: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/45',
        title: '触发来源：K线穿越 (4根EMA均线全位于已收盘K线[low, high]区间内)',
    },
    ant_accumulation: {
        key: 'ant_accumulation',
        label: '蚂蚁建仓',
        shortLabel: '蚂蚁建仓',
        badgeCls: 'bg-amber-500/20 text-amber-300 border-amber-500/50',
        title: '触发来源：蚂蚁建仓 (稳步爬坡 · 主动流失衡 · 跳过9宫格)',
    },
    ema_divergence: {
        key: 'ema_divergence',
        label: '均线发散',
        shortLabel: '均线发散',
        badgeCls: 'bg-cyan-500/20 text-cyan-300 border-cyan-500/45',
        title: '触发来源：均线发散 (EMA10/20/30/40 顺向排列发散)',
    },
};

export function resolveEma10x30Enabled(cfg?: Partial<List2Config> | null): boolean {
    if (!cfg) return true;
    if (cfg.enableEma10CrossEma30 !== undefined) return !!cfg.enableEma10CrossEma30;
    return (cfg.maCrossMode ?? 'ema10_cross_ema30') !== 'ema10_cross_20_30_40';
}

export function resolveSingleK4EmaEnabled(cfg?: Partial<List2Config> | null): boolean {
    if (!cfg) return false;
    if (cfg.enableSingleKCross4Ema !== undefined) return !!cfg.enableSingleKCross4Ema;
    return cfg.maCrossMode === 'ema10_cross_20_30_40';
}

export function normalizeTriggerSources(
    sources?: Array<TriggerSourceType | string | undefined | null> | null
): TriggerSourceType[] {
    if (!sources || sources.length === 0) return [];
    const validSet = new Set<TriggerSourceType>();
    for (const s of sources) {
        if (
            s === 'ema_cross' ||
            s === 'candle_range' ||
            s === 'ant_accumulation' ||
            s === 'ema_divergence'
        ) {
            validSet.add(s);
        }
    }
    return TRIGGER_SOURCE_ORDER.filter((k) => validSet.has(k));
}

export function mergeTriggerSources(
    ...groups: Array<Array<TriggerSourceType | string | undefined | null> | undefined | null>
): TriggerSourceType[] {
    const combined: Array<TriggerSourceType | string | undefined | null> = [];
    for (const g of groups) {
        if (Array.isArray(g)) {
            combined.push(...g);
        }
    }
    return normalizeTriggerSources(combined);
}

export function resolveTriggerSourcesFromGroupedResult(
    r?: Partial<List2GroupedResult> | null
): TriggerSourceType[] {
    if (!r) return [];
    const explicitlySet = normalizeTriggerSources(r.triggerSources);
    if (explicitlySet.length > 0) {
        return explicitlySet;
    }

    const inferred = new Set<TriggerSourceType>();
    if (r.isAntAccumulation || r.crossType === 'ant_accumulation') {
        inferred.add('ant_accumulation');
    }
    if (
        r.isMaCrossed ||
        r.crossType === 'ema10_30' ||
        r.crossType === 'ema10_20' ||
        (r.crossType === 'ema4_candle' && r.isMaCrossed !== false)
    ) {
        inferred.add('ema_cross');
    }
    if (
        r.crossType === 'candle_range' ||
        (r.isCandleCrossed && r.crossType !== 'ema4_candle')
    ) {
        inferred.add('candle_range');
    }
    if (r.isAligned && !r.isAntAccumulation && r.crossType !== 'ant_accumulation') {
        inferred.add('ema_divergence');
    }
    return TRIGGER_SOURCE_ORDER.filter((k) => inferred.has(k));
}

export function resolveTriggerSourcesFromList3Result(
    res?: Partial<List3SignalResult> | null,
    parentItem?: Partial<ScannerItem> | null
): TriggerSourceType[] {
    const direct = normalizeTriggerSources(
        res?.triggerSources || res?.structure?.triggerSources
    );
    if (direct.length > 0) return direct;

    if (parentItem?.groupedResults && res?.tf) {
        const matched = parentItem.groupedResults.filter(
            (g) =>
                g.tf === res.tf &&
                (!res.direction || !g.direction || g.direction === res.direction)
        );
        if (matched.length > 0) {
            const fromGrouped = mergeTriggerSources(
                ...matched.map((g) => resolveTriggerSourcesFromGroupedResult(g))
            );
            if (fromGrouped.length > 0) return fromGrouped;
        }
    }

    return resolveTriggerSourcesFromItem(parentItem);
}

export function resolveTriggerSourcesFromItem(
    item?: Partial<ScannerItem> | null,
    targetTf?: string,
    targetDir?: string
): TriggerSourceType[] {
    if (!item) return [];

    if (targetTf && item.groupedResults && item.groupedResults.length > 0) {
        const tfMatches = item.groupedResults.filter(
            (g) =>
                g.tf === targetTf &&
                (!targetDir || !g.direction || g.direction === targetDir)
        );
        if (tfMatches.length > 0) {
            const merged = mergeTriggerSources(
                ...tfMatches.map((g) => resolveTriggerSourcesFromGroupedResult(g))
            );
            if (merged.length > 0) return merged;
        }
    }

    if (targetTf && item.list3Results && item.list3Results.length > 0) {
        const tfMatches = item.list3Results.filter(
            (r) =>
                r.tf === targetTf &&
                (!targetDir || !r.direction || r.direction === targetDir)
        );
        if (tfMatches.length > 0) {
            const merged = mergeTriggerSources(
                ...tfMatches.map((r) => normalizeTriggerSources(r.triggerSources || r.structure?.triggerSources))
            );
            if (merged.length > 0) return merged;
        }
    }

    const fromTop = normalizeTriggerSources(
        item.triggerSources || item.structure?.triggerSources
    );
    if (fromTop.length > 0) return fromTop;

    if (item.groupedResults && item.groupedResults.length > 0) {
        const fromGrouped = mergeTriggerSources(
            ...item.groupedResults.map((g) => resolveTriggerSourcesFromGroupedResult(g))
        );
        if (fromGrouped.length > 0) return fromGrouped;
    }

    if (item.list3Results && item.list3Results.length > 0) {
        const fromList3 = mergeTriggerSources(
            ...item.list3Results.map((r) =>
                normalizeTriggerSources(r.triggerSources || r.structure?.triggerSources)
            )
        );
        if (fromList3.length > 0) return fromList3;
    }

    return [];
}

export function formatTriggerSourcesText(sources?: TriggerSourceType[] | null): string {
    const normalized = normalizeTriggerSources(sources);
    if (normalized.length === 0) return '';
    return normalized.map((s) => TRIGGER_SOURCE_META[s].label).join(' · ');
}
