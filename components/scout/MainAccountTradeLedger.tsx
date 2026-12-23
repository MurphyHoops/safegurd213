import React, { useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Clock,
  FlaskConical,
  Link2,
  Radar,
  RefreshCw,
  Rocket,
  Search,
} from 'lucide-react';
import { Position, PositionSide, TradeEvent, TradeLog } from '../../types';
import { normalizeSymbol } from '../../services/symbolUtils';
import { loadState } from '../../utils/persistence';
import { copySignalStore } from '../../src/copySignal/copySignalStore';
import {
  formatScoutDisplayLabel,
  ScoutAccountConfig,
  VirtualPositionSlot,
} from '../../src/copySignal/copySignalTypes';
import { LiveBridgeStateData, SimEngineReportData } from '../ScoutConfigPanel';

export type LedgerModeFilter = 'ALL' | 'SIMULATION' | 'LIVE';
export type LedgerStatusFilter = 'ALL' | 'OPEN' | 'CLOSED';

export interface MainAccountTradeLedgerProps {
  mainAccountIsLive: boolean;
  mainAccountExchange: 'BINANCE' | 'OKX';
  activePositions?: Position[];
  activeTradeLogs?: TradeLog[];
  realPrices?: Record<string, number>;
  getMarkPrice?: (symbol: string) => number | undefined;
  scouts?: ScoutAccountConfig[];
  liveBridgeState?: LiveBridgeStateData | null;
  simEngineReport?: SimEngineReportData | null;
}

type SyncStatus = 'SYNCED_OPEN' | 'POSITION_ONLY' | 'PENDING_VERIFY' | 'CLOSED';

interface ResolvedScoutSource {
  filterKey: string;
  label: string;
  detail?: string;
  kind: 'SCOUT' | 'SCOUT_GENERIC' | 'MANUAL' | 'UNKNOWN';
}

interface ScoutRefCandidate {
  mode: 'SIMULATION' | 'LIVE' | 'ANY';
  symbol: string;
  side: PositionSide;
  scoutId: string;
  scoutLabel: string;
  detail?: string;
  openedAt: number;
  closedAt?: number;
  isActive: boolean;
}

interface ScoutSourceIndex {
  scoutsById: Map<string, { label: string; rawName: string }>;
  candidatesBySymSide: Map<string, ScoutRefCandidate[]>;
}

interface UnifiedSubEvent {
  id: string;
  timestamp: number;
  action: string;
  price: number;
  amount: number;
  reason: string;
  pnlUsdt?: number;
  scoutSource: ResolvedScoutSource;
}

interface MainAccountLedgerRow {
  rowKey: string;
  mode: 'SIMULATION' | 'LIVE';
  symbol: string;
  direction: PositionSide;
  exchangeTag?: 'BINANCE' | 'OKX';
  isHedge: boolean;
  isReopened: boolean;
  isScoutSource: boolean;
  scoutSource: ResolvedScoutSource;
  actionLabel: string;
  actionKind: 'OPEN' | 'HEDGE_OPEN' | 'ADD' | 'CUT' | 'CLOSE' | 'HEDGE_CLOSE';
  syncStatus: SyncStatus;
  entryTimestamp: number;
  displayTimestamp: number;
  exitTimestamp?: number;
  qty: number;
  notionalUsdt: number;
  entryPrice: number;
  currentOrExitPrice: number;
  pnlUsdt?: number;
  /** 严格按无杠杆价格真实变动百分比计算（不乘杠杆倍数） */
  pnlPct?: number;
  reasonText: string;
  orderId?: string;
  subEvents: UnifiedSubEvent[];
}

function isActivePosition(p: Position | null | undefined): p is Position {
  return Boolean(
    p &&
      typeof p === 'object' &&
      p.symbol &&
      Number(p.amount || 0) > 0.0001 &&
      !p.isAmputatedToZero &&
      !p.isBeingClosed
  );
}

