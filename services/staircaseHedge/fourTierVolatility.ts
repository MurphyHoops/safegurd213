/**
 * 3. 阶梯防爆换仓循环 — 12 根 1H K 线平均振幅 4 档动态参数 & 手动固定参数模块 (Browser & Node 通用)
 * 单根 K 线振幅公式 = (high - low) / open（无杠杆小数，严禁接入杠杆倍数）。
 */

export type VolatilityTierId =
  | 'TIER_1_LOW'
  | 'TIER_2_MILD'
  | 'TIER_3_HIGH'
  | 'TIER_4_EXTREME';

export type VolatilityMode = 'AUTO_TIER' | 'FIXED_MANUAL';

export interface EditableVolatilityTier {
  tierId: 1 | 2 | 3 | 4;
  name: string;
  /** 该档位匹配的 12 根 1H K 线平均振幅下限（%，可编辑） */
  minAvgAmplitudePct: number;
  /** 该档位匹配的 12 根 1H K 线平均振幅上限（%，null 表示无上限，可编辑） */
  maxAvgAmplitudePct: number | null;
  /** 该档位原仓砍仓 & 对冲开仓的亏损步长（%，可编辑） */
  cutAndHedgeLossStepPct: number;
  /** 原仓位 B 触发倍数（相对本档步长，默认 1.8，可编辑） */
  legBTriggerMultiplier: number;
  /** 每次砍仓占初始原仓比例（0~1，可编辑） */
  cutRatioOfInitial: number;
  /** 每次开立对冲仓位占初始原仓比例（0~1，可编辑） */
  hedgeOpenRatioOfInitial: number;
  /** 原仓位 B 各轮补仓占初始原仓比例数组（0~1，可编辑，默认3轮对应节点2/4/6） */
  legBAddRatiosOfInitial: number[];
}

export interface FixedManualStepConfig {
  /** 固定步长：原仓每亏损多少 % 触发一次砍仓与对冲开仓 */
  fixedLossStepPct: number;
  /** 原仓位 B 触发倍数（默认 1.8，按固定步长 × 倍数计算） */
  fixedLegBTriggerMultiplier: number;
  /** 固定每次砍仓占初始原仓比例 */
  fixedCutRatioOfInitial: number;
  /** 固定每次对冲开仓占初始原仓比例 */
  fixedHedgeOpenRatioOfInitial: number;
  /** 固定原仓位 B 各轮补仓比例数组（4轮默认 [0.25, 0.25, 0.25, 0.25]） */
  fixedLegBAddRatiosOfInitial: number[];
}

export interface StaircaseVolatilitySettings {
  /** 当前生效模式：智能匹配（4档动态）或 手动固定参数 */
  mode: VolatilityMode;
  /** 1H 均幅统计 K 线根数（默认 12，可调） */
  lookbackBars1H: number;
  /** 4 个可自定义振幅区间与步长参数的档位 */
  tiers: EditableVolatilityTier[];
  /** 手动固定模式参数 */
  manualFixed: FixedManualStepConfig;
}

export interface VolatilityTierConfig {
  /** 档位标识 */
  id: VolatilityTierId;
  /** 档位名称 */
  label: string;
  /** 近 N 根 1H K 线平均振幅下限（无杠杆小数，如 0 表示 0%，0.021 表示 2.1%） */
  minAvgAmplitude: number;
  /** 近 N 根 1H K 线平均振幅上限（无杠杆小数，null 表示无上限） */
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
  /** 每次补入原仓位 B 的默认比例（如 0.25 表示 1/4，兼容旧配置字段） */
  legBAddRatio: number;
  /** 原仓位 B 各轮补仓占初始原仓比例数组（4轮默认 [0.25, 0.25, 0.25, 0.25]） */
  legBAddRatios?: number[];
}

