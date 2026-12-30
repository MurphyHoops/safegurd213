import React, { useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Crown,
  Lock,
  Pause,
  Play,
  RefreshCw,
  Save,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  X,
} from 'lucide-react';
import { copySignalStore } from '../../src/copySignal/copySignalStore';
import { EditableNumberInput } from '../common/EditableNumberInput';
import {
  CopySignalPersistedState,
  ExitStrategyMode,
  formatScoutDisplayLabel,
  getScoutActiveFollowTargetCount,
  normalizeFollowTargets,
  ScoutAccountConfig,
} from '../../src/copySignal/copySignalTypes';
import { Position, SystemSettings, TradeLog } from '../../types';
import {
  BEGINNER_PRESETS,
  ConnectionMode,
  DirectionFilter,
  getBoundLeadTraderDisplay,
  LiveBridgeStateData,
  MonitorSnapshotData,
  MonitorTaskStatusData,
  resolveHiddenApiChannelDisplay,
  ScoutProExtraConfig,
  SimEngineReportData,
} from '../ScoutConfigPanel';
import { ScoutLicenseStatusData, ScoutTier } from '../TierAndActivationModal';
import { ReadOnlyApiPoolAccount } from './scoutInfraStorage';
import { ScoutTermTooltip } from './ScoutTermTooltip';
import { OkxWhitelistIpAlert } from './OkxWhitelistIpAlert';
import { MainAccountTradeLedger } from './MainAccountTradeLedger';
import {
  buildLeadTraderProfileUrl,
  LeadTraderProfileLink,
  resolveScoutBoundTraderProfileUrl,
} from './LeadTraderProfileLink';
import {
  AddPositionPolicy,
  formatMainControlSummary,
  InitialPositionPolicy,
  MAIN_ACCOUNT_DEFAULT_LEVERAGE,
  MainAccountControlConfig,
  MainBufferMode,
  MainScoutSignalSourceMode,
  MainScoutTypeFilterMode,
  MainSingleOrderSizingMode,
  MultiScoutConflictMode,
  ReverseSignalPolicy,
  sanitizeMainAccountControl,
  ScoutMarginMode,
  ScoutOrderType,
} from './scoutOpenParamsStorage';

export interface ScoutVerifyState {
  testing: boolean;
  ok?: boolean;
  text?: string;
  okxSeenIp?: string | null;
  expectedEgressIp?: string | null;
}

export interface ScoutExecutionZoneProps {
  storeState: CopySignalPersistedState;
  proExtrasMap: Record<string, ScoutProExtraConfig>;
  activeScout: ScoutAccountConfig;
  activeScoutIndex: number;
  activeExtra: ScoutProExtraConfig;
  readOnlyPool: ReadOnlyApiPoolAccount[];
  activeMonitorTask: MonitorTaskStatusData | null;
  monitorSnapshot: MonitorSnapshotData | null;
  activeRunMode: 'SIMULATION' | 'LIVE';
  licenseStatus: ScoutLicenseStatusData | null;
  maxHiddenReadOnlyScouts: number;
  hiddenApiScoutCount: number;
  antiLiqUnlocked: boolean;
  verifyState?: ScoutVerifyState;
  onSelectScoutId: (scoutId: string) => void;
  onBatchStartSimulation: () => void;
  onPauseAll: () => void;
  onConnectionModeSwitch: (mode: ConnectionMode) => void;
  onSelectPoolAccount: (accountId: string) => void;
  onExchangeSwitch: (ex: 'OKX' | 'BINANCE') => void;
  onApplyPreset: (preset: (typeof BEGINNER_PRESETS)[number]) => void;
  onVerifyConnection: (scout: ScoutAccountConfig) => void;
  onToggleRun: () => void;
  updateActiveScout: (patch: Partial<ScoutAccountConfig>) => void;
  updateActiveExtra: (patch: Partial<ScoutProExtraConfig>) => void;
  onOpenTierModal: (tier?: ScoutTier, antiLiqAddon?: boolean) => void;
  onGoToInfraZone: () => void;
  onGoToSelectionZone: () => void;
  activeLiveSlotsCount?: number;
  onEmergencyCloseAllLive?: () => Promise<void> | void;
  liveBridgeState?: LiveBridgeStateData | null;
  simEngineReport?: SimEngineReportData | null;
  getMarkPrice?: (symbol: string) => number | undefined;
  onShowToast?: (type: 'success' | 'warn' | 'error', text: string) => void;
  onRetrySync?: () => void;
  systemSettings?: SystemSettings;
  onUpdateSystemSetting?: (key: keyof SystemSettings, value: any) => void;
  mainScoutSignalSource?: MainScoutSignalSourceMode;
  onChangeMainScoutSignalSource?: (mode: MainScoutSignalSourceMode) => void;
  mainSimAllowedScoutIds?: string[];
  mainLiveAllowedScoutIds?: string[];
  onChangeMainAllowedScoutIds?: (mode: 'SIMULATION' | 'LIVE', scoutIds: string[]) => void;
  mainSimScoutTypeMode?: MainScoutTypeFilterMode;
  mainLiveScoutTypeMode?: MainScoutTypeFilterMode;
  onChangeMainScoutTypeMode?: (
    mode: 'SIMULATION' | 'LIVE',
    typeMode: MainScoutTypeFilterMode
  ) => void;
  mainControl?: MainAccountControlConfig;
  onSaveMainControl?: (next: MainAccountControlConfig) => void;
  activePositions?: Position[];
  activeTradeLogs?: TradeLog[];
  realPrices?: Record<string, number>;
}

