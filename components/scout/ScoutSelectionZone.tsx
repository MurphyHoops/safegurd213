import React, { useEffect, useRef, useState } from 'react';
import { EditableNumberInput } from '../common/EditableNumberInput';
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
  Wifi,
  Zap,
} from 'lucide-react';
import { copySignalStore } from '../../src/copySignal/copySignalStore';
import { PrivateCopyGuideBanner } from './PrivateCopyGuideAndSearch';
import {
  CopySignalPersistedState,
  detectPrivateLeadTarget,
  FollowTargetConfig,
  formatScoutDisplayLabel,
  getEffectiveSameSymbolMode,
  getEffectiveScoutCooperationMode,
  normalizeFollowTargets,
  parseScoutTargetKey,
  PrivateFollowVerifyResult,
  resolveLockedMultiTraderScout,
  resolveScoutLockedExchange,
  SameSymbolMultiTraderMode,
  ScoutAccountConfig,
  ScoutCooperationMode,
} from '../../src/copySignal/copySignalTypes';
import { SystemSettings } from '../../types';
import {
  clearPositionsDrawerCollapsedState,
  RadarViewTab,
  TraderLivePositionsDrawer,
} from '../LeadTraderSearchModal';
import {
  BEGINNER_PRESETS,
  ConnectionMode,
  DEFAULT_EXTRA_CONFIG,
  getBoundLeadTraderDisplay,
  HiddenApiChannelStatusCard,
  LiveBridgeStateData,
  MonitorSnapshotData,
  MonitorTaskStatusData,
  resolveHiddenApiChannelDisplay,
  ScoutProExtraConfig,
  SimEngineReportData,
} from '../ScoutConfigPanel';
import { ScoutLicenseStatusData, ScoutTier } from '../TierAndActivationModal';
import {
  SCOUT_FAVORITE_TRADERS_UPDATED_EVENT,
  loadFavoriteTraders,
} from './scoutFavoritesStorage';
import {
  buildLeadTraderProfileUrl,
  LeadTraderProfileLink,
  resolveScoutBoundTraderProfileUrl,
} from './LeadTraderProfileLink';
import {
  formatOpenParamsSummary,
  getDefaultVirtualCapitalByExchange,
  InitialPositionPolicy,
  MainAccountControlConfig,
  resolveScoutVirtualCapitalUsdt,
  sanitizeScoutOpenParams,
  ScoutLeverageMode,
  ScoutOpenParamsConfig,
  ScoutOpenSizingMode,
} from './scoutOpenParamsStorage';
import { ScoutOpenParamsModal } from './ScoutOpenParamsModal';
import { ScoutTermTooltip, TermWithTooltip } from './ScoutTermTooltip';
import { ScoutRealtimePanoramaPanel } from './ScoutRealtimePanoramaPanel';
import { DualExchangeWsDiagnosticsBar } from './DualExchangeWsDiagnosticsBar';
import { ReadOnlyApiPoolAccount } from './scoutInfraStorage';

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
  onVerifyPrivateFollowTarget?: (
    scout: ScoutAccountConfig,
    targetPayload: {
      targetId?: string;
      traderId: string;
      nickname: string;
      exchange: 'BINANCE' | 'OKX';
      inviteCode?: string;
      isPrivate?: boolean;
      isPositionPublic?: boolean;
    }
  ) => Promise<PrivateFollowVerifyResult | null>;
  onUpdateScoutSameSymbolMode: (
    scout: ScoutAccountConfig,
    mode: SameSymbolMultiTraderMode
  ) => void;
  onUpdateScoutCooperationMode: (mode: ScoutCooperationMode) => void;
  liveBridgeState?: LiveBridgeStateData | null;
  simEngineReport?: SimEngineReportData | null;
  getMarkPrice?: (symbol: string) => number | undefined;
  onShowToast?: (type: 'success' | 'warn' | 'error', text: string) => void;
  onRetrySync?: () => void;
  readOnlyPool?: ReadOnlyApiPoolAccount[];
  activeMonitorTask?: MonitorTaskStatusData | null;
  maxHiddenReadOnlyScouts?: number;
  hiddenApiScoutCount?: number;
  onConnectionModeSwitch?: (mode: ConnectionMode) => void;
  onSelectPoolAccount?: (accountId: string) => void;
  onExchangeSwitch?: (ex: 'OKX' | 'BINANCE') => void;
  updateActiveScout?: (patch: Partial<ScoutAccountConfig>) => void;
  activeScoutIndex?: number;
  activeRunMode?: 'SIMULATION' | 'LIVE';
  onBatchStartSimulation?: () => void;
  onPauseAll?: () => void;
  onApplyPreset?: (preset: (typeof BEGINNER_PRESETS)[number]) => void;
  updateActiveExtra?: (patch: Partial<ScoutProExtraConfig>) => void;
  activeLiveSlotsCount?: number;
  onEmergencyCloseAllLive?: () => Promise<void> | void;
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
  liveBridgeState = null,
  simEngineReport = null,
  getMarkPrice,
  onShowToast,
  onRetrySync,
  readOnlyPool = [],
  activeMonitorTask = null,
  maxHiddenReadOnlyScouts = 0,
  hiddenApiScoutCount = 0,
  onConnectionModeSwitch,
  onSelectPoolAccount,
  onExchangeSwitch,
  updateActiveScout,
  activeScoutIndex,
  activeRunMode,
  onBatchStartSimulation,
  onPauseAll,
  onApplyPreset,
  updateActiveExtra,
  activeLiveSlotsCount = 0,
  onEmergencyCloseAllLive,
}) => {
  const [inlineApiOpen, setInlineApiOpen] = useState(false);
  const [confirmEmergencyClose, setConfirmEmergencyClose] = useState(false);
  const [isEmergencyClosing, setIsEmergencyClosing] = useState(false);
  const assignedListRef = useRef<HTMLElement | null>(null);
  const [favoriteCount, setFavoriteCount] = useState<number>(() => {
    const favs = loadFavoriteTraders();
    return Array.isArray(favs) ? favs.length : 0;
  });

  // 1A. 「跟单号实盘开仓设置」折叠状态 & 表单草稿（默认折叠为一行摘要）
  const [defaultsExpanded, setDefaultsExpanded] = useState<boolean>(false);
  const [defaultsDraft, setDefaultsDraft] = useState<ScoutOpenParamsConfig>(() => ({
    ...globalOpenParams,
  }));
  const [defaultsDirty, setDefaultsDirty] = useState<boolean>(false);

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
    const syncCount = () => {
      const favs = loadFavoriteTraders();
      setFavoriteCount(Array.isArray(favs) ? favs.length : 0);
    };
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
  const effectiveCardAOldBetterPriceOnly = Boolean(
    defaultsDirty
      ? defaultsDraft.oldPositionBetterPriceOnly
      : globalOpenParams.oldPositionBetterPriceOnly ?? mainControl.oldPositionBetterPriceOnly
  );
  const safeScouts = Array.isArray(storeState?.scouts) ? storeState.scouts : [];
  const lockedMultiInfo = resolveLockedMultiTraderScout(safeScouts, proExtrasMap);
  const lockedMultiScoutLabel = lockedMultiInfo.lockedScout
    ? formatScoutDisplayLabel(lockedMultiInfo.lockedScout)
    : '';

  const assignedScouts = safeScouts.filter((s) =>
    isScoutAssigned(s, getScoutExtra(s))
  );
  const unassignedScouts = safeScouts.filter(
    (s) => !isScoutAssigned(s, getScoutExtra(s))
  );

  const modalScout =
    safeScouts.find((s) => s.id === paramsModalState.scoutId) || null;
  const modalExtra = modalScout ? getScoutExtra(modalScout) : null;

  const maxSlotsDisplay = Math.min(8, maxSimScouts >= 999 ? 8 : maxSimScouts);

  const mainAccountExchange: 'BINANCE' | 'OKX' =
    systemSettings?.activeExchange === 'OKX' ? 'OKX' : 'BINANCE';
  const mainAccountExchangeLabel =
    mainAccountExchange === 'OKX' ? '欧易 OKX' : '币安 Binance';
  const resolvedScoutIndex =
    typeof activeScoutIndex === 'number' && activeScoutIndex >= 0
      ? activeScoutIndex
      : Math.max(
          0,
          safeScouts.findIndex((s) => s.id === activeScout.id)
        );
  const resolvedRunMode: 'SIMULATION' | 'LIVE' =
    activeRunMode ?? (activeExtra.runMode === 'LIVE' ? 'LIVE' : 'SIMULATION');
  const { leadTraderId: boundId, leadTraderName: boundName } = getBoundLeadTraderDisplay(
    activeScout,
    activeExtra
  );
  const slotTagPrefix = `SCOUT_${String(resolvedScoutIndex + 1).padStart(2, '0')}_${(
    activeScout.name || 'SCOUT'
  )
    .replace(/\s+/g, '')
    .slice(0, 10)}`;
  const enabledCount = safeScouts.filter((s) => s.enabled).length;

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
                          {Array.isArray(lockedMultiInfo?.multiTraderScouts) &&
                          lockedMultiInfo.multiTraderScouts.length > 1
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
                      <EditableNumberInput
                        min={5}
                        max={100000}
                        step={5}
                        fallbackValue={20}
                        value={defaultsDraft.fixedMarginUsdt}
                        onValueChange={(v) =>
                          updateDefaultsDraft({
                            fixedMarginUsdt: Math.max(5, v),
                          })
                        }
                        className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 font-mono text-white"
                      />
                      <span className="text-slate-400 font-mono shrink-0">U</span>
                    </div>
                  ) : (
                    <div className="flex items-center gap-1.5">
                      <EditableNumberInput
                        min={0.05}
                        max={20}
                        step={0.1}
                        fallbackValue={1}
                        value={defaultsDraft.sizeRatio}
                        onValueChange={(v) =>
                          updateDefaultsDraft({
                            sizeRatio: Math.max(0.05, v),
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
                    <EditableNumberInput
                      min={1}
                      max={125}
                      step={1}
                      integer
                      fallbackValue={10}
                      disabled={defaultsDraft.leverageMode === 'FOLLOW_TRADER'}
                      value={defaultsDraft.leverage}
                      onValueChange={(v) =>
                        updateDefaultsDraft({
                          leverage: Math.min(125, Math.max(1, v)),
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
                    <EditableNumberInput
                      min={10}
                      max={500000}
                      step={50}
                      fallbackValue={300}
                      value={defaultsDraft.maxTotalCapitalUsdt}
                      onValueChange={(v) =>
                        updateDefaultsDraft({
                          maxTotalCapitalUsdt: Math.max(10, v),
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
                    <EditableNumberInput
                      min={1}
                      max={50}
                      step={1}
                      integer
                      fallbackValue={3}
                      value={defaultsDraft.maxConcurrentPositions}
                      onValueChange={(v) =>
                        updateDefaultsDraft({
                          maxConcurrentPositions: Math.min(50, Math.max(1, v)),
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

                {/* 紧邻下方：老单仅在更优价格时跟进设置 */}
                <label
                  className={`p-3 rounded-xl border flex items-start justify-between gap-3 transition-all cursor-pointer ${
                    effectiveCardAOldBetterPriceOnly
                      ? effectiveCardAInitialPolicy === 'MARKET_CATCHUP'
                        ? 'bg-cyan-500/12 border-cyan-400/70 text-white shadow-sm'
                        : 'bg-cyan-950/30 border-cyan-500/40 text-slate-200'
                      : 'bg-slate-900/65 border-slate-800 text-slate-300 hover:border-slate-600'
                  }`}
                >
                  <div className="flex items-start gap-2.5 min-w-0">
                    <input
                      type="checkbox"
                      checked={effectiveCardAOldBetterPriceOnly}
                      onChange={(e) => {
                        updateDefaultsDraft({
                          oldPositionBetterPriceOnly: e.target.checked,
                        });
                      }}
                      className="mt-0.5 w-4 h-4 rounded border-slate-600 bg-slate-950 text-cyan-400 accent-cyan-400 shrink-0 cursor-pointer"
                    />
                    <div className="min-w-0">
                      <div className="font-black text-[12px] leading-snug text-white flex flex-wrap items-center gap-1.5">
                        <span>老单仅在更优价格时跟进</span>
                        <span className="text-[10.5px] font-bold text-slate-300">
                          （做空当前价高于开仓价、做多当前价低于开仓价，反向绝对不开仓）
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-400 mt-1 leading-snug">
                        做空仅当 <span className="font-mono text-rose-300">当前价 &gt; 带单开仓价</span> 时放行开仓，做多仅当{' '}
                        <span className="font-mono text-emerald-300">当前价 &lt; 带单开仓价</span>{' '}
                        时放行开仓；价格相反、持平或缺少有效价格时绝对拦截不开仓并记录拦截日志。
                      </div>
                    </div>
                  </div>
                  <span
                    className={`px-1.5 py-0.5 rounded text-[10px] font-bold shrink-0 border ${
                      effectiveCardAOldBetterPriceOnly
                        ? effectiveCardAInitialPolicy === 'MARKET_CATCHUP'
                          ? 'bg-cyan-500/20 border-cyan-400/50 text-cyan-200'
                          : 'bg-slate-800 border-slate-600 text-slate-300'
                        : 'bg-slate-900 border-slate-700 text-slate-500'
                    }`}
                  >
                    {effectiveCardAOldBetterPriceOnly
                      ? effectiveCardAInitialPolicy === 'MARKET_CATCHUP'
                        ? '已启用门禁'
                        : '待生效（需选自动跟）'
                      : '未启用'}
                  </span>
                </label>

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
      </div>

      {/* =================================================================== */}
      {/* 策略配置槽位快捷栏（迁自 ③ 区：槽位切换 + 批量启停 + 当前槽位摘要）       */}
      {/* =================================================================== */}
      <section className="rounded-2xl bg-slate-950/85 border border-slate-800 p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 flex-wrap min-w-0">
            <span className="text-xs font-black text-white shrink-0">策略配置槽位：</span>
            {safeScouts.map((scout) => {
              const isSelected = scout.id === activeScout.id;
              const ex = proExtrasMap[scout.id];
              const isLive = ex?.runMode === 'LIVE';
              const { leadTraderName } = getBoundLeadTraderDisplay(scout, ex);
              return (
                <button
                  key={scout.id}
                  type="button"
                  onClick={() => onSelectScoutId(scout.id)}
                  title={
                    leadTraderName
                      ? `${formatScoutDisplayLabel(scout)} · ${leadTraderName}`
                      : formatScoutDisplayLabel(scout)
                  }
                  className={`px-3 py-1.5 rounded-xl border text-xs font-bold flex items-center gap-1.5 cursor-pointer transition-all ${
                    isSelected
                      ? 'bg-indigo-600/25 border-indigo-400 text-white shadow'
                      : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <span
                    className={`w-2 h-2 rounded-full ${
                      scout.enabled ? 'bg-emerald-400 animate-pulse' : 'bg-slate-600'
                    }`}
                  />
                  {scout.remark ? (
                    <span className="inline-flex items-center gap-1">
                      <span className="text-amber-300">{scout.remark}</span>
                      <span className="text-[10px] text-slate-400">{scout.name}</span>
                    </span>
                  ) : (
                    <span>{scout.name}</span>
                  )}
                  <span
                    className={`text-[10px] px-1.5 py-0.2 rounded ${
                      isLive ? 'bg-rose-500/20 text-rose-300' : 'bg-cyan-500/15 text-cyan-300'
                    }`}
                  >
                    {isLive ? '实盘' : '模拟'}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => onBatchStartSimulation?.()}
              className="px-3.5 py-1.5 rounded-xl bg-gradient-to-r from-emerald-600 to-cyan-600 hover:from-emerald-500 hover:to-cyan-500 text-xs font-black text-white flex items-center gap-1.5 shadow cursor-pointer"
              title="将所有已绑定带单员的模拟槽位一键启动（多槽位自动错峰保护）"
            >
              <Play size={13} /> 一键批量启动模拟
            </button>
            <button
              type="button"
              disabled={enabledCount === 0}
              onClick={() => onPauseAll?.()}
              className="px-3.5 py-1.5 rounded-xl bg-slate-800 hover:bg-rose-600/30 border border-slate-700 hover:border-rose-500/50 text-xs font-bold text-slate-200 flex items-center gap-1.5 cursor-pointer disabled:opacity-45"
            >
              <Pause size={13} /> 全部暂停 ({enabledCount})
            </button>
            {onEmergencyCloseAllLive &&
              (confirmEmergencyClose ? (
                <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-rose-950/90 border border-rose-500/60 text-xs">
                  <span className="text-rose-200 font-bold">
                    确认全平 {activeLiveSlotsCount} 个实盘仓位？
                  </span>
                  <button
                    type="button"
                    disabled={isEmergencyClosing}
                    onClick={async () => {
                      setIsEmergencyClosing(true);
                      try {
                        await onEmergencyCloseAllLive();
                      } finally {
                        setIsEmergencyClosing(false);
                        setConfirmEmergencyClose(false);
                      }
                    }}
                    className="px-2.5 py-0.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-black cursor-pointer disabled:opacity-50"
                  >
                    {isEmergencyClosing ? '全平中...' : '确认全平'}
                  </button>
                  <button
                    type="button"
                    disabled={isEmergencyClosing}
                    onClick={() => setConfirmEmergencyClose(false)}
                    className="px-2 py-0.5 rounded-lg bg-slate-800 text-slate-300 font-bold cursor-pointer"
                  >
                    取消
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={activeLiveSlotsCount === 0}
                  onClick={() => setConfirmEmergencyClose(true)}
                  className="px-3.5 py-1.5 rounded-xl bg-rose-950/70 hover:bg-rose-600/80 border border-rose-500/45 text-xs font-black text-rose-200 hover:text-white flex items-center gap-1.5 cursor-pointer disabled:opacity-45"
                  title="紧急市价平掉所有活跃实盘跟单仓位（强制只减仓 reduceOnly）"
                >
                  <ShieldAlert size={13} /> 紧急全平实盘 ({activeLiveSlotsCount})
                </button>
              ))}
          </div>
        </div>

        {/* 当前槽位摘要条 */}
        <div className="px-3.5 py-2.5 rounded-xl bg-slate-900/75 border border-slate-800 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-indigo-500/20 border border-indigo-400/40 text-indigo-200 font-black">
              {activeScout.remark ? (
                <>
                  <span className="text-amber-300">{activeScout.remark}</span>
                  <span className="text-[10px] font-bold text-slate-300">{activeScout.name}</span>
                </>
              ) : (
                <span>{activeScout.name}</span>
              )}
            </span>
            <span className="text-slate-300 inline-flex items-center gap-1 min-w-0">
              <span className="shrink-0">绑定带单员：</span>
              <LeadTraderProfileLink
                label={boundName || (boundId ? `ID:${boundId}` : '尚未绑定')}
                url={resolveScoutBoundTraderProfileUrl(activeScout, activeExtra)}
                className="font-bold text-cyan-300 max-w-[200px]"
                iconSize={11}
              />
            </span>
            {!boundId && !activeScout.apiKey.trim() && (
              <button
                type="button"
                onClick={() => onOpenSearchModal('DISCOVERY')}
                className="text-[11px] px-2 py-0.5 rounded bg-amber-500/20 border border-amber-500/40 text-amber-200 font-bold hover:bg-amber-500/30 cursor-pointer"
              >
                选人绑定
              </button>
            )}
          </div>
          <span className="font-mono text-[11px] text-indigo-300">
            隔离标签：{slotTagPrefix}
          </span>
        </div>
      </section>

      {/* =================================================================== */}
      {/* 二、已指派带单员作战列表（纵向排列 + 快捷发车 + 单人独立参数）            */}
      {/* =================================================================== */}
      <section
        ref={assignedListRef}
        className="rounded-2xl bg-slate-950/85 border border-slate-800 p-4 sm:p-5 space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 pb-3.5">
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <Sparkles size={16} className="text-indigo-400 shrink-0" />
              <h2 className="text-sm sm:text-base font-black text-white">
                已指派带单员作战列表
              </h2>
              <span className="px-2 py-0.5 rounded-md bg-indigo-500/20 border border-indigo-400/40 text-indigo-200 text-[11px] font-mono font-bold">
                已指派 {assignedScouts.length} / {safeScouts.length} 路（上限 {maxSlotsDisplay}）
              </span>
            </div>
            <p className="text-[11px] text-slate-400 mt-1">
              可在此直接一键开启模拟（币安默认 10,000U / 欧易默认 5,000U）或确认启动实盘、微调单人独立开仓参数及展开查看实时公开持仓。
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {safeScouts.length > 0 && (
              <div className="flex items-center gap-1.5 text-xs">
                <span className="text-slate-400 hidden sm:inline">指派目标槽位：</span>
                <select
                  value={activeScout.id}
                  onChange={(e) => onSelectScoutId(e.target.value)}
                  className="px-2.5 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs font-bold text-cyan-300"
                  title="选择搜人雷达默认指派的侦察兵槽位"
                >
                  {safeScouts.map((s) => {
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

        <PrivateCopyGuideBanner />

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
                leadTraderId ||
                (scout.leadPortfolioId || '').trim() ||
                extra.boundTrader?.traderId ||
                '';
              const isHiddenApi = extra.connectionMode === 'HIDDEN_API';
              const primaryTargetForVisibility = activeOrDrainingTargets[0];
              const resolvedIsPublic = Boolean(
                resolvedTraderId &&
                  (primaryTargetForVisibility?.isPositionPublic ??
                    (extra.boundTrader
                      ? extra.boundTrader.isPositionPublic !== false
                      : scout.leadInfo?.positionShow !== false))
              );

              const runMode: 'SIMULATION' | 'LIVE' =
                extra.runMode === 'LIVE' ? 'LIVE' : 'SIMULATION';
              const isSimRunning = scout.enabled && runMode === 'SIMULATION';
              const isLiveRunning = scout.enabled && runMode === 'LIVE';
              const isSelected = scout.id === activeScout.id;
              const hasCustomParams = Boolean(extra.customOpenParams);
              const resolvedParams = extra.customOpenParams ?? globalOpenParams;

              const slotTasks = (Array.isArray(monitorSnapshot?.tasks) ? monitorSnapshot.tasks : []).filter(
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
                      signalSourceTier: slotTask.signalSourceTier,
                      positionReadable: slotTask.positionReadable,
                      positionUnreadableReason: slotTask.positionUnreadableReason,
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
                      binanceCopyWalletOnly: slotTask.binanceCopyWalletOnly,
                      binanceCopyWalletUsdt: slotTask.binanceCopyWalletUsdt,
                      binanceSapiStatusNote: slotTask.binanceSapiStatusNote,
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
              const isEditingCap = editingCapitalScoutId === scout.id;

              const primaryOrPrivateTarget =
                activeOrDrainingTargets.find((t) =>
                  detectPrivateLeadTarget({
                    isPrivate: t.isPrivate,
                    inviteCode: t.inviteCode,
                    privateDetectReason: t.privateDetectReason,
                  }).isPrivate
                ) || activeOrDrainingTargets[0];

              const slotPrivateEval = detectPrivateLeadTarget({
                isPrivate: Boolean(
                  primaryOrPrivateTarget?.isPrivate ||
                    extra.boundTrader?.isPrivate ||
                    slotTask?.isPrivate ||
                    slotTask?.privateRestricted ||
                    slotTask?.privateAppFollowUnverified
                ),
                inviteCode:
                  primaryOrPrivateTarget?.inviteCode ||
                  extra.boundTrader?.inviteCode ||
                  slotTask?.inviteCode,
                isPositionPublic: primaryOrPrivateTarget?.isPositionPublic ?? resolvedIsPublic,
                errorMessage: slotTask?.lastError,
                channelErrorDetail: slotTask?.channelErrorDetail,
                privateDetectReason:
                  primaryOrPrivateTarget?.privateDetectReason ||
                  extra.boundTrader?.privateDetectReason ||
                  slotTask?.privateDetectReason,
              });
              const needsPrivateInviteAction = Boolean(
                slotPrivateEval.isPrivate ||
                  !resolvedIsPublic ||
                  slotTask?.privateRestricted ||
                  slotTask?.privateAppFollowUnverified
              );
              const copyWalletBal =
                slotTask?.exchange === 'BINANCE' &&
                typeof slotTask?.binanceCopyWalletUsdt === 'number' &&
                slotTask.binanceCopyWalletUsdt > 0
                  ? slotTask.binanceCopyWalletUsdt
                  : null;
              const copyWalletErr =
                slotTask?.exchange === 'BINANCE'
                  ? String(slotTask?.binanceCopyWalletError || '').trim()
                  : '';

              // 有跟单持仓或跟单探测数据时默认展开；无数据时保持简洁折叠；用户手动切换后在当前会话内保留其选择
              const hasScoutFollowData = Boolean(
                aggregatedTrackedCount > 0 ||
                  (Array.isArray(syncedSnapshot?.positions) && syncedSnapshot.positions.length > 0) ||
                  (Array.isArray(scout.detectedPositions) && scout.detectedPositions.length > 0) ||
                  copyWalletBal !== null ||
                  (isHiddenApi &&
                    Boolean(
                      syncedSnapshot?.balanceSummary &&
                        ((syncedSnapshot.balanceSummary.totalBalance || 0) > 0 ||
                          (syncedSnapshot.balanceSummary.availableMargin || 0) > 0 ||
                          (syncedSnapshot.balanceSummary.fundingBalance || 0) > 0)
                    ))
              );
              const manualExpandedState = expandedPositionsMap[scout.id];
              const isPositionsExpanded =
                typeof manualExpandedState === 'boolean'
                  ? manualExpandedState
                  : hasScoutFollowData;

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
                        <LeadTraderProfileLink
                          label={
                            extra.boundTrader?.nickname ||
                            leadTraderName ||
                            (resolvedTraderId ? `ID:${resolvedTraderId.slice(0, 10)}` : '小号只读信号源')
                          }
                          url={resolveScoutBoundTraderProfileUrl(scout, extra)}
                          className="text-sm font-black text-white max-w-[190px] sm:max-w-[240px]"
                          iconSize={12}
                        />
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

                      {/* 3. 通道状态灯（一级公域直读 / 二级小号WS / 无法读取） */}
                      {(() => {
                        const isTier1PublicDirect = slotTask?.signalSourceTier === 'PUBLIC_LEAD_DIRECT';
                        const isUnreadableSlot =
                          slotTask?.positionReadable === false || slotTask?.signalSourceTier === 'UNREADABLE';
                        return (
                          <span
                            className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border text-[11px] font-bold shrink-0 ${
                              isUnreadableSlot
                                ? 'bg-rose-500/15 border-rose-500/45 text-rose-200'
                                : isTier1PublicDirect
                                  ? 'bg-emerald-500/15 border-emerald-500/45 text-emerald-200'
                                  : isHiddenApi
                                    ? 'bg-amber-500/10 border-amber-500/35 text-amber-300'
                                    : 'bg-emerald-500/10 border-emerald-500/35 text-emerald-300'
                            }`}
                            title={
                              isUnreadableSlot
                                ? slotTask?.positionUnreadableReason || '无法读取持仓信息'
                                : isTier1PublicDirect
                                  ? isHiddenApi
                                    ? '一级路由：带单员公域直读（小号仅后台记账与流水同步）'
                                    : '一级路由：公开持仓免 API 直连'
                                  : isHiddenApi
                                    ? hiddenBadge?.badgeText || '二级路由：小号只读 API (WS)'
                                    : '公开持仓免 API 直连'
                            }
                          >
                            <span
                              className={`w-2 h-2 rounded-full ${
                                isUnreadableSlot ? 'bg-rose-400' : channelDotClass
                              }`}
                            />
                            {isUnreadableSlot ? (
                              <>
                                <ShieldAlert size={11} /> 无法读取持仓信息
                              </>
                            ) : isTier1PublicDirect ? (
                              <>
                                <ShieldCheck size={11} /> {isHiddenApi ? '公域直读·小号记账' : '公域直读'}
                              </>
                            ) : isHiddenApi ? (
                              <>
                                <KeyRound size={11} /> 小号WS
                              </>
                            ) : (
                              <>
                                <ShieldCheck size={11} /> 免API
                              </>
                            )}
                          </span>
                        );
                      })()}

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

                      {(slotPrivateEval.isPrivate || needsPrivateInviteAction) && (
                        <span
                          title="本程序不能读取私域带单员任何持仓数据信号；私域带单员需在手机 App 中添加并输入邀请码操作"
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[10.5px] font-bold shrink-0 bg-indigo-500/15 border-indigo-400/45 text-indigo-200"
                        >
                          <KeyRound size={10} />
                          🔒 {slotPrivateEval.isPrivate ? '私域 · 不读持仓' : '隐藏 · 需小号'}
                        </span>
                      )}

                      {(() => {
                        const isBinanceCopyWalletRestricted = Boolean(
                          slotTask &&
                            !slotTask.lastError &&
                            slotTask.exchange === 'BINANCE' &&
                            (slotTask.binanceCopyWalletOnly || copyWalletBal !== null) &&
                            aggregatedTrackedCount === 0
                        );
                        const isBinanceCopyWalletBlocked = Boolean(
                          slotTask &&
                            !slotTask.lastError &&
                            slotTask.exchange === 'BINANCE' &&
                            !isBinanceCopyWalletRestricted &&
                            Boolean(copyWalletErr) &&
                            aggregatedTrackedCount === 0
                        );
                        const isSlotUnreadable = Boolean(
                          slotTask &&
                            aggregatedTrackedCount === 0 &&
                            (slotTask.positionReadable === false || slotTask.signalSourceTier === 'UNREADABLE')
                        );

                        if (isSlotUnreadable && slotTask) {
                          return (
                            <span
                              title={
                                slotTask.positionUnreadableReason ||
                                slotTask.lastError ||
                                slotTask.channelErrorDetail ||
                                '无法读取持仓信息'
                              }
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[10.5px] font-bold shrink-0 bg-rose-500/15 border-rose-500/45 text-rose-200"
                            >
                              🔴 无法读取持仓信息
                              {copyWalletBal !== null ? ` · 钱包 ${copyWalletBal.toFixed(2)}U` : ''}
                            </span>
                          );
                        }

                        if (slotTask && (slotTask.lastError || (slotTask.channelErrorDetail && !slotTask.okx59263FallbackActive))) {
                          return (
                            <span
                              title={slotTask.lastError || slotTask.channelErrorDetail}
                              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[10.5px] font-bold shrink-0 ${
                                slotTask.lastError
                                  ? 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                                  : isBinanceCopyWalletRestricted
                                    ? 'bg-cyan-500/10 border-cyan-500/35 text-cyan-200'
                                    : isBinanceCopyWalletBlocked || slotPrivateEval.isPrivate
                                      ? 'bg-amber-500/15 border-amber-500/45 text-amber-200'
                                      : 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                              }`}
                            >
                              {slotTask.lastError
                                ? '🔴 无法读取持仓信息'
                                : isBinanceCopyWalletRestricted
                                  ? `🔴 无法读持仓 · 钱包 ${copyWalletBal !== null ? `${copyWalletBal.toFixed(2)}U` : ''}`
                                  : isBinanceCopyWalletBlocked
                                    ? 'ℹ️ 钱包读取受限'
                                    : slotPrivateEval.isPrivate
                                      ? '🔒 私域 · 不可读持仓'
                                      : 'ℹ️ 通道提示'}
                            </span>
                          );
                        }
                        if (slotTask && slotTask.baselineInitialized) {
                          return (
                            <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-slate-900 border border-slate-700 text-cyan-300 text-[10.5px] font-mono font-bold shrink-0">
                              源持仓 {aggregatedTrackedCount}
                            </span>
                          );
                        }
                        if (Array.isArray(scout.detectedPositions) && scout.lastProbeAt) {
                          return (
                            <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-slate-900 border border-slate-700 text-cyan-300 text-[10.5px] font-mono font-bold shrink-0">
                              源持仓 {scout.detectedPositions.length}
                            </span>
                          );
                        }
                        return null;
                      })()}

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
                          const currentExpanded =
                            typeof expandedPositionsMap[scout.id] === 'boolean'
                              ? expandedPositionsMap[scout.id]
                              : hasScoutFollowData;
                          const nextExpanded = !currentExpanded;
                          if (nextExpanded) {
                            clearPositionsDrawerCollapsedState(
                              `bound:${scout.id}:${resolvedExchange}:${resolvedTraderId}`
                            );
                          }
                          setExpandedPositionsMap((prev) => ({
                            ...prev,
                            [scout.id]: nextExpanded,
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
                      {activeOrDrainingTargets.map((t) => {
                        const tPrivateEval = detectPrivateLeadTarget({
                          isPrivate: t.isPrivate,
                          inviteCode: t.inviteCode,
                          isPositionPublic: t.isPositionPublic,
                          privateDetectReason: t.privateDetectReason,
                        });
                        return (
                          <span
                            key={t.targetId}
                            className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-lg border ${
                              t.status === 'DRAINING_CLOSE_ONLY'
                                ? 'bg-amber-950/40 border-amber-500/40 text-amber-200'
                                : 'bg-slate-950/90 border-slate-700/80 text-slate-200'
                            }`}
                          >
                            <LeadTraderProfileLink
                              label={t.nickname}
                              url={buildLeadTraderProfileUrl({
                                exchange: t.exchange || resolvedExchange,
                                traderId: t.traderId,
                              })}
                              className="font-bold max-w-[160px]"
                              linkClassName="hover:text-cyan-200"
                              iconSize={10}
                            />
                            {tPrivateEval.isPrivate && (
                              <span
                                title="本程序不能读取私域带单员任何持仓数据信号；私域带单员需在手机 App 中添加并输入邀请码"
                                className="text-[10px] font-mono px-1.5 py-0.2 rounded border bg-indigo-500/20 border-indigo-400/45 text-indigo-200"
                              >
                                🔒 私域
                              </span>
                            )}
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
                        );
                      })}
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
                        isPrivate={slotPrivateEval.isPrivate}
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
      {/* 侦察兵槽位实盘路由与一键预设包（迁自 ③ 区：实盘路由 + 三档预设 + A/B 对照）*/}
      {/* =================================================================== */}
      <section className="rounded-2xl bg-slate-950/85 border border-slate-800 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 pb-3">
          <div>
            <h2 className="text-sm font-black text-white flex flex-wrap items-center gap-2">
              <Zap size={16} className="text-amber-400" />
              <span>侦察兵槽位实盘路由与一键预设包</span>
              <span className="text-[10.5px] px-2 py-0.5 rounded-md bg-indigo-500/20 border border-indigo-400/40 text-indigo-200 font-bold">
                仅作用于当前槽位：{formatScoutDisplayLabel(activeScout)}
              </span>
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              侦察兵自身的「模拟 / 实盘」切换已统一收口至「② 筛选与编排」，避免重复配置与状态歧义。
            </p>
          </div>

          <div className="flex items-center gap-2 text-xs">
            <label className="text-slate-400">该侦察兵实盘路由：</label>
            <select
              value={activeScout.targetExchange || 'ACTIVE'}
              onChange={(e) =>
                updateActiveScout?.({
                  targetExchange: e.target.value as 'ACTIVE' | 'BINANCE' | 'OKX',
                })
              }
              className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-cyan-200 font-bold"
            >
              <option value="ACTIVE">跟随 ①/③ 主账号唯一锁定 ({mainAccountExchangeLabel})</option>
              <option value="BINANCE">强制路由到币安 Binance</option>
              <option value="OKX">强制路由到欧易 OKX</option>
            </select>
          </div>
        </div>

        <div className="px-3.5 py-2.5 rounded-xl bg-slate-900/75 border border-slate-800 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-slate-400">当前槽位模式（同步自上方列表）：</span>
            <span
              className={`px-2 py-0.5 rounded-md border font-black text-[11px] ${
                resolvedRunMode === 'LIVE'
                  ? 'bg-rose-500/15 border-rose-500/45 text-rose-200'
                  : 'bg-emerald-500/15 border-emerald-500/45 text-emerald-200'
              }`}
            >
              {resolvedRunMode === 'LIVE' ? '🚀 实盘跟单 (Live)' : '🧪 模拟跟单 (Simulation)'}
            </span>
          </div>
          <button
            type="button"
            onClick={() =>
              assignedListRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
            }
            className="px-2.5 py-1 rounded-lg bg-indigo-600/25 hover:bg-indigo-600/40 border border-indigo-400/45 text-indigo-200 font-bold cursor-pointer"
          >
            定位至上方列表切换 ↑
          </button>
        </div>

        {/* 新手一键预设包 + 双轨对照开关 */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {BEGINNER_PRESETS.map((preset) => {
            const isActive = activeExtra.activePreset === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                onClick={() => onApplyPreset?.(preset)}
                className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                  isActive
                    ? 'bg-indigo-600/20 border-indigo-400 shadow'
                    : 'bg-slate-900/80 border-slate-800 hover:border-slate-600'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-black text-white">{preset.title}</span>
                  <span className="text-[10px] px-2 py-0.5 rounded bg-indigo-500/20 text-indigo-300 border border-indigo-500/35">
                    {preset.badge}
                  </span>
                </div>
                <div className="text-[11px] text-slate-400 mt-1 leading-relaxed">{preset.desc}</div>
              </button>
            );
          })}
        </div>

        <label className="p-3 rounded-xl bg-slate-900/80 border border-slate-800 flex items-center justify-between gap-3 cursor-pointer text-xs">
          <div>
            <div className="font-bold text-slate-200 flex items-center gap-1.5">
              开启「原版照搬 vs 防爆仓护航」双轨 A/B 模拟对照
              <ScoutTermTooltip text="同一批信号同时对比无保护原版跟单与叠加本系统防爆仓救赎后的回撤与收益差异" />
            </div>
          </div>
          <input
            type="checkbox"
            checked={activeExtra.dualTrackCompareEnabled}
            onChange={(e) =>
              updateActiveExtra?.({ dualTrackCompareEnabled: e.target.checked })
            }
            className="w-4 h-4 rounded border-slate-600 bg-slate-950 text-cyan-500 shrink-0"
          />
        </label>
      </section>

      {/* =================================================================== */}
      {/* 信号采集通道与实时连接状态 + 全覆盖实时推送矩阵（迁自 ③ 区）             */}
      {/* =================================================================== */}
      {(() => {
        const hasSavedSubKeys = Boolean(
          activeScout.apiKey.trim() &&
            activeScout.apiSecret.trim() &&
            (activeExtra.uiExchange !== 'OKX' || (activeScout.passphrase || '').trim())
        );
        const publicCooldownSec =
          activeMonitorTask?.rateLimited && activeMonitorTask?.cooldownRemainingMs
            ? Math.ceil(activeMonitorTask.cooldownRemainingMs / 1000)
            : 0;
        return (
          <section className="rounded-2xl bg-slate-950/85 border border-slate-800 p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 pb-3">
              <div>
                <h2 className="text-sm font-black text-white flex items-center gap-2">
                  <Wifi size={16} className="text-cyan-400" />
                  <span>信号采集通道与实时连接状态</span>
                  <ScoutTermTooltip text="公开持仓带单员免 API 直连；若对方关闭公开持仓，可切换为小号只读 API 启用官方私有 WebSocket 毫秒级推流" />
                </h2>
                <p className="text-xs text-slate-400 mt-0.5">
                  支持「公开免 API 直连」与「小号只读 API（私有 WebSocket + REST 自动兜底对账）」动态切换。
                </p>
              </div>

              <div className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-slate-900 border border-slate-800 text-xs">
                <button
                  type="button"
                  onClick={() => onConnectionModeSwitch?.('PUBLIC_DIRECT')}
                  className={`px-3 py-1.5 rounded-lg font-bold transition-all cursor-pointer ${
                    activeExtra.connectionMode === 'PUBLIC_DIRECT'
                      ? 'bg-emerald-600 text-white'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  公开免 API 直连
                </button>
                <button
                  type="button"
                  onClick={() => onConnectionModeSwitch?.('HIDDEN_API')}
                  className={`px-3 py-1.5 rounded-lg font-bold transition-all cursor-pointer ${
                    activeExtra.connectionMode === 'HIDDEN_API'
                      ? 'bg-amber-600 text-white'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  小号只读 API ({hiddenApiScoutCount}/
                  {maxHiddenReadOnlyScouts >= 999 ? '∞' : maxHiddenReadOnlyScouts})
                </button>
              </div>
            </div>

            {/* 通道实时状态展示 */}
            {activeExtra.connectionMode === 'PUBLIC_DIRECT' ? (
              <div className="rounded-xl bg-slate-900/80 border border-slate-800 p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`px-2.5 py-1 rounded-lg border font-bold ${
                      publicCooldownSec > 0
                        ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                        : activeMonitorTask?.positionReadable === false ||
                            activeMonitorTask?.signalSourceTier === 'UNREADABLE'
                          ? 'bg-rose-500/15 border-rose-500/45 text-rose-200'
                          : activeScout.enabled && activeMonitorTask?.status === 'RUNNING'
                            ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                            : activeMonitorTask?.status === 'ERROR'
                              ? 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                              : 'bg-slate-800 border-slate-700 text-slate-300'
                    }`}
                  >
                    {publicCooldownSec > 0
                      ? `🟡 触发币安防限流退避冷却中 (${publicCooldownSec}s)`
                      : activeMonitorTask?.positionReadable === false ||
                          activeMonitorTask?.signalSourceTier === 'UNREADABLE'
                        ? '🔴 无法读取持仓信息'
                        : activeScout.enabled && activeMonitorTask?.status === 'RUNNING'
                          ? '🟢 公开持仓安全轮询在线（全局错峰防限流）'
                          : activeMonitorTask?.status === 'ERROR'
                            ? '🔴 无法读取持仓信息（公域采集异常）'
                            : '⚪ 公域直连待启动'}
                  </span>
                  <span className="text-slate-400 font-mono">
                    信号源交易所：{activeExtra.uiExchange === 'OKX' ? '欧易 OKX' : '币安 Binance'}
                  </span>
                </div>

                <div className="flex items-center gap-2">
                  <select
                    value={activeExtra.uiExchange}
                    onChange={(e) =>
                      onExchangeSwitch?.(e.target.value === 'OKX' ? 'OKX' : 'BINANCE')
                    }
                    className="px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white"
                  >
                    <option value="BINANCE">币安 Binance 公域</option>
                    <option value="OKX">欧易 OKX 公域</option>
                  </select>
                  {activeMonitorTask?.lastSuccessAt && (
                    <span className="text-[11px] font-mono text-slate-400">
                      最近同步{' '}
                      {new Date(activeMonitorTask.lastSuccessAt).toLocaleTimeString('zh-CN', {
                        hour12: false,
                      })}
                    </span>
                  )}
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                {/* 已从 ① 侦察兵编制同步的小号只读 API 信息 */}
                <div className="p-3.5 rounded-xl bg-amber-950/20 border border-amber-500/35 space-y-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-bold text-amber-300 flex items-center gap-2">
                      <KeyRound size={14} />
                      <TermWithTooltip
                        label="小号只读采集密钥（同步自 ① 侦察兵编制）"
                        term="Private WS + REST"
                        tip="在 ① 账户与基建的「侦察兵编制管理」配置并保存后，此处自动同步无需重复填写；仅需读取权限，严禁开交易/提现权限"
                      />
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={onGoToInfraZone}
                        className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold cursor-pointer"
                      >
                        前往 ① 侦察兵编制配置
                      </button>
                      <button
                        type="button"
                        onClick={() => setInlineApiOpen((prev) => !prev)}
                        className="px-2.5 py-1 rounded-lg bg-amber-600/25 hover:bg-amber-600/40 border border-amber-500/40 text-amber-200 font-bold cursor-pointer"
                      >
                        {inlineApiOpen ? '收起密钥微调框' : '微调密钥'}
                      </button>
                    </div>
                  </div>

                  <div className="p-2.5 rounded-lg bg-slate-950/80 border border-slate-800 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`px-2 py-0.5 rounded font-mono text-[10px] font-bold ${
                          activeExtra.uiExchange === 'OKX'
                            ? 'bg-sky-500/15 text-sky-300 border border-sky-500/30'
                            : 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                        }`}
                      >
                        {activeExtra.uiExchange === 'OKX' ? '欧易 OKX' : '币安 Binance'}
                      </span>
                      {hasSavedSubKeys ? (
                        <span className="text-emerald-300 font-semibold">
                          ✅ 已同步 ① 区密钥：
                          <span className="font-mono ml-1 text-slate-200">
                            {activeScout.apiKey.slice(0, 6)}...{activeScout.apiKey.slice(-4)}
                          </span>
                          （可直接启动模拟/实盘，无需重复填写）
                        </span>
                      ) : (
                        <span className="text-amber-300 font-semibold">
                          ⚠️ 「{formatScoutDisplayLabel(activeScout)}」尚未在 ① 区保存只读 API 密钥，请前往 ① 区补全或点击右侧微调
                        </span>
                      )}
                    </div>

                    {Array.isArray(readOnlyPool) && readOnlyPool.length > 0 && (
                      <select
                        value=""
                        onChange={(e) => {
                          if (e.target.value) onSelectPoolAccount?.(e.target.value);
                        }}
                        className="px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700 text-[11px] text-slate-300"
                        title="快速导入历史保存的小号密钥"
                      >
                        <option value="">快捷导入历史小号...</option>
                        {readOnlyPool.map((p) => (
                          <option key={p.id} value={p.id}>
                            [{p.exchange}] {p.label} ({(p.apiKey || '').slice(0, 6)}...)
                          </option>
                        ))}
                      </select>
                    )}
                  </div>

                  {inlineApiOpen && (
                    <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5 pt-1">
                      <div>
                        <label className="block text-slate-400 mb-1">信号源平台</label>
                        <select
                          value={activeExtra.uiExchange}
                          onChange={(e) =>
                            onExchangeSwitch?.(e.target.value === 'OKX' ? 'OKX' : 'BINANCE')
                          }
                          className="w-full px-2.5 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white"
                        >
                          <option value="OKX">欧易 OKX (Private WS)</option>
                          <option value="BINANCE">币安 Binance (User Data Stream)</option>
                        </select>
                      </div>
                      <div>
                        <label className="block text-slate-400 mb-1">只读 API Key</label>
                        <input
                          type="text"
                          value={activeScout.apiKey}
                          onChange={(e) => updateActiveScout?.({ apiKey: e.target.value })}
                          placeholder="填入小号只读 API Key"
                          className="w-full px-2.5 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-white"
                        />
                      </div>
                      <div>
                        <label className="block text-slate-400 mb-1">只读 Secret Key</label>
                        <input
                          type="password"
                          value={activeScout.apiSecret}
                          onChange={(e) => updateActiveScout?.({ apiSecret: e.target.value })}
                          placeholder="••••••••••••"
                          className="w-full px-2.5 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-white"
                        />
                      </div>
                      {activeExtra.uiExchange === 'OKX' && (
                        <div>
                          <label className="block text-amber-300 mb-1">欧易 Passphrase</label>
                          <input
                            type="password"
                            value={activeScout.passphrase || ''}
                            onChange={(e) => updateActiveScout?.({ passphrase: e.target.value })}
                            placeholder="API 密码"
                            className="w-full px-2.5 py-2 rounded-lg bg-slate-950 border border-amber-500/40 font-mono text-white"
                          />
                        </div>
                      )}
                    </div>
                  )}

                  {/* 实时私有 WS / REST 状态卡片 */}
                  <HiddenApiChannelStatusCard
                    task={activeMonitorTask}
                    enabled={activeScout.enabled}
                    exchange={activeExtra.uiExchange}
                  />
                </div>
              </div>
            )}

            <DualExchangeWsDiagnosticsBar
              title="全覆盖实时推送矩阵（主账号 + 全部跟单号 · 币安 / 欧易）"
              defaultExpanded={false}
              showEventsFeed={true}
              focusScoutId={activeScout.id}
              onRetryBackendSync={onRetrySync}
            />
          </section>
        );
      })()}

      <ScoutRealtimePanoramaPanel
        scouts={safeScouts}
        proExtrasMap={proExtrasMap}
        storeState={storeState}
        monitorSnapshot={monitorSnapshot}
        liveBridgeState={liveBridgeState}
        simEngineReport={simEngineReport}
        getMarkPrice={getMarkPrice}
        onShowToast={onShowToast}
        onRetrySync={onRetrySync}
        onGoToInfraZone={onGoToInfraZone}
      />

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
