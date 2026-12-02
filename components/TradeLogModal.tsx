import React, { useState, useMemo, useEffect } from 'react';
import { X, FileText, Activity, Code, Clock, ArrowRight, ArrowLeft, Search, TrendingUp, TrendingDown, AlertCircle, Calculator, Link, Shield, PieChart, BarChart2, History, Filter, RotateCcw, Layers, Banknote, List, LayoutGrid, Trash2, Brain } from 'lucide-react';
import { TradeLog, SystemEvent, PositionSide, Position } from '../types';
import { normalizeSymbol } from '../services/symbolUtils';
import { getCoinChineseName, resolveSymbolFromInput } from '../services/coinNames';

interface Props {
  tradeLogs: TradeLog[];
  positions: Position[]; 
  systemEvents: SystemEvent[];
  onClose: () => void;
  initialSearch?: string; 
  onClearHistory?: () => void;
  onRefresh?: () => Promise<void> | void;
  onOpenChart?: (symbol: string, entryPrice?: number, entryTime?: number, timeframe?: string) => void;
}

type FilterType = 'ALL' | 'OPEN' | 'WIN' | 'LOSS' | 'RECOVERY' | 'HEDGE' | 'DEBT' | 'NORMAL_WIN' | 'NORMAL_LOSS' | 'UNHEDGED_WIN' | 'UNHEDGED_LOSS' | 'LONG' | 'SHORT' | 'NEW_OPEN' | 'AI_WIN';
type ViewMode = 'LIFECYCLE' | 'RAW' | 'GROUPED';

