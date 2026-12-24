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
  oldPositionBetterPriceOnly?: boolean;
}

export type MainBufferMode = 'PERCENT' | 'FIXED_USDT';
export type MainSingleOrderSizingMode = 'FIXED_USDT' | 'MARGIN_PERCENT';
export type MultiScoutConflictMode = 'FIRST_EXCLUSIVE' | 'TAGGED_ISOLATED';
export type ReverseSignalPolicy = 'ALLOW_HEDGE' | 'REJECT_OPPOSITE';
export type InitialPositionPolicy = 'IGNORE_OLD' | 'MARKET_CATCHUP';
export type AddPositionPolicy = 'SYNC_ADD' | 'FIRST_ENTRY_ONLY';
export type ScoutOrderType = 'MARKET' | 'LIMIT';
export type ScoutMarginMode = 'CROSS' | 'ISOLATED';
export type ScoutPositionMode = 'HEDGE';
export type MainScoutSignalSourceMode = 'SIMULATION_ONLY' | 'LIVE_ONLY';
export type MainScoutTypeFilterMode = 'SINGLE' | 'MULTI';

export const MAIN_ACCOUNT_DEFAULT_LEVERAGE = 20;

export interface MainAccountControlConfig {
  // 1. 全局资金与仓位总闸
  bufferMode: MainBufferMode;
  bufferValue: number;
  maxTotalSymbols: number;
  maxSingleSymbolCapitalUsdt: number;
  // 1B. 单币单笔开仓数量（保证金口径：固定 U / 扣除安全缓冲金后可用保证金比例 %）+ 默认杠杆 20x
  singleOrderSizingMode?: MainSingleOrderSizingMode;
  singleOrderFixedUsdt?: number;
  singleOrderMarginPct?: number;
  defaultLeverage?: number;
  // 2. 多侦察兵同币种信号冲突处理
  conflictMode: MultiScoutConflictMode;
  reverseSignalPolicy: ReverseSignalPolicy;
  // 3. 信号映射与熔断保护
  initialPositionPolicy: InitialPositionPolicy;
  oldPositionBetterPriceOnly?: boolean;
  addPositionPolicy: AddPositionPolicy;
  signalTimeoutSeconds: number;
  maxSlippagePct: number;
  // 4. 下单执行属性
  orderType: ScoutOrderType;
  marginMode: ScoutMarginMode;
  positionMode: ScoutPositionMode;
  // 4B. 主账号侦察兵信号源全局二选一互斥开关（与主账号自身模拟/实盘及 2 区侦察兵独立解耦）
  mainScoutSignalSource?: MainScoutSignalSourceMode;
  // 4C. 主账号模拟 / 实盘各自独立勾选的侦察兵白名单与类型视图（空/未设置 = 默认跟随全部，不暂停其他侦察兵）
  mainSimAllowedScoutIds?: string[];
  mainLiveAllowedScoutIds?: string[];
  mainSimScoutTypeMode?: MainScoutTypeFilterMode;
  mainLiveScoutTypeMode?: MainScoutTypeFilterMode;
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
      isPositionPublic?: boolean;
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
  oldPositionBetterPriceOnly: false,
};

