/**
 * 🛡️ [Scout Live Signal Bridge & Expiry Safety Fallback]
 * services/scoutLiveBridge.ts
 *
 * 阶段四核心模块：实盘信号安全桥接与授权到期兜底引擎
 * - 严禁修改任何 @LOCKED 核心风控/防爆仓算法，仅通过安全指令队列投递至现有 MainAccountBridgeAdapter
 * - 一键毕业转实盘：校验实盘档位配额与剩余槽位数，无缝继承模拟侦察兵全套参数
 * - 防爆仓权限门控：读取 scoutEntitlements.ts (antiLiqIncluded || antiLiqAddon)，决定是否打标接入全局防爆仓保护
 * - 到期安全兜底：过期立即停止新信号抓取与新开仓投递，但放行存量实盘仓位的平仓信号、自主止盈止损与防爆仓保护直至持仓归零
 */

import fs from 'fs';
import path from 'path';
import { ENABLE_COMMERCIAL_LIMIT } from '../config/commercialConfig';
import { getScoutLicenseStatus, ScoutLicenseStatusResponse } from './scoutEntitlements';
import {
  DEFAULT_MAIN_CONTROL_PAYLOAD,
  MainAccountControlPayload,
  ScoutConnectionMode,
  ScoutDirectionFilter,
  ScoutExitStrategyMode,
  ScoutFilteredSignal,
  ScoutMonitorTaskConfig,
  ScoutSizingMode,
  ScoutSourceExchange,
  scoutSignalMonitor,
} from './scoutSignalMonitor';
import {
  buildScoutSymbolIsolationKey,
  generateCopyLotId,
  getEffectiveSameSymbolMode,
  getEffectiveScoutCooperationMode,
  parseScoutTargetKey,
} from '../src/copySignal/copySignalTypes';

export interface GraduatedLiveScoutRecord {
  scoutId: string;
  scoutName: string;
  exchange: ScoutSourceExchange;
  connectionMode: ScoutConnectionMode;
  leadPortfolioId?: string;
  boundTraderNickname?: string;
  sizingMode: ScoutSizingMode;
  sizeRatio: number;
  notionalUsdt: number;
  maxNotionalUsdt: number;
  maxTotalCapitalUsdt?: number;
  leverageMode?: 'FOLLOW_TRADER' | 'FIXED';
  leverage?: number;
  maxSlippagePct: number;
  onlyFirstEntryPerSymbol: boolean;
  followOpen: boolean;
  followAdd: boolean;
  followClose: boolean;
  ignoreHistoricalPositions: boolean;
  debounceSeconds: number;
  directionFilter: ScoutDirectionFilter;
  symbolAllowlist: string[];
  symbolBlacklist: string[];
  maxConcurrentPositions: number;
  exitStrategy: ScoutExitStrategyMode;
  antiLiqTakeoverEnabled: boolean;
  rescueTriggerLossPct: number;
  disconnectFuseSeconds: number;
  abnormalDrawdownFusePct: number;
  graduatedAt: number;
  graduatedFromSimRoiPct?: number;
  active: boolean;
}

export interface LivePositionSlot {
  slotId: string;
  scoutId: string;
  parentScoutId?: string;
  scoutName: string;
  traderId?: string;
  traderNickname?: string;
  lotId?: string;
  isolationKey?: string;
  tagId?: string;
  marginMode?: 'CROSS' | 'ISOLATED';
  exchange: ScoutSourceExchange;
  symbol: string;
  positionSide: 'LONG' | 'SHORT';
  entryPrice: number;
  qty: number;
  notionalUsdt: number;
  currentMarkPrice: number;
  unrealizedPnlPct: number;
  peakPnlPct: number;
  exitStrategy: ScoutExitStrategyMode;
  rescueTriggerLossPct: number;
  antiLiqProtected: boolean;
  controlOwner: 'SCOUT_CONTROL' | 'RESCUE_TAKEOVER' | 'INDEPENDENT_TP_SL';
  status:
    | 'ACTIVE'
    | 'CLOSING'
    | 'CLOSED_BY_SCOUT'
    | 'CLOSED_BY_TP_SL'
    | 'CLOSED_BY_RESCUE'
    | 'CLOSED_EXTERNALLY'
    | 'OPEN_FAILED';
  openedAt: number;
  closingRequestedAt?: number;
  closedAt?: number;
  closeReason?: string;
  retainedAfterExpiry?: boolean;
}

export interface LiveDispatchCommand {
  commandId: string;
  slotId: string;
  scoutId: string;
  parentScoutId?: string;
  scoutName: string;
  traderId?: string;
  traderNickname?: string;
  lotId?: string;
  isolationKey?: string;
  action: 'OPEN' | 'ADD' | 'REDUCE' | 'CLOSE' | 'HANDOFF_ANTI_LIQ';
  symbol: string;
  positionSide: 'LONG' | 'SHORT';
  targetExchange?: 'BINANCE' | 'OKX';
  notionalUsdt: number;
  qty: number;
  refPrice: number;
  antiLiqProtected: boolean;
  exitStrategy: ScoutExitStrategyMode;
  rescueTriggerLossPct: number;
  tagId?: string;
  reduceOnly?: boolean;
  orderType?: 'MARKET' | 'LIMIT';
  marginMode?: 'CROSS' | 'ISOLATED';
  positionMode?: 'HEDGE';
  signalTimeoutSeconds?: number;
  maxSlippagePct?: number;
  reason: string;
  createdAt: number;
  status: 'PENDING' | 'ACKED' | 'FAILED';
  errorMsg?: string;
}

export interface LiveBridgeAuditLog {
  id: string;
  timestamp: number;
  scoutId: string;
  parentScoutId?: string;
  scoutName: string;
  traderId?: string;
  traderNickname?: string;
  lotId?: string;
  isolationKey?: string;
  symbol: string;
  action: string;
  level: 'INFO' | 'SUCCESS' | 'WARN' | 'ERROR';
  detail: string;
}

export interface GraduateLiveResult {
  success: boolean;
  error?: string;
  record?: GraduatedLiveScoutRecord;
  antiLiqEligible?: boolean;
  remainingLiveSlots?: number;
  license?: ScoutLicenseStatusResponse;
}

export interface LiveBridgeStateResponse {
  updatedAt: number;
  expiryGuardActive: boolean;
  license: Pick<
    ScoutLicenseStatusResponse,
    | 'tier'
    | 'tierName'
    | 'isExpired'
    | 'remainingDays'
    | 'remainingHours'
    | 'maxLiveScouts'
    | 'antiLiqIncluded'
    | 'antiLiqAddon'
    | 'antiLiqEnabled'
  >;
  usedLiveSlots: number;
  remainingLiveSlots: number;
  mainControl: MainAccountControlPayload;
  graduatedScouts: GraduatedLiveScoutRecord[];
  activeSlots: LivePositionSlot[];
  recentClosedSlots: LivePositionSlot[];
  pendingCommands: LiveDispatchCommand[];
  logs: LiveBridgeAuditLog[];
}

interface PersistedLiveLedger {
  version: number;
  updatedAt: number;
  mainControl?: MainAccountControlPayload;
  graduatedScouts: Record<string, GraduatedLiveScoutRecord>;
  slots: LivePositionSlot[];
  commands: LiveDispatchCommand[];
  logs: LiveBridgeAuditLog[];
}

const LIVE_LEDGER_FILE = path.join(process.cwd(), 'scout_live_ledger.json');
const MAX_CLOSED_SLOTS_KEEP = 80;
const MAX_COMMANDS_KEEP = 120;
const MAX_LOGS_KEEP = 100;

const round2 = (n: number) => (Number.isFinite(n) ? Math.round(n * 100) / 100 : 0);
const round4 = (n: number) => (Number.isFinite(n) ? Math.round(n * 10000) / 10000 : 0);

class ScoutLiveBridge {
  private graduatedScouts = new Map<string, GraduatedLiveScoutRecord>();
  private slots: LivePositionSlot[] = [];
  private commands: LiveDispatchCommand[] = [];
  private logs: LiveBridgeAuditLog[] = [];
  private mainControl: MainAccountControlPayload = { ...DEFAULT_MAIN_CONTROL_PAYLOAD };
  private mainMarginSnapshot: {
    totalMarginUsdt: number;
    usedCopyMarginUsdt: number;
    updatedAt: number;
  } | null = null;
  private expiryGuardActive = false;
  private saveTimer: NodeJS.Timeout | null = null;
  private changeListeners = new Set<() => void>();
  private notifyTimer: NodeJS.Timeout | null = null;
  private loaded = false;
  private reconcileZeroStreak = new Map<string, number>();

  constructor() {
    this.loadFromDisk();
  }

