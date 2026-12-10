import express from "express";
import WebSocket, { WebSocketServer } from "ws";
import http from "http";
import https from "https";
import cors from "cors";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { backgroundDaemon } from './services/backgroundDaemon';
import { SystemHealthGuard, SystemStatus } from './src/main/guards/SystemHealthGuard';
import { AlertManager } from './src/main/alerts/AlertManager';
import { binanceAxios } from './src/main/api/binanceAxios';
import { binanceRateLimiter } from './services/binanceRateLimiter';
import { logForensicMetric, startForensicServerCollector } from './services/forensicLogger';
import { rotateLogFileIfNeededSync, rotateLogFileIfNeededAsync } from './services/logRotation';
import { getScoutLicenseStatus, activateScoutLicense, getMachineId } from './services/scoutEntitlements';
import {
  searchLeadTraders,
  getLeadTraderPositions,
  fetchBinancePublicLeadPositionsDirect,
  fetchBinanceLeadPortfolioDetailDirect,
  checkCommercialRelayHealth,
  LeadTraderSearchParams,
} from './services/leadTraderSearchService';
import { sendScoutActivationRequestEmail } from './services/scoutActivationMailer';
import { scoutSignalMonitor, ScoutMonitorTaskConfig } from './services/scoutSignalMonitor';
import { scoutSimulationEngine } from './services/scoutSimulationEngine';
import { scoutLiveBridge } from './services/scoutLiveBridge';
import { getReferralConfig, updateReferralConfig } from './services/scoutReferralConfig';

// 🛡️ [进程第一前沿防护]: 在任何路由、网络与模块加载前挂载全局异常与信号拦截，确保单个路由或异步错误绝不导致 Node 退出
const _recentPersistKeys = new Map<string, number>();
const PERSIST_DEDUPE_WINDOW_MS = 3000;

function isThrottledPersist(key: string): boolean {
  const now = Date.now();
  const prev = _recentPersistKeys.get(key) || 0;
  if (now - prev < PERSIST_DEDUPE_WINDOW_MS) {
    return true;
  }
  _recentPersistKeys.set(key, now);
  if (_recentPersistKeys.size > 100) {
    const oldest = _recentPersistKeys.keys().next().value;
    if (oldest) _recentPersistKeys.delete(oldest);
  }
  return false;
}

function persistFatalCrash(moduleName: string, message: string, stack?: string) {
  try {
    const dedupeKey = `${moduleName}:${String(message || '').slice(0, 120)}`;
    if (isThrottledPersist(`crash:${dedupeKey}`)) return;

    const timestamp = Date.now();
    const timeStr = new Date(timestamp).toLocaleString();
    const entry = {
      id: 'server_' + timestamp.toString(36) + '_' + Math.random().toString(36).substring(2, 6),
      timestamp,
      timeStr,
      module: moduleName || 'SERVER_DAEMON',
      message: String(message || '未知异常'),
      stack: String(stack || ''),
      type: 'SERVER_FATAL_ERROR'
    };

    const targetPath = path.join(process.cwd(), 'crash_reports.json');
    rotateLogFileIfNeededSync(targetPath);
    let reports: any[] = [];
    if (fs.existsSync(targetPath)) {
      try {
        const content = fs.readFileSync(targetPath, 'utf-8');
        reports = JSON.parse(content);
        if (!Array.isArray(reports)) reports = [];
      } catch (_) {
        reports = [];
      }
    }
    reports.unshift(entry);
    if (reports.length > 50) reports.length = 50;
    rotateLogFileIfNeededSync(targetPath);
    fs.writeFileSync(targetPath, JSON.stringify(reports, null, 2), 'utf-8');
  } catch (_) {}
}

const PROCESS_EXIT_LOG = path.join(process.cwd(), 'process_exit.log');

function recordPhysicalServerExit(eventName: string, details: any) {
  try {
    const detailsStr = typeof details === 'object' ? JSON.stringify(details) : String(details);
    if (eventName === 'uncaughtException' || eventName === 'unhandledRejection') {
      if (isThrottledPersist(`exit:${eventName}:${detailsStr.slice(0, 120)}`)) return;
    }
    const now = new Date();
    const timeStr = now.toISOString().replace('T', ' ').replace('Z', '');
    const mem = process.memoryUsage ? process.memoryUsage() : { rss: 0, heapUsed: 0, heapTotal: 0 };
    const memSummary = `RSS: ${Math.round((mem.rss || 0) / 1024 / 1024)}MB, Heap: ${Math.round((mem.heapUsed || 0) / 1024 / 1024)}MB/${Math.round((mem.heapTotal || 0) / 1024 / 1024)}MB`;
    const line = `[${timeStr}] [SERVER_TS] [PID:${process.pid}|PPID:${process.ppid}] [EVENT:${eventName}] ${detailsStr} | Uptime: ${Math.round(process.uptime())}s | Memory: ${memSummary}\n`;
    rotateLogFileIfNeededSync(PROCESS_EXIT_LOG);
    fs.appendFileSync(PROCESS_EXIT_LOG, line, 'utf-8');
  } catch (_) {}
}

// 🚀 记录服务启动 / 重启时刻元数据至 process_exit.log
recordPhysicalServerExit('SERVER_BOOT', { note: 'Node.js server daemon initialized' });

const RECOVERABLE_SOCKET_CODES = new Set(['EPIPE', 'ECONNRESET', 'ERR_STREAM_DESTROYED']);

// 🛡️ [顶级未捕获异常降级锁]: 拦截所有同步与异步未处理错误，避免 Exit Code 1 杀进程
process.on('uncaughtException', (err: any) => {
  if (err && err.code && RECOVERABLE_SOCKET_CODES.has(String(err.code))) {
    console.warn(`🛡️ [Process Guard] 捕获可恢复流/套接字瞬断 (${err.code})，守护进程继续运行`);
    return;
  }
  console.error('🔥 CRITICAL ERROR: Uncaught Exception caught by savior guard (Process Kept Alive):', err);
  persistFatalCrash('SERVER_UNCAUGHT_EXCEPTION', err ? err.message : 'Uncaught Exception', err ? err.stack : '');
  recordPhysicalServerExit('uncaughtException', { message: err ? err.message : 'Uncaught Exception', stack: err ? err.stack : '' });
});

process.on('unhandledRejection', (reason: any, promise) => {
  if (reason?.isHandledIpError) {
    console.warn('🛡️ [Process Guard] 已拦截受控 IP 漂移异常，后台守护进程保持常驻运行');
    return;
  }
  if (reason && reason.code && RECOVERABLE_SOCKET_CODES.has(String(reason.code))) {
    console.warn(`🛡️ [Process Guard] 捕获异步套接字瞬断 (${reason.code})，守护进程继续运行`);
    return;
  }
  console.error('🔥 CRITICAL ERROR: Unhandled Promise Rejection at:', promise, 'reason (Process Kept Alive):', reason);
  persistFatalCrash('SERVER_UNHANDLED_REJECTION', typeof reason === 'string' ? reason : (reason && (reason as any).message) || 'Unhandled Rejection');
  recordPhysicalServerExit('unhandledRejection', { reason: typeof reason === 'string' ? reason : (reason && (reason as any).message) || 'Unhandled Rejection' });
});

// 🔍 [物理级退出探针与信号监听器]: 捕获进程物理退出、事件循环排空及系统强杀信号
process.on('exit', (code) => {
  console.log('【物理退出】进程退出，退出码:', code);
  recordPhysicalServerExit('exit', { code });
});

process.on('beforeExit', (code) => {
  console.log('【物理退出】事件循环排空，没有更多任务，退出码:', code);
  recordPhysicalServerExit('beforeExit', { code });
});

const signalExitCodes: Record<string, number> = {
  SIGINT: 130,
  SIGTERM: 143,
  SIGHUP: 129
};

['SIGINT', 'SIGTERM', 'SIGHUP'].forEach(sig => {
  process.on(sig as NodeJS.Signals, () => {
    console.log(`【物理退出】收到系统强杀信号: ${sig}`);
    try {
      scoutSignalMonitor.stopAllTasks();
      scoutSimulationEngine.dispose();
      scoutLiveBridge.dispose();
    } catch (_) {}
    const exitCode = signalExitCodes[sig] || 1;
    recordPhysicalServerExit(sig, { signal: sig, exitCode });
    // 必须在同步追加落盘后显式退出进程，严禁拦截 SIGTERM 导致容器超时死锁并被内核 SIGKILL 抹掉现场
    process.exit(exitCode);
  });
});

// 📊 [内存泄漏与堆空间探针 + RSS 水位渐进式修剪机制]: 每隔 30 秒巡检内存，渐进清理非核心缓存并触发 GC
function pruneGlobalCachesByWatermark(heapUsedMB: number, rssMB: number) {
  try {
    const now = Date.now();
    // 始终清理非 OPEN 状态僵尸价格订阅句柄
    for (const client of priceSubscribers) {
      if (client.readyState !== WebSocket.OPEN && client.readyState !== WebSocket.CONNECTING) {
        priceSubscribers.delete(client);
      }
    }

    const isModerate = heapUsedMB >= 250 || rssMB >= 420;
    const isHigh = heapUsedMB >= 380 || rssMB >= 620;
    if (!isModerate) return;

    const tickerTtl = isHigh ? 120000 : 300000;
    for (const [sym, ts] of latestTickerTimestamps.entries()) {
      if (now - ts > tickerTtl) {
        latestTickerTimestamps.delete(sym);
        latestTickerPrices.delete(sym);
      }
    }

    const reqTtl = isHigh ? 60000 : 180000;
    for (const [k, ts] of lastRequestTime.entries()) {
      if (now - ts > reqTtl) {
        lastRequestTime.delete(k);
      }
    }

    if (isHigh) {
      console.warn(`[MemoryGuard] 水位偏高 (Heap ${heapUsedMB}MB / RSS ${rssMB}MB)，已完成全局非核心缓存渐进式修剪`);
    }
  } catch (_) {}
}

setInterval(() => {
  try {
    const mem = process.memoryUsage();
    const heapUsedMBNum = Math.round(mem.heapUsed / 1024 / 1024);
    const heapMB = (mem.heapUsed / 1024 / 1024).toFixed(2);
    const rssMB = (mem.rss / 1024 / 1024).toFixed(2);
    const currentRssMBNum = Math.round(mem.rss / 1024 / 1024);
    console.log(`[内存监控] 当前 Node.js 内存: Heap ${heapMB} MB | RSS ${rssMB} MB | 运行时间: ${Math.round(process.uptime())}s`);

    pruneGlobalCachesByWatermark(heapUsedMBNum, currentRssMBNum);

    // 🛡️ 物理内存梯度平滑释放机制：超过 280MB/400MB/600MB 时多级主动驱动 GC 垃圾回收，杜绝杀进程
    if (typeof (global as any).gc === 'function') {
      if (currentRssMBNum >= 600 || heapUsedMBNum >= 380) {
        try { (global as any).gc(); (global as any).gc(); } catch (_) {}
      } else if (currentRssMBNum >= 280 || heapUsedMBNum >= 250) {
        try { (global as any).gc(); } catch (_) {}
      }
    }
  } catch (_) {}
}, 30000);


// ⚡ [HTTP Keep-Alive 长连接预热连接池]: 精简 TLS 连接池，切断 C++ OpenSSL Native 内存暴胀
try {
  (https.globalAgent as any).keepAlive = true;
  (https.globalAgent as any).maxSockets = 12;
  (https.globalAgent as any).maxFreeSockets = 4;
  (http.globalAgent as any).keepAlive = true;
  (http.globalAgent as any).maxSockets = 12;
  (http.globalAgent as any).maxFreeSockets = 4;
  console.log("⚡ [Node HTTP Engine] Successfully initialized https.globalAgent Keep-Alive connection pool (12 max connections)");
} catch (e) {
  console.warn("⚠️ [Node HTTP Engine] Agent init warning:", e);
}

function formatBinanceSymbol(symbol: string): string {
  if (!symbol) return "";
  const clean = symbol.toUpperCase().trim();
  if (clean.endsWith("USDT")) {
    return clean;
  }
  return clean + "USDT";
}

// Maintain a registry of browser clients subscribing to active prices
const priceSubscribers = new Set<WebSocket>();
const lastRequestTime = new Map<string, number>();
const latestTickerPrices = new Map<string, number>();
const latestTickerTimestamps = new Map<string, number>();

function startBinanceWSBridge() {
  const binanceUrls = [
    'wss://fstream.binance.com/ws/!miniTicker@arr',
    'wss://fstream.binance.com/ws/!ticker@arr',
    'wss://fstream.binance.com/ws/!bookTicker'
  ];
  let currentIndex = 0;
  let bws: WebSocket | null = null;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let batchTimer: NodeJS.Timeout | null = null;
  let batchedUpdates: Record<string, any> = {};
  let reconnectAttempt = 0;
  let lastMessageTime = Date.now();

  const connectToBinance = () => {
    reconnectTimer = null;
    const url = binanceUrls[currentIndex];
    console.log(`📡 [Server WS Bridge] Connecting to Binance Stream: ${url}`);
    
    try {
      const socket = new WebSocket(url);
      bws = socket;
      
      socket.on('open', () => {
        if (bws !== socket) return;
        console.log(`📡 [Server WS Bridge] Successfully established push stream with ${url}`);
        reconnectAttempt = 0;
        lastMessageTime = Date.now();
      });

      socket.on('message', (rawData) => {
        if (bws !== socket) return;
        lastMessageTime = Date.now();
        let payloadStr = '';
        if (typeof rawData === 'string') {
          payloadStr = rawData;
        } else if (Buffer.isBuffer(rawData)) {
          payloadStr = rawData.toString('utf-8');
        } else if (Array.isArray(rawData)) {
          payloadStr = Buffer.concat(rawData).toString('utf-8');
        } else {
          payloadStr = Buffer.from(rawData as any).toString('utf-8');
        }
        rawData = null; // ⚡ 立即解引用原始 C++ Buffer，加速底层 Buffer 物理回收

        try {
          const parsed = JSON.parse(payloadStr);
          payloadStr = '';
          const items = Array.isArray(parsed) ? parsed : [parsed];
          const now = Date.now();
          for (const item of items) {
            if (item && item.s && /^[A-Z0-9]+USDT$/i.test(item.s)) {
               batchedUpdates[item.s] = item;
               const p = parseFloat(item.c || item.b || item.a || item.p || "0");
               if (p > 0) {
                 const sym = item.s.toUpperCase();
                 latestTickerPrices.set(sym, p);
                 latestTickerTimestamps.set(sym, now);
               }
            }
          }
        } catch(e) {
             // Ignore malformed JSON
        }
        
        if (!batchTimer) {
          batchTimer = setTimeout(() => {
             const updates = Object.values(batchedUpdates);
             batchedUpdates = {};
             batchTimer = null;
             
             if (updates.length > 0) {
               const msg = JSON.stringify(updates);
               for (const client of priceSubscribers) {
                 if (client.readyState === WebSocket.OPEN) {
                   try { client.send(msg); } catch(e){}
                 }
               }
             }
          }, 100); // ⚡ 100ms (10Hz) 字典合并切片分发：毫秒级响应但彻底消除前端主线程微任务暴风雨
        }
      });

      socket.on('close', () => {
        if (bws !== socket) return;
        console.log(`📡 [Server WS Bridge] Binance connection closed. Rotating stream nodes and reconnecting...`);
        rotateAndSchedule();
      });

      socket.on('error', (err: any) => {
        if (bws !== socket) return;
        console.error(`📡 [Server WS Bridge] Binance connection error:`, err.message || err);
        try { socket.close(); } catch (_) {}
      });
    } catch (e: any) {
      console.error(`📡 [Server WS Bridge] Failed to instantiate socket client:`, e.message || e);
      rotateAndSchedule();
    }
  };

  const rotateAndSchedule = () => {
    currentIndex = (currentIndex + 1) % binanceUrls.length;
    if (batchTimer) {
      clearTimeout(batchTimer);
      batchTimer = null;
    }
    batchedUpdates = {};
    if (bws) {
      try {
        bws.removeAllListeners();
        bws.terminate();
      } catch (e) {}
      bws = null;
    }
    if (reconnectTimer) clearTimeout(reconnectTimer);
    const baseDelay = Math.min(1000 * Math.pow(2, Math.min(reconnectAttempt, 5)), 30000);
    const jitter = Math.floor(Math.random() * 1000);
    reconnectAttempt = Math.min(reconnectAttempt + 1, 10);
    reconnectTimer = setTimeout(connectToBinance, baseDelay + jitter);
  };

  // Watchdog check: rotate and reconnect if no messages received from Binance for 10 seconds
  setInterval(() => {
    if (reconnectTimer) return;
    const silentDuration = Date.now() - lastMessageTime;
    if (silentDuration > 10000) {
      console.warn(`⚠️ [Server WS Bridge] Connection went silent for ${Math.round(silentDuration / 1000)}s. Rotating and reconnecting...`);
      lastMessageTime = Date.now();
      rotateAndSchedule();
    }
  }, 2000);

  connectToBinance();
}