export interface FourTierVolatilityConfig {
  /** 兼容字段：当 mode === 'AUTO_TIER' 时为 true，'FIXED_MANUAL' 时为 false */
  enabled: boolean;
  /** 当前生效模式：AUTO_TIER（智能匹配 4 档动态） | FIXED_MANUAL（手动固定参数） */
  mode: VolatilityMode;
  /** 1H 均幅统计 K 线根数（默认 12，可调） */
  lookbackBars1H: number;
  /** 默认回退档位（当振幅边界异常或未命中时兜底） */
  fallbackTierId: VolatilityTierId;
  /** 4 个波动档位配置列表（支持逐档修改振幅区间、亏损步长、倍数与各类比例） */
  tiers: VolatilityTierConfig[];
  /** 手动固定模式参数（切换模式时独立保留，不丢状态） */
  manualFixed: FixedManualStepConfig;
}

export const DEFAULT_FIXED_MANUAL_STEP_CONFIG: FixedManualStepConfig = {
  fixedLossStepPct: 2,
  fixedLegBTriggerMultiplier: 1.8,
  fixedCutRatioOfInitial: 0.25,
  fixedHedgeOpenRatioOfInitial: 0.25,
  fixedLegBAddRatiosOfInitial: [0.25, 0.25, 0.25, 0.25],
};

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
  mode: 'AUTO_TIER',
  lookbackBars1H: 12,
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
      legBAddRatios: [0.25, 0.25, 0.25, 0.25],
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
      legBAddRatios: [0.25, 0.25, 0.25, 0.25],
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
      legBAddRatios: [0.25, 0.25, 0.25, 0.25],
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
      legBAddRatios: [0.25, 0.25, 0.25, 0.25],
    },
  ],
  manualFixed: {
    ...DEFAULT_FIXED_MANUAL_STEP_CONFIG,
    fixedLegBAddRatiosOfInitial: [...DEFAULT_FIXED_MANUAL_STEP_CONFIG.fixedLegBAddRatiosOfInitial],
  },
};

export interface ResolvedTierThresholds {
  tier: VolatilityTierConfig;
  /** 原仓第 N 次砍仓/对冲对应的累计亏损阈值（如第1次 2%、第2次 4%、第3次 6%、第4次 8%） */
  getCutAndHedgeLossThreshold: (stepIndex: number) => number;
  /** 原仓位 B 触发开仓的亏损阈值（默认 = 砍仓步长 * legBLossMultiplier，如 2% * 1.8 = 3.6%） */
  legBTriggerLossRatio: number;
  /** 当前生效模式 */
  mode?: VolatilityMode;
}

export interface SevenNodeTierParams {
  activeTierId: VolatilityTierId;
  activeTierLabel: string;
  stepLossRatio: number;
  legBLossMultiplier: number;
  maxCutHedgeSteps: number;
  legBTriggerLossRatio: number;
  cutRatio: number;
  hedgeOpenRatio: number;
  legBAddRatio: number;
  legBAddRatios: number[];
  longNodeThresholds: number[];
  shortNodeThresholds: number[];
}

