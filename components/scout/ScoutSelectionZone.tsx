import React, { useEffect, useState } from 'react';
import {
  ArrowRight,
  ChevronDown,
  ChevronUp,
  Coins,
  Eye,
  KeyRound,
  Pause,
  Pencil,
  Play,
  RefreshCw,
  Save,
  Search,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  Star,
  Unlink,
} from 'lucide-react';
import {
  CopySignalPersistedState,
  ScoutAccountConfig,
} from '../../src/copySignal/copySignalTypes';
import { SystemSettings } from '../../types';
import {
  RadarViewTab,
  TraderLivePositionsDrawer,
} from '../LeadTraderSearchModal';
import {
  DEFAULT_EXTRA_CONFIG,
  getBoundLeadTraderDisplay,
  MonitorSnapshotData,
  MonitorTaskStatusData,
  resolveHiddenApiChannelDisplay,
  ScoutProExtraConfig,
} from '../ScoutConfigPanel';
import { ScoutLicenseStatusData, ScoutTier } from '../TierAndActivationModal';
import {
  SCOUT_FAVORITE_TRADERS_UPDATED_EVENT,
  loadFavoriteTraders,
} from './scoutFavoritesStorage';
import {
  AddPositionPolicy,
  formatMainControlSummary,
  formatOpenParamsSummary,
  getDefaultVirtualCapitalByExchange,
  InitialPositionPolicy,
  MainAccountControlConfig,
  MainBufferMode,
  MultiScoutConflictMode,
  resolveScoutVirtualCapitalUsdt,
  ReverseSignalPolicy,
  sanitizeMainAccountControl,
  sanitizeScoutOpenParams,
  ScoutLeverageMode,
  ScoutMarginMode,
  ScoutOpenParamsConfig,
  ScoutOpenSizingMode,
  ScoutOrderType,
} from './scoutOpenParamsStorage';
import { ScoutOpenParamsModal } from './ScoutOpenParamsModal';
import { ScoutTermTooltip } from './ScoutTermTooltip';

export interface ScoutSelectionZoneProps {
  storeState: CopySignalPersistedState;
  proExtrasMap: Record<string, ScoutProExtraConfig>;
  activeScout: ScoutAccountConfig;
  activeExtra: ScoutProExtraConfig;
  monitorSnapshot: MonitorSnapshotData | null;
  maxSimScouts: number;
  globalOpenParams: ScoutOpenParamsConfig;
  mainControl: MainAccountControlConfig;
  systemSettings?: SystemSettings;
  licenseStatus: ScoutLicenseStatusData | null;
  antiLiqUnlocked: boolean;
  isGraduating: boolean;
  onSelectScoutId: (scoutId: string) => void;
  onOpenSearchModal: (initialTab?: RadarViewTab) => void;
  onGoToInfraZone: () => void;
  onGoToExecutionZone: () => void;
  onOpenTierModal: (tier?: ScoutTier, antiLiqAddon?: boolean) => void;
  onSaveGlobalOpenParams: (next: ScoutOpenParamsConfig) => void;
  onSaveMainControl: (next: MainAccountControlConfig) => void;
  onSaveScoutOpenParams: (
    scout: ScoutAccountConfig,
    customParams: ScoutOpenParamsConfig | null
  ) => void;
  onStartSimulation: (scout: ScoutAccountConfig) => void;
  onPauseSimulation: (scout: ScoutAccountConfig) => void;
  onConfirmStartLive: (
    scout: ScoutAccountConfig,
    customParams: ScoutOpenParamsConfig | null
  ) => Promise<boolean> | boolean;
  onStopLive: (scout: ScoutAccountConfig) => void;
  onSwitchLiveToSim: (scout: ScoutAccountConfig) => Promise<void> | void;
  onUpdateVirtualCapital: (scout: ScoutAccountConfig, capitalUsdt: number) => void;
  onUnassignScout: (scout: ScoutAccountConfig) => void;
}

