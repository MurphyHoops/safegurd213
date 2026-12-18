import {
  getEffectiveScoutCooperationMode,
  type SameSymbolMultiTraderMode,
  type ScoutCooperationMode,
} from '../../src/copySignal/copySignalTypes';

export type ScoutOpenSizingMode = 'FIXED_NOTIONAL' | 'PROPORTIONAL';
export type ScoutLeverageMode = 'FOLLOW_TRADER' | 'FIXED';

export interface ScoutOpenParamsConfig {
  sizingMode: ScoutOpenSizingMode;
  fixedMarginUsdt: number;
  sizeRatio: number;
  leverageMode: ScoutLeverageMode;
  leverage: number;
  maxTotalCapitalUsdt: number;
  maxConcurrentPositions: number;
  maxSlippagePct?: number;
  sameSymbolMultiTraderMode?: SameSymbolMultiTraderMode;
  scoutCooperationMode?: ScoutCooperationMode;
  initialPositionPolicy?: InitialPositionPolicy;
}

export type MainBufferMode = 'PERCENT' | 'FIXED_USDT';
export type MultiScoutConflictMode = 'FIRST_EXCLUSIVE' | 'TAGGED_ISOLATED';
export type ReverseSignalPolicy = 'ALLOW_HEDGE' | 'REJECT_OPPOSITE';
export type InitialPositionPolicy = 'IGNORE_OLD' | 'MARKET_CATCHUP';
export type AddPositionPolicy = 'SYNC_ADD' | 'FIRST_ENTRY_ONLY';
export type ScoutOrderType = 'MARKET' | 'LIMIT';
export type ScoutMarginMode = 'CROSS' | 'ISOLATED';
export type ScoutPositionMode = 'HEDGE';

export interface MainAccountControlConfig {
  // 1. 全局资金与仓位总闸
  bufferMode: MainBufferMode;
  bufferValue: number;
  maxTotalSymbols: number;
  maxSingleSymbolCapitalUsdt: number;
  // 2. 多侦察兵同币种信号冲突处理
  conflictMode: MultiScoutConflictMode;
  reverseSignalPolicy: ReverseSignalPolicy;
  // 3. 信号映射与熔断保护
  initialPositionPolicy: InitialPositionPolicy;
  addPositionPolicy: AddPositionPolicy;
  signalTimeoutSeconds: number;
  maxSlippagePct: number;
  // 4. 下单执行属性
  orderType: ScoutOrderType;
  marginMode: ScoutMarginMode;
  positionMode: ScoutPositionMode;
  // 5. 多带单与同币种隔离策略透传（免改 server.ts 透传至监控/模拟/实盘引擎）
  scoutCooperationMode?: ScoutCooperationMode;
  lockedMultiScoutId?: string | null;
  lockedMultiScoutLabel?: string;
  scoutTargetCounts?: Record<string, number>;
  scoutSameSymbolModes?: Record<string, SameSymbolMultiTraderMode>;
  scoutTargetMetaMap?: Record<
    string,
    {
      parentScoutId: string;
      traderId: string;
      traderNickname?: string;
      exchange: 'BINANCE' | 'OKX';
      status: 'ACTIVE' | 'PAUSED' | 'DRAINING_CLOSE_ONLY';
      isPrivate?: boolean;
      inviteCode?: string;
      privateDetectReason?: string;
    }
  >;
}

export const GLOBAL_OPEN_PARAMS_STORAGE_KEY = 'SAVIOR_SCOUT_GLOBAL_OPEN_PARAMS_V1';
export const GLOBAL_OPEN_PARAMS_UPDATED_EVENT = 'SAVIOR_SCOUT_GLOBAL_OPEN_PARAMS_UPDATED';

export const MAIN_CONTROL_STORAGE_KEY = 'SAVIOR_SCOUT_MAIN_CONTROL_V1';
export const MAIN_CONTROL_UPDATED_EVENT = 'SAVIOR_SCOUT_MAIN_CONTROL_UPDATED';

export const DEFAULT_GLOBAL_OPEN_PARAMS: ScoutOpenParamsConfig = {
  sizingMode: 'FIXED_NOTIONAL',
  fixedMarginUsdt: 20,
  sizeRatio: 1,
  leverageMode: 'FIXED',
  leverage: 10,
  maxTotalCapitalUsdt: 300,
  maxConcurrentPositions: 3,
  maxSlippagePct: 0.5,
  sameSymbolMultiTraderMode: 'ALL_INDEPENDENT',
  scoutCooperationMode: 'SINGLE_TRADER_MULTI_SCOUT',
  initialPositionPolicy: 'IGNORE_OLD',
};