function roundRatio(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

function roundPct(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function tierIdToNum(id: VolatilityTierId): 1 | 2 | 3 | 4 {
  switch (id) {
    case 'TIER_1_LOW':
      return 1;
    case 'TIER_2_MILD':
      return 2;
    case 'TIER_3_HIGH':
      return 3;
    case 'TIER_4_EXTREME':
      return 4;
  }
}

export function normalizeLegBAddRatios(
  rawRatios: number[] | undefined,
  fallbackSingleRatio: number
): number[] {
  const safeFallback =
    Number.isFinite(fallbackSingleRatio) && fallbackSingleRatio > 0 && fallbackSingleRatio <= 1
      ? roundRatio(fallbackSingleRatio)
      : 0.25;
  const defaultFour = [safeFallback, safeFallback, safeFallback, safeFallback];
  if (!Array.isArray(rawRatios) || rawRatios.length === 0) {
    return defaultFour;
  }
  const isLegacyDefaultThree =
    rawRatios.length === 3 &&
    Math.abs(rawRatios[0] - 0.25) < 1e-9 &&
    Math.abs(rawRatios[1] - 0.25) < 1e-9 &&
    Math.abs(rawRatios[2] - 0.5) < 1e-9;
  if (isLegacyDefaultThree) {
    return [0.25, 0.25, 0.25, 0.25];
  }
  return [0, 1, 2, 3].map((idx) => {
    const val = rawRatios[idx];
    return Number.isFinite(val) && val > 0 && val <= 1
      ? roundRatio(val)
      : defaultFour[idx];
  });
}

export function formatPctClean(pct: number): string {
  return String(Number(pct.toFixed(2)));
}

export function buildTierRangeLabel(
  tierNum: 1 | 2 | 3 | 4,
  minAvgAmplitude: number,
  maxAvgAmplitude: number | null,
  inclusiveMin: boolean
): string {
  const minPct = formatPctClean(minAvgAmplitude * 100);
  if (maxAvgAmplitude === null) {
    return `第${tierNum}档（${inclusiveMin ? '≥' : '>'}${minPct}%均幅）`;
  }
  const maxPct = formatPctClean(maxAvgAmplitude * 100);
  return `第${tierNum}档（${minPct}~${maxPct}%均幅）`;
}

export function normalizeFixedManualConfig(
  raw?: Partial<FixedManualStepConfig> | null
): FixedManualStepConfig {
  const def = DEFAULT_FIXED_MANUAL_STEP_CONFIG;
  const fixedLossStepPct =
    raw && Number.isFinite(raw.fixedLossStepPct) && (raw.fixedLossStepPct as number) > 0
      ? (raw.fixedLossStepPct as number)
      : def.fixedLossStepPct;
  const fixedLegBTriggerMultiplier =
    raw &&
    Number.isFinite(raw.fixedLegBTriggerMultiplier) &&
    (raw.fixedLegBTriggerMultiplier as number) > 0
      ? (raw.fixedLegBTriggerMultiplier as number)
      : def.fixedLegBTriggerMultiplier;
  const fixedCutRatioOfInitial =
    raw &&
    Number.isFinite(raw.fixedCutRatioOfInitial) &&
    (raw.fixedCutRatioOfInitial as number) > 0 &&
    (raw.fixedCutRatioOfInitial as number) <= 1
      ? roundRatio(raw.fixedCutRatioOfInitial as number)
      : def.fixedCutRatioOfInitial;
  const fixedHedgeOpenRatioOfInitial =
    raw &&
    Number.isFinite(raw.fixedHedgeOpenRatioOfInitial) &&
    (raw.fixedHedgeOpenRatioOfInitial as number) > 0 &&
    (raw.fixedHedgeOpenRatioOfInitial as number) <= 1
      ? roundRatio(raw.fixedHedgeOpenRatioOfInitial as number)
      : def.fixedHedgeOpenRatioOfInitial;
  const fixedLegBAddRatiosOfInitial = normalizeLegBAddRatios(
    raw?.fixedLegBAddRatiosOfInitial,
    def.fixedLegBAddRatiosOfInitial[0]
  );

  return {
    fixedLossStepPct,
    fixedLegBTriggerMultiplier,
    fixedCutRatioOfInitial,
    fixedHedgeOpenRatioOfInitial,
    fixedLegBAddRatiosOfInitial,
  };
}

/**
 * 深拷贝并安全规范化用户自定义的 4 档波动与手动固定配置，缺失字段自动回退默认值。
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
    if (!found) {
      return {
        ...def,
        legBAddRatios: normalizeLegBAddRatios(def.legBAddRatios, def.legBAddRatio),
      };
    }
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
    const defRatios = def.legBAddRatios ?? [0.25, 0.25, 0.25, 0.25];
    const isUnchangedDefaultRatios =
      Array.isArray(found.legBAddRatios) &&
      ((found.legBAddRatios.length === defRatios.length &&
        found.legBAddRatios.every((v, idx) => Math.abs(v - defRatios[idx]) < 1e-9)) ||
        (found.legBAddRatios.length === 3 &&
          Math.abs(found.legBAddRatios[0] - 0.25) < 1e-9 &&
          Math.abs(found.legBAddRatios[1] - 0.25) < 1e-9 &&
          Math.abs(found.legBAddRatios[2] - 0.5) < 1e-9));
    const safeLegBRatios =
      isUnchangedDefaultRatios && Math.abs(safeLegB - def.legBAddRatio) > 1e-9
        ? normalizeLegBAddRatios(undefined, safeLegB)
        : normalizeLegBAddRatios(found.legBAddRatios, safeLegB);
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
      legBAddRatio: safeLegBRatios[0],
      legBAddRatios: safeLegBRatios,
    };
  });

  const fallbackId =
    raw?.fallbackTierId && defaultMap.has(raw.fallbackTierId)
      ? raw.fallbackTierId
      : DEFAULT_FOUR_TIER_VOLATILITY_CONFIG.fallbackTierId;

  const mode: VolatilityMode =
    raw?.mode === 'AUTO_TIER' || raw?.mode === 'FIXED_MANUAL'
      ? raw.mode
      : raw?.enabled === false
        ? 'FIXED_MANUAL'
        : DEFAULT_FOUR_TIER_VOLATILITY_CONFIG.mode;

  const lookbackBars1H =
    raw && Number.isFinite(raw.lookbackBars1H) && (raw.lookbackBars1H as number) >= 1
      ? Math.min(200, Math.floor(raw.lookbackBars1H as number))
      : DEFAULT_FOUR_TIER_VOLATILITY_CONFIG.lookbackBars1H;

  return {
    enabled: mode === 'AUTO_TIER',
    mode,
    lookbackBars1H,
    fallbackTierId: fallbackId,
    tiers,
    manualFixed: normalizeFixedManualConfig(raw?.manualFixed),
  };
}

/**
 * 导出为标准可编辑百分比视图模型（StaircaseVolatilitySettings）。
 */
export function toStaircaseVolatilitySettings(
  cfg: FourTierVolatilityConfig
): StaircaseVolatilitySettings {
  const norm = normalizeFourTierVolatilityConfig(cfg);
  return {
    mode: norm.mode,
    lookbackBars1H: norm.lookbackBars1H,
    tiers: norm.tiers.map((t) => ({
      tierId: tierIdToNum(t.id),
      name: t.label,
      minAvgAmplitudePct: roundPct(t.minAvgAmplitude * 100),
      maxAvgAmplitudePct: t.maxAvgAmplitude === null ? null : roundPct(t.maxAvgAmplitude * 100),
      cutAndHedgeLossStepPct: roundPct(t.cutAndHedgeStepLossRatio * 100),
      legBTriggerMultiplier: t.legBLossMultiplier,
      cutRatioOfInitial: t.cutRatio,
      hedgeOpenRatioOfInitial: t.hedgeOpenRatio,
      legBAddRatiosOfInitial: normalizeLegBAddRatios(t.legBAddRatios, t.legBAddRatio),
    })),
    manualFixed: normalizeFixedManualConfig(norm.manualFixed),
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
 * 根据手动固定参数生成统一的阈值计算器（不随均幅跳档）。
 */
export function resolveManualFixedThresholds(
  manualFixed: FixedManualStepConfig = DEFAULT_FIXED_MANUAL_STEP_CONFIG
): ResolvedTierThresholds {
  const safe = normalizeFixedManualConfig(manualFixed);
  const stepRatio = roundRatio(safe.fixedLossStepPct / 100);
  const legBTriggerLossRatio = stepRatio * safe.fixedLegBTriggerMultiplier;
  const bPctText = formatPctClean(legBTriggerLossRatio * 100);
  const stepPctText = formatPctClean(safe.fixedLossStepPct);

  const syntheticTier: VolatilityTierConfig = {
    id: 'TIER_1_LOW',
    label: `手动固定（步长${stepPctText}% / B触发${bPctText}%）`,
    minAvgAmplitude: 0,
    maxAvgAmplitude: null,
    inclusiveMin: true,
    inclusiveMax: true,
    cutAndHedgeStepLossRatio: stepRatio,
    legBLossMultiplier: safe.fixedLegBTriggerMultiplier,
    cutRatio: safe.fixedCutRatioOfInitial,
    hedgeOpenRatio: safe.fixedHedgeOpenRatioOfInitial,
    legBAddRatio: safe.fixedLegBAddRatiosOfInitial[0],
    legBAddRatios: [...safe.fixedLegBAddRatiosOfInitial],
  };

  return {
    tier: syntheticTier,
    mode: 'FIXED_MANUAL',
    legBTriggerLossRatio,
    getCutAndHedgeLossThreshold: (stepIndex: number) =>
      Math.max(1, stepIndex) * stepRatio,
  };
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
    mode: 'AUTO_TIER',
    legBTriggerLossRatio,
    getCutAndHedgeLossThreshold: (stepIndex: number) =>
      Math.max(1, stepIndex) * matched.cutAndHedgeStepLossRatio,
  };
}

/**
 * 按当前模式解析生效的阈值计算器：
 * - AUTO_TIER：按 1H 平均振幅匹配用户自定义的 4 档区间；
 * - FIXED_MANUAL：忽略均幅，始终按用户设置的手动固定参数执行。
 */
export function resolveActiveVolatilityThresholds(
  avgAmplitude: number,
  config: FourTierVolatilityConfig = DEFAULT_FOUR_TIER_VOLATILITY_CONFIG
): ResolvedTierThresholds {
  const norm = normalizeFourTierVolatilityConfig(config);
  if (norm.mode === 'FIXED_MANUAL') {
    return resolveManualFixedThresholds(norm.manualFixed);
  }
  return resolveVolatilityTier(avgAmplitude, norm);
}

/**
 * 将匹配的 4 档波动参数或手动固定参数映射为阶梯防爆换仓循环的对称阈值与下单比例：
 * - 砍 A & 开对冲（最多 4 轮，取消第 5 次）：1s / 2s / 3s / 4s（默认 2.0% / 4.0% / 6.0% / 8.0%）
 * - 原 B 补仓（25/25/25/25 共 4 轮）：s*m / s*m+1s / s*m+2s / s*m+3s（默认 3.6% / 5.6% / 7.6% / 9.6%）
 */
export function buildSevenNodeParamsFromTier(
  resolved: ResolvedTierThresholds
): SevenNodeTierParams {
  const s = resolved.tier.cutAndHedgeStepLossRatio;
  const m = resolved.tier.legBLossMultiplier;
  const bOffset = (m - 1) * s;
  const legBAddRatios = normalizeLegBAddRatios(
    resolved.tier.legBAddRatios,
    resolved.tier.legBAddRatio
  );

  const absNodes = [
    roundRatio(resolved.getCutAndHedgeLossThreshold(1)),
    roundRatio(resolved.legBTriggerLossRatio),
    roundRatio(resolved.getCutAndHedgeLossThreshold(2)),
    roundRatio(resolved.getCutAndHedgeLossThreshold(2) + bOffset),
    roundRatio(resolved.getCutAndHedgeLossThreshold(3)),
    roundRatio(resolved.getCutAndHedgeLossThreshold(3) + bOffset),
    roundRatio(resolved.getCutAndHedgeLossThreshold(4)),
    roundRatio(resolved.getCutAndHedgeLossThreshold(4) + bOffset),
  ];

  return {
    activeTierId: resolved.tier.id,
    activeTierLabel: resolved.tier.label,
    stepLossRatio: roundRatio(s),
    legBLossMultiplier: m,
    maxCutHedgeSteps: 4,
    legBTriggerLossRatio: roundRatio(resolved.legBTriggerLossRatio),
    cutRatio: resolved.tier.cutRatio,
    hedgeOpenRatio: resolved.tier.hedgeOpenRatio,
    legBAddRatio: legBAddRatios[0],
    legBAddRatios,
    longNodeThresholds: absNodes.map((v) => -v),
    shortNodeThresholds: absNodes.map((v) => v),
  };
}
