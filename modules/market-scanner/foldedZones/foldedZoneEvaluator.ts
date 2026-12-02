import {
    FoldedLookbackWindow,
    FoldedSignalDirection,
    FoldedZoneEntry,
    FoldedZoneFilterConfig,
    FoldedZoneRulesConfig,
    FoldedZoneType,
} from './foldedZoneTypes';

export interface ParsedKlineBar {
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
    quoteVolume: number;
}

export interface TickerSnapshotItem {
    symbol: string;
    lastPrice: number;
    highPrice: number;
    lowPrice: number;
    priceChangePercent: number;
    quoteVolumeM: number;
}

export function normalizeFoldedSymbol(raw: string): string {
    if (!raw) return '';
    const cleaned = raw
        .toUpperCase()
        .replace(/_LONG$|_SHORT$|_多$|_空$/i, '')
        .replace(/[\/_\s-]/g, '')
        .trim();
    if (!cleaned) return '';
    return cleaned.endsWith('USDT') ? cleaned : `${cleaned}USDT`;
}

export function stripUsdt(sym: string): string {
    return normalizeFoldedSymbol(sym).replace(/USDT$/, '');
}

export function parseKlineBar(raw: any): ParsedKlineBar | null {
    if (!raw) return null;
    if (Array.isArray(raw)) {
        const time = Number(raw[0]);
        const open = parseFloat(raw[1]);
        const high = parseFloat(raw[2]);
        const low = parseFloat(raw[3]);
        const close = parseFloat(raw[4]);
        const volume = parseFloat(raw[5] || '0');
        const quoteVolume = parseFloat(raw[7] || '0');
        if (!Number.isFinite(close) || close <= 0 || !Number.isFinite(high) || !Number.isFinite(low)) {
            return null;
        }
        return { time, open, high, low, close, volume, quoteVolume };
    }
    if (typeof raw === 'object') {
        const time = Number(raw.time || raw.openTime || 0);
        const open = Number(raw.open);
        const high = Number(raw.high);
        const low = Number(raw.low);
        const close = Number(raw.close);
        const volume = Number(raw.volume || 0);
        const quoteVolume = Number(raw.quoteVolume || 0);
        if (!Number.isFinite(close) || close <= 0 || !Number.isFinite(high) || !Number.isFinite(low)) {
            return null;
        }
        return { time, open, high, low, close, volume, quoteVolume };
    }
    return null;
}

export function normalizeKlines(rawList: any[] | null | undefined): ParsedKlineBar[] {
    if (!Array.isArray(rawList) || rawList.length === 0) return [];
    const out: ParsedKlineBar[] = [];
    for (let i = 0; i < rawList.length; i++) {
        const bar = parseKlineBar(rawList[i]);
        if (bar) out.push(bar);
    }
    return out;
}

export function calcEmaSeries(values: number[], period: number): number[] {
    if (!values.length) return [];
    const k = 2 / (period + 1);
    const res: number[] = new Array(values.length);
    res[0] = values[0];
    for (let i = 1; i < values.length; i++) {
        res[i] = values[i] * k + res[i - 1] * (1 - k);
    }
    return res;
}

export function parseTickerSnapshot(rawTickers: any[]): TickerSnapshotItem[] {
    if (!Array.isArray(rawTickers)) return [];
    const map = new Map<string, TickerSnapshotItem>();
    for (let i = 0; i < rawTickers.length; i++) {
        const t = rawTickers[i];
        if (!t || typeof t.symbol !== 'string') continue;
        const sym = t.symbol.toUpperCase();
        if (!sym.endsWith('USDT')) continue;
        // 排除带季度交割后缀的合约
        if (sym.includes('_')) continue;

        const lastPrice = parseFloat(t.lastPrice || t.price || '0');
        const highPrice = parseFloat(t.highPrice || '0');
        const lowPrice = parseFloat(t.lowPrice || '0');
        const priceChangePercent = parseFloat(t.priceChangePercent || t.change || '0');
        const qvRaw = parseFloat(t.quoteVolume || '0');
        const quoteVolumeM = Number.isFinite(qvRaw) && qvRaw > 0 ? qvRaw / 1_000_000 : 0;

        if (!Number.isFinite(lastPrice) || lastPrice <= 0) continue;

        map.set(sym, {
            symbol: sym,
            lastPrice,
            highPrice: Number.isFinite(highPrice) && highPrice > 0 ? highPrice : lastPrice,
            lowPrice: Number.isFinite(lowPrice) && lowPrice > 0 ? lowPrice : lastPrice,
            priceChangePercent: Number.isFinite(priceChangePercent) ? priceChangePercent : 0,
            quoteVolumeM,
        });
    }
    return Array.from(map.values());
}

