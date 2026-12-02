import { useEffect, useMemo, useState } from 'react';
import { fetchWithFallback } from '../../../services/apiService';
import { binanceRateLimiter } from '../../../services/binanceRateLimiter';
import { klineDailyStore } from '../../../services/klineDailyStore';
import {
    classifySymbolForZones,
    evaluateFoldedEntryLifecycle,
    normalizeFoldedSymbol,
    parseTickerSnapshot,
    TickerSnapshotItem,
} from './foldedZoneEvaluator';
import {
    DEFAULT_FOLDED_ZONES_STATE,
    DEFAULT_FOLDED_ZONE_FILTERS,
    DEFAULT_FOLDED_ZONE_RULES,
    FOLDED_ZONE_META,
    FoldedAutoFeedTargetZone,
    FoldedZoneEntry,
    FoldedZoneFilterConfig,
    FoldedZoneRulesConfig,
    FoldedZonesState,
    FoldedZoneTab,
    FoldedZoneType,
} from './foldedZoneTypes';

const STORAGE_KEY = 'SAVIOR_LIST1_FOLDED_ZONES_V1';
const PATROL_INTERVAL_MS = 45_000;
const CUSTOM_FEED_THROTTLE_MS = 40_000;
const ALL_ZONES: FoldedZoneType[] = ['BOTTOM', 'TOP', 'SIDEWAYS'];

interface CachedHourlyEntry {
    ts: number;
    klines: any[];
}

export interface ScreenerFeedCandidate {
    symbol: string;
    price?: number;
    change24h?: number;
    volume24hM?: number;
}

export interface CustomFeedResult {
    ran: boolean;
    added: number;
    migrated: number;
    skippedCooldown: number;
    skippedUnclassified: number;
}

function cloneDefaultFilters(): Record<FoldedZoneType, FoldedZoneFilterConfig> {
    return {
        BOTTOM: { ...DEFAULT_FOLDED_ZONE_FILTERS.BOTTOM },
        TOP: { ...DEFAULT_FOLDED_ZONE_FILTERS.TOP },
        SIDEWAYS: { ...DEFAULT_FOLDED_ZONE_FILTERS.SIDEWAYS },
    };
}

function sanitizeZoneFilterConfig(raw: any, fallback: FoldedZoneFilterConfig): FoldedZoneFilterConfig {
    if (!raw || typeof raw !== 'object') return { ...fallback };
    const win =
        raw.lookbackWindow === '24H' || raw.lookbackWindow === '7D' || raw.lookbackWindow === '30D'
            ? raw.lookbackWindow
            : fallback.lookbackWindow;
    const minVol = Number(raw.minVolume24hM);
    const minVolChg =
        raw.minVolumeChangePct === null || raw.minVolumeChangePct === undefined || raw.minVolumeChangePct === ''
            ? null
            : Number(raw.minVolumeChangePct);
    const bgMin = Number(raw.bottomGainMinPct);
    const bgMax = Number(raw.bottomGainMaxPct);
    const tcMin = Number(raw.topChangeMinPct);
    const tcMax = Number(raw.topChangeMaxPct);
    const swMax = Number(raw.sidewaysMaxRangePct);

    return {
        minVolume24hM: Number.isFinite(minVol) && minVol >= 0 ? minVol : fallback.minVolume24hM,
        minVolumeChangePct: minVolChg !== null && Number.isFinite(minVolChg) ? minVolChg : null,
        lookbackWindow: win,
        bottomGainMinPct: Number.isFinite(bgMin) ? bgMin : fallback.bottomGainMinPct,
        bottomGainMaxPct: Number.isFinite(bgMax) ? bgMax : fallback.bottomGainMaxPct,
        topChangeMinPct: Number.isFinite(tcMin) ? tcMin : fallback.topChangeMinPct,
        topChangeMaxPct: Number.isFinite(tcMax) ? tcMax : fallback.topChangeMaxPct,
        sidewaysMaxRangePct: Number.isFinite(swMax) && swMax >= 0 ? swMax : fallback.sidewaysMaxRangePct,
    };
}

function cloneDefaultState(): FoldedZonesState {
    return {
        autoFeedEnabled: DEFAULT_FOLDED_ZONES_STATE.autoFeedEnabled,
        autoFeedFromCustomFilter: DEFAULT_FOLDED_ZONES_STATE.autoFeedFromCustomFilter,
        autoFeedTargetZone: DEFAULT_FOLDED_ZONES_STATE.autoFeedTargetZone,
        hideFedInScreener: DEFAULT_FOLDED_ZONES_STATE.hideFedInScreener,
        feedCooldowns: {},
        pushToList2Zones: { ...DEFAULT_FOLDED_ZONES_STATE.pushToList2Zones },
        activeZoneTab: DEFAULT_FOLDED_ZONES_STATE.activeZoneTab,
        pools: {
            BOTTOM: [],
            TOP: [],
            SIDEWAYS: [],
        },
        zoneRulesConfig: { ...DEFAULT_FOLDED_ZONE_RULES },
        zoneFilterConfigs: cloneDefaultFilters(),
        lastFeedRunAt: 0,
        lastFeedSummary: DEFAULT_FOLDED_ZONES_STATE.lastFeedSummary,
    };
}

function sanitizeCooldowns(raw: any, now = Date.now()): Record<string, number> {
    if (!raw || typeof raw !== 'object') return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw)) {
        const norm = normalizeFoldedSymbol(k);
        const ts = Number(v);
        if (norm && Number.isFinite(ts) && ts > now) {
            out[norm] = ts;
        }
    }
    return out;
}