export const ScoutSelectionZone: React.FC<ScoutSelectionZoneProps> = ({
  storeState,
  proExtrasMap,
  activeScout,
  monitorSnapshot,
  maxSimScouts,
  globalOpenParams,
  mainControl,
  systemSettings,
  licenseStatus,
  antiLiqUnlocked,
  isGraduating,
  onSelectScoutId,
  onOpenSearchModal,
  onGoToInfraZone,
  onGoToExecutionZone,
  onOpenTierModal,
  onSaveGlobalOpenParams,
  onSaveMainControl,
  onSaveScoutOpenParams,
  onStartSimulation,
  onPauseSimulation,
  onConfirmStartLive,
  onStopLive,
  onSwitchLiveToSim,
  onUpdateVirtualCapital,
  onUnassignScout,
}) => {
  const [favoriteCount, setFavoriteCount] = useState<number>(
    () => loadFavoriteTraders().length
  );

  // 1A. 「跟单号实盘开仓统一默认」折叠状态 & 表单草稿（默认折叠为一行摘要）
  const [defaultsExpanded, setDefaultsExpanded] = useState<boolean>(false);
  const [defaultsDraft, setDefaultsDraft] = useState<ScoutOpenParamsConfig>(() => ({
    ...globalOpenParams,
  }));
  const [defaultsDirty, setDefaultsDirty] = useState<boolean>(false);

  // 1B. 「主账号实盘开仓总控」折叠状态 & 表单草稿（默认折叠为一行摘要）
  const [mainCtrlExpanded, setMainCtrlExpanded] = useState<boolean>(false);
  const [mainCtrlDraft, setMainCtrlDraft] = useState<MainAccountControlConfig>(() => ({
    ...mainControl,
  }));
  const [mainCtrlDirty, setMainCtrlDirty] = useState<boolean>(false);

  // 2. 持仓展开状态（按 scoutId）
  const [expandedPositionsMap, setExpandedPositionsMap] = useState<Record<string, boolean>>({});

  // 3. 模拟初始本金行内编辑状态
  const [editingCapitalScoutId, setEditingCapitalScoutId] = useState<string | null>(null);
  const [capitalDraftValue, setCapitalDraftValue] = useState<string>('');

  // 4. 独立开仓参数 / 实盘跟单确认弹窗状态
  const [paramsModalState, setParamsModalState] = useState<{
    isOpen: boolean;
    mode: 'PARAMS_EDIT' | 'LIVE_CONFIRM';
    scoutId: string;
  }>({
    isOpen: false,
    mode: 'PARAMS_EDIT',
    scoutId: '',
  });

  // 5. 实盘运行中切回模拟二次确认弹窗
  const [confirmLiveToSimScout, setConfirmLiveToSimScout] =
    useState<ScoutAccountConfig | null>(null);
  const [isSwitchingLiveToSim, setIsSwitchingLiveToSim] = useState<boolean>(false);

  useEffect(() => {
    const syncCount = () => setFavoriteCount(loadFavoriteTraders().length);
    window.addEventListener(SCOUT_FAVORITE_TRADERS_UPDATED_EVENT, syncCount);
    window.addEventListener('storage', syncCount);
    return () => {
      window.removeEventListener(SCOUT_FAVORITE_TRADERS_UPDATED_EVENT, syncCount);
      window.removeEventListener('storage', syncCount);
    };
  }, []);

  useEffect(() => {
    if (!defaultsDirty) {
      setDefaultsDraft({ ...globalOpenParams });
    }
  }, [globalOpenParams, defaultsDirty]);

  useEffect(() => {
    if (!mainCtrlDirty) {
      setMainCtrlDraft({ ...mainControl });
    }
  }, [mainControl, mainCtrlDirty]);

  const updateDefaultsDraft = (patch: Partial<ScoutOpenParamsConfig>) => {
    setDefaultsDraft((prev) => ({ ...prev, ...patch }));
    setDefaultsDirty(true);
  };

  const handleSaveDefaultsClick = () => {
    const cleaned = sanitizeScoutOpenParams(defaultsDraft, globalOpenParams);
    onSaveGlobalOpenParams(cleaned);
    setDefaultsDraft(cleaned);
    setDefaultsDirty(false);
  };

  const updateMainCtrlDraft = (patch: Partial<MainAccountControlConfig>) => {
    setMainCtrlDraft((prev) => ({ ...prev, ...patch }));
    setMainCtrlDirty(true);
  };

  const handleSaveMainCtrlClick = () => {
    const cleaned = sanitizeMainAccountControl(mainCtrlDraft, mainControl);
    onSaveMainControl(cleaned);
    setMainCtrlDraft(cleaned);
    setMainCtrlDirty(false);
  };

  const getScoutExtra = (scout: ScoutAccountConfig): ScoutProExtraConfig => {
    const saved = proExtrasMap[scout.id];
    const inferredExchange: 'OKX' | 'BINANCE' =
      scout.exchange === 'OKX' ? 'OKX' : 'BINANCE';
    const inferredMode =
      scout.exchange === 'BINANCE_LEAD' || (!scout.apiKey && !scout.apiSecret)
        ? 'PUBLIC_DIRECT'
        : 'HIDDEN_API';
    return {
      ...DEFAULT_EXTRA_CONFIG,
      uiExchange: inferredExchange,
      connectionMode: inferredMode,
      ...saved,
    };
  };

  const isScoutAssigned = (scout: ScoutAccountConfig, extra: ScoutProExtraConfig): boolean => {
    const { leadTraderId, leadTraderName } = getBoundLeadTraderDisplay(scout, extra);
    return Boolean(
      extra.boundTrader ||
        leadTraderId ||
        leadTraderName ||
        (extra.connectionMode === 'HIDDEN_API' && scout.apiKey.trim())
    );
  };

  const assignedScouts = storeState.scouts.filter((s) =>
    isScoutAssigned(s, getScoutExtra(s))
  );
  const unassignedScouts = storeState.scouts.filter(
    (s) => !isScoutAssigned(s, getScoutExtra(s))
  );

  const modalScout =
    storeState.scouts.find((s) => s.id === paramsModalState.scoutId) || null;
  const modalExtra = modalScout ? getScoutExtra(modalScout) : null;

  const maxSlotsDisplay = Math.min(8, maxSimScouts >= 999 ? 8 : maxSimScouts);

  return (
    <div className="flex-1 overflow-y-auto overflow-x-hidden p-4 sm:p-5 space-y-4 custom-scrollbar">
      {/* =================================================================== */}
      {/* 一、两个顶部可折叠紧凑设置卡片（跟单号默认 + 主账号总控）                */}
      {/* =================================================================== */}
      <div className="space-y-2.5">
        {/* 卡片 A：跟单号实盘开仓统一默认 (Single-Scout Default) */}
        <section className="rounded-2xl bg-slate-950/90 border border-slate-800 overflow-hidden">
          <div className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 bg-slate-950">
            <button
              type="button"
              onClick={() => setDefaultsExpanded((prev) => !prev)}
              className="flex items-center gap-2 text-left min-w-0 flex-1 cursor-pointer group"
            >
              <span className="text-xs sm:text-sm font-black text-white flex items-center gap-1.5 flex-wrap">
                <span>⚙️ 跟单号实盘开仓统一默认：</span>
                <span className="font-mono text-cyan-300 font-bold">
                  {formatOpenParamsSummary(globalOpenParams)}
                </span>
                {defaultsDirty && (
                  <span className="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-500/45 text-[10px] text-amber-300">
                    有未保存修改
                  </span>
                )}
              </span>
            </button>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setDefaultsExpanded((prev) => !prev)}
                className="px-3 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-[11px] font-bold text-indigo-300 flex items-center gap-1 cursor-pointer transition-colors"
              >
                {defaultsExpanded ? (
                  <>
                    收起 <ChevronUp size={13} />
                  </>
                ) : (
                  <>
                    [展开修改] <ChevronDown size={13} />
                  </>
                )}
              </button>
            </div>
          </div>

          {defaultsExpanded && (
            <div className="px-4 pb-4 pt-3 border-t border-slate-800/80 space-y-3.5 text-xs bg-slate-900/40">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[11px] text-slate-400">
                  Single-Scout Default：保存后持久化生效，所有未单独自定义的带单员（显示「沿用全局」）及后续新指派的带单员均自动继承此套参数。
                </p>
                <button
                  type="button"
                  onClick={handleSaveDefaultsClick}
                  className="px-4 py-1.5 rounded-xl bg-gradient-to-r from-indigo-600 to-cyan-600 hover:from-indigo-500 hover:to-cyan-500 text-xs font-black text-white flex items-center gap-1.5 shadow cursor-pointer shrink-0"
                >
                  <Save size={13} /> 保存为全局默认
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                {/* 1. 跟单金额方式 */}
                <div className="p-3 rounded-xl bg-slate-950/75 border border-slate-800 space-y-2">
                  <label className="text-slate-300 font-bold flex items-center gap-1">
                    <span>跟单金额方式</span>
                    <ScoutTermTooltip text="固定保证金(USDT)按固定额度开仓；按带单员仓位比例跟随按倍率缩放" />
                  </label>
                  <select
                    value={defaultsDraft.sizingMode}
                    onChange={(e) =>
                      updateDefaultsDraft({
                        sizingMode: e.target.value as ScoutOpenSizingMode,
                      })
                    }
                    className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-white font-semibold"
                  >
                    <option value="FIXED_NOTIONAL">固定保证金 (USDT)</option>
                    <option value="PROPORTIONAL">按带单员仓位比例跟随</option>
                  </select>
                  {defaultsDraft.sizingMode === 'FIXED_NOTIONAL' ? (
                    <div className="flex items-center gap-1.5">
                      <input
                        type="number"
                        min={5}
                        max={100000}
                        step={5}
                        value={defaultsDraft.fixedMarginUsdt}
                        onChange={(e) =>
                          updateDefaultsDraft({
                            fixedMarginUsdt: Math.max(5, Number(e.target.value) || 20),
                          })
                        }
                        className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 font-mono text-white"
                      />
                      <span className="text-slate-400 font-mono shrink-0">U</span>
                    </div>
                  ) : (
                    <div className="flex items-center gap-1.5">
                      <input
                        type="number"
                        min={0.05}
                        max={20}
                        step={0.1}
                        value={defaultsDraft.sizeRatio}
                        onChange={(e) =>
                          updateDefaultsDraft({
                            sizeRatio: Math.max(0.05, Number(e.target.value) || 1),
                          })
                        }
                        className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 font-mono text-white"
                      />
                      <span className="text-slate-400 font-mono shrink-0">x</span>
                    </div>
                  )}
                </div>

                {/* 2. 杠杆限制 */}
                <div className="p-3 rounded-xl bg-slate-950/75 border border-slate-800 space-y-2">
                  <label className="text-slate-300 font-bold flex items-center gap-1">
                    <span>杠杆限制</span>
                    <ScoutTermTooltip text="可选择跟随带单员杠杆或强制锁定最高杠杆倍数（所有盈亏%与止盈止损均按原始价格变动计算）" />
                  </label>
                  <select
                    value={defaultsDraft.leverageMode}
                    onChange={(e) =>
                      updateDefaultsDraft({
                        leverageMode: e.target.value as ScoutLeverageMode,
                      })
                    }
                    className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-white font-semibold"
                  >
                    <option value="FIXED">强制锁定最高杠杆</option>
                    <option value="FOLLOW_TRADER">跟随带单员杠杆</option>
                  </select>
                  <div className="flex items-center gap-1.5">
                    <input
                      type="number"
                      min={1}
                      max={125}
                      step={1}
                      disabled={defaultsDraft.leverageMode === 'FOLLOW_TRADER'}
                      value={defaultsDraft.leverage}
                      onChange={(e) =>
                        updateDefaultsDraft({
                          leverage: Math.min(125, Math.max(1, Number(e.target.value) || 10)),
                        })
                      }
                      className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 font-mono text-cyan-300 font-bold disabled:opacity-50"
                    />
                    <span className="text-slate-400 font-mono shrink-0">
                      {defaultsDraft.leverageMode === 'FOLLOW_TRADER' ? '跟随' : 'x'}
                    </span>
                  </div>
                </div>

                {/* 3. 单人预算上限 (USDT) */}
                <div className="p-3 rounded-xl bg-slate-950/75 border border-slate-800 space-y-2">
                  <label className="text-slate-300 font-bold flex items-center gap-1">
                    <span>单人预算上限 (USDT)</span>
                    <ScoutTermTooltip text="单个带单员最多占用的总保证金（达上限只跟平仓、不开新仓）" />
                  </label>
                  <div className="flex items-center gap-1.5 pt-1">
                    <input
                      type="number"
                      min={10}
                      max={500000}
                      step={50}
                      value={defaultsDraft.maxTotalCapitalUsdt}
                      onChange={(e) =>
                        updateDefaultsDraft({
                          maxTotalCapitalUsdt: Math.max(10, Number(e.target.value) || 300),
                        })
                      }
                      className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 font-mono text-white"
                    />
                    <span className="text-slate-400 font-mono shrink-0">USDT</span>
                  </div>
                  <p className="text-[10.5px] text-slate-500">达上限只跟平仓、不开新仓</p>
                </div>

                {/* 4. 单人最大同时持仓币种数 */}
                <div className="p-3 rounded-xl bg-slate-950/75 border border-slate-800 space-y-2">
                  <label className="text-slate-300 font-bold flex items-center gap-1">
                    <span>单人最大同时持仓币种数</span>
                    <ScoutTermTooltip text="限制单个带单员最多同时持有几个币，防止极端行情并发满仓" />
                  </label>
                  <div className="flex items-center gap-1.5 pt-1">
                    <input
                      type="number"
                      min={1}
                      max={50}
                      step={1}
                      value={defaultsDraft.maxConcurrentPositions}
                      onChange={(e) =>
                        updateDefaultsDraft({
                          maxConcurrentPositions: Math.min(50, Math.max(1, Number(e.target.value) || 3)),
                        })
                      }
                      className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 font-mono text-white"
                    />
                    <span className="text-slate-400 font-mono shrink-0">币</span>
                  </div>
                  <p className="text-[10.5px] text-slate-500">单人并发持有币种数上限</p>
                </div>
              </div>
            </div>
          )}
        </section>

        {/* 卡片 B：主账号实盘开仓总控 (Main Account Execution Control) */}
        <section className="rounded-2xl bg-slate-950/90 border border-slate-800 overflow-hidden">
          <div className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 bg-slate-950">
            <button
              type="button"
              onClick={() => setMainCtrlExpanded((prev) => !prev)}
              className="flex items-center gap-2 text-left min-w-0 flex-1 cursor-pointer group"
            >
              <span className="text-xs sm:text-sm font-black text-white flex items-center gap-1.5 flex-wrap">
                <span>🛡️ 主账号实盘开仓总控：</span>
                <span className="font-mono text-emerald-300 font-bold">
                  {formatMainControlSummary(mainControl)}
                </span>
                {mainCtrlDirty && (
                  <span className="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-500/45 text-[10px] text-amber-300">
                    有未保存修改
                  </span>
                )}
              </span>
            </button>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setMainCtrlExpanded((prev) => !prev)}
                className="px-3 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-[11px] font-bold text-emerald-300 flex items-center gap-1 cursor-pointer transition-colors"
              >
                {mainCtrlExpanded ? (
                  <>
                    收起 <ChevronUp size={13} />
                  </>
                ) : (
                  <>
                    [展开修改] <ChevronDown size={13} />
                  </>
                )}
              </button>
            </div>
          </div>

          {mainCtrlExpanded && (
            <div className="px-4 pb-4 pt-3 border-t border-slate-800/80 space-y-3.5 text-xs bg-slate-900/40">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[11px] text-slate-400">
                  Main Account Execution Control：全局资金闸门、多侦察兵冲突分账、信号映射与下单属性总控，保存后即时同步至实盘引擎。
                </p>
                <button
                  type="button"
                  onClick={handleSaveMainCtrlClick}
                  className="px-4 py-1.5 rounded-xl bg-gradient-to-r from-emerald-600 to-cyan-600 hover:from-emerald-500 hover:to-cyan-500 text-xs font-black text-white flex items-center gap-1.5 shadow cursor-pointer shrink-0"
                >
                  <Save size={13} /> 保存主账号总控
                </button>
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                {/* 组 1：全局资金与仓位总闸 */}
                <div className="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800 space-y-3">
                  <div className="font-black text-cyan-300 flex items-center gap-1.5">
                    <span>1. 全局资金与仓位总闸</span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                    <div>
                      <label className="text-slate-300 font-bold mb-1 flex items-center gap-1">
                        <span>安全缓冲金</span>
                        <ScoutTermTooltip text="留存比例%或固定USDT，可用保证金触底时拒绝一切新开仓" />
                      </label>
                      <div className="flex items-center gap-1">
                        <select
                          value={mainCtrlDraft.bufferMode}
                          onChange={(e) =>
                            updateMainCtrlDraft({
                              bufferMode: e.target.value as MainBufferMode,
                              bufferValue:
                                e.target.value === 'FIXED_USDT'
                                  ? mainCtrlDraft.bufferMode === 'PERCENT'
                                    ? 500
                                    : mainCtrlDraft.bufferValue
                                  : mainCtrlDraft.bufferMode === 'FIXED_USDT'
                                    ? 30
                                    : mainCtrlDraft.bufferValue,
                            })
                          }
                          className="px-2 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-white text-[11px] shrink-0"
                        >
                          <option value="PERCENT">比例 %</option>
                          <option value="FIXED_USDT">固定 U</option>
                        </select>
                        <input
                          type="number"
                          min={0}
                          max={mainCtrlDraft.bufferMode === 'PERCENT' ? 95 : 1000000}
                          step={mainCtrlDraft.bufferMode === 'PERCENT' ? 5 : 50}
                          value={mainCtrlDraft.bufferValue}
                          onChange={(e) =>
                            updateMainCtrlDraft({
                              bufferValue: Math.max(0, Number(e.target.value) || 0),
                            })
                          }
                          className="w-full px-2 py-1.5 rounded-lg bg-slate-900 border border-slate-700 font-mono text-white"
                        />
                      </div>
                    </div>

                    <div>
                      <label className="text-slate-300 font-bold mb-1 flex items-center gap-1">
                        <span>主账号总币种上限</span>
                        <ScoutTermTooltip text="主账号最大同时持仓币种总数" />
                      </label>
                      <div className="flex items-center gap-1">
                        <input
                          type="number"
                          min={1}
                          max={50}
                          step={1}
                          value={mainCtrlDraft.maxTotalSymbols}
                          onChange={(e) =>
                            updateMainCtrlDraft({
                              maxTotalSymbols: Math.min(50, Math.max(1, Number(e.target.value) || 6)),
                            })
                          }
                          className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 font-mono text-white"
                        />
                        <span className="text-slate-400 font-mono shrink-0">币</span>
                      </div>
                    </div>

                    <div>
                      <label className="text-slate-300 font-bold mb-1 flex items-center gap-1">
                        <span>单币种总仓位上限</span>
                        <ScoutTermTooltip text="所有侦察兵在同一币种上的累计最大开仓规模 (USDT)" />
                      </label>
                      <div className="flex items-center gap-1">
                        <input
                          type="number"
                          min={10}
                          max={5000000}
                          step={100}
                          value={mainCtrlDraft.maxSingleSymbolCapitalUsdt}
                          onChange={(e) =>
                            updateMainCtrlDraft({
                              maxSingleSymbolCapitalUsdt: Math.max(10, Number(e.target.value) || 1000),
                            })
                          }
                          className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 font-mono text-white"
                        />
                        <span className="text-slate-400 font-mono shrink-0">U</span>
                      </div>
                    </div>
                  </div>
                </div>

                {/* 组 2：多侦察兵同币种信号冲突处理 */}
                <div className="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800 space-y-2.5">
                  <div className="font-black text-amber-300 flex items-center justify-between gap-2">
                    <span>2. 多侦察兵同币种信号冲突处理（单选）</span>
                    <select
                      value={mainCtrlDraft.reverseSignalPolicy}
                      onChange={(e) =>
                        updateMainCtrlDraft({
                          reverseSignalPolicy: e.target.value as ReverseSignalPolicy,
                        })
                      }
                      className="px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-[11px] font-bold text-slate-200"
                      title="反向信号处理选项"
                    >
                      <option value="ALLOW_HEDGE">反向信号：允许双向持仓</option>
                      <option value="REJECT_OPPOSITE">反向信号：未平仓前拒绝反向开仓</option>
                    </select>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        updateMainCtrlDraft({
                          conflictMode: 'FIRST_EXCLUSIVE' as MultiScoutConflictMode,
                        })
                      }
                      className={`p-2.5 rounded-xl border text-left transition-all cursor-pointer ${
                        mainCtrlDraft.conflictMode === 'FIRST_EXCLUSIVE'
                          ? 'bg-amber-500/15 border-amber-400 text-white'
                          : 'bg-slate-900/70 border-slate-800 text-slate-400 hover:border-slate-600'
                      }`}
                    >
                      <div className="font-black text-[11.5px]">模式 A：首单独占（默认）</div>
                      <div className="text-[10.5px] text-slate-400 mt-0.5 leading-snug">
                        最先开出某币种的侦察兵独占该币，平仓前忽略其他侦察兵同币种开仓信号。
                      </div>
                    </button>

                    <button
                      type="button"
                      onClick={() =>
                        updateMainCtrlDraft({
                          conflictMode: 'TAGGED_ISOLATED' as MultiScoutConflictMode,
                        })
                      }
                      className={`p-2.5 rounded-xl border text-left transition-all cursor-pointer ${
                        mainCtrlDraft.conflictMode === 'TAGGED_ISOLATED'
                          ? 'bg-cyan-500/15 border-cyan-400 text-white'
                          : 'bg-slate-900/70 border-slate-800 text-slate-400 hover:border-slate-600'
                      }`}
                    >
                      <div className="font-black text-[11.5px]">模式 B：独立分账（唯一标记）</div>
                      <div className="text-[10.5px] text-slate-400 mt-0.5 leading-snug">
                        打上 <span className="font-mono text-cyan-300">tagId=scout+trader+qty</span>，平仓强制 <span className="font-mono text-cyan-300">reduceOnly</span> 取 min(子仓位, 实盘余量)，防爆仓按标记独立移交。
                      </div>
                    </button>
                  </div>
                </div>

                {/* 组 3：信号映射与熔断保护 */}
                <div className="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800 space-y-2.5">
                  <div className="font-black text-indigo-300">3. 信号映射与熔断保护</div>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                    <div>
                      <label className="text-slate-400 mb-1 block text-[11px]">启动老仓处理</label>
                      <select
                        value={mainCtrlDraft.initialPositionPolicy}
                        onChange={(e) =>
                          updateMainCtrlDraft({
                            initialPositionPolicy: e.target.value as InitialPositionPolicy,
                          })
                        }
                        className="w-full px-2 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-white text-[11px]"
                      >
                        <option value="IGNORE_OLD">忽略老仓只跟新开</option>
                        <option value="MARKET_CATCHUP">市价补跟</option>
                      </select>
                    </div>

                    <div>
                      <label className="text-slate-400 mb-1 block text-[11px]">加仓信号处理</label>
                      <select
                        value={mainCtrlDraft.addPositionPolicy}
                        onChange={(e) =>
                          updateMainCtrlDraft({
                            addPositionPolicy: e.target.value as AddPositionPolicy,
                          })
                        }
                        className="w-full px-2 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-white text-[11px]"
                      >
                        <option value="FIRST_ENTRY_ONLY">只跟首单不加仓</option>
                        <option value="SYNC_ADD">同步跟加</option>
                      </select>
                    </div>

                    <div>
                      <label className="text-slate-400 mb-1 block text-[11px]">延迟超时熔断 (秒)</label>
                      <input
                        type="number"
                        min={1}
                        max={120}
                        step={1}
                        value={mainCtrlDraft.signalTimeoutSeconds}
                        onChange={(e) =>
                          updateMainCtrlDraft({
                            signalTimeoutSeconds: Math.min(120, Math.max(1, Number(e.target.value) || 5)),
                          })
                        }
                        className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 font-mono text-white"
                      />
                    </div>

                    <div>
                      <label className="text-slate-400 mb-1 block text-[11px]">防滑点追高 (%)</label>
                      <input
                        type="number"
                        min={0.05}
                        max={20}
                        step={0.1}
                        value={mainCtrlDraft.maxSlippagePct}
                        onChange={(e) =>
                          updateMainCtrlDraft({
                            maxSlippagePct: Math.min(20, Math.max(0.05, Number(e.target.value) || 0.5)),
                          })
                        }
                        className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 font-mono text-white"
                      />
                    </div>
                  </div>
                </div>

                {/* 组 4：下单执行属性 */}
                <div className="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800 space-y-2.5">
                  <div className="font-black text-emerald-300">4. 下单执行属性</div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                    <div>
                      <label className="text-slate-400 mb-1 block text-[11px]">下单类型</label>
                      <select
                        value={mainCtrlDraft.orderType}
                        onChange={(e) =>
                          updateMainCtrlDraft({
                            orderType: e.target.value as ScoutOrderType,
                          })
                        }
                        className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-white"
                      >
                        <option value="MARKET">市价单（默认）</option>
                        <option value="LIMIT">限价单</option>
                      </select>
                    </div>

                    <div>
                      <label className="text-slate-400 mb-1 block text-[11px]">保证金模式</label>
                      <select
                        value={mainCtrlDraft.marginMode}
                        onChange={(e) =>
                          updateMainCtrlDraft({
                            marginMode: e.target.value as ScoutMarginMode,
                          })
                        }
                        className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-white"
                      >
                        <option value="CROSS">全仓 (Cross)</option>
                        <option value="ISOLATED">逐仓 (Isolated)</option>
                      </select>
                    </div>

                    <div>
                      <label className="text-slate-400 mb-1 block text-[11px]">持仓模式（默认锁定）</label>
                      <div className="px-2.5 py-1.5 rounded-lg bg-slate-900/90 border border-emerald-500/35 text-emerald-300 font-bold text-[11px] flex items-center justify-between">
                        <span>双向持仓 (Hedge Mode)</span>
                        <span>🔒</span>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}
        </section>
      </div>

      {/* =================================================================== */}
      {/* 二、已指派带单员作战列表（纵向排列 + 快捷发车 + 单人独立参数）            */}
      {/* =================================================================== */}
      <section className="rounded-2xl bg-slate-950/85 border border-slate-800 p-4 sm:p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 pb-3.5">
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <Sparkles size={16} className="text-indigo-400 shrink-0" />
              <h2 className="text-sm sm:text-base font-black text-white">
                已指派带单员作战列表
              </h2>
              <span className="px-2 py-0.5 rounded-md bg-indigo-500/20 border border-indigo-400/40 text-indigo-200 text-[11px] font-mono font-bold">
                已指派 {assignedScouts.length} / {storeState.scouts.length} 路（上限 {maxSlotsDisplay}）
              </span>
            </div>
            <p className="text-[11px] text-slate-400 mt-1">
              可在此直接一键开启模拟（币安默认 10,000U / 欧易默认 5,000U）或确认启动实盘、微调单人独立开仓参数及展开查看实时公开持仓。
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {storeState.scouts.length > 0 && (
              <div className="flex items-center gap-1.5 text-xs">
                <span className="text-slate-400 hidden sm:inline">指派目标槽位：</span>
                <select
                  value={activeScout.id}
                  onChange={(e) => onSelectScoutId(e.target.value)}
                  className="px-2.5 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs font-bold text-cyan-300"
                  title="选择搜人雷达默认指派的侦察兵槽位"
                >
                  {storeState.scouts.map((s) => {
                    const ex = getScoutExtra(s);
                    const { leadTraderName } = getBoundLeadTraderDisplay(s, ex);
                    return (
                      <option key={s.id} value={s.id}>
                        {s.name}
                        {leadTraderName ? ` (${leadTraderName})` : ' (空闲)'}
                      </option>
                    );
                  })}
                </select>
              </div>
            )}

            <button
              type="button"
              onClick={() => onOpenSearchModal('DISCOVERY')}
              className="px-3.5 py-1.5 rounded-xl bg-gradient-to-r from-indigo-600 to-cyan-600 hover:from-indigo-500 hover:to-cyan-500 text-xs font-black text-white flex items-center gap-1.5 shadow cursor-pointer"
            >
              <Search size={13} /> 全网搜索雷达
            </button>

            <button
              type="button"
              onClick={() => onOpenSearchModal('FAVORITES')}
              className="px-3 py-1.5 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/40 text-xs font-black text-amber-300 flex items-center gap-1.5 cursor-pointer transition-colors"
            >
              <Star
                size={12}
                className={favoriteCount > 0 ? 'fill-amber-400 text-amber-400' : ''}
              />
              ⭐ 我的收藏 ({favoriteCount})
            </button>

            <button
              type="button"
              onClick={onGoToInfraZone}
              className="px-3 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-700/80 text-[11px] font-bold text-slate-300 flex items-center gap-1 cursor-pointer transition-colors"
              title="前往 ① 账户与基建增减侦察兵或配置小号 API"
            >
              ① 编制与API <ArrowRight size={11} />
            </button>
          </div>
        </div>

        {/* 纵向作战列表 */}
        {assignedScouts.length === 0 ? (
          <div className="rounded-2xl bg-gradient-to-b from-indigo-950/30 to-slate-900/70 border border-dashed border-indigo-500/40 p-7 flex flex-col items-center justify-center text-center space-y-3">
            <div className="text-sm font-black text-slate-200">
              当前暂无已指派的带单员
            </div>
            <p className="text-xs text-slate-400 max-w-xl">
              点击下方按钮从全网搜索雷达或我的收藏中挑选带单员并指派给「{activeScout.name}」，指派后自动继承上方全局默认开仓参数，并支持一键模拟/实盘发车。
            </p>
            <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
              <button
                type="button"
                onClick={() => onOpenSearchModal('DISCOVERY')}
                className="px-5 py-2.5 rounded-xl bg-gradient-to-r from-indigo-600 to-cyan-600 hover:from-indigo-500 hover:to-cyan-500 text-xs sm:text-sm font-black text-white flex items-center gap-2 shadow-lg cursor-pointer"
              >
                <Search size={15} /> 打开全网搜索雷达挑选
              </button>
              <button
                type="button"
                onClick={() => onOpenSearchModal('FAVORITES')}
                className="px-4 py-2.5 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/45 text-xs sm:text-sm font-black text-amber-300 flex items-center gap-1.5 cursor-pointer"
              >
                <Star
                  size={14}
                  className={favoriteCount > 0 ? 'fill-amber-400 text-amber-400' : ''}
                />
                从我的收藏挑选 ({favoriteCount})
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-2.5">
            {assignedScouts.map((scout) => {
              const extra = getScoutExtra(scout);
              const { leadTraderId, leadTraderName } = getBoundLeadTraderDisplay(scout, extra);
              const resolvedExchange: 'OKX' | 'BINANCE' =
                extra.boundTrader?.exchange || extra.uiExchange;
              const resolvedTraderId =
                (scout.leadPortfolioId || '').trim() ||
                extra.boundTrader?.traderId ||
                leadTraderId ||
                '';
              const isHiddenApi = extra.connectionMode === 'HIDDEN_API';
              const resolvedIsPublic =
                !isHiddenApi &&
                (extra.boundTrader
                  ? extra.boundTrader.isPositionPublic
                  : Boolean(resolvedTraderId));

              const runMode: 'SIMULATION' | 'LIVE' =
                extra.runMode || storeState.globalConfig.runMode || 'SIMULATION';
              const isSimRunning = scout.enabled && runMode === 'SIMULATION';
              const isLiveRunning = scout.enabled && runMode === 'LIVE';
              const isSelected = scout.id === activeScout.id;
              const hasCustomParams = Boolean(extra.customOpenParams);
              const resolvedParams = extra.customOpenParams ?? globalOpenParams;

              const slotTask: MonitorTaskStatusData | null =
                monitorSnapshot?.tasks.find((t) => t.scoutId === scout.id) || null;
              const hiddenBadge = isHiddenApi
                ? resolveHiddenApiChannelDisplay(slotTask, scout.enabled)
                : null;

              const isRateLimitedTask =
                slotTask?.status === 'ERROR' &&
                Boolean(
                  slotTask.rateLimited ||
                    /90801003|429|频率限制|冷却/i.test(slotTask.lastError || '')
                );
              const syncedSnapshot =
                slotTask &&
                slotTask.baselineInitialized &&
                (slotTask.status === 'RUNNING' || isRateLimitedTask) &&
                Array.isArray(slotTask.detectedPositions)
                  ? {
                      isRunning: slotTask.status === 'RUNNING',
                      isRateLimitedCooldown: isRateLimitedTask,
                      cooldownRemainingMs: slotTask.cooldownRemainingMs,
                      status: slotTask.status,
                      lastSuccessAt: slotTask.lastSuccessAt,
                      positions: slotTask.detectedPositions,
                    }
                  : null;

              const resolvedSimCapital = resolveScoutVirtualCapitalUsdt(
                resolvedExchange,
                extra
              );
              const defaultExCap = getDefaultVirtualCapitalByExchange(resolvedExchange);
              const isPositionsExpanded = Boolean(expandedPositionsMap[scout.id]);
              const isEditingCap = editingCapitalScoutId === scout.id;

              const channelDotClass = isHiddenApi
                ? hiddenBadge?.tone === 'WS'
                  ? 'bg-emerald-400 animate-pulse'
                  : hiddenBadge?.tone === 'ERROR'
                    ? 'bg-rose-400'
                    : hiddenBadge?.tone === 'FALLBACK'
                      ? 'bg-amber-400 animate-pulse'
                      : 'bg-slate-500'
                : scout.enabled
                  ? isRateLimitedTask
                    ? 'bg-amber-400'
                    : 'bg-emerald-400 animate-pulse'
                  : 'bg-slate-500';

              return (
                <div
                  key={scout.id}
                  onClick={() => onSelectScoutId(scout.id)}
                  className={`rounded-xl border transition-all ${
                    isSelected
                      ? 'bg-slate-900/95 border-indigo-500/70 shadow-md shadow-indigo-950/30'
                      : 'bg-slate-900/70 border-slate-800 hover:border-slate-700'
                  }`}
                >
                  {/* 紧凑单行主区域 */}
                  <div className="px-3.5 py-2.5 flex flex-wrap xl:flex-nowrap items-center justify-between gap-3">
                    {/* 左侧信息区 */}
                    <div className="flex flex-wrap items-center gap-2 min-w-0 flex-1">
                      {/* 1. 侦察兵编号 */}
                      <span
                        className={`px-2 py-0.5 rounded-lg text-[11px] font-black border shrink-0 ${
                          isSelected
                            ? 'bg-indigo-500/25 border-indigo-400/60 text-indigo-200'
                            : 'bg-slate-950 border-slate-700 text-slate-300'
                        }`}
                      >
                        {scout.name}
                      </span>

                      {/* 2. 带单员昵称 + 交易所 */}
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-sm font-black text-white truncate max-w-[170px] sm:max-w-[220px]">
                          {extra.boundTrader?.nickname ||
                            leadTraderName ||
                            (resolvedTraderId ? `ID:${resolvedTraderId.slice(0, 10)}` : '小号只读信号源')}
                        </span>
                        <span
                          className={`text-[10.5px] font-mono px-1.5 py-0.5 rounded font-bold shrink-0 ${
                            resolvedExchange === 'OKX'
                              ? 'bg-sky-500/15 text-sky-300 border border-sky-500/30'
                              : 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                          }`}
                        >
                          {resolvedExchange === 'OKX' ? '欧易 OKX' : '币安 Binance'}
                        </span>
                      </div>

                      {/* 3. 通道状态灯（免API / 小号WS） */}
                      <span
                        className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border text-[11px] font-bold shrink-0 ${
                          isHiddenApi
                            ? 'bg-amber-500/10 border-amber-500/35 text-amber-300'
                            : 'bg-emerald-500/10 border-emerald-500/35 text-emerald-300'
                        }`}
                        title={
                          isHiddenApi
                            ? hiddenBadge?.badgeText || '小号只读 API (WS)'
                            : '公开持仓免 API 直连'
                        }
                      >
                        <span className={`w-2 h-2 rounded-full ${channelDotClass}`} />
                        {isHiddenApi ? (
                          <>
                            <KeyRound size={11} /> 小号WS
                          </>
                        ) : (
                          <>
                            <ShieldCheck size={11} /> 免API
                          </>
                        )}
                      </span>

                      {/* 4. 运行状态标签（未启动 / 🧪 模拟中 / 💰 实盘中） */}
                      {isLiveRunning ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-rose-500/20 border border-rose-500/50 text-rose-300 text-[11px] font-black shrink-0">
                          <span className="w-1.5 h-1.5 rounded-full bg-rose-400 animate-ping" />
                          💰 实盘中
                        </span>
                      ) : isSimRunning ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-cyan-500/20 border border-cyan-400/50 text-cyan-200 text-[11px] font-black shrink-0">
                          <span className="w-1.5 h-1.5 rounded-full bg-cyan-400 animate-pulse" />
                          🧪 模拟中
                        </span>
                      ) : (
                        <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-slate-800 border border-slate-700 text-slate-400 text-[11px] font-bold shrink-0">
                          未启动
                        </span>
                      )}

                      {/* 5. 参数来源小徽章（沿用全局 / 已自定义） */}
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelectScoutId(scout.id);
                          setParamsModalState({
                            isOpen: true,
                            mode: 'PARAMS_EDIT',
                            scoutId: scout.id,
                          });
                        }}
                        title={`点击调整独立参数（当前：${formatOpenParamsSummary(resolvedParams)}）`}
                        className={`px-2 py-0.5 rounded-md border text-[11px] font-bold cursor-pointer shrink-0 transition-colors ${
                          hasCustomParams
                            ? 'bg-indigo-500/20 border-indigo-400/50 text-indigo-200 hover:bg-indigo-500/30'
                            : 'bg-slate-950/90 border-slate-700 text-slate-300 hover:border-slate-500'
                        }`}
                      >
                        {hasCustomParams ? '已自定义' : '沿用全局'}
                      </button>

                      {/* 模拟本金快速显示与修改（币安默认 10,000U / 欧易默认 5,000U） */}
                      <div
                        className="inline-flex items-center gap-1 shrink-0"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {isEditingCap ? (
                          <div className="inline-flex items-center gap-1 bg-slate-950 border border-cyan-500/50 rounded-md px-1.5 py-0.5">
                            <input
                              type="number"
                              min={100}
                              step={500}
                              value={capitalDraftValue}
                              onChange={(e) => setCapitalDraftValue(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  const nextCap = Math.max(100, Number(capitalDraftValue) || defaultExCap);
                                  onUpdateVirtualCapital(scout, nextCap);
                                  setEditingCapitalScoutId(null);
                                } else if (e.key === 'Escape') {
                                  setEditingCapitalScoutId(null);
                                }
                              }}
                              className="w-20 bg-transparent text-[11px] font-mono text-cyan-200 focus:outline-none"
                              autoFocus
                            />
                            <button
                              type="button"
                              onClick={() => {
                                const nextCap = Math.max(100, Number(capitalDraftValue) || defaultExCap);
                                onUpdateVirtualCapital(scout, nextCap);
                                setEditingCapitalScoutId(null);
                              }}
                              className="text-[10px] px-1.5 py-0.5 rounded bg-cyan-600 text-white font-bold cursor-pointer"
                            >
                              确定
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              setEditingCapitalScoutId(scout.id);
                              setCapitalDraftValue(String(resolvedSimCapital));
                            }}
                            title={`模拟虚拟本金（币安默认 10,000 U · 欧易默认 5,000 U；点击可手动修改以便跨平台赛马对比）`}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-950/75 hover:bg-slate-800 border border-slate-800 text-[10.5px] font-mono text-slate-400 hover:text-cyan-300 cursor-pointer transition-colors"
                          >
                            <Coins size={10} className="text-cyan-400" />
                            <span>模拟 {resolvedSimCapital.toLocaleString()}U</span>
                            <Pencil size={9} />
                          </button>
                        )}
                      </div>
                    </div>

                    {/* 右侧操作按钮组 */}
                    <div
                      className="flex flex-wrap items-center gap-1.5 shrink-0"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {/* 🧪 模拟跟单 / ⏸ 暂停模拟 */}
                      {isSimRunning ? (
                        <button
                          type="button"
                          onClick={() => onPauseSimulation(scout)}
                          className="px-2.5 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-[11px] font-black text-white flex items-center gap-1 cursor-pointer shadow-sm transition-colors"
                        >
                          <Pause size={12} /> ⏸ 暂停模拟
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            onSelectScoutId(scout.id);
                            if (isLiveRunning) {
                              setConfirmLiveToSimScout(scout);
                            } else {
                              onStartSimulation(scout);
                            }
                          }}
                          className="px-2.5 py-1.5 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/35 border border-emerald-500/45 text-[11px] font-black text-emerald-200 flex items-center gap-1 cursor-pointer transition-colors"
                          title={`初始模拟虚拟本金 ${resolvedSimCapital.toLocaleString()} USDT（点击一键开跑）`}
                        >
                          <Play size={11} /> 🧪 模拟跟单
                        </button>
                      )}

                      {/* 💰 实盘跟单 / ⏹ 停止实盘 */}
                      {isLiveRunning ? (
                        <button
                          type="button"
                          onClick={() => onStopLive(scout)}
                          className="px-2.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-[11px] font-black text-white flex items-center gap-1 cursor-pointer shadow-sm transition-colors"
                        >
                          <Square size={11} /> ⏹ 停止实盘
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            onSelectScoutId(scout.id);
                            setParamsModalState({
                              isOpen: true,
                              mode: 'LIVE_CONFIRM',
                              scoutId: scout.id,
                            });
                          }}
                          className="px-2.5 py-1.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/30 border border-rose-500/45 text-[11px] font-black text-rose-200 flex items-center gap-1 cursor-pointer transition-colors"
                        >
                          💰 实盘跟单
                        </button>
                      )}

                      {/* ⚙️ 独立参数 */}
                      <button
                        type="button"
                        onClick={() => {
                          onSelectScoutId(scout.id);
                          setParamsModalState({
                            isOpen: true,
                            mode: 'PARAMS_EDIT',
                            scoutId: scout.id,
                          });
                        }}
                        className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[11px] font-bold text-slate-200 flex items-center gap-1 cursor-pointer transition-colors"
                        title={`当前参数：${formatOpenParamsSummary(resolvedParams)}`}
                      >
                        ⚙️ 独立参数
                      </button>

                      {/* 👁️ 持仓 */}
                      <button
                        type="button"
                        onClick={() => {
                          onSelectScoutId(scout.id);
                          setExpandedPositionsMap((prev) => ({
                            ...prev,
                            [scout.id]: !prev[scout.id],
                          }));
                        }}
                        className={`px-2.5 py-1.5 rounded-lg border text-[11px] font-bold flex items-center gap-1 cursor-pointer transition-colors ${
                          isPositionsExpanded
                            ? 'bg-cyan-600/25 border-cyan-400/60 text-cyan-200'
                            : 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-slate-200'
                        }`}
                      >
                        <Eye size={12} /> 👁️ 持仓
                      </button>

                      {/* 换人 / 解绑 */}
                      <button
                        type="button"
                        onClick={() => {
                          onSelectScoutId(scout.id);
                          onOpenSearchModal('DISCOVERY');
                        }}
                        className="p-1.5 rounded-lg bg-slate-800/80 hover:bg-slate-700 border border-slate-700/80 text-slate-400 hover:text-cyan-300 cursor-pointer"
                        title="更换该槽位指派的带单员"
                      >
                        <RefreshCw size={12} />
                      </button>
                      <button
                        type="button"
                        onClick={() => onUnassignScout(scout)}
                        className="p-1.5 rounded-lg bg-slate-800/80 hover:bg-rose-950/60 border border-slate-700/80 hover:border-rose-500/40 text-slate-400 hover:text-rose-300 cursor-pointer"
                        title="解除该槽位当前带单员绑定"
                      >
                        <Unlink size={12} />
                      </button>
                    </div>
                  </div>

                  {/* 展开实时公开持仓面板 */}
                  {isPositionsExpanded && (
                    <div
                      className="px-3.5 pb-3 pt-2 border-t border-slate-800/80 bg-slate-950/55"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <TraderLivePositionsDrawer
                        exchange={resolvedExchange}
                        traderId={resolvedTraderId}
                        isPositionPublic={resolvedIsPublic}
                        defaultExpanded={true}
                        autoLoad={true}
                        persistKey={`bound:${scout.id}:${resolvedExchange}:${resolvedTraderId}`}
                        syncedSnapshot={syncedSnapshot}
                        buttonSize="sm"
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* 空闲槽位快捷指派条 */}
        {unassignedScouts.length > 0 && (
          <div className="pt-2 border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="text-[11px] font-bold text-slate-400">空闲侦察兵槽位：</span>
              {unassignedScouts.map((scout) => {
                const ex = getScoutExtra(scout);
                const isHidden = ex.connectionMode === 'HIDDEN_API';
                return (
                  <button
                    key={scout.id}
                    type="button"
                    onClick={() => {
                      onSelectScoutId(scout.id);
                      onOpenSearchModal('DISCOVERY');
                    }}
                    className="px-2.5 py-1 rounded-lg bg-slate-900 hover:bg-indigo-600/20 border border-slate-800 hover:border-indigo-400/50 text-[11px] font-bold text-slate-300 hover:text-white flex items-center gap-1.5 cursor-pointer transition-colors"
                  >
                    <span>{scout.name}</span>
                    <span className="text-[10px] text-slate-500">
                      ({isHidden ? '小号WS' : '免API'})
                    </span>
                    <span className="text-cyan-300">+ 指派</span>
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              onClick={onGoToExecutionZone}
              className="px-3 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-[11px] font-bold text-slate-300 flex items-center gap-1 cursor-pointer"
            >
              前往 ③ 配置止盈止损与防爆仓规则 <ArrowRight size={11} />
            </button>
          </div>
        )}
      </section>

      {/* =================================================================== */}
      {/* 独立开仓参数 / 实盘跟单确认统一弹窗                                     */}
      {/* =================================================================== */}
      <ScoutOpenParamsModal
        isOpen={paramsModalState.isOpen}
        mode={paramsModalState.mode}
        scout={modalScout}
        extra={modalExtra}
        globalDefaults={globalOpenParams}
        mainControl={mainControl}
        systemSettings={systemSettings}
        licenseStatus={licenseStatus}
        antiLiqUnlocked={antiLiqUnlocked}
        isSubmitting={isGraduating}
        onClose={() => setParamsModalState((prev) => ({ ...prev, isOpen: false }))}
        onSaveParams={onSaveScoutOpenParams}
        onConfirmStartLive={onConfirmStartLive}
        onGoToInfraZone={onGoToInfraZone}
        onOpenTierModal={onOpenTierModal}
      />

      {/* =================================================================== */}
      {/* 实盘运行中点击模拟跟单：二次确认弹窗                                     */}
      {/* =================================================================== */}
      {confirmLiveToSimScout && (
        <div
          className="fixed inset-0 z-[10065] bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4 animate-in fade-in duration-150"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md bg-slate-900 border border-amber-500/45 rounded-2xl shadow-2xl p-5 space-y-4 text-xs">
            <div className="flex items-start gap-3">
              <div className="w-9 h-9 rounded-xl bg-amber-500/20 border border-amber-500/40 flex items-center justify-center text-amber-400 shrink-0">
                <ShieldAlert size={18} />
              </div>
              <div className="space-y-1">
                <h3 className="text-sm font-black text-white">
                  确认从「实盘」切换为「模拟跟单」？
                </h3>
                <p className="text-slate-300 leading-relaxed">
                  「<strong className="text-cyan-300">{confirmLiveToSimScout.name}</strong>」当前正在实盘跟单运行中。确认切换后，将立即暂停该路的实盘新开仓信号并开启模拟沙盒试跑（主账号已开实盘存量仓位仍受防爆仓风控保护）。
                </p>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={isSwitchingLiveToSim}
                onClick={() => setConfirmLiveToSimScout(null)}
                className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 font-bold cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                disabled={isSwitchingLiveToSim}
                onClick={async () => {
                  const target = confirmLiveToSimScout;
                  setIsSwitchingLiveToSim(true);
                  try {
                    await onSwitchLiveToSim(target);
                    setConfirmLiveToSimScout(null);
                  } finally {
                    setIsSwitchingLiveToSim(false);
                  }
                }}
                className="px-4 py-2 rounded-xl bg-amber-600 hover:bg-amber-500 text-white font-black cursor-pointer disabled:opacity-50"
              >
                {isSwitchingLiveToSim ? '切换中...' : '确认切换为模拟跟单'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default ScoutSelectionZone;
