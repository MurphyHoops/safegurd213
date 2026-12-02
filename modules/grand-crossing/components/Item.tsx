
import React, { useEffect } from 'react';
import { Shield, ShieldAlert, ShieldCheck, Hourglass, Zap, Trash2 } from 'lucide-react';
import { ScannerItem, List2Config } from '../../../components/Scanner/scannerTypes';
import { verifyAndFixSymbolPrice } from '../../../services/priceVerifier';
import { getCoinChineseName } from '../../../services/coinNames';
import { normalizeSymbol } from '../../../services/symbolUtils';
import { eventBus } from '../../../core/EventBus';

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
            isPreWait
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
            <div className="flex justify-between items-center mb-1">
                <div className="flex items-center gap-1">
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
                </div>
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
                                isPreWait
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
                                        {/* Signal source & Resonance badges */}
                                        {(() => {
                                            const matchCount = (res.isCandleCrossed ? 1 : 0) + (res.isMaCrossed ? 1 : 0) + (res.isAligned ? 1 : 0);
                                            if (matchCount >= 3) {
                                                return <span className="text-[7px] bg-amber-500/20 text-amber-300 px-0.5 rounded border border-amber-500/40 font-bold animate-pulse" title="K线穿越 + 均线穿越 + 均线发散 三重共振">🔥三重共振</span>;
                                            } else if (matchCount === 2) {
                                                return <span className="text-[7px] bg-emerald-500/20 text-emerald-300 px-0.5 rounded border border-emerald-500/40 font-bold" title="双条件共振触发">⚡双重共振</span>;
                                            } else if (res.isMaCrossed) {
                                                return (
                                                    <span className="text-[7px] bg-purple-500/20 text-purple-300 px-0.5 rounded border border-purple-500/30 font-bold" title={res.isFirstMaCross ? 'EMA10 首次穿越 EMA20/30/40' : 'EMA10 穿越 EMA20/30/40'}>
                                                        {res.isFirstMaCross ? '均线首穿' : '均线穿越'}
                                                    </span>
                                                );
                                            } else if (res.isCandleCrossed) {
                                                return <span className="text-[7px] bg-emerald-500/20 text-emerald-300 px-0.5 rounded border border-emerald-500/30 font-bold" title="K线实体/影线穿越EMA均线簇">K线穿越</span>;
                                            } else if (res.isAligned) {
                                                return <span className="text-[7px] bg-indigo-500/20 text-indigo-300 px-0.5 rounded border border-indigo-500/30 font-bold" title="EMA 10-20-30-40 完美发散排列">均线发散</span>;
                                            }
                                            return null;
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
                                    {res.bodyRatio !== undefined && (
                                        <span className={`text-[7px] font-mono ${res.bodyRatio < (config.minBodyRatio || 0) ? 'text-red-400' : 'text-emerald-400/80'}`}>
                                            B:{Number(res.bodyRatio || 0).toFixed(0)}%
                                        </span>
                                    )}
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