function loadInitialState(): FoldedZonesState {
    if (typeof window === 'undefined') return cloneDefaultState();
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return cloneDefaultState();
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return cloneDefaultState();

        const globalSeen = new Set<string>();
        const sanitizePool = (arr: any, zone: FoldedZoneType): FoldedZoneEntry[] => {
            if (!Array.isArray(arr)) return [];
            const out: FoldedZoneEntry[] = [];
            for (const item of arr) {
                if (!item || !item.symbol) continue;
                const sym = normalizeFoldedSymbol(item.symbol);
                if (!sym || globalSeen.has(sym)) continue;
                globalSeen.add(sym);
                out.push({
                    ...item,
                    symbol: sym,
                    zone,
                    enteredAt: Number(item.enteredAt) || Date.now(),
                    updatedAt: Number(item.updatedAt) || Date.now(),
                    enteredPrice: Number(item.enteredPrice) || Number(item.lastPrice) || 0,
                    rollingExtremePrice:
                        Number(item.rollingExtremePrice) || Number(item.enteredPrice) || Number(item.lastPrice) || 0,
                    signalReady: Boolean(item.signalReady),
                    signalDirection:
                        item.signalDirection === 'LONG' || item.signalDirection === 'SHORT'
                            ? item.signalDirection
                            : null,
                    source: item.source === 'MANUAL' ? 'MANUAL' : 'AUTO_FEED',
                });
            }
            return out;
        };

        const targetZone: FoldedAutoFeedTargetZone =
            parsed.autoFeedTargetZone === 'BOTTOM' ||
            parsed.autoFeedTargetZone === 'TOP' ||
            parsed.autoFeedTargetZone === 'SIDEWAYS' ||
            parsed.autoFeedTargetZone === 'AUTO_CLASSIFY'
                ? parsed.autoFeedTargetZone
                : 'AUTO_CLASSIFY';

        return {
            autoFeedEnabled: typeof parsed.autoFeedEnabled === 'boolean' ? parsed.autoFeedEnabled : true,
            autoFeedFromCustomFilter:
                typeof parsed.autoFeedFromCustomFilter === 'boolean'
                    ? parsed.autoFeedFromCustomFilter
                    : typeof parsed.autoFeedEnabled === 'boolean'
                      ? parsed.autoFeedEnabled
                      : true,
            autoFeedTargetZone: targetZone,
            hideFedInScreener: Boolean(parsed.hideFedInScreener),
            feedCooldowns: sanitizeCooldowns(parsed.feedCooldowns),
            pushToList2Zones: {
                BOTTOM: parsed.pushToList2Zones?.BOTTOM ?? true,
                TOP: parsed.pushToList2Zones?.TOP ?? false,
                SIDEWAYS: parsed.pushToList2Zones?.SIDEWAYS ?? true,
            },
            activeZoneTab:
                parsed.activeZoneTab === 'BOTTOM' ||
                parsed.activeZoneTab === 'TOP' ||
                parsed.activeZoneTab === 'SIDEWAYS' ||
                parsed.activeZoneTab === 'ALL'
                    ? parsed.activeZoneTab
                    : 'ALL',
            pools: {
                BOTTOM: sanitizePool(parsed.pools?.BOTTOM, 'BOTTOM'),
                TOP: sanitizePool(parsed.pools?.TOP, 'TOP'),
                SIDEWAYS: sanitizePool(parsed.pools?.SIDEWAYS, 'SIDEWAYS'),
            },
            zoneRulesConfig: {
                ...DEFAULT_FOLDED_ZONE_RULES,
                ...(parsed.zoneRulesConfig && typeof parsed.zoneRulesConfig === 'object' ? parsed.zoneRulesConfig : {}),
            },
            zoneFilterConfigs: {
                BOTTOM: sanitizeZoneFilterConfig(parsed.zoneFilterConfigs?.BOTTOM, DEFAULT_FOLDED_ZONE_FILTERS.BOTTOM),
                TOP: sanitizeZoneFilterConfig(parsed.zoneFilterConfigs?.TOP, DEFAULT_FOLDED_ZONE_FILTERS.TOP),
                SIDEWAYS: sanitizeZoneFilterConfig(parsed.zoneFilterConfigs?.SIDEWAYS, DEFAULT_FOLDED_ZONE_FILTERS.SIDEWAYS),
            },
            lastFeedRunAt: Number(parsed.lastFeedRunAt) || 0,
            lastFeedSummary:
                typeof parsed.lastFeedSummary === 'string' && parsed.lastFeedSummary
                    ? parsed.lastFeedSummary
                    : DEFAULT_FOLDED_ZONES_STATE.lastFeedSummary,
        };
    } catch {
        return cloneDefaultState();
    }
}

class FoldedZoneStore {
    private state: FoldedZonesState = loadInitialState();
    private listeners = new Set<() => void>();
    private patrolTimer: ReturnType<typeof setInterval> | null = null;
    private isPatrolling = false;
    private isCustomFeeding = false;
    private lastCustomFeedAt = 0;
    private hourlyCache = new Map<string, CachedHourlyEntry>();
    private eventBound = false;

    constructor() {
        if (typeof window !== 'undefined') {
            this.bindGlobalEvents();
            this.startBackgroundPatrol();
        }
    }

    private bindGlobalEvents() {
        if (this.eventBound || typeof window === 'undefined') return;
        this.eventBound = true;

        const onCleared = (e: Event) => {
            const detail = (e as CustomEvent).detail;
            const syms: string[] = Array.isArray(detail?.symbols) ? detail.symbols : [];
            if (syms.length > 0) {
                this.handlePositionsClosed(syms);
            }
        };

        window.addEventListener('SAVIOR_POSITIONS_CLEARED', onCleared);
        window.addEventListener('SAVIOR_POSITION_ROUND_CLOSED', onCleared);
    }

