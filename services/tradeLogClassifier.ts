import { Position, PositionSide, TradeLog, TradeLogRole } from '../types';
import { normalizeSymbol } from './symbolUtils';
import { HedgeLegDisplayResult, resolveHedgeLegRemainingDisplay } from './hedgeRemainingDisplay';

export interface CycleSummaryStats {
    grossProfit: number;
    totalLoss: number;
    realizedNet: number;
    unrealizedPnL: number;
    netProfit: number;
    hasHedgeInCycle: boolean;
    isActiveCycle: boolean;
}

export interface ClassifiedTradeLog {
    role: TradeLogRole;
    isHedgeSide: boolean;
    isCut: boolean;
    isRefill: boolean;
    isDca: boolean;
    isHedgeCycle: boolean;
    isCycleActive: boolean;
    isCycleSettled: boolean;
    /**
     * 严格遵循双状态准则：
     * - 普通周期：仅开仓主记录在持仓活跃期间可为 true，平仓后立即收敛为 false
     * - 防爆对冲周期：仅「原主仓开仓」与「初次防爆对冲开仓」两条锚点记录在各自腿仍有持仓期间可为 true；若其中一侧已完全出局（0 持仓）而另一侧仍在运行，则已出局侧收敛为 false（显示「正在对冲中」），仍有非零残值持仓侧仍保持 true（显示「运行中」）
     * - 过程砍仓/减仓/补仓/加仓及最终平仓记录：恒为 false
     */
    canShowRunning: boolean;
    matchedLivePosition?: Position;
    hedgeRemainingDisplay?: HedgeLegDisplayResult;
    actionLabel: string;
    actionBadgeClass: string;
    statusText: string;
    statusBadgeClass: string;
    cycleStats: CycleSummaryStats;
}

export interface LifecycleEntry {
    id: string;
    symbol: string;
    direction: PositionSide;
    timeframe?: string;
    entryTimestamp: number;
    exitTimestamp?: number;
    isActiveCycle: boolean;
    hasHedgeInCycle: boolean;
    isAiClose: boolean;
    entryPrice: number;
    exitPrice: number;
    costUsdt: number;
    closeTurnoverUsdt: number;
    grossProfit: number;
    totalLoss: number;
    netProfit: number;
    unrealizedPnL: number;
    roePercent: number;
    cutCount: number;
    refillCount: number;
    hedgeCount: number;
    collapsedPhantomCount: number;
    actionLabel: string;
    actionBadgeClass: string;
    reasonSummary: string;
    representativeLog: TradeLog;
    cycleLogs: TradeLog[];
}

export const isRefillLogEntry = (l: TradeLog): boolean =>
    l.log_role === 'PROCESS_REFILL' ||
    Boolean(
        l.entry_id?.includes('_refill_') ||
        l.entry_id?.includes('_heal_refill_') ||
        l.entry_id?.includes('_dca_') ||
        l.exit_reason?.includes('补仓') ||
        l.exit_reason?.includes('加仓')
    );

export const isCutLogEntry = (l: TradeLog): boolean => {
    if (l.log_role === 'PROCESS_CUT') return true;
    if (isRefillLogEntry(l)) return false;
    if (l.entry_id?.includes('_cut_')) return true;
    if (l.status === 'CLOSED') {
        const reason = l.exit_reason || '';
        if (reason.includes('砍仓') || reason.includes('减仓') || reason.includes('部分平仓')) {
            return !reason.includes('全平') && !reason.includes('成对清仓');
        }
        if (reason.includes('断臂') && !reason.includes('清仓') && !reason.includes('全平') && !reason.includes('解套')) {
            return true;
        }
        if (
            Array.isArray(l.events) &&
            l.events.some(e => e.action?.includes('部分减仓')) &&
            !reason.includes('全平') &&
            !reason.includes('成对清仓')
        ) {
            return true;
        }
    }
    return false;
};

export const isHedgeLogEntry = (l: TradeLog): boolean => {
    if (l.log_role === 'HEDGE_OPEN' || l.log_role === 'HEDGE_CLOSE') return true;
    if (l.log_role === 'MAIN_OPEN' || l.log_role === 'MAIN_CLOSE') return false;
    const firstAction = l.events?.[0]?.action || '';
    const reason = l.exit_reason || '';
    return Boolean(
        (
            l.is_hedge === true ||
            !!l.main_entry_id ||
            l.entry_id?.startsWith('HEDGE_') ||
            (firstAction.includes('防爆对冲') && !firstAction.includes('原仓位')) ||
            (reason.startsWith('防爆对冲') && !reason.includes('原仓位'))
        ) &&
        !(
            reason.includes('原仓位') ||
            firstAction.includes('原仓位') ||
            firstAction.includes('实盘开仓') ||
            firstAction.includes('主仓开仓')
        )
    );
};

const findClosingEvent = (log: TradeLog) => {
    if (!Array.isArray(log.events) || log.events.length === 0) return undefined;
    for (let i = log.events.length - 1; i >= 0; i--) {
        const ev = log.events[i];
        const act = ev?.action || '';
        if (act.includes('平仓') || act.includes('减仓') || act.includes('砍仓') || act.includes('清仓') || act.includes('结算')) {
            return ev;
        }
    }
    return log.events[log.events.length - 1];
};

const getExplicitClosedQty = (log: TradeLog): number => {
    if (log.current_amount !== undefined && log.current_amount !== null && log.current_amount > 0) {
        return log.current_amount;
    }
    const ev = findClosingEvent(log);
    if (ev && ev.amount > 0) {
        return ev.amount;
    }
    return 0;
};

