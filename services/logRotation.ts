/**
 * 🛡️ [Rolling Log Archive Utility] 日志与黑匣子文件滚动归档器
 * services/logRotation.ts
 *
 * 防止 7×24 小时无人值守长跑期间，法医时序日志、崩溃黑匣子及审计日志无限膨胀撑爆磁盘。
 * 默认单文件上限 5MB，最多保留 3 份历史归档（.1.bak ~ .3.bak），全部 I/O 异常安全隔离。
 */

import fs from 'fs';

export const DEFAULT_LOG_MAX_BYTES = 5 * 1024 * 1024; // 5 MB
export const DEFAULT_LOG_MAX_BACKUPS = 3;

const asyncRotationInFlight = new Map<string, Promise<boolean>>();

/**
 * 同步检查并执行滚动归档：
 * 当目标文件 >= maxBytes 时，依次顺延 .2.bak -> .3.bak、.1.bak -> .2.bak、当前文件 -> .1.bak，
 * 自动淘汰超过 maxBackups 的最老归档。
 */
export function rotateLogFileIfNeededSync(
  filePath: string,
  maxBytes: number = DEFAULT_LOG_MAX_BYTES,
  maxBackups: number = DEFAULT_LOG_MAX_BACKUPS
): boolean {
  try {
    if (!filePath || maxBytes <= 0 || maxBackups < 1) return false;
    if (!fs.existsSync(filePath)) return false;

    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < maxBytes) return false;

    const oldestBackup = `${filePath}.${maxBackups}.bak`;
    try {
      if (fs.existsSync(oldestBackup)) {
        fs.unlinkSync(oldestBackup);
      }
    } catch (_) {}

    for (let i = maxBackups - 1; i >= 1; i--) {
      const src = `${filePath}.${i}.bak`;
      const dst = `${filePath}.${i + 1}.bak`;
      try {
        if (fs.existsSync(src)) {
          fs.renameSync(src, dst);
        }
      } catch (_) {}
    }

    try {
      fs.renameSync(filePath, `${filePath}.1.bak`);
      return true;
    } catch (_) {
      return false;
    }
  } catch (_) {
    return false;
  }
}

/**
 * 异步无阻塞滚动归档（供高频审计日志异步落盘使用），同路径并发自动去重合并。
 */
export function rotateLogFileIfNeededAsync(
  filePath: string,
  maxBytes: number = DEFAULT_LOG_MAX_BYTES,
  maxBackups: number = DEFAULT_LOG_MAX_BACKUPS
): Promise<boolean> {
  if (!filePath || maxBytes <= 0 || maxBackups < 1) {
    return Promise.resolve(false);
  }

  const existing = asyncRotationInFlight.get(filePath);
  if (existing) return existing;

  const task = (async () => {
    try {
      let stat: fs.Stats;
      try {
        stat = await fs.promises.stat(filePath);
      } catch (_) {
        return false;
      }

      if (!stat.isFile() || stat.size < maxBytes) return false;

      const oldestBackup = `${filePath}.${maxBackups}.bak`;
      try {
        await fs.promises.unlink(oldestBackup);
      } catch (_) {}

      for (let i = maxBackups - 1; i >= 1; i--) {
        const src = `${filePath}.${i}.bak`;
        const dst = `${filePath}.${i + 1}.bak`;
        try {
          await fs.promises.rename(src, dst);
        } catch (_) {}
      }

      try {
        await fs.promises.rename(filePath, `${filePath}.1.bak`);
        return true;
      } catch (_) {
        return false;
      }
    } catch (_) {
      return false;
    } finally {
      if (asyncRotationInFlight.get(filePath) === task) {
        asyncRotationInFlight.delete(filePath);
      }
    }
  })();

  asyncRotationInFlight.set(filePath, task);
  return task;
}