/**
 * 从 24H 行情快照轻量预筛潜在候选（不卡死最低成交额）
 */
export function selectPreCandidatesFromTickers(
    tickers: TickerSnapshotItem[],
    rules: FoldedZoneRulesConfig,
    existingPoolSymbols: Set<string>,
    maxPick = 18
): Array<{ ticker: TickerSnapshotItem; hintZone: FoldedZoneType; score: number }> {
    const candidates: Array<{ ticker: TickerSnapshotItem; hintZone: FoldedZoneType; score: number }> = [];

    for (const t of tickers) {
        if (existingPoolSymbols.has(t.symbol)) continue;
        const rangePct = t.lowPrice > 0 ? ((t.highPrice - t.lowPrice) / t.lowPrice) * 100 : 0;
        const posIn24h = t.highPrice > t.lowPrice ? ((t.lastPrice - t.lowPrice) / (t.highPrice - t.lowPrice)) * 100 : 50;

        // 1. 潜在横盘：24H 振幅压缩在合理窄幅区间
        if (rangePct > 0.2 && rangePct <= rules.sidewaysMaxAmplitudePct * 1.35 && Math.abs(t.priceChangePercent) <= rules.sidewaysMaxAmplitudePct) {
            const score = 100 - rangePct * 6;
            candidates.push({ ticker: t, hintZone: 'SIDEWAYS', score });
            continue;
        }

        // 2. 潜在抄底：处于 24H 下沿附近且跌幅开始收敛 (未发生单日极端自由落体砸盘)
        if (
            t.priceChangePercent >= -rules.bottomMaxDrop24hPct &&
            t.priceChangePercent <= 4 &&
            posIn24h <= 38
        ) {
            const score = (40 - posIn24h) + (t.priceChangePercent < 0 ? 15 : 5);
            candidates.push({ ticker: t, hintZone: 'BOTTOM', score });
            continue;
        }

        // 3. 潜在抄顶：处于 24H 上沿附近或近期大涨偏离
        if (t.priceChangePercent >= 3.5 && posIn24h >= 62) {
            const score = posIn24h * 0.5 + Math.min(35, t.priceChangePercent * 1.8);
            candidates.push({ ticker: t, hintZone: 'TOP', score });
        }
    }

    candidates.sort((a, b) => b.score - a.score);
    return candidates.slice(0, maxPick);
}

export interface ZoneClassificationResult {
    zone: FoldedZoneType | null;
    rollingExtremePrice: number;
    boxHigh?: number;
    boxLow?: number;
    quantilePct: number;
    amplitudePct: number;
    signalReady: boolean;
    signalDirection: FoldedSignalDirection;
    signalReason?: string;
}

/**
 * 根据日K（阶段位置）与 1H K线（振幅压缩/均线粘合/拐点）对币种进行三区分类与拐点判定
 */
