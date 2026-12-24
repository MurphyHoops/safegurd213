import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { HedgeCycleState } from './strategyEngine';

/**
 * 3. 阶梯防爆换仓循环 — 本地 JSON 原子持久化存储 (仅限 Node.js 主进程/服务端调用)
 */
export class JsonStateStore {
  private readonly baseDir: string;

  constructor(
    baseDir: string = path.join(process.cwd(), 'data', 'staircase_hedge')
  ) {
    this.baseDir = baseDir;
  }

  getFilePath(symbol: string): string {
    const cleanSymbol = symbol
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9_-]/g, '_');
    return path.join(this.baseDir, `hedge_state_${cleanSymbol}.json`);
  }

  async load(symbol: string): Promise<HedgeCycleState | null> {
    const filePath = this.getFilePath(symbol);
    try {
      const raw = await fs.readFile(filePath, 'utf-8');
      const parsed = JSON.parse(raw) as HedgeCycleState;
      if (!parsed || typeof parsed !== 'object' || !parsed.symbol) {
        return null;
      }
      return parsed;
    } catch (err: unknown) {
      const code =
        err && typeof err === 'object' && 'code' in err
          ? String((err as { code?: unknown }).code)
          : '';
      if (code === 'ENOENT') {
        return null;
      }
      throw err;
    }
  }

  async save(state: HedgeCycleState): Promise<void> {
    await fs.mkdir(this.baseDir, { recursive: true });
    const filePath = this.getFilePath(state.symbol);
    const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 8)}`;
    const payload = JSON.stringify(state, null, 2);
    await fs.writeFile(tmpPath, payload, 'utf-8');
    await fs.rename(tmpPath, filePath);
  }

  async clear(symbol: string): Promise<void> {
    const filePath = this.getFilePath(symbol);
    try {
      await fs.unlink(filePath);
    } catch (err: unknown) {
      const code =
        err && typeof err === 'object' && 'code' in err
          ? String((err as { code?: unknown }).code)
          : '';
      if (code !== 'ENOENT') {
        throw err;
      }
    }
  }

  async listSymbols(): Promise<string[]> {
    try {
      const entries = await fs.readdir(this.baseDir);
      return entries
        .filter((f) => f.startsWith('hedge_state_') && f.endsWith('.json'))
        .map((f) => f.slice('hedge_state_'.length, -'.json'.length));
    } catch (err: unknown) {
      const code =
        err && typeof err === 'object' && 'code' in err
          ? String((err as { code?: unknown }).code)
          : '';
      if (code === 'ENOENT') {
        return [];
      }
      throw err;
    }
  }

  /**
   * 仅清理本目录中匹配 hedge_state_*.json 的持久化状态文件，绝不误删无关文件
   */
  async clearAll(): Promise<string[]> {
    const symbols = await this.listSymbols();
    const removed: string[] = [];
    for (const sym of symbols) {
      await this.clear(sym);
      removed.push(sym);
    }
    return removed;
  }
}
