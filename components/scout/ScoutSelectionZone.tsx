import React, { useEffect, useState } from 'react';
import {
  ArrowRight,
  ChevronDown,
  ChevronUp,
  Coins,
  Eye,
  KeyRound,
  Lock,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Save,
  Search,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  Star,
  Trash2,
  Unlink,
} from 'lucide-react';
import { copySignalStore } from '../../src/copySignal/copySignalStore';
import {
  CopySignalPersistedState,
  FollowTargetConfig,
  formatScoutDisplayLabel,
  getEffectiveSameSymbolMode,
  getEffectiveScoutCooperationMode,
  normalizeFollowTargets,
  parseScoutTargetKey,
  resolveLockedMultiTraderScout,
  resolveScoutLockedExchange,
  SameSymbolMultiTraderMode,
  ScoutAccountConfig,
  ScoutCooperationMode,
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
  onOpenAddTargetModal: (scoutId: string) => void;
  onOpenSwitchTargetModal: (scoutId: string, replacingTargetId?: string) => void;
  onStopFollowTarget: (scout: ScoutAccountConfig, target: FollowTargetConfig) => void;
  onDrainFollowTarget: (scout: ScoutAccountConfig, target: FollowTargetConfig) => void;
  onClearScoutPlatformTargets: (scout: ScoutAccountConfig) => void;
  onUpsertFollowTarget?: (
    scout: ScoutAccountConfig,
    payload: {
      traderId: string;
      nickname: string;
      exchange: 'BINANCE' | 'OKX';
      isPrivate: boolean;
      inviteCode?: string;
      privateDetectReason?: string;
      isPositionPublic?: boolean;
    },
    editingTargetId?: string
  ) => void;
  onUpdateScoutSameSymbolMode: (
    scout: ScoutAccountConfig,
    mode: SameSymbolMultiTraderMode
  ) => void;
  onUpdateScoutCooperationMode: (mode: ScoutCooperationMode) => void;
}