export function classifySymbolForZones(
    symbol: string,
    ticker: TickerSnapshotItem | undefined,
    dailyBarsRaw: any[] | null | undefined,
    hourlyBarsRaw: any[] | null | undefined,
    rules: FoldedZoneRulesConfig
): ZoneClassificationResult | null {
    const dailyBars = normalizeKlines(dailyBarsRaw);
    const hourlyBars = normalizeKlines(hourlyBarsRaw);

    const lastPrice =
        ticker?.lastPrice ||
        hourlyBars[hourlyBars.length - 1]?.close ||
        dailyBars[dailyBars.length - 1]?.close ||
        0;
    if (lastPrice <= 0) return null;

    // 优先用日K最近 30 根衡量阶段位置分位，不足则降级用 1H K线
    const stageBars = dailyBars.length >= 10 ? dailyBars.slice(-30) : hourlyBars.slice(-72);
    let stageHigh = lastPrice;
    let stageLow = lastPrice;
    if (stageBars.length > 0) {
        stageHigh = Math.max(...stageBars.map((b) => b.high), lastPrice);
        stageLow = Math.min(...stageBars.map((b) => b.low), lastPrice);
    } else if (ticker) {
        stageHigh = Math.max(ticker.highPrice, lastPrice);
        stageLow = Math.min(ticker.lowPrice, lastPrice);
    }

    const stageSpan = stageHigh - stageLow;
    const quantilePct = stageSpan > 0 ? ((lastPrice - stageLow) / stageSpan) * 100 : 50;
    const drawdownFromHighPct = stageHigh > 0 ? ((stageHigh - lastPrice) / stageHigh) * 100 : 0;
    const gainFromLowPct = stageLow > 0 ? ((lastPrice - stageLow) / stageLow) * 100 : 0;
    const chg24 = ticker?.priceChangePercent ?? 0;

    // 1. 优先检查【横盘区】(1H 多周期振幅压缩 + EMA10/20/30 粘合)
    if (hourlyBars.length >= Math.max(12, rules.sidewaysLookbackBars)) {
        const swBars = hourlyBars.slice(-rules.sidewaysLookbackBars);
        const boxHigh = Math.max(...swBars.map((b) => b.high));
        const boxLow = Math.min(...swBars.map((b) => b.low));
        const swAmpPct = boxLow > 0 ? ((boxHigh - boxLow) / boxLow) * 100 : 999;

        const closes1h = hourlyBars.map((b) => b.close);
        const ema10 = calcEmaSeries(closes1h, 10);
        const ema20 = calcEmaSeries(closes1h, 20);
        const ema30 = calcEmaSeries(closes1h, 30);
        const lastIdx = closes1h.length - 1;
        const e10 = ema10[lastIdx] || lastPrice;
        const e20 = ema20[lastIdx] || lastPrice;
        const e30 = ema30[lastIdx] || lastPrice;
        const maxE = Math.max(e10, e20, e30);
        const minE = Math.min(e10, e20, e30);
        const midE = (e10 + e20 + e30) / 3 || lastPrice;
        const emaSpreadPct = midE > 0 ? ((maxE - minE) / midE) * 100 : 999;

        if (swAmpPct <= rules.sidewaysMaxAmplitudePct && emaSpreadPct <= rules.sidewaysMaxEmaSpreadPct) {
            const avgVol =
                swBars.slice(0, -1).reduce((sum, b) => sum + (b.volume || 0), 0) /
                Math.max(1, swBars.length - 1);
            const curBar = swBars[swBars.length - 1];
            const volRatio = avgVol > 0 ? curBar.volume / avgVol : 1;

            let signalReady = false;
            let signalDirection: FoldedSignalDirection = null;
            let signalReason: string | undefined;

            const prevWindow = swBars.slice(0, -1);
            const prevBoxHigh = prevWindow.length > 0 ? Math.max(...prevWindow.map((b) => b.high)) : boxHigh;
            const prevBoxLow = prevWindow.length > 0 ? Math.min(...prevWindow.map((b) => b.low)) : boxLow;

            if (curBar.close > prevBoxHigh && volRatio >= rules.sidewaysBreakoutVolMult) {
                signalReady = true;
                signalDirection = 'LONG';
                signalReason = `箱体放量上破(${volRatio.toFixed(1)}x)`;
            } else if (curBar.close < prevBoxLow && volRatio >= rules.sidewaysBreakoutVolMult) {
                signalReady = true;
                signalDirection = 'SHORT';
                signalReason = `箱体放量下破(${volRatio.toFixed(1)}x)`;
            }

            return {
                zone: 'SIDEWAYS',
                rollingExtremePrice: (prevBoxHigh + prevBoxLow) / 2,
                boxHigh: prevBoxHigh,
                boxLow: prevBoxLow,
                quantilePct,
                amplitudePct: swAmpPct,
                signalReady,
                signalDirection,
                signalReason,
            };
        }
    }

    // 计算参考 EMA20 / EMA10（优先 1H，不足用日K）
    const refBars = hourlyBars.length >= 25 ? hourlyBars : dailyBars;
    const refCloses = refBars.map((b) => b.close);
    const refEma10 = calcEmaSeries(refCloses, 10);
    const refEma20 = calcEmaSeries(refCloses, 20);
    const lastE10 = refEma10[refEma10.length - 1] || lastPrice;
    const lastE20 = refEma20[refEma20.length - 1] || lastPrice;

    // 2. 检查【抄底区】：处于阶段低位分位 + 距高点回撤达标 + 近期跌幅开始收敛（不再出现自由落体砸盘）
    const lastHourBar = hourlyBars[hourlyBars.length - 1];
    const lastHourDropPct =
        lastHourBar && lastHourBar.open > 0
            ? ((lastHourBar.close - lastHourBar.open) / lastHourBar.open) * 100
            : 0;
    const isWaterfallCrash = chg24 < -rules.bottomMaxDrop24hPct || lastHourDropPct < -4.5;

    if (
        quantilePct <= rules.bottomMaxQuantilePct &&
        drawdownFromHighPct >= rules.bottomMinDrawdownFromHighPct &&
        !isWaterfallCrash
    ) {
        const recentLowBars = (hourlyBars.length >= 6 ? hourlyBars : dailyBars).slice(-6);
        const rollingLow = recentLowBars.length > 0 ? Math.min(...recentLowBars.map((b) => b.low), lastPrice) : lastPrice;
        const evalSignal = detectBottomInflection(hourlyBars.length >= 8 ? hourlyBars : dailyBars, lastPrice, rollingLow, lastE10);

        return {
            zone: 'BOTTOM',
            rollingExtremePrice: rollingLow,
            quantilePct,
            amplitudePct: drawdownFromHighPct,
            signalReady: evalSignal.signalReady,
            signalDirection: evalSignal.signalDirection,
            signalReason: evalSignal.signalReason,
        };
    }

    // 3. 检查【抄顶区】：处于阶段高位分位 + 距低点涨幅达标 + 正乖离偏高/滞涨迹象
    const biasEma20Pct = lastE20 > 0 ? ((lastPrice - lastE20) / lastE20) * 100 : 0;
    if (
        quantilePct >= rules.topMinQuantilePct &&
        gainFromLowPct >= rules.topMinGainFromLowPct &&
        biasEma20Pct >= rules.topMinBiasEmaPct
    ) {
        const recentHighBars = (hourlyBars.length >= 6 ? hourlyBars : dailyBars).slice(-6);
        const rollingHigh = recentHighBars.length > 0 ? Math.max(...recentHighBars.map((b) => b.high), lastPrice) : lastPrice;
        const evalSignal = detectTopInflection(hourlyBars.length >= 8 ? hourlyBars : dailyBars, lastPrice, rollingHigh, lastE10);

        return {
            zone: 'TOP',
            rollingExtremePrice: rollingHigh,
            quantilePct,
            amplitudePct: gainFromLowPct,
            signalReady: evalSignal.signalReady,
            signalDirection: evalSignal.signalDirection,
            signalReason: evalSignal.signalReason,
        };
    }

    return null;
}

