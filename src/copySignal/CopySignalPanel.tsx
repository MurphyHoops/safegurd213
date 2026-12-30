import React, { useEffect, useRef, useState } from 'react';
import { Minus, Maximize2, Activity, ChevronDown, ChevronRight, BookOpen } from 'lucide-react';
import { copySignalEngine } from './copySignalEngine';
import { copySignalStore, getNextDefaultScoutName } from './copySignalStore';
import {
  CopySignalPersistedState,
  ExitStrategyMode,
  formatScoutDisplayLabel,
  normalizeScoutRemark,
  resolveScoutDisplayById,
  ScoutAccountConfig,
  ScoutExchangeType,
  ScoutLeadInfo,
  ScoutMinNotionalPolicy,
  ScoutSizingMode,
} from './copySignalTypes';
import { SystemSettings } from '../../types';
import { OkxWhitelistIpAlert } from '../../components/scout/OkxWhitelistIpAlert';

const SCOUT_MINIMIZED_KEY = 'SCOUT_MODAL_MINIMIZED';
const broadcastScoutMinimized = (minimized: boolean) => {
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
};

/**
 * 顶栏右侧按钮组件：与左侧「打开智能扫描器」50% / 50% 并排挂载
 */
export const ScoutLauncherButton: React.FC<{ onClick: () => void }> = ({ onClick }) => {
  const [state, setState] = useState<CopySignalPersistedState>(() =>
    copySignalStore.getState()
  );

  useEffect(() => copySignalStore.subscribe(setState), []);

  const enabledScouts = state.scouts.filter((s) => s.enabled);
  const connectedCount = enabledScouts.filter((s) => s.wsStatus === 'CONNECTED').length;
  const hasError = enabledScouts.some((s) => s.wsStatus === 'ERROR');
  const activeSlotsCount = state.slots.filter((s) => s.status === 'ACTIVE').length;
  const isLive = state.globalConfig.runMode === 'LIVE';

  let borderClass = 'border-slate-700/80 bg-slate-900/80 text-slate-300 hover:border-cyan-500/60';
  let dotClass = 'bg-slate-500';
  let statusText = '(未开启)';

  if (hasError) {
    borderClass = 'border-rose-500/80 bg-rose-950/30 text-rose-200 animate-pulse';
    dotClass = 'bg-rose-500';
    statusText = '[WS重连异常]';
  } else if (enabledScouts.length > 0) {
    if (isLive) {
      borderClass = 'border-emerald-500/70 bg-emerald-950/25 text-emerald-200 hover:border-emerald-400';
      dotClass = 'bg-emerald-400 animate-ping';
      statusText = `[实盘中 · ${connectedCount}/${enabledScouts.length}路在线 · 持仓${activeSlotsCount}]`;
    } else {
      borderClass = 'border-amber-500/70 bg-amber-950/25 text-amber-200 hover:border-amber-400';
      dotClass = 'bg-amber-400 animate-pulse';
      statusText = `[模拟中 · ${connectedCount}/${enabledScouts.length}路在线 · 持仓${activeSlotsCount}]`;
    }
  }

  return (
    <button
      type="button"
      onClick={() => {
        broadcastScoutMinimized(false);
        onClick();
      }}
      className={`w-full h-full min-w-0 px-2 py-1 rounded border transition-all flex items-center justify-center gap-1.5 font-black text-[9px] tracking-wide cursor-pointer ${borderClass}`}
    >
      <span className="relative flex h-2 w-2 shrink-0">
        <span className={`inline-flex rounded-full h-2 w-2 ${dotClass}`} />
      </span>
      <span className="truncate">🛰️ 侦察兵获取运行</span>
      <span className="text-[8.5px] opacity-90 truncate">{statusText}</span>
    </button>
  );
};

export interface CopySignalMappingBodyProps {
  getMarkPrice?: (symbol: string) => number | undefined;
  systemSettings?: SystemSettings;
  onUpdateSystemSetting?: (key: keyof SystemSettings, value: any) => void;
  selectedScoutId?: string;
  onSelectScoutId?: (scoutId: string) => void;
  onAddScout?: () => void;
  onRemoveScout?: (scoutId: string) => void;
  onScoutChannelChanged?: (scout: ScoutAccountConfig, nextExchange: ScoutExchangeType) => void;
  onFirstEntryToggled?: (scoutId: string, onlyFirst: boolean) => void;
  onBackupImported?: () => void;
  onRequestLiveModeSwitch?: () => void;
  embeddedInHub?: boolean;
}

/**
 * 侦察兵跟单映射完整控制台弹窗（支持最小化至主页面右下角，排在「扫描终端运行中」右侧）
 */
