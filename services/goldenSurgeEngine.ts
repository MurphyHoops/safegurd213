// 黄金涨跌幅瞬时开仓 - 核心判定与防重入引擎
// 注意：严格独立模块，不修改 @LOCKED 核心策略与原有开仓底层

export type OpenSide = 'LONG' | 'SHORT';

/** 内部方向设置：FOLLOW_FILTER = 跟随顶部筛选模式选择；BOTH = 可多可空；LONG_ONLY = 仅开多；SHORT_ONLY = 仅开空 */
export type GoldenSurgeDirectionMode = 'FOLLOW_FILTER' | 'BOTH' | 'LONG_ONLY' | 'SHORT_ONLY';

/** 顶部「筛选模式选择」外部方向状态 */
export type ExternalFilterDirection = 'ALL' | 'LONG' | 'SHORT';

export interface GoldenSurgeConfig {
  enabled: boolean;
  /** 涨跌幅阈值（百分比，如 3 表示 +3% 开多，-3% 即 <= -3% 开空） */
  thresholdPct: number;
  /** 启用的周期列表（支持单选/多选及自定义增减，如 ['3m', '5m', '15m']） */
  timeframes: string[];
  /** 内部方向控制模式，默认跟随顶部「筛选模式选择」 */
  directionMode?: GoldenSurgeDirectionMode;
  /** 阈值合法范围（防空值/0/极端输入） */
  minThresholdPct?: number; // 默认 0.1
  maxThresholdPct?: number; // 默认 50
}

export interface KlineSnapshot {
  symbol: string;
  timeframe: string; // 如 '3m' | '5m' | '15m' | '30m' | '60m' | '1m' | '2h' | '4h'
  openTime: number;  // 当前K线开盘时间戳（ms）
  openPrice: number;
  currentPrice: number;
}

export interface GoldenSurgeRuntimeContext {
  /** 全局开仓开关是否允许 */
  isGlobalOpenEnabled: boolean;
  /** 顶部「筛选模式选择」当前方向（ALL / LONG / SHORT） */
  externalDirection?: ExternalFilterDirection;
  /** 账号或本地是否已有该币种持仓（含未平仓/运行中仓位） */
  hasActivePosition: (symbol: string) => boolean;
  /** 该币种是否处于冷却锁或系统开仓风控拦截中 */
  isBlockedByRiskOrCooldown: (symbol: string) => boolean;
  /** 触发开仓回调（交由现有安全开仓链路执行） */
  onTriggerOpen: (payload: {
    symbol: string;
    side: OpenSide;
    directionMode: GoldenSurgeDirectionMode;
    externalDirection: ExternalFilterDirection;
    timeframe: string;
    changePct: number;
    thresholdPct: number;
    openTime: number;
    reason: string;
  }) => Promise<boolean> | boolean;
}

const DEFAULT_TIMEFRAMES = ['3m', '5m', '15m', '30m', '60m'];
const TIMEFRAME_REGEX = /^(\d+)(m|h|d)$/i;

export const GOLDEN_SURGE_CONFIG_EVENT = 'SAVIOR_GOLDEN_SURGE_CONFIG_CHANGED';
export const GOLDEN_SURGE_EXTERNAL_DIRECTION_EVENT = 'SAVIOR_GOLDEN_SURGE_EXTERNAL_DIRECTION_CHANGED';
export const GOLDEN_SURGE_STATUS_EVENT = 'SAVIOR_GOLDEN_SURGE_STATUS_CHANGED';

export interface GoldenSurgeRuntimeStatus {
  strategyId: string;
  enabled: boolean;
  runnerActive: boolean;
  globalOpenEnabled: boolean;
  candidateCount: number;
  readyPairCount: number;
  totalPairCount: number;
  wsFrameCount: number;
  restSeededCount: number;
  maxAbsChangePct: number | null;
  maxChangeSymbol: string | null;
  lastRejectReason: string | null;
  stateLabel: string;
  updatedAt: number;
}

const runtimeStatusByStrategy = new Map<string, GoldenSurgeRuntimeStatus>();

export function publishGoldenSurgeRuntimeStatus(
  strategyId: string | undefined,
  status: GoldenSurgeRuntimeStatus
): void {
  const cleanId = (strategyId || 'strat-1').trim() || 'strat-1';
  runtimeStatusByStrategy.set(cleanId, status);
  if (typeof window !== 'undefined') {
    try {
      window.dispatchEvent(
        new CustomEvent(GOLDEN_SURGE_STATUS_EVENT, {
          detail: { strategyId: cleanId, status },
        })
      );
    } catch {
      // ignore
    }
  }
}

