import React, { useMemo, useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import {
  X,
  Search,
  Copy,
  Check,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Lock,
  ShieldAlert,
  Activity,
  ArrowRight,
  Ban,
  Flame,
  Hourglass,
  Eye,
  Filter,
} from 'lucide-react';
import {
  ActionConfig,
  List2Config,
  List3Config,
  List4Config,
  ScanConfig,
  ScannerItem,
} from './Scanner/scannerTypes';
import { Position } from '../types';
import { formatPrice, normalizeSymbol, formatToBinanceSymbol } from '../services/symbolUtils';
import { getCoinChineseName } from '../services/coinNames';
import { klineDailyStore } from '../services/klineDailyStore';
import { klineMultiTfStore } from '../services/klineMultiTfStore';

export interface FunnelBottleneckInspectorProps {
  isOpen: boolean;
  initialSymbol?: string;
  onClose: () => void;
  strategyId: string;
  strategyName?: string;
  strategyActive?: boolean;
  strategyUnconfigured?: boolean;
  scannerMode: 'LIVE' | 'BACKTEST' | 'SMART';
  isRealTrading: boolean;
  isBreakerActive: boolean;
  scanConfig: ScanConfig;
  list1Candidates: ScannerItem[];
  list1InstantCandidates: ScannerItem[];
  list2AllResults: ScannerItem[];
  list2PushedResults: ScannerItem[];
  list2Config: List2Config | null;
  list3Results: ScannerItem[];
  list3Config: List3Config | null;
  list4Results: ScannerItem[];
  list4Config: List4Config | null;
  actionConfig: ActionConfig | null;
  activePositions: Position[];
  allPositions: Position[];
  currentPrices: Record<string, number>;
  onOpenChart?: (symbol: string, tf?: string, source?: string, isPreWait?: boolean) => void;
}

interface GateCheckItem {
  label: string;
  ok: boolean;
  level: 'PASS' | 'WARN' | 'BLOCK';
  detail: string;
}

interface TimeframeDiagnosisRow {
  tf: string;
  direction: string;
  stage: string;
  stageTone: 'emerald' | 'cyan' | 'amber' | 'rose' | 'indigo' | 'slate';
  reason: string;
  metrics: string;
  klineCached: boolean;
}

function safeParseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function readLocalStorageBySuffix<T>(baseKey: string, strategyId: string, fallback: T): T {
  if (typeof window === 'undefined') return fallback;
  try {
    const specific = strategyId ? window.localStorage.getItem(`${baseKey}_${strategyId}`) : null;
    if (specific !== null) return safeParseJson<T>(specific, fallback);
    const base = window.localStorage.getItem(baseKey);
    if (base !== null) return safeParseJson<T>(base, fallback);
  } catch {
    // ignore storage read error
  }
  return fallback;
}

function stripUsdt(sym: string): string {
  return normalizeSymbol(sym).replace(/USDT$/i, '');
}

export const FunnelBottleneckInspector: React.FC<FunnelBottleneckInspectorProps> = ({
  isOpen,
  initialSymbol,
  onClose,
  strategyId,
  strategyName,
  strategyActive = true,
  strategyUnconfigured = false,
  scannerMode,
  isRealTrading,
  isBreakerActive,
  scanConfig,
  list1Candidates,
  list1InstantCandidates,
  list2AllResults,
  list2PushedResults,
  list2Config,
  list3Results,
  list3Config,
  list4Results,
  list4Config,
  actionConfig,
  activePositions,
  allPositions,
  currentPrices,
  onOpenChart,
}) => {
  const [searchInput, setSearchInput] = useState<string>('');
  const [selectedSymbol, setSelectedSymbol] = useState<string>('');
  const [copied, setCopied] = useState(false);
  const [cooldownRev, setCooldownRev] = useState(0);

  useEffect(() => {
    const onCooldownUpdated = () => setCooldownRev((r) => r + 1);
    window.addEventListener('SAVIOR_COOLDOWN_UPDATED', onCooldownUpdated);
    return () => window.removeEventListener('SAVIOR_COOLDOWN_UPDATED', onCooldownUpdated);
  }, []);

  // Sync initial symbol when opened
  useEffect(() => {
    if (!isOpen) return;
    if (initialSymbol && initialSymbol.trim()) {
      const norm = normalizeSymbol(initialSymbol);
      setSelectedSymbol(norm);
      setSearchInput(stripUsdt(norm));
    }
  }, [isOpen, initialSymbol]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  // Read-only fallback configs from localStorage when live snapshot hasn't arrived yet
  const resolvedList2Config = useMemo<List2Config | null>(() => {
    if (list2Config) return list2Config;
    return readLocalStorageBySuffix<List2Config | null>('SCANNER_LIST2_CONFIG', strategyId, null);
  }, [list2Config, strategyId]);

  const resolvedList4Config = useMemo<List4Config | null>(() => {
    if (list4Config) return list4Config;
    return readLocalStorageBySuffix<List4Config | null>('SCANNER_LIST4_CONFIG', strategyId, null);
  }, [list4Config, strategyId]);

  const resolvedList4Results = useMemo<ScannerItem[]>(() => {
    if (list4Results && list4Results.length > 0) return list4Results;
    return readLocalStorageBySuffix<ScannerItem[]>('SCANNER_LIST4_RESULTS', strategyId, []);
  }, [list4Results, strategyId]);

  const resolvedList2All = useMemo<ScannerItem[]>(() => {
    if (list2AllResults && list2AllResults.length > 0) return list2AllResults;
    return list2PushedResults || [];
  }, [list2AllResults, list2PushedResults]);

  // Quick-pick pool across L4 -> L3 -> L2 -> L1 (zero network)
  const quickPickGroups = useMemo(() => {
    const seen = new Set<string>();
    const pick = (items: ScannerItem[], max: number) => {
      const out: string[] = [];
      for (const it of items) {
        if (!it?.symbol) continue;
        const norm = normalizeSymbol(it.symbol);
        if (seen.has(norm)) continue;
        seen.add(norm);
        out.push(norm);
        if (out.length >= max) break;
      }
      return out;
    };

    const l4Syms = pick(resolvedList4Results, 10);
    const l3Syms = pick(list3Results, 10);
    const l2Syms = pick(resolvedList2All, 12);
    const l1Syms = pick(list1Candidates, 12);
    return { l4Syms, l3Syms, l2Syms, l1Syms };
  }, [resolvedList4Results, list3Results, resolvedList2All, list1Candidates]);

  // Auto-select first available symbol if none selected when opened
  useEffect(() => {
    if (!isOpen || selectedSymbol) return;
    const first =
      quickPickGroups.l4Syms[0] ||
      quickPickGroups.l3Syms[0] ||
      quickPickGroups.l2Syms[0] ||
      quickPickGroups.l1Syms[0] ||
      '';
    if (first) {
      setSelectedSymbol(first);
      setSearchInput(stripUsdt(first));
    }
  }, [isOpen, selectedSymbol, quickPickGroups]);

  // Search suggestions from all known local symbols
  const searchSuggestions = useMemo(() => {
    const q = searchInput.trim().toUpperCase();
    if (!q) return [];
    const pool = new Set<string>();
    [
      ...resolvedList4Results,
      ...list3Results,
      ...resolvedList2All,
      ...list1Candidates,
      ...list1InstantCandidates,
    ].forEach((i) => {
      if (i?.symbol) pool.add(normalizeSymbol(i.symbol));
    });
    activePositions.forEach((p) => {
      if (p?.symbol) pool.add(normalizeSymbol(p.symbol));
    });
    return Array.from(pool)
      .filter((s) => s.includes(q) || getCoinChineseName(s).includes(searchInput.trim()))
      .slice(0, 8);
  }, [
    searchInput,
    resolvedList4Results,
    list3Results,
    resolvedList2All,
    list1Candidates,
    list1InstantCandidates,
    activePositions,
  ]);

  const handleSelectSymbol = (raw: string) => {
    const trimmed = raw.trim().toUpperCase();
    if (!trimmed) return;
    const norm = normalizeSymbol(trimmed.endsWith('USDT') ? trimmed : `${trimmed}USDT`);
    setSelectedSymbol(norm);
    setSearchInput(stripUsdt(norm));
  };

  // Core Read-Only Bottleneck Diagnosis
  const diagnosis = useMemo(() => {
    if (!isOpen || !selectedSymbol) return null;

    const normSym = normalizeSymbol(selectedSymbol);
    const binanceSym = formatToBinanceSymbol(normSym);
    const shortSym = stripUsdt(normSym);
    const cnName = getCoinChineseName(normSym);
    const livePrice =
      currentPrices[normSym] ||
      currentPrices[binanceSym] ||
      currentPrices[shortSym] ||
      0;

    // 1. Locate symbol in each funnel stage
    const l1Item =
      list1Candidates.find((i) => normalizeSymbol(i.symbol) === normSym) ||
      list1InstantCandidates.find((i) => normalizeSymbol(i.symbol) === normSym) ||
      null;
    const l2AllItem = resolvedList2All.find((i) => normalizeSymbol(i.symbol) === normSym) || null;
    const l2PushedItem = list2PushedResults.find((i) => normalizeSymbol(i.symbol) === normSym) || null;
    const l3Item = list3Results.find((i) => normalizeSymbol(i.symbol) === normSym) || null;
    const l4Items = resolvedList4Results.filter((i) => normalizeSymbol(i.symbol) === normSym);
    const posList = (isRealTrading && scannerMode !== 'BACKTEST' ? allPositions : activePositions).filter(
      (p) => normalizeSymbol(p.symbol) === normSym
    );

    // 2. Read-only lock / blacklist / cooldown inspection from localStorage
    const now = Date.now();
    const blacklistArr = readLocalStorageBySuffix<string[]>('SCANNER_BLACKLIST', strategyId, []);
    const isBlacklisted = Array.isArray(blacklistArr)
      ? blacklistArr.some((b) => normalizeSymbol(String(b)) === normSym)
      : false;

    const cooldownMap = safeParseJson<Record<string, number>>(
      typeof window !== 'undefined' ? window.localStorage.getItem('SAFREGUARD_PANIC_COOLDOWN_MAP') : null,
      {}
    );
    const cooldownExpireAt = cooldownMap[normSym] || 0;
    const inPanicCooldown = cooldownExpireAt > now;
    const cooldownRemainMin = inPanicCooldown ? Math.ceil((cooldownExpireAt - now) / 60000) : 0;

    const execLocksObj = safeParseJson<Record<string, { status: string | number; timestamp: number }>>(
      typeof window !== 'undefined' ? window.localStorage.getItem('SCANNER_LIST4_EXECUTION_LOCKS') : null,
      {}
    );
    const matchingExecLocks = Object.entries(execLocksObj).filter(
      ([k, v]) =>
        (k.startsWith(`${normSym}-`) || k.startsWith(`${shortSym}-`)) &&
        v &&
        now - v.timestamp < 24 * 3600 * 1000
    );

    const expiredCacheObj = safeParseJson<Record<string, number>>(
      typeof window !== 'undefined' ? window.localStorage.getItem('SCANNER_EXPIRED_SIGNAL_CACHE') : null,
      {}
    );
    const matchingExpiredKeys = Object.entries(expiredCacheObj)
      .filter(
        ([k, ts]) =>
          (k.startsWith(`${normSym}-`) || k.startsWith(`${shortSym}-`)) &&
          typeof ts === 'number' &&
          now - ts < 12 * 3600 * 1000
      )
      .map(([k]) => k);

    // 3. Global & Account Gate Checks
    const gateChecks: GateCheckItem[] = [];
    gateChecks.push({
      label: '策略启用状态',
      ok: strategyActive && !strategyUnconfigured,
      level: strategyActive && !strategyUnconfigured ? 'PASS' : 'BLOCK',
      detail: strategyUnconfigured
        ? '当前策略处于【未配置】状态，已拦截扫描与自动下单'
        : strategyActive
          ? `策略「${strategyName || strategyId}」运行中`
          : `策略「${strategyName || strategyId}」已停用，自动开仓被拦截`,
    });

    const l2Stopped = Boolean(resolvedList2Config?.isStopped);
    const l2ViewMode = resolvedList2Config?.viewMode || 'ALL';
    gateChecks.push({
      label: '列表2 扫描与方向门禁',
      ok: !l2Stopped,
      level: l2Stopped ? 'BLOCK' : l2ViewMode !== 'ALL' ? 'WARN' : 'PASS',
      detail: l2Stopped
        ? '列表2扫描开关处于【已停止】状态，不再扫描新穿越信号'
        : l2ViewMode === 'ALL'
          ? '运行中 · 多空双向均放行至列表3'
          : `运行中 · 当前仅放行【${l2ViewMode === 'LONG' ? '做多' : '做空'}】信号进入列表3`,
    });

    const l3AutoFlag = list3Config?.autoSimOpen === true;
    const l4AutoFlag = resolvedList4Config?.autoExecute === true;
    const l4AutoOn = l4AutoFlag;
    const l4DirFilter = resolvedList4Config?.directionFilter || 'BOTH';
    gateChecks.push({
      label: '列表4 自动开仓开关',
      ok: l4AutoOn,
      level: l4AutoOn ? (l4DirFilter !== 'BOTH' ? 'WARN' : 'PASS') : 'BLOCK',
      detail: !l4AutoOn
        ? `列表4 自动开仓开关处于关闭状态，仅监控不自动下单 (列表3独立开关:${l3AutoFlag ? '开' : '关'})`
        : l4DirFilter === 'BOTH'
          ? `已开启 · 多空双向突破均可触发下单 (列表3独立开关:${l3AutoFlag ? '开' : '关'})`
          : `已开启 · 仅允许【${l4DirFilter === 'LONG' ? '做多' : '做空'}】方向突破下单 (列表3独立开关:${l3AutoFlag ? '开' : '关'})`,
    });

    const l6MasterOn = actionConfig?.enabled !== false;
    const l6AutoOn = actionConfig?.autoExecute !== false;
    const uniqueOpenSyms = new Set(activePositions.map((p) => normalizeSymbol(p.symbol)));
    const maxOpenSyms = actionConfig?.maxOpenSymbols || 200;
    const atMaxSymbols = !uniqueOpenSyms.has(normSym) && uniqueOpenSyms.size >= maxOpenSyms;
    gateChecks.push({
      label: '列表6 风控与持仓上限',
      ok: l6MasterOn && l6AutoOn && !atMaxSymbols && !isBreakerActive,
      level: !l6MasterOn || !l6AutoOn || atMaxSymbols || isBreakerActive ? 'BLOCK' : 'PASS',
      detail: !l6MasterOn
        ? '战术面板总开关 (List 6) 已关闭'
        : !l6AutoOn
          ? '列表6【自动策略开仓】开关处于关闭状态'
          : atMaxSymbols
            ? `持仓币种数已达上限 (${uniqueOpenSyms.size} / ${maxOpenSyms})`
            : isBreakerActive
              ? '全市场防恐慌熔断已激活，当前禁止开空单'
              : `正常 (${uniqueOpenSyms.size} / ${maxOpenSyms} 币种)`,
    });

    gateChecks.push({
      label: '黑名单 / 平仓冷却 / 防重锁',
      ok: !isBlacklisted && !inPanicCooldown && posList.length === 0,
      level: isBlacklisted || inPanicCooldown ? 'BLOCK' : posList.length > 0 || matchingExecLocks.length > 0 || matchingExpiredKeys.length > 0 ? 'WARN' : 'PASS',
      detail: isBlacklisted
        ? '该币种在黑名单中，已被列表1直接屏蔽'
        : inPanicCooldown
          ? `处于平仓冷却期（剩余约 ${cooldownRemainMin} 分钟），期间禁止自动复开`
          : posList.length > 0
            ? `当前已有 ${posList.length} 笔持仓，触发持仓避让与防重复开仓保护`
            : matchingExecLocks.length > 0
              ? `存在 24H 开仓执行锁 (${matchingExecLocks.map(([k, v]) => `${k}:${v.status === 'SUCCESS' ? '已成交' : '冷却中'}`).join('，')})`
              : matchingExpiredKeys.length > 0
                ? `存在 12H 已淘汰/已平仓结构锁 (${matchingExpiredKeys.length} 项)，防止同周期信号死灰复燃`
                : '无黑名单、无冷却、无阻塞锁',
    });

    // 4. Per-Timeframe Diagnostics Breakdown (zero network!)
    const tfRows: TimeframeDiagnosisRow[] = [];
    const activeTfs = resolvedList2Config?.timeframes || ['5m', '15m', '1h', '4h'];

    const isTfCached = (tf: string): boolean => {
      const c1 = klineMultiTfStore.getKlinesSync(normSym, tf, 40);
      if (c1 && c1.length >= 40) return true;
      const c2 = klineDailyStore.getShortlistKlineSync(normSym, tf, 40);
      if (c2 && c2.length >= 40) return true;
      if (tf === '1d') {
        const c3 = klineDailyStore.getCachedKlinesSync(normSym, 40);
        if (c3 && c3.length >= 40) return true;
      }
      return false;
    };

    // Map L4 entries by tf+dir
    const l4Map = new Map<string, ScannerItem>();
    l4Items.forEach((it) => {
      l4Map.set(`${it.tf || '15m'}_${it.direction || 'LONG'}`, it);
    });

    // Map L3 signals by tf+dir
    const l3Map = new Map<string, NonNullable<ScannerItem['list3Results']>[number]>();
    (l3Item?.list3Results || []).forEach((r) => {
      l3Map.set(`${r.tf}_${r.direction}`, r);
    });

    // Build rows from L2 signals (and any L4/L3 entries not in L2)
    const handledKeys = new Set<string>();

    (l2AllItem?.groupedResults || []).forEach((gr) => {
      const dir = gr.direction || l2AllItem?.direction || 'LONG';
      const key = `${gr.tf}_${dir}`;
      handledKeys.add(key);

      const l4Match = l4Map.get(key);
      const l3Match = l3Map.get(key);
      const cached = isTfCached(gr.tf);

      if (l4Match) {
        const mStatus = l4Match.momentum?.status;
        if ((l4Match as any)._consumed || mStatus === 'CONSUMED') {
          tfRows.push({
            tf: gr.tf,
            direction: dir,
            stage: 'L4 已消费',
            stageTone: 'slate',
            reason: '该周期信号已被消费锁定（已开仓或平仓后标记 CONSUMED），等待下一轮结构信号',
            metrics: `破线:${formatPrice(l4Match.momentum?.entryTrigger || 0)}`,
            klineCached: cached,
          });
        } else if (l4Match.fuseBlocked) {
          const remainMin = l4Match.fuseCountdownMs ? `${Math.ceil(l4Match.fuseCountdownMs / 60000)}分` : '';
          tfRows.push({
            tf: gr.tf,
            direction: dir,
            stage: 'L4 熔断拦截',
            stageTone: 'amber',
            reason: `${l4Match.fuseReason || '触发防追高/方向锁/高级过滤/5K推进熔断'}${remainMin ? `（剩余 ${remainMin} 自动移除）` : ''}`,
            metrics: `破线:${formatPrice(l4Match.momentum?.entryTrigger || 0)} | 防守:${formatPrice(l4Match.momentum?.midPoint || 0)}`,
            klineCached: cached,
          });
        } else if (mStatus === 'DORMANT') {
          tfRows.push({
            tf: gr.tf,
            direction: dir,
            stage: 'L4 破中轴休眠',
            stageTone: 'rose',
            reason: '价格已跌破中轴防守线，处于休眠保留期，需重新满足突破才唤醒',
            metrics: `防守线:${formatPrice(l4Match.momentum?.midPoint || 0)}`,
            klineCached: cached,
          });
        } else if (mStatus === 'TRIGGERED') {
          const isDirBlocked = l4DirFilter !== 'BOTH' && l4DirFilter !== dir;
          const gateBlock = !l4AutoOn
            ? '列表4自动开仓开关关闭'
            : !l6MasterOn || !l6AutoOn
              ? '列表6总开关或自动开仓开关关闭'
              : isDirBlocked
                ? `列表4方向过滤仅允许${l4DirFilter === 'LONG' ? '做多' : '做空'}`
                : inPanicCooldown
                  ? `平仓冷却锁定中(${cooldownRemainMin}分)`
                  : atMaxSymbols
                    ? '持仓币种数已达上限'
                    : posList.length > 0
                      ? '已有同币种持仓，防重复开仓拦截'
                      : '已达突破条件，待风控校验或存在执行防重锁';
          tfRows.push({
            tf: gr.tf,
            direction: dir,
            stage: 'L4 已突破待开',
            stageTone: 'emerald',
            reason: gateBlock,
            metrics: `破线:${formatPrice(l4Match.momentum?.entryTrigger || 0)} | 现价:${formatPrice(livePrice || l4Match.price || 0)}`,
            klineCached: cached,
          });
        } else {
          tfRows.push({
            tf: gr.tf,
            direction: dir,
            stage: 'L4 等突破',
            stageTone: 'indigo',
            reason: `等待现价突破进攻线 (${formatPrice(l4Match.momentum?.entryTrigger || 0)})`,
            metrics: `防守:${formatPrice(l4Match.momentum?.midPoint || 0)} | Lag:${Math.floor(gr.lag || 0)}`,
            klineCached: cached,
          });
        }
        return;
      }

      if (l3Match) {
        const st = l3Match.structure;
        const expHit = matchingExpiredKeys.some((k) => k.includes(`-${gr.tf}-`));
        tfRows.push({
          tf: gr.tf,
          direction: dir,
          stage: 'L3 已通过',
          stageTone: 'indigo',
          reason: expHit
            ? '列表3已通过，但存在12H已平仓/已过期结构锁，列表4已阻断复入'
            : '已通过列表3结构深度审计，正在列表4队列评估/等待触发',
          metrics: `RSI:${st?.rsi?.toFixed(1) ?? '--'} | 严趋:${st?.isStrictTrend ? '✓' : '✗'} | 同色:${st?.isColorValid ? '✓' : '✗'}`,
          klineCached: cached,
        });
        return;
      }

      // Still in List 2 only
      if (gr.isPreWaitEma30) {
        tfRows.push({
          tf: gr.tf,
          direction: dir,
          stage: 'L2 蓄势等待',
          stageTone: 'cyan',
          reason: `EMA10 已穿 EMA30（已等 ${gr.preWaitElapsedBars ?? 1}/${resolvedList2Config?.ema30PreWaitBars ?? 5} 根），尚未穿越 EMA40 并收盘确立，暂不推列表3`,
          metrics: `Lag:${Math.floor(gr.lag || 0)} | 实体:${(gr.bodyRatio ?? 0).toFixed(0)}%`,
          klineCached: cached,
        });
      } else if (gr.isWaitDivergencePending) {
        tfRows.push({
          tf: gr.tf,
          direction: dir,
          stage: 'L2 等待发散',
          stageTone: 'amber',
          reason: `已发生穿越，等待 EMA10/20/30/40 四线发散排列（已等 ${gr.waitElapsedBars ?? 1}/${gr.waitTotalBars ?? 5} 根），尚未正式推列表3`,
          metrics: `Lag:${Math.floor(gr.lag || 0)} | 振幅:${(gr.squeezeVal ?? 0).toFixed(2)}%`,
          klineCached: cached,
        });
      } else if (gr.isPendingGray) {
        tfRows.push({
          tf: gr.tf,
          direction: dir,
          stage: 'L2 待定(未收盘)',
          stageTone: 'slate',
          reason: '当根 K 线尚未收盘且当前价格暂不满足阳线(多)/阴线(空)关系，暂置灰色待定，不推列表3',
          metrics: `开:${formatPrice(gr.kOpen || 0)} | 现:${formatPrice(livePrice || l2AllItem?.price || 0)}`,
          klineCached: cached,
        });
      } else if (posList.length > 0) {
        tfRows.push({
          tf: gr.tf,
          direction: dir,
          stage: 'L2 持仓避让',
          stageTone: 'amber',
          reason: '该币种当前已有持仓，列表2自动将其收入持仓避让折叠区，暂停向列表3推送',
          metrics: `Lag:${Math.floor(gr.lag || 0)}`,
          klineCached: cached,
        });
      } else if ((l2ViewMode === 'LONG' || l2ViewMode === 'SHORT') && l2ViewMode !== dir) {
        tfRows.push({
          tf: gr.tf,
          direction: dir,
          stage: 'L2 方向拦截',
          stageTone: 'rose',
          reason: `列表2当前只看【${l2ViewMode === 'LONG' ? '做多' : '做空'}】，该信号方向为【${dir === 'LONG' ? '多' : '空'}】，已被强行门禁拦截未推列表3`,
          metrics: `Lag:${Math.floor(gr.lag || 0)}`,
          klineCached: cached,
        });
      } else {
        tfRows.push({
          tf: gr.tf,
          direction: dir,
          stage: 'L2 正式已推L3',
          stageTone: 'rose',
          reason: '列表2已正式放行推送给列表3，但未通过列表3结构审计门禁（严格趋势/同色交叉/RSI/时空共振/波幅/EMA80审计）或已在列表3被移除',
          metrics: `Lag:${Math.floor(gr.lag || 0)} | 实体:${(gr.bodyRatio ?? 0).toFixed(0)}%`,
          klineCached: cached,
        });
      }
    });

    // Any L3 / L4 signals not present in L2 anymore (e.g. latched in L3/L4)
    l4Items.forEach((l4) => {
      const key = `${l4.tf || '15m'}_${l4.direction || 'LONG'}`;
      if (handledKeys.has(key)) return;
      handledKeys.add(key);
      const cached = isTfCached(l4.tf || '15m');
      tfRows.push({
        tf: l4.tf || '15m',
        direction: l4.direction || 'LONG',
        stage: l4.fuseBlocked ? 'L4 熔断拦截' : `L4 ${l4.momentum?.status || '缓存中'}`,
        stageTone: l4.fuseBlocked ? 'amber' : l4.momentum?.status === 'TRIGGERED' ? 'emerald' : 'indigo',
        reason: l4.fuseBlocked
          ? l4.fuseReason || '被列表4熔断风控规则拦截'
          : l4.momentum?.status === 'DORMANT'
            ? '破中轴休眠中'
            : l4.momentum?.status === 'TRIGGERED'
              ? '已触发进攻突破线，受开仓开关或风控门禁约束'
              : `等待价格突破进攻线 ${formatPrice(l4.momentum?.entryTrigger || 0)}`,
        metrics: `破线:${formatPrice(l4.momentum?.entryTrigger || 0)} | 防守:${formatPrice(l4.momentum?.midPoint || 0)}`,
        klineCached: cached,
      });
    });

    (l3Item?.list3Results || []).forEach((r) => {
      const key = `${r.tf}_${r.direction}`;
      if (handledKeys.has(key)) return;
      handledKeys.add(key);
      tfRows.push({
        tf: r.tf,
        direction: r.direction,
        stage: 'L3 已通过',
        stageTone: 'indigo',
        reason: '位于列表3结构审计放行列表，等待列表4同步评估',
        metrics: `RSI:${r.structure?.rsi?.toFixed(1) ?? '--'}`,
        klineCached: isTfCached(r.tf),
      });
    });

    // 5. Primary Bottleneck Verdict (Plain Chinese)
    let headline = '';
    let headlineTone: 'emerald' | 'cyan' | 'amber' | 'rose' | 'indigo' | 'slate' = 'slate';
    let plainExplanation = '';
    let actionSuggestion = '';

    if (posList.length > 0) {
      const p = posList[0];
      headline = '当前已持有仓位（触发防重复开仓与持仓避让）';
      headlineTone = 'emerald';
      plainExplanation = `${shortSym} 当前已有 ${posList.length} 笔活跃持仓（首笔 ${p.side === 'LONG' ? '做多' : '做空'}，均价 ${formatPrice(p.entryPrice)}）。系统为防止重复叠加风险，会自动把列表2的同币种信号收入【持仓中形态避让】，并拒绝自动化策略再次开仓。`;
      actionSuggestion = '如需人工加仓/调整，可在持仓列表或 K 线弹窗中手动操作。';
    } else if (isBlacklisted) {
      headline = '已被加入系统黑名单，初筛即被屏蔽';
      headlineTone = 'rose';
      plainExplanation = `${shortSym} 位于当前策略黑名单中，在列表1市场初筛阶段已被直接过滤，不会流入列表2/3/4。`;
      actionSuggestion = '如希望重新扫描该币，请在「系统核心控制 → 黑名单管理」中将其移出。';
    } else if (inPanicCooldown) {
      headline = `处于平仓后 30 分钟冷静锁（剩余约 ${cooldownRemainMin} 分钟）`;
      headlineTone = 'amber';
      plainExplanation = `${shortSym} 近期刚执行过一键清仓或手动平仓，系统触发了 30 分钟强制冷静期护城河，保护期内禁止所有自动化策略复开。`;
      actionSuggestion = '等待冷静期倒计时结束，或若确需入场可通过手动一键开仓绕过自动限制。';
    } else if (l4Items.length > 0) {
      const triggered = l4Items.find((i) => i.momentum?.status === 'TRIGGERED' && !i.fuseBlocked && !(i as any)._consumed);
      const fused = l4Items.find((i) => i.fuseBlocked);
      const dormant = l4Items.find((i) => i.momentum?.status === 'DORMANT');
      const pending = l4Items.find((i) => i.momentum?.status === 'PENDING');

      if (triggered) {
        headline = `列表4 已达突破触发条件 (${triggered.tf} ${triggered.direction === 'LONG' ? '多' : '空'})，被开仓开关/风控门禁拦住`;
        headlineTone = 'amber';
        const blockers = gateChecks.filter((g) => g.level === 'BLOCK').map((g) => g.detail);
        if (l4DirFilter !== 'BOTH' && l4DirFilter !== triggered.direction) {
          blockers.push(`列表4方向过滤当前仅允许【${l4DirFilter === 'LONG' ? '做多' : '做空'}】`);
        }
        if (matchingExecLocks.length > 0) {
          blockers.push(`存在24H开仓防重锁（此前同信号已开仓或刚被拦截冷却）`);
        }
        plainExplanation = `${shortSym} 的 ${triggered.tf} 周期已经越过进攻突破线 ${formatPrice(triggered.momentum?.entryTrigger || 0)}，但未能自动建仓，主要受限于：${blockers.length > 0 ? blockers.join('；') : '在途并发锁或本地执行防重锁保护'}。`;
        actionSuggestion = !l4AutoOn
          ? '若要允许自动开仓，请打开列表4顶部的「自动开仓」开关；或直接在图表中使用「一键开仓」。'
          : '请检查上方红色门禁项（列表6总开关、持仓上限或防重锁状态）。';
      } else if (fused) {
        headline = `卡在列表4【风控熔断拦截】(${fused.tf})`;
        headlineTone = 'amber';
        plainExplanation = `${shortSym} 已走过列表1/2/3并进入列表4，但在最后开仓前被列表4风控熔断拦下：${fused.fuseReason || '触发防追高 / 动态方向锁 / 高级过滤 / 5K爆发推进阈值未达标'}。`;
        actionSuggestion = '这是系统主动防止追高接盘的保护；若认为形态依然健康，可在大图中使用手动一键开仓。';
      } else if (dormant) {
        headline = `卡在列表4【破中轴休眠期】(${dormant.tf})`;
        headlineTone = 'rose';
        plainExplanation = `${shortSym} 信号出现后价格跌破了中轴防守线（${formatPrice(dormant.momentum?.midPoint || 0)}），当前进入休眠保留期，暂不触发开仓。`;
        actionSuggestion = '等待价格重新走强站回突破线激活，或超出保留根数后自动清理。';
      } else if (pending) {
        headline = `已入列表4等待队列 (${pending.tf})，尚未触及进攻突破线`;
        headlineTone = 'indigo';
        plainExplanation = `${shortSym} 已顺利通过列表1→2→3全部筛选，目前正在列表4紧盯盘口，等待最新价突破进攻线 ${formatPrice(pending.momentum?.entryTrigger || 0)}（当前参考价 ${formatPrice(livePrice || pending.price || 0)}）。`;
        actionSuggestion = '属于正常等待突破阶段，无需干预，行情突破后会自动推进或触发。';
      } else {
        headline = `列表4 信号已消费或已结束`;
        headlineTone = 'slate';
        plainExplanation = `${shortSym} 在列表4中的信号已被标记为已消费（CONSUMED），不再重复触发开仓。`;
        actionSuggestion = '等待后续出现新一轮符合条件的均线穿越与结构信号。';
      }
    } else if (l3Item) {
      headline = '已通过列表3结构审计，暂未在列表4激活或已被4层拦截/锁定';
      headlineTone = 'indigo';
      plainExplanation = `${shortSym} 在列表3中有 ${l3Item.list3Results?.length || 0} 个通过周期，但未出现在列表4活跃队列中，常见原因为：① 存在 12H 过期/已平仓结构锁（防止死灰复燃）；② 列表4刚因为中轴防守瓦解或突破偏离过大将其彻底清除；③ 列表4刚完成一次轮询切换尚未写入。`;
      actionSuggestion = '查看下方各周期明细与 12H 结构锁状态确认具体周期原因。';
    } else if (l2AllItem) {
      const grs = l2AllItem.groupedResults || [];
      const allPreWait = grs.length > 0 && grs.every((r) => !!r.isPreWaitEma30);
      const allWaitDiv = grs.length > 0 && grs.every((r) => !!r.isWaitDivergencePending);
      const allGray = grs.length > 0 && grs.every((r) => !!r.isPendingGray);

      if (allPreWait) {
        headline = '卡在列表2【EMA10穿EMA30蓄势折叠区】（未推列表3）';
        headlineTone = 'cyan';
        plainExplanation = `${shortSym} 的 EMA10 刚刚穿过 EMA30，系统已将其放入列表2的「蓄势折叠区」进行高频盯盘。按规则，只有等它进一步穿过 EMA40 并且当根 K 线收盘确立后，才会正式晋升并推送给列表3。`;
        actionSuggestion = '属于正常蓄势观察期，可在列表2上方折叠区查看其实时走势。';
      } else if (allWaitDiv) {
        headline = '卡在列表2【先穿越后等待发散】观察期（未推列表3）';
        headlineTone = 'amber';
        plainExplanation = `${shortSym} 已完成 K 线或均线穿越，但 EMA10/20/30/40 四条均线尚未顺向完全发散排列，正在等待发散确认中，暂不推进至列表3。`;
        actionSuggestion = '等待均线顺向拉开呈发散形态即可自动放行至列表3。';
      } else if (allGray) {
        headline = '卡在列表2【当根K线未收盘 · 灰色待定】（未推列表3）';
        headlineTone = 'slate';
        plainExplanation = `${shortSym} 实时盘中一度触发穿越，但当前尚未收盘且最新价格暂不满足阳线(多)/阴线(空)确认关系，暂置灰色待定状态，不向列表3推送。`;
        actionSuggestion = '等待当前这根 K 线收盘确认；若收盘价仍符合方向，将立即转正并推进。';
      } else if (l2PushedItem) {
        headline = '卡在【列表2 → 列表3 结构深度审计】关口（未过列表3）';
        headlineTone = 'rose';
        plainExplanation = `${shortSym} 在列表2已经是正式达标信号并推送给了列表3，但未能通过列表3的深度审计（常见卡点：严格趋势未达标、同色交叉不符、RSI 超出区间、时空共振不足、BBW 压缩度超限或 EMA80 穿插次数过多），或曾因过期/偏离被列表3淘汰锁住。`;
        actionSuggestion = '可在列表3面板核对已开启的过滤条件（严格趋势、同色交叉、RSI、时空共振、高级过滤）是否过于严苛。';
      } else {
        headline = '卡在列表2【方向过滤门禁】';
        headlineTone = 'amber';
        plainExplanation = `${shortSym} 虽然出现在列表2，但当前列表2顶部筛选方向设置为仅看【${l2ViewMode === 'LONG' ? '做多' : '做空'}】，与该币信号方向不符，因此未推送到列表3。`;
        actionSuggestion = '如希望双向信号都能下发，可将列表2方向切换回「全部」。';
      }
    } else if (l1Item) {
      const pushCfg = scanConfig?.list2PushConfig;
      const cachedTfsCount = activeTfs.filter((tf) => isTfCached(tf)).length;
      headline = l2Stopped
        ? '卡在列表1（列表2扫描开关当前已停止）'
        : '已在列表1初筛池，尚未触发列表2均线穿越/严苛过滤';
      headlineTone = l2Stopped ? 'rose' : 'slate';
      plainExplanation = l2Stopped
        ? `${shortSym} 已入围列表1初筛池，但因为列表2当前处于「已停止」状态，所以没有向下扫描。`
        : `${shortSym} 已入围列表1初筛池（现价 ${formatPrice(livePrice || l1Item.price || 0)}，24H涨跌 ${(l1Item.change ?? 0).toFixed(2)}%）。它目前未进入列表2，通常是因为：① 开启了列表1「定向推送列表2规则」且暂未满足推送门槛${pushCfg?.enabled ? '（已启用）' : ''}；② 在当前勾选的 K 线周期内尚未出现满足实体比例/放量倍数/振幅/均线穿越与发散的信号K线；③ 正处于列表2时间切片轮询队列中（当前本地已有 ${cachedTfsCount}/${activeTfs.length} 个勾选周期缓存）。`;
      actionSuggestion = '如需对单个特定周期的 EMA 数值与拒收原因做逐根计算穿透，可使用列表2工具栏的「漏扫诊断」按钮。';
    } else {
      headline = '尚未进入列表1市场初筛池';
      headlineTone = 'slate';
      plainExplanation = `${shortSym} 当前不在列表1市场初筛候选池中。原因可能是：24H/8AM 成交额、涨跌幅、黑名单、自定义固定选币列表或大趋势/折叠区过滤条件未将其纳入。`;
      actionSuggestion = '可检查列表1的成交额下限、涨跌幅门槛，或查看是否启用了「仅扫固定选币」。';
    }

    const reportLines = [
      `【单币漏斗卡点透视报告】${shortSym}${cnName && cnName !== shortSym ? ` (${cnName})` : ''}`,
      `时间: ${new Date().toLocaleString()} | 策略: ${strategyName || strategyId} | 现价: ${livePrice > 0 ? formatPrice(livePrice) : '--'}`,
      `核心结论: ${headline}`,
      `通俗说明: ${plainExplanation}`,
      `建议操作: ${actionSuggestion}`,
      `----------------------------------------`,
      `全链路阶段落点: L1初筛=${l1Item ? '✓在池' : '✗未入池'} | L2全部=${l2AllItem ? '✓在列' : '✗无'} | L2已推L3=${l2PushedItem ? '✓已推' : '✗未推'} | L3审计=${l3Item ? `✓(${l3Item.list3Results?.length || 0}周期)` : '✗无'} | L4动能=${l4Items.length > 0 ? `✓(${l4Items.length}项)` : '✗无'} | 持仓=${posList.length > 0 ? `✓(${posList.length}笔)` : '✗无'}`,
      `全局门禁检查:`,
      ...gateChecks.map((g) => `  - [${g.level === 'PASS' ? '通过' : g.level === 'WARN' ? '注意' : '拦截'}] ${g.label}: ${g.detail}`),
      ...(tfRows.length > 0
        ? [
            `周期明细:`,
            ...tfRows.map(
              (r) =>
                `  - [${r.tf} · ${r.direction === 'LONG' ? '多' : '空'}] ${r.stage} | ${r.reason} (${r.metrics})`
            ),
          ]
        : []),
    ];

    return {
      normSym,
      shortSym,
      cnName,
      livePrice,
      l1Item,
      l2AllItem,
      l2PushedItem,
      l3Item,
      l4Items,
      posList,
      isBlacklisted,
      inPanicCooldown,
      cooldownRemainMin,
      matchingExecLocks,
      matchingExpiredKeys,
      gateChecks,
      tfRows,
      headline,
      headlineTone,
      plainExplanation,
      actionSuggestion,
      reportText: reportLines.join('\n'),
      cachedCount: activeTfs.filter((tf) => isTfCached(tf)).length,
      activeTfTotal: activeTfs.length,
    };
  }, [
    isOpen,
    selectedSymbol,
    strategyId,
    strategyName,
    strategyActive,
    strategyUnconfigured,
    scannerMode,
    isRealTrading,
    isBreakerActive,
    scanConfig,
    list1Candidates,
    list1InstantCandidates,
    resolvedList2All,
    list2PushedResults,
    resolvedList2Config,
    list3Results,
    resolvedList4Results,
    resolvedList4Config,
    actionConfig,
    activePositions,
    allPositions,
    currentPrices,
    cooldownRev,
  ]);

  if (!isOpen) return null;

  const toneBadgeMap: Record<string, string> = {
    emerald: 'bg-emerald-950/70 border-emerald-500/40 text-emerald-300',
    cyan: 'bg-cyan-950/70 border-cyan-500/40 text-cyan-300',
    amber: 'bg-amber-950/70 border-amber-500/40 text-amber-300',
    rose: 'bg-rose-950/70 border-rose-500/40 text-rose-300',
    indigo: 'bg-indigo-950/70 border-indigo-500/40 text-indigo-300',
    slate: 'bg-slate-900 border-slate-700 text-slate-300',
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[1050] bg-black/80 backdrop-blur-sm flex items-center justify-center p-3 sm:p-5"
      onClick={onClose}
    >
      <div
        className="w-full max-w-4xl max-h-[90vh] bg-[#0B0E14] border border-indigo-500/40 rounded-xl shadow-2xl flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-4 py-3 bg-[#141923] border-b border-slate-800 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="p-2 rounded-lg bg-indigo-500/15 border border-indigo-500/35 text-indigo-300 shrink-0">
              <Filter size={17} />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-sm font-bold text-white">单币漏斗卡点透视</h3>
                <span className="px-2 py-0.5 rounded bg-emerald-950/60 border border-emerald-500/30 text-[10px] font-bold text-emerald-300">
                  只读零网络开销
                </span>
                <span className="px-2 py-0.5 rounded bg-slate-900 border border-slate-700 text-[10px] font-mono text-slate-300">
                  策略: {strategyName || strategyId}
                </span>
              </div>
              <p className="text-[11px] text-slate-400 mt-0.5 truncate">
                一眼看清“为什么这个币还没推进或还没开仓”，直接复用现有运行态、缓存与审计结果
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-400 hover:text-white cursor-pointer shrink-0"
            title="关闭 (Esc)"
          >
            <X size={16} />
          </button>
        </div>

        {/* Search & Quick-Pick Bar */}
        <div className="px-4 py-3 bg-[#0F131C] border-b border-slate-800/80 space-y-2.5 shrink-0">
          <div className="flex flex-wrap items-center gap-2 relative">
            <div className="relative flex-1 min-w-[200px]">
              <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
              <input
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleSelectSymbol(searchInput);
                }}
                placeholder="输入币种代码检索，如 SOL 或 BTCUSDT（回车确认）..."
                className="w-full bg-slate-950 border border-slate-700 focus:border-indigo-500 rounded-lg py-1.5 pl-9 pr-3 text-xs font-mono text-white placeholder:text-slate-600 outline-none"
              />
              {searchSuggestions.length > 0 &&
                stripUsdt(selectedSymbol) !== searchInput.trim().toUpperCase() && (
                  <div className="absolute left-0 right-0 top-full mt-1 z-30 bg-[#141923] border border-slate-700 rounded-lg shadow-xl overflow-hidden">
                    {searchSuggestions.map((sym) => {
                      const cn = getCoinChineseName(sym);
                      return (
                        <button
                          key={sym}
                          type="button"
                          onClick={() => handleSelectSymbol(sym)}
                          className="w-full px-3 py-1.5 text-left text-xs font-mono text-slate-200 hover:bg-indigo-600/30 flex items-center justify-between cursor-pointer"
                        >
                          <span>
                            {stripUsdt(sym)}
                            {cn && cn !== stripUsdt(sym) ? (
                              <span className="text-amber-300/80 ml-1.5 font-sans">({cn})</span>
                            ) : null}
                          </span>
                          <span className="text-[10px] text-slate-500">点击透视</span>
                        </button>
                      );
                    })}
                  </div>
                )}
            </div>

            <button
              type="button"
              onClick={() => handleSelectSymbol(searchInput)}
              disabled={!searchInput.trim()}
              className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white text-xs font-bold cursor-pointer transition-colors"
            >
              立即透视
            </button>

            {diagnosis && onOpenChart && (
              <button
                type="button"
                onClick={() => {
                  const firstTf = diagnosis.tfRows[0]?.tf || resolvedList2Config?.timeframes?.[0] || '15m';
                  const isPreWaitOnly =
                    diagnosis.l2AllItem &&
                    !diagnosis.l2PushedItem &&
                    !diagnosis.l3Item &&
                    diagnosis.l4Items.length === 0 &&
                    Boolean(
                      diagnosis.l2AllItem.isPreWaitEma30 ||
                        diagnosis.l2AllItem.groupedResults?.every((r) => r.isPreWaitEma30)
                    );
                  onOpenChart(
                    diagnosis.normSym,
                    firstTf,
                    diagnosis.l4Items.length > 0
                      ? 'list4'
                      : diagnosis.l3Item
                        ? 'list3'
                        : isPreWaitOnly
                          ? 'list2_prewait'
                          : diagnosis.l2AllItem
                            ? 'list2'
                            : 'list1',
                    Boolean(isPreWaitOnly)
                  );
                }}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-cyan-300 text-xs font-bold cursor-pointer"
                title="在 K 线图表中查看该币种"
              >
                <Eye size={13} />
                <span>看图核对</span>
              </button>
            )}

            {diagnosis && (
              <button
                type="button"
                onClick={() => {
                  navigator.clipboard?.writeText(diagnosis.reportText);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1800);
                }}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-bold cursor-pointer ml-auto"
              >
                {copied ? <Check size={13} className="text-emerald-400" /> : <Copy size={13} />}
                <span>{copied ? '已复制诊断报告' : '一键复制报告'}</span>
              </button>
            )}
          </div>

          {/* Quick-Pick Chips by Funnel Stage */}
          <div className="flex flex-wrap items-center gap-1.5 text-[10.5px]">
            <span className="text-slate-500 font-bold mr-1">快捷点选:</span>
            {quickPickGroups.l4Syms.map((s) => (
              <button
                key={`q-l4-${s}`}
                type="button"
                onClick={() => handleSelectSymbol(s)}
                className={`px-2 py-0.5 rounded border font-mono font-bold cursor-pointer transition-colors ${
                  selectedSymbol === s
                    ? 'bg-amber-500 text-slate-950 border-amber-300'
                    : 'bg-amber-950/50 border-amber-500/35 text-amber-300 hover:bg-amber-900/60'
                }`}
              >
                L4·{stripUsdt(s)}
              </button>
            ))}
            {quickPickGroups.l3Syms.map((s) => (
              <button
                key={`q-l3-${s}`}
                type="button"
                onClick={() => handleSelectSymbol(s)}
                className={`px-2 py-0.5 rounded border font-mono font-bold cursor-pointer transition-colors ${
                  selectedSymbol === s
                    ? 'bg-indigo-500 text-white border-indigo-300'
                    : 'bg-indigo-950/50 border-indigo-500/35 text-indigo-300 hover:bg-indigo-900/60'
                }`}
              >
                L3·{stripUsdt(s)}
              </button>
            ))}
            {quickPickGroups.l2Syms.map((s) => (
              <button
                key={`q-l2-${s}`}
                type="button"
                onClick={() => handleSelectSymbol(s)}
                className={`px-2 py-0.5 rounded border font-mono font-bold cursor-pointer transition-colors ${
                  selectedSymbol === s
                    ? 'bg-cyan-500 text-slate-950 border-cyan-300'
                    : 'bg-cyan-950/40 border-cyan-500/30 text-cyan-300 hover:bg-cyan-900/50'
                }`}
              >
                L2·{stripUsdt(s)}
              </button>
            ))}
            {quickPickGroups.l1Syms.slice(0, 8).map((s) => (
              <button
                key={`q-l1-${s}`}
                type="button"
                onClick={() => handleSelectSymbol(s)}
                className={`px-2 py-0.5 rounded border font-mono font-bold cursor-pointer transition-colors ${
                  selectedSymbol === s
                    ? 'bg-slate-200 text-slate-950 border-white'
                    : 'bg-slate-900 border-slate-700 text-slate-300 hover:bg-slate-800'
                }`}
              >
                L1·{stripUsdt(s)}
              </button>
            ))}
          </div>
        </div>

        {/* Main Content */}
        <div className="flex-1 overflow-y-auto p-4 space-y-4 custom-scrollbar">
          {!diagnosis ? (
            <div className="py-16 text-center text-slate-500 text-xs">
              请在上方输入或点击任意币种，立即透视该币在列表 1 → 2 → 3 → 4 → 开仓全链路的当前落点与卡点原因。
            </div>
          ) : (
            <>
              {/* 1. Primary Verdict Card */}
              <div className={`p-3.5 rounded-xl border ${toneBadgeMap[diagnosis.headlineTone]} space-y-2`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-base font-black font-mono text-white">
                      {diagnosis.shortSym}
                    </span>
                    {diagnosis.cnName && diagnosis.cnName !== diagnosis.shortSym && (
                      <span className="text-xs text-amber-300/90">({diagnosis.cnName})</span>
                    )}
                    {diagnosis.livePrice > 0 && (
                      <span className="px-2 py-0.5 rounded bg-black/30 border border-white/10 text-xs font-mono tabular-nums text-slate-200">
                        现价 {formatPrice(diagnosis.livePrice)}
                      </span>
                    )}
                  </div>
                  <span className="text-[11px] font-mono text-slate-400">
                    K线缓存就绪: {diagnosis.cachedCount}/{diagnosis.activeTfTotal} 周期
                  </span>
                </div>

                <div className="text-sm font-bold text-white flex items-center gap-1.5">
                  <Flame size={15} className="shrink-0" />
                  <span>{diagnosis.headline}</span>
                </div>
                <p className="text-xs leading-relaxed text-slate-200/95">
                  {diagnosis.plainExplanation}
                </p>
                <div className="text-[11px] text-slate-300/90 bg-black/25 rounded-lg px-2.5 py-1.5 border border-white/10">
                  <span className="font-bold text-cyan-300">排查建议：</span>
                  {diagnosis.actionSuggestion}
                </div>
              </div>

              {/* 2. Pipeline Stage Presence Strip */}
              <div className="grid grid-cols-2 sm:grid-cols-6 gap-2">
                {[
                  {
                    name: '1. 市场初筛',
                    active: Boolean(diagnosis.l1Item),
                    sub: diagnosis.l1Item
                      ? `24H ${(diagnosis.l1Item.change ?? 0).toFixed(1)}%`
                      : '未入池',
                  },
                  {
                    name: '2. 均线穿越(全部)',
                    active: Boolean(diagnosis.l2AllItem),
                    sub: diagnosis.l2AllItem
                      ? `${diagnosis.l2AllItem.groupedResults?.length || 0} 个周期信号`
                      : '未触发',
                  },
                  {
                    name: '2→3 正式放行',
                    active: Boolean(diagnosis.l2PushedItem),
                    sub: diagnosis.l2PushedItem ? '已推给列表3' : '蓄势/待定/拦截',
                  },
                  {
                    name: '3. 结构审计',
                    active: Boolean(diagnosis.l3Item),
                    sub: diagnosis.l3Item
                      ? `通过 ${diagnosis.l3Item.list3Results?.length || 0} 周期`
                      : '未通过或未到',
                  },
                  {
                    name: '4. 动能突破',
                    active: diagnosis.l4Items.length > 0,
                    sub:
                      diagnosis.l4Items.length > 0
                        ? `${diagnosis.l4Items.length} 项在队列`
                        : '未进入',
                  },
                  {
                    name: '5. 活跃持仓',
                    active: diagnosis.posList.length > 0,
                    sub:
                      diagnosis.posList.length > 0
                        ? `持仓 ${diagnosis.posList.length} 笔`
                        : '暂无持仓',
                  },
                ].map((step, idx) => (
                  <div
                    key={idx}
                    className={`p-2 rounded-lg border text-left ${
                      step.active
                        ? 'bg-emerald-950/35 border-emerald-500/40 text-emerald-200'
                        : 'bg-slate-900/60 border-slate-800 text-slate-500'
                    }`}
                  >
                    <div className="flex items-center justify-between text-[10px] font-bold">
                      <span>{step.name}</span>
                      {step.active ? (
                        <CheckCircle2 size={12} className="text-emerald-400" />
                      ) : (
                        <Clock size={11} className="text-slate-600" />
                      )}
                    </div>
                    <div className="text-[11px] font-mono mt-1 truncate">
                      {step.sub}
                    </div>
                  </div>
                ))}
              </div>

              {/* 3. Per-Timeframe Signal & Bottleneck Breakdown */}
              <div className="rounded-xl border border-slate-800 bg-[#121722] overflow-hidden">
                <div className="px-3.5 py-2 bg-[#161C29] border-b border-slate-800 flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-200 flex items-center gap-1.5">
                    <Activity size={13} className="text-cyan-400" />
                    <span>周期级信号状态与卡点明细 ({diagnosis.tfRows.length})</span>
                  </span>
                  <span className="text-[10px] text-slate-500">
                    绿色=待开/正常 · 青/橙=等待/熔断 · 红色=拦截/未过
                  </span>
                </div>

                {diagnosis.tfRows.length === 0 ? (
                  <div className="px-4 py-6 text-center text-xs text-slate-500">
                    该币种当前在列表 2 / 3 / 4 中暂无活跃周期信号记录（尚未在勾选周期触发穿越条件或已被清理）。
                  </div>
                ) : (
                  <div className="divide-y divide-slate-800/80">
                    {diagnosis.tfRows.map((row, idx) => (
                      <div
                        key={`${row.tf}-${row.direction}-${idx}`}
                        className="px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                      >
                        <div className="flex items-center gap-2 shrink-0">
                          <span className="px-2 py-0.5 rounded bg-slate-900 border border-slate-700 font-mono font-bold text-indigo-300">
                            {row.tf}
                          </span>
                          <span
                            className={`px-1.5 py-0.5 rounded border text-[10px] font-bold ${
                              row.direction === 'LONG'
                                ? 'bg-emerald-950/60 border-emerald-500/40 text-emerald-300'
                                : 'bg-rose-950/60 border-rose-500/40 text-rose-300'
                            }`}
                          >
                            {row.direction === 'LONG' ? '做多' : '做空'}
                          </span>
                          <span className={`px-2 py-0.5 rounded border text-[10px] font-bold ${toneBadgeMap[row.stageTone]}`}>
                            {row.stage}
                          </span>
                          <span
                            className={`text-[10px] px-1.5 py-0.5 rounded ${
                              row.klineCached
                                ? 'bg-emerald-950/40 text-emerald-400'
                                : 'bg-slate-800 text-slate-400'
                            }`}
                          >
                            {row.klineCached ? 'K线已缓存' : '待轮询拉取'}
                          </span>
                        </div>

                        <div className="flex-1 min-w-0">
                          <div className="text-slate-200 text-[11.5px] leading-snug">{row.reason}</div>
                          <div className="text-[10.5px] font-mono text-slate-400 mt-0.5">{row.metrics}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* 4. Global & Wind-Control Gate Checklist */}
              <div className="rounded-xl border border-slate-800 bg-[#121722] overflow-hidden">
                <div className="px-3.5 py-2 bg-[#161C29] border-b border-slate-800 flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-200 flex items-center gap-1.5">
                    <ShieldAlert size={13} className="text-amber-400" />
                    <span>开仓开关、冷却锁与风控门禁核验</span>
                  </span>
                </div>
                <div className="divide-y divide-slate-800/80">
                  {diagnosis.gateChecks.map((g, idx) => (
                    <div key={idx} className="px-3.5 py-2 flex items-start sm:items-center justify-between gap-2 text-xs">
                      <div className="flex items-center gap-2 shrink-0">
                        {g.level === 'PASS' ? (
                          <CheckCircle2 size={14} className="text-emerald-400 shrink-0" />
                        ) : g.level === 'WARN' ? (
                          <AlertTriangle size={14} className="text-amber-400 shrink-0" />
                        ) : (
                          <Ban size={14} className="text-rose-400 shrink-0" />
                        )}
                        <span className="font-bold text-slate-200">{g.label}</span>
                      </div>
                      <div className="flex flex-wrap items-center justify-end gap-2">
                        <span
                          className={`text-[11px] text-right ${
                            g.level === 'PASS'
                              ? 'text-emerald-300/90'
                              : g.level === 'WARN'
                                ? 'text-amber-300'
                                : 'text-rose-300 font-semibold'
                          }`}
                        >
                          {g.detail}
                        </span>
                        {g.label === '黑名单 / 平仓冷却 / 防重锁' && diagnosis.inPanicCooldown && (
                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              onClick={() =>
                                window.dispatchEvent(
                                  new CustomEvent('SAVIOR_CLEAR_COOLDOWN', {
                                    detail: { symbols: [diagnosis.normSym] },
                                  })
                                )
                              }
                              className="px-2 py-0.5 rounded bg-amber-600/80 hover:bg-amber-500 text-white text-[10px] font-bold cursor-pointer transition-colors"
                              title="立即清除该币种的平仓冷却记录"
                            >
                              解除该币冷却
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                window.dispatchEvent(
                                  new CustomEvent('SAVIOR_CLEAR_COOLDOWN', { detail: {} })
                                )
                              }
                              className="px-2 py-0.5 rounded bg-rose-600/80 hover:bg-rose-500 text-white text-[10px] font-bold cursor-pointer transition-colors"
                              title="清空全部币种的平仓冷却记录"
                            >
                              清空全部冷却
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
};

export default FunnelBottleneckInspector;
