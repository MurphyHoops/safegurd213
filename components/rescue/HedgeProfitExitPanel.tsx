import React, { useEffect, useState } from 'react';
import { Layers, Compass, Info, AlertTriangle, Activity, RotateCcw } from 'lucide-react';
import { StopLossSettings } from '../../types';
import {
  DEFAULT_FOUR_TIER_VOLATILITY_CONFIG,
  calcFourStepAmountFromTotal,
  clearStaircaseBrowserCache,
  normalizeFourTierVolatilityConfig,
  type AmplitudeSourceStatus,
  type DirectionState,
  type HedgeCycleState,
  type VolatilityTierConfig,
  type VolatilityTierId,
} from '../../services/staircaseHedge/strategyEngine';
import { STAIRCASE_SIM_STATE_STORAGE_KEY } from '../../services/staircaseHedge/simBridge';

export type HedgeExitSubOption =
  | 'HEDGE_PROFIT_CLEAR'
  | 'CALLBACK_PROFIT_CLEAR'
  | 'STAIRCASE_ANTI_LIQ'
  | 'AMPUTATION';

export interface StaircaseRuntimeSnapshot {
  source: 'SIM' | 'SERVER' | 'IDLE';
  activeCount: number;
  adoptedCount: number;
  runningCount: number;
  doneCount: number;
  pausedCount: number;
  maxRoundSeen: number;
  amplitudeStatus: AmplitudeSourceStatus;
  amplitudeNotice: string | null;
  avg1hAmplitudePct: number;
  activeStepLabel: string | null;
  activeTierLabel: string | null;
  lastError: string | null;
}

export interface StaircaseHedgeOptionCardProps {
  settings: StopLossSettings;
  onChange: (key: string, value: unknown) => void;
  toggleFeature: (feature: keyof StopLossSettings) => void;
  slotTotalAmountU?: number;
  hasLiveSlotTotal?: boolean;
  detectedDirection?: DirectionState;
  amplitudeStatus?: AmplitudeSourceStatus;
  amplitudeNotice?: string | null;
  runtimeStatus?: StaircaseRuntimeSnapshot | null;
}

function summarizeCycleStates(
  states: Record<string, HedgeCycleState | null | undefined>,
  source: 'SIM' | 'SERVER',
  fallbackError: string | null = null
): StaircaseRuntimeSnapshot {
  const list = Object.values(states || {}).filter(
    (s): s is HedgeCycleState => Boolean(s && typeof s === 'object' && s.symbol)
  );
  if (list.length === 0) {
    return {
      source: 'IDLE',
      activeCount: 0,
      adoptedCount: 0,
      runningCount: 0,
      doneCount: 0,
      pausedCount: 0,
      maxRoundSeen: 0,
      amplitudeStatus: 'DEGRADED_EMPTY',
      amplitudeNotice: null,
      avg1hAmplitudePct: 0,
      activeStepLabel: null,
      activeTierLabel: null,
      lastError: fallbackError,
    };
  }

  let adoptedCount = 0;
  let runningCount = 0;
  let doneCount = 0;
  let pausedCount = 0;
  let maxRoundSeen = 0;
  let firstError: string | null = fallbackError;

  for (const s of list) {
    if (s.mainPosition?.adoptedFromExisting) adoptedCount += 1;
    if (s.stage === 'RUNNING') runningCount += 1;
    else if (s.stage === 'ALL_DONE' || s.stage === 'ROUND_DONE') doneCount += 1;
    else if (s.stage === 'PAUSED_ON_ERROR') pausedCount += 1;
    if ((s.currentRound || 0) > maxRoundSeen) maxRoundSeen = s.currentRound || 0;
    if (!firstError && s.lastError) firstError = `[${s.symbol}] ${s.lastError}`;
  }

  const liveAmp = list.find((s) => s.amplitudeStatus === 'LIVE');
  const degradedAmp = list.find((s) => s.amplitudeStatus && s.amplitudeStatus !== 'LIVE');
  const picked = liveAmp ?? degradedAmp ?? list[0];

  return {
    source,
    activeCount: list.length,
    adoptedCount,
    runningCount,
    doneCount,
    pausedCount,
    maxRoundSeen,
    amplitudeStatus: picked.amplitudeStatus ?? 'DEGRADED_EMPTY',
    amplitudeNotice: picked.amplitudeNotice ?? null,
    avg1hAmplitudePct: Number(picked.avg1hAmplitudePct || 0),
    activeStepLabel: picked.activeStep?.label ?? null,
    activeTierLabel: picked.resolvedVolatilityTier?.tier?.label ?? picked.sevenNodeConfig?.activeTierLabel ?? null,
    lastError: firstError,
  };
}