export function readGoldenSurgeRuntimeStatus(
  strategyId?: string
): GoldenSurgeRuntimeStatus | null {
  const cleanId = (strategyId || 'strat-1').trim() || 'strat-1';
  return runtimeStatusByStrategy.get(cleanId) ?? null;
}

export const DEFAULT_GOLDEN_SURGE_CONFIG: GoldenSurgeConfig = {
  enabled: false,
  thresholdPct: 3,
  timeframes: [...DEFAULT_TIMEFRAMES],
  directionMode: 'FOLLOW_FILTER',
  minThresholdPct: 0.1,
  maxThresholdPct: 50,
};

const VALID_DIRECTION_MODES = new Set<GoldenSurgeDirectionMode>([
  'FOLLOW_FILTER',
  'BOTH',
  'LONG_ONLY',
  'SHORT_ONLY',
]);

export function sanitizeExternalFilterDirection(raw: unknown): ExternalFilterDirection {
  if (raw === 'LONG' || raw === 'SHORT') return raw;
  return 'ALL';
}

export function readExternalFilterDirection(strategyId?: string): ExternalFilterDirection {
  const cleanId = (strategyId || 'strat-1').trim() || 'strat-1';
  try {
    const raw =
      localStorage.getItem(`SCANNER_LIST2_CONFIG_${cleanId}`) ??
      (cleanId === 'strat-1' ? localStorage.getItem('SCANNER_LIST2_CONFIG') : null);
    if (!raw) return 'ALL';
    const parsed = JSON.parse(raw);
    return sanitizeExternalFilterDirection(parsed?.viewMode);
  } catch {
    return 'ALL';
  }
}

export function getGoldenSurgeConfigStorageKey(strategyId?: string): string {
  const cleanId = (strategyId || 'strat-1').trim() || 'strat-1';
  return `GOLDEN_SURGE_CONFIG_${cleanId}`;
}

export function sanitizeGoldenSurgeConfig(raw: unknown): GoldenSurgeConfig {
  if (!raw || typeof raw !== 'object') {
    return {
      ...DEFAULT_GOLDEN_SURGE_CONFIG,
      timeframes: [...DEFAULT_TIMEFRAMES],
    };
  }
  const obj = raw as Partial<GoldenSurgeConfig>;
  const minThresholdPct =
    typeof obj.minThresholdPct === 'number' && Number.isFinite(obj.minThresholdPct) && obj.minThresholdPct > 0
      ? obj.minThresholdPct
      : 0.1;
  const maxThresholdPct =
    typeof obj.maxThresholdPct === 'number' && Number.isFinite(obj.maxThresholdPct) && obj.maxThresholdPct >= minThresholdPct
      ? obj.maxThresholdPct
      : 50;
  const sanitizedThreshold = sanitizeThresholdPct(obj.thresholdPct, minThresholdPct, maxThresholdPct, 3);
  const rawTimeframes = Array.isArray(obj.timeframes) ? obj.timeframes : DEFAULT_TIMEFRAMES;
  const normalizedTfs = Array.from(
    new Set(
      rawTimeframes
        .map((tf) => (typeof tf === 'string' ? normalizeTimeframe(tf) : null))
        .filter((tf): tf is string => Boolean(tf))
    )
  );
  const directionMode: GoldenSurgeDirectionMode =
    obj.directionMode && VALID_DIRECTION_MODES.has(obj.directionMode)
      ? obj.directionMode
      : 'FOLLOW_FILTER';
  return {
    enabled: Boolean(obj.enabled),
    thresholdPct: sanitizedThreshold.value,
    timeframes: Array.isArray(obj.timeframes) ? normalizedTfs : [...DEFAULT_TIMEFRAMES],
    directionMode,
    minThresholdPct,
    maxThresholdPct,
  };
}

export function readGoldenSurgeConfig(strategyId?: string): GoldenSurgeConfig {
  try {
    const key = getGoldenSurgeConfigStorageKey(strategyId);
    const raw = localStorage.getItem(key);
    if (!raw) {
      return {
        ...DEFAULT_GOLDEN_SURGE_CONFIG,
        timeframes: [...DEFAULT_TIMEFRAMES],
      };
    }
    return sanitizeGoldenSurgeConfig(JSON.parse(raw));
  } catch {
    return {
      ...DEFAULT_GOLDEN_SURGE_CONFIG,
      timeframes: [...DEFAULT_TIMEFRAMES],
    };
  }
}

