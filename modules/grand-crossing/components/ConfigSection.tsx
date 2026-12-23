
import React from 'react';
import { History, GitMerge, Droplet, Filter, TrendingUp, Zap } from 'lucide-react';
import {
    Ema20FilterMode,
    List2Config,
    MarketRegimeMode,
    ScanConfig,
} from '../../../components/Scanner/scannerTypes';
import { SmartNumberInput } from '../../../components/Scanner/ScannerUIHelpers';
import {
    applyStrictRegimePreset,
    EMA20_FILTER_MODE_LABELS,
    formatTurnoverCompact,
    getEffectiveAmplitudeRange,
    getEffectiveMinTurnoverU,
    normalizeStrictRulesConfig,
    resolveEffectiveRegimeMode,
    STRICT_RULES_REGIME_LABELS,
    STRICT_RULES_REGIME_PRESETS,
} from '../../../services/rules/list2_strict_rules';
import {
    DEFAULT_PATTERN_GRID_WAIT_BARS,
    MAX_PATTERN_GRID_WAIT_BARS,
    MIN_PATTERN_GRID_WAIT_BARS,
    sanitizePatternGridWaitBars,
} from '../../../services/rules/patternGridWaitWindow';

interface Props {
    config: List2Config;
    setConfig: React.Dispatch<React.SetStateAction<List2Config>>;
    scanConfig?: ScanConfig;
}

const REGIME_MODES: MarketRegimeMode[] = [
    'auto',
    'bottom_reversal',
    'top_short',
    'range_breakout',
    'intraday_trend',
];

const formatTurnoverHint = (val: number): string => {
    if (val >= 10000) {
        const wan = val / 10000;
        return `${Number.isInteger(wan) ? wan : wan.toFixed(1)}万U`;
    }
    return `${val}U`;
};