    private persistAndNotify() {
        if (typeof window !== 'undefined') {
            try {
                localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state));
            } catch (err) {
                console.warn('[FoldedZoneStore] Persist failed:', err);
            }
        }
        this.listeners.forEach((fn) => {
            try {
                fn();
            } catch {}
        });
    }

    public getState(): FoldedZonesState {
        return this.state;
    }

    public subscribe(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    public getTotalCount(): number {
        return (
            this.state.pools.BOTTOM.length +
            this.state.pools.TOP.length +
            this.state.pools.SIDEWAYS.length
        );
    }

    public getIsPatrolling(): boolean {
        return this.isPatrolling || this.isCustomFeeding;
    }

    /**
     * 便捷查询某 symbol 当前归属哪个子折叠区 ('BOTTOM' | 'TOP' | 'SIDEWAYS' | null)
     */
    public getSymbolZone(rawSymbol: string): FoldedZoneType | null {
        const norm = normalizeFoldedSymbol(rawSymbol);
        if (!norm) return null;
        for (const z of ALL_ZONES) {
            if (this.state.pools[z].some((e) => normalizeFoldedSymbol(e.symbol) === norm)) {
                return z;
            }
        }
        return null;
    }

    public getSymbolEntry(rawSymbol: string): FoldedZoneEntry | null {
        const norm = normalizeFoldedSymbol(rawSymbol);
        if (!norm) return null;
        for (const z of ALL_ZONES) {
            const found = this.state.pools[z].find((e) => normalizeFoldedSymbol(e.symbol) === norm);
            if (found) return found;
        }
        return null;
    }

    public isInCooldown(rawSymbol: string, now = Date.now()): boolean {
        const norm = normalizeFoldedSymbol(rawSymbol);
        if (!norm) return false;
        const until = this.state.feedCooldowns[norm] || 0;
        return until > now;
    }

    public getCooldownRemainingMinutes(rawSymbol: string, now = Date.now()): number {
        const norm = normalizeFoldedSymbol(rawSymbol);
        if (!norm) return 0;
        const until = this.state.feedCooldowns[norm] || 0;
        if (until <= now) return 0;
        return Math.max(1, Math.ceil((until - now) / 60_000));
    }

    private buildUpdatedCooldowns(
        baseCooldowns: Record<string, number>,
        addSymbols: string[],
        clearSymbols: string[] = [],
        now = Date.now()
    ): Record<string, number> {
        const next = sanitizeCooldowns(baseCooldowns, now);
        const cooldownMs = Math.max(0, Number(this.state.zoneRulesConfig.feedCooldownHours ?? 4)) * 3600_000;
        if (cooldownMs > 0) {
            addSymbols.forEach((sym) => {
                const norm = normalizeFoldedSymbol(sym);
                if (norm) next[norm] = now + cooldownMs;
            });
        }
        clearSymbols.forEach((sym) => {
            const norm = normalizeFoldedSymbol(sym);
            if (norm) delete next[norm];
        });
        return next;
    }

    public setAutoFeedEnabled(enabled: boolean) {
        this.state = {
            ...this.state,
            autoFeedEnabled: enabled,
            autoFeedFromCustomFilter: enabled,
        };
        this.persistAndNotify();
    }

    public setAutoFeedFromCustomFilter(enabled: boolean) {
        this.state = {
            ...this.state,
            autoFeedFromCustomFilter: enabled,
            autoFeedEnabled: enabled,
        };
        this.persistAndNotify();
    }

    public setAutoFeedTargetZone(targetZone: FoldedAutoFeedTargetZone) {
        this.state = {
            ...this.state,
            autoFeedTargetZone: targetZone,
        };
        this.persistAndNotify();
    }

    public setHideFedInScreener(hide: boolean) {
        this.state = {
            ...this.state,
            hideFedInScreener: hide,
        };
        this.persistAndNotify();
    }

    public setActiveZoneTab(tab: FoldedZoneTab) {
        this.state = {
            ...this.state,
            activeZoneTab: tab,
        };
        this.persistAndNotify();
    }

    public setPushToList2Zone(zone: FoldedZoneType, enabled: boolean) {
        this.state = {
            ...this.state,
            pushToList2Zones: {
                ...this.state.pushToList2Zones,
                [zone]: enabled,
            },
        };
        this.persistAndNotify();
    }

    public updateRulesConfig(partial: Partial<FoldedZoneRulesConfig>) {
        this.state = {
            ...this.state,
            zoneRulesConfig: {
                ...this.state.zoneRulesConfig,
                ...partial,
            },
        };
        this.persistAndNotify();
    }

    public resetRulesConfig() {
        this.state = {
            ...this.state,
            zoneRulesConfig: { ...DEFAULT_FOLDED_ZONE_RULES },
        };
        this.persistAndNotify();
    }

    public updateZoneFilterConfig(zone: FoldedZoneType, partial: Partial<FoldedZoneFilterConfig>) {
        const current = this.state.zoneFilterConfigs?.[zone] || DEFAULT_FOLDED_ZONE_FILTERS[zone];
        this.state = {
            ...this.state,
            zoneFilterConfigs: {
                ...this.state.zoneFilterConfigs,
                [zone]: sanitizeZoneFilterConfig({ ...current, ...partial }, DEFAULT_FOLDED_ZONE_FILTERS[zone]),
            },
        };
        this.persistAndNotify();
    }

    public resetZoneFilterConfig(zone: FoldedZoneType) {
        this.state = {
            ...this.state,
            zoneFilterConfigs: {
                ...this.state.zoneFilterConfigs,
                [zone]: { ...DEFAULT_FOLDED_ZONE_FILTERS[zone] },
            },
        };
        this.persistAndNotify();
    }

    public toggleManualPushToList2(zone: FoldedZoneType, symbol: string, forceState?: boolean): boolean {
        const norm = normalizeFoldedSymbol(symbol);
        if (!norm) return false;
        let nextFlag = false;
        let found = false;
        const nextArr = (this.state.pools[zone] || []).map((entry) => {
            if (normalizeFoldedSymbol(entry.symbol) !== norm) return entry;
            found = true;
            nextFlag = forceState !== undefined ? forceState : !Boolean(entry.manualPushedToList2);
            return {
                ...entry,
                manualPushedToList2: nextFlag,
                updatedAt: Date.now(),
            };
        });
        if (!found) return false;
        const shortSym = norm.replace('USDT', '');
        this.state = {
            ...this.state,
            pools: {
                ...this.state.pools,
                [zone]: nextArr,
            },
            lastFeedSummary: nextFlag
                ? `已手动将 ${shortSym} 推入列表 2`
                : `已取消 ${shortSym} 的手动推送列表 2`,
        };
        this.persistAndNotify();
        return nextFlag;
    }

    public moveEntryToZone(fromZone: FoldedZoneType, symbol: string, targetZone: FoldedZoneType): boolean {
        if (fromZone === targetZone) return false;
        const norm = normalizeFoldedSymbol(symbol);
        if (!norm) return false;
        const sourceEntry = (this.state.pools[fromZone] || []).find(
            (e) => normalizeFoldedSymbol(e.symbol) === norm
        );
        const now = Date.now();
        const ticker = this.getCachedTickerMap().get(norm);
        const entry: FoldedZoneEntry = {
            ...(sourceEntry || {
                symbol: norm,
                zone: targetZone,
                enteredAt: now,
                enteredPrice: ticker?.lastPrice || 0,
                rollingExtremePrice: ticker?.lastPrice || 0,
                signalReady: false,
                signalDirection: null,
                source: 'MANUAL' as const,
            }),
            symbol: norm,
            zone: targetZone,
            updatedAt: now,
            source: 'MANUAL',
            lastPrice: ticker?.lastPrice || sourceEntry?.lastPrice,
            change24h: ticker?.priceChangePercent ?? sourceEntry?.change24h,
            volume24hM: ticker?.quoteVolumeM ?? sourceEntry?.volume24hM,
        };
        const cap = this.state.zoneRulesConfig.maxCapacityPerZone || 40;
        const { pools: nextPools } = this.upsertAcrossPools(this.state.pools, entry, cap);
        const nextCooldowns = this.buildUpdatedCooldowns(this.state.feedCooldowns, [], [norm], now);
        this.state = {
            ...this.state,
            pools: nextPools,
            feedCooldowns: nextCooldowns,
            lastFeedSummary: `已将 ${norm.replace('USDT', '')} 从${FOLDED_ZONE_META[fromZone].label}迁入${FOLDED_ZONE_META[targetZone].label}`,
        };
        this.persistAndNotify();
        return true;
    }

    public clearZone(zone: FoldedZoneType) {
        const clearedSymbols = this.state.pools[zone].map((e) => e.symbol);
        const nextCooldowns = this.buildUpdatedCooldowns(this.state.feedCooldowns, clearedSymbols);
        this.state = {
            ...this.state,
            pools: {
                ...this.state.pools,
                [zone]: [],
            },
            feedCooldowns: nextCooldowns,
            lastFeedSummary:
                clearedSymbols.length > 0
                    ? `已清空${FOLDED_ZONE_META[zone].label} (${clearedSymbols.length} 币进入冷却)`
                    : this.state.lastFeedSummary,
        };
        this.persistAndNotify();
    }

    public removeEntry(zone: FoldedZoneType, symbol: string) {
        const norm = normalizeFoldedSymbol(symbol);
        if (!norm) return;
        const nextCooldowns = this.buildUpdatedCooldowns(this.state.feedCooldowns, [norm]);
        this.state = {
            ...this.state,
            pools: {
                ...this.state.pools,
                [zone]: this.state.pools[zone].filter((e) => normalizeFoldedSymbol(e.symbol) !== norm),
            },
            feedCooldowns: nextCooldowns,
            lastFeedSummary: `已将 ${norm.replace('USDT', '')} 移出${FOLDED_ZONE_META[zone].label}（冷却 ${this.state.zoneRulesConfig.feedCooldownHours}h）`,
        };
        this.persistAndNotify();
    }

    public removeSymbolFromAllZones(symbol: string) {
        const norm = normalizeFoldedSymbol(symbol);
        if (!norm) return;
        const nextPools = {
            BOTTOM: this.state.pools.BOTTOM.filter((e) => normalizeFoldedSymbol(e.symbol) !== norm),
            TOP: this.state.pools.TOP.filter((e) => normalizeFoldedSymbol(e.symbol) !== norm),
            SIDEWAYS: this.state.pools.SIDEWAYS.filter((e) => normalizeFoldedSymbol(e.symbol) !== norm),
        };
        const removed =
            nextPools.BOTTOM.length !== this.state.pools.BOTTOM.length ||
            nextPools.TOP.length !== this.state.pools.TOP.length ||
            nextPools.SIDEWAYS.length !== this.state.pools.SIDEWAYS.length;
        if (removed) {
            this.state = {
                ...this.state,
                pools: nextPools,
                feedCooldowns: this.buildUpdatedCooldowns(this.state.feedCooldowns, [norm]),
                lastFeedSummary: `已移出 ${norm.replace('USDT', '')}（冷却 ${this.state.zoneRulesConfig.feedCooldownHours}h）`,
            };
            this.persistAndNotify();
        }
    }

    public clearAllCooldowns() {
        this.state = {
            ...this.state,
            feedCooldowns: {},
            lastFeedSummary: '已清空自动喂回冷却记录',
        };
        this.persistAndNotify();
    }

    public handlePositionsClosed(symbols: string[]) {
        if (!this.state.zoneRulesConfig.autoRemoveOnClose) return;
        const normSet = new Set(symbols.map((s) => normalizeFoldedSymbol(s)).filter(Boolean));
        if (normSet.size === 0) return;

        let changed = false;
        const nextPools = { ...this.state.pools };
        ALL_ZONES.forEach((z) => {
            const filtered = nextPools[z].filter((entry) => !normSet.has(normalizeFoldedSymbol(entry.symbol)));
            if (filtered.length !== nextPools[z].length) {
                nextPools[z] = filtered;
                changed = true;
            }
        });

        if (changed) {
            this.state = {
                ...this.state,
                pools: nextPools,
            };
            this.persistAndNotify();
        }
    }

    private insertIntoZonePool(
        pool: FoldedZoneEntry[],
        newEntry: FoldedZoneEntry,
        maxCapacity: number
    ): FoldedZoneEntry[] {
        const norm = normalizeFoldedSymbol(newEntry.symbol);
        const existingIdx = pool.findIndex((e) => normalizeFoldedSymbol(e.symbol) === norm);
        if (existingIdx !== -1) {
            const updated = [...pool];
            updated[existingIdx] = {
                ...updated[existingIdx],
                ...newEntry,
                enteredAt: updated[existingIdx].enteredAt,
                enteredPrice: updated[existingIdx].enteredPrice || newEntry.enteredPrice,
                manualPushedToList2: newEntry.manualPushedToList2 ?? updated[existingIdx].manualPushedToList2,
                source: newEntry.source === 'MANUAL' ? 'MANUAL' : updated[existingIdx].source,
            };
            return updated;
        }

        const next = [...pool];
        const cap = Math.max(5, maxCapacity || 40);
        while (next.length >= cap) {
            // 超限时优先淘汰最早入池且未触发信号的币种
            let evictIdx = -1;
            let oldestTs = Infinity;
            for (let i = 0; i < next.length; i++) {
                if (!next[i].signalReady && next[i].enteredAt < oldestTs) {
                    oldestTs = next[i].enteredAt;
                    evictIdx = i;
                }
            }
            if (evictIdx === -1) {
                for (let i = 0; i < next.length; i++) {
                    if (next[i].enteredAt < oldestTs) {
                        oldestTs = next[i].enteredAt;
                        evictIdx = i;
                    }
                }
            }
            if (evictIdx >= 0) {
                next.splice(evictIdx, 1);
            } else {
                next.shift();
            }
        }
        next.push(newEntry);
        return next;
    }

    /**
     * 原子写入目标区并自动从其他区迁出，确保同一币种在三区中绝不重复存在
     */
    private upsertAcrossPools(
        pools: Record<FoldedZoneType, FoldedZoneEntry[]>,
        newEntry: FoldedZoneEntry,
        maxCapacity: number
    ): { pools: Record<FoldedZoneType, FoldedZoneEntry[]>; migratedFrom: FoldedZoneType | null; wasNewToZone: boolean } {
        const norm = normalizeFoldedSymbol(newEntry.symbol);
        let migratedFrom: FoldedZoneType | null = null;
        const nextPools: Record<FoldedZoneType, FoldedZoneEntry[]> = {
            BOTTOM: pools.BOTTOM,
            TOP: pools.TOP,
            SIDEWAYS: pools.SIDEWAYS,
        };

        ALL_ZONES.forEach((z) => {
            if (z !== newEntry.zone) {
                const filtered = nextPools[z].filter((e) => normalizeFoldedSymbol(e.symbol) !== norm);
                if (filtered.length !== nextPools[z].length) {
                    migratedFrom = z;
                    nextPools[z] = filtered;
                }
            }
        });

        const existedInTarget = nextPools[newEntry.zone].some((e) => normalizeFoldedSymbol(e.symbol) === norm);
        nextPools[newEntry.zone] = this.insertIntoZonePool(nextPools[newEntry.zone], newEntry, maxCapacity);

        return {
            pools: nextPools,
            migratedFrom,
            wasNewToZone: !existedInTarget,
        };
    }

    /**
     * 手动把任意币种送入抄底区 / 抄顶区 / 横盘区（不受自动冷却限制；若已在其他区则自动迁出）
     */
    public addManualSymbol(
        rawSymbol: string,
        zone: FoldedZoneType,
        marketInfo?: { price?: number; change24h?: number; volume24hM?: number }
    ): boolean {
        const sym = normalizeFoldedSymbol(rawSymbol);
        if (!sym) return false;

        const now = Date.now();
        const ticker = this.getCachedTickerMap().get(sym);
        const price = Number(marketInfo?.price || ticker?.lastPrice || 0);
        const change24h =
            marketInfo?.change24h !== undefined ? Number(marketInfo.change24h) : ticker?.priceChangePercent;
        const volume24hM =
            marketInfo?.volume24hM !== undefined ? Number(marketInfo.volume24hM) : ticker?.quoteVolumeM;

        const entry: FoldedZoneEntry = {
            symbol: sym,
            zone,
            enteredAt: now,
            updatedAt: now,
            enteredPrice: price,
            rollingExtremePrice: price,
            signalReady: false,
            signalDirection: null,
            source: 'MANUAL',
            lastPrice: price > 0 ? price : undefined,
            change24h,
            volume24hM,
        };

        const cap = this.state.zoneRulesConfig.maxCapacityPerZone || 40;
        const { pools: nextPools, migratedFrom } = this.upsertAcrossPools(this.state.pools, entry, cap);
        const nextCooldowns = this.buildUpdatedCooldowns(this.state.feedCooldowns, [], [sym], now);
        const shortSym = sym.replace('USDT', '');

        this.state = {
            ...this.state,
            pools: nextPools,
            feedCooldowns: nextCooldowns,
            lastFeedSummary: migratedFrom
                ? `已将 ${shortSym} 从${FOLDED_ZONE_META[migratedFrom].label}迁入${FOLDED_ZONE_META[zone].label}`
                : `已手动将 ${shortSym} 送入${FOLDED_ZONE_META[zone].label}`,
        };
        this.persistAndNotify();
        return true;
    }

    private getCachedTickerList(): TickerSnapshotItem[] {
        try {
            const syncTickers = klineDailyStore.get24hTickersSync();
            if (Array.isArray(syncTickers) && syncTickers.length > 0) {
                return parseTickerSnapshot(syncTickers);
            }
            if (typeof window !== 'undefined' && Array.isArray((window as any).__SCANNER_RAW_DATA_MEM__)) {
                const memTickers = parseTickerSnapshot((window as any).__SCANNER_RAW_DATA_MEM__);
                if (memTickers.length > 0) return memTickers;
            }
            if (typeof window !== 'undefined') {
                const raw = localStorage.getItem('SCANNER_RAW_DATA_CACHE');
                if (raw) {
                    const parsed = JSON.parse(raw);
                    if (Array.isArray(parsed)) {
                        return parseTickerSnapshot(parsed);
                    }
                }
            }
        } catch {}
        return [];
    }

    private getCachedTickerMap(): Map<string, TickerSnapshotItem> {
        const list = this.getCachedTickerList();
        const map = new Map<string, TickerSnapshotItem>();
        list.forEach((t) => map.set(t.symbol, t));
        return map;
    }

    public getCachedTickerMapPublic(): Map<string, TickerSnapshotItem> {
        return this.getCachedTickerMap();
    }

    private async fetchHourlyKlinesLightweight(symbol: string, limit = 48): Promise<any[] | null> {
        const now = Date.now();
        const cachedLocal = this.hourlyCache.get(symbol);
        if (cachedLocal && now - cachedLocal.ts < 55_000 && cachedLocal.klines.length >= 12) {
            return cachedLocal.klines;
        }

        const central1h = klineDailyStore.getShortlistKlineSync(symbol, '1h', Math.min(limit, 36));
        if (Array.isArray(central1h) && central1h.length >= 24) {
            this.hourlyCache.set(symbol, { ts: now, klines: central1h });
            return central1h;
        }

        const limiterStatus = binanceRateLimiter.getStatus();
        if (limiterStatus.isFrozen || limiterStatus.isHighWeight) {
            return cachedLocal?.klines || null;
        }

        try {
            const url = `https://fapi.binance.com/fapi/v1/klines?symbol=${symbol}&interval=1h&limit=${limit}&isScanner=true`;
            const res = await fetchWithFallback(
                url,
                { timeout: 6000 },
                (d) => Array.isArray(d) && d.length > 0
            );
            const data = await res.json();
            if (Array.isArray(data) && data.length > 0) {
                this.hourlyCache.set(symbol, { ts: now, klines: data });
                if (this.hourlyCache.size > 220) {
                    const firstKey = this.hourlyCache.keys().next().value;
                    if (firstKey) this.hourlyCache.delete(firstKey);
                }
                return data;
            }
        } catch {}
        return cachedLocal?.klines || null;
    }

    public startBackgroundPatrol() {
        if (this.patrolTimer || typeof window === 'undefined') return;
        setTimeout(() => {
            this.refreshExistingEntriesFromSnapshotOnly();
        }, 3500);

        this.patrolTimer = setInterval(() => {
            this.runPoolLifecyclePatrolNow(false).catch(() => {});
        }, PATROL_INTERVAL_MS);
    }

    public refreshExistingEntriesFromSnapshotOnly() {
        const tickerMap = this.getCachedTickerMap();
        const now = Date.now();
        const rules = this.state.zoneRulesConfig;
        let changed = false;
        const nextPools = { ...this.state.pools };
        const evictedSymbols: string[] = [];

        ALL_ZONES.forEach((z) => {
            const nextArr: FoldedZoneEntry[] = [];
            for (const entry of nextPools[z]) {
                const ticker = tickerMap.get(entry.symbol);
                const hourly = this.hourlyCache.get(entry.symbol)?.klines || klineDailyStore.getShortlistKlineSync(entry.symbol, '1h', 24);
                const res = evaluateFoldedEntryLifecycle(entry, ticker, hourly, rules, now);
                if (res.action === 'KEEP') {
                    if (JSON.stringify(res.updatedEntry) !== JSON.stringify(entry)) {
                        changed = true;
                    }
                    nextArr.push(res.updatedEntry);
                } else {
                    changed = true;
                    evictedSymbols.push(entry.symbol);
                }
            }
            nextPools[z] = nextArr;
        });

        const cleanedCooldowns = sanitizeCooldowns(this.state.feedCooldowns, now);
        const cooldownsChanged = Object.keys(cleanedCooldowns).length !== Object.keys(this.state.feedCooldowns).length;

        if (changed || cooldownsChanged) {
            this.state = {
                ...this.state,
                pools: nextPools,
                feedCooldowns: this.buildUpdatedCooldowns(cleanedCooldowns, evictedSymbols, [], now),
            };
            this.persistAndNotify();
        }
    }

    /**
     * 刷新三区池内已有币种的极值跟踪、拐点信号与超期/破位出局（不盲目扫全市场喂杂币）
     */
    public async runPoolLifecyclePatrolNow(manualTrigger = false): Promise<void> {
        if (this.isPatrolling) return;
        this.isPatrolling = true;
        this.listeners.forEach((fn) => { try { fn(); } catch {} });

        try {
            const tickerMap = this.getCachedTickerMap();
            const rules = this.state.zoneRulesConfig;
            const now = Date.now();

            const allEntries: FoldedZoneEntry[] = [
                ...this.state.pools.BOTTOM,
                ...this.state.pools.TOP,
                ...this.state.pools.SIDEWAYS,
            ];
            allEntries.sort((a, b) => a.updatedAt - b.updatedAt);
            const poolFetchBudget = manualTrigger ? 10 : 6;
            const needHourlySet = new Set(allEntries.slice(0, poolFetchBudget).map((e) => e.symbol));

            for (const sym of needHourlySet) {
                const limiter = binanceRateLimiter.getStatus();
                if (limiter.isFrozen || limiter.isHighWeight) break;
                await this.fetchHourlyKlinesLightweight(sym, Math.max(48, rules.sidewaysLookbackBars + 10));
                await new Promise((r) => setTimeout(r, 150));
            }

            let expiredCount = 0;
            let invalidatedCount = 0;
            const evictedSymbols: string[] = [];
            const updatedPools: Record<FoldedZoneType, FoldedZoneEntry[]> = {
                BOTTOM: [],
                TOP: [],
                SIDEWAYS: [],
            };

            ALL_ZONES.forEach((z) => {
                for (const entry of this.state.pools[z]) {
                    const ticker = tickerMap.get(entry.symbol);
                    const hourly =
                        this.hourlyCache.get(entry.symbol)?.klines ||
                        klineDailyStore.getShortlistKlineSync(entry.symbol, '1h', 48);
                    const evalRes = evaluateFoldedEntryLifecycle(entry, ticker, hourly, rules, now);
                    if (evalRes.action === 'KEEP') {
                        updatedPools[z].push(evalRes.updatedEntry);
                    } else if (evalRes.action === 'REMOVE_EXPIRED') {
                        expiredCount++;
                        evictedSymbols.push(entry.symbol);
                    } else if (evalRes.action === 'REMOVE_INVALIDATED') {
                        invalidatedCount++;
                        evictedSymbols.push(entry.symbol);
                    }
                }
            });

            const nextCooldowns = this.buildUpdatedCooldowns(this.state.feedCooldowns, evictedSymbols, [], now);
            const totalEvicted = expiredCount + invalidatedCount;
            const summaryNote =
                totalEvicted > 0
                    ? `池内巡检完成 · 淘汰 ${totalEvicted} (超期${expiredCount}/破位${invalidatedCount})`
                    : this.state.lastFeedSummary;

            this.state = {
                ...this.state,
                pools: updatedPools,
                feedCooldowns: nextCooldowns,
                lastFeedRunAt: manualTrigger ? Date.now() : this.state.lastFeedRunAt,
                lastFeedSummary: manualTrigger && totalEvicted === 0 ? `池内 ${allEntries.length} 币拐点已刷新` : summaryNote,
            };
            this.persistAndNotify();
        } finally {
            this.isPatrolling = false;
            this.listeners.forEach((fn) => { try { fn(); } catch {} });
        }
    }

    /**
     * 兼容旧方法签名：按个性化规则外驱喂区，此处仅执行池内生命周期刷新
     */
    public async runBackgroundPatrolNow(manualTrigger = false): Promise<void> {
        return this.runPoolLifecyclePatrolNow(manualTrigger);
    }

    /**
     * 个性化筛币结果自动投喂通道（后台低频节流：每 40 秒最多自动执行一次；支持强制单次运行）
     */
    public async feedFromCustomScreenerCandidates(
        candidates: ScreenerFeedCandidate[],
        options?: { forceRun?: boolean }
    ): Promise<CustomFeedResult> {
        const emptyRes: CustomFeedResult = {
            ran: false,
            added: 0,
            migrated: 0,
            skippedCooldown: 0,
            skippedUnclassified: 0,
        };

        const forceRun = Boolean(options?.forceRun);
        if (!this.state.autoFeedFromCustomFilter && !forceRun) {
            return emptyRes;
        }
        if (this.isCustomFeeding) {
            return emptyRes;
        }

        const now = Date.now();
        if (!forceRun && now - this.lastCustomFeedAt < CUSTOM_FEED_THROTTLE_MS) {
            return emptyRes;
        }

        this.isCustomFeeding = true;
        this.lastCustomFeedAt = now;
        this.listeners.forEach((fn) => { try { fn(); } catch {} });

        try {
            // 先轻量刷新池内已有条目与冷却清理
            this.refreshExistingEntriesFromSnapshotOnly();

            const tickerMap = this.getCachedTickerMap();
            const rules = this.state.zoneRulesConfig;
            const targetSetting = this.state.autoFeedTargetZone;
            const currentNow = Date.now();

            let workingPools: Record<FoldedZoneType, FoldedZoneEntry[]> = {
                BOTTOM: [...this.state.pools.BOTTOM],
                TOP: [...this.state.pools.TOP],
                SIDEWAYS: [...this.state.pools.SIDEWAYS],
            };

            const findInPools = (norm: string): { zone: FoldedZoneType; entry: FoldedZoneEntry } | null => {
                for (const z of ALL_ZONES) {
                    const found = workingPools[z].find((e) => normalizeFoldedSymbol(e.symbol) === norm);
                    if (found) return { zone: z, entry: found };
                }
                return null;
            };

            let added = 0;
            let migrated = 0;
            let skippedCooldown = 0;
            let skippedUnclassified = 0;
            let networkFetchCount = 0;
            const maxNewNetworkFetches = forceRun ? 8 : 5;

            const uniqueMap = new Map<string, ScreenerFeedCandidate>();
            for (const c of candidates) {
                const norm = normalizeFoldedSymbol(c.symbol);
                if (norm && !uniqueMap.has(norm)) {
                    uniqueMap.set(norm, c);
                }
            }

            for (const [norm, cand] of uniqueMap.entries()) {
                if (this.isInCooldown(norm, currentNow)) {
                    skippedCooldown++;
                    continue;
                }

                const existing = findInPools(norm);
                const tickerSnap = tickerMap.get(norm);
                const livePrice = Number(cand.price || tickerSnap?.lastPrice || 0);
                const liveChg24 = cand.change24h !== undefined ? Number(cand.change24h) : tickerSnap?.priceChangePercent ?? 0;
                const liveVolM = cand.volume24hM !== undefined ? Number(cand.volume24hM) : tickerSnap?.quoteVolumeM ?? 0;

                const effectiveTicker: TickerSnapshotItem | undefined = tickerSnap || (livePrice > 0
                    ? {
                          symbol: norm,
                          lastPrice: livePrice,
                          highPrice: livePrice,
                          lowPrice: livePrice,
                          priceChangePercent: liveChg24,
                          quoteVolumeM: liveVolM,
                      }
                    : undefined);

                if (targetSetting === 'BOTTOM' || targetSetting === 'TOP' || targetSetting === 'SIDEWAYS') {
                    // 统一指定喂入某一目标区
                    if (existing?.zone === targetSetting) {
                        continue; // 已在目标区
                    }
                    if (existing && existing.entry.source === 'MANUAL') {
                        continue; // 尊重用户手动放到其他区的币，不强行覆盖
                    }

                    const newEntry: FoldedZoneEntry = {
                        symbol: norm,
                        zone: targetSetting,
                        enteredAt: currentNow,
                        updatedAt: currentNow,
                        enteredPrice: livePrice,
                        rollingExtremePrice: livePrice,
                        signalReady: false,
                        signalDirection: null,
                        source: 'AUTO_FEED',
                        lastPrice: livePrice > 0 ? livePrice : undefined,
                        change24h: liveChg24,
                        volume24hM: liveVolM,
                    };

                    const res = this.upsertAcrossPools(workingPools, newEntry, rules.maxCapacityPerZone);
                    workingPools = res.pools;
                    if (res.migratedFrom) migrated++;
                    else if (res.wasNewToZone) added++;
                } else {
                    // AUTO_CLASSIFY：按特征自动归类；已在任意区内的不再重复塞入
                    if (existing) continue;

                    const dailyKlines = klineDailyStore.getCachedKlinesSync(norm, 30);
                    let hourlyKlines =
                        this.hourlyCache.get(norm)?.klines ||
                        klineDailyStore.getShortlistKlineSync(norm, '1h', 48);

                    if (!hourlyKlines || hourlyKlines.length < 24) {
                        if (networkFetchCount >= maxNewNetworkFetches) {
                            if (!dailyKlines || dailyKlines.length < 10) {
                                skippedUnclassified++;
                                continue;
                            }
                        } else {
                            const limiter = binanceRateLimiter.getStatus();
                            if (!limiter.isFrozen && !limiter.isHighWeight) {
                                hourlyKlines = await this.fetchHourlyKlinesLightweight(
                                    norm,
                                    Math.max(48, rules.sidewaysLookbackBars + 10)
                                );
                                networkFetchCount++;
                                await new Promise((r) => setTimeout(r, 150));
                            }
                        }
                    }

                    const cls = classifySymbolForZones(norm, effectiveTicker, dailyKlines, hourlyKlines, rules);
                    if (!cls || !cls.zone) {
                        // 特征不明显：不盲目乱塞，留在下方「市场初筛」列表供人工指定
                        skippedUnclassified++;
                        continue;
                    }

                    const newEntry: FoldedZoneEntry = {
                        symbol: norm,
                        zone: cls.zone,
                        enteredAt: currentNow,
                        updatedAt: currentNow,
                        enteredPrice: livePrice,
                        rollingExtremePrice: cls.rollingExtremePrice || livePrice,
                        boxHigh: cls.boxHigh,
                        boxLow: cls.boxLow,
                        signalReady: cls.signalReady,
                        signalDirection: cls.signalDirection,
                        signalReason: cls.signalReason,
                        signalTriggeredAt: cls.signalReady ? currentNow : undefined,
                        source: 'AUTO_FEED',
                        lastPrice: livePrice > 0 ? livePrice : undefined,
                        change24h: liveChg24,
                        volume24hM: liveVolM,
                        amplitudePct: cls.amplitudePct,
                        quantilePct: cls.quantilePct,
                    };

                    const res = this.upsertAcrossPools(workingPools, newEntry, rules.maxCapacityPerZone);
                    workingPools = res.pools;
                    if (res.migratedFrom) migrated++;
                    else if (res.wasNewToZone) added++;
                }
            }

            const targetLabel =
                targetSetting === 'AUTO_CLASSIFY'
                    ? '特征分流'
                    : FOLDED_ZONE_META[targetSetting].label;
            const summaryParts: string[] = [`规则筛 ${uniqueMap.size} 币 (${targetLabel})`];
            if (added > 0 || migrated > 0) {
                const segs: string[] = [];
                if (added > 0) segs.push(`新喂 +${added}`);
                if (migrated > 0) segs.push(`迁区 ${migrated}`);
                summaryParts.push(segs.join(' / '));
            } else {
                summaryParts.push('暂无新增入池');
            }
            if (skippedCooldown > 0) summaryParts.push(`冷却跳过 ${skippedCooldown}`);
            if (targetSetting === 'AUTO_CLASSIFY' && skippedUnclassified > 0) {
                summaryParts.push(`待人工 ${skippedUnclassified}`);
            }

            this.state = {
                ...this.state,
                pools: workingPools,
                lastFeedRunAt: Date.now(),
                lastFeedSummary: summaryParts.join(' · '),
            };
            this.persistAndNotify();

            return {
                ran: true,
                added,
                migrated,
                skippedCooldown,
                skippedUnclassified,
            };
        } finally {
            this.isCustomFeeding = false;
            this.listeners.forEach((fn) => { try { fn(); } catch {} });
        }
    }
}

