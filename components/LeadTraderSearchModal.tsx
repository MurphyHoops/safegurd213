import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import {
  X,
  Search,
  RefreshCw,
  ShieldCheck,
  KeyRound,
  Sparkles,
  TrendingUp,
  Users,
  Clock,
  AlertCircle,
  CheckCircle2,
  Copy,
  Check,
  HelpCircle,
  SlidersHorizontal,
  ChevronDown,
  ChevronUp,
  RotateCcw,
  Star,
  Pencil,
} from 'lucide-react';
import {
  FavoriteLeadTraderItem,
  SCOUT_FAVORITE_TRADERS_UPDATED_EVENT,
  buildFavoriteFromTrader,
  favoriteToStandardizedTrader,
  formatRelativeUpdatedAt,
  loadFavoriteTraders,
  makeFavoriteTraderKey,
  saveFavoriteTraders,
} from './scout/scoutFavoritesStorage';
import {
  formatScoutDisplayLabel,
  PrivateFollowVerifyResult,
} from '../src/copySignal/copySignalTypes';
import { OkxWhitelistIpAlert } from './scout/OkxWhitelistIpAlert';
import { SearchTraderPrivateNotice } from './scout/PrivateCopyGuideAndSearch';
import {
  COMMERCIAL_RELAY_UPDATED_EVENT,
  CommercialRelayConfig,
  loadCommercialRelayConfig,
  normalizeCommercialRelayUrl,
} from './scout/scoutInfraStorage';
import { formatFetchErrorMessage, resilientFetch } from '../src/utils/apiFetch';
import {
  formatLeadOpenTimeCompact,
  LeadOpenTimeSource,
  resolveLeadPositionOpenTime,
} from './scout/scoutRealtimePositionsModel';

export type RadarExchange = 'ALL' | 'OKX' | 'BINANCE';
export type RadarPeriod = '7D' | '30D' | '90D' | '180D';
export type RadarSortBy =
  | 'scoutScore'
  | 'periodRoi'
  | 'roi30d'
  | 'roi7d'
  | 'winRate'
  | 'maxDrawdown'
  | 'sharpeRatio'
  | 'calmarRatio'
  | 'copyTraderPnl'
  | 'aum'
  | 'leadDays';

export interface StandardizedLeadTrader {
  exchange: 'OKX' | 'BINANCE';
  traderId: string;
  nickname: string;
  avatar: string;
  period?: RadarPeriod;
  periodRoi?: number;
  roi7d?: number;
  roi30d?: number;
  winRate: number;
  maxDrawdown: number;
  aum: number;
  leadDays: number;
  isFull: boolean;
  isPositionPublic: boolean;
  scoutScore: number;
  copyTraderCount?: number;
  maxCopyTraderCount?: number;
  // 核心量化风控与 AI 诊断字段
  copyTraderPnl?: number | null;
  sharpeRatio?: number | null;
  calmarRatio?: number | null;
  leadTraderEquity?: number | null;
  aiTags?: string[];
  aiSummary?: string;
  isPrivate?: boolean;
  inviteCode?: string;
  privateDetectReason?: string;
  maxLeverage?: number | null;
  tradeCount?: number | null;
  profitSharePct?: number | null;
  minCopyAmountUsd?: number | null;
}

export interface StandardizedLeadPosition {
  symbol: string;
  instId?: string;
  side: 'LONG' | 'SHORT';
  leverage: number;
  entryPrice: number | null;
  markPrice: number | null;
  unrealizedPnl: number;
  roePercent: number;
  marginOrSize: number;
  positionAmt?: number;
  contracts?: number;
  openTime: number | null;
  openTimeSource?: LeadOpenTimeSource;
  updateTime?: number | null;
  source?: string;
  isPrivacyMasked?: boolean;
  plaintextRestoredFrom?: string;
}

const formatPrice = (val: number | null): string => {
  if (val === null || !Number.isFinite(val) || val <= 0) return '--';
  if (val >= 1000) return val.toLocaleString('en-US', { maximumFractionDigits: 2 });
  if (val >= 1) return val.toLocaleString('en-US', { maximumFractionDigits: 4 });
  return val.toLocaleString('en-US', { maximumFractionDigits: 6 });
};

export interface SyncedScoutPositionItem {
  symbol: string;
  instId?: string;
  positionSide: 'LONG' | 'SHORT';
  positionAmt: number;
  contracts?: number;
  entryPrice: number;
  markPrice: number;
  unRealizedProfit: number;
  leverage?: number;
  marginUsdt?: number;
  notionalUsdt?: number;
  openTime?: number;
  updateTime: number;
  source?: string;
  isPrivacyMasked?: boolean;
  plaintextRestoredFrom?: string;
}

export interface TraderLivePositionsDrawerProps {
  scoutId?: string;
  exchange: 'OKX' | 'BINANCE';
  traderId: string;
  isPositionPublic: boolean;
  isPrivate?: boolean;
  connectionMode?: 'PUBLIC_DIRECT' | 'HIDDEN_API';
  hiddenApiCredentials?: {
    apiKey?: string;
    apiSecret?: string;
    passphrase?: string;
  };
  buttonSize?: 'sm' | 'xs';
  defaultExpanded?: boolean;
  expandWhenHasData?: boolean;
  autoLoad?: boolean;
  persistKey?: string;
  onExpandedChange?: (expanded: boolean) => void;
  syncedSnapshot?: {
    isRunning: boolean;
    isRateLimitedCooldown?: boolean;
    cooldownRemainingMs?: number;
    status?: string;
    lastSuccessAt?: number;
    lastProbeAt?: number;
    channelLabel?: string;
    signalSourceTier?: 'PUBLIC_LEAD_DIRECT' | 'FOLLOWER_API' | 'UNREADABLE';
    positionReadable?: boolean;
    positionUnreadableReason?: string;
    okxProbeTrace?: string[];
    balanceSummary?: {
      totalBalance: number;
      availableMargin: number;
      usedMargin: number;
      fundingBalance?: number;
      balanceError?: string;
    } | null;
    lastError?: string;
    channelErrorDetail?: string;
    binanceCopyWalletOnly?: boolean;
    binanceCopyWalletUsdt?: number | null;
    binanceSapiStatusNote?: string;
    positions: SyncedScoutPositionItem[];
  } | null;
  onOkxProbeSuccess?: (result: {
    accountBalance?: {
      totalBalance: number;
      availableMargin: number;
      usedMargin: number;
      fundingBalance?: number;
      balanceError?: string;
      balanceUpdatedAt?: number;
    } | null;
    detectedPositions: Array<{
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
      isPrivacyMasked?: boolean;
      plaintextRestoredFrom?: string;
    }>;
    okxProbeTrace?: string[];
    warning?: string;
    balanceError?: string;
    timestamp: number;
    channelSource?: string;
  }) => void;
  onPositionsStatusChange?: (
    status: 'ok' | 'hidden' | 'error',
    meta?: {
      isEmpty?: boolean;
      rateLimited?: boolean;
      message?: string;
      isPartialMasked?: boolean;
      observedMaxLeverage?: number;
    }
  ) => void;
}

// 仅在当前浏览会话内记住已绑定带单员面板的手动收起状态；换绑带单员或点击“展开持仓”后恢复常显
const sessionCollapsedDrawerMap = new Map<string, boolean>();

export function clearPositionsDrawerCollapsedState(persistKey: string): void {
  sessionCollapsedDrawerMap.delete(persistKey);
}
const EMPTY_SYNCED_POSITIONS: StandardizedLeadPosition[] = [];

// 保留最近一次成功拉取的持仓快照，触发 90801003 限流冷却时继续展示上次持仓，绝不直接清空变成红框
const sessionLastPositionsMap = new Map<
  string,
  {
    positions: StandardizedLeadPosition[];
    fetchedAt: number;
    warning?: string;
    okxProbeTrace?: string[];
    channelSource?: string;
    balanceSummary?: {
      totalBalance: number;
      availableMargin: number;
      usedMargin: number;
      fundingBalance?: number;
      balanceError?: string;
    } | null;
  }
>();

