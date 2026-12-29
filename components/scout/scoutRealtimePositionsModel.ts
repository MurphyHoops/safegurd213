import { priceRegistry } from '../../services/priceRegistry';
import {
  formatScoutDisplayLabel,
  normalizeFollowTargets,
  parseScoutTargetKey,
  ScoutAccountConfig,
  VirtualPositionSlot,
} from '../../src/copySignal/copySignalTypes';
import type { WsLivePositionRecord } from '../../src/realtime/dualExchangeWsClient';
import type {
  DualExchangeWsDiagnosticsSnapshot,
  WsChannelDiagnostic,
} from '../../src/realtime/realtimeWsTypes';
import type {
  LiveBridgeStateData,
  MonitorSnapshotData,
  MonitorTaskStatusData,
  ScoutProExtraConfig,
  SimEngineReportData,
} from '../ScoutConfigPanel';
import {
  loadGlobalOpenParams,
  loadMainAccountControl,
  type MainAccountControlConfig,
  type ScoutOpenParamsConfig,
} from './scoutOpenParamsStorage';

export type PanoramaPushChannelType = 'WS_DIRECT' | 'REST_FALLBACK' | 'PUBLIC_DIRECT';
export type PanoramaCooperationTone = 'synced' | 'rescue' | 'pending' | 'blocked' | 'sim';

export interface ScoutPanoramaPositionItem {
  id: string;
  box: 'UPPER_SIM_PUBLIC' | 'LOWER_LIVE_WS';
  accountRole: 'SCOUT' | 'MAIN_ACCOUNT';
  scoutId: string;
  parentScoutId: string;
  scoutName: string;
  scoutRemark?: string;
  scoutDisplayLabel: string;
  traderId?: string;
  traderNickname: string;
  exchange: 'BINANCE' | 'OKX';
  runMode: 'SIMULATION' | 'LIVE';
  connectionMode: 'PUBLIC_DIRECT' | 'HIDDEN_API';
  pushChannelType: PanoramaPushChannelType;
  pushChannelLabel: string;
  wsConnected: boolean;
  lastPushAt?: number;
  sourceLabel: string;

  symbol: string;
  instId?: string;
  positionSide: 'LONG' | 'SHORT';
  leverage?: number;
  marginMode?: 'CROSS' | 'ISOLATED';

  openTime?: number;
  openTimeSource?: LeadOpenTimeSource;
  updateTime: number;
  entryPrice: number;
  livePrice: number;
  positionAmt: number;
  contracts?: number;
  notionalUsdt: number;
  marginUsdt?: number;
  liquidationPrice?: number;

  // 严格遵循系统铁律：盈亏比例按实际币价变动百分比计算，绝不接入杠杆倍数
  rawPricePnlPct: number;
  unrealizedPnlUsdt: number;
  slippageVsEntryPct: number;

  cooperationStatus: string;
  cooperationTone: PanoramaCooperationTone;
  cooperationDetail?: string;
  lotId?: string;

  isHistorical: boolean;
  isPrivacyMasked?: boolean;
  plaintextRestoredFrom?: string;
  ignoreHistoricalEffective: boolean;
  recommendedNormalNotionalUsdt: number;
  recommendedNormalQty: number;
  sizingModeEffective: 'FIXED_NOTIONAL' | 'PROPORTIONAL';
  fixedMarginUsdtEffective: number;
  sizeRatioEffective: number;
  maxTotalCapitalUsdtEffective: number;
  manualOpenedSlot?: VirtualPositionSlot;
}

export interface ScoutPanoramaTargetStatus {
  key: string;
  box: 'UPPER_SIM_PUBLIC' | 'LOWER_LIVE_WS';
  scoutId: string;
  parentScoutId: string;
  scoutDisplayLabel: string;
  traderId: string;
  traderNickname: string;
  exchange: 'BINANCE' | 'OKX';
  runMode: 'SIMULATION' | 'LIVE';
  connectionMode: 'PUBLIC_DIRECT' | 'HIDDEN_API';
  targetStatus: 'ACTIVE' | 'PAUSED' | 'DRAINING_CLOSE_ONLY';
  pushChannelType: PanoramaPushChannelType;
  pushChannelLabel: string;
  wsConnected: boolean;
  lastPushAt?: number;
  stateKind:
    | 'HAS_POSITIONS'
    | 'EMPTY'
    | 'HIDDEN_PUBLIC'
    | 'COPY_WALLET_RESTRICTED'
    | 'UNREADABLE'
    | 'RATE_LIMITED'
    | 'ERROR'
    | 'INITIALIZING';
  stateText: string;
  positionsCount: number;
  cooldownRemainingSec?: number;
  errorDetail?: string;
}

export interface ScoutPanoramaSnapshot {
  workingScoutsCount: number;
  workingTargetsCount: number;
  upperItems: ScoutPanoramaPositionItem[];
  upperTargetStatuses: ScoutPanoramaTargetStatus[];
  lowerItems: ScoutPanoramaPositionItem[];
  lowerTargetStatuses: ScoutPanoramaTargetStatus[];
  scoutFilterOptions: Array<{ id: string; label: string }>;
}

export function formatPanoramaPrice(price?: number | null): string {
  if (price === undefined || price === null || !Number.isFinite(price) || price <= 0) {
    return '--';
  }
  if (price >= 1000) return price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (price >= 1) return price.toFixed(4).replace(/\.?0+$/, (m) => (m.includes('.') ? '' : m));
  if (price >= 0.01) return price.toFixed(5).replace(/0+$/, '');
  return price.toFixed(7).replace(/0+$/, '');
}

export function formatPanoramaQty(qty?: number | null): string {
  if (qty === undefined || qty === null || !Number.isFinite(qty) || qty <= 0) {
    return '0';
  }
  if (qty >= 1000) return qty.toLocaleString('en-US', { maximumFractionDigits: 2 });
  if (qty >= 1) return Number(qty.toFixed(4)).toString();
  return Number(qty.toFixed(6)).toString();
}

export function formatPanoramaHoldingDuration(openTime?: number | null, nowTs = Date.now()): string {
  if (!openTime || !Number.isFinite(openTime) || openTime <= 0) return '--';
  const diffSec = Math.max(0, Math.floor((nowTs - openTime) / 1000));
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  const secs = diffSec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (days > 0) {
    return `${days}天${pad(hours)}时${pad(mins)}分${pad(secs)}秒`;
  }
  if (hours > 0) {
    return `${hours}小时${pad(mins)}分${pad(secs)}秒`;
  }
  if (mins > 0) {
    return `${mins}分${pad(secs)}秒`;
  }
  return `${secs}秒`;
}

export function formatPanoramaTime(ts?: number | null): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return '--:--:--';
  try {
    return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
  } catch {
    return '--:--:--';
  }
}

export function formatPanoramaDateTime(ts?: number | null): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return '--';
  try {
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch {
    return '--';
  }
}

export type LeadOpenTimeSource = 'LEAD_OPEN' | 'SCOUT_FALLBACK' | 'UNKNOWN';

export interface ResolvedLeadOpenTimeInfo {
  timestamp: number | null;
  source: LeadOpenTimeSource;
  /** 紧凑前缀标签：开仓 / 侦察 / 未知 */
  label: string;
  /** 紧凑时间文本：MM-DD HH:mm:ss（同日侦察时间可简化为 HH:mm:ss） */
  timeText: string;
  /** 完整展示文本，如 "开仓 12-18 14:22:05" 或 "侦察 14:22:05" */
  displayText: string;
  /** 悬停说明 */
  title: string;
}

const scoutFallbackFirstSeenCache = new Map<string, number>();

function resolveStableFirstSeenTs(cacheKey: string | undefined, candidateTs: number): number {
  if (!cacheKey) return candidateTs;
  const prev = scoutFallbackFirstSeenCache.get(cacheKey);
  if (prev && prev > 0) {
    const next = Math.min(prev, candidateTs);
    if (next !== prev) scoutFallbackFirstSeenCache.set(cacheKey, next);
    return next;
  }
  scoutFallbackFirstSeenCache.set(cacheKey, candidateTs);
  return candidateTs;
}