function detectBottomInflection(
    bars: ParsedKlineBar[],
    lastPrice: number,
    rollingLow: number,
    ema10: number
): { signalReady: boolean; signalDirection: FoldedSignalDirection; signalReason?: string } {
    if (bars.length < 4) {
        return { signalReady: false, signalDirection: null };
    }
    const lastBar = bars[bars.length - 1];
    const prevBar = bars[bars.length - 2];
    const recent3 = bars.slice(-3);
    const minRecentLow = Math.min(...recent3.map((b) => b.low));
    const priorWindow = bars.slice(-8, -3);
    const priorMinLow = priorWindow.length > 0 ? Math.min(...priorWindow.map((b) => b.low)) : minRecentLow;

    // 滚动低点未有效破新低 (容忍 0.15% 误差)
    const noNewLow = minRecentLow >= Math.min(rollingLow, priorMinLow) * 0.9985;
    const bounceFromLowPct = rollingLow > 0 ? ((lastPrice - rollingLow) / rollingLow) * 100 : 0;
    const avgVol = bars.slice(-8, -1).reduce((s, b) => s + b.volume, 0) / Math.max(1, bars.slice(-8, -1).length);
    const volRatio = avgVol > 0 ? lastBar.volume / avgVol : 1;
    const bullishRebound = lastBar.close > lastBar.open && lastBar.close > prevBar.close;

    if (noNewLow && lastPrice > ema10 && bounceFromLowPct >= 0.8 && (bullishRebound || volRatio >= 1.15)) {
        return {
            signalReady: true,
            signalDirection: 'LONG',
            signalReason: '止跌站上EMA10·温和回升',
        };
    }
    if (noNewLow && bullishRebound && bounceFromLowPct >= 1.8 && volRatio >= 1.25) {
        return {
            signalReady: true,
            signalDirection: 'LONG',
            signalReason: '低位放量止跌反弹',
        };
    }
    return { signalReady: false, signalDirection: null };
}