export const TraderLivePositionsDrawer: React.FC<TraderLivePositionsDrawerProps> = ({
  exchange,
  traderId,
  isPositionPublic,
  isPrivate = false,
  connectionMode = 'PUBLIC_DIRECT',
  hiddenApiCredentials,
  buttonSize = 'xs',
  defaultExpanded = false,
  expandWhenHasData = false,
  autoLoad = false,
  persistKey,
  syncedSnapshot = null,
  onExpandedChange,
  onOkxProbeSuccess,
  onPositionsStatusChange,
}) => {
  const cleanTraderId = String(traderId || '').trim();
  const isHiddenMode = connectionMode === 'HIDDEN_API';
  const preferPublicLeadDirect = Boolean(!isPrivate && isPositionPublic && cleanTraderId);
  const canReadPositions = preferPublicLeadDirect || isHiddenMode;
  const sessionKey = persistKey || `${exchange}:${connectionMode}:${cleanTraderId}`;
  const traderCacheKey = `${exchange}:${connectionMode}:${cleanTraderId || 'SUB_API'}`;

  const initialHasLiveSync = Boolean(
    canReadPositions &&
      syncedSnapshot &&
      (syncedSnapshot.isRunning || syncedSnapshot.isRateLimitedCooldown)
  );
  const initialCacheEntry = initialHasLiveSync ? undefined : sessionLastPositionsMap.get(traderCacheKey);
  const initialCacheUsable = Boolean(
    initialCacheEntry &&
      Array.isArray(initialCacheEntry.positions) &&
      initialCacheEntry.positions.length > 0
  );
  const initialSyncedHasData = Boolean(
    syncedSnapshot &&
      ((Array.isArray(syncedSnapshot.positions) && syncedSnapshot.positions.length > 0) ||
        (typeof syncedSnapshot.binanceCopyWalletUsdt === 'number' &&
          syncedSnapshot.binanceCopyWalletUsdt > 0) ||
        (syncedSnapshot.balanceSummary &&
          ((syncedSnapshot.balanceSummary.totalBalance || 0) > 0 ||
            (syncedSnapshot.balanceSummary.availableMargin || 0) > 0 ||
            (syncedSnapshot.balanceSummary.fundingBalance || 0) > 0)))
  );

  const computeInitialExpanded = useCallback(() => {
    if (sessionCollapsedDrawerMap.get(sessionKey) === true) return false;
    if (defaultExpanded) return true;
    if (expandWhenHasData && (initialSyncedHasData || initialCacheUsable)) return true;
    return false;
  }, [defaultExpanded, expandWhenHasData, sessionKey]);

  const [expanded, setExpanded] = useState<boolean>(() => computeInitialExpanded());
  const [loading, setLoading] = useState(false);
  const [positions, setPositions] = useState<StandardizedLeadPosition[]>(
    () => (initialCacheUsable ? initialCacheEntry!.positions : [])
  );
  const [lastPositions, setLastPositions] = useState<StandardizedLeadPosition[] | null>(
    () => (initialCacheUsable ? initialCacheEntry!.positions : null)
  );
  const [posStatus, setPosStatus] = useState<'ok' | 'hidden' | 'error' | null>(() =>
    initialCacheUsable ? 'ok' : null
  );
  const [warning, setWarning] = useState<string | null>(
    () => (initialCacheUsable ? initialCacheEntry?.warning ?? null : null)
  );
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isRateLimitedError, setIsRateLimitedError] = useState(false);
  const [rateLimitCooldownUntil, setRateLimitCooldownUntil] = useState<number | null>(null);
  const [cooldownSecondsLeft, setCooldownSecondsLeft] = useState<number>(0);
  const [fromCache, setFromCache] = useState(false);
  const [hasLoaded, setHasLoaded] = useState<boolean>(() => initialCacheUsable);
  const [manualOverrideSynced, setManualOverrideSynced] = useState(false);
  const [lastProbeAt, setLastProbeAt] = useState<number | null>(
    () => (initialCacheUsable ? initialCacheEntry!.fetchedAt : null)
  );
  const [lastAttemptAt, setLastAttemptAt] = useState<number | null>(null);
  const [probeChannelSource, setProbeChannelSource] = useState<string>(
    () => (initialCacheUsable ? initialCacheEntry?.channelSource || 'REST' : 'REST')
  );
  const [probeTrace, setProbeTrace] = useState<string[]>(
    () => (initialCacheUsable ? initialCacheEntry?.okxProbeTrace || [] : [])
  );
  const [probeBalanceSummary, setProbeBalanceSummary] = useState<{
    totalBalance: number;
    availableMargin: number;
    usedMargin: number;
    fundingBalance?: number;
    balanceError?: string;
  } | null>(() => (initialCacheUsable ? initialCacheEntry?.balanceSummary ?? null : null));
  const [binanceCopyWalletInfo, setBinanceCopyWalletInfo] = useState<{
    copyWalletUsdt: number;
    sapiNote?: string;
  } | null>(null);

  const autoLoadedKeyRef = useRef<string | null>(null);
  const autoCooldownRefreshRef = useRef<number | null>(null);
  const probeRequestSeqRef = useRef<number>(0);
  const manualOverrideAtRef = useRef<number>(0);
  const manualToggleRef = useRef<boolean>(false);
  const lastPositionsRef = useRef<StandardizedLeadPosition[] | null>(lastPositions);
  lastPositionsRef.current = lastPositions;
  const onOkxProbeSuccessRef = useRef(onOkxProbeSuccess);
  onOkxProbeSuccessRef.current = onOkxProbeSuccess;
  const onPositionsStatusChangeRef = useRef(onPositionsStatusChange);
  onPositionsStatusChangeRef.current = onPositionsStatusChange;

  useEffect(() => {
    const liveSyncActive = Boolean(
      canReadPositions &&
        syncedSnapshot &&
        (syncedSnapshot.isRunning || syncedSnapshot.isRateLimitedCooldown)
    );
    const cachedSnap = liveSyncActive ? undefined : sessionLastPositionsMap.get(traderCacheKey);
    const cacheUsable = Boolean(
      cachedSnap && Array.isArray(cachedSnap.positions) && cachedSnap.positions.length > 0
    );
    manualToggleRef.current = false;
    setExpanded(computeInitialExpanded());
    setLoading(false);
    setPositions(cacheUsable ? cachedSnap!.positions : []);
    setLastPositions(cacheUsable ? cachedSnap!.positions : null);
    setPosStatus(cacheUsable ? 'ok' : null);
    setWarning(cacheUsable ? cachedSnap?.warning ?? null : null);
    setErrorMsg(null);
    setIsRateLimitedError(false);
    setRateLimitCooldownUntil(null);
    setCooldownSecondsLeft(0);
    setFromCache(cacheUsable);
    setHasLoaded(cacheUsable);
    setManualOverrideSynced(false);
    setBinanceCopyWalletInfo(null);
    manualOverrideAtRef.current = 0;
    setLastProbeAt(cacheUsable ? cachedSnap!.fetchedAt : null);
    setLastAttemptAt(null);
    setProbeChannelSource(cacheUsable ? cachedSnap?.channelSource || 'REST' : 'REST');
    setProbeTrace(cacheUsable ? cachedSnap?.okxProbeTrace || [] : []);
    setProbeBalanceSummary(cacheUsable ? cachedSnap?.balanceSummary ?? null : null);
    autoLoadedKeyRef.current = null;
    autoCooldownRefreshRef.current = null;
  }, [exchange, cleanTraderId, traderCacheKey, isPositionPublic, isHiddenMode, sessionKey, computeInitialExpanded]);

  const fetchPositions = useCallback(
    async (forceRefresh = false) => {
      if (!canReadPositions) return;
      if (!isHiddenMode && !cleanTraderId) return;
      const reqSeq = ++probeRequestSeqRef.current;
      const attemptStartedAt = Date.now();
      if (forceRefresh) {
        manualOverrideAtRef.current = attemptStartedAt;
      }
      setLastAttemptAt(attemptStartedAt);
      setLoading(true);
      setErrorMsg(null);
      setIsRateLimitedError(false);
      try {
        // 一级路由：只要非私域且带单员公开持仓（无论模拟还是实盘/小号API模式），优先直读带单员公开持仓信号
        let publicFallbackHint: string | null = null;
        if (preferPublicLeadDirect) {
          const exPath = exchange === 'BINANCE' ? 'binance' : 'okx';
          const qs = forceRefresh ? '?forceRefresh=true' : '';
          const pubResp = await resilientFetch(
            `/api/scout/traders/${exPath}/${encodeURIComponent(cleanTraderId)}/positions${qs}`,
            { timeoutMs: 15000, retries: 2 }
          ).catch(() => null);
          if (reqSeq !== probeRequestSeqRef.current) return;
          const pubData = pubResp ? await pubResp.json().catch(() => null) : null;
          if (pubResp?.ok && pubData && pubData.success && pubData.status !== 'hidden') {
            const fetchedAtTs = Number(pubData.fetchedAt || Date.now());
            const nextPositions: StandardizedLeadPosition[] = Array.isArray(pubData.positions)
              ? pubData.positions.map((p: any) => {
                  const symStr = String(p?.symbol || '');
                  const sideVal: 'LONG' | 'SHORT' =
                    String(p?.side || p?.positionSide || '').toUpperCase() === 'SHORT'
                      ? 'SHORT'
                      : 'LONG';
                  const resolvedOpen = resolveLeadPositionOpenTime({
                    openTime: Number(p?.openTime || 0) || null,
                    updateTime: Number(p?.updateTime || 0) || null,
                    fallbackTime: Number(p?.updateTime || fetchedAtTs) || null,
                    cacheKey: `DRAWER_PUB::${exchange}::${cleanTraderId}::${symStr}::${sideVal}`,
                  });
                  return {
                    ...p,
                    openTime: resolvedOpen.timestamp,
                    openTimeSource: resolvedOpen.source,
                    updateTime: Number(p?.updateTime || 0) || null,
                  };
                })
              : [];
            if (nextPositions.length > 0) {
              sessionLastPositionsMap.set(traderCacheKey, {
                positions: nextPositions,
                fetchedAt: fetchedAtTs,
                warning: pubData.warning || undefined,
                channelSource: '公域直读(一级路由)',
              });
            } else {
              sessionLastPositionsMap.delete(traderCacheKey);
            }
            if (forceRefresh) setManualOverrideSynced(true);
            setRateLimitCooldownUntil(null);
            setCooldownSecondsLeft(0);
            setIsRateLimitedError(false);
            setLastPositions(nextPositions);
            setPosStatus('ok');
            setPositions(nextPositions);
            setWarning(pubData.warning || null);
            setProbeChannelSource('公域直读(一级路由)');
            setLastProbeAt(fetchedAtTs);
            setFromCache(Boolean(pubData.fromCache));
            setHasLoaded(true);
            const partialMaskedNow =
              nextPositions.some((pos) => {
                const sym = String(pos.symbol || '').trim();
                return (
                  Boolean(pos.isPrivacyMasked) ||
                  !sym ||
                  sym.startsWith('PRIVACY_') ||
                  sym === '隐私合约' ||
                  sym.includes('***') ||
                  (pos.entryPrice === null &&
                    pos.markPrice === null &&
                    (pos.leverage > 0 || pos.marginOrSize > 0))
                );
              }) || /部分隐私|隐私隐藏|仅展示方向/i.test(String(pubData.warning || ''));
            const maxLevNow = nextPositions.reduce(
              (mx, pos) => (pos.leverage > mx ? pos.leverage : mx),
              0
            );
            onPositionsStatusChangeRef.current?.('ok', {
              isEmpty: nextPositions.length === 0,
              isPartialMasked: partialMaskedNow,
              ...(maxLevNow > 0 ? { observedMaxLeverage: maxLevNow } : {}),
            });
            return;
          }
          // 若带单员实时改为隐藏/无法读取，且当前未配置小号 API，直接报错/隐藏；若已配小号 API，则自动降级到二级路由探测小号
          if (!isHiddenMode) {
            const rawErr =
              pubData?.errorMessage || pubData?.error || `接口请求失败 (HTTP ${pubResp?.status ?? 502})`;
            const isHiddenPub =
              pubData?.status === 'hidden' ||
              /未公开|私域|PRIVATE|positionShow=false|隐藏持仓|权限受限|forbidden|unauthorized|51008/i.test(
                String(rawErr)
              );
            const isRateLimit =
              pubResp?.status === 429 ||
              Boolean(pubData?.rateLimited) ||
              /90801003|429|频率限制|冷却/i.test(String(rawErr));
            if (isHiddenPub) {
              setRateLimitCooldownUntil(null);
              setIsRateLimitedError(false);
              setPosStatus('hidden');
              setPositions([]);
              setWarning(null);
              setErrorMsg(rawErr);
              setHasLoaded(true);
              onPositionsStatusChangeRef.current?.('hidden', { message: rawErr });
              return;
            }
            if (isRateLimit) {
              const cdMs =
                Number(pubData?.cooldownRemainingMs) > 0 ? Number(pubData.cooldownRemainingMs) : 30_000;
              setRateLimitCooldownUntil(Date.now() + cdMs);
              setIsRateLimitedError(true);
              const existingSnap =
                lastPositionsRef.current ??
                sessionLastPositionsMap.get(traderCacheKey)?.positions ??
                (Array.isArray(pubData?.lastPositions) ? pubData.lastPositions : null);
              if (existingSnap !== null) {
                setPositions(existingSnap);
                setLastPositions(existingSnap);
                setPosStatus('ok');
                setErrorMsg(null);
                setFromCache(true);
                setHasLoaded(true);
                return;
              }
            }
            setPosStatus('error');
            setPositions([]);
            setWarning(null);
            setErrorMsg(rawErr);
            setHasLoaded(true);
            onPositionsStatusChangeRef.current?.('error', {
              rateLimited: isRateLimit,
              message: rawErr,
            });
            return;
          }
          publicFallbackHint =
            pubData?.errorMessage || pubData?.error || '带单员公开通道不可读，已自动降级探测跟单小号';
        }

        if (isHiddenMode) {
          const apiKey = String(hiddenApiCredentials?.apiKey || '').trim();
          const apiSecret = String(hiddenApiCredentials?.apiSecret || '').trim();
          const passphrase = String(hiddenApiCredentials?.passphrase || '').trim();
          if (!apiKey || !apiSecret || (exchange === 'OKX' && !passphrase)) {
            if (reqSeq !== probeRequestSeqRef.current) return;
            setPosStatus('error');
            setPositions([]);
            setErrorMsg(
              `${publicFallbackHint ? `${publicFallbackHint}；` : ''}无法读取持仓信息：尚未配置完整的「${exchange === 'OKX' ? '欧易' : '币安'}」只读小号 API 密钥`
            );
            setHasLoaded(true);
            return;
          }

          const endpoint =
            exchange === 'OKX' ? '/api/okx/copy-positions' : '/api/binance/copy-positions';
          const payload =
            exchange === 'OKX'
              ? { apiKey, apiSecret, passphrase, ...(cleanTraderId ? { leadTraderId: cleanTraderId } : {}) }
              : { apiKey, apiSecret };
          const resp = await resilientFetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            timeoutMs: 22000,
            retries: 2,
          });
          if (reqSeq !== probeRequestSeqRef.current) return;
          const data = await resp.json().catch(() => null);
          if (!resp.ok || !data?.success) {
            if (forceRefresh) setManualOverrideSynced(true);
            setPosStatus('error');
            setPositions([]);
            setWarning(null);
            if (Array.isArray(data?.okxProbeTrace) && data.okxProbeTrace.length > 0) {
              setProbeTrace(data.okxProbeTrace.map(String));
            }
            setErrorMsg(data?.error || `小号只读接口请求失败 (HTTP ${resp.status})`);
            setHasLoaded(true);
            return;
          }

          const rawRows: any[] = Array.isArray(data.positions) ? data.positions : [];
          let mapped: StandardizedLeadPosition[] = rawRows.map((p: any) => {
            const symStr = String(p.symbol || '');
            const isMasked = Boolean(p.isPrivacyMasked || symStr.startsWith('PRIVACY_'));
            const entry = Number(p.entryPrice || 0);
            const mark = Number(p.markPrice || entry || 0);
            const amt = Number(p.positionAmt || 0);
            const notional =
              Number(p.notionalUsdt || 0) > 0
                ? Number(p.notionalUsdt)
                : !isMasked && amt > 0 && (mark || entry) > 0
                  ? amt * (mark || entry)
                  : 0;
            const marginOrSize =
              Number(p.marginUsdt || 0) > 0
                ? Number(p.marginUsdt)
                : notional > 0
                  ? Math.round(notional * 10) / 10
                  : 0;
            const pnl = Number(p.unRealizedProfit || 0);
            const lever = Number(p.leverage || 0);
            const rawSide = String(p.positionSide || '').toUpperCase() === 'SHORT' ? 'SHORT' : 'LONG';
            // 严格遵守真实价差百分比铁律（不乘杠杆倍数）
            const rawPricePct =
              !isMasked && entry > 0 && mark > 0
                ? rawSide === 'LONG'
                  ? ((mark - entry) / entry) * 100
                  : ((entry - mark) / entry) * 100
                : notional > 0
                  ? (pnl / notional) * 100
                  : 0;
            return {
              symbol: symStr,
              ...(typeof p.instId === 'string' && p.instId ? { instId: p.instId } : {}),
              side: rawSide,
              leverage: lever,
              entryPrice: entry > 0 ? entry : null,
              markPrice: mark > 0 ? mark : null,
              unrealizedPnl: pnl,
              roePercent: Number.isFinite(rawPricePct) ? rawPricePct : 0,
              marginOrSize,
              ...(amt > 0 ? { positionAmt: amt } : {}),
              ...(Number(p.contracts || 0) > 0 ? { contracts: Number(p.contracts) } : {}),
              ...(() => {
                const resolvedOpen = resolveLeadPositionOpenTime({
                  openTime: Number(p.openTime || 0) || null,
                  updateTime: Number(p.updateTime || 0) || null,
                  fallbackTime: Number(p.updateTime || data.timestamp || Date.now()) || null,
                  cacheKey: `DRAWER::${exchange}::${cleanTraderId || 'SUB_API'}::${symStr}::${rawSide}`,
                });
                return {
                  openTime: resolvedOpen.timestamp,
                  openTimeSource: resolvedOpen.source,
                  updateTime: Number(p.updateTime || 0) || null,
                };
              })(),
              ...(typeof p.source === 'string' && p.source ? { source: p.source } : {}),
              ...(isMasked ? { isPrivacyMasked: true } : {}),
              ...(typeof p.plaintextRestoredFrom === 'string' && p.plaintextRestoredFrom
                ? { plaintextRestoredFrom: p.plaintextRestoredFrom }
                : {}),
            };
          });

          const traceList: string[] = Array.isArray(data.okxProbeTrace)
            ? data.okxProbeTrace.map(String)
            : [];
          const respTimestamp = Number(data.timestamp || Date.now());
          const channelSrc = String(data.channelSource || 'REST');
          const parsedBalanceSummary =
            data.accountBalance && typeof data.accountBalance === 'object'
              ? {
                  totalBalance: Number(data.accountBalance.totalBalance || 0),
                  availableMargin: Number(data.accountBalance.availableMargin || 0),
                  usedMargin: Number(data.accountBalance.usedMargin || 0),
                  ...(Number.isFinite(Number(data.accountBalance.fundingBalance))
                    ? { fundingBalance: Number(data.accountBalance.fundingBalance) }
                    : {}),
                  ...(typeof (data.accountBalance.balanceError || data.balanceError) === 'string'
                    ? { balanceError: String(data.accountBalance.balanceError || data.balanceError) }
                    : {}),
                }
              : data.balanceError
                ? {
                    totalBalance: 0,
                    availableMargin: 0,
                    usedMargin: 0,
                    balanceError: String(data.balanceError),
                  }
                : null;

          let nextWarning: string | null =
            typeof data.warning === 'string' && data.warning.trim()
              ? data.warning.trim()
              : Array.isArray(data.warnings) && data.warnings.length > 0
                ? data.warnings.map(String).join('；')
                : typeof data.balanceError === 'string' && data.balanceError.trim()
                  ? data.balanceError.trim()
                  : null;

          let detectedCopyWalletInfo: { copyWalletUsdt: number; sapiNote?: string } | null = null;
          if (exchange === 'BINANCE') {
            const wallets: any[] = Array.isArray(data.walletBalances) ? data.walletBalances : [];
            const copyWallet = wallets.find((w) => /copy/i.test(String(w?.walletName || '')));
            const rawCopyBal =
              typeof data.copyWalletUsdt === 'number' && Number.isFinite(data.copyWalletUsdt)
                ? data.copyWalletUsdt
                : copyWallet
                  ? parseFloat(String(copyWallet.balance ?? ''))
                  : NaN;
            const sapiUserDiag = data.binanceCopyDiagnostics?.sapiUserStatus;
            const sapiShortNote =
              typeof sapiUserDiag?.errorCode === 'number'
                ? `userStatus ${sapiUserDiag.errorCode}（需TRADE权限，不返回跟随者子仓）`
                : typeof sapiUserDiag?.isLeadTrader === 'boolean'
                  ? `userStatus isLeadTrader=${sapiUserDiag.isLeadTrader}（不返回跟随者子仓）`
                  : undefined;

            if (traceList.length === 0) {
              traceList.push(`fapi/v2/positionRisk: ${mapped.length} 笔`);
              if (Number.isFinite(rawCopyBal)) {
                traceList.push(`Copy Trading 钱包: ${rawCopyBal.toFixed(2)} U`);
              }
              if (sapiShortNote) traceList.push(sapiShortNote);
            }

            if (mapped.length === 0) {
              const copyBalNote =
                Number.isFinite(rawCopyBal) && rawCopyBal > 0
                  ? `检测到币安跟单子钱包 (Copy Trading) 余额 ${rawCopyBal.toFixed(2)} USDT，`
                  : '';

              if (cleanTraderId) {
                const leadResp = await resilientFetch('/api/binance/lead-positions', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ portfolioId: cleanTraderId }),
                  timeoutMs: 12000,
                  retries: 1,
                  skipHealthProbeOnFail: true,
                }).catch(() => null);
                if (reqSeq !== probeRequestSeqRef.current) return;
                const leadJson = leadResp ? await leadResp.json().catch(() => null) : null;
                const leadList: any[] = Array.isArray(leadJson?.positions) ? leadJson.positions : [];
                if (leadResp?.ok && leadJson?.success && leadList.length > 0) {
                  mapped = leadList.map((p: any) => {
                    const entry = Number(p.entryPrice || 0);
                    const mark = Number(p.markPrice || entry || 0);
                    const amt = Number(p.positionAmt || 0);
                    const notional = amt > 0 && (mark || entry) > 0 ? amt * (mark || entry) : 0;
                    return {
                      symbol: String(p.symbol || ''),
                      side: String(p.positionSide || '').toUpperCase() === 'SHORT' ? 'SHORT' : 'LONG',
                      leverage: Number(p.leverage || 0),
                      entryPrice: entry > 0 ? entry : null,
                      markPrice: mark > 0 ? mark : null,
                      unrealizedPnl: Number(p.unRealizedProfit || 0),
                      roePercent: 0,
                      marginOrSize: notional > 0 ? Math.round(notional * 10) / 10 : 0,
                      ...(() => {
                        const sideVal: 'LONG' | 'SHORT' =
                          String(p.positionSide || '').toUpperCase() === 'SHORT' ? 'SHORT' : 'LONG';
                        const resolvedOpen = resolveLeadPositionOpenTime({
                          openTime: Number(p.openTime || 0) || null,
                          updateTime: Number(p.updateTime || 0) || null,
                          fallbackTime: Number(p.updateTime || respTimestamp || Date.now()) || null,
                          cacheKey: `DRAWER_LEAD::${exchange}::${cleanTraderId}::${String(p.symbol || '')}::${sideVal}`,
                        });
                        return {
                          openTime: resolvedOpen.timestamp,
                          openTimeSource: resolvedOpen.source,
                          updateTime: Number(p.updateTime || 0) || null,
                        };
                      })(),
                    };
                  });
                  nextWarning = `${copyBalNote}小号普通合约无持仓，已通过带单通道直读展示 ${mapped.length} 个活跃持仓`;
                } else {
                  if (Number.isFinite(rawCopyBal) && rawCopyBal > 0) {
                    detectedCopyWalletInfo = {
                      copyWalletUsdt: rawCopyBal,
                      sapiNote: sapiShortNote || sapiUserDiag?.note,
                    };
                  }
                  const detailHidden = leadJson?.positionShow === false;
                  nextWarning = detailHidden
                    ? `${copyBalNote}无法读取持仓信息：带单员未公开持仓且受只读 API 限制（本程序不能读取私域带单员任何持仓数据信号）。`
                    : `${copyBalNote}无法读取持仓信息：fapi 无仓位${
                        leadJson?.error ? `（${leadJson.error}）` : '且公开通道未返回仓位'
                      }；本程序不能读取私域带单员任何持仓数据信号。`;
                }
              } else if (Number.isFinite(rawCopyBal) && rawCopyBal > 0) {
                detectedCopyWalletInfo = {
                  copyWalletUsdt: rawCopyBal,
                  sapiNote: sapiShortNote || sapiUserDiag?.note,
                };
                nextWarning = `${copyBalNote}无法读取持仓信息：普通合约 (fapi) 持仓为 0，且币安官方 API 不返回跟随者跟单子钱包持仓。`;
              }
            }
          }

          if (mapped.length > 0) {
            sessionLastPositionsMap.set(traderCacheKey, {
              positions: mapped,
              fetchedAt: respTimestamp,
              warning: nextWarning || undefined,
              okxProbeTrace: traceList,
              channelSource: channelSrc,
              balanceSummary: parsedBalanceSummary,
            });
          } else {
            sessionLastPositionsMap.delete(traderCacheKey);
          }

          if (forceRefresh) setManualOverrideSynced(true);
          setLastPositions(mapped);
          setPosStatus('ok');
          setPositions(mapped);
          setWarning(nextWarning);
          setBinanceCopyWalletInfo(mapped.length === 0 ? detectedCopyWalletInfo : null);
          setProbeTrace(traceList);
          setProbeChannelSource(channelSrc);
          setProbeBalanceSummary(parsedBalanceSummary);
          setLastProbeAt(respTimestamp);
          setFromCache(false);
          setHasLoaded(true);

          onOkxProbeSuccessRef.current?.({
            accountBalance: data.accountBalance
              ? {
                  totalBalance: Number(data.accountBalance.totalBalance || 0),
                  availableMargin: Number(data.accountBalance.availableMargin || 0),
                  usedMargin: Number(data.accountBalance.usedMargin || 0),
                  ...(Number.isFinite(Number(data.accountBalance.fundingBalance))
                    ? { fundingBalance: Number(data.accountBalance.fundingBalance) }
                    : {}),
                  ...(typeof (data.accountBalance.balanceError || data.balanceError) === 'string'
                    ? { balanceError: String(data.accountBalance.balanceError || data.balanceError) }
                    : {}),
                  ...(Number.isFinite(Number(data.accountBalance.balanceUpdatedAt))
                    ? { balanceUpdatedAt: Number(data.accountBalance.balanceUpdatedAt) }
                    : {}),
                }
              : null,
            detectedPositions: rawRows
              .filter((item: any) => item && Math.abs(Number(item.positionAmt || 0)) > 0)
              .map((item: any) => ({
                symbol: String(item.symbol || '').toUpperCase(),
                ...(typeof item.instId === 'string' && item.instId ? { instId: item.instId } : {}),
                positionSide: item.positionSide === 'SHORT' ? 'SHORT' : 'LONG',
                positionAmt: Math.abs(Number(item.positionAmt || 0)),
                ...(Number(item.contracts || 0) > 0 ? { contracts: Number(item.contracts) } : {}),
                entryPrice: Number(item.entryPrice || 0),
                markPrice: Number(item.markPrice || item.entryPrice || 0),
                unRealizedProfit: Number(item.unRealizedProfit || 0),
                ...(Number(item.leverage || 0) > 0 ? { leverage: Number(item.leverage) } : {}),
                ...(item.marginMode === 'ISOLATED' || item.marginMode === 'CROSS'
                  ? { marginMode: item.marginMode }
                  : {}),
                ...(Number(item.marginUsdt || 0) > 0 ? { marginUsdt: Number(item.marginUsdt) } : {}),
                ...(Number(item.notionalUsdt || 0) > 0 ? { notionalUsdt: Number(item.notionalUsdt) } : {}),
                ...(Number(item.liquidationPrice || 0) > 0
                  ? { liquidationPrice: Number(item.liquidationPrice) }
                  : {}),
                ...(Number(item.openTime || 0) > 0 ? { openTime: Number(item.openTime) } : {}),
                updateTime: Number(item.updateTime || respTimestamp),
                source: typeof item.source === 'string' ? item.source : undefined,
                ...(item.isPrivacyMasked ? { isPrivacyMasked: true } : {}),
                ...(typeof item.plaintextRestoredFrom === 'string' && item.plaintextRestoredFrom
                  ? { plaintextRestoredFrom: item.plaintextRestoredFrom }
                  : {}),
              })),
            okxProbeTrace: traceList,
            warning: nextWarning || undefined,
            balanceError: typeof data.balanceError === 'string' ? data.balanceError : undefined,
            timestamp: respTimestamp,
            channelSource: channelSrc,
          });
          return;
        }
        const exPath = exchange === 'BINANCE' ? 'binance' : 'okx';
        const qs = forceRefresh ? '?forceRefresh=true' : '';
        const resp = await resilientFetch(
          `/api/scout/traders/${exPath}/${encodeURIComponent(cleanTraderId)}/positions${qs}`,
          { timeoutMs: 15000, retries: 2 }
        );
        if (reqSeq !== probeRequestSeqRef.current) return;
        const data = await resp.json().catch(() => null);
        if (!resp.ok || !data) {
          const fallbackMsg =
            data?.errorMessage || data?.error || `接口请求失败 (HTTP ${resp.status})`;
          const isRateLimit =
            resp.status === 429 ||
            Boolean(data?.rateLimited) ||
            /90801003|429|频率限制|冷却/i.test(String(fallbackMsg));
          if (isRateLimit) {
            const cdMs = Number(data?.cooldownRemainingMs) > 0 ? Number(data.cooldownRemainingMs) : 30_000;
            setRateLimitCooldownUntil(Date.now() + cdMs);
          }
          setIsRateLimitedError(isRateLimit);
          const existingSnap =
            lastPositionsRef.current ??
            sessionLastPositionsMap.get(traderCacheKey)?.positions ??
            null;
          if (isRateLimit && existingSnap !== null) {
            setPositions(existingSnap);
            setLastPositions(existingSnap);
            setPosStatus('ok');
            setErrorMsg(null);
            setFromCache(true);
            setHasLoaded(true);
            return;
          }
          setPosStatus('error');
          setPositions([]);
          setErrorMsg(fallbackMsg);
          setHasLoaded(true);
          onPositionsStatusChangeRef.current?.('error', {
            rateLimited: isRateLimit,
            message: fallbackMsg,
          });
          return;
        }

        const resolvedStatus: 'ok' | 'hidden' | 'error' =
          data.status === 'ok' || data.status === 'hidden' || data.status === 'error'
            ? data.status
            : data.success
              ? 'ok'
              : /未公开|私域|PRIVATE|positionShow=false|隐藏持仓|权限受限|forbidden|unauthorized|51008/i.test(
                    String(data.errorMessage || data.error || '')
                  )
                ? 'hidden'
                : 'error';

        if (resolvedStatus === 'hidden') {
          const hiddenMsg = data.errorMessage || data.error || '带单员已隐藏持仓/权限受限';
          setRateLimitCooldownUntil(null);
          setIsRateLimitedError(false);
          setPosStatus('hidden');
          setPositions([]);
          setWarning(null);
          setErrorMsg(hiddenMsg);
          setHasLoaded(true);
          onPositionsStatusChangeRef.current?.('hidden', {
            message: hiddenMsg,
          });
          return;
        }

        if (resolvedStatus === 'error' || !data.success) {
          const rawErrMsg = data.errorMessage || data.error || '接口请求失败，实时持仓拉取失败';
          const isRateLimit =
            Boolean(data.rateLimited) ||
            /90801003|429|频率限制|冷却/i.test(String(rawErrMsg));
          const backendLastPositions: StandardizedLeadPosition[] | null = Array.isArray(
            data.lastPositions
          )
            ? data.lastPositions
            : null;
          const existingSnap =
            lastPositionsRef.current ??
            sessionLastPositionsMap.get(traderCacheKey)?.positions ??
            backendLastPositions;

          if (isRateLimit) {
            const cdMs =
              Number(data.cooldownRemainingMs) > 0 ? Number(data.cooldownRemainingMs) : 30_000;
            setRateLimitCooldownUntil(Date.now() + cdMs);
          }
          setIsRateLimitedError(isRateLimit);

          if (isRateLimit && existingSnap !== null) {
            sessionLastPositionsMap.set(traderCacheKey, {
              positions: existingSnap,
              fetchedAt: Number(data.lastPositionsFetchedAt) || Date.now(),
            });
            setPositions(existingSnap);
            setLastPositions(existingSnap);
            setPosStatus('ok');
            setErrorMsg(null);
            setFromCache(true);
            setHasLoaded(true);
            return;
          }

          setPosStatus('error');
          setPositions([]);
          setWarning(null);
          setErrorMsg(rawErrMsg);
          setHasLoaded(true);
          onPositionsStatusChangeRef.current?.('error', {
            rateLimited: isRateLimit,
            message: rawErrMsg,
          });
          return;
        }

        const fetchedAtTs = Number(data.fetchedAt || Date.now());
        const nextPositions: StandardizedLeadPosition[] = Array.isArray(data.positions)
          ? data.positions.map((p: any) => {
              const symStr = String(p?.symbol || '');
              const sideVal: 'LONG' | 'SHORT' =
                String(p?.side || p?.positionSide || '').toUpperCase() === 'SHORT' ? 'SHORT' : 'LONG';
              const resolvedOpen = resolveLeadPositionOpenTime({
                openTime: Number(p?.openTime || 0) || null,
                updateTime: Number(p?.updateTime || 0) || null,
                fallbackTime: Number(p?.updateTime || fetchedAtTs) || null,
                cacheKey: `DRAWER_PUB::${exchange}::${cleanTraderId}::${symStr}::${sideVal}`,
              });
              return {
                ...p,
                openTime: resolvedOpen.timestamp,
                openTimeSource: resolvedOpen.source,
                updateTime: Number(p?.updateTime || 0) || null,
              };
            })
          : [];
        if (nextPositions.length > 0) {
          sessionLastPositionsMap.set(traderCacheKey, {
            positions: nextPositions,
            fetchedAt: Number(data.fetchedAt) || Date.now(),
            warning: data.warning || undefined,
          });
        } else {
          sessionLastPositionsMap.delete(traderCacheKey);
        }
        if (forceRefresh) setManualOverrideSynced(true);
        setRateLimitCooldownUntil(null);
        setCooldownSecondsLeft(0);
        setIsRateLimitedError(false);
        setLastPositions(nextPositions);
        setPosStatus('ok');
        setPositions(nextPositions);
        setWarning(data.warning || null);
        setFromCache(Boolean(data.fromCache));
        setHasLoaded(true);
        const partialMaskedNow =
          nextPositions.some((pos) => {
            const sym = String(pos.symbol || '').trim();
            return (
              Boolean(pos.isPrivacyMasked) ||
              !sym ||
              sym.startsWith('PRIVACY_') ||
              sym === '隐私合约' ||
              sym.includes('***') ||
              (pos.entryPrice === null &&
                pos.markPrice === null &&
                (pos.leverage > 0 || pos.marginOrSize > 0))
            );
          }) || /部分隐私|隐私隐藏|仅展示方向/i.test(String(data.warning || ''));
        const maxLevNow = nextPositions.reduce(
          (mx, pos) => (pos.leverage > mx ? pos.leverage : mx),
          0
        );
        onPositionsStatusChangeRef.current?.('ok', {
          isEmpty: nextPositions.length === 0,
          isPartialMasked: partialMaskedNow,
          ...(maxLevNow > 0 ? { observedMaxLeverage: maxLevNow } : {}),
        });
      } catch (err: any) {
        if (reqSeq !== probeRequestSeqRef.current) return;
        const friendlyErr = formatFetchErrorMessage(err, '接口请求失败，请稍后重试');
        const errText = friendlyErr.startsWith('接口请求失败')
          ? friendlyErr
          : `接口请求失败：${friendlyErr}`;
        const isRateLimit = /90801003|429|频率限制|冷却/i.test(errText);
        if (isRateLimit) {
          setRateLimitCooldownUntil(Date.now() + 30_000);
        }
        setIsRateLimitedError(isRateLimit);
        const cachedEntry = sessionLastPositionsMap.get(traderCacheKey);
        const existingSnap = lastPositionsRef.current ?? cachedEntry?.positions ?? null;
        if (isRateLimit && existingSnap !== null) {
          setPositions(existingSnap);
          setLastPositions(existingSnap);
          setPosStatus('ok');
          setErrorMsg(null);
          setFromCache(true);
          setHasLoaded(true);
          return;
        }
        if (forceRefresh) setManualOverrideSynced(true);
        setPosStatus('error');
        setPositions([]);
        setErrorMsg(errText);
        setHasLoaded(true);
        onPositionsStatusChangeRef.current?.('error', {
          rateLimited: isRateLimit,
          message: errText,
        });
      } finally {
        if (reqSeq === probeRequestSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [
      exchange,
      cleanTraderId,
      traderCacheKey,
      preferPublicLeadDirect,
      canReadPositions,
      isHiddenMode,
      hiddenApiCredentials?.apiKey,
      hiddenApiCredentials?.apiSecret,
      hiddenApiCredentials?.passphrase,
    ]
  );

  // 冷却倒计时实时更新 + 冷却结束后自动刷新一次
  useEffect(() => {
    if (!rateLimitCooldownUntil) {
      setCooldownSecondsLeft(0);
      return;
    }
    const updateTick = () => {
      const remainMs = rateLimitCooldownUntil - Date.now();
      if (remainMs <= 0) {
        setCooldownSecondsLeft(0);
        const expiredTarget = rateLimitCooldownUntil;
        setRateLimitCooldownUntil(null);
        if (
          expanded &&
          isPositionPublic &&
          cleanTraderId &&
          !syncedSnapshot?.isRunning &&
          autoCooldownRefreshRef.current !== expiredTarget
        ) {
          autoCooldownRefreshRef.current = expiredTarget;
          void fetchPositions(false);
        }
        return false;
      }
      setCooldownSecondsLeft(Math.max(1, Math.ceil(remainMs / 1000)));
      return true;
    };
    if (!updateTick()) return;
    const timer = setInterval(() => {
      if (!updateTick()) {
        clearInterval(timer);
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [
    rateLimitCooldownUntil,
    expanded,
    isPositionPublic,
    cleanTraderId,
    syncedSnapshot?.isRunning,
    fetchPositions,
  ]);

  const safeSyncedRawPositions = Array.isArray(syncedSnapshot?.positions)
    ? syncedSnapshot.positions
    : [];

  const hasSyncedActive = Boolean(
    canReadPositions &&
      syncedSnapshot &&
      (syncedSnapshot.isRunning ||
        syncedSnapshot.isRateLimitedCooldown ||
        (isHiddenMode &&
          (safeSyncedRawPositions.length > 0 ||
            syncedSnapshot.lastError ||
            syncedSnapshot.channelErrorDetail)))
  );

  const usingSyncedSnapshot = Boolean(hasSyncedActive && !manualOverrideSynced);

  const syncedPositions: StandardizedLeadPosition[] = useMemo(() => {
    if (!hasSyncedActive || !syncedSnapshot || safeSyncedRawPositions.length === 0) {
      return EMPTY_SYNCED_POSITIONS;
    }
    return safeSyncedRawPositions.map((p) => {
      const symStr = String(p.symbol || '');
      const isMasked = Boolean(p.isPrivacyMasked || symStr.startsWith('PRIVACY_'));
      const refPrice = p.markPrice > 0 ? p.markPrice : p.entryPrice;
      const notional =
        Number(p.notionalUsdt || 0) > 0
          ? Number(p.notionalUsdt)
          : !isMasked && p.positionAmt > 0 && refPrice > 0
            ? p.positionAmt * refPrice
            : 0;
      const marginOrSize =
        Number(p.marginUsdt || 0) > 0
          ? Number(p.marginUsdt)
          : notional > 0
            ? Math.round(notional * 10) / 10
            : 0;
      const pnl = Number(p.unRealizedProfit || 0);
      const rawPricePct =
        !isMasked && p.entryPrice > 0 && refPrice > 0
          ? p.positionSide === 'LONG'
            ? ((refPrice - p.entryPrice) / p.entryPrice) * 100
            : ((p.entryPrice - refPrice) / p.entryPrice) * 100
          : notional > 0
            ? (pnl / notional) * 100
            : 0;
      return {
        symbol: symStr,
        ...(typeof p.instId === 'string' && p.instId ? { instId: p.instId } : {}),
        side: p.positionSide,
        leverage: Number(p.leverage || 0),
        entryPrice: p.entryPrice > 0 ? p.entryPrice : null,
        markPrice: p.markPrice > 0 ? p.markPrice : null,
        unrealizedPnl: pnl,
        roePercent: Number.isFinite(rawPricePct) ? rawPricePct : 0,
        marginOrSize,
        ...(p.positionAmt > 0 ? { positionAmt: p.positionAmt } : {}),
        ...(Number(p.contracts || 0) > 0 ? { contracts: Number(p.contracts) } : {}),
        ...(() => {
          const resolvedOpen = resolveLeadPositionOpenTime({
            openTime: Number(p.openTime || 0) || null,
            updateTime: Number(p.updateTime || 0) || null,
            fallbackTime: Number(p.updateTime || syncedSnapshot.lastSuccessAt || Date.now()) || null,
            cacheKey: `DRAWER_SYNC::${exchange}::${cleanTraderId || 'SUB_API'}::${symStr}::${p.positionSide}`,
          });
          return {
            openTime: resolvedOpen.timestamp,
            openTimeSource: resolvedOpen.source,
            updateTime: Number(p.updateTime || 0) || null,
          };
        })(),
        ...(typeof p.source === 'string' && p.source ? { source: p.source } : {}),
        ...(isMasked ? { isPrivacyMasked: true } : {}),
        ...(typeof p.plaintextRestoredFrom === 'string' && p.plaintextRestoredFrom
          ? { plaintextRestoredFrom: p.plaintextRestoredFrom }
          : {}),
      };
    });
  }, [hasSyncedActive, syncedSnapshot]);

  // 监听任务快照变化时同步更新/清理会话缓存：一旦后台确认已平仓归零，立即清除旧缓存杜绝“缓存复用”复活残留仓位
  useEffect(() => {
    if (!hasSyncedActive || !syncedSnapshot) return;
    if (!cleanTraderId && !isHiddenMode) return;
    const syncedAt = syncedSnapshot.lastProbeAt || syncedSnapshot.lastSuccessAt || 0;
    if (manualOverrideSynced && syncedAt > manualOverrideAtRef.current + 500) {
      setManualOverrideSynced(false);
    }
    if (syncedPositions.length > 0) {
      sessionLastPositionsMap.set(traderCacheKey, {
        positions: syncedPositions,
        fetchedAt: syncedSnapshot.lastSuccessAt || Date.now(),
        okxProbeTrace: syncedSnapshot.okxProbeTrace,
        channelSource: syncedSnapshot.channelLabel,
        balanceSummary: syncedSnapshot.balanceSummary ?? null,
      });
      setLastPositions((prev) => (prev === syncedPositions ? prev : syncedPositions));
      setFromCache((prev) => (prev ? false : prev));
    } else if (!syncedSnapshot.isRateLimitedCooldown && !syncedSnapshot.lastError) {
      sessionLastPositionsMap.delete(traderCacheKey);
      setPositions((prev) => (Array.isArray(prev) && prev.length === 0 ? prev : []));
      setLastPositions((prev) => (Array.isArray(prev) && prev.length === 0 ? prev : []));
      setFromCache((prev) => (prev ? false : prev));
    }
  }, [hasSyncedActive, cleanTraderId, isHiddenMode, traderCacheKey, syncedSnapshot, syncedPositions, manualOverrideSynced]);

  // 已绑定公开持仓或小号只读 API 卡片：自动加载一次（若后台运行中且持仓非空则复用；若 HIDDEN_API 后台快照为空则仍允许实测一次）
  useEffect(() => {
    if (!autoLoad || !expanded || !canReadPositions) {
      return;
    }
    if (!isHiddenMode && cleanTraderId.length < 6) {
      return;
    }
    if (hasSyncedActive && !(isHiddenMode && syncedPositions.length === 0)) {
      return;
    }
    const targetKey = `${sessionKey}:${exchange}:${connectionMode}:${cleanTraderId}`;
    if (autoLoadedKeyRef.current === targetKey || hasLoaded) {
      return;
    }
    const timer = setTimeout(() => {
      autoLoadedKeyRef.current = targetKey;
      void fetchPositions(isHiddenMode);
    }, 120);
    return () => clearTimeout(timer);
  }, [
    autoLoad,
    expanded,
    canReadPositions,
    isHiddenMode,
    connectionMode,
    cleanTraderId,
    exchange,
    sessionKey,
    hasSyncedActive,
    syncedPositions.length,
    hasLoaded,
    fetchPositions,
  ]);

  const syncedCooldownSec =
    syncedSnapshot?.isRateLimitedCooldown && Number(syncedSnapshot.cooldownRemainingMs) > 0
      ? Math.max(1, Math.ceil(Number(syncedSnapshot.cooldownRemainingMs) / 1000))
      : syncedSnapshot?.isRateLimitedCooldown
        ? 30
        : 0;

  const isCooldownWithSnapshot = Boolean(
    (rateLimitCooldownUntil !== null && lastPositions !== null) ||
      (usingSyncedSnapshot && syncedSnapshot?.isRateLimitedCooldown)
  );
  const activeCooldownSec =
    rateLimitCooldownUntil !== null ? cooldownSecondsLeft : syncedCooldownSec;

  const displayPositions = usingSyncedSnapshot ? syncedPositions : positions;
  const displayPosStatus: 'ok' | 'hidden' | 'error' | null = usingSyncedSnapshot
    ? syncedSnapshot?.lastError && syncedPositions.length === 0 && !syncedSnapshot?.isRateLimitedCooldown
      ? 'error'
      : 'ok'
    : posStatus;
  const displayErrorMsg = usingSyncedSnapshot
    ? syncedSnapshot?.lastError || null
    : errorMsg;
  const displayNoticeMsg = usingSyncedSnapshot
    ? syncedSnapshot?.channelErrorDetail || null
    : warning;
  const displayHasLoaded = usingSyncedSnapshot ? true : hasLoaded;
  const safeProbeTrace = Array.isArray(probeTrace) ? probeTrace : [];
  const safeSyncedProbeTrace = Array.isArray(syncedSnapshot?.okxProbeTrace)
    ? syncedSnapshot.okxProbeTrace
    : [];
  const effectiveTrace = usingSyncedSnapshot
    ? safeSyncedProbeTrace
    : safeProbeTrace.length > 0
      ? safeProbeTrace
      : safeSyncedProbeTrace;
  const effectiveProbeAt = usingSyncedSnapshot
    ? syncedSnapshot?.lastProbeAt || syncedSnapshot?.lastSuccessAt || null
    : lastProbeAt ?? syncedSnapshot?.lastProbeAt ?? syncedSnapshot?.lastSuccessAt ?? null;
  const effectiveChannelText = usingSyncedSnapshot
    ? syncedSnapshot?.channelLabel || (syncedSnapshot?.isRunning ? 'WS + REST 对账同步' : '后台同步快照')
    : syncedSnapshot?.isRunning
      ? `WS + ${probeChannelSource || 'REST'} 实测探测`
      : `${probeChannelSource || 'REST'} 直读探测`;
  const effectiveBalanceSummary = usingSyncedSnapshot
    ? syncedSnapshot?.balanceSummary ?? null
    : probeBalanceSummary ?? syncedSnapshot?.balanceSummary ?? null;

  const effectiveCopyWalletUsdtForExpand =
    displayPositions.length === 0 && exchange === 'BINANCE'
      ? usingSyncedSnapshot
        ? syncedSnapshot?.binanceCopyWalletUsdt ?? binanceCopyWalletInfo?.copyWalletUsdt ?? null
        : binanceCopyWalletInfo?.copyWalletUsdt ?? null
      : null;

  const hasDetectedFollowData = Boolean(
    displayPositions.length > 0 ||
      (typeof effectiveCopyWalletUsdtForExpand === 'number' && effectiveCopyWalletUsdtForExpand > 0) ||
      (effectiveBalanceSummary &&
        ((effectiveBalanceSummary.totalBalance || 0) > 0 ||
          (effectiveBalanceSummary.availableMargin || 0) > 0 ||
          (effectiveBalanceSummary.fundingBalance || 0) > 0))
  );

  useEffect(() => {
    if (!expandWhenHasData || !canReadPositions) return;
    if (!hasDetectedFollowData) return;
    if (expanded || manualToggleRef.current) return;
    if (sessionCollapsedDrawerMap.get(sessionKey) === true) return;
    setExpanded(true);
  }, [expandWhenHasData, canReadPositions, hasDetectedFollowData, expanded, sessionKey]);

  const handleToggle = () => {
    if (!canReadPositions) return;
    if (!isHiddenMode && !cleanTraderId) return;
    const next = !expanded;
    manualToggleRef.current = true;
    setExpanded(next);
    if (defaultExpanded || expandWhenHasData) {
      sessionCollapsedDrawerMap.set(sessionKey, !next);
    }
    onExpandedChange?.(next);
    if (next) {
      if (isHiddenMode) {
        if (!loading && (!hasLoaded || safeSyncedRawPositions.length === 0 || Boolean(errorMsg))) {
          void fetchPositions(true);
        }
      } else if (!hasLoaded && !hasSyncedActive) {
        void fetchPositions(false);
      }
    }
  };

  if (!cleanTraderId && !isHiddenMode && isPositionPublic) {
    return null;
  }

  if (!canReadPositions) {
    const unreadableText = isPrivate
      ? '无法读取持仓信息：本程序不能读取私域带单员任何持仓数据信号'
      : '无法读取持仓信息：带单员已隐藏持仓/权限受限，需通过小号只读 API 监听';
    if (defaultExpanded) {
      return (
        <div className="rounded-xl bg-rose-950/30 border border-rose-500/40 px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="flex items-center gap-2 text-rose-200">
            <span className="px-1.5 py-0.5 rounded bg-rose-500/20 border border-rose-500/45 text-[10px] font-bold text-rose-200 shrink-0">
              无法读取持仓信息
            </span>
            <span>🔒 {unreadableText}</span>
          </div>
        </div>
      );
    }

    return (
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <button
          type="button"
          disabled
          title={unreadableText}
          className="px-2.5 py-1 rounded-lg bg-rose-950/40 border border-rose-500/40 text-[11px] font-bold text-rose-200 cursor-not-allowed opacity-90 inline-flex items-center gap-1"
        >
          🔒 无法读取持仓信息
        </button>
        <span className="text-[11px] text-slate-400">
          {isPrivate ? '本程序不能读取私域带单员任何持仓数据信号' : '需通过小号只读 API 监听'}
        </span>
      </div>
    );
  }

  const collapsedLabel =
    defaultExpanded || expandWhenHasData ? '📊 展开持仓 ▾' : '📊 查看当前持仓 ▾';
  const exchangeLabel = exchange === 'OKX' ? '欧易 OKX' : '币安 Binance';
  const combinedPrivacyText = `${String(displayNoticeMsg || '')} ${String(displayErrorMsg || '')}`.trim();

  // 双平台统一识别：完全隐藏持仓 / 权限受限（仅在状态为 hidden，或无可用持仓且返回明确隐私/权限限制信号时触发；正常空仓与网络限流不误标）
  const isFullPrivacyHidden = Boolean(
    displayHasLoaded &&
      (displayPosStatus === 'hidden' ||
        (displayPositions.length === 0 &&
          /关闭公开持仓|positionShow\s*=\s*false|已隐藏持仓|未公开实时持仓|未公开持仓|私域带单|\bPRIVATE\b|仅跟单者|仅限受邀|仅限跟随|权限受限|not public|51008/i.test(
            combinedPrivacyText
          )))
  );

  // 双平台统一识别：部分隐藏持仓（返回了方向/杠杆/保证金浮盈等部分信息，但币种或开仓/标记均价等核心字段被隐藏）
  const hasMaskedPositionField = displayPositions.some((pos) => {
    const sym = String(pos.symbol || '').trim();
    return (
      Boolean(pos.isPrivacyMasked) ||
      !sym ||
      sym.startsWith('PRIVACY_') ||
      sym === '隐私合约' ||
      sym.includes('***') ||
      (pos.entryPrice === null &&
        pos.markPrice === null &&
        (pos.leverage > 0 || pos.marginOrSize > 0))
    );
  });
  const hasPartialPrivacyHidden = Boolean(
    displayHasLoaded &&
      !isFullPrivacyHidden &&
      displayPosStatus === 'ok' &&
      (hasMaskedPositionField ||
        /部分隐私|隐私隐藏|仅展示方向|隐藏.*字段|币种.*隐藏/i.test(
          String(displayNoticeMsg || '')
        ))
  );

  const syncedCopyWalletUsdt =
    usingSyncedSnapshot &&
    exchange === 'BINANCE' &&
    typeof syncedSnapshot?.binanceCopyWalletUsdt === 'number' &&
    syncedSnapshot.binanceCopyWalletUsdt > 0
      ? syncedSnapshot.binanceCopyWalletUsdt
      : null;
  const effectiveCopyWalletInfo: { copyWalletUsdt: number; sapiNote?: string } | null =
    displayPositions.length === 0 && exchange === 'BINANCE'
      ? usingSyncedSnapshot
        ? syncedCopyWalletUsdt !== null
          ? {
              copyWalletUsdt: syncedCopyWalletUsdt,
              sapiNote: syncedSnapshot?.binanceSapiStatusNote,
            }
          : binanceCopyWalletInfo
        : binanceCopyWalletInfo
      : null;

  const isSyncedUnreadable = Boolean(
    usingSyncedSnapshot &&
      displayPositions.length === 0 &&
      (syncedSnapshot?.positionReadable === false || syncedSnapshot?.signalSourceTier === 'UNREADABLE')
  );
  const isSyncedTier1PublicDirect = Boolean(
    usingSyncedSnapshot && syncedSnapshot?.signalSourceTier === 'PUBLIC_LEAD_DIRECT'
  );

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={handleToggle}
          className={`inline-flex items-center gap-1.5 rounded-lg border font-bold transition-colors cursor-pointer shrink-0 ${
            buttonSize === 'sm' ? 'px-3 py-1.5 text-xs' : 'px-2.5 py-1 text-[11px]'
          } ${
            expanded
              ? 'bg-cyan-500/15 border-cyan-500/45 text-cyan-200'
              : 'bg-slate-900 border-slate-700/80 text-slate-300 hover:border-cyan-500/40 hover:text-cyan-200'
          }`}
        >
          <span>{expanded ? '📊 收起持仓 ▴' : collapsedLabel}</span>
          {displayHasLoaded && displayPosStatus === 'ok' && !displayErrorMsg && (
            <span
              className={`px-1.5 py-0.2 rounded text-[10px] font-mono ${
                isSyncedUnreadable
                  ? 'bg-rose-950/75 text-rose-200 border border-rose-500/45'
                  : displayPositions.length === 0
                    ? effectiveCopyWalletInfo
                      ? 'bg-amber-950/70 text-amber-200 border border-amber-500/40'
                      : 'bg-emerald-950/60 text-emerald-300 border border-emerald-500/30'
                    : 'bg-slate-800 text-cyan-300'
              }`}
            >
              {isSyncedUnreadable
                ? '无法读取持仓信息'
                : displayPositions.length === 0
                  ? isSyncedTier1PublicDirect
                    ? '空仓·公域直读'
                    : effectiveCopyWalletInfo
                      ? `无法读取持仓信息 · 跟单钱包 ${effectiveCopyWalletInfo.copyWalletUsdt.toFixed(2)}U`
                      : isHiddenMode
                        ? 'fapi空仓·已探测'
                        : '空仓·已公开'
                  : displayPositions.length}
            </span>
          )}
          {isCooldownWithSnapshot && (
            <span className="px-1.5 py-0.2 rounded bg-amber-950/70 text-[10px] font-semibold text-amber-300">
              限流冷却中
            </span>
          )}
          {displayHasLoaded && displayPosStatus === 'hidden' && (
            <span className="px-1.5 py-0.2 rounded bg-rose-950/75 text-[10px] font-semibold text-rose-200 border border-rose-500/45">
              无法读取持仓信息
            </span>
          )}
          {displayHasLoaded && displayPosStatus === 'error' && !isCooldownWithSnapshot && (
            <span className="px-1.5 py-0.2 rounded bg-rose-950/70 text-[10px] font-semibold text-rose-300 border border-rose-500/35">
              {isRateLimitedError || /90801003|429|限流|冷却/i.test(String(displayErrorMsg || ''))
                ? '限流·可重试'
                : '无法读取持仓信息'}
            </span>
          )}
        </button>

        {isFullPrivacyHidden && (
          <span
            title={`${exchangeLabel}：${displayErrorMsg || displayNoticeMsg || '无法读取持仓信息'}`}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-rose-950/60 border border-rose-500/45 text-[10px] font-bold text-rose-200 whitespace-nowrap shrink-0"
          >
            🔒 无法读取持仓信息
          </span>
        )}
        {!isFullPrivacyHidden && hasPartialPrivacyHidden && (
          <span
            title={`${exchangeLabel}：${displayNoticeMsg || '该带单员开启了部分隐私隐藏，币种或开仓均价等字段被隐藏'}`}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-950/45 border border-amber-500/35 text-[10px] font-bold text-amber-200 whitespace-nowrap shrink-0"
          >
            🔒 部分隐藏持仓
          </span>
        )}
      </div>

      {expanded && (
        <div className="rounded-xl bg-slate-900/95 border border-slate-800 p-2.5 space-y-2 animate-in fade-in duration-150">
          <div className="flex items-center justify-between gap-2 border-b border-slate-800/80 pb-1.5">
            <div className="flex items-center gap-2 flex-wrap text-[11px] text-slate-400">
              <span className="font-bold text-slate-200">
                {isSyncedTier1PublicDirect
                  ? '一级路由·公域带单直读持仓'
                  : isHiddenMode
                    ? '二级路由·跟单号只读探测持仓'
                    : '实时公开持仓'} ({exchange === 'OKX' ? '欧易' : '币安'})
              </span>
              {usingSyncedSnapshot ? (
                <span
                  className={`text-[10px] px-1.5 py-0.5 rounded border ${
                    isSyncedUnreadable
                      ? 'bg-rose-500/15 border-rose-500/45 text-rose-200'
                      : effectiveCopyWalletInfo
                        ? 'bg-amber-500/15 border-amber-500/35 text-amber-200'
                        : 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300'
                  }`}
                >
                  {syncedSnapshot?.isRateLimitedCooldown ? '上次监听快照' : '监听实况同步'} ·{' '}
                  {displayPositions.length > 0
                    ? `${displayPositions.length} 个活跃仓位`
                    : isSyncedUnreadable
                      ? '无法读取持仓信息'
                      : isSyncedTier1PublicDirect
                        ? '公域直读当前空仓'
                        : effectiveCopyWalletInfo
                          ? `无法读取持仓信息 · 跟单钱包 ${effectiveCopyWalletInfo.copyWalletUsdt.toFixed(2)}U`
                          : isHiddenMode
                            ? '普通合约无持仓'
                            : '空仓'}
                </span>
              ) : (
                displayHasLoaded &&
                displayPosStatus === 'ok' &&
                !displayErrorMsg && (
                  <span
                    className={`text-[10px] px-1.5 py-0.5 rounded ${
                      effectiveCopyWalletInfo
                        ? 'bg-amber-500/15 border border-amber-500/35 text-amber-200'
                        : 'bg-slate-800 text-slate-300'
                    }`}
                  >
                    {displayPositions.length > 0
                      ? `${displayPositions.length} 个活跃仓位`
                      : effectiveCopyWalletInfo
                        ? `无法读取持仓信息 · 跟单钱包 ${effectiveCopyWalletInfo.copyWalletUsdt.toFixed(2)}U`
                        : isHiddenMode
                          ? '普通合约无持仓'
                          : '空仓'}
                    {fromCache || isCooldownWithSnapshot ? ' · 缓存复用' : ''}
                  </span>
                )
              )}
            </div>

            <button
              type="button"
              onClick={() => void fetchPositions(true)}
              disabled={loading}
              title="立即刷新实时持仓"
              className="p-1 rounded-md bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white border border-slate-700/80 disabled:opacity-50 inline-flex items-center gap-1 text-[10px] font-semibold cursor-pointer"
            >
              <RefreshCw size={11} className={loading ? 'animate-spin' : ''} />
              刷新
            </button>
          </div>

          {isHiddenMode && (
            <div className="rounded-lg bg-slate-950/75 border border-slate-800/80 px-2.5 py-1.5 space-y-1 text-[10.5px]">
              <div className="flex flex-wrap items-center justify-between gap-2 text-slate-300">
                <span className="inline-flex items-center gap-1.5 font-mono">
                  <span className="px-1.5 py-0.2 rounded bg-cyan-500/15 border border-cyan-500/35 text-cyan-300 font-bold">
                    {effectiveChannelText}
                  </span>
                  <span className="text-slate-400">
                    最近探测：
                    {effectiveProbeAt
                      ? new Date(effectiveProbeAt).toLocaleTimeString('zh-CN', { hour12: false })
                      : lastAttemptAt
                        ? `尝试于 ${new Date(lastAttemptAt).toLocaleTimeString('zh-CN', { hour12: false })}（未成功）`
                        : '--'}
                  </span>
                </span>
                {effectiveBalanceSummary && (
                  <span className="font-mono text-slate-200">
                    {effectiveBalanceSummary.balanceError ? (
                      <span className="text-rose-300">⚠️ {effectiveBalanceSummary.balanceError}</span>
                    ) : (
                      <>
                        权益 <strong className="text-white">{effectiveBalanceSummary.totalBalance.toFixed(2)}</strong>U
                        {' · '}可用{' '}
                        <strong className={effectiveBalanceSummary.availableMargin < 20 ? 'text-amber-300' : 'text-emerald-300'}>
                          {effectiveBalanceSummary.availableMargin.toFixed(2)}
                        </strong>
                        U
                        {effectiveBalanceSummary.usedMargin > 0
                          ? ` · 占用 ${effectiveBalanceSummary.usedMargin.toFixed(2)}U`
                          : ''}
                        {typeof effectiveBalanceSummary.fundingBalance === 'number' &&
                        effectiveBalanceSummary.fundingBalance > 0
                          ? ` · 资金账户 ${effectiveBalanceSummary.fundingBalance.toFixed(2)}U`
                          : ''}
                      </>
                    )}
                  </span>
                )}
              </div>
              {effectiveTrace.length > 0 && (
                <div className="flex flex-wrap items-center gap-1 text-[10px] font-mono text-slate-400">
                  {effectiveTrace.map((t, i) => (
                    <span
                      key={`${t}_${i}`}
                      className="px-1.5 py-0.2 rounded bg-slate-900 border border-slate-800 text-slate-300"
                    >
                      {t}
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}

          {displayNoticeMsg && !displayErrorMsg && (
            <div className="py-1.5 px-2.5 rounded-lg bg-slate-800/70 border border-slate-700/80 text-[11px] text-slate-300 leading-relaxed">
              ℹ️ {displayNoticeMsg}
            </div>
          )}

          {isCooldownWithSnapshot && (
            <div className="py-1.5 px-2.5 rounded-lg bg-amber-950/35 border border-amber-500/35 text-[11px] text-amber-200 flex items-center justify-between gap-2">
              <span>
                ⏳ 币安限流冷却中（约 {Math.max(1, activeCooldownSec)} 秒后自动刷新），当前展示上次快照
              </span>
            </div>
          )}

          {loading && !displayHasLoaded ? (
            <div className="py-3 text-center text-[11px] text-slate-400 flex items-center justify-center gap-2">
              <RefreshCw size={12} className="animate-spin text-cyan-400" />
              正在拉取最新持仓...
            </div>
          ) : displayPosStatus === 'hidden' || isSyncedUnreadable ? (
            <div className="py-2.5 px-3 rounded-lg bg-rose-950/35 border border-rose-500/45 text-[11px] text-rose-100 flex items-start justify-between gap-2">
              <div className="space-y-1 min-w-0">
                <div className="font-black text-rose-300 flex items-center gap-1.5">
                  <span>🔴 无法读取持仓信息</span>
                  {effectiveCopyWalletInfo && (
                    <span className="text-[10px] px-1.5 py-0.2 rounded bg-amber-500/20 border border-amber-500/40 text-amber-200 font-mono">
                      跟单钱包 {effectiveCopyWalletInfo.copyWalletUsdt.toFixed(2)} USDT
                    </span>
                  )}
                </div>
                <div className="text-[10.5px] text-rose-100/90 leading-snug break-words">
                  {syncedSnapshot?.positionUnreadableReason ||
                    displayErrorMsg ||
                    displayNoticeMsg ||
                    '带单员实时持仓未公开或受限，且小号只读接口无法读取目标持仓'}
                </div>
                <div className="text-[10px] text-amber-300/90">
                  声明：本程序不能读取私域带单员任何持仓数据信号；若在手机 App 人工跟单私域带单，后台仅记录小号自身开平仓与资金流水。
                </div>
              </div>
              <button
                type="button"
                onClick={() => void fetchPositions(true)}
                className="px-2 py-0.5 rounded bg-rose-500/25 hover:bg-rose-500/35 text-rose-100 font-bold shrink-0 cursor-pointer"
                title="重新核验持仓是否可读"
              >
                重检
              </button>
            </div>
          ) : (displayPosStatus === 'error' || displayErrorMsg) && !isCooldownWithSnapshot ? (
            <div className="space-y-1.5">
              <div className="py-2 px-2.5 rounded-lg bg-rose-950/35 border border-rose-500/35 text-[11px] text-rose-200 flex items-start justify-between gap-2">
                <div className="space-y-0.5 min-w-0">
                  <div className="font-bold text-rose-300">
                    ❌ 无法读取持仓信息（可重试）
                  </div>
                  <div className="text-[10.5px] text-rose-200/90 leading-snug break-words">
                    {displayErrorMsg || '接口请求失败，无法读取实时持仓'}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void fetchPositions(true)}
                  className="px-2 py-0.5 rounded bg-rose-500/25 hover:bg-rose-500/35 text-rose-100 font-bold shrink-0 cursor-pointer"
                >
                  重试
                </button>
              </div>
              <OkxWhitelistIpAlert variant="compact" errorText={displayErrorMsg} />
            </div>
          ) : displayPosStatus === 'ok' && displayPositions.length === 0 ? (
            effectiveCopyWalletInfo ? (
              <div className="py-2.5 px-3 rounded-lg bg-rose-950/30 border border-rose-500/40 text-left space-y-1">
                <div className="text-[11px] font-black text-rose-300">
                  🔴 无法读取持仓信息 · 小号普通合约空仓 / 跟单钱包余额 {effectiveCopyWalletInfo.copyWalletUsdt.toFixed(2)} USDT
                </div>
                <div className="text-[10.5px] text-amber-200/90 leading-snug">
                  本程序不能读取私域带单员任何持仓数据信号；若在手机 App 人工跟单私域带单，后台仅记录小号自身可获取的开平仓、收益及资金变动。
                </div>
              </div>
            ) : (
              <div className="py-2.5 px-3 rounded-lg bg-emerald-950/25 border border-emerald-500/25 text-center space-y-0.5">
                <div className="text-[11px] font-bold text-emerald-300">
                  ✅{' '}
                  {isSyncedTier1PublicDirect
                    ? '一级公域直读：带单员当前空仓'
                    : isHiddenMode
                      ? '普通合约 (fapi) 当前空仓（已连通探测）'
                      : '当前空仓（已公开）'}
                </div>
                <div className="text-[10px] text-slate-400">
                  {isSyncedTier1PublicDirect
                    ? '公域持仓通道直连正常，带单员当前暂无活跃持仓（小号后台同步余额与流水）'
                    : isHiddenMode
                      ? '小号普通合约与跟单钱包均暂未发现活跃仓位（若带单员已隐藏持仓或为私域带单，程序无法读取私域持仓）'
                      : '公开持仓接口返回成功，该带单员当前暂无活跃持仓'}
                </div>
              </div>
            )
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-[11px]">
                <thead>
                  <tr className="text-slate-500 border-b border-slate-800/80">
                    <th className="py-1 pr-2 font-semibold">币种</th>
                    <th className="py-1 px-2 font-semibold">方向 · 杠杆</th>
                    <th className="py-1 px-2 font-semibold">开仓时间</th>
                    <th className="py-1 px-2 font-semibold text-right">开仓均价</th>
                    <th className="py-1 px-2 font-semibold text-right">
                      {usingSyncedSnapshot ? '持仓名义' : '保证金'}
                    </th>
                    <th className="py-1 pl-2 font-semibold text-right">
                      {usingSyncedSnapshot ? '未实现盈亏' : '浮盈亏 / 收益率'}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60 font-mono">
                  {displayPositions.map((pos, idx) => {
                    const isProfit = pos.unrealizedPnl >= 0;
                    const pnlColor = isProfit ? 'text-emerald-400' : 'text-rose-400';
                    const roeColor = pos.roePercent >= 0 ? 'text-emerald-400' : 'text-rose-400';
                    const isMasked = Boolean(pos.isPrivacyMasked || pos.symbol.startsWith('PRIVACY_'));
                    return (
                      <tr key={`${pos.symbol}_${pos.side}_${idx}`} className="hover:bg-slate-800/35">
                        <td className="py-1.5 pr-2 font-bold text-slate-200 whitespace-nowrap">
                          {isMasked ? (
                            <span className="inline-flex items-center gap-1 text-amber-200">
                              <span>🔒 隐私合约</span>
                              <span className="text-[10px] text-slate-500">
                                #{pos.symbol.replace(/^PRIVACY_/, '')}
                              </span>
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1.5">
                              <span>{pos.symbol}</span>
                              {pos.plaintextRestoredFrom && (
                                <span
                                  className="px-1 py-0.2 rounded bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 text-[9.5px] font-sans font-bold"
                                  title={`已通过小号私有通道还原明文 (${pos.plaintextRestoredFrom}${pos.instId ? ` · ${pos.instId}` : ''})`}
                                >
                                  小号明文还原
                                </span>
                              )}
                            </span>
                          )}
                        </td>
                        <td className="py-1.5 px-2 whitespace-nowrap">
                          <span
                            className={`inline-flex items-center px-1.5 py-0.2 rounded text-[10px] font-sans font-bold mr-1 ${
                              pos.side === 'LONG'
                                ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/35'
                                : 'bg-rose-500/15 text-rose-300 border border-rose-500/35'
                            }`}
                          >
                            {pos.side === 'LONG' ? '多' : '空'}
                          </span>
                          <span className="text-slate-300">
                            {pos.leverage > 0 ? `${pos.leverage}x` : '实况同步'}
                          </span>
                        </td>
                        <td className="py-1.5 px-2 whitespace-nowrap">
                          {(() => {
                            const openInfo = formatLeadOpenTimeCompact(
                              pos.openTime,
                              pos.openTimeSource
                            );
                            const isRealOpen = openInfo.source === 'LEAD_OPEN';
                            return (
                              <span
                                title={openInfo.title}
                                className={`inline-flex items-center gap-1 text-[10.5px] ${
                                  isRealOpen ? 'text-slate-200' : 'text-amber-200/90'
                                }`}
                              >
                                {openInfo.source !== 'UNKNOWN' && (
                                  <span
                                    className={`px-1 py-0.2 rounded text-[9px] font-sans font-bold border shrink-0 ${
                                      isRealOpen
                                        ? 'bg-cyan-500/15 border-cyan-500/35 text-cyan-200'
                                        : 'bg-amber-500/15 border-amber-500/35 text-amber-200'
                                    }`}
                                  >
                                    {openInfo.label}
                                  </span>
                                )}
                                <span className="tabular-nums">{openInfo.timeText}</span>
                              </span>
                            );
                          })()}
                        </td>
                        <td className="py-1.5 px-2 text-right text-slate-300 whitespace-nowrap">
                          {isMasked && pos.entryPrice === null ? (
                            <span className="text-slate-500 font-sans">隐藏</span>
                          ) : (
                            formatPrice(pos.entryPrice)
                          )}
                        </td>
                        <td className="py-1.5 px-2 text-right text-slate-300 whitespace-nowrap">
                          <div>
                            {pos.marginOrSize > 0
                              ? `$${pos.marginOrSize.toLocaleString('en-US', { maximumFractionDigits: 1 })}`
                              : '--'}
                          </div>
                          {!isMasked && ((pos.contracts && pos.contracts > 0) || (pos.positionAmt && pos.positionAmt > 0)) && (
                            <div className="text-[9.5px] text-slate-400">
                              {pos.contracts && pos.contracts > 0 ? `${pos.contracts}张 · ` : ''}
                              {pos.positionAmt && pos.positionAmt > 0
                                ? `${pos.positionAmt.toLocaleString('en-US', { maximumFractionDigits: 4 })}${pos.symbol.replace(/USDT$/, '')}`
                                : ''}
                            </div>
                          )}
                        </td>
                        <td className="py-1.5 pl-2 text-right whitespace-nowrap">
                          <span className={`font-bold ${pnlColor}`}>
                            {pos.unrealizedPnl >= 0 ? '+' : '-'}$
                            {Math.abs(pos.unrealizedPnl).toLocaleString('en-US', {
                              minimumFractionDigits: 2,
                              maximumFractionDigits: 2,
                            })}
                          </span>
                          {(pos.leverage > 0 || Math.abs(pos.roePercent) > 0) && (
                            <span className={`ml-1 text-[10px] ${roeColor}`}>
                              ({pos.roePercent >= 0 ? '+' : ''}
                              {pos.roePercent.toFixed(2)}%)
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
    </div>
  );
};

export interface RadarScoutSlotOption {
  id: string;
  name: string;
  remark?: string;
  connectionMode: 'PUBLIC_DIRECT' | 'HIDDEN_API';
  boundTraderName?: string;
  hasApiKey?: boolean;
  lockedExchange?: 'OKX' | 'BINANCE' | null;
  activeTargetCount?: number;
}

export type RadarViewTab = 'DISCOVERY' | 'FAVORITES';

export interface SearchAssignmentIntent {
  mode: 'DEFAULT' | 'ADD' | 'SWITCH';
  scoutId?: string;
  replacingTargetId?: string;
}

interface LeadTraderSearchModalProps {
  isOpen: boolean;
  onClose: () => void;
  initialExchange?: RadarExchange;
  initialViewTab?: RadarViewTab;
  assignmentIntent?: SearchAssignmentIntent;
  onSelectTrader: (trader: StandardizedLeadTrader, targetScoutId?: string) => void;
  onVerifyPrivateFollow?: (
    scoutId: string,
    trader: StandardizedLeadTrader,
    inviteCode?: string
  ) => Promise<PrivateFollowVerifyResult | null>;
  scoutSlots?: RadarScoutSlotOption[];
  selectedScoutId?: string;
  onNavigateToInfra?: (scoutId?: string) => void;
}

type ScenarioPresetId = 'steady' | 'copier_profit' | 'veteran_180d' | 'sim_no_threshold' | null;

export type PositionTransparencyFilter = 'ALL' | 'PUBLIC_ONLY' | 'EXCLUDE_HIDDEN_AND_MASKED';

export interface LocalRadarFilterCriteria {
  exchange: RadarExchange;
  keyword: string;
  onlyPublicPosition: boolean;
  onlyHiddenPosition: boolean;
  onlyNotFull: boolean;
  isMultiFilterEnabled?: boolean;
  minLeadDays: number;
  maxDrawdownPct: number;
  minWinRatePct: number;
  minRoi30dPct: number;
  minAumUsd: number;
  minSharpe?: number;
  onlyCopierProfitable: boolean;
  excludeSuspectedMartingale: boolean;
  // 扩充硬指标 & 双平台特色筛选（缺失值安全放行，不误杀）
  minCalmar?: number;
  minScoutScore?: number;
  minEquityUsd?: number;
  maxLeverageCap?: number;
  minTradeActivity?: number;
  minCopyTraderCount?: number;
  maxProfitSharePct?: number;
  positionTransparency?: PositionTransparencyFilter;
  excludePrivatePortfolio?: boolean;
  onlyHasQuotaSlots?: boolean;
  minQuotaSlots?: number;
  maxMinCopyAmountUsd?: number;
  excludeHighDrawdownRisk?: boolean;
  runtimeHiddenKeys?: Record<string, string>;
  runtimePartialMaskKeys?: Record<string, boolean>;
  runtimeMaxLeverageMap?: Record<string, number>;
  sortBy: RadarSortBy;
}

export function countActiveLocalConditions(c: Omit<LocalRadarFilterCriteria, 'exchange' | 'keyword' | 'sortBy'>): number {
  const multiActive = c.isMultiFilterEnabled !== false;
  return (
    (c.onlyPublicPosition || c.onlyHiddenPosition ? 1 : 0) +
    (c.onlyNotFull ? 1 : 0) +
    (multiActive
      ? (c.minLeadDays > 0 ? 1 : 0) +
        (c.maxDrawdownPct > 0 ? 1 : 0) +
        (c.minWinRatePct > 0 ? 1 : 0) +
        (c.minRoi30dPct > 0 ? 1 : 0) +
        (c.minAumUsd > 0 ? 1 : 0) +
        (c.minSharpe !== undefined ? 1 : 0) +
        (c.onlyCopierProfitable ? 1 : 0) +
        (c.excludeSuspectedMartingale ? 1 : 0) +
        (c.minCalmar !== undefined ? 1 : 0) +
        ((c.minScoutScore ?? 0) > 0 ? 1 : 0) +
        ((c.minEquityUsd ?? 0) > 0 ? 1 : 0) +
        ((c.maxLeverageCap ?? 0) > 0 ? 1 : 0) +
        ((c.minTradeActivity ?? 0) > 0 ? 1 : 0) +
        ((c.minCopyTraderCount ?? 0) > 0 ? 1 : 0) +
        ((c.maxProfitSharePct ?? 0) > 0 ? 1 : 0) +
        (c.positionTransparency && c.positionTransparency !== 'ALL' ? 1 : 0) +
        (c.excludePrivatePortfolio ? 1 : 0) +
        (c.onlyHasQuotaSlots ? 1 : 0) +
        ((c.minQuotaSlots ?? 0) > 0 ? 1 : 0) +
        ((c.maxMinCopyAmountUsd ?? 0) > 0 ? 1 : 0) +
        (c.excludeHighDrawdownRisk ? 1 : 0)
      : 0)
  );
}

export interface ClientParsedSearchInput {
  raw: string;
  queryType: 'NONE' | 'URL' | 'ID' | 'KEYWORD';
  searchTerm: string;
  resolvedExchange?: 'OKX' | 'BINANCE';
  isDirectId: boolean;
  looksLikeAccountUid?: boolean;
}

export function parseClientSearchInput(rawInput: string): ClientParsedSearchInput {
  const cleanedRaw = String(rawInput || '')
    .replace(/[\u200B-\u200D\uFEFF\u2060]/g, '')
    .trim();
  const raw = cleanedRaw
    .replace(
      /^(?:带单(?:员)?(?:ID|编号|号)|项目(?:ID|编号)|UID|ID|portfolioId|leadPortfolioId|uniqueCode|uniqueName)\s*[:：=]\s*/i,
      ''
    )
    .trim();

  if (!raw) {
    return {
      raw: '',
      queryType: 'NONE',
      searchTerm: '',
      isDirectId: false,
    };
  }

  const looksLikeUrl =
    /^https?:\/\//i.test(raw) ||
    /(?:binance\.com|okx\.com|lead-details|copy-trading\/account|copy-trading\/private|portfolioId=|leadPortfolioId=|uniqueCode=)/i.test(
      raw
    );

  if (looksLikeUrl) {
    let parsedUrl: URL | null = null;
    try {
      parsedUrl = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    } catch {
      parsedUrl = null;
    }
    const host = parsedUrl?.hostname.toLowerCase() || '';

    const bnParamId =
      parsedUrl?.searchParams.get('portfolioId') ||
      parsedUrl?.searchParams.get('leadPortfolioId') ||
      '';
    const bnPathMatch =
      raw.match(/\/lead-details\/(\d{6,24})/i) ||
      raw.match(/\/copy-trading\/private\/(\d{6,24})/i) ||
      raw.match(/[?&](?:leadPortfolioId|portfolioId)=(\d{6,24})/i) ||
      (host.includes('binance') ? raw.match(/\b(\d{12,24})\b/) : null);
    const bnId = /^\d{6,24}$/.test(bnParamId) ? bnParamId : bnPathMatch?.[1] || '';
    if (bnId && (host.includes('binance') || /lead-details|portfolioId|copy-trading\/private/i.test(raw))) {
      return {
        raw,
        queryType: 'URL',
        searchTerm: bnId,
        resolvedExchange: 'BINANCE',
        isDirectId: true,
      };
    }

    const okxParamCode = parsedUrl?.searchParams.get('uniqueCode') || '';
    const okxPathMatch =
      raw.match(/\/copy-trading\/(?:account|private)\/([0-9a-zA-Z_-]{8,32})/i) ||
      raw.match(/[?&]uniqueCode=([0-9a-zA-Z_-]{8,32})/i) ||
      (host.includes('okx')
        ? raw.match(/\b([0-9a-fA-F]{12,24})\b/) || raw.match(/\b(\d{12,24})\b/)
        : null);
    const okxCode = /^[0-9a-zA-Z_-]{8,32}$/.test(okxParamCode)
      ? okxParamCode
      : okxPathMatch?.[1] || '';
    if (okxCode && (host.includes('okx') || /\/account\/|\/private\/|uniqueCode/i.test(raw))) {
      return {
        raw,
        queryType: 'URL',
        searchTerm: okxCode,
        resolvedExchange: 'OKX',
        isDirectId: true,
      };
    }
  }

  const embeddedLongNumericId =
    !/^\d+$/.test(raw) && raw.match(/(?:^|[^\dA-Za-z])(\d{15,24})(?:$|[^\dA-Za-z])/)?.[1];
  if (embeddedLongNumericId) {
    const hintsBinance = /binance|币安|portfolioId|leadPortfolioId/i.test(raw);
    const hintsOkx = /okx|欧易|uniqueCode/i.test(raw);
    return {
      raw,
      queryType: 'ID',
      searchTerm: embeddedLongNumericId,
      ...(hintsBinance && !hintsOkx
        ? { resolvedExchange: 'BINANCE' as const }
        : hintsOkx && !hintsBinance
          ? { resolvedExchange: 'OKX' as const }
          : {}),
      isDirectId: true,
    };
  }

  const embeddedHexId =
    !/^[0-9a-fA-F]{12,24}$/.test(raw) &&
    raw.match(/(?:^|[^0-9a-fA-F])([0-9a-fA-F]{16})(?:$|[^0-9a-fA-F])/)?.[1];
  if (embeddedHexId && /[a-fA-F]/.test(embeddedHexId) && /\d/.test(embeddedHexId)) {
    return {
      raw,
      queryType: 'ID',
      searchTerm: embeddedHexId,
      resolvedExchange: 'OKX',
      isDirectId: true,
    };
  }

  const isNumericId = /^\d{6,24}$/.test(raw);
  const isHexId = !isNumericId && /^[0-9a-fA-F]{12,24}$/.test(raw);
  if (isNumericId || isHexId) {
    return {
      raw,
      queryType: 'ID',
      searchTerm: raw,
      resolvedExchange: isHexId ? 'OKX' : undefined,
      isDirectId: true,
      looksLikeAccountUid: isNumericId && /^\d{7,11}$/.test(raw),
    };
  }

  const normalizedTerm = raw.startsWith('@') && raw.length > 1 ? raw.slice(1).trim() : raw;
  return {
    raw,
    queryType: 'KEYWORD',
    searchTerm: normalizedTerm || raw,
    isDirectId: false,
  };
}

function getClientMatchScore(trader: StandardizedLeadTrader, termLower: string): number {
  if (!termLower) return 0;
  const idLower = trader.traderId.toLowerCase();
  const nameLower = trader.nickname.toLowerCase();
  if (idLower === termLower || nameLower === termLower) return 3;
  if (nameLower.startsWith(termLower) || idLower.startsWith(termLower)) return 2;
  if (nameLower.includes(termLower) || idLower.includes(termLower)) return 1;
  return 0;
}

export function filterAndSortLeadTraders(
  rawTraders: StandardizedLeadTrader[],
  criteria: LocalRadarFilterCriteria
): StandardizedLeadTrader[] {
  const parsedQuery = parseClientSearchInput(criteria.keyword || '');
  const isActiveSearch = parsedQuery.queryType !== 'NONE';
  const termLower = parsedQuery.searchTerm.toLowerCase();

  const effectiveExchange: RadarExchange =
    (parsedQuery.queryType === 'URL' || parsedQuery.queryType === 'ID') &&
    parsedQuery.resolvedExchange
      ? parsedQuery.resolvedExchange
      : criteria.exchange;

  const filtered = rawTraders.filter((trader) => {
    if (effectiveExchange !== 'ALL' && trader.exchange !== effectiveExchange) {
      return false;
    }

    if (isActiveSearch) {
      const hitName = trader.nickname.toLowerCase().includes(termLower);
      const hitId = trader.traderId.toLowerCase().includes(termLower);
      if (parsedQuery.isDirectId) {
        return trader.traderId.toLowerCase() === termLower || hitId || hitName;
      }
      // 主动关键词搜索模式下不应用 AI 严选/回撤/天数/仅看公开持仓等筛选条件，防止误杀精准搜索结果
      return hitName || hitId;
    }

    if (criteria.onlyPublicPosition && !trader.isPositionPublic) return false;
    if (criteria.onlyHiddenPosition && trader.isPositionPublic) return false;
    if (criteria.onlyNotFull && trader.isFull) return false;

    // 多条件组合总开关关闭时跳过组合条件，保留原参数值不清空
    if (criteria.isMultiFilterEnabled !== false) {
      // 多条件自由组合（AND 交集逻辑，未选/0 则忽略）
      if (criteria.minLeadDays > 0 && trader.leadDays < criteria.minLeadDays) {
        return false;
      }
      if (criteria.maxDrawdownPct > 0 && trader.maxDrawdown > criteria.maxDrawdownPct) {
        return false;
      }
      if (criteria.minWinRatePct > 0 && trader.winRate < criteria.minWinRatePct) {
        return false;
      }
      if (criteria.minRoi30dPct > 0) {
        const roi30 =
          typeof trader.roi30d === 'number' ? trader.roi30d : trader.periodRoi;
        if (typeof roi30 !== 'number' || !Number.isFinite(roi30) || roi30 < criteria.minRoi30dPct) {
          return false;
        }
      }
      if (criteria.minAumUsd > 0) {
        const scaleUsd = Math.max(
          Number(trader.aum || 0),
          Number(trader.leadTraderEquity ?? 0)
        );
        if (scaleUsd < criteria.minAumUsd) return false;
      }
      if (
        criteria.minSharpe !== undefined &&
        (trader.sharpeRatio === null ||
          trader.sharpeRatio === undefined ||
          trader.sharpeRatio < criteria.minSharpe)
      ) {
        return false;
      }
      if (
        criteria.onlyCopierProfitable &&
        (trader.copyTraderPnl === null ||
          trader.copyTraderPnl === undefined ||
          trader.copyTraderPnl <= 0)
      ) {
        return false;
      }
      if (
        criteria.excludeSuspectedMartingale &&
        trader.winRate >= 99.5 &&
        trader.leadDays < 30
      ) {
        return false;
      }

      // 扩充常用硬指标与双平台特色条件（严格遵循缺失值安全放行，不因个别字段为空误杀）
      const effectiveCalmar =
        typeof trader.calmarRatio === 'number' && Number.isFinite(trader.calmarRatio)
          ? trader.calmarRatio
          : typeof trader.periodRoi === 'number' &&
              Number.isFinite(trader.periodRoi) &&
              typeof trader.maxDrawdown === 'number' &&
              Number.isFinite(trader.maxDrawdown) &&
              trader.maxDrawdown > 0
            ? trader.periodRoi / trader.maxDrawdown
            : null;
      if (
        criteria.minCalmar !== undefined &&
        effectiveCalmar !== null &&
        effectiveCalmar < criteria.minCalmar
      ) {
        return false;
      }
      if ((criteria.minScoutScore ?? 0) > 0 && trader.scoutScore < (criteria.minScoutScore ?? 0)) {
        return false;
      }
      if (
        (criteria.minEquityUsd ?? 0) > 0 &&
        typeof trader.leadTraderEquity === 'number' &&
        trader.leadTraderEquity > 0 &&
        trader.leadTraderEquity < (criteria.minEquityUsd ?? 0)
      ) {
        return false;
      }
      const cardKey = `${trader.exchange}_${trader.traderId}`;
      if ((criteria.maxLeverageCap ?? 0) > 0) {
        const upstreamLev =
          typeof trader.maxLeverage === 'number' && trader.maxLeverage > 0 ? trader.maxLeverage : 0;
        const observedLev = criteria.runtimeMaxLeverageMap?.[cardKey] ?? 0;
        const effectiveLev = Math.max(upstreamLev, observedLev);
        if (effectiveLev > 0 && effectiveLev > (criteria.maxLeverageCap ?? 0)) {
          return false;
        }
      }
      if (
        (criteria.minTradeActivity ?? 0) > 0 &&
        typeof trader.tradeCount === 'number' &&
        trader.tradeCount > 0 &&
        trader.tradeCount < (criteria.minTradeActivity ?? 0)
      ) {
        return false;
      }
      if (
        (criteria.minCopyTraderCount ?? 0) > 0 &&
        typeof trader.copyTraderCount === 'number' &&
        trader.copyTraderCount < (criteria.minCopyTraderCount ?? 0)
      ) {
        return false;
      }
      if (
        (criteria.maxProfitSharePct ?? 0) > 0 &&
        typeof trader.profitSharePct === 'number' &&
        trader.profitSharePct > (criteria.maxProfitSharePct ?? 0)
      ) {
        return false;
      }
      if (
        (criteria.maxMinCopyAmountUsd ?? 0) > 0 &&
        typeof trader.minCopyAmountUsd === 'number' &&
        Number.isFinite(trader.minCopyAmountUsd) &&
        trader.minCopyAmountUsd > 0 &&
        trader.minCopyAmountUsd > (criteria.maxMinCopyAmountUsd ?? 0)
      ) {
        return false;
      }
      if (criteria.positionTransparency === 'PUBLIC_ONLY') {
        if (!trader.isPositionPublic || Boolean(criteria.runtimeHiddenKeys?.[cardKey])) {
          return false;
        }
      } else if (criteria.positionTransparency === 'EXCLUDE_HIDDEN_AND_MASKED') {
        if (
          !trader.isPositionPublic ||
          Boolean(criteria.runtimeHiddenKeys?.[cardKey]) ||
          Boolean(criteria.runtimePartialMaskKeys?.[cardKey])
        ) {
          return false;
        }
      }
      if (criteria.excludePrivatePortfolio && trader.isPrivate === true) {
        return false;
      }
      if (criteria.excludeHighDrawdownRisk) {
        const mddVal = Number(trader.maxDrawdown ?? 0);
        const roiVal =
          typeof trader.periodRoi === 'number' && Number.isFinite(trader.periodRoi)
            ? trader.periodRoi
            : null;
        if (
          mddVal >= 30 ||
          (roiVal !== null && roiVal < 0 && mddVal >= 15) ||
          (effectiveCalmar !== null && effectiveCalmar < 0)
        ) {
          return false;
        }
      }
      const maxSlots = Number(trader.maxCopyTraderCount ?? 0);
      const curSlots = Number(trader.copyTraderCount ?? 0);
      if (criteria.onlyHasQuotaSlots) {
        if (trader.isFull || (maxSlots > 0 && curSlots >= maxSlots)) {
          return false;
        }
      }
      if ((criteria.minQuotaSlots ?? 0) > 0) {
        if (trader.isFull) {
          return false;
        }
        // 上游未返回人数上限时安全放行，不误杀
        if (maxSlots > 0 && maxSlots - curSlots < (criteria.minQuotaSlots ?? 0)) {
          return false;
        }
      }
    }

    return true;
  });

  return [...filtered].sort((a, b) => {
    if (isActiveSearch) {
      const matchDiff = getClientMatchScore(b, termLower) - getClientMatchScore(a, termLower);
      if (matchDiff !== 0) return matchDiff;
    }

    switch (criteria.sortBy) {
      case 'periodRoi':
        return (b.periodRoi ?? -Infinity) - (a.periodRoi ?? -Infinity);
      case 'roi7d':
        return (b.roi7d ?? -Infinity) - (a.roi7d ?? -Infinity);
      case 'roi30d':
        return (b.roi30d ?? -Infinity) - (a.roi30d ?? -Infinity);
      case 'winRate':
        return b.winRate - a.winRate;
      case 'aum':
        return b.aum - a.aum;
      case 'leadDays':
        return b.leadDays - a.leadDays;
      case 'maxDrawdown':
        return a.maxDrawdown - b.maxDrawdown;
      case 'sharpeRatio':
        return (b.sharpeRatio ?? -Infinity) - (a.sharpeRatio ?? -Infinity);
      case 'calmarRatio':
        return (b.calmarRatio ?? -Infinity) - (a.calmarRatio ?? -Infinity);
      case 'copyTraderPnl':
        return (b.copyTraderPnl ?? -Infinity) - (a.copyTraderPnl ?? -Infinity);
      case 'scoutScore':
      default:
        return b.scoutScore - a.scoutScore;
    }
  });
}

const formatMoney = (val: number, signed = false): string => {
  if (!Number.isFinite(val)) return '--';
  const abs = Math.abs(val);
  const prefix = signed ? (val > 0 ? '+' : val < 0 ? '-' : '') : val < 0 ? '-' : '';
  if (abs >= 1_000_000) return `${prefix}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${prefix}$${(abs / 1_000).toFixed(1)}K`;
  return `${prefix}$${abs.toFixed(0)}`;
};

const getPeriodLabel = (p: RadarPeriod): string => {
  switch (p) {
    case '7D':
      return '7日';
    case '30D':
      return '30日';
    case '90D':
      return '90日';
    case '180D':
      return '180日';
  }
};

const CLIENT_SEARCH_CACHE_TTL_MS = 5 * 60 * 1000; // 前端 5 分钟强缓存 (300s)

interface ClientSearchCacheEntry {
  traders: StandardizedLeadTrader[];
  fromCache: { OKX?: boolean; BINANCE?: boolean };
  exchangeErrors: Record<string, string>;
  searchMeta: {
    isActiveSearch?: boolean;
    queryType?: 'NONE' | 'URL' | 'ID' | 'KEYWORD';
    rawQuery?: string;
    resolvedId?: string;
    resolvedExchange?: 'OKX' | 'BINANCE';
    bypassedFilters?: boolean;
    looksLikeAccountUid?: boolean;
  } | null;
  fetchedAt: number;
  expiresAt: number;
}

const clientSearchCache = new Map<string, ClientSearchCacheEntry>();
const clientSearchInflight = new Map<string, Promise<any>>();
const lastSuccessTradersByExchange = new Map<RadarExchange, StandardizedLeadTrader[]>();
let globalBinanceCooldownUntil = 0;

const buildClientSearchCacheKey = (
  ex: RadarExchange,
  p: RadarPeriod,
  kw: string,
  relayMode: string = 'LOCAL_DIRECT',
  relayUrl: string = ''
): string =>
  `${ex}|${p}|scoutScore|${String(kw || '').trim().toLowerCase()}|${relayMode}|${relayUrl}`;

const persistSuccessTradersSnapshot = (
  ex: RadarExchange,
  traders: StandardizedLeadTrader[]
) => {
  if (!Array.isArray(traders) || traders.length === 0) return;
  lastSuccessTradersByExchange.set(ex, traders);
  if (ex === 'ALL') {
    const okxOnly = traders.filter((t) => t.exchange === 'OKX');
    const bnOnly = traders.filter((t) => t.exchange === 'BINANCE');
    if (okxOnly.length > 0) lastSuccessTradersByExchange.set('OKX', okxOnly);
    if (bnOnly.length > 0) lastSuccessTradersByExchange.set('BINANCE', bnOnly);
  }
};

const getFallbackTradersForExchange = (
  ex: RadarExchange,
  cacheKey: string,
  currentTraders?: StandardizedLeadTrader[]
): StandardizedLeadTrader[] => {
  if (Array.isArray(currentTraders) && currentTraders.length > 0) {
    const matching =
      ex === 'ALL' ? currentTraders : currentTraders.filter((t) => t.exchange === ex);
    if (matching.length > 0) return matching;
  }
  const exact = clientSearchCache.get(cacheKey);
  if (exact && Array.isArray(exact.traders) && exact.traders.length > 0) return exact.traders;
  const byEx = lastSuccessTradersByExchange.get(ex);
  if (Array.isArray(byEx) && byEx.length > 0) return byEx;
  if (ex !== 'ALL') {
    const allList = lastSuccessTradersByExchange.get('ALL');
    const fromAll = Array.isArray(allList) ? allList.filter((t) => t.exchange === ex) : [];
    if (fromAll.length > 0) return fromAll;
  }
  return [];
};

export const LeadTraderSearchModal: React.FC<LeadTraderSearchModalProps> = ({
  isOpen,
  onClose,
  initialExchange = 'ALL',
  initialViewTab = 'DISCOVERY',
  assignmentIntent,
  onSelectTrader,
  scoutSlots,
  selectedScoutId,
  onNavigateToInfra,
}) => {
  const [radarViewTab, setRadarViewTab] = useState<RadarViewTab>(initialViewTab);
  const [exchange, setExchange] = useState<RadarExchange>(initialExchange);
  const [keyword, setKeyword] = useState('');
  const [submittedKeyword, setSubmittedKeyword] = useState('');
  const [period, setPeriod] = useState<RadarPeriod>('30D');
  const [sortBy, setSortBy] = useState<RadarSortBy>('scoutScore');
  const [onlyPublicPosition, setOnlyPublicPosition] = useState(true);
  const [onlyHiddenPosition, setOnlyHiddenPosition] = useState(false);
  const [onlyNotFull, setOnlyNotFull] = useState(false);

  // 智能严选 & 场景预设 & 多条件组合筛选栏（默认总开关关闭，点击快捷严选或修改条件自动开启，支持一键暂停不清空条件）
  const [smartAiFilter, setSmartAiFilter] = useState(false);
  const [activePreset, setActivePreset] = useState<ScenarioPresetId>(null);
  const [isMultiFilterEnabled, setIsMultiFilterEnabled] = useState(false);
  const [showAdvancedDrawer, setShowAdvancedDrawer] = useState(true);
  const [isFilterSectionCollapsed, setIsFilterSectionCollapsed] = useState(false);
  const [minLeadDays, setMinLeadDays] = useState<number>(0);
  const [maxDrawdownPct, setMaxDrawdownPct] = useState<number>(0);
  const [minWinRatePct, setMinWinRatePct] = useState<number>(0);
  const [minRoi30dPct, setMinRoi30dPct] = useState<number>(0);
  const [minAumUsd, setMinAumUsd] = useState<number>(0);
  const [minSharpe, setMinSharpe] = useState<number | undefined>(undefined);
  const [onlyCopierProfitable, setOnlyCopierProfitable] = useState(false);
  const [excludeSuspectedMartingale, setExcludeSuspectedMartingale] = useState(false);
  // 扩充常用硬指标 & 双平台特色筛选状态
  const [minCalmar, setMinCalmar] = useState<number | undefined>(undefined);
  const [minScoutScore, setMinScoutScore] = useState<number>(0);
  const [minEquityUsd, setMinEquityUsd] = useState<number>(0);
  const [maxLeverageCap, setMaxLeverageCap] = useState<number>(0);
  const [minTradeActivity, setMinTradeActivity] = useState<number>(0);
  const [minCopyTraderCount, setMinCopyTraderCount] = useState<number>(0);
  const [maxProfitSharePct, setMaxProfitSharePct] = useState<number>(0);
  const [positionTransparency, setPositionTransparency] =
    useState<PositionTransparencyFilter>('ALL');
  const [excludePrivatePortfolio, setExcludePrivatePortfolio] = useState(false);
  const [onlyHasQuotaSlots, setOnlyHasQuotaSlots] = useState(false);
  const [minQuotaSlots, setMinQuotaSlots] = useState<number>(0);
  const [maxMinCopyAmountUsd, setMaxMinCopyAmountUsd] = useState<number>(0);
  const [excludeHighDrawdownRisk, setExcludeHighDrawdownRisk] = useState(false);

  const [rawTraders, setRawTraders] = useState<StandardizedLeadTrader[]>([]);
  const [loading, setLoading] = useState(false);
  const [settledQueryKey, setSettledQueryKey] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [exchangeErrors, setExchangeErrors] = useState<Record<string, string>>({});
  const [fromCache, setFromCache] = useState<{ OKX?: boolean; BINANCE?: boolean }>({});
  const [searchMeta, setSearchMeta] = useState<{
    isActiveSearch?: boolean;
    queryType?: 'NONE' | 'URL' | 'ID' | 'KEYWORD';
    rawQuery?: string;
    resolvedId?: string;
    resolvedExchange?: 'OKX' | 'BINANCE';
    bypassedFilters?: boolean;
    looksLikeAccountUid?: boolean;
  } | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [runtimePrivacyHiddenMap, setRuntimePrivacyHiddenMap] = useState<Record<string, string>>({});
  const [runtimePartialMaskMap, setRuntimePartialMaskMap] = useState<Record<string, boolean>>({});
  const [runtimeMaxLeverageMap, setRuntimeMaxLeverageMap] = useState<Record<string, number>>({});
  const [assigningTraderKey, setAssigningTraderKey] = useState<string | null>(null);
  const [targetScoutId, setTargetScoutId] = useState<string>(
    () => selectedScoutId || scoutSlots?.[0]?.id || ''
  );

  const [favorites, setFavorites] = useState<FavoriteLeadTraderItem[]>(() =>
    loadFavoriteTraders()
  );
  const [noteDraftMap, setNoteDraftMap] = useState<Record<string, string>>({});
  const [savedNoteKey, setSavedNoteKey] = useState<string | null>(null);
  const [refreshingFavKey, setRefreshingFavKey] = useState<string | null>(null);
  const [isRefreshingAllFavs, setIsRefreshingAllFavs] = useState(false);
  const [favRefreshProgress, setFavRefreshProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const [favRefreshNotice, setFavRefreshNotice] = useState<{
    tone: 'warn' | 'info' | 'success';
    text: string;
  } | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [binanceCooldownUntil, setBinanceCooldownUntil] = useState<number>(() =>
    globalBinanceCooldownUntil > Date.now() ? globalBinanceCooldownUntil : 0
  );
  const [cooldownSecRemaining, setCooldownSecRemaining] = useState<number>(() =>
    globalBinanceCooldownUntil > Date.now()
      ? Math.max(0, Math.ceil((globalBinanceCooldownUntil - Date.now()) / 1000))
      : 0
  );
  const [relayConfig, setRelayConfig] = useState<CommercialRelayConfig>(() =>
    loadCommercialRelayConfig()
  );
  const [relayStatusMeta, setRelayStatusMeta] = useState<{
    usedRelay?: boolean;
    fallbackToLocal?: boolean;
    notice?: string;
    latencyMs?: number;
  } | null>(null);
  const rawTradersRef = useRef<StandardizedLeadTrader[]>(rawTraders);
  rawTradersRef.current = rawTraders;

  useEffect(() => {
    const syncRelay = () => {
      setRelayConfig(loadCommercialRelayConfig());
    };
    window.addEventListener(COMMERCIAL_RELAY_UPDATED_EVENT, syncRelay);
    window.addEventListener('storage', syncRelay);
    return () => {
      window.removeEventListener(COMMERCIAL_RELAY_UPDATED_EVENT, syncRelay);
      window.removeEventListener('storage', syncRelay);
    };
  }, []);

  const normalizedRelayUrl =
    relayConfig.mode === 'CLOUD_RELAY'
      ? normalizeCommercialRelayUrl(relayConfig.relayUrl)
      : '';
  const isCloudRelayActive = Boolean(
    relayConfig.mode === 'CLOUD_RELAY' && normalizedRelayUrl
  );

  const syncBinanceCooldown = useCallback((untilMs: number) => {
    if (!Number.isFinite(untilMs) || untilMs <= Date.now()) return;
    globalBinanceCooldownUntil = Math.max(globalBinanceCooldownUntil, untilMs);
    setBinanceCooldownUntil(globalBinanceCooldownUntil);
    setCooldownSecRemaining(
      Math.max(1, Math.ceil((globalBinanceCooldownUntil - Date.now()) / 1000))
    );
  }, []);

  useEffect(() => {
    if (!binanceCooldownUntil || binanceCooldownUntil <= Date.now()) {
      setCooldownSecRemaining(0);
      return;
    }
    const tick = () => {
      const remMs = binanceCooldownUntil - Date.now();
      if (remMs <= 0) {
        if (globalBinanceCooldownUntil <= Date.now()) {
          globalBinanceCooldownUntil = 0;
        }
        setBinanceCooldownUntil(0);
        setCooldownSecRemaining(0);
      } else {
        setCooldownSecRemaining(Math.ceil(remMs / 1000));
      }
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [binanceCooldownUntil]);

  const isBinanceCooldownActiveForCurrentView =
    !isCloudRelayActive &&
    cooldownSecRemaining > 0 &&
    (exchange === 'BINANCE' || exchange === 'ALL');

  const favoriteKeySet = useMemo(
    () => new Set(favorites.map((item) => item.key)),
    [favorites]
  );

  useEffect(() => {
    const syncFavs = () => {
      setFavorites(loadFavoriteTraders());
    };
    window.addEventListener(SCOUT_FAVORITE_TRADERS_UPDATED_EVENT, syncFavs);
    window.addEventListener('storage', syncFavs);
    return () => {
      window.removeEventListener(SCOUT_FAVORITE_TRADERS_UPDATED_EVENT, syncFavs);
      window.removeEventListener('storage', syncFavs);
    };
  }, []);

  useEffect(() => {
    if (!isOpen || radarViewTab !== 'FAVORITES') return;
    setNowTick(Date.now());
    const timer = window.setInterval(() => setNowTick(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [isOpen, radarViewTab]);

  const handleToggleFavorite = useCallback((trader: StandardizedLeadTrader) => {
    const key = makeFavoriteTraderKey(trader.exchange, trader.traderId);
    const current = loadFavoriteTraders();
    const exists = current.find((item) => item.key === key);
    const next = exists
      ? current.filter((item) => item.key !== key)
      : [buildFavoriteFromTrader(trader), ...current];
    saveFavoriteTraders(next);
    setFavorites(next);
  }, []);

  const handleRemoveFavoriteByKey = useCallback((key: string) => {
    const current = loadFavoriteTraders();
    const next = current.filter((item) => item.key !== key);
    saveFavoriteTraders(next);
    setFavorites(next);
  }, []);

  const handleCommitFavoriteNote = useCallback((key: string, rawNote: string) => {
    const trimmedOrKeep = rawNote.trimEnd();
    const current = loadFavoriteTraders();
    let changed = false;
    const next = current.map((item) => {
      if (item.key !== key) return item;
      if (item.note !== trimmedOrKeep) {
        changed = true;
        return { ...item, note: trimmedOrKeep };
      }
      return item;
    });
    if (changed) {
      saveFavoriteTraders(next);
      setFavorites(next);
    }
    setSavedNoteKey(key);
    window.setTimeout(() => {
      setSavedNoteKey((cur) => (cur === key ? null : cur));
    }, 1500);
  }, []);

  const fetchAndUpdateSingleFavorite = useCallback(
    async (
      fav: FavoriteLeadTraderItem
    ): Promise<{ ok: boolean; rateLimited?: boolean; error?: string }> => {
      const qs = new URLSearchParams({
        exchange: fav.exchange,
        keyword: fav.traderId,
        period: '30D',
        sortBy: 'scoutScore',
        positionVisibility: 'all',
        onlyPublicPosition: 'false',
        onlyNotFull: 'false',
        smartAiFilter: 'false',
        forceRefresh: 'true',
      });
      const reqHeaders: Record<string, string> = {};
      if (isCloudRelayActive) {
        qs.set('relayMode', 'CLOUD_RELAY');
        qs.set('relayUrl', normalizedRelayUrl);
        if (relayConfig.accessToken.trim()) {
          reqHeaders['x-relay-token'] = relayConfig.accessToken.trim();
        }
      }
      const resp = await fetch(`/api/scout/traders/search?${qs.toString()}`, {
        headers: reqHeaders,
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data) {
        return {
          ok: false,
          rateLimited: resp.status === 429,
          error: data?.error || `请求失败 (HTTP ${resp.status})`,
        };
      }

      const upstreamErr =
        data.exchangeErrors?.[fav.exchange] || (!data.success ? data.error : undefined);
      const list: StandardizedLeadTrader[] = Array.isArray(data.traders) ? data.traders : [];
      const targetLower = fav.traderId.toLowerCase();
      const matched =
        list.find(
          (t) => t.exchange === fav.exchange && t.traderId.toLowerCase() === targetLower
        ) || list.find((t) => t.exchange === fav.exchange);

      const isRateLimitedErr = Boolean(
        data.binanceCooldown?.active ||
          (upstreamErr && /90801003|429|限流|冷却|50011/i.test(String(upstreamErr)))
      );

      if (fav.exchange === 'BINANCE' && data.binanceCooldown?.active) {
        const until =
          Number(data.binanceCooldown.cooldownUntil) ||
          Date.now() + Number(data.binanceCooldown.remainingMs || 60_000);
        syncBinanceCooldown(until);
      } else if (fav.exchange === 'BINANCE' && isRateLimitedErr) {
        syncBinanceCooldown(Date.now() + 60_000);
      }

      if (!matched) {
        return {
          ok: false,
          rateLimited: isRateLimitedErr,
          error:
            upstreamErr ||
            `未获取到 ${fav.nickname} 的最新详情（已保留原有本地快照）`,
        };
      }

      const current = loadFavoriteTraders();
      const next = current.map((item) =>
        item.key === fav.key ? buildFavoriteFromTrader(matched, item) : item
      );
      saveFavoriteTraders(next);
      setFavorites(next);
      setNowTick(Date.now());
      return { ok: true };
    },
    [syncBinanceCooldown, isCloudRelayActive, normalizedRelayUrl, relayConfig.accessToken]
  );

  const handleRefreshSingleFavorite = useCallback(
    async (fav: FavoriteLeadTraderItem) => {
      if (refreshingFavKey || isRefreshingAllFavs) return;
      if (fav.exchange === 'BINANCE' && cooldownSecRemaining > 0) return;
      setRefreshingFavKey(fav.key);
      setFavRefreshNotice(null);
      try {
        const res = await fetchAndUpdateSingleFavorite(fav);
        if (!res.ok) {
          setFavRefreshNotice({
            tone: 'warn',
            text: res.rateLimited
              ? `触发限流冷却，已保留「${fav.nickname}」原有快照：${res.error || '请稍后再试'}`
              : `刷新「${fav.nickname}」未返回新数据（已保留旧快照）：${res.error || '请稍后重试'}`,
          });
        } else {
          setFavRefreshNotice({
            tone: 'success',
            text: `已刷新「${fav.nickname}」最新指标快照`,
          });
        }
      } catch (err: any) {
        setFavRefreshNotice({
          tone: 'warn',
          text: `刷新「${fav.nickname}」异常（已保留旧快照）：${err?.message || '网络异常'}`,
        });
      } finally {
        setRefreshingFavKey(null);
      }
    },
    [refreshingFavKey, isRefreshingAllFavs, fetchAndUpdateSingleFavorite]
  );

  const handleRefreshAllFavorites = useCallback(async () => {
    const queue = loadFavoriteTraders();
    if (queue.length === 0 || isRefreshingAllFavs || refreshingFavKey) return;

    setIsRefreshingAllFavs(true);
    setFavRefreshProgress({ done: 0, total: queue.length });
    setFavRefreshNotice({
      tone: 'info',
      text: `正在串行刷新全部收藏（0/${queue.length}），币安请求将自动遵守 3 秒全局节流保护...`,
    });

    let okCount = 0;
    let skipBinanceCooldown = false;
    let firstWarning = '';

    try {
      for (let i = 0; i < queue.length; i++) {
        const fav = queue[i];
        if (
          fav.exchange === 'BINANCE' &&
          (skipBinanceCooldown || globalBinanceCooldownUntil > Date.now())
        ) {
          setFavRefreshProgress({ done: i + 1, total: queue.length });
          continue;
        }

        setRefreshingFavKey(fav.key);
        try {
          const res = await fetchAndUpdateSingleFavorite(fav);
          if (res.ok) {
            okCount += 1;
          } else {
            if (res.rateLimited && fav.exchange === 'BINANCE') {
              skipBinanceCooldown = true;
            }
            if (!firstWarning) {
              firstWarning = res.error || '部分带单员暂未获取到新数据';
            }
          }
        } catch (err: any) {
          if (!firstWarning) {
            firstWarning = err?.message || '网络请求失败';
          }
        } finally {
          setFavRefreshProgress({ done: i + 1, total: queue.length });
        }
      }

      if (skipBinanceCooldown) {
        setFavRefreshNotice({
          tone: 'warn',
          text: `币安触发 90801003 限流冷却（已完成 ${okCount}/${queue.length} 位刷新，已保留其余原有快照）：${firstWarning}`,
        });
      } else if (firstWarning) {
        setFavRefreshNotice({
          tone: 'warn',
          text: `串行刷新完成（成功 ${okCount}/${queue.length} 位，失败项已保留旧快照）：${firstWarning}`,
        });
      } else {
        setFavRefreshNotice({
          tone: 'success',
          text: `全部 ${okCount} 位收藏带单员快照已串行刷新完毕`,
        });
      }
    } finally {
      setRefreshingFavKey(null);
      setIsRefreshingAllFavs(false);
      setFavRefreshProgress(null);
    }
  }, [isRefreshingAllFavs, refreshingFavKey, fetchAndUpdateSingleFavorite]);

  const hasManualExchangeSelectionRef = useRef(false);
  const wasOpenRef = useRef(false);
  const lastInitScoutIdRef = useRef<string | undefined>(selectedScoutId);
  const activeRequestIdRef = useRef(0);
  const fetchAbortControllerRef = useRef<AbortController | null>(null);

  const handleManualSelectExchange = useCallback(
    (nextExchange: RadarExchange) => {
      hasManualExchangeSelectionRef.current = true;
      const trimmedInput = keyword.trim();
      const effectiveKeyword = trimmedInput || submittedKeyword;
      if (trimmedInput !== submittedKeyword) {
        setSubmittedKeyword(trimmedInput);
      }
      if (nextExchange === exchange) return;
      const cacheKey = buildClientSearchCacheKey(
        nextExchange,
        period,
        effectiveKeyword,
        isCloudRelayActive ? 'CLOUD_RELAY' : 'LOCAL_DIRECT',
        normalizedRelayUrl
      );
      const cached = clientSearchCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now() && cached.traders.length > 0) {
        setRawTraders(cached.traders);
        setExchangeErrors(cached.exchangeErrors || {});
        setFromCache(cached.fromCache || { OKX: true, BINANCE: true });
        setSearchMeta(cached.searchMeta || null);
      } else if (!effectiveKeyword) {
        const fallback = getFallbackTradersForExchange(nextExchange, cacheKey);
        setRawTraders(fallback);
        setExchangeErrors({});
      } else {
        setRawTraders([]);
        setExchangeErrors({});
      }
      setErrorMsg(null);
      setExchange(nextExchange);
    },
    [exchange, keyword, period, submittedKeyword, isCloudRelayActive, normalizedRelayUrl]
  );

  // 仅在首次打开（尚未手动切换过交易所）或用户主动切换了不同的 scoutId 且尚未手动切过交易所时初始化默认值；
  // 严禁在后台轮询导致 scoutSlots 引用变化或重渲染时覆盖用户的手动选择
  useEffect(() => {
    if (!isOpen) {
      wasOpenRef.current = false;
      fetchAbortControllerRef.current?.abort();
      fetchAbortControllerRef.current = null;
      return;
    }

    const justOpened = !wasOpenRef.current;
    const preferredScoutId = assignmentIntent?.scoutId || selectedScoutId;
    const scoutChanged = preferredScoutId !== lastInitScoutIdRef.current;
    wasOpenRef.current = true;

    if (justOpened) {
      setRadarViewTab(initialViewTab || 'DISCOVERY');
      setAssigningTraderKey(null);
      const fallbackId =
        (preferredScoutId && scoutSlots?.some((s) => s.id === preferredScoutId)
          ? preferredScoutId
          : scoutSlots?.[0]?.id) || '';
      setTargetScoutId(fallbackId);
      const matchedSlot = scoutSlots?.find((s) => s.id === fallbackId);
      if (assignmentIntent?.mode === 'ADD' || assignmentIntent?.mode === 'SWITCH') {
        setExchange(matchedSlot?.lockedExchange || initialExchange);
      } else if (!hasManualExchangeSelectionRef.current) {
        setExchange(matchedSlot?.lockedExchange || initialExchange);
      }
      lastInitScoutIdRef.current = preferredScoutId;
      return;
    }

    if (scoutChanged) {
      lastInitScoutIdRef.current = preferredScoutId;
      const matchedSlot = scoutSlots?.find((s) => s.id === preferredScoutId);
      if (!hasManualExchangeSelectionRef.current) {
        setExchange(matchedSlot?.lockedExchange || initialExchange);
      }
      if (preferredScoutId && scoutSlots?.some((s) => s.id === preferredScoutId)) {
        setTargetScoutId(preferredScoutId);
      }
      return;
    }

    // 后台轮询仅同步校验当前选中的槽位是否仍存在，不重置赋值面板，绝不覆盖 exchange
    if (scoutSlots && scoutSlots.length > 0) {
      setTargetScoutId((cur) => {
        if (cur && scoutSlots.some((s) => s.id === cur)) return cur;
        return (
          (preferredScoutId && scoutSlots.some((s) => s.id === preferredScoutId)
            ? preferredScoutId
            : scoutSlots[0]?.id) || ''
        );
      });
    }
  }, [isOpen, initialExchange, initialViewTab, assignmentIntent, selectedScoutId, scoutSlots]);

  const activeMultiBarCount =
    (minLeadDays > 0 ? 1 : 0) +
    (maxDrawdownPct > 0 ? 1 : 0) +
    (minWinRatePct > 0 ? 1 : 0) +
    (minRoi30dPct > 0 ? 1 : 0) +
    (minAumUsd > 0 ? 1 : 0) +
    (minSharpe !== undefined ? 1 : 0) +
    (onlyCopierProfitable ? 1 : 0) +
    (excludeSuspectedMartingale ? 1 : 0) +
    (minCalmar !== undefined ? 1 : 0) +
    (minScoutScore > 0 ? 1 : 0) +
    (minEquityUsd > 0 ? 1 : 0) +
    (maxLeverageCap > 0 ? 1 : 0) +
    (minTradeActivity > 0 ? 1 : 0) +
    (minCopyTraderCount > 0 ? 1 : 0) +
    (maxProfitSharePct > 0 ? 1 : 0) +
    (positionTransparency !== 'ALL' ? 1 : 0) +
    (excludePrivatePortfolio ? 1 : 0) +
    (onlyHasQuotaSlots ? 1 : 0) +
    (minQuotaSlots > 0 ? 1 : 0) +
    (maxMinCopyAmountUsd > 0 ? 1 : 0) +
    (excludeHighDrawdownRisk ? 1 : 0);

  const totalEnabledConditionCount = countActiveLocalConditions({
    onlyPublicPosition,
    onlyHiddenPosition,
    onlyNotFull,
    isMultiFilterEnabled,
    minLeadDays,
    maxDrawdownPct,
    minWinRatePct,
    minRoi30dPct,
    minAumUsd,
    minSharpe,
    onlyCopierProfitable,
    excludeSuspectedMartingale,
    minCalmar,
    minScoutScore,
    minEquityUsd,
    maxLeverageCap,
    minTradeActivity,
    minCopyTraderCount,
    maxProfitSharePct,
    positionTransparency,
    excludePrivatePortfolio,
    onlyHasQuotaSlots,
    minQuotaSlots,
    maxMinCopyAmountUsd,
    excludeHighDrawdownRisk,
  });

  const handleToggleSmartAiFilter = () => {
    if (smartAiFilter && isMultiFilterEnabled) {
      setSmartAiFilter(false);
      setActivePreset(null);
      setMinLeadDays(0);
      setMaxDrawdownPct(0);
      setMinWinRatePct(0);
      setMinRoi30dPct(0);
      setMinAumUsd(0);
      setMinSharpe(undefined);
      setOnlyCopierProfitable(false);
      setExcludeSuspectedMartingale(false);
      return;
    }
    // 开启 AI 智能严选时同步开启总开关并填充对应多条件数值，用户可在此基础上继续增减条件
    setIsMultiFilterEnabled(true);
    setSmartAiFilter(true);
    setActivePreset(null);
    setShowAdvancedDrawer(true);
    setMinLeadDays((prev) => Math.max(prev, 30));
    setMaxDrawdownPct((prev) => (prev > 0 ? Math.min(prev, 15) : 15));
    setOnlyCopierProfitable(true);
    setExcludeSuspectedMartingale(true);
  };

  const isSimNoThresholdActive =
    activePreset === 'sim_no_threshold' &&
    !isMultiFilterEnabled &&
    !smartAiFilter &&
    onlyPublicPosition &&
    !onlyHiddenPosition &&
    !onlyNotFull &&
    activeMultiBarCount === 0;

  const applyScenarioPreset = (preset: Exclude<ScenarioPresetId, null>) => {
    if (preset === 'sim_no_threshold') {
      if (isSimNoThresholdActive) {
        setActivePreset(null);
        return;
      }
      setActivePreset('sim_no_threshold');
      setSmartAiFilter(false);
      setIsMultiFilterEnabled(false);
      setOnlyPublicPosition(true);
      setOnlyHiddenPosition(false);
      setOnlyNotFull(false);
      setMinLeadDays(0);
      setMaxDrawdownPct(0);
      setMinWinRatePct(0);
      setMinRoi30dPct(0);
      setMinAumUsd(0);
      setMinSharpe(undefined);
      setOnlyCopierProfitable(false);
      setExcludeSuspectedMartingale(false);
      setMinCalmar(undefined);
      setMinScoutScore(0);
      setMinEquityUsd(0);
      setMaxLeverageCap(0);
      setMinTradeActivity(0);
      setMinCopyTraderCount(0);
      setMaxProfitSharePct(0);
      setPositionTransparency('ALL');
      setExcludePrivatePortfolio(false);
      setOnlyHasQuotaSlots(false);
      setMinQuotaSlots(0);
      setMaxMinCopyAmountUsd(0);
      setExcludeHighDrawdownRisk(false);
      return;
    }

    if (activePreset === preset && isMultiFilterEnabled) {
      setActivePreset(null);
      setSmartAiFilter(false);
      setMinLeadDays(0);
      setMaxDrawdownPct(0);
      setMinWinRatePct(0);
      setMinRoi30dPct(0);
      setMinAumUsd(0);
      setMinSharpe(undefined);
      setOnlyCopierProfitable(false);
      setExcludeSuspectedMartingale(false);
      setSortBy('scoutScore');
      return;
    }

    setIsMultiFilterEnabled(true);
    setActivePreset(preset);
    setShowAdvancedDrawer(true);
    if (preset === 'steady') {
      setSmartAiFilter(true);
      setMinLeadDays(30);
      setMaxDrawdownPct(15);
      setMinWinRatePct((prev) => (prev > 0 ? prev : 0));
      setMinRoi30dPct((prev) => (prev > 0 ? prev : 0));
      setMinAumUsd(0);
      setMinSharpe(undefined);
      setOnlyCopierProfitable(true);
      setExcludeSuspectedMartingale(true);
      setSortBy('calmarRatio');
    } else if (preset === 'copier_profit') {
      setSmartAiFilter(false);
      setMinLeadDays(30);
      setMaxDrawdownPct(20);
      setMinWinRatePct(0);
      setMinRoi30dPct(0);
      setMinAumUsd(0);
      setMinSharpe(undefined);
      setOnlyCopierProfitable(true);
      setExcludeSuspectedMartingale(true);
      setSortBy('copyTraderPnl');
    } else if (preset === 'veteran_180d') {
      setSmartAiFilter(false);
      setMinLeadDays(180);
      setMaxDrawdownPct(20);
      setMinWinRatePct(0);
      setMinRoi30dPct(0);
      setMinAumUsd(20000);
      setMinSharpe(undefined);
      setOnlyCopierProfitable(false);
      setExcludeSuspectedMartingale(true);
      setSortBy('sharpeRatio');
    }
  };

  const resetAllFilters = () => {
    setSmartAiFilter(false);
    setActivePreset(null);
    setIsMultiFilterEnabled(false);
    setOnlyPublicPosition(true);
    setOnlyHiddenPosition(false);
    setOnlyNotFull(false);
    setMinLeadDays(0);
    setMaxDrawdownPct(0);
    setMinWinRatePct(0);
    setMinRoi30dPct(0);
    setMinAumUsd(0);
    setMinSharpe(undefined);
    setOnlyCopierProfitable(false);
    setExcludeSuspectedMartingale(false);
    setMinCalmar(undefined);
    setMinScoutScore(0);
    setMinEquityUsd(0);
    setMaxLeverageCap(0);
    setMinTradeActivity(0);
    setMinCopyTraderCount(0);
    setMaxProfitSharePct(0);
    setPositionTransparency('ALL');
    setExcludePrivatePortfolio(false);
    setOnlyHasQuotaSlots(false);
    setMinQuotaSlots(0);
    setMaxMinCopyAmountUsd(0);
    setExcludeHighDrawdownRisk(false);
    setSortBy('scoutScore');
  };

  // 仅在弹窗打开、交易所、周期、或用户显式提交远程搜索（回车/点击搜索按钮/清空恢复）时触发；
  // 非强制刷新优先命中前端 5 分钟强缓存与 In-Flight 去重，切标签/切区间/切周期 0 网络请求
  const fetchTraders = useCallback(
    async (forceRefresh = false) => {
      if (!isOpen || radarViewTab !== 'DISCOVERY') return;

      const cacheKey = buildClientSearchCacheKey(
        exchange,
        period,
        submittedKeyword,
        isCloudRelayActive ? 'CLOUD_RELAY' : 'LOCAL_DIRECT',
        normalizedRelayUrl
      );
      const now = Date.now();
      const cachedEntry = clientSearchCache.get(cacheKey);

      if (!forceRefresh && cachedEntry && cachedEntry.expiresAt > now && cachedEntry.traders.length > 0) {
        activeRequestIdRef.current += 1;
        setRawTraders(cachedEntry.traders);
        setExchangeErrors(cachedEntry.exchangeErrors || {});
        setFromCache({
          OKX: exchange === 'ALL' || exchange === 'OKX' ? true : cachedEntry.fromCache.OKX,
          BINANCE:
            exchange === 'ALL' || exchange === 'BINANCE' ? true : cachedEntry.fromCache.BINANCE,
        });
        setSearchMeta(cachedEntry.searchMeta || null);
        setRelayStatusMeta(isCloudRelayActive ? { usedRelay: true } : null);
        setErrorMsg(null);
        setSettledQueryKey(cacheKey);
        setLoading(false);
        return;
      }

      const parsedSubmitted = parseClientSearchInput(submittedKeyword);
      const isSearchSubmission = parsedSubmitted.queryType !== 'NONE';
      const searchLower = parsedSubmitted.searchTerm.toLowerCase();

      // 冷却期间仅在浏览默认榜单时兜底展示缓存；主动搜索模式下严禁拿无关榜单顶替，且「全网联合」仍允许检索 OKX
      if (
        !isCloudRelayActive &&
        (exchange === 'BINANCE' || exchange === 'ALL') &&
        globalBinanceCooldownUntil > now
      ) {
        syncBinanceCooldown(globalBinanceCooldownUntil);
        if (isSearchSubmission) {
          if (exchange === 'BINANCE') {
            const localPools = [
              ...getFallbackTradersForExchange('BINANCE', cacheKey, rawTradersRef.current),
              ...Array.from(clientSearchCache.values()).flatMap((c) => c.traders),
            ];
            const matchedLocalMap = new Map<string, StandardizedLeadTrader>();
            for (const item of localPools) {
              if (item.exchange !== 'BINANCE') continue;
              if (
                item.traderId.toLowerCase().includes(searchLower) ||
                item.nickname.toLowerCase().includes(searchLower)
              ) {
                matchedLocalMap.set(item.traderId.toLowerCase(), item);
              }
            }
            const matchedLocal = Array.from(matchedLocalMap.values());
            const remSec = Math.max(1, Math.ceil((globalBinanceCooldownUntil - now) / 1000));
            const cdMsg = `币安公开接口冷却中（剩余 ${remSec}s），本次远程搜索暂未执行，请等待倒计时结束后再试`;
            if (matchedLocal.length > 0) {
              activeRequestIdRef.current += 1;
              setRawTraders(matchedLocal);
              setFromCache({ BINANCE: true });
              setExchangeErrors({ BINANCE: cdMsg });
              setErrorMsg(null);
              setSettledQueryKey(cacheKey);
              setLoading(false);
              return;
            }
            activeRequestIdRef.current += 1;
            setRawTraders([]);
            setExchangeErrors({ BINANCE: cdMsg });
            setErrorMsg(cdMsg);
            setSettledQueryKey(cacheKey);
            setLoading(false);
            return;
          }
          // exchange === 'ALL' 时不拦截，继续请求后端以便 OKX 正常返回检索结果
        } else {
          if (forceRefresh) {
            const fallback = getFallbackTradersForExchange(
              exchange,
              cacheKey,
              rawTradersRef.current
            );
            if (fallback.length > 0) {
              setRawTraders(fallback);
            }
            setSettledQueryKey(cacheKey);
            setLoading(false);
            return;
          }
          if (exchange === 'BINANCE') {
            const fallback = getFallbackTradersForExchange(
              'BINANCE',
              cacheKey,
              rawTradersRef.current
            );
            if (fallback.length > 0) {
              activeRequestIdRef.current += 1;
              setRawTraders(fallback);
              setFromCache({ BINANCE: true });
              setErrorMsg(null);
              setSettledQueryKey(cacheKey);
              setLoading(false);
              return;
            }
          }
        }
      }

      const requestId = ++activeRequestIdRef.current;
      setLoading(true);
      setErrorMsg(null);

      try {
        let reqPromise = !forceRefresh ? clientSearchInflight.get(cacheKey) : undefined;
        if (!reqPromise) {
          const qs = new URLSearchParams({
            exchange,
            keyword: submittedKeyword,
            period,
            sortBy: 'scoutScore',
            positionVisibility: 'all',
            onlyPublicPosition: 'false',
            onlyNotFull: 'false',
            smartAiFilter: 'false',
          });
          if (forceRefresh) {
            qs.set('forceRefresh', 'true');
          }
          const reqHeaders: Record<string, string> = {};
          if (isCloudRelayActive) {
            qs.set('relayMode', 'CLOUD_RELAY');
            qs.set('relayUrl', normalizedRelayUrl);
            if (relayConfig.accessToken.trim()) {
              reqHeaders['x-relay-token'] = relayConfig.accessToken.trim();
            }
          }

          reqPromise = fetch(`/api/scout/traders/search?${qs.toString()}`, {
            headers: reqHeaders,
          }).then(async (resp) => {
            const payload = await resp.json().catch(() => null);
            if (!resp.ok || !payload) {
              const err: any = new Error(payload?.error || `请求失败 (HTTP ${resp.status})`);
              err.status = resp.status;
              err.payload = payload;
              throw err;
            }
            return payload;
          });

          if (!forceRefresh) {
            clientSearchInflight.set(cacheKey, reqPromise);
            reqPromise.finally(() => {
              if (clientSearchInflight.get(cacheKey) === reqPromise) {
                clientSearchInflight.delete(cacheKey);
              }
            });
          }
        }

        const data = await reqPromise;
        if (requestId !== activeRequestIdRef.current) return;

        setRelayStatusMeta(data.relayMeta || (isCloudRelayActive ? { usedRelay: true } : null));

        const nextErrors: Record<string, string> = data.exchangeErrors || {};
        const binanceErrStr = String(nextErrors.BINANCE || data.error || '');
        const hitBinanceRateLimit = Boolean(
          data.binanceCooldown?.active ||
            /90801003|429|频率限制|冷却/i.test(binanceErrStr)
        );

        if (data.binanceCooldown?.active && !data.relayMeta?.usedRelay) {
          const until =
            Number(data.binanceCooldown.cooldownUntil) ||
            Date.now() + Number(data.binanceCooldown.remainingMs || 60_000);
          syncBinanceCooldown(until);
        } else if (
          hitBinanceRateLimit &&
          !data.relayMeta?.usedRelay &&
          (exchange === 'BINANCE' || exchange === 'ALL')
        ) {
          syncBinanceCooldown(Date.now() + 60_000);
        } else if (
          (exchange === 'BINANCE' || exchange === 'ALL') &&
          !nextErrors.BINANCE &&
          data.fromCache?.BINANCE === false &&
          Array.isArray(data.traders) &&
          data.traders.some((t: StandardizedLeadTrader) => t.exchange === 'BINANCE')
        ) {
          globalBinanceCooldownUntil = 0;
          setBinanceCooldownUntil(0);
          setCooldownSecRemaining(0);
        }

        const incomingTraders: StandardizedLeadTrader[] = Array.isArray(data.traders)
          ? data.traders
          : [];

        if (incomingTraders.length > 0) {
          persistSuccessTradersSnapshot(exchange, incomingTraders);
        }

        // 主动搜索模式下禁止用无关默认榜单覆盖结果，只保留真正匹配搜索词的缓存兜底
        const rawFallbackTraders =
          incomingTraders.length === 0 && hitBinanceRateLimit
            ? getFallbackTradersForExchange(exchange, cacheKey, rawTradersRef.current)
            : [];
        const fallbackTraders = isSearchSubmission
          ? rawFallbackTraders.filter(
              (t) =>
                t.traderId.toLowerCase().includes(searchLower) ||
                t.nickname.toLowerCase().includes(searchLower)
            )
          : rawFallbackTraders;
        const finalTraders =
          incomingTraders.length > 0 ? incomingTraders : fallbackTraders;

        setRawTraders(finalTraders);
        setExchangeErrors(nextErrors);
        setFromCache(
          fallbackTraders.length > 0
            ? { ...(data.fromCache || {}), BINANCE: true }
            : data.fromCache || {}
        );
        setSearchMeta(data.searchMeta || null);
        if (finalTraders.length === 0 && (!data.success || hitBinanceRateLimit)) {
          const errText =
            data.error ||
            nextErrors.BINANCE ||
            nextErrors.OKX ||
            (hitBinanceRateLimit ? '币安公开接口限流冷却中，远程搜索未成功' : '');
          setErrorMsg(errText || null);
        } else {
          setErrorMsg(null);
        }

        // 仅在无交易所报错且非冷却/降级态时写入 5 分钟强缓存，避免缓存残缺列表
        const hasAnyError =
          Object.keys(nextErrors).length > 0 ||
          hitBinanceRateLimit ||
          Boolean(data.relayMeta?.fallbackToLocal);
        if (incomingTraders.length > 0 && !hasAnyError) {
          const nowTs = Date.now();
          clientSearchCache.set(cacheKey, {
            traders: incomingTraders,
            fromCache: data.fromCache || {},
            exchangeErrors: nextErrors,
            searchMeta: data.searchMeta || null,
            fetchedAt: nowTs,
            expiresAt: nowTs + CLIENT_SEARCH_CACHE_TTL_MS,
          });
        }
      } catch (err: any) {
        if (err?.name === 'AbortError' || requestId !== activeRequestIdRef.current) {
          return;
        }
        const msg = String(err?.message || '全网带单员雷达请求失败，请检查网络或代理设置');
        const isRl =
          err?.status === 429 ||
          Boolean(err?.payload?.binanceCooldown?.active) ||
          /90801003|429|频率限制|冷却/i.test(msg);
        if (isRl) {
          const until =
            Number(err?.payload?.binanceCooldown?.cooldownUntil) || Date.now() + 60_000;
          syncBinanceCooldown(until);
        }

        const rawFallback = getFallbackTradersForExchange(
          exchange,
          cacheKey,
          rawTradersRef.current
        );
        const fallback = isSearchSubmission
          ? rawFallback.filter(
              (t) =>
                t.traderId.toLowerCase().includes(searchLower) ||
                t.nickname.toLowerCase().includes(searchLower)
            )
          : rawFallback;
        if (fallback.length > 0 && (isRl || exchange === 'BINANCE' || exchange === 'ALL')) {
          setRawTraders(fallback);
          setFromCache({ BINANCE: true });
          setErrorMsg(null);
        } else {
          setErrorMsg(msg);
          setRawTraders([]);
        }
      } finally {
        if (requestId === activeRequestIdRef.current) {
          setSettledQueryKey(cacheKey);
          setLoading(false);
        }
      }
    },
    [
      isOpen,
      radarViewTab,
      exchange,
      submittedKeyword,
      period,
      syncBinanceCooldown,
      isCloudRelayActive,
      normalizedRelayUrl,
      relayConfig.accessToken,
    ]
  );

  useEffect(() => {
    void fetchTraders(false);
  }, [fetchTraders]);

  useEffect(() => {
    return () => {
      fetchAbortControllerRef.current?.abort();
    };
  }, []);

  const parsedSubmittedSearch = useMemo(
    () => parseClientSearchInput(submittedKeyword),
    [submittedKeyword]
  );
  const isActiveRemoteSearch = parsedSubmittedSearch.queryType !== 'NONE';

  const currentQueryKey = buildClientSearchCacheKey(
    exchange,
    period,
    submittedKeyword,
    isCloudRelayActive ? 'CLOUD_RELAY' : 'LOCAL_DIRECT',
    normalizedRelayUrl
  );
  const isSearchingPending =
    loading || (isActiveRemoteSearch && settledQueryKey !== currentQueryKey);

  const handleSubmitSearch = useCallback(() => {
    const trimmed = keyword.trim();
    const parsed = parseClientSearchInput(trimmed);
    const submitTerm = parsed.queryType === 'NONE' ? '' : trimmed;
    const willSwitchExchange = Boolean(
      (parsed.queryType === 'URL' || parsed.queryType === 'ID') &&
        parsed.resolvedExchange &&
        exchange !== 'ALL' &&
        exchange !== parsed.resolvedExchange
    );
    if (willSwitchExchange && parsed.resolvedExchange) {
      handleManualSelectExchange(parsed.resolvedExchange);
      if (submitTerm !== submittedKeyword) {
        setSubmittedKeyword(submitTerm);
      }
      return;
    }
    if (submitTerm === submittedKeyword) {
      void fetchTraders(true);
    } else {
      setSubmittedKeyword(submitTerm);
    }
  }, [keyword, submittedKeyword, exchange, fetchTraders, handleManualSelectExchange]);

  const handleClearSearch = useCallback(() => {
    setKeyword('');
    setSubmittedKeyword('');
    setSearchMeta(null);
  }, []);

  const fieldCoverage = useMemo(() => {
    const scoped =
      exchange === 'ALL'
        ? rawTraders
        : rawTraders.filter((t) => t.exchange === exchange);
    const total = scoped.length;
    let calmar = 0;
    let leverage = 0;
    let tradeCount = 0;
    let equity = 0;
    let copyCount = 0;
    let profitShare = 0;
    let minCopyAmount = 0;
    let quotaLimit = 0;
    let privateCount = 0;
    let partialMaskCount = 0;
    let runtimeHiddenCount = 0;

    for (const t of scoped) {
      const key = `${t.exchange}_${t.traderId}`;
      const hasCalmar =
        (typeof t.calmarRatio === 'number' && Number.isFinite(t.calmarRatio)) ||
        (typeof t.periodRoi === 'number' &&
          Number.isFinite(t.periodRoi) &&
          typeof t.maxDrawdown === 'number' &&
          Number.isFinite(t.maxDrawdown) &&
          t.maxDrawdown > 0);
      if (hasCalmar) calmar++;
      if (
        (typeof t.maxLeverage === 'number' && t.maxLeverage > 0) ||
        (runtimeMaxLeverageMap[key] ?? 0) > 0
      ) {
        leverage++;
      }
      if (typeof t.tradeCount === 'number' && t.tradeCount > 0) tradeCount++;
      if (typeof t.leadTraderEquity === 'number' && t.leadTraderEquity > 0) equity++;
      if (typeof t.copyTraderCount === 'number') copyCount++;
      if (typeof t.profitSharePct === 'number' && t.profitSharePct >= 0) profitShare++;
      if (typeof t.minCopyAmountUsd === 'number' && t.minCopyAmountUsd > 0) minCopyAmount++;
      if (Number(t.maxCopyTraderCount ?? 0) > 0) quotaLimit++;
      if (t.isPrivate === true) privateCount++;
      if (runtimePartialMaskMap[key]) partialMaskCount++;
      if (runtimePrivacyHiddenMap[key]) runtimeHiddenCount++;
    }

    return {
      total,
      calmar,
      leverage,
      tradeCount,
      equity,
      copyCount,
      profitShare,
      minCopyAmount,
      quotaLimit,
      privateCount,
      partialMaskCount,
      runtimeHiddenCount,
    };
  }, [rawTraders, exchange, runtimeMaxLeverageMap, runtimePartialMaskMap, runtimePrivacyHiddenMap]);

  const traders = useMemo(
    () =>
      filterAndSortLeadTraders(rawTraders, {
        exchange,
        keyword: submittedKeyword,
        onlyPublicPosition,
        onlyHiddenPosition,
        onlyNotFull,
        isMultiFilterEnabled,
        minLeadDays,
        maxDrawdownPct,
        minWinRatePct,
        minRoi30dPct,
        minAumUsd,
        minSharpe,
        onlyCopierProfitable,
        excludeSuspectedMartingale,
        minCalmar,
        minScoutScore,
        minEquityUsd,
        maxLeverageCap,
        minTradeActivity,
        minCopyTraderCount,
        maxProfitSharePct,
        positionTransparency,
        excludePrivatePortfolio,
        onlyHasQuotaSlots,
        minQuotaSlots,
        maxMinCopyAmountUsd,
        excludeHighDrawdownRisk,
        runtimeHiddenKeys: runtimePrivacyHiddenMap,
        runtimePartialMaskKeys: runtimePartialMaskMap,
        runtimeMaxLeverageMap,
        sortBy,
      }),
    [
      rawTraders,
      exchange,
      submittedKeyword,
      onlyPublicPosition,
      onlyHiddenPosition,
      onlyNotFull,
      isMultiFilterEnabled,
      minLeadDays,
      maxDrawdownPct,
      minWinRatePct,
      minRoi30dPct,
      minAumUsd,
      minSharpe,
      onlyCopierProfitable,
      excludeSuspectedMartingale,
      minCalmar,
      minScoutScore,
      minEquityUsd,
      maxLeverageCap,
      minTradeActivity,
      minCopyTraderCount,
      maxProfitSharePct,
      positionTransparency,
      excludePrivatePortfolio,
      onlyHasQuotaSlots,
      minQuotaSlots,
      maxMinCopyAmountUsd,
      excludeHighDrawdownRisk,
      runtimePrivacyHiddenMap,
      runtimePartialMaskMap,
      runtimeMaxLeverageMap,
      sortBy,
    ]
  );

  const handleCopyId = (traderId: string) => {
    navigator.clipboard?.writeText(traderId).catch(() => {});
    setCopiedId(traderId);
    setTimeout(() => setCopiedId((cur) => (cur === traderId ? null : cur)), 1500);
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-[10020] bg-slate-950/85 backdrop-blur-md flex items-center justify-center p-2.5 sm:p-3 animate-in fade-in duration-150">
      <div className="w-full max-w-[1440px] h-[94vh] max-h-[94vh] bg-slate-900 border border-slate-700/80 rounded-2xl shadow-2xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-4 py-2.5 bg-slate-950/80 border-b border-slate-800 flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center text-indigo-400 shrink-0">
              <Sparkles size={17} />
            </div>
            <div>
              <h2 className="text-sm sm:text-base font-black text-white tracking-tight flex items-center gap-2 flex-wrap leading-tight">
                全网带单员搜索雷达
                <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-indigo-500/15 text-indigo-300 border border-indigo-500/30">
                  OKX + BINANCE 量化严选引擎
                </span>
              </h2>
              <p className="text-[11px] text-slate-400 mt-0.5 leading-tight">
                自动核算真实回撤、跟单者盈亏与夏普比率，一键屏蔽短周期扛单号，绑定后直连侦察兵试跑
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-lg bg-slate-800/80 hover:bg-slate-700 text-slate-400 hover:text-white transition-colors"
            title="关闭带单员搜索雷达"
          >
            <X size={18} />
          </button>
        </div>

        {/* Sub-Tabs: 🔍 全网发现雷达 | ⭐ 我的收藏 (N) */}
        <div className="px-4 py-2 bg-slate-950/55 border-b border-slate-800 flex flex-wrap items-center justify-between gap-2.5 shrink-0">
          <div className="inline-flex p-0.5 rounded-xl bg-slate-950 border border-slate-800 gap-1">
            <button
              type="button"
              onClick={() => setRadarViewTab('DISCOVERY')}
              className={`px-3 py-1 rounded-lg text-xs font-black flex items-center gap-1.5 transition-all cursor-pointer ${
                radarViewTab === 'DISCOVERY'
                  ? 'bg-indigo-600 text-white shadow'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Search size={13} />
              🔍 全网发现雷达
            </button>
            <button
              type="button"
              onClick={() => setRadarViewTab('FAVORITES')}
              className={`px-3 py-1 rounded-lg text-xs font-black flex items-center gap-1.5 transition-all cursor-pointer ${
                radarViewTab === 'FAVORITES'
                  ? 'bg-amber-600 text-white shadow'
                  : 'text-slate-400 hover:text-amber-200'
              }`}
            >
              <Star
                size={13}
                className={
                  radarViewTab === 'FAVORITES'
                    ? 'fill-white text-white'
                    : favorites.length > 0
                      ? 'fill-amber-400 text-amber-400'
                      : 'text-slate-400'
                }
              />
              ⭐ 我的收藏 ({favorites.length})
            </button>
          </div>

          <div className="text-[11px] text-slate-400 flex items-center gap-2 flex-wrap">
            {(assignmentIntent?.mode === 'ADD' || assignmentIntent?.mode === 'SWITCH') && (
              <span className="px-2 py-0.5 rounded-md bg-cyan-500/15 border border-cyan-500/40 text-cyan-200 font-bold">
                {assignmentIntent.mode === 'ADD'
                  ? '➕ 同平台增加带单模式（选跨平台带单将触发冲突拦截）'
                  : '🔄 切换带单模式（将引导是否保留旧仓位至平仓）'}
              </span>
            )}
            <span className="hidden md:inline">
              {radarViewTab === 'DISCOVERY'
                ? '切换标签不清空已输入的搜索词与多条件筛选状态'
                : '观察池默认展示本地缓存快照（严禁自动批量请求），按需串行刷新防限流'}
            </span>
          </div>
        </div>

        {radarViewTab === 'DISCOVERY' ? (
          <>
            {/* Compact Filter Summary & Collapse Toggle Bar (always visible) */}
            <div className="px-4 py-1.5 bg-slate-950/75 border-b border-slate-800/90 flex flex-wrap items-center justify-between gap-2 text-[11px] shrink-0">
              <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                <span className="px-2 py-0.5 rounded-md bg-indigo-500/15 border border-indigo-500/35 text-indigo-200 font-bold">
                  {exchange === 'ALL' ? '全网联合' : exchange === 'OKX' ? '欧易 OKX' : '币安 Binance'}
                </span>
                <span className="px-2 py-0.5 rounded-md bg-cyan-500/15 border border-cyan-500/35 text-cyan-200 font-bold">
                  {getPeriodLabel(period)}
                </span>
                <span className="px-2 py-0.5 rounded-md bg-slate-900 border border-slate-700/80 text-slate-300 font-medium">
                  已启用 <strong className="text-indigo-300 font-mono">{totalEnabledConditionCount}</strong> 项筛选
                </span>
                <span className="px-2 py-0.5 rounded-md bg-slate-900 border border-slate-700/80 text-slate-300">
                  命中 <strong className="font-mono text-cyan-300">{traders.length}</strong> /{' '}
                  <span className="font-mono text-slate-400">{rawTraders.length}</span> 位
                </span>
                {submittedKeyword && (
                  <span className="px-2 py-0.5 rounded-md bg-amber-500/15 border border-amber-500/35 text-amber-200 truncate max-w-[180px]">
                    搜索：{submittedKeyword}
                  </span>
                )}
                {isSimNoThresholdActive && (
                  <span className="px-2 py-0.5 rounded-md bg-fuchsia-500/15 border border-fuchsia-400/40 text-fuchsia-200 font-bold">
                    🧪 模拟跟单·无门槛
                  </span>
                )}
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                {isFilterSectionCollapsed && (
                  <>
                    <button
                      type="button"
                      onClick={() => applyScenarioPreset('sim_no_threshold')}
                      title="一键放开带单天数、最大回撤、胜率、30日收益率、带单规模、夏普比率、跟单盈利、排除扛单与未满员限制，并保留「仅看公开持仓」便于全量模拟跟单观察"
                      className={`px-2 py-1 rounded-lg text-[11px] font-bold border transition-all cursor-pointer ${
                        isSimNoThresholdActive
                          ? 'bg-fuchsia-600/25 text-fuchsia-200 border-fuchsia-400/60'
                          : 'bg-slate-900 text-slate-300 border-slate-700 hover:border-fuchsia-500/50 hover:text-fuchsia-200'
                      }`}
                    >
                      🧪 模拟跟单·无门槛
                    </button>
                    <button
                      type="button"
                      onClick={() => void fetchTraders(true)}
                      disabled={loading || isBinanceCooldownActiveForCurrentView}
                      className="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-[11px] font-bold text-slate-200 flex items-center gap-1 border border-slate-700 disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
                    >
                      <RefreshCw size={11} className={loading ? 'animate-spin' : ''} />
                      {isBinanceCooldownActiveForCurrentView ? `${cooldownSecRemaining}s` : '刷新'}
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => setIsFilterSectionCollapsed((prev) => !prev)}
                  aria-expanded={!isFilterSectionCollapsed}
                  className="px-2.5 py-1 rounded-lg bg-indigo-600/20 hover:bg-indigo-600/35 border border-indigo-500/45 text-[11px] font-bold text-indigo-200 hover:text-white flex items-center gap-1 transition-all cursor-pointer"
                >
                  {isFilterSectionCollapsed ? (
                    <>
                      <ChevronDown size={13} />
                      展开筛选
                    </>
                  ) : (
                    <>
                      <ChevronUp size={13} />
                      收起筛选
                    </>
                  )}
                </button>
              </div>
            </div>

            {/* Smoothly Collapsible Tip Banner + Full Filter Toolbar */}
            <div
              aria-hidden={isFilterSectionCollapsed}
              className={`grid transition-[grid-template-rows,opacity] duration-200 ease-out shrink-0 ${
                isFilterSectionCollapsed
                  ? 'grid-rows-[0fr] opacity-0 pointer-events-none'
                  : 'grid-rows-[1fr] opacity-100'
              }`}
            >
              <div className="overflow-hidden min-h-0">
            {/* Beginner Plain-Chinese Tip Banner */}
            <div className="mx-4 mt-2 px-3.5 py-1.5 rounded-xl bg-emerald-950/35 border border-emerald-500/30 flex items-start gap-2">
              <CheckCircle2 size={14} className="text-emerald-400 shrink-0 mt-0.5" />
              <div className="text-[11px] text-emerald-100/90 leading-snug">
                <span className="font-bold text-emerald-300">小白防踩坑建议：</span>
                点击下方「✨ AI 智能严选」可自动筛除带单不足30天、回撤超15%、跟单者整体亏损与短周期100%胜率扛单账号；搭配「仅看公开持仓」，满员大佬也能 0 密钥模拟试跑！
              </div>
            </div>

            {/* Filter Toolbar */}
            <div className="px-4 py-2 border-b border-slate-800 space-y-2">
          {/* Row 1: Exchange + Search + Period + Sort + Refresh */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            {/* Exchange Tabs */}
            <div className="inline-flex p-1 rounded-xl bg-slate-950 border border-slate-800">
              {([
                { id: 'ALL', label: '全网联合' },
                { id: 'OKX', label: '欧易 OKX' },
                { id: 'BINANCE', label: '币安 Binance' },
              ] as const).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => handleManualSelectExchange(tab.id)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                    exchange === tab.id
                      ? 'bg-indigo-600 text-white shadow'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {/* Search Input + Explicit Remote Search Button */}
            <div className="flex-1 min-w-[260px] max-w-lg flex items-center gap-1.5">
              <div className="relative flex-1">
                <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
                <input
                  type="text"
                  value={keyword}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setKeyword(nextVal);
                    if (nextVal.trim() === '' && submittedKeyword !== '') {
                      setSubmittedKeyword('');
                      setSearchMeta(null);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleSubmitSearch();
                    }
                  }}
                  placeholder="输入昵称、ID 或直接粘贴币安/欧易主页链接，按回车全网直搜..."
                  className="w-full pl-9 pr-7 py-1.5 rounded-xl bg-slate-950 border border-slate-700/80 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
                />
                {keyword && (
                  <button
                    type="button"
                    onClick={handleClearSearch}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-500 hover:text-white p-0.5 cursor-pointer"
                    title="清空搜索并恢复默认榜单"
                  >
                    <X size={13} />
                  </button>
                )}
              </div>
              <button
                type="button"
                onClick={handleSubmitSearch}
                disabled={
                  (loading && isActiveRemoteSearch && keyword.trim() === submittedKeyword) ||
                  (isBinanceCooldownActiveForCurrentView && exchange === 'BINANCE')
                }
                title={
                  isBinanceCooldownActiveForCurrentView && exchange === 'BINANCE'
                    ? `币安公开接口冷却中（剩余 ${cooldownSecRemaining}s），可切换至「全网联合 / 欧易 OKX」或等待倒计时结束`
                    : '执行远程搜索'
                }
                className="px-3.5 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-xs font-bold text-white flex items-center gap-1.5 border border-indigo-400/50 shadow shrink-0 disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed transition-colors"
              >
                <Search size={13} />
                {isBinanceCooldownActiveForCurrentView && exchange === 'BINANCE'
                  ? `冷却 ${cooldownSecRemaining}s`
                  : loading && isActiveRemoteSearch && keyword.trim() === submittedKeyword
                    ? '搜索中...'
                    : '搜索'}
              </button>
            </div>

            {/* Period Switch (7D / 30D / 90D / 180D) */}
            <div className="inline-flex p-1 rounded-xl bg-slate-950 border border-slate-800">
              {([
                { id: '7D', label: '7日' },
                { id: '30D', label: '30日' },
                { id: '90D', label: '90日' },
                { id: '180D', label: '180日' },
              ] as const).map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setPeriod(p.id)}
                  className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-all ${
                    period === p.id
                      ? 'bg-cyan-600 text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>

            {/* Sort Selector */}
            <div className="flex items-center gap-1.5">
              <span className="text-[11px] text-slate-400">排序:</span>
              <select
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as RadarSortBy)}
                className="px-2.5 py-1.5 rounded-xl bg-slate-950 border border-slate-700/80 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
              >
                <option value="scoutScore">综合评分 (Scout Score)</option>
                <option value="periodRoi">当前周期收益率从高到低</option>
                <option value="sharpeRatio">夏普比率从高到低</option>
                <option value="calmarRatio">收益回撤比从高到低</option>
                <option value="copyTraderPnl">跟单者总盈利从高到低</option>
                <option value="aum">带单规模从高到低</option>
                <option value="winRate">胜率从高到低</option>
                <option value="maxDrawdown">低回撤优先</option>
                <option value="leadDays">带单天数从长到短</option>
              </select>
            </div>

            <button
              type="button"
              onClick={() => void fetchTraders(true)}
              disabled={loading || isBinanceCooldownActiveForCurrentView}
              title={
                isBinanceCooldownActiveForCurrentView
                  ? `币安公开接口冷却中（剩余 ${cooldownSecRemaining}s），防止重复点击延长封禁`
                  : '强制刷新最新榜单'
              }
              className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-bold text-slate-200 flex items-center gap-1.5 border border-slate-700 disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
            >
              <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
              {isBinanceCooldownActiveForCurrentView
                ? `冷却中 ${cooldownSecRemaining}s`
                : '刷新榜单'}
            </button>
          </div>

          {/* Row 2: Prominent Lazy Quick Zone (✨ AI 智能严选 + 3 Scenario Presets) */}
          <div className="flex flex-wrap items-center justify-between gap-2.5 p-2.5 rounded-xl bg-slate-950/90 border border-indigo-500/25">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleToggleSmartAiFilter}
                title="自动同步填充：带单≥30天、最大回撤≤15%、跟单者正盈利、排除疑似扛单；可在下方继续增减条件"
                className={`px-3.5 py-1.5 rounded-xl text-xs font-black flex items-center gap-1.5 transition-all border ${
                  smartAiFilter && isMultiFilterEnabled
                    ? 'bg-gradient-to-r from-indigo-600 via-violet-600 to-cyan-600 text-white border-cyan-400/60 shadow-lg shadow-indigo-950/70'
                    : 'bg-slate-900 text-indigo-200 border-indigo-500/40 hover:border-indigo-400 hover:bg-indigo-950/50'
                }`}
              >
                <Sparkles size={14} className={smartAiFilter && isMultiFilterEnabled ? 'text-amber-300' : 'text-indigo-400'} />
                ✨ AI 智能严选
                <span
                  className={`text-[10px] px-1.5 py-0.5 rounded font-bold ${
                    smartAiFilter && isMultiFilterEnabled ? 'bg-white/20 text-white' : 'bg-indigo-500/15 text-indigo-300'
                  }`}
                >
                  {smartAiFilter ? (isMultiFilterEnabled ? '已开启' : '已暂停') : '一键排雷'}
                </span>
              </button>

              <span className="text-[11px] text-slate-500 hidden sm:inline">| 懒人场景直选：</span>

              <button
                type="button"
                onClick={() => applyScenarioPreset('steady')}
                className={`px-2.5 py-1.5 rounded-lg text-xs font-bold border transition-all ${
                  activePreset === 'steady' && isMultiFilterEnabled
                    ? 'bg-emerald-600/25 text-emerald-200 border-emerald-400/60'
                    : 'bg-slate-900/90 text-slate-300 border-slate-700 hover:border-emerald-500/50 hover:text-emerald-200'
                }`}
              >
                🛡️ 稳健低回撤
              </button>

              <button
                type="button"
                onClick={() => applyScenarioPreset('copier_profit')}
                className={`px-2.5 py-1.5 rounded-lg text-xs font-bold border transition-all ${
                  activePreset === 'copier_profit' && isMultiFilterEnabled
                    ? 'bg-amber-600/25 text-amber-200 border-amber-400/60'
                    : 'bg-slate-900/90 text-slate-300 border-slate-700 hover:border-amber-500/50 hover:text-amber-200'
                }`}
              >
                💰 跟单者最赚钱
              </button>

              <button
                type="button"
                onClick={() => applyScenarioPreset('veteran_180d')}
                className={`px-2.5 py-1.5 rounded-lg text-xs font-bold border transition-all ${
                  activePreset === 'veteran_180d' && isMultiFilterEnabled
                    ? 'bg-cyan-600/25 text-cyan-200 border-cyan-400/60'
                    : 'bg-slate-900/90 text-slate-300 border-slate-700 hover:border-cyan-500/50 hover:text-cyan-200'
                }`}
              >
                🏛️ 半年老将
              </button>

              <button
                type="button"
                onClick={() => applyScenarioPreset('sim_no_threshold')}
                title="一键放开带单天数、最大回撤、胜率、30日收益率、带单规模、夏普比率、跟单盈利、排除扛单与未满员限制，并保留「仅看公开持仓」便于全量模拟跟单观察"
                className={`px-2.5 py-1.5 rounded-lg text-xs font-bold border transition-all cursor-pointer ${
                  isSimNoThresholdActive
                    ? 'bg-fuchsia-600/25 text-fuchsia-200 border-fuchsia-400/60'
                    : 'bg-slate-900/90 text-slate-300 border-slate-700 hover:border-fuchsia-500/50 hover:text-fuchsia-200'
                }`}
              >
                🧪 模拟跟单·无门槛
              </button>
            </div>

            <div className="flex items-center gap-2">
              <span className="px-2 py-0.5 rounded-md bg-indigo-500/15 border border-indigo-500/35 text-indigo-300 text-[11px] font-bold">
                已启用 {totalEnabledConditionCount} 个条件
              </span>
              <button
                type="button"
                onClick={resetAllFilters}
                className="px-2.5 py-1 rounded-lg text-[11px] font-bold text-slate-300 hover:text-white bg-slate-900 hover:bg-slate-800 border border-slate-700/80 flex items-center gap-1 cursor-pointer"
              >
                <RotateCcw size={11} />
                重置筛选
              </button>
            </div>
          </div>

          {/* Row 3: Quick Checkboxes + Multi-Condition Bar Toggle + Live Hit Count */}
          <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="flex flex-wrap items-center gap-4">
              <label className="inline-flex items-center gap-2 cursor-pointer select-none text-slate-200">
                <input
                  type="checkbox"
                  checked={onlyPublicPosition}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setOnlyPublicPosition(checked);
                    if (checked) {
                      setOnlyHiddenPosition(false);
                    }
                  }}
                  className="rounded border-slate-600 bg-slate-950 text-emerald-500 focus:ring-emerald-500"
                />
                <span className="font-semibold text-emerald-300">
                  仅看公开持仓（免跟单·免API直连）
                </span>
                <span
                  className="text-slate-500 hover:text-slate-300"
                  title="公开持仓带单员会直接暴露当前持仓，无需任何 API 密钥或跟单名额即可实时监听"
                >
                  <HelpCircle size={13} />
                </span>
              </label>

              <label className="inline-flex items-center gap-2 cursor-pointer select-none text-slate-200">
                <input
                  type="checkbox"
                  checked={onlyHiddenPosition}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setOnlyHiddenPosition(checked);
                    if (checked) {
                      setOnlyPublicPosition(false);
                    }
                  }}
                  className="rounded border-slate-600 bg-slate-950 text-amber-500 focus:ring-amber-500"
                />
                <span className="font-semibold text-amber-300">
                  仅看不公开持仓（需小号只读）
                </span>
                <span
                  className="text-slate-500 hover:text-slate-300"
                  title="隐藏持仓带单员不公开实时仓位，需绑定对应交易所小号只读 API 才能监听跟单"
                >
                  <HelpCircle size={13} />
                </span>
              </label>

              <label className="inline-flex items-center gap-2 cursor-pointer select-none text-slate-300">
                <input
                  type="checkbox"
                  checked={onlyNotFull}
                  onChange={(e) => setOnlyNotFull(e.target.checked)}
                  className="rounded border-slate-600 bg-slate-950 text-indigo-500 focus:ring-indigo-500"
                />
                <span>仅看未满员</span>
              </label>

              <div
                className={`inline-flex items-center rounded-lg border text-xs font-bold transition-all ${
                  isMultiFilterEnabled
                    ? 'bg-indigo-500/15 border-indigo-500/50 text-indigo-200 shadow-sm shadow-indigo-950/40'
                    : 'bg-slate-900/75 border-slate-800 text-slate-500'
                }`}
              >
                <button
                  type="button"
                  role="switch"
                  aria-checked={isMultiFilterEnabled}
                  aria-label="启用或停用多条件组合筛选"
                  onClick={(e) => {
                    e.stopPropagation();
                    setIsMultiFilterEnabled((prev) => !prev);
                  }}
                  title={
                    isMultiFilterEnabled
                      ? '点击暂停多条件组合筛选（保留已配置的条件参数）'
                      : '点击开启多条件组合筛选'
                  }
                  className="inline-flex items-center pl-2 pr-1.5 py-1 cursor-pointer select-none"
                >
                  <span
                    className={`relative inline-flex h-4 w-7 items-center rounded-full transition-colors ${
                      isMultiFilterEnabled ? 'bg-emerald-500' : 'bg-slate-700'
                    }`}
                  >
                    <span
                      className={`inline-block h-3 w-3 transform rounded-full bg-white shadow transition-transform ${
                        isMultiFilterEnabled ? 'translate-x-3.5' : 'translate-x-0.5'
                      }`}
                    />
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => setShowAdvancedDrawer((prev) => !prev)}
                  className={`inline-flex items-center gap-1.5 pl-1 pr-2.5 py-1 cursor-pointer transition-colors ${
                    isMultiFilterEnabled
                      ? 'text-indigo-200 hover:text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <SlidersHorizontal size={12} className={isMultiFilterEnabled ? 'text-indigo-300' : 'text-slate-500'} />
                  <span>🎛️ 多条件组合筛选</span>
                  {isMultiFilterEnabled ? (
                    activeMultiBarCount > 0 && (
                      <span className="px-1.5 py-0.2 rounded-full bg-indigo-500 text-white text-[10px]">
                        {activeMultiBarCount}
                      </span>
                    )
                  ) : (
                    <span className="px-1.5 py-0.2 rounded-full bg-slate-800 text-slate-400 border border-slate-700 text-[10px]">
                      {activeMultiBarCount > 0 ? `${activeMultiBarCount}·已关闭` : '已关闭'}
                    </span>
                  )}
                  {showAdvancedDrawer ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                </button>
              </div>
            </div>

            <div className="flex items-center gap-2.5 text-[11px] text-slate-400">
              <span>
                实时命中{' '}
                <strong className="font-mono text-cyan-300">{traders.length}</strong> /{' '}
                <span className="font-mono text-slate-300">{rawTraders.length}</span> 位带单员
              </span>
              {relayStatusMeta?.usedRelay && (
                <span className="px-2 py-0.5 rounded bg-indigo-500/15 border border-indigo-500/35 text-indigo-300 font-semibold">
                  🌐 云端加速中
                  {typeof relayStatusMeta.latencyMs === 'number'
                    ? ` (${relayStatusMeta.latencyMs}ms)`
                    : ''}
                </span>
              )}
              {(fromCache.OKX || fromCache.BINANCE) && (
                <span className="px-2 py-0.5 rounded bg-slate-800 text-slate-400">
                  5分钟防限流缓存命中
                </span>
              )}
            </div>
          </div>

          {/* Multi-Condition AND Filter Bar */}
          {showAdvancedDrawer && (
            <div
              className={`p-3 rounded-xl border space-y-2.5 text-xs animate-in fade-in duration-150 transition-colors ${
                isMultiFilterEnabled
                  ? 'bg-slate-950/95 border-indigo-500/35'
                  : 'bg-slate-950/75 border-slate-800/90'
              }`}
            >
              {/* Drawer Top Master Switch */}
              <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-800/80">
                <div className="flex items-center gap-2.5">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={isMultiFilterEnabled}
                    onClick={() => setIsMultiFilterEnabled((prev) => !prev)}
                    className="inline-flex items-center gap-2 cursor-pointer select-none group"
                  >
                    <span
                      className={`relative inline-flex h-4 w-8 items-center rounded-full transition-colors ${
                        isMultiFilterEnabled ? 'bg-emerald-500' : 'bg-slate-700 group-hover:bg-slate-600'
                      }`}
                    >
                      <span
                        className={`inline-block h-3 w-3 transform rounded-full bg-white shadow transition-transform ${
                          isMultiFilterEnabled ? 'translate-x-4.5' : 'translate-x-0.5'
                        }`}
                      />
                    </span>
                    <span
                      className={`text-xs font-bold ${
                        isMultiFilterEnabled ? 'text-emerald-300' : 'text-slate-400'
                      }`}
                    >
                      启用组合筛选
                    </span>
                  </button>
                  <span
                    className={`text-[10px] px-2 py-0.5 rounded border font-semibold ${
                      isMultiFilterEnabled
                        ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
                        : 'bg-slate-900 text-slate-400 border-slate-700'
                    }`}
                  >
                    {isMultiFilterEnabled
                      ? '已开启 · 实时取交集过滤'
                      : '已关闭 · 跳过组合过滤（已设参数保留）'}
                  </span>
                </div>
                <span className="text-[11px] text-slate-500">
                  {activeMultiBarCount > 0
                    ? `已配置 ${activeMultiBarCount} 项条件${!isMultiFilterEnabled ? '（修改任意条件将自动开启）' : ''}`
                    : '选择任意条件后自动开启组合筛选'}
                </span>
              </div>

              <div
                className={`grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5 transition-opacity ${
                  isMultiFilterEnabled ? 'opacity-100' : 'opacity-65'
                }`}
              >
                {/* 1. 最小带单天数 */}
                <div className="p-2 rounded-lg bg-slate-900/70 border border-slate-800/80 space-y-1.5">
                  <div className="text-[11px] text-slate-400 font-semibold">最小带单天数</div>
                  <div className="flex flex-wrap items-center gap-1">
                    {[
                      { label: '不限', val: 0 },
                      { label: '≥30天', val: 30 },
                      { label: '≥90天', val: 90 },
                      { label: '≥180天', val: 180 },
                    ].map((opt) => (
                      <button
                        key={opt.val}
                        type="button"
                        onClick={() => {
                          setMinLeadDays(opt.val);
                          setActivePreset(null);
                          setIsMultiFilterEnabled(true);
                        }}
                        className={`px-2 py-0.5 rounded text-[11px] font-semibold border cursor-pointer transition-colors ${
                          minLeadDays === opt.val
                            ? 'bg-indigo-600 text-white border-indigo-400'
                            : 'bg-slate-950 text-slate-300 border-slate-700 hover:border-slate-500'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                    <input
                      type="number"
                      min={0}
                      value={minLeadDays > 0 ? minLeadDays : ''}
                      onChange={(e) => {
                        const raw = e.target.value;
                        const num = raw === '' ? 0 : Math.max(0, Math.floor(Number(raw) || 0));
                        setMinLeadDays(num);
                        setActivePreset(null);
                        setIsMultiFilterEnabled(true);
                      }}
                      placeholder="自定义天"
                      className="w-20 px-2 py-0.5 rounded bg-slate-950 border border-slate-700 text-[11px] font-mono text-white focus:outline-none focus:border-indigo-500"
                    />
                  </div>
                </div>

                {/* 2. 最大回撤上限 */}
                <div className="p-2 rounded-lg bg-slate-900/70 border border-slate-800/80 space-y-1.5">
                  <div className="text-[11px] text-slate-400 font-semibold">最大回撤上限</div>
                  <div className="flex flex-wrap items-center gap-1">
                    {[
                      { label: '不限', val: 0 },
                      { label: '≤10%', val: 10 },
                      { label: '≤20%', val: 20 },
                      { label: '≤30%', val: 30 },
                    ].map((opt) => (
                      <button
                        key={opt.val}
                        type="button"
                        onClick={() => {
                          setMaxDrawdownPct(opt.val);
                          setActivePreset(null);
                          setIsMultiFilterEnabled(true);
                        }}
                        className={`px-2 py-0.5 rounded text-[11px] font-semibold border cursor-pointer transition-colors ${
                          maxDrawdownPct === opt.val
                            ? 'bg-emerald-600 text-white border-emerald-400'
                            : 'bg-slate-950 text-slate-300 border-slate-700 hover:border-slate-500'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                    <input
                      type="number"
                      min={0}
                      max={100}
                      step="0.5"
                      value={maxDrawdownPct > 0 ? maxDrawdownPct : ''}
                      onChange={(e) => {
                        const raw = e.target.value;
                        const num =
                          raw === ''
                            ? 0
                            : Math.max(0, Math.min(100, Number(raw) || 0));
                        setMaxDrawdownPct(num);
                        setActivePreset(null);
                        setIsMultiFilterEnabled(true);
                      }}
                      placeholder="自定义%"
                      className="w-20 px-2 py-0.5 rounded bg-slate-950 border border-slate-700 text-[11px] font-mono text-white focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                </div>

                {/* 3. 最低胜率 */}
                <div className="p-2 rounded-lg bg-slate-900/70 border border-slate-800/80 space-y-1.5">
                  <div className="text-[11px] text-slate-400 font-semibold">最低胜率</div>
                  <div className="flex flex-wrap items-center gap-1">
                    {[
                      { label: '不限', val: 0 },
                      { label: '≥60%', val: 60 },
                      { label: '≥75%', val: 75 },
                      { label: '≥85%', val: 85 },
                    ].map((opt) => (
                      <button
                        key={opt.val}
                        type="button"
                        onClick={() => {
                          setMinWinRatePct(opt.val);
                          setActivePreset(null);
                          setIsMultiFilterEnabled(true);
                        }}
                        className={`px-2 py-0.5 rounded text-[11px] font-semibold border cursor-pointer transition-colors ${
                          minWinRatePct === opt.val
                            ? 'bg-cyan-600 text-white border-cyan-400'
                            : 'bg-slate-950 text-slate-300 border-slate-700 hover:border-slate-500'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* 4. 最低 30 日收益率 */}
                <div className="p-2 rounded-lg bg-slate-900/70 border border-slate-800/80 space-y-1.5">
                  <div className="text-[11px] text-slate-400 font-semibold">最低 30 日收益率</div>
                  <div className="flex flex-wrap items-center gap-1">
                    {[
                      { label: '不限', val: 0 },
                      { label: '≥20%', val: 20 },
                      { label: '≥50%', val: 50 },
                      { label: '≥100%', val: 100 },
                    ].map((opt) => (
                      <button
                        key={opt.val}
                        type="button"
                        onClick={() => {
                          setMinRoi30dPct(opt.val);
                          setActivePreset(null);
                          setIsMultiFilterEnabled(true);
                        }}
                        className={`px-2 py-0.5 rounded text-[11px] font-semibold border cursor-pointer transition-colors ${
                          minRoi30dPct === opt.val
                            ? 'bg-indigo-600 text-white border-indigo-400'
                            : 'bg-slate-950 text-slate-300 border-slate-700 hover:border-slate-500'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* 5. 最小自有资金/带单规模 */}
                <div className="p-2 rounded-lg bg-slate-900/70 border border-slate-800/80 space-y-1.5">
                  <div className="text-[11px] text-slate-400 font-semibold">
                    最小自有资金 / 带单规模
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    {[
                      { label: '不限', val: 0 },
                      { label: '≥$5K', val: 5000 },
                      { label: '≥$20K', val: 20000 },
                      { label: '≥$100K', val: 100000 },
                    ].map((opt) => (
                      <button
                        key={opt.val}
                        type="button"
                        onClick={() => {
                          setMinAumUsd(opt.val);
                          setActivePreset(null);
                          setIsMultiFilterEnabled(true);
                        }}
                        className={`px-2 py-0.5 rounded text-[11px] font-semibold border cursor-pointer transition-colors ${
                          minAumUsd === opt.val
                            ? 'bg-amber-600 text-white border-amber-400'
                            : 'bg-slate-950 text-slate-300 border-slate-700 hover:border-slate-500'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* 6. 仅看跟单者正盈利 + 辅助风控 */}
                <div className="p-2 rounded-lg bg-slate-900/70 border border-slate-800/80 flex flex-col justify-center gap-1.5">
                  <label className="inline-flex items-center gap-2 cursor-pointer select-none text-slate-200 font-semibold">
                    <input
                      type="checkbox"
                      checked={onlyCopierProfitable}
                      onChange={(e) => {
                        setOnlyCopierProfitable(e.target.checked);
                        setActivePreset(null);
                        setIsMultiFilterEnabled(true);
                      }}
                      className="rounded border-slate-600 bg-slate-950 text-emerald-500 focus:ring-emerald-500"
                    />
                    <span className="text-emerald-300">仅看跟单者正盈利 (copierPnl &gt; 0)</span>
                  </label>

                  <div className="flex flex-wrap items-center gap-3">
                    <label className="inline-flex items-center gap-1.5 cursor-pointer select-none text-slate-300 text-[11px]">
                      <input
                        type="checkbox"
                        checked={excludeSuspectedMartingale}
                        onChange={(e) => {
                          setExcludeSuspectedMartingale(e.target.checked);
                          setActivePreset(null);
                          setIsMultiFilterEnabled(true);
                        }}
                        className="rounded border-slate-600 bg-slate-950 text-indigo-500 focus:ring-indigo-500"
                      />
                      <span>排除疑似扛单</span>
                    </label>

                    <select
                      value={minSharpe === undefined ? '' : String(minSharpe)}
                      onChange={(e) => {
                        setMinSharpe(e.target.value === '' ? undefined : Number(e.target.value));
                        setActivePreset(null);
                        setIsMultiFilterEnabled(true);
                      }}
                      className="px-2 py-0.5 rounded bg-slate-950 border border-slate-700 text-[11px] text-slate-300 focus:outline-none focus:border-indigo-500"
                      title="最低夏普比率"
                    >
                      <option value="">夏普不限</option>
                      <option value="1">夏普 ≥ 1.0</option>
                      <option value="1.5">夏普 ≥ 1.5</option>
                      <option value="2">夏普 ≥ 2.0</option>
                    </select>
                  </div>
                </div>
              </div>

              {/* 进阶量化硬指标 & 欧易/币安特色条件（缺失值安全放行不误杀） */}
              <div
                className={`pt-2 border-t border-slate-800/80 space-y-2 transition-opacity ${
                  isMultiFilterEnabled ? 'opacity-100' : 'opacity-65'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2 text-[10.5px] text-slate-400">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-bold text-indigo-300">
                      进阶量化指标 ·{' '}
                      {exchange === 'OKX'
                        ? '欧易 OKX 适配模式'
                        : exchange === 'BINANCE'
                          ? '币安 Binance 适配模式'
                          : '欧易 OKX / 币安 Binance 双平台适配'}
                    </span>
                    <span
                      className={`px-1.5 py-0.5 rounded border text-[10px] font-semibold ${
                        exchange === 'OKX'
                          ? 'bg-sky-500/15 text-sky-300 border-sky-500/35'
                          : exchange === 'BINANCE'
                            ? 'bg-amber-500/15 text-amber-300 border-amber-500/35'
                            : 'bg-slate-900 text-slate-300 border-slate-700'
                      }`}
                    >
                      {exchange === 'OKX'
                        ? '重点适配：部分隐藏持仓识别 / 分润 / 自有资金 / 名额余量'
                        : exchange === 'BINANCE'
                          ? '重点适配：PRIVATE 私域排除 / 跟单盈利 / 夏普与杠杆上限'
                          : '双平台字段差异自动兼容 · 缺失字段不误杀'}
                    </span>
                  </div>
                  <span className="text-slate-500">
                    {fieldCoverage.total > 0
                      ? `当前样本 ${fieldCoverage.total} 位（缺失字段自动放行，悬停可查数据来源）`
                      : '缺失字段自动安全放行，不因上游未返回个别指标而误杀候选'}
                  </span>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2">
                  {/* 7. 收益回撤比 (ROI / MDD / Calmar) + 综合评分 */}
                  <div className="p-2 rounded-lg bg-slate-900/70 border border-slate-800/80 space-y-1.5">
                    <div className="flex items-center justify-between gap-1 text-[11px] text-slate-400 font-semibold">
                      <span>最低收益回撤比 / 综合评分</span>
                      {fieldCoverage.total > 0 && (
                        <span
                          className="text-[10px] font-mono text-slate-500"
                          title="优先读取上游 calmarRatio，缺失时按周期收益率 / 最大回撤 (ROI / MDD) 自动计算；回撤为 0 或缺失时安全放行"
                        >
                          回撤比 {fieldCoverage.calmar}/{fieldCoverage.total}
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <select
                        value={minCalmar === undefined ? '' : String(minCalmar)}
                        onChange={(e) => {
                          setMinCalmar(e.target.value === '' ? undefined : Number(e.target.value));
                          setActivePreset(null);
                          setIsMultiFilterEnabled(true);
                        }}
                        className="px-2 py-0.5 rounded bg-slate-950 border border-slate-700 text-[11px] text-slate-200 focus:outline-none focus:border-cyan-500"
                        title={`收益回撤比（优先使用上游 calmarRatio，缺失时按 periodRoi / maxDrawdown 自动兜底计算；回撤为 0 或缺失时安全放行）。当前覆盖：${fieldCoverage.calmar}/${fieldCoverage.total}`}
                      >
                        <option value="">回撤比不限</option>
                        <option value="1">回撤比 ≥ 1.0</option>
                        <option value="2">回撤比 ≥ 2.0</option>
                        <option value="3">回撤比 ≥ 3.0</option>
                        <option value="5">回撤比 ≥ 5.0</option>
                      </select>

                      <select
                        value={minScoutScore > 0 ? String(minScoutScore) : ''}
                        onChange={(e) => {
                          setMinScoutScore(e.target.value === '' ? 0 : Number(e.target.value));
                          setActivePreset(null);
                          setIsMultiFilterEnabled(true);
                        }}
                        className="px-2 py-0.5 rounded bg-slate-950 border border-slate-700 text-[11px] text-slate-200 focus:outline-none focus:border-indigo-500"
                        title="最低 Scout Score 综合评分（由收益率、回撤、胜率、规模、带单时长、公开性、跟单盈亏与夏普综合计算，全样本可用）"
                      >
                        <option value="">评分不限</option>
                        <option value="50">评分 ≥ 50</option>
                        <option value="65">评分 ≥ 65</option>
                        <option value="75">评分 ≥ 75</option>
                        <option value="85">评分 ≥ 85</option>
                      </select>
                    </div>
                  </div>

                  {/* 8. 最大杠杆上限 + 近期活跃度 */}
                  <div className="p-2 rounded-lg bg-slate-900/70 border border-slate-800/80 space-y-1.5">
                    <div className="flex items-center justify-between gap-1 text-[11px] text-slate-400 font-semibold">
                      <span>杠杆上限 / 近期活跃度</span>
                      {fieldCoverage.total > 0 && (
                        <span
                          className="text-[10px] font-mono text-slate-500"
                          title="杠杆结合上游字段与展开实时持仓后探测到的最高杠杆；活跃度来源于 tradeCount/orderNum/closeOrderCount；缺失均安全放行"
                        >
                          杠{fieldCoverage.leverage} · 活{fieldCoverage.tradeCount}/{fieldCoverage.total}
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <select
                        value={maxLeverageCap > 0 ? String(maxLeverageCap) : ''}
                        onChange={(e) => {
                          setMaxLeverageCap(e.target.value === '' ? 0 : Number(e.target.value));
                          setActivePreset(null);
                          setIsMultiFilterEnabled(true);
                        }}
                        className="px-2 py-0.5 rounded bg-slate-950 border border-slate-700 text-[11px] text-slate-200 focus:outline-none focus:border-amber-500"
                        title={`结合上游杠杆字段（OKX maxLever / Binance maxLeverage）与点击「查看当前持仓」后实时探测到的最高杠杆判定；缺失时安全放行。当前覆盖：${fieldCoverage.leverage}/${fieldCoverage.total}`}
                      >
                        <option value="">杠杆不限</option>
                        <option value="5">杠杆 ≤ 5x</option>
                        <option value="10">杠杆 ≤ 10x</option>
                        <option value="20">杠杆 ≤ 20x</option>
                        <option value="50">杠杆 ≤ 50x</option>
                      </select>

                      <select
                        value={minTradeActivity > 0 ? String(minTradeActivity) : ''}
                        onChange={(e) => {
                          setMinTradeActivity(e.target.value === '' ? 0 : Number(e.target.value));
                          setActivePreset(null);
                          setIsMultiFilterEnabled(true);
                        }}
                        className="px-2 py-0.5 rounded bg-slate-950 border border-slate-700 text-[11px] text-slate-200 focus:outline-none focus:border-emerald-500"
                        title={`基于上游返回的交易/平仓订单数（OKX stats.tradeCount / tradeNum / orderNum；Binance totalTradeCount / closeOrderCount），缺失时安全放行。当前覆盖：${fieldCoverage.tradeCount}/${fieldCoverage.total}`}
                      >
                        <option value="">活跃度不限</option>
                        <option value="10">订单 ≥ 10</option>
                        <option value="30">订单 ≥ 30</option>
                        <option value="50">订单 ≥ 50</option>
                        <option value="100">订单 ≥ 100</option>
                      </select>
                    </div>
                  </div>

                  {/* 9. 自有资金 + 跟单人数 + 分润 + 跟单门槛 */}
                  <div className="p-2 rounded-lg bg-slate-900/70 border border-slate-800/80 space-y-1.5">
                    <div className="flex items-center justify-between gap-1 text-[11px] text-slate-400 font-semibold">
                      <span>自有资金 / 跟单规模 / 分润 / 门槛</span>
                      {fieldCoverage.total > 0 && (
                        <span
                          className="text-[10px] font-mono text-slate-500"
                          title={`当前平台样本覆盖 — 自有资金:${fieldCoverage.equity}/${fieldCoverage.total} · 跟单人数:${fieldCoverage.copyCount}/${fieldCoverage.total} · 分润:${fieldCoverage.profitShare}/${fieldCoverage.total} · 门槛:${fieldCoverage.minCopyAmount}/${fieldCoverage.total}（缺失自动放行）`}
                        >
                          资{fieldCoverage.equity}·分{fieldCoverage.profitShare}·门{fieldCoverage.minCopyAmount}
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <select
                        value={minEquityUsd > 0 ? String(minEquityUsd) : ''}
                        onChange={(e) => {
                          setMinEquityUsd(e.target.value === '' ? 0 : Number(e.target.value));
                          setActivePreset(null);
                          setIsMultiFilterEnabled(true);
                        }}
                        className="px-2 py-0.5 rounded bg-slate-950 border border-slate-700 text-[11px] text-slate-200 focus:outline-none focus:border-amber-500"
                        title={`带单员自有保证金余额下限（OKX investAmt/stats；Binance marginBalance，独立于总 AUM）；缺失时安全放行。当前覆盖：${fieldCoverage.equity}/${fieldCoverage.total}`}
                      >
                        <option value="">自有资金不限</option>
                        <option value="1000">自有 ≥ $1K</option>
                        <option value="5000">自有 ≥ $5K</option>
                        <option value="20000">自有 ≥ $20K</option>
                      </select>

                      <select
                        value={minCopyTraderCount > 0 ? String(minCopyTraderCount) : ''}
                        onChange={(e) => {
                          setMinCopyTraderCount(e.target.value === '' ? 0 : Number(e.target.value));
                          setActivePreset(null);
                          setIsMultiFilterEnabled(true);
                        }}
                        className="px-2 py-0.5 rounded bg-slate-950 border border-slate-700 text-[11px] text-slate-200 focus:outline-none focus:border-cyan-500"
                        title={`最低当前跟单人数（OKX copyTraderNum / Binance currentCopyCount），缺失时安全放行。当前覆盖：${fieldCoverage.copyCount}/${fieldCoverage.total}`}
                      >
                        <option value="">跟单人数不限</option>
                        <option value="10">跟单 ≥ 10人</option>
                        <option value="50">跟单 ≥ 50人</option>
                        <option value="100">跟单 ≥ 100人</option>
                        <option value="300">跟单 ≥ 300人</option>
                      </select>

                      <select
                        value={maxProfitSharePct > 0 ? String(maxProfitSharePct) : ''}
                        onChange={(e) => {
                          setMaxProfitSharePct(e.target.value === '' ? 0 : Number(e.target.value));
                          setActivePreset(null);
                          setIsMultiFilterEnabled(true);
                        }}
                        className="px-2 py-0.5 rounded bg-slate-950 border border-slate-700 text-[11px] text-slate-200 focus:outline-none focus:border-indigo-500"
                        title={`最高分润比例上限（OKX profitSharingRatio / Binance profitSharingRate），缺失时安全放行。当前覆盖：${fieldCoverage.profitShare}/${fieldCoverage.total}`}
                      >
                        <option value="">分润不限</option>
                        <option value="10">分润 ≤ 10%</option>
                        <option value="15">分润 ≤ 15%</option>
                        <option value="20">分润 ≤ 20%</option>
                      </select>

                      <select
                        value={maxMinCopyAmountUsd > 0 ? String(maxMinCopyAmountUsd) : ''}
                        onChange={(e) => {
                          setMaxMinCopyAmountUsd(e.target.value === '' ? 0 : Number(e.target.value));
                          setActivePreset(null);
                          setIsMultiFilterEnabled(true);
                        }}
                        className={`px-2 py-0.5 rounded bg-slate-950 border border-slate-700 text-[11px] focus:outline-none focus:border-fuchsia-500 ${
                          fieldCoverage.total > 0 && fieldCoverage.minCopyAmount === 0
                            ? 'text-slate-400'
                            : 'text-slate-200'
                        }`}
                        title={
                          fieldCoverage.total > 0 && fieldCoverage.minCopyAmount === 0
                            ? '最低跟单门槛上限：当前平台公开榜单接口未返回 minCopyAmt/fixedAmountMin 字段，已自动安全放行不误杀候选'
                            : `最低跟单门槛上限（OKX minCopyAmt/minFollowAmt；Binance minCopyAmount/fixedAmountMin），缺失时安全放行。当前覆盖：${fieldCoverage.minCopyAmount}/${fieldCoverage.total}`
                        }
                      >
                        <option value="">
                          {fieldCoverage.total > 0 && fieldCoverage.minCopyAmount === 0
                            ? '门槛不限(缺省放行)'
                            : '跟单门槛不限'}
                        </option>
                        <option value="50">门槛 ≤ $50</option>
                        <option value="100">门槛 ≤ $100</option>
                        <option value="500">门槛 ≤ $500</option>
                        <option value="1000">门槛 ≤ $1000</option>
                      </select>
                    </div>
                  </div>
                </div>

                {/* 10. 持仓透明度 & 双平台特色开关 */}
                <div className="p-2 rounded-lg bg-slate-900/70 border border-slate-800/80 flex flex-wrap items-center justify-between gap-2.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className="text-[11px] text-slate-400 font-semibold mr-0.5"
                      title={`联动榜单 isPositionPublic 与已探测实时持仓隐私状态：已识别隐藏 ${fieldCoverage.runtimeHiddenCount} 位、部分隐藏 ${fieldCoverage.partialMaskCount} 位（OKX 常见部分隐藏，Binance 常见 PRIVATE/隐藏）`}
                    >
                      持仓透明度：
                    </span>
                    {([
                      { id: 'ALL', label: '不限', tip: '不额外过滤持仓隐私状态' },
                      {
                        id: 'PUBLIC_ONLY',
                        label: '排除隐藏持仓',
                        tip: '过滤榜单标记隐藏与实时探测为隐藏持仓的带单员（兼容 OKX/Binance）',
                      },
                      {
                        id: 'EXCLUDE_HIDDEN_AND_MASKED',
                        label: '仅看完整持仓明细',
                        tip: '除排除完全隐藏外，进一步排除欧易常见「部分隐藏持仓（缺币种或开仓均价）」的带单员',
                      },
                    ] as const).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        title={opt.tip}
                        onClick={() => {
                          setPositionTransparency(opt.id);
                          setActivePreset(null);
                          setIsMultiFilterEnabled(true);
                        }}
                        className={`px-2 py-0.5 rounded text-[11px] font-semibold border cursor-pointer transition-colors ${
                          positionTransparency === opt.id
                            ? 'bg-emerald-600 text-white border-emerald-400'
                            : 'bg-slate-950 text-slate-300 border-slate-700 hover:border-slate-500'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                    {(fieldCoverage.runtimeHiddenCount > 0 || fieldCoverage.partialMaskCount > 0) && (
                      <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-amber-500/10 border border-amber-500/25 text-amber-300/90">
                        已探测 隐{fieldCoverage.runtimeHiddenCount}/半{fieldCoverage.partialMaskCount}
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-3 text-[11px]">
                    <label
                      className={`inline-flex items-center gap-1.5 cursor-pointer select-none ${
                        exchange === 'BINANCE' ? 'text-amber-200 font-semibold' : 'text-slate-300'
                      }`}
                      title={`排除仅限受邀跟单的私域带单（主要针对币安 portfolioType=PRIVATE 与欧易 copyMode=private；当前样本已识别私域 ${fieldCoverage.privateCount}/${fieldCoverage.total}）`}
                    >
                      <input
                        type="checkbox"
                        checked={excludePrivatePortfolio}
                        onChange={(e) => {
                          setExcludePrivatePortfolio(e.target.checked);
                          setActivePreset(null);
                          setIsMultiFilterEnabled(true);
                        }}
                        className="rounded border-slate-600 bg-slate-950 text-indigo-500 focus:ring-indigo-500"
                      />
                      <span>
                        排除私域/仅受邀
                        {exchange === 'BINANCE' && fieldCoverage.privateCount > 0
                          ? ` (${fieldCoverage.privateCount})`
                          : ''}
                      </span>
                    </label>

                    <label
                      className="inline-flex items-center gap-1.5 cursor-pointer select-none text-rose-300"
                      title="高回撤风险过滤：自动排除最大回撤 ≥ 30%、或当期亏损且回撤 ≥ 15%、或收益回撤比为负的账户"
                    >
                      <input
                        type="checkbox"
                        checked={excludeHighDrawdownRisk}
                        onChange={(e) => {
                          setExcludeHighDrawdownRisk(e.target.checked);
                          setActivePreset(null);
                          setIsMultiFilterEnabled(true);
                        }}
                        className="rounded border-slate-600 bg-slate-950 text-rose-500 focus:ring-rose-500"
                      />
                      <span>排除高回撤风险</span>
                    </label>

                    <div className="inline-flex items-center gap-1.5">
                      <label
                        className="inline-flex items-center gap-1.5 cursor-pointer select-none text-slate-300"
                        title={`同时校验 isFull 与跟单人数上限（当前样本含名额上限字段 ${fieldCoverage.quotaLimit}/${fieldCoverage.total}），仅保留仍有跟单名额的带单员`}
                      >
                        <input
                          type="checkbox"
                          checked={onlyHasQuotaSlots}
                          onChange={(e) => {
                            setOnlyHasQuotaSlots(e.target.checked);
                            setActivePreset(null);
                            setIsMultiFilterEnabled(true);
                          }}
                          className="rounded border-slate-600 bg-slate-950 text-cyan-500 focus:ring-cyan-500"
                        />
                        <span>仅看有剩余名额</span>
                      </label>

                      <select
                        value={minQuotaSlots > 0 ? String(minQuotaSlots) : ''}
                        onChange={(e) => {
                          setMinQuotaSlots(e.target.value === '' ? 0 : Number(e.target.value));
                          setActivePreset(null);
                          setIsMultiFilterEnabled(true);
                        }}
                        className="px-1.5 py-0.5 rounded bg-slate-950 border border-slate-700 text-[10.5px] text-slate-200 focus:outline-none focus:border-cyan-500"
                        title={`最低剩余可跟单名额（maxCopyTraderCount - copyTraderCount）；上游未返回上限且未满员时安全放行。当前覆盖：${fieldCoverage.quotaLimit}/${fieldCoverage.total}`}
                      >
                        <option value="">余量不限</option>
                        <option value="5">余 ≥ 5</option>
                        <option value="20">余 ≥ 20</option>
                        <option value="50">余 ≥ 50</option>
                      </select>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
              </div>
            </div>

        {/* Active Search Mode Anti-Filter-Kill Notice */}
        {isActiveRemoteSearch && (
          <div className="mx-5 mt-3 px-3.5 py-2 rounded-xl bg-indigo-950/50 border border-indigo-500/45 text-xs text-indigo-200 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <Search size={14} className="text-cyan-300 shrink-0" />
              <span>
                {parsedSubmittedSearch.queryType === 'URL' || searchMeta?.queryType === 'URL' ? (
                  <>
                    已识别
                    <strong className="text-white mx-0.5">
                      {(searchMeta?.resolvedExchange || parsedSubmittedSearch.resolvedExchange) === 'OKX'
                        ? '欧易 OKX'
                        : '币安 Binance'}
                    </strong>
                    主页链接并提取 ID「
                    <span className="font-mono text-cyan-300">
                      {searchMeta?.resolvedId || parsedSubmittedSearch.searchTerm}
                    </span>
                    」，精准搜索模式下已自动忽略常规筛选条件
                  </>
                ) : (
                  <>
                    已为您全网直搜「
                    <strong className="text-white">{submittedKeyword}</strong>
                    」，精准搜索模式下已自动忽略常规筛选条件
                  </>
                )}
              </span>
            </div>
            <button
              type="button"
              onClick={handleClearSearch}
              className="px-2.5 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-[11px] font-bold text-slate-200 shrink-0 cursor-pointer"
            >
              清空返回榜单
            </button>
          </div>
        )}

        {/* Commercial Relay Auto-Fallback Gentle Notice */}
        {relayStatusMeta?.fallbackToLocal && (
          <div className="mx-5 mt-3 px-3.5 py-2 rounded-xl bg-sky-950/35 border border-sky-500/35 text-xs text-sky-200 flex items-center gap-2">
            <AlertCircle size={14} className="text-sky-400 shrink-0" />
            <span>{relayStatusMeta.notice || '云端加速暂不可用，已自动切回本地直连'}</span>
          </div>
        )}

        {/* Gentle Binance Cooldown Notice (Preserving Cached Leaderboard) */}
        {isBinanceCooldownActiveForCurrentView && (
          <div className="mx-5 mt-3 px-3.5 py-2 rounded-xl bg-amber-950/35 border border-amber-500/35 text-xs text-amber-200 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <Clock size={14} className="text-amber-300 shrink-0" />
              <span>
                {rawTraders.length > 0
                  ? `币安公开接口冷却中（剩余 ${cooldownSecRemaining}s），当前展示缓存数据`
                  : `币安公开接口冷却中（剩余 ${cooldownSecRemaining}s），请等待冷却结束后再刷新`}
              </span>
            </div>
            <span className="text-[11px] font-mono text-amber-300/90 px-2 py-0.5 rounded bg-amber-500/10 border border-amber-500/30">
              退避倒计时 {cooldownSecRemaining}s
            </span>
          </div>
        )}

        {/* Partial Upstream Warning */}
        {(() => {
          const visibleErrors = Object.entries(exchangeErrors).filter(([ex]) => {
            if (ex === 'BINANCE' && isBinanceCooldownActiveForCurrentView) {
              return false;
            }
            return true;
          });
          if (visibleErrors.length === 0) return null;
          return (
            <div className="mx-5 mt-3 px-3.5 py-2 rounded-xl bg-amber-950/35 border border-amber-500/35 text-xs text-amber-200 flex items-center gap-2">
              <AlertCircle size={15} className="text-amber-400 shrink-0" />
              <div className="flex flex-wrap gap-x-4 gap-y-1">
                {visibleErrors.map(([ex, msg]) => (
                  <span key={ex}>
                    <strong>{ex} 提示：</strong>
                    {msg}
                  </span>
                ))}
              </div>
            </div>
          );
        })()}

        {/* List Body */}
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-3 space-y-2.5 custom-scrollbar [scrollbar-width:thin] [scrollbar-color:#475569_#0f172a] [&::-webkit-scrollbar]:w-2.5 [&::-webkit-scrollbar-track]:bg-slate-950/90 [&::-webkit-scrollbar-thumb]:bg-slate-600/90 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb:hover]:bg-indigo-400/90">
          {isSearchingPending && (rawTraders.length === 0 || (isActiveRemoteSearch && traders.length === 0)) ? (
            <div className="space-y-2.5">
              {isActiveRemoteSearch && (
                <div className="px-3.5 py-2.5 rounded-xl bg-indigo-950/40 border border-indigo-500/40 text-xs text-indigo-200 flex items-center gap-2">
                  <RefreshCw size={14} className="animate-spin text-indigo-400 shrink-0" />
                  <span>
                    正在向
                    <strong className="text-white mx-1">
                      {exchange === 'BINANCE'
                        ? '币安 Binance'
                        : exchange === 'OKX'
                          ? '欧易 OKX'
                          : '全网交易所'}
                    </strong>
                    实时检索「<strong className="text-cyan-300">{submittedKeyword}</strong>」，请稍候...
                  </span>
                </div>
              )}
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2.5">
                {[1, 2, 3, 4, 5, 6].map((i) => (
                  <div
                    key={i}
                    className="h-48 rounded-xl bg-slate-950/70 border border-slate-800 animate-pulse p-3"
                  />
                ))}
              </div>
            </div>
          ) : errorMsg && traders.length === 0 ? (
            <div className="py-12 text-center space-y-3">
              <AlertCircle size={32} className="mx-auto text-rose-400" />
              <div className="text-sm font-bold text-rose-300">{errorMsg}</div>
              <button
                type="button"
                disabled={isBinanceCooldownActiveForCurrentView}
                onClick={() => void fetchTraders(true)}
                className="px-4 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:bg-slate-800 disabled:text-slate-400 text-xs font-bold text-white cursor-pointer disabled:cursor-not-allowed"
              >
                {isBinanceCooldownActiveForCurrentView
                  ? `冷却中 ${cooldownSecRemaining}s`
                  : '重试检索'}
              </button>
            </div>
          ) : traders.length === 0 &&
            ((exchange !== 'ALL' && exchangeErrors[exchange]) ||
              (exchange === 'ALL' && Object.keys(exchangeErrors).length > 0)) ? (
            <div className="py-12 text-center space-y-3 max-w-xl mx-auto">
              <AlertCircle size={32} className="mx-auto text-amber-400" />
              <div className="text-sm font-bold text-amber-200">
                {isActiveRemoteSearch
                  ? `搜索「${submittedKeyword}」时交易所接口返回异常或限流`
                  : exchange === 'BINANCE'
                    ? '币安 Binance 榜单暂未返回数据（当前停留在币安标签页）'
                    : exchange === 'OKX'
                      ? '欧易 OKX 榜单暂未返回数据（当前停留在欧易标签页）'
                      : '交易所榜单暂未返回数据'}
              </div>
              <p className="text-xs text-amber-200/90 bg-amber-950/35 border border-amber-500/35 rounded-xl px-4 py-2.5 leading-relaxed">
                {exchange === 'ALL'
                  ? Object.entries(exchangeErrors)
                      .map(([ex, msg]) => `${ex}: ${msg}`)
                      .join('；')
                  : exchangeErrors[exchange]}
              </p>
              <button
                type="button"
                disabled={isBinanceCooldownActiveForCurrentView}
                onClick={() => void fetchTraders(true)}
                className="px-4 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:bg-slate-800 disabled:text-slate-400 text-xs font-bold text-white cursor-pointer disabled:cursor-not-allowed"
              >
                {isBinanceCooldownActiveForCurrentView
                  ? `冷却中 ${cooldownSecRemaining}s`
                  : '立即重试拉取'}
              </button>
            </div>
          ) : traders.length === 0 ? (
            isActiveRemoteSearch ? (
              <div className="py-12 text-center space-y-3 text-slate-400 max-w-xl mx-auto">
                <Search size={30} className="mx-auto text-slate-600" />
                <div className="text-sm font-bold text-slate-200">
                  未找到与「{submittedKeyword}」匹配的带单员
                </div>
                {(searchMeta?.looksLikeAccountUid || parsedSubmittedSearch.looksLikeAccountUid) ? (
                  <p className="text-xs text-amber-200/95 bg-amber-950/35 border border-amber-500/40 rounded-xl px-4 py-2.5 leading-relaxed text-left">
                    检测到您输入的是 <strong>7~11 位纯数字</strong>（通常为交易所个人账户 UID，而非带单项目编号）：<br />
                    1. 币安带单需使用 <strong>18~19 位带单项目 ID（portfolioId）</strong> 或带单主页链接（含 <code className="text-cyan-300">/lead-details/...</code>）；<br />
                    2. 欧易带单需使用 <strong>uniqueCode</strong> 或带单主页链接（含 <code className="text-cyan-300">/copy-trading/account/...</code>）。
                  </p>
                ) : (
                  <p className="text-xs text-amber-200/90 bg-amber-950/30 border border-amber-500/30 rounded-xl px-4 py-2.5 leading-relaxed text-left">
                    未通过昵称找到？交易所「昵称搜索」仅覆盖已在公域广场上榜的带单员；若是<strong>私域带单 / 仅受邀 / 刚开通未入榜（含您自己的带单号）</strong>，请直接复制带单主页「分享链接」或项目 ID（币安 portfolioId / 欧易 uniqueCode，非账户 UID）粘贴搜索直查。
                  </p>
                )}
                <div className="flex items-center justify-center gap-2 pt-1">
                  <button
                    type="button"
                    disabled={isBinanceCooldownActiveForCurrentView && exchange === 'BINANCE'}
                    onClick={() => void fetchTraders(true)}
                    className="px-3.5 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:bg-slate-800 disabled:text-slate-400 text-xs font-bold text-white cursor-pointer disabled:cursor-not-allowed"
                  >
                    {isBinanceCooldownActiveForCurrentView && exchange === 'BINANCE'
                      ? `冷却中 ${cooldownSecRemaining}s`
                      : '重试全网直搜'}
                  </button>
                  <button
                    type="button"
                    onClick={handleClearSearch}
                    className="px-3.5 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-bold text-slate-200 border border-slate-700 cursor-pointer"
                  >
                    返回默认榜单
                  </button>
                </div>
              </div>
            ) : (
              <div className="py-12 text-center space-y-2.5 text-slate-400">
                <Search size={30} className="mx-auto text-slate-600" />
                <div className="text-sm font-bold text-slate-300">未找到符合当前多条件组合的带单员</div>
                <p className="text-xs text-slate-500">
                  当前启用了 {totalEnabledConditionCount} 个交集条件（原始榜单 {rawTraders.length} 人），可放宽天数/回撤/胜率要求或一键重置筛选
                </p>
                <button
                  type="button"
                  onClick={resetAllFilters}
                  className="px-3.5 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-bold text-slate-200 border border-slate-700 cursor-pointer"
                >
                  重置筛选条件
                </button>
              </div>
            )
          ) : (
            <div className="space-y-2.5">
              <SearchTraderPrivateNotice visible={traders.some((t) => Boolean(t.isPrivate))} />
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2.5">
                {traders.map((trader) => {
                const scoreColor =
                  trader.scoutScore >= 75
                    ? 'text-emerald-400 border-emerald-500/40 bg-emerald-500/10'
                    : trader.scoutScore >= 50
                      ? 'text-amber-300 border-amber-500/40 bg-amber-500/10'
                      : 'text-rose-400 border-rose-500/40 bg-rose-500/10';

                const activePeriod = trader.period || period;
                const activePeriodLabel = getPeriodLabel(activePeriod);
                const primaryPeriodRoi =
                  typeof trader.periodRoi === 'number'
                    ? trader.periodRoi
                    : activePeriod === '7D'
                      ? trader.roi7d
                      : trader.roi30d;

                // 次要周期对比列：当前是7D时展示30D（若已知），其他周期展示7D（若已知），不伪造重复值
                const secondaryLabel = activePeriod === '7D' ? '30日收益' : '7日收益';
                const secondaryRoi = activePeriod === '7D' ? trader.roi30d : trader.roi7d;

                const copierPnl = trader.copyTraderPnl;
                const sharpeText =
                  typeof trader.sharpeRatio === 'number' ? trader.sharpeRatio.toFixed(2) : '--';
                const calmarText =
                  typeof trader.calmarRatio === 'number' ? trader.calmarRatio.toFixed(2) : '--';

                return (
                  <div
                    key={`${trader.exchange}_${trader.traderId}`}
                    className="rounded-xl bg-slate-950/85 border border-slate-800 hover:border-indigo-500/50 transition-all p-2.5 flex flex-col justify-between gap-1.5"
                  >
                    {/* Card Top: Identity + Visibility Badge + Scout Score */}
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        {trader.avatar ? (
                          <img
                            src={trader.avatar}
                            alt={trader.nickname}
                            className="w-8 h-8 rounded-full object-cover border border-slate-700 shrink-0 bg-slate-800"
                            onError={(e) => {
                              (e.currentTarget as HTMLImageElement).style.display = 'none';
                            }}
                          />
                        ) : (
                          <div className="w-8 h-8 rounded-full bg-indigo-600/25 border border-indigo-500/40 flex items-center justify-center text-xs font-black text-indigo-300 shrink-0">
                            {trader.nickname.slice(0, 2).toUpperCase()}
                          </div>
                        )}

                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 flex-wrap leading-tight">
                            <span className="text-xs font-bold text-white truncate max-w-[140px]">
                              {trader.nickname}
                            </span>
                            <span
                              className={`text-[9px] font-mono font-bold px-1 py-0.2 rounded border ${
                                trader.exchange === 'OKX'
                                  ? 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30'
                                  : 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                              }`}
                            >
                              {trader.exchange}
                            </span>
                            {trader.isFull && (
                              <span className="text-[9px] px-1 py-0.2 rounded bg-slate-800 text-slate-400 border border-slate-700">
                                已满员
                              </span>
                            )}
                          </div>

                          <div className="flex items-center gap-1 mt-0.5 text-[10px] font-mono text-slate-500 leading-none">
                            <span className="truncate max-w-[130px]">ID: {trader.traderId}</span>
                            <button
                              type="button"
                              onClick={() => handleCopyId(trader.traderId)}
                              className="text-slate-500 hover:text-indigo-300"
                              title="复制带单员 ID"
                            >
                              {copiedId === trader.traderId ? (
                                <Check size={11} className="text-emerald-400" />
                              ) : (
                                <Copy size={11} />
                              )}
                            </button>
                          </div>
                        </div>
                      </div>

                      {/* Right Top: Favorite Star + Scout Score Gauge */}
                      <div className="flex items-center gap-1.5 shrink-0">
                        {(() => {
                          const favKey = makeFavoriteTraderKey(trader.exchange, trader.traderId);
                          const isFav = favoriteKeySet.has(favKey);
                          return (
                            <button
                              type="button"
                              onClick={() => handleToggleFavorite(trader)}
                              title={isFav ? '从我的收藏观察池移除' : '加入 ⭐ 我的收藏观察池'}
                              className={`px-1.5 py-1 rounded-lg border text-[10px] font-bold flex items-center gap-0.5 transition-all cursor-pointer ${
                                isFav
                                  ? 'bg-amber-500/20 border-amber-400/60 text-amber-300 hover:bg-amber-500/30 shadow-sm'
                                  : 'bg-slate-900/90 border-slate-700 text-slate-300 hover:border-amber-400/50 hover:text-amber-200'
                              }`}
                            >
                              <Star
                                size={11}
                                className={isFav ? 'fill-amber-400 text-amber-400' : ''}
                              />
                              {isFav ? '已收藏' : '收藏'}
                            </button>
                          );
                        })()}

                        <div
                          className={`px-2 py-0.5 rounded-lg border text-center shrink-0 ${scoreColor}`}
                          title="Scout Score 综合评分（0~100），综合收益、回撤、带单天数、跟单者盈利与夏普比率评估"
                        >
                          <div className="text-[9px] uppercase tracking-wide opacity-80 leading-none">
                            Score
                          </div>
                          <div className="text-sm font-black leading-tight font-mono">
                            {trader.scoutScore}
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* Visibility + AI Diagnostic Tags */}
                    <div className="flex flex-wrap items-center gap-1">
                      {runtimePrivacyHiddenMap[`${trader.exchange}_${trader.traderId}`] ? (
                        <span
                          title={`榜单缓存标记为公开，但实时持仓探测返回隐藏/受限：${runtimePrivacyHiddenMap[`${trader.exchange}_${trader.traderId}`]}`}
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-500/20 text-amber-200 border border-amber-400/50"
                        >
                          <KeyRound size={10} />
                          实时隐藏/受限
                        </span>
                      ) : trader.isPositionPublic ? (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-emerald-500/15 text-emerald-300 border border-emerald-500/35">
                          <ShieldCheck size={10} />
                          公开持仓
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-500/15 text-amber-300 border border-amber-500/35">
                          <KeyRound size={10} />
                          隐藏持仓
                        </span>
                      )}

                      {trader.isPrivate && (
                        <span
                          title="本程序不能读取私域带单员任何持仓数据信号；私域带单员需在手机 App 中添加并输入邀请码操作"
                          className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-bold bg-indigo-500/15 text-indigo-200 border border-indigo-400/45"
                        >
                          🔒 私域
                        </span>
                      )}

                      {(trader.aiTags || []).slice(0, 3).map((tag) => {
                        const isWarn = tag.includes('⚠️');
                        return (
                          <span
                            key={tag}
                            className={`text-[10px] font-semibold px-1.5 py-0.5 rounded border leading-none ${
                              isWarn
                                ? 'bg-rose-950/60 text-rose-300 border-rose-500/35'
                                : 'bg-indigo-950/60 text-indigo-200 border-indigo-500/30'
                            }`}
                          >
                            {tag}
                          </span>
                        );
                      })}
                      {(trader.aiTags || []).length > 3 && (
                        <span
                          title={(trader.aiTags || []).slice(3).join(' · ')}
                          className="text-[10px] text-slate-400 px-1 py-0.5 rounded bg-slate-900 border border-slate-800 leading-none"
                        >
                          +{(trader.aiTags || []).length - 3}
                        </span>
                      )}
                    </div>

                    {/* Quantitative Metrics Grid (2 rows x 4 cols) */}
                    <div className="grid grid-cols-4 gap-x-1.5 gap-y-1 bg-slate-900/90 border border-slate-800/80 rounded-lg p-1.5 text-center">
                      <div>
                        <div className="text-[9px] text-slate-500 leading-none mb-0.5">{activePeriodLabel}收益</div>
                        <div
                          className={`text-[11px] font-bold font-mono leading-tight ${
                            typeof primaryPeriodRoi === 'number'
                              ? primaryPeriodRoi >= 0
                                ? 'text-emerald-400'
                                : 'text-rose-400'
                              : 'text-slate-500'
                          }`}
                        >
                          {typeof primaryPeriodRoi === 'number'
                            ? `${primaryPeriodRoi >= 0 ? '+' : ''}${primaryPeriodRoi.toFixed(1)}%`
                            : '--'}
                        </div>
                      </div>

                      <div>
                        <div className="text-[9px] text-slate-500 leading-none mb-0.5">{secondaryLabel}</div>
                        <div
                          className={`text-[11px] font-bold font-mono leading-tight ${
                            typeof secondaryRoi === 'number'
                              ? secondaryRoi >= 0
                                ? 'text-emerald-400'
                                : 'text-rose-400'
                              : 'text-slate-500'
                          }`}
                        >
                          {typeof secondaryRoi === 'number'
                            ? `${secondaryRoi >= 0 ? '+' : ''}${secondaryRoi.toFixed(1)}%`
                            : '--'}
                        </div>
                      </div>

                      <div>
                        <div className="text-[9px] text-slate-500 leading-none mb-0.5">胜率</div>
                        <div className="text-[11px] font-bold font-mono text-cyan-300 leading-tight">
                          {trader.winRate.toFixed(1)}%
                        </div>
                      </div>

                      <div>
                        <div className="text-[9px] text-slate-500 leading-none mb-0.5">最大回撤</div>
                        <div
                          className={`text-[11px] font-bold font-mono leading-tight ${
                            trader.maxDrawdown > 20
                              ? 'text-rose-400'
                              : trader.maxDrawdown <= 10
                                ? 'text-emerald-300'
                                : 'text-slate-200'
                          }`}
                        >
                          {trader.maxDrawdown.toFixed(1)}%
                        </div>
                      </div>

                      <div>
                        <div className="text-[9px] text-slate-500 leading-none mb-0.5">跟单盈亏</div>
                        <div
                          className={`text-[11px] font-bold font-mono leading-tight ${
                            typeof copierPnl === 'number'
                              ? copierPnl > 0
                                ? 'text-emerald-400'
                                : copierPnl < 0
                                  ? 'text-rose-400'
                                  : 'text-slate-300'
                              : 'text-slate-500'
                          }`}
                        >
                          {typeof copierPnl === 'number' ? formatMoney(copierPnl, true) : '--'}
                        </div>
                      </div>

                      <div>
                        <div className="text-[9px] text-slate-500 leading-none mb-0.5">夏普/回撤比</div>
                        <div
                          className="text-[11px] font-bold font-mono text-indigo-300 leading-tight"
                          title="左：夏普比率（越高越稳健）；右：收益回撤比（越高性价比越高）"
                        >
                          {sharpeText}/{calmarText}
                        </div>
                      </div>

                      <div>
                        <div className="text-[9px] text-slate-500 leading-none mb-0.5">带单规模</div>
                        <div className="text-[11px] font-bold font-mono text-slate-200 leading-tight">
                          {formatMoney(trader.aum)}
                        </div>
                      </div>

                      <div>
                        <div className="text-[9px] text-slate-500 leading-none mb-0.5 flex items-center justify-center gap-0.5">
                          <Clock size={9} /> 天数
                        </div>
                        <div className="text-[11px] font-bold font-mono text-slate-200 leading-tight">
                          {trader.leadDays}天
                        </div>
                      </div>
                    </div>

                    {/* One-line AI Diagnostic Summary */}
                    {trader.aiSummary && (
                      <div
                        title={trader.aiSummary}
                        className="px-2 py-1 rounded-md bg-slate-900/70 border border-slate-800/80 text-[10px] text-slate-300 leading-tight truncate"
                      >
                        <span className="font-bold text-indigo-300 mr-1">AI:</span>
                        {trader.aiSummary}
                      </div>
                    )}

                    {trader.isPrivate && (
                      <div className="px-2 py-1 rounded-md bg-amber-950/40 border border-amber-500/40 text-[10.5px] text-amber-200 leading-snug">
                        🔒 <strong>私域带单声明：</strong><strong className="text-rose-300">本程序不能读取私域带单员任何持仓数据信号</strong>；需在<strong>手机 App</strong> 中添加并输入带单员邀请码。
                      </div>
                    )}

                    {/* Footer Action */}
                    {(() => {
                      const cardKey = `${trader.exchange}_${trader.traderId}`;
                      const hasSlotSelector = Array.isArray(scoutSlots) && scoutSlots.length > 0;
                      const isAssignOpen = hasSlotSelector && assigningTraderKey === cardKey;
                      const chosenSlot = hasSlotSelector
                        ? scoutSlots.find((s) => s.id === targetScoutId) || scoutSlots[0]
                        : undefined;
                      const isHiddenToPublicMismatch = Boolean(
                        chosenSlot &&
                          !trader.isPositionPublic &&
                          chosenSlot.connectionMode === 'PUBLIC_DIRECT'
                      );

                      return (
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <div className="text-[10px] text-slate-400 flex flex-wrap items-center gap-x-2 gap-y-0.5 min-w-0">
                              <span className="inline-flex items-center gap-1 whitespace-nowrap">
                                <Users size={11} className="text-slate-500" />
                                {trader.copyTraderCount ?? '--'}
                                {trader.maxCopyTraderCount ? `/${trader.maxCopyTraderCount}` : ''}
                              </span>
                              {typeof trader.leadTraderEquity === 'number' &&
                                trader.leadTraderEquity > 0 && (
                                  <span className="text-slate-400 whitespace-nowrap">
                                    自有
                                    <span className="font-mono text-slate-200 ml-0.5">
                                      {formatMoney(trader.leadTraderEquity)}
                                    </span>
                                  </span>
                                )}
                            </div>

                            <div className="flex items-center gap-1.5 shrink-0">
                              {hasSlotSelector ? (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setAssigningTraderKey((cur) =>
                                      cur === cardKey ? null : cardKey
                                    )
                                  }
                                  className={`px-2.5 py-1 rounded-lg text-[11px] font-bold text-white flex items-center gap-1 shadow transition-all active:scale-95 shrink-0 cursor-pointer ${
                                    isAssignOpen
                                      ? 'bg-slate-700 hover:bg-slate-600'
                                      : 'bg-indigo-600 hover:bg-indigo-500 shadow-indigo-950/50'
                                  }`}
                                >
                                  <TrendingUp size={11} />
                                  {isAssignOpen ? '收起指派' : '指派侦察兵'}
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => {
                                    onSelectTrader(trader);
                                    onClose();
                                  }}
                                  className="px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-[11px] font-bold text-white flex items-center gap-1 shadow shadow-indigo-950/50 transition-all active:scale-95 shrink-0 cursor-pointer"
                                >
                                  <TrendingUp size={11} />
                                  一键绑定
                                </button>
                              )}
                            </div>
                          </div>

                          {isAssignOpen && (
                            <div className="p-2.5 rounded-xl bg-slate-900/95 border border-indigo-500/40 space-y-2 text-xs">
                              {hasSlotSelector && chosenSlot && (
                                <div className="flex flex-wrap items-center gap-2">
                                  <label className="text-[11px] font-bold text-slate-300 shrink-0">
                                    选择目标侦察兵：
                                  </label>
                                  <select
                                    value={chosenSlot.id}
                                    onChange={(e) => setTargetScoutId(e.target.value)}
                                    className="flex-1 min-w-[200px] px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white focus:outline-none focus:border-indigo-400"
                                  >
                                    {scoutSlots.map((slot) => {
                                      const modeText =
                                        slot.connectionMode === 'HIDDEN_API' ? '小号WS' : '免API';
                                      const lockText = slot.lockedExchange
                                        ? ` · 锁${slot.lockedExchange === 'OKX' ? '欧易' : '币安'}`
                                        : '';
                                      const targetText = slot.boundTraderName
                                        ? `正盯: ${slot.boundTraderName}`
                                        : '空闲';
                                      return (
                                        <option key={slot.id} value={slot.id}>
                                          {formatScoutDisplayLabel(slot)} [{modeText}
                                          {lockText} · {targetText}]
                                        </option>
                                      );
                                    })}
                                  </select>

                                  <button
                                    type="button"
                                    disabled={isHiddenToPublicMismatch}
                                    onClick={() => {
                                      onSelectTrader(trader, chosenSlot.id);
                                      onClose();
                                    }}
                                    className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:bg-slate-800 disabled:text-slate-500 text-white font-black cursor-pointer disabled:cursor-not-allowed shrink-0"
                                  >
                                    确认指派
                                  </button>
                                </div>
                              )}

                              {trader.isPrivate && (
                                <div className="p-2 rounded-lg bg-amber-950/35 border border-amber-500/40 text-[10.5px] text-amber-200 leading-relaxed">
                                  🔒 <strong>私域带单声明：</strong><strong className="text-rose-300">本程序不能读取私域带单员任何持仓数据信号</strong>；私域带单员需在<strong>手机 App</strong> 上添加并输入邀请码验证。
                                </div>
                              )}

                              {hasSlotSelector &&
                                chosenSlot &&
                                chosenSlot.lockedExchange &&
                                chosenSlot.lockedExchange !== trader.exchange && (
                                  <div className="p-2 rounded-lg bg-amber-950/45 border border-amber-500/45 text-[11px] text-amber-200 leading-relaxed">
                                    ⚠️ <strong>跨平台提示：</strong>「{formatScoutDisplayLabel(chosenSlot)}」当前已锁定{' '}
                                    <strong>
                                      {chosenSlot.lockedExchange === 'OKX' ? '欧易 OKX' : '币安 Binance'}
                                    </strong>
                                    ，不可混跟{' '}
                                    <strong>
                                      {trader.exchange === 'OKX' ? '欧易 OKX' : '币安 Binance'}
                                    </strong>
                                    ；点击「确认指派」将弹出切换清空或新建专属侦察兵引导。
                                  </div>
                                )}

                              {hasSlotSelector &&
                                chosenSlot &&
                                (isHiddenToPublicMismatch ? (
                                  <div className="p-2.5 rounded-lg bg-amber-950/45 border border-amber-500/50 text-[11px] text-amber-200 space-y-2">
                                    <div className="leading-relaxed">
                                      ⚠️ <strong>指派校验拦截：</strong>「{trader.nickname}
                                      」未公开实时持仓（私域/隐藏），而「{formatScoutDisplayLabel(chosenSlot)}
                                      」当前在 ① 区设为「公开免 API 直连」，无法采集其信号。请前往「① 账户与基建」为该侦察兵配置小号只读 API，或改选已配置小号 WS 的侦察兵。
                                    </div>
                                    {onNavigateToInfra && (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          onNavigateToInfra(chosenSlot.id);
                                          onClose();
                                        }}
                                        className="px-2.5 py-1 rounded-lg bg-amber-600 hover:bg-amber-500 text-white font-bold cursor-pointer"
                                      >
                                        前往 ① 账户与基建配置小号只读 API
                                      </button>
                                    )}
                                  </div>
                                ) : (
                                  chosenSlot.connectionMode === 'HIDDEN_API' &&
                                  !chosenSlot.hasApiKey && (
                                    <div className="text-[11px] text-amber-300/90">
                                      💡 提示：「{formatScoutDisplayLabel(chosenSlot)}」已选小号只读 API 通道，尚未填写密钥，指派后请前往 ① 区补全保存。
                                    </div>
                                  )
                                ))}
                            </div>
                          )}
                        </div>
                      );
                    })()}

                    {/* On-demand Live Positions Accordion */}
                    <div className="pt-1 border-t border-slate-800/70">
                      <TraderLivePositionsDrawer
                        exchange={trader.exchange}
                        traderId={trader.traderId}
                        isPositionPublic={trader.isPositionPublic}
                        isPrivate={trader.isPrivate}
                        onPositionsStatusChange={(status, meta) => {
                          const key = `${trader.exchange}_${trader.traderId}`;
                          setRuntimePrivacyHiddenMap((prev) => {
                            if (status === 'hidden') {
                              const reason = meta?.message || '带单员已隐藏持仓/权限受限';
                              return prev[key] === reason ? prev : { ...prev, [key]: reason };
                            }
                            if (status === 'ok' && prev[key]) {
                              const next = { ...prev };
                              delete next[key];
                              return next;
                            }
                            return prev;
                          });
                          if (status === 'ok') {
                            setRuntimePartialMaskMap((prev) => {
                              const isMasked = Boolean(meta?.isPartialMasked);
                              if (isMasked) {
                                return prev[key] ? prev : { ...prev, [key]: true };
                              }
                              if (prev[key]) {
                                const next = { ...prev };
                                delete next[key];
                                return next;
                              }
                              return prev;
                            });
                            if (typeof meta?.observedMaxLeverage === 'number' && meta.observedMaxLeverage > 0) {
                              const nextLev = meta.observedMaxLeverage;
                              setRuntimeMaxLeverageMap((prev) =>
                                prev[key] === nextLev ? prev : { ...prev, [key]: nextLev }
                              );
                            }
                          }
                        }}
                      />
                    </div>
                  </div>
                );
              })}
              </div>
            </div>
          )}
        </div>
          </>
        ) : (
          /* ⭐ 我的收藏（带单员观察池） */
          <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
            {/* Top Favorites Toolbar */}
            <div className="px-5 py-3 border-b border-slate-800 bg-slate-950/40 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 flex-wrap">
                <span className="text-xs font-black text-amber-300 flex items-center gap-1.5">
                  <Star size={14} className="fill-amber-400 text-amber-400" />
                  我的观察池（{favorites.length} 位）
                </span>
                <span className="text-[11px] px-2 py-0.5 rounded-md bg-slate-900 border border-slate-700/80 text-slate-400">
                  已启用本地持久化（scout_favorite_traders_v1）
                </span>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={
                    favorites.length === 0 ||
                    isRefreshingAllFavs ||
                    Boolean(refreshingFavKey) ||
                    (cooldownSecRemaining > 0 && favorites.every((f) => f.exchange === 'BINANCE'))
                  }
                  onClick={() => void handleRefreshAllFavorites()}
                  className="px-3.5 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-500 disabled:bg-slate-800 disabled:text-slate-500 text-xs font-black text-white flex items-center gap-1.5 shadow cursor-pointer disabled:cursor-not-allowed transition-colors"
                >
                  <RefreshCw
                    size={13}
                    className={isRefreshingAllFavs ? 'animate-spin' : ''}
                  />
                  {isRefreshingAllFavs && favRefreshProgress
                    ? `串行刷新中 (${favRefreshProgress.done}/${favRefreshProgress.total})...`
                    : cooldownSecRemaining > 0 && favorites.every((f) => f.exchange === 'BINANCE')
                      ? `币安冷却中 ${cooldownSecRemaining}s`
                      : '🔄 刷新全部收藏'}
                </button>
              </div>
            </div>

            {/* Refresh Progress / Rate-limit Cooldown Banner */}
            {favRefreshNotice && (
              <div
                className={`mx-5 mt-3 px-3.5 py-2 rounded-xl border text-xs flex items-center justify-between gap-2 ${
                  favRefreshNotice.tone === 'warn'
                    ? 'bg-amber-950/40 border-amber-500/45 text-amber-200'
                    : favRefreshNotice.tone === 'success'
                      ? 'bg-emerald-950/40 border-emerald-500/45 text-emerald-200'
                      : 'bg-indigo-950/40 border-indigo-500/40 text-indigo-200'
                }`}
              >
                <div className="flex items-center gap-2 min-w-0">
                  <AlertCircle size={14} className="shrink-0" />
                  <span>{favRefreshNotice.text}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setFavRefreshNotice(null)}
                  className="text-slate-400 hover:text-white p-0.5 shrink-0 cursor-pointer"
                >
                  <X size={13} />
                </button>
              </div>
            )}

            {/* Favorites Grid Body */}
            <div className="flex-1 overflow-y-auto p-5 custom-scrollbar">
              {favorites.length === 0 ? (
                <div className="py-14 text-center space-y-3 max-w-md mx-auto">
                  <Star size={36} className="mx-auto text-slate-700" />
                  <div className="text-sm font-black text-slate-200">
                    尚未收藏任何带单员
                  </div>
                  <p className="text-xs text-slate-400 leading-relaxed">
                    在「🔍 全网发现雷达」卡片右上角点击「☆ 收藏」，即可将优质带单员纳入观察池，支持本地永久留存、个人备注与按需串行刷新。
                  </p>
                  <button
                    type="button"
                    onClick={() => setRadarViewTab('DISCOVERY')}
                    className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-xs font-black text-white cursor-pointer"
                  >
                    前往 🔍 全网发现雷达挑选
                  </button>
                </div>
              ) : (
                <div className="space-y-3">
                  <SearchTraderPrivateNotice visible={favorites.some((f) => Boolean(f.isPrivate))} />
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                    {favorites.map((fav) => {
                    const asTrader = favoriteToStandardizedTrader(fav);
                    const scoreColor =
                      fav.scoutScore >= 75
                        ? 'text-emerald-400 border-emerald-500/40 bg-emerald-500/10'
                        : fav.scoutScore >= 50
                          ? 'text-amber-300 border-amber-500/40 bg-amber-500/10'
                          : 'text-rose-400 border-rose-500/40 bg-rose-500/10';
                    const isThisRefreshing = refreshingFavKey === fav.key;
                    const noteValue =
                      noteDraftMap[fav.key] !== undefined ? noteDraftMap[fav.key] : fav.note;
                    const cardKey = `fav_${fav.exchange}_${fav.traderId}`;
                    const hasSlotSelector =
                      Array.isArray(scoutSlots) && scoutSlots.length > 0;
                    const isAssignOpen = hasSlotSelector && assigningTraderKey === cardKey;
                    const chosenSlot = hasSlotSelector
                      ? scoutSlots.find((s) => s.id === targetScoutId) || scoutSlots[0]
                      : undefined;
                    const isHiddenToPublicMismatch = Boolean(
                      chosenSlot &&
                        !fav.isPositionPublic &&
                        chosenSlot.connectionMode === 'PUBLIC_DIRECT'
                    );
                    const roi30Val =
                      typeof fav.roi30d === 'number'
                        ? fav.roi30d
                        : typeof fav.periodRoi === 'number'
                          ? fav.periodRoi
                          : null;

                    return (
                      <div
                        key={fav.key}
                        className="rounded-xl bg-slate-950/85 border border-amber-500/25 hover:border-amber-400/50 transition-all p-4 flex flex-col justify-between gap-2.5"
                      >
                        {/* Header */}
                        <div className="flex items-start justify-between gap-3">
                          <div className="flex items-center gap-3 min-w-0">
                            {fav.avatar ? (
                              <img
                                src={fav.avatar}
                                alt={fav.nickname}
                                className="w-11 h-11 rounded-full object-cover border border-slate-700 shrink-0 bg-slate-800"
                                onError={(e) => {
                                  (e.currentTarget as HTMLImageElement).style.display = 'none';
                                }}
                              />
                            ) : (
                              <div className="w-11 h-11 rounded-full bg-amber-500/20 border border-amber-500/40 flex items-center justify-center text-sm font-black text-amber-300 shrink-0">
                                {fav.nickname.slice(0, 2).toUpperCase()}
                              </div>
                            )}

                            <div className="min-w-0">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="text-sm font-bold text-white truncate max-w-[160px]">
                                  {fav.nickname}
                                </span>
                                <span
                                  className={`text-[10px] font-mono font-bold px-1.5 py-0.5 rounded border ${
                                    fav.exchange === 'OKX'
                                      ? 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30'
                                      : 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                                  }`}
                                >
                                  {fav.exchange}
                                </span>
                              </div>

                              <div className="flex items-center gap-1.5 mt-1 text-[11px] font-mono text-slate-500">
                                <span className="truncate max-w-[155px]">ID: {fav.traderId}</span>
                                <button
                                  type="button"
                                  onClick={() => handleCopyId(fav.traderId)}
                                  className="text-slate-500 hover:text-indigo-300 cursor-pointer"
                                  title="复制带单员 ID"
                                >
                                  {copiedId === fav.traderId ? (
                                    <Check size={12} className="text-emerald-400" />
                                  ) : (
                                    <Copy size={12} />
                                  )}
                                </button>
                              </div>
                            </div>
                          </div>

                          <div className="flex items-start gap-1.5 shrink-0">
                            <button
                              type="button"
                              disabled={
                                Boolean(refreshingFavKey) ||
                                isRefreshingAllFavs ||
                                (fav.exchange === 'BINANCE' && cooldownSecRemaining > 0)
                              }
                              onClick={() => void handleRefreshSingleFavorite(fav)}
                              title={
                                fav.exchange === 'BINANCE' && cooldownSecRemaining > 0
                                  ? `币安公开接口冷却中（剩余 ${cooldownSecRemaining}s）`
                                  : '单独刷新该带单员指标快照（走全局防限流节流器）'
                              }
                              className="px-2 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-[11px] font-bold text-slate-200 flex items-center gap-1 disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
                            >
                              <RefreshCw
                                size={11}
                                className={isThisRefreshing ? 'animate-spin text-amber-400' : ''}
                              />
                              {fav.exchange === 'BINANCE' && cooldownSecRemaining > 0
                                ? `冷却 ${cooldownSecRemaining}s`
                                : '刷新'}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRemoveFavoriteByKey(fav.key)}
                              title="取消收藏"
                              className="px-2 py-1.5 rounded-lg bg-amber-500/15 hover:bg-rose-500/20 border border-amber-400/45 hover:border-rose-400/50 text-[11px] font-bold text-amber-300 hover:text-rose-200 flex items-center gap-1 cursor-pointer transition-colors"
                            >
                              <Star size={11} className="fill-amber-400 text-amber-400" />
                              取消
                            </button>
                            <div
                              className={`px-2 py-1 rounded-xl border text-center shrink-0 ${scoreColor}`}
                            >
                              <div className="text-[9px] uppercase tracking-wider opacity-80">
                                Score
                              </div>
                              <div className="text-sm font-black leading-tight font-mono">
                                {fav.scoutScore}
                              </div>
                            </div>
                          </div>
                        </div>

                        {/* Visibility + Last Updated */}
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            {fav.isPositionPublic ? (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg text-[11px] font-bold bg-emerald-500/15 text-emerald-300 border border-emerald-500/35">
                                <ShieldCheck size={12} />
                                公开持仓 · 免跟单直连
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg text-[11px] font-bold bg-amber-500/15 text-amber-300 border border-amber-500/35">
                                <KeyRound size={12} />
                                隐藏持仓 · 需小号只读监听
                              </span>
                            )}
                            {fav.isPrivate && (
                              <span
                                title="本程序不能读取私域带单员任何持仓数据信号；私域带单员需在手机 App 中添加并输入邀请码"
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg text-[11px] font-bold bg-indigo-500/15 text-indigo-200 border border-indigo-400/45"
                              >
                                🔒 私域
                              </span>
                            )}
                          </div>

                          <span
                            className="text-[11px] text-slate-400 font-mono"
                            title={new Date(fav.lastUpdatedAt).toLocaleString()}
                          >
                            上次更新：{formatRelativeUpdatedAt(fav.lastUpdatedAt, nowTick)}
                          </span>
                        </div>

                        {/* Cached Snapshot Metrics Grid */}
                        <div className="grid grid-cols-3 sm:grid-cols-6 gap-2 bg-slate-900/90 border border-slate-800/80 rounded-xl p-2.5 text-center">
                          <div>
                            <div className="text-[10px] text-slate-500">30日收益</div>
                            <div
                              className={`text-xs font-bold font-mono ${
                                typeof roi30Val === 'number'
                                  ? roi30Val >= 0
                                    ? 'text-emerald-400'
                                    : 'text-rose-400'
                                  : 'text-slate-500'
                              }`}
                            >
                              {typeof roi30Val === 'number'
                                ? `${roi30Val >= 0 ? '+' : ''}${roi30Val.toFixed(1)}%`
                                : '--'}
                            </div>
                          </div>
                          <div>
                            <div className="text-[10px] text-slate-500">最大回撤</div>
                            <div
                              className={`text-xs font-bold font-mono ${
                                fav.maxDrawdown > 20
                                  ? 'text-rose-400'
                                  : fav.maxDrawdown <= 10
                                    ? 'text-emerald-300'
                                    : 'text-slate-200'
                              }`}
                            >
                              {fav.maxDrawdown.toFixed(1)}%
                            </div>
                          </div>
                          <div>
                            <div className="text-[10px] text-slate-500">胜率</div>
                            <div className="text-xs font-bold font-mono text-cyan-300">
                              {fav.winRate.toFixed(1)}%
                            </div>
                          </div>
                          <div>
                            <div className="text-[10px] text-slate-500">带单天数</div>
                            <div className="text-xs font-bold font-mono text-slate-200">
                              {fav.leadDays}天
                            </div>
                          </div>
                          <div>
                            <div className="text-[10px] text-slate-500">AUM</div>
                            <div className="text-xs font-bold font-mono text-slate-200">
                              {formatMoney(fav.aum)}
                            </div>
                          </div>
                          <div>
                            <div className="text-[10px] text-slate-500">跟单者盈亏</div>
                            <div
                              className={`text-xs font-bold font-mono ${
                                typeof fav.copyTraderPnl === 'number'
                                  ? fav.copyTraderPnl > 0
                                    ? 'text-emerald-400'
                                    : fav.copyTraderPnl < 0
                                      ? 'text-rose-400'
                                      : 'text-slate-300'
                                  : 'text-slate-500'
                              }`}
                            >
                              {typeof fav.copyTraderPnl === 'number'
                                ? formatMoney(fav.copyTraderPnl, true)
                                : '--'}
                            </div>
                          </div>
                        </div>

                        {/* Inline Personal Note (Auto-saves on blur & Enter) */}
                        <div className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg bg-slate-900/75 border border-slate-800/90 focus-within:border-amber-500/50">
                          <Pencil size={12} className="text-amber-400 shrink-0" />
                          <span className="text-[11px] font-bold text-slate-400 shrink-0">
                            备注：
                          </span>
                          <input
                            type="text"
                            value={noteValue}
                            onChange={(e) => {
                              const v = e.target.value;
                              setNoteDraftMap((prev) => ({ ...prev, [fav.key]: v }));
                            }}
                            onBlur={(e) => handleCommitFavoriteNote(fav.key, e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                handleCommitFavoriteNote(
                                  fav.key,
                                  (e.currentTarget as HTMLInputElement).value
                                );
                                (e.currentTarget as HTMLInputElement).blur();
                              }
                            }}
                            placeholder="例如：熊市很稳，等回撤 5% 再跟（失焦自动保存）"
                            className="flex-1 min-w-0 bg-transparent text-xs text-amber-100 placeholder:text-slate-600 focus:outline-none"
                          />
                          {savedNoteKey === fav.key && (
                            <span className="text-[10px] font-bold text-emerald-400 shrink-0">
                              ✓ 已保存
                            </span>
                          )}
                        </div>

                        {fav.isPrivate && (
                          <div className="px-2.5 py-1.5 rounded-lg bg-amber-950/40 border border-amber-500/40 text-[11px] text-amber-200 leading-snug">
                            🔒 <strong>私域带单声明：</strong><strong className="text-rose-300">本程序不能读取私域带单员任何持仓数据信号</strong>；需在<strong>手机 App</strong> 中添加并输入带单员邀请码。
                          </div>
                        )}

                        {/* Footer: Assign to Scout Slot */}
                        {(() => {
                          const isFavAssignOpen = hasSlotSelector && assigningTraderKey === cardKey;
                          return (
                            <div className="space-y-2 pt-0.5">
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-[11px] text-slate-500">
                                  收藏于 {new Date(fav.favoritedAt).toLocaleDateString()}
                                </span>

                                <div className="flex items-center gap-1.5 shrink-0">
                                  {hasSlotSelector ? (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setAssigningTraderKey((cur) =>
                                          cur === cardKey ? null : cardKey
                                        )
                                      }
                                      className={`px-3.5 py-1.5 rounded-xl text-xs font-bold text-white flex items-center gap-1.5 shadow-lg transition-all active:scale-95 shrink-0 cursor-pointer ${
                                        isFavAssignOpen
                                          ? 'bg-slate-700 hover:bg-slate-600'
                                          : 'bg-indigo-600 hover:bg-indigo-500 shadow-indigo-950/50'
                                      }`}
                                    >
                                      <TrendingUp size={13} />
                                      {isFavAssignOpen ? '收起指派' : '指派侦察兵'}
                                    </button>
                                  ) : (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        onSelectTrader(asTrader);
                                        onClose();
                                      }}
                                      className="px-3.5 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-xs font-bold text-white flex items-center gap-1.5 shadow-lg shadow-indigo-950/50 transition-all active:scale-95 shrink-0 cursor-pointer"
                                    >
                                      <TrendingUp size={13} />
                                      一键绑定到此侦察兵
                                    </button>
                                  )}
                                </div>
                              </div>

                              {isFavAssignOpen && (
                                <div className="p-2.5 rounded-xl bg-slate-900/95 border border-indigo-500/40 space-y-2 text-xs">
                                  {hasSlotSelector && chosenSlot && (
                                    <div className="flex flex-wrap items-center gap-2">
                                      <label className="text-[11px] font-bold text-slate-300 shrink-0">
                                        选择目标侦察兵：
                                      </label>
                                      <select
                                        value={chosenSlot.id}
                                        onChange={(e) => setTargetScoutId(e.target.value)}
                                        className="flex-1 min-w-[200px] px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white focus:outline-none focus:border-indigo-400"
                                      >
                                        {scoutSlots.map((slot) => {
                                          const modeText =
                                            slot.connectionMode === 'HIDDEN_API' ? '小号WS' : '免API';
                                          const lockText = slot.lockedExchange
                                            ? ` · 锁${slot.lockedExchange === 'OKX' ? '欧易' : '币安'}`
                                            : '';
                                          const targetText = slot.boundTraderName
                                            ? `正盯: ${slot.boundTraderName}`
                                            : '空闲';
                                          return (
                                            <option key={slot.id} value={slot.id}>
                                              {formatScoutDisplayLabel(slot)} [{modeText}
                                              {lockText} · {targetText}]
                                            </option>
                                          );
                                        })}
                                      </select>

                                      <button
                                        type="button"
                                        disabled={isHiddenToPublicMismatch}
                                        onClick={() => {
                                          onSelectTrader(asTrader, chosenSlot.id);
                                          onClose();
                                        }}
                                        className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:bg-slate-800 disabled:text-slate-500 text-white font-black cursor-pointer disabled:cursor-not-allowed shrink-0"
                                      >
                                        确认指派
                                      </button>
                                    </div>
                                  )}

                                  {fav.isPrivate && (
                                    <div className="p-2 rounded-lg bg-amber-950/35 border border-amber-500/40 text-[10.5px] text-amber-200 leading-relaxed">
                                      🔒 <strong>私域带单声明：</strong><strong className="text-rose-300">本程序不能读取私域带单员任何持仓数据信号</strong>；私域带单员需在<strong>手机 App</strong> 上添加并输入邀请码验证。
                                    </div>
                                  )}

                                  {hasSlotSelector &&
                                    chosenSlot &&
                                    chosenSlot.lockedExchange &&
                                    chosenSlot.lockedExchange !== fav.exchange && (
                                      <div className="p-2 rounded-lg bg-amber-950/45 border border-amber-500/45 text-[11px] text-amber-200 leading-relaxed">
                                        ⚠️ <strong>跨平台提示：</strong>「{formatScoutDisplayLabel(chosenSlot)}」当前已锁定{' '}
                                        <strong>
                                          {chosenSlot.lockedExchange === 'OKX' ? '欧易 OKX' : '币安 Binance'}
                                        </strong>
                                        ，不可混跟{' '}
                                        <strong>
                                          {fav.exchange === 'OKX' ? '欧易 OKX' : '币安 Binance'}
                                        </strong>
                                        ；点击「确认指派」将弹出切换清空或新建专属侦察兵引导。
                                      </div>
                                    )}

                                  {hasSlotSelector &&
                                    chosenSlot &&
                                    (isHiddenToPublicMismatch ? (
                                      <div className="p-2.5 rounded-lg bg-amber-950/45 border border-amber-500/50 text-[11px] text-amber-200 space-y-2">
                                        <div className="leading-relaxed">
                                          ⚠️ <strong>指派校验拦截：</strong>「{fav.nickname}
                                          」未公开实时持仓（私域/隐藏），而「{formatScoutDisplayLabel(chosenSlot)}
                                          」当前在 ① 区设为「公开免 API 直连」，无法采集其信号。请前往「① 账户与基建」为该侦察兵配置小号只读 API，或改选已配置小号 WS 的侦察兵。
                                        </div>
                                        {onNavigateToInfra && (
                                          <button
                                            type="button"
                                            onClick={() => {
                                              onNavigateToInfra(chosenSlot.id);
                                              onClose();
                                            }}
                                            className="px-2.5 py-1 rounded-lg bg-amber-600 hover:bg-amber-500 text-white font-bold cursor-pointer"
                                          >
                                            前往 ① 账户与基建配置小号只读 API
                                          </button>
                                        )}
                                      </div>
                                    ) : (
                                      chosenSlot.connectionMode === 'HIDDEN_API' &&
                                      !chosenSlot.hasApiKey && (
                                        <div className="text-[11px] text-amber-300/90">
                                          💡 提示：「{formatScoutDisplayLabel(chosenSlot)}」已选小号只读 API 通道，尚未填写密钥，指派后请前往 ① 区补全保存。
                                        </div>
                                      )
                                    ))}
                                </div>
                              )}
                            </div>
                          );
                        })()}

                        {/* On-demand Live Positions Accordion (Never auto-loads in Favorites) */}
                        <div className="pt-1.5 border-t border-slate-800/70">
                          <TraderLivePositionsDrawer
                            exchange={fav.exchange}
                            traderId={fav.traderId}
                            isPositionPublic={fav.isPositionPublic}
                            isPrivate={fav.isPrivate}
                            defaultExpanded={false}
                            autoLoad={false}
                          />
                        </div>
                  </div>
                );
              })}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default LeadTraderSearchModal;
