// 🔒 币安 WebSocket 长连接分片连接池、24H守护与动态 UNSUBSCRIBE 瘦身引擎
import { klineMultiTfStore } from './klineMultiTfStore';
import { l234DataStore } from './l234DataStore';
import { recordFlightActionThrottled } from './flightRecorder';

export interface WsKlineUpdate {
  symbol: string;
  tf: string;
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  isFinal: boolean;
  isPartialSecondHalf?: boolean; // 10m 窗口后半段中途启动标记（尚无前半根 5m 快照）
}

type KlineCallback = (update: WsKlineUpdate) => void;

const BATCH_SIZE = 80;          // 批量打包订阅大小 (50~100)
const STREAMS_PER_SOCKET = 180; // 单 Socket 最大承载 stream 数（币安合约官方单连接上限 200，留安全余量）

interface ShardSocket {
  id: number;
  ws: WebSocket | null;
  streams: Set<string>;
  connected: boolean;
  connecting: boolean;          // 握手状态防重复创建锁
  hasConnectedOnce?: boolean;   // 是否曾成功连通过（用于识别断线重连缺口）
  pingTimer?: any;
  reconnectTimer?: any;
  handshakeTimer?: any;
  onopenPaceTimer?: any;
  lastMessageAt?: number;
  reconnectAttempts: number;
  createdTime: number;
}

class WebSocketShardManager {
  private sockets: Map<number, ShardSocket> = new Map();
  private nextSocketId = 1;
  private pendingSubscribes: string[] = [];
  private rateLimitTimer: any = null;
  private listeners: Set<KlineCallback> = new Set();
  private reconnectListeners: Set<(streams: string[]) => void> = new Set();
  private protectedPositionStreams: Set<string> = new Set();
  private scannerTargetStreams: Set<string> = new Set();
  private extraTargetStreamsBySource: Map<string, Set<string>> = new Map();

  private unsubDebounceTimers: Map<string, any> = new Map();

  // 🛡️ [WebSocket 背压控制与帧级批处理缓冲队列]
  private pendingClosedUpdates: WsKlineUpdate[] = [];
  private pendingLiveUpdates: Map<string, WsKlineUpdate> = new Map();
  private flushTimer: any = null;
  private flushRafId: number | null = null;
  private sliceTimer: any = null;
  private isFlushing: boolean = false;
  private readonly MAX_UPDATES_PER_SLICE = 60;

  private powerResumeListener: (() => void) | null = null;
  private onlineListener: (() => void) | null = null;

  // 🔒 [10m 双 5m 精确合成快照池]: key = `${symbol}-${tenMinTime}`，存储当前 10m 窗口前半根 5m (time % 600000 === 0) 的完整 OHLCV 快照
  private firstHalf5mSnapshots: Map<string, {
    symbol: string;
    tenMinTime: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
  }> = new Map();
  private lastSnapshotCleanupBucket: number = 0;

  constructor() {
    this.startRateLimitDispatcher();
    if (typeof window !== 'undefined') {
      const handleWakeOrOnline = () => {
        for (const shard of this.sockets.values()) {
          if (shard.streams.size === 0) continue;
          const stale = !shard.lastMessageAt || Date.now() - shard.lastMessageAt > 25_000;
          if (!shard.connected || stale) {
            shard.reconnectAttempts = 0;
            this.connectShard(shard);
          }
        }
      };
      this.powerResumeListener = handleWakeOrOnline;
      this.onlineListener = handleWakeOrOnline;
      window.addEventListener('savior-power-resume', handleWakeOrOnline);
      window.addEventListener('online', handleWakeOrOnline);
    }
  }

  public addListener(cb: KlineCallback): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  public onReconnect(cb: (streams: string[]) => void): () => void {
    this.reconnectListeners.add(cb);
    return () => this.reconnectListeners.delete(cb);
  }

