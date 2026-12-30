import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  DEFAULT_TIMEFRAMES,
  GOLDEN_SURGE_STATUS_EVENT,
  GoldenSurgeConfig,
  GoldenSurgeRuntimeStatus,
  normalizeTimeframe,
  readGoldenSurgeRuntimeStatus,
  sanitizeThresholdPct,
} from '../services/goldenSurgeEngine';

interface GoldenSurgeCardProps {
  config: GoldenSurgeConfig;
  onChange: (next: GoldenSurgeConfig) => void;
  strategyId?: string;
  /** 可选：自定义图标（未传时使用默认图标，方便与其它4张卡片图标风格对齐） */
  icon?: React.ReactNode;
}

export const GoldenSurgeCard: React.FC<GoldenSurgeCardProps> = ({
  config,
  onChange,
  strategyId,
  icon,
}) => {
  const cleanStrategyId = (strategyId || 'strat-1').trim() || 'strat-1';
  const [modalOpen, setModalOpen] = useState(false);
  const [draftConfig, setDraftConfig] = useState<GoldenSurgeConfig>(config);
  const [thresholdInput, setThresholdInput] = useState(String(config.thresholdPct ?? 3));
  const [customTfInput, setCustomTfInput] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [runtimeStatus, setRuntimeStatus] = useState<GoldenSurgeRuntimeStatus | null>(() =>
    readGoldenSurgeRuntimeStatus(cleanStrategyId)
  );

  useEffect(() => {
    setRuntimeStatus(readGoldenSurgeRuntimeStatus(cleanStrategyId));
    const onStatus = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (!detail || (detail.strategyId || 'strat-1') !== cleanStrategyId) return;
      setRuntimeStatus(detail.status ?? readGoldenSurgeRuntimeStatus(cleanStrategyId));
    };
    window.addEventListener(GOLDEN_SURGE_STATUS_EVENT, onStatus);
    return () => window.removeEventListener(GOLDEN_SURGE_STATUS_EVENT, onStatus);
  }, [cleanStrategyId]);

  useEffect(() => {
    if (modalOpen) {
      setDraftConfig(config);
      setThresholdInput(String(config.thresholdPct ?? 3));
      setCustomTfInput('');
      setErrorMsg(null);
    }
  }, [modalOpen, config]);

  const handleToggleSwitch = (e: React.MouseEvent) => {
    e.stopPropagation();
    onChange({ ...config, enabled: !config.enabled });
  };

  const handleOpenSettings = () => {
    setModalOpen(true);
  };

  const availableTimeframes = Array.from(
    new Set([...DEFAULT_TIMEFRAMES, ...draftConfig.timeframes])
  );

  const toggleDraftTimeframe = (tf: string) => {
    const exists = draftConfig.timeframes.includes(tf);
    const nextTfs = exists
      ? draftConfig.timeframes.filter((item) => item !== tf)
      : [...draftConfig.timeframes, tf];
    setDraftConfig({ ...draftConfig, timeframes: nextTfs });
  };

  const handleAddCustomTf = () => {
    const normalized = normalizeTimeframe(customTfInput);
    if (!normalized) {
      setErrorMsg('周期格式无效，示例：1m、5m、2h、4h');
      return;
    }
    setErrorMsg(null);
    if (!draftConfig.timeframes.includes(normalized)) {
      setDraftConfig({
        ...draftConfig,
        timeframes: [...draftConfig.timeframes, normalized],
      });
    }
    setCustomTfInput('');
  };

  const handleRemoveCustomTf = (tf: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setDraftConfig({
      ...draftConfig,
      timeframes: draftConfig.timeframes.filter((item) => item !== tf),
    });
  };

  const handleSaveModal = () => {
    const res = sanitizeThresholdPct(
      thresholdInput,
      draftConfig.minThresholdPct,
      draftConfig.maxThresholdPct
    );
    if (!res.valid) {
      setErrorMsg(res.error ?? '阈值无效');
      return;
    }
    onChange({
      ...draftConfig,
      thresholdPct: res.value,
    });
    setModalOpen(false);
  };

  const tfSummary =
    config.timeframes.length > 0 ? config.timeframes.join('/') : '未选周期';

  const compactStatusText = (() => {
    if (!config.enabled || !runtimeStatus) return null;
    if (runtimeStatus.candidateCount === 0 || !runtimeStatus.globalOpenEnabled || !runtimeStatus.runnerActive) {
      return runtimeStatus.stateLabel;
    }
    const maxStr =
      runtimeStatus.maxAbsChangePct !== null && runtimeStatus.maxChangeSymbol
        ? ` · 峰值 ${runtimeStatus.maxChangeSymbol} ${runtimeStatus.maxAbsChangePct >= 0 ? '+' : ''}${runtimeStatus.maxAbsChangePct.toFixed(2)}%`
        : '';
    return `${runtimeStatus.stateLabel} · ${runtimeStatus.candidateCount}币(K线 ${runtimeStatus.readyPairCount}/${runtimeStatus.totalPairCount})${maxStr}`;
  })();

  const modalNode =
    modalOpen && typeof document !== 'undefined'
      ? createPortal(
          <div
            className="fixed inset-0 z-[1000] flex items-center justify-center bg-black/70 p-4"
            onClick={() => setModalOpen(false)}
          >
            <div
              className="w-full max-w-md rounded-xl border border-slate-700 bg-slate-900 p-4 text-slate-100 shadow-xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between border-b border-slate-800 pb-2.5">
                <div className="text-sm font-semibold text-amber-300">
                  瞬时开仓 · 参数设置
                </div>
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="text-xs text-slate-400 hover:text-slate-200"
                >
                  关闭 ×
                </button>
              </div>

              <div className="mt-3 text-xs text-slate-400">
                涨幅 &gt; +X% 开多 · 跌幅 &ge; X% 开空 · 选中周期任一达标即开
              </div>

              {/* 启用状态 */}
              <div className="mt-3 flex items-center justify-between text-xs">
                <span className="text-slate-300">启用该策略模式</span>
                <button
                  type="button"
                  onClick={() =>
                    setDraftConfig({ ...draftConfig, enabled: !draftConfig.enabled })
                  }
                  className={`rounded-full px-3 py-1 font-medium ${
                    draftConfig.enabled
                      ? 'bg-amber-500 text-slate-950'
                      : 'bg-slate-700 text-slate-300'
                  }`}
                >
                  {draftConfig.enabled ? '已开启' : '已关闭'}
                </button>
              </div>

              {/* 触发阈值 */}
              <div className="mt-3 text-xs">
                <label className="block text-slate-300 mb-1">
                  触发阈值 (±%)（支持小数，如 2.5、3、5）
                </label>
                <input
                  type="number"
                  step="0.1"
                  min={draftConfig.minThresholdPct ?? 0.1}
                  max={draftConfig.maxThresholdPct ?? 50}
                  value={thresholdInput}
                  onChange={(e) => {
                    setThresholdInput(e.target.value);
                    setErrorMsg(null);
                  }}
                  className="w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-slate-100"
                />
              </div>

              {/* K线周期单选/多选 */}
              <div className="mt-3 text-xs">
                <div className="mb-1.5 text-slate-300">
                  K线周期（可单选/多选，任一触发即开仓）：
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {availableTimeframes.map((tf) => {
                    const active = draftConfig.timeframes.includes(tf);
                    const isCustom = !DEFAULT_TIMEFRAMES.includes(tf);
                    return (
                      <button
                        key={tf}
                        type="button"
                        onClick={() => toggleDraftTimeframe(tf)}
                        className={`inline-flex items-center gap-1 rounded px-2.5 py-1 border transition ${
                          active
                            ? 'border-amber-400 bg-amber-500/20 text-amber-200'
                            : 'border-slate-700 bg-slate-800/70 text-slate-400'
                        }`}
                      >
                        <span>{tf}</span>
                        {isCustom && (
                          <span
                            onClick={(e) => handleRemoveCustomTf(tf, e)}
                            title="移除周期"
                            className="ml-0.5 text-slate-400 hover:text-rose-400"
                          >
                            ×
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 自定义周期输入 */}
              <div className="mt-3 flex items-center gap-2 text-xs">
                <input
                  type="text"
                  value={customTfInput}
                  onChange={(e) => setCustomTfInput(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && handleAddCustomTf()}
                  placeholder="添加周期，如 1m、2h、4h"
                  className="flex-1 rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-slate-100"
                />
                <button
                  type="button"
                  onClick={handleAddCustomTf}
                  className="rounded border border-amber-500/30 bg-slate-800 px-3 py-1.5 text-amber-300 hover:bg-slate-700"
                >
                  + 添加周期
                </button>
              </div>

              {/* 内部开仓方向设置（可跟随筛选模式选择，也可多空双开/仅开多/仅开空） */}
              <div className="mt-3 text-xs">
                <div className="mb-1.5 text-slate-300">
                  开仓方向（可跟随“筛选模式选择”，也可内部指定）：
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  {(
                    [
                      { value: 'FOLLOW_FILTER', label: '跟随筛选模式选择' },
                      { value: 'BOTH', label: '可多可空（双开）' },
                      { value: 'LONG_ONLY', label: '仅开多' },
                      { value: 'SHORT_ONLY', label: '仅开空' },
                    ] as const
                  ).map((item) => {
                    const active = (draftConfig.directionMode ?? 'FOLLOW_FILTER') === item.value;
                    return (
                      <button
                        key={item.value}
                        type="button"
                        onClick={() =>
                          setDraftConfig({ ...draftConfig, directionMode: item.value })
                        }
                        className={`rounded px-2.5 py-1.5 text-left border transition ${
                          active
                            ? 'border-amber-400 bg-amber-500/20 text-amber-200 font-medium'
                            : 'border-slate-700 bg-slate-800/70 text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {runtimeStatus && config.enabled && (
                <div className="mt-3 rounded border border-slate-800 bg-slate-950/70 px-2.5 py-2 text-[11px] text-slate-300 space-y-0.5">
                  <div className="flex items-center justify-between">
                    <span className="text-amber-300 font-medium">运行状态：{runtimeStatus.stateLabel}</span>
                    <span className="text-slate-400">
                      WS {runtimeStatus.wsFrameCount} · REST补齐 {runtimeStatus.restSeededCount}
                    </span>
                  </div>
                  <div className="text-slate-400">
                    监听 {runtimeStatus.candidateCount} 币 · 当前K线就绪 {runtimeStatus.readyPairCount}/{runtimeStatus.totalPairCount}
                    {runtimeStatus.maxAbsChangePct !== null && runtimeStatus.maxChangeSymbol
                      ? ` · 近1分钟峰值 ${runtimeStatus.maxChangeSymbol} ${runtimeStatus.maxAbsChangePct >= 0 ? '+' : ''}${runtimeStatus.maxAbsChangePct.toFixed(2)}%`
                      : ''}
                  </div>
                  {runtimeStatus.lastRejectReason && (
                    <div className="text-amber-400/90 truncate">
                      最近拦截：{runtimeStatus.lastRejectReason}
                    </div>
                  )}
                </div>
              )}

              {errorMsg && (
                <div className="mt-2 text-xs text-rose-400">{errorMsg}</div>
              )}

              <div className="mt-4 flex justify-end gap-2 border-t border-slate-800 pt-3 text-xs">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="rounded bg-slate-800 px-3 py-1.5 text-slate-300 hover:bg-slate-700"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={handleSaveModal}
                  className="rounded bg-amber-500 px-3.5 py-1.5 font-medium text-slate-950 hover:bg-amber-400"
                >
                  保存设置
                </button>
              </div>
            </div>
          </div>,
          document.body
        )
      : null;

  return (
    <>
      {/* 与其它3个筛选卡片保持一致的 2×2 网格紧凑尺寸与布局 */}
      <div
        role="button"
        tabIndex={0}
        onClick={handleOpenSettings}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleOpenSettings();
          }
        }}
        title={compactStatusText ? `点击打开「瞬时开仓」参数设置 · ${compactStatusText}` : '点击打开「瞬时开仓」参数设置'}
        className={`flex flex-col justify-between p-2 rounded border text-left transition-colors cursor-pointer ${
          config.enabled
            ? 'bg-amber-950/30 border-amber-500/40 hover:border-amber-400/60'
            : 'bg-slate-800/50 border-slate-700/50 hover:border-amber-500/40'
        }`}
      >
        <div className="flex items-center justify-between gap-1">
          <div className="text-[10px] text-amber-400 font-bold flex items-center gap-1 min-w-0 truncate">
            <span className="shrink-0 text-amber-400">
              {icon ?? (
                <svg className="h-2.5 w-2.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                  <path d="M3 17l6-6 4 4 8-8" />
                  <path d="M17 7h4v4" />
                </svg>
              )}
            </span>
            <span className="truncate">瞬时开仓</span>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={config.enabled}
            aria-label="切换瞬时开仓"
            onClick={handleToggleSwitch}
            className={`w-7 h-3.5 rounded-full p-0.5 shrink-0 cursor-pointer transition-colors ${
              config.enabled ? 'bg-amber-500' : 'bg-slate-700'
            }`}
          >
            <div
              className={`w-2.5 h-2.5 bg-white rounded-full shadow transition-transform ${
                config.enabled ? 'translate-x-3.5' : ''
              }`}
            />
          </button>
        </div>

        <div className="text-[7px] text-amber-300/75 italic mt-1 leading-none truncate">
          ±{config.thresholdPct}% · {tfSummary} · 点击设置
        </div>
        {compactStatusText && (
          <div className="text-[7px] text-emerald-400/90 mt-0.5 leading-none truncate">
            {compactStatusText}
          </div>
        )}
      </div>

      {modalNode}
    </>
  );
};