const IDLE_STAIRCASE_SNAPSHOT: StaircaseRuntimeSnapshot = {
  source: 'IDLE',
  activeCount: 0,
  adoptedCount: 0,
  runningCount: 0,
  doneCount: 0,
  pausedCount: 0,
  maxRoundSeen: 0,
  amplitudeStatus: 'DEGRADED_EMPTY',
  amplitudeNotice: null,
  avg1hAmplitudePct: 0,
  activeStepLabel: null,
  activeTierLabel: null,
  lastError: null,
};

function isSameStaircaseSnapshot(a: StaircaseRuntimeSnapshot, b: StaircaseRuntimeSnapshot): boolean {
  return (
    a.source === b.source &&
    a.activeCount === b.activeCount &&
    a.adoptedCount === b.adoptedCount &&
    a.runningCount === b.runningCount &&
    a.doneCount === b.doneCount &&
    a.pausedCount === b.pausedCount &&
    a.maxRoundSeen === b.maxRoundSeen &&
    a.amplitudeStatus === b.amplitudeStatus &&
    a.amplitudeNotice === b.amplitudeNotice &&
    a.avg1hAmplitudePct === b.avg1hAmplitudePct &&
    a.activeStepLabel === b.activeStepLabel &&
    a.activeTierLabel === b.activeTierLabel &&
    a.lastError === b.lastError
  );
}

function useStaircaseLiveStatus(enabled: boolean): StaircaseRuntimeSnapshot {
  const [snapshot, setSnapshot] = useState<StaircaseRuntimeSnapshot>(IDLE_STAIRCASE_SNAPSHOT);

  useEffect(() => {
    if (!enabled) {
      return;
    }

    let cancelled = false;
    let currentController: AbortController | null = null;

    const applySnapshot = (next: StaircaseRuntimeSnapshot) => {
      setSnapshot((prev) => (isSameStaircaseSnapshot(prev, next) ? prev : next));
    };

    const refresh = async () => {
      // 优先读取模拟盘浏览器态；若无模拟态再同步服务端实盘状态
      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          const rawSim = window.localStorage.getItem(STAIRCASE_SIM_STATE_STORAGE_KEY);
          if (rawSim) {
            const parsed = JSON.parse(rawSim) as Record<string, HedgeCycleState>;
            const simSnap = summarizeCycleStates(parsed, 'SIM');
            if (simSnap.activeCount > 0 && !cancelled) {
              applySnapshot(simSnap);
              return;
            }
          }
        }
      } catch {
        // 忽略损坏缓存
      }

      if (currentController) {
        currentController.abort();
      }
      currentController = new AbortController();
      try {
        const resp = await fetch('/api/staircase/status', {
          cache: 'no-store',
          signal: currentController.signal,
        });
        if (!resp.ok || cancelled) return;
        const data = (await resp.json()) as {
          success?: boolean;
          config?: { enabled?: boolean; lastError?: string | null };
          states?: Record<string, HedgeCycleState | null>;
        };
        if (!cancelled && data?.success) {
          const serverSnap = summarizeCycleStates(
            data.states || {},
            'SERVER',
            data.config?.lastError ?? null
          );
          applySnapshot(serverSnap);
        }
      } catch {
        // 忽略网络中断或 abort
      }
    };

    void refresh();
    const timer = setInterval(() => {
      void refresh();
    }, 4000);

    return () => {
      cancelled = true;
      clearInterval(timer);
      if (currentController) currentController.abort();
    };
  }, [enabled]);

  return enabled ? snapshot : IDLE_STAIRCASE_SNAPSHOT;
}

function formatDirectionBadge(dir: DirectionState): {
  label: string;
  cls: string;
} {
  if (dir === 'LONG') {
    return {
      label: '自动识别：做多 (LONG)',
      cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40',
    };
  }
  if (dir === 'SHORT') {
    return {
      label: '自动识别：做空 (SHORT)',
      cls: 'bg-rose-500/15 text-rose-300 border-rose-500/40',
    };
  }
  return {
    label: '自动识别：待持仓触发 (PENDING)',
    cls: 'bg-slate-800 text-slate-300 border-slate-600/60',
  };
}

/**
 * 模块 3「3. 防爆对冲盈利出局」中的第 3 项开关与配置卡：
 * 位于「2. 回调盈利清仓」与「4. 断臂求生」之间，与其他方案严格互斥。
 */
