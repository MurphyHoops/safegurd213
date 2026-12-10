import React, { useState, useMemo, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import {
  X,
  Maximize2,
  Search,
  BarChart2,
  ChevronUp,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Plus,
  Check,
  Zap,
  AlertTriangle,
  LayoutGrid,
  Filter,
  RefreshCw,
  Loader2,
} from 'lucide-react';
import KlineChartModal from './KlineChartModal';
import { PositionSide } from '../types';
import { normalizeSymbol, formatToBinanceSymbol, formatPrice } from '../services/symbolUtils';
import { getCoinChineseName } from '../services/coinNames';
import { foldedZoneStore } from '../modules/market-scanner/foldedZones/foldedZoneStore';
import { FoldedZoneType } from '../modules/market-scanner/foldedZones/foldedZoneTypes';
import { klineMultiTfStore } from '../services/klineMultiTfStore';
import { klineDailyStore } from '../services/klineDailyStore';
import { binanceRateLimiter } from '../services/binanceRateLimiter';
import { fetchWithFallback } from '../services/apiService';
import { eventBus } from '../core/EventBus';
import { TriggerSourceType } from './Scanner/scannerTypes';
import { TriggerSourceBadges } from './TriggerSourceBadges';

export interface VisualizerItem {
  symbol: string;
  timeframe?: string;
  triggeredTime?: number;
  signals?: any[];
  entryPrice?: number;
  entryTime?: number;
  signalCandle?: any;
  currentPrice?: number;
  highlightTime?: number;
  showAuditLines?: boolean;
  list4Config?: any;
  extraLines?: any[];
  appearedTime?: number;
  disappearedTime?: number;
  lookbackDays?: number;
  sidewaysDays?: number;
  direction?: string;
  side?: string;
  source?: string;
  isPreWait?: boolean;
  isWaitDivergencePending?: boolean;
  isPendingGray?: boolean;
  stageLabel?: string;
  fuseBlocked?: boolean;
  fuseReason?: string;
  momentumStatus?: string;
  starScore?: number;
  triggerSources?: TriggerSourceType[];
  viewMode?: string;
}

interface Props {
  title: string;
  items: VisualizerItem[];
  defaultTf?: string;
  defaultLimit?: number;
  list2Config?: any;
  watchlist?: string[];
  onAddToWatchlist?: (symbol: string) => void;
  executeTradeSafe?: (
    symbol: string,
    side: any,
    price: number,
    reason: string,
    signalTf?: string,
    signalCandle?: any,
    entryEmas?: any
  ) => boolean;
  onClose: () => void;
}

interface NormalizedMiniBar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

type CardCacheStatus = 'CACHED' | 'FETCHED' | 'LOADING' | 'MISSING' | 'RATE_LIMITED';

interface GridCardKlineState {
  status: CardCacheStatus;
  bars: NormalizedMiniBar[];
  tf: string;
  errorText?: string;
}

interface StageBadgeMeta {
  text: string;
  cls: string;
  isObserving: boolean;
}

function getItemDirection(item: VisualizerItem): 'LONG' | 'SHORT' | null {
  const raw = String(item.direction || item.side || '').toUpperCase();
  if (raw === 'SHORT' || raw === '空' || raw.includes('SHORT')) return 'SHORT';
  if (raw === 'LONG' || raw === '多' || raw.includes('LONG')) return 'LONG';
  return null;
}

function isPreWaitRestrictedItem(item: VisualizerItem | null | undefined): boolean {
  if (!item) return false;
  return Boolean(
    item.isPreWait === true ||
      item.source === 'list2_prewait' ||
      item.source === 'prewait' ||
      (item.signals &&
        item.signals.length > 0 &&
        item.signals.every((s: any) => Boolean(s?.isPreWaitEma30 || s?.isPreWait)))
  );
}

function getItemStageBadge(item: VisualizerItem): StageBadgeMeta | null {
  if (isPreWaitRestrictedItem(item)) {
    return {
      text: '蓄势等待',
      cls: 'bg-cyan-500/20 text-cyan-300 border-cyan-500/40',
      isObserving: true,
    };
  }
  if (item.isWaitDivergencePending) {
    return {
      text: '等待发散',
      cls: 'bg-indigo-500/20 text-amber-300 border-indigo-500/40',
      isObserving: true,
    };
  }
  if (item.isPendingGray) {
    return {
      text: '未收盘待定',
      cls: 'bg-slate-700/80 text-slate-300 border-slate-500/40',
      isObserving: true,
    };
  }
  if (item.fuseBlocked) {
    return {
      text: '熔断拦截',
      cls: 'bg-amber-500/20 text-amber-300 border-amber-500/40',
      isObserving: true,
    };
  }
  if (item.stageLabel) {
    const isObs =
      item.stageLabel.includes('待') ||
      item.stageLabel.includes('观察') ||
      item.stageLabel.includes('蓄势') ||
      item.stageLabel.includes('拦截');
    return {
      text: item.stageLabel,
      cls: isObs
        ? 'bg-cyan-500/20 text-cyan-300 border-cyan-500/40'
        : 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40',
      isObserving: isObs,
    };
  }
  if (item.source === 'list2') {
    return {
      text: '正式达标',
      cls: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40',
      isObserving: false,
    };
  }
  if (item.source === 'list3') {
    return {
      text: '结构达标',
      cls: 'bg-purple-500/20 text-purple-300 border-purple-500/40',
      isObserving: false,
    };
  }
  if (item.source === 'list4') {
    const st = String(item.momentumStatus || '').toUpperCase();
    if (st === 'TRIGGERED') {
      return {
        text: '突破触发',
        cls: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40',
        isObserving: false,
      };
    }
    if (st === 'DORMANT' || st === 'INVALID') {
      return {
        text: '观察休眠',
        cls: 'bg-slate-700/80 text-slate-300 border-slate-500/40',
        isObserving: true,
      };
    }
    return {
      text: '动能待破',
      cls: 'bg-amber-500/20 text-amber-300 border-amber-500/40',
      isObserving: false,
    };
  }
  return null;
}

function normalizeBarArray(raw: any[]): NormalizedMiniBar[] {
  if (!Array.isArray(raw)) return [];
  const parsed: NormalizedMiniBar[] = [];
  for (let i = 0; i < raw.length; i++) {
    const k = raw[i];
    if (!k) continue;
    if (Array.isArray(k)) {
      const time = Number(k[0] || 0);
      const open = parseFloat(k[1]) || 0;
      const high = parseFloat(k[2]) || 0;
      const low = parseFloat(k[3]) || 0;
      const close = parseFloat(k[4]) || 0;
      const volume = parseFloat(k[5]) || 0;
      if (time > 0 && close > 0) {
        parsed.push({ time, open, high, low, close, volume });
      }
    } else if (typeof k === 'object') {
      const time = Number(k.time ?? k.t ?? 0);
      const open = Number(k.open ?? k.o ?? 0);
      const high = Number(k.high ?? k.h ?? 0);
      const low = Number(k.low ?? k.l ?? 0);
      const close = Number(k.close ?? k.c ?? 0);
      const volume = Number(k.volume ?? k.v ?? 0);
      if (time > 0 && close > 0) {
        parsed.push({ time, open, high, low, close, volume });
      }
    }
  }
  parsed.sort((a, b) => a.time - b.time);
  return parsed;
}

function synthesize10mFrom5mBars(bars5m: NormalizedMiniBar[]): NormalizedMiniBar[] {
  const bucketMap = new Map<number, NormalizedMiniBar>();
  const tenMinMs = 10 * 60 * 1000;
  for (const b of bars5m) {
    const tMs = b.time > 1e11 ? b.time : b.time * 1000;
    const bucket = Math.floor(tMs / tenMinMs) * tenMinMs;
    const existing = bucketMap.get(bucket);
    if (!existing) {
      bucketMap.set(bucket, { ...b, time: bucket });
    } else {
      existing.high = Math.max(existing.high, b.high);
      existing.low = Math.min(existing.low, b.low);
      existing.close = b.close;
      existing.volume += b.volume;
    }
  }
  return Array.from(bucketMap.values()).sort((a, b) => a.time - b.time);
}

function computeEmaSeries(closes: number[], period: number): number[] {
  if (closes.length === 0) return [];
  const k = 2 / (period + 1);
  const out: number[] = new Array(closes.length);
  let ema = closes[0];
  out[0] = ema;
  for (let i = 1; i < closes.length; i++) {
    ema = closes[i] * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

function getCachedBarsSync(symbol: string, tf: string): NormalizedMiniBar[] | null {
  const norm = normalizeSymbol(symbol);
  const cleanTf = (tf || '15m').toLowerCase().trim();
  const directMulti = klineMultiTfStore.getKlinesSync(norm, cleanTf, 15);
  if (directMulti && directMulti.length >= 15) {
    const bars = normalizeBarArray(directMulti);
    if (bars.length >= 15) return bars;
  }
  const shortlist = klineDailyStore.getShortlistKlineSync(norm, cleanTf, 15);
  if (shortlist && shortlist.length >= 15) {
    const bars = normalizeBarArray(shortlist);
    if (bars.length >= 15) return bars;
  }
  if (cleanTf === '1d') {
    const daily = klineDailyStore.getCachedKlinesSync(norm, 15);
    if (daily && daily.length >= 15) {
      const bars = normalizeBarArray(daily);
      if (bars.length >= 15) return bars;
    }
  }
  if (cleanTf === '10m') {
    const raw5m = klineMultiTfStore.getKlinesSync(norm, '5m', 30) || klineDailyStore.getShortlistKlineSync(norm, '5m', 30);
    if (raw5m && raw5m.length >= 30) {
      const synth = synthesize10mFrom5mBars(normalizeBarArray(raw5m));
      if (synth.length >= 15) return synth;
    }
  }
  return null;
}

const MiniGridKlineCanvas: React.FC<{
  item: VisualizerItem;
  bars: NormalizedMiniBar[];
  status: CardCacheStatus;
  errorText?: string;
}> = React.memo(({ item, bars, status, errorText }) => {
  const visibleBars = useMemo(() => bars.slice(-48), [bars]);

  const emaSlices = useMemo(() => {
    if (bars.length < 15) return null;
    const closes = bars.map((b) => b.close);
    const startIdx = Math.max(0, bars.length - 48);
    return {
      ema10: computeEmaSeries(closes, 10).slice(startIdx),
      ema20: computeEmaSeries(closes, 20).slice(startIdx),
      ema30: computeEmaSeries(closes, 30).slice(startIdx),
      ema40: computeEmaSeries(closes, 40).slice(startIdx),
    };
  }, [bars]);

  // 严格遵守权限隔离规则：蓄势等待区严禁绘制进攻突破线与中轴防守线
  const linesAllowed = !isPreWaitRestrictedItem(item);

  const allowedRefLines = useMemo(() => {
    if (!linesAllowed) return [] as Array<{ price: number; color: string; label: string }>;
    const lines: Array<{ price: number; color: string; label: string }> = [];

    if (Array.isArray(item.extraLines) && item.extraLines.length > 0) {
      item.extraLines.forEach((l: any) => {
        const p = Number(l?.price);
        if (Number.isFinite(p) && p > 0) {
          lines.push({
            price: p,
            color: l.color || '#f59e0b',
            label: String(l.label || ''),
          });
        }
      });
      return lines.slice(0, 3);
    }

    if (item.source === 'list4' && item.signalCandle && item.list4Config) {
      const sigHigh = Number(item.signalCandle.high || 0);
      const sigLow = Number(item.signalCandle.low || 0);
      if (sigHigh > sigLow && sigLow > 0) {
        const range = sigHigh - sigLow;
        const dir = getItemDirection(item) || 'LONG';
        const bPct = Number(item.list4Config.breakoutThreshold ?? 10) / 100;
        const mPct = Number(item.list4Config.midlineThreshold ?? 80) / 100;
        const breakoutPx = dir === 'LONG' ? sigHigh + range * bPct : sigLow - range * bPct;
        const midlinePx = sigLow + range * mPct;
        lines.push({
          price: breakoutPx,
          color: dir === 'LONG' ? '#10b981' : '#f43f5e',
          label: '突破线',
        });
        lines.push({
          price: midlinePx,
          color: '#f59e0b',
          label: '中轴线',
        });
      }
    }
    return lines;
  }, [linesAllowed, item]);

  if (status === 'LOADING' && visibleBars.length === 0) {
    return (
      <div className="h-[156px] w-full flex flex-col items-center justify-center bg-[#0d1117] text-slate-500 gap-1.5">
        <Loader2 size={18} className="animate-spin text-indigo-400" />
        <span className="text-[10px]">按批加载 K 线中...</span>
      </div>
    );
  }

  if (visibleBars.length < 5) {
    return (
      <div className="h-[156px] w-full flex flex-col items-center justify-center bg-[#0d1117] text-slate-500 px-3 text-center gap-1">
        <AlertTriangle size={16} className={status === 'RATE_LIMITED' ? 'text-amber-400' : 'text-slate-600'} />
        <span className="text-[10px] font-bold text-slate-400">
          {status === 'RATE_LIMITED' ? '限频保护中 · 暂未拉取' : '暂无本地 K 线缓存'}
        </span>
        {errorText && <span className="text-[9px] text-slate-500 line-clamp-2">{errorText}</span>}
      </div>
    );
  }

  const width = 320;
  const height = 156;
  const padTop = 10;
  const padBottom = 14;
  const padLeft = 6;
  const padRight = 48;

  let minP = Infinity;
  let maxP = -Infinity;
  visibleBars.forEach((b) => {
    if (b.low < minP) minP = b.low;
    if (b.high > maxP) maxP = b.high;
  });
  if (emaSlices) {
    [emaSlices.ema10, emaSlices.ema20, emaSlices.ema30, emaSlices.ema40].forEach((arr) => {
      arr.forEach((v) => {
        if (Number.isFinite(v) && v > 0) {
          if (v < minP) minP = v;
          if (v > maxP) maxP = v;
        }
      });
    });
  }
  allowedRefLines.forEach((l) => {
    if (l.price >= minP * 0.85 && l.price <= maxP * 1.15) {
      if (l.price < minP) minP = l.price;
      if (l.price > maxP) maxP = l.price;
    }
  });

  if (!Number.isFinite(minP) || !Number.isFinite(maxP) || maxP <= minP) {
    maxP = minP * 1.01 || 1;
  }
  const margin = (maxP - minP) * 0.08;
  minP -= margin;
  maxP += margin;
  const span = maxP - minP || 1;

  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;
  const stepX = plotW / visibleBars.length;
  const candleW = Math.max(2, Math.min(5.5, stepX * 0.65));

  const getY = (p: number) => padTop + ((maxP - p) / span) * plotH;
  const getX = (idx: number) => padLeft + idx * stepX + stepX * 0.5;

  const buildPath = (vals: number[]) =>
    vals
      .map((v, i) => `${i === 0 ? 'M' : 'L'}${getX(i).toFixed(1)},${getY(v).toFixed(1)}`)
      .join(' ');

  const lastBar = visibleBars[visibleBars.length - 1];
  const lastPrice = Number(item.currentPrice || lastBar.close);
  const lastY = getY(lastPrice);

  // Match focal signal time if within visible range
  const highlightTsRaw = item.highlightTime || item.entryTime || item.signals?.[item.signals.length - 1]?.time;
  const highlightTsMs = highlightTsRaw ? (highlightTsRaw > 1e11 ? highlightTsRaw : highlightTsRaw * 1000) : 0;
  let signalIdx = -1;
  if (highlightTsMs > 0) {
    let bestDiff = Infinity;
    visibleBars.forEach((b, idx) => {
      const bMs = b.time > 1e11 ? b.time : b.time * 1000;
      const diff = Math.abs(bMs - highlightTsMs);
      if (diff < bestDiff) {
        bestDiff = diff;
        signalIdx = idx;
      }
    });
  }

  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="w-full h-[156px] bg-[#0d1117] select-none block">
      {/* Horizontal subtle guide lines */}
      {[0.25, 0.5, 0.75].map((r) => {
        const y = padTop + plotH * r;
        return (
          <line
            key={r}
            x1={padLeft}
            y1={y}
            x2={width - padRight}
            y2={y}
            stroke="#1e293b"
            strokeWidth={0.7}
            strokeDasharray="2 3"
          />
        );
      })}

      {/* Permitted Reference Lines (NEVER rendered in pre-wait mode) */}
      {allowedRefLines.map((line, idx) => {
        const y = getY(line.price);
        if (y < padTop - 4 || y > height - padBottom + 4) return null;
        return (
          <g key={`ref-${idx}`}>
            <line
              x1={padLeft}
              y1={y}
              x2={width - padRight}
              y2={y}
              stroke={line.color}
              strokeWidth={1.1}
              strokeDasharray="3 2"
              opacity={0.9}
            />
            {line.label && (
              <text x={padLeft + 3} y={Math.max(padTop + 8, y - 3)} fill={line.color} fontSize="7.5" fontWeight="bold">
                {line.label}
              </text>
            )}
          </g>
        );
      })}

      {/* Candlesticks */}
      {visibleBars.map((b, i) => {
        const isUp = b.close >= b.open;
        const color = isUp ? '#10b981' : '#f43f5e';
        const cx = getX(i);
        const yHigh = getY(b.high);
        const yLow = getY(b.low);
        const yOpen = getY(b.open);
        const yClose = getY(b.close);
        const bodyTop = Math.min(yOpen, yClose);
        const bodyH = Math.max(1.2, Math.abs(yOpen - yClose));
        return (
          <g key={b.time}>
            <line x1={cx} y1={yHigh} x2={cx} y2={yLow} stroke={color} strokeWidth={1} />
            <rect
              x={cx - candleW / 2}
              y={bodyTop}
              width={candleW}
              height={bodyH}
              fill={color}
              rx={0.5}
            />
          </g>
        );
      })}

      {/* EMA 10 / 20 / 30 / 40 */}
      {emaSlices && (
        <g fill="none" strokeWidth={1.1} opacity={0.9}>
          <path d={buildPath(emaSlices.ema10)} stroke="#facc15" />
          <path d={buildPath(emaSlices.ema20)} stroke="#a855f7" />
          <path d={buildPath(emaSlices.ema30)} stroke="#38bdf8" />
          <path d={buildPath(emaSlices.ema40)} stroke="#f97316" />
        </g>
      )}

      {/* Signal Marker */}
      {signalIdx >= 0 && signalIdx < visibleBars.length && (() => {
        const sb = visibleBars[signalIdx];
        const sx = getX(signalIdx);
        const isShort = getItemDirection(item) === 'SHORT';
        const sy = isShort ? Math.max(padTop + 6, getY(sb.high) - 5) : Math.min(height - padBottom - 4, getY(sb.low) + 7);
        const sigColor = isShort ? '#fb7185' : '#34d399';
        return (
          <g>
            <circle cx={sx} cy={sy} r={3} fill={sigColor} stroke="#0b0e11" strokeWidth={1} />
          </g>
        );
      })()}

      {/* Current Price Dashed Line + Right Axis Label */}
      {Number.isFinite(lastY) && (
        <g>
          <line
            x1={padLeft}
            y1={lastY}
            x2={width - padRight}
            y2={lastY}
            stroke="#64748b"
            strokeWidth={0.8}
            strokeDasharray="2 2"
          />
          <rect
            x={width - padRight + 2}
            y={Math.min(height - 14, Math.max(2, lastY - 7))}
            width={padRight - 4}
            height={13}
            rx={2}
            fill="#1e293b"
            stroke="#334155"
            strokeWidth={0.6}
          />
          <text
            x={width - padRight + 5}
            y={Math.min(height - 5, Math.max(11, lastY + 2.5))}
            fill="#e2e8f0"
            fontSize="7.5"
            fontFamily="monospace"
          >
            {formatPrice(lastPrice)}
          </text>
        </g>
      )}
    </svg>
  );
});

export const ScannerVisualizerModal: React.FC<Props> = ({
  title,
  items,
  defaultTf = '15m',
  defaultLimit = 299,
  list2Config,
  watchlist,
  onAddToWatchlist,
  executeTradeSafe,
  onClose,
}) => {
  const [viewType, setViewType] = useState<'SINGLE' | 'GRID'>('SINGLE');
  const [selectedItem, setSelectedItem] = useState<VisualizerItem | null>(items[0] || null);
  const [searchTerm, setSearchTerm] = useState('');
  const [stageFilter, setStageFilter] = useState<'ALL' | 'FORMAL' | 'OBSERVE'>('ALL');
  const [dirFilter, setDirFilter] = useState<'ALL' | 'LONG' | 'SHORT'>('ALL');
  const [gridPageSize, setGridPageSize] = useState<number>(6); // default 6, hard-capped <= 12
  const [gridPage, setGridPage] = useState<number>(1);
  const [gridTfOverride, setGridTfOverride] = useState<string>('FOLLOW');
  const [gridDataMap, setGridDataMap] = useState<Record<string, GridCardKlineState>>({});
  const [gridRefreshTick, setGridRefreshTick] = useState<number>(0);

  const [submittingSymbolKey, setSubmittingSymbolKey] = useState<string | null>(null);
  const [emaSnapshot, setEmaSnapshot] = useState<{
    symbol: string;
    timeframe: string;
    ema10: number | null;
    ema20: number | null;
    ema30: number | null;
    ema40: number | null;
    close: number;
    time: number;
  } | null>(null);
  const [pendingConvergedConfirmKey, setPendingConvergedConfirmKey] = useState<string | null>(null);
  const [foldedZoneTip, setFoldedZoneTip] = useState<FoldedZoneType | null>(null);

  const hasAnyStageBadges = useMemo(() => items.some((i) => getItemStageBadge(i) !== null), [items]);

  const filteredItems = useMemo(() => {
    const kw = searchTerm.trim().toLowerCase();
    return items.filter((item) => {
      if (kw) {
        const cn = getCoinChineseName(item.symbol) || '';
        if (!item.symbol.toLowerCase().includes(kw) && !cn.toLowerCase().includes(kw)) {
          return false;
        }
      }
      if (dirFilter !== 'ALL') {
        const d = getItemDirection(item);
        if (d !== dirFilter) return false;
      }
      if (stageFilter !== 'ALL' && hasAnyStageBadges) {
        const badge = getItemStageBadge(item);
        const isObs = badge?.isObserving ?? false;
        if (stageFilter === 'FORMAL' && isObs) return false;
        if (stageFilter === 'OBSERVE' && !isObs) return false;
      }
      return true;
    });
  }, [items, searchTerm, dirFilter, stageFilter, hasAnyStageBadges]);

  const cappedPageSize = Math.min(12, Math.max(1, gridPageSize));
  const totalGridPages = Math.max(1, Math.ceil(filteredItems.length / cappedPageSize));

  useEffect(() => {
    if (gridPage > totalGridPages) {
      setGridPage(totalGridPages);
    }
  }, [gridPage, totalGridPages]);

  const pagedGridItems = useMemo(() => {
    const start = (gridPage - 1) * cappedPageSize;
    return filteredItems.slice(start, start + cappedPageSize);
  }, [filteredItems, gridPage, cappedPageSize]);

  // Keep selectedItem synced with latest items
  const currentItem = useMemo(() => {
    if (!selectedItem) return null;
    return items.find((i) => i.symbol === selectedItem.symbol && i.timeframe === selectedItem.timeframe) || selectedItem;
  }, [items, selectedItem]);

  const selectedSymbol = currentItem?.symbol || null;

  const emptySignals = useMemo(() => [], []);
  const modalSignals = useMemo(() => currentItem?.signals || emptySignals, [currentItem?.signals, emptySignals]);

  const modalExtraLines = useMemo(() => {
    // 蓄势等待区严禁传递额外攻击/防守线
    if (isPreWaitRestrictedItem(currentItem)) return undefined;
    if (currentItem?.extraLines) return currentItem.extraLines;
    if (currentItem?.entryPrice) {
      const isShort = currentItem.direction === 'SHORT' || currentItem.side === 'SHORT' || currentItem.side === '空';
      return [
        {
          price: currentItem.entryPrice,
          label: `开仓信号线(${isShort ? '空' : '多'})`,
          color: isShort ? '#ef4444' : '#10b981',
          style: 'dashed',
        },
      ];
    }
    return undefined;
  }, [currentItem]);

  const currentIndex = useMemo(() => {
    if (!selectedItem) return -1;
    return filteredItems.findIndex((i) => i.symbol === selectedItem.symbol && i.timeframe === selectedItem.timeframe);
  }, [filteredItems, selectedItem]);

  const handlePrev = useCallback(() => {
    if (filteredItems.length === 0) return;
    const nextIdx = currentIndex >= 0 ? (currentIndex - 1 + filteredItems.length) % filteredItems.length : filteredItems.length - 1;
    setSelectedItem(filteredItems[nextIdx]);
  }, [filteredItems, currentIndex]);

  const handleNext = useCallback(() => {
    if (filteredItems.length === 0) return;
    const nextIdx = currentIndex >= 0 ? (currentIndex + 1) % filteredItems.length : 0;
    setSelectedItem(filteredItems[nextIdx]);
  }, [filteredItems, currentIndex]);

  // Keyboard navigation: Up/Down for prev/next coin, Left/Right for grid pages, Esc to close
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (viewType === 'SINGLE') {
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          handlePrev();
        } else if (e.key === 'ArrowDown') {
          e.preventDefault();
          handleNext();
        }
      } else if (viewType === 'GRID') {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          setGridPage((p) => Math.max(1, p - 1));
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          setGridPage((p) => Math.min(totalGridPages, p + 1));
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [viewType, handlePrev, handleNext, totalGridPages, onClose]);

  const pagedGridKey = useMemo(
    () => pagedGridItems.map((i) => `${i.symbol}:${gridTfOverride === 'FOLLOW' ? (i.timeframe || defaultTf) : gridTfOverride}`).join('|'),
    [pagedGridItems, gridTfOverride, defaultTf]
  );

  const pagedGridItemsRef = React.useRef<VisualizerItem[]>(pagedGridItems);
  pagedGridItemsRef.current = pagedGridItems;

  // Cache-first + rate-limit-guarded batch loader for Grid Mode (max 12 per page, chunk 3)
  useEffect(() => {
    const currentGridItems = pagedGridItemsRef.current;
    if (viewType !== 'GRID' || currentGridItems.length === 0) return;
    let cancelled = false;

    const missingTasks: Array<{ cardKey: string; symbol: string; tf: string }> = [];
    const initialPatch: Record<string, GridCardKlineState> = {};

    currentGridItems.forEach((item) => {
      const tf = (gridTfOverride === 'FOLLOW' ? item.timeframe || defaultTf : gridTfOverride).toLowerCase();
      const cardKey = `${normalizeSymbol(item.symbol)}:${tf}`;
      const cached = getCachedBarsSync(item.symbol, tf);
      if (cached && cached.length >= 15) {
        initialPatch[cardKey] = { status: 'CACHED', bars: cached, tf };
      } else {
        initialPatch[cardKey] = { status: 'LOADING', bars: [], tf };
        missingTasks.push({ cardKey, symbol: item.symbol, tf });
      }
    });

    setGridDataMap((prev) => ({ ...prev, ...initialPatch }));

    if (missingTasks.length === 0) return;

    const loadMissing = async () => {
      const CHUNK_SIZE = 3;
      for (let i = 0; i < missingTasks.length; i += CHUNK_SIZE) {
        if (cancelled) return;
        const limiter = binanceRateLimiter.getStatus();
        if (limiter.isFrozen || limiter.isHighWeight) {
          const pausedPatch: Record<string, GridCardKlineState> = {};
          for (let j = i; j < missingTasks.length; j++) {
            const t = missingTasks[j];
            pausedPatch[t.cardKey] = {
              status: 'RATE_LIMITED',
              bars: [],
              tf: t.tf,
              errorText: limiter.isFrozen
                ? `全局熔断冷却 (${limiter.remainingFrozenSeconds}s)`
                : `API权重过高 (${Math.round(limiter.weightUsageRatio * 100)}%)`,
            };
          }
          if (!cancelled) setGridDataMap((prev) => ({ ...prev, ...pausedPatch }));
          return;
        }

        const chunk = missingTasks.slice(i, i + CHUNK_SIZE);
        await Promise.all(
          chunk.map(async (task) => {
            try {
              const binanceSym = formatToBinanceSymbol(task.symbol);
              const apiInterval = task.tf === '10m' ? '5m' : task.tf;
              const limit = task.tf === '10m' ? 240 : 120;
              const url = `https://fapi.binance.com/fapi/v1/klines?symbol=${binanceSym}&interval=${apiInterval}&limit=${limit}`;
              const res = await fetchWithFallback(url, { priority: 'NORMAL' }, (d) => Array.isArray(d));
              const raw = await res.json();
              if (!Array.isArray(raw) || raw.length === 0) {
                if (!cancelled) {
                  setGridDataMap((prev) => ({
                    ...prev,
                    [task.cardKey]: { status: 'MISSING', bars: [], tf: task.tf, errorText: '未返回有效K线' },
                  }));
                }
                return;
              }

              const normalized = normalizeBarArray(raw);
              const finalBars = task.tf === '10m' ? synthesize10mFrom5mBars(normalized) : normalized;
              if (task.tf === '10m') {
                klineDailyStore.saveShortlistMultiTfKlines(task.symbol, '5m', raw);
              }
              if (finalBars.length > 0) {
                klineDailyStore.saveShortlistMultiTfKlines(task.symbol, task.tf, finalBars);
              }
              if (!cancelled) {
                setGridDataMap((prev) => ({
                  ...prev,
                  [task.cardKey]: {
                    status: finalBars.length >= 15 ? 'FETCHED' : 'MISSING',
                    bars: finalBars,
                    tf: task.tf,
                  },
                }));
              }
            } catch (err: any) {
              if (!cancelled) {
                const msg = String(err?.message || '');
                const isRL = msg.includes('CIRCUIT_BREAKER') || msg.includes('RATE_LIMIT') || msg.includes('429');
                setGridDataMap((prev) => ({
                  ...prev,
                  [task.cardKey]: {
                    status: isRL ? 'RATE_LIMITED' : 'MISSING',
                    bars: [],
                    tf: task.tf,
                    errorText: isRL ? '限频冷却保护中' : '网络拉取失败',
                  },
                }));
              }
            }
          })
        );

        if (i + CHUNK_SIZE < missingTasks.length) {
          await new Promise((r) => setTimeout(r, 120));
        }
      }
    };

    loadMissing();
    return () => {
      cancelled = true;
    };
  }, [viewType, pagedGridKey, gridRefreshTick, gridTfOverride, defaultTf]);

  const isSelected = (item: VisualizerItem) => {
    if (!selectedItem) return false;
    return selectedItem.symbol === item.symbol && selectedItem.timeframe === item.timeframe;
  };

  const isList5Mode = title.includes('5') || title.includes('战场') || title.includes('持仓');
  const isList4Mode = Boolean(currentItem?.source === 'list4' || title.includes('4') || title.includes('动能'));
  const isList1Mode = Boolean(!isList4Mode && !isList5Mode && (currentItem?.source === 'list1' || title.includes('1') || title.includes('初筛')));
  const isList2Mode = Boolean(!isList4Mode && !isList5Mode && (currentItem?.source === 'list2' || currentItem?.source === 'list2_prewait' || title.includes('2') || title.includes('防御') || title.includes('均线')));
  const isList3Mode = Boolean(!isList4Mode && !isList5Mode && (currentItem?.source === 'list3' || title.includes('3') || title.includes('结构') || title.includes('爆发')));
  const isList1To3Mode = isList1Mode || isList2Mode || isList3Mode;

  useEffect(() => {
    setEmaSnapshot(null);
    setPendingConvergedConfirmKey(null);
  }, [selectedSymbol, currentItem?.timeframe]);

  const matchedEmaSnap = useMemo(() => {
    if (!emaSnapshot || !selectedSymbol) return null;
    return normalizeSymbol(emaSnapshot.symbol) === normalizeSymbol(selectedSymbol) ? emaSnapshot : null;
  }, [emaSnapshot, selectedSymbol]);

  const emaQuickDecision = useMemo(() => {
    if (!matchedEmaSnap) {
      return {
        ready: false,
        state: 'LOADING' as const,
        isShortDir: String(currentItem?.direction || currentItem?.side || '').toUpperCase().includes('SHORT'),
        isDivergenceClear: false,
      };
    }
    const { ema10, ema20, ema30, ema40 } = matchedEmaSnap;
    const allValid =
      ema10 !== null &&
      ema20 !== null &&
      ema30 !== null &&
      ema40 !== null &&
      ema10 > 0 &&
      ema20 > 0 &&
      ema30 > 0 &&
      ema40 > 0;

    if (allValid) {
      if (ema10! > ema20! && ema20! > ema30! && ema30! > ema40!) {
        return { ready: true, state: 'LONG_DIVERGENCE' as const, isShortDir: false, isDivergenceClear: true };
      }
      if (ema10! < ema20! && ema20! < ema30! && ema30! < ema40!) {
        return { ready: true, state: 'SHORT_DIVERGENCE' as const, isShortDir: true, isDivergenceClear: true };
      }
    }

    if (ema10 !== null && ema20 !== null && ema10 > 0 && ema20 > 0 && ema10 !== ema20) {
      return { ready: true, state: 'CONVERGED' as const, isShortDir: ema10 < ema20, isDivergenceClear: false };
    }

    const fallbackShort = String(currentItem?.direction || currentItem?.side || '').toUpperCase().includes('SHORT');
    return { ready: true, state: 'CONVERGED' as const, isShortDir: fallbackShort, isDivergenceClear: false };
  }, [matchedEmaSnap, currentItem?.direction, currentItem?.side]);

  const autoOpenAmountLabel = useMemo(() => {
    try {
      const rawId = typeof window !== 'undefined' ? localStorage.getItem('SCANNER_SELECTED_STRATEGY_ID') : '';
      const cleanId = rawId ? (rawId.startsWith('"') ? JSON.parse(rawId) : rawId) : '';
      const savedAction =
        (cleanId ? localStorage.getItem(`SCANNER_ACTION_CONFIG_${cleanId}`) : null) ||
        localStorage.getItem('SCANNER_ACTION_CONFIG') ||
        localStorage.getItem('SCANNER_ACTION_CONFIG_strat-1');
      if (savedAction) {
        const parsed = JSON.parse(savedAction);
        if (parsed && typeof parsed === 'object') {
          if (parsed.positionSizeMode === 'VARIABLE') {
            return `${parsed.variablePercentage || 2}%`;
          }
          return `${parsed.openAmount || 10}U`;
        }
      }
    } catch (e) {}
    return '10U';
  }, [selectedSymbol]);

  const currentStageBadge = currentItem ? getItemStageBadge(currentItem) : null;

  return createPortal(
    <div className="fixed inset-0 z-[1000] flex items-center justify-center bg-black/98 backdrop-blur-xl p-4">
      <div className="w-full h-full bg-[#0b0e11] border border-slate-700/50 rounded-xl overflow-hidden flex flex-col shadow-2xl shadow-[0_0_100px_rgba(0,0,0,1)]">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-3 p-3.5 border-b border-slate-800 bg-[#161a1e]">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-indigo-500/20 rounded-lg text-indigo-400">
              <Maximize2 size={18} />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-base font-bold text-white leading-tight">
                  {title} <span className="text-slate-500 font-normal ml-1">全域分析扫图</span>
                </h2>
                {currentStageBadge && viewType === 'SINGLE' && (
                  <span className={`px-2 py-0.5 rounded border text-[10px] font-bold ${currentStageBadge.cls}`}>
                    {currentStageBadge.text}
                  </span>
                )}
                {viewType === 'SINGLE' && currentItem?.triggerSources && currentItem.triggerSources.length > 0 && (
                  <TriggerSourceBadges sources={currentItem.triggerSources} variant="header" prefix="触发:" />
                )}
              </div>
              <div className="flex items-center gap-3 mt-1 text-[11px] text-slate-400">
                <span>
                  入选: <strong className="text-indigo-400">{filteredItems.length}</strong>/{items.length}
                </span>
                <span className="text-slate-700">|</span>
                <span>默认周期: <strong className="text-slate-300">{defaultTf}</strong></span>
                <span className="hidden md:inline text-slate-600">快捷键: ↑↓切币 · Esc关闭</span>
              </div>
            </div>
          </div>

          <div className="flex items-center flex-wrap gap-2.5">
            {/* 单图详看 vs 多图网格扫图 切换 */}
            <div className="flex items-center bg-[#0b0e11] border border-slate-700/60 rounded-lg p-0.5 h-9">
              <button
                type="button"
                onClick={() => setViewType('SINGLE')}
                className={`flex items-center gap-1.5 px-2.5 h-full rounded-md text-xs font-bold transition-all cursor-pointer ${
                  viewType === 'SINGLE'
                    ? 'bg-indigo-600 text-white shadow'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <BarChart2 size={13} />
                <span>单图详看</span>
              </button>
              <button
                type="button"
                onClick={() => setViewType('GRID')}
                className={`flex items-center gap-1.5 px-2.5 h-full rounded-md text-xs font-bold transition-all cursor-pointer ${
                  viewType === 'GRID'
                    ? 'bg-indigo-600 text-white shadow'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <LayoutGrid size={13} />
                <span>多图扫图</span>
              </button>
            </div>

            {/* 单币漏斗卡点透视 */}
            <button
              type="button"
              onClick={() => eventBus.emit('OPEN_FUNNEL_INSPECTOR', { symbol: selectedSymbol || undefined })}
              className="flex items-center gap-1.5 px-3 h-9 rounded-lg border border-cyan-500/40 bg-cyan-950/40 hover:bg-cyan-900/50 text-cyan-300 hover:text-white text-xs font-bold transition-all cursor-pointer"
              title="查看该币种在 L1→L2→L3→L4→开仓门禁 的只读卡点透视"
            >
              <Filter size={13} />
              <span>漏斗透视</span>
            </button>

            {viewType === 'SINGLE' && isList4Mode && selectedSymbol && executeTradeSafe && (() => {
              const rawDir = String(currentItem?.direction || currentItem?.side || 'LONG').toUpperCase();
              const isShortDir = rawDir === 'SHORT' || rawDir === '空' || rawDir.includes('SHORT');
              const tradeSide = isShortDir ? PositionSide.SHORT : PositionSide.LONG;
              const actionKey = `${selectedSymbol}-${tradeSide}-${currentItem?.timeframe || defaultTf}`;
              const isSubmitting = submittingSymbolKey === actionKey;
              const targetPrice = Number(currentItem?.currentPrice || currentItem?.entryPrice || 0);

              return (
                <button
                  onClick={() => {
                    if (isSubmitting) return;
                    setSubmittingSymbolKey(actionKey);
                    setTimeout(() => setSubmittingSymbolKey((prev) => (prev === actionKey ? null : prev)), 2000);
                    executeTradeSafe(
                      selectedSymbol,
                      tradeSide,
                      targetPrice,
                      '[列表4一键开仓] Manual L4 Force',
                      currentItem?.timeframe || defaultTf,
                      currentItem?.signalCandle
                    );
                  }}
                  disabled={isSubmitting}
                  title={`按当前策略自动开仓方向(${isShortDir ? '做空' : '做多'})与数量(${autoOpenAmountLabel})立即一键开仓`}
                  className={`flex items-center gap-1.5 px-3 h-9 border rounded-lg text-xs font-bold transition-all shadow-sm ${
                    isSubmitting
                      ? 'bg-slate-800 border-slate-600 text-slate-300 cursor-not-allowed'
                      : isShortDir
                        ? 'bg-rose-600/90 hover:bg-rose-500 border-rose-400/50 text-white active:scale-95 cursor-pointer'
                        : 'bg-emerald-600/90 hover:bg-emerald-500 border-emerald-400/50 text-white active:scale-95 cursor-pointer'
                  }`}
                >
                  {isSubmitting ? <Check size={13} className="text-emerald-400" /> : <Zap size={13} className="fill-current" />}
                  <span>
                    {isSubmitting ? '已发开仓指令' : `一键开仓 (${isShortDir ? '空' : '多'} · ${autoOpenAmountLabel})`}
                  </span>
                </button>
              );
            })()}

            {viewType === 'SINGLE' && isList1To3Mode && selectedSymbol && (() => {
              const activeTf = matchedEmaSnap?.timeframe || currentItem?.timeframe || defaultTf;
              const isShortDir = emaQuickDecision.isShortDir;
              const tradeSide = isShortDir ? PositionSide.SHORT : PositionSide.LONG;
              const listNum = isList1Mode ? 1 : isList2Mode ? 2 : 3;
              const actionKey = `L${listNum}-${selectedSymbol}-${tradeSide}-${activeTf}`;
              const isSubmitting = submittingSymbolKey === actionKey;
              const isPendingConfirm = pendingConvergedConfirmKey === actionKey;
              const targetPrice = Number(matchedEmaSnap?.close || currentItem?.currentPrice || currentItem?.entryPrice || 0);
              const dirLabel = emaQuickDecision.isDivergenceClear
                ? isShortDir ? '空' : '多'
                : isShortDir ? '粘合/偏空' : '粘合/偏多';

              const fireQuickOpenOrder = () => {
                if (isSubmitting || !emaQuickDecision.ready) return;
                setPendingConvergedConfirmKey(null);
                setSubmittingSymbolKey(actionKey);
                setTimeout(() => setSubmittingSymbolKey((prev) => (prev === actionKey ? null : prev)), 2000);

                const entryEmas = matchedEmaSnap
                  ? {
                      ema10: matchedEmaSnap.ema10,
                      ema20: matchedEmaSnap.ema20,
                      ema30: matchedEmaSnap.ema30,
                      ema40: matchedEmaSnap.ema40,
                    }
                  : undefined;
                const reasonTag = `[列表${listNum}一键开仓] Manual L${listNum} EMA ${
                  emaQuickDecision.isDivergenceClear ? (isShortDir ? '空头发散' : '多头发散') : dirLabel
                }`;

                if (executeTradeSafe) {
                  executeTradeSafe(
                    selectedSymbol,
                    tradeSide,
                    targetPrice,
                    reasonTag,
                    activeTf,
                    currentItem?.signalCandle,
                    entryEmas
                  );
                } else if (typeof (window as any).openPositionManual === 'function') {
                  const fallbackAmt = parseFloat(autoOpenAmountLabel) || 10;
                  const fallbackQty = targetPrice > 0 ? fallbackAmt / targetPrice : 0;
                  (window as any).openPositionManual(selectedSymbol, tradeSide, fallbackQty, targetPrice, fallbackAmt);
                }
              };

              return (
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => {
                      if (isSubmitting || !emaQuickDecision.ready) return;
                      if (!emaQuickDecision.isDivergenceClear) {
                        setPendingConvergedConfirmKey(isPendingConfirm ? null : actionKey);
                        return;
                      }
                      fireQuickOpenOrder();
                    }}
                    disabled={isSubmitting || !emaQuickDecision.ready}
                    title={
                      !emaQuickDecision.ready
                        ? `正在获取 ${activeTf} 周期 EMA10/20/30/40 数据...`
                        : emaQuickDecision.isDivergenceClear
                          ? `EMA10/20/30/40 已形成${isShortDir ? '空头' : '多头'}发散 (${activeTf})，点击按默认金额(${autoOpenAmountLabel})一键开仓`
                          : `当前 ${activeTf} 周期均线粘合/未形成严格四线发散，偏向 ${isShortDir ? '做空' : '做多'}，点击后需二次确认开仓`
                    }
                    className={`flex items-center gap-1.5 px-3 h-9 border rounded-lg text-xs font-bold transition-all shadow-sm ${
                      !emaQuickDecision.ready || isSubmitting
                        ? 'bg-slate-800 border-slate-600 text-slate-300 cursor-not-allowed'
                        : isShortDir
                          ? emaQuickDecision.isDivergenceClear
                            ? 'bg-rose-600/90 hover:bg-rose-500 border-rose-400/50 text-white active:scale-95 cursor-pointer'
                            : 'bg-rose-900/70 hover:bg-rose-800/80 border-amber-400/70 text-rose-100 active:scale-95 cursor-pointer'
                          : emaQuickDecision.isDivergenceClear
                            ? 'bg-emerald-600/90 hover:bg-emerald-500 border-emerald-400/50 text-white active:scale-95 cursor-pointer'
                            : 'bg-emerald-900/70 hover:bg-emerald-800/80 border-amber-400/70 text-emerald-100 active:scale-95 cursor-pointer'
                    }`}
                  >
                    {isSubmitting ? <Check size={13} className="text-emerald-400" /> : <Zap size={13} className="fill-current" />}
                    <span>
                      {!emaQuickDecision.ready
                        ? 'EMA计算中...'
                        : isSubmitting
                          ? '开仓中...'
                          : `⚡ 一键开仓 (${dirLabel} · ${autoOpenAmountLabel})`}
                    </span>
                  </button>

                  {isPendingConfirm && !isSubmitting && (
                    <div className="flex items-center gap-1.5 px-2.5 h-9 rounded-lg bg-amber-950/90 border border-amber-500/60 text-[11px] text-amber-100 shadow-lg">
                      <AlertTriangle size={13} className="text-amber-400 shrink-0" />
                      <span className="whitespace-nowrap font-medium">均线粘合，确认{isShortDir ? '偏空' : '偏多'}开仓？</span>
                      <button
                        onClick={fireQuickOpenOrder}
                        className={`px-2 py-0.5 rounded text-[10px] font-bold text-white cursor-pointer ${
                          isShortDir ? 'bg-rose-600 hover:bg-rose-500' : 'bg-emerald-600 hover:bg-emerald-500'
                        }`}
                      >
                        确认
                      </button>
                      <button
                        onClick={() => setPendingConvergedConfirmKey(null)}
                        className="px-2 py-0.5 rounded text-[10px] font-bold bg-slate-800 hover:bg-slate-700 text-slate-300 cursor-pointer"
                      >
                        取消
                      </button>
                    </div>
                  )}
                </div>
              );
            })()}

            {viewType === 'SINGLE' && selectedSymbol && (
              <div className="flex items-center bg-[#0b0e11] border border-slate-700/50 rounded-lg overflow-hidden h-9 divide-x divide-slate-800 shadow-sm">
                <div className="px-3 flex flex-col justify-center min-w-[100px]">
                  <span className="text-[9px] text-slate-500 font-mono leading-none mb-0.5">
                    正在查看 {currentIndex >= 0 ? `${currentIndex + 1}/${filteredItems.length}` : ''}
                  </span>
                  <span className="text-xs font-bold text-white font-mono tracking-wider leading-none">
                    {selectedSymbol.replace('USDT', '')}
                  </span>
                </div>
                <div className="flex flex-col">
                  <button
                    onClick={handlePrev}
                    className="flex-1 px-2.5 hover:bg-slate-800 text-slate-400 hover:text-white transition-colors cursor-pointer"
                    title="上一个币种 (↑)"
                  >
                    <ChevronUp size={14} />
                  </button>
                  <button
                    onClick={handleNext}
                    className="flex-1 px-2.5 hover:bg-slate-800 text-slate-400 hover:text-white transition-colors cursor-pointer"
                    title="下一个币种 (↓)"
                  >
                    <ChevronDown size={14} />
                  </button>
                </div>
              </div>
            )}

            {viewType === 'SINGLE' && isList1Mode && selectedSymbol && (
              <div className="flex items-center gap-1 bg-[#0b0e11] border border-slate-700/60 rounded-lg p-1 h-9">
                {(['BOTTOM', 'TOP', 'SIDEWAYS'] as FoldedZoneType[]).map((z) => {
                  const label = z === 'BOTTOM' ? '+抄底区' : z === 'TOP' ? '+抄顶区' : '+横盘区';
                  const cls =
                    z === 'BOTTOM'
                      ? 'text-emerald-300 border-emerald-500/30 hover:bg-emerald-950/60'
                      : z === 'TOP'
                        ? 'text-rose-300 border-rose-500/30 hover:bg-rose-950/60'
                        : 'text-amber-300 border-amber-500/30 hover:bg-amber-950/60';
                  const isJustAdded = foldedZoneTip === z;
                  return (
                    <button
                      key={z}
                      type="button"
                      onClick={() => {
                        const px = Number(matchedEmaSnap?.close || currentItem?.currentPrice || currentItem?.entryPrice || 0);
                        foldedZoneStore.addManualSymbol(selectedSymbol, z, { price: px });
                        setFoldedZoneTip(z);
                        setTimeout(() => setFoldedZoneTip((prev) => (prev === z ? null : prev)), 1500);
                      }}
                      className={`px-2 py-0.5 rounded border text-[11px] font-bold whitespace-nowrap transition-colors cursor-pointer ${cls}`}
                      title={`手动将当前币种送入列表1「${label.replace('+', '')}」（不限成交额）`}
                    >
                      {isJustAdded ? '✓ 已入池' : label}
                    </button>
                  );
                })}
              </div>
            )}

            {viewType === 'SINGLE' && selectedSymbol && onAddToWatchlist && (() => {
              const cleanSym = selectedSymbol.replace('USDT', '');
              const isAdded = watchlist?.includes(cleanSym);
              return (
                <button
                  onClick={() => !isAdded && onAddToWatchlist(selectedSymbol)}
                  disabled={isAdded}
                  className={`flex items-center gap-1.5 px-3 h-9 border rounded-lg text-xs font-bold transition-all shadow-sm ${
                    isAdded
                      ? 'bg-emerald-950/20 border-emerald-500/30 text-emerald-400 cursor-not-allowed'
                      : 'bg-cyan-950/40 hover:bg-cyan-900/60 border-cyan-500/30 hover:border-cyan-400 text-cyan-400 hover:text-cyan-300 cursor-pointer'
                  }`}
                >
                  {isAdded ? <Check size={13} /> : <Plus size={13} />}
                  {isAdded ? '已在监控中' : '加入监控'}
                </button>
              );
            })()}

            <button
              onClick={onClose}
              className="p-1.5 hover:bg-slate-800/80 rounded-full text-slate-400 hover:text-white transition-colors group cursor-pointer"
              title="关闭 (Esc)"
            >
              <X size={22} className="group-hover:rotate-90 transition-transform duration-300" />
            </button>
          </div>
        </div>

        <div className="flex flex-1 overflow-hidden">
          {/* Sidebar */}
          <div className="w-60 border-r border-slate-800 flex flex-col bg-[#0b0e11] shrink-0">
            <div className="p-2.5 border-b border-slate-800/60 space-y-2">
              <div className="relative">
                <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-500" />
                <input
                  type="text"
                  placeholder="搜索币种 / 中文名..."
                  value={searchTerm}
                  onChange={(e) => {
                    setSearchTerm(e.target.value);
                    setGridPage(1);
                  }}
                  className="w-full bg-black/40 border border-slate-700/50 rounded-md py-1.5 pl-8 pr-3 text-xs text-white placeholder:text-slate-600 focus:outline-none focus:border-indigo-500/50 transition-colors"
                />
              </div>

              {/* Direction Filter */}
              <div className="grid grid-cols-3 gap-1 text-[10px] font-bold">
                {(['ALL', 'LONG', 'SHORT'] as const).map((d) => (
                  <button
                    key={d}
                    type="button"
                    onClick={() => {
                      setDirFilter(d);
                      setGridPage(1);
                    }}
                    className={`py-1 rounded border cursor-pointer transition-colors ${
                      dirFilter === d
                        ? d === 'LONG'
                          ? 'bg-emerald-950/60 border-emerald-500/50 text-emerald-300'
                          : d === 'SHORT'
                            ? 'bg-rose-950/60 border-rose-500/50 text-rose-300'
                            : 'bg-slate-700 border-slate-500 text-white'
                        : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {d === 'ALL' ? '全方向' : d === 'LONG' ? '只看多' : '只看空'}
                  </button>
                ))}
              </div>

              {/* Stage Filter (Formal vs Observing) */}
              {hasAnyStageBadges && (
                <div className="grid grid-cols-3 gap-1 text-[10px] font-bold">
                  {(['ALL', 'FORMAL', 'OBSERVE'] as const).map((st) => (
                    <button
                      key={st}
                      type="button"
                      onClick={() => {
                        setStageFilter(st);
                        setGridPage(1);
                      }}
                      className={`py-1 rounded border cursor-pointer transition-colors ${
                        stageFilter === st
                          ? 'bg-indigo-600/30 border-indigo-400/60 text-indigo-200'
                          : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {st === 'ALL' ? '全阶段' : st === 'FORMAL' ? '正式达标' : '蓄势·观察'}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="flex-1 overflow-y-auto custom-scrollbar p-1.5 space-y-1">
              {filteredItems.map((item, idx) => {
                const badge = getItemStageBadge(item);
                const dir = getItemDirection(item);
                return (
                  <button
                    key={`${item.symbol}-${item.timeframe || 'no-tf'}-${idx}`}
                    onClick={() => {
                      setSelectedItem(item);
                      setViewType('SINGLE');
                    }}
                    className={`w-full flex items-center justify-between px-2.5 py-2 rounded transition-all group cursor-pointer ${
                      isSelected(item)
                        ? 'bg-indigo-600 text-white shadow-lg shadow-indigo-500/20'
                        : 'text-slate-300 hover:bg-slate-800/80 hover:text-white'
                    }`}
                  >
                    <div className="flex flex-col items-start min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="text-[11px] font-bold font-mono tracking-wider">
                          {item.symbol.replace('USDT', '')}
                        </span>
                        {dir && (
                          <span
                            className={`text-[9px] px-1 rounded font-bold ${
                              isSelected(item)
                                ? 'bg-black/25 text-white'
                                : dir === 'LONG'
                                  ? 'bg-emerald-500/20 text-emerald-300'
                                  : 'bg-rose-500/20 text-rose-300'
                            }`}
                          >
                            {dir === 'LONG' ? '多' : '空'}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1 mt-0.5 flex-wrap">
                        {item.timeframe && (
                          <span className={`text-[9px] font-mono ${isSelected(item) ? 'text-indigo-100' : 'text-indigo-400'}`}>
                            {item.timeframe}
                          </span>
                        )}
                        {badge && (
                          <span
                            className={`text-[8.5px] px-1 rounded border font-bold ${
                              isSelected(item) ? 'bg-white/15 border-white/30 text-white' : badge.cls
                            }`}
                          >
                            {badge.text}
                          </span>
                        )}
                      </div>
                    </div>
                    <BarChart2 size={12} className={`shrink-0 transition-opacity ${isSelected(item) ? 'opacity-100' : 'opacity-0 group-hover:opacity-40'}`} />
                  </button>
                );
              })}
              {filteredItems.length === 0 && (
                <div className="text-center py-10 px-4">
                  <div className="text-[11px] text-slate-600 italic">未找到匹配币种</div>
                </div>
              )}
            </div>
          </div>

          {/* Main Area: Single Chart OR Multi-Chart Grid */}
          <div className="flex-1 bg-[#161a1e] relative flex flex-col overflow-hidden">
            {viewType === 'GRID' ? (
              <div className="flex-1 flex flex-col overflow-hidden bg-[#0b0e11]">
                {/* Grid Toolbar */}
                <div className="px-4 py-2.5 bg-[#12161c] border-b border-slate-800 flex flex-wrap items-center justify-between gap-2 shrink-0">
                  <div className="flex items-center gap-3 flex-wrap text-xs">
                    <div className="flex items-center gap-1.5">
                      <span className="text-slate-400 font-bold">周期:</span>
                      {(['FOLLOW', '5m', '15m', '1h', '4h', '1d'] as const).map((tfOpt) => (
                        <button
                          key={tfOpt}
                          type="button"
                          onClick={() => setGridTfOverride(tfOpt)}
                          className={`px-2 py-1 rounded border text-[11px] font-mono font-bold cursor-pointer transition-colors ${
                            gridTfOverride === tfOpt
                              ? 'bg-indigo-600 border-indigo-400 text-white'
                              : 'bg-slate-900 border-slate-700 text-slate-400 hover:text-white'
                          }`}
                        >
                          {tfOpt === 'FOLLOW' ? '随信号' : tfOpt}
                        </button>
                      ))}
                    </div>

                    <div className="flex items-center gap-1.5">
                      <span className="text-slate-400 font-bold">每页上限:</span>
                      {[4, 6, 9, 12].map((sz) => (
                        <button
                          key={sz}
                          type="button"
                          onClick={() => {
                            setGridPageSize(sz);
                            setGridPage(1);
                          }}
                          className={`px-2 py-1 rounded border text-[11px] font-mono font-bold cursor-pointer ${
                            cappedPageSize === sz
                              ? 'bg-cyan-600/30 border-cyan-400 text-cyan-200'
                              : 'bg-slate-900 border-slate-700 text-slate-400 hover:text-white'
                          }`}
                        >
                          {sz}图
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 text-xs">
                    <button
                      type="button"
                      onClick={() => setGridRefreshTick((t) => t + 1)}
                      className="flex items-center gap-1 px-2.5 py-1 rounded border border-slate-700 bg-slate-900 hover:bg-slate-800 text-slate-300 font-bold cursor-pointer"
                      title="重新检测缓存并补拉缺失图表"
                    >
                      <RefreshCw size={12} />
                      <span>刷新本页</span>
                    </button>

                    <div className="flex items-center gap-1 bg-slate-900 border border-slate-700 rounded-lg px-1.5 py-0.5">
                      <button
                        type="button"
                        disabled={gridPage <= 1}
                        onClick={() => setGridPage((p) => Math.max(1, p - 1))}
                        className="p-1 text-slate-300 hover:text-white disabled:opacity-30 cursor-pointer"
                      >
                        <ChevronLeft size={14} />
                      </button>
                      <span className="px-2 font-mono text-[11px] text-slate-300">
                        {gridPage} / {totalGridPages} 页
                      </span>
                      <button
                        type="button"
                        disabled={gridPage >= totalGridPages}
                        onClick={() => setGridPage((p) => Math.min(totalGridPages, p + 1))}
                        className="p-1 text-slate-300 hover:text-white disabled:opacity-30 cursor-pointer"
                      >
                        <ChevronRight size={14} />
                      </button>
                    </div>
                  </div>
                </div>

                {/* Grid Content */}
                <div className="flex-1 overflow-y-auto p-3 custom-scrollbar">
                  {pagedGridItems.length === 0 ? (
                    <div className="h-full flex flex-col items-center justify-center text-slate-500 text-xs">
                      当前筛选条件下暂无可展示的币种图表
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
                      {pagedGridItems.map((item, idx) => {
                        const tf = (gridTfOverride === 'FOLLOW' ? item.timeframe || defaultTf : gridTfOverride).toLowerCase();
                        const cardKey = `${normalizeSymbol(item.symbol)}:${tf}`;
                        const cardState = gridDataMap[cardKey] || { status: 'LOADING' as CardCacheStatus, bars: [], tf };
                        const dir = getItemDirection(item);
                        const badge = getItemStageBadge(item);
                        const cnName = getCoinChineseName(item.symbol);
                        const isAdded = watchlist?.includes(item.symbol.replace('USDT', ''));

                        return (
                          <div
                            key={`${cardKey}-${idx}`}
                            className="bg-[#11161d] border border-slate-800 hover:border-indigo-500/50 rounded-lg overflow-hidden flex flex-col shadow-md transition-colors"
                          >
                            {/* Card Header */}
                            <div className="px-2.5 py-2 bg-[#161c24] border-b border-slate-800/80 flex items-center justify-between gap-2">
                              <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                                <span className="text-xs font-bold font-mono text-white">
                                  {item.symbol.replace('USDT', '')}
                                </span>
                                {cnName && cnName !== normalizeSymbol(item.symbol) && (
                                  <span className="text-[10px] text-amber-300/80 truncate max-w-[70px]">{cnName}</span>
                                )}
                                <span className="px-1 py-0.5 rounded bg-slate-800 text-indigo-300 font-mono text-[9px] font-bold">
                                  {tf}
                                </span>
                                {dir && (
                                  <span
                                    className={`px-1 py-0.5 rounded text-[9px] font-bold border ${
                                      dir === 'LONG'
                                        ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                                        : 'bg-rose-500/15 text-rose-300 border-rose-500/30'
                                    }`}
                                  >
                                    {dir === 'LONG' ? '多' : '空'}
                                  </span>
                                )}
                                {badge && (
                                  <span className={`px-1 py-0.5 rounded border text-[9px] font-bold ${badge.cls}`}>
                                    {badge.text}
                                  </span>
                                )}
                                {item.triggerSources && item.triggerSources.length > 0 && (
                                  <TriggerSourceBadges sources={item.triggerSources} variant="xs" />
                                )}
                              </div>

                              <span
                                className={`text-[9px] font-mono px-1.5 py-0.5 rounded shrink-0 ${
                                  cardState.status === 'CACHED'
                                    ? 'bg-emerald-950/60 text-emerald-400 border border-emerald-500/25'
                                    : cardState.status === 'FETCHED'
                                      ? 'bg-indigo-950/60 text-indigo-300 border border-indigo-500/25'
                                      : cardState.status === 'LOADING'
                                        ? 'bg-slate-800 text-slate-300'
                                        : 'bg-amber-950/60 text-amber-300 border border-amber-500/30'
                                }`}
                              >
                                {cardState.status === 'CACHED'
                                  ? '缓存命中'
                                  : cardState.status === 'FETCHED'
                                    ? '实时加载'
                                    : cardState.status === 'LOADING'
                                      ? '加载中'
                                      : cardState.status === 'RATE_LIMITED'
                                        ? '限频等待'
                                        : '缺失'}
                              </span>
                            </div>

                            {/* Mini Canvas */}
                            <div
                              onClick={() => {
                                setSelectedItem(item);
                                setViewType('SINGLE');
                              }}
                              className="cursor-pointer hover:opacity-95 transition-opacity"
                              title="点击放大进入单图详看"
                            >
                              <MiniGridKlineCanvas
                                item={item}
                                bars={cardState.bars}
                                status={cardState.status}
                                errorText={cardState.errorText}
                              />
                            </div>

                            {/* Card Footer Actions */}
                            <div className="px-2.5 py-1.5 bg-[#12161c] border-t border-slate-800/70 flex items-center justify-between gap-2 text-[10px]">
                              <span className="font-mono text-slate-400">
                                现价: <strong className="text-slate-200">{formatPrice(Number(item.currentPrice || item.entryPrice || 0))}</strong>
                              </span>
                              <div className="flex items-center gap-1.5">
                                {onAddToWatchlist && (
                                  <button
                                    type="button"
                                    disabled={isAdded}
                                    onClick={() => !isAdded && onAddToWatchlist(item.symbol)}
                                    className={`px-1.5 py-0.5 rounded border font-bold cursor-pointer ${
                                      isAdded
                                        ? 'border-emerald-500/20 text-emerald-400/70 cursor-not-allowed'
                                        : 'border-cyan-500/30 bg-cyan-950/40 text-cyan-300 hover:bg-cyan-900/60'
                                    }`}
                                  >
                                    {isAdded ? '已监控' : '+监控'}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => eventBus.emit('OPEN_FUNNEL_INSPECTOR', { symbol: item.symbol })}
                                  className="px-1.5 py-0.5 rounded border border-cyan-500/30 bg-cyan-950/30 text-cyan-300 hover:text-white font-bold cursor-pointer flex items-center gap-0.5"
                                >
                                  <Filter size={10} />
                                  <span>透视</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setSelectedItem(item);
                                    setViewType('SINGLE');
                                  }}
                                  className="px-2 py-0.5 rounded border border-indigo-500/40 bg-indigo-600/25 hover:bg-indigo-600 text-indigo-200 hover:text-white font-bold cursor-pointer"
                                >
                                  单图详看
                                </button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            ) : selectedSymbol ? (
              <div key={`${selectedSymbol}-${currentItem?.timeframe}`} className="w-full h-full">
                <KlineChartModal
                  symbol={selectedSymbol}
                  initialTimeframe={currentItem?.timeframe || defaultTf}
                  highlightTf={currentItem?.timeframe}
                  limit={defaultLimit}
                  list2Config={list2Config}
                  list4Config={currentItem?.list4Config}
                  triggerSources={currentItem?.triggerSources}
                  disablePortal={true}
                  onClose={() => setSelectedItem(null)}
                  signals={modalSignals}
                  direction={currentItem?.direction || currentItem?.side}
                  side={currentItem?.side || currentItem?.direction}
                  entryPrice={currentItem?.entryPrice}
                  entryTime={currentItem?.entryTime}
                  signalCandle={currentItem?.signalCandle}
                  currentPrice={currentItem?.currentPrice}
                  highlightTime={currentItem?.highlightTime}
                  showAuditLines={isList5Mode ? false : Boolean(currentItem?.showAuditLines && !isPreWaitRestrictedItem(currentItem))}
                  extraLines={modalExtraLines}
                  appearedTime={currentItem?.appearedTime}
                  disappearedTime={currentItem?.disappearedTime}
                  lookbackDays={currentItem?.lookbackDays}
                  sidewaysDays={currentItem?.sidewaysDays}
                  source={
                    currentItem?.source ||
                    (title.includes('1') || title.includes('初筛')
                      ? 'list1'
                      : isList5Mode
                        ? 'list5'
                        : title.includes('2') || title.includes('防御')
                          ? currentItem?.isPreWait
                            ? 'list2_prewait'
                            : 'list2'
                          : title.includes('3') || title.includes('结构') || title.includes('深度')
                            ? 'list3'
                            : undefined)
                  }
                  isPreWait={isPreWaitRestrictedItem(currentItem)}
                  viewMode={(currentItem?.viewMode as 'SIGNAL' | 'TRADE') || (isList5Mode ? 'TRADE' : undefined)}
                  executeTradeSafe={executeTradeSafe}
                  onEmaSnapshot={setEmaSnapshot}
                />
              </div>
            ) : (
              <div className="w-full h-full flex flex-col items-center justify-center text-slate-600 bg-[#0b0e11]">
                <div className="relative mb-6">
                  <BarChart2 size={80} className="opacity-5 animate-pulse" />
                  <Maximize2 size={24} className="absolute inset-0 m-auto opacity-20" />
                </div>
                <p className="text-sm font-medium text-slate-500">请从左侧列表选择一个币种，或切换右上角「多图扫图」批量查看</p>
                <p className="text-[10px] text-slate-600 mt-2">提示：支持键盘 ↑ / ↓ 快速切换上下币种</p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
};
