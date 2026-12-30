// 🛡️ [绝对顶部：锁定生产环境与服务端口，杜绝依赖未打包构建工具]
process.env.NODE_ENV = 'production';
process.env.PORT = '3000';

const { app, BrowserWindow, shell, powerSaveBlocker, Tray, Menu, nativeImage, powerMonitor, session } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const { spawn, execFile } = require('child_process');

// 🛡️ [安全硬件加速与纯净渲染配置]
// 彻底禁用 GPU 硬件加速与 GPU 合成，规避 Windows 锁屏/夜间息屏导致显卡驱动重置引起的闪退 (-1073741819)
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('disable-software-rasterizer');
app.commandLine.appendSwitch('disable-gpu-compositing');
app.commandLine.appendSwitch('disable-gpu-rasterization');
app.commandLine.appendSwitch('disable-gpu-sandbox');
app.commandLine.appendSwitch('js-flags', '--max-old-space-size=4096');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion,IntensiveWakeUpThrottling,HighEfficiencyModeAvailable,AudioServiceOutOfProcess');

let mainWindow = null;
let serverProcess = null;
let tray = null;
let isExplicitQuitting = false;
let serverStarted = false;
let serverMode = 'none';
let powerResumeGraceUntil = 0;

// 🛡️ [Node.js 永续生命线 Keep-Alive]: 维持主进程事件循环永不排空
let _daemonKeepAliveTimer = setInterval(() => {
  // 保持主进程事件循环持续活跃
}, 15000);

/**
 * 🛡️ [日志与黑匣子滚动归档器]
 * 单文件达到 5MB 时自动归档为 .1.bak -> .2.bak -> .3.bak（最多保留 3 份），避免 7×24 运行撑爆磁盘
 */
const MAX_ELECTRON_LOG_BYTES = 5 * 1024 * 1024;
const MAX_ELECTRON_LOG_BACKUPS = 3;

function isDirWritable(dirPath) {
  try {
    if (!dirPath) return false;
    if (!fs.existsSync(dirPath)) fs.mkdirSync(dirPath, { recursive: true });
    fs.accessSync(dirPath, fs.constants.W_OK);
    return true;
  } catch (_) {
    return false;
  }
}

function getWritableLogDirs() {
  const candidates = [];
  try {
    if (app && typeof app.getPath === 'function') {
      const userData = app.getPath('userData');
      if (userData) {
        candidates.push(path.join(userData, 'logs'));
        candidates.push(userData);
      }
    }
  } catch (_) {}

  const appDataRoot = process.env.APPDATA || process.env.LOCALAPPDATA;
  if (appDataRoot) {
    candidates.push(path.join(appDataRoot, '0211-savior-trader', 'logs'));
  }

  try {
    const cwd = process.cwd();
    if (cwd && !/\\system32$/i.test(cwd)) {
      candidates.push(path.join(cwd, 'data'));
      candidates.push(cwd);
    }
  } catch (_) {}

  candidates.push(path.join(os.tmpdir(), '0211-savior-trader-logs'));

  const unique = [];
  const seen = new Set();
  for (const dir of candidates) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    if (isDirWritable(dir)) {
      unique.push(dir);
    }
  }
  return unique;
}

function buildRuntimeStateSnapshot() {
  const mem = process.memoryUsage ? process.memoryUsage() : {};
  let winExists = false;
  let winVisible = false;
  let winCrashed = false;
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      winExists = true;
      winVisible = Boolean(mainWindow.isVisible());
      winCrashed = Boolean(
        mainWindow.webContents &&
        typeof mainWindow.webContents.isCrashed === 'function' &&
        mainWindow.webContents.isCrashed()
      );
    }
  } catch (_) {}

  return {
    uptimeSec: Math.round(process.uptime()),
    rssMB: Math.round((mem.rss || 0) / 1024 / 1024),
    heapUsedMB: Math.round((mem.heapUsed || 0) / 1024 / 1024),
    heapTotalMB: Math.round((mem.heapTotal || 0) / 1024 / 1024),
    externalMB: Math.round((mem.external || 0) / 1024 / 1024),
    isPackaged: Boolean(app && app.isPackaged),
    serverStarted,
    serverMode,
    isExplicitQuitting,
    inPowerGrace: Date.now() < powerResumeGraceUntil,
    mainWindow: { exists: winExists, visible: winVisible, crashed: winCrashed },
  };
}

function rotateFileIfNeededSync(filePath, maxBytes = MAX_ELECTRON_LOG_BYTES, maxBackups = MAX_ELECTRON_LOG_BACKUPS) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return false;
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < maxBytes) return false;

    const oldest = `${filePath}.${maxBackups}.bak`;
    try {
      if (fs.existsSync(oldest)) fs.unlinkSync(oldest);
    } catch (_) {}

    for (let i = maxBackups - 1; i >= 1; i--) {
      const src = `${filePath}.${i}.bak`;
      const dst = `${filePath}.${i + 1}.bak`;
      try {
        if (fs.existsSync(src)) fs.renameSync(src, dst);
      } catch (_) {}
    }

    fs.renameSync(filePath, `${filePath}.1.bak`);
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * 🛡️ [无阻塞原子写 JSON 算法]
 * 写入 .tmp -> fsyncSync 刷盘 -> renameSync 替换，带坏文件回滚
 */