function formatDateTime(ts: number): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return '--';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '--';
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}:${ss}`;
}

function formatPrice(val: number): string {
  if (!Number.isFinite(val) || val <= 0) return '--';
  if (val >= 1000) return val.toFixed(2);
  if (val >= 1) return val.toFixed(4);
  if (val >= 0.01) return val.toFixed(5);
  return val.toFixed(6);
}

function formatQty(val: number): string {
  if (!Number.isFinite(val) || val <= 0) return '--';
  if (val >= 100) return val.toFixed(2);
  if (val >= 1) return val.toFixed(3);
  return val.toFixed(5);
}

function formatUsdt(val: number | undefined): string {
  if (val === undefined || !Number.isFinite(val)) return '--';
  return `${val >= 0 ? '' : '-'}$${Math.abs(val).toFixed(2)}`;
}

function formatSignedUsdt(val: number | undefined): string {
  if (val === undefined || !Number.isFinite(val)) return '--';
  const sign = val > 0 ? '+' : val < 0 ? '-' : '';
  return `${sign}${Math.abs(val).toFixed(2)} U`;
}

function formatSignedPct(val: number | undefined): string {
  if (val === undefined || !Number.isFinite(val)) return '--';
  const sign = val > 0 ? '+' : '';
  return `${sign}${val.toFixed(2)}%`;
}

function computeUnleveragedPnlPct(
  direction: PositionSide,
  entryPrice: number,
  targetPrice: number
): number | undefined {
  if (!Number.isFinite(entryPrice) || entryPrice <= 0) return undefined;
  if (!Number.isFinite(targetPrice) || targetPrice <= 0) return undefined;
  const dirSign = direction === PositionSide.SHORT ? -1 : 1;
  return ((targetPrice - entryPrice) / entryPrice) * 100 * dirSign;
}

function resolveActionMeta(log: TradeLog): {
  label: string;
  kind: MainAccountLedgerRow['actionKind'];
} {
  const role = log.log_role;
  if (role === 'HEDGE_CLOSE') return { label: '对冲平仓', kind: 'HEDGE_CLOSE' };
  if (role === 'MAIN_CLOSE') return { label: '平仓', kind: 'CLOSE' };
  if (role === 'PROCESS_CUT') return { label: '过程砍仓', kind: 'CUT' };
  if (role === 'PROCESS_REFILL') return { label: '加仓/补仓', kind: 'ADD' };
  if (role === 'HEDGE_OPEN') return { label: '对冲开仓', kind: 'HEDGE_OPEN' };
  if (role === 'MAIN_OPEN') return { label: '开仓', kind: 'OPEN' };

  if (log.status === 'CLOSED' || log.status === 'CLOSED_OPEN') {
    return log.is_hedge
      ? { label: '对冲平仓', kind: 'HEDGE_CLOSE' }
      : { label: '平仓', kind: 'CLOSE' };
  }
  return log.is_hedge
    ? { label: '对冲开仓', kind: 'HEDGE_OPEN' }
    : { label: '开仓', kind: 'OPEN' };
}

function resolveEventActionLabel(action: string): string {
  const up = (action || '').toUpperCase();
  if (up.includes('HEDGE') && up.includes('CLOSE')) return '对冲平仓';
  if (up.includes('HEDGE')) return '对冲开仓';
  if (up.includes('REFILL') || up.includes('DCA') || up.includes('ADD')) return '加仓/补仓';
  if (up.includes('CUT') || up.includes('AMPUTAT') || up.includes('REDUCE')) return '砍仓/减仓';
  if (up.includes('CLOSE')) return '平仓';
  if (up.includes('OPEN') || up.includes('ENTRY')) return '开仓';
  return action || '变动';
}

const SCOUT_UNKNOWN_SOURCE: ResolvedScoutSource = {
  filterKey: 'SCOUT_UNMATCHED',
  label: '侦察兵（未标明编号）',
  kind: 'SCOUT_GENERIC',
};

const MANUAL_SYSTEM_SOURCE: ResolvedScoutSource = {
  filterKey: 'MANUAL_SYSTEM',
  label: '手动/系统',
  kind: 'MANUAL',
};

const UNTAGGED_SOURCE: ResolvedScoutSource = {
  filterKey: 'UNKNOWN',
  label: '未标注来源',
  kind: 'UNKNOWN',
};

function buildScoutSourceDetail(parts: {
  traderNickname?: string;
  tagId?: string;
  lotId?: string;
  isolationKey?: string;
  scoutId?: string;
}): string | undefined {
  const segs: string[] = [];
  if (parts.traderNickname?.trim()) segs.push(parts.traderNickname.trim());
  if (parts.tagId?.trim()) segs.push(`标签:${parts.tagId.trim()}`);
  else if (parts.lotId?.trim()) segs.push(`批次:${parts.lotId.trim().slice(-8)}`);
  if (segs.length === 0 && parts.isolationKey?.trim()) {
    segs.push(`隔离:${parts.isolationKey.trim().slice(-14)}`);
  }
  if (segs.length === 0 && parts.scoutId?.trim()) {
    segs.push(parts.scoutId.trim());
  }
  return segs.length > 0 ? segs.join(' · ') : undefined;
}

function buildScoutSourceIndex(
  scouts: ScoutAccountConfig[] | undefined,
  slots: VirtualPositionSlot[] | undefined,
  liveBridgeState: LiveBridgeStateData | null | undefined,
  simEngineReport: SimEngineReportData | null | undefined
): ScoutSourceIndex {
  const scoutsById = new Map<string, { label: string; rawName: string }>();
  const candidatesBySymSide = new Map<string, ScoutRefCandidate[]>();

  const pushCandidate = (cand: ScoutRefCandidate) => {
    const key = `${normalizeSymbol(cand.symbol)}_${cand.side}`;
    const list = candidatesBySymSide.get(key);
    if (list) list.push(cand);
    else candidatesBySymSide.set(key, [cand]);
  };

  if (Array.isArray(scouts)) {
    for (const sc of scouts) {
      if (!sc?.id) continue;
      scoutsById.set(sc.id, {
        label: formatScoutDisplayLabel(sc),
        rawName: sc.name || sc.id,
      });
    }
  }

  const resolveLabel = (scoutId: string, fallbackName?: string): string => {
    const cleanId = scoutId.split('__TRG__')[0] || scoutId;
    const known = scoutsById.get(scoutId) || scoutsById.get(cleanId);
    if (known?.label) return known.label;
    return (fallbackName || cleanId || '侦察兵').trim();
  };

  if (Array.isArray(slots)) {
    for (const slot of slots) {
      if (!slot?.symbol) continue;
      const side = slot.positionSide === 'SHORT' ? PositionSide.SHORT : PositionSide.LONG;
      const parentId = (slot.scoutId || '').split('__TRG__')[0] || slot.scoutId || '';
      const mode: ScoutRefCandidate['mode'] =
        slot.runMode === 'LIVE' ? 'LIVE' : slot.runMode === 'SIMULATION' ? 'SIMULATION' : 'ANY';
      pushCandidate({
        mode,
        symbol: slot.symbol,
        side,
        scoutId: parentId || slot.scoutId || 'SCOUT_UNMATCHED',
        scoutLabel: resolveLabel(parentId, slot.scoutName),
        detail: buildScoutSourceDetail({
          traderNickname: slot.traderNickname,
          lotId: slot.lotId,
          isolationKey: slot.isolationKey,
          scoutId: parentId,
        }),
        openedAt: Number(slot.openedAt || 0),
        closedAt: Number(slot.closedAt || 0) || undefined,
        isActive: slot.status === 'ACTIVE' || !slot.closedAt,
      });
    }
  }

  if (liveBridgeState) {
    const liveSlots = [
      ...(Array.isArray(liveBridgeState.activeSlots) ? liveBridgeState.activeSlots : []),
      ...(Array.isArray(liveBridgeState.recentClosedSlots) ? liveBridgeState.recentClosedSlots : []),
    ];
    for (const slot of liveSlots) {
      if (!slot?.symbol) continue;
      const side = slot.positionSide === 'SHORT' ? PositionSide.SHORT : PositionSide.LONG;
      const parentId = slot.parentScoutId || (slot.scoutId || '').split('__TRG__')[0] || slot.scoutId || '';
      const isClosed = /CLOSE|CLOSED/i.test(String(slot.status || ''));
      pushCandidate({
        mode: 'LIVE',
        symbol: slot.symbol,
        side,
        scoutId: parentId || slot.scoutId || 'SCOUT_UNMATCHED',
        scoutLabel: resolveLabel(parentId, slot.scoutName),
        detail: buildScoutSourceDetail({
          traderNickname: slot.traderNickname || slot.boundTraderNickname,
          tagId: slot.tagId,
          lotId: slot.lotId,
          isolationKey: slot.isolationKey,
          scoutId: parentId,
        }),
        openedAt: Number(slot.openedAt || 0),
        isActive: !isClosed,
      });
    }
  }

  if (simEngineReport?.reportsByScout) {
    for (const [reportScoutId, report] of Object.entries(simEngineReport.reportsByScout)) {
      if (!report) continue;
      const parentId = reportScoutId.split('__TRG__')[0] || reportScoutId;
      const openList = [
        ...(Array.isArray(report.openPositions?.protected) ? report.openPositions.protected : []),
        ...(Array.isArray(report.openPositions?.baseline) ? report.openPositions.baseline : []),
      ];
      for (const pos of openList) {
        if (!pos?.symbol) continue;
        const side = pos.positionSide === 'SHORT' ? PositionSide.SHORT : PositionSide.LONG;
        pushCandidate({
          mode: 'SIMULATION',
          symbol: pos.symbol,
          side,
          scoutId: parentId,
          scoutLabel: resolveLabel(parentId, report.scoutName),
          detail: buildScoutSourceDetail({
            traderNickname: pos.traderNickname || report.boundTraderNickname,
            lotId: pos.lotId,
            isolationKey: pos.isolationKey,
            scoutId: parentId,
          }),
          openedAt: Number(pos.openedAt || 0),
          isActive: true,
        });
      }
      if (Array.isArray(report.trades)) {
        for (const tr of report.trades) {
          if (!tr?.symbol) continue;
          const side = tr.positionSide === 'SHORT' ? PositionSide.SHORT : PositionSide.LONG;
          pushCandidate({
            mode: 'SIMULATION',
            symbol: tr.symbol,
            side,
            scoutId: parentId,
            scoutLabel: resolveLabel(parentId, report.scoutName),
            detail: buildScoutSourceDetail({
              traderNickname: tr.traderNickname || report.boundTraderNickname,
              lotId: tr.lotId,
              isolationKey: tr.isolationKey,
              scoutId: parentId,
            }),
            openedAt: Number(tr.timestamp || 0),
            isActive: false,
          });
        }
      }
    }
  }

  return { scoutsById, candidatesBySymSide };
}

function parseScoutNameFromText(text: string): string | null {
  if (!text) return null;
  // 排除泛化的默认占位文案（App.tsx 欧易默认兜底字符串含“侦察兵/策略”）
  const cleanedText = text.replace(/侦察兵\/策略欧易开仓成交/g, '');

  const takeoverMatch = cleanedText.match(/侦察兵防爆接管[:：]\s*([^\s|,()（）]+)/);
  if (takeoverMatch?.[1]) return takeoverMatch[1].trim();

  const bracketMatch = cleanedText.match(/\[(?:SCOUT|COPY_SIGNAL)\s*[:：]\s*([^\]]+)\]/i);
  if (bracketMatch?.[1]) return bracketMatch[1].trim();

  const directMatch = cleanedText.match(/侦察兵[:：]?\s*([A-Za-z0-9_\u4e00-\u9fa5-]{1,18})/);
  if (directMatch?.[1]) {
    const candidate = directMatch[1].trim();
    if (
      !/^(信号|映射|独立|跟单|模拟|实盘|通道|同步|开仓|平仓|防爆|接管|空|多|槽位|来源|数据|筛选|策略)$/.test(
        candidate
      )
    ) {
      return `侦察兵${candidate.replace(/^侦察兵/, '')}`;
    }
  }
  return null;
}

/**
 * 收集开仓/来源属性文本（不包含“手动平仓/止盈止损”等平仓动作原因，防止误判侦察兵主仓）
 */
function collectOriginText(log?: TradeLog, pos?: Position, fallbackReasonText?: string): string {
  const sigDetails = (log?.signal_details || {}) as Record<string, any>;
  const openEventReasons = Array.isArray(log?.events)
    ? log.events
        .filter((ev) => /OPEN|ENTRY|开仓|进场|接管|SCOUT|COPY_SIGNAL/i.test(String(ev?.action || '') + ' ' + String(ev?.reason || '')))
        .map((ev) => String(ev?.reason || ''))
    : [];
  return [
    pos?.triggerReason || '',
    pos?.strategyId || '',
    sigDetails.reason || '',
    ...openEventReasons,
    log?.status === 'OPEN' && !log?.exit_timestamp ? log?.exit_reason || '' : '',
    !log?.exit_timestamp ? fallbackReasonText || '' : '',
  ]
    .filter(Boolean)
    .join(' | ');
}

function detectExplicitChannel(
  log?: TradeLog,
  pos?: Position,
  originText?: string
): 'SCOUT' | 'MANUAL' | 'SCANNER_TERMINAL' | null {
  const sigDetails = (log?.signal_details || {}) as Record<string, any>;
  const logAny = (log || {}) as Record<string, any>;
  const explicit = pos?.sourceChannel || sigDetails.sourceChannel || logAny.sourceChannel;
  if (explicit === 'SCOUT' || explicit === 'MANUAL' || explicit === 'SCANNER_TERMINAL') {
    return explicit;
  }
  if (pos?.isManual === true) {
    return 'MANUAL';
  }

  const cleanOrigin = String(originText || '').replace(/侦察兵\/策略欧易开仓成交/g, '');
  if (
    /侦察兵信号同步开仓|侦察兵映射跟单|侦察兵防爆接管|\[(?:SCOUT|COPY_SIGNAL)/i.test(cleanOrigin) ||
    /COPY_SIGNAL/i.test(cleanOrigin)
  ) {
    return 'SCOUT';
  }
  if (/手动开仓|手动欧易开仓|手动币安开仓|MANUAL_OPEN|\bMANUAL\b/i.test(cleanOrigin)) {
    return 'MANUAL';
  }
  if (
    /列表\s*[1-6]|信号初筛开仓|全域扫描|SCANNER_TERMINAL|回测扫描|批量\/立即开仓成交/i.test(
      cleanOrigin
    )
  ) {
    return 'SCANNER_TERMINAL';
  }
  return null;
}

function resolveScoutSourceFromMeta(params: {
  mode: 'SIMULATION' | 'LIVE';
  symbol: string;
  direction: PositionSide;
  entryTimestamp: number;
  exitTimestamp?: number;
  isOpen: boolean;
  reasonText: string;
  log?: TradeLog;
  pos?: Position;
  index: ScoutSourceIndex;
  fallbackSource?: ResolvedScoutSource;
  allowHeuristicMatch?: boolean;
}): ResolvedScoutSource {
  const {
    mode,
    symbol,
    direction,
    entryTimestamp,
    exitTimestamp,
    isOpen,
    reasonText,
    log,
    pos,
    index,
    fallbackSource,
    allowHeuristicMatch = true,
  } = params;

  const sigDetails = (log?.signal_details || {}) as Record<string, any>;
  const posAny = (pos || {}) as Record<string, any>;
  const originText = collectOriginText(log, pos, reasonText);
  const explicitChannel = detectExplicitChannel(log, pos, originText);

  // 0. 显式非侦察兵通道（手动 / 全域扫描终端）或父主仓已归属非侦察兵时绝对拦截，严禁被同币种/同方向侦察兵槽位误匹配
  if (
    explicitChannel === 'MANUAL' ||
    explicitChannel === 'SCANNER_TERMINAL' ||
    (explicitChannel !== 'SCOUT' && fallbackSource?.kind === 'MANUAL')
  ) {
    return MANUAL_SYSTEM_SOURCE;
  }

  // 1. 优先读取交易记录/持仓对象上的显式侦察兵字段
  const rawScoutId = String(
    sigDetails.parentScoutId ||
      sigDetails.scoutId ||
      posAny.parentScoutId ||
      posAny.scoutId ||
      ''
  ).trim();
  const rawScoutName = String(
    sigDetails.scoutName || posAny.scoutName || ''
  ).trim();
  const rawDetail = buildScoutSourceDetail({
    traderNickname: String(sigDetails.traderNickname || posAny.traderNickname || '').trim() || undefined,
    tagId: String(sigDetails.tagId || posAny.tagId || '').trim() || undefined,
    lotId: String(sigDetails.lotId || posAny.lotId || '').trim() || undefined,
    isolationKey: String(sigDetails.isolationKey || posAny.isolationKey || '').trim() || undefined,
    scoutId: rawScoutId || undefined,
  });

  if (rawScoutId || rawScoutName) {
    const cleanId = rawScoutId ? rawScoutId.split('__TRG__')[0] || rawScoutId : '';
    const known = cleanId ? index.scoutsById.get(cleanId) || index.scoutsById.get(rawScoutId) : undefined;
    const label = known?.label || rawScoutName || cleanId || '侦察兵';
    return {
      filterKey: cleanId || `NAME:${label}`,
      label,
      detail: rawDetail,
      kind: 'SCOUT',
    };
  }

  // 2. 尝试从开仓/来源理由文本解析侦察兵名称（排除泛化占位文案）
  const combinedOriginText = [originText, reasonText]
    .filter(Boolean)
    .join(' | ')
    .replace(/侦察兵\/策略欧易开仓成交/g, '');

  const parsedName = parseScoutNameFromText(combinedOriginText);
  if (parsedName) {
    let matchedId = '';
    for (const [id, meta] of index.scoutsById.entries()) {
      if (meta.rawName === parsedName || meta.label === parsedName || meta.label.startsWith(parsedName)) {
        matchedId = id;
        break;
      }
    }
    return {
      filterKey: matchedId || `NAME:${parsedName}`,
      label: matchedId ? index.scoutsById.get(matchedId)!.label : parsedName,
      detail: rawDetail,
      kind: 'SCOUT',
    };
  }

  const isScoutHint = Boolean(
    explicitChannel === 'SCOUT' ||
      /侦察兵信号同步开仓|侦察兵映射跟单|侦察兵防爆接管|COPY_SIGNAL|\[SCOUT/i.test(
        combinedOriginText
      ) ||
      fallbackSource?.kind === 'SCOUT' ||
      fallbackSource?.kind === 'SCOUT_GENERIC'
  );

  // 3. 通过严格模式隔离 + 同币种 + 同方向 + 时间窗口交叉反查侦察兵槽位/桥接/模拟报告
  if (allowHeuristicMatch) {
    const key = `${normalizeSymbol(symbol)}_${direction}`;
    const candidates = (index.candidatesBySymSide.get(key) || []).filter((c) => {
      if (c.mode === mode) return true;
      // 未标注模式的旧槽位仅在已明确具备侦察兵来源线索时参与匹配
      return c.mode === 'ANY' && isScoutHint;
    });
    if (candidates.length > 0) {
      const refTs = entryTimestamp || exitTimestamp || 0;
      const MAX_SCOUT_MATCH_DELTA_MS = isScoutHint ? 30 * 60 * 1000 : 2 * 60 * 1000;
      let best: ScoutRefCandidate | null = null;
      let bestScore = Number.POSITIVE_INFINITY;
      for (const c of candidates) {
        if (isOpen && c.isActive && isScoutHint) {
          const delta = refTs > 0 && c.openedAt > 0 ? Math.abs(c.openedAt - refTs) : 0;
          if (delta < bestScore) {
            bestScore = delta;
            best = c;
          }
          continue;
        }
        if (refTs > 0 && c.openedAt > 0) {
          const delta = Math.abs(c.openedAt - refTs);
          const insideWindow = Boolean(
            isScoutHint &&
              c.closedAt &&
              refTs >= c.openedAt - 60000 &&
              refTs <= c.closedAt + 60000
          );
          if ((insideWindow || delta <= MAX_SCOUT_MATCH_DELTA_MS) && delta < bestScore) {
            bestScore = insideWindow ? delta * 0.5 : delta;
            best = c;
          }
        }
      }
      if (best) {
        return {
          filterKey: best.scoutId,
          label: best.scoutLabel,
          detail: best.detail || rawDetail,
          kind: 'SCOUT',
        };
      }
    }
  }

  // 4. 若提供了父行来源（用于子轨迹或关联对冲/减仓单继承），优先沿用父行
  if (fallbackSource && fallbackSource.kind !== 'UNKNOWN') {
    return fallbackSource;
  }

  // 5. 明确兜底标注（不留空白、不误判）
  if (isScoutHint) {
    return rawDetail
      ? { ...SCOUT_UNKNOWN_SOURCE, detail: rawDetail }
      : SCOUT_UNKNOWN_SOURCE;
  }
  if (
    /手动|MANUAL|SCANNER|扫描器|强平|止盈|止损|对冲|救赎|砍仓|补仓|系统/i.test(combinedOriginText)
  ) {
    return MANUAL_SYSTEM_SOURCE;
  }
  return UNTAGGED_SOURCE;
}

function buildSubEvents(
  log: TradeLog,
  prefixKey: string,
  rowContext: {
    mode: 'SIMULATION' | 'LIVE';
    symbol: string;
    direction: PositionSide;
    parentSource: ResolvedScoutSource;
    index: ScoutSourceIndex;
  }
): UnifiedSubEvent[] {
  const list: UnifiedSubEvent[] = [];
  if (Array.isArray(log.events)) {
    log.events.forEach((ev: TradeEvent, idx: number) => {
      if (!ev || typeof ev !== 'object') return;
      const reason = String(ev.reason || '');
      const evSource = resolveScoutSourceFromMeta({
        mode: rowContext.mode,
        symbol: rowContext.symbol,
        direction: rowContext.direction,
        entryTimestamp: Number(ev.timestamp || 0),
        isOpen: false,
        reasonText: reason,
        index: rowContext.index,
        fallbackSource: rowContext.parentSource,
      });
      list.push({
        id: `${prefixKey}_ev_${idx}_${ev.timestamp || 0}`,
        timestamp: Number(ev.timestamp || 0),
        action: resolveEventActionLabel(ev.action),
        price: Number(ev.price || 0),
        amount: Number(ev.amount || 0),
        reason,
        pnlUsdt: typeof ev.pnl === 'number' && Number.isFinite(ev.pnl) ? ev.pnl : undefined,
        scoutSource: evSource,
      });
    });
  }
  if (Array.isArray(log.dcaRecords)) {
    log.dcaRecords.forEach((dca, idx) => {
      if (!dca || typeof dca !== 'object') return;
      const alreadyHasTimestamp = list.some(
        (item) => item.action === '加仓/补仓' && Math.abs(item.timestamp - dca.timestamp) < 2000
      );
      if (alreadyHasTimestamp) return;
      const approxQty = dca.price > 0 ? dca.addAmountUsdt / dca.price : 0;
      const reason = String(dca.reason || dca.triggerModeLabel || '智能补仓');
      const dcaSource = resolveScoutSourceFromMeta({
        mode: rowContext.mode,
        symbol: rowContext.symbol,
        direction: rowContext.direction,
        entryTimestamp: Number(dca.timestamp || 0),
        isOpen: false,
        reasonText: reason,
        index: rowContext.index,
        fallbackSource: rowContext.parentSource,
      });
      list.push({
        id: `${prefixKey}_dca_${dca.id || idx}`,
        timestamp: Number(dca.timestamp || 0),
        action: `第${dca.count}次补仓`,
        price: Number(dca.price || 0),
        amount: approxQty,
        reason,
        scoutSource: dcaSource,
      });
    });
  }
  return list.sort((a, b) => b.timestamp - a.timestamp);
}

function renderScoutSourceBadge(src: ResolvedScoutSource, compact = false): React.ReactNode {
  if (src.kind === 'SCOUT') {
    return (
      <span
        className={`inline-flex items-center gap-1 rounded border font-bold bg-cyan-500/15 text-cyan-200 border-cyan-500/40 ${
          compact ? 'px-1.5 py-0.5 text-[9px]' : 'px-1.5 py-0.5 text-[10px]'
        }`}
        title={src.detail ? `${src.label}（${src.detail}）` : src.label}
      >
        <Radar size={compact ? 9 : 10} className="shrink-0 text-cyan-300" />
        <span className="truncate max-w-[110px]">{src.label}</span>
      </span>
    );
  }
  if (src.kind === 'SCOUT_GENERIC') {
    return (
      <span
        className={`inline-flex items-center gap-1 rounded border font-bold bg-sky-500/15 text-sky-200 border-sky-500/35 ${
          compact ? 'px-1.5 py-0.5 text-[9px]' : 'px-1.5 py-0.5 text-[10px]'
        }`}
        title="已标记为侦察兵通道，但历史记录未附带具体侦察兵编号"
      >
        <Radar size={compact ? 9 : 10} className="shrink-0 text-sky-300" />
        <span>{src.label}</span>
      </span>
    );
  }
  if (src.kind === 'MANUAL') {
    return (
      <span
        className={`inline-flex items-center rounded border font-bold bg-slate-800/90 text-slate-300 border-slate-600/70 ${
          compact ? 'px-1.5 py-0.5 text-[9px]' : 'px-1.5 py-0.5 text-[10px]'
        }`}
      >
        {src.label}
      </span>
    );
  }
  return (
    <span
      className={`inline-flex items-center rounded border border-dashed font-bold bg-slate-900/60 text-slate-400 border-slate-700 ${
        compact ? 'px-1.5 py-0.5 text-[9px]' : 'px-1.5 py-0.5 text-[10px]'
      }`}
      title="该记录未记录侦察兵编号或手动标识（常见于历史老数据）"
    >
      {src.label}
    </span>
  );
}

function buildModeRows(
  mode: 'SIMULATION' | 'LIVE',
  rawPositions: Position[],
  rawTradeLogs: TradeLog[],
  realPrices: Record<string, number> | undefined,
  getMarkPrice: ((symbol: string) => number | undefined) | undefined,
  fallbackExchange: 'BINANCE' | 'OKX',
  scoutSourceIndex: ScoutSourceIndex
): {
  rows: MainAccountLedgerRow[];
  activePosCount: number;
  openRowCount: number;
  closedRowCount: number;
  excludedNonScoutPosCount: number;
  excludedNonScoutLogCount: number;
} {
  const activePositions = (Array.isArray(rawPositions) ? rawPositions : []).filter(isActivePosition);
  const tradeLogs = (Array.isArray(rawTradeLogs) ? rawTradeLogs : []).filter(
    (l): l is TradeLog => Boolean(l && typeof l === 'object' && l.symbol)
  );

  // 索引当前活跃持仓，供开平仓记录精确核验同步状态（显式标注非侦察兵的仓位绝不按 sym_side 误绑定到侦察兵日志）
  const posByEntryId = new Map<string, Position>();
  const posBySymSide = new Map<string, Position>();
  for (const pos of activePositions) {
    const cleanSym = normalizeSymbol(pos.symbol);
    if (pos.entryId) posByEntryId.set(pos.entryId, pos);
    posBySymSide.set(`${cleanSym}_${pos.side}`, pos);
  }

  // 预解析所有持仓的来源，并建立 entryId -> 来源映射，使对冲单/砍仓/补仓子日志可准确继承主仓归属
  const sourceByEntryId = new Map<string, ResolvedScoutSource>();
  const scoutPosKeySet = new Set<string>();
  let excludedNonScoutPosCount = 0;

  for (const pos of activePositions) {
    const cleanSym = normalizeSymbol(pos.symbol);
    const direction = pos.side === PositionSide.SHORT ? PositionSide.SHORT : PositionSide.LONG;
    const posKey = pos.entryId || `${cleanSym}_${direction}`;
    const posSrc = resolveScoutSourceFromMeta({
      mode,
      symbol: cleanSym,
      direction,
      entryTimestamp: Number(pos.entryTime || 0),
      isOpen: true,
      reasonText: String(pos.triggerReason || ''),
      pos,
      index: scoutSourceIndex,
    });
    if (pos.entryId) sourceByEntryId.set(pos.entryId, posSrc);
    if (posSrc.kind === 'SCOUT' || posSrc.kind === 'SCOUT_GENERIC') {
      scoutPosKeySet.add(posKey);
    } else {
      excludedNonScoutPosCount += 1;
    }
  }

  // 对非对冲/主开仓日志预建 entry_id 归属表，供同链路的对冲单/过程砍补单继承
  for (const log of tradeLogs) {
    if (!log.entry_id) continue;
    if (sourceByEntryId.has(log.entry_id)) continue;
    const cleanSym = normalizeSymbol(log.symbol);
    const direction = log.direction === PositionSide.SHORT ? PositionSide.SHORT : PositionSide.LONG;
    const matchedPos = posByEntryId.get(log.entry_id);
    const preSrc = resolveScoutSourceFromMeta({
      mode,
      symbol: cleanSym,
      direction,
      entryTimestamp: Number(log.entry_timestamp || 0),
      exitTimestamp: Number(log.exit_timestamp || 0) || undefined,
      isOpen: log.status === 'OPEN',
      reasonText: String(log.exit_reason || matchedPos?.triggerReason || ''),
      log,
      pos: matchedPos,
      index: scoutSourceIndex,
    });
    if (preSrc.kind !== 'UNKNOWN') {
      sourceByEntryId.set(log.entry_id, preSrc);
    }
  }

  const matchedPosKeys = new Set<string>();
  const rows: MainAccountLedgerRow[] = [];
  let excludedNonScoutLogCount = 0;

  const resolveLivePrice = (sym: string, pos?: Position): number => {
    const fromMap = realPrices ? Number(realPrices[sym] || 0) : 0;
    if (fromMap > 0) return fromMap;
    const fromFn = getMarkPrice ? Number(getMarkPrice(sym) || 0) : 0;
    if (fromFn > 0) return fromFn;
    const fromPos = pos ? Number(pos.markPrice || pos.currentPrice || pos.entryPrice || 0) : 0;
    return fromPos > 0 ? fromPos : 0;
  };

  for (let i = 0; i < tradeLogs.length; i += 1) {
    const log = tradeLogs[i];
    const cleanSym = normalizeSymbol(log.symbol);
    const direction = log.direction === PositionSide.SHORT ? PositionSide.SHORT : PositionSide.LONG;
    const symSideKey = `${cleanSym}_${direction}`;
    const actionMeta = resolveActionMeta(log);
    const isLogOpen = log.status === 'OPEN';
    const isProcessEntry = log.log_role === 'PROCESS_CUT' || log.log_role === 'PROCESS_REFILL';

    let matchedPos: Position | undefined;
    if (isLogOpen && !isProcessEntry) {
      matchedPos = log.entry_id ? posByEntryId.get(log.entry_id) : undefined;
      if (!matchedPos) {
        const candidatePos = posBySymSide.get(symSideKey);
        if (candidatePos) {
          const logExplicit = detectExplicitChannel(log, undefined, collectOriginText(log, undefined, log.exit_reason));
          const posExplicit = detectExplicitChannel(undefined, candidatePos, collectOriginText(undefined, candidatePos));
          // 仅在来源不冲突时才按 sym_side 绑定活跃持仓，避免跨阶段同币种仓位误绑
          const conflict =
            (logExplicit === 'SCOUT' && (posExplicit === 'MANUAL' || posExplicit === 'SCANNER_TERMINAL')) ||
            ((logExplicit === 'MANUAL' || logExplicit === 'SCANNER_TERMINAL') && posExplicit === 'SCOUT');
          if (!conflict) matchedPos = candidatePos;
        }
      }
      if (matchedPos) {
        matchedPosKeys.add(matchedPos.entryId || `${normalizeSymbol(matchedPos.symbol)}_${matchedPos.side}`);
      }
    }

    const parentEntrySource =
      (log.main_entry_id && sourceByEntryId.get(log.main_entry_id)) ||
      (log.parent_entry_id && sourceByEntryId.get(log.parent_entry_id)) ||
      (log.entry_id && sourceByEntryId.get(log.entry_id)) ||
      undefined;

    const entryTs = Number(log.entry_timestamp || 0);
    const exitTs = Number(log.exit_timestamp || 0) || undefined;
    const reasonText = String(
      log.exit_reason ||
        matchedPos?.triggerReason ||
        (isLogOpen ? (matchedPos ? '与当前持仓实时同步' : '记录为开仓，待持仓核验') : '')
    ).trim();

    const scoutSource = resolveScoutSourceFromMeta({
      mode,
      symbol: cleanSym,
      direction,
      entryTimestamp: entryTs,
      exitTimestamp: exitTs,
      isOpen: Boolean(matchedPos || isLogOpen),
      reasonText,
      log,
      pos: matchedPos,
      index: scoutSourceIndex,
      fallbackSource: parentEntrySource,
    });
    const isScoutSource = scoutSource.kind === 'SCOUT' || scoutSource.kind === 'SCOUT_GENERIC';

    // 侦察兵板块日志严格隔离：仅保留侦察兵信号产生的记录，不混入全域扫描终端/手动/未知来源
    if (!isScoutSource) {
      excludedNonScoutLogCount += 1;
      continue;
    }

    const entryPrice = Number(matchedPos?.entryPrice || log.entry_price || 0);
    const liveOrExitPrice = matchedPos
      ? resolveLivePrice(cleanSym, matchedPos)
      : Number(log.exit_price || (isLogOpen ? resolveLivePrice(cleanSym) : 0) || entryPrice);

    const qty = matchedPos
      ? Number(matchedPos.amount || 0)
      : Number(
          log.current_amount ||
            (entryPrice > 0 && Number(log.cost_usdt || 0) > 0
              ? Number(log.cost_usdt) / entryPrice
              : 0)
        );
    const notionalUsdt = matchedPos
      ? qty * (liveOrExitPrice > 0 ? liveOrExitPrice : entryPrice)
      : Number(log.cost_usdt || 0) > 0
        ? Number(log.cost_usdt)
        : qty * entryPrice;

    const dirSign = direction === PositionSide.SHORT ? -1 : 1;
    let pnlUsdt: number | undefined;
    let pnlPct: number | undefined;

    if (matchedPos) {
      if (liveOrExitPrice > 0 && entryPrice > 0 && qty > 0) {
        pnlUsdt = (liveOrExitPrice - entryPrice) * qty * dirSign;
        pnlPct = computeUnleveragedPnlPct(direction, entryPrice, liveOrExitPrice);
      } else {
        pnlUsdt = Number.isFinite(matchedPos.unrealizedPnL) ? matchedPos.unrealizedPnL : undefined;
        pnlPct = Number.isFinite(matchedPos.unrealizedPnLPercentage)
          ? matchedPos.unrealizedPnLPercentage
          : undefined;
      }
    } else if (log.status === 'CLOSED' || log.status === 'CLOSED_OPEN' || isProcessEntry) {
      pnlUsdt =
        typeof log.profit_usdt === 'number' && Number.isFinite(log.profit_usdt)
          ? log.profit_usdt
          : undefined;
      pnlPct =
        computeUnleveragedPnlPct(direction, Number(log.entry_price || 0), Number(log.exit_price || 0)) ??
        (typeof log.profit_percent === 'number' && Number.isFinite(log.profit_percent)
          ? log.profit_percent
          : undefined);
    } else if (isLogOpen && liveOrExitPrice > 0 && entryPrice > 0) {
      pnlPct = computeUnleveragedPnlPct(direction, entryPrice, liveOrExitPrice);
      if (qty > 0) pnlUsdt = (liveOrExitPrice - entryPrice) * qty * dirSign;
    }

    const syncStatus: SyncStatus = isProcessEntry
      ? 'CLOSED'
      : isLogOpen
        ? matchedPos
          ? 'SYNCED_OPEN'
          : 'PENDING_VERIFY'
        : 'CLOSED';

    const rowKey = `${mode}_log_${log.entry_id || i}_${log.entry_timestamp || 0}_${log.log_role || log.status}`;

    rows.push({
      rowKey,
      mode,
      symbol: cleanSym,
      direction,
      exchangeTag: matchedPos?.exchange || (mode === 'LIVE' ? fallbackExchange : undefined),
      isHedge: Boolean(log.is_hedge || matchedPos?.isHedge),
      isReopened: Boolean(log.is_reopened || matchedPos?.isReopened),
      isScoutSource,
      scoutSource,
      actionLabel: actionMeta.label,
      actionKind: actionMeta.kind,
      syncStatus,
      entryTimestamp: entryTs,
      displayTimestamp: exitTs && !isLogOpen ? exitTs : entryTs,
      exitTimestamp: exitTs,
      qty,
      notionalUsdt,
      entryPrice,
      currentOrExitPrice: liveOrExitPrice,
      pnlUsdt,
      pnlPct,
      reasonText,
      orderId: log.binance_order_id ? String(log.binance_order_id) : undefined,
      subEvents: buildSubEvents(log, rowKey, {
        mode,
        symbol: cleanSym,
        direction,
        parentSource: scoutSource,
        index: scoutSourceIndex,
      }),
    });
  }

  // 若「当前持仓」中属于侦察兵信号的仓位尚未写入 TradeLog，直接补齐一行实时同步条目；非侦察兵仓位严格排除
  for (const pos of activePositions) {
    const cleanSym = normalizeSymbol(pos.symbol);
    const direction = pos.side === PositionSide.SHORT ? PositionSide.SHORT : PositionSide.LONG;
    const posKey = pos.entryId || `${cleanSym}_${direction}`;
    if (matchedPosKeys.has(posKey)) continue;
    if (!scoutPosKeySet.has(posKey)) continue;

    const livePrice = resolveLivePrice(cleanSym, pos);
    const entryPrice = Number(pos.entryPrice || 0);
    const qty = Number(pos.amount || 0);
    const dirSign = direction === PositionSide.SHORT ? -1 : 1;
    const pnlUsdt =
      livePrice > 0 && entryPrice > 0 && qty > 0
        ? (livePrice - entryPrice) * qty * dirSign
        : Number.isFinite(pos.unrealizedPnL)
          ? pos.unrealizedPnL
          : undefined;
    const pnlPct =
      computeUnleveragedPnlPct(direction, entryPrice, livePrice) ??
      (Number.isFinite(pos.unrealizedPnLPercentage) ? pos.unrealizedPnLPercentage : undefined);

    const rowKey = `${mode}_pos_${posKey}`;
    const reasonText = String(pos.triggerReason || '来自「当前持仓」实时同步（侦察兵）').trim();
    const scoutSource =
      (pos.entryId && sourceByEntryId.get(pos.entryId)) ||
      resolveScoutSourceFromMeta({
        mode,
        symbol: cleanSym,
        direction,
        entryTimestamp: Number(pos.entryTime || 0),
        isOpen: true,
        reasonText,
        pos,
        index: scoutSourceIndex,
      });

    const dcaSubEvents: UnifiedSubEvent[] = Array.isArray(pos.dcaRecords)
      ? pos.dcaRecords.map((dca, idx) => {
          const reason = String(dca.reason || dca.triggerModeLabel || '智能补仓');
          return {
            id: `${rowKey}_dca_${dca.id || idx}`,
            timestamp: Number(dca.timestamp || 0),
            action: `第${dca.count}次补仓`,
            price: Number(dca.price || 0),
            amount: dca.price > 0 ? dca.addAmountUsdt / dca.price : 0,
            reason,
            scoutSource: resolveScoutSourceFromMeta({
              mode,
              symbol: cleanSym,
              direction,
              entryTimestamp: Number(dca.timestamp || 0),
              isOpen: false,
              reasonText: reason,
              pos,
              index: scoutSourceIndex,
              fallbackSource: scoutSource,
              allowHeuristicMatch: false,
            }),
          };
        })
      : [];

    rows.push({
      rowKey,
      mode,
      symbol: cleanSym,
      direction,
      exchangeTag: pos.exchange || (mode === 'LIVE' ? fallbackExchange : undefined),
      isHedge: Boolean(pos.isHedge),
      isReopened: Boolean(pos.isReopened),
      isScoutSource: true,
      scoutSource,
      actionLabel: pos.isHedge ? '对冲持仓' : '开仓持仓',
      actionKind: pos.isHedge ? 'HEDGE_OPEN' : 'OPEN',
      syncStatus: 'POSITION_ONLY',
      entryTimestamp: Number(pos.entryTime || 0),
      displayTimestamp: Number(pos.entryTime || 0),
      qty,
      notionalUsdt: qty * (livePrice > 0 ? livePrice : entryPrice),
      entryPrice,
      currentOrExitPrice: livePrice,
      pnlUsdt,
      pnlPct,
      reasonText,
      subEvents: dcaSubEvents.sort((a, b) => b.timestamp - a.timestamp),
    });
  }

  // 持仓中置前（按时间倒序），已平仓紧随其后（按最新动作时间倒序）
  rows.sort((a, b) => {
    const aOpen = a.syncStatus === 'SYNCED_OPEN' || a.syncStatus === 'POSITION_ONLY' ? 1 : 0;
    const bOpen = b.syncStatus === 'SYNCED_OPEN' || b.syncStatus === 'POSITION_ONLY' ? 1 : 0;
    if (aOpen !== bOpen) return bOpen - aOpen;
    return b.displayTimestamp - a.displayTimestamp;
  });

  const openRowCount = rows.filter(
    (r) => r.syncStatus === 'SYNCED_OPEN' || r.syncStatus === 'POSITION_ONLY'
  ).length;
  const closedRowCount = rows.filter((r) => r.syncStatus === 'CLOSED').length;

  return {
    rows,
    activePosCount: scoutPosKeySet.size,
    openRowCount,
    closedRowCount,
    excludedNonScoutPosCount,
    excludedNonScoutLogCount,
  };
}

export const MainAccountTradeLedger: React.FC<MainAccountTradeLedgerProps> = ({
  mainAccountIsLive,
  mainAccountExchange,
  activePositions,
  activeTradeLogs,
  realPrices,
  getMarkPrice,
  scouts,
  liveBridgeState,
  simEngineReport,
}) => {
  const [modeFilter, setModeFilter] = useState<LedgerModeFilter>('ALL');
  const [statusFilter, setStatusFilter] = useState<LedgerStatusFilter>('ALL');
  const [scoutFilter, setScoutFilter] = useState<string>('ALL');
  const [symbolQuery, setSymbolQuery] = useState<string>('');
  const [expanded, setExpanded] = useState<boolean>(true);
  const [showAllRows, setShowAllRows] = useState<boolean>(false);
  const [expandedRowKeys, setExpandedRowKeys] = useState<Record<string, boolean>>({});
  const [storageTick, setStorageTick] = useState<number>(0);

  // 严格按独立模式键名读取非当前活跃模式的持久化快照，绝不读取模糊的 legacy key，彻底避免模拟/实盘串台
  useEffect(() => {
    const handleStorage = (e: StorageEvent) => {
      if (
        !e.key ||
        e.key === 'SAVIOR_POSITIONS_SIM' ||
        e.key === 'SAVIOR_POSITIONS_LIVE' ||
        e.key === 'SAVIOR_TRADELOGS_SIM' ||
        e.key === 'SAVIOR_TRADELOGS_LIVE'
      ) {
        setStorageTick((n) => n + 1);
      }
    };
    window.addEventListener('storage', handleStorage);
    const timer = window.setInterval(() => setStorageTick((n) => n + 1), 3500);
    return () => {
      window.removeEventListener('storage', handleStorage);
      window.clearInterval(timer);
    };
  }, []);

  const persistedSnapshot = useMemo(() => {
    return {
      simPositions: loadState<Position[]>('SAVIOR_POSITIONS_SIM', []),
      simTradeLogs: loadState<TradeLog[]>('SAVIOR_TRADELOGS_SIM', []),
      livePositions: loadState<Position[]>('SAVIOR_POSITIONS_LIVE', []),
      liveTradeLogs: loadState<TradeLog[]>('SAVIOR_TRADELOGS_LIVE', []),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storageTick, mainAccountIsLive]);

  const scoutSourceIndex = useMemo(() => {
    let storeSlots: VirtualPositionSlot[] = [];
    try {
      storeSlots = copySignalStore.getState().slots || [];
    } catch {}
    return buildScoutSourceIndex(scouts, storeSlots, liveBridgeState, simEngineReport);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scouts, liveBridgeState, simEngineReport, storageTick]);

  const simPositions = !mainAccountIsLive
    ? activePositions ?? persistedSnapshot.simPositions
    : persistedSnapshot.simPositions;
  const simTradeLogs = !mainAccountIsLive
    ? activeTradeLogs ?? persistedSnapshot.simTradeLogs
    : persistedSnapshot.simTradeLogs;

  const livePositions = mainAccountIsLive
    ? activePositions ?? persistedSnapshot.livePositions
    : persistedSnapshot.livePositions;
  const liveTradeLogs = mainAccountIsLive
    ? activeTradeLogs ?? persistedSnapshot.liveTradeLogs
    : persistedSnapshot.liveTradeLogs;

  const simBundle = useMemo(
    () =>
      buildModeRows(
        'SIMULATION',
        simPositions,
        simTradeLogs,
        realPrices,
        getMarkPrice,
        mainAccountExchange,
        scoutSourceIndex
      ),
    [simPositions, simTradeLogs, realPrices, getMarkPrice, mainAccountExchange, scoutSourceIndex]
  );

  const liveBundle = useMemo(
    () =>
      buildModeRows(
        'LIVE',
        livePositions,
        liveTradeLogs,
        realPrices,
        getMarkPrice,
        mainAccountExchange,
        scoutSourceIndex
      ),
    [livePositions, liveTradeLogs, realPrices, getMarkPrice, mainAccountExchange, scoutSourceIndex]
  );

  const currentModeActivePosCount = mainAccountIsLive
    ? liveBundle.activePosCount
    : simBundle.activePosCount;
  const currentModeExcludedPosCount = mainAccountIsLive
    ? liveBundle.excludedNonScoutPosCount
    : simBundle.excludedNonScoutPosCount;

  const modeScopedRows = useMemo(() => {
    if (modeFilter === 'SIMULATION') return simBundle.rows;
    if (modeFilter === 'LIVE') return liveBundle.rows;
    return [...simBundle.rows, ...liveBundle.rows].sort((a, b) => {
      const aOpen = a.syncStatus === 'SYNCED_OPEN' || a.syncStatus === 'POSITION_ONLY' ? 1 : 0;
      const bOpen = b.syncStatus === 'SYNCED_OPEN' || b.syncStatus === 'POSITION_ONLY' ? 1 : 0;
      if (aOpen !== bOpen) return bOpen - aOpen;
      return b.displayTimestamp - a.displayTimestamp;
    });
  }, [modeFilter, simBundle.rows, liveBundle.rows]);

  // 汇总当前模式范围下的侦察兵来源下拉选项（仅包含侦察兵来源，绝不混入手动/全域扫描终端）
  const scoutFilterOptions = useMemo(() => {
    const map = new Map<string, { key: string; label: string; kind: ResolvedScoutSource['kind']; count: number }>();
    if (Array.isArray(scouts)) {
      for (const sc of scouts) {
        if (!sc?.id) continue;
        map.set(sc.id, {
          key: sc.id,
          label: formatScoutDisplayLabel(sc),
          kind: 'SCOUT',
          count: 0,
        });
      }
    }
    for (const row of modeScopedRows) {
      const s = row.scoutSource;
      if (s.kind !== 'SCOUT' && s.kind !== 'SCOUT_GENERIC') continue;
      const existing = map.get(s.filterKey);
      if (existing) existing.count += 1;
      else map.set(s.filterKey, { key: s.filterKey, label: s.label, kind: s.kind, count: 1 });
    }
    const order = (k: ResolvedScoutSource['kind']) => (k === 'SCOUT' ? 0 : 1);
    return Array.from(map.values()).sort((a, b) => {
      const od = order(a.kind) - order(b.kind);
      if (od !== 0) return od;
      if (b.count !== a.count) return b.count - a.count;
      return a.label.localeCompare(b.label, 'zh-CN');
    });
  }, [scouts, modeScopedRows]);

  const combinedRows = useMemo(() => {
    const q = symbolQuery.trim().toUpperCase();
    return modeScopedRows.filter((row) => {
      if (statusFilter === 'OPEN') {
        if (row.syncStatus !== 'SYNCED_OPEN' && row.syncStatus !== 'POSITION_ONLY') return false;
      } else if (statusFilter === 'CLOSED') {
        if (row.syncStatus !== 'CLOSED') return false;
      }
      if (scoutFilter !== 'ALL' && row.scoutSource.filterKey !== scoutFilter) return false;
      if (q && !row.symbol.includes(q)) return false;
      return true;
    });
  }, [modeScopedRows, statusFilter, scoutFilter, symbolQuery]);

  const visibleRows = showAllRows ? combinedRows : combinedRows.slice(0, 30);
  const allCount = simBundle.rows.length + liveBundle.rows.length;
  const totalExcludedNonScoutLogs =
    (modeFilter === 'SIMULATION'
      ? simBundle.excludedNonScoutLogCount
      : modeFilter === 'LIVE'
        ? liveBundle.excludedNonScoutLogCount
        : simBundle.excludedNonScoutLogCount + liveBundle.excludedNonScoutLogCount);
  const hasExtraFilter = statusFilter !== 'ALL' || scoutFilter !== 'ALL' || symbolQuery.trim() !== '';

  const toggleSubRow = (key: string) => {
    setExpandedRowKeys((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  return (
    <div className="rounded-xl bg-slate-900/75 border border-slate-800 overflow-hidden">
      {/* 头部标题 + 同步状态 + 模式筛选切换 */}
      <div className="px-3.5 py-2.5 bg-slate-950/60 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="flex items-center gap-1.5 text-xs font-black text-white hover:text-cyan-200 cursor-pointer"
          >
            {expanded ? (
              <ChevronDown size={14} className="text-cyan-400 shrink-0" />
            ) : (
              <ChevronRight size={14} className="text-slate-400 shrink-0" />
            )}
            <span>主账号开平仓明细记录（仅侦察兵信号 · 区分模拟 / 实盘）</span>
          </button>
          <span
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/35 text-[10px] font-bold text-emerald-300"
            title="仅同步「当前持仓」中由侦察兵信号产生的仓位；全域扫描终端与手动仓位自动隔离不混入"
          >
            <Link2 size={10} />
            已同步侦察兵持仓 · {mainAccountIsLive ? '实盘' : '模拟'} {currentModeActivePosCount} 笔
          </span>
          {(currentModeExcludedPosCount > 0 || totalExcludedNonScoutLogs > 0) && (
            <span
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-800/90 border border-slate-700 text-[10px] font-bold text-slate-400"
              title="跨阶段切换时，来自全域扫描终端或手动开仓的仓位/记录已在此板块自动隔离"
            >
              已隔离非侦察兵：持仓 {currentModeExcludedPosCount} · 记录 {totalExcludedNonScoutLogs}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {/* 模拟 / 实盘 筛选切换 */}
          <div className="inline-flex items-center p-0.5 rounded-lg bg-slate-950 border border-slate-700/80 text-[11px] font-bold">
            <button
              type="button"
              onClick={() => setModeFilter('ALL')}
              className={`px-2 py-1 rounded-md transition-colors cursor-pointer ${
                modeFilter === 'ALL'
                  ? 'bg-slate-700 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              全部 ({allCount})
            </button>
            <button
              type="button"
              onClick={() => setModeFilter('SIMULATION')}
              className={`px-2 py-1 rounded-md flex items-center gap-1 transition-colors cursor-pointer ${
                modeFilter === 'SIMULATION'
                  ? 'bg-emerald-500/25 text-emerald-200 border border-emerald-500/40'
                  : 'text-slate-400 hover:text-emerald-300'
              }`}
            >
              <FlaskConical size={11} />
              仅模拟 ({simBundle.rows.length})
            </button>
            <button
              type="button"
              onClick={() => setModeFilter('LIVE')}
              className={`px-2 py-1 rounded-md flex items-center gap-1 transition-colors cursor-pointer ${
                modeFilter === 'LIVE'
                  ? 'bg-rose-500/25 text-rose-200 border border-rose-500/40'
                  : 'text-slate-400 hover:text-rose-300'
              }`}
            >
              <Rocket size={11} />
              仅实盘 ({liveBundle.rows.length})
            </button>
          </div>

          <button
            type="button"
            onClick={() => setStorageTick((n) => n + 1)}
            className="p-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700/80 text-slate-300 hover:text-white cursor-pointer"
            title="立即刷新模拟/实盘持久化记录"
          >
            <RefreshCw size={12} />
          </button>
        </div>
      </div>

      {expanded && (
        <div className="p-3 space-y-2.5">
          {/* 二级状态筛选与统计摘要（分模式展示，绝不混算） */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex items-center p-0.5 rounded-lg bg-slate-950/90 border border-slate-800 font-bold">
                {(
                  [
                    { id: 'ALL', label: '全部状态' },
                    { id: 'OPEN', label: '持仓中' },
                    { id: 'CLOSED', label: '已平仓' },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setStatusFilter(item.id)}
                    className={`px-2 py-0.5 rounded transition-colors cursor-pointer ${
                      statusFilter === item.id
                        ? 'bg-cyan-500/20 text-cyan-200'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              <div className="relative">
                <Search
                  size={11}
                  className="text-slate-500 absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none"
                />
                <input
                  type="text"
                  value={symbolQuery}
                  onChange={(e) => setSymbolQuery(e.target.value)}
                  placeholder="筛选币种..."
                  className="w-28 pl-6 pr-2 py-0.5 rounded-lg bg-slate-950 border border-slate-800 text-[11px] text-white placeholder-slate-500 focus:outline-none focus:border-cyan-500/60"
                />
              </div>

              <div className="relative flex items-center">
                <Radar
                  size={11}
                  className="text-cyan-400/80 absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none"
                />
                <select
                  value={scoutFilter}
                  onChange={(e) => setScoutFilter(e.target.value)}
                  aria-label="按侦察兵来源筛选"
                  className="pl-6 pr-5 py-0.5 rounded-lg bg-slate-950 border border-slate-800 text-[11px] text-slate-200 font-bold focus:outline-none focus:border-cyan-500/60 cursor-pointer max-w-[190px]"
                >
                  <option value="ALL">全部来源 ({modeScopedRows.length})</option>
                  {scoutFilterOptions.map((opt) => (
                    <option key={opt.key} value={opt.key}>
                      {opt.kind === 'SCOUT' ? '侦察兵 · ' : ''}
                      {opt.label} ({opt.count})
                    </option>
                  ))}
                </select>
              </div>

              {hasExtraFilter && (
                <button
                  type="button"
                  onClick={() => {
                    setStatusFilter('ALL');
                    setScoutFilter('ALL');
                    setSymbolQuery('');
                  }}
                  className="text-[10px] text-cyan-300 hover:text-cyan-200 font-bold underline cursor-pointer"
                >
                  重置筛选
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2 text-[10px]">
              <span className="px-2 py-0.5 rounded bg-emerald-950/40 border border-emerald-500/30 text-emerald-300 font-bold">
                模拟：持仓 {simBundle.activePosCount} · 已平 {simBundle.closedRowCount}
              </span>
              <span className="px-2 py-0.5 rounded bg-rose-950/40 border border-rose-500/30 text-rose-300 font-bold">
                实盘：持仓 {liveBundle.activePosCount} · 已平 {liveBundle.closedRowCount}
              </span>
              <span className="text-slate-500">盈亏%按价格真实波动计算（不含杠杆）</span>
            </div>
          </div>

          {/* 开平仓明细表 */}
          {visibleRows.length === 0 ? (
            <div className="py-7 px-4 rounded-lg border border-dashed border-slate-800 bg-slate-950/40 text-center space-y-1">
              <div className="text-xs font-bold text-slate-300">
                当前筛选下暂无侦察兵信号开平仓记录
              </div>
              <div className="text-[11px] text-slate-500">
                模拟与实盘分键独立存储；本板块仅展示并同步由侦察兵信号产生的记录，全域扫描终端与手动仓位已自动隔离。
              </div>
            </div>
          ) : (
            <div className="overflow-x-auto rounded-lg border border-slate-800/90 bg-slate-950/55">
              <table className="w-full text-left border-collapse text-[11px] min-w-[860px]">
                <thead>
                  <tr className="bg-slate-900/90 text-slate-400 border-b border-slate-800">
                    <th className="py-2 px-2.5 font-bold">时间</th>
                    <th className="py-2 px-2 font-bold">模式</th>
                    <th className="py-2 px-2 font-bold">侦察兵来源</th>
                    <th className="py-2 px-2 font-bold">币种 / 方向</th>
                    <th className="py-2 px-2 font-bold">开平仓动作</th>
                    <th className="py-2 px-2 font-bold text-right">数量 / 仓位规模</th>
                    <th className="py-2 px-2 font-bold text-right">开仓均价 → 现价/平仓价</th>
                    <th className="py-2 px-2.5 font-bold text-right">盈亏 / 同步状态</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {visibleRows.map((row) => {
                    const isSim = row.mode === 'SIMULATION';
                    const isLong = row.direction === PositionSide.LONG;
                    const isSubExpanded = Boolean(expandedRowKeys[row.rowKey]);
                    const hasSubEvents = row.subEvents.length > 0;
                    const pnlPositive = (row.pnlUsdt ?? row.pnlPct ?? 0) > 0;
                    const pnlNegative = (row.pnlUsdt ?? row.pnlPct ?? 0) < 0;

                    return (
                      <React.Fragment key={row.rowKey}>
                        <tr className="hover:bg-slate-900/60 transition-colors">
                          {/* 时间 */}
                          <td className="py-2 px-2.5 align-top whitespace-nowrap">
                            <div className="flex items-start gap-1">
                              {hasSubEvents ? (
                                <button
                                  type="button"
                                  onClick={() => toggleSubRow(row.rowKey)}
                                  className="mt-0.5 text-slate-400 hover:text-cyan-300 cursor-pointer"
                                  title="展开/收起开加减平仓轨迹"
                                >
                                  {isSubExpanded ? (
                                    <ChevronDown size={12} />
                                  ) : (
                                    <ChevronRight size={12} />
                                  )}
                                </button>
                              ) : (
                                <Clock size={11} className="mt-0.5 text-slate-600 shrink-0" />
                              )}
                              <div>
                                <div className="font-mono text-slate-200">
                                  {formatDateTime(row.displayTimestamp)}
                                </div>
                                {row.exitTimestamp && row.entryTimestamp > 0 && (
                                  <div className="font-mono text-[10px] text-slate-500">
                                    开 {formatDateTime(row.entryTimestamp)}
                                  </div>
                                )}
                              </div>
                            </div>
                          </td>

                          {/* 模式 */}
                          <td className="py-2 px-2 align-top whitespace-nowrap">
                            <div className="flex flex-col items-start gap-1">
                              <span
                                className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded font-black text-[10px] border ${
                                  isSim
                                    ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
                                    : 'bg-rose-500/15 text-rose-300 border-rose-500/40'
                                }`}
                              >
                                {isSim ? '🧪 模拟' : '🚀 实盘'}
                              </span>
                              {row.exchangeTag && (
                                <span className="text-[9px] text-slate-500 font-bold">
                                  {row.exchangeTag === 'OKX' ? '欧易' : '币安'}
                                </span>
                              )}
                            </div>
                          </td>

                          {/* 侦察兵来源 */}
                          <td className="py-2 px-2 align-top whitespace-nowrap">
                            <div className="flex flex-col items-start gap-0.5">
                              {renderScoutSourceBadge(row.scoutSource)}
                              {row.scoutSource.detail && (
                                <span
                                  className="text-[9px] text-slate-400 max-w-[130px] truncate"
                                  title={row.scoutSource.detail}
                                >
                                  {row.scoutSource.detail}
                                </span>
                              )}
                            </div>
                          </td>

                          {/* 币种 / 方向 */}
                          <td className="py-2 px-2 align-top whitespace-nowrap">
                            <div className="flex flex-wrap items-center gap-1">
                              <span className="font-black text-white">{row.symbol}</span>
                              <span
                                className={`px-1.5 py-0.5 rounded text-[10px] font-black ${
                                  isLong
                                    ? 'bg-emerald-500/20 text-emerald-300'
                                    : 'bg-rose-500/20 text-rose-300'
                                }`}
                              >
                                {isLong ? '做多' : '做空'}
                              </span>
                            </div>
                            <div className="flex flex-wrap items-center gap-1 mt-0.5">
                              {row.isHedge && (
                                <span className="px-1 rounded bg-amber-500/20 text-amber-300 text-[9px] font-bold">
                                  对冲
                                </span>
                              )}
                              {row.isReopened && (
                                <span className="px-1 rounded bg-indigo-500/20 text-indigo-300 text-[9px] font-bold">
                                  复开
                                </span>
                              )}
                            </div>
                          </td>

                          {/* 开平仓动作 */}
                          <td className="py-2 px-2 align-top">
                            <div className="flex flex-wrap items-center gap-1">
                              <span
                                className={`px-1.5 py-0.5 rounded text-[10px] font-bold border ${
                                  row.actionKind === 'OPEN'
                                    ? 'bg-cyan-500/15 text-cyan-200 border-cyan-500/35'
                                    : row.actionKind === 'HEDGE_OPEN'
                                      ? 'bg-amber-500/15 text-amber-200 border-amber-500/35'
                                      : row.actionKind === 'ADD'
                                        ? 'bg-blue-500/15 text-blue-200 border-blue-500/35'
                                        : row.actionKind === 'CUT'
                                          ? 'bg-orange-500/15 text-orange-200 border-orange-500/35'
                                          : 'bg-slate-800 text-slate-200 border-slate-600/70'
                                }`}
                              >
                                {row.actionLabel}
                              </span>
                              {hasSubEvents && (
                                <span className="text-[9px] text-slate-500">
                                  {row.subEvents.length}条轨迹
                                </span>
                              )}
                            </div>
                            {row.reasonText && (
                              <div
                                className="text-[10px] text-slate-400 mt-0.5 max-w-[190px] truncate"
                                title={row.reasonText}
                              >
                                {row.reasonText}
                              </div>
                            )}
                          </td>

                          {/* 数量 / 仓位规模 */}
                          <td className="py-2 px-2 align-top text-right font-mono whitespace-nowrap">
                            <div className="text-slate-200 font-bold">{formatQty(row.qty)}</div>
                            <div className="text-[10px] text-slate-400">
                              {formatUsdt(row.notionalUsdt)}
                            </div>
                          </td>

                          {/* 价格 */}
                          <td className="py-2 px-2 align-top text-right font-mono whitespace-nowrap">
                            <div className="text-slate-300">{formatPrice(row.entryPrice)}</div>
                            <div className="text-[10px] text-slate-400">
                              → {formatPrice(row.currentOrExitPrice)}
                            </div>
                          </td>

                          {/* 盈亏 / 状态 */}
                          <td className="py-2 px-2.5 align-top text-right whitespace-nowrap">
                            <div
                              className={`font-mono font-black ${
                                pnlPositive
                                  ? 'text-emerald-300'
                                  : pnlNegative
                                    ? 'text-rose-300'
                                    : 'text-slate-300'
                              }`}
                            >
                              {row.pnlUsdt !== undefined
                                ? formatSignedUsdt(row.pnlUsdt)
                                : row.pnlPct !== undefined
                                  ? formatSignedPct(row.pnlPct)
                                  : '--'}
                              {row.pnlUsdt !== undefined && row.pnlPct !== undefined && (
                                <span className="ml-1 text-[10px] font-bold opacity-85">
                                  ({formatSignedPct(row.pnlPct)})
                                </span>
                              )}
                            </div>
                            <div className="mt-0.5 flex items-center justify-end gap-1">
                              {row.syncStatus === 'SYNCED_OPEN' && (
                                <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/35 text-[9px] font-bold text-emerald-300">
                                  ● 持仓中 · 已同步
                                </span>
                              )}
                              {row.syncStatus === 'POSITION_ONLY' && (
                                <span className="px-1.5 py-0.5 rounded bg-cyan-500/15 border border-cyan-500/35 text-[9px] font-bold text-cyan-300">
                                  ● 当前持仓实时补齐
                                </span>
                              )}
                              {row.syncStatus === 'PENDING_VERIFY' && (
                                <span className="px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/35 text-[9px] font-bold text-amber-300">
                                  待核验（不在当前持仓）
                                </span>
                              )}
                              {row.syncStatus === 'CLOSED' && (
                                <span className="px-1.5 py-0.5 rounded bg-slate-800 border border-slate-700 text-[9px] font-bold text-slate-400">
                                  已平仓
                                </span>
                              )}
                            </div>
                          </td>
                        </tr>

                        {/* 可展开的开/加/砍/平全轨迹明细 */}
                        {isSubExpanded && hasSubEvents && (
                          <tr className="bg-slate-950/90">
                            <td colSpan={8} className="px-6 py-2">
                              <div className="rounded-lg border border-slate-800 bg-slate-900/50 p-2 space-y-1">
                                <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] font-bold text-slate-400 pb-1 border-b border-slate-800/70">
                                  <span>
                                    完整生命周期轨迹（{row.symbol} · {isSim ? '模拟' : '实盘'}）
                                  </span>
                                  <span className="flex items-center gap-1.5">
                                    <span>主来源：</span>
                                    {renderScoutSourceBadge(row.scoutSource, true)}
                                  </span>
                                </div>
                                {row.subEvents.map((ev) => (
                                  <div
                                    key={ev.id}
                                    className="flex flex-wrap items-center justify-between gap-2 text-[10px] py-0.5"
                                  >
                                    <div className="flex flex-wrap items-center gap-2 min-w-0">
                                      <span className="font-mono text-slate-500">
                                        {formatDateTime(ev.timestamp)}
                                      </span>
                                      <span className="px-1.5 py-0.5 rounded bg-slate-800 text-cyan-200 font-bold">
                                        {ev.action}
                                      </span>
                                      {renderScoutSourceBadge(ev.scoutSource, true)}
                                      <span className="text-slate-300 truncate max-w-[280px]">
                                        {ev.reason || '--'}
                                      </span>
                                    </div>
                                    <div className="flex items-center gap-3 font-mono text-slate-300 shrink-0">
                                      <span>价 {formatPrice(ev.price)}</span>
                                      <span>量 {formatQty(ev.amount)}</span>
                                      {ev.pnlUsdt !== undefined && (
                                        <span
                                          className={
                                            ev.pnlUsdt > 0
                                              ? 'text-emerald-300'
                                              : ev.pnlUsdt < 0
                                                ? 'text-rose-300'
                                                : 'text-slate-400'
                                          }
                                        >
                                          {formatSignedUsdt(ev.pnlUsdt)}
                                        </span>
                                      )}
                                    </div>
                                  </div>
                                ))}
                              </div>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {combinedRows.length > 30 && (
            <div className="flex items-center justify-between text-[11px] text-slate-400 pt-0.5">
              <span>
                当前显示 {visibleRows.length} / {combinedRows.length} 条记录
              </span>
              <button
                type="button"
                onClick={() => setShowAllRows((v) => !v)}
                className="text-cyan-300 hover:text-cyan-200 font-bold cursor-pointer"
              >
                {showAllRows ? '收起至最近 30 条' : `展开全部 ${combinedRows.length} 条`}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default MainAccountTradeLedger;
