import { Position, UnifiedKline } from '../types';
import { fetchWithFallback } from './apiService';
import { binanceKlineWs } from './binanceKlineWs';
import { klineDailyStore } from './klineDailyStore';
import { klineMultiTfStore, timeframeToMs } from './klineMultiTfStore';
import { KLineSynthesizer } from './klineSynthesizer';
import { formatToBinanceSymbol, normalizeSymbol } from './symbolUtils';

export const POSITION_GENERAL_DEFAULT_TFS = ['1m', '5m', '15m', '1h'] as const;
const TARGET_CANDLE_COUNT = 300;
const DB_NAME = 'SaviorPositionKlineDB';
const STORE_NAME = 'position_klines_v1';
const DB_VERSION = 1;

const AUTO_HIGHER_TF_MAP: Record<string, string> = {
  '1m': '3m',
  '3m': '5m',
  '5m': '15m',
  '10m': '15m',
  '15m': '30m',
  '30m': '1h',
  '1h': '2h',
  '2h': '4h',
  '4h': '8h',
  '8h': '1d',
  '1d': '1d',
};

const VALID_NATIVE_TFS = new Set([
  '1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '8h', '12h', '1d', '3d', '1w'
]);

export interface PositionKlineEntry {
  key: string; // `${NORM}:${tf}`
  symbol: string; // normalized e.g. BTC
  binanceSymbol: string; // e.g. BTCUSDT
  tf: string;
  klines: UnifiedKline[];
  updatedAt: number;
}

interface BackfillTask {
  key: string;
  symbol: string;
  binanceSymbol: string;
  tf: string;
  targetCount: number;
  synthesize10m?: boolean;
  forceGapCheck?: boolean;
}

class PositionKlineStore {
  private db: IDBDatabase | null = null;
  private initPromise: Promise<void> | null = null;
  private hasHydrated = false;

  // 内存热镜像 & 活跃持仓受控周期映射
  private memoryMap = new Map<string, PositionKlineEntry>();
  private activeSymbolTfs = new Map<string, {
    binanceSymbol: string;
    nativeTfs: Set<string>;
    logicalTfs: Set<string>; // 包含 10m 等合成周期
    needs600For10m: boolean;
  }>();

  // 队列与去重防并发
  private taskQueue: BackfillTask[] = [];
  private queuedKeys = new Set<string>();
  private inFlightKeys = new Set<string>();
  private activeWorkers = 0;
  private readonly MAX_WORKERS = 2;

  // 节流持久化与延迟清理
  private dirtyPersistKeys = new Set<string>();
  private closedFlushTimer: any = null;
  private liveFlushTimer: any = null;
  private cleanupTimers = new Map<string, any>();
  private lastSyncSignature = '';
  private lastPositionsSnapshot: Position[] = [];

  constructor() {
    if (typeof window !== 'undefined') {
      this.initDB().then(() => this.hydrateFromDB());
      this.bindWsHooks();
      window.addEventListener('beforeunload', () => {
        this.flushDirtyToDBNow();
      });
    }
  }

  private makeKey(symbol: string, tf: string): string {
    const norm = normalizeSymbol(symbol).toUpperCase();
    return `${norm}:${tf.toLowerCase().trim()}`;
  }

