import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  CheckCircle2,
  Compass,
  Crown,
  Maximize2,
  Minus,
  Pause,
  Play,
  Settings2,
  ShieldAlert,
  Sliders,
  X,
} from 'lucide-react';
import { ENABLE_COMMERCIAL_LIMIT } from '../config/commercialConfig';
import { copySignalEngine } from '../src/copySignal/copySignalEngine';
import {
  copySignalStore,
  getNextDefaultScoutName,
} from '../src/copySignal/copySignalStore';
import { dualExchangeWsClient } from '../src/realtime/dualExchangeWsClient';
import { scoutRealtimeEventBus } from '../src/realtime/scoutRealtimeEventBus';
import { scoutSseClient } from '../src/realtime/scoutSseClient';
import {
  formatFetchErrorMessage,
  isGatewayRateLimited,
  markGatewayRateLimited,
  resilientFetch,
} from '../src/utils/apiFetch';
import { OkxWhitelistIpAlert } from './scout/OkxWhitelistIpAlert';
import {
  ArchivedFollowTargetRecord,
  CopySignalPersistedState,
  detectPrivateLeadTarget,
  FollowTargetConfig,
  formatScoutDisplayLabel,
  getEffectiveSameSymbolMode,
  getEffectiveScoutCooperationMode,
  LockedScoutExchange,
  normalizeFollowTargets,
  normalizeScoutRemark,
  parseScoutTargetKey,
  PrivateFollowVerifyResult,
  PrivateFollowVerifyStatus,
  resolveLockedMultiTraderScout,
  resolveScoutLockedExchange,
  SameSymbolMultiTraderMode,
  ScoutAccountConfig,
  ScoutCooperationMode,
  ScoutExchangeType,
  ScoutLeadInfo,
} from '../src/copySignal/copySignalTypes';
import { Position, SystemSettings, TradeLog } from '../types';
import {
  LeadTraderSearchModal,
  RadarScoutSlotOption,
  RadarViewTab,
  SearchAssignmentIntent,
  StandardizedLeadTrader,
} from './LeadTraderSearchModal';
import {
  TierAndActivationModal,
  ScoutLicenseStatusData,
  ScoutTier,
} from './TierAndActivationModal';
import {
  BEGINNER_PRESETS,
  buildScoutMonitorSyncBundle,
  buildScoutTaskPayloadHelper,
  ConnectionMode,
  DEFAULT_EXTRA_CONFIG,
  DEFAULT_REFERRAL_CONFIG,
  getBoundLeadTraderDisplay,
  LiveBridgeStateData,
  loadProExtrasMap,
  MonitorSnapshotData,
  MonitorTaskStatusData,
  resolveHiddenApiChannelDisplay,
  saveProExtrasMap,
  SCOUT_PRO_EXTRAS_UPDATED_EVENT,
  ScoutProExtraConfig,
  ScoutReferralConfigData,
  ScoutSandboxReportView,
  SimEngineReportData,
  SimScoutReportData,
  SimTradeRecordData,
} from './ScoutConfigPanel';
import {
  LEAD_TRADER_MODE_UPDATED_EVENT,
  LeadTraderModeConfig,
  loadLeadTraderModeConfig,
  loadReadOnlyApiPool,
  READONLY_POOL_UPDATED_EVENT,
  ReadOnlyApiPoolAccount,
  saveLeadTraderModeConfig,
} from './scout/scoutInfraStorage';
import {
  getDefaultVirtualCapitalByExchange,
  GLOBAL_OPEN_PARAMS_STORAGE_KEY,
  GLOBAL_OPEN_PARAMS_UPDATED_EVENT,
  InitialPositionPolicy,
  loadGlobalOpenParams,
  loadMainAccountControl,
  MAIN_CONTROL_STORAGE_KEY,
  MAIN_CONTROL_UPDATED_EVENT,
  MainAccountControlConfig,
  resolveScoutVirtualCapitalUsdt,
  saveGlobalOpenParams,
  saveMainAccountControl,
  ScoutOpenParamsConfig,
} from './scout/scoutOpenParamsStorage';
import { ScoutInfraZone } from './scout/ScoutInfraZone';
import { ScoutSelectionZone } from './scout/ScoutSelectionZone';
import {
  ScoutExecutionZone,
  ScoutVerifyState,
} from './scout/ScoutExecutionZone';
import {
  MonitorSubTab,
  ScoutReportMonitorZone,
} from './scout/ScoutReportMonitorZone';

export type ScoutUnifiedTab =
  | 'infra'
  | 'selection'
  | 'execution'
  | 'monitor'
  | 'config'
  | 'mapping';

export type ScoutWorkflowZone = 'infra' | 'selection' | 'execution' | 'monitor';

function normalizeWorkflowZone(tab?: ScoutUnifiedTab): ScoutWorkflowZone {
  if (tab === 'infra') return 'infra';
  if (tab === 'execution') return 'execution';
  if (tab === 'monitor' || tab === 'mapping') return 'monitor';
  return 'selection';
}

export interface ScoutUnifiedHubProps {
  isOpen: boolean;
  onClose: () => void;
  defaultTab?: ScoutUnifiedTab;
  getMarkPrice?: (symbol: string) => number | undefined;
  systemSettings?: SystemSettings;
  onUpdateSystemSetting?: (key: keyof SystemSettings, value: any) => void;
  allowMinimize?: boolean;
  activePositions?: Position[];
  activeTradeLogs?: TradeLog[];
  realPrices?: Record<string, number>;
}

const SCOUT_MINIMIZED_KEY = 'SCOUT_MODAL_MINIMIZED';
const SCOUT_SELECTED_ID_KEY = 'SAVIOR_SCOUT_SELECTED_ID_V1';
const SCOUT_SELECTED_ID_UPDATED_EVENT = 'SCOUT_SELECTED_ID_UPDATED';

const SYNC_MIN_INTERVAL_MS = 2500;
const SYNC_DEBOUNCE_MS = 900;
const SYNC_TIMEOUT_MS = 18000;
const SYNC_RECONCILE_TIMEOUT_MS = 22000;
const SYNC_429_BASE_COOLDOWN_MS = 10000;
const SYNC_429_MAX_COOLDOWN_MS = 60000;
const SYNC_TRANSIENT_BASE_BACKOFF_MS = 5000;
const SYNC_TRANSIENT_MAX_BACKOFF_MS = 30000;
const SYNC_BANNER_FAIL_THRESHOLD = 2;
const SYNC_ERROR_THROTTLE_MS = 8000;
const REPORT_MIN_INTERVAL_MS = 2500;
const REPORT_URGENT_MIN_INTERVAL_MS = 250;
const REPORT_TIMEOUT_MS = 18000;
const REPORT_429_BASE_COOLDOWN_MS = 10000;
const REPORT_429_MAX_COOLDOWN_MS = 60000;
const REPORT_TRANSIENT_BASE_BACKOFF_MS = 5000;
const REPORT_TRANSIENT_MAX_BACKOFF_MS = 25000;
const REPORT_BANNER_FAIL_THRESHOLD = 2;
const REPORT_POLL_INTERVAL_MS = 10000;
const SSE_FRESH_SKIP_POLL_MS = 6000;

function parseRetryAfterMs(resp: Response): number | null {
  const raw = resp.headers?.get?.('Retry-After');
  if (!raw) return null;
  const trimmed = raw.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(SYNC_429_MAX_COOLDOWN_MS, Math.ceil(seconds * 1000));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta > 0) return Math.min(SYNC_429_MAX_COOLDOWN_MS, delta);
  }
  return null;
}

function broadcastScoutMinimized(minimized: boolean): void {
  try {
    if (minimized) {
      localStorage.setItem(SCOUT_MINIMIZED_KEY, 'true');
    } else {
      localStorage.removeItem(SCOUT_MINIMIZED_KEY);
    }
    window.dispatchEvent(
      new CustomEvent('SCOUT_MINIMIZED_CHANGE', { detail: { minimized } })
    );
  } catch {}
}

function loadSelectedScoutId(fallbackId: string): string {
  try {
    return localStorage.getItem(SCOUT_SELECTED_ID_KEY) || fallbackId;
  } catch {
    return fallbackId;
  }
}

function persistSelectedScoutId(scoutId: string, sourceId: string): void {
  try {
    if (scoutId) {
      localStorage.setItem(SCOUT_SELECTED_ID_KEY, scoutId);
    }
    window.dispatchEvent(
      new CustomEvent(SCOUT_SELECTED_ID_UPDATED_EVENT, {
        detail: { scoutId, sourceId },
      })
    );
  } catch {}
}