  public onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
      if (this.changeListeners.size === 0 && this.notifyTimer) {
        clearTimeout(this.notifyTimer);
        this.notifyTimer = null;
      }
    };
  }

  private notifyChange(immediate = false): void {
    if (this.changeListeners.size === 0) return;
    if (immediate) {
      if (this.notifyTimer) {
        clearTimeout(this.notifyTimer);
        this.notifyTimer = null;
      }
      for (const listener of this.changeListeners) {
        try {
          listener();
        } catch {}
      }
      return;
    }
    if (this.notifyTimer) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null;
      for (const listener of this.changeListeners) {
        try {
          listener();
        } catch {}
      }
    }, 30);
  }

  private sanitizeMainControl(
    ctrl?: Partial<MainAccountControlPayload> | null
  ): MainAccountControlPayload {
    const src = ctrl && typeof ctrl === 'object' ? ctrl : {};
    const bufferMode = src.bufferMode === 'FIXED_USDT' ? 'FIXED_USDT' : 'PERCENT';
    const bufferRaw = Number(src.bufferValue);
    const maxTotalSymbolsRaw = Number(src.maxTotalSymbols);
    const maxSingleCapRaw = Number(src.maxSingleSymbolCapitalUsdt);
    const timeoutRaw = Number(src.signalTimeoutSeconds);
    const slippageRaw = Number(src.maxSlippagePct);
    return {
      bufferMode,
      bufferValue:
        Number.isFinite(bufferRaw) && bufferRaw >= 0
          ? bufferMode === 'PERCENT'
            ? Math.min(95, Math.round(bufferRaw * 100) / 100)
            : Math.min(1000000, Math.round(bufferRaw * 100) / 100)
          : this.mainControl.bufferValue,
      maxTotalSymbols:
        Number.isFinite(maxTotalSymbolsRaw) && maxTotalSymbolsRaw >= 1
          ? Math.min(50, Math.round(maxTotalSymbolsRaw))
          : this.mainControl.maxTotalSymbols,
      maxSingleSymbolCapitalUsdt:
        Number.isFinite(maxSingleCapRaw) && maxSingleCapRaw >= 10
          ? Math.min(5000000, Math.round(maxSingleCapRaw * 100) / 100)
          : this.mainControl.maxSingleSymbolCapitalUsdt,
      conflictMode:
        src.conflictMode === 'TAGGED_ISOLATED' ? 'TAGGED_ISOLATED' : 'FIRST_EXCLUSIVE',
      reverseSignalPolicy:
        src.reverseSignalPolicy === 'REJECT_OPPOSITE' ? 'REJECT_OPPOSITE' : 'ALLOW_HEDGE',
      initialPositionPolicy:
        src.initialPositionPolicy === 'MARKET_CATCHUP' ? 'MARKET_CATCHUP' : 'IGNORE_OLD',
      oldPositionBetterPriceOnly:
        src.oldPositionBetterPriceOnly !== undefined
          ? Boolean(src.oldPositionBetterPriceOnly)
          : Boolean(this.mainControl.oldPositionBetterPriceOnly),
      addPositionPolicy:
        src.addPositionPolicy === 'SYNC_ADD' ? 'SYNC_ADD' : 'FIRST_ENTRY_ONLY',
      signalTimeoutSeconds:
        Number.isFinite(timeoutRaw) && timeoutRaw >= 1
          ? Math.min(120, Math.round(timeoutRaw))
          : this.mainControl.signalTimeoutSeconds,
      maxSlippagePct:
        Number.isFinite(slippageRaw) && slippageRaw >= 0.05
          ? Math.min(20, Math.round(slippageRaw * 100) / 100)
          : this.mainControl.maxSlippagePct,
      orderType: src.orderType === 'LIMIT' ? 'LIMIT' : 'MARKET',
      marginMode: src.marginMode === 'ISOLATED' ? 'ISOLATED' : 'CROSS',
      positionMode: 'HEDGE',
      scoutCooperationMode: getEffectiveScoutCooperationMode(
        src.scoutCooperationMode ?? this.mainControl.scoutCooperationMode
      ),
      ...(src.lockedMultiScoutId !== undefined
        ? { lockedMultiScoutId: src.lockedMultiScoutId }
        : this.mainControl.lockedMultiScoutId !== undefined
          ? { lockedMultiScoutId: this.mainControl.lockedMultiScoutId }
          : {}),
      ...(src.lockedMultiScoutLabel !== undefined
        ? { lockedMultiScoutLabel: src.lockedMultiScoutLabel }
        : this.mainControl.lockedMultiScoutLabel !== undefined
          ? { lockedMultiScoutLabel: this.mainControl.lockedMultiScoutLabel }
          : {}),
      ...(src.scoutTargetCounts && typeof src.scoutTargetCounts === 'object'
        ? { scoutTargetCounts: src.scoutTargetCounts }
        : this.mainControl.scoutTargetCounts
          ? { scoutTargetCounts: this.mainControl.scoutTargetCounts }
          : {}),
      ...(src.scoutSameSymbolModes && typeof src.scoutSameSymbolModes === 'object'
        ? { scoutSameSymbolModes: src.scoutSameSymbolModes }
        : this.mainControl.scoutSameSymbolModes
          ? { scoutSameSymbolModes: this.mainControl.scoutSameSymbolModes }
          : {}),
      ...(src.scoutTargetMetaMap && typeof src.scoutTargetMetaMap === 'object'
        ? { scoutTargetMetaMap: src.scoutTargetMetaMap }
        : this.mainControl.scoutTargetMetaMap
          ? { scoutTargetMetaMap: this.mainControl.scoutTargetMetaMap }
          : {}),
    };
  }

  public setMainControl(ctrl?: Partial<MainAccountControlPayload> | null): MainAccountControlPayload {
    if (ctrl && typeof ctrl === 'object') {
      this.mainControl = this.sanitizeMainControl(ctrl);
      this.scheduleSave();
    }
    return { ...this.mainControl };
  }

  public getMainControl(): MainAccountControlPayload {
    return { ...this.mainControl };
  }

  public updateMainMarginSnapshot(
    snapshot?: { totalMarginUsdt?: number; usedCopyMarginUsdt?: number } | null
  ): void {
    if (!snapshot || typeof snapshot !== 'object') return;
    const total = Number(snapshot.totalMarginUsdt);
    const used = Number(snapshot.usedCopyMarginUsdt);
    if (!Number.isFinite(total) || total < 0) return;
    this.mainMarginSnapshot = {
      totalMarginUsdt: total,
      usedCopyMarginUsdt: Number.isFinite(used) && used >= 0 ? used : 0,
      updatedAt: Date.now(),
    };
  }

  private checkMainBufferAllowsOrder(
    notionalUsdt: number,
    leverage: number
  ): { allowed: boolean; reason?: string } {
    const snap = this.mainMarginSnapshot;
    if (!snap || Date.now() - snap.updatedAt > 90_000 || snap.totalMarginUsdt <= 0) {
      return { allowed: true };
    }
    const ctrl = this.mainControl;
    const freeMargin = Math.max(0, snap.totalMarginUsdt - snap.usedCopyMarginUsdt);
    const estOrderMargin = Math.max(1, notionalUsdt / Math.max(1, leverage || 10));
    const minBuffer =
      ctrl.bufferMode === 'FIXED_USDT'
        ? Math.max(0, ctrl.bufferValue)
        : snap.totalMarginUsdt * (Math.max(0, ctrl.bufferValue) / 100);
    if (freeMargin - estOrderMargin < minBuffer) {
      return {
        allowed: false,
        reason: `主账号预留缓冲金红线保护：可用余额 ${round2(freeMargin)}U - 预估占用 ${round2(
          estOrderMargin
        )}U < 最低缓冲 ${round2(minBuffer)}U，已拦截本次开仓`,
      };
    }
    return { allowed: true };
  }

  private loadFromDisk(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      if (!fs.existsSync(LIVE_LEDGER_FILE)) return;
      const raw = fs.readFileSync(LIVE_LEDGER_FILE, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<PersistedLiveLedger>;
      if (parsed && typeof parsed === 'object') {
        if (parsed.mainControl && typeof parsed.mainControl === 'object') {
          this.mainControl = this.sanitizeMainControl(parsed.mainControl);
          scoutSignalMonitor.setMainControl(this.mainControl);
        }
        if (parsed.graduatedScouts && typeof parsed.graduatedScouts === 'object') {
          for (const [id, rec] of Object.entries(parsed.graduatedScouts)) {
            if (rec && rec.scoutId) {
              this.graduatedScouts.set(id, rec);
            }
          }
        }
        if (Array.isArray(parsed.slots)) this.slots = parsed.slots;
        if (Array.isArray(parsed.commands)) this.commands = parsed.commands;
        if (Array.isArray(parsed.logs)) this.logs = parsed.logs.slice(0, MAX_LOGS_KEEP);
      }
    } catch (err) {
      console.warn('[ScoutLiveBridge] 读取 scout_live_ledger.json 失败，使用空账本:', err);
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveNow();
    }, 1000);
  }

  public saveNow(): void {
    try {
      const obj: Record<string, GraduatedLiveScoutRecord> = {};
      for (const [id, rec] of this.graduatedScouts.entries()) {
        obj[id] = rec;
      }
      const active = this.slots.filter((s) => s.status === 'ACTIVE' || s.status === 'CLOSING');
      const closed = this.slots
        .filter((s) => s.status !== 'ACTIVE' && s.status !== 'CLOSING')
        .slice(0, MAX_CLOSED_SLOTS_KEEP);
      this.slots = [...active, ...closed];
      this.commands = this.commands.slice(0, MAX_COMMANDS_KEEP);
      this.logs = this.logs.slice(0, MAX_LOGS_KEEP);

      const payload: PersistedLiveLedger = {
        version: 1,
        updatedAt: Date.now(),
        mainControl: this.mainControl,
        graduatedScouts: obj,
        slots: this.slots,
        commands: this.commands,
        logs: this.logs,
      };
      const tmp = `${LIVE_LEDGER_FILE}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf-8');
      fs.renameSync(tmp, LIVE_LEDGER_FILE);
    } catch (err) {
      console.error('[ScoutLiveBridge] 保存实盘桥接账本失败:', err);
    }
  }

  public dispose(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.notifyTimer) {
      clearTimeout(this.notifyTimer);
      this.notifyTimer = null;
    }
    this.saveNow();
  }

  private appendLog(entry: Omit<LiveBridgeAuditLog, 'id' | 'timestamp'>): void {
    this.logs.unshift({
      id: `LBG_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      timestamp: Date.now(),
      ...entry,
    });
    if (this.logs.length > MAX_LOGS_KEEP) {
      this.logs.length = MAX_LOGS_KEEP;
    }
  }

  private countActiveLiveScouts(excludeScoutId?: string): number {
    const excludeParent = excludeScoutId
      ? parseScoutTargetKey(excludeScoutId).parentScoutId || excludeScoutId
      : undefined;
    const activeIds = new Set<string>();
    for (const rec of this.graduatedScouts.values()) {
      const parentId = parseScoutTargetKey(rec.scoutId).parentScoutId || rec.scoutId;
      if (rec.active && parentId !== excludeParent) {
        activeIds.add(parentId);
      }
    }
    const monitorState = scoutSignalMonitor.getMonitorState();
    for (const t of monitorState.tasks) {
      const parentId = t.parentScoutId || parseScoutTargetKey(t.scoutId).parentScoutId || t.scoutId;
      const running = t.status === 'RUNNING' || t.status === 'CONNECTING' || t.status === 'ERROR';
      if (running && t.runMode === 'LIVE' && parentId !== excludeParent) {
        activeIds.add(parentId);
      }
    }
    return activeIds.size;
  }

  /**
   * 一键毕业转实盘接口：
   * 1. 校验当前授权档位是否未过期、是否允许实盘 (maxLiveScouts > 0) 以及剩余实盘槽位数
   * 2. 无缝继承模拟侦察兵的全部风控/定仓/过滤参数并切换至 LIVE 状态
   */
  public graduateScoutToLive(
    config: ScoutMonitorTaskConfig,
    options?: { simNetRoiPct?: number; startMonitorNow?: boolean }
  ): GraduateLiveResult {
    const license = getScoutLicenseStatus();
    const parentScoutId = parseScoutTargetKey(config.scoutId).parentScoutId || config.scoutId;

    if (ENABLE_COMMERCIAL_LIMIT) {
      if (license.isExpired) {
        return {
          success: false,
          error: `当前【${license.tierName}】授权已到期，无法转实盘（存量仓位仍受风控保护），请先续费激活`,
          license,
        };
      }

      if (license.maxLiveScouts <= 0) {
        return {
          success: false,
          error: `当前【${license.tierName}】仅支持模拟沙盒，请升级至普通版(29U)及以上解锁实盘席位`,
          license,
        };
      }

      const usedOthers = this.countActiveLiveScouts(parentScoutId);
      if (usedOthers >= license.maxLiveScouts) {
        return {
          success: false,
          error: `当前【${license.tierName}】实盘槽位已满 (${usedOthers}/${license.maxLiveScouts} 路)，请暂停其他实盘侦察兵或升级档位`,
          license,
        };
      }
    }

    const antiLiqEligible = !ENABLE_COMMERCIAL_LIMIT || Boolean(license.antiLiqIncluded || license.antiLiqAddon);
    const record: GraduatedLiveScoutRecord = {
      scoutId: parentScoutId,
      scoutName: config.scoutName,
      exchange: config.exchange,
      connectionMode: config.connectionMode,
      leadPortfolioId: config.leadPortfolioId,
      boundTraderNickname: config.boundTraderNickname,
      sizingMode: config.sizingMode || 'FIXED_NOTIONAL',
      sizeRatio: Number(config.sizeRatio) || 1,
      notionalUsdt: Number(config.notionalUsdt) || 20,
      maxNotionalUsdt: Number(config.maxNotionalUsdt) || 300,
      maxTotalCapitalUsdt: Number(config.maxTotalCapitalUsdt ?? config.maxNotionalUsdt) || 300,
      leverageMode: config.leverageMode === 'FOLLOW_TRADER' ? 'FOLLOW_TRADER' : 'FIXED',
      leverage: Math.min(125, Math.max(1, Number(config.leverage) || 10)),
      maxSlippagePct: Number(config.maxSlippagePct) || 0.5,
      onlyFirstEntryPerSymbol: config.onlyFirstEntryPerSymbol !== false,
      followOpen: config.followOpen !== false,
      followAdd: Boolean(config.followAdd),
      followClose: config.followClose !== false,
      ignoreHistoricalPositions: config.ignoreHistoricalPositions !== false,
      debounceSeconds: Math.max(0, Number(config.debounceSeconds) || 0),
      directionFilter: config.directionFilter || 'BOTH',
      symbolAllowlist: [...(config.symbolAllowlist || [])],
      symbolBlacklist: [...(config.symbolBlacklist || [])],
      maxConcurrentPositions: Math.max(1, Number(config.maxConcurrentPositions) || 3),
      exitStrategy: config.exitStrategy || 'ASYMMETRIC_RESCUE',
      antiLiqTakeoverEnabled: Boolean(config.antiLiqTakeoverEnabled),
      rescueTriggerLossPct: Math.min(-1, Number(config.rescueTriggerLossPct) || -8),
      disconnectFuseSeconds: Math.max(10, Number(config.disconnectFuseSeconds) || 30),
      abnormalDrawdownFusePct: Math.max(3, Number(config.abnormalDrawdownFusePct) || 15),
      graduatedAt: Date.now(),
      graduatedFromSimRoiPct: options?.simNetRoiPct,
      active: true,
    };

    this.graduatedScouts.set(parentScoutId, record);

    const modeDesc = antiLiqEligible && record.antiLiqTakeoverEnabled
      ? '已开通防爆仓联动保护'
      : '未含防爆仓权限，将仅按基础独立止盈止损执行';

    this.appendLog({
      scoutId: parentScoutId,
      parentScoutId,
      scoutName: config.scoutName,
      symbol: 'GRADUATE',
      action: '一键毕业转实盘',
      level: 'SUCCESS',
      detail: `已无缝继承全部模拟参数切换为实盘 (${modeDesc})`,
    });

    if (options?.startMonitorNow) {
      scoutSignalMonitor.startScoutTask({
        ...config,
        runMode: 'LIVE',
        enabled: true,
      });
    }

    this.saveNow();

    const usedNow = this.countActiveLiveScouts();
    return {
      success: true,
      record,
      antiLiqEligible,
      remainingLiveSlots: Math.max(0, license.maxLiveScouts - usedNow),
      license,
    };
  }

  public demoteLiveScout(scoutId: string): void {
    const existing = this.graduatedScouts.get(scoutId);
    if (existing) {
      existing.active = false;
      this.appendLog({
        scoutId,
        scoutName: existing.scoutName,
        symbol: 'SYSTEM',
        action: '切回模拟模式',
        level: 'INFO',
        detail: '已将该侦察兵停用实盘并切回模拟沙盒（存量实盘仓位仍保留独立风控）',
      });
      this.scheduleSave();
    }
  }

  private computeLiveOrderNotional(signal: ScoutFilteredSignal, cfg: ScoutMonitorTaskConfig): number {
    if (cfg.sizingMode === 'MIRROR_1_TO_1') {
      return Math.min(cfg.maxNotionalUsdt || 500, Math.max(10, signal.notionalChangeUsdt || cfg.notionalUsdt));
    }
    if (cfg.sizingMode === 'PROPORTIONAL') {
      const scaled = (signal.notionalChangeUsdt || cfg.notionalUsdt) * (cfg.sizeRatio || 1);
      return Math.min(cfg.maxNotionalUsdt || 500, Math.max(10, scaled));
    }
    return Math.max(10, cfg.notionalUsdt || 100);
  }

  private enqueueCommand(cmd: Omit<LiveDispatchCommand, 'commandId' | 'createdAt' | 'status'>): LiveDispatchCommand {
    const fullCmd: LiveDispatchCommand = {
      ...cmd,
      commandId: `LCMD_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      createdAt: Date.now(),
      status: 'PENDING',
    };
    this.commands.unshift(fullCmd);
    if (this.commands.length > MAX_COMMANDS_KEEP) {
      this.commands.length = MAX_COMMANDS_KEEP;
    }
    this.scheduleSave();
    this.notifyChange(true);
    return fullCmd;
  }

  /**
   * 实盘信号安全接收器：
   * - 校验授权到期状态（到期严禁新开/加仓，放行已有存量实盘仓位的平仓信号）
   * - 校验防爆仓门控 (antiLiqIncluded || antiLiqAddon)
   * - 将合规信号打包为安全指令投递给前端 MainAccountBridgeAdapter 执行
   */
  public handleLiveSignal(signal: ScoutFilteredSignal, config: ScoutMonitorTaskConfig): void {
    if (signal.runMode !== 'LIVE' || config.runMode !== 'LIVE') {
      return;
    }
    if (String(signal.symbol || '').startsWith('PRIVACY_')) {
      return;
    }

    const license = getScoutLicenseStatus();
    const isOpenOrAdd = signal.action === 'OPEN' || signal.action === 'ADD';

    if (ENABLE_COMMERCIAL_LIMIT) {
      // 1. 到期兜底门禁：一旦过期，绝对禁止任何新开仓或加仓信号！
      if (license.isExpired && isOpenOrAdd) {
        this.expiryGuardActive = true;
        this.appendLog({
          scoutId: signal.scoutId,
          scoutName: signal.scoutName,
          symbol: signal.symbol,
          action: `拦截${signal.action}`,
          level: 'WARN',
          detail: '授权已过期，已禁止新开仓/加仓投递（已有实盘仓位仍保留平仓、止盈止损与防爆仓保护）',
        });
        this.scheduleSave();
        return;
      }

      // 未过期但档位不含实盘权限时，禁止新开仓
      if (!license.isExpired && license.maxLiveScouts <= 0 && isOpenOrAdd) {
        this.appendLog({
          scoutId: signal.scoutId,
          scoutName: signal.scoutName,
          symbol: signal.symbol,
          action: `拦截${signal.action}`,
          level: 'WARN',
          detail: `当前【${license.tierName}】无实盘席位，已拦截实盘开仓投递`,
        });
        this.scheduleSave();
        return;
      }
    }

    // 2. 防爆仓权限门控：严格读取 antiLiqIncluded || antiLiqAddon（开关关闭时全放行）
    const antiLiqAllowed = !ENABLE_COMMERCIAL_LIMIT || Boolean(license.antiLiqIncluded || license.antiLiqAddon);
    const slotAntiLiqProtected = antiLiqAllowed && Boolean(config.antiLiqTakeoverEnabled);
    const ctrl = this.mainControl;

    if (isOpenOrAdd && signal.timestamp > 0) {
      const delayMs = Date.now() - signal.timestamp;
      if (delayMs > ctrl.signalTimeoutSeconds * 1000) {
        this.appendLog({
          scoutId: signal.scoutId,
          scoutName: signal.scoutName,
          symbol: signal.symbol,
          action: '信号超时熔断',
          level: 'WARN',
          detail: `信号到达延迟 ${(delayMs / 1000).toFixed(1)}s > 上限 ${ctrl.signalTimeoutSeconds}s，放弃本次${signal.action}`,
        });
        this.scheduleSave();
        return;
      }
    }

    const parentScoutId =
      signal.parentScoutId || parseScoutTargetKey(signal.scoutId).parentScoutId || signal.scoutId;
    const traderId =
      signal.traderId ||
      parseScoutTargetKey(signal.scoutId).targetTraderId ||
      config.leadPortfolioId ||
      'DEFAULT';
    const traderNickname =
      signal.traderNickname ||
      config.boundTraderNickname ||
      this.mainControl.scoutTargetMetaMap?.[signal.scoutId]?.traderNickname ||
      traderId;
    const isolationKey =
      signal.isolationKey ||
      buildScoutSymbolIsolationKey(parentScoutId, signal.exchange, traderId, signal.symbol);
    const sameSymbolMode = getEffectiveSameSymbolMode(
      this.mainControl.scoutSameSymbolModes?.[parentScoutId]
    );

    // 2w. 主账号多侦察兵协同模式门禁：MULTI_TRADER_SINGLE_SCOUT 仅允许默认锁定的首个多带单侦察兵新开/加仓（存量平减仓正常放行）
    if (
      isOpenOrAdd &&
      getEffectiveScoutCooperationMode(ctrl.scoutCooperationMode) === 'MULTI_TRADER_SINGLE_SCOUT'
    ) {
      const lockedMultiScoutId = ctrl.lockedMultiScoutId ?? null;
      if (!lockedMultiScoutId) {
        this.appendLog({
          scoutId: parentScoutId,
          parentScoutId,
          scoutName: signal.scoutName,
          traderId,
          traderNickname,
          isolationKey,
          symbol: signal.symbol,
          action: '多带单单兵协同拦截',
          level: 'WARN',
          detail:
            '当前已选【多带单侦察兵（主账号仅跟单个）】，但暂无挂载 2 位及以上带单员的侦察兵，已拦截主账号新开仓',
        });
        this.scheduleSave();
        return;
      }
      if (parentScoutId !== lockedMultiScoutId) {
        const lockedLabel = ctrl.lockedMultiScoutLabel || lockedMultiScoutId;
        this.appendLog({
          scoutId: parentScoutId,
          parentScoutId,
          scoutName: signal.scoutName,
          traderId,
          traderNickname,
          isolationKey,
          symbol: signal.symbol,
          action: '多带单单兵协同拦截',
          level: 'WARN',
          detail: `主账号已默认锁定首个多带单侦察兵「${lockedLabel}」，已拦截「${signal.scoutName}」的${signal.action}信号，防止多侦察兵叠加同币重开`,
        });
        this.scheduleSave();
        return;
      }
    }

    const sameScoutSymbolActiveSlots = this.slots.filter(
      (s) =>
        (s.parentScoutId || parseScoutTargetKey(s.scoutId).parentScoutId || s.scoutId) === parentScoutId &&
        s.symbol === signal.symbol &&
        s.positionSide === signal.positionSide &&
        s.status === 'ACTIVE'
    );
    const existingActiveSlot = sameScoutSymbolActiveSlots.find((s) =>
      s.traderId
        ? s.traderId === traderId ||
          (s.traderId === 'DEFAULT' && sameScoutSymbolActiveSlots.length === 1)
        : traderId === 'DEFAULT' || sameScoutSymbolActiveSlots.length === 1
    );

    // 2x. 侦察兵内部同币种多带单员模式门禁：FIRST_ONLY 时，首位带单员平仓前忽略其他带单员开/加/减/平信号
    const liveSlots = this.slots.filter((s) => s.status === 'ACTIVE' || s.status === 'CLOSING');
    const sameScoutOtherTraderSlot = liveSlots.find(
      (s) =>
        (s.parentScoutId || parseScoutTargetKey(s.scoutId).parentScoutId || s.scoutId) === parentScoutId &&
        s.symbol === signal.symbol &&
        (s.traderId || 'DEFAULT') !== traderId
    );
    if (sameSymbolMode === 'FIRST_ONLY' && sameScoutOtherTraderSlot) {
      this.appendLog({
        scoutId: parentScoutId,
        parentScoutId,
        scoutName: signal.scoutName,
        traderId,
        traderNickname,
        isolationKey,
        symbol: signal.symbol,
        action: '同币仅开首位拦截',
        level: isOpenOrAdd ? 'WARN' : 'INFO',
        detail: `${signal.symbol} 当前已由首位带单员「${
          sameScoutOtherTraderSlot.traderNickname || sameScoutOtherTraderSlot.traderId || '首位'
        }」持有，已忽略「${traderNickname}」的${signal.action}信号`,
      });
      this.scheduleSave();
      return;
    }

    if (signal.action === 'OPEN') {
      // 2a. 主账号总同时持仓币种总数总闸
      const distinctActiveSymbols = new Set(liveSlots.map((s) => s.symbol));
      if (!distinctActiveSymbols.has(signal.symbol) && distinctActiveSymbols.size >= ctrl.maxTotalSymbols) {
        this.appendLog({
          scoutId: parentScoutId,
          parentScoutId,
          scoutName: signal.scoutName,
          traderId,
          traderNickname,
          isolationKey,
          symbol: signal.symbol,
          action: '总币种上限拦截',
          level: 'WARN',
          detail: `主账号已持仓 ${distinctActiveSymbols.size}/${ctrl.maxTotalSymbols} 个币种，跳过本次新开仓`,
        });
        this.scheduleSave();
        return;
      }

      // 2b. 跨侦察兵同币种信号冲突处理（首单独占 vs 独立分账；同一侦察兵内由 sameSymbolMode 控制）
      const otherScoutSameSymbol = liveSlots.find(
        (s) =>
          s.symbol === signal.symbol &&
          (s.parentScoutId || parseScoutTargetKey(s.scoutId).parentScoutId || s.scoutId) !== parentScoutId
      );
      if (ctrl.conflictMode === 'FIRST_EXCLUSIVE' && otherScoutSameSymbol) {
        this.appendLog({
          scoutId: parentScoutId,
          parentScoutId,
          scoutName: signal.scoutName,
          traderId,
          traderNickname,
          isolationKey,
          symbol: signal.symbol,
          action: '首单独占冲突拦截',
          level: 'WARN',
          detail: `币种 ${signal.symbol} 已被「${otherScoutSameSymbol.scoutName}」首单独占（平仓前忽略其他侦察兵开仓信号）`,
        });
        this.scheduleSave();
        return;
      }

      // 2c. 反向信号冲突策略
      if (ctrl.reverseSignalPolicy === 'REJECT_OPPOSITE') {
        const oppositeSide = signal.positionSide === 'LONG' ? 'SHORT' : 'LONG';
        const oppositeActive = liveSlots.find(
          (s) => s.symbol === signal.symbol && s.positionSide === oppositeSide
        );
        if (oppositeActive) {
          this.appendLog({
            scoutId: parentScoutId,
            parentScoutId,
            scoutName: signal.scoutName,
            traderId,
            traderNickname,
            isolationKey,
            symbol: signal.symbol,
            action: '反向信号拦截',
            level: 'WARN',
            detail: `${signal.symbol} 当前存在 ${oppositeSide} 持仓（${oppositeActive.scoutName}），已按总控规则拒绝反向 ${signal.positionSide} 开仓`,
          });
          this.scheduleSave();
          return;
        }
      }

      // 2d. 单人最大同时持仓子仓位数校验
      const scoutActiveCount = this.slots.filter(
        (s) =>
          (s.parentScoutId || parseScoutTargetKey(s.scoutId).parentScoutId || s.scoutId) === parentScoutId &&
          s.status === 'ACTIVE'
      ).length;
      if (!existingActiveSlot && scoutActiveCount >= (config.maxConcurrentPositions || 3)) {
        this.appendLog({
          scoutId: parentScoutId,
          parentScoutId,
          scoutName: signal.scoutName,
          traderId,
          traderNickname,
          isolationKey,
          symbol: signal.symbol,
          action: '并发上限拦截',
          level: 'WARN',
          detail: `当前侦察兵已达并发上限 ${scoutActiveCount}/${config.maxConcurrentPositions}，跳过本次开仓`,
        });
        this.scheduleSave();
        return;
      }

      const refPrice = signal.currentMarketPrice || signal.signalPrice;
      if (!Number.isFinite(refPrice) || refPrice <= 0) return;

      const notionalUsdt = this.computeLiveOrderNotional(signal, config);

      // 2e. 全局安全缓冲金拦截
      const bufCheck = this.checkMainBufferAllowsOrder(notionalUsdt, Number(config.leverage) || 10);
      if (!bufCheck.allowed) {
        this.appendLog({
          scoutId: parentScoutId,
          parentScoutId,
          scoutName: signal.scoutName,
          traderId,
          traderNickname,
          isolationKey,
          symbol: signal.symbol,
          action: '安全缓冲金拦截',
          level: 'WARN',
          detail: bufCheck.reason || '主账号安全缓冲金不足',
        });
        this.scheduleSave();
        return;
      }

      // 2f. 单币种最大总仓位上限 (USDT) 校验
      const symbolTotalExposure = liveSlots
        .filter((s) => s.symbol === signal.symbol)
        .reduce((sum, s) => sum + (Number(s.notionalUsdt) || 0), 0);
      if (
        ctrl.maxSingleSymbolCapitalUsdt > 0 &&
        symbolTotalExposure + notionalUsdt > ctrl.maxSingleSymbolCapitalUsdt
      ) {
        this.appendLog({
          scoutId: parentScoutId,
          parentScoutId,
          scoutName: signal.scoutName,
          traderId,
          traderNickname,
          isolationKey,
          symbol: signal.symbol,
          action: '单币总仓位拦截',
          level: 'WARN',
          detail: `${signal.symbol} 已有仓位 ${round2(symbolTotalExposure)}U + 本次 ${round2(
            notionalUsdt
          )}U 超过单币种总上限 ${ctrl.maxSingleSymbolCapitalUsdt}U`,
        });
        this.scheduleSave();
        return;
      }

      // 2g. 单人预算上限 (USDT) 校验
      const maxTotalCapitalUsdt = Number(config.maxTotalCapitalUsdt ?? config.maxNotionalUsdt ?? 0);
      const currentExposureUsdt = this.slots
        .filter(
          (s) =>
            (s.parentScoutId || parseScoutTargetKey(s.scoutId).parentScoutId || s.scoutId) === parentScoutId &&
            (s.status === 'ACTIVE' || s.status === 'CLOSING')
        )
        .reduce((sum, s) => sum + (Number(s.notionalUsdt) || 0), 0);
      if (maxTotalCapitalUsdt > 0 && currentExposureUsdt + notionalUsdt > maxTotalCapitalUsdt) {
        this.appendLog({
          scoutId: parentScoutId,
          parentScoutId,
          scoutName: signal.scoutName,
          traderId,
          traderNickname,
          isolationKey,
          symbol: signal.symbol,
          action: '资金上限拦截',
          level: 'WARN',
          detail: `当前已用资金 ${round2(currentExposureUsdt)}U + 本次 ${round2(notionalUsdt)}U 超过单人资金上限 ${maxTotalCapitalUsdt}U，跳过本次开仓`,
        });
        this.scheduleSave();
        return;
      }

      const rawQty = notionalUsdt / refPrice;
      const roundedQty = round4(rawQty);
      const lotId = generateCopyLotId('LIVELOT');
      const cleanTraderPart =
        String(traderId || 'TRADER')
          .replace(/[^A-Za-z0-9_-]/g, '')
          .slice(0, 12) || 'TRADER';
      const tagId = `${parentScoutId}_${cleanTraderPart}_${lotId.slice(-5)}_${roundedQty}`;

      // 门控决定控制归属：已开通防爆仓且选 RESCUE_ONLY 时直接归属防爆仓接管，否则未开通则按基础独立止盈止损执行
      const initialControlOwner: LivePositionSlot['controlOwner'] =
        slotAntiLiqProtected && config.exitStrategy === 'RESCUE_ONLY'
          ? 'RESCUE_TAKEOVER'
          : slotAntiLiqProtected
            ? 'SCOUT_CONTROL'
            : 'INDEPENDENT_TP_SL';

      const slot: LivePositionSlot = {
        slotId: `LSLOT_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        scoutId: parentScoutId,
        parentScoutId,
        scoutName: signal.scoutName,
        traderId,
        traderNickname,
        lotId,
        isolationKey,
        tagId,
        marginMode: ctrl.marginMode,
        exchange: signal.exchange,
        symbol: signal.symbol,
        positionSide: signal.positionSide,
        entryPrice: refPrice,
        qty: roundedQty,
        notionalUsdt: round2(notionalUsdt),
        currentMarkPrice: refPrice,
        unrealizedPnlPct: 0,
        peakPnlPct: 0,
        exitStrategy: config.exitStrategy || 'ASYMMETRIC_RESCUE',
        rescueTriggerLossPct: Math.min(-1, Number(config.rescueTriggerLossPct) || -8),
        antiLiqProtected: slotAntiLiqProtected,
        controlOwner: initialControlOwner,
        status: 'ACTIVE',
        openedAt: Date.now(),
      };

      this.slots.unshift(slot);
      this.enqueueCommand({
        slotId: slot.slotId,
        scoutId: slot.scoutId,
        parentScoutId,
        scoutName: slot.scoutName,
        traderId,
        traderNickname,
        lotId,
        isolationKey,
        action: 'OPEN',
        symbol: slot.symbol,
        positionSide: slot.positionSide,
        targetExchange: signal.exchange,
        notionalUsdt: slot.notionalUsdt,
        qty: slot.qty,
        refPrice,
        antiLiqProtected: slotAntiLiqProtected,
        exitStrategy: slot.exitStrategy,
        rescueTriggerLossPct: slot.rescueTriggerLossPct,
        tagId,
        orderType: ctrl.orderType,
        marginMode: ctrl.marginMode,
        positionMode: 'HEDGE',
        signalTimeoutSeconds: ctrl.signalTimeoutSeconds,
        maxSlippagePct: ctrl.maxSlippagePct,
        reason: slotAntiLiqProtected
          ? `实盘独立子仓位投递 [${traderNickname} · ${lotId}]（已打标防爆仓）`
          : `实盘独立子仓位投递 [${traderNickname} · ${lotId}]（独立止盈止损）`,
      });

      if (initialControlOwner === 'RESCUE_TAKEOVER') {
        this.enqueueCommand({
          slotId: slot.slotId,
          scoutId: slot.scoutId,
          parentScoutId,
          scoutName: slot.scoutName,
          traderId,
          traderNickname,
          lotId,
          isolationKey,
          action: 'HANDOFF_ANTI_LIQ',
          symbol: slot.symbol,
          positionSide: slot.positionSide,
          targetExchange: signal.exchange,
          notionalUsdt: slot.notionalUsdt,
          qty: slot.qty,
          refPrice,
          antiLiqProtected: true,
          exitStrategy: slot.exitStrategy,
          rescueTriggerLossPct: slot.rescueTriggerLossPct,
          tagId,
          reason: `RESCUE_ONLY 策略开仓即按独立子仓位 (${lotId} · ${traderNickname}) 移交全局防爆仓保护`,
        });
      }

      this.appendLog({
        scoutId: slot.scoutId,
        parentScoutId,
        scoutName: slot.scoutName,
        traderId,
        traderNickname,
        lotId,
        isolationKey,
        symbol: slot.symbol,
        action: '实盘开仓投递',
        level: 'SUCCESS',
        detail: `[${traderNickname}] ${slot.positionSide} 约 ${slot.notionalUsdt}U (${ctrl.orderType}/${ctrl.marginMode}/双向) | 批次 ${lotId} | ${
          slotAntiLiqProtected
            ? '🛡️ 已打标接入防爆仓保护'
            : '🎯 按基础独立止盈止损执行（未含防爆仓）'
        }`,
      });
      this.scheduleSave();
      return;
    }

    if (signal.action === 'ADD') {
      if (ctrl.addPositionPolicy === 'FIRST_ENTRY_ONLY' || config.onlyFirstEntryPerSymbol || !existingActiveSlot) {
        return;
      }
      const refPrice = signal.currentMarketPrice || signal.signalPrice;
      if (!Number.isFinite(refPrice) || refPrice <= 0) return;

      const addNotional = this.computeLiveOrderNotional(signal, config);

      const bufCheck = this.checkMainBufferAllowsOrder(addNotional, Number(config.leverage) || 10);
      if (!bufCheck.allowed) {
        this.appendLog({
          scoutId: existingActiveSlot.scoutId,
          parentScoutId: existingActiveSlot.parentScoutId || parentScoutId,
          scoutName: existingActiveSlot.scoutName,
          traderId: existingActiveSlot.traderId,
          traderNickname: existingActiveSlot.traderNickname,
          lotId: existingActiveSlot.lotId,
          isolationKey: existingActiveSlot.isolationKey,
          symbol: existingActiveSlot.symbol,
          action: '安全缓冲金拦截',
          level: 'WARN',
          detail: bufCheck.reason || '主账号安全缓冲金不足，跳过加仓',
        });
        this.scheduleSave();
        return;
      }

      const symbolTotalExposure = this.slots
        .filter((s) => (s.status === 'ACTIVE' || s.status === 'CLOSING') && s.symbol === signal.symbol)
        .reduce((sum, s) => sum + (Number(s.notionalUsdt) || 0), 0);
      if (
        ctrl.maxSingleSymbolCapitalUsdt > 0 &&
        symbolTotalExposure + addNotional > ctrl.maxSingleSymbolCapitalUsdt
      ) {
        this.appendLog({
          scoutId: existingActiveSlot.scoutId,
          parentScoutId: existingActiveSlot.parentScoutId || parentScoutId,
          scoutName: existingActiveSlot.scoutName,
          traderId: existingActiveSlot.traderId,
          traderNickname: existingActiveSlot.traderNickname,
          lotId: existingActiveSlot.lotId,
          isolationKey: existingActiveSlot.isolationKey,
          symbol: existingActiveSlot.symbol,
          action: '单币总仓位拦截',
          level: 'WARN',
          detail: `${existingActiveSlot.symbol} 加仓将超出单币总上限 ${ctrl.maxSingleSymbolCapitalUsdt}U，已跳过`,
        });
        this.scheduleSave();
        return;
      }

      const maxTotalCapitalUsdt = Number(config.maxTotalCapitalUsdt ?? config.maxNotionalUsdt ?? 0);
      const currentExposureUsdt = this.slots
        .filter(
          (s) =>
            (s.parentScoutId || parseScoutTargetKey(s.scoutId).parentScoutId || s.scoutId) === parentScoutId &&
            (s.status === 'ACTIVE' || s.status === 'CLOSING')
        )
        .reduce((sum, s) => sum + (Number(s.notionalUsdt) || 0), 0);
      if (maxTotalCapitalUsdt > 0 && currentExposureUsdt + addNotional > maxTotalCapitalUsdt) {
        this.appendLog({
          scoutId: existingActiveSlot.scoutId,
          parentScoutId: existingActiveSlot.parentScoutId || parentScoutId,
          scoutName: existingActiveSlot.scoutName,
          traderId: existingActiveSlot.traderId,
          traderNickname: existingActiveSlot.traderNickname,
          lotId: existingActiveSlot.lotId,
          isolationKey: existingActiveSlot.isolationKey,
          symbol: existingActiveSlot.symbol,
          action: '资金上限拦截',
          level: 'WARN',
          detail: `当前已用资金 ${round2(currentExposureUsdt)}U + 加仓 ${round2(addNotional)}U 超过单人资金上限 ${maxTotalCapitalUsdt}U，跳过本次加仓`,
        });
        this.scheduleSave();
        return;
      }

      const addQty = addNotional / refPrice;
      existingActiveSlot.qty = round4(existingActiveSlot.qty + addQty);
      existingActiveSlot.notionalUsdt = round2(existingActiveSlot.notionalUsdt + addNotional);

      this.enqueueCommand({
        slotId: existingActiveSlot.slotId,
        scoutId: existingActiveSlot.scoutId,
        parentScoutId: existingActiveSlot.parentScoutId || parentScoutId,
        scoutName: existingActiveSlot.scoutName,
        traderId: existingActiveSlot.traderId,
        traderNickname: existingActiveSlot.traderNickname,
        lotId: existingActiveSlot.lotId,
        isolationKey: existingActiveSlot.isolationKey,
        action: 'ADD',
        symbol: existingActiveSlot.symbol,
        positionSide: existingActiveSlot.positionSide,
        targetExchange: existingActiveSlot.exchange,
        notionalUsdt: round2(addNotional),
        qty: round4(addQty),
        refPrice,
        antiLiqProtected: existingActiveSlot.antiLiqProtected,
        exitStrategy: existingActiveSlot.exitStrategy,
        rescueTriggerLossPct: existingActiveSlot.rescueTriggerLossPct,
        tagId: existingActiveSlot.tagId,
        orderType: ctrl.orderType,
        marginMode: ctrl.marginMode,
        positionMode: 'HEDGE',
        signalTimeoutSeconds: ctrl.signalTimeoutSeconds,
        maxSlippagePct: ctrl.maxSlippagePct,
        reason: `实盘信号加仓投递 [${existingActiveSlot.traderNickname || traderNickname}] (${existingActiveSlot.lotId || existingActiveSlot.tagId || existingActiveSlot.slotId})`,
      });
      this.appendLog({
        scoutId: existingActiveSlot.scoutId,
        parentScoutId: existingActiveSlot.parentScoutId || parentScoutId,
        scoutName: existingActiveSlot.scoutName,
        traderId: existingActiveSlot.traderId,
        traderNickname: existingActiveSlot.traderNickname,
        lotId: existingActiveSlot.lotId,
        isolationKey: existingActiveSlot.isolationKey,
        symbol: existingActiveSlot.symbol,
        action: '实盘加仓投递',
        level: 'INFO',
        detail: `[${existingActiveSlot.traderNickname || traderNickname}] 加仓约 ${round2(addNotional)}U | 批次 ${existingActiveSlot.lotId || existingActiveSlot.tagId || existingActiveSlot.slotId}`,
      });
      this.scheduleSave();
      return;
    }

    // 3. CLOSE / REDUCE：严格仅平对应 traderId + lotId + parentScoutId 子仓位，绝不误平同币种其他带单员仓位！
    if (signal.action === 'CLOSE' || signal.action === 'REDUCE') {
      if (!existingActiveSlot) return;

      if (
        existingActiveSlot.controlOwner === 'RESCUE_TAKEOVER' &&
        existingActiveSlot.unrealizedPnlPct < 0.5
      ) {
        this.appendLog({
          scoutId: existingActiveSlot.scoutId,
          parentScoutId: existingActiveSlot.parentScoutId || parentScoutId,
          scoutName: existingActiveSlot.scoutName,
          traderId: existingActiveSlot.traderId,
          traderNickname: existingActiveSlot.traderNickname,
          lotId: existingActiveSlot.lotId,
          isolationKey: existingActiveSlot.isolationKey,
          symbol: existingActiveSlot.symbol,
          action: '屏蔽割肉平仓',
          level: 'WARN',
          detail: `独立子仓位 ${existingActiveSlot.lotId || existingActiveSlot.tagId || existingActiveSlot.slotId} 已由防爆仓接管，已拦截带单员浮亏平仓信号`,
        });
        this.scheduleSave();
        return;
      }

      if (existingActiveSlot.exitStrategy === 'RESCUE_ONLY') {
        return; // 由独立止盈止损/防爆仓接管出场
      }

      const ratio =
        signal.action === 'CLOSE'
          ? 1
          : signal.prevQty > 0
            ? Math.min(0.95, Math.max(0.05, signal.deltaQty / signal.prevQty))
            : 0.5;
      const closeQty = round4(existingActiveSlot.qty * ratio);
      const refPrice = signal.currentMarketPrice || existingActiveSlot.currentMarkPrice || existingActiveSlot.entryPrice;

      // 若开仓指令尚在队列中未发出而带单员已平仓，直接取消待执行开仓并瞬时核销该槽位
      if (signal.action === 'CLOSE') {
        const pendingOpenCmds = this.commands.filter(
          (c) =>
            c.slotId === existingActiveSlot.slotId &&
            c.action === 'OPEN' &&
            c.status === 'PENDING'
        );
        if (pendingOpenCmds.length > 0) {
          for (const pc of pendingOpenCmds) {
            pc.status = 'FAILED';
            pc.errorMsg = '开仓指令未执行前带单员已平仓，自动撤单';
          }
          existingActiveSlot.status = 'CLOSED_BY_SCOUT';
          existingActiveSlot.closedAt = Date.now();
          existingActiveSlot.closeReason = '带单员在开仓投递前已平仓，已取消挂单并即时核销';
          this.appendLog({
            scoutId: existingActiveSlot.scoutId,
            parentScoutId: existingActiveSlot.parentScoutId || parentScoutId,
            scoutName: existingActiveSlot.scoutName,
            traderId: existingActiveSlot.traderId,
            traderNickname: existingActiveSlot.traderNickname,
            lotId: existingActiveSlot.lotId,
            isolationKey: existingActiveSlot.isolationKey,
            symbol: existingActiveSlot.symbol,
            action: '取消未发开仓并核销',
            level: 'INFO',
            detail: `带单员已平仓，已取消队列中尚未执行的开仓单并瞬时清理子仓位`,
          });
          this.scheduleSave();
          this.notifyChange(true);
          return;
        }
      }

      if (ratio >= 0.999) {
        existingActiveSlot.status = 'CLOSING';
        existingActiveSlot.closingRequestedAt = Date.now();
        existingActiveSlot.retainedAfterExpiry = license.isExpired;
      }

      this.enqueueCommand({
        slotId: existingActiveSlot.slotId,
        scoutId: existingActiveSlot.scoutId,
        parentScoutId: existingActiveSlot.parentScoutId || parentScoutId,
        scoutName: existingActiveSlot.scoutName,
        traderId: existingActiveSlot.traderId,
        traderNickname: existingActiveSlot.traderNickname,
        lotId: existingActiveSlot.lotId,
        isolationKey: existingActiveSlot.isolationKey,
        action: signal.action,
        symbol: existingActiveSlot.symbol,
        positionSide: existingActiveSlot.positionSide,
        targetExchange: existingActiveSlot.exchange,
        notionalUsdt: round2(closeQty * refPrice),
        qty: closeQty,
        refPrice,
        antiLiqProtected: existingActiveSlot.antiLiqProtected,
        exitStrategy: existingActiveSlot.exitStrategy,
        rescueTriggerLossPct: existingActiveSlot.rescueTriggerLossPct,
        tagId: existingActiveSlot.tagId,
        reduceOnly: true,
        reason: license.isExpired
          ? `授权已到期安全兜底：放行子仓位 (${existingActiveSlot.lotId || existingActiveSlot.slotId}) 只减仓平仓`
          : `跟随带单员「${existingActiveSlot.traderNickname || traderNickname}」独立平仓 (${existingActiveSlot.lotId || existingActiveSlot.slotId} · reduceOnly)`,
      });

      this.appendLog({
        scoutId: existingActiveSlot.scoutId,
        parentScoutId: existingActiveSlot.parentScoutId || parentScoutId,
        scoutName: existingActiveSlot.scoutName,
        traderId: existingActiveSlot.traderId,
        traderNickname: existingActiveSlot.traderNickname,
        lotId: existingActiveSlot.lotId,
        isolationKey: existingActiveSlot.isolationKey,
        symbol: existingActiveSlot.symbol,
        action: license.isExpired ? '到期放行平仓' : '实盘独立平仓投递',
        level: 'INFO',
        detail: `[${existingActiveSlot.traderNickname || traderNickname}] ${
          license.isExpired ? '【到期兜底放行】' : ''
        }只减仓平仓 ${existingActiveSlot.positionSide} 数量 ${closeQty} (批次 ${
          existingActiveSlot.lotId || existingActiveSlot.tagId || existingActiveSlot.slotId
        })`,
      });
      this.scheduleSave();
      this.notifyChange(true);
    }
  }

  /**
   * 定时检查授权有效期 + 存量实盘仓位自主止盈止损与防爆仓保护循环：
   * 严禁因授权到期撤掉已有持仓的风控！
   */
  public runExpiryAndRiskTick(priceLookup: (symbol: string) => number | undefined): void {
    const license = getScoutLicenseStatus();
    const activeSlots = this.slots.filter((s) => s.status === 'ACTIVE');
    const scoutsWithActiveSlots = new Set<string>();
    for (const s of activeSlots) {
      if (s.scoutId) scoutsWithActiveSlots.add(s.scoutId);
      if (s.parentScoutId) scoutsWithActiveSlots.add(s.parentScoutId);
    }

    // 1. 到期安全兜底策略同步至信号采集器
    if (ENABLE_COMMERCIAL_LIMIT && license.isExpired) {
      if (!this.expiryGuardActive) {
        this.expiryGuardActive = true;
        this.appendLog({
          scoutId: 'SYSTEM',
          scoutName: '到期安全兜底引擎',
          symbol: 'LICENSE',
          action: '授权到期触发兜底',
          level: 'WARN',
          detail:
            activeSlots.length > 0
              ? `授权已过期：已停止新信号抓取与新开仓；保留 ${activeSlots.length} 个存量实盘仓位的平仓、独立止盈止损及防爆仓保护直至归零`
              : '授权已过期：已停止全部侦察兵新信号抓取与新开仓',
        });
        this.scheduleSave();
      }
      scoutSignalMonitor.enforceExpiryPolicy(true, scoutsWithActiveSlots);
    } else {
      if (this.expiryGuardActive) {
        this.expiryGuardActive = false;
        scoutSignalMonitor.enforceExpiryPolicy(false, new Set());
      }
    }

    if (activeSlots.length === 0) return;

    // 2. 存量实盘仓位实时风控巡检（不论是否过期，已有仓位始终保留完整风控）
    let changed = false;
    for (const slot of activeSlots) {
      if (license.isExpired && !slot.retainedAfterExpiry) {
        slot.retainedAfterExpiry = true;
        changed = true;
      }

      const px = priceLookup(slot.symbol);
      const markPrice = px && px > 0 ? px : slot.currentMarkPrice;
      if (!markPrice || markPrice <= 0 || slot.entryPrice <= 0) continue;

      slot.currentMarkPrice = markPrice;
      const rawPct =
        slot.positionSide === 'LONG'
          ? ((markPrice - slot.entryPrice) / slot.entryPrice) * 100
          : ((slot.entryPrice - markPrice) / slot.entryPrice) * 100;
      slot.unrealizedPnlPct = round4(rawPct);
      if (slot.unrealizedPnlPct > slot.peakPnlPct) {
        slot.peakPnlPct = slot.unrealizedPnlPct;
      }

      // A. 已开通防爆仓权限的存量仓位：触发红线时单向移交主系统全局防爆仓保护（到期后依然保留！）
      if (
        slot.antiLiqProtected &&
        slot.controlOwner === 'SCOUT_CONTROL' &&
        slot.exitStrategy === 'ASYMMETRIC_RESCUE' &&
        slot.unrealizedPnlPct <= slot.rescueTriggerLossPct
      ) {
        slot.controlOwner = 'RESCUE_TAKEOVER';
        this.enqueueCommand({
          slotId: slot.slotId,
          scoutId: slot.scoutId,
          scoutName: slot.scoutName,
          action: 'HANDOFF_ANTI_LIQ',
          symbol: slot.symbol,
          positionSide: slot.positionSide,
          targetExchange: slot.exchange,
          notionalUsdt: slot.notionalUsdt,
          qty: slot.qty,
          refPrice: markPrice,
          antiLiqProtected: true,
          exitStrategy: slot.exitStrategy,
          rescueTriggerLossPct: slot.rescueTriggerLossPct,
          tagId: slot.tagId,
          reason: license.isExpired
            ? `到期安全兜底：子仓位 (${slot.tagId || slot.slotId}) 浮亏 ${slot.unrealizedPnlPct.toFixed(2)}% 保留防爆仓接管保护`
            : `子仓位 (${slot.tagId || slot.slotId}) 浮亏 ${slot.unrealizedPnlPct.toFixed(2)}% 触发 ${slot.rescueTriggerLossPct}% 红线，单向移交防爆仓保护`,
        });
        this.appendLog({
          scoutId: slot.scoutId,
          scoutName: slot.scoutName,
          symbol: slot.symbol,
          action: '防爆仓保护接管',
          level: 'WARN',
          detail: `存量实盘 ${slot.positionSide} 浮亏 ${slot.unrealizedPnlPct.toFixed(2)}%，${
            license.isExpired ? '授权过期仍保留保护并' : ''
          }移交主系统防爆仓引擎接管（仅接管本子仓位 ${slot.qty}，不干扰同币种其他侦察兵）`,
        });
        changed = true;
        continue;
      }

      // B. 自主移动止盈（独立风控，授权过期同样放行保护直至归零）
      if (
        slot.controlOwner !== 'RESCUE_TAKEOVER' &&
        (slot.exitStrategy === 'ASYMMETRIC_RESCUE' || slot.exitStrategy === 'RESCUE_ONLY') &&
        slot.peakPnlPct >= 3.0 &&
        slot.unrealizedPnlPct <= slot.peakPnlPct * 0.65 &&
        slot.unrealizedPnlPct >= 1.2
      ) {
        slot.status = 'CLOSING';
        slot.closingRequestedAt = Date.now();
        this.enqueueCommand({
          slotId: slot.slotId,
          scoutId: slot.scoutId,
          scoutName: slot.scoutName,
          action: 'CLOSE',
          symbol: slot.symbol,
          positionSide: slot.positionSide,
          targetExchange: slot.exchange,
          notionalUsdt: round2(slot.qty * markPrice),
          qty: slot.qty,
          refPrice: markPrice,
          antiLiqProtected: slot.antiLiqProtected,
          exitStrategy: slot.exitStrategy,
          rescueTriggerLossPct: slot.rescueTriggerLossPct,
          tagId: slot.tagId,
          reduceOnly: true,
          reason: `实盘独立移动止盈触发 (峰值 +${slot.peakPnlPct.toFixed(2)}%)`,
        });
        this.appendLog({
          scoutId: slot.scoutId,
          scoutName: slot.scoutName,
          symbol: slot.symbol,
          action: '独立移动止盈平仓',
          level: 'SUCCESS',
          detail: `锁定收益 +${slot.unrealizedPnlPct.toFixed(2)}%`,
        });
        changed = true;
        continue;
      }

      // C. 未开通防爆仓时的基础独立硬止损保护
      if (
        !slot.antiLiqProtected &&
        slot.controlOwner !== 'RESCUE_TAKEOVER' &&
        slot.unrealizedPnlPct <= slot.rescueTriggerLossPct
      ) {
        slot.status = 'CLOSING';
        slot.closingRequestedAt = Date.now();
        this.enqueueCommand({
          slotId: slot.slotId,
          scoutId: slot.scoutId,
          scoutName: slot.scoutName,
          action: 'CLOSE',
          symbol: slot.symbol,
          positionSide: slot.positionSide,
          targetExchange: slot.exchange,
          notionalUsdt: round2(slot.qty * markPrice),
          qty: slot.qty,
          refPrice: markPrice,
          antiLiqProtected: false,
          exitStrategy: slot.exitStrategy,
          rescueTriggerLossPct: slot.rescueTriggerLossPct,
          tagId: slot.tagId,
          reduceOnly: true,
          reason: `基础独立止损保护触发 (${slot.unrealizedPnlPct.toFixed(2)}%)`,
        });
        this.appendLog({
          scoutId: slot.scoutId,
          scoutName: slot.scoutName,
          symbol: slot.symbol,
          action: '基础独立止损平仓',
          level: 'WARN',
          detail: `未开通防爆仓，已触发独立止损 ${slot.unrealizedPnlPct.toFixed(2)}%`,
        });
        changed = true;
      }
    }

    if (changed) {
      this.scheduleSave();
    }
  }

  public emergencyCloseAllLiveSlots(): { closedSlots: number; enqueuedCommands: number } {
    const active = this.slots.filter((s) => s.status === 'ACTIVE');
    if (active.length === 0) {
      return { closedSlots: 0, enqueuedCommands: 0 };
    }
    let enqueued = 0;
    for (const slot of active) {
      slot.status = 'CLOSING';
      slot.closingRequestedAt = Date.now();
      const refPrice = slot.currentMarkPrice || slot.entryPrice || 1;
      this.enqueueCommand({
        slotId: slot.slotId,
        scoutId: slot.scoutId,
        scoutName: slot.scoutName,
        action: 'CLOSE',
        symbol: slot.symbol,
        positionSide: slot.positionSide,
        targetExchange: slot.exchange,
        notionalUsdt: round2(slot.qty * refPrice),
        qty: slot.qty,
        refPrice,
        antiLiqProtected: slot.antiLiqProtected,
        exitStrategy: slot.exitStrategy,
        rescueTriggerLossPct: slot.rescueTriggerLossPct,
        tagId: slot.tagId,
        reduceOnly: true,
        reason: '全局一键紧急全平实盘仓位',
      });
      enqueued += 1;
    }
    this.appendLog({
      scoutId: 'SYSTEM',
      scoutName: '全局紧急全平总控',
      symbol: 'ALL',
      action: '紧急全平实盘',
      level: 'WARN',
      detail: `已对 ${active.length} 个活跃实盘子仓位发送只减仓 (reduceOnly) 平仓指令`,
    });
    this.saveNow();
    return { closedSlots: active.length, enqueuedCommands: enqueued };
  }

  public getPendingDispatchCommands(): LiveDispatchCommand[] {
    return this.commands.filter((c) => c.status === 'PENDING');
  }

  public ackDispatchCommand(
    commandId: string,
    result: { success: boolean; filledQty?: number; avgPrice?: number; errorMsg?: string }
  ): void {
    const cmd = this.commands.find((c) => c.commandId === commandId);
    if (!cmd) return;

    cmd.status = result.success ? 'ACKED' : 'FAILED';
    if (result.errorMsg) cmd.errorMsg = result.errorMsg;

    const slot = this.slots.find((s) => s.slotId === cmd.slotId);
    if (slot) {
      if (cmd.action === 'OPEN') {
        if (result.success) {
          if (result.avgPrice && result.avgPrice > 0) slot.entryPrice = result.avgPrice;
          if (result.filledQty && result.filledQty > 0) {
            slot.qty = result.filledQty;
            slot.notionalUsdt = round2(result.filledQty * slot.entryPrice);
          }
        } else {
          slot.status = 'OPEN_FAILED';
          slot.closedAt = Date.now();
          slot.closeReason = result.errorMsg || '主账号开仓执行失败';
        }
      } else if (cmd.action === 'CLOSE') {
        if (result.success) {
          slot.status = cmd.reason.includes('止盈') || cmd.reason.includes('止损')
            ? 'CLOSED_BY_TP_SL'
            : cmd.reason.includes('防爆')
              ? 'CLOSED_BY_RESCUE'
              : 'CLOSED_BY_SCOUT';
          slot.closedAt = Date.now();
          slot.closeReason = cmd.reason;
        } else if (slot.status === 'CLOSING') {
          const alreadyZero = /-2022|51023|51169|reduceonly|no position|position.*0|已归零|无持仓|不存在/i.test(
            String(result.errorMsg || '')
          );
          if (alreadyZero) {
            slot.status = 'CLOSED_EXTERNALLY';
            slot.closedAt = Date.now();
            slot.closeReason = '平仓回执确认主账号持仓已归零';
          } else {
            slot.status = 'ACTIVE';
            delete slot.closingRequestedAt;
          }
        }
      } else if (cmd.action === 'REDUCE' && result.success && result.filledQty) {
        slot.qty = Math.max(0, round4(slot.qty - result.filledQty));
        slot.notionalUsdt = round2(slot.qty * slot.entryPrice);
        if (slot.qty <= 1e-8) {
          slot.status = 'CLOSED_BY_SCOUT';
          slot.closedAt = Date.now();
          slot.closeReason = cmd.reason;
        }
      }
    }

    // 若授权已过期且某个侦察兵的所有存量实盘仓位已全部归零，立即同步关闭该路平仓通道
    const license = getScoutLicenseStatus();
    if (ENABLE_COMMERCIAL_LIMIT && license.isExpired) {
      const remainingActive = new Set(
        this.slots.filter((s) => s.status === 'ACTIVE').map((s) => s.scoutId)
      );
      scoutSignalMonitor.enforceExpiryPolicy(true, remainingActive);
    }

    this.scheduleSave();
    this.notifyChange(true);
  }

  public reconcileExternalPositions(
    actualPositions: Array<{ symbol: string; positionSide: 'LONG' | 'SHORT'; amount: number }>
  ): void {
    const activeMap = new Map<string, number>();
    for (const p of actualPositions) {
      const key = `${String(p.symbol || '').toUpperCase()}_${p.positionSide}`;
      activeMap.set(key, (activeMap.get(key) || 0) + (Number(p.amount) || 0));
    }

    let changed = false;
    const now = Date.now();
    for (const slot of this.slots) {
      if (slot.status !== 'ACTIVE' && slot.status !== 'CLOSING') continue;
      const amt = activeMap.get(`${slot.symbol}_${slot.positionSide}`) || 0;

      if (slot.status === 'CLOSING') {
        if (amt <= 0) {
          slot.status = 'CLOSED_BY_SCOUT';
          slot.closedAt = now;
          slot.closeReason = slot.closeReason || '平仓核销完成：主账号实际持仓已归零';
          for (const cmd of this.commands) {
            if (cmd.slotId === slot.slotId && cmd.action === 'CLOSE' && cmd.status === 'PENDING') {
              cmd.status = 'ACKED';
            }
          }
          changed = true;
        } else {
          const hasPendingClose = this.commands.some(
            (c) => c.slotId === slot.slotId && c.action === 'CLOSE' && c.status === 'PENDING'
          );
          if (!hasPendingClose && now - (slot.closingRequestedAt || slot.openedAt) > 15000) {
            slot.status = 'ACTIVE';
            delete slot.closingRequestedAt;
            changed = true;
          }
        }
        continue;
      }

      if (amt > 0) {
        this.reconcileZeroStreak.delete(slot.slotId);
        continue;
      }

      const hasPendingOpenOrAdd = this.commands.some(
        (c) =>
          c.slotId === slot.slotId &&
          (c.action === 'OPEN' || c.action === 'ADD') &&
          c.status === 'PENDING'
      );
      if (hasPendingOpenOrAdd || now - slot.openedAt < 3500) {
        continue;
      }

      if (now - slot.openedAt < 12000) {
        const nextZeroStreak = (this.reconcileZeroStreak.get(slot.slotId) || 0) + 1;
        this.reconcileZeroStreak.set(slot.slotId, nextZeroStreak);
        if (nextZeroStreak < 2) {
          continue;
        }
      }

      this.reconcileZeroStreak.delete(slot.slotId);
      slot.status = 'CLOSED_EXTERNALLY';
      slot.closedAt = now;
      slot.closeReason = '主账号实际持仓已归零（外部或防爆仓引擎已平仓）';
      changed = true;
    }

    if (changed) {
      const license = getScoutLicenseStatus();
      if (ENABLE_COMMERCIAL_LIMIT && license.isExpired) {
        const remainingActive = new Set(
          this.slots.filter((s) => s.status === 'ACTIVE').map((s) => s.scoutId)
        );
        scoutSignalMonitor.enforceExpiryPolicy(true, remainingActive);
      }
      this.scheduleSave();
      this.notifyChange(true);
    }
  }

  /**
   * 仅用于本地测试/验收：写入一个受保护的模拟实盘存量仓位（不触发真实交易所下单）
   */
  public seedSlotForVerification(slot: LivePositionSlot): void {
    this.slots = [slot, ...this.slots.filter((s) => s.slotId !== slot.slotId)];
    this.scheduleSave();
  }

  public getLiveBridgeState(): LiveBridgeStateResponse {
    const license = getScoutLicenseStatus();
    const usedLiveSlots = this.countActiveLiveScouts();
    const activeSlots = this.slots.filter((s) => s.status === 'ACTIVE' || s.status === 'CLOSING');
    const recentClosedSlots = this.slots
      .filter((s) => s.status !== 'ACTIVE' && s.status !== 'CLOSING')
      .slice(0, 30);

    return {
      updatedAt: Date.now(),
      expiryGuardActive: Boolean(license.isExpired || this.expiryGuardActive),
      license: {
        tier: license.tier,
        tierName: license.tierName,
        isExpired: license.isExpired,
        remainingDays: license.remainingDays,
        remainingHours: license.remainingHours,
        maxLiveScouts: license.maxLiveScouts,
        antiLiqIncluded: license.antiLiqIncluded,
        antiLiqAddon: license.antiLiqAddon,
        antiLiqEnabled: license.antiLiqEnabled,
      },
      usedLiveSlots,
      remainingLiveSlots: license.isExpired ? 0 : Math.max(0, license.maxLiveScouts - usedLiveSlots),
      mainControl: this.getMainControl(),
      graduatedScouts: Array.from(this.graduatedScouts.values()),
      activeSlots,
      recentClosedSlots,
      pendingCommands: this.getPendingDispatchCommands(),
      logs: [...this.logs].slice(0, 50),
    };
  }
}

export const scoutLiveBridge = new ScoutLiveBridge();
