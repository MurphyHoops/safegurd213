import React, { useState, useMemo } from 'react';
import { Position, PositionSide } from '../../../types';
import { X, RefreshCw, AlertTriangle, CheckCircle2, Scale, Zap } from 'lucide-react';
import { formatPrice, normalizeSymbol } from '../../../services/symbolUtils';

export interface ManualRefillOptions {
    customQty?: number;
    tier?: 1 | 2 | 3;
}

interface Props {
    isOpen: boolean;
    onClose: () => void;
    position: Position;
    allPositions: Position[];
    activeExchange: 'BINANCE' | 'OKX';
    livePrice: number;
    onConfirmRefill: (position: Position, customQty: number, tier: 1 | 2 | 3) => void;
}

export const RefillPositionModal: React.FC<Props> = ({
    isOpen,
    onClose,
    position,
    allPositions,
    activeExchange,
    livePrice: propLivePrice,
    onConfirmRefill
}) => {
    const livePrice = (propLivePrice && propLivePrice > 0)
        ? propLivePrice
        : (position.markPrice || position.entryPrice || 0);
    const currentEntryPrice = position.entryPrice || livePrice;
    const currentTokenAmount = position.amount || 0;
    const currentPositionValueUsdt = currentTokenAmount * (livePrice > 0 ? livePrice : currentEntryPrice);
    const coinSymbol = position.symbol.replace(/USDT$/i, '');

    // 与 App.tsx -> handleManualRefill 严格一致的三级优先级诊断
    const diagnosis = useMemo(() => {
        const cleanSymbol = normalizeSymbol(position.symbol);
        const posExchange: 'BINANCE' | 'OKX' = position.exchange || activeExchange || 'BINANCE';
        const opposingPos = allPositions.find(
            p => normalizeSymbol(p.symbol) === cleanSymbol && p.side !== position.side && (p.exchange || 'BINANCE') === posExchange
        );

        const amputatedAmt = position.amputatedAmount || 0;
        if (amputatedAmt > 0.0001) {
            return {
                tier: 1 as const,
                tierBadge: '第 1 优先级 · 断臂砍仓补回',
                reason: `检测到该仓位此前触发过断臂砍仓并留有待补数量 (${amputatedAmt.toFixed(4)} ${coinSymbol})，本次将补回该待补缺口。`,
                recommendedQty: amputatedAmt
            };
        }

        if (opposingPos && opposingPos.amount > currentTokenAmount && (opposingPos.amount - currentTokenAmount) > 0.0001) {
            const gapQty = opposingPos.amount - currentTokenAmount;
            return {
                tier: 2 as const,
                tierBadge: '第 2 优先级 · 对冲失衡补齐',
                reason: `无砍仓待补记录，但同币种反向对冲单数量 (${opposingPos.amount.toFixed(4)} ${coinSymbol}) 大于当前持仓 (${currentTokenAmount.toFixed(4)} ${coinSymbol})，本次将按差额补齐双向平衡。`,
                recommendedQty: gapQty
            };
        }

        const fallbackQty = currentTokenAmount > 0 ? currentTokenAmount : 0;
        return {
            tier: 3 as const,
            tierBadge: '第 3 优先级 · 兜底 100% 翻倍',
            reason: `无砍仓待补记录且不存在更大的反向对冲单（当前为普通单边仓或双向已平衡），触发第 3 级兜底规则：默认按当前持仓量的 100% 补仓，直接执行将使仓位翻倍。`,
            recommendedQty: fallbackQty
        };
    }, [position, allPositions, activeExchange, currentTokenAmount, coinSymbol]);

    const recommendedUsdt = livePrice > 0 ? diagnosis.recommendedQty * livePrice : 0;

    const [amountUsdtStr, setAmountUsdtStr] = useState<string>(() => {
        if (recommendedUsdt <= 0) return '';
        return recommendedUsdt >= 10 ? recommendedUsdt.toFixed(2) : recommendedUsdt.toFixed(4);
    });

    const amountUsdt = Math.max(0, parseFloat(amountUsdtStr) || 0);
    const customRefillQty = livePrice > 0 ? (amountUsdt / livePrice) : 0;
    const isCustomAdjusted = Math.abs(amountUsdt - recommendedUsdt) >= 0.02;

    const projectedNewEntryPrice = useMemo(() => {
        if (livePrice <= 0 || customRefillQty <= 0) return currentEntryPrice;
        const totalToken = currentTokenAmount + customRefillQty;
        if (totalToken <= 0) return currentEntryPrice;
        const totalCost = (currentTokenAmount * currentEntryPrice) + (customRefillQty * livePrice);
        return totalCost / totalToken;
    }, [livePrice, customRefillQty, currentTokenAmount, currentEntryPrice]);

    if (!isOpen) return null;

    const handleRestoreRecommended = () => {
        if (recommendedUsdt <= 0) return;
        setAmountUsdtStr(recommendedUsdt >= 10 ? recommendedUsdt.toFixed(2) : recommendedUsdt.toFixed(4));
    };

    const handleQuickPct = (pct: number) => {
        const val = Math.max(1, currentPositionValueUsdt * (pct / 100));
        setAmountUsdtStr(val >= 10 ? val.toFixed(2) : val.toFixed(4));
    };

    const handleQuickFixed = (val: number) => {
        setAmountUsdtStr(val.toString());
    };

    const handleSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        if (customRefillQty <= 0.00001 || livePrice <= 0) return;
        onConfirmRefill(position, customRefillQty, diagnosis.tier);
        onClose();
    };

    const tierStyleMap = {
        1: {
            box: 'bg-emerald-950/35 border-emerald-500/40',
            badge: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/50',
            iconColor: 'text-emerald-400',
            Icon: CheckCircle2
        },
        2: {
            box: 'bg-sky-950/35 border-sky-500/40',
            badge: 'bg-sky-500/20 text-sky-300 border-sky-500/50',
            iconColor: 'text-sky-400',
            Icon: Scale
        },
        3: {
            box: 'bg-amber-950/35 border-amber-500/50',
            badge: 'bg-amber-500/20 text-amber-300 border-amber-500/50',
            iconColor: 'text-amber-400',
            Icon: AlertTriangle
        }
    } as const;

    const tierStyle = tierStyleMap[diagnosis.tier];
    const TierIcon = tierStyle.Icon;

    return (
        <div
            className="fixed inset-0 z-[9999] flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm animate-in fade-in duration-200"
            onClick={(e) => {
                e.stopPropagation();
                if (e.target === e.currentTarget) onClose();
            }}
        >
            <div className="bg-[#0f172a] border border-slate-700/80 rounded-xl shadow-2xl w-full max-w-md overflow-hidden flex flex-col text-slate-200">
                {/* Header */}
                <div className="px-4 py-3 bg-slate-900/90 border-b border-slate-800 flex items-center justify-between">
                    <div className="flex items-center gap-2">
                        <div className="p-1.5 bg-emerald-500/10 text-emerald-400 rounded-lg border border-emerald-500/20">
                            <RefreshCw size={16} />
                        </div>
                        <div>
                            <h3 className="text-sm font-bold text-white flex items-center gap-1.5">
                                手动补仓确认
                                <span className="text-xs px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 font-mono border border-slate-700">
                                    {position.symbol}
                                </span>
                                <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded border ${
                                    position.side === PositionSide.LONG
                                        ? 'bg-emerald-950/60 text-emerald-400 border-emerald-800/60'
                                        : 'bg-red-950/60 text-red-400 border-red-800/60'
                                }`}>
                                    {position.side === PositionSide.LONG ? '多' : '空'}
                                </span>
                            </h3>
                            <p className="text-[10px] text-slate-400">确认命中补仓级别、原因与自定义补仓金额 (U)</p>
                        </div>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
                    >
                        <X size={16} />
                    </button>
                </div>

                <form onSubmit={handleSubmit} className="p-4 space-y-3.5">
                    {/* 3级补仓规则命中诊断 */}
                    <div className={`p-3 rounded-lg border space-y-2 ${tierStyle.box}`}>
                        <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5">
                                <TierIcon size={14} className={tierStyle.iconColor} />
                                <span className="text-[11px] font-bold text-white">本次补仓条件命中诊断</span>
                            </div>
                            <span className={`text-[10px] font-bold px-2 py-0.5 rounded border ${tierStyle.badge}`}>
                                {diagnosis.tierBadge}
                            </span>
                        </div>

                        <p className="text-[11px] text-slate-300 leading-relaxed">
                            <span className="text-slate-400 font-semibold">补仓原因：</span>
                            {diagnosis.reason}
                        </p>

                        <div className="pt-1.5 border-t border-slate-700/50 flex items-center justify-between text-[11px]">
                            <span className="text-slate-400">规则默认建议补仓量：</span>
                            <span className="font-mono font-bold text-white">
                                {diagnosis.recommendedQty.toFixed(4)} {coinSymbol}
                                <span className="text-cyan-400 ml-1.5">(≈ {recommendedUsdt.toFixed(2)} U)</span>
                            </span>
                        </div>

                        {diagnosis.tier === 3 && (
                            <p className="text-[10px] text-amber-300/90 font-medium">
                                💡 如不想按默认规则直接翻倍，请在下方直接改小本次补仓金额 (U)。
                            </p>
                        )}
                    </div>

                    {/* 当前持仓快照 */}
                    <div className="p-2.5 bg-slate-900/60 rounded-lg border border-slate-800 grid grid-cols-3 gap-2 text-center text-xs">
                        <div className="flex flex-col items-center justify-center p-1 bg-slate-800/40 rounded">
                            <span className="text-[9px] text-slate-400 mb-0.5">当前持仓规模</span>
                            <span className="text-[11px] font-mono font-bold text-slate-200">
                                {currentPositionValueUsdt.toFixed(2)} U
                            </span>
                            <span className="text-[9px] font-mono text-slate-400">
                                ({currentTokenAmount.toFixed(4)} {coinSymbol})
                            </span>
                        </div>
                        <div className="flex flex-col items-center justify-center p-1 bg-slate-800/40 rounded">
                            <span className="text-[9px] text-slate-400 mb-0.5">当前持仓均价</span>
                            <span className="text-[11px] font-mono font-bold text-slate-200">
                                {formatPrice(currentEntryPrice)}
                            </span>
                        </div>
                        <div className="flex flex-col items-center justify-center p-1 bg-slate-800/40 rounded">
                            <span className="text-[9px] text-slate-400 mb-0.5">当前实时市价</span>
                            <span className="text-[11px] font-mono font-bold text-cyan-400">
                                {formatPrice(livePrice)}
                            </span>
                        </div>
                    </div>

                    {/* 输入补仓金额 (U) */}
                    <div className="space-y-2">
                        <div className="flex items-center justify-between">
                            <label className="text-xs font-bold text-slate-300">本次补仓金额 (USDT)</label>
                            <span className="text-[10px] text-slate-400 font-mono">
                                预计补仓: <strong className="text-cyan-400">{customRefillQty.toFixed(4)}</strong> {coinSymbol}
                            </span>
                        </div>
                        <div className="relative flex items-center">
                            <input
                                type="number"
                                step="any"
                                min="0.1"
                                value={amountUsdtStr}
                                onChange={(e) => setAmountUsdtStr(e.target.value)}
                                placeholder="输入本次要补仓多少 U"
                                className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2.5 text-sm font-mono font-bold text-white focus:outline-none focus:border-emerald-500 transition-colors pr-14"
                                autoFocus
                            />
                            <span className="absolute right-3 text-xs font-bold text-slate-400 pointer-events-none">
                                USDT
                            </span>
                        </div>

                        {/* 快捷调整按钮 */}
                        <div className="flex flex-wrap gap-1.5 pt-0.5">
                            {recommendedUsdt > 0 && (
                                <button
                                    type="button"
                                    onClick={handleRestoreRecommended}
                                    className="px-2 py-0.5 bg-emerald-950/60 hover:bg-emerald-800/70 text-emerald-300 rounded text-[10px] font-mono border border-emerald-700/60 transition-colors"
                                >
                                    默认建议 ({recommendedUsdt.toFixed(1)}U)
                                </button>
                            )}
                            <button type="button" onClick={() => handleQuickPct(25)} className="px-2 py-0.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-[10px] font-mono border border-slate-700 transition-colors">25%</button>
                            <button type="button" onClick={() => handleQuickPct(50)} className="px-2 py-0.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-[10px] font-mono border border-slate-700 transition-colors">50%</button>
                            <button type="button" onClick={() => handleQuickPct(100)} className="px-2 py-0.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-[10px] font-mono border border-slate-700 transition-colors">100%</button>
                            <button type="button" onClick={() => handleQuickFixed(10)} className="px-2 py-0.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-[10px] font-mono border border-slate-700 transition-colors">10U</button>
                            <button type="button" onClick={() => handleQuickFixed(20)} className="px-2 py-0.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-[10px] font-mono border border-slate-700 transition-colors">20U</button>
                            <button type="button" onClick={() => handleQuickFixed(50)} className="px-2 py-0.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-[10px] font-mono border border-slate-700 transition-colors">50U</button>
                            <button type="button" onClick={() => handleQuickFixed(100)} className="px-2 py-0.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-[10px] font-mono border border-slate-700 transition-colors">100U</button>
                        </div>
                    </div>

                    {/* 补仓后预估结果 */}
                    {amountUsdt > 0 && customRefillQty > 0 && (
                        <div className="p-2.5 bg-slate-900/70 border border-slate-700/80 rounded-lg space-y-1">
                            {isCustomAdjusted && (
                                <div className="text-[10px] font-semibold text-cyan-300 pb-0.5">
                                    ✓ 已按自定义金额执行：{amountUsdt.toFixed(2)} U（约 {customRefillQty.toFixed(4)} {coinSymbol}）
                                </div>
                            )}
                            <div className="flex items-center justify-between text-xs">
                                <span className="text-slate-400">补仓后预计总持仓:</span>
                                <span className="font-mono font-bold text-white">
                                    {(currentTokenAmount + customRefillQty).toFixed(4)} {coinSymbol} (~{(currentPositionValueUsdt + amountUsdt).toFixed(2)} U)
                                </span>
                            </div>
                            <div className="flex items-center justify-between text-xs">
                                <span className="text-slate-400">补仓后预计新均价:</span>
                                <span className="font-mono font-bold text-emerald-400">
                                    {formatPrice(projectedNewEntryPrice)}
                                </span>
                            </div>
                        </div>
                    )}

                    {/* Action Buttons */}
                    <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-slate-800">
                        <button
                            type="button"
                            onClick={onClose}
                            className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg text-xs font-bold transition-colors"
                        >
                            取消
                        </button>
                        <button
                            type="submit"
                            disabled={amountUsdt <= 0 || customRefillQty <= 0.00001 || livePrice <= 0}
                            className="px-5 py-2 bg-emerald-600 hover:bg-emerald-500 rounded-lg text-xs font-bold text-white transition-all shadow-lg shadow-emerald-900/30 flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                            <Zap size={14} />
                            确认补仓 ({amountUsdt.toFixed(2)} U)
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
};