function detectTopInflection(
    bars: ParsedKlineBar[],
    lastPrice: number,
    rollingHigh: number,
    ema10: number
): { signalReady: boolean; signalDirection: FoldedSignalDirection; signalReason?: string } {
    if (bars.length < 4) {
        return { signalReady: false, signalDirection: null };
    }
    const lastBar = bars[bars.length - 1];
    const prevBar = bars[bars.length - 2];
    const recent3 = bars.slice(-3);
    const maxRecentHigh = Math.max(...recent3.map((b) => b.high));
    const priorWindow = bars.slice(-8, -3);
    const priorMaxHigh = priorWindow.length > 0 ? Math.max(...priorWindow.map((b) => b.high)) : maxRecentHigh;

    const noNewHigh = maxRecentHigh <= Math.max(rollingHigh, priorMaxHigh) * 1.0015;
    const pullbackFromHighPct = rollingHigh > 0 ? ((rollingHigh - lastPrice) / rollingHigh) * 100 : 0;
    const bearishReject = lastBar.close < lastBar.open && lastBar.close < prevBar.close;

    if (noNewHigh && lastPrice < ema10 && pullbackFromHighPct >= 0.8 && bearishReject) {
        return {
            signalReady: true,
            signalDirection: 'SHORT',
            signalReason: '高位滞涨·跌破EMA10',
        };
    }
    if (noNewHigh && bearishReject && pullbackFromHighPct >= 1.8) {
        return {
            signalReady: true,
            signalDirection: 'SHORT',
            signalReason: '高位冲高回落转弱',
        };
    }
    return { signalReady: false, signalDirection: null };
}

export interface EntryLifecycleEvaluation {
    action: 'KEEP' | 'REMOVE_EXPIRED' | 'REMOVE_INVALIDATED';
    updatedEntry: FoldedZoneEntry;
}

/**
 * 对已有池内币种执行滚动极值更新、拐点信号重估与自动淘汰校验
 */
