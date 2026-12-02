export type List1SelectionMode = 'AUTO' | 'FIXED' | 'FOLDED';

export type FoldedZoneType = 'BOTTOM' | 'TOP' | 'SIDEWAYS';

export type FoldedAutoFeedTargetZone = 'AUTO_CLASSIFY' | FoldedZoneType;

export type FoldedZoneTab = FoldedZoneType | 'ALL';

export type FoldedSignalDirection = 'LONG' | 'SHORT' | null;

export type FoldedLookbackWindow = '24H' | '7D' | '30D';

export interface FoldedZoneFilterConfig {
    // 流动性底线
    minVolume24hM: number; // 24H 成交额下限 (百万 USDT M，0 表示不限，默认 10)
    minVolumeChangePct: number | null; // 可选：24H 成交额/量能变化门槛 (%)，null 表示不限

    // 极值窗口与涨跌幅/振幅区间
    lookbackWindow: FoldedLookbackWindow; // 极值回溯窗口 ('24H' | '7D' | '30D'，默认 '30D')

    // 抄底区 (BOTTOM): 最低点 -> 当前价格 涨幅区间 (%)
    bottomGainMinPct: number; // 默认 0
    bottomGainMaxPct: number; // 默认 12

    // 抄顶区 (TOP): 最高点 -> 当前价格 涨跌幅区间 (%)
    topChangeMinPct: number; // 默认 -15
    topChangeMaxPct: number; // 默认 0

    // 横盘区 (SIDEWAYS): 阶段高低点振幅上限 (%)
    sidewaysMaxRangePct: number; // 默认 10
}

export interface FoldedZoneEntry {
    symbol: string; // 标准化币安永续代码，如 BTCUSDT
    zone: FoldedZoneType;
    enteredAt: number; // 入池时间戳 (ms)
    updatedAt: number; // 最近巡检更新时间戳 (ms)
    enteredPrice: number; // 入池基准价
    rollingExtremePrice: number; // 滚动极值 (抄底记录低点, 抄顶记录高点, 横盘记录中枢价)
    boxHigh?: number; // 横盘箱体上沿
    boxLow?: number; // 横盘箱体下沿
    signalReady: boolean; // 是否已出现有效可联动拐点信号
    signalDirection: FoldedSignalDirection; // 拐点方向 ('LONG' | 'SHORT' | null)
    signalReason?: string; // 拐点触发说明
    signalTriggeredAt?: number; // 拐点首次触发时间戳
    manualPushedToList2?: boolean; // 是否手动推入列表 2
    source: 'AUTO_FEED' | 'MANUAL'; // 入池来源
    lastPrice?: number;
    change24h?: number;
    volume24hM?: number; // 24H 成交额 (百万 USDT)
    amplitudePct?: number; // 区间振幅/收敛度 (%)
    quantilePct?: number; // 阶段价格分位 (0~100%)
    openedPositionAt?: number; // 若触发过开仓，记录开仓时间戳
}

export interface FoldedZoneRulesConfig {
    maxCapacityPerZone: number; // 单区默认容量上限 (默认 40)
    expireHours: number; // 入池超期未企稳淘汰小时数 (默认 36)
    feedCooldownHours: number; // 手动移出或超期/破位淘汰后的自动喂回冷却小时数 (默认 4)
    minPushLiquidityM: number; // 推送列表2 / 开仓前最低流动性底线 (百万 USDT, 默认 5)
    autoRemoveOnClose: boolean; // 触发开仓完成一轮平仓后自动移出 (默认 false)

    // 🟢 抄底区规则
    bottomMaxQuantilePct: number; // 阶段低位分位上限 % (默认 28)
    bottomMinDrawdownFromHighPct: number; // 距阶段高点最小回撤 % (默认 15)
    bottomMaxDrop24hPct: number; // 24H 跌幅收敛门槛 % (如 <= 8 即跌幅不再大于 8%，默认 8)
    bottomBreakoutInvalidatePct: number; // 恶性破位/脱离观察带作废阈值 % (默认 12)

    // 🔴 抄顶区规则
    topMinQuantilePct: number; // 阶段高位分位下限 % (默认 72)
    topMinGainFromLowPct: number; // 距阶段低点最小涨幅 % (默认 20)
    topMinBiasEmaPct: number; // 相对 EMA20 正乖离阈值 % (默认 6)
    topBreakoutInvalidatePct: number; // 极端拉飞脱离观察带作废阈值 % (默认 12)

    // 🟡 横盘区规则
    sidewaysLookbackBars: number; // 横盘考察 K 线根数 (1H, 默认 24)
    sidewaysMaxAmplitudePct: number; // 振幅压缩上限 % (默认 6.5)
    sidewaysMaxEmaSpreadPct: number; // EMA10/20/30 均线粘合度上限 % (默认 1.5)
    sidewaysBreakoutVolMult: number; // 破局放量倍数 (默认 1.5)
    sidewaysBreakoutInvalidPct: number; // 未确认大幅脱离观察箱体作废阈值 % (默认 10)
}

