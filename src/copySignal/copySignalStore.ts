import {
  ArchivedFollowTargetRecord,
  buildScoutRemarkMap,
  CopyAuditLog,
  CopySignalPersistedState,
  DEFAULT_GLOBAL_COPY_CONFIG,
  FollowTargetConfig,
  getEffectiveSameSymbolMode,
  getEffectiveScoutCooperationMode,
  GlobalCopyConfig,
  normalizeFollowTargets,
  normalizeScoutRemark,
  resolveScoutLockedExchange,
  ScoutAccountConfig,
  ScoutRemarkMapEntry,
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

  const followTargets: FollowTargetConfig[] = normalizeFollowTargets(raw);
  const primaryActive =
    followTargets.find((t) => t.status === 'ACTIVE') ||
    followTargets.find((t) => t.status === 'DRAINING_CLOSE_ONLY') ||
    followTargets[0];
  const lockedExchange = resolveScoutLockedExchange({
    ...raw,
    followTargets,
    leadPortfolioId: raw.leadPortfolioId !== undefined ? String(raw.leadPortfolioId) : resolvedTraderId,
    leadTraderId: resolvedTraderId,
  });
  const finalTraderId = primaryActive?.traderId || resolvedTraderId;
  const finalTraderName = primaryActive?.nickname || resolvedTraderName;
  const archivedFollowTargets: ArchivedFollowTargetRecord[] = Array.isArray(raw.archivedFollowTargets)
    ? raw.archivedFollowTargets.filter(Boolean).slice(0, 50)
    : [];

  return {
    id: String(raw.id || `SCOUT_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`),
    name: normalizedName,
    exchange:
      raw.exchange === 'OKX'
        ? 'OKX'
        : raw.exchange === 'BINANCE_LEAD'
        ? 'BINANCE_LEAD'
        : 'BINANCE',
    lockedExchange,
    sameSymbolMultiTraderMode: getEffectiveSameSymbolMode(raw.sameSymbolMultiTraderMode),
    followTargets,
    archivedFollowTargets,
    targetExchange:
      raw.targetExchange === 'OKX' || raw.targetExchange === 'BINANCE'
        ? raw.targetExchange
        : 'ACTIVE',
    apiKey: String(raw.apiKey || ''),
    apiSecret: String(raw.apiSecret || ''),
    passphrase: raw.passphrase !== undefined ? String(raw.passphrase) : '',
    leadPortfolioId: finalTraderId || (raw.leadPortfolioId !== undefined ? String(raw.leadPortfolioId) : ''),
    leadTraderId: finalTraderId,
    leadTraderName: finalTraderName,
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
        const mergedGlobal: GlobalCopyConfig = {
          ...DEFAULT_GLOBAL_COPY_CONFIG,
          ...(parsed.globalConfig || {}),
        };
        mergedGlobal.scoutCooperationMode = getEffectiveScoutCooperationMode(
          mergedGlobal.scoutCooperationMode
        );
        return {
          globalConfig: mergedGlobal,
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
        lockedExchange: resolveScoutLockedExchange(s),
        sameSymbolMultiTraderMode: getEffectiveSameSymbolMode(s.sameSymbolMultiTraderMode),
        followTargets: normalizeFollowTargets(s),
        archivedFollowTargets: Array.isArray(s.archivedFollowTargets) ? s.archivedFollowTargets.slice(0, 50) : [],
        targetExchange: s.targetExchange || 'ACTIVE',
        apiKey: s.apiKey || '',
        apiSecret: s.apiSecret || '',
        passphrase: s.passphrase || '',
        leadPortfolioId: s.leadPortfolioId || '',
        leadTraderId: s.leadTraderId || s.leadPortfolioId || '',
        leadTraderName: s.leadTraderName || s.leadInfo?.nickname || '',
        enabled: Boolean(s.enabled),
        remark: normalizeScoutRemark(s.remark),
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

  public getRemarkMap(): Record<string, ScoutRemarkMapEntry> {
    return buildScoutRemarkMap(this.state.scouts);
  }

  private syncSlotsAndLogsForScouts(
    slots: VirtualPositionSlot[],
    logs: CopyAuditLog[],
    updatedScouts: ScoutAccountConfig[],
    previousNameByScoutId: Map<string, string>
  ): { slots: VirtualPositionSlot[]; logs: CopyAuditLog[] } {
    if (updatedScouts.length === 0) {
      return { slots, logs };
    }
    const scoutById = new Map<string, ScoutAccountConfig>();
    for (const sc of updatedScouts) {
      scoutById.set(sc.id, sc);
    }

    let slotsChanged = false;
    const nextSlots = slots.map((slot) => {
      const target = scoutById.get(slot.scoutId);
      if (!target) return slot;
      const nextRemark = normalizeScoutRemark(target.remark);
      if (slot.scoutName === target.name && normalizeScoutRemark(slot.scoutRemark) === nextRemark) {
        return slot;
      }
      slotsChanged = true;
      return {
        ...slot,
        scoutName: target.name,
        scoutRemark: nextRemark,
      };
    });

    let logsChanged = false;
    const nextLogs = logs.map((log) => {
      let target = log.scoutId ? scoutById.get(log.scoutId) : undefined;
      if (!target && !log.scoutId && log.scoutName && log.scoutName !== 'SYSTEM') {
        for (const sc of updatedScouts) {
          const prevName = previousNameByScoutId.get(sc.id) || sc.name;
          if (log.scoutName === prevName || log.scoutName === sc.name) {
            target = sc;
            break;
          }
        }
      }
      if (!target) return log;
      const nextRemark = normalizeScoutRemark(target.remark);
      if (
        log.scoutId === target.id &&
        log.scoutName === target.name &&
        normalizeScoutRemark(log.scoutRemark) === nextRemark
      ) {
        return log;
      }
      logsChanged = true;
      return {
        ...log,
        scoutId: target.id,
        scoutName: target.name,
        scoutRemark: nextRemark,
      };
    });

    return {
      slots: slotsChanged ? nextSlots : slots,
      logs: logsChanged ? nextLogs : logs,
    };
  }

  public addScout(scout: ScoutAccountConfig): void {
    this.upsertScout(scout);
  }

  public upsertScout(scout: ScoutAccountConfig): void {
    const normalizedScout: ScoutAccountConfig = {
      ...scout,
      remark: normalizeScoutRemark(scout.remark),
    };
    const idx = this.state.scouts.findIndex((s) => s.id === normalizedScout.id);
    const prevNameMap = new Map<string, string>();
    const nextScouts = [...this.state.scouts];
    if (idx >= 0) {
      prevNameMap.set(normalizedScout.id, nextScouts[idx].name);
      nextScouts[idx] = normalizedScout;
    } else {
      nextScouts.push(normalizedScout);
    }
    const synced = this.syncSlotsAndLogsForScouts(
      this.state.slots,
      this.state.logs,
      [normalizedScout],
      prevNameMap
    );
    this.state = {
      ...this.state,
      scouts: nextScouts,
      slots: synced.slots,
      logs: synced.logs,
    };
    this.emit();
  }

  public updateScoutPatch(scoutId: string, patch: Partial<ScoutAccountConfig>): void {
    const existing = this.state.scouts.find((s) => s.id === scoutId);
    if (!existing) return;
    const prevNameMap = new Map<string, string>([[scoutId, existing.name]]);
    const normalizedPatch: Partial<ScoutAccountConfig> =
      patch.remark !== undefined
        ? { ...patch, remark: normalizeScoutRemark(patch.remark) }
        : patch;
    const updatedScout: ScoutAccountConfig = { ...existing, ...normalizedPatch };
    const nextScouts = this.state.scouts.map((s) => (s.id === scoutId ? updatedScout : s));
    const shouldSyncMetadata = patch.remark !== undefined || patch.name !== undefined;
    const synced = shouldSyncMetadata
      ? this.syncSlotsAndLogsForScouts(
          this.state.slots,
          this.state.logs,
          [updatedScout],
          prevNameMap
        )
      : { slots: this.state.slots, logs: this.state.logs };
    this.state = {
      ...this.state,
      scouts: nextScouts,
      slots: synced.slots,
      logs: synced.logs,
    };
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
    const prevNameMap = new Map<string, string>();
    for (const entry of validEntries) {
      const existingIdx = merged.findIndex((s) => s.id === entry.id);
      if (existingIdx >= 0) {
        prevNameMap.set(entry.id, merged[existingIdx].name);
        merged[existingIdx] = entry;
      } else {
        merged.push(entry);
      }
    }

    const synced = this.syncSlotsAndLogsForScouts(
      this.state.slots,
      this.state.logs,
      validEntries,
      prevNameMap
    );

    this.state = {
      ...this.state,
      scouts: merged,
      slots: synced.slots,
      logs: synced.logs,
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
    const matchedScout = this.state.scouts.find((s) => s.id === slot.scoutId);
    const enrichedSlot: VirtualPositionSlot = matchedScout
      ? {
          ...slot,
          scoutName: matchedScout.name,
          scoutRemark: normalizeScoutRemark(matchedScout.remark),
        }
      : {
          ...slot,
          scoutRemark: normalizeScoutRemark(slot.scoutRemark),
        };
    this.state = {
      ...this.state,
      slots: [enrichedSlot, ...this.state.slots],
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
    const matchedScout = entry.scoutId
      ? this.state.scouts.find((s) => s.id === entry.scoutId)
      : entry.scoutName && entry.scoutName !== 'SYSTEM'
        ? (() => {
            const matches = this.state.scouts.filter((s) => s.name === entry.scoutName);
            return matches.length === 1 ? matches[0] : undefined;
          })()
        : undefined;
    const log: CopyAuditLog = {
      ...entry,
      scoutId: entry.scoutId || matchedScout?.id,
      scoutName: matchedScout ? matchedScout.name : entry.scoutName,
      scoutRemark: matchedScout
        ? normalizeScoutRemark(matchedScout.remark)
        : normalizeScoutRemark(entry.scoutRemark),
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