  public formatStreamName(symbol: string, tf: string): string | null {
    if (!symbol) return null;
    let cleanSym = symbol.toUpperCase().replace(/_PREP$/, '').trim();
    if (!cleanSym.endsWith('USDT')) {
      cleanSym += 'USDT';
    }
    const tfLower = tf.toLowerCase();
    const canonicalTf =
      tfLower === '60m' ? '1h' :
      tfLower === '120m' ? '2h' :
      tfLower === '240m' ? '4h' :
      tfLower === '360m' ? '6h' :
      tfLower === '480m' ? '8h' :
      tfLower === '720m' ? '12h' :
      tfLower === '1440m' ? '1d' :
      tfLower;
    if (canonicalTf === '10m') {
      return `${cleanSym.toLowerCase()}@kline_5m`;
    }
    const validTfs = ['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '8h', '12h', '1d', '3d', '1w'];
    if (!validTfs.includes(canonicalTf)) {
      return null;
    }
    return `${cleanSym.toLowerCase()}@kline_${canonicalTf}`;
  }

  private isExtraStream(stream: string): boolean {
    for (const set of this.extraTargetStreamsBySource.values()) {
      if (set.has(stream)) return true;
    }
    return false;
  }

  public isProtectedStream(symbol: string, tf: string): boolean {
    const stream = this.formatStreamName(symbol, tf);
    return stream ? this.protectedPositionStreams.has(stream) : false;
  }

  public registerProtectedPosition(symbol: string, tfOrTfs: string | string[] = '15m') {
    const tfList = Array.isArray(tfOrTfs) ? tfOrTfs : [tfOrTfs, '1m'];
    const toSub: string[] = [];
    for (const tf of tfList) {
      const s = this.formatStreamName(symbol, tf);
      if (s && !this.protectedPositionStreams.has(s)) {
        this.protectedPositionStreams.add(s);
        toSub.push(s);
      }
    }
    if (toSub.length > 0) {
      this.subscribe(toSub);
    }
  }

  public unregisterProtectedPosition(symbol: string, tfOrTfs: string | string[] = '15m') {
    const tfList = Array.isArray(tfOrTfs) ? tfOrTfs : [tfOrTfs, '1m'];
    const toUnsub: string[] = [];
    for (const tf of tfList) {
      const s = this.formatStreamName(symbol, tf);
      if (s && this.protectedPositionStreams.has(s)) {
        this.protectedPositionStreams.delete(s);
        if (!this.scannerTargetStreams.has(s) && !this.isExtraStream(s)) {
          toUnsub.push(s);
        }
      }
    }
    if (toUnsub.length > 0) {
      this.unsubscribe(toUnsub);
    }
  }

  /**
   * 原子全量同步活跃持仓受保护周期流（增补新流，仅退订不再被持仓且不在扫描目标中的旧流）
   */
  public syncProtectedPositions(pairs: Array<{ symbol: string; tf: string }>): void {
    const nextProtected = new Set<string>();
    for (const p of pairs) {
      const stream = this.formatStreamName(p.symbol, p.tf);
      if (stream) nextProtected.add(stream);
    }

    const toAdd: string[] = [];
    for (const s of nextProtected) {
      if (!this.protectedPositionStreams.has(s) || !this.isSubscribed(s)) {
        toAdd.push(s);
      }
    }

    const toRemove: string[] = [];
    for (const oldStream of this.protectedPositionStreams) {
      if (!nextProtected.has(oldStream)) {
        toRemove.push(oldStream);
      }
    }

    this.protectedPositionStreams = nextProtected;

    if (toAdd.length > 0) {
      this.subscribe(toAdd);
    }
    const safeToUnsub = toRemove.filter(s => !this.scannerTargetStreams.has(s) && !this.isExtraStream(s));
    if (safeToUnsub.length > 0) {
      this.unsubscribe(safeToUnsub);
    }
  }

  /**
   * 动态订阅 API (支持单条或数组，强制规范全小写)
   */
  public subscribe(symbolOrStreams: string | string[], tf?: string): void {
    let streamsToSub: string[] = [];
    if (Array.isArray(symbolOrStreams)) {
      streamsToSub = symbolOrStreams.map(s => s.toLowerCase());
    } else if (typeof symbolOrStreams === 'string') {
      if (tf) {
        const stream = this.formatStreamName(symbolOrStreams, tf);
        if (stream) streamsToSub.push(stream);
      } else {
        streamsToSub.push(symbolOrStreams.toLowerCase());
      }
    }

    // 取消退池防抖定时器，恢复流常驻
    for (const s of streamsToSub) {
      const timer = this.unsubDebounceTimers.get(s);
      if (timer) {
        clearTimeout(timer);
        this.unsubDebounceTimers.delete(s);
      }
    }

    const newStreams = streamsToSub.filter(s => !this.isSubscribed(s));
    if (newStreams.length > 0) {
      this.pendingSubscribes.push(...newStreams);
    }
  }

  /**
   * 动态瘦身退池 API (带 3000ms 防抖缓冲守护，杜绝临界阈值跳动导致的网络震荡)
   */
  public unsubscribe(symbolOrStreams: string | string[], tf?: string, immediate: boolean = false): void {
    let streams: string[] = [];
    if (Array.isArray(symbolOrStreams)) {
      streams = symbolOrStreams.map(s => s.toLowerCase());
    } else if (typeof symbolOrStreams === 'string') {
      if (tf) {
        const stream = this.formatStreamName(symbolOrStreams, tf);
        if (stream) streams.push(stream);
      } else {
        streams.push(symbolOrStreams.toLowerCase());
      }
    }

    if (streams.length === 0) return;

    if (immediate) {
      this.executeUnsubscribe(streams);
    } else {
      for (const s of streams) {
        if (this.unsubDebounceTimers.has(s)) continue;
        const timer = setTimeout(() => {
          this.unsubDebounceTimers.delete(s);
          this.executeUnsubscribe([s]);
        }, 3000);
        this.unsubDebounceTimers.set(s, timer);
      }
    }
  }

  private executeUnsubscribe(streams: string[]): void {
    // 先从待订阅队列中剔除
    this.pendingSubscribes = this.pendingSubscribes.filter(s => !streams.includes(s));

    // 按 Shard 分组要取消的流 (持仓流强制保留不退订)
    const shardStreamMap = new Map<number, string[]>();
    for (const stream of streams) {
      if (this.protectedPositionStreams.has(stream)) continue;

      for (const shard of this.sockets.values()) {
        if (shard.streams.has(stream)) {
          shard.streams.delete(stream);
          const list = shardStreamMap.get(shard.id) || [];
          list.push(stream);
          shardStreamMap.set(shard.id, list);
          break;
        }
      }
    }

    // 批量发送 UNSUBSCRIBE 指令
    shardStreamMap.forEach((unsubList, shardId) => {
      const shard = this.sockets.get(shardId);
      if (shard && shard.ws && shard.ws.readyState === WebSocket.OPEN) {
        for (let i = 0; i < unsubList.length; i += BATCH_SIZE) {
          const chunk = unsubList.slice(i, i + BATCH_SIZE);
          try {
            shard.ws.send(JSON.stringify({
              method: 'UNSUBSCRIBE',
              params: chunk,
              id: Date.now() + i
            }));
          } catch (_) {}
        }
      }
      // 清理已完全退空的冗余 Socket 分片，避免句柄长期驻留
      if (shard && shard.streams.size === 0 && this.sockets.size > 1) {
        this.clearShardTimers(shard);
        if (shard.ws) {
          try {
            shard.ws.onopen = null;
            shard.ws.onmessage = null;
            shard.ws.onerror = null;
            shard.ws.onclose = null;
            shard.ws.close();
          } catch (_) {}
          shard.ws = null;
        }
        this.sockets.delete(shardId);
      }
    });
  }

  /**
   * 同步订阅列表 (兼容 List 2 / 扫描调度引擎)
   */
  public syncSubscriptions(requiredPairs: { symbol: string; tf: string }[], activePositionPairs?: { symbol: string; tf?: string }[]) {
    const targetStreams = new Set<string>();
    const scannerOnly = new Set<string>();
    for (const item of requiredPairs) {
      const stream = this.formatStreamName(item.symbol, item.tf);
      if (stream) {
        targetStreams.add(stream);
        scannerOnly.add(stream);
      }
    }
    this.scannerTargetStreams = scannerOnly;

    if (activePositionPairs && activePositionPairs.length > 0) {
      this.protectedPositionStreams.clear();
      for (const pos of activePositionPairs) {
        const pTf = pos.tf || '15m';
        const s1 = this.formatStreamName(pos.symbol, pTf);
        const s2 = this.formatStreamName(pos.symbol, '1m');
        if (s1) { targetStreams.add(s1); this.protectedPositionStreams.add(s1); }
        if (s2) { targetStreams.add(s2); this.protectedPositionStreams.add(s2); }
      }
    } else {
      for (const pSub of this.protectedPositionStreams) {
        targetStreams.add(pSub);
      }
    }

    for (const extraSet of this.extraTargetStreamsBySource.values()) {
      for (const eSub of extraSet) {
        targetStreams.add(eSub);
      }
    }

    const currentSubbed = this.getAllSubscribedStreams();
    const toUnsub: string[] = [];
    for (const sub of currentSubbed) {
      if (!targetStreams.has(sub) && !this.protectedPositionStreams.has(sub)) {
        toUnsub.push(sub);
      }
    }

    if (toUnsub.length > 0) {
      this.unsubscribe(toUnsub);
    }

    const toSub: string[] = [];
    for (const tgt of targetStreams) {
      if (!this.isSubscribed(tgt)) {
        toSub.push(tgt);
      }
    }

    if (toSub.length > 0) {
      this.subscribe(toSub);
    }
  }

  /**
   * 独立模块增量订阅同步（如黄金涨跌幅瞬时开仓）：按 sourceKey 隔离维护，互不覆盖 List 2 主订阅
   */
  public syncExtraSubscriptions(sourceKey: string, requiredPairs: { symbol: string; tf: string }[]): void {
    const prevSet = this.extraTargetStreamsBySource.get(sourceKey) || new Set<string>();
    const nextSet = new Set<string>();
    for (const item of requiredPairs) {
      const stream = this.formatStreamName(item.symbol, item.tf);
      if (stream) {
        nextSet.add(stream);
      }
    }

    if (nextSet.size === 0) {
      this.extraTargetStreamsBySource.delete(sourceKey);
    } else {
      this.extraTargetStreamsBySource.set(sourceKey, nextSet);
    }

    const toSub: string[] = [];
    for (const s of nextSet) {
      if (!this.isSubscribed(s)) {
        toSub.push(s);
      }
    }
    if (toSub.length > 0) {
      this.subscribe(toSub);
    }

    const toUnsub: string[] = [];
    for (const oldS of prevSet) {
      if (
        !nextSet.has(oldS) &&
        !this.scannerTargetStreams.has(oldS) &&
        !this.protectedPositionStreams.has(oldS) &&
        !this.isExtraStream(oldS)
      ) {
        toUnsub.push(oldS);
      }
    }
    if (toUnsub.length > 0) {
      this.unsubscribe(toUnsub);
    }
  }

  private getAllSubscribedStreams(): Set<string> {
    const set = new Set<string>();
    for (const shard of this.sockets.values()) {
      for (const s of shard.streams) {
        set.add(s);
      }
    }
    return set;
  }

  /**
   * 限频发包调度器：400ms 批量打包发送，5 秒内全量推演完成
   */
  private startRateLimitDispatcher(): void {
    if (this.rateLimitTimer) return;
    this.rateLimitTimer = setInterval(() => {
      if (this.pendingSubscribes.length === 0) return;

      const batch = this.pendingSubscribes.splice(0, BATCH_SIZE);
      this.dispatchBatchSubscribe(batch);
    }, 400);
  }

  private isSubscribed(stream: string): boolean {
    for (const shard of this.sockets.values()) {
      if (shard.streams.has(stream)) return true;
    }
    return false;
  }

  /**
   * 将批量流派发至可用 Socket 分片
   */
  private dispatchBatchSubscribe(streams: string[]): void {
    let targetShard = this.getAvailableShard();
    if (!targetShard) {
      targetShard = this.createNewShard();
    }

    streams.forEach(s => targetShard!.streams.add(s));

    if (targetShard.ws && targetShard.connected && targetShard.ws.readyState === WebSocket.OPEN) {
      const payload = {
        method: 'SUBSCRIBE',
        params: streams,
        id: Date.now()
      };
      try {
        targetShard.ws.send(JSON.stringify(payload));
      } catch (_) {
        targetShard.connected = false;
        this.scheduleShardReconnect(targetShard);
      }
    }
  }

  private getAvailableShard(): ShardSocket | null {
    for (const shard of this.sockets.values()) {
      if ((shard.connected || shard.connecting) && shard.streams.size + BATCH_SIZE <= STREAMS_PER_SOCKET) {
        return shard;
      }
    }
    return null;
  }

  /**
   * 清理特定 Shard 的所有定时器，彻底防止内存泄漏
   */
  private clearShardTimers(shard: ShardSocket): void {
    if (shard.pingTimer) {
      clearInterval(shard.pingTimer);
      shard.pingTimer = undefined;
    }
    if (shard.reconnectTimer) {
      clearTimeout(shard.reconnectTimer);
      shard.reconnectTimer = undefined;
    }
    if (shard.handshakeTimer) {
      clearTimeout(shard.handshakeTimer);
      shard.handshakeTimer = undefined;
    }
    if (shard.onopenPaceTimer) {
      clearTimeout(shard.onopenPaceTimer);
      shard.onopenPaceTimer = undefined;
    }
  }

  /**
   * 创建新的 Socket 分片并挂载守护机制
   */
  private createNewShard(): ShardSocket {
    const id = this.nextSocketId++;
    const shard: ShardSocket = {
      id,
      ws: null,
      streams: new Set(),
      connected: false,
      connecting: false,
      reconnectAttempts: 0,
      createdTime: Date.now()
    };

    this.sockets.set(id, shard);
    this.connectShard(shard);
    return shard;
  }

  private scheduleShardReconnect(shard: ShardSocket): void {
    this.clearShardTimers(shard);
    const expDelay = Math.min(1000 * Math.pow(2, Math.min(shard.reconnectAttempts, 5)), 30000);
    const jitter = Math.floor(Math.random() * 1000);
    shard.reconnectAttempts = Math.min(shard.reconnectAttempts + 1, 10);
    shard.reconnectTimer = setTimeout(() => {
      shard.reconnectTimer = undefined;
      this.connectShard(shard);
    }, expDelay + jitter);
  }

  private connectShard(shard: ShardSocket): void {
    this.clearShardTimers(shard);

    // 关键防御：若存在旧 Socket，先解除所有事件监听，再执行关闭，防止触发 onclose 引起二次重连竞态
    if (shard.ws) {
      try {
        shard.ws.onopen = null;
        shard.ws.onmessage = null;
        shard.ws.onerror = null;
        shard.ws.onclose = null;
        shard.ws.close();
      } catch (e) {
        // 忽略关闭异常
      }
      shard.ws = null;
    }

    shard.connecting = true;
    shard.connected = false;

    try {
      const ws = new WebSocket('wss://fstream.binance.com/ws');
      shard.ws = ws;
      shard.lastMessageAt = Date.now();

      // 握手超时看门狗：防止网络挂起导致长期停留在 CONNECTING
      shard.handshakeTimer = setTimeout(() => {
        shard.handshakeTimer = undefined;
        if (shard.ws !== ws) return;
        if (ws.readyState === WebSocket.CONNECTING) {
          shard.connecting = false;
          shard.connected = false;
          try { ws.close(); } catch (_) {}
          this.scheduleShardReconnect(shard);
        }
      }, 15000);

      ws.onopen = () => {
        if (shard.handshakeTimer) {
          clearTimeout(shard.handshakeTimer);
          shard.handshakeTimer = undefined;
        }
        if (shard.ws !== ws) return;
        shard.connecting = false;
        shard.connected = true;
        shard.reconnectAttempts = 0;
        shard.lastMessageAt = Date.now();
        const isReconnect = !!shard.hasConnectedOnce;
        shard.hasConnectedOnce = true;

        if (shard.streams.size > 0 && ws.readyState === WebSocket.OPEN) {
          const streamArray = Array.from(shard.streams);
          const batches: string[][] = [];
          for (let i = 0; i < streamArray.length; i += BATCH_SIZE) {
            batches.push(streamArray.slice(i, i + BATCH_SIZE));
          }
          let batchIdx = 0;
          const sendNextBatch = () => {
            if (shard.ws !== ws || !shard.connected || ws.readyState !== WebSocket.OPEN) {
              shard.onopenPaceTimer = undefined;
              return;
            }
            if (batchIdx >= batches.length) {
              shard.onopenPaceTimer = undefined;
              return;
            }
            const batch = batches[batchIdx++];
            try {
              ws.send(JSON.stringify({
                method: 'SUBSCRIBE',
                params: batch,
                id: Date.now() + batchIdx
              }));
            } catch (_) {
              shard.onopenPaceTimer = undefined;
              shard.connected = false;
              this.scheduleShardReconnect(shard);
              return;
            }
            if (batchIdx < batches.length) {
              shard.onopenPaceTimer = setTimeout(sendNextBatch, 250);
            } else {
              shard.onopenPaceTimer = undefined;
            }
          };
          sendNextBatch();

          if (isReconnect) {
            this.reconnectListeners.forEach(cb => {
              try { cb(streamArray); } catch (_) {}
            });
          }
        }
      };

      ws.onmessage = (event) => {
        if (shard.ws !== ws) return;
        shard.lastMessageAt = Date.now();
        try {
          const msg = JSON.parse(event.data);
          const data = msg.data || msg;
          if (data && data.e === 'kline' && data.k) {
            this.enqueueKlineEvent(data);
          }
        } catch (err) {
          // 忽略非 JSON 数据
        }
      };

      ws.onclose = () => {
        if (shard.ws !== ws) return;
        shard.connected = false;
        shard.connecting = false;
        this.scheduleShardReconnect(shard);
      };

      ws.onerror = () => {
        if (shard.ws !== ws) return;
        shard.connected = false;
        shard.connecting = false;
        try { ws.close(); } catch (_) {}
      };

      // 20 秒心跳 Ping-Pong 存活检测 + 65 秒静默僵尸连接强制重连
      shard.pingTimer = setInterval(() => {
        if (shard.ws !== ws) return;
        const lastMsg = shard.lastMessageAt || shard.createdTime;
        if (shard.streams.size > 0 && shard.connected && Date.now() - lastMsg > 65000) {
          console.warn(`[WS分片 ${shard.id}] 超过 65 秒无任何下行帧，判定半开僵尸连接并强制重连`);
          shard.connected = false;
          shard.connecting = false;
          this.connectShard(shard);
          return;
        }
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({ method: 'PING' }));
          } catch (_) {
            shard.connected = false;
            this.scheduleShardReconnect(shard);
          }
        }
      }, 20000);