export const getClosedLogQty = (log: TradeLog): number => {
    const explicit = getExplicitClosedQty(log);
    if (explicit > 0) return explicit;
    if (log.status === 'CLOSED' && (log.cost_usdt || 0) > 0 && (log.entry_price || 0) > 0) {
        return log.cost_usdt / log.entry_price;
    }
    return 0;
};

export const getEffectiveSliceCostUsdt = (log: TradeLog): number => {
    if (log.status === 'CLOSED') {
        const explicitQty = getExplicitClosedQty(log);
        if (explicitQty > 0 && (log.entry_price || 0) > 0) {
            const sliceCost = explicitQty * log.entry_price;
            const isPartialSlice =
                isCutLogEntry(log) ||
                Boolean(log.parent_entry_id) ||
                Boolean(log.exit_reason?.includes('减仓')) ||
                Boolean(log.exit_reason?.includes('部分平仓'));
            if (isPartialSlice || !log.cost_usdt || log.cost_usdt <= 0 || Math.abs(log.cost_usdt - sliceCost) / sliceCost > 0.1) {
                return sliceCost;
            }
        }
    }
    return log.cost_usdt || 0;
};

export const getCloseTurnoverUsdt = (log: TradeLog): number => {
    if (log.status !== 'CLOSED') return 0;
    const closedQty = getClosedLogQty(log);
    const closeEv = findClosingEvent(log);
    const exitPrice = (log.exit_price && log.exit_price > 0)
        ? log.exit_price
        : ((closeEv && closeEv.price > 0) ? closeEv.price : 0);
    if (closedQty > 0 && exitPrice > 0) {
        return closedQty * exitPrice;
    }
    return getEffectiveSliceCostUsdt(log);
};

export const getAccurateLogPnL = (log: TradeLog): number => {
    const rawRealizedPnL = log.profit_usdt || 0;
    const realizedPnLPct = log.profit_percent || 0;
    const effectiveCost = getEffectiveSliceCostUsdt(log);
    if (effectiveCost > 0 && log.entry_price && log.exit_price && log.entry_price > 0) {
        const isLongSide = log.direction === PositionSide.LONG || String(log.direction) === 'LONG';
        const pricePct = isLongSide
            ? ((log.exit_price - log.entry_price) / log.entry_price) * 100
            : ((log.entry_price - log.exit_price) / log.entry_price) * 100;
        const expectedPnl = effectiveCost * (pricePct / 100);
        if (Math.abs(expectedPnl - rawRealizedPnL) > 0.3) {
            return expectedPnl;
        }
    } else if (
        effectiveCost > 0 &&
        realizedPnLPct !== undefined &&
        isFinite(realizedPnLPct) &&
        Math.abs(realizedPnLPct) > 0 &&
        (!log.cost_usdt || Math.abs(effectiveCost - log.cost_usdt) / effectiveCost <= 0.1)
    ) {
        const expectedPnl = effectiveCost * (realizedPnLPct / 100);
        if (Math.abs(expectedPnl - rawRealizedPnL) > 0.3) {
            return expectedPnl;
        }
    }
    return rawRealizedPnL;
};

export const getAccurateLogPnLPct = (log: TradeLog): number => {
    const effectiveCost = getEffectiveSliceCostUsdt(log);
    const accuratePnl = getAccurateLogPnL(log);
    if (effectiveCost > 0 && (accuratePnl !== 0 || (log.profit_usdt || 0) === 0)) {
        return (accuratePnl / effectiveCost) * 100;
    }
    return log.profit_percent || 0;
};

const getCycleSortRank = (log: TradeLog, role: TradeLogRole): { stageOrder: number; eventTime: number } => {
    const isClosed = log.status === 'CLOSED';
    const eventTime = isClosed
        ? (log.exit_timestamp || log.entry_timestamp || 0)
        : (log.entry_timestamp || log.exit_timestamp || 0);

    switch (role) {
        case 'MAIN_OPEN':
            return { stageOrder: 0, eventTime };
        case 'HEDGE_OPEN':
            return { stageOrder: 1, eventTime };
        case 'PROCESS_CUT':
        case 'PROCESS_REFILL':
            return { stageOrder: 2, eventTime };
        case 'MAIN_CLOSE':
            return { stageOrder: 3, eventTime };
        case 'HEDGE_CLOSE':
            return { stageOrder: 4, eventTime };
        default:
            return { stageOrder: 2, eventTime };
    }
};