export const ScoutExecutionZone: React.FC<ScoutExecutionZoneProps> = ({
  storeState,
  proExtrasMap,
  activeScout,
  activeExtra,
  licenseStatus,
  antiLiqUnlocked,
  verifyState,
  onConnectionModeSwitch,
  onSelectPoolAccount,
  onExchangeSwitch,
  onVerifyConnection,
  onToggleRun,
  updateActiveScout,
  updateActiveExtra,
  onOpenTierModal,
  onGoToInfraZone,
  onGoToSelectionZone,
  liveBridgeState = null,
  simEngineReport = null,
  getMarkPrice,
  onShowToast,
  onRetrySync,
  systemSettings,
  onUpdateSystemSetting,
  mainScoutSignalSource = 'LIVE_ONLY',
  onChangeMainScoutSignalSource,
  mainSimAllowedScoutIds = [],
  mainLiveAllowedScoutIds = [],
  onChangeMainAllowedScoutIds,
  mainSimScoutTypeMode = 'SINGLE',
  mainLiveScoutTypeMode = 'SINGLE',
  onChangeMainScoutTypeMode,
  mainControl,
  onSaveMainControl,
  activePositions,
  activeTradeLogs,
  realPrices,
}) => {
  const [confirmMainModeTarget, setConfirmMainModeTarget] = useState<'SIMULATION' | 'LIVE' | null>(null);
  const [mainCtrlExpanded, setMainCtrlExpanded] = useState<boolean>(false);
  const [mainCtrlDraft, setMainCtrlDraft] = useState<MainAccountControlConfig | null>(() =>
    mainControl ? { ...mainControl } : null
  );
  const [mainCtrlDirty, setMainCtrlDirty] = useState<boolean>(false);

  useEffect(() => {
    if (!mainCtrlDirty && mainControl) {
      setMainCtrlDraft({ ...mainControl });
    }
  }, [mainControl, mainCtrlDirty]);

  const updateMainCtrlDraft = (patch: Partial<MainAccountControlConfig>) => {
    setMainCtrlDraft((prev) => (prev ? { ...prev, ...patch } : prev));
    setMainCtrlDirty(true);
  };

  const handleSaveMainCtrlClick = () => {
    if (!mainCtrlDraft || !mainControl || !onSaveMainControl) return;
    const cleaned = sanitizeMainAccountControl(mainCtrlDraft, mainControl);
    onSaveMainControl(cleaned);
    setMainCtrlDraft(cleaned);
    setMainCtrlDirty(false);
  };
  const [singleListCollapsed, setSingleListCollapsed] = useState<{
    SIMULATION: boolean;
    LIVE: boolean;
  }>({ SIMULATION: false, LIVE: false });
  const [multiListCollapsed, setMultiListCollapsed] = useState<{
    SIMULATION: boolean;
    LIVE: boolean;
  }>({ SIMULATION: false, LIVE: false });
  const [multiPickerModalMode, setMultiPickerModalMode] = useState<'SIMULATION' | 'LIVE' | null>(
    null
  );
  const [localScoutTypeMode, setLocalScoutTypeMode] = useState<{
    SIMULATION: MainScoutTypeFilterMode;
    LIVE: MainScoutTypeFilterMode;
  }>({
    SIMULATION: mainSimScoutTypeMode,
    LIVE: mainLiveScoutTypeMode,
  });

  const mainAccountExchange: 'BINANCE' | 'OKX' =
    systemSettings?.activeExchange === 'OKX' ? 'OKX' : 'BINANCE';
  const mainAccountIsLive = Boolean(systemSettings?.realTrading);
  const mainAccountExchangeLabel =
    mainAccountExchange === 'OKX' ? '欧易 OKX' : '币安 Binance';
  const canUpdateMainSettings = Boolean(onUpdateSystemSetting);

  const handleMainExchangeSelect = (ex: 'BINANCE' | 'OKX') => {
    if (!onUpdateSystemSetting || mainAccountExchange === ex) return;
    onUpdateSystemSetting('activeExchange', ex);
    const label = ex === 'OKX' ? '欧易 OKX' : '币安 Binance';
    onShowToast?.(
      'success',
      `已将主账号唯一目标交易所锁定为【${label}】（不影响 ② 区各侦察兵归属）`
    );
  };

  // 按当前激活/收尾带单目标数区分：单带单侦察兵 (<= 1) 与 多带单侦察兵 (>= 2)
  const singleTraderScouts = storeState.scouts.filter(
    (s) => getScoutActiveFollowTargetCount(s, proExtrasMap[s.id]) <= 1
  );
  const multiTraderScouts = storeState.scouts.filter(
    (s) => getScoutActiveFollowTargetCount(s, proExtrasMap[s.id]) >= 2
  );
  const singleTraderScoutIdSet = new Set(singleTraderScouts.map((s) => s.id));
  const multiTraderScoutIdSet = new Set(multiTraderScouts.map((s) => s.id));

  const getMultiTraderSummary = (scout: ScoutAccountConfig) => {
    const ex = proExtrasMap[scout.id];
    const normalized = normalizeFollowTargets(
      {
        ...scout,
        followTargets:
          Array.isArray(scout.followTargets) && scout.followTargets.length > 0
            ? scout.followTargets
            : ex?.followTargets,
      },
      ex?.boundTrader
    ).filter((t) => t.status === 'ACTIVE' || t.status === 'DRAINING_CLOSE_ONLY');
    const names = normalized
      .map((t) => (t.nickname || t.traderId || '').trim())
      .filter(Boolean);
    const preview =
      names.length > 0
        ? names.slice(0, 3).join(' / ') + (names.length > 3 ? ` 等 ${names.length} 位` : '')
        : `${normalized.length} 位带单员`;
    return {
      count: normalized.length,
      preview,
      exchange: (scout.lockedExchange || ex?.uiExchange || scout.targetExchange || 'BINANCE') as
        | 'BINANCE'
        | 'OKX',
    };
  };

  const getEffectiveScoutTypeMode = (targetMode: 'SIMULATION' | 'LIVE'): MainScoutTypeFilterMode => {
    if (onChangeMainScoutTypeMode) {
      return targetMode === 'LIVE' ? mainLiveScoutTypeMode : mainSimScoutTypeMode;
    }
    return localScoutTypeMode[targetMode];
  };

  const handleSetScoutTypeMode = (
    targetMode: 'SIMULATION' | 'LIVE',
    typeMode: MainScoutTypeFilterMode,
    openMultiModalIfMulti = false
  ) => {
    if (onChangeMainScoutTypeMode) {
      onChangeMainScoutTypeMode(targetMode, typeMode);
    } else {
      setLocalScoutTypeMode((prev) => ({ ...prev, [targetMode]: typeMode }));
    }
    if (typeMode === 'MULTI' && openMultiModalIfMulti) {
      setMultiPickerModalMode(targetMode);
    }
  };

  const renderMainAllowedScoutPicker = (
    targetMode: 'SIMULATION' | 'LIVE',
    isCardInactive: boolean
  ) => {
    const isLiveCard = targetMode === 'LIVE';
    const typeMode = getEffectiveScoutTypeMode(targetMode);
    const rawSelectedIds = isLiveCard ? mainLiveAllowedScoutIds : mainSimAllowedScoutIds;
    const validSingleSelectedIds = rawSelectedIds.filter((id) => singleTraderScoutIdSet.has(id));
    const validMultiSelectedIds = rawSelectedIds.filter((id) => multiTraderScoutIdSet.has(id));
    const hasFilter = rawSelectedIds.length > 0;
    const canEdit = Boolean(onChangeMainAllowedScoutIds) && !isCardInactive;
    const canToggleUi = !isCardInactive;
    const isSingleCollapsed = singleListCollapsed[targetMode];
    const isMultiCollapsed = multiListCollapsed[targetMode];

    const toggleScoutId = (scoutId: string) => {
      if (!canEdit || !onChangeMainAllowedScoutIds) return;
      const nextSet = new Set(rawSelectedIds);
      if (nextSet.has(scoutId)) {
        nextSet.delete(scoutId);
      } else {
        nextSet.add(scoutId);
      }
      onChangeMainAllowedScoutIds(targetMode, Array.from(nextSet));
    };

    const handleSelectAllSingle = () => {
      if (!canEdit || !onChangeMainAllowedScoutIds) return;
      onChangeMainAllowedScoutIds(
        targetMode,
        singleTraderScouts.map((s) => s.id)
      );
    };

    const handleClearToAll = () => {
      if (!canEdit || !onChangeMainAllowedScoutIds) return;
      onChangeMainAllowedScoutIds(targetMode, []);
    };

    const accentCheckedClass = isLiveCard
      ? 'border-rose-400/70 bg-rose-500/15 text-rose-100'
      : 'border-emerald-400/70 bg-emerald-500/15 text-emerald-100';
    const accentBadgeClass = isLiveCard
      ? 'bg-rose-500/20 text-rose-200 border border-rose-400/40'
      : 'bg-emerald-500/20 text-emerald-200 border border-emerald-400/40';
    const accentTabActiveClass = isLiveCard
      ? 'bg-rose-500/25 border border-rose-400/70 text-rose-100'
      : 'bg-emerald-500/25 border border-emerald-400/70 text-emerald-100';
    const accentCheckboxClass = isLiveCard ? 'accent-rose-500' : 'accent-emerald-500';

    return (
      <div
        className="mt-3 pt-3 border-t border-slate-700/70 space-y-2.5"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 二选一单选开关：单带单侦察兵 / 多带单侦察兵 */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div
            className="inline-flex items-center p-0.5 rounded-lg bg-slate-950/90 border border-slate-700/80 gap-0.5"
            role="radiogroup"
            aria-label={`${isLiveCard ? '主账号实盘' : '主账号模拟'}侦察兵类型二选一`}
          >
            <button
              type="button"
              role="radio"
              aria-checked={typeMode === 'SINGLE'}
              disabled={!canToggleUi}
              onClick={() => handleSetScoutTypeMode(targetMode, 'SINGLE', false)}
              className={`px-2.5 py-1 rounded-md text-[10.5px] font-bold transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed ${
                typeMode === 'SINGLE'
                  ? accentTabActiveClass
                  : 'border border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              单带单侦察兵 ({singleTraderScouts.length})
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={typeMode === 'MULTI'}
              disabled={!canToggleUi}
              onClick={() => handleSetScoutTypeMode(targetMode, 'MULTI', true)}
              className={`px-2.5 py-1 rounded-md text-[10.5px] font-bold transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed ${
                typeMode === 'MULTI'
                  ? 'bg-indigo-500/25 border border-indigo-400/70 text-indigo-100'
                  : 'border border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              多带单侦察兵 ({multiTraderScouts.length})
            </button>
          </div>

          <span
            className={`text-[10px] px-1.5 py-0.5 rounded font-bold ${
              hasFilter
                ? accentBadgeClass
                : 'bg-slate-800 text-slate-300 border border-slate-700'
            }`}
          >
            {hasFilter ? `已指定 ${rawSelectedIds.length} 个` : '未指定 · 默认全部'}
          </span>
        </div>

        {typeMode === 'SINGLE' ? (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <span className="text-[10.5px] font-bold text-slate-300">
                单带单筛选（可多选 · 不暂停其他）
              </span>
              <div className="flex items-center gap-1.5">
                {singleTraderScouts.length > 0 && (
                  <button
                    type="button"
                    disabled={!canEdit}
                    onClick={handleSelectAllSingle}
                    className="text-[10px] px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-300 font-bold cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    全选单带单
                  </button>
                )}
                {hasFilter && (
                  <button
                    type="button"
                    disabled={!canEdit}
                    onClick={handleClearToAll}
                    className="text-[10px] px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-300 font-bold cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    清空(全部)
                  </button>
                )}
                <button
                  type="button"
                  disabled={!canToggleUi}
                  onClick={() =>
                    setSingleListCollapsed((prev) => ({
                      ...prev,
                      [targetMode]: !prev[targetMode],
                    }))
                  }
                  className="inline-flex items-center gap-0.5 text-[10px] px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 font-bold cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {isSingleCollapsed ? (
                    <>
                      <ChevronDown size={11} />
                      <span>展开</span>
                    </>
                  ) : (
                    <>
                      <ChevronUp size={11} />
                      <span>缩小</span>
                    </>
                  )}
                </button>
              </div>
            </div>

            {isSingleCollapsed ? (
              <div className="text-[10.5px] text-slate-400 bg-slate-950/60 border border-slate-800 rounded-lg px-2.5 py-1.5 flex items-center justify-between gap-2">
                <span className="truncate">
                  已收起单带单列表（共 {singleTraderScouts.length} 个，已选{' '}
                  {validSingleSelectedIds.length} 个）
                </span>
                <button
                  type="button"
                  disabled={!canToggleUi}
                  onClick={() =>
                    setSingleListCollapsed((prev) => ({ ...prev, [targetMode]: false }))
                  }
                  className="text-[10px] text-cyan-300 hover:text-cyan-200 font-bold shrink-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  展开查看
                </button>
              </div>
            ) : singleTraderScouts.length === 0 ? (
              <div className="text-[11px] text-slate-400 bg-slate-950/60 border border-dashed border-slate-700/80 rounded-lg px-2.5 py-2">
                暂无单带单侦察兵（带单目标数 ≤ 1 的侦察兵会显示在此处）
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-36 overflow-y-auto pr-0.5">
                {singleTraderScouts.map((scout) => {
                  const ex = proExtrasMap[scout.id];
                  const isChecked = rawSelectedIds.includes(scout.id);
                  const { leadTraderName } = getBoundLeadTraderDisplay(scout, ex);
                  const targetCount = getScoutActiveFollowTargetCount(scout, ex);
                  const isScoutLive = ex?.runMode === 'LIVE';
                  return (
                    <label
                      key={`${targetMode}_${scout.id}`}
                      className={`flex items-center gap-2 px-2.5 py-1.5 rounded-lg border text-[11px] transition-colors select-none ${
                        isChecked
                          ? accentCheckedClass
                          : 'border-slate-800 bg-slate-950/70 text-slate-300 hover:border-slate-600'
                      } ${!canEdit ? 'opacity-60 cursor-not-allowed' : 'cursor-pointer'}`}
                    >
                      <input
                        type="checkbox"
                        checked={isChecked}
                        disabled={!canEdit}
                        onChange={() => toggleScoutId(scout.id)}
                        className={`w-3.5 h-3.5 shrink-0 ${accentCheckboxClass} ${
                          !canEdit ? 'cursor-not-allowed' : 'cursor-pointer'
                        }`}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="font-bold truncate">{formatScoutDisplayLabel(scout)}</span>
                          <span
                            className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                              scout.enabled ? 'bg-emerald-400' : 'bg-slate-500'
                            }`}
                            title={scout.enabled ? '侦察兵运行中' : '侦察兵已暂停'}
                          />
                        </div>
                        <div className="flex items-center gap-1.5 text-[10px] text-slate-400 truncate mt-0.5">
                          <span className="truncate min-w-0">
                            {targetCount === 0 ? (
                              '未绑定带单'
                            ) : (
                              <LeadTraderProfileLink
                                label={leadTraderName || '已绑定'}
                                url={resolveScoutBoundTraderProfileUrl(scout, ex)}
                                className="text-cyan-300/90 max-w-[120px]"
                                iconSize={9}
                              />
                            )}
                          </span>
                          <span className="text-slate-600">·</span>
                          <span className={isScoutLive ? 'text-rose-300' : 'text-cyan-300'}>
                            {isScoutLive ? '实盘' : '模拟'}
                          </span>
                        </div>
                      </div>
                    </label>
                  );
                })}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-400">
              <span>提示：勾选后仅放行所选侦察兵信号，不勾选默认跟随全部，绝不暂停其他侦察兵</span>
              {validMultiSelectedIds.length > 0 && (
                <span className="text-indigo-300 font-bold">
                  另已选 {validMultiSelectedIds.length} 个多带单
                </span>
              )}
            </div>
          </div>
        ) : (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <span className="text-[10.5px] font-bold text-indigo-200">
                多带单列表（独立台账 · 可弹窗查看与选择）
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={!canToggleUi}
                  onClick={() => setMultiPickerModalMode(targetMode)}
                  className="text-[10px] px-2 py-0.5 rounded bg-indigo-500/20 hover:bg-indigo-500/30 border border-indigo-400/60 text-indigo-200 font-bold cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  弹出查看/选择
                </button>
                {hasFilter && (
                  <button
                    type="button"
                    disabled={!canEdit}
                    onClick={handleClearToAll}
                    className="text-[10px] px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-300 font-bold cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    清空(全部)
                  </button>
                )}
                <button
                  type="button"
                  disabled={!canToggleUi}
                  onClick={() =>
                    setMultiListCollapsed((prev) => ({
                      ...prev,
                      [targetMode]: !prev[targetMode],
                    }))
                  }
                  className="inline-flex items-center gap-0.5 text-[10px] px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 font-bold cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {isMultiCollapsed ? (
                    <>
                      <ChevronDown size={11} />
                      <span>展开</span>
                    </>
                  ) : (
                    <>
                      <ChevronUp size={11} />
                      <span>缩小</span>
                    </>
                  )}
                </button>
              </div>
            </div>

            {isMultiCollapsed ? (
              <div className="text-[10.5px] text-slate-400 bg-slate-950/60 border border-slate-800 rounded-lg px-2.5 py-1.5 flex items-center justify-between gap-2">
                <span className="truncate">
                  已收起多带单列表（共 {multiTraderScouts.length} 个，已选{' '}
                  {validMultiSelectedIds.length} 个）
                </span>
                <button
                  type="button"
                  disabled={!canToggleUi}
                  onClick={() => setMultiPickerModalMode(targetMode)}
                  className="text-[10px] text-indigo-300 hover:text-indigo-200 font-bold shrink-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  弹窗选择
                </button>
              </div>
            ) : multiTraderScouts.length === 0 ? (
              <div className="text-[11px] text-slate-400 bg-slate-950/60 border border-dashed border-indigo-500/35 rounded-lg px-2.5 py-2">
                暂无多带单侦察兵（带单目标数 ≥ 2 的侦察兵会自动列出，可前往 ② 区添加多带单目标）
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-1.5 max-h-36 overflow-y-auto pr-0.5">
                {multiTraderScouts.map((scout) => {
                  const ex = proExtrasMap[scout.id];
                  const isChecked = rawSelectedIds.includes(scout.id);
                  const isScoutLive = ex?.runMode === 'LIVE';
                  const summary = getMultiTraderSummary(scout);
                  return (
                    <label
                      key={`${targetMode}_multi_${scout.id}`}
                      className={`flex items-center gap-2 px-2.5 py-1.5 rounded-lg border text-[11px] transition-colors select-none ${
                        isChecked
                          ? 'border-indigo-400/75 bg-indigo-500/20 text-indigo-100'
                          : 'border-slate-800 bg-slate-950/70 text-slate-300 hover:border-indigo-500/40'
                      } ${!canEdit ? 'opacity-60 cursor-not-allowed' : 'cursor-pointer'}`}
                    >
                      <input
                        type="checkbox"
                        checked={isChecked}
                        disabled={!canEdit}
                        onChange={() => toggleScoutId(scout.id)}
                        className={`w-3.5 h-3.5 shrink-0 accent-indigo-500 ${
                          !canEdit ? 'cursor-not-allowed' : 'cursor-pointer'
                        }`}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="font-bold truncate">{formatScoutDisplayLabel(scout)}</span>
                          <span className="text-[9.5px] px-1.5 py-0.2 rounded bg-indigo-500/20 text-indigo-200 border border-indigo-400/40 font-bold shrink-0">
                            {summary.count} 位带单
                          </span>
                          <span
                            className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                              scout.enabled ? 'bg-emerald-400' : 'bg-slate-500'
                            }`}
                            title={scout.enabled ? '侦察兵运行中' : '侦察兵已暂停'}
                          />
                        </div>
                        <div className="flex items-center gap-1.5 text-[10px] text-slate-400 truncate mt-0.5">
                          <span className="truncate flex items-center gap-1 min-w-0">
                            {(() => {
                              const targets = normalizeFollowTargets(
                                {
                                  ...scout,
                                  followTargets:
                                    Array.isArray(scout.followTargets) && scout.followTargets.length > 0
                                      ? scout.followTargets
                                      : ex?.followTargets,
                                },
                                ex?.boundTrader
                              ).filter(
                                (t) => t.status === 'ACTIVE' || t.status === 'DRAINING_CLOSE_ONLY'
                              );
                              if (targets.length === 0) return summary.preview;
                              return targets.slice(0, 3).map((t, idx) => (
                                <React.Fragment key={t.targetId || `${scout.id}_${t.traderId}_${idx}`}>
                                  <LeadTraderProfileLink
                                    label={t.nickname || t.traderId}
                                    url={buildLeadTraderProfileUrl({
                                      exchange: t.exchange || summary.exchange,
                                      traderId: t.traderId,
                                    })}
                                    className="text-cyan-300/90 max-w-[90px]"
                                    iconSize={9}
                                  />
                                  {idx < Math.min(targets.length, 3) - 1 && (
                                    <span className="text-slate-600 shrink-0">/</span>
                                  )}
                                </React.Fragment>
                              ));
                            })()}
                          </span>
                          <span className="text-slate-600 shrink-0">·</span>
                          <span className={isScoutLive ? 'text-rose-300' : 'text-cyan-300'}>
                            {isScoutLive ? '实盘' : '模拟'}
                          </span>
                        </div>
                      </div>
                    </label>
                  );
                })}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-400">
              <span>提示：保留现有多带单独立台账与信号隔离逻辑，不暂停其他侦察兵</span>
              {validSingleSelectedIds.length > 0 && (
                <span className="text-slate-300 font-bold">
                  另已选 {validSingleSelectedIds.length} 个单带单
                </span>
              )}
            </div>
          </div>
        )}
      </div>
    );
  };

  const handleConfirmMainModeSwitch = () => {
    if (!confirmMainModeTarget || !onUpdateSystemSetting) {
      setConfirmMainModeTarget(null);
      return;
    }
    const target = confirmMainModeTarget;
    setConfirmMainModeTarget(null);
    const nextReal = target === 'LIVE';
    if (Boolean(systemSettings?.realTrading) === nextReal) return;
    onUpdateSystemSetting('realTrading', nextReal);
  };

  return (
    <div className="flex-1 overflow-y-auto overflow-x-hidden p-4 sm:p-5 space-y-5 custom-scrollbar">
      {/* 轻量级引导提示条（置于 ③ 区顶部） */}
      <div className="rounded-xl bg-indigo-950/30 border border-indigo-500/35 px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-2 text-indigo-100 font-semibold">
          <Activity size={14} className="text-indigo-400 shrink-0" />
          <span>
            💡 跟单号默认及单人独立开仓参数位于「② 筛选与编排」
          </span>
        </div>
        <button
          type="button"
          onClick={onGoToSelectionZone}
          className="px-3 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-[11px] font-black text-white shrink-0 cursor-pointer"
        >
          前往 ② 筛选与编排设置 →
        </button>
      </div>

      {/* 卡片 B：主账号实盘开仓总控（迁自 ② 区顶部 -> ③ 区顶部） */}
      {mainControl && mainCtrlDraft && (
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
                        <EditableNumberInput
                          min={0}
                          max={mainCtrlDraft.bufferMode === 'PERCENT' ? 95 : 1000000}
                          step={mainCtrlDraft.bufferMode === 'PERCENT' ? 5 : 50}
                          fallbackValue={0}
                          value={mainCtrlDraft.bufferValue}
                          onValueChange={(v) =>
                            updateMainCtrlDraft({
                              bufferValue: Math.max(0, v),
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
                        <EditableNumberInput
                          min={1}
                          max={50}
                          step={1}
                          integer
                          fallbackValue={6}
                          value={mainCtrlDraft.maxTotalSymbols}
                          onValueChange={(v) =>
                            updateMainCtrlDraft({
                              maxTotalSymbols: Math.min(50, Math.max(1, v)),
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
                        <EditableNumberInput
                          min={10}
                          max={5000000}
                          step={100}
                          fallbackValue={1000}
                          value={mainCtrlDraft.maxSingleSymbolCapitalUsdt}
                          onValueChange={(v) =>
                            updateMainCtrlDraft({
                              maxSingleSymbolCapitalUsdt: Math.max(10, v),
                            })
                          }
                          className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 font-mono text-white"
                        />
                        <span className="text-slate-400 font-mono shrink-0">U</span>
                      </div>
                    </div>
                  </div>

                  {/* 单币单笔开仓数量（保证金口径：固定 U / 扣除缓冲金后可用比例 % 二选一）+ 默认 20x */}
                  <div className="pt-2.5 border-t border-slate-800/80 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label className="text-slate-200 font-bold flex items-center gap-1.5">
                        <span>单币单笔开仓数量</span>
                        <ScoutTermTooltip text="按保证金设置单笔下单大小：固定金额(U) 或 扣除安全缓冲金后的可用保证金比例(%)；默认按 20x 杠杆折算名义仓位，并受安全缓冲金与单币种总仓位上限双重约束。" />
                      </label>
                      <span className="px-2 py-0.5 rounded bg-cyan-500/15 border border-cyan-400/40 text-[10.5px] font-bold text-cyan-200">
                        默认杠杆 {mainCtrlDraft.defaultLeverage || MAIN_ACCOUNT_DEFAULT_LEVERAGE}x · 交易所上限自动适配
                      </span>
                    </div>

                    <div
                      className="grid grid-cols-1 sm:grid-cols-2 gap-2"
                      role="radiogroup"
                      aria-label="主账号单币单笔开仓数量模式二选一"
                    >
                      <div
                        onClick={() =>
                          updateMainCtrlDraft({
                            singleOrderSizingMode: 'FIXED_USDT' as MainSingleOrderSizingMode,
                          })
                        }
                        className={`p-2.5 rounded-xl border cursor-pointer transition-all space-y-1.5 ${
                          (mainCtrlDraft.singleOrderSizingMode ?? 'FIXED_USDT') === 'FIXED_USDT'
                            ? 'bg-emerald-500/15 border-emerald-400/80 text-white'
                            : 'bg-slate-900/70 border-slate-800 text-slate-400 hover:border-slate-600'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] font-black flex items-center gap-1.5">
                            <span
                              className={`w-3.5 h-3.5 rounded-full border-2 flex items-center justify-center shrink-0 ${
                                (mainCtrlDraft.singleOrderSizingMode ?? 'FIXED_USDT') === 'FIXED_USDT'
                                  ? 'border-emerald-400 bg-emerald-950'
                                  : 'border-slate-500 bg-transparent'
                              }`}
                            >
                              {(mainCtrlDraft.singleOrderSizingMode ?? 'FIXED_USDT') === 'FIXED_USDT' && (
                                <span className="w-1.5 h-1.5 rounded-full bg-emerald-300" />
                              )}
                            </span>
                            按固定数量开仓（U）
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                          <EditableNumberInput
                            min={1}
                            max={1000000}
                            step={5}
                            fallbackValue={20}
                            value={mainCtrlDraft.singleOrderFixedUsdt ?? 20}
                            onFocus={() =>
                              updateMainCtrlDraft({
                                singleOrderSizingMode: 'FIXED_USDT' as MainSingleOrderSizingMode,
                              })
                            }
                            onValueChange={(v) =>
                              updateMainCtrlDraft({
                                singleOrderSizingMode: 'FIXED_USDT' as MainSingleOrderSizingMode,
                                singleOrderFixedUsdt: Math.max(1, v),
                              })
                            }
                            className={`w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 font-mono text-white transition-opacity ${
                              (mainCtrlDraft.singleOrderSizingMode ?? 'FIXED_USDT') !== 'FIXED_USDT'
                                ? 'opacity-65 hover:opacity-100 focus:opacity-100'
                                : 'opacity-100'
                            }`}
                          />
                          <span className="text-slate-300 font-mono shrink-0 text-[11px]">
                            U保证金
                          </span>
                        </div>
                      </div>

                      <div
                        onClick={() =>
                          updateMainCtrlDraft({
                            singleOrderSizingMode: 'MARGIN_PERCENT' as MainSingleOrderSizingMode,
                          })
                        }
                        className={`p-2.5 rounded-xl border cursor-pointer transition-all space-y-1.5 ${
                          mainCtrlDraft.singleOrderSizingMode === 'MARGIN_PERCENT'
                            ? 'bg-cyan-500/15 border-cyan-400/80 text-white'
                            : 'bg-slate-900/70 border-slate-800 text-slate-400 hover:border-slate-600'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] font-black flex items-center gap-1.5">
                            <span
                              className={`w-3.5 h-3.5 rounded-full border-2 flex items-center justify-center shrink-0 ${
                                mainCtrlDraft.singleOrderSizingMode === 'MARGIN_PERCENT'
                                  ? 'border-cyan-400 bg-cyan-950'
                                  : 'border-slate-500 bg-transparent'
                              }`}
                            >
                              {mainCtrlDraft.singleOrderSizingMode === 'MARGIN_PERCENT' && (
                                <span className="w-1.5 h-1.5 rounded-full bg-cyan-300" />
                              )}
                            </span>
                            按主账号保证金比例开仓（%）
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                          <EditableNumberInput
                            min={0.1}
                            max={100}
                            step={0.5}
                            fallbackValue={5}
                            value={mainCtrlDraft.singleOrderMarginPct ?? 5}
                            onFocus={() =>
                              updateMainCtrlDraft({
                                singleOrderSizingMode: 'MARGIN_PERCENT' as MainSingleOrderSizingMode,
                              })
                            }
                            onValueChange={(v) =>
                              updateMainCtrlDraft({
                                singleOrderSizingMode: 'MARGIN_PERCENT' as MainSingleOrderSizingMode,
                                singleOrderMarginPct: Math.min(100, Math.max(0.1, v)),
                              })
                            }
                            className={`w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 font-mono text-white transition-opacity ${
                              mainCtrlDraft.singleOrderSizingMode !== 'MARGIN_PERCENT'
                                ? 'opacity-65 hover:opacity-100 focus:opacity-100'
                                : 'opacity-100'
                            }`}
                          />
                          <span className="text-slate-300 font-mono shrink-0 text-[11px]">%</span>
                        </div>
                      </div>
                    </div>

                    <p className="text-[10.5px] text-slate-400 leading-relaxed">
                      说明：填入数值均为单笔开仓<strong className="text-slate-200">保证金</strong>（比例模式按扣除「安全缓冲金」后的可用保证金计算）。默认按{' '}
                      <strong className="text-cyan-300">20x</strong> 杠杆设置与折算名义仓位；若个别币种不支持 20x 或受交易所仓位档位限制，系统会自动遵守交易所允许的最大杠杆向下适配，且最终下单规模仍受「安全缓冲金」与「单币种总仓位上限」双重约束（取安全较小值）。
                    </p>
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
                      <EditableNumberInput
                        min={1}
                        max={120}
                        step={1}
                        integer
                        fallbackValue={5}
                        value={mainCtrlDraft.signalTimeoutSeconds}
                        onValueChange={(v) =>
                          updateMainCtrlDraft({
                            signalTimeoutSeconds: Math.min(120, Math.max(1, v)),
                          })
                        }
                        className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 font-mono text-white"
                      />
                    </div>

                    <div>
                      <label className="text-slate-400 mb-1 block text-[11px]">防滑点追高 (%)</label>
                      <EditableNumberInput
                        min={0.05}
                        max={20}
                        step={0.1}
                        fallbackValue={0.5}
                        value={mainCtrlDraft.maxSlippagePct}
                        onValueChange={(v) =>
                          updateMainCtrlDraft({
                            maxSlippagePct: Math.min(20, Math.max(0.05, v)),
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
      )}

      {/* =================================================================== */}
      {/* 3A. 主账号主控（1.运行模式 / 2.交易所选项 / 3.信号来源 · 仅改顺序与文案）*/}
      {/* =================================================================== */}
      <section className="rounded-2xl bg-slate-950/85 border border-cyan-500/35 p-5 space-y-4">
        <div className="border-b border-slate-800/80 pb-3">
          <h2 className="text-base font-black text-white flex flex-wrap items-center gap-2">
            <ShieldCheck size={17} className="text-cyan-400" />
            <span>主账号主控</span>
            <span className="text-[10.5px] px-2 py-0.5 rounded-md bg-cyan-500/15 border border-cyan-400/40 text-cyan-200 font-bold">
              仅控制主账号 · 不改②区侦察兵
            </span>
          </h2>
          <p className="text-xs text-slate-400 mt-1 leading-relaxed">
            此处只控制<strong className="text-slate-200">主账号自身</strong>的运行模式、交易所与信号来源，不会自动修改 ② 区侦察兵自身的设置。
          </p>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
          {/* 1. 运行模式 */}
          <div className="rounded-xl bg-slate-900/75 border border-slate-800 p-3.5 space-y-2.5 flex flex-col justify-between">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-emerald-500/20 border border-emerald-400/50 text-[11px] font-black text-emerald-200 shrink-0">
                    1
                  </span>
                  <span className="text-xs font-black text-white">运行模式</span>
                </div>
                <span
                  className={`text-[10.5px] font-bold ${
                    mainAccountIsLive ? 'text-rose-300' : 'text-emerald-300'
                  }`}
                >
                  {mainAccountIsLive ? '实盘' : '模拟'}
                </span>
              </div>
              <p className="text-[11px] text-slate-400 leading-relaxed">
                模拟只演练、不发真钱实盘单；实盘按主账号规则执行真实下单。
              </p>
            </div>
            <div
              className="grid grid-cols-2 p-1 rounded-xl bg-slate-950 border border-slate-700/80 gap-1"
              role="radiogroup"
              aria-label="主账号模拟与实盘二选一切换"
            >
              <button
                type="button"
                role="radio"
                aria-checked={!mainAccountIsLive}
                disabled={!canUpdateMainSettings}
                onClick={() => {
                  if (!mainAccountIsLive) return;
                  setConfirmMainModeTarget('SIMULATION');
                }}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer disabled:opacity-50 ${
                  !mainAccountIsLive
                    ? 'bg-emerald-500/20 border border-emerald-400/70 text-emerald-200'
                    : 'border border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                🧪 模拟
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={mainAccountIsLive}
                disabled={!canUpdateMainSettings}
                onClick={() => {
                  if (mainAccountIsLive) return;
                  setConfirmMainModeTarget('LIVE');
                }}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer disabled:opacity-50 ${
                  mainAccountIsLive
                    ? 'bg-rose-500/20 border border-rose-400/70 text-rose-200'
                    : 'border border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                🚀 实盘
              </button>
            </div>
          </div>

          {/* 2. 交易所选项 */}
          <div
            className={`rounded-xl bg-slate-900/75 border p-3.5 space-y-2.5 flex flex-col justify-between transition-colors ${
              mainAccountExchange === 'OKX' ? 'border-sky-500/40' : 'border-amber-500/40'
            }`}
          >
            <div className="space-y-1">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <span
                    className={`inline-flex items-center justify-center w-5 h-5 rounded-full border text-[11px] font-black shrink-0 ${
                      mainAccountExchange === 'OKX'
                        ? 'bg-sky-500/20 border-sky-400/50 text-sky-200'
                        : 'bg-amber-500/20 border-amber-400/50 text-amber-200'
                    }`}
                  >
                    2
                  </span>
                  <span className="text-xs font-black text-white">交易所选项</span>
                </div>
                <span
                  className={`inline-flex items-center gap-1 text-[10.5px] font-bold ${
                    mainAccountExchange === 'OKX' ? 'text-sky-300' : 'text-amber-200'
                  }`}
                >
                  <Lock
                    size={11}
                    className={
                      mainAccountExchange === 'OKX' ? 'text-sky-400' : 'text-amber-400'
                    }
                  />
                  <span>{mainAccountExchange === 'OKX' ? '欧易' : '币安'}</span>
                </span>
              </div>
              <p className="text-[11px] text-slate-400 leading-relaxed">
                选定主账号唯一使用的交易所（二选一），避免同时乱切。
              </p>
            </div>
            <div
              className="grid grid-cols-2 p-1 rounded-xl bg-slate-950 border border-slate-700/80 gap-1"
              role="radiogroup"
              aria-label="主账号唯一目标交易所单选"
              title="主账号目标交易所仅可单选一个（币安或欧易），不会改动 ② 区各侦察兵归属"
            >
              <button
                type="button"
                role="radio"
                aria-checked={mainAccountExchange === 'BINANCE'}
                disabled={!canUpdateMainSettings}
                onClick={() => handleMainExchangeSelect('BINANCE')}
                className={`inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer disabled:opacity-50 ${
                  mainAccountExchange === 'BINANCE'
                    ? 'bg-amber-500/20 border border-amber-400/70 text-amber-200'
                    : 'border border-transparent bg-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                <span
                  className={`w-2.5 h-2.5 rounded-full shrink-0 transition-all ${
                    mainAccountExchange === 'BINANCE'
                      ? 'bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.85)] ring-2 ring-amber-300/40'
                      : 'bg-slate-600'
                  }`}
                />
                <span>币安</span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={mainAccountExchange === 'OKX'}
                disabled={!canUpdateMainSettings}
                onClick={() => handleMainExchangeSelect('OKX')}
                className={`inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer disabled:opacity-50 ${
                  mainAccountExchange === 'OKX'
                    ? 'bg-sky-500/20 border border-sky-400/70 text-sky-200'
                    : 'border border-transparent bg-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                <span
                  className={`w-2.5 h-2.5 rounded-full shrink-0 transition-all ${
                    mainAccountExchange === 'OKX'
                      ? 'bg-sky-400 shadow-[0_0_8px_rgba(56,189,248,0.85)] ring-2 ring-sky-300/40'
                      : 'bg-slate-600'
                  }`}
                />
                <span>欧易</span>
              </button>
            </div>
          </div>

          {/* 3. 获取侦察数据信号来源 */}
          <div className="rounded-xl bg-slate-900/75 border border-slate-800 p-3.5 space-y-2.5 flex flex-col justify-between">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-cyan-500/20 border border-cyan-400/50 text-[11px] font-black text-cyan-200 shrink-0">
                    3
                  </span>
                  <span className="text-xs font-black text-white">获取侦察数据信号来源</span>
                </div>
              </div>
              <p className="text-[11px] text-slate-400 leading-relaxed">
                决定主账号开仓 / 平仓听哪一路侦察兵信号，二选一不混用。
              </p>
            </div>
            <div
              className="flex flex-col p-1 rounded-xl bg-slate-950 border border-slate-700/80 gap-1"
              role="radiogroup"
              aria-label="主账号信号源全局二选一"
              title="仅决定主账号接收哪类侦察兵通道信号；切换不会修改主账号自身模式或 ② 区任何侦察兵状态"
            >
              <button
                type="button"
                role="radio"
                aria-checked={mainScoutSignalSource === 'SIMULATION_ONLY'}
                disabled={!onChangeMainScoutSignalSource}
                onClick={() => {
                  if (mainScoutSignalSource === 'SIMULATION_ONLY') return;
                  onChangeMainScoutSignalSource?.('SIMULATION_ONLY');
                }}
                className={`w-full flex items-center justify-between gap-2 px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer disabled:opacity-50 ${
                  mainScoutSignalSource === 'SIMULATION_ONLY'
                    ? 'bg-cyan-500/20 border border-cyan-400/70 text-cyan-100'
                    : 'border border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                <span>使用侦察兵模拟数据</span>
                <span
                  className={`w-3.5 h-3.5 rounded-full border-2 flex items-center justify-center shrink-0 ${
                    mainScoutSignalSource === 'SIMULATION_ONLY'
                      ? 'border-cyan-400 bg-cyan-950'
                      : 'border-slate-500 bg-transparent'
                  }`}
                >
                  {mainScoutSignalSource === 'SIMULATION_ONLY' && (
                    <span className="w-1.5 h-1.5 rounded-full bg-cyan-300" />
                  )}
                </span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={mainScoutSignalSource === 'LIVE_ONLY'}
                disabled={!onChangeMainScoutSignalSource}
                onClick={() => {
                  if (mainScoutSignalSource === 'LIVE_ONLY') return;
                  onChangeMainScoutSignalSource?.('LIVE_ONLY');
                }}
                className={`w-full flex items-center justify-between gap-2 px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer disabled:opacity-50 ${
                  mainScoutSignalSource === 'LIVE_ONLY'
                    ? 'bg-rose-500/20 border border-rose-400/70 text-rose-100'
                    : 'border border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                <span>使用侦察兵实盘跟单数据</span>
                <span
                  className={`w-3.5 h-3.5 rounded-full border-2 flex items-center justify-center shrink-0 ${
                    mainScoutSignalSource === 'LIVE_ONLY'
                      ? 'border-rose-400 bg-rose-950'
                      : 'border-slate-500 bg-transparent'
                  }`}
                >
                  {mainScoutSignalSource === 'LIVE_ONLY' && (
                    <span className="w-1.5 h-1.5 rounded-full bg-rose-300" />
                  )}
                </span>
              </button>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div
            aria-disabled={mainAccountIsLive}
            className={`p-4 rounded-2xl border-2 text-left transition-all ${
              !mainAccountIsLive
                ? 'bg-emerald-950/35 border-emerald-500 shadow'
                : 'bg-slate-900/45 border-slate-800 opacity-45 grayscale cursor-not-allowed select-none'
            }`}
          >
            <div className="w-full text-left flex items-start justify-between gap-3">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-black text-white">🧪 主账号 · 模拟 (Simulation)</span>
                  <span
                    className={`text-[10px] px-2 py-0.5 rounded font-bold ${
                      !mainAccountIsLive
                        ? 'bg-emerald-500/20 text-emerald-300'
                        : 'bg-slate-800 text-slate-400 border border-slate-700'
                    }`}
                  >
                    {!mainAccountIsLive ? '当前生效' : '已置灰禁用（当前为主账号实盘）'}
                  </span>
                </div>
                <p className="text-xs text-slate-300 mt-1.5 leading-relaxed">
                  用于主账号侧策略 / 开仓 / 风控 / 通道互斥验证，<strong>不执行主账号真实实盘下单</strong>，也不直接修改 ② 区侦察兵自身的「模拟 / 实盘」状态。
                </p>
              </div>
              <div
                className={`w-5 h-5 rounded-full border-2 flex items-center justify-center shrink-0 ${
                  !mainAccountIsLive
                    ? 'border-emerald-400 bg-emerald-500 text-slate-950'
                    : 'border-slate-600'
                }`}
              >
                {!mainAccountIsLive && <Check size={12} strokeWidth={3} />}
              </div>
            </div>
            {renderMainAllowedScoutPicker('SIMULATION', mainAccountIsLive || !canUpdateMainSettings)}
          </div>

          <div
            aria-disabled={!mainAccountIsLive}
            className={`p-4 rounded-2xl border-2 text-left transition-all ${
              mainAccountIsLive
                ? 'bg-rose-950/35 border-rose-500 shadow'
                : 'bg-slate-900/45 border-slate-800 opacity-45 grayscale cursor-not-allowed select-none'
            }`}
          >
            <div className="w-full text-left flex items-start justify-between gap-3">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-black text-white">🚀 主账号 · 实盘 (Live)</span>
                  <span
                    className={`text-[10px] px-2 py-0.5 rounded font-bold ${
                      mainAccountIsLive
                        ? 'bg-rose-500/20 text-rose-300'
                        : 'bg-slate-800 text-slate-400 border border-slate-700'
                    }`}
                  >
                    {mainAccountIsLive
                      ? `当前生效 · ${mainAccountExchangeLabel}`
                      : '已置灰禁用（当前为主账号模拟）'}
                  </span>
                </div>
                <p className="text-xs text-slate-300 mt-1.5 leading-relaxed">
                  用于主账号侧在 <strong>{mainAccountExchangeLabel}</strong> 执行真实实盘下单（仍受现有风控、IP 白名单与通道互斥锁约束），不直接修改 ② 区侦察兵自身的「模拟 / 实盘」状态。
                </p>
              </div>
              <div
                className={`w-5 h-5 rounded-full border-2 flex items-center justify-center shrink-0 ${
                  mainAccountIsLive
                    ? 'border-rose-400 bg-rose-500 text-white'
                    : 'border-slate-600'
                }`}
              >
                {mainAccountIsLive && <Check size={12} strokeWidth={3} />}
              </div>
            </div>
            {renderMainAllowedScoutPicker('LIVE', !mainAccountIsLive || !canUpdateMainSettings)}
          </div>
        </div>

        {/* 主账号开平仓明细记录（严格区分模拟 / 实盘，并与程序「当前持仓」实时同步） */}
        <MainAccountTradeLedger
          mainAccountIsLive={mainAccountIsLive}
          mainAccountExchange={mainAccountExchange}
          activePositions={activePositions}
          activeTradeLogs={activeTradeLogs}
          realPrices={realPrices}
          getMarkPrice={getMarkPrice}
          scouts={storeState.scouts}
          liveBridgeState={liveBridgeState}
          simEngineReport={simEngineReport}
        />

        <div className="px-3.5 py-2 rounded-xl bg-slate-900/80 border border-slate-800 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
          <div className="flex flex-wrap items-center gap-2">
            <span>
              当前生效：模式{' '}
              <strong className={mainAccountIsLive ? 'text-rose-300' : 'text-emerald-300'}>
                {mainAccountIsLive ? '实盘' : '模拟'}
              </strong>{' '}
              · 交易所{' '}
              <strong className="text-amber-200">
                {mainAccountExchange === 'OKX' ? '欧易' : '币安'}
              </strong>{' '}
              · 信号来源{' '}
              <strong
                className={
                  mainScoutSignalSource === 'SIMULATION_ONLY' ? 'text-cyan-300' : 'text-rose-300'
                }
              >
                {mainScoutSignalSource === 'SIMULATION_ONLY'
                  ? '使用侦察兵模拟数据'
                  : '使用侦察兵实盘跟单数据'}
              </strong>
            </span>
            {mainAccountExchange === 'OKX' && systemSettings?.okxSimulated && (
              <span className="px-2 py-0.5 rounded bg-amber-500/15 border border-amber-500/35 text-amber-300 font-bold">
                ① 区已勾选欧易模拟盘 (okxSimulated)
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onGoToInfraZone}
            className="text-cyan-300 hover:text-cyan-200 font-bold underline cursor-pointer shrink-0"
          >
            查看 ① 区主账号 →
          </button>
        </div>
      </section>

      {/* =================================================================== */}
      {/* 4. 防爆仓接管参数、出场三选一、过滤与熔断风控                             */}
      {/* =================================================================== */}
      <section className="rounded-2xl bg-slate-950/85 border border-slate-800 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-3">
          <h2 className="text-sm font-black text-white flex items-center gap-2">
            <Sliders size={16} className="text-cyan-400" />
            <span>出场策略、防爆仓接管与信号风控</span>
          </h2>
          <span className="text-[11px] text-slate-400">
            所有信号过滤、防抖、滑点熔断与非对称防爆仓均在后台精准执行
          </span>
        </div>

        {/* 出场模式三选一 */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
          {([
            {
              mode: 'STRICT_FOLLOW' as ExitStrategyMode,
              title: '1. 随信号平仓 (Strict Follow)',
              desc: '带单员什么时候平仓，你就完全同步跟着平仓出场。',
            },
            {
              mode: 'RESCUE_ONLY' as ExitStrategyMode,
              title: '2. 自主止盈止损 (Rescue Only)',
              desc: '只借带单员的开仓方向，何时止盈止损全按你主系统规则执行。',
            },
            {
              mode: 'ASYMMETRIC_RESCUE' as ExitStrategyMode,
              title: '3. 混合移动止盈+防爆仓（推荐）',
              desc: '赚钱时跟随锁利；亏到红线立即交由主防爆仓引擎对冲救盘。',
            },
          ]).map((item) => {
            const selected = activeScout.exitStrategy === item.mode;
            return (
              <button
                key={item.mode}
                type="button"
                onClick={() => updateActiveScout({ exitStrategy: item.mode })}
                className={`p-3.5 rounded-xl border-2 text-left transition-all cursor-pointer ${
                  selected
                    ? 'bg-cyan-600/20 border-cyan-400 shadow'
                    : 'bg-slate-900/75 border-slate-800 hover:border-slate-600'
                }`}
              >
                <div className="font-black text-white flex items-center justify-between gap-2">
                  <span>{item.title}</span>
                  {selected && <Check size={14} className="text-cyan-300 shrink-0" />}
                </div>
                <div className="text-[11px] text-slate-400 mt-1 leading-relaxed">{item.desc}</div>
              </button>
            );
          })}
        </div>

        {/* 防爆仓保护红线 */}
        <div
          className={`p-4 rounded-xl border space-y-3 text-xs ${
            antiLiqUnlocked
              ? 'bg-emerald-950/20 border-emerald-500/35'
              : 'bg-amber-950/20 border-amber-500/35'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-black text-white">
              {antiLiqUnlocked ? (
                <ShieldCheck size={16} className="text-emerald-400" />
              ) : (
                <Lock size={16} className="text-amber-400" />
              )}
              <span>防爆仓接管保护开关</span>
              <ScoutTermTooltip text="当跟单仓位原始币价反向亏损（不含杠杆）触及红线时，自动屏蔽带单员割肉指令并移交主防爆仓引擎" />
            </div>

            {antiLiqUnlocked ? (
              <label className="inline-flex items-center gap-2 cursor-pointer px-3 py-1 rounded-lg bg-slate-950/80 border border-slate-800">
                <span className="font-bold text-emerald-300">
                  {activeExtra.antiLiqTakeoverEnabled ? '已开启护航' : '已关闭'}
                </span>
                <input
                  type="checkbox"
                  checked={activeExtra.antiLiqTakeoverEnabled}
                  onChange={(e) =>
                    updateActiveExtra({ antiLiqTakeoverEnabled: e.target.checked })
                  }
                  className="w-4 h-4 rounded border-slate-600 bg-slate-950 text-emerald-500"
                />
              </label>
            ) : (
              <button
                type="button"
                onClick={() =>
                  onOpenTierModal(
                    licenseStatus?.tier === 'INTERMEDIATE' ? 'INTERMEDIATE' : 'BASIC',
                    true
                  )
                }
                className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white font-black flex items-center gap-1 cursor-pointer"
              >
                <Crown size={12} /> 解锁防爆仓权益
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-center">
            <div className="sm:col-span-4">
              <label className="text-slate-300 mb-1 flex items-center gap-1">
                <span>接管触发浮亏红线 (% · 原始价差)</span>
                <ScoutTermTooltip text="填负数如 -8，按标的真实价格反向变动百分比计算，不乘杠杆倍数" />
              </label>
              <EditableNumberInput
                max={-1}
                min={-50}
                step={1}
                fallbackValue={-8}
                disabled={antiLiqUnlocked && !activeExtra.antiLiqTakeoverEnabled}
                value={activeScout.rescueTriggerLossPct}
                onValueChange={(v) =>
                  updateActiveScout({
                    rescueTriggerLossPct: Math.min(-1, v),
                  })
                }
                className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 font-mono text-white disabled:opacity-50"
              />
            </div>
            <div className="sm:col-span-8 text-[11px] text-slate-300 leading-relaxed">
              {antiLiqUnlocked
                ? '单笔仓位原始价格亏损触及该百分比时，立刻切断带单员割肉权限并由主防爆仓对冲引擎介入救盘。'
                : `当前【${licenseStatus?.tierName || '免费试用版'}】未解锁实盘防爆仓联动（模拟沙盒仍可照常对比防爆仓护航收益）。`}
            </div>
          </div>
        </div>

        {/* 平仓跟随开关（开仓/加仓/老仓规则统一在 ② 区总控配置） */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs items-center">
          <label className="p-3 rounded-xl bg-slate-900 border border-slate-800 flex items-center justify-between gap-2 cursor-pointer">
            <span className="font-bold text-slate-200 flex items-center gap-1">
              <span>跟随平仓</span>
              <ScoutTermTooltip text="在混合或严格模式下，带单员平仓时同步减仓/平仓（开仓/加仓/老仓映射规则请在 ② 主账号总控设置）" />
            </span>
            <input
              type="checkbox"
              checked={activeExtra.followClose}
              onChange={(e) => updateActiveExtra({ followClose: e.target.checked })}
              className="w-4 h-4 rounded"
            />
          </label>
          <div className="md:col-span-2 px-3.5 py-2.5 rounded-xl bg-slate-900/60 border border-slate-800/80 text-[11px] text-slate-400 flex flex-wrap items-center justify-between gap-2">
            <span>老仓位处理、加仓策略与滑点/超时熔断已整合至「② 筛选与编排 · 主账号实盘开仓总控」。</span>
            <button
              type="button"
              onClick={onGoToSelectionZone}
              className="text-indigo-300 hover:text-indigo-200 font-bold underline cursor-pointer shrink-0"
            >
              前往调整 →
            </button>
          </div>
        </div>

        {/* 防抖、方向、黑白名单、熔断 */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 text-xs">
          <div>
            <label className="text-slate-400 mb-1 flex items-center gap-1">
              <span>信号防抖延迟 (秒)</span>
              <ScoutTermTooltip text="观察信号稳定数秒后再跟单，拦截带单员秒开秒平试单毛刺" />
            </label>
            <EditableNumberInput
              min={0}
              max={60}
              step={1}
              integer
              fallbackValue={0}
              value={activeExtra.debounceSeconds}
              onValueChange={(v) =>
                updateActiveExtra({
                  debounceSeconds: Math.max(0, v),
                })
              }
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-white"
            />
          </div>

          <div>
            <label className="text-slate-400 mb-1 block">跟单方向过滤</label>
            <select
              value={activeExtra.directionFilter}
              onChange={(e) =>
                updateActiveExtra({ directionFilter: e.target.value as DirectionFilter })
              }
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white"
            >
              <option value="BOTH">双向跟随 (多空都跟)</option>
              <option value="LONG">仅做多 (LONG Only)</option>
              <option value="SHORT">仅做空 (SHORT Only)</option>
            </select>
          </div>

          <div>
            <label className="text-slate-400 mb-1 block">币种白名单 (留空不限)</label>
            <input
              type="text"
              value={activeExtra.symbolAllowlistText}
              onChange={(e) => updateActiveExtra({ symbolAllowlistText: e.target.value })}
              placeholder="如：BTCUSDT,ETHUSDT"
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-white"
            />
          </div>

          <div>
            <label className="text-slate-400 mb-1 block">全局屏蔽黑名单</label>
            <input
              type="text"
              value={storeState.globalConfig.symbolBlacklist.join(',')}
              onChange={(e) => {
                const list = e.target.value
                  .split(/[,，\s]+/)
                  .map((s) => s.trim().toUpperCase())
                  .filter(Boolean);
                copySignalStore.updateGlobalConfig({ symbolBlacklist: list });
              }}
              placeholder="如：LUNCUSDT"
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-white"
            />
          </div>

          <div>
            <label className="text-slate-400 mb-1 flex items-center gap-1">
              <span>断连超时熔断 (秒)</span>
              <ScoutTermTooltip text="信号源连续掉线超过该秒数时暂停新开仓，存量仓位仍受护盘保护" />
            </label>
            <EditableNumberInput
              min={10}
              max={300}
              step={5}
              fallbackValue={30}
              value={activeExtra.disconnectFuseSeconds}
              onValueChange={(v) =>
                updateActiveExtra({
                  disconnectFuseSeconds: Math.max(10, v),
                })
              }
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-white"
            />
          </div>

          <div>
            <label className="text-slate-400 mb-1 flex items-center gap-1">
              <span>异常回撤熔断 (%)</span>
              <ScoutTermTooltip text="单路累计净值回撤达到该阈值时自动停跟并告警" />
            </label>
            <EditableNumberInput
              min={3}
              max={80}
              step={1}
              fallbackValue={15}
              value={activeExtra.abnormalDrawdownFusePct}
              onValueChange={(v) =>
                updateActiveExtra({
                  abnormalDrawdownFusePct: Math.max(3, v),
                })
              }
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-white"
            />
          </div>
        </div>

        {/* 沙盒虚拟本金与仿真滑点/手续费 */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs pt-1">
          <div>
            <label className="text-slate-400 mb-1 flex items-center gap-1">
              <span>模拟初始本金 (U)</span>
              <ScoutTermTooltip text="用于沙盒核算该路侦察兵收益率、回撤与毕业资格的虚拟本金（币安默认 10,000U / 欧易默认 5,000U，亦可直接在 ② 区卡片快捷修改）" />
            </label>
            <EditableNumberInput
              min={100}
              step={100}
              fallbackValue={5000}
              value={activeExtra.virtualCapitalUsdt}
              onValueChange={(v) =>
                updateActiveExtra({
                  virtualCapitalUsdt: Math.max(100, v),
                  virtualCapitalCustomized: true,
                })
              }
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-white"
            />
          </div>
          <div>
            <label className="text-slate-400 mb-1 block">沙盒仿真滑点 (%)</label>
            <EditableNumberInput
              min={0}
              max={5}
              step={0.05}
              fallbackValue={0}
              value={activeExtra.simSlippagePct}
              onValueChange={(v) =>
                updateActiveExtra({ simSlippagePct: Math.max(0, v) })
              }
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-white"
            />
          </div>
          <div>
            <label className="text-slate-400 mb-1 block">沙盒仿真 Taker 手续费 (%)</label>
            <EditableNumberInput
              min={0}
              max={1}
              step={0.01}
              fallbackValue={0}
              value={activeExtra.simFeePct}
              onValueChange={(v) =>
                updateActiveExtra({ simFeePct: Math.max(0, v) })
              }
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-white"
            />
          </div>
        </div>
      </section>

      {/* =================================================================== */}
      {/* 6. 单路验证连接与启动/暂停按钮区                                       */}
      {/* =================================================================== */}
      <section className="rounded-2xl bg-slate-950/90 border border-slate-800 p-4 space-y-3">
        {verifyState?.text && (
          <div className="space-y-1.5">
            <div
              className={`px-3.5 py-2.5 rounded-xl border text-xs font-medium flex items-center gap-2 ${
                verifyState.ok
                  ? 'bg-emerald-950/45 border-emerald-500/40 text-emerald-300'
                  : 'bg-rose-950/45 border-rose-500/40 text-rose-300'
              }`}
            >
              {verifyState.ok ? (
                <CheckCircle2 size={15} className="text-emerald-400 shrink-0" />
              ) : (
                <ShieldAlert size={15} className="text-rose-400 shrink-0" />
              )}
              <span>{verifyState.text}</span>
            </div>
            {!verifyState.ok && (
              <OkxWhitelistIpAlert
                errorText={verifyState.text}
                okxSeenIp={verifyState.okxSeenIp}
                expectedEgressIp={verifyState.expectedEgressIp}
                onCopied={(ip) => onShowToast?.('success', `已复制 IP：${ip}`)}
              />
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="text-xs text-slate-400">
            建议先点击「验证连接」确认带单员信号通道畅通，再点右侧启动「{formatScoutDisplayLabel(activeScout)}」。
          </div>

          <div className="flex items-center gap-2.5">
            <button
              type="button"
              disabled={Boolean(verifyState?.testing)}
              onClick={() => onVerifyConnection(activeScout)}
              className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-bold text-slate-100 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw size={13} className={verifyState?.testing ? 'animate-spin' : ''} />
              {verifyState?.testing ? '验证中...' : '验证连接'}
            </button>

            <button
              type="button"
              onClick={onToggleRun}
              className={`px-5 py-2 rounded-xl text-xs font-black text-white flex items-center gap-1.5 shadow cursor-pointer ${
                activeScout.enabled
                  ? 'bg-amber-600 hover:bg-amber-500'
                  : 'bg-gradient-to-r from-emerald-600 to-cyan-600 hover:from-emerald-500 hover:to-cyan-500'
              }`}
            >
              {activeScout.enabled ? (
                <>
                  <Pause size={14} /> 暂停监听
                </>
              ) : (
                <>
                  <Play size={14} /> 启动监听
                </>
              )}
            </button>
          </div>
        </div>
      </section>

      {confirmMainModeTarget && (
        <div
          className="fixed inset-0 z-[10065] bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4 animate-in fade-in duration-150"
          role="dialog"
          aria-modal="true"
        >
          <div
            className={`w-full max-w-md bg-slate-900 border rounded-2xl shadow-2xl p-5 space-y-4 text-xs ${
              confirmMainModeTarget === 'LIVE'
                ? 'border-rose-500/50'
                : 'border-emerald-500/45'
            }`}
          >
            <div className="flex items-start gap-3">
              <div
                className={`w-9 h-9 rounded-xl border flex items-center justify-center shrink-0 ${
                  confirmMainModeTarget === 'LIVE'
                    ? 'bg-rose-500/20 border-rose-500/40 text-rose-400'
                    : 'bg-emerald-500/20 border-emerald-500/40 text-emerald-400'
                }`}
              >
                <ShieldAlert size={18} />
              </div>
              <div className="space-y-1">
                <h3 className="text-sm font-black text-white">
                  {confirmMainModeTarget === 'LIVE'
                    ? `确认将主账号切换为「实盘 (${mainAccountExchangeLabel})」？`
                    : '确认将主账号切换为「模拟 (Simulation)」？'}
                </h3>
                <p className="text-slate-300 leading-relaxed">
                  {confirmMainModeTarget === 'LIVE'
                    ? `切换后仅改变主账号自身的执行模式为实盘（唯一锁定平台：${mainAccountExchangeLabel}，仍受现有风控、IP 白名单与通道互斥锁约束），不会修改 ② 区侦察兵各自的「模拟 / 实盘」状态。`
                    : '切换后仅将主账号自身切为模拟/沙盒模式（不执行主账号真实实盘下单，用于策略/开仓/风控/互斥验证），不会修改 ② 区侦察兵各自的「模拟 / 实盘」状态。'}
                </p>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setConfirmMainModeTarget(null)}
                className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 font-bold cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                onClick={handleConfirmMainModeSwitch}
                className={`px-4 py-2 rounded-xl text-white font-black cursor-pointer ${
                  confirmMainModeTarget === 'LIVE'
                    ? 'bg-rose-600 hover:bg-rose-500'
                    : 'bg-emerald-600 hover:bg-emerald-500'
                }`}
              >
                {confirmMainModeTarget === 'LIVE' ? '确认切换主账号实盘' : '确认切换主账号模拟'}
              </button>
            </div>
          </div>
        </div>
      )}

      {multiPickerModalMode && (() => {
        const isLiveModal = multiPickerModalMode === 'LIVE';
        const rawSelectedIds = isLiveModal ? mainLiveAllowedScoutIds : mainSimAllowedScoutIds;
        const canEditModal = Boolean(onChangeMainAllowedScoutIds);
        const toggleModalScout = (scoutId: string) => {
          if (!onChangeMainAllowedScoutIds) return;
          const nextSet = new Set(rawSelectedIds);
          if (nextSet.has(scoutId)) {
            nextSet.delete(scoutId);
          } else {
            nextSet.add(scoutId);
          }
          onChangeMainAllowedScoutIds(multiPickerModalMode, Array.from(nextSet));
        };

        return (
          <div
            className="fixed inset-0 z-[10066] bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4 animate-in fade-in duration-150"
            role="dialog"
            aria-modal="true"
            aria-label="多带单侦察兵查看与选择"
            onClick={() => setMultiPickerModalMode(null)}
          >
            <div
              className="w-full max-w-lg bg-slate-900 border border-indigo-500/50 rounded-2xl shadow-2xl p-5 space-y-4 text-xs"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-start justify-between gap-3 border-b border-slate-800 pb-3">
                <div>
                  <h3 className="text-sm font-black text-white flex items-center gap-2">
                    <span>多带单侦察兵列表</span>
                    <span className="text-[10px] px-2 py-0.5 rounded bg-indigo-500/20 border border-indigo-400/50 text-indigo-200 font-bold">
                      {isLiveModal ? '主账号实盘' : '主账号模拟'} · 共 {multiTraderScouts.length} 个
                    </span>
                  </h3>
                  <p className="text-[11px] text-slate-400 mt-1">
                    展示所有带单目标数 ≥ 2 的多带单侦察兵名称，支持勾选指定跟单，保留独立台账与信号隔离逻辑，不会暂停其他侦察兵。
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setMultiPickerModalMode(null)}
                  className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
                  aria-label="关闭弹窗"
                >
                  <X size={16} />
                </button>
              </div>

              {multiTraderScouts.length === 0 ? (
                <div className="rounded-xl bg-slate-950/70 border border-dashed border-slate-700 p-5 text-center space-y-2.5">
                  <div className="text-slate-300 font-bold">当前暂无多带单侦察兵</div>
                  <p className="text-[11px] text-slate-400">
                    只有绑定了 ≥ 2 位激活/收尾带单目标的侦察兵才会出现在此列表中，如需配置请前往 ② 区添加带单目标。
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      setMultiPickerModalMode(null);
                      onGoToSelectionZone();
                    }}
                    className="px-3.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-bold cursor-pointer"
                  >
                    前往 ② 区查看
                  </button>
                </div>
              ) : (
                <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
                  {multiTraderScouts.map((scout) => {
                    const ex = proExtrasMap[scout.id];
                    const isChecked = rawSelectedIds.includes(scout.id);
                    const isScoutLive = ex?.runMode === 'LIVE';
                    const summary = getMultiTraderSummary(scout);
                    return (
                      <label
                        key={`modal_multi_${scout.id}`}
                        className={`flex items-start gap-2.5 p-3 rounded-xl border transition-colors select-none ${
                          isChecked
                            ? 'border-indigo-400/80 bg-indigo-500/20 text-indigo-50'
                            : 'border-slate-800 bg-slate-950/70 text-slate-200 hover:border-indigo-500/45'
                        } ${!canEditModal ? 'opacity-60 cursor-not-allowed' : 'cursor-pointer'}`}
                      >
                        <input
                          type="checkbox"
                          checked={isChecked}
                          disabled={!canEditModal}
                          onChange={() => toggleModalScout(scout.id)}
                          className="w-4 h-4 mt-0.5 shrink-0 accent-indigo-500 cursor-pointer disabled:cursor-not-allowed"
                        />
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-xs font-black text-white">
                              {formatScoutDisplayLabel(scout)}
                            </span>
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-500/25 border border-indigo-400/45 text-indigo-200 font-bold">
                              多带单 · {summary.count} 位
                            </span>
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 font-bold">
                              {summary.exchange === 'OKX' ? '欧易 OKX' : '币安 Binance'}
                            </span>
                            <span
                              className={`text-[10px] px-1.5 py-0.5 rounded font-bold ${
                                isScoutLive
                                  ? 'bg-rose-500/20 text-rose-200'
                                  : 'bg-cyan-500/20 text-cyan-200'
                              }`}
                            >
                              {isScoutLive ? '实盘' : '模拟'}
                            </span>
                            <span
                              className={`text-[10px] px-1.5 py-0.5 rounded font-bold ${
                                scout.enabled
                                  ? 'bg-emerald-500/20 text-emerald-300'
                                  : 'bg-slate-800 text-slate-400'
                              }`}
                            >
                              {scout.enabled ? '运行中' : '暂停'}
                            </span>
                          </div>
                          <div className="text-[11px] text-slate-400 flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                            <span className="shrink-0">带单员：</span>
                            {(() => {
                              const targets = normalizeFollowTargets(
                                {
                                  ...scout,
                                  followTargets:
                                    Array.isArray(scout.followTargets) && scout.followTargets.length > 0
                                      ? scout.followTargets
                                      : ex?.followTargets,
                                },
                                ex?.boundTrader
                              ).filter(
                                (t) => t.status === 'ACTIVE' || t.status === 'DRAINING_CLOSE_ONLY'
                              );
                              if (targets.length === 0) {
                                return <span>{summary.preview}</span>;
                              }
                              return targets.map((t, idx) => (
                                <React.Fragment key={t.targetId || `${scout.id}_${t.traderId}_${idx}`}>
                                  <LeadTraderProfileLink
                                    label={t.nickname || t.traderId}
                                    url={buildLeadTraderProfileUrl({
                                      exchange: t.exchange || summary.exchange,
                                      traderId: t.traderId,
                                    })}
                                    className="text-cyan-300/95 font-semibold max-w-[150px]"
                                    iconSize={10}
                                  />
                                  {idx < targets.length - 1 && (
                                    <span className="text-slate-600">/</span>
                                  )}
                                </React.Fragment>
                              ));
                            })()}
                          </div>
                        </div>
                      </label>
                    );
                  })}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-800">
                <div className="flex items-center gap-2">
                  {multiTraderScouts.length > 0 && (
                    <button
                      type="button"
                      disabled={!canEditModal}
                      onClick={() => {
                        if (!onChangeMainAllowedScoutIds) return;
                        onChangeMainAllowedScoutIds(
                          multiPickerModalMode,
                          multiTraderScouts.map((s) => s.id)
                        );
                      }}
                      className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 font-bold cursor-pointer disabled:opacity-50"
                    >
                      全选多带单
                    </button>
                  )}
                  {rawSelectedIds.length > 0 && (
                    <button
                      type="button"
                      disabled={!canEditModal}
                      onClick={() => {
                        if (!onChangeMainAllowedScoutIds) return;
                        onChangeMainAllowedScoutIds(multiPickerModalMode, []);
                      }}
                      className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-300 font-bold cursor-pointer disabled:opacity-50"
                    >
                      清空(默认全部)
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => setMultiPickerModalMode(null)}
                  className="px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-black cursor-pointer"
                >
                  完成
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
};

export default ScoutExecutionZone;
