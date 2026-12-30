import React, { useState } from 'react';
import { Position, PositionSide } from '../../../types';
import { Shield, Target, Zap, History, Clock, BarChart2, Settings, Brain, RefreshCw, AlertTriangle, PlusCircle } from 'lucide-react';
import { formatPrice, normalizePriceKey } from '../../../services/symbolUtils';
import { RealtimePriceSpan } from '../../../components/RealtimePriceSpan';
import { RealtimePnlSpan } from '../../../components/RealtimePnlSpan';
import { RealtimeClockSpan } from '../../../components/RealtimeClockSpan';
import { getCoinChineseName } from '../../../services/coinNames';

/**
 * 本地获取 AI 智能开启的真实百分比阈值，避免循环依赖
 */
function getAiActivationThreshold(aiSettings: any): number {
    if (!aiSettings) return 3.5;
    if (aiSettings.activationProfitPercent !== undefined && aiSettings.activationProfitPercent !== null) {
        return aiSettings.activationProfitPercent;
    }
    if (aiSettings.activationProfit !== undefined && aiSettings.activationProfit !== null) {
        const val = aiSettings.activationProfit;
        if (val === 60) {
            return 6.0;
        }
        return val;
    }
    return 3.5;
}

function getStrategyNameById(id?: string): string {
    if (!id) return '';
    if (id === 'manual') return '手动';
    try {
        const saved = localStorage.getItem('SCANNER_STRATEGIES_LIST');
        if (saved) {
            const list = JSON.parse(saved);
            if (Array.isArray(list)) {
                const found = list.find((s: any) => s.id === id);
                if (found && found.name) {
                    return found.name;
                }
            }
        }
    } catch (e) {}
    const num = id.replace('strat-', '');
    if (num && !isNaN(Number(num)) && Number(num) < 1000) {
        return `自动选币 ${num}`;
    }
    return id;
}

/**
 * 格式化对冲启动条件显示：
 * 严格按照实际触发原因显示：
 * - 亏损值（X）%启动防爆对冲
 * - （300）天极值（X）%启动防爆对冲
 * - 短期极值（X）%启动防爆对冲
 * - EMA(X)防火墙启动防爆对冲
 * - 破位振幅（X）%启动防爆对冲
 * - 手动启动防爆对冲
 */
function formatSingleHedgeReason(trimmed: string, hedgeSettings?: any): string {
    if (!trimmed) return '';

    // 1. 亏损值触发
    const lossMatch = trimmed.match(/亏损达到\s*([\d.]+)%/) || trimmed.match(/亏损[^\d]*([\d.]+)%/);
    if (lossMatch) {
        return `亏损值（${lossMatch[1]}）%`;
    }
    if (trimmed.includes('亏损')) {
        const lossVal = hedgeSettings?.triggerLossPercent ?? 1.0;
        return `亏损值（${lossVal}）%`;
    }

    // 2. 300天极值触发
    if (trimmed.includes('300天极值') || trimmed.includes('300天') || trimmed.includes('极值对冲启动价') || trimmed.includes('极值防爆')) {
        const extremePct = hedgeSettings?.extremeHedgePercent ?? 0.8;
        return `（300）天极值（${extremePct}）%`;
    }

    // 3. 短期极值触发
    if (trimmed.includes('短期极值')) {
        const shortPct = hedgeSettings?.shortTermExtremePercent ?? 0.5;
        return `短期极值（${shortPct}）%`;
    }

    // 4. EMA 防火墙触发
    const emaMatch = trimmed.match(/EMA(\d+)/);
    if (emaMatch || trimmed.includes('防火墙') || trimmed.includes('EMA')) {
        const emaPeriod = emaMatch ? emaMatch[1] : (hedgeSettings?.trendHedgeEmaPeriod || 80);
        return `EMA${emaPeriod}防火墙`;
    }

    // 5. 破位触发
    const breakMatch = trimmed.match(/振幅\s*([\d.]+)%/);
    if (breakMatch || trimmed.includes('振幅') || trimmed.includes('破位')) {
        const breakVal = breakMatch ? breakMatch[1] : (hedgeSettings?.breakKLineRatio ?? 20);
        return `破位振幅（${breakVal}）%`;
    }

    // 6. 手动开启
    if (trimmed.includes('手动')) {
        return '手动';
    }

    // 7. 自定义具体文本
    if (trimmed && trimmed !== '自动防爆对冲' && trimmed !== '对冲策略触发' && trimmed !== '实盘发现/触发开仓') {
        return trimmed;
    }

    return '';
}

