
import React, { useState, useEffect, useRef } from 'react';
import { PositionsListProps } from './types';
import { PositionSide, Position } from '../../types';
import { normalizeSymbol, resolvePrice } from '../../services/symbolUtils';
import { ArrowUp, ArrowDown, List, Trash2, AlertCircle, AlertTriangle, Zap, RefreshCw, WifiOff, Activity, Brain, Settings, History, TrendingUp, BarChart2, ShieldCheck, Lock, Unlock } from 'lucide-react';
import { EmptyPositions } from './components/EmptyPositions';
import { PositionItem } from './components/PositionItem';
import { ZeroedLegARow } from './components/ZeroedLegARow';
import { PositionSettingsModal } from './components/PositionSettingsModal';
import { AddPositionModal } from './components/AddPositionModal';
import { RefillPositionModal } from './components/RefillPositionModal';
import { SyncControlDropdown } from './components/SyncControlDropdown';
import { DcaInlineCard } from './components/DcaControlDropdown';
import { ReopenInlineCard } from './components/ReopenControlDropdown';
import { usePositionsListLogic } from './usePositionsListLogic';
import { binanceWs } from '../../services/binanceWs';
import { audioService } from '../../services/audioService';
import { backtestDb } from '../../services/backtest/db';
import { NetworkWidget } from '../../components/NetworkWidget';
import { SystemDiagnosticsModal } from '../../components/SystemDiagnosticsModal';

