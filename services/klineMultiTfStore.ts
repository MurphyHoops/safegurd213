// 🔒 智能交易系统 - 高性能定长环形内存库与幂等 EMA 隔离引擎
import { UnifiedKline } from '../types';
import { normalizeSymbol } from './symbolUtils';

export interface EmaState {
  closedEma: number;           // 已收盘基准 EMA (静态只读)
  currentEma: number;          // 盘中实时推演 EMA (基于 closedEma 计算)
  lastClosedOpenTime?: number; // 幂等去重锁：防止同开盘时间收盘帧重复累加
}

/**
 * 高性能定长环形缓冲区 (RingBuffer)
 * 物理杜绝内存重新分配，实现 O(1) 零拷贝逆向检索与动态按需快照
 */
export class KlineRingBuffer {
  private buffer: Array<UnifiedKline>;
  private capacity: number;
  private head: number = 0;
  private count: number = 0;
  private snapshotCache: UnifiedKline[] | null = null; // 快照缓存

  constructor(capacity = 300) {
    this.capacity = capacity;
    this.buffer = new Array(capacity);
  }

  /**
   * 写入或更新 K 线 (0 动态内存分配)
   */
  public push(kline: UnifiedKline, isClosed: boolean): void {
    this.snapshotCache = null; // 发生数据变更时清空快照缓存

    if (this.count > 0) {
      const lastIdx = ((this.head - 1) % this.capacity + this.capacity) % this.capacity;
      if (this.buffer[lastIdx] && this.buffer[lastIdx].time === kline.time) {
        this.buffer[lastIdx] = kline; // 原地覆盖未完结 K 线
        return;
      }
      // 防止收盘帧晚于下一根初始化或重放导致时间乱序：检查倒数第 2 根
      if (this.count > 1) {
        const prevIdx = ((this.head - 2) % this.capacity + this.capacity) % this.capacity;
        if (this.buffer[prevIdx] && this.buffer[prevIdx].time === kline.time) {
          this.buffer[prevIdx] = kline;
          return;
        }
        if (this.buffer[lastIdx] && kline.time < this.buffer[lastIdx].time) {
          // 忽略乱序更早的历史帧，避免破坏单调递增序列
          return;
        }
      } else if (this.buffer[lastIdx] && kline.time < this.buffer[lastIdx].time) {
        return;
      }
    }

    // 产生新 K 线，覆盖最老节点
    this.buffer[this.head] = kline;
    this.head = (this.head + 1) % this.capacity;
    if (this.count < this.capacity) {
      this.count++;
    }
  }

  /**
   * O(1) 零内存分配逆向索引取值 (安全双重取模，彻底防止负数越界)
   * @param offset 0 表示最新 K 线，1 表示前 1 根，以此类推
   */
  public getFromEnd(offset: number): UnifiedKline | null {
    if (offset < 0 || offset >= this.count) return null;
    const physicalIdx = ((this.head - 1 - offset) % this.capacity + this.capacity) % this.capacity;
    return this.buffer[physicalIdx] || null;
  }

  /**
   * 按需按时间顺序获取快照 (仅在 K 线确认收盘或进入二级临界池时才重建)
   */
  public getSnapshot(): UnifiedKline[] {
    if (this.snapshotCache) {
      return this.snapshotCache;
    }

    const result = new Array(this.count);
    if (this.count < this.capacity) {
      for (let i = 0; i < this.count; i++) {
        result[i] = this.buffer[i];
      }
    } else {
      for (let i = 0; i < this.capacity; i++) {
        result[i] = this.buffer[(this.head + i) % this.capacity];
      }
    }
    this.snapshotCache = result;
    return result;
  }

  public get size(): number {
    return this.count;
  }
}

// 全局内存映射管理器
const symbolTfBufferMap = new Map<string, KlineRingBuffer>();
const symbolTfEmaMap = new Map<string, Record<string, EmaState>>(); // key: "SYMBOL:TF", val: { ema10: EmaState... }
const protectedPositionKeys = new Set<string>(); // 受保护的活跃持仓键 ("SYMBOL:TF")

const TF_MS_MAP: Record<string, number> = {
  '1m': 60_000,
  '3m': 180_000,
  '5m': 300_000,
  '10m': 600_000,
  '15m': 900_000,
  '30m': 1_800_000,
  '1h': 3_600_000,
  '2h': 7_200_000,
  '4h': 14_400_000,
  '6h': 21_600_000,
  '8h': 28_800_000,
  '12h': 43_200_000,
  '1d': 86_400_000,
  '3d': 259_200_000,
  '1w': 604_800_000,
};

export function timeframeToMs(tf: string): number {
  return TF_MS_MAP[(tf || '').toLowerCase().trim()] || 0;
}

