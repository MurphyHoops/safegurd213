
import React, { useState } from 'react';
import { Activity, History, ChevronDown, ChevronUp, Maximize2, Layers, Search, Eye, TrendingUp, GitMerge, Bug } from 'lucide-react';
import { List2Config, ScanConfig } from '../../../components/Scanner/scannerTypes';
import { TimeframeSelector } from './TimeframeSelector';
import { ConfigSection } from './ConfigSection';
import { ScannerHistoryModal } from '../../momentum-audit/components/ScannerHistoryModal';
import { TimeframeDiagnosticsModal } from './TimeframeDiagnosticsModal';
import { TimeframeDiagnosticRecord } from '../types';
import { ANT_ACCUMULATION_PARAM_BOUNDS } from '../../../services/rules/list2_ant';
import { resolveEma10x30Enabled, resolveSingleK4EmaEnabled } from '../../../services/triggerSourceUtils';
import { GoldenSurgeCard } from '../../../components/GoldenSurgeCard';
import {
    ExternalFilterDirection,
    GOLDEN_SURGE_CONFIG_EVENT,
    GOLDEN_SURGE_EXTERNAL_DIRECTION_EVENT,
    GoldenSurgeConfig,
    readGoldenSurgeConfig,
    sanitizeExternalFilterDirection,
    writeGoldenSurgeConfig,
} from '../../../services/goldenSurgeEngine';

interface List2PanelProps {
    config: List2Config;
    setConfig: React.Dispatch<React.SetStateAction<List2Config>>;
    scanConfig: ScanConfig;
    setScanConfig: React.Dispatch<React.SetStateAction<ScanConfig>>;
    countdowns: Record<string, string>; 
    tfCounts: Record<string, number>; 
    activeFilterTf: string | null;
    isLocked: boolean;
    onTfInteraction: (tf: string, type: 'SINGLE' | 'LONG_2' | 'LONG_3' | 'RESET') => void;
    activeScanTfs?: Set<string>;
    scanningSymbols?: Record<string, string>;
    pollingStatus?: string;
    diagnostics?: Record<string, TimeframeDiagnosticRecord>;
    totalScanCount?: number;
    list2Items?: any[];
    setChartData?: (data: any) => void;
    strategyId?: string;
}

