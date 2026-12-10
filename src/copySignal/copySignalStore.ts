import {
  CopyAuditLog,
  CopySignalPersistedState,
  DEFAULT_GLOBAL_COPY_CONFIG,
  GlobalCopyConfig,
  ScoutAccountConfig,
  VirtualPositionSlot,
} from './copySignalTypes';

const STORAGE_KEY = 'SAFEGUARD_COPY_SIGNAL_LEDGER_V1';
const SCOUT_ACCOUNTS_STORAGE_KEY = 'SAVIOR_SCOUT_ACCOUNTS_V1';
const MAX_LOGS = 200;
const MAX_PROCESSED_IDS = 3000;

type Listener = (state: CopySignalPersistedState) => void;

export function getNextDefaultScoutName(existingScouts: Array<{ name?: string }>): string {
  const used = new Set(existingScouts.map((s) => String(s.name || '').trim()));
  let idx = 1;
  while (used.has(`侦察兵${idx}`)) {
    idx += 1;
  }
  return `侦察兵${idx}`;
}

const isLegacyDefaultScoutName = (name: string): boolean =>
  !name ||
  name === '未命名侦察兵' ||
  name === '稳健带单员1号' ||
  /^带单侦察兵\d+号$/.test(name) ||
  /^侦察兵\d+号\s*-\s*带单员\d+$/.test(name);

const normalizeScoutRecord = (
  raw: Partial<ScoutAccountConfig>,
  fallbackIndex = 0
): ScoutAccountConfig => {
  const rawName = String(raw.name || '').trim();
  const normalizedName = isLegacyDefaultScoutName(rawName)
    ? `侦察兵${fallbackIndex + 1}`
    : rawName;
  const resolvedTraderId =
    raw.leadTraderId !== undefined && String(raw.leadTraderId).trim()
      ? String(raw.leadTraderId).trim()
      : raw.leadPortfolioId !== undefined
        ? String(raw.leadPortfolioId).trim()
        : '';
  const resolvedTraderName =
    raw.leadTraderName !== undefined && String(raw.leadTraderName).trim()
      ? String(raw.leadTraderName).trim()
      : raw.leadInfo?.nickname
        ? String(raw.leadInfo.nickname).trim()
        : '';

  return {
    id: String(raw.id || `SCOUT_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`),
    name: normalizedName,
    exchange:
      raw.exchange === 'OKX'
        ? 'OKX'
        : raw.exchange === 'BINANCE_LEAD'
        ? 'BINANCE_LEAD'
        : 'BINANCE',
    targetExchange:
      raw.targetExchange === 'OKX' || raw.targetExchange === 'BINANCE'
        ? raw.targetExchange
        : 'ACTIVE',
    apiKey: String(raw.apiKey || ''),
    apiSecret: String(raw.apiSecret || ''),
    passphrase: raw.passphrase !== undefined ? String(raw.passphrase) : '',
    leadPortfolioId: raw.leadPortfolioId !== undefined ? String(raw.leadPortfolioId) : resolvedTraderId,
    leadTraderId: resolvedTraderId,
    leadTraderName: resolvedTraderName,
    enabled: Boolean(raw.enabled),
    remark: raw.remark !== undefined ? String(raw.remark).trim() : '',
  sizingMode:
    raw.sizingMode === 'MIRROR_1_TO_1' || raw.sizingMode === 'PROPORTIONAL'
      ? raw.sizingMode
      : 'FIXED_NOTIONAL',
  sizeRatio:
    typeof raw.sizeRatio === 'number' && Number.isFinite(raw.sizeRatio) && raw.sizeRatio > 0
      ? raw.sizeRatio
      : 1.0,
  maxNotionalUsdt:
    typeof raw.maxNotionalUsdt === 'number' &&
    Number.isFinite(raw.maxNotionalUsdt) &&
    raw.maxNotionalUsdt >= 10
      ? raw.maxNotionalUsdt
      : 500,
  minNotionalPolicy: raw.minNotionalPolicy === 'PAD_TO_MIN' ? 'PAD_TO_MIN' : 'SKIP',
  notionalUsdt:
    typeof raw.notionalUsdt === 'number' && Number.isFinite(raw.notionalUsdt)
      ? raw.notionalUsdt
      : 100,
  maxSlippagePct:
    typeof raw.maxSlippagePct === 'number' && Number.isFinite(raw.maxSlippagePct)
      ? raw.maxSlippagePct
      : 1.5,
  onlyFirstEntryPerSymbol:
    raw.onlyFirstEntryPerSymbol !== undefined ? Boolean(raw.onlyFirstEntryPerSymbol) : true,
  exitStrategy:
    raw.exitStrategy === 'STRICT_FOLLOW' || raw.exitStrategy === 'RESCUE_ONLY'
      ? raw.exitStrategy
      : 'ASYMMETRIC_RESCUE',
  rescueTriggerLossPct:
    typeof raw.rescueTriggerLossPct === 'number' && Number.isFinite(raw.rescueTriggerLossPct)
      ? raw.rescueTriggerLossPct
      : -8.0,
  // 重启时所有侦察兵 WS 状态重置为 DISCONNECTED，等待引擎重新做冷启动快照后连接
    wsStatus: 'DISCONNECTED',
    lastHeartbeat: raw.lastHeartbeat,
    leadInfo: raw.leadInfo,
    errorMsg: undefined,
  };
};