// @LOCKED: PositionsListUI logic
export const PositionsListModule: React.FC<PositionsListProps> = ({
    positions,
    realPrices,
    walletBalance,
    settings,
    onShowHistory,
    onClosePosition,
    onOpenChart,
    onOpenScanner,
    onOpenTradeModal,
    onBatchClose,
    onClearRecords,
    onUpdateCustomSettings,
    onVerifyPosition,
    onManualHedge,
    onManualAmputate,
    onManualRefill,
    onManualClosePair,
    onAddPosition,
    onUpdateSettings,
    networkStatus,
    isOnline,
    manuallyClosedSymbols,
    staircaseStates
}) => {
    const [sortKey, setSortKey] = useState<'PNL_PCT' | 'AMOUNT' | 'PNL_AMOUNT'>('PNL_PCT');
    const [sortMode, setSortMode] = useState<'DESC' | 'ASC'>('DESC');
    const [positionFilter, setPositionFilter] = useState<'ALL' | 'STD_LONG_WIN' | 'STD_LONG_LOSS' | 'STD_SHORT_WIN' | 'STD_SHORT_LOSS' | 'HEDGE'>('ALL');
    const [confirmClear, setConfirmClear] = useState(false);
    const [confirmClearRecords, setConfirmClearRecords] = useState(false);
    const [showDiagnosticsModal, setShowDiagnosticsModal] = useState(false);
    const [settingsTargetPosition, setSettingsTargetPosition] = useState<Position | null>(null);
    const [addPositionTarget, setAddPositionTarget] = useState<Position | null>(null);
    const [refillTargetPosition, setRefillTargetPosition] = useState<Position | null>(null);
    const [isHoveredOnList, setIsHoveredOnList] = useState(false);
    const [isPinLocked, setIsPinLocked] = useState(false);
    const [isManualSyncing, setIsManualSyncing] = useState(false);
    const [isDcaOpen, setIsDcaOpen] = useState(false);
    const [isReopenOpen, setIsReopenOpen] = useState(false);
    const [isReopenEnabled, setIsReopenEnabled] = useState<boolean>(() => {
        if (typeof window !== 'undefined' && window.localStorage) {
            try {
                const raw = localStorage.getItem('SCANNER_ACTION_CONFIG');
                if (raw) return !!JSON.parse(raw).autoReopenEnabled;
            } catch (e) {}
        }
        return false;
    });

    useEffect(() => {
        const checkReopenStatus = () => {
            if (typeof window !== 'undefined' && window.localStorage) {
                try {
                    const raw = localStorage.getItem('SCANNER_ACTION_CONFIG');
                    if (raw) {
                        const nextVal = !!JSON.parse(raw).autoReopenEnabled;
                        setIsReopenEnabled(prev => (prev === nextVal ? prev : nextVal));
                    }
                } catch (e) {}
            }
        };
        window.addEventListener('storage', checkReopenStatus);
        window.addEventListener('scanner_action_config_updated', checkReopenStatus as EventListener);
        return () => {
            window.removeEventListener('storage', checkReopenStatus);
            window.removeEventListener('scanner_action_config_updated', checkReopenStatus as EventListener);
        };
    }, []);
    const [syncTip, setSyncTip] = useState<string | null>(null);
    const confirmTimeoutRef = React.useRef<any>(null);
    const confirmRecordsTimeoutRef = React.useRef<any>(null);

    const handleManualSync = async () => {
        if (isManualSyncing) return;
        setIsManualSyncing(true);
        setSyncTip('正在同步...');
        try {
            if ((window as any).triggerApiSync) {
                // 5秒硬超时保护机制，防止网络拥塞或慢请求导致长时间卡住转圈
                const syncPromise = (window as any).triggerApiSync(true);
                const timeoutPromise = new Promise(resolve => setTimeout(() => resolve({ timeout: true }), 5000));
                const res: any = await Promise.race([syncPromise, timeoutPromise]);

                if (res && res.timeout) {
                    setSyncTip('快照已更新');
                    audioService.speak('已载入最新行情快照', true);
                } else if (res && res.rateLimited) {
                    setSyncTip('出口限频中');
                    audioService.speak('网络出口限频中，已载入最新快照', true);
                } else if (res && res.success === false) {
                    setSyncTip('同步未通过');
                } else {
                    setSyncTip('已同步最新');
                    audioService.speak('已同步币安最新交易数据');
                }
            }
        } catch (e: any) {
            setSyncTip('同步异常');
        } finally {
            setTimeout(() => {
                setIsManualSyncing(false);
            }, 800);
            setTimeout(() => {
                setSyncTip(null);
            }, 3000);
        }
    };

    const isListOrderLocked = isHoveredOnList || isPinLocked;

    const handleBatchCloseWithConfirm = () => {
        if (!confirmClear) {
            setConfirmClear(true);
            if (confirmTimeoutRef.current) clearTimeout(confirmTimeoutRef.current);
            confirmTimeoutRef.current = setTimeout(() => setConfirmClear(false), 3000);
        } else {
            onBatchClose();
            setConfirmClear(false);
            if (confirmTimeoutRef.current) clearTimeout(confirmTimeoutRef.current);
        }
    };

    const handleClearRecordsWithConfirm = () => {
        if (!confirmClearRecords) {
            setConfirmClearRecords(true);
            if (confirmRecordsTimeoutRef.current) clearTimeout(confirmRecordsTimeoutRef.current);
            confirmRecordsTimeoutRef.current = setTimeout(() => setConfirmClearRecords(false), 3000);
        } else {
            onClearRecords();
            setConfirmClearRecords(false);
            if (confirmRecordsTimeoutRef.current) clearTimeout(confirmRecordsTimeoutRef.current);
        }
    };

    // --- BACKTEST/LIVE TAB STATE ---
    const [activeTab, setActiveTab] = useState<'LIVE' | 'BACKTEST'>('LIVE');
    const [latestReport, setLatestReport] = useState<any>(null);

    const safePositions = Array.isArray(positions) ? positions.filter(Boolean) : [];
    const safeRealPrices = realPrices && typeof realPrices === 'object' ? realPrices : {};
    const btPositions = safePositions.filter(p => p.isBacktestRecord && (p.amount || 0) > 0.0001);
    const livePositionsFiltered = safePositions.filter(p => !p.isBacktestRecord && (p.amount || 0) > 0.0001);
    const hasBacktestPositions = btPositions.length > 0;

    // Auto-switch to BACKTEST tab ONLY if there are active backtest positions AND NO live positions
    const prevLiveCountRef = useRef(livePositionsFiltered.length);
    useEffect(() => {
        // If a new live position was opened, immediately force activeTab to 'LIVE'
        if (livePositionsFiltered.length > prevLiveCountRef.current) {
            setActiveTab(prev => prev === 'LIVE' ? prev : 'LIVE');
        } else if (hasBacktestPositions && livePositionsFiltered.length === 0) {
            setActiveTab(prev => prev === 'BACKTEST' ? prev : 'BACKTEST');
        }
        prevLiveCountRef.current = livePositionsFiltered.length;
    }, [hasBacktestPositions, livePositionsFiltered.length]);

    // Load latest report stats
    useEffect(() => {
        const loadLatestReport = async () => {
            try {
                await backtestDb.init();
                const reports = await backtestDb.getReports();
                if (Array.isArray(reports) && reports.length > 0) {
                    setLatestReport(reports[0]);
                }
            } catch (err) {
                console.warn('Error loading backtest report for monitor:', err);
            }
        };
        loadLatestReport();
    }, [activeTab]);

    const activePositionsList = (activeTab === 'BACKTEST' ? btPositions : livePositionsFiltered).filter(p => {
        const clean = normalizeSymbol(p.symbol);
        return !manuallyClosedSymbols?.has(clean);
    });
    
    const {
        sortedPositions,
        longCount,
        shortCount,
        hedgePairsCount,
        activeStrategies
    } = usePositionsListLogic(activePositionsList, safeRealPrices, sortKey, sortMode, settings, isListOrderLocked);

    const strategiesDisplay = Array.isArray(activeStrategies) && activeStrategies.length > 0 ? `(${activeStrategies.join(', ')})` : '';

    let stdLongWinCount = 0;
    let stdLongLossCount = 0;
    let stdShortWinCount = 0;
    let stdShortLossCount = 0;
    let hedgeCount = 0;

    sortedPositions.forEach(p => {
        const isStandard = !p.isHedged && !p.mainPositionId;
        const isHedge = p.isHedged || !!p.mainPositionId;
        const isLong = p.side === PositionSide.LONG;
        const isShort = p.side === PositionSide.SHORT;

        const pLivePrice = p.isBacktestRecord ? (p.markPrice || p.entryPrice) : resolvePrice(p.symbol, safeRealPrices, p.markPrice || p.entryPrice, p.exchange);
        let pCalcLive = pLivePrice;
        if (p.entryPrice > 0 && pLivePrice > 0) {
            const ratio = pLivePrice / p.entryPrice;
            if (ratio > 500) pCalcLive = pLivePrice / 1000;
            else if (ratio < 0.002) pCalcLive = pLivePrice * 1000;
        }
        const pDiff = p.side === PositionSide.LONG ? pCalcLive - p.entryPrice : p.entryPrice - pCalcLive;
        const pPnl = pDiff * p.amount;
        const win = pPnl >= 0;

        if (isHedge) {
            hedgeCount++;
        } else if (isStandard) {
            if (isLong) {
                if (win) stdLongWinCount++;
                else stdLongLossCount++;
            } else if (isShort) {
                if (win) stdShortWinCount++;
                else stdShortLossCount++;
            }
        }
    });

    const filteredPositions = sortedPositions.filter(p => {
        if (positionFilter === 'ALL') return true;

        const isStandard = !p.isHedged && !p.mainPositionId;
        const isHedge = p.isHedged || !!p.mainPositionId;
        const isLong = p.side === PositionSide.LONG;
        const isShort = p.side === PositionSide.SHORT;

        const pLivePrice = p.isBacktestRecord ? (p.markPrice || p.entryPrice) : resolvePrice(p.symbol, safeRealPrices, p.markPrice || p.entryPrice);
        let pCalcLive = pLivePrice;
        if (p.entryPrice > 0 && pLivePrice > 0) {
            const ratio = pLivePrice / p.entryPrice;
            if (ratio > 500) pCalcLive = pLivePrice / 1000;
            else if (ratio < 0.002) pCalcLive = pLivePrice * 1000;
        }
        const pDiff = p.side === PositionSide.LONG ? pCalcLive - p.entryPrice : p.entryPrice - pCalcLive;
        const pPnl = pDiff * p.amount;
        const win = pPnl >= 0;

        if (positionFilter === 'STD_LONG_WIN') return isStandard && isLong && win;
        if (positionFilter === 'STD_LONG_LOSS') return isStandard && isLong && !win;
        if (positionFilter === 'STD_SHORT_WIN') return isStandard && isShort && win;
        if (positionFilter === 'STD_SHORT_LOSS') return isStandard && isShort && !win;
        if (positionFilter === 'HEDGE') return isHedge;
        return true;
    });

    const hedgeMethodSummary = [
        settings?.hedging?.triggerLossEnabled ? `亏损${settings.hedging.triggerLossPercent}%` : null,
        settings?.hedging?.trendHedgeEnabled ? `EMA${settings.hedging.trendHedgeEmaPeriod || 80}` : null,
        settings?.hedging?.breakKLineEnabled ? `破位K线` : null
    ].filter(Boolean).join('·') || (settings?.hedging?.enabled ? '防爆开启' : '未开启');

    const isNetworkError = !isOnline || networkStatus !== 'healthy';

    return (
        <div 
            className="flex-1 rounded border border-slate-800 bg-[#0b0e11] flex flex-col relative overflow-hidden"
            onMouseEnter={() => setIsHoveredOnList(true)}
            onMouseLeave={() => setIsHoveredOnList(false)}
        >
            
            {/* Top Tabs Bar */}
            <div className="flex items-center justify-between border-b border-slate-800 bg-[#0d1015] p-1.5 shrink-0 select-none z-20">
                <div className="flex gap-1.5 items-center">
                    <button 
                        onClick={() => setActiveTab('LIVE')}
                        className={`px-3 py-1 text-xs font-bold rounded-md transition-all flex items-center gap-1.5 ${
                            activeTab === 'LIVE' 
                                ? 'bg-slate-800 text-white shadow border border-slate-700/50' 
                                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900/50'
                        }`}
                    >
                        <span className={`w-1.5 h-1.5 rounded-full ${activeTab === 'LIVE' ? 'bg-emerald-500 animate-pulse' : 'bg-slate-500'}`} />
                        实盘/模拟 监控
                    </button>
                    <button 
                        onClick={() => setActiveTab('BACKTEST')}
                        className={`px-3 py-1 text-xs font-bold rounded-md transition-all flex items-center gap-1.5 ${
                            activeTab === 'BACKTEST' 
                                ? 'bg-[#181d30] text-indigo-300 border border-indigo-500/20 shadow' 
                                : 'text-slate-400 hover:text-indigo-400 hover:bg-indigo-950/10'
                        }`}
                    >
                        <span className={`w-1.5 h-1.5 rounded-full ${activeTab === 'BACKTEST' ? 'bg-indigo-400 animate-pulse' : 'bg-slate-500'}`} />
                        回测仿真 监控
                    </button>

                    {/* 手动获取刷新币安交易数据与单币模糊穿透查询中心（点击展开收纳所有开关与设置） */}
                    {activeTab === 'LIVE' && (
                        <>
                            <SyncControlDropdown 
                                isManualSyncing={isManualSyncing}
                                syncTip={syncTip}
                                onManualSync={handleManualSync}
                                onVerifyPosition={onVerifyPosition}
                                settings={settings}
                                onUpdateSettings={onUpdateSettings}
                                activePositions={safePositions}
                                realPrices={safeRealPrices}
                            />
                            {/* ⚡ 智能补仓 / DCA 策略控制入口 (位于当前持仓下方展开) */}
                            <button
                                onClick={() => {
                                    setIsDcaOpen(!isDcaOpen);
                                    if (!isDcaOpen) setIsReopenOpen(false);
                                }}
                                className={`px-2.5 py-1 text-xs font-bold rounded-md transition-all flex items-center gap-1.5 border shadow-sm ${
                                    isDcaOpen || settings?.martingale?.enabled
                                        ? 'bg-amber-950/40 text-amber-300 border-amber-500/40 hover:bg-amber-900/50 hover:border-amber-400 font-extrabold'
                                        : 'bg-slate-900 text-slate-400 border-slate-800 hover:text-slate-200 hover:bg-slate-800/80'
                                }`}
                                title="点击在当前持仓正下方展开/收起 智能补仓 / DCA 策略控制面板"
                            >
                                <Zap size={13} className={settings?.martingale?.enabled ? 'text-amber-400 fill-amber-400 animate-pulse' : 'text-slate-500'} />
                                <span>智能补仓 (DCA)</span>
                                <span className={`w-1.5 h-1.5 rounded-full ${settings?.martingale?.enabled ? 'bg-amber-400 animate-ping' : 'bg-slate-600'}`} />
                            </button>

                            {/* 🔄 平仓自动复开 / Reopen 策略控制入口 (位于“智能补仓”正右侧) */}
                            <button
                                onClick={() => {
                                    setIsReopenOpen(!isReopenOpen);
                                    if (!isReopenOpen) setIsDcaOpen(false);
                                }}
                                className={`px-2.5 py-1 text-xs font-bold rounded-md transition-all flex items-center gap-1.5 border shadow-sm ${
                                    isReopenOpen || isReopenEnabled
                                        ? 'bg-indigo-950/40 text-indigo-300 border-indigo-500/40 hover:bg-indigo-900/50 hover:border-indigo-400 font-extrabold'
                                        : 'bg-slate-900 text-slate-400 border-slate-800 hover:text-slate-200 hover:bg-slate-800/80'
                                }`}
                                title="点击在当前持仓正下方展开/收起 平仓后自动复开 (Reopen) 策略控制面板"
                            >
                                <RefreshCw size={13} className={isReopenEnabled ? 'text-indigo-400 animate-spin-slow' : 'text-slate-500'} />
                                <span>自动复开 (Reopen)</span>
                                <span className={`w-1.5 h-1.5 rounded-full ${isReopenEnabled ? 'bg-indigo-400 animate-ping' : 'bg-slate-600'}`} />
                            </button>
                        </>
                    )}
                </div>
                
                {activeTab === 'BACKTEST' && (
                    <div className="text-[10px] font-bold text-indigo-400 uppercase tracking-widest font-mono pr-2">
                        仿真终端模式 (SIMULATION TERMINAL)
                    </div>
                )}
            </div>

            <div className="bg-[#0b0e11] border-b border-slate-800 flex flex-col shrink-0 z-20">
                <div className="px-4 py-2 flex justify-between items-center">
                    <div className="flex flex-col gap-1.5">
                        {/* 实盘交易 (Live Trading) 绿灯高亮指示器 */}
                        {settings?.system?.realTrading && activeTab !== 'BACKTEST' && (
                            <div className="flex items-center gap-1.5 bg-emerald-950/40 border border-emerald-500/30 rounded px-2 py-0.5 w-fit">
                                <span className="relative flex h-2 w-2">
                                    <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
                                    <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500"></span>
                                </span>
                                <span className="text-[10px] text-emerald-400 font-bold font-sans uppercase tracking-wider">实盘交易 (Live Trading)</span>
                            </div>
                        )}
                        <div className="flex items-center gap-4">
                            <div className="text-xs font-bold text-slate-400 uppercase tracking-widest">
                                {activeTab === 'BACKTEST' ? '仿真持仓' : '当前持仓'} ({filteredPositions.length}/{sortedPositions.length})
                            </div>
                            <div className="flex items-center gap-3 text-[10px] text-slate-500 font-bold">
                                <span className="flex items-center gap-1.5 bg-slate-900 px-2 py-0.5 rounded border border-slate-800"><span className={`w-1.5 h-1.5 rounded-full bg-emerald-500 ${activeTab === 'LIVE' ? 'animate-pulse' : ''}`}></span>多: {longCount}</span>
                                <span className="flex items-center gap-1.5 bg-slate-900 px-2 py-0.5 rounded border border-slate-800"><span className={`w-1.5 h-1.5 rounded-full bg-red-500 ${activeTab === 'LIVE' ? 'animate-pulse' : ''}`}></span>空: {shortCount}</span>
                                <span className="flex items-center gap-1.5 bg-slate-900 px-2 py-0.5 rounded border border-slate-800">
                                     对冲: {hedgePairsCount} <span className="text-indigo-400 uppercase ml-1 opacity-60">{strategiesDisplay}</span>
                                </span>
                            </div>
                        </div>
                    </div>
                    
                    <div className="flex items-center gap-2">
                        {/* 控制按钮 */}

                        <button 
                            type="button"
                            onClick={() => setShowDiagnosticsModal(true)}
                            className="flex items-center gap-1.5 text-[10px] font-bold bg-emerald-950/60 hover:bg-emerald-900/80 border border-emerald-500/40 text-emerald-300 hover:text-emerald-100 px-2.5 py-1 rounded transition-all shadow-sm active:scale-95"
                            title="点击开启一键全系统健康自检与隐患排查 (1-2秒内输出巡检诊断报告)"
                        >
                            <Activity size={12} className="text-emerald-400 animate-pulse" />
                            <span>一键全系统体检</span>
                        </button>

                        <button 
                            onClick={onOpenTradeModal} 
                            className="flex items-center gap-1 text-[10px] bg-slate-800 border border-slate-700 px-2 py-1 rounded text-slate-300 hover:text-white transition-colors"
                        >
                            <List size={12}/> {activeTab === 'BACKTEST' ? '回测流水' : '历史流水'}
                        </button>
                        {/* Sort controls group */}
                        <div className="flex items-center bg-slate-900 border border-slate-800 rounded p-0.5 gap-0.5">
                            <button 
                                type="button"
                                onClick={() => {
                                    if (sortKey === 'PNL_PCT') {
                                        setSortMode(sortMode === 'DESC' ? 'ASC' : 'DESC');
                                    } else {
                                        setSortKey('PNL_PCT');
                                        setSortMode('DESC');
                                    }
                                }}
                                className={`flex items-center gap-0.5 text-[10px] px-1.5 py-1 rounded transition-all ${sortKey === 'PNL_PCT' ? 'bg-indigo-600 text-white font-bold' : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/40'}`}
                                title="按盈亏比例 (%) 排序"
                            >
                                <span>盈亏%</span>
                                {sortKey === 'PNL_PCT' && (sortMode === 'DESC' ? <ArrowDown size={10}/> : <ArrowUp size={10}/>)}
                            </button>

                            <button 
                                type="button"
                                onClick={() => {
                                    if (sortKey === 'AMOUNT') {
                                        setSortMode(sortMode === 'DESC' ? 'ASC' : 'DESC');
                                    } else {
                                        setSortKey('AMOUNT');
                                        setSortMode('DESC');
                                    }
                                }}
                                className={`flex items-center gap-0.5 text-[10px] px-1.5 py-1 rounded transition-all ${sortKey === 'AMOUNT' ? 'bg-indigo-600 text-white font-bold' : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/40'}`}
                                title="按持仓数量/大小 (USDT) 排序"
                            >
                                <span>持仓</span>
                                {sortKey === 'AMOUNT' && (sortMode === 'DESC' ? <ArrowDown size={10}/> : <ArrowUp size={10}/>)}
                            </button>

                            <button 
                                type="button"
                                onClick={() => {
                                    if (sortKey === 'PNL_AMOUNT') {
                                        setSortMode(sortMode === 'DESC' ? 'ASC' : 'DESC');
                                    } else {
                                        setSortKey('PNL_AMOUNT');
                                        setSortMode('DESC');
                                    }
                                }}
                                className={`flex items-center gap-0.5 text-[10px] px-1.5 py-1 rounded transition-all ${sortKey === 'PNL_AMOUNT' ? 'bg-indigo-600 text-white font-bold' : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/40'}`}
                                title="按盈亏金额 (USDT) 排序"
                            >
                                <span>盈亏额</span>
                                {sortKey === 'PNL_AMOUNT' && (sortMode === 'DESC' ? <ArrowDown size={10}/> : <ArrowUp size={10}/>)}
                            </button>
                        </div>

                        {/* Hover & Pin Lock Indicator / Toggle */}
                        <button
                            type="button"
                            onClick={() => setIsPinLocked(!isPinLocked)}
                            className={`flex items-center gap-1 text-[10px] px-2 py-1 rounded transition-all border font-bold ${
                                isPinLocked 
                                    ? 'bg-amber-500/20 text-amber-300 border-amber-500/50 shadow-[0_0_8px_rgba(245,158,11,0.2)]'
                                    : isHoveredOnList 
                                        ? 'bg-indigo-950/60 text-indigo-300 border-indigo-500/40' 
                                        : 'bg-slate-800 text-slate-400 border-slate-700 hover:text-slate-200'
                            }`}
                            title={isPinLocked ? "已常驻固定持仓列表顺序（点击解锁）" : (isHoveredOnList ? "鼠标悬停中：已锁定列表顺序，防止价格跳动引起位置变化" : "点击可常驻锁定当前持仓顺序")}
                        >
                            {isListOrderLocked ? <Lock size={11} className={isPinLocked ? "text-amber-400" : "text-indigo-400"} /> : <Unlock size={11} className="text-slate-500" />}
                            <span>{isPinLocked ? "已常驻锁定" : isHoveredOnList ? "悬停锁定中" : "悬停防跳"}</span>
                        </button>
                        <button 
                            onClick={handleBatchCloseWithConfirm} 
                            className={`flex items-center gap-1 text-[10px] px-2 py-1 rounded transition-colors border ${confirmClear ? 'bg-red-600 hover:bg-red-700 text-white border-red-400 animate-pulse' : 'bg-slate-800 hover:bg-red-900/50 text-slate-400 border-slate-700'}`}
                            title="清空当前所有持仓"
                        >
                            {confirmClear ? <AlertCircle size={12}/> : <Trash2 size={12}/>} {confirmClear ? '确认?' : '一键清仓'}
                        </button>
                        <button 
                            onClick={handleClearRecordsWithConfirm} 
                            className={`p-1 rounded transition-colors border ${confirmClearRecords ? 'bg-red-600 text-white border-red-400' : 'bg-slate-800 border-slate-700 text-slate-500 hover:text-red-400'}`}
                            title="清除所有交易流水记录"
                        >
                             {confirmClearRecords ? <AlertCircle size={14}/> : <Trash2 size={14}/>}
                        </button>
                    </div>
                </div>

                {/* 分类筛选按钮栏 */}
                <div className="bg-[#0e121a] px-4 py-1.5 border-t border-slate-800/80 flex items-center gap-1.5 overflow-x-auto text-[10px] font-bold shrink-0 custom-scrollbar">
                    <span className="text-slate-500 mr-1 uppercase">分类筛选:</span>
                    <button
                        onClick={() => setPositionFilter('ALL')}
                        className={`px-2 py-0.5 rounded transition-colors ${positionFilter === 'ALL' ? 'bg-indigo-600 text-white' : 'bg-slate-900 text-slate-400 hover:text-white'}`}
                    >
                        全部 ({sortedPositions.length})
                    </button>
                    <button
                        onClick={() => setPositionFilter('STD_LONG_WIN')}
                        className={`px-2 py-0.5 rounded transition-colors ${positionFilter === 'STD_LONG_WIN' ? 'bg-emerald-600 text-white' : 'bg-emerald-950/40 text-emerald-400 border border-emerald-500/30'}`}
                    >
                        标多·盈 ({stdLongWinCount})
                    </button>
                    <button
                        onClick={() => setPositionFilter('STD_LONG_LOSS')}
                        className={`px-2 py-0.5 rounded transition-colors ${positionFilter === 'STD_LONG_LOSS' ? 'bg-red-600 text-white' : 'bg-red-950/40 text-red-400 border border-red-500/30'}`}
                    >
                        标多·亏 ({stdLongLossCount})
                    </button>
                    <button
                        onClick={() => setPositionFilter('STD_SHORT_WIN')}
                        className={`px-2 py-0.5 rounded transition-colors ${positionFilter === 'STD_SHORT_WIN' ? 'bg-emerald-600 text-white' : 'bg-emerald-950/40 text-emerald-400 border border-emerald-500/30'}`}
                    >
                        标空·盈 ({stdShortWinCount})
                    </button>
                    <button
                        onClick={() => setPositionFilter('STD_SHORT_LOSS')}
                        className={`px-2 py-0.5 rounded transition-colors ${positionFilter === 'STD_SHORT_LOSS' ? 'bg-red-600 text-white' : 'bg-red-950/40 text-red-400 border border-red-500/30'}`}
                    >
                        标空·亏 ({stdShortLossCount})
                    </button>
                    <button
                        onClick={() => setPositionFilter('HEDGE')}
                        className={`px-2 py-0.5 rounded transition-colors flex items-center gap-1 ${positionFilter === 'HEDGE' ? 'bg-indigo-600 text-white' : 'bg-indigo-950/40 text-indigo-300 border border-indigo-500/30'}`}
                    >
                        <span>对冲 ({hedgeCount})</span>
                        <span className="text-[9px] opacity-75 font-normal">[{hedgeMethodSummary}]</span>
                    </button>
                </div>
            </div>
            
            {/* Scrollable Position Items Container */}
            <div className="flex-1 overflow-y-auto custom-scrollbar flex flex-col relative">
                {sortedPositions.length === 0 ? (
                    activeTab === 'BACKTEST' ? (
                        <div className="flex-1 flex flex-col items-center justify-center p-6 text-slate-400 space-y-4">
                            <div className="p-3 bg-indigo-500/10 rounded-full text-indigo-400">
                                <History size={36} />
                            </div>
                            <div className="text-center max-w-sm">
                                <h3 className="text-sm font-bold text-slate-200">无当前活跃的回测仿真持仓</h3>
                                <p className="text-xs text-slate-500 mt-1">进入 [回测模式] 并启动 [交互式仿真沙盒] 以查看回测状态下的实时仿真持仓。</p>
                            </div>
                            
                            {latestReport && (
                                <div className="w-full max-w-md bg-slate-900/40 border border-slate-800/80 rounded-xl p-4 mt-4 space-y-3">
                                    <div className="flex items-center justify-between border-b border-slate-800/50 pb-2">
                                        <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">最近一次回测报告汇总 (LATEST REPORT)</span>
                                        <span className="text-[9px] font-mono text-indigo-400 bg-indigo-950 px-2 py-0.5 rounded border border-indigo-500/20">
                                            {new Date(latestReport.runTime).toLocaleDateString()}
                                        </span>
                                    </div>
                                    <div className="grid grid-cols-2 gap-3">
                                        <div className="bg-[#0e121a]/80 p-2.5 rounded border border-slate-800/50">
                                            <div className="text-[9px] text-slate-500 font-bold uppercase tracking-wider">总净值盈亏</div>
                                            <div className={`text-base font-mono font-bold mt-1 ${(latestReport.stats?.totalPnl ?? 0) >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                                                {(latestReport.stats?.totalPnl ?? 0) >= 0 ? '+' : ''}{(latestReport.stats?.totalPnl ?? 0).toFixed(2)} USDT
                                            </div>
                                        </div>
                                        <div className="bg-[#0e121a]/80 p-2.5 rounded border border-slate-800/50">
                                            <div className="text-[9px] text-slate-500 font-bold uppercase tracking-wider">总交易次数</div>
                                            <div className="text-base font-mono font-bold mt-1 text-slate-200">{latestReport.stats?.totalTrades ?? 0} 次</div>
                                        </div>
                                        <div className="bg-[#0e121a]/80 p-2.5 rounded border border-slate-800/50">
                                            <div className="text-[9px] text-slate-500 font-bold uppercase tracking-wider">胜率 (Win Rate)</div>
                                            <div className="text-base font-mono font-bold mt-1 text-emerald-400">{(latestReport.stats?.winRate ?? 0).toFixed(1)}%</div>
                                        </div>
                                        <div className="bg-[#0e121a]/80 p-2.5 rounded border border-slate-800/50">
                                            <div className="text-[9px] text-slate-500 font-bold uppercase tracking-wider">盈亏比 (PF)</div>
                                            <div className="text-base font-mono font-bold mt-1 text-amber-400">{(latestReport.stats?.profitFactor ?? 0).toFixed(2)}</div>
                                        </div>
                                    </div>
                                    <div className="text-center pt-2 border-t border-slate-800/30">
                                        {(() => {
                                            const reportSymbols = Array.isArray(latestReport?.symbols) ? latestReport.symbols : [];
                                            return (
                                                <span className="text-[9px] font-mono text-slate-500 uppercase tracking-widest">
                                                    币种: {reportSymbols.length > 0 ? reportSymbols.slice(0, 4).join(', ') : '--'}{reportSymbols.length > 4 ? ` 等 ${reportSymbols.length}个` : ''}
                                                </span>
                                            );
                                        })()}
                                    </div>
                                </div>
                            )}
                        </div>
                    ) : (
                        <EmptyPositions onOpenScanner={onOpenScanner} />
                    )
                ) : filteredPositions.length === 0 ? (
                    <div className="flex-1 flex flex-col items-center justify-center p-8 text-slate-500 space-y-2">
                        <div className="text-xs font-bold text-slate-400">当前分类筛选下暂无匹配的持仓币种</div>
                        <button 
                            onClick={() => setPositionFilter('ALL')}
                            className="text-[10px] bg-slate-800 hover:bg-slate-700 text-indigo-400 px-3 py-1 rounded border border-slate-700 transition-colors"
                        >
                            查看全部持仓 ({sortedPositions.length})
                        </button>
                    </div>
                ) : (() => {
                    const renderedZeroedLegASymbols = new Set<string>();
                    return filteredPositions.map((p, idx) => {
                        const livePrice = p.isBacktestRecord 
                            ? (p.markPrice || p.entryPrice) 
                            : resolvePrice(p.symbol, safeRealPrices, p.markPrice || p.entryPrice, p.exchange);
                        
                        // RE-CALCULATE Live PnL in UI for instant feedback (Simulator tick handles logic, but UI shows real-time)
                        let calcLivePrice = livePrice;
                        if (p.entryPrice > 0 && livePrice > 0) {
                            const ratio = livePrice / p.entryPrice;
                            if (ratio > 500) calcLivePrice = livePrice / 1000;
                            else if (ratio < 0.002) calcLivePrice = livePrice * 1000;
                        }

                        const priceDiff = p.side === PositionSide.LONG ? calcLivePrice - p.entryPrice : p.entryPrice - calcLivePrice;
                        const currentPnl = priceDiff * p.amount;
                        const currentPnlPct = p.entryPrice > 0 ? (priceDiff / p.entryPrice) * 100 : 0;
                        
                        const hasAmmo = (p.cumulativeHedgeProfit || 0) > 0;
                        
                        // 🔒【只有在正在防爆对冲期间，才读取和展示负债帐单】
                        let mainPos: Position | undefined;
                        let hedgePos: Position | undefined;
                        
                        const pNormSym = normalizeSymbol(p.symbol);
                        const isThisHedge = !!p.mainPositionId || p.entryId?.startsWith('HEDGE_');
                        if (isThisHedge) {
                            hedgePos = p;
                            mainPos = safePositions.find(x => x.entryId === p.mainPositionId || (normalizeSymbol(x.symbol) === pNormSym && x.side !== p.side && !x.mainPositionId && !x.entryId?.startsWith('HEDGE_')));
                        } else {
                            mainPos = p;
                            hedgePos = safePositions.find(x => x.mainPositionId === p.entryId || (normalizeSymbol(x.symbol) === pNormSym && x.side !== p.side && (x.mainPositionId || x.entryId?.startsWith('HEDGE_') || x.isHedged)));
                        }

                        const staircaseState = activeTab === 'LIVE' ? staircaseStates?.[pNormSym] : undefined;
                        const snState = staircaseState?.sevenNodeState;
                        const isStaircaseActiveCycle = Boolean(
                            snState &&
                            snState.currentNode >= 1 &&
                            staircaseState?.stage !== 'ALL_DONE' &&
                            (snState.hedge.amountU > 0 || snState.legB.amountU > 0)
                        );
                        const staircaseRealizedLossU = isStaircaseActiveCycle && snState
                            ? Math.max(snState.legA.realizedCutLossU || 0, snState.legA.debtAmountU || 0)
                            : 0;

                        // 判定是否处于正在防爆对冲状态：
                        // 1. 存在对冲对手单 (hedgePos 存在且数量 > 0)；
                        // 2. 本身为对冲仓位 (p.mainPositionId) 或主仓已触发对冲标记 (p.isHedged)；
                        // 3. 处于断臂砍仓等待补仓的对冲周期 (p.isAmputated 且数量 > 0)；
                        // 4. 存在单币累计负债或对冲亏损 (p.cumulativeAmputationLoss > 0 或 p.cumulativeHedgeLoss > 0 或 7节点实亏 > 0)
                        const isUnderActiveHedge = !p.isUnshackled && (
                            !!hedgePos || 
                            !!p.mainPositionId || 
                            !!p.isHedged || 
                            (!!p.isAmputated && (p.amputatedAmount || 0) > 0) ||
                            (p.cumulativeAmputationLoss || 0) > 0 ||
                            (p.cumulativeHedgeLoss || 0) > 0 ||
                            isStaircaseActiveCycle
                        );

                        const isHedgedMode = isUnderActiveHedge;
                        const isModule1Active = settings.profit?.enabled || settings.profit?.stopLoss?.enabled;
                        
                        let totalDebt = 0;
                        let showHedgeStats = false;
                        
                        if (isHedgedMode && (mainPos || staircaseRealizedLossU > 0)) {
                            showHedgeStats = true;
                                let mPnl = 0;
                                if (mainPos) {
                                    const mLivePrice = mainPos.isBacktestRecord 
                                        ? (mainPos.markPrice || mainPos.entryPrice) 
                                        : resolvePrice(mainPos.symbol, safeRealPrices, mainPos.markPrice || mainPos.entryPrice, mainPos.exchange);
                                    const mDiff = mainPos.side === PositionSide.LONG ? mLivePrice - mainPos.entryPrice : mainPos.entryPrice - mLivePrice;
                                    mPnl = mDiff * mainPos.amount;
                                }
                                
                                let hPnl = 0;
                                if (hedgePos) {
                                    const hLivePrice = hedgePos.isBacktestRecord 
                                        ? (hedgePos.markPrice || hedgePos.entryPrice) 
                                        : resolvePrice(hedgePos.symbol, safeRealPrices, hedgePos.markPrice || hedgePos.entryPrice, hedgePos.exchange);
                                    const hDiff = hedgePos.side === PositionSide.LONG ? hLivePrice - hedgePos.entryPrice : hedgePos.entryPrice - hLivePrice;
                                    hPnl = hDiff * hedgePos.amount;
                                }

                                const symbolAmputationLoss = Math.max(
                                    mainPos?.cumulativeAmputationLoss || 0,
                                    hedgePos ? (hedgePos.cumulativeAmputationLoss || 0) : 0,
                                    staircaseRealizedLossU
                                );

                                const cumulativeLoss = 
                                    (mainPos?.cumulativeHedgeLoss || 0) + 
                                    symbolAmputationLoss;

                                // Strategy 3: Callback Profit Clear (蚂蚁搬家)
                                if (settings.stopLoss?.callbackProfitClear) {
                                    let currentFloatingLoss = 0;

                                    if (mPnl < 0) currentFloatingLoss += Math.abs(mPnl);
                                    if (hedgePos && hPnl < 0) currentFloatingLoss += Math.abs(hPnl);

                                    totalDebt = currentFloatingLoss + cumulativeLoss;
                                } 
                                // Strategy 2: Hedge Profit Clear (将错就错)
                                else if (settings.stopLoss?.hedgeProfitClear) {
                                    let currentFloatingLoss = 0;

                                    if (mPnl < 0) currentFloatingLoss += Math.abs(mPnl);
                                    if (hedgePos && hPnl < 0) currentFloatingLoss += Math.abs(hPnl);

                                    totalDebt = cumulativeLoss + currentFloatingLoss;
                                } else {
                                    // Default display if no specific strategy is selected
                                    totalDebt = (mPnl < 0 ? Math.abs(mPnl) : 0) + (hPnl < 0 ? Math.abs(hPnl) : 0) + cumulativeLoss;
                                }
                        }

                        const isLegBEntry = Boolean(p.entryId?.startsWith('SEVEN_B_') || p.triggerReason?.includes('七节点子账本B'));
                        let staircaseLegLabel: string | undefined;
                        if (isStaircaseActiveCycle && snState && !isThisHedge) {
                            if (isLegBEntry) {
                                staircaseLegLabel = '原仓位 B (子账本)';
                            } else if (snState.legA.amountU <= 0 && snState.legB.amountU > 0) {
                                staircaseLegLabel = '原仓位 B · 对冲中';
                            } else if (snState.legA.amountU > 0) {
                                staircaseLegLabel = '原仓位 A · 对冲中';
                            }
                        }

                        const shouldShowZeroedLegA = Boolean(
                            staircaseState &&
                            snState &&
                            isStaircaseActiveCycle &&
                            snState.legA.amountU <= 0 &&
                            !renderedZeroedLegASymbols.has(pNormSym) &&
                            (positionFilter === 'ALL' || positionFilter === 'HEDGE')
                        );

                        let zeroedRowElement: React.ReactNode = null;
                        if (shouldShowZeroedLegA && staircaseState && snState) {
                            renderedZeroedLegASymbols.add(pNormSym);
                            const symPositions = activePositionsList.filter(x => normalizeSymbol(x.symbol) === pNormSym);
                            const symHedgeSide = snState.side === 'LONG' ? PositionSide.SHORT : PositionSide.LONG;
                            const symMainSide = snState.side === 'LONG' ? PositionSide.LONG : PositionSide.SHORT;
                            const symHedgePos = symPositions.find(
                                x => !!x.mainPositionId || x.entryId?.startsWith('HEDGE_') || x.side === symHedgeSide
                            );
                            const symLegBPos = symPositions.find(
                                x => x.entryId?.startsWith('SEVEN_B_') || x.triggerReason?.includes('七节点子账本B')
                            ) ?? symPositions.find(
                                x => !x.mainPositionId && !x.entryId?.startsWith('HEDGE_') && x.side === symMainSide
                            );

                            const normLegPrice = (refEntry: number) => {
                                if (!(refEntry > 0) || !(livePrice > 0)) return livePrice;
                                const ratio = livePrice / refEntry;
                                if (ratio > 500) return livePrice / 1000;
                                if (ratio < 0.002) return livePrice * 1000;
                                return livePrice;
                            };

                            const hPrice = normLegPrice(symHedgePos?.entryPrice || snState.hedge.avgEntryPrice || 0);
                            const symHedgePnlU = symHedgePos && symHedgePos.entryPrice > 0 && hPrice > 0
                                ? (symHedgePos.side === PositionSide.LONG
                                    ? hPrice - symHedgePos.entryPrice
                                    : symHedgePos.entryPrice - hPrice) * symHedgePos.amount
                                : (snState.hedge.qty > 0 && snState.hedge.avgEntryPrice > 0 && hPrice > 0
                                    ? (symHedgeSide === PositionSide.LONG
                                        ? hPrice - snState.hedge.avgEntryPrice
                                        : snState.hedge.avgEntryPrice - hPrice) * snState.hedge.qty
                                    : Number(snState.hedge.pnlU || 0));

                            const bPrice = normLegPrice(symLegBPos?.entryPrice || snState.legB.avgEntryPrice || 0);
                            const symLegBPnlU = symLegBPos && symLegBPos.entryPrice > 0 && bPrice > 0
                                ? (symLegBPos.side === PositionSide.LONG
                                    ? bPrice - symLegBPos.entryPrice
                                    : symLegBPos.entryPrice - bPrice) * symLegBPos.amount
                                : (snState.legB.qty > 0 && snState.legB.avgEntryPrice > 0 && bPrice > 0
                                    ? (symMainSide === PositionSide.LONG
                                        ? bPrice - snState.legB.avgEntryPrice
                                        : snState.legB.avgEntryPrice - bPrice) * snState.legB.qty
                                    : Number(snState.legB.unrealizedPnlU || 0));

                            zeroedRowElement = (
                                <ZeroedLegARow
                                    symbol={p.symbol}
                                    state={staircaseState}
                                    livePrice={calcLivePrice}
                                    hedgePnlU={symHedgePnlU}
                                    legBPnlU={symLegBPnlU}
                                    onShowHistory={onShowHistory}
                                    onOpenChart={onOpenChart}
                                />
                            );
                        }

                        return (
                            <React.Fragment key={`${p.symbol}-${p.side}-${p.entryId}-${idx}`}>
                                {zeroedRowElement}
                                <PositionItem 
                                    p={p}
                                    idx={idx}
                                    livePrice={livePrice}
                                    currentPnl={currentPnl}
                                    currentPnlPct={currentPnlPct}
                                    showHedgeStats={showHedgeStats}
                                    totalDebt={totalDebt}
                                    isHedgedMode={isHedgedMode}
                                    isModule1Active={isModule1Active}
                                    hasAmmo={hasAmmo}
                                    onOpenChart={onOpenChart}
                                    onShowHistory={onShowHistory}
                                    onClosePosition={onClosePosition}
                                    onOpenSettings={(pos) => setSettingsTargetPosition(pos)}
                                    onAddPosition={(pos) => setAddPositionTarget(pos)}
                                    onVerifyPosition={onVerifyPosition}
                                    onManualHedge={onManualHedge}
                                    onManualAmputate={onManualAmputate}
                                    onManualRefill={onManualRefill ? (pos) => setRefillTargetPosition(pos) : undefined}
                                    onManualClosePair={onManualClosePair}
                                    aiSmartMasterEnabled={settings?.profit?.aiSmartMasterEnabled}
                                    globalProfitSettings={settings?.profit}
                                    globalHedgingSettings={settings?.hedging}
                                    isManuallyClosed={Boolean(manuallyClosedSymbols?.has(p.symbol))}
                                    hasCustomSettings={!!p.customProfitSettings}
                                    hedgeTriggerReason={p.triggerReason || hedgePos?.triggerReason || mainPos?.triggerReason}
                                    hasActiveOpposingHedge={!!hedgePos}
                                    staircaseLegLabel={staircaseLegLabel}
                                />
                            </React.Fragment>
                        );
                    });
                })()}
            </div>

            {/* ⚡ 智能补仓 / DCA 策略参数控制面板 (嵌入在当前持仓列表正下方，彻底不遮挡持仓) */}
            {isDcaOpen && (
                <div className="p-3 bg-[#0a0d12] border-t border-amber-500/40 border-b border-slate-800 animate-in slide-in-from-top-2 duration-150">
                    <DcaInlineCard 
                        settings={settings}
                        onUpdateSettings={onUpdateSettings}
                        activePositions={safePositions}
                        realPrices={safeRealPrices}
                        onManualDca={onManualRefill}
                        onClose={() => setIsDcaOpen(false)}
                    />
                </div>
            )}

            {/* 🔄 平仓后自动复开 / Reopen 策略参数控制面板 (嵌入在当前持仓列表正下方) */}
            {isReopenOpen && (
                <div className="p-3 bg-[#0a0d12] border-t border-indigo-500/40 border-b border-slate-800 animate-in slide-in-from-top-2 duration-150">
                    <ReopenInlineCard 
                        onClose={() => setIsReopenOpen(false)}
                    />
                </div>
            )}

            {settingsTargetPosition && (
                <PositionSettingsModal 
                    position={settingsTargetPosition}
                    globalSettings={settings}
                    isOpen={!!settingsTargetPosition}
                    onClose={() => setSettingsTargetPosition(null)}
                    onSave={(symbol, customSettings) => {
                        if (onUpdateCustomSettings) {
                            onUpdateCustomSettings(symbol, customSettings);
                        }
                    }}
                />
            )}

            {addPositionTarget && (
                <AddPositionModal 
                    isOpen={!!addPositionTarget}
                    position={addPositionTarget}
                    livePrice={addPositionTarget ? (safeRealPrices[normalizeSymbol(addPositionTarget.symbol)] || addPositionTarget.markPrice) : 0}
                    walletBalance={walletBalance}
                    onClose={() => setAddPositionTarget(null)}
                    onConfirmAddPosition={(symbol, side, amountUsdt, customPrice) => {
                        if (onAddPosition) {
                            onAddPosition(symbol, side, amountUsdt, customPrice);
                        } else if ((window as any).simulator) {
                            (window as any).simulator.increasePosition(symbol, side, amountUsdt, customPrice);
                        }
                    }}
                />
            )}

            {refillTargetPosition && (
                <RefillPositionModal
                    isOpen={!!refillTargetPosition}
                    position={refillTargetPosition}
                    allPositions={safePositions}
                    activeExchange={settings?.system?.activeExchange || 'BINANCE'}
                    livePrice={resolvePrice(refillTargetPosition.symbol, safeRealPrices, refillTargetPosition.markPrice || refillTargetPosition.entryPrice) || refillTargetPosition.markPrice || refillTargetPosition.entryPrice}
                    onClose={() => setRefillTargetPosition(null)}
                    onConfirmRefill={(pos, customQty, tier) => {
                        if (onManualRefill) {
                            onManualRefill(pos, { customQty, tier });
                        }
                    }}
                />
            )}

            {showDiagnosticsModal && (
                <SystemDiagnosticsModal 
                    isOpen={showDiagnosticsModal} 
                    onClose={() => setShowDiagnosticsModal(false)} 
                />
            )}
        </div>
    );
};