function makeKey(symbol: string, tf: string): string {
  if (!symbol || !tf) return '';
  const cleanRaw = symbol.toUpperCase().replace(/[\/_]/g, '').replace(/_(LONG|SHORT|多|空)$/i, '').trim();
  const norm = normalizeSymbol(cleanRaw).toUpperCase();
  return `${norm}:${tf.toLowerCase()}`;
}

export const klineMultiTfStore = {
  /**
   * 同步受保护的活跃持仓 Key 集合 (禁止退池/内存回收误删)
   */
  setProtectedPositionKeys(pairs: Array<{ symbol: string; tf: string }>): void {
    protectedPositionKeys.clear();
    for (const p of pairs) {
      const k = makeKey(p.symbol, p.tf);
      if (k) protectedPositionKeys.add(k);
    }
  },

  isProtectedKey(symbol: string, tf: string): boolean {
    const k = makeKey(symbol, tf);
    return k ? protectedPositionKeys.has(k) : false;
  },

  /**
   * 获取或初始化币种周期的 RingBuffer
   */
  getBuffer(symbol: string, tf: string): KlineRingBuffer {
    const key = makeKey(symbol, tf);
    let buf = symbolTfBufferMap.get(key);
    if (!buf) {
      buf = new KlineRingBuffer(300);
      symbolTfBufferMap.set(key, buf);
    }
    return buf;
  },

  /**
   * 查询已缓存 K 线根数（不触发空缓冲区创建）
   */
  getBufferSize(symbol: string, tf: string): number {
    const key = makeKey(symbol, tf);
    const buf = symbolTfBufferMap.get(key);
    return buf ? buf.size : 0;
  },

  /**
   * 获取当前最新一根 K 线时间戳
   */
  getLatestKline(symbol: string, tf: string): UnifiedKline | null {
    const key = makeKey(symbol, tf);
    const buf = symbolTfBufferMap.get(key);
    return buf ? buf.getFromEnd(0) : null;
  },

  /**
   * 兼容方法：写入/保存多周期 K 线数组
   */
  saveKlines(symbol: string, tf: string, rawKlines: any[]): void {
    if (!symbol || !tf || !Array.isArray(rawKlines) || rawKlines.length === 0) return;
    const klines: UnifiedKline[] = rawKlines.map((k: any) => {
      if (Array.isArray(k)) {
        return {
          time: Number(k[0]),
          open: parseFloat(k[1]) || 0,
          high: parseFloat(k[2]) || 0,
          low: parseFloat(k[3]) || 0,
          close: parseFloat(k[4]) || 0,
          volume: parseFloat(k[5]) || 0,
        };
      }
      return {
        time: Number(k.time || k.t || 0),
        open: parseFloat(k.open || k.o) || 0,
        high: parseFloat(k.high || k.h) || 0,
        low: parseFloat(k.low || k.l) || 0,
        close: parseFloat(k.close || k.c) || 0,
        volume: parseFloat(k.volume || k.v) || 0,
      };
    }).filter(k => k.time > 0);

    if (klines.length === 0) return;
    this.setKlines(symbol, tf, klines);
  },

  /**
   * 兼容方法：0 毫秒极速同步查询快照 K 线数组
   */
  getKlinesSync(symbol: string, tf: string, minLength: number = 20): UnifiedKline[] | null {
    if (!symbol || !tf) return null;
    const key = makeKey(symbol, tf);
    const buf = symbolTfBufferMap.get(key);
    if (buf && buf.size >= minLength) {
      return buf.getSnapshot();
    }
    return null;
  },

  /**
   * 写入批量 K 线 (初始化/预热阶段，按时间升序去重写入)
   */
  setKlines(symbol: string, tf: string, klines: UnifiedKline[]): void {
    if (!symbol || !tf || !Array.isArray(klines) || klines.length === 0) return;
    const key = makeKey(symbol, tf);
    const freshBuf = new KlineRingBuffer(300);
    const sorted = [...klines].filter(k => k && k.time > 0).sort((a, b) => a.time - b.time);
    for (let i = 0; i < sorted.length; i++) {
      freshBuf.push(sorted[i], true);
    }
    symbolTfBufferMap.set(key, freshBuf);
    this.recalculateClosedEma(symbol, tf);
  },

  /**
   * 将 Ticker 10Hz 实时广播价格同步打入当前未完结 K 线 (不提前创建下一根，严保时序与 EMA 幂等)
   */
  applyTickerPrice(symbol: string, tf: string, price: number, nowMs: number = Date.now()): UnifiedKline | null {
    if (!symbol || !tf || !Number.isFinite(price) || price <= 0) return null;
    const key = makeKey(symbol, tf);
    const buf = symbolTfBufferMap.get(key);
    if (!buf || buf.size === 0) return null;

    const last = buf.getFromEnd(0);
    if (!last) return null;

    const tfMs = timeframeToMs(tf);
    if (tfMs <= 0) return null;
    const currentBucket = Math.floor(nowMs / tfMs) * tfMs;
    if (last.time !== currentBucket) return null;

    if (last.close === price && price <= last.high && price >= last.low) {
      return null;
    }

    const updated: UnifiedKline = {
      time: last.time,
      open: last.open,
      high: Math.max(last.high, price),
      low: Math.min(last.low, price),
      close: price,
      volume: last.volume
    };
    this.updateRealtimeKline(symbol, tf, updated, false);
    return updated;
  },

  /**
   * 盘中递推计算双状态 EMA (具备收盘幂等去重防污染锁)
   */
  updateRealtimeKline(symbol: string, tf: string, kline: UnifiedKline, isClosed: boolean = false): void {
    const buf = this.getBuffer(symbol, tf);
    buf.push(kline, isClosed);

    const key = makeKey(symbol, tf);
    let emaRecord = symbolTfEmaMap.get(key);
    if (!emaRecord) {
      this.recalculateClosedEma(symbol, tf);
      emaRecord = symbolTfEmaMap.get(key);
    }

    if (!emaRecord) return;

    const periods = [10, 20, 30, 40, 80];
    const price = kline.close;

    periods.forEach(p => {
      const state = emaRecord![`ema${p}`];
      if (state) {
        const alpha = 2 / (p + 1);
        if (isClosed) {
          // 幂等去重防污染：检查该 time 是否已固化过 closedEma
          if (state.lastClosedOpenTime !== kline.time) {
            state.closedEma = alpha * price + (1 - alpha) * state.closedEma;
            state.lastClosedOpenTime = kline.time; // 加锁记录
          }
          state.currentEma = state.closedEma;
        } else {
          // 盘中未收盘：仅更新 currentEma，严格基于 closedEma 基准递推
          state.currentEma = alpha * price + (1 - alpha) * state.closedEma;
        }
      }
    });
  },

  /**
   * 静态重新计算基准 closedEma
   */
  recalculateClosedEma(symbol: string, tf: string): void {
    const buf = this.getBuffer(symbol, tf);
    const snapshot = buf.getSnapshot();
    if (snapshot.length === 0) return;

    const key = makeKey(symbol, tf);
    const periods = [10, 20, 30, 40, 80];
    const newRecord: Record<string, EmaState> = {};

    periods.forEach(p => {
      if (snapshot.length < p) return;
      let ema = snapshot[0].close;
      const alpha = 2 / (p + 1);
      for (let i = 1; i < snapshot.length; i++) {
        ema = alpha * snapshot[i].close + (1 - alpha) * ema;
      }
      const lastKline = snapshot[snapshot.length - 1];
      newRecord[`ema${p}`] = {
        closedEma: ema,
        currentEma: ema,
        lastClosedOpenTime: lastKline ? lastKline.time : undefined
      };
    });

    symbolTfEmaMap.set(key, newRecord);
  },

  /**
   * 获取 EMA 双状态
   */
  getEmaState(symbol: string, tf: string, period: number): EmaState | null {
    const key = makeKey(symbol, tf);
    const record = symbolTfEmaMap.get(key);
    return record ? record[`ema${period}`] || null : null;
  },

  /**
   * 退池清除指定币种所有缓存（自动跳过活跃持仓保护键）
   */
  evictSymbols(symbolsToEvict: string[]): void {
    if (!symbolsToEvict || symbolsToEvict.length === 0) return;
    const normSet = new Set(symbolsToEvict.map(s => normalizeSymbol(s).toUpperCase().replace(/[\/_]/g, '').trim()));
    for (const key of Array.from(symbolTfBufferMap.keys())) {
      if (protectedPositionKeys.has(key)) continue;
      const symPart = key.split(':')[0];
      if (normSet.has(symPart)) {
        symbolTfBufferMap.delete(key);
        symbolTfEmaMap.delete(key);
      }
    }
  },

  purgeStaleEntries(): void {
    if (symbolTfBufferMap.size > 250) {
      let countToRemove = symbolTfBufferMap.size - 150;
      for (const key of symbolTfBufferMap.keys()) {
        if (protectedPositionKeys.has(key)) continue; // 绝对不驱逐活跃持仓 K 线
        symbolTfBufferMap.delete(key);
        symbolTfEmaMap.delete(key);
        if (--countToRemove <= 0) break;
      }
    }
  },

  purgeByMemoryPressure(level: 'MODERATE' | 'HIGH'): number {
    const cap = level === 'HIGH' ? 80 : 150;
    if (symbolTfBufferMap.size <= cap) return 0;
    let removed = 0;
    let countToRemove = symbolTfBufferMap.size - cap;
    for (const key of symbolTfBufferMap.keys()) {
      if (protectedPositionKeys.has(key)) continue;
      symbolTfBufferMap.delete(key);
      symbolTfEmaMap.delete(key);
      removed++;
      if (--countToRemove <= 0) break;
    }
    return removed;
  }
};