export function writeGoldenSurgeConfig(strategyId: string | undefined, next: GoldenSurgeConfig): GoldenSurgeConfig {
  const cleanId = (strategyId || 'strat-1').trim() || 'strat-1';
  const sanitized = sanitizeGoldenSurgeConfig(next);
  try {
    localStorage.setItem(getGoldenSurgeConfigStorageKey(cleanId), JSON.stringify(sanitized));
    window.dispatchEvent(
      new CustomEvent(GOLDEN_SURGE_CONFIG_EVENT, {
        detail: { strategyId: cleanId, config: sanitized },
      })
    );
  } catch {
    // ignore storage errors
  }
  return sanitized;
}

/** 将用户周期（如 60m、120m、240m）映射为币安标准 K 线流周期（如 1h、2h、4h） */
export function toBinanceKlineInterval(tf: string): string | null {
  const normalized = normalizeTimeframe(tf);
  if (!normalized) return null;
  const match = TIMEFRAME_REGEX.exec(normalized);
  if (!match) return null;
  const num = Number(match[1]);
  const unit = match[2].toLowerCase();
  if (unit === 'm') {
    if (num === 60) return '1h';
    if (num === 120) return '2h';
    if (num === 240) return '4h';
    if (num === 360) return '6h';
    if (num === 480) return '8h';
    if (num === 720) return '12h';
    if (num === 1440) return '1d';
  }
  return normalized;
}

/** 将周期转换为毫秒长度 */
export function goldenSurgeTimeframeToMs(tf: string): number {
  const normalized = normalizeTimeframe(tf);
  if (!normalized) return 0;
  const match = TIMEFRAME_REGEX.exec(normalized);
  if (!match) return 0;
  const num = Number(match[1]);
  const unit = match[2].toLowerCase();
  if (unit === 'm') return num * 60_000;
  if (unit === 'h') return num * 3_600_000;
  if (unit === 'd') return num * 86_400_000;
  return 0;
}

/** 校验并规范化 K 线周期字符串（如 '1m'、'5m'、'2h'、'4h'） */
export function normalizeTimeframe(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  const match = TIMEFRAME_REGEX.exec(trimmed);
  if (!match) return null;
  const num = Number(match[1]);
  const unit = match[2];
  if (!Number.isFinite(num) || num <= 0) return null;
  if (unit === 'm' && num > 1440) return null;
  if (unit === 'h' && num > 168) return null;
  if (unit === 'd' && num > 30) return null;
  return `${num}${unit}`;
}

/** 校验并规范化涨跌幅阈值 X%（严格 > 0，防空值/0/NaN） */
export function sanitizeThresholdPct(
  value: unknown,
  minPct = 0.1,
  maxPct = 50,
  fallback = 3
): { valid: boolean; value: number; error?: string } {
  const num = typeof value === 'number' ? value : Number(String(value ?? '').trim());
  if (!Number.isFinite(num)) {
    return { valid: false, value: fallback, error: '请输入有效数字' };
  }
  if (num <= 0) {
    return { valid: false, value: fallback, error: '阈值必须大于 0%' };
  }
  const safeMin = Math.max(0.001, minPct);
  const safeMax = Math.max(safeMin, maxPct);
  if (num < safeMin || num > safeMax) {
    return {
      valid: false,
      value: Math.min(safeMax, Math.max(safeMin, num)),
      error: `阈值需在 ${safeMin}% ~ ${safeMax}% 之间`,
    };
  }
  return { valid: true, value: Number(num.toFixed(4)) };
}

/** 计算当前 K 线实时涨跌幅：((现价 - 开盘价) / 开盘价) * 100 */
export function calcRealtimeChangePct(openPrice: number, currentPrice: number): number | null {
  if (
    !Number.isFinite(openPrice) ||
    !Number.isFinite(currentPrice) ||
    openPrice <= 0 ||
    currentPrice <= 0
  ) {
    return null;
  }
  return ((currentPrice - openPrice) / openPrice) * 100;
}

/** 结合内部方向设置与顶部「筛选模式选择」，判断某方向 side 是否允许开仓 */
export function isSideAllowedByModes(
  side: OpenSide,
  internalMode: GoldenSurgeDirectionMode = 'FOLLOW_FILTER',
  externalDir: ExternalFilterDirection = 'ALL'
): boolean {
  // 1. 先看顶部「筛选模式选择」限制（ALL 放行双边，LONG 仅放行多，SHORT 仅放行空）
  if (externalDir === 'LONG' && side !== 'LONG') return false;
  if (externalDir === 'SHORT' && side !== 'SHORT') return false;

  // 2. 再看内部方向设置
  if (internalMode === 'LONG_ONLY') return side === 'LONG';
  if (internalMode === 'SHORT_ONLY') return side === 'SHORT';
  // FOLLOW_FILTER 与 BOTH 在通过外部方向过滤后均允许对应方向
  return true;
}