export const foldedZoneStore = new FoldedZoneStore();

export function useFoldedZones() {
    const [state, setState] = useState<FoldedZonesState>(() => foldedZoneStore.getState());
    const [isPatrolling, setIsPatrolling] = useState<boolean>(() => foldedZoneStore.getIsPatrolling());

    useEffect(() => {
        const update = () => {
            setState(foldedZoneStore.getState());
            setIsPatrolling(foldedZoneStore.getIsPatrolling());
        };
        update();
        return foldedZoneStore.subscribe(update);
    }, []);

    const symbolZoneMap = useMemo(() => {
        const map = new Map<string, FoldedZoneType>();
        ALL_ZONES.forEach((z) => {
            (state.pools[z] || []).forEach((e) => {
                const norm = normalizeFoldedSymbol(e.symbol);
                if (norm) map.set(norm, z);
            });
        });
        return map;
    }, [state.pools]);

    return {
        state,
        isPatrolling,
        totalCount:
            state.pools.BOTTOM.length + state.pools.TOP.length + state.pools.SIDEWAYS.length,
        symbolZoneMap,
        getSymbolZone: (symbol: string): FoldedZoneType | null => {
            const norm = normalizeFoldedSymbol(symbol);
            return norm ? symbolZoneMap.get(norm) ?? null : null;
        },
        store: foldedZoneStore,
    };
}