export const DEFAULT_MAIN_ACCOUNT_CONTROL: MainAccountControlConfig = {
  bufferMode: 'PERCENT',
  bufferValue: 30,
  maxTotalSymbols: 6,
  maxSingleSymbolCapitalUsdt: 1000,
  singleOrderSizingMode: 'FIXED_USDT',
  singleOrderFixedUsdt: 20,
  singleOrderMarginPct: 5,
  defaultLeverage: MAIN_ACCOUNT_DEFAULT_LEVERAGE,
  conflictMode: 'FIRST_EXCLUSIVE',
  reverseSignalPolicy: 'ALLOW_HEDGE',
  initialPositionPolicy: 'IGNORE_OLD',
  oldPositionBetterPriceOnly: false,
  addPositionPolicy: 'FIRST_ENTRY_ONLY',
  signalTimeoutSeconds: 5,
  maxSlippagePct: 0.5,
  orderType: 'MARKET',
  marginMode: 'CROSS',
  positionMode: 'HEDGE',
  mainScoutSignalSource: 'LIVE_ONLY',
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
    oldPositionBetterPriceOnly:
      src.oldPositionBetterPriceOnly !== undefined
        ? Boolean(src.oldPositionBetterPriceOnly)
        : Boolean(fallback.oldPositionBetterPriceOnly),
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
  const singleOrderSizingMode: MainSingleOrderSizingMode =
    src.singleOrderSizingMode === 'MARGIN_PERCENT' ? 'MARGIN_PERCENT' : 'FIXED_USDT';
  const singleOrderFixedRaw = Number(src.singleOrderFixedUsdt);
  const singleOrderPctRaw = Number(src.singleOrderMarginPct);
  const defaultLevRaw = Number(src.defaultLeverage);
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
    singleOrderSizingMode,
    singleOrderFixedUsdt:
      Number.isFinite(singleOrderFixedRaw) && singleOrderFixedRaw >= 1
        ? Math.min(1000000, Math.round(singleOrderFixedRaw * 100) / 100)
        : fallback.singleOrderFixedUsdt ?? 20,
    singleOrderMarginPct:
      Number.isFinite(singleOrderPctRaw) && singleOrderPctRaw >= 0.1
        ? Math.min(100, Math.round(singleOrderPctRaw * 100) / 100)
        : fallback.singleOrderMarginPct ?? 5,
    defaultLeverage:
      Number.isFinite(defaultLevRaw) && defaultLevRaw >= 1
        ? Math.min(125, Math.round(defaultLevRaw))
        : fallback.defaultLeverage ?? MAIN_ACCOUNT_DEFAULT_LEVERAGE,
    conflictMode: src.conflictMode === 'TAGGED_ISOLATED' ? 'TAGGED_ISOLATED' : 'FIRST_EXCLUSIVE',
    reverseSignalPolicy:
      src.reverseSignalPolicy === 'REJECT_OPPOSITE' ? 'REJECT_OPPOSITE' : 'ALLOW_HEDGE',
    initialPositionPolicy:
      src.initialPositionPolicy === 'MARKET_CATCHUP' ? 'MARKET_CATCHUP' : 'IGNORE_OLD',
    oldPositionBetterPriceOnly:
      src.oldPositionBetterPriceOnly !== undefined
        ? Boolean(src.oldPositionBetterPriceOnly)
        : Boolean(fallback.oldPositionBetterPriceOnly),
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
    mainScoutSignalSource:
      src.mainScoutSignalSource === 'SIMULATION_ONLY' ? 'SIMULATION_ONLY' : 'LIVE_ONLY',
    mainSimAllowedScoutIds: Array.isArray(src.mainSimAllowedScoutIds)
      ? Array.from(
          new Set(
            src.mainSimAllowedScoutIds
              .map((id) => normalizeParentScoutId(String(id || '')))
              .filter(Boolean)
          )
        )
      : Array.isArray(fallback.mainSimAllowedScoutIds)
        ? [...fallback.mainSimAllowedScoutIds]
        : [],
    mainLiveAllowedScoutIds: Array.isArray(src.mainLiveAllowedScoutIds)
      ? Array.from(
          new Set(
            src.mainLiveAllowedScoutIds
              .map((id) => normalizeParentScoutId(String(id || '')))
              .filter(Boolean)
          )
        )
      : Array.isArray(fallback.mainLiveAllowedScoutIds)
        ? [...fallback.mainLiveAllowedScoutIds]
        : [],
    mainSimScoutTypeMode:
      src.mainSimScoutTypeMode === 'MULTI'
        ? 'MULTI'
        : src.mainSimScoutTypeMode === 'SINGLE'
          ? 'SINGLE'
          : fallback.mainSimScoutTypeMode === 'MULTI'
            ? 'MULTI'
            : 'SINGLE',
    mainLiveScoutTypeMode:
      src.mainLiveScoutTypeMode === 'MULTI'
        ? 'MULTI'
        : src.mainLiveScoutTypeMode === 'SINGLE'
          ? 'SINGLE'
          : fallback.mainLiveScoutTypeMode === 'MULTI'
            ? 'MULTI'
            : 'SINGLE',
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

export function isMainScoutSignalSourceAllowed(
  signalChannel: 'SIMULATION' | 'LIVE',
  mode?: MainScoutSignalSourceMode
): boolean {
  const effectiveMode: MainScoutSignalSourceMode =
    mode ?? loadMainAccountControl().mainScoutSignalSource ?? 'LIVE_ONLY';
  return effectiveMode === 'SIMULATION_ONLY'
    ? signalChannel === 'SIMULATION'
    : signalChannel === 'LIVE';
}

export function normalizeParentScoutId(scoutId?: string | null): string {
  const raw = String(scoutId || '').trim();
  return raw ? raw.split('__TRG__')[0] : '';
}

export function isMainTargetScoutAllowed(
  mainMode: 'SIMULATION' | 'LIVE',
  scoutId?: string | null,
  ctrl?: MainAccountControlConfig
): boolean {
  const resolved = ctrl ?? loadMainAccountControl();
  const list =
    mainMode === 'LIVE' ? resolved.mainLiveAllowedScoutIds : resolved.mainSimAllowedScoutIds;
  if (!Array.isArray(list) || list.length === 0) return true; // 未勾选指定 = 默认跟随全部
  const normalized = normalizeParentScoutId(scoutId);
  if (!normalized) return false;
  return list.some((id) => normalizeParentScoutId(id) === normalized);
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
      ? cfg.oldPositionBetterPriceOnly
        ? '老数据自动跟(仅更优价)'
        : '老数据自动跟'
      : '仅跟新开仓(老数据不跟)';
  return `${coopPart} · ${sizingPart} · ${leveragePart} · 单人上限 ${cfg.maxTotalCapitalUsdt}U · 最多 ${cfg.maxConcurrentPositions} 币 · ${multiTraderPart} · ${oldPolicyPart}`;
}

export interface MainAccountOrderSizingInput {
  control: MainAccountControlConfig;
  totalMarginUsdt: number;
  usedMarginUsdt: number;
  existingSymbolNotionalUsdt: number;
  leverageOverride?: number;
}

export interface MainAccountOrderSizingResult {
  allowed: boolean;
  reason?: string;
  sizingMode: MainSingleOrderSizingMode;
  targetLeverage: number;
  minBufferUsdt: number;
  freeMarginUsdt: number;
  postBufferAvailableMarginUsdt: number;
  requestedMarginUsdt: number;
  safeMarginUsdt: number;
  requestedNotionalUsdt: number;
  remainingSymbolCapUsdt: number;
  finalNotionalUsdt: number;
  clampedByBuffer: boolean;
  clampedBySymbolCap: boolean;
}

export function computeMainAccountSingleOrderSizing(
  input: MainAccountOrderSizingInput
): MainAccountOrderSizingResult {
  const { control } = input;
  const totalMarginUsdt = Math.max(0, Number(input.totalMarginUsdt) || 0);
  const usedMarginUsdt = Math.max(0, Number(input.usedMarginUsdt) || 0);
  const existingSymbolNotionalUsdt = Math.max(0, Number(input.existingSymbolNotionalUsdt) || 0);

  const sizingMode: MainSingleOrderSizingMode =
    control.singleOrderSizingMode === 'MARGIN_PERCENT' ? 'MARGIN_PERCENT' : 'FIXED_USDT';
  const rawBaseLev = Number(input.leverageOverride ?? control.defaultLeverage ?? MAIN_ACCOUNT_DEFAULT_LEVERAGE);
  const targetLeverage =
    Number.isFinite(rawBaseLev) && rawBaseLev >= 1
      ? Math.min(125, Math.round(rawBaseLev))
      : MAIN_ACCOUNT_DEFAULT_LEVERAGE;

  const minBufferUsdt =
    control.bufferMode === 'FIXED_USDT'
      ? Math.max(0, Number(control.bufferValue) || 0)
      : totalMarginUsdt * (Math.max(0, Math.min(95, Number(control.bufferValue) || 0)) / 100);
  const freeMarginUsdt = Math.max(0, totalMarginUsdt - usedMarginUsdt);
  const postBufferAvailableMarginUsdt = Math.max(0, freeMarginUsdt - minBufferUsdt);

  const maxSymCap = Math.max(0, Number(control.maxSingleSymbolCapitalUsdt) || 0);
  const remainingSymbolCapUsdt =
    maxSymCap > 0 ? Math.max(0, maxSymCap - existingSymbolNotionalUsdt) : Number.POSITIVE_INFINITY;

  if (totalMarginUsdt > 0 && postBufferAvailableMarginUsdt <= 0) {
    return {
      allowed: false,
      reason: `主账号可用保证金 ${freeMarginUsdt.toFixed(1)}U 低于或等于安全缓冲底线 ${minBufferUsdt.toFixed(1)}U，已拦截新开仓`,
      sizingMode,
      targetLeverage,
      minBufferUsdt,
      freeMarginUsdt,
      postBufferAvailableMarginUsdt,
      requestedMarginUsdt: 0,
      safeMarginUsdt: 0,
      requestedNotionalUsdt: 0,
      remainingSymbolCapUsdt: Number.isFinite(remainingSymbolCapUsdt) ? remainingSymbolCapUsdt : 0,
      finalNotionalUsdt: 0,
      clampedByBuffer: true,
      clampedBySymbolCap: false,
    };
  }

  const requestedMarginUsdt =
    sizingMode === 'MARGIN_PERCENT'
      ? postBufferAvailableMarginUsdt *
        (Math.max(0.1, Math.min(100, Number(control.singleOrderMarginPct ?? 5))) / 100)
      : Math.max(1, Number(control.singleOrderFixedUsdt ?? 20));

  const hasKnownBalance = totalMarginUsdt > 0;
  const clampedByBuffer = hasKnownBalance && requestedMarginUsdt > postBufferAvailableMarginUsdt + 1e-9;
  const safeMarginUsdt = hasKnownBalance
    ? Math.min(requestedMarginUsdt, postBufferAvailableMarginUsdt)
    : requestedMarginUsdt;
  const requestedNotionalUsdt = safeMarginUsdt * targetLeverage;

  if (maxSymCap > 0 && remainingSymbolCapUsdt < 5) {
    return {
      allowed: false,
      reason: `该币种当前仓位 ${existingSymbolNotionalUsdt.toFixed(1)}U 已达单币种总仓位上限 ${maxSymCap.toFixed(1)}U，已拦截新开仓`,
      sizingMode,
      targetLeverage,
      minBufferUsdt,
      freeMarginUsdt,
      postBufferAvailableMarginUsdt,
      requestedMarginUsdt,
      safeMarginUsdt,
      requestedNotionalUsdt,
      remainingSymbolCapUsdt,
      finalNotionalUsdt: 0,
      clampedByBuffer,
      clampedBySymbolCap: true,
    };
  }

  const clampedBySymbolCap = maxSymCap > 0 && requestedNotionalUsdt > remainingSymbolCapUsdt + 1e-9;
  const finalNotionalUsdt =
    maxSymCap > 0 ? Math.min(requestedNotionalUsdt, remainingSymbolCapUsdt) : requestedNotionalUsdt;

  if (finalNotionalUsdt < 5) {
    return {
      allowed: false,
      reason: `按当前单笔设置与安全护栏折算的名义开仓额 (${finalNotionalUsdt.toFixed(2)}U) 低于 5U 最小下单门槛`,
      sizingMode,
      targetLeverage,
      minBufferUsdt,
      freeMarginUsdt,
      postBufferAvailableMarginUsdt,
      requestedMarginUsdt,
      safeMarginUsdt,
      requestedNotionalUsdt,
      remainingSymbolCapUsdt: Number.isFinite(remainingSymbolCapUsdt) ? remainingSymbolCapUsdt : 0,
      finalNotionalUsdt,
      clampedByBuffer,
      clampedBySymbolCap,
    };
  }

  return {
    allowed: true,
    sizingMode,
    targetLeverage,
    minBufferUsdt,
    freeMarginUsdt,
    postBufferAvailableMarginUsdt,
    requestedMarginUsdt,
    safeMarginUsdt,
    requestedNotionalUsdt,
    remainingSymbolCapUsdt: Number.isFinite(remainingSymbolCapUsdt) ? remainingSymbolCapUsdt : finalNotionalUsdt,
    finalNotionalUsdt,
    clampedByBuffer,
    clampedBySymbolCap,
  };
}

export function formatMainControlSummary(cfg: MainAccountControlConfig): string {
  const bufPart =
    cfg.bufferMode === 'FIXED_USDT'
      ? `缓冲金 ${cfg.bufferValue}U`
      : `缓冲金 ${cfg.bufferValue}%`;
  const sizingMode: MainSingleOrderSizingMode =
    cfg.singleOrderSizingMode === 'MARGIN_PERCENT' ? 'MARGIN_PERCENT' : 'FIXED_USDT';
  const lev = Math.max(
    1,
    Math.min(125, Math.round(cfg.defaultLeverage || MAIN_ACCOUNT_DEFAULT_LEVERAGE))
  );
  const singleOrderPart =
    sizingMode === 'MARGIN_PERCENT'
      ? `单笔 ${cfg.singleOrderMarginPct ?? 5}% (${lev}x)`
      : `单笔 ${cfg.singleOrderFixedUsdt ?? 20}U (${lev}x)`;
  const conflictPart = cfg.conflictMode === 'TAGGED_ISOLATED' ? '独立分账' : '首单独占';
  return `${bufPart} · ${singleOrderPart} · 总上限 ${cfg.maxTotalSymbols} 币 · 单币上限 ${cfg.maxSingleSymbolCapitalUsdt}U · 冲突: ${conflictPart} · 滑点 ${cfg.maxSlippagePct}%`;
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