export interface FoldedZonesState {
    autoFeedEnabled: boolean; // 兼容旧字段：后台巡检总开关
    autoFeedFromCustomFilter: boolean; // 在「折叠区选币」模式下，按个性化筛选规则自动筛币并喂向指定区 (默认 true)
    autoFeedTargetZone: FoldedAutoFeedTargetZone; // 自动投喂目标区 ('AUTO_CLASSIFY' | 'BOTTOM' | 'TOP' | 'SIDEWAYS')
    hideFedInScreener: boolean; // 控制下方「市场初筛」列表是否隐藏已投喂币种 (默认 false)
    feedCooldowns: Record<string, number>; // symbol -> 冷却截止时间戳 (ms)
    pushToList2Zones: Record<FoldedZoneType, boolean>; // 支持任意单选/多选/全不选推列表 2
    activeZoneTab: FoldedZoneTab; // 当前激活的折叠子区页签
    pools: Record<FoldedZoneType, FoldedZoneEntry[]>;
    zoneRulesConfig: FoldedZoneRulesConfig;
    zoneFilterConfigs: Record<FoldedZoneType, FoldedZoneFilterConfig>; // 三区各自独立持久化的位置与流动性筛选配置
    lastFeedRunAt: number;
    lastFeedSummary: string;
}

export const DEFAULT_FOLDED_ZONE_FILTERS: Record<FoldedZoneType, FoldedZoneFilterConfig> = {
    BOTTOM: {
        minVolume24hM: 10,
        minVolumeChangePct: null,
        lookbackWindow: '30D',
        bottomGainMinPct: 0,
        bottomGainMaxPct: 12,
        topChangeMinPct: -15,
        topChangeMaxPct: 0,
        sidewaysMaxRangePct: 10,
    },
    TOP: {
        minVolume24hM: 10,
        minVolumeChangePct: null,
        lookbackWindow: '30D',
        bottomGainMinPct: 0,
        bottomGainMaxPct: 12,
        topChangeMinPct: -15,
        topChangeMaxPct: 0,
        sidewaysMaxRangePct: 10,
    },
    SIDEWAYS: {
        minVolume24hM: 10,
        minVolumeChangePct: null,
        lookbackWindow: '30D',
        bottomGainMinPct: 0,
        bottomGainMaxPct: 12,
        topChangeMinPct: -15,
        topChangeMaxPct: 0,
        sidewaysMaxRangePct: 10,
    },
};

export const DEFAULT_FOLDED_ZONE_RULES: FoldedZoneRulesConfig = {
    maxCapacityPerZone: 40,
    expireHours: 36,
    feedCooldownHours: 4,
    minPushLiquidityM: 5,
    autoRemoveOnClose: false,

    bottomMaxQuantilePct: 28,
    bottomMinDrawdownFromHighPct: 15,
    bottomMaxDrop24hPct: 8,
    bottomBreakoutInvalidatePct: 12,

    topMinQuantilePct: 72,
    topMinGainFromLowPct: 20,
    topMinBiasEmaPct: 6,
    topBreakoutInvalidatePct: 12,

    sidewaysLookbackBars: 24,
    sidewaysMaxAmplitudePct: 6.5,
    sidewaysMaxEmaSpreadPct: 1.5,
    sidewaysBreakoutVolMult: 1.5,
    sidewaysBreakoutInvalidPct: 10,
};

export const DEFAULT_FOLDED_ZONES_STATE: FoldedZonesState = {
    autoFeedEnabled: true,
    autoFeedFromCustomFilter: true,
    autoFeedTargetZone: 'AUTO_CLASSIFY',
    hideFedInScreener: false,
    feedCooldowns: {},
    pushToList2Zones: {
        BOTTOM: true,
        TOP: false,
        SIDEWAYS: true,
    },
    activeZoneTab: 'ALL',
    pools: {
        BOTTOM: [],
        TOP: [],
        SIDEWAYS: [],
    },
    zoneRulesConfig: { ...DEFAULT_FOLDED_ZONE_RULES },
    zoneFilterConfigs: {
        BOTTOM: { ...DEFAULT_FOLDED_ZONE_FILTERS.BOTTOM },
        TOP: { ...DEFAULT_FOLDED_ZONE_FILTERS.TOP },
        SIDEWAYS: { ...DEFAULT_FOLDED_ZONE_FILTERS.SIDEWAYS },
    },
    lastFeedRunAt: 0,
    lastFeedSummary: '等待个性化筛币与巡检...',
};

export const FOLDED_ZONE_META: Record<
    FoldedZoneType,
    { label: string; shortLabel: string; emoji: string; accentClass: string; desc: string }
> = {
    BOTTOM: {
        label: '抄底区',
        shortLabel: '底',
        emoji: '🟢',
        accentClass: 'emerald',
        desc: '阶段低位且跌幅收敛，等待止跌回升拐点',
    },
    TOP: {
        label: '抄顶区',
        shortLabel: '顶',
        emoji: '🔴',
        accentClass: 'rose',
        desc: '阶段高位且正乖离偏大，等待滞涨回落拐点',
    },
    SIDEWAYS: {
        label: '横盘区',
        shortLabel: '横',
        emoji: '🟡',
        accentClass: 'amber',
        desc: '多周期振幅压缩均线粘合，等待放量破局拐点',
    },
};
