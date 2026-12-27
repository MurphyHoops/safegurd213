import React from 'react';
import { ShieldAlert, Clock, BarChart2 } from 'lucide-react';
import { PositionSide } from '../../../types';
import { formatPrice } from '../../../services/symbolUtils';
import { getCoinChineseName } from '../../../services/coinNames';
import { calcTotalLegALossU } from '../../../services/staircaseHedge/sevenNodeCycle';
import type { HedgeCycleState } from '../../../services/staircaseHedge/strategyEngine';

interface ZeroedLegARowProps {
    symbol: string;
    state: HedgeCycleState;
    livePrice: number;
    hedgePnlU: number;
    legBPnlU: number;
    onShowHistory: (symbol: string) => void;
    onOpenChart: (
        symbol: string,
        entryPrice?: number,
        entryTime?: number,
        timeframe?: string,
        side?: PositionSide | string,
        source?: string
    ) => void;
}

export const ZeroedLegARow: React.FC<ZeroedLegARowProps> = ({
    symbol,
    state,
    livePrice,
    hedgePnlU,
    legBPnlU,
    onShowHistory,
    onOpenChart,
}) => {
    const sn = state.sevenNodeState;
    if (!sn) return null;

    const cleanSym = symbol.replace('USDT', '');
    const cnName = getCoinChineseName(symbol);
    const sideEnum = sn.side === 'SHORT' ? PositionSide.SHORT : PositionSide.LONG;
    const origEntry = Number(sn.originalAEntryPrice || sn.legA.entryPrice || 0);
    const initAmountU = Number(state.slotTotalAmountU || 0);
    const legALossU = calcTotalLegALossU(sn.legA);
    const bufferRatio = Number(state.sevenNodeConfig?.profitBufferRatio ?? 0.05);
    const targetCoverU = legALossU * (1 + Math.max(0, bufferRatio));
    const isCovered = legALossU > 0 ? hedgePnlU > targetCoverU : hedgePnlU > 0;
    const gapU = Math.max(0, targetCoverU - hedgePnlU);
    const netThreeLegPnlU = -legALossU + hedgePnlU + legBPnlU;

    return (
        <div
            onClick={() => onOpenChart(symbol, origEntry || livePrice, state.updatedAt, '15m', sideEnum, 'positions')}
            className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 border-b border-amber-500/25 bg-gradient-to-r from-red-950/20 via-[#12141c] to-amber-950/10 hover:bg-[#1a1d26] transition-colors relative overflow-hidden shrink-0 cursor-pointer border-l-2 border-l-amber-500/80"
        >
            {/* 1. Symbol, Direction & Zeroed Leg A Badge */}
            <div className="w-full xl:w-[24%] flex items-center gap-2 pr-2 min-w-[220px]">
                <div className="flex items-center gap-1.5 shrink-0">
                    <div className="flex items-baseline gap-1">
                        <span className="font-black text-sm text-white tracking-tight">{cleanSym}</span>
                        {cnName && (
                            <span className="text-[10px] text-amber-300/80 font-normal">({cnName})</span>
                        )}
                    </div>
                    <span
                        className={`text-[9px] px-1.5 rounded-sm font-bold ${
                            sn.side === 'LONG' ? 'text-emerald-500 bg-emerald-500/10' : 'text-red-500 bg-red-500/10'
                        }`}
                    >
                        {sn.side === 'LONG' ? '多' : '空'}
                    </span>
                </div>

                <div
                    className="flex items-center gap-1 text-[9px] font-bold px-1.5 py-0.5 rounded-sm border bg-red-950/60 text-amber-300 border-amber-500/40 shrink-0"
                    title="原仓位 A 已通过阶梯防爆 4 次砍仓归零，仅保留只读账本展示，待对冲解除或全平重开后自动消失"
                >
                    <ShieldAlert size={10} className="text-amber-400 shrink-0" />
                    <span>原仓位 A · 已砍空归零 (节点{sn.currentNode})</span>
                </div>

                {origEntry > 0 && (
                    <span className="font-mono text-[10px] text-slate-400 shrink-0 hidden sm:inline">
                        原均价 {formatPrice(origEntry)}
                        {initAmountU > 0 ? ` · 初始${initAmountU.toFixed(0)}U` : ''}
                    </span>
                )}
            </div>

            {/* 2. Cumulative Stop-Loss, Hedge Target & Three-Leg Net PnL */}
            <div className="flex-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-[10px] font-mono">
                <div className="flex items-center gap-1.5 bg-red-950/40 border border-red-500/30 px-2 py-0.5 rounded-sm">
                    <span className="text-slate-400 font-sans">原A止损总和:</span>
                    <span className="font-black text-red-400">-{legALossU.toFixed(2)} U</span>
                </div>

                <div className="flex items-center gap-1.5 bg-slate-900/80 border border-slate-700/70 px-2 py-0.5 rounded-sm">
                    <span className="text-slate-400 font-sans">对冲覆盖线:</span>
                    <span className="font-bold text-amber-300">&gt;{targetCoverU.toFixed(2)} U</span>
                    <span
                        className={`text-[9px] px-1 rounded-sm font-sans font-bold ${
                            isCovered
                                ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                                : 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                        }`}
                    >
                        {isCovered ? '已覆盖' : `差 ${gapU.toFixed(2)}U`}
                    </span>
                </div>

                <div className="flex items-center gap-2 text-slate-400">
                    <span>
                        对冲{' '}
                        <span className={hedgePnlU >= 0 ? 'text-emerald-400 font-bold' : 'text-red-400 font-bold'}>
                            {hedgePnlU >= 0 ? '+' : ''}
                            {hedgePnlU.toFixed(2)}U
                        </span>
                    </span>
                    <span className="text-slate-700">|</span>
                    <span>
                        原B{' '}
                        <span className={legBPnlU >= 0 ? 'text-emerald-400 font-bold' : 'text-red-400 font-bold'}>
                            {legBPnlU >= 0 ? '+' : ''}
                            {legBPnlU.toFixed(2)}U
                        </span>
                    </span>
                    <span className="text-slate-700">|</span>
                    <span className="flex items-center gap-1">
                        <span className="font-sans">三腿净盈亏:</span>
                        <span
                            className={`font-black text-xs ${
                                netThreeLegPnlU >= 0 ? 'text-emerald-400' : 'text-red-400'
                            }`}
                        >
                            {netThreeLegPnlU >= 0 ? '+' : ''}
                            {netThreeLegPnlU.toFixed(2)} U
                        </span>
                    </span>
                </div>
            </div>

            {/* 3. Read-Only Actions */}
            <div className="flex items-center justify-end gap-1.5 shrink-0">
                <span className="text-[9px] font-bold px-2 py-0.5 rounded-sm bg-slate-900/90 text-slate-400 border border-slate-700/80 select-none whitespace-nowrap">
                    只读对账 · 解套后自动移除
                </span>
                <button
                    type="button"
                    onClick={(e) => {
                        e.stopPropagation();
                        onShowHistory(symbol);
                    }}
                    className="p-1 hover:bg-slate-700 rounded text-slate-400 hover:text-white transition-colors"
                    title="查看该币种交易记录"
                >
                    <Clock size={12} />
                </button>
                <button
                    type="button"
                    onClick={(e) => {
                        e.stopPropagation();
                        onOpenChart(symbol, origEntry || livePrice, state.updatedAt, '15m', sideEnum, 'positions');
                    }}
                    className="p-1 hover:bg-slate-700 rounded text-slate-400 hover:text-white transition-colors"
                    title="查看K线图"
                >
                    <BarChart2 size={12} />
                </button>
            </div>
        </div>
    );
};
