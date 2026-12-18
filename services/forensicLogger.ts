/**
 * 🛡️ [Forensic Metrics Time-Series Logger - Sliding Window Edition] 法医级高频时序指标记录器与雷达
 * services/forensicLogger.ts
 * 
 * 服务端专用模块 (Node.js / Express Server)
 * 采用纯字符串拼接路径与秒级物理追加写入 (appendFileSync)，并内置滑动窗口硬截断机制（最大保留300条）
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { rotateLogFileIfNeededSync, DEFAULT_LOG_MAX_BYTES, DEFAULT_LOG_MAX_BACKUPS } from './logRotation';

function resolveForensicDataDir(): string {
  const candidates = [
    path.join(process.cwd(), 'data'),
    process.env.APPDATA ? path.join(process.env.APPDATA, '0211-savior-trader', 'data') : '',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, '0211-savior-trader', 'data') : '',
    path.join(os.tmpdir(), '0211-savior-trader-data')
  ].filter(Boolean);

  for (const dir of candidates) {
    try {
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
      return dir;
    } catch (_) {}
  }
  return path.join(os.tmpdir(), '0211-savior-trader-data');
}

let resolvedDataDir: string | null = null;
function getForensicLogFile(): string {
  if (!resolvedDataDir) {
    resolvedDataDir = resolveForensicDataDir();
  }
  return path.join(resolvedDataDir, 'forensic_metrics.jsonl');
}

export interface ForensicDataPoint {
  timestamp: number;
  timeStr: string;
  serverRssMB: number;
  serverHeapMB: number;
  clientHeapMB?: number;
  domNodeCount?: number;
  activeWsCount?: number;
  customNote?: string;
}

const pendingNormalLines: string[] = [];
let asyncFlushScheduled = false;
let isFlushing = false;
let isPruneInFlight = false;
let writesSinceLastPrune = 0;
let lastPruneAt = 0;

function scheduleAsyncPrune(logFile: string) {
  const now = Date.now();
  if (isPruneInFlight) return;
  if (writesSinceLastPrune < 60 && now - lastPruneAt < 60_000) return;

  isPruneInFlight = true;
  writesSinceLastPrune = 0;
  lastPruneAt = now;

  fs.promises
    .readFile(logFile, 'utf-8')
    .then((content) => {
      const lines = content.split('\n').filter((line) => line.trim().length > 0);
      if (lines.length > 350) {
        const trimmed = lines.slice(-300).join('\n') + '\n';
        return fs.promises.writeFile(logFile, trimmed, 'utf-8');
      }
    })
    .catch(() => {})
    .finally(() => {
      isPruneInFlight = false;
    });
}

async function flushPendingNormalLines(logFile: string) {
  if (isFlushing || pendingNormalLines.length === 0) return;
  isFlushing = true;
  const batch = pendingNormalLines.splice(0, pendingNormalLines.length).join('');
  try {
    rotateLogFileIfNeededSync(logFile, DEFAULT_LOG_MAX_BYTES, DEFAULT_LOG_MAX_BACKUPS);
    await fs.promises.appendFile(logFile, batch, 'utf-8');
    writesSinceLastPrune += 10;
    scheduleAsyncPrune(logFile);
  } catch (err) {
    console.error('[Forensic Logger Async Error]', err);
  } finally {
    isFlushing = false;
    if (pendingNormalLines.length > 0) {
      setTimeout(() => void flushPendingNormalLines(logFile), 500);
    }
  }
}

/**
 * 核心写盘函数：
 * - 致命/错误/卸载/卡顿事件立即同步落盘，确保异常现场不丢失；
 * - 高频常规指标采用非阻塞异步批量追加 + 低频异步裁剪（60s/60次），彻底消除每1秒同步 readFileSync/writeFileSync 对主线程的阻塞。
 */
export const logForensicMetric = (data: Partial<ForensicDataPoint>) => {
  try {
    const logFile = getForensicLogFile();
    const now = Date.now();
    const mem = process.memoryUsage();
    const note = data.customNote || 'NORMAL';

    const point: ForensicDataPoint = {
      timestamp: now,
      timeStr: new Date(now).toISOString(),
      serverRssMB: Math.round(mem.rss / 1024 / 1024),
      serverHeapMB: Math.round(mem.heapUsed / 1024 / 1024),
      clientHeapMB: data.clientHeapMB || 0,
      domNodeCount: data.domNodeCount || 0,
      activeWsCount: data.activeWsCount || 0,
      customNote: note
    };

    const line = JSON.stringify(point) + '\n';
    const isCritical = /FATAL|ERROR|CRASH|REJECTION|UNLOAD|LAG|EXIT|GONE/i.test(note);

    if (isCritical) {
      rotateLogFileIfNeededSync(logFile, DEFAULT_LOG_MAX_BYTES, DEFAULT_LOG_MAX_BACKUPS);
      fs.appendFileSync(logFile, line, 'utf-8');
      writesSinceLastPrune++;
      scheduleAsyncPrune(logFile);
      return;
    }

    pendingNormalLines.push(line);
    if (pendingNormalLines.length > 120) {
      pendingNormalLines.splice(0, pendingNormalLines.length - 120);
    }
    if (!asyncFlushScheduled) {
      asyncFlushScheduled = true;
      setTimeout(() => {
        asyncFlushScheduled = false;
        void flushPendingNormalLines(logFile);
      }, 2000);
    }
  } catch (err) {
    console.error('[Forensic Logger Error]', err);
  }
};

// 服务端独立巡检定时器（5秒低频采样，避免每秒冗余刷盘）
let serverForensicTimer: ReturnType<typeof setInterval> | null = null;
export const startForensicServerCollector = () => {
  if (serverForensicTimer) return;
  serverForensicTimer = setInterval(() => {
    logForensicMetric({ customNote: 'SERVER_TICK' });
  }, 5000);
};

export const stopForensicServerCollector = () => {
  if (serverForensicTimer) {
    clearInterval(serverForensicTimer);
    serverForensicTimer = null;
  }
};

// 兼容导出前端探针函数（转发至纯客户端安全模块）
export { startClientForensicProbe, stopClientForensicProbe } from './clientForensicProbe';
