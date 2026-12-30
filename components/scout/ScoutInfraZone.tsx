import React, { useEffect, useRef, useState } from 'react';
import { EditableNumberInput } from '../common/EditableNumberInput';
import {
  Activity,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  ExternalLink,
  Gift,
  Globe,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
  Trash2,
  Upload,
  Users,
} from 'lucide-react';
import { copySignalEngine } from '../../src/copySignal/copySignalEngine';
import { copySignalStore } from '../../src/copySignal/copySignalStore';
import { dualExchangeWsClient } from '../../src/realtime/dualExchangeWsClient';
import { formatFetchErrorMessage, resilientFetch } from '../../src/utils/apiFetch';
import {
  CopySignalPersistedState,
  formatScoutDisplayLabel,
  normalizeScoutRemark,
  parseScoutTargetKey,
  ScoutAccountConfig,
} from '../../src/copySignal/copySignalTypes';
import { SystemSettings } from '../../types';
import {
  ConnectionMode,
  DEFAULT_EXTRA_CONFIG,
  getBoundLeadTraderDisplay,
  MonitorSnapshotData,
  resolveHiddenApiChannelDisplay,
  ScoutProExtraConfig,
  ScoutReferralConfigData,
} from '../ScoutConfigPanel';
import {
  COMMERCIAL_RELAY_UPDATED_EVENT,
  CommercialRelayConfig,
  LeadTraderModeConfig,
  loadCommercialRelayConfig,
  normalizeCommercialRelayUrl,
  saveCommercialRelayConfig,
} from './scoutInfraStorage';
import { ScoutTermTooltip, TermWithTooltip } from './ScoutTermTooltip';
import {
  LeadTraderProfileLink,
  resolveScoutBoundTraderProfileUrl,
} from './LeadTraderProfileLink';
import {
  DualExchangeWsDiagnosticsBar,
  MainAccountWsMiniBadge,
} from './DualExchangeWsDiagnosticsBar';
import { OkxWhitelistIpAlert } from './OkxWhitelistIpAlert';
import { extractIpFromOkxError } from '../../utils/okxIpWhitelist';
import { TraderLivePositionsDrawer } from '../LeadTraderSearchModal';

interface ScoutApiDraft {
  exchange: 'OKX' | 'BINANCE';
  apiKey: string;
  apiSecret: string;
  passphrase: string;
  dirty?: boolean;
}

interface ScoutApiTestState {
  testing: boolean;
  status?: 'OK' | 'ERROR';
  balanceUsdt?: number | null;
  totalBalance?: number | null;
  fundingUsdt?: number | null;
  usedMargin?: number | null;
  copyWalletUsdt?: number | null;
  copyWalletError?: string;
  balanceError?: string;
  okxProbeTrace?: string[];
  lastProbeAt?: number;
  positionsCount?: number;
  message?: string;
  okxSeenIp?: string | null;
  expectedEgressIp?: string | null;
}

function formatApiVerifyFailReason(raw?: string): string {
  const msg = (raw || '').trim();
  if (!msg) return '';
  if (/50114|passphrase/i.test(msg)) return 'Passphrase 错误';
  if (/50113|invalid sign|signature/i.test(msg)) return 'Secret 签名错误';
  if (/50110|ip.*whitelist|your\s+ip\b.*not\s+included|白名单|permission denied/i.test(msg)) {
    const ip = extractIpFromOkxError(msg);
    return ip ? `IP 受限 ${ip}` : 'IP 受限';
  }
  if (/50111|invalid ok-access-key|invalid api-key|-2015|-2014|api-key format/i.test(msg)) {
    return '密钥或权限错误';
  }
  return msg.length > 24 ? `${msg.slice(0, 24)}…` : msg;
}

export interface ScoutInfraZoneProps {
  systemSettings?: SystemSettings;
  onUpdateSystemSetting?: (key: keyof SystemSettings, value: any) => void;
  storeState: CopySignalPersistedState;
  proExtrasMap: Record<string, ScoutProExtraConfig>;
  maxSimScouts: number;
  leadTraderMode: LeadTraderModeConfig;
  onUpdateLeadTraderMode: (next: LeadTraderModeConfig) => void;
  monitorSnapshot: MonitorSnapshotData | null;
  referralConfig: ScoutReferralConfigData;
  copiedInvite: 'OKX' | 'BINANCE' | null;
  onCopyInviteCode: (ex: 'OKX' | 'BINANCE') => void;
  onAddScout: () => void;
  onRemoveScout: (scoutId: string) => void;
  onSwitchScoutChannel: (scoutId: string, mode: ConnectionMode) => void;
  onSaveScoutReadOnlyApi: (
    scoutId: string,
    payload: {
      exchange: 'OKX' | 'BINANCE';
      apiKey: string;
      apiSecret: string;
      passphrase: string;
    }
  ) => void;
  onGoToSelectionZone: (scoutId?: string) => void;
  onBackupImported: () => void;
  onNavigateToLeadDashboard: () => void;
  showToast: (type: 'success' | 'warn' | 'error', text: string) => void;
}

