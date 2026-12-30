import React, { useEffect, useState } from 'react';
import { Layers, Compass, Info, AlertTriangle, Activity, RotateCcw } from 'lucide-react';
import { StopLossSettings } from '../../types';
import {
  DEFAULT_FOUR_TIER_VOLATILITY_CONFIG,
  buildTierRangeLabel,
  calcFourStepAmountFromTotal,
  clearStaircaseBrowserCache,
  formatPctClean,
  normalizeFourTierVolatilityConfig,
  normalizeLegBAddRatios,
  type AmplitudeSourceStatus,
  type DirectionState,
  type FixedManualStepConfig,
  type HedgeCycleState,
  type VolatilityMode,
  type VolatilityTierConfig,
  type VolatilityTierId,
} from '../../services/staircaseHedge/strategyEngine';
import {
  STAIRCASE_LIVE_STATE_STORAGE_KEY,
  STAIRCASE_SIM_STATE_STORAGE_KEY,
} from '../../services/staircaseHedge/simBridge';
import {
  clearApiRateLimit,
  isApiRateLimited,
  markApiRateLimited,
} from '../../src/utils/apiFetch';
import { EditableNumberInput } from '../common/EditableNumberInput';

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
      let isRealTrading = false;
      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          const rawSettings = window.localStorage.getItem('SAVIOR_SETTINGS');
          if (rawSettings) {
            const parsedSettings = JSON.parse(rawSettings);
            isRealTrading = Boolean(parsedSettings?.system?.realTrading);
          }
        }
      } catch {
        // 忽略损坏配置
      }

      if (!isRealTrading) {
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
        if (!cancelled) {
          applySnapshot(IDLE_STAIRCASE_SNAPSHOT);
        }
        return;
      }

      if (typeof document !== 'undefined' && document.hidden) return;
      if (isApiRateLimited('staircase-status')) {
        try {
          if (typeof window !== 'undefined' && window.localStorage) {
            const rawLive = window.localStorage.getItem(STAIRCASE_LIVE_STATE_STORAGE_KEY);
            if (rawLive) {
              const parsed = JSON.parse(rawLive) as Record<string, HedgeCycleState>;
              const liveSnap = summarizeCycleStates(parsed, 'SERVER');
              if (liveSnap.activeCount > 0 && !cancelled) {
                applySnapshot(liveSnap);
              }
            }
          }
        } catch {
          // 忽略损坏缓存
        }
        return;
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
        if (resp.status === 429) {
          markApiRateLimited('staircase-status', resp, 15000, 60000);
          return;
        }
        if (!resp.ok || cancelled) return;
        clearApiRateLimit('staircase-status');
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
          if (serverSnap.activeCount > 0) {
            applySnapshot(serverSnap);
            return;
          }
          try {
            if (typeof window !== 'undefined' && window.localStorage) {
              const rawLive = window.localStorage.getItem(STAIRCASE_LIVE_STATE_STORAGE_KEY);
              if (rawLive) {
                const parsed = JSON.parse(rawLive) as Record<string, HedgeCycleState>;
                const liveSnap = summarizeCycleStates(parsed, 'SERVER', data.config?.lastError ?? null);
                if (liveSnap.activeCount > 0 && !cancelled) {
                  applySnapshot(liveSnap);
                  return;
                }
              }
            }
          } catch {
            // 忽略损坏缓存
          }
          applySnapshot(serverSnap);
        }
      } catch {
        // 忽略网络中断或 abort
      }
    };

    const bootTimer = setTimeout(() => {
      if (!cancelled) void refresh();
    }, 2000);
    const timer = setInterval(() => {
      void refresh();
    }, 15000);

    return () => {
      cancelled = true;
      clearTimeout(bootTimer);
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
  const disableLegB = Boolean(settings.staircaseDisableLegB);
  const polledStatus = useStaircaseLiveStatus(enabled && !runtimeStatus);
  const liveStatus = runtimeStatus ?? polledStatus;

  const maxRounds = Math.max(1, Number(settings.staircaseMaxRounds ?? 3) || 3);
  const profitBufferPct =
    settings.staircaseProfitBufferPct !== undefined && Number.isFinite(Number(settings.staircaseProfitBufferPct))
      ? Math.max(0, Number(settings.staircaseProfitBufferPct))
      : 5;
  const twoLegProfitBufferPct =
    settings.staircaseTwoLegProfitBufferPct !== undefined && Number.isFinite(Number(settings.staircaseTwoLegProfitBufferPct))
      ? Math.max(0, Number(settings.staircaseTwoLegProfitBufferPct))
      : 1;
  const twoLegTier3RemainPct =
    settings.staircaseTwoLegTier3RemainPct !== undefined && Number.isFinite(Number(settings.staircaseTwoLegTier3RemainPct))
      ? Math.max(0, Number(settings.staircaseTwoLegTier3RemainPct))
      : 0.5;
  const hedgeProfitTargetPct =
    settings.staircaseHedgeProfitTargetPct !== undefined && Number.isFinite(Number(settings.staircaseHedgeProfitTargetPct))
      ? Math.max(0, Number(settings.staircaseHedgeProfitTargetPct))
      : 6;
  const hedgeDrawdownPct =
    settings.staircaseHedgeDrawdownPct !== undefined && Number.isFinite(Number(settings.staircaseHedgeDrawdownPct))
      ? Math.max(0, Number(settings.staircaseHedgeDrawdownPct))
      : 2;

  const effectiveTotalU =
    hasLiveSlotTotal && Number.isFinite(slotTotalAmountU) && slotTotalAmountU > 0 ? slotTotalAmountU : 0;
  const fourSteps = effectiveTotalU > 0 ? calcFourStepAmountFromTotal(effectiveTotalU) : null;
  const dirBadge = formatDirectionBadge(detectedDirection);

  const stepNum = (key: string, current: number, delta: number, min: number, decimals = 1) => {
    const next = Math.max(min, Number((current + delta).toFixed(decimals)));
    onChange(key, next);
  };

  const fourTierCfg = normalizeFourTierVolatilityConfig(settings.staircaseFourTierConfig);
  const globalLegBMultiplier = Number(
    (fourTierCfg.tiers[0]?.legBLossMultiplier ?? 1.8).toFixed(2)
  );

  const updateFourTierCfg = (next: typeof fourTierCfg) => {
    onChange('staircaseFourTierConfig', next);
  };

  const updateVolatilityMode = (mode: VolatilityMode) => {
    // 切换模式时完整保留 tiers 与 manualFixed 两套参数，不丢失状态
    updateFourTierCfg({
      ...fourTierCfg,
      mode,
      enabled: mode === 'AUTO_TIER',
    });
  };

  const updateLookbackBars = (bars: number) => {
    const safeBars = Math.min(200, Math.max(1, Math.floor(bars)));
    updateFourTierCfg({
      ...fourTierCfg,
      lookbackBars1H: safeBars,
    });
  };

  const updateGlobalLegBMultiplier = (mult: number) => {
    const safeMult = Number(Math.max(0.1, mult).toFixed(2));
    updateFourTierCfg({
      ...fourTierCfg,
      tiers: fourTierCfg.tiers.map((t) => ({
        ...t,
        legBLossMultiplier: safeMult,
      })),
    });
  };

  const updateTierField = (
    tierId: VolatilityTierId,
    patch: Partial<VolatilityTierConfig>
  ) => {
    updateFourTierCfg({
      ...fourTierCfg,
      tiers: fourTierCfg.tiers.map((t, idx) => {
        if (t.id !== tierId) return t;
        const merged = { ...t, ...patch };
        if (
          patch.minAvgAmplitude !== undefined ||
          patch.maxAvgAmplitude !== undefined ||
          patch.inclusiveMin !== undefined
        ) {
          merged.label = buildTierRangeLabel(
            (idx + 1) as 1 | 2 | 3 | 4,
            merged.minAvgAmplitude,
            merged.maxAvgAmplitude,
            merged.inclusiveMin
          );
        }
        return merged;
      }),
    });
  };

  const updateManualFixed = (patch: Partial<FixedManualStepConfig>) => {
    updateFourTierCfg({
      ...fourTierCfg,
      manualFixed: {
        ...fourTierCfg.manualFixed,
        ...patch,
      },
    });
  };

  const updateManualFixedLegBRatio = (roundIdx: 0 | 1 | 2 | 3, pctVal: number) => {
    const ratio = Math.min(1, Math.max(0.01, pctVal / 100));
    const nextRatios = normalizeLegBAddRatios(
      fourTierCfg.manualFixed.fixedLegBAddRatiosOfInitial,
      0.25
    );
    nextRatios[roundIdx] = Number(ratio.toFixed(4));
    updateManualFixed({
      fixedLegBAddRatiosOfInitial: nextRatios,
    });
  };

  const resetFourTierDefaults = () => {
    updateFourTierCfg(normalizeFourTierVolatilityConfig(DEFAULT_FOUR_TIER_VOLATILITY_CONFIG));
  };

  const resetSevenNodeDefaults = () => {
    onChange('staircaseHedgeProfitTargetPct', 6);
    onChange('staircaseProfitBufferPct', 5);
    onChange('staircaseTwoLegProfitBufferPct', 1);
    onChange('staircaseTwoLegTier3RemainPct', 0.5);
    onChange('staircaseHedgeDrawdownPct', 2);
    onChange('staircaseMaxRounds', 3);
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

          {/* 独立开关：关闭原仓位B（纯两仓模式，默认关闭） */}
          <div className={`rounded border px-2 py-1.5 space-y-1 transition-colors ${
            disableLegB
              ? 'bg-amber-950/35 border-amber-500/50'
              : 'bg-slate-950/60 border-slate-700/50'
          }`}>
            <div className="flex items-center justify-between gap-2">
              <span className={`text-[10px] font-bold ${disableLegB ? 'text-amber-300' : 'text-slate-300'}`}>
                关闭原仓位B（纯两仓模式）
              </span>
              <button
                type="button"
                onClick={() => onChange('staircaseDisableLegB', !disableLegB)}
                className={`w-8 h-4 rounded-full p-0.5 transition-colors cursor-pointer shrink-0 ${
                  disableLegB ? 'bg-amber-500' : 'bg-slate-700'
                }`}
                title="开启后仅保留原仓位A与防爆对冲仓（不开原仓位B）；默认关闭，保持原有三仓7节点模式不变"
              >
                <div
                  className={`w-3 h-3 bg-white rounded-full shadow transition-transform ${
                    disableLegB ? 'translate-x-4' : 'translate-x-0'
                  }`}
                />
              </button>
            </div>
            <div className="text-[9px] leading-relaxed text-slate-400">
              {disableLegB ? (
                <div className="space-y-1.5 text-amber-200/90">
                  <div className="space-y-0.5">
                    <div>• 统一按纯价格盈亏 %（无杠杆）判定 4 档闭环，跳过原 B 节点：</div>
                    <div>• 第 1 档（A&gt;对冲）：权重净收益率 % ≥ {twoLegProfitBufferPct}% → 平对冲、补 A 至原始开仓量、恢复普通仓位。</div>
                    <div>• 第 2 档（A=对冲，第2节点）：向 A 利好且 A 盈亏% ≥ 0% → 平对冲、确认后补 A 至原始开仓量、恢复普通仓位。</div>
                    <div>• 第 3 档（A&lt;对冲）：向 A 利好且对冲浮盈回落至 ≤ {twoLegTier3RemainPct}%（含 ≤0% 或 [-0.2%,+0.2%] 防跳空兜底）→ 平对冲并补足原 A。</div>
                    <div>• 第 4 档（A=0）：对冲盈利% ≥ {hedgeProfitTargetPct}% 且回调 ≥ {hedgeDrawdownPct}% → 清仓对冲、确认后新开等量 A（保留回原 A 价/≤0% 兜底，遵守最大 {maxRounds} 轮上限）。</div>
                  </div>
                  <div className="grid grid-cols-2 gap-2 pt-1 border-t border-amber-500/25">
                    <div>
                      <label className="text-[9px] text-amber-200 block mb-0.5">
                        第1档缓冲阈值 (%)
                      </label>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => stepNum('staircaseTwoLegProfitBufferPct', twoLegProfitBufferPct, -0.5, 0)}
                          className="px-1.5 py-0.5 bg-slate-900 hover:bg-slate-800 border border-amber-500/40 rounded text-[10px] text-amber-200 font-bold"
                          title="减少 0.5%"
                        >
                          -
                        </button>
                        <EditableNumberInput
                          min={0}
                          max={50}
                          step={0.5}
                          fallbackValue={1}
                          className="w-full min-w-0 bg-slate-900 border border-amber-500/40 rounded px-1 py-0.5 text-[11px] text-amber-300 font-mono font-bold text-center"
                          value={twoLegProfitBufferPct}
                          onValueChange={(v) => {
                            onChange('staircaseTwoLegProfitBufferPct', Math.max(0, v));
                          }}
                        />
                        <button
                          type="button"
                          onClick={() => stepNum('staircaseTwoLegProfitBufferPct', twoLegProfitBufferPct, 0.5, 0)}
                          className="px-1.5 py-0.5 bg-slate-900 hover:bg-slate-800 border border-amber-500/40 rounded text-[10px] text-amber-200 font-bold"
                          title="增加 0.5%"
                        >
                          +
                        </button>
                      </div>
                    </div>
                    <div>
                      <label className="text-[9px] text-amber-200 block mb-0.5">
                        第3档剩余盈利 (%)
                      </label>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => stepNum('staircaseTwoLegTier3RemainPct', twoLegTier3RemainPct, -0.1, 0, 1)}
                          className="px-1.5 py-0.5 bg-slate-900 hover:bg-slate-800 border border-amber-500/40 rounded text-[10px] text-amber-200 font-bold"
                          title="减少 0.1%"
                        >
                          -
                        </button>
                        <EditableNumberInput
                          min={0}
                          max={20}
                          step={0.1}
                          fallbackValue={0.5}
                          className="w-full min-w-0 bg-slate-900 border border-amber-500/40 rounded px-1 py-0.5 text-[11px] text-amber-300 font-mono font-bold text-center"
                          value={twoLegTier3RemainPct}
                          onValueChange={(v) => {
                            onChange('staircaseTwoLegTier3RemainPct', Math.max(0, v));
                          }}
                        />
                        <button
                          type="button"
                          onClick={() => stepNum('staircaseTwoLegTier3RemainPct', twoLegTier3RemainPct, 0.1, 0, 1)}
                          className="px-1.5 py-0.5 bg-slate-900 hover:bg-slate-800 border border-amber-500/40 rounded text-[10px] text-amber-200 font-bold"
                          title="增加 0.1%"
                        >
                          +
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              ) : (
                <span>默认关闭：保持现有三仓 7 节点模式（原仓位A + 对冲仓 + 原仓位B，缓冲 {profitBufferPct}%）完全不变。</span>
              )}
            </div>
          </div>

          {/* 9.6%清仓阈值 + 最大换仓轮次 */}
          <div className="bg-slate-950/60 border border-slate-700/50 rounded p-2 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] font-bold text-cyan-300">
                对冲清仓与换仓轮次设置
              </span>
              <button
                type="button"
                onClick={resetSevenNodeDefaults}
                className="flex items-center gap-1 text-[9px] text-slate-400 hover:text-cyan-300 border border-slate-700 hover:border-cyan-500/50 rounded px-1.5 py-0.5 transition-colors"
                title="恢复默认值：对冲盈利值6%、回调值2%、上限3轮及默认4档波动参数"
              >
                <RotateCcw size={9} /> 恢复默认
              </button>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="text-[10px] text-slate-400 block mb-1">
                  对冲仓位盈利值 (%)
                </label>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => stepNum('staircaseHedgeProfitTargetPct', hedgeProfitTargetPct, -0.5, 0)}
                    className="px-1.5 py-1 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded text-[10px] text-slate-200 font-bold"
                    title="减少 0.5%"
                  >
                    -
                  </button>
                  <EditableNumberInput
                    min={0}
                    max={500}
                    step={0.5}
                    fallbackValue={6}
                    className="w-full min-w-0 bg-slate-800 border border-slate-700 rounded px-1.5 py-1 text-xs text-cyan-300 font-mono font-bold text-center"
                    value={hedgeProfitTargetPct}
                    onValueChange={(v) => {
                      onChange('staircaseHedgeProfitTargetPct', Math.max(0, v));
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => stepNum('staircaseHedgeProfitTargetPct', hedgeProfitTargetPct, 0.5, 0)}
                    className="px-1.5 py-1 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded text-[10px] text-slate-200 font-bold"
                    title="增加 0.5%"
                  >
                    +
                  </button>
                </div>
                <span className="text-[9px] text-slate-500 block mt-0.5 leading-tight">
                  {disableLegB
                    ? `第4档(A=0)：对冲纯价格盈亏 ≥ ${hedgeProfitTargetPct}%`
                    : `9.6%后顺势延续：对冲收益率 ≥ ${hedgeProfitTargetPct}%`}
                </span>
              </div>

              <div>
                <label className="text-[10px] text-slate-400 block mb-1">
                  对冲仓位回调值 (%)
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
                  <EditableNumberInput
                    min={0}
                    max={100}
                    step={0.5}
                    fallbackValue={2}
                    className="w-full min-w-0 bg-slate-800 border border-slate-700 rounded px-1.5 py-1 text-xs text-cyan-300 font-mono font-bold text-center"
                    value={hedgeDrawdownPct}
                    onValueChange={(v) => {
                      onChange('staircaseHedgeDrawdownPct', Math.max(0, v));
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
                  盈利收益率自高点回调差值达 {hedgeDrawdownPct}% 清仓重开原A（如6%-4%=2%）
                </span>
              </div>
            </div>

            <div>
              <label className="text-[10px] text-slate-400 block mb-1">
                最大换仓轮次 (MAX_ROUNDS)
              </label>
              <EditableNumberInput
                min={1}
                max={20}
                step={1}
                integer
                fallbackValue={3}
                className="w-full bg-slate-800 border border-slate-700 rounded px-2 py-1 text-xs text-white font-bold text-center"
                value={Number.isNaN(settings.staircaseMaxRounds) ? null : maxRounds}
                onValueChange={(v) => {
                  onChange('staircaseMaxRounds', Math.max(1, v));
                }}
              />
              <span className="text-[9px] text-slate-500 block mt-0.5">
                默认 3 轮，达上限自动收官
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

          {/* 近 N 根 1H 平均振幅：智能匹配（4档动态） vs 手动固定参数 */}
          <div className="bg-slate-950/60 border border-cyan-500/30 rounded p-2 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <div className="flex items-center gap-1 text-[10px] font-bold text-cyan-300">
                <Info size={10} className="text-cyan-400" />
                <span>波动参数模式</span>
              </div>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={resetFourTierDefaults}
                  className="text-[9px] text-slate-400 hover:text-cyan-300 border border-slate-700 rounded px-1.5 py-0.5"
                  title="一键恢复默认 4 档（2% / 3% / 4% / 5%，倍数 1.8，12根1H）及手动固定默认值"
                >
                  恢复默认
                </button>
              </div>
            </div>

            {/* 模式切换开关（保留各自参数配置，不丢状态） */}
            <div className="grid grid-cols-2 gap-1 bg-slate-900/90 p-0.5 rounded border border-slate-700/60">
              <button
                type="button"
                onClick={() => updateVolatilityMode('AUTO_TIER')}
                className={`text-[9px] font-bold py-1 px-1.5 rounded transition-colors ${
                  fourTierCfg.mode === 'AUTO_TIER'
                    ? 'bg-cyan-600/35 border border-cyan-400/60 text-cyan-100'
                    : 'text-slate-400 hover:text-slate-200 border border-transparent'
                }`}
              >
                智能匹配（4档动态）
              </button>
              <button
                type="button"
                onClick={() => updateVolatilityMode('FIXED_MANUAL')}
                className={`text-[9px] font-bold py-1 px-1.5 rounded transition-colors ${
                  fourTierCfg.mode === 'FIXED_MANUAL'
                    ? 'bg-amber-600/35 border border-amber-400/60 text-amber-100'
                    : 'text-slate-400 hover:text-slate-200 border border-transparent'
                }`}
              >
                手动固定参数
              </button>
            </div>

            {/* 1H 均幅统计 K 线根数 */}
            <div className="flex items-center justify-between gap-2 text-[9px] text-slate-400">
              <span>1H 均幅统计周期（默认 12 根）</span>
              <div className="flex items-center gap-1">
                <EditableNumberInput
                  step={1}
                  min={1}
                  max={200}
                  integer
                  value={fourTierCfg.lookbackBars1H}
                  onValueChange={(v) => {
                    if (Number.isFinite(v) && v >= 1) {
                      updateLookbackBars(v);
                    }
                  }}
                  className="w-14 bg-slate-800 border border-slate-700 rounded px-1 py-0.5 text-cyan-300 font-mono text-center"
                />
                <span className="text-slate-500">根</span>
              </div>
            </div>

            {fourTierCfg.mode === 'AUTO_TIER' ? (
              <>
                <div className="flex items-center justify-between gap-2 text-[9px] text-slate-400">
                  <span>固定 B 触发倍数（默认 1.8 倍）</span>
                  <div className="flex items-center gap-1">
                    <EditableNumberInput
                      step={0.1}
                      min={0.1}
                      value={globalLegBMultiplier}
                      onValueChange={(v) => {
                        if (Number.isFinite(v) && v > 0) {
                          updateGlobalLegBMultiplier(v);
                        }
                      }}
                      className="w-14 bg-slate-800 border border-cyan-500/40 rounded px-1 py-0.5 text-cyan-300 font-mono text-center"
                    />
                    <span className="text-slate-500">倍</span>
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 pt-0.5 border-t border-slate-800/70">
                  <span className="text-[9px] font-bold text-cyan-300">
                    {fourTierCfg.lookbackBars1H}根1H均幅 4档动态参数
                  </span>
                  <span className="text-[8px] text-slate-500">区间/步长/B倍数可改</span>
                </div>

                <div className="space-y-1.5 text-[9px] font-mono">
                  {fourTierCfg.tiers.map((tier, idx) => {
                    const effectiveMult = globalLegBMultiplier;
                    const legBPct = tier.cutAndHedgeStepLossRatio * effectiveMult * 100;
                    const legBRatios = normalizeLegBAddRatios(tier.legBAddRatios, tier.legBAddRatio);
                    const isActive = liveStatus.activeTierLabel === tier.label;
                    const isTier4 = idx === 3 || tier.id === 'TIER_4_EXTREME';
                    return (
                      <div
                        key={tier.id}
                        className={`rounded border p-1.5 space-y-1 ${
                          isActive
                            ? 'bg-cyan-950/50 border-cyan-500/50 text-cyan-100'
                            : 'bg-slate-900/75 border-slate-700/50 text-slate-300'
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-1">
                          <div className="flex items-center gap-1">
                            <span className={`font-bold ${isActive ? 'text-cyan-200' : 'text-cyan-300'}`}>
                              第{idx + 1}档
                            </span>
                            {isTier4 ? (
                              <div className="flex items-center gap-0.5 text-slate-400">
                                <span>&gt;</span>
                                <EditableNumberInput
                                  step={0.1}
                                  min={0}
                                  value={Number((tier.minAvgAmplitude * 100).toFixed(2))}
                                  onValueChange={(v) => {
                                    if (Number.isFinite(v) && v >= 0) {
                                      updateTierField(tier.id, {
                                        minAvgAmplitude: v / 100,
                                        maxAvgAmplitude: null,
                                      });
                                    }
                                  }}
                                  className="w-12 bg-slate-800 border border-slate-700 rounded px-1 py-0.5 text-white text-center"
                                />
                                <span>%</span>
                              </div>
                            ) : (
                              <div className="flex items-center gap-0.5 text-slate-400">
                                <EditableNumberInput
                                  step={0.1}
                                  min={0}
                                  value={Number((tier.minAvgAmplitude * 100).toFixed(2))}
                                  onValueChange={(v) => {
                                    if (Number.isFinite(v) && v >= 0) {
                                      updateTierField(tier.id, { minAvgAmplitude: v / 100 });
                                    }
                                  }}
                                  className="w-12 bg-slate-800 border border-slate-700 rounded px-1 py-0.5 text-white text-center"
                                />
                                <span>%~</span>
                                <EditableNumberInput
                                  step={0.1}
                                  min={0}
                                  allowEmpty
                                  value={
                                    tier.maxAvgAmplitude === null
                                      ? null
                                      : Number((tier.maxAvgAmplitude * 100).toFixed(2))
                                  }
                                  onEmptyCommit={() =>
                                    updateTierField(tier.id, { maxAvgAmplitude: null })
                                  }
                                  onValueChange={(v) => {
                                    if (Number.isFinite(v) && v >= 0) {
                                      updateTierField(tier.id, { maxAvgAmplitude: v / 100 });
                                    }
                                  }}
                                  className="w-12 bg-slate-800 border border-slate-700 rounded px-1 py-0.5 text-white text-center"
                                />
                                <span>%</span>
                              </div>
                            )}
                          </div>

                          <div className="flex items-center gap-1">
                            <span className="text-slate-400">步长</span>
                            <EditableNumberInput
                              step={0.1}
                              min={0.1}
                              value={Number((tier.cutAndHedgeStepLossRatio * 100).toFixed(2))}
                              onValueChange={(v) => {
                                if (Number.isFinite(v) && v > 0) {
                                  updateTierField(tier.id, { cutAndHedgeStepLossRatio: v / 100 });
                                }
                              }}
                              className="w-12 bg-slate-800 border border-cyan-500/40 rounded px-1 py-0.5 text-cyan-300 text-center"
                            />
                            <span className="text-slate-400">%</span>
                          </div>
                        </div>

                        <div className="flex items-center justify-between text-[8px] text-slate-400 pt-0.5 border-t border-slate-800/70">
                          <span className="text-cyan-300 font-semibold">
                            B触发 {formatPctClean(legBPct)}% ({formatPctClean(tier.cutAndHedgeStepLossRatio * 100)}%×{formatPctClean(effectiveMult)})
                          </span>
                          <span>
                            只读比例：砍{Math.round(tier.cutRatio * 100)}% · 冲{Math.round(tier.hedgeOpenRatio * 100)}% · 原B({legBRatios.map((r) => Math.round(r * 100)).join('/')})%
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>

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
              </>
            ) : (
              (() => {
                const mf = fourTierCfg.manualFixed;
                const bRatios = normalizeLegBAddRatios(mf.fixedLegBAddRatiosOfInitial, 0.25);
                const fixedStepPct = mf.fixedLossStepPct;
                const fixedBTriPct = fixedStepPct * mf.fixedLegBTriggerMultiplier;
                const fixedBOffsetPct = (mf.fixedLegBTriggerMultiplier - 1) * fixedStepPct;
                const nodePreview = [
                  fixedStepPct,
                  fixedBTriPct,
                  fixedStepPct * 2,
                  fixedStepPct * 2 + fixedBOffsetPct,
                  fixedStepPct * 3,
                  fixedStepPct * 3 + fixedBOffsetPct,
                  fixedStepPct * 4,
                  fixedStepPct * 4 + fixedBOffsetPct,
                ];
                return (
                  <div className="space-y-1.5 pt-1 border-t border-amber-500/20 text-[9px]">
                    <div className="flex items-center justify-between text-amber-300 font-bold">
                      <span>手动固定执行参数（不随均幅跳档）</span>
                      <span className="font-mono text-amber-200">
                        B触发={formatPctClean(fixedBTriPct)}%
                      </span>
                    </div>
                    <div className="grid grid-cols-4 gap-1">
                      <label className="space-y-0.5">
                        <span className="text-slate-500 block">固定步长%</span>
                        <EditableNumberInput
                          step={0.1}
                          min={0.1}
                          value={Number(mf.fixedLossStepPct.toFixed(2))}
                          onValueChange={(v) => {
                            if (Number.isFinite(v) && v > 0) {
                              updateManualFixed({ fixedLossStepPct: v });
                            }
                          }}
                          className="w-full bg-slate-800 border border-amber-500/40 rounded px-1 py-0.5 text-amber-200 font-mono text-center"
                        />
                      </label>
                      <label className="space-y-0.5">
                        <span className="text-slate-500 block">B倍数</span>
                        <EditableNumberInput
                          step={0.1}
                          min={0.1}
                          value={mf.fixedLegBTriggerMultiplier}
                          onValueChange={(v) => {
                            if (Number.isFinite(v) && v > 0) {
                              updateManualFixed({ fixedLegBTriggerMultiplier: v });
                            }
                          }}
                          className="w-full bg-slate-800 border border-amber-500/40 rounded px-1 py-0.5 text-amber-200 font-mono text-center"
                        />
                      </label>
                      <label className="space-y-0.5">
                        <span className="text-slate-500 block">砍仓%</span>
                        <EditableNumberInput
                          step={1}
                          min={1}
                          max={100}
                          value={Math.round(mf.fixedCutRatioOfInitial * 100)}
                          onValueChange={(v) => {
                            if (Number.isFinite(v) && v > 0 && v <= 100) {
                              updateManualFixed({ fixedCutRatioOfInitial: v / 100 });
                            }
                          }}
                          className="w-full bg-slate-800 border border-slate-700 rounded px-1 py-0.5 text-white font-mono text-center"
                        />
                      </label>
                      <label className="space-y-0.5">
                        <span className="text-slate-500 block">对冲%</span>
                        <EditableNumberInput
                          step={1}
                          min={1}
                          max={100}
                          value={Math.round(mf.fixedHedgeOpenRatioOfInitial * 100)}
                          onValueChange={(v) => {
                            if (Number.isFinite(v) && v > 0 && v <= 100) {
                              updateManualFixed({ fixedHedgeOpenRatioOfInitial: v / 100 });
                            }
                          }}
                          className="w-full bg-slate-800 border border-slate-700 rounded px-1 py-0.5 text-white font-mono text-center"
                        />
                      </label>
                    </div>
                    <div className="grid grid-cols-4 gap-1">
                      {([0, 1, 2, 3] as const).map((rIdx) => (
                        <label key={rIdx} className="space-y-0.5">
                          <span className="text-slate-500 block">固定原B第{rIdx + 1}轮%</span>
                          <EditableNumberInput
                            step={1}
                            min={1}
                            max={100}
                            value={Math.round(bRatios[rIdx] * 100)}
                            onValueChange={(v) => {
                              if (Number.isFinite(v) && v > 0 && v <= 100) {
                                updateManualFixedLegBRatio(rIdx, v);
                              }
                            }}
                            className="w-full bg-slate-800 border border-slate-700 rounded px-1 py-0.5 text-emerald-300 font-mono text-center"
                          />
                        </label>
                      ))}
                    </div>
                    <div className="rounded border border-amber-500/25 bg-amber-950/20 px-1.5 py-1 text-[8px] font-mono text-amber-100/90 leading-snug">
                      8节点阈值预览（无杠杆价格跌幅%，最多4轮砍冲）：
                      {nodePreview.map((p, idx) => `N${idx + 1}:-${formatPctClean(p)}%`).join(' / ')}
                    </div>
                  </div>
                );
              })()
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
                <span className="text-slate-400 block mb-1">MAX_ROUNDS (默认 3)</span>
                <EditableNumberInput
                  min={1}
                  max={20}
                  step={1}
                  integer
                  fallbackValue={3}
                  value={maxRounds}
                  onValueChange={(v) => onChangeMaxRounds(Math.max(1, v))}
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
