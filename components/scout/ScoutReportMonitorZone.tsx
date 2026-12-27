import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  ListOrdered,
  Radio,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  TrendingUp,
  Trophy,
} from 'lucide-react';
import { copySignalEngine } from '../../src/copySignal/copySignalEngine';
import {
  CopySignalPersistedState,
  formatScoutDisplayLabel,
  normalizeFollowTargets,
  parseScoutTargetKey,
  resolveScoutDisplayById,
  ScoutAccountConfig,
} from '../../src/copySignal/copySignalTypes';
import { SystemSettings } from '../../types';
import {
  StandardizedLeadTrader,
  TraderLivePositionsDrawer,
} from '../LeadTraderSearchModal';
import {
  getBoundLeadTraderDisplay,
  HiddenApiChannelStatusCard,
  LiveBridgeStateData,
  MonitorSnapshotData,
  MonitorTaskStatusData,
  resolveHiddenApiChannelDisplay,
  ScoutProExtraConfig,
  ScoutSandboxReportView,
  SimEngineReportData,
} from '../ScoutConfigPanel';
import { LeadTraderModeConfig } from './scoutInfraStorage';
import { ScoutTermTooltip, TermWithTooltip } from './ScoutTermTooltip';
import { DualExchangeWsDiagnosticsBar } from './DualExchangeWsDiagnosticsBar';
import { OkxWhitelistIpAlert } from './OkxWhitelistIpAlert';
import {
  buildLeadTraderProfileUrl,
  LeadTraderProfileLink,
  resolveScoutBoundTraderProfileUrl,
} from './LeadTraderProfileLink';
import { ScoutOwnRecordsSection } from './ScoutOwnRecordsSection';

export type MonitorSubTab =
  | 'LEADERBOARD'
  | 'POSITIONS_TRADES'
  | 'PIPELINE'
  | 'MY_LEAD_TRADER';

export interface ScoutReportMonitorZoneProps {
  storeState: CopySignalPersistedState;
  proExtrasMap: Record<string, ScoutProExtraConfig>;
  activeScout: ScoutAccountConfig;
  activeExtra: ScoutProExtraConfig;
  activeRunMode: 'SIMULATION' | 'LIVE';
  simEngineReport: SimEngineReportData | null;
  monitorSnapshot: MonitorSnapshotData | null;
  liveBridgeState: LiveBridgeStateData | null;
  sandboxReport: ScoutSandboxReportView;
  activeMonitorTask: MonitorTaskStatusData | null;
  activeRejectedReason: string | null;
  maxSimScouts: number;
  maxLiveScouts: number;
  antiLiqUnlocked: boolean;
  isGraduating: boolean;
  isResettingLedger: boolean;
  subTab: MonitorSubTab;
  onChangeSubTab: (tab: MonitorSubTab) => void;
  leadTraderMode: LeadTraderModeConfig;
  systemSettings?: SystemSettings;
  getMarkPrice?: (symbol: string) => number | undefined;
  monitorSyncError?: string | null;
  onRetrySync?: () => void;
  onSelectScoutId: (scoutId: string) => void;
  onRunModeSwitch: (mode: 'SIMULATION' | 'LIVE') => void;
  onResetSandboxLedger: () => void;
  onGoToInfraZone: () => void;
}

