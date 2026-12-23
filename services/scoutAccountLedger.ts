/**
 * 📒 [Scout Account Own Trade & Balance Ledger]
 * services/scoutAccountLedger.ts
 *
 * 严格独立于“带单员公域/直读兜底”和“A/B 模拟沙盒”账本：
 * - 仅记录【侦察兵跟单号自身】真实发生的交易成交、收益流水、自身持仓变化与钱包/子钱包余额变动；
 * - 绝对不接收、不混入任何带单员（如 PUBLIC_DIRECT / 带单直读兜底）持仓或模拟单数据；
 * - 按 parentScoutId 独立隔离存储并原子落盘至 scout_account_records.json，刷新/重启后不丢失。
 */

import fs from 'fs';
import path from 'path';
import { parseScoutTargetKey } from '../src/copySignal/copySignalTypes';

export type ScoutAccountRecordExchange = 'BINANCE' | 'OKX';

export type ScoutAccountRecordCategory =
  | 'FILL'
  | 'POSITION_CHANGE'
  | 'INCOME_PNL'
  | 'BALANCE_CHANGE';

export type ScoutWalletScope =
  | 'FAPI_FUTURES'
  | 'COPY_WALLET'
  | 'OKX_SWAP'
  | 'OKX_COPY'
  | 'ASSET_TRANSFER';

export interface ScoutAccountTradeRecord {
  recordId: string;
  dedupKey: string;
  scoutId: string; // normalized parentScoutId
  scoutName: string;
  exchange: ScoutAccountRecordExchange;
  timestamp: number;
  category: ScoutAccountRecordCategory;
  walletScope: ScoutWalletScope;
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

export interface ScoutAccountSyncMeta {
  scoutId: string;
  scoutName?: string;
  exchange?: ScoutAccountRecordExchange;
  lastSyncedAt?: number;
  lastAutoRestSyncAt?: number;
  lastCopyWalletUsdt?: number | null;
  lastRecordedCopyWalletUsdt?: number | null;
  lastCopyWalletRecordAt?: number;
  lastFapiAvailUsdt?: number | null;
  lastFapiTotalUsdt?: number | null;
  lastOkxAvailUsdt?: number | null;
  lastOkxTotalUsdt?: number | null;
  lastOkxFundingUsdt?: number | null;
  copyWalletLimitationNote?: string;
  lastSyncSummary?: string;
  lastSyncError?: string;
}

export interface ScoutAccountLedgerSummary {
  totalCount: number;
  fillCount: number;
  positionChangeCount: number;
  incomeCount: number;
  balanceChangeCount: number;
  totalRealizedPnlUsdt: number;
  totalFeeUsdt: number;
  latestRecordAt?: number;
}

export interface ScoutAccountLedgerResponse {
  scoutId: string;
  records: ScoutAccountTradeRecord[];
  summary: ScoutAccountLedgerSummary;
  syncMeta: ScoutAccountSyncMeta | null;
  updatedAt: number;
}

interface PersistedScoutLedgerBucket {
  records: ScoutAccountTradeRecord[];
  syncMeta: ScoutAccountSyncMeta;
}

const ACCOUNT_LEDGER_FILE_PATH = path.join(process.cwd(), 'scout_account_records.json');
const MAX_RECORDS_PER_SCOUT = 300;
const round4 = (n: number) => (Number.isFinite(n) ? Math.round(n * 10000) / 10000 : 0);
const round2 = (n: number) => (Number.isFinite(n) ? Math.round(n * 100) / 100 : 0);

function resolveParentScoutId(rawScoutId: string): string {
  const clean = String(rawScoutId || '').trim();
  if (!clean) return '';
  return parseScoutTargetKey(clean).parentScoutId || clean;
}

class ScoutAccountLedgerService {
  private buckets = new Map<string, PersistedScoutLedgerBucket>();
  private changeListeners = new Set<() => void>();
  private saveTimer: NodeJS.Timeout | null = null;
  private notifyTimer: NodeJS.Timeout | null = null;
  private loaded = false;

  constructor() {
    this.loadFromDisk();
  }

