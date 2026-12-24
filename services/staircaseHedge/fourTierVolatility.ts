/**
 * 3. 阶梯防爆换仓循环 — 12 根 1H K 线平均振幅 4 档动态参数模块 (Browser & Node 通用)
 * 单根 K 线振幅公式 = (high - low) / open（无杠杆小数，严禁接入杠杆倍数）。
 */

export type VolatilityTierId =
  | 'TIER_1_LOW'
  | 'TIER_2_MILD'
  | 'TIER_3_HIGH'
  | 'TIER_4_EXTREME';

export interface VolatilityTierConfig {
  /** 档位标识 */
  id: VolatilityTierId;
  /** 档位名称 */
  label: string;
  /** 近 12 根 1H K 线平均振幅下限（无杠杆小数，如 0 表示 0%，0.021 表示 2.1%） */
  minAvgAmplitude: number;
  /** 近 12 根 1H K 线平均振幅上限（无杠杆小数，null 表示无上限） */
  maxAvgAmplitude: number | null;
  /** 是否包含下限边界 */
  inclusiveMin: boolean;
  /** 是否包含上限边界 */
  inclusiveMax: boolean;
  /** 原仓砍仓与对冲仓位开仓的亏损步长间隔（无杠杆小数，如 0.02 表示每亏损 2%） */
  cutAndHedgeStepLossRatio: number;
  /** 原仓位 B 开仓的亏损倍数（默认 1.8 倍，可设） */
  legBLossMultiplier: number;
  /** 每次砍仓占初始/当前基准的比例（如 0.25 表示 1/4，可设） */
  cutRatio: number;
  /** 每次开立反向对冲的比例（如 0.25 表示 1/4，可设） */
  hedgeOpenRatio: number;
  /** 每次补入原仓位 B 的比例（如 0.25 表示 1/4，可设） */
  legBAddRatio: number;
}

export interface FourTierVolatilityConfig {
  /** 是否启用 12 根 1H K 线平均振幅 4 档动态参数 */
  enabled: boolean;
  /** 默认回退档位（当振幅边界异常或未命中时兜底） */
  fallbackTierId: VolatilityTierId;
  /** 4 个波动档位配置列表（支持逐档修改振幅区间、亏损步长、倍数与各类比例） */
  tiers: VolatilityTierConfig[];
}

/**
 * 默认 4 档波动配置：
 * - 第 1 档（0 ~ 2%）：砍仓/对冲间隔 2%，原仓位 B 触发值为 2% * 1.8 = 3.6%
 * - 第 2 档（2.1% ~ 3%）：砍仓/对冲间隔 3%，原仓位 B 触发值为 3% * 1.8 = 5.4%
 * - 第 3 档（3.1% ~ 4%）：砍仓/对冲间隔 4%，原仓位 B 触发值为 4% * 1.8 = 7.2%
 * - 第 4 档（> 4%）：砍仓/对冲间隔 5%，原仓位 B 触发值为 5% * 1.8 = 9.0%
 *
 * 注：为避免 2.0%~2.1%、3.0%~3.1%、4.0%~4.1% 之间出现“夹缝未命中”，
 * 区间衔接采用连续闭/半开设计（如 0~0.02、>0.02~0.03、>0.03~0.04、>0.04），
 * 如需严格按你的小数区间匹配，可直接修改对应档位的 minAvgAmplitude / maxAvgAmplitude 与 inclusive 布尔值。
 */
export const DEFAULT_FOUR_TIER_VOLATILITY_CONFIG: FourTierVolatilityConfig = {
  enabled: true,
  fallbackTierId: 'TIER_1_LOW',
  tiers: [
    {
      id: 'TIER_1_LOW',
      label: '第1档（0~2%均幅）',
      minAvgAmplitude: 0,
      maxAvgAmplitude: 0.02,
      inclusiveMin: true,
      inclusiveMax: true,
      cutAndHedgeStepLossRatio: 0.02,
      legBLossMultiplier: 1.8,
      cutRatio: 0.25,
      hedgeOpenRatio: 0.25,
      legBAddRatio: 0.25,
    },
    {
      id: 'TIER_2_MILD',
      label: '第2档（2.1~3%均幅）',
      minAvgAmplitude: 0.02,
      maxAvgAmplitude: 0.03,
      inclusiveMin: false,
      inclusiveMax: true,
      cutAndHedgeStepLossRatio: 0.03,
      legBLossMultiplier: 1.8,
      cutRatio: 0.25,
      hedgeOpenRatio: 0.25,
      legBAddRatio: 0.25,
    },
    {
      id: 'TIER_3_HIGH',
      label: '第3档（3.1~4%均幅）',
      minAvgAmplitude: 0.03,
      maxAvgAmplitude: 0.04,
      inclusiveMin: false,
      inclusiveMax: true,
      cutAndHedgeStepLossRatio: 0.04,
      legBLossMultiplier: 1.8,
      cutRatio: 0.25,
      hedgeOpenRatio: 0.25,
      legBAddRatio: 0.25,
    },
    {
      id: 'TIER_4_EXTREME',
      label: '第4档（>4%均幅）',
      minAvgAmplitude: 0.04,
      maxAvgAmplitude: null,
      inclusiveMin: false,
      inclusiveMax: false,
      cutAndHedgeStepLossRatio: 0.05,
      legBLossMultiplier: 1.8,
      cutRatio: 0.25,
      hedgeOpenRatio: 0.25,
      legBAddRatio: 0.25,
    },
  ],
};