export class GoldenSurgeTriggerEngine {
  /** 记录已触发过的 (symbol + timeframe + openTime)，防止同一根K线重复开仓 */
  private triggeredKlineKeys = new Set<string>();
  /** 正在执行中的开仓锁，防止高频行情并发重入 */
  private inflightKeys = new Set<string>();

  private buildKlineKey(symbol: string, timeframe: string, openTime: number): string {
    return `${symbol.toUpperCase()}|${timeframe.toLowerCase()}|${openTime}`;
  }

  /** 清理过期的历史 K 线触发记录，避免内存长期增长 */
  public pruneOldKeys(keepAfterMs = Date.now() - 24 * 60 * 60 * 1000): void {
    for (const key of this.triggeredKlineKeys) {
      const parts = key.split('|');
      const openTime = Number(parts[2]);
      if (Number.isFinite(openTime) && openTime < keepAfterMs) {
        this.triggeredKlineKeys.delete(key);
      }
    }
  }

  /**
   * 评估单根实时 K 线快照：
   * 多周期多选时，外部逐周期或批量调用，任一选中周期达标即触发开仓；
   * 同一币种 + 同一周期 + 同一 openTime 只触发一次；
   * 未平仓 / 已有持仓 / 风控冷却拦截时不开仓。
   */
  public async evaluateKline(
    kline: KlineSnapshot,
    config: GoldenSurgeConfig,
    ctx: GoldenSurgeRuntimeContext
  ): Promise<{ triggered: boolean; reason?: string }> {
    if (!config.enabled) return { triggered: false, reason: 'DISABLED' };
    if (!ctx.isGlobalOpenEnabled) return { triggered: false, reason: 'GLOBAL_OPEN_OFF' };

    const tf = kline.timeframe.toLowerCase();
    const enabledSet = new Set(config.timeframes.map((t) => t.toLowerCase()));
    if (!enabledSet.has(tf)) return { triggered: false, reason: 'TIMEFRAME_NOT_SELECTED' };

    const thresholdCheck = sanitizeThresholdPct(
      config.thresholdPct,
      config.minThresholdPct,
      config.maxThresholdPct
    );
    if (!thresholdCheck.valid) {
      return { triggered: false, reason: 'INVALID_THRESHOLD' };
    }
    const threshold = thresholdCheck.value;

    const changePct = calcRealtimeChangePct(kline.openPrice, kline.currentPrice);
    if (changePct === null) return { triggered: false, reason: 'INVALID_PRICE' };

    let side: OpenSide | null = null;
    if (changePct > threshold) {
      side = 'LONG';
    } else if (changePct <= -threshold) {
      side = 'SHORT';
    }
    if (!side) return { triggered: false, reason: 'BELOW_THRESHOLD' };

    const internalMode = config.directionMode ?? 'FOLLOW_FILTER';
    const externalDir = ctx.externalDirection ?? 'ALL';
    if (!isSideAllowedByModes(side, internalMode, externalDir)) {
      return { triggered: false, reason: 'DIRECTION_NOT_ALLOWED' };
    }

    const symbol = kline.symbol.toUpperCase();
    const klineKey = this.buildKlineKey(symbol, tf, kline.openTime);

    // 1. 同一币种 + 同一周期 + 同一 openTime 防重复触发
    if (this.triggeredKlineKeys.has(klineKey) || this.inflightKeys.has(klineKey)) {
      return { triggered: false, reason: 'DUPLICATE_IN_SAME_KLINE' };
    }

    // 2. 已有持仓 / 未平仓 / 冷却风控互斥
    if (ctx.hasActivePosition(symbol)) {
      return { triggered: false, reason: 'POSITION_ALREADY_EXISTS' };
    }
    if (ctx.isBlockedByRiskOrCooldown(symbol)) {
      return { triggered: false, reason: 'RISK_OR_COOLDOWN_BLOCKED' };
    }

    this.inflightKeys.add(klineKey);
    try {
      const signedPct = `${changePct >= 0 ? '+' : ''}${changePct.toFixed(2)}%`;
      const reason = `黄金涨跌幅瞬时开仓 [${tf}] 实时涨跌 ${signedPct}（阈值 ±${threshold}%）`;
      const ok = await ctx.onTriggerOpen({
        symbol,
        side,
        directionMode: internalMode,
        externalDirection: externalDir,
        timeframe: tf,
        changePct,
        thresholdPct: threshold,
        openTime: kline.openTime,
        reason,
      });
      if (ok) {
        this.triggeredKlineKeys.add(klineKey);
        return { triggered: true, reason };
      }
      return { triggered: false, reason: 'OPEN_REJECTED' };
    } finally {
      this.inflightKeys.delete(klineKey);
    }
  }
}

export { DEFAULT_TIMEFRAMES };