  public onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
      if (this.changeListeners.size === 0 && this.notifyTimer) {
        clearTimeout(this.notifyTimer);
        this.notifyTimer = null;
      }
    };
  }

  private notifyChange(immediate = false): void {
    if (this.changeListeners.size === 0) return;
    if (immediate) {
      if (this.notifyTimer) {
        clearTimeout(this.notifyTimer);
        this.notifyTimer = null;
      }
      for (const listener of this.changeListeners) {
        try {
          listener();
        } catch {}
      }
      return;
    }
    if (this.notifyTimer) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null;
      for (const listener of this.changeListeners) {
        try {
          listener();
        } catch {}
      }
    }, 80);
  }

  private loadFromDisk(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      if (!fs.existsSync(ACCOUNT_LEDGER_FILE_PATH)) return;
      const raw = fs.readFileSync(ACCOUNT_LEDGER_FILE_PATH, 'utf-8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.scouts && typeof parsed.scouts === 'object') {
        for (const [id, bucket] of Object.entries<any>(parsed.scouts)) {
          const parentId = resolveParentScoutId(id);
          if (!parentId || !bucket || typeof bucket !== 'object') continue;
          const records: ScoutAccountTradeRecord[] = Array.isArray(bucket.records)
            ? bucket.records
                .filter((r: any) => r && typeof r === 'object' && r.recordId && r.dedupKey)
                .slice(0, MAX_RECORDS_PER_SCOUT)
            : [];
          const syncMeta: ScoutAccountSyncMeta =
            bucket.syncMeta && typeof bucket.syncMeta === 'object'
              ? { ...bucket.syncMeta, scoutId: parentId }
              : { scoutId: parentId };
          this.buckets.set(parentId, { records, syncMeta });
        }
      }
    } catch (err) {
      console.warn('[ScoutAccountLedger] 读取 scout_account_records.json 失败，初始化空账本:', err);
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveNow();
    }, 1000);
  }

  public saveNow(): void {
    try {
      const scoutsObj: Record<string, PersistedScoutLedgerBucket> = {};
      for (const [id, bucket] of this.buckets.entries()) {
        scoutsObj[id] = bucket;
      }
      const tmpPath = `${ACCOUNT_LEDGER_FILE_PATH}.${Date.now()}.tmp`;
      fs.writeFileSync(
        tmpPath,
        JSON.stringify({ version: 1, updatedAt: Date.now(), scouts: scoutsObj }, null, 2),
        'utf-8'
      );
      fs.renameSync(tmpPath, ACCOUNT_LEDGER_FILE_PATH);
    } catch (err) {
      console.error('[ScoutAccountLedger] 保存侦察兵自身交易台账失败:', err);
    }
  }

  private ensureBucket(rawScoutId: string): PersistedScoutLedgerBucket | null {
    const parentId = resolveParentScoutId(rawScoutId);
    if (!parentId) return null;
    let bucket = this.buckets.get(parentId);
    if (!bucket) {
      bucket = {
        records: [],
        syncMeta: { scoutId: parentId },
      };
      this.buckets.set(parentId, bucket);
    }
    return bucket;
  }

  public recordEntries(
    entries: Array<Omit<ScoutAccountTradeRecord, 'recordId'> & { recordId?: string }>,
    options?: { immediateSave?: boolean }
  ): number {
    if (!Array.isArray(entries) || entries.length === 0) return 0;
    let insertedOrUpdated = 0;

    for (const rawEntry of entries) {
      const parentId = resolveParentScoutId(rawEntry.scoutId);
      if (!parentId || !rawEntry.dedupKey) continue;
      const bucket = this.ensureBucket(parentId);
      if (!bucket) continue;

      const ts = Number.isFinite(rawEntry.timestamp) && rawEntry.timestamp > 0 ? rawEntry.timestamp : Date.now();
      const normalized: ScoutAccountTradeRecord = {
        ...rawEntry,
        scoutId: parentId,
        scoutName: String(rawEntry.scoutName || bucket.syncMeta.scoutName || parentId).trim(),
        symbol: String(rawEntry.symbol || 'USDT').toUpperCase().trim() || 'USDT',
        timestamp: ts,
        ...(typeof rawEntry.qty === 'number' && Number.isFinite(rawEntry.qty)
          ? { qty: round4(rawEntry.qty) }
          : {}),
        ...(typeof rawEntry.price === 'number' && Number.isFinite(rawEntry.price)
          ? { price: rawEntry.price }
          : {}),
        ...(typeof rawEntry.notionalUsdt === 'number' && Number.isFinite(rawEntry.notionalUsdt)
          ? { notionalUsdt: round2(rawEntry.notionalUsdt) }
          : {}),
        ...(typeof rawEntry.realizedPnl === 'number' && Number.isFinite(rawEntry.realizedPnl)
          ? { realizedPnl: round4(rawEntry.realizedPnl) }
          : {}),
        ...(typeof rawEntry.fee === 'number' && Number.isFinite(rawEntry.fee)
          ? { fee: round4(rawEntry.fee) }
          : {}),
        ...(typeof rawEntry.walletBalanceUsdt === 'number' && Number.isFinite(rawEntry.walletBalanceUsdt)
          ? { walletBalanceUsdt: round2(rawEntry.walletBalanceUsdt) }
          : {}),
        ...(typeof rawEntry.balanceDeltaUsdt === 'number' && Number.isFinite(rawEntry.balanceDeltaUsdt)
          ? { balanceDeltaUsdt: round2(rawEntry.balanceDeltaUsdt) }
          : {}),
        recordId:
          rawEntry.recordId ||
          `SAR_${parentId}_${ts.toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      };

      const existingIdx = bucket.records.findIndex((r) => r.dedupKey === normalized.dedupKey);
      if (existingIdx >= 0) {
        const existing = bucket.records[existingIdx];
        const merged: ScoutAccountTradeRecord = {
          ...existing,
          ...normalized,
          recordId: existing.recordId,
          timestamp: Math.max(existing.timestamp, normalized.timestamp),
          realizedPnl:
            normalized.realizedPnl !== undefined ? normalized.realizedPnl : existing.realizedPnl,
          fee: normalized.fee !== undefined ? normalized.fee : existing.fee,
          price: normalized.price !== undefined && normalized.price > 0 ? normalized.price : existing.price,
          qty: normalized.qty !== undefined && normalized.qty > 0 ? normalized.qty : existing.qty,
        };
        const changed = JSON.stringify(existing) !== JSON.stringify(merged);
        if (changed) {
          bucket.records[existingIdx] = merged;
          insertedOrUpdated += 1;
        }
      } else {
        bucket.records.push(normalized);
        insertedOrUpdated += 1;
      }

      if (!bucket.syncMeta.exchange) {
        bucket.syncMeta.exchange = normalized.exchange;
      }
      if (!bucket.syncMeta.scoutName && normalized.scoutName) {
        bucket.syncMeta.scoutName = normalized.scoutName;
      }
    }

    if (insertedOrUpdated > 0) {
      for (const bucket of this.buckets.values()) {
        bucket.records.sort((a, b) => b.timestamp - a.timestamp);
        if (bucket.records.length > MAX_RECORDS_PER_SCOUT) {
          bucket.records.length = MAX_RECORDS_PER_SCOUT;
        }
      }
      if (options?.immediateSave) {
        this.saveNow();
      } else {
        this.scheduleSave();
      }
      this.notifyChange(Boolean(options?.immediateSave));
    }

    return insertedOrUpdated;
  }

  public recordEntry(
    entry: Omit<ScoutAccountTradeRecord, 'recordId'> & { recordId?: string },
    options?: { immediateSave?: boolean }
  ): boolean {
    return this.recordEntries([entry], options) > 0;
  }

  public updateSyncMeta(
    rawScoutId: string,
    patch: Partial<ScoutAccountSyncMeta>,
    options?: { immediateSave?: boolean; notify?: boolean }
  ): ScoutAccountSyncMeta | null {
    const parentId = resolveParentScoutId(rawScoutId);
    if (!parentId) return null;
    const bucket = this.ensureBucket(parentId);
    if (!bucket) return null;

    const prev = bucket.syncMeta;
    const next: ScoutAccountSyncMeta = {
      ...prev,
      ...patch,
      scoutId: parentId,
    };
    if (JSON.stringify(prev) === JSON.stringify(next)) {
      return { ...next };
    }
    bucket.syncMeta = next;
    if (options?.immediateSave) {
      this.saveNow();
    } else {
      this.scheduleSave();
    }
    if (options?.notify !== false) {
      this.notifyChange(Boolean(options?.immediateSave));
    }
    return { ...next };
  }

  public getSyncMeta(rawScoutId: string): ScoutAccountSyncMeta | null {
    const parentId = resolveParentScoutId(rawScoutId);
    if (!parentId) return null;
    const bucket = this.buckets.get(parentId);
    return bucket ? { ...bucket.syncMeta } : null;
  }

  public getRecordsForScout(
    rawScoutId: string,
    categoryFilter?: ScoutAccountRecordCategory | 'ALL'
  ): ScoutAccountLedgerResponse {
    const parentId = resolveParentScoutId(rawScoutId);
    const bucket = parentId ? this.buckets.get(parentId) : undefined;
    const allRecords = bucket ? [...bucket.records] : [];

    let fillCount = 0;
    let positionChangeCount = 0;
    let incomeCount = 0;
    let balanceChangeCount = 0;
    let totalRealizedPnlUsdt = 0;
    let totalFeeUsdt = 0;

    for (const r of allRecords) {
      if (r.category === 'FILL') fillCount += 1;
      else if (r.category === 'POSITION_CHANGE') positionChangeCount += 1;
      else if (r.category === 'INCOME_PNL') incomeCount += 1;
      else if (r.category === 'BALANCE_CHANGE') balanceChangeCount += 1;

      if (typeof r.realizedPnl === 'number' && Number.isFinite(r.realizedPnl)) {
        // Avoid double-counting FILL + INCOME_PNL when same PnL exists; sum PnL from INCOME_PNL if present else FILL
        if (r.category === 'FILL' || r.category === 'INCOME_PNL') {
          if (r.category === 'FILL') {
            totalRealizedPnlUsdt += r.realizedPnl;
          }
        }
      }
      if (typeof r.fee === 'number' && Number.isFinite(r.fee)) {
        totalFeeUsdt += Math.abs(r.fee);
      }
    }

    // If scout has INCOME_PNL records (e.g. fapi/v1/income REALIZED_PNL or OKX bills) but 0 FILL realizedPnl, reflect income PnL
    if (totalRealizedPnlUsdt === 0 && incomeCount > 0) {
      for (const r of allRecords) {
        if (r.category === 'INCOME_PNL' && typeof r.realizedPnl === 'number') {
          totalRealizedPnlUsdt += r.realizedPnl;
        }
      }
    }

    const filtered =
      categoryFilter && categoryFilter !== 'ALL'
        ? allRecords.filter((r) => r.category === categoryFilter)
        : allRecords;

    return {
      scoutId: parentId || String(rawScoutId || ''),
      records: filtered,
      summary: {
        totalCount: allRecords.length,
        fillCount,
        positionChangeCount,
        incomeCount,
        balanceChangeCount,
        totalRealizedPnlUsdt: round2(totalRealizedPnlUsdt),
        totalFeeUsdt: round4(totalFeeUsdt),
        latestRecordAt: allRecords[0]?.timestamp,
      },
      syncMeta: bucket ? { ...bucket.syncMeta } : null,
      updatedAt: Date.now(),
    };
  }

  public clearScoutRecords(rawScoutId: string): boolean {
    const parentId = resolveParentScoutId(rawScoutId);
    if (!parentId) return false;
    const bucket = this.buckets.get(parentId);
    if (!bucket) return false;
    bucket.records = [];
    bucket.syncMeta = {
      scoutId: parentId,
      scoutName: bucket.syncMeta.scoutName,
      exchange: bucket.syncMeta.exchange,
    };
    this.saveNow();
    this.notifyChange(true);
    return true;
  }

  public dispose(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.notifyTimer) {
      clearTimeout(this.notifyTimer);
      this.notifyTimer = null;
    }
    this.saveNow();
  }
}

export const scoutAccountLedger = new ScoutAccountLedgerService();