class CopySignalStore {
  private state: CopySignalPersistedState;
  private listeners: Set<Listener> = new Set();

  constructor() {
    this.state = this.loadFromDisk();
  }

  private loadDedicatedScouts(): ScoutAccountConfig[] {
    try {
      const rawScouts = localStorage.getItem(SCOUT_ACCOUNTS_STORAGE_KEY);
      if (!rawScouts) return [];
      const parsed = JSON.parse(rawScouts);
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.scouts)
        ? parsed.scouts
        : [];
      return list
        .filter(Boolean)
        .map((s: Partial<ScoutAccountConfig>, idx: number) => normalizeScoutRecord(s, idx));
    } catch (err) {
      console.error('[CopySignalStore] 读取独立侦察兵备份键失败:', err);
      return [];
    }
  }

  private loadFromDisk(): CopySignalPersistedState {
    const dedicatedScouts = this.loadDedicatedScouts();
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<CopySignalPersistedState>;
        const ledgerScouts = Array.isArray(parsed.scouts)
          ? parsed.scouts.filter(Boolean).map((s, idx) => normalizeScoutRecord(s, idx))
          : [];
        const scouts = ledgerScouts.length > 0 ? ledgerScouts : dedicatedScouts;
        return {
          globalConfig: { ...DEFAULT_GLOBAL_COPY_CONFIG, ...(parsed.globalConfig || {}) },
          scouts,
          slots: parsed.slots || [],
          processedSignalIds: parsed.processedSignalIds || [],
          baselineIgnoredKeys: parsed.baselineIgnoredKeys || [],
          logs: parsed.logs || [],
        };
      }
    } catch (err) {
      console.error('[CopySignalStore] 读取持久化账本失败，尝试从独立备份恢复:', err);
    }
    return {
      globalConfig: { ...DEFAULT_GLOBAL_COPY_CONFIG },
      scouts: dedicatedScouts,
      slots: [],
      processedSignalIds: [],
      baselineIgnoredKeys: [],
      logs: [],
    };
  }

  private saveScoutsToDedicatedStorage(): boolean {
    try {
      const serialized = this.state.scouts.map((s) => ({
        id: s.id,
        name: s.name,
        exchange: s.exchange || 'BINANCE',
        targetExchange: s.targetExchange || 'ACTIVE',
        apiKey: s.apiKey || '',
        apiSecret: s.apiSecret || '',
        passphrase: s.passphrase || '',
        leadPortfolioId: s.leadPortfolioId || '',
        leadTraderId: s.leadTraderId || s.leadPortfolioId || '',
        leadTraderName: s.leadTraderName || s.leadInfo?.nickname || '',
        enabled: Boolean(s.enabled),
        sizingMode: s.sizingMode || 'FIXED_NOTIONAL',
        sizeRatio: typeof s.sizeRatio === 'number' && Number.isFinite(s.sizeRatio) ? s.sizeRatio : 1.0,
        maxNotionalUsdt:
          typeof s.maxNotionalUsdt === 'number' && Number.isFinite(s.maxNotionalUsdt)
            ? s.maxNotionalUsdt
            : 500,
        minNotionalPolicy: s.minNotionalPolicy || 'SKIP',
        notionalUsdt: s.notionalUsdt,
        maxSlippagePct: s.maxSlippagePct,
        onlyFirstEntryPerSymbol: Boolean(s.onlyFirstEntryPerSymbol),
        exitStrategy: s.exitStrategy,
        rescueTriggerLossPct: s.rescueTriggerLossPct,
      }));
      localStorage.setItem(SCOUT_ACCOUNTS_STORAGE_KEY, JSON.stringify(serialized));
      return true;
    } catch (err) {
      console.error('[CopySignalStore] 写入独立侦察兵存储失败:', err);
      return false;
    }
  }

  private saveToDisk(): boolean {
    const scoutsOk = this.saveScoutsToDedicatedStorage();
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state));
      return scoutsOk;
    } catch (err) {
      console.error('[CopySignalStore] 写入持久化账本失败:', err);
      return false;
    }
  }

  private emit(): void {
    this.saveToDisk();
    this.listeners.forEach((fn) => fn(this.state));
  }

  public saveScoutsNow(): boolean {
    return this.saveToDisk();
  }

  public getState(): CopySignalPersistedState {
    return this.state;
  }

  public subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public updateGlobalConfig(patch: Partial<GlobalCopyConfig>): void {
    this.state = {
      ...this.state,
      globalConfig: { ...this.state.globalConfig, ...patch },
    };
    this.emit();
  }

  public addScout(scout: ScoutAccountConfig): void {
    this.upsertScout(scout);
  }

  public upsertScout(scout: ScoutAccountConfig): void {
    const idx = this.state.scouts.findIndex((s) => s.id === scout.id);
    const nextScouts = [...this.state.scouts];
    if (idx >= 0) {
      nextScouts[idx] = scout;
    } else {
      nextScouts.push(scout);
    }
    this.state = { ...this.state, scouts: nextScouts };
    this.emit();
  }

  public updateScoutPatch(scoutId: string, patch: Partial<ScoutAccountConfig>): void {
    const nextScouts = this.state.scouts.map((s) =>
      s.id === scoutId ? { ...s, ...patch } : s
    );
    this.state = { ...this.state, scouts: nextScouts };
    this.emit();
  }

  public removeScout(scoutId: string): void {
    this.state = {
      ...this.state,
      scouts: this.state.scouts.filter((s) => s.id !== scoutId),
    };
    this.emit();
  }

  public exportScoutsBackup(): {
    version: number;
    exportedAt: number;
    scouts: ScoutAccountConfig[];
  } {
    return {
      version: 1,
      exportedAt: Date.now(),
      scouts: this.state.scouts.map((s) => ({
        ...normalizeScoutRecord(s),
        enabled: s.enabled,
      })),
    };
  }

  public importScoutsBackup(rawPayload: unknown): { importedCount: number } {
    const rawList = Array.isArray(rawPayload)
      ? rawPayload
      : rawPayload && typeof rawPayload === 'object' && Array.isArray((rawPayload as any).scouts)
      ? (rawPayload as any).scouts
      : null;

    if (!rawList) {
      throw new Error('备份文件格式无效：未找到侦察兵账号列表');
    }

    const validEntries = rawList
      .filter((item: any) => item && typeof item === 'object' && (item.id || item.name || item.apiKey))
      .map((item: Partial<ScoutAccountConfig>, idx: number) => ({
        ...normalizeScoutRecord(item, idx),
        enabled: false,
      }));

    if (validEntries.length === 0) {
      throw new Error('备份文件中未包含有效的侦察兵配置条目');
    }

    const merged = [...this.state.scouts];
    for (const entry of validEntries) {
      const existingIdx = merged.findIndex((s) => s.id === entry.id);
      if (existingIdx >= 0) {
        merged[existingIdx] = entry;
      } else {
        merged.push(entry);
      }
    }

    this.state = {
      ...this.state,
      scouts: merged,
    };
    this.emit();
    return { importedCount: validEntries.length };
  }

  public isSignalProcessed(fingerprint: string): boolean {
    return this.state.processedSignalIds.includes(fingerprint);
  }

  public markSignalProcessed(fingerprint: string): void {
    if (this.isSignalProcessed(fingerprint)) return;
    const next = [fingerprint, ...this.state.processedSignalIds].slice(0, MAX_PROCESSED_IDS);
    this.state = { ...this.state, processedSignalIds: next };
    this.emit();
  }

  public setBaselineIgnoredKeys(scoutId: string, keys: string[]): void {
    const filtered = this.state.baselineIgnoredKeys.filter((k) => !k.startsWith(`${scoutId}_`));
    this.state = {
      ...this.state,
      baselineIgnoredKeys: [...filtered, ...keys],
    };
    this.emit();
  }

  public addSlot(slot: VirtualPositionSlot): void {
    this.state = {
      ...this.state,
      slots: [slot, ...this.state.slots],
    };
    this.emit();
  }

  public updateSlot(slotId: string, patch: Partial<VirtualPositionSlot>): void {
    const nextSlots = this.state.slots.map((slot) =>
      slot.slotId === slotId ? { ...slot, ...patch } : slot
    );
    this.state = { ...this.state, slots: nextSlots };
    this.emit();
  }

  public appendLog(entry: Omit<CopyAuditLog, 'id' | 'timestamp'>): void {
    const log: CopyAuditLog = {
      ...entry,
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      timestamp: Date.now(),
    };
    this.state = {
      ...this.state,
      logs: [log, ...this.state.logs].slice(0, MAX_LOGS),
    };
    this.emit();
  }
}

export const copySignalStore = new CopySignalStore();