function isSameLocalDay(tsA: number, tsB: number): boolean {
  const a = new Date(tsA);
  const b = new Date(tsB);
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/**
 * 统一解析带单员持仓的开仓时间与来源标签：
 * - 优先使用带单员原始/推导开仓时间戳 -> 标签 `开仓 MM-DD HH:mm:ss`
 * - 若接口/快照无原始开仓时间（或仅为同步 updateTime），使用侦察兵首次发现/还原时间兜底 -> 标签 `侦察 HH:mm:ss`（跨日显示 `MM-DD HH:mm:ss`）
 * - 绝不伪造精确开仓时间
 */
export function resolveLeadPositionOpenTime(params: {
  openTime?: number | null;
  updateTime?: number | null;
  fallbackTime?: number | null;
  forceFallbackSource?: boolean;
  /** 可选缓存键，用于固定“侦察兵首次发现”兜底时间，避免随每次轮询刷新跳动 */
  cacheKey?: string;
  nowTs?: number;
}): ResolvedLeadOpenTimeInfo {
  const now = params.nowTs ?? Date.now();
  const rawOpen = Number(params.openTime || 0);
  const rawUpdate = Number(params.updateTime || 0);
  const rawFallback = Number(params.fallbackTime || 0);

  const hasValidOpen = Number.isFinite(rawOpen) && rawOpen > 0;
  const openMatchesUpdateFallback =
    hasValidOpen &&
    Number.isFinite(rawUpdate) &&
    rawUpdate > 0 &&
    Math.abs(rawOpen - rawUpdate) <= 0;

  if (hasValidOpen && !params.forceFallbackSource && !openMatchesUpdateFallback) {
    const timeText = formatPanoramaDateTime(rawOpen);
    return {
      timestamp: rawOpen,
      source: 'LEAD_OPEN',
      label: '开仓',
      timeText,
      displayText: `开仓 ${timeText}`,
      title: `带单员原始/推导开仓时间：${new Date(rawOpen).toLocaleString('zh-CN', { hour12: false })}`,
    };
  }

  const candidateFallback =
    (Number.isFinite(rawFallback) && rawFallback > 0 ? rawFallback : 0) ||
    (hasValidOpen ? rawOpen : 0) ||
    (Number.isFinite(rawUpdate) && rawUpdate > 0 ? rawUpdate : 0);

  if (candidateFallback > 0) {
    const stableTs = resolveStableFirstSeenTs(params.cacheKey, candidateFallback);
    const timeText = isSameLocalDay(stableTs, now)
      ? formatPanoramaTime(stableTs)
      : formatPanoramaDateTime(stableTs);
    return {
      timestamp: stableTs,
      source: 'SCOUT_FALLBACK',
      label: '侦察',
      timeText,
      displayText: `侦察 ${timeText}`,
      title: `接口未提供原始开仓时间，当前为侦察兵首次发现/同步时间：${new Date(stableTs).toLocaleString('zh-CN', { hour12: false })}`,
    };
  }

  return {
    timestamp: null,
    source: 'UNKNOWN',
    label: '未知',
    timeText: '--',
    displayText: '--',
    title: '暂无带单员开仓时间或侦察发现时间',
  };
}

export function formatLeadOpenTimeCompact(
  openTime?: number | null,
  source?: LeadOpenTimeSource,
  nowTs = Date.now()
): { label: string; timeText: string; displayText: string; title: string; source: LeadOpenTimeSource } {
  if (!openTime || !Number.isFinite(openTime) || openTime <= 0) {
    return {
      label: '未知',
      timeText: '--',
      displayText: '--',
      title: '暂无带单员开仓时间或侦察发现时间',
      source: 'UNKNOWN',
    };
  }
  const effectiveSource: LeadOpenTimeSource = source === 'LEAD_OPEN' ? 'LEAD_OPEN' : 'SCOUT_FALLBACK';
  if (effectiveSource === 'LEAD_OPEN') {
    const timeText = formatPanoramaDateTime(openTime);
    return {
      label: '开仓',
      timeText,
      displayText: `开仓 ${timeText}`,
      title: `带单员原始/推导开仓时间：${new Date(openTime).toLocaleString('zh-CN', { hour12: false })}`,
      source: 'LEAD_OPEN',
    };
  }
  const timeText = isSameLocalDay(openTime, nowTs)
    ? formatPanoramaTime(openTime)
    : formatPanoramaDateTime(openTime);
  return {
    label: '侦察',
    timeText,
    displayText: `侦察 ${timeText}`,
    title: `接口未提供原始开仓时间，当前为侦察兵首次发现/同步时间：${new Date(openTime).toLocaleString('zh-CN', { hour12: false })}`,
    source: 'SCOUT_FALLBACK',
  };
}

function resolveLiveSymbolPrice(
  symbol: string,
  fallbackMarkPrice: number,
  entryPrice: number,
  getMarkPrice?: (sym: string) => number | undefined
): number {
  const fromRegistry = priceRegistry.getPrice(symbol);
  if (typeof fromRegistry === 'number' && Number.isFinite(fromRegistry) && fromRegistry > 0) {
    return fromRegistry;
  }
  const fromProp = getMarkPrice?.(symbol);
  if (typeof fromProp === 'number' && Number.isFinite(fromProp) && fromProp > 0) {
    return fromProp;
  }
  if (Number.isFinite(fallbackMarkPrice) && fallbackMarkPrice > 0) {
    return fallbackMarkPrice;
  }
  return entryPrice > 0 ? entryPrice : 0;
}

function computeRawPricePnlPct(
  positionSide: 'LONG' | 'SHORT',
  entryPrice: number,
  livePrice: number
): number {
  if (!(entryPrice > 0) || !(livePrice > 0)) return 0;
  return positionSide === 'LONG'
    ? ((livePrice - entryPrice) / entryPrice) * 100
    : ((entryPrice - livePrice) / entryPrice) * 100;
}

function computeUnrealizedPnlUsdt(
  positionSide: 'LONG' | 'SHORT',
  entryPrice: number,
  livePrice: number,
  qty: number,
  fallbackUpl: number
): number {
  if (entryPrice > 0 && livePrice > 0 && qty > 0) {
    return positionSide === 'LONG'
      ? (livePrice - entryPrice) * qty
      : (entryPrice - livePrice) * qty;
  }
  return Number.isFinite(fallbackUpl) ? fallbackUpl : 0;
}

function findMatchingLiveSlot(
  liveBridgeState: LiveBridgeStateData | null | undefined,
  liveStoreSlots: VirtualPositionSlot[],
  parentScoutId: string,
  symbol: string,
  positionSide: 'LONG' | 'SHORT',
  traderId?: string
): {
  status: string;
  tone: PanoramaCooperationTone;
  detail?: string;
  lotId?: string;
  manualOpenedSlot?: VirtualPositionSlot;
} | null {
  const activeBridgeSlots = Array.isArray(liveBridgeState?.activeSlots)
    ? liveBridgeState.activeSlots
    : [];
  const matchedBridge = activeBridgeSlots.find((s) => {
    if (s.status !== 'ACTIVE') return false;
    const sParent = parseScoutTargetKey(s.parentScoutId || s.scoutId).parentScoutId;
    if (sParent !== parentScoutId) return false;
    if (s.symbol !== symbol || s.positionSide !== positionSide) return false;
    if (traderId && s.traderId && s.traderId !== traderId) return false;
    return true;
  });

  // 严格仅匹配 LIVE 实盘槽位，严禁模拟槽位串入实盘状态
  const matchedStore = liveStoreSlots.find((s) => {
    if (s.status !== 'ACTIVE' || s.runMode !== 'LIVE') return false;
    const sParent = parseScoutTargetKey(s.scoutId).parentScoutId;
    if (sParent !== parentScoutId) return false;
    if (s.symbol !== symbol || s.positionSide !== positionSide) return false;
    if (traderId && s.traderId && s.traderId !== traderId) return false;
    return true;
  });

  if (matchedBridge) {
    const rescueAdds = matchedStore?.rescueAddCount ?? 0;
    if (matchedBridge.controlOwner === 'RESCUE_TAKEOVER') {
      return {
        status: `已移交防爆仓${rescueAdds > 0 ? ` (补仓${rescueAdds}次)` : ''}`,
        tone: 'rescue',
        detail: `批次 ${matchedBridge.lotId || matchedBridge.slotId} 已由主防爆仓引擎接管`,
        lotId: matchedBridge.lotId || matchedBridge.slotId,
        manualOpenedSlot: matchedStore?.manualOpen ? matchedStore : undefined,
      };
    }
    return {
      status: matchedStore?.manualOpen ? '已手动开仓 · 默认随带单平仓' : '已同步主账号',
      tone: 'synced',
      detail: `实盘批次 ${matchedBridge.lotId || matchedBridge.tagId || matchedBridge.slotId}`,
      lotId: matchedBridge.lotId || matchedBridge.slotId,
      manualOpenedSlot: matchedStore?.manualOpen ? matchedStore : undefined,
    };
  }

  if (matchedStore) {
    if (matchedStore.controlOwner === 'RESCUE_TAKEOVER') {
      return {
        status: `已移交防爆仓${matchedStore.rescueAddCount > 0 ? ` (补仓${matchedStore.rescueAddCount}次)` : ''}`,
        tone: 'rescue',
        detail: `槽位 ${matchedStore.lotId || matchedStore.slotId} 防爆仓护航中`,
        lotId: matchedStore.lotId || matchedStore.slotId,
        manualOpenedSlot: matchedStore.manualOpen ? matchedStore : undefined,
      };
    }
    return {
      status: matchedStore.manualOpen ? '已手动开仓 · 默认随带单平仓' : '已同步主账号',
      tone: 'synced',
      detail: `主账号实盘槽位 ${matchedStore.lotId || matchedStore.slotId}`,
      lotId: matchedStore.lotId || matchedStore.slotId,
      manualOpenedSlot: matchedStore.manualOpen ? matchedStore : undefined,
    };
  }

  return null;
}

function findMatchingSimSlot(
  simStoreSlots: VirtualPositionSlot[],
  parentScoutId: string,
  symbol: string,
  positionSide: 'LONG' | 'SHORT',
  traderId?: string
): {
  status: string;
  tone: PanoramaCooperationTone;
  detail?: string;
  lotId?: string;
  manualOpenedSlot?: VirtualPositionSlot;
} | null {
  const matchedStore = simStoreSlots.find((s) => {
    if (s.status !== 'ACTIVE' || (s.runMode ?? 'SIMULATION') !== 'SIMULATION') return false;
    const sParent = parseScoutTargetKey(s.scoutId).parentScoutId;
    if (sParent !== parentScoutId) return false;
    if (s.symbol !== symbol || s.positionSide !== positionSide) return false;
    if (traderId && s.traderId && s.traderId !== traderId) return false;
    return true;
  });

  if (!matchedStore) return null;
  if (matchedStore.controlOwner === 'RESCUE_TAKEOVER') {
    return {
      status: `模拟防爆仓接管${matchedStore.rescueAddCount > 0 ? ` (补仓${matchedStore.rescueAddCount}次)` : ''}`,
      tone: 'rescue',
      detail: `模拟槽位 ${matchedStore.lotId || matchedStore.slotId} 演练护航中`,
      lotId: matchedStore.lotId || matchedStore.slotId,
      manualOpenedSlot: matchedStore.manualOpen ? matchedStore : undefined,
    };
  }
  return {
    status: matchedStore.manualOpen ? '已手动开仓(模拟) · 随带单平仓' : '已同步模拟槽位',
    tone: 'sim',
    detail: `模拟槽位 ${matchedStore.lotId || matchedStore.slotId}`,
    lotId: matchedStore.lotId || matchedStore.slotId,
    manualOpenedSlot: matchedStore.manualOpen ? matchedStore : undefined,
  };
}

function resolveCooperationStatus(params: {
  runMode: 'SIMULATION' | 'LIVE';
  parentScoutId: string;
  symbol: string;
  positionSide: 'LONG' | 'SHORT';
  traderId?: string;
  task?: MonitorTaskStatusData;
  liveBridgeState?: LiveBridgeStateData | null;
  liveStoreSlots: VirtualPositionSlot[];
  simStoreSlots: VirtualPositionSlot[];
  simEngineReport?: SimEngineReportData | null;
  isHistorical?: boolean;
  ignoreHistoricalEffective?: boolean;
}): {
  status: string;
  tone: PanoramaCooperationTone;
  detail?: string;
  lotId?: string;
  manualOpenedSlot?: VirtualPositionSlot;
} {
  const {
    runMode,
    parentScoutId,
    symbol,
    positionSide,
    traderId,
    task,
    liveBridgeState,
    liveStoreSlots,
    simStoreSlots,
    simEngineReport,
    isHistorical,
    ignoreHistoricalEffective,
  } = params;

  // 严格按 runMode 隔离：实盘仅查实盘桥接与 LIVE 槽位，模拟仅查 SIMULATION 槽位与沙盒报告
  if (runMode === 'LIVE') {
    const liveMatch = findMatchingLiveSlot(
      liveBridgeState,
      liveStoreSlots,
      parentScoutId,
      symbol,
      positionSide,
      traderId
    );
    if (liveMatch) {
      return liveMatch;
    }
  } else {
    const simSlotMatch = findMatchingSimSlot(
      simStoreSlots,
      parentScoutId,
      symbol,
      positionSide,
      traderId
    );
    if (simSlotMatch) {
      return simSlotMatch;
    }
  }

  if (isHistorical) {
    if (ignoreHistoricalEffective !== false) {
      return {
        status: '老数据 · 默认不自动跟（可手动开仓）',
        tone: 'pending',
        detail:
          runMode === 'LIVE'
            ? '侦察兵接入前已存在的存量仓位，默认不触发主账号实盘自动开仓；如需跟单可点击「手动开仓」'
            : '侦察兵接入前已存在的存量仓位，默认不触发模拟自动开仓；如需演练可点击「手动开仓」',
      };
    }
    return {
      status: '老数据 · 已开启自动补跟',
      tone: 'pending',
      detail:
        runMode === 'LIVE'
          ? '已开启「老数据也自动跟」，若通过滑点与仓位门禁将同步主账号实盘开仓'
          : '已开启「老数据也自动跟」，若通过滑点与仓位门禁将同步模拟跟单池',
    };
  }

  if (runMode === 'SIMULATION') {
    const simRep = simEngineReport?.reportsByScout?.[parentScoutId];
    const simPos = simRep?.openPositions?.protected?.find(
      (p) =>
        p.symbol === symbol &&
        p.positionSide === positionSide &&
        (!traderId || !p.traderId || p.traderId === traderId)
    );
    if (simPos) {
      return {
        status: simPos.rescueTakeover ? '模拟防爆仓接管' : '已同步模拟沙盒',
        tone: simPos.rescueTakeover ? 'rescue' : 'sim',
        detail: simPos.lotId ? `沙盒批次 ${simPos.lotId}` : undefined,
        lotId: simPos.lotId,
      };
    }
    return {
      status: '公域跟踪中（待沙盒触发）',
      tone: 'sim',
    };
  }

  // 检查最近过滤拦截日志
  if (Array.isArray(task?.recentFilterLogs) && task.recentFilterLogs.length > 0) {
    const recentMatch = task.recentFilterLogs.find(
      (log) =>
        log.symbol === symbol &&
        (log.outcome === 'SLIPPAGE_REJECTED' ||
          log.outcome === 'RULE_FILTERED' ||
          log.outcome === 'DEBOUNCED_CANCELLED')
    );
    if (recentMatch) {
      return {
        status:
          recentMatch.outcome === 'SLIPPAGE_REJECTED'
            ? '滑点超限拦截'
            : recentMatch.outcome === 'DEBOUNCED_CANCELLED'
              ? '防抖拦截观察'
              : '规则门禁拦截',
        tone: 'blocked',
        detail: recentMatch.detail,
      };
    }
    const baselineLog = task.recentFilterLogs.find(
      (log) => log.outcome === 'IGNORED_BASELINE'
    );
    if (baselineLog) {
      return {
        status: '冷启动老仓免疫（待新开仓）',
        tone: 'pending',
        detail: baselineLog.detail,
      };
    }
  }

  return {
    status: '待触发 / 监听中',
    tone: 'pending',
  };
}

function computeRecommendedNormalOpen(params: {
  scout: ScoutAccountConfig;
  extra?: ScoutProExtraConfig;
  globalOpenParams: ScoutOpenParamsConfig;
  leadPositionAmt: number;
  refPrice: number;
}): {
  recommendedNormalNotionalUsdt: number;
  recommendedNormalQty: number;
  sizingModeEffective: 'FIXED_NOTIONAL' | 'PROPORTIONAL';
  fixedMarginUsdtEffective: number;
  sizeRatioEffective: number;
  maxTotalCapitalUsdtEffective: number;
} {
  const openCfg = params.extra?.customOpenParams ?? params.globalOpenParams;
  const sizingModeEffective: 'FIXED_NOTIONAL' | 'PROPORTIONAL' =
    openCfg.sizingMode === 'PROPORTIONAL' ? 'PROPORTIONAL' : 'FIXED_NOTIONAL';
  const fixedMarginUsdtEffective = Math.max(
    5,
    Number(openCfg.fixedMarginUsdt || params.scout.notionalUsdt || 20)
  );
  const sizeRatioEffective = Math.max(
    0.05,
    Number(openCfg.sizeRatio || params.scout.sizeRatio || 1)
  );
  const maxTotalCapitalUsdtEffective = Math.max(
    10,
    Number(openCfg.maxTotalCapitalUsdt || params.scout.maxNotionalUsdt || 300)
  );

  let notionalUsdt = fixedMarginUsdtEffective;
  let qty = params.refPrice > 0 ? notionalUsdt / params.refPrice : 0;

  if (
    sizingModeEffective === 'PROPORTIONAL' &&
    params.leadPositionAmt > 0 &&
    params.refPrice > 0
  ) {
    qty = Math.abs(params.leadPositionAmt) * sizeRatioEffective;
    notionalUsdt = qty * params.refPrice;
    if (notionalUsdt > maxTotalCapitalUsdtEffective) {
      notionalUsdt = maxTotalCapitalUsdtEffective;
      qty = notionalUsdt / params.refPrice;
    }
    if (notionalUsdt < 5) {
      notionalUsdt = fixedMarginUsdtEffective;
      qty = notionalUsdt / params.refPrice;
    }
  }

  return {
    recommendedNormalNotionalUsdt: Number(notionalUsdt.toFixed(2)),
    recommendedNormalQty: Number(qty.toFixed(6)),
    sizingModeEffective,
    fixedMarginUsdtEffective,
    sizeRatioEffective,
    maxTotalCapitalUsdtEffective,
  };
}

export interface BuildScoutPanoramaInput {
  scouts: ScoutAccountConfig[];
  proExtrasMap: Record<string, ScoutProExtraConfig>;
  storeSlots: VirtualPositionSlot[];
  monitorSnapshot: MonitorSnapshotData | null;
  liveBridgeState: LiveBridgeStateData | null;
  simEngineReport: SimEngineReportData | null;
  wsDiagnostics: DualExchangeWsDiagnosticsSnapshot;
  wsLivePositions: WsLivePositionRecord[];
  getMarkPrice?: (symbol: string) => number | undefined;
  globalOpenParams?: ScoutOpenParamsConfig;
  mainControl?: MainAccountControlConfig;
}

export function buildScoutRealtimePanoramaSnapshot(
  input: BuildScoutPanoramaInput
): ScoutPanoramaSnapshot {
  const {
    scouts,
    proExtrasMap,
    storeSlots,
    monitorSnapshot,
    liveBridgeState,
    simEngineReport,
    wsDiagnostics,
    wsLivePositions,
    getMarkPrice,
  } = input;

  const resolvedGlobalOpenParams = input.globalOpenParams ?? loadGlobalOpenParams();
  const resolvedMainCtrl = input.mainControl ?? loadMainAccountControl();
  const effectiveInitialPolicy =
    resolvedGlobalOpenParams.initialPositionPolicy ?? resolvedMainCtrl.initialPositionPolicy;
  const globalIgnoreHistorical = effectiveInitialPolicy !== 'MARKET_CATCHUP';

  const safeTasks = Array.isArray(monitorSnapshot?.tasks) ? monitorSnapshot.tasks : [];
  const taskByScoutId = new Map<string, MonitorTaskStatusData>();
  for (const t of safeTasks) {
    taskByScoutId.set(t.scoutId, t);
  }

  const channelByKey = new Map<string, WsChannelDiagnostic>();
  for (const ch of Array.isArray(wsDiagnostics?.channels) ? wsDiagnostics.channels : []) {
    channelByKey.set(ch.channelKey, ch);
  }

  // 快速索引 WS 实时仓位（按 scoutId -> 仓位列表）
  const wsPositionsByScoutId = new Map<string, WsLivePositionRecord[]>();
  const mainAccountWsPositions: WsLivePositionRecord[] = [];
  for (const pos of Array.isArray(wsLivePositions) ? wsLivePositions : []) {
    if (pos.accountRole === 'MAIN_ACCOUNT') {
      mainAccountWsPositions.push(pos);
    } else if (pos.scoutId) {
      const arr = wsPositionsByScoutId.get(pos.scoutId) || [];
      arr.push(pos);
      wsPositionsByScoutId.set(pos.scoutId, arr);
    }
  }

  // 严格拆分为互不相交的「模拟槽位池」与「实盘槽位池」，防止跨池串扰
  const safeStoreSlots = Array.isArray(storeSlots) ? storeSlots : [];
  const simStoreSlots = safeStoreSlots.filter(
    (s) => s.status === 'ACTIVE' && (s.runMode ?? 'SIMULATION') === 'SIMULATION'
  );
  const liveStoreSlots = safeStoreSlots.filter(
    (s) => s.status === 'ACTIVE' && s.runMode === 'LIVE'
  );

  const workingScouts = (Array.isArray(scouts) ? scouts : []).filter((s) => s.enabled);
  const upperItems: ScoutPanoramaPositionItem[] = [];
  const upperTargetStatuses: ScoutPanoramaTargetStatus[] = [];
  const lowerItems: ScoutPanoramaPositionItem[] = [];
  const lowerTargetStatuses: ScoutPanoramaTargetStatus[] = [];
  const scoutFilterOptions: Array<{ id: string; label: string }> = [];

  let workingTargetsCount = 0;

  for (const scout of workingScouts) {
    const extra = proExtrasMap[scout.id];
    const ignoreHistoricalEffective =
      extra?.ignoreHistoricalPositions !== undefined
        ? extra.ignoreHistoricalPositions
        : globalIgnoreHistorical;
    const scoutDisplayLabel = formatScoutDisplayLabel(scout);
    scoutFilterOptions.push({ id: scout.id, label: scoutDisplayLabel });

    const runMode: 'SIMULATION' | 'LIVE' =
      extra?.runMode === 'LIVE' ? 'LIVE' : 'SIMULATION';
    const defaultConnMode: 'PUBLIC_DIRECT' | 'HIDDEN_API' =
      extra?.connectionMode ||
      (scout.exchange === 'BINANCE_LEAD' || (!scout.apiKey && !scout.apiSecret)
        ? 'PUBLIC_DIRECT'
        : 'HIDDEN_API');

    const normalizedTargets = normalizeFollowTargets(
      {
        ...scout,
        followTargets:
          Array.isArray(scout.followTargets) && scout.followTargets.length > 0
            ? scout.followTargets
            : extra?.followTargets,
      },
      extra?.boundTrader
    );

    const activeTargets = normalizedTargets.filter(
      (t) => t.status === 'ACTIVE' || t.status === 'DRAINING_CLOSE_ONLY'
    );

    const effectiveTargets =
      activeTargets.length > 0
        ? activeTargets
        : [
            {
              targetId: `TRG_${scout.leadTraderId || scout.leadPortfolioId || scout.id}`,
              traderId: scout.leadTraderId || scout.leadPortfolioId || '',
              nickname:
                scout.leadTraderName ||
                scout.leadInfo?.nickname ||
                (defaultConnMode === 'HIDDEN_API' ? '小号只读账户' : '未命名带单员'),
              exchange: (scout.exchange === 'OKX' ? 'OKX' : 'BINANCE') as 'OKX' | 'BINANCE',
              connectionMode: defaultConnMode,
              isPositionPublic: scout.leadInfo?.positionShow !== false,
              status: 'ACTIVE' as const,
              addedAt: Date.now(),
            },
          ];

    const useLegacySingle =
      activeTargets.length === 1 &&
      activeTargets[0].status === 'ACTIVE' &&
      normalizedTargets.length === 1;

    for (const target of effectiveTargets) {
      workingTargetsCount += 1;
      const taskId =
        activeTargets.length === 0 || useLegacySingle
          ? scout.id
          : `${scout.id}__TRG__${target.traderId}`;
      const exchange: 'BINANCE' | 'OKX' =
        target.exchange === 'OKX' ? 'OKX' : 'BINANCE';
      const connMode: 'PUBLIC_DIRECT' | 'HIDDEN_API' =
        target.connectionMode || defaultConnMode;

      const task =
        taskByScoutId.get(taskId) ||
        safeTasks.find(
          (t) =>
            (t.parentScoutId === scout.id || parseScoutTargetKey(t.scoutId).parentScoutId === scout.id) &&
            (target.traderId
              ? parseScoutTargetKey(t.scoutId).targetTraderId === target.traderId ||
                t.leadPortfolioId === target.traderId
              : true)
        );

      const channelDiag =
        channelByKey.get(`SCOUT::${taskId}::${exchange}`) ||
        channelByKey.get(`SCOUT::${scout.id}::${exchange}`);

      const wsConnected = Boolean(
        channelDiag?.status === 'CONNECTED' && connMode === 'HIDDEN_API'
          ? true
          : task?.wsConnected
      );

      const isTier1PublicDirect = task?.signalSourceTier === 'PUBLIC_LEAD_DIRECT';
      const isBinanceCopyWalletFallback = Boolean(
        !isTier1PublicDirect && exchange === 'BINANCE' && task?.binanceCopyWalletOnly
      );

      const pushChannelType: PanoramaPushChannelType =
        isTier1PublicDirect || connMode === 'PUBLIC_DIRECT'
          ? 'PUBLIC_DIRECT'
          : isBinanceCopyWalletFallback
            ? 'REST_FALLBACK'
            : wsConnected || task?.channelMode === 'WS_PUSH' || task?.okx59263FallbackActive
              ? 'WS_DIRECT'
              : 'REST_FALLBACK';

      const pushChannelLabel =
        isTier1PublicDirect
          ? connMode === 'HIDDEN_API'
            ? '一级公域直读 (1.2s~2.2s · 小号后台记账)'
            : '一级公域直读 (1.2s~2.2s)'
          : isBinanceCopyWalletFallback
            ? task?.fallbackRateLimited
              ? '带单兜底冷却中 · 小号WS在线'
              : '跟单子钱包补充对账 (小号WS优先)'
            : task?.okx59263FallbackActive
              ? '59263降级·带单员直读 (1.8s)'
              : pushChannelType === 'WS_DIRECT'
                ? 'WEB 广播直推 · 秒级实时'
                : pushChannelType === 'REST_FALLBACK'
                  ? 'REST 热备'
                  : '公域直连';

      const lastPushAt =
        channelDiag?.lastEventAt ||
        task?.lastWsEventAt ||
        channelDiag?.lastReconcileAt ||
        task?.lastSuccessAt;

      // 🔒 严格互斥分流（严禁同一侦察兵持仓同时进入上框模拟池与下框实盘池）：
      // - 上框 (UPPER_SIM_PUBLIC)：仅归属模拟跟单模式 (runMode === 'SIMULATION')
      // - 下框 (LOWER_LIVE_WS)：仅归属实盘跟单模式 (runMode === 'LIVE')
      const belongsUpper = runMode === 'SIMULATION';
      const belongsLower = runMode === 'LIVE';

      const isTaskPaused = task?.status === 'PAUSED';
      const wsRows = isTaskPaused
        ? []
        : wsPositionsByScoutId.get(taskId) ||
          (useLegacySingle ? wsPositionsByScoutId.get(scout.id) : undefined) ||
          [];
      const taskPositions = isTaskPaused
        ? []
        : task
          ? Array.isArray(task.detectedPositions)
            ? task.detectedPositions
            : []
          : activeTargets.length <= 1
            ? Array.isArray(scout.detectedPositions)
              ? scout.detectedPositions
              : []
            : [];

      if (belongsUpper) {
        const simRep = simEngineReport?.reportsByScout?.[scout.id];
        const simOpen = simRep?.openPositions?.protected?.filter(
          (p) => !target.traderId || !p.traderId || p.traderId === target.traderId
        ) || [];

        const seenUpperKey = new Set<string>();
        const builtUpperForTarget: ScoutPanoramaPositionItem[] = [];

        for (const raw of taskPositions) {
          if (!raw || raw.positionAmt <= 0) continue;
          const k = `${raw.symbol}_${raw.positionSide}`;
          seenUpperKey.add(k);
          const isMasked = Boolean(raw.isPrivacyMasked || String(raw.symbol || '').startsWith('PRIVACY_'));
          const simMirror = simOpen.find(
            (p) => p.symbol === raw.symbol && p.positionSide === raw.positionSide
          );
          const livePrice = isMasked
            ? 0
            : resolveLiveSymbolPrice(
                raw.symbol,
                raw.markPrice,
                raw.entryPrice,
                getMarkPrice
              );
          const notionalUsdt =
            raw.notionalUsdt && raw.notionalUsdt > 0
              ? raw.notionalUsdt
              : isMasked
                ? 0
                : raw.positionAmt * (livePrice || raw.entryPrice || 0);
          const unrealizedPnlUsdt = isMasked
            ? Number.isFinite(raw.unRealizedProfit)
              ? raw.unRealizedProfit
              : 0
            : computeUnrealizedPnlUsdt(
                raw.positionSide,
                raw.entryPrice,
                livePrice,
                raw.positionAmt,
                raw.unRealizedProfit
              );
          // 严格遵守系统铁律：按实际币价变动百分比（或浮盈/名义价值）计算，不接入杠杆倍数
          const rawPricePnlPct = isMasked
            ? notionalUsdt > 0
              ? (unrealizedPnlUsdt / notionalUsdt) * 100
              : 0
            : computeRawPricePnlPct(
                raw.positionSide,
                raw.entryPrice,
                livePrice
              );
          const itemIsHistorical = Boolean(raw.isHistorical);
          const coop = isMasked
            ? {
                status: '隐私隐藏 · 仅透视',
                tone: 'sim' as const,
                detail: '带单员已隐藏具体币种，暂不自动/手动开仓，仅实时同步方向/杠杆/保证金/盈亏',
              }
            : resolveCooperationStatus({
                runMode: 'SIMULATION',
                parentScoutId: scout.id,
                symbol: raw.symbol,
                positionSide: raw.positionSide,
                traderId: target.traderId,
                task,
                liveBridgeState: null,
                liveStoreSlots: [],
                simStoreSlots,
                simEngineReport,
                isHistorical: itemIsHistorical,
                ignoreHistoricalEffective,
              });
          const sizingPreview = computeRecommendedNormalOpen({
            scout,
            extra,
            globalOpenParams: resolvedGlobalOpenParams,
            leadPositionAmt: raw.positionAmt,
            refPrice: livePrice || raw.entryPrice,
          });

          builtUpperForTarget.push({
            id: `UP::${taskId}::${k}`,
            box: 'UPPER_SIM_PUBLIC',
            accountRole: 'SCOUT',
            scoutId: taskId,
            parentScoutId: scout.id,
            scoutName: scout.name,
            scoutRemark: scout.remark,
            scoutDisplayLabel,
            traderId: target.traderId,
            traderNickname: target.nickname || target.traderId || '带单员',
            exchange,
            runMode,
            connectionMode: connMode,
            pushChannelType,
            pushChannelLabel,
            wsConnected,
            lastPushAt,
            sourceLabel: raw.source || (connMode === 'PUBLIC_DIRECT' ? '公域直连' : '模拟追踪'),
            symbol: raw.symbol,
            ...(raw.instId ? { instId: raw.instId } : {}),
            positionSide: raw.positionSide,
            leverage: raw.leverage,
            marginMode: raw.marginMode,
            ...(() => {
              const resolvedOpen = resolveLeadPositionOpenTime({
                openTime: raw.openTime,
                updateTime: raw.updateTime,
                fallbackTime: simMirror?.openedAt ?? raw.updateTime,
                cacheKey: `UP::${taskId}::${k}`,
              });
              return {
                ...(resolvedOpen.timestamp ? { openTime: resolvedOpen.timestamp } : {}),
                openTimeSource: resolvedOpen.source,
              };
            })(),
            updateTime: raw.updateTime,
            entryPrice: raw.entryPrice,
            livePrice,
            positionAmt: raw.positionAmt,
            ...(raw.contracts && raw.contracts > 0 ? { contracts: raw.contracts } : {}),
            notionalUsdt,
            marginUsdt:
              raw.marginUsdt ??
              (notionalUsdt > 0 && raw.leverage && raw.leverage > 0
                ? notionalUsdt / raw.leverage
                : undefined),
            liquidationPrice: raw.liquidationPrice,
            rawPricePnlPct,
            unrealizedPnlUsdt,
            slippageVsEntryPct:
              !isMasked && raw.entryPrice > 0 && livePrice > 0
                ? ((livePrice - raw.entryPrice) / raw.entryPrice) * 100
                : 0,
            cooperationStatus: coop.status,
            cooperationTone: coop.tone,
            cooperationDetail: coop.detail,
            lotId: coop.lotId,
            isHistorical: itemIsHistorical,
            ...(isMasked ? { isPrivacyMasked: true } : {}),
            ...(raw.plaintextRestoredFrom ? { plaintextRestoredFrom: raw.plaintextRestoredFrom } : {}),
            ignoreHistoricalEffective,
            manualOpenedSlot: coop.manualOpenedSlot,
            ...sizingPreview,
          });
        }

        // 若模拟沙盒已有保护持仓但公域/监控缓存尚未拉到该币种，补充展示沙盒实时持仓确保无遗漏
        for (const sp of simOpen) {
          const k = `${sp.symbol}_${sp.positionSide}`;
          if (seenUpperKey.has(k)) continue;
          const livePrice = resolveLiveSymbolPrice(
            sp.symbol,
            sp.currentMarkPrice,
            sp.avgEntryPrice,
            getMarkPrice
          );
          const rawPricePnlPct = computeRawPricePnlPct(
            sp.positionSide,
            sp.avgEntryPrice,
            livePrice
          );
          const unrealizedPnlUsdt = computeUnrealizedPnlUsdt(
            sp.positionSide,
            sp.avgEntryPrice,
            livePrice,
            sp.qty,
            sp.unrealizedPnlUsdt
          );
          const sizingPreview = computeRecommendedNormalOpen({
            scout,
            extra,
            globalOpenParams: resolvedGlobalOpenParams,
            leadPositionAmt: sp.qty,
            refPrice: livePrice || sp.avgEntryPrice,
          });
          builtUpperForTarget.push({
            id: `UP_SIM::${taskId}::${k}`,
            box: 'UPPER_SIM_PUBLIC',
            accountRole: 'SCOUT',
            scoutId: taskId,
            parentScoutId: scout.id,
            scoutName: scout.name,
            scoutRemark: scout.remark,
            scoutDisplayLabel,
            traderId: sp.traderId || target.traderId,
            traderNickname: sp.traderNickname || target.nickname || '带单员',
            exchange,
            runMode,
            connectionMode: connMode,
            pushChannelType,
            pushChannelLabel,
            wsConnected,
            lastPushAt: simRep?.lastUpdatedAt || lastPushAt,
            sourceLabel: '沙盒仿真持仓',
            symbol: sp.symbol,
            positionSide: sp.positionSide,
            leverage: extra?.leverage,
            openTime: sp.openedAt,
            openTimeSource: 'SCOUT_FALLBACK',
            updateTime: simRep?.lastUpdatedAt || sp.openedAt,
            entryPrice: sp.avgEntryPrice,
            livePrice,
            positionAmt: sp.qty,
            notionalUsdt: sp.qty * (livePrice || sp.avgEntryPrice || 0),
            marginUsdt:
              extra?.leverage && extra.leverage > 0
                ? (sp.qty * (livePrice || sp.avgEntryPrice || 0)) / extra.leverage
                : undefined,
            rawPricePnlPct,
            unrealizedPnlUsdt,
            slippageVsEntryPct:
              sp.avgEntryPrice > 0 && livePrice > 0
                ? ((livePrice - sp.avgEntryPrice) / sp.avgEntryPrice) * 100
                : 0,
            cooperationStatus: sp.rescueTakeover ? '模拟防爆仓接管' : '已同步模拟沙盒',
            cooperationTone: sp.rescueTakeover ? 'rescue' : 'sim',
            lotId: sp.lotId,
            isHistorical: false,
            ignoreHistoricalEffective,
            ...sizingPreview,
          });
        }

        upperItems.push(...builtUpperForTarget);

        const isTier1PublicSim = task?.signalSourceTier === 'PUBLIC_LEAD_DIRECT';
        const isUnreadableSim = Boolean(
          task && (task.positionReadable === false || task.signalSourceTier === 'UNREADABLE')
        );
        const isHiddenPublic =
          !isTier1PublicSim &&
          connMode === 'PUBLIC_DIRECT' &&
          (!target.isPositionPublic ||
            scout.leadInfo?.positionShow === false ||
            /positionShow=false|未公开实时持仓|隐藏/i.test(String(task?.lastError || '')));
        const cooldownSec = task?.cooldownRemainingMs
          ? Math.ceil(task.cooldownRemainingMs / 1000)
          : 0;

        let stateKind: ScoutPanoramaTargetStatus['stateKind'] = 'EMPTY';
        let stateText = isTier1PublicSim
          ? '一级公域直读中 · 带单员当前空仓'
          : '当前空仓监听中 · 等待带单员开仓';
        if (builtUpperForTarget.length > 0) {
          stateKind = 'HAS_POSITIONS';
          stateText = `活跃持仓 ${builtUpperForTarget.length} 笔`;
        } else if (isUnreadableSim) {
          stateKind = 'UNREADABLE';
          stateText =
            task?.positionUnreadableReason ||
            task?.lastError ||
            '无法读取持仓信息（本程序不能读取私域带单员任何持仓数据信号）';
        } else if (isHiddenPublic) {
          stateKind = 'HIDDEN_PUBLIC';
          stateText =
            '无法读取持仓信息：带单员已隐藏公开持仓（免 API 不可读，可切换小号只读 API 监听）';
        } else if (task?.rateLimited && cooldownSec > 0) {
          stateKind = 'RATE_LIMITED';
          stateText = `币安防限流退避冷却中 (${cooldownSec}s)，正在错峰恢复`;
        } else if (task?.status === 'ERROR' || task?.status === 'FUSED_DISCONNECTED') {
          stateKind = 'ERROR';
          stateText = task.lastError || '无法读取持仓信息：公域接口拉取异常，自动重试中';
        } else if (!task || task.status === 'CONNECTING') {
          stateKind = 'INITIALIZING';
          stateText = '正在拉取带单员公开持仓快照...';
        }

        upperTargetStatuses.push({
          key: `UP_TRG::${taskId}`,
          box: 'UPPER_SIM_PUBLIC',
          scoutId: taskId,
          parentScoutId: scout.id,
          scoutDisplayLabel,
          traderId: target.traderId,
          traderNickname: target.nickname || target.traderId || '带单员',
          exchange,
          runMode,
          connectionMode: connMode,
          targetStatus: target.status,
          pushChannelType,
          pushChannelLabel,
          wsConnected,
          lastPushAt,
          stateKind,
          stateText,
          positionsCount: builtUpperForTarget.length,
          cooldownRemainingSec: cooldownSec > 0 ? cooldownSec : undefined,
          errorDetail: task?.lastError,
        });
      }

      if (belongsLower) {
        const mergedLowerMap = new Map<string, WsLivePositionRecord>();
        // 1) 优先装载浏览器+后端直推 WS 持仓
        for (const wp of wsRows) {
          if (wp.positionAmt <= 0) continue;
          mergedLowerMap.set(`${wp.symbol}_${wp.positionSide}`, wp);
        }
        // 2) 用后端监控快照补全未覆盖到的实时持仓或缺失元数据
        for (const tp of taskPositions) {
          if (!tp || tp.positionAmt <= 0) continue;
          if (tp.plaintextRestoredFrom && !tp.isPrivacyMasked && !String(tp.symbol || '').startsWith('PRIVACY_')) {
            for (const mk of Array.from(mergedLowerMap.keys())) {
              if (mk.startsWith('PRIVACY_') && mk.endsWith(`_${tp.positionSide}`)) {
                mergedLowerMap.delete(mk);
              }
            }
          }
          const k = `${tp.symbol}_${tp.positionSide}`;
          const existing = mergedLowerMap.get(k);
          if (!existing) {
            mergedLowerMap.set(k, {
              key: `SCOUT::${taskId}::${exchange}::${k}`,
              accountRole: 'SCOUT',
              scoutId: taskId,
              parentScoutId: scout.id,
              traderId: target.traderId,
              traderNickname: target.nickname,
              scoutLabel: scoutDisplayLabel,
              exchange,
              symbol: tp.symbol,
              instId: tp.instId,
              positionSide: tp.positionSide,
              positionAmt: tp.positionAmt,
              contracts: tp.contracts,
              entryPrice: tp.entryPrice,
              markPrice: tp.markPrice,
              unRealizedProfit: tp.unRealizedProfit,
              leverage: tp.leverage,
              marginMode: tp.marginMode,
              marginUsdt: tp.marginUsdt,
              notionalUsdt: tp.notionalUsdt,
              liquidationPrice: tp.liquidationPrice,
              openTime: tp.openTime,
              updateTime: tp.updateTime,
              lastWsPushAt: lastPushAt || tp.updateTime,
              channel:
                wsConnected && !isBinanceCopyWalletFallback && !/带单直读兜底|公域|REST/.test(String(tp.source || ''))
                  ? 'WS_STREAM'
                  : 'REST_RECONCILE',
              source:
                tp.source ||
                (wsConnected && !isBinanceCopyWalletFallback ? '私有WS推送' : 'REST热备'),
              isHistorical: tp.isHistorical,
              isPrivacyMasked: tp.isPrivacyMasked,
              plaintextRestoredFrom: tp.plaintextRestoredFrom,
            });
          } else {
            mergedLowerMap.set(k, {
              ...existing,
              instId: existing.instId ?? tp.instId,
              contracts: tp.contracts ?? existing.contracts,
              leverage: existing.leverage ?? tp.leverage,
              marginMode: existing.marginMode ?? tp.marginMode,
              marginUsdt: existing.marginUsdt ?? tp.marginUsdt,
              notionalUsdt: existing.notionalUsdt ?? tp.notionalUsdt,
              liquidationPrice: existing.liquidationPrice ?? tp.liquidationPrice,
              openTime: (() => {
                const exHasReal = Boolean(existing.openTime && existing.openTime > 0 && existing.openTime !== existing.updateTime);
                const tpHasReal = Boolean(tp.openTime && tp.openTime > 0 && tp.openTime !== tp.updateTime);
                if (exHasReal && tpHasReal) return Math.min(existing.openTime!, tp.openTime!);
                if (tpHasReal) return tp.openTime;
                if (exHasReal) return existing.openTime;
                return undefined;
              })(),
              isHistorical: tp.isHistorical ?? existing.isHistorical,
              isPrivacyMasked: tp.isPrivacyMasked !== undefined ? tp.isPrivacyMasked : existing.isPrivacyMasked,
              plaintextRestoredFrom: tp.plaintextRestoredFrom ?? existing.plaintextRestoredFrom,
            });
          }
        }

        const builtLowerForTarget: ScoutPanoramaPositionItem[] = [];
        for (const wp of mergedLowerMap.values()) {
          const isMasked = Boolean(wp.isPrivacyMasked || String(wp.symbol || '').startsWith('PRIVACY_'));
          const livePrice = isMasked
            ? 0
            : resolveLiveSymbolPrice(
                wp.symbol,
                wp.markPrice,
                wp.entryPrice,
                getMarkPrice
              );
          const notionalUsdt =
            wp.notionalUsdt && wp.notionalUsdt > 0
              ? wp.notionalUsdt
              : isMasked
                ? 0
                : wp.positionAmt * (livePrice || wp.entryPrice || 0);
          const unrealizedPnlUsdt = isMasked
            ? Number.isFinite(wp.unRealizedProfit)
              ? wp.unRealizedProfit
              : 0
            : computeUnrealizedPnlUsdt(
                wp.positionSide,
                wp.entryPrice,
                livePrice,
                wp.positionAmt,
                wp.unRealizedProfit
              );
          const rawPricePnlPct = isMasked
            ? notionalUsdt > 0
              ? (unrealizedPnlUsdt / notionalUsdt) * 100
              : 0
            : computeRawPricePnlPct(
                wp.positionSide,
                wp.entryPrice,
                livePrice
              );
          const itemIsHistorical = Boolean(wp.isHistorical);
          const coop = isMasked
            ? {
                status: '隐私隐藏 · 仅透视',
                tone: 'sim' as const,
                detail: '带单员已隐藏具体币种，暂不自动/手动开仓，仅实时同步方向/杠杆/保证金/盈亏',
              }
            : resolveCooperationStatus({
                runMode: 'LIVE',
                parentScoutId: scout.id,
                symbol: wp.symbol,
                positionSide: wp.positionSide,
                traderId: target.traderId,
                task,
                liveBridgeState,
                liveStoreSlots,
                simStoreSlots: [],
                simEngineReport: null,
                isHistorical: itemIsHistorical,
                ignoreHistoricalEffective,
              });
          const sizingPreview = computeRecommendedNormalOpen({
            scout,
            extra,
            globalOpenParams: resolvedGlobalOpenParams,
            leadPositionAmt: wp.positionAmt,
            refPrice: livePrice || wp.entryPrice,
          });
          const isFallbackSource = Boolean(
            wp.channel === 'REST_RECONCILE' ||
              /带单直读兜底|REST热备/.test(String(wp.source || '')) ||
              isBinanceCopyWalletFallback
          );
          const itemPushType: PanoramaPushChannelType =
            isTier1PublicDirect || connMode === 'PUBLIC_DIRECT'
              ? 'PUBLIC_DIRECT'
              : !isFallbackSource &&
                  (wp.source === 'BROWSER_OKX_PRIVATE_WS' ||
                    wp.source === 'BACKEND_SCOUT_WS' ||
                    wp.source === '私有WS推送' ||
                    wp.channel === 'WS_STREAM' ||
                    wp.channel === 'positions' ||
                    wp.channel === 'balance_and_position' ||
                    wp.channel === 'ACCOUNT_UPDATE' ||
                    pushChannelType === 'WS_DIRECT' ||
                    task?.okx59263FallbackActive)
                ? 'WS_DIRECT'
                : 'REST_FALLBACK';

          builtLowerForTarget.push({
            id: `LOW::${taskId}::${wp.symbol}_${wp.positionSide}`,
            box: 'LOWER_LIVE_WS',
            accountRole: 'SCOUT',
            scoutId: taskId,
            parentScoutId: scout.id,
            scoutName: scout.name,
            scoutRemark: scout.remark,
            scoutDisplayLabel,
            traderId: target.traderId,
            traderNickname: target.nickname || target.traderId || '带单员',
            exchange,
            runMode,
            connectionMode: connMode,
            pushChannelType: itemPushType,
            pushChannelLabel:
              isTier1PublicDirect
                ? connMode === 'HIDDEN_API'
                  ? '一级公域直读 (1.2s~2.2s · 小号后台记账)'
                  : '一级公域直读 (1.2s~2.2s)'
                : isBinanceCopyWalletFallback
                  ? task?.fallbackRateLimited
                    ? '带单兜底冷却中 · 小号WS在线'
                    : '跟单子钱包补充对账 (小号WS优先)'
                  : task?.okx59263FallbackActive
                    ? '59263降级·带单员直读 (1.8s)'
                    : itemPushType === 'WS_DIRECT'
                      ? 'WEB 广播直推 · 秒级实时'
                      : itemPushType === 'REST_FALLBACK'
                        ? 'REST 热备'
                        : '公域直连',
            wsConnected: wsConnected || itemPushType === 'WS_DIRECT',
            lastPushAt: wp.lastWsPushAt || lastPushAt,
            sourceLabel: wp.source,
            symbol: wp.symbol,
            ...(wp.instId ? { instId: wp.instId } : {}),
            positionSide: wp.positionSide,
            leverage: wp.leverage,
            marginMode: wp.marginMode,
            ...(() => {
              const resolvedOpen = resolveLeadPositionOpenTime({
                openTime: wp.openTime,
                updateTime: wp.updateTime,
                fallbackTime: wp.updateTime,
                cacheKey: `LOW::${taskId}::${wp.symbol}_${wp.positionSide}`,
              });
              return {
                ...(resolvedOpen.timestamp ? { openTime: resolvedOpen.timestamp } : {}),
                openTimeSource: resolvedOpen.source,
              };
            })(),
            updateTime: wp.updateTime,
            entryPrice: wp.entryPrice,
            livePrice,
            positionAmt: wp.positionAmt,
            ...(wp.contracts && wp.contracts > 0 ? { contracts: wp.contracts } : {}),
            notionalUsdt,
            marginUsdt:
              wp.marginUsdt ??
              (notionalUsdt > 0 && wp.leverage && wp.leverage > 0
                ? notionalUsdt / wp.leverage
                : undefined),
            liquidationPrice: wp.liquidationPrice,
            rawPricePnlPct,
            unrealizedPnlUsdt,
            slippageVsEntryPct:
              !isMasked && wp.entryPrice > 0 && livePrice > 0
                ? ((livePrice - wp.entryPrice) / wp.entryPrice) * 100
                : 0,
            cooperationStatus: coop.status,
            cooperationTone: coop.tone,
            cooperationDetail: coop.detail,
            lotId: coop.lotId,
            isHistorical: itemIsHistorical,
            ...(isMasked ? { isPrivacyMasked: true } : {}),
            ...(wp.plaintextRestoredFrom ? { plaintextRestoredFrom: wp.plaintextRestoredFrom } : {}),
            ignoreHistoricalEffective,
            manualOpenedSlot: coop.manualOpenedSlot,
            ...sizingPreview,
          });
        }

        lowerItems.push(...builtLowerForTarget);

        const copyWalletUsdt =
          exchange === 'BINANCE' &&
          typeof task?.binanceCopyWalletUsdt === 'number' &&
          task.binanceCopyWalletUsdt > 0
            ? task.binanceCopyWalletUsdt
            : null;
        const isCopyWalletApiRestricted = Boolean(
          exchange === 'BINANCE' &&
            connMode === 'HIDDEN_API' &&
            builtLowerForTarget.length === 0 &&
            (isBinanceCopyWalletFallback || copyWalletUsdt !== null)
        );

        const isUnreadableLower = Boolean(
          task && (task.positionReadable === false || task.signalSourceTier === 'UNREADABLE')
        );
        let stateKind: ScoutPanoramaTargetStatus['stateKind'] = 'EMPTY';
        let stateText =
          isTier1PublicDirect
            ? '一级公域直读中 · 带单员当前空仓（小号后台记账）'
            : task?.okx59263FallbackActive
              ? '59263降级·带单员直读监控中 (1.8s) · 当前空仓'
              : connMode === 'HIDDEN_API'
                ? '二级小号 WS 实时通道在线 · 当前空仓等待信号'
                : '实盘监听中 · 当前空仓等待信号';

        if (builtLowerForTarget.length > 0) {
          stateKind = 'HAS_POSITIONS';
          stateText = isTier1PublicDirect
            ? `一级公域直读实时持仓 ${builtLowerForTarget.length} 笔`
            : task?.okx59263FallbackActive
              ? `带单员直读高频同步 ${builtLowerForTarget.length} 笔`
              : `WS 直推实时持仓 ${builtLowerForTarget.length} 笔`;
        } else if (task?.channelMode === 'AUTH_ERROR' || channelDiag?.status === 'AUTH_ERROR') {
          stateKind = 'ERROR';
          stateText =
            task?.positionUnreadableReason ||
            task?.channelErrorDetail ||
            channelDiag?.errorDetail ||
            '无法读取持仓信息：只读 API 鉴权或网络异常，请核对密钥与 IP 白名单';
        } else if (isUnreadableLower) {
          stateKind = 'UNREADABLE';
          stateText =
            task?.positionUnreadableReason ||
            task?.channelErrorDetail ||
            task?.lastError ||
            '无法读取持仓信息（本程序不能读取私域带单员任何持仓数据信号）';
        } else if (isCopyWalletApiRestricted) {
          stateKind = 'UNREADABLE';
          stateText =
            task?.channelErrorDetail ||
            `无法读取持仓信息：普通合约持仓为 0，跟单子钱包 (${copyWalletUsdt !== null ? `${copyWalletUsdt.toFixed(2)} USDT` : '已入金'}) 受币安只读 API 限制不可直读`;
        } else if (task?.channelErrorDetail) {
          stateKind = 'EMPTY';
          stateText = task.channelErrorDetail;
        }

        lowerTargetStatuses.push({
          key: `LOW_TRG::${taskId}`,
          box: 'LOWER_LIVE_WS',
          scoutId: taskId,
          parentScoutId: scout.id,
          scoutDisplayLabel,
          traderId: target.traderId,
          traderNickname: target.nickname || target.traderId || '带单员',
          exchange,
          runMode,
          connectionMode: connMode,
          targetStatus: target.status,
          pushChannelType,
          pushChannelLabel,
          wsConnected,
          lastPushAt,
          stateKind,
          stateText,
          positionsCount: builtLowerForTarget.length,
          errorDetail: task?.channelErrorDetail || channelDiag?.errorDetail,
        });
      }
    }
  }

  // 下框额外接入：主账号实盘跟单槽位（liveBridgeState.activeSlots）与主账号 WS 直推持仓
  const coveredMainKeys = new Set<string>();
  if (Array.isArray(liveBridgeState?.activeSlots)) {
    for (const slot of liveBridgeState.activeSlots) {
      if (slot.status !== 'ACTIVE') continue;
      const ex: 'BINANCE' | 'OKX' = slot.exchange === 'OKX' ? 'OKX' : 'BINANCE';
      const parentId = parseScoutTargetKey(slot.parentScoutId || slot.scoutId).parentScoutId;
      // 若已经在 lowerItems 中存在同一 scout+symbol+side，则不重复添加，只确保主账号桥接状态同步
      const existsInScoutLower = lowerItems.some(
        (it) =>
          it.parentScoutId === parentId &&
          it.symbol === slot.symbol &&
          it.positionSide === slot.positionSide &&
          (!slot.traderId || !it.traderId || it.traderId === slot.traderId)
      );
      if (existsInScoutLower) continue;

      const mainWsMatch = mainAccountWsPositions.find(
        (m) => m.symbol === slot.symbol && m.positionSide === slot.positionSide
      );
      const mainDiag = channelByKey.get(`MAIN::${ex}`);
      const mainWsOn = mainDiag?.status === 'CONNECTED';
      const livePrice = resolveLiveSymbolPrice(
        slot.symbol,
        mainWsMatch?.markPrice || slot.currentMarkPrice,
        slot.entryPrice,
        getMarkPrice
      );
      const qty = mainWsMatch?.positionAmt && mainWsMatch.positionAmt > 0 ? mainWsMatch.positionAmt : slot.qty;
      const entry = mainWsMatch?.entryPrice && mainWsMatch.entryPrice > 0 ? mainWsMatch.entryPrice : slot.entryPrice;
      const rawPricePnlPct = computeRawPricePnlPct(slot.positionSide, entry, livePrice);
      const fallbackSlotUpl =
        (slot.unrealizedPnlPct / 100) * (slot.notionalUsdt || qty * entry || 0);
      const unrealizedPnlUsdt = computeUnrealizedPnlUsdt(
        slot.positionSide,
        entry,
        livePrice,
        qty,
        fallbackSlotUpl
      );
      // 仅匹配 LIVE 实盘槽位池，严禁模拟槽位混入实盘主账号槽位
      const matchedStoreForSlot = liveStoreSlots.find(
        (st) => st.slotId === slot.slotId || (st.lotId && slot.lotId && st.lotId === slot.lotId)
      );
      const rescueAdds = matchedStoreForSlot?.rescueAddCount ?? 0;
      coveredMainKeys.add(`${ex}::${slot.symbol}_${slot.positionSide}`);

      lowerItems.push({
        id: `MAIN_SLOT::${slot.slotId}`,
        box: 'LOWER_LIVE_WS',
        accountRole: 'MAIN_ACCOUNT',
        scoutId: slot.scoutId,
        parentScoutId: parentId,
        scoutName: slot.scoutName,
        scoutDisplayLabel: `${slot.scoutName} (主账号实盘槽位)`,
        traderId: slot.traderId,
        traderNickname: slot.traderNickname || slot.boundTraderNickname || '带单员',
        exchange: ex,
        runMode: 'LIVE',
        connectionMode: 'HIDDEN_API',
        pushChannelType: mainWsOn ? 'WS_DIRECT' : 'REST_FALLBACK',
        pushChannelLabel: mainWsOn ? 'WEB 广播直推 · 秒级实时' : 'REST 热备',
        wsConnected: mainWsOn,
        lastPushAt: mainWsMatch?.lastWsPushAt || mainDiag?.lastEventAt || liveBridgeState.updatedAt,
        sourceLabel: mainWsOn ? '主账号 WS 实盘同步' : '实盘桥接台账',
        symbol: slot.symbol,
        positionSide: slot.positionSide,
        leverage: mainWsMatch?.leverage,
        marginMode: mainWsMatch?.marginMode,
        ...(() => {
          const resolvedOpen = resolveLeadPositionOpenTime({
            openTime: mainWsMatch?.openTime,
            updateTime: mainWsMatch?.updateTime,
            fallbackTime: slot.openedAt,
            cacheKey: `MAIN_SLOT::${slot.slotId}`,
          });
          return {
            ...(resolvedOpen.timestamp ? { openTime: resolvedOpen.timestamp } : {}),
            openTimeSource: resolvedOpen.source,
          };
        })(),
        updateTime: mainWsMatch?.updateTime || liveBridgeState.updatedAt,
        entryPrice: entry,
        livePrice,
        positionAmt: qty,
        notionalUsdt: qty * (livePrice || entry || 0),
        marginUsdt: mainWsMatch?.marginUsdt,
        liquidationPrice: mainWsMatch?.liquidationPrice,
        rawPricePnlPct,
        unrealizedPnlUsdt,
        slippageVsEntryPct: entry > 0 && livePrice > 0 ? ((livePrice - entry) / entry) * 100 : 0,
        cooperationStatus:
          slot.controlOwner === 'RESCUE_TAKEOVER'
            ? `已移交防爆仓${rescueAdds > 0 ? ` (补仓${rescueAdds}次)` : ''}`
            : matchedStoreForSlot?.manualOpen
              ? '已手动开仓 · 默认随带单平仓'
              : '已同步主账号',
        cooperationTone: slot.controlOwner === 'RESCUE_TAKEOVER' ? 'rescue' : 'synced',
        cooperationDetail: `实盘批次 ${slot.lotId || slot.tagId || slot.slotId}`,
        lotId: slot.lotId || slot.slotId,
        isHistorical: false,
        ignoreHistoricalEffective: globalIgnoreHistorical,
        recommendedNormalNotionalUsdt: Number((qty * (livePrice || entry || 0)).toFixed(2)),
        recommendedNormalQty: Number(qty.toFixed(6)),
        sizingModeEffective: resolvedGlobalOpenParams.sizingMode,
        fixedMarginUsdtEffective: resolvedGlobalOpenParams.fixedMarginUsdt,
        sizeRatioEffective: resolvedGlobalOpenParams.sizeRatio,
        maxTotalCapitalUsdtEffective: resolvedGlobalOpenParams.maxTotalCapitalUsdt,
        manualOpenedSlot: matchedStoreForSlot?.manualOpen ? matchedStoreForSlot : undefined,
      });
    }
  }

  // 主账号直连 WS 持仓（尚未在实盘跟单槽位中出现的直接 WS 仓位）
  for (const mPos of mainAccountWsPositions) {
    if (mPos.positionAmt <= 0) continue;
    const mk = `${mPos.exchange}::${mPos.symbol}_${mPos.positionSide}`;
    if (coveredMainKeys.has(mk)) continue;
    const mainDiag = channelByKey.get(`MAIN::${mPos.exchange}`);
    const mainWsOn = mainDiag?.status === 'CONNECTED';
    const livePrice = resolveLiveSymbolPrice(
      mPos.symbol,
      mPos.markPrice,
      mPos.entryPrice,
      getMarkPrice
    );
    const rawPricePnlPct = computeRawPricePnlPct(
      mPos.positionSide,
      mPos.entryPrice,
      livePrice
    );
    const unrealizedPnlUsdt = computeUnrealizedPnlUsdt(
      mPos.positionSide,
      mPos.entryPrice,
      livePrice,
      mPos.positionAmt,
      mPos.unRealizedProfit
    );
    const notionalUsdt =
      mPos.notionalUsdt && mPos.notionalUsdt > 0
        ? mPos.notionalUsdt
        : mPos.positionAmt * (livePrice || mPos.entryPrice || 0);

    lowerItems.push({
      id: `MAIN_WS::${mk}`,
      box: 'LOWER_LIVE_WS',
      accountRole: 'MAIN_ACCOUNT',
      scoutId: `MAIN_${mPos.exchange}`,
      parentScoutId: `MAIN_${mPos.exchange}`,
      scoutName: '执行主账号',
      scoutDisplayLabel: `执行主账号 (${mPos.exchange === 'OKX' ? '欧易' : '币安'})`,
      traderNickname: '主账号实盘 WS',
      exchange: mPos.exchange,
      runMode: 'LIVE',
      connectionMode: 'HIDDEN_API',
      pushChannelType: 'WS_DIRECT',
      pushChannelLabel: 'WEB 广播直推 · 秒级实时',
      wsConnected: mainWsOn || true,
      lastPushAt: mPos.lastWsPushAt,
      sourceLabel: mPos.source,
      symbol: mPos.symbol,
      positionSide: mPos.positionSide,
      leverage: mPos.leverage,
      marginMode: mPos.marginMode,
      ...(() => {
        const resolvedOpen = resolveLeadPositionOpenTime({
          openTime: mPos.openTime,
          updateTime: mPos.updateTime,
          fallbackTime: mPos.updateTime,
          cacheKey: `MAIN_WS::${mk}`,
        });
        return {
          ...(resolvedOpen.timestamp ? { openTime: resolvedOpen.timestamp } : {}),
          openTimeSource: resolvedOpen.source,
        };
      })(),
      updateTime: mPos.updateTime,
      entryPrice: mPos.entryPrice,
      livePrice,
      positionAmt: mPos.positionAmt,
      notionalUsdt,
      marginUsdt:
        mPos.marginUsdt ??
        (notionalUsdt > 0 && mPos.leverage && mPos.leverage > 0
          ? notionalUsdt / mPos.leverage
          : undefined),
      liquidationPrice: mPos.liquidationPrice,
      rawPricePnlPct,
      unrealizedPnlUsdt,
      slippageVsEntryPct:
        mPos.entryPrice > 0 && livePrice > 0
          ? ((livePrice - mPos.entryPrice) / mPos.entryPrice) * 100
          : 0,
      cooperationStatus: '主账号 WS 实时持仓',
      cooperationTone: 'synced',
      cooperationDetail: `频道 ${mPos.channel}`,
      isHistorical: false,
      ignoreHistoricalEffective: globalIgnoreHistorical,
      recommendedNormalNotionalUsdt: Number(notionalUsdt.toFixed(2)),
      recommendedNormalQty: Number(mPos.positionAmt.toFixed(6)),
      sizingModeEffective: resolvedGlobalOpenParams.sizingMode,
      fixedMarginUsdtEffective: resolvedGlobalOpenParams.fixedMarginUsdt,
      sizeRatioEffective: resolvedGlobalOpenParams.sizeRatio,
      maxTotalCapitalUsdtEffective: resolvedGlobalOpenParams.maxTotalCapitalUsdt,
    });
  }

  return {
    workingScoutsCount: workingScouts.length,
    workingTargetsCount,
    upperItems,
    upperTargetStatuses,
    lowerItems,
    lowerTargetStatuses,
    scoutFilterOptions,
  };
}