export const ScoutSelectionZone: React.FC<ScoutSelectionZoneProps> = ({
  storeState,
  proExtrasMap,
  activeScout,
  activeExtra,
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
  onOpenAddTargetModal,
  onOpenSwitchTargetModal,
  onStopFollowTarget,
  onDrainFollowTarget,
  onClearScoutPlatformTargets,
  onUpdateScoutSameSymbolMode,
  onUpdateScoutCooperationMode,
}) => {
  const [favoriteCount, setFavoriteCount] = useState<number>(
    () => loadFavoriteTraders().length
  );

  // 1A. 「跟单号实盘开仓设置」折叠状态 & 表单草稿（默认折叠为一行摘要）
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
    setMainCtrlDraft((prev) => ({
      ...prev,
      initialPositionPolicy: cleaned.initialPositionPolicy || 'IGNORE_OLD',
    }));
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
    const targets = normalizeFollowTargets(
      {
        ...scout,
        followTargets:
          Array.isArray(scout.followTargets) && scout.followTargets.length > 0
            ? scout.followTargets
            : extra.followTargets,
      },
      extra.boundTrader
    );
    if (targets.some((t) => t.status === 'ACTIVE' || t.status === 'DRAINING_CLOSE_ONLY')) {
      return true;
    }
    const { leadTraderId, leadTraderName } = getBoundLeadTraderDisplay(scout, extra);
    return Boolean(
      extra.boundTrader ||
        leadTraderId ||
        leadTraderName ||
        (extra.connectionMode === 'HIDDEN_API' && scout.apiKey.trim())
    );
  };

  const activeScoutTargets = normalizeFollowTargets(
    {
      ...activeScout,
      followTargets:
        Array.isArray(activeScout.followTargets) && activeScout.followTargets.length > 0
          ? activeScout.followTargets
          : activeExtra.followTargets,
    },
    activeExtra.boundTrader
  );
  const activeScoutMonitorableTargets = activeScoutTargets.filter(
    (t) => t.status === 'ACTIVE' || t.status === 'DRAINING_CLOSE_ONLY'
  );
  const activeScoutLockedExchange = resolveScoutLockedExchange(
    { ...activeScout, followTargets: activeScoutTargets },
    activeExtra.boundTrader
  );
  const effectiveCardASameSymbolMode: SameSymbolMultiTraderMode = getEffectiveSameSymbolMode(
    defaultsDirty
      ? defaultsDraft.sameSymbolMultiTraderMode
      : activeScout.sameSymbolMultiTraderMode ??
          activeExtra.sameSymbolMultiTraderMode ??
          globalOpenParams.sameSymbolMultiTraderMode
  );
  const effectiveCardACoopMode: ScoutCooperationMode = getEffectiveScoutCooperationMode(
    defaultsDirty
      ? defaultsDraft.scoutCooperationMode
      : globalOpenParams.scoutCooperationMode ??
          mainControl.scoutCooperationMode ??
          storeState.globalConfig.scoutCooperationMode
  );
  const effectiveCardAInitialPolicy: InitialPositionPolicy =
    (defaultsDirty
      ? defaultsDraft.initialPositionPolicy
      : globalOpenParams.initialPositionPolicy ?? mainControl.initialPositionPolicy) ===
    'MARKET_CATCHUP'
      ? 'MARKET_CATCHUP'
      : 'IGNORE_OLD';
  const lockedMultiInfo = resolveLockedMultiTraderScout(storeState.scouts, proExtrasMap);
  const lockedMultiScoutLabel = lockedMultiInfo.lockedScout
    ? formatScoutDisplayLabel(lockedMultiInfo.lockedScout)
    : '';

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
        {/* 卡片 A：跟单号实盘开仓设置 */}
        <section className="rounded-2xl bg-slate-950/90 border border-slate-800 overflow-hidden">
          <div className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 bg-slate-950">
            <button
              type="button"
              onClick={() => setDefaultsExpanded((prev) => !prev)}
              className="flex items-center gap-2 text-left min-w-0 flex-1 cursor-pointer group"
            >
              <span className="text-xs sm:text-sm font-black text-white flex items-center gap-1.5 flex-wrap">
                <span>⚙️ 跟单号实盘开仓设置：</span>
                <span className="font-mono text-cyan-300 font-bold">
                  {formatOpenParamsSummary(globalOpenParams)}
                </span>
                <span
                  className={`px-1.5 py-0.5 rounded border text-[10px] font-bold inline-flex items-center gap-1 ${
                    activeScoutLockedExchange === 'OKX'
                      ? 'bg-sky-500/15 border-sky-500/40 text-sky-300'
                      : activeScoutLockedExchange === 'BINANCE'
                        ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                        : 'bg-slate-900 border-slate-700 text-slate-400'
                  }`}
                >
                  <Lock size={10} />
                  {activeScoutLockedExchange === 'OKX'
                    ? `欧易锁定 · ${activeScoutMonitorableTargets.length}路带单`
                    : activeScoutLockedExchange === 'BINANCE'
                      ? `币安锁定 · ${activeScoutMonitorableTargets.length}路带单`
                      : '平台未锁定'}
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

          {effectiveCardACoopMode === 'MULTI_TRADER_SINGLE_SCOUT' && (
            <div
              className={`px-4 py-2 border-t text-[11px] flex flex-wrap items-center justify-between gap-2 ${
                lockedMultiInfo.lockedScout
                  ? 'bg-amber-950/35 border-amber-500/35 text-amber-200'
                  : 'bg-rose-950/35 border-rose-500/35 text-rose-200'
              }`}
            >
              {lockedMultiInfo.lockedScout ? (
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="px-2 py-0.5 rounded bg-amber-500/20 border border-amber-400/50 text-amber-200 font-black inline-flex items-center gap-1">
                    <Lock size={11} /> 多带单单侦察模式 · 已默认锁定：【{lockedMultiScoutLabel}】（{lockedMultiInfo.lockedScoutTargetCount}位带单员）
                  </span>
                  <span className="text-amber-100/85">
                    主账号当前仅执行该锁定侦察兵下的开平仓，已屏蔽其他侦察兵开仓信号，防止多侦察兵叠加导致主账号同一币种开仓几十次。
                  </span>
                </div>
              ) : (
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="px-2 py-0.5 rounded bg-rose-500/20 border border-rose-400/50 text-rose-200 font-black">
                    ⚠️ 多带单单侦察模式 · 暂无多带单侦察兵
                  </span>
                  <span className="text-rose-100/85">
                    请先为任意侦察兵绑定 2 位及以上带单员（点击「+ 增加带单」），系统将自动默认锁定首位多带单侦察兵；此前主账号将暂拦截新开仓。
                  </span>
                </div>
              )}
            </div>
          )}

          {defaultsExpanded && (
            <div className="px-4 pb-4 pt-3 border-t border-slate-800/80 space-y-3.5 text-xs bg-slate-900/40">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[11px] text-slate-400">
                  跟单号实盘开仓设置：保存后持久化生效，所有未单独自定义的带单员（显示「沿用全局」）及后续新指派的带单员均自动继承此套参数。
                </p>
                <button
                  type="button"
                  onClick={handleSaveDefaultsClick}
                  className="px-4 py-1.5 rounded-xl bg-gradient-to-r from-indigo-600 to-cyan-600 hover:from-indigo-500 hover:to-cyan-500 text-xs font-black text-white flex items-center gap-1.5 shadow cursor-pointer shrink-0"
                >
                  <Save size={13} /> 保存跟单设置
                </button>
              </div>

              {/* 0. 主账号多侦察兵协同规则（互斥单选） */}
              <div className="p-3.5 rounded-xl bg-slate-950/85 border border-indigo-500/35 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 font-black text-indigo-300">
                    <ShieldCheck size={14} />
                    <span>主账号多侦察兵协同规则（互斥单选）</span>
                    <ScoutTermTooltip text="在单带单多侦察兵并发跟随，与单个多带单侦察兵独占防重开之间二选一互斥切换" />
                  </div>
                  <span className="text-[10.5px] text-slate-400">
                    实时切换并同步至实盘总控与分发引擎
                  </span>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    onClick={() => {
                      updateDefaultsDraft({
                        scoutCooperationMode: 'SINGLE_TRADER_MULTI_SCOUT',
                      });
                      onUpdateScoutCooperationMode('SINGLE_TRADER_MULTI_SCOUT');
                    }}
                    className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                      effectiveCardACoopMode === 'SINGLE_TRADER_MULTI_SCOUT'
                        ? 'bg-cyan-500/15 border-cyan-400 text-white shadow-sm'
                        : 'bg-slate-900/75 border-slate-800 text-slate-400 hover:border-slate-600'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-black text-[12px] flex items-center gap-2">
                        <span
                          className={`w-3.5 h-3.5 rounded-full border flex items-center justify-center shrink-0 ${
                            effectiveCardACoopMode === 'SINGLE_TRADER_MULTI_SCOUT'
                              ? 'border-cyan-400 bg-cyan-400'
                              : 'border-slate-600'
                          }`}
                        />
                        单带单侦察兵（主账号可多侦察兵跟随）
                      </span>
                      {effectiveCardACoopMode === 'SINGLE_TRADER_MULTI_SCOUT' && (
                        <span className="px-1.5 py-0.5 rounded bg-cyan-500/20 text-cyan-300 text-[10px] font-bold shrink-0">
                          当前启用
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-slate-400 mt-1 leading-snug">
                      当侦察兵仅跟随 1 个带单员时，主账号可同时跟随多个此类侦察兵进行开仓与平仓。
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      updateDefaultsDraft({
                        scoutCooperationMode: 'MULTI_TRADER_SINGLE_SCOUT',
                      });
                      onUpdateScoutCooperationMode('MULTI_TRADER_SINGLE_SCOUT');
                    }}
                    className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                      effectiveCardACoopMode === 'MULTI_TRADER_SINGLE_SCOUT'
                        ? 'bg-amber-500/15 border-amber-400 text-white shadow-sm'
                        : 'bg-slate-900/75 border-slate-800 text-slate-400 hover:border-slate-600'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-black text-[12px] flex items-center gap-2">
                        <span
                          className={`w-3.5 h-3.5 rounded-full border flex items-center justify-center shrink-0 ${
                            effectiveCardACoopMode === 'MULTI_TRADER_SINGLE_SCOUT'
                              ? 'border-amber-400 bg-amber-400'
                              : 'border-slate-600'
                          }`}
                        />
                        多带单侦察兵（主账号仅跟单个多带单侦察兵）
                      </span>
                      {effectiveCardACoopMode === 'MULTI_TRADER_SINGLE_SCOUT' && (
                        <span className="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 text-[10px] font-bold shrink-0">
                          当前启用
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-slate-400 mt-1 leading-snug">
                      选择后默认锁定列表中首个挂载多个带单员的侦察兵，主账号仅跟该单个多带单侦察兵开平仓，避免多侦察兵叠加导致主账号同一币种开仓几十次。
                    </div>
                  </button>
                </div>

                {effectiveCardACoopMode === 'MULTI_TRADER_SINGLE_SCOUT' ? (
                  lockedMultiInfo.lockedScout ? (
                    <div className="p-2.5 rounded-lg bg-amber-950/40 border border-amber-500/40 text-[11px] text-amber-200 flex flex-wrap items-center justify-between gap-2">
                      <div className="space-y-0.5">
                        <div className="font-black flex items-center gap-1.5">
                          <Lock size={12} className="text-amber-300 shrink-0" />
                          <span>
                            当前已默认锁定首个多带单侦察兵：【{lockedMultiScoutLabel}】（已挂载 {lockedMultiInfo.lockedScoutTargetCount} 位带单员）
                          </span>
                        </div>
                        <div className="text-amber-100/80">
                          防重提示：主账号已自动屏蔽其他侦察兵的新开仓请求（避免多侦察兵叠加导致主账号同一币种开仓几十次）；已开存量仓位仍可正常跟随平仓。
                          {lockedMultiInfo.multiTraderScouts.length > 1
                            ? ` 当前列表中共有 ${lockedMultiInfo.multiTraderScouts.length} 个多带单侦察兵，系统默认按顺序锁定第 1 个。`
                            : ''}
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="p-2.5 rounded-lg bg-rose-950/40 border border-rose-500/40 text-[11px] text-rose-200 flex flex-wrap items-center justify-between gap-2">
                      <div className="space-y-0.5">
                        <div className="font-black">
                          ⚠️ 提示：当前暂无挂载多位带单员的侦察兵（需挂载 2 位及以上带单员）
                        </div>
                        <div className="text-rose-100/80">
                          请点击下方「+ 增加带单」为任意侦察兵挂载 2 位及以上同平台带单员；就绪后系统将自动默认锁定列表首个多带单侦察兵，此前主账号将暂拦截新开仓。
                        </div>
                      </div>
                    </div>
                  )
                ) : (
                  <div className="px-2.5 py-2 rounded-lg bg-slate-900/75 border border-slate-800 text-[11px] text-slate-400">
                    说明：当前为【单带单侦察兵多兵并发】模式，主账号可同时跟随多个单带单侦察兵；跨侦察兵同币种冲突将严格按下方「主账号实盘开仓总控（首单独占 / 独立分账）」执行。
                  </div>
                )}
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

              {/* 4b. 老数据默认自动跟仓开关（默认仅跟新开仓，可选老数据也自动跟） */}
              <div className="p-3.5 rounded-xl bg-slate-950/85 border border-cyan-500/30 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 font-black text-cyan-300">
                    <ShieldAlert size={14} />
                    <span>老数据默认自动跟仓（双通道统一门禁）</span>
                    <ScoutTermTooltip text="侦察兵开启或绑定瞬间已存在的历史存量仓位记为「老数据」，之后新开或加仓记为「新开仓」；主账号严格跟随侦察兵判定执行" />
                  </div>
                  <span className="text-[10.5px] text-slate-400">
                    主账号严格跟随侦察兵判定 · 保存后立即同步 3 区全景与实盘映射
                  </span>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    onClick={() => {
                      updateDefaultsDraft({ initialPositionPolicy: 'IGNORE_OLD' });
                      setMainCtrlDraft((prev) => ({
                        ...prev,
                        initialPositionPolicy: 'IGNORE_OLD',
                      }));
                    }}
                    className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                      effectiveCardAInitialPolicy === 'IGNORE_OLD'
                        ? 'bg-emerald-500/15 border-emerald-400 text-white shadow-sm'
                        : 'bg-slate-900/75 border-slate-800 text-slate-400 hover:border-slate-600'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-black text-[12px] flex items-center gap-2">
                        <span
                          className={`w-3.5 h-3.5 rounded-full border flex items-center justify-center shrink-0 ${
                            effectiveCardAInitialPolicy === 'IGNORE_OLD'
                              ? 'border-emerald-400 bg-emerald-400'
                              : 'border-slate-600'
                          }`}
                        />
                        仅跟新开仓（老数据不自动跟）
                      </span>
                      <span className="px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 text-[10px] font-bold shrink-0">
                        默认推荐
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-400 mt-1 leading-snug">
                      侦察兵仅在收到后续「新开仓」信号时跟单开仓；接入前已有老数据在 3 区以浅色展示，需补跟可随时点「手动开仓」。
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      updateDefaultsDraft({ initialPositionPolicy: 'MARKET_CATCHUP' });
                      setMainCtrlDraft((prev) => ({
                        ...prev,
                        initialPositionPolicy: 'MARKET_CATCHUP',
                      }));
                    }}
                    className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                      effectiveCardAInitialPolicy === 'MARKET_CATCHUP'
                        ? 'bg-amber-500/15 border-amber-400 text-white shadow-sm'
                        : 'bg-slate-900/75 border-slate-800 text-slate-400 hover:border-slate-600'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-black text-[12px] flex items-center gap-2">
                        <span
                          className={`w-3.5 h-3.5 rounded-full border flex items-center justify-center shrink-0 ${
                            effectiveCardAInitialPolicy === 'MARKET_CATCHUP'
                              ? 'border-amber-400 bg-amber-400'
                              : 'border-slate-600'
                          }`}
                        />
                        老数据也自动跟（含接入前存量持仓）
                      </span>
                      {effectiveCardAInitialPolicy === 'MARKET_CATCHUP' && (
                        <span className="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 text-[10px] font-bold shrink-0">
                          已启用自动补跟
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-slate-400 mt-1 leading-snug">
                      将带单员接入前既有的老数据存量仓位一并视作开仓信号下发给主账号（仍受滑点保护与仓位上限约束）。
                    </div>
                  </button>
                </div>

                {effectiveCardAInitialPolicy === 'MARKET_CATCHUP' && (
                  <div className="p-2.5 rounded-lg bg-amber-950/45 border border-amber-500/45 text-[11px] text-amber-200 flex items-start gap-2">
                    <ShieldAlert size={14} className="text-amber-300 shrink-0 mt-0.5" />
                    <div>
                      <span className="font-black">追高与滑点风险提示：</span>
                      开启「老数据也自动跟」后，系统会按当前市价追跟带单员早期已建仓的历史仓位，若价格已大幅偏离带单均价，可能触发滑点熔断或产生较大建仓价差；建议确认下方防滑点阈值与安全缓冲金设置。
                    </div>
                  </div>
                )}
              </div>

              {/* 5. 平台锁定 · 多带单管理 · 同币种多带单处理设置（统一置入「跟单号实盘开仓设置」框内） */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 pt-1">
                {/* 左侧 7 列：单侦察兵平台锁定与同平台多带单管理 */}
                <div className="lg:col-span-7 p-3.5 rounded-xl bg-slate-950/80 border border-slate-800 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-black text-cyan-300 flex items-center gap-1.5">
                        <Lock size={13} />
                        跟单平台锁定 &amp; 多带单管理
                      </span>
                      <span className="px-2 py-0.5 rounded-md bg-slate-900 border border-slate-700 text-[11px] font-bold text-slate-200">
                        {formatScoutDisplayLabel(activeScout)}
                      </span>
                      {activeScoutLockedExchange ? (
                        <span
                          className={`px-2 py-0.5 rounded-md border text-[10.5px] font-black ${
                            activeScoutLockedExchange === 'OKX'
                              ? 'bg-sky-500/15 border-sky-500/40 text-sky-300'
                              : 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                          }`}
                        >
                          🔒 已锁定 {activeScoutLockedExchange === 'OKX' ? '欧易 OKX' : '币安 Binance'}（单侦察兵不可跨平台混跟）
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 rounded-md bg-slate-900 border border-slate-700 text-[10.5px] text-slate-400">
                          🔓 尚未锁定（绑定首位带单员后自动锁定）
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => onOpenAddTargetModal(activeScout.id)}
                        className="px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-[11px] font-black inline-flex items-center gap-1 cursor-pointer"
                      >
                        <Plus size={12} /> + 增加带单
                      </button>
                      {activeScoutTargets.length > 0 && (
                        <button
                          type="button"
                          onClick={() => onClearScoutPlatformTargets(activeScout)}
                          className="px-2.5 py-1 rounded-lg bg-rose-950/60 hover:bg-rose-900/70 border border-rose-500/40 text-rose-200 text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer"
                          title="清空当前侦察兵已挂载的带单员并解除平台锁定"
                        >
                          <Trash2 size={11} /> 清空平台带单
                        </button>
                      )}
                    </div>
                  </div>

                  {activeScoutTargets.length === 0 ? (
                    <div className="p-3 rounded-lg bg-slate-900/70 border border-dashed border-slate-800 text-[11px] text-slate-400 flex flex-wrap items-center justify-between gap-2">
                      <span>
                        当前「{formatScoutDisplayLabel(activeScout)}」暂未挂载带单员；绑定首位带单员后自动锁定其所属交易所（欧易或币安），后续可同平台继续叠加多位带单员。
                      </span>
                      <button
                        type="button"
                        onClick={() => onOpenAddTargetModal(activeScout.id)}
                        className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-cyan-300 font-bold cursor-pointer shrink-0"
                      >
                        去雷达绑定首位带单员
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-1.5 max-h-44 overflow-y-auto custom-scrollbar pr-0.5">
                      {activeScoutTargets.map((target) => {
                        const isDraining = target.status === 'DRAINING_CLOSE_ONLY';
                        const isPaused = target.status === 'PAUSED';
                        return (
                          <div
                            key={target.targetId}
                            className="px-2.5 py-2 rounded-lg bg-slate-900/90 border border-slate-800 flex flex-wrap items-center justify-between gap-2"
                          >
                            <div className="flex items-center gap-2 min-w-0 flex-wrap">
                              <span className="font-black text-white text-[11.5px] truncate max-w-[160px]">
                                {target.nickname}
                              </span>
                              <span className="font-mono text-[10px] text-slate-400">
                                ID:{target.traderId.slice(0, 12)}
                              </span>
                              <span
                                className={`px-1.5 py-0.2 rounded text-[10px] font-mono font-bold ${
                                  target.exchange === 'OKX'
                                    ? 'bg-sky-500/15 text-sky-300'
                                    : 'bg-amber-500/15 text-amber-300'
                                }`}
                              >
                                {target.exchange}
                              </span>
                              <span className="px-1.5 py-0.2 rounded bg-slate-800 text-slate-300 text-[10px]">
                                {target.connectionMode === 'HIDDEN_API' ? '小号WS' : '免API'}
                              </span>
                              <span
                                className={`px-1.5 py-0.2 rounded text-[10px] font-bold ${
                                  isDraining
                                    ? 'bg-amber-500/20 border border-amber-500/45 text-amber-300'
                                    : isPaused
                                      ? 'bg-slate-800 text-slate-400'
                                      : 'bg-emerald-500/20 border border-emerald-500/40 text-emerald-300'
                                }`}
                              >
                                {isDraining ? '仅盯平仓至平仓' : isPaused ? '已暂停' : '监听中'}
                              </span>
                            </div>

                            <div className="flex items-center gap-1.5 shrink-0">
                              <button
                                type="button"
                                onClick={() => onOpenSwitchTargetModal(activeScout.id, target.targetId)}
                                className="px-2 py-0.5 rounded bg-slate-800 hover:bg-indigo-600/30 border border-slate-700 hover:border-indigo-400/50 text-[10.5px] font-bold text-slate-200 cursor-pointer"
                              >
                                切换
                              </button>
                              {!isDraining && !isPaused && (
                                <button
                                  type="button"
                                  onClick={() => onDrainFollowTarget(activeScout, target)}
                                  className="px-2 py-0.5 rounded bg-amber-950/60 hover:bg-amber-900/70 border border-amber-500/40 text-[10.5px] font-bold text-amber-200 cursor-pointer"
                                  title="屏蔽该带单员后续开仓/加仓，保留存量仓位盯平仓直至空仓"
                                >
                                  仅平仓
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => onStopFollowTarget(activeScout, target)}
                                className="px-2 py-0.5 rounded bg-rose-950/60 hover:bg-rose-900/70 border border-rose-500/40 text-[10.5px] font-bold text-rose-200 cursor-pointer"
                              >
                                停止
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* 右侧 5 列：同币种多带单处理方式（默认选中独立全开） */}
                <div className="lg:col-span-5 p-3.5 rounded-xl bg-slate-950/80 border border-slate-800 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-black text-emerald-300 flex items-center gap-1">
                      <span>同币种多带单处理方式</span>
                      <ScoutTermTooltip text="控制同一侦察兵挂载多个同平台带单员、且多人同时交易同一币种时的开平仓隔离策略" />
                    </span>
                    <span className="text-[10px] text-slate-400">
                      作用于全局默认及当前焦点槽位
                    </span>
                  </div>

                  <div className="space-y-2">
                    <button
                      type="button"
                      onClick={() => {
                        updateDefaultsDraft({ sameSymbolMultiTraderMode: 'ALL_INDEPENDENT' });
                        onUpdateScoutSameSymbolMode(activeScout, 'ALL_INDEPENDENT');
                      }}
                      className={`w-full p-2.5 rounded-xl border text-left transition-all cursor-pointer ${
                        effectiveCardASameSymbolMode === 'ALL_INDEPENDENT'
                          ? 'bg-emerald-500/15 border-emerald-400 text-white'
                          : 'bg-slate-900/75 border-slate-800 text-slate-400 hover:border-slate-600'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-black text-[11.5px] flex items-center gap-1.5">
                          <span
                            className={`w-3 h-3 rounded-full border flex items-center justify-center ${
                              effectiveCardASameSymbolMode === 'ALL_INDEPENDENT'
                                ? 'border-emerald-400 bg-emerald-400'
                                : 'border-slate-600'
                            }`}
                          />
                          每个带单员独立全开（各自独立开平仓）
                        </span>
                        <span className="px-1.5 py-0.2 rounded bg-emerald-500/20 text-emerald-300 text-[10px] font-bold">
                          默认选中
                        </span>
                      </div>
                      <div className="text-[10.5px] text-slate-400 mt-1 leading-snug">
                        按 <span className="font-mono text-cyan-300">scoutId + exchange + traderId + symbol + lotId</span> 独立建立子仓位台账，一位带单员平仓只平自己的批次，绝不误平另一位同币种仓位。
                      </div>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        updateDefaultsDraft({ sameSymbolMultiTraderMode: 'FIRST_ONLY' });
                        onUpdateScoutSameSymbolMode(activeScout, 'FIRST_ONLY');
                      }}
                      className={`w-full p-2.5 rounded-xl border text-left transition-all cursor-pointer ${
                        effectiveCardASameSymbolMode === 'FIRST_ONLY'
                          ? 'bg-amber-500/15 border-amber-400 text-white'
                          : 'bg-slate-900/75 border-slate-800 text-slate-400 hover:border-slate-600'
                      }`}
                    >
                      <div className="flex items-center gap-1.5 font-black text-[11.5px]">
                        <span
                          className={`w-3 h-3 rounded-full border flex items-center justify-center ${
                            effectiveCardASameSymbolMode === 'FIRST_ONLY'
                              ? 'border-amber-400 bg-amber-400'
                              : 'border-slate-600'
                          }`}
                        />
                        同币种仅开首位带单员
                      </div>
                      <div className="text-[10.5px] text-slate-400 mt-1 leading-snug">
                        同一币种已有任一带单员在途持仓时，屏蔽该侦察兵下其他带单员同币种新开信号，仅保留首位仓位与对应平仓信号。
                      </div>
                    </button>
                  </div>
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
                        {formatScoutDisplayLabel(s)}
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
              点击下方按钮从全网搜索雷达或我的收藏中挑选带单员并指派给「{formatScoutDisplayLabel(activeScout)}」，指派后自动继承上方全局默认开仓参数，并支持一键模拟/实盘发车。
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
              const slotTargets = normalizeFollowTargets(
                {
                  ...scout,
                  followTargets:
                    Array.isArray(scout.followTargets) && scout.followTargets.length > 0
                      ? scout.followTargets
                      : extra.followTargets,
                },
                extra.boundTrader
              );
              const activeOrDrainingTargets = slotTargets.filter(
                (t) => t.status === 'ACTIVE' || t.status === 'DRAINING_CLOSE_ONLY'
              );
              const lockedEx = resolveScoutLockedExchange(
                { ...scout, followTargets: slotTargets },
                extra.boundTrader
              );
              const resolvedExchange: 'OKX' | 'BINANCE' =
                lockedEx || extra.boundTrader?.exchange || extra.uiExchange;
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

              const slotTasks = (monitorSnapshot?.tasks || []).filter(
                (t) =>
                  t.scoutId === scout.id ||
                  t.parentScoutId === scout.id ||
                  parseScoutTargetKey(t.scoutId).parentScoutId === scout.id
              );
              const slotTask: MonitorTaskStatusData | null = slotTasks[0] || null;
              const aggregatedTrackedCount = slotTasks.reduce(
                (acc, t) => acc + Number(t.activeTrackedCount || 0),
                0
              );
              const hiddenBadge = isHiddenApi
                ? resolveHiddenApiChannelDisplay(slotTask, scout.enabled)
                : null;

              const isRateLimitedTask = slotTasks.some(
                (t) =>
                  t.status === 'ERROR' &&
                  Boolean(
                    t.rateLimited ||
                      /90801003|429|频率限制|冷却/i.test(t.lastError || '')
                  )
              );
              const syncedSnapshot =
                slotTask &&
                (slotTask.baselineInitialized ||
                  slotTask.lastError ||
                  slotTask.channelErrorDetail ||
                  Array.isArray(slotTask.detectedPositions))
                  ? {
                      isRunning: slotTasks.some((t) => t.status === 'RUNNING'),
                      isRateLimitedCooldown: isRateLimitedTask,
                      cooldownRemainingMs: slotTask.cooldownRemainingMs,
                      status: slotTask.status,
                      lastSuccessAt: slotTask.lastSuccessAt,
                      lastProbeAt: slotTask.lastProbeAt,
                      channelLabel: slotTask.channelStatusLabel,
                      okxProbeTrace: slotTask.lastProbeTrace || scout.okxProbeTrace,
                      balanceSummary:
                        typeof slotTask.subAccountAvailableUsdt === 'number' ||
                        typeof slotTask.subAccountTotalUsdt === 'number' ||
                        typeof slotTask.subAccountFundingUsdt === 'number' ||
                        slotTask.subAccountBalanceError
                          ? {
                              totalBalance: Number(
                                slotTask.subAccountTotalUsdt ??
                                  scout.accountBalance?.totalBalance ??
                                  0
                              ),
                              availableMargin: Number(
                                slotTask.subAccountAvailableUsdt ??
                                  scout.accountBalance?.availableMargin ??
                                  0
                              ),
                              usedMargin: Number(
                                slotTask.subAccountUsedMarginUsdt ??
                                  scout.accountBalance?.usedMargin ??
                                  0
                              ),
                              ...(typeof slotTask.subAccountFundingUsdt === 'number'
                                ? { fundingBalance: slotTask.subAccountFundingUsdt }
                                : {}),
                              ...(slotTask.subAccountBalanceError
                                ? { balanceError: slotTask.subAccountBalanceError }
                                : {}),
                            }
                          : scout.accountBalance || null,
                      lastError: slotTask.lastError,
                      channelErrorDetail: slotTask.channelErrorDetail,
                      positions: slotTasks.flatMap((t) =>
                        Array.isArray(t.detectedPositions) ? t.detectedPositions : []
                      ),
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
                      {/* 1. 侦察兵备注 + 编号 */}
                      <span
                        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-lg text-[11px] font-black border shrink-0 ${
                          isSelected
                            ? 'bg-indigo-500/25 border-indigo-400/60 text-indigo-200'
                            : 'bg-slate-950 border-slate-700 text-slate-300'
                        }`}
                      >
                        {scout.remark ? (
                          <>
                            <span className="text-amber-300">{scout.remark}</span>
                            <span className="text-[10px] font-bold text-slate-400">
                              {scout.name}
                            </span>
                          </>
                        ) : (
                          <span>{scout.name}</span>
                        )}
                      </span>

                      {/* 2. 带单员昵称 + 交易所 */}
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-sm font-black text-white truncate max-w-[170px] sm:max-w-[220px]">
                          {extra.boundTrader?.nickname ||
                            leadTraderName ||
                            (resolvedTraderId ? `ID:${resolvedTraderId.slice(0, 10)}` : '小号只读信号源')}
                        </span>
                        <span
                          className={`text-[10.5px] font-mono px-1.5 py-0.5 rounded font-bold shrink-0 inline-flex items-center gap-1 ${
                            resolvedExchange === 'OKX'
                              ? 'bg-sky-500/15 text-sky-300 border border-sky-500/30'
                              : 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                          }`}
                          title={lockedEx ? `已锁定 ${lockedEx} 平台` : undefined}
                        >
                          {lockedEx && <Lock size={9} />}
                          {resolvedExchange === 'OKX' ? '欧易 OKX' : '币安 Binance'}
                        </span>
                        {activeOrDrainingTargets.length > 1 && (
                          <span className="px-1.5 py-0.5 rounded bg-indigo-500/20 border border-indigo-400/40 text-indigo-200 text-[10px] font-bold shrink-0">
                            {activeOrDrainingTargets.length}位带单
                          </span>
                        )}
                        {effectiveCardACoopMode === 'MULTI_TRADER_SINGLE_SCOUT' && (
                          scout.id === lockedMultiInfo.lockedScoutId ? (
                            <span
                              className="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-400/50 text-amber-200 text-[10px] font-black inline-flex items-center gap-1 shrink-0"
                              title="多带单侦察兵协同模式下，主账号默认锁定跟随此首位多带单侦察兵"
                            >
                              <Lock size={9} /> 主账号默认锁定
                            </span>
                          ) : (
                            <span
                              className="px-1.5 py-0.5 rounded bg-slate-800/90 border border-slate-700 text-slate-400 text-[10px] font-bold shrink-0"
                              title="当前为多带单单侦察模式，该侦察兵的新开仓信号已由协同锁拦截（平仓不受影响）"
                            >
                              ⏸ 协同已拦截新开
                            </span>
                          )
                        )}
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

                      {/* 4. 运行状态标签（未启动 / 🧪 模拟中 / 💰 实盘中）+ 源持仓/异常提示 */}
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

                      {slotTask && (slotTask.lastError || (slotTask.channelErrorDetail && !slotTask.okx59263FallbackActive)) ? (
                        <span
                          title={slotTask.lastError || slotTask.channelErrorDetail}
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[10.5px] font-bold shrink-0 ${
                            slotTask.lastError
                              ? 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                              : 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                          }`}
                        >
                          {slotTask.lastError ? '⚠️ 拉取异常' : '⚠️ 隔离提示'}
                        </span>
                      ) : slotTask && slotTask.baselineInitialized ? (
                        <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-slate-900 border border-slate-700 text-cyan-300 text-[10.5px] font-mono font-bold shrink-0">
                          源持仓 {aggregatedTrackedCount}
                        </span>
                      ) : Array.isArray(scout.detectedPositions) && scout.lastProbeAt ? (
                        <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-slate-900 border border-slate-700 text-cyan-300 text-[10.5px] font-mono font-bold shrink-0">
                          源持仓 {scout.detectedPositions.length}
                        </span>
                      ) : null}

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
                          className={`px-2.5 py-1.5 rounded-lg border text-[11px] font-black flex items-center gap-1 cursor-pointer transition-colors ${
                            isLiveRunning
                              ? 'bg-slate-800/75 hover:bg-slate-700/80 border-slate-700 text-slate-400 hover:text-slate-200 opacity-70 grayscale'
                              : 'bg-emerald-600/20 hover:bg-emerald-600/35 border-emerald-500/45 text-emerald-200'
                          }`}
                          title={
                            isLiveRunning
                              ? '当前已选实盘跟单（模拟跟单已置灰，点击可确认切换）'
                              : `初始模拟虚拟本金 ${resolvedSimCapital.toLocaleString()} USDT（点击一键开跑）`
                          }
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
                          className={`px-2.5 py-1.5 rounded-lg border text-[11px] font-black flex items-center gap-1 cursor-pointer transition-colors ${
                            isSimRunning
                              ? 'bg-slate-800/75 hover:bg-slate-700/80 border-slate-700 text-slate-400 hover:text-slate-200 opacity-70 grayscale'
                              : 'bg-rose-500/15 hover:bg-rose-500/30 border-rose-500/45 text-rose-200'
                          }`}
                          title={
                            isSimRunning
                              ? '当前已选模拟跟单（实盘跟单已置灰，点击可确认切换为实盘）'
                              : '点击确认参数并开启实盘跟单'
                          }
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

                      {/* + 增加带单 / 切换 / 解绑 */}
                      <button
                        type="button"
                        onClick={() => {
                          onSelectScoutId(scout.id);
                          onOpenAddTargetModal(scout.id);
                        }}
                        className="px-2 py-1.5 rounded-lg bg-indigo-600/20 hover:bg-indigo-600/35 border border-indigo-500/40 text-[11px] font-bold text-indigo-200 flex items-center gap-1 cursor-pointer"
                        title="在当前锁定平台下增加一位带单员"
                      >
                        <Plus size={11} /> 增加带单
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          onSelectScoutId(scout.id);
                          onOpenSwitchTargetModal(scout.id);
                        }}
                        className="p-1.5 rounded-lg bg-slate-800/80 hover:bg-slate-700 border border-slate-700/80 text-slate-400 hover:text-cyan-300 cursor-pointer"
                        title="切换该侦察兵的带单员"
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

                  {/* 同平台多带单员挂载详情条（含仅盯平仓/停止/切换快捷控制） */}
                  {activeOrDrainingTargets.length > 0 && (
                    <div
                      className="px-3.5 pb-2.5 pt-1.5 border-t border-slate-800/60 flex flex-wrap items-center gap-1.5 text-[11px]"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <span className="text-slate-500 font-semibold mr-1">
                        挂载带单 ({activeOrDrainingTargets.length}):
                      </span>
                      {activeOrDrainingTargets.map((t) => (
                        <span
                          key={t.targetId}
                          className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-lg border ${
                            t.status === 'DRAINING_CLOSE_ONLY'
                              ? 'bg-amber-950/40 border-amber-500/40 text-amber-200'
                              : 'bg-slate-950/90 border-slate-700/80 text-slate-200'
                          }`}
                        >
                          <span className="font-bold">{t.nickname}</span>
                          {t.status === 'DRAINING_CLOSE_ONLY' && (
                            <span className="text-[10px] text-amber-300 font-bold">
                              [仅盯平仓]
                            </span>
                          )}
                          <button
                            type="button"
                            onClick={() => onOpenSwitchTargetModal(scout.id, t.targetId)}
                            className="text-[10px] text-cyan-300 hover:text-cyan-200 underline cursor-pointer"
                          >
                            切换
                          </button>
                          <button
                            type="button"
                            onClick={() => onStopFollowTarget(scout, t)}
                            className="text-[10px] text-rose-300 hover:text-rose-200 underline cursor-pointer"
                          >
                            停止
                          </button>
                        </span>
                      ))}
                    </div>
                  )}

                  {/* 展开实时公开持仓面板 */}
                  {isPositionsExpanded && (
                    <div
                      className="px-3.5 pb-3 pt-2 border-t border-slate-800/80 bg-slate-950/55"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <TraderLivePositionsDrawer
                        scoutId={scout.id}
                        exchange={resolvedExchange}
                        traderId={resolvedTraderId}
                        isPositionPublic={resolvedIsPublic}
                        connectionMode={extra.connectionMode}
                        hiddenApiCredentials={{
                          apiKey: scout.apiKey,
                          apiSecret: scout.apiSecret,
                          passphrase: scout.passphrase,
                        }}
                        defaultExpanded={true}
                        autoLoad={true}
                        persistKey={`bound:${scout.id}:${resolvedExchange}:${resolvedTraderId}`}
                        syncedSnapshot={syncedSnapshot}
                        onOkxProbeSuccess={(res) => {
                          copySignalStore.updateScoutPatch(scout.id, {
                            detectedPositions: res.detectedPositions,
                            ...(res.okxProbeTrace ? { okxProbeTrace: res.okxProbeTrace } : {}),
                            lastProbeAt: res.timestamp,
                            lastProbeChannel: res.channelSource || 'REST',
                            ...(res.accountBalance ? { accountBalance: res.accountBalance } : {}),
                          });
                        }}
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
                    {scout.remark ? (
                      <span className="inline-flex items-center gap-1">
                        <span className="text-amber-300">{scout.remark}</span>
                        <span className="text-[10px] text-slate-400">{scout.name}</span>
                      </span>
                    ) : (
                      <span>{scout.name}</span>
                    )}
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
                  「<strong className="text-cyan-300">{formatScoutDisplayLabel(confirmLiveToSimScout)}</strong>」当前正在实盘跟单运行中。确认切换后，将立即暂停该路的实盘新开仓信号并开启模拟沙盒试跑（主账号已开实盘存量仓位仍受防爆仓风控保护）。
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