  private async initDB(): Promise<void> {
    if (this.initPromise) return this.initPromise;
    if (typeof window === 'undefined' || !window.indexedDB) return;

    this.initPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onerror = () => {
          console.warn('[PositionKlineStore] IndexedDB open failed, fallback to memory only');
          resolve();
        };
        req.onsuccess = () => {
          this.db = req.result;
          resolve();
        };
        req.onupgradeneeded = (event) => {
          const db = (event.target as IDBOpenDBRequest).result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME, { keyPath: 'key' });
          }
        };
      } catch (e) {
        console.warn('[PositionKlineStore] IndexedDB init exception:', e);
        resolve();
      }
    });

    return this.initPromise;
  }

  /**
   * 启动阶段 0ms 预热：将上次持久化保存的持仓 K 线库恢复到内存 klineMultiTfStore
   */
  public async hydrateFromDB(): Promise<number> {
    await this.initDB();
    if (!this.db || this.hasHydrated) return 0;

    return new Promise((resolve) => {
      try {
        if (!this.db!.objectStoreNames.contains(STORE_NAME)) {
          this.hasHydrated = true;
          resolve(0);
          return;
        }
        const tx = this.db!.transaction(STORE_NAME, 'readonly');
        const store = tx.objectStore(STORE_NAME);
        const req = store.getAll();
        req.onsuccess = () => {
          const rows: PositionKlineEntry[] = req.result || [];
          let restored = 0;
          for (const row of rows) {
            if (!row || !row.key || !Array.isArray(row.klines) || row.klines.length === 0) continue;
            const bSym = row.binanceSymbol || formatToBinanceSymbol(row.symbol);
            const tf = row.tf.toLowerCase();
            this.memoryMap.set(row.key, {
              ...row,
              binanceSymbol: bSym,
              tf,
            });

            // 若内存中还没有更全/更新的 K 线，则立即写入 klineMultiTfStore
            const existing = klineMultiTfStore.getKlinesSync(bSym, tf, 1);
            const rowLastTime = row.klines[row.klines.length - 1]?.time || 0;
            const existingLastTime = existing && existing.length > 0 ? existing[existing.length - 1].time : 0;
            if (!existing || existing.length < row.klines.length || rowLastTime > existingLastTime) {
              klineMultiTfStore.setKlines(bSym, tf, row.klines);
              restored++;
            }

            // 若恢复了 5m 且活跃持仓需要 10m，可即时合成 10m
            if (tf === '5m' && row.klines.length >= 40) {
              const norm = normalizeSymbol(bSym).toUpperCase();
              const activeMeta = this.activeSymbolTfs.get(norm);
              if (activeMeta?.logicalTfs.has('10m')) {
                const synth10m = KLineSynthesizer.synthesize(row.klines, 10).slice(-TARGET_CANDLE_COUNT);
                if (synth10m.length > 0) {
                  klineMultiTfStore.setKlines(bSym, '10m', synth10m);
                }
              }
            }
          }
          this.hasHydrated = true;
          if (restored > 0) {
            console.log(`[PositionKlineStore] 启动预热恢复 ${restored} 组持仓 K 线库 (300根/组)`);
          }
          // 预热完成后重新校对一次当前活跃持仓，触发轻量缺口补洞
          if (this.lastPositionsSnapshot.length > 0) {
            this.lastSyncSignature = '';
            this.syncActivePositions(this.lastPositionsSnapshot);
          }
          resolve(restored);
        };
        req.onerror = () => {
          this.hasHydrated = true;
          resolve(0);
        };
      } catch (e) {
        this.hasHydrated = true;
        resolve(0);
      }
    });
  }

  private bindWsHooks(): void {
    // 1. 监听币安 @kline WS 实时广播更新，同步刷新持仓独立库与 IndexedDB 落盘
    binanceKlineWs.addListener((update) => {
      const norm = normalizeSymbol(update.symbol).toUpperCase();
      const meta = this.activeSymbolTfs.get(norm);
      if (!meta) return;

      const tf = update.tf.toLowerCase();
      if (!meta.logicalTfs.has(tf) && !meta.nativeTfs.has(tf)) return;

      const key = `${norm}:${tf}`;
      const snapshot = klineMultiTfStore.getKlinesSync(meta.binanceSymbol, tf, 1);
      if (snapshot && snapshot.length > 0) {
        const sliced = snapshot.slice(-TARGET_CANDLE_COUNT);
        this.memoryMap.set(key, {
          key,
          symbol: norm,
          binanceSymbol: meta.binanceSymbol,
          tf,
          klines: sliced,
          updatedAt: Date.now(),
        });
        this.schedulePersist(key, update.isFinal);
      }

      // 若是 5m 收盘/更新且持仓订阅了 10m，同步持久化 10m 视图
      if (tf === '5m' && meta.logicalTfs.has('10m')) {
        const key10m = `${norm}:10m`;
        const snap10m = klineMultiTfStore.getKlinesSync(meta.binanceSymbol, '10m', 1);
        if (snap10m && snap10m.length > 0) {
          this.memoryMap.set(key10m, {
            key: key10m,
            symbol: norm,
            binanceSymbol: meta.binanceSymbol,
            tf: '10m',
            klines: snap10m.slice(-TARGET_CANDLE_COUNT),
            updatedAt: Date.now(),
          });
          this.schedulePersist(key10m, update.isFinal);
        }
      }
    });

    // 2. 监听 WS 分片断线重连：自动对受保护持仓周期执行轻量缺口补洞（非全量 300 根）
    binanceKlineWs.onReconnect((streams) => {
      if (this.activeSymbolTfs.size === 0) return;
      const streamSet = new Set(streams.map(s => s.toLowerCase()));
      this.activeSymbolTfs.forEach((meta, norm) => {
        meta.nativeTfs.forEach((tf) => {
          const streamName = binanceKlineWs.formatStreamName(meta.binanceSymbol, tf);
          if (streamName && streamSet.has(streamName)) {
            this.enqueueTask({
              key: `${norm}:${tf}`,
              symbol: norm,
              binanceSymbol: meta.binanceSymbol,
              tf,
              targetCount: tf === '5m' && meta.needs600For10m ? 600 : TARGET_CANDLE_COUNT,
              synthesize10m: tf === '5m' && meta.logicalTfs.has('10m'),
              forceGapCheck: true,
            });
          }
        });
      });
    });
  }

  /**
   * 接收币安 Ticker 10Hz 实时广播价，零延迟刷入当前活跃持仓所有周期最新一根未收盘 K 线
   */
  public applyTickerPrices(prices: Record<string, number>): void {
    if (!prices || this.activeSymbolTfs.size === 0) return;
    const now = Date.now();

    this.activeSymbolTfs.forEach((meta, norm) => {
      const rawPrice = prices[norm] ?? prices[meta.binanceSymbol];
      if (rawPrice === undefined || !Number.isFinite(rawPrice) || rawPrice <= 0) return;

      meta.logicalTfs.forEach((tf) => {
        klineMultiTfStore.applyTickerPrice(meta.binanceSymbol, tf, rawPrice, now);
      });
    });
  }

  /**
   * 根据某币种当前的活跃持仓记录，推导应预存与守护的 K 线周期集合
   */
  private resolveSymbolTimeframes(posList: Position[]): {
    nativeTfs: Set<string>;
    logicalTfs: Set<string>;
    needs600For10m: boolean;
  } {
    const nativeTfs = new Set<string>();
    const logicalTfs = new Set<string>();
    let needs600For10m = false;

    for (const pos of posList) {
      const rawTf = (pos.signalTf || '').toLowerCase().trim();
      const hasExplicitSignalTf = Boolean(
        rawTf &&
        !pos.isManual &&
        (pos.signalCandle || pos.entryEmas || !(pos.entryId || '').startsWith('real_') || (pos.triggerReason || '').includes('信号'))
      );

      if (hasExplicitSignalTf) {
        if (rawTf === '10m') {
          logicalTfs.add('10m');
          logicalTfs.add('5m');
          logicalTfs.add('1m');
          logicalTfs.add('15m');
          nativeTfs.add('5m');
          nativeTfs.add('1m');
          nativeTfs.add('15m');
          needs600For10m = true;
        } else if (VALID_NATIVE_TFS.has(rawTf)) {
          logicalTfs.add(rawTf);
          nativeTfs.add(rawTf);
          logicalTfs.add('1m');
          nativeTfs.add('1m');

          // 兼容 ATR/趋势 EMA 的 AUTO 上一级周期，同时保证 15m 或自动周期不缺失
          const higherTf = AUTO_HIGHER_TF_MAP[rawTf];
          if (higherTf && VALID_NATIVE_TFS.has(higherTf)) {
            logicalTfs.add(higherTf);
            nativeTfs.add(higherTf);
          }
        } else {
          POSITION_GENERAL_DEFAULT_TFS.forEach((tf) => {
            logicalTfs.add(tf);
            nativeTfs.add(tf);
          });
        }
      } else {
        // 批量开仓 / 手动开仓 / 外部币安同步无明确信号周期 -> 预留通用核心周期 ['1m', '5m', '15m', '1h']
        POSITION_GENERAL_DEFAULT_TFS.forEach((tf) => {
          logicalTfs.add(tf);
          nativeTfs.add(tf);
        });
      }
    }

    if (posList.length > 0) {
      // 阶梯防爆 12 根 1H 均幅 4 档动态参数统一依赖 1h K 线
      logicalTfs.add('1h');
      nativeTfs.add('1h');
    }

    return { nativeTfs, logicalTfs, needs600For10m };
  }

  /**
   * 核心入口：同步当前持仓列表变化（O(N) 脏检查，绝不在 10Hz 渲染期间重复触发磁盘或网络操作）
   */
  public syncActivePositions(positions: Position[]): void {
    this.lastPositionsSnapshot = positions || [];

    const grouped = new Map<string, { binanceSymbol: string; list: Position[] }>();
    for (const pos of this.lastPositionsSnapshot) {
      if (!pos || !pos.symbol) continue;
      const isAlive = (pos.amount || 0) > 0.0001 || (pos.isAmputated && (pos.amputatedAmount || 0) > 0);
      if (!isAlive) continue;

      const norm = normalizeSymbol(pos.symbol).toUpperCase();
      if (!norm || norm === 'USDT') continue;
      const binanceSymbol = formatToBinanceSymbol(pos.symbol) || `${norm}USDT`;

      const bucket = grouped.get(norm);
      if (bucket) {
        bucket.list.push(pos);
      } else {
        grouped.set(norm, { binanceSymbol, list: [pos] });
      }
    }

    // 生成轻量签名做 O(N) 脏检查
    const nextPlan = new Map<string, {
      binanceSymbol: string;
      nativeTfs: Set<string>;
      logicalTfs: Set<string>;
      needs600For10m: boolean;
    }>();

    const sigParts: string[] = [];
    const sortedSyms = Array.from(grouped.keys()).sort();
    for (const norm of sortedSyms) {
      const { binanceSymbol, list } = grouped.get(norm)!;
      const resolved = this.resolveSymbolTimeframes(list);
      nextPlan.set(norm, {
        binanceSymbol,
        ...resolved,
      });
      sigParts.push(`${norm}:${Array.from(resolved.logicalTfs).sort().join(',')}`);
    }

    const signature = sigParts.join('|');
    if (signature === this.lastSyncSignature && this.hasHydrated) {
      return;
    }
    this.lastSyncSignature = signature;

    // 1. 若某币种重新出现在活跃持仓中（如对冲复开），立刻取消待清理定时器
    for (const norm of nextPlan.keys()) {
      const pendingCleanup = this.cleanupTimers.get(norm);
      if (pendingCleanup) {
        clearTimeout(pendingCleanup);
        this.cleanupTimers.delete(norm);
      }
    }

    // 2. 对已经全平离场的币种，挂起 4 秒防抖延迟清理（防原仓复开瞬删后重复拉取）
    for (const oldNorm of Array.from(this.activeSymbolTfs.keys())) {
      if (!nextPlan.has(oldNorm) && !this.cleanupTimers.has(oldNorm)) {
        const timer = setTimeout(() => {
          this.cleanupTimers.delete(oldNorm);
          if (!this.activeSymbolTfs.has(oldNorm)) {
            this.purgeSymbolData(oldNorm);
          }
        }, 4000);
        this.cleanupTimers.set(oldNorm, timer);
      }
    }

    // 3. 更新活跃映射、klineMultiTfStore 防驱逐锁、以及 binanceKlineWs 受保护长连接流
    this.activeSymbolTfs = nextPlan;
    const protectedPairs: Array<{ symbol: string; tf: string }> = [];
    const wsProtectedPairs: Array<{ symbol: string; tf: string }> = [];

    nextPlan.forEach((meta) => {
      meta.logicalTfs.forEach((tf) => {
        protectedPairs.push({ symbol: meta.binanceSymbol, tf });
      });
      meta.nativeTfs.forEach((tf) => {
        wsProtectedPairs.push({ symbol: meta.binanceSymbol, tf });
      });
    });

    klineMultiTfStore.setProtectedPositionKeys(protectedPairs);
    binanceKlineWs.syncProtectedPositions(wsProtectedPairs);

    // 4. 校验每个活跃 (symbol, tf) 的 300 根储备状态：0 请求复用或入队补齐
    nextPlan.forEach((meta, norm) => {
      meta.nativeTfs.forEach((tf) => {
        const targetCount = tf === '5m' && meta.needs600For10m ? 600 : TARGET_CANDLE_COUNT;
        const synth10m = tf === '5m' && meta.logicalTfs.has('10m');
        this.ensureSymbolTfReady(norm, meta.binanceSymbol, tf, targetCount, synth10m);
      });
    });
  }

  /**
   * 确保单组 (symbol, tf) 达标 300 根（优先 0 请求复用本地内存/初筛库，缺口仅增量补洞）
   */
  private ensureSymbolTfReady(
    norm: string,
    binanceSymbol: string,
    tf: string,
    targetCount: number,
    synth10m: boolean
  ): void {
    const key = `${norm}:${tf}`;
    const minAccepted = Math.floor(targetCount * 0.92); // 如 300 -> 276

    // 优先检查 klineMultiTfStore / klineDailyStore 是否已有全量新鲜缓存
    let local = klineMultiTfStore.getKlinesSync(binanceSymbol, tf, 1);
    if (!local || local.length < minAccepted) {
      const shortlistRaw = klineDailyStore.getShortlistKlineSync(binanceSymbol, tf, minAccepted);
      if (shortlistRaw && shortlistRaw.length >= minAccepted) {
        klineMultiTfStore.saveKlines(binanceSymbol, tf, shortlistRaw);
        local = klineMultiTfStore.getKlinesSync(binanceSymbol, tf, 1);
      }
    }

    if (local && local.length >= minAccepted) {
      const tfMs = timeframeToMs(tf);
      const lastTime = local[local.length - 1]?.time || 0;
      const nowBucket = tfMs > 0 ? Math.floor(Date.now() / tfMs) * tfMs : Date.now();
      const gapBars = tfMs > 0 ? Math.max(0, Math.round((nowBucket - lastTime) / tfMs)) : 0;

      if (gapBars <= 1) {
        // 0 次网络请求直接晋升为持仓常驻库！
        this.saveToMemoryAndDB(norm, binanceSymbol, tf, local.slice(-TARGET_CANDLE_COUNT));
        if (synth10m && local.length >= 40) {
          const synth = KLineSynthesizer.synthesize(local, 10).slice(-TARGET_CANDLE_COUNT);
          if (synth.length > 0) {
            klineMultiTfStore.setKlines(binanceSymbol, '10m', synth);
            this.saveToMemoryAndDB(norm, binanceSymbol, '10m', synth);
          }
        }
        return;
      }
    }

    // 不足或存在历史时间缺口 -> 入队补齐（内部会自动做小缺口增量拉取）
    this.enqueueTask({
      key,
      symbol: norm,
      binanceSymbol,
      tf,
      targetCount,
      synthesize10m: synth10m,
      forceGapCheck: true,
    });
  }

  private enqueueTask(task: BackfillTask): void {
    if (this.queuedKeys.has(task.key) || this.inFlightKeys.has(task.key)) return;
    this.queuedKeys.add(task.key);
    this.taskQueue.push(task);
    this.pumpQueue();
  }

  private pumpQueue(): void {
    while (this.activeWorkers < this.MAX_WORKERS && this.taskQueue.length > 0) {
      const task = this.taskQueue.shift()!;
      this.queuedKeys.delete(task.key);

      // 若在排队期间已经全平退仓，直接跳过
      if (!this.activeSymbolTfs.has(task.symbol)) {
        continue;
      }

      this.inFlightKeys.add(task.key);
      this.activeWorkers++;

      this.executeBackfillTask(task)
        .catch(() => {})
        .finally(() => {
          this.inFlightKeys.delete(task.key);
          this.activeWorkers--;
          setTimeout(() => this.pumpQueue(), 180);
        });
    }
  }

  private async executeBackfillTask(task: BackfillTask): Promise<void> {
    const { symbol, binanceSymbol, tf, targetCount, synthesize10m } = task;
    if (!this.activeSymbolTfs.has(symbol)) return;
    if (/[\u4e00-\u9fa5]/.test(binanceSymbol)) return; // 过滤中文测试币种

    const existing = klineMultiTfStore.getKlinesSync(binanceSymbol, tf, 1) || [];
    const tfMs = timeframeToMs(tf);
    let fetchLimit = targetCount;

    // 增量缺口模式：已有 >= 200 根时仅拉缺失那几根 + 5 根冗余
    if (existing.length >= 200 && tfMs > 0) {
      const lastTime = existing[existing.length - 1]?.time || 0;
      const nowBucket = Math.floor(Date.now() / tfMs) * tfMs;
      const gapBars = Math.max(0, Math.round((nowBucket - lastTime) / tfMs));
      if (gapBars <= 1 && existing.length >= Math.floor(targetCount * 0.92)) {
        return;
      }
      fetchLimit = Math.min(targetCount, Math.max(10, gapBars + 5));
    }

    const url = `https://fapi.binance.com/fapi/v1/klines?symbol=${binanceSymbol}&interval=${tf}&limit=${fetchLimit}`;
    const res = await fetchWithFallback(url, { priority: 'NORMAL', timeout: 8000 });
    if (!res.ok) return;

    const raw = await res.json();
    if (!Array.isArray(raw) || raw.length === 0) return;
    if (!this.activeSymbolTfs.has(symbol)) return;

    const parsed: UnifiedKline[] = raw
      .map((k: any) => ({
        time: Number(k[0]),
        open: parseFloat(k[1]) || 0,
        high: parseFloat(k[2]) || 0,
        low: parseFloat(k[3]) || 0,
        close: parseFloat(k[4]) || 0,
        volume: parseFloat(k[5]) || 0,
      }))
      .filter((k) => k.time > 0);

    if (parsed.length === 0) return;

    // 与现有缓存按 time 合并去重，防丢失早期 300 根或盘中最新未收盘推演
    let merged: UnifiedKline[];
    if (fetchLimit < targetCount && existing.length > 0) {
      const byTime = new Map<number, UnifiedKline>();
      existing.forEach((k) => byTime.set(k.time, k));
      parsed.forEach((k) => byTime.set(k.time, k));
      merged = Array.from(byTime.values())
        .sort((a, b) => a.time - b.time)
        .slice(-targetCount);
    } else {
      merged = parsed.slice(-targetCount);
    }

    klineMultiTfStore.setKlines(binanceSymbol, tf, merged);
    this.saveToMemoryAndDB(symbol, binanceSymbol, tf, merged.slice(-TARGET_CANDLE_COUNT));

    if (synthesize10m && tf === '5m' && merged.length >= 40) {
      const synth10m = KLineSynthesizer.synthesize(merged, 10).slice(-TARGET_CANDLE_COUNT);
      if (synth10m.length > 0) {
        klineMultiTfStore.setKlines(binanceSymbol, '10m', synth10m);
        this.saveToMemoryAndDB(symbol, binanceSymbol, '10m', synth10m);
      }
    }
  }

  private saveToMemoryAndDB(symbol: string, binanceSymbol: string, tf: string, klines: UnifiedKline[]): void {
    const key = `${symbol}:${tf}`;
    this.memoryMap.set(key, {
      key,
      symbol,
      binanceSymbol,
      tf,
      klines,
      updatedAt: Date.now(),
    });
    this.schedulePersist(key, true);
  }

  private schedulePersist(key: string, immediateClosedBatch: boolean): void {
    this.dirtyPersistKeys.add(key);
    if (!this.db) return;

    if (immediateClosedBatch) {
      if (!this.closedFlushTimer) {
        this.closedFlushTimer = setTimeout(() => {
          this.closedFlushTimer = null;
          this.flushDirtyToDBNow();
        }, 1200);
      }
    } else if (!this.liveFlushTimer) {
      this.liveFlushTimer = setTimeout(() => {
        this.liveFlushTimer = null;
        this.flushDirtyToDBNow();
      }, 5000);
    }
  }

  private flushDirtyToDBNow(): void {
    if (!this.db || this.dirtyPersistKeys.size === 0) return;
    const keys = Array.from(this.dirtyPersistKeys);
    this.dirtyPersistKeys.clear();

    try {
      if (!this.db.objectStoreNames.contains(STORE_NAME)) return;
      const tx = this.db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      for (const key of keys) {
        const entry = this.memoryMap.get(key);
        if (entry && entry.klines.length > 0) {
          store.put(entry);
        }
      }
    } catch (e) {
      console.warn('[PositionKlineStore] Failed to flush klines to IndexedDB:', e);
    }
  }

  private purgeSymbolData(normSymbol: string): void {
    const keysToDelete: string[] = [];
    for (const [key, entry] of this.memoryMap.entries()) {
      if (entry.symbol === normSymbol) {
        keysToDelete.push(key);
      }
    }
    keysToDelete.forEach((k) => {
      this.memoryMap.delete(k);
      this.dirtyPersistKeys.delete(k);
    });

    if (this.db && keysToDelete.length > 0) {
      try {
        const tx = this.db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        keysToDelete.forEach((k) => store.delete(k));
      } catch (e) {
        // Silent cleanup failure
      }
    }
  }

  /**
   * 0ms 同步读取持仓 K 线库（优先读实时内存热层，兜底读 IDB 镜像）
   */
  public getKlinesSync(symbol: string, tf: string, minLength: number = 20): UnifiedKline[] | null {
    if (!symbol || !tf) return null;
    const bSym = formatToBinanceSymbol(symbol) || symbol;
    const mem = klineMultiTfStore.getKlinesSync(bSym, tf, minLength);
    if (mem && mem.length >= minLength) {
      return mem;
    }

    const key = this.makeKey(symbol, tf);
    const entry = this.memoryMap.get(key);
    if (entry && entry.klines.length >= minLength) {
      klineMultiTfStore.setKlines(bSym, tf, entry.klines);
      return entry.klines;
    }
    return null;
  }

  public isSymbolTfProtected(symbol: string, tf: string): boolean {
    const norm = normalizeSymbol(symbol).toUpperCase();
    const meta = this.activeSymbolTfs.get(norm);
    return meta ? meta.logicalTfs.has(tf.toLowerCase().trim()) : false;
  }
}

export const positionKlineStore = new PositionKlineStore();