export const ScoutInfraZone: React.FC<ScoutInfraZoneProps> = ({
  systemSettings,
  onUpdateSystemSetting,
  storeState,
  proExtrasMap,
  maxSimScouts,
  leadTraderMode,
  onUpdateLeadTraderMode,
  monitorSnapshot,
  referralConfig,
  copiedInvite,
  onCopyInviteCode,
  onAddScout,
  onRemoveScout,
  onSwitchScoutChannel,
  onSaveScoutReadOnlyApi,
  onGoToSelectionZone,
  onBackupImported,
  onNavigateToLeadDashboard,
  showToast,
}) => {
  const [execTestState, setExecTestState] = useState<{
    BINANCE?: { testing: boolean; ok?: boolean; text?: string };
    OKX?: {
      testing: boolean;
      ok?: boolean;
      text?: string;
      okxSeenIp?: string | null;
      expectedEgressIp?: string | null;
    };
  }>({});
  const [apiDrafts, setApiDrafts] = useState<Record<string, ScoutApiDraft>>({});
  const [apiTestMap, setApiTestMap] = useState<Record<string, ScoutApiTestState>>({});
  const [reconnectingWsMap, setReconnectingWsMap] = useState<Record<string, boolean>>({});
  const [confirmDeleteScoutId, setConfirmDeleteScoutId] = useState<string | null>(null);
  const [editingRemarkScoutId, setEditingRemarkScoutId] = useState<string | null>(null);
  const [remarkDraft, setRemarkDraft] = useState<string>('');
  const cancelRemarkEditRef = useRef<boolean>(false);
  const [blacklistDraft, setBlacklistDraft] = useState<string>(() =>
    (Array.isArray(storeState?.globalConfig?.symbolBlacklist)
      ? storeState.globalConfig.symbolBlacklist
      : []
    ).join(', ')
  );
  const backupInputRef = useRef<HTMLInputElement | null>(null);
  const [relayConfig, setRelayConfig] = useState<CommercialRelayConfig>(() =>
    loadCommercialRelayConfig()
  );
  const [relayCardExpanded, setRelayCardExpanded] = useState<boolean>(
    () => loadCommercialRelayConfig().mode === 'CLOUD_RELAY'
  );
  const [relayTestState, setRelayTestState] = useState<{
    testing: boolean;
    ok?: boolean;
    latencyMs?: number;
    cachedCount?: number;
    lastUpdatedAt?: number | null;
    message?: string;
  }>({ testing: false });

  useEffect(() => {
    const syncRelay = () => {
      const latest = loadCommercialRelayConfig();
      setRelayConfig(latest);
    };
    window.addEventListener(COMMERCIAL_RELAY_UPDATED_EVENT, syncRelay);
    window.addEventListener('storage', syncRelay);
    return () => {
      window.removeEventListener(COMMERCIAL_RELAY_UPDATED_EVENT, syncRelay);
      window.removeEventListener('storage', syncRelay);
    };
  }, []);

  const updateRelayConfig = (patch: Partial<CommercialRelayConfig>) => {
    setRelayConfig((prev) => {
      const next: CommercialRelayConfig = { ...prev, ...patch };
      saveCommercialRelayConfig(next, 'ScoutInfraZone');
      return next;
    });
  };

  const commitRemarkEdit = (scout: ScoutAccountConfig) => {
    if (cancelRemarkEditRef.current) {
      cancelRemarkEditRef.current = false;
      setEditingRemarkScoutId(null);
      return;
    }
    const prevRemark = normalizeScoutRemark(scout.remark);
    const nextRemark = normalizeScoutRemark(remarkDraft);
    setEditingRemarkScoutId(null);
    if (nextRemark === prevRemark) return;
    copySignalStore.updateScoutPatch(scout.id, { remark: nextRemark });
    showToast(
      'success',
      nextRemark
        ? `已更新「${scout.name}」备注为「${nextRemark}」，2/3/4区已自动同步`
        : `已清空「${scout.name}」备注，2/3/4区已自动同步`
    );
  };

  const handleReconnectScoutWs = async (scout: ScoutAccountConfig, exchange: 'OKX' | 'BINANCE') => {
    setReconnectingWsMap((prev) => ({ ...prev, [scout.id]: true }));
    try {
      dualExchangeWsClient.reconnectChannel(`SCOUT::${scout.id}::${exchange}`);
      const resp = await resilientFetch('/api/scout/monitor/reconnect-ws', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scoutId: scout.id }),
        timeoutMs: 12000,
        retries: 1,
      });
      const data = await resp.json().catch(() => null);
      if (resp.ok && data?.success) {
        if (data.monitor) {
          dualExchangeWsClient.ingestBackendSnapshot(data.monitor);
        }
        showToast('success', `已触发「${formatScoutDisplayLabel(scout)}」私有 WS 重连与快照对齐`);
      } else {
        showToast('error', data?.error || `触发 WS 重连失败 (HTTP ${resp.status})`);
      }
    } catch (err: any) {
      showToast('error', formatFetchErrorMessage(err, '触发 WS 重连网络异常'));
    } finally {
      setReconnectingWsMap((prev) => ({ ...prev, [scout.id]: false }));
    }
  };

  const handleTestRelayConnectivity = async () => {
    const cleanUrl = normalizeCommercialRelayUrl(relayConfig.relayUrl);
    if (!cleanUrl) {
      const msg = '请填写合法的中转服务器地址（需以 http:// 或 https:// 开头）';
      setRelayTestState({ testing: false, ok: false, message: msg });
      showToast('warn', msg);
      return;
    }
    setRelayTestState({ testing: true });
    try {
      const resp = await fetch('/api/scout/relay/health', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          relayUrl: cleanUrl,
          accessToken: relayConfig.accessToken.trim(),
        }),
      });
      const data = await resp.json().catch(() => null);
      if (resp.ok && data?.ok) {
        const updatedText =
          typeof data.lastUpdatedAt === 'number' && data.lastUpdatedAt > 0
            ? ` · 上次缓存刷新 ${new Date(data.lastUpdatedAt).toLocaleTimeString()}`
            : '';
        const msg = `${data.message || `连通成功 (${data.latencyMs}ms)`}${updatedText}`;
        setRelayTestState({
          testing: false,
          ok: true,
          latencyMs: data.latencyMs,
          cachedCount: data.cachedCount,
          lastUpdatedAt: data.lastUpdatedAt,
          message: msg,
        });
        showToast('success', `云端中转服务器 ${msg}`);
      } else {
        const errText = data?.error || data?.message || `连通失败 (HTTP ${resp.status})`;
        setRelayTestState({
          testing: false,
          ok: false,
          latencyMs: data?.latencyMs,
          message: errText,
        });
        showToast('error', `中转连通失败：${errText}`);
      }
    } catch (err: any) {
      const errText = err?.message || '中转服务器连通性检测异常';
      setRelayTestState({ testing: false, ok: false, message: errText });
      showToast('error', errText);
    }
  };

  // 将 store 中的侦察兵密钥配置同步到本地草稿（不覆盖用户正在编辑的脏表单）
  useEffect(() => {
    setApiDrafts((prev) => {
      const next: Record<string, ScoutApiDraft> = {};
      for (const s of Array.isArray(storeState?.scouts) ? storeState.scouts : []) {
        const extra = proExtrasMap[s.id];
        const resolvedEx: 'OKX' | 'BINANCE' =
          extra?.uiExchange || (s.exchange === 'OKX' ? 'OKX' : 'BINANCE');
        const existing = prev[s.id];
        if (existing?.dirty) {
          next[s.id] = existing;
        } else {
          next[s.id] = {
            exchange: resolvedEx,
            apiKey: s.apiKey || '',
            apiSecret: s.apiSecret || '',
            passphrase: s.passphrase || '',
            dirty: false,
          };
        }
      }
      return next;
    });
  }, [storeState.scouts, proExtrasMap]);


  const hasBinanceMain = Boolean(
    systemSettings?.binanceApiKey?.trim() && systemSettings?.binanceApiSecret?.trim()
  );
  const hasOkxMain = Boolean(
    systemSettings?.okxApiKey?.trim() &&
      systemSettings?.okxApiSecret?.trim() &&
      systemSettings?.okxPassphrase?.trim()
  );

  // 测试执行主账户连通性
  const handleTestExecutionApi = async (ex: 'BINANCE' | 'OKX') => {
    if (ex === 'BINANCE') {
      const apiKey = (systemSettings?.binanceApiKey || '').trim();
      const apiSecret = (systemSettings?.binanceApiSecret || '').trim();
      if (!apiKey || !apiSecret) {
        setExecTestState((prev) => ({
          ...prev,
          BINANCE: { testing: false, ok: false, text: '请先填写币安主账号 API Key 与 Secret Key' },
        }));
        return;
      }
      setExecTestState((prev) => ({ ...prev, BINANCE: { testing: true } }));
      const start = Date.now();
      const timeoutMs = 14000;
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      let timedOut = false;
      const timeoutTimer = controller
        ? window.setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, timeoutMs)
        : null;
      try {
        const targetUrl =
          typeof window !== 'undefined' &&
          (window.location.protocol === 'file:' || !window.location.origin.startsWith('http'))
            ? 'http://127.0.0.1:3000/api/binance/validate-and-balance'
            : '/api/binance/validate-and-balance';
        const resp = await fetch(targetUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ apiKey, apiSecret, force: true }),
          ...(controller ? { signal: controller.signal } : {}),
        });
        const data = await resp.json().catch(() => null);
        const ms = Date.now() - start;
        if (resp.ok && data?.success) {
          const bal = Number(data.availableBalance ?? data.totalWalletBalance ?? data.balance ?? 0);
          const fallbackNote = data.usedDirectFallback ? ' · 代理异常已回退直连' : '';
          const text = `连通成功 (${ms}ms) · 可用余额 ${
            Number.isFinite(bal) ? bal.toFixed(2) : '--'
          } USDT${fallbackNote}`;
          setExecTestState((prev) => ({ ...prev, BINANCE: { testing: false, ok: true, text } }));
          showToast('success', `币安执行主账户 ${text}`);
        } else {
          const errText = data?.error || `校验失败 (HTTP ${resp.status})`;
          setExecTestState((prev) => ({
            ...prev,
            BINANCE: { testing: false, ok: false, text: errText },
          }));
          showToast('error', `币安主账户连通失败：${errText}`);
        }
      } catch (err: any) {
        const msg =
          timedOut || err?.name === 'AbortError'
            ? `币安主账户校验超时 (${Math.round(timeoutMs / 1000)}秒)，请检查网络/代理或本地服务状态`
            : err?.message || '网络异常';
        setExecTestState((prev) => ({ ...prev, BINANCE: { testing: false, ok: false, text: msg } }));
      } finally {
        if (timeoutTimer !== null) window.clearTimeout(timeoutTimer);
      }
      return;
    }

    const apiKey = (systemSettings?.okxApiKey || '').trim();
    const apiSecret = (systemSettings?.okxApiSecret || '').trim();
    const passphrase = (systemSettings?.okxPassphrase || '').trim();
    if (!apiKey || !apiSecret || !passphrase) {
      setExecTestState((prev) => ({
        ...prev,
        OKX: { testing: false, ok: false, text: '请先填写欧易 API Key、Secret 与 Passphrase' },
      }));
      return;
    }
    setExecTestState((prev) => ({ ...prev, OKX: { testing: true } }));
    const start = Date.now();
    const timeoutMs = 14000;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let timedOut = false;
    const timeoutTimer = controller
      ? window.setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : null;
    try {
      const targetUrl =
        typeof window !== 'undefined' &&
        (window.location.protocol === 'file:' || !window.location.origin.startsWith('http'))
          ? 'http://127.0.0.1:3000/api/okx/account'
          : '/api/okx/account';
      const resp = await fetch(targetUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          apiKey,
          apiSecret,
          passphrase,
          isSimulated: Boolean(systemSettings?.okxSimulated),
        }),
        ...(controller ? { signal: controller.signal } : {}),
      });
      const data = await resp.json().catch(() => null);
      const ms = Date.now() - start;
      if (resp.ok && data?.success) {
        const bal = Number(data.availableBalance ?? data.walletBalance ?? 0);
        const fallbackNote = data.usedDirectFallback ? ' · 代理异常已回退直连' : '';
        const text = `连通成功 (${ms}ms) · 可用余额 ${
          Number.isFinite(bal) ? bal.toFixed(2) : '--'
        } USDT${systemSettings?.okxSimulated ? ' (模拟盘)' : ''}${fallbackNote}`;
        setExecTestState((prev) => ({ ...prev, OKX: { testing: false, ok: true, text } }));
        showToast('success', `欧易执行主账户 ${text}`);
      } else {
        const errText = data?.error || `校验失败 (HTTP ${resp.status})`;
        setExecTestState((prev) => ({
          ...prev,
          OKX: {
            testing: false,
            ok: false,
            text: errText,
            okxSeenIp: data?.okxSeenIp || null,
            expectedEgressIp: data?.expectedEgressIp || null,
          },
        }));
        showToast('error', `欧易主账户连通失败：${errText}`);
      }
    } catch (err: any) {
      const msg =
        timedOut || err?.name === 'AbortError'
          ? `欧易主账户校验超时 (${Math.round(timeoutMs / 1000)}秒)，请检查网络/代理或本地服务状态`
          : err?.message || '网络异常';
      setExecTestState((prev) => ({ ...prev, OKX: { testing: false, ok: false, text: msg } }));
    } finally {
      if (timeoutTimer !== null) window.clearTimeout(timeoutTimer);
    }
  };

  // 检测指定侦察兵只读 API 连通性与可用 USDT 余额
  const handleTestScoutReadOnlyApi = async (
    scout: ScoutAccountConfig,
    draftOverride?: ScoutApiDraft
  ) => {
    const draft = draftOverride || apiDrafts[scout.id] || {
      exchange:
        proExtrasMap[scout.id]?.uiExchange || (scout.exchange === 'OKX' ? 'OKX' : 'BINANCE'),
      apiKey: scout.apiKey || '',
      apiSecret: scout.apiSecret || '',
      passphrase: scout.passphrase || '',
    };
    const apiKey = draft.apiKey.trim();
    const apiSecret = draft.apiSecret.trim();
    const passphrase = draft.passphrase.trim();
    if (!apiKey || !apiSecret || (draft.exchange === 'OKX' && !passphrase)) {
      showToast(
        'warn',
        `请先补全「${formatScoutDisplayLabel(scout)}」的只读 API Key、Secret Key${
          draft.exchange === 'OKX' ? ' 与 Passphrase' : ''
        }`
      );
      return;
    }

    setApiTestMap((prev) => ({
      ...prev,
      [scout.id]: { ...prev[scout.id], testing: true },
    }));
    const start = Date.now();
    try {
      const endpoint =
        draft.exchange === 'OKX' ? '/api/okx/copy-positions' : '/api/binance/copy-positions';
      const boundDisplay = getBoundLeadTraderDisplay(scout, proExtrasMap[scout.id]);
      const boundLeadId = (
        boundDisplay.leadTraderId ||
        scout.leadPortfolioId ||
        scout.leadTraderId ||
        ''
      ).trim();
      const payload =
        draft.exchange === 'OKX'
          ? {
              apiKey,
              apiSecret,
              passphrase,
              ...(boundLeadId ? { leadTraderId: boundLeadId } : {}),
            }
          : { apiKey, apiSecret };
      const resp = await resilientFetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        timeoutMs: 22000,
        retries: 2,
      });
      const data = await resp.json().catch(() => null);
      const ms = Date.now() - start;

      if (resp.ok && data?.success) {
        let availRaw = data.accountBalance?.availableMargin;
        let totalRaw = data.accountBalance?.totalBalance;
        let fundingRaw = data.accountBalance?.fundingBalance;
        let usedRaw = data.accountBalance?.usedMargin;
        const balanceError =
          typeof (data.accountBalance?.balanceError || data.balanceError) === 'string'
            ? String(data.accountBalance?.balanceError || data.balanceError)
            : '';
        const rawPosList: any[] = Array.isArray(data.positions) ? data.positions : [];
        let posCount = rawPosList.length;
        let extraNote = '';

        let copyWalletUsdt: number | null = null;
        let copyWalletError = '';

        if (draft.exchange === 'BINANCE') {
          const wallets: any[] = Array.isArray(data.walletBalances) ? data.walletBalances : [];
          const copyWallet = wallets.find((w) => /copy/i.test(String(w?.walletName || w?.wallet || '')));
          const copyBal =
            typeof data.copyWalletUsdt === 'number' && Number.isFinite(data.copyWalletUsdt)
              ? data.copyWalletUsdt
              : copyWallet
                ? parseFloat(String(copyWallet.balance ?? copyWallet.amount ?? ''))
                : NaN;
          copyWalletUsdt = Number.isFinite(copyBal) ? copyBal : null;
          const rawWalletErr = data.walletBalanceError || data.binanceCopyDiagnostics?.walletBalanceError;
          if (rawWalletErr) {
            copyWalletError =
              typeof rawWalletErr === 'string'
                ? rawWalletErr
                : `${rawWalletErr.code !== undefined ? `${rawWalletErr.code}: ` : ''}${String(rawWalletErr.msg || '受限')}`;
          }
          const sapiUserDiag = data.binanceCopyDiagnostics?.sapiUserStatus;
          const sapiShort =
            typeof sapiUserDiag?.errorCode === 'number'
              ? `；userStatus 返回 ${sapiUserDiag.errorCode}`
              : typeof sapiUserDiag?.isLeadTrader === 'boolean'
                ? `；userStatus 仅返回 isLeadTrader=${sapiUserDiag.isLeadTrader}`
                : '';
          if (copyWalletUsdt !== null && copyWalletUsdt > 0 && (!Number.isFinite(Number(availRaw)) || Number(availRaw) <= 0)) {
            availRaw = copyWalletUsdt;
          }
          if (posCount === 0) {
            const copyBalDesc =
              copyWalletUsdt !== null && copyWalletUsdt > 0
                ? `跟单子钱包余额 ${copyWalletUsdt.toFixed(2)}U，`
                : copyWalletError
                  ? `跟单子钱包查询受限（${copyWalletError}），`
                  : '';
            if (boundLeadId) {
              const leadResp = await resilientFetch('/api/binance/lead-positions', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ portfolioId: boundLeadId }),
                timeoutMs: 12000,
                retries: 1,
                skipHealthProbeOnFail: true,
              }).catch(() => null);
              const leadJson = leadResp ? await leadResp.json().catch(() => null) : null;
              const leadCount = Array.isArray(leadJson?.positions) ? leadJson.positions.length : 0;
              if (leadResp?.ok && leadJson?.success && leadCount > 0) {
                posCount = leadCount;
                extraNote = ` · ${copyBalDesc}普通合约无仓，已穿透带单公开接口识别 ${leadCount} 仓`;
              } else {
                extraNote = `（${copyBalDesc}fapi 无仓位；私域带单请在手机 App 操作，程序侧记录自身开平仓与资金流水${
                  leadJson?.positionShow === false ? '，带单员未公开持仓' : ''
                }）`;
              }
            } else if (copyBalDesc) {
              extraNote = `（${copyBalDesc}fapi 无仓位；私域带单请在手机 App 操作，程序侧记录自身开平仓与资金流水）`;
            }
          }
        }

        const avail =
          typeof availRaw === 'number' && Number.isFinite(availRaw) ? availRaw : null;
        const total =
          typeof totalRaw === 'number' && Number.isFinite(totalRaw) ? totalRaw : null;
        const funding =
          typeof fundingRaw === 'number' && Number.isFinite(fundingRaw) ? fundingRaw : null;
        const used =
          typeof usedRaw === 'number' && Number.isFinite(usedRaw) ? usedRaw : null;
        const probeTrace = Array.isArray(data.okxProbeTrace)
          ? data.okxProbeTrace.map(String)
          : undefined;
        const respTs = Number(data.timestamp || Date.now());
        if (data.warning && !extraNote) {
          extraNote = ` · ${String(data.warning)}`;
        }
        const msg = `连通成功 (${ms}ms) · 识别持仓 ${posCount} 个${extraNote}`;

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
          ...(probeTrace ? { okxProbeTrace: probeTrace } : {}),
          lastProbeAt: respTs,
          lastProbeChannel: String(data.channelSource || 'REST'),
          ...(data.accountBalance
            ? {
                accountBalance: {
                  totalBalance: Number(data.accountBalance.totalBalance || 0),
                  availableMargin: Number(data.accountBalance.availableMargin || 0),
                  usedMargin: Number(data.accountBalance.usedMargin || 0),
                  ...(funding !== null ? { fundingBalance: funding } : {}),
                  ...(balanceError ? { balanceError } : {}),
                  balanceUpdatedAt: respTs,
                },
              }
            : balanceError
              ? {
                  accountBalance: {
                    totalBalance: scout.accountBalance?.totalBalance ?? 0,
                    availableMargin: scout.accountBalance?.availableMargin ?? 0,
                    usedMargin: scout.accountBalance?.usedMargin ?? 0,
                    balanceError,
                    balanceUpdatedAt: respTs,
                  },
                }
              : {}),
        });

        setApiTestMap((prev) => ({
          ...prev,
          [scout.id]: {
            testing: false,
            status: 'OK',
            balanceUsdt: avail,
            totalBalance: total,
            fundingUsdt: funding,
            usedMargin: used,
            copyWalletUsdt,
            copyWalletError: copyWalletError || undefined,
            balanceError: balanceError || undefined,
            okxProbeTrace: probeTrace,
            lastProbeAt: respTs,
            positionsCount: posCount,
            message: msg,
          },
        }));
        const effectiveAsset = Math.max(total ?? 0, avail ?? 0, funding ?? 0);
        if (balanceError) {
          showToast(
            'warn',
            `「${formatScoutDisplayLabel(scout)}」${msg}（注意：${balanceError}）`
          );
        } else if (avail !== null && effectiveAsset < 20) {
          showToast(
            'warn',
            `「${formatScoutDisplayLabel(scout)}」只读小号连通成功，但可用/总资金仅 ${effectiveAsset.toFixed(2)} USDT（< 20 USDT 预警）${extraNote}`
          );
        } else {
          showToast('success', `「${formatScoutDisplayLabel(scout)}」${msg}`);
        }
      } else {
        const err = data?.error || `校验失败 (HTTP ${resp.status})`;
        setApiTestMap((prev) => ({
          ...prev,
          [scout.id]: {
            testing: false,
            status: 'ERROR',
            balanceUsdt: null,
            message: err,
            okxSeenIp: data?.okxSeenIp || null,
            expectedEgressIp: data?.expectedEgressIp || null,
          },
        }));
        showToast('error', `「${formatScoutDisplayLabel(scout)}」小号检测失败：${err}`);
      }
    } catch (err: any) {
      const msg = formatFetchErrorMessage(err, '网络异常');
      setApiTestMap((prev) => ({
        ...prev,
        [scout.id]: { testing: false, status: 'ERROR', balanceUsdt: null, message: msg },
      }));
      showToast('error', `「${formatScoutDisplayLabel(scout)}」小号检测异常：${msg}`);
    }
  };

  const handleSaveScoutApiConfig = (scout: ScoutAccountConfig) => {
    const draft = apiDrafts[scout.id] || {
      exchange:
        proExtrasMap[scout.id]?.uiExchange || (scout.exchange === 'OKX' ? 'OKX' : 'BINANCE'),
      apiKey: scout.apiKey || '',
      apiSecret: scout.apiSecret || '',
      passphrase: scout.passphrase || '',
    };
    const apiKey = draft.apiKey.trim();
    const apiSecret = draft.apiSecret.trim();
    const passphrase = draft.passphrase.trim();
    if (!apiKey || !apiSecret || (draft.exchange === 'OKX' && !passphrase)) {
      showToast(
        'warn',
        `请填写完整的「${formatScoutDisplayLabel(scout)}」只读 API Key / Secret${
          draft.exchange === 'OKX' ? ' / Passphrase' : ''
        }`
      );
      return;
    }

    onSaveScoutReadOnlyApi(scout.id, {
      exchange: draft.exchange,
      apiKey,
      apiSecret,
      passphrase: draft.exchange === 'OKX' ? passphrase : '',
    });
    setApiDrafts((prev) => ({
      ...prev,
      [scout.id]: { ...draft, apiKey, apiSecret, passphrase, dirty: false },
    }));
    void handleTestScoutReadOnlyApi(scout, { ...draft, apiKey, apiSecret, passphrase });
  };

  // 配置保存 / 导出 / 导入
  const handleSaveConfig = () => {
    const ok = copySignalStore.saveScoutsNow();
    showToast(ok ? 'success' : 'error', ok ? '已将所有侦察兵与小号配置保存至本地' : '保存失败');
  };

  const handleExportBackup = () => {
    try {
      const backup = copySignalStore.exportScoutsBackup();
      const blob = new Blob([JSON.stringify(backup, null, 2)], {
        type: 'application/json;charset=utf-8',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `savior-scout-backup-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      showToast('success', `已导出 ${backup.scouts.length} 路侦察兵配置备份`);
    } catch (err: any) {
      showToast('error', err?.message || '导出失败');
    }
  };

  const handleImportBackup = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      for (const s of Array.isArray(storeState?.scouts) ? storeState.scouts : []) {
        copySignalEngine.stopScoutWatcher(s.id, true);
      }
      const { importedCount } = copySignalStore.importScoutsBackup(parsed);
      onBackupImported();
      showToast('success', `已成功导入并恢复 ${importedCount} 路侦察兵配置`);
    } catch (err: any) {
      showToast('error', err?.message || '导入失败：请检查备份文件格式');
    }
  };

  return (
    <div className="flex-1 overflow-y-auto overflow-x-hidden p-4 sm:p-5 space-y-5 custom-scrollbar">
      {/* =================================================================== */}
      {/* 1. 执行主账户（Execution API）卡片                                   */}
      {/* =================================================================== */}
      <section className="rounded-2xl bg-slate-950/85 border border-slate-800 p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800/80 pb-3.5">
          <div>
            <h2 className="text-base font-black text-white flex items-center gap-2">
              <ShieldCheck size={18} className="text-cyan-400" />
              <TermWithTooltip
                label="执行主账户"
                term="Execution API"
                tip="用于实盘真实下单与防爆仓护盘的主账号合约 API；仅需勾选读取与合约交易权限，严禁勾选提币。"
              />
            </h2>
            <p className="text-xs text-slate-400 mt-1">
              集中配置实盘下单所用的欧易 / 币安合约交易 API，支持一键连通性测试；模拟沙盒阶段可不填。
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {/* 运行身份模式分段切换：自营交易 vs 带单员模式 */}
            <div className="inline-flex items-center p-1 rounded-xl bg-slate-900 border border-slate-700/80 gap-1">
              <button
                type="button"
                aria-pressed={!leadTraderMode.enabled}
                onClick={() =>
                  onUpdateLeadTraderMode({
                    ...leadTraderMode,
                    enabled: false,
                  })
                }
                className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                  !leadTraderMode.enabled
                    ? 'bg-cyan-500/20 border border-cyan-400/70 text-cyan-200 shadow-sm'
                    : 'border border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                👤 自营交易模式 (Self-Trading)
              </button>
              <button
                type="button"
                aria-pressed={leadTraderMode.enabled}
                onClick={() =>
                  onUpdateLeadTraderMode({
                    ...leadTraderMode,
                    enabled: true,
                  })
                }
                className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                  leadTraderMode.enabled
                    ? 'bg-emerald-500/20 border border-emerald-400/70 text-emerald-200 shadow-sm'
                    : 'border border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                👑 带单员模式 (Lead-Trading)
              </button>
              <span className="px-1">
                <ScoutTermTooltip text="自营交易模式（默认）仅显示实盘主账户；切换为带单员模式后，将在下方展开「我的带单 ID」输入框，并在 ④ 战报与监控区解锁「👥 我的带单与跟单者」看板。" />
              </span>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
          {/* 币安主账号 */}
          <div className="p-4 rounded-xl bg-slate-900/75 border border-amber-500/25 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-bold text-amber-300">
                <span>🟡 币安（Binance Futures）主账户</span>
                <ScoutTermTooltip text="仅需读取与合约交易权限（Enable Futures），严禁勾选提币（Withdraw）权限" />
              </div>
              <div className="flex items-center gap-2">
                <MainAccountWsMiniBadge exchange="BINANCE" />
                <span
                  className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                    hasBinanceMain
                      ? 'bg-emerald-500/15 text-emerald-300'
                      : 'bg-slate-800 text-slate-400'
                  }`}
                >
                  {hasBinanceMain ? '已配置密钥' : '未配置'}
                </span>
                <button
                  type="button"
                  disabled={Boolean(execTestState.BINANCE?.testing)}
                  onClick={() => void handleTestExecutionApi('BINANCE')}
                  className="px-2.5 py-1 rounded-lg bg-amber-600/25 hover:bg-amber-600/40 border border-amber-500/50 text-amber-200 font-bold flex items-center gap-1 cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw
                    size={11}
                    className={execTestState.BINANCE?.testing ? 'animate-spin' : ''}
                  />
                  {execTestState.BINANCE?.testing ? '测试中...' : '连通性测试'}
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label className="text-slate-400 mb-1 flex items-center gap-1">
                  API Key
                  <ScoutTermTooltip text="仅需读取与合约交易权限，严禁勾选提币" />
                </label>
                <input
                  type="text"
                  value={systemSettings?.binanceApiKey || ''}
                  onChange={(e) => onUpdateSystemSetting?.('binanceApiKey', e.target.value)}
                  placeholder="填入币安主账号合约交易 API Key"
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-white focus:outline-none focus:border-amber-500"
                />
              </div>
              <div>
                <label className="block text-slate-400 mb-1">Secret Key</label>
                <input
                  type="password"
                  value={systemSettings?.binanceApiSecret || ''}
                  onChange={(e) => onUpdateSystemSetting?.('binanceApiSecret', e.target.value)}
                  placeholder="••••••••••••"
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-white focus:outline-none focus:border-amber-500"
                />
              </div>
            </div>

            {execTestState.BINANCE?.text && (
              <div
                className={`px-3 py-1.5 rounded-lg border text-[11px] font-medium ${
                  execTestState.BINANCE.ok
                    ? 'bg-emerald-950/45 border-emerald-500/40 text-emerald-300'
                    : 'bg-rose-950/45 border-rose-500/40 text-rose-300'
                }`}
              >
                {execTestState.BINANCE.ok ? '✅ ' : '❌ '}
                {execTestState.BINANCE.text}
              </div>
            )}
          </div>

          {/* 欧易主账号 */}
          <div className="p-4 rounded-xl bg-slate-900/75 border border-sky-500/25 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-bold text-sky-300">
                <span>⚫ 欧易（OKX）主账户</span>
                <ScoutTermTooltip text="仅需读取与合约交易权限，严禁勾选提币权限；支持勾选模拟盘测试" />
              </div>
              <div className="flex items-center gap-2">
                <MainAccountWsMiniBadge exchange="OKX" />
                <span
                  className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                    hasOkxMain ? 'bg-emerald-500/15 text-emerald-300' : 'bg-slate-800 text-slate-400'
                  }`}
                >
                  {hasOkxMain ? '已配置密钥' : '未配置'}
                </span>
                <button
                  type="button"
                  disabled={Boolean(execTestState.OKX?.testing)}
                  onClick={() => void handleTestExecutionApi('OKX')}
                  className="px-2.5 py-1 rounded-lg bg-sky-600/25 hover:bg-sky-600/40 border border-sky-500/50 text-sky-200 font-bold flex items-center gap-1 cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw
                    size={11}
                    className={execTestState.OKX?.testing ? 'animate-spin' : ''}
                  />
                  {execTestState.OKX?.testing ? '测试中...' : '连通性测试'}
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <div>
                <label className="text-slate-400 mb-1 flex items-center gap-1">
                  API Key
                  <ScoutTermTooltip text="仅需读取与合约交易权限，严禁勾选提币" />
                </label>
                <input
                  type="text"
                  value={systemSettings?.okxApiKey || ''}
                  onChange={(e) => onUpdateSystemSetting?.('okxApiKey', e.target.value)}
                  placeholder="欧易 API Key"
                  className="w-full px-2.5 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-white focus:outline-none focus:border-sky-500"
                />
              </div>
              <div>
                <label className="block text-slate-400 mb-1">Secret Key</label>
                <input
                  type="password"
                  value={systemSettings?.okxApiSecret || ''}
                  onChange={(e) => onUpdateSystemSetting?.('okxApiSecret', e.target.value)}
                  placeholder="••••••••"
                  className="w-full px-2.5 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-white focus:outline-none focus:border-sky-500"
                />
              </div>
              <div>
                <label className="text-slate-400 mb-1 flex items-center gap-1">
                  Passphrase
                  <ScoutTermTooltip text="创建欧易 V5 API 时自行设定的密码短语" />
                </label>
                <input
                  type="password"
                  value={systemSettings?.okxPassphrase || ''}
                  onChange={(e) => onUpdateSystemSetting?.('okxPassphrase', e.target.value)}
                  placeholder="API 密码"
                  className="w-full px-2.5 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-white focus:outline-none focus:border-sky-500"
                />
              </div>
            </div>

            <label className="inline-flex items-center gap-2 text-[11px] text-cyan-300 cursor-pointer">
              <input
                type="checkbox"
                checked={Boolean(systemSettings?.okxSimulated)}
                onChange={(e) => onUpdateSystemSetting?.('okxSimulated', e.target.checked)}
                className="rounded border-slate-600 bg-slate-950 text-sky-500"
              />
              <span>使用欧易模拟盘 (x-simulated-trading: 1，免真实资金验证实盘通道)</span>
            </label>

            {execTestState.OKX?.text && (
              <div className="space-y-1.5">
                <div
                  className={`px-3 py-1.5 rounded-lg border text-[11px] font-medium ${
                    execTestState.OKX.ok
                      ? 'bg-emerald-950/45 border-emerald-500/40 text-emerald-300'
                      : 'bg-rose-950/45 border-rose-500/40 text-rose-300'
                  }`}
                >
                  {execTestState.OKX.ok ? '✅ ' : '❌ '}
                  {execTestState.OKX.text}
                </div>
                {!execTestState.OKX.ok && (
                  <OkxWhitelistIpAlert
                    errorText={execTestState.OKX.text}
                    okxSeenIp={execTestState.OKX.okxSeenIp}
                    expectedEgressIp={execTestState.OKX.expectedEgressIp}
                    onCopied={(ip) => showToast('success', `已复制 IP：${ip}`)}
                  />
                )}
              </div>
            )}
          </div>
        </div>

        {/* 双所主账号 + 跟单号全覆盖 WebSocket 实时通道状态与一键重连 */}
        <DualExchangeWsDiagnosticsBar
          defaultExpanded={false}
          showEventsFeed={false}
        />

        {/* 仅当切换为 👑 带单员模式 (Lead-Trading) 时在主账户卡片正下方展开带单 ID 输入框 */}
        {leadTraderMode.enabled && (
          <div className="p-4 rounded-xl bg-emerald-950/25 border border-emerald-500/40 flex flex-wrap items-end justify-between gap-3 text-xs">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 flex-1 min-w-[280px]">
              <div>
                <label className="block text-emerald-300/90 font-bold mb-1">
                  我的带单所在平台
                </label>
                <select
                  value={leadTraderMode.exchange}
                  onChange={(e) =>
                    onUpdateLeadTraderMode({
                      ...leadTraderMode,
                      exchange: e.target.value === 'OKX' ? 'OKX' : 'BINANCE',
                    })
                  }
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white focus:outline-none focus:border-emerald-400"
                >
                  <option value="BINANCE">币安 Binance 带单项目</option>
                  <option value="OKX">欧易 OKX 带单项目</option>
                </select>
              </div>
              <div className="sm:col-span-2">
                <label className="text-emerald-300/90 font-bold mb-1 flex items-center gap-1">
                  我的带单 ID（Portfolio ID / UniqueCode）
                  <ScoutTermTooltip text="填写你在币安的 portfolioId（18-19位数字）或欧易的 uniqueCode，用于拉取跟单人数、AUM 与跟单者盈亏" />
                </label>
                <input
                  type="text"
                  value={leadTraderMode.leadTraderId}
                  onChange={(e) =>
                    onUpdateLeadTraderMode({
                      ...leadTraderMode,
                      leadTraderId: e.target.value,
                    })
                  }
                  placeholder={
                    leadTraderMode.exchange === 'OKX'
                      ? '输入欧易带单 UniqueCode（例如 16 位字符）'
                      : '输入币安带单 Portfolio ID（例如 18~19 位数字）'
                  }
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-emerald-500/45 font-mono text-white focus:outline-none focus:border-emerald-400"
                />
              </div>
            </div>

            <button
              type="button"
              onClick={onNavigateToLeadDashboard}
              className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold flex items-center gap-1.5 shrink-0 cursor-pointer"
            >
              前往 ④ 查看我的带单看板 <ArrowRight size={13} />
            </button>
          </div>
        )}
      </section>

      {/* =================================================================== */}
      {/* 2. 侦察兵编制管理 (Scout Fleet · 1~8 路)                              */}
      {/* =================================================================== */}
      <section className="rounded-2xl bg-slate-950/85 border border-slate-800 p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800/80 pb-3.5">
          <div>
            <h2 className="text-base font-black text-white flex items-center gap-2">
              <Users size={18} className="text-cyan-400" />
              <span>侦察兵编制管理 (Scout Fleet · 1~8 路)</span>
              <ScoutTermTooltip text="系统统一管理最多 8 路侦察兵固定通道；默认自带 1 路公开免 API 直连侦察兵，随时可扩编并切换为小号只读 API（支持私域隐藏持仓带单员）" />
            </h2>
            <p className="text-xs text-slate-400 mt-1">
              统一管理所有侦察兵固定通道（免 API 直连与小号只读 API），新增或修改后自动同步至 2/3/4 区
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <span className="px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700/80 text-xs font-mono text-cyan-300 font-bold">
              已编制 {(Array.isArray(storeState?.scouts) ? storeState.scouts : []).length}/{Math.min(8, maxSimScouts >= 999 ? 8 : maxSimScouts)} 路
            </span>
            <button
              type="button"
              disabled={(Array.isArray(storeState?.scouts) ? storeState.scouts : []).length >= 8}
              onClick={onAddScout}
              className="px-3.5 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:bg-slate-800 disabled:text-slate-500 text-xs font-black text-white flex items-center gap-1 cursor-pointer disabled:cursor-not-allowed transition-colors"
            >
              <Plus size={14} /> 新增侦察兵
            </button>
          </div>
        </div>

        <div className="space-y-3">
          {(Array.isArray(storeState?.scouts) ? storeState.scouts : []).map((scout) => {
            const extra = {
              ...DEFAULT_EXTRA_CONFIG,
              uiExchange: scout.exchange === 'OKX' ? ('OKX' as const) : ('BINANCE' as const),
              connectionMode:
                scout.exchange === 'BINANCE_LEAD' || (!scout.apiKey && !scout.apiSecret)
                  ? ('PUBLIC_DIRECT' as const)
                  : ('HIDDEN_API' as const),
              ...proExtrasMap[scout.id],
            };
            const isHiddenApi = extra.connectionMode === 'HIDDEN_API';
            const { leadTraderId, leadTraderName } = getBoundLeadTraderDisplay(scout, extra);
            const isBound = Boolean(extra.boundTrader || leadTraderId || leadTraderName);
            const targetDisplayName =
              leadTraderName || (leadTraderId ? `ID:${leadTraderId}` : '');

            const draft = apiDrafts[scout.id] || {
              exchange: extra.uiExchange,
              apiKey: scout.apiKey || '',
              apiSecret: scout.apiSecret || '',
              passphrase: scout.passphrase || '',
            };
            const scoutTasks = (Array.isArray(monitorSnapshot?.tasks) ? monitorSnapshot.tasks : []).filter(
              (t) =>
                t.scoutId === scout.id ||
                t.parentScoutId === scout.id ||
                parseScoutTargetKey(t.scoutId).parentScoutId === scout.id
            );
            const scoutTask =
              scoutTasks.find((t) => t.status === 'RUNNING' || t.wsConnected) || scoutTasks[0];
            const chDisplay = isHiddenApi
              ? resolveHiddenApiChannelDisplay(scoutTask, scout.enabled)
              : null;
            const localTest = apiTestMap[scout.id];
            const hasSavedKeys = Boolean(
              scout.apiKey.trim() &&
                scout.apiSecret.trim() &&
                (extra.uiExchange !== 'OKX' || (scout.passphrase || '').trim())
            );

            // 小号只读 API 验证与 WS 通道结果徽章（紧贴侦察兵编号右侧展示）
            const apiVerifyBadge = (() => {
              if (localTest?.testing) {
                return {
                  verifiedOk: false,
                  label: '⏳ 验证中...',
                  cls: 'bg-cyan-500/15 text-cyan-300 border-cyan-500/40 animate-pulse',
                  detail: '正在验证小号只读 API 连通性与账户可用余额...',
                  shortReason: '',
                };
              }
              if (
                localTest?.status === 'ERROR' ||
                (chDisplay?.tone === 'ERROR' && (scout.enabled || localTest?.status !== 'OK'))
              ) {
                const detail =
                  (localTest?.status === 'ERROR' ? localTest?.message : chDisplay?.errorDetail) ||
                  chDisplay?.errorDetail ||
                  localTest?.message ||
                  '密钥错误 / IP 受限 / Passphrase 错误';
                const shortReason = formatApiVerifyFailReason(detail);
                return {
                  verifiedOk: false,
                  label: shortReason ? `🔴 WS受阻（${shortReason}）` : '🔴 WS受阻',
                  cls: 'bg-rose-500/15 text-rose-300 border-rose-500/40',
                  detail,
                  shortReason: '',
                };
              }
              if (scoutTask?.signalSourceTier === 'PUBLIC_LEAD_DIRECT') {
                return {
                  verifiedOk: true,
                  label: chDisplay?.badgeText || '🟢 一级路由·公域直读 (小号后台记账)',
                  cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40',
                  detail:
                    chDisplay?.timestampText ||
                    '公域持仓直读在线，小号只读 API 后台同步余额与账单流水',
                  shortReason: '',
                };
              }
              if (
                chDisplay?.tone === 'PRIVATE' ||
                scoutTask?.positionReadable === false ||
                scoutTask?.signalSourceTier === 'UNREADABLE'
              ) {
                return {
                  verifiedOk: false,
                  label: chDisplay?.badgeText || '🔴 无法读取持仓信息',
                  cls: 'bg-rose-500/15 text-rose-200 border-rose-500/45',
                  detail:
                    chDisplay?.errorDetail ||
                    scoutTask?.positionUnreadableReason ||
                    '无法读取持仓信息（本程序不能读取私域带单员任何持仓数据信号）',
                  shortReason: '',
                };
              }
              if (chDisplay?.tone === 'WS') {
                return {
                  verifiedOk: true,
                  label: '🟢 私有WS实时广播中',
                  cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40',
                  detail: chDisplay.timestampText || localTest?.message || '私有 WS 实时广播在线',
                  shortReason: '',
                };
              }
              if (chDisplay?.tone === 'FALLBACK') {
                const copyWalletU =
                  scoutTask?.exchange === 'BINANCE' &&
                  typeof scoutTask?.binanceCopyWalletUsdt === 'number' &&
                  scoutTask.binanceCopyWalletUsdt > 0
                    ? scoutTask.binanceCopyWalletUsdt
                    : null;
                const isCopyWalletMode = Boolean(
                  scoutTask?.exchange === 'BINANCE' &&
                    (scoutTask?.binanceCopyWalletOnly || copyWalletU !== null)
                );
                const isCopyWalletRestricted = Boolean(
                  isCopyWalletMode && copyWalletU !== null && (scoutTask?.activeTrackedCount ?? 0) === 0
                );
                const isFallbackCooldown = Boolean(scoutTask?.exchange === 'BINANCE' && scoutTask?.fallbackRateLimited);
                return {
                  verifiedOk: true,
                  label: isCopyWalletMode
                    ? isFallbackCooldown
                      ? '🟡 带单兜底冷却 · WS在线'
                      : isCopyWalletRestricted
                        ? `💼 跟单钱包 ${copyWalletU!.toFixed(2)}U · 只读受限`
                        : '🟡 跟单子钱包补充对账'
                    : '🟡 WS重连中',
                  cls: 'bg-amber-500/15 text-amber-300 border-amber-500/40',
                  detail: chDisplay.timestampText || 'WS 重连与补充对账中',
                  shortReason: '',
                };
              }
              if (
                localTest?.status === 'OK' ||
                (hasSavedKeys && !draft.dirty && scout.accountBalance !== undefined)
              ) {
                const testedCopyBal =
                  draft.exchange === 'BINANCE' &&
                  typeof localTest?.copyWalletUsdt === 'number' &&
                  localTest.copyWalletUsdt > 0 &&
                  (localTest.positionsCount ?? 0) === 0
                    ? localTest.copyWalletUsdt
                    : null;
                const testedCopyErr =
                  draft.exchange === 'BINANCE' &&
                  !testedCopyBal &&
                  (localTest?.positionsCount ?? 0) === 0
                    ? (localTest?.copyWalletError || '').trim()
                    : '';
                return {
                  verifiedOk: true,
                  label: testedCopyBal !== null
                    ? `💼 跟单钱包 ${testedCopyBal.toFixed(2)}U · API已连通`
                    : testedCopyErr
                      ? '🟡 钱包读取受限 · fapi已连通'
                      : '🟢 API 已连通',
                  cls: testedCopyBal !== null || testedCopyErr
                    ? 'bg-amber-500/15 text-amber-300 border-amber-500/40'
                    : 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40',
                  detail: localTest?.message || '只读 API 已连通（开启侦察兵后自动进入私有 WS 实时广播）',
                  shortReason: '',
                };
              }
              return {
                verifiedOk: false,
                label: '⚪ 未验证',
                cls: 'bg-slate-800/90 text-slate-400 border-slate-700',
                detail: hasSavedKeys
                  ? '已填写密钥，点击「保存并校验」或右侧刷新按钮验证连通性与余额'
                  : '请填写小号只读 API 并点击保存校验',
                shortReason: '',
              };
            })();

            const liveAvailUsdt =
              (localTest?.status === 'OK' && typeof localTest.balanceUsdt === 'number'
                ? localTest.balanceUsdt
                : null) ??
              chDisplay?.availableUsdt ??
              (hasSavedKeys && !draft.dirty ? scout.accountBalance?.availableMargin ?? null : null);
            const liveTotalUsdt =
              (localTest?.status === 'OK' && typeof localTest.totalBalance === 'number'
                ? localTest.totalBalance
                : null) ??
              chDisplay?.totalUsdt ??
              (hasSavedKeys && !draft.dirty ? scout.accountBalance?.totalBalance ?? null : null);
            const liveFundingUsdt =
              (localTest?.status === 'OK' && typeof localTest.fundingUsdt === 'number'
                ? localTest.fundingUsdt
                : null) ??
              chDisplay?.fundingUsdt ??
              (hasSavedKeys && !draft.dirty ? scout.accountBalance?.fundingBalance ?? null : null);
            const liveUsedMargin =
              (localTest?.status === 'OK' && typeof localTest.usedMargin === 'number'
                ? localTest.usedMargin
                : null) ??
              chDisplay?.usedMarginUsdt ??
              (hasSavedKeys && !draft.dirty ? scout.accountBalance?.usedMargin ?? null : null);
            const liveBalanceError =
              (localTest?.status === 'OK' ? localTest.balanceError : '') ||
              chDisplay?.balanceError ||
              (hasSavedKeys && !draft.dirty ? scout.accountBalance?.balanceError || '' : '');
            const liveProbeTrace = Array.isArray(localTest?.okxProbeTrace)
              ? localTest.okxProbeTrace
              : Array.isArray(scoutTask?.lastProbeTrace)
                ? scoutTask.lastProbeTrace
                : Array.isArray(scout.okxProbeTrace)
                  ? scout.okxProbeTrace
                  : [];
            const liveProbeAt =
              localTest?.lastProbeAt ||
              scoutTask?.lastProbeAt ||
              scoutTask?.lastSuccessAt ||
              scout.lastProbeAt ||
              null;

            const showHeaderBalance =
              isHiddenApi &&
              apiVerifyBadge.verifiedOk &&
              (Boolean(liveBalanceError) ||
                (liveAvailUsdt !== null && Number.isFinite(liveAvailUsdt)) ||
                (liveTotalUsdt !== null && Number.isFinite(liveTotalUsdt)) ||
                (liveFundingUsdt !== null && Number.isFinite(liveFundingUsdt)));
            const effectiveAssetUsdt = Math.max(
              liveAvailUsdt ?? 0,
              liveTotalUsdt ?? 0,
              liveFundingUsdt ?? 0
            );
            const lowBalance =
              showHeaderBalance && !liveBalanceError && effectiveAssetUsdt < 20;
            const isConfirmingDelete = confirmDeleteScoutId === scout.id;

            return (
              <div
                key={scout.id}
                className={`rounded-xl border p-4 space-y-3 transition-colors ${
                  isHiddenApi
                    ? 'bg-slate-900/85 border-amber-500/30'
                    : 'bg-slate-900/75 border-slate-800'
                }`}
              >
                {/* 卡片头部：固定编号 + [只读API状态 & 余额] + 当前目标 + 通道切换 + 删除 */}
                <div className="flex flex-wrap items-center justify-between gap-2.5">
                  <div className="flex flex-wrap items-center gap-2 min-w-0 flex-1">
                    <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded-lg bg-slate-950 border border-slate-700/80 shrink-0">
                      <span
                        className={`w-2 h-2 rounded-full shrink-0 ${
                          scout.enabled ? 'bg-emerald-400 animate-pulse' : 'bg-slate-600'
                        }`}
                      />
                      {scout.remark ? (
                        <span className="inline-flex items-center gap-1.5 text-xs">
                          <span className="font-black text-amber-300">{scout.remark}</span>
                          <span className="px-1.5 py-0.5 rounded bg-slate-800/90 text-[10px] font-bold text-slate-300">
                            {scout.name}
                          </span>
                        </span>
                      ) : (
                        <span className="text-xs font-black text-white">{scout.name}</span>
                      )}
                      {editingRemarkScoutId === scout.id ? (
                        <input
                          type="text"
                          autoFocus
                          maxLength={12}
                          placeholder="输入备注，留空即清除"
                          value={remarkDraft}
                          onChange={(e) => setRemarkDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              commitRemarkEdit(scout);
                            } else if (e.key === 'Escape') {
                              e.preventDefault();
                              cancelRemarkEditRef.current = true;
                              setEditingRemarkScoutId(null);
                            }
                          }}
                          onBlur={() => commitRemarkEdit(scout)}
                          className="w-28 px-1.5 py-0.5 rounded bg-slate-900 border border-amber-400 text-[11px] font-bold text-white focus:outline-none"
                        />
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            cancelRemarkEditRef.current = false;
                            setRemarkDraft(normalizeScoutRemark(scout.remark));
                            setEditingRemarkScoutId(scout.id);
                          }}
                          title="编辑侦察兵备注（自动同步至 2/3/4 区）"
                          className="p-0.5 text-slate-400 hover:text-amber-300 transition-colors cursor-pointer"
                        >
                          <Pencil size={12} />
                        </button>
                      )}
                    </div>

                    {/* 仅小号只读 API 模式：在编号右侧直接展示实时 API 验证结果与账户余额 */}
                    {isHiddenApi && (
                      <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                        <span
                          title={apiVerifyBadge.detail || apiVerifyBadge.label}
                          className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] font-bold leading-none whitespace-nowrap ${apiVerifyBadge.cls}`}
                        >
                          <span>{apiVerifyBadge.label}</span>
                          {apiVerifyBadge.shortReason && (
                            <span className="text-[10px] font-normal text-rose-200/90 max-w-[140px] truncate">
                              ({apiVerifyBadge.shortReason})
                            </span>
                          )}
                        </span>

                        {hasSavedKeys && !draft.dirty && (
                          <button
                            type="button"
                            disabled={Boolean(reconnectingWsMap[scout.id])}
                            onClick={() => void handleReconnectScoutWs(scout, draft.exchange)}
                            title="立即重连该小号私有 WebSocket 实时广播通道并校准最新快照"
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-cyan-500/40 bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-200 text-[11px] font-bold leading-none whitespace-nowrap cursor-pointer disabled:opacity-50"
                          >
                            <RefreshCw
                              size={11}
                              className={reconnectingWsMap[scout.id] ? 'animate-spin' : ''}
                            />
                            {reconnectingWsMap[scout.id] ? '重连中...' : '重连WS'}
                          </button>
                        )}

                        {showHeaderBalance && (
                          <span
                            title={
                              liveBalanceError
                                ? liveBalanceError
                                : `交易账户可用: ${(liveAvailUsdt ?? 0).toFixed(2)}U | 总权益: ${(liveTotalUsdt ?? liveAvailUsdt ?? 0).toFixed(2)}U | 占用保证金: ${(liveUsedMargin ?? 0).toFixed(2)}U${
                                    liveFundingUsdt !== null ? ` | 资金账户: ${liveFundingUsdt.toFixed(2)}U` : ''
                                  }`
                            }
                            className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border font-mono text-[11px] font-bold leading-none whitespace-nowrap ${
                              liveBalanceError
                                ? 'bg-rose-950/70 border-rose-500/55 text-rose-300'
                                : lowBalance
                                  ? 'bg-amber-950/75 border-amber-500/60 text-amber-300'
                                  : 'bg-slate-950 border-emerald-500/35 text-emerald-300'
                            }`}
                          >
                            {liveBalanceError
                              ? '⚠️ 余额未获取'
                              : (liveAvailUsdt ?? 0) <= 0 &&
                                  ((liveTotalUsdt ?? 0) > 0 || (liveFundingUsdt ?? 0) > 0 || (liveUsedMargin ?? 0) > 0)
                                ? `权益: ${Math.max(liveTotalUsdt ?? 0, liveUsedMargin ?? 0).toFixed(2)} U${
                                    liveFundingUsdt && liveFundingUsdt > 0
                                      ? ` · 资金 ${liveFundingUsdt.toFixed(2)}U`
                                      : ' (可用 0)'
                                  }`
                                : lowBalance
                                  ? `⚠️ 余额: ${(liveAvailUsdt ?? 0).toFixed(2)} USDT${
                                      liveFundingUsdt && liveFundingUsdt > 0
                                        ? ` · 资金 ${liveFundingUsdt.toFixed(2)}U`
                                        : ''
                                    }`
                                  : `余额: ${(liveAvailUsdt ?? 0).toFixed(2)} USDT${
                                      liveTotalUsdt !== null && liveTotalUsdt > (liveAvailUsdt ?? 0) + 0.05
                                        ? ` / 权益 ${liveTotalUsdt.toFixed(2)}U`
                                        : ''
                                    }`}
                          </span>
                        )}
                      </div>
                    )}

                    {/* 当前目标（只读展示） */}
                    <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-950/70 border border-slate-800 text-xs min-w-0">
                      <span className="text-slate-400">当前目标：</span>
                      {isBound ? (
                        <>
                          <LeadTraderProfileLink
                            label={targetDisplayName}
                            url={resolveScoutBoundTraderProfileUrl(scout, extra)}
                            className="font-bold text-cyan-300 max-w-[180px]"
                            iconSize={11}
                          />
                          {extra.boundTrader && (
                            <span
                              className={`text-[10px] px-1.5 py-0.2 rounded font-bold ${
                                extra.boundTrader.isPositionPublic
                                  ? 'bg-emerald-500/15 text-emerald-300'
                                  : 'bg-amber-500/15 text-amber-300'
                              }`}
                            >
                              {extra.boundTrader.isPositionPublic ? '公开' : '隐藏'}
                            </span>
                          )}
                        </>
                      ) : (
                        <span className="text-slate-500 font-semibold">空闲</span>
                      )}
                      <button
                        type="button"
                        onClick={() => onGoToSelectionZone(scout.id)}
                        className="ml-1 text-[11px] text-indigo-400 hover:text-indigo-300 underline cursor-pointer"
                        title="前往 ② 筛选与编排区指派或更换带单员"
                      >
                        {isBound ? '去更换' : '去指派'}
                      </button>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    {/* 通道类型切换 */}
                    <div className="inline-flex items-center p-0.5 rounded-xl bg-slate-950 border border-slate-700/80 text-xs gap-0.5">
                      <button
                        type="button"
                        onClick={() => onSwitchScoutChannel(scout.id, 'PUBLIC_DIRECT')}
                        className={`px-2.5 py-1 rounded-lg font-bold transition-colors cursor-pointer ${
                          !isHiddenApi
                            ? 'bg-emerald-600/25 border border-emerald-400/60 text-emerald-200'
                            : 'border border-transparent text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        公开免 API 直连
                      </button>
                      <button
                        type="button"
                        onClick={() => onSwitchScoutChannel(scout.id, 'HIDDEN_API')}
                        className={`px-2.5 py-1 rounded-lg font-bold transition-colors cursor-pointer ${
                          isHiddenApi
                            ? 'bg-amber-600/25 border border-amber-400/60 text-amber-200'
                            : 'border border-transparent text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        小号只读 API (WS 毫秒推送)
                      </button>
                    </div>

                    {/* 删除按钮 */}
                    <button
                      type="button"
                      disabled={(Array.isArray(storeState?.scouts) ? storeState.scouts : []).length <= 1}
                      onClick={() => {
                        if ((Array.isArray(storeState?.scouts) ? storeState.scouts : []).length <= 1) {
                          showToast('warn', '至少保留 1 路侦察兵编制');
                          return;
                        }
                        if (scout.enabled || isBound) {
                          setConfirmDeleteScoutId((cur) =>
                            cur === scout.id ? null : scout.id
                          );
                        } else {
                          onRemoveScout(scout.id);
                        }
                      }}
                      title={
                        (Array.isArray(storeState?.scouts) ? storeState.scouts : []).length <= 1
                          ? '至少保留 1 路侦察兵'
                          : scout.enabled || isBound
                            ? '移除侦察兵（需二次确认）'
                            : '移除空闲侦察兵'
                      }
                      className="p-1.5 rounded-lg bg-slate-950 border border-slate-800 text-slate-400 hover:text-rose-400 hover:border-rose-500/40 disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer transition-colors"
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>

                {/* 运行中或已绑定带单员时的删除二次确认条 */}
                {isConfirmingDelete && (
                  <div className="px-3 py-2 rounded-xl bg-rose-950/55 border border-rose-500/50 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="text-rose-200 font-bold">
                      ⚠️ 确认移除「{formatScoutDisplayLabel(scout)}」？（
                      {scout.enabled ? '当前正在运行中' : ''}
                      {scout.enabled && isBound ? ' · ' : ''}
                      {isBound ? `已绑定目标：${targetDisplayName}` : ''}
                      ，移除后将立即停止监听）
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteScoutId(null)}
                        className="px-2.5 py-1 rounded-lg bg-slate-800 text-slate-200 font-bold cursor-pointer"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setConfirmDeleteScoutId(null);
                          onRemoveScout(scout.id);
                        }}
                        className="px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-black cursor-pointer"
                      >
                        确认移除
                      </button>
                    </div>
                  </div>
                )}

                {/* 通道体：极简免 API vs 展开小号只读 API */}
                {!isHiddenApi ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-xl bg-slate-950/70 border border-slate-800/80 text-xs">
                    <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 font-bold">
                      <ShieldCheck size={13} />
                      免 API · 仅支持公开持仓带单员
                    </span>
                    <span className="text-[11px] text-slate-500">
                      无需填写任何交易所密钥，指派公开持仓带单员后即可直接模拟/实盘
                    </span>
                  </div>
                ) : (
                  <div className="p-3.5 rounded-xl bg-amber-950/15 border border-amber-500/35 space-y-3 text-xs">
                    {/* 交易所选择 + API Key / Secret / Passphrase + 保存按钮 */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-2.5 items-end">
                      <div className="lg:col-span-2">
                        <label className="block text-slate-400 mb-1">小号交易所</label>
                        <select
                          value={draft.exchange}
                          onChange={(e) => {
                            const ex = e.target.value === 'BINANCE' ? 'BINANCE' : 'OKX';
                            setApiDrafts((prev) => ({
                              ...prev,
                              [scout.id]: { ...draft, exchange: ex, dirty: true },
                            }));
                            setApiTestMap((prev) => {
                              const next = { ...prev };
                              delete next[scout.id];
                              return next;
                            });
                          }}
                          className="w-full px-2.5 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white focus:outline-none focus:border-amber-400"
                        >
                          <option value="OKX">欧易 OKX</option>
                          <option value="BINANCE">币安 Binance</option>
                        </select>
                      </div>

                      <div className={draft.exchange === 'OKX' ? 'lg:col-span-3' : 'lg:col-span-4'}>
                        <label className="text-slate-400 mb-1 flex items-center gap-1">
                          只读 API Key
                          <ScoutTermTooltip text="仅勾选只读权限（Read-Only），严禁开启合约下单或提币权限" />
                        </label>
                        <input
                          type="text"
                          value={draft.apiKey}
                          onChange={(e) => {
                            const val = e.target.value;
                            setApiDrafts((prev) => ({
                              ...prev,
                              [scout.id]: { ...draft, apiKey: val, dirty: true },
                            }));
                            setApiTestMap((prev) => {
                              const next = { ...prev };
                              delete next[scout.id];
                              return next;
                            });
                          }}
                          placeholder="输入小号只读 API Key"
                          className="w-full px-2.5 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-white focus:outline-none focus:border-amber-400"
                        />
                      </div>

                      <div className={draft.exchange === 'OKX' ? 'lg:col-span-3' : 'lg:col-span-4'}>
                        <label className="block text-slate-400 mb-1">只读 Secret Key</label>
                        <input
                          type="password"
                          value={draft.apiSecret}
                          onChange={(e) => {
                            const val = e.target.value;
                            setApiDrafts((prev) => ({
                              ...prev,
                              [scout.id]: { ...draft, apiSecret: val, dirty: true },
                            }));
                            setApiTestMap((prev) => {
                              const next = { ...prev };
                              delete next[scout.id];
                              return next;
                            });
                          }}
                          placeholder="••••••••••••"
                          className="w-full px-2.5 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-white focus:outline-none focus:border-amber-400"
                        />
                      </div>

                      {draft.exchange === 'OKX' && (
                        <div className="lg:col-span-2">
                          <label className="block text-amber-300 mb-1">Passphrase</label>
                          <input
                            type="password"
                            value={draft.passphrase}
                            onChange={(e) => {
                              const val = e.target.value;
                              setApiDrafts((prev) => ({
                                ...prev,
                                [scout.id]: {
                                  ...draft,
                                  passphrase: val,
                                  dirty: true,
                                },
                              }));
                              setApiTestMap((prev) => {
                                const next = { ...prev };
                                delete next[scout.id];
                                return next;
                              });
                            }}
                            placeholder="API 密码"
                            className="w-full px-2.5 py-2 rounded-lg bg-slate-950 border border-amber-500/40 font-mono text-white focus:outline-none focus:border-amber-400"
                          />
                        </div>
                      )}

                      <div className="lg:col-span-2 flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={Boolean(localTest?.testing)}
                          onClick={() => handleSaveScoutApiConfig(scout)}
                          className="flex-1 px-3 py-2 rounded-lg bg-amber-600 hover:bg-amber-500 text-white font-black flex items-center justify-center gap-1 cursor-pointer disabled:opacity-50"
                        >
                          <Save size={12} />
                          {localTest?.testing ? '校验中...' : draft.dirty || !hasSavedKeys ? '保存并校验' : '保存'}
                        </button>
                        {hasSavedKeys && !draft.dirty && (
                          <button
                            type="button"
                            disabled={Boolean(localTest?.testing)}
                            onClick={() => void handleTestScoutReadOnlyApi(scout, draft)}
                            title="重新检测小号连通性与 USDT 余额"
                            className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 cursor-pointer disabled:opacity-50"
                          >
                            <RefreshCw
                              size={13}
                              className={localTest?.testing ? 'animate-spin' : ''}
                            />
                          </button>
                        )}
                      </div>
                    </div>

                    {!apiVerifyBadge.verifiedOk && apiVerifyBadge.detail && (
                      <div className="space-y-1.5">
                        {localTest?.status === 'ERROR' && localTest.message && (
                          <div className="px-2.5 py-1.5 rounded-lg bg-rose-950/45 border border-rose-500/35 text-[11px] text-rose-200 leading-relaxed">
                            ❌ {localTest.message}
                          </div>
                        )}
                        <OkxWhitelistIpAlert
                          errorText={apiVerifyBadge.detail}
                          okxSeenIp={localTest?.okxSeenIp}
                          expectedEgressIp={localTest?.expectedEgressIp}
                          onCopied={(ip) => showToast('success', `已复制 IP：${ip}`)}
                        />
                      </div>
                    )}

                    {/* ① 区直连小号只读探测与持仓抽屉（即使当前目标为空闲，也可直接查看小号实盘持仓与账户细节） */}
                    {hasSavedKeys && !draft.dirty && (
                      <div className="pt-2 border-t border-amber-500/20 space-y-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-[10.5px] text-slate-400">
                          <span className="font-mono">
                            状态：{chDisplay?.badgeText || apiVerifyBadge.label}
                            {chDisplay?.timestampText ? ` · ${chDisplay.timestampText}` : ''}
                            {liveProbeAt
                              ? ` · 最近探测 ${new Date(liveProbeAt).toLocaleTimeString('zh-CN', { hour12: false })}`
                              : ''}
                          </span>
                          {liveProbeTrace.length > 0 && (
                            <span className="font-mono text-slate-500 truncate max-w-full">
                              {liveProbeTrace.slice(0, 10).join(' · ')}
                            </span>
                          )}
                        </div>
                        {(() => {
                          const infraFirstTarget = Array.isArray(scout.followTargets)
                            ? scout.followTargets.find(
                                (t) => t.status === 'ACTIVE' || t.status === 'DRAINING_CLOSE_ONLY'
                              ) || scout.followTargets[0]
                            : undefined;
                          const resolvedInfraPrivate = Boolean(
                            infraFirstTarget?.isPrivate ||
                              extra.boundTrader?.isPrivate ||
                              scoutTask?.isPrivate ||
                              scoutTask?.privateRestricted
                          );
                          const resolvedInfraPublic = Boolean(
                            !resolvedInfraPrivate &&
                              leadTraderId &&
                              (infraFirstTarget?.isPositionPublic ??
                                (extra.boundTrader
                                  ? extra.boundTrader.isPositionPublic !== false
                                  : scout.leadInfo?.positionShow !== false))
                          );
                          return (
                            <TraderLivePositionsDrawer
                              scoutId={scout.id}
                              exchange={draft.exchange}
                              traderId={leadTraderId}
                              isPositionPublic={resolvedInfraPublic}
                              isPrivate={resolvedInfraPrivate}
                              connectionMode="HIDDEN_API"
                              hiddenApiCredentials={{
                                apiKey: scout.apiKey,
                                apiSecret: scout.apiSecret,
                                passphrase: scout.passphrase,
                              }}
                              defaultExpanded={false}
                              expandWhenHasData={true}
                              autoLoad={false}
                              persistKey={`infra:${scout.id}:${draft.exchange}`}
                              syncedSnapshot={
                                scoutTask || Array.isArray(scout.detectedPositions) || liveProbeTrace.length > 0
                                  ? {
                                      isRunning: scoutTask?.status === 'RUNNING',
                                      status: scoutTask?.status,
                                      lastSuccessAt: scoutTask?.lastSuccessAt ?? liveProbeAt ?? undefined,
                                      lastProbeAt: liveProbeAt ?? undefined,
                                      channelLabel: chDisplay?.badgeText,
                                      signalSourceTier: scoutTask?.signalSourceTier,
                                      positionReadable: scoutTask?.positionReadable,
                                      positionUnreadableReason: scoutTask?.positionUnreadableReason,
                                      okxProbeTrace: liveProbeTrace,
                                      balanceSummary:
                                        liveAvailUsdt !== null ||
                                        liveTotalUsdt !== null ||
                                        liveFundingUsdt !== null ||
                                        Boolean(liveBalanceError)
                                          ? {
                                              totalBalance: liveTotalUsdt ?? 0,
                                              availableMargin: liveAvailUsdt ?? 0,
                                              usedMargin: liveUsedMargin ?? 0,
                                              ...(liveFundingUsdt !== null
                                                ? { fundingBalance: liveFundingUsdt }
                                                : {}),
                                              ...(liveBalanceError
                                                ? { balanceError: liveBalanceError }
                                                : {}),
                                            }
                                          : null,
                                      lastError: scoutTask?.lastError,
                                      channelErrorDetail: scoutTask?.channelErrorDetail,
                                      binanceCopyWalletOnly: scoutTask?.binanceCopyWalletOnly,
                                      binanceCopyWalletUsdt: scoutTask?.binanceCopyWalletUsdt,
                                      binanceSapiStatusNote: scoutTask?.binanceSapiStatusNote,
                                      positions:
                                        scoutTask && Array.isArray(scoutTask.detectedPositions)
                                          ? scoutTask.detectedPositions
                                          : Array.isArray(scout.detectedPositions)
                                            ? scout.detectedPositions
                                            : [],
                                    }
                                  : null
                              }
                              onOkxProbeSuccess={(res) => {
                                copySignalStore.updateScoutPatch(scout.id, {
                                  detectedPositions: res.detectedPositions,
                                  ...(res.okxProbeTrace ? { okxProbeTrace: res.okxProbeTrace } : {}),
                                  lastProbeAt: res.timestamp,
                                  lastProbeChannel: res.channelSource || 'REST',
                                  ...(res.accountBalance ? { accountBalance: res.accountBalance } : {}),
                                });
                                setApiTestMap((prev) => ({
                                  ...prev,
                                  [scout.id]: {
                                    testing: false,
                                    status: 'OK',
                                    balanceUsdt: res.accountBalance?.availableMargin ?? null,
                                    totalBalance: res.accountBalance?.totalBalance ?? null,
                                    fundingUsdt: res.accountBalance?.fundingBalance ?? null,
                                    usedMargin: res.accountBalance?.usedMargin ?? null,
                                    balanceError: res.balanceError || res.accountBalance?.balanceError,
                                    okxProbeTrace: res.okxProbeTrace,
                                    lastProbeAt: res.timestamp,
                                    positionsCount: Array.isArray(res?.detectedPositions) ? res.detectedPositions.length : 0,
                                    message: `实时探测成功 · 识别持仓 ${Array.isArray(res?.detectedPositions) ? res.detectedPositions.length : 0} 个`,
                                  },
                                }));
                              }}
                              buttonSize="xs"
                            />
                          );
                        })()}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {/* =================================================================== */}
      {/* 2.5 公开榜单加速通道 (Commercial Relay)                               */}
      {/* =================================================================== */}
      <section className="rounded-2xl bg-slate-950/85 border border-slate-800 p-4 sm:p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <Globe size={17} className="text-indigo-400 shrink-0" />
            <h2 className="text-sm font-black text-white flex items-center gap-1.5 flex-wrap">
              <span>🌐 公开榜单加速通道 (Commercial Relay)</span>
              <ScoutTermTooltip text="商业版可配置专属中转缓存服务器，实现用户端 0 限流、免代理秒搜带单员" />
            </h2>
            <span
              className={`px-2 py-0.5 rounded-md text-[10px] font-bold border ${
                relayConfig.mode === 'CLOUD_RELAY'
                  ? 'bg-indigo-500/15 text-indigo-300 border-indigo-500/40'
                  : 'bg-slate-900 text-slate-400 border-slate-700'
              }`}
            >
              {relayConfig.mode === 'CLOUD_RELAY' ? '云端中转加速' : '本地直连（默认）'}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <div className="inline-flex items-center p-0.5 rounded-xl bg-slate-900 border border-slate-700/80 text-xs gap-0.5">
              <button
                type="button"
                onClick={() => {
                  updateRelayConfig({ mode: 'LOCAL_DIRECT' });
                }}
                className={`px-2.5 py-1 rounded-lg font-bold transition-colors cursor-pointer ${
                  relayConfig.mode !== 'CLOUD_RELAY'
                    ? 'bg-emerald-600/25 border border-emerald-400/60 text-emerald-200'
                    : 'border border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                本地直连（默认）
              </button>
              <button
                type="button"
                onClick={() => {
                  updateRelayConfig({ mode: 'CLOUD_RELAY' });
                  setRelayCardExpanded(true);
                }}
                className={`px-2.5 py-1 rounded-lg font-bold transition-colors cursor-pointer ${
                  relayConfig.mode === 'CLOUD_RELAY'
                    ? 'bg-indigo-600/30 border border-indigo-400/70 text-indigo-200'
                    : 'border border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                云端中转加速
              </button>
            </div>

            <button
              type="button"
              onClick={() => setRelayCardExpanded((prev) => !prev)}
              className="p-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-400 hover:text-white cursor-pointer"
              title={relayCardExpanded ? '收起中转配置' : '展开中转配置'}
            >
              {relayCardExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            </button>
          </div>
        </div>

        {(relayCardExpanded || relayConfig.mode === 'CLOUD_RELAY') && (
          <div className="pt-2 border-t border-slate-800/80 space-y-3 text-xs">
            {relayConfig.mode !== 'CLOUD_RELAY' ? (
              <p className="text-[11px] text-slate-400">
                当前使用<strong className="text-emerald-300 mx-1">本地直连模式</strong>
                （内置 5 分钟缓存 + 全局单车道防限流保护）；如需切换商业版免代理加速，请点击上方「云端中转加速」。
              </p>
            ) : (
              <>
                <div className="grid grid-cols-1 md:grid-cols-12 gap-2.5 items-end">
                  <div className="md:col-span-6">
                    <label className="text-slate-300 font-semibold mb-1 flex items-center gap-1">
                      中转服务器地址（Relay URL）
                      <ScoutTermTooltip text="填入部署了 relay-server 的服务器地址，例如 https://api.yourdomain.com 或 http://127.0.0.1:3888" />
                    </label>
                    <input
                      type="text"
                      value={relayConfig.relayUrl}
                      onChange={(e) => updateRelayConfig({ relayUrl: e.target.value })}
                      placeholder="https://api.yourdomain.com 或 http://IP:3888"
                      className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 font-mono text-white focus:outline-none focus:border-indigo-500"
                    />
                  </div>

                  <div className="md:col-span-4">
                    <label className="text-slate-300 font-semibold mb-1 flex items-center gap-1">
                      访问密钥（Access Token，选填）
                      <ScoutTermTooltip text="若中转服务端启动时配置了 RELAY_TOKEN，请在此填入相同密钥；请求时通过 x-relay-token 头校验" />
                    </label>
                    <input
                      type="password"
                      value={relayConfig.accessToken}
                      onChange={(e) => updateRelayConfig({ accessToken: e.target.value })}
                      placeholder="选填，防他人白嫖服务器"
                      className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 font-mono text-white focus:outline-none focus:border-indigo-500"
                    />
                  </div>

                  <div className="md:col-span-2">
                    <button
                      type="button"
                      disabled={relayTestState.testing}
                      onClick={() => void handleTestRelayConnectivity()}
                      className="w-full px-3 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white font-black flex items-center justify-center gap-1.5 cursor-pointer disabled:cursor-not-allowed transition-colors"
                    >
                      <RefreshCw
                        size={12}
                        className={relayTestState.testing ? 'animate-spin' : ''}
                      />
                      {relayTestState.testing ? '测试中...' : '测试连通性'}
                    </button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
                  <span>
                    若中转服务器超时（&gt;6s）或异常，2 区搜索雷达将自动平滑降级回本地直连通道，绝不白屏报错。
                  </span>
                  {relayConfig.relayUrl.trim() && !normalizeCommercialRelayUrl(relayConfig.relayUrl) && (
                    <span className="text-amber-300 font-semibold">
                      ⚠️ 地址需以 http:// 或 https:// 开头
                    </span>
                  )}
                </div>

                {relayTestState.message && (
                  <div
                    className={`px-3 py-1.5 rounded-lg border text-[11px] font-medium ${
                      relayTestState.ok
                        ? 'bg-emerald-950/45 border-emerald-500/40 text-emerald-300'
                        : 'bg-rose-950/45 border-rose-500/40 text-rose-300'
                    }`}
                  >
                    {relayTestState.ok ? '✅ ' : '❌ '}
                    {relayTestState.message}
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </section>

      {/* =================================================================== */}
      {/* 3. 全局风控底线、配置备份 & 官方返佣通道                               */}
      {/* =================================================================== */}
      <section className="rounded-2xl bg-slate-950/85 border border-slate-800 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 pb-3">
          <div>
            <h2 className="text-sm font-black text-white flex items-center gap-2">
              <Activity size={16} className="text-indigo-400" />
              全局风控底线与配置备份
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              控制全盘跟单总保证金占主账户比例、全局币种黑名单及本地配置的保存/导出导入。
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <input
              ref={backupInputRef}
              type="file"
              accept=".json,application/json"
              onChange={handleImportBackup}
              className="hidden"
            />
            <button
              type="button"
              onClick={handleSaveConfig}
              className="px-3 py-1.5 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/35 border border-emerald-500/40 text-emerald-200 font-bold flex items-center gap-1 cursor-pointer"
            >
              <Save size={12} /> 保存配置
            </button>
            <button
              type="button"
              onClick={handleExportBackup}
              className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 font-bold flex items-center gap-1 cursor-pointer"
            >
              <Download size={12} /> 导出备份
            </button>
            <button
              type="button"
              onClick={() => backupInputRef.current?.click()}
              className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 font-bold flex items-center gap-1 cursor-pointer"
            >
              <Upload size={12} /> 导入恢复
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
          <div>
            <label className="text-slate-400 mb-1 flex items-center gap-1">
              总保证金占用上限 (%)
              <ScoutTermTooltip text="所有侦察兵实盘仓位占主账户总保证金的最大比例上限，超限自动停开新单" />
            </label>
            <EditableNumberInput
              min={5}
              max={100}
              fallbackValue={30}
              value={storeState.globalConfig.maxTotalMarginPct}
              onValueChange={(v) =>
                copySignalStore.updateGlobalConfig({
                  maxTotalMarginPct: Math.max(5, Math.min(100, v)),
                })
              }
              className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 font-mono text-white"
            />
          </div>
          <div>
            <label className="text-slate-400 mb-1 flex items-center gap-1">
              防爆仓同时接管上限 (币种数)
              <ScoutTermTooltip text="同一时间最多允许几个币种处于防爆仓对冲救盘状态，防止极端行情占满保证金" />
            </label>
            <EditableNumberInput
              min={1}
              max={20}
              step={1}
              integer
              fallbackValue={3}
              value={storeState.globalConfig.maxConcurrentRescues}
              onValueChange={(v) =>
                copySignalStore.updateGlobalConfig({
                  maxConcurrentRescues: Math.max(1, v),
                })
              }
              className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 font-mono text-white"
            />
          </div>
          <div>
            <label className="text-slate-400 mb-1 flex items-center gap-1">
              最小 24H 成交额门槛 (万 USDT)
              <ScoutTermTooltip text="过滤流动性过低的小山寨币信号，避免滑点过大" />
            </label>
            <EditableNumberInput
              min={0}
              fallbackValue={0}
              value={storeState.globalConfig.min24hVolumeUsdt / 10000}
              onValueChange={(v) =>
                copySignalStore.updateGlobalConfig({
                  min24hVolumeUsdt: Math.max(0, v) * 10000,
                })
              }
              className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 font-mono text-white"
            />
          </div>
          <div>
            <label className="block text-slate-400 mb-1">全局币种黑名单 (逗号分隔)</label>
            <input
              type="text"
              value={blacklistDraft}
              onChange={(e) => setBlacklistDraft(e.target.value)}
              onBlur={() => {
                const list = blacklistDraft
                  .split(/[,，\s]+/)
                  .map((s) => s.trim().toUpperCase())
                  .filter(Boolean);
                copySignalStore.updateGlobalConfig({ symbolBlacklist: list });
              }}
              placeholder="如：PEPEUSDT, LUNCUSDT"
              className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 font-mono text-white"
            />
          </div>
        </div>

        {/* Official Rebate Bar */}
        <div className="rounded-xl bg-slate-900/75 border border-slate-800/90 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2 text-slate-300 min-w-0">
            <Gift size={15} className="text-amber-400 shrink-0" />
            <span className="truncate">
              <strong className="text-slate-200">官方返佣注册通道：</strong>
              {referralConfig.okx.enabled || referralConfig.binance.enabled
                ? referralConfig.okx.enabled
                  ? referralConfig.okx.benefitText
                  : referralConfig.binance.benefitText
                : '小号监听 & 实盘开单省手续费通道'}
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
                      onClick={() => onCopyInviteCode(ex)}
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
    </div>
  );
};

export default ScoutInfraZone;
