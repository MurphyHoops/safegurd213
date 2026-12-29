import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Radio,
  RefreshCw,
  Wifi,
  WifiOff,
  Zap,
} from 'lucide-react';
import { dualExchangeWsClient } from '../../src/realtime/dualExchangeWsClient';
import type {
  DualExchangeWsDiagnosticsSnapshot,
  UnifiedRealtimeEvent,
  WsChannelConnectionStatus,
  WsChannelDiagnostic,
} from '../../src/realtime/realtimeWsTypes';
import { scoutRealtimeEventBus } from '../../src/realtime/scoutRealtimeEventBus';
import { OkxWhitelistIpAlert } from './OkxWhitelistIpAlert';
import { isOkxIpWhitelistError } from '../../utils/okxIpWhitelist';

export function useDualExchangeWsDiagnostics(): DualExchangeWsDiagnosticsSnapshot {
  const [snapshot, setSnapshot] = useState<DualExchangeWsDiagnosticsSnapshot>(() =>
    scoutRealtimeEventBus.getSnapshot()
  );

  useEffect(() => {
    const unsub = scoutRealtimeEventBus.subscribeDiagnostics((next) => {
      setSnapshot(next);
    });
    return unsub;
  }, []);

  return snapshot;
}

function formatShortTime(ts?: number): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return '--';
  try {
    return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
  } catch {
    return '--';
  }
}

export function getWsStatusMeta(status: WsChannelConnectionStatus): {
  badgeText: string;
  dotClass: string;
  pillClass: string;
} {
  switch (status) {
    case 'CONNECTED':
      return {
        badgeText: '已连接',
        dotClass: 'bg-emerald-400 animate-pulse',
        pillClass: 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300',
      };
    case 'CONNECTING':
      return {
        badgeText: '连接中',
        dotClass: 'bg-cyan-400 animate-pulse',
        pillClass: 'bg-cyan-500/15 border-cyan-500/40 text-cyan-300',
      };
    case 'RECONNECTING':
      return {
        badgeText: '重连中',
        dotClass: 'bg-amber-400 animate-pulse',
        pillClass: 'bg-amber-500/15 border-amber-500/40 text-amber-300',
      };
    case 'REST_FALLBACK':
      return {
        badgeText: 'REST 兜底',
        dotClass: 'bg-amber-400',
        pillClass: 'bg-amber-500/15 border-amber-500/40 text-amber-300',
      };
    case 'AUTH_ERROR':
      return {
        badgeText: '连接异常',
        dotClass: 'bg-rose-400',
        pillClass: 'bg-rose-500/15 border-rose-500/40 text-rose-300',
      };
    default:
      return {
        badgeText: '未连接',
        dotClass: 'bg-slate-500',
        pillClass: 'bg-slate-800/80 border-slate-700 text-slate-400',
      };
  }
}