function formatStaircaseCompactReason(rawReason: string, hedgedPos?: Position): string | null {
    if (!rawReason.includes('阶梯防爆') && !rawReason.includes('阶梯换仓')) {
        return null;
    }

    if (rawReason.includes('解套还原')) {
        return rawReason.includes('清退新增') ? '解套还原 · 清退增仓' : '解套还原 · 平对冲';
    }

    const roundMatch = rawReason.match(/第\s*(\d+)\s*轮/);
    const round = roundMatch ? roundMatch[1] : '1';

    const stepMatch = rawReason.match(/第\s*(\d+)\s*\/\s*(\d+)\s*阶/);
    const step = stepMatch ? stepMatch[1] : '1';
    const totalSteps = stepMatch ? stepMatch[2] : '4';

    const sideAmountMatch = rawReason.match(/\(\s*(LONG|SHORT)(?:\s+([\d.]+)\s*U?)?\s*\)/i);
    const side = sideAmountMatch
        ? sideAmountMatch[1].toUpperCase()
        : hedgedPos
          ? (hedgedPos.side === PositionSide.LONG ? 'LONG' : 'SHORT')
          : '';

    let amountNum: number | null = null;
    if (sideAmountMatch && sideAmountMatch[2]) {
        const parsed = Number(sideAmountMatch[2]);
        if (Number.isFinite(parsed) && parsed > 0) amountNum = parsed;
    } else if (hedgedPos) {
        const inferred = Number(hedgedPos.cost_usdt) > 0
            ? Number(hedgedPos.cost_usdt)
            : Number(hedgedPos.amount || 0) * Number(hedgedPos.entryPrice || hedgedPos.markPrice || 0);
        if (Number.isFinite(inferred) && inferred > 0) amountNum = inferred;
    }
    const amountText = amountNum !== null
        ? (Math.abs(amountNum - Math.round(amountNum)) < 0.005
            ? `${Math.round(amountNum)}U`
            : `${amountNum.toFixed(2).replace(/\.?0+$/, '')}U`)
        : '';

    const lossMatch = rawReason.match(/主仓浮亏\s*([\d.]+)%/);
    const lossText = lossMatch ? `（亏${lossMatch[1]}%）` : '';

    const head = `第${round}轮 · ${step}/${totalSteps}阶对冲`;
    const meta = [side, amountText].filter(Boolean).join(' ');
    return `${head}${meta ? ` ${meta}` : ''}${lossText}`;
}

function formatHedgeTriggerDisplay(triggerReason?: string, hedgedPos?: Position, hedgeSettings?: any): string {
    const rawReason = triggerReason || '';

    const staircaseCompact = formatStaircaseCompactReason(rawReason, hedgedPos);
    if (staircaseCompact) {
        return staircaseCompact;
    }

    // 如果包含具体原因（包括多条件组合 | ），进行拆分格式化
    if (rawReason && rawReason !== '自动防爆对冲' && rawReason !== '对冲策略触发' && rawReason !== '实盘发现/触发开仓') {
        const parts = rawReason.split('|').map(p => formatSingleHedgeReason(p.trim(), hedgeSettings)).filter(Boolean);
        if (parts.length > 0) {
            // 去重
            const uniqueParts = Array.from(new Set(parts));
            return `${uniqueParts.join(' + ')}启动防爆对冲`;
        }
    }

    // 如果未记录具体字符串，根据当前持仓数据特征判断（绝不盲目默认300天极值）
    if (hedgedPos) {
        // 判断是否为亏损触发
        if (hedgedPos.unrealizedPnLPercentage !== undefined && hedgedPos.unrealizedPnLPercentage <= -Math.abs(hedgeSettings?.triggerLossPercent ?? 1.0)) {
            const lossVal = hedgeSettings?.triggerLossPercent ?? 1.0;
            return `亏损值（${lossVal}）%启动防爆对冲`;
        }
        // 判断是否为300天极值触发
        if (hedgedPos.extremeHedgeTriggerPrice !== undefined && hedgedPos.markPrice !== undefined && hedgedPos.markPrice > 0) {
            const isBreached = hedgedPos.side === PositionSide.LONG 
                ? hedgedPos.markPrice <= hedgedPos.extremeHedgeTriggerPrice 
                : hedgedPos.markPrice >= hedgedPos.extremeHedgeTriggerPrice;
            if (isBreached) {
                const extremePct = hedgeSettings?.extremeHedgePercent ?? 0.8;
                return `（300）天极值（${extremePct}）%启动防爆对冲`;
            }
        }
    }

    // 默认展示
    return '启动防爆对冲';
}

interface Props {
    p: Position;
    idx: number;
    livePrice: number;
    currentPnl: number;
    currentPnlPct: number;
    showHedgeStats: boolean;
    totalDebt: number;
    isHedgedMode: boolean;
    isModule1Active: boolean;
    hasAmmo: boolean;
    onOpenChart: (symbol: string, price?: number, time?: number, timeframe?: string, side?: PositionSide | string, source?: string, signalCandle?: any) => void;
    onShowHistory: (symbol: string) => void;
    onClosePosition: (symbol: string, side: PositionSide) => void;
    onVerifyPosition: (position: Position) => void;
    onOpenSettings?: (position: Position) => void;
    onManualHedge?: (position: Position) => void;
    onManualAmputate?: (position: Position) => void;
    onManualRefill?: (position: Position) => void;
    onManualClosePair?: (position: Position) => void;
    onAddPosition?: (position: Position) => void;
    aiSmartMasterEnabled?: boolean;
    globalProfitSettings?: any;
    globalHedgingSettings?: any;
    isManuallyClosed?: boolean;
    hasCustomSettings?: boolean;
    hedgeTriggerReason?: string;
    hasActiveOpposingHedge?: boolean;
    staircaseLegLabel?: string;
}

