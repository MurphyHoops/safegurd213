import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Database,
  RefreshCw,
  Trash2,
  Wallet,
} from 'lucide-react';
import {
  formatScoutDisplayLabel,
  ScoutAccountConfig,
} from '../../src/copySignal/copySignalTypes';
import { scoutSseClient } from '../../src/realtime/scoutSseClient';
import { resilientFetch } from '../../src/utils/apiFetch';
import type {
  MonitorTaskStatusData,
  ScoutProExtraConfig,
} from '../ScoutConfigPanel';

export type ScoutOwnRecordCategory =
  | 'FILL'
  | 'POSITION_CHANGE'
  | 'INCOME_PNL'
  | 'BALANCE_CHANGE';

export type ScoutOwnWalletScope =
  | 'FAPI_FUTURES'
  | 'COPY_WALLET'
  | 'OKX_SWAP'
  | 'OKX_COPY'
  | 'ASSET_TRANSFER';

export interface ScoutOwnTradeRecordItem {
  recordId: string;
  dedupKey: string;
  scoutId: string;
  scoutName: string;
  exchange: 'BINANCE' | 'OKX';
  timestamp: number;
  category: ScoutOwnRecordCategory;
  walletScope: ScoutOwnWalletScope;
  symbol: string;
  side?: 'LONG' | 'SHORT' | 'BUY' | 'SELL';
  actionLabel: string;
  qty?: number;
  price?: number;
  notionalUsdt?: number;
  realizedPnl?: number;
  fee?: number;
  feeAsset?: string;
  walletBalanceUsdt?: number;
  balanceDeltaUsdt?: number;
  orderId?: string;
  tradeId?: string;
  sourceLabel: string;
  detail: string;
}

interface ScoutOwnSyncMeta {
  scoutId: string;
  scoutName?: string;
  exchange?: 'BINANCE' | 'OKX';
  lastSyncedAt?: number;
  lastCopyWalletUsdt?: number | null;
  lastFapiAvailUsdt?: number | null;
  lastFapiTotalUsdt?: number | null;
  lastOkxAvailUsdt?: number | null;
  lastOkxTotalUsdt?: number | null;
  lastOkxFundingUsdt?: number | null;
  copyWalletLimitationNote?: string;
  lastSyncSummary?: string;
  lastSyncError?: string;
}

interface ScoutOwnLedgerSummary {
  totalCount: number;
  fillCount: number;
  positionChangeCount: number;
  incomeCount: number;
  balanceChangeCount: number;
  totalRealizedPnlUsdt: number;
  totalFeeUsdt: number;
  latestRecordAt?: number;
}

interface ScoutOwnRecordsPayload {
  scoutId: string;
  records: ScoutOwnTradeRecordItem[];
  summary: ScoutOwnLedgerSummary;
  syncMeta: ScoutOwnSyncMeta | null;
  updatedAt: number;
}

export interface ScoutOwnRecordsSectionProps {
  activeScout: ScoutAccountConfig;
  activeExtra: ScoutProExtraConfig;
  primaryMonitorTask: MonitorTaskStatusData | null;
}

const LOCAL_CACHE_PREFIX = 'scout_own_records_cache_v1_';

const CATEGORY_LABELS: Record<ScoutOwnRecordCategory, string> = {
  FILL: '真实成交',
  POSITION_CHANGE: '持仓变化',
  INCOME_PNL: '盈亏流水',
  BALANCE_CHANGE: '余额变动',
};

const WALLET_SCOPE_LABELS: Record<ScoutOwnWalletScope, string> = {
  FAPI_FUTURES: '普通合约 (fapi)',
  COPY_WALLET: '跟单子钱包 (Copy)',
  OKX_SWAP: '欧易合约 (SWAP)',
  OKX_COPY: '欧易跟单子仓',
  ASSET_TRANSFER: '资金划转',
};

function resolveScoutOwnExchange(
  scout: ScoutAccountConfig,
  extra: ScoutProExtraConfig,
  task: MonitorTaskStatusData | null
): 'BINANCE' | 'OKX' {
  if (task?.exchange === 'BINANCE' || task?.exchange === 'OKX') return task.exchange;
  if (extra?.uiExchange === 'BINANCE' || extra?.uiExchange === 'OKX') return extra.uiExchange;
  if (scout.lockedExchange === 'BINANCE' || scout.lockedExchange === 'OKX') return scout.lockedExchange;
  return String(scout.exchange || '').includes('BINANCE') ? 'BINANCE' : 'OKX';
}