export const ConfigSection: React.FC<Props> = ({ config, setConfig, scanConfig }) => {
    const strictCfg = normalizeStrictRulesConfig(config, scanConfig);
    const effectiveRegime = resolveEffectiveRegimeMode(config, scanConfig);
    const preset = STRICT_RULES_REGIME_PRESETS[effectiveRegime];

    const handleSelectRegime = (mode: MarketRegimeMode) => {
        setConfig(prev => applyStrictRegimePreset(prev, mode, scanConfig));
    };

    const updateStrictField = (patch: Partial<List2Config>) => {
        setConfig(prev => {
            const next = { ...prev, ...patch };
            return {
                ...next,
                strictRules: normalizeStrictRulesConfig(next, scanConfig),
            };
        });
    };

    const [waitBarsInput, setWaitBarsInput] = React.useState<string>(() =>
        String(sanitizePatternGridWaitBars(config.patternGridWaitBars, DEFAULT_PATTERN_GRID_WAIT_BARS))
    );

    React.useEffect(() => {
        if (config.patternGridWaitBars !== undefined && !Number.isNaN(config.patternGridWaitBars)) {
            setWaitBarsInput(String(sanitizePatternGridWaitBars(config.patternGridWaitBars, DEFAULT_PATTERN_GRID_WAIT_BARS)));
        }
    }, [config.patternGridWaitBars]);

    const displayNum = (raw: number | undefined, fallback: number): number | '' => {
        return raw !== undefined && Number.isNaN(raw) ? '' : fallback;
    };

    const parseNumInput = (val: string): number => {
        if (val.trim() === '' || val === '-' || val === '+') return Number.NaN;
        const parsed = parseFloat(val);
        return Number.isFinite(parsed) ? parsed : Number.NaN;
    };

    return (
        <div className="space-y-3">
            {/* ROW 1: Signal Retention & Lookback */}
            <div className="bg-slate-800/50 p-2 rounded border border-slate-700/50 space-y-2">
                <div className="flex items-center gap-1.5 text-[10px] text-emerald-400 font-bold">
                    <History size={11} className="text-emerald-500"/> 信号存续
                </div>
                <div className="grid grid-cols-2 gap-2">
                    <div className="flex items-center justify-between bg-slate-900/50 rounded px-2 py-1 border border-slate-800/50">
                        <span className="text-[9px] text-slate-500 font-bold whitespace-nowrap">访问过去</span>
                        <div className="flex items-center gap-1">
                            <input 
                                type="number" 
                                value={Number.isNaN(config.lookbackBars) ? '' : (config.lookbackBars ?? 5)} 
                                onChange={(e) => { e.stopPropagation(); setConfig(p => ({...p, lookbackBars: parseInt(e.target.value) || 0})); }} 
                                className="w-10 bg-transparent text-center text-[10px] font-bold text-cyan-400 outline-none p-0 border-b border-cyan-500/30 focus:border-cyan-500 [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none" 
                            />
                            <span className="text-[9px] text-slate-500 font-bold">根</span>
                        </div>
                    </div>
                    <div className="flex items-center justify-between bg-slate-900/50 rounded px-2 py-1 border border-slate-800/50">
                        <span className="text-[9px] text-slate-500 font-bold whitespace-nowrap">寿命根数</span>
                        <div className="flex items-center gap-1">
                            <input 
                                type="number" 
                                value={Number.isNaN(config.newModeRetention) ? '' : (config.newModeRetention ?? 9)} 
                                onChange={(e) => { e.stopPropagation(); setConfig(p => ({...p, newModeRetention: parseInt(e.target.value) || 0})); }} 
                                className="w-10 bg-transparent text-center text-[10px] font-bold text-orange-400 outline-none p-0 border-b border-orange-500/30 focus:border-orange-500 [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none" 
                            />
                            <span className="text-[9px] text-slate-500 font-bold">根</span>
                        </div>
                    </div>
                </div>
            </div>

            {/* ROW 1.5: 信号K线振幅偏离限制 (Price Deviation Filter from Signal Candle) */}
            <div className="bg-slate-800/50 p-2 rounded border border-slate-700/50 flex items-center justify-between">
                <div className="flex items-center gap-1.5">
                    <div className="flex items-center gap-1 text-[10px] text-amber-400 font-bold whitespace-nowrap">
                        <TrendingUp size={10} className="text-amber-500 shrink-0" /> 振幅偏离限制
                    </div>
                    {(config.enableSignalDeviationFilter ?? false) && (
                        <div className="flex items-center gap-1 animate-in fade-in slide-in-from-left-2 ml-1">
                            <span className="text-[9px] text-slate-500 font-bold whitespace-nowrap">阈值</span>
                            <div className="flex items-center gap-1 bg-slate-900/80 px-2 py-0.5 rounded border border-slate-700/60">
                                <input 
                                    type="number" 
                                    min={0}
                                    max={1000}
                                    value={Number.isNaN(config.maxSignalDeviationPercent) ? '' : (config.maxSignalDeviationPercent ?? 50)} 
                                    onChange={(e) => { e.stopPropagation(); setConfig(p => ({...p, maxSignalDeviationPercent: parseInt(e.target.value) || 0})); }} 
                                    className="w-10 bg-transparent text-right text-[11px] font-bold text-amber-300 outline-none p-0 border-b border-amber-500/40 focus:border-amber-400" 
                                />
                                <span className="text-[9px] text-slate-400 font-bold whitespace-nowrap">%</span>
                            </div>
                        </div>
                    )}
                </div>
                <div 
                    onClick={() => setConfig(p => ({...p, enableSignalDeviationFilter: !p.enableSignalDeviationFilter}))} 
                    className={`w-7 h-3.5 rounded-full p-0.5 cursor-pointer transition-colors shrink-0 ml-2 ${config.enableSignalDeviationFilter ? 'bg-amber-600' : 'bg-slate-700'}`}
                >
                    <div className={`w-2.5 h-2.5 bg-white rounded-full shadow transition-transform ${config.enableSignalDeviationFilter ? 'translate-x-3.5' : ''}`} />
                </div>
            </div>

            {/* ROW 1.6: ⚡ EMA10穿EMA30前置折叠等待区 (Pre-Wait Standby Buffer) */}
            <div className="bg-slate-800/50 p-2 rounded border border-cyan-500/40 flex items-center justify-between shadow-[0_0_8px_rgba(6,182,212,0.1)]">
                <div className="flex items-center gap-1.5 flex-1 min-w-0">
                    <div className="flex items-center gap-1 text-[10px] text-cyan-300 font-bold whitespace-nowrap">
                        <Zap size={11} className="text-cyan-400 shrink-0" /> 10穿30折叠等待区
                    </div>
                    {(config.enableEma30PreWait ?? true) && (
                        <div className="flex items-center gap-1 animate-in fade-in slide-in-from-left-2 ml-1">
                            <span className="text-[9px] text-slate-400 font-bold whitespace-nowrap">有效寿命</span>
                            <div className="flex items-center gap-1 bg-slate-900/90 px-1.5 py-0.5 rounded border border-cyan-500/40">
                                <input 
                                    type="number" 
                                    min={1}
                                    max={50}
                                    value={Number.isNaN(config.ema30PreWaitBars) ? '' : (config.ema30PreWaitBars ?? 5)} 
                                    onChange={(e) => { e.stopPropagation(); setConfig(p => ({...p, ema30PreWaitBars: Math.max(1, parseInt(e.target.value) || 1)})); }} 
                                    className="w-8 bg-transparent text-center text-[10px] font-bold text-cyan-300 outline-none p-0 border-b border-cyan-500/40 focus:border-cyan-400" 
                                    title="进入折叠区后，最多等待多少根K线完成EMA40穿越"
                                />
                                <span className="text-[9px] text-cyan-400 font-bold whitespace-nowrap">根K线</span>
                            </div>
                        </div>
                    )}
                </div>
                <div 
                    onClick={() => setConfig(p => ({...p, enableEma30PreWait: p.enableEma30PreWait !== undefined ? !p.enableEma30PreWait : false}))} 
                    className={`w-7 h-3.5 rounded-full p-0.5 cursor-pointer transition-colors shrink-0 ml-2 ${(config.enableEma30PreWait ?? true) ? 'bg-cyan-600' : 'bg-slate-700'}`}
                    title={(config.enableEma30PreWait ?? true) ? "已开启：EMA10穿越EMA30时进入折叠等待区并启动毫秒级高频定向盯盘" : "已关闭：直接按传统模式全量大轮询"}
                >
                    <div className={`w-2.5 h-2.5 bg-white rounded-full shadow transition-transform ${(config.enableEma30PreWait ?? true) ? 'translate-x-3.5' : ''}`} />
                </div>
            </div>

            {/* ROW 2: EMA80 Trend */}
            <div className="flex items-center justify-between bg-slate-800/50 p-2 rounded border border-slate-700/50">
                <div className="flex items-center gap-1.5 text-[10px] text-blue-400 font-bold"><GitMerge size={11} className="text-blue-500" /> EMA80 趋势过滤 (主线趋势保护)</div>
                <div onClick={() => setConfig(p => ({...p, checkEma80Conflict: !p.checkEma80Conflict}))} className={`w-7 h-3.5 rounded-full p-0.5 cursor-pointer transition-colors ${config.checkEma80Conflict ? 'bg-blue-600' : 'bg-slate-700'}`}><div className={`w-2.5 h-2.5 bg-white rounded-full shadow transition-transform ${config.checkEma80Conflict ? 'translate-x-3.5' : ''}`} /></div>
            </div>

            {/* ZOMBIE FILTER UI */}
            <div className="bg-slate-800/50 p-2 rounded border border-slate-700/50 flex items-center justify-between">
                <div className="flex items-center gap-2">
                    <div className="flex items-center gap-1 text-[10px] text-orange-400 font-bold"><Droplet size={11} /> 僵尸过滤</div>
                    <div onClick={() => setConfig(p => ({...p, enableFlatFilter: !p.enableFlatFilter}))} className={`w-6 h-3 rounded-full p-0.5 cursor-pointer transition-colors ${config.enableFlatFilter ? 'bg-orange-600' : 'bg-slate-700'}`}>
                        <div className={`w-2 h-2 bg-white rounded-full shadow transition-transform ${config.enableFlatFilter ? 'translate-x-3' : ''}`} />
                    </div>
                </div>
                {config.enableFlatFilter && (
                    <div className="flex items-center gap-1.5 animate-in fade-in slide-in-from-right-2">
                        <span className="text-[9px] text-slate-500 font-bold">回</span>
                        <SmartNumberInput value={config.flatLookback} onChange={val => setConfig(p => ({...p, flatLookback: val}))} className="w-10 bg-slate-900 border border-slate-700 rounded text-center text-[10px] text-white outline-none font-mono py-0.5" />
                        <span className="text-[9px] text-slate-500 font-bold">阈</span>
                        <SmartNumberInput value={config.flatThreshold} onChange={val => setConfig(p => ({...p, flatThreshold: val}))} className="w-10 bg-slate-900 border border-slate-700 rounded text-center text-[10px] text-orange-400 outline-none font-mono font-bold py-0.5" />
                    </div>
                )}
            </div>

            {/* STRICT RULES */}
            <div className={`bg-slate-900/60 p-2 rounded border border-amber-500/20 transition-opacity ${config.strictFiltering ? 'opacity-100' : 'opacity-60'}`}>
                {/* Header row: Title & Switch */}
                <div className="flex items-center justify-between mb-1.5">
                    <div className="text-[10px] text-amber-400 flex gap-1 items-center font-bold">
                        <Filter size={11}/> 严格过滤条件 (STRICT RULES)
                    </div>
                    <div className="flex items-center gap-1.5" title="开启后严格执行4大行情场景9项风控过滤；关闭后立即恢复原样不拦截信号">
                        <span className="text-[9px] text-slate-400 font-bold uppercase tracking-wider">严格过滤开关</span>
                        <div
                            onClick={() => updateStrictField({ strictFiltering: !config.strictFiltering })}
                            className={`w-8 h-4 rounded-full p-0.5 cursor-pointer transition-colors ${config.strictFiltering ? 'bg-emerald-600' : 'bg-slate-700'}`}
                        >
                            <div className={`w-3 h-3 bg-white rounded-full shadow transition-transform ${config.strictFiltering ? 'translate-x-4' : ''}`} />
                        </div>
                    </div>
                </div>

                {/* Top Regime Linkage Bar */}
                <div className="mb-2 bg-slate-950/70 border border-slate-800/80 rounded p-1.5 space-y-1">
                    <div className="flex flex-wrap items-center gap-1">
                        {REGIME_MODES.map((mode) => {
                            const isActive = strictCfg.regimeMode === mode;
                            const isAutoLinked = strictCfg.regimeMode === 'auto' && mode === effectiveRegime;
                            return (
                                <button
                                    key={mode}
                                    type="button"
                                    onClick={() => handleSelectRegime(mode)}
                                    className={`px-1.5 py-0.5 rounded text-[10px] font-bold transition-all cursor-pointer border ${
                                        isActive
                                            ? mode === 'auto'
                                                ? 'bg-cyan-600/30 text-cyan-200 border-cyan-400/70 shadow-[0_0_8px_rgba(6,182,212,0.25)]'
                                                : 'bg-amber-500/25 text-amber-200 border-amber-400/70 shadow-[0_0_8px_rgba(245,158,11,0.2)]'
                                            : isAutoLinked
                                                ? 'bg-slate-800/90 text-cyan-300 border-cyan-500/40'
                                                : 'bg-slate-900 text-slate-400 border-slate-700/70 hover:text-slate-200 hover:border-slate-600'
                                    }`}
                                >
                                    {STRICT_RULES_REGIME_LABELS[mode]}
                                </button>
                            );
                        })}
                    </div>
                    {strictCfg.regimeMode === 'auto' && (
                        <div className="text-[11px] text-slate-400 flex items-center justify-between px-0.5">
                            <span>已联动列表1场景识别：<strong className="text-cyan-300">{STRICT_RULES_REGIME_LABELS[effectiveRegime]}</strong></span>
                            <span className="text-slate-500">可点击任意预设或手动微调</span>
                        </div>
                    )}
                </div>

                {/* 形态后 9 宫格等待 K 线限制（置于 9 宫格上方） */}
                <div
                    className="mb-2 bg-slate-950/80 border border-cyan-500/35 rounded px-2 py-1.5 flex items-center justify-between gap-2"
                    title="针对「K线穿越」「均线穿越」「均线发散」：从形态K线之后第1根起算，在设定根数内满足9宫格才标为信号K线进列表2，超时则不留"
                >
                    <div className="flex flex-col min-w-0">
                        <span className="text-[10px] text-cyan-300 font-bold truncate">
                            ⏳ 形态后 9 宫格等待上限
                        </span>
                        <span className="text-[9px] text-slate-400 truncate">
                            形态后第1根起算 · 适用K线/均线穿越、均线发散 · 超时不留列表2
                        </span>
                    </div>
                    <div className="flex items-center gap-1 bg-slate-900 px-1.5 py-0.5 rounded border border-cyan-500/45 shrink-0">
                        <span className="text-[9px] text-slate-400 font-bold">最多</span>
                        <input
                            type="number"
                            min={MIN_PATTERN_GRID_WAIT_BARS}
                            max={MAX_PATTERN_GRID_WAIT_BARS}
                            step={1}
                            value={waitBarsInput}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) => {
                                e.stopPropagation();
                                const raw = e.target.value;
                                setWaitBarsInput(raw);
                                if (raw.trim() === '') return;
                                const parsed = parseInt(raw, 10);
                                if (Number.isFinite(parsed) && parsed >= MIN_PATTERN_GRID_WAIT_BARS) {
                                    const clamped = sanitizePatternGridWaitBars(parsed, DEFAULT_PATTERN_GRID_WAIT_BARS);
                                    setConfig(p => ({ ...p, patternGridWaitBars: clamped }));
                                }
                            }}
                            onBlur={() => {
                                const sanitized = sanitizePatternGridWaitBars(waitBarsInput, DEFAULT_PATTERN_GRID_WAIT_BARS);
                                setWaitBarsInput(String(sanitized));
                                setConfig(p => ({ ...p, patternGridWaitBars: sanitized }));
                            }}
                            className="w-10 bg-slate-800 border border-cyan-500/40 rounded text-center text-[11px] font-bold text-cyan-200 outline-none py-0.5 font-mono [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                        />
                        <span className="text-[9px] text-cyan-400 font-bold whitespace-nowrap">根K线</span>
                    </div>
                </div>

                {/* 3×3 Grid Parameter Cards */}
                <div className="space-y-1.5">
                    {/* 第 1 排：K线形态防伪 */}
                    <div className="grid grid-cols-3 gap-1.5">
                        {(() => {
                            const isAutoAmp = strictCfg.autoScaleAmplitudeByTimeframe !== false;
                            const ampPreviewCfg = {
                                ...strictCfg,
                                autoScaleAmplitudeByTimeframe: true,
                            };
                            const r1m = getEffectiveAmplitudeRange(ampPreviewCfg, '1m');
                            const r1d = getEffectiveAmplitudeRange(ampPreviewCfg, '1d');
                            return (
                                <>
                                    <div
                                        className="bg-slate-800/70 border border-amber-500/30 rounded p-1.5 flex flex-col justify-between relative group"
                                        title={isAutoAmp
                                            ? '以 15m 填值为 1.0x 基准，按周期平方根波动率自动缩放最小振幅门槛'
                                            : '最小振幅门槛：过滤死水横盘币'}
                                    >
                                        <div className="flex items-center justify-between gap-1 mb-1">
                                            <label className="text-[10px] text-slate-200 font-bold truncate">振幅 &ge; (%)</label>
                                            <button
                                                type="button"
                                                onClick={() => updateStrictField({ autoScaleAmplitudeByTimeframe: !isAutoAmp })}
                                                className={`px-1 py-0.2 rounded text-[8px] font-bold border transition-all cursor-pointer shrink-0 ${
                                                    isAutoAmp
                                                        ? 'bg-amber-500 text-black border-amber-400 shadow-[0_0_6px_rgba(245,158,11,0.35)]'
                                                        : 'bg-slate-900 text-slate-400 border-slate-700 hover:text-slate-200'
                                                }`}
                                                title={isAutoAmp ? '已开启振幅周期自适应（同时作用于上下限），点击切回固定数值' : '点击开启振幅周期自适应（以15m为基准自动缩放）'}
                                            >
                                                周期自适应
                                            </button>
                                        </div>
                                        <input
                                            type="number"
                                            step="0.1"
                                            value={displayNum(config.squeezeThreshold, strictCfg.minAmplitudePct)}
                                            onChange={e => updateStrictField({ squeezeThreshold: parseNumInput(e.target.value) })}
                                            className="w-full bg-slate-900 border border-amber-500/50 rounded text-center text-[11px] text-amber-300 outline-none py-0.5 font-bold font-mono"
                                        />
                                        <div className="text-[10px] text-slate-400 leading-tight mt-1">
                                            {isAutoAmp
                                                ? `以15m为基准自动缩放 · 1m约0.3x(${r1m.min}%) / 1H约1.8x / 1D约4x(${r1d.min}%)`
                                                : `参考 0.5~1.5% · 最佳 ${preset.minAmplitudePct}%`}
                                        </div>
                                    </div>

                                    <div
                                        className="bg-slate-800/70 border border-amber-500/30 rounded p-1.5 flex flex-col justify-between relative group"
                                        title={isAutoAmp
                                            ? '以 15m 填值为 1.0x 基准，按周期平方根波动率自动缩放最大振幅门槛'
                                            : '最大振幅限制：拦截插针过激币'}
                                    >
                                        <div className="flex items-center justify-between mb-1">
                                            <label className="text-[10px] text-slate-200 font-bold">振幅 &le; (%)</label>
                                            <span className="text-[8px] bg-amber-500 text-black px-1 rounded font-bold">
                                                {isAutoAmp ? '15m基准' : 'MAX'}
                                            </span>
                                        </div>
                                        <input
                                            type="number"
                                            step="0.1"
                                            value={displayNum(config.maxAmplitude, strictCfg.maxAmplitudePct)}
                                            onChange={e => updateStrictField({ maxAmplitude: parseNumInput(e.target.value) })}
                                            className="w-full bg-slate-900 border border-amber-500/50 rounded text-center text-[11px] text-amber-300 outline-none py-0.5 font-bold font-mono"
                                        />
                                        <div className="text-[10px] text-slate-400 leading-tight mt-1">
                                            {isAutoAmp
                                                ? `以15m为基准自动缩放 · 1m≤${r1m.max}% / 1D≤${r1d.max}%`
                                                : `参考 3.0~7.0% · 最佳 ${preset.maxAmplitudePct}%`}
                                        </div>
                                    </div>
                                </>
                            );
                        })()}

                        <div className="bg-slate-800/70 border border-emerald-500/30 rounded p-1.5 flex flex-col justify-between relative group" title="K线实体占比：确保推升坚决，剔除影线过长震荡K线">
                            <div className="flex items-center justify-between mb-1">
                                <label className="text-[10px] text-slate-200 font-bold">实体 &ge; (%)</label>
                                <span className="text-[8px] bg-emerald-500 text-white px-1 rounded font-bold">BODY</span>
                            </div>
                            <input
                                type="number"
                                step="1"
                                value={displayNum(config.minBodyRatio, strictCfg.minBodyPct)}
                                onChange={e => updateStrictField({ minBodyRatio: parseNumInput(e.target.value) })}
                                className="w-full bg-slate-900 border border-emerald-500/50 rounded text-center text-[11px] text-emerald-300 outline-none py-0.5 font-bold font-mono"
                            />
                            <div className="text-[11px] text-slate-400 leading-tight mt-1">
                                参考 55~75% · 最佳 {preset.minBodyPct}%
                            </div>
                        </div>
                    </div>

                    {/* 第 2 排：量能与流动性 */}
                    <div className="grid grid-cols-3 gap-1.5">
                        <div className="bg-slate-800/70 border border-blue-500/30 rounded p-1.5 flex flex-col justify-between relative group" title="点火放量考察窗口：考察最新K线及前N-1根K线内是否存在放量点火">
                            <div className="flex items-center justify-between mb-1">
                                <label className="text-[10px] text-slate-200 font-bold">考察K线 (根)</label>
                                <span className="text-[8px] bg-blue-500 text-white px-1 rounded font-bold">WIN</span>
                            </div>
                            <input
                                type="number"
                                min="1"
                                max="20"
                                value={displayNum(config.strictVolWindow, strictCfg.lookbackBars)}
                                onChange={e => updateStrictField({ strictVolWindow: e.target.value === '' ? Number.NaN : Math.max(1, parseInt(e.target.value) || 1) })}
                                className="w-full bg-slate-900 border border-blue-500/50 rounded text-center text-[11px] text-blue-300 outline-none py-0.5 font-bold font-mono"
                            />
                            <div className="text-[11px] text-slate-400 leading-tight mt-1">
                                参考 3~10根 · 最佳 {preset.lookbackBars}根
                            </div>
                        </div>

                        <div className="bg-slate-800/70 border border-blue-500/30 rounded p-1.5 flex flex-col justify-between relative group" title="放量倍数：考察窗口内单根成交量相对于基准均量的放大倍数">
                            <div className="flex items-center justify-between mb-1">
                                <label className="text-[10px] text-slate-200 font-bold">放量倍数 (x)</label>
                                <span className="text-[8px] bg-blue-500 text-white px-1 rounded font-bold">VOL</span>
                            </div>
                            <input
                                type="number"
                                step="0.1"
                                value={displayNum(config.volMultiplier, strictCfg.volumeMultiplier)}
                                onChange={e => updateStrictField({ volMultiplier: parseNumInput(e.target.value) })}
                                className="w-full bg-slate-900 border border-blue-500/50 rounded text-center text-[11px] text-white outline-none py-0.5 font-bold font-mono"
                            />
                            <div className="text-[11px] text-slate-400 leading-tight mt-1">
                                参考 1.8~4.5x · 最佳 {preset.volumeMultiplier}x
                            </div>
                        </div>

                        {(() => {
                            const isAutoTurnover = strictCfg.autoScaleTurnoverByTimeframe !== false;
                            const basePerMin = strictCfg.baseTurnoverPerMinuteU ?? 10000;
                            const previewCfg = {
                                ...strictCfg,
                                autoScaleTurnoverByTimeframe: true,
                                baseTurnoverPerMinuteU: basePerMin || 10000,
                            };
                            const u1m = formatTurnoverCompact(getEffectiveMinTurnoverU(previewCfg, '1m'));
                            const u5m = formatTurnoverCompact(getEffectiveMinTurnoverU(previewCfg, '5m'));
                            const u15m = formatTurnoverCompact(getEffectiveMinTurnoverU(previewCfg, '15m'));
                            const u1h = formatTurnoverCompact(getEffectiveMinTurnoverU(previewCfg, '1h'));
                            const u1d = formatTurnoverCompact(getEffectiveMinTurnoverU(previewCfg, '1d'));
                            return (
                                <div
                                    className="bg-slate-800/70 border border-purple-500/30 rounded p-1.5 flex flex-col justify-between relative group"
                                    title={isAutoTurnover
                                        ? '自适应模式：按当前周期分钟数平滑换算最低成交额，兼顾短线防滑点与大周期防误杀'
                                        : '固定模式：窗口内单根成交额必须达到该固定门槛，0为不限制'}
                                >
                                    <div className="flex items-center justify-between gap-1 mb-1">
                                        <label className="text-[10px] text-slate-200 font-bold truncate">
                                            {isAutoTurnover ? '基准额 (U/分钟)' : '周期额 ≥ (U)'}
                                        </label>
                                        <button
                                            type="button"
                                            onClick={() => updateStrictField({ autoScaleTurnoverByTimeframe: !isAutoTurnover })}
                                            className={`px-1.5 py-0.2 rounded text-[8px] font-bold border transition-all cursor-pointer shrink-0 ${
                                                isAutoTurnover
                                                    ? 'bg-purple-500 text-white border-purple-400 shadow-[0_0_6px_rgba(168,85,247,0.4)]'
                                                    : 'bg-slate-900 text-slate-400 border-slate-700 hover:text-slate-200'
                                            }`}
                                            title={isAutoTurnover ? '已开启多周期自适应，点击切换为固定数值模式' : '当前为固定数值模式，点击开启多周期自适应'}
                                        >
                                            自适应
                                        </button>
                                    </div>
                                    {isAutoTurnover ? (
                                        <>
                                            <input
                                                type="number"
                                                step="1000"
                                                min="0"
                                                value={displayNum(config.baseTurnoverPerMinuteU, basePerMin)}
                                                onChange={e => updateStrictField({
                                                    baseTurnoverPerMinuteU: e.target.value === ''
                                                        ? Number.NaN
                                                        : Math.max(0, parseFloat(e.target.value) || 0),
                                                })}
                                                className="w-full bg-slate-900 border border-purple-500/50 rounded text-center text-[11px] text-purple-300 outline-none py-0.5 font-bold font-mono"
                                            />
                                            <div className="text-[10px] text-purple-200/80 leading-tight mt-1">
                                                自适应：1m≥{u1m} · 5m≥{u5m} · 15m≥{u15m} · 1H≥{u1h} · 1D≥{u1d}U
                                            </div>
                                        </>
                                    ) : (
                                        <>
                                            <input
                                                type="number"
                                                step="50000"
                                                min="0"
                                                value={displayNum(config.strictMinQuoteVolume, strictCfg.minPeriodTurnoverU)}
                                                onChange={e => updateStrictField({
                                                    strictMinQuoteVolume: e.target.value === ''
                                                        ? Number.NaN
                                                        : Math.max(0, parseFloat(e.target.value) || 0),
                                                })}
                                                className="w-full bg-slate-900 border border-purple-500/50 rounded text-center text-[11px] text-purple-300 outline-none py-0.5 font-bold font-mono"
                                            />
                                            <div className="text-[11px] text-slate-400 leading-tight mt-1">
                                                参考 20万~200万 · 最佳 {formatTurnoverHint(preset.minPeriodTurnoverU)}
                                            </div>
                                        </>
                                    )}
                                </div>
                            );
                        })()}
                    </div>

                    {/* 第 3 排：合约资金与均线结构 */}
                    <div className="grid grid-cols-3 gap-1.5">
                        <div className="bg-slate-800/70 border border-cyan-500/30 rounded p-1.5 flex flex-col justify-between relative group" title="1小时持仓量(OI)变化率阈值，识别主力真实增仓或主动平仓">
                            <div className="flex items-center justify-between mb-1">
                                <label className="text-[10px] text-slate-200 font-bold">1H持仓(OI)变化 (%)</label>
                                <span className="text-[8px] bg-cyan-500 text-slate-950 px-1 rounded font-bold">OI</span>
                            </div>
                            <input
                                type="number"
                                step="0.5"
                                value={displayNum(config.oiChange1hThresholdPct, strictCfg.oiChange1hThresholdPct)}
                                onChange={e => updateStrictField({ oiChange1hThresholdPct: parseNumInput(e.target.value) })}
                                className="w-full bg-slate-900 border border-cyan-500/50 rounded text-center text-[11px] text-cyan-300 outline-none py-0.5 font-bold font-mono"
                            />
                            <div className="text-[11px] text-slate-400 leading-tight mt-1">
                                参考 +2%~+12% · 最佳 {preset.oiChange1hThresholdPct >= 0 ? '+' : ''}{preset.oiChange1hThresholdPct}% (价涨仓增=真主力)
                            </div>
                        </div>

                        <div className="bg-slate-800/70 border border-rose-500/30 rounded p-1.5 flex flex-col justify-between relative group" title="合约资金费率阈值(%)，过滤多空拥挤与极值风险">
                            <div className="flex items-center justify-between mb-1">
                                <label className="text-[10px] text-slate-200 font-bold">资金费率阈值 (%)</label>
                                <span className="text-[8px] bg-rose-500 text-white px-1 rounded font-bold">RATE</span>
                            </div>
                            <input
                                type="number"
                                step="0.005"
                                value={displayNum(config.fundingRateThresholdPct, strictCfg.fundingRateThresholdPct)}
                                onChange={e => updateStrictField({ fundingRateThresholdPct: parseNumInput(e.target.value) })}
                                className="w-full bg-slate-900 border border-rose-500/50 rounded text-center text-[11px] text-rose-300 outline-none py-0.5 font-bold font-mono"
                            />
                            <div className="text-[11px] text-slate-400 leading-tight mt-1">
                                参考 -0.1%~+0.05% · 最佳 {preset.fundingRateThresholdPct >= 0 ? '+' : ''}{preset.fundingRateThresholdPct}% (避开散户拥挤)
                            </div>
                        </div>

                        <div className="bg-slate-800/70 border border-indigo-500/30 rounded p-1.5 flex flex-col justify-between relative group" title="15m/1H短线均线生命线确认">
                            <div className="flex items-center justify-between mb-1">
                                <label className="text-[10px] text-slate-200 font-bold">短线均线确认</label>
                                <span className="text-[8px] bg-indigo-500 text-white px-1 rounded font-bold">EMA</span>
                            </div>
                            <select
                                value={strictCfg.ema20FilterMode}
                                onChange={e => updateStrictField({ ema20FilterMode: e.target.value as Ema20FilterMode })}
                                className="w-full bg-slate-900 border border-indigo-500/50 rounded text-center text-[11px] text-indigo-200 outline-none py-0.5 font-bold cursor-pointer"
                            >
                                {(Object.keys(EMA20_FILTER_MODE_LABELS) as Ema20FilterMode[]).map(mode => (
                                    <option key={mode} value={mode}>
                                        {EMA20_FILTER_MODE_LABELS[mode]}
                                    </option>
                                ))}
                            </select>
                            <div className="text-[11px] text-slate-400 leading-tight mt-1">
                                15m/1H 生命线 · 确认趋势方向再点火
                            </div>
                        </div>
                    </div>
                </div>

                {/* 🐉 龙抬头防伪双轨制：单根爆发 或 连续阶梯递增放量 */}
                <div className="mt-1.5 pt-1.5 border-t border-slate-800/80 flex items-center justify-between text-[9px]">
                    <div className="flex items-center gap-1.5" title="双轨放量机制：单根爆发放量 (≥VOL) 或 连续阶梯放量 (龙抬头) 均可激活放量点火">
                        <span className="text-amber-400 font-bold flex items-center gap-1">
                            <span>🐉</span> 龙抬头递增放量:
                        </span>
                        <div className="flex items-center gap-1 bg-slate-900 border border-slate-700/60 rounded px-1.5 py-0.5">
                            <span className="text-slate-400 text-[8px]">连续</span>
                            <input 
                                type="number" 
                                min="2" 
                                max="5" 
                                value={Math.min(5, Math.max(2, config.consecutiveVolBars ?? 2))} 
                                onChange={e => {
                                    const parsed = parseInt(e.target.value, 10);
                                    const clamped = Number.isNaN(parsed) ? 2 : Math.min(5, Math.max(2, parsed));
                                    setConfig(p => ({...p, consecutiveVolBars: clamped}));
                                }} 
                                className="w-5 bg-slate-800 text-amber-300 text-center font-bold outline-none rounded text-[9px] py-0.2"
                            />
                            <span className="text-slate-400 text-[8px]">根递增(≥1.2x)</span>
                        </div>
                    </div>
                    <button
                        type="button"
                        onClick={() => setConfig(p => ({...p, enableConsecutiveVolRise: p.enableConsecutiveVolRise !== undefined ? !p.enableConsecutiveVolRise : false}))}
                        className={`px-2 py-0.5 rounded text-[8px] font-bold transition-all ${
                            (config.enableConsecutiveVolRise ?? true)
                                ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40 shadow-[0_0_6px_rgba(245,158,11,0.2)]'
                                : 'bg-slate-800 text-slate-500 border border-slate-700'
                        }`}
                        title={(config.enableConsecutiveVolRise ?? true) ? '已开启双轨制：单根爆发或连续递增均可触发' : '已关闭龙抬头：仅严格限制单根爆发'}
                    >
                        {(config.enableConsecutiveVolRise ?? true) ? '双轨开启' : '仅单根'}
                    </button>
                </div>
            </div>
        </div>
    );
};
