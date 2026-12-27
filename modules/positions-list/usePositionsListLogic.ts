import { useMemo, useRef } from 'react';
import { Position, PositionSide } from '../../types';
import { normalizeSymbol } from '../../services/symbolUtils';

export function usePositionsListLogic(
    rawPositions: Position[], 
    realPrices: Record<string, number>, 
    sortKey: 'PNL_PCT' | 'AMOUNT' | 'PNL_AMOUNT',
    sortMode: 'DESC' | 'ASC', 
    settings: any,
    isHoverLocked: boolean = false
) {
    const positions = useMemo(() => {
        const list = Array.isArray(rawPositions) ? rawPositions : [];
        return list.filter(p => p && (p.amount || 0) > 0.0001 && !p.isAmputatedToZero && !p.isBeingClosed);
    }, [rawPositions]);

    const lockedPositionsOrderRef = useRef<Position[]>([]);
    const prevSortKeyRef = useRef(sortKey);
    const prevSortModeRef = useRef(sortMode);

    const sortedPositions = useMemo(() => {
        const sortKeyChanged = prevSortKeyRef.current !== sortKey;
        const sortModeChanged = prevSortModeRef.current !== sortMode;

        if (sortKeyChanged || sortModeChanged) {
            prevSortKeyRef.current = sortKey;
            prevSortModeRef.current = sortMode;
            lockedPositionsOrderRef.current = [];
        }

        // If hover is locked and we already have a locked order of positions, maintain the previous order
        // while allowing their data (PnL, markPrice, status) to update seamlessly without changing rows
        if (isHoverLocked && Array.isArray(lockedPositionsOrderRef.current) && lockedPositionsOrderRef.current.length > 0) {
            const posMap = new Map<string, Position>();
            positions.forEach(p => {
                const key = `${p.entryId || ''}_${p.symbol}_${p.side}`;
                posMap.set(key, p);
            });

            const preservedList: Position[] = [];
            const seenKeys = new Set<string>();

            // 1. First keep all positions in their exact frozen row order
            lockedPositionsOrderRef.current.forEach(oldP => {
                const key = `${oldP.entryId || ''}_${oldP.symbol}_${oldP.side}`;
                const updatedP = posMap.get(key);
                if (updatedP && (updatedP.amount || 0) > 0.0001 && !updatedP.isAmputatedToZero && !updatedP.isBeingClosed) {
                    preservedList.push(updatedP);
                    seenKeys.add(key);
                }
            });

            // 2. Append any newly opened positions at the bottom so they don't shift existing rows
            positions.forEach(p => {
                const key = `${p.entryId || ''}_${p.symbol}_${p.side}`;
                if (!seenKeys.has(key) && (p.amount || 0) > 0.0001 && !p.isAmputatedToZero && !p.isBeingClosed) {
                    preservedList.push(p);
                }
            });

            return preservedList;
        }

        const getLivePnLPercent = (p: Position) => {
            return p.unrealizedPnLPercentage || 0;
        };

        const getLivePnLAmount = (p: Position) => {
            return p.unrealizedPnL || 0;
        };

        const getPositionValue = (p: Position) => {
            // Position value/size: amount * entryPrice.
            return Math.abs(p.amount * p.entryPrice);
        };

        // Group positions by symbol to find hedged pairs and calculate group stats
        const symbolStats: Record<string, { 
            isHedged: boolean, 
            hasLong: boolean,
            hasShort: boolean,
            hedgeTier: 0 | 1 | 2,
            maxPnlPercent: number,
            maxPositionValue: number,
            maxPnlAmount: number
        }> = {};
        
        positions.forEach(p => {
            const sym = normalizeSymbol(p.symbol);
            if (!symbolStats[sym]) {
                symbolStats[sym] = { 
                    isHedged: false, 
                    hasLong: false,
                    hasShort: false,
                    hedgeTier: 0,
                    maxPnlPercent: -Infinity,
                    maxPositionValue: -Infinity,
                    maxPnlAmount: -Infinity
                };
            }
            if (p.side === PositionSide.LONG) {
                symbolStats[sym].hasLong = true;
            } else if (p.side === PositionSide.SHORT) {
                symbolStats[sym].hasShort = true;
            }
            if (p.isHedged || p.mainPositionId || p.entryId?.startsWith('HEDGE_')) {
                symbolStats[sym].isHedged = true;
            }
            
            const pnlPct = getLivePnLPercent(p);
            if (pnlPct > symbolStats[sym].maxPnlPercent) {
                symbolStats[sym].maxPnlPercent = pnlPct;
            }

            const posVal = getPositionValue(p);
            if (posVal > symbolStats[sym].maxPositionValue) {
                symbolStats[sym].maxPositionValue = posVal;
            }

            const pnlAmt = getLivePnLAmount(p);
            if (pnlAmt > symbolStats[sym].maxPnlAmount) {
                symbolStats[sym].maxPnlAmount = pnlAmt;
            }
        });

        // 3-tier priority per symbol:
        // 2 = 双向防爆对冲持仓（多单与空单同时存在）-> 最上面
        // 1 = 已启动防爆对冲但单边已100%平仓出局（仅剩单边对冲仓位或原仓位·对冲已出局）-> 中间
        // 0 = 普通未启动防爆对冲的常规持仓 -> 最下面
        Object.values(symbolStats).forEach(stats => {
            if (stats.hasLong && stats.hasShort) {
                stats.hedgeTier = 2;
            } else if (stats.isHedged) {
                stats.hedgeTier = 1;
            } else {
                stats.hedgeTier = 0;
            }
        });

        // Sort logic
        const sorted = [...positions].sort((a, b) => {
            const symA = normalizeSymbol(a.symbol);
            const symB = normalizeSymbol(b.symbol);
            const statsA = symbolStats[symA] || { isHedged: false, hasLong: false, hasShort: false, hedgeTier: 0 as const, maxPnlPercent: 0, maxPositionValue: 0, maxPnlAmount: 0 };
            const statsB = symbolStats[symB] || { isHedged: false, hasLong: false, hasShort: false, hedgeTier: 0 as const, maxPnlPercent: 0, maxPositionValue: 0, maxPnlAmount: 0 };

            // 1. 三级对冲优先级排序：双向持仓 (2) > 单边已出局防爆对冲 (1) > 普通未启动防爆对冲仓位 (0)
            if (statsA.hedgeTier !== statsB.hedgeTier) {
                return statsB.hedgeTier - statsA.hedgeTier;
            }

            // 2. 同优先级内，不同币种按当前选中的排序维度排列，且保持同币种成对聚拢
            if (symA !== symB) {
                let diff = 0;
                if (sortKey === 'PNL_PCT') {
                    diff = sortMode === 'DESC'
                        ? statsB.maxPnlPercent - statsA.maxPnlPercent
                        : statsA.maxPnlPercent - statsB.maxPnlPercent;
                } else if (sortKey === 'AMOUNT') {
                    diff = sortMode === 'DESC'
                        ? statsB.maxPositionValue - statsA.maxPositionValue
                        : statsA.maxPositionValue - statsB.maxPositionValue;
                } else if (sortKey === 'PNL_AMOUNT') {
                    diff = sortMode === 'DESC'
                        ? statsB.maxPnlAmount - statsA.maxPnlAmount
                        : statsA.maxPnlAmount - statsB.maxPnlAmount;
                }
                if (diff !== 0) return diff;
                return symA.localeCompare(symB);
            }

            // 3. If same symbol (e.g. main and hedge), sort within the symbol
            if (sortKey === 'PNL_PCT') {
                const pnlA = getLivePnLPercent(a);
                const pnlB = getLivePnLPercent(b);
                return pnlB - pnlA; // Within same symbol, highest PnL % first
            } else if (sortKey === 'AMOUNT') {
                const valA = getPositionValue(a);
                const valB = getPositionValue(b);
                return valB - valA; // Within same symbol, highest position size first
            } else if (sortKey === 'PNL_AMOUNT') {
                const amtA = getLivePnLAmount(a);
                const amtB = getLivePnLAmount(b);
                return amtB - amtA; // Within same symbol, highest PnL amount first
            }

            return 0;
        });

        // Update locked positions reference with the latest calculated sorted order
        lockedPositionsOrderRef.current = sorted;
        return sorted;
    }, [positions, sortKey, sortMode, realPrices, isHoverLocked]);

    const longCount = positions.filter(p => p.side === PositionSide.LONG).length;
    const shortCount = positions.filter(p => p.side === PositionSide.SHORT).length;
    const hedgePairsCount = positions.filter(p => p.isHedged && !p.mainPositionId).length;

    const activeStrategies = [];
    if (settings?.stopLoss) {
        if (settings.stopLoss.hedgeProfitClear) activeStrategies.push("对冲盈利解套");
        if (settings.stopLoss.callbackProfitClear) activeStrategies.push("回调盈利清仓");
        if (settings.stopLoss.amputationEnabled) activeStrategies.push("断臂求生");
    }

    return {
        sortedPositions,
        longCount,
        shortCount,
        hedgePairsCount,
        activeStrategies
    };
}
