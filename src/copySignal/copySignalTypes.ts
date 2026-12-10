export type CopyRunMode = 'SIMULATION' | 'LIVE';

export type ExitStrategyMode =
  | 'ASYMMETRIC_RESCUE' // 盈利跟单员 + 亏损交防爆仓（默认推荐）
  | 'STRICT_FOLLOW'     // 完全同步跟随带单员平仓
  | 'RESCUE_ONLY';      // 仅跟开仓，全程交由防爆仓接管

export type SlotControlOwner =
  | 'SCOUT_CONTROL'     // 带单员控制中（防爆仓静默）
  | 'RESCUE_TAKEOVER';  // 防爆仓已单向接管（已屏蔽带单员割肉平仓信号）

export type SlotStatus =
  | 'ACTIVE'            // 持仓活跃中
  | 'CLOSED_BY_SCOUT'   // 跟随带单员正常平仓
  | 'CLOSED_BY_RESCUE'  // 防爆仓解套或硬止损平仓
  | 'CLOSED_MANUAL'     // 用户在面板点击独立平仓
  | 'CLOSED_EXTERNALLY';// 核销发现交易所主账号实际持仓已归零

export type ScoutExchangeType = 'BINANCE' | 'OKX' | 'BINANCE_LEAD';
export type ScoutSizingMode = 'FIXED_NOTIONAL' | 'MIRROR_1_TO_1' | 'PROPORTIONAL';
export type ScoutMinNotionalPolicy = 'SKIP' | 'PAD_TO_MIN';

export interface ScoutAccountBalance {
  totalBalance: number;
  availableMargin: number;
  usedMargin: number;
}

export interface ScoutDetectedPosition {
  symbol: string;
  positionSide: 'LONG' | 'SHORT';
  positionAmt: number;
  entryPrice: number;
  markPrice: number;
  unRealizedProfit: number;
  updateTime: number;
  source?: string;
}

export interface ScoutLeadInfo {
  portfolioId: string;
  nickname?: string;
  positionShow?: boolean;
}

export interface ScoutRuntimeState {
  wsStatus: 'DISCONNECTED' | 'CONNECTING' | 'CONNECTED' | 'ERROR';
  lastHeartbeat?: number;
  errorMsg?: string;
  accountBalance?: ScoutAccountBalance;
  detectedPositions?: ScoutDetectedPosition[];
  okxProbeTrace?: string[];
  leadInfo?: ScoutLeadInfo;
}

export interface ScoutAccountConfig extends ScoutRuntimeState {
  id: string;
  name: string;                 // 侦察兵槽位名称，如：侦察兵1
  exchange?: ScoutExchangeType; // 信号源交易所：'BINANCE'（默认） | 'OKX' | 'BINANCE_LEAD'
  targetExchange?: 'ACTIVE' | 'BINANCE' | 'OKX'; // 跟随开仓目标交易所：默认跟随主平台
  apiKey: string;               // 只读 API Key
  apiSecret: string;            // 只读 Secret Key
  passphrase?: string;          // 欧易（OKX）API 必填密码（Passphrase）
  leadPortfolioId?: string;     // 币安/欧易公域带单员 ID (portfolioId / uniqueCode)
  leadTraderId?: string;        // 已绑定带单员 ID（与侦察兵槽位名解耦）
  leadTraderName?: string;      // 已绑定带单员名称（与侦察兵槽位名解耦）
  enabled: boolean;             // 单路启停开关
  remark?: string;              // 自定义备注名称，如：张三
  sizingMode?: ScoutSizingMode;               // 定仓模式：固定名义价值(默认) | 1:1等量镜像 | 按比例缩放
  sizeRatio?: number;                         // 按比例缩放倍数（如 0.5 表示跟一半，2.0 表示 2 倍）
  maxNotionalUsdt?: number;                   // 1:1 / 按比例模式下的单笔最大名义价值封顶（USDT，默认 500，防带单员重仓梭哈）
  minNotionalPolicy?: ScoutMinNotionalPolicy; // 低于交易所最小起投额时：'SKIP'跳过(默认) | 'PAD_TO_MIN'按最小额补齐
  notionalUsdt: number;         // 单笔开仓名义价值（USDT 合约总价值，免疫杠杆差异）
  maxSlippagePct: number;       // 最大允许滑点百分比，如 1.5
  onlyFirstEntryPerSymbol: boolean; // 同币种同方向仅跟首单，防连续加仓
  exitStrategy: ExitStrategyMode;
  rescueTriggerLossPct: number; // 触发防爆仓接管的浮亏阈值（负数，如 -8.0）
}

export interface GlobalCopyConfig {
  runMode: CopyRunMode;             // 默认 SIMULATION（模拟演练，绝不发实盘单且不弹IP告警）
  maxTotalMarginPct: number;        // 跟单总保证金占主账号资金上限（%），默认 30
  maxConcurrentRescues: number;     // 防爆仓同时接管上限（币种数），默认 3
  hardStopLossWhenFullPct: number;  // 接管队列满额时的硬止损线（%），默认 -12
  min24hVolumeUsdt: number;         // 最小 24H 成交额过滤（USDT），默认 20_000_000
  symbolBlacklist: string[];        // 币种黑名单，如 ['PEPEUSDT']
}

export interface VirtualPositionSlot {
  slotId: string;               // 唯一虚拟槽位 ID
  scoutId: string;              // 归属侦察兵 ID
  scoutName: string;            // 归属侦察兵名称
  sourceOrderId: string;        // 侦察兵原始成交订单号
  symbol: string;               // 交易对，如 ETHUSDT
  positionSide: 'LONG' | 'SHORT';
  entryPrice: number;           // 主账号实际（或模拟）开仓均价
  exactQty: number;             // 主账号该槽位专属精确张数（含防爆仓补仓累加）
  initialNotionalUsdt: number;  // 初始名义价值
  controlOwner: SlotControlOwner;
  status: SlotStatus;
  rescueAddCount: number;       // 防爆仓已补仓次数
  openedAt: number;
  closedAt?: number;
  closeReason?: string;
  targetExchange?: 'BINANCE' | 'OKX'; // 该虚拟槽位实际开仓所在的目标交易所
}

export interface CopyAuditLog {
  id: string;
  timestamp: number;
  scoutName: string;
  symbol: string;
  side: 'LONG' | 'SHORT';
  action: string;
  detail: string;
  level: 'INFO' | 'SUCCESS' | 'WARN' | 'ERROR';
}

export interface CopySignalPersistedState {
  globalConfig: GlobalCopyConfig;
  scouts: ScoutAccountConfig[];
  slots: VirtualPositionSlot[];
  processedSignalIds: string[];     // 防重启复开指纹账本：`${scoutId}_${symbol}_${orderId}`
  baselineIgnoredKeys: string[];    // 冷启动历史老仓位快照指纹：`${scoutId}_${symbol}_${positionSide}`
  logs: CopyAuditLog[];
}

export const DEFAULT_GLOBAL_COPY_CONFIG: GlobalCopyConfig = {
  runMode: 'SIMULATION',
  maxTotalMarginPct: 30,
  maxConcurrentRescues: 3,
  hardStopLossWhenFullPct: -12,
  min24hVolumeUsdt: 20_000_000,
  symbolBlacklist: [],
};
