import React from 'react';
import { Layers, Compass, Info } from 'lucide-react';
import { StopLossSettings } from '../../types';
import {
  AMPLITUDE_STEP_TABLE,
  calcFourStepAmountFromTotal,
  type DirectionState,
} from '../../services/staircaseHedge/strategyEngine';

export type HedgeExitSubOption =
  | 'HEDGE_PROFIT_CLEAR'
  | 'CALLBACK_PROFIT_CLEAR'
  | 'STAIRCASE_ANTI_LIQ'
  | 'AMPUTATION';

export interface StaircaseHedgeOptionCardProps {
  settings: StopLossSettings;
  onChange: (key: string, value: unknown) => void;
  toggleFeature: (feature: keyof StopLossSettings) => void;
  slotTotalAmountU?: number;
  hasLiveSlotTotal?: boolean;
  detectedDirection?: DirectionState;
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
}) => {
  const enabled = Boolean(settings.staircaseAntiLiqEnabled);
  const maxRounds = Math.max(1, Number(settings.staircaseMaxRounds ?? 2) || 2);
  const effectiveTotalU =
    Number.isFinite(slotTotalAmountU) && slotTotalAmountU > 0 ? slotTotalAmountU : 100;
  const fourSteps = calcFourStepAmountFromTotal(effectiveTotalU);
  const dirBadge = formatDirectionBadge(detectedDirection);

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

          {/* 槽位总额自动分 4 次计算 + 最大换仓轮次 */}
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="text-[10px] text-slate-500 block mb-1">
                当前槽位总额 (U)
              </label>
              <div className="w-full bg-slate-900/90 border border-slate-700 rounded px-2 py-1 text-xs text-cyan-300 font-mono">
                {effectiveTotalU.toFixed(2)} U
              </div>
              <span className="text-[9px] text-slate-500 block mt-0.5">
                {hasLiveSlotTotal
                  ? '已按当前活跃槽位总额自动均分 4 次（100U 仅作参考）'
                  : '暂无活跃持仓，暂按 100U 示例参考均分 4 次'}
              </span>
            </div>

            <div>
              <label className="text-[10px] text-slate-500 block mb-1">
                最大换仓轮次 (MAX_ROUNDS)
              </label>
              <input
                type="number"
                min={1}
                max={20}
                step={1}
                className="w-full bg-slate-800 border border-slate-700 rounded px-2 py-1 text-xs text-white font-bold"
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
              4 阶自动均分额度（按当前槽位总额 / 4）：
            </div>
            <div className="grid grid-cols-4 gap-1 text-center font-mono text-[10px]">
              {fourSteps.map((amt, idx) => (
                <div
                  key={idx}
                  className="bg-slate-800/80 border border-slate-700/60 rounded py-1 text-cyan-300"
                >
                  <div className="text-[9px] text-slate-500">第{idx + 1}阶</div>
                  <div>{amt.toFixed(2)}U</div>
                </div>
              ))}
            </div>
          </div>

          {/* 1H 振幅档位表说明 */}
          <div className="bg-slate-800/40 border border-slate-700/30 rounded p-1.5 space-y-1">
            <div className="text-[9px] text-slate-400 flex items-center gap-1 font-semibold">
              <Info size={10} className="text-cyan-400" /> 1H 平均振幅自适应档位表
            </div>
            <div className="space-y-0.5 text-[9px] text-slate-400 font-mono">
              {AMPLITUDE_STEP_TABLE.map((row) => (
                <div key={row.step} className="flex items-center justify-between gap-1">
                  <span className="text-slate-300">{row.label}</span>
                  <span>
                    触发-{row.triggerLossPct}% / 止盈+{row.hedgeTpPct}% / 回撤
                    {row.profitPullbackPct}%
                  </span>
                </div>
              ))}
            </div>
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
  slotTotalAmountU,
  maxRounds,
  onChangeMaxRounds,
  detectedDirection,
}) => {
  const safeTotal =
    Number.isFinite(slotTotalAmountU) && slotTotalAmountU > 0 ? slotTotalAmountU : 100;
  const fourSteps = calcFourStepAmountFromTotal(safeTotal);
  const dirBadge = formatDirectionBadge(detectedDirection);

  const toggle = (opt: HedgeExitSubOption) => {
    onSelectOption(activeOption === opt ? null : opt);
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
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-slate-400">自动识别方向：</span>
                <span className={`px-2 py-0.5 rounded border text-[10px] font-bold ${dirBadge.cls}`}>
                  {dirBadge.label}
                </span>
              </div>

              <div className="grid grid-cols-2 gap-2 text-[11px]">
                <div>
                  <span className="text-slate-400 block mb-1">当前槽位总额 (U)</span>
                  <div className="px-2 py-1 rounded bg-slate-950 border border-slate-700 font-mono text-cyan-300">
                    {safeTotal.toFixed(2)} U
                  </div>
                </div>
                <div>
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
              </div>

              <div className="text-[10px] text-slate-400 font-mono">
                自动均分 4 次（100U 仅作参考）：{fourSteps.map((v) => `${v.toFixed(2)}U`).join(' / ')}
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
