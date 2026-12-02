
import React, { useState, useMemo, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { X, Maximize2, Search, BarChart2, ChevronUp, ChevronDown, Plus, Check, Zap, AlertTriangle } from 'lucide-react';
import KlineChartModal from './KlineChartModal';
import { PositionSide } from '../types';
import { normalizeSymbol } from '../services/symbolUtils';
import { foldedZoneStore } from '../modules/market-scanner/foldedZones/foldedZoneStore';
import { FoldedZoneType } from '../modules/market-scanner/foldedZones/foldedZoneTypes';

interface VisualizerItem {
  symbol: string;
  timeframe?: string;
  triggeredTime?: number;
  signals?: any[];
  entryPrice?: number;
  entryTime?: number;
  signalCandle?: any;
  currentPrice?: number;
  highlightTime?: number;
  showAuditLines?: boolean;
  list4Config?: any;
  extraLines?: any[];
  appearedTime?: number;
  disappearedTime?: number;
  lookbackDays?: number;
  sidewaysDays?: number;
  direction?: string;
  side?: string;
  source?: string;
  isPreWait?: boolean;
  viewMode?: string;
}

interface Props {
  title: string;
  items: VisualizerItem[];
  defaultTf?: string;
  defaultLimit?: number;
  list2Config?: any;
  watchlist?: string[];
  onAddToWatchlist?: (symbol: string) => void;
  executeTradeSafe?: (symbol: string, side: any, price: number, reason: string, signalTf?: string, signalCandle?: any, entryEmas?: any) => boolean;
  onClose: () => void;
}

export const ScannerVisualizerModal: React.FC<Props> = ({ title, items, defaultTf = '15m', defaultLimit = 299, list2Config, watchlist, onAddToWatchlist, executeTradeSafe, onClose }) => {
  const [selectedItem, setSelectedItem] = useState<VisualizerItem | null>(items[0] || null);
  const [searchTerm, setSearchTerm] = useState('');
  const [submittingSymbolKey, setSubmittingSymbolKey] = useState<string | null>(null);
  const [emaSnapshot, setEmaSnapshot] = useState<{
    symbol: string;
    timeframe: string;
    ema10: number | null;
    ema20: number | null;
    ema30: number | null;
    ema40: number | null;
    close: number;
    time: number;
  } | null>(null);
  const [pendingConvergedConfirmKey, setPendingConvergedConfirmKey] = useState<string | null>(null);
  const [foldedZoneTip, setFoldedZoneTip] = useState<FoldedZoneType | null>(null);

  const filteredItems = useMemo(() => {
    return items.filter(i => i.symbol.toLowerCase().includes(searchTerm.toLowerCase()));
  }, [items, searchTerm]);

  // Find the selected item's data (resolve from the latest items to keep real-time data up to date!)
  const currentItem = useMemo(() => {
    if (!selectedItem) return null;
    return items.find(i => i.symbol === selectedItem.symbol && i.timeframe === selectedItem.timeframe) || selectedItem;
  }, [items, selectedItem]);

  const selectedSymbol = currentItem?.symbol || null;

  const emptySignals = useMemo(() => [], []);
  const modalSignals = useMemo(() => currentItem?.signals || emptySignals, [currentItem?.signals, emptySignals]);

  const modalExtraLines = useMemo(() => {
    if (currentItem?.extraLines) return currentItem.extraLines;
    if (currentItem?.entryPrice) {
      const isShort = currentItem.direction === 'SHORT' || currentItem.side === 'SHORT' || currentItem.side === '空';
      return [{
        price: currentItem.entryPrice,
        label: `开仓信号线(${isShort ? '空' : '多'})`,
        color: isShort ? '#ef4444' : '#10b981',
        style: 'dashed'
      }];
    }
    return undefined;
  }, [currentItem?.extraLines, currentItem?.entryPrice, currentItem?.direction, currentItem?.side]);

  const currentIndex = useMemo(() => {
    if (!selectedItem) return -1;
    return filteredItems.findIndex(i => i.symbol === selectedItem.symbol && i.timeframe === selectedItem.timeframe);
  }, [filteredItems, selectedItem]);

  const handlePrev = () => {
    if (filteredItems.length === 0) return;
    const nextIdx = currentIndex >= 0 
      ? (currentIndex - 1 + filteredItems.length) % filteredItems.length 
      : filteredItems.length - 1;
    setSelectedItem(filteredItems[nextIdx]);
  };

  const handleNext = () => {
    if (filteredItems.length === 0) return;
    const nextIdx = currentIndex >= 0 
      ? (currentIndex + 1) % filteredItems.length 
      : 0;
    setSelectedItem(filteredItems[nextIdx]);
  };

  const isSelected = (item: VisualizerItem) => {
    if (!selectedItem) return false;
    return selectedItem.symbol === item.symbol && selectedItem.timeframe === item.timeframe;
  };

  const isList5Mode = title.includes('5') || title.includes('战场') || title.includes('持仓');
  const isList4Mode = Boolean(currentItem?.source === 'list4' || title.includes('4') || title.includes('动能'));
  const isList1Mode = Boolean(!isList4Mode && !isList5Mode && (currentItem?.source === 'list1' || title.includes('1') || title.includes('初筛')));
  const isList2Mode = Boolean(!isList4Mode && !isList5Mode && (currentItem?.source === 'list2' || currentItem?.source === 'list2_prewait' || title.includes('2') || title.includes('防御') || title.includes('均线')));
  const isList3Mode = Boolean(!isList4Mode && !isList5Mode && (currentItem?.source === 'list3' || title.includes('3') || title.includes('结构') || title.includes('爆发')));
  const isList1To3Mode = isList1Mode || isList2Mode || isList3Mode;

  useEffect(() => {
    setEmaSnapshot(null);
    setPendingConvergedConfirmKey(null);
  }, [selectedSymbol, currentItem?.timeframe]);

  const matchedEmaSnap = useMemo(() => {
    if (!emaSnapshot || !selectedSymbol) return null;
    return normalizeSymbol(emaSnapshot.symbol) === normalizeSymbol(selectedSymbol) ? emaSnapshot : null;
  }, [emaSnapshot, selectedSymbol]);

  const emaQuickDecision = useMemo(() => {
    if (!matchedEmaSnap) {
      return {
        ready: false,
        state: 'LOADING' as const,
        isShortDir: String(currentItem?.direction || currentItem?.side || '').toUpperCase().includes('SHORT'),
        isDivergenceClear: false
      };
    }
    const { ema10, ema20, ema30, ema40 } = matchedEmaSnap;
    const allValid =
      ema10 !== null && ema20 !== null && ema30 !== null && ema40 !== null &&
      ema10 > 0 && ema20 > 0 && ema30 > 0 && ema40 > 0;

    if (allValid) {
      if (ema10! > ema20! && ema20! > ema30! && ema30! > ema40!) {
        return { ready: true, state: 'LONG_DIVERGENCE' as const, isShortDir: false, isDivergenceClear: true };
      }
      if (ema10! < ema20! && ema20! < ema30! && ema30! < ema40!) {
        return { ready: true, state: 'SHORT_DIVERGENCE' as const, isShortDir: true, isDivergenceClear: true };
      }
    }

    if (ema10 !== null && ema20 !== null && ema10 > 0 && ema20 > 0 && ema10 !== ema20) {
      return { ready: true, state: 'CONVERGED' as const, isShortDir: ema10 < ema20, isDivergenceClear: false };
    }

    const fallbackShort = String(currentItem?.direction || currentItem?.side || '').toUpperCase().includes('SHORT');
    return { ready: true, state: 'CONVERGED' as const, isShortDir: fallbackShort, isDivergenceClear: false };
  }, [matchedEmaSnap, currentItem?.direction, currentItem?.side]);

  const autoOpenAmountLabel = useMemo(() => {
    try {
      const rawId = typeof window !== 'undefined' ? localStorage.getItem('SCANNER_SELECTED_STRATEGY_ID') : '';
      const cleanId = rawId ? (rawId.startsWith('"') ? JSON.parse(rawId) : rawId) : '';
      const savedAction = (cleanId ? localStorage.getItem(`SCANNER_ACTION_CONFIG_${cleanId}`) : null) ||
                          localStorage.getItem('SCANNER_ACTION_CONFIG') ||
                          localStorage.getItem('SCANNER_ACTION_CONFIG_strat-1');
      if (savedAction) {
        const parsed = JSON.parse(savedAction);
        if (parsed && typeof parsed === 'object') {
          if (parsed.positionSizeMode === 'VARIABLE') {
            return `${parsed.variablePercentage || 2}%`;
          }
          return `${parsed.openAmount || 10}U`;
        }
      }
    } catch (e) {}
    return '10U';
  }, [selectedSymbol]);

  return createPortal(
    <div className="fixed inset-0 z-[1000] flex items-center justify-center bg-black/98 backdrop-blur-xl p-4">
      <div className="w-full h-full bg-[#0b0e11] border border-slate-700/50 rounded-xl overflow-hidden flex flex-col shadow-2xl shadow-[0_0_100px_rgba(0,0,0,1)]">
        {/* Header */}
        <div className="flex items-center justify-between p-4 border-b border-slate-800 bg-[#161a1e]">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-indigo-500/20 rounded-lg text-indigo-400">
              <Maximize2 size={20} />
            </div>
            <div>
              <h2 className="text-lg font-bold text-white leading-tight">{title} <span className="text-slate-500 font-normal ml-2">全域分析仪表盘</span></h2>
              <div className="flex items-center gap-3 mt-1">
                <p className="text-xs text-slate-500">当前入选: <span className="text-indigo-400 font-bold">{items.length}</span> 个币种</p>
                <div className="h-2 w-px bg-slate-800"></div>
                <p className="text-xs text-slate-500">默认周期: <span className="text-slate-300">{defaultTf}</span></p>
              </div>
            </div>
          </div>

          {/* Navigation Controls in Header (Up/Down) */}
          <div className="flex items-center gap-4">
             {isList4Mode && selectedSymbol && executeTradeSafe && (() => {
                const rawDir = String(currentItem?.direction || currentItem?.side || 'LONG').toUpperCase();
                const isShortDir = rawDir === 'SHORT' || rawDir === '空' || rawDir.includes('SHORT');
                const tradeSide = isShortDir ? PositionSide.SHORT : PositionSide.LONG;
                const actionKey = `${selectedSymbol}-${tradeSide}-${currentItem?.timeframe || defaultTf}`;
                const isSubmitting = submittingSymbolKey === actionKey;
                const targetPrice = Number(currentItem?.currentPrice || currentItem?.entryPrice || 0);

                return (
                  <button
                    onClick={() => {
                      if (isSubmitting) return;
                      setSubmittingSymbolKey(actionKey);
                      setTimeout(() => setSubmittingSymbolKey(prev => prev === actionKey ? null : prev), 2000);
                      executeTradeSafe(
                        selectedSymbol,
                        tradeSide,
                        targetPrice,
                        "[列表4一键开仓] Manual L4 Force",
                        currentItem?.timeframe || defaultTf,
                        currentItem?.signalCandle
                      );
                    }}
                    disabled={isSubmitting}
                    title={`按当前策略自动开仓方向(${isShortDir ? '做空' : '做多'})与数量(${autoOpenAmountLabel})立即一键开仓`}
                    className={`flex items-center gap-1.5 px-3.5 h-10 border rounded-lg text-xs font-bold transition-all shadow-sm ${
                      isSubmitting
                        ? 'bg-slate-800 border-slate-600 text-slate-300 cursor-not-allowed'
                        : isShortDir
                          ? 'bg-rose-600/90 hover:bg-rose-500 border-rose-400/50 text-white shadow-rose-950/50 active:scale-95 cursor-pointer'
                          : 'bg-emerald-600/90 hover:bg-emerald-500 border-emerald-400/50 text-white shadow-emerald-950/50 active:scale-95 cursor-pointer'
                    }`}
                  >
                    {isSubmitting ? <Check size={14} className="text-emerald-400" /> : <Zap size={14} className="fill-current" />}
                    <span>
                      {isSubmitting
                        ? '已发开仓指令'
                        : `一键开仓 (${isShortDir ? '空' : '多'} · ${autoOpenAmountLabel})`}
                    </span>
                  </button>
                );
             })()}

             {isList1To3Mode && selectedSymbol && (() => {
                const activeTf = matchedEmaSnap?.timeframe || currentItem?.timeframe || defaultTf;
                const isShortDir = emaQuickDecision.isShortDir;
                const tradeSide = isShortDir ? PositionSide.SHORT : PositionSide.LONG;
                const listNum = isList1Mode ? 1 : isList2Mode ? 2 : 3;
                const actionKey = `L${listNum}-${selectedSymbol}-${tradeSide}-${activeTf}`;
                const isSubmitting = submittingSymbolKey === actionKey;
                const isPendingConfirm = pendingConvergedConfirmKey === actionKey;
                const targetPrice = Number(matchedEmaSnap?.close || currentItem?.currentPrice || currentItem?.entryPrice || 0);
                const dirLabel = emaQuickDecision.isDivergenceClear
                  ? (isShortDir ? '空' : '多')
                  : (isShortDir ? '粘合/偏空' : '粘合/偏多');

                const fireQuickOpenOrder = () => {
                  if (isSubmitting || !emaQuickDecision.ready) return;
                  setPendingConvergedConfirmKey(null);
                  setSubmittingSymbolKey(actionKey);
                  setTimeout(() => setSubmittingSymbolKey(prev => prev === actionKey ? null : prev), 2000);

                  const entryEmas = matchedEmaSnap ? {
                    ema10: matchedEmaSnap.ema10,
                    ema20: matchedEmaSnap.ema20,
                    ema30: matchedEmaSnap.ema30,
                    ema40: matchedEmaSnap.ema40
                  } : undefined;
                  const reasonTag = `[列表${listNum}一键开仓] Manual L${listNum} EMA ${emaQuickDecision.isDivergenceClear ? (isShortDir ? '空头发散' : '多头发散') : dirLabel}`;

                  if (executeTradeSafe) {
                    executeTradeSafe(
                      selectedSymbol,
                      tradeSide,
                      targetPrice,
                      reasonTag,
                      activeTf,
                      currentItem?.signalCandle,
                      entryEmas
                    );
                  } else if (typeof (window as any).openPositionManual === 'function') {
                    const fallbackAmt = parseFloat(autoOpenAmountLabel) || 10;
                    const fallbackQty = targetPrice > 0 ? (fallbackAmt / targetPrice) : 0;
                    (window as any).openPositionManual(selectedSymbol, tradeSide, fallbackQty, targetPrice, fallbackAmt);
                  }
                };

                return (
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => {
                        if (isSubmitting || !emaQuickDecision.ready) return;
                        if (!emaQuickDecision.isDivergenceClear) {
                          setPendingConvergedConfirmKey(isPendingConfirm ? null : actionKey);
                          return;
                        }
                        fireQuickOpenOrder();
                      }}
                      disabled={isSubmitting || !emaQuickDecision.ready}
                      title={
                        !emaQuickDecision.ready
                          ? `正在获取 ${activeTf} 周期 EMA10/20/30/40 数据...`
                          : emaQuickDecision.isDivergenceClear
                            ? `EMA10/20/30/40 已形成${isShortDir ? '空头' : '多头'}发散 (${activeTf})，点击按默认金额(${autoOpenAmountLabel})一键开仓`
                            : `当前 ${activeTf} 周期均线粘合/未形成严格四线发散，偏向 ${isShortDir ? '做空' : '做多'}，点击后需二次确认开仓`
                      }
                      className={`flex items-center gap-1.5 px-3.5 h-10 border rounded-lg text-xs font-bold transition-all shadow-sm ${
                        !emaQuickDecision.ready || isSubmitting
                          ? 'bg-slate-800 border-slate-600 text-slate-300 cursor-not-allowed'
                          : isShortDir
                            ? (emaQuickDecision.isDivergenceClear
                                ? 'bg-rose-600/90 hover:bg-rose-500 border-rose-400/50 text-white shadow-rose-950/50 active:scale-95 cursor-pointer'
                                : 'bg-rose-900/70 hover:bg-rose-800/80 border-amber-400/70 text-rose-100 active:scale-95 cursor-pointer')
                            : (emaQuickDecision.isDivergenceClear
                                ? 'bg-emerald-600/90 hover:bg-emerald-500 border-emerald-400/50 text-white shadow-emerald-950/50 active:scale-95 cursor-pointer'
                                : 'bg-emerald-900/70 hover:bg-emerald-800/80 border-amber-400/70 text-emerald-100 active:scale-95 cursor-pointer')
                      }`}
                    >
                      {isSubmitting ? <Check size={14} className="text-emerald-400" /> : <Zap size={14} className="fill-current" />}
                      <span>
                        {!emaQuickDecision.ready
                          ? 'EMA计算中...'
                          : isSubmitting
                            ? '开仓中...'
                            : `⚡ 一键开仓 (${dirLabel} · ${autoOpenAmountLabel})`}
                      </span>
                    </button>

                    {isPendingConfirm && !isSubmitting && (
                      <div className="flex items-center gap-1.5 px-2.5 h-10 rounded-lg bg-amber-950/90 border border-amber-500/60 text-[11px] text-amber-100 shadow-lg animate-in fade-in duration-150">
                        <AlertTriangle size={13} className="text-amber-400 shrink-0" />
                        <span className="whitespace-nowrap font-medium">均线粘合，确认{isShortDir ? '偏空' : '偏多'}开仓？</span>
                        <button
                          onClick={fireQuickOpenOrder}
                          className={`px-2 py-1 rounded text-[10px] font-bold text-white cursor-pointer ${
                            isShortDir ? 'bg-rose-600 hover:bg-rose-500' : 'bg-emerald-600 hover:bg-emerald-500'
                          }`}
                        >
                          确认
                        </button>
                        <button
                          onClick={() => setPendingConvergedConfirmKey(null)}
                          className="px-2 py-1 rounded text-[10px] font-bold bg-slate-800 hover:bg-slate-700 text-slate-300 cursor-pointer"
                        >
                          取消
                        </button>
                      </div>
                    )}
                  </div>
                );
             })()}

             {selectedSymbol && (
                <div className="flex items-center bg-[#0b0e11] border border-slate-700/50 rounded-lg overflow-hidden h-10 divide-x divide-slate-800 shadow-sm animate-in zoom-in-95 duration-200">
                    <div className="px-4 flex flex-col justify-center min-w-[120px]">
                        <span className="text-[10px] text-slate-500 font-mono leading-none mb-1">正在查看</span>
                        <span className="text-sm font-bold text-white font-mono tracking-wider leading-none">{selectedSymbol.replace('USDT', '')}</span>
                    </div>
                    <div className="flex flex-col">
                        <button 
                            onClick={handlePrev}
                            className="flex-1 px-3 hover:bg-slate-800 text-slate-400 hover:text-white transition-colors"
                            title="上一个币种 (Prev)"
                        >
                            <ChevronUp size={16} />
                        </button>
                        <button 
                            onClick={handleNext}
                            className="flex-1 px-3 hover:bg-slate-800 text-slate-400 hover:text-white transition-colors"
                            title="下一个币种 (Next)"
                        >
                            <ChevronDown size={16} />
                        </button>
                    </div>
                </div>
             )}

             {isList1Mode && selectedSymbol && (
                <div className="flex items-center gap-1 bg-[#0b0e11] border border-slate-700/60 rounded-lg p-1 h-10">
                  {(['BOTTOM', 'TOP', 'SIDEWAYS'] as FoldedZoneType[]).map((z) => {
                    const label = z === 'BOTTOM' ? '+抄底区' : z === 'TOP' ? '+抄顶区' : '+横盘区';
                    const cls =
                      z === 'BOTTOM'
                        ? 'text-emerald-300 border-emerald-500/30 hover:bg-emerald-950/60'
                        : z === 'TOP'
                          ? 'text-rose-300 border-rose-500/30 hover:bg-rose-950/60'
                          : 'text-amber-300 border-amber-500/30 hover:bg-amber-950/60';
                    const isJustAdded = foldedZoneTip === z;
                    return (
                      <button
                        key={z}
                        type="button"
                        onClick={() => {
                          const px = Number(matchedEmaSnap?.close || currentItem?.currentPrice || currentItem?.entryPrice || 0);
                          foldedZoneStore.addManualSymbol(selectedSymbol, z, { price: px });
                          setFoldedZoneTip(z);
                          setTimeout(() => setFoldedZoneTip((prev) => (prev === z ? null : prev)), 1500);
                        }}
                        className={`px-2 py-1 rounded border text-[11px] font-bold whitespace-nowrap transition-colors cursor-pointer ${cls}`}
                        title={`手动将当前币种送入列表1「${label.replace('+', '')}」（不限成交额）`}
                      >
                        {isJustAdded ? '✓ 已入池' : label}
                      </button>
                    );
                  })}
                </div>
             )}

             {selectedSymbol && onAddToWatchlist && (
                (() => {
                    const cleanSym = selectedSymbol.replace('USDT', '');
                    const isAdded = watchlist?.includes(cleanSym);
                    return (
                        <button
                            onClick={() => !isAdded && onAddToWatchlist(selectedSymbol)}
                            disabled={isAdded}
                            className={`flex items-center gap-1.5 px-3 h-10 border rounded-lg text-xs font-bold transition-all shadow-sm ${
                                isAdded
                                    ? 'bg-emerald-950/20 border-emerald-500/30 text-emerald-400 cursor-not-allowed'
                                    : 'bg-cyan-950/40 hover:bg-cyan-900/60 border-cyan-500/30 hover:border-cyan-400 text-cyan-400 hover:text-cyan-300 active:scale-95'
                            }`}
                        >
                            {isAdded ? <Check size={14} /> : <Plus size={14} />}
                            {isAdded ? '已在监控中' : '手动加入 监控列表'}
                        </button>
                    );
                })()
             )}

             <button 
                onClick={onClose} 
                className="p-2 hover:bg-slate-800/80 rounded-full text-slate-400 transition-colors group ml-2"
              >
                <X size={24} className="group-hover:rotate-90 transition-transform duration-300" />
              </button>
          </div>
        </div>

        <div className="flex flex-1 overflow-hidden">
          {/* Sidebar */}
          <div className="w-56 border-r border-slate-800 flex flex-col bg-[#0b0e11]">
            <div className="p-3 border-b border-slate-800/50">
              <div className="relative">
                <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
                <input 
                  type="text" 
                  placeholder="搜索币种..." 
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  className="w-full bg-black/40 border border-slate-700/50 rounded-md py-1.5 pl-9 pr-3 text-xs text-white placeholder:text-slate-600 focus:outline-none focus:border-indigo-500/50 transition-colors"
                />
              </div>
            </div>
            <div className="flex-1 overflow-y-auto custom-scrollbar p-1.5 space-y-0.5">
              {filteredItems.map((item, idx) => (
                <button
                  key={`${item.symbol}-${item.timeframe || 'no-tf'}-${idx}`}
                  onClick={() => setSelectedItem(item)}
                  className={`w-full flex items-center justify-between px-3 py-2.5 rounded transition-all group ${
                    isSelected(item) 
                      ? 'bg-indigo-600 text-white shadow-lg shadow-indigo-500/20' 
                      : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                   }`}
                >
                  <div className="flex flex-col items-start translate-y-px">
                     <span className="text-[11px] font-bold font-mono tracking-wider">{item.symbol.replace('USDT', '')}</span>
                     {item.timeframe && (
                        <span className={`text-[8px] font-bold opacity-60 ${isSelected(item) ? 'text-white' : 'text-indigo-400'}`}>
                           SIGNAL: {item.timeframe}
                        </span>
                     )}
                  </div>
                  <BarChart2 size={12} className={`transition-opacity ${isSelected(item) ? 'opacity-100' : 'opacity-0 group-hover:opacity-40'}`} />
                </button>
              ))}
              {filteredItems.length === 0 && (
                <div className="text-center py-10 px-4">
                   <div className="text-[10px] text-slate-600 italic">未找到匹配币种</div>
                </div>
              )}
            </div>
          </div>

          {/* Chart Area */}
          <div className="flex-1 bg-[#161a1e] relative">
            {selectedSymbol ? (
              <div key={`${selectedSymbol}-${currentItem?.timeframe}`} className="w-full h-full">
                <KlineChartModal 
                  symbol={selectedSymbol}
                  initialTimeframe={currentItem?.timeframe || defaultTf}
                  highlightTf={currentItem?.timeframe}
                  limit={defaultLimit}
                  list2Config={list2Config}
                  list4Config={currentItem?.list4Config}
                  disablePortal={true}
                  onClose={() => setSelectedItem(null)}
                  signals={modalSignals}
                  direction={currentItem?.direction || currentItem?.side}
                  side={currentItem?.side || currentItem?.direction}
                  entryPrice={currentItem?.entryPrice}
                  entryTime={currentItem?.entryTime}
                  signalCandle={currentItem?.signalCandle}
                  currentPrice={currentItem?.currentPrice}
                  highlightTime={currentItem?.highlightTime}
                  showAuditLines={isList5Mode ? false : (currentItem?.showAuditLines || false)}
                  extraLines={modalExtraLines}
                  appearedTime={currentItem?.appearedTime}
                  disappearedTime={currentItem?.disappearedTime}
                  lookbackDays={currentItem?.lookbackDays}
                  sidewaysDays={currentItem?.sidewaysDays}
                  source={currentItem?.source || ((title.includes('1') || title.includes('初筛')) ? 'list1' : isList5Mode ? 'list5' : (title.includes('2') || title.includes('防御')) ? (currentItem?.isPreWait ? 'list2_prewait' : 'list2') : (title.includes('3') || title.includes('结构') || title.includes('深度')) ? 'list3' : undefined)}
                  isPreWait={Boolean(currentItem?.isPreWait || currentItem?.source === 'list2_prewait' || currentItem?.source === 'prewait')}
                  viewMode={(currentItem?.viewMode as 'SIGNAL' | 'TRADE') || (isList5Mode ? 'TRADE' : undefined)}
                  executeTradeSafe={executeTradeSafe}
                  onEmaSnapshot={setEmaSnapshot}
                />
              </div>
            ) : (
              <div className="w-full h-full flex flex-col items-center justify-center text-slate-600 bg-[#0b0e11]">
                <div className="relative mb-6">
                   <BarChart2 size={80} className="opacity-5 animate-pulse" />
                   <Maximize2 size={24} className="absolute inset-0 m-auto opacity-20" />
                </div>
                <p className="text-sm font-medium text-slate-500">请从左侧列表选择一个币种进行深度扫描验证</p>
                <p className="text-[10px] text-slate-600 mt-2">提示：列表 1 默认查看 1D 周期大趋势</p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
};