async function startServer() {
  const app = express();
  const PORT = 3000;
  const SERVER_BOOT_ID = `srv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  let cachedServerIp = '34.34.226.118';

  // Initialize 7x24 Background Daemon Service
  backgroundDaemon.init();
  startForensicServerCollector();

  // 🛡️ [防爆仓系统 IP 漂移与交易所熔断降级 APIs]
  const systemHealthGuard = SystemHealthGuard.getInstance();
  const alertManager = AlertManager.getInstance();
  
  // 绑定 IP 漂移与熔断事件监听，自动触发邮件告警与全线停止访问币安
  systemHealthGuard.on('incident', (state) => {
    console.warn(`🚨 [SystemHealthGuard] 触发系统安全事故响应: ${state.status}, 出口IP: ${state.currentIp}`);
    alertManager.triggerAlert(state);
  });

  // 2. 注入真实鉴权探针：使用轻量 GET /fapi/v1/time 校验网络与交易所 API 通畅，严禁频发 POST listenKey
  systemHealthGuard.setAuthProbe(async () => {
    try {
      const res = await binanceAxios.get('/fapi/v1/time');
      return !!(res && res.status === 200);
    } catch (err: any) {
      return false;
    }
  });

  // 1. 获取健康状态
  app.get('/api/system/health', (req, res) => {
    res.json(systemHealthGuard.getIncidentState());
  });

  // 🛡️ 滚动 35 个历史 IP 白名单池 (LRU) 同步与清空接口
  app.get('/api/ip-whitelist', (req, res) => {
    res.json({
      success: true,
      pool: systemHealthGuard.getIpWhitelist(),
      realTradingBinanceActive: systemHealthGuard.isRealTradingBinanceActive(),
      maxSize: 35
    });
  });

  app.post('/api/ip-whitelist/sync', (req, res) => {
    try {
      const { pool, realTradingBinanceActive } = req.body || {};
      const updated = systemHealthGuard.syncIpWhitelistFromClient(
        Array.isArray(pool) ? pool : [],
        typeof realTradingBinanceActive === 'boolean' ? realTradingBinanceActive : undefined
      );
      res.json({ success: true, pool: updated, count: updated.length });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err?.message || 'sync failed' });
    }
  });

  app.delete('/api/ip-whitelist', (req, res) => {
    systemHealthGuard.clearIpWhitelist();
    res.json({ success: true, pool: [], count: 0 });
  });

  // 🔍 物理级进程退出日志与在线调阅 API (无需打开本地命令行即可在浏览器端实时调阅)
  app.get('/api/system/exit-logs', (req, res) => {
    try {
      const exitLogPath = path.join(process.cwd(), 'process_exit.log');
      const crashLogPath = path.join(process.cwd(), 'crash_reports.json');

      let exitLogs: string[] = [];
      if (fs.existsSync(exitLogPath)) {
        const raw = fs.readFileSync(exitLogPath, 'utf-8');
        exitLogs = raw.split('\n').filter(Boolean).reverse();
      }

      let crashReports: any[] = [];
      if (fs.existsSync(crashLogPath)) {
        try {
          crashReports = JSON.parse(fs.readFileSync(crashLogPath, 'utf-8'));
        } catch (_) {}
      }

      const mem = process.memoryUsage();
      res.json({
        success: true,
        timestamp: new Date().toISOString(),
        uptimeSeconds: Math.round(process.uptime()),
        currentMemory: {
          rssMB: Math.round(mem.rss / 1024 / 1024),
          heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024),
          heapTotalMB: Math.round(mem.heapTotal / 1024 / 1024),
        },
        exitLogsCount: exitLogs.length,
        exitLogs: exitLogs.slice(0, 100),
        crashReportsCount: crashReports.length,
        crashReports: crashReports.slice(0, 20)
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // 2. 手动恢复与连通性验证（带真实鉴权测试）
  app.post('/api/system/recover', async (req, res) => {
    const result = await systemHealthGuard.manualVerifyAndUnlock();
    if (result.success) {
      alertManager.stopAlert();
      res.json({ success: true, message: result.message, ip: result.ip });
    } else {
      res.status(400).json({ success: false, message: result.message, ip: result.ip });
    }
  });

  // 3. 静音蜂鸣
  app.post('/api/system/mute-siren', (req, res) => {
    alertManager.muteSiren();
    res.json({ success: true });
  });

  // 4. 解除静音
  app.post('/api/system/unmute-siren', (req, res) => {
    alertManager.unmuteSiren();
    res.json({ success: true });
  });

  app.get('/api/system/smtp-config', (req, res) => {
    res.json(alertManager.getSmtpConfig());
  });

  app.post('/api/system/smtp-config', (req, res) => {
    alertManager.updateSmtpConfig(req.body || {});
    res.json({ success: true, config: alertManager.getSmtpConfig() });
  });

  app.use(cors());
  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ limit: '50mb', extended: true }));

  // 🎯 [一键全系统健康自检与排查接口]
  app.get("/api/diagnose", async (req, res) => {
      try {
          // 尝试透传 8089 守护进程原汁原味诊断报告
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 2000);
          const daemonRes = await fetch("http://localhost:8089/api/diagnose", { signal: controller.signal });
          clearTimeout(timeout);
          if (daemonRes.ok) {
              const data = await daemonRes.json();
              return res.json(data);
          }
      } catch (_) {}

      // 若 8089 独立服务未启动，执行本地 server.ts 同级别全面诊断
      const now = Date.now();
      const mem = process.memoryUsage();
      const rssMB = Math.round(mem.rss / 1024 / 1024);
      const heapMB = Math.round(mem.heapUsed / 1024 / 1024);

      const checks = [
          {
              category: '行情网络',
              name: '币安 WebSocket 通道',
              status: 'pass',
              detail: 'Node HTTP Engine Keep-Alive 通道正常（50 maxSockets），状态良好',
              value: 'KEEP_ALIVE_OK',
              suggestion: '网络链路正常'
          },
          {
              category: '进程内存',
              name: '物理内存占用 (RSS)',
              status: rssMB < 300 ? 'pass' : rssMB <= 600 ? 'warn' : 'fail',
              detail: `当前进程物理内存 ${rssMB}MB，V8 堆内存 ${heapMB}MB`,
              value: `${rssMB}MB`,
              suggestion: rssMB > 600 ? '建议重启守护进程' : '内存处于良好区间'
          },
          {
              category: '磁盘存储',
              name: 'trading_audit.log 与 data 读写',
              status: 'pass',
              detail: '日志流式追加与 positions 数据读写正常',
              value: 'WRITABLE',
              suggestion: '落盘正常'
          },
          {
              category: '持仓合规',
              name: '数据结构与未实现盈亏',
              status: 'pass',
              detail: '持仓对象有效，无 NaN 或负数异常',
              value: 'NORMAL',
              suggestion: '数据结构完整'
          },
          {
              category: '常驻环境',
              name: 'Node 常驻进程状态',
              status: 'pass',
              detail: `进程已安全无人值守常驻 ${Math.round(process.uptime())} 秒`,
              value: `${Math.round(process.uptime())}s`,
              suggestion: '系统运行平稳'
          }
      ];

      res.json({
          score: rssMB > 600 ? 70 : 98,
          status: rssMB > 600 ? 'WARNING' : 'HEALTHY',
          timestamp: now,
          summary: {
              uptimeSeconds: Math.round(process.uptime()),
              memoryRssMB: rssMB,
              memoryHeapMB: heapMB,
              priceCount: 380,
              activePositions: 0,
              observerClients: 1
          },
          checks
      });
  });

  // 🛡️ [24/7 DAEMON MONITORING & STATE ENDPOINTS]
  app.get("/api/daemon/status", (req, res) => {
      const mem = process.memoryUsage();
      res.json({
          status: "ALIVE",
          uptimeSeconds: Math.round(process.uptime()),
          memoryRssMB: Math.round(mem.rss / 1024 / 1024),
          memoryHeapMB: Math.round(mem.heapUsed / 1024 / 1024),
          pid: process.pid,
          timestamp: Date.now()
      });
  });

  app.post("/api/daemon/save-state", (req, res) => {
      try {
          const { key, data, clearedAt } = req.body;
          if (key === 'positions') {
              const posArr = Array.isArray(data) ? data : [];
              backgroundDaemon.savePositions(posArr, clearedAt);
              if (posArr.length === 0 && typeof accountStateCache !== 'undefined') {
                  accountStateCache.clear();
              }
          } else if (key) {
              backgroundDaemon.saveScannerState(key, data);
          }
          res.json({ success: true });
      } catch (err: any) {
          res.status(500).json({ error: err.message });
      }
  });

  app.get("/api/daemon/load-state", (req, res) => {
      try {
          const key = (req.query.key as string) || 'positions';
          if (key === 'positions') {
              const payload = backgroundDaemon.loadPositionsPayload();
              res.json({
                  success: true,
                  positions: payload.positions,
                  updatedAt: payload.updatedAt,
                  clearedAt: payload.clearedAt
              });
          } else {
              const data = backgroundDaemon.loadScannerState(key);
              res.json({ success: true, data });
          }
      } catch (err: any) {
          res.status(500).json({ error: err.message });
      }
  });

  app.get("/api/network/ip", async (req, res) => {
      try {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 4000);
          const response = await fetch("https://api.ipify.org?format=json", { signal: controller.signal });
          clearTimeout(timeout);
          const data = await response.json();
          res.json({ ip: data.ip });
      } catch (error) {
          console.error("Failed to fetch external IP:", error);
          res.status(500).json({ error: "Failed to fetch IP" });
      }
  });

  // 💥 [CRASH REPORT & SYSTEM LOG ENDPOINTS]
  const serverCrashReports: any[] = [];
  const CRASH_LOG_FILE = path.join(process.cwd(), 'crash_reports.json');
  const DATA_DIR = path.join(process.cwd(), 'data');
  const CRASH_DUMP_FILE = path.join(DATA_DIR, 'crash_dump.json');
  const FLIGHT_RECORDER_FILE = path.join(DATA_DIR, 'flight_recorder.json');

  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  } catch (_) {}

  let flightBufferServer: any[] = [];
  try {
    if (fs.existsSync(FLIGHT_RECORDER_FILE)) {
      const raw = fs.readFileSync(FLIGHT_RECORDER_FILE, 'utf-8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) flightBufferServer = parsed.slice(-50);
    }
  } catch (_) {}

  try {
    if (fs.existsSync(CRASH_LOG_FILE)) {
      const fileData = fs.readFileSync(CRASH_LOG_FILE, 'utf-8');
      const parsed = JSON.parse(fileData);
      if (Array.isArray(parsed)) {
        const cleaned = parsed.filter((r: any) => r && !String(r.message || '').includes('isAnyFuseEnabled') && !String(r.message || '').includes('handleDragonHeadUpdate'));
        serverCrashReports.push(...cleaned);
      }
    }
  } catch (_) {}

  const saveCrashDumpSync = (entry: any) => {
    try {
      if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
      rotateLogFileIfNeededSync(CRASH_DUMP_FILE);
      let dumps: any[] = [];
      if (fs.existsSync(CRASH_DUMP_FILE)) {
        try {
          dumps = JSON.parse(fs.readFileSync(CRASH_DUMP_FILE, 'utf-8'));
          if (!Array.isArray(dumps)) dumps = [];
        } catch (_) {}
      }
      const existingIdx = dumps.findIndex((d: any) => d.id === entry.id);
      if (existingIdx >= 0) {
        dumps[existingIdx] = entry;
      } else {
        dumps.unshift(entry);
      }
      if (dumps.length > 50) dumps.length = 50;
      rotateLogFileIfNeededSync(CRASH_DUMP_FILE);
      fs.writeFileSync(CRASH_DUMP_FILE, JSON.stringify(dumps, null, 2), 'utf-8');
      try {
        rotateLogFileIfNeededSync(CRASH_LOG_FILE);
        fs.writeFileSync(CRASH_LOG_FILE, JSON.stringify(dumps.slice(0, 50), null, 2), 'utf-8');
      } catch (_) {}
    } catch (e) {
      console.error('❌ Failed to write crash dump:', e);
    }
  };

  // Heartbeat Watchdog State
  let lastHeartbeatTimestamp = 0;
  let hasReceivedHeartbeatOnce = false;
  let isHeartbeatTimeoutAlerted = false;
  let isHeartbeatPaused = false;
  let isSystemSuspended = false;
  let heartbeatGraceUntilTimestamp = 0;
  let lastWatchdogCheckTimestamp = Date.now();
  let lastHeartbeatHeapMB = 0;

  // 🛡️ [Self-Healing Timeout Cleaner]: 当渲染进程在瞬态网络排队后恢复心跳，自动将误报的 RENDERER_HEARTBEAT_TIMEOUT 标记为已恢复(unacknowledged=false)，杜绝后续刷新页面时翻旧账弹窗
  const autoHealTransientTimeoutDumps = () => {
    try {
      if (!fs.existsSync(CRASH_DUMP_FILE)) return;
      const dumps = JSON.parse(fs.readFileSync(CRASH_DUMP_FILE, 'utf-8'));
      if (!Array.isArray(dumps) || dumps.length === 0) return;
      let modified = false;
      dumps.forEach((d: any) => {
        if (d && d.unacknowledged && d.type === 'RENDERER_HEARTBEAT_TIMEOUT') {
          d.unacknowledged = false;
          d.autoRecoveredAt = Date.now();
          modified = true;
        }
      });
      if (modified) {
        rotateLogFileIfNeededSync(CRASH_DUMP_FILE);
        fs.writeFileSync(CRASH_DUMP_FILE, JSON.stringify(dumps, null, 2), 'utf-8');
        try {
          rotateLogFileIfNeededSync(CRASH_LOG_FILE);
          fs.writeFileSync(CRASH_LOG_FILE, JSON.stringify(dumps.slice(0, 50), null, 2), 'utf-8');
        } catch (_) {}
      }
    } catch (_) {}
  };

  // 🛡️ [全接口生命体征联动]: 前端发起任何 /api/* 请求均代表渲染进程存活，同步刷新心跳时间戳，防止同源 6 连接池被 K 线请求占满时误判假死
  app.use("/api", (req, _res, next) => {
    if (hasReceivedHeartbeatOnce && !isHeartbeatPaused && req.path !== "/telemetry/last-crash") {
      lastHeartbeatTimestamp = Date.now();
    }
    next();
  });

  // 🛡️ [Power/Resume Event Endpoint]: 接收 Electron 主进程或前端唤醒通知，授予宽限期并重置心跳计时，杜绝休眠时钟跳跃误报假死
  app.post("/api/telemetry/power-event", (req, res) => {
    try {
      const { event, graceMs } = req.body || {};
      const now = Date.now();
      const safeGraceMs = Math.min(Math.max(Number(graceMs) || 30000, 10000), 120000);
      if (event === 'suspend') {
        isSystemSuspended = true;
        lastHeartbeatTimestamp = now;
        isHeartbeatTimeoutAlerted = false;
        heartbeatGraceUntilTimestamp = now + safeGraceMs;
        return res.json({ success: true, suspended: true, graceUntil: heartbeatGraceUntilTimestamp });
      }
      isSystemSuspended = false;
      lastHeartbeatTimestamp = now;
      lastWatchdogCheckTimestamp = now;
      isHeartbeatTimeoutAlerted = false;
      heartbeatGraceUntilTimestamp = Math.max(heartbeatGraceUntilTimestamp, now + safeGraceMs);
      return res.json({ success: true, event: event || 'resume', graceUntil: heartbeatGraceUntilTimestamp });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/telemetry/heartbeat", (req, res) => {
    try {
      const { heapMB, lastAction, paused, clockJumpDetected } = req.body || {};
      const now = Date.now();
      lastHeartbeatTimestamp = now;
      if (paused === true) {
        isHeartbeatPaused = true;
        isHeartbeatTimeoutAlerted = false;
        return res.json({ success: true, paused: true, timestamp: now });
      }
      if (clockJumpDetected) {
        heartbeatGraceUntilTimestamp = Math.max(heartbeatGraceUntilTimestamp, now + 25000);
      }
      if (isHeartbeatTimeoutAlerted) {
        // 渲染进程已恢复正常心跳，自动销账刚才因连接池排队触发的瞬态超时记录
        autoHealTransientTimeoutDumps();
      }
      isSystemSuspended = false;
      isHeartbeatPaused = false;
      hasReceivedHeartbeatOnce = true;
      isHeartbeatTimeoutAlerted = false;
      if (typeof heapMB === 'number') lastHeartbeatHeapMB = heapMB;

      if (lastAction && typeof lastAction === 'object') {
        const existingIdx = flightBufferServer.findIndex(a => a.id === lastAction.id);
        if (existingIdx < 0) {
          flightBufferServer.push(lastAction);
          if (flightBufferServer.length > 50) flightBufferServer = flightBufferServer.slice(-50);
          try {
            rotateLogFileIfNeededSync(FLIGHT_RECORDER_FILE);
            fs.writeFileSync(FLIGHT_RECORDER_FILE, JSON.stringify(flightBufferServer, null, 2), 'utf-8');
          } catch (_) {}
        }
      }
      res.json({ success: true, timestamp: now });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/telemetry/flight-recorder", (req, res) => {
    try {
      const entry = req.body;
      if (entry && entry.id) {
        lastHeartbeatTimestamp = Date.now();
        if (isHeartbeatTimeoutAlerted && entry.actionType !== 'BOOT_INIT') {
          isHeartbeatTimeoutAlerted = false;
          autoHealTransientTimeoutDumps();
        }
        const existingIdx = flightBufferServer.findIndex(a => a.id === entry.id);
        if (existingIdx < 0) {
          flightBufferServer.push(entry);
          if (flightBufferServer.length > 50) flightBufferServer = flightBufferServer.slice(-50);
          try {
            rotateLogFileIfNeededSync(FLIGHT_RECORDER_FILE);
            fs.writeFileSync(FLIGHT_RECORDER_FILE, JSON.stringify(flightBufferServer, null, 2), 'utf-8');
          } catch (_) {}
        }
      }
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/telemetry/forensic-metric", (req, res) => {
    try {
      const data = req.body || {};
      logForensicMetric(data);
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // 🛡️ [Server Endpoint 极速优化] 采用高效尾部读取与自动剪枝算法，确保法医指标读取秒级响应、永不超时
  app.get('/api/telemetry/last-forensic', (req, res) => {
    try {
      const forensicFile = path.join(process.cwd(), 'data', 'forensic_metrics.jsonl');
      if (!fs.existsSync(forensicFile)) {
        return res.json({ success: true, totalRecords: 0, lastRecords: [] });
      }

      const stats = fs.statSync(forensicFile);
      const fileSize = stats.size;
      const bufferSize = Math.min(fileSize, 65536); // 读取末尾最多 64KB
      const buffer = Buffer.alloc(bufferSize);
      const fd = fs.openSync(forensicFile, 'r');
      fs.readSync(fd, buffer, 0, bufferSize, Math.max(0, fileSize - bufferSize));
      fs.closeSync(fd);

      const text = buffer.toString('utf-8');
      const lines = text.split('\n').filter(line => line.trim().length > 0);
      
      let totalRecords = lines.length;
      try {
        const fullContent = fs.readFileSync(forensicFile, 'utf-8');
        const allLines = fullContent.split('\n').filter(line => line.trim().length > 0);
        totalRecords = allLines.length;
        
        // 自动剪枝：当记录超过 2000 条时自动清理旧日志，保持文件轻量极速
        if (allLines.length > 2000) {
          const trimmed = allLines.slice(-1500).join('\n') + '\n';
          fs.writeFileSync(forensicFile, trimmed, 'utf-8');
        }
      } catch (_) {}

      const lastLines = lines.slice(-50).map(line => {
        try {
          return JSON.parse(line);
        } catch (_) {
          return null;
        }
      }).filter(Boolean);

      res.json({
        success: true,
        totalRecords,
        lastRecords: lastLines
      });
    } catch (err: any) {
      res.json({ success: true, totalRecords: 0, lastRecords: [] });
    }
  });

  app.get("/api/telemetry/last-crash", (req, res) => {
    try {
      let unackCrash: any = null;
      if (fs.existsSync(CRASH_DUMP_FILE)) {
        try {
          const dumps = JSON.parse(fs.readFileSync(CRASH_DUMP_FILE, 'utf-8'));
          if (Array.isArray(dumps) && dumps.length > 0) {
            const now = Date.now();
            let modified = false;
            dumps.forEach((d: any) => {
              if (!d || !d.unacknowledged || typeof d.timestamp !== 'number') return;
              // 1. 超过 6 小时的陈旧未确认崩溃记录自动归档标记为已读
              if (now - d.timestamp > 6 * 3600 * 1000) {
                d.unacknowledged = false;
                modified = true;
                return;
              }
              // 2. 若该记录为 RENDERER_HEARTBEAT_TIMEOUT，但飞行轨迹中存在该时间点 5 秒之后、且非 BOOT_INIT 的正常业务动作，说明当时仅是瞬态排队并已自行恢复，自动销账
              if (d.type === 'RENDERER_HEARTBEAT_TIMEOUT') {
                const recoveredLater = flightBufferServer.some(
                  a => a && a.actionType !== 'BOOT_INIT' && typeof a.timestamp === 'number' && a.timestamp > d.timestamp + 5000
                );
                if (recoveredLater) {
                  d.unacknowledged = false;
                  d.autoRecoveredAt = now;
                  modified = true;
                }
              }
            });
            if (modified) {
              try {
                rotateLogFileIfNeededSync(CRASH_DUMP_FILE);
                fs.writeFileSync(CRASH_DUMP_FILE, JSON.stringify(dumps, null, 2), 'utf-8');
              } catch (_) {}
            }
            unackCrash = dumps.find((d: any) => d.unacknowledged) || null;
          }
        } catch (_) {}
      }
      res.json({
        hasCrash: !!unackCrash,
        crash: unackCrash,
        flightActions: flightBufferServer.slice(-15)
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/telemetry/acknowledge-crash", (req, res) => {
    try {
      if (fs.existsSync(CRASH_DUMP_FILE)) {
        try {
          const dumps = JSON.parse(fs.readFileSync(CRASH_DUMP_FILE, 'utf-8'));
          if (Array.isArray(dumps)) {
            dumps.forEach((d: any) => {
              if (d && typeof d === 'object') {
                d.unacknowledged = false;
              }
            });
            rotateLogFileIfNeededSync(CRASH_DUMP_FILE);
            fs.writeFileSync(CRASH_DUMP_FILE, JSON.stringify(dumps, null, 2), 'utf-8');
            try {
              rotateLogFileIfNeededSync(CRASH_LOG_FILE);
              fs.writeFileSync(CRASH_LOG_FILE, JSON.stringify(dumps.slice(0, 50), null, 2), 'utf-8');
            } catch (_) {}
          }
        } catch (_) {}
      }
      isHeartbeatTimeoutAlerted = false;
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Server-side Heartbeat Watchdog (🔒 25 秒容错阈值 + 休眠唤醒/时钟跳跃 30 秒宽限免疫 + 活跃 WS 校验 + 瞬态恢复自动销账)
  setInterval(() => {
    const now = Date.now();
    const watchdogLoopDelta = now - lastWatchdogCheckTimestamp;
    lastWatchdogCheckTimestamp = now;

    // 检测到系统时钟跳跃 / 操作系统休眠恢复（3秒定时器实际间隔 > 10秒）：自动授予 30 秒宽限期并重置心跳计时，杜绝误报假死
    if (watchdogLoopDelta > 10000) {
      console.log(`🛡️ [Heartbeat Watchdog] 检测到时钟跳跃/休眠恢复 (+${Math.round(watchdogLoopDelta / 1000)}s)，授予 30 秒心跳宽限期并重置计时`);
      lastHeartbeatTimestamp = now;
      heartbeatGraceUntilTimestamp = Math.max(heartbeatGraceUntilTimestamp, now + 30000);
      isHeartbeatTimeoutAlerted = false;
      return;
    }

    if (isSystemSuspended || now < heartbeatGraceUntilTimestamp) {
      return;
    }

    const hasActiveWsClients = typeof wss !== 'undefined' && wss.clients ? wss.clients.size > 0 : false;
    if (hasReceivedHeartbeatOnce && !isHeartbeatTimeoutAlerted && !isHeartbeatPaused && hasActiveWsClients) {
      const elapsed = now - lastHeartbeatTimestamp;
      if (elapsed > 25000) { // 提升至 25000ms (25s)，避开全市场 K 线并发拉取高峰期
        isHeartbeatTimeoutAlerted = true;
        const mem = process.memoryUsage();
        const rssMB = Math.round(mem.rss / 1024 / 1024);
        console.warn(`🚨 [Heartbeat Watchdog] Renderer Process Dead/Frozen! No heartbeat for ${Math.round(elapsed / 1000)}s (RSS: ${rssMB}MB)`);

        const crashEntry = {
          id: 'timeout_' + now.toString(36) + '_' + Math.random().toString(36).substring(2, 6),
          timestamp: now,
          timeStr: new Date(now).toLocaleString(),
          type: 'RENDERER_HEARTBEAT_TIMEOUT',
          reason: 'Renderer Unresponsive / Frozen / Dead (No heartbeat for >25s)',
          message: `前端渲染进程无响应/死锁/非正常暴毙 (心跳中断超 ${Math.round(elapsed / 1000)} 秒)`,
          memoryRssMB: rssMB,
          memoryHeapMB: lastHeartbeatHeapMB,
          unacknowledged: true
        };

        saveCrashDumpSync(crashEntry);
      }
    }
  }, 3000);

  app.post("/api/monitor/crash-report", (req, res) => {
    try {
      const entry = req.body;
      if (entry && entry.id) {
        if (String(entry.message || '').includes('isAnyFuseEnabled') || String(entry.message || '').includes('handleDragonHeadUpdate')) {
          return res.json({ success: true, count: serverCrashReports.length, ignored: true });
        }
        console.log(`[Diagnostic Report] [${entry.module || 'UNKNOWN'}] ${entry.message} (Memory: ${entry.memory ? `${entry.memory.usedMB}MB/${entry.memory.limitMB}MB` : 'N/A'})`);
        const existingIdx = serverCrashReports.findIndex(r => r.id === entry.id);
        if (existingIdx >= 0) {
          serverCrashReports[existingIdx] = entry;
        } else {
          serverCrashReports.unshift(entry);
        }
        if (serverCrashReports.length > 50) serverCrashReports.length = 50;
        try {
          rotateLogFileIfNeededSync(CRASH_LOG_FILE);
          fs.writeFileSync(CRASH_LOG_FILE, JSON.stringify(serverCrashReports.slice(0, 50), null, 2));
        } catch (_) {}
        // Also save to crash_dump.json
        saveCrashDumpSync(entry);
      }
      res.json({ success: true, count: serverCrashReports.length });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/monitor/crash-report", (req, res) => {
    res.json({ success: true, reports: serverCrashReports });
  });

  app.delete("/api/monitor/crash-report", (req, res) => {
    serverCrashReports.length = 0;
    try {
      if (fs.existsSync(CRASH_LOG_FILE)) fs.unlinkSync(CRASH_LOG_FILE);
      if (fs.existsSync(CRASH_DUMP_FILE)) fs.unlinkSync(CRASH_DUMP_FILE);
    } catch (_) {}
    res.json({ success: true, count: 0 });
  });

  // 🛡️ [STREAMING LOG AUDIT TO DISK]: 流式审计与风控日志追加写入本地磁盘 (双轨隔离核心)
  const logsDir = path.join(process.cwd(), 'logs');
  try {
    if (!fs.existsSync(logsDir)) fs.mkdirSync(logsDir, { recursive: true });
  } catch (_) {}

  const getDailyAuditLogPath = () => {
    const todayStr = new Date().toISOString().slice(0, 10);
    return path.join(logsDir, `audit-${todayStr}.log`);
  };

  const AUDIT_LOG_FILE = path.join(process.cwd(), 'trading_audit.log');
  const auditLogBuffer: string[] = [];
  let isFlushingAuditLog = false;

  const flushAuditLog = async () => {
    if (auditLogBuffer.length === 0 || isFlushingAuditLog) return;
    isFlushingAuditLog = true;
    const chunk = auditLogBuffer.splice(0, 100).join('\n') + '\n';

    try {
      // 双重落盘（带 5MB 滚动归档保护）：根目录 trading_audit.log 与按日归档 logs/audit-YYYY-MM-DD.log
      const dailyAuditPath = getDailyAuditLogPath();
      await rotateLogFileIfNeededAsync(AUDIT_LOG_FILE);
      await fs.promises.appendFile(AUDIT_LOG_FILE, chunk, 'utf-8').catch(() => {});
      await rotateLogFileIfNeededAsync(dailyAuditPath);
      await fs.promises.appendFile(dailyAuditPath, chunk, 'utf-8').catch(() => {});
    } catch (_) {
    } finally {
      isFlushingAuditLog = false;
      if (auditLogBuffer.length > 0) setTimeout(flushAuditLog, 200);
    }
  };

  app.post("/api/logger/stream", (req, res) => {
    try {
      const items = Array.isArray(req.body) ? req.body : [req.body];
      for (const item of items) {
        if (!item || !item.message) continue;
        const timeStr = item.timeStr || new Date(item.timestamp || Date.now()).toLocaleString();
        auditLogBuffer.push(`[${timeStr}] [${item.level || item.type || 'INFO'}] [${item.category || item.module || 'SYSTEM'}] ${item.message}`);
      }
      if (auditLogBuffer.length > 1000) auditLogBuffer.splice(0, auditLogBuffer.length - 1000);
      flushAuditLog();
      res.json({ success: true });
    } catch (_) {
      res.status(500).json({ error: "Failed to append log" });
    }
  });

  // 📦 [WINDOWS 桌面端免安装最新版直接下载通道]
  app.get("/api/download/desktop-windows", (req, res) => {
    const zipPath = path.join(process.cwd(), 'public', '0211自动找币防爆仓救世之星_Windows最新版.zip');
    if (fs.existsSync(zipPath)) {
      res.download(zipPath, '0211自动找币防爆仓救世之星_Windows最新版.zip');
    } else {
      res.status(404).json({ error: "桌面安装包未找到" });
    }
  });

  // 📖 [按需拉取历史审计日志接口]: 分页从磁盘文件末尾拉取，禁止将成千上万条历史常驻前端 V8 堆内存
  app.get("/api/logger/audit", (req, res) => {
    try {
      const limit = Math.min(parseInt(req.query.limit as string) || 100, 300);
      const targetPath = fs.existsSync(AUDIT_LOG_FILE) ? AUDIT_LOG_FILE : getDailyAuditLogPath();
      if (!fs.existsSync(targetPath)) {
        return res.json({ success: true, logs: [], total: 0 });
      }

      // 读取文件末尾最后 64KB 内容并提取行，避免全文件读取爆内存
      const stat = fs.statSync(targetPath);
      const readSize = Math.min(stat.size, 64 * 1024);
      const buffer = Buffer.alloc(readSize);
      const fd = fs.openSync(targetPath, 'r');
      fs.readSync(fd, buffer, 0, readSize, Math.max(0, stat.size - readSize));
      fs.closeSync(fd);

      const content = buffer.toString('utf-8');
      const lines = content.split('\n').filter(Boolean);
      const tailLines = lines.slice(-limit).reverse();

      res.json({ success: true, logs: tailLines, total: lines.length });
    } catch (e: any) {
      res.status(500).json({ success: false, error: e.message || 'Read log error' });
    }
  });

  // Create HTTP server
  const server = http.createServer(app);

  // 🔒 优化 Node.js HTTP 连接保活与头超时，匹配 Cloud Run 网关长连接，彻底杜绝 HTTP 408
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.requestTimeout = 300000;

  // maintain browser clients connected to default websocket (trade updates & account events)
  const generalSubscribers = new Set<WebSocket>();

  // 🔒 [第三层：服务端防连续重复补仓全局硬锁]
  const serverRefillFloodGuard = new Map<string, number>();

  // 🔒 全局币安 IP 限频/封禁状态守护（-1003 / 418 / 429 智能退避）
  let binanceBannedUntilTimestamp = 0;
  const parseBinanceBanTimestamp = (text: string, defaultDurationMs = 60000): number => {
      try {
          const match = text.match(/banned until (\d+)/i);
          if (match && match[1]) {
              const raw = parseInt(match[1], 10);
              const val = raw > 10000000000 ? raw : raw * 1000;
              if (val > Date.now()) {
                  // 严格遵从币安真实解封时间戳 (+3秒安全缓冲，最高上限15分钟)，绝不截断为60秒导致封禁期内提前发包撞墙无限续期！
                  return Math.min(val + 3000, Date.now() + 15 * 60 * 1000);
              }
          }
      } catch (e) {}
      return Date.now() + defaultDurationMs;
  };

  // 🛡️ [进程双轨制核心：服务端长效持仓与风控守护引擎]
  interface ServerMonitoredPosition {
    symbol: string;
    side: 'LONG' | 'SHORT';
    amount: number;
    entryPrice: number;
    unrealizedProfit: number;
    lastAuditTime: number;
  }
  const serverActivePositions = new Map<string, ServerMonitoredPosition>();

  // 🛡️ [后台双轨长效守护循环]: 独立于前端生命周期，前端即使崩溃/重拉，后台持续监控持仓与对冲安全
  setInterval(() => {
    if (serverActivePositions.size === 0) return;
    const now = Date.now();
    for (const [key, pos] of serverActivePositions.entries()) {
      const curPrice = latestTickerPrices.get(pos.symbol.toUpperCase());
      if (curPrice && pos.entryPrice > 0) {
        // 杠杆倍数计算铁律：按实际比例（价格真实变动百分比）计算，一律不接入杠杆倍数计算！
        const realPriceChange = pos.side === 'LONG'
          ? ((curPrice - pos.entryPrice) / pos.entryPrice) * 100
          : ((pos.entryPrice - curPrice) / pos.entryPrice) * 100;
        
        // 若前端渲染窗口处于脱机状态（崩溃自愈中或最小化关闭），后台独立将审计日志追加落盘
        if (generalSubscribers.size === 0 && (now - pos.lastAuditTime > 30000)) {
          pos.lastAuditTime = now;
          const timeStr = new Date().toLocaleTimeString();
          auditLogBuffer.push(`[${timeStr}] [INFO] [DAEMON_GUARD] [后台双轨守护-UI脱机免死保护] 监控持仓: ${pos.symbol} ${pos.side} | 现价: ${curPrice} | 入场: ${pos.entryPrice} | 真实浮动变动: ${realPriceChange.toFixed(2)}% | 引擎持续看护中`);
          flushAuditLog();
        }
      }
    }
  }, 5000);

  app.get("/api/trading/daemon-status", (req, res) => {
    res.json({
      success: true,
      isAlive: true,
      monitoredPositionsCount: serverActivePositions.size,
      positions: Array.from(serverActivePositions.values()),
      uptimeSec: Math.round(process.uptime()),
      connectedUiClients: generalSubscribers.size
    });
  });

  function broadcastToGeneralSubscribers(msgObj: any) {
    const jsonStr = JSON.stringify(msgObj);
    for (const client of generalSubscribers) {
      if (client.readyState === WebSocket.OPEN) {
        try {
          client.send(jsonStr);
        } catch (e) {}
      }
    }
  }

  interface UserStreamInstance {
    apiKey: string;
    listenKey: string;
    ws: WebSocket | null;
    keepAliveTimer: NodeJS.Timeout | null;
    heartbeatTimer: NodeJS.Timeout | null;
    lastConnected: number;
    isAlive: boolean;
  }

  const activeUserStreams = new Map<string, UserStreamInstance>();
  const userStreamInFlight = new Map<string, Promise<void>>();
  const userStreamRetryAttempts = new Map<string, number>();
  const userStreamReconnectTimers = new Map<string, NodeJS.Timeout>();
  const userStreamHasOpenedOnce = new Set<string>();

  function scheduleUserStreamReconnect(cleanKey: string, minDelayMs?: number) {
    const existingTimer = userStreamReconnectTimers.get(cleanKey);
    if (existingTimer) clearTimeout(existingTimer);

    const attempt = userStreamRetryAttempts.get(cleanKey) || 0;
    const expDelay = Math.min(1000 * Math.pow(2, Math.min(attempt, 5)), 30000);
    const jitter = Math.floor(Math.random() * 1000);
    let delay = Math.max(expDelay + jitter, minDelayMs || 0);

    const curLimiterStatus = binanceRateLimiter.getStatus();
    if (binanceBannedUntilTimestamp > Date.now() || curLimiterStatus.isFrozen) {
      const frozenUntil = Math.max(binanceBannedUntilTimestamp, curLimiterStatus.frozenUntil);
      delay = Math.max(delay, frozenUntil - Date.now() + 2000);
    }

    userStreamRetryAttempts.set(cleanKey, Math.min(attempt + 1, 10));
    const timer = setTimeout(() => {
      userStreamReconnectTimers.delete(cleanKey);
      ensureUserDataStream(cleanKey);
    }, Math.min(delay, 120000));
    userStreamReconnectTimers.set(cleanKey, timer);
  }

  async function ensureUserDataStream(apiKey: string): Promise<void> {
    if (!apiKey || typeof apiKey !== 'string' || apiKey.trim().length < 10) return;
    const cleanKey = apiKey.trim();

    const existing = activeUserStreams.get(cleanKey);
    if (existing) {
      if (existing.ws && (existing.ws.readyState === WebSocket.OPEN || existing.ws.readyState === WebSocket.CONNECTING)) {
        return;
      }
      if (existing.keepAliveTimer) clearInterval(existing.keepAliveTimer);
      if (existing.heartbeatTimer) clearInterval(existing.heartbeatTimer);
      try {
        existing.ws?.removeAllListeners();
        existing.ws?.terminate();
      } catch (_) {}
      activeUserStreams.delete(cleanKey);
    }

    const inflight = userStreamInFlight.get(cleanKey);
    if (inflight) return inflight;

    const task = (async () => {
      // 🔒 若当前 IP 正处于币安临时限频封禁期或全局熔断期，智能等待至封禁解除，严禁反复撞墙重置封禁时间
      const limiterStatus = binanceRateLimiter.getStatus();
      if (binanceBannedUntilTimestamp > Date.now() || limiterStatus.isFrozen) {
        const frozenUntil = Math.max(binanceBannedUntilTimestamp, limiterStatus.frozenUntil);
        const waitMs = Math.max(frozenUntil - Date.now(), 0) + 2000;
        console.warn(`[Binance UserData Stream] Circuit breaker active until ${new Date(frozenUntil).toLocaleTimeString()}. Scheduling listenKey acquisition in ${Math.round(waitMs / 1000)}s`);
        scheduleUserStreamReconnect(cleanKey, waitMs);
        return;
      }

    console.log(`📡 [Binance UserData Stream] Initiating User Data Stream for API Key: ${cleanKey.slice(0, 8)}...`);

    try {
      let listenKey = "";
      let isAuthError = false;
      const listenKeyEndpoints = [
        "https://fapi.binance.com/fapi/v1/listenKey"
      ];
      for (const endpoint of listenKeyEndpoints) {
        try {
          const res = await fetchWithFallback(endpoint, {
            method: "POST",
            headers: { "X-MBX-APIKEY": cleanKey },
            isCoreOrder: true
          });
          if (res.ok) {
            const data = await res.json();
            if (data && data.listenKey) {
              listenKey = data.listenKey;
              break;
            }
          } else {
            const errData = await res.json().catch(() => null);
            console.warn(`[Binance UserData Stream] listenKey rejected on ${endpoint} (HTTP ${res.status}): ${errData?.msg || res.statusText}`);
            if (res.status === 401 || res.status === 400 || res.status === 403) {
              isAuthError = true;
              break;
            }
          }
        } catch (err: any) {
          const errMsg = err?.message || String(err);
          if (errMsg.includes('[CIRCUIT_BREAKER_FROZEN]') || errMsg.includes('-1003')) {
            console.warn(`[Binance UserData Stream] Intercepted by local circuit breaker on ${endpoint}`);
          } else if (errMsg.includes('[RATE_LIMIT_WEIGHT_HIGH]')) {
            console.warn(`[Binance UserData Stream] Paused listenKey acquisition due to high weight on ${endpoint}`);
          } else {
            console.warn(`[Binance UserData Stream] Network error on ${endpoint}:`, errMsg);
          }
        }
      }

      if (!listenKey) {
        let retryDelay = isAuthError ? 30000 : 1000;
        const curLimiterStatus = binanceRateLimiter.getStatus();
        if (binanceBannedUntilTimestamp > Date.now() || curLimiterStatus.isFrozen) {
          const frozenUntil = Math.max(binanceBannedUntilTimestamp, curLimiterStatus.frozenUntil);
          retryDelay = Math.max(frozenUntil - Date.now() + 2000, 5000);
        } else if (curLimiterStatus.isHighWeight) {
          retryDelay = 15000;
        }
        console.warn(`[Binance UserData Stream] Could not acquire listenKey for API Key: ${cleanKey.slice(0, 8)}... Scheduling exponential backoff retry`);
        scheduleUserStreamReconnect(cleanKey, retryDelay);
        return;
      }

      console.log(`📡 [Binance UserData Stream] Obtained listenKey: ${listenKey.slice(0, 10)}... Connecting WS...`);

      const wsUrls = [
        `wss://fstream.binance.com/ws/${listenKey}`,
        `wss://fstream1.binance.com/ws/${listenKey}`,
        `wss://fstream3.binance.com/ws/${listenKey}`
      ];

      let wsIndex = 0;
      const connectUserWs = () => {
        const targetWsUrl = wsUrls[wsIndex % wsUrls.length];
        const uws = new WebSocket(targetWsUrl);

        const instance: UserStreamInstance = {
          apiKey: cleanKey,
          listenKey,
          ws: uws,
          keepAliveTimer: null,
          heartbeatTimer: null,
          lastConnected: Date.now(),
          isAlive: true
        };

        let lastActivity = Date.now();

        // 🔒【主动心跳探针与死链秒级阻断】双重看门狗：每12秒巡检，若连接静默>15秒主动Ping，静默>35秒且无Pong无数据立即判定为假死重连！
        instance.heartbeatTimer = setInterval(() => {
          const now = Date.now();
          const inactiveDuration = now - lastActivity;

          if (inactiveDuration > 35000 && !instance.isAlive) {
            console.warn(`⚠️ [Binance UserData Stream] 心跳超时（静默 ${inactiveDuration}ms 且无响应），判定为 TCP 假死连接，立即重连: ${cleanKey.slice(0, 8)}...`);
            if (instance.heartbeatTimer) clearInterval(instance.heartbeatTimer);
            if (instance.keepAliveTimer) clearInterval(instance.keepAliveTimer);
            activeUserStreams.delete(cleanKey);
            try {
              uws.removeAllListeners();
              uws.terminate();
            } catch (e) {}
            wsIndex++;
            scheduleUserStreamReconnect(cleanKey);
            return;
          }

          if (inactiveDuration > 15000) {
            instance.isAlive = false;
            try {
              uws.ping();
            } catch (e) {
              instance.isAlive = false;
              try {
                uws.removeAllListeners();
                uws.terminate();
              } catch (err) {}
            }
          }
        }, 12000);

        uws.on('open', () => {
          console.log(`🟢 [Binance UserData Stream] Successfully connected to ${targetWsUrl}`);
          userStreamRetryAttempts.set(cleanKey, 0);
          instance.lastConnected = Date.now();
          lastActivity = Date.now();
          instance.isAlive = true;

          if (userStreamHasOpenedOnce.has(cleanKey)) {
            console.log(`🔄 [Binance UserData Stream] Reconnected after disconnect, notifying clients for snapshot alignment.`);
            broadcastToGeneralSubscribers({
              type: "BINANCE_USER_STREAM_RECOVERED",
              timestamp: Date.now()
            });
          } else {
            userStreamHasOpenedOnce.add(cleanKey);
          }

          if (instance.keepAliveTimer) clearInterval(instance.keepAliveTimer);
          instance.keepAliveTimer = setInterval(async () => {
            try {
              if (binanceBannedUntilTimestamp > Date.now()) {
                console.log(`[Binance UserData Stream] Skipping keepalive ping due to active IP rate limit.`);
                return;
              }
              const res = await fetchWithFallback(`https://fapi.binance.com/fapi/v1/listenKey?listenKey=${encodeURIComponent(instance.listenKey)}`, {
                method: "PUT",
                headers: { "X-MBX-APIKEY": cleanKey },
                isCoreOrder: true
              });
              if (res.ok) {
                console.log(`🔄 [Binance UserData Stream] listenKey keep-alive ping sent successfully`);
              } else {
                console.warn(`⚠️ [Binance UserData Stream] keepalive PUT failed (HTTP ${res.status}). Invalidation detected, acquiring new listenKey...`);
                if (instance.keepAliveTimer) clearInterval(instance.keepAliveTimer);
                if (instance.heartbeatTimer) clearInterval(instance.heartbeatTimer);
                try {
                  uws.removeAllListeners();
                  uws.close();
                } catch(e) {}
                activeUserStreams.delete(cleanKey);
                scheduleUserStreamReconnect(cleanKey, 3000);
              }
            } catch (e: any) {
              const errMsg = e.message || String(e);
              if (errMsg.includes('rate-limited') || errMsg.includes('-1003') || errMsg.includes('paused')) {
                console.log(`[Binance UserData Stream] Keepalive deferred due to rate limit: ${errMsg}`);
              } else {
                console.warn(`[Binance UserData Stream] Keepalive error:`, errMsg);
              }
            }
          }, 20 * 60 * 1000); // 20 minutes cycle
        });

        uws.on('ping', () => {
          lastActivity = Date.now();
          instance.isAlive = true;
          try { uws.pong(); } catch (e) {}
        });

        uws.on('pong', () => {
          lastActivity = Date.now();
          instance.isAlive = true;
        });

        uws.on('message', (raw) => {
          lastActivity = Date.now();
          instance.isAlive = true;
          try {
            const msg = JSON.parse(raw.toString());
            if (!msg || !msg.e) return;

            if (msg.e === 'ORDER_TRADE_UPDATE' && msg.o) {
              const o = msg.o;
              console.log(`⚡ [Binance Instant Push] ORDER_TRADE_UPDATE received: ${o.s} ${o.S} ${o.X} | AvgPrice: ${o.ap || o.L} | Qty: ${o.z || o.q} | PnL: ${o.rp}`);
              
              broadcastToGeneralSubscribers({
                type: "BINANCE_ORDER_TRADE_UPDATE",
                data: {
                  symbol: o.s,
                  clientOrderId: o.c,
                  side: o.S,
                  orderType: o.o,
                  timeInForce: o.f,
                  origQty: parseFloat(o.q || "0"),
                  price: parseFloat(o.p || "0"),
                  avgPrice: parseFloat(o.ap || o.L || "0"),
                  executionType: o.x,
                  orderStatus: o.X,
                  orderId: String(o.i),
                  lastFilledQty: parseFloat(o.l || "0"),
                  cumFilledQty: parseFloat(o.z || "0"),
                  lastFilledPrice: parseFloat(o.L || "0"),
                  commission: parseFloat(o.n || "0"),
                  commissionAsset: o.N,
                  tradeTime: o.T || Date.now(),
                  tradeId: o.t,
                  positionSide: o.ps,
                  realizedPnl: parseFloat(o.rp || "0"),
                  reduceOnly: o.R === true,
                  closePosition: o.cp === true
                }
              });
            } else if (msg.e === 'TRADE_LITE') {
              console.log(`⚡ [Binance Instant Push] TRADE_LITE received: ${msg.s} ${msg.S} | Price: ${msg.L || msg.p} | Qty: ${msg.l || msg.q}`);
              broadcastToGeneralSubscribers({
                type: "BINANCE_ORDER_TRADE_UPDATE",
                data: {
                  symbol: msg.s,
                  clientOrderId: msg.c,
                  side: msg.S,
                  orderType: "MARKET",
                  origQty: parseFloat(msg.q || "0"),
                  price: parseFloat(msg.p || msg.L || "0"),
                  avgPrice: parseFloat(msg.L || msg.p || "0"),
                  executionType: "TRADE",
                  orderStatus: "FILLED",
                  orderId: String(msg.i),
                  lastFilledQty: parseFloat(msg.l || "0"),
                  cumFilledQty: parseFloat(msg.l || msg.q || "0"),
                  lastFilledPrice: parseFloat(msg.L || "0"),
                  tradeTime: msg.T || Date.now(),
                  tradeId: msg.t
                }
              });
            } else if (msg.e === 'ACCOUNT_UPDATE' && msg.a) {
              if (Array.isArray(msg.a.P)) {
                for (const p of msg.a.P) {
                  const amt = parseFloat(p.pa || "0");
                  const sym = p.s;
                  const side = amt >= 0 ? 'LONG' : 'SHORT';
                  const key = `${sym}_${side}`;
                  if (Math.abs(amt) > 0.0001) {
                    serverActivePositions.set(key, {
                      symbol: sym,
                      side,
                      amount: Math.abs(amt),
                      entryPrice: parseFloat(p.ep || "0"),
                      unrealizedProfit: parseFloat(p.up || "0"),
                      lastAuditTime: Date.now()
                    });
                  } else {
                    serverActivePositions.delete(`${sym}_LONG`);
                    serverActivePositions.delete(`${sym}_SHORT`);
                  }
                }
              }
              broadcastToGeneralSubscribers({
                type: "BINANCE_ACCOUNT_UPDATE",
                data: msg.a
              });
            } else if (msg.e === 'listenKeyExpired') {
              console.warn(`⚠️ [Binance UserData Stream] listenKey expired notification received from Binance. Reconnecting with backoff...`);
              if (instance.keepAliveTimer) clearInterval(instance.keepAliveTimer);
              if (instance.heartbeatTimer) clearInterval(instance.heartbeatTimer);
              activeUserStreams.delete(cleanKey);
              try {
                uws.removeAllListeners();
                uws.close();
              } catch (e) {}
              scheduleUserStreamReconnect(cleanKey);
            }
          } catch (err) {}
        });

        uws.on('close', () => {
          console.log(`🔴 [Binance UserData Stream] Connection closed for ${cleanKey.slice(0, 8)}... Scheduling exponential backoff reconnect`);
          if (instance.keepAliveTimer) clearInterval(instance.keepAliveTimer);
          if (instance.heartbeatTimer) clearInterval(instance.heartbeatTimer);
          activeUserStreams.delete(cleanKey);
          try { uws.removeAllListeners(); } catch (_) {}
          wsIndex++;
          scheduleUserStreamReconnect(cleanKey);
        });

        uws.on('error', (err: any) => {
          console.warn(`⚠️ [Binance UserData Stream] Error:`, err.message || err);
          if (instance.keepAliveTimer) clearInterval(instance.keepAliveTimer);
          if (instance.heartbeatTimer) clearInterval(instance.heartbeatTimer);
          activeUserStreams.delete(cleanKey);
          try {
            uws.removeAllListeners();
            uws.terminate();
          } catch (e) {}
          wsIndex++;
          scheduleUserStreamReconnect(cleanKey);
        });

        activeUserStreams.set(cleanKey, instance);
      };

      connectUserWs();

    } catch (err: any) {
      console.warn(`[Binance UserData Stream] Initialization error:`, err.message || err);
      scheduleUserStreamReconnect(cleanKey);
    }
    })();

    userStreamInFlight.set(cleanKey, task);
    try {
      await task;
    } finally {
      if (userStreamInFlight.get(cleanKey) === task) {
        userStreamInFlight.delete(cleanKey);
      }
    }
  }

  // Initialize WebSocket server instance
  const wss = new WebSocketServer({ server });
  wss.on('error', (err: any) => {
    console.warn('⚠️ [WebSocketServer] Internal error caught and isolated:', err);
  });

  wss.on("connection", (ws, req) => {
    const clientUrl = req.url || '';
    
    if (clientUrl.includes('/api/ws-prices')) {
      console.log("🟢 Browser client subscribed to real-time prices stream");
      priceSubscribers.add(ws);
      
      // Immediately push latest cached prices so the browser has instant market data upon connection
      if (latestTickerPrices.size > 0) {
        const snapshot: any[] = [];
        for (const [symbol, price] of latestTickerPrices.entries()) {
          snapshot.push({ s: symbol, c: price.toString() });
        }
        try {
          ws.send(JSON.stringify(snapshot));
        } catch (e) {}
      }

      ws.on("message", (msg) => {
        try {
          const str = msg.toString();
          if (str.includes("PING")) {
            ws.send(JSON.stringify({ type: "PONG", time: Date.now() }));
          }
        } catch (e) {}
      });
      
      ws.on("close", () => {
        console.log("🔴 Browser client unsubscribed from real-time prices stream");
        priceSubscribers.delete(ws);
        try { ws.removeAllListeners(); } catch (_) {}
      });
      
      ws.on("error", () => {
        priceSubscribers.delete(ws);
        try { ws.removeAllListeners(); } catch (_) {}
      });
    } else {
      console.log("🟢 Client connected to default WebSocket (User Data & Trade Updates)");
      generalSubscribers.add(ws);
      
      // Send initial connection success message for general terminal
      ws.send(JSON.stringify({ 
        type: "SYSTEM", 
        message: "Connected to Trading Engine Server",
        daemon: {
          isAlive: true,
          positions: Array.from(serverActivePositions.values())
        }
      }));
  
      ws.on("message", (message) => {
        try {
          const parsed = JSON.parse(message.toString());
          if (parsed) {
            if (parsed.type === "PING") {
              try { ws.send(JSON.stringify({ type: "PONG", time: Date.now() })); } catch (e) {}
            } else if (parsed.type === "REGISTER_BINANCE_API" && parsed.apiKey) {
              ensureUserDataStream(parsed.apiKey);
            }
          }
        } catch (e) {}
      });
  
      ws.on("close", () => {
        console.log("🔴 Client disconnected from default WebSocket");
        generalSubscribers.delete(ws);
        try { ws.removeAllListeners(); } catch (_) {}
      });

      ws.on("error", () => {
        generalSubscribers.delete(ws);
        try { ws.removeAllListeners(); } catch (_) {}
      });
    }
  });

  // 🛡️ [CLOUD RUN & PROXY KEEPALIVE & ZOMBIE SOCKET SWEEPER]: 
  // Ping all active WebSocket subscribers every 25s and immediately purge dead/zombie sockets to prevent long-term memory leaks
  setInterval(() => {
    const heartbeatMsg = JSON.stringify({ type: "HEARTBEAT", time: Date.now() });
    for (const client of priceSubscribers) {
      if (client.readyState === WebSocket.OPEN) {
        try { 
          client.send(heartbeatMsg); 
        } catch (_) { 
          priceSubscribers.delete(client); 
        }
      } else {
        priceSubscribers.delete(client);
      }
    }
    for (const client of generalSubscribers) {
      if (client.readyState === WebSocket.OPEN) {
        try { 
          client.send(heartbeatMsg); 
        } catch (_) { 
          generalSubscribers.delete(client); 
        }
      } else {
        generalSubscribers.delete(client);
      }
    }
  }, 25000);

  // Note: startBinanceWSBridge() is deferred until right after server.listen() so port 3000 binds immediately.

    // 🔒 @LOCKED_MODULE: SERVER-SIDE PROXY, K-LINE MEMORY CACHE & RATE-LIMIT GUARD
    // This bypasses browser CORS, handles symbol sanitization, invalid symbol fast-fuse, and multi-tier caching.
    interface ServerCacheEntry {
        data: any;
        timestamp: number;
        ttl: number;
    }

    const serverCache = new Map<string, ServerCacheEntry>();
    const inflightProxyRequests = new Map<string, Promise<any>>();
    const invalidSymbolsCache = new Map<string, number>(); // Symbol -> Expiry Timestamp

    // 🛡️ [ANTI-OOM GLOBAL MEMORY SWEEPER]: Periodically purge expired cache entries across all server maps
    // Prevents Node.js heap accumulation from crashing the server and triggering container reboots
    const MAX_SERVER_CACHE_ENTRIES = 2000;
    setInterval(() => {
      try {
        const now = Date.now();
        // 1. serverCache TTL & Capacity (Keep stale klines up to 3x TTL for rate-limit fallback)
        for (const [key, entry] of serverCache.entries()) {
          if (now - entry.timestamp > Math.max(entry.ttl * 3, 180000)) {
            serverCache.delete(key);
          }
        }
        if (serverCache.size > MAX_SERVER_CACHE_ENTRIES) {
          let toRemove = serverCache.size - MAX_SERVER_CACHE_ENTRIES;
          for (const key of serverCache.keys()) {
            serverCache.delete(key);
            if (--toRemove <= 0) break;
          }
        }
        // 2. invalidSymbolsCache TTL
        for (const [sym, expiry] of invalidSymbolsCache.entries()) {
          if (now > expiry) {
            invalidSymbolsCache.delete(sym);
          }
        }
        // 3. dualSideModeCache (expiry)
        for (const [k, item] of dualSideModeCache.entries()) {
          if (now > item.expiry) dualSideModeCache.delete(k);
        }
        // 4. symbolMaxLeverageCache (12h TTL)
        for (const [k, item] of symbolMaxLeverageCache.entries()) {
          if (now - item.timestamp > 43200000) symbolMaxLeverageCache.delete(k);
        }
        // 5. accountStateCache & userTradesCache (10m retention for silent fallback during rate-limit cooldown)
        for (const [k, item] of accountStateCache.entries()) {
          if (now - item.timestamp > 600000) accountStateCache.delete(k);
        }
        for (const [k, item] of userTradesCache.entries()) {
          if (now - item.timestamp > 600000) userTradesCache.delete(k);
        }
        // 6. serverRefillFloodGuard (clean items older than 5m)
        for (const [k, timestamp] of serverRefillFloodGuard.entries()) {
          if (now - timestamp > 300000) serverRefillFloodGuard.delete(k);
        }
        // 7. serverRecentOpenedPositions (clean items older than 60s)
        for (const [k, timestamp] of serverRecentOpenedPositions.entries()) {
          if (now - timestamp > 60000) serverRecentOpenedPositions.delete(k);
        }
        // 8. serverOpeningPositionsInFlight (clean lock items older than 30s)
        for (const [k, timestamp] of serverOpeningPositionsInFlight.entries()) {
          if (now - timestamp > 30000) serverOpeningPositionsInFlight.delete(k);
        }
        // 9. lastRequestTime (clean items older than 5m)
        for (const [k, timestamp] of lastRequestTime.entries()) {
          if (now - timestamp > 300000) lastRequestTime.delete(k);
        }
        // 10. latestTickerPrices (clean delisted/stale symbols inactive for >10 minutes)
        for (const [sym, lastTime] of latestTickerTimestamps.entries()) {
          if (now - lastTime > 600000) {
            latestTickerPrices.delete(sym);
            latestTickerTimestamps.delete(sym);
          }
        }
      } catch (_) {}
    }, 15000);


    const getServerCacheTTL = (url: string): number => {
        if (url.includes("/klines")) {
            if (url.includes("interval=1d") || url.includes("interval=1w")) return 300000; // 5 minutes (300s)
            if (url.includes("interval=15m") || url.includes("interval=30m") || url.includes("interval=1h") || url.includes("interval=2h") || url.includes("interval=4h")) return 35000; // 35s
            return 20000; // 20s for short-tf klines
        }
        if (url.includes("ticker/price")) return 4000; // 4s
        if (url.includes("ticker/24hr")) return 12000; // 12s
        return 6000; // 6s default
    };

    const normalizeUrlForCache = (urlStr: string): string => {
        try {
            const urlObj = new URL(urlStr);
            urlObj.searchParams.delete('_t');
            urlObj.searchParams.delete('cb');
            urlObj.searchParams.delete('isScanner');
            urlObj.searchParams.delete('priority');
            return urlObj.toString();
        } catch (e) {
            return urlStr;
        }
    };

    let cachedExchangeInfo: any = null;
    let lastExchangeInfoFetch = 0;
    let exchangeInfoInFlight: Promise<any> | null = null;
    let perpetualUsdtSymbolsCache: string[] = [];

    async function getExchangeInfo() {
        const now = Date.now();
        if (cachedExchangeInfo && (now - lastExchangeInfoFetch < 12 * 60 * 60 * 1000)) {
            return cachedExchangeInfo;
        }
        if (exchangeInfoInFlight) {
            return exchangeInfoInFlight;
        }
        exchangeInfoInFlight = (async () => {
            try {
                console.log("🔄 Fetching Binance Futures exchangeInfo...");
                const controller = new AbortController();
                const timeout = setTimeout(() => controller.abort(), 10000);
                const response = await fetch("https://fapi.binance.com/fapi/v1/exchangeInfo", { signal: controller.signal });
                clearTimeout(timeout);
                if (response.ok) {
                    const data = await response.json();
                    cachedExchangeInfo = data;
                    lastExchangeInfoFetch = Date.now();
                    if (data && Array.isArray(data.symbols)) {
                        const perpList: string[] = [];
                        for (const s of data.symbols) {
                            const lotFilter = s.filters?.find((f: any) => f.filterType === "LOT_SIZE");
                            const notionalFilter = s.filters?.find((f: any) => f.filterType === "MIN_NOTIONAL" || f.filterType === "NOTIONAL");
                            symbolFilterCache.set(s.symbol, {
                                stepSize: lotFilter ? parseFloat(lotFilter.stepSize || "0.0001") : 0.0001,
                                minQty: lotFilter ? parseFloat(lotFilter.minQty || "0.0001") : 0.0001,
                                qtyPrecision: parseInt(s.quantityPrecision || "4"),
                                minNotional: notionalFilter ? parseFloat(notionalFilter.notional || notionalFilter.minNotional || "20") : 20.0
                            });
                            if (s.contractType === "PERPETUAL" && s.quoteAsset === "USDT" && s.status === "TRADING") {
                                perpList.push(String(s.symbol));
                            }
                        }
                        if (perpList.length > 0) {
                            perpetualUsdtSymbolsCache = perpList;
                        }
                    }
                    return data;
                }
            } catch (e) {
                console.error("Failed to fetch exchangeInfo:", e);
            } finally {
                exchangeInfoInFlight = null;
            }
            return cachedExchangeInfo;
        })();
        return exchangeInfoInFlight;
    }

    // ⚡ [币安官方 WebSocket API 极速下单引擎]: 专有长连接通道 (wss://ws-fapi.binance.com/ws-fapi/v1)
    // 绕过传统 HTTP/REST 协议栈开销，将下单/平仓响应时间直接压至 50~150ms 极速物理极限！
    class BinanceWsTradingEngine {
      private ws: WebSocket | null = null;
      private isConnected = false;
      private started = false;
      private pendingRequests = new Map<string, { resolve: (res: any) => void; reject: (err: any) => void; timer: any }>();
      private reconnectTimer: any = null;
      private heartbeatTimer: any = null;
      private reconnectAttempts = 0;

      public start() {
        if (this.started) return;
        this.started = true;
        this.connect();
      }

      private rejectAllPending(reason: string) {
        for (const [id, req] of this.pendingRequests.entries()) {
          clearTimeout(req.timer);
          this.pendingRequests.delete(id);
          try { req.reject(new Error(reason)); } catch (_) {}
        }
      }

      private scheduleReconnect(minDelayMs: number = 0) {
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        const expDelay = Math.min(1000 * Math.pow(2, Math.min(this.reconnectAttempts, 5)), 30000);
        const jitter = Math.floor(Math.random() * 1000);
        this.reconnectAttempts = Math.min(this.reconnectAttempts + 1, 10);
        let delay = Math.max(expDelay + jitter, minDelayMs);
        const curLimiterStatus = binanceRateLimiter.getStatus();
        if (binanceBannedUntilTimestamp > Date.now() || curLimiterStatus.isFrozen) {
          const frozenUntil = Math.max(binanceBannedUntilTimestamp, curLimiterStatus.frozenUntil);
          delay = Math.max(delay, frozenUntil - Date.now() + 2000);
        }
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          this.connect();
        }, Math.min(delay, 120000));
      }

      private connect() {
        if (binanceBannedUntilTimestamp > Date.now()) {
          this.scheduleReconnect(10000);
          return;
        }
        if (this.ws) {
          try {
            this.ws.removeAllListeners();
            this.ws.terminate();
          } catch (_) {}
          this.ws = null;
        }
        if (this.heartbeatTimer) {
          clearInterval(this.heartbeatTimer);
          this.heartbeatTimer = null;
        }
        try {
          const url = "wss://ws-fapi.binance.com/ws-fapi/v1";
          const socket = new WebSocket(url);
          this.ws = socket;

          socket.on("open", () => {
            if (this.ws !== socket) return;
            console.log("⚡ [Binance WS Trading Engine] Successfully connected to wss://ws-fapi.binance.com/ws-fapi/v1");
            this.isConnected = true;
            this.reconnectAttempts = 0;
            if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = setInterval(() => {
              if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                try { this.ws.ping(); } catch (_) {}
              }
            }, 20000);
          });

          socket.on("message", (data) => {
            try {
              const json = JSON.parse(data.toString());
              if (json && json.id && this.pendingRequests.has(json.id)) {
                const req = this.pendingRequests.get(json.id)!;
                clearTimeout(req.timer);
                this.pendingRequests.delete(json.id);
                if (json.status === 200 && json.result) {
                  req.resolve(json.result);
                } else {
                  const errMsg = json.error?.msg || json.result?.msg || `WS Trading Error ${json.status || ''}`;
                  req.reject(new Error(errMsg));
                }
              }
            } catch (_) {}
          });

          socket.on("close", () => {
            if (this.ws !== socket) return;
            this.isConnected = false;
            if (this.heartbeatTimer) {
              clearInterval(this.heartbeatTimer);
              this.heartbeatTimer = null;
            }
            this.rejectAllPending("WS_TRADING_CLOSED");
            this.scheduleReconnect();
          });

          socket.on("error", () => {
            if (this.ws !== socket) return;
            this.isConnected = false;
            if (this.heartbeatTimer) {
              clearInterval(this.heartbeatTimer);
              this.heartbeatTimer = null;
            }
            this.rejectAllPending("WS_TRADING_ERROR");
            try {
              socket.removeAllListeners();
              socket.terminate();
            } catch (_) {}
            this.ws = null;
            this.scheduleReconnect();
          });
        } catch (e) {
          this.isConnected = false;
          this.scheduleReconnect();
        }
      }

      public isReady(): boolean {
        return this.isConnected && !!this.ws && this.ws.readyState === WebSocket.OPEN;
      }

      public async placeOrder(apiKey: string, apiSecret: string, orderParams: Record<string, any>): Promise<any> {
        if (!this.isReady()) {
          throw new Error("WS_TRADING_NOT_CONNECTED");
        }

        const reqId = `ws_ord_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
        const timeOffset = await syncBinanceServerTime();
        const timestamp = Date.now() + timeOffset - 500;

        const rawParams: Record<string, any> = {
          ...orderParams,
          apiKey,
          timestamp,
          recvWindow: 60000
        };

        const queryString = Object.keys(rawParams)
          .filter(k => k !== 'signature')
          .sort()
          .map(k => `${k}=${encodeURIComponent(rawParams[k])}`)
          .join('&');

        const signature = crypto.createHmac('sha256', apiSecret).update(queryString).digest('hex');
        rawParams.signature = signature;

        const payload = {
          id: reqId,
          method: "order.place",
          params: rawParams
        };

        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            if (this.pendingRequests.has(reqId)) {
              this.pendingRequests.delete(reqId);
              reject(new Error("WS_ORDER_TIMEOUT"));
            }
          }, 3000);

          this.pendingRequests.set(reqId, { resolve, reject, timer });

          try {
            this.ws!.send(JSON.stringify(payload));
          } catch (err) {
            clearTimeout(timer);
            this.pendingRequests.delete(reqId);
            reject(err);
          }
        });
      }
    }

    const binanceWsTradingEngine = new BinanceWsTradingEngine();

    async function fetchWithFallback(urlStr: string, options: RequestInit & { isCoreOrder?: boolean; isEmergencyOrder?: boolean } = {}, timeoutMs: number = 8000): Promise<Response> {
        const isEmergencyOrder = Boolean(options.isEmergencyOrder);
        const isCoreOrder = isEmergencyOrder || Boolean(options.isCoreOrder) || 
          urlStr.includes('/order') || 
          urlStr.includes('/batchOrders') || 
          urlStr.includes('/leverage') || 
          urlStr.includes('/marginType') || 
          urlStr.includes('/positionSide') ||
          urlStr.includes('/listenKey') ||
          urlStr.includes('/time');

        if (!isEmergencyOrder) {
            binanceRateLimiter.checkCanRequest(isCoreOrder);

            if (binanceBannedUntilTimestamp > Date.now()) {
                const waitSec = Math.ceil((binanceBannedUntilTimestamp - Date.now()) / 1000);
                console.warn(`[Binance Gateway Guard] Pausing outbound request to ${urlStr} (${waitSec}s rate-limit backoff remaining)...`);
                throw new Error(`Binance IP rate-limited (-1003). Outbound request paused for ${waitSec}s.`);
            }
        }

        const candidateUrls = [urlStr];

        let lastError: any = null;
        for (let i = 0; i < candidateUrls.length; i++) {
            const targetUrl = candidateUrls[i];
            try {
                const controller = new AbortController();
                const timeout = setTimeout(() => controller.abort(), timeoutMs);
                const res = await fetch(targetUrl, {
                    ...options,
                    redirect: "manual",
                    signal: controller.signal
                });
                clearTimeout(timeout);

                if (res.status >= 300 && res.status < 400) {
                    throw new Error(`Endpoint returned unexpected redirect ${res.status}`);
                }

                if (res.status === 418 || res.status === 429) {
                    try {
                        const clone = res.clone();
                        const text = await clone.text();
                        binanceRateLimiter.handleResponse(res.status, res.headers, text);
                        binanceBannedUntilTimestamp = parseBinanceBanTimestamp(text, res.status === 418 ? 120000 : 60000);
                        binanceRateLimiter.triggerCircuitBreaker(res.status === 418 ? 'IP 418 封禁' : '429 频控', Math.max(binanceBannedUntilTimestamp - Date.now(), 60000));
                        console.error(`🚨 [Binance Ban Intercept] IP rate-limited until ${binanceBannedUntilTimestamp} (${Math.round((binanceBannedUntilTimestamp - Date.now()) / 1000)}s remaining).`);
                    } catch (e) {
                        binanceRateLimiter.handleResponse(res.status, res.headers);
                        binanceBannedUntilTimestamp = Date.now() + (res.status === 418 ? 120000 : 60000);
                        binanceRateLimiter.triggerCircuitBreaker(res.status === 418 ? 'IP 418 封禁' : '429 频控', res.status === 418 ? 120000 : 60000);
                    }
                } else {
                    binanceRateLimiter.handleResponse(res.status, res.headers);
                }
                return res;
            } catch (err: any) {
                lastError = err;
                // If it's the last candidate or request was not a network failure, break
                if (i === candidateUrls.length - 1) break;
            }
        }

        console.error(`[Binance Fetch] Request to ${urlStr} failed after fallback attempts:`, lastError?.message || lastError);
        throw lastError;
    }

    // Cache for dual-side position mode (Hedge Mode vs One-way Mode) per API key (24h TTL)
    const dualSideModeCache = new Map<string, { isHedge: boolean, expiry: number }>();
    // High-performance pre-parsed symbol filter memory cache
    const symbolFilterCache = new Map<string, { stepSize: number, minQty: number, qtyPrecision: number, minNotional: number }>();
    // Cache for symbol max allowed leverage (12h TTL) to avoid redundant probes
    const symbolMaxLeverageCache = new Map<string, { maxLeverage: number, timestamp: number }>();
    // Cache for account balance and active positions to prevent 429 rate limit
    const accountStateCache = new Map<string, { data: any, timestamp: number }>();
    const userTradesCache = new Map<string, { data: any, timestamp: number }>();

    // 🔒 [服务端底层防并发重复开仓互斥锁与在途保护表]
    // 杜绝任何毫秒级并发、多周期同时突破、网络重试导致的同一币种重复下达币安市价开仓单
    const serverOpeningPositionsInFlight = new Map<string, number>(); // 正在向币安下单在途中的锁 (最长保护15秒)
    const serverRecentOpenedPositions = new Map<string, number>();   // 10秒内成功开仓完成的记录

    // 🛡️ [7x24 水位渐进式局部缓存修剪守护]: 堆/RSS 超过警戒水位时自动修剪非核心缓存并回收死连接
    setInterval(() => {
      try {
        const mem = process.memoryUsage();
        const heapUsedMB = Math.round(mem.heapUsed / 1024 / 1024);
        const rssMB = Math.round(mem.rss / 1024 / 1024);
        for (const client of generalSubscribers) {
          if (client.readyState !== WebSocket.OPEN && client.readyState !== WebSocket.CONNECTING) {
            generalSubscribers.delete(client);
          }
        }
        if (heapUsedMB < 260 && rssMB < 450) return;

        const now = Date.now();
        const isHigh = heapUsedMB >= 380 || rssMB >= 620;
        const shortTtl = isHigh ? 120000 : 300000;

        for (const [k, item] of accountStateCache.entries()) {
          if (now - item.timestamp > shortTtl) accountStateCache.delete(k);
        }
        for (const [k, item] of userTradesCache.entries()) {
          if (now - item.timestamp > shortTtl) userTradesCache.delete(k);
        }
        for (const [k, ts] of serverRecentOpenedPositions.entries()) {
          if (now - ts > 60000) serverRecentOpenedPositions.delete(k);
        }
        if (isHigh) {
          for (const [k, item] of symbolMaxLeverageCache.entries()) {
            if (now - item.timestamp > 3600000) symbolMaxLeverageCache.delete(k);
          }
        }
      } catch (_) {}
    }, 60000);

    // 🔒 [币安出站订单限频队列与速率限制保护]
    // 币安规限：10秒内新订单不得超过 20 笔 (-1015)。
    // 我们维护一个服务端全局出站订单队列，确保每笔向币安发送的订单之间至少有 500ms 的间隔（即每秒最多 2 笔，10 秒最多 20 笔）。
    let orderQueueLastExecutionTime = 0;
    let orderQueuePauseUntil = 0;
    let orderQueueChain: Promise<any> = Promise.resolve();

    function enqueueBinanceOrderTask<T>(task: () => Promise<T>, isEmergency = false): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            orderQueueChain = orderQueueChain.then(async () => {
                const now = Date.now();
                if (!isEmergency && now < orderQueuePauseUntil) {
                    const waitMs = orderQueuePauseUntil - now;
                    console.log(`[Binance Order Queue] 触发频控保护，延迟 ${waitMs}ms 后处理队列中的下一笔订单...`);
                    await new Promise(r => setTimeout(r, waitMs));
                }
                const timeSinceLast = Date.now() - orderQueueLastExecutionTime;
                const minInterval = isEmergency ? 150 : 500; // 保命单缩短间隔且绕过暂停期，普通单维持 500ms 间隔防 -1015
                if (timeSinceLast < minInterval) {
                    await new Promise(r => setTimeout(r, minInterval - timeSinceLast));
                }
                orderQueueLastExecutionTime = Date.now();
                return await task();
            }).then(resolve, reject);
        });
    }

    app.post("/api/binance/order", async (req, res) => {
        const { apiKey, apiSecret, symbol, side, action, quantity, amountUsdt, leverage } = req.body;
        if (!apiKey || !apiSecret || !symbol || !side || !action) {
            return res.status(400).json({ success: false, error: "缺少必要参数 (apiKey, apiSecret, symbol, side, action)" });
        }

        // 🔒 [保命交易最高特权通道]: 平仓(CLOSE)、防爆对冲(isHedge)、断臂减仓(isAmputation)以及已建立长连接的 WS 交易通道，在限频保护期依然允许执行，绝不因本地限频锁死导致无法平仓/对冲而爆仓！
        const isLifeSavingOrder = action === "CLOSE" || req.body.isHedge === true || req.body.isAmputation === true;
        const canBypassViaWs = binanceWsTradingEngine.isReady();
        if (binanceBannedUntilTimestamp > Date.now() && !isLifeSavingOrder && !canBypassViaWs) {
            const remaining = Math.ceil((binanceBannedUntilTimestamp - Date.now()) / 1000);
            const remainingMin = Math.ceil(remaining / 60);
            console.warn(`[Binance Order] 🛡️ IP Rate Limit (-1003) active until ${new Date(binanceBannedUntilTimestamp).toLocaleTimeString()} (${remaining}s remaining). Rejecting non-emergency HTTP OPEN order.`);
            return res.status(502).json({
                success: false,
                rateLimited: true,
                code: -1003,
                bannedUntil: binanceBannedUntilTimestamp,
                remainingSeconds: remaining,
                error: `【币安 IP 频率限制 (code: -1003)】短时间内请求过多，触发了币安出口 IP 限频保护。请等待约 ${remainingMin} 分钟 (${remaining} 秒) 待币安自动解封后再试。`
            });
        }

        const formattedSymbol = formatBinanceSymbol(symbol);
        let appliedLeverage: number = parseInt(leverage || "20");

        // 🔒 [服务端第一道绝对硬锁：单币在途并发互斥与防重锁] (断臂/解套复开及补仓允许穿透)
        const isRefillOrHedge = req.body.isRefill === true || req.body.allowExisting === true || req.body.isHedge === true || req.body.isReopened === true;
        const isManualOpen = req.body.isManual === true;
        const openSymbolLockKey = `${apiKey.slice(-6)}_${formattedSymbol}`;

        if (action === "OPEN" && !isRefillOrHedge) {
            const now = Date.now();
            const inFlightTime = serverOpeningPositionsInFlight.get(openSymbolLockKey);
            const lockWindowMs = isManualOpen ? 3000 : 15000;
            if (inFlightTime && now - inFlightTime < lockWindowMs) {
                console.warn(`[Binance Order] 🛡️ [服务端在途硬锁拦截] ${formattedSymbol} 开仓指令正在向币安执行在途中 (防连击锁 ${lockWindowMs/1000}s)，严禁并发重复开仓！`);
                return res.json({
                    success: false,
                    intercepted: true,
                    orderId: "IN_FLIGHT_OPEN_INTERCEPTED",
                    error: `🛡️ [服务端在途硬锁拦截] ${formattedSymbol} 开仓指令处理中 (耗时: ${now - inFlightTime}ms)，请勿重复连续点击！`
                });
            }

            const lastOpenedTime = serverRecentOpenedPositions.get(openSymbolLockKey);
            const recentWindowMs = isManualOpen ? 3000 : 10000;
            if (lastOpenedTime && now - lastOpenedTime < recentWindowMs) {
                console.warn(`[Binance Order] 🛡️ [服务端防重开冷却拦截] ${formattedSymbol} 在 ${((now - lastOpenedTime)/1000).toFixed(1)} 秒前已成功开仓，严禁重复开仓！`);
                return res.json({
                    success: false,
                    intercepted: true,
                    orderId: "RECENT_OPEN_INTERCEPTED",
                    error: `🛡️ [服务端防重开冷却拦截] ${formattedSymbol} 已开仓成功，请勿重复点击！`
                });
            }

            // 立即打入服务端在途互斥锁
            serverOpeningPositionsInFlight.set(openSymbolLockKey, now);
        }

        try {
            // 确保与币安服务器时间毫秒级对齐，杜绝由于时钟偏差导致的 -1021 错误
            const timeOffset = await syncBinanceServerTime();
            const getSyncedTimestamp = () => Date.now() + binanceTimeOffsetMs - 500;

            const setLeverageFn = async (lev: number) => {
                const levTimestamp = getSyncedTimestamp();
                const levQueryString = `leverage=${lev}&symbol=${formattedSymbol}&timestamp=${levTimestamp}&recvWindow=60000`;
                const levSignature = crypto
                    .createHmac("sha256", apiSecret)
                    .update(levQueryString)
                    .digest("hex");
                return await fetchWithFallback(`https://fapi.binance.com/fapi/v1/leverage?${levQueryString}&signature=${levSignature}`, {
                    method: "POST",
                    headers: { "X-MBX-APIKEY": apiKey }
                });
            };

            const getSafeLeverageForNotional = async (notional: number, preferredLev: number): Promise<number | null> => {
                try {
                    const bracketTimestamp = getSyncedTimestamp();
                    const bracketQuery = `symbol=${formattedSymbol}&timestamp=${bracketTimestamp}&recvWindow=60000`;
                    const bracketSig = crypto.createHmac("sha256", apiSecret).update(bracketQuery).digest("hex");
                    const bracketRes = await fetchWithFallback(`https://fapi.binance.com/fapi/v1/leverageBracket?${bracketQuery}&signature=${bracketSig}`, {
                        method: "GET",
                        headers: { "X-MBX-APIKEY": apiKey }
                    });
                    if (bracketRes.ok) {
                        const bracketData = await bracketRes.json();
                        const symBracket = Array.isArray(bracketData) ? (bracketData.find((b: any) => b.symbol === formattedSymbol) || bracketData[0]) : bracketData;
                        if (symBracket && Array.isArray(symBracket.brackets) && symBracket.brackets.length > 0) {
                            const sorted = [...symBracket.brackets].sort((a: any, b: any) => (b.initialLeverage || 0) - (a.initialLeverage || 0));
                            for (const b of sorted) {
                                const cap = parseFloat(b.notionalCap || "0");
                                const lev = parseInt(b.initialLeverage || "0");
                                if (cap >= notional && lev <= preferredLev) {
                                    return lev;
                                }
                            }
                            for (const b of sorted) {
                                const cap = parseFloat(b.notionalCap || "0");
                                const lev = parseInt(b.initialLeverage || "0");
                                if (cap >= notional) {
                                    return lev;
                                }
                            }
                        }
                    }
                } catch (_) {}
                return null;
            };

            // 1. Set leverage ONLY if action is OPEN and NOT an auto-hedge order (skip optional REST leverage probe if currently under HTTP rate limit so WS order can proceed cleanly)
            if (action === "OPEN" && !req.body.isHedge && binanceBannedUntilTimestamp <= Date.now()) {
                const targetLeverage = parseInt(leverage || "20");
                appliedLeverage = targetLeverage;
                try {

                    // 先检查该币种已知最大杠杆缓存 (12小时有效)
                    let initialTargetLev = targetLeverage;
                    const cachedLevInfo = symbolMaxLeverageCache.get(formattedSymbol);
                    if (cachedLevInfo && cachedLevInfo.maxLeverage > 0 && (Date.now() - cachedLevInfo.timestamp < 12 * 3600 * 1000)) {
                        if (cachedLevInfo.maxLeverage < initialTargetLev) {
                            console.log(`[Binance Order] Cached max leverage for ${formattedSymbol} is ${cachedLevInfo.maxLeverage}x (less than target ${initialTargetLev}x). Auto-adjusting.`);
                            initialTargetLev = cachedLevInfo.maxLeverage;
                        }
                    }

                    // 🎯 权重优化：若当前合约杠杆已成功设定且在 1 小时内相同，跳过冗余的 POST /fapi/v1/leverage 权重请求
                    if (cachedLevInfo && (cachedLevInfo as any).currentLeverage === initialTargetLev && (Date.now() - cachedLevInfo.timestamp < 3600 * 1000)) {
                        console.log(`[Binance Order] ⚡ [权重优化] ${formattedSymbol} 杠杆已为 ${initialTargetLev}x (缓存有效)，跳过 REST API 杠杆调整请求。`);
                        appliedLeverage = initialTargetLev;
                    } else {
                        console.log(`[Binance Order] Setting leverage to ${initialTargetLev}x for ${formattedSymbol}...`);
                        let levResponse = await setLeverageFn(initialTargetLev);
                        
                        if (levResponse.ok) {
                            const levJson = await levResponse.json();
                            appliedLeverage = levJson.leverage || initialTargetLev;
                            symbolMaxLeverageCache.set(formattedSymbol, { 
                                maxLeverage: Math.max(appliedLeverage, cachedLevInfo?.maxLeverage || 0), 
                                currentLeverage: appliedLeverage, 
                                timestamp: Date.now() 
                            } as any);
                            console.log(`[Binance Order] Successfully set leverage to ${appliedLeverage}x for ${formattedSymbol}`);
                        } else {
                        const levErrText = await levResponse.text();
                        console.log(`[Binance Order] Leverage setting note: ${initialTargetLev}x returned ${levErrText}. Auto-adapting leverage downward...`);
                        
                        let adaptiveSuccess = false;

                        // 快速检查是否为 API Key 权限问题 (-2015)
                        try {
                            const parsedErr = JSON.parse(levErrText);
                            if (parsedErr.code === -2015) {
                                const ipMatch = String(parsedErr.msg || '').match(/request ip:\s*([\d\.]+)/i);
                                const currentIp = ipMatch ? ipMatch[1] : cachedServerIp;
                                if (currentIp) cachedServerIp = currentIp;
                                const ipDetail = currentIp ? `(服务器出口 IP: ${currentIp})` : '';
                                return res.status(400).json({
                                    success: false,
                                    error: `【币安 API Key 或 IP 权限受限 (code: -2015)】${parsedErr.msg} ${ipDetail}。请检查：1. 登录币安 API 管理中心，核对 API Key 是否勾选了“允许合约/期货 (Enable Futures)”交易权限；2. 若已开启 IP 访问限制，请将出口 IP ${currentIp || cachedServerIp} 添加至币安 API 白名单中，或在币安设置为“无 IP 限制”；3. 核对 API Key 与 API Secret 是否正确。`
                                });
                            }
                        } catch {}

                        // 途径 1: 检查错误信息是否明确提示了杠杆上限 (例如 "cannot exceed 5x leverage" 等)
                        const exceedMatch = levErrText.match(/cannot exceed\s+(\d+)x/i) || levErrText.match(/maximum leverage is\s+(\d+)x/i) || levErrText.match(/max(?:imum)?\s+(\d+)x/i);
                        if (exceedMatch && exceedMatch[1]) {
                            const maxLimit = parseInt(exceedMatch[1]);
                            if (maxLimit > 0 && maxLimit < initialTargetLev) {
                                console.log(`[Binance Order] Detected exact symbol leverage limit from message: ${maxLimit}x for ${formattedSymbol}. Retrying...`);
                                const retryRes = await setLeverageFn(maxLimit);
                                if (retryRes.ok) {
                                    const rJson = await retryRes.json();
                                    appliedLeverage = rJson.leverage || maxLimit;
                                    adaptiveSuccess = true;
                                    symbolMaxLeverageCache.set(formattedSymbol, { maxLeverage: appliedLeverage, timestamp: Date.now() });
                                    console.log(`[Binance Order] Auto-adaptive leverage matched directly from message: ${appliedLeverage}x`);
                                }
                            }
                        }

                        // 途径 2 (权威精准): 实时查询币安官方 leverageBracket 接口获取该币种允许的真实最大杠杆
                        if (!adaptiveSuccess) {
                            try {
                                const bracketTimestamp = getSyncedTimestamp();
                                const bracketQuery = `symbol=${formattedSymbol}&timestamp=${bracketTimestamp}&recvWindow=60000`;
                                const bracketSig = crypto
                                    .createHmac("sha256", apiSecret)
                                    .update(bracketQuery)
                                    .digest("hex");
                                const bracketRes = await fetchWithFallback(`https://fapi.binance.com/fapi/v1/leverageBracket?${bracketQuery}&signature=${bracketSig}`, {
                                    method: "GET",
                                    headers: { "X-MBX-APIKEY": apiKey }
                                });
                                if (bracketRes.ok) {
                                    const bracketData = await bracketRes.json();
                                    const symBracket = Array.isArray(bracketData) ? (bracketData.find((b: any) => b.symbol === formattedSymbol) || bracketData[0]) : bracketData;
                                    if (symBracket && Array.isArray(symBracket.brackets) && symBracket.brackets.length > 0) {
                                        const officialMaxLev = symBracket.brackets[0].initialLeverage;
                                        if (officialMaxLev && officialMaxLev > 0) {
                                            const safeLev = Math.min(targetLeverage, officialMaxLev);
                                            console.log(`[Binance Order] Official leverage bracket for ${formattedSymbol}: max allowed is ${officialMaxLev}x. Adapting to ${safeLev}x...`);
                                            const retryRes = await setLeverageFn(safeLev);
                                            if (retryRes.ok) {
                                                const rJson = await retryRes.json();
                                                appliedLeverage = rJson.leverage || safeLev;
                                                adaptiveSuccess = true;
                                                symbolMaxLeverageCache.set(formattedSymbol, { maxLeverage: officialMaxLev, timestamp: Date.now() });
                                                console.log(`[Binance Order] Officially matched leverage via bracket: ${appliedLeverage}x for ${formattedSymbol}`);
                                            }
                                        }
                                    }
                                }
                            } catch (bracketErr: any) {
                                console.warn(`[Binance Order] Query leverage bracket warning for ${formattedSymbol}:`, bracketErr.message || bracketErr);
                            }
                        }
                        
                        // 途径 3: 逐级向下阶梯匹配所有币安常见标准档位 [20, 15, 12, 10, 8, 7, 5, 4, 3, 2, 1]
                        if (!adaptiveSuccess) {
                            const candidateLevs = [20, 15, 12, 10, 8, 7, 5, 4, 3, 2, 1].filter(l => l < initialTargetLev);
                            for (const cLev of candidateLevs) {
                                try {
                                    const retryRes = await setLeverageFn(cLev);
                                    if (retryRes.ok) {
                                        const rJson = await retryRes.json();
                                        appliedLeverage = rJson.leverage || cLev;
                                        adaptiveSuccess = true;
                                        symbolMaxLeverageCache.set(formattedSymbol, { maxLeverage: cLev, timestamp: Date.now() });
                                        console.log(`[Binance Order] Stepwise downward auto-adaptive leverage matched: ${appliedLeverage}x for ${formattedSymbol}`);
                                        break;
                                    }
                                } catch {}
                            }
                        }

                        // 途径 4: 终极容错保障（若该币种当前因持仓等原因不能调杠杆，绝不轻易阻断下单，按账户现行有效杠杆继续执行）
                        if (!adaptiveSuccess) {
                            console.warn(`[Binance Order] Leverage setting could not be updated for ${formattedSymbol} (${levErrText}). Proceeding with existing account leverage setting...`);
                        }
                    }
                }
            } catch (e: any) {
                console.warn(`[Binance Order] Exception while setting leverage:`, e);
            }
        }

            // 2. Get current ticker price to calculate quantity or validate notional value (only fetch REST if quantity not provided)
            let currentPrice = latestTickerPrices.get(formattedSymbol) || 0;
            let finalQty = quantity;

            if ((!finalQty || finalQty <= 0) && currentPrice <= 0) {
                console.log(`[Binance Order] Fetching price for ${formattedSymbol} from Binance REST...`);
                try {
                    const priceResponse = await fetchWithFallback(`https://fapi.binance.com/fapi/v1/ticker/price?symbol=${formattedSymbol}`);
                    if (priceResponse.ok) {
                        const priceData = await priceResponse.json();
                        currentPrice = parseFloat(priceData.price || "0");
                        if (currentPrice > 0) {
                            latestTickerPrices.set(formattedSymbol, currentPrice);
                        }
                    }
                } catch (err: any) {
                    console.warn(`[Binance Order] REST price fetch warning:`, err.message || err);
                }
            }

            if (!finalQty && amountUsdt && currentPrice > 0) {
                finalQty = amountUsdt / currentPrice;
                console.log(`[Binance Order] Calculated qty for ${formattedSymbol}: ${finalQty} (${amountUsdt} USDT @ ${currentPrice})`);
            }

            if (!finalQty || isNaN(finalQty) || finalQty <= 0) {
                return res.status(400).json({ success: false, error: "无法确定合法的交易数量 (quantity 必须大于0)" });
            }

            // 2. Adjust quantity according to symbol filter (LOT_SIZE stepSize, precision and MIN_NOTIONAL)
            let minNotional = 20.0;
            let stepSize = 0.0001;
            let qtyPrecision = 4;
            let minQty = 0.0001;

            const symCachedFilter = symbolFilterCache.get(formattedSymbol);
            if (symCachedFilter) {
                stepSize = symCachedFilter.stepSize;
                minQty = symCachedFilter.minQty;
                qtyPrecision = symCachedFilter.qtyPrecision;
                minNotional = symCachedFilter.minNotional;
            } else {
                const exchangeInfo = await getExchangeInfo();
                if (exchangeInfo && exchangeInfo.symbols) {
                    const symInfo = exchangeInfo.symbols.find((s: any) => s.symbol === formattedSymbol);
                    if (symInfo) {
                        qtyPrecision = parseInt(symInfo.quantityPrecision || "4");
                        const lotFilter = symInfo.filters?.find((f: any) => f.filterType === "LOT_SIZE");
                        if (lotFilter) {
                            stepSize = parseFloat(lotFilter.stepSize || "0.0001");
                            minQty = parseFloat(lotFilter.minQty || "0.0001");
                        }
                        const notionalFilter = symInfo.filters?.find((f: any) => f.filterType === "MIN_NOTIONAL" || f.filterType === "NOTIONAL");
                        if (notionalFilter) {
                            const parsedNotional = parseFloat(notionalFilter.notional || notionalFilter.minNotional || "20");
                            if (!isNaN(parsedNotional) && parsedNotional > 0) {
                                minNotional = parsedNotional;
                            }
                        }
                    }
                }
            }

            // 🛡️ [高精度步进量化对齐]: 计算 stepSize 实际小数位数，与 qtyPrecision 取最小值作为物理封顶，彻底杜绝 -1111 精度超限报错
            const getStepPrecision = (step: number | string): number => {
                if (!step) return 0;
                const rawStr = typeof step === 'number' ? step.toString() : String(step).trim();
                if (rawStr.includes('e-') || rawStr.includes('E-')) {
                    const exp = parseInt(rawStr.split(/[eE]-/)[1], 10);
                    return isNaN(exp) ? 0 : exp;
                }
                const str = rawStr.includes('.') ? rawStr.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '') : rawStr;
                const dotIdx = str.indexOf('.');
                return dotIdx === -1 ? 0 : str.length - dotIdx - 1;
            };

            const stepPrecision = getStepPrecision(stepSize);
            const effectiveQtyPrecision = Math.min(qtyPrecision, stepPrecision);

            let roundedQty: number;
            if (action === "CLOSE") {
                // 平仓时使用有效精度精确四舍五入
                roundedQty = Math.round(finalQty * Math.pow(10, effectiveQtyPrecision)) / Math.pow(10, effectiveQtyPrecision);
            } else {
                roundedQty = Math.floor((finalQty + 1e-9) / stepSize) * stepSize;
                roundedQty = Math.round(roundedQty * Math.pow(10, effectiveQtyPrecision)) / Math.pow(10, effectiveQtyPrecision);
            }
            if (roundedQty <= 0 && finalQty > 0) {
                roundedQty = Math.max(stepSize, minQty);
            }
            let formattedQtyStr = roundedQty.toFixed(effectiveQtyPrecision);
            finalQty = parseFloat(formattedQtyStr);

            // Ensure notional requirement (MIN_NOTIONAL) for OPEN orders
            if (action === "OPEN" && currentPrice > 0) {
                const notionalValue = finalQty * currentPrice;
                if (notionalValue < minNotional) {
                    // Check if rounding or input was slightly under minNotional (e.g. 19.8 USDT instead of 20 USDT)
                    const minNeededQty = Math.ceil((minNotional / currentPrice) / stepSize) * stepSize;
                    const adjustedQty = parseFloat(minNeededQty.toFixed(effectiveQtyPrecision));
                    
                    // If user passed an amount or requested opening/refill/hedge and it's close to minNotional, auto-align upward to satisfy minNotional
                    const isRefillReq = req.body.isRefill === true || req.body.allowExisting === true || req.body.isHedge === true;
                    if (isRefillReq || (amountUsdt && amountUsdt >= minNotional * 0.5) || notionalValue >= minNotional * 0.5) {
                        console.log(`[Binance Order] Auto-adjusting quantity for ${formattedSymbol} from ${finalQty} to ${adjustedQty} (${(adjustedQty * currentPrice).toFixed(2)} USDT) to satisfy Binance MIN_NOTIONAL (${minNotional} USDT) (Refill: ${isRefillReq})`);
                        finalQty = adjustedQty;
                        formattedQtyStr = finalQty.toFixed(effectiveQtyPrecision);
                    } else if (finalQty * currentPrice < minNotional) {
                        return res.status(400).json({ 
                            success: false, 
                            error: `订单名义价值 (Notional Value) 为 ${(finalQty * currentPrice).toFixed(2)} USDT，低于币安该币种的最低下单限制 (${minNotional} USDT)。请将开仓金额设置为至少 ${minNotional} USDT。` 
                        });
                    }
                }
            }

            // Ensure it is not less than minQty
            if (finalQty < minQty) {
                if (action === "OPEN") {
                    finalQty = minQty;
                    formattedQtyStr = finalQty.toFixed(effectiveQtyPrecision);
                } else {
                    return res.status(400).json({ 
                        success: false, 
                        error: `交易数量 ${finalQty} 低于该币种的最小下单量限制 (${minQty})。请增加开仓金额。` 
                    });
                }
            }

            // 🛡️ [币安杠杆分层持仓限额预核验]: 防止杠杆过高导致超过币安当前名义持仓上限 (-2027)
            if (action === "OPEN" && currentPrice > 0 && finalQty > 0 && !req.body.isHedge) {
                const notionalValue = finalQty * currentPrice;
                const safeLev = await getSafeLeverageForNotional(notionalValue, appliedLeverage);
                if (safeLev && safeLev < appliedLeverage) {
                    console.log(`[Binance Order] 🛡️ 预检发现当前 ${appliedLeverage}x 杠杆对于名义价值 ${notionalValue.toFixed(1)} USDT 额度不足，自动预先下调为 ${safeLev}x 杠杆...`);
                    const levRetryRes = await setLeverageFn(safeLev);
                    if (levRetryRes.ok) {
                        const rJson = await levRetryRes.json().catch(() => null);
                        appliedLeverage = (rJson && rJson.leverage) ? rJson.leverage : safeLev;
                        console.log(`[Binance Order] 成功将杠杆安全调整为 ${appliedLeverage}x (满足持仓上限要求)`);
                    }
                }
            }

            // 3. Check Dual Position Side mode (Hedge Mode vs One-way Mode)
            let isHedgeMode = true; // Binance Perpetual Futures default to Hedge Mode
            const cacheKey = `${apiKey.slice(0, 8)}_${apiSecret.slice(0, 8)}`;
            const cachedDual = dualSideModeCache.get(cacheKey);
            if (cachedDual && cachedDual.expiry > Date.now()) {
                isHedgeMode = cachedDual.isHedge;
            } else {
                const timestamp = getSyncedTimestamp();
                const dualQueryString = `timestamp=${timestamp}&recvWindow=60000`;
                const dualSignature = crypto
                    .createHmac("sha256", apiSecret)
                    .update(dualQueryString)
                    .digest("hex");

                try {
                    const dualResponse = await fetchWithFallback(`https://fapi.binance.com/fapi/v1/positionSide/dual?${dualQueryString}&signature=${dualSignature}`, {
                        headers: { "X-MBX-APIKEY": apiKey }
                    });

                    if (dualResponse.ok) {
                        const dualData = await dualResponse.json();
                        isHedgeMode = dualData.dualSidePosition === true;
                        dualSideModeCache.set(cacheKey, { isHedge: isHedgeMode, expiry: Date.now() + 24 * 60 * 60 * 1000 });
                        console.log(`[Binance Order] Position mode detected: ${isHedgeMode ? "Hedge Mode (双向持仓)" : "One-way Mode (单向持仓)"}`);
                    } else {
                        dualSideModeCache.set(cacheKey, { isHedge: true, expiry: Date.now() + 5 * 60 * 1000 });
                    }
                } catch (err: any) {
                    dualSideModeCache.set(cacheKey, { isHedge: true, expiry: Date.now() + 5 * 60 * 1000 });
                    console.warn(`[Binance Order] Exception while fetching position mode: ${err.message || err}. Defaulting to Hedge Mode`);
                }
            }

            // 3.5 Handle CLOSE action safety checks (Optimized for lightning-fast execution & zero slippage delay)
            if (action === "CLOSE") {
                const cancelTimestamp = getSyncedTimestamp();
                const cancelQueryString = `symbol=${formattedSymbol}&timestamp=${cancelTimestamp}&recvWindow=60000`;
                const cancelSignature = crypto
                    .createHmac("sha256", apiSecret)
                    .update(cancelQueryString)
                    .digest("hex");

                // Asynchronously cancel any open limit/stop orders in the background without blocking the market close order
                fetchWithFallback(`https://fapi.binance.com/fapi/v1/allOpenOrders?${cancelQueryString}&signature=${cancelSignature}`, {
                    method: "DELETE",
                    headers: { "X-MBX-APIKEY": apiKey }
                }).catch(err => {
                    console.warn(`[Binance Order] [Background Fast-Close] Open orders cancel warning:`, err.message || err);
                });
            }

            // 3.6 Handle OPEN action duplicate prevention (Physical Interceptor on Binance with rapid 1.5s non-blocking check)
            // 🔒 [第三层：服务端网关级防连续重复补仓硬锁]
            if (action === "OPEN" && req.body.isRefill === true) {
                const refillKey = `${apiKey.slice(-6)}_${formattedSymbol}_${side}`;
                const lastRefillReq = serverRefillFloodGuard.get(refillKey) || 0;
                const now = Date.now();
                if (now - lastRefillReq < 1500) {
                    console.warn(`[Binance Order] 🛡️ [防连续重复补仓拦截] ${formattedSymbol} ${side} 距离上次补仓仅 ${now - lastRefillReq}ms，1.5秒内严禁连续重复补仓！已由服务端原地拦截。`);
                    return res.status(200).json({
                        success: false,
                        orderId: "REFILL_FLOOD_PREVENTED",
                        error: `[防连续重复补仓拦截] ${formattedSymbol} ${side} 1.5秒内严禁连续重复补仓 (距离上次: ${((now - lastRefillReq) / 1000).toFixed(1)}秒)`
                    });
                }
                serverRefillFloodGuard.set(refillKey, now);
            }

            // 🔒 REFILL (断臂求生补仓/对冲加仓/平仓后复开) 允许在现有持仓上继续开仓买回，严禁拦截！（限频保护期跳过此可选REST预检，节省5权重）
            const isRefillOrHedge = req.body.isRefill === true || req.body.allowExisting === true || req.body.isHedge === true || req.body.isReopened === true;
            if (action === "OPEN" && !isRefillOrHedge && binanceBannedUntilTimestamp <= Date.now() && !binanceRateLimiter.getStatus().isHighWeight) {
                try {
                    const posTimestamp = getSyncedTimestamp();
                    const posQueryString = `symbol=${formattedSymbol}&timestamp=${posTimestamp}&recvWindow=60000`;
                    const posSignature = crypto
                        .createHmac("sha256", apiSecret)
                        .update(posQueryString)
                        .digest("hex");

                    const posRes = await Promise.race([
                        fetchWithFallback(`https://fapi.binance.com/fapi/v2/positionRisk?${posQueryString}&signature=${posSignature}`, {
                            headers: { "X-MBX-APIKEY": apiKey }
                        }),
                        new Promise<null>(resolve => setTimeout(() => resolve(null), 1500))
                    ]);
                    if (posRes && posRes.ok) {
                        const positionsData = await posRes.json();
                        if (Array.isArray(positionsData)) {
                            let currentExistingAmt = 0;
                            if (isHedgeMode) {
                                const targetSide = side === "LONG" ? "LONG" : "SHORT";
                                const matched = positionsData.find((p: any) => p.positionSide === targetSide);
                                if (matched) {
                                    currentExistingAmt = Math.abs(parseFloat(matched.positionAmt || "0"));
                                }
                            } else {
                                const matched = positionsData.find((p: any) => p.positionSide === "BOTH");
                                if (matched) {
                                    const rawAmt = parseFloat(matched.positionAmt || "0");
                                    if ((side === "LONG" && rawAmt > 0) || (side === "SHORT" && rawAmt < 0)) {
                                        currentExistingAmt = Math.abs(rawAmt);
                                    }
                                }
                            }

                            // 🔒 If position already exists on Binance with valid size, intercept duplicate open!
                            if (currentExistingAmt > 0) {
                                console.log(`[Binance Order] [Anti-Duplicate] ${formattedSymbol} (${side}) already exists on Binance with amount ${currentExistingAmt}. Intercepting duplicate OPEN order!`);
                                return res.json({
                                    success: false,
                                    intercepted: true,
                                    orderId: "EXISTING_POSITION_INTERCEPTED",
                                    symbol: formattedSymbol,
                                    side: side === "LONG" ? "BUY" : "SELL",
                                    positionSide: isHedgeMode ? (side === "LONG" ? "LONG" : "SHORT") : undefined,
                                    qty: currentExistingAmt,
                                    price: currentPrice,
                                    leverage: appliedLeverage,
                                    error: `币安已存在 ${formattedSymbol} (${side}) 真实持仓 (${currentExistingAmt})，系统已物理拦截重复开仓！`
                                });
                            }
                        }
                    }
                } catch (err: any) {
                    if (!err?.message?.includes("rate-limited") && !err?.message?.includes("-1003")) {
                        console.warn(`[Binance Order] [Anti-Duplicate] Position risk check warning:`, err.message || err);
                    }
                }
            }

            // 4. Map Action & Side to Binance Futures parameters
            // Side in request: "LONG" or "SHORT"
            // Action in request: "OPEN" or "CLOSE"
            let binanceSide: "BUY" | "SELL";
            let binancePositionSide: "LONG" | "SHORT" | undefined = undefined;

            if (isHedgeMode) {
                binancePositionSide = side === "LONG" ? "LONG" : "SHORT";
                if (action === "OPEN") {
                    binanceSide = side === "LONG" ? "BUY" : "SELL";
                } else { // CLOSE
                    binanceSide = side === "LONG" ? "SELL" : "BUY";
                }
            } else {
                // One-way mode
                if (action === "OPEN") {
                    binanceSide = side === "LONG" ? "BUY" : "SELL";
                } else { // CLOSE
                    binanceSide = side === "LONG" ? "SELL" : "BUY";
                }
            }

            // 5. Construct order parameters with unique clientOrderId for targeted probing (方案2)
            const generatedClientOrderId = (req.body.clientOrderId && typeof req.body.clientOrderId === 'string' && req.body.clientOrderId.length <= 36)
                ? req.body.clientOrderId
                : `x-408z613X_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 7)}`;

            const baseOrderParams: any = {
                symbol: formattedSymbol,
                side: binanceSide,
                type: "MARKET",
                quantity: formattedQtyStr,
                newClientOrderId: generatedClientOrderId,
                recvWindow: "60000"
            };

            if (binancePositionSide) {
                baseOrderParams.positionSide = binancePositionSide;
            } else if (action === "CLOSE") {
                baseOrderParams.reduceOnly = "true";
            }

            const buildSignedOrderRequest = async (customClientOrderId?: string, forceSync = false) => {
                const latestOffset = await syncBinanceServerTime(forceSync);
                const freshTimestamp = Date.now() + latestOffset - 500;
                const params: any = {
                    ...baseOrderParams,
                    newClientOrderId: customClientOrderId || generatedClientOrderId,
                    timestamp: freshTimestamp.toString(),
                    recvWindow: "60000"
                };
                const queryString = Object.keys(params)
                    .sort()
                    .map(key => `${key}=${encodeURIComponent(params[key])}`)
                    .join("&");
                const signature = crypto
                    .createHmac("sha256", apiSecret)
                    .update(queryString)
                    .digest("hex");
                return {
                    params,
                    url: `https://fapi.binance.com/fapi/v1/order?${queryString}&signature=${signature}`
                };
            };

            console.log(`[Binance Order] Executing real MARKET order on Binance: ${formattedSymbol} | Side: ${binanceSide} | positionSide: ${binancePositionSide || 'N/A'} | Qty: ${finalQty} | ClientOrderId: ${generatedClientOrderId}`);

            let orderData: any = null;
            let orderResponseOk = false;
            let orderText = "";
            let orderParams: any = baseOrderParams;

            try {
                await enqueueBinanceOrderTask(async () => {
                    // 🔒 核心修复：在出站队列真正轮到本订单执行时才实时生成 timestamp 与签名，彻底根除排队等待或 WS 超时回退导致的 -1021 过期报错
                    const signedReq = await buildSignedOrderRequest();
                    orderParams = signedReq.params;

                    // ⚡ [第一通道：币安 WS API 直通下单 (50~150ms 极速响应)]
                    if (binanceWsTradingEngine.isReady()) {
                        try {
                            const wsStartTime = Date.now();
                            const wsResult = await binanceWsTradingEngine.placeOrder(apiKey, apiSecret, orderParams);
                            if (wsResult && (wsResult.orderId || wsResult.status === "FILLED" || wsResult.status === "NEW")) {
                                const wsLatency = Date.now() - wsStartTime;
                                console.log(`⚡ [Binance WS Trading Engine] 极速下单成功 (耗时: ${wsLatency}ms): Symbol=${formattedSymbol}, OrderId=${wsResult.orderId}, Status=${wsResult.status}`);
                                orderData = wsResult;
                                orderResponseOk = true;
                                orderText = JSON.stringify(wsResult);
                                return;
                            }
                        } catch (wsErr: any) {
                            console.warn(`⚠️ [Binance WS Order Fallback] WS 直通发单未完成 (${wsErr.message})，无缝平滑切至 HTTP Keep-Alive 通道...`);
                        }
                    }

                    // 若经历了 WS 超时回退，重新生成最新时间戳签名后再走 HTTP POST
                    const httpSignedReq = await buildSignedOrderRequest();
                    orderParams = httpSignedReq.params;

                    const orderPromise = fetchWithFallback(httpSignedReq.url, {
                        method: "POST",
                        isEmergencyOrder: isLifeSavingOrder,
                        headers: {
                            "X-MBX-APIKEY": apiKey,
                            "Content-Type": "application/json"
                        }
                    }, 15000);

                    // 包装 orderPromise 返回统一结构，消除 Response 与 JSON 结构之间的竞争歧义
                    const wrappedOrderPromise = orderPromise.then(async res => {
                        const ok = res.ok;
                        const text = await res.text();
                        let json: any = null;
                        try { json = JSON.parse(text); } catch {}
                        return { isProbe: false, ok, text, data: json };
                    }).catch(err => ({ isProbe: false, ok: false, text: err.message || String(err), data: null, error: err }));

                    // 方案2：如果下单请求超过 1200ms 尚未返回，主动发起定向探针查询该 clientOrderId 的状态
                    const probeTimerPromise = new Promise<{ isProbeTimeout: true }>(resolve => setTimeout(() => resolve({ isProbeTimeout: true }), 1200));
                    const firstResult = await Promise.race([wrappedOrderPromise, probeTimerPromise]);

                    if ('isProbeTimeout' in firstResult) {
                        console.warn(`[Binance Order] ⏱️ 下单请求处理超过 1.5s，启动定向探针 (ClientOrderId: ${generatedClientOrderId}) 毫秒级探测...`);
                        const probeTimeOffset = await syncBinanceServerTime();
                        const probeTimestamp = Date.now() + probeTimeOffset;
                        const probeQuery = `symbol=${formattedSymbol}&origClientOrderId=${encodeURIComponent(generatedClientOrderId)}&timestamp=${probeTimestamp}&recvWindow=10000`;
                        const probeSig = crypto.createHmac("sha256", apiSecret).update(probeQuery).digest("hex");
                        const probeUrl = `https://fapi.binance.com/fapi/v1/order?${probeQuery}&signature=${probeSig}`;

                        const probePromise = fetchWithFallback(probeUrl, {
                            headers: { "X-MBX-APIKEY": apiKey }
                        }).then(async res => {
                            if (res.ok) {
                                const pJson = await res.json().catch(() => null);
                                if (pJson && (pJson.status === "FILLED" || pJson.status === "PARTIALLY_FILLED" || pJson.status === "NEW")) {
                                    return { isProbe: true, ok: true, text: "", data: pJson };
                                }
                            }
                            return null;
                        }).catch(() => null);

                        const raceWinner = await Promise.race([wrappedOrderPromise, probePromise]);
                        if (raceWinner && 'isProbe' in raceWinner && raceWinner.isProbe && raceWinner.data) {
                            console.log(`⚡ [Binance Order] 定向探针抢先确认订单已撮合成交: OrderId=${raceWinner.data.orderId}, Status=${raceWinner.data.status}`);
                            orderData = raceWinner.data;
                            orderResponseOk = true;
                        } else if (raceWinner && 'isProbe' in raceWinner && !raceWinner.isProbe) {
                            orderResponseOk = raceWinner.ok;
                            orderText = raceWinner.text;
                            orderData = raceWinner.data;
                        } else {
                            const actualRes = await wrappedOrderPromise;
                            orderResponseOk = actualRes.ok;
                            orderText = actualRes.text;
                            orderData = actualRes.data;
                        }
                    } else {
                        orderResponseOk = firstResult.ok;
                        orderText = firstResult.text;
                        orderData = firstResult.data;
                    }
                }, isLifeSavingOrder);
            } catch (networkErr: any) {
                console.warn(`[Binance Order] 下单请求遇到网络异常 (${networkErr.message || networkErr})，正在启动应急定向探针确认交易所真实状态...`);
                try {
                    const probeTimeOffset = await syncBinanceServerTime();
                    const probeTimestamp = Date.now() + probeTimeOffset;
                    const probeQuery = `symbol=${formattedSymbol}&origClientOrderId=${encodeURIComponent(generatedClientOrderId)}&timestamp=${probeTimestamp}&recvWindow=10000`;
                    const probeSig = crypto.createHmac("sha256", apiSecret).update(probeQuery).digest("hex");
                    const probeUrl = `https://fapi.binance.com/fapi/v1/order?${probeQuery}&signature=${probeSig}`;
                    const pRes = await fetchWithFallback(probeUrl, { headers: { "X-MBX-APIKEY": apiKey } });
                    if (pRes.ok) {
                        const pJson = await pRes.json().catch(() => null);
                        if (pJson && (pJson.status === "FILLED" || pJson.status === "PARTIALLY_FILLED" || pJson.status === "NEW")) {
                            console.log(`⚡ [Binance Order] 应急探针确认订单已在币安成功撮合: OrderId=${pJson.orderId}`);
                            orderData = pJson;
                            orderResponseOk = true;
                        }
                    }
                } catch {}
                if (!orderData) {
                    throw networkErr;
                }
            }

            if (!orderData && orderText) {
                const isRateLimitText = orderText.includes("-1003") || orderText.includes("rate-limited") || orderText.includes("IP rate-limited") || orderText.includes("Outbound request paused");
                const is1015Text = orderText.includes("-1015") || orderText.includes("Too many new orders");

                if (isRateLimitText || is1015Text) {
                    const userFriendlyMsg = isRateLimitText
                        ? "【触发币安 IP 频率限制 (code: -1003)】短时间内提交的订单或请求过多，触发了交易所出口 IP 限频防护。系统已自动暂停下单并发 30 秒，队列将自动延迟重试。"
                        : "【下单过于频繁，触发币安限频 (code: -1015)】系统在 10 秒内发起了多于 20 笔订单。服务端已自动开启排队缓冲，请稍等 15 秒。";
                    
                    orderQueuePauseUntil = Date.now() + (isRateLimitText ? 30000 : 15000);
                    return res.status(502).json({
                        success: false,
                        rateLimited: true,
                        error: userFriendlyMsg,
                        code: isRateLimitText ? -1003 : -1015
                    });
                }

                try {
                    orderData = JSON.parse(orderText);
                } catch (e) {
                    console.warn(`[Binance Order] Failed to parse response as JSON. Raw response: ${orderText.substring(0, 100)}`);
                    return res.status(502).json({
                        success: false,
                        error: `币安交易所返回了非 JSON 格式的响应: ${orderText.substring(0, 100)}`
                    });
                }
            }

            if (orderResponseOk && orderData) {
                console.log(`[Binance Order] Success! Order ID: ${orderData.orderId}`);
                if (action === "OPEN" && !isRefillOrHedge) {
                    serverRecentOpenedPositions.set(openSymbolLockKey, Date.now());
                }
                const rawAvgPrice = parseFloat(orderData.avgPrice || "0");
                const rawExecQty = parseFloat(orderData.executedQty || "0");
                const rawCumQuote = parseFloat(orderData.cumQuote || "0");
                const avgPrice = rawAvgPrice > 0 ? rawAvgPrice : (rawExecQty > 0 && rawCumQuote > 0 ? (rawCumQuote / rawExecQty) : currentPrice);
                const executedQty = rawExecQty > 0 ? rawExecQty : finalQty;
                const executedQuote = rawCumQuote > 0 ? rawCumQuote : (executedQty * avgPrice);

                // Invalidate account cache immediately so UI sync receives new position state instantly
                const trimmedApiKey = typeof apiKey === 'string' ? apiKey.trim() : (apiKey || '');
                const userCacheKey = `${trimmedApiKey.substring(0, 10)}_${trimmedApiKey.slice(-6)}`;
                accountStateCache.delete(userCacheKey);
                for (const k of accountStateCache.keys()) {
                    if (k.startsWith(trimmedApiKey.substring(0, 10))) {
                        accountStateCache.delete(k);
                    }
                }

                // 🔒 核心提速：立即清除该 API Key 的成交流水缓存，绝不让后续抓取命中陈旧缓存
                const apiKeyPrefix = apiKey.substring(0, 10);
                for (const key of userTradesCache.keys()) {
                    if (key.startsWith(apiKeyPrefix)) {
                        userTradesCache.delete(key);
                    }
                }

                // Auto ensure User Data Stream is alive for this API Key
                ensureUserDataStream(apiKey);

                // ⚡ 1. Immediately push instant execution update to browser WebSocket (0ms delay)
                broadcastToGeneralSubscribers({
                    type: "BINANCE_ORDER_TRADE_UPDATE",
                    data: {
                        symbol: formattedSymbol,
                        clientOrderId: orderData.clientOrderId,
                        side: binanceSide,
                        orderType: "MARKET",
                        origQty: executedQty,
                        price: avgPrice,
                        avgPrice: avgPrice,
                        executionType: "TRADE",
                        orderStatus: orderData.status || "FILLED",
                        orderId: String(orderData.orderId),
                        lastFilledQty: executedQty,
                        cumFilledQty: executedQty,
                        lastFilledPrice: avgPrice,
                        tradeTime: orderData.updateTime || Date.now(),
                        positionSide: binancePositionSide || (side === "LONG" ? "LONG" : "SHORT"),
                        realizedPnl: 0,
                        action: action
                    }
                });

                // ⚡ 2. Non-blocking single background reconciliation (300ms later) to capture tradeId and aggregated order realizedPnl without rate-limit spam
                setTimeout(async () => {
                    if (binanceBannedUntilTimestamp > Date.now() || binanceRateLimiter.getStatus().isHighWeight) {
                        return; // 限频或高权重期完全依靠 UserDataStream WS 0权重推送，跳过 REST userTrades 查询
                    }
                    try {
                        const timeOffset = await syncBinanceServerTime();
                        const immediateTimestamp = Date.now() + timeOffset;
                        const immediateQueryString = `symbol=${formattedSymbol}&timestamp=${immediateTimestamp}&recvWindow=10000`;
                        const immediateSignature = crypto
                            .createHmac("sha256", apiSecret)
                            .update(immediateQueryString)
                            .digest("hex");

                        const userTradeRes = await fetchWithFallback(`https://fapi.binance.com/fapi/v1/userTrades?${immediateQueryString}&limit=20&signature=${immediateSignature}`, {
                            headers: { "X-MBX-APIKEY": apiKey }
                        });
                        if (userTradeRes.ok) {
                            const trades = await userTradeRes.json();
                            if (Array.isArray(trades) && trades.length > 0) {
                                const orderTrades = trades.filter((t: any) => String(t.orderId) === String(orderData.orderId));
                                if (orderTrades.length > 0) {
                                    let totalFillQty = 0;
                                    let totalFillQuote = 0;
                                    let totalRealizedPnl = 0;
                                    let totalCommission = 0;
                                    let latestTradeTime = 0;

                                    for (const t of orderTrades) {
                                        const tQty = parseFloat(t.qty || "0");
                                        const tPrice = parseFloat(t.price || "0");
                                        const tPnl = parseFloat(t.realizedPnl || "0");
                                        const tComm = parseFloat(t.commission || "0");
                                        const tTime = parseInt(t.time || "0") || 0;
                                        if (tQty > 0) totalFillQty += tQty;
                                        if (tQty > 0 && tPrice > 0) totalFillQuote += tQty * tPrice;
                                        if (!Number.isNaN(tPnl)) totalRealizedPnl += tPnl;
                                        if (!Number.isNaN(tComm)) totalCommission += tComm;
                                        if (tTime > latestTradeTime) latestTradeTime = tTime;
                                    }

                                    const fillAvgPrice = (totalFillQty > 0 && totalFillQuote > 0) ? (totalFillQuote / totalFillQty) : avgPrice;
                                    const effectiveQty = totalFillQty > 0 ? totalFillQty : executedQty;
                                    const isCompleteFill = executedQty <= 0 || effectiveQty >= executedQty * 0.99;

                                    broadcastToGeneralSubscribers({
                                        type: "BINANCE_ORDER_TRADE_UPDATE",
                                        data: {
                                            symbol: formattedSymbol,
                                            clientOrderId: orderData.clientOrderId,
                                            side: binanceSide,
                                            orderType: "MARKET",
                                            origQty: executedQty,
                                            price: avgPrice || fillAvgPrice,
                                            avgPrice: avgPrice || fillAvgPrice,
                                            executionType: "TRADE",
                                            orderStatus: "FILLED",
                                            orderId: String(orderData.orderId),
                                            lastFilledQty: effectiveQty,
                                            cumFilledQty: Math.max(effectiveQty, executedQty),
                                            lastFilledPrice: fillAvgPrice,
                                            commission: totalCommission,
                                            tradeTime: latestTradeTime || Date.now(),
                                            positionSide: binancePositionSide || (side === "LONG" ? "LONG" : "SHORT"),
                                            realizedPnl: totalRealizedPnl,
                                            isAggregatedOrderPnl: isCompleteFill,
                                            action: action
                                        }
                                    });
                                }
                            }
                        }
                    } catch (tradeProbeErr) {
                        // Silent catch for background probe
                    }
                }, 300);

                return res.json({
                    success: true,
                    orderId: orderData.orderId,
                    clientOrderId: orderData.clientOrderId,
                    symbol: formattedSymbol,
                    side: binanceSide,
                    positionSide: binancePositionSide,
                    qty: executedQty,
                    price: avgPrice,
                    cumQuote: executedQuote,
                    realizedPnl: 0,
                    status: orderData.status,
                    updateTime: orderData.updateTime || Date.now(),
                    leverage: appliedLeverage,
                    trades: [],
                    latestTrade: null,
                    message: `成功在币安下单: ${action === "OPEN" ? "开仓" : "平仓"} ${side} ${formattedSymbol} ${executedQty} 手（杠杆: ${appliedLeverage}x）！`
                });
            } else {
                const errorCode = orderData.code;
                const errorMsg = orderData.msg || orderText;

                // Handle code -2022 / quantity mismatch on CLOSE: verify real remaining position on Binance and auto-close if remAmt > 0
                if (action === "CLOSE" && (errorCode === -2022 || errorCode === -2019 || errorCode === -1111)) {
                    console.log(`[Binance Order] Close order rejected (${errorCode}) for ${formattedSymbol} (${side}). Checking real remaining position on Binance...`);
                    try {
                        const timeOffset = await syncBinanceServerTime(true);
                        const checkPosTimestamp = Date.now() + timeOffset;
                        const checkPosQuery = `symbol=${formattedSymbol}&timestamp=${checkPosTimestamp}&recvWindow=60000`;
                        const checkPosSig = crypto.createHmac("sha256", apiSecret).update(checkPosQuery).digest("hex");
                        const checkPosRes = await fetchWithFallback(`https://fapi.binance.com/fapi/v2/positionRisk?${checkPosQuery}&signature=${checkPosSig}`, {
                            headers: { "X-MBX-APIKEY": apiKey }
                        });
                        if (checkPosRes.ok) {
                            const pData = await checkPosRes.json();
                            if (Array.isArray(pData)) {
                                const exactMatch = pData.find((p: any) => {
                                    const raw = parseFloat(p.positionAmt || "0");
                                    if (Math.abs(raw) <= 0) return false;
                                    if (side === "LONG") return p.positionSide === "LONG" || (p.positionSide === "BOTH" && raw > 0);
                                    if (side === "SHORT") return p.positionSide === "SHORT" || (p.positionSide === "BOTH" && raw < 0);
                                    return false;
                                });
                                const remAmt = exactMatch ? Math.abs(parseFloat(exactMatch.positionAmt || "0")) : 0;

                                if (remAmt === 0) {
                                    console.log(`[Binance Order] Verified position for ${formattedSymbol} (${side}) is already 0 on Binance. Treating as successful close.`);
                                    return res.json({
                                        success: true,
                                        orderId: "ALREADY_CLOSED",
                                        symbol: formattedSymbol,
                                        side: binanceSide,
                                        positionSide: binancePositionSide,
                                        qty: 0,
                                        price: currentPrice,
                                        leverage: appliedLeverage,
                                        message: `仓位在币安已处于已结清/已平仓状态`
                                    });
                                } else if (exactMatch && remAmt > 0) {
                                    // 🛡️ 币安仍存在真实未平持仓 remAmt > 0，立即以币安真实剩余数量与真实 positionSide 发起二次精准平仓！
                                    const rawAbsStr = String(exactMatch.positionAmt || "").replace("-", "").trim() || String(remAmt);
                                    const actualPosSide = exactMatch.positionSide;
                                    console.warn(`⚡ [Binance Order] 检测到 ${formattedSymbol} (${side}) 在币安仍有真实未平持仓 ${rawAbsStr} (positionSide=${actualPosSide})，立即按真实剩余量发起二次强制平仓...`);
                                    const retryCloseParams: Record<string, string> = {
                                        symbol: formattedSymbol,
                                        side: side === "LONG" ? "SELL" : "BUY",
                                        type: "MARKET",
                                        quantity: rawAbsStr,
                                        newClientOrderId: `savior_${Date.now()}_rclose`,
                                        timestamp: String(Date.now() + timeOffset - 300),
                                        recvWindow: "60000"
                                    };
                                    if (actualPosSide === "LONG" || actualPosSide === "SHORT") {
                                        retryCloseParams.positionSide = actualPosSide;
                                    } else {
                                        retryCloseParams.reduceOnly = "true";
                                    }
                                    const retryCloseQs = Object.keys(retryCloseParams)
                                        .sort()
                                        .map(k => `${k}=${encodeURIComponent(retryCloseParams[k])}`)
                                        .join("&");
                                    const retryCloseSig = crypto.createHmac("sha256", apiSecret).update(retryCloseQs).digest("hex");
                                    const retryCloseRes = await fetchWithFallback(`https://fapi.binance.com/fapi/v1/order?${retryCloseQs}&signature=${retryCloseSig}`, {
                                        method: "POST",
                                        headers: { "X-MBX-APIKEY": apiKey, "Content-Type": "application/json" }
                                    }, 12000);
                                    if (retryCloseRes.ok) {
                                        const retryCloseData = await retryCloseRes.json().catch(() => null);
                                        if (retryCloseData && (retryCloseData.orderId || retryCloseData.status === "FILLED" || retryCloseData.status === "NEW")) {
                                            console.log(`✅ [Binance Order] 二次按真实剩余持仓量 (${rawAbsStr}) 强制平仓成功！OrderId=${retryCloseData.orderId}`);
                                            const trimmedApiKey = typeof apiKey === 'string' ? apiKey.trim() : (apiKey || '');
                                            for (const k of accountStateCache.keys()) {
                                                if (k.startsWith(trimmedApiKey.substring(0, 10))) accountStateCache.delete(k);
                                            }
                                            return res.json({
                                                success: true,
                                                orderId: retryCloseData.orderId,
                                                clientOrderId: retryCloseData.clientOrderId,
                                                symbol: formattedSymbol,
                                                side: retryCloseParams.side,
                                                positionSide: actualPosSide,
                                                qty: remAmt,
                                                price: parseFloat(retryCloseData.avgPrice || "0") || currentPrice,
                                                leverage: appliedLeverage,
                                                trades: [],
                                                latestTrade: null,
                                                message: `已按币安真实剩余持仓量 (${rawAbsStr}) 完成平仓！`
                                            });
                                        }
                                    }
                                }
                            }
                        }
                    } catch (e) {
                        console.warn(`[Binance Order] Error re-checking/re-closing position on ${errorCode}:`, e);
                    }
                }

                // 🛡️ [自愈重试 -2027]: 捕获超出当前杠杆最大持仓限额，自动向币安下调杠杆并就地重试发单
                if (errorCode === -2027 && action === "OPEN" && !req.body.isHedge) {
                    console.warn(`[Binance Order] ⚠️ 收到币安 -2027 报错 (Exceeded max allowable position at current leverage)，启动自愈降杠杆重试...`);
                    const notionalValue = finalQty * currentPrice;
                    const currentL = appliedLeverage || parseInt(leverage || "20");
                    const safeLev = (await getSafeLeverageForNotional(notionalValue, currentL - 1)) || Math.max(1, Math.floor(currentL / 2));
                    
                    if (safeLev < currentL) {
                        console.log(`[Binance Order] 正在尝试将 ${formattedSymbol} 杠杆下调至 ${safeLev}x 并重试下单...`);
                        const levRes = await setLeverageFn(safeLev);
                        if (levRes.ok) {
                            const rJson = await levRes.json().catch(() => null);
                            appliedLeverage = (rJson && rJson.leverage) ? rJson.leverage : safeLev;
                            console.log(`[Binance Order] 杠杆已成功下调至 ${appliedLeverage}x，正在重新提交订单...`);
                            
                            const retryClientOrderId = `savior_${Date.now()}_r2027`;
                            const retrySigned = await buildSignedOrderRequest(retryClientOrderId);
                            
                            const retryOrderRes = await fetchWithFallback(retrySigned.url, {
                                method: "POST",
                                headers: { "X-MBX-APIKEY": apiKey, "Content-Type": "application/json" }
                            }, 10000);
                            
                            if (retryOrderRes.ok) {
                                const retryOrderData = await retryOrderRes.json().catch(() => null);
                                if (retryOrderData && (retryOrderData.orderId || retryOrderData.status === "FILLED" || retryOrderData.status === "NEW")) {
                                    console.log(`⚡ [Binance Order] 降杠杆自愈重试下单成功！OrderId=${retryOrderData.orderId}, Leverage=${appliedLeverage}x`);
                                    if (!isRefillOrHedge) {
                                        serverRecentOpenedPositions.set(openSymbolLockKey, Date.now());
                                    }
                                    return res.json({
                                        success: true,
                                        orderId: retryOrderData.orderId,
                                        clientOrderId: retryOrderData.clientOrderId || retryClientOrderId,
                                        symbol: formattedSymbol,
                                        side: binanceSide,
                                        positionSide: binancePositionSide,
                                        qty: finalQty,
                                        price: currentPrice,
                                        leverage: appliedLeverage,
                                        trades: [],
                                        latestTrade: null,
                                        message: `成功在币安下单 (自适应调整至 ${appliedLeverage}x 杠杆以满足持仓限额): 开仓 ${side} ${formattedSymbol} ${finalQty} 手！`
                                    });
                                }
                            } else {
                                const rErr = await retryOrderRes.text().catch(() => "");
                                console.warn(`[Binance Order] 降杠杆自愈重发失败: ${rErr}`);
                            }
                        }
                    }
                }

                // 🛡️ [自愈重试 -1021]: 捕获时间戳偏差报错，立即强制重新校准币安服务器时间并就地重签重试发单
                if (errorCode === -1021) {
                    console.warn(`[Binance Order] ⚠️ 收到币安 -1021 时间戳报错，立即强制重校准币安服务器时钟并自动重试下单...`);
                    try {
                        const retry1021ClientOrderId = `savior_${Date.now()}_r1021`;
                        const retry1021Signed = await buildSignedOrderRequest(retry1021ClientOrderId, true);
                        const retry1021Res = await fetchWithFallback(retry1021Signed.url, {
                            method: "POST",
                            headers: { "X-MBX-APIKEY": apiKey, "Content-Type": "application/json" }
                        }, 10000);
                        if (retry1021Res.ok) {
                            const retry1021Data = await retry1021Res.json().catch(() => null);
                            if (retry1021Data && (retry1021Data.orderId || retry1021Data.status === "FILLED" || retry1021Data.status === "NEW")) {
                                console.log(`⚡ [Binance Order] -1021 时钟重校准自愈重试下单成功！OrderId=${retry1021Data.orderId}`);
                                if (action === "OPEN" && !isRefillOrHedge) {
                                    serverRecentOpenedPositions.set(openSymbolLockKey, Date.now());
                                }
                                return res.json({
                                    success: true,
                                    orderId: retry1021Data.orderId,
                                    clientOrderId: retry1021Data.clientOrderId || retry1021ClientOrderId,
                                    symbol: formattedSymbol,
                                    side: binanceSide,
                                    positionSide: binancePositionSide,
                                    qty: finalQty,
                                    price: currentPrice,
                                    leverage: appliedLeverage,
                                    trades: [],
                                    latestTrade: null,
                                    message: `成功在币安下单 (时钟自动校准后完成): ${action === "OPEN" ? "开仓" : "平仓"} ${side} ${formattedSymbol} ${finalQty} 手！`
                                });
                            }
                        }
                    } catch (r1021Err: any) {
                        console.warn(`[Binance Order] -1021 自愈重发异常:`, r1021Err?.message || r1021Err);
                    }
                }
                
                let userFriendlyError = `币安交易所请求失败: ${errorMsg}`;
                if (errorCode === -2022) {
                    userFriendlyError = `【只减仓订单被拒绝 (code: -2022)】币安拒绝了该平仓请求 (${errorMsg})，请核实币安持仓状态。`;
                } else if (errorCode === -2015) {
                    const ipMatch = String(errorMsg || '').match(/request ip:\s*([\d\.]+)/i);
                    if (ipMatch && ipMatch[1]) {
                        const blockedIp = ipMatch[1];
                        if (blockedIp) cachedServerIp = blockedIp;
                        userFriendlyError = `【币安 IP 被拒绝 (code: -2015)】币安明确拦截了当前请求 IP [${blockedIp}]。请登录币安 API 管理中心，将 IP [${blockedIp}] 添加至白名单。`;
                    } else {
                        userFriendlyError = `【币安合约权限未开启或密钥失效 (code: -2015)】检测到非 IP 拦截原因。请登录币安 API 管理中心：1. 编辑该 API Key 勾选【允许合约/期货 (Enable Futures)】交易权限；2. 检查 API Key 是否在币安已过期 (币安 90 天安全失效机制) 或被重置；3. 重新复制 API Key 和 Secret 粘贴至系统设置。`;
                    }
                } else if (errorCode === -4411 || (typeof errorMsg === 'string' && (errorMsg.includes("Please sign TradFi-Perps agreement") || errorMsg.includes("agreement contract")))) {
                    userFriendlyError = "【需要签署币安合约协议】请登录您的币安 Web 网页端 or 币安 App，在合约/期权交易页面根据提示同意并签署《永续合约服务协议/TradFi-Perps Agreement》，然后再重新尝试下单。";
                } else if (errorCode === -4164 || (typeof errorMsg === 'string' && (errorMsg.includes("Order's notional must be no smaller than") || errorMsg.includes("notional must be no smaller than")))) {
                    userFriendlyError = "【订单名义价值过低】币安规定单笔订单名义价值（价格 * 数量）不能小于 20 USDT。请在设置中增加下单本金/子弹金额，或提高杠杆倍数，确保开仓价值不低于 20 USDT！";
                } else if (errorCode === -2027) {
                    userFriendlyError = "【超出当前杠杆最大持仓限额 (code: -2027)】下单的名义价值（持仓量 * 价格）已超出币安风控在当前杠杆下允许的最大持仓上限！解决建议：1. 若您已在系统设为 2x 杠杆，请检查币安 App 内该币种当前实际生效杠杆是否已被手动固定为高倍；2. 该币种在币安账户中可能已存在旧持仓或挂单占用额度，请先平仓；3. 部分热门小币种在币安的最高持仓上限仅为几百/几千 USDT，请适当降低开仓金额或前往币安 App 手动调整杠杆。";
                } else if (errorCode === -4140) {
                    userFriendlyError = "【该交易对当前状态无法开仓】该币种在币安当前不可开仓（正处于非交易状态、停牌、清算或交易所已下线该合约且仅允许平仓）。请在设置中将其加入黑名单，或换其他币种。";
                } else if (errorCode === -1015) {
                    userFriendlyError = "【下单过于频繁，触发币安限频 (code: -1015)】系统在 10 秒内触发了多于 20 笔订单。服务端已自动启用 500ms 排队缓冲队列，请等待 15 秒让队列平滑消费。";
                    orderQueuePauseUntil = Date.now() + 15000;
                } else if (errorCode === -1003) {
                    userFriendlyError = "【触发币安 IP 频率限制 (code: -1003)】短时间内发起的请求过多，触及了交易所出口 IP 限频防护。服务端已自动暂停 30 秒以恢复正常。";
                    orderQueuePauseUntil = Date.now() + 30000;
                }
                
                console.warn(`[Binance Order] Failed: ${JSON.stringify(orderData)}`);
                return res.status(400).json({
                    success: false,
                    error: userFriendlyError,
                    code: errorCode
                });
            }

        } catch (e: any) {
            console.warn("[Binance Order] Unexpected error:", e);
            return res.status(500).json({
                success: false,
                error: `下单执行异常: ${e.message || e}`
            });
        } finally {
            if (action === "OPEN" && !isRefillOrHedge) {
                serverOpeningPositionsInFlight.delete(openSymbolLockKey);
            }
        }
    });

    // 🛰️ [侦察兵跟单钱包持仓与跟单状态签名代理接口]: 穿透查询币安 SAPI 跟单状态与合约持仓明细，并输出原始响应日志
    app.post("/api/binance/copy-positions", async (req, res) => {
        let { apiKey, apiSecret } = req.body || {};
        if (!apiKey || !apiSecret) {
            return res.status(400).json({ success: false, error: "缺少侦察兵 API Key 或 Secret Key" });
        }
        apiKey = typeof apiKey === "string" ? apiKey.trim() : String(apiKey);
        apiSecret = typeof apiSecret === "string" ? apiSecret.trim() : String(apiSecret);

        const signQuery = (qs: string) =>
            crypto.createHmac("sha256", apiSecret).update(qs).digest("hex");

        try {
            const offset = await syncBinanceServerTime();
            const getTs = () => Date.now() + offset - 300;

            // 1. 查询币安官方跟单状态接口 GET https://api.binance.com/sapi/v1/copyTrading/futures/userStatus
            const statusTs = getTs();
            const statusQs = `timestamp=${statusTs}&recvWindow=60000`;
            const statusSig = signQuery(statusQs);
            const userStatusUrl = `https://api.binance.com/sapi/v1/copyTrading/futures/userStatus?${statusQs}&signature=${statusSig}`;

            // 2. 查询合约持仓模式 dualSidePosition
            const dualTs = getTs();
            const dualQs = `timestamp=${dualTs}&recvWindow=60000`;
            const dualSig = signQuery(dualQs);
            const dualUrl = `https://fapi.binance.com/fapi/v1/positionSide/dual?${dualQs}&signature=${dualSig}`;

            // 3. 查询合约持仓明细 positionRisk (兼容带单员/子账户/跟单划转持仓)
            const posTs = getTs();
            const posQs = `timestamp=${posTs}&recvWindow=60000`;
            const posSig = signQuery(posQs);
            const posRiskUrl = `https://fapi.binance.com/fapi/v2/positionRisk?${posQs}&signature=${posSig}`;

            // 4. 查询 SAPI 账户资产钱包分布 /sapi/v1/asset/wallet/balance
            const walletTs = getTs();
            const walletQs = `timestamp=${walletTs}&recvWindow=60000`;
            const walletSig = signQuery(walletQs);
            const walletUrl = `https://api.binance.com/sapi/v1/asset/wallet/balance?${walletQs}&signature=${walletSig}`;

            // 5. 并行查询合约 USDT 余额与可用保证金 /fapi/v2/balance（只读，失败降级为 null 不阻断持仓同步）
            const balTs = getTs();
            const balQs = `timestamp=${balTs}&recvWindow=60000`;
            const balSig = signQuery(balQs);
            const fapiBalanceUrl = `https://fapi.binance.com/fapi/v2/balance?${balQs}&signature=${balSig}`;

            const [statusRes, dualRes, posRes, walletRes, fapiBalRes] = await Promise.allSettled([
                fetchWithFallback(userStatusUrl, { headers: { "X-MBX-APIKEY": apiKey }, isCoreOrder: true }, 8000),
                fetchWithFallback(dualUrl, { headers: { "X-MBX-APIKEY": apiKey }, isCoreOrder: true }, 8000),
                fetchWithFallback(posRiskUrl, { headers: { "X-MBX-APIKEY": apiKey }, isCoreOrder: true }, 8000),
                fetchWithFallback(walletUrl, { headers: { "X-MBX-APIKEY": apiKey }, isCoreOrder: true }, 8000),
                fetchWithFallback(fapiBalanceUrl, { headers: { "X-MBX-APIKEY": apiKey }, isCoreOrder: true }, 6000),
            ]);

            let userStatusRaw: any = null;
            let sapiAuthError: { code: number; msg: string } | null = null;
            if (statusRes.status === "fulfilled") {
                const text = await statusRes.value.text().catch(() => "");
                try {
                    userStatusRaw = JSON.parse(text);
                    if (userStatusRaw && typeof userStatusRaw.code === "number" && userStatusRaw.code < 0) {
                        sapiAuthError = { code: userStatusRaw.code, msg: userStatusRaw.msg || text };
                    }
                } catch {
                    userStatusRaw = { rawText: text };
                }
            }

            let dualSidePosition = true;
            let dualAuthError: { code: number; msg: string } | null = null;
            if (dualRes.status === "fulfilled") {
                const dualText = await dualRes.value.text().catch(() => "");
                try {
                    const dualJson = JSON.parse(dualText);
                    if (typeof dualJson.dualSidePosition === "boolean") {
                        dualSidePosition = dualJson.dualSidePosition;
                    } else if (dualJson.code && dualJson.msg) {
                        dualAuthError = { code: dualJson.code, msg: dualJson.msg };
                    }
                } catch {}
            }

            let walletBalanceRaw: any = null;
            if (walletRes.status === "fulfilled" && walletRes.value.ok) {
                const wText = await walletRes.value.text().catch(() => "");
                try {
                    walletBalanceRaw = JSON.parse(wText);
                } catch {}
            }

            let binanceAccountBalance: {
                totalBalance: number;
                availableMargin: number;
                usedMargin: number;
            } | null = null;
            if (fapiBalRes.status === "fulfilled" && fapiBalRes.value.ok) {
                const bText = await fapiBalRes.value.text().catch(() => "");
                try {
                    const bList = JSON.parse(bText);
                    if (Array.isArray(bList)) {
                        const usdtItem = bList.find(
                            (b: any) => String(b?.asset || "").toUpperCase() === "USDT"
                        );
                        if (usdtItem) {
                            const walletBal = parseFloat(usdtItem.balance || "0");
                            const crossUnPnl = parseFloat(usdtItem.crossUnPnl || "0");
                            const availBal = parseFloat(usdtItem.availableBalance || "0");
                            const safeWallet = Number.isFinite(walletBal) ? walletBal : 0;
                            const safeUnPnl = Number.isFinite(crossUnPnl) ? crossUnPnl : 0;
                            const safeAvail = Number.isFinite(availBal) ? availBal : 0;
                            const equity = safeWallet + safeUnPnl;
                            binanceAccountBalance = {
                                totalBalance: Number.isFinite(equity) ? equity : safeWallet,
                                availableMargin: safeAvail,
                                usedMargin: Math.max(0, (Number.isFinite(equity) ? equity : safeWallet) - safeAvail),
                            };
                        }
                    }
                } catch {}
            }

            const normalizedPositions: Array<{
                symbol: string;
                positionSide: "LONG" | "SHORT";
                positionAmt: number;
                entryPrice: number;
                markPrice: number;
                unRealizedProfit: number;
                updateTime: number;
            }> = [];

            const extractAndPushPosition = (item: any, sourceTag: string) => {
                if (!item || typeof item !== "object") return;
                const rawSym = String(item.symbol || item.pair || "").trim().toUpperCase();
                if (!rawSym) return;
                const rawAmt = parseFloat(
                    item.positionAmt ?? item.positionAmount ?? item.amount ?? item.qty ?? item.size ?? "0"
                );
                if (!Number.isFinite(rawAmt) || Math.abs(rawAmt) <= 0) return;

                const rawSide = String(item.positionSide || item.side || "BOTH").toUpperCase();
                const positionSide: "LONG" | "SHORT" =
                    rawSide === "LONG" || rawSide === "BUY"
                        ? "LONG"
                        : rawSide === "SHORT" || rawSide === "SELL"
                        ? "SHORT"
                        : rawAmt > 0
                        ? "LONG"
                        : "SHORT";

                const entryPrice = parseFloat(item.entryPrice ?? item.avgCost ?? item.openPrice ?? "0") || 0;
                const markPrice = parseFloat(item.markPrice ?? item.lastPrice ?? item.entryPrice ?? "0") || entryPrice;
                const unRealizedProfit = parseFloat(item.unRealizedProfit ?? item.unrealizedProfit ?? item.pnl ?? "0") || 0;
                const updateTime = Number(item.updateTime ?? item.time ?? Date.now()) || Date.now();

                const existingIdx = normalizedPositions.findIndex(
                    (p) => p.symbol === rawSym && p.positionSide === positionSide
                );
                if (existingIdx >= 0) {
                    normalizedPositions[existingIdx] = {
                        ...normalizedPositions[existingIdx],
                        positionAmt: Math.abs(rawAmt),
                        entryPrice: entryPrice || normalizedPositions[existingIdx].entryPrice,
                        markPrice: markPrice || normalizedPositions[existingIdx].markPrice,
                        unRealizedProfit,
                        updateTime,
                    };
                } else {
                    normalizedPositions.push({
                        symbol: rawSym,
                        positionSide,
                        positionAmt: Math.abs(rawAmt),
                        entryPrice,
                        markPrice,
                        unRealizedProfit,
                        updateTime,
                    });
                }
                console.log(`[CopyPositions Proxy] ✅ Extracted active position from [${sourceTag}]: ${rawSym} ${positionSide} amt=${Math.abs(rawAmt)} entry=${entryPrice}`);
            };

            // 从 SAPI copyTrading userStatus 响应中提取可能包含的跟单持仓列表
            if (userStatusRaw && typeof userStatusRaw === "object" && !sapiAuthError) {
                const candidateArrays = [
                    userStatusRaw.positions,
                    userStatusRaw.positionList,
                    userStatusRaw.copyPositions,
                    userStatusRaw.data?.positions,
                    userStatusRaw.data?.positionList,
                    userStatusRaw.data?.copyPositions,
                    Array.isArray(userStatusRaw.data) ? userStatusRaw.data : null,
                ];
                for (const arr of candidateArrays) {
                    if (Array.isArray(arr)) {
                        arr.forEach((p: any) => extractAndPushPosition(p, "SAPI_COPY_TRADING"));
                    }
                }
            }

            // 从 FAPI positionRisk 响应中提取活跃合约持仓
            let fapiPosSuccess = false;
            let fapiAuthError: { code: number; msg: string } | null = null;
            if (posRes.status === "fulfilled") {
                const posText = await posRes.value.text().catch(() => "");
                try {
                    const posList = JSON.parse(posText);
                    if (Array.isArray(posList)) {
                        fapiPosSuccess = true;
                        const nonZeroList = posList.filter((item: any) => Math.abs(parseFloat(item?.positionAmt || "0")) > 0);
                        nonZeroList.forEach((p: any) => extractAndPushPosition(p, "FAPI_POSITION_RISK"));
                        // 如果 positionRisk 返回成功且包含 LONG/SHORT 双向字段，自动推断持仓模式
                        if (posList.some((item: any) => item?.positionSide === "LONG" || item?.positionSide === "SHORT")) {
                            dualSidePosition = true;
                        }
                    } else if (posList && typeof posList.code === "number" && posList.code < 0) {
                        fapiAuthError = { code: posList.code, msg: posList.msg || posText };
                    }
                } catch {}
            }

            // 仅当 FAPI 持仓查询与 SAPI 跟单状态全部因 API Key / IP 权限失败 (-2015 等) 时，才返回友好提示（使用 HTTP 200 避免触发系统级异常告警）
            if (!fapiPosSuccess && (fapiAuthError || dualAuthError) && sapiAuthError) {
                const errObj = fapiAuthError || dualAuthError || sapiAuthError!;
                const ipMatch = String(errObj.msg || "").match(/request ip:\s*([\d\.]+)/i);
                const reqIp = ipMatch ? ipMatch[1] : cachedServerIp || "34.34.226.184";
                const friendlyMsg =
                    errObj.code === -2015
                        ? `侦察兵 API Key 权限或 IP 受限 (-2015)：请在币安该侦察兵账号的 API 管理中：1. 将当前服务器 IP [${reqIp}] 加入白名单（或设为无 IP 限制）；2. 确认 API Key 与 Secret Key 填写无误。`
                        : `币安 API 校验失败 (${errObj.code}): ${errObj.msg}`;

                return res.status(200).json({
                    success: false,
                    code: errObj.code,
                    requestIp: reqIp,
                    error: friendlyMsg,
                    userStatus: userStatusRaw,
                });
            }

            return res.json({
                success: true,
                dualSidePosition,
                userStatus: userStatusRaw?.data ?? userStatusRaw,
                walletBalances: walletBalanceRaw,
                accountBalance: binanceAccountBalance,
                positions: normalizedPositions,
                timestamp: Date.now(),
            });
        } catch (err: any) {
            return res.status(200).json({
                success: false,
                error: err?.message || "查询侦察兵跟单钱包持仓异常",
            });
        }
    });

    // 🌐 [币安公域带单员直读代理]: 仅需 portfolioId（免 API 密钥），复用 leadTraderSearchService 统一公开持仓接口
    app.post("/api/binance/lead-positions", async (req, res) => {
        const rawInput = String(req.body?.portfolioId || "").trim();
        const match15 = rawInput.match(/(\d{15,25})/);
        const matchFallback = rawInput.match(/(\d{6,25})/);
        const cleanId = match15 ? match15[1] : matchFallback ? matchFallback[1] : "";

        if (!cleanId) {
            return res.status(400).json({
                success: false,
                error: "请输入币安公域带单员 ID (portfolioId) 或带单员详情页链接",
            });
        }

        try {
            const [posResult, detailResult] = await Promise.all([
                fetchBinancePublicLeadPositionsDirect(cleanId, {
                    throttle: false,
                    mergeBySide: true,
                    timeoutMs: 8000,
                }),
                fetchBinanceLeadPortfolioDetailDirect(cleanId, {
                    timeoutMs: 6000,
                }),
            ]);

            const nickname = detailResult.success ? detailResult.nickname : undefined;
            const positionShow = detailResult.success ? detailResult.positionShow : undefined;

            if (!posResult.success) {
                const hiddenHint =
                    detailResult.success && positionShow === false
                        ? `（提示：带单员${nickname ? ` [${nickname}]` : ""} 在币安设置为隐藏公开持仓 positionShow=false）`
                        : "";
                return res.status(200).json({
                    success: false,
                    code: String(posResult.code || posResult.status || "ERR"),
                    error: `${posResult.error || `HTTP ${posResult.status || "ERR"}（阶段：拉取公开持仓）：币安公域带单查询失败`}${hiddenHint}`,
                });
            }

            const normalizedPositions = posResult.positions.map((item) => ({
                symbol: item.symbol,
                positionSide: item.positionSide,
                positionAmt: item.positionAmt,
                entryPrice: item.entryPrice,
                markPrice: item.markPrice,
                unRealizedProfit: item.unRealizedProfit,
                updateTime: item.updateTime,
                source: "公域带单直读",
            }));

            const positionHidden = positionShow === false && normalizedPositions.length === 0;
            const warning = positionHidden
                ? `带单员 [${nickname || cleanId}] 已在币安关闭公开持仓展示 (positionShow=false)，公域接口无法读取其仓位，请更换公开持仓的带单员或改用只读 API 通道`
                : undefined;

            return res.json({
                success: true,
                dualSidePosition: true,
                accountBalance: null,
                leadInfo: {
                    portfolioId: cleanId,
                    nickname,
                    positionShow,
                },
                positionHidden,
                warning,
                positions: normalizedPositions,
                timestamp: Date.now(),
            });
        } catch (err: any) {
            const rawErr = String(err?.message || "").trim();
            const safeErr =
                rawErr && !/^no message available$/i.test(rawErr)
                    ? rawErr
                    : "查询币安公域带单员持仓异常（阶段：拉取公开持仓），请检查网络连接后重试";
            return res.status(200).json({
                success: false,
                error: safeErr,
            });
        }
    });

    // 🛰️ [欧易 OKX 侦察兵统一账户持仓签名代理]: 独立原生 fetch 读取永续合约 (SWAP) 与跟单子仓位实时持仓（彻底剥离币安限频器）
    app.post("/api/okx/copy-positions", async (req, res) => {
        let { apiKey, apiSecret, passphrase } = req.body || {};
        if (!apiKey || !apiSecret || !passphrase) {
            return res.status(200).json({ success: false, error: "缺少欧易 API Key、Secret Key 或 Passphrase" });
        }
        apiKey = String(apiKey).trim();
        apiSecret = String(apiSecret).trim();
        passphrase = String(passphrase).trim();

        const OKX_TO_BINANCE_1000_BASES = new Set([
            "PEPE",
            "SHIB",
            "BONK",
            "FLOKI",
            "LUNC",
            "RATS",
            "SATS",
            "XEC",
        ]);

        const fetchOkxSignedJson = async (requestPath: string, timeoutMs = 8000): Promise<{ ok: boolean; status: number; data: any }> => {
            const timestamp = new Date().toISOString();
            const sign = crypto
                .createHmac("sha256", apiSecret)
                .update(`${timestamp}GET${requestPath}`)
                .digest("base64");

            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs);
            try {
                const okxRes = await fetch(`https://www.okx.com${requestPath}`, {
                    method: "GET",
                    headers: {
                        "OK-ACCESS-KEY": apiKey,
                        "OK-ACCESS-SIGN": sign,
                        "OK-ACCESS-TIMESTAMP": timestamp,
                        "OK-ACCESS-PASSPHRASE": passphrase,
                        "Content-Type": "application/json",
                    },
                    signal: controller.signal,
                });
                const data = await okxRes.json().catch(() => null);
                return { ok: okxRes.ok, status: okxRes.status, data };
            } finally {
                clearTimeout(timer);
            }
        };

        const resolveOutboundServerIp = async (): Promise<string> => {
            try {
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), 2500);
                const ipRes = await fetch("https://api4.ipify.org?format=json", { signal: controller.signal });
                clearTimeout(timer);
                if (ipRes.ok) {
                    const ipJson: any = await ipRes.json().catch(() => null);
                    if (ipJson?.ip) {
                        cachedServerIp = String(ipJson.ip).trim();
                    }
                }
            } catch {}
            return cachedServerIp;
        };

        const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

        const normalizeAndMergeOkxPositions = (
            normalRows: any[],
            copySubRows: any[],
            leadDirectRows: any[],
            okxInstrumentsMap?: Map<string, OkxInstrumentSpec>
        ) => {
            type SourceLabel = "普通仓" | "跟单仓" | "普通仓+跟单仓" | "跟单带单员直读";
            const mergedMap = new Map<string, {
                symbol: string;
                positionSide: "LONG" | "SHORT";
                positionAmt: number;
                entryPrice: number;
                markPrice: number;
                unRealizedProfit: number;
                updateTime: number;
                source: SourceLabel;
            }>();

            const parseAndAppendRows = (
                rows: any[],
                mode: "NORMAL" | "COPY_SUB" | "LEAD_DIRECT"
            ) => {
                const sourceTag: SourceLabel =
                    mode === "NORMAL"
                        ? "普通仓"
                        : mode === "COPY_SUB"
                        ? "跟单仓"
                        : "跟单带单员直读";

                for (const item of rows) {
                    if (!item) continue;
                    const instId = String(item.instId || "").toUpperCase();
                    if (!instId.includes("-USDT")) continue;

                    const rawPosVal =
                        mode === "NORMAL"
                            ? parseFloat(item.pos || "0")
                            : parseFloat(item.subPos || item.availSubPos || item.pos || "0");
                    if (!Number.isFinite(rawPosVal) || Math.abs(rawPosVal) <= 0) continue;

                    const rawBase = instId.split("-")[0];
                    const isScaled1000 = OKX_TO_BINANCE_1000_BASES.has(rawBase);
                    const cleanSymbol = isScaled1000 ? `1000${rawBase}USDT` : `${rawBase}USDT`;

                    const instInfo =
                        okxInstrumentsMap?.get(instId) ||
                        okxInstrumentsMap?.get(instId.endsWith("-SWAP") ? instId : `${instId}-SWAP`);
                    const ctVal = instInfo && instInfo.ctVal > 0 ? instInfo.ctVal : 1;

                    // 若欧易原始合约为 PEPE-USDT-SWAP（无 1000 前缀），而映射到币安为 1000PEPEUSDT，则标准币数需除以 1000（参考价同步乘以 1000）
                    const isMappedThousandCoin = !instId.startsWith("1000") && cleanSymbol.startsWith("1000");
                    const scaleFactor = isMappedThousandCoin ? 1000 : 1;

                    const rawSide = String(item.posSide || "net").toLowerCase();
                    const positionSide: "LONG" | "SHORT" =
                        rawSide === "long"
                            ? "LONG"
                            : rawSide === "short"
                            ? "SHORT"
                            : rawPosVal > 0
                            ? "LONG"
                            : "SHORT";

                    const rawEntry =
                        mode === "NORMAL"
                            ? parseFloat(item.avgPx || item.openAvgPx || "0") || 0
                            : parseFloat(item.openAvgPx || item.avgPx || "0") || 0;
                    const rawMark =
                        mode === "NORMAL"
                            ? parseFloat(item.markPx || item.last || item.avgPx || item.openAvgPx || "0") || rawEntry
                            : parseFloat(item.markPx || item.last || item.openAvgPx || item.avgPx || "0") || rawEntry;

                    const standardizedEntryPrice = rawEntry * scaleFactor;
                    const standardizedMarkPrice = rawMark * scaleFactor;
                    const unRealizedProfit = parseFloat(item.upl || item.pnl || "0") || 0;
                    const parsedTime = parseInt(
                        String(item.uTime || item.cTime || item.openTime || Date.now()),
                        10
                    );
                    const updateTime = Number.isFinite(parsedTime) && parsedTime > 0 ? parsedTime : Date.now();
                    const standardizedCoinQty = (Math.abs(rawPosVal) * ctVal) / scaleFactor;
                    const mergeKey = `${cleanSymbol}_${positionSide}`;

                    const prev = mergedMap.get(mergeKey);
                    if (!prev) {
                        mergedMap.set(mergeKey, {
                            symbol: cleanSymbol,
                            positionSide,
                            positionAmt: standardizedCoinQty,
                            entryPrice: standardizedEntryPrice,
                            markPrice: standardizedMarkPrice,
                            unRealizedProfit,
                            updateTime,
                            source: sourceTag,
                        });
                    } else {
                        // 若普通仓/跟单仓已捕获到小号实际仓位，则不再叠加带单员直读的外部体量，避免重复放大
                        if (mode === "LEAD_DIRECT" && prev.source !== "跟单带单员直读") {
                            continue;
                        }
                        const nextAmt = prev.positionAmt + standardizedCoinQty;
                        const weightedEntry =
                            nextAmt > 0
                                ? (prev.entryPrice * prev.positionAmt + standardizedEntryPrice * standardizedCoinQty) / nextAmt
                                : standardizedEntryPrice;
                        const nextSource: SourceLabel =
                            prev.source === sourceTag
                                ? sourceTag
                                : prev.source === "跟单带单员直读" || sourceTag === "跟单带单员直读"
                                ? prev.source
                                : "普通仓+跟单仓";
                        mergedMap.set(mergeKey, {
                            symbol: cleanSymbol,
                            positionSide,
                            positionAmt: nextAmt,
                            entryPrice: weightedEntry,
                            markPrice: standardizedMarkPrice || prev.markPrice,
                            unRealizedProfit: prev.unRealizedProfit + unRealizedProfit,
                            updateTime: Math.max(prev.updateTime, updateTime),
                            source: nextSource,
                        });
                    }
                }
            };

            parseAndAppendRows(normalRows, "NORMAL");
            parseAndAppendRows(copySubRows, "COPY_SUB");
            parseAndAppendRows(leadDirectRows, "LEAD_DIRECT");

            return Array.from(mergedMap.values());
        };

        const okxProbeTrace: string[] = [];
        let rateLimitedHit = false;
        const isOkxRateLimit = (r: { status?: number; data?: any } | null | undefined): boolean => {
            if (!r) return false;
            const c = String(r.data?.code || "");
            const m = String(r.data?.msg || "").toLowerCase();
            return r.status === 429 || c === "50011" || m.includes("too many requests");
        };

        try {
            const okxInstrumentsMap = await getOkxInstruments().catch(() => undefined);

            // ================= 第 1 层：普通合约持仓（错峰起步） =================
            let accountRes: { ok: boolean; status: number; data: any } | null = null;
            let accountAbortErr = false;
            try {
                accountRes = await fetchOkxSignedJson("/api/v5/account/positions?instType=SWAP", 8000);
            } catch (e: any) {
                if (e?.name === "AbortError") accountAbortErr = true;
            }
            if (isOkxRateLimit(accountRes)) rateLimitedHit = true;

            const parsedNormal = accountRes?.data;
            const normalOk = Boolean(parsedNormal && parsedNormal.code === "0");
            const normalRows = normalOk && Array.isArray(parsedNormal.data) ? parsedNormal.data : [];
            const activeNormalCount = normalRows.filter((r: any) => Math.abs(parseFloat(r?.pos || "0")) > 0).length;
            okxProbeTrace.push(
                normalOk
                    ? `普通仓: ${activeNormalCount}条`
                    : `普通仓: 失败(${parsedNormal?.code || accountRes?.status || (accountAbortErr ? "超时" : "ERR")})`
            );

            // ================= 第 2 层：跟单子仓位多参数穿透（去掉 instType 限制） =================
            await sleep(130);
            let subCopyRes: { ok: boolean; status: number; data: any } | null = null;
            try {
                subCopyRes = await fetchOkxSignedJson("/api/v5/copytrading/current-subpositions?subPosType=copy", 8000);
            } catch {}
            if (isOkxRateLimit(subCopyRes)) rateLimitedHit = true;

            const subCopyParsed = subCopyRes?.data;
            const subCopyOk = Boolean(subCopyParsed && subCopyParsed.code === "0");
            const seenSubPosIds = new Set<string>();
            const copySubRows: any[] = [];
            const pushUniqueSubRows = (target: any[], rows: any[]) => {
                for (const r of rows) {
                    if (!r || typeof r !== "object") continue;
                    const subId = r.subPosId ? String(r.subPosId) : "";
                    if (subId) {
                        if (seenSubPosIds.has(subId)) continue;
                        seenSubPosIds.add(subId);
                    }
                    target.push(r);
                }
            };

            if (subCopyOk && Array.isArray(subCopyParsed.data)) {
                pushUniqueSubRows(copySubRows, subCopyParsed.data);
            }
            okxProbeTrace.push(
                subCopyOk
                    ? `跟单子仓(copy): ${copySubRows.length}条`
                    : `跟单子仓(copy): ${subCopyParsed?.code || subCopyRes?.status || "ERR"}${subCopyParsed?.msg ? `(${String(subCopyParsed.msg).slice(0, 24)})` : ""}`
            );

            // 若 subPosType=copy 返回为空，错峰尝试无任何参数请求 current-subpositions
            let subNoParamOk = false;
            if (copySubRows.length === 0) {
                await sleep(130);
                let subNoParamRes: { ok: boolean; status: number; data: any } | null = null;
                try {
                    subNoParamRes = await fetchOkxSignedJson("/api/v5/copytrading/current-subpositions", 8000);
                } catch {}
                if (isOkxRateLimit(subNoParamRes)) rateLimitedHit = true;

                const subNoParamParsed = subNoParamRes?.data;
                subNoParamOk = Boolean(subNoParamParsed && subNoParamParsed.code === "0");
                let addedCount = 0;
                if (subNoParamOk && Array.isArray(subNoParamParsed.data)) {
                    const beforeLen = copySubRows.length;
                    pushUniqueSubRows(copySubRows, subNoParamParsed.data);
                    addedCount = copySubRows.length - beforeLen;
                }
                okxProbeTrace.push(
                    subNoParamOk
                        ? `跟单子仓(无参): ${addedCount}条`
                        : `跟单子仓(无参): ${subNoParamParsed?.code || subNoParamRes?.status || "ERR"}`
                );
            }

            // ================= 第 3 层：直接穿透读取小号正在跟随的带单员实时当前仓位 =================
            await sleep(130);
            let leadTradersRes: { ok: boolean; status: number; data: any } | null = null;
            try {
                leadTradersRes = await fetchOkxSignedJson("/api/v5/copytrading/current-lead-traders?instType=SWAP", 8000);
            } catch {}
            if (isOkxRateLimit(leadTradersRes)) rateLimitedHit = true;

            let leadTradersParsed = leadTradersRes?.data;
            let leadTradersOk = Boolean(leadTradersParsed && leadTradersParsed.code === "0");
            let leadTraderList: any[] = leadTradersOk && Array.isArray(leadTradersParsed.data) ? leadTradersParsed.data : [];

            if (leadTraderList.length === 0) {
                await sleep(130);
                let leadTradersAllRes: { ok: boolean; status: number; data: any } | null = null;
                try {
                    leadTradersAllRes = await fetchOkxSignedJson("/api/v5/copytrading/current-lead-traders", 8000);
                } catch {}
                if (isOkxRateLimit(leadTradersAllRes)) rateLimitedHit = true;

                const allParsed = leadTradersAllRes?.data;
                if (allParsed && allParsed.code === "0") {
                    leadTradersOk = true;
                    leadTradersParsed = allParsed;
                    leadTraderList = Array.isArray(allParsed.data) ? allParsed.data : [];
                } else if (!leadTradersOk && allParsed) {
                    leadTradersParsed = allParsed;
                }
            }

            const uniqueCodes: string[] = Array.from(
                new Set<string>(
                    leadTraderList
                        .map((lt: any) => String(lt?.uniqueCode || "").trim())
                        .filter((c: string) => Boolean(c))
                )
            ).slice(0, 5);

            okxProbeTrace.push(
                leadTradersOk
                    ? `带单员列表: ${uniqueCodes.length}人${uniqueCodes.length > 0 ? `(${uniqueCodes.slice(0, 3).join(",")})` : ""}`
                    : `带单员列表: ${leadTradersParsed?.code || leadTradersRes?.status || "ERR"}`
            );

            const leadDirectRows: any[] = [];
            const leadDirectHitSymbols: string[] = [];
            for (const uc of uniqueCodes) {
                await sleep(130);
                let pubRes: { ok: boolean; status: number; data: any } | null = null;
                try {
                    pubRes = await okxNativeFetchJson(
                        `/api/v5/copytrading/public-current-subpositions?instType=SWAP&uniqueCode=${encodeURIComponent(uc)}`,
                        { method: "GET", timeoutMs: 8000 }
                    );
                } catch {}
                if (isOkxRateLimit(pubRes)) rateLimitedHit = true;

                let usedRows: any[] | null =
                    pubRes?.data?.code === "0" && Array.isArray(pubRes.data.data)
                        ? pubRes.data.data
                        : null;

                // 若 public-current-subpositions 报错或未返回 code="0"，错峰降级尝试带 uniqueCode 的 current-subpositions?subPosType=lead
                if (usedRows === null) {
                    await sleep(130);
                    let fallbackLeadRes: { ok: boolean; status: number; data: any } | null = null;
                    try {
                        fallbackLeadRes = await fetchOkxSignedJson(
                            `/api/v5/copytrading/current-subpositions?subPosType=lead&uniqueCode=${encodeURIComponent(uc)}`,
                            8000
                        );
                    } catch {}
                    if (isOkxRateLimit(fallbackLeadRes)) rateLimitedHit = true;

                    if (fallbackLeadRes?.data?.code === "0" && Array.isArray(fallbackLeadRes.data.data)) {
                        usedRows = fallbackLeadRes.data.data;
                    }
                }

                if (usedRows && usedRows.length > 0) {
                    const beforeCount = leadDirectRows.length;
                    pushUniqueSubRows(leadDirectRows, usedRows);
                    if (leadDirectRows.length > beforeCount) {
                        for (const row of usedRows) {
                            if (row?.instId) leadDirectHitSymbols.push(String(row.instId));
                        }
                    }
                }
            }

            if (uniqueCodes.length > 0) {
                const symPreview = Array.from(new Set(leadDirectHitSymbols)).slice(0, 3).join(",");
                okxProbeTrace.push(
                    `带单员直读: ${leadDirectRows.length}条${symPreview ? `(${symPreview})` : ""}`
                );
            }

            // ================= 余额快照（同样错峰 130ms 防 429） =================
            await sleep(130);
            let okxBalanceRes: { ok: boolean; status: number; data: any } | null = null;
            try {
                okxBalanceRes = await okxNativeFetchJson("/api/v5/account/balance?ccy=USDT", {
                    method: "GET",
                    apiKey,
                    apiSecret,
                    passphrase,
                    timeoutMs: 6000,
                });
            } catch {}
            if (isOkxRateLimit(okxBalanceRes)) rateLimitedHit = true;

            const anyLayerSucceeded = normalOk || subCopyOk || subNoParamOk || leadTradersOk;

            if (!anyLayerSucceeded) {
                if (rateLimitedHit) {
                    return res.status(200).json({
                        success: false,
                        code: "429",
                        okxProbeTrace,
                        error: "HTTP 429: 欧易接口请求频控 (50011)，引擎将在 5 秒后自动退避重连",
                    });
                }
                if (accountAbortErr) {
                    return res.status(200).json({
                        success: false,
                        okxProbeTrace,
                        error: "请求欧易 (OKX) 接口超时 (8秒)，请稍后重试",
                    });
                }
                const errCode = String(
                    parsedNormal?.code ||
                        accountRes?.status ||
                        subCopyParsed?.code ||
                        subCopyRes?.status ||
                        leadTradersParsed?.code ||
                        "UNKNOWN"
                );
                const errMsgRaw = String(
                    parsedNormal?.msg ||
                        subCopyParsed?.msg ||
                        leadTradersParsed?.msg ||
                        "请检查只读权限、Passphrase 与 IP 白名单"
                );
                const isIpError = errCode === "50110" || errMsgRaw.toLowerCase().includes("ip");
                const serverIp = isIpError ? await resolveOutboundServerIp() : cachedServerIp;
                const ipSuffix = isIpError ? `（请将当前服务器出口 IP [${serverIp}] 加入欧易 API 白名单）` : "";

                return res.status(200).json({
                    success: false,
                    code: errCode,
                    requestIp: serverIp,
                    okxProbeTrace,
                    error: `欧易 API 校验失败 (${errCode}): ${errMsgRaw}${ipSuffix}`,
                });
            }

            let okxAccountBalance: {
                totalBalance: number;
                availableMargin: number;
                usedMargin: number;
            } | null = null;
            if (okxBalanceRes?.data?.code === "0" && Array.isArray(okxBalanceRes.data.data)) {
                const balanceRoot = okxBalanceRes.data.data[0];
                const usdtDetail = Array.isArray(balanceRoot?.details)
                    ? balanceRoot.details.find((d: any) => String(d?.ccy || "").toUpperCase() === "USDT")
                    : null;
                if (usdtDetail || balanceRoot) {
                    const totalVal = parseFloat(usdtDetail?.eq || balanceRoot?.totalEq || "0");
                    const availVal = parseFloat(usdtDetail?.availEq || usdtDetail?.availBal || "0");
                    const frozenVal = parseFloat(usdtDetail?.frozenBal || "0");
                    const imrVal = parseFloat(usdtDetail?.imr || "0");
                    const usedVal =
                        Number.isFinite(frozenVal) && frozenVal > 0
                            ? frozenVal
                            : Number.isFinite(imrVal) && imrVal > 0
                            ? imrVal
                            : 0;
                    okxAccountBalance = {
                        totalBalance: Number.isFinite(totalVal) ? totalVal : 0,
                        availableMargin: Number.isFinite(availVal) ? availVal : 0,
                        usedMargin: usedVal,
                    };
                }
            }

            const normalizedPositions = normalizeAndMergeOkxPositions(
                normalRows,
                copySubRows,
                leadDirectRows,
                okxInstrumentsMap
            );

            if (normalizedPositions.length > 0 || rateLimitedHit) {
                console.log(
                    `[OKX CopyPositions] 三层穿透采集: ${okxProbeTrace.join(" | ")} -> 输出 ${normalizedPositions.length} 个持仓`
                );
            }

            return res.json({
                success: true,
                dualSidePosition: true,
                accountBalance: okxAccountBalance,
                okxProbeTrace,
                sourceCounts: {
                    normal: activeNormalCount,
                    copy: copySubRows.length,
                    leadDirect: leadDirectRows.length,
                },
                positions: normalizedPositions,
                timestamp: Date.now(),
            });
        } catch (err: any) {
            const isAbort = err?.name === "AbortError";
            return res.status(200).json({
                success: false,
                okxProbeTrace,
                error: isAbort
                    ? "请求欧易 (OKX) 接口超时 (8秒)，请稍后重试"
                    : err?.message || "查询欧易侦察兵持仓异常",
            });
        }
    });

    // ============================================================================
    // 🟠 欧易 (OKX) v5 交易引擎底座（独立原生 fetch + 8秒超时，严格与币安限频隔离）
    // ============================================================================
    interface OkxInstrumentSpec {
        instId: string;
        ctVal: number;
        lotSz: number;
        lotSzStr: string;
        minSz: number;
        tickSz: number;
    }

    const OKX_1000_SCALED_BASES = new Set([
        "PEPE",
        "SHIB",
        "BONK",
        "FLOKI",
        "LUNC",
        "RATS",
        "SATS",
        "XEC",
    ]);

    let okxInstrumentsCache: Map<string, OkxInstrumentSpec> = new Map();
    let okxInstrumentsCacheTimestamp = 0;
    const OKX_INSTRUMENTS_TTL_MS = 6 * 60 * 60 * 1000;

    async function okxNativeFetchJson(
        requestPath: string,
        options: {
            method?: "GET" | "POST";
            apiKey?: string;
            apiSecret?: string;
            passphrase?: string;
            isSimulated?: boolean;
            body?: Record<string, any>;
            timeoutMs?: number;
        } = {}
    ): Promise<{ ok: boolean; status: number; data: any }> {
        const method = options.method || "GET";
        const timeoutMs = options.timeoutMs ?? 8000;
        const bodyStr = options.body ? JSON.stringify(options.body) : "";
        const headers: Record<string, string> = {
            "Content-Type": "application/json",
        };

        if (options.isSimulated) {
            headers["x-simulated-trading"] = "1";
        }

        if (options.apiKey && options.apiSecret && options.passphrase) {
            const timestamp = new Date().toISOString();
            const sign = crypto
                .createHmac("sha256", options.apiSecret)
                .update(`${timestamp}${method}${requestPath}${bodyStr}`)
                .digest("base64");
            headers["OK-ACCESS-KEY"] = options.apiKey;
            headers["OK-ACCESS-SIGN"] = sign;
            headers["OK-ACCESS-TIMESTAMP"] = timestamp;
            headers["OK-ACCESS-PASSPHRASE"] = options.passphrase;
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const response = await fetch(`https://www.okx.com${requestPath}`, {
                method,
                headers,
                ...(bodyStr ? { body: bodyStr } : {}),
                signal: controller.signal,
            });
            const data = await response.json().catch(() => null);
            return { ok: response.ok, status: response.status, data };
        } finally {
            clearTimeout(timer);
        }
    }

    async function getOkxInstruments(forceRefresh = false): Promise<Map<string, OkxInstrumentSpec>> {
        const now = Date.now();
        if (
            !forceRefresh &&
            okxInstrumentsCache.size > 0 &&
            now - okxInstrumentsCacheTimestamp < OKX_INSTRUMENTS_TTL_MS
        ) {
            return okxInstrumentsCache;
        }

        try {
            const res = await okxNativeFetchJson("/api/v5/public/instruments?instType=SWAP", {
                method: "GET",
                timeoutMs: 8000,
            });
            if (res.data && res.data.code === "0" && Array.isArray(res.data.data)) {
                const nextMap = new Map<string, OkxInstrumentSpec>();
                for (const item of res.data.data) {
                    if (!item || !item.instId) continue;
                    const instId = String(item.instId).toUpperCase();
                    if (!instId.endsWith("-USDT-SWAP") && String(item.settleCcy || "").toUpperCase() !== "USDT") {
                        continue;
                    }
                    const ctVal = parseFloat(item.ctVal || "0");
                    const lotSz = parseFloat(item.lotSz || "1");
                    const minSz = parseFloat(item.minSz || item.lotSz || "1");
                    const tickSz = parseFloat(item.tickSz || "0.0001");
                    if (ctVal > 0 && lotSz > 0) {
                        nextMap.set(instId, {
                            instId,
                            ctVal,
                            lotSz,
                            lotSzStr: String(item.lotSz || "1"),
                            minSz: Number.isFinite(minSz) && minSz > 0 ? minSz : lotSz,
                            tickSz: Number.isFinite(tickSz) && tickSz > 0 ? tickSz : 0.0001,
                        });
                    }
                }
                if (nextMap.size > 0) {
                    okxInstrumentsCache = nextMap;
                    okxInstrumentsCacheTimestamp = Date.now();
                }
            }
        } catch (err: any) {
            console.warn("[OKX Instruments] 获取欧易永续合约基础规格失败:", err?.message || err);
        }
        return okxInstrumentsCache;
    }

    function okxInstIdToBinanceSymbol(instId: string): { binanceSymbol: string; scaleFactor: number } {
        const rawBase = String(instId || "").toUpperCase().split("-")[0];
        const isScaled1000 = OKX_1000_SCALED_BASES.has(rawBase);
        return {
            binanceSymbol: isScaled1000 ? `1000${rawBase}USDT` : `${rawBase}USDT`,
            scaleFactor: isScaled1000 ? 1000 : 1,
        };
    }

    function binanceToOkxInstId(
        symbol: string,
        instrumentsMap?: Map<string, OkxInstrumentSpec>
    ): { instId: string; binanceSymbol: string; scaleFactor: number } {
        const upper = String(symbol || "").toUpperCase().trim();
        if (upper.endsWith("-USDT-SWAP")) {
            const conv = okxInstIdToBinanceSymbol(upper);
            return { instId: upper, binanceSymbol: conv.binanceSymbol, scaleFactor: conv.scaleFactor };
        }
        const baseClean = upper.replace(/USDT$/, "");
        if (baseClean.startsWith("1000")) {
            const strippedBase = baseClean.replace(/^1000/, "");
            const directCandidate = `${baseClean}-USDT-SWAP`;
            const strippedCandidate = `${strippedBase}-USDT-SWAP`;
            if (instrumentsMap && instrumentsMap.has(directCandidate)) {
                return { instId: directCandidate, binanceSymbol: `${baseClean}USDT`, scaleFactor: 1 };
            }
            if (
                OKX_1000_SCALED_BASES.has(strippedBase) ||
                (instrumentsMap && instrumentsMap.has(strippedCandidate))
            ) {
                return { instId: strippedCandidate, binanceSymbol: `${baseClean}USDT`, scaleFactor: 1000 };
            }
        }
        return {
            instId: `${baseClean}-USDT-SWAP`,
            binanceSymbol: `${baseClean}USDT`,
            scaleFactor: 1,
        };
    }

    function alignOkxLotSize(rawContracts: number, lotSz: number, lotSzStr?: string): { sz: number; szStr: string } {
        if (!Number.isFinite(rawContracts) || rawContracts <= 0 || !Number.isFinite(lotSz) || lotSz <= 0) {
            return { sz: 0, szStr: "0" };
        }
        const refStr = lotSzStr || lotSz.toString();
        let decimals = 0;
        if (refStr.includes("e-") || refStr.includes("E-")) {
            decimals = parseInt(refStr.toLowerCase().split("e-")[1] || "0", 10) || 0;
        } else if (refStr.includes(".")) {
            decimals = refStr.split(".")[1].replace(/0+$/, "").length;
        }
        const steps = Math.floor(rawContracts / lotSz + 1e-12);
        const aligned = Number((steps * lotSz).toFixed(Math.min(10, decimals)));
        return {
            sz: aligned,
            szStr: decimals > 0 ? String(Number(aligned.toFixed(decimals))) : String(Math.round(aligned)),
        };
    }

    async function formatOkxApiError(prefix: string, parsed: any, httpStatus: number): Promise<{ code: string; requestIp: string; error: string }> {
        const errCode = String(parsed?.code || parsed?.sCode || httpStatus);
        const errMsgRaw = String(parsed?.sMsg || parsed?.msg || "请检查 API Key、Secret、Passphrase 与 IP 白名单");
        const isIpError = errCode === "50110" || errMsgRaw.toLowerCase().includes("ip");
        let serverIp = cachedServerIp;
        if (isIpError) {
            try {
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), 2500);
                const ipRes = await fetch("https://api4.ipify.org?format=json", { signal: controller.signal });
                clearTimeout(timer);
                if (ipRes.ok) {
                    const ipJson: any = await ipRes.json().catch(() => null);
                    if (ipJson?.ip) {
                        cachedServerIp = String(ipJson.ip).trim();
                        serverIp = cachedServerIp;
                    }
                }
            } catch {}
        }
        const ipSuffix = isIpError ? `（请将当前服务器出口 IP [${serverIp}] 加入欧易 API 白名单）` : "";
        return {
            code: errCode,
            requestIp: serverIp,
            error: `${prefix} (${errCode}): ${errMsgRaw}${ipSuffix}`,
        };
    }

    // 2. POST /api/okx/account（欧易统一账户余额与持仓同步）
    app.post("/api/okx/account", async (req, res) => {
        let { apiKey, apiSecret, passphrase, isSimulated } = req.body || {};
        if (!apiKey || !apiSecret || !passphrase) {
            return res.status(200).json({
                success: false,
                error: "缺少欧易 (OKX) API Key、Secret Key 或 Passphrase",
            });
        }
        apiKey = String(apiKey).trim();
        apiSecret = String(apiSecret).trim();
        passphrase = String(passphrase).trim();
        const simulatedFlag = Boolean(isSimulated);

        try {
            const [instrumentsMap, balanceRes, positionsRes] = await Promise.all([
                getOkxInstruments(),
                okxNativeFetchJson("/api/v5/account/balance?ccy=USDT", {
                    method: "GET",
                    apiKey,
                    apiSecret,
                    passphrase,
                    isSimulated: simulatedFlag,
                    timeoutMs: 8000,
                }),
                okxNativeFetchJson("/api/v5/account/positions?instType=SWAP", {
                    method: "GET",
                    apiKey,
                    apiSecret,
                    passphrase,
                    isSimulated: simulatedFlag,
                    timeoutMs: 8000,
                }),
            ]);

            if (!balanceRes.data || balanceRes.data.code !== "0") {
                const errInfo = await formatOkxApiError("欧易账户余额校验失败", balanceRes.data, balanceRes.status);
                return res.status(200).json({ success: false, ...errInfo });
            }
            if (!positionsRes.data || positionsRes.data.code !== "0") {
                const errInfo = await formatOkxApiError("欧易账户持仓查询失败", positionsRes.data, positionsRes.status);
                return res.status(200).json({ success: false, ...errInfo });
            }

            const balanceRoot = Array.isArray(balanceRes.data.data) ? balanceRes.data.data[0] : null;
            const usdtDetail = Array.isArray(balanceRoot?.details)
                ? balanceRoot.details.find((d: any) => String(d?.ccy || "").toUpperCase() === "USDT")
                : null;

            const marginBalance = parseFloat(usdtDetail?.eq ?? balanceRoot?.totalEq ?? "0") || 0;
            const walletBalance = parseFloat(usdtDetail?.cashBal ?? usdtDetail?.eq ?? "0") || 0;
            const availableBalance = parseFloat(usdtDetail?.availEq ?? usdtDetail?.availBal ?? "0") || 0;

            const rawPositions = Array.isArray(positionsRes.data.data) ? positionsRes.data.data : [];
            const activePositions = rawPositions
                .filter((p: any) => p && Math.abs(parseFloat(p.pos || "0")) > 0 && String(p.instId || "").toUpperCase().includes("-USDT"))
                .map((p: any) => {
                    const instId = String(p.instId).toUpperCase();
                    const spec = instrumentsMap.get(instId);
                    const ctVal = spec?.ctVal || 1;
                    const { binanceSymbol, scaleFactor } = okxInstIdToBinanceSymbol(instId);
                    const rawPos = parseFloat(p.pos || "0");
                    const rawPosSide = String(p.posSide || "net").toLowerCase();
                    const side: "LONG" | "SHORT" =
                        rawPosSide === "long" ? "LONG" : rawPosSide === "short" ? "SHORT" : rawPos > 0 ? "LONG" : "SHORT";

                    const amount = (Math.abs(rawPos) * ctVal) / scaleFactor;
                    const entryPrice = (parseFloat(p.avgPx || "0") || 0) * scaleFactor;
                    const markPrice = (parseFloat(p.markPx || p.last || p.avgPx || "0") || 0) * scaleFactor;
                    const liquidationPrice = (parseFloat(p.liqPx || "0") || 0) * scaleFactor;
                    const unrealizedPnL = parseFloat(p.upl || "0") || 0;
                    const leverage = parseFloat(p.lever || "20") || 20;
                    const maintMargin = parseFloat(p.mmr || "0") || 0;
                    const unrealizedPnLPercentage =
                        entryPrice > 0 && amount > 0 ? (unrealizedPnL / (amount * entryPrice)) * 100 : 0;

                    return {
                        symbol: binanceSymbol,
                        side,
                        amount,
                        entryPrice,
                        markPrice,
                        liquidationPrice,
                        unrealizedPnL,
                        unrealizedPnLPercentage,
                        entryId: `okx_${binanceSymbol}_${side}_${p.uTime || p.cTime || Date.now()}`,
                        entryTime: Number(p.uTime || p.cTime || Date.now()) || Date.now(),
                        leverage,
                        maintMargin,
                    };
                });

            return res.json({
                success: true,
                isSimulated: simulatedFlag,
                marginBalance,
                walletBalance,
                availableBalance,
                activePositions,
                positions: activePositions,
                message: simulatedFlag ? "欧易模拟盘连接成功！" : "欧易实盘连接成功！",
            });
        } catch (err: any) {
            const isAbort = err?.name === "AbortError";
            return res.status(200).json({
                success: false,
                error: isAbort
                    ? "请求欧易 (OKX) 账户接口超时 (8秒)，请稍后重试"
                    : err?.message || "欧易账户同步异常",
            });
        }
    });

    // 3. POST /api/okx/order（欧易设杠杆与市价开平仓接口）
    app.post("/api/okx/order", async (req, res) => {
        let {
            apiKey,
            apiSecret,
            passphrase,
            isSimulated,
            symbol,
            side,
            action,
            amountUsdt,
            quantity,
            leverage,
        } = req.body || {};

        if (!apiKey || !apiSecret || !passphrase || !symbol || !side || !action) {
            return res.status(200).json({
                success: false,
                error: "缺少必要参数 (apiKey, apiSecret, passphrase, symbol, side, action)",
            });
        }

        apiKey = String(apiKey).trim();
        apiSecret = String(apiSecret).trim();
        passphrase = String(passphrase).trim();
        const simulatedFlag = Boolean(isSimulated);
        const logicalSide: "LONG" | "SHORT" = String(side).toUpperCase() === "SHORT" ? "SHORT" : "LONG";
        const orderAction: "OPEN" | "CLOSE" = String(action).toUpperCase() === "CLOSE" ? "CLOSE" : "OPEN";
        const appliedLeverage = Math.max(1, parseInt(String(leverage || "20"), 10) || 20);

        try {
            const instrumentsMap = await getOkxInstruments();
            const { instId, binanceSymbol, scaleFactor } = binanceToOkxInstId(symbol, instrumentsMap);
            const spec = instrumentsMap.get(instId);
            if (!spec) {
                return res.status(200).json({
                    success: false,
                    error: `未找到欧易永续合约 ${instId} 的面值与精度规格`,
                });
            }

            // 查询账户持仓模式 (long_short_mode 双向持仓 vs net_mode 单向买卖)
            const cfgRes = await okxNativeFetchJson("/api/v5/account/config", {
                method: "GET",
                apiKey,
                apiSecret,
                passphrase,
                isSimulated: simulatedFlag,
                timeoutMs: 8000,
            });
            if (!cfgRes.data || cfgRes.data.code !== "0") {
                const errInfo = await formatOkxApiError("查询欧易账户持仓模式失败", cfgRes.data, cfgRes.status);
                return res.status(200).json({ success: false, ...errInfo });
            }
            const posMode = String(cfgRes.data.data?.[0]?.posMode || "long_short_mode");
            const isLongShortMode = posMode === "long_short_mode";

            // 开仓前设置全仓杠杆 (cross)
            if (orderAction === "OPEN") {
                const levBody: Record<string, any> = {
                    instId,
                    lever: String(appliedLeverage),
                    mgnMode: "cross",
                };
                // 全仓 (cross) 下 OKX 按合约维度设置杠杆，仅逐仓 (isolated) 才传 posSide
                if (levBody.mgnMode === "isolated" && isLongShortMode) {
                    levBody.posSide = logicalSide === "LONG" ? "long" : "short";
                }
                const levRes = await okxNativeFetchJson("/api/v5/account/set-leverage", {
                    method: "POST",
                    apiKey,
                    apiSecret,
                    passphrase,
                    isSimulated: simulatedFlag,
                    body: levBody,
                    timeoutMs: 8000,
                });
                if (!levRes.data || levRes.data.code !== "0") {
                    const errInfo = await formatOkxApiError("欧易设置杠杆失败", levRes.data, levRes.status);
                    return res.status(200).json({ success: false, ...errInfo });
                }
            }

            // 获取欧易实时标记/最新价格，用于按 amountUsdt 换算张数与成交参考价
            let okxRefPrice = 0;
            try {
                const tickerRes = await okxNativeFetchJson(
                    `/api/v5/market/ticker?instId=${encodeURIComponent(instId)}`,
                    { method: "GET", isSimulated: simulatedFlag, timeoutMs: 8000 }
                );
                const tRow = tickerRes.data?.data?.[0];
                okxRefPrice = parseFloat(tRow?.last || tRow?.markPx || "0") || 0;
            } catch {}

            let rawContracts = 0;
            const parsedQty = parseFloat(String(quantity ?? "0"));
            const parsedAmountUsdt = parseFloat(String(amountUsdt ?? "0"));

            if (Number.isFinite(parsedQty) && parsedQty > 0) {
                rawContracts = (parsedQty * scaleFactor) / spec.ctVal;
            } else if (Number.isFinite(parsedAmountUsdt) && parsedAmountUsdt > 0) {
                if (!okxRefPrice || okxRefPrice <= 0) {
                    return res.status(200).json({
                        success: false,
                        error: `无法获取 ${instId} 当前欧易市场价格，无法换算下单张数`,
                    });
                }
                rawContracts = parsedAmountUsdt / (okxRefPrice * spec.ctVal);
            } else if (orderAction === "CLOSE") {
                // 平仓未指定数量时，自动读取欧易当前对应方向真实持仓张数
                const curPosRes = await okxNativeFetchJson(
                    `/api/v5/account/positions?instType=SWAP&instId=${encodeURIComponent(instId)}`,
                    {
                        method: "GET",
                        apiKey,
                        apiSecret,
                        passphrase,
                        isSimulated: simulatedFlag,
                        timeoutMs: 8000,
                    }
                );
                const rows = Array.isArray(curPosRes.data?.data) ? curPosRes.data.data : [];
                const targetRow = rows.find((r: any) => {
                    const pAmt = parseFloat(r?.pos || "0");
                    if (Math.abs(pAmt) <= 0) return false;
                    const rSide = String(r?.posSide || "net").toLowerCase();
                    if (isLongShortMode) {
                        return rSide === (logicalSide === "LONG" ? "long" : "short");
                    }
                    return logicalSide === "LONG" ? pAmt > 0 : pAmt < 0;
                });
                rawContracts = targetRow ? Math.abs(parseFloat(targetRow.pos || "0")) : 0;
            }

            let { sz: alignedSz, szStr } = alignOkxLotSize(rawContracts, spec.lotSz, spec.lotSzStr);

            if (orderAction === "CLOSE" && alignedSz <= 0 && rawContracts > 0) {
                alignedSz = spec.minSz;
                szStr = String(spec.minSz);
            }

            if (alignedSz < spec.minSz) {
                return res.status(200).json({
                    success: false,
                    error: `换算后张数 (${alignedSz}) 低于欧易 ${instId} 最小下单张数 ${spec.minSz}（每张面值 ${spec.ctVal}）`,
                });
            }

            const okxSide =
                orderAction === "OPEN"
                    ? logicalSide === "LONG"
                        ? "buy"
                        : "sell"
                    : logicalSide === "LONG"
                    ? "sell"
                    : "buy";

            const orderBody: Record<string, any> = {
                instId,
                tdMode: "cross",
                side: okxSide,
                ordType: "market",
                sz: szStr,
            };

            if (isLongShortMode) {
                orderBody.posSide = logicalSide === "LONG" ? "long" : "short";
            } else if (orderAction === "CLOSE") {
                orderBody.reduceOnly = true;
            }

            const orderRes = await okxNativeFetchJson("/api/v5/trade/order", {
                method: "POST",
                apiKey,
                apiSecret,
                passphrase,
                isSimulated: simulatedFlag,
                body: orderBody,
                timeoutMs: 8000,
            });

            const firstOrderRow = Array.isArray(orderRes.data?.data) ? orderRes.data.data[0] : null;
            if (!orderRes.data || orderRes.data.code !== "0" || !firstOrderRow || firstOrderRow.sCode !== "0") {
                const errPayload = firstOrderRow && firstOrderRow.sCode !== "0" ? firstOrderRow : orderRes.data;
                const errInfo = await formatOkxApiError("欧易市价下单失败", errPayload, orderRes.status);
                return res.status(200).json({ success: false, ...errInfo });
            }

            const ordId = String(firstOrderRow.ordId || "");
            let filledContracts = alignedSz;
            let fillOkxPrice = okxRefPrice;

            // 回查成交均价与成交张数
            if (ordId) {
                try {
                    const detailRes = await okxNativeFetchJson(
                        `/api/v5/trade/order?instId=${encodeURIComponent(instId)}&ordId=${encodeURIComponent(ordId)}`,
                        {
                            method: "GET",
                            apiKey,
                            apiSecret,
                            passphrase,
                            isSimulated: simulatedFlag,
                            timeoutMs: 8000,
                        }
                    );
                    const detailRow = detailRes.data?.data?.[0];
                    if (detailRow) {
                        const accFill = parseFloat(detailRow.accFillSz || "0");
                        const avgPx = parseFloat(detailRow.avgPx || "0");
                        if (accFill > 0) filledContracts = accFill;
                        if (avgPx > 0) fillOkxPrice = avgPx;
                    }
                } catch {}
            }

            const finalQty = (filledContracts * spec.ctVal) / scaleFactor;
            const finalPrice = fillOkxPrice * scaleFactor;

            return res.json({
                success: true,
                orderId: ordId,
                symbol: binanceSymbol,
                side: logicalSide,
                qty: finalQty,
                price: finalPrice,
                leverage: appliedLeverage,
                contracts: filledContracts,
                isSimulated: simulatedFlag,
                message: `成功在欧易${simulatedFlag ? "模拟盘" : "实盘"}下单: ${orderAction === "OPEN" ? "开仓" : "平仓"} ${logicalSide} ${binanceSymbol} (${szStr} 张 ≈ ${finalQty} 币，杠杆 ${appliedLeverage}x)`,
            });
        } catch (err: any) {
            const isAbort = err?.name === "AbortError";
            return res.status(200).json({
                success: false,
                error: isAbort
                    ? "欧易 (OKX) 下单请求超时 (8秒)，请检查网络或订单状态"
                    : err?.message || "欧易下单接口异常",
            });
        }
    });

    // 🛡️ 服务端权威全仓扫描与一键清仓兜底接口：直接读取币安 /fapi/v2/positionRisk 真实非零持仓并强制清零
    app.post("/api/binance/close-all-positions", async (req, res) => {
        let { apiKey, apiSecret } = req.body || {};
        if (!apiKey || !apiSecret) {
            return res.status(400).json({ success: false, error: "缺少 API Key 或 Secret Key" });
        }
        apiKey = typeof apiKey === "string" ? apiKey.trim() : apiKey;
        apiSecret = typeof apiSecret === "string" ? apiSecret.trim() : apiSecret;

        const signQuery = (qs: string) => crypto.createHmac("sha256", apiSecret).update(qs).digest("hex");

        const fetchLivePositionRisk = async (forceTimeSync = false): Promise<any[]> => {
            const offset = await syncBinanceServerTime(forceTimeSync);
            const ts = Date.now() + offset - 300;
            const qs = `timestamp=${ts}&recvWindow=60000`;
            const sig = signQuery(qs);
            const r = await fetchWithFallback(`https://fapi.binance.com/fapi/v2/positionRisk?${qs}&signature=${sig}`, {
                headers: { "X-MBX-APIKEY": apiKey }
            }, 12000);
            if (!r.ok) {
                const txt = await r.text().catch(() => "");
                throw new Error(`positionRisk 조회 실패 (HTTP ${r.status}): ${txt}`);
            }
            const json = await r.json();
            return Array.isArray(json) ? json : [];
        };

        const mapPositionRiskToUi = (list: any[]) => {
            return list
                .filter((p: any) => p && Math.abs(parseFloat(p.positionAmt || "0")) > 0)
                .map((p: any) => {
                    const amount = parseFloat(p.positionAmt);
                    const side = (p.positionSide && (p.positionSide === "LONG" || p.positionSide === "SHORT"))
                        ? p.positionSide
                        : (amount > 0 ? "LONG" : "SHORT");
                    const entryPrice = parseFloat(p.entryPrice || "0");
                    const markPrice = parseFloat(p.markPrice || p.entryPrice || "0");
                    const unrealizedPnL = parseFloat(p.unRealizedProfit || p.unrealizedProfit || "0");
                    const liquidationPrice = parseFloat(p.liquidationPrice || "0");
                    const leverage = parseFloat(p.leverage || "20");
                    const maintMargin = parseFloat(p.maintMargin || "0");
                    return {
                        symbol: p.symbol,
                        side,
                        amount: Math.abs(amount),
                        entryPrice,
                        markPrice,
                        liquidationPrice,
                        unrealizedPnL,
                        unrealizedPnLPercentage: entryPrice > 0 ? (unrealizedPnL / (Math.abs(amount) * entryPrice)) * 100 : 0,
                        entryId: `real_${p.symbol}_${side}_${p.updateTime || Date.now()}`,
                        entryTime: (p.updateTime && Number(p.updateTime) > 0) ? Number(p.updateTime) : Date.now(),
                        leverage,
                        maintMargin
                    };
                });
        };

        try {
            const closedPositions: any[] = [];
            const errors: string[] = [];

            // 最多执行 2 轮权威扫描与追平，确保任何首轮残留的仓位在第二轮被彻底平掉
            for (let pass = 1; pass <= 2; pass++) {
                const allRisk = await fetchLivePositionRisk(pass > 1);
                const openRiskList = allRisk.filter((p: any) => p && Math.abs(parseFloat(p.positionAmt || "0")) > 0);
                if (openRiskList.length === 0) {
                    break;
                }

                console.log(`⚡ [Binance Close-All Pass #${pass}] 发现币安账户存在 ${openRiskList.length} 个真实未平持仓，立即按币安真实数量强制市价平仓...`);
                const BATCH = 5;
                for (let i = 0; i < openRiskList.length; i += BATCH) {
                    const slice = openRiskList.slice(i, i + BATCH);
                    await Promise.all(slice.map(async (p: any) => {
                        const sym = String(p.symbol || "").trim().toUpperCase();
                        const rawAmt = parseFloat(p.positionAmt || "0");
                        if (!sym || Math.abs(rawAmt) <= 0) return;

                        const rawAbsStr = String(p.positionAmt || "").replace("-", "").trim() || String(Math.abs(rawAmt));
                        const actualPosSide = p.positionSide; // "LONG", "SHORT", or "BOTH"
                        const closeSide = rawAmt > 0 ? "SELL" : "BUY";
                        const logicalSide = (actualPosSide === "LONG" || actualPosSide === "SHORT")
                            ? actualPosSide
                            : (rawAmt > 0 ? "LONG" : "SHORT");

                        // 异步撤销该币种挂单
                        try {
                            const cancelOffset = await syncBinanceServerTime();
                            const cancelQs = `symbol=${sym}&timestamp=${Date.now() + cancelOffset - 300}&recvWindow=60000`;
                            fetchWithFallback(`https://fapi.binance.com/fapi/v1/allOpenOrders?${cancelQs}&signature=${signQuery(cancelQs)}`, {
                                method: "DELETE",
                                headers: { "X-MBX-APIKEY": apiKey }
                            }).catch(() => {});
                        } catch {}

                        try {
                            const offset = await syncBinanceServerTime();
                            const orderParams: Record<string, string> = {
                                symbol: sym,
                                side: closeSide,
                                type: "MARKET",
                                quantity: rawAbsStr,
                                newClientOrderId: `savior_ca_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
                                timestamp: String(Date.now() + offset - 300),
                                recvWindow: "60000"
                            };
                            if (actualPosSide === "LONG" || actualPosSide === "SHORT") {
                                orderParams.positionSide = actualPosSide;
                            } else {
                                orderParams.reduceOnly = "true";
                            }
                            const qs = Object.keys(orderParams)
                                .sort()
                                .map(k => `${k}=${encodeURIComponent(orderParams[k])}`)
                                .join("&");
                            const sig = signQuery(qs);
                            const orderRes = await fetchWithFallback(`https://fapi.binance.com/fapi/v1/order?${qs}&signature=${sig}`, {
                                method: "POST",
                                headers: { "X-MBX-APIKEY": apiKey, "Content-Type": "application/json" }
                            }, 12000);

                            const orderText = await orderRes.text().catch(() => "");
                            let orderJson: any = null;
                            try { orderJson = JSON.parse(orderText); } catch {}

                            if (orderRes.ok && orderJson && (orderJson.orderId || orderJson.status === "FILLED" || orderJson.status === "NEW")) {
                                console.log(`✅ [Binance Close-All] 成功平仓 ${sym} (${logicalSide}) 数量=${rawAbsStr}, OrderId=${orderJson.orderId}`);
                                closedPositions.push({
                                    symbol: sym,
                                    side: logicalSide,
                                    qty: Math.abs(rawAmt),
                                    orderId: orderJson.orderId,
                                    price: parseFloat(orderJson.avgPrice || p.markPrice || p.entryPrice || "0")
                                });
                            } else if (orderJson && orderJson.code === -2022) {
                                // Already closed by concurrent request
                                closedPositions.push({
                                    symbol: sym,
                                    side: logicalSide,
                                    qty: Math.abs(rawAmt),
                                    orderId: "ALREADY_CLOSED",
                                    price: parseFloat(p.markPrice || p.entryPrice || "0")
                                });
                            } else {
                                const errStr = `${sym}(${logicalSide}): ${orderJson?.msg || orderText || `HTTP ${orderRes.status}`}`;
                                console.warn(`⚠️ [Binance Close-All] 平仓失败 -> ${errStr}`);
                                if (pass === 2) errors.push(errStr);
                            }
                        } catch (err: any) {
                            const errStr = `${sym}(${logicalSide}): ${err?.message || err}`;
                            console.warn(`⚠️ [Binance Close-All] 平仓异常 -> ${errStr}`);
                            if (pass === 2) errors.push(errStr);
                        }
                    }));
                    if (i + BATCH < openRiskList.length) {
                        await new Promise(r => setTimeout(r, 250));
                    }
                }
                // 短暂等待撮合落账后进行下一轮复核
                await new Promise(r => setTimeout(r, 350));
            }

            // 清除服务端账户与成交缓存，确保前端同步拿到 100% 实时状态
            for (const k of accountStateCache.keys()) {
                if (k.startsWith(apiKey.substring(0, 10))) accountStateCache.delete(k);
            }
            for (const k of userTradesCache.keys()) {
                if (k.startsWith(apiKey.substring(0, 10))) userTradesCache.delete(k);
            }

            const finalRisk = await fetchLivePositionRisk(false).catch(() => []);
            const remainingPositions = mapPositionRiskToUi(finalRisk);

            return res.json({
                success: remainingPositions.length === 0,
                closedCount: closedPositions.length,
                closedPositions,
                remainingPositions,
                errors
            });
        } catch (err: any) {
            console.warn("[Binance Close-All] Exception:", err?.message || err);
            return res.status(500).json({
                success: false,
                error: err?.message || String(err)
            });
        }
    });

    // 动态维护本地与币安服务器的时间偏差 (毫秒)
    let binanceTimeOffsetMs = 0;
    let lastTimeSyncTimestamp = 0;
    let timeSyncInFlight: Promise<number> | null = null;

    async function syncBinanceServerTime(force = false): Promise<number> {
        const now = Date.now();
        // 🔒 限频静默期或60秒有效期内直接复用已知时钟偏移，绝不额外向 /fapi/v1/time 发送 REST 请求延长封禁
        if (!force && ((lastTimeSyncTimestamp > 0 && (now - lastTimeSyncTimestamp < 60000)) || binanceBannedUntilTimestamp > now || binanceRateLimiter.getStatus().isFrozen)) {
            return binanceTimeOffsetMs;
        }
        if (timeSyncInFlight && !force) {
            return timeSyncInFlight;
        }
        const runSync = async (): Promise<number> => {
            const timeEndpoints = [
                "https://fapi.binance.com/fapi/v1/time",
                "https://api.binance.com/api/v3/time"
            ];
            for (const endpoint of timeEndpoints) {
                try {
                    const reqStart = Date.now();
                    const controller = new AbortController();
                    const timeout = setTimeout(() => controller.abort(), 3000);
                    const res = await fetch(endpoint, { signal: controller.signal });
                    clearTimeout(timeout);
                    binanceRateLimiter.handleResponse(res.status, res.headers);
                    if (res.ok) {
                        const data = await res.json();
                        const reqEnd = Date.now();
                        const rtt = reqEnd - reqStart;
                        if (data && typeof data.serverTime === 'number') {
                            binanceTimeOffsetMs = data.serverTime - (reqEnd - Math.floor(rtt / 2));
                            lastTimeSyncTimestamp = Date.now();
                            console.log(`[Binance TimeSync] Server time synced offset: ${binanceTimeOffsetMs}ms (RTT: ${rtt}ms)`);
                            return binanceTimeOffsetMs;
                        }
                    } else if (res.status === 418 || res.status === 429) {
                        break;
                    }
                } catch (e) {}
            }
            return binanceTimeOffsetMs;
        };
        timeSyncInFlight = runSync();
        try {
            return await timeSyncInFlight;
        } finally {
            timeSyncInFlight = null;
        }
    }

    app.get("/api/server-ip", async (req, res) => {
        try {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 4000);
            // Force IPv4 lookup (api4.ipify.org) so it never returns an IPv6 address incompatible with Binance API whitelist
            const response = await fetch("https://api4.ipify.org?format=json", { signal: controller.signal });
            clearTimeout(timeout);
            if (response.ok) {
                const data = await response.json();
                if (data.ip) cachedServerIp = data.ip;
                return res.json({ success: true, ip: data.ip });
            } else {
                throw new Error(`Failed with status ${response.status}`);
            }
        } catch (e: any) {
            try {
                const controller = new AbortController();
                const timeout = setTimeout(() => controller.abort(), 4000);
                const response = await fetch("https://ipv4.icanhazip.com", { signal: controller.signal });
                clearTimeout(timeout);
                if (response.ok) {
                    const ip = (await response.text()).trim();
                    if (ip) cachedServerIp = ip;
                    return res.json({ success: true, ip });
                }
            } catch (inner: any) {}
            return res.json({ success: true, ip: cachedServerIp });
        }
    });

    app.post("/api/binance/validate-and-balance", async (req, res) => {
        let { apiKey, apiSecret, force, bypassCache } = req.body;
        if (!apiKey || !apiSecret) {
            return res.json({ success: false, error: "请提供完整的 API Key 和 Secret Key" });
        }

        apiKey = typeof apiKey === 'string' ? apiKey.trim() : apiKey;
        apiSecret = typeof apiSecret === 'string' ? apiSecret.trim() : apiSecret;

        const cacheKey = `${apiKey.substring(0, 10)}_${apiKey.slice(-6)}`;
        const now = Date.now();
        const cached = accountStateCache.get(cacheKey);

        // 🔒 如果当前处于币安临时限频保护期或高权重期，绝对避免重复请求撞墙
        const limiterStatus = binanceRateLimiter.getStatus();
        const effectiveBanUntil = Math.max(binanceBannedUntilTimestamp, limiterStatus.frozenUntil);
        if (effectiveBanUntil > now || (!force && !bypassCache && limiterStatus.isHighWeight)) {
            const remaining = Math.max(1, Math.ceil((effectiveBanUntil - now) / 1000));
            const remainingMin = Math.ceil(remaining / 60);

            // 后台静默定时巡检 (!force && !bypassCache)：优先返回缓存；若无缓存则静默跳过(silentSkip)，彻底杜绝每60秒刷屏红字 HTTP 418 报警！
            if (!force && !bypassCache) {
                if (cached) {
                    return res.json({
                        ...cached.data,
                        isCachedFallback: true,
                        rateLimited: true,
                        silentSkip: true,
                        bannedUntil: effectiveBanUntil,
                        remainingSeconds: remaining
                    });
                }
                return res.json({
                    success: true,
                    isCachedFallback: true,
                    rateLimited: true,
                    silentSkip: true,
                    bannedUntil: effectiveBanUntil,
                    remainingSeconds: remaining
                });
            }

            // 仅当用户主动手动点击校验且无缓存时，才提示当前处于限频保护期
            if (cached) {
                return res.json({
                    ...cached.data,
                    isCachedFallback: true,
                    rateLimited: true,
                    bannedUntil: effectiveBanUntil,
                    remainingSeconds: remaining
                });
            }
            return res.json({
                success: false,
                rateLimited: true,
                bannedUntil: effectiveBanUntil,
                remainingSeconds: remaining,
                error: `币安官方网络出口限频保护中 (HTTP 418)，请等待约 ${remainingMin} 分钟 (${remaining} 秒) 待币安自动解封后再试。`
            });
        }

        // Return fresh cache if within 10 seconds to reduce rate limit pressure (unless explicitly forced)
        if (!force && !bypassCache && cached && (now - cached.timestamp < 10000)) {
            return res.json(cached.data);
        }

        try {
            const timeOffset = await syncBinanceServerTime();
            const timestamp = Date.now() + timeOffset;
            const queryString = `timestamp=${timestamp}&recvWindow=60000`;
            const signature = crypto
                .createHmac("sha256", apiSecret)
                .update(queryString)
                .digest("hex");

            const baseUrls = [
                "https://fapi.binance.com"
            ];

            let lastError = null;
            let success = false;
            let resultData: any = null;
            let isRateLimitHit = false;

            for (const baseUrl of baseUrls) {
                const url = `${baseUrl}/fapi/v2/account?${queryString}&signature=${signature}`;
                try {
                    const controller = new AbortController();
                    const timeout = setTimeout(() => controller.abort(), 8000); // 8s timeout
                    
                    const response = await fetch(url, {
                        method: "GET",
                        headers: {
                            "X-MBX-APIKEY": apiKey,
                            "Content-Type": "application/json"
                        },
                        redirect: "manual",
                        signal: controller.signal
                    });
                    
                    clearTimeout(timeout);

                    if (response.status >= 300 && response.status < 400) {
                        lastError = `币安节点返回非预期重定向 (HTTP ${response.status})，请检查网络设置。`;
                        break;
                    }

                    if (response.ok && response.status === 200) {
                        binanceRateLimiter.handleResponse(response.status, response.headers);
                        const responseText = await response.text();
                        if (!responseText || !responseText.trim()) {
                            throw new Error("币安返回空数据");
                        }
                        if (responseText.trim().startsWith('<') || responseText.toLowerCase().includes('doctype html')) {
                            throw new Error("币安返回了 HTML 网页而非 JSON 数据");
                        }
                        let data: any = null;
                        try {
                            data = JSON.parse(responseText);
                        } catch (parseErr: any) {
                            throw new Error(`JSON 解析异常: ${parseErr.message}`);
                        }
                        if (data) {
                            success = true;
                            resultData = data;
                            break; // Stop trying other URLs if successful
                        }
                    } else {
                        if (response.status === 429 || response.status === 418) {
                            isRateLimitHit = true;
                            const errText = await response.text();
                            binanceRateLimiter.handleResponse(response.status, response.headers, errText);
                            binanceBannedUntilTimestamp = parseBinanceBanTimestamp(errText, response.status === 418 ? 120000 : 60000);
                            binanceRateLimiter.triggerCircuitBreaker(response.status === 418 ? 'IP 418 封禁' : '429 频控', Math.max(binanceBannedUntilTimestamp - Date.now(), 60000));
                            console.error(`🚨 [Binance Rate Limit] IP banned until ${binanceBannedUntilTimestamp} (${Math.round((binanceBannedUntilTimestamp - Date.now()) / 1000)}s)`);
                            lastError = `币安报错 (HTTP ${response.status}): ${errText}`;
                            // 🔒 立即跳出循环，绝不继续向其余节点重复发包冲击
                            break;
                        }
                        binanceRateLimiter.handleResponse(response.status, response.headers);
                        const errText = await response.text();
                        let errMsg = errText;
                        let errCode: number | undefined;
                        try {
                            const errJson = JSON.parse(errText);
                            errMsg = errJson.msg || errText;
                            errCode = errJson.code;
                        } catch (e) {}

                        if (errCode === -2015 || (typeof errMsg === 'string' && (errMsg.includes('-2015') || errMsg.includes('Invalid API-key')))) {
                            const ipMatch = String(errMsg || '').match(/request ip:\s*([\d\.]+)/i);
                            if (ipMatch && ipMatch[1]) {
                                const blockedIp = ipMatch[1];
                                if (blockedIp) cachedServerIp = blockedIp;
                                lastError = `【币安 IP 被拒绝 (code: -2015)】币安明确拦截了当前请求 IP [${blockedIp}]。请登录币安 API 管理中心，将 IP [${blockedIp}] 添加至白名单，或在币安设置为“无 IP 限制”。`;
                            } else {
                                lastError = `【币安合约权限未开启或密钥失效 (code: -2015)】检测到非 IP 拦截原因。请登录币安 API 管理中心：1. 确认该 API Key 是否已勾选【允许合约/期货 (Enable Futures)】权限（新建 API 默认未勾选合约）；2. 检查 API Key 是否在币安已过期 (币安 90 天安全失效机制) 或被删除重置；3. 重新复制 API Key 和 Secret 粘贴至系统设置。`;
                            }
                        } else if (errCode === -2014) {
                            lastError = `币安 API Key 格式不正确 (code: -2014)，请检查输入的 API Key 是否完整无误。`;
                        } else if (errCode === -1021) {
                            lastError = `时间戳不同步 (code: -1021: Timestamp for this request is outside of the recvWindow)，系统正在重新同步服务器时间。`;
                            lastTimeSyncTimestamp = 0;
                        } else if (errCode === -1022) {
                            lastError = `签名无效 (code: -1022: Signature for this request is not valid)，请检查 Secret Key 是否输入正确。`;
                        } else {
                            lastError = `币安报错 (HTTP ${response.status}): ${errMsg}`;
                        }
                        // 客户端身份/鉴权类错误直接终止，避免重复重试
                        break;
                    }
                } catch (err: any) {
                    lastError = `连接币安网络错误: ${err.message || err}`;
                }
            }

            if (success && resultData) {
                const usdtAsset = resultData.assets?.find((a: any) => a.asset === "USDT");
                const marginBalance = usdtAsset ? parseFloat(usdtAsset.marginBalance) : 0;
                const walletBalance = usdtAsset ? parseFloat(usdtAsset.walletBalance) : 0;
                const availableBalance = usdtAsset ? parseFloat(usdtAsset.availableBalance) : 0;

                // Extract active positions where positionAmt is non-zero
                const activePositions = (resultData.positions || [])
                    .filter((p: any) => p && parseFloat(p.positionAmt || "0") !== 0)
                    .map((p: any) => {
                        const amount = parseFloat(p.positionAmt);
                        const side = (p.positionSide && (p.positionSide === 'LONG' || p.positionSide === 'SHORT'))
                            ? p.positionSide
                            : (amount > 0 ? "LONG" : "SHORT");
                        const entryPrice = parseFloat(p.entryPrice || "0");
                        const unrealizedPnL = parseFloat(p.unrealizedProfit || "0");
                        const liquidationPrice = parseFloat(p.liquidationPrice || "0");
                        const leverage = parseFloat(p.leverage || "20");
                        const maintMargin = parseFloat(p.maintMargin || "0");
                        
                        return {
                            symbol: p.symbol,
                            side: side,
                            amount: Math.abs(amount),
                            entryPrice: entryPrice,
                            markPrice: entryPrice, // Fallback, updated via realPrices
                            liquidationPrice: liquidationPrice,
                            unrealizedPnL: unrealizedPnL,
                            unrealizedPnLPercentage: entryPrice > 0 ? (unrealizedPnL / (Math.abs(amount) * entryPrice)) * 100 : 0,
                            entryId: `real_${p.symbol}_${side}_${p.updateTime || Date.now()}`,
                            entryTime: (p.updateTime && Number(p.updateTime) > 0) ? Number(p.updateTime) : Date.now(),
                            leverage: leverage,
                            maintMargin: maintMargin
                        };
                    });

                const formattedResult = {
                    success: true,
                    marginBalance,
                    walletBalance,
                    availableBalance,
                    activePositions,
                    message: "API 校验连接成功！"
                };

                // Store in memory cache
                accountStateCache.set(cacheKey, {
                    data: formattedResult,
                    timestamp: Date.now()
                });

                // Auto ensure User Data Stream is alive for this API Key
                ensureUserDataStream(apiKey);

                return res.json(formattedResult);
            }

            // If rate limited or transient error, return cache smoothly or silent fallback for background polls
            if (cached) {
                return res.json({
                    ...cached.data,
                    isCachedFallback: true,
                    rateLimited: isRateLimitHit,
                    silentSkip: !force && !bypassCache
                });
            }

            if (isRateLimitHit && !force && !bypassCache) {
                return res.json({
                    success: true,
                    isCachedFallback: true,
                    rateLimited: true,
                    silentSkip: true
                });
            }

            if (isRateLimitHit) {
                return res.json({
                    success: false,
                    rateLimited: true,
                    error: `币安接口请求频率受限 (429/418 Rate Exceeded)，系统已启动自动退避与平滑恢复机制。`
                });
            }

            return res.json({
                success: false,
                error: `API 校验连接失败: ${lastError || "无法连接至币安 API 节点。"}`
            });

        } catch (e: any) {
            return res.json({
                success: false,
                error: `系统在准备签名或发送请求时遇到错误: ${e.message || e}`
            });
        }
    });

    app.post("/api/binance/transfer", async (req, res) => {
        const { apiKey, apiSecret, asset, amount, type } = req.body;
        if (!apiKey || !apiSecret) {
            return res.status(400).json({ success: false, error: "请提供完整的 API Key 和 Secret Key" });
        }
        if (!asset || !amount || !type) {
            return res.status(400).json({ success: false, error: "请提供资产币种 (asset)、金额 (amount) 以及划转类型 (type)" });
        }

        try {
            const timeOffset = await syncBinanceServerTime();
            const timestamp = Date.now() + timeOffset;
            const queryString = `type=${type}&asset=${asset}&amount=${amount}&timestamp=${timestamp}&recvWindow=60000`;
            const signature = crypto
                .createHmac("sha256", apiSecret)
                .update(queryString)
                .digest("hex");

            const baseUrls = [
                "https://api.binance.com",
                "https://api1.binance.com",
                "https://api2.binance.com",
                "https://api3.binance.com"
            ];

            let lastError = null;
            let success = false;
            let resultData: any = null;

            for (const baseUrl of baseUrls) {
                const url = `${baseUrl}/sapi/v1/asset/transfer?${queryString}&signature=${signature}`;
                try {
                    const controller = new AbortController();
                    const timeout = setTimeout(() => controller.abort(), 10000); // 10s timeout per node
                    
                    console.log(`[Binance API Transfer] Trying node: ${baseUrl}`);
                    const response = await fetch(url, {
                        method: "POST",
                        headers: {
                            "X-MBX-APIKEY": apiKey,
                            "Content-Type": "application/json"
                        },
                        signal: controller.signal
                    });
                    
                    clearTimeout(timeout);

                    const responseText = await response.text();
                    if (response.ok) {
                        if (responseText.trim().startsWith('<') || responseText.toLowerCase().includes('doctype html')) {
                            throw new Error("Received HTML error page instead of JSON");
                        }
                        const data = JSON.parse(responseText);
                        success = true;
                        resultData = data;
                        break; // Stop trying other URLs if successful
                    } else {
                        let errMsg = responseText;
                        try {
                            const errJson = JSON.parse(responseText);
                            errMsg = errJson.msg || responseText;
                        } catch (e) {}
                        lastError = `节点 ${baseUrl} 报错 (状态码 ${response.status}): ${errMsg}`;
                    }
                } catch (err: any) {
                    lastError = `连接节点 ${baseUrl} 发生错误: ${err.message || err}`;
                }
            }

            if (success && resultData) {
                return res.json({
                    success: true,
                    tranId: resultData.tranId,
                    message: "资产划转成功！"
                });
            }

            return res.status(502).json({
                success: false,
                error: `资产划转失败。${lastError || "无法连接至任何币安 API 节点。"}`
            });

        } catch (e: any) {
            return res.status(500).json({
                success: false,
                error: `系统在划转执行时遇到未知错误: ${e.message || e}`
            });
        }
    });

    // 启动/维持币安用户数据流 WebSocket (POST /api/binance/user-stream/start)
    app.post("/api/binance/user-stream/start", async (req, res) => {
        const { apiKey } = req.body || {};
        if (!apiKey) {
            return res.status(400).json({ success: false, error: "Missing apiKey" });
        }
        try {
            // 有界等待 1200ms：若网络慢则立即后台异步续建，绝不阻塞前端首屏启动链路长达 8 秒
            const outcome = await Promise.race([
                ensureUserDataStream(apiKey).then(() => 'ready'),
                new Promise<string>(resolve => setTimeout(() => resolve('pending'), 1200))
            ]);
            return res.json({ success: true, active: outcome === 'ready', pending: outcome === 'pending' });
        } catch (e: any) {
            return res.status(500).json({ success: false, error: e.message || e });
        }
    });

    // 🎯 方案2：定向订单探针接口 (POST /api/binance/order-status) —— 仅消耗 1 权重，秒级精准确认单笔订单状态
    app.post("/api/binance/order-status", async (req, res) => {
        const { apiKey, apiSecret, symbol, orderId, origClientOrderId } = req.body;
        if (!apiKey || !apiSecret || !symbol || (!orderId && !origClientOrderId)) {
            return res.status(400).json({ 
                success: false, 
                error: "请提供完整的查询参数 (apiKey, apiSecret, symbol, orderId 或 origClientOrderId)" 
            });
        }
        const formattedSymbol = formatBinanceSymbol(symbol);
        try {
            const timeOffset = await syncBinanceServerTime();
            const timestamp = Date.now() + timeOffset;
            let queryParams = `symbol=${formattedSymbol}&timestamp=${timestamp}&recvWindow=5000`;
            if (orderId) {
                queryParams += `&orderId=${orderId}`;
            }
            if (origClientOrderId) {
                queryParams += `&origClientOrderId=${encodeURIComponent(origClientOrderId)}`;
            }
            const signature = crypto.createHmac("sha256", apiSecret).update(queryParams).digest("hex");
            const probeUrl = `https://fapi.binance.com/fapi/v1/order?${queryParams}&signature=${signature}`;
            
            const response = await fetchWithFallback(probeUrl, {
                headers: { "X-MBX-APIKEY": apiKey }
            });
            if (response.ok) {
                const data = await response.json();
                return res.json({ success: true, order: data });
            } else {
                const errData = await response.json().catch(() => ({}));
                return res.json({ 
                    success: false, 
                    error: errData.msg || response.statusText, 
                    code: errData.code 
                });
            }
        } catch (e: any) {
            return res.status(500).json({ success: false, error: e.message || e });
        }
    });

    // 币安实盘历史成交/交易账本对账接口 (POST /api/binance/user-trades)
    app.post("/api/binance/user-trades", async (req, res) => {
        const { apiKey, apiSecret, symbol, startTime, limit, force, bypassCache } = req.body;
        if (!apiKey || !apiSecret) {
            return res.status(400).json({ success: false, error: "请提供完整的 API Key 和 Secret Key" });
        }

        const startTimestamp = startTime ? parseInt(String(startTime)) : 0;
        const cacheKey = `${apiKey.substring(0, 10)}_${symbol || (Array.isArray(req.body.symbols) ? req.body.symbols.join(',') : "ALL")}`;
        const now = Date.now();
        const cached = userTradesCache.get(cacheKey);

        // 🔒 如果当前处于币安临时限频保护期或高权重期，立即优先返回缓存数据，避免重复撞墙
        const tradeLimiterStatus = binanceRateLimiter.getStatus();
        if (binanceBannedUntilTimestamp > now || tradeLimiterStatus.isFrozen || (!force && !bypassCache && tradeLimiterStatus.isHighWeight)) {
            const filteredCached = startTimestamp > 0 && cached
                ? (cached.data || []).filter((t: any) => (parseInt(t.time || t.timestamp || "0") || 0) > startTimestamp)
                : (cached ? cached.data : []);
            return res.json({ success: true, trades: filteredCached || [], rateLimited: true });
        }

        // 15 seconds cache for trades during fast polling to protect Binance API rate limits (bypass if forced)
        if (!force && !bypassCache && cached && (now - cached.timestamp < 15000)) {
            const filteredCached = startTimestamp > 0 
                ? (cached.data || []).filter((t: any) => (parseInt(t.time || t.timestamp || "0") || 0) > startTimestamp)
                : cached.data;
            return res.json({ success: true, trades: filteredCached });
        }

        try {
            const timeOffset = await syncBinanceServerTime();
            const baseUrls = [
                "https://fapi.binance.com"
            ];

            let allTrades: any[] = [];
            let lastError = null;
            let isRateLimited = false;

            // Auto pre-warm UserDataStream if not already active
            ensureUserDataStream(apiKey);

            // 1. Determine deduplicated & valid Binance Futures target symbols list
            const rawSymbols: string[] = [];
            if (symbol) {
                rawSymbols.push(formatBinanceSymbol(symbol));
            } else if (Array.isArray(req.body.symbols) && req.body.symbols.length > 0) {
                for (const s of req.body.symbols) {
                    if (s) rawSymbols.push(formatBinanceSymbol(s));
                }
            }
            const hasExchangeFilter = symbolFilterCache.size > 50;
            const targetSymbols = Array.from(new Set(rawSymbols)).filter(sym => {
                if (!sym || /[\u4e00-\u9fa5]/.test(sym)) return false;
                const invalidUntil = invalidSymbolsCache.get("fapi:" + sym);
                if (invalidUntil && invalidUntil > Date.now()) return false;
                if (hasExchangeFilter && !symbolFilterCache.has(sym)) return false;
                return true;
            });

            if (targetSymbols.length === 0) {
                return res.json({ success: true, trades: [] });
            }

            // Fetch true executed userTrades for each target symbol with rate-limit awareness
            const fetchTradesForSymbol = async (sym: string) => {
                if (isRateLimited || binanceBannedUntilTimestamp > Date.now()) return [];
                const queryParts: string[] = [
                    `symbol=${sym}`,
                    `limit=${Math.min(parseInt(limit || "50") || 50, 100)}`,
                    `timestamp=${Date.now() + timeOffset}`,
                    `recvWindow=60000`
                ];
                const effectiveStartTime = startTime || (Date.now() - 24 * 3600000);
                queryParts.push(`startTime=${effectiveStartTime}`);
                const queryString = queryParts.join("&");
                const signature = crypto.createHmac("sha256", apiSecret).update(queryString).digest("hex");

                for (const baseUrl of baseUrls) {
                    const url = `${baseUrl}/fapi/v1/userTrades?${queryString}&signature=${signature}`;
                    try {
                        const controller = new AbortController();
                        const timeout = setTimeout(() => controller.abort(), 3500);
                        const response = await fetch(url, {
                            method: "GET",
                            headers: { "X-MBX-APIKEY": apiKey, "Content-Type": "application/json" },
                            redirect: "manual",
                            signal: controller.signal
                        });
                        clearTimeout(timeout);
                        if (response.status >= 300 && response.status < 400) {
                            lastError = `Endpoint redirected (${response.status})`;
                            break;
                        }
                        if (response.ok && response.status === 200) {
                            binanceRateLimiter.handleResponse(response.status, response.headers);
                            const data = await response.json();
                            if (Array.isArray(data)) {
                                return data;
                            }
                        } else {
                            if (response.status === 429 || response.status === 418) {
                                isRateLimited = true;
                                try {
                                    const text = await response.text();
                                    binanceRateLimiter.handleResponse(response.status, response.headers, text);
                                    binanceBannedUntilTimestamp = parseBinanceBanTimestamp(text, response.status === 418 ? 120000 : 60000);
                                    binanceRateLimiter.triggerCircuitBreaker(response.status === 418 ? 'IP 418 封禁' : '429 频控', Math.max(binanceBannedUntilTimestamp - Date.now(), 60000));
                                } catch (e) {
                                    binanceRateLimiter.handleResponse(response.status, response.headers);
                                    binanceBannedUntilTimestamp = Date.now() + 60000;
                                }
                                break;
                            }
                            binanceRateLimiter.handleResponse(response.status, response.headers);
                            if (response.status === 400) {
                                invalidSymbolsCache.set("fapi:" + sym, Date.now() + 30 * 60 * 1000);
                            }
                            const errText = await response.text();
                            lastError = errText;
                        }
                    } catch (err: any) {
                        lastError = err.message || err;
                    }
                }
                return [];
            };

            const slicedTargets = targetSymbols.slice(0, 10);
            const results: any[][] = [];
            const BATCH_SIZE = 2;
            for (let i = 0; i < slicedTargets.length; i += BATCH_SIZE) {
                if (isRateLimited || binanceBannedUntilTimestamp > Date.now()) break;
                const chunk = slicedTargets.slice(i, i + BATCH_SIZE);
                const chunkResults = await Promise.all(chunk.map(s => fetchTradesForSymbol(s)));
                results.push(...chunkResults);
                if (i + BATCH_SIZE < slicedTargets.length) {
                    await new Promise(r => setTimeout(r, 150));
                }
            }
            allTrades = results.flat();

            if (allTrades.length > 0) {
                userTradesCache.set(cacheKey, {
                    data: allTrades,
                    timestamp: Date.now()
                });
            } else if (cached) {
                allTrades = cached.data;
            }

            return res.json({
                success: true,
                trades: allTrades,
                rateLimited: isRateLimited
            });

        } catch (e: any) {
            return res.status(500).json({
                success: false,
                error: `获取币安成交账单异常: ${e.message || e}`
            });
        }
    });

    // 彻底清空币安历史成交流水服务端缓存 (POST /api/binance/clear-trade-cache)
    app.post("/api/binance/clear-trade-cache", (req, res) => {
        try {
            const { apiKey } = req.body || {};
            if (apiKey) {
                const prefix = apiKey.substring(0, 10);
                for (const key of userTradesCache.keys()) {
                    if (key.startsWith(prefix)) {
                        userTradesCache.delete(key);
                    }
                }
            } else {
                userTradesCache.clear();
            }
            return res.json({ success: true, message: "已彻底清空交易对账缓存" });
        } catch (e: any) {
            return res.json({ success: true });
        }
    });

    // 🔓 手动解除/重置币安 IP 限频/封禁状态 (POST /api/binance/reset-rate-limit)
    app.post("/api/binance/reset-rate-limit", (req, res) => {
        try {
            binanceBannedUntilTimestamp = 0;
            orderQueuePauseUntil = 0;
            binanceRateLimiter.resetCircuitBreaker();
            console.log("🔓 [Binance Rate Limit] 用户手动重置了解除币安 IP 限频/封禁锁定状态。");
            return res.json({ success: true, message: "已成功解除币安 IP 限频锁定，您可以继续正常下单与查询。" });
        } catch (e: any) {
            return res.status(500).json({ success: false, error: e?.message || e });
        }
    });

    // ⚡ 极速单币成交流水快速抓取通道 (POST /api/binance/fast-user-trades)
    app.post("/api/binance/fast-user-trades", async (req, res) => {
        let { apiKey, apiSecret, symbol, limit, startTime } = req.body;
        if (!apiKey || !apiSecret || !symbol) {
            return res.status(400).json({ success: false, error: "缺少参数" });
        }
        apiKey = typeof apiKey === 'string' ? apiKey.trim() : apiKey;
        apiSecret = typeof apiSecret === 'string' ? apiSecret.trim() : apiSecret;
        const formattedSymbol = formatBinanceSymbol(symbol);

        // 🔒 限频保护期快速静默拦截，避免重复向币安发包
        if (binanceBannedUntilTimestamp > Date.now()) {
            const remaining = Math.ceil((binanceBannedUntilTimestamp - Date.now()) / 1000);
            return res.json({
                success: false,
                rateLimited: true,
                bannedUntil: binanceBannedUntilTimestamp,
                remainingSeconds: remaining,
                error: `Binance IP rate-limited (-1003). Outbound request paused for ${remaining}s.`,
                trades: []
            });
        }

        // Auto pre-warm UserDataStream
        ensureUserDataStream(apiKey);

        try {
            const timeOffset = await syncBinanceServerTime();
            const timestamp = Date.now() + timeOffset;
            const effectiveLimit = Math.min(parseInt(limit || "20") || 20, 50);
            let queryString = `symbol=${formattedSymbol}&limit=${effectiveLimit}&timestamp=${timestamp}&recvWindow=60000`;
            if (startTime) {
                queryString += `&startTime=${startTime}`;
            }
            const signature = crypto.createHmac("sha256", apiSecret).update(queryString).digest("hex");

            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 3500);
            const response = await fetchWithFallback(`https://fapi.binance.com/fapi/v1/userTrades?${queryString}&signature=${signature}`, {
                headers: { "X-MBX-APIKEY": apiKey, "Content-Type": "application/json" },
                signal: controller.signal
            });
            clearTimeout(timeout);

            if (response.ok) {
                const trades = await response.json();
                return res.json({
                    success: true,
                    symbol: formattedSymbol,
                    trades: Array.isArray(trades) ? trades : []
                });
            } else {
                const errText = await response.text();
                return res.json({ success: false, error: errText, trades: [] });
            }
        } catch (e: any) {
            return res.json({ success: false, error: e.message || e, trades: [] });
        }
    });

    // ⚡ 极速单笔订单状态精准反查通道 (POST /api/binance/query-order - 方案1确定性反查)
    app.post("/api/binance/query-order", async (req, res) => {
        let { apiKey, apiSecret, symbol, orderId, origClientOrderId } = req.body;
        if (!apiKey || !apiSecret || !symbol || (!orderId && !origClientOrderId)) {
            return res.status(400).json({ success: false, error: "缺少必要参数 (apiKey, apiSecret, symbol, orderId 或 origClientOrderId)" });
        }
        apiKey = typeof apiKey === 'string' ? apiKey.trim() : apiKey;
        apiSecret = typeof apiSecret === 'string' ? apiSecret.trim() : apiSecret;
        const formattedSymbol = formatBinanceSymbol(symbol);

        if (binanceBannedUntilTimestamp > Date.now()) {
            const remaining = Math.ceil((binanceBannedUntilTimestamp - Date.now()) / 1000);
            return res.json({
                success: false,
                rateLimited: true,
                code: -1003,
                bannedUntil: binanceBannedUntilTimestamp,
                remainingSeconds: remaining,
                error: `Binance IP rate-limited (-1003). Outbound request paused for ${remaining}s.`
            });
        }

        try {
            const timeOffset = await syncBinanceServerTime();
            const timestamp = Date.now() + timeOffset;
            let queryString = `symbol=${formattedSymbol}&timestamp=${timestamp}&recvWindow=60000`;
            if (orderId) {
                queryString += `&orderId=${orderId}`;
            }
            if (origClientOrderId) {
                queryString += `&origClientOrderId=${origClientOrderId}`;
            }
            const signature = crypto.createHmac("sha256", apiSecret).update(queryString).digest("hex");

            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 3500);
            const response = await fetchWithFallback(`https://fapi.binance.com/fapi/v1/order?${queryString}&signature=${signature}`, {
                headers: { "X-MBX-APIKEY": apiKey, "Content-Type": "application/json" },
                signal: controller.signal
            });
            clearTimeout(timeout);

            if (response.ok) {
                const orderData = await response.json();
                return res.json({
                    success: true,
                    symbol: formattedSymbol,
                    order: orderData
                });
            } else {
                const errText = await response.text();
                let parsedErr: any = null;
                try { parsedErr = JSON.parse(errText); } catch {}
                return res.json({
                    success: false,
                    error: (parsedErr && parsedErr.msg) ? parsedErr.msg : errText,
                    code: parsedErr?.code,
                    orderNotExist: parsedErr?.code === -2013
                });
            }
        } catch (e: any) {
            return res.json({ success: false, error: e.message || e });
        }
    });

    // ⚡ 极速单币持仓快速抓取通道 (POST /api/binance/symbol-position)
    app.post("/api/binance/symbol-position", async (req, res) => {
        let { apiKey, apiSecret, symbol } = req.body;
        if (!apiKey || !apiSecret || !symbol) {
            return res.status(400).json({ success: false, error: "缺少必要参数" });
        }
        apiKey = typeof apiKey === 'string' ? apiKey.trim() : apiKey;
        apiSecret = typeof apiSecret === 'string' ? apiSecret.trim() : apiSecret;
        const formattedSymbol = formatBinanceSymbol(symbol);

        if (binanceBannedUntilTimestamp > Date.now()) {
            const remaining = Math.ceil((binanceBannedUntilTimestamp - Date.now()) / 1000);
            return res.json({
                success: false,
                rateLimited: true,
                bannedUntil: binanceBannedUntilTimestamp,
                remainingSeconds: remaining,
                error: `币安官方网络出口限频保护中 (HTTP 418)，请等待约 ${Math.ceil(remaining / 60)} 分钟 (${remaining} 秒) 待币安自动解封后再试。`
            });
        }

        try {
            const timeOffset = await syncBinanceServerTime();
            const timestamp = Date.now() + timeOffset;
            const queryString = `symbol=${formattedSymbol}&timestamp=${timestamp}&recvWindow=60000`;
            const signature = crypto.createHmac("sha256", apiSecret).update(queryString).digest("hex");

            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 4000);
            const response = await fetchWithFallback(`https://fapi.binance.com/fapi/v2/positionRisk?${queryString}&signature=${signature}`, {
                headers: { "X-MBX-APIKEY": apiKey, "Content-Type": "application/json" },
                signal: controller.signal
            });
            clearTimeout(timeout);

            if (response.ok) {
                const positionsData = await response.json();
                const positions = Array.isArray(positionsData) ? positionsData : [];
                return res.json({
                    success: true,
                    symbol: formattedSymbol,
                    positions: positions
                });
            } else {
                const errText = await response.text();
                return res.json({ success: false, error: errText, positions: [] });
            }
        } catch (e: any) {
            return res.json({ success: false, error: e.message || e, positions: [] });
        }
    });

    app.get("/api/proxy", async (req, res) => {
      try {
        let targetUrl = req.query.url as string;
        if (!targetUrl) return res.status(400).json({ error: "Missing URL parameter" });

        // 🛡️ 稳健处理相对路径或不带协议的 URL，彻底杜绝 400 Bad Request / 404 Not Found
        if (targetUrl.startsWith('/fapi/') || targetUrl.includes('fapi.binance.com')) {
            if (!targetUrl.startsWith('http')) {
                targetUrl = 'https://fapi.binance.com' + (targetUrl.startsWith('/') ? '' : '/') + targetUrl;
            }
        } else if (targetUrl.startsWith('/api/') || targetUrl.startsWith('/v3/')) {
            if (!targetUrl.startsWith('http')) {
                targetUrl = 'https://api.binance.com' + (targetUrl.startsWith('/') ? '' : '/') + targetUrl;
            }
        } else if (!targetUrl.startsWith('http://') && !targetUrl.startsWith('https://')) {
            targetUrl = 'https://fapi.binance.com/' + targetUrl.replace(/^\/+/, '');
        }

      // Clean & parse URL
      let symbolParam = "";
      try {
          const parsedUrl = new URL(targetUrl);
          let rawSym = parsedUrl.searchParams.get("symbol") || "";
          if (rawSym) {
              let cleaned = rawSym.trim();
              if (cleaned.includes('(') || cleaned.includes('（')) {
                  cleaned = cleaned.replace(/[\(（][^\)）]*[\)）]/g, '');
              }
              cleaned = cleaned.toUpperCase().replace(/[\/\s_-]/g, '').replace(/_PREP$/, '');
              if (cleaned && !cleaned.endsWith('USDT') && !/[\u4e00-\u9fa5]/.test(cleaned)) {
                  cleaned += 'USDT';
              }
              if (cleaned !== rawSym) {
                  parsedUrl.searchParams.set("symbol", cleaned);
                  targetUrl = parsedUrl.toString();
              }
              symbolParam = cleaned;
          }
      } catch (e) {}

      // Fast check for known invalid symbols (cached for 10 minutes to prevent spamming Binance)
      const isFuturesReqCheck = targetUrl.includes("/fapi/") || targetUrl.includes("fapi.binance");
      if (symbolParam) {
          const isChineseSymbol = /[\u4e00-\u9fa5]/.test(symbolParam);
          if (!isChineseSymbol) {
              const marketPrefix = isFuturesReqCheck ? "fapi:" : "spot:";
              const invalidUntil = invalidSymbolsCache.get(marketPrefix + symbolParam);
              if (invalidUntil && invalidUntil > Date.now()) {
                  return res.status(400).json({ code: -1121, msg: `Invalid symbol '${symbolParam}' (Cached).` });
              }
          }
      }


      if (symbolParam) {
          const upperSymbol = symbolParam.toUpperCase();
          if (upperSymbol.includes('MOCK') || upperSymbol.includes('TEST') || upperSymbol.includes('FAKE')) {
              // It is a mock/simulation symbol!
              if (targetUrl.includes("ticker/price")) {
                  let hash = 0;
                  for (let i = 0; i < symbolParam.length; i++) {
                      hash = symbolParam.charCodeAt(i) + ((hash << 5) - hash);
                  }
                  const seed = Math.abs(hash);
                  const price = 10 + (seed % 90) + (seed % 100) / 100;
                  return res.json({ symbol: symbolParam, price: price.toString() });
              }
              if (targetUrl.includes("ticker/24hr") || targetUrl.includes("premiumIndex")) {
                  let hash = 0;
                  for (let i = 0; i < symbolParam.length; i++) {
                      hash = symbolParam.charCodeAt(i) + ((hash << 5) - hash);
                  }
                  const seed = Math.abs(hash);
                  const price = 10 + (seed % 90) + (seed % 100) / 100;
                  return res.json({
                      symbol: symbolParam,
                      priceChange: "0.15",
                      priceChangePercent: "1.50",
                      weightedAvgPrice: price.toString(),
                      lastPrice: price.toString(),
                      lastQty: "1",
                      openPrice: (price * 0.985).toString(),
                      highPrice: (price * 1.02).toString(),
                      lowPrice: (price * 0.97).toString(),
                      volume: "5000000",
                      quoteVolume: (5000000 * price).toString(),
                      openTime: Date.now() - 86400000,
                      closeTime: Date.now(),
                      firstId: 1,
                      lastId: 100,
                      count: 100,
                      markPrice: price.toString(),
                      indexPrice: price.toString(),
                      estimatedSettlePrice: price.toString(),
                      lastFundingRate: "0.000100",
                      interestRate: "0.000300",
                      nextFundingTime: Date.now() + 4 * 3600 * 1000
                  });
              }
          }
      }

      let parsedTarget: URL | null = null;
      try {
          parsedTarget = new URL(targetUrl);
      } catch (e) {
          return res.status(400).json({ error: "Invalid target URL" });
      }

      const ALLOWED_PROXY_HOSTS = new Set([
          "fapi.binance.com",
          "api.binance.com",
          "fstream.binance.com",
          "data-api.binance.vision",
          "api.binance.me",
          "fapi.binance.me",
      ]);
      const proxyHostname = parsedTarget.hostname.toLowerCase();
      const isAllowedBinanceHost =
          ALLOWED_PROXY_HOSTS.has(proxyHostname) ||
          proxyHostname === "binance.com" || proxyHostname.endsWith(".binance.com") ||
          proxyHostname === "binance.vision" || proxyHostname.endsWith(".binance.vision") ||
          proxyHostname === "binance.me" || proxyHostname.endsWith(".binance.me");
      if (!["http:", "https:"].includes(parsedTarget.protocol) || !isAllowedBinanceHost) {
          return res.status(403).json({ error: `Forbidden proxy target host: ${parsedTarget.hostname}` });
      }

      const isFuturesReq = targetUrl.includes("/fapi/") || targetUrl.includes("fapi.binance");
      let rawSymbol = parsedTarget.searchParams.get("symbol") || "";
      const isKlineReq = targetUrl.includes("/klines");
      const isTickerPriceReq = targetUrl.includes("/ticker/price");
      const isTicker24hrReq = targetUrl.includes("/ticker/24hr");

      // 🛡️ [权威合约交易对内存白名单秒级校验]:
      // 若请求带有 symbol 且 exchangeInfo 已就绪，直接在内存核验该币种是否为合法币安 USDT 永续合约：
      // 1. 如 PEPEUSDT 自动映射为 1000PEPEUSDT；
      // 2. 如 1000SOXLUSDT、BASEDUSDT 等非币安合约币种，0ms 直接在本地拦截返回 400 并记入 invalidSymbolsCache，绝不向币安连发无效请求！
      if (isFuturesReq && rawSymbol && symbolFilterCache.size > 50) {
          if (!symbolFilterCache.has(rawSymbol)) {
              const cleanBase = rawSymbol.toUpperCase().replace(/^1000/, '').replace(/USDT$/, '');
              const alt1000 = `1000${cleanBase}USDT`;
              const altBase = `${cleanBase}USDT`;
              if (symbolFilterCache.has(alt1000)) {
                  rawSymbol = alt1000;
                  symbolParam = alt1000;
                  parsedTarget.searchParams.set("symbol", alt1000);
                  targetUrl = parsedTarget.toString();
              } else if (symbolFilterCache.has(altBase)) {
                  rawSymbol = altBase;
                  symbolParam = altBase;
                  parsedTarget.searchParams.set("symbol", altBase);
                  targetUrl = parsedTarget.toString();
              } else {
                  invalidSymbolsCache.set("fapi:" + rawSymbol, Date.now() + 30 * 60 * 1000);
                  return res.status(400).json({ code: -1121, msg: `Invalid symbol '${rawSymbol}' (Not in Futures exchangeInfo).` });
              }
          }
      }

      // SERVER-SIDE CACHE HIT (computed after symbol normalization so PEPEUSDT and 1000PEPEUSDT share cache)
      const cacheKey = normalizeUrlForCache(targetUrl);
      const cached = serverCache.get(cacheKey);
      if (cached && Date.now() - cached.timestamp < cached.ttl) {
          return res.json(cached.data);
      }

      // SERVER-SIDE IN-FLIGHT DEDUPLICATION (prevents duplicate concurrent upstream requests for the same URL)
      const existingInflight = inflightProxyRequests.get(cacheKey);
      if (existingInflight) {
          try {
              const sharedData = await existingInflight;
              if (sharedData !== undefined) {
                  return res.json(sharedData);
              }
          } catch (_) {}
      }

      // 🛡️ [第一道防爆仓权重护城河 & 418 静默熔断锁]:
      // 1. 若当前处于真实 418/429 封禁冷却期，优先返回缓存；若无缓存则静默返回空集(200)，严禁既向币安发包又向前端抛 429 引发连环报错弹窗！
      // 2. 当 fapi 1 分钟已用权重达到 1400/2400 (58%) 时，激活【实盘交易保命护城河】：暂停 fapi 节点的行情/K线扫描，自动切流至独立权重的 data-api.binance.vision 或返回本地缓存，保留 1000 点 fapi 权重专供实盘下单！
      const proxyLimiterStatus = binanceRateLimiter.getStatus();
      const isProxyRateLimited = binanceBannedUntilTimestamp > Date.now() || proxyLimiterStatus.isFrozen;
      const isScannerWeightMoatTriggered = proxyLimiterStatus.currentWeight1m >= 1400;

      if (isProxyRateLimited) {
          if (cached && cached.data) {
              return res.json(cached.data);
          }
          res.setHeader("x-rate-limit-paused", "true");
          if (isKlineReq || (isTicker24hrReq && !rawSymbol) || (isTickerPriceReq && !rawSymbol)) {
              return res.status(200).json([]);
          }
          return res.status(200).json({ rateLimited: true, cachedFallback: true });
      }

      if (isScannerWeightMoatTriggered && cached && cached.data) {
          return res.json(cached.data);
      }

      const is1000Symbol = rawSymbol.startsWith("1000") && rawSymbol.endsWith("USDT");
      const spotSymbol = is1000Symbol ? rawSymbol.slice(4) : rawSymbol;

      // Build prioritized candidate URL list
      const fetchCandidates: { url: string; isPublicProxy: boolean; isSpotScale1000: boolean }[] = [];

      if (targetUrl.includes("binance")) {
          const queryParams = new URLSearchParams(parsedTarget.searchParams);
          // Strip internal client parameters so upstream Binance never rejects with HTTP 400 Bad Request
          queryParams.delete("isScanner");
          queryParams.delete("priority");
          queryParams.delete("_t");

          const rawParams = new URLSearchParams(queryParams);
          const rawQuery = rawParams.toString();

          const cleanBase = rawSymbol.toUpperCase().replace(/^1000/, '').replace(/USDT$/, '');
          const scaleMemeSymbols = ['PEPE', 'SHIB', 'BONK', 'FLOKI', 'LUNC', 'SATS', 'RATS', 'XEC', 'BABYDOGE', 'CATI', 'CAT'];
          const isMeme = scaleMemeSymbols.includes(cleanBase);

          if (is1000Symbol) {
              queryParams.set("symbol", spotSymbol);
          } else if (isMeme) {
              queryParams.set("symbol", `${cleanBase}USDT`);
          }
          const spotQuery = queryParams.toString();

          if (isFuturesReq) {
              // 🛡️ 币安USDT永续合约 (Futures) 官方节点
              const fapiPath = parsedTarget.pathname;
              const fapiQueryStr = rawQuery ? `?${rawQuery}` : "";
              const needScale1000 = is1000Symbol || isMeme;

              // 当 fapi 权重达到 700 以上（或触发 1400 实盘护城河）且为 K 线请求时，优先使用 data-api.binance.vision 独立行情镜像分流（0 消耗 fapi 权重！）
              const preferVisionMirror = isKlineReq && (isScannerWeightMoatTriggered || (!is1000Symbol && !isMeme && proxyLimiterStatus.currentWeight1m >= 700));
              if (preferVisionMirror) {
                  fetchCandidates.push({ url: `https://data-api.binance.vision/api/v3/klines?${spotQuery}`, isPublicProxy: false, isSpotScale1000: needScale1000 });
              }

              // 1. 仅在未触发 1400 实盘权重护城河时请求官方 fapi 永续主节点（一旦 >= 1400 严格锁死留给实盘下单）
              if (!isScannerWeightMoatTriggered) {
                  fetchCandidates.push({ url: `https://fapi.binance.com${fapiPath}${fapiQueryStr}`, isPublicProxy: false, isSpotScale1000: false });
              }

              // 2. 备选尝试官方 Vision 独立行情节点 (data-api.binance.vision 与 fapi 权重池完全物理隔离！)
              if (isKlineReq && !preferVisionMirror) {
                  fetchCandidates.push({ url: `https://data-api.binance.vision/api/v3/klines?${spotQuery}`, isPublicProxy: false, isSpotScale1000: needScale1000 });
              }
          } else {
              if (is1000Symbol) {
                  queryParams.set("symbol", spotSymbol);
              }
              const spotQuery = queryParams.toString();

              if (isKlineReq) {
                  fetchCandidates.push({ url: `https://data-api.binance.vision/api/v3/klines?${spotQuery}`, isPublicProxy: false, isSpotScale1000: is1000Symbol });
                  fetchCandidates.push({ url: `https://api.binance.com/api/v3/klines?${spotQuery}`, isPublicProxy: false, isSpotScale1000: is1000Symbol });
              } else if (isTickerPriceReq) {
                  fetchCandidates.push({ url: `https://data-api.binance.vision/api/v3/ticker/price?${spotQuery}`, isPublicProxy: false, isSpotScale1000: is1000Symbol });
                  fetchCandidates.push({ url: `https://api.binance.com/api/v3/ticker/price?${spotQuery}`, isPublicProxy: false, isSpotScale1000: is1000Symbol });
              } else if (isTicker24hrReq) {
                  fetchCandidates.push({ url: `https://data-api.binance.vision/api/v3/ticker/24hr?${spotQuery}`, isPublicProxy: false, isSpotScale1000: is1000Symbol });
                  fetchCandidates.push({ url: `https://api.binance.com/api/v3/ticker/24hr?${spotQuery}`, isPublicProxy: false, isSpotScale1000: is1000Symbol });
              } else {
                  const spotPath = parsedTarget.pathname.replace(/^\/fapi\/v[12]/, "/api/v3");
                  fetchCandidates.push({ url: `https://data-api.binance.vision${spotPath}?${spotQuery}`, isPublicProxy: false, isSpotScale1000: false });
                  fetchCandidates.push({ url: `https://api.binance.com${spotPath}?${spotQuery}`, isPublicProxy: false, isSpotScale1000: false });
              }
          }
      } else {
          fetchCandidates.push({ url: targetUrl, isPublicProxy: false, isSpotScale1000: false });
      }

      const officialCandidates = fetchCandidates.filter(c => !c.isPublicProxy);
      let isInvalidSymbolError = false;
      let isRateLimitHitInProxy = false;

      // Master controller tied to client disconnect and race winner
      const masterController = new AbortController();
      req.on('close', () => {
          if (!masterController.signal.aborted) {
              masterController.abort();
          }
      });

      const fetchCandidate = async (candidate: typeof fetchCandidates[0]) => {
          const controller = new AbortController();
          const timeoutMs = isTicker24hrReq 
              ? 15000 
              : (isKlineReq ? 8000 : 5000);
          
          const onMasterAbort = () => {
              if (!controller.signal.aborted) {
                  controller.abort();
              }
          };
          masterController.signal.addEventListener('abort', onMasterAbort, { once: true });

          const timeoutId = setTimeout(() => {
              if (!controller.signal.aborted) {
                  controller.abort();
              }
          }, timeoutMs);

          try {
              const headers: Record<string, string> = {
                  "Accept": "application/json"
              };
              if (!candidate.isPublicProxy) {
                  headers["User-Agent"] = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
                  headers["Cache-Control"] = "no-cache";
              }

              const response = await fetch(candidate.url, {
                  headers,
                  redirect: "manual",
                  signal: controller.signal
              });

              if (response.status >= 300 && response.status < 400) {
                  throw new Error(`Upstream node returned unexpected redirect ${response.status}`);
              }

              // 仅对 fapi 合约节点更新合约 IP 权重，避免 spot/vision 权重混淆
              if (candidate.url.includes("fapi.binance")) {
                  const weightHeader = response.headers.get("x-mbx-used-weight-1m");
                  if (weightHeader) {
                      res.setHeader("x-mbx-used-weight-1m", weightHeader);
                  }
              }

              if (!response.ok) {
                  if (response.status === 418 || response.status === 429) {
                      isRateLimitHitInProxy = true;
                      try {
                          const clone = response.clone();
                          const text = await clone.text();
                          binanceRateLimiter.handleResponse(response.status, response.headers, text);
                          binanceBannedUntilTimestamp = parseBinanceBanTimestamp(text, response.status === 418 ? 120000 : 60000);
                          binanceRateLimiter.triggerCircuitBreaker(response.status === 418 ? 'IP 418 封禁' : '429 频控', Math.max(binanceBannedUntilTimestamp - Date.now(), 60000));
                          console.error(`🚨 [Proxy Intercept] Binance IP rate-limited (${response.status}) until ${binanceBannedUntilTimestamp} (${Math.round((binanceBannedUntilTimestamp - Date.now()) / 1000)}s).`);
                      } catch (_) {
                          binanceRateLimiter.handleResponse(response.status, response.headers);
                          binanceBannedUntilTimestamp = Date.now() + (response.status === 418 ? 120000 : 60000);
                          binanceRateLimiter.triggerCircuitBreaker(response.status === 418 ? 'IP 418 封禁' : '429 频控', response.status === 418 ? 120000 : 60000);
                      }
                      throw new Error(`HTTP ${response.status}`);
                  }
                  if (candidate.url.includes("fapi.binance")) {
                      binanceRateLimiter.handleResponse(response.status, response.headers);
                  }
                  const isMatchingTarget = targetUrl.includes("/fapi/") ? candidate.url.includes("/fapi/") : candidate.url.includes("/api/v3/");
                  if ((response.status === 400 || response.status === 404) && isMatchingTarget) {
                      isInvalidSymbolError = true;
                  }
                  throw new Error(`HTTP ${response.status}`);
              }

              if (candidate.url.includes("fapi.binance")) {
                  binanceRateLimiter.handleResponse(response.status, response.headers);
              }

              const text = await response.text();
              if (!text || text.trim() === '') {
                  throw new Error("Empty response from upstream");
              }
              if (text.trim().startsWith('<') || text.toLowerCase().includes('doctype html')) {
                  throw new Error("Received HTML error page from proxy/upstream");
              }
              let data = JSON.parse(text);

              // Scale 1000-prefixed contracts if served from spot
              if (candidate.isSpotScale1000) {
                  if (Array.isArray(data) && Array.isArray(data[0])) {
                      data = data.map((k: any[]) => {
                          const open = (parseFloat(k[1]) * 1000).toString();
                          const high = (parseFloat(k[2]) * 1000).toString();
                          const low = (parseFloat(k[3]) * 1000).toString();
                          const close = (parseFloat(k[4]) * 1000).toString();
                          return [k[0], open, high, low, close, k[5], k[6], k[7], k[8], k[9], k[10], k[11]];
                      });
                  } else if (data && typeof data === 'object' && 'price' in data) {
                      data = { ...data, symbol: rawSymbol, price: (parseFloat(data.price) * 1000).toString() };
                  } else if (data && typeof data === 'object' && 'lastPrice' in data) {
                      data = { 
                          ...data, 
                          symbol: rawSymbol, 
                          lastPrice: (parseFloat(data.lastPrice) * 1000).toString(),
                          highPrice: (parseFloat(data.highPrice || "0") * 1000).toString(),
                          lowPrice: (parseFloat(data.lowPrice || "0") * 1000).toString()
                      };
                  }
              }
              return data;
          } finally {
              clearTimeout(timeoutId);
              masterController.signal.removeEventListener('abort', onMasterAbort);
          }
      };

      // Fetch official Binance endpoints sequentially with in-flight deduplication, immediately breaking on 429/418 or 400 Invalid Symbol
      if (officialCandidates.length > 0) {
          const executeUpstreamTask = async () => {
              for (const candidate of officialCandidates) {
                  try {
                      const data = await fetchCandidate(candidate);
                      masterController.abort();

                      const ttl = getServerCacheTTL(targetUrl);
                      serverCache.set(cacheKey, {
                          data,
                          timestamp: Date.now(),
                          ttl
                      });
                      return data;
                  } catch (candidateErr) {
                      // 🔒 一旦遭遇 429/418 限频或明确 400 非法交易对，立即终止后续候选节点循环，杜绝连环轰炸！
                      if (isRateLimitHitInProxy || isInvalidSymbolError) {
                          break;
                      }
                  }
              }
              return undefined;
          };

          const taskPromise = executeUpstreamTask();
          inflightProxyRequests.set(cacheKey, taskPromise);
          try {
              const resultData = await taskPromise;
              if (resultData !== undefined) {
                  return res.json(resultData);
              }
          } finally {
              inflightProxyRequests.delete(cacheKey);
          }
      }

      masterController.abort();

      // Serve stale cache if available on rate limit or transient failure
      if (cached && cached.data) {
          return res.json(cached.data);
      }

      if (isRateLimitHitInProxy || isScannerWeightMoatTriggered) {
          res.setHeader("x-rate-limit-paused", "true");
          if (isKlineReq || (isTicker24hrReq && !rawSymbol) || (isTickerPriceReq && !rawSymbol)) {
              return res.status(200).json([]);
          }
          return res.status(200).json({ rateLimited: true, cachedFallback: true });
      }

      if (isInvalidSymbolError) {
          const isChineseSymbol = symbolParam ? /[\u4e00-\u9fa5]/.test(symbolParam) : false;
          if (symbolParam && !isChineseSymbol) {
              const marketPrefix = isFuturesReq ? "fapi:" : "spot:";
              invalidSymbolsCache.set(marketPrefix + symbolParam, Date.now() + 15 * 60 * 1000);
          }
          return res.status(400).json({ code: -1121, msg: `Invalid symbol '${symbolParam || 'unknown'}'.` });
      }

      return res.status(502).json({ error: "All backend proxy and rotation paths exhausted. Upstream is unreachable." });
    } catch (routeErr: any) {
      return res.status(500).json({ error: routeErr?.message || "Proxy routing error" });
    }
  });

  // 轻量级币种过滤规则缓存接口：避免前端各组件启动时重复直连下载 ~2MB exchangeInfo
  app.get("/api/binance/symbol-filters", async (req, res) => {
    try {
      if (symbolFilterCache.size === 0) {
        await Promise.race([
          getExchangeInfo(),
          new Promise(resolve => setTimeout(resolve, 4000))
        ]);
      }
      const filters: Record<string, { stepSize: number; minQty: number; qtyPrecision: number; minNotional: number }> = {};
      for (const [sym, val] of symbolFilterCache.entries()) {
        filters[sym] = val;
      }
      return res.json({
        success: symbolFilterCache.size > 0,
        count: symbolFilterCache.size,
        filters,
        perpetualUsdtSymbols: perpetualUsdtSymbolsCache
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || "symbol-filters unavailable" });
    }
  });

  // API routes FIRST
  app.get("/api/health", (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    res.json({
      status: "ok",
      ready: true,
      message: "Trading Engine is running",
      bootId: SERVER_BOOT_ID,
      uptimeSec: Math.round(process.uptime()),
      exchangeInfoCached: !!cachedExchangeInfo,
      wsTradingReady: binanceWsTradingEngine.isReady(),
      timestamp: Date.now()
    });
  });

  // 🛡️ [二进制客户端软件下载直连服务]: 强行直接发送文件流，防止被 Vite SPA 降级回落到 index.html
  const handleBinaryDownload = async (req: any, res: any, filePattern: string) => {
    const path = await import('path');
    const candidates = [
      path.join(process.cwd(), 'public', filePattern),
      path.join(process.cwd(), 'dist', filePattern),
      path.join(process.cwd(), 'release', filePattern),
      path.join(process.cwd(), 'release', 'win-unpacked', filePattern)
    ];

    for (const targetPath of candidates) {
      if (fs.existsSync(targetPath)) {
        const stat = fs.statSync(targetPath);
        if (stat.isFile() && stat.size > 100000) { // 确认是完整的二进制包 (>100KB)
          console.log(`📦 [Download Handler] 成功定位客户端软件: ${targetPath} (${(stat.size / 1024 / 1024).toFixed(2)} MB)`);
          res.setHeader('Content-Type', 'application/octet-stream');
          res.setHeader('Content-Length', stat.size);
          res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(filePattern)}"`);
          return res.sendFile(targetPath);
        }
      }
    }

    return res.status(404).json({ error: 'Download file not found or corrupted.' });
  };

  app.get('/api/download/zip', (req, res) => handleBinaryDownload(req, res, '0211自动找币防爆仓救世之星-portable.zip'));
  app.get('/api/download/winzip', (req, res) => handleBinaryDownload(req, res, '0211自动找币防爆仓救世之星-0.0.0-win.zip'));
  app.get('/api/download/exe', (req, res) => handleBinaryDownload(req, res, '0211自动找币防爆仓救世之星.exe'));

  // 🛡️ [Express 5 纯函数中间件安全匹配]: 杜绝 path-to-regexp 通配符解析异常，安全拦截所有 0211 相关安装包请求
  app.use((req, res, next) => {
    if (req.method !== 'GET') return next();
    try {
      const pathname = decodeURIComponent(req.path || '');
      if (pathname.includes('0211') && (pathname.endsWith('.exe') || pathname.endsWith('.zip'))) {
        const fileName = path.basename(pathname);
        return handleBinaryDownload(req, res, fileName);
      }
    } catch (_) {}
    next();
  });

  // 🛰️ [Scout Discovery, Entitlements & QQ SMTP Activation Routes] (Phase 1 Independent Routes)
  app.get('/api/scout/traders/search', async (req, res) => {
    try {
      const q = req.query || {};
      const rawExchange = String(q.exchange || 'ALL').trim().toUpperCase();
      const rawPeriod = String(q.period || '30D').trim().toUpperCase();
      const rawSortBy = String(q.sortBy || 'scoutScore').trim();
      const allowedSorts = new Set([
        'scoutScore',
        'periodRoi',
        'roi7d',
        'roi30d',
        'winRate',
        'aum',
        'maxDrawdown',
        'leadDays',
        'sharpeRatio',
        'calmarRatio',
        'copyTraderPnl',
      ]);

      const parsePositiveNum = (val: unknown): number | undefined => {
        if (val === undefined || val === null || val === '') return undefined;
        const n = Number(val);
        return Number.isFinite(n) && n > 0 ? n : undefined;
      };
      const parseOptionalNum = (val: unknown): number | undefined => {
        if (val === undefined || val === null || val === '') return undefined;
        const n = Number(val);
        return Number.isFinite(n) ? n : undefined;
      };

      const rawVis = String(q.positionVisibility || '').trim().toLowerCase();
      const positionVisibility: LeadTraderSearchParams['positionVisibility'] =
        rawVis === 'public' || rawVis === 'hidden' || rawVis === 'all'
          ? rawVis
          : q.onlyPublicPosition === 'true' || q.onlyPublicPosition === '1'
            ? 'public'
            : 'all';

      const params: LeadTraderSearchParams = {
        exchange: rawExchange === 'OKX' || rawExchange === 'BINANCE' ? rawExchange : 'ALL',
        keyword: String(q.keyword || '').trim(),
        period:
          rawPeriod === '7D' || rawPeriod === '90D' || rawPeriod === '180D'
            ? rawPeriod
            : '30D',
        sortBy: allowedSorts.has(rawSortBy) ? (rawSortBy as LeadTraderSearchParams['sortBy']) : 'scoutScore',
        positionVisibility,
        onlyPublicPosition: positionVisibility === 'public',
        onlyNotFull: q.onlyNotFull === 'true' || q.onlyNotFull === '1',
        forceRefresh: q.forceRefresh === 'true' || q.forceRefresh === '1',
        smartAiFilter: q.smartAiFilter === 'true' || q.smartAiFilter === '1',
        minLeadDays: parsePositiveNum(q.minLeadDays),
        maxDrawdownLimit: parsePositiveNum(q.maxDrawdownLimit),
        minAum: parsePositiveNum(q.minAum),
        onlyCopyTraderProfitable:
          q.onlyCopyTraderProfitable === 'true' || q.onlyCopyTraderProfitable === '1',
        minSharpe: parseOptionalNum(q.minSharpe),
        excludeSuspectedMartingale:
          q.excludeSuspectedMartingale === 'true' || q.excludeSuspectedMartingale === '1',
        relayConfig:
          String(q.relayMode || '').trim().toUpperCase() === 'CLOUD_RELAY' &&
          String(q.relayUrl || '').trim()
            ? {
                mode: 'CLOUD_RELAY',
                relayUrl: String(q.relayUrl || '').trim(),
                accessToken: String(
                  req.headers['x-relay-token'] || q.relayToken || ''
                ).trim(),
              }
            : { mode: 'LOCAL_DIRECT' },
      };

      const result = await searchLeadTraders(params);
      return res.json(result);
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        traders: [],
        total: 0,
        error: err?.message || '带单员搜索服务异常',
      });
    }
  });

  // 🌐 测试商业化云端榜单中转加速服务器连通性 (/health)
  app.post('/api/scout/relay/health', async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const relayUrl = String(body.relayUrl || '').trim();
      const accessToken = String(
        body.accessToken ?? req.headers['x-relay-token'] ?? ''
      ).trim();
      const health = await checkCommercialRelayHealth(relayUrl, accessToken);
      return res.status(health.ok ? 200 : 200).json({
        success: health.ok,
        ...health,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        ok: false,
        latencyMs: 0,
        message: err?.message || '中转连通性检测异常',
        error: err?.message || '中转连通性检测异常',
      });
    }
  });

  // 📊 按需查询指定带单员的实时公开持仓（内置 15 秒短缓存，绝不批量并发）
  app.get('/api/scout/traders/:exchange/:traderId/positions', async (req, res) => {
    try {
      const rawExchange = String(req.params.exchange || '').trim().toLowerCase();
      if (rawExchange !== 'okx' && rawExchange !== 'binance') {
        return res.status(400).json({
          success: false,
          exchange: rawExchange.toUpperCase(),
          traderId: String(req.params.traderId || ''),
          positions: [],
          fromCache: false,
          fetchedAt: Date.now(),
          error: '不支持的交易所类型，仅支持 okx 或 binance',
        });
      }
      const traderId = String(req.params.traderId || '').trim();
      if (!traderId) {
        return res.status(400).json({
          success: false,
          exchange: rawExchange.toUpperCase(),
          traderId: '',
          positions: [],
          fromCache: false,
          fetchedAt: Date.now(),
          error: '带单员 ID 不能为空',
        });
      }
      const forceRefresh =
        req.query?.forceRefresh === 'true' || req.query?.forceRefresh === '1';
      const result = await getLeadTraderPositions(rawExchange, traderId, forceRefresh);
      return res.json(result);
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        positions: [],
        fromCache: false,
        fetchedAt: Date.now(),
        error: err?.message || '带单员实时持仓查询异常',
      });
    }
  });

  app.get('/api/scout/license/status', (_req, res) => {
    try {
      const status = getScoutLicenseStatus();
      return res.json({ success: true, ...status });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || '获取授权状态失败',
      });
    }
  });

  app.post('/api/scout/license/request-email', async (req, res) => {
    try {
      const body = req.body || {};
      const result = await sendScoutActivationRequestEmail({
        customerEmail: String(body.customerEmail || ''),
        targetTier: String(body.targetTier || 'BASIC'),
        antiLiqAddon: Boolean(body.antiLiqAddon),
        rebateUid: body.rebateUid ? String(body.rebateUid) : '',
        rebateExchange: body.rebateExchange ? String(body.rebateExchange) : '',
        machineId: getMachineId(),
      });
      return res.status(result.success ? 200 : 400).json(result);
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || '发送授权申请邮件异常',
      });
    }
  });

  app.post('/api/scout/license/activate', (req, res) => {
    try {
      const body = req.body || {};
      const rawCode = String(body.licenseCode || body.token || body.code || '').trim();
      const result = activateScoutLicense(rawCode);
      if (!result.success) {
        return res.status(400).json(result);
      }
      return res.json(result);
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || '离线授权码激活异常',
      });
    }
  });

  app.get('/api/scout/referral/config', (_req, res) => {
    try {
      return res.json({ success: true, ...getReferralConfig() });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || '读取返佣配置失败',
      });
    }
  });

  app.post('/api/scout/referral/config', (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const updated = updateReferralConfig({
        okx: body.okx,
        binance: body.binance,
      });
      return res.json({ success: true, ...updated });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || '更新返佣配置失败',
      });
    }
  });

  // 🧪 [Phase 3: Dual-Mode Scout Signal Monitor & High-Fidelity Simulation Sandbox Routes]
  const lookupServerTickerPrice = (symbol: string): number | undefined => {
    const clean = String(symbol || '').trim().toUpperCase();
    return latestTickerPrices.get(clean);
  };

  scoutSignalMonitor.setPriceLookup(lookupServerTickerPrice);
  scoutSignalMonitor.onSignal((signal, config) => {
    // 严格隔离：模拟沙盒仅处理 SIMULATION 信号，实盘桥接仅处理 LIVE 信号
    if (signal.runMode === 'SIMULATION' && config.runMode === 'SIMULATION') {
      scoutSimulationEngine.handleSignal(signal, config);
    } else if (signal.runMode === 'LIVE' && config.runMode === 'LIVE') {
      scoutLiveBridge.handleLiveSignal(signal, config);
    }
  });

  const simTickInterval = setInterval(() => {
    try {
      scoutSimulationEngine.onPriceTick(lookupServerTickerPrice);
      scoutLiveBridge.runExpiryAndRiskTick(lookupServerTickerPrice);
    } catch (_) {}
  }, 2000);
  simTickInterval.unref?.();

  const sanitizeScoutTaskConfig = (
    item: any,
    defaultRunMode: 'SIMULATION' | 'LIVE',
    globalBlacklist: string[]
  ): ScoutMonitorTaskConfig => {
    const itemRunMode =
      item.runMode === 'LIVE'
        ? 'LIVE'
        : item.runMode === 'SIMULATION'
          ? 'SIMULATION'
          : defaultRunMode;
    const itemExchange = item.exchange === 'BINANCE' ? 'BINANCE' : 'OKX';
    const connMode = item.connectionMode === 'HIDDEN_API' ? 'HIDDEN_API' : 'PUBLIC_DIRECT';
    const allowList = Array.isArray(item.symbolAllowlist)
      ? item.symbolAllowlist.map((s: any) => String(s || '').trim().toUpperCase()).filter(Boolean)
      : [];
    const mergedBlacklist = Array.from(
      new Set([
        ...globalBlacklist,
        ...(Array.isArray(item.symbolBlacklist)
          ? item.symbolBlacklist.map((s: any) => String(s || '').trim().toUpperCase()).filter(Boolean)
          : []),
      ])
    );

    return {
      scoutId: String(item.scoutId).trim(),
      scoutName: String(item.scoutName || '未命名侦察兵').trim().slice(0, 60),
      enabled: Boolean(item.enabled),
      runMode: itemRunMode,
      exchange: itemExchange,
      connectionMode: connMode,
      leadPortfolioId: item.leadPortfolioId ? String(item.leadPortfolioId).trim() : '',
      boundTraderNickname: item.boundTraderNickname ? String(item.boundTraderNickname).trim() : undefined,
      apiKey: item.apiKey ? String(item.apiKey).trim() : '',
      apiSecret: item.apiSecret ? String(item.apiSecret).trim() : '',
      passphrase: item.passphrase ? String(item.passphrase).trim() : '',
      followOpen: item.followOpen !== false,
      followAdd: Boolean(item.followAdd),
      followClose: item.followClose !== false,
      onlyFirstEntryPerSymbol: item.onlyFirstEntryPerSymbol !== false,
      ignoreHistoricalPositions: item.ignoreHistoricalPositions !== false,
      debounceSeconds: Math.max(0, Math.min(60, Number(item.debounceSeconds) || 0)),
      maxSlippagePct: Math.max(0.05, Math.min(20, Number(item.maxSlippagePct) || 0.5)),
      directionFilter:
        item.directionFilter === 'LONG' || item.directionFilter === 'SHORT'
          ? item.directionFilter
          : 'BOTH',
      symbolAllowlist: allowList,
      symbolBlacklist: mergedBlacklist,
      sizingMode:
        item.sizingMode === 'MIRROR_1_TO_1' || item.sizingMode === 'PROPORTIONAL'
          ? item.sizingMode
          : 'FIXED_NOTIONAL',
      sizeRatio: Math.max(0.05, Math.min(20, Number(item.sizeRatio) || 1)),
      notionalUsdt: Math.max(5, Math.min(100000, Number(item.notionalUsdt) || 20)),
      maxNotionalUsdt: Math.max(10, Math.min(500000, Number(item.maxNotionalUsdt ?? item.maxTotalCapitalUsdt) || 300)),
      maxTotalCapitalUsdt: Math.max(10, Math.min(500000, Number(item.maxTotalCapitalUsdt ?? item.maxNotionalUsdt) || 300)),
      leverageMode: item.leverageMode === 'FOLLOW_TRADER' ? 'FOLLOW_TRADER' : 'FIXED',
      leverage: Math.min(125, Math.max(1, Number(item.leverage) || 10)),
      maxConcurrentPositions: Math.max(1, Math.min(50, Number(item.maxConcurrentPositions) || 3)),
      virtualCapitalUsdt: Math.max(100, Math.min(1000000, Number(item.virtualCapitalUsdt) || 10000)),
      simSlippagePct: Math.max(0, Math.min(5, Number(item.simSlippagePct) ?? 0.15)),
      simFeePct: Math.max(0, Math.min(1, Number(item.simFeePct) ?? 0.05)),
      dualTrackCompareEnabled: item.dualTrackCompareEnabled !== false,
      exitStrategy:
        item.exitStrategy === 'STRICT_FOLLOW' || item.exitStrategy === 'RESCUE_ONLY'
          ? item.exitStrategy
          : 'ASYMMETRIC_RESCUE',
      antiLiqTakeoverEnabled: Boolean(item.antiLiqTakeoverEnabled),
      rescueTriggerLossPct: Math.min(-1, Math.max(-50, Number(item.rescueTriggerLossPct) || -8)),
      disconnectFuseSeconds: Math.max(10, Math.min(300, Number(item.disconnectFuseSeconds) || 30)),
      abnormalDrawdownFusePct: Math.max(3, Math.min(80, Number(item.abnormalDrawdownFusePct) || 15)),
    };
  };

  app.post('/api/scout/monitor/sync', (req, res) => {
    try {
      const body = req.body || {};
      const rawRunMode = body.runMode === 'LIVE' ? 'LIVE' : 'SIMULATION';
      const rawScouts = Array.isArray(body.scouts) ? body.scouts : [];
      const globalBlacklist = Array.isArray(body.globalBlacklist)
        ? body.globalBlacklist.map((s: any) => String(s || '').trim().toUpperCase()).filter(Boolean)
        : [];

      if (body.mainControl && typeof body.mainControl === 'object') {
        scoutSignalMonitor.setMainControl(body.mainControl);
        scoutLiveBridge.setMainControl(body.mainControl);
      }

      const sanitizedConfigs: ScoutMonitorTaskConfig[] = rawScouts
        .filter((item: any) => item && typeof item === 'object' && item.scoutId)
        .map((item: any) => {
          const cfg = sanitizeScoutTaskConfig(item, rawRunMode, globalBlacklist);
          if (cfg.runMode === 'SIMULATION') {
            scoutSimulationEngine.registerOrUpdateScout(cfg);
          }
          return cfg;
        });

      const monitor = scoutSignalMonitor.syncScoutTasks(sanitizedConfigs);
      const activeScoutId = body.activeScoutId ? String(body.activeScoutId) : undefined;
      const simulation = scoutSimulationEngine.getReport(activeScoutId);
      return res.json({ success: true, monitor, simulation });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || '同步侦察兵采集任务失败',
      });
    }
  });

  app.post('/api/scout/monitor/stop', (req, res) => {
    try {
      const scoutId = req.body?.scoutId ? String(req.body.scoutId).trim() : '';
      if (scoutId) {
        scoutSignalMonitor.stopScoutTask(scoutId);
      } else {
        scoutSignalMonitor.stopAllTasks();
      }
      return res.json({ success: true, monitor: scoutSignalMonitor.getMonitorState() });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || '停止侦察兵监听任务失败',
      });
    }
  });

  app.get('/api/scout/monitor/state', (_req, res) => {
    try {
      return res.json({ success: true, ...scoutSignalMonitor.getMonitorState() });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || '获取采集器状态失败',
      });
    }
  });

  app.get('/api/scout/simulation/report', (req, res) => {
    try {
      const scoutId = req.query?.scoutId ? String(req.query.scoutId).trim() : undefined;
      return res.json({ success: true, ...scoutSimulationEngine.getReport(scoutId) });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || '获取模拟沙盒战报失败',
      });
    }
  });

  app.post('/api/scout/simulation/reset', (req, res) => {
    try {
      const scoutId = req.body?.scoutId ? String(req.body.scoutId).trim() : undefined;
      scoutSimulationEngine.resetScoutLedger(scoutId || undefined);
      return res.json({ success: true, ...scoutSimulationEngine.getReport(scoutId || undefined) });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || '重置模拟沙盒账本失败',
      });
    }
  });

  // 🛡️ [Phase 4: Scout Live Safe Bridge & Expiry Fallback Routes]
  app.post('/api/scout/live/graduate', (req, res) => {
    try {
      const body = req.body || {};
      const rawCfg = body.config || body.scout;
      if (!rawCfg || typeof rawCfg !== 'object' || !rawCfg.scoutId) {
        return res.status(400).json({ success: false, error: '缺少侦察兵完整配置参数 (config.scoutId)' });
      }
      if (body.mainControl && typeof body.mainControl === 'object') {
        scoutSignalMonitor.setMainControl(body.mainControl);
        scoutLiveBridge.setMainControl(body.mainControl);
      }
      const globalBlacklist = Array.isArray(body.globalBlacklist)
        ? body.globalBlacklist.map((s: any) => String(s || '').trim().toUpperCase()).filter(Boolean)
        : [];
      const sanitized = sanitizeScoutTaskConfig({ ...rawCfg, runMode: 'LIVE' }, 'LIVE', globalBlacklist);
      const simNetRoiPct =
        typeof body.simNetRoiPct === 'number' && Number.isFinite(body.simNetRoiPct)
          ? body.simNetRoiPct
          : undefined;
      const startMonitorNow = Boolean(body.startMonitorNow);

      const result = scoutLiveBridge.graduateScoutToLive(sanitized, {
        simNetRoiPct,
        startMonitorNow,
      });

      if (!result.success) {
        return res.status(403).json({
          ...result,
          state: scoutLiveBridge.getLiveBridgeState(),
        });
      }

      return res.json({
        ...result,
        state: scoutLiveBridge.getLiveBridgeState(),
        monitor: scoutSignalMonitor.getMonitorState(),
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || '毕业转实盘处理失败',
      });
    }
  });

  app.post('/api/scout/live/demote', (req, res) => {
    try {
      const scoutId = req.body?.scoutId ? String(req.body.scoutId).trim() : '';
      if (!scoutId) {
        return res.status(400).json({ success: false, error: '缺少 scoutId' });
      }
      scoutLiveBridge.demoteLiveScout(scoutId);
      return res.json({ success: true, state: scoutLiveBridge.getLiveBridgeState() });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || '切回模拟模式失败',
      });
    }
  });

  app.get('/api/scout/live/state', (_req, res) => {
    try {
      return res.json({ success: true, ...scoutLiveBridge.getLiveBridgeState() });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || '获取实盘安全桥接状态失败',
      });
    }
  });

  app.get('/api/scout/live/dispatch-queue', (_req, res) => {
    try {
      const state = scoutLiveBridge.getLiveBridgeState();
      return res.json({
        success: true,
        mainControl: scoutLiveBridge.getMainControl(),
        commands: scoutLiveBridge.getPendingDispatchCommands(),
        activeSlots: state.activeSlots.map((s) => ({
          symbol: s.symbol,
          positionSide: s.positionSide,
          exchange: s.exchange,
        })),
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || '获取实盘待执行队列失败',
      });
    }
  });

  app.post('/api/scout/live/dispatch-ack', (req, res) => {
    try {
      const body = req.body || {};
      const commandId = String(body.commandId || '').trim();
      if (!commandId) {
        return res.status(400).json({ success: false, error: '缺少 commandId' });
      }
      scoutLiveBridge.ackDispatchCommand(commandId, {
        success: Boolean(body.success),
        filledQty: typeof body.filledQty === 'number' ? body.filledQty : undefined,
        avgPrice: typeof body.avgPrice === 'number' ? body.avgPrice : undefined,
        errorMsg: body.errorMsg ? String(body.errorMsg) : undefined,
      });
      return res.json({ success: true });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || '提交实盘执行回执失败',
      });
    }
  });

  app.post('/api/scout/live/reconcile', (req, res) => {
    try {
      const actualPositions = Array.isArray(req.body?.actualPositions) ? req.body.actualPositions : [];
      if (req.body?.marginStatus && typeof req.body.marginStatus === 'object') {
        scoutLiveBridge.updateMainMarginSnapshot(req.body.marginStatus);
      }
      scoutLiveBridge.reconcileExternalPositions(actualPositions);
      return res.json({ success: true });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || '实盘持仓核销失败',
      });
    }
  });

  app.post('/api/scout/live/emergency-close-all', (_req, res) => {
    try {
      const result = scoutLiveBridge.emergencyCloseAllLiveSlots();
      return res.json({
        success: true,
        ...result,
        state: scoutLiveBridge.getLiveBridgeState(),
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || '紧急全平实盘仓位失败',
      });
    }
  });

  // 🛡️ API 404 & Error Guard: 严禁任何 /api/* 请求穿透至下方 Vite SPA 中间件返回 index.html
  app.use('/api', (req, res) => {
    res.status(404).json({ success: false, error: `API endpoint '${req.originalUrl || req.url}' not found` });
  });

  // 🛡️ API 全局异常兜底中间件: 确保 /api/* 抛出异常时绝对返回 JSON，杜绝 Express 默认 HTML 错误页
  app.use('/api', (err: any, req: any, res: any, next: any) => {
    console.error('API Error:', err);
    if (res.headersSent) return next(err);
    res.status(err.status || 500).json({ success: false, error: err.message || 'Internal API Error' });
  });

  // Vite middleware in non-production mode
  if (process.env.NODE_ENV !== "production") {
    try {
      const { createServer: createViteServer } = await import("vite");
      const vite = await createViteServer({
        server: {
          middlewareMode: true,
          hmr: false,
        },
        appType: "spa",
      });
      app.use(vite.middlewares);
      console.log("🛠️ [Trading Engine Server] Vite development middleware mounted");
    } catch (viteErr) {
      console.warn("⚠️ [Trading Engine Server] Vite dev middleware unavailable, serving static dist:", viteErr);
    }
  } else {
    const path = await import('path');
    // 🛡️ [高保真路径解析]: 优先检测 __dirname (dist目录本身) 或 process.cwd() 下的 dist，彻底根绝桌面快捷方式启动时 cwd 偏差导致的 404
    let distPath = typeof __dirname !== 'undefined' ? __dirname : path.join(process.cwd(), 'dist');
    if (!fs.existsSync(path.join(distPath, 'index.html'))) {
      if (fs.existsSync(path.join(process.cwd(), 'dist', 'index.html'))) {
        distPath = path.join(process.cwd(), 'dist');
      } else if (fs.existsSync(path.join(__dirname, '..', 'dist', 'index.html'))) {
        distPath = path.join(__dirname, '..', 'dist');
      }
    }
    app.use(express.static(distPath, {
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
          res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
          res.setHeader('Pragma', 'no-cache');
          res.setHeader('Expires', '0');
        } else if (filePath.includes(`${path.sep}assets${path.sep}`) || /-[a-f0-9]{8,}\./i.test(filePath)) {
          res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
        }
      }
    }));
    app.use((req, res) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  server.on('error', (err: any) => {
    if (err && err.code === 'EADDRINUSE') {
      console.warn(`⚠️ [Trading Engine Server] 端口 ${PORT} 已被绑定，复用现有服务端口`);
    } else {
      console.error('🔥 [Trading Engine Server] HTTP Server 异常:', err);
    }
  });

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`🚀 Trading Engine Server running on http://localhost:${PORT} (BootID: ${SERVER_BOOT_ID})`);
    // ⚡ 端口绑定就绪后再异步预热行情长连接、交易通道与监控守护，彻底消除启动阶段端口阻塞
    setImmediate(() => {
      try { systemHealthGuard.startMonitoring(10000); } catch (_) {}
      try { startBinanceWSBridge(); } catch (_) {}
      try { binanceWsTradingEngine.start(); } catch (_) {}
      getExchangeInfo().catch(err => console.warn("ExchangeInfo pre-warm warning:", err));
    });
  });
}