export const DEFAULT_MAIN_ACCOUNT_CONTROL: MainAccountControlConfig = {
  bufferMode: 'PERCENT',
  bufferValue: 30,
  maxTotalSymbols: 6,
  maxSingleSymbolCapitalUsdt: 1000,
  conflictMode: 'FIRST_EXCLUSIVE',
  reverseSignalPolicy: 'ALLOW_HEDGE',
  initialPositionPolicy: 'IGNORE_OLD',
  addPositionPolicy: 'FIRST_ENTRY_ONLY',
  signalTimeoutSeconds: 5,
  maxSlippagePct: 0.5,
  orderType: 'MARKET',
  marginMode: 'CROSS',
  positionMode: 'HEDGE',
  scoutCooperationMode: 'SINGLE_TRADER_MULTI_SCOUT',
};

export function sanitizeScoutOpenParams(
  raw?: Partial<ScoutOpenParamsConfig> | null,
  fallback: ScoutOpenParamsConfig = DEFAULT_GLOBAL_OPEN_PARAMS
): ScoutOpenParamsConfig {
  const src = raw && typeof raw === 'object' ? raw : {};
  const sizingMode: ScoutOpenSizingMode =
    src.sizingMode === 'PROPORTIONAL' ? 'PROPORTIONAL' : 'FIXED_NOTIONAL';
  const leverageMode: ScoutLeverageMode =
    src.leverageMode === 'FOLLOW_TRADER' ? 'FOLLOW_TRADER' : 'FIXED';

  const fixedMarginRaw = Number(src.fixedMarginUsdt);
  const sizeRatioRaw = Number(src.sizeRatio);
  const leverageRaw = Number(src.leverage);
  const maxCapitalRaw = Number(src.maxTotalCapitalUsdt);
  const maxPositionsRaw = Number(src.maxConcurrentPositions);
  const maxSlippageRaw = Number(src.maxSlippagePct);

  return {
    sizingMode,
    fixedMarginUsdt:
      Number.isFinite(fixedMarginRaw) && fixedMarginRaw >= 5
        ? Math.min(100000, Math.round(fixedMarginRaw * 100) / 100)
        : fallback.fixedMarginUsdt,
    sizeRatio:
      Number.isFinite(sizeRatioRaw) && sizeRatioRaw >= 0.05
        ? Math.min(20, Math.round(sizeRatioRaw * 100) / 100)
        : fallback.sizeRatio,
    leverageMode,
    leverage:
      Number.isFinite(leverageRaw) && leverageRaw >= 1
        ? Math.min(125, Math.round(leverageRaw))
        : fallback.leverage,
    maxTotalCapitalUsdt:
      Number.isFinite(maxCapitalRaw) && maxCapitalRaw >= 10
        ? Math.min(500000, Math.round(maxCapitalRaw * 100) / 100)
        : fallback.maxTotalCapitalUsdt,
    maxConcurrentPositions:
      Number.isFinite(maxPositionsRaw) && maxPositionsRaw >= 1
        ? Math.min(50, Math.round(maxPositionsRaw))
        : fallback.maxConcurrentPositions,
    maxSlippagePct:
      Number.isFinite(maxSlippageRaw) && maxSlippageRaw >= 0.05
        ? Math.min(20, Math.round(maxSlippageRaw * 100) / 100)
        : fallback.maxSlippagePct ?? 0.5,
    sameSymbolMultiTraderMode:
      src.sameSymbolMultiTraderMode === 'FIRST_ONLY'
        ? 'FIRST_ONLY'
        : fallback.sameSymbolMultiTraderMode === 'FIRST_ONLY'
          ? 'FIRST_ONLY'
          : 'ALL_INDEPENDENT',
    scoutCooperationMode: getEffectiveScoutCooperationMode(
      src.scoutCooperationMode ?? fallback.scoutCooperationMode
    ),
    initialPositionPolicy:
      src.initialPositionPolicy === 'MARKET_CATCHUP'
        ? 'MARKET_CATCHUP'
        : src.initialPositionPolicy === 'IGNORE_OLD'
          ? 'IGNORE_OLD'
          : fallback.initialPositionPolicy ?? 'IGNORE_OLD',
  };
}

