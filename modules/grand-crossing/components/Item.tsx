
import React, { useEffect } from 'react';
import { Shield, ShieldAlert, ShieldCheck, Hourglass, Zap, Trash2, Filter } from 'lucide-react';
import { ScannerItem, List2Config } from '../../../components/Scanner/scannerTypes';
import { verifyAndFixSymbolPrice } from '../../../services/priceVerifier';
import { getCoinChineseName } from '../../../services/coinNames';
import { normalizeSymbol } from '../../../services/symbolUtils';
import { eventBus } from '../../../core/EventBus';
import { TriggerSourceBadges } from '../../../components/TriggerSourceBadges';
import { resolveTriggerSourcesFromGroupedResult, resolveTriggerSourcesFromItem } from '../../../services/triggerSourceUtils';

const getTfMinutes = (tf: string) => {
    const unit = tf.slice(-1);
    const val = parseInt(tf);
    if (unit === 's') return val / 60;
    if (unit === 'm') return val;
    if (unit === 'h') return val * 60;
    if (unit === 'd') return val * 1440;
    if (unit === 'w') return val * 10080;
    if (unit === 'M') return val * 43200;
    return 15; // default fallback
};

interface Props {
    item: ScannerItem;
    config: List2Config;
    activeFilterTf: string | null;
    setChartData: (data: any) => void;
    onRemove: () => void;
    idx?: number;
}