export function evaluateFoldedEntryLifecycle(
    entry: FoldedZoneEntry,
    ticker: TickerSnapshotItem | undefined,
    hourlyBarsRaw: any[] | null | undefined,
    rules: FoldedZoneRulesConfig,
    now = Date.now()
): EntryLifecycleEvaluation {
    const hourlyBars = normalizeKlines(hourlyBarsRaw);
    const currentPrice = ticker?.lastPrice || hourlyBars[hourlyBars.length - 1]?.close || entry.lastPrice || entry.enteredPrice;
    const chg24 = ticker?.priceChangePercent ?? entry.change24h ?? 0;
    const vol24hM = ticker?.quoteVolumeM ?? entry.volume24hM ?? 0;

    // 1. 超期未企稳淘汰 (默认 36 小时)
    const expireMs = Math.max(1, rules.expireHours) * 3600_000;
    if (!entry.signalReady && now - entry.enteredAt > expireMs) {
        return {
            action: 'REMOVE_EXPIRED',
            updatedEntry: entry,
        };
    }

    const baseAnchor = entry.enteredPrice > 0 ? entry.enteredPrice : currentPrice;

    // 2. 极端破位 / 脱离观察带作废校验
    if (entry.zone === 'BOTTOM') {
        // 若入池后尚未形成拐点却发生恶性破位砸盘（跌破入池锚定价超过 bottomBreakoutInvalidatePct）
        if (!entry.signalReady && baseAnchor > 0 && currentPrice > 0) {
            const dropBelowAnchorPct = ((baseAnchor - currentPrice) / baseAnchor) * 100;
            if (dropBelowAnchorPct >= rules.bottomBreakoutInvalidatePct || chg24 <= -(rules.bottomMaxDrop24hPct * 1.8)) {
                return { action: 'REMOVE_INVALIDATED', updatedEntry: entry };
            }
        }
    } else if (entry.zone === 'TOP') {
        // 若入池后尚未滞涨确认却继续暴力拉飞脱离观察带
        if (!entry.signalReady && baseAnchor > 0 && currentPrice > 0) {
            const surgeAboveAnchorPct = ((currentPrice - baseAnchor) / baseAnchor) * 100;
            if (surgeAboveAnchorPct >= rules.topBreakoutInvalidatePct) {
                return { action: 'REMOVE_INVALIDATED', updatedEntry: entry };
            }
        }
    } else if (entry.zone === 'SIDEWAYS') {
        // 横盘箱体未放量确认却已大幅单边脱离
        if (!entry.signalReady && entry.boxHigh && entry.boxLow && currentPrice > 0) {
            const devUp = ((currentPrice - entry.boxHigh) / entry.boxHigh) * 100;
            const devDown = ((entry.boxLow - currentPrice) / entry.boxLow) * 100;
            if (devUp >= rules.sidewaysBreakoutInvalidPct || devDown >= rules.sidewaysBreakoutInvalidPct) {
                return { action: 'REMOVE_INVALIDATED', updatedEntry: entry };
            }
        }
    }

    // 3. 更新滚动极值与拐点信号
    let nextExtreme = entry.rollingExtremePrice || currentPrice;
    if (entry.zone === 'BOTTOM' && currentPrice > 0) {
        nextExtreme = nextExtreme > 0 ? Math.min(nextExtreme, currentPrice) : currentPrice;
    } else if (entry.zone === 'TOP' && currentPrice > 0) {
        nextExtreme = nextExtreme > 0 ? Math.max(nextExtreme, currentPrice) : currentPrice;
    }

    let signalReady = entry.signalReady;
    let signalDirection: FoldedSignalDirection = entry.signalDirection;
    let signalReason = entry.signalReason;
    let signalTriggeredAt = entry.signalTriggeredAt;
    let boxHigh = entry.boxHigh;
    let boxLow = entry.boxLow;

    if (hourlyBars.length >= 6) {
        const closes = hourlyBars.map((b) => b.close);
        const ema10Arr = calcEmaSeries(closes, 10);
        const lastEma10 = ema10Arr[ema10Arr.length - 1] || currentPrice;

        if (entry.zone === 'BOTTOM') {
            const minRecent = Math.min(...hourlyBars.slice(-4).map((b) => b.low), currentPrice);
            nextExtreme = nextExtreme > 0 ? Math.min(nextExtreme, minRecent) : minRecent;
            const res = detectBottomInflection(hourlyBars, currentPrice, nextExtreme, lastEma10);
            if (res.signalReady) {
                signalReady = true;
                signalDirection = res.signalDirection;
                signalReason = res.signalReason;
                signalTriggeredAt = signalTriggeredAt || now;
            }
        } else if (entry.zone === 'TOP') {
            const maxRecent = Math.max(...hourlyBars.slice(-4).map((b) => b.high), currentPrice);
            nextExtreme = nextExtreme > 0 ? Math.max(nextExtreme, maxRecent) : maxRecent;
            const res = detectTopInflection(hourlyBars, currentPrice, nextExtreme, lastEma10);
            if (res.signalReady) {
                signalReady = true;
                signalDirection = res.signalDirection;
                signalReason = res.signalReason;
                signalTriggeredAt = signalTriggeredAt || now;
            }
        } else if (entry.zone === 'SIDEWAYS') {
            const swWindow = hourlyBars.slice(-Math.max(12, rules.sidewaysLookbackBars));
            const prevWindow = swWindow.length > 2 ? swWindow.slice(0, -1) : swWindow;
            const computedHigh = boxHigh && boxHigh > 0 ? boxHigh : Math.max(...prevWindow.map((b) => b.high));
            const computedLow = boxLow && boxLow > 0 ? boxLow : Math.min(...prevWindow.map((b) => b.low));
            boxHigh = computedHigh;
            boxLow = computedLow;
            nextExtreme = (computedHigh + computedLow) / 2;

            const avgVol =
                prevWindow.reduce((s, b) => s + (b.volume || 0), 0) / Math.max(1, prevWindow.length);
            const curBar = swWindow[swWindow.length - 1];
            const volRatio = avgVol > 0 ? curBar.volume / avgVol : 1;

            if (currentPrice > computedHigh && volRatio >= rules.sidewaysBreakoutVolMult) {
                signalReady = true;
                signalDirection = 'LONG';
                signalReason = `箱体放量上破(${volRatio.toFixed(1)}x)`;
                signalTriggeredAt = signalTriggeredAt || now;
            } else if (currentPrice < computedLow && volRatio >= rules.sidewaysBreakoutVolMult) {
                signalReady = true;
                signalDirection = 'SHORT';
                signalReason = `箱体放量下破(${volRatio.toFixed(1)}x)`;
                signalTriggeredAt = signalTriggeredAt || now;
            }
        }
    } else if (currentPrice > 0 && baseAnchor > 0) {
        // 无 K 线时基于实时价的轻量化极值跟踪兜底（不强行产生假信号）
        if (entry.zone === 'BOTTOM' && entry.signalReady && currentPrice < nextExtreme * 0.98) {
            signalReady = false;
            signalDirection = null;
            signalReason = undefined;
        }
    }

    return {
        action: 'KEEP',
        updatedEntry: {
            ...entry,
            updatedAt: now,
            enteredPrice: baseAnchor,
            rollingExtremePrice: nextExtreme,
            boxHigh,
            boxLow,
            signalReady,
            signalDirection,
            signalReason,
            signalTriggeredAt,
            lastPrice: currentPrice,
            change24h: chg24,
            volume24hM: vol24hM,
        },
    };
}

