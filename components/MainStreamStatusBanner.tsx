import React, { useEffect, useRef, useState } from 'react';
import { RefreshCw, Radio, AlertTriangle, Copy, Check, Globe } from 'lucide-react';
import { AppSettings } from '../types';
import { scoutRealtimeEventBus } from '../src/realtime/scoutRealtimeEventBus';
import { dualExchangeWsClient } from '../src/realtime/dualExchangeWsClient';
import type { WsChannelDiagnostic } from '../src/realtime/realtimeWsTypes';
import {
  copyTextToClipboard,
  extractBinanceRequestIp,
  isBinance2015AuthError,
} from '../utils/binanceIpWhitelist';

interface Props {
  settings: AppSettings;
}

const formatClockTime = (ts?: number): string => {
  if (!ts || !Number.isFinite(ts)) return '--';
  const d = new Date(ts);
  return d.toLocaleTimeString('zh-CN', { hour12: false });
};

export const MainStreamStatusBanner: React.FC<Props> = ({ settings }) => {
  const [channels, setChannels] = useState<WsChannelDiagnostic[]>(() => {
    const rawChannels = scoutRealtimeEventBus.getSnapshot()?.channels;
    return Array.isArray(rawChannels)
      ? rawChannels.filter((c) => c && c.accountRole === 'MAIN_ACCOUNT')
      : [];
  });
  const [syncingExchange, setSyncingExchange] = useState<'BINANCE' | 'OKX' | null>(null);
  const [copiedIp, setCopiedIp] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const unsub = scoutRealtimeEventBus.subscribeDiagnostics((snap) => {
      const rawChannels = snap?.channels;
      setChannels(
        Array.isArray(rawChannels)
          ? rawChannels.filter((c) => c && c.accountRole === 'MAIN_ACCOUNT')
          : []
      );
    });
    return () => {
      unsub();
      if (copyTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const hasBinance = Boolean(settings.system.realTrading && settings.system.binanceApiKey?.trim());
  const hasOkx = Boolean(
    (settings.system.realTrading || settings.system.okxSimulated) &&
      settings.system.okxApiKey?.trim() &&
      settings.system.okxApiSecret?.trim() &&
      settings.system.okxPassphrase?.trim()
  );

  if (!hasBinance && !hasOkx) return null;

  const visibleItems: Array<{
    exchange: 'BINANCE' | 'OKX';
    title: string;
    channelKey: string;
    diag?: WsChannelDiagnostic;
  }> = [];

  if (hasBinance) {
    visibleItems.push({
      exchange: 'BINANCE',
      title: '币安主账号',
      channelKey: 'MAIN::BINANCE',
      diag: channels.find((c) => c.channelKey === 'MAIN::BINANCE'),
    });
  }
  if (hasOkx) {
    visibleItems.push({
      exchange: 'OKX',
      title: settings.system.okxSimulated ? '欧易主账号(模拟)' : '欧易主账号',
      channelKey: 'MAIN::OKX',
      diag: channels.find((c) => c.channelKey === 'MAIN::OKX'),
    });
  }

  const handleForceRefresh = async (exchange: 'BINANCE' | 'OKX') => {
    setSyncingExchange(exchange);
    try {
      if (exchange === 'BINANCE') {
        await (window as any).triggerApiSync?.(true);
      } else {
        await (window as any).triggerOkxSync?.(true);
      }
    } catch {
      // ignore manual refresh error
    } finally {
      window.setTimeout(() => setSyncingExchange((cur) => (cur === exchange ? null : cur)), 400);
    }
  };

  const handleCopyIp = async (ip: string) => {
    const ok = await copyTextToClipboard(ip);
    if (!ok) return;
    setCopiedIp(ip);
    if (copyTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(copyTimerRef.current);
    }
    if (typeof window !== 'undefined') {
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedIp(null);
      }, 2500);
    }
  };

  return (
    <div className="bg-slate-900/90 border border-slate-700/80 rounded-lg px-3 py-1.5 flex flex-wrap items-start justify-between gap-2 text-xs">
      <div className="flex flex-wrap items-start gap-3 w-full">
        <span className="inline-flex items-center gap-1.5 text-slate-300 font-medium py-1 shrink-0">
          <Radio className="w-3.5 h-3.5 text-cyan-400" />
          主账号实时通道
        </span>

        <div className="flex flex-wrap items-start gap-2.5 flex-1 min-w-0">
          {visibleItems.map((item) => {
            const st = item.diag?.status || 'CONNECTING';
            const isConnected = st === 'CONNECTED';
            const isError = st === 'AUTH_ERROR';
            const badgeCls = isConnected
              ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
              : isError
                ? 'bg-rose-500/15 text-rose-300 border-rose-500/40'
                : 'bg-amber-500/15 text-amber-300 border-amber-500/40';
            const latestTs = item.diag?.lastEventAt || item.diag?.lastHeartbeatAt;
            const errDetail = item.diag?.errorDetail || '';
            const isBn2015 =
              item.exchange === 'BINANCE' &&
              !isConnected &&
              (isBinance2015AuthError(item.diag?.errorCode, errDetail) || Boolean(item.diag?.requestIp));
            const extractedReqIp =
              item.diag?.requestIp || extractBinanceRequestIp(errDetail) || null;
            const fallbackEgressIp = item.diag?.expectedEgressIp || null;
            const copyableIp = extractedReqIp || fallbackEgressIp;
            const hasIpMismatch = Boolean(
              extractedReqIp && fallbackEgressIp && extractedReqIp !== fallbackEgressIp
            );

            return (
              <div
                key={item.channelKey}
                className="flex flex-col gap-1.5 bg-slate-800/80 border border-slate-700/70 rounded px-2.5 py-1.5 max-w-full"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-slate-200 font-semibold">{item.title}</span>
                  <span className={`px-1.5 py-0.5 rounded border font-medium ${badgeCls}`}>
                    {item.diag?.statusText || '🟡 正在建立实时流...'}
                  </span>
                  {latestTs ? (
                    <span className="text-[11px] text-slate-400">
                      推送 {formatClockTime(latestTs)}
                    </span>
                  ) : null}

                  <div className="flex items-center gap-1 ml-1">
                    <button
                      type="button"
                      onClick={() => dualExchangeWsClient.reconnectChannel(item.channelKey)}
                      className="px-2 py-0.5 rounded bg-slate-700 hover:bg-slate-600 text-slate-200 border border-slate-600 transition-colors"
                      title="清除错误锁并强制重连私有 WebSocket 通道"
                    >
                      重连WS
                    </button>
                    <button
                      type="button"
                      disabled={syncingExchange === item.exchange}
                      onClick={() => handleForceRefresh(item.exchange)}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-cyan-600/25 hover:bg-cyan-600/40 text-cyan-200 border border-cyan-500/40 transition-colors disabled:opacity-60"
                      title="穿透缓存立即从交易所 REST 拉取最新持仓与余额"
                    >
                      <RefreshCw
                        className={`w-3 h-3 ${syncingExchange === item.exchange ? 'animate-spin' : ''}`}
                      />
                      立即同步
                    </button>
                  </div>
                </div>

                {!isConnected && (errDetail || isBn2015) ? (
                  isBn2015 ? (
                    <div className="rounded border border-rose-500/40 bg-rose-950/35 px-2.5 py-2 text-[11px] text-rose-200 space-y-1.5">
                      <div className="flex items-start gap-1.5 break-all whitespace-normal leading-relaxed">
                        <AlertTriangle className="w-3.5 h-3.5 text-rose-400 shrink-0 mt-0.5" />
                        <span>{errDetail || 'listenKey 获取失败 [-2015]'}</span>
                      </div>

                      {copyableIp ? (
                        <div className="flex flex-wrap items-center gap-2 pt-0.5">
                          <span className="inline-flex items-center gap-1 text-amber-300 font-semibold">
                            <Globe className="w-3.5 h-3.5" />
                            {extractedReqIp ? '币安返回的 request ip：' : '当前探测出口 IP：'}
                          </span>
                          <code className="px-1.5 py-0.5 rounded bg-slate-950 border border-amber-500/40 font-mono font-bold text-amber-200 select-all">
                            {copyableIp}
                          </code>
                          <button
                            type="button"
                            onClick={() => void handleCopyIp(copyableIp)}
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border font-semibold transition-colors ${
                              copiedIp === copyableIp
                                ? 'bg-emerald-500/25 border-emerald-400/60 text-emerald-200'
                                : 'bg-amber-500/20 hover:bg-amber-500/35 border-amber-400/60 text-amber-100'
                            }`}
                          >
                            {copiedIp === copyableIp ? (
                              <>
                                <Check className="w-3 h-3" />
                                已复制 IP
                              </>
                            ) : (
                              <>
                                <Copy className="w-3 h-3" />
                                一键复制 IP
                              </>
                            )}
                          </button>
                          {hasIpMismatch && fallbackEgressIp ? (
                            <span className="text-[11px] text-rose-300">
                              （与当前探测出口 IP <code className="font-mono select-all">{fallbackEgressIp}</code> 不一致，请优先加白 request ip）
                            </span>
                          ) : null}
                        </div>
                      ) : null}

                      <div className="text-[11px] text-slate-300 leading-relaxed border-t border-rose-500/20 pt-1">
                        <span className="font-semibold text-amber-300">三项必检自查：</span>
                        1）将上方提取到的 <code className="font-mono text-amber-200">request ip</code> 加入币安 API IP 白名单；
                        2）确认币安 API 已勾选「允许合约（Enable Futures）」；
                        3）确认程序内主账号 API Key / Secret 填写无误。修改后点击上方「重连WS」立即清除错误锁并重申请 listenKey。
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-start gap-1.5 text-[11px] text-rose-300 break-all whitespace-normal leading-relaxed">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                      <span>{errDetail}</span>
                    </div>
                  )
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