interface LifecycleEntry {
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

const isRefillLogEntry = (l: TradeLog) =>
    Boolean(l.entry_id?.includes('_refill_') || l.entry_id?.includes('_dca_') || l.exit_reason?.includes('补仓') || l.exit_reason?.includes('加仓'));

const isCutLogEntry = (l: TradeLog) =>
    !isRefillLogEntry(l) && Boolean(l.entry_id?.includes('_cut_') || l.exit_reason?.includes('砍仓') || l.exit_reason?.includes('减仓'));

const isHedgeLogEntry = (l: TradeLog) =>
    Boolean(
        (
            l.is_hedge === true ||
            !!l.main_entry_id ||
            l.entry_id?.startsWith('HEDGE_') ||
            l.events?.some(e => e.action?.includes('防爆对冲') && !e.action?.includes('原仓位')) ||
            (l.exit_reason?.startsWith('防爆对冲') && !l.exit_reason?.includes('原仓位'))
        ) &&
        !(l.exit_reason?.includes('原仓位') || l.events?.some(e => e.action?.includes('原仓位') || e.action?.includes('实盘开仓') || e.action?.includes('主仓开仓')))
    );

const getAccurateLogPnL = (log: TradeLog): number => {
    const rawRealizedPnL = log.profit_usdt || 0;
    const realizedPnLPct = log.profit_percent || 0;
    const cost = log.cost_usdt || 0;
    if (cost > 0 && realizedPnLPct !== undefined && isFinite(realizedPnLPct) && Math.abs(realizedPnLPct) > 0) {
        const expectedPnl = cost * (realizedPnLPct / 100);
        if (Math.abs(expectedPnl - rawRealizedPnL) > 0.3) {
            return expectedPnl;
        }
    } else if (cost > 0 && log.entry_price && log.exit_price && log.entry_price > 0) {
        const isLongSide = log.direction === PositionSide.LONG || String(log.direction) === 'LONG';
        const pricePct = isLongSide
            ? ((log.exit_price - log.entry_price) / log.entry_price) * 100
            : ((log.entry_price - log.exit_price) / log.entry_price) * 100;
        const expectedPnl = cost * (pricePct / 100);
        if (Math.abs(expectedPnl - rawRealizedPnL) > 0.3) {
            return expectedPnl;
        }
    }
    return rawRealizedPnL;
};

// Extracted FilterChip to prevent re-creation on every render
const FilterChip = ({ type, label, icon: Icon, colorClass, activeFilter, handleFilterChange }: any) => (
    <button 
        onClick={() => handleFilterChange(type)}
        className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-bold transition-all border ${
            activeFilter === type 
            ? `${colorClass} ring-1 ring-offset-1 ring-offset-slate-900 ring-current` 
            : 'bg-slate-800 text-slate-400 border-slate-700 hover:bg-slate-700'
        }`}
    >
        {Icon && <Icon size={12} />}
        {label}
    </button>
);

const TradeLogModal: React.FC<Props> = ({ tradeLogs: rawTradeLogs, positions: rawPositions, systemEvents, onClose, initialSearch = '', onClearHistory, onRefresh, onOpenChart }) => {
  const [isRefreshing, setIsRefreshing] = useState(false);

  // 第一步：标准去重 + 安全的历史重复幽灵平仓清洗（只过滤同仓位/同开仓周期重复且无独立订单号的同步重复全平记录，绝不误删任何合法单条平仓）
  const { tradeLogs, collapsedPhantomTotal, collapsedCountByLogId } = useMemo(() => {
      if (!Array.isArray(rawTradeLogs)) {
          return { tradeLogs: [] as TradeLog[], collapsedPhantomTotal: 0, collapsedCountByLogId: new Map<string, number>() };
      }
      const mapped = rawTradeLogs.map((l, index) => ({
          ...l,
          status: l.status === ('CLOSED_OPEN' as any) ? 'OPEN' : l.status,
          entry_id: l.entry_id ? String(l.entry_id) : `manual_fallback_${l.symbol || 'coin'}_${index}_${l.exit_timestamp || l.entry_timestamp || Date.now()}`
      }));

      // 1A. 按 binance_order_id 或 entry_id 严格幂等去重
      const seenKeys = new Set<string>();
      const idDeduped = mapped.filter(l => {
          const normSym = normalizeSymbol(l.symbol);
          if (l.binance_order_id && l.binance_order_id.trim() !== '') {
              const orderKey = `${l.status}_${l.binance_order_id}_${normSym}_${l.direction}`;
              if (seenKeys.has(orderKey)) return false;
              seenKeys.add(orderKey);
              return true;
          }
          if (l.entry_id) {
              const idKey = `${l.status}_${l.entry_id}`;
              if (seenKeys.has(idKey)) return false;
              seenKeys.add(idKey);
              return true;
          }
          return true;
      });

      // 1B. 历史重复幽灵同步平仓清洗：仅针对【同一仓位/同开仓周期】存在 >=2 条全平 CLOSED 记录时折叠多余无单号重复记录
      const fullCloseGroups = new Map<string, TradeLog[]>();
      idDeduped.forEach(l => {
          if (l.status !== 'CLOSED' || isCutLogEntry(l) || isRefillLogEntry(l)) return;
          const baseCycleId = l.parent_entry_id || ((l.entry_timestamp || 0) > 0 ? `${normalizeSymbol(l.symbol)}_${l.direction}_${l.entry_timestamp}` : '');
          if (!baseCycleId) return;
          const group = fullCloseGroups.get(baseCycleId) || [];
          group.push(l);
          fullCloseGroups.set(baseCycleId, group);
      });

      const dropEntryIds = new Set<string>();
      const collapsedMap = new Map<string, number>();
      let totalCollapsed = 0;

      fullCloseGroups.forEach(group => {
          if (group.length <= 1) return; // 合法单条平仓（哪怕没有 binance_order_id）100% 保留！
          const withOrderId = group.filter(g => Boolean(g.binance_order_id && g.binance_order_id.trim() !== ''));
          if (withOrderId.length > 0) {
              // 同周期已有带真实交易所订单号的完结平仓记录，剔除多余无订单号、同成本/同同步原因的重复同步记录
              const anchor = withOrderId[0];
              let dropped = 0;
              group.forEach(g => {
                  const hasOrder = Boolean(g.binance_order_id && g.binance_order_id.trim() !== '');
                  if (hasOrder) return;
                  const samePriceOrCost = Math.abs((g.entry_price || 0) - (anchor.entry_price || 0)) < 1e-6 || Math.abs((g.cost_usdt || 0) - (anchor.cost_usdt || 0)) <= 0.05;
                  const isSyncReason = !g.exit_reason || g.exit_reason.includes('实盘防爆对冲仓位平仓') || g.exit_reason.includes('实盘平仓');
                  if (samePriceOrCost && isSyncReason) {
                      dropEntryIds.add(g.entry_id);
                      dropped++;
                      totalCollapsed++;
                  }
              });
              if (dropped > 0) collapsedMap.set(anchor.entry_id, dropped);
          } else {
              // 同周期均无 binance_order_id（例如 EVAAUSDT 同步死循环产生的 18 条伪平仓），按时间升序保留第 1 条代表记录，折叠后续同源重复记录
              const sortedAsc = [...group].sort((a, b) => (a.exit_timestamp || a.entry_timestamp || 0) - (b.exit_timestamp || b.entry_timestamp || 0));
              const keeper = sortedAsc[0];
              let dropped = 0;
              for (let i = 1; i < sortedAsc.length; i++) {
                  const cand = sortedAsc[i];
                  const sameReason = (cand.exit_reason || '') === (keeper.exit_reason || '');
                  const sameEntryAndCost = Math.abs((cand.entry_price || 0) - (keeper.entry_price || 0)) < 1e-6 && Math.abs((cand.cost_usdt || 0) - (keeper.cost_usdt || 0)) <= 0.05;
                  if (sameReason || sameEntryAndCost) {
                      dropEntryIds.add(cand.entry_id);
                      dropped++;
                      totalCollapsed++;
                  }
              }
              if (dropped > 0) collapsedMap.set(keeper.entry_id, dropped);
          }
      });

      const cleaned = dropEntryIds.size > 0
          ? idDeduped.filter(l => !dropEntryIds.has(l.entry_id))
          : idDeduped;

      return {
          tradeLogs: cleaned,
          collapsedPhantomTotal: totalCollapsed,
          collapsedCountByLogId: collapsedMap
      };
  }, [rawTradeLogs]);

  const positions = useMemo(() => {
      if (!Array.isArray(rawPositions)) return [];
      return rawPositions
          .filter(p => p && (p.amount || 0) > 0.0001 && !p.isAmputatedToZero && !p.isBeingClosed)
          .map((p, index) => ({
              ...p,
              entryId: p.entryId ? String(p.entryId) : `pos_fallback_${p.symbol || 'coin'}_${index}_${p.entryTime || Date.now()}`
          }));
  }, [rawPositions]);

  const [selectedLog, setSelectedLog] = useState<TradeLog | null>(null); 
  const [selectedLifecycle, setSelectedLifecycle] = useState<LifecycleEntry | null>(null);
  const [selectedRecoveryId, setSelectedRecoveryId] = useState<string | null>(null);
  const [selectedDebtId, setSelectedDebtId] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState(initialSearch || '');
  const [activeFilter, setActiveFilter] = useState<FilterType>('ALL');
  const [viewMode, setViewMode] = useState<ViewMode>('LIFECYCLE'); // 默认使用【周期合并视图】，支持一键切换【原始逐笔】与【币种分组】
  const isGroupedView = viewMode === 'GROUPED';
  const [groupSortConfig, setGroupSortConfig] = useState<{ key: 'TIME' | 'AMOUNT', direction: 'DESC' | 'ASC' }>({ key: 'TIME', direction: 'DESC' });
  const [listSortConfig, setListSortConfig] = useState<{ key: 'TIME' | 'AMOUNT', direction: 'DESC' | 'ASC' }>({ key: 'TIME', direction: 'DESC' });
  
  // Time Range States
  const [startTime, setStartTime] = useState<string>('');
  const [endTime, setEndTime] = useState<string>('');

  const handleFilterChange = (newFilter: FilterType) => {
      setActiveFilter(newFilter);
      setSelectedRecoveryId(null);
      setSelectedDebtId(null);
      setSelectedLifecycle(null);
      setSelectedLog(null);
  };

  const handleSearchChange = (val: string) => {
      setSearchTerm(val);
      if (!val && (activeFilter === 'LONG' || activeFilter === 'SHORT')) {
          handleFilterChange('ALL');
      }
  };

  useEffect(() => {
      if (initialSearch !== undefined) {
          setSearchTerm(initialSearch || '');
      }
  }, [initialSearch]);

  // --- 0. SHARED STATS & IDENTIFIERS ---
  const { everHedgedIds, recoveryStats, activeHedgeStats } = useMemo(() => {
      const ids = new Set<string>();
      const startMs = startTime ? new Date(startTime).getTime() : 0;
      const endMs = endTime ? new Date(endTime).getTime() : Infinity;
      
      const filteredTradeLogs = tradeLogs.filter(l => {
          const logTime = l.exit_timestamp || l.entry_timestamp;
          return logTime >= startMs && logTime <= endMs;
      });

      const filteredPositions = positions.filter(p => {
          return p.entryTime >= startMs && p.entryTime <= endMs;
      });

      // Pass 1: Direct links from logs
      filteredTradeLogs.forEach(l => {
          if (l.main_entry_id) {
              ids.add(l.main_entry_id);
              ids.add(l.entry_id);
          }
          if (l.is_hedge) {
              ids.add(l.entry_id);
              if (l.parent_entry_id) {
                  ids.add(l.parent_entry_id);
              }
          }
      });

      // Pass 2: Direct links from active positions
      filteredPositions.forEach(p => {
          if (p.mainPositionId) {
              ids.add(p.mainPositionId);
              ids.add(p.entryId);
          }
          if (p.isHedged || (p.cumulativeHedgeLoss || 0) > 0 || (p.cumulativeAmputationLoss || 0) > 0) {
              ids.add(p.entryId);
          }
      });

      // Pass 3: Recursive expansion (catch chains like A -> B -> C)
      for (let i = 0; i < 10; i++) { // Increased passes for deeper chains
          let added = false;
          filteredTradeLogs.forEach(l => {
              if (l.main_entry_id && (ids.has(l.main_entry_id) || ids.has(l.entry_id))) {
                  if (!ids.has(l.main_entry_id) || !ids.has(l.entry_id)) {
                      ids.add(l.main_entry_id);
                      ids.add(l.entry_id);
                      added = true;
                  }
              }
              if (l.is_hedge && l.parent_entry_id && (ids.has(l.parent_entry_id) || ids.has(l.entry_id))) {
                  if (!ids.has(l.parent_entry_id) || !ids.has(l.entry_id)) {
                      ids.add(l.parent_entry_id);
                      ids.add(l.entry_id);
                      added = true;
                  }
              }
          });
          filteredPositions.forEach(p => {
              if (p.mainPositionId && (ids.has(p.mainPositionId) || ids.has(p.entryId))) {
                  if (!ids.has(p.mainPositionId) || !ids.has(p.entryId)) {
                      ids.add(p.mainPositionId);
                      ids.add(p.entryId);
                      added = true;
                  }
              }
          });
          if (!added) break;
      }

      // 1. Group all logs and positions by symbol
      const logsBySymbol = new Map<string, TradeLog[]>();
      filteredTradeLogs.forEach(l => {
          const sym = normalizeSymbol(l.symbol);
          const list = logsBySymbol.get(sym) || [];
          list.push(l);
          logsBySymbol.set(sym, list);
      });

      const positionsBySymbol = new Map<string, Position[]>();
      filteredPositions.forEach(p => {
          const sym = normalizeSymbol(p.symbol);
          const list = positionsBySymbol.get(sym) || [];
          list.push(p);
          positionsBySymbol.set(sym, list);
      });

      const rSummaries: any[] = [];
      const rStats = new Map<string, { netProfit: number, grossProfit: number, totalLoss: number, hedgeCount: number, lastStopLossTime: number }>();
      const rRelatedIdsMap = new Map<string, Set<string>>();
      let rTotal = 0;

      const aSummaries: any[] = [];
      const aStats = new Map<string, { totalLoss: number, hedgeCount: number, lastStopLossTime: number, lastStopLossRule: string }>();
      const aRelatedIdsMap = new Map<string, Set<string>>();
      let aTotalLoss = 0;

      logsBySymbol.forEach((symbolLogs, symbol) => {
          const symbolPositions = positionsBySymbol.get(symbol) || [];
          
          // Identify all IDs for this symbol that are involved in hedging
          const symbolHedgedIds = new Set<string>();
          symbolLogs.forEach(l => {
              if (ids.has(l.entry_id)) symbolHedgedIds.add(l.entry_id);
          });
          symbolPositions.forEach(p => {
              if (ids.has(p.entryId)) symbolHedgedIds.add(p.entryId);
          });

          if (symbolHedgedIds.size === 0) return;

          // Group into disjoint cycles
          const cycles: Set<string>[] = [];
          const processedIds = new Set<string>();

          symbolHedgedIds.forEach(id => {
              if (processedIds.has(id)) return;

              const currentCycle = new Set<string>([id]);
              let added = true;
              while (added) {
                  added = false;
                  symbolLogs.forEach(l => {
                      if (currentCycle.has(l.entry_id)) {
                          if (l.main_entry_id && !currentCycle.has(l.main_entry_id)) { currentCycle.add(l.main_entry_id); added = true; }
                          if (l.parent_entry_id && !currentCycle.has(l.parent_entry_id)) { currentCycle.add(l.parent_entry_id); added = true; }
                      } else {
                          if (l.main_entry_id && currentCycle.has(l.main_entry_id)) { currentCycle.add(l.entry_id); added = true; }
                          if (l.parent_entry_id && currentCycle.has(l.parent_entry_id)) { currentCycle.add(l.entry_id); added = true; }
                      }
                  });
                  symbolPositions.forEach(p => {
                      if (currentCycle.has(p.entryId)) {
                          if (p.mainPositionId && !currentCycle.has(p.mainPositionId)) { currentCycle.add(p.mainPositionId); added = true; }
                      } else {
                          if (p.mainPositionId && currentCycle.has(p.mainPositionId)) { currentCycle.add(p.entryId); added = true; }
                      }
                  });
              }
              
              currentCycle.forEach(cid => processedIds.add(cid));
              cycles.push(currentCycle);
          });

          let symbolGrossTotal = 0;
          let symbolLossTotal = 0;
          let symbolNetTotal = 0;
          let symbolHedgeTotalCount = 0;
          let symbolCycleLastStopLossTime = 0;
          const recoverySymbolRelatedIds = new Set<string>();

          cycles.forEach(cycleIds => {
              const cycleLogs = symbolLogs.filter(l => cycleIds.has(l.entry_id));
              const cyclePositions = symbolPositions.filter(p => cycleIds.has(p.entryId));
              
              // Check if cycle is completed (no active positions)
              const hasOpen = cyclePositions.length > 0;
              
              if (!hasOpen) {
                  let cycleGrossProfit = 0;
                  let cycleTotalLoss = 0;
                  let cycleStopLossCount = 0;
                  let cycleHasClosedHedge = false;
                  let cycleHasMainEntry = false;
                  let cycleLastStopLossTime = 0;
                  let cycleLastStopLossRule = '';
                  const cycleRelatedIds = new Set<string>();

                  cycleLogs.forEach(l => {
                      if (l.status !== 'CLOSED') return;
                      cycleRelatedIds.add(l.entry_id);

                      const p = Number(l.profit_usdt || 0);
                      if (p > 0) cycleGrossProfit += p;
                      else if (p < 0) {
                          cycleTotalLoss += Math.abs(p);
                          if (l.exit_timestamp && l.exit_timestamp > cycleLastStopLossTime) {
                              cycleLastStopLossTime = l.exit_timestamp;
                              cycleLastStopLossRule = l.exit_reason || l.stop_loss_rule || '';
                          }
                          if (l.is_hedge) {
                              cycleStopLossCount++;
                          }
                      }
                      
                      if (l.is_hedge) {
                          cycleHasClosedHedge = true;
                      }
                      if (!l.main_entry_id) {
                          cycleHasMainEntry = true;
                      }
                  });

                  // Only count if it was actually a hedge cycle (at least one hedge or one main position with hedges)
                  if (cycleHasClosedHedge || (cycleHasMainEntry && cycleLogs.some(l => !!l.main_entry_id))) {
                      const cycleNetProfit = cycleGrossProfit - cycleTotalLoss;
                      
                      // Find best representative log for this cycle
                      let repLog = cycleLogs.find(l => !l.main_entry_id && !l.parent_entry_id && l.status === 'CLOSED') || 
                                   [...cycleLogs].sort((a,b) => (b.exit_timestamp || 0) - (a.exit_timestamp || 0))[0];

                      if (repLog) {
                          if (cycleNetProfit >= 0) {
                              rSummaries.push({
                                  mainLog: repLog,
                                  grossProfit: cycleGrossProfit,
                                  totalLoss: cycleTotalLoss,
                                  netProfit: cycleNetProfit,
                                  hedgeCount: cycleStopLossCount,
                                  lastStopLossTime: cycleLastStopLossTime,
                                  relatedIds: cycleRelatedIds
                              });

                              symbolGrossTotal += cycleGrossProfit;
                              symbolLossTotal += cycleTotalLoss;
                              symbolNetTotal += cycleNetProfit;
                              symbolHedgeTotalCount += cycleStopLossCount;
                              if (cycleLastStopLossTime > symbolCycleLastStopLossTime) {
                                  symbolCycleLastStopLossTime = cycleLastStopLossTime;
                              }
                              cycleRelatedIds.forEach(id => recoverySymbolRelatedIds.add(id));
                          } else {
                              aSummaries.push({
                                  mainLog: repLog,
                                  totalLoss: cycleTotalLoss,
                                  hedgeCount: cycleStopLossCount,
                                  lastStopLossTime: cycleLastStopLossTime,
                                  lastStopLossRule: cycleLastStopLossRule,
                                  relatedIds: cycleRelatedIds
                              });

                              const existing = aStats.get(symbol) || { totalLoss: 0, hedgeCount: 0, lastStopLossTime: 0, lastStopLossRule: '' };
                              existing.totalLoss += cycleTotalLoss;
                              existing.hedgeCount += cycleStopLossCount;
                              if (cycleLastStopLossTime > existing.lastStopLossTime) {
                                  existing.lastStopLossTime = cycleLastStopLossTime;
                                  existing.lastStopLossRule = cycleLastStopLossRule;
                              }
                              aStats.set(symbol, existing);
                              
                              const existingIds = aRelatedIdsMap.get(symbol) || new Set<string>();
                              cycleRelatedIds.forEach(id => existingIds.add(id));
                              aRelatedIdsMap.set(symbol, existingIds);
                              
                              aTotalLoss += cycleTotalLoss;
                          }
                      }
                  }
              } else {
                  // Active hedge cycle logic
                  let cycleTotalLoss = 0;
                  let cycleStopLossCount = 0;
                  let cycleHasHedge = false;
                  let cycleHasMainEntry = false;
                  let cycleLastStopLossTime = 0;
                  let cycleLastStopLossRule = '';
                  const cycleRelatedIds = new Set<string>();

                  cycleLogs.forEach(l => {
                      if (l.status === 'CLOSED' && (l.profit_usdt || 0) < 0) {
                          cycleTotalLoss += Math.abs(l.profit_usdt || 0);
                          if (l.is_hedge) {
                              cycleStopLossCount++;
                          }
                          if (l.exit_timestamp && l.exit_timestamp > cycleLastStopLossTime) {
                              cycleLastStopLossTime = l.exit_timestamp;
                              cycleLastStopLossRule = l.exit_reason || l.stop_loss_rule || '';
                          }
                      }
                      if (l.is_hedge) {
                          cycleHasHedge = true;
                      }
                      if (!l.main_entry_id) {
                          cycleHasMainEntry = true;
                      }
                      cycleRelatedIds.add(l.entry_id);
                  });

                  // Only count if it's actually an active hedge cycle
                  if (cycleHasHedge || (cycleHasMainEntry && cycleLogs.some(l => !!l.main_entry_id)) || cyclePositions.some(p => p.isHedged)) {
                      // Find a representative log
                      let repLog = cycleLogs.find(l => !l.main_entry_id && !l.parent_entry_id) || cycleLogs[0];
                      
                      if (repLog) {
                          aSummaries.push({
                              mainLog: repLog,
                              totalLoss: cycleTotalLoss,
                              hedgeCount: cycleStopLossCount,
                              lastStopLossTime: cycleLastStopLossTime,
                              lastStopLossRule: cycleLastStopLossRule,
                              relatedIds: cycleRelatedIds
                          });
                          
                          const existing = aStats.get(symbol) || { totalLoss: 0, hedgeCount: 0, lastStopLossTime: 0, lastStopLossRule: '' };
                          existing.totalLoss += cycleTotalLoss;
                          existing.hedgeCount += cycleStopLossCount;
                          if (cycleLastStopLossTime > existing.lastStopLossTime) {
                              existing.lastStopLossTime = cycleLastStopLossTime;
                              existing.lastStopLossRule = cycleLastStopLossRule;
                          }
                          aStats.set(symbol, existing);
                          
                          const existingIds = aRelatedIdsMap.get(symbol) || new Set<string>();
                          cycleRelatedIds.forEach(id => existingIds.add(id));
                          aRelatedIdsMap.set(symbol, existingIds);
                          
                          aTotalLoss += cycleTotalLoss;
                      }
                  }
              }
          });

          if (recoverySymbolRelatedIds.size > 0) {
              rStats.set(symbol, {
                  netProfit: symbolNetTotal,
                  grossProfit: symbolGrossTotal,
                  totalLoss: symbolLossTotal,
                  hedgeCount: symbolHedgeTotalCount,
                  lastStopLossTime: symbolCycleLastStopLossTime
              });
              rRelatedIdsMap.set(symbol, recoverySymbolRelatedIds);
              rTotal += symbolNetTotal;
          }
      });
      
      return { 
          everHedgedIds: ids, 
          recoveryStats: { map: rStats, total: rTotal, summaries: rSummaries, relatedIdsMap: rRelatedIdsMap },
          activeHedgeStats: { map: aStats, totalLoss: aTotalLoss, summaries: aSummaries, relatedIdsMap: aRelatedIdsMap }
      };
  }, [tradeLogs, positions, startTime, endTime]);

  // --- 1. OVERVIEW STATISTICS (Strictly based on User Requirements) ---
  const overviewStats = useMemo(() => {
      const startMs = startTime ? new Date(startTime).getTime() : 0;
      const endMs = endTime ? new Date(endTime).getTime() : Infinity;

      const filteredTradeLogs = tradeLogs.filter(l => {
          const logTime = l.exit_timestamp || l.entry_timestamp;
          return logTime >= startMs && logTime <= endMs;
      });

      const filteredPositions = positions.filter(p => {
          return p.entryTime >= startMs && p.entryTime <= endMs;
      });

      // A. 未对冲盈利 (Unhedged Profit) - Active, never hedged, PnL > 0
      const unhedgedWinPositions = filteredPositions.filter(p => !p.isHedged && p.unrealizedPnL > 0 && !everHedgedIds.has(p.entryId));
      const totalUnhedgedWin = unhedgedWinPositions.reduce((acc, p) => acc + p.unrealizedPnL, 0);

      // B. 未对冲亏损 (Unhedged Loss) - Active, never hedged, PnL < 0
      const unhedgedLossPositions = filteredPositions.filter(p => !p.isHedged && p.unrealizedPnL < 0 && !everHedgedIds.has(p.entryId));
      const totalUnhedgedLoss = unhedgedLossPositions.reduce((acc, p) => acc + p.unrealizedPnL, 0);

      // C. 常规止盈 (Regular Take Profit) - Closed, never hedged, Profit > 0 (excluding AI closes)
      const normalWinLogs = filteredTradeLogs.filter(l => {
          const isHedged = everHedgedIds.has(l.entry_id) || (l.parent_entry_id && everHedgedIds.has(l.parent_entry_id)) || l.is_hedge;
          const isAiClose = l.exit_reason?.includes('AI 智能') || l.exit_reason?.includes('AI智能') || l.exit_reason?.includes('AI逃顶') || l.exit_reason?.toUpperCase().includes('AI');
          return l.status === 'CLOSED' && !l.main_entry_id && (l.profit_usdt || 0) > 0 && !isHedged && !isAiClose;
      });
      const totalNormalWin = normalWinLogs.reduce((acc, l) => acc + (l.profit_usdt || 0), 0);

      // AI 智能止盈 (AI Smart Take Profit) - Closed, never hedged, Profit > 0 (AI closes)
      const aiWinLogs = filteredTradeLogs.filter(l => {
          const isHedged = everHedgedIds.has(l.entry_id) || (l.parent_entry_id && everHedgedIds.has(l.parent_entry_id)) || l.is_hedge;
          const isAiClose = l.exit_reason?.includes('AI 智能') || l.exit_reason?.includes('AI智能') || l.exit_reason?.includes('AI逃顶') || l.exit_reason?.toUpperCase().includes('AI');
          return l.status === 'CLOSED' && !l.main_entry_id && (l.profit_usdt || 0) > 0 && !isHedged && isAiClose;
      });
      const totalAiWin = aiWinLogs.reduce((acc, l) => acc + (l.profit_usdt || 0), 0);

      // C2. 常规止损 (Regular Stop Loss) - Closed, never hedged, Profit < 0
      const normalLossLogs = filteredTradeLogs.filter(l => {
          const isHedged = everHedgedIds.has(l.entry_id) || (l.parent_entry_id && everHedgedIds.has(l.parent_entry_id)) || l.is_hedge;
          return l.status === 'CLOSED' && !l.main_entry_id && (l.profit_usdt || 0) < 0 && !isHedged;
      });
      const totalNormalLoss = normalLossLogs.reduce((acc, l) => acc + (l.profit_usdt || 0), 0);

      // G. 当前盈亏 (Current PnL) - All active positions
      const totalCurrentPnL = filteredPositions.reduce((acc, p) => acc + p.unrealizedPnL, 0);

      // D. 负债对冲止损 (Debt Hedging Stop Loss) - Only losses from ACTIVE hedge cycles
      const totalDebt = activeHedgeStats.totalLoss;
      const debtCount = activeHedgeStats.summaries.reduce((acc, s) => acc + s.hedgeCount, 0);
      const totalRecovery = recoveryStats.total;

      // F. 对冲中 (Hedging In Progress)
      const activeHedgePairs = filteredPositions.filter(p => p.isHedged && !p.mainPositionId);
      const inProgressHedgeStats = activeHedgePairs.reduce((acc, mainPos) => {
          const hedgePos = filteredPositions.find(p => p.mainPositionId === mainPos.entryId);
          
          let pairProfit = 0;
          let pairLoss = 0;
          
          if (mainPos.unrealizedPnL > 0) pairProfit += mainPos.unrealizedPnL;
          else pairLoss += Math.abs(mainPos.unrealizedPnL);
          
          if (hedgePos) {
              if (hedgePos.unrealizedPnL > 0) pairProfit += hedgePos.unrealizedPnL;
              else pairLoss += Math.abs(hedgePos.unrealizedPnL);
          }

          const symbolAmpLoss = Math.max(
              mainPos.cumulativeAmputationLoss || 0,
              hedgePos ? (hedgePos.cumulativeAmputationLoss || 0) : 0
          );
          const debt = (mainPos.cumulativeHedgeLoss || 0) + symbolAmpLoss;
          const count = (mainPos.hedgeRetries || 0);
          
          return {
              profit: acc.profit + pairProfit,
              loss: acc.loss + pairLoss,
              debt: acc.debt + debt,
              count: acc.count + count
          };
      }, { profit: 0, loss: 0, debt: 0, count: 0 });

      return {
          totalUnhedgedWin,
          totalUnhedgedLoss,
          totalNormalWin,
          totalAiWin,
          totalNormalLoss,
          totalCurrentPnL,
          totalDebt: Math.abs(totalDebt), // Show as positive debt amount
          debtCount,
          totalRecovery,
          activeHedgeCount: activeHedgePairs.length,
          activeHedgeStats: inProgressHedgeStats
      };
  }, [positions, tradeLogs]);


  // --- 2. FILTER LOGIC ---
  const filteredLogs = useMemo(() => {
      const trimmedTerm = searchTerm.trim();
      const term = trimmedTerm.toLowerCase();
      const resolved = resolveSymbolFromInput(trimmedTerm);
      const normSearch = normalizeSymbol(resolved.symbol || trimmedTerm);
      const startMs = startTime ? new Date(startTime).getTime() : 0;
      const endMs = endTime ? new Date(endTime).getTime() : Infinity;
      
      // 1. Base Filter (Search Text & Time Range)
      let filtered = tradeLogs.filter(log => {
          let matchesTerm = true;
          if (trimmedTerm) {
              const logNorm = normalizeSymbol(log.symbol || '');
              const zhName = getCoinChineseName(log.symbol || '');
              // If searching by a coin symbol, strictly match the exact normalized coin symbol
              if (normSearch && logNorm === normSearch) {
                  matchesTerm = true;
              } else if (zhName && zhName.toLowerCase().includes(term)) {
                  matchesTerm = true;
              } else if (normSearch && !log.entry_id?.toLowerCase().includes(term)) {
                  // If term normalizes to a non-empty symbol and doesn't match entry_id, strictly reject
                  matchesTerm = false;
              } else {
                  matchesTerm = (log.symbol || '').toLowerCase().includes(term) ||
                      String(log.entry_id || '').toLowerCase().includes(term);
              }
          }
          
          if (!matchesTerm) return false;
          
          // Use exit_timestamp if available (for closed trades), else use entry_timestamp
          const logTime = log.status === 'CLOSED' ? (log.exit_timestamp || log.entry_timestamp) : log.entry_timestamp;
          return logTime >= startMs && logTime <= endMs;
      });

      // 2. Category Filter
      if (activeFilter !== 'ALL') {
          filtered = filtered.filter(log => {
              if (activeFilter === 'OPEN') return log.status === 'OPEN';
              if (activeFilter === 'WIN') return log.status === 'CLOSED' && (log.profit_usdt || 0) > 0;
              if (activeFilter === 'LOSS') return log.status === 'CLOSED' && (log.profit_usdt || 0) < 0;
              
              // HEDGE: Currently hedging trading pairs
              if (activeFilter === 'HEDGE') {
                  if (log.status !== 'OPEN') return false;
                  const pos = positions.find(p => p.entryId === log.entry_id || (normalizeSymbol(p.symbol) === normalizeSymbol(log.symbol) && p.side === log.direction));
                  // Show all positions involved in an active hedge (both main and hedge)
                  return pos ? pos.isHedged === true : false;
              }
              
                      // DEBT: Active hedge cycles with losses
              if (activeFilter === 'DEBT') {
                  if (selectedDebtId) {
                      const summary = activeHedgeStats.summaries.find(s => s.mainLog?.entry_id === selectedDebtId);
                      const selectedDebtLog = tradeLogs.find(l => l.entry_id === selectedDebtId);
                      const targetSymbol = selectedDebtLog?.symbol;
                      // 这里确保relatedIds包含的日志条目属于当前选中债务的币种
                      return summary ? (summary.relatedIds.has(log.entry_id) && (!targetSymbol || normalizeSymbol(log.symbol) === normalizeSymbol(targetSymbol))) : false;
                  } else {
                      return activeHedgeStats.summaries.some(s => s.mainLog?.entry_id === log.entry_id);
                  }
              }

              // RECOVERY: Finished unwinding with net profit
              if (activeFilter === 'RECOVERY') {
                  if (log.status !== 'CLOSED') return false;
                  
                  if (selectedRecoveryId) {
                      // Show all related logs for the selected recovery symbol
                      const mainLog = tradeLogs.find(l => l.entry_id === selectedRecoveryId);
                      if (mainLog) {
                          const sym = normalizeSymbol(mainLog.symbol);
                          const relatedIds = recoveryStats.relatedIdsMap.get(sym) || recoveryStats.relatedIdsMap.get(mainLog.symbol);
                          return relatedIds ? relatedIds.has(log.entry_id) : false;
                      }
                      return false;
                  } else {
                      // Only show the representative main entry log for each symbol
                      const summary = recoveryStats.summaries.find(s => s.mainLog?.entry_id === log.entry_id);
                      return !!summary;
                  }
              }

              // NORMAL_WIN: Never hedged, normal profit closed (excluding AI)
              if (activeFilter === 'NORMAL_WIN') {
                  const isHedged = everHedgedIds.has(log.entry_id) || (log.parent_entry_id && everHedgedIds.has(log.parent_entry_id)) || log.is_hedge;
                  const isAiClose = log.exit_reason?.includes('AI 智能') || log.exit_reason?.includes('AI智能') || log.exit_reason?.includes('AI逃顶') || log.exit_reason?.toUpperCase().includes('AI');
                  return !log.main_entry_id && log.status === 'CLOSED' && (log.profit_usdt || 0) > 0 && !isHedged && !isAiClose;
              }

              // AI_WIN: Never hedged, AI profit closed (specifically AI)
              if (activeFilter === 'AI_WIN') {
                  const isHedged = everHedgedIds.has(log.entry_id) || (log.parent_entry_id && everHedgedIds.has(log.parent_entry_id)) || log.is_hedge;
                  const isAiClose = log.exit_reason?.includes('AI 智能') || log.exit_reason?.includes('AI智能') || log.exit_reason?.includes('AI逃顶') || log.exit_reason?.toUpperCase().includes('AI');
                  return !log.main_entry_id && log.status === 'CLOSED' && (log.profit_usdt || 0) > 0 && !isHedged && isAiClose;
              }

              // NORMAL_LOSS: Never hedged, normal loss closed
              if (activeFilter === 'NORMAL_LOSS') {
                  const isHedged = everHedgedIds.has(log.entry_id) || (log.parent_entry_id && everHedgedIds.has(log.parent_entry_id)) || log.is_hedge;
                  return !log.main_entry_id && log.status === 'CLOSED' && (log.profit_usdt || 0) < 0 && !isHedged;
              }

              // UNHEDGED_WIN: Active, never hedged, PnL > 0
              if (activeFilter === 'UNHEDGED_WIN') {
                  const isHedged = everHedgedIds.has(log.entry_id) || (log.parent_entry_id && everHedgedIds.has(log.parent_entry_id)) || log.is_hedge;
                  if (log.status !== 'OPEN' || !!log.main_entry_id || isHedged) return false;
                  const pos = positions.find(p => p.entryId === log.entry_id || p.entryId === log.parent_entry_id || (normalizeSymbol(p.symbol) === normalizeSymbol(log.symbol) && p.side === log.direction));
                  return pos ? (pos.unrealizedPnL > 0 && !pos.isHedged) : ((log.profit_usdt || 0) > 0);
              }

              // UNHEDGED_LOSS: Active, never hedged, PnL < 0
              if (activeFilter === 'UNHEDGED_LOSS') {
                  const isHedged = everHedgedIds.has(log.entry_id) || (log.parent_entry_id && everHedgedIds.has(log.parent_entry_id)) || log.is_hedge;
                  if (log.status !== 'OPEN' || !!log.main_entry_id || isHedged) return false;
                  const pos = positions.find(p => p.entryId === log.entry_id || p.entryId === log.parent_entry_id || (normalizeSymbol(p.symbol) === normalizeSymbol(log.symbol) && p.side === log.direction));
                  return pos ? (pos.unrealizedPnL < 0 && !pos.isHedged) : ((log.profit_usdt || 0) < 0);
              }

              // NEW_OPEN: Active, never hedged
              if (activeFilter === 'NEW_OPEN') {
                  const isHedged = everHedgedIds.has(log.entry_id) || (log.parent_entry_id && everHedgedIds.has(log.parent_entry_id)) || log.is_hedge;
                  if (log.status !== 'OPEN' || !!log.main_entry_id || isHedged) return false;
                  const pos = positions.find(p => p.entryId === log.entry_id || p.entryId === log.parent_entry_id || (normalizeSymbol(p.symbol) === normalizeSymbol(log.symbol) && p.side === log.direction));
                  return pos ? !pos.isHedged : true;
              }

              if (activeFilter === 'LONG') {
                  // Find all main LONG positions
                  const mainLongIds = new Set(
                      tradeLogs
                          .filter(l => !l.main_entry_id && l.direction === PositionSide.LONG)
                          .map(l => l.entry_id)
                  );
                  // Include the main LONG position OR any hedge that belongs to a main LONG position
                  return (!log.main_entry_id && log.direction === PositionSide.LONG) || 
                         (!!log.main_entry_id && mainLongIds.has(log.main_entry_id));
              }
              if (activeFilter === 'SHORT') {
                  // Find all main SHORT positions
                  const mainShortIds = new Set(
                      tradeLogs
                          .filter(l => !l.main_entry_id && l.direction === PositionSide.SHORT)
                          .map(l => l.entry_id)
                  );
                  // Include the main SHORT position OR any hedge that belongs to a main SHORT position
                  return (!log.main_entry_id && log.direction === PositionSide.SHORT) || 
                         (!!log.main_entry_id && mainShortIds.has(log.main_entry_id));
              }
              return true;
          });
      }
      return filtered;
  }, [tradeLogs, searchTerm, activeFilter, positions, everHedgedIds, recoveryStats, activeHedgeStats]);

  // Grouped Data Calculation (Standard Logic)
  const groupedData = useMemo(() => {
      if (!isGroupedView) return [];

      const groups: Record<string, {
          symbol: string;
          count: number;
          totalPnL: number;
          winCount: number;
          lossCount: number;
          lastTime: number;
          latestLog?: TradeLog;
      }> = {};

      filteredLogs.forEach(log => {
          if (!groups[log.symbol]) {
              groups[log.symbol] = {
                  symbol: log.symbol,
                  count: 0,
                  totalPnL: 0,
                  winCount: 0,
                  lossCount: 0,
                  lastTime: 0,
                  latestLog: log
              };
          }
          const g = groups[log.symbol];
          g.count++;
          
          let pnl = log.profit_usdt || 0;
          if (log.status === 'OPEN') {
              const pos = positions.find(p => p.entryId === log.entry_id || (normalizeSymbol(p.symbol) === normalizeSymbol(log.symbol) && p.side === log.direction));
              if (pos) pnl = pos.unrealizedPnL;
          }
          g.totalPnL += pnl;

          if (log.status === 'CLOSED') {
             if (pnl > 0) g.winCount++;
             else g.lossCount++;
          }
          const time = log.exit_timestamp || log.entry_timestamp;
          if (time >= g.lastTime) {
              g.lastTime = time;
              g.latestLog = log;
          }
      });

      return Object.values(groups).sort((a, b) => {
          if (groupSortConfig.key === 'TIME') {
              return groupSortConfig.direction === 'DESC' ? b.lastTime - a.lastTime : a.lastTime - b.lastTime;
          } else {
              // AMOUNT
              const valA = (activeFilter === 'DEBT' || activeFilter === 'UNHEDGED_LOSS') ? Math.abs(a.totalPnL) : a.totalPnL;
              const valB = (activeFilter === 'DEBT' || activeFilter === 'UNHEDGED_LOSS') ? Math.abs(b.totalPnL) : b.totalPnL;
              return groupSortConfig.direction === 'DESC' ? valB - valA : valA - valB;
          }
      });
  }, [filteredLogs, isGroupedView, activeFilter, groupSortConfig]);

  // Sorted List Data (RAW 原始逐笔视图)
  const sortedFilteredLogs = useMemo(() => {
      if (viewMode !== 'RAW') return filteredLogs;
      let sorted = [...filteredLogs];
      sorted.sort((a, b) => {
          if (activeFilter === 'DEBT' && selectedDebtId) { 
              const timeA = a.exit_timestamp || a.entry_timestamp || 0;
              const timeB = b.exit_timestamp || b.entry_timestamp || 0;
              if (timeA !== timeB) return timeA - timeB; // ASC (oldest first)
              return a.entry_id.localeCompare(b.entry_id); // Stable secondary key
          }
          if (listSortConfig.key === 'TIME') {
              const timeA = a.exit_timestamp || a.entry_timestamp;
              const timeB = b.exit_timestamp || b.entry_timestamp;
              return listSortConfig.direction === 'DESC' ? timeB - timeA : timeA - timeB;
          } else {
              let pnlA = getAccurateLogPnL(a);
              if (a.status === 'OPEN') {
                  const posA = positions.find(p => p.entryId === a.entry_id || (normalizeSymbol(p.symbol) === normalizeSymbol(a.symbol) && p.side === a.direction));
                  if (posA) pnlA = posA.unrealizedPnL;
              }
              let pnlB = getAccurateLogPnL(b);
              if (b.status === 'OPEN') {
                  const posB = positions.find(p => p.entryId === b.entry_id || (normalizeSymbol(p.symbol) === normalizeSymbol(b.symbol) && p.side === b.direction));
                  if (posB) pnlB = posB.unrealizedPnL;
              }
              
              const valA = (activeFilter === 'DEBT' || activeFilter === 'UNHEDGED_LOSS') ? Math.abs(pnlA) : pnlA;
              const valB = (activeFilter === 'DEBT' || activeFilter === 'UNHEDGED_LOSS') ? Math.abs(pnlB) : pnlB;
              return listSortConfig.direction === 'DESC' ? valB - valA : valA - valB;
          }
      });
      return sorted;
  }, [filteredLogs, viewMode, activeFilter, listSortConfig, positions, selectedDebtId]);

  // 第二步：按仓位生命周期聚合折叠（将同一生命周期内的 开仓 + 防爆对冲 + 砍仓 + 补仓 + 平仓 聚合为 1 条主行，底层原始流水原样保留供详情展开）
  const lifecycleEntries = useMemo<LifecycleEntry[]>(() => {
      if (tradeLogs.length === 0) return [];

      const byEntryId = new Map<string, TradeLog>();
      tradeLogs.forEach(l => byEntryId.set(l.entry_id, l));

      const adj = new Map<string, Set<string>>();
      const addEdge = (a?: string, b?: string) => {
          if (!a || !b || a === b) return;
          if (!byEntryId.has(a) || !byEntryId.has(b)) return;
          if (!adj.has(a)) adj.set(a, new Set());
          if (!adj.has(b)) adj.set(b, new Set());
          adj.get(a)!.add(b);
          adj.get(b)!.add(a);
      };

      // 关联相同开仓时间戳/correlationId 的同币同向记录
      const openTimeAnchor = new Map<string, string>();
      const corrAnchor = new Map<string, string>();

      tradeLogs.forEach(l => {
          if (l.parent_entry_id) addEdge(l.entry_id, l.parent_entry_id);
          if (l.main_entry_id) addEdge(l.entry_id, l.main_entry_id);

          const normSym = normalizeSymbol(l.symbol);
          if (typeof l.correlationId === 'number' && l.correlationId > 0) {
              const cKey = `${normSym}_${l.correlationId}`;
              const existing = corrAnchor.get(cKey);
              if (existing) addEdge(l.entry_id, existing);
              else corrAnchor.set(cKey, l.entry_id);
          }

          if ((l.entry_timestamp || 0) > 0) {
              const tKey = `${normSym}_${l.direction}_${l.entry_timestamp}`;
              const existing = openTimeAnchor.get(tKey);
              if (existing) addEdge(l.entry_id, existing);
              else openTimeAnchor.set(tKey, l.entry_id);
          }
      });

      // 通过活跃持仓补全主-对冲双向关联
      positions.forEach(pos => {
          if (!pos.mainPositionId) return;
          const hedgeLog = tradeLogs.find(l => l.entry_id === pos.entryId || (normalizeSymbol(l.symbol) === normalizeSymbol(pos.symbol) && l.direction === pos.side && l.status === 'OPEN'));
          const mainLog = tradeLogs.find(l => l.entry_id === pos.mainPositionId || (normalizeSymbol(l.symbol) === normalizeSymbol(pos.symbol) && l.direction !== pos.side && l.status === 'OPEN'));
          if (hedgeLog && mainLog) addEdge(hedgeLog.entry_id, mainLog.entry_id);
      });

      const visited = new Set<string>();
      const components: TradeLog[][] = [];

      tradeLogs.forEach(startLog => {
          if (visited.has(startLog.entry_id)) return;
          const queue = [startLog.entry_id];
          visited.add(startLog.entry_id);
          const comp: TradeLog[] = [];
          while (queue.length > 0) {
              const curId = queue.shift()!;
              const curLog = byEntryId.get(curId);
              if (curLog) comp.push(curLog);
              const neighbors = adj.get(curId);
              if (neighbors) {
                  neighbors.forEach(nId => {
                      if (!visited.has(nId)) {
                          visited.add(nId);
                          queue.push(nId);
                      }
                  });
              }
          }
          if (comp.length > 0) components.push(comp);
      });

      return components.map(comp => {
          const sortedLogs = [...comp].sort((a, b) => (a.entry_timestamp || a.exit_timestamp || 0) - (b.entry_timestamp || b.exit_timestamp || 0));
          const mainOpenLog =
              sortedLogs.find(l => l.status === 'OPEN' && !isHedgeLogEntry(l) && !isCutLogEntry(l) && !isRefillLogEntry(l)) ||
              sortedLogs.find(l => !isHedgeLogEntry(l) && !isCutLogEntry(l) && !isRefillLogEntry(l)) ||
              sortedLogs[0];

          const normSym = normalizeSymbol(mainOpenLog.symbol);
          const cycleEntryIds = new Set(sortedLogs.map(l => l.entry_id));

          // 匹配当前仍存活的实盘/模拟持仓
          const activeLivePositions: Position[] = [];
          const seenPosIds = new Set<string>();
          sortedLogs.forEach(l => {
              if (l.status !== 'OPEN') return;
              const match = positions.find(p =>
                  p.entryId === l.entry_id ||
                  (normalizeSymbol(p.symbol) === normSym && p.side === l.direction && Math.abs((p.entryTime || 0) - (l.entry_timestamp || 0)) < 300000)
              );
              if (match && !seenPosIds.has(match.entryId)) {
                  seenPosIds.add(match.entryId);
                  activeLivePositions.push(match);
              }
          });
          // 也检查通过 mainPositionId 挂在该周期下的活跃对冲仓位
          positions.forEach(p => {
              if (p.mainPositionId && cycleEntryIds.has(p.mainPositionId) && !seenPosIds.has(p.entryId)) {
                  seenPosIds.add(p.entryId);
                  activeLivePositions.push(p);
              }
          });

          const isActiveCycle = activeLivePositions.length > 0;
          const hedgeLogs = sortedLogs.filter(isHedgeLogEntry);
          const cutLogs = sortedLogs.filter(isCutLogEntry);
          const refillLogs = sortedLogs.filter(isRefillLogEntry);
          const closedLogs = sortedLogs.filter(l => l.status === 'CLOSED');
          const hasHedgeInCycle =
              hedgeLogs.length > 0 ||
              cutLogs.length > 0 ||
              activeLivePositions.some(p => p.isHedged || !!p.mainPositionId) ||
              sortedLogs.some(l => everHedgedIds.has(l.entry_id) || l.exit_reason?.includes('对冲') || l.exit_reason?.includes('解套') || l.exit_reason?.includes('断臂'));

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

          const mainSideClosedLogs = closedLogs.filter(l => !isHedgeLogEntry(l) && l.direction === mainOpenLog.direction);
          const mainClosedCost = mainSideClosedLogs.reduce((sum, l) => sum + (l.cost_usdt || 0), 0);
          const activeMainPos = activeLivePositions.find(p => p.side === mainOpenLog.direction && !p.mainPositionId) || activeLivePositions[0];
          const activeMainCost = activeMainPos ? (activeMainPos.amount || 0) * (activeMainPos.entryPrice || 0) : 0;
          const costUsdt = Math.max(mainOpenLog.cost_usdt || 0, mainClosedCost, activeMainCost);

          const entryPrice = mainOpenLog.entry_price || 0;
          const fullMainCloses = mainSideClosedLogs.filter(l => !isCutLogEntry(l) && !isRefillLogEntry(l));
          const latestClosedLog = fullMainCloses[fullMainCloses.length - 1] || mainSideClosedLogs[mainSideClosedLogs.length - 1] || closedLogs[closedLogs.length - 1];
          const exitPrice = isActiveCycle
              ? (activeMainPos?.markPrice || activeMainPos?.entryPrice || entryPrice)
              : (latestClosedLog?.exit_price || latestClosedLog?.entry_price || entryPrice);

          const entryTimestamp = Math.min(...sortedLogs.map(l => l.entry_timestamp || l.exit_timestamp || Date.now()).filter(t => t > 0));
          const exitTimestamp = !isActiveCycle
              ? Math.max(...sortedLogs.map(l => l.exit_timestamp || l.entry_timestamp || 0))
              : undefined;

          const roePercent = costUsdt > 0 ? (netProfit / costUsdt) * 100 : 0;
          const isAiClose = closedLogs.some(l => l.exit_reason?.includes('AI 智能') || l.exit_reason?.includes('AI智能') || l.exit_reason?.includes('AI逃顶') || l.exit_reason?.toUpperCase().includes('AI'));
          const collapsedPhantomCount = sortedLogs.reduce((acc, l) => acc + (collapsedCountByLogId.get(l.entry_id) || 0), 0);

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

          // 合并事件时间轴去重按时间升序排列，便于详情抽屉一并审计
          const mergedEventsMap = new Map<string, any>();
          sortedLogs.forEach(l => {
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
              timeframe: mainOpenLog.timeframe || sortedLogs.find(l => l.timeframe)?.timeframe,
              entryTimestamp,
              exitTimestamp,
              isActiveCycle,
              hasHedgeInCycle,
              isAiClose,
              entryPrice,
              exitPrice,
              costUsdt,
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
              cycleLogs: sortedLogs
          };
      });
  }, [tradeLogs, positions, everHedgedIds, collapsedCountByLogId]);

  const filteredLifecycleEntries = useMemo(() => {
      const trimmedTerm = searchTerm.trim();
      const term = trimmedTerm.toLowerCase();
      const resolved = resolveSymbolFromInput(trimmedTerm);
      const normSearch = normalizeSymbol(resolved.symbol || trimmedTerm);
      const startMs = startTime ? new Date(startTime).getTime() : 0;
      const endMs = endTime ? new Date(endTime).getTime() : Infinity;

      const filtered = lifecycleEntries.filter(entry => {
          if (trimmedTerm) {
              const logNorm = normalizeSymbol(entry.symbol || '');
              const zhName = getCoinChineseName(entry.symbol || '');
              const matchesId = entry.cycleLogs.some(l => String(l.entry_id || '').toLowerCase().includes(term) || String(l.binance_order_id || '').toLowerCase().includes(term));
              if (normSearch && logNorm === normSearch) {
                  // exact symbol match
              } else if (zhName && zhName.toLowerCase().includes(term)) {
                  // chinese name match
              } else if (matchesId) {
                  // entry id or order id match
              } else if (normSearch) {
                  return false;
              } else if (!(entry.symbol || '').toLowerCase().includes(term)) {
                  return false;
              }
          }

          const refTime = !entry.isActiveCycle ? (entry.exitTimestamp || entry.entryTimestamp) : entry.entryTimestamp;
          if (refTime < startMs || refTime > endMs) return false;

          if (activeFilter === 'ALL') return true;
          if (activeFilter === 'OPEN') return entry.isActiveCycle;
          if (activeFilter === 'WIN') return !entry.isActiveCycle && entry.netProfit > 0;
          if (activeFilter === 'LOSS') return !entry.isActiveCycle && entry.netProfit < 0;
          if (activeFilter === 'HEDGE') return entry.isActiveCycle && entry.hasHedgeInCycle;
          if (activeFilter === 'DEBT' && selectedDebtId) {
              const summary = activeHedgeStats.summaries.find(s => s.mainLog?.entry_id === selectedDebtId);
              return summary ? entry.cycleLogs.some(l => summary.relatedIds.has(l.entry_id)) : false;
          }
          if (activeFilter === 'RECOVERY' && selectedRecoveryId) {
              const mainLog = tradeLogs.find(l => l.entry_id === selectedRecoveryId);
              if (!mainLog) return false;
              const relatedIds = recoveryStats.relatedIdsMap.get(normalizeSymbol(mainLog.symbol)) || recoveryStats.relatedIdsMap.get(mainLog.symbol);
              return relatedIds ? entry.cycleLogs.some(l => relatedIds.has(l.entry_id)) : false;
          }
          if (activeFilter === 'NORMAL_WIN') return !entry.isActiveCycle && !entry.hasHedgeInCycle && entry.netProfit > 0 && !entry.isAiClose;
          if (activeFilter === 'AI_WIN') return !entry.isActiveCycle && !entry.hasHedgeInCycle && entry.netProfit > 0 && entry.isAiClose;
          if (activeFilter === 'NORMAL_LOSS') return !entry.isActiveCycle && !entry.hasHedgeInCycle && entry.netProfit < 0;
          if (activeFilter === 'UNHEDGED_WIN') return entry.isActiveCycle && !entry.hasHedgeInCycle && entry.netProfit > 0;
          if (activeFilter === 'UNHEDGED_LOSS') return entry.isActiveCycle && !entry.hasHedgeInCycle && entry.netProfit < 0;
          if (activeFilter === 'NEW_OPEN') return entry.isActiveCycle && !entry.hasHedgeInCycle;
          if (activeFilter === 'LONG') return entry.direction === PositionSide.LONG;
          if (activeFilter === 'SHORT') return entry.direction === PositionSide.SHORT;
          return true;
      });

      filtered.sort((a, b) => {
          if (listSortConfig.key === 'TIME') {
              const tA = a.exitTimestamp || a.entryTimestamp;
              const tB = b.exitTimestamp || b.entryTimestamp;
              return listSortConfig.direction === 'DESC' ? tB - tA : tA - tB;
          }
          const valA = (activeFilter === 'DEBT' || activeFilter === 'UNHEDGED_LOSS') ? Math.abs(a.netProfit) : a.netProfit;
          const valB = (activeFilter === 'DEBT' || activeFilter === 'UNHEDGED_LOSS') ? Math.abs(b.netProfit) : b.netProfit;
          return listSortConfig.direction === 'DESC' ? valB - valA : valA - valB;
      });

      return filtered;
  }, [lifecycleEntries, searchTerm, startTime, endTime, activeFilter, listSortConfig, selectedDebtId, selectedRecoveryId, activeHedgeStats, recoveryStats, tradeLogs]);

  // 🛡️ [DOM 节点防爆与分页截流]: 默认初始渲染前 60 条记录，向下滚动或点击按钮加载更多，杜绝海量 DOM 节点压垮浏览器
  const [displayLimit, setDisplayLimit] = useState(60);

  useEffect(() => {
      setDisplayLimit(60);
  }, [activeFilter, searchTerm, startTime, endTime, viewMode, selectedDebtId, selectedRecoveryId]);

  const visibleSortedLogs = useMemo(() => {
      return sortedFilteredLogs.slice(0, displayLimit);
  }, [sortedFilteredLogs, displayLimit]);

  const visibleLifecycleEntries = useMemo(() => {
      return filteredLifecycleEntries.slice(0, displayLimit);
  }, [filteredLifecycleEntries, displayLimit]);

  const renderJson = (data: any) => {
      return (
          <pre className="bg-slate-950 p-3 rounded border border-slate-700 text-[10px] font-mono text-emerald-300 overflow-x-auto">
              {JSON.stringify(data, null, 2)}
          </pre>
      );
  };

  const getDuration = (start: number, end?: number) => {
      if (!start) return '-';
      const endTime = end || Date.now();
      const ms = Math.max(0, endTime - start);
      const sec = Math.floor(ms / 1000);
      if (sec < 60) return `${sec}秒`;
      const min = Math.floor(sec / 60);
      if (min < 60) return `${min}分 ${sec % 60}秒`;
      const hr = Math.floor(min / 60);
      return `${hr}时 ${min % 60}分`;
  };

  const formatTimeframe = (tf?: string) => {
      if (!tf) return '-';
      const map: Record<string, string> = {
          '1m': '1分钟',
          '3m': '3分钟',
          '5m': '5分钟',
          '15m': '15分钟',
          '30m': '30分钟',
          '1h': '1小时',
          '2h': '2小时',
          '4h': '4小时',
          '6h': '6小时',
          '8h': '8小时',
          '12h': '12小时',
          '1d': '1天',
          '3d': '3天',
          '1w': '1周',
          '1M': '1月'
      };
      const key = tf.toLowerCase();
      if (map[key]) return map[key];
      
      if (tf.endsWith('m')) return tf.replace('m', '分钟');
      if (tf.endsWith('h') || tf.endsWith('H')) return tf.replace(/[hH]/, '小时');
      if (tf.endsWith('d') || tf.endsWith('D')) return tf.replace(/[dD]/, '天');
      if (tf.endsWith('w') || tf.endsWith('W')) return tf.replace(/[wW]/, '周');
      
      return tf;
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-4">
      <div className="bg-slate-900 border border-slate-700 rounded-lg shadow-2xl w-full max-w-6xl max-h-[90vh] flex flex-col">
        {/* Header */}
        <div className="flex flex-col gap-4 p-4 border-b border-slate-800 bg-slate-950 rounded-t-lg">
            <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                    <div className="p-2 bg-indigo-900/30 rounded-full text-indigo-400 border border-indigo-500/30">
                        <FileText size={20} />
                    </div>
                    <div>
                        <h2 className="text-lg font-bold text-white">交易日志</h2>
                        <div className="flex items-center gap-2 text-xs text-slate-500 flex-wrap">
                            <span>{viewMode === 'LIFECYCLE' ? `共 ${lifecycleEntries.length} 轮周期 (${tradeLogs.length} 条流水)` : `共 ${tradeLogs.length} 条记录`}</span>
                            <span className="text-slate-700">|</span>
                            <span>{activeFilter === 'DEBT' ? '只显示负债来源' : activeFilter === 'RECOVERY' ? '只显示回血来源' : (viewMode === 'LIFECYCLE' ? '生命周期合并视图' : viewMode === 'RAW' ? '原始逐笔流水视图' : '币种分组汇总')}</span>
                            {collapsedPhantomTotal > 0 && (
                                <span className="text-[10px] bg-amber-950/50 text-amber-300 border border-amber-500/30 px-1.5 py-0.5 rounded">
                                    已折叠 {collapsedPhantomTotal} 条无单号重复同步记录
                                </span>
                            )}
                        </div>
                    </div>
                </div>
                <div className="flex items-center gap-4">
                    <div className="relative">
                        <input 
                            type="text" 
                            placeholder="搜索币种/ID..." 
                            value={searchTerm}
                            onChange={(e) => handleSearchChange(e.target.value)}
                            className="bg-slate-800 border border-slate-700 rounded-full pl-8 pr-4 py-1.5 text-xs text-white focus:outline-none focus:border-indigo-500 w-48"
                        />
                        <Search size={12} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
                    </div>
                    {/* View Toggle: 周期合并 (默认) | 原始逐笔流水 | 币种分组 */}
                    <div className="flex bg-slate-800 rounded-full p-0.5 border border-slate-700 text-[11px] font-bold">
                        <button 
                            onClick={() => { setViewMode('LIFECYCLE'); setSelectedLog(null); setSelectedLifecycle(null); }}
                            className={`px-2.5 py-1 rounded-full transition-all flex items-center gap-1 ${viewMode === 'LIFECYCLE' ? 'bg-indigo-600 text-white shadow' : 'text-slate-400 hover:text-white'}`}
                            title="按仓位生命周期折叠合并开仓/对冲/砍补/平仓"
                        >
                            <Layers size={12} />
                            <span>周期合并</span>
                        </button>
                        <button 
                            onClick={() => { setViewMode('RAW'); setSelectedLifecycle(null); setSelectedLog(null); }}
                            className={`px-2.5 py-1 rounded-full transition-all flex items-center gap-1 ${viewMode === 'RAW' ? 'bg-slate-600 text-white shadow' : 'text-slate-400 hover:text-white'}`}
                            title="查看独立落库的原始逐笔开平仓/砍补明细"
                        >
                            <List size={12} />
                            <span>原始逐笔</span>
                        </button>
                        <button 
                            onClick={() => { setViewMode('GROUPED'); setSelectedLifecycle(null); setSelectedLog(null); }}
                            className={`p-1.5 rounded-full transition-all ${viewMode === 'GROUPED' ? 'bg-indigo-600 text-white shadow' : 'text-slate-400 hover:text-white'}`}
                            title="币种分组视图"
                        >
                            <LayoutGrid size={13} />
                        </button>
                    </div>
                    <div className="flex items-center gap-2">
                        {onRefresh && (
                            <button 
                                onClick={async () => {
                                    setIsRefreshing(true);
                                    try {
                                        await onRefresh();
                                    } finally {
                                        setTimeout(() => setIsRefreshing(false), 600);
                                    }
                                }} 
                                disabled={isRefreshing}
                                className={`p-1.5 bg-blue-900/20 hover:bg-blue-900/50 text-blue-400 border border-blue-500/20 rounded transition-colors flex items-center gap-1 text-xs font-bold ${isRefreshing ? 'opacity-70 cursor-not-allowed' : ''}`} 
                                title="主动同步币安最新开平仓流水 (包含手机APP与外部开仓)"
                            >
                                <RotateCcw size={14} className={isRefreshing ? 'animate-spin' : ''} />
                                <span className="hidden sm:inline">同步币安流水</span>
                            </button>
                        )}
                        {onClearHistory && (
                            <button onClick={onClearHistory} className="p-1.5 bg-red-900/20 hover:bg-red-900/50 text-red-400 border border-red-500/20 rounded transition-colors" title="清空所有历史记录">
                                <Trash2 size={14} />
                            </button>
                        )}
                        <button onClick={onClose} className="p-2 hover:bg-slate-800 rounded-full text-slate-400 hover:text-white">
                            <X size={20} />
                        </button>
                    </div>
                </div>
            </div>

            {/* Filter Bar */}
            <div className="flex flex-wrap items-center gap-3">
                <div className="flex flex-wrap items-center gap-2">
                    <FilterChip type="ALL" label="全部" icon={Layers} colorClass="bg-slate-700 text-white border-slate-500" activeFilter={activeFilter} handleFilterChange={handleFilterChange} />
                    <FilterChip type="NEW_OPEN" label="新开仓" icon={Activity} colorClass="bg-indigo-900/40 text-indigo-400 border-indigo-500/30" activeFilter={activeFilter} handleFilterChange={handleFilterChange} />
                    <FilterChip type="OPEN" label="全部开仓" icon={Activity} colorClass="bg-blue-900/40 text-blue-400 border-blue-500/30" activeFilter={activeFilter} handleFilterChange={handleFilterChange} />
                    <FilterChip type="UNHEDGED_WIN" label="未对冲盈利" icon={TrendingUp} colorClass="bg-emerald-900/40 text-emerald-400 border-emerald-500/30" activeFilter={activeFilter} handleFilterChange={handleFilterChange} />
                    <FilterChip type="UNHEDGED_LOSS" label="未对冲亏损" icon={TrendingDown} colorClass="bg-red-900/40 text-red-400 border-red-500/30" activeFilter={activeFilter} handleFilterChange={handleFilterChange} />
                    <FilterChip type="NORMAL_WIN" label="常规止盈" icon={Banknote} colorClass="bg-emerald-900/40 text-emerald-400 border-emerald-500/30" activeFilter={activeFilter} handleFilterChange={handleFilterChange} />
                    <FilterChip type="AI_WIN" label="AI智能止盈" icon={Brain} colorClass="bg-purple-900/40 text-purple-400 border-purple-500/30 font-black animate-pulse" activeFilter={activeFilter} handleFilterChange={handleFilterChange} />
                    <FilterChip type="NORMAL_LOSS" label="常规止损" icon={Banknote} colorClass="bg-red-900/40 text-red-400 border-red-500/30" activeFilter={activeFilter} handleFilterChange={handleFilterChange} />
                    <FilterChip type="DEBT" label="负债对冲止损" icon={Banknote} colorClass="bg-red-900/40 text-red-400 border-red-500/30" activeFilter={activeFilter} handleFilterChange={handleFilterChange} />
                    <FilterChip type="RECOVERY" label="解套对冲盈利" icon={RotateCcw} colorClass="bg-emerald-900/40 text-emerald-400 border-emerald-500/30" activeFilter={activeFilter} handleFilterChange={handleFilterChange} />
                    <FilterChip type="HEDGE" label="对冲中" icon={Shield} colorClass="bg-indigo-900/40 text-indigo-400 border-indigo-500/30" activeFilter={activeFilter} handleFilterChange={handleFilterChange} />
                </div>

                <div className="flex items-center gap-2 bg-slate-800/50 p-1.5 rounded-lg border border-slate-700/50">
                    <Clock size={14} className="text-slate-500 ml-1" />
                    <input 
                        type="datetime-local" 
                        value={startTime}
                        onChange={(e) => setStartTime(e.target.value)}
                        className="bg-transparent border-none text-[10px] text-slate-300 focus:outline-none w-32"
                    />
                    <span className="text-slate-600">-</span>
                    <input 
                        type="datetime-local" 
                        value={endTime}
                        onChange={(e) => setEndTime(e.target.value)}
                        className="bg-transparent border-none text-[10px] text-slate-300 focus:outline-none w-32"
                    />
                    {(startTime || endTime) && (
                        <button 
                            onClick={() => { setStartTime(''); setEndTime(''); }}
                            className="bg-slate-700 hover:bg-slate-600 text-slate-300 p-1 rounded-md transition-colors"
                        >
                            <RotateCcw size={10} />
                        </button>
                    )}
                </div>
                
                {/* 常态化返回及退出按钮组 */}
                <div className="flex items-center gap-2">
                    <button 
                        onClick={() => {
                            setSelectedLog(null);
                            setSelectedLifecycle(null);
                            handleFilterChange('ALL');
                        }}
                        className="flex items-center gap-1.5 px-4 py-1.5 rounded-full text-xs font-bold transition-all border border-slate-500/50 bg-slate-800 text-slate-100 hover:bg-slate-700 active:scale-95 shadow-lg"
                    >
                        <ArrowLeft size={14} />
                        <span>返回主页</span>
                    </button>
                    <button 
                        onClick={onClose}
                        className="flex items-center gap-1.5 px-4 py-1.5 rounded-full text-xs font-bold transition-all border border-red-500/50 bg-red-900/50 text-red-100 hover:bg-red-800/80 active:scale-95 shadow-lg"
                    >
                        <X size={14} />
                        <span>退出</span>
                    </button>
                </div>
                
                {/* Manual Return Button next to filters for sub-views */}
                {(activeFilter !== 'ALL' || selectedRecoveryId || selectedDebtId || selectedLog || selectedLifecycle) && (
                    <button 
                        onClick={() => {
                            if (selectedLog || selectedLifecycle) {
                                setSelectedLog(null);
                                setSelectedLifecycle(null);
                            } else if (selectedRecoveryId) {
                                setSelectedRecoveryId(null);
                                handleSearchChange('');
                            } else if (selectedDebtId) {
                                setSelectedDebtId(null);
                                handleSearchChange('');
                            } else {
                                handleFilterChange('ALL');
                                handleSearchChange('');
                            }
                        }}
                        className="flex items-center gap-1.5 px-4 py-1.5 rounded-full text-xs font-bold transition-all border border-indigo-500/50 bg-indigo-500/20 text-indigo-100 hover:bg-indigo-500/40 shadow-[0_0_15px_rgba(99,102,241,0.2)] active:scale-95 animate-pulse"
                    >
                        <ArrowLeft size={14} className="text-white" />
                        <span>返回上一级</span>
                    </button>
                )}
            </div>

            {/* Stats Summary Bar */}
            <div className="flex items-center gap-6 px-4 py-3 bg-slate-900/50 rounded border border-slate-800 text-xs overflow-x-auto whitespace-nowrap scrollbar-hide">
                <div className={`flex flex-col transition-all ${activeFilter === 'ALL' ? 'scale-105 ring-1 ring-indigo-500/30 bg-indigo-500/5 p-1 rounded' : 'opacity-70'}`}>
                    <span className="text-[10px] text-slate-500 font-bold uppercase flex items-center gap-1">
                        <Layers size={10} /> 当前盈亏
                    </span>
                    <span className={`font-mono font-bold text-sm ${overviewStats.totalCurrentPnL >= 0 ? 'text-emerald-500' : 'text-red-500'}`}>
                        {overviewStats.totalCurrentPnL > 0 ? '+' : ''}{overviewStats.totalCurrentPnL.toFixed(2)} U
                    </span>
                </div>
                <div className="h-6 w-px bg-slate-800"></div>
                <div className={`flex flex-col transition-all ${activeFilter === 'UNHEDGED_WIN' ? 'scale-105 ring-1 ring-emerald-500/30 bg-emerald-500/5 p-1 rounded' : 'opacity-70'}`}>
                    <span className="text-[10px] text-slate-500 font-bold uppercase flex items-center gap-1">
                        <TrendingUp size={10} /> 未对冲盈利
                    </span>
                    <span className="font-mono font-bold text-emerald-500 text-sm">+{overviewStats.totalUnhedgedWin.toFixed(2)} U</span>
                </div>
                <div className="h-6 w-px bg-slate-800"></div>
                <div className={`flex flex-col transition-all ${activeFilter === 'UNHEDGED_LOSS' ? 'scale-105 ring-1 ring-red-500/30 bg-red-500/5 p-1 rounded' : 'opacity-70'}`}>
                    <span className="text-[10px] text-slate-500 font-bold uppercase flex items-center gap-1">
                        <TrendingDown size={10} /> 未对冲亏损
                    </span>
                    <span className="font-mono font-bold text-red-500 text-sm">-{Math.abs(overviewStats.totalUnhedgedLoss).toFixed(2)} U</span>
                </div>
                <div className="h-6 w-px bg-slate-800"></div>
                <div className={`flex flex-col transition-all ${activeFilter === 'NORMAL_WIN' ? 'scale-105 ring-1 ring-emerald-500/30 bg-emerald-500/5 p-1 rounded' : 'opacity-70'}`}>
                    <span className="text-[10px] text-slate-500 font-bold uppercase flex items-center gap-1">
                        <Banknote size={10} /> 常规止盈
                    </span>
                    <span className="font-mono font-bold text-emerald-500 text-sm">+{overviewStats.totalNormalWin.toFixed(2)} U</span>
                </div>
                <div className="h-6 w-px bg-slate-800"></div>
                <div className={`flex flex-col transition-all ${activeFilter === 'AI_WIN' ? 'scale-105 ring-1 ring-purple-500/30 bg-purple-500/5 p-1 rounded animate-pulse' : 'opacity-70'}`}>
                    <span className="text-[10px] text-slate-500 font-bold uppercase flex items-center gap-1">
                        <Brain size={10} className="text-purple-400" /> AI智能止盈
                    </span>
                    <span className="font-mono font-bold text-purple-400 text-sm">+{overviewStats.totalAiWin.toFixed(2)} U</span>
                </div>
                <div className="h-6 w-px bg-slate-800"></div>
                <div className={`flex flex-col transition-all ${activeFilter === 'NORMAL_LOSS' ? 'scale-105 ring-1 ring-red-500/30 bg-red-500/5 p-1 rounded' : 'opacity-70'}`}>
                    <span className="text-[10px] text-slate-500 font-bold uppercase flex items-center gap-1">
                        <Banknote size={10} /> 常规止损
                    </span>
                    <span className="font-mono font-bold text-red-500 text-sm">-{Math.abs(overviewStats.totalNormalLoss).toFixed(2)} U</span>
                </div>
                <div className="h-6 w-px bg-slate-800"></div>
                <div className={`flex flex-col transition-all ${activeFilter === 'DEBT' ? 'scale-105 ring-1 ring-red-500/30 bg-red-500/5 p-1 rounded' : 'opacity-70'}`}>
                    <span className="text-[10px] text-slate-500 font-bold uppercase flex items-center gap-1">
                        <Banknote size={10} /> 负债对冲止损
                    </span>
                    <div className="flex items-center gap-2">
                        <span className="font-mono font-bold text-red-500 text-sm">{overviewStats.totalDebt.toFixed(2)} U</span>
                        <span className="text-[9px] bg-red-900/40 text-red-400 px-1 rounded border border-red-500/20">{overviewStats.debtCount}次</span>
                    </div>
                </div>
                <div className="h-6 w-px bg-slate-800"></div>
                <div className={`flex flex-col transition-all ${activeFilter === 'RECOVERY' ? 'scale-105 ring-1 ring-emerald-500/30 bg-emerald-500/5 p-1 rounded' : 'opacity-70'}`}>
                    <span className="text-[10px] text-slate-500 font-bold uppercase flex items-center gap-1">
                        <RotateCcw size={10} /> 解套对冲盈利
                    </span>
                    <span className="font-mono font-bold text-emerald-500 text-sm">+{overviewStats.totalRecovery.toFixed(2)} U</span>
                </div>
                <div className="h-6 w-px bg-slate-800"></div>
                <div className={`flex flex-col transition-all ${activeFilter === 'HEDGE' ? 'scale-105 ring-1 ring-indigo-500/30 bg-indigo-500/5 p-1 rounded' : 'opacity-70'}`}>
                    <span className="text-[10px] text-slate-500 font-bold uppercase flex items-center gap-1">
                        <Shield size={10} /> 对冲中
                    </span>
                    <div className="flex flex-col">
                        <div className="flex items-center gap-2">
                            <span className="font-mono font-bold text-emerald-400 text-[11px]">
                                +{overviewStats.activeHedgeStats.profit.toFixed(2)}
                            </span>
                            <span className="text-slate-600">/</span>
                            <span className="font-mono font-bold text-red-400 text-[11px]">
                                -{overviewStats.activeHedgeStats.loss.toFixed(2)}
                            </span>
                            <span className="text-[9px] bg-indigo-900/40 text-indigo-300 px-1 rounded border border-indigo-500/30">{overviewStats.activeHedgeCount}组</span>
                        </div>
                        <div className="text-[9px] text-amber-500 font-bold">
                            负债: {overviewStats.activeHedgeStats.debt.toFixed(2)} U ({overviewStats.activeHedgeStats.count}次)
                        </div>
                    </div>
                </div>
            </div>
        </div>

        {/* Content */}
        <div className="flex-1 overflow-hidden flex">
            {isGroupedView ? (
                 <div className="flex-1 overflow-y-auto">
                    <table className="w-full text-left text-sm text-slate-400">
                        <thead className="text-xs uppercase bg-slate-800/50 text-slate-500 sticky top-0 backdrop-blur-md z-10">
                            <tr>
                                <th className="px-4 py-3">#</th>
                                <th className="px-4 py-3">币种</th>
                                <th className="px-4 py-3 text-center">
                                    {activeFilter === 'DEBT' ? '止损次数' : '交易次数'}
                                </th>
                                <th 
                                    className="px-4 py-3 text-right cursor-pointer hover:text-white select-none group"
                                    onClick={() => setGroupSortConfig(p => ({ key: 'AMOUNT', direction: p.key === 'AMOUNT' && p.direction === 'DESC' ? 'ASC' : 'DESC' }))}
                                >
                                    <div className="flex items-center justify-end gap-1">
                                        {activeFilter === 'DEBT' ? '负债总额 (U)' : activeFilter === 'RECOVERY' ? '回血总额 (U)' : activeFilter === 'NORMAL_WIN' ? '止盈总额 (U)' : activeFilter === 'AI_WIN' ? 'AI智能止盈总额 (U)' : activeFilter === 'UNHEDGED_WIN' ? '盈利总额 (U)' : activeFilter === 'UNHEDGED_LOSS' ? '亏损总额 (U)' : '累计盈亏 (U)'}
                                        <span className={`text-[10px] ${groupSortConfig.key === 'AMOUNT' ? 'text-indigo-400' : 'text-slate-600 group-hover:text-slate-400'}`}>
                                            {groupSortConfig.key === 'AMOUNT' ? (groupSortConfig.direction === 'DESC' ? '↓' : '↑') : '↕'}
                                        </span>
                                    </div>
                                </th>
                                <th 
                                    className="px-4 py-3 text-right cursor-pointer hover:text-white select-none group"
                                    onClick={() => setGroupSortConfig(p => ({ key: 'TIME', direction: p.key === 'TIME' && p.direction === 'DESC' ? 'ASC' : 'DESC' }))}
                                >
                                    <div className="flex items-center justify-end gap-1">
                                        最近交易时间
                                        <span className={`text-[10px] ${groupSortConfig.key === 'TIME' ? 'text-indigo-400' : 'text-slate-600 group-hover:text-slate-400'}`}>
                                            {groupSortConfig.key === 'TIME' ? (groupSortConfig.direction === 'DESC' ? '↓' : '↑') : '↕'}
                                        </span>
                                    </div>
                                </th>
                                <th className="px-4 py-3 text-right">操作</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-800">
                            {groupedData.length === 0 && (
                                <tr><td colSpan={6} className="text-center py-10 text-slate-600">无数据</td></tr>
                            )}
                            {groupedData.map((group, idx) => (
                                <tr key={`${group.symbol}-${idx}`} className="hover:bg-slate-800/30 transition-colors">
                                    <td className="px-4 py-3 text-xs font-mono text-slate-600">{idx + 1}</td>
                                    <td className="px-4 py-3 font-bold text-slate-200">
                                        <div className="flex items-center gap-2">
                                            <span 
                                                className="cursor-pointer hover:text-indigo-400 transition-colors"
                                                onClick={() => (onOpenChart as any)?.(group.symbol, (group.latestLog as any)?.entry_price || (group.latestLog as any)?.entryPrice, (group.latestLog as any)?.entry_timestamp || (group.latestLog as any)?.entryTime, (group.latestLog as any)?.timeframe, (group.latestLog as any)?.direction || (group.latestLog as any)?.side)}
                                            >
                                                <span>{group.symbol}</span>
                                                {getCoinChineseName(group.symbol) && (
                                                    <span className="text-[11px] text-amber-300/80 font-normal ml-1">({getCoinChineseName(group.symbol)})</span>
                                                )}
                                            </span>
                                            {activeFilter === 'DEBT' && <Banknote size={12} className="text-red-400"/>}
                                            {activeFilter === 'RECOVERY' && <RotateCcw size={12} className="text-emerald-400"/>}
                                            <button 
                                                onClick={() => (onOpenChart as any)?.(group.symbol, (group.latestLog as any)?.entry_price || (group.latestLog as any)?.entryPrice, (group.latestLog as any)?.entry_timestamp || (group.latestLog as any)?.entryTime, (group.latestLog as any)?.timeframe, (group.latestLog as any)?.direction || (group.latestLog as any)?.side)}
                                                className="p-1 hover:bg-slate-700 rounded text-slate-500 hover:text-indigo-400 transition-all"
                                                title="查看K线"
                                            >
                                                <BarChart2 size={12} />
                                            </button>
                                        </div>
                                    </td>
                                    <td className="px-4 py-3 text-center">
                                        <span className="bg-slate-800 px-2 py-0.5 rounded text-xs font-mono text-white border border-slate-700">
                                            {group.count} 次
                                        </span>
                                    </td>
                                    <td className={`px-4 py-3 text-right font-mono font-bold text-base ${group.totalPnL >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                                        {group.totalPnL > 0 ? '+' : ''}{group.totalPnL.toFixed(2)} U
                                    </td>
                                    <td className="px-4 py-3 text-right text-xs text-slate-500 font-mono">
                                        {new Date(group.lastTime).toLocaleString()}
                                    </td>
                                    <td className="px-4 py-3 text-right">
                                        <button 
                                            onClick={() => {
                                                handleSearchChange(group.symbol);
                                                handleFilterChange('ALL');
                                                setViewMode('LIFECYCLE');
                                            }}
                                            className="p-1.5 bg-slate-800 hover:bg-indigo-600 text-slate-400 hover:text-white rounded transition-colors inline-flex items-center gap-1"
                                            title="查看流水"
                                        >
                                            <Clock size={14} />
                                            <span className="text-[10px] font-bold">查看流水</span>
                                        </button>
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                 </div>
             ) : (
                <div 
                    onScroll={(e) => {
                        const { scrollTop, scrollHeight, clientHeight } = e.currentTarget;
                        const activeTotalLen = (viewMode === 'LIFECYCLE' && !((activeFilter === 'RECOVERY' && !selectedRecoveryId) || (activeFilter === 'DEBT' && !selectedDebtId)))
                            ? filteredLifecycleEntries.length
                            : sortedFilteredLogs.length;
                        if (scrollHeight - scrollTop - clientHeight < 150 && displayLimit < activeTotalLen) {
                            setDisplayLimit(prev => Math.min(prev + 60, activeTotalLen));
                        }
                    }}
                    className={`flex-1 overflow-y-auto ${selectedLog ? 'w-2/3 border-r border-slate-800 hidden md:block' : 'w-full'}`}
                >
                    <table className="w-full text-left text-sm text-slate-400">
                                    <thead>
                                        <tr>
                                        {(activeFilter === 'RECOVERY' && !selectedRecoveryId) || (activeFilter === 'DEBT' && !selectedDebtId) ? (
                                            <>
                                                <th className="px-4 py-3 text-left text-xs font-bold text-slate-400 uppercase tracking-wider">币名</th>
                                                <th className="px-4 py-3 text-left text-xs font-bold text-slate-400 uppercase tracking-wider">
                                                    止损次数
                                                </th>
                                                <th className="px-4 py-3 text-left text-xs font-bold text-slate-400 uppercase tracking-wider">最后一次止损时间</th>
                                                {activeFilter === 'RECOVERY' ? (
                                                    <>
                                                        <th className="px-4 py-3 text-left text-xs font-bold text-slate-400 uppercase tracking-wider">对冲盈利总和</th>
                                                        <th className="px-4 py-3 text-left text-xs font-bold text-slate-400 uppercase tracking-wider">对冲止损总和</th>
                                                        <th className="px-4 py-3 text-left text-xs font-bold text-slate-400 uppercase tracking-wider">最终盈利</th>
                                                    </>
                                                ) : (
                                                    <>
                                                        <th className="px-4 py-3 text-left text-xs font-bold text-slate-400 uppercase tracking-wider">状态原因</th>
                                                        <th className="px-4 py-3 text-left text-xs font-bold text-slate-400 uppercase tracking-wider">当前对冲止损总和</th>
                                                    </>
                                                )}
                                                <th className="px-4 py-3 text-center text-xs font-bold text-slate-400 uppercase tracking-wider">操作</th>
                                            </>
                                        ) : (
                                            <>
                                                <th 
                                                    className="px-4 py-3 cursor-pointer hover:text-white select-none group"
                                                    onClick={() => setListSortConfig(p => ({ key: 'TIME', direction: p.key === 'TIME' && p.direction === 'DESC' ? 'ASC' : 'DESC' }))}
                                                >
                                                    <div className="flex items-center gap-1">
                                                        交易时间 / 类型
                                                        <span className={`text-[10px] ${listSortConfig.key === 'TIME' ? 'text-indigo-400' : 'text-slate-600 group-hover:text-slate-400'}`}>
                                                            {listSortConfig.key === 'TIME' ? (listSortConfig.direction === 'DESC' ? '↓' : '↑') : '↕'}
                                                        </span>
                                                    </div>
                                                </th>
                                                <th className="px-4 py-3">交易对</th>
                                                <th className="px-4 py-3">时间周期</th>
                                                <th className="px-4 py-3">方向/杠杆</th>
                                                <th className="px-4 py-3">开仓价值 (U)</th>
                                                <th className="px-4 py-3">开仓价</th>
                                                <th className="px-4 py-3">实时价/平仓价</th>
                                                <th 
                                                    className="px-4 py-3 cursor-pointer hover:text-white select-none group"
                                                    onClick={() => setListSortConfig(p => ({ key: 'AMOUNT', direction: p.key === 'AMOUNT' && p.direction === 'DESC' ? 'ASC' : 'DESC' }))}
                                                >
                                                    <div className="flex items-center gap-1">
                                                        盈亏(U) / ROE%
                                                        <span className={`text-[10px] ${listSortConfig.key === 'AMOUNT' ? 'text-indigo-400' : 'text-slate-600 group-hover:text-slate-400'}`}>
                                                            {listSortConfig.key === 'AMOUNT' ? (listSortConfig.direction === 'DESC' ? '↓' : '↑') : '↕'}
                                                        </span>
                                                    </div>
                                                </th>
                                            </>
                                        )}
                                            <th className="px-4 py-3">状态/原因</th>
                                            <th className="px-4 py-3 text-right">操作</th>
                                        </tr>
                                    </thead>
                        <tbody className="divide-y divide-slate-800">
                            {viewMode === 'LIFECYCLE' && !((activeFilter === 'RECOVERY' && !selectedRecoveryId) || (activeFilter === 'DEBT' && !selectedDebtId)) && (
                                <>
                                    {visibleLifecycleEntries.map((entry, idx) => {
                                        const isSelected = selectedLifecycle?.id === entry.id;
                                        return (
                                            <tr key={`lc-${entry.id}-${idx}`} className={`transition-colors ${isSelected ? 'bg-indigo-900/30' : 'hover:bg-slate-800/30'} ${entry.hasHedgeInCycle ? 'bg-indigo-900/10' : ''}`}>
                                                <td className="px-4 py-3 text-xs whitespace-nowrap text-slate-300 relative">
                                                    {entry.hasHedgeInCycle && <div className="absolute left-0 top-0 bottom-0 w-1 bg-indigo-500/60"></div>}
                                                    <div className="flex flex-col gap-1">
                                                        {entry.isActiveCycle ? (
                                                            <span className="font-bold text-emerald-300">{new Date(entry.entryTimestamp).toLocaleString()}</span>
                                                        ) : (
                                                            <>
                                                                <span className="font-bold text-red-300">{new Date(entry.exitTimestamp || entry.entryTimestamp).toLocaleString()}</span>
                                                                <span className="text-[10px] text-slate-500 font-mono">开: {new Date(entry.entryTimestamp).toLocaleString()}</span>
                                                            </>
                                                        )}
                                                        <div className="flex items-center gap-1.5 flex-wrap">
                                                            <span className={`text-[9px] px-1.5 py-0.5 rounded border font-bold ${entry.actionBadgeClass}`}>{entry.actionLabel}</span>
                                                            <span className="text-[9px] text-slate-500">持仓: {getDuration(entry.entryTimestamp, entry.isActiveCycle ? undefined : entry.exitTimestamp)}</span>
                                                        </div>
                                                    </div>
                                                </td>
                                                <td className="px-4 py-3 font-bold text-slate-200">
                                                    <div className="flex items-center gap-2">
                                                        <span
                                                            className="cursor-pointer hover:text-indigo-400 transition-colors"
                                                            onClick={() => (onOpenChart as any)?.(entry.symbol, entry.entryPrice, entry.entryTimestamp, entry.timeframe, entry.direction)}
                                                        >
                                                            <span>{entry.symbol}</span>
                                                            {getCoinChineseName(entry.symbol) && (
                                                                <span className="text-[11px] text-amber-300/80 font-normal ml-1">({getCoinChineseName(entry.symbol)})</span>
                                                            )}
                                                        </span>
                                                        <button
                                                            onClick={(e) => { e.stopPropagation(); handleSearchChange(entry.symbol); handleFilterChange('ALL'); setViewMode('RAW'); }}
                                                            className="p-1 hover:bg-slate-700 rounded text-slate-500 hover:text-blue-400 transition-all"
                                                            title="切换原始逐笔流水"
                                                        >
                                                            <Clock size={12} />
                                                        </button>
                                                    </div>
                                                    <div className="flex items-center gap-1.5 flex-wrap mt-1">
                                                        <span className="text-[10px] bg-slate-800 text-slate-300 px-1.5 py-0.5 rounded border border-slate-700 font-normal">
                                                            已合并 {entry.cycleLogs.length} 笔明细
                                                        </span>
                                                        {entry.hedgeCount > 0 && <span className="text-[9px] bg-purple-900/40 text-purple-300 px-1 py-0.5 rounded border border-purple-500/30 font-normal">对冲×{entry.hedgeCount}</span>}
                                                        {entry.cutCount > 0 && <span className="text-[9px] bg-orange-900/40 text-orange-300 px-1 py-0.5 rounded border border-orange-500/30 font-normal">砍仓×{entry.cutCount}</span>}
                                                        {entry.refillCount > 0 && <span className="text-[9px] bg-blue-900/40 text-blue-300 px-1 py-0.5 rounded border border-blue-500/30 font-normal">补仓×{entry.refillCount}</span>}
                                                    </div>
                                                </td>
                                                <td className="px-4 py-3">
                                                    {entry.timeframe ? (
                                                        <button
                                                            onClick={() => (onOpenChart as any)?.(entry.symbol, entry.entryPrice, entry.entryTimestamp, entry.timeframe, entry.direction)}
                                                            className="px-2 py-1 bg-indigo-900/30 text-indigo-400 rounded border border-indigo-500/30 text-xs font-bold hover:bg-indigo-600 hover:text-white transition-all flex items-center gap-1"
                                                        >
                                                            <BarChart2 size={12} />
                                                            {formatTimeframe(entry.timeframe)}
                                                        </button>
                                                    ) : (
                                                        <span className="text-slate-600">-</span>
                                                    )}
                                                </td>
                                                <td className={`px-4 py-3 text-xs ${entry.direction === PositionSide.LONG ? 'text-emerald-400' : 'text-red-400'}`}>
                                                    <div className="font-bold">{entry.direction}</div>
                                                    {entry.hasHedgeInCycle && (
                                                        <span className="inline-flex items-center gap-0.5 mt-1 px-1.5 py-0.5 rounded bg-indigo-900/30 text-indigo-300 border border-indigo-500/30 text-[9px] font-bold">
                                                            <Shield size={8} /> 对冲周期
                                                        </span>
                                                    )}
                                                </td>
                                                <td className="px-4 py-3 text-xs font-mono">
                                                    <div className="font-bold text-slate-200">{entry.costUsdt.toFixed(2)} U</div>
                                                    {entry.collapsedPhantomCount > 0 && (
                                                        <div className="text-[9px] text-amber-400/80 mt-0.5 font-sans">已过滤{entry.collapsedPhantomCount}条重复同步</div>
                                                    )}
                                                </td>
                                                <td className="px-4 py-3 font-mono text-xs">{entry.entryPrice > 0 ? entry.entryPrice.toFixed(8) : '-'}</td>
                                                <td className="px-4 py-3 font-mono text-xs text-slate-300">{entry.exitPrice > 0 ? entry.exitPrice.toFixed(8) : '-'}</td>
                                                <td className={`px-4 py-3 font-mono font-bold ${entry.netProfit >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                                                    <div className="flex flex-col items-start gap-0.5">
                                                        <div className="text-xs whitespace-nowrap">
                                                            {entry.isActiveCycle ? '周期净值: ' : (entry.netProfit >= 0 ? '净盈利: ' : '净亏损: ')}
                                                            {entry.netProfit > 0 ? '+' : ''}{entry.netProfit.toFixed(2)} U
                                                        </div>
                                                        {entry.hasHedgeInCycle && (entry.grossProfit > 0 || entry.totalLoss > 0) && (
                                                            <div className="text-[10px] font-normal text-slate-400 whitespace-nowrap">
                                                                <span className="text-emerald-500">+{entry.grossProfit.toFixed(2)}</span>
                                                                <span className="mx-1">/</span>
                                                                <span className="text-red-400">-{entry.totalLoss.toFixed(2)}</span>
                                                            </div>
                                                        )}
                                                        <div className={`text-[10px] font-normal ${entry.roePercent >= 0 ? 'text-emerald-600' : 'text-red-600'}`}>
                                                            ROE: {entry.roePercent > 0 ? '+' : ''}{entry.roePercent.toFixed(2)}%
                                                        </div>
                                                    </div>
                                                </td>
                                                <td className="px-4 py-3 text-xs">
                                                    <div className="flex flex-col gap-1">
                                                        <span className="text-slate-300 bg-slate-800/60 px-1.5 py-0.5 rounded border border-slate-700/60 font-medium max-w-[240px] truncate" title={entry.reasonSummary}>
                                                            {entry.reasonSummary || '-'}
                                                        </span>
                                                        {entry.isActiveCycle ? (
                                                            <span className="text-[9px] text-indigo-300 font-medium">【进行中周期】</span>
                                                        ) : (
                                                            <span className="text-[9px] text-emerald-400 font-medium">【已完结周期】</span>
                                                        )}
                                                    </div>
                                                </td>
                                                <td className="px-4 py-3 text-right">
                                                    <button
                                                        onClick={() => {
                                                            setSelectedLifecycle(entry);
                                                            setSelectedLog(entry.representativeLog);
                                                        }}
                                                        className="text-indigo-400 hover:text-indigo-300 text-xs flex items-center gap-1 ml-auto"
                                                    >
                                                        详情 <ArrowRight size={12} />
                                                    </button>
                                                </td>
                                            </tr>
                                        );
                                    })}
                                    {filteredLifecycleEntries.length === 0 && (
                                        <tr><td colSpan={10} className="text-center py-10 text-slate-600">没有符合筛选条件的周期记录</td></tr>
                                    )}
                                </>
                            )}
                            {(viewMode === 'RAW' || (activeFilter === 'RECOVERY' && !selectedRecoveryId) || (activeFilter === 'DEBT' && !selectedDebtId)) && visibleSortedLogs.map((log, idx) => {
                                const isSafeClear = log.exit_reason?.includes('防爆安全') || log.exit_reason?.includes('解套');
                                const prevLog = visibleSortedLogs[idx - 1];
                                const nextLog = visibleSortedLogs[idx + 1];
                                const isGrouped = selectedRecoveryId && isSafeClear && (
                                    (prevLog && (prevLog.main_entry_id === log.entry_id || prevLog.parent_entry_id === log.entry_id || prevLog.entry_id === log.main_entry_id || prevLog.entry_id === log.parent_entry_id)) || 
                                    (nextLog && (nextLog.main_entry_id === log.entry_id || nextLog.parent_entry_id === log.entry_id || nextLog.entry_id === log.main_entry_id || nextLog.entry_id === log.parent_entry_id))
                                );
                                const safeEntryId = log.entry_id || 'id';
                                const safeTime = isNaN(Number(log.exit_timestamp)) ? (isNaN(Number(log.entry_timestamp)) ? idx : log.entry_timestamp) : log.exit_timestamp;
                                const uniqueKey = `log-${safeEntryId}-${log.status || 'status'}-${safeTime}-${idx}`;
                                
                                const activePos = log.status === 'OPEN'
                                    ? positions.find(p => p.entryId === log.entry_id || (normalizeSymbol(p.symbol) === normalizeSymbol(log.symbol) && p.side === log.direction && (p.amount || 0) > 0.0001 && Math.abs((p.entryTime || 0) - log.entry_timestamp) < 300000))
                                    : undefined;
                                const currentPrice = activePos ? activePos.markPrice : (log.exit_price || log.entry_price || 0);
                                const rawRealizedPnL = log.profit_usdt || 0;
                                const realizedPnLPct = log.profit_percent || 0;

                                // 🔒【真实盈亏核算对齐】优先按真实持仓成本 (cost_usdt) 与收益率 (profit_percent) 核算最终 USDT 盈亏
                                // 彻底解决交易所回报单笔 realizedPnl 偏差导致列表误显 0.94U 而实际应为 7.28U 的显示矛盾
                                const realizedPnL = (() => {
                                    const cost = log.cost_usdt || 0;
                                    if (cost > 0 && realizedPnLPct !== undefined && isFinite(realizedPnLPct) && Math.abs(realizedPnLPct) > 0) {
                                        const expectedPnl = cost * (realizedPnLPct / 100);
                                        if (Math.abs(expectedPnl - rawRealizedPnL) > 0.3) {
                                            return expectedPnl;
                                        }
                                    } else if (cost > 0 && log.entry_price && log.exit_price && log.entry_price > 0) {
                                        const isLongSide = log.direction === PositionSide.LONG || String(log.direction) === 'LONG';
                                        const pricePct = isLongSide
                                            ? ((log.exit_price - log.entry_price) / log.entry_price) * 100
                                            : ((log.entry_price - log.exit_price) / log.entry_price) * 100;
                                        const expectedPnl = cost * (pricePct / 100);
                                        if (Math.abs(expectedPnl - rawRealizedPnL) > 0.3) {
                                            return expectedPnl;
                                        }
                                    }
                                    return rawRealizedPnL;
                                })();

                                let recoveryInfo: { netProfit: number, grossProfit: number, totalLoss: number, hedgeCount: number, lastStopLossTime: number } | null = null;
                                if (activeFilter === 'RECOVERY' && !selectedRecoveryId) {
                                    const normSym = normalizeSymbol(log.symbol);
                                    recoveryInfo = recoveryStats.map.get(normSym) || recoveryStats.map.get(log.symbol) || null;
                                }

                                    if (activeFilter === 'RECOVERY' && !selectedRecoveryId) {
                                        if (!recoveryInfo) return null;
                                        return (
                                            <tr key={uniqueKey} className="hover:bg-slate-800/30 transition-colors border-b border-slate-800/50">
                                                <td className="px-4 py-4 font-bold text-slate-200 text-sm">
                                                    <div className="flex items-baseline gap-1">
                                                        <span>{log.symbol}</span>
                                                        {getCoinChineseName(log.symbol) && (
                                                            <span className="text-[11px] text-amber-300/80 font-normal">({getCoinChineseName(log.symbol)})</span>
                                                        )}
                                                    </div>
                                                </td>
                                                <td className="px-4 py-4 text-slate-300 font-mono">
                                                    <span className="bg-indigo-900/40 text-indigo-300 px-2 py-0.5 rounded border border-indigo-500/20">
                                                        {recoveryInfo.hedgeCount} 次
                                                    </span>
                                                </td>
                                                <td className="px-4 py-4 text-xs text-slate-500 font-mono">
                                                    {recoveryInfo.lastStopLossTime > 0 ? new Date(recoveryInfo.lastStopLossTime).toLocaleString() : '-'}
                                                </td>
                                                <td className="px-4 py-4 font-mono text-emerald-400 font-bold">
                                                    +{recoveryInfo.grossProfit.toFixed(2)} U
                                                </td>
                                                <td className="px-4 py-4 font-mono text-red-400 font-bold">
                                                    -{recoveryInfo.totalLoss.toFixed(2)} U
                                                </td>
                                                <td className={`px-4 py-4 font-mono font-bold text-lg ${recoveryInfo.netProfit >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                                                    {recoveryInfo.netProfit > 0 ? '+' : ''}{recoveryInfo.netProfit.toFixed(2)} U
                                                </td>
                                                <td className="px-4 py-4 text-center">
                                                    <div className="flex items-center justify-center gap-3">
                                                        <button 
                                                            onClick={(e) => { 
                                                                e.stopPropagation(); 
                                                                handleFilterChange('RECOVERY');
                                                                setSelectedRecoveryId(log.entry_id);
                                                                handleSearchChange(log.symbol); // Add search term to filter to symbol
                                                            }} 
                                                            className="p-2 bg-slate-800 hover:bg-slate-700 rounded-full text-slate-400 hover:text-blue-400 transition-all border border-slate-700" 
                                                            title="查看解套流水"
                                                        >
                                                            <Clock size={16} />
                                                        </button>
                                                        <button 
                                                            onClick={() => (onOpenChart as any)?.((log as any).symbol, (log as any).entry_price || (log as any).entryPrice, (log as any).entry_timestamp || (log as any).entryTime, (log as any).timeframe, (log as any).direction || (log as any).side)}
                                                            className="p-2 bg-slate-800 hover:bg-slate-700 rounded-full text-slate-400 hover:text-indigo-400 transition-all border border-slate-700" 
                                                            title="查看图表"
                                                        >
                                                            <BarChart2 size={16} />
                                                        </button>
                                                    </div>
                                                </td>
                                            </tr>
                                        );
                                    }

                                    if (activeFilter === 'DEBT' && !selectedDebtId) {
                                        const normSym = normalizeSymbol(log.symbol);
                                        const debtInfo = activeHedgeStats.map.get(normSym) || activeHedgeStats.map.get(log.symbol);
                                        if (!debtInfo) return null;
                                        return (
                                            <tr key={uniqueKey} className="hover:bg-slate-800/30 transition-colors border-b border-slate-800/50">
                                                <td className="px-4 py-4 font-bold text-slate-200 text-sm">
                                                    <div className="flex items-baseline gap-1">
                                                        <span>{log.symbol}</span>
                                                        {getCoinChineseName(log.symbol) && (
                                                            <span className="text-[11px] text-amber-300/80 font-normal">({getCoinChineseName(log.symbol)})</span>
                                                        )}
                                                    </div>
                                                </td>
                                                <td className="px-4 py-4 text-slate-300 font-mono">
                                                    <span className="bg-indigo-900/40 text-indigo-300 px-2 py-0.5 rounded border border-indigo-500/20">
                                                        {debtInfo.hedgeCount} 次
                                                    </span>
                                                </td>
                                                <td className="px-4 py-4 text-xs text-slate-500 font-mono">
                                                    {debtInfo.lastStopLossTime > 0 ? new Date(debtInfo.lastStopLossTime).toLocaleString() : '-'}
                                                </td>
                                                <td className="px-4 py-4 text-xs text-slate-400">
                                                    <div className="max-w-[200px] truncate" title={debtInfo.lastStopLossRule}>
                                                        {debtInfo.lastStopLossRule || '-'}
                                                    </div>
                                                </td>
                                                <td className="px-4 py-4 font-mono text-red-400 font-bold">
                                                    -{debtInfo.totalLoss.toFixed(2)} U
                                                </td>
                                                <td className="px-4 py-4 text-center">
                                                    <div className="flex items-center justify-center gap-3">
                                                        <button 
                                                            onClick={(e) => { 
                                                                e.stopPropagation(); 
                                                                handleFilterChange('DEBT');
                                                                setSelectedDebtId(log.entry_id);
                                                                handleSearchChange(log.symbol); // Add search term to filter to symbol
                                                            }} 
                                                            className="p-2 bg-slate-800 hover:bg-slate-700 rounded-full text-slate-400 hover:text-blue-400 transition-all border border-slate-700" 
                                                            title="查看对冲流水"
                                                        >
                                                            <Clock size={16} />
                                                        </button>
                                                        <button 
                                                            onClick={() => (onOpenChart as any)?.((log as any).symbol, (log as any).entry_price || (log as any).entryPrice, (log as any).entry_timestamp || (log as any).entryTime, (log as any).timeframe, (log as any).direction || (log as any).side)}
                                                            className="p-2 bg-slate-800 hover:bg-slate-700 rounded-full text-slate-400 hover:text-indigo-400 transition-all border border-slate-700" 
                                                            title="查看图表"
                                                        >
                                                            <BarChart2 size={16} />
                                                        </button>
                                                    </div>
                                                </td>
                                            </tr>
                                        );
                                    }

                                const isClosed = log.status === 'CLOSED';
                                const hasActivePosition = !isClosed && !!activePos;
                                const hasClosedLog = tradeLogs.some(l => 
                                    (l.entry_id === log.entry_id || (normalizeSymbol(l.symbol) === normalizeSymbol(log.symbol) && l.direction === log.direction && (l.exit_timestamp || 0) >= log.entry_timestamp)) && 
                                    l.status === 'CLOSED'
                                );
                                const isCompletedCycle = isClosed || (!hasActivePosition && hasClosedLog);

                                const isRefill = log.entry_id?.includes('_refill_') || log.entry_id?.includes('_dca_') || log.exit_reason?.includes('补仓') || log.exit_reason?.includes('加仓');
                                const isCut = !isRefill && (log.entry_id?.includes('_cut_') || log.exit_reason?.includes('砍仓') || log.exit_reason?.includes('减仓'));
                                const isClear = isClosed && !isCut && !isRefill && (
                                    log.exit_reason?.includes('清仓') || 
                                    log.exit_reason?.includes('解套') || 
                                    log.exit_reason?.includes('断臂') || 
                                    log.exit_reason?.includes('对冲') ||
                                    log.exit_reason?.includes('平仓') ||
                                    log.exit_reason?.includes('止盈') ||
                                    log.exit_reason?.includes('止损') ||
                                    log.status === 'CLOSED'
                                );

                                // 判定当前日志属于对冲仓位还是原仓位：
                                // 对冲仓位的核心特征：有 main_entry_id、或者 entry_id/is_hedge/exit_reason 明确属于防爆对冲单且非原仓位
                                const isHedgeSide = (
                                    log.is_hedge === true ||
                                    !!log.main_entry_id ||
                                    log.entry_id?.startsWith('HEDGE_') ||
                                    (log.events?.some(e => e.action?.includes('防爆对冲') && !e.action?.includes('原仓位'))) ||
                                    (log.exit_reason?.startsWith('防爆对冲') && !log.exit_reason?.includes('原仓位'))
                                ) && !(log.exit_reason?.includes('原仓位') || log.events?.some(e => e.action?.includes('原仓位') || e.action?.includes('实盘开仓') || e.action?.includes('主仓开仓')));

                                // 检查该币种在历史上或当前是否开启过防爆对冲
                                const normSym = normalizeSymbol(log.symbol);
                                const hasEverTriggeredHedge = tradeLogs.some(l => 
                                    normalizeSymbol(l.symbol) === normSym && 
                                    (!!l.main_entry_id || l.entry_id?.startsWith('HEDGE_') || l.is_hedge || l.exit_reason?.includes('对冲'))
                                ) || positions.some(p => 
                                    normalizeSymbol(p.symbol) === normSym && 
                                    (p.isHedged || !!p.mainPositionId || (p.hedgeRetries || 0) > 0)
                                );

                                // 计算当前币种自【最近一次新开仓】过后的对冲周期总盈利与总亏损（包含当次亏损）
                                const hedgeCycleStats = (() => {
                                    if (!hasEverTriggeredHedge) return null;
                                    
                                    // 1. 获取该币种所有的相关日志（按开仓时间升序排列）
                                    const symbolLogs = tradeLogs
                                        .filter(l => normalizeSymbol(l.symbol) === normSym)
                                        .sort((a, b) => (a.entry_timestamp || 0) - (b.entry_timestamp || 0));

                                    // 2. 找到最近一次【独立主仓新开仓】（非对冲单、无 main_entry_id、无 parent_entry_id，且在当前日志时间戳之前或等于当前日志）
                                    const currentLogTime = log.entry_timestamp || (log.exit_timestamp || 0);
                                    let latestNewOpenLog: TradeLog | undefined;

                                    for (let i = symbolLogs.length - 1; i >= 0; i--) {
                                        const l = symbolLogs[i];
                                        const lTime = l.entry_timestamp || (l.exit_timestamp || 0);
                                        if (lTime <= currentLogTime) {
                                            const isHedge = l.is_hedge === true || !!l.main_entry_id || l.entry_id?.startsWith('HEDGE_');
                                            const isCutOrRefill = l.entry_id?.includes('_cut_') || l.entry_id?.includes('_refill_') || !!l.parent_entry_id;
                                            if (!isHedge && !isCutOrRefill) {
                                                latestNewOpenLog = l;
                                                break;
                                            }
                                        }
                                    }

                                    // 统计起始时间戳（自最近一次新开仓以来）
                                    const startCycleTime = latestNewOpenLog ? (latestNewOpenLog.entry_timestamp || 0) : 0;

                                    // 3. 筛选自该次新开仓以来的所有平仓日志（只统计该轮生命周期，且不超过当前查看日志的时间）
                                    const cycleLogs = symbolLogs.filter(l => 
                                        l.status === 'CLOSED' &&
                                        (l.entry_timestamp || 0) >= startCycleTime &&
                                        (l.exit_timestamp || l.entry_timestamp || 0) <= (log.exit_timestamp || log.entry_timestamp || Infinity)
                                    );

                                    let grossProfit = 0;
                                    let totalLoss = 0;
                                    let hasCountedCurrentLoss = false;

                                    cycleLogs.forEach(l => {
                                        const p = getAccurateLogPnL(l);
                                        if (p > 0) {
                                            grossProfit += p;
                                        } else if (p < 0) {
                                            totalLoss += Math.abs(p);
                                            if (l.entry_id === log.entry_id) {
                                                hasCountedCurrentLoss = true;
                                            }
                                        }
                                    });

                                    // 4. 确保在计算总亏损时加上当次亏损（若当前日志本身是亏损且未被累计，或当前持仓产生当次浮亏）
                                    const currentRealized = realizedPnL;
                                    if (currentRealized < 0 && !hasCountedCurrentLoss) {
                                        totalLoss += Math.abs(currentRealized);
                                    } else if (!isClosed && activePos && (activePos.unrealizedPnL || 0) < 0) {
                                        // 运行中若有当次浮亏，也加上当次亏损
                                        totalLoss += Math.abs(activePos.unrealizedPnL);
                                    }

                                    const netProfit = grossProfit - totalLoss;
                                    return { grossProfit, totalLoss, netProfit };
                                })();

                                let actionLabel = '单仓位运行中';
                                let actionBadgeClass = 'bg-cyan-900/40 text-cyan-400 border-cyan-500/20';

                                if (isClosed) {
                                    if (isHedgeSide) {
                                        if (isCut) {
                                            actionLabel = '防爆对冲砍仓';
                                            actionBadgeClass = 'bg-orange-900/40 text-orange-400 border-orange-500/20';
                                        } else if (isRefill) {
                                            actionLabel = '防爆对冲补仓';
                                            actionBadgeClass = 'bg-blue-900/40 text-blue-400 border-blue-500/20';
                                        } else if (log.profit_usdt !== undefined && log.profit_usdt >= 0) {
                                            actionLabel = '防爆对冲盈利出局';
                                            actionBadgeClass = 'bg-emerald-900/40 text-emerald-400 border-emerald-500/20';
                                        } else {
                                            actionLabel = '防爆对冲清仓';
                                            actionBadgeClass = 'bg-emerald-900/40 text-emerald-400 border-emerald-500/20';
                                        }
                                    } else {
                                        // 原仓位链路
                                        if (isCut) {
                                            actionLabel = '原仓位砍仓';
                                            actionBadgeClass = 'bg-orange-900/40 text-orange-400 border-orange-500/20';
                                        } else if (isRefill) {
                                            actionLabel = '原仓位补仓';
                                            actionBadgeClass = 'bg-blue-900/40 text-blue-400 border-blue-500/20';
                                        } else if (hasEverTriggeredHedge) {
                                            const cycleIsNetLoss = (realizedPnL < 0) || (hedgeCycleStats ? hedgeCycleStats.netProfit < 0 : false);
                                            if (!cycleIsNetLoss) {
                                                actionLabel = '已解套盈利清仓';
                                                actionBadgeClass = 'bg-emerald-900/40 text-emerald-400 border-emerald-500/20';
                                            } else {
                                                actionLabel = '对冲后亏损清仓';
                                                actionBadgeClass = 'bg-red-900/40 text-red-400 border-red-500/20';
                                            }
                                        } else {
                                            actionLabel = (realizedPnL >= 0) ? '盈利平仓' : '止损平仓';
                                            actionBadgeClass = (realizedPnL >= 0) 
                                                ? 'bg-emerald-900/40 text-emerald-400 border-emerald-500/20' 
                                                : 'bg-red-900/40 text-red-400 border-red-500/20';
                                        }
                                    }
                                } else {
                                    // OPEN 状态
                                    if (isHedgeSide) {
                                        if (isRefill) {
                                            actionLabel = '防爆对冲补仓';
                                            actionBadgeClass = 'bg-blue-900/40 text-blue-400 border-blue-500/20';
                                        } else {
                                            actionLabel = '对冲运行中';
                                            actionBadgeClass = 'bg-purple-900/40 text-purple-400 border-purple-500/20';
                                        }
                                    } else {
                                        if (isRefill) {
                                            actionLabel = (log.entry_id?.includes('_dca_') || log.exit_reason?.includes('智能补仓')) ? '智能补仓' : '原仓位补仓';
                                            actionBadgeClass = 'bg-blue-900/40 text-blue-400 border-blue-500/20';
                                        } else if (hasEverTriggeredHedge) {
                                            // 开启对冲后，原新开仓标记明确展示为【对冲运行中】
                                            actionLabel = '对冲运行中';
                                            actionBadgeClass = 'bg-indigo-900/40 text-indigo-300 border-indigo-500/20';
                                        } else {
                                            actionLabel = '单仓位运行中';
                                            actionBadgeClass = 'bg-cyan-900/40 text-cyan-400 border-cyan-500/20';
                                        }
                                    }
                                }

                                return (
                                    <tr key={uniqueKey} className={`transition-colors ${selectedLog === log ? 'bg-indigo-900/30' : 'hover:bg-slate-800/30'} ${isGrouped ? 'bg-indigo-900/10' : ''} ${!!log.main_entry_id ? 'bg-blue-900/10' : ''} ${!!log.parent_entry_id ? 'bg-purple-900/10' : ''}`}>
                                        <td className="px-4 py-3 text-xs whitespace-nowrap text-slate-300 relative">
                                            {isGrouped && <div className="absolute left-0 top-0 bottom-0 w-1 bg-indigo-500/50"></div>}
                                            {!!log.main_entry_id && <div className="absolute left-1 top-0 bottom-0 w-1 bg-blue-500/50"></div>}
                                            {!!log.parent_entry_id && <div className="absolute left-2 top-0 bottom-0 w-1 bg-purple-500/50"></div>}
                                            {isClosed ? (
                                                <div className="flex flex-col gap-1">
                                                    <span className="font-bold text-red-300">{new Date(log.exit_timestamp || Date.now()).toLocaleString()}</span>
                                                    <div className="flex items-center gap-1.5 flex-wrap">
                                                        <span className={`text-[9px] px-1.5 py-0.5 rounded border font-bold ${actionBadgeClass}`}>{actionLabel}</span>
                                                        <span className="text-[9px] text-slate-500">持仓: {getDuration(log.entry_timestamp, log.exit_timestamp)}</span>
                                                    </div>
                                                    {isCompletedCycle && (
                                                        <div className="mt-0.5">
                                                            <span className="text-[9px] text-emerald-400 bg-emerald-950/60 border border-emerald-500/30 px-1.5 py-0.5 rounded font-medium inline-block whitespace-normal">
                                                                【已完结仓位，和以后再次开仓无任何关系】
                                                            </span>
                                                        </div>
                                                    )}
                                                </div>
                                            ) : (
                                                <div className="flex flex-col gap-1">
                                                    <span className="font-bold text-emerald-300">{new Date(log.entry_timestamp).toLocaleString()}</span>
                                                    <div className="flex items-center gap-1.5 flex-wrap">
                                                        <span className={`text-[9px] px-1.5 py-0.5 rounded border font-bold ${actionBadgeClass}`}>{actionLabel}</span>
                                                        {!hasActivePosition && isCompletedCycle ? (
                                                            <span className="text-[9px] text-slate-400 bg-slate-800 px-1 py-0.5 rounded border border-slate-700">已完结·历史记录</span>
                                                        ) : (
                                                            <span className="text-[9px] text-emerald-400 bg-emerald-950/60 px-1 py-0.5 rounded border border-emerald-500/30">当前进行中</span>
                                                        )}
                                                    </div>
                                                    {isCompletedCycle && (
                                                        <div className="mt-0.5">
                                                            <span className="text-[9px] text-emerald-400 bg-emerald-950/60 border border-emerald-500/30 px-1.5 py-0.5 rounded font-medium inline-block whitespace-normal">
                                                                【已完结仓位，和以后再次开仓无任何关系】
                                                            </span>
                                                        </div>
                                                    )}
                                                </div>
                                            )}
                                        </td>
                                        <td className="px-4 py-3 font-bold text-slate-200">
                                            <div className="flex items-center gap-2">
                                                <span 
                                                    className="cursor-pointer hover:text-indigo-400 transition-colors"
                                                    onClick={() => (onOpenChart as any)?.((log as any).symbol, (log as any).entry_price || (log as any).entryPrice, (log as any).entry_timestamp || (log as any).entryTime, (log as any).timeframe, (log as any).direction || (log as any).side)}
                                                >
                                                    <span>{log.symbol}</span>
                                                    {getCoinChineseName(log.symbol) && (
                                                        <span className="text-[11px] text-amber-300/80 font-normal ml-1">({getCoinChineseName(log.symbol)})</span>
                                                    )}
                                                    <span className="text-[10px] text-slate-400 ml-1">
                                                        ({isRefill ? (log.entry_id?.includes('_dca_') || log.exit_reason?.includes('智能补仓') ? '智能补仓' : (isHedgeSide ? '防爆对冲补仓' : '原仓位补仓')) : (isCut ? (isHedgeSide ? '防爆对冲砍仓' : '原仓位砍仓') : (isHedgeSide ? '防爆对冲仓位' : (hasEverTriggeredHedge ? '原仓位' : '新开仓位')))})
                                                    </span>
                                                </span>
                                                <button onClick={(e) => { e.stopPropagation(); handleSearchChange(log.symbol); handleFilterChange('ALL'); setViewMode('RAW'); }} className="p-1 hover:bg-slate-700 rounded text-slate-500 hover:text-blue-400 transition-all" title="查看流水"><Clock size={12} /></button>
                                            </div>
                                            <div className="text-[10px] text-slate-500 font-mono font-normal">{String(log.entry_id || '').slice(-6)}</div>
                                        </td>
                                        <td className="px-4 py-3">
                                            {log.timeframe ? (
                                                <button 
                                                    onClick={() => (onOpenChart as any)?.((log as any).symbol, (log as any).entry_price || (log as any).entryPrice, (log as any).entry_timestamp || (log as any).entryTime, (log as any).timeframe, (log as any).direction || (log as any).side)}
                                                    className="px-2 py-1 bg-indigo-900/30 text-indigo-400 rounded border border-indigo-500/30 text-xs font-bold hover:bg-indigo-600 hover:text-white transition-all flex items-center gap-1"
                                                >
                                                    <BarChart2 size={12} />
                                                    {formatTimeframe(log.timeframe)}
                                                </button>
                                            ) : (
                                                <span className="text-slate-600">-</span>
                                            )}
                                        </td>
                                        <td className={`px-4 py-3 text-xs ${log.direction === PositionSide.LONG ? 'text-emerald-400' : 'text-red-400'}`}>
                                            {activeFilter !== 'RECOVERY' && (
                                                <div className="flex items-center gap-1">
                                                    {log.direction}
                                                </div>
                                            )}
                                            {isRefill ? (
                                                <span className="inline-flex items-center gap-0.5 mt-1 px-1.5 py-0.5 rounded bg-blue-900/40 text-blue-300 border border-blue-500/30 text-[9px] font-bold">
                                                    🔄 {isHedgeSide ? '防爆对冲补仓' : '原仓位补仓'}
                                                </span>
                                            ) : isCut ? (
                                                <span className="inline-flex items-center gap-0.5 mt-1 px-1.5 py-0.5 rounded bg-orange-900/40 text-orange-300 border border-orange-500/30 text-[9px] font-bold">
                                                    ✂️ {isHedgeSide ? '防爆对冲砍仓' : '原仓位砍仓'}
                                                </span>
                                            ) : isHedgeSide ? (
                                                <span className="inline-flex items-center gap-0.5 mt-1 px-1.5 py-0.5 rounded bg-purple-900/30 text-purple-400 border border-purple-500/30 text-[9px] font-bold">
                                                    <Shield size={8} /> 防爆对冲
                                                </span>
                                            ) : hasEverTriggeredHedge ? (
                                                <span className="inline-flex items-center gap-0.5 mt-1 px-1.5 py-0.5 rounded bg-indigo-900/30 text-indigo-300 border border-indigo-500/30 text-[9px] font-bold">
                                                    ⚓ 原仓位
                                                </span>
                                            ) : null}
                                        </td>
                                        <td className="px-4 py-3 text-xs font-mono">
                                            <div className="font-bold text-slate-200">
                                                {(() => {
                                                    // 1. 补仓/砍仓/子单记录：优先展示本次订单实际发生的真实 USDT 价值 (如 6U, 12U, 24U)
                                                    if (isRefill || isCut || !!log.parent_entry_id) {
                                                        if (log.cost_usdt !== undefined && log.cost_usdt > 0) {
                                                            return `${log.cost_usdt.toFixed(2)} U`;
                                                        }
                                                        if (log.current_amount !== undefined && log.entry_price) {
                                                            return `${(log.current_amount * log.entry_price).toFixed(2)} U`;
                                                        }
                                                        return `${(log.cost_usdt ?? 0).toFixed(2)} U`;
                                                    }
                                                    // 2. 主新开仓位条目：优先展示初始开仓成本 cost_usdt
                                                    if (log.cost_usdt !== undefined && log.cost_usdt > 0) {
                                                        return `${log.cost_usdt.toFixed(2)} U`;
                                                    }
                                                    if (activePos && log.status === 'OPEN') {
                                                        const remainingCost = (activePos.amount ?? 0) * (activePos.entryPrice || log.entry_price || 1);
                                                        return `${remainingCost.toFixed(2)} U`;
                                                    }
                                                    if (log.status === 'OPEN' && log.current_amount !== undefined && log.entry_price) {
                                                        const remainingCost = log.current_amount * log.entry_price;
                                                        return `${remainingCost.toFixed(2)} U`;
                                                    }
                                                    return `${(log.cost_usdt ?? 0).toFixed(2)} U`;
                                                })()}
                                            </div>
                                            {(() => {
                                                if (isRefill || isCut || !!log.parent_entry_id) {
                                                    if (log.current_amount !== undefined && log.current_amount !== null) {
                                                        return (
                                                            <div className="text-[10px] text-blue-400/80 mt-0.5 font-sans">
                                                                {isRefill ? '本次加仓' : '本次变动'}: {(log.current_amount ?? 0).toFixed(4)}
                                                            </div>
                                                        );
                                                    }
                                                } else {
                                                    const displayAmount = (activePos && log.status === 'OPEN') ? activePos.amount : log.current_amount;
                                                    if (displayAmount !== undefined && displayAmount !== null) {
                                                        return (
                                                            <div className="text-[10px] text-slate-500 mt-0.5 font-sans">
                                                                最新持仓: {(displayAmount ?? 0).toFixed(4)}
                                                            </div>
                                                        );
                                                    }
                                                }
                                                return null;
                                            })()}
                                        </td>
                                        <td className="px-4 py-3 font-mono text-xs">{(log.entry_price ?? 0).toFixed(8)}</td>
                                        <td className="px-4 py-3 font-mono text-xs text-slate-300">{currentPrice > 0 ? currentPrice.toFixed(8) : '-'}</td>
                                        <td className={`px-4 py-3 font-mono font-bold ${log.status === 'CLOSED' ? ((activeFilter === 'RECOVERY' && recoveryInfo !== null) ? (recoveryInfo.netProfit >= 0 ? 'text-emerald-400' : 'text-red-400') : ((isClear && hasEverTriggeredHedge && hedgeCycleStats) ? (hedgeCycleStats.netProfit >= 0 ? 'text-emerald-400' : 'text-red-400') : (realizedPnL > 0 ? 'text-emerald-400' : 'text-red-400'))) : (activePos ? (activePos.unrealizedPnL > 0 ? 'text-emerald-400' : 'text-red-400') : 'text-slate-500')}`}>
                                            {log.status === 'CLOSED' ? (
                                                <>
                                                    {activeFilter === 'RECOVERY' && recoveryInfo !== null ? (
                                                        <div className="flex flex-col items-start gap-1">
                                                            <div className="flex items-center gap-1 text-[10px] font-mono whitespace-nowrap">
                                                                <span className="text-emerald-500">+{recoveryInfo.grossProfit.toFixed(2)}</span>
                                                                <span className="text-slate-500 mx-0.5">-</span>
                                                                <span className="text-red-500">{recoveryInfo.totalLoss.toFixed(2)}</span>
                                                                <span className="text-slate-500 mx-0.5">=</span>
                                                                <span className={`font-bold ${recoveryInfo.netProfit >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                                                                    {recoveryInfo.netProfit > 0 ? '+' : ''}{recoveryInfo.netProfit.toFixed(2)}
                                                                </span>
                                                            </div>
                                                            <div className="flex items-center gap-1">
                                                                <span className={`text-[9px] px-1 rounded border font-normal ${recoveryInfo.netProfit >= 0 ? 'bg-emerald-900/40 text-emerald-400 border-emerald-500/20' : 'bg-red-900/40 text-red-400 border-red-500/20'}`}>净盈利</span>
                                                            </div>
                                                        </div>
                                                    ) : (isClear && hasEverTriggeredHedge && hedgeCycleStats) ? (
                                                        realizedPnL >= 0 ? (
                                                            <div className="flex flex-col items-start gap-1">
                                                                <div className="text-emerald-400 font-bold text-xs whitespace-nowrap">
                                                                    总盈利: +{hedgeCycleStats.grossProfit.toFixed(2)} U
                                                                </div>
                                                                <div className="flex items-center gap-1 text-[10px] font-mono whitespace-nowrap">
                                                                    <span className="text-slate-400">净盈利:</span>
                                                                    <span className={`font-bold ${hedgeCycleStats.netProfit >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                                                                        {hedgeCycleStats.netProfit > 0 ? '+' : ''}{hedgeCycleStats.netProfit.toFixed(2)} U
                                                                    </span>
                                                                </div>
                                                                <div className={`text-[9px] font-normal ${realizedPnLPct > 0 ? 'text-emerald-600' : 'text-red-600'}`}>
                                                                    ROE: {realizedPnLPct > 0 ? '+' : ''}{realizedPnLPct.toFixed(2)}%
                                                                </div>
                                                            </div>
                                                        ) : (
                                                            <div className="flex flex-col items-start gap-1">
                                                                <div className="text-red-400 font-bold text-xs whitespace-nowrap">
                                                                    总亏损: -{hedgeCycleStats.totalLoss.toFixed(2)} U
                                                                </div>
                                                                <div className={`text-[9px] font-normal ${realizedPnLPct > 0 ? 'text-emerald-600' : 'text-red-600'}`}>
                                                                    ROE: {realizedPnLPct > 0 ? '+' : ''}{realizedPnLPct.toFixed(2)}%
                                                                </div>
                                                            </div>
                                                        )
                                                    ) : (
                                                        <>
                                                            <div>{realizedPnL > 0 ? '+' : ''}{realizedPnL.toFixed(2)}</div>
                                                            <div className={`text-[10px] font-normal ${realizedPnLPct > 0 ? 'text-emerald-600' : 'text-red-600'}`}>{realizedPnLPct > 0 ? '+' : ''}{realizedPnLPct.toFixed(2)}%</div>
                                                        </>
                                                    )}
                                                </>
                                            ) : activePos ? (
                                                <div className="flex flex-col">
                                                    <div className="flex items-center gap-2">
                                                        <div>
                                                            <div>{activePos.unrealizedPnL > 0 ? '+' : ''}{activePos.unrealizedPnL.toFixed(2)}</div>
                                                            <div className={`text-[10px] font-normal ${activePos.unrealizedPnL > 0 ? 'text-emerald-600' : 'text-red-600'}`}>
                                                                {activePos.unrealizedPnL > 0 ? '+' : ''}
                                                                {((activePos.side === PositionSide.LONG ? currentPrice - activePos.entryPrice : activePos.entryPrice - currentPrice) / activePos.entryPrice * 100).toFixed(2)}%
                                                            </div>
                                                        </div>
                                                        <span className="text-[9px] bg-indigo-900/40 text-indigo-300 px-1.5 py-0.5 rounded border border-indigo-500/30 whitespace-nowrap">运行中</span>
                                                    </div>
                                                    
                                                    {activeFilter === 'HEDGE' && (
                                                        <div className="mt-2 pt-2 border-t border-slate-800/50 flex flex-col gap-1 bg-indigo-950/20 p-1.5 rounded">
                                                            {(() => {
                                                                // Calculate Combined Stats for the pair
                                                                let mainPos = activePos?.mainPositionId ? positions.find(p => p.entryId === activePos.mainPositionId || (normalizeSymbol(p.symbol) === normalizeSymbol(activePos.symbol) && p.side !== activePos.side)) : activePos;
                                                                let hedgePos = activePos?.mainPositionId ? activePos : positions.find(p => p.mainPositionId === activePos?.entryId || (activePos && normalizeSymbol(p.symbol) === normalizeSymbol(activePos.symbol) && p.side !== activePos.side));
                                                                
                                                                if (!mainPos) return null;

                                                                const symbolAmpLoss = Math.max(
                                                                    mainPos.cumulativeAmputationLoss || 0,
                                                                    hedgePos ? (hedgePos.cumulativeAmputationLoss || 0) : 0
                                                                );
                                                                const cumulativeLoss = (mainPos.cumulativeHedgeLoss || 0) + symbolAmpLoss;
                                                                
                                                                const mainUnrealized = mainPos.unrealizedPnL ?? 0;
                                                                const hedgeUnrealized = hedgePos ? (hedgePos.unrealizedPnL ?? 0) : 0;
                                                                let currentFloatingLoss = 0;
                                                                if (mainUnrealized < 0) currentFloatingLoss += Math.abs(mainUnrealized);
                                                                if (hedgeUnrealized < 0) currentFloatingLoss += Math.abs(hedgeUnrealized);
                                                                
                                                                const totalDebt = currentFloatingLoss + cumulativeLoss;
                                                                const mainCost = ((mainPos.amount || 0) * (mainPos.entryPrice || 0));
                                                                const hedgeCost = hedgePos ? ((hedgePos.amount || 0) * (hedgePos.entryPrice || 0)) : 0;
                                                                const totalCost = mainCost + hedgeCost;
                                                                
                                                                const pairPnL = mainUnrealized + hedgeUnrealized;
                                                                const pairPnLPct = totalCost > 0 ? (pairPnL / totalCost * 100) : 0;

                                                                return (
                                                                    <>
                                                                        <div className="flex items-center justify-between text-[10px] border-b border-slate-800/30 pb-1 mb-1">
                                                                            <span className="text-slate-400 font-bold">组合盈亏:</span>
                                                                            <div className="text-right">
                                                                                <div className={pairPnL >= 0 ? 'text-emerald-400' : 'text-red-400'}>
                                                                                    {pairPnL >= 0 ? '+' : ''}{(pairPnL ?? 0).toFixed(2)} U
                                                                                </div>
                                                                                <div className={`text-[9px] ${pairPnLPct >= 0 ? 'text-emerald-500' : 'text-red-500'}`}>
                                                                                    {pairPnLPct >= 0 ? '+' : ''}{(pairPnLPct ?? 0).toFixed(2)}%
                                                                                </div>
                                                                            </div>
                                                                        </div>
                                                                        <div className="flex items-center justify-between text-[10px] text-amber-500">
                                                                            <span className="font-bold">负债金额:</span>
                                                                            <div className="text-right">
                                                                                <div className="font-bold">{(totalDebt ?? 0).toFixed(2)} U</div>
                                                                                <div className="text-[9px] opacity-80">({(totalCost > 0 ? (totalDebt / totalCost * 100) : 0).toFixed(2)}%)</div>
                                                                            </div>
                                                                        </div>
                                                                    </>
                                                                );
                                                            })()}
                                                        </div>
                                                    )}
                                                </div>
                                            ) : <span className="text-slate-600">-</span>}
                                        </td>
                                        <td className="px-4 py-3 text-xs">
                                            {(() => {
                                                const displayReason = isClosed 
                                                    ? (log.exit_reason || log.events?.[0]?.reason || (log.profit_usdt !== undefined && log.profit_usdt >= 0 ? '止盈平仓' : '止损平仓'))
                                                    : (log.exit_reason || log.events?.[0]?.reason || (isHedgeSide ? '防爆对冲开仓' : '初始开仓进场'));

                                                const rawSignal = log.signal_details;
                                                const structuredOpen = (rawSignal && typeof rawSignal === 'object' && rawSignal.type === 'LIST1_INSTANT_OPEN')
                                                    ? rawSignal as {
                                                        type: 'LIST1_INSTANT_OPEN';
                                                        sourceLabel: string;
                                                        direction: 'LONG' | 'SHORT';
                                                        mode: 'AND' | 'OR';
                                                        triggerPrice?: number;
                                                        conditions?: Array<{ category: 'TREND' | 'VOLUME' | 'UPSTREAM'; label: string; actualText: string; ruleText: string }>;
                                                        upstreamConditions?: Array<{ category: 'TREND' | 'VOLUME' | 'UPSTREAM'; label: string; actualText: string; ruleText: string }>;
                                                        reason?: string;
                                                    }
                                                    : null;
                                                const isList1TextReason = !structuredOpen && typeof displayReason === 'string' && (
                                                    displayReason.startsWith('[列表1·') || displayReason.startsWith('[List1 立即开]')
                                                );

                                                const renderStructuredChips = (compact: boolean) => {
                                                    if (!structuredOpen) return null;
                                                    const conds = Array.isArray(structuredOpen.conditions) ? structuredOpen.conditions : [];
                                                    const upstreams = Array.isArray(structuredOpen.upstreamConditions) ? structuredOpen.upstreamConditions : [];
                                                    if (conds.length === 0 && upstreams.length === 0) {
                                                        return structuredOpen.reason ? (
                                                            <div className="text-[10px] text-slate-300 leading-snug max-w-[300px] whitespace-normal break-words" title={structuredOpen.reason}>
                                                                {structuredOpen.reason}
                                                            </div>
                                                        ) : null;
                                                    }
                                                    if (compact) {
                                                        const previewText = [...conds, ...upstreams]
                                                            .map(c => `${c.label} ${c.actualText}(${c.ruleText})`)
                                                            .join(' · ');
                                                        return (
                                                            <div
                                                                className="text-[10px] text-cyan-300/90 bg-cyan-950/30 border border-cyan-500/20 rounded px-1.5 py-0.5 max-w-[300px] whitespace-normal break-words leading-snug"
                                                                title={structuredOpen.reason || previewText}
                                                            >
                                                                <span className="text-cyan-400 font-semibold mr-1">{structuredOpen.sourceLabel}:</span>
                                                                <span>{previewText}</span>
                                                            </div>
                                                        );
                                                    }
                                                    return (
                                                        <div className="flex flex-wrap items-center gap-1 max-w-[320px]" title={structuredOpen.reason || displayReason}>
                                                            {conds.map((c, idx) => {
                                                                const actualStr = String(c?.actualText ?? '');
                                                                const valColor = actualStr.startsWith('+')
                                                                    ? 'text-emerald-300'
                                                                    : actualStr.startsWith('-')
                                                                        ? 'text-rose-300'
                                                                        : 'text-cyan-300';
                                                                return (
                                                                    <span
                                                                        key={`c-${idx}`}
                                                                        className="inline-flex items-center gap-1 text-[10px] bg-slate-800/90 border border-cyan-500/30 rounded px-1.5 py-0.5 leading-tight"
                                                                    >
                                                                        <span className="text-slate-300 font-medium">{c?.label}</span>
                                                                        <span className={`font-mono font-bold ${valColor}`}>{actualStr}</span>
                                                                        <span className="text-slate-400 font-mono text-[9px]">({c?.ruleText})</span>
                                                                    </span>
                                                                );
                                                            })}
                                                            {upstreams.map((u, idx) => (
                                                                <span
                                                                    key={`u-${idx}`}
                                                                    className="inline-flex items-center gap-1 text-[10px] bg-indigo-950/60 border border-indigo-500/30 rounded px-1.5 py-0.5 leading-tight"
                                                                >
                                                                    <span className="text-indigo-300">{u.label}</span>
                                                                    <span className="text-indigo-200 font-mono font-semibold">{u.actualText}</span>
                                                                    <span className="text-slate-400 font-mono text-[9px]">({u.ruleText})</span>
                                                                </span>
                                                            ))}
                                                        </div>
                                                    );
                                                };
                                                
                                                if (isClosed) {
                                                    return (
                                                        <div className="flex flex-col gap-1">
                                                            <div className="flex items-center gap-1 flex-wrap">
                                                                {isGrouped && <Link size={10} className="text-indigo-400" />}
                                                                {recoveryInfo !== null && (
                                                                    <span className="text-[10px] bg-amber-900/40 text-amber-400 px-1.5 py-0.5 rounded border border-amber-500/30 whitespace-nowrap font-bold">
                                                                        最终解套盈利: {((recoveryInfo?.netProfit) ?? 0).toFixed(2)} U
                                                                    </span>
                                                                )}
                                                                <span className="text-slate-300 bg-slate-800/60 px-1.5 py-0.5 rounded border border-slate-700/60 font-medium" title={displayReason}>
                                                                    {displayReason ? (displayReason.length > 20 ? displayReason.substring(0, 20) + '...' : displayReason) : '-'}
                                                                </span>
                                                            </div>
                                                            {structuredOpen && renderStructuredChips(true)}
                                                            <span className="text-[9px] text-emerald-400 font-medium">【已完结仓位】</span>
                                                        </div>
                                                    );
                                                } else if (hasActivePosition) {
                                                    return (
                                                        <div className="flex flex-col gap-1">
                                                            <div className="flex items-center gap-1 flex-wrap">
                                                                <span className="bg-emerald-900/30 text-emerald-400 px-1.5 py-0.5 rounded border border-emerald-500/30 font-bold text-[10px] animate-pulse whitespace-nowrap">
                                                                    运行中
                                                                </span>
                                                                {structuredOpen ? (
                                                                    <span className="bg-cyan-950/70 text-cyan-300 px-1.5 py-0.5 rounded border border-cyan-500/40 font-semibold text-[10px] whitespace-nowrap">
                                                                        {structuredOpen.sourceLabel}
                                                                    </span>
                                                                ) : isList1TextReason ? (
                                                                    <span className="text-cyan-200 bg-cyan-950/40 px-1.5 py-0.5 rounded border border-cyan-500/30 font-medium max-w-[300px] whitespace-normal break-words leading-snug" title={displayReason}>
                                                                        {displayReason}
                                                                    </span>
                                                                ) : (
                                                                    <span className="text-slate-300 bg-slate-800/60 px-1.5 py-0.5 rounded border border-slate-700/60 font-medium" title={displayReason}>
                                                                        {displayReason ? (displayReason.length > 20 ? displayReason.substring(0, 20) + '...' : displayReason) : '-'}
                                                                    </span>
                                                                )}
                                                            </div>
                                                            {structuredOpen && renderStructuredChips(false)}
                                                        </div>
                                                    );
                                                } else {
                                                    return (
                                                        <div className="flex flex-col gap-1">
                                                            <div className="flex items-center gap-1 flex-wrap">
                                                                <span className="bg-slate-800 text-slate-400 px-1.5 py-0.5 rounded border border-slate-700 text-[10px] whitespace-nowrap">
                                                                    历史开仓
                                                                </span>
                                                                {structuredOpen ? (
                                                                    <span className="bg-cyan-950/70 text-cyan-300 px-1.5 py-0.5 rounded border border-cyan-500/40 font-semibold text-[10px] whitespace-nowrap">
                                                                        {structuredOpen.sourceLabel}
                                                                    </span>
                                                                ) : isList1TextReason ? (
                                                                    <span className="text-cyan-200 bg-cyan-950/40 px-1.5 py-0.5 rounded border border-cyan-500/30 font-medium max-w-[300px] whitespace-normal break-words leading-snug" title={displayReason}>
                                                                        {displayReason}
                                                                    </span>
                                                                ) : (
                                                                    <span className="text-slate-300 bg-slate-800/60 px-1.5 py-0.5 rounded border border-slate-700/60 font-medium" title={displayReason}>
                                                                        {displayReason ? (displayReason.length > 20 ? displayReason.substring(0, 20) + '...' : displayReason) : '-'}
                                                                    </span>
                                                                )}
                                                            </div>
                                                            {structuredOpen && renderStructuredChips(false)}
                                                            <span className="text-[9px] text-emerald-400 font-medium">【已完结仓位】</span>
                                                        </div>
                                                    );
                                                }
                                            })()}
                                        </td>
                                        <td className="px-4 py-3 text-right">
                                            <div className="flex items-center justify-end gap-2">
                                                {activeFilter === 'RECOVERY' && !selectedRecoveryId && (
                                                    <button 
                                                        onClick={(e) => {
                                                            e.stopPropagation();
                                                            setSelectedRecoveryId(log.entry_id);
                                                        }}
                                                        className="text-emerald-400 hover:text-emerald-300 text-xs flex items-center gap-1"
                                                        title="查看解套流水"
                                                    >
                                                        <Clock size={12} /> 流水
                                                    </button>
                                                )}
                                                <button onClick={() => { setSelectedLifecycle(null); setSelectedLog(log); }} className="text-indigo-400 hover:text-indigo-300 text-xs flex items-center gap-1">详情 <ArrowRight size={12}/></button>
                                            </div>
                                        </td>
                                    </tr>
                                );
                            })}
                            {viewMode === 'RAW' && filteredLogs.length === 0 && <tr><td colSpan={10} className="text-center py-10 text-slate-600">没有符合筛选条件的记录</td></tr>}
                        </tbody>
                    </table>
                    {(() => {
                        const activeTotalCount = (viewMode === 'LIFECYCLE' && !((activeFilter === 'RECOVERY' && !selectedRecoveryId) || (activeFilter === 'DEBT' && !selectedDebtId)))
                            ? filteredLifecycleEntries.length
                            : sortedFilteredLogs.length;
                        if (activeTotalCount <= displayLimit) return null;
                        return (
                            <div className="py-3 px-4 text-center bg-slate-900/90 border-t border-slate-800 flex items-center justify-center gap-3 shrink-0">
                                <span className="text-xs text-slate-400">
                                    已显示前 <span className="text-indigo-400 font-bold">{displayLimit}</span> 条 (共 <span className="text-slate-200 font-bold">{activeTotalCount}</span> 条)
                                </span>
                                <button
                                    type="button"
                                    onClick={() => setDisplayLimit(prev => Math.min(prev + 60, activeTotalCount))}
                                    className="px-3 py-1 bg-indigo-600 hover:bg-indigo-500 text-white rounded text-xs font-bold transition-all shadow-sm cursor-pointer"
                                >
                                    加载更多 (+60)
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setDisplayLimit(activeTotalCount)}
                                    className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-xs font-normal transition-all border border-slate-700 cursor-pointer"
                                >
                                    显示全部
                                </button>
                            </div>
                        );
                    })()}
                </div>
            )}
            
            {/* Details Panel */}
            {selectedLog && !isGroupedView && (
                <div className="w-full md:w-2/5 bg-slate-900 p-4 border-l border-slate-800 overflow-y-auto absolute md:static inset-0 z-20 md:z-auto flex flex-col">
                    <div className="flex items-center justify-between mb-4 border-b border-slate-800 pb-3 flex-shrink-0">
                        <div className="flex items-center gap-3">
                            <button 
                                onClick={() => { setSelectedLog(null); setSelectedLifecycle(null); }} 
                                className="p-1.5 hover:bg-slate-800 rounded bg-slate-800 border border-slate-700 text-slate-400 hover:text-white transition-colors flex items-center gap-1"
                            >
                                <ArrowLeft size={16}/>
                                <span className="text-xs font-bold">返回列表</span>
                            </button>
                            <h3 className="font-bold text-white flex items-center gap-2">
                                <Activity size={16} className="text-indigo-400"/>
                                {selectedLifecycle ? `周期全过程审计 (${selectedLifecycle.cycleLogs.length} 笔明细)` : '交易全过程审计'}
                            </h3>
                        </div>
                        <button onClick={() => { setSelectedLog(null); setSelectedLifecycle(null); }} className="p-1.5 hover:bg-slate-800 rounded text-slate-400 hover:text-white transition-colors"><X size={16}/></button>
                    </div>
                    
                    <div className="space-y-4 text-sm flex-1 overflow-y-auto pr-1 custom-scrollbar">
                        {/* 周期合并详情：展示独立落库的各阶段子流水明细 */}
                        {selectedLifecycle && (
                            <div className="bg-slate-950/70 rounded-xl border border-indigo-500/40 p-3 space-y-2.5">
                                <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                                    <span className="text-xs font-bold text-indigo-300 flex items-center gap-1.5">
                                        <Layers size={13} /> 周期阶段明细（原始独立落库记录）
                                    </span>
                                    <span className={`text-[11px] font-mono font-bold ${selectedLifecycle.netProfit >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                                        周期净盈亏: {selectedLifecycle.netProfit > 0 ? '+' : ''}{selectedLifecycle.netProfit.toFixed(2)} U
                                    </span>
                                </div>
                                <div className="space-y-1.5 max-h-64 overflow-y-auto pr-1 custom-scrollbar">
                                    {selectedLifecycle.cycleLogs.map((subLog, sIdx) => {
                                        const subCut = isCutLogEntry(subLog);
                                        const subRefill = isRefillLogEntry(subLog);
                                        const subHedge = isHedgeLogEntry(subLog);
                                        const subPnl = subLog.status === 'CLOSED' ? getAccurateLogPnL(subLog) : null;
                                        const stepTag = subLog.status === 'OPEN'
                                            ? (subRefill ? '补仓开仓' : subHedge ? '防爆对冲开仓' : '主仓开仓')
                                            : (subCut ? '断臂/减仓' : subRefill ? '补仓记录' : subHedge ? '防爆对冲平仓' : '平仓结算');
                                        return (
                                            <div key={`${subLog.entry_id}-${sIdx}`} className="bg-slate-900/90 border border-slate-800 rounded-lg p-2 text-[11px] space-y-1">
                                                <div className="flex items-center justify-between gap-2">
                                                    <div className="flex items-center gap-1.5 flex-wrap">
                                                        <span className={`px-1.5 py-0.5 rounded border text-[9px] font-bold ${
                                                            subCut ? 'bg-orange-950/60 text-orange-300 border-orange-500/30'
                                                            : subRefill ? 'bg-blue-950/60 text-blue-300 border-blue-500/30'
                                                            : subHedge ? 'bg-purple-950/60 text-purple-300 border-purple-500/30'
                                                            : subLog.status === 'OPEN' ? 'bg-emerald-950/60 text-emerald-300 border-emerald-500/30'
                                                            : 'bg-slate-800 text-slate-200 border-slate-600'
                                                        }`}>
                                                            {stepTag}
                                                        </span>
                                                        <span className={`font-bold ${subLog.direction === PositionSide.LONG ? 'text-emerald-400' : 'text-red-400'}`}>{subLog.direction}</span>
                                                        <span className="text-slate-400 font-mono">
                                                            {new Date(subLog.status === 'CLOSED' ? (subLog.exit_timestamp || subLog.entry_timestamp) : subLog.entry_timestamp).toLocaleString()}
                                                        </span>
                                                    </div>
                                                    {subPnl !== null ? (
                                                        <span className={`font-mono font-bold ${subPnl >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                                                            {subPnl > 0 ? '+' : ''}{subPnl.toFixed(2)} U
                                                        </span>
                                                    ) : (
                                                        <span className="text-[10px] text-cyan-400">OPEN</span>
                                                    )}
                                                </div>
                                                <div className="flex items-center justify-between text-[10px] text-slate-400 font-mono flex-wrap gap-2">
                                                    <span>
                                                        价值 {(subLog.cost_usdt || 0).toFixed(2)} U | {subLog.status === 'CLOSED' ? `均价 ${(subLog.entry_price || 0).toFixed(6)} → ${(subLog.exit_price || 0).toFixed(6)}` : `开仓价 ${(subLog.entry_price || 0).toFixed(6)}`}
                                                    </span>
                                                    <span className="text-slate-500">
                                                        {subLog.binance_order_id ? `订单号: ${subLog.binance_order_id}` : `ID: ${String(subLog.entry_id).slice(-8)}`}
                                                    </span>
                                                </div>
                                                {subLog.exit_reason && (
                                                    <div className="text-[10px] text-slate-400 truncate" title={subLog.exit_reason}>
                                                        依据: {subLog.exit_reason}
                                                    </div>
                                                )}
                                            </div>
                                        );
                                    })}
                                </div>
                            </div>
                        )}
                        {/* 0. 补仓专项详细审计面板 (针对补仓记录条目) */}
                        {(() => {
                            const isRefillLog = selectedLog?.entry_id?.includes('_refill_') || selectedLog?.entry_id?.includes('_dca_') || selectedLog?.exit_reason?.includes('补仓') || selectedLog?.exit_reason?.includes('加仓');
                            if (!isRefillLog && (!selectedLog?.dcaRecords || selectedLog.dcaRecords.length === 0)) return null;

                            const dcaRec: any = selectedLog.dcaRecords?.[0] || 
                                (selectedLog.parent_entry_id ? tradeLogs.find(l => l.entry_id === selectedLog.parent_entry_id)?.dcaRecords?.find(d => Math.abs(d.timestamp - (selectedLog.entry_timestamp || 0)) < 15000) : undefined) ||
                                positions.find(p => p.entryId === selectedLog.parent_entry_id || p.entryId === selectedLog.entry_id || (normalizeSymbol(p.symbol) === normalizeSymbol(selectedLog.symbol) && p.side === selectedLog.direction))?.dcaRecords?.slice(-1)[0];

                            const refillEv = selectedLog.events?.find(e => e.action?.includes('补仓') || e.action?.includes('加仓')) || selectedLog.events?.[0];

                            const rPrice = dcaRec?.price || refillEv?.price || selectedLog.entry_price || 0;
                            const rTime = dcaRec?.executionTimeStr || refillEv?.executionTimeStr || new Date(selectedLog.entry_timestamp).toLocaleTimeString('zh-CN', { hour12: false });
                            const preLossPct = dcaRec?.preRefillPnLPct ?? refillEv?.preRefillPnLPct;
                            const preLossUsdt = dcaRec?.preRefillPnLUsdt ?? refillEv?.preRefillPnLUsdt;
                            const extP = dcaRec?.extremePrice ?? refillEv?.extremePrice;
                            const extTime = dcaRec?.extremeTimeStr || refillEv?.extremeTimeStr;
                            const pullback = dcaRec?.pullbackPct ?? refillEv?.pullbackPct;
                            const newEntryP = dcaRec?.newEntryPrice || refillEv?.newEntryPrice;
                            const postLossPct = dcaRec?.postRefillPnLPct ?? refillEv?.postRefillPnLPct;
                            const costUsdt = dcaRec?.addAmountUsdt || selectedLog.cost_usdt || ((selectedLog.current_amount || 0) * (selectedLog.entry_price || 0));
                            const tokens = selectedLog.current_amount || refillEv?.amount || (dcaRec?.addAmountUsdt && dcaRec.price > 0 ? dcaRec.addAmountUsdt / dcaRec.price : 0);

                            return (
                                <div className="bg-gradient-to-br from-blue-950/70 via-slate-900/90 to-slate-950/90 rounded-xl border border-blue-500/50 p-3.5 shadow-xl space-y-2.5 font-sans mb-3">
                                    <div className="flex items-center justify-between border-b border-blue-500/30 pb-2">
                                        <div className="flex items-center gap-1.5 text-blue-300 font-bold text-xs">
                                            <span className="p-1 rounded bg-blue-500/20 text-blue-300 text-[11px]">🔄</span>
                                            <span>本次补仓详细审计参数</span>
                                        </div>
                                        <span className="text-[10px] text-blue-300 bg-blue-900/40 px-2 py-0.5 rounded border border-blue-500/30 font-medium">
                                            {selectedLog.exit_reason || '智能补仓'}
                                        </span>
                                    </div>

                                    <div className="space-y-1.5 text-xs font-mono">
                                        {/* 🎯 补仓成交价格及时间 */}
                                        <div className="flex items-center justify-between bg-slate-900/80 p-2 rounded border border-slate-800">
                                            <span className="text-slate-400 font-sans flex items-center gap-1">🎯 补仓成交价格及时间:</span>
                                            <span className="font-bold text-blue-300">
                                                {rPrice > 0 ? rPrice.toFixed(8) : '-'}
                                                <span className="text-slate-400 ml-1.5 font-normal">[{rTime}]</span>
                                            </span>
                                        </div>

                                        {/* 📉 补仓前持仓亏损金额与比例 */}
                                        <div className="flex items-center justify-between bg-slate-900/80 p-2 rounded border border-slate-800">
                                            <span className="text-slate-400 font-sans flex items-center gap-1">📉 补仓前持仓亏损:</span>
                                            <span className="font-bold text-red-400">
                                                {preLossPct !== undefined ? `${preLossPct.toFixed(2)}%` : '-'}
                                                {preLossUsdt !== undefined ? ` (${preLossUsdt.toFixed(2)} U)` : ''}
                                            </span>
                                        </div>

                                        {/* ⏱️ 补仓触发极值价格及极值发生时间 */}
                                        <div className="flex items-center justify-between bg-slate-900/80 p-2 rounded border border-slate-800">
                                            <span className="text-slate-400 font-sans flex items-center gap-1">⏱️ 补仓触发极值:</span>
                                            <span className="font-bold text-slate-200">
                                                {extP !== undefined && extP > 0 ? extP.toFixed(8) : '-'}
                                                {extTime && (
                                                    <span className="text-slate-400 ml-1.5 font-normal">[{extTime}]</span>
                                                )}
                                            </span>
                                        </div>

                                        {/* 📈 极值反弹 / 回调确认幅度 (双重对比: 目标门槛 vs 实际反弹) */}
                                        <div className="flex items-center justify-between bg-slate-900/80 p-2 rounded border border-slate-800">
                                            <span className="text-slate-400 font-sans flex items-center gap-1">📈 极值反弹 / 回调确认:</span>
                                            <div className="text-right font-bold text-emerald-400 flex items-center gap-1.5">
                                                {(() => {
                                                    const targetVal = dcaRec?.targetCallbackPercent ?? refillEv?.targetCallbackPercent ?? dcaRec?.callbackPercent ?? refillEv?.callbackPercent;
                                                    const pbVal = pullback !== undefined ? Math.abs(pullback) : 0;

                                                    if (targetVal !== undefined && targetVal > 0) {
                                                        return (
                                                            <>
                                                                <span className="text-slate-400 font-normal text-[10px] bg-slate-800 px-1.5 py-0.5 rounded border border-slate-700/80">
                                                                    目标要求 ≥ {targetVal.toFixed(2)}%
                                                                </span>
                                                                <span className="text-emerald-400 font-mono">
                                                                    实际 +{pbVal.toFixed(2)}%
                                                                </span>
                                                            </>
                                                        );
                                                    } else if (targetVal === 0 || pbVal === 0) {
                                                        return (
                                                            <>
                                                                <span className="text-amber-300/90 font-normal text-[10px] bg-amber-950/40 px-1.5 py-0.5 rounded border border-amber-800/50">
                                                                    直触发模式 (0.00%)
                                                                </span>
                                                                <span className="text-emerald-400 font-mono">
                                                                    实际 +{pbVal.toFixed(2)}%
                                                                </span>
                                                            </>
                                                        );
                                                    } else {
                                                        return (
                                                            <span className="font-mono text-emerald-400">
                                                                实际 +{pbVal.toFixed(2)}%
                                                            </span>
                                                        );
                                                    }
                                                })()}
                                            </div>
                                        </div>

                                        {/* ✨ 补仓后新持仓均价及亏损拉低后的新持仓状态 */}
                                        <div className="flex items-center justify-between bg-slate-900/80 p-2 rounded border border-slate-800">
                                            <span className="text-slate-400 font-sans flex items-center gap-1">✨ 补仓后新持仓状态:</span>
                                            <span className="font-bold text-emerald-300">
                                                均价 {newEntryP !== undefined && newEntryP > 0 ? newEntryP.toFixed(8) : (rPrice > 0 ? rPrice.toFixed(8) : '-')}
                                                {postLossPct !== undefined && (
                                                    <span className="text-red-400 ml-1.5 font-normal">
                                                        (亏损拉低至 {postLossPct.toFixed(2)}%)
                                                    </span>
                                                )}
                                            </span>
                                        </div>

                                        {/* 💰 本次实际补仓代币数量与投入价值 */}
                                        <div className="flex items-center justify-between bg-slate-900/80 p-2 rounded border border-slate-800">
                                            <span className="text-slate-400 font-sans flex items-center gap-1">💰 本次投入价值与数量:</span>
                                            <span className="font-bold text-amber-300">
                                                {costUsdt > 0 ? `${costUsdt.toFixed(2)} U` : '-'}
                                                <span className="text-slate-400 ml-1.5 font-normal">
                                                    (数量: {tokens > 0 ? tokens.toFixed(4) : '-'})
                                                </span>
                                            </span>
                                        </div>
                                    </div>
                                </div>
                            );
                        })()}

                        {/* 1. Timeline of Events (The requested Full Record) */}
                        <div className="bg-slate-950/50 rounded-lg border border-slate-800 p-3 mb-4">
                            <h4 className="text-[10px] uppercase text-indigo-400 font-black mb-3 tracking-widest flex items-center gap-2">
                                <History size={12}/> 交易生命周期纪录 (由主仓位归档)
                            </h4>
                            <div className="space-y-0.5 relative before:absolute before:left-[7px] before:top-2 before:bottom-2 before:w-px before:bg-slate-800">
                                {Array.isArray(selectedLog?.events) && selectedLog.events.length > 0 ? (
                                    selectedLog.events.map((ev, idx) => (
                                        <div key={idx} className="relative pl-6 py-2 group hover:bg-slate-800/20 rounded transition-colors">
                                            <div className={`absolute left-0 top-[11px] w-[15px] h-[15px] rounded-full border-2 border-slate-900 z-10 ${
                                                ev.action.includes('对冲') ? 'bg-blue-500 shadow-[0_0_8px_rgba(59,130,246,0.5)]' : 
                                                ev.action.includes('开仓') ? 'bg-emerald-500' : 
                                                ev.action.includes('减仓') ? 'bg-purple-500' :
                                                ev.action.includes('补回') ? 'bg-amber-500' :
                                                'bg-red-500'
                                            }`}></div>
                                            <div className="flex flex-col">
                                                <div className="flex items-center justify-between">
                                                    <span className="font-bold text-slate-200 text-xs">
                                                        {ev.action} 
                                                        {ev.pnl !== undefined && (
                                                            <span className={`ml-2 text-[10px] ${ev.pnl >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                                                                (实现: {ev.pnl > 0 ? '+' : ''}{ev.pnl.toFixed(2)} U)
                                                            </span>
                                                        )}
                                                    </span>
                                                    <span className="text-[10px] text-slate-500 font-mono">{new Date(ev.timestamp).toLocaleTimeString()}</span>
                                                </div>
                                                <div className="flex items-center gap-3 mt-1">
                                                    <span className="text-[10px] text-slate-400 flex items-center gap-1">
                                                        <Banknote size={10} className="text-slate-600"/> {ev.price.toFixed(4)}
                                                    </span>
                                                    <span className="text-[10px] text-slate-400 flex items-center gap-1">
                                                        <PieChart size={10} className="text-slate-600"/> {ev.amount.toFixed(4)}
                                                    </span>
                                                </div>
                                                <p className="text-[10px] text-slate-500 mt-1 italic border-l border-slate-800 pl-2">依据: {ev.reason}</p>
                                                {ev.action.includes('补仓') && (
                                                    <div className="mt-2 p-2 bg-slate-900/90 rounded border border-blue-500/30 text-[10px] space-y-1 font-mono">
                                                        <div className="flex items-center justify-between text-blue-300 font-bold border-b border-slate-800/80 pb-1">
                                                            <span>🎯 补仓成交价格:</span>
                                                            <span>{ev.price?.toFixed(4)} [{ev.executionTimeStr || new Date(ev.timestamp).toLocaleTimeString('zh-CN', { hour12: false })}]</span>
                                                        </div>
                                                        {ev.extremePrice !== undefined && (
                                                            <div className="flex items-center justify-between text-slate-300">
                                                                <span className="text-slate-400">📉 补仓触发极值:</span>
                                                                <span>{ev.extremePrice.toFixed(4)} [{ev.extremeTimeStr || '秒'}] (反弹 <span className="text-emerald-400">+{Math.abs(ev.pullbackPct || 0).toFixed(2)}%</span>)</span>
                                                            </div>
                                                        )}
                                                        {ev.preRefillPnLPct !== undefined && (
                                                            <div className="flex items-center justify-between text-slate-300">
                                                                <span className="text-slate-400">⚠️ 补仓前持仓亏损:</span>
                                                                <span className="text-red-400 font-bold">{(ev.preRefillPnLPct || 0).toFixed(2)}% ({ev.preRefillPnLUsdt !== undefined ? `${ev.preRefillPnLUsdt.toFixed(2)} U` : '-'})</span>
                                                            </div>
                                                        )}
                                                        {ev.postRefillPnLPct !== undefined && (
                                                            <div className="flex items-center justify-between text-slate-300">
                                                                <span className="text-slate-400">✨ 补仓后持仓状态:</span>
                                                                <span className="text-emerald-400 font-bold">均价 {ev.newEntryPrice ? ev.newEntryPrice.toFixed(4) : ev.price.toFixed(4)} | 亏损拉低至 {(ev.postRefillPnLPct || 0).toFixed(2)}%</span>
                                                            </div>
                                                        )}
                                                    </div>
                                                )}
                                            </div>
                                        </div>
                                    ))
                                ) : (
                                    <div className="text-center py-6">
                                        <AlertCircle size={24} className="mx-auto text-slate-700 mb-2 opacity-50"/>
                                        <p className="text-xs text-slate-600">该记录无子事件详情 (可能是历史旧记录)</p>
                                        <button 
                                            onClick={() => {
                                                // Try to find related logs manually for old records
                                                const related = tradeLogs.filter(l => l.symbol === selectedLog.symbol && (l.main_entry_id === selectedLog.entry_id || l.entry_id === selectedLog.main_entry_id));
                                                if (related.length > 0) {
                                                    handleSearchChange(selectedLog.symbol);
                                                    setSelectedLog(null);
                                                    handleFilterChange('ALL');
                                                }
                                            }}
                                            className="mt-2 text-[10px] text-indigo-400 hover:underline"
                                        >
                                            尝试在流水中查找关联币种记录
                                        </button>
                                    </div>
                                )}
                            </div>
                        </div>

                        <div className="grid grid-cols-2 gap-4 bg-slate-800/30 p-2 rounded border border-slate-700">
                            <div><span className="text-xs text-slate-500 block mb-1">开仓时间</span><p className="font-mono text-slate-300 text-xs">{new Date(selectedLog.entry_timestamp).toLocaleString()}</p></div>
                            <div><span className="text-xs text-slate-500 block mb-1">平仓时间</span><p className="font-mono text-slate-300 text-xs">{selectedLog.exit_timestamp ? new Date(selectedLog.exit_timestamp).toLocaleString() : '持仓中'}</p></div>
                        </div>
                        <div><span className="text-xs text-slate-500 uppercase">交易 ID</span><p className="font-mono text-slate-400 text-xs break-all">{selectedLog.entry_id}</p></div>
                        <div className="grid grid-cols-2 gap-4">
                            <div>
                                <span className="text-xs text-slate-500">币种</span>
                                <div className="flex items-center gap-2">
                                    <p className="font-bold text-white text-lg">{selectedLog.symbol}</p>
                                    {!!selectedLog.main_entry_id && <span className="text-[10px] text-blue-400 border border-blue-500/30 px-1 rounded">对冲</span>}
                                    {!!selectedLog.parent_entry_id && <span className="text-[10px] text-purple-400 border border-purple-500/30 px-1 rounded">减仓</span>}
                                    <button 
                                        onClick={() => (onOpenChart as any)?.((selectedLog as any).symbol, (selectedLog as any).entry_price || (selectedLog as any).entryPrice, (selectedLog as any).entry_timestamp || (selectedLog as any).entryTime, (selectedLog as any).timeframe, (selectedLog as any).direction || (selectedLog as any).side)}
                                        className="p-1.5 bg-slate-800 hover:bg-indigo-600 text-slate-400 hover:text-white rounded transition-colors flex items-center gap-1"
                                    >
                                        <BarChart2 size={14} />
                                        <span className="text-[10px] font-bold">查看K线</span>
                                    </button>
                                    <button 
                                        onClick={() => {
                                            if (confirm(`确认要对 ${selectedLog.symbol} 进行手动开仓吗？`)) {
                                                // @ts-ignore
                                                window.openPositionManual?.(selectedLog.symbol, selectedLog.direction, selectedLog.cost_usdt / selectedLog.entry_price);
                                            }
                                        }}
                                        className="p-1.5 bg-slate-800 hover:bg-emerald-600 text-slate-400 hover:text-white rounded transition-colors flex items-center gap-1"
                                    >
                                        <Activity size={14} />
                                        <span className="text-[10px] font-bold">手动开仓</span>
                                    </button>
                                </div>
                            </div>
                            <div><span className="text-xs text-slate-500">方向</span><div className={`flex items-center gap-1 font-bold ${selectedLog.direction === PositionSide.LONG ? 'text-emerald-400' : 'text-red-400'}`}>{selectedLog.direction === PositionSide.LONG ? <TrendingUp size={16}/> : <TrendingDown size={16}/>}{selectedLog.direction === PositionSide.LONG ? '多' : '空'}</div></div>
                        </div>
                        <div className="grid grid-cols-2 gap-4 bg-slate-800/50 p-2 rounded">
                             <div><span className="text-xs text-slate-500">开仓均价</span><p className="font-mono text-white">{(selectedLog.entry_price ?? 0).toFixed(8)}</p></div>
                             <div><span className="text-xs text-slate-500">平仓价</span><p className="font-mono text-white">{selectedLog.exit_price?.toFixed(8) || '-'}</p></div>
                        </div>
                        {selectedLog.status === 'CLOSED' && (() => {
                            const cost = selectedLog.cost_usdt || 0;
                            const rawPnl = selectedLog.profit_usdt || 0;
                            const rawPct = selectedLog.profit_percent || 0;
                            let displayPnl = rawPnl;
                            let displayPct = rawPct;

                            if (cost > 0 && selectedLog.entry_price && selectedLog.exit_price && selectedLog.entry_price > 0) {
                                const isLongSide = selectedLog.direction === PositionSide.LONG || String(selectedLog.direction) === 'LONG';
                                const pricePct = isLongSide
                                    ? ((selectedLog.exit_price - selectedLog.entry_price) / selectedLog.entry_price) * 100
                                    : ((selectedLog.entry_price - selectedLog.exit_price) / selectedLog.entry_price) * 100;
                                const expectedPnl = cost * (pricePct / 100);
                                if (Math.abs(expectedPnl - rawPnl) > 0.3) {
                                    displayPnl = expectedPnl;
                                    displayPct = pricePct;
                                }
                            } else if (cost > 0 && rawPct !== 0 && isFinite(rawPct)) {
                                const expectedPnl = cost * (rawPct / 100);
                                if (Math.abs(expectedPnl - rawPnl) > 0.3) {
                                    displayPnl = expectedPnl;
                                }
                            }

                            return (
                                <div className="grid grid-cols-2 gap-4 bg-slate-800/50 p-2 rounded border border-slate-700">
                                    <div>
                                        <span className="text-xs text-slate-500">实际结算盈亏</span>
                                        <p className={`font-mono font-bold text-sm ${displayPnl >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                                            {displayPnl >= 0 ? '+' : ''}{displayPnl.toFixed(2)} U {displayPct !== 0 && `(${displayPct >= 0 ? '+' : ''}${displayPct.toFixed(2)}%)`}
                                        </p>
                                    </div>
                                    {activeFilter === 'RECOVERY' && recoveryStats.map.get(selectedLog.symbol) && (
                                        <div>
                                            <span className="text-xs text-indigo-300">最终解套净赚</span>
                                            <p className={`font-mono font-bold ${(recoveryStats.map.get(selectedLog.symbol)?.netProfit ?? 0) >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                                                {(recoveryStats.map.get(selectedLog.symbol)?.netProfit ?? 0) >= 0 ? '+' : ''}{(recoveryStats.map.get(selectedLog.symbol)?.netProfit ?? 0).toFixed(2)} U
                                            </p>
                                        </div>
                                    )}
                                </div>
                            );
                        })()}
                        <div className="bg-slate-800/30 p-3 rounded border border-slate-700">
                            <span className="text-xs text-slate-500 block mb-1.5">开仓原因</span>
                            {(() => {
                                const sd = selectedLog.signal_details;
                                if (sd && typeof sd === 'object' && sd.type === 'LIST1_INSTANT_OPEN') {
                                    const conds: Array<{ category: 'TREND' | 'VOLUME' | 'UPSTREAM'; label: string; actualText: string; ruleText: string }> = Array.isArray(sd.conditions) ? sd.conditions : [];
                                    const upstreams: Array<{ category: 'TREND' | 'VOLUME' | 'UPSTREAM'; label: string; actualText: string; ruleText: string }> = Array.isArray(sd.upstreamConditions) ? sd.upstreamConditions : [];
                                    return (
                                        <div className="space-y-2">
                                            <div className="flex flex-wrap items-center gap-1.5">
                                                <span className="text-xs font-bold text-cyan-300 bg-cyan-950/70 border border-cyan-500/40 px-2 py-0.5 rounded">
                                                    {sd.sourceLabel || '列表1 · 立即开'}
                                                </span>
                                                <span className={`text-[11px] font-bold px-1.5 py-0.5 rounded border ${
                                                    sd.direction === 'LONG'
                                                        ? 'bg-emerald-950/60 text-emerald-300 border-emerald-500/40'
                                                        : 'bg-rose-950/60 text-rose-300 border-rose-500/40'
                                                }`}>
                                                    {sd.direction === 'LONG' ? '做多 LONG' : '做空 SHORT'}
                                                </span>
                                                <span className="text-[11px] text-slate-300 bg-slate-800 border border-slate-600/70 px-1.5 py-0.5 rounded">
                                                    {sd.mode === 'AND' ? '全部满足 (AND)' : '满足任一 (OR)'}
                                                </span>
                                                {typeof sd.triggerPrice === 'number' && sd.triggerPrice > 0 && (
                                                    <span className="text-[11px] font-mono text-slate-400 ml-auto">
                                                        触发价: {sd.triggerPrice}
                                                    </span>
                                                )}
                                            </div>
                                            {conds.length > 0 ? (
                                                <div className="space-y-1">
                                                    <div className="text-[11px] text-slate-400 font-medium">命中趋势门槛过滤条件:</div>
                                                    <div className="grid grid-cols-1 gap-1">
                                                        {conds.map((c, idx) => {
                                                            const actualStr = String(c?.actualText ?? '');
                                                            const valColor = actualStr.startsWith('+')
                                                                ? 'text-emerald-300'
                                                                : actualStr.startsWith('-')
                                                                    ? 'text-rose-300'
                                                                    : 'text-cyan-300';
                                                            return (
                                                                <div
                                                                    key={`detail-c-${idx}`}
                                                                    className="flex items-center justify-between gap-2 bg-slate-900/70 border border-slate-700/80 rounded px-2.5 py-1.5 text-xs"
                                                                >
                                                                    <span className="text-slate-200 font-semibold">{c?.label}</span>
                                                                    <div className="flex items-center gap-2 font-mono">
                                                                        <span className={`font-bold ${valColor}`}>实测 {actualStr}</span>
                                                                        <span className="text-slate-400 text-[11px]">设定区间: {c?.ruleText}</span>
                                                                    </div>
                                                                </div>
                                                            );
                                                        })}
                                                    </div>
                                                </div>
                                            ) : (
                                                <p className="text-sm text-slate-300">{sd.reason || '列表1趋势门槛触发开仓'}</p>
                                            )}
                                            {upstreams.length > 0 && (
                                                <div className="space-y-1 pt-1 border-t border-slate-700/60">
                                                    <div className="text-[11px] text-indigo-300/90 font-medium">同步通过的上游初筛条件:</div>
                                                    <div className="flex flex-wrap gap-1.5">
                                                        {upstreams.map((u, idx) => (
                                                            <span
                                                                key={`detail-u-${idx}`}
                                                                className="inline-flex items-center gap-1.5 text-[11px] bg-indigo-950/50 border border-indigo-500/30 rounded px-2 py-1"
                                                            >
                                                                <span className="text-indigo-200 font-medium">{u.label}</span>
                                                                <span className="text-indigo-300 font-mono font-bold">{u.actualText}</span>
                                                                <span className="text-slate-400 font-mono text-[10px]">({u.ruleText})</span>
                                                            </span>
                                                        ))}
                                                    </div>
                                                </div>
                                            )}
                                        </div>
                                    );
                                }
                                const fallbackOpenReason = sd
                                    ? (typeof sd === 'string' ? sd : sd.reason || sd.type)
                                    : null;
                                const eventOpenReason = selectedLog.events?.[0]?.reason;
                                const openStatusReason = selectedLog.status !== 'CLOSED' ? selectedLog.exit_reason : undefined;
                                return (
                                    <p className="text-sm text-slate-300 whitespace-pre-wrap break-words">
                                        {fallbackOpenReason || eventOpenReason || openStatusReason || '系统信号触发'}
                                    </p>
                                );
                            })()}
                        </div>
                        {selectedLog.status === 'CLOSED' && (
                            <div className="bg-slate-800/30 p-2 rounded border border-slate-700">
                                <span className="text-xs text-slate-500 block mb-1">平仓原因</span>
                                <p className="text-sm text-slate-300">{selectedLog.exit_reason || '手动平仓'}</p>
                            </div>
                        )}
                        <div><span className="text-xs text-slate-500 uppercase block mb-1">原始数据</span>{renderJson(selectedLifecycle ? { lifecycleSummary: selectedLifecycle.representativeLog, cycleLogs: selectedLifecycle.cycleLogs } : selectedLog)}</div>
                    </div>
                </div>
            )}
        </div>
      </div>
    </div>
  );
};

export default TradeLogModal;