export const ScoutReportMonitorZone: React.FC<ScoutReportMonitorZoneProps> = ({
  storeState,
  proExtrasMap,
  activeScout,
  activeExtra,
  activeRunMode,
  simEngineReport,
  monitorSnapshot,
  liveBridgeState,
  sandboxReport,
  activeMonitorTask,
  activeRejectedReason,
  maxSimScouts,
  maxLiveScouts,
  antiLiqUnlocked,
  isGraduating,
  isResettingLedger,
  subTab,
  onChangeSubTab,
  leadTraderMode,
  systemSettings,
  getMarkPrice,
  monitorSyncError,
  onRetrySync,
  onSelectScoutId,
  onRunModeSwitch,
  onResetSandboxLedger,
  onGoToInfraZone,
}) => {
  const { leadTraderName: resolvedBoundLeadName } = getBoundLeadTraderDisplay(
    activeScout,
    activeExtra
  );

  // 如果关闭了带单员视角但当前停留在 MY_LEAD_TRADER，回落到 LEADERBOARD
  const effectiveSubTab: MonitorSubTab =
    subTab === 'MY_LEAD_TRADER' && !leadTraderMode.enabled ? 'LEADERBOARD' : subTab;

  // 我的带单与跟单者状态
  const [myLeadLoading, setMyLeadLoading] = useState(false);
  const [myLeadError, setMyLeadError] = useState<string | null>(null);
  const [myLeadProfile, setMyLeadProfile] = useState<StandardizedLeadTrader | null>(null);
  const [mainAcctSyncInfo, setMainAcctSyncInfo] = useState<{
    checkedAt?: number;
    ok?: boolean;
    availableUsdt?: number | null;
    note?: string;
    okxSeenIp?: string | null;
    expectedEgressIp?: string | null;
  }>({});

  const fetchMyLeadTraderOverview = useCallback(async () => {
    const cleanId = leadTraderMode.leadTraderId.trim();
    if (!leadTraderMode.enabled || !cleanId) return;

    setMyLeadLoading(true);
    setMyLeadError(null);
    try {
      const qs = new URLSearchParams({
        exchange: leadTraderMode.exchange,
        keyword: cleanId,
        period: '30D',
        sortBy: 'scoutScore',
        positionVisibility: 'all',
        onlyPublicPosition: 'false',
        onlyNotFull: 'false',
        smartAiFilter: 'false',
      });
      const resp = await fetch(`/api/scout/traders/search?${qs.toString()}`);
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data) {
        throw new Error(data?.error || `查询带单主页失败 (HTTP ${resp.status})`);
      }
      const list: StandardizedLeadTrader[] = Array.isArray(data.traders) ? data.traders : [];
      const exact =
        list.find((t) => t.traderId === cleanId) ||
        list.find((t) => t.traderId.includes(cleanId)) ||
        list[0] ||
        null;
      setMyLeadProfile(exact);
      if (!exact) {
        setMyLeadError(`未查询到带单 ID "${cleanId}" 的公开档案，请核对交易所与 ID 是否正确`);
      }

      // 同步检测 ① 区执行主账户连接与可用余额，验证实盘同步状态
      if (leadTraderMode.exchange === 'BINANCE') {
        const apiKey = (systemSettings?.binanceApiKey || '').trim();
        const apiSecret = (systemSettings?.binanceApiSecret || '').trim();
        if (apiKey && apiSecret) {
          const balResp = await fetch('/api/binance/validate-and-balance', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ apiKey, apiSecret }),
          });
          const balJson = await balResp.json().catch(() => null);
          if (balResp.ok && balJson?.success) {
            const avail = Number(
              balJson.availableBalance ?? balJson.totalWalletBalance ?? balJson.balance ?? 0
            );
            setMainAcctSyncInfo({
              checkedAt: Date.now(),
              ok: true,
              availableUsdt: Number.isFinite(avail) ? avail : null,
              note: '币安执行主账户 API 在线，与带单项目持仓正常同步',
            });
          } else {
            setMainAcctSyncInfo({
              checkedAt: Date.now(),
              ok: false,
              note: balJson?.error || '币安主账户连通异常',
            });
          }
        } else {
          setMainAcctSyncInfo({
            checkedAt: Date.now(),
            ok: undefined,
            note: '未填写币安主账户 API（仅展示公域带单数据）',
          });
        }
      } else {
        const apiKey = (systemSettings?.okxApiKey || '').trim();
        const apiSecret = (systemSettings?.okxApiSecret || '').trim();
        const passphrase = (systemSettings?.okxPassphrase || '').trim();
        if (apiKey && apiSecret && passphrase) {
          const balResp = await fetch('/api/okx/account', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              apiKey,
              apiSecret,
              passphrase,
              isSimulated: Boolean(systemSettings?.okxSimulated),
            }),
          });
          const balJson = await balResp.json().catch(() => null);
          if (balResp.ok && balJson?.success) {
            const avail = Number(balJson.availableBalance ?? balJson.walletBalance ?? 0);
            setMainAcctSyncInfo({
              checkedAt: Date.now(),
              ok: true,
              availableUsdt: Number.isFinite(avail) ? avail : null,
              note: '欧易执行主账户 API 在线，与带单项目持仓正常同步',
            });
          } else {
            setMainAcctSyncInfo({
              checkedAt: Date.now(),
              ok: false,
              note: balJson?.error || '欧易主账户连通异常',
              okxSeenIp: balJson?.okxSeenIp || null,
              expectedEgressIp: balJson?.expectedEgressIp || null,
            });
          }
        } else {
          setMainAcctSyncInfo({
            checkedAt: Date.now(),
            ok: undefined,
            note: '未填写欧易主账户 API（仅展示公域带单数据）',
          });
        }
      }
    } catch (err: any) {
      setMyLeadError(err?.message || '拉取带单员视角数据失败');
    } finally {
      setMyLeadLoading(false);
    }
  }, [
    leadTraderMode.enabled,
    leadTraderMode.exchange,
    leadTraderMode.leadTraderId,
    systemSettings?.binanceApiKey,
    systemSettings?.binanceApiSecret,
    systemSettings?.okxApiKey,
    systemSettings?.okxApiSecret,
    systemSettings?.okxPassphrase,
    systemSettings?.okxSimulated,
  ]);

  useEffect(() => {
    if (effectiveSubTab === 'MY_LEAD_TRADER' && leadTraderMode.enabled) {
      void fetchMyLeadTraderOverview();
    }
  }, [effectiveSubTab, leadTraderMode.enabled, fetchMyLeadTraderOverview]);

  const activeVirtualSlots = storeState.slots.filter((s) => s.status === 'ACTIVE');
  const activeLiveSlots = liveBridgeState?.activeSlots || [];
  const activeMonitorTasks = React.useMemo(() => {
    const tasks = monitorSnapshot?.tasks || [];
    return tasks.filter(
      (t) =>
        t.scoutId === activeScout.id ||
        t.parentScoutId === activeScout.id ||
        parseScoutTargetKey(t.scoutId).parentScoutId === activeScout.id
    );
  }, [monitorSnapshot, activeScout.id]);
  const primaryMonitorTask = activeMonitorTasks[0] || activeMonitorTask;
  const sourceDetectedPositions = React.useMemo(() => {
    if (!activeScout.enabled) return [];
    if (activeMonitorTasks.length > 0) {
      const merged: Array<
        NonNullable<MonitorTaskStatusData['detectedPositions']>[number] & {
          traderLabel?: string;
        }
      > = [];
      for (const task of activeMonitorTasks) {
        if (task.status === 'PAUSED') continue;
        const traderLabel = task.boundTraderNickname || task.leadPortfolioId || '';
        for (const p of task.detectedPositions || []) {
          merged.push({ ...p, traderLabel });
        }
      }
      return merged;
    }
    return activeMonitorTask
      ? activeMonitorTask.status === 'PAUSED'
        ? []
        : activeMonitorTask.detectedPositions || []
      : activeScout.detectedPositions || [];
  }, [activeScout.enabled, activeMonitorTasks, activeMonitorTask, activeScout.detectedPositions]);

  const simOpenPositionsList = React.useMemo(() => {
    const reports = Object.values(simEngineReport?.reportsByScout || {});
    const rows: Array<{
      scoutId: string;
      scoutName: string;
      track: 'PROTECTED' | 'BASELINE';
      pos: NonNullable<NonNullable<typeof activeExtra> extends never ? never : any>;
    }> = [];
    for (const rep of reports) {
      const protectedList = rep?.openPositions?.protected || [];
      const baselineList = rep?.openPositions?.baseline || [];
      for (const p of protectedList) {
        rows.push({ scoutId: rep.scoutId, scoutName: rep.scoutName, track: 'PROTECTED', pos: p });
      }
      for (const p of baselineList) {
        // 对照组仅在该侦察兵护航组未同时持有同币种同方向或显式需要对照时也一并展示（标注“对照模拟”）
        rows.push({ scoutId: rep.scoutId, scoutName: rep.scoutName, track: 'BASELINE', pos: p });
      }
    }
    return rows.sort((a, b) => {
      if (a.scoutId === activeScout.id && b.scoutId !== activeScout.id) return -1;
      if (b.scoutId === activeScout.id && a.scoutId !== activeScout.id) return 1;
      return (b.pos?.openedAt || 0) - (a.pos?.openedAt || 0);
    });
  }, [simEngineReport, activeScout.id]);

  const traderAttributionRows = React.useMemo(() => {
    const map = new Map<
      string,
      {
        key: string;
        scoutId: string;
        traderId: string;
        traderNickname: string;
        exchange: string;
        openCount: number;
        unrealizedPnlUsdt: number;
        realizedPnlUsdt: number;
      }
    >();
    const ensureRow = (
      scoutId: string,
      traderId?: string,
      traderNickname?: string,
      exchange?: string
    ) => {
      const parentId = parseScoutTargetKey(scoutId).parentScoutId || scoutId;
      const cleanTrader = String(traderId || 'DEFAULT').trim() || 'DEFAULT';
      const key = `${parentId}::${cleanTrader}`;
      let entry = map.get(key);
      if (!entry) {
        entry = {
          key,
          scoutId: parentId,
          traderId: cleanTrader,
          traderNickname: String(traderNickname || '').trim() || cleanTrader,
          exchange: String(exchange || '').trim() || 'BINANCE',
          openCount: 0,
          unrealizedPnlUsdt: 0,
          realizedPnlUsdt: 0,
        };
        map.set(key, entry);
      } else if (traderNickname && entry.traderNickname === entry.traderId) {
        entry.traderNickname = traderNickname;
      }
      return entry;
    };

    for (const row of simOpenPositionsList) {
      if (row.track !== 'PROTECTED') continue;
      const entry = ensureRow(
        row.scoutId,
        row.pos.traderId,
        row.pos.traderNickname,
        row.pos.exchange
      );
      entry.openCount += 1;
      entry.unrealizedPnlUsdt += Number(row.pos.unrealizedPnlUsdt || 0);
    }
    for (const slot of activeLiveSlots) {
      const entry = ensureRow(
        slot.parentScoutId || slot.scoutId,
        slot.traderId,
        slot.traderNickname || slot.boundTraderNickname,
        slot.exchange
      );
      entry.openCount += 1;
      const estUsd = (Number(slot.notionalUsdt || 0) * Number(slot.unrealizedPnlPct || 0)) / 100;
      entry.unrealizedPnlUsdt += Number.isFinite(estUsd) ? estUsd : 0;
    }
    for (const slot of activeVirtualSlots) {
      const entry = ensureRow(
        slot.scoutId,
        slot.traderId,
        slot.traderNickname,
        slot.exchange || slot.targetExchange
      );
      const curPrice = getMarkPrice?.(slot.symbol) || slot.entryPrice;
      const pnlUsd =
        slot.entryPrice > 0
          ? slot.positionSide === 'LONG'
            ? (curPrice - slot.entryPrice) * slot.exactQty
            : (slot.entryPrice - curPrice) * slot.exactQty
          : 0;
      entry.openCount += 1;
      entry.unrealizedPnlUsdt += pnlUsd;
    }
    for (const t of sandboxReport.trades) {
      if (t.track !== 'PROTECTED') continue;
      const entry = ensureRow(t.scoutId, t.traderId, t.traderNickname);
      entry.realizedPnlUsdt += Number(t.realizedPnlUsdt || 0);
    }
    return Array.from(map.values()).sort(
      (a, b) => Number(b.scoutId === activeScout.id) - Number(a.scoutId === activeScout.id)
    );
  }, [
    simOpenPositionsList,
    activeLiveSlots,
    activeVirtualSlots,
    sandboxReport.trades,
    getMarkPrice,
    activeScout.id,
  ]);

  const activeScoutFollowTargets = normalizeFollowTargets(
    {
      ...activeScout,
      followTargets:
        Array.isArray(activeScout.followTargets) && activeScout.followTargets.length > 0
          ? activeScout.followTargets
          : activeExtra.followTargets,
    },
    activeExtra.boundTrader
  );

  const estimatedProfitShareUsdt =
    myLeadProfile &&
    typeof myLeadProfile.copyTraderPnl === 'number' &&
    myLeadProfile.copyTraderPnl > 0
      ? Number((myLeadProfile.copyTraderPnl * 0.1).toFixed(2))
      : 0;

  return (
    <div className="flex-1 overflow-y-auto overflow-x-hidden p-4 sm:p-5 space-y-5 custom-scrollbar">
      {/* 顶部槽位快速切换条（查看不同侦察兵战报） */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="text-xs font-bold text-slate-400 mr-1">战报焦点槽位：</span>
          {storeState.scouts.map((scout) => {
            const isSelected = scout.id === activeScout.id;
            const ex = proExtrasMap[scout.id];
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
                className={`px-2.5 py-1 rounded-lg border text-xs font-bold flex items-center gap-1.5 cursor-pointer transition-all ${
                  isSelected
                    ? 'bg-indigo-600/25 border-indigo-400 text-white'
                    : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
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
                {leadTraderName && (
                  <span className="text-[10px] text-cyan-300/80 font-normal">
                    ({leadTraderName})
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {monitorSnapshot && (
          <div className="text-[11px] font-mono text-slate-400 flex items-center gap-3">
            <span>
              活跃：模拟 {monitorSnapshot.quotaUsage.activeSimCount}/
              {maxSimScouts >= 999 ? '∞' : maxSimScouts} · 实盘{' '}
              {monitorSnapshot.quotaUsage.activeLiveCount}/
              {maxLiveScouts >= 999 ? '∞' : maxLiveScouts}
            </span>
            <span>公域缓存 {monitorSnapshot.publicCacheSize} 路</span>
          </div>
        )}
      </div>

      {/* =================================================================== */}
      {/* 上半区：双轨 A/B 模拟战报对比 + 一键毕业转实盘                          */}
      {/* =================================================================== */}
      <section className="rounded-2xl bg-slate-950/85 border border-slate-800 p-5 space-y-4 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-3">
          <div className="flex items-center gap-2 flex-wrap">
            <TrendingUp size={17} className="text-emerald-400" />
            <h2 className="text-sm sm:text-base font-black text-white">
              双轨 A/B 战报对比（{formatScoutDisplayLabel(activeScout)}）
            </h2>
            <span className="px-2 py-0.5 rounded-md bg-slate-800 border border-slate-700 text-cyan-300 text-[11px] font-bold">
              带单员：{resolvedBoundLeadName || '未绑定'}
            </span>
            {sandboxReport.readyToGraduate && (
              <span className="px-2 py-0.5 rounded-md bg-emerald-500/20 border border-emerald-400/50 text-emerald-300 text-[10px] font-black animate-pulse">
                连续达标 · 建议转实盘
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <span className="text-[11px] font-mono text-slate-400">
              信号 {sandboxReport.totalSignals} · 救赎 {sandboxReport.rescuedCount} ·{' '}
              <TermWithTooltip
                label="损耗"
                term="Slippage/Fee"
                tip="包含模拟 Slippage 滑点、Taker 手续费与 8H 资金费率合计扣减成本"
              />{' '}
              {sandboxReport.totalFrictionUsdt}U
            </span>
            <button
              type="button"
              onClick={onResetSandboxLedger}
              disabled={isResettingLedger}
              className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-[11px] font-bold flex items-center gap-1 disabled:opacity-50 cursor-pointer"
            >
              <RotateCcw size={11} /> 重置账本
            </button>
          </div>
        </div>

        {/* 对照组 vs 实验组 卡片 */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
          <div className="p-4 rounded-xl bg-slate-900/75 border border-slate-800 space-y-2">
            <div className="flex items-center justify-between text-[11px] text-slate-400">
              <span className="font-bold text-slate-300">对照组 · 原版照搬（无防爆仓）</span>
              <span>胜率 {sandboxReport.originalWinRate}%</span>
            </div>
            <div className="flex items-baseline justify-between">
              <span
                className={`font-mono font-black text-base ${
                  sandboxReport.originalNetRoi >= 0 ? 'text-slate-200' : 'text-rose-400'
                }`}
              >
                净收益 {sandboxReport.originalNetRoi >= 0 ? '+' : ''}
                {sandboxReport.originalNetRoi}%
              </span>
              <span className="font-mono text-xs text-rose-400 flex items-center gap-1">
                <TermWithTooltip
                  label="Max Drawdown"
                  tip="统计周期内净值从高点回落的最大跌幅百分比"
                />
                <span>-{sandboxReport.originalDd}%</span>
              </span>
            </div>
          </div>

          <div className="p-4 rounded-xl bg-emerald-950/30 border border-emerald-500/40 space-y-2">
            <div className="flex items-center justify-between text-[11px] text-emerald-300">
              <span className="font-bold">
                {activeExtra.dualTrackCompareEnabled
                  ? '实验组 · 本系统防爆仓护航'
                  : '单轨模拟试运行'}
              </span>
              <span className="flex items-center gap-2">
                <span>胜率 {sandboxReport.protectedWinRate}%</span>
                <span className="inline-flex items-center gap-0.5">
                  · PF {sandboxReport.profitFactor}
                  <ScoutTermTooltip text="Profit Factor（盈亏比）：总盈利除以总亏损，大于 1.5 表示策略具备较好正期望" />
                </span>
              </span>
            </div>
            <div className="flex items-baseline justify-between">
              <span
                className={`font-mono font-black text-base ${
                  sandboxReport.protectedNetRoi >= 0 ? 'text-emerald-400' : 'text-rose-400'
                }`}
              >
                净收益 {sandboxReport.protectedNetRoi >= 0 ? '+' : ''}
                {sandboxReport.protectedNetRoi}%
              </span>
              <span className="font-mono text-xs text-emerald-300">
                Max Drawdown -{sandboxReport.protectedDd}%
              </span>
            </div>
          </div>
        </div>

        {/* 毕业评估条 + 转实盘按钮 */}
        <div
          className={`px-3.5 py-2.5 rounded-xl border text-[11px] flex flex-wrap items-center justify-between gap-2 ${
            sandboxReport.readyToGraduate
              ? 'bg-emerald-950/45 border-emerald-500/45 text-emerald-200'
              : 'bg-slate-900/70 border-slate-800 text-slate-400'
          }`}
        >
          <span>{sandboxReport.graduateReason}</span>
          <span className="font-mono font-bold text-cyan-300 shrink-0">
            护航组跑赢原版 {sandboxReport.outperformPct >= 0 ? '+' : ''}
            {sandboxReport.outperformPct}%
          </span>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="text-xs text-slate-400">
            护航组沙盒净盈亏：
            <span
              className={`font-mono font-black ml-1.5 text-sm ${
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
              onClick={() => void onRunModeSwitch('SIMULATION')}
              className="px-4 py-2 rounded-xl text-xs font-black text-amber-200 bg-amber-950/60 hover:bg-amber-900/70 border border-amber-500/45 flex items-center gap-1.5 cursor-pointer"
            >
              <RotateCcw size={13} /> 已转实盘 · 切回模拟沙盒
            </button>
          ) : (
            <button
              type="button"
              disabled={isGraduating}
              onClick={() => void onRunModeSwitch('LIVE')}
              className={`px-4 py-2 rounded-xl text-xs font-black text-white flex items-center gap-1.5 shadow-lg cursor-pointer disabled:opacity-60 ${
                sandboxReport.readyToGraduate
                  ? 'bg-gradient-to-r from-emerald-500 via-teal-500 to-cyan-500 ring-2 ring-emerald-400/50 animate-pulse'
                  : 'bg-gradient-to-r from-emerald-600 to-cyan-600 hover:from-emerald-500 hover:to-cyan-500'
              }`}
            >
              <ArrowUpRight size={14} />
              {isGraduating ? '毕业转实盘处理中...' : '一键毕业转实盘'}
            </button>
          )}
        </div>

        {/* 实盘安全桥接状态条 */}
        {(activeRunMode === 'LIVE' ||
          liveBridgeState?.expiryGuardActive ||
          activeLiveSlots.length > 0) && (
          <div
            className={`px-4 py-2.5 rounded-xl border text-xs flex flex-wrap items-center justify-between gap-2 ${
              liveBridgeState?.expiryGuardActive
                ? 'bg-rose-950/50 border-rose-500/45 text-rose-200'
                : 'bg-slate-900/90 border-cyan-500/35 text-slate-200'
            }`}
          >
            <div className="flex items-center gap-2">
              <ShieldCheck
                size={15}
                className={
                  liveBridgeState?.expiryGuardActive
                    ? 'text-rose-400'
                    : antiLiqUnlocked
                      ? 'text-emerald-400'
                      : 'text-amber-400'
                }
              />
              {liveBridgeState?.expiryGuardActive ? (
                <span>
                  <strong>【授权到期保底护航中】</strong> 已停开新仓，继续守护存量{' '}
                  {activeLiveSlots.length} 个实盘仓位直至安全平仓。
                </span>
              ) : (
                <span>
                  <strong>实盘安全桥接：</strong>
                  {antiLiqUnlocked && activeExtra.antiLiqTakeoverEnabled
                    ? '已开启非对称防爆仓保护，亏到红线将自动交由主防爆仓引擎救盘'
                    : '当前按基础独立止盈止损运行'}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2 font-mono text-[11px]">
              <span className="px-2 py-0.5 rounded bg-slate-950 border border-slate-700 text-cyan-300">
                实盘席位 {liveBridgeState?.usedLiveSlots ?? 0}/
                {maxLiveScouts >= 999 ? '∞' : maxLiveScouts}
              </span>
              <span className="px-2 py-0.5 rounded bg-slate-950 border border-slate-700 text-emerald-300">
                存量实盘 {activeLiveSlots.length}
              </span>
            </div>
          </div>
        )}

        {activeRejectedReason && (
          <div className="px-3.5 py-2 rounded-xl bg-amber-950/45 border border-amber-500/40 text-xs text-amber-200 flex items-center gap-2">
            <AlertTriangle size={14} className="text-amber-400 shrink-0" />
            <span>采集提示：{activeRejectedReason}</span>
          </div>
        )}
      </section>

      {/* =================================================================== */}
      {/* 下半区：4 个监控子标签页                                               */}
      {/* =================================================================== */}
      <section className="rounded-2xl bg-slate-950/85 border border-slate-800 overflow-hidden text-xs">
        <div className="px-4 py-3 bg-slate-900/90 border-b border-slate-800 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 flex-wrap">
            <button
              type="button"
              onClick={() => onChangeSubTab('LEADERBOARD')}
              className={`px-3.5 py-1.5 rounded-xl font-bold flex items-center gap-1.5 cursor-pointer transition-all ${
                effectiveSubTab === 'LEADERBOARD'
                  ? 'bg-indigo-600 text-white shadow'
                  : 'bg-slate-950 text-slate-400 hover:text-white border border-slate-800'
              }`}
            >
              <Trophy size={13} /> 多路赛马排行榜 ({simEngineReport?.leaderboard.length || 0})
            </button>

            <button
              type="button"
              onClick={() => onChangeSubTab('POSITIONS_TRADES')}
              className={`px-3.5 py-1.5 rounded-xl font-bold flex items-center gap-1.5 cursor-pointer transition-all ${
                effectiveSubTab === 'POSITIONS_TRADES'
                  ? 'bg-cyan-600 text-white shadow'
                  : 'bg-slate-950 text-slate-400 hover:text-white border border-slate-800'
              }`}
            >
              <ListOrdered size={13} /> 跟单号自身记录 · 持仓与成交明细 (
              {activeVirtualSlots.length + activeLiveSlots.length + simOpenPositionsList.length})
            </button>

            <button
              type="button"
              onClick={() => onChangeSubTab('PIPELINE')}
              className={`px-3.5 py-1.5 rounded-xl font-bold flex items-center gap-1.5 cursor-pointer transition-all ${
                effectiveSubTab === 'PIPELINE'
                  ? 'bg-emerald-600 text-white shadow'
                  : 'bg-slate-950 text-slate-400 hover:text-white border border-slate-800'
              }`}
            >
              <Radio size={13} /> 信号监听与过滤日志
            </button>

            {/* 仅当 ① 区开启带单员视角时才展示 */}
            {leadTraderMode.enabled && (
              <button
                type="button"
                onClick={() => onChangeSubTab('MY_LEAD_TRADER')}
                className={`px-3.5 py-1.5 rounded-xl font-bold flex items-center gap-1.5 cursor-pointer transition-all ${
                  effectiveSubTab === 'MY_LEAD_TRADER'
                    ? 'bg-amber-600 text-white shadow'
                    : 'bg-slate-950 text-amber-300 hover:text-white border border-amber-500/40'
                }`}
              >
                👥 我的带单与跟单者
              </button>
            )}
          </div>
        </div>

        <div className="p-4 space-y-4">
          {/* ---------------- 子页签 1：多路赛马排行榜 ---------------- */}
          {effectiveSubTab === 'LEADERBOARD' && (
            <div>
              {!simEngineReport || simEngineReport.leaderboard.length === 0 ? (
                <div className="py-8 text-center text-slate-500">
                  暂无多路赛马榜单数据；在 ③ 策略与执行区启动侦察兵后将自动按实时行情结算排行。
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="text-[11px] text-slate-500 border-b border-slate-800">
                        <th className="py-2 px-2">排名</th>
                        <th className="py-2 px-2">侦察兵 / 绑定带单员</th>
                        <th className="py-2 px-2">护航净收益</th>
                        <th className="py-2 px-2">对照组收益</th>
                        <th className="py-2 px-2">跑赢原版</th>
                        <th className="py-2 px-2">胜率 / Profit Factor</th>
                        <th className="py-2 px-2">Max Drawdown</th>
                        <th className="py-2 px-2">救赎/成交</th>
                        <th className="py-2 px-2 text-right">毕业状态</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/60 font-mono text-[11px]">
                      {simEngineReport.leaderboard.map((row) => {
                        const localScout = storeState.scouts.find((s) => s.id === row.scoutId);
                        const rowExtra =
                          row.scoutId === activeScout.id ? activeExtra : proExtrasMap[row.scoutId];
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
                            onClick={() => onSelectScoutId(row.scoutId)}
                            className={`cursor-pointer transition-colors ${
                              row.scoutId === activeScout.id
                                ? 'bg-indigo-950/40'
                                : 'hover:bg-slate-800/40'
                            }`}
                          >
                            <td className="py-2.5 px-2 font-black text-amber-400">#{row.rank}</td>
                            <td className="py-2.5 px-2 font-sans">
                              <div className="flex items-center gap-1.5 flex-wrap font-bold">
                                {resolvedDisplay.remark ? (
                                  <>
                                    <span className="text-amber-300">{resolvedDisplay.remark}</span>
                                    <span className="px-1.5 py-0.2 rounded bg-slate-800 text-[10px] text-slate-300">
                                      {resolvedDisplay.name}
                                    </span>
                                  </>
                                ) : (
                                  <span className="text-white">{resolvedDisplay.name}</span>
                                )}
                              </div>
                              <div className="text-[10px] text-slate-400 flex items-center gap-1 min-w-0">
                                <span className="shrink-0">{row.exchange} · 带单员：</span>
                                {displayTraderName ? (
                                  <LeadTraderProfileLink
                                    label={displayTraderName}
                                    url={
                                      localScout
                                        ? resolveScoutBoundTraderProfileUrl(localScout, rowExtra)
                                        : null
                                    }
                                    className="text-cyan-300/90 font-semibold max-w-[140px]"
                                    iconSize={9}
                                  />
                                ) : (
                                  <span>未绑定</span>
                                )}
                              </div>
                            </td>
                            <td
                              className={`py-2.5 px-2 font-bold ${
                                row.protectedNetRoiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'
                              }`}
                            >
                              {row.protectedNetRoiPct >= 0 ? '+' : ''}
                              {row.protectedNetRoiPct}% ({row.protectedNetPnlUsdt >= 0 ? '+' : ''}
                              {row.protectedNetPnlUsdt}U)
                            </td>
                            <td className="py-2.5 px-2 text-slate-300">
                              {row.baselineNetRoiPct >= 0 ? '+' : ''}
                              {row.baselineNetRoiPct}%
                            </td>
                            <td
                              className={`py-2.5 px-2 font-bold ${
                                row.outperformPct >= 0 ? 'text-cyan-300' : 'text-amber-300'
                              }`}
                            >
                              {row.outperformPct >= 0 ? '+' : ''}
                              {row.outperformPct}%
                            </td>
                            <td className="py-2.5 px-2 text-slate-300">
                              {row.protectedWinRate}% / {row.protectedProfitFactor}
                            </td>
                            <td className="py-2.5 px-2 text-rose-300">
                              -{row.protectedMaxDdPct}% (原-{row.baselineMaxDdPct}%)
                            </td>
                            <td className="py-2.5 px-2 text-slate-400">
                              {row.rescuedCount}次 / {row.totalTrades}笔
                            </td>
                            <td className="py-2.5 px-2 text-right font-sans">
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

          {/* ---------------- 子页签 2：模拟/实盘持仓与成交明细 ---------------- */}
          {effectiveSubTab === 'POSITIONS_TRADES' && (
            <div className="space-y-5">
              {monitorSyncError && (
                <div className="px-3.5 py-2.5 rounded-xl bg-rose-950/45 border border-rose-500/45 text-xs text-rose-200 flex flex-wrap items-center justify-between gap-2">
                  <span>❌ 后台监控同步异常：{monitorSyncError}</span>
                  {onRetrySync && (
                    <button
                      type="button"
                      onClick={onRetrySync}
                      className="px-2.5 py-1 rounded-lg bg-rose-600/30 hover:bg-rose-600/50 text-rose-100 font-bold cursor-pointer"
                    >
                      立即重试同步
                    </button>
                  )}
                </div>
              )}

              {primaryMonitorTask &&
                primaryMonitorTask.filterStats.historicalIgnored > 0 &&
                sandboxReport.trades.length === 0 &&
                simOpenPositionsList.filter((x) => x.scoutId === activeScout.id).length === 0 && (
                  <div className="px-3.5 py-2.5 rounded-xl bg-amber-950/40 border border-amber-500/40 text-[11.5px] text-amber-200 leading-relaxed">
                    ⏳ <strong>冷启动基线提示：</strong>
                    「{formatScoutDisplayLabel(activeScout)}」启动时检测到信号源已有{' '}
                    <strong className="font-mono text-amber-300">
                      {primaryMonitorTask.filterStats.historicalIgnored}
                    </strong>{' '}
                    个存量持仓，因当前策略为「忽略历史老仓 (IGNORE_OLD)」而未追高补开，仅会在带单员后续<strong>新开仓或加仓</strong>时触发跟单记录。若需对现有持仓立即跟单，可在 ② 筛选与编排「主控策略」切换为「市价补齐」后重新同步。
                  </div>
                )}

              {/* 0. 侦察兵跟单号自身交易数据记录（独立台账 · 不依赖带单员数据） */}
              <ScoutOwnRecordsSection
                activeScout={activeScout}
                activeExtra={activeExtra}
                primaryMonitorTask={primaryMonitorTask}
              />

              {/* 多带单员归属盈亏汇总条（展示每个带单员独立开平仓归属明细） */}
              {(traderAttributionRows.length > 0 || activeScoutFollowTargets.length > 1) && (
                <div className="p-3 rounded-xl bg-slate-900/75 border border-slate-800 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-black text-indigo-300 text-[11.5px]">
                      🧩 多带单子仓位归属汇总（按侦察兵 + 带单员独立隔离统计）
                    </span>
                    <span className="text-[10.5px] text-slate-400">
                      {activeScout.sameSymbolMultiTraderMode === 'FIRST_ONLY'
                        ? '同币种策略：仅开首位带单员'
                        : '同币种策略：每个带单员独立全开（各自独立开平仓）'}
                    </span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                    {traderAttributionRows.map((row) => {
                      const scoutLabel = resolveScoutDisplayById(storeState.scouts, row.scoutId).label;
                      const netUsd = row.unrealizedPnlUsdt + row.realizedPnlUsdt;
                      return (
                        <div
                          key={row.key}
                          className="px-2.5 py-2 rounded-lg bg-slate-950/85 border border-slate-800 flex items-center justify-between gap-2 text-[11px]"
                        >
                          <div className="min-w-0">
                            <div className="font-bold text-white truncate flex items-center gap-1 min-w-0">
                              <LeadTraderProfileLink
                                label={row.traderNickname}
                                url={buildLeadTraderProfileUrl({
                                  exchange: row.exchange,
                                  traderId: row.traderId,
                                })}
                                className="text-cyan-200 max-w-[150px]"
                                iconSize={10}
                              />
                              <span className="text-[10px] font-mono text-slate-500 shrink-0">
                                ({row.traderId.slice(0, 10)})
                              </span>
                            </div>
                            <div className="text-[10px] text-slate-400 truncate">
                              {scoutLabel} · {row.exchange} · 在途 {row.openCount} 笔
                            </div>
                          </div>
                          <div className="text-right font-mono shrink-0">
                            <div
                              className={`font-black ${
                                netUsd >= 0 ? 'text-emerald-400' : 'text-rose-400'
                              }`}
                            >
                              {netUsd >= 0 ? '+' : ''}
                              {netUsd.toFixed(2)}U
                            </div>
                            <div className="text-[9.5px] text-slate-500">
                              浮 {row.unrealizedPnlUsdt >= 0 ? '+' : ''}
                              {row.unrealizedPnlUsdt.toFixed(1)} · 已结{' '}
                              {row.realizedPnlUsdt >= 0 ? '+' : ''}
                              {row.realizedPnlUsdt.toFixed(1)}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* A. 独立虚拟跟单持仓槽位（含一键独立平仓） */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <h3 className="font-black text-cyan-300 flex items-center gap-1.5">
                    <Activity size={14} /> 活跃跟单持仓槽位（不乘杠杆原始价差）
                    <ScoutTermTooltip text="严格遵循独立隔离与原始价差计算铁律，支持单笔独立平仓而不影响其他槽位" />
                  </h3>
                  <span className="text-[11px] font-mono text-slate-400">
                    模拟持仓 {simOpenPositionsList.length} · 虚拟映射 {activeVirtualSlots.length} · 实盘桥接 {activeLiveSlots.length}
                  </span>
                </div>

                {activeVirtualSlots.length === 0 &&
                activeLiveSlots.length === 0 &&
                simOpenPositionsList.length === 0 ? (
                  <div className="p-4 rounded-xl bg-slate-900/60 border border-slate-800 text-center text-slate-500">
                    当前暂无活跃虚拟或实盘跟单持仓槽位
                  </div>
                ) : (
                  <div className="overflow-x-auto rounded-xl border border-slate-800">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="text-[11px] text-slate-500 bg-slate-900/80 border-b border-slate-800">
                          <th className="py-2 px-2.5">轨道 / 侦察兵</th>
                          <th className="py-2 px-2.5">归属带单员 / 隔离批次</th>
                          <th className="py-2 px-2.5">币种 / 方向</th>
                          <th className="py-2 px-2.5">开仓时间</th>
                          <th className="py-2 px-2.5">开仓均价</th>
                          <th className="py-2 px-2.5">数量 / 价值</th>
                          <th className="py-2 px-2.5">实时浮盈亏 (不乘杠杆)</th>
                          <th className="py-2 px-2.5">接管护航状态</th>
                          <th className="py-2 px-2.5 text-right">操作</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/60 font-mono text-[11px]">
                        {simOpenPositionsList.map(({ scoutId: sId, scoutName: sName, track, pos }) => {
                          const simDisplay = resolveScoutDisplayById(
                            storeState.scouts,
                            sId,
                            sName
                          );
                          const pnlPct = Number(pos.unrealizedPnlPct || 0);
                          const pnlUsdt = Number(pos.unrealizedPnlUsdt || 0);
                          return (
                            <tr
                              key={`sim-${sId}-${track}-${pos.posId || pos.symbol}`}
                              className={
                                sId === activeScout.id
                                  ? 'bg-cyan-950/20 hover:bg-cyan-950/30'
                                  : 'hover:bg-slate-800/35'
                              }
                            >
                              <td className="py-2 px-2.5 font-sans">
                                <span
                                  className={`px-1.5 py-0.5 rounded text-[10px] font-bold mr-1.5 ${
                                    track === 'PROTECTED'
                                      ? 'bg-emerald-500/20 text-emerald-300'
                                      : 'bg-slate-700 text-slate-200'
                                  }`}
                                >
                                  {track === 'PROTECTED' ? '护航模拟' : '对照模拟'}
                                </span>
                                {simDisplay.remark ? (
                                  <span className="inline-flex items-center gap-1.5 font-bold">
                                    <span className="text-amber-300">{simDisplay.remark}</span>
                                    <span className="text-[10px] text-slate-400">
                                      {simDisplay.name}
                                    </span>
                                  </span>
                                ) : (
                                  <span className="font-bold text-white">{simDisplay.name}</span>
                                )}
                              </td>
                              <td className="py-2 px-2.5 font-sans">
                                <div className="font-bold text-cyan-200 truncate max-w-[150px]">
                                  <LeadTraderProfileLink
                                    label={pos.traderNickname || pos.traderId || resolvedBoundLeadName || '--'}
                                    url={buildLeadTraderProfileUrl({
                                      exchange:
                                        pos.exchange ||
                                        proExtrasMap[sId]?.boundTrader?.exchange ||
                                        proExtrasMap[sId]?.uiExchange ||
                                        storeState.scouts.find((s) => s.id === sId)?.lockedExchange ||
                                        storeState.scouts.find((s) => s.id === sId)?.exchange,
                                      traderId: pos.traderId,
                                    })}
                                    className="max-w-[146px]"
                                    iconSize={9}
                                  />
                                </div>
                                <div className="text-[10px] font-mono text-slate-500 truncate max-w-[165px]" title={pos.isolationKey || pos.lotId}>
                                  {pos.lotId || pos.posId}
                                </div>
                              </td>
                              <td className="py-2 px-2.5 font-bold text-white">
                                {pos.symbol}{' '}
                                <span
                                  className={
                                    pos.positionSide === 'LONG' ? 'text-emerald-400' : 'text-rose-400'
                                  }
                                >
                                  {pos.positionSide}
                                </span>
                              </td>
                              <td className="py-2 px-2.5 text-slate-400 whitespace-nowrap">
                                {pos.openedAt ? new Date(pos.openedAt).toLocaleTimeString() : '--'}
                              </td>
                              <td className="py-2 px-2.5 text-slate-300">
                                {pos.avgEntryPrice} / {pos.currentMarkPrice}
                              </td>
                              <td className="py-2 px-2.5 text-slate-300">
                                {Number(pos.qty || 0).toFixed(4)} ({Number(pos.notionalUsdt || 0).toFixed(1)}U)
                              </td>
                              <td
                                className={`py-2 px-2.5 font-bold ${
                                  pnlPct >= 0 ? 'text-emerald-400' : 'text-rose-400'
                                }`}
                              >
                                {pnlPct >= 0 ? '+' : ''}
                                {pnlPct.toFixed(2)}% ({pnlUsdt >= 0 ? '+' : ''}
                                {pnlUsdt.toFixed(2)}U)
                              </td>
                              <td className="py-2 px-2.5 font-sans">
                                <span className="px-1.5 py-0.5 rounded bg-cyan-500/15 text-cyan-300 text-[10px] font-bold">
                                  {pos.rescueTakeover ? '🛡️ 防爆护盘中' : '🟢 信号跟随中'}
                                </span>
                              </td>
                              <td className="py-2 px-2.5 text-right font-sans text-slate-400">
                                沙盒托管
                              </td>
                            </tr>
                          );
                        })}

                        {activeLiveSlots.map((slot) => {
                          const slotDisplay = resolveScoutDisplayById(
                            storeState.scouts,
                            slot.parentScoutId || slot.scoutId,
                            slot.scoutName
                          );
                          return (
                          <tr key={`live-${slot.slotId}`} className="bg-rose-950/15 hover:bg-rose-950/25">
                            <td className="py-2 px-2.5 font-sans">
                              <span className="px-1.5 py-0.5 rounded bg-rose-500/20 text-rose-300 text-[10px] font-bold mr-1.5">
                                实盘
                              </span>
                              {slotDisplay.remark ? (
                                <span className="inline-flex items-center gap-1.5 font-bold">
                                  <span className="text-amber-300">{slotDisplay.remark}</span>
                                  <span className="text-[10px] text-slate-400">
                                    {slotDisplay.name}
                                  </span>
                                </span>
                              ) : (
                                <span className="font-bold text-white">{slotDisplay.name}</span>
                              )}
                            </td>
                            <td className="py-2 px-2.5 font-sans">
                              <div className="font-bold text-cyan-200 truncate max-w-[150px]">
                                <LeadTraderProfileLink
                                  label={slot.traderNickname || slot.boundTraderNickname || slot.traderId || '--'}
                                  url={buildLeadTraderProfileUrl({
                                    exchange: slot.exchange,
                                    traderId: slot.traderId,
                                  })}
                                  className="max-w-[146px]"
                                  iconSize={9}
                                />
                              </div>
                              <div className="text-[10px] font-mono text-slate-500 truncate max-w-[165px]" title={slot.isolationKey || slot.tagId}>
                                {slot.lotId || slot.tagId || slot.slotId}
                              </div>
                            </td>
                            <td className="py-2 px-2.5 font-bold text-white">
                              {slot.symbol}{' '}
                              <span className={slot.positionSide === 'LONG' ? 'text-emerald-400' : 'text-rose-400'}>
                                {slot.positionSide}
                              </span>
                            </td>
                            <td className="py-2 px-2.5 text-slate-400 whitespace-nowrap">
                              {slot.openedAt ? new Date(slot.openedAt).toLocaleTimeString() : '--'}
                            </td>
                            <td className="py-2 px-2.5 text-slate-300">
                              {slot.entryPrice} / {slot.currentMarkPrice}
                            </td>
                            <td className="py-2 px-2.5 text-slate-300">
                              {slot.qty} ({slot.notionalUsdt}U)
                            </td>
                            <td
                              className={`py-2 px-2.5 font-bold ${
                                slot.unrealizedPnlPct >= 0 ? 'text-emerald-400' : 'text-rose-400'
                              }`}
                            >
                              {slot.unrealizedPnlPct >= 0 ? '+' : ''}
                              {slot.unrealizedPnlPct.toFixed(2)}%
                            </td>
                            <td className="py-2 px-2.5 font-sans">
                              <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 text-[10px] font-bold">
                                {slot.antiLiqProtected ? '🛡️ 已挂防爆仓' : '🎯 独立止盈止损'}
                              </span>
                            </td>
                            <td className="py-2 px-2.5 text-right font-sans text-slate-400">
                              实盘引擎托管
                            </td>
                          </tr>
                          );
                        })}

                        {activeVirtualSlots.map((slot) => {
                          const slotDisplay = resolveScoutDisplayById(
                            storeState.scouts,
                            slot.scoutId,
                            slot.scoutName,
                            slot.scoutRemark
                          );
                          const currentPrice = getMarkPrice?.(slot.symbol) || slot.entryPrice;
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
                          return (
                            <tr key={slot.slotId} className="hover:bg-slate-800/35">
                              <td className="py-2 px-2.5 font-sans">
                                <span className="px-1.5 py-0.5 rounded bg-cyan-500/15 text-cyan-300 text-[10px] font-bold mr-1.5">
                                  映射
                                </span>
                                {slotDisplay.remark ? (
                                  <span className="inline-flex items-center gap-1.5 font-bold">
                                    <span className="text-amber-300">{slotDisplay.remark}</span>
                                    <span className="text-[10px] text-slate-400">
                                      {slotDisplay.name}
                                    </span>
                                  </span>
                                ) : (
                                  <span className="font-bold text-white">{slotDisplay.name}</span>
                                )}
                              </td>
                              <td className="py-2 px-2.5 font-sans">
                                <div className="font-bold text-cyan-200 truncate max-w-[150px]">
                                  <LeadTraderProfileLink
                                    label={slot.traderNickname || slot.traderId || '--'}
                                    url={buildLeadTraderProfileUrl({
                                      exchange:
                                        slot.exchange ||
                                        proExtrasMap[slot.scoutId]?.boundTrader?.exchange ||
                                        proExtrasMap[slot.scoutId]?.uiExchange,
                                      traderId: slot.traderId,
                                    })}
                                    className="max-w-[146px]"
                                    iconSize={9}
                                  />
                                </div>
                                <div className="text-[10px] font-mono text-slate-500 truncate max-w-[165px]" title={slot.isolationKey || slot.lotId}>
                                  {slot.lotId || slot.slotId}
                                </div>
                              </td>
                              <td className="py-2 px-2.5 font-bold text-white">
                                {slot.symbol}{' '}
                                <span className={slot.positionSide === 'LONG' ? 'text-emerald-400' : 'text-rose-400'}>
                                  {slot.positionSide}
                                </span>
                              </td>
                              <td className="py-2 px-2.5 text-slate-400 whitespace-nowrap">
                                {slot.openedAt ? new Date(slot.openedAt).toLocaleTimeString() : '--'}
                              </td>
                              <td className="py-2 px-2.5 text-slate-300">{slot.entryPrice}</td>
                              <td className="py-2 px-2.5 text-slate-300">
                                {slot.exactQty} ({(slot.exactQty * slot.entryPrice).toFixed(1)}U)
                              </td>
                              <td
                                className={`py-2 px-2.5 font-bold ${
                                  rawPricePnlPct >= 0 ? 'text-emerald-400' : 'text-rose-400'
                                }`}
                              >
                                {rawPricePnlPct >= 0 ? '+' : ''}
                                {rawPricePnlPct.toFixed(2)}% ({unrealizedPnlUsdt >= 0 ? '+' : ''}
                                {unrealizedPnlUsdt.toFixed(2)}U)
                              </td>
                              <td className="py-2 px-2.5 font-sans">
                                {slot.controlOwner === 'SCOUT_CONTROL' ? (
                                  <span className="text-emerald-300">🟢 带单员控制中</span>
                                ) : (
                                  <span className="text-amber-300">🛡️ 防爆仓已接管</span>
                                )}
                              </td>
                              <td className="py-2 px-2.5 text-right font-sans">
                                <button
                                  type="button"
                                  onClick={() =>
                                    copySignalEngine.closeSingleSlot(
                                      slot,
                                      'CLOSED_MANUAL',
                                      '用户在 ④ 战报与监控区手动独立平仓'
                                    )
                                  }
                                  className="px-2.5 py-1 rounded bg-rose-600/30 hover:bg-rose-600/50 text-rose-200 border border-rose-500/40 cursor-pointer"
                                >
                                  独立平仓
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {/* B. 信号源当前探测持仓快照（含未命中原因显性诊断） */}
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-bold text-slate-300">
                    「{formatScoutDisplayLabel(activeScout)}」信号源实时持仓快照 ({sourceDetectedPositions.length})
                  </div>
                  {primaryMonitorTask?.lastSuccessAt && (
                    <span className="text-[10.5px] font-mono text-slate-400">
                      最近探测：{new Date(primaryMonitorTask.lastSuccessAt).toLocaleTimeString()}
                    </span>
                  )}
                </div>

                {sourceDetectedPositions.length > 0 ? (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                    {sourceDetectedPositions.map((pos, idx) => (
                      <div
                        key={`${pos.symbol}_${pos.positionSide}_${(pos as { traderLabel?: string }).traderLabel || idx}`}
                        className="px-3 py-2 rounded-lg bg-slate-900/80 border border-slate-800 flex items-center justify-between gap-2 font-mono text-[11px]"
                      >
                        <div className="flex items-center gap-1.5 flex-wrap">
                          {(pos as { traderLabel?: string }).traderLabel && (
                            <span className="px-1.5 py-0.2 rounded bg-indigo-500/20 text-indigo-200 text-[10px] font-sans font-bold">
                              {(pos as { traderLabel?: string }).traderLabel}
                            </span>
                          )}
                          <span className="font-bold text-white">{pos.symbol}</span>
                          <span
                            className={
                              pos.positionSide === 'LONG' ? 'text-emerald-400' : 'text-rose-400'
                            }
                          >
                            {pos.positionSide}
                          </span>
                          {pos.source && (
                            <span className="px-1.5 py-0.2 rounded bg-slate-800 text-[9.5px] font-sans text-cyan-300">
                              {pos.source}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-3">
                          <span className="text-slate-400">入场 {pos.entryPrice}</span>
                          <span
                            className={
                              pos.unRealizedProfit >= 0 ? 'text-emerald-400' : 'text-rose-400'
                            }
                          >
                            {pos.unRealizedProfit >= 0 ? '+' : ''}
                            {pos.unRealizedProfit.toFixed(2)}U
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : activeMonitorTask?.lastError || activeMonitorTask?.channelErrorDetail ? (
                  <div
                    className={`p-3 rounded-xl border text-[11.5px] leading-relaxed ${
                      activeMonitorTask?.lastError
                        ? 'bg-rose-950/35 border-rose-500/35 text-rose-200'
                        : 'bg-amber-950/35 border-amber-500/35 text-amber-200'
                    }`}
                  >
                    {activeMonitorTask?.lastError ? '❌ 拉取异常：' : '⚠️ 探测诊断：'}
                    {activeMonitorTask.lastError || activeMonitorTask.channelErrorDetail}
                  </div>
                ) : !activeScout.enabled ? (
                  <div className="p-3 rounded-xl bg-slate-900/60 border border-slate-800 text-center text-slate-400 text-[11.5px]">
                    「{formatScoutDisplayLabel(activeScout)}」尚未启动；请点击 ② 区「模拟跟单 / 实盘跟单」或右下角「启动」开始探测。
                  </div>
                ) : !activeMonitorTask ? (
                  <div className="p-3 rounded-xl bg-slate-900/60 border border-slate-800 text-center text-amber-300 text-[11.5px]">
                    后台采集任务尚未就绪（可能后端重启后未同步），请点击上方「立即重试同步」或重新启动该侦察兵。
                  </div>
                ) : (
                  <div className="p-3 rounded-xl bg-slate-900/60 border border-slate-800 text-center text-slate-400 text-[11.5px]">
                    信号源当前探测返回 0 个活跃持仓
                  </div>
                )}
              </div>

              {/* C. 模拟成交流水明细 */}
              <div className="space-y-2">
                <div className="font-bold text-slate-300">
                  「{formatScoutDisplayLabel(activeScout)}」模拟成交明细 ({sandboxReport.trades.length})
                </div>
                {sandboxReport.trades.length === 0 ? (
                  <div className="p-4 rounded-xl bg-slate-900/60 border border-slate-800 text-center text-slate-500">
                    暂无模拟成交记录；捕获到带单员新开平仓信号后将在此实时记录每笔成交与手续费/Slippage。
                  </div>
                ) : (
                  <div className="overflow-x-auto max-h-64 overflow-y-auto custom-scrollbar rounded-xl border border-slate-800">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="text-[11px] text-slate-500 bg-slate-900/80 border-b border-slate-800">
                          <th className="py-1.5 px-2">时间</th>
                          <th className="py-1.5 px-2">轨道</th>
                          <th className="py-1.5 px-2">归属带单员 / 批次</th>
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
                        {sandboxReport.trades.slice(0, 50).map((t) => (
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
                            <td className="py-1.5 px-2 font-sans">
                              <div className="font-bold text-cyan-200 truncate max-w-[130px]">
                                <LeadTraderProfileLink
                                  label={t.traderNickname || t.traderId || '--'}
                                  url={buildLeadTraderProfileUrl({
                                    exchange:
                                      activeExtra.boundTrader?.exchange ||
                                      activeExtra.uiExchange ||
                                      activeScout.lockedExchange ||
                                      activeScout.exchange,
                                    traderId: t.traderId,
                                  })}
                                  className="max-w-[126px]"
                                  iconSize={9}
                                />
                              </div>
                              {t.lotId && (
                                <div className="text-[9.5px] font-mono text-slate-500 truncate max-w-[140px]">
                                  {t.lotId}
                                </div>
                              )}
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
            </div>
          )}

          {/* ---------------- 子页签 3：信号监听与过滤日志 ---------------- */}
          {effectiveSubTab === 'PIPELINE' && (
            <div className="space-y-4">
              <DualExchangeWsDiagnosticsBar
                title="双所全覆盖 WebSocket 实时推流诊断面板（主账号 + 跟单号）"
                defaultExpanded={true}
                showEventsFeed={true}
                focusScoutId={activeScout.id}
                onRetryBackendSync={onRetrySync}
              />
              {!activeMonitorTask ? (
                <div className="py-4 text-center text-slate-500">
                  「{formatScoutDisplayLabel(activeScout)}」尚未启动后台监听；请前往 ③ 策略与执行区启动监听以实时采集过滤指标。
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
                  <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 text-[11px]">
                    <div className="p-2.5 rounded-xl bg-slate-900 border border-slate-800">
                      <div className="text-slate-500">通道状态</div>
                      <div className="font-bold text-emerald-300 mt-0.5">
                        {activeMonitorTask.connectionMode === 'HIDDEN_API'
                          ? resolveHiddenApiChannelDisplay(activeMonitorTask, activeScout.enabled)
                              .badgeText
                          : activeMonitorTask.status}
                      </div>
                    </div>
                    <div className="p-2.5 rounded-xl bg-slate-900 border border-slate-800">
                      <div className="text-slate-500">老仓忽略 (防追高)</div>
                      <div className="font-mono font-bold text-slate-200 mt-0.5">
                        {activeMonitorTask.filterStats.historicalIgnored} 个
                      </div>
                    </div>
                    <div className="p-2.5 rounded-xl bg-slate-900 border border-slate-800">
                      <div className="text-slate-500">防抖毛刺拦截</div>
                      <div className="font-mono font-bold text-amber-300 mt-0.5">
                        {activeMonitorTask.filterStats.debouncedCancelled} 次
                      </div>
                    </div>
                    <div className="p-2.5 rounded-xl bg-slate-900 border border-slate-800">
                      <div className="text-slate-500">Slippage 超限拦截</div>
                      <div className="font-mono font-bold text-rose-300 mt-0.5">
                        {activeMonitorTask.filterStats.slippageRejected} 次
                      </div>
                    </div>
                    <div className="p-2.5 rounded-xl bg-slate-900 border border-slate-800">
                      <div className="text-slate-500">有效放行信号</div>
                      <div className="font-mono font-bold text-cyan-300 mt-0.5">
                        {activeMonitorTask.filterStats.emittedSignals} 条
                      </div>
                    </div>
                  </div>

                  <div className="space-y-1 max-h-52 overflow-y-auto custom-scrollbar">
                    {!Array.isArray(activeMonitorTask?.recentFilterLogs) || activeMonitorTask.recentFilterLogs.length === 0 ? (
                      <div className="text-slate-500 text-center py-3">
                        {activeMonitorTask.exchange === 'BINANCE' &&
                        activeMonitorTask.connectionMode === 'HIDDEN_API' &&
                        activeMonitorTask.activeTrackedCount === 0 &&
                        (activeMonitorTask.binanceCopyWalletOnly ||
                          (activeMonitorTask.binanceCopyWalletUsdt ?? 0) > 0 ||
                          activeMonitorTask.binanceCopyWalletError)
                          ? activeMonitorTask.channelErrorDetail ||
                            `fapi 监听正常（普通合约 0 仓）；${
                              (activeMonitorTask.binanceCopyWalletUsdt ?? 0) > 0
                                ? `已检测到跟单子钱包 ${activeMonitorTask.binanceCopyWalletUsdt!.toFixed(2)} USDT，`
                                : ''
                            }币安只读 API 不返回跟随者跟单子钱包持仓明细`
                          : `监听正常（追踪持仓 ${activeMonitorTask.activeTrackedCount} 个），等待新信号异动...`}
                      </div>
                    ) : (
                      activeMonitorTask.recentFilterLogs.slice(0, 20).map((log) => (
                        <div
                          key={log.id}
                          className="px-3 py-1.5 rounded-lg bg-slate-900/80 border border-slate-800/80 flex items-center justify-between gap-2 text-[11px]"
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

              {/* 本地信号审计与映射流水日志 */}
              <div className="pt-2 border-t border-slate-800/80 space-y-2">
                <div className="font-bold text-slate-300">实时信号审计与执行流水</div>
                <div className="max-h-48 overflow-y-auto space-y-1 font-mono text-[11px] custom-scrollbar">
                  {!Array.isArray(storeState?.logs) || storeState.logs.length === 0 ? (
                    <div className="text-slate-500">暂无审计日志...</div>
                  ) : (
                    storeState.logs.slice(0, 50).map((log) => {
                      const resolvedLog = resolveScoutDisplayById(
                        storeState.scouts,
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
              </div>
            </div>
          )}

          {/* ---------------- 子页签 4：我的带单与跟单者（带单员视角专属） ---------------- */}
          {effectiveSubTab === 'MY_LEAD_TRADER' && leadTraderMode.enabled && (
            <div className="space-y-4">
              {!leadTraderMode.leadTraderId.trim() ? (
                <div className="p-6 rounded-xl bg-amber-950/20 border border-dashed border-amber-500/40 text-center space-y-3">
                  <div className="text-sm font-black text-amber-200">
                    尚未填写你的带单项目 ID
                  </div>
                  <p className="text-xs text-slate-400 max-w-lg mx-auto">
                    请先在「① 账户与基建」的「执行主账户」卡片中切换为「👑 带单员模式 (Lead-Trading)」，并填写你在币安 (Portfolio ID) 或欧易 (UniqueCode) 的带单 ID，即可在此实时监控跟单人数、AUM 与预估分润。
                  </p>
                  <button
                    type="button"
                    onClick={onGoToInfraZone}
                    className="px-4 py-2 rounded-xl bg-amber-600 hover:bg-amber-500 text-xs font-black text-white inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    前往 ① 账户与基建区填写 <ArrowRight size={13} />
                  </button>
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="px-2.5 py-1 rounded-lg bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 font-bold">
                        {leadTraderMode.exchange === 'OKX' ? '欧易 OKX 带单' : '币安 Binance 带单'}
                      </span>
                      <span className="font-black text-sm text-white">
                        {myLeadProfile?.nickname || `带单项目 (${leadTraderMode.leadTraderId})`}
                      </span>
                      <span className="font-mono text-[11px] text-slate-400">
                        ID: {leadTraderMode.leadTraderId}
                      </span>
                    </div>

                    <button
                      type="button"
                      disabled={myLeadLoading}
                      onClick={() => void fetchMyLeadTraderOverview()}
                      className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      <RefreshCw size={12} className={myLeadLoading ? 'animate-spin' : ''} />
                      {myLeadLoading ? '刷新中...' : '刷新跟单统计'}
                    </button>
                  </div>

                  {myLeadError && (
                    <div className="px-3.5 py-2.5 rounded-xl bg-rose-950/45 border border-rose-500/40 text-rose-200 flex items-center gap-2">
                      <AlertTriangle size={14} className="text-rose-400 shrink-0" />
                      <span>{myLeadError}</span>
                    </div>
                  )}

                  {/* 4 大带单核心指标卡片 */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                    <div className="p-3.5 rounded-xl bg-slate-900 border border-slate-800 space-y-1">
                      <div className="text-[11px] text-slate-400">当前跟单人数</div>
                      <div className="text-lg font-mono font-black text-white">
                        {myLeadProfile?.copyTraderCount ?? '--'}
                        {typeof myLeadProfile?.maxCopyTraderCount === 'number' && (
                          <span className="text-xs text-slate-400 font-normal ml-1">
                            / {myLeadProfile.maxCopyTraderCount}
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-slate-500">
                        {myLeadProfile?.isFull ? '已满员' : '尚有跟单空位'}
                      </div>
                    </div>

                    <div className="p-3.5 rounded-xl bg-slate-900 border border-slate-800 space-y-1">
                      <div className="text-[11px] text-slate-400 flex items-center gap-1">
                        <TermWithTooltip
                          label="跟单总规模"
                          term="AUM"
                          tip="Assets Under Management：所有跟随你带单的用户投入资金总量（USDT）"
                        />
                      </div>
                      <div className="text-lg font-mono font-black text-cyan-300">
                        {typeof myLeadProfile?.aum === 'number'
                          ? `${myLeadProfile.aum.toLocaleString('en-US', { maximumFractionDigits: 0 })} U`
                          : '--'}
                      </div>
                      <div className="text-[11px] text-slate-500">
                        30日收益：{typeof myLeadProfile?.roi30d === 'number' ? `${myLeadProfile.roi30d.toFixed(1)}%` : '--'}
                      </div>
                    </div>

                    <div className="p-3.5 rounded-xl bg-slate-900 border border-slate-800 space-y-1">
                      <div className="text-[11px] text-slate-400">跟单者累计盈亏</div>
                      <div
                        className={`text-lg font-mono font-black ${
                          typeof myLeadProfile?.copyTraderPnl === 'number' &&
                          myLeadProfile.copyTraderPnl >= 0
                            ? 'text-emerald-400'
                            : 'text-rose-400'
                        }`}
                      >
                        {typeof myLeadProfile?.copyTraderPnl === 'number'
                          ? `${myLeadProfile.copyTraderPnl >= 0 ? '+' : ''}${myLeadProfile.copyTraderPnl.toLocaleString('en-US', { maximumFractionDigits: 2 })} U`
                          : '--'}
                      </div>
                      <div className="text-[11px] text-slate-500">
                        胜率：{typeof myLeadProfile?.winRate === 'number' ? `${myLeadProfile.winRate.toFixed(1)}%` : '--'}
                      </div>
                    </div>

                    <div className="p-3.5 rounded-xl bg-emerald-950/25 border border-emerald-500/35 space-y-1">
                      <div className="text-[11px] text-emerald-300 flex items-center gap-1">
                        <span>预估带单分润 (10%)</span>
                        <ScoutTermTooltip text="按交易所标准 10% 跟单盈利分润比例估算；实际分润率随带单员等级 (10%~30%) 浮动" />
                      </div>
                      <div className="text-lg font-mono font-black text-emerald-400">
                        +{estimatedProfitShareUsdt.toLocaleString('en-US', { maximumFractionDigits: 2 })} U
                      </div>
                      <div className="text-[11px] text-slate-400">
                        带单天数：{myLeadProfile?.leadDays ?? '--'} 天
                      </div>
                    </div>
                  </div>

                  {/* 主账户同步状态 & 带单实时持仓 */}
                  <div className="p-3.5 rounded-xl bg-slate-900/75 border border-slate-800 space-y-2 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className={`w-2 h-2 rounded-full shrink-0 ${
                            mainAcctSyncInfo.ok === true
                              ? 'bg-emerald-400'
                              : mainAcctSyncInfo.ok === false
                                ? 'bg-rose-400'
                                : 'bg-amber-400'
                          }`}
                        />
                        <span className="font-bold text-white shrink-0">带单实盘持仓同步状态：</span>
                        <span className="text-slate-300 break-words">
                          {mainAcctSyncInfo.note || '正在读取...'}
                        </span>
                      </div>
                      {typeof mainAcctSyncInfo.availableUsdt === 'number' && (
                        <span className="font-mono font-bold text-emerald-300 shrink-0">
                          主账户可用：{mainAcctSyncInfo.availableUsdt.toFixed(2)} USDT
                        </span>
                      )}
                    </div>
                    {mainAcctSyncInfo.ok === false && (
                      <OkxWhitelistIpAlert
                        variant="compact"
                        errorText={mainAcctSyncInfo.note}
                        okxSeenIp={mainAcctSyncInfo.okxSeenIp}
                        expectedEgressIp={mainAcctSyncInfo.expectedEgressIp}
                      />
                    )}
                  </div>

                  <div className="p-3.5 rounded-xl bg-slate-900/80 border border-slate-800">
                    <TraderLivePositionsDrawer
                      exchange={leadTraderMode.exchange}
                      traderId={leadTraderMode.leadTraderId.trim()}
                      isPositionPublic={myLeadProfile?.isPositionPublic ?? true}
                      defaultExpanded={true}
                      autoLoad={true}
                      persistKey={`mylead:${leadTraderMode.exchange}:${leadTraderMode.leadTraderId.trim()}`}
                      buttonSize="sm"
                    />
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </section>
    </div>
  );
};

export default ScoutReportMonitorZone;
