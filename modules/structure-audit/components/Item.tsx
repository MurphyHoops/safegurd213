
// 🔒 LOCKED_MODULE: LIST 3 [结构深度审计 标的卡片组件]
// @LOCKED: 严格原子化单独锁定。未经用户明确的专属书面指令，严禁擅自修改、重构或变动任何功能与代码。

import React from 'react';
import { ScannerItem, List3SignalResult } from '../../../components/Scanner/scannerTypes';
import { PositionSide } from '../../../types';
import { AlertTriangle, CheckCircle2, Trash2, Zap } from 'lucide-react';
import { getCoinChineseName } from '../../../services/coinNames';
import { eventBus } from '../../../core/EventBus';
import { TriggerSourceBadges } from '../../../components/TriggerSourceBadges';
import { resolveTriggerSourcesFromList3Result } from '../../../services/triggerSourceUtils';

interface Props {
    item: ScannerItem;
    results?: List3SignalResult[]; // Optional prop for filtered results
    setChartData: (data: any) => void;
    executeTradeSafe: (symbol: string, side: PositionSide, price: number, reason: string, signalTf?: string, signalCandle?: any, entryEmas?: any) => void;
    onRemove: () => void;
    idx?: number;
}

export const List3Item: React.FC<Props> = ({ item, results, setChartData, executeTradeSafe, onRemove, idx }) => {
    const [isSubmitting, setIsSubmitting] = React.useState(false);
    // Use passed results if available, otherwise fall back to item.list3Results
    const rawSignals = results || item.list3Results || [];
    
    // 🔒 [STRICT DE-DUPLICATION]: 周期唯一性保障，相同周期绝不重复渲染
    const signals = React.useMemo(() => {
        const sigMap = new Map<string, List3SignalResult>();
        rawSignals.forEach(r => {
            const key = `${r.tf}_${r.direction || 'LONG'}`;
            if (!sigMap.has(key)) {
                sigMap.set(key, r);
            }
        });
        return Array.from(sigMap.values());
    }, [rawSignals]);
    
    if (signals.length === 0) return null; // Should not render if empty

    const isLongDominant = signals.some(r => r.direction === 'LONG');
    const isShortDominant = signals.some(r => r.direction === 'SHORT');
    const borderColor = isLongDominant && isShortDominant ? 'border-indigo-500/20' : isLongDominant ? 'border-emerald-500/20' : 'border-red-500/20';
    const hoverColor = isLongDominant && isShortDominant ? 'hover:border-indigo-500/40' : isLongDominant ? 'hover:border-emerald-500/40' : 'hover:border-red-500/40';

    const getList3ExtraLines = (res: any) => {
        const dir = res.direction || 'LONG';
        const isLong = dir === 'LONG';
        const st = res.structure;
        const price = item.price || 0;
        const rawHigh = typeof st?.signalHigh === 'number' && st.signalHigh > 0 ? st.signalHigh : (st?.signalPrice ?? price);
        const rawLow = typeof st?.signalLow === 'number' && st.signalLow > 0 ? st.signalLow : (st?.signalPrice ?? price);
        const high = Math.max(rawHigh, rawLow);
        const low = Math.min(rawHigh, rawLow);
        const raw_price_range = high - low;
        const price_range = raw_price_range > (price * 0.0005) ? raw_price_range : (price * 0.0005);

        const triggerPrice = isLong ? (high + price_range * 0.1) : (low - price_range * 0.1);
        const defensePrice = isLong ? (high - price_range * 0.8) : (low + price_range * 0.8);

        return [
            { price: triggerPrice, label: `进攻突破线(${isLong ? '多' : '空'})`, color: '#38bdf8', style: 'dashed' as const },
            { price: defensePrice, label: `中轴防守线(${isLong ? '多' : '空'})`, color: '#f59e0b', style: 'dashed' as const }
        ];
    };

    const handleRowClick = () => {
        if (signals.length > 0) {
            const res = signals[0];
            setChartData({ 
                symbol: item.symbol, 
                tf: res.tf, 
                signals: res.structure?.signalTime ? [{ time: res.structure.signalTime, type: res.direction }] : [],
                direction: res.direction,
                side: res.direction,
                currentPrice: item.price,
                source: 'list3',
                isPreWait: false,
                showAuditLines: true,
                extraLines: getList3ExtraLines(res),
                triggerSources: resolveTriggerSourcesFromList3Result(res, item),
            });
        }
    };

    return (
        <div 
            onClick={handleRowClick} 
            onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                eventBus.emit('OPEN_COIN_CONTEXT_MENU', {
                    x: e.clientX,
                    y: e.clientY,
                    symbol: item.symbol,
                    direction: item.direction || (isLongDominant ? 'LONG' : isShortDominant ? 'SHORT' : 'LONG'),
                    currentPrice: item.price,
                    chineseName: getCoinChineseName(item.symbol)
                });
            }}
            className={`crypto-virtual-card bg-slate-800/50 p-2 rounded border text-[10px] cursor-pointer hover:bg-slate-800 transition-colors group relative ${borderColor} ${hoverColor}`}
        >
            {/* Individual Remove Button (Far Right) */}
            <button 
                onClick={(e) => {
                    e.stopPropagation();
                    onRemove();
                }}
                className="absolute top-2 right-2 text-slate-500 hover:text-red-400 transition-all p-1 bg-red-900/10 rounded border border-red-500/10 hover:border-red-500/40 z-20 group-hover:scale-110"
                title="移除审计结果"
            >
                <Trash2 size={12} />
            </button>

            <div className="flex justify-between font-bold text-slate-300 mb-1 border-b border-slate-700/50 pb-1 pr-6 items-center">
                <span className="flex items-center gap-1">
                    {idx !== undefined && (
                        <span className="text-[10px] text-slate-500 font-mono font-bold">{idx + 1}.</span>
                    )}
                    <span>{item.symbol.replace('USDT', '')}</span>
                    {getCoinChineseName(item.symbol) && getCoinChineseName(item.symbol) !== item.symbol.replace('USDT', '') && (
                        <span className="text-[10px] text-amber-300/80 font-normal">({getCoinChineseName(item.symbol)})</span>
                    )}
                    {/* ⭐ Max Star Score Badge for Item */}
                    {(() => {
                        const maxStars = Math.max(0, ...signals.map(s => {
                            const st = s.structure;
                            if (!st) return 0;
                            let score = 0;
                            if (st.isColorValid) score++;
                            if (st.isStrictTrend) score++;
                            if ((st as any).resonancePassed !== false) score++;
                            if (st.isAdvancedFilterPassed !== false) score++;
                            if (st.isPriorReverseFound) score++;
                            return score;
                        }));
                        if (maxStars === 0) return null;
                        return (
                            <span className="ml-1 text-[9px] font-bold text-amber-300 bg-amber-950/60 px-1 py-0.2 rounded border border-amber-500/40 flex items-center gap-0.5 shadow-sm">
                                <span>⭐</span>
                                <span>{maxStars}星</span>
                            </span>
                        );
                    })()}
                </span>
                <span className="text-slate-500">{item.price.toFixed(8)}</span>
            </div>
            
            {/* Chip Grid */}
            <div className="flex flex-wrap gap-1.5 mt-1">
                {signals.map((res, rIdx) => {
                    const isL = res.direction === 'LONG';
                    const st = res.structure;
                    const colorPassed = st?.isColorValid !== false;
                    const trendPassed = st?.isStrictTrend !== false;
                    const resonancePassed = (st as any)?.resonancePassed !== false;
                    const advPassed = st?.isAdvancedFilterPassed !== false;
                    const priorRevPassed = !!st?.isPriorReverseFound;

                    const badges = [
                        { label: '色', passed: colorPassed, title: '同色交叉达标' },
                        { label: '势', passed: trendPassed, title: '严格趋势达标' },
                        { label: '共', passed: resonancePassed, title: '时空共振达标' },
                        { label: '审', passed: advPassed, title: 'EMA80震荡审计达标' },
                        { label: '反', passed: priorRevPassed, title: '前置洗盘V反达标' },
                    ];

                    const sigStars = badges.filter(b => b.passed).length;
                    const chipSources = resolveTriggerSourcesFromList3Result(res, item);

                    return (
                        <div 
                            key={rIdx} 
                            onClick={(e) => {
                                e.stopPropagation();
                                setChartData({ 
                                    symbol: item.symbol, 
                                    tf: res.tf, 
                                    signals: res.structure?.signalTime ? [{ time: res.structure.signalTime, type: res.direction }] : [],
                                    direction: res.direction,
                                    side: res.direction,
                                    currentPrice: item.price,
                                    source: 'list3',
                                    isPreWait: false,
                                    showAuditLines: true,
                                    extraLines: getList3ExtraLines(res),
                                    triggerSources: chipSources,
                                });
                            }}
                            className={`relative overflow-hidden flex flex-col items-center justify-between border rounded cursor-pointer transition-all px-1.5 py-1 min-w-[50px] ${isL ? 'bg-emerald-900/20 border-emerald-500/30 hover:bg-emerald-900/40' : 'bg-red-900/20 border-red-500/30 hover:bg-red-900/40'}`}
                            title={`RSI: ${res.structure.rsi.toFixed(1)} | ⭐${sigStars}星达成: ${badges.filter(b => b.passed).map(b => b.label).join('、') || '常规'}`}
                        >
                            <div className="flex items-center gap-1 flex-wrap justify-center">
                                <span className="text-[9px] font-bold text-white">{res.tf}</span>
                                <span className={`text-[8px] font-bold ${isL ? 'text-emerald-400' : 'text-red-400'}`}>{isL ? '↑' : '↓'}</span>
                                <span className="text-[8px] font-bold text-amber-300">⭐{sigStars}</span>
                            </div>

                            {chipSources.length > 0 && (
                                <TriggerSourceBadges sources={chipSources} variant="xs" className="mt-0.5 justify-center" />
                            )}

                            {/* Badges Bar */}
                            <div className="flex gap-0.5 mt-0.5">
                                {badges.map((b, bIdx) => (
                                    <span 
                                        key={bIdx}
                                        title={b.title}
                                        className={`text-[7px] font-mono px-0.5 rounded ${b.passed ? 'bg-amber-400 text-black font-bold' : 'bg-slate-700/50 text-slate-600'}`}
                                    >
                                        {b.label}
                                    </span>
                                ))}
                            </div>
                        </div>
                    );
                })}
            </div>

            {/* Execution Buttons (Compact) */}
            <div className="flex gap-1 mt-2">
                {isLongDominant && (
                    <button 
                        disabled={isSubmitting}
                        onClick={(e) => { 
                            e.stopPropagation(); 
                            if (isSubmitting) return;
                            setIsSubmitting(true);
                            setTimeout(() => setIsSubmitting(false), 2000);
                            const targetTf = signals.find(s => s.direction === 'LONG')?.tf;
                            executeTradeSafe(item.symbol, PositionSide.LONG, item.price, "Manual L3 Long", targetTf); 
                        }}
                        className="flex-1 py-1 bg-emerald-600/80 hover:bg-emerald-500 text-white rounded text-[9px] font-bold disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                        {isSubmitting ? '开仓中...' : '开多 (Long)'}
                    </button>
                )}
                {isShortDominant && (
                    <button 
                        disabled={isSubmitting}
                        onClick={(e) => { 
                            e.stopPropagation(); 
                            if (isSubmitting) return;
                            setIsSubmitting(true);
                            setTimeout(() => setIsSubmitting(false), 2000);
                            const targetTf = signals.find(s => s.direction === 'SHORT')?.tf;
                            executeTradeSafe(item.symbol, PositionSide.SHORT, item.price, "Manual L3 Short", targetTf); 
                        }}
                        className="flex-1 py-1 bg-red-600/80 hover:bg-red-500 text-white rounded text-[9px] font-bold disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                        {isSubmitting ? '开仓中...' : '开空 (Short)'}
                    </button>
                )}
            </div>
        </div>
    );
};