export const List2Item: React.FC<Props> = ({ item, config, activeFilterTf, setChartData, onRemove, idx }) => {
    const defaultTf = activeFilterTf || item.groupedResults?.[0]?.tf || '15m';
    const primarySignal = item.groupedResults?.[0];
    const isGray = primarySignal?.isPendingGray ?? false;
    const isLong = !isGray && item.direction === 'LONG';
    const isShort = !isGray && item.direction === 'SHORT';

    const grouped = item.groupedResults || [];
    const hasFormalSignal = grouped.some(r => !r.isPreWaitEma30 && !r.isWaitDivergencePending && !r.isPendingGray);
    const isPreWaitCard = Boolean(item.isPreWaitEma30 || (grouped.length > 0 && grouped.every(r => !!r.isPreWaitEma30)));
    const isWaitDivCard = !isPreWaitCard && !hasFormalSignal && grouped.some(r => !!r.isWaitDivergencePending);
    const isGrayCard = !isPreWaitCard && !hasFormalSignal && !isWaitDivCard && (isGray || (grouped.length > 0 && grouped.every(r => !!r.isPendingGray)));

    const isCross10x30Wait = primarySignal?.crossType === 'ema10_20' || (primarySignal?.crossType === 'ema10_30' && !!primarySignal?.isMaCrossed);
    const isCross4EmaWait = primarySignal?.crossType === 'ema4_candle';
    const isCandleRangeWait = primarySignal?.crossType === 'candle_range';
    const isAntSignalCard = !isPreWaitCard && !isWaitDivCard && !isGrayCard && grouped.some(r => !!r.isAntAccumulation || r.crossType === 'ant_accumulation');
    const isHoldZoneWait = isCross10x30Wait || isCross4EmaWait || isCandleRangeWait;
    const stageMeta = isPreWaitCard
        ? {
            label: isCandleRangeWait
                ? `K线穿越·${primarySignal?.blockReason || '等待达标'}`
                : isCross4EmaWait
                    ? `穿4线·${primarySignal?.blockReason || '等待达标'}`
                    : isCross10x30Wait
                        ? `EMA10×EMA30·${primarySignal?.blockReason || '等待达标'}`
                        : '蓄势等待·未推L3',
            cls: isHoldZoneWait
                ? 'bg-purple-950/70 text-purple-200 border-purple-500/40'
                : 'bg-cyan-950/70 text-cyan-300 border-cyan-500/40',
            tip: isCandleRangeWait
                ? '已收盘K线[low, high]已覆盖全部4条EMA，正在等待9宫格条件达标后标记为信号K线推入列表3'
                : isCross4EmaWait
                    ? '单根已收盘K线已同时穿越EMA10/20/30/40，正在等待9宫格条件达标后标记为信号K线推入列表3'
                    : isCross10x30Wait
                        ? `EMA10已穿EMA30${primarySignal?.crossBarClose !== undefined ? `（穿越收盘=${primarySignal.crossBarClose}）` : ''}，正在等待9宫格及顺势确认条件达标后标记为信号K线推入列表3`
                        : 'EMA10已穿EMA30，正等待穿越EMA40收盘确立正式信号',
        }
        : isWaitDivCard
            ? { label: '等待发散·观察中', cls: 'bg-indigo-950/70 text-amber-300 border-indigo-500/40', tip: '已出现穿越，正在等待四线发散排列确立后推送列表3' }
            : isGrayCard
                ? { label: '未收盘待定·观察', cls: 'bg-slate-800/90 text-slate-300 border-slate-600/60', tip: '实时价格暂未稳定确认阳/阴线收盘条件，暂不推送列表3' }
                : isAntSignalCard
                    ? { label: '蚂蚁建仓·已推L3', cls: 'bg-amber-950/70 text-amber-300 border-amber-500/50', tip: '已通过蚂蚁建仓独立发现条件（跳过9宫格），直达列表3/列表4准备触发开仓' }
                    : { label: '正式信号·已推L3', cls: 'bg-emerald-950/60 text-emerald-300 border-emerald-500/40', tip: '已完成列表2条件确立，正向下游列表3输送审计' };

    useEffect(() => {
        verifyAndFixSymbolPrice(item.symbol);
    }, [item.symbol]);

    const handleItemClick = () => {
        const matchedRes = item.groupedResults?.find(r => r.tf === defaultTf && (!item.direction || r.direction === item.direction))
            || item.groupedResults?.find(r => r.tf === defaultTf)
            || primarySignal;
        const targetDir: 'LONG' | 'SHORT' = (matchedRes?.direction || item.direction || 'LONG') === 'SHORT' ? 'SHORT' : 'LONG';
        const signals: { time: number, type: 'LONG' | 'SHORT' }[] = [];
        item.groupedResults?.forEach(res => {
            const resDir: 'LONG' | 'SHORT' = (res.direction || 'LONG') === 'SHORT' ? 'SHORT' : 'LONG';
            if (res.tf === defaultTf && resDir === targetDir) {
                if (res.crossingTimes && res.crossingTimes.length > 0) {
                    res.crossingTimes.forEach(t => {
                        signals.push({ time: t, type: resDir });
                    });
                } else if (res.signalTime && res.signalTime > 0) {
                    signals.push({ time: res.signalTime, type: resDir });
                }
            }
        });
        const latestSigTime = signals.length > 0
            ? Math.max(...signals.map(s => s.time))
            : (matchedRes?.signalTime || undefined);
        const isPreWait = Boolean(item.isPreWaitEma30 || (item.groupedResults && item.groupedResults.length > 0 && item.groupedResults.every(r => !!r.isPreWaitEma30)));
        const chartTriggerSources = matchedRes
            ? resolveTriggerSourcesFromGroupedResult(matchedRes)
            : resolveTriggerSourcesFromItem(item, defaultTf, targetDir);
        setChartData({
            symbol: item.symbol,
            tf: defaultTf,
            signals,
            direction: targetDir,
            side: targetDir,
            highlightTime: latestSigTime,
            currentPrice: item.price,
            list2Config: config,
            showAuditLines: false,
            source: isPreWait ? 'list2_prewait' : 'list2',
            isPreWait,
            triggerSources: chartTriggerSources,
        });
    };

    return (
        <div 
            onClick={handleItemClick} 
            onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                eventBus.emit('OPEN_COIN_CONTEXT_MENU', {
                    x: e.clientX,
                    y: e.clientY,
                    symbol: item.symbol,
                    direction: item.direction || (isLong ? 'LONG' : isShort ? 'SHORT' : 'LONG'),
                    currentPrice: item.price,
                    chineseName: getCoinChineseName(item.symbol)
                });
            }}
            className={`crypto-virtual-card bg-slate-800/50 p-2 rounded border text-[10px] cursor-pointer hover:bg-slate-800 transition-colors group ${
            isGray 
                ? 'border-slate-600/40 hover:border-slate-500/60' 
                : isLong 
                    ? 'border-emerald-500/20 hover:border-emerald-500/40' 
                    : 'border-red-500/20 hover:border-red-500/40'
        }`}>
            <div className="flex justify-between font-bold text-slate-300 mb-1 border-b border-slate-700/50 pb-1">
                <span className="flex items-center gap-1">
                    {idx !== undefined && (
                        <span className="text-[10px] text-slate-500 font-mono font-bold">{idx + 1}.</span>
                    )}
                    <span>{normalizeSymbol(item.symbol)}</span>
                    {getCoinChineseName(item.symbol) && getCoinChineseName(item.symbol) !== normalizeSymbol(item.symbol) && (
                        <span className="text-[10px] text-amber-300/80 font-normal">({getCoinChineseName(item.symbol)})</span>
                    )}
                </span>
                <div className="flex items-center gap-2">
                    <span className="text-slate-500">{Number(item.price || 0).toFixed(8)}</span>
                </div>
            </div>
            <div className="flex justify-between items-center mb-1 gap-1">
                <div className="flex items-center gap-1 flex-wrap">
                    {isGray ? (
                        <span className="text-[9px] text-slate-400 font-bold bg-slate-700/60 px-1 py-0.2 rounded border border-slate-600/50" title="实时价格暂不符阳/阴线关系，待K线收盘终审">
                            待定(变灰)
                        </span>
                    ) : isLong ? (
                        <span className="text-[9px] text-emerald-400 font-bold">T↑</span>
                    ) : isShort ? (
                        <span className="text-[9px] text-red-400 font-bold">T↓</span>
                    ) : (
                        <span className="text-[9px] text-slate-500 font-bold">T-</span>
                    )}
                    <span className={`text-[8.5px] px-1.5 py-0.5 rounded border font-bold ${stageMeta.cls}`} title={stageMeta.tip}>
                        {stageMeta.label}
                    </span>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                    <button
                        type="button"
                        onClick={(e) => {
                            e.stopPropagation();
                            eventBus.emit('OPEN_FUNNEL_INSPECTOR', { symbol: item.symbol });
                        }}
                        className="text-slate-400 hover:text-cyan-300 transition-all px-1.5 py-0.5 bg-cyan-950/30 rounded border border-cyan-500/20 hover:border-cyan-400/50 flex items-center gap-0.5 text-[9px] font-bold cursor-pointer"
                        title="单币漏斗卡点透视：查看该币在列表1→2→3→4→开仓门禁卡点"
                    >
                        <Filter size={10} />
                        <span>透视</span>
                    </button>
                    <button 
                        onClick={(e) => {
                            e.stopPropagation();
                            onRemove();
                        }}
                        className="text-slate-500 hover:text-red-400 transition-all p-1 bg-red-900/10 rounded border border-red-500/10 hover:border-red-500/40"
                        title="从列表中移除"
                    >
                        <Trash2 size={12} />
                    </button>
                </div>
            </div>
            <div className="flex flex-wrap gap-1">
                {item.groupedResults?.map((res, rIdx) => {
                    // Use crossingTimes to calculate real-time lag
                    const tfMinutes = getTfMinutes(res.tf || '15m');
                    const now = Date.now();
                    
                    let lag = 999;
                    if (res.crossingTimes && res.crossingTimes.length > 0) {
                        const mostRecentTime = Math.max(...res.crossingTimes);
                        lag = Math.floor((now - mostRecentTime) / (tfMinutes * 60 * 1000));
                    } else {
                        lag = res.lag ?? 999;
                    }

                    const max = config.newModeRetention || 9;
                    const integrity = Math.max(5, 100 - (lag / max) * 100);
                    
                    let barColor = res.direction === 'LONG' ? 'bg-emerald-500' : 'bg-red-500';
                    let statusText = `Lag-${lag}`; 
                    let textColor = 'text-slate-400';
                    let Icon = Shield;
                    let containerClass = "border-slate-700 bg-slate-900/60";

                    if (res.isWaitDivergencePending) {
                        statusText = `⏳等待发散(${res.waitElapsedBars ?? 1}/${res.waitTotalBars ?? 5})`;
                        textColor = 'text-amber-300 font-bold';
                        barColor = 'bg-indigo-500 animate-pulse';
                        Icon = Hourglass;
                        containerClass = "border-indigo-500/50 bg-indigo-950/60 shadow-[0_0_8px_rgba(99,102,241,0.15)]";
                    } else if (res.isPendingGray) {
                        statusText = '待定(变灰)';
                        textColor = 'text-slate-400 font-bold';
                        barColor = 'bg-slate-500';
                        Icon = Hourglass;
                        containerClass = "border-slate-600/70 bg-slate-800/90";
                    } else if (lag <= 1) {
                        statusText = 'NEW';
                        textColor = 'text-white font-bold';
                        barColor = 'bg-white shadow-[0_0_8px_rgba(255,255,255,0.8)]'; 
                        Icon = Zap;
                        containerClass = "border-white/40 bg-indigo-900/40";
                    } else if (integrity <= 20) { 
                        barColor = 'bg-red-600 animate-pulse'; 
                        statusText = '即将失效'; 
                        textColor = 'text-red-400 font-bold'; 
                        Icon = ShieldAlert;
                        containerClass = "border-red-900/50 bg-red-900/10";
                    } else if (integrity < 50) { 
                        barColor = 'bg-amber-500'; 
                        statusText = `-${lag}`;
                        Icon = Hourglass;
                    } else {
                        Icon = ShieldCheck;
                    }

                    const isFiltered = activeFilterTf === res.tf;
                    if (isFiltered) containerClass = "border-amber-500/60 bg-amber-900/30";
                    
                    return (
                        <div key={`${res.tf}-${res.direction}-${rIdx}`} onClick={(e) => { 
                            e.stopPropagation(); 
                            const targetDir: 'LONG' | 'SHORT' = (res.direction || item.direction || 'LONG') === 'SHORT' ? 'SHORT' : 'LONG';
                            const signals: { time: number, type: 'LONG' | 'SHORT' }[] = [];
                            item.groupedResults?.forEach(r => {
                                const rDir: 'LONG' | 'SHORT' = (r.direction || 'LONG') === 'SHORT' ? 'SHORT' : 'LONG';
                                if (r.tf === res.tf && rDir === targetDir) {
                                    if (r.crossingTimes && r.crossingTimes.length > 0) {
                                        r.crossingTimes.forEach(t => signals.push({ time: t, type: rDir }));
                                    } else if (r.signalTime && r.signalTime > 0) {
                                        signals.push({ time: r.signalTime, type: rDir });
                                    }
                                }
                            });
                            const latestSigTime = signals.length > 0
                                ? Math.max(...signals.map(s => s.time))
                                : (res.signalTime || undefined);
                            const isPreWait = Boolean(item.isPreWaitEma30 || res.isPreWaitEma30 || (item.groupedResults && item.groupedResults.length > 0 && item.groupedResults.every(r => !!r.isPreWaitEma30)));
                            const chipTriggerSources = resolveTriggerSourcesFromGroupedResult(res);
                            setChartData({
                                symbol: item.symbol,
                                tf: res.tf,
                                signals,
                                direction: targetDir,
                                side: targetDir,
                                highlightTime: latestSigTime,
                                currentPrice: item.price,
                                list2Config: config,
                                showAuditLines: false,
                                source: isPreWait ? 'list2_prewait' : 'list2',
                                isPreWait,
                                triggerSources: chipTriggerSources,
                            }); 
                        }} className={`relative overflow-hidden flex flex-col border rounded cursor-pointer transition-all min-w-[50px] ${containerClass} hover:border-indigo-400`}>
                            
                            {/* Top Label Row */}
                            <div className="flex items-center justify-between px-1.5 py-1 z-10 gap-2">
                                <div className="flex flex-col">
                                    <div className="flex items-center gap-1 flex-wrap">
                                        <span className={`text-[9px] font-bold ${isFiltered ? 'text-amber-300' : 'text-indigo-300'}`}>{res.tf}</span>
                                        <span className={`text-[8px] px-0.5 rounded font-bold ${res.direction === 'LONG' ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30' : 'bg-red-500/20 text-red-400 border border-red-500/30'}`}>
                                            {res.direction === 'LONG' ? '多' : '空'}
                                        </span>
                                        {/* Signal trigger sources (compact side-by-side when multiple hit) */}
                                        {(() => {
                                            const sources = resolveTriggerSourcesFromGroupedResult(res);
                                            if (sources.length === 0) return null;
                                            return (
                                                <>
                                                    <TriggerSourceBadges sources={sources} variant="xs" />
                                                    {sources.length >= 2 && (
                                                        <span
                                                            className="text-[7px] bg-amber-500/20 text-amber-300 px-0.5 rounded border border-amber-500/40 font-bold"
                                                            title={`同时命中 ${sources.length} 项触发条件`}
                                                        >
                                                            ⚡共振
                                                        </span>
                                                    )}
                                                </>
                                            );
                                        })()}
                                        {res.isPriorReverseFound && (
                                            <span 
                                                className="text-[7px] bg-purple-500/20 text-purple-300 px-0.5 rounded border border-purple-500/40 font-bold" 
                                                title={res.direction === 'LONG' ? '⚡ 诱空洗盘V反 (起爆前近N根K线包含空头发散)' : '⚡ 诱多洗盘V反 (起爆前近N根K线包含多头发散)'}
                                            >
                                                ⚡V反
                                            </span>
                                        )}
                                    </div>
                                    {(res.isAntAccumulation || res.crossType === 'ant_accumulation') ? (
                                        <span className="text-[7.5px] font-mono text-amber-300/90">
                                            R²:{(res.antRSquared ?? 0).toFixed(2)} · 主动流:{(res.antTakerImbalancePct ?? 0).toFixed(0)}%
                                        </span>
                                    ) : res.bodyRatio !== undefined ? (
                                        <span className={`text-[7px] font-mono ${res.bodyRatio < (config.minBodyRatio || 0) ? 'text-red-400' : 'text-emerald-400/80'}`}>
                                            B:{Number(res.bodyRatio || 0).toFixed(0)}%
                                        </span>
                                    ) : null}
                                </div>
                                <span className={`text-[8px] font-mono flex items-center gap-0.5 ${textColor}`}>
                                    <Icon size={8} />
                                    {statusText}
                                </span>
                            </div>

                            {/* Shield Integrity Bar (Bottom) */}
                            <div className="h-[2px] w-full bg-slate-800 relative mt-auto">
                                <div 
                                    className={`h-full ${barColor} transition-all duration-500 absolute left-0 top-0`} 
                                    style={{ width: `${integrity}%` }}
                                ></div>
                            </div>
                        </div>
                    );
                })}
            </div>
        </div>
    );
};