export const ScoutOwnRecordsSection: React.FC<ScoutOwnRecordsSectionProps> = ({
  activeScout,
  activeExtra,
  primaryMonitorTask,
}) => {
  const [payload, setPayload] = useState<ScoutOwnRecordsPayload | null>(() => {
    try {
      const raw = localStorage.getItem(`${LOCAL_CACHE_PREFIX}${activeScout.id}`);
      return raw ? (JSON.parse(raw) as ScoutOwnRecordsPayload) : null;
    } catch {
      return null;
    }
  });
  const [categoryFilter, setCategoryFilter] = useState<'ALL' | ScoutOwnRecordCategory>('ALL');
  const [isLoading, setIsLoading] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);

  const exchange = resolveScoutOwnExchange(activeScout, activeExtra, primaryMonitorTask);
  const hasOwnCredentials = Boolean(
    activeScout.apiKey?.trim() &&
      activeScout.apiSecret?.trim() &&
      (exchange === 'BINANCE' || (activeScout.passphrase || '').trim())
  );

  const fetchRecords = useCallback(async () => {
    setIsLoading(true);
    try {
      const resp = await resilientFetch(
        `/api/scout/account-records?scoutId=${encodeURIComponent(activeScout.id)}`,
        { timeoutMs: 8000, retries: 1, skipHealthProbeOnFail: true }
      );
      const json = await resp.json().catch(() => null);
      if (resp.ok && json?.success) {
        const nextPayload: ScoutOwnRecordsPayload = {
          scoutId: json.scoutId || activeScout.id,
          records: Array.isArray(json.records) ? json.records : [],
          summary: json.summary || {
            totalCount: 0,
            fillCount: 0,
            positionChangeCount: 0,
            incomeCount: 0,
            balanceChangeCount: 0,
            totalRealizedPnlUsdt: 0,
            totalFeeUsdt: 0,
          },
          syncMeta: json.syncMeta || null,
          updatedAt: json.updatedAt || Date.now(),
        };
        setPayload(nextPayload);
        setErrorMsg(null);
        try {
          localStorage.setItem(`${LOCAL_CACHE_PREFIX}${activeScout.id}`, JSON.stringify(nextPayload));
        } catch {}
      }
    } catch (err: any) {
      setErrorMsg(err?.message || '读取跟单号交易记录失败');
    } finally {
      setIsLoading(false);
    }
  }, [activeScout.id]);

  // 切换侦察兵时立即先展示本地缓存，再请求最新持久化台账
  useEffect(() => {
    try {
      const raw = localStorage.getItem(`${LOCAL_CACHE_PREFIX}${activeScout.id}`);
      setPayload(raw ? (JSON.parse(raw) as ScoutOwnRecordsPayload) : null);
    } catch {
      setPayload(null);
    }
    setErrorMsg(null);
    setSyncNotice(null);
    void fetchRecords();
  }, [activeScout.id, fetchRecords]);

  // 订阅 SSE `scout_records` 事件实现秒级实时刷新
  useEffect(() => {
    const unsub = scoutSseClient.subscribe((msg) => {
      if (msg.kind === 'scout_records') {
        void fetchRecords();
      }
    });
    return unsub;
  }, [fetchRecords]);

  const handleSyncOwnRecords = async () => {
    if (isSyncing) return;
    setIsSyncing(true);
    setErrorMsg(null);
    setSyncNotice(null);
    try {
      const resp = await resilientFetch('/api/scout/account-records/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scoutId: activeScout.id,
          scoutName: activeScout.name,
          exchange,
          ...(activeScout.apiKey?.trim() ? { apiKey: activeScout.apiKey.trim() } : {}),
          ...(activeScout.apiSecret?.trim() ? { apiSecret: activeScout.apiSecret.trim() } : {}),
          ...(activeScout.passphrase?.trim() ? { passphrase: activeScout.passphrase.trim() } : {}),
        }),
        timeoutMs: 16000,
        retries: 0,
        skipHealthProbeOnFail: true,
      });
      const json = await resp.json().catch(() => null);
      if (!resp.ok || !json?.success) {
        throw new Error(json?.error || `同步跟单号记录失败 (HTTP ${resp.status})`);
      }
      const nextPayload: ScoutOwnRecordsPayload = {
        scoutId: json.scoutId || activeScout.id,
        records: Array.isArray(json.records) ? json.records : [],
        summary: json.summary || {
          totalCount: 0,
          fillCount: 0,
          positionChangeCount: 0,
          incomeCount: 0,
          balanceChangeCount: 0,
          totalRealizedPnlUsdt: 0,
          totalFeeUsdt: 0,
        },
        syncMeta: json.syncMeta || null,
        updatedAt: json.updatedAt || Date.now(),
      };
      setPayload(nextPayload);
      try {
        localStorage.setItem(`${LOCAL_CACHE_PREFIX}${activeScout.id}`, JSON.stringify(nextPayload));
      } catch {}
      setSyncNotice(
        json.syncedNewCount > 0
          ? `同步完成：新增/更新 ${json.syncedNewCount} 条跟单号自身记录`
          : json.syncMeta?.lastSyncSummary || '对账完成，暂无新增跟单号自身交易记录'
      );
    } catch (err: any) {
      setErrorMsg(err?.message || '同步跟单号自身交易记录失败');
    } finally {
      setIsSyncing(false);
    }
  };

  const handleClearOwnRecords = async () => {
    try {
      const resp = await resilientFetch('/api/scout/account-records/clear', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scoutId: activeScout.id }),
        timeoutMs: 8000,
        retries: 0,
        skipHealthProbeOnFail: true,
      });
      const json = await resp.json().catch(() => null);
      if (resp.ok && json?.success) {
        const cleared: ScoutOwnRecordsPayload = {
          scoutId: json.scoutId || activeScout.id,
          records: [],
          summary: json.summary,
          syncMeta: json.syncMeta || null,
          updatedAt: json.updatedAt || Date.now(),
        };
        setPayload(cleared);
        try {
          localStorage.setItem(`${LOCAL_CACHE_PREFIX}${activeScout.id}`, JSON.stringify(cleared));
        } catch {}
        setSyncNotice('已清空该侦察兵本地自身交易台账');
      }
    } catch {}
  };

  const records = payload?.records || [];
  const filteredRecords = useMemo(() => {
    if (categoryFilter === 'ALL') return records;
    return records.filter((r) => r.category === categoryFilter);
  }, [records, categoryFilter]);

  const summary = payload?.summary;
  const syncMeta = payload?.syncMeta;
  const copyWalletUsdt =
    primaryMonitorTask?.binanceCopyWalletUsdt ?? syncMeta?.lastCopyWalletUsdt ?? null;
  const fapiTotalUsdt =
    primaryMonitorTask?.subAccountTotalUsdt ?? syncMeta?.lastFapiTotalUsdt ?? null;
  const okxTotalUsdt =
    primaryMonitorTask?.subAccountTotalUsdt ?? syncMeta?.lastOkxTotalUsdt ?? null;

  return (
    <div className="p-4 rounded-xl bg-slate-900/75 border border-emerald-500/35 space-y-3">
      {/* 标题与操作栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 flex-wrap">
          <Database size={15} className="text-emerald-400 shrink-0" />
          <h3 className="font-black text-emerald-300 text-xs sm:text-[13px]">
            「{formatScoutDisplayLabel(activeScout)}」跟单号自身交易数据记录
          </h3>
          <span className="px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 text-[10px] font-bold text-emerald-200">
            独立台账 · 仅采集小号自身数据（非带单员模拟）
          </span>
          <span className="px-1.5 py-0.5 rounded bg-slate-800 text-[10px] font-mono text-slate-300">
            {exchange}
          </span>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {records.length > 0 && (
            <button
              type="button"
              onClick={handleClearOwnRecords}
              className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-[11px] font-bold flex items-center gap-1 cursor-pointer"
              title="仅清空当前侦察兵跟单号的自身记录台账"
            >
              <Trash2 size={11} /> 清空记录
            </button>
          )}
          <button
            type="button"
            onClick={handleSyncOwnRecords}
            disabled={isSyncing || !hasOwnCredentials}
            className="px-3 py-1 rounded-lg bg-emerald-600/25 hover:bg-emerald-600/40 border border-emerald-500/45 text-emerald-200 text-[11px] font-bold flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
            title={
              hasOwnCredentials
                ? '直接向交易所查询该侦察兵小号自身的真实成交、收益流水与钱包余额变动'
                : '请先在 ① 基础设施区为该侦察兵配置小号只读 API Key / Secret'
            }
          >
            <RefreshCw size={11} className={isSyncing ? 'animate-spin' : ''} />
            {isSyncing ? '同步对账中...' : '同步跟单号真实记录'}
          </button>
        </div>
      </div>

      {/* 账户余额与累计摘要条 */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
        <div className="px-2.5 py-2 rounded-lg bg-slate-950/80 border border-slate-800">
          <div className="text-[10px] text-slate-400">跟单号自身记录总数</div>
          <div className="font-mono font-black text-white mt-0.5">
            {summary?.totalCount ?? records.length} 条
            {summary && summary.fillCount > 0 && (
              <span className="text-[10px] font-normal text-emerald-300 ml-1">
                (成交 {summary.fillCount})
              </span>
            )}
          </div>
        </div>

        <div className="px-2.5 py-2 rounded-lg bg-slate-950/80 border border-slate-800">
          <div className="text-[10px] text-slate-400">小号自身已实现盈亏</div>
          <div
            className={`font-mono font-black mt-0.5 ${
              (summary?.totalRealizedPnlUsdt ?? 0) >= 0 ? 'text-emerald-400' : 'text-rose-400'
            }`}
          >
            {(summary?.totalRealizedPnlUsdt ?? 0) >= 0 ? '+' : ''}
            {(summary?.totalRealizedPnlUsdt ?? 0).toFixed(2)} U
          </div>
        </div>

        <div className="px-2.5 py-2 rounded-lg bg-slate-950/80 border border-slate-800">
          <div className="text-[10px] text-slate-400 flex items-center gap-1">
            <Wallet size={10} />
            {exchange === 'BINANCE' ? '普通合约(fapi) / 跟单钱包' : '欧易交易账户权益'}
          </div>
          <div className="font-mono font-bold text-cyan-200 mt-0.5">
            {exchange === 'BINANCE'
              ? `${fapiTotalUsdt !== null ? `${fapiTotalUsdt.toFixed(2)}U` : '--'} / ${
                  copyWalletUsdt !== null ? `${copyWalletUsdt.toFixed(2)}U` : '--'
                }`
              : okxTotalUsdt !== null
                ? `${okxTotalUsdt.toFixed(2)} U`
                : '--'}
          </div>
        </div>

        <div className="px-2.5 py-2 rounded-lg bg-slate-950/80 border border-slate-800">
          <div className="text-[10px] text-slate-400">最近同步对账</div>
          <div className="font-mono text-slate-300 mt-0.5">
            {syncMeta?.lastSyncedAt
              ? new Date(syncMeta.lastSyncedAt).toLocaleTimeString()
              : isLoading
                ? '读取中...'
                : '等待实时推送/对账'}
          </div>
        </div>
      </div>

      {/* 可用通道与官方接口边界摘要 */}
      {hasOwnCredentials && (
        <div className="px-3 py-2 rounded-lg bg-slate-950/75 border border-slate-800 text-[11px] text-slate-300 leading-relaxed space-y-1">
          {exchange === 'BINANCE' ? (
            <>
              <div>
                <span className="text-emerald-300 font-bold">✅ 已接通通道：</span>
                私有WS(<span className="font-mono">{primaryMonitorTask?.wsConnected ? 'fapi在线' : '重连/REST兜底'}</span>)
                {' · '}普通合约成交/收益流水(<span className="font-mono">userTrades/income</span>)
                {' · '}跟单钱包余额变动(
                <span className="font-mono">
                  {copyWalletUsdt !== null
                    ? `${copyWalletUsdt.toFixed(2)}U`
                    : primaryMonitorTask?.binanceCopyWalletError
                      ? '需Spot/Wallet读取权限'
                      : '探测中'}
                </span>
                ){' · '}现货↔合约划转(手动同步)
              </div>
              <div className="text-slate-400">
                <span className="text-amber-300 font-bold">🔒 官方未开放：</span>
                币安 Open API 未向跟随者开放 Copy Trading 子钱包实时持仓、逐笔跟单成交明细及私域跟单关系校验（仅记录可查余额变动差值与 fapi 自身记录）。
              </div>
            </>
          ) : (
            <div>
              <span className="text-emerald-300 font-bold">✅ 已接通通道：</span>
              欧易私有WS(<span className="font-mono">{primaryMonitorTask?.wsConnected ? '在线' : '重连/REST兜底'}</span>)
              {' · '}成交明细(<span className="font-mono">trade/fills</span>)
              {' · '}账单流水(<span className="font-mono">account/bills</span>)
              {' · '}跟单子仓/历史子仓(<span className="font-mono">{primaryMonitorTask?.okx59263FallbackActive ? '59263受限' : '正常'}</span>)
            </div>
          )}
        </div>
      )}

      {/* 币安 Copy Trading 子钱包隔离说明 / API 受限提示 */}
      {exchange === 'BINANCE' && (copyWalletUsdt ?? 0) > 0 ? (
        <div className="px-3 py-2 rounded-lg bg-amber-950/35 border border-amber-500/35 text-[11px] text-amber-200 leading-relaxed">
          💼 <strong>币安跟单子钱包隔离说明：</strong>
          检测到该小号「跟单子钱包 (Copy Trading)」余额为{' '}
          <strong className="font-mono text-amber-300">{copyWalletUsdt!.toFixed(2)} USDT</strong>。
          因币安官方 Open API 不向跟随者开放 Copy Trading 子钱包逐笔下单/持仓接口，此处仅客观采集该小号自身的{' '}
          <span className="font-mono">fapi</span> 成交/收益流水、私有 WS 推送及跟单钱包余额真实变动差值（已过滤 ±0.01U 微小估值抖动，绝不用带单员数据冒充）。
        </div>
      ) : syncMeta?.copyWalletLimitationNote ? (
        <div className="px-3 py-2 rounded-lg bg-amber-950/30 border border-amber-500/30 text-[11px] text-amber-200 leading-relaxed">
          ℹ️ {syncMeta.copyWalletLimitationNote}
        </div>
      ) : null}

      {!hasOwnCredentials && (
        <div className="px-3 py-2 rounded-lg bg-slate-950/80 border border-slate-800 text-[11px] text-slate-400">
          ℹ️ 当前侦察兵尚未配置小号只读 API Key / Secret；配置并接入小号只读通道后，将自动记录该跟单号自身的 WS 成交、合约流水与余额变动。
        </div>
      )}

      {syncNotice && (
        <div className="px-3 py-1.5 rounded-lg bg-emerald-950/40 border border-emerald-500/35 text-[11px] text-emerald-200">
          ✅ {syncNotice}
        </div>
      )}

      {(errorMsg || syncMeta?.lastSyncError) && (
        <div className="px-3 py-1.5 rounded-lg bg-rose-950/40 border border-rose-500/35 text-[11px] text-rose-200">
          ⚠️ {errorMsg || syncMeta?.lastSyncError}
        </div>
      )}

      {/* 分类筛选按钮 */}
      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
        {(
          [
            { key: 'ALL', label: `全部 (${records.length})` },
            { key: 'FILL', label: `成交 (${summary?.fillCount ?? 0})` },
            { key: 'POSITION_CHANGE', label: `持仓变化 (${summary?.positionChangeCount ?? 0})` },
            { key: 'INCOME_PNL', label: `盈亏/资费 (${summary?.incomeCount ?? 0})` },
            { key: 'BALANCE_CHANGE', label: `余额变动 (${summary?.balanceChangeCount ?? 0})` },
          ] as const
        ).map((tab) => (
          <button
            key={tab.key}
            type="button"
            onClick={() => setCategoryFilter(tab.key)}
            className={`px-2.5 py-1 rounded-lg font-bold cursor-pointer transition-all ${
              categoryFilter === tab.key
                ? 'bg-emerald-600 text-white'
                : 'bg-slate-950 text-slate-400 hover:text-slate-200 border border-slate-800'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* 明细表格 or 规范空状态 */}
      {filteredRecords.length === 0 ? (
        <div className="p-5 rounded-xl bg-slate-950/75 border border-slate-800 text-center text-slate-400 text-xs">
          暂无该侦察兵交易记录
        </div>
      ) : (
        <div className="overflow-x-auto max-h-72 overflow-y-auto custom-scrollbar rounded-xl border border-slate-800">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="text-[11px] text-slate-500 bg-slate-950/90 border-b border-slate-800">
                <th className="py-1.5 px-2.5">时间</th>
                <th className="py-1.5 px-2.5">类型 / 账户域</th>
                <th className="py-1.5 px-2.5">币种 / 方向</th>
                <th className="py-1.5 px-2.5">动作</th>
                <th className="py-1.5 px-2.5">数量 / 价格</th>
                <th className="py-1.5 px-2.5">盈亏 / 余额变动</th>
                <th className="py-1.5 px-2.5">数据来源</th>
                <th className="py-1.5 px-2.5">明细</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60 font-mono text-[11px]">
              {filteredRecords.slice(0, 100).map((r) => {
                const pnlOrDelta =
                  typeof r.realizedPnl === 'number'
                    ? r.realizedPnl
                    : typeof r.balanceDeltaUsdt === 'number'
                      ? r.balanceDeltaUsdt
                      : null;
                return (
                  <tr key={r.recordId} className="hover:bg-slate-800/35">
                    <td className="py-1.5 px-2.5 text-slate-400 whitespace-nowrap">
                      {new Date(r.timestamp).toLocaleString()}
                    </td>
                    <td className="py-1.5 px-2.5 font-sans">
                      <span
                        className={`px-1.5 py-0.5 rounded text-[10px] font-bold mr-1 ${
                          r.category === 'FILL'
                            ? 'bg-emerald-500/20 text-emerald-300'
                            : r.category === 'POSITION_CHANGE'
                              ? 'bg-cyan-500/20 text-cyan-300'
                              : r.category === 'INCOME_PNL'
                                ? 'bg-indigo-500/20 text-indigo-300'
                                : 'bg-amber-500/20 text-amber-300'
                        }`}
                      >
                        {CATEGORY_LABELS[r.category]}
                      </span>
                      <div className="text-[10px] text-slate-400 mt-0.5">
                        {WALLET_SCOPE_LABELS[r.walletScope] || r.walletScope}
                      </div>
                    </td>
                    <td className="py-1.5 px-2.5 font-bold text-white whitespace-nowrap">
                      {r.symbol}{' '}
                      {r.side && (
                        <span
                          className={
                            r.side === 'LONG' || r.side === 'BUY'
                              ? 'text-emerald-400'
                              : 'text-rose-400'
                          }
                        >
                          {r.side}
                        </span>
                      )}
                    </td>
                    <td className="py-1.5 px-2.5 font-sans text-cyan-200 whitespace-nowrap">
                      {r.actionLabel}
                    </td>
                    <td className="py-1.5 px-2.5 text-slate-300 whitespace-nowrap">
                      {typeof r.qty === 'number' && r.qty > 0
                        ? `${r.qty}${typeof r.price === 'number' && r.price > 0 ? ` @ ${r.price}` : ''}`
                        : typeof r.walletBalanceUsdt === 'number'
                          ? `余额 ${r.walletBalanceUsdt.toFixed(2)}U`
                          : '--'}
                    </td>
                    <td
                      className={`py-1.5 px-2.5 font-bold whitespace-nowrap ${
                        pnlOrDelta === null
                          ? 'text-slate-400'
                          : pnlOrDelta >= 0
                            ? 'text-emerald-400'
                            : 'text-rose-400'
                      }`}
                    >
                      {pnlOrDelta !== null ? (
                        <>
                          {pnlOrDelta >= 0 ? '+' : ''}
                          {pnlOrDelta.toFixed(4)}U
                        </>
                      ) : typeof r.fee === 'number' && r.fee > 0 ? (
                        <span className="text-amber-300">
                          -{r.fee} {r.feeAsset || 'USDT'}
                        </span>
                      ) : (
                        '--'
                      )}
                    </td>
                    <td className="py-1.5 px-2.5 font-sans whitespace-nowrap">
                      <span className="px-1.5 py-0.5 rounded bg-slate-800 border border-slate-700 text-[10px] text-cyan-300">
                        {r.sourceLabel}
                      </span>
                    </td>
                    <td className="py-1.5 px-2.5 font-sans text-slate-300 max-w-[260px] truncate" title={r.detail}>
                      {r.detail}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