export function classifyAndBuildLifecycles(
    tradeLogs: TradeLog[],
    positions: Position[],
    everHedgedIds: Set<string>,
    collapsedCountByLogId: Map<string, number>
): {
    lifecycleEntries: LifecycleEntry[];
    classificationByLog: WeakMap<TradeLog, ClassifiedTradeLog>;
    classificationByEntryId: Map<string, ClassifiedTradeLog>;
} {
    const classificationByLog = new WeakMap<TradeLog, ClassifiedTradeLog>();
    const classificationByEntryId = new Map<string, ClassifiedTradeLog>();

    if (tradeLogs.length === 0) {
        return { lifecycleEntries: [], classificationByLog, classificationByEntryId };
    }

    // 保留所有非零实盘/模拟持仓（含 0.1 U 等小额残值持仓，严格以 amount > 0 为准，不再按 0.0001 误过滤）
    const activeInputPositions = (positions || []).filter(
        p => p && (p.amount || 0) > 0 && !p.isAmputatedToZero && !p.isBeingClosed
    );

    // 同一 entry_id 若出现多条（如 OPEN 与 CLOSED 历史残留共存），用数组索引节点建图确保一条不漏
    const nodes = tradeLogs.map((log, index) => ({ idx: index, log }));
    const nodeIndicesByEntryId = new Map<string, number[]>();
    const nodeIndicesByOrderId = new Map<string, number[]>();

    nodes.forEach(({ idx, log }) => {
        if (log.entry_id) {
            const list = nodeIndicesByEntryId.get(log.entry_id) || [];
            list.push(idx);
            nodeIndicesByEntryId.set(log.entry_id, list);
        }
        if (log.binance_order_id && log.binance_order_id.trim() !== '') {
            const oKey = `${normalizeSymbol(log.symbol)}_${log.binance_order_id.trim()}`;
            const list = nodeIndicesByOrderId.get(oKey) || [];
            list.push(idx);
            nodeIndicesByOrderId.set(oKey, list);
        }
    });

    const adj = new Map<number, Set<number>>();
    const addEdge = (a: number, b: number) => {
        if (a === b) return;
        if (!adj.has(a)) adj.set(a, new Set());
        if (!adj.has(b)) adj.set(b, new Set());
        adj.get(a)!.add(b);
        adj.get(b)!.add(a);
    };

    const connectByEntryIdRef = (fromIdx: number, targetId?: string) => {
        if (!targetId) return;
        const targets = nodeIndicesByEntryId.get(targetId);
        if (targets) {
            targets.forEach(tIdx => addEdge(fromIdx, tIdx));
        }
        // 兼容手动开仓 entry_id 为纯 orderId 而子流水 parent_entry_id 为 real_SYM_SIDE_orderId 的情况
        const parts = targetId.split('_');
        const maybeOrderId = parts[parts.length - 1];
        if (maybeOrderId && /^\d+$/.test(maybeOrderId)) {
            const sym = normalizeSymbol(nodes[fromIdx].log.symbol);
            const orderMatches = nodeIndicesByOrderId.get(`${sym}_${maybeOrderId}`);
            if (orderMatches) {
                orderMatches.forEach(tIdx => addEdge(fromIdx, tIdx));
            }
        }
    };

    const openTimeAnchor = new Map<string, number>();
    const corrAnchor = new Map<string, number>();

    nodes.forEach(({ idx, log }) => {
        if (log.entry_id) connectByEntryIdRef(idx, log.entry_id);
        if (log.parent_entry_id) connectByEntryIdRef(idx, log.parent_entry_id);
        if (log.main_entry_id) connectByEntryIdRef(idx, log.main_entry_id);

        const normSym = normalizeSymbol(log.symbol);
        if (typeof log.correlationId === 'number' && log.correlationId > 0) {
            const cKey = `${normSym}_${log.correlationId}`;
            const existing = corrAnchor.get(cKey);
            if (existing !== undefined) addEdge(idx, existing);
            else corrAnchor.set(cKey, idx);
        }

        if ((log.entry_timestamp || 0) > 0) {
            const tKey = `${normSym}_${log.direction}_${log.entry_timestamp}`;
            const existing = openTimeAnchor.get(tKey);
            if (existing !== undefined) addEdge(idx, existing);
            else openTimeAnchor.set(tKey, idx);
        }
    });

    // 通过当前活跃持仓补全主-对冲双向关联
    activeInputPositions.forEach(pos => {
        if (!pos.mainPositionId) return;
        const pSym = normalizeSymbol(pos.symbol);
        const hedgeIdx = nodes.find(({ log }) =>
            log.entry_id === pos.entryId ||
            (normalizeSymbol(log.symbol) === pSym && log.direction === pos.side && log.status === 'OPEN')
        )?.idx;
        const mainIdx = nodes.find(({ log }) =>
            log.entry_id === pos.mainPositionId ||
            (normalizeSymbol(log.symbol) === pSym && log.direction !== pos.side && log.status === 'OPEN')
        )?.idx;
        if (hedgeIdx !== undefined && mainIdx !== undefined) {
            addEdge(hedgeIdx, mainIdx);
        }
    });

    const visited = new Set<number>();
    const components: TradeLog[][] = [];

    nodes.forEach(({ idx }) => {
        if (visited.has(idx)) return;
        const queue = [idx];
        visited.add(idx);
        const comp: TradeLog[] = [];
        while (queue.length > 0) {
            const cur = queue.shift()!;
            comp.push(nodes[cur].log);
            const neighbors = adj.get(cur);
            if (neighbors) {
                neighbors.forEach(nIdx => {
                    if (!visited.has(nIdx)) {
                        visited.add(nIdx);
                        queue.push(nIdx);
                    }
                });
            }
        }
        if (comp.length > 0) components.push(comp);
    });

    const compInfos = components.map((comp, compIdx) => {
        const chronoLogs = [...comp].sort((a, b) => (a.entry_timestamp || a.exit_timestamp || 0) - (b.entry_timestamp || b.exit_timestamp || 0));
        const mainOpenLog =
            chronoLogs.find(l => l.status === 'OPEN' && !isHedgeLogEntry(l) && !isCutLogEntry(l) && !isRefillLogEntry(l)) ||
            chronoLogs.find(l => !isHedgeLogEntry(l) && !isCutLogEntry(l) && !isRefillLogEntry(l)) ||
            chronoLogs[0];
        const normSym = normalizeSymbol(mainOpenLog.symbol);
        const cycleEntryIds = new Set(chronoLogs.map(l => l.entry_id));
        const closedLogs = chronoLogs.filter(l => l.status === 'CLOSED');
        const openLegs = chronoLogs.filter(l => l.status === 'OPEN' && !isRefillLogEntry(l) && !isCutLogEntry(l));

        const fullClosedLogs = closedLogs.filter(cl => {
            if (isCutLogEntry(cl) || isRefillLogEntry(cl)) return false;
            // 若同腿 OPEN 记录在砍仓后明确仍保留非零 current_amount，且该笔 CLOSED 成交量明显小于初始开仓量且未标明全平/清仓，则视作减仓残余过程单
            if (cl.parent_entry_id && !cl.exit_reason?.includes('全平') && !cl.exit_reason?.includes('清仓')) {
                const parentOpen = openLegs.find(ol => ol.entry_id === cl.parent_entry_id || (ol.direction === cl.direction && (ol.current_amount || 0) > 0));
                const initAmt = parentOpen?.events?.[0]?.amount || 0;
                if (parentOpen && (parentOpen.current_amount || 0) > 0 && initAmt > 0 && (cl.current_amount || 0) > 0 && (cl.current_amount || 0) < initAmt * 0.99) {
                    return false;
                }
            }
            return true;
        });

        const fullClosedEntryRefs = new Set<string>();
        fullClosedLogs.forEach(cl => {
            if (cl.entry_id) fullClosedEntryRefs.add(cl.entry_id);
            if (cl.parent_entry_id) fullClosedEntryRefs.add(cl.parent_entry_id);
        });
        const isLogLegAlreadyClosed = (l: TradeLog) =>
            Boolean(l.cycle_sealed) ||
            fullClosedEntryRefs.has(l.entry_id) ||
            fullClosedLogs.some(cl =>
                cl.direction === l.direction &&
                (cl.exit_timestamp || 0) >= (l.entry_timestamp || 0) &&
                (!l.parent_entry_id || cl.parent_entry_id === l.parent_entry_id)
            );

        return {
            compIdx,
            chronoLogs,
            mainOpenLog,
            normSym,
            cycleEntryIds,
            closedLogs,
            openLegs,
            isLogLegAlreadyClosed
        };
    });

    // 全局精确归属每个实盘/模拟活跃持仓到唯一生命周期组件，防止币安 updateTime 漂移导致残值持仓失联或跨周期错配
    const claimedPosIds = new Set<string>();
    const activePositionsByComp = new Map<number, Position[]>();
    const attachPosToComp = (compIdx: number, pos: Position) => {
        if (claimedPosIds.has(pos.entryId)) return;
        claimedPosIds.add(pos.entryId);
        const list = activePositionsByComp.get(compIdx) || [];
        list.push(pos);
        activePositionsByComp.set(compIdx, list);
    };

    // Pass 1: 精确 entryId / orderId / mainPositionId 绑定
    activeInputPositions.forEach(pos => {
        for (const info of compInfos) {
            const exactOpen = info.openLegs.some(l =>
                l.entry_id === pos.entryId ||
                (l.binance_order_id && pos.entryId?.endsWith(`_${l.binance_order_id}`))
            );
            const exactMainChild = Boolean(pos.mainPositionId && info.cycleEntryIds.has(pos.mainPositionId));
            if (exactOpen || exactMainChild) {
                attachPosToComp(info.compIdx, pos);
                break;
            }
        }
    });

    // Pass 2: 15 秒窗口精确开仓时间匹配（仅限未全平腿）
    activeInputPositions.forEach(pos => {
        if (claimedPosIds.has(pos.entryId)) return;
        const pSym = normalizeSymbol(pos.symbol);
        for (const info of compInfos) {
            if (info.normSym !== pSym) continue;
            const matchByTime = info.openLegs.some(l =>
                l.direction === pos.side &&
                !info.isLogLegAlreadyClosed(l) &&
                Math.abs((pos.entryTime || 0) - (l.entry_timestamp || 0)) < 15000
            );
            if (matchByTime) {
                attachPosToComp(info.compIdx, pos);
                break;
            }
        }
    });

    // Pass 3: 兜底匹配币安同步 updateTime 漂移后的残余活跃持仓（例如砍仓后剩 0.0400 / 0.1 U，updateTime 变为砍仓时间而不再处于开仓 15 秒内），匹配最新未全平未封存的同币同向周期
    activeInputPositions.forEach(pos => {
        if (claimedPosIds.has(pos.entryId)) return;
        const pSym = normalizeSymbol(pos.symbol);
        const candidates: Array<{ compIdx: number; entryTs: number }> = [];
        compInfos.forEach(info => {
            if (info.normSym !== pSym) return;
            const openLeg = info.openLegs.find(l =>
                l.direction === pos.side &&
                !info.isLogLegAlreadyClosed(l) &&
                (l.entry_timestamp || 0) <= ((pos.entryTime || Date.now()) + 60000)
            );
            if (openLeg) {
                candidates.push({ compIdx: info.compIdx, entryTs: openLeg.entry_timestamp || 0 });
            }
        });
        if (candidates.length > 0) {
            candidates.sort((a, b) => b.entryTs - a.entryTs);
            attachPosToComp(candidates[0].compIdx, pos);
        }
    });

    const lifecycleEntries: LifecycleEntry[] = compInfos.map(info => {
        const { compIdx, chronoLogs, mainOpenLog, closedLogs } = info;
        const activeLivePositions = activePositionsByComp.get(compIdx) || [];

        const isActiveCycle = activeLivePositions.length > 0;
        const hedgeLogs = chronoLogs.filter(isHedgeLogEntry);
        const cutLogs = chronoLogs.filter(isCutLogEntry);
        const refillLogs = chronoLogs.filter(isRefillLogEntry);
        const hasHedgeExitReason = (l: TradeLog): boolean => {
            const reason = l.exit_reason || '';
            if (!reason) return false;
            if (
                l.status === 'OPEN' &&
                !isHedgeLogEntry(l) &&
                (
                    reason.startsWith('阶梯防爆7节点全平重建') ||
                    reason === '解套复开' ||
                    reason.startsWith('平仓后自动复开')
                )
            ) {
                return false;
            }
            return reason.includes('对冲') || reason.includes('解套') || reason.includes('断臂');
        };
        const hasHedgeInCycle =
            hedgeLogs.length > 0 ||
            cutLogs.length > 0 ||
            activeLivePositions.some(p => p.isHedged || !!p.mainPositionId) ||
            chronoLogs.some(l => everHedgedIds.has(l.entry_id) || hasHedgeExitReason(l));

        // 严格复用现有总盈利、总亏损、净盈利计算公式
        let grossProfit = 0;
        let totalLoss = 0;
        closedLogs.forEach(l => {
            const p = getAccurateLogPnL(l);
            if (p > 0) grossProfit += p;
            else if (p < 0) totalLoss += Math.abs(p);
        });
        const realizedNet = grossProfit - totalLoss;
        const unrealizedPnL = activeLivePositions.reduce((sum, p) => sum + (p.unrealizedPnL || 0), 0);
        const netProfit = realizedNet + unrealizedPnL;

        const cycleStats: CycleSummaryStats = {
            grossProfit,
            totalLoss,
            realizedNet,
            unrealizedPnL,
            netProfit,
            hasHedgeInCycle,
            isActiveCycle
        };

        // 确定本周期按开仓时间最早的两条开仓记录锚点（原主仓开仓 + 初次防爆对冲开仓）
        const primaryMainOpen =
            chronoLogs.find(l => l.status === 'OPEN' && !isHedgeLogEntry(l) && !isCutLogEntry(l) && !isRefillLogEntry(l)) ||
            mainOpenLog;
        const hedgeOpenCandidates = chronoLogs.filter(
            l => l.status === 'OPEN' && isHedgeLogEntry(l) && !isCutLogEntry(l) && !isRefillLogEntry(l)
        );
        const primaryHedgeOpen = hedgeOpenCandidates[0];

        const mainDirection = primaryMainOpen.direction;
        const hedgeDirection = primaryHedgeOpen?.direction || (mainDirection === PositionSide.LONG ? PositionSide.SHORT : PositionSide.LONG);

        const activeMainLegPos = activeLivePositions.find(p => p.side === mainDirection && (p.amount || 0) > 0);
        const activeHedgeLegPos = activeLivePositions.find(p => p.side === hedgeDirection && (p.amount || 0) > 0);
        const isMainLegActive = Boolean(activeMainLegPos);
        const isHedgeLegActive = Boolean(activeHedgeLegPos);

        // 为周期内每条日志分配严格角色与状态标签
        const roleByLog = new Map<TradeLog, TradeLogRole>();
        chronoLogs.forEach(log => {
            const isClosed = log.status === 'CLOSED';
            const isRefill = isRefillLogEntry(log);
            const isCut = isCutLogEntry(log);
            const isHedgeSide = isHedgeLogEntry(log);
            const isDca = Boolean(log.entry_id?.includes('_dca_') || log.exit_reason?.includes('智能补仓'));

            let role: TradeLogRole;
            if (log.log_role) {
                role = log.log_role;
            } else if (isRefill) {
                role = 'PROCESS_REFILL';
            } else if (isCut) {
                role = 'PROCESS_CUT';
            } else if (isClosed) {
                role = isHedgeSide ? 'HEDGE_CLOSE' : 'MAIN_CLOSE';
            } else {
                role = isHedgeSide ? 'HEDGE_OPEN' : 'MAIN_OPEN';
            }
            roleByLog.set(log, role);

            const isPrimaryAnchor =
                (role === 'MAIN_OPEN' && log === primaryMainOpen) ||
                (role === 'HEDGE_OPEN' && primaryHedgeOpen !== undefined && log === primaryHedgeOpen);

            // 铁律：
            // 1. 砍仓/减仓/补仓/加仓与最终平仓记录绝对不显示「运行中」
            // 2. 双侧同时持仓时仅最早的两条开仓记录显示「运行中」
            // 3. 若防爆对冲中一侧已完全出局（0 持仓）且另一侧仍在运行，仅保留仍在运行侧显示「运行中」，已出局侧改显「正在对冲中」（若仍有 0.1 U 等残值持仓则继续保持「运行中」）
            const canShowRunning =
                isActiveCycle &&
                isPrimaryAnchor &&
                ((role === 'MAIN_OPEN' && isMainLegActive) || (role === 'HEDGE_OPEN' && isHedgeLegActive));

            const matchedLivePosition = canShowRunning
                ? (role === 'MAIN_OPEN' ? activeMainLegPos : activeHedgeLegPos)
                : undefined;

            let hedgeRemainingDisplay: HedgeLegDisplayResult | undefined;
            if (hasHedgeInCycle && isPrimaryAnchor && (role === 'MAIN_OPEN' || role === 'HEDGE_OPEN')) {
                const isMainLegRole = role === 'MAIN_OPEN';
                const legCutLogs = cutLogs.filter(c => {
                    if (c.parent_entry_id && log.entry_id && c.parent_entry_id === log.entry_id) {
                        return true;
                    }
                    if (mainDirection !== hedgeDirection) {
                        return c.direction === log.direction;
                    }
                    return isMainLegRole ? !isHedgeLogEntry(c) : isHedgeLogEntry(c);
                });
                const cutFromLogs = legCutLogs.reduce((sum, c) => sum + getEffectiveSliceCostUsdt(c), 0);
                const cutFromPos =
                    legCutLogs.length === 0 && matchedLivePosition && (matchedLivePosition.amputatedAmount || 0) > 0
                        ? (matchedLivePosition.amputatedAmount || 0) * (matchedLivePosition.entryPrice || log.entry_price || 0)
                        : 0;
                const cutValueUsdt = cutFromLogs > 0 ? cutFromLogs : cutFromPos;
                const remainingValueUsdt =
                    canShowRunning && matchedLivePosition && (matchedLivePosition.amount || 0) > 0
                        ? (matchedLivePosition.amount || 0) * (matchedLivePosition.entryPrice || log.entry_price || 0)
                        : 0;
                const firstEventCost = (log.events?.[0]?.amount || 0) * (log.entry_price || log.events?.[0]?.price || 0);
                const initialValueUsdt = Math.max(log.cost_usdt || 0, firstEventCost, remainingValueUsdt + cutValueUsdt);

                hedgeRemainingDisplay = resolveHedgeLegRemainingDisplay({
                    role,
                    initialValueUsdt,
                    remainingValueUsdt,
                    cutValueUsdt
                });
            }

            let actionLabel = '';
            let actionBadgeClass = '';
            let statusText = '';
            let statusBadgeClass = '';

            if (role === 'PROCESS_CUT') {
                actionLabel = isHedgeSide ? '防爆对冲砍仓' : '原仓位砍仓';
                actionBadgeClass = 'bg-orange-900/40 text-orange-400 border-orange-500/20';
                statusText = '砍仓已执行';
                statusBadgeClass = 'bg-orange-950/60 text-orange-300 border-orange-500/30';
            } else if (role === 'PROCESS_REFILL') {
                actionLabel = isDca ? '智能补仓' : (isHedgeSide ? '防爆对冲补仓' : '原仓位补仓');
                actionBadgeClass = 'bg-blue-900/40 text-blue-400 border-blue-500/20';
                statusText = '补仓已执行';
                statusBadgeClass = 'bg-blue-950/60 text-blue-300 border-blue-500/30';
            } else if (role === 'MAIN_OPEN') {
                if (canShowRunning) {
                    actionLabel = hasHedgeInCycle ? '对冲运行中' : '单仓位运行中';
                    actionBadgeClass = hasHedgeInCycle
                        ? 'bg-indigo-900/40 text-indigo-300 border-indigo-500/20'
                        : 'bg-cyan-900/40 text-cyan-400 border-cyan-500/20';
                    statusText = '运行中';
                    statusBadgeClass = 'bg-emerald-900/30 text-emerald-400 border-emerald-500/30 animate-pulse';
                } else if (isActiveCycle) {
                    if (hasHedgeInCycle) {
                        actionLabel = isMainLegActive ? '原仓位开仓快照' : '原主仓 · 正在对冲中';
                        actionBadgeClass = 'bg-indigo-900/40 text-indigo-300 border-indigo-500/20';
                        statusText = '正在对冲中';
                        statusBadgeClass = 'bg-indigo-900/40 text-indigo-300 border-indigo-500/30 font-bold';
                    } else {
                        actionLabel = '原仓位开仓快照';
                        actionBadgeClass = 'bg-slate-800 text-slate-300 border-slate-700';
                        statusText = '已开仓归档';
                        statusBadgeClass = 'bg-slate-800 text-slate-400 border-slate-700';
                    }
                } else if (hasHedgeInCycle) {
                    actionLabel = netProfit >= 0 ? '原主仓 · 已解套归档' : '原主仓 · 对冲已完结';
                    actionBadgeClass = netProfit >= 0
                        ? 'bg-emerald-900/30 text-emerald-300 border-emerald-500/20'
                        : 'bg-slate-800 text-slate-300 border-slate-700';
                    statusText = netProfit >= 0 ? '已解套归档' : '已完结归档';
                    statusBadgeClass = netProfit >= 0
                        ? 'bg-emerald-950/50 text-emerald-400 border-emerald-500/30'
                        : 'bg-slate-800 text-slate-400 border-slate-700';
                } else {
                    actionLabel = '已开仓归档';
                    actionBadgeClass = 'bg-slate-800 text-slate-300 border-slate-700';
                    statusText = '已平仓完结';
                    statusBadgeClass = 'bg-slate-800 text-slate-400 border-slate-700';
                }
            } else if (role === 'HEDGE_OPEN') {
                if (canShowRunning) {
                    actionLabel = '对冲运行中';
                    actionBadgeClass = 'bg-purple-900/40 text-purple-300 border-purple-500/20';
                    statusText = '运行中';
                    statusBadgeClass = 'bg-emerald-900/30 text-emerald-400 border-emerald-500/30 animate-pulse';
                } else if (isActiveCycle) {
                    actionLabel = isHedgeLegActive ? '对冲开仓快照' : '防爆对冲 · 正在对冲中';
                    actionBadgeClass = 'bg-purple-900/40 text-purple-300 border-purple-500/20';
                    statusText = '正在对冲中';
                    statusBadgeClass = 'bg-indigo-900/40 text-indigo-300 border-indigo-500/30 font-bold';
                } else {
                    actionLabel = netProfit >= 0 ? '防爆对冲 · 已解套归档' : '防爆对冲 · 已完结';
                    actionBadgeClass = netProfit >= 0
                        ? 'bg-emerald-900/30 text-emerald-300 border-emerald-500/20'
                        : 'bg-purple-900/30 text-purple-300 border-purple-500/20';
                    statusText = netProfit >= 0 ? '已解套归档' : '已完结归档';
                    statusBadgeClass = netProfit >= 0
                        ? 'bg-emerald-950/50 text-emerald-400 border-emerald-500/30'
                        : 'bg-slate-800 text-slate-400 border-slate-700';
                }
            } else if (role === 'HEDGE_CLOSE') {
                const pnl = getAccurateLogPnL(log);
                if (isActiveCycle) {
                    actionLabel = '对冲仓阶段出局';
                    actionBadgeClass = pnl >= 0
                        ? 'bg-emerald-900/40 text-emerald-400 border-emerald-500/20'
                        : 'bg-orange-900/40 text-orange-400 border-orange-500/20';
                    statusText = '正在对冲中';
                    statusBadgeClass = 'bg-indigo-900/40 text-indigo-300 border-indigo-500/30 font-bold';
                } else {
                    actionLabel = hasHedgeInCycle
                        ? (netProfit >= 0 ? '对冲仓最终平仓 · 解套盈利' : '对冲仓最终平仓')
                        : (pnl >= 0 ? '防爆对冲盈利出局' : '防爆对冲清仓');
                    actionBadgeClass = (hasHedgeInCycle ? netProfit >= 0 : pnl >= 0)
                        ? 'bg-emerald-900/40 text-emerald-400 border-emerald-500/20'
                        : 'bg-red-900/40 text-red-400 border-red-500/20';
                    statusText = netProfit >= 0 ? '已解套结算' : '已平仓结算';
                    statusBadgeClass = 'bg-slate-800 text-slate-300 border-slate-600';
                }
            } else {
                // MAIN_CLOSE
                const pnl = getAccurateLogPnL(log);
                if (isActiveCycle) {
                    actionLabel = '原主仓阶段出局';
                    actionBadgeClass = pnl >= 0
                        ? 'bg-emerald-900/40 text-emerald-400 border-emerald-500/20'
                        : 'bg-orange-900/40 text-orange-400 border-orange-500/20';
                    statusText = '正在对冲中';
                    statusBadgeClass = 'bg-indigo-900/40 text-indigo-300 border-indigo-500/30 font-bold';
                } else if (hasHedgeInCycle) {
                    actionLabel = netProfit >= 0 ? '原主仓最终平仓 · 已解套盈利' : '原主仓最终平仓 · 对冲亏损清仓';
                    actionBadgeClass = netProfit >= 0
                        ? 'bg-emerald-900/40 text-emerald-400 border-emerald-500/20'
                        : 'bg-red-900/40 text-red-400 border-red-500/20';
                    statusText = netProfit >= 0 ? '已解套结算' : '已平仓结算';
                    statusBadgeClass = 'bg-slate-800 text-slate-300 border-slate-600';
                } else {
                    actionLabel = pnl >= 0 ? '盈利平仓' : '止损平仓';
                    actionBadgeClass = pnl >= 0
                        ? 'bg-emerald-900/40 text-emerald-400 border-emerald-500/20'
                        : 'bg-red-900/40 text-red-400 border-red-500/20';
                    statusText = '已平仓结算';
                    statusBadgeClass = 'bg-slate-800 text-slate-300 border-slate-600';
                }
            }

            const classified: ClassifiedTradeLog = {
                role,
                isHedgeSide,
                isCut,
                isRefill,
                isDca,
                isHedgeCycle: hasHedgeInCycle,
                isCycleActive: isActiveCycle,
                isCycleSettled: !isActiveCycle,
                canShowRunning,
                matchedLivePosition,
                hedgeRemainingDisplay,
                actionLabel,
                actionBadgeClass,
                statusText,
                statusBadgeClass,
                cycleStats
            };

            classificationByLog.set(log, classified);
            if (log.entry_id) {
                classificationByEntryId.set(`${log.entry_id}_${log.status}`, classified);
            }
        });

        // 阶段详情排序：开仓锚点 -> 过程砍补(按真实发生时间升序) -> 末尾双仓最终平仓结算
        const orderedCycleLogs = [...chronoLogs].sort((a, b) => {
            const rankA = getCycleSortRank(a, roleByLog.get(a) || 'MAIN_OPEN');
            const rankB = getCycleSortRank(b, roleByLog.get(b) || 'MAIN_OPEN');
            if (rankA.stageOrder !== rankB.stageOrder) {
                return rankA.stageOrder - rankB.stageOrder;
            }
            return rankA.eventTime - rankB.eventTime;
        });

        const mainSideClosedLogs = closedLogs.filter(l => !isHedgeLogEntry(l) && l.direction === mainOpenLog.direction);
        const mainClosedCost = mainSideClosedLogs.reduce((sum, l) => sum + getEffectiveSliceCostUsdt(l), 0);
        const activeMainPos = activeLivePositions.find(p => p.side === mainOpenLog.direction && !p.mainPositionId) || activeLivePositions[0];
        const activeMainCost = activeMainPos ? (activeMainPos.amount || 0) * (activeMainPos.entryPrice || 0) : 0;
        const costUsdt = Math.max(mainOpenLog.cost_usdt || 0, mainClosedCost, activeMainCost);
        const turnoverSourceLogs = mainSideClosedLogs.length > 0 ? mainSideClosedLogs : closedLogs;
        const closeTurnoverUsdt = turnoverSourceLogs.reduce((sum, l) => sum + getCloseTurnoverUsdt(l), 0);

        const entryPrice = mainOpenLog.entry_price || 0;
        const fullMainCloses = mainSideClosedLogs.filter(l => !isCutLogEntry(l) && !isRefillLogEntry(l));
        const latestClosedLog = fullMainCloses[fullMainCloses.length - 1] || mainSideClosedLogs[mainSideClosedLogs.length - 1] || closedLogs[closedLogs.length - 1];
        const exitPrice = isActiveCycle
            ? (activeMainPos?.markPrice || activeMainPos?.entryPrice || entryPrice)
            : (latestClosedLog?.exit_price || latestClosedLog?.entry_price || entryPrice);

        const entryTimestamp = Math.min(...chronoLogs.map(l => l.entry_timestamp || l.exit_timestamp || Date.now()).filter(t => t > 0));
        const exitTimestamp = !isActiveCycle
            ? Math.max(...chronoLogs.map(l => l.exit_timestamp || l.entry_timestamp || 0))
            : undefined;

        const roePercent = costUsdt > 0 ? (netProfit / costUsdt) * 100 : 0;
        const isAiClose = closedLogs.some(l => l.exit_reason?.includes('AI 智能') || l.exit_reason?.includes('AI智能') || l.exit_reason?.includes('AI逃顶') || l.exit_reason?.toUpperCase().includes('AI'));
        const collapsedPhantomCount = chronoLogs.reduce((acc, l) => acc + (collapsedCountByLogId.get(l.entry_id) || 0), 0);

        let actionLabel = '单仓位运行中';
        let actionBadgeClass = 'bg-cyan-900/40 text-cyan-400 border-cyan-500/20';
        if (isActiveCycle) {
            if (hasHedgeInCycle) {
                actionLabel = '对冲运行中';
                actionBadgeClass = 'bg-indigo-900/40 text-indigo-300 border-indigo-500/20';
            }
        } else if (hasHedgeInCycle) {
            if (netProfit >= 0) {
                actionLabel = '已解套盈利清仓';
                actionBadgeClass = 'bg-emerald-900/40 text-emerald-400 border-emerald-500/20';
            } else {
                actionLabel = '对冲后亏损清仓';
                actionBadgeClass = 'bg-red-900/40 text-red-400 border-red-500/20';
            }
        } else {
            if (netProfit >= 0) {
                actionLabel = '盈利平仓';
                actionBadgeClass = 'bg-emerald-900/40 text-emerald-400 border-emerald-500/20';
            } else {
                actionLabel = '止损平仓';
                actionBadgeClass = 'bg-red-900/40 text-red-400 border-red-500/20';
            }
        }

        const mergedEventsMap = new Map<string, any>();
        chronoLogs.forEach(l => {
            (l.events || []).forEach(ev => {
                const k = `${ev.timestamp}_${ev.action}_${ev.price}_${ev.amount}`;
                if (!mergedEventsMap.has(k)) mergedEventsMap.set(k, ev);
            });
        });
        const mergedEvents = Array.from(mergedEventsMap.values()).sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));

        const reasonSummary = !isActiveCycle
            ? (latestClosedLog?.exit_reason || mainOpenLog.exit_reason || (netProfit >= 0 ? '止盈平仓' : '止损平仓'))
            : (mainOpenLog.exit_reason || mainOpenLog.events?.[0]?.reason || (hasHedgeInCycle ? '防爆对冲保护中' : '策略持仓运行中'));

        const representativeLog: TradeLog = {
            ...mainOpenLog,
            status: isActiveCycle ? 'OPEN' : 'CLOSED',
            entry_timestamp: entryTimestamp,
            exit_timestamp: exitTimestamp,
            entry_price: entryPrice,
            exit_price: exitPrice,
            cost_usdt: costUsdt,
            profit_usdt: netProfit,
            profit_percent: roePercent,
            exit_reason: reasonSummary,
            events: mergedEvents.length > 0 ? mergedEvents : mainOpenLog.events
        };

        return {
            id: mainOpenLog.entry_id,
            symbol: mainOpenLog.symbol,
            direction: mainOpenLog.direction,
            timeframe: mainOpenLog.timeframe || chronoLogs.find(l => l.timeframe)?.timeframe,
            entryTimestamp,
            exitTimestamp,
            isActiveCycle,
            hasHedgeInCycle,
            isAiClose,
            entryPrice,
            exitPrice,
            costUsdt,
            closeTurnoverUsdt,
            grossProfit,
            totalLoss,
            netProfit,
            unrealizedPnL,
            roePercent,
            cutCount: cutLogs.length,
            refillCount: refillLogs.length,
            hedgeCount: hedgeLogs.filter(l => l.status === 'OPEN' || !l.parent_entry_id).length,
            collapsedPhantomCount,
            actionLabel,
            actionBadgeClass,
            reasonSummary,
            representativeLog,
            cycleLogs: orderedCycleLogs
        };
    });

    return { lifecycleEntries, classificationByLog, classificationByEntryId };
}
