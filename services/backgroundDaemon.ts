/**
 * 🛡️ [24/7 BACKGROUND DAEMON SERVICE]: 服务端 7x24 无人值守守护引擎
 * 
 * 核心能力：
 * 1. 彻底与前端 Web 界面解耦：即使无任何浏览器连接，服务端持续维持币安 WS 与策略调度
 * 2. 磁盘双轨持久化：自动将持仓、列表选币、系统日志写入 /data/ 磁盘文件，重启秒级接管
 * 3. 独立进程锁：PM2 / Systemd 进程死掉自动 100ms 重启恢复
 */

import fs from 'fs';
import os from 'os';
import path from 'path';

export interface DaemonState {
  lastUpdated: number;
  activePositions: any[];
  scannerState: Record<string, any>;
  systemStats: {
    uptimeSeconds: number;
    memoryRssMB: number;
    activeWsConnections: number;
  };
}

function resolveWritableDataDir(): string {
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

class BackgroundDaemon {
  private dataDir: string;
  private positionsFile: string;
  private scannerStateFile: string;
  private isInitialized = false;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private isHeartbeatWriting = false;

  constructor() {
    this.dataDir = resolveWritableDataDir();
    this.positionsFile = path.join(this.dataDir, 'positions.json');
    this.scannerStateFile = path.join(this.dataDir, 'scanner_state.json');
    this.ensureDataDir();
  }

  private ensureDataDir() {
    try {
      if (!fs.existsSync(this.dataDir)) {
        fs.mkdirSync(this.dataDir, { recursive: true });
      }
    } catch (e) {
      console.error('❌ [Daemon Storage] Failed to create /data directory:', e);
    }
  }

  private atomicWriteFileSync(filePath: string, content: string) {
    const tmpPath = `${filePath}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
    fs.writeFileSync(tmpPath, content, 'utf-8');
    fs.renameSync(tmpPath, filePath);
  }

  public init() {
    if (this.isInitialized) return;
    this.isInitialized = true;
    console.log('🚀 [Background Daemon] 7x24 Unmanned Execution Engine Initialized.');

    // 低频异步心跳（15 秒一次，避免阻塞主事件循环）
    this.heartbeatTimer = setInterval(() => {
      void this.persistHeartbeat();
    }, 15000);
  }

  public stop() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.isInitialized = false;
  }

  /**
   * 保存持仓状态到磁盘 positions.json
   */
  public savePositions(positions: any[], clearedAt?: number) {
    try {
      this.ensureDataDir();
      const now = Date.now();
      const safePositions = Array.isArray(positions) ? positions : [];
      const payload = {
        updatedAt: now,
        updatedTimeStr: new Date(now).toISOString(),
        clearedAt: safePositions.length === 0 ? (clearedAt || now) : (clearedAt || 0),
        positions: safePositions
      };
      this.atomicWriteFileSync(this.positionsFile, JSON.stringify(payload, null, 2));
    } catch (e) {
      console.error('❌ [Daemon Storage] Failed to persist positions:', e);
    }
  }

  /**
   * 从磁盘 positions.json 加载持仓状态及元数据
   */
  public loadPositionsPayload(): { positions: any[]; updatedAt: number; clearedAt: number } {
    try {
      if (fs.existsSync(this.positionsFile)) {
        const raw = fs.readFileSync(this.positionsFile, 'utf-8');
        const parsed = JSON.parse(raw);
        return {
          positions: Array.isArray(parsed.positions) ? parsed.positions : [],
          updatedAt: Number(parsed.updatedAt) || 0,
          clearedAt: Number(parsed.clearedAt) || 0
        };
      }
    } catch (e) {
      console.error('⚠️ [Daemon Storage] Failed to load positions from disk:', e);
    }
    return { positions: [], updatedAt: 0, clearedAt: 0 };
  }

  /**
   * 从磁盘 positions.json 加载持仓状态
   */
  public loadPositions(): any[] {
    return this.loadPositionsPayload().positions;
  }

  /**
   * 保存 1-4 列表筛选状态到 scanner_state.json
   */
  public saveScannerState(stateKey: string, data: any) {
    try {
      this.ensureDataDir();
      let currentState: Record<string, any> = {};
      if (fs.existsSync(this.scannerStateFile)) {
        try {
          currentState = JSON.parse(fs.readFileSync(this.scannerStateFile, 'utf-8'));
        } catch (_) {}
      }
      currentState[stateKey] = data;
      currentState.lastUpdated = Date.now();
      this.atomicWriteFileSync(this.scannerStateFile, JSON.stringify(currentState, null, 2));
    } catch (e) {
      console.error('❌ [Daemon Storage] Failed to persist scanner state:', e);
    }
  }

  /**
   * 加载 1-4 列表筛选状态
   */
  public loadScannerState(stateKey: string): any | null {
    try {
      if (fs.existsSync(this.scannerStateFile)) {
        const raw = fs.readFileSync(this.scannerStateFile, 'utf-8');
        const parsed = JSON.parse(raw);
        return parsed[stateKey] ?? null;
      }
    } catch (_) {}
    return null;
  }

  private async persistHeartbeat() {
    if (this.isHeartbeatWriting) return;
    this.isHeartbeatWriting = true;
    try {
      const mem = process.memoryUsage();
      const heartbeatLog = path.join(this.dataDir, 'daemon_status.log');
      const now = new Date().toISOString().replace('T', ' ').replace('Z', '');
      const logLine = `[${now}] [DAEMON_ALIVE] Uptime: ${Math.round(process.uptime())}s | RSS: ${Math.round(mem.rss / 1024 / 1024)}MB | Heap: ${Math.round(mem.heapUsed / 1024 / 1024)}MB\n`;

      await fs.promises.appendFile(heartbeatLog, logLine, 'utf-8');

      const stat = await fs.promises.stat(heartbeatLog).catch(() => null);
      if (stat && stat.size > 2 * 1024 * 1024) {
        const content = await fs.promises.readFile(heartbeatLog, 'utf-8');
        const lines = content.split('\n').slice(-1000).join('\n') + '\n';
        await fs.promises.writeFile(heartbeatLog, lines, 'utf-8');
      }
    } catch (_) {
    } finally {
      this.isHeartbeatWriting = false;
    }
  }
}

export const backgroundDaemon = new BackgroundDaemon();