export const List2Control: React.FC<List2PanelProps> = ({ config, setConfig, scanConfig, setScanConfig, countdowns, tfCounts, activeFilterTf, isLocked, onTfInteraction, activeScanTfs, scanningSymbols, pollingStatus, diagnostics = {}, totalScanCount = 0, list2Items = [], setChartData, strategyId }) => {
    const [showHistory, setShowHistory] = useState(false);
    const [showDiagnosticsModal, setShowDiagnosticsModal] = useState(false);
    const [isCollapsed, setIsCollapsed] = useState(() => localStorage.getItem('list2_control_collapsed') === 'true');
    const [goldenSurgeConfig, setGoldenSurgeConfig] = useState<GoldenSurgeConfig>(() => readGoldenSurgeConfig(strategyId));

    React.useEffect(() => {
        const cleanId = (strategyId || 'strat-1').trim() || 'strat-1';
        setGoldenSurgeConfig(readGoldenSurgeConfig(cleanId));
        const onCfgEvent = (e: Event) => {
            const detail = (e as CustomEvent).detail;
            if (!detail || (detail.strategyId || 'strat-1') !== cleanId) return;
            setGoldenSurgeConfig(readGoldenSurgeConfig(cleanId));
        };
        window.addEventListener(GOLDEN_SURGE_CONFIG_EVENT, onCfgEvent);
        return () => window.removeEventListener(GOLDEN_SURGE_CONFIG_EVENT, onCfgEvent);
    }, [strategyId]);

    const handleGoldenSurgeChange = (next: GoldenSurgeConfig) => {
        const saved = writeGoldenSurgeConfig(strategyId, next);
        setGoldenSurgeConfig(saved);
    };

    React.useEffect(() => {
        const cleanId = (strategyId || 'strat-1').trim() || 'strat-1';
        const externalDirection: ExternalFilterDirection = sanitizeExternalFilterDirection(config?.viewMode);
        try {
            window.dispatchEvent(
                new CustomEvent(GOLDEN_SURGE_EXTERNAL_DIRECTION_EVENT, {
                    detail: { strategyId: cleanId, externalDirection },
                })
            );
        } catch {
            // ignore event dispatch errors
        }
    }, [config?.viewMode, strategyId]);

    const toggleCollapse = () => {
        setIsCollapsed(prev => {
            const next = !prev;
            localStorage.setItem('list2_control_collapsed', String(next));
            return next;
        });
    };

    const handleSelectSymbol = (sym: string, tf?: string) => {
        if (setChartData) {
            setChartData({
                symbol: sym,
                tf: tf || activeFilterTf || config.timeframes[0] || '5m',
                list2Config: config,
                showAuditLines: false
            });
        }
    };
    
    return (
        <div className="p-3 bg-slate-900 border-b border-slate-800 shrink-0 flex flex-col">
            {/* Row 1: Title & Start/Stop Switch */}
            <div className="flex items-center justify-between select-none pb-1.5">
                <div className="flex items-center gap-3">
                    <div className="font-bold text-blue-400 text-sm flex items-center gap-2 cursor-pointer" onClick={toggleCollapse}>
                        <Activity size={14} className="text-blue-500" /> 
                        <span>2. 均线穿越</span>
                    </div>

                    {/* 🔒 [列表2 运行/停止 控制开关] */}
                    <button
                        onClick={(e) => {
                            e.stopPropagation();
                            setConfig(p => ({ ...p, isStopped: !p.isStopped }));
                        }}
                        className={`flex items-center gap-1.5 px-2.5 py-0.5 rounded text-xs font-bold transition-all shadow-sm ${
                            config.isStopped
                                ? 'bg-red-950/90 hover:bg-red-900 text-red-300 border border-red-700/80'
                                : 'bg-emerald-950/90 hover:bg-emerald-900 text-emerald-300 border border-emerald-700/80'
                        }`}
                        title={config.isStopped ? "点击启动列表2均线穿越扫描" : "点击停止列表2均线穿越扫描"}
                    >
                        <span className={`w-2 h-2 rounded-full ${config.isStopped ? 'bg-red-500' : 'bg-emerald-400 animate-pulse'}`} />
                        <span>{config.isStopped ? '停止 (点击启动)' : '运行中 (点击停止)'}</span>
                    </button>
                </div>
                <div className="flex items-center gap-1 text-xs text-slate-500 hover:text-slate-300 cursor-pointer" onClick={toggleCollapse}>
                    <span>{isCollapsed ? '展开设置' : '折叠设置'}</span>
                    {isCollapsed ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
                </div>
            </div>
            
            {/* Expandable Scrollable Settings Area */}
            {!isCollapsed && (
                <div className="mt-2 space-y-3 max-h-[380px] 2xl:max-h-[480px] overflow-y-auto pr-1.5 custom-scrollbar border-t border-slate-800/60 pt-2.5">
                    {/* 🎯 筛选模式选择面板 (移至最顶端) */}
                    <div className="space-y-2 bg-slate-950/60 p-2 rounded border border-slate-800">
                        <div className="flex items-center justify-between pb-1 border-b border-slate-800/60 mb-1">
                            <span className="text-[10px] text-slate-400 font-bold uppercase tracking-wider flex items-center gap-1">
                                <span>🎯 筛选模式选择</span>
                            </span>
                            {/* Long / Short / All Selector */}
                            <div className="flex items-center gap-1 bg-slate-900 p-0.5 rounded border border-slate-800">
                                <button
                                    onClick={() => setConfig(p => ({ ...p, viewMode: 'ALL' }))}
                                    className={`px-2 py-0.5 rounded text-[9px] font-bold transition-all ${(!config.viewMode || config.viewMode === 'ALL') ? 'bg-indigo-600 text-white shadow' : 'text-slate-400 hover:text-white'}`}
                                >
                                    全部
                                </button>
                                <button
                                    onClick={() => setConfig(p => ({ ...p, viewMode: 'LONG' }))}
                                    className={`px-2 py-0.5 rounded text-[9px] font-bold transition-all ${config.viewMode === 'LONG' ? 'bg-emerald-600 text-white shadow' : 'text-slate-400 hover:text-emerald-400'}`}
                                >
                                    多
                                </button>
                                <button
                                    onClick={() => setConfig(p => ({ ...p, viewMode: 'SHORT' }))}
                                    className={`px-2 py-0.5 rounded text-[9px] font-bold transition-all ${config.viewMode === 'SHORT' ? 'bg-red-600 text-white shadow' : 'text-slate-400 hover:text-red-400'}`}
                                >
                                    空
                                </button>
                            </div>
                        </div>

                        {/* 4大并列发现规则: K线穿越, 均线穿越, 均线发散, 蚂蚁建仓 */}
                        <div className="grid grid-cols-2 gap-1.5">
                            {/* 1. K线穿越 */}
                            <div className="flex flex-col justify-between bg-slate-800/50 p-2 rounded border border-slate-700/50">
                                <div className="flex items-center justify-between">
                                    <div className="text-[10px] text-emerald-400 font-bold flex items-center gap-1">
                                        <TrendingUp size={10}/> K线穿越
                                    </div>
                                    <div onClick={() => setConfig(p => {
                                        const next = p.requireCandleCross !== undefined ? !p.requireCandleCross : !p.requireCrossing;
                                        return {...p, requireCandleCross: next, requireCrossing: next};
                                    })} className={`w-7 h-3.5 rounded-full p-0.5 cursor-pointer transition-colors ${(config.requireCandleCross ?? config.requireCrossing) ? 'bg-emerald-600' : 'bg-slate-700'}`}>
                                        <div className={`w-2.5 h-2.5 bg-white rounded-full shadow transition-transform ${(config.requireCandleCross ?? config.requireCrossing) ? 'translate-x-3.5' : ''}`} />
                                    </div>
                                </div>
                                <div className="text-[7px] text-slate-500 italic mt-1 leading-none">4均线全在K线高低区间内</div>
                            </div>

                            {/* 2. 均线穿越 */}
                            <div className="flex flex-col justify-between bg-slate-800/50 p-2 rounded border border-slate-700/50">
                                <div className="flex items-center justify-between">
                                    <div className="text-[10px] text-purple-400 font-bold flex items-center gap-1">
                                        <GitMerge size={10}/> 均线穿越
                                    </div>
                                    <div onClick={() => setConfig(p => ({...p, requireMaCross: !p.requireMaCross}))} className={`w-7 h-3.5 rounded-full p-0.5 cursor-pointer transition-colors ${config.requireMaCross ? 'bg-purple-600' : 'bg-slate-700'}`}>
                                        <div className={`w-2.5 h-2.5 bg-white rounded-full shadow transition-transform ${config.requireMaCross ? 'translate-x-3.5' : ''}`} />
                                    </div>
                                </div>
                                <div className="text-[7px] text-slate-500 italic mt-1 leading-none">
                                    {(() => {
                                        const e10x30 = resolveEma10x30Enabled(config);
                                        const singleK = resolveSingleK4EmaEnabled(config);
                                        if (e10x30 && singleK) return 'EMA10穿30 + 单K穿4线';
                                        if (e10x30) return 'EMA10 穿 EMA30';
                                        if (singleK) return '单K穿 10-20-30-40';
                                        return '请至少开启一项子规则';
                                    })()}
                                </div>
                            </div>

                            {/* 3. 均线发散 */}
                            <div className="flex flex-col justify-between bg-slate-800/50 p-2 rounded border border-slate-700/50">
                                <div className="flex items-center justify-between">
                                    <div className="text-[10px] text-cyan-400 font-bold flex items-center gap-1">
                                        <TrendingUp size={10}/> 均线发散
                                    </div>
                                    <div onClick={() => setConfig(p => ({...p, requireAlignment: !p.requireAlignment}))} className={`w-7 h-3.5 rounded-full p-0.5 cursor-pointer transition-colors ${config.requireAlignment ? 'bg-cyan-600' : 'bg-slate-700'}`}>
                                        <div className={`w-2.5 h-2.5 bg-white rounded-full shadow transition-transform ${config.requireAlignment ? 'translate-x-3.5' : ''}`} />
                                    </div>
                                </div>
                                <div className="text-[7px] text-slate-500 italic mt-1 leading-none">10-20-30-40顺向发散</div>
                            </div>

                            {/* 4. 蚂蚁建仓（并列独立规则 · 跳过9宫格） */}
                            <div className={`flex flex-col justify-between p-2 rounded border transition-colors ${config.requireAntAccumulation ? 'bg-amber-950/30 border-amber-500/40' : 'bg-slate-800/50 border-slate-700/50'}`}>
                                <div className="flex items-center justify-between">
                                    <div className="text-[10px] text-amber-400 font-bold flex items-center gap-1">
                                        <Bug size={10}/> 蚂蚁建仓
                                    </div>
                                    <div
                                        onClick={() => setConfig(p => ({
                                            ...p,
                                            requireAntAccumulation: !p.requireAntAccumulation,
                                            antLookbackBars: p.antLookbackBars ?? ANT_ACCUMULATION_PARAM_BOUNDS.lookbackBars.defaultValue,
                                            antMinRSquared: p.antMinRSquared ?? ANT_ACCUMULATION_PARAM_BOUNDS.minRSquared.defaultValue,
                                            antMinTakerImbalancePct: p.antMinTakerImbalancePct ?? ANT_ACCUMULATION_PARAM_BOUNDS.minTakerImbalancePct.defaultValue,
                                            antMinSlopePct: p.antMinSlopePct ?? ANT_ACCUMULATION_PARAM_BOUNDS.minSlopePct.defaultValue,
                                            antMaxSlopePct: p.antMaxSlopePct ?? ANT_ACCUMULATION_PARAM_BOUNDS.maxSlopePct.defaultValue,
                                            antMinAvgTurnoverPerMinU: p.antMinAvgTurnoverPerMinU ?? ANT_ACCUMULATION_PARAM_BOUNDS.minAvgTurnoverPerMinU.defaultValue,
                                        }))}
                                        className={`w-7 h-3.5 rounded-full p-0.5 cursor-pointer transition-colors ${config.requireAntAccumulation ? 'bg-amber-500' : 'bg-slate-700'}`}
                                        title="并列独立发现规则：同步上游币源与K线，跳过9宫格，直达信号K线与列表3/4"
                                    >
                                        <div className={`w-2.5 h-2.5 bg-white rounded-full shadow transition-transform ${config.requireAntAccumulation ? 'translate-x-3.5' : ''}`} />
                                    </div>
                                </div>
                                <div className="text-[7px] text-amber-300/75 italic mt-1 leading-none">独立引擎 · 跳过9宫格</div>
                            </div>
                        </div>

                        {/* 5. 黄金涨跌幅瞬时开仓（独立第 5 并列模式） */}
                        <GoldenSurgeCard
                            config={goldenSurgeConfig}
                            onChange={handleGoldenSurgeChange}
                            strategyId={strategyId}
                        />

                        {/* 🐜 蚂蚁建仓专属参数面板（开启后展开） */}
                        {config.requireAntAccumulation && (() => {
                            const b = ANT_ACCUMULATION_PARAM_BOUNDS;
                            const clampVal = (raw: string, min: number, max: number, isInt: boolean, fallback: number): number => {
                                const parsed = isInt ? parseInt(raw, 10) : parseFloat(raw);
                                if (!Number.isFinite(parsed)) return fallback;
                                return Math.min(max, Math.max(min, parsed));
                            };
                            return (
                                <div className="p-2 rounded border border-amber-500/40 bg-amber-950/20 space-y-1.5 animate-in fade-in slide-in-from-top-1">
                                    <div className="flex items-center justify-between gap-1 border-b border-amber-500/20 pb-1">
                                        <span className="text-[9px] text-amber-300 font-bold flex items-center gap-1">
                                            <Bug size={10} className="text-amber-400 shrink-0" />
                                            <span>蚂蚁建仓参数</span>
                                        </span>
                                        <span className="text-[8px] text-amber-200/85 font-bold truncate">
                                            币源与其余三项同步 · 独立通道直达信号K线/列表3-4（跳过9宫格）
                                        </span>
                                    </div>
                                    <div className="grid grid-cols-3 gap-1.5">
                                        <div className="bg-slate-900/80 border border-amber-500/25 rounded p-1.5 flex flex-col justify-between">
                                            <label className="text-[8.5px] text-slate-200 font-bold truncate">回溯窗口 (根)</label>
                                            <input
                                                type="number"
                                                min={b.lookbackBars.min}
                                                max={b.lookbackBars.max}
                                                step={b.lookbackBars.step}
                                                value={Number.isNaN(config.antLookbackBars) ? '' : (config.antLookbackBars ?? b.lookbackBars.defaultValue)}
                                                onChange={(e) => {
                                                    e.stopPropagation();
                                                    const raw = e.target.value;
                                                    if (raw === '') { setConfig(p => ({ ...p, antLookbackBars: Number.NaN })); return; }
                                                    const v = parseInt(raw, 10);
                                                    if (Number.isFinite(v)) setConfig(p => ({ ...p, antLookbackBars: v }));
                                                }}
                                                onBlur={(e) => {
                                                    const v = clampVal(e.target.value, b.lookbackBars.min, b.lookbackBars.max, true, b.lookbackBars.defaultValue);
                                                    setConfig(p => ({ ...p, antLookbackBars: v }));
                                                }}
                                                className="w-full mt-0.5 bg-slate-950 border border-amber-500/40 rounded text-center text-[10px] font-bold text-amber-300 outline-none py-0.5 font-mono"
                                            />
                                            <div className="text-[7px] text-slate-400 mt-0.5 leading-tight">范围 {b.lookbackBars.min}~{b.lookbackBars.max} · 最佳 {b.lookbackBars.defaultValue}</div>
                                        </div>

                                        <div className="bg-slate-900/80 border border-amber-500/25 rounded p-1.5 flex flex-col justify-between">
                                            <label className="text-[8.5px] text-slate-200 font-bold truncate">拟合优度 R² ≥</label>
                                            <input
                                                type="number"
                                                min={b.minRSquared.min}
                                                max={b.minRSquared.max}
                                                step={b.minRSquared.step}
                                                value={Number.isNaN(config.antMinRSquared) ? '' : (config.antMinRSquared ?? b.minRSquared.defaultValue)}
                                                onChange={(e) => {
                                                    e.stopPropagation();
                                                    const raw = e.target.value;
                                                    if (raw === '') { setConfig(p => ({ ...p, antMinRSquared: Number.NaN })); return; }
                                                    const v = parseFloat(raw);
                                                    if (Number.isFinite(v)) setConfig(p => ({ ...p, antMinRSquared: v }));
                                                }}
                                                onBlur={(e) => {
                                                    const v = clampVal(e.target.value, b.minRSquared.min, b.minRSquared.max, false, b.minRSquared.defaultValue);
                                                    setConfig(p => ({ ...p, antMinRSquared: +v.toFixed(2) }));
                                                }}
                                                className="w-full mt-0.5 bg-slate-950 border border-amber-500/40 rounded text-center text-[10px] font-bold text-amber-300 outline-none py-0.5 font-mono"
                                            />
                                            <div className="text-[7px] text-slate-400 mt-0.5 leading-tight">范围 {b.minRSquared.min}~{b.minRSquared.max} · 最佳 {b.minRSquared.defaultValue.toFixed(2)}</div>
                                        </div>

                                        <div className="bg-slate-900/80 border border-amber-500/25 rounded p-1.5 flex flex-col justify-between">
                                            <label className="text-[8.5px] text-slate-200 font-bold truncate">主动流占比 ≥ (%)</label>
                                            <input
                                                type="number"
                                                min={b.minTakerImbalancePct.min}
                                                max={b.minTakerImbalancePct.max}
                                                step={b.minTakerImbalancePct.step}
                                                value={Number.isNaN(config.antMinTakerImbalancePct) ? '' : (config.antMinTakerImbalancePct ?? b.minTakerImbalancePct.defaultValue)}
                                                onChange={(e) => {
                                                    e.stopPropagation();
                                                    const raw = e.target.value;
                                                    if (raw === '') { setConfig(p => ({ ...p, antMinTakerImbalancePct: Number.NaN })); return; }
                                                    const v = parseInt(raw, 10);
                                                    if (Number.isFinite(v)) setConfig(p => ({ ...p, antMinTakerImbalancePct: v }));
                                                }}
                                                onBlur={(e) => {
                                                    const v = clampVal(e.target.value, b.minTakerImbalancePct.min, b.minTakerImbalancePct.max, true, b.minTakerImbalancePct.defaultValue);
                                                    setConfig(p => ({ ...p, antMinTakerImbalancePct: v }));
                                                }}
                                                className="w-full mt-0.5 bg-slate-950 border border-amber-500/40 rounded text-center text-[10px] font-bold text-amber-300 outline-none py-0.5 font-mono"
                                            />
                                            <div className="text-[7px] text-slate-400 mt-0.5 leading-tight">范围 {b.minTakerImbalancePct.min}~{b.minTakerImbalancePct.max}% · 最佳 {b.minTakerImbalancePct.defaultValue}%</div>
                                        </div>

                                        <div className="bg-slate-900/80 border border-amber-500/25 rounded p-1.5 flex flex-col justify-between">
                                            <label className="text-[8.5px] text-slate-200 font-bold truncate">最小坡度 (%)</label>
                                            <input
                                                type="number"
                                                min={b.minSlopePct.min}
                                                max={b.minSlopePct.max}
                                                step={b.minSlopePct.step}
                                                value={Number.isNaN(config.antMinSlopePct) ? '' : (config.antMinSlopePct ?? b.minSlopePct.defaultValue)}
                                                onChange={(e) => {
                                                    e.stopPropagation();
                                                    const raw = e.target.value;
                                                    if (raw === '') { setConfig(p => ({ ...p, antMinSlopePct: Number.NaN })); return; }
                                                    const v = parseFloat(raw);
                                                    if (Number.isFinite(v)) setConfig(p => ({ ...p, antMinSlopePct: v }));
                                                }}
                                                onBlur={(e) => {
                                                    const v = clampVal(e.target.value, b.minSlopePct.min, b.minSlopePct.max, false, b.minSlopePct.defaultValue);
                                                    setConfig(p => ({ ...p, antMinSlopePct: +v.toFixed(1) }));
                                                }}
                                                className="w-full mt-0.5 bg-slate-950 border border-amber-500/40 rounded text-center text-[10px] font-bold text-amber-300 outline-none py-0.5 font-mono"
                                            />
                                            <div className="text-[7px] text-slate-400 mt-0.5 leading-tight">15m {b.minSlopePct.min}~{b.minSlopePct.max}% · 最佳 {b.minSlopePct.defaultValue}%</div>
                                        </div>

                                        <div className="bg-slate-900/80 border border-amber-500/25 rounded p-1.5 flex flex-col justify-between">
                                            <label className="text-[8.5px] text-slate-200 font-bold truncate">最大坡度 (%)</label>
                                            <input
                                                type="number"
                                                min={b.maxSlopePct.min}
                                                max={b.maxSlopePct.max}
                                                step={b.maxSlopePct.step}
                                                value={Number.isNaN(config.antMaxSlopePct) ? '' : (config.antMaxSlopePct ?? b.maxSlopePct.defaultValue)}
                                                onChange={(e) => {
                                                    e.stopPropagation();
                                                    const raw = e.target.value;
                                                    if (raw === '') { setConfig(p => ({ ...p, antMaxSlopePct: Number.NaN })); return; }
                                                    const v = parseFloat(raw);
                                                    if (Number.isFinite(v)) setConfig(p => ({ ...p, antMaxSlopePct: v }));
                                                }}
                                                onBlur={(e) => {
                                                    const v = clampVal(e.target.value, b.maxSlopePct.min, b.maxSlopePct.max, false, b.maxSlopePct.defaultValue);
                                                    setConfig(p => ({ ...p, antMaxSlopePct: +v.toFixed(1) }));
                                                }}
                                                className="w-full mt-0.5 bg-slate-950 border border-amber-500/40 rounded text-center text-[10px] font-bold text-amber-300 outline-none py-0.5 font-mono"
                                            />
                                            <div className="text-[7px] text-slate-400 mt-0.5 leading-tight">15m {b.maxSlopePct.min}~{b.maxSlopePct.max}% · 最佳 {b.maxSlopePct.defaultValue}%</div>
                                        </div>

                                        <div className="bg-slate-900/80 border border-amber-500/25 rounded p-1.5 flex flex-col justify-between">
                                            <label className="text-[8.5px] text-slate-200 font-bold truncate">均分钟额 ≥ (U)</label>
                                            <input
                                                type="number"
                                                min={b.minAvgTurnoverPerMinU.min}
                                                max={b.minAvgTurnoverPerMinU.max}
                                                step={b.minAvgTurnoverPerMinU.step}
                                                value={Number.isNaN(config.antMinAvgTurnoverPerMinU) ? '' : (config.antMinAvgTurnoverPerMinU ?? b.minAvgTurnoverPerMinU.defaultValue)}
                                                onChange={(e) => {
                                                    e.stopPropagation();
                                                    const raw = e.target.value;
                                                    if (raw === '') { setConfig(p => ({ ...p, antMinAvgTurnoverPerMinU: Number.NaN })); return; }
                                                    const v = parseInt(raw, 10);
                                                    if (Number.isFinite(v)) setConfig(p => ({ ...p, antMinAvgTurnoverPerMinU: v }));
                                                }}
                                                onBlur={(e) => {
                                                    const v = clampVal(e.target.value, b.minAvgTurnoverPerMinU.min, b.minAvgTurnoverPerMinU.max, true, b.minAvgTurnoverPerMinU.defaultValue);
                                                    setConfig(p => ({ ...p, antMinAvgTurnoverPerMinU: v }));
                                                }}
                                                className="w-full mt-0.5 bg-slate-950 border border-amber-500/40 rounded text-center text-[10px] font-bold text-amber-300 outline-none py-0.5 font-mono"
                                            />
                                            <div className="text-[7px] text-slate-400 mt-0.5 leading-tight">范围 {b.minAvgTurnoverPerMinU.min}~5万 · 最佳 {b.minAvgTurnoverPerMinU.defaultValue}</div>
                                        </div>
                                    </div>
                                </div>
                            );
                        })()}

                        {/* 子开关面板: 仅限首次穿越 & 发散回溯穿越 */}
                        <div className="grid grid-cols-2 gap-1.5">
                            {/* 【均线穿越】子开关：模式切换、等待窗口、仅限首次穿越 & 穿越回溯K线根数 */}
                            <div className={`p-1.5 rounded border transition-all ${config.requireMaCross ? 'bg-purple-950/30 border-purple-800/40' : 'bg-slate-800/30 border-slate-800 opacity-60'}`}>
                                <div className="flex items-center justify-between">
                                    <span className="text-[9px] text-purple-300 font-bold whitespace-nowrap flex items-center gap-1">
                                        <span>🎯 仅限首次穿越</span>
                                    </span>
                                    <div 
                                        onClick={() => {
                                            if (!config.requireMaCross) return;
                                            setConfig(p => ({...p, requireFirstMaCrossOnly: !p.requireFirstMaCrossOnly}));
                                        }} 
                                        className={`w-6 h-3 rounded-full p-0.5 transition-colors shrink-0 ${config.requireMaCross ? 'cursor-pointer' : 'cursor-not-allowed'} ${(config.requireFirstMaCrossOnly && config.requireMaCross) ? 'bg-purple-600' : 'bg-slate-700'}`}
                                        title="开启后过滤震荡市重复交叉，仅抓EMA10初次穿越均线的第一波"
                                    >
                                        <div className={`w-2 h-2 bg-white rounded-full shadow transition-transform ${(config.requireFirstMaCrossOnly && config.requireMaCross) ? 'translate-x-3' : ''}`} />
                                    </div>
                                </div>

                                {/* 均线穿越独立双开关: EMA10 穿 EMA30 与 单K穿 10/20/30/40（支持同时开启） */}
                                <div className="mt-1 pt-1 border-t border-purple-800/30 grid grid-cols-2 gap-1">
                                    {(() => {
                                        const e10x30On = resolveEma10x30Enabled(config);
                                        const singleKOn = resolveSingleK4EmaEnabled(config);
                                        return (
                                            <>
                                                <button
                                                    type="button"
                                                    onClick={() => setConfig(p => {
                                                        const next10x30 = !resolveEma10x30Enabled(p);
                                                        const curSingleK = resolveSingleK4EmaEnabled(p);
                                                        return {
                                                            ...p,
                                                            enableEma10CrossEma30: next10x30,
                                                            enableSingleKCross4Ema: curSingleK,
                                                            maCrossMode: !next10x30 && curSingleK ? 'ema10_cross_20_30_40' : 'ema10_cross_ema30',
                                                        };
                                                    })}
                                                    className={`px-1 py-0.5 rounded text-[8px] font-bold border transition-all cursor-pointer flex items-center justify-center gap-1 truncate ${
                                                        e10x30On
                                                            ? 'bg-purple-600/45 text-purple-100 border-purple-400/80 shadow-sm'
                                                            : 'bg-slate-900/70 text-slate-400 border-slate-700/60 hover:text-slate-200'
                                                    }`}
                                                    title="独立开关（可与“单K穿 10/20/30/40”同时开启）：EMA10 穿越 EMA30 发现（记录穿越K线收盘价），未立即达9宫格或顺势确认条件时进入折叠等待区观察，达标后标为信号K线推入列表3/4"
                                                >
                                                    <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${e10x30On ? 'bg-emerald-400' : 'bg-slate-600'}`} />
                                                    <span className="truncate">EMA10 穿 EMA30</span>
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={() => setConfig(p => {
                                                        const cur10x30 = resolveEma10x30Enabled(p);
                                                        const nextSingleK = !resolveSingleK4EmaEnabled(p);
                                                        return {
                                                            ...p,
                                                            enableEma10CrossEma30: cur10x30,
                                                            enableSingleKCross4Ema: nextSingleK,
                                                            maCrossMode: !cur10x30 && nextSingleK ? 'ema10_cross_20_30_40' : 'ema10_cross_ema30',
                                                        };
                                                    })}
                                                    className={`px-1 py-0.5 rounded text-[8px] font-bold border transition-all cursor-pointer flex items-center justify-center gap-1 truncate ${
                                                        singleKOn
                                                            ? 'bg-purple-600/45 text-purple-100 border-purple-400/80 shadow-sm'
                                                            : 'bg-slate-900/70 text-slate-400 border-slate-700/60 hover:text-slate-200'
                                                    }`}
                                                    title="独立开关（可与“EMA10 穿 EMA30”同时开启）：严格判定同一根已收盘K线同时穿越EMA10/20/30/40，未立即达9宫格时进入折叠等待区观察，达标后标为信号K线推入列表3/4"
                                                >
                                                    <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${singleKOn ? 'bg-emerald-400' : 'bg-slate-600'}`} />
                                                    <span className="truncate">单K穿 10/20/30/40</span>
                                                </button>
                                            </>
                                        );
                                    })()}
                                </div>

                                {config.requireMaCross && (
                                    <div className="mt-1 pt-1 border-t border-purple-800/30 animate-in fade-in slide-in-from-top-1 space-y-1">
                                        <div className="flex items-center justify-between">
                                            <span className="text-[8px] text-purple-200/90 font-bold whitespace-nowrap">等待窗口</span>
                                            <div className="flex items-center gap-1">
                                                <input 
                                                    type="number" 
                                                    min={1}
                                                    max={8}
                                                    value={Number.isNaN(config.crossHoldBars) ? '' : (config.crossHoldBars ?? 4)} 
                                                    onChange={(e) => { 
                                                        e.stopPropagation(); 
                                                        const raw = parseInt(e.target.value, 10);
                                                        const val = Number.isFinite(raw) ? Math.min(8, Math.max(1, raw)) : 4;
                                                        setConfig(p => ({...p, crossHoldBars: val})); 
                                                    }} 
                                                    className="w-10 bg-slate-900/90 text-center text-[10px] font-bold text-purple-300 outline-none px-1 py-0.5 rounded border border-purple-500/40 focus:border-purple-400 font-mono [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none" 
                                                />
                                                <span className="text-[8px] text-slate-400 font-bold whitespace-nowrap">根K线</span>
                                            </div>
                                        </div>
                                        <div className="text-[7px] text-purple-300/75 leading-tight">
                                            参考 1~6根 · 最佳 4根，未立即达9宫格时入下方等待区，达标后标为信号K线进列表3/4
                                        </div>

                                        {/* 顺势确认双开关（默认开启） */}
                                        <div className="pt-1 border-t border-purple-800/30 space-y-1">
                                            <div className="flex items-center justify-between gap-1">
                                                <span
                                                    className="text-[8px] text-purple-200/95 font-bold truncate"
                                                    title="开启后：做多需阳线收盘(close > open)，做空需阴线收盘(close < open)；未满足则留折叠等待区观察"
                                                >
                                                    顺势阴阳 (多阳/空阴)
                                                </span>
                                                <div
                                                    onClick={() => setConfig(p => ({ ...p, requireFollowThroughCandleDirection: !(p.requireFollowThroughCandleDirection ?? true) }))}
                                                    className={`w-6 h-3 rounded-full p-0.5 transition-colors shrink-0 cursor-pointer ${(config.requireFollowThroughCandleDirection ?? true) ? 'bg-purple-600' : 'bg-slate-700'}`}
                                                    title="开启后：做多对应/后续信号K线须为阳线(C>O)，做空须为阴线(C<O)"
                                                >
                                                    <div className={`w-2 h-2 bg-white rounded-full shadow transition-transform ${(config.requireFollowThroughCandleDirection ?? true) ? 'translate-x-3' : ''}`} />
                                                </div>
                                            </div>
                                            <div className="flex items-center justify-between gap-1">
                                                <span
                                                    className="text-[8px] text-purple-200/95 font-bold truncate"
                                                    title="开启后：等待区后续K线晋升为正式信号K线时，做多须收高于穿越K线收盘价(crossBarClose)，做空须收低于穿越K线收盘价"
                                                >
                                                    顺向越过穿越收盘
                                                </span>
                                                <div
                                                    onClick={() => setConfig(p => ({ ...p, requireSignalBeyondCrossClose: !(p.requireSignalBeyondCrossClose ?? true) }))}
                                                    className={`w-6 h-3 rounded-full p-0.5 transition-colors shrink-0 cursor-pointer ${(config.requireSignalBeyondCrossClose ?? true) ? 'bg-purple-600' : 'bg-slate-700'}`}
                                                    title="开启后：等待区内后续信号K线晋升时，做多须 close > crossBarClose，做空须 close < crossBarClose"
                                                >
                                                    <div className={`w-2 h-2 bg-white rounded-full shadow transition-transform ${(config.requireSignalBeyondCrossClose ?? true) ? 'translate-x-3' : ''}`} />
                                                </div>
                                            </div>
                                        </div>
                                    </div>
                                )}
                            </div>

                            {/* 【均线发散】子开关：发散回溯穿越 */}
                            <div className={`p-1.5 rounded border transition-all ${config.requireAlignment ? 'bg-cyan-950/30 border-cyan-800/40' : 'bg-slate-800/30 border-slate-800 opacity-60'}`}>
                                <div className="flex items-center justify-between">
                                    <span className="text-[9px] text-cyan-300 font-bold whitespace-nowrap flex items-center gap-1">
                                        <span>🔍 发散回溯穿越</span>
                                    </span>
                                    <div 
                                        onClick={() => {
                                            if (!config.requireAlignment) return;
                                            setConfig(p => ({...p, enableDivergenceCrossCheck: !p.enableDivergenceCrossCheck}));
                                        }} 
                                        className={`w-6 h-3 rounded-full p-0.5 transition-colors shrink-0 ${config.requireAlignment ? 'cursor-pointer' : 'cursor-not-allowed'} ${((config.enableDivergenceCrossCheck ?? true) && config.requireAlignment) ? 'bg-cyan-600' : 'bg-slate-700'}`}
                                        title="开启后发散前置需在过去N根K线内EMA10穿越过EMA20/30/40"
                                    >
                                        <div className={`w-2 h-2 bg-white rounded-full shadow transition-transform ${((config.enableDivergenceCrossCheck ?? true) && config.requireAlignment) ? 'translate-x-3' : ''}`} />
                                    </div>
                                </div>
                                {((config.enableDivergenceCrossCheck ?? true) && config.requireAlignment) && (
                                    <div className="flex items-center justify-between mt-1 pt-1 border-t border-cyan-800/30 animate-in fade-in slide-in-from-top-1">
                                        <span className="text-[8px] text-cyan-200/80 font-bold whitespace-nowrap">回溯K线根数</span>
                                        <div className="flex items-center gap-1">
                                            <input 
                                                type="number" 
                                                min={1}
                                                max={100}
                                                value={Number.isNaN(config.divergenceLookbackBars ?? config.divergenceCrossLookback) ? '' : (config.divergenceLookbackBars ?? config.divergenceCrossLookback ?? 20)} 
                                                onChange={(e) => { 
                                                    e.stopPropagation(); 
                                                    const val = parseInt(e.target.value) || 1;
                                                    setConfig(p => ({...p, divergenceLookbackBars: val, divergenceCrossLookback: val})); 
                                                }} 
                                                className="w-12 bg-slate-900/90 text-center text-[10px] font-bold text-cyan-300 outline-none px-1 py-0.5 rounded border border-cyan-500/40 focus:border-cyan-400 font-mono [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none" 
                                            />
                                            <span className="text-[8px] text-slate-400 font-bold whitespace-nowrap">根</span>
                                        </div>
                                    </div>
                                )}
                            </div>
                        </div>

                        {/* AND / OR / WAIT Logic Selector */}
                        <div className="flex flex-col gap-1.5 bg-slate-800/50 p-2 rounded border border-slate-700/50">
                            <div className="flex items-center justify-between">
                                <span className="text-[10px] text-slate-300 font-bold">条件组合关系 (Logic)</span>
                                <div className="flex bg-slate-900 rounded p-0.5 border border-slate-700 items-center">
                                    <button 
                                        onClick={() => setConfig(p => ({...p, crossingDivergenceLogic: 'AND'}))}
                                        className={`px-2 py-0.5 text-[9px] font-bold rounded transition-all ${(config.crossingDivergenceLogic || 'AND') === 'AND' ? 'bg-emerald-600 text-white shadow-sm' : 'text-slate-400 hover:text-slate-200'}`}
                                    >
                                        且 (AND)
                                    </button>
                                    <button 
                                        onClick={() => setConfig(p => ({...p, crossingDivergenceLogic: 'OR'}))}
                                        className={`px-2 py-0.5 text-[9px] font-bold rounded transition-all ${(config.crossingDivergenceLogic || 'AND') === 'OR' ? 'bg-amber-600 text-white shadow-sm' : 'text-slate-400 hover:text-slate-200'}`}
                                    >
                                        或 (OR)
                                    </button>
                                    <button 
                                        onClick={() => setConfig(p => ({...p, crossingDivergenceLogic: 'WAIT'}))}
                                        className={`px-2 py-0.5 text-[9px] font-bold rounded transition-all ${(config.crossingDivergenceLogic || 'AND') === 'WAIT' ? 'bg-indigo-600 text-white shadow-sm' : 'text-slate-400 hover:text-slate-200'}`}
                                    >
                                        等待 (WAIT)
                                    </button>
                                </div>
                            </div>
                            {/* 等待模式下展开：等待发散根数配置 */}
                            {config.crossingDivergenceLogic === 'WAIT' && (
                                <div className="flex items-center justify-between bg-slate-900/80 px-2 py-1 rounded border border-indigo-500/30 animate-in fade-in slide-in-from-top-1">
                                    <span className="text-[9px] text-indigo-300 font-bold whitespace-nowrap">⏳ 穿越后等待发散K线</span>
                                    <div className="flex items-center gap-1">
                                        <input 
                                            type="number" 
                                            min={1}
                                            max={100}
                                            value={Number.isNaN(config.waitDivergenceBars) ? '' : (config.waitDivergenceBars ?? 5)} 
                                            onChange={(e) => { e.stopPropagation(); setConfig(p => ({...p, waitDivergenceBars: parseInt(e.target.value) || 1})); }} 
                                            className="w-12 bg-slate-900/90 text-center text-[10px] font-bold text-indigo-300 outline-none px-1 py-0.5 rounded border border-indigo-500/50 focus:border-indigo-400 font-mono [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none" 
                                        />
                                        <span className="text-[9px] text-slate-400 font-bold whitespace-nowrap">根</span>
                                    </div>
                                </div>
                            )}
                        </div>
                    </div>

                    {/* Timeframe Grid */}
                    <TimeframeSelector 
                        timeframes={config.timeframes}
                        countdowns={countdowns}
                        tfCounts={tfCounts}
                        activeFilterTf={activeFilterTf}
                        isLocked={isLocked}
                        onTfInteraction={onTfInteraction}
                        activeScanTfs={activeScanTfs}
                        scanningSymbols={scanningSymbols}
                        pollingStatus={pollingStatus}
                        totalScanCount={totalScanCount}
                        diagnostics={diagnostics}
                        list2Items={list2Items}
                        setChartData={setChartData}
                        config={config}
                    />

                    {/* 🔍 放大图与周期数据透视看板按钮 (位于周期列表下方) */}
                    <div className="pt-0.5">
                        <button
                            onClick={() => setShowDiagnosticsModal(true)}
                            className="w-full flex items-center justify-between px-2.5 py-1.5 bg-gradient-to-r from-blue-950/90 via-indigo-950/80 to-slate-900 border border-blue-500/40 hover:border-blue-400 text-blue-200 rounded-md transition-all shadow-sm group hover:shadow-[0_0_12px_rgba(59,130,246,0.25)] text-[10px] font-bold"
                            title="打开每个周期的K线获取情况、EMA具体数值与未入榜原因诊断透视看板"
                        >
                            <div className="flex items-center gap-1.5">
                                <Maximize2 size={12} className="text-blue-400 group-hover:scale-110 transition-transform" />
                                <span>🔍 打开各周期获取与实际数据看板 (放大图)</span>
                            </div>
                            <div className="flex items-center gap-1 text-[9px] text-blue-300 font-mono">
                                <span>点击透视</span>
                                <span className="text-xs">»</span>
                            </div>
                        </button>
                    </div>

                    <ConfigSection config={config} setConfig={setConfig} scanConfig={scanConfig} />
                </div>
            )}

            {/* Timeframe Diagnostics Modal */}
            <TimeframeDiagnosticsModal 
                isOpen={showDiagnosticsModal}
                onClose={() => setShowDiagnosticsModal(false)}
                diagnostics={diagnostics}
                activeTimeframes={config.timeframes}
                countdowns={countdowns}
                scanningSymbols={scanningSymbols}
                onSelectSymbol={handleSelectSymbol}
            />
        </div>
    );
};