export const ScoutUnifiedHub: React.FC<ScoutUnifiedHubProps> = ({
  isOpen,
  onClose,
  defaultTab = 'selection',
  getMarkPrice,
  systemSettings,
  onUpdateSystemSetting,
  allowMinimize = false,
  activePositions,
  activeTradeLogs,
  realPrices,
}) => {
  const instanceId = useId();
  const [activeZone, setActiveZone] = useState<ScoutWorkflowZone>(() =>
    normalizeWorkflowZone(defaultTab)
  );
  const [storeState, setStoreState] = useState<CopySignalPersistedState>(() =>
    copySignalStore.getState()
  );
  const [proExtrasMap, setProExtrasMap] = useState<Record<string, ScoutProExtraConfig>>(() =>
    loadProExtrasMap()
  );
  const [readOnlyPool, setReadOnlyPool] = useState<ReadOnlyApiPoolAccount[]>(() =>
    loadReadOnlyApiPool()
  );
  const [leadTraderMode, setLeadTraderMode] = useState<LeadTraderModeConfig>(() =>
    loadLeadTraderModeConfig()
  );
  const [globalOpenParams, setGlobalOpenParams] = useState<ScoutOpenParamsConfig>(() =>
    loadGlobalOpenParams()
  );
  const [mainControl, setMainControl] = useState<MainAccountControlConfig>(() =>
    loadMainAccountControl()
  );
  const [selectedScoutId, setSelectedScoutIdState] = useState<string>(() =>
    loadSelectedScoutId(copySignalStore.getState().scouts[0]?.id || '')
  );

  const [isMinimized, setIsMinimized] = useState<boolean>(() => {
    if (!allowMinimize) return false;
    try {
      return localStorage.getItem(SCOUT_MINIMIZED_KEY) === 'true';
    } catch {
      return false;
    }
  });
  const [confirmLiveSwitch, setConfirmLiveSwitch] = useState<boolean>(false);

  const [licenseStatus, setLicenseStatus] = useState<ScoutLicenseStatusData | null>(null);
  const [searchModalOpen, setSearchModalOpen] = useState(false);
  const [searchModalInitialTab, setSearchModalInitialTab] =
    useState<RadarViewTab>('DISCOVERY');
  const [searchAssignmentIntent, setSearchAssignmentIntent] = useState<SearchAssignmentIntent>({
    mode: 'DEFAULT',
  });
  const [platformConflictModal, setPlatformConflictModal] = useState<{
    trader: StandardizedLeadTrader;
    scoutId: string;
    currentLockedExchange: LockedScoutExchange;
    intentMode: 'DEFAULT' | 'ADD' | 'SWITCH';
    replacingTargetId?: string;
    openPositionsCount: number;
  } | null>(null);
  const [switchOrAddModal, setSwitchOrAddModal] = useState<{
    trader: StandardizedLeadTrader;
    scoutId: string;
    existingTargets: FollowTargetConfig[];
    openPositionsCount: number;
  } | null>(null);
  const [switchDrainConfirmModal, setSwitchDrainConfirmModal] = useState<{
    trader: StandardizedLeadTrader;
    scoutId: string;
    targetsToReplace: FollowTargetConfig[];
    replacingTargetId?: string;
    openPositionsCount: number;
  } | null>(null);
  const [tierModalOpen, setTierModalOpen] = useState(false);
  const [tierModalInitTier, setTierModalInitTier] = useState<ScoutTier>('ADVANCED');
  const [tierModalInitAntiLiq, setTierModalInitAntiLiq] = useState(false);

  const [toast, setToast] = useState<{ type: 'success' | 'warn' | 'error'; text: string } | null>(
    null
  );
  const [copiedInvite, setCopiedInvite] = useState<'OKX' | 'BINANCE' | null>(null);
  const [referralConfig, setReferralConfig] = useState<ScoutReferralConfigData>(
    DEFAULT_REFERRAL_CONFIG
  );
  const [simEngineReport, setSimEngineReport] = useState<SimEngineReportData | null>(null);
  const [monitorSnapshot, setMonitorSnapshot] = useState<MonitorSnapshotData | null>(null);
  const [liveBridgeState, setLiveBridgeState] = useState<LiveBridgeStateData | null>(null);
  const [monitorSubTab, setMonitorSubTab] = useState<MonitorSubTab>('LEADERBOARD');
  const [verifyStateMap, setVerifyStateMap] = useState<Record<string, ScoutVerifyState>>({});
  const [isResettingLedger, setIsResettingLedger] = useState(false);
  const [isGraduating, setIsGraduating] = useState(false);

  const selectedScoutIdRef = useRef<string>(selectedScoutId);
  selectedScoutIdRef.current = selectedScoutId;

  const toastTimerRef = useRef<number | null>(null);
  const inviteTimerRef = useRef<number | null>(null);
  const pendingExtrasSaveRef = useRef<boolean>(false);
  const pendingSelectedSaveRef = useRef<boolean>(false);

  const syncInFlightRef = useRef<Promise<void> | null>(null);
  const lastSyncAttemptAtRef = useRef<number>(0);
  const lastSyncedSignatureRef = useRef<string>('');
  const syncPendingTimerRef = useRef<number | null>(null);
  const syncQueuedForceRef = useRef<boolean>(false);
  const syncRateLimitUntilRef = useRef<number>(0);
  const syncConsecutive429Ref = useRef<number>(0);
  const syncTransientBackoffUntilRef = useRef<number>(0);
  const syncConsecutiveFailRef = useRef<number>(0);
  const lastSyncErrorTextRef = useRef<string>('');
  const lastSyncErrorShownAtRef = useRef<number>(0);

  const reportInFlightRef = useRef<Promise<void> | null>(null);
  const reportQueuedUrgentRef = useRef<boolean>(false);
  const lastReportAtRef = useRef<number>(0);
  const reportRateLimitUntilRef = useRef<number>(0);
  const reportConsecutive429Ref = useRef<number>(0);
  const reportTransientBackoffUntilRef = useRef<number>(0);
  const reportConsecutiveFailRef = useRef<number>(0);
  const lastMonitorSnapshotAtRef = useRef<number>(0);
  const reportPendingTimerRef = useRef<number | null>(null);
  const lastOpenFetchedScoutIdRef = useRef<string | null>(null);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      if (inviteTimerRef.current !== null) {
        window.clearTimeout(inviteTimerRef.current);
      }
      if (syncPendingTimerRef.current !== null) {
        window.clearTimeout(syncPendingTimerRef.current);
        syncPendingTimerRef.current = null;
      }
      if (reportPendingTimerRef.current !== null) {
        window.clearTimeout(reportPendingTimerRef.current);
        reportPendingTimerRef.current = null;
      }
    };
  }, []);

  const showToast = useCallback((type: 'success' | 'warn' | 'error', text: string) => {
    setToast({ type, text });
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast((cur) => (cur?.text === text ? null : cur));
      toastTimerRef.current = null;
    }, 3800);
  }, []);

  const setSelectedScoutId = useCallback((scoutId: string) => {
    pendingSelectedSaveRef.current = true;
    setSelectedScoutIdState(scoutId);
  }, []);

  useEffect(() => {
    if (pendingSelectedSaveRef.current) {
      pendingSelectedSaveRef.current = false;
      persistSelectedScoutId(selectedScoutId, instanceId);
    }
  }, [selectedScoutId, instanceId]);

  useEffect(() => {
    if (pendingExtrasSaveRef.current) {
      pendingExtrasSaveRef.current = false;
      saveProExtrasMap(proExtrasMap, instanceId);
    }
  }, [proExtrasMap, instanceId]);

  // 订阅 CopySignalStore 实时变更（跨双入口即时同步）
  useEffect(() => {
    const unsub = copySignalStore.subscribe((next) => {
      setStoreState({ ...next });
    });
    return unsub;
  }, []);

  // 监听跨入口 proExtras、选中槽位、小号池与带单员视角同步
  useEffect(() => {
    const onExtrasUpdated = (e: Event) => {
      const custom = e as CustomEvent<{
        map?: Record<string, ScoutProExtraConfig>;
        sourceId?: string;
      }>;
      if (custom.detail?.sourceId === instanceId) return;
      if (custom.detail?.map) {
        setProExtrasMap(custom.detail.map);
      } else {
        setProExtrasMap(loadProExtrasMap());
      }
    };
    const onSelectedIdUpdated = (e: Event) => {
      const custom = e as CustomEvent<{ scoutId?: string; sourceId?: string }>;
      if (custom.detail?.sourceId === instanceId) return;
      if (custom.detail?.scoutId) {
        setSelectedScoutIdState(custom.detail.scoutId);
      }
    };
    const onPoolUpdated = (e: Event) => {
      const custom = e as CustomEvent<{
        pool?: ReadOnlyApiPoolAccount[];
        sourceId?: string;
      }>;
      if (custom.detail?.sourceId === instanceId) return;
      setReadOnlyPool(custom.detail?.pool || loadReadOnlyApiPool());
    };
    const onLeadModeUpdated = (e: Event) => {
      const custom = e as CustomEvent<{
        cfg?: LeadTraderModeConfig;
        sourceId?: string;
      }>;
      if (custom.detail?.sourceId === instanceId) return;
      setLeadTraderMode(custom.detail?.cfg || loadLeadTraderModeConfig());
    };
    const onGlobalOpenParamsUpdated = (e: Event) => {
      const custom = e as CustomEvent<{
        cfg?: ScoutOpenParamsConfig;
        sourceId?: string;
      }>;
      if (custom.detail?.sourceId === instanceId) return;
      setGlobalOpenParams(custom.detail?.cfg || loadGlobalOpenParams());
    };
    const onMainControlUpdated = (e: Event) => {
      const custom = e as CustomEvent<{
        cfg?: MainAccountControlConfig;
        sourceId?: string;
      }>;
      if (custom.detail?.sourceId === instanceId) return;
      setMainControl(custom.detail?.cfg || loadMainAccountControl());
    };
    const onStorageSync = (e: StorageEvent) => {
      if (e.key === GLOBAL_OPEN_PARAMS_STORAGE_KEY) {
        setGlobalOpenParams(loadGlobalOpenParams());
      } else if (e.key === MAIN_CONTROL_STORAGE_KEY) {
        setMainControl(loadMainAccountControl());
      }
    };
    window.addEventListener(SCOUT_PRO_EXTRAS_UPDATED_EVENT, onExtrasUpdated);
    window.addEventListener(SCOUT_SELECTED_ID_UPDATED_EVENT, onSelectedIdUpdated);
    window.addEventListener(READONLY_POOL_UPDATED_EVENT, onPoolUpdated);
    window.addEventListener(LEAD_TRADER_MODE_UPDATED_EVENT, onLeadModeUpdated);
    window.addEventListener(GLOBAL_OPEN_PARAMS_UPDATED_EVENT, onGlobalOpenParamsUpdated);
    window.addEventListener(MAIN_CONTROL_UPDATED_EVENT, onMainControlUpdated);
    window.addEventListener('storage', onStorageSync);
    return () => {
      window.removeEventListener(SCOUT_PRO_EXTRAS_UPDATED_EVENT, onExtrasUpdated);
      window.removeEventListener(SCOUT_SELECTED_ID_UPDATED_EVENT, onSelectedIdUpdated);
      window.removeEventListener(READONLY_POOL_UPDATED_EVENT, onPoolUpdated);
      window.removeEventListener(LEAD_TRADER_MODE_UPDATED_EVENT, onLeadModeUpdated);
      window.removeEventListener(GLOBAL_OPEN_PARAMS_UPDATED_EVENT, onGlobalOpenParamsUpdated);
      window.removeEventListener(MAIN_CONTROL_UPDATED_EVENT, onMainControlUpdated);
      window.removeEventListener('storage', onStorageSync);
    };
  }, [instanceId]);

  // 最小化状态跨组件监听
  useEffect(() => {
    if (!allowMinimize) return;
    const onExternalMinChange = (e: Event) => {
      const custom = e as CustomEvent<{ minimized: boolean }>;
      if (custom.detail && typeof custom.detail.minimized === 'boolean') {
        setIsMinimized(custom.detail.minimized);
      }
    };
    window.addEventListener('SCOUT_MINIMIZED_CHANGE', onExternalMinChange);
    return () => window.removeEventListener('SCOUT_MINIMIZED_CHANGE', onExternalMinChange);
  }, [allowMinimize]);

  // 打开弹窗时同步最新本地快照 & 默认激活功能区
  useEffect(() => {
    if (isOpen) {
      setActiveZone(normalizeWorkflowZone(defaultTab));
      setProExtrasMap(loadProExtrasMap());
      setReadOnlyPool(loadReadOnlyApiPool());
      setLeadTraderMode(loadLeadTraderModeConfig());
      setGlobalOpenParams(loadGlobalOpenParams());
      setMainControl(loadMainAccountControl());
      setSelectedScoutIdState((prev) => loadSelectedScoutId(prev));
      if (allowMinimize) {
        setIsMinimized(false);
        broadcastScoutMinimized(false);
      }
    }
  }, [isOpen, defaultTab, allowMinimize]);

  const isVisible = isOpen && (!allowMinimize || !isMinimized);

  const handleUpdateLeadTraderMode = useCallback(
    (next: LeadTraderModeConfig) => {
      setLeadTraderMode(next);
      saveLeadTraderModeConfig(next, instanceId);
    },
    [instanceId]
  );

  const fetchLicenseStatus = useCallback(async () => {
    try {
      const resp = await fetch('/api/scout/license/status');
      const data = await resp.json().catch(() => null);
      if (resp.ok && data?.success) {
        setLicenseStatus(data);
      }
    } catch {}
  }, []);

  const fetchReferralConfig = useCallback(async () => {
    try {
      const resp = await fetch('/api/scout/referral/config');
      const data = await resp.json().catch(() => null);
      if (resp.ok && data?.success && data.okx && data.binance) {
        setReferralConfig({
          okx: data.okx,
          binance: data.binance,
          updatedAt: String(data.updatedAt || ''),
        });
      }
    } catch {}
  }, []);

  const [monitorSyncError, setMonitorSyncError] = useState<string | null>(null);

  const reportSyncErrorThrottled = useCallback((text: string, force = false) => {
    const now = Date.now();
    if (
      !force &&
      text === lastSyncErrorTextRef.current &&
      now - lastSyncErrorShownAtRef.current < SYNC_ERROR_THROTTLE_MS
    ) {
      return;
    }
    lastSyncErrorTextRef.current = text;
    lastSyncErrorShownAtRef.current = now;
    setMonitorSyncError(text);
  }, []);

  const applyMonitorSnapshotPayload = useCallback((monJson: any) => {
    if (!monJson) return;
    lastMonitorSnapshotAtRef.current = Date.now();
    reportConsecutiveFailRef.current = 0;
    reportTransientBackoffUntilRef.current = 0;
    setMonitorSnapshot(monJson);
    // 同步接口处于 HTTP 429 退避冷却期或连续同步失败期间，不提前清掉告警提示，避免报错条反复闪烁
    if (
      Date.now() >= syncRateLimitUntilRef.current &&
      syncConsecutiveFailRef.current < SYNC_BANNER_FAIL_THRESHOLD
    ) {
      setMonitorSyncError(null);
      lastSyncErrorTextRef.current = '';
    }
    dualExchangeWsClient.ingestBackendSnapshot(monJson);
    // 将后台 HIDDEN_API 探测到的最新余额、资金账户余额、探测轨迹与实时持仓回写至前端 store，避免界面停留旧持仓或旧 0.00
    if (Array.isArray(monJson.tasks)) {
      const currentScouts = copySignalStore.getState().scouts;
      const tasksByParentId = new Map<string, any[]>();
      for (const t of monJson.tasks) {
        if (t.connectionMode !== 'HIDDEN_API') continue;
        const pid = String(t.parentScoutId || t.scoutId || '');
        if (!pid) continue;
        const bucket = tasksByParentId.get(pid);
        if (bucket) bucket.push(t);
        else tasksByParentId.set(pid, [t]);
      }

      for (const [targetId, groupTasks] of tasksByParentId.entries()) {
        const existing = currentScouts.find((s) => s.id === targetId);
        if (!existing) continue;

        const primaryTask = groupTasks.find((t) => t.scoutId === targetId) || groupTasks[0];
        const hasBalNum =
          typeof primaryTask.subAccountAvailableUsdt === 'number' ||
          typeof primaryTask.subAccountTotalUsdt === 'number' ||
          typeof primaryTask.subAccountFundingUsdt === 'number' ||
          Boolean(primaryTask.subAccountBalanceError);

        const activeGroupTasks = groupTasks.filter((t) => t.status !== 'PAUSED');
        let nextDetected: NonNullable<typeof existing.detectedPositions> | null = null;
        if (activeGroupTasks.length > 0 && activeGroupTasks.every((t) => Array.isArray(t.detectedPositions))) {
          const dedupMap = new Map<string, any>();
          for (const gt of activeGroupTasks) {
            for (const p of gt.detectedPositions || []) {
              if (!p || Number(p.positionAmt || 0) <= 0) continue;
              const sym = String(p.symbol || '').toUpperCase();
              const side = (p.positionSide === 'SHORT' ? 'SHORT' : 'LONG') as 'LONG' | 'SHORT';
              const key = `${sym}_${side}`;
              if (!dedupMap.has(key)) {
                dedupMap.set(key, {
                  symbol: sym,
                  ...(typeof p.instId === 'string' && p.instId ? { instId: p.instId } : {}),
                  positionSide: side,
                  positionAmt: Math.abs(Number(p.positionAmt || 0)),
                  ...(Number(p.contracts || 0) > 0 ? { contracts: Number(p.contracts) } : {}),
                  entryPrice: Number(p.entryPrice || 0),
                  markPrice: Number(p.markPrice || p.entryPrice || 0),
                  unRealizedProfit: Number(p.unRealizedProfit || 0),
                  ...(Number(p.leverage || 0) > 0 ? { leverage: Number(p.leverage) } : {}),
                  ...(p.marginMode === 'ISOLATED' || p.marginMode === 'CROSS'
                    ? { marginMode: p.marginMode as 'CROSS' | 'ISOLATED' }
                    : {}),
                  ...(Number(p.marginUsdt || 0) > 0 ? { marginUsdt: Number(p.marginUsdt) } : {}),
                  ...(Number(p.notionalUsdt || 0) > 0 ? { notionalUsdt: Number(p.notionalUsdt) } : {}),
                  ...(Number(p.liquidationPrice || 0) > 0
                    ? { liquidationPrice: Number(p.liquidationPrice) }
                    : {}),
                  ...(Number(p.openTime || 0) > 0 ? { openTime: Number(p.openTime) } : {}),
                  updateTime: Number(p.updateTime || gt.lastSuccessAt || Date.now()),
                  source: typeof p.source === 'string' ? p.source : undefined,
                  ...(p.isPrivacyMasked ? { isPrivacyMasked: true } : {}),
                  ...(typeof p.plaintextRestoredFrom === 'string' && p.plaintextRestoredFrom
                    ? { plaintextRestoredFrom: p.plaintextRestoredFrom }
                    : {}),
                });
              }
            }
          }
          nextDetected = Array.from(dedupMap.values());
        } else if (groupTasks.length > 0 && activeGroupTasks.length === 0) {
          nextDetected = [];
        }

        if (!hasBalNum && !Array.isArray(primaryTask.lastProbeTrace) && nextDetected === null) continue;
        const nextAvail =
          typeof primaryTask.subAccountAvailableUsdt === 'number'
            ? primaryTask.subAccountAvailableUsdt
            : existing.accountBalance?.availableMargin ?? 0;
        const nextTotal =
          typeof primaryTask.subAccountTotalUsdt === 'number'
            ? primaryTask.subAccountTotalUsdt
            : existing.accountBalance?.totalBalance ?? nextAvail;
        const nextUsed =
          typeof primaryTask.subAccountUsedMarginUsdt === 'number'
            ? primaryTask.subAccountUsedMarginUsdt
            : existing.accountBalance?.usedMargin ?? 0;
        const nextFund =
          typeof primaryTask.subAccountFundingUsdt === 'number'
            ? primaryTask.subAccountFundingUsdt
            : existing.accountBalance?.fundingBalance;
        const nextBalErr = primaryTask.subAccountBalanceError || undefined;
        const balChanged =
          hasBalNum &&
          (!existing.accountBalance ||
            existing.accountBalance.availableMargin !== nextAvail ||
            existing.accountBalance.totalBalance !== nextTotal ||
            existing.accountBalance.usedMargin !== nextUsed ||
            existing.accountBalance.fundingBalance !== nextFund ||
            existing.accountBalance.balanceError !== nextBalErr);
        const traceChanged =
          Array.isArray(primaryTask.lastProbeTrace) &&
          JSON.stringify(primaryTask.lastProbeTrace) !== JSON.stringify(existing.okxProbeTrace || []);
        const posChanged =
          nextDetected !== null &&
          (primaryTask.status === 'RUNNING' ||
            primaryTask.status === 'PAUSED' ||
            (Array.isArray(existing.detectedPositions) && existing.detectedPositions.length > 0 && nextDetected.length === 0)) &&
          JSON.stringify(
            nextDetected.map((x: any) => [
              x.symbol,
              x.positionSide,
              x.positionAmt,
              x.entryPrice,
              Boolean(x.isPrivacyMasked),
              x.plaintextRestoredFrom || '',
            ])
          ) !==
            JSON.stringify(
              (existing.detectedPositions || []).map((x) => [
                x.symbol,
                x.positionSide,
                x.positionAmt,
                x.entryPrice,
                Boolean(x.isPrivacyMasked),
                x.plaintextRestoredFrom || '',
              ])
            );
        if (balChanged || traceChanged || posChanged) {
          copySignalStore.updateScoutPatch(existing.id, {
            ...(balChanged
              ? {
                  accountBalance: {
                    totalBalance: nextTotal,
                    availableMargin: nextAvail,
                    usedMargin: nextUsed,
                    ...(nextFund !== undefined ? { fundingBalance: nextFund } : {}),
                    ...(nextBalErr ? { balanceError: nextBalErr } : {}),
                    balanceUpdatedAt: primaryTask.lastProbeAt || primaryTask.lastSuccessAt || Date.now(),
                  },
                }
              : {}),
            ...(posChanged && nextDetected ? { detectedPositions: nextDetected } : {}),
            ...(traceChanged ? { okxProbeTrace: primaryTask.lastProbeTrace } : {}),
            ...(primaryTask.lastProbeAt ? { lastProbeAt: primaryTask.lastProbeAt } : {}),
            ...(primaryTask.channelMode ? { lastProbeChannel: primaryTask.channelMode } : {}),
          });
        }
      }
    }
  }, []);

  const fetchMonitorAndSimReport = useCallback(
    async (targetScoutId: string, options?: { manual?: boolean; urgent?: boolean }) => {
      const isManual = Boolean(options?.manual);
      const isUrgent = Boolean(options?.urgent);
      const now = Date.now();
      if (now < reportRateLimitUntilRef.current || (!isManual && isGatewayRateLimited())) {
        return;
      }
      if (!isManual && !isUrgent && now < reportTransientBackoffUntilRef.current) {
        return;
      }
      if (isManual) {
        reportTransientBackoffUntilRef.current = 0;
      }
      if (reportInFlightRef.current) {
        if (isManual || isUrgent) {
          reportQueuedUrgentRef.current = true;
        }
        return reportInFlightRef.current;
      }
      const minIntervalMs = isUrgent ? REPORT_URGENT_MIN_INTERVAL_MS : REPORT_MIN_INTERVAL_MS;
      const elapsed = now - lastReportAtRef.current;
      if (!isManual && elapsed < minIntervalMs) {
        if (isUrgent && reportPendingTimerRef.current !== null) {
          window.clearTimeout(reportPendingTimerRef.current);
          reportPendingTimerRef.current = null;
        }
        if (reportPendingTimerRef.current === null) {
          const waitMs = Math.max(80, minIntervalMs - elapsed);
          reportPendingTimerRef.current = window.setTimeout(() => {
            reportPendingTimerRef.current = null;
            void fetchMonitorAndSimReport(selectedScoutIdRef.current, { urgent: isUrgent });
          }, waitMs);
        }
        return;
      }
      if (reportPendingTimerRef.current !== null) {
        window.clearTimeout(reportPendingTimerRef.current);
        reportPendingTimerRef.current = null;
      }

      lastReportAtRef.current = Date.now();
      // SSE 近 12s 内已直推最新采集快照时，自动轮询跳过 monitor/state GET，降低后台并发压力
      const skipMonitorHttp =
        !isManual &&
        lastMonitorSnapshotAtRef.current > 0 &&
        Date.now() - lastMonitorSnapshotAtRef.current < SSE_FRESH_SKIP_POLL_MS;

      const task = (async () => {
        try {
          const [monSettled, simSettled, liveSettled] = await Promise.allSettled([
            skipMonitorHttp
              ? Promise.resolve(null)
              : resilientFetch('/api/scout/monitor/state', {
                  timeoutMs: REPORT_TIMEOUT_MS,
                  retries: isManual ? 1 : 0,
                  skipHealthProbeOnFail: !isManual,
                }),
            resilientFetch(
              `/api/scout/simulation/report${
                targetScoutId ? `?scoutId=${encodeURIComponent(targetScoutId)}` : ''
              }`,
              { timeoutMs: REPORT_TIMEOUT_MS, retries: 0, skipHealthProbeOnFail: true }
            ),
            resilientFetch('/api/scout/live/state', {
              timeoutMs: REPORT_TIMEOUT_MS,
              retries: 0,
              skipHealthProbeOnFail: true,
            }),
          ]);

          let hit429 = false;
          let maxRetryAfterMs: number | null = null;
          const recordIf429 = (resp: Response) => {
            if (resp.status === 429) {
              hit429 = true;
              const parsed = parseRetryAfterMs(resp);
              if (parsed !== null) {
                maxRetryAfterMs = maxRetryAfterMs === null ? parsed : Math.max(maxRetryAfterMs, parsed);
              }
            }
          };

          let monOk = skipMonitorHttp;
          if (!skipMonitorHttp) {
            if (monSettled.status === 'fulfilled' && monSettled.value) {
              const monResp = monSettled.value;
              recordIf429(monResp);
              const monJson = await monResp.json().catch(() => null);
              if (monResp.ok && monJson?.success) {
                monOk = true;
                applyMonitorSnapshotPayload(monJson);
              } else if (monResp.status !== 429 && Date.now() >= syncRateLimitUntilRef.current) {
                reportConsecutiveFailRef.current += 1;
                const backoffMs = Math.min(
                  REPORT_TRANSIENT_MAX_BACKOFF_MS,
                  REPORT_TRANSIENT_BASE_BACKOFF_MS *
                    Math.pow(2, Math.max(0, reportConsecutiveFailRef.current - 1))
                );
                reportTransientBackoffUntilRef.current = Date.now() + backoffMs;
                if (isManual || reportConsecutiveFailRef.current >= REPORT_BANNER_FAIL_THRESHOLD) {
                  reportSyncErrorThrottled(
                    monJson?.error || `获取采集器状态失败 (HTTP ${monResp.status})`,
                    isManual
                  );
                }
              }
            } else if (
              monSettled.status === 'rejected' &&
              Date.now() >= syncRateLimitUntilRef.current
            ) {
              reportConsecutiveFailRef.current += 1;
              const backoffMs = Math.min(
                REPORT_TRANSIENT_MAX_BACKOFF_MS,
                REPORT_TRANSIENT_BASE_BACKOFF_MS *
                  Math.pow(2, Math.max(0, reportConsecutiveFailRef.current - 1))
              );
              reportTransientBackoffUntilRef.current = Date.now() + backoffMs;
              const sseRecentlyFresh =
                lastMonitorSnapshotAtRef.current > 0 &&
                Date.now() - lastMonitorSnapshotAtRef.current < SSE_FRESH_SKIP_POLL_MS;
              if (
                isManual ||
                (reportConsecutiveFailRef.current >= REPORT_BANNER_FAIL_THRESHOLD &&
                  !sseRecentlyFresh)
              ) {
                reportSyncErrorThrottled(
                  formatFetchErrorMessage(monSettled.reason, '轮询后台侦察兵监控状态网络异常'),
                  isManual
                );
              }
            }
          }

          if (simSettled.status === 'fulfilled' && simSettled.value) {
            const simResp = simSettled.value;
            recordIf429(simResp);
            const simJson = await simResp.json().catch(() => null);
            if (simResp.ok && simJson?.success) {
              setSimEngineReport(simJson);
            }
          }
          if (liveSettled.status === 'fulfilled' && liveSettled.value) {
            const liveResp = liveSettled.value;
            recordIf429(liveResp);
            const liveJson = await liveResp.json().catch(() => null);
            if (liveResp.ok && liveJson?.success) {
              setLiveBridgeState(liveJson);
            }
          }

          if (hit429) {
            reportConsecutive429Ref.current += 1;
            const expCooldown = Math.min(
              REPORT_429_MAX_COOLDOWN_MS,
              REPORT_429_BASE_COOLDOWN_MS * Math.pow(2, Math.max(0, reportConsecutive429Ref.current - 1))
            );
            const sharedCooldown = markGatewayRateLimited(null, REPORT_429_BASE_COOLDOWN_MS, REPORT_429_MAX_COOLDOWN_MS);
            const cooldownMs = Math.max(expCooldown, maxRetryAfterMs ?? 0, sharedCooldown);
            reportRateLimitUntilRef.current = Date.now() + cooldownMs;
            if (isManual || Date.now() - lastSyncErrorShownAtRef.current >= 25000) {
              reportSyncErrorThrottled(
                `获取后台监控状态触发限流 (HTTP 429)，已自动退避 ${Math.ceil(cooldownMs / 1000)}s 后恢复`
              );
            }
          } else if (monOk) {
            reportConsecutive429Ref.current = 0;
            reportRateLimitUntilRef.current = 0;
            if (!skipMonitorHttp) {
              reportConsecutiveFailRef.current = 0;
              reportTransientBackoffUntilRef.current = 0;
            }
          }
        } catch (err: any) {
          reportConsecutiveFailRef.current += 1;
          if (
            Date.now() >= syncRateLimitUntilRef.current &&
            (isManual || reportConsecutiveFailRef.current >= REPORT_BANNER_FAIL_THRESHOLD)
          ) {
            reportSyncErrorThrottled(
              formatFetchErrorMessage(err, '轮询后台侦察兵监控状态网络异常'),
              isManual
            );
          }
        } finally {
          reportInFlightRef.current = null;
          if (reportQueuedUrgentRef.current) {
            reportQueuedUrgentRef.current = false;
            window.setTimeout(() => {
              void fetchMonitorAndSimReport(selectedScoutIdRef.current, { urgent: true });
            }, 80);
          }
        }
      })();

      reportInFlightRef.current = task;
      return task;
    },
    [applyMonitorSnapshotPayload, reportSyncErrorThrottled]
  );

  const syncTasksToBackend = useCallback(
    async (forceReconcile = false, options?: { manual?: boolean }) => {
      const isManual = Boolean(options?.manual);
      const state = copySignalStore.getState();
      const extras = loadProExtrasMap();
      const latestMainCtrl = loadMainAccountControl();
      const syncBundle = buildScoutMonitorSyncBundle(
        state.scouts,
        extras,
        state.globalConfig.symbolBlacklist || [],
        state.globalConfig.runMode,
        latestMainCtrl
      );

      // 仅对配置字段生成签名（排除运行态余额/持仓/探测轨迹与 activeScoutId），彻底阻断 SSE/快照回写导致的无限自触发循环
      const payloadSignature = JSON.stringify({
        runMode: state.globalConfig.runMode,
        globalBlacklist: state.globalConfig.symbolBlacklist || [],
        mainControl: syncBundle.mainControlWithMeta,
        scouts: syncBundle.taskPayloads,
      });

      const scheduleTrailingSync = (delayMs: number, withForce = false) => {
        if (withForce) {
          syncQueuedForceRef.current = true;
        }
        if (syncPendingTimerRef.current !== null) return;
        syncPendingTimerRef.current = window.setTimeout(() => {
          syncPendingTimerRef.current = null;
          const queuedForce = syncQueuedForceRef.current;
          syncQueuedForceRef.current = false;
          void syncTasksToBackend(queuedForce);
        }, Math.max(200, delayMs));
      };

      // 配置无变化且非强行对账/非手动重试时直接跳过，避免重复 POST 引发 HTTP 429
      if (
        !forceReconcile &&
        !isManual &&
        payloadSignature === lastSyncedSignatureRef.current
      ) {
        return;
      }

      const now = Date.now();
      // 处于 HTTP 429 冷却退避期内时拦截请求并确保冷却结束后单次自动恢复
      if (now < syncRateLimitUntilRef.current) {
        const remainMs = syncRateLimitUntilRef.current - now;
        const remainSec = Math.max(1, Math.ceil(remainMs / 1000));
        if (forceReconcile) syncQueuedForceRef.current = true;
        scheduleTrailingSync(remainMs + 150, forceReconcile);
        if (isManual) {
          reportSyncErrorThrottled(
            `同步后台采集任务处于限流冷却中 (HTTP 429)，请约 ${remainSec}s 后自动重试`,
            true
          );
        }
        return;
      }

      // 处于瞬时超时/网络异常退避期时，自动同步延后重试；手动「重试同步」立即放行
      if (!isManual && now < syncTransientBackoffUntilRef.current) {
        const remainMs = syncTransientBackoffUntilRef.current - now;
        scheduleTrailingSync(remainMs + 150, forceReconcile);
        return;
      }
      if (isManual) {
        syncTransientBackoffUntilRef.current = 0;
      }

      // 正在请求中时合并并发调用，避免重复触发
      if (syncInFlightRef.current) {
        if (forceReconcile) syncQueuedForceRef.current = true;
        return syncInFlightRef.current;
      }

      // 最小请求间隔节流
      const elapsed = now - lastSyncAttemptAtRef.current;
      if (!isManual && elapsed < SYNC_MIN_INTERVAL_MS) {
        scheduleTrailingSync(SYNC_MIN_INTERVAL_MS - elapsed, forceReconcile);
        return;
      }

      if (syncPendingTimerRef.current !== null) {
        window.clearTimeout(syncPendingTimerRef.current);
        syncPendingTimerRef.current = null;
      }

      lastSyncAttemptAtRef.current = Date.now();
      const bodyPayload = {
        runMode: state.globalConfig.runMode,
        globalBlacklist: state.globalConfig.symbolBlacklist || [],
        activeScoutId: selectedScoutIdRef.current,
        mainControl: syncBundle.mainControlWithMeta,
        scouts: syncBundle.taskPayloads,
      };

      const task = (async () => {
        try {
          const postSync = (withReconcile: boolean, retriesOverride?: number) =>
            resilientFetch('/api/scout/monitor/sync', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                ...bodyPayload,
                ...(withReconcile ? { forceReconcile: true } : {}),
              }),
              timeoutMs: withReconcile ? SYNC_RECONCILE_TIMEOUT_MS : SYNC_TIMEOUT_MS,
              retries: typeof retriesOverride === 'number' ? retriesOverride : 0,
            });

          let resp: Response;
          try {
            resp = await postSync(forceReconcile);
          } catch (firstErr) {
            if (!forceReconcile || Date.now() < syncRateLimitUntilRef.current) {
              throw firstErr;
            }
            // 降级为非强制对账时仅做单次快速补发，避免叠加重试导致 60s+ 阻塞
            resp = await postSync(false, 0);
          }

          const data = await resp.json().catch(() => null);
          if (resp.ok && data?.success) {
            syncConsecutive429Ref.current = 0;
            syncRateLimitUntilRef.current = 0;
            syncConsecutiveFailRef.current = 0;
            syncTransientBackoffUntilRef.current = 0;
            lastSyncedSignatureRef.current = payloadSignature;
            lastSyncErrorTextRef.current = '';
            setMonitorSyncError(null);
            if (data.monitor) {
              applyMonitorSnapshotPayload(data.monitor);
            }
            if (data.simulation) setSimEngineReport(data.simulation);
          } else if (resp.status === 429) {
            syncConsecutive429Ref.current += 1;
            const retryAfterMs = parseRetryAfterMs(resp);
            const expCooldown = Math.min(
              SYNC_429_MAX_COOLDOWN_MS,
              SYNC_429_BASE_COOLDOWN_MS * Math.pow(2, Math.max(0, syncConsecutive429Ref.current - 1))
            );
            const cooldownMs = Math.max(expCooldown, retryAfterMs ?? 0);
            syncRateLimitUntilRef.current = Date.now() + cooldownMs;
            reportSyncErrorThrottled(
              `同步后台采集任务触发限流 (HTTP 429)，已自动退避 ${Math.ceil(cooldownMs / 1000)}s 后重试`,
              true
            );
            scheduleTrailingSync(cooldownMs + 150, forceReconcile);
          } else {
            syncConsecutiveFailRef.current += 1;
            const backoffMs = Math.min(
              SYNC_TRANSIENT_MAX_BACKOFF_MS,
              SYNC_TRANSIENT_BASE_BACKOFF_MS *
                Math.pow(2, Math.max(0, syncConsecutiveFailRef.current - 1))
            );
            syncTransientBackoffUntilRef.current = Date.now() + backoffMs;
            if (isManual || syncConsecutiveFailRef.current >= SYNC_BANNER_FAIL_THRESHOLD) {
              reportSyncErrorThrottled(
                data?.error || `同步后台采集任务失败 (HTTP ${resp.status})`,
                isManual
              );
            }
            scheduleTrailingSync(backoffMs + 150, forceReconcile);
          }
        } catch (err: any) {
          syncConsecutiveFailRef.current += 1;
          const backoffMs = Math.min(
            SYNC_TRANSIENT_MAX_BACKOFF_MS,
            SYNC_TRANSIENT_BASE_BACKOFF_MS *
              Math.pow(2, Math.max(0, syncConsecutiveFailRef.current - 1))
          );
          syncTransientBackoffUntilRef.current = Date.now() + backoffMs;
          if (isManual || syncConsecutiveFailRef.current >= SYNC_BANNER_FAIL_THRESHOLD) {
            reportSyncErrorThrottled(
              formatFetchErrorMessage(err, '同步后台采集任务网络异常'),
              isManual
            );
          }
          scheduleTrailingSync(backoffMs + 150, forceReconcile);
        } finally {
          syncInFlightRef.current = null;
          if (
            syncQueuedForceRef.current &&
            Date.now() >= syncRateLimitUntilRef.current &&
            Date.now() >= syncTransientBackoffUntilRef.current
          ) {
            scheduleTrailingSync(SYNC_MIN_INTERVAL_MS, true);
          }
        }
      })();

      syncInFlightRef.current = task;
      return task;
    },
    [applyMonitorSnapshotPayload, reportSyncErrorThrottled]
  );

  useEffect(() => {
    if (!isVisible) {
      lastOpenFetchedScoutIdRef.current = null;
      return;
    }
    lastOpenFetchedScoutIdRef.current = selectedScoutIdRef.current || '';
    // 错峰发起打开首帧请求，避免与常驻 SSE 叠加瞬间占满同源 HTTP/1.1 6 并发连接池
    void syncTasksToBackend();
    const reportTimer = window.setTimeout(() => {
      void fetchMonitorAndSimReport(selectedScoutIdRef.current);
    }, 180);
    const metaTimer = window.setTimeout(() => {
      void fetchLicenseStatus();
      void fetchReferralConfig();
    }, 420);
    return () => {
      window.clearTimeout(reportTimer);
      window.clearTimeout(metaTimer);
    };
  }, [
    isVisible,
    fetchLicenseStatus,
    fetchReferralConfig,
    syncTasksToBackend,
    fetchMonitorAndSimReport,
  ]);

  useEffect(() => {
    if (!isVisible || !selectedScoutId) return;
    // 打开首帧已由上方 effect 拉取，避免挂载瞬间并发重复请求
    if (lastOpenFetchedScoutIdRef.current === selectedScoutId) return;
    lastOpenFetchedScoutIdRef.current = selectedScoutId;
    void fetchMonitorAndSimReport(selectedScoutId);
  }, [isVisible, selectedScoutId, fetchMonitorAndSimReport]);

  useEffect(() => {
    if (!isVisible) return;
    const timer = window.setTimeout(() => {
      void syncTasksToBackend();
    }, SYNC_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [
    isVisible,
    storeState.scouts,
    storeState.globalConfig,
    proExtrasMap,
    globalOpenParams,
    mainControl,
    syncTasksToBackend,
  ]);

  useEffect(() => {
    dualExchangeWsClient.syncScouts(storeState.scouts);
  }, [storeState.scouts]);

  useEffect(() => {
    dualExchangeWsClient.registerScoutBackendReconnectHandler(() => {
      void syncTasksToBackend(true);
    });
    return () => {
      dualExchangeWsClient.registerScoutBackendReconnectHandler(null);
    };
  }, [syncTasksToBackend]);

  useEffect(() => {
    if (!isVisible) return;
    let queued = false;
    let queuedUrgent = false;
    const scheduleRefresh = (urgent = false) => {
      if (urgent) queuedUrgent = true;
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        const useUrgent = queuedUrgent;
        queued = false;
        queuedUrgent = false;
        void fetchMonitorAndSimReport(selectedScoutIdRef.current, { urgent: useUrgent });
      });
    };
    const unsubBus = scoutRealtimeEventBus.subscribeEvents((evt) => {
      if (
        evt.eventType === 'OPEN' ||
        evt.eventType === 'ADD' ||
        evt.eventType === 'REDUCE' ||
        evt.eventType === 'CLOSE' ||
        evt.eventType === 'FILL' ||
        evt.eventType === 'RECONNECT_RECONCILE' ||
        evt.eventType === 'STATUS_CHANGE'
      ) {
        scheduleRefresh(true);
      }
    });
    const unsubSse = scoutSseClient.subscribe((msg) => {
      if (msg.kind === 'monitor') {
        if (msg.data && Array.isArray(msg.data.tasks)) {
          // 0ms SSE 直推快照：无需再发 HTTP GET 等待回传
          applyMonitorSnapshotPayload(msg.data);
          return;
        }
        scheduleRefresh(true);
      } else if (msg.kind === 'live' || msg.kind === 'sim') {
        scheduleRefresh(true);
      }
    });
    const interval = window.setInterval(() => {
      void fetchMonitorAndSimReport(selectedScoutIdRef.current);
    }, REPORT_POLL_INTERVAL_MS);
    return () => {
      unsubBus();
      unsubSse();
      queued = false;
      window.clearInterval(interval);
    };
  }, [isVisible, fetchMonitorAndSimReport, applyMonitorSnapshotPayload]);

  // 自动确保至少有 1 路侦察兵（默认自带 侦察兵1 · 公开免 API 直连）
  useEffect(() => {
    if (!isVisible) return;
    if ((Array.isArray(storeState?.scouts) ? storeState.scouts : []).length === 0) {
      const defaultId = `SCOUT_${Date.now().toString(36)}`;
      const initDefaults = loadGlobalOpenParams();
      const firstScout: ScoutAccountConfig = {
        id: defaultId,
        name: '侦察兵1',
        exchange: 'BINANCE_LEAD',
        targetExchange: 'ACTIVE',
        apiKey: '',
        apiSecret: '',
        passphrase: '',
        leadPortfolioId: '',
        leadTraderId: '',
        leadTraderName: '',
        lockedExchange: null,
        sameSymbolMultiTraderMode: initDefaults.sameSymbolMultiTraderMode ?? 'ALL_INDEPENDENT',
        followTargets: [],
        archivedFollowTargets: [],
        enabled: false,
        sizingMode: initDefaults.sizingMode,
        sizeRatio: initDefaults.sizeRatio,
        maxNotionalUsdt: initDefaults.maxTotalCapitalUsdt,
        minNotionalPolicy: 'SKIP',
        notionalUsdt: initDefaults.fixedMarginUsdt,
        maxSlippagePct: initDefaults.maxSlippagePct,
        onlyFirstEntryPerSymbol: true,
        exitStrategy: 'ASYMMETRIC_RESCUE',
        rescueTriggerLossPct: -8,
        wsStatus: 'DISCONNECTED',
      };
      pendingExtrasSaveRef.current = true;
      setProExtrasMap((prev) => ({
        ...prev,
        [defaultId]: {
          ...DEFAULT_EXTRA_CONFIG,
          runMode: 'SIMULATION',
          connectionMode: 'PUBLIC_DIRECT',
          uiExchange: 'OKX',
          lockedExchange: null,
          sameSymbolMultiTraderMode: initDefaults.sameSymbolMultiTraderMode ?? 'ALL_INDEPENDENT',
          followTargets: [],
          virtualCapitalUsdt: getDefaultVirtualCapitalByExchange('OKX'),
          virtualCapitalCustomized: false,
          leverageMode: initDefaults.leverageMode,
          leverage: initDefaults.leverage,
          maxTotalCapitalUsdt: initDefaults.maxTotalCapitalUsdt,
          maxConcurrentPositions: initDefaults.maxConcurrentPositions,
        },
      }));
      copySignalStore.addScout(firstScout);
      setSelectedScoutId(defaultId);
    } else if (!(Array.isArray(storeState?.scouts) ? storeState.scouts : []).some((s) => s.id === selectedScoutId)) {
      const firstScout = (Array.isArray(storeState?.scouts) ? storeState.scouts : [])[0];
      if (firstScout) setSelectedScoutId(firstScout.id);
    }
  }, [isVisible, storeState.scouts, selectedScoutId, setSelectedScoutId]);

  const safeScoutsList = Array.isArray(storeState?.scouts) ? storeState.scouts : [];
  const activeScoutIndex = Math.max(
    0,
    safeScoutsList.findIndex((s) => s.id === selectedScoutId)
  );
  const activeScout = safeScoutsList[activeScoutIndex] || null;

  const activeExtra: ScoutProExtraConfig = useMemo(() => {
    if (!activeScout) return DEFAULT_EXTRA_CONFIG;
    const saved = proExtrasMap[activeScout.id];
    const inferredExchange: 'OKX' | 'BINANCE' =
      activeScout.exchange === 'OKX' ? 'OKX' : 'BINANCE';
    const inferredMode: ConnectionMode =
      activeScout.exchange === 'BINANCE_LEAD' ||
      (!activeScout.apiKey && !activeScout.apiSecret)
        ? 'PUBLIC_DIRECT'
        : 'HIDDEN_API';
    return {
      ...DEFAULT_EXTRA_CONFIG,
      uiExchange: inferredExchange,
      connectionMode: inferredMode,
      ...saved,
    };
  }, [activeScout, proExtrasMap]);

  const updateScoutExtraById = useCallback(
    (scout: ScoutAccountConfig, patch: Partial<ScoutProExtraConfig>) => {
      pendingExtrasSaveRef.current = true;
      setProExtrasMap((prev) => {
        const current = {
          ...DEFAULT_EXTRA_CONFIG,
          uiExchange: scout.exchange === 'OKX' ? ('OKX' as const) : ('BINANCE' as const),
          ...prev[scout.id],
        };
        return {
          ...prev,
          [scout.id]: { ...current, ...patch },
        };
      });
    },
    []
  );

  const updateActiveExtra = useCallback(
    (patch: Partial<ScoutProExtraConfig>) => {
      if (!activeScout) return;
      updateScoutExtraById(activeScout, patch);
    },
    [activeScout, updateScoutExtraById]
  );

  const updateActiveScout = useCallback(
    (patch: Partial<ScoutAccountConfig>) => {
      if (!activeScout) return;
      copySignalStore.updateScoutPatch(activeScout.id, patch);
    },
    [activeScout]
  );

  const openTierModal = useCallback((tier: ScoutTier = 'ADVANCED', antiLiqAddon = false) => {
    setTierModalInitTier(tier);
    setTierModalInitAntiLiq(antiLiqAddon);
    setTierModalOpen(true);
  }, []);

  const hiddenApiScoutCount = useMemo(() => {
    return (Array.isArray(storeState?.scouts) ? storeState.scouts : []).filter((s) => {
      const ex = proExtrasMap[s.id];
      if (ex) return ex.connectionMode === 'HIDDEN_API';
      return Boolean(s.apiKey);
    }).length;
  }, [storeState.scouts, proExtrasMap]);

  const maxSimScouts = !ENABLE_COMMERCIAL_LIMIT ? 999 : (licenseStatus?.maxSimScouts ?? 8);
  const maxLiveScouts = !ENABLE_COMMERCIAL_LIMIT ? 999 : (licenseStatus?.maxLiveScouts ?? 0);
  const maxHiddenReadOnlyScouts = !ENABLE_COMMERCIAL_LIMIT
    ? 999
    : (licenseStatus?.maxHiddenReadOnlyScouts ?? 0);
  const antiLiqUnlocked = !ENABLE_COMMERCIAL_LIMIT
    ? true
    : Boolean(licenseStatus?.antiLiqEnabled);

  const handleAddScout = useCallback(() => {
    const currentScouts = Array.isArray(storeState?.scouts) ? storeState.scouts : [];
    if (currentScouts.length >= 8) {
      showToast('warn', '侦察兵编制最多支持 8 路（侦察兵1 ~ 侦察兵8）');
      return;
    }
    if (ENABLE_COMMERCIAL_LIMIT && currentScouts.length >= maxSimScouts) {
      showToast(
        'warn',
        `当前【${licenseStatus?.tierName || '免费试用版'}】最多支持 ${maxSimScouts} 路侦察兵槽位，请升级版本解锁更多槽位`
      );
      openTierModal('ADVANCED', false);
      return;
    }
    const newId = `SCOUT_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
    const initDefaults = loadGlobalOpenParams();
    const newScout: ScoutAccountConfig = {
      id: newId,
      name: getNextDefaultScoutName(currentScouts),
      exchange: 'BINANCE_LEAD',
      targetExchange: 'ACTIVE',
      apiKey: '',
      apiSecret: '',
      passphrase: '',
      leadPortfolioId: '',
      leadTraderId: '',
      leadTraderName: '',
      lockedExchange: null,
      sameSymbolMultiTraderMode: initDefaults.sameSymbolMultiTraderMode ?? 'ALL_INDEPENDENT',
      followTargets: [],
      archivedFollowTargets: [],
      enabled: false,
      sizingMode: initDefaults.sizingMode,
      sizeRatio: initDefaults.sizeRatio,
      maxNotionalUsdt: initDefaults.maxTotalCapitalUsdt,
      minNotionalPolicy: 'SKIP',
      notionalUsdt: initDefaults.fixedMarginUsdt,
      maxSlippagePct: initDefaults.maxSlippagePct,
      onlyFirstEntryPerSymbol: true,
      exitStrategy: 'ASYMMETRIC_RESCUE',
      rescueTriggerLossPct: -8,
      wsStatus: 'DISCONNECTED',
    };
    pendingExtrasSaveRef.current = true;
    setProExtrasMap((prev) => ({
      ...prev,
      [newId]: {
        ...DEFAULT_EXTRA_CONFIG,
        runMode: 'SIMULATION',
        connectionMode: 'PUBLIC_DIRECT',
        uiExchange: 'OKX',
        lockedExchange: null,
        sameSymbolMultiTraderMode: initDefaults.sameSymbolMultiTraderMode ?? 'ALL_INDEPENDENT',
        followTargets: [],
        virtualCapitalUsdt: getDefaultVirtualCapitalByExchange('OKX'),
        virtualCapitalCustomized: false,
        leverageMode: initDefaults.leverageMode,
        leverage: initDefaults.leverage,
        maxTotalCapitalUsdt: initDefaults.maxTotalCapitalUsdt,
        maxConcurrentPositions: initDefaults.maxConcurrentPositions,
      },
    }));
    copySignalStore.addScout(newScout);
    setSelectedScoutId(newId);
    showToast('success', `已新增「${newScout.name}（公开免 API 直连）」，已同步至 2/3/4 区`);
  }, [
    storeState.scouts,
    maxSimScouts,
    licenseStatus?.tierName,
    showToast,
    openTierModal,
    setSelectedScoutId,
  ]);

  const handleRemoveScout = useCallback(
    (scoutId: string) => {
      const currentScouts = Array.isArray(storeState?.scouts) ? storeState.scouts : [];
      if (currentScouts.length <= 1) {
        showToast('warn', '至少保留 1 路侦察兵编制');
        return;
      }
      const target = currentScouts.find((s) => s.id === scoutId);
      copySignalEngine.stopScoutWatcher(scoutId, true);
      copySignalStore.removeScout(scoutId);
      pendingExtrasSaveRef.current = true;
      setProExtrasMap((prev) => {
        if (!(scoutId in prev)) return prev;
        const copy = { ...prev };
        delete copy[scoutId];
        return copy;
      });
      showToast('success', `已移除「${target?.name || '该侦察兵'}」`);
    },
    [storeState.scouts, showToast]
  );

  // ① 区切换某路侦察兵固定通道类型（公开免 API 直连 vs 小号只读 API）
  const handleSwitchScoutChannel = useCallback(
    (scoutId: string, mode: ConnectionMode) => {
      const target = storeState.scouts.find((s) => s.id === scoutId);
      if (!target) return;
      const saved = proExtrasMap[scoutId];
      const uiEx: 'OKX' | 'BINANCE' =
        saved?.uiExchange || (target.exchange === 'OKX' ? 'OKX' : 'BINANCE');
      const mappedExchange: ScoutExchangeType =
        uiEx === 'OKX' ? 'OKX' : mode === 'PUBLIC_DIRECT' ? 'BINANCE_LEAD' : 'BINANCE';

      copySignalStore.updateScoutPatch(scoutId, {
        exchange: mappedExchange,
      });
      updateScoutExtraById(target, {
        connectionMode: mode,
        uiExchange: uiEx,
      });
    },
    [storeState.scouts, proExtrasMap, updateScoutExtraById]
  );

  // ① 区保存某路侦察兵的小号只读 API 配置并自动同步至 2/3/4 区
  const handleSaveScoutReadOnlyApi = useCallback(
    (
      scoutId: string,
      payload: {
        exchange: 'OKX' | 'BINANCE';
        apiKey: string;
        apiSecret: string;
        passphrase: string;
      }
    ) => {
      const target = storeState.scouts.find((s) => s.id === scoutId);
      if (!target) return;

      copySignalStore.updateScoutPatch(scoutId, {
        exchange: payload.exchange,
        apiKey: payload.apiKey.trim(),
        apiSecret: payload.apiSecret.trim(),
        passphrase: payload.exchange === 'OKX' ? payload.passphrase.trim() : '',
      });
      updateScoutExtraById(target, {
        connectionMode: 'HIDDEN_API',
        uiExchange: payload.exchange,
      });
      showToast(
        'success',
        `已保存「${formatScoutDisplayLabel(target)}」的 ${payload.exchange} 小号只读 API 配置`
      );
    },
    [storeState.scouts, updateScoutExtraById, showToast]
  );

  const handleBackupImported = useCallback(() => {
    setProExtrasMap(loadProExtrasMap());
    void syncTasksToBackend();
  }, [syncTasksToBackend]);

  const getScoutNormalizedTargets = useCallback(
    (scout: ScoutAccountConfig, extra?: ScoutProExtraConfig): FollowTargetConfig[] => {
      return normalizeFollowTargets(
        {
          ...scout,
          followTargets:
            Array.isArray(scout.followTargets) && scout.followTargets.length > 0
              ? scout.followTargets
              : extra?.followTargets,
        },
        extra?.boundTrader
      );
    },
    []
  );

  const getOpenPositionsCountForTarget = useCallback(
    (scoutId: string, traderId?: string): number => {
      let count = 0;
      const rawSlots = copySignalStore.getState()?.slots;
      const storeSlots = Array.isArray(rawSlots) ? rawSlots : [];
      const matchedSlotIds = new Set<string>();
      for (const slot of storeSlots) {
        if (slot.status !== 'ACTIVE') continue;
        const parent = parseScoutTargetKey(slot.scoutId).parentScoutId;
        if (parent !== scoutId) continue;
        if (traderId && slot.traderId && slot.traderId !== traderId) continue;
        matchedSlotIds.add(slot.slotId);
        count += 1;
      }

      const simRep = simEngineReport?.reportsByScout?.[scoutId];
      if (simRep) {
        const simPos = [
          ...(Array.isArray(simRep.openPositions?.protected) ? simRep.openPositions.protected : []),
          ...(Array.isArray(simRep.openPositions?.baseline) ? simRep.openPositions.baseline : []),
        ];
        for (const p of simPos) {
          if (traderId && p.traderId && p.traderId !== traderId) continue;
          const key = `SIM_${p.symbol}_${p.positionSide}_${p.traderId || ''}`;
          if (!matchedSlotIds.has(key)) {
            matchedSlotIds.add(key);
            count += 1;
          }
        }
      }

      if (Array.isArray(liveBridgeState?.activeSlots)) {
        for (const ls of liveBridgeState.activeSlots) {
          if (ls.status !== 'ACTIVE') continue;
          const parent = parseScoutTargetKey(ls.parentScoutId || ls.scoutId).parentScoutId;
          if (parent !== scoutId) continue;
          if (traderId && ls.traderId && ls.traderId !== traderId) continue;
          const key = `LIVE_${ls.lotId || ls.slotId}`;
          if (!matchedSlotIds.has(key)) {
            matchedSlotIds.add(key);
            count += 1;
          }
        }
      }

      if (count === 0 && Array.isArray(monitorSnapshot?.tasks)) {
        for (const t of monitorSnapshot.tasks) {
          if (t.status === 'PAUSED') continue;
          const parsed = parseScoutTargetKey(t.scoutId);
          const parent = t.parentScoutId || parsed.parentScoutId;
          if (parent !== scoutId) continue;
          const tTraderId = parsed.targetTraderId || t.leadPortfolioId;
          if (traderId && tTraderId && tTraderId !== traderId) continue;
          count += Number(t.activeTrackedCount || t.detectedPositions?.length || 0);
        }
      }
      return count;
    },
    [simEngineReport, liveBridgeState, monitorSnapshot]
  );

  const buildArchiveRecord = useCallback(
    (
      target: FollowTargetConfig,
      reason: ArchivedFollowTargetRecord['reason']
    ): ArchivedFollowTargetRecord => ({
      archiveId: `ARCH_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      targetId: target.targetId,
      traderId: target.traderId,
      nickname: target.nickname,
      exchange: target.exchange,
      reason,
      addedAt: target.addedAt,
      archivedAt: Date.now(),
    }),
    []
  );

  // 🔎 [私域带单邀请码与实际跟单状态核验]: 调用后端真实交易所核验接口，同步持久化状态，严禁虚假成功
  const handleVerifyPrivateFollowTarget = useCallback(
    async (
      scout: ScoutAccountConfig,
      targetPayload: {
        targetId?: string;
        traderId: string;
        nickname: string;
        exchange: 'BINANCE' | 'OKX';
        inviteCode?: string;
        isPrivate?: boolean;
        isPositionPublic?: boolean;
      },
      options?: { silentToast?: boolean; overrideConnectionMode?: ConnectionMode }
    ): Promise<PrivateFollowVerifyResult | null> => {
      const cleanTraderId = String(targetPayload.traderId || '').trim();
      if (!cleanTraderId) return null;

      const latestScout =
        copySignalStore.getState().scouts.find((s) => s.id === scout.id) || scout;
      const savedExtra = proExtrasMap[scout.id];
      const connMode: ConnectionMode =
        options?.overrideConnectionMode ||
        savedExtra?.connectionMode ||
        (latestScout.exchange === 'BINANCE_LEAD' ||
        (!latestScout.apiKey && !latestScout.apiSecret)
          ? 'PUBLIC_DIRECT'
          : 'HIDDEN_API');
      const cleanInviteCode = String(targetPayload.inviteCode || '').trim() || undefined;
      const nickname = String(targetPayload.nickname || '').trim() || cleanTraderId;

      const patchTargetVerifyState = (
        verifyStatus: PrivateFollowVerifyStatus,
        verifyMessage: string,
        verifiedAt?: number,
        matchedBy?: string
      ) => {
        const currentScout =
          copySignalStore.getState().scouts.find((s) => s.id === scout.id) || latestScout;
        const currentTargets = getScoutNormalizedTargets(currentScout, proExtrasMap[scout.id]);
        const matchIdx = currentTargets.findIndex(
          (t) =>
            (targetPayload.targetId && t.targetId === targetPayload.targetId) ||
            t.traderId === cleanTraderId
        );
        if (matchIdx < 0) return;

        const updatedTargets = currentTargets.map((t, idx) =>
          idx === matchIdx
            ? {
                ...t,
                ...(cleanInviteCode ? { inviteCode: cleanInviteCode, isPrivate: true } : {}),
                privateVerifyStatus: verifyStatus,
                privateVerifyMessage: verifyMessage,
                ...(verifiedAt ? { privateVerifiedAt: verifiedAt } : {}),
                ...(matchedBy ? { privateVerifyMatchedBy: matchedBy } : {}),
              }
            : t
        );

        copySignalStore.updateScoutPatch(scout.id, {
          followTargets: updatedTargets,
        });

        pendingExtrasSaveRef.current = true;
        setProExtrasMap((prev) => {
          const prevExtra = {
            ...DEFAULT_EXTRA_CONFIG,
            uiExchange:
              currentScout.exchange === 'OKX' ? ('OKX' as const) : ('BINANCE' as const),
            ...prev[scout.id],
          };
          const primaryActive =
            updatedTargets.find((t) => t.status === 'ACTIVE') || updatedTargets[0];
          return {
            ...prev,
            [scout.id]: {
              ...prevExtra,
              followTargets: updatedTargets,
              ...(prevExtra.boundTrader &&
              primaryActive &&
              prevExtra.boundTrader.traderId === primaryActive.traderId
                ? {
                    boundTrader: {
                      ...prevExtra.boundTrader,
                      ...(cleanInviteCode ? { inviteCode: cleanInviteCode, isPrivate: true } : {}),
                      privateVerifyStatus: primaryActive.privateVerifyStatus,
                      privateVerifyMessage: primaryActive.privateVerifyMessage,
                      ...(primaryActive.privateVerifiedAt
                        ? { privateVerifiedAt: primaryActive.privateVerifiedAt }
                        : {}),
                    },
                  }
                : {}),
            },
          };
        });
      };

      patchTargetVerifyState(
        'VERIFYING',
        '正在向交易所接口核验小号 API 通道与真实跟单状态...'
      );

      try {
        const resp = await resilientFetch('/api/scout/verify-private-follow', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            exchange: targetPayload.exchange,
            traderId: cleanTraderId,
            inviteCode: cleanInviteCode || '',
            connectionMode: connMode,
            apiKey: latestScout.apiKey,
            apiSecret: latestScout.apiSecret,
            passphrase: latestScout.passphrase,
          }),
          timeoutMs: 14000,
          retries: 0,
        });
        const data = await resp.json().catch(() => null);
        if (!resp.ok || !data?.success) {
          const errMsg = data?.error || `核验请求失败 (HTTP ${resp.status})`;
          const fallbackRes: PrivateFollowVerifyResult = {
            status: 'CANNOT_AUTO_VERIFY',
            headline: '暂无法自动核验',
            message: errMsg,
            checkedAt: Date.now(),
          };
          patchTargetVerifyState('CANNOT_AUTO_VERIFY', errMsg, fallbackRes.checkedAt);
          if (!options?.silentToast) {
            showToast('warn', `「${nickname}」${errMsg}`);
          }
          return fallbackRes;
        }

        const result: PrivateFollowVerifyResult = {
          status: data.status || 'CANNOT_AUTO_VERIFY',
          headline: String(data.headline || ''),
          message: String(data.message || ''),
          checkedAt: Number(data.checkedAt || Date.now()),
          details: data.details,
        };
        patchTargetVerifyState(
          result.status,
          result.message,
          result.checkedAt,
          result.details?.matchedBy
        );

        if (!options?.silentToast) {
          if (result.status === 'VERIFIED_FOLLOWING') {
            showToast('success', `「${nickname}」${result.headline}：${result.message}`);
          } else if (result.status === 'NOT_EFFECTIVE') {
            showToast(
              result.details?.okxSeenIp || /鉴权|-2015|501/.test(result.message)
                ? 'error'
                : 'warn',
              `「${nickname}」${result.headline}：${result.message}`
            );
          } else {
            showToast('warn', `「${nickname}」${result.headline}：${result.message}`);
          }
        }
        return result;
      } catch (err: any) {
        const msg = formatFetchErrorMessage(err, '核验跟单状态网络异常');
        const fallbackRes: PrivateFollowVerifyResult = {
          status: 'CANNOT_AUTO_VERIFY',
          headline: '暂无法自动核验 · 网络异常',
          message: msg,
          checkedAt: Date.now(),
        };
        patchTargetVerifyState('CANNOT_AUTO_VERIFY', msg, fallbackRes.checkedAt);
        if (!options?.silentToast) {
          showToast('warn', `「${nickname}」${msg}`);
        }
        return fallbackRes;
      }
    },
    [proExtrasMap, getScoutNormalizedTargets, showToast]
  );

  const commitBindTraderToScout = useCallback(
    (
      targetScout: ScoutAccountConfig,
      trader: StandardizedLeadTrader,
      opts: {
        action: 'ADD' | 'SWITCH';
        replacingTargetId?: string;
        keepOldDraining?: boolean;
        forceClearPlatform?: boolean;
      }
    ) => {
      const savedExtra = proExtrasMap[targetScout.id];
      const targetMode: ConnectionMode =
        savedExtra?.connectionMode ||
        (targetScout.exchange === 'BINANCE_LEAD' ||
        (!targetScout.apiKey && !targetScout.apiSecret)
          ? 'PUBLIC_DIRECT'
          : 'HIDDEN_API');

      const existingTargets = getScoutNormalizedTargets(targetScout, savedExtra);
      const existingArchive = Array.isArray(targetScout.archivedFollowTargets)
        ? targetScout.archivedFollowTargets
        : [];
      const nextArchive = [...existingArchive];
      const now = Date.now();

      const privateEval = detectPrivateLeadTarget({
        isPrivate: trader.isPrivate,
        inviteCode: trader.inviteCode,
        isPositionPublic: trader.isPositionPublic,
        privateDetectReason: trader.privateDetectReason,
      });

      const newTarget: FollowTargetConfig = {
        targetId: `TRG_${trader.traderId}`,
        traderId: trader.traderId,
        nickname: trader.nickname,
        exchange: trader.exchange,
        connectionMode: targetMode,
        isPositionPublic: trader.isPositionPublic,
        status: 'ACTIVE',
        addedAt: now,
        updatedAt: now,
        roi30d: trader.roi30d,
        winRate: trader.winRate,
        maxDrawdown: trader.maxDrawdown,
        scoutScore: trader.scoutScore,
        isPrivate: privateEval.isPrivate,
        ...(trader.inviteCode?.trim() ? { inviteCode: trader.inviteCode.trim() } : {}),
        ...(privateEval.reason ? { privateDetectReason: privateEval.reason } : {}),
        ...(privateEval.isPrivate
          ? {
              privateVerifyStatus: privateEval.hasInviteCode
                ? ('VERIFYING' as const)
                : ('NEEDS_INVITE_CODE' as const),
              privateVerifyMessage: privateEval.hasInviteCode
                ? '已记录邀请码，正在自动核验实际跟单状态...'
                : '私域带单待填邀请码；请点击「输入邀请码」并在交易所 App 受邀加入后再核验',
            }
          : {}),
      };

      let nextTargets: FollowTargetConfig[] = [];
      if (opts.forceClearPlatform) {
        copySignalEngine.invalidateTargetSnapshotCache(targetScout.id);
        for (const t of existingTargets) {
          nextArchive.unshift(buildArchiveRecord(t, 'CLEARED_PLATFORM'));
        }
        nextTargets = [newTarget];
      } else if (opts.action === 'ADD') {
        const filtered = existingTargets.filter((t) => t.traderId !== trader.traderId);
        nextTargets = [...filtered, newTarget];
      } else {
        // SWITCH
        const targetToReplace = opts.replacingTargetId
          ? existingTargets.find(
              (t) => t.targetId === opts.replacingTargetId || t.traderId === opts.replacingTargetId
            )
          : undefined;

        for (const t of existingTargets) {
          const isBeingReplaced = targetToReplace
            ? t.targetId === targetToReplace.targetId
            : t.traderId !== trader.traderId;
          if (!isBeingReplaced) {
            if (t.traderId !== trader.traderId) {
              nextTargets.push(t);
            }
            continue;
          }
          if (opts.keepOldDraining && t.traderId !== trader.traderId) {
            nextTargets.push({
              ...t,
              status: 'DRAINING_CLOSE_ONLY',
              updatedAt: now,
              drainedReason: '切换新带单员，旧仓位保留盯平仓至空仓',
            });
          } else {
            copySignalEngine.invalidateTargetSnapshotCache(targetScout.id, t.traderId);
            nextArchive.unshift(buildArchiveRecord(t, 'SWITCHED'));
          }
        }
        if (!nextTargets.some((t) => t.traderId === trader.traderId)) {
          nextTargets.unshift(newTarget);
        } else {
          nextTargets = nextTargets.map((t) =>
            t.traderId === trader.traderId ? { ...newTarget, addedAt: t.addedAt || now } : t
          );
        }
      }

      const primaryActive =
        nextTargets.find((t) => t.status === 'ACTIVE') || nextTargets[0] || newTarget;
      const effectiveSameMode = getEffectiveSameSymbolMode(
        targetScout.sameSymbolMultiTraderMode ??
          savedExtra?.sameSymbolMultiTraderMode ??
          globalOpenParams.sameSymbolMultiTraderMode
      );
      const preservedCustomParams = savedExtra?.customOpenParams || undefined;
      const effectiveOpenParams = preservedCustomParams ?? globalOpenParams;

      const virtualCapitalUsdt = savedExtra?.virtualCapitalCustomized
        ? Math.max(
            100,
            Number(savedExtra.virtualCapitalUsdt) ||
              getDefaultVirtualCapitalByExchange(trader.exchange)
          )
        : getDefaultVirtualCapitalByExchange(trader.exchange);

      const mappedExchange: ScoutExchangeType =
        targetMode === 'PUBLIC_DIRECT'
          ? trader.exchange === 'OKX'
            ? 'OKX'
            : 'BINANCE_LEAD'
          : trader.exchange === 'OKX'
            ? 'OKX'
            : 'BINANCE';

      copySignalStore.updateScoutPatch(targetScout.id, {
        exchange: mappedExchange,
        lockedExchange: trader.exchange,
        sameSymbolMultiTraderMode: effectiveSameMode,
        followTargets: nextTargets,
        archivedFollowTargets: nextArchive.slice(0, 50),
        leadPortfolioId: primaryActive.traderId,
        leadTraderId: primaryActive.traderId,
        leadTraderName: primaryActive.nickname,
        leadInfo: {
          portfolioId: primaryActive.traderId,
          nickname: primaryActive.nickname,
          positionShow: primaryActive.isPositionPublic,
        },
        sizingMode: effectiveOpenParams.sizingMode,
        notionalUsdt: effectiveOpenParams.fixedMarginUsdt,
        sizeRatio: effectiveOpenParams.sizeRatio,
        maxNotionalUsdt: effectiveOpenParams.maxTotalCapitalUsdt,
        maxSlippagePct: effectiveOpenParams.maxSlippagePct,
      });

      updateScoutExtraById(targetScout, {
        uiExchange: trader.exchange,
        lockedExchange: trader.exchange,
        sameSymbolMultiTraderMode: effectiveSameMode,
        followTargets: nextTargets,
        connectionMode: targetMode,
        leadTraderId: primaryActive.traderId,
        leadTraderName: primaryActive.nickname,
        customOpenParams: preservedCustomParams,
        virtualCapitalUsdt,
        virtualCapitalCustomized: Boolean(savedExtra?.virtualCapitalCustomized),
        leverageMode: effectiveOpenParams.leverageMode,
        leverage: effectiveOpenParams.leverage,
        maxTotalCapitalUsdt: effectiveOpenParams.maxTotalCapitalUsdt,
        maxConcurrentPositions: effectiveOpenParams.maxConcurrentPositions,
        boundTrader: {
          traderId: primaryActive.traderId,
          nickname: primaryActive.nickname,
          exchange: primaryActive.exchange,
          isPositionPublic: primaryActive.isPositionPublic,
          roi30d: primaryActive.roi30d ?? trader.roi30d,
          winRate: primaryActive.winRate ?? trader.winRate,
          maxDrawdown: primaryActive.maxDrawdown ?? trader.maxDrawdown,
          scoutScore: primaryActive.scoutScore ?? trader.scoutScore,
          ...(primaryActive.isPrivate ? { isPrivate: true } : {}),
          ...(primaryActive.inviteCode ? { inviteCode: primaryActive.inviteCode } : {}),
          ...(primaryActive.privateDetectReason
            ? { privateDetectReason: primaryActive.privateDetectReason }
            : {}),
          ...(primaryActive.privateVerifyStatus
            ? { privateVerifyStatus: primaryActive.privateVerifyStatus }
            : {}),
          ...(primaryActive.privateVerifyMessage
            ? { privateVerifyMessage: primaryActive.privateVerifyMessage }
            : {}),
          ...(primaryActive.privateVerifiedAt
            ? { privateVerifiedAt: primaryActive.privateVerifiedAt }
            : {}),
        },
      });

      setSelectedScoutId(targetScout.id);
      setSearchAssignmentIntent({ mode: 'DEFAULT' });

      const activeCount = nextTargets.filter((t) => t.status === 'ACTIVE').length;
      const exNameCn = trader.exchange === 'OKX' ? '欧易' : '币安';
      if (privateEval.isPrivate && privateEval.hasInviteCode) {
        void handleVerifyPrivateFollowTarget(
          targetScout,
          {
            targetId: newTarget.targetId,
            traderId: newTarget.traderId,
            nickname: newTarget.nickname,
            exchange: newTarget.exchange,
            inviteCode: newTarget.inviteCode,
            isPrivate: true,
            isPositionPublic: newTarget.isPositionPublic,
          },
          { overrideConnectionMode: targetMode }
        );
      } else if (targetMode === 'HIDDEN_API' && !targetScout.apiKey.trim()) {
        showToast(
          'warn',
          privateEval.isPrivate
            ? `已挂载私域带单【${trader.nickname}】至「${formatScoutDisplayLabel(targetScout)}」，请补全 ${trader.exchange} 小号只读 API，并${
                privateEval.hasInviteCode
                  ? `确认小号已在${exNameCn} App/Web 使用邀请码（${primaryActive.inviteCode}）加入跟单`
                  : `点击「输入邀请码」后在${exNameCn} App/Web 受邀加入跟单`
              }`
            : `已将【${trader.nickname}】挂载至「${formatScoutDisplayLabel(targetScout)}」，请前往 ① 账户与基建补全 ${trader.exchange} 小号只读 API 密钥`
        );
      } else if (privateEval.isPrivate) {
        showToast(
          'warn',
          privateEval.hasInviteCode
            ? `已本地挂载私域带单【${trader.nickname}】（邀请码 ${primaryActive.inviteCode}）；注意：受限于${exNameCn}官方接口权限，程序不会自动在${exNameCn} App 中代为跟单，请确认小号已在${exNameCn} App/Web 受邀加入`
            : `已本地挂载私域带单【${trader.nickname}】至「${formatScoutDisplayLabel(targetScout)}」，但${exNameCn} App 不会自动跟上！请先点击「输入邀请码」记录邀请码，并在${exNameCn} App/Web 用该小号受邀加入`
        );
      } else if (opts.action === 'ADD') {
        showToast(
          'success',
          `已在「${formatScoutDisplayLabel(targetScout)}（${trader.exchange}）」同平台追加带单员【${trader.nickname}】（当前共 ${activeCount} 位监听中）`
        );
      } else {
        showToast(
          'success',
          `已为「${formatScoutDisplayLabel(targetScout)}」切换为【${trader.nickname}（${trader.exchange}）】${
            opts.keepOldDraining ? '，旧带单员在途仓位已转入「仅平仓收尾」' : ''
          }`
        );
      }
      window.setTimeout(() => {
        void syncTasksToBackend();
      }, 60);
    },
    [
      proExtrasMap,
      getScoutNormalizedTargets,
      buildArchiveRecord,
      globalOpenParams,
      updateScoutExtraById,
      setSelectedScoutId,
      showToast,
      syncTasksToBackend,
      handleVerifyPrivateFollowTarget,
    ]
  );

  // 指派全网带单员给指定侦察兵（单平台锁定 + 跨平台拦截 + 新增/切换隔离流转）
  const handleSelectLeadTrader = (trader: StandardizedLeadTrader, targetScoutId?: string) => {
    const resolvedScoutId =
      targetScoutId ||
      (searchAssignmentIntent.mode !== 'DEFAULT' ? searchAssignmentIntent.scoutId : undefined);
    const targetScout =
      (resolvedScoutId ? storeState.scouts.find((s) => s.id === resolvedScoutId) : activeScout) ||
      activeScout;
    if (!targetScout) return;

    const savedExtra = proExtrasMap[targetScout.id];
    const targetMode: ConnectionMode =
      savedExtra?.connectionMode ||
      (targetScout.exchange === 'BINANCE_LEAD' ||
      (!targetScout.apiKey && !targetScout.apiSecret)
        ? 'PUBLIC_DIRECT'
        : 'HIDDEN_API');

    if (!trader.isPositionPublic && targetMode === 'PUBLIC_DIRECT') {
      showToast(
        'warn',
        `指派拦截：「${trader.nickname}」未公开实时持仓，而「${formatScoutDisplayLabel(targetScout)}」在 ① 区设为「公开免 API 直连」，请先前往 ① 账户与基建配置小号只读 API`
      );
      return;
    }

    const existingTargets = getScoutNormalizedTargets(targetScout, savedExtra);
    const activeTargets = existingTargets.filter(
      (t) => t.status === 'ACTIVE' || t.status === 'DRAINING_CLOSE_ONLY'
    );
    const lockedEx = resolveScoutLockedExchange(
      { ...targetScout, followTargets: existingTargets },
      savedExtra?.boundTrader
    );

    // 1. 若已在当前侦察兵的激活队列中，直接刷新激活
    if (existingTargets.some((t) => t.traderId === trader.traderId && t.status === 'ACTIVE')) {
      commitBindTraderToScout(targetScout, trader, { action: 'ADD' });
      return;
    }

    // 2. 跨平台冲突硬拦截（1 路侦察兵同一时间仅锁定单一平台 BINANCE 或 OKX）
    if (lockedEx && lockedEx !== trader.exchange && activeTargets.length > 0) {
      setPlatformConflictModal({
        trader,
        scoutId: targetScout.id,
        currentLockedExchange: lockedEx,
        intentMode: searchAssignmentIntent.mode,
        replacingTargetId: searchAssignmentIntent.replacingTargetId,
        openPositionsCount: getOpenPositionsCountForTarget(targetScout.id),
      });
      return;
    }

    // 3. 显式「增加同平台带单员」
    if (searchAssignmentIntent.mode === 'ADD') {
      commitBindTraderToScout(targetScout, trader, { action: 'ADD' });
      return;
    }

    // 4. 显式「切换带单员」：若旧目标存在在途仓位，弹出收尾模式确认
    if (searchAssignmentIntent.mode === 'SWITCH') {
      const targetsToReplace = searchAssignmentIntent.replacingTargetId
        ? activeTargets.filter(
            (t) =>
              t.targetId === searchAssignmentIntent.replacingTargetId ||
              t.traderId === searchAssignmentIntent.replacingTargetId
          )
        : activeTargets;
      const openCnt = targetsToReplace.reduce(
        (sum, t) => sum + getOpenPositionsCountForTarget(targetScout.id, t.traderId),
        0
      );
      if (targetsToReplace.length > 0 && openCnt > 0) {
        setSwitchDrainConfirmModal({
          trader,
          scoutId: targetScout.id,
          targetsToReplace,
          replacingTargetId: searchAssignmentIntent.replacingTargetId,
          openPositionsCount: openCnt,
        });
        return;
      }
      commitBindTraderToScout(targetScout, trader, {
        action: 'SWITCH',
        replacingTargetId: searchAssignmentIntent.replacingTargetId,
        keepOldDraining: false,
      });
      return;
    }

    // 5. 默认入口点击选中：若侦察兵已有其他在途带单员，询问「切换」或「同平台追加」
    const otherActive = activeTargets.filter((t) => t.traderId !== trader.traderId);
    if (otherActive.length > 0) {
      setSwitchOrAddModal({
        trader,
        scoutId: targetScout.id,
        existingTargets: otherActive,
        openPositionsCount: getOpenPositionsCountForTarget(targetScout.id),
      });
      return;
    }

    // 6. 空槽位首次挂载（自动锁定交易所为 trader.exchange）
    commitBindTraderToScout(targetScout, trader, { action: 'SWITCH', keepOldDraining: false });
  };

  const handleCreatePlatformExclusiveScout = useCallback(
    (trader: StandardizedLeadTrader) => {
      const currentScouts = Array.isArray(storeState?.scouts) ? storeState.scouts : [];
      if (currentScouts.length >= 8) {
        showToast('warn', '侦察兵编制已满 8 路，请先在现有槽位中选择「清空当前平台带单并切换」');
        return;
      }
      if (ENABLE_COMMERCIAL_LIMIT && currentScouts.length >= maxSimScouts) {
        showToast(
          'warn',
          `当前【${licenseStatus?.tierName || '免费试用版'}】最多支持 ${maxSimScouts} 路侦察兵槽位，请先清理空余槽位或升级版本`
        );
        openTierModal('ADVANCED', false);
        return;
      }

      const newId = `SCOUT_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
      const initDefaults = loadGlobalOpenParams();
      const sameMode = getEffectiveSameSymbolMode(initDefaults.sameSymbolMultiTraderMode);
      const exLabel = trader.exchange === 'OKX' ? '欧易' : '币安';
      const now = Date.now();
      const privateEval = detectPrivateLeadTarget({
        isPrivate: trader.isPrivate,
        inviteCode: trader.inviteCode,
        isPositionPublic: trader.isPositionPublic,
        privateDetectReason: trader.privateDetectReason,
      });
      const targetItem: FollowTargetConfig = {
        targetId: `TRG_${trader.traderId}`,
        traderId: trader.traderId,
        nickname: trader.nickname,
        exchange: trader.exchange,
        connectionMode: trader.isPositionPublic ? 'PUBLIC_DIRECT' : 'HIDDEN_API',
        isPositionPublic: trader.isPositionPublic,
        status: 'ACTIVE',
        addedAt: now,
        updatedAt: now,
        roi30d: trader.roi30d,
        winRate: trader.winRate,
        maxDrawdown: trader.maxDrawdown,
        scoutScore: trader.scoutScore,
        isPrivate: privateEval.isPrivate,
        ...(trader.inviteCode?.trim() ? { inviteCode: trader.inviteCode.trim() } : {}),
        ...(privateEval.reason ? { privateDetectReason: privateEval.reason } : {}),
        ...(privateEval.isPrivate
          ? {
              privateVerifyStatus: privateEval.hasInviteCode
                ? ('VERIFYING' as const)
                : ('NEEDS_INVITE_CODE' as const),
              privateVerifyMessage: privateEval.hasInviteCode
                ? '已记录邀请码，正在自动核验实际跟单状态...'
                : '私域带单待填邀请码；请点击「输入邀请码」并在交易所 App 受邀加入后再核验',
            }
          : {}),
      };

      const newScout: ScoutAccountConfig = {
        id: newId,
        name: getNextDefaultScoutName(storeState.scouts),
        remark: `${exLabel}专属`,
        exchange: trader.exchange === 'OKX' ? 'OKX' : 'BINANCE_LEAD',
        targetExchange: 'ACTIVE',
        lockedExchange: trader.exchange,
        sameSymbolMultiTraderMode: sameMode,
        followTargets: [targetItem],
        archivedFollowTargets: [],
        apiKey: '',
        apiSecret: '',
        passphrase: '',
        leadPortfolioId: trader.traderId,
        leadTraderId: trader.traderId,
        leadTraderName: trader.nickname,
        leadInfo: {
          portfolioId: trader.traderId,
          nickname: trader.nickname,
          positionShow: trader.isPositionPublic,
        },
        enabled: false,
        sizingMode: initDefaults.sizingMode,
        sizeRatio: initDefaults.sizeRatio,
        maxNotionalUsdt: initDefaults.maxTotalCapitalUsdt,
        minNotionalPolicy: 'SKIP',
        notionalUsdt: initDefaults.fixedMarginUsdt,
        maxSlippagePct: initDefaults.maxSlippagePct,
        onlyFirstEntryPerSymbol: true,
        exitStrategy: 'ASYMMETRIC_RESCUE',
        rescueTriggerLossPct: -8,
        wsStatus: 'DISCONNECTED',
      };

      const newConnMode: ConnectionMode = trader.isPositionPublic ? 'PUBLIC_DIRECT' : 'HIDDEN_API';
      pendingExtrasSaveRef.current = true;
      setProExtrasMap((prev) => ({
        ...prev,
        [newId]: {
          ...DEFAULT_EXTRA_CONFIG,
          runMode: 'SIMULATION',
          connectionMode: newConnMode,
          uiExchange: trader.exchange,
          lockedExchange: trader.exchange,
          sameSymbolMultiTraderMode: sameMode,
          followTargets: [targetItem],
          leadTraderId: trader.traderId,
          leadTraderName: trader.nickname,
          boundTrader: {
            traderId: trader.traderId,
            nickname: trader.nickname,
            exchange: trader.exchange,
            isPositionPublic: trader.isPositionPublic,
            roi30d: trader.roi30d,
            winRate: trader.winRate,
            maxDrawdown: trader.maxDrawdown,
            scoutScore: trader.scoutScore,
            ...(targetItem.isPrivate ? { isPrivate: true } : {}),
            ...(targetItem.inviteCode ? { inviteCode: targetItem.inviteCode } : {}),
            ...(targetItem.privateDetectReason
              ? { privateDetectReason: targetItem.privateDetectReason }
              : {}),
            ...(targetItem.privateVerifyStatus
              ? { privateVerifyStatus: targetItem.privateVerifyStatus }
              : {}),
            ...(targetItem.privateVerifyMessage
              ? { privateVerifyMessage: targetItem.privateVerifyMessage }
              : {}),
          },
          virtualCapitalUsdt: getDefaultVirtualCapitalByExchange(trader.exchange),
          virtualCapitalCustomized: false,
          leverageMode: initDefaults.leverageMode,
          leverage: initDefaults.leverage,
          maxTotalCapitalUsdt: initDefaults.maxTotalCapitalUsdt,
          maxConcurrentPositions: initDefaults.maxConcurrentPositions,
        },
      }));
      copySignalStore.addScout(newScout);
      setSelectedScoutId(newId);
      setPlatformConflictModal(null);
      setSearchAssignmentIntent({ mode: 'DEFAULT' });
      if (privateEval.isPrivate && privateEval.hasInviteCode) {
        void handleVerifyPrivateFollowTarget(
          newScout,
          {
            targetId: targetItem.targetId,
            traderId: targetItem.traderId,
            nickname: targetItem.nickname,
            exchange: targetItem.exchange,
            inviteCode: targetItem.inviteCode,
            isPrivate: true,
            isPositionPublic: targetItem.isPositionPublic,
          },
          { overrideConnectionMode: newConnMode }
        );
      } else {
        showToast(
          privateEval.isPrivate ? 'warn' : 'success',
          privateEval.isPrivate
            ? `已新建「${formatScoutDisplayLabel(newScout)}」并本地挂载私域带单【${trader.nickname}】；受限于${exLabel}官方 API 权限，请${
                privateEval.hasInviteCode
                  ? `确认小号已在${exLabel} App/Web 使用邀请码（${targetItem.inviteCode}）加入跟单`
                  : `点击「输入邀请码」并在${exLabel} App/Web 受邀加入`
              }`
            : `已新建「${formatScoutDisplayLabel(newScout)}」并锁定 ${exLabel} 平台，成功挂载【${trader.nickname}】`
        );
      }
    },
    [
      storeState.scouts,
      maxSimScouts,
      licenseStatus?.tierName,
      openTierModal,
      setSelectedScoutId,
      showToast,
      handleVerifyPrivateFollowTarget,
    ]
  );

  const handleDrainFollowTarget = useCallback(
    (scout: ScoutAccountConfig, target: FollowTargetConfig) => {
      const savedExtra = proExtrasMap[scout.id];
      const targets = getScoutNormalizedTargets(scout, savedExtra);
      const nextTargets = targets.map((t) =>
        t.targetId === target.targetId || t.traderId === target.traderId
          ? {
              ...t,
              status: 'DRAINING_CLOSE_ONLY' as const,
              updatedAt: Date.now(),
              drainedReason: '手动设为仅平仓收尾',
            }
          : t
      );
      copySignalStore.updateScoutPatch(scout.id, {
        followTargets: nextTargets,
      });
      updateScoutExtraById(scout, {
        followTargets: nextTargets,
      });
      showToast(
        'warn',
        `已将【${target.nickname}】设为「仅平仓至平仓」：将屏蔽后续开仓/加仓，保留旧仓位跟踪平仓直至空仓`
      );
    },
    [proExtrasMap, getScoutNormalizedTargets, updateScoutExtraById, showToast]
  );

  // 在 2 区手动新增或编辑带单员（支持公域 / 私域带单类型及邀请码保存、编辑、清除）
  const handleUpsertFollowTarget = useCallback(
    (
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
    ) => {
      const cleanTraderId = String(payload.traderId || '').trim();
      if (!cleanTraderId) {
        showToast('warn', '请输入有效的带单员 ID 或粘贴带单/邀请链接');
        return;
      }

      const savedExtra = proExtrasMap[scout.id];
      const existingTargets = getScoutNormalizedTargets(scout, savedExtra);
      const activeOthers = existingTargets.filter(
        (t) =>
          (t.status === 'ACTIVE' || t.status === 'DRAINING_CLOSE_ONLY') &&
          t.targetId !== editingTargetId &&
          t.traderId !== cleanTraderId
      );
      const lockedEx = resolveScoutLockedExchange(
        { ...scout, followTargets: existingTargets },
        savedExtra?.boundTrader
      );

      if (lockedEx && lockedEx !== payload.exchange && activeOthers.length > 0) {
        showToast(
          'warn',
          `「${formatScoutDisplayLabel(scout)}」已锁定 ${lockedEx === 'OKX' ? '欧易 OKX' : '币安 Binance'}，同一侦察兵不可混跟跨平台带单员`
        );
        return;
      }

      const targetMode: ConnectionMode =
        savedExtra?.connectionMode ||
        (scout.exchange === 'BINANCE_LEAD' || (!scout.apiKey && !scout.apiSecret)
          ? 'PUBLIC_DIRECT'
          : 'HIDDEN_API');
      const now = Date.now();
      const cleanInviteCode = String(payload.inviteCode || '').trim() || undefined;
      const cleanNickname = String(payload.nickname || '').trim() || cleanTraderId;
      const existingMatch = existingTargets.find(
        (t) =>
          (editingTargetId && (t.targetId === editingTargetId || t.traderId === editingTargetId)) ||
          t.traderId === cleanTraderId
      );

      const privateEval = detectPrivateLeadTarget({
        isPrivate: payload.isPrivate,
        inviteCode: cleanInviteCode,
        isPositionPublic: payload.isPositionPublic ?? existingMatch?.isPositionPublic,
        privateDetectReason: payload.privateDetectReason,
      });

      const isPrivateTarget = Boolean(payload.isPrivate || privateEval.isPrivate);
      const nextTarget: FollowTargetConfig = {
        ...(existingMatch || {}),
        targetId: existingMatch?.targetId || `TRG_${cleanTraderId}`,
        traderId: cleanTraderId,
        nickname: cleanNickname,
        exchange: payload.exchange,
        connectionMode: existingMatch?.connectionMode || targetMode,
        isPositionPublic:
          payload.isPositionPublic ??
          (payload.isPrivate ? false : existingMatch?.isPositionPublic ?? targetMode === 'PUBLIC_DIRECT'),
        status: existingMatch?.status || 'ACTIVE',
        addedAt: existingMatch?.addedAt || now,
        updatedAt: now,
        isPrivate: isPrivateTarget,
        inviteCode: cleanInviteCode,
        privateDetectReason: payload.isPrivate ? privateEval.reason : undefined,
        ...(isPrivateTarget
          ? {
              privateVerifyStatus: cleanInviteCode
                ? ('VERIFYING' as const)
                : ('NEEDS_INVITE_CODE' as const),
              privateVerifyMessage: cleanInviteCode
                ? '已保存邀请码，正在自动核验实际跟单状态...'
                : '尚未填写私域邀请码，请输入邀请码并在交易所 App 受邀加入后验证',
            }
          : {}),
      };

      let nextTargets: FollowTargetConfig[];
      if (existingMatch) {
        nextTargets = existingTargets.map((t) =>
          t.targetId === existingMatch.targetId ? nextTarget : t
        );
      } else {
        nextTargets = [...existingTargets, nextTarget];
      }

      const primaryActive =
        nextTargets.find((t) => t.status === 'ACTIVE') || nextTargets[0] || nextTarget;

      const mappedExchange: ScoutExchangeType =
        targetMode === 'PUBLIC_DIRECT'
          ? payload.exchange === 'OKX'
            ? 'OKX'
            : 'BINANCE_LEAD'
          : payload.exchange === 'OKX'
            ? 'OKX'
            : 'BINANCE';

      copySignalStore.updateScoutPatch(scout.id, {
        exchange: mappedExchange,
        lockedExchange: payload.exchange,
        followTargets: nextTargets,
        leadPortfolioId: primaryActive.traderId,
        leadTraderId: primaryActive.traderId,
        leadTraderName: primaryActive.nickname,
        leadInfo: {
          portfolioId: primaryActive.traderId,
          nickname: primaryActive.nickname,
          positionShow: primaryActive.isPositionPublic,
        },
      });

      updateScoutExtraById(scout, {
        uiExchange: payload.exchange,
        lockedExchange: payload.exchange,
        followTargets: nextTargets,
        leadTraderId: primaryActive.traderId,
        leadTraderName: primaryActive.nickname,
        boundTrader: {
          traderId: primaryActive.traderId,
          nickname: primaryActive.nickname,
          exchange: primaryActive.exchange,
          isPositionPublic: primaryActive.isPositionPublic,
          roi30d: primaryActive.roi30d ?? savedExtra?.boundTrader?.roi30d,
          winRate: primaryActive.winRate ?? savedExtra?.boundTrader?.winRate,
          maxDrawdown: primaryActive.maxDrawdown ?? savedExtra?.boundTrader?.maxDrawdown,
          scoutScore: primaryActive.scoutScore ?? savedExtra?.boundTrader?.scoutScore,
          ...(primaryActive.isPrivate ? { isPrivate: true } : {}),
          ...(primaryActive.inviteCode ? { inviteCode: primaryActive.inviteCode } : {}),
          ...(primaryActive.privateDetectReason
            ? { privateDetectReason: primaryActive.privateDetectReason }
            : {}),
          ...(primaryActive.privateVerifyStatus
            ? { privateVerifyStatus: primaryActive.privateVerifyStatus }
            : {}),
          ...(primaryActive.privateVerifyMessage
            ? { privateVerifyMessage: primaryActive.privateVerifyMessage }
            : {}),
          ...(primaryActive.privateVerifiedAt
            ? { privateVerifiedAt: primaryActive.privateVerifiedAt }
            : {}),
        },
      });

      if (nextTarget.isPrivate && nextTarget.inviteCode) {
        void handleVerifyPrivateFollowTarget(
          scout,
          {
            targetId: nextTarget.targetId,
            traderId: nextTarget.traderId,
            nickname: nextTarget.nickname,
            exchange: nextTarget.exchange,
            inviteCode: nextTarget.inviteCode,
            isPrivate: true,
            isPositionPublic: nextTarget.isPositionPublic,
          },
          { overrideConnectionMode: targetMode }
        );
      } else if (nextTarget.isPrivate) {
        const exNameCn = payload.exchange === 'OKX' ? '欧易' : '币安';
        showToast(
          'warn',
          `已将【${cleanNickname}】设为「私域带单」，尚未填写邀请码，请点击「输入邀请码」填写并在${exNameCn} App/Web 受邀加入后验证`
        );
      } else {
        showToast('success', `已保存公域带单【${cleanNickname}】（${payload.exchange}）`);
      }
      window.setTimeout(() => {
        void syncTasksToBackend();
      }, 60);
    },
    [
      proExtrasMap,
      getScoutNormalizedTargets,
      updateScoutExtraById,
      showToast,
      syncTasksToBackend,
      handleVerifyPrivateFollowTarget,
    ]
  );

  const handleStopFollowTarget = useCallback(
    (scout: ScoutAccountConfig, target: FollowTargetConfig) => {
      const savedExtra = proExtrasMap[scout.id];
      const openCnt = getOpenPositionsCountForTarget(scout.id, target.traderId);
      if (openCnt > 0 && target.status === 'ACTIVE') {
        const targets = getScoutNormalizedTargets(scout, savedExtra);
        const nextTargets = targets.map((t) =>
          t.targetId === target.targetId || t.traderId === target.traderId
            ? {
                ...t,
                status: 'DRAINING_CLOSE_ONLY' as const,
                updatedAt: Date.now(),
                drainedReason: '存在在途仓位，自动转为仅平仓至平仓',
              }
            : t
        );
        copySignalStore.updateScoutPatch(scout.id, { followTargets: nextTargets });
        updateScoutExtraById(scout, { followTargets: nextTargets });
        showToast(
          'warn',
          `【${target.nickname}】当前仍有 ${openCnt} 个在途持仓，已自动转入「仅平仓至平仓」；若需立即强制移除请再次点击「停止」`
        );
        return;
      }

      copySignalEngine.invalidateTargetSnapshotCache(scout.id, target.traderId);
      const targets = getScoutNormalizedTargets(scout, savedExtra);
      const nextTargets = targets.filter(
        (t) => t.targetId !== target.targetId && t.traderId !== target.traderId
      );
      const nextArchive = [
        buildArchiveRecord(target, 'STOPPED'),
        ...(scout.archivedFollowTargets || []),
      ].slice(0, 50);

      if (nextTargets.length === 0) {
        if (scout.enabled) {
          copySignalEngine.stopScoutWatcher(scout.id, true);
        }
        copySignalStore.updateScoutPatch(scout.id, {
          enabled: false,
          lockedExchange: null,
          followTargets: [],
          archivedFollowTargets: nextArchive,
          leadPortfolioId: '',
          leadTraderId: '',
          leadTraderName: '',
          leadInfo: undefined,
        });
        updateScoutExtraById(scout, {
          lockedExchange: null,
          followTargets: [],
          leadTraderId: undefined,
          leadTraderName: undefined,
          boundTrader: undefined,
        });
        showToast('success', `已停止并移除【${target.nickname}】，平台锁定已解除`);
      } else {
        const primary = nextTargets.find((t) => t.status === 'ACTIVE') || nextTargets[0];
        copySignalStore.updateScoutPatch(scout.id, {
          followTargets: nextTargets,
          archivedFollowTargets: nextArchive,
          leadPortfolioId: primary.traderId,
          leadTraderId: primary.traderId,
          leadTraderName: primary.nickname,
          leadInfo: {
            portfolioId: primary.traderId,
            nickname: primary.nickname,
            positionShow: primary.isPositionPublic,
          },
        });
        updateScoutExtraById(scout, {
          followTargets: nextTargets,
          leadTraderId: primary.traderId,
          leadTraderName: primary.nickname,
          boundTrader: {
            traderId: primary.traderId,
            nickname: primary.nickname,
            exchange: primary.exchange,
            isPositionPublic: primary.isPositionPublic,
            roi30d: primary.roi30d ?? 0,
            winRate: primary.winRate ?? 0,
            maxDrawdown: primary.maxDrawdown ?? 0,
            scoutScore: primary.scoutScore ?? 0,
          },
        });
        showToast('success', `已停止并移除【${target.nickname}】的跟单监听`);
      }
    },
    [
      proExtrasMap,
      getOpenPositionsCountForTarget,
      getScoutNormalizedTargets,
      buildArchiveRecord,
      updateScoutExtraById,
      showToast,
    ]
  );

  const handleClearScoutPlatformTargets = useCallback(
    (scout: ScoutAccountConfig) => {
      const savedExtra = proExtrasMap[scout.id];
      const existingTargets = getScoutNormalizedTargets(scout, savedExtra);
      if (scout.enabled) {
        copySignalEngine.stopScoutWatcher(scout.id, true);
      }
      copySignalEngine.invalidateTargetSnapshotCache(scout.id);

      const nextArchive = [
        ...existingTargets.map((t) => buildArchiveRecord(t, 'CLEARED_PLATFORM')),
        ...(scout.archivedFollowTargets || []),
      ].slice(0, 50);

      copySignalStore.updateScoutPatch(scout.id, {
        enabled: false,
        lockedExchange: null,
        followTargets: [],
        archivedFollowTargets: nextArchive,
        leadPortfolioId: '',
        leadTraderId: '',
        leadTraderName: '',
        leadInfo: undefined,
      });
      updateScoutExtraById(scout, {
        lockedExchange: null,
        followTargets: [],
        leadTraderId: undefined,
        leadTraderName: undefined,
        boundTrader: undefined,
      });
      showToast(
        'success',
        `已清空「${formatScoutDisplayLabel(scout)}」的全部带单员并解除平台锁定`
      );
    },
    [proExtrasMap, getScoutNormalizedTargets, buildArchiveRecord, updateScoutExtraById, showToast]
  );

  const handleUpdateScoutSameSymbolMode = useCallback(
    (scout: ScoutAccountConfig, mode: SameSymbolMultiTraderMode) => {
      const effectiveMode = getEffectiveSameSymbolMode(mode);
      copySignalStore.updateScoutPatch(scout.id, {
        sameSymbolMultiTraderMode: effectiveMode,
      });
      updateScoutExtraById(scout, {
        sameSymbolMultiTraderMode: effectiveMode,
      });
      const nextGlobal = saveGlobalOpenParams(
        {
          ...globalOpenParams,
          sameSymbolMultiTraderMode: effectiveMode,
        },
        instanceId
      );
      setGlobalOpenParams(nextGlobal);
      showToast(
        'success',
        `已切换同币种多带单策略为【${
          effectiveMode === 'ALL_INDEPENDENT'
            ? '每个带单员独立全开（各自独立开平仓）'
            : '同币种仅开首位带单员'
        }】`
      );
    },
    [updateScoutExtraById, globalOpenParams, instanceId, showToast]
  );

  const handleUpdateScoutCooperationMode = useCallback(
    (mode: ScoutCooperationMode) => {
      const effectiveMode = getEffectiveScoutCooperationMode(mode);
      const nextGlobal = saveGlobalOpenParams(
        {
          ...globalOpenParams,
          scoutCooperationMode: effectiveMode,
        },
        instanceId
      );
      setGlobalOpenParams(nextGlobal);

      const currentScouts = copySignalStore.getState().scouts;
      const lockedInfo = resolveLockedMultiTraderScout(currentScouts, proExtrasMap);
      const lockedLabel = lockedInfo.lockedScout
        ? formatScoutDisplayLabel(lockedInfo.lockedScout)
        : '';

      const nextMain = saveMainAccountControl(
        {
          ...mainControl,
          scoutCooperationMode: effectiveMode,
          lockedMultiScoutId: lockedInfo.lockedScoutId,
          lockedMultiScoutLabel: lockedLabel,
          scoutTargetCounts: lockedInfo.scoutTargetCounts,
        },
        instanceId
      );
      setMainControl(nextMain);
      copySignalStore.updateGlobalConfig({ scoutCooperationMode: effectiveMode });

      if (effectiveMode === 'MULTI_TRADER_SINGLE_SCOUT') {
        if (lockedInfo.lockedScout) {
          showToast(
            'success',
            `已切换为【多带单侦察兵（主账号仅跟单个）】：默认锁定「${lockedLabel}」（${lockedInfo.lockedScoutTargetCount}位带单），已自动拦截其他侦察兵新开仓防重开`
          );
        } else {
          showToast(
            'warn',
            '已切换为【多带单侦察兵（主账号仅跟单个）】：当前暂无挂载 2 位及以上带单员的侦察兵，请先点击「+ 增加带单」挂载'
          );
        }
      } else {
        showToast(
          'success',
          '已切换为【单带单侦察兵（主账号可多侦察兵跟随）】：允许主账号并发跟随多个单带单侦察兵开平仓'
        );
      }
    },
    [globalOpenParams, instanceId, mainControl, proExtrasMap, showToast]
  );

  const handleExchangeSwitch = (ex: 'OKX' | 'BINANCE') => {
    if (!activeScout) return;
    const mapped: ScoutExchangeType =
      ex === 'OKX'
        ? 'OKX'
        : activeExtra.connectionMode === 'PUBLIC_DIRECT'
          ? 'BINANCE_LEAD'
          : 'BINANCE';
    updateActiveScout({
      exchange: mapped,
      ...(ex === 'BINANCE' ? { passphrase: '' } : {}),
    });
    updateActiveExtra({ uiExchange: ex });
  };

  const handleConnectionModeSwitch = (mode: ConnectionMode) => {
    if (!activeScout) return;
    handleSwitchScoutChannel(activeScout.id, mode);
  };

  // 从 ① 小号池选用只读 API 至当前槽位
  const handleAssignPoolAccountToActive = useCallback(
    (account: ReadOnlyApiPoolAccount) => {
      if (!activeScout) return;
      if (
        ENABLE_COMMERCIAL_LIMIT &&
        activeExtra.connectionMode !== 'HIDDEN_API' &&
        hiddenApiScoutCount >= maxHiddenReadOnlyScouts
      ) {
        showToast(
          'warn',
          `当前版本允许最多 ${maxHiddenReadOnlyScouts} 路隐藏持仓小号只读监听，请升级版本后使用`
        );
        openTierModal(maxHiddenReadOnlyScouts === 0 ? 'BASIC' : 'ADVANCED', false);
        return;
      }

      updateActiveScout({
        exchange: account.exchange === 'OKX' ? 'OKX' : 'BINANCE',
        apiKey: account.apiKey,
        apiSecret: account.apiSecret,
        passphrase: account.exchange === 'OKX' ? account.passphrase || '' : '',
      });
      updateActiveExtra({
        uiExchange: account.exchange,
        connectionMode: 'HIDDEN_API',
        poolAccountId: account.id,
      });
      showToast(
        'success',
        `已为「${formatScoutDisplayLabel(activeScout)}」绑定只读小号【${account.label}】`
      );
    },
    [
      activeScout,
      activeExtra.connectionMode,
      hiddenApiScoutCount,
      maxHiddenReadOnlyScouts,
      openTierModal,
      showToast,
      updateActiveExtra,
      updateActiveScout,
    ]
  );

  const handleSelectPoolAccountById = useCallback(
    (accountId: string) => {
      const target = (Array.isArray(readOnlyPool) ? readOnlyPool : []).find((p) => p.id === accountId);
      if (target) handleAssignPoolAccountToActive(target);
    },
    [readOnlyPool, handleAssignPoolAccountToActive]
  );

  const activeRunMode: 'SIMULATION' | 'LIVE' =
    activeExtra.runMode === 'LIVE' ? 'LIVE' : 'SIMULATION';

  const activeSimReport: SimScoutReportData | null = useMemo(() => {
    if (!activeScout || !simEngineReport) return null;
    return simEngineReport.reportsByScout?.[activeScout.id] || null;
  }, [activeScout, simEngineReport]);

  const activeMonitorTask: MonitorTaskStatusData | null = useMemo(() => {
    if (!activeScout || !Array.isArray(monitorSnapshot?.tasks)) return null;
    const matched = monitorSnapshot.tasks.filter(
      (t) =>
        t.scoutId === activeScout.id ||
        t.parentScoutId === activeScout.id ||
        parseScoutTargetKey(t.scoutId).parentScoutId === activeScout.id
    );
    return (
      matched.find((t) => t.status === 'RUNNING' || t.status === 'CONNECTING') ||
      matched[0] ||
      null
    );
  }, [activeScout, monitorSnapshot]);

  const activeRejectedReason = useMemo(() => {
    if (!activeScout || !Array.isArray(monitorSnapshot?.rejectedTasks)) {
      return activeMonitorTask?.lastError || null;
    }
    return (
      monitorSnapshot.rejectedTasks.find(
        (r) =>
          r.scoutId === activeScout.id ||
          parseScoutTargetKey(r.scoutId).parentScoutId === activeScout.id
      )?.reason ||
      activeMonitorTask?.lastError ||
      null
    );
  }, [activeScout, monitorSnapshot, activeMonitorTask]);

  const sandboxReport: ScoutSandboxReportView = useMemo(() => {
    if (activeSimReport) {
      return {
        hasRealTrades:
          activeSimReport.baseline.totalTrades > 0 ||
          activeSimReport.protected.totalTrades > 0 ||
          activeSimReport.totalSignalsProcessed > 0,
        totalSignals: activeSimReport.totalSignalsProcessed,
        rescuedCount: activeSimReport.protected.rescuedCount,
        trailingExitCount: activeSimReport.protected.trailingExitCount,
        originalWinRate: activeSimReport.baseline.winRate,
        protectedWinRate: activeSimReport.protected.winRate,
        originalNetRoi: activeSimReport.baseline.netRoiPct,
        protectedNetRoi: activeSimReport.protected.netRoiPct,
        originalDd: activeSimReport.baseline.maxDrawdownPct,
        protectedDd: activeSimReport.protected.maxDrawdownPct,
        outperformPct: activeSimReport.outperformPct,
        profitFactor: activeSimReport.protected.profitFactor,
        estimatedPnlUsdt: activeSimReport.protected.netPnlUsdt,
        totalFrictionUsdt: Number(
          (
            activeSimReport.protected.totalFeesUsdt +
            activeSimReport.protected.totalFundingUsdt +
            activeSimReport.protected.totalSlippageCostUsdt
          ).toFixed(2)
        ),
        readyToGraduate: activeSimReport.readyToGraduate,
        graduateReason: activeSimReport.graduateReason,
        graduationProgress: activeSimReport.graduationProgress,
        trades: activeSimReport.trades || [],
      };
    }

    return {
      hasRealTrades: false,
      totalSignals: 0,
      rescuedCount: 0,
      trailingExitCount: 0,
      originalWinRate: 0,
      protectedWinRate: 0,
      originalNetRoi: 0,
      protectedNetRoi: 0,
      originalDd: 0,
      protectedDd: 0,
      outperformPct: 0,
      profitFactor: 0,
      estimatedPnlUsdt: 0,
      totalFrictionUsdt: 0,
      readyToGraduate: false,
      graduateReason:
        '启动监听后，双轨模拟沙盒将自动按实时盘口、Slippage、手续费与 8H 资金费率核算战报',
      graduationProgress: null,
      trades: [] as SimTradeRecordData[],
    };
  }, [activeSimReport]);

  // =========================================================================
  // ② 区：全局默认开仓参数 / 单人独立开仓参数 / 一键模拟与实盘启停逻辑
  // =========================================================================
  const handleSaveGlobalOpenParams = useCallback(
    (next: ScoutOpenParamsConfig) => {
      const saved = saveGlobalOpenParams(next, instanceId);
      setGlobalOpenParams(saved);
      const effectiveCoopMode = getEffectiveScoutCooperationMode(saved.scoutCooperationMode);
      const effectiveInitialPolicy: InitialPositionPolicy =
        saved.initialPositionPolicy === 'MARKET_CATCHUP' ? 'MARKET_CATCHUP' : 'IGNORE_OLD';
      const ignoreOld = effectiveInitialPolicy !== 'MARKET_CATCHUP';
      const effectiveOldBetterPriceOnly = Boolean(saved.oldPositionBetterPriceOnly);
      const currentScouts = copySignalStore.getState().scouts;
      const lockedInfo = resolveLockedMultiTraderScout(currentScouts, proExtrasMap);
      const savedMainWithCoop = saveMainAccountControl(
        {
          ...mainControl,
          scoutCooperationMode: effectiveCoopMode,
          initialPositionPolicy: effectiveInitialPolicy,
          oldPositionBetterPriceOnly: effectiveOldBetterPriceOnly,
          lockedMultiScoutId: lockedInfo.lockedScoutId,
          lockedMultiScoutLabel: lockedInfo.lockedScout
            ? formatScoutDisplayLabel(lockedInfo.lockedScout)
            : '',
          scoutTargetCounts: lockedInfo.scoutTargetCounts,
        },
        instanceId
      );
      setMainControl(savedMainWithCoop);
      copySignalStore.updateGlobalConfig({ scoutCooperationMode: effectiveCoopMode });
      pendingExtrasSaveRef.current = true;
      setProExtrasMap((prev) => {
        const nextMap: Record<string, ScoutProExtraConfig> = { ...prev };
        for (const s of currentScouts) {
          const curEx = {
            ...DEFAULT_EXTRA_CONFIG,
            uiExchange: s.exchange === 'OKX' ? ('OKX' as const) : ('BINANCE' as const),
            ...nextMap[s.id],
          };
          nextMap[s.id] = {
            ...curEx,
            ignoreHistoricalPositions: ignoreOld,
            ...(!curEx.customOpenParams
              ? {
                  sameSymbolMultiTraderMode: saved.sameSymbolMultiTraderMode,
                  leverageMode: saved.leverageMode,
                  leverage: saved.leverage,
                  maxTotalCapitalUsdt: saved.maxTotalCapitalUsdt,
                  maxConcurrentPositions: saved.maxConcurrentPositions,
                }
              : {}),
          };
        }
        return nextMap;
      });
      for (const s of currentScouts) {
        if (!proExtrasMap[s.id]?.customOpenParams) {
          copySignalStore.updateScoutPatch(s.id, {
            sameSymbolMultiTraderMode: saved.sameSymbolMultiTraderMode,
            sizingMode: saved.sizingMode,
            notionalUsdt: saved.fixedMarginUsdt,
            sizeRatio: saved.sizeRatio,
            maxNotionalUsdt: saved.maxTotalCapitalUsdt,
            maxSlippagePct: saved.maxSlippagePct,
          });
        }
      }
      showToast(
        'success',
        `已保存「跟单号实盘开仓设置」（老数据策略：${
          ignoreOld
            ? '仅跟新开仓 · 老数据不自动跟'
            : effectiveOldBetterPriceOnly
              ? '老数据也自动跟 · 仅更优价格跟进'
              : '老数据也自动跟'
        }）`
      );
    },
    [instanceId, mainControl, proExtrasMap, showToast]
  );

  const handleSaveMainControl = useCallback(
    (next: MainAccountControlConfig) => {
      const saved = saveMainAccountControl(next, instanceId);
      setMainControl(saved);
      const followAdd = saved.addPositionPolicy === 'SYNC_ADD';
      const ignoreOld = saved.initialPositionPolicy !== 'MARKET_CATCHUP';
      const syncedOpenParams = saveGlobalOpenParams(
        {
          ...globalOpenParams,
          initialPositionPolicy: saved.initialPositionPolicy,
          oldPositionBetterPriceOnly: Boolean(
            saved.oldPositionBetterPriceOnly ?? globalOpenParams.oldPositionBetterPriceOnly
          ),
        },
        instanceId
      );
      setGlobalOpenParams(syncedOpenParams);
      const currentScouts = copySignalStore.getState().scouts;
      pendingExtrasSaveRef.current = true;
      setProExtrasMap((prev) => {
        const nextMap: Record<string, ScoutProExtraConfig> = { ...prev };
        for (const s of currentScouts) {
          const curEx = {
            ...DEFAULT_EXTRA_CONFIG,
            uiExchange: s.exchange === 'OKX' ? ('OKX' as const) : ('BINANCE' as const),
            ...nextMap[s.id],
          };
          nextMap[s.id] = {
            ...curEx,
            followAdd,
            ignoreHistoricalPositions: ignoreOld,
          };
        }
        return nextMap;
      });
      for (const s of currentScouts) {
        copySignalStore.updateScoutPatch(s.id, {
          onlyFirstEntryPerSymbol: !followAdd,
          maxSlippagePct: saved.maxSlippagePct,
        });
      }
      showToast(
        'success',
        `已保存主账号实盘开仓总控（冲突处理：${
          saved.conflictMode === 'TAGGED_ISOLATED' ? '独立分账（唯一标记）' : '首单独占'
        } · 老数据：${ignoreOld ? '不自动跟' : '自动补跟'}）`
      );
    },
    [globalOpenParams, instanceId, showToast]
  );

  const handleSaveScoutOpenParams = useCallback(
    (scout: ScoutAccountConfig, customParams: ScoutOpenParamsConfig | null) => {
      const effective = customParams ?? globalOpenParams;
      copySignalStore.updateScoutPatch(scout.id, {
        sizingMode: effective.sizingMode,
        notionalUsdt: effective.fixedMarginUsdt,
        sizeRatio: effective.sizeRatio,
        maxNotionalUsdt: effective.maxTotalCapitalUsdt,
        maxSlippagePct: effective.maxSlippagePct,
      });
      updateScoutExtraById(scout, {
        customOpenParams: customParams ? { ...effective } : undefined,
        leverageMode: effective.leverageMode,
        leverage: effective.leverage,
        maxTotalCapitalUsdt: effective.maxTotalCapitalUsdt,
        maxConcurrentPositions: effective.maxConcurrentPositions,
      });
      showToast(
        'success',
        customParams
          ? `已保存「${formatScoutDisplayLabel(scout)}」的独立开仓参数`
          : `「${formatScoutDisplayLabel(scout)}」已恢复沿用全局默认开仓参数`
      );
    },
    [globalOpenParams, updateScoutExtraById, showToast]
  );

  const handleStartSimulation = useCallback(
    (scout: ScoutAccountConfig) => {
      const extra = {
        ...DEFAULT_EXTRA_CONFIG,
        uiExchange: scout.exchange === 'OKX' ? ('OKX' as const) : ('BINANCE' as const),
        connectionMode:
          scout.exchange === 'BINANCE_LEAD' || (!scout.apiKey && !scout.apiSecret)
            ? ('PUBLIC_DIRECT' as const)
            : ('HIDDEN_API' as const),
        ...proExtrasMap[scout.id],
      };
      const hasBinding = Boolean(
        extra.boundTrader ||
          (scout.leadPortfolioId || '').trim() ||
          (scout.leadTraderId || '').trim() ||
          (extra.connectionMode === 'HIDDEN_API' && scout.apiKey.trim())
      );
      if (!hasBinding) {
        showToast('warn', `请先为「${formatScoutDisplayLabel(scout)}」指派一位带单员`);
        return;
      }
      if (
        extra.connectionMode === 'HIDDEN_API' &&
        (!scout.apiKey.trim() ||
          !scout.apiSecret.trim() ||
          (extra.uiExchange === 'OKX' && !(scout.passphrase || '').trim()))
      ) {
        setActiveZone('infra');
        showToast(
          'warn',
          `请先在 ① 账户与基建补全「${formatScoutDisplayLabel(scout)}」的小号只读 API 密钥`
        );
        return;
      }

      const resolvedEx = extra.boundTrader?.exchange || extra.uiExchange;
      const capitalUsdt = resolveScoutVirtualCapitalUsdt(resolvedEx, extra);

      if (extra.runMode === 'LIVE') {
        void fetch('/api/scout/live/demote', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ scoutId: scout.id }),
        })
          .then((r) => r.json().catch(() => null))
          .then((d) => {
            if (d?.state) setLiveBridgeState(d.state);
          })
          .catch(() => {});
      }

      updateScoutExtraById(scout, {
        runMode: 'SIMULATION',
        virtualCapitalUsdt: capitalUsdt,
      });
      copySignalStore.updateScoutPatch(scout.id, { enabled: true });
      showToast(
        'success',
        `🧪 已启动「${formatScoutDisplayLabel(scout)}」模拟跟单（初始模拟本金 ${capitalUsdt.toLocaleString()} USDT）`
      );
    },
    [proExtrasMap, showToast, updateScoutExtraById]
  );

  const handlePauseSimulation = useCallback(
    (scout: ScoutAccountConfig) => {
      copySignalEngine.stopScoutWatcher(scout.id, true);
      showToast('warn', `⏸ 已暂停「${formatScoutDisplayLabel(scout)}」的模拟跟单任务`);
    },
    [showToast]
  );

  const handleConfirmStartLive = useCallback(
    async (
      scout: ScoutAccountConfig,
      customParams: ScoutOpenParamsConfig | null
    ): Promise<boolean> => {
      const extra = {
        ...DEFAULT_EXTRA_CONFIG,
        uiExchange: scout.exchange === 'OKX' ? ('OKX' as const) : ('BINANCE' as const),
        connectionMode:
          scout.exchange === 'BINANCE_LEAD' || (!scout.apiKey && !scout.apiSecret)
            ? ('PUBLIC_DIRECT' as const)
            : ('HIDDEN_API' as const),
        ...proExtrasMap[scout.id],
      };

      if (
        extra.connectionMode === 'HIDDEN_API' &&
        (!scout.apiKey.trim() ||
          !scout.apiSecret.trim() ||
          (extra.uiExchange === 'OKX' && !(scout.passphrase || '').trim()))
      ) {
        showToast(
          'warn',
          `请先在 ① 账户与基建补全「${formatScoutDisplayLabel(scout)}」的小号只读 API 密钥`
        );
        return false;
      }

      if (ENABLE_COMMERCIAL_LIMIT && licenseStatus?.isExpired) {
        showToast('error', '当前授权已到期，无法启动实盘跟单，请先续费激活');
        openTierModal('ADVANCED', false);
        return false;
      }
      if (ENABLE_COMMERCIAL_LIMIT && maxLiveScouts <= 0) {
        showToast(
          'warn',
          '免费试用版仅支持「模拟沙盒试运行」，升级至普通版 (29U) 及以上即可解锁实盘跟单席位！'
        );
        openTierModal('BASIC', false);
        return false;
      }
      if (isGraduating) return false;

      const effective = customParams ?? globalOpenParams;
      const nextScout: ScoutAccountConfig = {
        ...scout,
        enabled: true,
        sizingMode: effective.sizingMode,
        notionalUsdt: effective.fixedMarginUsdt,
        sizeRatio: effective.sizeRatio,
        maxNotionalUsdt: effective.maxTotalCapitalUsdt,
        maxSlippagePct: effective.maxSlippagePct,
      };
      const nextExtra: ScoutProExtraConfig = {
        ...extra,
        runMode: 'LIVE',
        customOpenParams: customParams ? { ...effective } : undefined,
        leverageMode: effective.leverageMode,
        leverage: effective.leverage,
        maxTotalCapitalUsdt: effective.maxTotalCapitalUsdt,
        maxConcurrentPositions: effective.maxConcurrentPositions,
      };

      setIsGraduating(true);
      try {
        const graduateBundle = buildScoutMonitorSyncBundle(
          [nextScout],
          { [nextScout.id]: nextExtra },
          storeState.globalConfig.symbolBlacklist || [],
          'LIVE',
          mainControl
        );
        const cfgPayload =
          graduateBundle.taskPayloads[0] ||
          buildScoutTaskPayloadHelper(
            nextScout,
            nextExtra,
            storeState.globalConfig.symbolBlacklist || [],
            'LIVE',
            mainControl
          );
        const scoutSimReport = simEngineReport?.reportsByScout?.[scout.id];
        const resp = await fetch('/api/scout/live/graduate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            config: cfgPayload,
            mainControl: graduateBundle.mainControlWithMeta,
            globalBlacklist: storeState.globalConfig.symbolBlacklist || [],
            simNetRoiPct: scoutSimReport?.protected.netRoiPct ?? 0,
            startMonitorNow: true,
          }),
        });
        const data = await resp.json().catch(() => null);
        if (!resp.ok || !data?.success) {
          if (data?.state) setLiveBridgeState(data.state);
          showToast('warn', data?.error || '启动实盘跟单校验未通过');
          if (resp.status === 403) {
            openTierModal(maxLiveScouts <= 0 ? 'BASIC' : 'ADVANCED', false);
          }
          return false;
        }

        copySignalStore.updateScoutPatch(scout.id, {
          enabled: true,
          sizingMode: effective.sizingMode,
          notionalUsdt: effective.fixedMarginUsdt,
          sizeRatio: effective.sizeRatio,
          maxNotionalUsdt: effective.maxTotalCapitalUsdt,
          maxSlippagePct: effective.maxSlippagePct,
        });
        updateScoutExtraById(scout, {
          runMode: 'LIVE',
          customOpenParams: customParams ? { ...effective } : undefined,
          leverageMode: effective.leverageMode,
          leverage: effective.leverage,
          maxTotalCapitalUsdt: effective.maxTotalCapitalUsdt,
          maxConcurrentPositions: effective.maxConcurrentPositions,
        });
        if (data.state) setLiveBridgeState(data.state);
        if (data.monitor) setMonitorSnapshot(data.monitor);

        showToast(
          'success',
          `💰 「${formatScoutDisplayLabel(scout)}」已启动实盘跟单（剩余实盘席位 ${data.remainingLiveSlots ?? '-'} 路）`
        );
        return true;
      } catch {
        showToast('error', '启动实盘跟单请求失败，请检查后端服务状态');
        return false;
      } finally {
        setIsGraduating(false);
      }
    },
    [
      proExtrasMap,
      licenseStatus?.isExpired,
      maxLiveScouts,
      isGraduating,
      globalOpenParams,
      mainControl,
      storeState.globalConfig.symbolBlacklist,
      simEngineReport,
      openTierModal,
      showToast,
      updateScoutExtraById,
    ]
  );

  const handleStopLive = useCallback(
    async (scout: ScoutAccountConfig) => {
      copySignalEngine.stopScoutWatcher(scout.id, true);
      updateScoutExtraById(scout, { runMode: 'SIMULATION' });
      try {
        const resp = await fetch('/api/scout/live/demote', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ scoutId: scout.id }),
        });
        const data = await resp.json().catch(() => null);
        if (resp.ok && data?.state) setLiveBridgeState(data.state);
      } catch {}
      showToast(
        'warn',
        `⏹ 已停止「${formatScoutDisplayLabel(scout)}」的实盘跟单并释放实盘席位（已开存量仓位仍受主防爆仓引擎保护）`
      );
    },
    [updateScoutExtraById, showToast]
  );

  const handleSwitchLiveToSim = useCallback(
    async (scout: ScoutAccountConfig) => {
      const extra = proExtrasMap[scout.id];
      const resolvedEx = extra?.boundTrader?.exchange || extra?.uiExchange || (scout.exchange === 'OKX' ? 'OKX' : 'BINANCE');
      const capitalUsdt = resolveScoutVirtualCapitalUsdt(resolvedEx, extra);
      try {
        const resp = await fetch('/api/scout/live/demote', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ scoutId: scout.id }),
        });
        const data = await resp.json().catch(() => null);
        if (resp.ok && data?.state) setLiveBridgeState(data.state);
      } catch {}
      updateScoutExtraById(scout, {
        runMode: 'SIMULATION',
        virtualCapitalUsdt: capitalUsdt,
      });
      copySignalStore.updateScoutPatch(scout.id, { enabled: true });
      showToast(
        'success',
        `已将「${formatScoutDisplayLabel(scout)}」切回【🧪 模拟跟单】（存量实盘仓位仍保留独立防爆仓保护）`
      );
    },
    [proExtrasMap, updateScoutExtraById, showToast]
  );

  const handleUpdateVirtualCapital = useCallback(
    (scout: ScoutAccountConfig, capitalUsdt: number) => {
      const sanitized = Math.max(100, Math.round(capitalUsdt));
      updateScoutExtraById(scout, {
        virtualCapitalUsdt: sanitized,
        virtualCapitalCustomized: true,
      });
      showToast(
        'success',
        `已更新「${formatScoutDisplayLabel(scout)}」模拟初始本金为 ${sanitized.toLocaleString()} USDT`
      );
    },
    [updateScoutExtraById, showToast]
  );

  const handleUnassignScout = useCallback(
    (scout: ScoutAccountConfig) => {
      if (scout.enabled) {
        copySignalEngine.stopScoutWatcher(scout.id, true);
      }
      copySignalEngine.invalidateTargetSnapshotCache(scout.id);
      const extra = proExtrasMap[scout.id];
      const existingTargets = getScoutNormalizedTargets(scout, extra);
      const nextArchive = [
        ...existingTargets.map((t) => buildArchiveRecord(t, 'CLEARED_PLATFORM')),
        ...(scout.archivedFollowTargets || []),
      ].slice(0, 50);

      if (extra?.runMode === 'LIVE') {
        void fetch('/api/scout/live/demote', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ scoutId: scout.id }),
        })
          .then((r) => r.json().catch(() => null))
          .then((d) => {
            if (d?.state) setLiveBridgeState(d.state);
          })
          .catch(() => {});
      }
      copySignalStore.updateScoutPatch(scout.id, {
        enabled: false,
        lockedExchange: null,
        followTargets: [],
        archivedFollowTargets: nextArchive,
        leadPortfolioId: '',
        leadTraderId: '',
        leadTraderName: '',
        leadInfo: undefined,
      });
      updateScoutExtraById(scout, {
        runMode: 'SIMULATION',
        lockedExchange: null,
        followTargets: [],
        leadTraderId: undefined,
        leadTraderName: undefined,
        boundTrader: undefined,
        customOpenParams: undefined,
        virtualCapitalCustomized: false,
      });
      showToast('success', `已解绑「${formatScoutDisplayLabel(scout)}」当前指派的带单员并解除平台锁定`);
    },
    [proExtrasMap, getScoutNormalizedTargets, buildArchiveRecord, updateScoutExtraById, showToast]
  );

  const handleRunModeSwitch = async (mode: 'SIMULATION' | 'LIVE') => {
    if (!activeScout) return;
    const targetScout = activeScout;
    const targetExtra = proExtrasMap[targetScout.id] || activeExtra;
    if (mode === 'SIMULATION') {
      const isTargetCurrentlyLive =
        targetExtra.runMode === 'LIVE' ||
        Boolean(
          liveBridgeState?.graduatedScouts?.some(
            (g) => g.scoutId === targetScout.id && g.active
          )
        );
      if (!isTargetCurrentlyLive) {
        if (targetExtra.runMode !== 'SIMULATION') {
          updateScoutExtraById(targetScout, { runMode: 'SIMULATION' });
        }
        return;
      }
      updateScoutExtraById(targetScout, { runMode: 'SIMULATION' });
      try {
        const resp = await fetch('/api/scout/live/demote', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ scoutId: targetScout.id }),
        });
        const data = await resp.json().catch(() => null);
        if (resp.ok && data?.state) setLiveBridgeState(data.state);
      } catch {}
      showToast(
        'success',
        `已将「${formatScoutDisplayLabel(targetScout)}」切回【模拟沙盒试运行】（存量实盘仓位仍保留独立风控保护）`
      );
      return;
    }

    if (ENABLE_COMMERCIAL_LIMIT && licenseStatus?.isExpired) {
      showToast('error', '当前授权已到期，无法切换为实盘执行，请先续费激活');
      openTierModal('ADVANCED', false);
      return;
    }
    if (ENABLE_COMMERCIAL_LIMIT && maxLiveScouts <= 0) {
      showToast(
        'warn',
        '免费试用版仅支持「模拟沙盒试运行」，升级至普通版 (29U) 及以上即可解锁实盘跟单席位！'
      );
      openTierModal('BASIC', false);
      return;
    }

    if (isGraduating) return;
    setIsGraduating(true);
    try {
      const graduateBundle = buildScoutMonitorSyncBundle(
        [activeScout],
        { [activeScout.id]: { ...activeExtra, runMode: 'LIVE' } },
        storeState.globalConfig.symbolBlacklist || [],
        'LIVE',
        mainControl
      );
      const cfgPayload =
        graduateBundle.taskPayloads[0] ||
        buildScoutTaskPayloadHelper(
          activeScout,
          { ...activeExtra, runMode: 'LIVE' },
          storeState.globalConfig.symbolBlacklist || [],
          'LIVE',
          mainControl
        );
      const resp = await fetch('/api/scout/live/graduate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          config: cfgPayload,
          mainControl: graduateBundle.mainControlWithMeta,
          globalBlacklist: storeState.globalConfig.symbolBlacklist || [],
          simNetRoiPct: sandboxReport.protectedNetRoi,
          startMonitorNow: activeScout.enabled,
        }),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.success) {
        if (data?.state) setLiveBridgeState(data.state);
        showToast('warn', data?.error || '毕业转实盘校验未通过');
        if (resp.status === 403) {
          openTierModal(maxLiveScouts <= 0 ? 'BASIC' : 'ADVANCED', false);
        }
        return;
      }

      updateActiveExtra({ runMode: 'LIVE' });
      if (data.state) setLiveBridgeState(data.state);
      if (data.monitor) setMonitorSnapshot(data.monitor);
      setMonitorSubTab('POSITIONS_TRADES');

      const protectDesc = data.antiLiqEligible
        ? '已开通防爆仓联动保护'
        : '未含防爆仓权限，将仅按基础独立止盈止损执行';
      showToast(
        'success',
        `「${formatScoutDisplayLabel(activeScout)}」已毕业转实盘并继承全部模拟参数（${protectDesc}，剩余实盘席位 ${data.remainingLiveSlots ?? '-'} 路）`
      );
    } catch {
      showToast('error', '毕业转实盘请求失败，请检查后端服务状态');
    } finally {
      setIsGraduating(false);
    }
  };

  const handleApplyPreset = (preset: (typeof BEGINNER_PRESETS)[number]) => {
    if (!activeScout) return;
    updateActiveScout(preset.applyScout);
    updateActiveExtra(preset.applyExtra);
    showToast('success', `已一键套用新手预设包【${preset.title}】参数！`);
  };

  const handleCopyInviteCode = (ex: 'OKX' | 'BINANCE') => {
    const code = (ex === 'OKX' ? referralConfig.okx : referralConfig.binance).inviteCode.trim();
    if (!code) return;
    navigator.clipboard?.writeText(code).catch(() => {});
    setCopiedInvite(ex);
    if (inviteTimerRef.current !== null) {
      window.clearTimeout(inviteTimerRef.current);
    }
    inviteTimerRef.current = window.setTimeout(() => {
      setCopiedInvite((cur) => (cur === ex ? null : cur));
      inviteTimerRef.current = null;
    }, 1500);
  };

  const handleResetSandboxLedger = async () => {
    if (!activeScout || isResettingLedger) return;
    setIsResettingLedger(true);
    try {
      const resp = await fetch('/api/scout/simulation/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scoutId: activeScout.id }),
      });
      const data = await resp.json().catch(() => null);
      if (resp.ok && data?.success) {
        setSimEngineReport(data);
        showToast(
          'success',
          `已清零重置「${formatScoutDisplayLabel(activeScout)}」的双轨模拟沙盒账本`
        );
      }
    } catch {
      showToast('error', '重置模拟账本失败，请稍后重试');
    } finally {
      setIsResettingLedger(false);
    }
  };

  // 单路「验证连接」（复用现有公域/私有验证端点，不影响底层引擎）
  const handleVerifyScoutConnection = useCallback(
    async (scout: ScoutAccountConfig) => {
      const extra = proExtrasMap[scout.id] || DEFAULT_EXTRA_CONFIG;
      const isPublic = extra.connectionMode === 'PUBLIC_DIRECT';
      const uiExchange = extra.uiExchange || (scout.exchange === 'OKX' ? 'OKX' : 'BINANCE');
      const boundDisplay = getBoundLeadTraderDisplay(scout, extra);
      const leadPortfolioId = (
        boundDisplay.leadTraderId ||
        scout.leadPortfolioId ||
        scout.leadTraderId ||
        extra.leadTraderId ||
        extra.boundTrader?.traderId ||
        ''
      ).trim();
      const apiKey = (scout.apiKey || '').trim();
      const apiSecret = (scout.apiSecret || '').trim();
      const passphrase = (scout.passphrase || '').trim();

      if (isPublic) {
        if (!leadPortfolioId) {
          setVerifyStateMap((prev) => ({
            ...prev,
            [scout.id]: {
              testing: false,
              ok: false,
              text: '请先在 ② 筛选与编排区绑定一位带单员后再验证连接',
            },
          }));
          return;
        }
      } else {
        if (!apiKey || !apiSecret || (uiExchange === 'OKX' && !passphrase)) {
          setVerifyStateMap((prev) => ({
            ...prev,
            [scout.id]: {
              testing: false,
              ok: false,
              text: `请先选择或补全 ${uiExchange} 只读小号 API Key / Secret${
                uiExchange === 'OKX' ? ' / Passphrase' : ''
              }`,
            },
          }));
          return;
        }
      }

      setVerifyStateMap((prev) => ({ ...prev, [scout.id]: { testing: true } }));
      const startTime = Date.now();
      try {
        let endpoint = '';
        let method: 'GET' | 'POST' = 'POST';
        let body: string | undefined;

        if (isPublic) {
          if (uiExchange === 'BINANCE') {
            endpoint = '/api/binance/lead-positions';
            body = JSON.stringify({ portfolioId: leadPortfolioId });
          } else {
            endpoint = `/api/scout/traders/okx/${encodeURIComponent(leadPortfolioId)}/positions`;
            method = 'GET';
          }
        } else if (uiExchange === 'OKX') {
          endpoint = '/api/okx/copy-positions';
          body = JSON.stringify({
            apiKey,
            apiSecret,
            passphrase,
            ...(leadPortfolioId ? { leadTraderId: leadPortfolioId } : {}),
          });
        } else {
          endpoint = '/api/binance/copy-positions';
          body = JSON.stringify({ apiKey, apiSecret });
        }

        const res = await resilientFetch(
          endpoint,
          method === 'POST'
            ? {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body,
                timeoutMs: 22000,
                retries: 1,
              }
            : { method: 'GET', timeoutMs: 15000, retries: 2 }
        );
        const data = await res.json().catch(() => null);
        const latencyMs = Date.now() - startTime;

        if (res.ok && data?.success) {
          const rawPosList = Array.isArray(data.positions) ? data.positions : [];
          const posCount = rawPosList.length;
          const respTs = Number(data.timestamp || Date.now());
          const okxProbeTrace = Array.isArray(data.okxProbeTrace)
            ? data.okxProbeTrace.map(String)
            : undefined;
          const rawLead = data.leadInfo;
          const leadInfo: ScoutLeadInfo | undefined =
            rawLead && typeof rawLead === 'object' && rawLead.portfolioId
              ? {
                  portfolioId: String(rawLead.portfolioId),
                  nickname: typeof rawLead.nickname === 'string' ? rawLead.nickname : undefined,
                  positionShow:
                    typeof rawLead.positionShow === 'boolean' ? rawLead.positionShow : undefined,
                }
              : undefined;

          const normalizedDetected = rawPosList
            .filter((item: any) => item && Math.abs(Number(item.positionAmt || 0)) > 0)
            .map((item: any) => ({
              symbol: String(item.symbol || '').toUpperCase(),
              ...(typeof item.instId === 'string' && item.instId ? { instId: item.instId } : {}),
              positionSide: (item.positionSide === 'SHORT' ? 'SHORT' : 'LONG') as 'LONG' | 'SHORT',
              positionAmt: Math.abs(Number(item.positionAmt || 0)),
              ...(Number(item.contracts || 0) > 0 ? { contracts: Number(item.contracts) } : {}),
              entryPrice: Number(item.entryPrice || 0),
              markPrice: Number(item.markPrice || item.entryPrice || 0),
              unRealizedProfit: Number(item.unRealizedProfit || 0),
              ...(Number(item.leverage || 0) > 0 ? { leverage: Number(item.leverage) } : {}),
              ...(item.marginMode === 'ISOLATED' || item.marginMode === 'CROSS'
                ? { marginMode: item.marginMode as 'CROSS' | 'ISOLATED' }
                : {}),
              ...(Number(item.marginUsdt || 0) > 0 ? { marginUsdt: Number(item.marginUsdt) } : {}),
              ...(Number(item.notionalUsdt || 0) > 0 ? { notionalUsdt: Number(item.notionalUsdt) } : {}),
              ...(Number(item.liquidationPrice || 0) > 0
                ? { liquidationPrice: Number(item.liquidationPrice) }
                : {}),
              ...(Number(item.openTime || 0) > 0 ? { openTime: Number(item.openTime) } : {}),
              updateTime: Number(item.updateTime || respTs),
              source: typeof item.source === 'string' ? item.source : undefined,
              ...(item.isPrivacyMasked ? { isPrivacyMasked: true } : {}),
              ...(typeof item.plaintextRestoredFrom === 'string' && item.plaintextRestoredFrom
                ? { plaintextRestoredFrom: item.plaintextRestoredFrom }
                : {}),
            }));

          copySignalStore.updateScoutPatch(scout.id, {
            detectedPositions: normalizedDetected,
            ...(okxProbeTrace ? { okxProbeTrace } : {}),
            lastProbeAt: respTs,
            lastProbeChannel: String(data.channelSource || 'REST'),
            ...(!isPublic && data.accountBalance
              ? {
                  accountBalance: {
                    totalBalance: Number(data.accountBalance.totalBalance || 0),
                    availableMargin: Number(data.accountBalance.availableMargin || 0),
                    usedMargin: Number(data.accountBalance.usedMargin || 0),
                    ...(Number.isFinite(Number(data.accountBalance.fundingBalance))
                      ? { fundingBalance: Number(data.accountBalance.fundingBalance) }
                      : {}),
                    ...(typeof (data.accountBalance.balanceError || data.balanceError) === 'string'
                      ? {
                          balanceError: String(
                            data.accountBalance.balanceError || data.balanceError
                          ),
                        }
                      : {}),
                    balanceUpdatedAt: respTs,
                  },
                }
              : {}),
            ...(leadInfo
              ? {
                  leadInfo,
                  leadTraderId: leadInfo.portfolioId,
                  ...(leadInfo.nickname ? { leadTraderName: leadInfo.nickname } : {}),
                }
              : {}),
          });

          if (data.positionHidden) {
            const warnText = `⚠️ ${data.warning || '该带单员已关闭公开持仓展示，请切换小号只读 API 模式'}`;
            setVerifyStateMap((prev) => ({
              ...prev,
              [scout.id]: { testing: false, ok: false, text: warnText },
            }));
            showToast('warn', warnText);
          } else if (!isPublic && uiExchange === 'BINANCE' && posCount === 0) {
            const copyBal =
              typeof data.copyWalletUsdt === 'number' && Number.isFinite(data.copyWalletUsdt)
                ? data.copyWalletUsdt
                : null;
            const rawWalletErr = data.walletBalanceError || data.binanceCopyDiagnostics?.walletBalanceError;
            const walletErrStr = rawWalletErr
              ? typeof rawWalletErr === 'string'
                ? rawWalletErr
                : `${rawWalletErr.code !== undefined ? `${rawWalletErr.code}: ` : ''}${String(rawWalletErr.msg || '')}`
              : '';
            let okText = `连接通畅 (${latencyMs}ms · 当前识别持仓 0 个)`;
            let toastLevel: 'success' | 'warn' = 'success';
            if (copyBal !== null && copyBal > 0) {
              okText = `连接通畅 (${latencyMs}ms · 跟单子钱包 ${copyBal.toFixed(2)}U，普通合约 0 仓；币安只读 API 不返回跟单子钱包持仓)`;
              toastLevel = 'warn';
            } else if (walletErrStr) {
              okText = `fapi 连接通畅 (${latencyMs}ms · 普通合约 0 仓；跟单子钱包查询受限: ${walletErrStr})`;
              toastLevel = 'warn';
            }
            setVerifyStateMap((prev) => ({
              ...prev,
              [scout.id]: { testing: false, ok: true, text: okText },
            }));
            showToast(toastLevel, `「${formatScoutDisplayLabel(scout)}」${okText}`);
          } else {
            const okText = `连接通畅 (${latencyMs}ms · 当前识别持仓 ${posCount} 个)`;
            setVerifyStateMap((prev) => ({
              ...prev,
              [scout.id]: { testing: false, ok: true, text: okText },
            }));
            showToast('success', `「${formatScoutDisplayLabel(scout)}」${okText}`);
          }
        } else {
          const errText = data?.error || `连接校验失败 (HTTP ${res.status})`;
          setVerifyStateMap((prev) => ({
            ...prev,
            [scout.id]: {
              testing: false,
              ok: false,
              text: errText,
              okxSeenIp: data?.okxSeenIp || null,
              expectedEgressIp: data?.expectedEgressIp || null,
            },
          }));
          showToast('error', `「${formatScoutDisplayLabel(scout)}」验证失败：${errText}`);
        }
      } catch (err: any) {
        const msg = formatFetchErrorMessage(err, '网络请求异常');
        setVerifyStateMap((prev) => ({
          ...prev,
          [scout.id]: { testing: false, ok: false, text: msg },
        }));
        showToast('error', `「${formatScoutDisplayLabel(scout)}」验证异常：${msg}`);
      }
    },
    [proExtrasMap, showToast]
  );

  // 一键批量启动模拟 & 全部暂停
  const handleBatchStartSimulation = useCallback(() => {
    let started = 0;
    let skippedUnbound = 0;
    for (const s of storeState.scouts) {
      const ex = proExtrasMap[s.id] || DEFAULT_EXTRA_CONFIG;
      const runMode: 'SIMULATION' | 'LIVE' = ex.runMode === 'LIVE' ? 'LIVE' : 'SIMULATION';
      if (runMode === 'LIVE') continue;

      const hasBinding = Boolean(
        ex.boundTrader ||
          (s.leadPortfolioId || '').trim() ||
          (ex.connectionMode === 'HIDDEN_API' && s.apiKey.trim() && s.apiSecret.trim())
      );
      if (!hasBinding) {
        skippedUnbound += 1;
        continue;
      }
      if (
        ex.connectionMode === 'HIDDEN_API' &&
        (!s.apiKey.trim() ||
          !s.apiSecret.trim() ||
          (ex.uiExchange === 'OKX' && !(s.passphrase || '').trim()))
      ) {
        skippedUnbound += 1;
        continue;
      }
      if (!s.enabled) {
        copySignalStore.updateScoutPatch(s.id, { enabled: true });
        started += 1;
      }
    }

    if (started > 0) {
      showToast(
        'success',
        `已一键启动 ${started} 路模拟侦察兵（后台已开启错峰防限流队列）${
          skippedUnbound > 0 ? `；另有 ${skippedUnbound} 路未绑定已跳过` : ''
        }`
      );
    } else if (skippedUnbound > 0) {
      showToast('warn', '没有可直接启动的模拟槽位，请先在 ② 筛选与编排区绑定带单员');
    } else {
      showToast('success', '所有已绑定的模拟侦察兵均已在运行中');
    }
  }, [storeState.scouts, proExtrasMap, showToast]);

  const handlePauseAll = useCallback(() => {
    let paused = 0;
    for (const s of storeState.scouts) {
      if (s.enabled) {
        copySignalEngine.stopScoutWatcher(s.id, true);
        paused += 1;
      }
    }
    showToast(
      paused > 0 ? 'warn' : 'success',
      paused > 0 ? `已全部暂停 ${paused} 路正在监听的侦察兵` : '当前没有正在运行的侦察兵'
    );
  }, [storeState.scouts, showToast]);

  const handleEmergencyCloseAllLive = useCallback(async () => {
    try {
      const resp = await fetch('/api/scout/live/emergency-close-all', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.success) {
        showToast('error', data?.error || '紧急全平实盘指令发送失败');
        return;
      }
      if (data.state) setLiveBridgeState(data.state);
      const count = Number(data.closedSlots || 0);
      showToast(
        count > 0 ? 'warn' : 'success',
        count > 0
          ? `🚨 已下发只减仓 (reduceOnly) 紧急全平指令，共平仓 ${count} 个活跃实盘子仓位`
          : '当前无活跃实盘跟单仓位'
      );
    } catch {
      showToast('error', '紧急全平实盘请求失败，请检查后端连接');
    }
  }, [showToast]);

  const handleMinimize = () => {
    if (!allowMinimize) return;
    setIsMinimized(true);
    broadcastScoutMinimized(true);
  };

  const handleRestoreFromMinimized = () => {
    setIsMinimized(false);
    broadcastScoutMinimized(false);
  };

  const handleFullClose = () => {
    setConfirmLiveSwitch(false);
    if (allowMinimize) {
      setIsMinimized(false);
      broadcastScoutMinimized(false);
    }
    onClose();
  };

  const handleToggleGlobalRunMode = () => {
    if (storeState.globalConfig.runMode === 'SIMULATION') {
      setConfirmLiveSwitch((prev) => !prev);
    } else {
      setConfirmLiveSwitch(false);
      copySignalStore.updateGlobalConfig({ runMode: 'SIMULATION' });
      copySignalStore.appendLog({
        scoutName: 'SYSTEM',
        symbol: 'MODE',
        side: 'LONG',
        action: '运行模式切换',
        detail: '已切换为【模拟演练模式】（仅记录虚拟槽位，不向主账号发送实盘订单）',
        level: 'INFO',
      });
      showToast('success', '全局跟单映射已切回【模拟演练模式】');
    }
  };

  const radarScoutSlots = useMemo<RadarScoutSlotOption[]>(
    () =>
      (Array.isArray(storeState?.scouts) ? storeState.scouts : []).map((s) => {
        const ex = proExtrasMap[s.id];
        const mode: 'PUBLIC_DIRECT' | 'HIDDEN_API' = ex
          ? ex.connectionMode
          : s.exchange === 'BINANCE_LEAD' || (!s.apiKey && !s.apiSecret)
            ? 'PUBLIC_DIRECT'
            : 'HIDDEN_API';
        const targets = normalizeFollowTargets(
          {
            ...s,
            followTargets:
              Array.isArray(s.followTargets) && s.followTargets.length > 0
                ? s.followTargets
                : ex?.followTargets,
          },
          ex?.boundTrader
        );
        const activeTargetCount = targets.filter(
          (t) => t.status === 'ACTIVE' || t.status === 'DRAINING_CLOSE_ONLY'
        ).length;
        const lockedExchange = resolveScoutLockedExchange(
          { ...s, followTargets: targets },
          ex?.boundTrader
        );
        const { leadTraderName, leadTraderId } = getBoundLeadTraderDisplay(s, ex);
        return {
          id: s.id,
          name: s.name,
          remark: normalizeScoutRemark(s.remark),
          connectionMode: mode,
          boundTraderName:
            leadTraderName || (leadTraderId ? `ID:${leadTraderId.slice(0, 8)}` : undefined),
          hasApiKey: Boolean(s.apiKey.trim() && s.apiSecret.trim()),
          lockedExchange,
          activeTargetCount,
        };
      }),
    [storeState.scouts, proExtrasMap]
  );

  if (!isOpen && (!allowMinimize || !isMinimized)) return null;

  if (allowMinimize && isMinimized) {
    return (
      <div
        className="fixed bottom-6 right-6 transition-all duration-300 opacity-100 pointer-events-auto"
        style={{ zIndex: 100 }}
        onClick={handleRestoreFromMinimized}
        title="点击展开侦察兵统一控制台"
      >
        <div className="bg-[#0b0e11] border border-slate-700 rounded-lg shadow-2xl p-3 flex items-center gap-3 cursor-pointer hover:border-cyan-500 hover:shadow-cyan-500/20 transition-all">
          <Activity size={20} className="text-cyan-400 animate-pulse" />
          <div className="text-xs font-bold text-white">侦察兵终端运行中</div>
          <Maximize2 size={16} className="text-slate-500" />
        </div>
      </div>
    );
  }

  // 顶部 4 步主导航实时徽章统计
  const safeHubScouts = Array.isArray(storeState?.scouts) ? storeState.scouts : [];
  const totalScoutsCount = safeHubScouts.length;
  const boundScoutsCount = safeHubScouts.filter((s) => {
    const ex = proExtrasMap[s.id];
    const targets = normalizeFollowTargets(
      {
        ...s,
        followTargets:
          Array.isArray(s.followTargets) && s.followTargets.length > 0
            ? s.followTargets
            : ex?.followTargets,
      },
      ex?.boundTrader
    );
    const { leadTraderId, leadTraderName } = getBoundLeadTraderDisplay(s, ex);
    return Boolean(
      targets.some((t) => t.status === 'ACTIVE' || t.status === 'DRAINING_CLOSE_ONLY') ||
        ex?.boundTrader ||
        leadTraderId ||
        leadTraderName ||
        (ex?.connectionMode === 'HIDDEN_API' && (s.apiKey || '').trim())
    );
  }).length;
  const enabledScoutsCount = safeHubScouts.filter((s) => s.enabled).length;
  const simRunningCount = safeHubScouts.filter((s) => {
    const ex = proExtrasMap[s.id];
    const rm = ex?.runMode === 'LIVE' ? 'LIVE' : 'SIMULATION';
    return s.enabled && rm === 'SIMULATION';
  }).length;
  const liveRunningCount =
    liveBridgeState?.usedLiveSlots ??
    safeHubScouts.filter((s) => {
      const ex = proExtrasMap[s.id];
      const rm = ex?.runMode === 'LIVE' ? 'LIVE' : 'SIMULATION';
      return s.enabled && rm === 'LIVE';
    }).length;

  const renderExpiryBanner = () => {
    if (!ENABLE_COMMERCIAL_LIMIT || !licenseStatus) return null;
    if (licenseStatus.isExpired || licenseStatus.reminderLevel === 'EXPIRED') {
      return (
        <div className="px-4 py-2 bg-rose-950/75 border-b border-rose-500/50 flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
          <div className="flex items-center gap-2 text-rose-200">
            <ShieldAlert size={16} className="text-rose-400 shrink-0" />
            <span>
              <strong>【已过期提醒 · 第4阶段】</strong>
              当前【{licenseStatus.tierName}】授权已过期，已停止新增跟单开仓；
              <span className="text-emerald-300 font-semibold">
                已开实盘存量仓位仍受主系统防爆仓引擎保护。
              </span>
            </span>
          </div>
          <button
            type="button"
            onClick={() => openTierModal('ADVANCED', false)}
            className="px-3 py-1 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-bold cursor-pointer"
          >
            立即续费恢复
          </button>
        </div>
      );
    }
    if (licenseStatus.remainingHours <= 24) {
      return (
        <div className="px-4 py-2 bg-orange-950/70 border-b border-orange-500/50 flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
          <div className="flex items-center gap-2 text-orange-200">
            <AlertTriangle size={16} className="text-orange-400 animate-pulse shrink-0" />
            <span>
              <strong>【24小时紧急提醒 · 第3阶段】</strong>
              当前【{licenseStatus.tierName}】仅剩约 {licenseStatus.remainingHours} 小时到期，提前续费自动累加剩余时长！
            </span>
          </div>
          <button
            type="button"
            onClick={() => openTierModal('ADVANCED', false)}
            className="px-3 py-1 rounded-lg bg-orange-600 hover:bg-orange-500 text-white font-bold cursor-pointer"
          >
            抢先续费累加
          </button>
        </div>
      );
    }
    if (licenseStatus.remainingHours <= 48 || licenseStatus.reminderLevel === 'URGENT') {
      return (
        <div className="px-4 py-2 bg-amber-950/60 border-b border-amber-500/45 flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
          <div className="flex items-center gap-2 text-amber-200">
            <AlertTriangle size={16} className="text-amber-400 shrink-0" />
            <span>
              <strong>【48小时预警 · 第2阶段】</strong>
              当前【{licenseStatus.tierName}】剩余 {licenseStatus.remainingDays} 天（约{' '}
              {licenseStatus.remainingHours} 小时），续费可无缝顺延天数。
            </span>
          </div>
          <button
            type="button"
            onClick={() => openTierModal('ADVANCED', false)}
            className="px-3 py-1 rounded-lg bg-amber-600 hover:bg-amber-500 text-white font-bold cursor-pointer"
          >
            立即续费 / 升级
          </button>
        </div>
      );
    }
    if (licenseStatus.remainingDays <= 7 || licenseStatus.reminderLevel === 'WARNING') {
      return (
        <div className="px-4 py-2 bg-indigo-950/55 border-b border-indigo-500/35 flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
          <div className="flex items-center gap-2 text-indigo-200">
            <Crown size={15} className="text-indigo-400 shrink-0" />
            <span>
              <strong>【7天续费提示 · 第1阶段】</strong>
              当前【{licenseStatus.tierName}】将在 {licenseStatus.remainingDays} 天后到期，提前续费自动累加剩余天数不浪费。
            </span>
          </div>
          <button
            type="button"
            onClick={() => openTierModal('ADVANCED', false)}
            className="px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-bold cursor-pointer"
          >
            查看续费方案
          </button>
        </div>
      );
    }
    return null;
  };

  const hasLeadOrApi = activeScout
    ? Boolean(
        activeExtra.boundTrader ||
          (activeScout.leadPortfolioId || '').trim() ||
          (activeExtra.connectionMode === 'HIDDEN_API' && (activeScout.apiKey || '').trim())
      )
    : false;
  const missingHiddenApi = activeScout
    ? activeExtra.connectionMode === 'HIDDEN_API' &&
      (!activeScout.apiKey.trim() ||
        !activeScout.apiSecret.trim() ||
        (activeExtra.uiExchange === 'OKX' && !(activeScout.passphrase || '').trim()))
    : false;

  const handleMasterToggleRun = () => {
    if (!activeScout) return;
    if (activeScout.enabled) {
      copySignalEngine.stopScoutWatcher(activeScout.id, true);
      showToast('warn', `已暂停侦察兵「${formatScoutDisplayLabel(activeScout)}」的监听任务`);
      return;
    }
    if (!hasLeadOrApi) {
      setActiveZone('selection');
      showToast('warn', '请先在 ② 筛选与编排区选择一位带单员（或在 ③ 填写小号只读 API）再启动！');
      return;
    }
    if (missingHiddenApi) {
      setActiveZone('execution');
      showToast('warn', '请先在 ③ 策略与执行区选择或补全小号只读 API 密钥后再启动！');
      return;
    }
    updateActiveScout({ enabled: true });
    showToast('success', `侦察兵「${formatScoutDisplayLabel(activeScout)}」已启动后台盯盘！`);
  };

  return (
    <div className="fixed inset-0 z-[10010] bg-slate-950/85 backdrop-blur-md flex items-center justify-center p-2 sm:p-4 animate-in fade-in duration-150">
      <div className="w-full max-w-[1340px] h-[94vh] bg-slate-900 border border-slate-700/80 rounded-2xl shadow-2xl flex flex-col overflow-hidden text-slate-200">
        {/* 顶部工作台标题栏 */}
        <div className="px-4 sm:px-5 py-3 bg-slate-950 border-b border-slate-800 flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-cyan-500/15 border border-cyan-500/35 flex items-center justify-center text-cyan-400 shrink-0">
              <Activity size={18} />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h1 className="text-sm sm:text-base font-black text-white tracking-tight truncate">
                  侦察兵智能跟单量化工作台
                </h1>
                {activeScout && (
                  <span className="px-2 py-0.5 rounded-lg bg-indigo-500/20 border border-indigo-400/40 text-indigo-200 text-[11px] font-bold">
                    当前焦点：{formatScoutDisplayLabel(activeScout)}
                    {(() => {
                      const { leadTraderName } = getBoundLeadTraderDisplay(
                        activeScout,
                        activeExtra
                      );
                      return leadTraderName ? ` · ${leadTraderName}` : '';
                    })()}
                  </span>
                )}
              </div>
              <p className="text-[11px] text-slate-400 truncate mt-0.5">
                ① 账户与基建 → ② 筛选与编排 → ③ 策略与执行 → ④ 战报与监控（多路独立记账 · 非对称防爆仓）
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {!ENABLE_COMMERCIAL_LIMIT ? (
              <div className="px-3 py-1.5 rounded-xl bg-emerald-950/50 border border-emerald-500/40 flex items-center gap-2 text-xs">
                <Crown size={14} className="text-emerald-400 shrink-0" />
                <span className="font-bold text-emerald-200">内测全功能放行</span>
                <span className="text-slate-500">·</span>
                <span className="font-mono font-bold text-emerald-400">1~8 路全通道开放</span>
              </div>
            ) : (
              licenseStatus && (
                <div className="px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-700/80 flex items-center gap-2 text-xs">
                  <Crown size={14} className="text-amber-400 shrink-0" />
                  <span className="font-bold text-white">{licenseStatus.tierName}</span>
                  <span className="text-slate-600">·</span>
                  <span
                    className={`font-mono font-bold ${
                      licenseStatus.isExpired ? 'text-rose-400' : 'text-emerald-400'
                    }`}
                  >
                    {licenseStatus.isExpired ? '已到期' : `剩余 ${licenseStatus.remainingDays} 天`}
                  </span>
                </div>
              )
            )}

            <button
              type="button"
              onClick={() => openTierModal('ADVANCED', false)}
              className="px-3.5 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-500 text-xs font-black text-white flex items-center gap-1 shadow-md shadow-amber-950/40 transition-colors cursor-pointer"
            >
              ⚡ 升级/激活
            </button>

            {allowMinimize && (
              <button
                type="button"
                onClick={handleMinimize}
                title="最小化至主页面右下角后台运行"
                className="px-2.5 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-bold text-slate-300 flex items-center gap-1 cursor-pointer"
              >
                <Minus size={14} />
                <span className="hidden sm:inline">最小化</span>
              </button>
            )}

            <button
              type="button"
              onClick={handleFullClose}
              className="p-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-white cursor-pointer transition-colors"
              title="关闭"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        {/* 4 阶段到期提醒横幅 */}
        {renderExpiryBanner()}

        {/* =================================================================== */}
        {/* 顶部 4 步横向主导航栏                                                 */}
        {/* =================================================================== */}
        <div className="px-4 sm:px-5 py-2.5 bg-[#0b111e] border-b border-slate-800 flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2 flex-wrap">
            {/* ① 账户与基建 */}
            <button
              type="button"
              onClick={() => setActiveZone('infra')}
              className={`px-3.5 py-2 rounded-xl text-xs font-black flex items-center gap-2 border transition-all cursor-pointer ${
                activeZone === 'infra'
                  ? 'bg-gradient-to-r from-cyan-600/30 to-indigo-600/30 border-cyan-400 text-white shadow'
                  : 'bg-slate-900/90 border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-700'
              }`}
            >
              <Settings2 size={14} className="text-cyan-400 shrink-0" />
              <span>① 账户与基建</span>
              <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-slate-950/80 text-cyan-300 font-mono font-normal">
                侦察兵 {totalScoutsCount}/8
              </span>
            </button>

            {/* ② 筛选与编排 */}
            <button
              type="button"
              onClick={() => setActiveZone('selection')}
              className={`px-3.5 py-2 rounded-xl text-xs font-black flex items-center gap-2 border transition-all cursor-pointer ${
                activeZone === 'selection'
                  ? 'bg-gradient-to-r from-indigo-600/30 to-cyan-600/30 border-indigo-400 text-white shadow'
                  : 'bg-slate-900/90 border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-700'
              }`}
            >
              <Compass size={14} className="text-indigo-400 shrink-0" />
              <span>② 筛选与编排</span>
              <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-slate-950/80 text-cyan-300 font-mono font-normal">
                已绑 {boundScoutsCount}/{totalScoutsCount}
              </span>
            </button>

            {/* ③ 策略与执行 */}
            <button
              type="button"
              onClick={() => setActiveZone('execution')}
              className={`px-3.5 py-2 rounded-xl text-xs font-black flex items-center gap-2 border transition-all cursor-pointer ${
                activeZone === 'execution'
                  ? 'bg-gradient-to-r from-amber-600/25 to-emerald-600/25 border-amber-400 text-white shadow'
                  : 'bg-slate-900/90 border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-700'
              }`}
            >
              <Sliders size={14} className="text-amber-400 shrink-0" />
              <span>③ 策略与执行</span>
              <span
                className={`text-[10px] px-1.5 py-0.5 rounded-md font-mono font-normal ${
                  enabledScoutsCount > 0
                    ? 'bg-emerald-500/20 text-emerald-300'
                    : 'bg-slate-950/80 text-slate-400'
                }`}
              >
                运行 {enabledScoutsCount} 路
              </span>
            </button>

            {/* ④ 战报与监控 */}
            <button
              type="button"
              onClick={() => setActiveZone('monitor')}
              className={`px-3.5 py-2 rounded-xl text-xs font-black flex items-center gap-2 border transition-all cursor-pointer ${
                activeZone === 'monitor'
                  ? 'bg-gradient-to-r from-emerald-600/30 to-cyan-600/30 border-emerald-400 text-white shadow'
                  : 'bg-slate-900/90 border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-700'
              }`}
            >
              <BarChart3 size={14} className="text-emerald-400 shrink-0" />
              <span>④ 战报与监控</span>
              <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-slate-950/80 text-slate-300 font-mono font-normal">
                模拟 {simRunningCount} · 实盘 {liveRunningCount}
              </span>
            </button>
          </div>

          <button
            type="button"
            onClick={handleToggleGlobalRunMode}
            className={`px-3 py-1.5 rounded-xl text-xs font-bold border transition-all cursor-pointer whitespace-nowrap shrink-0 ${
              storeState.globalConfig.runMode === 'LIVE'
                ? 'bg-emerald-600/20 border-emerald-400/70 text-emerald-300 hover:bg-emerald-600/30'
                : 'bg-amber-500/15 border-amber-400/60 text-amber-300 hover:bg-amber-500/25'
            }`}
            title="切换全局跟单映射运行模式（模拟演练 / 实盘映射）"
          >
            {storeState.globalConfig.runMode === 'LIVE'
              ? '🟢 全局实盘模式（点此切回模拟）'
              : '🟡 全局模拟演练（点此切入实盘）'}
          </button>
        </div>

        {/* 切换全局实盘二次确认条 */}
        {confirmLiveSwitch && storeState.globalConfig.runMode === 'SIMULATION' && (
          <div className="mx-5 mt-3 p-3 rounded-xl bg-rose-950/60 border border-rose-500/50 flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
            <span className="text-rose-200 font-bold">
              ⚠️ 确认将全局映射模式切换为【实盘模式】？开启后将使用 ① 区执行主账户真实保证金自动跟单。
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setConfirmLiveSwitch(false)}
                className="px-3 py-1 rounded-lg bg-slate-800 text-slate-300 font-bold cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => {
                  setConfirmLiveSwitch(false);
                  copySignalStore.updateGlobalConfig({ runMode: 'LIVE' });
                  showToast('success', '已开启全局实盘映射模式');
                }}
                className="px-3 py-1 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-black cursor-pointer"
              >
                确认切换实盘
              </button>
            </div>
          </div>
        )}

        {monitorSyncError && (
          <div className="mx-5 mt-3 shrink-0">
            <div className="px-4 py-2 rounded-xl border bg-rose-950/60 border-rose-500/50 text-rose-200 text-xs font-bold flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <AlertTriangle size={15} className="text-rose-400 shrink-0" />
                <span>后台采集同步异常：{monitorSyncError}</span>
              </div>
              <button
                type="button"
                onClick={() => {
                  void syncTasksToBackend(false, { manual: true });
                  void fetchMonitorAndSimReport(selectedScoutIdRef.current, { manual: true });
                }}
                className="px-2.5 py-1 rounded-lg bg-rose-600/40 hover:bg-rose-600/60 text-white font-bold cursor-pointer"
              >
                重试同步
              </button>
            </div>
          </div>
        )}

        {/* Toast Feedback */}
        {toast && (
          <div className="mx-5 mt-3 shrink-0 space-y-1.5">
            <div
              className={`px-4 py-2 rounded-xl border text-xs font-bold flex items-center gap-2 ${
                toast.type === 'success'
                  ? 'bg-emerald-950/60 border-emerald-500/50 text-emerald-200'
                  : toast.type === 'warn'
                    ? 'bg-amber-950/60 border-amber-500/50 text-amber-200'
                    : 'bg-rose-950/60 border-rose-500/50 text-rose-200'
              }`}
            >
              {toast.type === 'success' ? (
                <CheckCircle2 size={15} className="text-emerald-400 shrink-0" />
              ) : (
                <AlertTriangle size={15} className="text-amber-400 shrink-0" />
              )}
              <span>{toast.text}</span>
            </div>
            {toast.type === 'error' && (
              <OkxWhitelistIpAlert
                variant="compact"
                errorText={toast.text}
                onCopied={(ip) => showToast('success', `已复制 IP：${ip}`)}
              />
            )}
          </div>
        )}

        {/* =================================================================== */}
        {/* 4 个独立工作流分区视图                                                */}
        {/* =================================================================== */}
        {activeZone === 'infra' && (
          <ScoutInfraZone
            systemSettings={systemSettings}
            onUpdateSystemSetting={onUpdateSystemSetting}
            storeState={storeState}
            proExtrasMap={proExtrasMap}
            maxSimScouts={maxSimScouts}
            leadTraderMode={leadTraderMode}
            onUpdateLeadTraderMode={handleUpdateLeadTraderMode}
            monitorSnapshot={monitorSnapshot}
            referralConfig={referralConfig}
            copiedInvite={copiedInvite}
            onCopyInviteCode={handleCopyInviteCode}
            onAddScout={handleAddScout}
            onRemoveScout={handleRemoveScout}
            onSwitchScoutChannel={handleSwitchScoutChannel}
            onSaveScoutReadOnlyApi={handleSaveScoutReadOnlyApi}
            onGoToSelectionZone={(scoutId) => {
              if (scoutId) setSelectedScoutId(scoutId);
              setActiveZone('selection');
            }}
            onBackupImported={handleBackupImported}
            onNavigateToLeadDashboard={() => {
              setActiveZone('monitor');
              setMonitorSubTab('MY_LEAD_TRADER');
            }}
            showToast={showToast}
          />
        )}

        {activeZone === 'selection' && activeScout && (
          <ScoutSelectionZone
            storeState={storeState}
            proExtrasMap={proExtrasMap}
            activeScout={activeScout}
            activeExtra={activeExtra}
            monitorSnapshot={monitorSnapshot}
            maxSimScouts={maxSimScouts}
            globalOpenParams={globalOpenParams}
            mainControl={mainControl}
            systemSettings={systemSettings}
            licenseStatus={licenseStatus}
            antiLiqUnlocked={antiLiqUnlocked}
            isGraduating={isGraduating}
            onSelectScoutId={setSelectedScoutId}
            onOpenSearchModal={(initialTab = 'DISCOVERY') => {
              setSearchAssignmentIntent({ mode: 'DEFAULT' });
              setSearchModalInitialTab(initialTab);
              setSearchModalOpen(true);
            }}
            onGoToInfraZone={() => setActiveZone('infra')}
            onGoToExecutionZone={() => setActiveZone('execution')}
            onOpenTierModal={openTierModal}
            onSaveGlobalOpenParams={handleSaveGlobalOpenParams}
            onSaveMainControl={handleSaveMainControl}
            onSaveScoutOpenParams={handleSaveScoutOpenParams}
            onStartSimulation={handleStartSimulation}
            onPauseSimulation={handlePauseSimulation}
            onConfirmStartLive={handleConfirmStartLive}
            onStopLive={(scout) => void handleStopLive(scout)}
            onSwitchLiveToSim={handleSwitchLiveToSim}
            onUpdateVirtualCapital={handleUpdateVirtualCapital}
            onUnassignScout={handleUnassignScout}
            onOpenAddTargetModal={(scoutId) => {
              setSelectedScoutId(scoutId);
              setSearchAssignmentIntent({ mode: 'ADD', scoutId });
              setSearchModalInitialTab('DISCOVERY');
              setSearchModalOpen(true);
            }}
            onOpenSwitchTargetModal={(scoutId, replacingTargetId) => {
              setSelectedScoutId(scoutId);
              setSearchAssignmentIntent({ mode: 'SWITCH', scoutId, replacingTargetId });
              setSearchModalInitialTab('DISCOVERY');
              setSearchModalOpen(true);
            }}
            onStopFollowTarget={handleStopFollowTarget}
            onDrainFollowTarget={handleDrainFollowTarget}
            onClearScoutPlatformTargets={handleClearScoutPlatformTargets}
            onUpsertFollowTarget={handleUpsertFollowTarget}
            onVerifyPrivateFollowTarget={handleVerifyPrivateFollowTarget}
            onUpdateScoutSameSymbolMode={handleUpdateScoutSameSymbolMode}
            onUpdateScoutCooperationMode={handleUpdateScoutCooperationMode}
            liveBridgeState={liveBridgeState}
            simEngineReport={simEngineReport}
            getMarkPrice={getMarkPrice}
            onShowToast={showToast}
            onRetrySync={() => {
              void syncTasksToBackend(true, { manual: true });
              void fetchMonitorAndSimReport(selectedScoutIdRef.current, { manual: true });
            }}
            readOnlyPool={readOnlyPool}
            activeMonitorTask={activeMonitorTask}
            maxHiddenReadOnlyScouts={maxHiddenReadOnlyScouts}
            hiddenApiScoutCount={hiddenApiScoutCount}
            onConnectionModeSwitch={handleConnectionModeSwitch}
            onSelectPoolAccount={handleSelectPoolAccountById}
            onExchangeSwitch={handleExchangeSwitch}
            updateActiveScout={updateActiveScout}
            activeScoutIndex={activeScoutIndex}
            activeRunMode={activeRunMode}
            onBatchStartSimulation={handleBatchStartSimulation}
            onPauseAll={handlePauseAll}
            onApplyPreset={handleApplyPreset}
            updateActiveExtra={updateActiveExtra}
            activeLiveSlotsCount={
              Array.isArray(liveBridgeState?.activeSlots) ? liveBridgeState.activeSlots.length : 0
            }
            onEmergencyCloseAllLive={handleEmergencyCloseAllLive}
          />
        )}

        {activeZone === 'execution' && activeScout && (
          <ScoutExecutionZone
            storeState={storeState}
            proExtrasMap={proExtrasMap}
            activeScout={activeScout}
            activeScoutIndex={activeScoutIndex}
            activeExtra={activeExtra}
            readOnlyPool={readOnlyPool}
            activeMonitorTask={activeMonitorTask}
            monitorSnapshot={monitorSnapshot}
            activeRunMode={activeRunMode}
            licenseStatus={licenseStatus}
            maxHiddenReadOnlyScouts={maxHiddenReadOnlyScouts}
            hiddenApiScoutCount={hiddenApiScoutCount}
            antiLiqUnlocked={antiLiqUnlocked}
            verifyState={verifyStateMap[activeScout.id]}
            onSelectScoutId={setSelectedScoutId}
            onBatchStartSimulation={handleBatchStartSimulation}
            onPauseAll={handlePauseAll}
            onConnectionModeSwitch={handleConnectionModeSwitch}
            onSelectPoolAccount={handleSelectPoolAccountById}
            onExchangeSwitch={handleExchangeSwitch}
            onApplyPreset={handleApplyPreset}
            onVerifyConnection={(scout) => void handleVerifyScoutConnection(scout)}
            onToggleRun={handleMasterToggleRun}
            updateActiveScout={updateActiveScout}
            updateActiveExtra={updateActiveExtra}
            onOpenTierModal={openTierModal}
            onGoToInfraZone={() => setActiveZone('infra')}
            onGoToSelectionZone={() => setActiveZone('selection')}
            activeLiveSlotsCount={
              Array.isArray(liveBridgeState?.activeSlots) ? liveBridgeState.activeSlots.length : 0
            }
            onEmergencyCloseAllLive={handleEmergencyCloseAllLive}
            liveBridgeState={liveBridgeState}
            simEngineReport={simEngineReport}
            getMarkPrice={getMarkPrice}
            activePositions={activePositions}
            activeTradeLogs={activeTradeLogs}
            realPrices={realPrices}
            onShowToast={showToast}
            systemSettings={systemSettings}
            onUpdateSystemSetting={onUpdateSystemSetting}
            mainControl={mainControl}
            onSaveMainControl={handleSaveMainControl}
            mainScoutSignalSource={mainControl.mainScoutSignalSource ?? 'LIVE_ONLY'}
            onChangeMainScoutSignalSource={(mode) => {
              const saved = saveMainAccountControl(
                {
                  ...mainControl,
                  mainScoutSignalSource: mode,
                },
                instanceId
              );
              setMainControl(saved);
              showToast(
                'success',
                mode === 'SIMULATION_ONLY'
                  ? '主账号信号源已切换为【仅侦察兵模拟数据】（未改动主账号模式或 ② 区侦察兵状态）'
                  : '主账号信号源已切换为【仅侦察兵实盘跟单数据】（未改动主账号模式或 ② 区侦察兵状态）'
              );
            }}
            mainSimAllowedScoutIds={mainControl.mainSimAllowedScoutIds ?? []}
            mainLiveAllowedScoutIds={mainControl.mainLiveAllowedScoutIds ?? []}
            onChangeMainAllowedScoutIds={(mode, scoutIds) => {
              const safeScoutIds = Array.isArray(scoutIds) ? scoutIds : [];
              const key = mode === 'LIVE' ? 'mainLiveAllowedScoutIds' : 'mainSimAllowedScoutIds';
              const saved = saveMainAccountControl(
                {
                  ...mainControl,
                  [key]: safeScoutIds,
                },
                instanceId
              );
              setMainControl(saved);
              const modeLabel = mode === 'LIVE' ? '主账号实盘' : '主账号模拟';
              showToast(
                'success',
                safeScoutIds.length === 0
                  ? `${modeLabel}已恢复为【默认跟随全部侦察兵】（未暂停任何侦察兵）`
                  : `${modeLabel}已指定仅跟随勾选的 ${safeScoutIds.length} 个侦察兵（其他侦察兵继续正常运行，不暂停）`
              );
            }}
            mainSimScoutTypeMode={mainControl.mainSimScoutTypeMode ?? 'SINGLE'}
            mainLiveScoutTypeMode={mainControl.mainLiveScoutTypeMode ?? 'SINGLE'}
            onChangeMainScoutTypeMode={(mode, typeMode) => {
              const key = mode === 'LIVE' ? 'mainLiveScoutTypeMode' : 'mainSimScoutTypeMode';
              const saved = saveMainAccountControl(
                {
                  ...mainControl,
                  [key]: typeMode,
                },
                instanceId
              );
              setMainControl(saved);
            }}
            onRetrySync={() => {
              void syncTasksToBackend(true, { manual: true });
              void fetchMonitorAndSimReport(selectedScoutIdRef.current, { manual: true });
            }}
          />
        )}

        {activeZone === 'monitor' && activeScout && (
          <ScoutReportMonitorZone
            storeState={storeState}
            proExtrasMap={proExtrasMap}
            activeScout={activeScout}
            activeExtra={activeExtra}
            activeRunMode={activeRunMode}
            simEngineReport={simEngineReport}
            monitorSnapshot={monitorSnapshot}
            liveBridgeState={liveBridgeState}
            sandboxReport={sandboxReport}
            activeMonitorTask={activeMonitorTask}
            activeRejectedReason={activeRejectedReason}
            maxSimScouts={maxSimScouts}
            maxLiveScouts={maxLiveScouts}
            antiLiqUnlocked={antiLiqUnlocked}
            isGraduating={isGraduating}
            isResettingLedger={isResettingLedger}
            subTab={monitorSubTab}
            onChangeSubTab={setMonitorSubTab}
            leadTraderMode={leadTraderMode}
            systemSettings={systemSettings}
            getMarkPrice={getMarkPrice}
            monitorSyncError={monitorSyncError}
            onRetrySync={() => {
              void syncTasksToBackend(true, { manual: true });
              void fetchMonitorAndSimReport(selectedScoutIdRef.current, { manual: true });
            }}
            onSelectScoutId={setSelectedScoutId}
            onRunModeSwitch={handleRunModeSwitch}
            onResetSandboxLedger={handleResetSandboxLedger}
            onGoToInfraZone={() => setActiveZone('infra')}
          />
        )}

        {/* 底部常驻主控条 */}
        {activeScout && (
          <div className="px-4 sm:px-5 py-2.5 bg-slate-950 border-t border-slate-800 flex flex-wrap items-center justify-between gap-3 shrink-0">
            <div className="flex flex-wrap items-center gap-2 text-xs min-w-0">
              {activeScout.enabled ? (
                <span className="text-emerald-300 font-bold truncate">
                  🟢 「{formatScoutDisplayLabel(activeScout)}」正在后台运行中（{activeRunMode === 'LIVE' ? '实盘' : '模拟沙盒'}）
                </span>
              ) : !hasLeadOrApi ? (
                <span className="text-amber-300 font-bold truncate">
                  ⚠️ 请先在 ② 筛选与编排区绑定一位带单员（或在 ③ 选择只读小号）
                </span>
              ) : missingHiddenApi ? (
                <span className="text-amber-300 font-bold truncate">
                  ⚠️ 请先在 ③ 策略与执行区选择或补全只读小号 API 密钥
                </span>
              ) : (
                <span className="text-emerald-300 font-bold truncate">
                  ✅ 「{formatScoutDisplayLabel(activeScout)}」就绪，可随时启动或进入 ④ 查看双轨战报（{activeRunMode === 'LIVE' ? '实盘' : '模拟沙盒'}）
                </span>
              )}

              {activeExtra.connectionMode === 'HIDDEN_API' &&
                (activeScout.enabled ||
                  activeMonitorTask?.channelMode === 'AUTH_ERROR' ||
                  activeMonitorTask?.lowBalanceWarning) &&
                (() => {
                  const ch = resolveHiddenApiChannelDisplay(
                    activeMonitorTask,
                    activeScout.enabled
                  );
                  return (
                    <>
                      <span
                        className={`px-2 py-0.5 rounded-md border text-[11px] font-bold shrink-0 ${
                          ch.tone === 'WS'
                            ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
                            : ch.tone === 'ERROR'
                              ? 'bg-rose-500/15 text-rose-300 border-rose-500/40'
                              : 'bg-amber-500/15 text-amber-300 border-amber-500/35'
                        }`}
                      >
                        {ch.badgeText}
                        {ch.timestampText ? ` · ${ch.timestampText}` : ''}
                      </span>
                      {ch.lowBalanceWarning && (
                        <span className="px-2 py-0.5 rounded-md border border-amber-500/45 bg-amber-950/60 text-amber-300 text-[11px] font-bold shrink-0">
                          ⚠️ 小号缓冲金偏低（{ch.availableUsdt?.toFixed(2) ?? '--'} USDT）
                        </span>
                      )}
                    </>
                  );
                })()}
            </div>

            <button
              type="button"
              onClick={handleMasterToggleRun}
              className={`px-5 py-2 rounded-xl text-xs sm:text-sm font-black flex items-center gap-2 shrink-0 shadow-lg transition-all cursor-pointer ${
                activeScout.enabled
                  ? 'bg-amber-600 hover:bg-amber-500 text-white shadow-amber-950/50'
                  : 'bg-gradient-to-r from-emerald-600 to-cyan-600 hover:from-emerald-500 hover:to-cyan-500 text-white shadow-emerald-950/50'
              }`}
            >
              {activeScout.enabled ? (
                <>
                  <Pause size={15} /> ⏸️ 暂停「{formatScoutDisplayLabel(activeScout)}」
                </>
              ) : (
                <>
                  <Play size={15} /> ▶️ 启动「{formatScoutDisplayLabel(activeScout)}」
                </>
              )}
            </button>
          </div>
        )}
      </div>

      {/* Shared Sub-Modals */}
      <LeadTraderSearchModal
        isOpen={searchModalOpen}
        onClose={() => {
          setSearchModalOpen(false);
          setSearchAssignmentIntent({ mode: 'DEFAULT' });
        }}
        initialExchange={activeExtra.uiExchange}
        initialViewTab={searchModalInitialTab}
        assignmentIntent={searchAssignmentIntent}
        onSelectTrader={handleSelectLeadTrader}
        onVerifyPrivateFollow={(scoutId, trader, inviteCode) => {
          const targetScout =
            storeState.scouts.find((s) => s.id === scoutId) || activeScout;
          if (!targetScout) return Promise.resolve(null);
          return handleVerifyPrivateFollowTarget(targetScout, {
            traderId: trader.traderId,
            nickname: trader.nickname,
            exchange: trader.exchange,
            inviteCode,
            isPrivate: Boolean(trader.isPrivate || inviteCode),
            isPositionPublic: trader.isPositionPublic,
          });
        }}
        scoutSlots={radarScoutSlots}
        selectedScoutId={
          searchAssignmentIntent.mode !== 'DEFAULT' && searchAssignmentIntent.scoutId
            ? searchAssignmentIntent.scoutId
            : activeScout?.id
        }
        onNavigateToInfra={(scoutId) => {
          if (scoutId) setSelectedScoutId(scoutId);
          setActiveZone('infra');
        }}
      />

      {/* 跨平台冲突硬拦截确认弹窗 */}
      {platformConflictModal && (
        <div className="fixed inset-0 z-[10065] bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-2xl bg-slate-900 border border-rose-500/60 shadow-2xl p-5 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-rose-500/20 border border-rose-500/40 flex items-center justify-center text-rose-300 shrink-0">
                  <ShieldAlert size={18} />
                </div>
                <div>
                  <h3 className="text-sm font-black text-white">跨平台跟单冲突拦截</h3>
                  <p className="text-[11px] text-rose-300 mt-0.5">
                    一个侦察兵同一时间仅允许锁定单一交易所平台
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setPlatformConflictModal(null)}
                className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-white cursor-pointer"
              >
                <X size={14} />
              </button>
            </div>

            {(() => {
              const curLabel =
                platformConflictModal.currentLockedExchange === 'OKX' ? '欧易 (OKX)' : '币安 (BINANCE)';
              const nextLabel =
                platformConflictModal.trader.exchange === 'OKX' ? '欧易 (OKX)' : '币安 (BINANCE)';
              const targetScout = storeState.scouts.find(
                (s) => s.id === platformConflictModal.scoutId
              );
              return (
                <>
                  <div className="p-3 rounded-xl bg-slate-950/80 border border-slate-800 text-xs text-slate-300 space-y-1.5 leading-relaxed">
                    <p>
                      目标槽位{' '}
                      <strong className="text-cyan-300">
                        {formatScoutDisplayLabel(targetScout)}
                      </strong>{' '}
                      当前已锁定跟单{' '}
                      <strong className="text-amber-300">{curLabel}</strong> 平台带单员；您本次选择的{' '}
                      <strong className="text-white">【{platformConflictModal.trader.nickname}】</strong>{' '}
                      属于 <strong className="text-sky-300">{nextLabel}</strong>。
                    </p>
                    {platformConflictModal.openPositionsCount > 0 && (
                      <p className="text-[11px] text-amber-300 font-bold">
                        ⚠️ 提示：当前槽位仍有 {platformConflictModal.openPositionsCount} 笔在途跟单持仓。若清空切换将终止旧带单员监控并清理其快照缓存；建议新建专属侦察兵保留原平台跟单。
                      </p>
                    )}
                  </div>

                  <div className="space-y-2">
                    <button
                      type="button"
                      onClick={() => {
                        if (!targetScout) return;
                        commitBindTraderToScout(targetScout, platformConflictModal.trader, {
                          action: 'SWITCH',
                          forceClearPlatform: true,
                          keepOldDraining: false,
                        });
                        setPlatformConflictModal(null);
                      }}
                      className="w-full py-2.5 px-3 rounded-xl bg-rose-600/90 hover:bg-rose-500 text-white text-xs font-black transition-colors cursor-pointer text-left flex items-center justify-between"
                    >
                      <span>
                        1. 清空当前{platformConflictModal.currentLockedExchange === 'OKX' ? '欧易' : '币安'}带单后切换{platformConflictModal.trader.exchange === 'OKX' ? '欧易' : '币安'}
                      </span>
                      <span className="text-[10px] font-normal text-rose-100">立即切换平台</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => handleCreatePlatformExclusiveScout(platformConflictModal.trader)}
                      className="w-full py-2.5 px-3 rounded-xl bg-cyan-600/90 hover:bg-cyan-500 text-white text-xs font-black transition-colors cursor-pointer text-left flex items-center justify-between"
                    >
                      <span>
                        2. 新建一个{platformConflictModal.trader.exchange === 'OKX' ? '欧易' : '币安'}专属侦察兵
                      </span>
                      <span className="text-[10px] font-normal text-cyan-100">互不干扰（推荐）</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setPlatformConflictModal(null)}
                      className="w-full py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-bold cursor-pointer"
                    >
                      取消
                    </button>
                  </div>
                </>
              );
            })()}
          </div>
        </div>
      )}

      {/* 默认绑定入口检测到同平台已有带单员：询问「切换」或「同平台追加」 */}
      {switchOrAddModal && (
        <div className="fixed inset-0 z-[10065] bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-2xl bg-slate-900 border border-indigo-500/60 shadow-2xl p-5 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-black text-white">当前侦察兵已挂载带单员</h3>
                <p className="text-[11px] text-indigo-300 mt-0.5">
                  请选择将【{switchOrAddModal.trader.nickname}】作为同平台新增，还是替换已有带单员
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSwitchOrAddModal(null)}
                className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-white cursor-pointer"
              >
                <X size={14} />
              </button>
            </div>

            <div className="p-3 rounded-xl bg-slate-950/80 border border-slate-800 text-xs text-slate-300 space-y-1">
              <div>
                当前已挂载（{Array.isArray(switchOrAddModal.existingTargets) ? switchOrAddModal.existingTargets.length : 0} 位）：{' '}
                <strong className="text-white">
                  {(Array.isArray(switchOrAddModal.existingTargets) ? switchOrAddModal.existingTargets : []).map((t) => t.nickname).join('、')}
                </strong>
              </div>
              <div className="text-[11px] text-slate-400">
                新带单员【{switchOrAddModal.trader.nickname}】与当前槽位同属{' '}
                <span className="font-mono text-cyan-300">{switchOrAddModal.trader.exchange}</span>，可直接同平台多带单并行独立跟单。
              </div>
            </div>

            <div className="space-y-2">
              <button
                type="button"
                onClick={() => {
                  const scout = storeState.scouts.find((s) => s.id === switchOrAddModal.scoutId);
                  if (!scout) return;
                  commitBindTraderToScout(scout, switchOrAddModal.trader, { action: 'ADD' });
                  setSwitchOrAddModal(null);
                }}
                className="w-full py-2.5 px-3 rounded-xl bg-emerald-600/90 hover:bg-emerald-500 text-white text-xs font-black transition-colors cursor-pointer text-left flex items-center justify-between"
              >
                <span>+ 增加带单员（同平台多跟单并行独立）</span>
                <span className="text-[10px] font-normal text-emerald-100">保留原持仓与快照</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  const scout = storeState.scouts.find((s) => s.id === switchOrAddModal.scoutId);
                  if (!scout) return;
                  const payload = switchOrAddModal;
                  setSwitchOrAddModal(null);
                  if (payload.openPositionsCount > 0) {
                    setSwitchDrainConfirmModal({
                      trader: payload.trader,
                      scoutId: payload.scoutId,
                      targetsToReplace: payload.existingTargets,
                      openPositionsCount: payload.openPositionsCount,
                    });
                  } else {
                    commitBindTraderToScout(scout, payload.trader, {
                      action: 'SWITCH',
                      keepOldDraining: false,
                    });
                  }
                }}
                className="w-full py-2.5 px-3 rounded-xl bg-indigo-600/90 hover:bg-indigo-500 text-white text-xs font-black transition-colors cursor-pointer text-left flex items-center justify-between"
              >
                <span>⇄ 切换带单员（替换当前带单员）</span>
                <span className="text-[10px] font-normal text-indigo-100">停止旧开仓并更换</span>
              </button>

              <button
                type="button"
                onClick={() => setSwitchOrAddModal(null)}
                className="w-full py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-bold cursor-pointer"
              >
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 切换带单员时检测到旧带单仍有在途持仓：选择「仅平仓收尾」或「立即结束」 */}
      {switchDrainConfirmModal && (
        <div className="fixed inset-0 z-[10065] bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-2xl bg-slate-900 border border-amber-500/60 shadow-2xl p-5 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-amber-500/20 border border-amber-500/40 flex items-center justify-center text-amber-300 shrink-0">
                  <AlertTriangle size={18} />
                </div>
                <div>
                  <h3 className="text-sm font-black text-white">旧带单员仍有在途持仓</h3>
                  <p className="text-[11px] text-amber-300 mt-0.5">
                    检测到 {switchDrainConfirmModal.openPositionsCount} 笔未平仓位，请决定旧带单处理方式
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSwitchDrainConfirmModal(null)}
                className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-white cursor-pointer"
              >
                <X size={14} />
              </button>
            </div>

            <div className="p-3 rounded-xl bg-slate-950/80 border border-slate-800 text-xs text-slate-300 leading-relaxed">
              即将切换为新带单员 <strong className="text-cyan-300">【{switchDrainConfirmModal.trader.nickname}】</strong>。
              被替换的旧带单员（{switchDrainConfirmModal.targetsToReplace.map((t) => t.nickname).join('、')}）尚有在途仓位。
            </div>

            <div className="space-y-2">
              <button
                type="button"
                onClick={() => {
                  const scout = storeState.scouts.find(
                    (s) => s.id === switchDrainConfirmModal.scoutId
                  );
                  if (!scout) return;
                  commitBindTraderToScout(scout, switchDrainConfirmModal.trader, {
                    action: 'SWITCH',
                    replacingTargetId: switchDrainConfirmModal.replacingTargetId,
                    keepOldDraining: true,
                  });
                  setSwitchDrainConfirmModal(null);
                }}
                className="w-full py-2.5 px-3 rounded-xl bg-amber-600/90 hover:bg-amber-500 text-white text-xs font-black transition-colors cursor-pointer text-left flex items-center justify-between"
              >
                <span>保留旧仓位监控至平仓（推荐）</span>
                <span className="text-[10px] font-normal text-amber-100">屏蔽新开，仅盯平仓</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  const scout = storeState.scouts.find(
                    (s) => s.id === switchDrainConfirmModal.scoutId
                  );
                  if (!scout) return;
                  commitBindTraderToScout(scout, switchDrainConfirmModal.trader, {
                    action: 'SWITCH',
                    replacingTargetId: switchDrainConfirmModal.replacingTargetId,
                    keepOldDraining: false,
                  });
                  setSwitchDrainConfirmModal(null);
                }}
                className="w-full py-2.5 px-3 rounded-xl bg-rose-600/90 hover:bg-rose-500 text-white text-xs font-black transition-colors cursor-pointer text-left flex items-center justify-between"
              >
                <span>立即结束旧带单并清理缓存</span>
                <span className="text-[10px] font-normal text-rose-100">不再跟踪旧带单平仓</span>
              </button>

              <button
                type="button"
                onClick={() => setSwitchDrainConfirmModal(null)}
                className="w-full py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-bold cursor-pointer"
              >
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      <TierAndActivationModal
        isOpen={tierModalOpen}
        onClose={() => setTierModalOpen(false)}
        licenseStatus={licenseStatus}
        onLicenseUpdated={(nextStatus) => {
          setLicenseStatus(nextStatus);
          showToast('success', `权限已即时更新为【${nextStatus.tierName}】，无需重启！`);
        }}
        initialTier={tierModalInitTier}
        initialAntiLiqAddon={tierModalInitAntiLiq}
      />
    </div>
  );
};

export default ScoutUnifiedHub;