function atomicWriteJsonSync(filePath, data) {
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${filePath}.${Date.now()}.${Math.random().toString(36).substring(2, 7)}.tmp`;
    const fd = fs.openSync(tmpPath, 'w');
    fs.writeFileSync(fd, JSON.stringify(data, null, 2), 'utf-8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fs.renameSync(tmpPath, filePath);
  } catch (e) {
    console.error(`❌ Atomic write error for ${filePath}:`, e);
  }
}

// 🛡️ [持久化崩溃黑匣子写入工具]：使用原子写入落盘到 userData/logs 与可写工作目录
function logCrashToFile(moduleName, message, stack, traceId) {
  try {
    const timestamp = Date.now();
    const timeStr = new Date(timestamp).toLocaleString();
    const tid = traceId || `tr_main_${timestamp.toString(36)}_${Math.random().toString(36).substring(2, 6)}`;
    const snapshot = buildRuntimeStateSnapshot();
    const entry = {
      id: 'electron_' + timestamp.toString(36) + '_' + Math.random().toString(36).substring(2, 6),
      traceId: tid,
      timestamp,
      timeStr,
      module: moduleName || 'ELECTRON_CORE',
      reason: message,
      message: String(message || '未知异常'),
      stack: String(stack || ''),
      type: moduleName || 'ELECTRON_CRASH',
      memoryRssMB: snapshot.rssMB,
      memoryHeapMB: snapshot.heapUsedMB,
      runtimeState: snapshot,
      unacknowledged: true
    };

    const writableDirs = getWritableLogDirs();
    const jsonTargets = [];
    for (const dir of writableDirs) {
      jsonTargets.push(path.join(dir, 'crash_reports.json'));
    }

    for (const targetPath of jsonTargets.slice(0, 3)) {
      try {
        rotateFileIfNeededSync(targetPath);
        let reports = [];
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
        atomicWriteJsonSync(targetPath, reports);
      } catch (_) {}
    }

    // 追加写入纯文本日志（优先 userData/logs 与可写目录）
    const txtLog = `[${timeStr}] [TraceID:${tid}] [${moduleName}] ${message} | State=${JSON.stringify(snapshot)}\n${stack ? stack + '\n' : ''}`;
    for (const dir of writableDirs.slice(0, 3)) {
      try {
        const electronCrashLog = path.join(dir, 'electron_crash.log');
        rotateFileIfNeededSync(electronCrashLog);
        fs.appendFileSync(electronCrashLog, txtLog, 'utf-8');
      } catch (_) {}
    }
  } catch (_) {}
}

// 🛡️ [物理级进程退出日志 (Exit Logger)]
function recordPhysicalExit(eventName, details) {
  try {
    const now = new Date();
    const timeStr = now.toISOString().replace('T', ' ').replace('Z', '');
    const snapshot = buildRuntimeStateSnapshot();
    const memSummary = `RSS: ${snapshot.rssMB}MB, Heap: ${snapshot.heapUsedMB}MB/${snapshot.heapTotalMB}MB, Ext: ${snapshot.externalMB}MB`;
    const detailsStr = typeof details === 'object' ? JSON.stringify(details) : String(details);
    const line = `[${timeStr}] [ELECTRON_MAIN] [PID:${process.pid}|PPID:${process.ppid}] [EVENT:${eventName}] ${detailsStr} | Uptime: ${snapshot.uptimeSec}s | Memory: ${memSummary} | State: ${JSON.stringify({ serverMode: snapshot.serverMode, win: snapshot.mainWindow, explicitQuit: snapshot.isExplicitQuitting })}\n`;

    const writableDirs = getWritableLogDirs();
    for (const dir of writableDirs.slice(0, 3)) {
      try {
        const targetPath = path.join(dir, 'process_exit.log');
        rotateFileIfNeededSync(targetPath);
        fs.appendFileSync(targetPath, line, 'utf-8');
      } catch (_) {}
    }
  } catch (_) {}
}

function acquireSingleInstanceWithTakeoverGrace() {
  if (process.env.ELECTRON_RUN_AS_NODE === '1') {
    console.log('🚀 [Electron Guard] 纯 Node.js 服务模式运行，跳过 UI 单实例互斥');
    return true;
  }

  let gotTheLock = app.requestSingleInstanceLock();
  if (gotTheLock) return true;

  // 若携带 --relaunched 标志，旧进程可能正在释放 Windows 命名互斥锁，采用短暂重试避免自杀竞争
  const isRelaunched = process.argv.includes('--relaunched');
  if (isRelaunched) {
    const deadline = Date.now() + 3500;
    const sab = new SharedArrayBuffer(4);
    const view = new Int32Array(sab);
    while (!gotTheLock && Date.now() < deadline) {
      try {
        Atomics.wait(view, 0, 0, 250);
      } catch (_) {
        break;
      }
      gotTheLock = app.requestSingleInstanceLock();
    }
  }

  if (!gotTheLock) {
    console.log('⚠️ [Electron Guard] 检测到已有实例正在运行，自动退出重复进程并聚焦主实例');
    recordPhysicalExit('DUPLICATE_INSTANCE_EXIT', { pid: process.pid, isRelaunched });
    app.quit();
    process.exit(0);
  }
  return true;
}

acquireSingleInstanceWithTakeoverGrace();

// 🛡️ [操作系统物理防挂起休眠锁]
let powerBlockerId = null;

function acquirePowerSaveBlocker() {
  try {
    if (powerBlockerId === null || !powerSaveBlocker.isStarted(powerBlockerId)) {
      powerBlockerId = powerSaveBlocker.start('prevent-app-suspension');
      console.log(`🛡️ [PowerGuard] 已成功启用操作系统物理防挂起休眠锁 (powerBlockerId: ${powerBlockerId})`);
    }
  } catch (e) {
    console.warn('⚠️ [PowerGuard] powerSaveBlocker 启动失败:', e);
  }
}

function releasePowerSaveBlocker() {
  try {
    if (powerBlockerId !== null && powerSaveBlocker.isStarted(powerBlockerId)) {
      powerSaveBlocker.stop(powerBlockerId);
      console.log(`🛡️ [PowerGuard] 已安全释放防休眠挂起锁 (powerBlockerId: ${powerBlockerId})`);
      powerBlockerId = null;
    }
  } catch (e) {
    console.warn('⚠️ [PowerGuard] releasePowerSaveBlocker 异常:', e);
  }
}

// 🛡️ [Windows 系统级防休眠]
if (process.platform === 'win32') {
  try {
    const { exec } = require('child_process');
    exec('powercfg /change standby-timeout-ac 0', () => {});
    exec('powercfg /change hibernate-timeout-ac 0', () => {});
  } catch (_) {}
}

// 🛡️ [Windows 自启动恢复]
if (app && typeof app.setLoginItemSettings === 'function') {
  try {
    app.setLoginItemSettings({
      openAtLogin: true,
      openAsHidden: false
    });
    console.log('🛡️ [Electron Guard] 已开启 Windows 开机/重启后自动恢复交易守护 (openAtLogin)');
  } catch (e) {
    console.warn('⚠️ 设置开机自启失败:', e);
  }
}

// 通知后台守护引擎与主服务处理电源/休眠唤醒事件
let lastPowerSuspendAt = 0;
let lastClockTickAt = Date.now();

function notifyLocalServerPowerEvent(event, graceMs = 30000) {
  try {
    const payload = JSON.stringify({ event, graceMs, timestamp: Date.now() });
    const req = http.request(
      'http://127.0.0.1:3000/api/telemetry/power-event',
      {
        method: 'POST',
        timeout: 3000,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload)
        }
      },
      (res) => { res.resume(); }
    );
    req.on('error', () => {});
    req.on('timeout', () => { try { req.destroy(); } catch (_) {} });
    req.write(payload);
    req.end();
  } catch (_) {}
}

function notifyRendererPowerResume(sourceEvent) {
  try {
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents) {
      mainWindow.webContents
        .executeJavaScript(
          `window.dispatchEvent(new CustomEvent('savior-power-resume', { detail: { source: ${JSON.stringify(String(sourceEvent || 'resume'))}, at: ${Date.now()} } }))`
        )
        .catch(() => {});
    }
  } catch (_) {}
}

function notifyBackendPowerResume() {
  try {
    const req = http.request('http://127.0.0.1:8089/api/reconnect-ws', { method: 'GET', timeout: 3000 }, (res) => { res.resume(); });
    req.on('error', () => {});
    req.on('timeout', () => { try { req.destroy(); } catch (_) {} });
    req.end();
  } catch (_) {}
  notifyLocalServerPowerEvent('resume', 35000);
  notifyRendererPowerResume('power-resume');
}

// 时钟跳跃保护：即便某些休眠场景未触发 powerMonitor:resume，也自动检测 5 秒巡检时间差跳跃并授予心跳宽限期
const _clockJumpGuardTimer = setInterval(() => {
  const now = Date.now();
  const delta = now - lastClockTickAt;
  lastClockTickAt = now;
  if (delta > 15000) {
    powerResumeGraceUntil = now + 35000;
    console.log(`🛡️ [PowerMonitor] 检测到系统时钟跳跃 (+${Math.round(delta / 1000)}s)，授予 35 秒心跳恢复宽限期并重置计时`);
    notifyLocalServerPowerEvent('clock_jump', 35000);
    notifyRendererPowerResume('clock_jump');
  }
}, 5000);

// 🛡️ [Windows 会话与电源事件完整免疫守护 & 休眠恢复 Socket 重置]
if (powerMonitor) {
  powerMonitor.on('suspend', () => {
    lastPowerSuspendAt = Date.now();
    powerResumeGraceUntil = Date.now() + 60000;
    console.log('🛡️ [PowerMonitor] 系统挂起事件，通知看门狗暂停心跳超时判定并保持后台引擎');
    recordPhysicalExit('powerMonitor:suspend', {});
    notifyLocalServerPowerEvent('suspend', 60000);
  });
  powerMonitor.on('resume', () => {
    const now = Date.now();
    const suspendDurationMs = lastPowerSuspendAt > 0 ? now - lastPowerSuspendAt : 0;
    powerResumeGraceUntil = now + 35000;
    lastClockTickAt = now;
    console.log(`🛡️ [PowerMonitor] 系统恢复 (休眠时长 ${Math.round(suspendDurationMs / 1000)}s)，授予 35 秒宽限期并检查渲染进程健康态`);
    recordPhysicalExit('powerMonitor:resume', { suspendDurationMs });
    notifyBackendPowerResume();
    if (mainWindow && !mainWindow.isDestroyed()) {
      const isRendererCrashed = mainWindow.webContents && typeof mainWindow.webContents.isCrashed === 'function'
        ? mainWindow.webContents.isCrashed()
        : false;
      if (isRendererCrashed) {
        console.warn('🔄 [PowerMonitor] 检测到休眠恢复后渲染进程已崩溃 (isCrashed=true)，执行重载恢复...');
        mainWindow.reload();
      }
      if (!mainWindow.isVisible()) mainWindow.show();
    }
  });
  powerMonitor.on('lock-screen', () => {
    console.log('🛡️ [PowerMonitor] 屏幕锁定/RDP断开，后台量化交易永续运行');
  });
  powerMonitor.on('unlock-screen', () => {
    powerResumeGraceUntil = Math.max(powerResumeGraceUntil, Date.now() + 20000);
    notifyLocalServerPowerEvent('resume', 20000);
    notifyRendererPowerResume('unlock-screen');
    console.log('🛡️ [PowerMonitor] 屏幕解锁/RDP重连，恢复主窗口并刷新宽限期');
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (!mainWindow.isVisible()) mainWindow.show();
    }
  });
  powerMonitor.on('shutdown', () => {
    recordPhysicalExit('powerMonitor:shutdown', { reason: 'OS shutting down or user logging off' });
  });
}

// 拦截 Windows 会话注销/关闭信号
app.on('session-end', (e) => {
  console.warn('🛡️ [Electron Guard] 收到 Windows session-end 会话信号，拦截退出保护交易');
  if (e && typeof e.preventDefault === 'function') {
    e.preventDefault();
  }
  recordPhysicalExit('app:session-end', {});
});

// 捕获 GPU 进程崩溃并优雅恢复
app.on('gpu-process-gone', (event, details) => {
  console.warn('⚠️ [Electron Guard] GPU 渲染引擎瞬时异常或驱动重置:', details);
  logCrashToFile('ELECTRON_GPU_GONE', `GPU驱动重置或进程异常: reason=${details.reason}, exitCode=${details.exitCode}`);
});

// 全局底层退出与信号监听
process.on('exit', (code) => {
  recordPhysicalExit('exit', { code, reason: 'Node.js event loop terminated' });
});

process.on('beforeExit', (code) => {
  recordPhysicalExit('beforeExit', { code, reason: isExplicitQuitting ? 'Explicit quit' : 'Event loop empty, re-arming keepalive' });
  if (!isExplicitQuitting) {
    if (_daemonKeepAliveTimer) clearInterval(_daemonKeepAliveTimer);
    _daemonKeepAliveTimer = setInterval(() => {}, 15000);
  }
});

process.on('SIGINT', () => {
  recordPhysicalExit('SIGINT', { signal: 'SIGINT', source: 'Keyboard interrupt or terminal Ctrl+C, intercepted' });
});

process.on('SIGTERM', () => {
  recordPhysicalExit('SIGTERM', { signal: 'SIGTERM', source: 'Termination signal from OS or parent process, intercepted' });
});

const RECOVERABLE_MAIN_ERROR_CODES = new Set([
  'EPIPE',
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
  'ENOBUFS',
  'EPROTO',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_PREMATURE_CLOSE',
  'ERR_SOCKET_CLOSED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'Z_DATA_ERROR',
  'Z_BUF_ERROR',
  'WS_ERR_INVALID_CLOSE_CODE',
  'WS_ERR_INVALID_UTF8',
  'WS_ERR_UNEXPECTED_MASK',
]);

function isRecoverableMainError(err) {
  if (!err) return false;
  const code = String(err.code || '').toUpperCase();
  if (code && (RECOVERABLE_MAIN_ERROR_CODES.has(code) || code.startsWith('ERR_SSL_') || code.startsWith('UND_ERR_'))) {
    return true;
  }
  const msg = String(err.message || err || '');
  if (
    /EPIPE|ECONNRESET|ECONNABORTED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|socket hang up|read ECONNRESET|write EPIPE|Client network socket disconnected|Unexpected server response|WebSocket is not open|Invalid WebSocket frame|fetch failed|aborted/i.test(
      msg
    )
  ) {
    return true;
  }
  const stack = String(err.stack || '');
  if (/node:_http_|node:https|node:tls|node:net|WebSocket|undici|scoutPrivateWsManager/i.test(stack)) {
    return true;
  }
  return false;
}

const recentMainCrashKeys = new Map();
function isMainCrashThrottled(key) {
  const now = Date.now();
  const prev = recentMainCrashKeys.get(key) || 0;
  if (now - prev < 3000) return true;
  recentMainCrashKeys.set(key, now);
  if (recentMainCrashKeys.size > 50) {
    const oldest = recentMainCrashKeys.keys().next().value;
    if (oldest) recentMainCrashKeys.delete(oldest);
  }
  return false;
}

let nonRecoverableMainErrors = [];

function stopBackendServerGracefully(done, maxWaitMs = 1500) {
  const proc = serverProcess;
  serverProcess = null;
  if (!proc || proc.killed) {
    done();
    return;
  }
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    if (forceTimer) clearTimeout(forceTimer);
    done();
  };
  let forceTimer = setTimeout(() => {
    try { proc.kill('SIGKILL'); } catch (_) {}
    setTimeout(finish, 150);
  }, maxWaitMs);
  proc.once('exit', finish);
  try {
    proc.kill('SIGTERM');
  } catch (_) {
    finish();
  }
}

function performRaceFreeRelaunch(reasonTag) {
  try {
    recordPhysicalExit('WATCHDOG_SAFE_RELAUNCH', { reasonTag });
    releasePowerSaveBlocker();
    if (_daemonKeepAliveTimer) clearInterval(_daemonKeepAliveTimer);
    if (_clockJumpGuardTimer) clearInterval(_clockJumpGuardTimer);
    stopBackendServerGracefully(() => {
      try {
        if (typeof app.releaseSingleInstanceLock === 'function') {
          app.releaseSingleInstanceLock();
        }
      } catch (_) {}
      const cleanArgs = process.argv
        .slice(1)
        .filter((a) => a !== '--relaunched')
        .concat(['--relaunched']);
      app.relaunch({ args: cleanArgs });
      app.exit(0);
    }, 1500);
  } catch (e) {
    console.error('❌ safe relaunch failed:', e);
  }
}

// 🛡️ [uncaughtException 隔离防护 + 仅在高频不可恢复异常时安全自愈重启]
process.on('uncaughtException', (err) => {
  if (isRecoverableMainError(err)) {
    const codeTag = err && err.code ? err.code : String(err && err.message ? err.message : 'NET_ERR').slice(0, 60);
    if (!isMainCrashThrottled(`rec:${codeTag}`)) {
      console.warn(`🛡️ [Electron Main] 捕获可恢复网络/Socket/WS 异常 (${codeTag})，已安全隔离并保持主进程常驻运行`);
    }
    return;
  }

  const traceId = `tr_uncaught_${Date.now().toString(36)}`;
  console.error(`🚨 [Electron Main] Uncaught Exception (${traceId}):`, err);
  if (!isMainCrashThrottled(`uncaught:${err ? err.message : ''}`)) {
    logCrashToFile('ELECTRON_MAIN_UNCAUGHT', err ? err.message : 'Uncaught Exception', err ? err.stack : '', traceId);
    recordPhysicalExit('uncaughtException', { traceId, code: err?.code, message: err?.message, stack: err?.stack });
  }

  const now = Date.now();
  nonRecoverableMainErrors.push(now);
  nonRecoverableMainErrors = nonRecoverableMainErrors.filter((t) => now - t < 60000);

  // 仅当 60 秒内连续出现 >=3 次不可恢复主进程异常时才触发带锁释放的安全重启，杜绝单次局部异常引发重启竞争自杀
  if (nonRecoverableMainErrors.length >= 3) {
    performRaceFreeRelaunch(`HIGH_FREQ_UNCAUGHT_${traceId}`);
  }
});

process.on('unhandledRejection', (reason) => {
  const errObj = reason instanceof Error ? reason : { message: String(reason || ''), code: reason && reason.code };
  if (isRecoverableMainError(errObj)) {
    const codeTag = errObj.code || String(errObj.message || 'ASYNC_NET_ERR').slice(0, 60);
    if (!isMainCrashThrottled(`rej_rec:${codeTag}`)) {
      console.warn(`🛡️ [Electron Main] 捕获可恢复异步网络/WS 拒绝 (${codeTag})，主进程继续运行`);
    }
    return;
  }
  const msg = typeof reason === 'string' ? reason : (reason && reason.message) || 'Unhandled Rejection';
  const stack = reason && reason.stack ? reason.stack : '';
  if (isMainCrashThrottled(`rej:${msg}`)) return;
  const traceId = `tr_rejection_${Date.now().toString(36)}`;
  console.error(`⚠️ [Electron Main] Unhandled Rejection (${traceId}):`, reason);
  logCrashToFile('ELECTRON_MAIN_REJECTION', msg, stack, traceId);
  recordPhysicalExit('unhandledRejection', { traceId, reason: msg });
});

app.on('before-quit', (e) => {
  recordPhysicalExit('app:before-quit', { defaultPrevented: e ? e.defaultPrevented : false, isExplicitQuitting });
  if (!isExplicitQuitting) {
    e.preventDefault();
    console.warn('🛡️ [Electron Guard] 拦截到非用户显式退出信号 (before-quit)，系统保持 24/7 量化后台永续运行！');
  }
});

app.on('second-instance', () => {
  console.log('🛡️ [Electron Guard] 收到唤醒信号，自动唤醒并置顶现有主看盘窗口');
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.setAlwaysOnTop(true);
    mainWindow.focus();
    setTimeout(() => {
      try {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.setAlwaysOnTop(false);
        }
      } catch (_) {}
    }, 1000);
  } else {
    createWindow();
  }
});

function createTray() {
  if (tray) return;
  try {
    const iconPath = path.join(__dirname, 'build', 'icon.png');
    let trayIcon;
    if (fs.existsSync(iconPath)) {
      trayIcon = nativeImage.createFromPath(iconPath);
    } else {
      const base64Png = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAA0SURBVDhPY/wPBAwUACYoTSRgVAcMY8D4f4phfPj//39GRkamgXE3QeXkgoEaGEZ1wDAKAFx0Iq0k3D59AAAAAElFTkSuQmCC';
      trayIcon = nativeImage.createFromBuffer(Buffer.from(base64Png, 'base64'));
    }

    tray = new Tray(trayIcon);
    tray.setToolTip('0211自动找币防爆仓救世之星 (后台交易永续守护中)');

    const contextMenu = Menu.buildFromTemplate([
      {
        label: '🟢 显示看盘主控制台',
        click: () => {
          if (!mainWindow || mainWindow.isDestroyed()) {
            createWindow();
          } else {
            mainWindow.show();
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.focus();
          }
        }
      },
      { type: 'separator' },
      {
        label: '🛡️ 量化引擎：运行中',
        enabled: false
      },
      { type: 'separator' },
      {
        label: '⛔ 彻底退出程序',
        click: () => {
          isExplicitQuitting = true;
          console.log('⛔ [Tray] 用户显式触发彻底退出程序...');
          releasePowerSaveBlocker();
          if (serverProcess) {
            try { serverProcess.kill(); } catch (_) {}
          }
          if (mainWindow && !mainWindow.isDestroyed()) {
            try { mainWindow.destroy(); } catch (_) {}
          }
          app.quit();
        }
      }
    ]);

    tray.setContextMenu(contextMenu);

    tray.on('click', () => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        createWindow();
      } else if (mainWindow.isVisible()) {
        mainWindow.hide();
      } else {
        mainWindow.show();
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.focus();
      }
    });
  } catch (err) {
    console.warn('⚠️ 系统托盘初始化跳过 (无头环境或受限环境):', err);
  }
}

function createWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
    return;
  }

  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1200,
    minHeight: 720,
    title: '0211自动找币防爆仓救世之星 - 桌面客户端',
    backgroundColor: '#020617',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: false,
      backgroundThrottling: false
    }
  });

  // 🛡️ [全链路 Electron 渲染崩溃钩子 (区分 OOM, crashed, killed)]
  let rendererCrashTimes = [];
  mainWindow.webContents.on('render-process-gone', (event, details) => {
    const traceId = `tr_render_${Date.now().toString(36)}`;
    const reasonCat = details.reason === 'oom' ? 'OOM内存溢出' : details.reason === 'crashed' ? '显卡/内核崩溃' : details.reason === 'killed' ? '系统强杀' : details.reason;
    console.error(`🛡️ [Electron Guard] 渲染进程异常终止 (${reasonCat}): reason=${details.reason}, exitCode=${details.exitCode}`);
    logCrashToFile('ELECTRON_RENDERER_GONE', `渲染进程异常 (${reasonCat}): reason=${details.reason}, exitCode=${details.exitCode}`, '', traceId);
    recordPhysicalExit('render-process-gone', { traceId, reason: details.reason, exitCode: details.exitCode });

    if (!isExplicitQuitting) {
      const now = Date.now();
      rendererCrashTimes.push(now);
      rendererCrashTimes = rendererCrashTimes.filter((t) => now - t < 120000);

      // 仅在 2 分钟内 >=5 次连续崩溃时才执行锁安全整体重启，平时优先保护内嵌后台交易引擎并重建干净窗口
      if (rendererCrashTimes.length >= 5) {
        console.warn('🚨 [Watchdog Guard] 检测到渲染窗口 2 分钟内高频崩溃 >=5 次，触发无锁竞争全局重启！');
        logCrashToFile('WATCHDOG_RELAUNCH_TRIGGERED', '渲染窗口高频崩溃，触发安全全局重启', '', traceId);
        performRaceFreeRelaunch(`RENDERER_CRASH_LOOP_${traceId}`);
        return;
      }

      const recoverDelayMs = rendererCrashTimes.length >= 3 ? 3000 : 300;
      console.log(`🔄 [Electron Guard] 将在 ${recoverDelayMs}ms 后重建渲染窗口以隔离崩溃现场...`);

      try {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy();
      } catch (_) {}
      mainWindow = null;

      setTimeout(() => {
        try {
          if (!isExplicitQuitting && (!mainWindow || mainWindow.isDestroyed())) createWindow();
        } catch (e) {
          console.error('❌ 重建看盘主窗口异常:', e);
        }
      }, recoverDelayMs);
    }
  });

  // 🛡️ [webContents 无响应与插件崩溃钩子 (结合 isCrashed 与休眠宽限期容错)]
  let unresponsiveConfirmTimer = null;
  let unresponsiveHardRecoverTimer = null;
  const clearUnresponsiveTimers = () => {
    if (unresponsiveConfirmTimer) {
      clearTimeout(unresponsiveConfirmTimer);
      unresponsiveConfirmTimer = null;
    }
    if (unresponsiveHardRecoverTimer) {
      clearTimeout(unresponsiveHardRecoverTimer);
      unresponsiveHardRecoverTimer = null;
    }
  };

  mainWindow.webContents.on('unresponsive', () => {
    const now = Date.now();
    const isCrashed = mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && typeof mainWindow.webContents.isCrashed === 'function'
      ? mainWindow.webContents.isCrashed()
      : false;

    // 如果是系统休眠刚唤醒或时钟跳跃造成的瞬时卡顿且未崩溃，授予宽限期并通知后端重置心跳计时，避免误报假死
    if (!isCrashed && now < powerResumeGraceUntil) {
      console.log('🛡️ [Electron Guard] 休眠唤醒宽限期内瞬时无响应，忽略误报并延长服务端心跳宽限期...');
      notifyLocalServerPowerEvent('resume', 25000);
      return;
    }

    if (isCrashed) {
      const traceId = `tr_crashed_${now.toString(36)}`;
      console.error('🚨 [Electron Guard] 渲染进程已物理崩溃 (webContents.isCrashed()=true)，触发恢复...');
      logCrashToFile('ELECTRON_RENDERER_CRASHED', '渲染进程物理崩溃 (isCrashed=true)', '', traceId);
      try {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.reload();
      } catch (_) {}
      return;
    }

    clearUnresponsiveTimers();
    unresponsiveConfirmTimer = setTimeout(() => {
      unresponsiveConfirmTimer = null;
      if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.webContents) return;
      const stillCrashed = typeof mainWindow.webContents.isCrashed === 'function' && mainWindow.webContents.isCrashed();
      if (Date.now() < powerResumeGraceUntil && !stillCrashed) return;
      const traceId = `tr_unresponsive_${Date.now().toString(36)}`;
      console.warn(`⚠️ [Electron Guard] 渲染窗口持续无响应挂起 12s (isCrashed=${stillCrashed})，记录诊断快照...`);
      logCrashToFile('ELECTRON_RENDERER_UNRESPONSIVE', `渲染窗口无响应挂起 12s (unresponsive, isCrashed=${stillCrashed})`, '', traceId);

      // 二次确认：若持续卡死超过 30 秒且 JS 探针无响应，自动刷新渲染页面恢复界面，同时保留后端挂机进程
      unresponsiveHardRecoverTimer = setTimeout(() => {
        unresponsiveHardRecoverTimer = null;
        if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.webContents || isExplicitQuitting) return;
        if (Date.now() < powerResumeGraceUntil) return;
        console.warn('🔄 [Electron Guard] 渲染窗口持续冻结超 30s，执行原地重载恢复...');
        logCrashToFile('ELECTRON_RENDERER_FROZEN_RELOAD', '渲染窗口持续无响应超 30s，自动执行 reload 恢复', '', traceId);
        try {
          mainWindow.reload();
        } catch (_) {}
      }, 18000);
    }, 12000);
  });

  mainWindow.webContents.on('plugin-crashed', (event, name, version) => {
    const traceId = `tr_plugin_${Date.now().toString(36)}`;
    console.warn(`⚠️ [Electron Guard] 插件崩溃: ${name} (${version})`);
    logCrashToFile('ELECTRON_PLUGIN_CRASHED', `插件崩溃: ${name} v${version}`, '', traceId);
  });

  mainWindow.webContents.on('responsive', () => {
    clearUnresponsiveTimers();
    notifyLocalServerPowerEvent('resume', 15000);
    console.log('✅ [Electron Guard] 渲染窗口恢复响应，重置看门狗宽限计时');
  });

  // 防假死显示兜底
  let readyShowFallbackTimer = null;
  mainWindow.once('ready-to-show', () => {
    if (readyShowFallbackTimer) {
      clearTimeout(readyShowFallbackTimer);
      readyShowFallbackTimer = null;
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
  readyShowFallbackTimer = setTimeout(() => {
    readyShowFallbackTimer = null;
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      mainWindow.show();
      mainWindow.focus();
    }
  }, 1500);

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https:') || url.startsWith('http:')) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });

  const targetUrl = process.env.ELECTRON_START_URL || 'http://localhost:3000';
  const healthUrl = targetUrl.replace(/\/+$/, '') + '/api/health';
  let checkAndLoadTimer = null;
  let loadFailCount = 0;
  let healthProbeAttempts = 0;
  let consecutive429Probes = 0;

  const parseRetryAfterHeaderMs = (headers) => {
    try {
      const raw = headers && headers['retry-after'];
      if (!raw) return 0;
      const trimmed = String(raw).trim();
      const sec = Number(trimmed);
      if (Number.isFinite(sec) && sec > 0) return Math.min(20000, Math.ceil(sec * 1000));
      const dateMs = Date.parse(trimmed);
      if (Number.isFinite(dateMs)) {
        const delta = dateMs - Date.now();
        if (delta > 0) return Math.min(20000, delta);
      }
    } catch (_) {}
    return 0;
  };

  const probeLocalServerReady = (cb) => {
    try {
      const req = http.get(healthUrl, { timeout: 2000 }, (res) => {
        res.resume();
        if (res.statusCode === 200) {
          cb({ state: 'ready', retryAfterMs: 0 });
        } else if (res.statusCode === 429) {
          cb({ state: 'rate_limited', retryAfterMs: parseRetryAfterHeaderMs(res.headers) });
        } else {
          cb({ state: 'not_ready', retryAfterMs: 0 });
        }
      });
      req.on('timeout', () => {
        try { req.destroy(); } catch (_) {}
        cb({ state: 'not_ready', retryAfterMs: 0 });
      });
      req.on('error', () => cb({ state: 'not_ready', retryAfterMs: 0 }));
    } catch (_) {
      cb({ state: 'not_ready', retryAfterMs: 0 });
    }
  };

  mainWindow.webContents.on('did-finish-load', () => {
    loadFailCount = 0;
    healthProbeAttempts = 0;
    consecutive429Probes = 0;
  });

  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return; // -3 ERR_ABORTED 属于正常跳转中断
    loadFailCount++;
    console.warn(`⚠️ [Electron Guard] 主页面加载失败 (${errorCode}: ${errorDescription}) url=${validatedURL}, retry=${loadFailCount}`);
    if (loadFailCount === 8) {
      logCrashToFile('ELECTRON_DID_FAIL_LOAD_RETRYING', `主界面加载连续失败 8 次，切换至 5s 慢速持久探测: ${errorCode} ${errorDescription}`, '', `tr_load_${Date.now().toString(36)}`);
    }
    if (checkAndLoadTimer) clearTimeout(checkAndLoadTimer);
    const delay = loadFailCount > 8 ? 5000 : Math.min(800 * loadFailCount, 4000);
    checkAndLoadTimer = setTimeout(checkAndLoad, delay);
  });

  const checkAndLoad = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    healthProbeAttempts++;
    probeLocalServerReady(({ state, retryAfterMs }) => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (state === 'ready' || healthProbeAttempts >= 40) {
        consecutive429Probes = 0;
        try {
          mainWindow.loadURL(targetUrl).catch(() => {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            if (checkAndLoadTimer) clearTimeout(checkAndLoadTimer);
            checkAndLoadTimer = setTimeout(checkAndLoad, 2000);
          });
        } catch (_) {}
      } else if (state === 'rate_limited') {
        consecutive429Probes++;
        const expDelay = Math.min(20000, 3000 * Math.pow(2, Math.max(0, consecutive429Probes - 1)));
        const delay = Math.max(expDelay, retryAfterMs || 0);
        console.warn(`⚠️ [Electron Guard] /api/health 触发 HTTP 429 限流，自动退避 ${Math.ceil(delay / 1000)}s 后重试`);
        if (checkAndLoadTimer) clearTimeout(checkAndLoadTimer);
        checkAndLoadTimer = setTimeout(checkAndLoad, delay);
      } else {
        const delay = Math.min(600 + healthProbeAttempts * 150, 1500);
        if (checkAndLoadTimer) clearTimeout(checkAndLoadTimer);
        checkAndLoadTimer = setTimeout(checkAndLoad, delay);
      }
    });
  };

  checkAndLoad();

  mainWindow.on('close', (e) => {
    if (!isExplicitQuitting) {
      e.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    clearUnresponsiveTimers();
    if (readyShowFallbackTimer) {
      clearTimeout(readyShowFallbackTimer);
      readyShowFallbackTimer = null;
    }
    if (checkAndLoadTimer) {
      clearTimeout(checkAndLoadTimer);
      checkAndLoadTimer = null;
    }
    mainWindow = null;
  });
}

// 🛡️ [捕获子进程/GPU 异常并记录物理退出码]
app.on('child-process-gone', (event, details) => {
  const traceId = `tr_child_${Date.now().toString(36)}`;
  console.warn('⚠️ [Electron Guard] 子进程或 GPU 引擎终止:', details);
  logCrashToFile('ELECTRON_CHILD_PROCESS_GONE', `子进程/GPU退出: type=${details.type}, reason=${details.reason}, name=${details.name}, exitCode=${details.exitCode}`, '', traceId);
  if (details.type === 'GPU' || details.reason === 'crashed') {
    try {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.reload();
    } catch (_) {}
  }
});

// 启动本地后台服务 (server.ts / server.cjs)
let serverRestartAttempts = 0;
let stableRunTimer = null;

function startBackendServer() {
  if (serverStarted) return;

  try {
    const isDev = !app.isPackaged && process.env.NODE_ENV === 'development';
    if (isDev) {
      serverStarted = true;
      serverMode = 'dev-external';
      return;
    }

    const serverScript = path.join(__dirname, 'dist', 'server.cjs');
    try {
      require(serverScript);
      serverStarted = true;
      serverMode = 'in-process';
      console.log('✅ [Electron Guard] 后台量化服务已成功内嵌至主进程');
      return;
    } catch (inProcessErr) {
      logCrashToFile('BACKEND_SERVER_INPROCESS_FALLBACK', inProcessErr ? inProcessErr.message : '', inProcessErr ? inProcessErr.stack : '');
    }

    serverMode = 'child-process';
    serverProcess = spawn(process.execPath, [serverScript], {
      cwd: __dirname,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_ENV: 'production', PORT: '3000' },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    if (serverProcess.stdout) {
      serverProcess.stdout.on('data', (d) => { try { process.stdout.write(d); } catch (_) {} });
    }
    if (serverProcess.stderr) {
      serverProcess.stderr.on('data', (d) => { try { process.stderr.write(d); } catch (_) {} });
    }

    serverProcess.on('error', (err) => {
      logCrashToFile('BACKEND_SERVER_SPAWN_ERROR', err ? err.message : 'Spawn Error', err ? err.stack : '');
    });

    if (stableRunTimer) clearTimeout(stableRunTimer);
    stableRunTimer = setTimeout(() => {
      if (serverProcess && !serverProcess.killed) serverRestartAttempts = 0;
    }, 30000);

    serverProcess.on('exit', (code, signal) => {
      serverProcess = null;
      logCrashToFile('BACKEND_SERVER_EXIT', `后台交易服务进程退出: code=${code}, signal=${signal}`);
      recordPhysicalExit('CHILD_SERVER_EXIT', { code, signal });
      if (stableRunTimer) clearTimeout(stableRunTimer);
      if (!isExplicitQuitting) {
        serverRestartAttempts++;
        const retryDelay = Math.min(1000 * Math.pow(1.3, Math.min(serverRestartAttempts, 10)), 15000);
        setTimeout(startBackendServer, retryDelay);
      }
    });
  } catch (err) {
    logCrashToFile('BACKEND_SERVER_INIT_CRASH', err ? err.message : 'Init Exception', err ? err.stack : '');
    recordPhysicalExit('CHILD_SERVER_INIT_CRASH', { message: err?.message });
    setTimeout(startBackendServer, 3000);
  }
}

// 🛡️ [PC 端系统代理自动识别与注入]: 在内嵌/子进程后端启动前自动读取 Electron resolveProxy / Windows 注册表代理
const PROXY_DETECT_TIMEOUT_MS = 1500;
const PROXY_RECHECK_INTERVAL_MS = 30000;
const EXPLICIT_PROXY_ENV_KEYS = [
  'SCOUT_PROXY_URLS',
  'BINANCE_BAPI_PROXY_URLS',
  'PROXY_URLS',
  'HTTPS_PROXY',
  'https_proxy',
  'HTTP_PROXY',
  'http_proxy',
  'ALL_PROXY',
  'all_proxy',
];

let _hasExternalProxyEnv = EXPLICIT_PROXY_ENV_KEYS.some((k) => Boolean(String(process.env[k] || '').trim()));
let _electronInjectedProxyUrl = '';
let _systemProxyInFlight = null;
let _systemProxyRetryTimer = null;
let _warnedSocksOnlyProxy = false;

function normalizeHttpProxyCandidate(raw, defaultProtocol = 'http:') {
  let clean = String(raw || '').trim();
  if (!clean) return '';
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(clean)) {
    clean = `${defaultProtocol}//${clean}`;
  }
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (!parsed.hostname) return '';
    return parsed.origin;
  } catch (_) {
    return '';
  }
}

