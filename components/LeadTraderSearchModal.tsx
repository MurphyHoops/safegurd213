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
  parseLeadInviteInput,
} from '../src/copySignal/copySignalTypes';
import { OkxWhitelistIpAlert } from './scout/OkxWhitelistIpAlert';
import {
  COMMERCIAL_RELAY_UPDATED_EVENT,
  CommercialRelayConfig,
  loadCommercialRelayConfig,
  normalizeCommercialRelayUrl,
} from './scout/scoutInfraStorage';
import { formatFetchErrorMessage, resilientFetch } from '../src/utils/apiFetch';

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
  connectionMode?: 'PUBLIC_DIRECT' | 'HIDDEN_API';
  hiddenApiCredentials?: {
    apiKey?: string;
    apiSecret?: string;
    passphrase?: string;
  };
  buttonSize?: 'sm' | 'xs';
  defaultExpanded?: boolean;
  autoLoad?: boolean;
  persistKey?: string;
  syncedSnapshot?: {
    isRunning: boolean;
    isRateLimitedCooldown?: boolean;
    cooldownRemainingMs?: number;
    status?: string;
    lastSuccessAt?: number;
    lastProbeAt?: number;
    channelLabel?: string;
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
}

// 仅在当前浏览会话内记住已绑定带单员面板的手动收起状态；换绑带单员或点击“展开持仓”后恢复常显
const sessionCollapsedDrawerMap = new Map<string, boolean>();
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
  connectionMode = 'PUBLIC_DIRECT',
  hiddenApiCredentials,
  buttonSize = 'xs',
  defaultExpanded = false,
  autoLoad = false,
  persistKey,
  syncedSnapshot = null,
  onOkxProbeSuccess,
}) => {
  const cleanTraderId = String(traderId || '').trim();
  const isHiddenMode = connectionMode === 'HIDDEN_API';
  const canReadPositions = isPositionPublic || isHiddenMode;
  const sessionKey = persistKey || `${exchange}:${connectionMode}:${cleanTraderId}`;
  const traderCacheKey = `${exchange}:${connectionMode}:${cleanTraderId || 'SUB_API'}`;

  const computeInitialExpanded = useCallback(() => {
    if (!defaultExpanded) return false;
    return sessionCollapsedDrawerMap.get(sessionKey) !== true;
  }, [defaultExpanded, sessionKey]);

  const initialHasLiveSync = Boolean(
    canReadPositions &&
      syncedSnapshot &&
      (syncedSnapshot.isRunning || syncedSnapshot.isRateLimitedCooldown)
  );
  const initialCacheEntry = initialHasLiveSync ? undefined : sessionLastPositionsMap.get(traderCacheKey);
  const initialCacheUsable = Boolean(initialCacheEntry && initialCacheEntry.positions.length > 0);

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

  const autoLoadedKeyRef = useRef<string | null>(null);
  const autoCooldownRefreshRef = useRef<number | null>(null);
  const probeRequestSeqRef = useRef<number>(0);
  const manualOverrideAtRef = useRef<number>(0);
  const lastPositionsRef = useRef<StandardizedLeadPosition[] | null>(lastPositions);
  lastPositionsRef.current = lastPositions;
  const onOkxProbeSuccessRef = useRef(onOkxProbeSuccess);
  onOkxProbeSuccessRef.current = onOkxProbeSuccess;

  useEffect(() => {
    const liveSyncActive = Boolean(
      canReadPositions &&
        syncedSnapshot &&
        (syncedSnapshot.isRunning || syncedSnapshot.isRateLimitedCooldown)
    );
    const cachedSnap = liveSyncActive ? undefined : sessionLastPositionsMap.get(traderCacheKey);
    const cacheUsable = Boolean(cachedSnap && cachedSnap.positions.length > 0);
    setExpanded(computeInitialExpanded());
    setLoading(false);
    setPositions(cacheUsable ? cachedSnap!.positions : []);
    setLastPositions(cacheUsable ? cachedSnap!.positions : null);
    setPosStatus(cacheUsable ? 'ok' : null);
    setWarning(cacheUsable ? cachedSnap?.warning ?? null : null);
    setErrorMsg(null);
    setRateLimitCooldownUntil(null);
    setCooldownSecondsLeft(0);
    setFromCache(cacheUsable);
    setHasLoaded(cacheUsable);
    setManualOverrideSynced(false);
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
      try {
        if (isHiddenMode) {
          const apiKey = String(hiddenApiCredentials?.apiKey || '').trim();
          const apiSecret = String(hiddenApiCredentials?.apiSecret || '').trim();
          const passphrase = String(hiddenApiCredentials?.passphrase || '').trim();
          if (!apiKey || !apiSecret || (exchange === 'OKX' && !passphrase)) {
            if (reqSeq !== probeRequestSeqRef.current) return;
            setPosStatus('error');
            setPositions([]);
            setErrorMsg(
              `尚未配置完整的「${exchange === 'OKX' ? '欧易' : '币安'}」只读小号 API 密钥，请先前往 ① 账户与基建补全`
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
              openTime: Number(p.openTime || p.updateTime || 0) || null,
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

          if (mapped.length === 0 && exchange === 'BINANCE') {
            const wallets: any[] = Array.isArray(data.walletBalances) ? data.walletBalances : [];
            const copyWallet = wallets.find((w) => /copy/i.test(String(w?.walletName || '')));
            const copyBal = copyWallet ? parseFloat(String(copyWallet.balance ?? '')) : NaN;
            const copyBalNote =
              Number.isFinite(copyBal) && copyBal > 0
                ? `检测到币安跟单钱包 (Copy Trading) 余额 ${copyBal.toFixed(2)} USDT，`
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
                    openTime: Number(p.updateTime || 0) || null,
                  };
                });
                nextWarning = `${copyBalNote}小号普通合约无持仓，已通过带单通道直读展示 ${mapped.length} 个活跃持仓`;
              } else {
                const detailHidden = leadJson?.positionShow === false;
                nextWarning = detailHidden
                  ? `${copyBalNote}普通合约 (fapi) 持仓为 0；该带单员已关闭公开持仓 (positionShow=false)，且币安官方未向跟随者开放跟单子钱包持仓只读接口`
                  : `${copyBalNote}普通合约 (fapi) 持仓为 0${
                      leadJson?.error ? `（带单直读：${leadJson.error}）` : '，带单员公开通道当前暂无持仓'
                    }；注意币安官方未向跟随者开放跟单子钱包持仓接口`;
              }
            } else if (copyBalNote) {
              nextWarning = `${copyBalNote}普通合约 (fapi) 持仓为 0（币安官方不通过 fapi 返回跟单子钱包持仓）`;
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
          return;
        }

        const resolvedStatus: 'ok' | 'hidden' | 'error' =
          data.status === 'ok' || data.status === 'hidden' || data.status === 'error'
            ? data.status
            : data.success
              ? 'ok'
              : /未公开|私域|PRIVATE|positionShow=false/i.test(
                    String(data.errorMessage || data.error || '')
                  )
                ? 'hidden'
                : 'error';

        if (resolvedStatus === 'hidden') {
          setRateLimitCooldownUntil(null);
          setPosStatus('hidden');
          setPositions([]);
          setWarning(null);
          setErrorMsg(data.errorMessage || data.error || '该带单员未公开实时持仓');
          setHasLoaded(true);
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
          return;
        }

        const nextPositions: StandardizedLeadPosition[] = Array.isArray(data.positions)
          ? data.positions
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
        setLastPositions(nextPositions);
        setPosStatus('ok');
        setPositions(nextPositions);
        setWarning(data.warning || null);
        setFromCache(Boolean(data.fromCache));
        setHasLoaded(true);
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

  const hasSyncedActive = Boolean(
    canReadPositions &&
      syncedSnapshot &&
      (syncedSnapshot.isRunning ||
        syncedSnapshot.isRateLimitedCooldown ||
        (isHiddenMode &&
          (syncedSnapshot.positions.length > 0 ||
            syncedSnapshot.lastError ||
            syncedSnapshot.channelErrorDetail)))
  );

  const usingSyncedSnapshot = Boolean(hasSyncedActive && !manualOverrideSynced);

  const syncedPositions: StandardizedLeadPosition[] = useMemo(() => {
    if (!hasSyncedActive || !syncedSnapshot) return [];
    return syncedSnapshot.positions.map((p) => {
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
        openTime: Number(p.openTime || p.updateTime || 0) || null,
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
      setLastPositions(syncedPositions);
      setFromCache(false);
    } else if (!syncedSnapshot.isRateLimitedCooldown && !syncedSnapshot.lastError) {
      sessionLastPositionsMap.delete(traderCacheKey);
      setPositions([]);
      setLastPositions([]);
      setFromCache(false);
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
  const effectiveTrace = usingSyncedSnapshot
    ? syncedSnapshot?.okxProbeTrace || []
    : probeTrace.length > 0
      ? probeTrace
      : syncedSnapshot?.okxProbeTrace || [];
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

  const handleToggle = () => {
    if (!canReadPositions) return;
    if (!isHiddenMode && !cleanTraderId) return;
    const next = !expanded;
    setExpanded(next);
    if (defaultExpanded) {
      sessionCollapsedDrawerMap.set(sessionKey, !next);
    }
    if (next) {
      if (isHiddenMode) {
        if (!loading && (!hasLoaded || (syncedSnapshot?.positions.length || 0) === 0 || Boolean(errorMsg))) {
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
    if (defaultExpanded) {
      return (
        <div className="rounded-xl bg-amber-950/30 border border-amber-500/35 px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="flex items-center gap-2 text-amber-200">
            <span className="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-500/40 text-[10px] font-bold text-amber-300 shrink-0">
              未公开
            </span>
            <span>⚠️ 该带单员未公开实时持仓，需通过小号只读 API 监听</span>
          </div>
        </div>
      );
    }

    return (
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <button
          type="button"
          disabled
          title="该带单员未公开持仓，需通过小号只读 API 监听"
          className="px-2.5 py-1 rounded-lg bg-slate-900/70 border border-slate-800 text-[11px] font-semibold text-slate-500 cursor-not-allowed opacity-70 inline-flex items-center gap-1"
        >
          📊 查看当前持仓 ▾
        </button>
        <span className="text-[11px] text-slate-500">
          该带单员未公开持仓，需通过小号只读 API 监听
        </span>
      </div>
    );
  }

  const collapsedLabel = defaultExpanded ? '📊 展开持仓 ▾' : '📊 查看当前持仓 ▾';

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={handleToggle}
          className={`inline-flex items-center gap-1.5 rounded-lg border font-bold transition-colors cursor-pointer ${
            buttonSize === 'sm' ? 'px-3 py-1.5 text-xs' : 'px-2.5 py-1 text-[11px]'
          } ${
            expanded
              ? 'bg-cyan-500/15 border-cyan-500/45 text-cyan-200'
              : 'bg-slate-900 border-slate-700/80 text-slate-300 hover:border-cyan-500/40 hover:text-cyan-200'
          }`}
        >
          <span>{expanded ? '📊 收起持仓 ▴' : collapsedLabel}</span>
          {displayHasLoaded && displayPosStatus === 'ok' && !displayErrorMsg && (
            <span className="px-1.5 py-0.2 rounded bg-slate-800 text-[10px] font-mono text-cyan-300">
              {displayPositions.length}
            </span>
          )}
          {isCooldownWithSnapshot && (
            <span className="px-1.5 py-0.2 rounded bg-amber-950/70 text-[10px] font-semibold text-amber-300">
              冷却中
            </span>
          )}
          {displayHasLoaded && displayPosStatus === 'hidden' && (
            <span className="px-1.5 py-0.2 rounded bg-amber-950/70 text-[10px] font-semibold text-amber-300">
              未公开
            </span>
          )}
          {displayHasLoaded && displayPosStatus === 'error' && !isCooldownWithSnapshot && (
            <span className="px-1.5 py-0.2 rounded bg-rose-950/70 text-[10px] font-semibold text-rose-300">
              异常
            </span>
          )}
        </button>
      </div>

      {expanded && (
        <div className="rounded-xl bg-slate-900/95 border border-slate-800 p-2.5 space-y-2 animate-in fade-in duration-150">
          <div className="flex items-center justify-between gap-2 border-b border-slate-800/80 pb-1.5">
            <div className="flex items-center gap-2 flex-wrap text-[11px] text-slate-400">
              <span className="font-bold text-slate-200">
                {isHiddenMode ? '小号只读探测持仓' : '实时公开持仓'} ({exchange === 'OKX' ? '欧易' : '币安'})
              </span>
              {usingSyncedSnapshot ? (
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 text-emerald-300">
                  {syncedSnapshot?.isRateLimitedCooldown ? '上次监听快照' : '监听实况同步'} ·{' '}
                  {displayPositions.length > 0 ? `${displayPositions.length} 个活跃仓位` : '空仓'}
                </span>
              ) : (
                displayHasLoaded &&
                displayPosStatus === 'ok' &&
                !displayErrorMsg && (
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-300">
                    {displayPositions.length > 0 ? `${displayPositions.length} 个活跃仓位` : '空仓'}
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
            <div className="py-1.5 px-2.5 rounded-lg bg-amber-950/35 border border-amber-500/35 text-[11px] text-amber-200 leading-relaxed">
              ⚠️ {displayNoticeMsg}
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
          ) : displayPosStatus === 'hidden' ? (
            <div className="py-2 px-2.5 rounded-lg bg-amber-950/35 border border-amber-500/35 text-[11px] text-amber-200 flex items-center justify-between gap-2">
              <span>⚠️ {displayErrorMsg || '该带单员未公开实时持仓'}</span>
              <button
                type="button"
                onClick={() => void fetchPositions(true)}
                className="px-2 py-0.5 rounded bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 font-bold shrink-0 cursor-pointer"
              >
                重试
              </button>
            </div>
          ) : (displayPosStatus === 'error' || displayErrorMsg) && !isCooldownWithSnapshot ? (
            <div className="space-y-1.5">
              <div className="py-2 px-2.5 rounded-lg bg-rose-950/35 border border-rose-500/30 text-[11px] text-rose-300 flex items-center justify-between gap-2">
                <span>❌ {displayErrorMsg || '接口请求失败，无法读取实时持仓'}</span>
                <button
                  type="button"
                  onClick={() => void fetchPositions(true)}
                  className="px-2 py-0.5 rounded bg-rose-500/20 hover:bg-rose-500/30 text-rose-200 font-bold shrink-0 cursor-pointer"
                >
                  重试
                </button>
              </div>
              <OkxWhitelistIpAlert variant="compact" errorText={displayErrorMsg} />
            </div>
          ) : displayPosStatus === 'ok' && displayPositions.length === 0 ? (
            <div className="py-3 text-center text-[11px] text-slate-400">
              当前暂无探测到的持仓（若 App 已有跟单开仓，请核对上方提示与通道状态）
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-[11px]">
                <thead>
                  <tr className="text-slate-500 border-b border-slate-800/80">
                    <th className="py-1 pr-2 font-semibold">币种</th>
                    <th className="py-1 px-2 font-semibold">方向 · 杠杆</th>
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
  scoutSlots?: RadarScoutSlotOption[];
  selectedScoutId?: string;
  onNavigateToInfra?: (scoutId?: string) => void;
}

type ScenarioPresetId = 'steady' | 'copier_profit' | 'veteran_180d' | null;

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
        (c.excludeSuspectedMartingale ? 1 : 0)
      : 0)
  );
}

export interface ClientParsedSearchInput {
  raw: string;
  queryType: 'NONE' | 'URL' | 'ID' | 'KEYWORD';
  searchTerm: string;
  resolvedExchange?: 'OKX' | 'BINANCE';
  isDirectId: boolean;
}

export function parseClientSearchInput(rawInput: string): ClientParsedSearchInput {
  const raw = String(rawInput || '').trim();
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
    /(?:binance\.com|okx\.com|lead-details|copy-trading\/account|portfolioId=|uniqueCode=)/i.test(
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
      raw.match(/[?&](?:leadPortfolioId|portfolioId)=(\d{6,24})/i) ||
      (host.includes('binance') ? raw.match(/\b(\d{12,24})\b/) : null);
    const bnId = /^\d{6,24}$/.test(bnParamId) ? bnParamId : bnPathMatch?.[1] || '';
    if (bnId && (host.includes('binance') || /lead-details|portfolioId/i.test(raw))) {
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
      raw.match(/\/copy-trading\/account\/([0-9a-zA-Z_-]{8,32})/i) ||
      raw.match(/[?&]uniqueCode=([0-9a-zA-Z_-]{8,32})/i) ||
      (host.includes('okx')
        ? raw.match(/\b([0-9a-fA-F]{12,24})\b/) || raw.match(/\b(\d{12,24})\b/)
        : null);
    const okxCode = /^[0-9a-zA-Z_-]{8,32}$/.test(okxParamCode)
      ? okxParamCode
      : okxPathMatch?.[1] || '';
    if (okxCode && (host.includes('okx') || /\/account\/|uniqueCode/i.test(raw))) {
      return {
        raw,
        queryType: 'URL',
        searchTerm: okxCode,
        resolvedExchange: 'OKX',
        isDirectId: true,
      };
    }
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
    };
  }

  return {
    raw,
    queryType: 'KEYWORD',
    searchTerm: raw,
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
    parsedQuery.queryType === 'URL' && parsedQuery.resolvedExchange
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
  if (exact && exact.traders.length > 0) return exact.traders;
  const byEx = lastSuccessTradersByExchange.get(ex);
  if (byEx && byEx.length > 0) return byEx;
  if (ex !== 'ALL') {
    const fromAll = lastSuccessTradersByExchange.get('ALL')?.filter((t) => t.exchange === ex);
    if (fromAll && fromAll.length > 0) return fromAll;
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
  const [minLeadDays, setMinLeadDays] = useState<number>(0);
  const [maxDrawdownPct, setMaxDrawdownPct] = useState<number>(0);
  const [minWinRatePct, setMinWinRatePct] = useState<number>(0);
  const [minRoi30dPct, setMinRoi30dPct] = useState<number>(0);
  const [minAumUsd, setMinAumUsd] = useState<number>(0);
  const [minSharpe, setMinSharpe] = useState<number | undefined>(undefined);
  const [onlyCopierProfitable, setOnlyCopierProfitable] = useState(false);
  const [excludeSuspectedMartingale, setExcludeSuspectedMartingale] = useState(false);

  const [rawTraders, setRawTraders] = useState<StandardizedLeadTrader[]>([]);
  const [loading, setLoading] = useState(false);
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
  } | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [assigningTraderKey, setAssigningTraderKey] = useState<string | null>(null);
  const [assignInviteDraftMap, setAssignInviteDraftMap] = useState<Record<string, string>>({});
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
      if (nextExchange === exchange) return;
      const cacheKey = buildClientSearchCacheKey(
        nextExchange,
        period,
        submittedKeyword,
        isCloudRelayActive ? 'CLOUD_RELAY' : 'LOCAL_DIRECT',
        normalizedRelayUrl
      );
      const cached = clientSearchCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now() && cached.traders.length > 0) {
        setRawTraders(cached.traders);
        setExchangeErrors(cached.exchangeErrors || {});
        setFromCache(cached.fromCache || { OKX: true, BINANCE: true });
        setSearchMeta(cached.searchMeta || null);
      } else {
        const fallback = getFallbackTradersForExchange(nextExchange, cacheKey);
        setRawTraders(fallback);
        setExchangeErrors({});
      }
      setErrorMsg(null);
      setExchange(nextExchange);
    },
    [exchange, period, submittedKeyword, isCloudRelayActive, normalizedRelayUrl]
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
    (excludeSuspectedMartingale ? 1 : 0);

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

  const applyScenarioPreset = (preset: Exclude<ScenarioPresetId, null>) => {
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
        setLoading(false);
        return;
      }

      // 冷却期间拦截无意义的币安本地直连刷新点击，直接保底展示上次缓存列表（云端中转激活时不拦截）
      if (
        !isCloudRelayActive &&
        (exchange === 'BINANCE' || exchange === 'ALL') &&
        globalBinanceCooldownUntil > now
      ) {
        syncBinanceCooldown(globalBinanceCooldownUntil);
        if (forceRefresh) {
          const fallback = getFallbackTradersForExchange(
            exchange,
            cacheKey,
            rawTradersRef.current
          );
          if (fallback.length > 0) {
            setRawTraders(fallback);
          }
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
            setLoading(false);
            return;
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

        const fallbackTraders =
          incomingTraders.length === 0 && hitBinanceRateLimit
            ? getFallbackTradersForExchange(exchange, cacheKey, rawTradersRef.current)
            : [];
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
        if (!data.success && data.error && finalTraders.length === 0) {
          setErrorMsg(data.error);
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

        const fallback = getFallbackTradersForExchange(
          exchange,
          cacheKey,
          rawTradersRef.current
        );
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

  const handleSubmitSearch = useCallback(() => {
    const trimmed = keyword.trim();
    const parsed = parseClientSearchInput(trimmed);
    if (
      parsed.queryType === 'URL' &&
      parsed.resolvedExchange &&
      exchange !== 'ALL' &&
      exchange !== parsed.resolvedExchange
    ) {
      handleManualSelectExchange(parsed.resolvedExchange);
    }
    if (trimmed === submittedKeyword) {
      void fetchTraders(true);
    } else {
      setSubmittedKeyword(trimmed);
    }
  }, [keyword, submittedKeyword, exchange, fetchTraders, handleManualSelectExchange]);

  const handleClearSearch = useCallback(() => {
    setKeyword('');
    setSubmittedKeyword('');
    setSearchMeta(null);
  }, []);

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
    <div className="fixed inset-0 z-[10020] bg-slate-950/85 backdrop-blur-md flex items-center justify-center p-4 animate-in fade-in duration-150">
      <div className="w-full max-w-6xl max-h-[92vh] bg-slate-900 border border-slate-700/80 rounded-2xl shadow-2xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 py-3.5 bg-slate-950/80 border-b border-slate-800 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center text-indigo-400">
              <Sparkles size={20} />
            </div>
            <div>
              <h2 className="text-base font-black text-white tracking-tight flex items-center gap-2 flex-wrap">
                全网带单员搜索雷达
                <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-indigo-500/15 text-indigo-300 border border-indigo-500/30">
                  OKX + BINANCE 量化严选引擎
                </span>
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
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
        <div className="px-5 py-2.5 bg-slate-950/55 border-b border-slate-800 flex flex-wrap items-center justify-between gap-3">
          <div className="inline-flex p-1 rounded-xl bg-slate-950 border border-slate-800 gap-1">
            <button
              type="button"
              onClick={() => setRadarViewTab('DISCOVERY')}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-black flex items-center gap-1.5 transition-all cursor-pointer ${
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
              className={`px-3.5 py-1.5 rounded-lg text-xs font-black flex items-center gap-1.5 transition-all cursor-pointer ${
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
            <span>
              {radarViewTab === 'DISCOVERY'
                ? '切换标签不清空已输入的搜索词与多条件筛选状态'
                : '观察池默认展示本地缓存快照（严禁自动批量请求），按需串行刷新防限流'}
            </span>
          </div>
        </div>

        {radarViewTab === 'DISCOVERY' ? (
          <>
            {/* Beginner Plain-Chinese Tip Banner */}
            <div className="mx-5 mt-3 px-4 py-2 rounded-xl bg-emerald-950/35 border border-emerald-500/30 flex items-start gap-2.5">
              <CheckCircle2 size={15} className="text-emerald-400 shrink-0 mt-0.5" />
              <div className="text-[11px] text-emerald-100/90 leading-relaxed">
                <span className="font-bold text-emerald-300">小白防踩坑建议：</span>
                点击下方「✨ AI 智能严选」可自动筛除带单不足30天、回撤超15%、跟单者整体亏损与短周期100%胜率扛单账号；搭配「仅看公开持仓」，满员大佬也能 0 密钥模拟试跑！
              </div>
            </div>

            {/* Filter Toolbar */}
            <div className="px-5 py-3 border-b border-slate-800 space-y-2.5">
          {/* Row 1: Exchange + Search + Period + Sort + Refresh */}
          <div className="flex flex-wrap items-center justify-between gap-2.5">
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
                disabled={loading || isBinanceCooldownActiveForCurrentView}
                title={
                  isBinanceCooldownActiveForCurrentView
                    ? `币安公开接口冷却中（剩余 ${cooldownSecRemaining}s），请等待倒计时结束`
                    : '执行远程搜索'
                }
                className="px-3.5 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-xs font-bold text-white flex items-center gap-1.5 border border-indigo-400/50 shadow shrink-0 disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed transition-colors"
              >
                <Search size={13} />
                {isBinanceCooldownActiveForCurrentView ? `冷却 ${cooldownSecRemaining}s` : '搜索'}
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
            </div>
          )}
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
        <div className="flex-1 overflow-y-auto p-5 space-y-3 custom-scrollbar">
          {loading && rawTraders.length === 0 ? (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {[1, 2, 3, 4].map((i) => (
                <div
                  key={i}
                  className="h-44 rounded-xl bg-slate-950/70 border border-slate-800 animate-pulse p-4"
                />
              ))}
            </div>
          ) : errorMsg && rawTraders.length === 0 ? (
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
          ) : rawTraders.length === 0 &&
            ((exchange !== 'ALL' && exchangeErrors[exchange]) ||
              (exchange === 'ALL' && Object.keys(exchangeErrors).length > 0)) ? (
            <div className="py-12 text-center space-y-3 max-w-xl mx-auto">
              <AlertCircle size={32} className="mx-auto text-amber-400" />
              <div className="text-sm font-bold text-amber-200">
                {exchange === 'BINANCE'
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
                <p className="text-xs text-amber-200/90 bg-amber-950/30 border border-amber-500/30 rounded-xl px-4 py-2.5 leading-relaxed">
                  未通过昵称找到？请直接从交易所 App 复制该带单员的「主页链接」或「带单 ID」粘贴到上方搜索框，可 100% 精准直连
                </p>
                <div className="flex items-center justify-center gap-2 pt-1">
                  <button
                    type="button"
                    disabled={isBinanceCooldownActiveForCurrentView}
                    onClick={() => void fetchTraders(true)}
                    className="px-3.5 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:bg-slate-800 disabled:text-slate-400 text-xs font-bold text-white cursor-pointer disabled:cursor-not-allowed"
                  >
                    {isBinanceCooldownActiveForCurrentView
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
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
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
                    className="rounded-xl bg-slate-950/85 border border-slate-800 hover:border-indigo-500/50 transition-all p-4 flex flex-col justify-between gap-2.5"
                  >
                    {/* Card Top: Identity + Visibility Badge + Scout Score */}
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-center gap-3 min-w-0">
                        {trader.avatar ? (
                          <img
                            src={trader.avatar}
                            alt={trader.nickname}
                            className="w-11 h-11 rounded-full object-cover border border-slate-700 shrink-0 bg-slate-800"
                            onError={(e) => {
                              (e.currentTarget as HTMLImageElement).style.display = 'none';
                            }}
                          />
                        ) : (
                          <div className="w-11 h-11 rounded-full bg-indigo-600/25 border border-indigo-500/40 flex items-center justify-center text-sm font-black text-indigo-300 shrink-0">
                            {trader.nickname.slice(0, 2).toUpperCase()}
                          </div>
                        )}

                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-sm font-bold text-white truncate max-w-[170px]">
                              {trader.nickname}
                            </span>
                            <span
                              className={`text-[10px] font-mono font-bold px-1.5 py-0.5 rounded border ${
                                trader.exchange === 'OKX'
                                  ? 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30'
                                  : 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                              }`}
                            >
                              {trader.exchange}
                            </span>
                            {trader.isFull && (
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 border border-slate-700">
                                已满员
                              </span>
                            )}
                          </div>

                          <div className="flex items-center gap-1.5 mt-1 text-[11px] font-mono text-slate-500">
                            <span className="truncate max-w-[165px]">ID: {trader.traderId}</span>
                            <button
                              type="button"
                              onClick={() => handleCopyId(trader.traderId)}
                              className="text-slate-500 hover:text-indigo-300"
                              title="复制带单员 ID"
                            >
                              {copiedId === trader.traderId ? (
                                <Check size={12} className="text-emerald-400" />
                              ) : (
                                <Copy size={12} />
                              )}
                            </button>
                          </div>
                        </div>
                      </div>

                      {/* Right Top: Favorite Star + Scout Score Gauge */}
                      <div className="flex items-start gap-2 shrink-0">
                        {(() => {
                          const favKey = makeFavoriteTraderKey(trader.exchange, trader.traderId);
                          const isFav = favoriteKeySet.has(favKey);
                          return (
                            <button
                              type="button"
                              onClick={() => handleToggleFavorite(trader)}
                              title={isFav ? '从我的收藏观察池移除' : '加入 ⭐ 我的收藏观察池'}
                              className={`px-2.5 py-1.5 rounded-xl border text-[11px] font-bold flex items-center gap-1 transition-all cursor-pointer ${
                                isFav
                                  ? 'bg-amber-500/20 border-amber-400/60 text-amber-300 hover:bg-amber-500/30 shadow-sm'
                                  : 'bg-slate-900/90 border-slate-700 text-slate-300 hover:border-amber-400/50 hover:text-amber-200'
                              }`}
                            >
                              <Star
                                size={12}
                                className={isFav ? 'fill-amber-400 text-amber-400' : ''}
                              />
                              {isFav ? '★ 已收藏' : '☆ 收藏'}
                            </button>
                          );
                        })()}

                        <div
                          className={`px-2.5 py-1.5 rounded-xl border text-center shrink-0 ${scoreColor}`}
                          title="Scout Score 综合评分（0~100），综合收益、回撤、带单天数、跟单者盈利与夏普比率评估"
                        >
                          <div className="text-[10px] uppercase tracking-wider opacity-80">
                            Scout Score
                          </div>
                          <div className="text-lg font-black leading-tight font-mono">
                            {trader.scoutScore}
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* Visibility + AI Diagnostic Tags */}
                    <div className="flex flex-wrap items-center gap-1.5">
                      {trader.isPositionPublic ? (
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

                      {trader.isPrivate && (
                        <span
                          title={trader.privateDetectReason || '交易所私域带单项目，需邀请码并在小号端受邀加入'}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg text-[11px] font-bold bg-indigo-500/15 text-indigo-200 border border-indigo-400/45"
                        >
                          🔒 私域项目 · 需邀请码
                        </span>
                      )}

                      {(trader.aiTags || []).map((tag) => {
                        const isWarn = tag.includes('⚠️');
                        return (
                          <span
                            key={tag}
                            className={`text-[10px] font-semibold px-2 py-0.5 rounded-md border ${
                              isWarn
                                ? 'bg-rose-950/60 text-rose-300 border-rose-500/35'
                                : 'bg-indigo-950/60 text-indigo-200 border-indigo-500/30'
                            }`}
                          >
                            {tag}
                          </span>
                        );
                      })}
                    </div>

                    {/* Quantitative Metrics Grid (2 rows x 4 cols) */}
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 bg-slate-900/90 border border-slate-800/80 rounded-xl p-2.5 text-center">
                      <div>
                        <div className="text-[10px] text-slate-500">{activePeriodLabel}收益</div>
                        <div
                          className={`text-xs font-bold font-mono ${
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
                        <div className="text-[10px] text-slate-500">{secondaryLabel}</div>
                        <div
                          className={`text-xs font-bold font-mono ${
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
                        <div className="text-[10px] text-slate-500">胜率</div>
                        <div className="text-xs font-bold font-mono text-cyan-300">
                          {trader.winRate.toFixed(1)}%
                        </div>
                      </div>

                      <div>
                        <div className="text-[10px] text-slate-500">最大回撤</div>
                        <div
                          className={`text-xs font-bold font-mono ${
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
                        <div className="text-[10px] text-slate-500">跟单者盈亏</div>
                        <div
                          className={`text-xs font-bold font-mono ${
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
                        <div className="text-[10px] text-slate-500">夏普 / 回撤比</div>
                        <div
                          className="text-xs font-bold font-mono text-indigo-300"
                          title="左：夏普比率（越高越稳健）；右：收益回撤比（越高性价比越高）"
                        >
                          {sharpeText} / {calmarText}
                        </div>
                      </div>

                      <div>
                        <div className="text-[10px] text-slate-500">带单规模</div>
                        <div className="text-xs font-bold font-mono text-slate-200">
                          {formatMoney(trader.aum)}
                        </div>
                      </div>

                      <div>
                        <div className="text-[10px] text-slate-500 flex items-center justify-center gap-0.5">
                          <Clock size={10} /> 天数
                        </div>
                        <div className="text-xs font-bold font-mono text-slate-200">
                          {trader.leadDays}天
                        </div>
                      </div>
                    </div>

                    {/* One-line AI Diagnostic Summary */}
                    {trader.aiSummary && (
                      <div className="px-2.5 py-1.5 rounded-lg bg-slate-900/70 border border-slate-800/80 text-[11px] text-slate-300 leading-snug">
                        <span className="font-bold text-indigo-300 mr-1">AI 简评:</span>
                        {trader.aiSummary}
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
                        <div className="space-y-2 pt-0.5">
                          <div className="flex items-center justify-between gap-2">
                            <div className="text-[11px] text-slate-400 flex flex-wrap items-center gap-x-3 gap-y-1">
                              <span className="inline-flex items-center gap-1">
                                <Users size={12} className="text-slate-500" />
                                跟单人数：
                                {trader.copyTraderCount ?? '--'}
                                {trader.maxCopyTraderCount ? ` / ${trader.maxCopyTraderCount}` : ''}
                              </span>
                              {typeof trader.leadTraderEquity === 'number' &&
                                trader.leadTraderEquity > 0 && (
                                  <span className="text-slate-400">
                                    自有资金：
                                    <span className="font-mono text-slate-200">
                                      {formatMoney(trader.leadTraderEquity)}
                                    </span>
                                  </span>
                                )}
                            </div>

                            {hasSlotSelector ? (
                              <button
                                type="button"
                                onClick={() =>
                                  setAssigningTraderKey((cur) =>
                                    cur === cardKey ? null : cardKey
                                  )
                                }
                                className={`px-3.5 py-1.5 rounded-xl text-xs font-bold text-white flex items-center gap-1.5 shadow-lg transition-all active:scale-95 shrink-0 cursor-pointer ${
                                  isAssignOpen
                                    ? 'bg-slate-700 hover:bg-slate-600'
                                    : 'bg-indigo-600 hover:bg-indigo-500 shadow-indigo-950/50'
                                }`}
                              >
                                <TrendingUp size={13} />
                                {isAssignOpen ? '收起指派' : '指派侦察兵'}
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => {
                                  onSelectTrader(trader);
                                  onClose();
                                }}
                                className="px-3.5 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-xs font-bold text-white flex items-center gap-1.5 shadow-lg shadow-indigo-950/50 transition-all active:scale-95 shrink-0 cursor-pointer"
                              >
                                <TrendingUp size={13} />
                                一键绑定到此侦察兵
                              </button>
                            )}
                          </div>

                          {isAssignOpen && chosenSlot && (
                            <div className="p-2.5 rounded-xl bg-slate-900/95 border border-indigo-500/40 space-y-2 text-xs">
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
                                    const rawDraft = (assignInviteDraftMap[cardKey] || '').trim();
                                    const parsedInvite = rawDraft ? parseLeadInviteInput(rawDraft) : null;
                                    const cleanInvite = parsedInvite?.cleanInviteCode || rawDraft || undefined;
                                    onSelectTrader(
                                      cleanInvite || trader.isPrivate
                                        ? {
                                            ...trader,
                                            isPrivate: Boolean(trader.isPrivate || cleanInvite),
                                            ...(cleanInvite ? { inviteCode: cleanInvite } : {}),
                                          }
                                        : trader,
                                      chosenSlot.id
                                    );
                                    onClose();
                                  }}
                                  className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:bg-slate-800 disabled:text-slate-500 text-white font-black cursor-pointer disabled:cursor-not-allowed shrink-0"
                                >
                                  确认指派
                                </button>
                              </div>

                              {(trader.isPrivate || !trader.isPositionPublic) && (
                                <div className="flex flex-wrap items-center gap-2">
                                  <input
                                    type="text"
                                    value={assignInviteDraftMap[cardKey] ?? trader.inviteCode ?? ''}
                                    onChange={(e) =>
                                      setAssignInviteDraftMap((prev) => ({
                                        ...prev,
                                        [cardKey]: e.target.value,
                                      }))
                                    }
                                    placeholder="若为私域带单，可在此粘贴邀请码或邀请链接（选填，指派后也可在 2 区编辑）"
                                    className="flex-1 min-w-[220px] px-2.5 py-1.5 rounded-lg bg-slate-950 border border-indigo-500/40 text-[11px] text-indigo-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-400"
                                  />
                                  {(assignInviteDraftMap[cardKey] || '').trim() && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setAssignInviteDraftMap((prev) => ({ ...prev, [cardKey]: '' }))
                                      }
                                      className="px-2 py-1 rounded-lg bg-slate-800 text-[10px] text-slate-300 cursor-pointer"
                                    >
                                      清除
                                    </button>
                                  )}
                                </div>
                              )}

                              {chosenSlot.lockedExchange &&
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

                              {isHiddenToPublicMismatch ? (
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
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })()}

                    {/* On-demand Live Positions Accordion */}
                    <div className="pt-1.5 border-t border-slate-800/70">
                      <TraderLivePositionsDrawer
                        exchange={trader.exchange}
                        traderId={trader.traderId}
                        isPositionPublic={trader.isPositionPublic}
                      />
                    </div>
                  </div>
                );
              })}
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

                        {/* Footer: Assign to Scout Slot */}
                        <div className="space-y-2 pt-0.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[11px] text-slate-500">
                              收藏于 {new Date(fav.favoritedAt).toLocaleDateString()}
                            </span>

                            {hasSlotSelector ? (
                              <button
                                type="button"
                                onClick={() =>
                                  setAssigningTraderKey((cur) =>
                                    cur === cardKey ? null : cardKey
                                  )
                                }
                                className={`px-3.5 py-1.5 rounded-xl text-xs font-bold text-white flex items-center gap-1.5 shadow-lg transition-all active:scale-95 shrink-0 cursor-pointer ${
                                  isAssignOpen
                                    ? 'bg-slate-700 hover:bg-slate-600'
                                    : 'bg-indigo-600 hover:bg-indigo-500 shadow-indigo-950/50'
                                }`}
                              >
                                <TrendingUp size={13} />
                                {isAssignOpen ? '收起指派' : '指派侦察兵'}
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

                          {isAssignOpen && chosenSlot && (
                            <div className="p-2.5 rounded-xl bg-slate-900/95 border border-indigo-500/40 space-y-2 text-xs">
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

                              {chosenSlot.lockedExchange &&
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

                              {isHiddenToPublicMismatch ? (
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
                              )}
                            </div>
                          )}
                        </div>

                        {/* On-demand Live Positions Accordion (Never auto-loads in Favorites) */}
                        <div className="pt-1.5 border-t border-slate-800/70">
                          <TraderLivePositionsDrawer
                            exchange={fav.exchange}
                            traderId={fav.traderId}
                            isPositionPublic={fav.isPositionPublic}
                            defaultExpanded={false}
                            autoLoad={false}
                          />
                        </div>
                      </div>
                    );
                  })}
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