function getEventTypeBadge(eventType: UnifiedRealtimeEvent['eventType']): {
  label: string;
  cls: string;
} {
  switch (eventType) {
    case 'OPEN':
      return { label: '开仓', cls: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40' };
    case 'ADD':
      return { label: '加仓', cls: 'bg-cyan-500/20 text-cyan-300 border-cyan-500/40' };
    case 'REDUCE':
      return { label: '减仓', cls: 'bg-amber-500/20 text-amber-300 border-amber-500/40' };
    case 'CLOSE':
      return { label: '平仓', cls: 'bg-rose-500/20 text-rose-300 border-rose-500/40' };
    case 'FILL':
      return { label: '成交', cls: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/40' };
    case 'ORDER_UPDATE':
      return { label: '委托', cls: 'bg-slate-700/60 text-slate-200 border-slate-600' };
    case 'RECONNECT_RECONCILE':
      return { label: '重连对齐', cls: 'bg-teal-500/20 text-teal-300 border-teal-500/40' };
    default:
      return { label: eventType, cls: 'bg-slate-800 text-slate-300 border-slate-700' };
  }
}

export interface MainAccountWsMiniBadgeProps {
  exchange: 'BINANCE' | 'OKX';
}

export const MainAccountWsMiniBadge: React.FC<MainAccountWsMiniBadgeProps> = ({ exchange }) => {
  const snapshot = useDualExchangeWsDiagnostics();
  const channel = (Array.isArray(snapshot?.channels) ? snapshot.channels : []).find(
    (c) => c && c.accountRole === 'MAIN_ACCOUNT' && c.exchange === exchange
  );
  const status: WsChannelConnectionStatus = channel?.status || 'DISCONNECTED';
  const meta = getWsStatusMeta(status);

  return (
    <span
      title={channel?.errorDetail || channel?.statusText || '双所主账户实时 WebSocket 推送通道'}
      className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-lg border text-[10px] font-bold whitespace-nowrap ${meta.pillClass}`}
    >
      <span className={`w-1.5 h-1.5 rounded-full ${meta.dotClass}`} />
      <span>WS: {meta.badgeText}</span>
      {channel?.lastEventAt ? (
        <span className="font-mono text-[9px] opacity-85">
          · 推流 {formatShortTime(channel.lastEventAt)}
        </span>
      ) : null}
    </span>
  );
};

export interface DualExchangeWsDiagnosticsBarProps {
  title?: string;
  defaultExpanded?: boolean;
  showEventsFeed?: boolean;
  focusScoutId?: string;
  onRetryBackendSync?: () => void;
}

export const DualExchangeWsDiagnosticsBar: React.FC<DualExchangeWsDiagnosticsBarProps> = ({
  title = '双所全覆盖实时 WebSocket 通道监控（主账号 + 跟单号 · 币安 / 欧易）',
  defaultExpanded = false,
  showEventsFeed = true,
  focusScoutId,
  onRetryBackendSync,
}) => {
  const snapshot = useDualExchangeWsDiagnostics();
  const [expanded, setExpanded] = useState<boolean>(defaultExpanded);
  const [reconnectingKey, setReconnectingKey] = useState<string | null>(null);

  const safeChannels = useMemo(
    () => (Array.isArray(snapshot?.channels) ? snapshot.channels : []),
    [snapshot?.channels]
  );
  const safeRecentEvents = useMemo(
    () => (Array.isArray(snapshot?.recentEvents) ? snapshot.recentEvents : []),
    [snapshot?.recentEvents]
  );

  const mainChannels = useMemo(
    () => safeChannels.filter((c) => c && c.accountRole === 'MAIN_ACCOUNT'),
    [safeChannels]
  );

  const scoutChannels = useMemo(() => {
    const list = safeChannels.filter((c) => c && c.accountRole === 'SCOUT');
    if (!focusScoutId) return list;
    return [...list].sort((a, b) => {
      const aMatch = a.scoutId === focusScoutId || a.parentScoutId === focusScoutId ? 0 : 1;
      const bMatch = b.scoutId === focusScoutId || b.parentScoutId === focusScoutId ? 0 : 1;
      return aMatch - bMatch;
    });
  }, [safeChannels, focusScoutId]);

  const connectedCount = safeChannels.filter((c) => c?.status === 'CONNECTED').length;
  const fallbackOrRetryCount = safeChannels.filter(
    (c) => c?.status === 'RECONNECTING' || c?.status === 'REST_FALLBACK'
  ).length;
  const errorCount = safeChannels.filter((c) => c?.status === 'AUTH_ERROR').length;

  const handleReconnect = (ch: WsChannelDiagnostic) => {
    setReconnectingKey(ch.channelKey);
    dualExchangeWsClient.reconnectChannel(ch.channelKey);
    if (ch.transportSource === 'BACKEND_PROXY_WS' || ch.transportSource === 'HYBRID') {
      onRetryBackendSync?.();
    }
    window.setTimeout(() => {
      setReconnectingKey((cur) => (cur === ch.channelKey ? null : cur));
    }, 900);
  };

  const handleReconnectAll = () => {
    setReconnectingKey('ALL');
    dualExchangeWsClient.reconnectAll();
    onRetryBackendSync?.();
    window.setTimeout(() => {
      setReconnectingKey((cur) => (cur === 'ALL' ? null : cur));
    }, 1000);
  };

  const bnMain = mainChannels.find((c) => c.exchange === 'BINANCE');
  const okxMain = mainChannels.find((c) => c.exchange === 'OKX');

  return (
    <div className="rounded-xl bg-slate-900/90 border border-cyan-500/30 p-3.5 space-y-3 text-xs">
      {/* 顶部摘要栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="inline-flex items-center gap-1.5 font-black text-cyan-200">
            <Radio size={14} className="text-cyan-400 shrink-0" />
            <span>{title}</span>
          </span>

          <span className="px-2 py-0.5 rounded-lg bg-slate-950 border border-slate-800 font-mono text-[11px] text-emerald-300 font-bold">
            在线 {connectedCount}/{safeChannels.length}
          </span>

          {fallbackOrRetryCount > 0 && (
            <span className="px-2 py-0.5 rounded-lg bg-amber-500/15 border border-amber-500/40 font-mono text-[11px] text-amber-300 font-bold">
              REST 兜底/重连 {fallbackOrRetryCount}
            </span>
          )}

          {errorCount > 0 && (
            <span className="px-2 py-0.5 rounded-lg bg-rose-500/15 border border-rose-500/40 font-mono text-[11px] text-rose-300 font-bold">
              异常 {errorCount}
            </span>
          )}

          {bnMain && (
            <span
              className={`px-2 py-0.5 rounded-lg border text-[10px] font-bold ${
                getWsStatusMeta(bnMain.status).pillClass
              }`}
            >
              主·币安 {getWsStatusMeta(bnMain.status).badgeText}
            </span>
          )}
          {okxMain && (
            <span
              className={`px-2 py-0.5 rounded-lg border text-[10px] font-bold ${
                getWsStatusMeta(okxMain.status).pillClass
              }`}
            >
              主·欧易 {getWsStatusMeta(okxMain.status).badgeText}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleReconnectAll}
            className="px-2.5 py-1 rounded-lg bg-cyan-600/25 hover:bg-cyan-600/40 border border-cyan-500/45 text-cyan-200 font-bold flex items-center gap-1 cursor-pointer text-[11px]"
            title="立即重连所有已启用的主账号与跟单号 WebSocket 通道"
          >
            <RefreshCw
              size={11}
              className={reconnectingKey === 'ALL' ? 'animate-spin' : ''}
            />
            全部重连
          </button>

          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 font-bold flex items-center gap-1 cursor-pointer text-[11px]"
          >
            {expanded ? (
              <>
                收起明细 <ChevronUp size={12} />
              </>
            ) : (
              <>
                展开通道明细 ({safeChannels.length}) <ChevronDown size={12} />
              </>
            )}
          </button>
        </div>
      </div>

      {/* 展开后的双所全覆盖通道矩阵 */}
      {expanded && (
        <div className="space-y-3 pt-1 border-t border-slate-800/80">
          {/* 1. 主账号双所通道 */}
          <div className="space-y-1.5">
            <div className="text-[11px] font-bold text-slate-400 flex items-center gap-1.5">
              <Zap size={12} className="text-amber-400" />
              <span>执行主账号实时推送通道（币安 UserData Stream + 欧易 Private WS）</span>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
              {(['BINANCE', 'OKX'] as const).map((ex) => {
                const ch = mainChannels.find((c) => c.exchange === ex);
                const meta = getWsStatusMeta(ch?.status || 'DISCONNECTED');
                return (
                  <div
                    key={`MAIN_${ex}`}
                    className="p-3 rounded-xl bg-slate-950/90 border border-slate-800 space-y-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="font-black text-white">
                          {ex === 'BINANCE' ? '🟡 主账号 · 币安 Binance' : '⚫ 主账号 · 欧易 OKX'}
                        </span>
                        {ch?.simulated && (
                          <span className="px-1.5 py-0.5 rounded bg-sky-500/15 border border-sky-500/35 text-[10px] text-sky-300 font-bold">
                            模拟盘
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5">
                        <span
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-lg border text-[10px] font-bold ${meta.pillClass}`}
                        >
                          <span className={`w-1.5 h-1.5 rounded-full ${meta.dotClass}`} />
                          {meta.badgeText}
                        </span>
                        {ch && ch.status !== 'DISCONNECTED' && (
                          <button
                            type="button"
                            onClick={() => handleReconnect(ch)}
                            className="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 text-[10px] font-bold flex items-center gap-1 cursor-pointer"
                          >
                            <RefreshCw
                              size={10}
                              className={reconnectingKey === ch.channelKey ? 'animate-spin' : ''}
                            />
                            重连
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="text-[11px] text-slate-300">
                      {ch?.statusText || '⚪ 未启用或未配置 API 密钥'}
                    </div>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] font-mono text-slate-400">
                      <span>
                        订阅频道：{ch?.subscribedChannels?.join(', ') || '--'}
                      </span>
                      <span>心跳：{formatShortTime(ch?.lastHeartbeatAt)}</span>
                      <span>最新推送：{formatShortTime(ch?.lastEventAt)}</span>
                      {typeof ch?.availableUsdt === 'number' && Number.isFinite(ch.availableUsdt) && (
                        <span className="text-emerald-300">
                          可用：{ch.availableUsdt.toFixed(2)} U
                        </span>
                      )}
                      {ch && ch.reconnectAttempts > 0 && (
                        <span className="text-amber-300">重连次数：{ch.reconnectAttempts}</span>
                      )}
                    </div>

                    {ch?.errorDetail && (
                      <div className="space-y-1">
                        <div className="px-2.5 py-1 rounded bg-rose-950/45 border border-rose-500/35 text-[10px] text-rose-300 flex items-start gap-1.5">
                          <AlertTriangle size={11} className="shrink-0 mt-0.5" />
                          <span
                            className={isOkxIpWhitelistError(undefined, ch.errorDetail) ? 'break-words' : 'truncate'}
                            title={ch.errorDetail}
                          >
                            {ch.errorDetail}
                          </span>
                        </div>
                        <OkxWhitelistIpAlert variant="compact" errorText={ch.errorDetail} />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* 2. 跟单号（侦察兵 1~N）通道矩阵 */}
          <div className="space-y-1.5">
            <div className="text-[11px] font-bold text-slate-400 flex items-center gap-1.5">
              <Wifi size={12} className="text-emerald-400" />
              <span>跟单号（侦察兵）实时采集通道（覆盖币安 & 欧易所有启停路数）</span>
            </div>

            {scoutChannels.length === 0 ? (
              <div className="p-3 rounded-xl bg-slate-950/70 border border-slate-800 text-center text-[11px] text-slate-500">
                暂无已编制的侦察兵跟单通道
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                {scoutChannels.map((ch) => {
                  const meta = getWsStatusMeta(ch.status);
                  const isFocused =
                    Boolean(focusScoutId) &&
                    (ch.scoutId === focusScoutId || ch.parentScoutId === focusScoutId);
                  return (
                    <div
                      key={ch.channelKey}
                      className={`p-2.5 rounded-xl border space-y-1.5 ${
                        isFocused
                          ? 'bg-indigo-950/35 border-indigo-500/45'
                          : 'bg-slate-950/85 border-slate-800'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span
                            className={`px-1.5 py-0.5 rounded text-[10px] font-bold shrink-0 ${
                              ch.exchange === 'OKX'
                                ? 'bg-sky-500/15 text-sky-300'
                                : 'bg-amber-500/15 text-amber-300'
                            }`}
                          >
                            {ch.exchange === 'OKX' ? '欧易' : '币安'}
                          </span>
                          <span className="font-bold text-white truncate">{ch.label}</span>
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          <span
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-lg border text-[10px] font-bold ${meta.pillClass}`}
                          >
                            <span className={`w-1.5 h-1.5 rounded-full ${meta.dotClass}`} />
                            {meta.badgeText}
                          </span>
                          {ch.connectionMode === 'WS_PRIVATE' && ch.status !== 'DISCONNECTED' && (
                            <button
                              type="button"
                              onClick={() => handleReconnect(ch)}
                              className="px-1.5 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 text-[10px] font-bold cursor-pointer"
                              title="重连该侦察兵 WS 通道"
                            >
                              <RefreshCw
                                size={10}
                                className={reconnectingKey === ch.channelKey ? 'animate-spin' : ''}
                              />
                            </button>
                          )}
                        </div>
                      </div>

                      <div className="text-[10px] text-slate-300 flex flex-wrap items-center justify-between gap-2">
                        <span>{ch.statusText}</span>
                        <span className="font-mono text-slate-400">
                          {ch.connectionMode === 'PUBLIC_DIRECT'
                            ? '公域直连'
                            : ch.transportSource === 'HYBRID'
                              ? '浏览器+服务端双路WS'
                              : ch.transportSource === 'DIRECT_BROWSER_WS'
                                ? '浏览器直连WS'
                                : '服务端代理WS'}
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[10px] font-mono text-slate-400">
                        <span>
                          频道：
                          {(Array.isArray(ch?.subscribedChannels)
                            ? ch.subscribedChannels.join(', ')
                            : '') || '--'}
                        </span>
                        <span>心跳：{formatShortTime(ch.lastHeartbeatAt)}</span>
                        <span>推流：{formatShortTime(ch.lastEventAt)}</span>
                        {ch.balanceError ? (
                          <span className="text-rose-300" title={ch.balanceError}>
                            ⚠️ 余额未获取
                          </span>
                        ) : (
                          (typeof ch.availableUsdt === 'number' && Number.isFinite(ch.availableUsdt)) ||
                          (typeof ch.totalWalletUsdt === 'number' && Number.isFinite(ch.totalWalletUsdt)) ||
                          (typeof ch.fundingUsdt === 'number' && Number.isFinite(ch.fundingUsdt)) ? (
                            <span className="text-emerald-300">
                              可用：{typeof ch.availableUsdt === 'number' ? ch.availableUsdt.toFixed(2) : '--'} U
                              {typeof ch.totalWalletUsdt === 'number' &&
                              Number.isFinite(ch.totalWalletUsdt) &&
                              ch.totalWalletUsdt > (ch.availableUsdt ?? 0)
                                ? ` / 权益 ${ch.totalWalletUsdt.toFixed(2)} U`
                                : ''}
                              {typeof ch.fundingUsdt === 'number' && ch.fundingUsdt > 0
                                ? ` / 资金 ${ch.fundingUsdt.toFixed(2)} U`
                                : ''}
                              {typeof ch.usedMarginUsdt === 'number' && ch.usedMarginUsdt > 0
                                ? ` / 占用 ${ch.usedMarginUsdt.toFixed(2)} U`
                                : ''}
                            </span>
                          ) : null
                        )}
                      </div>

                      {ch.errorDetail && (
                        <div className="space-y-1">
                          <div
                            className={`text-[10px] text-rose-300 ${
                              isOkxIpWhitelistError(undefined, ch.errorDetail) ? 'break-words' : 'truncate'
                            }`}
                            title={ch.errorDetail}
                          >
                            ⚠️ {ch.errorDetail}
                          </div>
                          <OkxWhitelistIpAlert variant="compact" errorText={ch.errorDetail} />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* 3. 实时事件推送流水（开仓 / 成交 / 减平仓秒级日志） */}
          {showEventsFeed && (
            <div className="space-y-1.5">
              <div className="text-[11px] font-bold text-slate-400 flex items-center justify-between">
                <span className="flex items-center gap-1.5">
                  <Activity size={12} className="text-cyan-400" />
                  <span>双所标准化实时事件流（最近 {safeRecentEvents.length} 条）</span>
                </span>
                <span className="font-mono text-[10px] text-slate-500">
                  去重 + 秒级直推事件总线
                </span>
              </div>
              {safeRecentEvents.length === 0 ? (
                <div className="p-2.5 rounded-lg bg-slate-950/70 border border-slate-800 text-center text-[11px] text-slate-500 flex items-center justify-center gap-1.5">
                  {connectedCount > 0 ? (
                    <>
                      <CheckCircle2 size={12} className="text-emerald-400" />
                      <span>WebSocket 通道在线，等待开仓/成交/平仓实时事件推送...</span>
                    </>
                  ) : (
                    <>
                      <WifiOff size={12} className="text-slate-500" />
                      <span>暂无实时推送事件（启用主账号或小号只读 WS 后将在此秒级呈现）</span>
                    </>
                  )}
                </div>
              ) : (
                <div className="max-h-40 overflow-y-auto space-y-1 custom-scrollbar">
                  {safeRecentEvents.slice(0, 20).map((evt) => {
                    const badge = getEventTypeBadge(evt.eventType);
                    return (
                      <div
                        key={evt.eventId}
                        className="px-2.5 py-1.5 rounded-lg bg-slate-950/90 border border-slate-800/80 flex flex-wrap items-center gap-2 text-[10px] font-mono"
                      >
                        <span className="text-slate-500 shrink-0">
                          {formatShortTime(evt.timestamp)}
                        </span>
                        <span
                          className={`px-1.5 py-0.2 rounded font-sans font-bold shrink-0 ${
                            evt.accountRole === 'MAIN_ACCOUNT'
                              ? 'bg-indigo-500/20 text-indigo-300'
                              : 'bg-cyan-500/15 text-cyan-300'
                          }`}
                        >
                          {evt.accountRole === 'MAIN_ACCOUNT'
                            ? '主账号'
                            : evt.scoutLabel || '跟单号'}
                        </span>
                        <span
                          className={`px-1.5 py-0.2 rounded font-sans font-bold shrink-0 ${
                            evt.exchange === 'OKX'
                              ? 'bg-sky-500/15 text-sky-300'
                              : 'bg-amber-500/15 text-amber-300'
                          }`}
                        >
                          {evt.exchange === 'OKX' ? '欧易' : '币安'}
                        </span>
                        <span className={`px-1.5 py-0.2 rounded border font-sans font-bold shrink-0 ${badge.cls}`}>
                          {badge.label}
                        </span>
                        <span className="text-white font-bold shrink-0">
                          {evt.symbol}
                          {evt.positionSide ? ` ${evt.positionSide}` : ''}
                        </span>
                        <span className="text-slate-300 font-sans truncate flex-1">
                          {evt.detail || `${evt.channel} (${evt.source})`}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