export const StaircaseHedgeOptionCard: React.FC<StaircaseHedgeOptionCardProps> = ({
  settings,
  onChange,
  toggleFeature,
  slotTotalAmountU = 100,
  hasLiveSlotTotal = false,
  detectedDirection = 'PENDING',
  amplitudeStatus,
  amplitudeNotice,
  runtimeStatus,
}) => {
  const enabled = Boolean(settings.staircaseAntiLiqEnabled);
  const polledStatus = useStaircaseLiveStatus(enabled && !runtimeStatus);
  const liveStatus = runtimeStatus ?? polledStatus;

  const maxRounds = Math.max(1, Number(settings.staircaseMaxRounds ?? 2) || 2);
  const profitBufferPct =
    settings.staircaseProfitBufferPct !== undefined && Number.isFinite(Number(settings.staircaseProfitBufferPct))
      ? Math.max(0, Number(settings.staircaseProfitBufferPct))
      : 5;
  const hedgeDrawdownPct =
    settings.staircaseHedgeDrawdownPct !== undefined && Number.isFinite(Number(settings.staircaseHedgeDrawdownPct))
      ? Math.max(0, Number(settings.staircaseHedgeDrawdownPct))
      : 5;

  const effectiveTotalU =
    hasLiveSlotTotal && Number.isFinite(slotTotalAmountU) && slotTotalAmountU > 0 ? slotTotalAmountU : 0;
  const fourSteps = effectiveTotalU > 0 ? calcFourStepAmountFromTotal(effectiveTotalU) : null;
  const dirBadge = formatDirectionBadge(detectedDirection);

  const stepNum = (key: string, current: number, delta: number, min: number, decimals = 1) => {
    const next = Math.max(min, Number((current + delta).toFixed(decimals)));
    onChange(key, next);
  };

  const fourTierCfg = normalizeFourTierVolatilityConfig(settings.staircaseFourTierConfig);
  const [showFourTierEditor, setShowFourTierEditor] = useState(false);

  const updateFourTierCfg = (next: typeof fourTierCfg) => {
    onChange('staircaseFourTierConfig', next);
  };

  const updateTierField = (
    tierId: VolatilityTierId,
    patch: Partial<VolatilityTierConfig>
  ) => {
    updateFourTierCfg({
      ...fourTierCfg,
      tiers: fourTierCfg.tiers.map((t) => (t.id === tierId ? { ...t, ...patch } : t)),
    });
  };

  const resetFourTierDefaults = () => {
    updateFourTierCfg(normalizeFourTierVolatilityConfig(DEFAULT_FOUR_TIER_VOLATILITY_CONFIG));
  };

  const resetSevenNodeDefaults = () => {
    onChange('staircaseProfitBufferPct', 5);
    onChange('staircaseHedgeDrawdownPct', 5);
    resetFourTierDefaults();
  };

  const effectiveAmpStatus: AmplitudeSourceStatus =
    amplitudeStatus ?? (liveStatus.activeCount > 0 ? liveStatus.amplitudeStatus : 'DEGRADED_EMPTY');
  const isAmplitudeDegraded = effectiveAmpStatus !== 'LIVE';
  const defaultTierLabel = fourTierCfg.tiers[0]?.label ?? '第1档（0~2%均幅）';
  const effectiveAmplitudeNotice =
    amplitudeNotice ??
    liveStatus.amplitudeNotice ??
    (isAmplitudeDegraded
      ? `尚未获取实时 1h K 线波动率，当前暂按保守默认档位：${defaultTierLabel}`
      : null);

  const runtimeBadge =
    liveStatus.pausedCount > 0
      ? { label: `异常暂停 (${liveStatus.pausedCount})`, cls: 'border-rose-500/40 bg-rose-950/40 text-rose-200' }
      : liveStatus.runningCount > 0
        ? {
            label: `${liveStatus.source === 'SERVER' ? '实盘托管' : '模拟闭环'}运行中`,
            cls: 'border-emerald-500/40 bg-emerald-950/40 text-emerald-200',
          }
        : liveStatus.doneCount > 0
          ? { label: '本周期已收官', cls: 'border-cyan-500/40 bg-cyan-950/40 text-cyan-200' }
          : { label: '已挂载 · 待机监听持仓', cls: 'border-sky-500/40 bg-sky-950/40 text-sky-200' };

  return (
    <div className="space-y-2 border border-slate-700/50 rounded bg-slate-900/30 p-2">
      <div className="flex items-center justify-between pb-1 border-b border-slate-700/50 mb-2">
        <div className="flex items-center gap-1.5">
          <span className="text-xs text-cyan-400 font-bold flex items-center gap-1">
            <Layers size={12} /> 3. 阶梯防爆换仓循环
          </span>
        </div>
        <div
          onClick={() => toggleFeature('staircaseAntiLiqEnabled')}
          className={`w-8 h-4 rounded-full p-0.5 transition-colors cursor-pointer ${
            enabled ? 'bg-cyan-600' : 'bg-slate-700'
          }`}
        >
          <div
            className={`w-3 h-3 bg-white rounded-full shadow transition-transform ${
              enabled ? 'translate-x-4' : 'translate-x-0'
            }`}
          />
        </div>
      </div>

      {enabled && (
        <div className="space-y-2 animate-in fade-in">
          <div className={`rounded border px-2 py-1.5 text-[10px] leading-relaxed space-y-1 ${runtimeBadge.cls}`}>
            <div className="flex items-center justify-between gap-1.5 font-bold">
              <span className="flex items-center gap-1">
                <Activity size={11} /> {runtimeBadge.label}
              </span>
              <span className="font-mono text-[9px] opacity-90">
                {liveStatus.activeCount > 0
                  ? `活跃 ${liveStatus.activeCount} · 接管 ${liveStatus.adoptedCount} · 第 ${liveStatus.maxRoundSeen}/${maxRounds} 轮`
                  : `上限 ${maxRounds} 轮`}
              </span>
            </div>
            <div className="text-[9px] opacity-85">
              已互斥关闭方案 1 / 2 / 4；关闭或切换至其他方案时将自动清理本项缓存与服务端运行态。
            </div>
            {liveStatus.lastError && (
              <div className="text-[9px] text-amber-200 flex items-start gap-1 pt-0.5">
                <AlertTriangle size={10} className="mt-0.5 shrink-0 text-amber-400" />
                <span>{liveStatus.lastError}</span>
              </div>
            )}
          </div>
          {/* 自动识别方向（无手动选多空控件） */}
          <div className="flex items-center justify-between gap-2 bg-slate-950/60 border border-slate-700/50 rounded px-2 py-1.5">
            <span className="text-[10px] text-slate-400 flex items-center gap-1 shrink-0">
              <Compass size={11} className="text-cyan-400" /> 方向识别
            </span>
            <span
              className={`text-[10px] font-bold px-2 py-0.5 rounded border ${dirBadge.cls}`}
            >
              {dirBadge.label}
            </span>
          </div>

          {/* 节点 7 清仓阈值 + 最大换仓轮次 */}
          <div className="bg-slate-950/60 border border-slate-700/50 rounded p-2 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] font-bold text-cyan-300">
                节点7清仓与换仓轮次设置
              </span>
              <button
                type="button"
                onClick={resetSevenNodeDefaults}
                className="flex items-center gap-1 text-[9px] text-slate-400 hover:text-cyan-300 border border-slate-700 hover:border-cyan-500/50 rounded px-1.5 py-0.5 transition-colors"
                title="恢复默认值：对冲缓冲5%、回调5%及默认4档波动参数"
              >
                <RotateCcw size={9} /> 恢复默认
              </button>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="text-[10px] text-slate-400 block mb-1">
                  对冲大于原A亏损值 (%)
                </label>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => stepNum('staircaseProfitBufferPct', profitBufferPct, -0.5, 0)}
                    className="px-1.5 py-1 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded text-[10px] text-slate-200 font-bold"
                    title="减少 0.5%"
                  >
                    -
                  </button>
                  <input
                    type="number"
                    min={0}
                    max={500}
                    step={0.5}
                    className="w-full min-w-0 bg-slate-800 border border-slate-700 rounded px-1.5 py-1 text-xs text-cyan-300 font-mono font-bold text-center"
                    value={profitBufferPct}
                    onChange={(e) => {
                      const v = parseFloat(e.target.value);
                      onChange('staircaseProfitBufferPct', Number.isFinite(v) && v >= 0 ? v : 5);
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => stepNum('staircaseProfitBufferPct', profitBufferPct, 0.5, 0)}
                    className="px-1.5 py-1 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded text-[10px] text-slate-200 font-bold"
                    title="增加 0.5%"
                  >
                    +
                  </button>
                </div>
                <span className="text-[9px] text-slate-500 block mt-0.5 leading-tight">
                  节点7原A砍完后：对冲盈利 &gt; 原A亏损×(1+{profitBufferPct}%)
                </span>
              </div>

              <div>
                <label className="text-[10px] text-slate-400 block mb-1">
                  回调值 (%)
                </label>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => stepNum('staircaseHedgeDrawdownPct', hedgeDrawdownPct, -0.5, 0)}
                    className="px-1.5 py-1 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded text-[10px] text-slate-200 font-bold"
                    title="减少 0.5%"
                  >
                    -
                  </button>
                  <input
                    type="number"
                    min={0}
                    max={100}
                    step={0.5}
                    className="w-full min-w-0 bg-slate-800 border border-slate-700 rounded px-1.5 py-1 text-xs text-cyan-300 font-mono font-bold text-center"
                    value={hedgeDrawdownPct}
                    onChange={(e) => {
                      const v = parseFloat(e.target.value);
                      onChange('staircaseHedgeDrawdownPct', Number.isFinite(v) && v >= 0 ? v : 5);
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => stepNum('staircaseHedgeDrawdownPct', hedgeDrawdownPct, 0.5, 0)}
                    className="px-1.5 py-1 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded text-[10px] text-slate-200 font-bold"
                    title="增加 0.5%"
                  >
                    +
                  </button>
                </div>
                <span className="text-[9px] text-slate-500 block mt-0.5 leading-tight">
                  盈利自高点回撤达 {hedgeDrawdownPct}% 全平重开原A
                </span>
              </div>
            </div>

            <div>
              <label className="text-[10px] text-slate-400 block mb-1">
                最大换仓轮次 (MAX_ROUNDS)
              </label>
              <input
                type="number"
                min={1}
                max={20}
                step={1}
                className="w-full bg-slate-800 border border-slate-700 rounded px-2 py-1 text-xs text-white font-bold text-center"
                value={Number.isNaN(settings.staircaseMaxRounds) ? '' : maxRounds}
                onChange={(e) => {
                  const parsed = parseInt(e.target.value, 10);
                  onChange(
                    'staircaseMaxRounds',
                    Number.isFinite(parsed) && parsed >= 1 ? parsed : 2
                  );
                }}
              />
              <span className="text-[9px] text-slate-500 block mt-0.5">
                默认 2 轮，达上限自动收官
              </span>
            </div>
          </div>

          {/* 4 次自动均分明细 */}
          <div className="bg-slate-950/60 border border-slate-700/40 rounded p-2 space-y-1">
            <div className="text-[10px] text-slate-400 font-semibold">
              {fourSteps
                ? `4 阶自动均分额度（按当前单币主仓 ${effectiveTotalU.toFixed(2)}U / 4）：`
                : '4 阶自动均分比例（按各币种自身主仓 / 4）：'}
            </div>
            <div className="grid grid-cols-4 gap-1 text-center font-mono text-[10px]">
              {(fourSteps ?? [25, 25, 25, 25]).map((val, idx) => (
                <div
                  key={idx}
                  className="bg-slate-800/80 border border-slate-700/60 rounded py-1 text-cyan-300"
                >
                  <div className="text-[9px] text-slate-500">第{idx + 1}阶</div>
                  <div>{fourSteps ? `${val.toFixed(2)}U` : `${val}%`}</div>
                </div>
              ))}
            </div>
            <div className="text-[9px] text-slate-500 leading-snug pt-0.5">
              实际按各币种自身主仓的 1/4 → 2/4 → 3/4 → 4/4 递进对冲，不按全账户总持仓计算。
            </div>
          </div>

          {/* 12根1H平均振幅 4 档动态参数配置 */}
          <div className="bg-slate-950/60 border border-cyan-500/30 rounded p-2 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setShowFourTierEditor((prev) => !prev)}
                className="flex items-center gap-1 text-[10px] font-bold text-cyan-300 hover:text-cyan-200"
              >
                <Info size={10} className="text-cyan-400" />
                12根1H均幅 4档动态参数 ({showFourTierEditor ? '收起配置' : '展开配置'})
              </button>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={resetFourTierDefaults}
                  className="text-[9px] text-slate-400 hover:text-cyan-300 border border-slate-700 rounded px-1.5 py-0.5"
                  title="恢复默认 4 档（2% / 3% / 4% / 5%，倍数 1.8，比例 25%）"
                >
                  恢复4档
                </button>
                <button
                  type="button"
                  onClick={() => updateFourTierCfg({ ...fourTierCfg, enabled: !fourTierCfg.enabled })}
                  className={`text-[9px] font-bold px-1.5 py-0.5 rounded border transition-colors ${
                    fourTierCfg.enabled
                      ? 'bg-cyan-600/30 border-cyan-500/60 text-cyan-200'
                      : 'bg-slate-800 border-slate-700 text-slate-400'
                  }`}
                >
                  {fourTierCfg.enabled ? '已启用' : '已停用'}
                </button>
              </div>
            </div>

            <div className="space-y-0.5 text-[9px] text-slate-400 font-mono">
              {fourTierCfg.tiers.map((tier) => {
                const legBPct = tier.cutAndHedgeStepLossRatio * tier.legBLossMultiplier * 100;
                const isActive = liveStatus.activeTierLabel === tier.label;
                return (
                  <div
                    key={tier.id}
                    className={`flex items-center justify-between gap-1 px-1 py-0.5 rounded ${
                      isActive ? 'bg-cyan-950/60 text-cyan-200 border border-cyan-500/40' : ''
                    }`}
                  >
                    <span className={isActive ? 'text-cyan-200 font-bold' : 'text-slate-300'}>
                      {tier.label}
                    </span>
                    <span>
                      步长{(tier.cutAndHedgeStepLossRatio * 100).toFixed(1).replace(/\.0$/, '')}% / B触发
                      {legBPct.toFixed(1).replace(/\.0$/, '')}% / 砍{Math.round(tier.cutRatio * 100)}%·冲
                      {Math.round(tier.hedgeOpenRatio * 100)}%·B{Math.round(tier.legBAddRatio * 100)}%
                    </span>
                  </div>
                );
              })}
            </div>

            {showFourTierEditor && (
              <div className="space-y-2 pt-1.5 border-t border-slate-700/50">
                {fourTierCfg.tiers.map((tier) => (
                  <div
                    key={tier.id}
                    className="bg-slate-900/80 border border-slate-700/50 rounded p-1.5 space-y-1.5 text-[9px]"
                  >
                    <div className="flex items-center justify-between text-cyan-300 font-bold">
                      <span>{tier.label}</span>
                      <span className="font-mono text-slate-400">
                        B触发={(tier.cutAndHedgeStepLossRatio * tier.legBLossMultiplier * 100).toFixed(2).replace(/\.00$/, '')}%
                      </span>
                    </div>
                    <div className="grid grid-cols-3 gap-1">
                      <label className="space-y-0.5">
                        <span className="text-slate-500 block">下限(%)</span>
                        <input
                          type="number"
                          step={0.1}
                          min={0}
                          value={Number((tier.minAvgAmplitude * 100).toFixed(2))}
                          onChange={(e) => {
                            const v = parseFloat(e.target.value);
                            if (Number.isFinite(v) && v >= 0) {
                              updateTierField(tier.id, { minAvgAmplitude: v / 100 });
                            }
                          }}
                          className="w-full bg-slate-800 border border-slate-700 rounded px-1 py-0.5 text-white font-mono text-center"
                        />
                      </label>
                      <label className="space-y-0.5">
                        <span className="text-slate-500 block">上限(空=∞)</span>
                        <input
                          type="number"
                          step={0.1}
                          min={0}
                          placeholder="∞"
                          value={tier.maxAvgAmplitude === null ? '' : Number((tier.maxAvgAmplitude * 100).toFixed(2))}
                          onChange={(e) => {
                            const raw = e.target.value.trim();
                            if (raw === '') {
                              updateTierField(tier.id, { maxAvgAmplitude: null });
                              return;
                            }
                            const v = parseFloat(raw);
                            if (Number.isFinite(v) && v >= 0) {
                              updateTierField(tier.id, { maxAvgAmplitude: v / 100 });
                            }
                          }}
                          className="w-full bg-slate-800 border border-slate-700 rounded px-1 py-0.5 text-white font-mono text-center"
                        />
                      </label>
                      <div className="flex flex-col justify-end gap-0.5 text-[8px] text-slate-400">
                        <label className="flex items-center gap-1 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={tier.inclusiveMin}
                            onChange={(e) => updateTierField(tier.id, { inclusiveMin: e.target.checked })}
                          />
                          含下限
                        </label>
                        <label className="flex items-center gap-1 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={tier.inclusiveMax}
                            onChange={(e) => updateTierField(tier.id, { inclusiveMax: e.target.checked })}
                          />
                          含上限
                        </label>
                      </div>
                    </div>
                    <div className="grid grid-cols-5 gap-1">
                      <label className="space-y-0.5">
                        <span className="text-slate-500 block">步长%</span>
                        <input
                          type="number"
                          step={0.1}
                          min={0.1}
                          value={Number((tier.cutAndHedgeStepLossRatio * 100).toFixed(2))}
                          onChange={(e) => {
                            const v = parseFloat(e.target.value);
                            if (Number.isFinite(v) && v > 0) {
                              updateTierField(tier.id, { cutAndHedgeStepLossRatio: v / 100 });
                            }
                          }}
                          className="w-full bg-slate-800 border border-slate-700 rounded px-1 py-0.5 text-cyan-300 font-mono text-center"
                        />
                      </label>
                      <label className="space-y-0.5">
                        <span className="text-slate-500 block">B倍数</span>
                        <input
                          type="number"
                          step={0.1}
                          min={0.1}
                          value={tier.legBLossMultiplier}
                          onChange={(e) => {
                            const v = parseFloat(e.target.value);
                            if (Number.isFinite(v) && v > 0) {
                              updateTierField(tier.id, { legBLossMultiplier: v });
                            }
                          }}
                          className="w-full bg-slate-800 border border-slate-700 rounded px-1 py-0.5 text-cyan-300 font-mono text-center"
                        />
                      </label>
                      <label className="space-y-0.5">
                        <span className="text-slate-500 block">砍仓%</span>
                        <input
                          type="number"
                          step={1}
                          min={1}
                          max={100}
                          value={Math.round(tier.cutRatio * 100)}
                          onChange={(e) => {
                            const v = parseFloat(e.target.value);
                            if (Number.isFinite(v) && v > 0 && v <= 100) {
                              updateTierField(tier.id, { cutRatio: v / 100 });
                            }
                          }}
                          className="w-full bg-slate-800 border border-slate-700 rounded px-1 py-0.5 text-white font-mono text-center"
                        />
                      </label>
                      <label className="space-y-0.5">
                        <span className="text-slate-500 block">对冲%</span>
                        <input
                          type="number"
                          step={1}
                          min={1}
                          max={100}
                          value={Math.round(tier.hedgeOpenRatio * 100)}
                          onChange={(e) => {
                            const v = parseFloat(e.target.value);
                            if (Number.isFinite(v) && v > 0 && v <= 100) {
                              updateTierField(tier.id, { hedgeOpenRatio: v / 100 });
                            }
                          }}
                          className="w-full bg-slate-800 border border-slate-700 rounded px-1 py-0.5 text-white font-mono text-center"
                        />
                      </label>
                      <label className="space-y-0.5">
                        <span className="text-slate-500 block">原B%</span>
                        <input
                          type="number"
                          step={1}
                          min={1}
                          max={100}
                          value={Math.round(tier.legBAddRatio * 100)}
                          onChange={(e) => {
                            const v = parseFloat(e.target.value);
                            if (Number.isFinite(v) && v > 0 && v <= 100) {
                              updateTierField(tier.id, { legBAddRatio: v / 100 });
                            }
                          }}
                          className="w-full bg-slate-800 border border-slate-700 rounded px-1 py-0.5 text-white font-mono text-center"
                        />
                      </label>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {isAmplitudeDegraded && effectiveAmplitudeNotice ? (
              <div className="mt-1 rounded border border-amber-500/30 bg-amber-950/30 px-1.5 py-1 text-[9px] leading-snug text-amber-200">
                降级提示：{effectiveAmplitudeNotice}
              </div>
            ) : (
              <div className="mt-1 rounded border border-emerald-500/30 bg-emerald-950/25 px-1.5 py-1 text-[9px] leading-snug text-emerald-200 font-mono">
                实测波动率：LIVE {liveStatus.avg1hAmplitudePct.toFixed(2)}%
                {liveStatus.activeTierLabel
                  ? ` · ${liveStatus.activeTierLabel}`
                  : liveStatus.activeStepLabel
                    ? ` · ${liveStatus.activeStepLabel}`
                    : ''}
              </div>
            )}
          </div>

          <div className="text-[9px] text-slate-500 bg-slate-800/50 p-1.5 rounded leading-relaxed border border-slate-700/30">
            优先从现有持仓自动识别多空方向（无需手动选择），按 1H 振幅匹配对冲触发与止盈回调阈值，并与方案 1/2/4 严格互斥。
          </div>
        </div>
      )}
    </div>
  );
};

export interface HedgeProfitExitPanelProps {
  activeOption: HedgeExitSubOption | null;
  onSelectOption: (option: HedgeExitSubOption | null) => void;
  slotTotalAmountU: number;
  maxRounds: number;
  onChangeMaxRounds: (nextRounds: number) => void;
  detectedDirection: DirectionState;
}

/**
 * 独立可复用的「3. 防爆对冲盈利出局」面板组件（按 1 -> 2 -> 3 -> 4 顺序互斥切换）
 */
export const HedgeProfitExitPanel: React.FC<HedgeProfitExitPanelProps> = ({
  activeOption,
  onSelectOption,
  maxRounds,
  onChangeMaxRounds,
  detectedDirection,
}) => {
  const dirBadge = formatDirectionBadge(detectedDirection);

  const toggle = (opt: HedgeExitSubOption) => {
    const nextOption = activeOption === opt ? null : opt;
    if (activeOption === 'STAIRCASE_ANTI_LIQ' && nextOption !== 'STAIRCASE_ANTI_LIQ') {
      clearStaircaseBrowserCache();
    }
    onSelectOption(nextOption);
  };

  return (
    <div className="space-y-3 bg-slate-900/60 border border-slate-700/60 rounded-lg p-3 text-slate-200">
      <div className="text-xs font-bold text-red-400">3. 防爆对冲盈利出局（互斥选择）</div>

      <div className="space-y-2">
        <button
          type="button"
          onClick={() => toggle('HEDGE_PROFIT_CLEAR')}
          className={`w-full flex items-center justify-between px-3 py-2 rounded border text-xs transition-colors ${
            activeOption === 'HEDGE_PROFIT_CLEAR'
              ? 'bg-indigo-950/50 border-indigo-500 text-indigo-300 font-bold'
              : 'bg-slate-900 border-slate-700 text-slate-400'
          }`}
        >
          <span>1. 对冲盈利解套</span>
          <span>{activeOption === 'HEDGE_PROFIT_CLEAR' ? '已开启' : '关闭'}</span>
        </button>

        <button
          type="button"
          onClick={() => toggle('CALLBACK_PROFIT_CLEAR')}
          className={`w-full flex items-center justify-between px-3 py-2 rounded border text-xs transition-colors ${
            activeOption === 'CALLBACK_PROFIT_CLEAR'
              ? 'bg-amber-950/50 border-amber-500 text-amber-300 font-bold'
              : 'bg-slate-900 border-slate-700 text-slate-400'
          }`}
        >
          <span>2. 回调盈利清仓</span>
          <span>{activeOption === 'CALLBACK_PROFIT_CLEAR' ? '已开启' : '关闭'}</span>
        </button>

        <div
          className={`rounded border p-2.5 space-y-2 transition-colors ${
            activeOption === 'STAIRCASE_ANTI_LIQ'
              ? 'bg-cyan-950/30 border-cyan-500/70'
              : 'bg-slate-900 border-slate-700'
          }`}
        >
          <button
            type="button"
            onClick={() => toggle('STAIRCASE_ANTI_LIQ')}
            className="w-full flex items-center justify-between text-xs"
          >
            <span className="font-bold text-cyan-300">3. 阶梯防爆换仓循环</span>
            <span className="text-slate-300">
              {activeOption === 'STAIRCASE_ANTI_LIQ' ? '已开启' : '关闭'}
            </span>
          </button>

          {activeOption === 'STAIRCASE_ANTI_LIQ' && (
            <div className="space-y-2 pt-2 border-t border-slate-700/60">
              <div className="flex items-start gap-1.5 rounded border border-sky-500/40 bg-sky-950/30 px-2 py-1.5 text-[10px] leading-relaxed text-sky-200">
                <Activity size={12} className="mt-0.5 shrink-0 text-sky-400" />
                <span>
                  运行器已挂载（模拟盘闭环 + 服务端 `/api/staircase/*` 托管）。开启本项会互斥关闭方案 <strong>1 / 2 / 4</strong>；关闭或切换至其他方案时自动清理临时缓存与服务端状态。
                </span>
              </div>
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-slate-400">自动识别方向：</span>
                <span className={`px-2 py-0.5 rounded border text-[10px] font-bold ${dirBadge.cls}`}>
                  {dirBadge.label}
                </span>
              </div>

              <div className="text-[11px]">
                <span className="text-slate-400 block mb-1">MAX_ROUNDS (默认 2)</span>
                <input
                  type="number"
                  min={1}
                  max={20}
                  value={maxRounds}
                  onChange={(e) =>
                    onChangeMaxRounds(Math.max(1, parseInt(e.target.value, 10) || 2))
                  }
                  className="w-full px-2 py-1 rounded bg-slate-800 border border-slate-700 text-white font-mono"
                />
              </div>

              <div className="text-[10px] text-slate-400 font-mono">
                自动均分 4 次（按各币种自身主仓的 1/4 → 2/4 → 3/4 → 4/4）
              </div>
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={() => toggle('AMPUTATION')}
          className={`w-full flex items-center justify-between px-3 py-2 rounded border text-xs transition-colors ${
            activeOption === 'AMPUTATION'
              ? 'bg-purple-950/50 border-purple-500 text-purple-300 font-bold'
              : 'bg-slate-900 border-slate-700 text-slate-400'
          }`}
        >
          <span>4. 断臂求生</span>
          <span>{activeOption === 'AMPUTATION' ? '已开启' : '关闭'}</span>
        </button>
      </div>
    </div>
  );
};
