import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Clock,
  Eye,
  EyeOff,
  Play,
  Radio,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Wifi,
  X,
  Zap,
} from 'lucide-react';
import { priceRegistry } from '../../services/priceRegistry';
import { copySignalEngine } from '../../src/copySignal/copySignalEngine';
import { copySignalStore } from '../../src/copySignal/copySignalStore';
import {
  CopySignalPersistedState,
  ScoutAccountConfig,
} from '../../src/copySignal/copySignalTypes';
import {
  dualExchangeWsClient,
  WsLivePositionRecord,
} from '../../src/realtime/dualExchangeWsClient';
import type {
  DualExchangeWsDiagnosticsSnapshot,
  UnifiedRealtimeEvent,
} from '../../src/realtime/realtimeWsTypes';
import { scoutRealtimeEventBus } from '../../src/realtime/scoutRealtimeEventBus';
import type {
  LiveBridgeStateData,
  MonitorSnapshotData,
  ScoutProExtraConfig,
  SimEngineReportData,
} from '../ScoutConfigPanel';
import { loadGlobalOpenParams, loadMainAccountControl } from './scoutOpenParamsStorage';
import { OkxWhitelistIpAlert } from './OkxWhitelistIpAlert';
import { isOkxIpWhitelistError } from '../../utils/okxIpWhitelist';
import {
  buildLeadTraderProfileUrl,
  LeadTraderProfileLink,
} from './LeadTraderProfileLink';
import {
  buildScoutRealtimePanoramaSnapshot,
  formatLeadOpenTimeCompact,
  formatPanoramaHoldingDuration,
  formatPanoramaPrice,
  formatPanoramaQty,
  formatPanoramaTime,
  PanoramaCooperationTone,
  ScoutPanoramaPositionItem,
  ScoutPanoramaTargetStatus,
} from './scoutRealtimePositionsModel';

export interface ScoutRealtimePanoramaPanelProps {
  scouts: ScoutAccountConfig[];
  proExtrasMap: Record<string, ScoutProExtraConfig>;
  storeState: CopySignalPersistedState;
  monitorSnapshot: MonitorSnapshotData | null;
  liveBridgeState?: LiveBridgeStateData | null;
  simEngineReport?: SimEngineReportData | null;
  getMarkPrice?: (symbol: string) => number | undefined;
  onShowToast?: (type: 'success' | 'warn' | 'error', text: string) => void;
  onRetrySync?: () => void;
  onGoToInfraZone?: () => void;
}

const PANORAMA_HIST_VIS_STORAGE_KEY = 'SAVIOR_PANORAMA_HIST_VIS_V1';

interface HistoricalVisibilityPrefs {
  hideAllHistorical: boolean;
  hiddenScoutIds: string[];
  hiddenItemKeys: string[];
}

function getStableHistoricalItemKey(item: ScoutPanoramaPositionItem): string {
  return `${item.parentScoutId}::${item.traderId || 'DEF'}::${item.symbol}::${item.positionSide}`;
}

function loadHistoricalVisibilityPrefs(): HistoricalVisibilityPrefs {
  try {
    const raw = localStorage.getItem(PANORAMA_HIST_VIS_STORAGE_KEY);
    if (!raw) {
      return { hideAllHistorical: false, hiddenScoutIds: [], hiddenItemKeys: [] };
    }
    const parsed = JSON.parse(raw);
    return {
      hideAllHistorical: Boolean(parsed?.hideAllHistorical),
      hiddenScoutIds: Array.isArray(parsed?.hiddenScoutIds)
        ? parsed.hiddenScoutIds.map(String)
        : [],
      hiddenItemKeys: Array.isArray(parsed?.hiddenItemKeys)
        ? parsed.hiddenItemKeys.map(String)
        : [],
    };
  } catch {
    return { hideAllHistorical: false, hiddenScoutIds: [], hiddenItemKeys: [] };
  }
}