export interface FoldedEntryWindowMetrics {
    symbol: string;
    currentPrice: number;
    volume24hM: number;
    volumeChangePct: number | null;
    lookbackWindow: FoldedLookbackWindow;
    windowHigh: number;
    windowLow: number;
    gainFromLowPct: number; // 最低点 -> 当前价格 涨幅 (%)
    changeFromHighPct: number; // 最高点 -> 当前价格 涨跌幅 (%)
    rangePct: number; // 阶段高低点振幅 (%)
    hasWindowKlines: boolean;
}

/**
 * 折叠区精简指标计算（去重：只管位置极值涨跌幅/振幅与流动性，不引入均线交叉或蓄势结构）
 */
export function computeFoldedEntryWindowMetrics(
    entry: FoldedZoneEntry,
    ticker: TickerSnapshotItem | undefined,
    dailyBarsRaw: any[] | null | undefined,
    lookbackWindow: FoldedLookbackWindow,
    livePriceOverride?: number
): FoldedEntryWindowMetrics {
    const dailyBars = normalizeKlines(dailyBarsRaw);
    const currentPrice =
        (livePriceOverride && Number.isFinite(livePriceOverride) && livePriceOverride > 0
            ? livePriceOverride
            : 0) ||
        ticker?.lastPrice ||
        dailyBars[dailyBars.length - 1]?.close ||
        entry.lastPrice ||
        entry.enteredPrice ||
        0;

    const volume24hM = ticker?.quoteVolumeM ?? entry.volume24hM ?? 0;

    // 24H 成交额/量能变化 (%)：对比当前 24H 成交额与近 7 个已收盘日K的日均成交额
    let volumeChangePct: number | null = null;
    if (volume24hM > 0 && dailyBars.length >= 2) {
        const completedPrev = dailyBars.slice(0, -1).slice(-7);
        const validVols = completedPrev
            .map((b) => (b.quoteVolume > 0 ? b.quoteVolume / 1_000_000 : 0))
            .filter((v) => v > 0);
        if (validVols.length > 0) {
            const avgPrevM = validVols.reduce((s, v) => s + v, 0) / validVols.length;
            if (avgPrevM > 0) {
                volumeChangePct = ((volume24hM - avgPrevM) / avgPrevM) * 100;
            }
        }
    }

    let windowHigh = currentPrice;
    let windowLow = currentPrice;
    let hasWindowKlines = false;

    if (lookbackWindow === '24H') {
        const hi = ticker?.highPrice || 0;
        const lo = ticker?.lowPrice || 0;
        if (hi > 0 && lo > 0) {
            windowHigh = Math.max(hi, currentPrice);
            windowLow = currentPrice > 0 ? Math.min(lo, currentPrice) : lo;
            hasWindowKlines = true;
        } else if (dailyBars.length > 0) {
            const lastBar = dailyBars[dailyBars.length - 1];
            windowHigh = Math.max(lastBar.high, currentPrice);
            windowLow = currentPrice > 0 ? Math.min(lastBar.low, currentPrice) : lastBar.low;
            hasWindowKlines = true;
        }
    } else {
        const days = lookbackWindow === '7D' ? 7 : 30;
        const slice = dailyBars.slice(-days);
        if (slice.length >= 2) {
            windowHigh = Math.max(
                ...slice.map((b) => b.high),
                ticker?.highPrice || 0,
                currentPrice
            );
            const loTicker = ticker?.lowPrice && ticker.lowPrice > 0 ? ticker.lowPrice : Infinity;
            const loCur = currentPrice > 0 ? currentPrice : Infinity;
            windowLow = Math.min(...slice.map((b) => b.low), loTicker, loCur);
            hasWindowKlines = true;
        } else {
            const hi = ticker?.highPrice || 0;
            const lo = ticker?.lowPrice || 0;
            if (hi > 0 && lo > 0) {
                windowHigh = Math.max(hi, currentPrice);
                windowLow = currentPrice > 0 ? Math.min(lo, currentPrice) : lo;
            }
        }
    }

    const safeFinite = (v: number) => (Number.isFinite(v) ? v : 0);
    const gainFromLowPct = safeFinite(
        windowLow > 0 && currentPrice > 0 ? ((currentPrice - windowLow) / windowLow) * 100 : 0
    );
    const changeFromHighPct = safeFinite(
        windowHigh > 0 && currentPrice > 0 ? ((currentPrice - windowHigh) / windowHigh) * 100 : 0
    );
    const rangePct = safeFinite(
        windowLow > 0 && windowHigh >= windowLow ? ((windowHigh - windowLow) / windowLow) * 100 : 0
    );

    return {
        symbol: entry.symbol,
        currentPrice,
        volume24hM,
        volumeChangePct,
        lookbackWindow,
        windowHigh,
        windowLow,
        gainFromLowPct,
        changeFromHighPct,
        rangePct,
        hasWindowKlines,
    };
}

