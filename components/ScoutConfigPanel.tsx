import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { EditableNumberInput } from './common/EditableNumberInput';
import {
  X,
  Plus,
  Trash2,
  Search,
  ShieldCheck,
  ShieldAlert,
  Lock,
  Crown,
  Sparkles,
  Copy,
  Check,
  ExternalLink,
  HelpCircle,
  Play,
  Pause,
  Zap,
  AlertTriangle,
  CheckCircle2,
  Sliders,
  KeyRound,
  Activity,
  TrendingUp,
  Gift,
  ArrowUpRight,
  Trophy,
  RotateCcw,
  ListOrdered,
  Radio,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import { ENABLE_COMMERCIAL_LIMIT } from '../config/commercialConfig';
import {
  copySignalStore,
  getNextDefaultScoutName,
} from '../src/copySignal/copySignalStore';
import { resilientFetch } from '../src/utils/apiFetch';
import { OkxWhitelistIpAlert } from './scout/OkxWhitelistIpAlert';
import {
  CopySignalPersistedState,
  detectPrivateLeadTarget,
  encodeCompositeScoutTargetId,
  ExitStrategyMode,
  FollowTargetConfig,
  formatScoutDisplayLabel,
  getEffectiveSameSymbolMode,
  getEffectiveScoutCooperationMode,
  normalizeFollowTargets,
  PrivateFollowVerifyStatus,
  resolveLockedMultiTraderScout,
  resolveScoutDisplayById,
  SameSymbolMultiTraderMode,
  ScoutAccountConfig,
} from '../src/copySignal/copySignalTypes';
import {
  LeadTraderSearchModal,
  StandardizedLeadTrader,
  TraderLivePositionsDrawer,
} from './LeadTraderSearchModal';
import {
  TierAndActivationModal,
  ScoutLicenseStatusData,
  ScoutTier,
} from './TierAndActivationModal';
import {
  loadGlobalOpenParams,
  loadMainAccountControl,
  MainAccountControlConfig,
  resolveScoutVirtualCapitalUsdt,
  ScoutLeverageMode,
  ScoutOpenParamsConfig,
} from './scout/scoutOpenParamsStorage';
import type { UnifiedRealtimeEvent } from '../src/realtime/realtimeWsTypes';

export interface ScoutConfigPanelProps {
  isOpen: boolean;
  onClose: () => void;
}

export interface SimTrackSummaryData {
  initialCapitalUsdt: number;
  equityUsdt: number;
  netPnlUsdt: number;
  netRoiPct: number;
  unrealizedPnlUsdt: number;
  realizedPnlUsdt: number;
  winRate: number;
  maxDrawdownPct: number;
  profitFactor: number;
  totalTrades: number;
  winCount: number;
  lossCount: number;
  totalFeesUsdt: number;
  totalFundingUsdt: number;
  totalSlippageCostUsdt: number;
  rescuedCount: number;
  trailingExitCount: number;
  liquidatedCount: number;
  activePositionsCount: number;
  fusedStopTriggered: boolean;
}

export interface SimTradeRecordData {
  tradeId: string;
  scoutId: string;
  traderId?: string;
  traderNickname?: string;
  lotId?: string;
  isolationKey?: string;
  track: 'BASELINE' | 'PROTECTED';
  symbol: string;
  positionSide: 'LONG' | 'SHORT';
  action: string;
  marketPrice: number;
  execPrice: number;
  qty: number;
  notionalUsdt: number;
  slippageCostUsdt: number;
  feeUsdt: number;
  fundingUsdt: number;
  realizedPnlUsdt: number;
  reason: string;
  timestamp: number;
}

export interface SimVirtualPositionData {
  posId: string;
  traderId?: string;
  traderNickname?: string;
  exchange?: 'OKX' | 'BINANCE';
  lotId?: string;
  isolationKey?: string;
  symbol: string;
  positionSide: 'LONG' | 'SHORT';
  qty: number;
  avgEntryPrice: number;
  notionalUsdt: number;
  currentMarkPrice: number;
  unrealizedPnlUsdt: number;
  unrealizedPnlPct: number;
  peakPnlPct: number;
  rescueTakeover: boolean;
  rescueAddCount: number;
  openedAt: number;
}

export interface SimScoutReportData {
  scoutId: string;
  scoutName: string;
  exchange: 'OKX' | 'BINANCE';
  boundTraderNickname?: string;
  sameSymbolMultiTraderMode?: SameSymbolMultiTraderMode;
  dualTrackCompareEnabled: boolean;
  totalSignalsProcessed: number;
  baseline: SimTrackSummaryData;
  protected: SimTrackSummaryData;
  outperformPct: number;
  drawdownReductionPct: number;
  readyToGraduate: boolean;
  graduateReason: string;
  graduationProgress: {
    minClosedTradesRequired: number;
    currentClosedTrades: number;
    minNetRoiPctRequired: number;
    currentNetRoiPct: number;
    maxDrawdownPctAllowed: number;
    currentDrawdownPct: number;
    minWinRateRequired: number;
    currentWinRate: number;
    checks: {
      hasEnoughTrades: boolean;
      hasPositiveRoiTarget: boolean;
      isDrawdownControlled: boolean;
      hasHealthyWinOrPf: boolean;
    };
  };
  openPositions?: {
    baseline: SimVirtualPositionData[];
    protected: SimVirtualPositionData[];
  };
  trades: SimTradeRecordData[];
  lastUpdatedAt: number;
}

export interface SimLeaderboardEntryData {
  rank: number;
  scoutId: string;
  scoutName: string;
  exchange: 'OKX' | 'BINANCE';
  boundTraderNickname?: string;
  virtualCapitalUsdt: number;
  baselineNetRoiPct: number;
  baselineMaxDdPct: number;
  protectedNetRoiPct: number;
  protectedNetPnlUsdt: number;
  protectedWinRate: number;
  protectedMaxDdPct: number;
  protectedProfitFactor: number;
  outperformPct: number;
  rescuedCount: number;
  totalTrades: number;
  activePositionsCount: number;
  readyToGraduate: boolean;
}

export interface SimEngineReportData {
  updatedAt: number;
  leaderboard: SimLeaderboardEntryData[];
  reportsByScout: Record<string, SimScoutReportData>;
  activeReport: SimScoutReportData | null;
}

export interface MonitorTaskStatusData {
  scoutId: string;
  parentScoutId?: string;
  scoutName: string;
  runMode: 'SIMULATION' | 'LIVE';
  exchange: 'OKX' | 'BINANCE';
  connectionMode: 'PUBLIC_DIRECT' | 'HIDDEN_API';
  signalSourceTier?: 'PUBLIC_LEAD_DIRECT' | 'FOLLOWER_API' | 'UNREADABLE';
  positionReadable?: boolean;
  positionUnreadableReason?: string;
  leadPortfolioId?: string;
  boundTraderNickname?: string;
  targetStatus?: string;
  isPrivate?: boolean;
  inviteCode?: string;
  privateDetectReason?: string;
  privateRestricted?: boolean;
  privateAppFollowUnverified?: boolean;
  status: 'IDLE' | 'CONNECTING' | 'RUNNING' | 'FUSED_DISCONNECTED' | 'PAUSED' | 'ERROR';
  lastSuccessAt?: number;
  lastError?: string;
  rateLimited?: boolean;
  cooldownRemainingMs?: number;
  fallbackRateLimited?: boolean;
  fallbackCooldownRemainingMs?: number;
  fallbackErrorDetail?: string;
  channelMode?: 'WS_PUSH' | 'REST_FALLBACK' | 'AUTH_ERROR' | 'PUBLIC_POLL' | 'UNREADABLE';
  channelStatusLabel?: string;
  wsConnected?: boolean;
  wsSubscribedChannels?: string[];
  wsEndpoint?: string;
  wsReconnectAttempts?: number;
  lastWsHeartbeatAt?: number;
  lastWsEventAt?: number;
  lastReconcileAt?: number;
  channelErrorDetail?: string;
  binanceCopyWalletOnly?: boolean;
  binanceCopyWalletUsdt?: number | null;
  binanceCopyWalletError?: string;
  binanceSapiStatusNote?: string;
  subAccountAvailableUsdt?: number | null;
  subAccountTotalUsdt?: number | null;
  subAccountFundingUsdt?: number | null;
  subAccountUsedMarginUsdt?: number | null;
  subAccountBalanceError?: string;
  lowBalanceWarning?: boolean;
  lastProbeTrace?: string[];
  lastProbeAt?: number;
  okx59263FallbackActive?: boolean;
  baselineInitialized: boolean;
  baselineCount: number;
  activeTrackedCount: number;
  pendingDebounceCount: number;
  detectedPositions?: Array<{
    symbol: string;
    instId?: string;
    positionSide: 'LONG' | 'SHORT';
    positionAmt: number;
    contracts?: number;
    entryPrice: number;
    markPrice: number;
    unRealizedProfit: number;
    leverage?: number;
    marginMode?: 'CROSS' | 'ISOLATED';
    marginUsdt?: number;
    notionalUsdt?: number;
    liquidationPrice?: number;
    openTime?: number;
    updateTime: number;
    source?: string;
    isHistorical?: boolean;
    isPrivacyMasked?: boolean;
    plaintextRestoredFrom?: string;
  }>;
  filterStats: {
    historicalIgnored: number;
    debouncedCancelled: number;
    slippageRejected: number;
    directionOrSymbolFiltered: number;
    emittedSignals: number;
  };
  recentFilterLogs: Array<{
    id: string;
    timestamp: number;
    symbol: string;
    action: string;
    outcome: string;
    detail: string;
  }>;
}

export interface MonitorSnapshotData {
  updatedAt: number;
  quotaUsage: {
    activeSimCount: number;
    activeLiveCount: number;
    activeHiddenReadOnlyCount: number;
  };
  publicCacheSize: number;
  tasks: MonitorTaskStatusData[];
  rejectedTasks: Array<{ scoutId: string; scoutName: string; reason: string }>;
  recentWsEvents?: UnifiedRealtimeEvent[];
}

export interface LivePositionSlotData {
  slotId: string;
  scoutId: string;
  parentScoutId?: string;
  scoutName: string;
  traderId?: string;
  traderNickname?: string;
  boundTraderNickname?: string;
  lotId?: string;
  isolationKey?: string;
  tagId?: string;
  exchange: 'OKX' | 'BINANCE';
  symbol: string;
  positionSide: 'LONG' | 'SHORT';
  entryPrice: number;
  qty: number;
  notionalUsdt: number;
  currentMarkPrice: number;
  unrealizedPnlPct: number;
  antiLiqProtected: boolean;
  controlOwner: 'SCOUT_CONTROL' | 'RESCUE_TAKEOVER' | 'INDEPENDENT_TP_SL';
  status: string;
  openedAt?: number;
  retainedAfterExpiry?: boolean;
}

export interface LiveBridgeLogData {
  id: string;
  timestamp: number;
  scoutId: string;
  parentScoutId?: string;
  scoutName: string;
  traderId?: string;
  traderNickname?: string;
  lotId?: string;
  isolationKey?: string;
  symbol: string;
  action: string;
  level: 'INFO' | 'SUCCESS' | 'WARN' | 'ERROR';
  detail: string;
}

export interface LiveBridgeStateData {
  updatedAt: number;
  expiryGuardActive: boolean;
  usedLiveSlots: number;
  remainingLiveSlots: number;
  graduatedScouts: Array<{ scoutId: string; active: boolean; graduatedAt: number }>;
  activeSlots: LivePositionSlotData[];
  recentClosedSlots: LivePositionSlotData[];
  logs: LiveBridgeLogData[];
}

export type ConnectionMode = 'PUBLIC_DIRECT' | 'HIDDEN_API';
export type DirectionFilter = 'BOTH' | 'LONG' | 'SHORT';
export type PresetId = 'STEADY_LOW_DD' | 'MAINSTREAM_SWING' | 'HIGH_WIN_SCALP';

export interface ScoutProExtraConfig {
  runMode?: 'SIMULATION' | 'LIVE';
  connectionMode: ConnectionMode;
  uiExchange: 'OKX' | 'BINANCE';
  lockedExchange?: 'OKX' | 'BINANCE' | null;
  sameSymbolMultiTraderMode?: SameSymbolMultiTraderMode;
  followTargets?: FollowTargetConfig[];
  leadTraderId?: string;
  leadTraderName?: string;
  boundTrader?: {
    traderId: string;
    nickname: string;
    exchange: 'OKX' | 'BINANCE';
    isPositionPublic: boolean;
    roi30d?: number;
    winRate?: number;
    maxDrawdown?: number;
    scoutScore?: number;
    isPrivate?: boolean;
    inviteCode?: string;
    privateDetectReason?: string;
    privateVerifyStatus?: PrivateFollowVerifyStatus;
    privateVerifyMessage?: string;
    privateVerifiedAt?: number;
  };
  // 版块 2：模拟试运行参数
  virtualCapitalUsdt: number;
  virtualCapitalCustomized?: boolean;
  simSlippagePct: number;
  simFeePct: number;
  dualTrackCompareEnabled: boolean;
  activePreset?: PresetId;
  // 版块 3：开仓设置扩展（由 ② 筛选与编排全局默认/单人独立覆盖统一管理）
  poolAccountId?: string;
  customOpenParams?: ScoutOpenParamsConfig | null;
  leverageMode?: ScoutLeverageMode;
  leverage?: number;
  maxTotalCapitalUsdt?: number;
  followOpen: boolean;
  followAdd: boolean;
  followClose: boolean;
  debounceSeconds: number;
  ignoreHistoricalPositions: boolean;
  directionFilter: DirectionFilter;
  symbolAllowlistText: string;
  maxConcurrentPositions: number;
  // 版块 4：出场与熔断设置
  antiLiqTakeoverEnabled: boolean;
  disconnectFuseSeconds: number;
  abnormalDrawdownFusePct: number;
}

export const PRO_STORAGE_KEY = 'SAVIOR_SCOUT_PRO_CONFIG_V1';
export const SCOUT_PRO_EXTRAS_UPDATED_EVENT = 'SCOUT_PRO_EXTRAS_UPDATED';

export const DEFAULT_EXTRA_CONFIG: ScoutProExtraConfig = {
  connectionMode: 'PUBLIC_DIRECT',
  uiExchange: 'OKX',
  lockedExchange: null,
  sameSymbolMultiTraderMode: 'ALL_INDEPENDENT',
  followTargets: [],
  leverageMode: 'FIXED',
  leverage: 10,
  maxTotalCapitalUsdt: 300,
  virtualCapitalUsdt: 5000,
  virtualCapitalCustomized: false,
  simSlippagePct: 0.15,
  simFeePct: 0.05,
  dualTrackCompareEnabled: true,
  followOpen: true,
  followAdd: false,
  followClose: true,
  debounceSeconds: 3,
  ignoreHistoricalPositions: true,
  directionFilter: 'BOTH',
  symbolAllowlistText: '',
  maxConcurrentPositions: 3,
  antiLiqTakeoverEnabled: true,
  disconnectFuseSeconds: 30,
  abnormalDrawdownFusePct: 15,
};

export function getBoundLeadTraderDisplay(
  scout?: Partial<ScoutAccountConfig> | null,
  extra?: Partial<ScoutProExtraConfig> | null
): { leadTraderId: string; leadTraderName: string } {
  const targets = normalizeFollowTargets(
    {
      ...scout,
      followTargets:
        Array.isArray(scout?.followTargets) && scout!.followTargets.length > 0
          ? scout!.followTargets
          : extra?.followTargets,
    },
    extra?.boundTrader
  );
  const activeOrDraining = targets.filter(
    (t) => t.status === 'ACTIVE' || t.status === 'DRAINING_CLOSE_ONLY'
  );
  if (activeOrDraining.length > 1) {
    const primary = activeOrDraining.find((t) => t.status === 'ACTIVE') || activeOrDraining[0];
    return {
      leadTraderId: primary.traderId,
      leadTraderName: `${primary.nickname} 等${activeOrDraining.length}位`,
    };
  }
  const single = activeOrDraining[0] || targets[0];
  const leadTraderId = String(
    single?.traderId ||
      scout?.leadPortfolioId ||
      scout?.leadTraderId ||
      extra?.leadTraderId ||
      extra?.boundTrader?.traderId ||
      ''
  ).trim();
  const leadTraderName = String(
    single?.nickname ||
      extra?.boundTrader?.nickname ||
      extra?.leadTraderName ||
      scout?.leadTraderName ||
      scout?.leadInfo?.nickname ||
      ''
  ).trim();
  return { leadTraderId, leadTraderName };
}

export interface ExchangeReferralItemData {
  enabled: boolean;
  inviteUrl: string;
  inviteCode: string;
  benefitText: string;
}

export interface ScoutReferralConfigData {
  okx: ExchangeReferralItemData;
  binance: ExchangeReferralItemData;
  updatedAt: string;
}

export const DEFAULT_REFERRAL_CONFIG: ScoutReferralConfigData = {
  okx: {
    enabled: false,
    inviteUrl: '',
    inviteCode: '',
    benefitText: '新号注册享高比例手续费返现 + 软件折扣/加赠使用时长',
  },
  binance: {
    enabled: false,
    inviteUrl: '',
    inviteCode: '',
    benefitText: '新号注册享官方合约手续费返佣 + 高级版续期福利',
  },
  updatedAt: '',
};

export const BEGINNER_PRESETS: Array<{
  id: PresetId;
  title: string;
  badge: string;
  desc: string;
  applyScout: Partial<ScoutAccountConfig>;
  applyExtra: Partial<ScoutProExtraConfig>;
}> = [
  {
    id: 'STEADY_LOW_DD',
    title: '稳健低回撤',
    badge: '新手首选',
    desc: '防抖 5 秒 · 严格首单 · 浮亏 -6% 防爆仓接管 · 10% 异常回撤熔断',
    applyScout: {
      onlyFirstEntryPerSymbol: true,
      exitStrategy: 'ASYMMETRIC_RESCUE',
      rescueTriggerLossPct: -6,
    },
    applyExtra: {
      activePreset: 'STEADY_LOW_DD',
      debounceSeconds: 5,
      followAdd: false,
      ignoreHistoricalPositions: true,
      abnormalDrawdownFusePct: 10,
    },
  },
  {
    id: 'MAINSTREAM_SWING',
    title: '主流币波段',
    badge: '平衡推荐',
    desc: '防抖 3 秒 · 混合移动止盈 + 浮亏 -8% 防爆仓接管 · 15% 回撤熔断',
    applyScout: {
      onlyFirstEntryPerSymbol: true,
      exitStrategy: 'ASYMMETRIC_RESCUE',
      rescueTriggerLossPct: -8,
    },
    applyExtra: {
      activePreset: 'MAINSTREAM_SWING',
      debounceSeconds: 3,
      followAdd: false,
      ignoreHistoricalPositions: true,
      abnormalDrawdownFusePct: 15,
    },
  },
  {
    id: 'HIGH_WIN_SCALP',
    title: '高胜率短线',
    badge: '高频敏捷',
    desc: '防抖 2 秒 · 随信号快进快出 · 浮亏 -5% 保护 · 12% 回撤熔断',
    applyScout: {
      onlyFirstEntryPerSymbol: true,
      exitStrategy: 'STRICT_FOLLOW',
      rescueTriggerLossPct: -5,
    },
    applyExtra: {
      activePreset: 'HIGH_WIN_SCALP',
      debounceSeconds: 2,
      followAdd: false,
      ignoreHistoricalPositions: true,
      abnormalDrawdownFusePct: 12,
    },
  },
];

const TipBadge: React.FC<{ text: string }> = ({ text }) => (
  <span
    className="inline-flex items-center justify-center text-slate-500 hover:text-cyan-300 cursor-help transition-colors"
    title={text}
  >
    <HelpCircle size={13} />
  </span>
);

export function loadProExtrasMap(): Record<string, ScoutProExtraConfig> {
  try {
    const raw = localStorage.getItem(PRO_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function saveProExtrasMap(map: Record<string, ScoutProExtraConfig>, sourceId?: string): void {
  try {
    localStorage.setItem(PRO_STORAGE_KEY, JSON.stringify(map));
    window.dispatchEvent(
      new CustomEvent(SCOUT_PRO_EXTRAS_UPDATED_EVENT, {
        detail: { map, sourceId },
      })
    );
  } catch {}
}

export function buildScoutTaskPayloadHelper(
  s: ScoutAccountConfig,
  ex: ScoutProExtraConfig,
  globalBlacklist: string[],
  fallbackRunMode: 'SIMULATION' | 'LIVE',
  mainControl?: MainAccountControlConfig
) {
  const uiEx: 'OKX' | 'BINANCE' =
    ex.uiExchange || (s.exchange === 'OKX' ? 'OKX' : 'BINANCE');
  const connMode =
    ex.connectionMode ||
    (s.exchange === 'BINANCE_LEAD' || (!s.apiKey && !s.apiSecret)
      ? 'PUBLIC_DIRECT'
      : 'HIDDEN_API');
  const allowList = (ex.symbolAllowlistText || '')
    .split(/[,，\s]+/)
    .map((x) => x.trim().toUpperCase())
    .filter(Boolean);

  const globalOpenParams = loadGlobalOpenParams();
  const resolvedOpen = ex.customOpenParams ?? globalOpenParams;
  const resolvedMainCtrl = mainControl ?? loadMainAccountControl();
  const resolvedVirtualCap = resolveScoutVirtualCapitalUsdt(uiEx, ex);
  const followAddEffective = resolvedMainCtrl.addPositionPolicy === 'SYNC_ADD';
  const effectiveInitialPolicy =
    globalOpenParams.initialPositionPolicy ?? resolvedMainCtrl.initialPositionPolicy;
  const ignoreHistoricalEffective = effectiveInitialPolicy !== 'MARKET_CATCHUP';

  const boundDisplay = getBoundLeadTraderDisplay(s, ex);
  return {
    scoutId: s.id,
    scoutName: s.name,
    enabled: s.enabled,
    runMode: ex.runMode === 'LIVE' ? 'LIVE' : 'SIMULATION',
    exchange: uiEx,
    connectionMode: connMode,
    leadPortfolioId:
      boundDisplay.leadTraderId ||
      s.leadPortfolioId ||
      s.leadTraderId ||
      ex.leadTraderId ||
      ex.boundTrader?.traderId ||
      '',
    boundTraderNickname:
      boundDisplay.leadTraderName ||
      ex.boundTrader?.nickname ||
      ex.leadTraderName ||
      s.leadTraderName ||
      s.leadInfo?.nickname ||
      undefined,
    ...(ex.boundTrader?.isPrivate !== undefined ? { isPrivate: ex.boundTrader.isPrivate } : {}),
    ...(ex.boundTrader?.inviteCode ? { inviteCode: ex.boundTrader.inviteCode } : {}),
    ...(ex.boundTrader?.privateDetectReason
      ? { privateDetectReason: ex.boundTrader.privateDetectReason }
      : {}),
    apiKey: s.apiKey,
    apiSecret: s.apiSecret,
    passphrase: s.passphrase,
    followOpen: true,
    followAdd: followAddEffective,
    followClose: ex.followClose ?? true,
    onlyFirstEntryPerSymbol: !followAddEffective,
    ignoreHistoricalPositions: ignoreHistoricalEffective,
    debounceSeconds: ex.debounceSeconds ?? 3,
    maxSlippagePct: resolvedMainCtrl.maxSlippagePct ?? resolvedOpen.maxSlippagePct ?? 0.5,
    directionFilter: ex.directionFilter || 'BOTH',
    symbolAllowlist: allowList,
    symbolBlacklist: globalBlacklist || [],
    sizingMode: resolvedOpen.sizingMode,
    sizeRatio: resolvedOpen.sizeRatio,
    notionalUsdt: resolvedOpen.fixedMarginUsdt,
    maxNotionalUsdt: resolvedOpen.maxTotalCapitalUsdt,
    maxTotalCapitalUsdt: resolvedOpen.maxTotalCapitalUsdt,
    leverageMode: resolvedOpen.leverageMode,
    leverage: resolvedOpen.leverage,
    maxConcurrentPositions: resolvedOpen.maxConcurrentPositions,
    virtualCapitalUsdt: resolvedVirtualCap,
    simSlippagePct: ex.simSlippagePct ?? 0.15,
    simFeePct: ex.simFeePct ?? 0.05,
    dualTrackCompareEnabled: ex.dualTrackCompareEnabled ?? true,
    exitStrategy: s.exitStrategy || 'ASYMMETRIC_RESCUE',
    antiLiqTakeoverEnabled: ex.antiLiqTakeoverEnabled ?? true,
    rescueTriggerLossPct: s.rescueTriggerLossPct ?? -8,
    disconnectFuseSeconds: ex.disconnectFuseSeconds ?? 30,
    abnormalDrawdownFusePct: ex.abnormalDrawdownFusePct ?? 15,
  };
}

export function buildScoutMonitorSyncBundle(
  scouts: ScoutAccountConfig[],
  extrasMap: Record<string, ScoutProExtraConfig>,
  globalBlacklist: string[],
  fallbackRunMode: 'SIMULATION' | 'LIVE',
  mainControl?: MainAccountControlConfig
): {
  mainControlWithMeta: MainAccountControlConfig;
  taskPayloads: Array<ReturnType<typeof buildScoutTaskPayloadHelper>>;
} {
  const resolvedMainCtrl = mainControl ?? loadMainAccountControl();
  const globalOpenParams = loadGlobalOpenParams();
  const scoutSameSymbolModes: Record<string, SameSymbolMultiTraderMode> = {};
  const scoutTargetMetaMap: NonNullable<MainAccountControlConfig['scoutTargetMetaMap']> = {};
  const taskPayloads: Array<ReturnType<typeof buildScoutTaskPayloadHelper>> = [];

  for (const s of scouts) {
    const ex = extrasMap[s.id] || DEFAULT_EXTRA_CONFIG;
    const sameMode = getEffectiveSameSymbolMode(
      s.sameSymbolMultiTraderMode ?? ex.sameSymbolMultiTraderMode ?? globalOpenParams.sameSymbolMultiTraderMode
    );
    scoutSameSymbolModes[s.id] = sameMode;

    const allTargets = normalizeFollowTargets(
      {
        ...s,
        followTargets:
          Array.isArray(s.followTargets) && s.followTargets.length > 0
            ? s.followTargets
            : ex.followTargets,
      },
      ex.boundTrader
    );
    const monitorableTargets = allTargets.filter(
      (t) => t.status === 'ACTIVE' || t.status === 'DRAINING_CLOSE_ONLY'
    );

    if (monitorableTargets.length === 0) {
      const basePayload = buildScoutTaskPayloadHelper(
        s,
        ex,
        globalBlacklist,
        fallbackRunMode,
        resolvedMainCtrl
      );
      if (allTargets.some((t) => t.status === 'PAUSED')) {
        basePayload.enabled = false;
      }
      taskPayloads.push(basePayload);
      continue;
    }

    const useSingleLegacyTaskId =
      monitorableTargets.length === 1 &&
      monitorableTargets[0].status === 'ACTIVE' &&
      allTargets.length === 1;

    for (const target of monitorableTargets) {
      const basePayload = buildScoutTaskPayloadHelper(
        s,
        {
          ...ex,
          uiExchange: target.exchange,
          connectionMode: target.connectionMode,
          leadTraderId: target.traderId,
          leadTraderName: target.nickname,
        },
        globalBlacklist,
        fallbackRunMode,
        resolvedMainCtrl
      );
      const taskId = useSingleLegacyTaskId
        ? s.id
        : encodeCompositeScoutTargetId(s.id, target.traderId);
      const isDraining = target.status === 'DRAINING_CLOSE_ONLY';

      basePayload.scoutId = taskId;
      basePayload.exchange = target.exchange;
      basePayload.connectionMode = target.connectionMode;
      basePayload.leadPortfolioId = target.traderId;
      basePayload.boundTraderNickname = target.nickname;
      const targetPrivatePayload = {
        ...(target.isPrivate !== undefined ? { isPrivate: target.isPrivate } : {}),
        ...(target.inviteCode ? { inviteCode: target.inviteCode } : {}),
        ...(target.privateDetectReason ? { privateDetectReason: target.privateDetectReason } : {}),
      };
      Object.assign(basePayload, targetPrivatePayload);
      if (target.apiKey) basePayload.apiKey = target.apiKey;
      if (target.apiSecret) basePayload.apiSecret = target.apiSecret;
      if (target.passphrase) basePayload.passphrase = target.passphrase;
      if (isDraining) {
        basePayload.followOpen = false;
        basePayload.followAdd = false;
        basePayload.followClose = true;
      }

      scoutTargetMetaMap[taskId] = {
        parentScoutId: s.id,
        traderId: target.traderId,
        traderNickname: target.nickname,
        exchange: target.exchange,
        status: target.status,
        ...(target.isPositionPublic !== undefined
          ? { isPositionPublic: target.isPositionPublic }
          : {}),
        ...targetPrivatePayload,
      };
      taskPayloads.push(basePayload);
    }
  }

  const lockedInfo = resolveLockedMultiTraderScout(scouts, extrasMap);
  const effectiveCoopMode = getEffectiveScoutCooperationMode(
    globalOpenParams.scoutCooperationMode ?? resolvedMainCtrl.scoutCooperationMode
  );
  const lockedMultiScoutLabel = lockedInfo.lockedScout
    ? formatScoutDisplayLabel(lockedInfo.lockedScout)
    : '';

  return {
    mainControlWithMeta: {
      ...resolvedMainCtrl,
      oldPositionBetterPriceOnly: Boolean(
        globalOpenParams.oldPositionBetterPriceOnly ?? resolvedMainCtrl.oldPositionBetterPriceOnly
      ),
      scoutCooperationMode: effectiveCoopMode,
      lockedMultiScoutId: lockedInfo.lockedScoutId,
      lockedMultiScoutLabel,
      scoutTargetCounts: lockedInfo.scoutTargetCounts,
      scoutSameSymbolModes,
      scoutTargetMetaMap,
    },
    taskPayloads,
  };
}

export interface HiddenApiChannelDisplay {
  tone: 'WS' | 'FALLBACK' | 'ERROR' | 'PAUSED' | 'PRIVATE';
  badgeText: string;
  shortLabel: string;
  timestampText: string;
  errorDetail: string;
  availableUsdt: number | null;
  totalUsdt: number | null;
  fundingUsdt: number | null;
  usedMarginUsdt: number | null;
  balanceError: string;
  lowBalanceWarning: boolean;
  isPrivate?: boolean;
  hasInviteCode?: boolean;
}

export function resolveHiddenApiChannelDisplay(
  task?: MonitorTaskStatusData | null,
  enabled?: boolean
): HiddenApiChannelDisplay {
  const fmtTime = (ts?: number) =>
    ts && Number.isFinite(ts) && ts > 0
      ? new Date(ts).toLocaleTimeString('zh-CN', { hour12: false })
      : '';

  const availableUsdt =
    typeof task?.subAccountAvailableUsdt === 'number' &&
    Number.isFinite(task.subAccountAvailableUsdt)
      ? task.subAccountAvailableUsdt
      : null;
  const totalUsdt =
    typeof task?.subAccountTotalUsdt === 'number' && Number.isFinite(task.subAccountTotalUsdt)
      ? task.subAccountTotalUsdt
      : null;
  const fundingUsdt =
    typeof task?.subAccountFundingUsdt === 'number' && Number.isFinite(task.subAccountFundingUsdt)
      ? task.subAccountFundingUsdt
      : null;
  const usedMarginUsdt =
    typeof task?.subAccountUsedMarginUsdt === 'number' && Number.isFinite(task.subAccountUsedMarginUsdt)
      ? task.subAccountUsedMarginUsdt
      : null;
  const balanceError = (task?.subAccountBalanceError || '').trim();
  const lowBalanceWarning = Boolean(
    task?.lowBalanceWarning ||
      (availableUsdt !== null &&
        availableUsdt < 20 &&
        (totalUsdt ?? availableUsdt) < 20 &&
        (fundingUsdt ?? 0) < 20)
  );
  const errorDetail = (task?.channelErrorDetail || task?.lastError || '').trim();
  const privateEval = detectPrivateLeadTarget({
    isPrivate: task?.isPrivate,
    inviteCode: task?.inviteCode,
    errorMessage: task?.lastError,
    probeNotice: task?.channelErrorDetail,
    channelErrorDetail: task?.channelErrorDetail,
    privateDetectReason: task?.privateDetectReason,
  });
  const copyWalletU =
    task?.exchange === 'BINANCE' &&
    typeof task?.binanceCopyWalletUsdt === 'number' &&
    task.binanceCopyWalletUsdt > 0
      ? task.binanceCopyWalletUsdt
      : null;
  const copyWalletErr =
    task?.exchange === 'BINANCE' ? String(task?.binanceCopyWalletError || '').trim() : '';

  if (task?.signalSourceTier === 'PUBLIC_LEAD_DIRECT') {
    const syncTime = fmtTime(task?.lastSuccessAt || task?.lastReconcileAt);
    const hasSubWs = Boolean(task?.wsConnected);
    const passiveBalText =
      availableUsdt !== null
        ? ` · 小号余额 ${availableUsdt.toFixed(2)}U`
        : copyWalletU !== null
          ? ` · 跟单钱包 ${copyWalletU.toFixed(2)}U`
          : '';
    return {
      tone: 'WS',
      badgeText: hasSubWs
        ? '🟢 一级路由·公域直读 (小号WS后台记账)'
        : '🟢 一级路由·公域直读 (高频直连)',
      shortLabel: '🟢 公域直读',
      timestampText: `${
        syncTime ? `最近直读 ${syncTime}` : '正在直读公域带单持仓'
      }${passiveBalText}`,
      errorDetail: errorDetail || (task?.channelErrorDetail || ''),
      availableUsdt,
      totalUsdt,
      fundingUsdt,
      usedMarginUsdt,
      balanceError,
      lowBalanceWarning,
      isPrivate: privateEval.isPrivate,
      hasInviteCode: privateEval.hasInviteCode,
    };
  }

  if (
    task?.privateRestricted ||
    task?.privateAppFollowUnverified ||
    (privateEval.isRestrictedNotice && task?.channelMode !== 'WS_PUSH')
  ) {
    const syncTime = fmtTime(task?.lastReconcileAt || task?.lastSuccessAt);
    const hasFundedCopyWallet = copyWalletU !== null;
    const isWalletErrOnly = Boolean(!hasFundedCopyWallet && copyWalletErr);
    return {
      tone: hasFundedCopyWallet || isWalletErrOnly ? 'FALLBACK' : 'PRIVATE',
      badgeText: hasFundedCopyWallet
        ? `🔴 无法读取持仓信息 · 跟单钱包 ${copyWalletU!.toFixed(2)}U`
        : isWalletErrOnly
          ? '🔴 无法读取持仓信息 · 钱包受限'
          : '🔒 无法读取持仓信息（本程序不读私域持仓）',
      shortLabel: hasFundedCopyWallet
        ? `🔴 无法读持仓 (${copyWalletU!.toFixed(0)}U)`
        : '🔴 无法读取持仓信息',
      timestampText: syncTime
        ? `最近同步 ${syncTime} · 本程序不能读取私域带单员任何持仓数据信号`
        : '本程序不能读取私域带单员任何持仓数据信号',
      errorDetail:
        task?.positionUnreadableReason ||
        errorDetail ||
        privateEval.reason ||
        '无法读取持仓信息：本程序不能读取私域带单员任何持仓数据信号，请在手机 App 操作；若小号已接入，后台仅记录小号自身开平仓与资金流水。',
      availableUsdt,
      totalUsdt,
      fundingUsdt,
      usedMarginUsdt,
      balanceError,
      lowBalanceWarning,
      isPrivate: true,
      hasInviteCode: privateEval.hasInviteCode,
    };
  }

  if (task?.channelMode === 'AUTH_ERROR' || task?.status === 'ERROR') {
    const syncTime = fmtTime(task?.lastReconcileAt || task?.lastSuccessAt);
    const shortCodeMatch = errorDetail.match(/(-20\d{2}|-1\d{3}|501\d{2}|600\d{2})/);
    const shortReason = shortCodeMatch
      ? shortCodeMatch[1]
      : errorDetail.replace(/^[^:：\[]+[:：]\s*/, '').trim().slice(0, 18);
    const isUnreadable = task?.positionReadable === false || task?.signalSourceTier === 'UNREADABLE';
    return {
      tone: 'ERROR',
      badgeText: isUnreadable
        ? shortReason
          ? `🔴 无法读取持仓信息（${shortReason}）`
          : '🔴 无法读取持仓信息'
        : shortReason
          ? `🔴 WS受阻（${shortReason}）`
          : '🔴 WS受阻（鉴权或网络异常）',
      shortLabel: isUnreadable ? '🔴 无法读取持仓信息' : '🔴 WS受阻',
      timestampText: syncTime ? `最近检测 ${syncTime}` : '',
      errorDetail: task?.positionUnreadableReason || errorDetail,
      availableUsdt,
      totalUsdt,
      fundingUsdt,
      usedMarginUsdt,
      balanceError,
      lowBalanceWarning,
      isPrivate: privateEval.isPrivate,
      hasInviteCode: privateEval.hasInviteCode,
    };
  }

  if (task?.positionReadable === false || task?.signalSourceTier === 'UNREADABLE') {
    const syncTime = fmtTime(task?.lastReconcileAt || task?.lastSuccessAt);
    const hasFundedCopyWallet = copyWalletU !== null;
    return {
      tone: hasFundedCopyWallet ? 'FALLBACK' : 'ERROR',
      badgeText: hasFundedCopyWallet
        ? `🔴 无法读取持仓信息 · 跟单钱包 ${copyWalletU!.toFixed(2)}U`
        : privateEval.isPrivate
          ? '🔒 无法读取持仓信息（本程序不读私域持仓）'
          : '🔴 无法读取持仓信息',
      shortLabel: '🔴 无法读取持仓信息',
      timestampText: syncTime
        ? `最近检测 ${syncTime}${task?.wsConnected ? ' · 小号WS在线' : ''}`
        : task?.wsConnected
          ? '小号WS在线 · 无法读取目标持仓'
          : '无法读取持仓信息',
      errorDetail:
        task?.positionUnreadableReason ||
        errorDetail ||
        (privateEval.isPrivate
          ? '本程序不能读取私域带单员任何持仓数据信号'
          : '带单员与小号只读接口均未返回可用持仓，无法读取持仓信息'),
      availableUsdt,
      totalUsdt,
      fundingUsdt,
      usedMarginUsdt,
      balanceError,
      lowBalanceWarning,
      isPrivate: privateEval.isPrivate,
      hasInviteCode: privateEval.hasInviteCode,
    };
  }

  if (task?.channelMode === 'WS_PUSH' || task?.wsConnected) {
    const broadcastTs = task?.lastWsEventAt;
    const hbTs = task?.lastWsHeartbeatAt || task?.lastReconcileAt || task?.lastSuccessAt;
    const broadcastTime = fmtTime(broadcastTs);
    const hbTime = fmtTime(hbTs);
    const is59263 = Boolean(task?.okx59263FallbackActive);
    const isCopyWalletOnly = Boolean(
      task?.exchange === 'BINANCE' && (task?.binanceCopyWalletOnly || copyWalletU !== null)
    );
    const isCopyWalletApiRestricted = Boolean(
      isCopyWalletOnly && copyWalletU !== null && (task?.activeTrackedCount ?? 0) === 0
    );
    const isCopyWalletBalanceBlocked = Boolean(
      task?.exchange === 'BINANCE' &&
        !isCopyWalletOnly &&
        Boolean(copyWalletErr) &&
        (task?.activeTrackedCount ?? 0) === 0
    );
    const isFallbackCooldown = Boolean(task?.exchange === 'BINANCE' && task?.fallbackRateLimited);
    const fallbackCdSec = task?.fallbackCooldownRemainingMs
      ? Math.max(1, Math.ceil(task.fallbackCooldownRemainingMs / 1000))
      : 0;
    return {
      tone: isCopyWalletOnly || isCopyWalletBalanceBlocked ? 'FALLBACK' : 'WS',
      badgeText: isCopyWalletOnly
        ? isFallbackCooldown
          ? `🟡 带单兜底冷却${fallbackCdSec > 0 ? `(${fallbackCdSec}s)` : ''} · 小号WS在线`
          : isCopyWalletApiRestricted
            ? `💼 跟单子钱包 ${copyWalletU!.toFixed(2)}U · 持仓只读受限`
            : '🟡 跟单子钱包补充对账'
        : isCopyWalletBalanceBlocked
          ? '🟡 跟单钱包读取受限 · fapi WS在线'
          : is59263
            ? '🟢 私有WS实时广播中 · 59263明文融合'
            : privateEval.isPrivate
              ? `🟢 私有WS实时广播中 · ${privateEval.shortBadgeText}`
              : '🟢 私有WS实时广播中',
      shortLabel: isCopyWalletOnly
        ? isFallbackCooldown
          ? '🟡 兜底冷却·WS在线'
          : isCopyWalletApiRestricted
            ? `💼 跟单钱包 ${copyWalletU!.toFixed(2)}U·受限`
            : '🟡 跟单子钱包对账'
        : isCopyWalletBalanceBlocked
          ? '🟡 钱包读取受限·WS在线'
          : is59263
            ? '🟢 私有WS·59263'
            : '🟢 私有WS广播中',
      timestampText: isCopyWalletOnly
        ? isCopyWalletApiRestricted
          ? 'fapi WS在线 · 普通合约0仓（跟单子钱包持仓受币安只读API限制不可直读）'
          : broadcastTime
            ? `fapi WS在线 · 最新广播 ${broadcastTime}`
            : hbTime
              ? `fapi WS在线 · 最新心跳 ${hbTime}`
              : isFallbackCooldown
                ? 'fapi WS在线 · 带单兜底冷却中（小号开平仓不受影响）'
                : 'fapi WS在线 · 跟单子钱包补充对账中'
        : isCopyWalletBalanceBlocked
          ? `fapi WS在线 · 普通合约0仓（跟单子钱包余额查询受限：${copyWalletErr.slice(0, 40)}）`
          : broadcastTime
            ? `最新广播 ${broadcastTime}`
            : hbTime
              ? `最新心跳 ${hbTime}`
              : '实时毫秒广播在线',
      errorDetail,
      availableUsdt,
      totalUsdt,
      fundingUsdt,
      usedMarginUsdt,
      balanceError,
      lowBalanceWarning,
      isPrivate: privateEval.isPrivate,
      hasInviteCode: privateEval.hasInviteCode,
    };
  }

  if (
    enabled ||
    task?.status === 'CONNECTING' ||
    task?.status === 'RUNNING' ||
    task?.channelMode === 'REST_FALLBACK'
  ) {
    const syncTime = fmtTime(task?.lastReconcileAt || task?.lastSuccessAt);
    const is59263 = Boolean(task?.okx59263FallbackActive);
    const attempts = task?.wsReconnectAttempts ?? 0;
    return {
      tone: is59263 ? 'WS' : 'FALLBACK',
      badgeText: is59263
        ? '🟢 59263降级·带单员直读 (1.8s)'
        : privateEval.isPrivate
          ? `🟡 WS重连中 · ${privateEval.shortBadgeText}`
          : '🟡 WS重连中',
      shortLabel: is59263 ? '🟢 59263直读' : '🟡 WS重连中',
      timestampText: `${attempts > 0 ? `第 ${attempts} 次重连 · ` : ''}${
        syncTime ? `最近对账 ${syncTime}` : '正在自动重连 WS 主通道'
      }`,
      errorDetail,
      availableUsdt,
      totalUsdt,
      fundingUsdt,
      usedMarginUsdt,
      balanceError,
      lowBalanceWarning,
      isPrivate: privateEval.isPrivate,
      hasInviteCode: privateEval.hasInviteCode,
    };
  }

  return {
    tone: 'PAUSED',
    badgeText: '⚪ 私有 WS 通道待启动',
    shortLabel: '⚪ 待机',
    timestampText: '启动侦察兵后将自动建连官方私有 WS + 60s 低频校验',
    errorDetail,
    availableUsdt,
    totalUsdt,
    fundingUsdt,
    usedMarginUsdt,
    balanceError,
    lowBalanceWarning,
    isPrivate: privateEval.isPrivate,
    hasInviteCode: privateEval.hasInviteCode,
  };
}

export const HiddenApiChannelStatusCard: React.FC<{
  task?: MonitorTaskStatusData | null;
  enabled?: boolean;
  exchange: 'OKX' | 'BINANCE';
  compact?: boolean;
}> = ({ task, enabled, exchange, compact = false }) => {
  const info = resolveHiddenApiChannelDisplay(task, enabled);
  const badgeClasses =
    info.tone === 'WS'
      ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
      : info.tone === 'PRIVATE'
        ? info.hasInviteCode
          ? 'bg-indigo-500/15 text-indigo-300 border-indigo-500/45'
          : 'bg-amber-500/15 text-amber-300 border-amber-500/45'
        : info.tone === 'FALLBACK'
          ? 'bg-amber-500/15 text-amber-300 border-amber-500/40'
          : info.tone === 'ERROR'
            ? 'bg-rose-500/15 text-rose-300 border-rose-500/45'
            : 'bg-slate-800/80 text-slate-300 border-slate-700';

  const containerClasses =
    info.tone === 'ERROR'
      ? 'bg-rose-950/30 border-rose-500/40'
      : info.tone === 'PRIVATE'
        ? 'bg-indigo-950/25 border-indigo-500/40'
        : info.tone === 'WS'
          ? 'bg-emerald-950/20 border-emerald-500/35'
          : info.tone === 'FALLBACK'
            ? 'bg-amber-950/25 border-amber-500/35'
            : 'bg-slate-950/70 border-slate-800';

  return (
    <div className={`rounded-xl border ${compact ? 'px-3 py-2' : 'p-3'} space-y-2 text-xs ${containerClasses}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] font-bold ${badgeClasses}`}>
            {info.badgeText}
          </span>
          <span className="text-[11px] text-slate-400 font-mono">
            {exchange === 'OKX' ? 'OKX Private WS' : 'Binance User Stream'}
          </span>
          {info.timestampText && (
            <span className="text-[11px] text-slate-400 font-mono">{info.timestampText}</span>
          )}
        </div>

        {info.availableUsdt !== null && (
          <span
            className={`px-2 py-0.5 rounded-md border font-mono text-[11px] font-bold ${
              info.lowBalanceWarning
                ? 'bg-amber-500/15 border-amber-500/45 text-amber-300'
                : 'bg-slate-900/90 border-slate-700 text-emerald-300'
            }`}
          >
            小号可用余额：{info.availableUsdt.toFixed(2)} USDT
          </span>
        )}
      </div>

      {info.tone === 'PRIVATE' && info.errorDetail && (
        <div className="text-[11px] text-indigo-200 bg-indigo-950/45 border border-indigo-500/35 rounded-lg px-2.5 py-1.5 leading-relaxed">
          私域带单说明：{info.errorDetail}
        </div>
      )}

      {info.tone === 'ERROR' && info.errorDetail && (
        <div className="space-y-1.5">
          <div className="text-[11px] text-rose-300 bg-rose-950/45 border border-rose-500/30 rounded-lg px-2.5 py-1.5 leading-relaxed">
            异常原因：{info.errorDetail}
          </div>
          <OkxWhitelistIpAlert variant="compact" errorText={info.errorDetail} />
        </div>
      )}

      {info.tone === 'FALLBACK' && info.errorDetail && (
        <div className="space-y-1.5">
          <div className="text-[11px] text-amber-200/90 leading-relaxed">
            降级原因：{info.errorDetail}（当前已平滑切换 5s 私有 REST 兜底并自动重连 WS）
          </div>
          <OkxWhitelistIpAlert variant="compact" errorText={info.errorDetail} />
        </div>
      )}

      {info.tone === 'WS' && info.errorDetail && (
        <div className="text-[11px] text-amber-200 bg-amber-950/35 border border-amber-500/35 rounded-lg px-2.5 py-1.5 leading-relaxed">
          通道提示：{info.errorDetail}
        </div>
      )}

      {info.lowBalanceWarning && (
        <div className="flex items-start gap-2 rounded-lg bg-amber-950/45 border border-amber-500/40 px-2.5 py-2 text-[11px] text-amber-200 leading-relaxed">
          <AlertTriangle size={14} className="text-amber-400 shrink-0 mt-0.5" />
          <span>
            小号可用缓冲金偏低（当前{' '}
            <strong className="font-mono text-amber-300">
              {info.availableUsdt !== null ? info.availableUsdt.toFixed(2) : '--'} USDT
            </strong>
            ），建议及时补充，防止比带单员提前强平
          </span>
        </div>
      )}
    </div>
  );
};

export interface ScoutSandboxReportView {
  hasRealTrades: boolean;
  totalSignals: number;
  rescuedCount: number;
  trailingExitCount: number;
  originalWinRate: number;
  protectedWinRate: number;
  originalNetRoi: number;
  protectedNetRoi: number;
  originalDd: number;
  protectedDd: number;
  outperformPct: number;
  profitFactor: number;
  estimatedPnlUsdt: number;
  totalFrictionUsdt: number;
  readyToGraduate: boolean;
  graduateReason: string;
  graduationProgress: SimScoutReportData['graduationProgress'] | null;
  trades: SimTradeRecordData[];
}

export interface ScoutConfigWorkbenchBodyProps {
  activeScout: ScoutAccountConfig;
  activeScoutIndex: number;
  activeExtra: ScoutProExtraConfig;
  storeState: CopySignalPersistedState;
  licenseStatus: ScoutLicenseStatusData | null;
  referralConfig: ScoutReferralConfigData;
  simEngineReport: SimEngineReportData | null;
  monitorSnapshot: MonitorSnapshotData | null;
  liveBridgeState: LiveBridgeStateData | null;
  sandboxReport: ScoutSandboxReportView;
  activeMonitorTask: MonitorTaskStatusData | null;
  activeRejectedReason: string | null;
  activeRunMode: 'SIMULATION' | 'LIVE';
  hiddenApiScoutCount: number;
  maxSimScouts: number;
  maxLiveScouts: number;
  maxHiddenReadOnlyScouts: number;
  antiLiqUnlocked: boolean;
  isGraduating: boolean;
  isResettingLedger: boolean;
  sandboxSubTab: 'LEADERBOARD' | 'TRADES' | 'PIPELINE' | 'LIVE_BRIDGE';
  setSandboxSubTab: (tab: 'LEADERBOARD' | 'TRADES' | 'PIPELINE' | 'LIVE_BRIDGE') => void;
  copiedInvite: 'OKX' | 'BINANCE' | null;
  onCopyInviteCode: (ex: 'OKX' | 'BINANCE') => void;
  onSelectScoutId: (scoutId: string) => void;
  onOpenSearchModal: () => void;
  onOpenTierModal: (tier?: ScoutTier, antiLiqAddon?: boolean) => void;
  onExchangeSwitch: (ex: 'OKX' | 'BINANCE') => void;
  onConnectionModeSwitch: (mode: ConnectionMode) => void;
  onRunModeSwitch: (mode: 'SIMULATION' | 'LIVE') => Promise<void> | void;
  onApplyPreset: (preset: (typeof BEGINNER_PRESETS)[number]) => void;
  onResetSandboxLedger: () => Promise<void> | void;
  updateActiveScout: (patch: Partial<ScoutAccountConfig>) => void;
  updateActiveExtra: (patch: Partial<ScoutProExtraConfig>) => void;
}

export const ScoutConfigPanel: React.FC<ScoutConfigPanelProps> = ({ isOpen, onClose }) => {
  const [storeState, setStoreState] = useState<CopySignalPersistedState>(() =>
    copySignalStore.getState()
  );
  const [proExtrasMap, setProExtrasMap] = useState<Record<string, ScoutProExtraConfig>>(() =>
    loadProExtrasMap()
  );
  const [selectedScoutId, setSelectedScoutId] = useState<string>(
    () => copySignalStore.getState().scouts[0]?.id || ''
  );

  const [licenseStatus, setLicenseStatus] = useState<ScoutLicenseStatusData | null>(null);
  const [searchModalOpen, setSearchModalOpen] = useState(false);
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
  const [sandboxSubTab, setSandboxSubTab] = useState<'LEADERBOARD' | 'TRADES' | 'PIPELINE' | 'LIVE_BRIDGE'>(
    'LEADERBOARD'
  );
  const [isResettingLedger, setIsResettingLedger] = useState(false);
  const [isGraduating, setIsGraduating] = useState(false);

  const showToast = useCallback((type: 'success' | 'warn' | 'error', text: string) => {
    setToast({ type, text });
    setTimeout(() => {
      setToast((cur) => (cur?.text === text ? null : cur));
    }, 3800);
  }, []);

  const pendingExtrasSaveRef = useRef(false);

  useEffect(() => {
    if (pendingExtrasSaveRef.current) {
      pendingExtrasSaveRef.current = false;
      saveProExtrasMap(proExtrasMap);
    }
  }, [proExtrasMap]);

  // 订阅 CopySignalStore 实时变更
  useEffect(() => {
    const unsub = copySignalStore.subscribe((next) => {
      setStoreState({ ...next });
    });
    return unsub;
  }, []);

  // 拉取最新六级版本授权与到期状态
  const fetchLicenseStatus = useCallback(async () => {
    try {
      const resp = await fetch('/api/scout/license/status');
      const data = await resp.json().catch(() => null);
      if (resp.ok && data?.success) {
        setLicenseStatus(data);
      }
    } catch {}
  }, []);

  // 拉取动态可配置的欧易/币安官方返佣链接与邀请码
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

  // 拉取阶段三/四双模采集器状态、模拟沙盒战报与实盘桥接状态
  const fetchMonitorAndSimReport = useCallback(async (targetScoutId: string) => {
    try {
      const [monSettled, simSettled, liveSettled] = await Promise.allSettled([
        resilientFetch('/api/scout/monitor/state', { timeoutMs: 10000, retries: 1, skipHealthProbeOnFail: true }),
        resilientFetch(
          `/api/scout/simulation/report${
            targetScoutId ? `?scoutId=${encodeURIComponent(targetScoutId)}` : ''
          }`,
          { timeoutMs: 10000, retries: 1, skipHealthProbeOnFail: true }
        ),
        resilientFetch('/api/scout/live/state', { timeoutMs: 10000, retries: 1, skipHealthProbeOnFail: true }),
      ]);
      if (monSettled.status === 'fulfilled') {
        const monJson = await monSettled.value.json().catch(() => null);
        if (monSettled.value.ok && monJson?.success) setMonitorSnapshot(monJson);
      }
      if (simSettled.status === 'fulfilled') {
        const simJson = await simSettled.value.json().catch(() => null);
        if (simSettled.value.ok && simJson?.success) setSimEngineReport(simJson);
      }
      if (liveSettled.status === 'fulfilled') {
        const liveJson = await liveSettled.value.json().catch(() => null);
        if (liveSettled.value.ok && liveJson?.success) setLiveBridgeState(liveJson);
      }
    } catch {}
  }, []);

  const buildScoutTaskPayload = useCallback(
    (
      s: ScoutAccountConfig,
      ex: ScoutProExtraConfig,
      globalBlacklist: string[],
      fallbackRunMode: 'SIMULATION' | 'LIVE'
    ) => {
      const uiEx: 'OKX' | 'BINANCE' =
        ex.uiExchange || (s.exchange === 'OKX' ? 'OKX' : 'BINANCE');
      const connMode =
        ex.connectionMode ||
        (s.exchange === 'BINANCE_LEAD' || (!s.apiKey && !s.apiSecret)
          ? 'PUBLIC_DIRECT'
          : 'HIDDEN_API');
      const allowList = (ex.symbolAllowlistText || '')
        .split(/[,，\s]+/)
        .map((x) => x.trim().toUpperCase())
        .filter(Boolean);

      return {
        scoutId: s.id,
        scoutName: s.name,
        enabled: s.enabled,
        runMode: ex.runMode || fallbackRunMode || 'SIMULATION',
        exchange: uiEx,
        connectionMode: connMode,
        leadPortfolioId:
          s.leadPortfolioId || s.leadTraderId || ex.leadTraderId || ex.boundTrader?.traderId || '',
        boundTraderNickname:
          ex.boundTrader?.nickname || ex.leadTraderName || s.leadTraderName || s.leadInfo?.nickname || undefined,
        apiKey: s.apiKey,
        apiSecret: s.apiSecret,
        passphrase: s.passphrase,
        followOpen: ex.followOpen ?? true,
        followAdd: ex.followAdd ?? !s.onlyFirstEntryPerSymbol,
        followClose: ex.followClose ?? true,
        onlyFirstEntryPerSymbol: s.onlyFirstEntryPerSymbol,
        ignoreHistoricalPositions: ex.ignoreHistoricalPositions ?? true,
        debounceSeconds: ex.debounceSeconds ?? 3,
        maxSlippagePct: s.maxSlippagePct ?? 0.5,
        directionFilter: ex.directionFilter || 'BOTH',
        symbolAllowlist: allowList,
        symbolBlacklist: globalBlacklist || [],
        sizingMode: s.sizingMode || 'FIXED_NOTIONAL',
        sizeRatio: s.sizeRatio || 1,
        notionalUsdt: s.notionalUsdt || 100,
        maxNotionalUsdt: s.maxNotionalUsdt || 500,
        maxConcurrentPositions: ex.maxConcurrentPositions || 5,
        virtualCapitalUsdt: ex.virtualCapitalUsdt || 1000,
        simSlippagePct: ex.simSlippagePct ?? 0.15,
        simFeePct: ex.simFeePct ?? 0.05,
        dualTrackCompareEnabled: ex.dualTrackCompareEnabled ?? true,
        exitStrategy: s.exitStrategy || 'ASYMMETRIC_RESCUE',
        antiLiqTakeoverEnabled: ex.antiLiqTakeoverEnabled ?? true,
        rescueTriggerLossPct: s.rescueTriggerLossPct ?? -8,
        disconnectFuseSeconds: ex.disconnectFuseSeconds ?? 30,
        abnormalDrawdownFusePct: ex.abnormalDrawdownFusePct ?? 15,
      };
    },
    []
  );

  // 将当前所有侦察兵配置同步至阶段三后端信号采集器与沙盒引擎
  const syncTasksToBackend = useCallback(async () => {
    try {
      const state = copySignalStore.getState();
      const extras = loadProExtrasMap();
      const payloadScouts = state.scouts.map((s) => {
        const ex = extras[s.id] || DEFAULT_EXTRA_CONFIG;
        return buildScoutTaskPayload(
          s,
          ex,
          state.globalConfig.symbolBlacklist || [],
          state.globalConfig.runMode
        );
      });

      const resp = await resilientFetch('/api/scout/monitor/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          runMode: state.globalConfig.runMode,
          globalBlacklist: state.globalConfig.symbolBlacklist || [],
          activeScoutId: selectedScoutId,
          scouts: payloadScouts,
        }),
        timeoutMs: 10000,
        retries: 1,
        skipHealthProbeOnFail: true,
      });
      const data = await resp.json().catch(() => null);
      if (resp.ok && data?.success) {
        if (data.monitor) setMonitorSnapshot(data.monitor);
        if (data.simulation) setSimEngineReport(data.simulation);
      }
    } catch {}
  }, [selectedScoutId, buildScoutTaskPayload]);

  useEffect(() => {
    void fetchReferralConfig();
  }, [fetchReferralConfig]);

  useEffect(() => {
    if (isOpen) {
      void fetchLicenseStatus();
      void fetchReferralConfig();
      void syncTasksToBackend();
      void fetchMonitorAndSimReport(selectedScoutId);
    }
  }, [
    isOpen,
    fetchLicenseStatus,
    fetchReferralConfig,
    syncTasksToBackend,
    fetchMonitorAndSimReport,
    selectedScoutId,
  ]);

  // 面板配置变动时防抖同步给后端信号采集器与沙盒引擎
  useEffect(() => {
    if (!isOpen) return;
    const timer = setTimeout(() => {
      void syncTasksToBackend();
    }, 350);
    return () => clearTimeout(timer);
  }, [isOpen, storeState.scouts, storeState.globalConfig, proExtrasMap, syncTasksToBackend]);

  // 打开工作台时每 3 秒轮询最新战报与信号过滤状态（关闭即释放定时器）
  useEffect(() => {
    if (!isOpen) return;
    const interval = setInterval(() => {
      void fetchMonitorAndSimReport(selectedScoutId);
    }, 3000);
    return () => clearInterval(interval);
  }, [isOpen, selectedScoutId, fetchMonitorAndSimReport]);

  // 自动确保选中有效侦察兵或创建默认1号侦察兵（若列表为空）
  useEffect(() => {
    if (!isOpen) return;
    if (storeState.scouts.length === 0) {
      const defaultId = `SCOUT_${Date.now().toString(36)}`;
      const firstScout: ScoutAccountConfig = {
        id: defaultId,
        name: '侦察兵1',
        exchange: 'OKX',
        targetExchange: 'ACTIVE',
        apiKey: '',
        apiSecret: '',
        passphrase: '',
        leadPortfolioId: '',
        leadTraderId: '',
        leadTraderName: '',
        enabled: false,
        sizingMode: 'FIXED_NOTIONAL',
        sizeRatio: 1,
        maxNotionalUsdt: 500,
        minNotionalPolicy: 'SKIP',
        notionalUsdt: 100,
        maxSlippagePct: 0.5,
        onlyFirstEntryPerSymbol: true,
        exitStrategy: 'ASYMMETRIC_RESCUE',
        rescueTriggerLossPct: -8,
        wsStatus: 'DISCONNECTED',
      };
      copySignalStore.addScout(firstScout);
      setSelectedScoutId(defaultId);
    } else if (!storeState.scouts.some((s) => s.id === selectedScoutId)) {
      setSelectedScoutId(storeState.scouts[0].id);
    }
  }, [isOpen, storeState.scouts, selectedScoutId]);

  const activeScoutIndex = Math.max(
    0,
    storeState.scouts.findIndex((s) => s.id === selectedScoutId)
  );
  const activeScout = storeState.scouts[activeScoutIndex] || null;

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

  const updateActiveExtra = useCallback(
    (patch: Partial<ScoutProExtraConfig>) => {
      if (!activeScout) return;
      pendingExtrasSaveRef.current = true;
      setProExtrasMap((prev) => {
        const current = {
          ...DEFAULT_EXTRA_CONFIG,
          uiExchange: activeScout.exchange === 'OKX' ? 'OKX' : ('BINANCE' as const),
          ...prev[activeScout.id],
        };
        return {
          ...prev,
          [activeScout.id]: { ...current, ...patch },
        };
      });
    },
    [activeScout]
  );

  const updateActiveScout = useCallback(
    (patch: Partial<ScoutAccountConfig>) => {
      if (!activeScout) return;
      copySignalStore.updateScoutPatch(activeScout.id, patch);
    },
    [activeScout]
  );

  const openTierModal = (tier: ScoutTier = 'ADVANCED', antiLiqAddon = false) => {
    setTierModalInitTier(tier);
    setTierModalInitAntiLiq(antiLiqAddon);
    setTierModalOpen(true);
  };

  // 计算当前隐藏小号只读数量
  const hiddenApiScoutCount = useMemo(() => {
    return storeState.scouts.filter((s) => {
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

  const handleAddScout = () => {
    if (ENABLE_COMMERCIAL_LIMIT && storeState.scouts.length >= maxSimScouts) {
      showToast(
        'warn',
        `当前【${licenseStatus?.tierName || '免费试用版'}】最多支持 ${maxSimScouts} 路侦察兵槽位，请升级版本解锁更多槽位`
      );
      openTierModal('ADVANCED', false);
      return;
    }
    const newId = `SCOUT_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
    const newScout: ScoutAccountConfig = {
      id: newId,
      name: getNextDefaultScoutName(storeState.scouts),
      exchange: 'OKX',
      targetExchange: 'ACTIVE',
      apiKey: '',
      apiSecret: '',
      passphrase: '',
      leadPortfolioId: '',
      leadTraderId: '',
      leadTraderName: '',
      enabled: false,
      sizingMode: 'FIXED_NOTIONAL',
      sizeRatio: 1,
      maxNotionalUsdt: 500,
      minNotionalPolicy: 'SKIP',
      notionalUsdt: 100,
      maxSlippagePct: 0.5,
      onlyFirstEntryPerSymbol: true,
      exitStrategy: 'ASYMMETRIC_RESCUE',
      rescueTriggerLossPct: -8,
      wsStatus: 'DISCONNECTED',
    };
    copySignalStore.addScout(newScout);
    setSelectedScoutId(newId);
    showToast('success', `已新增独立侦察兵槽位「${newScout.name}」`);
  };

  const handleRemoveScout = (scoutId: string) => {
    if (storeState.scouts.length <= 1) {
      showToast('warn', '至少保留 1 路侦察兵槽位');
      return;
    }
    copySignalStore.removeScout(scoutId);
    showToast('success', '已移除该侦察兵槽位');
  };

  // 版块 1：绑定全网带单员后的自动联动逻辑
  const handleSelectLeadTrader = (trader: StandardizedLeadTrader) => {
    if (!activeScout) return;

    const nextMode: ConnectionMode = trader.isPositionPublic ? 'PUBLIC_DIRECT' : 'HIDDEN_API';
    if (
      ENABLE_COMMERCIAL_LIMIT &&
      nextMode === 'HIDDEN_API' &&
      activeExtra.connectionMode !== 'HIDDEN_API' &&
      hiddenApiScoutCount >= maxHiddenReadOnlyScouts
    ) {
      showToast(
        'warn',
        `隐藏持仓小号只读监听上限为 ${maxHiddenReadOnlyScouts} 路，当前档位需升级后才可绑定隐藏持仓带单员`
      );
      openTierModal(maxHiddenReadOnlyScouts === 0 ? 'BASIC' : 'ADVANCED', false);
      return;
    }

    const mappedExchange =
      trader.exchange === 'OKX'
        ? 'OKX'
        : trader.isPositionPublic
          ? 'BINANCE_LEAD'
          : 'BINANCE';

    updateActiveScout({
      exchange: mappedExchange,
      leadPortfolioId: trader.traderId,
      leadTraderId: trader.traderId,
      leadTraderName: trader.nickname,
      leadInfo: {
        portfolioId: trader.traderId,
        nickname: trader.nickname,
        positionShow: trader.isPositionPublic,
      },
      ...(trader.isPositionPublic
        ? { apiKey: '', apiSecret: '', passphrase: '' }
        : trader.exchange === 'BINANCE'
          ? { passphrase: '' }
          : {}),
    });

    updateActiveExtra({
      uiExchange: trader.exchange,
      connectionMode: nextMode,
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
        ...(trader.isPrivate ? { isPrivate: true } : {}),
        ...(trader.inviteCode?.trim() ? { inviteCode: trader.inviteCode.trim() } : {}),
        ...(trader.privateDetectReason ? { privateDetectReason: trader.privateDetectReason } : {}),
      },
    });

    if (trader.isPrivate) {
      showToast(
        'warn',
        `已挂载私域带单【${trader.nickname}】，但交易所 App 不会自动跟上：请点击「输入邀请码」记录邀请码并在 ${trader.exchange === 'OKX' ? '欧易' : '币安'} App/Web 用该小号受邀加入`
      );
    } else if (trader.isPositionPublic) {
      showToast(
        'success',
        `已为「${formatScoutDisplayLabel(activeScout)}」绑定公开持仓带单员【${trader.nickname}】，已自动切换为免 API 直连模式`
      );
    } else {
      showToast(
        'warn',
        `已为「${formatScoutDisplayLabel(activeScout)}」绑定隐藏持仓带单员【${trader.nickname}】，请填写小号只读 API${
          trader.exchange === 'OKX' ? '（含 Passphrase）' : ''
        } 完成监听`
      );
    }
  };

  const handleExchangeSwitch = (ex: 'OKX' | 'BINANCE') => {
    if (!activeScout) return;
    const mapped =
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
    if (
      ENABLE_COMMERCIAL_LIMIT &&
      mode === 'HIDDEN_API' &&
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

    const mapped =
      activeExtra.uiExchange === 'OKX'
        ? 'OKX'
        : mode === 'PUBLIC_DIRECT'
          ? 'BINANCE_LEAD'
          : 'BINANCE';
    updateActiveScout({
      exchange: mapped,
      ...(mode === 'PUBLIC_DIRECT' ? { apiKey: '', apiSecret: '', passphrase: '' } : {}),
    });
    updateActiveExtra({ connectionMode: mode });
  };

  // 版块 2：单路侦察兵 模拟 vs 实盘 一键毕业转实盘校验
  const activeRunMode: 'SIMULATION' | 'LIVE' =
    activeExtra.runMode === 'LIVE' ? 'LIVE' : 'SIMULATION';

  const handleRunModeSwitch = async (mode: 'SIMULATION' | 'LIVE') => {
    if (!activeScout) return;
    if (mode === 'SIMULATION') {
      updateActiveExtra({ runMode: 'SIMULATION' });
      try {
        const resp = await fetch('/api/scout/live/demote', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ scoutId: activeScout.id }),
        });
        const data = await resp.json().catch(() => null);
        if (resp.ok && data?.state) setLiveBridgeState(data.state);
      } catch {}
      showToast(
        'success',
        `已将「${formatScoutDisplayLabel(activeScout)}」切回【模拟沙盒试运行】（若主账号尚有存量实盘仓位，仍保留独立风控保护）`
      );
      return;
    }

    if (ENABLE_COMMERCIAL_LIMIT && licenseStatus?.isExpired) {
      showToast('error', '当前授权已到期，无法切换为实盘执行（存量实盘仓位仍受风控保护），请先续费激活');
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
      const cfgPayload = buildScoutTaskPayload(
        activeScout,
        { ...activeExtra, runMode: 'LIVE' },
        storeState.globalConfig.symbolBlacklist || [],
        'LIVE'
      );
      const resp = await fetch('/api/scout/live/graduate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          config: cfgPayload,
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
      setSandboxSubTab('LIVE_BRIDGE');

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
    setTimeout(() => setCopiedInvite((cur) => (cur === ex ? null : cur)), 1500);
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

  // 获取当前侦察兵的高仿真双轨沙盒战报（直连后端 scoutSimulationEngine 真实结算数据）
  const activeSimReport: SimScoutReportData | null = useMemo(() => {
    if (!activeScout || !simEngineReport) return null;
    return simEngineReport.reportsByScout?.[activeScout.id] || null;
  }, [activeScout, simEngineReport]);

  const activeMonitorTask: MonitorTaskStatusData | null = useMemo(() => {
    if (!activeScout || !monitorSnapshot) return null;
    return monitorSnapshot.tasks.find((t) => t.scoutId === activeScout.id) || null;
  }, [activeScout, monitorSnapshot]);

  const activeRejectedReason = useMemo(() => {
    if (!activeScout || !monitorSnapshot) return null;
    return (
      monitorSnapshot.rejectedTasks.find((r) => r.scoutId === activeScout.id)?.reason ||
      activeMonitorTask?.lastError ||
      null
    );
  }, [activeScout, monitorSnapshot, activeMonitorTask]);

  const sandboxReport = useMemo(() => {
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
      graduateReason: '点击右上角开启此路监听后，双轨模拟沙盒将自动按实时盘口、滑点、手续费与8H资金费率核算战报',
      graduationProgress: null,
      trades: [] as SimTradeRecordData[],
    };
  }, [activeSimReport]);

  if (!isOpen) return null;

  const slotTagPrefix = `SCOUT_${String(activeScoutIndex + 1).padStart(2, '0')}_${
    (activeScout?.name || 'SCOUT').replace(/\s+/g, '').slice(0, 10)
  }`;

  // 4 阶段到期提醒横幅判定（7天 / 48小时 / 24小时 / 已过期）
  const renderExpiryBanner = () => {
    if (!ENABLE_COMMERCIAL_LIMIT || !licenseStatus) return null;
    if (licenseStatus.isExpired || licenseStatus.reminderLevel === 'EXPIRED') {
      return (
        <div className="px-4 py-2.5 bg-rose-950/75 border-b border-rose-500/50 flex flex-wrap items-center justify-between gap-2 text-xs">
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
            className="px-3 py-1 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-bold"
          >
            立即续费恢复
          </button>
        </div>
      );
    }
    if (licenseStatus.remainingHours <= 24) {
      return (
        <div className="px-4 py-2.5 bg-orange-950/70 border-b border-orange-500/50 flex flex-wrap items-center justify-between gap-2 text-xs">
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
            className="px-3 py-1 rounded-lg bg-orange-600 hover:bg-orange-500 text-white font-bold"
          >
            抢先续费累加
          </button>
        </div>
      );
    }
    if (licenseStatus.remainingHours <= 48 || licenseStatus.reminderLevel === 'URGENT') {
      return (
        <div className="px-4 py-2.5 bg-amber-950/60 border-b border-amber-500/45 flex flex-wrap items-center justify-between gap-2 text-xs">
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
            className="px-3 py-1 rounded-lg bg-amber-600 hover:bg-amber-500 text-white font-bold"
          >
            立即续费 / 升级
          </button>
        </div>
      );
    }
    if (licenseStatus.remainingDays <= 7 || licenseStatus.reminderLevel === 'WARNING') {
      return (
        <div className="px-4 py-2 bg-indigo-950/55 border-b border-indigo-500/35 flex flex-wrap items-center justify-between gap-2 text-xs">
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
            className="px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-bold"
          >
            查看续费方案
          </button>
        </div>
      );
    }
    return null;
  };

  return (
    <div className="fixed inset-0 z-[10010] bg-slate-950/85 backdrop-blur-md flex items-center justify-center p-3 sm:p-5 animate-in fade-in duration-150">
      <div className="w-full max-w-[1360px] h-[94vh] bg-slate-900 border border-slate-700/80 rounded-2xl shadow-2xl flex flex-col overflow-hidden">
        {/* Modal Header */}
        <div className="px-5 py-3.5 bg-slate-950 border-b border-slate-800 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-cyan-500/15 border border-cyan-500/35 flex items-center justify-center text-cyan-400">
              <Activity size={20} />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h1 className="text-base font-black text-white tracking-tight">
                  侦察兵四大功能配置工作台
                </h1>
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-500/15 border border-emerald-500/35 text-[11px] font-bold text-emerald-300">
                  <Lock size={11} /> 物理信号隔离 · 独立记账互不串台
                </span>
              </div>
              <p className="text-[11px] text-slate-400 mt-0.5">
                先搜公开持仓带单员 0 成本模拟验证 → 再按需转实盘并挂载防爆仓引擎保护
              </p>
            </div>
          </div>

          {/* Right License Summary & Actions */}
          <div className="flex items-center gap-2 flex-wrap">
            {licenseStatus && (
              <div className="px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-700 flex items-center gap-2 text-xs">
                <Crown size={14} className="text-amber-400" />
                <span className="font-bold text-white">{licenseStatus.tierName}</span>
                <span className="text-slate-500">|</span>
                <span
                  className={`font-mono font-bold ${
                    licenseStatus.isExpired ? 'text-rose-400' : 'text-emerald-400'
                  }`}
                >
                  {licenseStatus.isExpired ? '已到期' : `剩余 ${licenseStatus.remainingDays} 天`}
                </span>
                <span className="text-slate-500 hidden md:inline">|</span>
                <span className="text-[11px] text-slate-400 hidden md:inline">
                  槽位 {storeState.scouts.length}/{maxSimScouts >= 999 ? '∞' : maxSimScouts} · 实盘{' '}
                  {maxLiveScouts >= 999 ? '∞' : maxLiveScouts} 路
                </span>
              </div>
            )}

            <button
              type="button"
              onClick={() => openTierModal('ADVANCED', false)}
              className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-bold text-slate-200 transition-colors"
            >
              版本权益对比
            </button>
            <button
              type="button"
              onClick={() => openTierModal('ADVANCED', false)}
              className="px-3.5 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-500 text-xs font-black text-white flex items-center gap-1.5 shadow-lg shadow-amber-950/40"
            >
              <Crown size={13} /> 立即升级 / 激活
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-white"
              title="关闭侦察兵配置中心"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {/* 4-Stage Expiry Reminder Banner */}
        {renderExpiryBanner()}

        {/* Top Scout Slot Tabs Bar */}
        <div className="px-5 py-2.5 bg-slate-950/60 border-b border-slate-800 flex items-center justify-between gap-3 overflow-x-auto custom-scrollbar">
          <div className="flex items-center gap-2 min-w-0">
            {storeState.scouts.map((scout) => {
              const isSelected = scout.id === activeScout?.id;
                const extra = proExtrasMap[scout.id];
              const isPublicDirect = extra
                ? extra.connectionMode === 'PUBLIC_DIRECT'
                : scout.exchange === 'BINANCE_LEAD' || !scout.apiKey;
              const slotTask = monitorSnapshot?.tasks.find((t) => t.scoutId === scout.id);
              const hiddenBadge = !isPublicDirect
                ? resolveHiddenApiChannelDisplay(slotTask, scout.enabled)
                : null;
              const { leadTraderName, leadTraderId } = getBoundLeadTraderDisplay(scout, extra);
              const tabTooltip = leadTraderName
                ? `当前绑定带单员：${leadTraderName}${leadTraderId ? ` (${leadTraderId})` : ''}`
                : leadTraderId
                  ? `当前绑定带单员 ID：${leadTraderId}`
                  : '暂未绑定带单员';
              return (
                <div
                  key={scout.id}
                  onClick={() => setSelectedScoutId(scout.id)}
                  title={
                    hiddenBadge
                      ? `${tabTooltip} · ${hiddenBadge.badgeText}`
                      : tabTooltip
                  }
                  className={`group px-3 py-1.5 rounded-xl border text-xs font-bold flex items-center gap-2 cursor-pointer shrink-0 transition-all ${
                    isSelected
                      ? 'bg-indigo-600/20 border-indigo-500 text-white shadow'
                      : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-700'
                  }`}
                >
                  <span
                    className={`w-2 h-2 rounded-full ${
                      scout.enabled ? 'bg-emerald-400 animate-pulse' : 'bg-slate-600'
                    }`}
                  />
                  <span className="max-w-[160px] truncate">
                    {formatScoutDisplayLabel(scout)}
                  </span>
                  <span
                    className={`text-[10px] px-1.5 py-0.2 rounded font-bold ${
                      extra?.runMode === 'LIVE'
                        ? 'bg-rose-500/20 text-rose-300 border border-rose-500/35'
                        : 'bg-cyan-500/15 text-cyan-300'
                    }`}
                  >
                    {extra?.runMode === 'LIVE' ? '实盘' : '模拟'}
                  </span>
                  <span
                    className={`text-[10px] px-1.5 py-0.2 rounded ${
                      isPublicDirect
                        ? 'bg-emerald-500/15 text-emerald-300'
                        : hiddenBadge?.tone === 'ERROR'
                          ? 'bg-rose-500/20 text-rose-300 border border-rose-500/35'
                          : hiddenBadge?.tone === 'WS'
                            ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                            : 'bg-amber-500/15 text-amber-300'
                    }`}
                  >
                    {isPublicDirect
                      ? '公开直连'
                      : scout.enabled && hiddenBadge
                        ? hiddenBadge.shortLabel
                        : '小号API'}
                  </span>
                  {storeState.scouts.length > 1 && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleRemoveScout(scout.id);
                      }}
                      className="opacity-50 group-hover:opacity-100 text-slate-400 hover:text-rose-400"
                      title="移除此侦察兵"
                    >
                      <Trash2 size={12} />
                    </button>
                  )}
                </div>
              );
            })}

            <button
              type="button"
              onClick={handleAddScout}
              className="px-3 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-xs font-bold text-white flex items-center gap-1 shrink-0 transition-all"
            >
              <Plus size={14} /> 新增侦察兵
            </button>
          </div>

          {activeScout && (
            <button
              type="button"
              onClick={() => updateActiveScout({ enabled: !activeScout.enabled })}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-black flex items-center gap-1.5 shrink-0 border transition-all ${
                activeScout.enabled
                  ? 'bg-emerald-600/20 border-emerald-500/50 text-emerald-300 hover:bg-emerald-600/30'
                  : 'bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700'
              }`}
            >
              {activeScout.enabled ? (
                <>
                  <Pause size={13} /> 监听运行中（点击暂停）
                </>
              ) : (
                <>
                  <Play size={13} /> 已暂停（点击开启此路）
                </>
              )}
            </button>
          )}
        </div>

        {/* Toast Feedback */}
        {toast && (
          <div className="mx-5 mt-3">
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
          </div>
        )}

        {/* Main 4-Section Grid Content */}
        {activeScout && (
          <ScoutConfigWorkbenchBody
            activeScout={activeScout}
            activeScoutIndex={activeScoutIndex}
            activeExtra={activeExtra}
            storeState={storeState}
            licenseStatus={licenseStatus}
            referralConfig={referralConfig}
            simEngineReport={simEngineReport}
            monitorSnapshot={monitorSnapshot}
            liveBridgeState={liveBridgeState}
            sandboxReport={sandboxReport}
            activeMonitorTask={activeMonitorTask}
            activeRejectedReason={activeRejectedReason}
            activeRunMode={activeRunMode}
            hiddenApiScoutCount={hiddenApiScoutCount}
            maxSimScouts={maxSimScouts}
            maxLiveScouts={maxLiveScouts}
            maxHiddenReadOnlyScouts={maxHiddenReadOnlyScouts}
            antiLiqUnlocked={antiLiqUnlocked}
            isGraduating={isGraduating}
            isResettingLedger={isResettingLedger}
            sandboxSubTab={sandboxSubTab}
            setSandboxSubTab={setSandboxSubTab}
            copiedInvite={copiedInvite}
            onCopyInviteCode={handleCopyInviteCode}
            onSelectScoutId={setSelectedScoutId}
            onOpenSearchModal={() => setSearchModalOpen(true)}
            onOpenTierModal={openTierModal}
            onExchangeSwitch={handleExchangeSwitch}
            onConnectionModeSwitch={handleConnectionModeSwitch}
            onRunModeSwitch={handleRunModeSwitch}
            onApplyPreset={handleApplyPreset}
            onResetSandboxLedger={handleResetSandboxLedger}
            updateActiveScout={updateActiveScout}
            updateActiveExtra={updateActiveExtra}
          />
        )}
      </div>

      {/* Sub-Modals */}
      <LeadTraderSearchModal
        isOpen={searchModalOpen}
        onClose={() => setSearchModalOpen(false)}
        initialExchange={activeExtra.uiExchange}
        onSelectTrader={handleSelectLeadTrader}
      />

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

export function ScoutConfigWorkbenchBody({
  activeScout,
  activeScoutIndex,
  activeExtra,
  storeState,
  licenseStatus,
  referralConfig,
  simEngineReport,
  monitorSnapshot,
  liveBridgeState,
  sandboxReport,
  activeMonitorTask,
  activeRejectedReason,
  activeRunMode,
  hiddenApiScoutCount,
  maxSimScouts,
  maxLiveScouts,
  maxHiddenReadOnlyScouts,
  antiLiqUnlocked,
  isGraduating,
  isResettingLedger,
  sandboxSubTab,
  setSandboxSubTab,
  copiedInvite,
  onCopyInviteCode,
  onSelectScoutId,
  onOpenSearchModal,
  onOpenTierModal,
  onExchangeSwitch: _onExchangeSwitch,
  onConnectionModeSwitch,
  onRunModeSwitch,
  onApplyPreset,
  onResetSandboxLedger,
  updateActiveScout,
  updateActiveExtra,
}: ScoutConfigWorkbenchBodyProps) {
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [manualEntryOpen, setManualEntryOpen] = useState(false);

  const slotTagPrefix = `SCOUT_${String(activeScoutIndex + 1).padStart(2, '0')}_${
    (activeScout.name || 'SCOUT').replace(/\s+/g, '').slice(0, 10)
  }`;
  const handleConnectionModeSwitch = onConnectionModeSwitch;
  const handleRunModeSwitch = onRunModeSwitch;
  const handleApplyPreset = onApplyPreset;
  const handleResetSandboxLedger = onResetSandboxLedger;
  const handleCopyInviteCode = onCopyInviteCode;
  const setSearchModalOpen = (open: boolean) => {
    if (open) onOpenSearchModal();
  };
  const openTierModal = onOpenTierModal;
  const setSelectedScoutId = onSelectScoutId;

  const allExtrasMap = useMemo(() => loadProExtrasMap(), [storeState.scouts, activeExtra]);

  const {
    leadTraderId: resolvedBoundLeadId,
    leadTraderName: resolvedBoundLeadName,
  } = getBoundLeadTraderDisplay(activeScout, activeExtra);

  const isTraderBound = Boolean(
    activeExtra.boundTrader ||
      resolvedBoundLeadId ||
      resolvedBoundLeadName ||
      (activeExtra.connectionMode === 'HIDDEN_API' && activeScout.apiKey.trim())
  );
  const showBoundDetails = isTraderBound || manualEntryOpen;

  return (
    <div className="flex-1 overflow-y-auto overflow-x-hidden p-4 sm:p-5 space-y-5 custom-scrollbar">
      {/* ===================================================================== */}
      {/* ① 选一位带单员                                                        */}
      {/* ===================================================================== */}
      <section className="rounded-2xl bg-slate-950/80 border border-slate-800 p-5 space-y-4 shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800/80 pb-3.5">
          <div>
            <h2 className="text-base font-black text-white flex items-center gap-2.5">
              <span className="w-7 h-7 rounded-xl bg-indigo-500/20 border border-indigo-500/40 text-indigo-300 flex items-center justify-center text-sm font-black">
                ①
              </span>
              <span>选一位带单员</span>
            </h2>
            <p className="text-xs text-slate-400 mt-1">
              先挑一位战绩稳健的带单员作为信号源；公开持仓带单员无需填写任何 API 密钥即可免费直连试跑。
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {isTraderBound ? (
              <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl bg-emerald-500/15 border border-emerald-500/40 text-xs font-bold text-emerald-300">
                ✅ 已绑定
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl bg-slate-900 border border-slate-700 text-xs font-bold text-slate-400">
                ⚪ 待选择
              </span>
            )}
            {showBoundDetails && (
              <button
                type="button"
                onClick={() => setSearchModalOpen(true)}
                className="px-3.5 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-xs font-black text-white flex items-center gap-1.5 shadow transition-colors cursor-pointer"
              >
                <Search size={13} /> 更换带单员
              </button>
            )}
          </div>
        </div>

        {/* Unbound State: Prominent Centered CTA */}
        {!showBoundDetails ? (
          <div className="rounded-2xl bg-gradient-to-b from-indigo-950/35 to-slate-900/70 border border-dashed border-indigo-500/40 p-6 sm:p-8 flex flex-col items-center justify-center text-center space-y-3">
            <button
              type="button"
              onClick={() => setSearchModalOpen(true)}
              className="px-6 py-3.5 rounded-2xl bg-gradient-to-r from-indigo-600 to-cyan-600 hover:from-indigo-500 hover:to-cyan-500 text-sm sm:text-base font-black text-white flex items-center gap-2.5 shadow-xl shadow-indigo-950/60 transition-all hover:scale-[1.01] cursor-pointer"
            >
              <Search size={18} />
              🔍 点击挑选全网带单员（免费0资金试跑）
            </button>
            <p className="text-xs text-slate-400 max-w-xl">
              支持按 7/30/90 天收益率、胜率与低回撤筛选欧易 / 币安带单员，默认筛选公开持仓，免跟单名额直接监听
            </p>
            <button
              type="button"
              onClick={() => setManualEntryOpen(true)}
              className="text-xs text-slate-400 hover:text-cyan-300 underline underline-offset-4 transition-colors cursor-pointer pt-1"
            >
              已有小号只读 API？点击手动填写
            </button>
          </div>
        ) : (
          <div className="space-y-4">
            {/* Concise Bound Trader Info Card */}
            <div className="p-4 rounded-2xl bg-slate-900/90 border border-slate-800 space-y-3">
              {activeExtra.boundTrader || resolvedBoundLeadName ? (
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-500/15 border border-indigo-500/30 text-indigo-300 font-bold">
                        带单员
                      </span>
                      <span className="text-base font-black text-white">
                        {activeExtra.boundTrader?.nickname || resolvedBoundLeadName}
                      </span>
                      <span className="text-[11px] font-mono px-2 py-0.5 rounded-md bg-slate-800 text-cyan-300 font-bold">
                        {(activeExtra.boundTrader?.exchange || activeExtra.uiExchange) === 'OKX'
                          ? '欧易 OKX'
                          : '币安 Binance'}
                      </span>
                      {activeExtra.connectionMode === 'PUBLIC_DIRECT' ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-bold bg-emerald-500/15 text-emerald-300 border border-emerald-500/35">
                          <ShieldCheck size={12} /> 公开持仓 · 免API直连
                        </span>
                      ) : (
                        <>
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-bold bg-amber-500/15 text-amber-300 border border-amber-500/35">
                            <KeyRound size={12} /> 隐藏持仓 · 小号只读API
                          </span>
                          {(() => {
                            const ch = resolveHiddenApiChannelDisplay(
                              activeMonitorTask,
                              activeScout.enabled
                            );
                            return (
                              <span
                                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-bold border ${
                                  ch.tone === 'WS'
                                    ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
                                    : ch.tone === 'FALLBACK'
                                      ? 'bg-amber-500/15 text-amber-300 border-amber-500/35'
                                      : ch.tone === 'ERROR'
                                        ? 'bg-rose-500/15 text-rose-300 border-rose-500/40'
                                        : 'bg-slate-800 text-slate-300 border-slate-700'
                                }`}
                              >
                                {ch.badgeText}
                              </span>
                            );
                          })()}
                        </>
                      )}
                    </div>
                    <div className="text-xs font-mono text-slate-500 mt-1">
                      带单 ID：{activeExtra.boundTrader?.traderId || resolvedBoundLeadId || '未填写'}
                    </div>
                  </div>

                  <div className="flex items-center gap-4 shrink-0">
                    {typeof activeExtra.boundTrader?.roi30d === 'number' && (
                      <div className="text-right">
                        <div className="text-[11px] text-slate-500">30日收益</div>
                        <div className="text-sm font-mono font-black text-emerald-400">
                          {activeExtra.boundTrader.roi30d >= 0 ? '+' : ''}
                          {activeExtra.boundTrader.roi30d.toFixed(1)}%
                        </div>
                      </div>
                    )}
                    {typeof activeExtra.boundTrader?.scoutScore === 'number' && (
                      <div className="text-right">
                        <div className="text-[11px] text-slate-500">综合评分</div>
                        <div className="text-sm font-mono font-black text-indigo-300">
                          {activeExtra.boundTrader.scoutScore}
                        </div>
                      </div>
                    )}
                    <button
                      type="button"
                      onClick={() => setSearchModalOpen(true)}
                      className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-indigo-600 text-xs font-bold text-slate-200 hover:text-white border border-slate-700 transition-colors cursor-pointer"
                    >
                      更换
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
                  <span>手动配置模式：如需监听隐藏持仓带单员，请下方切换「小号只读API」；也可前往雷达粘贴 ID 精准直查</span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setSearchModalOpen(true)}
                      className="px-3 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-bold cursor-pointer"
                    >
                      去雷达挑选
                    </button>
                    {!isTraderBound && (
                      <button
                        type="button"
                        onClick={() => setManualEntryOpen(false)}
                        className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 cursor-pointer"
                      >
                        收起
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* Bound Trader Live Positions (Default Expanded + Auto-Loaded, Manual Collapse Supported) */}
              {(activeExtra.boundTrader ||
                (activeScout.leadPortfolioId || '').trim() ||
                activeExtra.connectionMode === 'HIDDEN_API') && (() => {
                const resolvedExchange =
                  activeExtra.boundTrader?.exchange || activeExtra.uiExchange;
                const resolvedTraderId =
                  (activeScout.leadPortfolioId || '').trim() ||
                  activeExtra.boundTrader?.traderId ||
                  '';
                const resolvedIsPublic =
                  activeExtra.connectionMode === 'PUBLIC_DIRECT' &&
                  (activeExtra.boundTrader
                    ? activeExtra.boundTrader.isPositionPublic
                    : Boolean(resolvedTraderId));
                const isRateLimitedTask =
                  activeMonitorTask?.status === 'ERROR' &&
                  Boolean(
                    activeMonitorTask.rateLimited ||
                      /90801003|429|频率限制|冷却/i.test(activeMonitorTask.lastError || '')
                  );
                const syncedSnapshot =
                  activeMonitorTask &&
                  (activeMonitorTask.baselineInitialized ||
                    activeMonitorTask.lastError ||
                    activeMonitorTask.channelErrorDetail ||
                    Array.isArray(activeMonitorTask.detectedPositions))
                    ? {
                        isRunning: activeMonitorTask.status === 'RUNNING',
                        isRateLimitedCooldown: isRateLimitedTask,
                        cooldownRemainingMs: activeMonitorTask.cooldownRemainingMs,
                        status: activeMonitorTask.status,
                        lastSuccessAt: activeMonitorTask.lastSuccessAt,
                        lastProbeAt: activeMonitorTask.lastProbeAt,
                        channelLabel: activeMonitorTask.channelStatusLabel,
                        okxProbeTrace:
                          activeMonitorTask.lastProbeTrace || activeScout.okxProbeTrace,
                        balanceSummary:
                          typeof activeMonitorTask.subAccountAvailableUsdt === 'number' ||
                          typeof activeMonitorTask.subAccountTotalUsdt === 'number' ||
                          typeof activeMonitorTask.subAccountFundingUsdt === 'number' ||
                          activeMonitorTask.subAccountBalanceError
                            ? {
                                totalBalance: Number(
                                  activeMonitorTask.subAccountTotalUsdt ??
                                    activeScout.accountBalance?.totalBalance ??
                                    0
                                ),
                                availableMargin: Number(
                                  activeMonitorTask.subAccountAvailableUsdt ??
                                    activeScout.accountBalance?.availableMargin ??
                                    0
                                ),
                                usedMargin: Number(
                                  activeMonitorTask.subAccountUsedMarginUsdt ??
                                    activeScout.accountBalance?.usedMargin ??
                                    0
                                ),
                                ...(typeof activeMonitorTask.subAccountFundingUsdt === 'number'
                                  ? { fundingBalance: activeMonitorTask.subAccountFundingUsdt }
                                  : {}),
                                ...(activeMonitorTask.subAccountBalanceError
                                  ? { balanceError: activeMonitorTask.subAccountBalanceError }
                                  : {}),
                              }
                            : activeScout.accountBalance || null,
                        lastError: activeMonitorTask.lastError,
                        channelErrorDetail: activeMonitorTask.channelErrorDetail,
                        binanceCopyWalletOnly: activeMonitorTask.binanceCopyWalletOnly,
                        binanceCopyWalletUsdt: activeMonitorTask.binanceCopyWalletUsdt,
                        binanceSapiStatusNote: activeMonitorTask.binanceSapiStatusNote,
                        positions: Array.isArray(activeMonitorTask.detectedPositions)
                          ? activeMonitorTask.detectedPositions
                          : [],
                      }
                    : null;

                return (
                  <div className="pt-2 border-t border-slate-800/80">
                    <TraderLivePositionsDrawer
                      scoutId={activeScout.id}
                      exchange={resolvedExchange}
                      traderId={resolvedTraderId}
                      isPositionPublic={resolvedIsPublic}
                      connectionMode={activeExtra.connectionMode}
                      hiddenApiCredentials={{
                        apiKey: activeScout.apiKey,
                        apiSecret: activeScout.apiSecret,
                        passphrase: activeScout.passphrase,
                      }}
                      defaultExpanded={true}
                      autoLoad={true}
                      persistKey={`bound:${activeScout.id}:${resolvedExchange}:${resolvedTraderId}`}
                      syncedSnapshot={syncedSnapshot}
                      onOkxProbeSuccess={(res) => {
                        copySignalStore.updateScoutPatch(activeScout.id, {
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
                );
              })()}

              {/* Connection Mode Switch ONLY (Ultra-Minimalist for PUBLIC_DIRECT; Expand Read-Only API Form Only for HIDDEN_API) */}
              <div className="pt-2 border-t border-slate-800/80 text-xs flex flex-wrap items-center justify-between gap-3">
                <label className="text-slate-400 flex items-center gap-1 shrink-0">
                  信号读取方式
                  <TipBadge text="公开持仓免API直连即可监听；若对方隐藏了持仓，则切换小号只读API监听" />
                </label>
                <div className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-slate-950 border border-slate-800 w-full sm:w-auto sm:min-w-[300px]">
                  <button
                    type="button"
                    onClick={() => handleConnectionModeSwitch('PUBLIC_DIRECT')}
                    className={`py-1.5 px-3 rounded-lg text-[11px] font-bold transition-all cursor-pointer truncate ${
                      activeExtra.connectionMode === 'PUBLIC_DIRECT'
                        ? 'bg-emerald-600 text-white'
                        : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    公开免API直连
                  </button>
                  <button
                    type="button"
                    onClick={() => handleConnectionModeSwitch('HIDDEN_API')}
                    className={`py-1.5 px-3 rounded-lg text-[11px] font-bold transition-all cursor-pointer truncate ${
                      activeExtra.connectionMode === 'HIDDEN_API'
                        ? 'bg-amber-600 text-white'
                        : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    小号只读API ({hiddenApiScoutCount}/
                    {maxHiddenReadOnlyScouts >= 999 ? '∞' : maxHiddenReadOnlyScouts})
                  </button>
                </div>
              </div>

              {/* Conditional Area: Expand Read-Only API Inputs ONLY when HIDDEN_API is selected */}
              {activeExtra.connectionMode === 'HIDDEN_API' && (
                <div className="rounded-xl bg-amber-950/20 border border-amber-500/35 p-3.5 space-y-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-amber-300 font-bold">
                      <KeyRound size={15} />
                      隐藏持仓监听：请填写侦察兵小号「只读 API」（
                      {activeExtra.uiExchange === 'OKX' ? '欧易 OKX' : '币安 Binance'}）
                    </div>
                    <span className="text-[10px] px-2 py-0.5 rounded bg-amber-500/15 text-amber-200 border border-amber-500/30">
                      安全提示：切勿勾选交易或提现权限
                    </span>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <div>
                      <label className="block text-slate-400 mb-1">只读 API Key</label>
                      <input
                        type="text"
                        value={activeScout.apiKey}
                        onChange={(e) => updateActiveScout({ apiKey: e.target.value })}
                        placeholder="填入小号只读 API Key"
                        className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-white focus:outline-none focus:border-amber-500"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1">只读 Secret Key</label>
                      <input
                        type="password"
                        value={activeScout.apiSecret}
                        onChange={(e) => updateActiveScout({ apiSecret: e.target.value })}
                        placeholder="填入小号 Secret Key"
                        className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-white focus:outline-none focus:border-amber-500"
                      />
                    </div>
                  </div>

                  {activeExtra.uiExchange === 'OKX' && (
                    <div>
                      <label className="text-amber-300 mb-1 flex items-center gap-1 font-semibold">
                        欧易 Passphrase（API 密码）
                        <TipBadge text="欧易创建 API 时自行设置的密码短语；切换为币安时会自动隐藏" />
                      </label>
                      <input
                        type="password"
                        value={activeScout.passphrase || ''}
                        onChange={(e) => updateActiveScout({ passphrase: e.target.value })}
                        placeholder="填入创建欧易只读 API 时设置的 Passphrase"
                        className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-amber-500/40 font-mono text-white focus:outline-none focus:border-amber-400"
                      />
                    </div>
                  )}

                  {/* Dual-Engine Channel Live Status Badge + Sub-Account Low-Balance Warning */}
                  <HiddenApiChannelStatusCard
                    task={activeMonitorTask}
                    enabled={activeScout.enabled}
                    exchange={activeExtra.uiExchange}
                  />
                </div>
              )}
            </div>
          </div>
        )}

        {/* Lightweight Slim Official Rebate Tip Bar at Bottom of Step 1 */}
        <div className="rounded-xl bg-slate-900/75 border border-slate-800/90 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2 text-slate-300 min-w-0">
            <Gift size={15} className="text-amber-400 shrink-0" />
            <span className="truncate">
              <strong className="text-slate-200">官方返佣注册通道：</strong>
              {referralConfig.okx.enabled || referralConfig.binance.enabled
                ? referralConfig.okx.enabled
                  ? referralConfig.okx.benefitText
                  : referralConfig.binance.benefitText
                : '小号监听 & 实盘开单省手续费通道（配置启用后展示注册链接与邀请码）'}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {(['OKX', 'BINANCE'] as const).map((ex) => {
              const item = ex === 'OKX' ? referralConfig.okx : referralConfig.binance;
              const cleanUrl = (item.inviteUrl || '').trim();
              const cleanCode = (item.inviteCode || '').trim();
              const isChannelReady = Boolean(item.enabled && cleanUrl);

              return (
                <div
                  key={ex}
                  className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-950 border border-slate-800"
                  title={item.benefitText || undefined}
                >
                  <span className="font-bold text-slate-300 text-[11px]">
                    {ex === 'OKX' ? '欧易' : '币安'}
                  </span>
                  {isChannelReady ? (
                    <a
                      href={cleanUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="px-2 py-0.5 rounded bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-[11px] inline-flex items-center gap-1 transition-colors"
                    >
                      一键注册 <ExternalLink size={10} />
                    </a>
                  ) : (
                    <span className="text-slate-500 text-[11px]">通道配置中</span>
                  )}
                  {item.enabled && cleanCode && (
                    <button
                      type="button"
                      onClick={() => handleCopyInviteCode(ex)}
                      className="px-2 py-0.5 rounded bg-emerald-600/25 hover:bg-emerald-600/40 border border-emerald-500/35 text-emerald-200 font-mono text-[11px] inline-flex items-center gap-1 transition-colors cursor-pointer"
                      title={`点击复制 ${ex} 邀请码`}
                    >
                      {copiedInvite === ex ? (
                        <>
                          <Check size={10} className="text-emerald-400" /> 已复制
                        </>
                      ) : (
                        <>
                          <Copy size={10} /> {cleanCode}
                        </>
                      )}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </section>

      {/* ===================================================================== */}
      {/* ② 选择运行模式                                                        */}
      {/* ===================================================================== */}
      <section className="rounded-2xl bg-slate-950/80 border border-slate-800 p-5 space-y-4 shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800/80 pb-3.5">
          <div>
            <h2 className="text-base font-black text-white flex items-center gap-2.5">
              <span className="w-7 h-7 rounded-xl bg-cyan-500/20 border border-cyan-500/40 text-cyan-300 flex items-center justify-center text-sm font-black">
                ②
              </span>
              <span>选择运行模式</span>
            </h2>
            <p className="text-xs text-slate-400 mt-1">
              新手推荐先选「模拟沙盒」搭配下方一键预设包免费试跑，跑赢后再一键转入实盘真钱跟单。
            </p>
          </div>

          <span
            className={`px-2.5 py-1 rounded-xl text-xs font-bold border ${
              activeRunMode === 'LIVE'
                ? 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                : 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
            }`}
          >
            {activeRunMode === 'LIVE' ? '🚀 实盘模式' : '🧪 模拟沙盒模式'}
          </span>
        </div>

        {/* Two Large Side-by-Side Radio Selection Cards */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
          <button
            type="button"
            onClick={() => void handleRunModeSwitch('SIMULATION')}
            className={`p-4 rounded-2xl border-2 text-left transition-all cursor-pointer flex items-start justify-between gap-3 ${
              activeRunMode === 'SIMULATION'
                ? 'bg-emerald-950/35 border-emerald-500 shadow-lg shadow-emerald-950/30'
                : 'bg-slate-900/70 border-slate-800 hover:border-slate-600'
            }`}
          >
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <span className="text-sm font-black text-white">🧪 模拟沙盒试运行</span>
                <span className="text-[10px] px-2 py-0.5 rounded-md bg-emerald-500/20 text-emerald-300 font-bold">
                  新手推荐
                </span>
              </div>
              <p className="text-xs text-slate-400">
                用虚拟资金免费试跑，绝不动真钱，可先观察战报再决定是否上实盘
              </p>
            </div>
            <div
              className={`w-5 h-5 rounded-full border-2 flex items-center justify-center shrink-0 mt-0.5 ${
                activeRunMode === 'SIMULATION'
                  ? 'border-emerald-400 bg-emerald-500 text-slate-950'
                  : 'border-slate-600'
              }`}
            >
              {activeRunMode === 'SIMULATION' && <Check size={12} strokeWidth={3} />}
            </div>
          </button>

          <button
            type="button"
            disabled={isGraduating}
            onClick={() => void handleRunModeSwitch('LIVE')}
            className={`p-4 rounded-2xl border-2 text-left transition-all cursor-pointer flex items-start justify-between gap-3 disabled:opacity-60 ${
              activeRunMode === 'LIVE'
                ? 'bg-rose-950/35 border-rose-500 shadow-lg shadow-rose-950/30'
                : 'bg-slate-900/70 border-slate-800 hover:border-slate-600'
            }`}
          >
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <span className="text-sm font-black text-white flex items-center gap-1.5">
                  {maxLiveScouts <= 0 && <Lock size={13} className="text-amber-400" />}
                  🚀 {isGraduating ? '校验毕业转实盘中...' : '实盘正式执行'}
                </span>
                <span className="text-[10px] px-2 py-0.5 rounded-md bg-slate-800 text-slate-300 font-mono">
                  实盘槽位 {maxLiveScouts >= 999 ? '∞' : maxLiveScouts} 路
                </span>
              </div>
              <p className="text-xs text-slate-400">
                连接主账号真金白银自动跟单，支持独立止盈止损与防爆仓护航
              </p>
            </div>
            <div
              className={`w-5 h-5 rounded-full border-2 flex items-center justify-center shrink-0 mt-0.5 ${
                activeRunMode === 'LIVE'
                  ? 'border-rose-400 bg-rose-500 text-white'
                  : 'border-slate-600'
              }`}
            >
              {activeRunMode === 'LIVE' && <Check size={12} strokeWidth={3} />}
            </div>
          </button>
        </div>

        {/* Highlighted Simulation Mode Tools: Beginner Presets + Dual-Track Toggle */}
        {activeRunMode === 'SIMULATION' && (
          <div className="space-y-3.5 pt-1">
            {/* Beginner One-Click Presets */}
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-bold text-slate-200 flex items-center gap-1.5">
                  <Zap size={14} className="text-amber-400" />
                  新手一键预设（点击自动填好下方资金与防爆仓推荐参数）
                </span>
                <span className="text-[11px] text-slate-500">
                  当前虚拟本金 {activeExtra.virtualCapitalUsdt}U（可在下方高级参数中修改）
                </span>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                {BEGINNER_PRESETS.map((preset) => {
                  const isActive = activeExtra.activePreset === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => handleApplyPreset(preset)}
                      className={`p-3.5 rounded-2xl border text-left transition-all cursor-pointer ${
                        isActive
                          ? 'bg-indigo-600/20 border-indigo-400 shadow'
                          : 'bg-slate-900/80 border-slate-800 hover:border-slate-600'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-black text-white">{preset.title}</span>
                        <span className="text-[10px] px-2 py-0.5 rounded-md bg-indigo-500/20 text-indigo-300 border border-indigo-500/35">
                          {preset.badge}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-400 mt-1.5 leading-relaxed">
                        {preset.desc}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Dual-Track Compare Toggle */}
            <label className="p-3.5 rounded-2xl bg-slate-900/85 border border-slate-800 flex items-center justify-between gap-3 cursor-pointer hover:border-slate-700 transition-colors">
              <div className="text-xs">
                <div className="font-bold text-slate-200 flex items-center gap-1.5">
                  开启「原版跟单 vs 防爆仓护航」双轨对比
                  <TipBadge text="同一批信号同时对比“无保护原版直接跟”与“叠加本系统防爆仓对冲救赎”后的回撤与收益差异" />
                </div>
                <div className="text-[11px] text-slate-400 mt-0.5">
                  用真实数据直观对比：如果只跟带单员 vs 叠加本系统防爆仓保护，能少亏多少、多赚多少
                </div>
              </div>
              <input
                type="checkbox"
                checked={activeExtra.dualTrackCompareEnabled}
                onChange={(e) =>
                  updateActiveExtra({ dualTrackCompareEnabled: e.target.checked })
                }
                className="w-4 h-4 rounded border-slate-600 bg-slate-950 text-cyan-500 shrink-0"
              />
            </label>
          </div>
        )}

        {/* Real-Time Dual-Track Simulation Battle Report + Graduation */}
        <div className="p-4 rounded-2xl bg-slate-900/80 border border-slate-800 space-y-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-black text-white flex items-center gap-1.5 flex-wrap">
              <TrendingUp size={15} className="text-emerald-400" />
              实时战报对比与转实盘评估
              <span className="px-2 py-0.5 rounded-md bg-indigo-500/20 border border-indigo-400/40 text-indigo-200 text-[10px] font-bold">
                {formatScoutDisplayLabel(activeScout)}
              </span>
              <span className="px-2 py-0.5 rounded-md bg-slate-800 border border-slate-700 text-cyan-300 text-[10px] font-bold">
                带单员：{resolvedBoundLeadName || '未绑定'}
              </span>
              {sandboxReport.readyToGraduate && (
                <span className="px-2 py-0.5 rounded-md bg-emerald-500/20 border border-emerald-400/50 text-emerald-300 text-[10px] font-black animate-pulse">
                  连续达标 · 建议转实盘
                </span>
              )}
            </span>
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-mono text-slate-400">
                信号 {sandboxReport.totalSignals} · 救赎 {sandboxReport.rescuedCount} · 损耗{' '}
                {sandboxReport.totalFrictionUsdt}U
              </span>
              <button
                type="button"
                onClick={handleResetSandboxLedger}
                disabled={isResettingLedger}
                className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-[11px] font-bold flex items-center gap-1 disabled:opacity-50 cursor-pointer"
                title="重置本路侦察兵模拟账本重新测试"
              >
                <RotateCcw size={11} /> 重置账本
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="p-3 rounded-xl bg-slate-950/80 border border-slate-800 space-y-1">
              <div className="flex items-center justify-between text-[11px] text-slate-500">
                <span>对照组 · 原版照搬（无防爆仓）</span>
                <span>胜率 {sandboxReport.originalWinRate}%</span>
              </div>
              <div className="flex items-baseline justify-between">
                <span
                  className={`font-mono font-bold text-sm ${
                    sandboxReport.originalNetRoi >= 0 ? 'text-slate-200' : 'text-rose-400'
                  }`}
                >
                  净收益 {sandboxReport.originalNetRoi >= 0 ? '+' : ''}
                  {sandboxReport.originalNetRoi}%
                </span>
                <span className="font-mono text-xs text-rose-400">
                  最大回撤 -{sandboxReport.originalDd}%
                </span>
              </div>
            </div>

            <div className="p-3 rounded-xl bg-emerald-950/30 border border-emerald-500/35 space-y-1">
              <div className="flex items-center justify-between text-[11px] text-emerald-300">
                <span>
                  {activeExtra.dualTrackCompareEnabled ? '实验组 · 本系统防爆仓护航' : '当前沙盒'}
                </span>
                <span>
                  胜率 {sandboxReport.protectedWinRate}% · 盈亏比 {sandboxReport.profitFactor}
                </span>
              </div>
              <div className="flex items-baseline justify-between">
                <span
                  className={`font-mono font-black text-sm ${
                    sandboxReport.protectedNetRoi >= 0 ? 'text-emerald-400' : 'text-rose-400'
                  }`}
                >
                  净收益 {sandboxReport.protectedNetRoi >= 0 ? '+' : ''}
                  {sandboxReport.protectedNetRoi}%
                </span>
                <span className="font-mono text-xs text-cyan-300">
                  最大回撤 -{sandboxReport.protectedDd}%
                </span>
              </div>
            </div>
          </div>

          <div
            className={`px-3 py-2 rounded-xl border text-[11px] leading-relaxed flex flex-wrap items-center justify-between gap-2 ${
              sandboxReport.readyToGraduate
                ? 'bg-emerald-950/45 border-emerald-500/45 text-emerald-200'
                : 'bg-slate-950/70 border-slate-800 text-slate-400'
            }`}
          >
            <span>{sandboxReport.graduateReason}</span>
            <span className="font-mono font-bold text-cyan-300 shrink-0">
              护航组跑赢原版 {sandboxReport.outperformPct >= 0 ? '+' : ''}
              {sandboxReport.outperformPct}%
            </span>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-0.5">
            <div className="text-xs text-slate-400">
              沙盒净盈亏：
              <span
                className={`font-mono font-bold ml-1 ${
                  sandboxReport.estimatedPnlUsdt >= 0 ? 'text-emerald-400' : 'text-rose-400'
                }`}
              >
                {sandboxReport.estimatedPnlUsdt >= 0 ? '+' : ''}
                {sandboxReport.estimatedPnlUsdt} U
              </span>
            </div>

            {activeRunMode === 'LIVE' ? (
              <button
                type="button"
                onClick={() => void handleRunModeSwitch('SIMULATION')}
                className="px-3.5 py-2 rounded-xl text-xs font-black text-amber-200 bg-amber-950/60 hover:bg-amber-900/70 border border-amber-500/45 flex items-center gap-1.5 transition-all cursor-pointer"
              >
                <RotateCcw size={13} /> 已转实盘 · 切回模拟沙盒
              </button>
            ) : (
              <button
                type="button"
                disabled={isGraduating}
                onClick={() => void handleRunModeSwitch('LIVE')}
                className={`px-4 py-2 rounded-xl text-xs font-black text-white flex items-center gap-1.5 shadow-lg transition-all disabled:opacity-60 cursor-pointer ${
                  sandboxReport.readyToGraduate
                    ? 'bg-gradient-to-r from-emerald-500 via-teal-500 to-cyan-500 hover:brightness-110 ring-2 ring-emerald-400/50 animate-pulse'
                    : 'bg-gradient-to-r from-emerald-600 to-cyan-600 hover:from-emerald-500 hover:to-cyan-500'
                }`}
              >
                <ArrowUpRight size={14} /> {isGraduating ? '毕业转实盘处理中...' : '一键毕业转实盘'}
              </button>
            )}
          </div>
        </div>

        {/* Live Safe Bridge & Expiry Fallback Banner */}
        {(activeRunMode === 'LIVE' ||
          liveBridgeState?.expiryGuardActive ||
          (liveBridgeState?.activeSlots.length || 0) > 0) && (
          <div
            className={`px-4 py-3 rounded-xl border text-xs flex flex-wrap items-center justify-between gap-2 ${
              liveBridgeState?.expiryGuardActive
                ? 'bg-rose-950/50 border-rose-500/45 text-rose-200'
                : 'bg-slate-900/90 border-cyan-500/35 text-slate-200'
            }`}
          >
            <div className="flex items-center gap-2 flex-wrap">
              <ShieldCheck
                size={16}
                className={
                  liveBridgeState?.expiryGuardActive
                    ? 'text-rose-400 shrink-0'
                    : antiLiqUnlocked
                      ? 'text-emerald-400 shrink-0'
                      : 'text-amber-400 shrink-0'
                }
              />
              {liveBridgeState?.expiryGuardActive ? (
                <span>
                  <strong>【授权到期安全兜底运行中】</strong>
                  已自动停止新开仓，但仍继续保护已有{' '}
                  <span className="font-mono font-bold text-emerald-300">
                    {liveBridgeState.activeSlots.length}
                  </span>{' '}
                  个实盘仓位的平仓、止盈止损与防爆仓直至清仓。
                </span>
              ) : (
                <span>
                  <strong>实盘安全桥接：</strong>
                  {antiLiqUnlocked && activeExtra.antiLiqTakeoverEnabled
                    ? '🛡️ 已开启防爆仓保护，实盘仓位亏到红线将自动接入主系统对冲救盘'
                    : '🎯 当前未开启防爆仓联动，实盘仓位将按基础独立止盈止损运行'}
                </span>
              )}
            </div>

            <div className="flex items-center gap-2 text-[11px] font-mono">
              <span className="px-2 py-0.5 rounded bg-slate-950 border border-slate-700 text-cyan-300">
                实盘席位 {liveBridgeState?.usedLiveSlots ?? 0}/
                {maxLiveScouts >= 999 ? '∞' : maxLiveScouts}
              </span>
              <span className="px-2 py-0.5 rounded bg-slate-950 border border-slate-700 text-emerald-300">
                存量实盘仓位 {liveBridgeState?.activeSlots.length ?? 0}
              </span>
            </div>
          </div>
        )}

        {/* Rejected / Error Alert from Signal Monitor */}
        {activeRejectedReason && (
          <div className="px-3.5 py-2.5 rounded-xl bg-amber-950/45 border border-amber-500/40 text-xs text-amber-200 flex items-center gap-2">
            <AlertTriangle size={15} className="text-amber-400 shrink-0" />
            <span>采集提示：{activeRejectedReason}</span>
          </div>
        )}

        {/* Horse-Race Leaderboard / Simulated Fill Trades / Signal Pipeline / Live Bridge Sub-Panel */}
        <div className="rounded-2xl bg-slate-900/70 border border-slate-800 overflow-hidden text-xs">
          <div className="px-4 py-2.5 bg-slate-950/80 border-b border-slate-800 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 flex-wrap">
              <button
                type="button"
                onClick={() => setSandboxSubTab('LEADERBOARD')}
                className={`px-3 py-1 rounded-lg font-bold flex items-center gap-1.5 transition-all cursor-pointer ${
                  sandboxSubTab === 'LEADERBOARD'
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-400 hover:text-white bg-slate-900'
                }`}
              >
                <Trophy size={13} /> 多路赛马排行榜 ({simEngineReport?.leaderboard.length || 0})
              </button>
              <button
                type="button"
                onClick={() => setSandboxSubTab('TRADES')}
                className={`px-3 py-1 rounded-lg font-bold flex items-center gap-1.5 transition-all cursor-pointer ${
                  sandboxSubTab === 'TRADES'
                    ? 'bg-cyan-600 text-white'
                    : 'text-slate-400 hover:text-white bg-slate-900'
                }`}
              >
                <ListOrdered size={13} /> 模拟成交明细 ({sandboxReport.trades.length})
              </button>
              <button
                type="button"
                onClick={() => setSandboxSubTab('PIPELINE')}
                className={`px-3 py-1 rounded-lg font-bold flex items-center gap-1.5 transition-all cursor-pointer ${
                  sandboxSubTab === 'PIPELINE'
                    ? 'bg-emerald-600 text-white'
                    : 'text-slate-400 hover:text-white bg-slate-900'
                }`}
              >
                <Radio size={13} /> 信号监听与过滤日志
              </button>
              <button
                type="button"
                onClick={() => setSandboxSubTab('LIVE_BRIDGE')}
                className={`px-3 py-1 rounded-lg font-bold flex items-center gap-1.5 transition-all cursor-pointer ${
                  sandboxSubTab === 'LIVE_BRIDGE'
                    ? 'bg-rose-600 text-white'
                    : 'text-slate-400 hover:text-white bg-slate-900'
                }`}
              >
                <ShieldCheck size={13} /> 实盘持仓风控 ({liveBridgeState?.activeSlots.length || 0})
              </button>
            </div>

            {monitorSnapshot && (
              <div className="text-[11px] font-mono text-slate-400 flex items-center gap-3">
                <span>
                  活跃 模拟 {monitorSnapshot.quotaUsage.activeSimCount}/
                  {maxSimScouts >= 999 ? '∞' : maxSimScouts} · 实盘{' '}
                  {monitorSnapshot.quotaUsage.activeLiveCount}/
                  {maxLiveScouts >= 999 ? '∞' : maxLiveScouts}
                </span>
                <span>公共缓存 {monitorSnapshot.publicCacheSize} 路</span>
              </div>
            )}
          </div>

          <div className="p-3 max-h-60 overflow-y-auto custom-scrollbar">
            {sandboxSubTab === 'LEADERBOARD' && (
              <div>
                {!simEngineReport || simEngineReport.leaderboard.length === 0 ? (
                  <div className="py-5 text-center text-slate-500">
                    暂无模拟赛马榜单数据，点击底部「▶️ 启动当前侦察兵」后将自动生成各路对比排行
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="text-[11px] text-slate-500 border-b border-slate-800">
                          <th className="py-1.5 px-2">排名</th>
                          <th className="py-1.5 px-2">侦察兵 / 带单员</th>
                          <th className="py-1.5 px-2">护航净收益</th>
                          <th className="py-1.5 px-2">对照组收益</th>
                          <th className="py-1.5 px-2">跑赢原版</th>
                          <th className="py-1.5 px-2">胜率 / 盈亏比</th>
                          <th className="py-1.5 px-2">最大回撤</th>
                          <th className="py-1.5 px-2">救赎/成交</th>
                          <th className="py-1.5 px-2 text-right">毕业状态</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/60 font-mono text-[11px]">
                        {simEngineReport.leaderboard.map((row) => {
                          const localScout = storeState.scouts.find((s) => s.id === row.scoutId);
                          const rowExtra =
                            row.scoutId === activeScout.id ? activeExtra : allExtrasMap[row.scoutId];
                          const resolvedLocal = getBoundLeadTraderDisplay(localScout, rowExtra);
                          const resolvedDisplay = resolveScoutDisplayById(
                            storeState.scouts,
                            row.scoutId,
                            row.scoutName
                          );
                          const displayTraderName =
                            resolvedLocal.leadTraderName || row.boundTraderNickname || '';
                          return (
                            <tr
                              key={row.scoutId}
                              onClick={() => setSelectedScoutId(row.scoutId)}
                              className={`cursor-pointer transition-colors ${
                                row.scoutId === activeScout.id
                                  ? 'bg-indigo-950/40'
                                  : 'hover:bg-slate-800/40'
                              }`}
                            >
                              <td className="py-2 px-2 font-black text-amber-400">#{row.rank}</td>
                              <td className="py-2 px-2 font-sans">
                                <div className="font-bold text-white">{resolvedDisplay.label}</div>
                                <div className="text-[10px] text-slate-400">
                                  {row.exchange} · 带单员：{displayTraderName || '未绑定带单员'}
                                </div>
                              </td>
                            <td
                              className={`py-2 px-2 font-bold ${
                                row.protectedNetRoiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'
                              }`}
                            >
                              {row.protectedNetRoiPct >= 0 ? '+' : ''}
                              {row.protectedNetRoiPct}% ({row.protectedNetPnlUsdt >= 0 ? '+' : ''}
                              {row.protectedNetPnlUsdt}U)
                            </td>
                            <td className="py-2 px-2 text-slate-300">
                              {row.baselineNetRoiPct >= 0 ? '+' : ''}
                              {row.baselineNetRoiPct}%
                            </td>
                            <td
                              className={`py-2 px-2 font-bold ${
                                row.outperformPct >= 0 ? 'text-cyan-300' : 'text-amber-300'
                              }`}
                            >
                              {row.outperformPct >= 0 ? '+' : ''}
                              {row.outperformPct}%
                            </td>
                            <td className="py-2 px-2 text-slate-300">
                              {row.protectedWinRate}% / {row.protectedProfitFactor}
                            </td>
                            <td className="py-2 px-2 text-rose-300">
                              -{row.protectedMaxDdPct}% (原-{row.baselineMaxDdPct}%)
                            </td>
                            <td className="py-2 px-2 text-slate-400">
                              {row.rescuedCount}次 / {row.totalTrades}笔
                            </td>
                            <td className="py-2 px-2 text-right font-sans">
                              {row.readyToGraduate ? (
                                <span className="px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 font-bold text-[10px]">
                                  可毕业转实盘
                                </span>
                              ) : (
                                <span className="px-2 py-0.5 rounded bg-slate-800 text-slate-400 text-[10px]">
                                  试跑积累中
                                </span>
                              )}
                            </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}

            {sandboxSubTab === 'TRADES' && (
              <div>
                {sandboxReport.trades.length === 0 ? (
                  <div className="py-5 text-center text-slate-500">
                    尚无模拟成交记录，当侦察兵捕获到开平仓信号时将在此展示模拟成交明细
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="text-[11px] text-slate-500 border-b border-slate-800">
                          <th className="py-1.5 px-2">时间</th>
                          <th className="py-1.5 px-2">账本轨道</th>
                          <th className="py-1.5 px-2">币种 / 方向</th>
                          <th className="py-1.5 px-2">动作</th>
                          <th className="py-1.5 px-2">含滑点成交价</th>
                          <th className="py-1.5 px-2">名义价值</th>
                          <th className="py-1.5 px-2">手续费 / 资费</th>
                          <th className="py-1.5 px-2">净盈亏</th>
                          <th className="py-1.5 px-2">说明</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/60 font-mono text-[11px]">
                        {sandboxReport.trades.slice(0, 40).map((t) => (
                          <tr key={t.tradeId} className="hover:bg-slate-800/35">
                            <td className="py-1.5 px-2 text-slate-400">
                              {new Date(t.timestamp).toLocaleTimeString()}
                            </td>
                            <td className="py-1.5 px-2 font-sans">
                              <span
                                className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                                  t.track === 'PROTECTED'
                                    ? 'bg-emerald-500/15 text-emerald-300'
                                    : 'bg-slate-800 text-slate-300'
                                }`}
                              >
                                {t.track === 'PROTECTED' ? '护航组' : '对照组'}
                              </span>
                            </td>
                            <td className="py-1.5 px-2 font-bold text-white">
                              {t.symbol}{' '}
                              <span
                                className={
                                  t.positionSide === 'LONG' ? 'text-emerald-400' : 'text-rose-400'
                                }
                              >
                                {t.positionSide}
                              </span>
                            </td>
                            <td className="py-1.5 px-2 text-cyan-300">{t.action}</td>
                            <td className="py-1.5 px-2 text-slate-200">{t.execPrice}</td>
                            <td className="py-1.5 px-2 text-slate-300">{t.notionalUsdt}U</td>
                            <td className="py-1.5 px-2 text-amber-300">
                              -{t.feeUsdt} / -{t.fundingUsdt}
                            </td>
                            <td
                              className={`py-1.5 px-2 font-bold ${
                                t.realizedPnlUsdt >= 0 ? 'text-emerald-400' : 'text-rose-400'
                              }`}
                            >
                              {t.realizedPnlUsdt >= 0 ? '+' : ''}
                              {t.realizedPnlUsdt}U
                            </td>
                            <td className="py-1.5 px-2 font-sans text-slate-400">{t.reason}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}

            {sandboxSubTab === 'PIPELINE' && (
              <div className="space-y-2.5">
                {!activeMonitorTask ? (
                  <div className="py-4 text-center text-slate-500">
                    当前侦察兵尚未启动后台监听，请点击底部「▶️ 启动当前侦察兵」开始实时采集
                  </div>
                ) : (
                  <>
                    {activeMonitorTask.connectionMode === 'HIDDEN_API' && (
                      <HiddenApiChannelStatusCard
                        task={activeMonitorTask}
                        enabled={activeScout.enabled}
                        exchange={activeMonitorTask.exchange}
                        compact={true}
                      />
                    )}
                    <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-[11px]">
                      <div className="p-2 rounded-lg bg-slate-950 border border-slate-800">
                        <div className="text-slate-500">采集状态</div>
                        <div className="font-bold text-emerald-300 mt-0.5">
                          {activeMonitorTask.connectionMode === 'HIDDEN_API'
                            ? resolveHiddenApiChannelDisplay(activeMonitorTask, activeScout.enabled)
                                .badgeText
                            : activeMonitorTask.status}
                        </div>
                      </div>
                      <div className="p-2 rounded-lg bg-slate-950 border border-slate-800">
                        <div className="text-slate-500">老仓不追高过滤</div>
                        <div className="font-mono font-bold text-slate-200 mt-0.5">
                          {activeMonitorTask.filterStats.historicalIgnored} 个
                        </div>
                      </div>
                      <div className="p-2 rounded-lg bg-slate-950 border border-slate-800">
                        <div className="text-slate-500">防抖毛刺拦截</div>
                        <div className="font-mono font-bold text-amber-300 mt-0.5">
                          {activeMonitorTask.filterStats.debouncedCancelled} 次
                        </div>
                      </div>
                      <div className="p-2 rounded-lg bg-slate-950 border border-slate-800">
                        <div className="text-slate-500">滑点超限拦截</div>
                        <div className="font-mono font-bold text-rose-300 mt-0.5">
                          {activeMonitorTask.filterStats.slippageRejected} 次
                        </div>
                      </div>
                      <div className="p-2 rounded-lg bg-slate-950 border border-slate-800">
                        <div className="text-slate-500">有效放行信号</div>
                        <div className="font-mono font-bold text-cyan-300 mt-0.5">
                          {activeMonitorTask.filterStats.emittedSignals} 条
                        </div>
                      </div>
                    </div>

                    <div className="space-y-1">
                      {activeMonitorTask.recentFilterLogs.length === 0 ? (
                        <div className="text-slate-500 text-center py-2">
                          监听心跳正常（追踪当前持仓 {activeMonitorTask.activeTrackedCount} 个），等待新开平仓异动...
                        </div>
                      ) : (
                        activeMonitorTask.recentFilterLogs.slice(0, 12).map((log) => (
                          <div
                            key={log.id}
                            className="px-2.5 py-1.5 rounded-lg bg-slate-950/80 border border-slate-800/80 flex items-center justify-between gap-2 text-[11px]"
                          >
                            <span className="font-mono text-slate-400 shrink-0">
                              {new Date(log.timestamp).toLocaleTimeString()}
                            </span>
                            <span className="font-mono font-bold text-white shrink-0">
                              {log.symbol} [{log.action}]
                            </span>
                            <span className="text-slate-300 truncate flex-1">{log.detail}</span>
                          </div>
                        ))
                      )}
                    </div>
                  </>
                )}
              </div>
            )}

            {sandboxSubTab === 'LIVE_BRIDGE' && (
              <div className="space-y-3">
                {!liveBridgeState ||
                (liveBridgeState.activeSlots.length === 0 && liveBridgeState.logs.length === 0) ? (
                  <div className="py-5 text-center text-slate-500">
                    暂无实盘桥接存量仓位或投递日志；当侦察兵通过「一键毕业转实盘」触发实盘开仓后，将在此实时展示防爆仓打标状态与到期兜底保护详情
                  </div>
                ) : (
                  <>
                    {liveBridgeState.activeSlots.length > 0 && (
                      <div className="overflow-x-auto">
                        <table className="w-full text-left border-collapse">
                          <thead>
                            <tr className="text-[11px] text-slate-500 border-b border-slate-800">
                              <th className="py-1.5 px-2">侦察兵 / 交易所</th>
                              <th className="py-1.5 px-2">币种 / 方向</th>
                              <th className="py-1.5 px-2">名义价值</th>
                              <th className="py-1.5 px-2">开仓 / 实时价</th>
                              <th className="py-1.5 px-2">浮动盈亏</th>
                              <th className="py-1.5 px-2">防爆仓与兜底归属</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-800/60 font-mono text-[11px]">
                            {liveBridgeState.activeSlots.map((slot) => {
                              const localScout = storeState.scouts.find((s) => s.id === slot.scoutId);
                              const slotExtra =
                                slot.scoutId === activeScout.id
                                  ? activeExtra
                                  : allExtrasMap[slot.scoutId];
                              const resolvedLocal = getBoundLeadTraderDisplay(localScout, slotExtra);
                              const resolvedDisplay = resolveScoutDisplayById(
                                storeState.scouts,
                                slot.scoutId,
                                slot.scoutName
                              );
                              const displayTraderName =
                                resolvedLocal.leadTraderName || slot.boundTraderNickname || '';
                              return (
                              <tr key={slot.slotId} className="hover:bg-slate-800/35">
                                <td className="py-1.5 px-2 font-sans">
                                  <div className="font-bold text-white">{resolvedDisplay.label}</div>
                                  <div className="text-[10px] text-slate-500">
                                    {slot.exchange}
                                    {displayTraderName ? ` · 带单员：${displayTraderName}` : ''}
                                  </div>
                                </td>
                                <td className="py-1.5 px-2 font-bold text-white">
                                  {slot.symbol}{' '}
                                  <span
                                    className={
                                      slot.positionSide === 'LONG'
                                        ? 'text-emerald-400'
                                        : 'text-rose-400'
                                    }
                                  >
                                    {slot.positionSide}
                                  </span>
                                </td>
                                <td className="py-1.5 px-2 text-slate-300">{slot.notionalUsdt}U</td>
                                <td className="py-1.5 px-2 text-slate-300">
                                  {slot.entryPrice} / {slot.currentMarkPrice}
                                </td>
                                <td
                                  className={`py-1.5 px-2 font-bold ${
                                    slot.unrealizedPnlPct >= 0 ? 'text-emerald-400' : 'text-rose-400'
                                  }`}
                                >
                                  {slot.unrealizedPnlPct >= 0 ? '+' : ''}
                                  {slot.unrealizedPnlPct.toFixed(2)}%
                                </td>
                                <td className="py-1.5 px-2 font-sans">
                                  <div className="flex flex-wrap items-center gap-1">
                                    <span
                                      className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                                        slot.antiLiqProtected
                                          ? 'bg-emerald-500/15 text-emerald-300'
                                          : 'bg-amber-500/15 text-amber-300'
                                      }`}
                                    >
                                      {slot.antiLiqProtected ? '已挂防爆仓' : '独立止盈止损'}
                                    </span>
                                    {slot.retainedAfterExpiry && (
                                      <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-rose-500/20 text-rose-300">
                                        到期保底护航中
                                      </span>
                                    )}
                                  </div>
                                </td>
                              </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}

                    <div className="space-y-1">
                      {liveBridgeState.logs.slice(0, 8).map((log) => (
                        <div
                          key={log.id}
                          className="px-2.5 py-1.5 rounded-lg bg-slate-950/80 border border-slate-800/80 flex items-center justify-between gap-2 text-[11px]"
                        >
                          <span className="font-mono text-slate-400 shrink-0">
                            {new Date(log.timestamp).toLocaleTimeString()}
                          </span>
                          <span className="font-mono font-bold text-white shrink-0">
                            {log.symbol} [{log.action}]
                          </span>
                          <span className="text-slate-300 truncate flex-1">{log.detail}</span>
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* ===================================================================== */}
      {/* ③ 资金与保本设置（仅保留 3 项核心设置）                               */}
      {/* ===================================================================== */}
      <section className="rounded-2xl bg-slate-950/80 border border-slate-800 p-5 space-y-4 shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800/80 pb-3.5">
          <div>
            <h2 className="text-base font-black text-white flex items-center gap-2.5">
              <span className="w-7 h-7 rounded-xl bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 flex items-center justify-center text-sm font-black">
                ③
              </span>
              <span>资金与保本设置</span>
            </h2>
            <p className="text-xs text-slate-400 mt-1">
              只需设定以下 3 个核心项目即可直接启动：每笔投入多少钱、赚了怎么平仓、亏了要不要防爆仓兜底。
            </p>
          </div>
          <span className="px-2.5 py-1 rounded-xl bg-indigo-500/15 border border-indigo-500/35 text-[11px] font-mono font-bold text-indigo-300">
            独立记账标签：{slotTagPrefix}
          </span>
        </div>

        {/* 1. 单笔投入金额 / 比例 */}
        <div className="p-4 rounded-2xl bg-slate-900/75 border border-slate-800 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-black text-white">1. 单笔投入金额 / 比例</span>
            <span className="text-[11px] text-slate-400">
              推荐选「固定名义金额」，不管带单员开多少倍杠杆，每笔只按你设定的金额开单
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
            <div>
              <label className="text-slate-400 mb-1 flex items-center gap-1">
                定仓计算方式
                <TipBadge text="固定金额最适合新手（每单固定名义价值 U），也可按比例或 1:1 镜像" />
              </label>
              <select
                value={activeScout.sizingMode || 'FIXED_NOTIONAL'}
                onChange={(e) => updateActiveScout({ sizingMode: e.target.value as any })}
                className="w-full px-3 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-white focus:outline-none focus:border-emerald-500"
              >
                <option value="FIXED_NOTIONAL">固定名义金额 (USDT) · 新手推荐</option>
                <option value="PROPORTIONAL">按比例缩放 (倍率)</option>
                <option value="MIRROR_1_TO_1">1:1 等量镜像</option>
              </select>
            </div>

            <div>
              <label className="text-slate-400 mb-1 flex items-center gap-1">
                {activeScout.sizingMode === 'PROPORTIONAL'
                  ? '跟随比例倍数'
                  : '单笔下单金额 (U)'}
                <TipBadge text="每笔跟单仓位的合约名义价值（如 100U）或按带单员仓位比例缩放" />
              </label>
              {activeScout.sizingMode === 'PROPORTIONAL' ? (
                <EditableNumberInput
                  min={0.1}
                  max={10}
                  step={0.1}
                  fallbackValue={1}
                  value={activeScout.sizeRatio || 1}
                  onValueChange={(v) =>
                    updateActiveScout({ sizeRatio: Math.max(0.1, v) })
                  }
                  className="w-full px-3 py-2.5 rounded-xl bg-slate-950 border border-slate-700 font-mono text-white focus:outline-none focus:border-emerald-500"
                />
              ) : (
                <EditableNumberInput
                  min={10}
                  step={10}
                  fallbackValue={100}
                  value={activeScout.notionalUsdt}
                  onValueChange={(v) =>
                    updateActiveScout({
                      notionalUsdt: Math.max(10, v),
                    })
                  }
                  className="w-full px-3 py-2.5 rounded-xl bg-slate-950 border border-slate-700 font-mono text-white focus:outline-none focus:border-emerald-500"
                />
              )}
            </div>
          </div>
        </div>

        {/* 2. 出场方式三选一 */}
        <div className="p-4 rounded-2xl bg-slate-900/75 border border-slate-800 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-black text-white flex items-center gap-1.5">
              <Sliders size={14} className="text-cyan-400" />
              2. 出场方式三选一
            </span>
            <span className="text-[11px] text-slate-400">
              决定开单成交后，由谁负责平仓锁利或止损
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
            {([
              {
                mode: 'STRICT_FOLLOW' as ExitStrategyMode,
                title: '1. 随信号平仓',
                desc: '带单员什么时候平仓，你就完全同步跟着平仓出场。',
              },
              {
                mode: 'RESCUE_ONLY' as ExitStrategyMode,
                title: '2. 自主止盈止损',
                desc: '只借带单员的开仓方向，何时止盈止损全按你主系统自己的规则执行。',
              },
              {
                mode: 'ASYMMETRIC_RESCUE' as ExitStrategyMode,
                title: '3. 混合移动止盈（推荐）',
                desc: '赚钱时跟随或移动锁利；一旦亏到红线，立即交由防爆仓引擎接管救盘。',
              },
            ]).map((item) => {
              const selected = activeScout.exitStrategy === item.mode;
              return (
                <button
                  key={item.mode}
                  type="button"
                  onClick={() => updateActiveScout({ exitStrategy: item.mode })}
                  className={`p-3.5 rounded-2xl border-2 text-left transition-all cursor-pointer ${
                    selected
                      ? 'bg-cyan-600/20 border-cyan-400 shadow'
                      : 'bg-slate-950/70 border-slate-800 hover:border-slate-600'
                  }`}
                >
                  <div className="font-black text-white flex items-center justify-between gap-2">
                    <span>{item.title}</span>
                    {selected && <Check size={14} className="text-cyan-300 shrink-0" />}
                  </div>
                  <div className="text-[11px] text-slate-400 mt-1.5 leading-relaxed">
                    {item.desc}
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {/* 3. 防爆仓保护开关 */}
        <div
          className={`p-4 rounded-2xl border space-y-3 text-xs ${
            antiLiqUnlocked
              ? 'bg-emerald-950/20 border-emerald-500/35'
              : 'bg-amber-950/20 border-amber-500/35'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {antiLiqUnlocked ? (
                <ShieldCheck size={17} className="text-emerald-400 shrink-0" />
              ) : (
                <Lock size={17} className="text-amber-400 shrink-0" />
              )}
              <span className="font-black text-white">3. 防爆仓保护开关（防带单员扛单爆仓）</span>
              <TipBadge text="开启后，当跟单仓位亏损触及下方设定的红线时，主系统会自动对冲防爆仓并屏蔽带单员割肉指令" />
            </div>

            {antiLiqUnlocked ? (
              <label className="inline-flex items-center gap-2 cursor-pointer px-3 py-1.5 rounded-xl bg-slate-950/70 border border-slate-800">
                <span className="text-xs font-bold text-emerald-300">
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
                  openTierModal(
                    licenseStatus?.tier === 'INTERMEDIATE' ? 'INTERMEDIATE' : 'BASIC',
                    true
                  )
                }
                className="px-3.5 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-500 text-white font-black flex items-center gap-1 cursor-pointer"
              >
                <Crown size={12} /> 单独开通防爆仓
              </button>
            )}
          </div>

          {antiLiqUnlocked ? (
            <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-center">
              <div className="sm:col-span-4">
                <label className="text-slate-300 mb-1 flex items-center gap-1">
                  接管触发浮亏红线 (%)
                  <TipBadge text="填负数，例如 -8 表示价格反向亏损 8% 时触发主系统防爆仓对冲接管" />
                </label>
                <EditableNumberInput
                  max={-1}
                  min={-50}
                  step={1}
                  fallbackValue={-8}
                  disabled={!activeExtra.antiLiqTakeoverEnabled}
                  value={activeScout.rescueTriggerLossPct}
                  onValueChange={(v) =>
                    updateActiveScout({
                      rescueTriggerLossPct: Math.min(-1, v),
                    })
                  }
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 font-mono text-white disabled:opacity-50 focus:outline-none focus:border-emerald-500"
                />
              </div>
              <div className="sm:col-span-8 text-[11px] text-emerald-200/85 leading-relaxed">
                已解锁防爆仓保护：单笔浮亏达到设定红线时，自动由主系统防爆仓引擎接管对冲救赎，不让一次扛单拖垮本金。
              </div>
            </div>
          ) : (
            <div className="text-[11px] text-amber-200/90 leading-relaxed">
              当前【{licenseStatus?.tierName || '免费试用版'}】未包含防爆仓联动权益（普通版/中级版可单独加购
              +19U/+29U 解锁，高级版及以上免费包含）。
            </div>
          )}
        </div>
      </section>

      {/* ===================================================================== */}
      {/* 默认折叠高级参数抽屉                                                   */}
      {/* ===================================================================== */}
      <section className="rounded-2xl bg-slate-950/70 border border-slate-800 overflow-hidden">
        <button
          type="button"
          onClick={() => setAdvancedOpen((prev) => !prev)}
          className="w-full px-5 py-3.5 flex flex-wrap items-center justify-between gap-3 text-left hover:bg-slate-900/60 transition-colors cursor-pointer"
        >
          <div className="flex items-center gap-2 text-xs sm:text-sm font-bold text-slate-200">
            <span>🔧 高级专业参数（新手保持默认即可，点击展开 {advancedOpen ? '▴' : '▾'}）</span>
          </div>
          <div className="flex items-center gap-2 text-[11px] text-slate-400 font-mono">
            <span className="hidden md:inline">
              防抖 {activeExtra.debounceSeconds}s · 滑点 {activeScout.maxSlippagePct}% · 并发{' '}
              {activeExtra.maxConcurrentPositions} 币
            </span>
            {advancedOpen ? (
              <ChevronUp size={16} className="text-slate-300 shrink-0" />
            ) : (
              <ChevronDown size={16} className="text-slate-300 shrink-0" />
            )}
          </div>
        </button>

        {advancedOpen && (
          <div className="p-5 pt-2 border-t border-slate-800/80 space-y-5 text-xs">
            {/* 1. 跟随动作与历史老仓过滤 */}
            <div className="space-y-2.5">
              <div className="font-bold text-slate-300">信号跟随开关与防追高过滤</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                <label className="p-3 rounded-xl bg-slate-900 border border-slate-800 flex items-center justify-between gap-2 cursor-pointer">
                  <span className="font-bold text-slate-200 flex items-center gap-1">
                    跟随开仓
                    <TipBadge text="检测到带单员新开仓位时同步下单跟进" />
                  </span>
                  <input
                    type="checkbox"
                    checked={activeExtra.followOpen}
                    onChange={(e) => updateActiveExtra({ followOpen: e.target.checked })}
                    className="w-4 h-4 rounded border-slate-600 bg-slate-950 text-emerald-500"
                  />
                </label>

                <label className="p-3 rounded-xl bg-slate-900 border border-slate-800 flex items-center justify-between gap-2 cursor-pointer">
                  <span className="font-bold text-slate-200 flex items-center gap-1">
                    跟随加仓
                    <TipBadge text="关闭时默认“同币种同方向只跟首单”，可防止带单员不断摊平重仓把你拖入深套" />
                  </span>
                  <input
                    type="checkbox"
                    checked={activeExtra.followAdd}
                    onChange={(e) => {
                      const nextFollowAdd = e.target.checked;
                      updateActiveExtra({ followAdd: nextFollowAdd });
                      updateActiveScout({ onlyFirstEntryPerSymbol: !nextFollowAdd });
                    }}
                    className="w-4 h-4 rounded border-slate-600 bg-slate-950 text-emerald-500"
                  />
                </label>

                <label className="p-3 rounded-xl bg-slate-900 border border-slate-800 flex items-center justify-between gap-2 cursor-pointer">
                  <span className="font-bold text-slate-200 flex items-center gap-1">
                    跟随平仓
                    <TipBadge text="带单员止盈/平仓时，同步联动平仓对应独立槽位" />
                  </span>
                  <input
                    type="checkbox"
                    checked={activeExtra.followClose}
                    onChange={(e) => updateActiveExtra({ followClose: e.target.checked })}
                    className="w-4 h-4 rounded border-slate-600 bg-slate-950 text-emerald-500"
                  />
                </label>

                <label className="p-3 rounded-xl bg-emerald-950/25 border border-emerald-500/35 flex items-center justify-between gap-2 cursor-pointer">
                  <span className="font-bold text-emerald-200 flex items-center gap-1">
                    忽略历史老仓（防追高）
                    <TipBadge text="默认开启：启动前的旧仓位不跟随，只跟踪启动后的新开仓" />
                  </span>
                  <input
                    type="checkbox"
                    checked={activeExtra.ignoreHistoricalPositions}
                    onChange={(e) =>
                      updateActiveExtra({ ignoreHistoricalPositions: e.target.checked })
                    }
                    className="w-4 h-4 rounded border-slate-600 bg-slate-950 text-emerald-500"
                  />
                </label>
              </div>
            </div>

            {/* 2. 信号防抖、最大滑点、并发上限 */}
            <div className="space-y-2.5">
              <div className="font-bold text-slate-300">防刷单、滑点与仓位限额</div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="text-slate-400 mb-1 flex items-center gap-1">
                    信号防抖（防秒开秒平刷单，秒）
                    <TipBadge text="默认 3 秒：确认持仓稳定几秒后再跟单，过滤带单员试单毛刺" />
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
                    className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-white focus:outline-none focus:border-emerald-500"
                  />
                </div>

                <div>
                  <label className="text-slate-400 mb-1 flex items-center gap-1">
                    最大滑点（防价格偏离太远追高，%）
                    <TipBadge text="默认 0.5%：若当前盘口价比带单员入场价偏离超过此幅度，自动放弃追单" />
                  </label>
                  <EditableNumberInput
                    min={0.1}
                    max={10}
                    step={0.1}
                    fallbackValue={0.5}
                    value={activeScout.maxSlippagePct}
                    onValueChange={(v) =>
                      updateActiveScout({
                        maxSlippagePct: Math.max(0.1, v),
                      })
                    }
                    className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-white focus:outline-none focus:border-emerald-500"
                  />
                </div>

                <div>
                  <label className="text-slate-400 mb-1 flex items-center gap-1">
                    并发持仓上限（同时最多跟几个币）
                    <TipBadge text="该侦察兵同时最多持有几个币种槽位，防止极端行情满仓踩踏" />
                  </label>
                  <EditableNumberInput
                    min={1}
                    max={50}
                    step={1}
                    integer
                    fallbackValue={5}
                    value={activeExtra.maxConcurrentPositions}
                    onValueChange={(v) =>
                      updateActiveExtra({
                        maxConcurrentPositions: Math.max(1, v),
                      })
                    }
                    className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-white focus:outline-none focus:border-emerald-500"
                  />
                </div>
              </div>
            </div>

            {/* 3. 方向过滤 / 币种白名单 / 全局币种黑名单 */}
            <div className="space-y-2.5">
              <div className="font-bold text-slate-300">方向与币种黑白名单过滤</div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div>
                  <label className="text-slate-400 mb-1 flex items-center gap-1">
                    方向过滤（控制只跟多或只跟空）
                    <TipBadge text="可限制只跟多单、只跟空单，或双向信号全部跟随" />
                  </label>
                  <select
                    value={activeExtra.directionFilter}
                    onChange={(e) =>
                      updateActiveExtra({ directionFilter: e.target.value as DirectionFilter })
                    }
                    className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white focus:outline-none focus:border-emerald-500"
                  >
                    <option value="BOTH">双向跟随（多空都跟）</option>
                    <option value="LONG">仅做多 (只跟 LONG)</option>
                    <option value="SHORT">仅做空 (只跟 SHORT)</option>
                  </select>
                </div>

                <div>
                  <label className="text-slate-400 mb-1 flex items-center gap-1">
                    币种白名单（留空表示全部放行）
                    <TipBadge text="留空代表全币种放行；填写后（如 BTCUSDT,ETHUSDT）仅跟名单内币种" />
                  </label>
                  <input
                    type="text"
                    value={activeExtra.symbolAllowlistText}
                    onChange={(e) => updateActiveExtra({ symbolAllowlistText: e.target.value })}
                    placeholder="留空不限，或填 BTCUSDT,ETHUSDT"
                    className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-white placeholder:text-slate-500 focus:outline-none focus:border-emerald-500"
                  />
                </div>

                <div>
                  <label className="text-slate-400 mb-1 flex items-center gap-1">
                    全局币种黑名单（屏蔽高危山寨币）
                    <TipBadge text="填入不愿跟随的高危币种（逗号分隔），全路侦察兵自动屏蔽" />
                  </label>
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
                    placeholder="如：PEPEUSDT,LUNCUSDT"
                    className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-white placeholder:text-slate-500 focus:outline-none focus:border-emerald-500"
                  />
                </div>
              </div>
            </div>

            {/* 4. 模拟滑点与费率设置 */}
            <div className="space-y-2.5">
              <div className="font-bold text-slate-300">模拟沙盒仿真参数（本金 / 滑点 / 手续费）</div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="text-slate-400 mb-1 flex items-center gap-1">
                    虚拟本金 (U)
                    <TipBadge text="模拟试跑的初始参考资金规模，用于计算沙盒收益率" />
                  </label>
                  <EditableNumberInput
                    min={100}
                    step={100}
                    fallbackValue={1000}
                    value={activeExtra.virtualCapitalUsdt}
                    onValueChange={(v) =>
                      updateActiveExtra({
                        virtualCapitalUsdt: Math.max(100, v),
                      })
                    }
                    className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-white focus:outline-none focus:border-cyan-500"
                  />
                </div>
                <div>
                  <label className="text-slate-400 mb-1 flex items-center gap-1">
                    仿真滑点（模拟下单偏差，%）
                    <TipBadge text="模拟跟随信号下单时预留的价格成交偏差" />
                  </label>
                  <EditableNumberInput
                    min={0}
                    max={5}
                    step={0.05}
                    fallbackValue={0}
                    value={activeExtra.simSlippagePct}
                    onValueChange={(v) =>
                      updateActiveExtra({
                        simSlippagePct: Math.max(0, v),
                      })
                    }
                    className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-white focus:outline-none focus:border-cyan-500"
                  />
                </div>
                <div>
                  <label className="text-slate-400 mb-1 flex items-center gap-1">
                    仿真手续费（模拟交易费率，%）
                    <TipBadge text="模拟扣减交易所开平仓 Taker 手续费率" />
                  </label>
                  <EditableNumberInput
                    min={0}
                    max={1}
                    step={0.01}
                    fallbackValue={0}
                    value={activeExtra.simFeePct}
                    onValueChange={(v) =>
                      updateActiveExtra({
                        simFeePct: Math.max(0, v),
                      })
                    }
                    className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-white focus:outline-none focus:border-cyan-500"
                  />
                </div>
              </div>
            </div>

            {/* 5. 断连 / 异常回撤熔断保护 & 独立仓位标签 */}
            <div className="space-y-2.5">
              <div className="font-bold text-rose-300 flex items-center gap-1.5">
                <ShieldAlert size={15} className="text-rose-400" />
                实盘熔断保护与独立记账标签
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="text-slate-400 mb-1 flex items-center gap-1">
                    断连超时熔断（掉线自动停开，秒）
                    <TipBadge text="信号源连续掉线超过设定秒数时，自动暂停本路新开仓并保留存量护盘" />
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
                    className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-white focus:outline-none focus:border-rose-500"
                  />
                </div>
                <div>
                  <label className="text-slate-400 mb-1 flex items-center gap-1">
                    异常回撤熔断（达线自动停跟，%）
                    <TipBadge text="该路侦察兵累计净值回撤达到设定百分比时，自动熔断停止跟随并告警" />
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
                    className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-white focus:outline-none focus:border-rose-500"
                  />
                </div>
                <div>
                  <label className="text-slate-400 mb-1 flex items-center gap-1">
                    独立仓位标签（防串台记账前缀）
                    <TipBadge text="每路侦察兵开仓都会自动贴上此隔离标签，多个侦察兵同时运行互不串台" />
                  </label>
                  <div className="px-3 py-2 rounded-xl bg-slate-900/70 border border-slate-800 font-mono text-indigo-300 truncate">
                    {slotTagPrefix}
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

export default ScoutConfigPanel;