      // 23.5 小时主动平滑重连 (防币安 24 小时强制断连)
      shard.reconnectTimer = setTimeout(() => {
        console.log(`[WS分片 ${shard.id}] 触发 23.5 小时主动平滑重连`);
        shard.reconnectAttempts = 0;
        this.connectShard(shard);
      }, 23.5 * 3600 * 1000);

    } catch (e) {
      shard.connecting = false;
      shard.connected = false;
      console.error(`[WS分片 ${shard.id}] 连接建立异常`, e);
      this.scheduleShardReconnect(shard);
    }
  }

  /**
   * 写入帧级批处理缓冲队列（不直接在 onmessage 同步阻塞主线程计算与重绘）
   */
  private enqueueKlineEvent(msg: any): void {
    const k = msg.k;
    const symbol = (msg.s || k.s || '').toUpperCase();
    const tf = k.i;
    if (!symbol || !tf) return;
    const isClosed = !!k.x;

    const update: WsKlineUpdate = {
      symbol,
      tf,
      time: Number(k.t),
      open: parseFloat(k.o),
      high: parseFloat(k.h),
      low: parseFloat(k.l),
      close: parseFloat(k.c),
      volume: parseFloat(k.v),
      isFinal: isClosed,
    };

    if (isClosed) {
      // 收盘帧入独立 FIFO 队列（同币种同周期同开盘时间戳去重），绝不被下一根 K 线开盘跳动覆盖
      const dupIdx = this.pendingClosedUpdates.findIndex(
        (u) => u.symbol === update.symbol && u.tf === update.tf && u.time === update.time
      );
      if (dupIdx >= 0) {
        this.pendingClosedUpdates[dupIdx] = update;
      } else {
        this.pendingClosedUpdates.push(update);
      }
      // 防止极端断线恢复积压导致队列无限增长
      if (this.pendingClosedUpdates.length > 500) {
        this.pendingClosedUpdates = this.pendingClosedUpdates.slice(-500);
      }
    } else {
      const key = `${symbol}_${tf}`;
      this.pendingLiveUpdates.set(key, update);
    }

    this.scheduleKlineFlush();
  }

  private scheduleKlineFlush(): void {
    if (this.flushTimer !== null || this.flushRafId !== null || this.isFlushing) return;
    const isHidden = typeof document !== 'undefined' && document.hidden;
    const batchMs = isHidden ? 400 : 250;

    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      if (!isHidden && typeof requestAnimationFrame === 'function') {
        this.flushRafId = requestAnimationFrame(() => {
          this.flushRafId = null;
          this.flushKlineBatch();
        });
      } else {
        this.flushKlineBatch();
      }
    }, batchMs);
  }

  private dispatchSingleKlineUpdate(update: WsKlineUpdate): void {
    const { symbol, tf, isFinal: isClosed } = update;
    const unifiedKline = {
      time: update.time,
      open: update.open,
      high: update.high,
      low: update.low,
      close: update.close,
      volume: update.volume
    };

    let tenMinSyntheticUpdate: WsKlineUpdate | null = null;

    if (tf === '5m') {
      const TEN_MIN_MS = 10 * 60 * 1000; // 600,000
      const tenMinTime = Math.floor(update.time / TEN_MIN_MS) * TEN_MIN_MS;
      const isFirstHalf = (update.time % TEN_MIN_MS) === 0;
      const snapKey = `${symbol}-${tenMinTime}`;

      // 跨入新 10m 窗口时清理过期旧键，防止内存泄漏
      if (tenMinTime > this.lastSnapshotCleanupBucket) {
        this.lastSnapshotCleanupBucket = tenMinTime;
        for (const [k, v] of this.firstHalf5mSnapshots.entries()) {
          if (v.tenMinTime < tenMinTime - TEN_MIN_MS) {
            this.firstHalf5mSnapshots.delete(k);
          }
        }
      }

      if (isFirstHalf) {
        // 前半根 5m (00~05分): 实时记录/更新前半根快照，此时 10m 尚未走完后半段，isFinal 恒为 false
        this.firstHalf5mSnapshots.set(snapKey, {
          symbol,
          tenMinTime,
          open: update.open,
          high: update.high,
          low: update.low,
          close: update.close,
          volume: update.volume,
        });
        tenMinSyntheticUpdate = {
          symbol,
          tf: '10m',
          time: tenMinTime,
          open: update.open,
          high: update.high,
          low: update.low,
          close: update.close,
          volume: update.volume,
          isFinal: false,
          isPartialSecondHalf: false,
        };
      } else {
        // 后半根 5m (05~10分): 查找同一 10m 窗口的前半根固定快照
        const firstHalf = this.firstHalf5mSnapshots.get(snapKey);
        if (firstHalf) {
          // 严格用「前半根固定快照 + 当前后半根最新值」重新合成，杜绝 volume += 重复累加
          tenMinSyntheticUpdate = {
            symbol,
            tf: '10m',
            time: tenMinTime,
            open: firstHalf.open,
            high: Math.max(firstHalf.high, update.high),
            low: Math.min(firstHalf.low, update.low),
            close: update.close,
            volume: firstHalf.volume + update.volume,
            isFinal: isClosed,
            isPartialSecondHalf: false,
          };
        } else {
          // 【中途启动兜底】：软件在 10m 窗口后半段才启动，尚无前半根 5m 快照
          // 优先读取本地已预热的 10m REST K 线作为基线保留 open/high/low，绝不强行用后半根 open 覆盖
          const existing10m = klineMultiTfStore.getLatestKline(symbol, '10m');
          if (existing10m && existing10m.time === tenMinTime) {
            tenMinSyntheticUpdate = {
              symbol,
              tf: '10m',
              time: tenMinTime,
              open: existing10m.open,
              high: Math.max(existing10m.high, update.high),
              low: Math.min(existing10m.low, update.low),
              close: update.close,
              volume: Math.max(existing10m.volume, update.volume),
              isFinal: isClosed,
              isPartialSecondHalf: true,
            };
          } else {
            tenMinSyntheticUpdate = {
              symbol,
              tf: '10m',
              time: tenMinTime,
              open: update.open,
              high: update.high,
              low: update.low,
              close: update.close,
              volume: update.volume,
              isFinal: isClosed,
              isPartialSecondHalf: true,
            };
          }
        }
      }
    }

    try {
      klineMultiTfStore.updateRealtimeKline(symbol, tf, unifiedKline, isClosed);
      l234DataStore.updateRealtimeKline(update);

      if (tenMinSyntheticUpdate) {
        klineMultiTfStore.updateRealtimeKline(symbol, '10m', {
          time: tenMinSyntheticUpdate.time,
          open: tenMinSyntheticUpdate.open,
          high: tenMinSyntheticUpdate.high,
          low: tenMinSyntheticUpdate.low,
          close: tenMinSyntheticUpdate.close,
          volume: tenMinSyntheticUpdate.volume,
        }, tenMinSyntheticUpdate.isFinal);
        l234DataStore.updateRealtimeKline(tenMinSyntheticUpdate);
      }
    } catch (_) {}

    this.listeners.forEach((cb) => {
      try {
        cb(update);
        if (tenMinSyntheticUpdate) {
          cb(tenMinSyntheticUpdate);
        }
      } catch (e) {}
    });
  }

  /**
   * 批量冲刷缓冲队列，并在超大积压时分片让出主线程时间片
   */
  private flushKlineBatch(): void {
    if (this.isFlushing) return;
    const closedBatch = this.pendingClosedUpdates.splice(0, this.pendingClosedUpdates.length);
    const liveBatch = Array.from(this.pendingLiveUpdates.values());
    this.pendingLiveUpdates.clear();

    const dispatchQueue: WsKlineUpdate[] = [...closedBatch, ...liveBatch];
    if (dispatchQueue.length === 0) return;

    recordFlightActionThrottled('KLINE_CALC_START', {
      source: 'binanceKlineWs',
      closedCount: closedBatch.length,
      liveCount: liveBatch.length,
      totalBatch: dispatchQueue.length,
    }, 30000);

    this.isFlushing = true;
    let cursor = 0;

    const processSlice = () => {
      try {
        const end = Math.min(cursor + this.MAX_UPDATES_PER_SLICE, dispatchQueue.length);
        for (; cursor < end; cursor++) {
          this.dispatchSingleKlineUpdate(dispatchQueue[cursor]);
        }
        if (cursor < dispatchQueue.length) {
          this.sliceTimer = setTimeout(() => {
            this.sliceTimer = null;
            processSlice();
          }, 16);
        } else {
          this.isFlushing = false;
          if (this.pendingClosedUpdates.length > 0 || this.pendingLiveUpdates.size > 0) {
            this.scheduleKlineFlush();
          }
        }
      } catch (_) {
        this.isFlushing = false;
      }
    };

    processSlice();
  }

  public destroy(): void {
    if (typeof window !== 'undefined') {
      if (this.powerResumeListener) {
        window.removeEventListener('savior-power-resume', this.powerResumeListener);
        this.powerResumeListener = null;
      }
      if (this.onlineListener) {
        window.removeEventListener('online', this.onlineListener);
        this.onlineListener = null;
      }
    }
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.sliceTimer !== null) {
      clearTimeout(this.sliceTimer);
      this.sliceTimer = null;
    }
    if (this.flushRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.flushRafId);
      this.flushRafId = null;
    }
    if (this.rateLimitTimer) {
      clearInterval(this.rateLimitTimer);
      this.rateLimitTimer = null;
    }
    this.unsubDebounceTimers.forEach((timer) => clearTimeout(timer));
    this.unsubDebounceTimers.clear();
    for (const shard of this.sockets.values()) {
      this.clearShardTimers(shard);
      if (shard.ws) {
        try {
          shard.ws.onopen = null;
          shard.ws.onmessage = null;
          shard.ws.onerror = null;
          shard.ws.onclose = null;
          shard.ws.close();
        } catch (_) {}
      }
    }
    this.sockets.clear();
    this.pendingClosedUpdates = [];
    this.pendingLiveUpdates.clear();
  }
}

export const binanceKlineWs = new WebSocketShardManager();