export interface ResolvedTierThresholds {
  tier: VolatilityTierConfig;
  /** 原仓第 N 次砍仓/对冲对应的累计亏损阈值（如第1次 2%、第2次 4%、第3次 6%） */
  getCutAndHedgeLossThreshold: (stepIndex: number) => number;
  /** 原仓位 B 触发开仓的亏损阈值（默认 = 砍仓步长 * legBLossMultiplier，如 2% * 1.8 = 3.6%） */
  legBTriggerLossRatio: number;
}

export interface SevenNodeTierParams {
  activeTierId: VolatilityTierId;
  activeTierLabel: string;
  stepLossRatio: number;
  legBTriggerLossRatio: number;
  cutRatio: number;
  hedgeOpenRatio: number;
  legBAddRatio: number;
  longNodeThresholds: number[];
  shortNodeThresholds: number[];
}

function roundRatio(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

/**
 * 深拷贝并安全规范化用户自定义的 4 档波动配置，缺失字段自动回退默认值。
 */
export function normalizeFourTierVolatilityConfig(
  raw?: Partial<FourTierVolatilityConfig> | null
): FourTierVolatilityConfig {
  const defaultMap = new Map<VolatilityTierId, VolatilityTierConfig>(
    DEFAULT_FOUR_TIER_VOLATILITY_CONFIG.tiers.map((t) => [t.id, t])
  );
  const rawTiers = Array.isArray(raw?.tiers) && raw.tiers.length > 0 ? raw.tiers : null;
  const tiers: VolatilityTierConfig[] = DEFAULT_FOUR_TIER_VOLATILITY_CONFIG.tiers.map((def) => {
    const found = rawTiers?.find((t) => t && t.id === def.id);
    if (!found) return { ...def };
    const safeMin =
      Number.isFinite(found.minAvgAmplitude) && found.minAvgAmplitude >= 0
        ? found.minAvgAmplitude
        : def.minAvgAmplitude;
    const safeMax =
      found.maxAvgAmplitude === null
        ? null
        : Number.isFinite(found.maxAvgAmplitude) && found.maxAvgAmplitude >= 0
          ? found.maxAvgAmplitude
          : def.maxAvgAmplitude;
    const safeStep =
      Number.isFinite(found.cutAndHedgeStepLossRatio) && found.cutAndHedgeStepLossRatio > 0
        ? found.cutAndHedgeStepLossRatio
        : def.cutAndHedgeStepLossRatio;
    const safeMult =
      Number.isFinite(found.legBLossMultiplier) && found.legBLossMultiplier > 0
        ? found.legBLossMultiplier
        : def.legBLossMultiplier;
    const safeCut =
      Number.isFinite(found.cutRatio) && found.cutRatio > 0 && found.cutRatio <= 1
        ? found.cutRatio
        : def.cutRatio;
    const safeHedge =
      Number.isFinite(found.hedgeOpenRatio) && found.hedgeOpenRatio > 0 && found.hedgeOpenRatio <= 1
        ? found.hedgeOpenRatio
        : def.hedgeOpenRatio;
    const safeLegB =
      Number.isFinite(found.legBAddRatio) && found.legBAddRatio > 0 && found.legBAddRatio <= 1
        ? found.legBAddRatio
        : def.legBAddRatio;
    return {
      id: def.id,
      label: typeof found.label === 'string' && found.label.trim() ? found.label.trim() : def.label,
      minAvgAmplitude: safeMin,
      maxAvgAmplitude: safeMax,
      inclusiveMin: typeof found.inclusiveMin === 'boolean' ? found.inclusiveMin : def.inclusiveMin,
      inclusiveMax: typeof found.inclusiveMax === 'boolean' ? found.inclusiveMax : def.inclusiveMax,
      cutAndHedgeStepLossRatio: safeStep,
      legBLossMultiplier: safeMult,
      cutRatio: safeCut,
      hedgeOpenRatio: safeHedge,
      legBAddRatio: safeLegB,
    };
  });

  const fallbackId =
    raw?.fallbackTierId && defaultMap.has(raw.fallbackTierId)
      ? raw.fallbackTierId
      : DEFAULT_FOUR_TIER_VOLATILITY_CONFIG.fallbackTierId;

  return {
    enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : DEFAULT_FOUR_TIER_VOLATILITY_CONFIG.enabled,
    fallbackTierId: fallbackId,
    tiers,
  };
}

/**
 * 计算近 N 根（默认 12 根）1H K 线的平均振幅（无杠杆小数，如 0.025 表示 2.5%）
 * 单根 K 线振幅 = (high - low) / open（若 open <= 0 则为 0）
 */
export function calcAvg1HKlineAmplitude(
  klines1H: Array<{ open: number; high: number; low: number }>,
  lookbackCount = 12
): number {
  if (!Array.isArray(klines1H) || klines1H.length === 0) return 0;
  const slice = klines1H.slice(-Math.max(1, lookbackCount));
  let sum = 0;
  let validCount = 0;

  for (const k of slice) {
    if (k && k.open > 0 && k.high >= k.low) {
      sum += (k.high - k.low) / k.open;
      validCount += 1;
    }
  }

  return validCount > 0 ? sum / validCount : 0;
}

/**
 * 根据 12 根 1H K 线平均振幅匹配当前所属的波动档位，并生成对应阈值计算器
 */
export function resolveVolatilityTier(
  avgAmplitude: number,
  config: FourTierVolatilityConfig = DEFAULT_FOUR_TIER_VOLATILITY_CONFIG
): ResolvedTierThresholds {
  const safeAvg = Number.isFinite(avgAmplitude) && avgAmplitude >= 0 ? avgAmplitude : 0;
  const matched =
    config.tiers.find((t) => {
      const minOk = t.inclusiveMin
        ? safeAvg >= t.minAvgAmplitude
        : safeAvg > t.minAvgAmplitude;
      if (!minOk) return false;

      if (t.maxAvgAmplitude === null) return true;
      return t.inclusiveMax
        ? safeAvg <= t.maxAvgAmplitude
        : safeAvg < t.maxAvgAmplitude;
    }) ??
    config.tiers.find((t) => t.id === config.fallbackTierId) ??
    config.tiers[0];

  const legBTriggerLossRatio =
    matched.cutAndHedgeStepLossRatio * matched.legBLossMultiplier;

  return {
    tier: matched,
    legBTriggerLossRatio,
    getCutAndHedgeLossThreshold: (stepIndex: number) =>
      Math.max(1, stepIndex) * matched.cutAndHedgeStepLossRatio,
  };
}

/**
 * 将匹配的 4 档波动参数映射为 7 节点阶梯防爆换仓循环的对称阈值与下单比例：
 * - 节点 1/3/5/7（砍 A & 开对冲）：1s / 2s / 3s / 4s（即 getCutAndHedgeLossThreshold(1..4)）
 * - 节点 2（原 B 开仓）：s * multiplier（即 legBTriggerLossRatio，默认 1.8s -> 3.6%/5.4%/7.2%/9.0%）
 * - 节点 4（补原 B）：2s + (multiplier - 1) * s
 * - 节点 6（补原 B）：3s + (multiplier - 1) * s
 */
export function buildSevenNodeParamsFromTier(
  resolved: ResolvedTierThresholds
): SevenNodeTierParams {
  const s = resolved.tier.cutAndHedgeStepLossRatio;
  const m = resolved.tier.legBLossMultiplier;
  const bOffset = (m - 1) * s;

  const absNodes = [
    roundRatio(resolved.getCutAndHedgeLossThreshold(1)),
    roundRatio(resolved.legBTriggerLossRatio),
    roundRatio(resolved.getCutAndHedgeLossThreshold(2)),
    roundRatio(resolved.getCutAndHedgeLossThreshold(2) + bOffset),
    roundRatio(resolved.getCutAndHedgeLossThreshold(3)),
    roundRatio(resolved.getCutAndHedgeLossThreshold(3) + bOffset),
    roundRatio(resolved.getCutAndHedgeLossThreshold(4)),
  ];

  return {
    activeTierId: resolved.tier.id,
    activeTierLabel: resolved.tier.label,
    stepLossRatio: roundRatio(s),
    legBTriggerLossRatio: roundRatio(resolved.legBTriggerLossRatio),
    cutRatio: resolved.tier.cutRatio,
    hedgeOpenRatio: resolved.tier.hedgeOpenRatio,
    legBAddRatio: resolved.tier.legBAddRatio,
    longNodeThresholds: absNodes.map((v) => -v),
    shortNodeThresholds: absNodes.map((v) => v),
  };
}