/**
 * 折叠区多条件精简筛选（只管位置与流动性，严禁掺入均线交叉/蓄势结构条件）
 */
export function matchesFoldedZoneFilter(
    zone: FoldedZoneType,
    metrics: FoldedEntryWindowMetrics,
    filter: FoldedZoneFilterConfig
): boolean {
    // 1. 流动性底线：24H 成交额 (0 表示不限)
    const minVol = Number(filter.minVolume24hM) || 0;
    if (minVol > 0 && metrics.volume24hM < minVol) {
        return false;
    }

    // 2. 可选：24H 成交额/量能变化门槛 (%)
    if (
        filter.minVolumeChangePct !== null &&
        filter.minVolumeChangePct !== undefined &&
        Number.isFinite(filter.minVolumeChangePct)
    ) {
        if (metrics.volumeChangePct === null || metrics.volumeChangePct < filter.minVolumeChangePct) {
            return false;
        }
    }

    // 3. 阶段位置涨跌幅 / 振幅区间
    if (zone === 'BOTTOM') {
        const a = Number(filter.bottomGainMinPct);
        const b = Number(filter.bottomGainMaxPct);
        const minG = Number.isFinite(a) ? a : 0;
        const maxG = Number.isFinite(b) ? b : 100;
        const lo = Math.min(minG, maxG);
        const hi = Math.max(minG, maxG);
        return metrics.gainFromLowPct >= lo && metrics.gainFromLowPct <= hi;
    }

    if (zone === 'TOP') {
        const a = Number(filter.topChangeMinPct);
        const b = Number(filter.topChangeMaxPct);
        const minC = Number.isFinite(a) ? a : -50;
        const maxC = Number.isFinite(b) ? b : 0;
        const lo = Math.min(minC, maxC);
        const hi = Math.max(minC, maxC);
        return metrics.changeFromHighPct >= lo && metrics.changeFromHighPct <= hi;
    }

    // SIDEWAYS: 阶段高低点振幅上限
    const maxR = Number(filter.sidewaysMaxRangePct);
    const limitR = Number.isFinite(maxR) && maxR >= 0 ? maxR : 10;
    return metrics.rangePct <= limitR;
}

export function formatFoldedExtremeBadge(
    zone: FoldedZoneType,
    metrics: FoldedEntryWindowMetrics
): { text: string; title: string; toneClass: string } {
    const win = metrics.lookbackWindow;
    if (zone === 'BOTTOM') {
        const val = metrics.gainFromLowPct;
        return {
            text: `${win}低+${val.toFixed(1)}%`,
            title: `${win} 最低点到当前涨幅 +${val.toFixed(2)}%`,
            toneClass: 'text-emerald-300 bg-emerald-950/45 border-emerald-500/35',
        };
    }
    if (zone === 'TOP') {
        const val = metrics.changeFromHighPct;
        return {
            text: `${win}高${val >= 0 ? '+' : ''}${val.toFixed(1)}%`,
            title: `${win} 最高点到当前涨跌幅 ${val >= 0 ? '+' : ''}${val.toFixed(2)}%`,
            toneClass: 'text-rose-300 bg-rose-950/45 border-rose-500/35',
        };
    }
    const val = metrics.rangePct;
    return {
        text: `${win}振${val.toFixed(1)}%`,
        title: `${win} 阶段高低点振幅 ${val.toFixed(2)}%`,
        toneClass: 'text-amber-300 bg-amber-950/45 border-amber-500/35',
    };
}