export function sanitizeMainAccountControl(
  raw?: Partial<MainAccountControlConfig> | null,
  fallback: MainAccountControlConfig = DEFAULT_MAIN_ACCOUNT_CONTROL
): MainAccountControlConfig {
  const src = raw && typeof raw === 'object' ? raw : {};
  const bufferMode: MainBufferMode = src.bufferMode === 'FIXED_USDT' ? 'FIXED_USDT' : 'PERCENT';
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
        : fallback.bufferValue,
    maxTotalSymbols:
      Number.isFinite(maxTotalSymbolsRaw) && maxTotalSymbolsRaw >= 1
        ? Math.min(50, Math.round(maxTotalSymbolsRaw))
        : fallback.maxTotalSymbols,
    maxSingleSymbolCapitalUsdt:
      Number.isFinite(maxSingleCapRaw) && maxSingleCapRaw >= 10
        ? Math.min(5000000, Math.round(maxSingleCapRaw * 100) / 100)
        : fallback.maxSingleSymbolCapitalUsdt,
    conflictMode: src.conflictMode === 'TAGGED_ISOLATED' ? 'TAGGED_ISOLATED' : 'FIRST_EXCLUSIVE',
    reverseSignalPolicy:
      src.reverseSignalPolicy === 'REJECT_OPPOSITE' ? 'REJECT_OPPOSITE' : 'ALLOW_HEDGE',
    initialPositionPolicy:
      src.initialPositionPolicy === 'MARKET_CATCHUP' ? 'MARKET_CATCHUP' : 'IGNORE_OLD',
    addPositionPolicy: src.addPositionPolicy === 'SYNC_ADD' ? 'SYNC_ADD' : 'FIRST_ENTRY_ONLY',
    signalTimeoutSeconds:
      Number.isFinite(timeoutRaw) && timeoutRaw >= 1
        ? Math.min(120, Math.round(timeoutRaw))
        : fallback.signalTimeoutSeconds,
    maxSlippagePct:
      Number.isFinite(slippageRaw) && slippageRaw >= 0.05
        ? Math.min(20, Math.round(slippageRaw * 100) / 100)
        : fallback.maxSlippagePct,
    orderType: src.orderType === 'LIMIT' ? 'LIMIT' : 'MARKET',
    marginMode: src.marginMode === 'ISOLATED' ? 'ISOLATED' : 'CROSS',
    positionMode: 'HEDGE',
    scoutCooperationMode: getEffectiveScoutCooperationMode(
      src.scoutCooperationMode ?? fallback.scoutCooperationMode
    ),
    ...(src.lockedMultiScoutId !== undefined
      ? { lockedMultiScoutId: src.lockedMultiScoutId }
      : {}),
    ...(src.lockedMultiScoutLabel !== undefined
      ? { lockedMultiScoutLabel: src.lockedMultiScoutLabel }
      : {}),
    ...(src.scoutTargetCounts && typeof src.scoutTargetCounts === 'object'
      ? { scoutTargetCounts: src.scoutTargetCounts }
      : {}),
    ...(src.scoutSameSymbolModes && typeof src.scoutSameSymbolModes === 'object'
      ? { scoutSameSymbolModes: src.scoutSameSymbolModes }
      : {}),
    ...(src.scoutTargetMetaMap && typeof src.scoutTargetMetaMap === 'object'
      ? { scoutTargetMetaMap: src.scoutTargetMetaMap }
      : {}),
  };
}

export function loadGlobalOpenParams(): ScoutOpenParamsConfig {
  try {
    const raw = localStorage.getItem(GLOBAL_OPEN_PARAMS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_GLOBAL_OPEN_PARAMS };
    const parsed = JSON.parse(raw);
    return sanitizeScoutOpenParams(parsed, DEFAULT_GLOBAL_OPEN_PARAMS);
  } catch {
    return { ...DEFAULT_GLOBAL_OPEN_PARAMS };
  }
}

export function saveGlobalOpenParams(
  cfg: ScoutOpenParamsConfig,
  sourceId?: string
): ScoutOpenParamsConfig {
  const sanitized = sanitizeScoutOpenParams(cfg, DEFAULT_GLOBAL_OPEN_PARAMS);
  try {
    localStorage.setItem(GLOBAL_OPEN_PARAMS_STORAGE_KEY, JSON.stringify(sanitized));
    window.dispatchEvent(
      new CustomEvent(GLOBAL_OPEN_PARAMS_UPDATED_EVENT, {
        detail: { cfg: sanitized, sourceId },
      })
    );
  } catch {}
  return sanitized;
}