function getSafeProxyDisplayHost(proxyUrl) {
  try {
    return new URL(proxyUrl).host || 'proxy';
  } catch (_) {
    return 'proxy';
  }
}

function ensureNoProxyLoopback() {
  const required = ['localhost', '127.0.0.1', '::1'];
  const existing = String(process.env.NO_PROXY || process.env.no_proxy || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const seen = new Set(existing.map((s) => s.toLowerCase()));
  for (const host of required) {
    if (!seen.has(host)) {
      existing.push(host);
      seen.add(host);
    }
  }
  const merged = existing.join(',');
  process.env.NO_PROXY = merged;
  process.env.no_proxy = merged;
}

function parsePacProxyDirective(pacStr) {
  const text = String(pacStr || '').trim();
  if (!text) return { proxyUrl: '', sawSocksOnly: false };
  const parts = text.split(';').map((p) => p.trim()).filter(Boolean);
  let sawSocks = false;
  let httpFallback = '';
  for (const part of parts) {
    const match = part.match(/^([A-Za-z0-9]+)\s+(.+)$/);
    if (!match) continue;
    const kind = match[1].toUpperCase();
    const target = match[2].trim();
    if (kind === 'HTTPS') {
      const normalized = normalizeHttpProxyCandidate(target, 'https:');
      if (normalized) return { proxyUrl: normalized, sawSocksOnly: false };
    } else if (kind === 'PROXY' || kind === 'HTTP') {
      const normalized = normalizeHttpProxyCandidate(target, 'http:');
      if (normalized && !httpFallback) httpFallback = normalized;
    } else if (kind === 'SOCKS' || kind === 'SOCKS4' || kind === 'SOCKS5') {
      sawSocks = true;
    }
  }
  if (httpFallback) return { proxyUrl: httpFallback, sawSocksOnly: false };
  return { proxyUrl: '', sawSocksOnly: sawSocks };
}

function parseWindowsProxyServerValue(proxyServerRaw) {
  const raw = String(proxyServerRaw || '').trim();
  if (!raw) return { proxyUrl: '', sawSocksOnly: false };
  if (raw.includes('=')) {
    const entries = {};
    for (const seg of raw.split(';')) {
      const eqIdx = seg.indexOf('=');
      if (eqIdx <= 0) continue;
      const proto = seg.slice(0, eqIdx).trim().toLowerCase();
      const addr = seg.slice(eqIdx + 1).trim();
      if (proto && addr) entries[proto] = addr;
    }
    const httpsCandidate = entries.https
      ? normalizeHttpProxyCandidate(entries.https, entries.https.startsWith('https://') ? 'https:' : 'http:')
      : '';
    if (httpsCandidate) return { proxyUrl: httpsCandidate, sawSocksOnly: false };
    const httpCandidate = entries.http
      ? normalizeHttpProxyCandidate(entries.http, 'http:')
      : '';
    if (httpCandidate) return { proxyUrl: httpCandidate, sawSocksOnly: false };
    return { proxyUrl: '', sawSocksOnly: Boolean(entries.socks || entries.socks5 || entries.socks4) };
  }
  const single = normalizeHttpProxyCandidate(raw, 'http:');
  if (single) return { proxyUrl: single, sawSocksOnly: false };
  return { proxyUrl: '', sawSocksOnly: /^socks/i.test(raw) };
}

function resolveElectronSessionProxy(timeoutMs) {
  if (!session || !session.defaultSession || typeof session.defaultSession.resolveProxy !== 'function') {
    return Promise.resolve({ proxyUrl: '', sawSocksOnly: false });
  }
  let timer = null;
  const racePromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ proxyUrl: '', sawSocksOnly: false }), Math.max(200, timeoutMs));
  });
  const resolvePromise = session.defaultSession
    .resolveProxy('https://fapi.binance.com')
    .then((pac) => parsePacProxyDirective(pac))
    .catch(() => ({ proxyUrl: '', sawSocksOnly: false }));
  return Promise.race([resolvePromise, racePromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function readWindowsRegistryProxy(timeoutMs) {
  if (process.platform !== 'win32') {
    return Promise.resolve({ proxyUrl: '', sawSocksOnly: false });
  }
  return new Promise((resolve) => {
    try {
      execFile(
        'reg',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        { timeout: Math.max(200, timeoutMs), windowsHide: true },
        (err, stdout) => {
          if (err || !stdout) {
            resolve({ proxyUrl: '', sawSocksOnly: false });
            return;
          }
          const enableMatch = stdout.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i);
          const enabled = enableMatch ? parseInt(enableMatch[1], 16) === 1 : false;
          if (!enabled) {
            resolve({ proxyUrl: '', sawSocksOnly: false });
            return;
          }
          const serverMatch = stdout.match(/ProxyServer\s+REG_SZ\s+(.+)/i);
          resolve(parseWindowsProxyServerValue(serverMatch ? serverMatch[1] : ''));
        }
      );
    } catch (_) {
      resolve({ proxyUrl: '', sawSocksOnly: false });
    }
  });
}

function stopSystemProxyRecheckTimer() {
  if (_systemProxyRetryTimer) {
    clearInterval(_systemProxyRetryTimer);
    _systemProxyRetryTimer = null;
  }
}

function ensureSystemProxyRecheckTimer() {
  if (_hasExternalProxyEnv || _electronInjectedProxyUrl || _systemProxyRetryTimer) return;
  _systemProxyRetryTimer = setInterval(() => {
    if (isExplicitQuitting || _hasExternalProxyEnv || _electronInjectedProxyUrl) {
      stopSystemProxyRecheckTimer();
      return;
    }
    resolveAndApplySystemProxy({ source: 'recheck' }).catch(() => {});
  }, PROXY_RECHECK_INTERVAL_MS);
  if (_systemProxyRetryTimer && typeof _systemProxyRetryTimer.unref === 'function') {
    _systemProxyRetryTimer.unref();
  }
}

async function resolveAndApplySystemProxy(options = {}) {
  const source = options.source || 'startup';
  if (_hasExternalProxyEnv) {
    ensureNoProxyLoopback();
    stopSystemProxyRecheckTimer();
    return { applied: false, reason: 'explicit-env' };
  }
  if (_electronInjectedProxyUrl) {
    stopSystemProxyRecheckTimer();
    return { applied: true, proxyHost: getSafeProxyDisplayHost(_electronInjectedProxyUrl), source: 'cached' };
  }
  if (_systemProxyInFlight) return _systemProxyInFlight;

  const task = (async () => {
    const startedAt = Date.now();
    let totalTimer = null;
    const detectWork = (async () => {
      const electronRes = await resolveElectronSessionProxy(PROXY_DETECT_TIMEOUT_MS);
      if (electronRes.proxyUrl) {
        return { ...electronRes, via: 'electron-resolveProxy' };
      }
      const remainMs = PROXY_DETECT_TIMEOUT_MS - (Date.now() - startedAt);
      if (remainMs >= 200) {
        const regRes = await readWindowsRegistryProxy(remainMs);
        if (regRes.proxyUrl) {
          return { ...regRes, via: 'windows-registry' };
        }
        return {
          proxyUrl: '',
          sawSocksOnly: Boolean(electronRes.sawSocksOnly || regRes.sawSocksOnly),
          via: 'none',
        };
      }
      return { proxyUrl: '', sawSocksOnly: electronRes.sawSocksOnly, via: 'timeout' };
    })();

    const capPromise = new Promise((resolve) => {
      totalTimer = setTimeout(
        () => resolve({ proxyUrl: '', sawSocksOnly: false, via: 'timeout' }),
        PROXY_DETECT_TIMEOUT_MS
      );
    });

    const result = await Promise.race([detectWork, capPromise]).finally(() => {
      if (totalTimer) clearTimeout(totalTimer);
    });

    if (result && result.proxyUrl) {
      _electronInjectedProxyUrl = result.proxyUrl;
      process.env.HTTPS_PROXY = result.proxyUrl;
      process.env.HTTP_PROXY = result.proxyUrl;
      ensureNoProxyLoopback();
      stopSystemProxyRecheckTimer();
      console.log(
        `🌐 [Electron Proxy] 已自动识别并注入系统代理 (${result.via}, ${source}): ${getSafeProxyDisplayHost(result.proxyUrl)}`
      );
      return { applied: true, proxyHost: getSafeProxyDisplayHost(result.proxyUrl), via: result.via };
    }

    if (result && result.sawSocksOnly && !_warnedSocksOnlyProxy) {
      _warnedSocksOnlyProxy = true;
      console.warn(
        '⚠️ [Electron Proxy] 仅检测到 SOCKS 代理，当前后端仅支持 HTTP/HTTPS 代理端口；请在代理客户端开启 HTTP/混合端口并启用系统代理。'
      );
    } else if (source === 'startup') {
      console.log('ℹ️ [Electron Proxy] 未检测到可用系统 HTTP/HTTPS 代理，将以直连启动并在后台每 30s 自动重检');
    }
    ensureSystemProxyRecheckTimer();
    return { applied: false, reason: result ? result.via : 'none' };
  })();

  _systemProxyInFlight = task;
  try {
    return await task;
  } finally {
    _systemProxyInFlight = null;
  }
}

app.whenReady().then(async () => {
  acquirePowerSaveBlocker();
  try {
    await resolveAndApplySystemProxy({ source: 'startup' });
  } catch (_) {}
  startBackendServer();
  createWindow();
  createTray();
  recordPhysicalExit('app:ready', { isPackaged: app.isPackaged, relaunched: process.argv.includes('--relaunched') });

  app.on('activate', () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow();
    } else {
      mainWindow.show();
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
});

app.on('window-all-closed', (e) => {
  if (e && typeof e.preventDefault === 'function') e.preventDefault();
  recordPhysicalExit('app:window-all-closed', { isExplicitQuitting });

  if (isExplicitQuitting) {
    if (serverProcess) { try { serverProcess.kill(); } catch (e) {} }
    app.quit();
    return;
  }

  if (!mainWindow || mainWindow.isDestroyed()) {
    setImmediate(() => {
      if (!isExplicitQuitting && (!mainWindow || mainWindow.isDestroyed())) createWindow();
    });
  }
});

app.on('will-quit', (e) => {
  recordPhysicalExit('app:will-quit', { defaultPrevented: e ? e.defaultPrevented : false });
  if (!isExplicitQuitting) {
    e.preventDefault();
  } else {
    releasePowerSaveBlocker();
    stopSystemProxyRecheckTimer();
    if (_daemonKeepAliveTimer) clearInterval(_daemonKeepAliveTimer);
    if (_clockJumpGuardTimer) clearInterval(_clockJumpGuardTimer);
    if (serverProcess) { try { serverProcess.kill(); } catch (e) {} }
  }
});

app.on('quit', (event, exitCode) => {
  recordPhysicalExit('app:quit', { exitCode });
});