function saveHistoricalVisibilityPrefs(prefs: HistoricalVisibilityPrefs): void {
  try {
    localStorage.setItem(PANORAMA_HIST_VIS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {}
}

function getCooperationBadgeClass(tone: PanoramaCooperationTone): string {
  switch (tone) {
    case 'synced':
      return 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300';
    case 'rescue':
      return 'bg-rose-500/15 border-rose-500/40 text-rose-300';
    case 'blocked':
      return 'bg-amber-500/15 border-amber-500/40 text-amber-300';
    case 'sim':
      return 'bg-teal-500/15 border-teal-500/40 text-teal-300';
    default:
      return 'bg-slate-800 border-slate-700 text-slate-300';
  }
}

function getPushBadge(item: ScoutPanoramaPositionItem): { text: string; cls: string } {
  if (item.pushChannelType === 'WS_DIRECT') {
    return {
      text: 'WS 实时直推',
      cls: 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300',
    };
  }
  if (item.pushChannelType === 'REST_FALLBACK') {
    return {
      text: 'REST 热备',
      cls: 'bg-amber-500/15 border-amber-500/40 text-amber-300',
    };
  }
  return {
    text: '公域直连',
    cls: 'bg-sky-500/15 border-sky-500/40 text-sky-300',
  };
}

const PanoramaPositionTable: React.FC<{
  items: ScoutPanoramaPositionItem[];
  nowTs: number;
  emptyText: string;
  onHideHistoricalItem: (item: ScoutPanoramaPositionItem) => void;
  onOpenManualModal: (item: ScoutPanoramaPositionItem) => void;
}> = ({ items, nowTs, emptyText, onHideHistoricalItem, onOpenManualModal }) => {
  if (items.length === 0) {
    return (
      <div className="p-4 rounded-xl bg-slate-950/70 border border-slate-800/80 text-center text-xs text-slate-400">
        {emptyText}
      </div>
    );
  }

  return (
    <div className="overflow-x-auto rounded-xl border border-slate-800/90 bg-slate-950/85 custom-scrollbar">
      <table className="w-full text-left border-collapse min-w-[1240px] text-[11px]">
        <thead>
          <tr className="bg-slate-900/90 border-b border-slate-800 text-[10px] font-bold text-slate-400 uppercase tracking-wide">
            <th className="py-2 px-3">归属与推送通道</th>
            <th className="py-2 px-2.5">合约 · 方向 · 杠杆</th>
            <th className="py-2 px-2.5">开仓时间 · 持仓时长</th>
            <th className="py-2 px-2.5 text-right">开仓均价 / 实时现价</th>
            <th className="py-2 px-2.5 text-right">持仓量 / 价值 · 保证金</th>
            <th className="py-2 px-2.5 text-right">预估强平价</th>
            <th className="py-2 px-2.5 text-right">真实价差盈亏% / 浮盈亏(U)</th>
            <th className="py-2 px-3">当前时间 · 协同状态与操作</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-800/70">
          {items.map((item) => {
            const pushBadge = getPushBadge(item);
            const isProfit = item.rawPricePnlPct >= 0;
            const pnlColor = item.isHistorical
              ? isProfit
                ? 'text-emerald-300/75'
                : 'text-rose-300/75'
              : isProfit
                ? 'text-emerald-300'
                : 'text-rose-300';
            const pnlSign = isProfit ? '+' : '';
            const slipSign = item.slippageVsEntryPct >= 0 ? '+' : '';
            const isMasked = Boolean(
              item.isPrivacyMasked || String(item.symbol || '').startsWith('PRIVACY_')
            );
            const canManualOpen =
              item.accountRole === 'SCOUT' &&
              !item.manualOpenedSlot &&
              !item.lotId &&
              !isMasked;

            return (
              <tr
                key={item.id}
                className={`transition-colors align-top ${
                  item.isHistorical
                    ? 'bg-slate-900/35 hover:bg-slate-900/55 opacity-75 text-slate-400 border-l-2 border-slate-600/70'
                    : 'hover:bg-slate-900/70'
                }`}
              >
                {/* 1. 归属与通道 */}
                <td className="py-2.5 px-3 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {item.isHistorical ? (
                      <span className="px-1.5 py-0.5 rounded bg-slate-800/90 border border-slate-700 text-slate-300 text-[9.5px] font-bold">
                        老数据
                      </span>
                    ) : (
                      <span className="px-1.5 py-0.5 rounded bg-cyan-500/20 border border-cyan-400/50 text-cyan-200 text-[9.5px] font-black">
                        新开仓
                      </span>
                    )}
                    <span
                      className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                        item.exchange === 'OKX'
                          ? 'bg-sky-500/15 text-sky-300 border border-sky-500/30'
                          : 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                      }`}
                    >
                      {item.exchange === 'OKX' ? '欧易 OKX' : '币安 Binance'}
                    </span>
                    <span
                      className={`font-black truncate max-w-[150px] ${
                        item.isHistorical ? 'text-slate-200' : 'text-white'
                      }`}
                      title={item.scoutDisplayLabel}
                    >
                      {item.scoutDisplayLabel}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-slate-300">
                    <span className="text-slate-400 shrink-0">带单：</span>
                    <LeadTraderProfileLink
                      label={item.traderNickname}
                      url={buildLeadTraderProfileUrl({
                        exchange: item.exchange,
                        traderId: item.traderId,
                      })}
                      className={`font-semibold max-w-[140px] ${
                        item.isHistorical ? 'text-cyan-300/75' : 'text-cyan-300'
                      }`}
                      iconSize={9}
                    />
                    {item.traderId && (
                      <span className="font-mono text-slate-500">
                        #{item.traderId.slice(-6)}
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[9px] font-bold ${pushBadge.cls}`}
                    >
                      {item.pushChannelType === 'WS_DIRECT' && (
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                      )}
                      {pushBadge.text}
                    </span>
                    <span className="font-mono text-[9px] text-slate-500">
                      推流 {formatPanoramaTime(item.lastPushAt)}
                    </span>
                  </div>
                </td>

                {/* 2. 合约 · 方向 · 杠杆 */}
                <td className="py-2.5 px-2.5 space-y-1">
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`font-mono font-black text-xs ${
                        item.isHistorical ? 'text-slate-200' : 'text-white'
                      }`}
                    >
                      {isMasked ? (
                        <span className="inline-flex items-center gap-1 font-sans text-amber-200">
                          <span>🔒 隐私合约</span>
                          <span className="font-mono text-[10px] text-slate-400">
                            #{item.symbol.replace(/^PRIVACY_/, '')}
                          </span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 flex-wrap">
                          <span>{item.symbol}</span>
                          {item.plaintextRestoredFrom && (
                            <span
                              className="px-1.5 py-0.2 rounded bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[9px] font-sans font-bold"
                              title={`已通过小号私有通道还原明文 (${item.plaintextRestoredFrom}${item.instId ? ` · ${item.instId}` : ''})`}
                            >
                              小号明文还原
                            </span>
                          )}
                        </span>
                      )}
                    </span>
                    <span
                      className={`px-1.5 py-0.5 rounded font-black text-[10px] ${
                        item.positionSide === 'LONG'
                          ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                          : 'bg-rose-500/20 text-rose-300 border border-rose-500/40'
                      }`}
                    >
                      {item.positionSide === 'LONG' ? '做多 LONG' : '做空 SHORT'}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 font-mono text-[10px] text-slate-400">
                    <span className="px-1.5 py-0.2 rounded bg-slate-900 border border-slate-700 text-slate-200 font-bold">
                      {item.leverage && item.leverage > 0 ? `${item.leverage}x` : '--x'}
                    </span>
                    <span>
                      {item.marginMode === 'ISOLATED'
                        ? '逐仓 ISOLATED'
                        : item.marginMode === 'CROSS'
                          ? '全仓 CROSS'
                          : '全/逐仓未知'}
                    </span>
                  </div>
                  <div className="text-[9px] text-slate-500 truncate max-w-[140px]">
                    {item.sourceLabel}
                  </div>
                </td>

                {/* 3. 开仓时间 · 持仓时长 */}
                <td className="py-2.5 px-2.5 space-y-1 font-mono">
                  {(() => {
                    const openInfo = formatLeadOpenTimeCompact(
                      item.openTime,
                      item.openTimeSource,
                      nowTs
                    );
                    const isRealOpen = openInfo.source === 'LEAD_OPEN';
                    return (
                      <div
                        title={openInfo.title}
                        className={`flex items-center gap-1 whitespace-nowrap ${
                          item.isHistorical
                            ? 'text-slate-400'
                            : isRealOpen
                              ? 'text-slate-100'
                              : 'text-amber-200/90'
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
                      </div>
                    );
                  })()}
                  <div className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-indigo-500/15 border border-indigo-500/30 text-indigo-200 text-[10px] font-bold">
                    <Clock size={10} className="shrink-0 text-indigo-300" />
                    <span>{formatPanoramaHoldingDuration(item.openTime, nowTs)}</span>
                  </div>
                </td>

                {/* 4. 开仓均价 / 实时现价 */}
                <td className="py-2.5 px-2.5 text-right font-mono space-y-1">
                  <div className="text-slate-300">
                    <span className="text-[9px] text-slate-500 mr-1">开</span>
                    {isMasked ? '隐藏' : formatPanoramaPrice(item.entryPrice)}
                  </div>
                  <div className={item.isHistorical ? 'text-slate-200 font-bold' : 'text-white font-black'}>
                    <span className="text-[9px] text-cyan-400 mr-1 font-sans">现</span>
                    {isMasked ? '隐藏' : formatPanoramaPrice(item.livePrice)}
                  </div>
                  <div className="text-[9px] text-slate-400">
                    {isMasked
                      ? '合约标的已隐私保护'
                      : `较开仓偏离 ${slipSign}${item.slippageVsEntryPct.toFixed(2)}%`}
                  </div>
                </td>

                {/* 5. 持仓量 / 价值 · 保证金 */}
                <td className="py-2.5 px-2.5 text-right font-mono space-y-1">
                  <div className={item.isHistorical ? 'text-slate-200 font-bold' : 'text-white font-bold'}>
                    {isMasked ? (
                      <span className="font-sans text-[10.5px] text-amber-200/90">数量已保密</span>
                    ) : (
                      <>
                        {formatPanoramaQty(item.positionAmt)}{' '}
                        <span className="text-[9px] text-slate-500">
                          {item.symbol.replace(/USDT$/, '')}
                        </span>
                        {item.contracts && item.contracts > 0 && (
                          <span className="ml-1 text-[9.5px] text-cyan-300/90">
                            ({item.contracts}张)
                          </span>
                        )}
                      </>
                    )}
                  </div>
                  <div className="text-slate-300">
                    名义 {item.notionalUsdt > 0 ? `${item.notionalUsdt.toFixed(2)} U` : '--'}
                  </div>
                  <div className="text-[10px] text-slate-400">
                    保证金 {item.marginUsdt !== undefined ? `${item.marginUsdt.toFixed(2)} U` : '--'}
                  </div>
                </td>

                {/* 6. 预估强平价 */}
                <td className="py-2.5 px-2.5 text-right font-mono">
                  <div
                    className={
                      item.liquidationPrice && item.liquidationPrice > 0
                        ? 'text-amber-300 font-bold'
                        : 'text-slate-500'
                    }
                  >
                    {item.liquidationPrice && item.liquidationPrice > 0
                      ? formatPanoramaPrice(item.liquidationPrice)
                      : '--'}
                  </div>
                  <div className="text-[9px] text-slate-500 mt-0.5">强平参考</div>
                </td>

                {/* 7. 真实价差盈亏% / 浮盈亏(U) */}
                <td className="py-2.5 px-2.5 text-right font-mono space-y-1">
                  <div className={`text-xs font-black ${pnlColor}`}>
                    {pnlSign}
                    {item.rawPricePnlPct.toFixed(2)}%
                  </div>
                  <div className={`font-bold ${pnlColor}`}>
                    {item.unrealizedPnlUsdt >= 0 ? '+' : ''}
                    {item.unrealizedPnlUsdt.toFixed(2)} U
                  </div>
                  <div className="text-[9px] text-slate-500 font-sans">
                    原价差 · 不乘杠杆
                  </div>
                </td>

                {/* 8. 当前时间 · 协同状态与操作 */}
                <td className="py-2.5 px-3 space-y-1.5">
                  <div className="font-mono text-[10px] text-slate-400">
                    当前 {formatPanoramaTime(nowTs)}
                  </div>
                  <div>
                    <span
                      title={item.cooperationDetail || item.cooperationStatus}
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[10px] font-bold ${getCooperationBadgeClass(
                        item.cooperationTone
                      )}`}
                    >
                      {item.cooperationTone === 'rescue' ? (
                        <ShieldAlert size={10} className="shrink-0" />
                      ) : item.cooperationTone === 'synced' ? (
                        <ShieldCheck size={10} className="shrink-0" />
                      ) : null}
                      <span>{item.cooperationStatus}</span>
                    </span>
                  </div>
                  {item.lotId && (
                    <div className="font-mono text-[9px] text-slate-500 truncate max-w-[170px]">
                      批次 {item.lotId}
                    </div>
                  )}

                  {/* 单条老数据隐藏 + 手动开仓操作区 */}
                  {(item.isHistorical || canManualOpen) && (
                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      {canManualOpen && (
                        <button
                          type="button"
                          onClick={() => onOpenManualModal(item)}
                          className="px-2 py-0.5 rounded-md bg-cyan-600/25 hover:bg-cyan-500/35 border border-cyan-400/50 text-cyan-200 text-[10px] font-black inline-flex items-center gap-1 cursor-pointer transition-colors"
                          title="为此条带单持仓手动开仓（可选正常开仓数量或手动设置数量，开仓后默认随带单平仓）"
                        >
                          <Play size={9} className="shrink-0" /> 手动开仓
                        </button>
                      )}
                      {item.isHistorical && (
                        <button
                          type="button"
                          onClick={() => onHideHistoricalItem(item)}
                          className="px-2 py-0.5 rounded-md bg-slate-800/90 hover:bg-slate-700 border border-slate-700 text-slate-300 text-[10px] font-bold inline-flex items-center gap-1 cursor-pointer transition-colors"
                          title="隐藏此条老数据（可随时在上方一键恢复显示）"
                        >
                          <EyeOff size={9} className="shrink-0" /> 不显示
                        </button>
                      )}
                    </div>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
};

const TargetStatusStrip: React.FC<{
  statuses: ScoutPanoramaTargetStatus[];
  onGoToInfraZone?: () => void;
  onShowToast?: (type: 'success' | 'warn' | 'error', text: string) => void;
}> = ({ statuses, onGoToInfraZone, onShowToast }) => {
  const nonPositionTargets = statuses.filter((s) => s.stateKind !== 'HAS_POSITIONS');
  if (nonPositionTargets.length === 0) return null;

  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
      {nonPositionTargets.map((trg) => {
        const isWarn =
          trg.stateKind === 'HIDDEN_PUBLIC' ||
          trg.stateKind === 'COPY_WALLET_RESTRICTED' ||
          trg.stateKind === 'UNREADABLE' ||
          trg.stateKind === 'ERROR' ||
          trg.stateKind === 'RATE_LIMITED';
        const isIpErr = trg.stateKind === 'ERROR' && isOkxIpWhitelistError(undefined, trg.stateText);
        return (
          <div
            key={trg.key}
            className={`px-3 py-2 rounded-xl border space-y-1.5 text-[11px] ${
              trg.stateKind === 'UNREADABLE' || trg.stateKind === 'ERROR'
                ? 'bg-rose-950/35 border-rose-500/45 text-rose-200'
                : trg.stateKind === 'HIDDEN_PUBLIC' || trg.stateKind === 'COPY_WALLET_RESTRICTED'
                  ? 'bg-amber-950/30 border-amber-500/40 text-amber-200'
                  : trg.stateKind === 'RATE_LIMITED'
                    ? 'bg-amber-950/25 border-amber-500/35 text-amber-200'
                    : 'bg-slate-900/70 border-slate-800 text-slate-300'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0 flex-1">
                {trg.stateKind === 'HIDDEN_PUBLIC' ? (
                  <EyeOff size={13} className="text-amber-400 shrink-0" />
                ) : isWarn ? (
                  <AlertTriangle
                    size={13}
                    className={
                      trg.stateKind === 'UNREADABLE' || trg.stateKind === 'ERROR'
                        ? 'text-rose-400 shrink-0'
                        : 'text-amber-400 shrink-0'
                    }
                  />
                ) : (
                  <Wifi size={13} className="text-cyan-400 shrink-0" />
                )}
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={`px-1.5 py-0.2 rounded text-[9px] font-bold ${
                        trg.exchange === 'OKX'
                          ? 'bg-sky-500/15 text-sky-300'
                          : 'bg-amber-500/15 text-amber-300'
                      }`}
                    >
                      {trg.exchange === 'OKX' ? '欧易' : '币安'}
                    </span>
                    <span className="font-bold text-white">{trg.scoutDisplayLabel}</span>
                    <span className="text-slate-500">·</span>
                    <LeadTraderProfileLink
                      label={trg.traderNickname}
                      url={buildLeadTraderProfileUrl({
                        exchange: trg.exchange,
                        traderId: trg.traderId,
                      })}
                      className="text-cyan-300 font-semibold max-w-[160px]"
                      iconSize={10}
                    />
                    {trg.stateKind === 'UNREADABLE' && (
                      <span className="px-1.5 py-0.2 rounded bg-rose-500/20 border border-rose-500/45 text-rose-200 text-[9px] font-black">
                        无法读取持仓信息
                      </span>
                    )}
                    {trg.targetStatus === 'DRAINING_CLOSE_ONLY' && (
                      <span className="px-1.5 py-0.2 rounded bg-amber-500/20 text-amber-300 text-[9px] font-bold">
                        仅平仓收尾
                      </span>
                    )}
                  </div>
                  <div
                    className={`text-[10px] opacity-90 ${isIpErr || trg.stateKind === 'UNREADABLE' ? 'break-words' : 'truncate'}`}
                    title={trg.stateText}
                  >
                    {trg.stateText}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <span className="font-mono text-[10px] opacity-75">
                  {trg.pushChannelType === 'WS_DIRECT'
                    ? 'WS在线'
                    : trg.pushChannelType === 'REST_FALLBACK'
                      ? 'REST热备'
                      : '公域直连'}
                  {trg.lastPushAt ? ` · ${formatPanoramaTime(trg.lastPushAt)}` : ''}
                </span>
                {trg.stateKind === 'HIDDEN_PUBLIC' && onGoToInfraZone && (
                  <button
                    type="button"
                    onClick={onGoToInfraZone}
                    className="px-2 py-0.5 rounded bg-amber-600/30 hover:bg-amber-600/50 border border-amber-500/40 text-amber-200 text-[10px] font-bold cursor-pointer"
                  >
                    切只读API
                  </button>
                )}
              </div>
            </div>

            {trg.stateKind === 'ERROR' && (
              <OkxWhitelistIpAlert
                variant="compact"
                errorText={trg.stateText}
                onCopied={(ip) => onShowToast?.('success', `已复制 IP：${ip}`)}
              />
            )}
          </div>
        );
      })}
    </div>
  );
};

export const ScoutRealtimePanoramaPanel: React.FC<ScoutRealtimePanoramaPanelProps> = ({
  scouts,
  proExtrasMap,
  storeState,
  monitorSnapshot,
  liveBridgeState = null,
  simEngineReport = null,
  getMarkPrice,
  onShowToast,
  onRetrySync,
  onGoToInfraZone,
}) => {
  const [nowTs, setNowTs] = useState<number>(() => Date.now());
  const [priceTick, setPriceTick] = useState<number>(0);
  const [wsDiagnostics, setWsDiagnostics] = useState<DualExchangeWsDiagnosticsSnapshot>(() =>
    scoutRealtimeEventBus.getSnapshot()
  );
  const [wsLivePositions, setWsLivePositions] = useState<WsLivePositionRecord[]>(() =>
    dualExchangeWsClient.getLiveWsPositionsSnapshot()
  );
  const [lastWsPulseEvent, setLastWsPulseEvent] = useState<UnifiedRealtimeEvent | null>(null);

  const [scoutFilter, setScoutFilter] = useState<string>('ALL');
  const [exchangeFilter, setExchangeFilter] = useState<'ALL' | 'BINANCE' | 'OKX'>('ALL');
  const [storeSlotsSnapshot, setStoreSlotsSnapshot] = useState(() =>
    copySignalStore.getState().slots
  );

  // 老数据显隐持久化偏好（全局 / 按侦察兵 / 按单条）
  const [histVisPrefs, setHistVisPrefs] = useState<HistoricalVisibilityPrefs>(() =>
    loadHistoricalVisibilityPrefs()
  );

  // 手动开仓弹窗状态
  const [manualOpenTarget, setManualOpenTarget] = useState<ScoutPanoramaPositionItem | null>(
    null
  );
  const [manualQtyMode, setManualQtyMode] = useState<'NORMAL' | 'CUSTOM_USDT' | 'CUSTOM_QTY'>(
    'NORMAL'
  );
  const [manualCustomUnit, setManualCustomUnit] = useState<'USDT' | 'QTY'>('USDT');
  const [manualCustomInput, setManualCustomInput] = useState<string>('20');
  const [isSubmittingManualOpen, setIsSubmittingManualOpen] = useState<boolean>(false);
  const [manualOpenError, setManualOpenError] = useState<string | null>(null);
  const [panelFeedback, setPanelFeedback] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  const updateHistVisPrefs = (
    updater: (prev: HistoricalVisibilityPrefs) => HistoricalVisibilityPrefs
  ) => {
    setHistVisPrefs((prev) => {
      const next = updater(prev);
      saveHistoricalVisibilityPrefs(next);
      return next;
    });
  };

  // 1 秒全局实时时钟跳动（驱动当前时间与每行持仓时长毫秒对齐）
  useEffect(() => {
    const timer = window.setInterval(() => {
      setNowTs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  // 接入全局 WebSocket 行情价格注册表（10Hz 节流无卡顿实时跳动盈亏与现价）
  useEffect(() => {
    const unsub = priceRegistry.registerListener(() => {
      setPriceTick((t) => (t + 1) % 100000);
    });
    return unsub;
  }, []);

  // 直连双所 WS 实时广播事件总线与实时仓位快照
  useEffect(() => {
    const unsubDiag = scoutRealtimeEventBus.subscribeDiagnostics((snap) => {
      setWsDiagnostics(snap);
    });
    const unsubPos = dualExchangeWsClient.subscribeWsPositions(() => {
      setWsLivePositions(dualExchangeWsClient.getLiveWsPositionsSnapshot());
    });
    const unsubEvents = scoutRealtimeEventBus.subscribeEvents((evt) => {
      if (
        evt.eventType === 'OPEN' ||
        evt.eventType === 'ADD' ||
        evt.eventType === 'REDUCE' ||
        evt.eventType === 'CLOSE' ||
        evt.eventType === 'FILL' ||
        evt.eventType === 'POSITION_SNAPSHOT'
      ) {
        setLastWsPulseEvent(evt);
        setWsLivePositions(dualExchangeWsClient.getLiveWsPositionsSnapshot());
      }
    });
    const unsubStore = copySignalStore.subscribe((next) => {
      setStoreSlotsSnapshot(Array.isArray(next?.slots) ? next.slots : []);
    });
    return () => {
      unsubDiag();
      unsubPos();
      unsubEvents();
      unsubStore();
    };
  }, []);

  const panorama = useMemo(() => {
    // 依赖 priceTick 使实时币价跳动时立即重新核算所有行现价、未实现盈亏与偏离度
    void priceTick;
    return buildScoutRealtimePanoramaSnapshot({
      scouts,
      proExtrasMap,
      storeSlots:
        Array.isArray(storeSlotsSnapshot) && storeSlotsSnapshot.length > 0
          ? storeSlotsSnapshot
          : Array.isArray(storeState?.slots)
            ? storeState.slots
            : [],
      monitorSnapshot,
      liveBridgeState,
      simEngineReport,
      wsDiagnostics,
      wsLivePositions,
      getMarkPrice,
      globalOpenParams: loadGlobalOpenParams(),
      mainControl: loadMainAccountControl(),
    });
  }, [
    priceTick,
    scouts,
    proExtrasMap,
    storeSlotsSnapshot,
    storeState.slots,
    monitorSnapshot,
    liveBridgeState,
    simEngineReport,
    wsDiagnostics,
    wsLivePositions,
    getMarkPrice,
  ]);

  const safeHiddenScoutIds = Array.isArray(histVisPrefs?.hiddenScoutIds)
    ? histVisPrefs.hiddenScoutIds
    : [];
  const safeHiddenItemKeys = Array.isArray(histVisPrefs?.hiddenItemKeys)
    ? histVisPrefs.hiddenItemKeys
    : [];

  const isHistoricalItemHidden = (item: ScoutPanoramaPositionItem): boolean => {
    if (!item.isHistorical) return false;
    if (histVisPrefs?.hideAllHistorical) return true;
    if (safeHiddenScoutIds.includes(item.parentScoutId)) return true;
    const stableKey = getStableHistoricalItemKey(item);
    return safeHiddenItemKeys.includes(stableKey);
  };

  const filterStatus = (trg: ScoutPanoramaTargetStatus): boolean => {
    if (scoutFilter !== 'ALL' && trg.parentScoutId !== scoutFilter) return false;
    if (exchangeFilter !== 'ALL' && trg.exchange !== exchangeFilter) return false;
    return true;
  };

  const upperBaseFiltered = useMemo(
    () =>
      panorama.upperItems.filter(
        (item) =>
          item.box === 'UPPER_SIM_PUBLIC' &&
          item.runMode === 'SIMULATION' &&
          (scoutFilter === 'ALL' || item.parentScoutId === scoutFilter) &&
          (exchangeFilter === 'ALL' || item.exchange === exchangeFilter)
      ),
    [panorama.upperItems, scoutFilter, exchangeFilter]
  );

  const lowerBaseFiltered = useMemo(
    () =>
      panorama.lowerItems.filter(
        (item) =>
          item.box === 'LOWER_LIVE_WS' &&
          item.runMode === 'LIVE' &&
          (scoutFilter === 'ALL' || item.parentScoutId === scoutFilter) &&
          (exchangeFilter === 'ALL' || item.exchange === exchangeFilter)
      ),
    [panorama.lowerItems, scoutFilter, exchangeFilter]
  );

  const upperItems = useMemo(
    () => upperBaseFiltered.filter((item) => !isHistoricalItemHidden(item)),
    [upperBaseFiltered, histVisPrefs]
  );
  const upperStatuses = useMemo(
    () =>
      panorama.upperTargetStatuses.filter(
        (trg) => trg.box === 'UPPER_SIM_PUBLIC' && trg.runMode === 'SIMULATION' && filterStatus(trg)
      ),
    [panorama.upperTargetStatuses, scoutFilter, exchangeFilter]
  );
  const lowerItems = useMemo(
    () => lowerBaseFiltered.filter((item) => !isHistoricalItemHidden(item)),
    [lowerBaseFiltered, histVisPrefs]
  );
  const lowerStatuses = useMemo(
    () =>
      panorama.lowerTargetStatuses.filter(
        (trg) => trg.box === 'LOWER_LIVE_WS' && trg.runMode === 'LIVE' && filterStatus(trg)
      ),
    [panorama.lowerTargetStatuses, scoutFilter, exchangeFilter]
  );

  const hiddenHistoricalCount = useMemo(() => {
    const hiddenUpper = upperBaseFiltered.filter((it) => isHistoricalItemHidden(it)).length;
    const hiddenLower = lowerBaseFiltered.filter((it) => isHistoricalItemHidden(it)).length;
    return hiddenUpper + hiddenLower;
  }, [upperBaseFiltered, lowerBaseFiltered, histVisPrefs]);

  const upperSummary = useMemo(() => {
    let notional = 0;
    let pnlUsdt = 0;
    for (const it of upperItems) {
      notional += it.notionalUsdt;
      pnlUsdt += it.unrealizedPnlUsdt;
    }
    return { notional, pnlUsdt };
  }, [upperItems]);

  const lowerSummary = useMemo(() => {
    let notional = 0;
    let pnlUsdt = 0;
    let wsDirectCount = 0;
    for (const it of lowerItems) {
      notional += it.notionalUsdt;
      pnlUsdt += it.unrealizedPnlUsdt;
      if (it.pushChannelType === 'WS_DIRECT') wsDirectCount += 1;
    }
    return { notional, pnlUsdt, wsDirectCount };
  }, [lowerItems]);

  const activeWsChannelsCount = useMemo(
    () =>
      (Array.isArray(wsDiagnostics?.channels) ? wsDiagnostics.channels : []).filter(
        (c) => c?.status === 'CONNECTED'
      ).length,
    [wsDiagnostics?.channels]
  );

  const handleHideHistoricalItem = (item: ScoutPanoramaPositionItem) => {
    const key = getStableHistoricalItemKey(item);
    updateHistVisPrefs((prev) => {
      const prevKeys = Array.isArray(prev?.hiddenItemKeys) ? prev.hiddenItemKeys : [];
      return {
        ...prev,
        hiddenItemKeys: prevKeys.includes(key) ? prevKeys : [...prevKeys, key],
      };
    });
  };

  const handleToggleScoutHistorical = (scoutId: string) => {
    updateHistVisPrefs((prev) => {
      const prevIds = Array.isArray(prev?.hiddenScoutIds) ? prev.hiddenScoutIds : [];
      const exists = prevIds.includes(scoutId);
      return {
        ...prev,
        hiddenScoutIds: exists
          ? prevIds.filter((id) => id !== scoutId)
          : [...prevIds, scoutId],
      };
    });
  };

  const handleRestoreAllHistorical = () => {
    updateHistVisPrefs(() => ({
      hideAllHistorical: false,
      hiddenScoutIds: [],
      hiddenItemKeys: [],
    }));
  };

  const handleOpenManualModal = (item: ScoutPanoramaPositionItem) => {
    setManualOpenTarget(item);
    setManualQtyMode('NORMAL');
    setManualCustomUnit('USDT');
    setManualCustomInput(String(item.recommendedNormalNotionalUsdt || 20));
    setManualOpenError(null);
  };

  const handleConfirmManualOpen = async () => {
    if (!manualOpenTarget || isSubmittingManualOpen) return;
    setManualOpenError(null);
    const qtyModeResolved: 'NORMAL' | 'CUSTOM_USDT' | 'CUSTOM_QTY' =
      manualQtyMode === 'NORMAL'
        ? 'NORMAL'
        : manualCustomUnit === 'QTY'
          ? 'CUSTOM_QTY'
          : 'CUSTOM_USDT';
    const customNum = Number(manualCustomInput);
    if (qtyModeResolved === 'CUSTOM_USDT' && (!Number.isFinite(customNum) || customNum < 5)) {
      setManualOpenError('按 USDT 金额开仓时，最小不能低于 5 USDT');
      return;
    }
    if (qtyModeResolved === 'CUSTOM_QTY' && (!Number.isFinite(customNum) || customNum <= 0)) {
      setManualOpenError('按币数量开仓时，请输入大于 0 的数量');
      return;
    }

    setIsSubmittingManualOpen(true);
    try {
      const res = await copySignalEngine.executeManualOpenFromPanorama({
        parentScoutId: manualOpenTarget.parentScoutId,
        scoutId: manualOpenTarget.scoutId,
        scoutName: manualOpenTarget.scoutName,
        traderId: manualOpenTarget.traderId,
        traderNickname: manualOpenTarget.traderNickname,
        exchange: manualOpenTarget.exchange,
        symbol: manualOpenTarget.symbol,
        positionSide: manualOpenTarget.positionSide,
        runMode: manualOpenTarget.runMode,
        leadEntryPrice: manualOpenTarget.entryPrice,
        livePrice: manualOpenTarget.livePrice,
        leadPositionAmt: manualOpenTarget.positionAmt,
        qtyMode: qtyModeResolved,
        customValue: qtyModeResolved === 'NORMAL' ? undefined : customNum,
        sizingMode: manualOpenTarget.sizingModeEffective,
        fixedMarginUsdt: manualOpenTarget.fixedMarginUsdtEffective,
        sizeRatio: manualOpenTarget.sizeRatioEffective,
        maxTotalCapitalUsdt: manualOpenTarget.maxTotalCapitalUsdtEffective,
      });

      if (!res.ok) {
        setManualOpenError(res.message);
        onShowToast?.('error', res.message);
        return;
      }

      const nextSlots = copySignalStore.getState()?.slots;
      setStoreSlotsSnapshot(Array.isArray(nextSlots) ? nextSlots : []);
      setPanelFeedback({ type: 'success', text: res.message });
      onShowToast?.('success', res.message);
      setManualOpenTarget(null);
    } catch (err: any) {
      const msg = err?.message || '手动开仓执行异常';
      setManualOpenError(msg);
      onShowToast?.('error', msg);
    } finally {
      setIsSubmittingManualOpen(false);
    }
  };

  return (
    <div className="rounded-2xl bg-slate-900/75 border border-cyan-500/30 p-4 space-y-4">
      {/* 顶部全局全景抬头 + 实时系统时钟 + 快捷筛选 */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Activity size={16} className="text-cyan-400 shrink-0" />
            <h3 className="text-sm font-black text-white">
              侦察兵采集数据实时全景面板（模拟公开持仓 / API 实盘 WS 直推双框隔离）
            </h3>
            <span className="px-2 py-0.5 rounded-lg bg-emerald-500/15 border border-emerald-500/35 text-[10px] font-bold text-emerald-300">
              工作中侦察兵 {panorama.workingScoutsCount} 路 · 追踪带单员 {panorama.workingTargetsCount} 位
            </span>
          </div>
          <p className="text-[11px] text-slate-400">
            接入前存量持仓标为浅色「老数据」，接入后新单标为亮色「新开仓」；支持按侦察兵或单条隐藏老数据，老数据可随时手动补充开仓（默认自动随带单平仓）。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* 实时系统时钟 */}
          <div className="px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-800 flex items-center gap-2 text-xs font-mono">
            <Clock size={13} className="text-cyan-400" />
            <span className="text-slate-400 font-sans text-[11px]">当前时间</span>
            <span className="text-white font-black">{formatPanoramaTime(nowTs)}</span>
          </div>

          <div className="px-2.5 py-1.5 rounded-xl bg-emerald-950/35 border border-emerald-500/40 flex items-center gap-1.5 text-[11px] font-bold text-emerald-300">
            <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
            <span>WEB 广播直推 ({activeWsChannelsCount} 通道在线)</span>
          </div>

          {onRetrySync && (
            <button
              type="button"
              onClick={onRetrySync}
              className="px-2.5 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[11px] font-bold text-slate-200 flex items-center gap-1 cursor-pointer"
              title="手动触发一次全量快照对账"
            >
              <RefreshCw size={12} /> 立即对账
            </button>
          )}
        </div>
      </div>

      {/* 快捷筛选条 + 老数据显隐控制栏 */}
      <div className="space-y-2 text-[11px]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-slate-400 font-bold mr-1">侦察兵筛选：</span>
            <button
              type="button"
              onClick={() => setScoutFilter('ALL')}
              className={`px-2.5 py-1 rounded-lg border font-bold cursor-pointer ${
                scoutFilter === 'ALL'
                  ? 'bg-cyan-600/25 border-cyan-400 text-cyan-200'
                  : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-white'
              }`}
            >
              全部展开 ({panorama.workingScoutsCount})
            </button>
            {panorama.scoutFilterOptions.map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setScoutFilter(opt.id)}
                className={`px-2.5 py-1 rounded-lg border font-bold cursor-pointer ${
                  scoutFilter === opt.id
                    ? 'bg-indigo-600/25 border-indigo-400 text-indigo-200'
                    : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-white'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1.5">
            <span className="text-slate-400 font-bold mr-1">平台：</span>
            {(['ALL', 'BINANCE', 'OKX'] as const).map((ex) => (
              <button
                key={ex}
                type="button"
                onClick={() => setExchangeFilter(ex)}
                className={`px-2.5 py-1 rounded-lg border font-bold cursor-pointer ${
                  exchangeFilter === ex
                    ? 'bg-slate-700 border-slate-500 text-white'
                    : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-white'
                }`}
              >
                {ex === 'ALL' ? '全部平台' : ex === 'BINANCE' ? '币安 Binance' : '欧易 OKX'}
              </button>
            ))}
          </div>
        </div>

        {/* 老数据显隐管理条（全局开关 + 按侦察兵开关 + 快捷恢复） */}
        <div className="px-3 py-2 rounded-xl bg-slate-950/75 border border-slate-800 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-slate-400 font-bold mr-1">老数据显隐控制：</span>
            <button
              type="button"
              onClick={() =>
                updateHistVisPrefs((prev) => ({
                  ...prev,
                  hideAllHistorical: !prev.hideAllHistorical,
                }))
              }
              className={`px-2.5 py-1 rounded-lg border font-bold inline-flex items-center gap-1 cursor-pointer ${
                histVisPrefs.hideAllHistorical
                  ? 'bg-amber-500/15 border-amber-400/50 text-amber-200'
                  : 'bg-slate-900 border-slate-700 text-slate-200 hover:border-slate-500'
              }`}
            >
              {histVisPrefs.hideAllHistorical ? <Eye size={11} /> : <EyeOff size={11} />}
              <span>
                {histVisPrefs.hideAllHistorical ? '显示全部老数据' : '隐藏全部老数据'}
              </span>
            </button>

            {panorama.scoutFilterOptions.map((opt) => {
              const isHiddenForScout =
                histVisPrefs?.hideAllHistorical || safeHiddenScoutIds.includes(opt.id);
              return (
                <button
                  key={`hist-toggle-${opt.id}`}
                  type="button"
                  disabled={histVisPrefs.hideAllHistorical}
                  onClick={() => handleToggleScoutHistorical(opt.id)}
                  className={`px-2 py-1 rounded-lg border text-[10.5px] font-bold inline-flex items-center gap-1 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                    isHiddenForScout
                      ? 'bg-slate-900/70 border-slate-700 text-slate-400'
                      : 'bg-slate-900 border-slate-700 text-cyan-200 hover:border-cyan-500/50'
                  }`}
                  title={`切换「${opt.label}」的老数据持仓显隐状态`}
                >
                  {isHiddenForScout ? <EyeOff size={10} /> : <Eye size={10} />}
                  <span>
                    {opt.label}：{isHiddenForScout ? '不显示老数据' : '显示老数据'}
                  </span>
                </button>
              );
            })}
          </div>

          {(hiddenHistoricalCount > 0 ||
            histVisPrefs?.hideAllHistorical ||
            safeHiddenScoutIds.length > 0 ||
            safeHiddenItemKeys.length > 0) && (
            <button
              type="button"
              onClick={handleRestoreAllHistorical}
              className="px-2.5 py-1 rounded-lg bg-cyan-600/20 hover:bg-cyan-600/35 border border-cyan-400/45 text-cyan-200 text-[10.5px] font-bold inline-flex items-center gap-1 cursor-pointer shrink-0"
            >
              <RotateCcw size={10} />
              <span>
                恢复显示全部老数据
                {hiddenHistoricalCount > 0 ? ` (当前隐藏 ${hiddenHistoricalCount} 条)` : ''}
              </span>
            </button>
          )}
        </div>
      </div>

      {panelFeedback && (
        <div
          className={`px-3 py-2 rounded-xl border flex items-center justify-between gap-2 text-xs ${
            panelFeedback.type === 'success'
              ? 'bg-emerald-950/40 border-emerald-500/45 text-emerald-200'
              : 'bg-rose-950/40 border-rose-500/45 text-rose-200'
          }`}
        >
          <span className="font-bold">{panelFeedback.text}</span>
          <button
            type="button"
            onClick={() => setPanelFeedback(null)}
            className="text-slate-400 hover:text-white cursor-pointer"
          >
            <X size={13} />
          </button>
        </div>
      )}

      {lastWsPulseEvent && (
        <div className="px-3 py-1.5 rounded-xl bg-cyan-950/30 border border-cyan-500/35 flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="flex items-center gap-2 min-w-0">
            <Radio size={13} className="text-cyan-400 animate-pulse shrink-0" />
            <span className="font-bold text-cyan-200">最新 WS 广播事件：</span>
            <span className="font-mono text-white font-bold">
              {lastWsPulseEvent.exchange === 'OKX' ? '欧易' : '币安'} · {lastWsPulseEvent.symbol}{' '}
              {lastWsPulseEvent.positionSide || ''}
            </span>
            <span className="text-slate-300 truncate">
              {lastWsPulseEvent.detail || lastWsPulseEvent.eventType}
            </span>
          </div>
          <span className="font-mono text-[10px] text-slate-400 shrink-0">
            {formatPanoramaTime(lastWsPulseEvent.timestamp)}
          </span>
        </div>
      )}

      {/* =================================================================== */}
      {/* 上半框：侦察兵模拟跟单 · 带单员公开持仓数据                             */}
      {/* =================================================================== */}
      <div className="rounded-2xl bg-emerald-950/15 border border-emerald-500/35 p-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="px-2.5 py-1 rounded-lg bg-emerald-500/20 border border-emerald-500/40 text-xs font-black text-emerald-200">
              上框 · 模拟跟单 · 带单员公开持仓数据
            </span>
            <span className="text-[11px] text-slate-300">
              仅展示「模拟跟单 (SIMULATION)」侦察兵及其沙盒仿真/追踪持仓，与下方实盘池严格隔离
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
            <span className="px-2 py-0.5 rounded bg-slate-950 border border-slate-800 text-slate-200">
              活跃仓位 <strong className="text-emerald-300">{upperItems.length}</strong> 笔
            </span>
            <span className="px-2 py-0.5 rounded bg-slate-950 border border-slate-800 text-slate-200">
              名义价值 <strong>{upperSummary.notional.toFixed(2)} U</strong>
            </span>
            <span
              className={`px-2 py-0.5 rounded bg-slate-950 border border-slate-800 font-bold ${
                upperSummary.pnlUsdt >= 0 ? 'text-emerald-300' : 'text-rose-300'
              }`}
            >
              合计浮盈 {upperSummary.pnlUsdt >= 0 ? '+' : ''}
              {upperSummary.pnlUsdt.toFixed(2)} U
            </span>
          </div>
        </div>

        <PanoramaPositionTable
          items={upperItems}
          nowTs={nowTs}
          emptyText={
            panorama.workingScoutsCount === 0
              ? '当前暂无处于「工作/监听中」的侦察兵，启动监听后将自动全量展开实时持仓数据。'
              : upperBaseFiltered.length > 0 && upperItems.length === 0
                ? '上框老数据当前已全部设为隐藏，可点击上方「恢复显示全部老数据」重新查看或手动开仓。'
                : '上框当前无正在持仓的模拟/公开带单合约（下方状态卡展示了各工作带单员监听状态）。'
          }
          onHideHistoricalItem={handleHideHistoricalItem}
          onOpenManualModal={handleOpenManualModal}
        />

        <TargetStatusStrip
          statuses={upperStatuses}
          onGoToInfraZone={onGoToInfraZone}
          onShowToast={onShowToast}
        />
      </div>

      {/* =================================================================== */}
      {/* 下半框：侦察兵 API 实盘跟单 · WEB 广播直推实时持仓                       */}
      {/* =================================================================== */}
      <div className="rounded-2xl bg-indigo-950/20 border border-indigo-500/40 p-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="px-2.5 py-1 rounded-lg bg-indigo-500/20 border border-indigo-500/40 text-xs font-black text-indigo-200 flex items-center gap-1.5">
              <Zap size={13} className="text-cyan-300" />
              下框 · API 实盘跟单 · WEB 广播直推实时持仓
            </span>
            <span className="text-[11px] text-slate-300">
              仅展示「实盘跟单 (LIVE)」侦察兵及执行主账号实盘槽位 / WebSocket 实时持仓，严禁模拟数据混入
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
            <span className="px-2 py-0.5 rounded bg-emerald-950/60 border border-emerald-500/40 text-emerald-300 font-bold">
              WS 直推 {lowerSummary.wsDirectCount}/{lowerItems.length}
            </span>
            <span className="px-2 py-0.5 rounded bg-slate-950 border border-slate-800 text-slate-200">
              名义价值 <strong>{lowerSummary.notional.toFixed(2)} U</strong>
            </span>
            <span
              className={`px-2 py-0.5 rounded bg-slate-950 border border-slate-800 font-bold ${
                lowerSummary.pnlUsdt >= 0 ? 'text-emerald-300' : 'text-rose-300'
              }`}
            >
              合计浮盈 {lowerSummary.pnlUsdt >= 0 ? '+' : ''}
              {lowerSummary.pnlUsdt.toFixed(2)} U
            </span>
          </div>
        </div>

        <PanoramaPositionTable
          items={lowerItems}
          nowTs={nowTs}
          emptyText={
            panorama.workingScoutsCount === 0
              ? '当前暂无已启用的 API 实盘 / 小号只读侦察兵，启用后 WebSocket 推流持仓将在此秒级自动刷新。'
              : lowerBaseFiltered.length > 0 && lowerItems.length === 0
                ? '下框老数据当前已全部设为隐藏，可点击上方「恢复显示全部老数据」重新查看或手动开仓。'
                : '下框当前无活跃 API 实盘/WS 直推持仓（一旦币安/欧易 WS 推回开仓或成交事件，将无需刷新立即呈现在此）。'
          }
          onHideHistoricalItem={handleHideHistoricalItem}
          onOpenManualModal={handleOpenManualModal}
        />

        <TargetStatusStrip
          statuses={lowerStatuses}
          onGoToInfraZone={onGoToInfraZone}
          onShowToast={onShowToast}
        />
      </div>

      {/* =================================================================== */}
      {/* 3 区老数据手动补开弹窗（支持正常开仓数量或手动设置 USDT / 币数量）        */}
      {/* =================================================================== */}
      {manualOpenTarget && (
        <div className="fixed inset-0 z-[120] bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-lg rounded-2xl bg-slate-900 border border-cyan-500/45 shadow-2xl overflow-hidden">
            <div className="px-5 py-3.5 bg-slate-950 border-b border-slate-800 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Play size={15} className="text-cyan-400" />
                <h4 className="text-sm font-black text-white">
                  3 区手动开仓 · {manualOpenTarget.symbol}{' '}
                  {manualOpenTarget.positionSide === 'LONG' ? '做多' : '做空'}
                </h4>
                {manualOpenTarget.isHistorical && (
                  <span className="px-1.5 py-0.5 rounded bg-slate-800 border border-slate-700 text-slate-300 text-[10px] font-bold">
                    老数据补开
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => setManualOpenTarget(null)}
                className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
              >
                <X size={15} />
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs">
              <div className="p-3 rounded-xl bg-slate-950/85 border border-slate-800 space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-slate-300 font-bold">
                    {manualOpenTarget.scoutDisplayLabel} · {manualOpenTarget.traderNickname}
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded text-[10px] font-black ${
                      manualOpenTarget.runMode === 'LIVE'
                        ? 'bg-rose-500/20 border border-rose-400/50 text-rose-200'
                        : 'bg-teal-500/20 border border-teal-400/50 text-teal-200'
                    }`}
                  >
                    {manualOpenTarget.runMode === 'LIVE'
                      ? '执行方式：主账号实盘下单'
                      : '执行方式：模拟跟单槽位（演练）'}
                  </span>
                </div>
                <div className="grid grid-cols-3 gap-2 font-mono text-[11px] pt-1">
                  <div>
                    <div className="text-slate-500 text-[10px]">带单开仓均价</div>
                    <div className="text-slate-200 font-bold">
                      {formatPanoramaPrice(manualOpenTarget.entryPrice)}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500 text-[10px]">当前实时现价</div>
                    <div className="text-cyan-300 font-black">
                      {formatPanoramaPrice(manualOpenTarget.livePrice)}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500 text-[10px]">价差偏离</div>
                    <div
                      className={`font-bold ${
                        Math.abs(manualOpenTarget.slippageVsEntryPct) > 1.5
                          ? 'text-amber-300'
                          : 'text-slate-200'
                      }`}
                    >
                      {manualOpenTarget.slippageVsEntryPct >= 0 ? '+' : ''}
                      {manualOpenTarget.slippageVsEntryPct.toFixed(2)}%
                    </div>
                  </div>
                </div>
                {(() => {
                  const openInfo = formatLeadOpenTimeCompact(
                    manualOpenTarget.openTime,
                    manualOpenTarget.openTimeSource,
                    nowTs
                  );
                  const isRealOpen = openInfo.source === 'LEAD_OPEN';
                  return (
                    <div
                      title={openInfo.title}
                      className="pt-1 border-t border-slate-800/70 flex items-center justify-between gap-2 text-[10.5px] font-mono text-slate-400"
                    >
                      <span className="font-sans text-slate-400">带单开仓时间</span>
                      <span
                        className={`inline-flex items-center gap-1 ${
                          isRealOpen ? 'text-cyan-200' : 'text-amber-200/90'
                        }`}
                      >
                        {openInfo.source !== 'UNKNOWN' && (
                          <span
                            className={`px-1 py-0.2 rounded text-[9px] font-sans font-bold border ${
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
                    </div>
                  );
                })()}
              </div>

              <div className="space-y-2">
                <div className="font-black text-slate-200">选择本次手动开仓数量方式</div>

                <button
                  type="button"
                  onClick={() => setManualQtyMode('NORMAL')}
                  className={`w-full p-3 rounded-xl border text-left transition-all cursor-pointer ${
                    manualQtyMode === 'NORMAL'
                      ? 'bg-cyan-500/15 border-cyan-400 text-white'
                      : 'bg-slate-950/75 border-slate-800 text-slate-400 hover:border-slate-600'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-black text-xs">1. 正常开仓数量（按侦察兵默认设置）</span>
                    <span className="px-1.5 py-0.5 rounded bg-cyan-500/20 text-cyan-200 text-[10px] font-mono font-bold">
                      约 {manualOpenTarget.recommendedNormalNotionalUsdt.toFixed(2)} U
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-400 mt-1 font-mono">
                    预计折算张数：{formatPanoramaQty(manualOpenTarget.recommendedNormalQty)}{' '}
                    {manualOpenTarget.symbol.replace(/USDT$/, '')}（
                    {manualOpenTarget.sizingModeEffective === 'PROPORTIONAL'
                      ? `按比例 ${manualOpenTarget.sizeRatioEffective}x · 单笔上限 ${manualOpenTarget.maxTotalCapitalUsdtEffective}U`
                      : `固定名义 ${manualOpenTarget.fixedMarginUsdtEffective}U`}
                    ）
                  </div>
                </button>

                <div
                  className={`p-3 rounded-xl border transition-all space-y-2.5 ${
                    manualQtyMode !== 'NORMAL'
                      ? 'bg-indigo-500/15 border-indigo-400 text-white'
                      : 'bg-slate-950/75 border-slate-800 text-slate-400'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() =>
                      setManualQtyMode(manualCustomUnit === 'QTY' ? 'CUSTOM_QTY' : 'CUSTOM_USDT')
                    }
                    className="w-full text-left flex items-center justify-between gap-2 cursor-pointer"
                  >
                    <span className="font-black text-xs">2. 手动设置数量（自定义金额或币数量）</span>
                    <span className="text-[10px] text-indigo-300 font-bold">可按 U 或币数指定</span>
                  </button>

                  {manualQtyMode !== 'NORMAL' && (
                    <div className="space-y-2 pt-1">
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setManualCustomUnit('USDT');
                            setManualQtyMode('CUSTOM_USDT');
                          }}
                          className={`px-2.5 py-1 rounded-lg border text-[11px] font-bold cursor-pointer ${
                            manualCustomUnit === 'USDT'
                              ? 'bg-indigo-600/35 border-indigo-400 text-white'
                              : 'bg-slate-900 border-slate-700 text-slate-400'
                          }`}
                        >
                          按 USDT 价值
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setManualCustomUnit('QTY');
                            setManualQtyMode('CUSTOM_QTY');
                          }}
                          className={`px-2.5 py-1 rounded-lg border text-[11px] font-bold cursor-pointer ${
                            manualCustomUnit === 'QTY'
                              ? 'bg-indigo-600/35 border-indigo-400 text-white'
                              : 'bg-slate-900 border-slate-700 text-slate-400'
                          }`}
                        >
                          按币数量 ({manualOpenTarget.symbol.replace(/USDT$/, '')})
                        </button>
                      </div>

                      <div className="flex items-center gap-2">
                        <input
                          type="number"
                          min={manualCustomUnit === 'USDT' ? 5 : 0.0001}
                          step={manualCustomUnit === 'USDT' ? 5 : 0.01}
                          value={manualCustomInput}
                          onChange={(e) => setManualCustomInput(e.target.value)}
                          className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-white font-bold"
                          placeholder={manualCustomUnit === 'USDT' ? '输入开仓 USDT 金额' : '输入开仓币数量'}
                        />
                        <span className="font-mono text-slate-300 shrink-0">
                          {manualCustomUnit === 'USDT'
                            ? 'USDT'
                            : manualOpenTarget.symbol.replace(/USDT$/, '')}
                        </span>
                      </div>

                      {manualOpenTarget.livePrice > 0 && Number(manualCustomInput) > 0 && (
                        <div className="text-[10.5px] font-mono text-cyan-200">
                          {manualCustomUnit === 'USDT'
                            ? `≈ ${formatPanoramaQty(
                                Number(manualCustomInput) / manualOpenTarget.livePrice
                              )} ${manualOpenTarget.symbol.replace(/USDT$/, '')}`
                            : `≈ ${(Number(manualCustomInput) * manualOpenTarget.livePrice).toFixed(
                                2
                              )} USDT`}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>

              <div className="p-2.5 rounded-xl bg-emerald-950/35 border border-emerald-500/35 text-[11px] text-emerald-200 flex items-start gap-2">
                <ShieldCheck size={14} className="text-emerald-300 shrink-0 mt-0.5" />
                <div>
                  开仓后默认自动跟随带单员减仓 / 平仓同步平仓，同时保留系统防爆仓移交与独立风控机制。
                </div>
              </div>

              {manualOpenError && (
                <div className="p-2.5 rounded-xl bg-rose-950/50 border border-rose-500/45 text-[11px] text-rose-200 font-bold">
                  {manualOpenError}
                </div>
              )}
            </div>

            <div className="px-5 py-3.5 bg-slate-950 border-t border-slate-800 flex items-center justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setManualOpenTarget(null)}
                className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-bold text-slate-200 cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                disabled={isSubmittingManualOpen}
                onClick={() => void handleConfirmManualOpen()}
                className="px-4 py-2 rounded-xl bg-gradient-to-r from-cyan-600 to-indigo-600 hover:from-cyan-500 hover:to-indigo-500 disabled:opacity-50 text-xs font-black text-white flex items-center gap-1.5 cursor-pointer"
              >
                <Play size={12} />
                <span>{isSubmittingManualOpen ? '正在下单...' : '确认手动开仓'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