export function loadMainAccountControl(): MainAccountControlConfig {
  try {
    const raw = localStorage.getItem(MAIN_CONTROL_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_MAIN_ACCOUNT_CONTROL };
    const parsed = JSON.parse(raw);
    return sanitizeMainAccountControl(parsed, DEFAULT_MAIN_ACCOUNT_CONTROL);
  } catch {
    return { ...DEFAULT_MAIN_ACCOUNT_CONTROL };
  }
}

export function saveMainAccountControl(
  cfg: MainAccountControlConfig,
  sourceId?: string
): MainAccountControlConfig {
  const sanitized = sanitizeMainAccountControl(cfg, DEFAULT_MAIN_ACCOUNT_CONTROL);
  try {
    localStorage.setItem(MAIN_CONTROL_STORAGE_KEY, JSON.stringify(sanitized));
    window.dispatchEvent(
      new CustomEvent(MAIN_CONTROL_UPDATED_EVENT, {
        detail: { cfg: sanitized, sourceId },
      })
    );
  } catch {}
  return sanitized;
}

export function formatOpenParamsSummary(cfg: ScoutOpenParamsConfig): string {
  const coopPart =
    cfg.scoutCooperationMode === 'MULTI_TRADER_SINGLE_SCOUT'
      ? '多带单单侦察(锁首位)'
      : '单带单多侦察';
  const sizingPart =
    cfg.sizingMode === 'PROPORTIONAL'
      ? `按比例 ${cfg.sizeRatio}x`
      : `固定 ${cfg.fixedMarginUsdt}U`;
  const leveragePart =
    cfg.leverageMode === 'FOLLOW_TRADER'
      ? `跟随带单`
      : `最高 ${cfg.leverage}x`;
  const multiTraderPart =
    cfg.sameSymbolMultiTraderMode === 'FIRST_ONLY'
      ? '同币仅开首位'
      : '多带单独立全开';
  const oldPolicyPart =
    cfg.initialPositionPolicy === 'MARKET_CATCHUP'
      ? '老数据自动跟'
      : '仅跟新开仓(老数据不跟)';
  return `${coopPart} · ${sizingPart} · ${leveragePart} · 单人上限 ${cfg.maxTotalCapitalUsdt}U · 最多 ${cfg.maxConcurrentPositions} 币 · ${multiTraderPart} · ${oldPolicyPart}`;
}

export function formatMainControlSummary(cfg: MainAccountControlConfig): string {
  const bufPart =
    cfg.bufferMode === 'FIXED_USDT'
      ? `缓冲金 ${cfg.bufferValue}U`
      : `缓冲金 ${cfg.bufferValue}%`;
  const conflictPart = cfg.conflictMode === 'TAGGED_ISOLATED' ? '独立分账' : '首单独占';
  return `${bufPart} · 总上限 ${cfg.maxTotalSymbols} 币 · 冲突: ${conflictPart} · 滑点 ${cfg.maxSlippagePct}%`;
}

export function getDefaultVirtualCapitalByExchange(exchange: 'OKX' | 'BINANCE'): number {
  return exchange === 'OKX' ? 5000 : 10000;
}

export function resolveScoutVirtualCapitalUsdt(
  exchange: 'OKX' | 'BINANCE',
  extra?: { virtualCapitalUsdt?: number; virtualCapitalCustomized?: boolean } | null
): number {
  if (
    extra?.virtualCapitalCustomized &&
    typeof extra.virtualCapitalUsdt === 'number' &&
    Number.isFinite(extra.virtualCapitalUsdt) &&
    extra.virtualCapitalUsdt >= 100
  ) {
    return Math.round(extra.virtualCapitalUsdt);
  }
  if (
    typeof extra?.virtualCapitalUsdt === 'number' &&
    Number.isFinite(extra.virtualCapitalUsdt) &&
    extra.virtualCapitalUsdt >= 100 &&
    extra.virtualCapitalUsdt !== 1000
  ) {
    return Math.round(extra.virtualCapitalUsdt);
  }
  return getDefaultVirtualCapitalByExchange(exchange);
}