// @LOCKED: PositionItem logic
export const PositionItem: React.FC<Props> = React.memo(({
    p, idx, livePrice, currentPnl, currentPnlPct, showHedgeStats, totalDebt, isHedgedMode, isModule1Active, hasAmmo,
    onOpenChart, onShowHistory, onClosePosition, onVerifyPosition, onOpenSettings, onManualHedge, onManualAmputate, onManualRefill, onManualClosePair, onAddPosition, aiSmartMasterEnabled = true, globalProfitSettings, globalHedgingSettings, isManuallyClosed, hasCustomSettings, hedgeTriggerReason, hasActiveOpposingHedge, staircaseLegLabel
}) => {
    const [isRefreshing, setIsRefreshing] = useState(false);
    const isHedgedActive = p.isHedged || !!p.mainPositionId;

    // AI Dynamic Status & Activation Checks
    const profitSettings = p.customProfitSettings || globalProfitSettings;
    const currentProfitMode = profitSettings?.profitMode;
    const oEnabledMap = profitSettings?.oEnabledMap || {};
    const isAiMode = oEnabledMap['AI'] === true;
    const isAiEnabled = (aiSmartMasterEnabled ?? true) && isAiMode;

    const aiSettings = profitSettings?.ai || {
        activationProfitPercent: 3.5,
        fallbackProfitPercent: 1.0,
        aiSmartModeEnabled: true,
        minPosition: 100
    };
    const actThreshold = getAiActivationThreshold(aiSettings);
    const fallbackThreshold = aiSettings.fallbackProfitPercent ?? 1.0;
    const minPosition = aiSettings.minPosition ?? 100;

    const maxPnl = p.maxPnLPercent || 0;
    const positionValue = p.amount * p.entryPrice;
    const isPositionSizeMet = positionValue >= minPosition;
    const isAiActivated = isAiEnabled && (maxPnl >= actThreshold) && (currentPnlPct >= fallbackThreshold) && isPositionSizeMet;

    // @LOCKED: Parallel Protection & Hedging Triggers list setup (亏损值, 极值防爆, EMA防爆, 破位防爆)
    let activeHedgeTriggerPrice: number | null = null;
    let activeHedgeLabel: string = "防爆";
    const candidates: Array<{ price: number; label: string }> = [];

    if (globalHedgingSettings?.enabled !== false) {
        // Parallel closest-trigger calculation:
        // We evaluate all enabled trigger conditions and find the one that will be hit FIRST.
        // For LONG positions: Whichever condition has the HIGHEST target price triggers first.
        // For SHORT positions: Whichever condition has the LOWEST target price triggers first.

        // 1. 亏损值触发
        if (globalHedgingSettings?.triggerLossEnabled !== false) {
            const triggerLossPercent = Number(globalHedgingSettings?.triggerLossPercent ?? 1.0);
            const price = p.entryPrice * (1 + (triggerLossPercent / 100) * (p.side === PositionSide.LONG ? -1 : 1));
            candidates.push({ price, label: '亏损值' });
        }

        // 2. 趋势防爆 EMA
        if (globalHedgingSettings?.trendHedgeEnabled && p.entryEmas) {
            const period = Number(globalHedgingSettings.trendHedgeEmaPeriod || 80);
            let firewallPrice = 0;
            switch (period) {
                case 10: firewallPrice = p.entryEmas.ema10; break;
                case 20: firewallPrice = p.entryEmas.ema20; break;
                case 40: firewallPrice = p.entryEmas.ema40; break;
                case 80: firewallPrice = p.entryEmas.ema80; break;
                default: firewallPrice = p.entryEmas.ema80;
            }
            if (firewallPrice > 0) {
                candidates.push({ price: firewallPrice, label: 'EMA防爆' });
            }
        }

        // 4. 破位防爆 (Break K-Line)
        if (globalHedgingSettings?.breakKLineEnabled && p.signalCandle) {
            const signalHigh = p.signalCandle.high;
            const signalLow = p.signalCandle.low;
            const ratio = Number(globalHedgingSettings.breakKLineRatio ?? 20) / 100;
            const triggerDistanceAbsolute = (signalHigh - signalLow) * (1 + ratio);
            const price = p.side === PositionSide.LONG ? signalHigh - triggerDistanceAbsolute : signalLow + triggerDistanceAbsolute;
            candidates.push({ price, label: '破位防爆' });
        }

        // Choose the closest trigger candidate
        if (candidates.length > 0) {
            if (p.side === PositionSide.LONG) {
                let best = candidates[0];
                for (let i = 1; i < candidates.length; i++) {
                    if (candidates[i].price > best.price) {
                        best = candidates[i];
                    }
                }
                activeHedgeTriggerPrice = best.price;
                activeHedgeLabel = best.label;
            } else {
                let best = candidates[0];
                for (let i = 1; i < candidates.length; i++) {
                    if (candidates[i].price < best.price) {
                        best = candidates[i];
                    }
                }
                activeHedgeTriggerPrice = best.price;
                activeHedgeLabel = best.label;
            }
        }
    }

    return (
        <div 
            onClick={() => onOpenChart(p.symbol, p.entryPrice, p.entryTime, p.signalTf || '15m', p.side, 'positions', p.signalCandle)}
            className={`flex items-center px-4 py-2 border-b border-slate-800/40 hover:bg-[#1e2329]/50 transition-colors group relative overflow-hidden shrink-0 cursor-pointer ${p.isHedged ? 'bg-indigo-900/5' : ''} ${isManuallyClosed ? 'bg-amber-900/20' : ''} ${hasCustomSettings ? (currentProfitMode === 'AI' ? 'bg-emerald-950/10 border-l-4 border-l-emerald-500/80 shadow-[inset_1px_0_0_rgba(16,185,129,0.2)]' : 'bg-red-950/20 border-l-4 border-l-red-500/80 shadow-[inset_1px_0_0_rgba(239,68,68,0.2)]') : ''}`}
        >
            <div className={`absolute left-0 top-1 bottom-1 w-0.5 rounded-r ${currentPnl >= 0 ? 'bg-emerald-500' : 'bg-red-500'}`}></div>
            
            {/* 1. Symbol, Direction & Tags */}
            <div className="w-[15%] flex items-center gap-2 pr-2">
                <div className="flex items-center gap-1.5 shrink-0">
                    <div className="flex items-baseline gap-1">
                        <span className="font-black text-sm text-white tracking-tight">{p.symbol.replace('USDT','')}</span>
                        {getCoinChineseName(p.symbol) && (
                            <span className="text-[10px] text-amber-300/80 font-normal">({getCoinChineseName(p.symbol)})</span>
                        )}
                    </div>
                    <span className={`text-[9px] px-1.5 rounded-sm font-bold ${p.side === PositionSide.LONG ? 'text-emerald-500 bg-emerald-500/10' : 'text-red-500 bg-red-500/10'}`}>
                        {p.side === PositionSide.LONG ? '多' : '空'}
                    </span>
                    <span 
                        className={`text-[9px] px-1.5 py-0.2 rounded-sm font-black border ${
                            p.leverage && p.leverage < 20 
                                ? 'bg-amber-950/60 text-amber-300 border-amber-500/40 shadow-[0_0_6px_rgba(245,158,11,0.2)]' 
                                : 'bg-slate-800/80 text-cyan-400 border-cyan-500/20'
                        }`}
                        title={p.leverage && p.leverage < 20 ? `该币种已自动匹配币安可用杠杆上限: ${p.leverage}x` : `当前持仓杠杆倍数: ${p.leverage || 20}x`}
                    >
                        {p.leverage || 20}x
                    </span>
                    {p.strategyId && (
                        <span className="text-[9px] px-1.5 rounded-sm font-bold bg-indigo-950 text-indigo-400 border border-indigo-500/20" title={p.strategyId}>
                            {getStrategyNameById(p.strategyId)}
                        </span>
                    )}
                    {p.isReopened && (
                        <div className="flex items-center gap-1 text-[8px] font-bold px-1.5 py-0.5 rounded-sm border bg-blue-900/20 text-blue-400 border-blue-500/30" title="原仓位复开">
                            <Shield size={8} />
                            <span>复开仓位 (编号{p.reopenCount || 1})</span>
                        </div>
                    )}
                </div>
                <div className="flex items-center gap-1 shrink-0 hidden sm:flex">
                    {p.isBacktestRecord && (
                        <div className="flex items-center gap-1 text-[8px] font-bold px-1.5 py-0.5 rounded-sm border bg-amber-600/20 text-amber-500 border-amber-500/30">
                            <History size={8} />
                            <span>回测记录</span>
                        </div>
                    )}
                    {isHedgedMode ? (
                        <div 
                            className={`flex items-center gap-1 text-[8px] font-bold px-1.5 py-0.5 rounded-sm border ${
                                (p.mainPositionId || p.entryId?.startsWith('HEDGE_')) 
                                    ? 'bg-purple-900/30 text-purple-300 border-purple-500/30' 
                                    : (hasActiveOpposingHedge 
                                        ? 'bg-indigo-900/40 text-indigo-300 border-indigo-500/40' 
                                        : 'bg-amber-950/40 text-amber-300 border-amber-500/40')
                            }`} 
                            title={
                                (p.mainPositionId || p.entryId?.startsWith('HEDGE_')) 
                                    ? "对冲防爆持仓单" 
                                    : (hasActiveOpposingHedge 
                                        ? "当前与反向对冲单同时持仓中（双向对冲）" 
                                        : "对冲单已止盈/平仓离场，原仓位保留等待解套或二次对冲")
                            }
                        >
                            <Shield size={8} fill="currentColor"/>
                            <span>
                                {staircaseLegLabel
                                    ? staircaseLegLabel
                                    : (p.mainPositionId || p.entryId?.startsWith('HEDGE_')) 
                                        ? (p.reopenCount ? `对冲仓位 (编号${p.reopenCount})` : '对冲仓位') 
                                        : (hasActiveOpposingHedge ? '原仓位·对冲中' : '原仓位·对冲已出局')}
                            </span>
                        </div>
                    ) : (
                        <div className={`flex items-center gap-1 text-[8px] font-bold px-1.5 py-0.5 rounded-sm border ${isModule1Active ? 'bg-emerald-900/20 text-emerald-400 border-emerald-500/20' : 'bg-slate-800 text-slate-500 border-slate-600'}`}>
                            <Target size={8} />
                            <span>{isModule1Active ? ((p.mainPositionId || p.entryId?.startsWith('HEDGE_')) ? '对冲仓位' : (p.isHedged ? (hasActiveOpposingHedge ? '原仓位·对冲中' : '原仓位·对冲已出局') : '标准风控')) : '手动模式'}</span>
                        </div>
                    )}
                    {hasAmmo && (
                        <div className="flex items-center gap-1 bg-amber-900/30 text-amber-400 text-[8px] font-bold px-1.5 py-0.5 rounded-sm border border-amber-500/30">
                            <Zap size={8} fill="currentColor"/>
                            <span>+{(p.cumulativeHedgeProfit || 0).toFixed(1)}U</span>
                        </div>
                    )}
                    {p.isOscillationLocked && (
                        <div className="flex items-center gap-1 bg-amber-500/20 text-amber-300 text-[8px] font-black px-1.5 py-0.5 rounded-sm border border-amber-500/40 animate-pulse" title={`已触发震荡磨损保护熔断 (已补仓${p.refillCount || 0}次)，已停止自动砍仓与补仓`}>
                            <AlertTriangle size={8} />
                            <span>震荡熔断({p.refillCount || 0}次)</span>
                        </div>
                    )}
                    {isAiEnabled && (
                        isHedgedActive ? (
                            <div className="flex items-center gap-1 bg-[#1a232e] text-slate-500 text-[8px] font-bold px-1.5 py-0.5 rounded-sm border border-slate-800" title="该币有单币AI智能配置，但由于已启动对冲，AI智能平仓已自动解锁停用">
                                <Brain size={8} />
                                <span className="line-through scale-[0.95] origin-left">AI智能</span>
                            </div>
                        ) : isAiActivated ? (
                            <div className="flex items-center gap-1 bg-emerald-500/10 text-emerald-400 text-[8px] font-black px-1.5 py-0.5 rounded-sm border border-emerald-500/35 animate-pulse" title={`AI智能逃顶已激活！最高利润: ${(maxPnl ?? 0).toFixed(2)}% (已越过 ${actThreshold}% 启动线)`}>
                                <Brain size={8} />
                                <span>AI智能-追盈中</span>
                            </div>
                        ) : !isPositionSizeMet ? (
                            <div className="flex items-center gap-1 bg-red-500/10 text-red-400 text-[8px] font-bold px-1.5 py-0.5 rounded-sm border border-red-500/30" title={`金额未达标！当前持仓金额: ${(positionValue ?? 0).toFixed(1)}U < AI起投金额: ${minPosition}U`}>
                                <Brain size={8} className="text-red-400/70" />
                                <span>金额未达标</span>
                            </div>
                        ) : (
                            <div className="flex items-center gap-1 bg-slate-800/40 text-slate-400 text-[8px] font-bold px-1.5 py-0.5 rounded-sm border border-slate-700/60" title={`AI智能监控中 (待触发启动门槛)。当前最高利润: ${(maxPnl ?? 0).toFixed(2)}% / 启动门槛: ${actThreshold}%`}>
                                <Brain size={8} className="text-slate-500" />
                                <span>AI待命</span>
                            </div>
                        )
                    )}
                </div>
            </div>

            {/* 2. Prices & Times */}
            <div className="w-[25%] flex items-center gap-4">
                <div className="flex items-center gap-1.5 font-mono text-[10px] shrink-0">
                    <span className="text-slate-500">{new Date(p.isBacktestRecord ? (p.backtestEntryTime || p.entryTime) : (p.entryTime)).toLocaleTimeString([], {hour:'2-digit', minute:'2-digit', second:'2-digit'})}</span>
                    <span className="text-slate-400">{formatPrice(p.entryPrice)}</span>
                </div>
                <div className="flex items-center gap-1.5 font-mono text-[10px] shrink-0">
                    <RealtimeClockSpan className="text-slate-500" />
                    {p.isBacktestRecord ? (
                        <span className={`font-bold ${currentPnl >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>{formatPrice(livePrice)}</span>
                    ) : (
                        <RealtimePriceSpan symbol={p.exchange === 'OKX' ? normalizePriceKey(p.symbol, 'OKX') : p.symbol} fallbackPrice={livePrice} className={`font-bold ${currentPnl >= 0 ? 'text-emerald-400' : 'text-red-400'}`} />
                    )}
                </div>
            </div>

            {/* 3. PnL & Stats */}
            <div className="w-[20%] flex items-center justify-end gap-3 pr-4">
                <div className="flex items-center gap-0.5 text-[10px] font-mono bg-slate-800/80 px-1.5 py-0.5 rounded-sm border border-slate-700 shrink-0">
                    <span className="font-bold text-slate-200">
                        {(() => {
                            const val = (p.amount || 0) * (livePrice || p.entryPrice || 0);
                            if (val <= 0) return '0';
                            if (val < 0.01) return val.toFixed(4);
                            if (val < 1) return val.toFixed(2);
                            if (val < 10) return val.toFixed(1);
                            return val.toFixed(0);
                        })()}
                    </span>
                    <span className="text-slate-500">U</span>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                    {p.isBacktestRecord ? (
                        <>
                            <span className={`font-mono text-xs font-bold ${currentPnl >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                                {currentPnl >= 0 ? '+' : ''}{p.amount > 1000 ? (currentPnl ?? 0).toFixed(2) : (currentPnl ?? 0).toFixed(4)}
                            </span>
                            <span className="text-slate-700 text-[10px]">/</span>
                            <span className={`font-mono text-xs font-bold ${currentPnlPct >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                                {currentPnlPct >= 0 ? '+' : ''}{(currentPnlPct ?? 0).toFixed(3)}%
                            </span>
                        </>
                    ) : (
                        <>
                            <RealtimePnlSpan 
                                symbol={p.exchange === 'OKX' ? normalizePriceKey(p.symbol, 'OKX') : p.symbol} 
                                entryPrice={p.entryPrice} 
                                amount={p.amount} 
                                side={p.side === PositionSide.LONG ? 'LONG' : 'SHORT'} 
                                isPct={false} 
                                fallbackValue={currentPnl} 
                                className={`font-mono text-xs font-bold ${currentPnl >= 0 ? 'text-emerald-400' : 'text-red-400'}`} 
                            />
                            <span className="text-slate-700 text-[10px]">/</span>
                            <RealtimePnlSpan 
                                symbol={p.exchange === 'OKX' ? normalizePriceKey(p.symbol, 'OKX') : p.symbol} 
                                entryPrice={p.entryPrice} 
                                amount={p.amount} 
                                side={p.side === PositionSide.LONG ? 'LONG' : 'SHORT'} 
                                isPct={true} 
                                fallbackValue={currentPnlPct} 
                                className={`font-mono text-xs font-bold ${currentPnlPct >= 0 ? 'text-emerald-400' : 'text-red-400'}`} 
                            />
                        </>
                    )}
                </div>
                {showHedgeStats && (
                    <div className="flex items-center gap-1 text-[9px] text-slate-400 bg-slate-800/50 px-1.5 py-0.5 rounded shrink-0">
                        <span>负债:</span>
                        <span className="text-red-400 font-mono font-bold">{(totalDebt ?? 0).toFixed(2)}U</span>
                    </div>
                )}
            </div>

            {/* 4. Actions */}
            <div className="w-[40%] flex items-center justify-end gap-2 shrink-0">
                {/* When hedged: Show activated hedge trigger condition in the right-side area */}
                {isHedgedActive ? (
                    <div className="flex items-center gap-1 min-w-0 max-w-full overflow-hidden">
                        <div 
                            className={`flex rounded-sm px-1.5 py-0.5 items-center gap-1 whitespace-nowrap font-bold text-[9px] leading-tight shrink-0 max-w-full overflow-hidden ${
                                (p.mainPositionId || hasActiveOpposingHedge)
                                    ? 'bg-purple-950/40 border border-purple-800/50 text-purple-300 shadow-[0_0_8px_rgba(168,85,247,0.15)]'
                                    : 'bg-amber-950/30 border border-amber-800/40 text-amber-300'
                            }`}
                            title={
                                (p.mainPositionId || hasActiveOpposingHedge)
                                    ? (hedgeTriggerReason || p.triggerReason || '防爆对冲已启动')
                                    : '该币此前触发的对冲单已完成止盈或平仓离场，主仓保留等待反弹解套'
                            }
                        >
                            <Shield size={10} className={(p.mainPositionId || hasActiveOpposingHedge) ? "text-purple-400 shrink-0" : "text-amber-400 shrink-0"} />
                            <span className="truncate">
                                {(p.mainPositionId || hasActiveOpposingHedge)
                                    ? formatHedgeTriggerDisplay(hedgeTriggerReason || p.triggerReason, p, globalHedgingSettings)
                                    : ((p.cumulativeHedgeProfit && p.cumulativeHedgeProfit > 0) ? `对冲已止盈 (+${p.cumulativeHedgeProfit.toFixed(1)}U)` : '对冲已平仓离场')}
                            </span>
                        </div>
                    </div>
                ) : (
                    /* When not hedged: Display all active trigger preview candidates with custom labels & distance percentages */
                    candidates.length > 0 && (
                        <div className="flex items-center gap-1.5">
                            <div 
                                className="flex bg-blue-900/20 border border-blue-500/20 rounded-sm px-1.5 py-0.5 items-center gap-1 whitespace-nowrap" 
                                title={candidates.map(c => `${c.label}启动价格: ${formatPrice(c.price)}`).join(' | ')}
                            >
                                {candidates.map((cand, idx) => {
                                    const distPct = (livePrice > 0 && cand.price) ? Math.abs((livePrice - cand.price) / livePrice) * 100 : 0;
                                    return (
                                        <span key={idx} className="font-mono text-[9px] text-blue-100 flex items-center">
                                            <span className="text-[8px] text-blue-400 font-bold mr-0.5">{cand.label}</span>
                                            <span>{(distPct ?? 0).toFixed(2)}%</span>
                                            {idx < candidates.length - 1 && <span className="mx-1 text-blue-500/60 font-sans">;</span>}
                                        </span>
                                    );
                                })}
                            </div>
                            <button 
                                onClick={(e) => { e.stopPropagation(); onManualHedge?.(p); }} 
                                className="px-1.5 py-0.5 bg-indigo-950/40 hover:bg-indigo-600 text-indigo-300 hover:text-white rounded text-[9px] font-bold border border-indigo-800/60 hover:border-indigo-500 transition-all relative whitespace-nowrap"
                                title="手动立即开启对冲保护"
                            >
                                手动对冲
                            </button>
                        </div>
                    )
                )}
                <div className="flex items-center gap-1 opacity-80 hover:opacity-100 transition-opacity relative">
                    <button 
                        onClick={(e) => { 
                            e.stopPropagation(); 
                            if (isRefreshing) return;
                            setIsRefreshing(true);
                            try {
                                onVerifyPosition(p);
                            } finally {
                                setTimeout(() => setIsRefreshing(false), 1200);
                            }
                        }} 
                        className="p-1 hover:bg-slate-700 rounded text-slate-400 hover:text-emerald-400 transition-colors" 
                        title="主动刷新：读取币安实际持仓与最新成交数据"
                    >
                        <RefreshCw size={12} className={isRefreshing ? "animate-spin text-emerald-400" : ""}/>
                    </button>
                    {isHedgedActive ? (
                        <div 
                            className="px-1.5 py-1 rounded-md bg-[#13171e] text-slate-500 border border-slate-800/80 flex items-center gap-1 cursor-not-allowed select-none whitespace-nowrap" 
                            title="该币已进入对冲保护状态，AI智能平仓自动锁定停用"
                        >
                            <Brain size={11} className="text-slate-600" />
                            <span className="text-[10px] scale-[0.9] origin-left line-through font-bold whitespace-nowrap">AI智能平仓</span>
                        </div>
                    ) : (() => {
                        const getButtonDetails = () => {
                            if (p.customProfitSettings) {
                                if (!p.customProfitSettings.enabled) {
                                    return {
                                        text: '❌ 托管关闭',
                                        classes: 'bg-slate-900 text-slate-500 border border-slate-800 hover:bg-slate-800 hover:text-slate-300',
                                        title: '当前币种已关闭平仓托管 (点击开启/设置)',
                                        iconColor: 'text-slate-600'
                                    };
                                }
                                if (p.customProfitSettings.profitMode === 'AI') {
                                    return {
                                        text: isAiActivated ? '🤖 AI智能逃顶中' : '🧠 AI智能逃顶 (单币)',
                                        classes: isAiActivated 
                                            ? 'bg-emerald-500/20 text-emerald-400 hover:bg-emerald-500/35 border border-emerald-500/40 shadow-[0_0_10px_rgba(16,185,129,0.2)] animate-pulse'
                                             : 'bg-emerald-500/10 text-emerald-400 hover:bg-emerald-500/20 border border-emerald-500/30',
                                        title: `单币AI智能自适应托管中 (最高浮盈: ${maxPnl.toFixed(2)}% / 启动阈值: ${actThreshold}%)(点击修改)`,
                                        iconColor: 'text-emerald-400'
                                    };
                                } else if (p.customProfitSettings.profitMode === 'ATR') {
                                    return {
                                        text: '📈 ATR趋势平仓 (单币)',
                                        classes: 'bg-red-500/10 text-red-400 hover:bg-red-500/20 border border-red-500/30',
                                        title: `单币ATR趋势平仓自适应托管中 (点击修改)`,
                                        iconColor: 'text-red-400'
                                    };
                                } else if (p.customProfitSettings.profitMode === 'SMART') {
                                    return {
                                        text: '🔒 智能阶梯保底 (单币)',
                                        classes: 'bg-red-500/10 text-red-400 hover:bg-red-500/20 border border-red-500/30',
                                        title: `单币智能阶梯保底自适应托管中 (点击修改)`,
                                        iconColor: 'text-red-400'
                                    };
                                } else {
                                    return {
                                        text: '⚙️ 常规止盈回调 (单币)',
                                        classes: 'bg-red-500/10 text-red-400 hover:bg-red-500/20 border border-red-500/30',
                                        title: `单币常规止盈回调自适应托管中 (点击修改)`,
                                        iconColor: 'text-red-400'
                                    };
                                }
                            } else {
                                // Inheriting Global
                                if (!globalProfitSettings?.enabled) {
                                    return {
                                        text: '❌ 托管关闭 (全局)',
                                        classes: 'bg-[#141a22] text-slate-500 border border-slate-850 hover:bg-slate-800 hover:text-slate-300',
                                        title: '正在继承全局禁用状态：未开启平仓托管 (点击分配单币托管)',
                                        iconColor: 'text-slate-600'
                                    };
                                }
                                if (globalProfitSettings?.profitMode === 'AI') {
                                    return {
                                        text: isAiActivated ? '🤖 AI智能逃顶中' : '🤖 AI智能 (全局)',
                                        classes: isAiActivated
                                            ? 'bg-emerald-500/15 text-emerald-400 hover:bg-emerald-500/30 border border-emerald-500/35 shadow-[0_0_10px_rgba(16,185,129,0.2)] animate-pulse'
                                            : 'bg-[#141a22] text-slate-400 hover:bg-slate-800 hover:text-slate-300 border border-slate-800',
                                        title: `继承全局AI智能平仓规则。最高浮盈: ${maxPnl.toFixed(2)}% / 启动阈值: ${actThreshold}% (点击分配单币托管)`,
                                        iconColor: 'text-emerald-500/70'
                                    };
                                } else {
                                    return {
                                        text: '⚙️ 常规智能 (全局)',
                                        classes: 'bg-[#141a22] text-slate-400 hover:bg-slate-800 hover:text-slate-300 border border-slate-800',
                                        title: `继承全局常规固化平仓规则 (点击分配单币托管)`,
                                        iconColor: 'text-amber-500/70'
                                    };
                                }
                            }
                        };
                        const btn = getButtonDetails();
                        return (
                            <button 
                                onClick={(e) => { e.stopPropagation(); onOpenSettings?.(p); }} 
                                className={`px-1.5 py-1 rounded-md transition-all flex items-center gap-1 cursor-pointer font-bold whitespace-nowrap ${btn.classes}`}
                                title={btn.title}
                            >
                                <Brain size={11} className={btn.iconColor} />
                                <span className="text-[10px] scale-[0.9] origin-left whitespace-nowrap">
                                    {btn.text}
                                </span>
                            </button>
                        );
                    })()}
                    <button onClick={(e) => { e.stopPropagation(); onShowHistory(p.symbol); }} className="p-1 hover:bg-slate-700 rounded text-slate-400 hover:text-white transition-colors" title="交易记录"><Clock size={12}/></button>
                    <button onClick={(e) => { e.stopPropagation(); onOpenChart(p.symbol, p.entryPrice, p.entryTime, p.signalTf || '15m', p.side, 'positions', p.signalCandle); }} className="p-1 hover:bg-slate-700 rounded text-slate-400 hover:text-white transition-colors" title="K线图"><BarChart2 size={12}/></button>
                    {onAddPosition && (
                        <button 
                            onClick={(e) => { e.stopPropagation(); onAddPosition(p); }} 
                            className="px-1.5 py-0.5 bg-emerald-950/60 hover:bg-emerald-600 text-emerald-300 hover:text-white rounded text-[10px] font-bold border border-emerald-700/60 hover:border-emerald-400 transition-all relative whitespace-nowrap shadow-sm flex items-center gap-0.5"
                            title="一键加仓：选择加仓方向与金额，快速加仓或对冲"
                        >
                            <PlusCircle size={10} /> 加仓
                        </button>
                    )}
                    {onManualAmputate && (
                        <button 
                            onClick={(e) => { e.stopPropagation(); onManualAmputate(p); }} 
                            className="px-1.5 py-0.5 bg-amber-950/50 hover:bg-amber-600 text-amber-300 hover:text-white rounded text-[10px] font-bold border border-amber-800/70 hover:border-amber-400 transition-all relative whitespace-nowrap shadow-sm"
                            title="手动断臂砍仓：按设定比例削减持仓止损，亏损完整计入负债池并开启回踩补仓等待"
                        >
                            砍仓
                        </button>
                    )}
                    {onManualRefill && (
                        <button 
                            onClick={(e) => { e.stopPropagation(); onManualRefill(p); }} 
                            className="px-1.5 py-0.5 bg-emerald-950/50 hover:bg-emerald-600 text-emerald-300 hover:text-white rounded text-[10px] font-bold border border-emerald-800/70 hover:border-emerald-400 transition-all relative whitespace-nowrap shadow-sm"
                            title="手动回踩补仓：精准补回此前被砍掉的数量，恢复双向平衡"
                        >
                            补仓
                        </button>
                    )}
                    {onManualClosePair && (
                        <button 
                            onClick={(e) => { e.stopPropagation(); onManualClosePair(p); }} 
                            className="px-1.5 py-0.5 bg-purple-950/50 hover:bg-purple-600 text-purple-300 hover:text-white rounded text-[10px] font-bold border border-purple-800/70 hover:border-purple-400 transition-all relative whitespace-nowrap shadow-sm"
                            title="手动成对清仓：同时全平主仓与对冲单，核算总负债出局，彻底杜绝孤儿单"
                        >
                            清仓
                        </button>
                    )}
                    <button 
                        onClick={(e) => { e.stopPropagation(); onClosePosition(p.symbol, p.side); }} 
                        className="px-2 py-0.5 bg-slate-800 hover:bg-red-600 text-slate-300 hover:text-white rounded text-[10px] font-bold border border-slate-600 hover:border-red-500 transition-all relative whitespace-nowrap"
                        title="单边平仓：平掉当前指定方向的仓位"
                    >
                        平仓
                    </button>
                </div>
            </div>
        </div>
    );
});