export const CopySignalModal: React.FC<{
  open: boolean;
  onClose: () => void;
  getMarkPrice?: (symbol: string) => number | undefined;
  systemSettings?: SystemSettings;
  onUpdateSystemSetting?: (key: keyof SystemSettings, value: any) => void;
}> = ({ open, onClose, getMarkPrice, systemSettings, onUpdateSystemSetting }) => {
  const [state, setState] = useState<CopySignalPersistedState>(() =>
    copySignalStore.getState()
  );
  const [isMinimized, setIsMinimized] = useState<boolean>(() => {
    try {
      return localStorage.getItem(SCOUT_MINIMIZED_KEY) === 'true';
    } catch {
      return false;
    }
  });
  const [confirmLiveSwitch, setConfirmLiveSwitch] = useState<boolean>(false);

  useEffect(() => copySignalStore.subscribe(setState), []);

  useEffect(() => {
    if (open) {
      setIsMinimized(false);
      broadcastScoutMinimized(false);
    }
  }, [open]);

  useEffect(() => {
    const onExternalMinChange = (e: Event) => {
      const custom = e as CustomEvent<{ minimized: boolean }>;
      if (custom.detail && typeof custom.detail.minimized === 'boolean') {
        setIsMinimized(custom.detail.minimized);
      }
    };
    window.addEventListener('SCOUT_MINIMIZED_CHANGE', onExternalMinChange);
    return () => window.removeEventListener('SCOUT_MINIMIZED_CHANGE', onExternalMinChange);
  }, []);

  const handleMinimize = () => {
    setIsMinimized(true);
    broadcastScoutMinimized(true);
  };

  const handleRestoreFromMinimized = () => {
    setIsMinimized(false);
    broadcastScoutMinimized(false);
  };

  const handleFullClose = () => {
    setConfirmLiveSwitch(false);
    setIsMinimized(false);
    broadcastScoutMinimized(false);
    onClose();
  };

  if (!open && !isMinimized) return null;

  const { globalConfig } = state;

  if (isMinimized) {
    return (
      <div
        className="fixed bottom-6 right-6 transition-all duration-300 opacity-100 pointer-events-auto"
        style={{ zIndex: 100 }}
        onClick={handleRestoreFromMinimized}
        title="点击展开侦察兵跟单映射控制台"
      >
        <div className="bg-[#0b0e11] border border-slate-700 rounded-lg shadow-2xl p-3 flex items-center gap-3 cursor-pointer hover:border-cyan-500 hover:shadow-cyan-500/20 transition-all">
          <Activity size={20} className="text-cyan-400 animate-pulse" />
          <div className="text-xs font-bold text-white">
            侦察兵终端运行中
          </div>
          <Maximize2 size={16} className="text-slate-500" />
        </div>
      </div>
    );
  }

  const handleHeaderToggleRunMode = () => {
    if (globalConfig.runMode === 'SIMULATION') {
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
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-6xl max-h-[92vh] bg-[#0b111e] border border-cyan-500/40 rounded-xl shadow-2xl flex flex-col overflow-hidden text-slate-200">
        {/* 顶部标题与模式控制 */}
        <div className="px-5 py-3.5 bg-[#0f172a] border-b border-slate-800 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3 min-w-0">
            <span className="text-base md:text-lg font-bold text-cyan-400">
              🛰️ 侦察兵跟单映射控制台
            </span>
            <span className="text-xs text-slate-400">
              多源独立隔离 · 非对称防爆仓接管 · 虚拟子账本独立控制
            </span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleHeaderToggleRunMode}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-bold border transition-all cursor-pointer whitespace-nowrap shrink-0 ${
                globalConfig.runMode === 'LIVE'
                  ? 'bg-emerald-600/20 border-emerald-400 text-emerald-300 hover:bg-emerald-600/30'
                  : 'bg-amber-500/20 border-amber-400 text-amber-300 hover:bg-amber-500/30'
              }`}
            >
              {globalConfig.runMode === 'LIVE'
                ? '🟢 当前：实盘映射模式（点击切回模拟）'
                : '🟡 当前：模拟演练模式（免IP弹窗 · 点击切实盘）'}
            </button>
            <button
              type="button"
              onClick={handleMinimize}
              title="最小化至主页面右下角后台运行"
              className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white text-xs flex items-center gap-1 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <Minus size={14} />
              <span>最小化</span>
            </button>
            <button
              type="button"
              onClick={handleFullClose}
              className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white text-xs cursor-pointer whitespace-nowrap shrink-0"
            >
              关闭面板 ✕
            </button>
          </div>
        </div>

        <CopySignalMappingBody
          getMarkPrice={getMarkPrice}
          systemSettings={systemSettings}
          onUpdateSystemSetting={onUpdateSystemSetting}
          externalConfirmLiveSwitch={confirmLiveSwitch}
          onSetExternalConfirmLiveSwitch={setConfirmLiveSwitch}
        />
      </div>
    </div>
  );
};

export function CopySignalMappingBody({
  getMarkPrice,
  systemSettings,
  onUpdateSystemSetting,
  selectedScoutId,
  onSelectScoutId,
  onAddScout: externalAddScout,
  onRemoveScout: externalRemoveScout,
  onScoutChannelChanged,
  onFirstEntryToggled,
  onBackupImported,
  externalConfirmLiveSwitch,
  onSetExternalConfirmLiveSwitch,
  embeddedInHub = false,
}: CopySignalMappingBodyProps & {
  externalConfirmLiveSwitch?: boolean;
  onSetExternalConfirmLiveSwitch?: (val: boolean) => void;
}) {
  const [state, setState] = useState<CopySignalPersistedState>(() =>
    copySignalStore.getState()
  );
  const [blacklistDraft, setBlacklistDraft] = useState<string>(() =>
    copySignalStore.getState().globalConfig.symbolBlacklist.join(', ')
  );
  const [showBinanceMainConfig, setShowBinanceMainConfig] = useState<boolean>(false);
  const [showOkxMainConfig, setShowOkxMainConfig] = useState<boolean>(false);
  const [showGuide, setShowGuide] = useState<boolean>(true);
  const [verifyStateMap, setVerifyStateMap] = useState<
    Record<string, { testing: boolean; ok?: boolean; text?: string }>
  >({});
  const [saveNotice, setSaveNotice] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);
  const [importRefreshKey, setImportRefreshKey] = useState<number>(0);
  const [internalConfirmLiveSwitch, setInternalConfirmLiveSwitch] = useState<boolean>(false);
  const backupFileInputRef = useRef<HTMLInputElement | null>(null);
  const saveNoticeTimerRef = useRef<number | null>(null);

  const confirmLiveSwitch =
    externalConfirmLiveSwitch !== undefined ? externalConfirmLiveSwitch : internalConfirmLiveSwitch;
  const setConfirmLiveSwitch = (val: boolean | ((prev: boolean) => boolean)) => {
    const next = typeof val === 'function' ? val(confirmLiveSwitch) : val;
    setInternalConfirmLiveSwitch(next);
    onSetExternalConfirmLiveSwitch?.(next);
  };

  useEffect(() => {
    return () => {
      if (saveNoticeTimerRef.current !== null) {
        window.clearTimeout(saveNoticeTimerRef.current);
      }
    };
  }, []);

  useEffect(() => copySignalStore.subscribe(setState), []);

  useEffect(() => {
    setBlacklistDraft(state.globalConfig.symbolBlacklist.join(', '));
  }, [state.globalConfig.symbolBlacklist]);

  const { globalConfig, scouts, slots, logs } = state;
  const activeSlots = slots.filter((s) => s.status === 'ACTIVE');

  const handleToggleRunMode = () => {
    if (globalConfig.runMode === 'SIMULATION') {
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
    }
  };

  const handleConfirmLiveSwitch = () => {
    setConfirmLiveSwitch(false);
    copySignalStore.updateGlobalConfig({ runMode: 'LIVE' });
    copySignalStore.appendLog({
      scoutName: 'SYSTEM',
      symbol: 'MODE',
      side: 'LONG',
      action: '运行模式切换',
      detail: '已确认切换为【实盘映射模式】（新开仓信号将按目标交易所执行真实/模拟盘下单）',
      level: 'WARN',
    });
  };

  const handleAddScout = () => {
    if (externalAddScout) {
      externalAddScout();
      return;
    }
    const newScout: ScoutAccountConfig = {
      id: `SCOUT_${Date.now()}`,
      name: getNextDefaultScoutName(scouts),
      exchange: 'OKX',
      targetExchange: 'ACTIVE',
      apiKey: '',
      apiSecret: '',
      passphrase: '',
      enabled: false,
      sizingMode: 'FIXED_NOTIONAL',
      sizeRatio: 1.0,
      maxNotionalUsdt: 500,
      minNotionalPolicy: 'SKIP',
      notionalUsdt: 100,
      maxSlippagePct: 1.5,
      onlyFirstEntryPerSymbol: true,
      exitStrategy: 'ASYMMETRIC_RESCUE',
      rescueTriggerLossPct: -8.0,
      wsStatus: 'DISCONNECTED',
    };
    copySignalStore.addScout(newScout);
  };

  const showSaveNotice = (type: 'success' | 'error', text: string) => {
    setSaveNotice({ type, text });
    if (saveNoticeTimerRef.current !== null) {
      window.clearTimeout(saveNoticeTimerRef.current);
    }
    saveNoticeTimerRef.current = window.setTimeout(() => {
      setSaveNotice(null);
      saveNoticeTimerRef.current = null;
    }, 4500);
  };

  const handleSaveScoutsConfig = () => {
    const ok = copySignalStore.saveScoutsNow();
    if (ok) {
      showSaveNotice('success', '✅ 已永久保存至本地');
      copySignalStore.appendLog({
        scoutName: 'SYSTEM',
        symbol: 'CONFIG',
        side: 'LONG',
        action: '保存侦察兵配置',
        detail: `已将 ${scouts.length} 个侦察兵完整配置及密钥持久化保存至本地存储`,
        level: 'SUCCESS',
      });
    } else {
      showSaveNotice('error', '❌ 本地存储写入失败，请检查浏览器存储权限或空间');
    }
  };

  const handleExportScoutsBackup = () => {
    if (scouts.length === 0) {
      showSaveNotice('error', '❌ 当前暂无可导出的侦察兵账号配置');
      return;
    }
    try {
      const backup = copySignalStore.exportScoutsBackup();
      const jsonStr = JSON.stringify(backup, null, 2);
      const blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(
        now.getHours()
      )}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      const a = document.createElement('a');
      a.href = url;
      a.download = `savior-scout-accounts-${stamp}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      showSaveNotice('success', `✅ 已导出 ${backup.scouts.length} 个侦察兵密钥配置备份 (.json)`);
      copySignalStore.appendLog({
        scoutName: 'SYSTEM',
        symbol: 'BACKUP',
        side: 'LONG',
        action: '导出侦察兵备份',
        detail: `已导出 ${backup.scouts.length} 个侦察兵完整配置备份文件`,
        level: 'SUCCESS',
      });
    } catch (err: any) {
      showSaveNotice('error', `❌ 导出备份失败: ${err?.message || '未知错误'}`);
    }
  };

  const handleImportScoutsBackup = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    try {
      const rawText = await file.text();
      const parsed = JSON.parse(rawText);
      const candidateList = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray(parsed.scouts)
        ? parsed.scouts
        : [];
      for (const item of candidateList) {
        if (item && typeof item === 'object' && typeof item.id === 'string') {
          const existing = scouts.find((s) => s.id === item.id);
          if (existing) {
            copySignalEngine.stopScoutWatcher(existing.id, true);
          }
        }
      }

      const { importedCount } = copySignalStore.importScoutsBackup(parsed);
      setImportRefreshKey((k) => k + 1);
      onBackupImported?.();
      showSaveNotice('success', `✅ 已成功导入并恢复 ${importedCount} 个侦察兵账号配置（已自动保存至本地）`);
      copySignalStore.appendLog({
        scoutName: 'SYSTEM',
        symbol: 'RESTORE',
        side: 'LONG',
        action: '导入恢复侦察兵备份',
        detail: `从 ${file.name} 导入恢复 ${importedCount} 个侦察兵配置，请按需核验并启动监听`,
        level: 'SUCCESS',
      });
    } catch (err: any) {
      showSaveNotice('error', `❌ 导入恢复失败: ${err?.message || '请确认选择了有效的 JSON 备份文件'}`);
    }
  };

  const handleToggleScoutEnabled = (scout: ScoutAccountConfig) => {
    const isCurrentlyRunning =
      Boolean(scout.enabled) ||
      scout.wsStatus === 'CONNECTED' ||
      scout.wsStatus === 'CONNECTING';

    if (!isCurrentlyRunning) {
      const scoutExchange = scout.exchange || 'BINANCE';
      if (scoutExchange === 'BINANCE_LEAD') {
        if (!(scout.leadPortfolioId || '').trim()) {
          setVerifyStateMap((prev) => ({
            ...prev,
            [scout.id]: {
              testing: false,
              ok: false,
              text: '❌ 请先填写币安公域带单员 ID (portfolioId) 或带单员详情页链接！',
            },
          }));
          return;
        }
      } else {
        if (!scout.apiKey.trim() || !scout.apiSecret.trim()) {
          setVerifyStateMap((prev) => ({
            ...prev,
            [scout.id]: {
              testing: false,
              ok: false,
              text: '❌ 请先填写该侦察兵普通合约账号的只读 API Key 和 Secret Key！',
            },
          }));
          return;
        }
        if (scoutExchange === 'OKX' && !scout.passphrase?.trim()) {
          setVerifyStateMap((prev) => ({
            ...prev,
            [scout.id]: {
              testing: false,
              ok: false,
              text: '❌ 欧易 (OKX) API 必须填写创建时设置的 Passphrase（API 密码）！',
            },
          }));
          return;
        }
      }
      setVerifyStateMap((prev) => {
        if (!(scout.id in prev)) return prev;
        const next = { ...prev };
        delete next[scout.id];
        return next;
      });
      copySignalEngine.startScoutWatcher(scout.id);
    } else {
      copySignalEngine.stopScoutWatcher(scout.id, true);
    }
  };

  const handleVerifyScoutConnection = async (scout: ScoutAccountConfig) => {
    const scoutExchange = (scout.exchange || 'BINANCE') as ScoutExchangeType;
    const apiKey = (scout.apiKey || '').trim();
    const apiSecret = (scout.apiSecret || '').trim();
    const passphrase = (scout.passphrase || '').trim();
    const leadPortfolioId = (scout.leadPortfolioId || '').trim();

    if (scoutExchange === 'BINANCE_LEAD') {
      if (!leadPortfolioId) {
        setVerifyStateMap((prev) => ({
          ...prev,
          [scout.id]: {
            testing: false,
            ok: false,
            text: '❌ 请先填写币安公域带单员 ID 或详情页链接后再验证连接',
          },
        }));
        return;
      }
    } else {
      if (!apiKey || !apiSecret) {
        setVerifyStateMap((prev) => ({
          ...prev,
          [scout.id]: {
            testing: false,
            ok: false,
            text: '❌ 请先填写 API Key 和 Secret Key 后再验证连接',
          },
        }));
        return;
      }

      if (scoutExchange === 'OKX' && !passphrase) {
        setVerifyStateMap((prev) => ({
          ...prev,
          [scout.id]: {
            testing: false,
            ok: false,
            text: '❌ 欧易 (OKX) API 必须先填写创建时设置的 Passphrase（API 密码）',
          },
        }));
        return;
      }
    }

    setVerifyStateMap((prev) => ({
      ...prev,
      [scout.id]: { testing: true },
    }));

    const startTime = Date.now();
    try {
      const endpoint =
        scoutExchange === 'OKX'
          ? '/api/okx/copy-positions'
          : scoutExchange === 'BINANCE_LEAD'
          ? '/api/binance/lead-positions'
          : '/api/binance/copy-positions';
      const payload =
        scoutExchange === 'OKX'
          ? {
              apiKey,
              apiSecret,
              passphrase,
              ...(leadPortfolioId ? { leadTraderId: leadPortfolioId } : {}),
            }
          : scoutExchange === 'BINANCE_LEAD'
          ? { portfolioId: leadPortfolioId }
          : { apiKey, apiSecret };

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => null);
      const latencyMs = Date.now() - startTime;

      if (res.ok && data?.success) {
        const rawPosList = Array.isArray(data.positions) ? data.positions : [];
        const posCount = rawPosList.length;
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
            updateTime: Number(item.updateTime || Date.now()),
            source: typeof item.source === 'string' ? item.source : undefined,
            ...(item.isPrivacyMasked ? { isPrivacyMasked: true } : {}),
            ...(typeof item.plaintextRestoredFrom === 'string' && item.plaintextRestoredFrom
              ? { plaintextRestoredFrom: item.plaintextRestoredFrom }
              : {}),
          }));
        const rawBal = data.accountBalance;
        const okxProbeTrace: string[] | undefined = Array.isArray(data.okxProbeTrace)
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

        copySignalStore.updateScoutPatch(scout.id, {
          detectedPositions: normalizedDetected,
          ...(leadInfo
            ? {
                leadInfo,
                leadTraderId: leadInfo.portfolioId,
                ...(leadInfo.nickname ? { leadTraderName: leadInfo.nickname } : {}),
              }
            : {}),
          ...(okxProbeTrace ? { okxProbeTrace } : {}),
          lastProbeAt: Number(data.timestamp || Date.now()),
          lastProbeChannel: String(data.channelSource || 'REST'),
          ...(!data.positionHidden && !scout.enabled
            ? {
                errorMsg: undefined,
                ...(scout.wsStatus === 'ERROR' ? { wsStatus: 'DISCONNECTED' as const } : {}),
              }
            : {}),
          ...(rawBal && typeof rawBal === 'object'
            ? {
                accountBalance: {
                  totalBalance: Number.isFinite(Number(rawBal.totalBalance)) ? Number(rawBal.totalBalance) : 0,
                  availableMargin: Number.isFinite(Number(rawBal.availableMargin)) ? Number(rawBal.availableMargin) : 0,
                  usedMargin: Number.isFinite(Number(rawBal.usedMargin)) ? Number(rawBal.usedMargin) : 0,
                  ...(Number.isFinite(Number(rawBal.fundingBalance))
                    ? { fundingBalance: Number(rawBal.fundingBalance) }
                    : {}),
                  ...(typeof (rawBal.balanceError || data.balanceError) === 'string'
                    ? { balanceError: String(rawBal.balanceError || data.balanceError) }
                    : {}),
                  ...(Number.isFinite(Number(rawBal.balanceUpdatedAt))
                    ? { balanceUpdatedAt: Number(rawBal.balanceUpdatedAt) }
                    : {}),
                },
              }
            : {}),
        });

        if (data.positionHidden) {
          const warnText = `⚠️ ${data.warning || '该带单员已关闭公开持仓展示 (positionShow=false)'}`;
          setVerifyStateMap((prev) => ({
            ...prev,
            [scout.id]: { testing: false, ok: false, text: warnText },
          }));
          copySignalStore.appendLog({
            scoutId: scout.id,
            scoutName: scout.name,
            scoutRemark: normalizeScoutRemark(scout.remark),
            symbol: 'SYSTEM',
            side: 'LONG',
            action: '持仓展示已关闭',
            detail: warnText,
            level: 'WARN',
          });
        } else {
          const leadNickPrefix = leadInfo?.nickname ? `${leadInfo.nickname} · ` : '';
          const okText = `✅ 连接通畅 (${latencyMs}ms · ${leadNickPrefix}当前持仓 ${posCount} 个)`;
          setVerifyStateMap((prev) => ({
            ...prev,
            [scout.id]: { testing: false, ok: true, text: okText },
          }));
          copySignalStore.appendLog({
            scoutId: scout.id,
            scoutName: scout.name,
            scoutRemark: normalizeScoutRemark(scout.remark),
            symbol: 'SYSTEM',
            side: 'LONG',
            action: '验证连接成功',
            detail: `[${scoutExchange}] ${okText}${okxProbeTrace ? ` | ${okxProbeTrace.join(' · ')}` : ''}`,
            level: 'SUCCESS',
          });
        }
      } else {
        if (Array.isArray(data?.okxProbeTrace)) {
          copySignalStore.updateScoutPatch(scout.id, {
            okxProbeTrace: data.okxProbeTrace.map(String),
          });
        }
        const rawErr = String(data?.error || '').trim();
        const friendlyErr =
          rawErr && !/^no message available$/i.test(rawErr)
            ? rawErr
            : `连接校验失败 (HTTP ${res.status} · 阶段：校验信号源)，请核对带单 ID 或公开持仓设置`;
        const errText = `❌ ${friendlyErr}`;
        setVerifyStateMap((prev) => ({
          ...prev,
          [scout.id]: { testing: false, ok: false, text: errText },
        }));
      }
    } catch (err: any) {
      setVerifyStateMap((prev) => ({
        ...prev,
        [scout.id]: {
          testing: false,
          ok: false,
          text: `❌ ${err?.message || '网络请求异常，请检查后端连接'}`,
        },
      }));
    }
  };

  return (
    <div className={embeddedInHub ? 'flex-1 min-h-0 flex flex-col overflow-hidden text-slate-200' : 'flex-1 min-h-0 flex flex-col overflow-hidden text-slate-200'}>
        {confirmLiveSwitch && globalConfig.runMode === 'SIMULATION' && (
          <div className="px-5 py-2.5 bg-amber-950/60 border-b border-amber-500/50 flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="text-amber-200 font-medium">
              ⚠️ 确认切换为【实盘映射模式】吗？切换后，侦察兵捕获的新开仓信号将直接向你的带单主账号发送真实交易指令！
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={handleConfirmLiveSwitch}
                className="px-3 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-bold cursor-pointer transition-colors whitespace-nowrap shrink-0"
              >
                确认切换实盘
              </button>
              <button
                type="button"
                onClick={() => setConfirmLiveSwitch(false)}
                className="px-3 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 font-semibold cursor-pointer transition-colors whitespace-nowrap shrink-0"
              >
                取消
              </button>
            </div>
          </div>
        )}

        {/* 顶栏新手导读横幅（一句话看懂 + 4步上手，可折叠/默认展开） */}
        <div className="px-5 py-2.5 bg-slate-900/95 border-b border-slate-800">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-start md:items-center gap-2 text-xs text-slate-200 min-w-0">
              <BookOpen size={14} className="text-cyan-400 shrink-0 mt-0.5 md:mt-0" />
              <div className="leading-relaxed">
                <span className="font-bold text-cyan-300 mr-1.5">新手导读 · 一句话看懂：</span>
                <span className="text-slate-200">
                  侦察兵负责“盯信号” → 主账号负责“按你的规则去币安/欧易开单” → 赚了跟带单员平仓，亏到红线自动交由主系统防爆仓救火。
                </span>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setShowGuide((prev) => !prev)}
              className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 text-[11px] font-medium flex items-center gap-1 cursor-pointer transition-colors whitespace-nowrap shrink-0"
            >
              {showGuide ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <span>{showGuide ? '收起上手步骤' : '展开 4 步上手'}</span>
            </button>
          </div>

          {showGuide && (
            <div className="mt-2.5 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-2 text-[11px]">
              <div className="px-2.5 py-2 rounded-lg bg-slate-950/80 border border-slate-800/90 text-slate-300 leading-relaxed">
                <span className="font-bold text-cyan-300 mr-1">1. 选通道并测通：</span>
                填只读 API 或币安带单 ID，点「验证连接」确认通畅，再点「保存配置」
              </div>
              <div className="px-2.5 py-2 rounded-lg bg-slate-950/80 border border-slate-800/90 text-slate-300 leading-relaxed">
                <span className="font-bold text-cyan-300 mr-1">2. 定仓位与去向：</span>
                新手建议先用「固定名义价值」，选好开在币安还是欧易，勾选同币种同方向仅跟首单
              </div>
              <div className="px-2.5 py-2 rounded-lg bg-slate-950/80 border border-slate-800/90 text-slate-300 leading-relaxed">
                <span className="font-bold text-cyan-300 mr-1">3. 先模拟后实盘：</span>
                先在模拟演练模式观察是否正常抓单与接管，确认无误再切实盘
              </div>
              <div className="px-2.5 py-2 rounded-lg bg-slate-950/80 border border-slate-800/90 text-slate-300 leading-relaxed">
                <span className="font-bold text-cyan-300 mr-1">4. 看状态与日志：</span>
                卡片看信号源持仓、中栏看已开虚拟子账本、底栏查拦截/报错原因
              </div>
            </div>
          )}
        </div>

        {/* 主体滚动区：5 大业务板块 */}
        <div className="flex-1 overflow-y-auto p-5 space-y-5">
          {/* ================= 板块 1：全局总控与配置备份区 ================= */}
          <section className="p-4 rounded-xl bg-slate-900/75 border border-slate-800 space-y-3.5">
            <div className="flex flex-wrap items-start justify-between gap-3 pb-3 border-b border-slate-800/80">
              <div className="space-y-1 min-w-0">
                <div className="flex flex-wrap items-center gap-2.5">
                  <h3 className="text-sm font-bold text-cyan-300">
                    板块 1 · 全局总控与配置备份区
                  </h3>
                  <button
                    type="button"
                    onClick={handleToggleRunMode}
                    className={`px-2.5 py-1 rounded-md text-[11px] font-bold border transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                      globalConfig.runMode === 'LIVE'
                        ? 'bg-emerald-950/70 border-emerald-500/60 text-emerald-300 hover:bg-emerald-900/60'
                        : 'bg-amber-950/70 border-amber-500/60 text-amber-300 hover:bg-amber-900/60'
                    }`}
                  >
                    {globalConfig.runMode === 'LIVE'
                      ? '🟢 实盘下单模式中（点击切回模拟）'
                      : '🟡 模拟演练模式中（点击切换实盘）'}
                  </button>
                </div>
                <p className="text-xs text-slate-400 leading-relaxed">
                  管理当前是模拟演练还是实盘下单，并把填好的侦察兵密钥与参数存到本地，支持一键导出/导入备份，换环境不用重输。
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <input
                  ref={backupFileInputRef}
                  type="file"
                  accept=".json,application/json"
                  onChange={handleImportScoutsBackup}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={handleSaveScoutsConfig}
                  className="px-3 py-1.5 rounded-lg bg-emerald-600/25 hover:bg-emerald-600/40 text-emerald-200 border border-emerald-500/50 text-xs font-semibold cursor-pointer transition-colors whitespace-nowrap shrink-0"
                >
                  💾 保存配置
                </button>
                <button
                  type="button"
                  onClick={handleExportScoutsBackup}
                  className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-600/70 text-xs font-semibold cursor-pointer transition-colors whitespace-nowrap shrink-0"
                >
                  📤 导出备份
                </button>
                <button
                  type="button"
                  onClick={() => backupFileInputRef.current?.click()}
                  className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-600/70 text-xs font-semibold cursor-pointer transition-colors whitespace-nowrap shrink-0"
                >
                  📥 导入恢复
                </button>
                <button
                  type="button"
                  onClick={handleAddScout}
                  className="px-3 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-semibold cursor-pointer transition-colors whitespace-nowrap shrink-0"
                >
                  + 新增侦察兵
                </button>
              </div>
            </div>

            {saveNotice && (
              <div
                className={`px-3 py-2 rounded-lg border text-xs font-medium ${
                  saveNotice.type === 'success'
                    ? 'bg-emerald-950/50 border-emerald-500/50 text-emerald-300'
                    : 'bg-rose-950/50 border-rose-500/50 text-rose-300'
                }`}
              >
                {saveNotice.text}
              </div>
            )}

            {/* 全局资金安全垫与入口过滤总闸 */}
            <div className="grid grid-cols-1 md:grid-cols-4 gap-3 text-xs">
              <div>
                <label className="block text-slate-400 mb-1">跟单总保证金占用上限 (%)</label>
                <input
                  key={`margin-${globalConfig.maxTotalMarginPct}-${importRefreshKey}`}
                  type="text"
                  defaultValue={globalConfig.maxTotalMarginPct}
                  onBlur={(e) => {
                    const v = parseFloat(e.target.value);
                    copySignalStore.updateGlobalConfig({
                      maxTotalMarginPct: Number.isFinite(v) && v > 0 ? v : 30,
                    });
                  }}
                  className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700 text-slate-100 font-mono tabular-nums"
                />
              </div>
              <div>
                <label className="block text-slate-400 mb-1">防爆仓同时接管上限 (币种数)</label>
                <input
                  key={`rescues-${globalConfig.maxConcurrentRescues}-${importRefreshKey}`}
                  type="text"
                  defaultValue={globalConfig.maxConcurrentRescues}
                  onBlur={(e) => {
                    const v = parseInt(e.target.value, 10);
                    copySignalStore.updateGlobalConfig({
                      maxConcurrentRescues: Number.isFinite(v) && v > 0 ? v : 3,
                    });
                  }}
                  className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700 text-slate-100 font-mono tabular-nums"
                />
              </div>
              <div>
                <label className="block text-slate-400 mb-1">最小 24H 成交额门槛 (万 USDT)</label>
                <input
                  key={`minvol-${globalConfig.min24hVolumeUsdt}-${importRefreshKey}`}
                  type="text"
                  defaultValue={globalConfig.min24hVolumeUsdt / 10000}
                  onBlur={(e) => {
                    const v = parseFloat(e.target.value);
                    copySignalStore.updateGlobalConfig({
                      min24hVolumeUsdt: Number.isFinite(v) && v >= 0 ? v * 10000 : 20000000,
                    });
                  }}
                  className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700 text-slate-100 font-mono tabular-nums"
                />
              </div>
              <div>
                <label className="block text-slate-400 mb-1">全局币种黑名单 (逗号分隔)</label>
                <input
                  type="text"
                  placeholder="如: PEPEUSDT, WIFUSDT"
                  value={blacklistDraft}
                  onChange={(e) => setBlacklistDraft(e.target.value)}
                  onBlur={() => {
                    const list = blacklistDraft
                      .split(/[,，\s]+/)
                      .map((s) => s.trim().toUpperCase())
                      .filter(Boolean);
                    copySignalStore.updateGlobalConfig({ symbolBlacklist: list });
                  }}
                  className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700 text-slate-100"
                />
              </div>
            </div>

            {/* 独立区 1：全局开仓平台总闸开关（外露展示，不折叠） */}
            {(() => {
              const activeMainExchange: 'BINANCE' | 'OKX' =
                systemSettings?.activeExchange === 'OKX' ? 'OKX' : 'BINANCE';
              const hasBinanceMainKeys = Boolean(
                systemSettings?.binanceApiKey?.trim() && systemSettings?.binanceApiSecret?.trim()
              );
              const hasOkxMainKeys = Boolean(
                systemSettings?.okxApiKey?.trim() &&
                  systemSettings?.okxApiSecret?.trim() &&
                  systemSettings?.okxPassphrase?.trim()
              );

              return (
                <div className="space-y-2.5 pt-1">
                  <div className="p-3 rounded-lg bg-slate-950/85 border border-cyan-500/35 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs font-bold text-cyan-300 whitespace-nowrap shrink-0">
                          全局开仓平台总闸
                        </span>
                        <div className="inline-flex items-center p-1 rounded-lg bg-slate-900 border border-slate-700/80 gap-1">
                          <button
                            type="button"
                            onClick={() => onUpdateSystemSetting?.('activeExchange', 'BINANCE')}
                            className={`px-3 py-1.5 rounded-md text-xs font-bold transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                              activeMainExchange === 'BINANCE'
                                ? 'bg-amber-500/20 border border-amber-400/70 text-amber-200'
                                : 'border border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800/70'
                            }`}
                          >
                            🟡 币安平台开仓 (Binance)
                          </button>
                          <button
                            type="button"
                            onClick={() => onUpdateSystemSetting?.('activeExchange', 'OKX')}
                            className={`px-3 py-1.5 rounded-md text-xs font-bold transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                              activeMainExchange === 'OKX'
                                ? 'bg-sky-500/20 border border-sky-400/70 text-sky-200'
                                : 'border border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800/70'
                            }`}
                          >
                            ⚫ 欧易平台开仓 (OKX)
                          </button>
                        </div>
                      </div>

                      {activeMainExchange === 'OKX' && !hasOkxMainKeys && (
                        <span className="px-2.5 py-1 rounded-md bg-rose-950/70 border border-rose-500/60 text-rose-200 text-[11px] font-bold whitespace-nowrap shrink-0">
                          ⚠️ 请先在下方「欧易主账号 API」中填写密钥
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-slate-400 leading-relaxed">
                      全局开仓总闸：点选币安即在币安平台开仓，点选欧易即在欧易平台开仓（侦察兵若选“跟随当前主平台”亦受此开关控制）。
                    </p>
                  </div>

                  {/* 独立区 2：币安（Binance）主账号 API 快捷配置（独立折叠） */}
                  <div className="rounded-lg bg-slate-950/60 border border-amber-500/30 overflow-hidden">
                    <button
                      type="button"
                      onClick={() => setShowBinanceMainConfig((v) => !v)}
                      className="w-full px-3.5 py-2 flex flex-wrap items-center justify-between gap-2 text-xs hover:bg-slate-800/50 transition-colors cursor-pointer"
                    >
                      <div className="flex flex-wrap items-center gap-2 font-bold text-amber-300">
                        {showBinanceMainConfig ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        <span>🟡 币安（Binance）主账号 API 配置</span>
                      </div>
                      <span className="text-[11px] text-slate-400">
                        {hasBinanceMainKeys
                          ? '🟢 主账号密钥已配置（点击展开修改）'
                          : '⚪ 未配置币安主账号密钥（点击展开填写）'}
                      </span>
                    </button>

                    {showBinanceMainConfig && (
                      <div className="px-3.5 pb-3.5 pt-2.5 border-t border-slate-800/80 space-y-2.5 text-xs">
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                          <div>
                            <label className="block text-slate-400 mb-1">Binance API Key</label>
                            <input
                              type="text"
                              placeholder="填写币安主账号合约交易 API Key"
                              value={systemSettings?.binanceApiKey || ''}
                              onChange={(e) => onUpdateSystemSetting?.('binanceApiKey', e.target.value)}
                              className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700 text-slate-100"
                            />
                          </div>
                          <div>
                            <label className="block text-slate-400 mb-1">Binance Secret Key</label>
                            <input
                              type="password"
                              placeholder="••••••••••••"
                              value={systemSettings?.binanceApiSecret || ''}
                              onChange={(e) =>
                                onUpdateSystemSetting?.('binanceApiSecret', e.target.value)
                              }
                              className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700 text-slate-100"
                            />
                          </div>
                        </div>
                        <p className="text-[11px] text-slate-400 leading-relaxed">
                          仅用于币安主账号实盘开平仓鉴权，请确认在币安 API 管理中勾选「允许合约」并完成 IP 白名单（或设为无 IP 限制）。
                        </p>
                      </div>
                    )}
                  </div>

                  {/* 独立区 3：欧易（OKX）主账号 API 快捷配置（独立折叠，仅留欧易专属配置） */}
                  <div className="rounded-lg bg-slate-950/60 border border-sky-500/30 overflow-hidden">
                    <button
                      type="button"
                      onClick={() => setShowOkxMainConfig((v) => !v)}
                      className="w-full px-3.5 py-2 flex flex-wrap items-center justify-between gap-2 text-xs hover:bg-slate-800/50 transition-colors cursor-pointer"
                    >
                      <div className="flex flex-wrap items-center gap-2 font-bold text-sky-300">
                        {showOkxMainConfig ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        <span>⚫ 欧易（OKX）主账号 API 配置</span>
                        {systemSettings?.okxSimulated && (
                          <span className="text-[11px] font-normal text-cyan-300">
                            · 欧易模拟盘已开启
                          </span>
                        )}
                      </div>
                      <span className="text-[11px] text-slate-400">
                        {hasOkxMainKeys
                          ? '🟢 主账号密钥已配置（点击展开修改）'
                          : '⚪ 未配置欧易主账号密钥（点击展开填写）'}
                      </span>
                    </button>

                    {showOkxMainConfig && (
                      <div className="px-3.5 pb-3.5 pt-2.5 border-t border-slate-800/80 space-y-3 text-xs">
                        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                          <div>
                            <label className="block text-slate-400 mb-1">OKX API Key</label>
                            <input
                              type="text"
                              placeholder="填写欧易主账号交易 API Key"
                              value={systemSettings?.okxApiKey || ''}
                              onChange={(e) => onUpdateSystemSetting?.('okxApiKey', e.target.value)}
                              className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700 text-slate-100"
                            />
                          </div>
                          <div>
                            <label className="block text-slate-400 mb-1">OKX Secret Key</label>
                            <input
                              type="password"
                              placeholder="••••••••••••"
                              value={systemSettings?.okxApiSecret || ''}
                              onChange={(e) => onUpdateSystemSetting?.('okxApiSecret', e.target.value)}
                              className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700 text-slate-100"
                            />
                          </div>
                          <div>
                            <label className="block text-slate-400 mb-1">OKX Passphrase</label>
                            <input
                              type="password"
                              placeholder="API 密码 (Passphrase)"
                              value={systemSettings?.okxPassphrase || ''}
                              onChange={(e) => onUpdateSystemSetting?.('okxPassphrase', e.target.value)}
                              className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700 text-slate-100"
                            />
                          </div>
                        </div>
                        <label className="inline-flex items-center gap-2 text-xs text-cyan-300 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={Boolean(systemSettings?.okxSimulated)}
                            onChange={(e) => onUpdateSystemSetting?.('okxSimulated', e.target.checked)}
                          />
                          <span>使用欧易模拟盘 (x-simulated-trading: 1，免真实资金与币安 IP 弹窗校验)</span>
                        </label>
                      </div>
                    )}
                  </div>
                </div>
              );
            })()}
          </section>

          {/* ================= 板块 2：单兵作战卡片（盯谁 · 开多大 · 亏多少交防爆） ================= */}
          <section className="space-y-3">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-bold text-cyan-300">
                  板块 2 · 单兵作战卡片（盯谁 · 开多大 · 亏多少交防爆）
                </h3>
                <span className="text-xs text-slate-400 font-mono tabular-nums">
                  共 {scouts.length} 路侦察兵 · 在线 {scouts.filter((s) => s.wsStatus === 'CONNECTED').length} 路
                </span>
              </div>
              <p className="text-xs text-slate-400 leading-relaxed">
                每一张卡片代表一个独立的跟单通道。按「先选信号源与去向 → 再定开仓大小与护栏 → 最后定出场与防爆接管」三步配置：
              </p>
            </div>

            {scouts.length === 0 ? (
              <div className="p-6 rounded-xl border border-dashed border-slate-700 text-center text-xs text-slate-400">
                暂无侦察兵账号。点击上方「+ 新增侦察兵」，绑定普通合约账号只读 API 或填写币安公域带单 ID 即可开始。
              </div>
            ) : (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                {scouts.map((scout) => {
                  const isRunning =
                    Boolean(scout.enabled) ||
                    scout.wsStatus === 'CONNECTED' ||
                    scout.wsStatus === 'CONNECTING';
                  const verifyState = verifyStateMap[scout.id];
                  const exchangeType = scout.exchange || 'BINANCE';

                  const isSelected = Boolean(selectedScoutId && scout.id === selectedScoutId);

                  return (
                    <div
                      key={`${scout.id}-${importRefreshKey}`}
                      onClick={() => onSelectScoutId?.(scout.id)}
                      className={`p-4 rounded-xl bg-slate-900/90 border space-y-3.5 transition-colors ${
                        isSelected
                          ? 'border-cyan-500/70 ring-1 ring-cyan-500/25'
                          : 'border-slate-800 hover:border-slate-700'
                      }`}
                    >
                      {/* 卡片顶栏：名称 + 连接/启停/删除操作 */}
                      <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-slate-800">
                        <div className="flex items-center gap-2 min-w-0 flex-1">
                          {isSelected && (
                            <span className="px-1.5 py-0.5 rounded bg-cyan-500/20 border border-cyan-500/40 text-cyan-300 text-[10px] font-bold shrink-0">
                              当前槽位
                            </span>
                          )}
                          {scout.remark && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-500/40 text-amber-300 text-[10px] font-bold shrink-0">
                              {scout.remark}
                            </span>
                          )}
                          <input
                            type="text"
                            value={scout.name}
                            onChange={(e) =>
                              copySignalStore.updateScoutPatch(scout.id, { name: e.target.value })
                            }
                            className="min-w-0 flex-1 bg-transparent font-bold text-sm text-cyan-300 focus:outline-none border-b border-transparent focus:border-cyan-500"
                          />
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                          <span className="text-[11px] px-2 py-0.5 rounded bg-slate-800 text-slate-300 whitespace-nowrap shrink-0">
                            {scout.wsStatus === 'CONNECTED'
                              ? '🟢 监听中'
                              : scout.wsStatus === 'CONNECTING'
                              ? '🟡 连接中'
                              : scout.wsStatus === 'ERROR'
                              ? '🔴 异常'
                              : '⚪ 未运行'}
                          </span>
                          <button
                            type="button"
                            disabled={Boolean(verifyState?.testing)}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleVerifyScoutConnection(scout);
                            }}
                            className="px-2.5 py-1 rounded text-xs font-semibold bg-cyan-600/25 hover:bg-cyan-600/40 text-cyan-200 border border-cyan-500/50 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer transition-colors whitespace-nowrap shrink-0"
                          >
                            {verifyState?.testing ? '检测中...' : '🔍 验证连接'}
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleToggleScoutEnabled(scout);
                            }}
                            className={`px-2.5 py-1 rounded text-xs font-semibold cursor-pointer transition-colors whitespace-nowrap shrink-0 ${
                              isRunning
                                ? 'bg-amber-600/30 text-amber-200 border border-amber-500/50 hover:bg-amber-600/40'
                                : 'bg-emerald-600/30 text-emerald-200 border border-emerald-500/50 hover:bg-emerald-600/40'
                            }`}
                          >
                            {isRunning ? '暂停' : '启动监听'}
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              if (externalRemoveScout) {
                                externalRemoveScout(scout.id);
                              } else {
                                copySignalEngine.stopScoutWatcher(scout.id, true);
                                copySignalStore.removeScout(scout.id);
                              }
                            }}
                            className="px-2 py-1 rounded bg-rose-950/60 text-rose-300 text-xs hover:bg-rose-900/60 cursor-pointer whitespace-nowrap shrink-0"
                          >
                            删除
                          </button>
                        </div>
                      </div>

                      {(() => {
                        const normalizeAlertMsg = (msg?: string) =>
                          (msg || '').replace(/^[❌⚠️✅]\s*/u, '').trim();
                        const cleanVerifyMsg = normalizeAlertMsg(verifyState?.text);
                        const cleanScoutErrorMsg = normalizeAlertMsg(scout.errorMsg);
                        const showVerifyBox = Boolean(verifyState?.text);
                        const showScoutErrorBox = Boolean(
                          cleanScoutErrorMsg &&
                            (!showVerifyBox ||
                              verifyState?.ok ||
                              cleanVerifyMsg !== cleanScoutErrorMsg)
                        );
                        const isVerifyWarn = Boolean(
                          verifyState?.text && !verifyState.ok && verifyState.text.trim().startsWith('⚠️')
                        );
                        const scoutErrText = scout.errorMsg?.trim() || '';
                        const formattedScoutErr =
                          scoutErrText.startsWith('⚠️') || scoutErrText.startsWith('❌')
                            ? scoutErrText
                            : `⚠️ ${scoutErrText}`;

                        return (
                          <>
                            {showVerifyBox && verifyState?.text && (
                              <div className="space-y-1.5">
                                <div
                                  className={`text-xs px-2.5 py-1.5 rounded border ${
                                    verifyState.ok
                                      ? 'bg-emerald-950/40 border-emerald-500/40 text-emerald-300'
                                      : isVerifyWarn
                                        ? 'bg-amber-950/45 border-amber-500/40 text-amber-200'
                                        : 'bg-rose-950/40 border-rose-500/40 text-rose-300'
                                  }`}
                                >
                                  {verifyState.text}
                                </div>
                                {!verifyState.ok && (
                                  <OkxWhitelistIpAlert variant="compact" errorText={verifyState.text} />
                                )}
                              </div>
                            )}

                            {showScoutErrorBox && (
                              <div className="space-y-1.5">
                                <div className="text-xs text-amber-200 bg-amber-950/45 border border-amber-500/40 px-2.5 py-1.5 rounded">
                                  {formattedScoutErr}
                                </div>
                                <OkxWhitelistIpAlert variant="compact" errorText={scoutErrText} />
                              </div>
                            )}
                          </>
                        );
                      })()}

                      {/* 第 1 组 · 信号源与去向（盯谁抓单 & 去哪开仓） */}
                      <div className="p-3 rounded-lg bg-slate-950/60 border border-slate-800/80 space-y-2.5 text-xs">
                        <div>
                          <div className="font-bold text-cyan-300">
                            第 1 组 · 信号源与去向（盯谁抓单 & 去哪开仓）
                          </div>
                          <p className="mt-1 text-[11px] text-slate-400 leading-relaxed">
                            “欧易统一账户 / 币安合约账户”需填只读 API（仅勾选读取权限，勿开交易/提现）；“币安公域带单直读”只需填带单 ID 或主页链接，免 API 密钥。
                          </p>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                          <div>
                            <label className="block text-slate-400 mb-1">信号源交易所通道</label>
                            <select
                              value={exchangeType}
                              disabled={Boolean(scout.enabled)}
                              title={
                                scout.enabled
                                  ? '该侦察兵正在运行中，请先停用后再切换信号源交易所通道'
                                  : undefined
                              }
                              onChange={(e) => {
                                const nextExchange = e.target.value as ScoutExchangeType;
                                copySignalStore.updateScoutPatch(scout.id, {
                                  exchange: nextExchange,
                                  accountBalance: undefined,
                                  detectedPositions: undefined,
                                  okxProbeTrace: undefined,
                                  leadInfo: undefined,
                                  errorMsg: undefined,
                                });
                                onScoutChannelChanged?.(scout, nextExchange);
                              }}
                              className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700 text-cyan-200 disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                              <option value="OKX">欧易统一账户 (OKX · 支持跟单直读)</option>
                              <option value="BINANCE">币安合约账户 (Binance · fapi合约)</option>
                              <option value="BINANCE_LEAD">币安公域带单员直读 (免API密钥 · 仅填带单ID)</option>
                            </select>
                          </div>
                          <div>
                            <label className="block text-slate-400 mb-1">跟随开仓目标平台</label>
                            <select
                              value={scout.targetExchange || 'ACTIVE'}
                              onChange={(e) =>
                                copySignalStore.updateScoutPatch(scout.id, {
                                  targetExchange: e.target.value as 'ACTIVE' | 'BINANCE' | 'OKX',
                                })
                              }
                              className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700 text-amber-200"
                            >
                              <option value="ACTIVE">跟随当前主平台 (ACTIVE)</option>
                              <option value="BINANCE">指定开在币安主账号 (BINANCE)</option>
                              <option value="OKX">指定开在欧易主账号 (OKX)</option>
                            </select>
                          </div>

                          {exchangeType === 'BINANCE_LEAD' ? (
                            <div className="sm:col-span-2">
                              <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
                                <label className="block text-slate-400">
                                  币安带单员 ID 或详情页链接 (portfolioId · 免API密钥)
                                </label>
                                {scout.leadInfo && (
                                  <span
                                    className={`text-[11px] font-medium ${
                                      scout.leadInfo.positionShow === false
                                        ? 'text-amber-300'
                                        : 'text-emerald-300'
                                    }`}
                                  >
                                    {scout.leadInfo.nickname || scout.leadInfo.portfolioId} ·{' '}
                                    {scout.leadInfo.positionShow === false ? '⚠️ 已关闭持仓展示' : '持仓公开可读'}
                                  </span>
                                )}
                              </div>
                              <input
                                type="text"
                                placeholder="直接粘贴带单员数字 ID（如 4123456789012345678）或币安带单详情页完整 URL"
                                value={scout.leadPortfolioId || ''}
                                onChange={(e) =>
                                  copySignalStore.updateScoutPatch(scout.id, {
                                    leadPortfolioId: e.target.value,
                                  })
                                }
                                className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-cyan-500/40 text-cyan-100"
                              />
                            </div>
                          ) : (
                            <>
                              {exchangeType === 'OKX' && (
                                <div className="sm:col-span-2">
                                  <label className="block text-slate-400 mb-1">欧易 API 密码 (Passphrase)</label>
                                  <input
                                    type="password"
                                    placeholder="创建V5 API时设置的Passphrase"
                                    value={scout.passphrase || ''}
                                    onChange={(e) =>
                                      copySignalStore.updateScoutPatch(scout.id, {
                                        passphrase: e.target.value,
                                      })
                                    }
                                    className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700"
                                  />
                                </div>
                              )}
                              <div>
                                <label className="block text-slate-400 mb-1">侦察兵只读 API Key</label>
                                <input
                                  type="text"
                                  placeholder="仅勾选允许读取权限"
                                  value={scout.apiKey}
                                  onChange={(e) =>
                                    copySignalStore.updateScoutPatch(scout.id, { apiKey: e.target.value })
                                  }
                                  className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700"
                                />
                              </div>
                              <div>
                                <label className="block text-slate-400 mb-1">侦察兵 Secret Key</label>
                                <input
                                  type="password"
                                  placeholder="••••••••••••"
                                  value={scout.apiSecret}
                                  onChange={(e) =>
                                    copySignalStore.updateScoutPatch(scout.id, {
                                      apiSecret: e.target.value,
                                    })
                                  }
                                  className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700"
                                />
                              </div>
                            </>
                          )}
                        </div>
                      </div>

                      {/* 第 2 组 · 资金与定仓方式（每次开多大仓位） */}
                      <div className="p-3 rounded-lg bg-slate-950/60 border border-slate-800/80 space-y-2.5 text-xs">
                        <div>
                          <div className="font-bold text-amber-300">
                            第 2 组 · 资金与定仓方式（每次开多大仓位）
                          </div>
                          <p className="mt-1 text-[11px] text-slate-400 leading-relaxed">
                            “固定名义价值”最稳妥，每次按固定 USDT 金额开单；“1:1 镜像”与“按比例缩放”会随带单员仓位大小变化，务必设好「单笔最大资金封顶」防重仓。
                          </p>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                          <div>
                            <label className="block text-slate-400 mb-1">开仓定仓模式</label>
                            <select
                              value={scout.sizingMode || 'FIXED_NOTIONAL'}
                              onChange={(e) =>
                                copySignalStore.updateScoutPatch(scout.id, {
                                  sizingMode: e.target.value as ScoutSizingMode,
                                })
                              }
                              className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700 text-cyan-200"
                            >
                              <option value="FIXED_NOTIONAL">固定名义价值 (USDT)</option>
                              <option value="MIRROR_1_TO_1">按跟单数量 1:1 镜像</option>
                              <option value="PROPORTIONAL">按跟单数量比例缩放</option>
                            </select>
                          </div>

                          {(scout.sizingMode || 'FIXED_NOTIONAL') === 'FIXED_NOTIONAL' ? (
                            <div>
                              <label className="block text-slate-400 mb-1">
                                单笔开仓名义价值 (USDT·免疫杠杆差)
                              </label>
                              <input
                                key={`notional-${scout.id}-${scout.notionalUsdt}-${importRefreshKey}`}
                                type="text"
                                defaultValue={scout.notionalUsdt}
                                onBlur={(e) => {
                                  const v = parseFloat(e.target.value);
                                  copySignalStore.updateScoutPatch(scout.id, {
                                    notionalUsdt: Number.isFinite(v) && v > 0 ? v : 100,
                                  });
                                }}
                                className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700 font-mono tabular-nums"
                              />
                            </div>
                          ) : (
                            <>
                              {scout.sizingMode === 'PROPORTIONAL' && (
                                <div>
                                  <label className="block text-slate-400 mb-1">
                                    缩放倍数 (如 0.5=跟一半, 2.0=两倍)
                                  </label>
                                  <input
                                    key={`ratio-${scout.id}-${scout.sizeRatio ?? 1}-${importRefreshKey}`}
                                    type="number"
                                    step="0.1"
                                    min="0.01"
                                    defaultValue={scout.sizeRatio ?? 1.0}
                                    onBlur={(e) => {
                                      const v = parseFloat(e.target.value);
                                      copySignalStore.updateScoutPatch(scout.id, {
                                        sizeRatio: Number.isFinite(v) && v > 0 ? v : 1.0,
                                      });
                                    }}
                                    className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700 font-mono tabular-nums"
                                  />
                                </div>
                              )}
                              <div>
                                <label className="block text-slate-400 mb-1">
                                  单笔最大资金封顶 (USDT)
                                </label>
                                <input
                                  key={`maxnotional-${scout.id}-${scout.maxNotionalUsdt ?? 500}-${importRefreshKey}`}
                                  type="text"
                                  defaultValue={scout.maxNotionalUsdt ?? 500}
                                  onBlur={(e) => {
                                    const v = parseFloat(e.target.value);
                                    copySignalStore.updateScoutPatch(scout.id, {
                                      maxNotionalUsdt: Number.isFinite(v) && v >= 10 ? v : 500,
                                    });
                                  }}
                                  className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700 font-mono tabular-nums"
                                />
                              </div>
                              <div>
                                <label className="block text-slate-400 mb-1">低额处理</label>
                                <select
                                  value={scout.minNotionalPolicy || 'SKIP'}
                                  onChange={(e) =>
                                    copySignalStore.updateScoutPatch(scout.id, {
                                      minNotionalPolicy: e.target.value as ScoutMinNotionalPolicy,
                                    })
                                  }
                                  className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700"
                                >
                                  <option value="SKIP">跳过不跟</option>
                                  <option value="PAD_TO_MIN">按最小额补齐</option>
                                </select>
                              </div>
                            </>
                          )}

                          <div>
                            <label className="block text-slate-400 mb-1">最大滑点熔断 (%)</label>
                            <input
                              key={`slip-${scout.id}-${scout.maxSlippagePct}-${importRefreshKey}`}
                              type="text"
                              defaultValue={scout.maxSlippagePct}
                              onBlur={(e) => {
                                const v = parseFloat(e.target.value);
                                copySignalStore.updateScoutPatch(scout.id, {
                                  maxSlippagePct: Number.isFinite(v) && v > 0 ? v : 1.5,
                                });
                              }}
                              className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700 font-mono tabular-nums"
                            />
                          </div>
                        </div>
                      </div>

                      {/* 第 3 组 · 出场与防爆接管（赚了怎么走，亏了怎么救） */}
                      <div className="p-3 rounded-lg bg-slate-950/60 border border-slate-800/80 space-y-2.5 text-xs">
                        <div>
                          <div className="font-bold text-emerald-300">
                            第 3 组 · 出场与防爆接管（赚了怎么走，亏了怎么救）
                          </div>
                          <p className="mt-1 text-[11px] text-slate-400 leading-relaxed">
                            “盈利跟单员 + 亏损交防爆仓”模式下，盈利时听带单员平仓；一旦原始币价亏损（不乘杠杆）达到设定的红线，就切断带单员平仓权，交给主防爆仓引擎接管。
                          </p>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                          <div>
                            <label className="block text-slate-400 mb-1">出场与防爆仓联动模式</label>
                            <select
                              value={scout.exitStrategy}
                              onChange={(e) =>
                                copySignalStore.updateScoutPatch(scout.id, {
                                  exitStrategy: e.target.value as ExitStrategyMode,
                                })
                              }
                              className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700"
                            >
                              <option value="ASYMMETRIC_RESCUE">盈利跟单员 + 亏损交防爆仓</option>
                              <option value="STRICT_FOLLOW">完全同步跟随带单员平仓</option>
                              <option value="RESCUE_ONLY">仅跟开仓，全程交防爆仓接管</option>
                            </select>
                          </div>
                          <div>
                            <label className="block text-slate-400 mb-1">
                              触发防爆仓接管浮亏线 (% · 不含杠杆)
                            </label>
                            <input
                              key={`rescue-${scout.id}-${scout.rescueTriggerLossPct}-${importRefreshKey}`}
                              type="text"
                              defaultValue={scout.rescueTriggerLossPct}
                              onBlur={(e) => {
                                const v = parseFloat(e.target.value);
                                copySignalStore.updateScoutPatch(scout.id, {
                                  rescueTriggerLossPct: Number.isFinite(v) && v < 0 ? v : -8.0,
                                });
                              }}
                              className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700 font-mono tabular-nums"
                            />
                          </div>
                        </div>

                        <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer pt-0.5">
                          <input
                            type="checkbox"
                            checked={scout.onlyFirstEntryPerSymbol}
                            onChange={(e) => {
                              const nextChecked = e.target.checked;
                              copySignalStore.updateScoutPatch(scout.id, {
                                onlyFirstEntryPerSymbol: nextChecked,
                              });
                              onFirstEntryToggled?.(scout.id, nextChecked);
                            }}
                          />
                          <span>同币种同方向仅跟首单（拦截该带单员的连续加仓，防重仓扛单）</span>
                        </label>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* ================= 板块 3：信号源实时透视区 ================= */}
          <section className="p-4 rounded-xl bg-slate-900/75 border border-slate-800 space-y-3">
            <div className="space-y-1">
              <h3 className="text-sm font-bold text-cyan-300">
                板块 3 · 信号源实时透视区
              </h3>
              <p className="text-xs text-slate-400 leading-relaxed">
                实时显示信号源账号的资金水位与当前持仓。启动监听前已有的老仓位会标为「冷启动存量(免疫)」，系统默认不追老仓位、只跟后续新开单，避免半路接盘。
              </p>
            </div>

            {scouts.length === 0 ? (
              <div className="py-5 text-center text-xs text-slate-500">
                暂无侦察兵通道，添加并点击「🔍 验证连接」或「启动监听」后，将在此透视信号源资金与实时持仓。
              </div>
            ) : (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-3.5">
                {scouts.map((scout) => {
                  const hasBalance = Boolean(scout.accountBalance);
                  const hasTrace = Array.isArray(scout.okxProbeTrace) && scout.okxProbeTrace.length > 0;
                  const hasDetected = Array.isArray(scout.detectedPositions);
                  const positions = scout.detectedPositions || [];

                  return (
                    <div
                      key={`insight-${scout.id}`}
                      className="p-3.5 rounded-lg bg-slate-950/75 border border-slate-800/90 space-y-2.5 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-800/80">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="font-bold text-cyan-300 truncate">
                            {formatScoutDisplayLabel(scout)}
                          </span>
                          <span className="text-[11px] text-slate-400 shrink-0">
                            ·{' '}
                            {(scout.exchange || 'BINANCE') === 'OKX'
                              ? '欧易 OKX'
                              : (scout.exchange || 'BINANCE') === 'BINANCE_LEAD'
                              ? '币安公域带单'
                              : '币安合约'}
                          </span>
                        </div>
                        <span className="text-[11px] text-slate-400 font-mono tabular-nums shrink-0">
                          {scout.lastHeartbeat
                            ? `更新于 ${new Date(scout.lastHeartbeat).toLocaleTimeString()}`
                            : '尚未拉取快照'}
                        </span>
                      </div>

                      {hasBalance && scout.accountBalance ? (
                        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-2.5 py-2 rounded bg-slate-900/90 border border-slate-800 text-[11px]">
                          <span className="text-slate-400 font-semibold">信号源资金水位</span>
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono tabular-nums">
                            <span className="text-slate-400">
                              总权益{' '}
                              <span className="text-slate-100 font-bold">
                                {(Number.isFinite(scout.accountBalance.totalBalance)
                                  ? scout.accountBalance.totalBalance
                                  : 0
                                ).toFixed(2)}{' '}
                                U
                              </span>
                            </span>
                            <span className="text-slate-400">
                              可用保证金{' '}
                              <span className="text-emerald-400 font-bold">
                                {(Number.isFinite(scout.accountBalance.availableMargin)
                                  ? scout.accountBalance.availableMargin
                                  : 0
                                ).toFixed(2)}{' '}
                                U
                              </span>
                            </span>
                            <span className="text-slate-400">
                              已用{' '}
                              <span className="text-amber-300 font-bold">
                                {(Number.isFinite(scout.accountBalance.usedMargin)
                                  ? scout.accountBalance.usedMargin
                                  : 0
                                ).toFixed(2)}{' '}
                                U
                              </span>
                            </span>
                          </div>
                        </div>
                      ) : (
                        <div className="text-[11px] text-slate-500 px-2.5 py-1.5 rounded bg-slate-900/50 border border-slate-800/60">
                          {(scout.exchange || 'BINANCE') === 'BINANCE_LEAD'
                            ? '公域带单员直读通道（公开接口不返回带单员账户余额，仅透视实时持仓）'
                            : '尚未获取到资金水位快照，请点击卡片上的「🔍 验证连接」或「启动监听」'}
                        </div>
                      )}

                      {hasTrace && scout.okxProbeTrace && (
                        <div className="px-2.5 py-1.5 rounded bg-slate-900/70 border border-slate-800/70 text-[10.5px] text-slate-400 font-mono leading-relaxed">
                          <span className="text-cyan-400 font-semibold">探测链路：</span>
                          {scout.okxProbeTrace.join(' · ')}
                        </div>
                      )}

                      {!hasDetected ? (
                        <div className="py-2 text-center text-[11px] text-slate-500">
                          等待首次连接探测信号源持仓...
                        </div>
                      ) : positions.length === 0 ? (
                        <div className="py-2 text-center text-[11px] text-slate-500">
                          当前信号源暂无活跃持仓（空仓待机中）
                        </div>
                      ) : (
                        <div className="space-y-1.5">
                          <div className="text-[11px] text-slate-400 font-semibold">
                            信号源实时持仓 ({positions.length} 个)
                          </div>
                          {positions.map((pos) => {
                            const hasMappedSlot = activeSlots.some(
                              (sl) =>
                                sl.scoutId === scout.id &&
                                sl.symbol === pos.symbol &&
                                sl.positionSide === pos.positionSide
                            );
                            const isBaselineIgnored = state.baselineIgnoredKeys.includes(
                              `${scout.id}_${pos.symbol}_${pos.positionSide}`
                            );
                            return (
                              <div
                                key={`${pos.symbol}_${pos.positionSide}`}
                                className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 rounded bg-slate-900/80 border border-slate-800/70 font-mono tabular-nums text-[11px]"
                              >
                                <div className="flex items-center gap-1.5">
                                  <span className="font-bold text-slate-100">{pos.symbol}</span>
                                  <span
                                    className={
                                      pos.positionSide === 'LONG'
                                        ? 'text-emerald-400 font-bold'
                                        : 'text-rose-400 font-bold'
                                    }
                                  >
                                    {pos.positionSide === 'LONG' ? '多' : '空'}
                                  </span>
                                  {pos.source && (
                                    <span className="text-[10px] text-cyan-300">
                                      · {pos.source}
                                    </span>
                                  )}
                                </div>
                                <div className="flex flex-wrap items-center gap-2.5">
                                  <span className="text-slate-300">数量 {pos.positionAmt}</span>
                                  <span className="text-slate-400">均价 {pos.entryPrice}</span>
                                  <span
                                    className={
                                      pos.unRealizedProfit >= 0
                                        ? 'text-emerald-400 font-semibold'
                                        : 'text-rose-400 font-semibold'
                                    }
                                  >
                                    {pos.unRealizedProfit >= 0
                                      ? `+${pos.unRealizedProfit.toFixed(2)}U`
                                      : `${pos.unRealizedProfit.toFixed(2)}U`}
                                  </span>
                                  {hasMappedSlot ? (
                                    <span className="px-1.5 py-0.5 rounded bg-emerald-950/70 border border-emerald-500/40 text-emerald-300 text-[10px]">
                                      已映射跟单
                                    </span>
                                  ) : isBaselineIgnored ? (
                                    <span className="px-1.5 py-0.5 rounded bg-amber-950/60 border border-amber-500/40 text-amber-300 text-[10px]">
                                      冷启动存量(免疫)
                                    </span>
                                  ) : null}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* ================= 板块 4：独立虚拟子账本监控 ================= */}
          <section className="p-4 rounded-xl bg-slate-900/75 border border-slate-800 space-y-3">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-bold text-cyan-300">
                  板块 4 · 独立虚拟子账本监控
                </h3>
                <span className="text-xs text-slate-400 font-mono tabular-nums">
                  活跃槽位 {activeSlots.length} 个
                </span>
              </div>
              <p className="text-xs text-slate-400 leading-relaxed">
                展示侦察兵真正帮你开出来的跟单仓位。不同侦察兵、不同币种各自独立记账、互不串台，可查看当前是「带单员控制中」还是「已交防爆仓接管」，也可单独点「独立平仓」。
              </p>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="border-b border-slate-800 text-slate-400">
                    <th className="py-2 px-2">归属侦察兵</th>
                    <th className="py-2 px-2">币种 / 方向</th>
                    <th className="py-2 px-2">开仓均价</th>
                    <th className="py-2 px-2">专属张数 / 价值</th>
                    <th className="py-2 px-2">实时浮盈亏 (不乘杠杆)</th>
                    <th className="py-2 px-2">当前控制权状态</th>
                    <th className="py-2 px-2 text-right">独立操作</th>
                  </tr>
                </thead>
                <tbody>
                  {activeSlots.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-5 text-center text-slate-500">
                        当前暂无活跃跟单虚拟持仓槽位（当侦察兵捕获到新开仓信号后，会自动在此建立独立槽位）
                      </td>
                    </tr>
                  ) : (
                    activeSlots.map((slot) => {
                      const currentPrice = getMarkPrice?.(slot.symbol) || slot.entryPrice;
                      // 统一按原始价格涨跌幅计算，不乘任何杠杆倍数
                      const rawPricePnlPct =
                        slot.entryPrice > 0
                          ? slot.positionSide === 'LONG'
                            ? ((currentPrice - slot.entryPrice) / slot.entryPrice) * 100
                            : ((slot.entryPrice - currentPrice) / slot.entryPrice) * 100
                          : 0;
                      const unrealizedPnlUsdt =
                        slot.entryPrice > 0
                          ? slot.positionSide === 'LONG'
                            ? (currentPrice - slot.entryPrice) * slot.exactQty
                            : (slot.entryPrice - currentPrice) * slot.exactQty
                          : 0;
                      const slotDisplay = resolveScoutDisplayById(
                        scouts,
                        slot.scoutId,
                        slot.scoutName,
                        slot.scoutRemark
                      );
                      return (
                        <tr key={slot.slotId} className="border-b border-slate-800/60 hover:bg-slate-800/30">
                          <td className="py-2 px-2 font-medium text-cyan-300">{slotDisplay.label}</td>
                          <td className="py-2 px-2">
                            <span className="font-bold">{slot.symbol}</span>{' '}
                            <span
                              className={
                                slot.positionSide === 'LONG' ? 'text-emerald-400' : 'text-rose-400'
                              }
                            >
                              {slot.positionSide === 'LONG' ? '多' : '空'}
                            </span>
                          </td>
                          <td className="py-2 px-2 font-mono tabular-nums">{slot.entryPrice}</td>
                          <td className="py-2 px-2 font-mono tabular-nums">
                            {slot.exactQty} ({(slot.exactQty * slot.entryPrice).toFixed(1)}U)
                          </td>
                          <td
                            className={`py-2 px-2 font-bold font-mono tabular-nums ${
                              rawPricePnlPct >= 0 ? 'text-emerald-400' : 'text-rose-400'
                            }`}
                          >
                            <span>
                              {rawPricePnlPct >= 0
                                ? `+${rawPricePnlPct.toFixed(2)}%`
                                : `${rawPricePnlPct.toFixed(2)}%`}
                            </span>
                            <span className="ml-1 text-[11px] font-normal opacity-85">
                              ({unrealizedPnlUsdt >= 0
                                ? `+${unrealizedPnlUsdt.toFixed(2)}U`
                                : `${unrealizedPnlUsdt.toFixed(2)}U`})
                            </span>
                          </td>
                          <td className="py-2 px-2">
                            {slot.controlOwner === 'SCOUT_CONTROL' ? (
                              <span className="text-emerald-300">🟢 带单员控制中</span>
                            ) : (
                              <span className="text-amber-300">
                                🛡️ 已交防爆仓接管(已屏蔽割肉)
                              </span>
                            )}
                          </td>
                          <td className="py-2 px-2 text-right">
                            <button
                              type="button"
                              onClick={() =>
                                copySignalEngine.closeSingleSlot(
                                  slot,
                                  'CLOSED_MANUAL',
                                  '用户在侦察兵面板手动独立平仓'
                                )
                              }
                              className="px-2.5 py-1 rounded bg-rose-600/30 hover:bg-rose-600/50 text-rose-200 border border-rose-500/40 cursor-pointer whitespace-nowrap shrink-0"
                            >
                              独立平仓
                            </button>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </section>

          {/* ================= 板块 5：实时信号审计与流水日志 ================= */}
          <section className="p-4 rounded-xl bg-slate-950 border border-slate-800 space-y-2.5">
            <div className="space-y-1">
              <h3 className="text-sm font-bold text-cyan-300">
                板块 5 · 实时信号审计与流水日志
              </h3>
              <p className="text-xs text-slate-400 leading-relaxed">
                跟单“行车记录仪”。如果某笔信号被滑点熔断、首单拦截、低额跳过或网络/IP/密码报错，这里都会按时间记录原因，方便快速排查。
              </p>
            </div>
            <div className="max-h-48 overflow-y-auto space-y-1 font-mono tabular-nums text-[11px] pt-1">
              {logs.length === 0 ? (
                <div className="text-slate-500">等待信号接入...</div>
              ) : (
                logs.map((log) => {
                  const resolvedLog = resolveScoutDisplayById(
                    scouts,
                    log.scoutId,
                    log.scoutName,
                    log.scoutRemark,
                    true
                  );
                  return (
                  <div key={log.id} className="flex items-start gap-2 text-slate-300">
                    <span className="text-slate-500 shrink-0">
                      [{new Date(log.timestamp).toLocaleTimeString()}]
                    </span>
                    <span className="text-cyan-400 shrink-0">[{resolvedLog.label}]</span>
                    <span className="font-bold shrink-0">[{log.symbol}]</span>
                    <span
                      className={
                        log.level === 'ERROR'
                          ? 'text-rose-400'
                          : log.level === 'WARN'
                          ? 'text-amber-300'
                          : log.level === 'SUCCESS'
                          ? 'text-emerald-400'
                          : 'text-slate-300'
                      }
                    >
                      {log.action}：{log.detail}
                    </span>
                  </div>
                  );
                })
              )}
            </div>
          </section>
        </div>
    </div>
  );
}