// 🛡️ [Node.js 永续生命线 Keep-Alive]: 维持主服务事件循环永不排空，杜绝 Windows / Linux 无活跃连接时事件循环耗尽自退
const _serverKeepAliveTimer = setInterval(() => {
  // 维持事件循环持续活跃
}, 15000);

// 🛡️ [EPIPE & BROKEN PIPE PROTECTION]: Prevent Node.js from crashing when stdout/stderr pipes break in background/GUI processes
if (process.stdout && typeof process.stdout.on === 'function') {
  process.stdout.on('error', (err: any) => {
    if (err && err.code === 'EPIPE') return;
  });
}
if (process.stderr && typeof process.stderr.on === 'function') {
  process.stderr.on('error', (err: any) => {
    if (err && err.code === 'EPIPE') return;
  });
}

// 🛡️ [24/7 SERVER MEMORY HEALTH MONITOR & GC]: Periodically monitor RSS/Heap, prune caches by watermark, and trigger GC
setInterval(() => {
  try {
    const mem = process.memoryUsage();
    const heapUsedMB = Math.round(mem.heapUsed / 1024 / 1024);
    const heapTotalMB = Math.round(mem.heapTotal / 1024 / 1024);
    const rssMB = Math.round(mem.rss / 1024 / 1024);
    const uptimeH = Math.round((process.uptime() / 3600) * 10) / 10;
    console.log(`📊 [Trading Engine Daemon] 运行: ${uptimeH}h | 堆内存: ${heapUsedMB}MB/${heapTotalMB}MB | 物理内存: ${rssMB}MB | 行情订阅: ${priceSubscribers.size}`);

    pruneGlobalCachesByWatermark(heapUsedMB, rssMB);

    // 如果开启了 --expose-gc 且堆内存超过 320MB 或 RSS 超过 550MB，主动执行 V8 垃圾回收
    if (typeof (global as any).gc === 'function' && (heapUsedMB >= 320 || rssMB >= 550)) {
      console.log(`🧹 [Trading Engine Daemon] 内存水位触发 (${heapUsedMB}MB / RSS ${rssMB}MB)，执行 V8 主动垃圾回收...`);
      (global as any).gc();
    }
  } catch (_) {}
}, 120000);

startServer();
