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
export type LockedScoutExchange = 'BINANCE' | 'OKX';
export type SameSymbolMultiTraderMode = 'ALL_INDEPENDENT' | 'FIRST_ONLY';
export type ScoutCooperationMode =
  | 'SINGLE_TRADER_MULTI_SCOUT'
  | 'MULTI_TRADER_SINGLE_SCOUT';
export type FollowTargetStatus = 'ACTIVE' | 'PAUSED' | 'DRAINING_CLOSE_ONLY';
export type PrivateFollowVerifyStatus =
  | 'UNVERIFIED'
  | 'NEEDS_INVITE_CODE'
  | 'VERIFYING'
  | 'VERIFIED_FOLLOWING'
  | 'NOT_EFFECTIVE'
  | 'CANNOT_AUTO_VERIFY';

export interface PrivateFollowVerifyResult {
  status: Exclude<PrivateFollowVerifyStatus, 'UNVERIFIED' | 'VERIFYING'>;
  headline: string;
  message: string;
  checkedAt: number;
  details?: {
    exchange: LockedScoutExchange;
    traderId: string;
    hasInviteCode: boolean;
    portfolioType?: string;
    positionShow?: boolean;
    copyWalletUsdt?: number | null;
    fapiAvailUsdt?: number | null;
    matchedBy?: string;
    activePositionCount?: number;
    followedLeadsCount?: number;
    okxSeenIp?: string | null;
    expectedEgressIp?: string | null;
  };
}

export type ScoutSizingMode = 'FIXED_NOTIONAL' | 'MIRROR_1_TO_1' | 'PROPORTIONAL';
export type ScoutMinNotionalPolicy = 'SKIP' | 'PAD_TO_MIN';

export interface FollowTargetConfig {
  targetId: string;
  traderId: string;
  nickname: string;
  exchange: LockedScoutExchange;
  connectionMode: 'PUBLIC_DIRECT' | 'HIDDEN_API';
  isPositionPublic: boolean;
  status: FollowTargetStatus;
  addedAt: number;
  updatedAt?: number;
  drainedReason?: string;
  roi30d?: number;
  winRate?: number;
  maxDrawdown?: number;
  scoutScore?: number;
  apiKey?: string;
  apiSecret?: string;
  passphrase?: string;
  isPrivate?: boolean;
  inviteCode?: string;
  privateDetectReason?: string;
  privateVerifyStatus?: PrivateFollowVerifyStatus;
  privateVerifyMessage?: string;
  privateVerifiedAt?: number;
  privateVerifyMatchedBy?: string;
}

export interface ArchivedFollowTargetRecord {
  archiveId: string;
  targetId: string;
  traderId: string;
  nickname: string;
  exchange: LockedScoutExchange;
  addedAt: number;
  archivedAt: number;
  reason: 'SWITCHED' | 'CLEARED_PLATFORM' | 'STOPPED' | 'DRAINED_COMPLETE';
  finalNote?: string;
}

export interface ScoutAccountBalance {
  totalBalance: number;
  availableMargin: number;
  usedMargin: number;
  fundingBalance?: number;
  balanceError?: string;
  balanceUpdatedAt?: number;
}

export interface ScoutDetectedPosition {
  symbol: string;
  instId?: string;
  positionSide: 'LONG' | 'SHORT';
  positionAmt: number;
  contracts?: number;
  entryPrice: number;
  markPrice: number;
  unRealizedProfit: number;
  leverage?: number;
  marginMode?: 'CROSS' | 'ISOLATED';
  marginUsdt?: number;
  notionalUsdt?: number;
  liquidationPrice?: number;
  openTime?: number;
  updateTime: number;
  source?: string;
  isHistorical?: boolean;
  isPrivacyMasked?: boolean;
  plaintextRestoredFrom?: string;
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
  lastProbeAt?: number;
  lastProbeChannel?: string;
  leadInfo?: ScoutLeadInfo;
}

export interface ScoutAccountConfig extends ScoutRuntimeState {
  id: string;
  name: string;                 // 侦察兵槽位名称，如：侦察兵1
  exchange?: ScoutExchangeType; // 信号源交易所：'BINANCE'（默认） | 'OKX' | 'BINANCE_LEAD'
  lockedExchange?: LockedScoutExchange | null; // 锁定跟单平台，由首个绑定带单员或平台选择确定
  sameSymbolMultiTraderMode?: SameSymbolMultiTraderMode; // 同币种多带单策略，默认 ALL_INDEPENDENT
  followTargets?: FollowTargetConfig[]; // 同平台多带单员配置列表
  archivedFollowTargets?: ArchivedFollowTargetRecord[]; // 切出/停用的历史带单归档记录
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
  scoutCooperationMode?: ScoutCooperationMode; // 主账号多侦察兵协同模式（单选）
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
  scoutRemark?: string;         // 归属侦察兵备注（随动同步）
  traderId?: string;            // 触发该子仓位的带单员 ID
  traderNickname?: string;      // 触发该子仓位的带单员昵称
  exchange?: LockedScoutExchange; // 带单员来源交易所
  lotId?: string;               // 独立开平仓子仓位批次号
  isolationKey?: string;        // 隔离键：`${scoutId}::${exchange}::${traderId}::${symbol}`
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
  runMode?: CopyRunMode;              // 该槽位归属运行模式（LIVE / SIMULATION）
  manualOpen?: boolean;               // 是否通过 3 区「手动开仓」建立
  followCloseOnManual?: boolean;      // 手动开仓后是否默认自动跟随带单员平仓（默认 true）
  manualQtyMode?: 'NORMAL' | 'CUSTOM_USDT' | 'CUSTOM_QTY';
}

export interface CopyAuditLog {
  id: string;
  timestamp: number;
  scoutId?: string;
  scoutName: string;
  scoutRemark?: string;
  traderId?: string;
  traderNickname?: string;
  lotId?: string;
  isolationKey?: string;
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
  scoutCooperationMode: 'SINGLE_TRADER_MULTI_SCOUT',
  maxTotalMarginPct: 30,
  maxConcurrentRescues: 3,
  hardStopLossWhenFullPct: -12,
  min24hVolumeUsdt: 20_000_000,
  symbolBlacklist: [],
};

export const SCOUT_TARGET_COMPOSITE_SEP = '__TRG__';

export function encodeCompositeScoutTargetId(parentScoutId: string, traderId: string): string {
  const cleanScoutId = String(parentScoutId || '').trim();
  const cleanTraderId = String(traderId || '').trim();
  if (!cleanTraderId) return cleanScoutId;
  return `${cleanScoutId}${SCOUT_TARGET_COMPOSITE_SEP}${cleanTraderId}`;
}

export function parseScoutTargetKey(rawScoutId?: string | null): {
  parentScoutId: string;
  targetTraderId?: string;
  isComposite: boolean;
} {
  const raw = String(rawScoutId || '').trim();
  if (!raw) return { parentScoutId: '', isComposite: false };
  const idx = raw.indexOf(SCOUT_TARGET_COMPOSITE_SEP);
  if (idx < 0) return { parentScoutId: raw, isComposite: false };
  const parentScoutId = raw.slice(0, idx).trim();
  const targetTraderId = raw.slice(idx + SCOUT_TARGET_COMPOSITE_SEP.length).trim();
  return {
    parentScoutId: parentScoutId || raw,
    targetTraderId: targetTraderId || undefined,
    isComposite: Boolean(targetTraderId),
  };
}

export function normalizeScoutSourceExchange(exchange?: string | null): LockedScoutExchange {
  return String(exchange || '').toUpperCase() === 'OKX' ? 'OKX' : 'BINANCE';
}

export function getEffectiveSameSymbolMode(mode?: string | null): SameSymbolMultiTraderMode {
  return mode === 'FIRST_ONLY' ? 'FIRST_ONLY' : 'ALL_INDEPENDENT';
}

export function getEffectiveScoutCooperationMode(
  mode?: string | null
): ScoutCooperationMode {
  return mode === 'MULTI_TRADER_SINGLE_SCOUT'
    ? 'MULTI_TRADER_SINGLE_SCOUT'
    : 'SINGLE_TRADER_MULTI_SCOUT';
}

export function getScoutActiveFollowTargetCount(
  scout: Partial<ScoutAccountConfig>,
  extra?: {
    followTargets?: FollowTargetConfig[];
    boundTrader?: {
      traderId?: string;
      nickname?: string;
      exchange?: 'BINANCE' | 'OKX';
      isPositionPublic?: boolean;
      boundAt?: number;
    };
  } | null
): number {
  const targets = normalizeFollowTargets(
    {
      ...scout,
      followTargets:
        Array.isArray(scout.followTargets) && scout.followTargets.length > 0
          ? scout.followTargets
          : extra?.followTargets,
    },
    extra?.boundTrader
  );
  return targets.filter(
    (t) => t.status === 'ACTIVE' || t.status === 'DRAINING_CLOSE_ONLY'
  ).length;
}

export function resolveLockedMultiTraderScout<
  T extends Partial<ScoutAccountConfig> & { id: string }
>(
  scouts: T[],
  extrasMap?: Record<
    string,
    {
      followTargets?: FollowTargetConfig[];
      boundTrader?: {
        traderId?: string;
        nickname?: string;
        exchange?: 'BINANCE' | 'OKX';
        isPositionPublic?: boolean;
        boundAt?: number;
      };
    }
  > | null
): {
  lockedScout: T | null;
  lockedScoutId: string | null;
  lockedScoutTargetCount: number;
  multiTraderScouts: Array<{ scout: T; targetCount: number }>;
  scoutTargetCounts: Record<string, number>;
} {
  const multiTraderScouts: Array<{ scout: T; targetCount: number }> = [];
  const scoutTargetCounts: Record<string, number> = {};
  for (const scout of scouts) {
    if (!scout?.id) continue;
    const extra = extrasMap ? extrasMap[scout.id] : undefined;
    const count = getScoutActiveFollowTargetCount(scout, extra);
    scoutTargetCounts[scout.id] = count;
    if (count >= 2) {
      multiTraderScouts.push({ scout, targetCount: count });
    }
  }
  const first = multiTraderScouts[0] || null;
  return {
    lockedScout: first ? first.scout : null,
    lockedScoutId: first ? first.scout.id : null,
    lockedScoutTargetCount: first ? first.targetCount : 0,
    multiTraderScouts,
    scoutTargetCounts,
  };
}

export function buildScoutSymbolIsolationKey(
  scoutId: string,
  exchange: string,
  traderId: string,
  symbol: string
): string {
  const cleanScout = parseScoutTargetKey(scoutId).parentScoutId || 'UNKNOWN';
  const cleanExchange = normalizeScoutSourceExchange(exchange);
  const cleanTrader = String(traderId || 'DEFAULT').trim() || 'DEFAULT';
  const cleanSymbol = String(symbol || '').trim().toUpperCase();
  return `${cleanScout}::${cleanExchange}::${cleanTrader}::${cleanSymbol}`;
}

export function generateCopyLotId(prefix = 'LOT'): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
}

export function normalizeFollowTargets(
  scout?: Partial<ScoutAccountConfig> | null,
  boundTrader?: {
    traderId?: string;
    nickname?: string;
    exchange?: 'BINANCE' | 'OKX';
    isPositionPublic?: boolean;
    roi30d?: number;
    winRate?: number;
    maxDrawdown?: number;
    scoutScore?: number;
    boundAt?: number;
  } | null
): FollowTargetConfig[] {
  const rawTargets = Array.isArray(scout?.followTargets) ? scout!.followTargets : [];
  const seen = new Set<string>();
  const normalized: FollowTargetConfig[] = [];

  for (const item of rawTargets) {
    if (!item) continue;
    const traderId = String(item.traderId || '').trim();
    if (!traderId || seen.has(traderId)) continue;
    seen.add(traderId);
    const ex: LockedScoutExchange =
      item.exchange === 'OKX'
        ? 'OKX'
        : item.exchange === 'BINANCE'
        ? 'BINANCE'
        : normalizeScoutSourceExchange(scout?.lockedExchange || scout?.exchange);
    const status: FollowTargetStatus =
      item.status === 'PAUSED' || item.status === 'DRAINING_CLOSE_ONLY'
        ? item.status
        : 'ACTIVE';
    normalized.push({
      targetId: String(item.targetId || `TRG_${traderId}`),
      traderId,
      nickname: String(item.nickname || '').trim() || traderId,
      exchange: ex,
      connectionMode:
        item.connectionMode === 'HIDDEN_API' || item.isPositionPublic === false
          ? 'HIDDEN_API'
          : 'PUBLIC_DIRECT',
      isPositionPublic: item.isPositionPublic !== false,
      status,
      addedAt: typeof item.addedAt === 'number' && Number.isFinite(item.addedAt) ? item.addedAt : Date.now(),
      updatedAt: item.updatedAt,
      drainedReason: item.drainedReason,
      roi30d: item.roi30d,
      winRate: item.winRate,
      maxDrawdown: item.maxDrawdown,
      scoutScore: item.scoutScore,
      apiKey: item.apiKey,
      apiSecret: item.apiSecret,
      passphrase: item.passphrase,
      isPrivate:
        typeof item.isPrivate === 'boolean'
          ? item.isPrivate
          : Boolean(String(item.inviteCode || '').trim() || item.privateDetectReason),
      inviteCode: item.inviteCode ? String(item.inviteCode).trim() : undefined,
      privateDetectReason: item.privateDetectReason
        ? String(item.privateDetectReason).trim()
        : undefined,
    });
  }

  if (normalized.length > 0) {
    return normalized;
  }

  const legacyTraderId = String(
    boundTrader?.traderId || scout?.leadTraderId || scout?.leadPortfolioId || ''
  ).trim();
  if (!legacyTraderId) return [];

  const legacyEx: LockedScoutExchange = boundTrader?.exchange
    ? normalizeScoutSourceExchange(boundTrader.exchange)
    : normalizeScoutSourceExchange(scout?.lockedExchange || scout?.exchange);
  const hasApi = Boolean(String(scout?.apiKey || '').trim() && String(scout?.apiSecret || '').trim());
  const isPublic = boundTrader?.isPositionPublic ?? (scout?.leadInfo?.positionShow !== false && !hasApi);
  return [
    {
      targetId: `TRG_${legacyTraderId}`,
      traderId: legacyTraderId,
      nickname:
        String(boundTrader?.nickname || scout?.leadTraderName || scout?.leadInfo?.nickname || '').trim() ||
        legacyTraderId,
      exchange: legacyEx,
      connectionMode: !isPublic && hasApi ? 'HIDDEN_API' : 'PUBLIC_DIRECT',
      isPositionPublic: isPublic,
      status: 'ACTIVE',
      addedAt: boundTrader?.boundAt || Date.now(),
      roi30d: boundTrader?.roi30d,
      winRate: boundTrader?.winRate,
      maxDrawdown: boundTrader?.maxDrawdown,
      scoutScore: boundTrader?.scoutScore,
    },
  ];
}

export function resolveScoutLockedExchange(
  scout?: Partial<ScoutAccountConfig> | null,
  boundTrader?: { traderId?: string; exchange?: 'BINANCE' | 'OKX' } | null
): LockedScoutExchange | null {
  if (scout?.lockedExchange === 'OKX' || scout?.lockedExchange === 'BINANCE') {
    return scout.lockedExchange;
  }
  const targets = normalizeFollowTargets(scout, boundTrader);
  const activeOrDraining = targets.find((t) => t.status === 'ACTIVE' || t.status === 'DRAINING_CLOSE_ONLY') || targets[0];
  if (activeOrDraining) {
    return activeOrDraining.exchange;
  }
  if (boundTrader?.exchange === 'OKX' || boundTrader?.exchange === 'BINANCE') {
    return boundTrader.exchange;
  }
  const hasPortfolio = Boolean(String(scout?.leadPortfolioId || scout?.leadTraderId || '').trim());
  if (hasPortfolio) {
    return normalizeScoutSourceExchange(scout?.exchange);
  }
  return null;
}

export interface ScoutRemarkMapEntry {
  id: string;
  name: string;
  remark: string;
}

export function normalizeScoutRemark(remark?: string | null): string {
  return String(remark ?? '').trim();
}

export function buildScoutRemarkMap(
  scouts: Array<Pick<ScoutAccountConfig, 'id' | 'name' | 'remark'>>
): Record<string, ScoutRemarkMapEntry> {
  const map: Record<string, ScoutRemarkMapEntry> = {};
  for (const scout of scouts) {
    if (!scout?.id) continue;
    map[scout.id] = {
      id: scout.id,
      name: String(scout.name || '').trim(),
      remark: normalizeScoutRemark(scout.remark),
    };
  }
  return map;
}

export function formatScoutDisplayLabel(
  scout?: { name?: string | null; remark?: string | null } | null,
  fallbackName = '未命名侦察兵'
): string {
  const code = String(scout?.name || '').trim() || fallbackName;
  const remark = normalizeScoutRemark(scout?.remark);
  if (remark && remark !== code) {
    return `${remark} · ${code}`;
  }
  return code;
}

export function resolveScoutDisplayById(
  scouts: Array<Pick<ScoutAccountConfig, 'id' | 'name' | 'remark'>>,
  scoutId?: string | null,
  fallbackName?: string | null,
  fallbackRemark?: string | null,
  allowNameFallback = false
): { id?: string; name: string; remark: string; label: string } {
  const cleanId = parseScoutTargetKey(scoutId).parentScoutId || String(scoutId || '').trim();
  const cleanFallbackName = String(fallbackName || '').trim();
  let matched: Pick<ScoutAccountConfig, 'id' | 'name' | 'remark'> | undefined;

  if (cleanId) {
    matched = scouts.find((s) => s.id === cleanId);
  }
  if (!matched && allowNameFallback && cleanFallbackName && cleanFallbackName !== 'SYSTEM') {
    const nameMatches = scouts.filter((s) => String(s.name || '').trim() === cleanFallbackName);
    if (nameMatches.length === 1) {
      matched = nameMatches[0];
    }
  }

  if (matched) {
    const name = String(matched.name || '').trim() || cleanFallbackName;
    const remark = normalizeScoutRemark(matched.remark);
    return {
      id: matched.id,
      name,
      remark,
      label: formatScoutDisplayLabel({ name, remark }, cleanFallbackName || '未命名侦察兵'),
    };
  }

  const remark = normalizeScoutRemark(fallbackRemark);
  return {
    id: cleanId || undefined,
    name: cleanFallbackName,
    remark,
    label: formatScoutDisplayLabel(
      { name: cleanFallbackName, remark },
      cleanFallbackName || 'SYSTEM'
    ),
  };
}

export interface ParsedLeadInviteInput {
  rawInput: string;
  cleanInviteCode: string;
  extractedTraderId?: string;
  extractedExchange?: LockedScoutExchange;
  looksLikeInviteLink: boolean;
  detectedPrivate: boolean;
  detectReason?: string;
}

/**
 * 解析带单员私域邀请码 / 邀请链接，自动提取交易所、带单员 ID、邀请码及私域特征
 */
export function parseLeadInviteInput(raw: string): ParsedLeadInviteInput {
  const rawInput = String(raw || '').trim();
  if (!rawInput) {
    return {
      rawInput: '',
      cleanInviteCode: '',
      looksLikeInviteLink: false,
      detectedPrivate: false,
    };
  }

  const looksLikeUrl =
    /^https?:\/\//i.test(rawInput) ||
    /(?:binance\.com|okx\.com|lead-details|copy-trading|portfolioId=|uniqueCode=|inviteCode=|invitationCode=|invite=)/i.test(
      rawInput
    );

  let parsedUrl: URL | null = null;
  if (looksLikeUrl) {
    try {
      parsedUrl = new URL(/^https?:\/\//i.test(rawInput) ? rawInput : `https://${rawInput}`);
    } catch {
      parsedUrl = null;
    }
  }

  const host = parsedUrl?.hostname.toLowerCase() || '';
  let extractedExchange: LockedScoutExchange | undefined;
  if (host.includes('binance') || /lead-details|portfolioId/i.test(rawInput)) {
    extractedExchange = 'BINANCE';
  } else if (host.includes('okx') || /copy-trading\/(?:account|private|trader)|uniqueCode/i.test(rawInput)) {
    extractedExchange = 'OKX';
  }

  let extractedTraderId: string | undefined;
  if (looksLikeUrl) {
    const bnParam =
      parsedUrl?.searchParams.get('portfolioId') ||
      parsedUrl?.searchParams.get('leadPortfolioId') ||
      '';
    const bnMatch =
      rawInput.match(/\/lead-details\/(\d{6,24})/i) ||
      rawInput.match(/[?&](?:leadPortfolioId|portfolioId)=(\d{6,24})/i);
    const bnId = /^\d{6,24}$/.test(bnParam) ? bnParam : bnMatch?.[1] || '';

    const okxParam = parsedUrl?.searchParams.get('uniqueCode') || '';
    const okxMatch =
      rawInput.match(/\/copy-trading\/(?:account|private|trader)\/([0-9a-zA-Z_-]{6,64})/i) ||
      rawInput.match(/[?&]uniqueCode=([0-9a-zA-Z_-]{6,64})/i);
    const okxId = /^[0-9a-zA-Z_-]{6,64}$/.test(okxParam) ? okxParam : okxMatch?.[1] || '';

    if (bnId && (!okxId || extractedExchange === 'BINANCE')) {
      extractedTraderId = bnId;
      extractedExchange = 'BINANCE';
    } else if (okxId) {
      extractedTraderId = okxId;
      extractedExchange = 'OKX';
    }
  }

  const urlInviteParam =
    parsedUrl?.searchParams.get('inviteCode') ||
    parsedUrl?.searchParams.get('invitationCode') ||
    parsedUrl?.searchParams.get('invite') ||
    parsedUrl?.searchParams.get('privateCode') ||
    parsedUrl?.searchParams.get('secretKey') ||
    parsedUrl?.searchParams.get('code') ||
    '';

  const regexInviteMatch =
    rawInput.match(/[?&](?:inviteCode|invitationCode|invite|privateCode|secretKey)=([a-zA-Z0-9_-]{3,48})/i) ||
    rawInput.match(/(?:邀请码|私域码|invite(?:\s*code)?)[:：\s=]+([a-zA-Z0-9_-]{3,48})/i) ||
    rawInput.match(/\/invite\/([a-zA-Z0-9_-]{3,48})/i);

  const cleanInviteCode = String(
    urlInviteParam || regexInviteMatch?.[1] || (!looksLikeUrl ? rawInput : '')
  ).trim();

  const hasPrivateWords =
    /invite|invitation|private|私域|受邀|邀请码|secretKey/i.test(rawInput) ||
    Boolean(urlInviteParam || regexInviteMatch?.[1]);

  const looksLikeInviteLink = Boolean(looksLikeUrl && (urlInviteParam || regexInviteMatch?.[1] || hasPrivateWords));
  const detectedPrivate = Boolean(hasPrivateWords || cleanInviteCode);

  let detectReason: string | undefined;
  if (looksLikeInviteLink && cleanInviteCode) {
    detectReason = `已从邀请链接自动识别邀请码 ${cleanInviteCode}`;
  } else if (looksLikeUrl && hasPrivateWords) {
    detectReason = '检测到私域邀请链接特征，已自动标记为私域带单';
  } else if (cleanInviteCode) {
    detectReason = '已填写私域带单邀请码';
  }

  return {
    rawInput,
    cleanInviteCode,
    extractedTraderId,
    extractedExchange,
    looksLikeInviteLink,
    detectedPrivate,
    detectReason,
  };
}

export interface PrivateLeadDetectInput {
  isPrivate?: boolean;
  inviteCode?: string;
  isPositionPublic?: boolean;
  portfolioType?: string;
  errorMessage?: string;
  probeNotice?: string;
  channelErrorDetail?: string;
  privateDetectReason?: string;
}

export interface PrivateLeadDetectResult {
  isPrivate: boolean;
  hasInviteCode: boolean;
  needsInviteCode: boolean;
  isRestrictedNotice: boolean;
  reason?: string;
  badgeText: string;
  shortBadgeText: string;
}

const PRIVATE_RESTRICTION_REGEX =
  /仅限受邀|私域项目|私域带单|未加入私域|需邀请码|需要邀请码|私域|invite[\s_-]*only|private[\s_-]*portfolio|portfolioType[\s=:]*PRIVATE|\(PRIVATE\)|无权查看公开持仓|no[\s_-]*permission|permission[\s_-]*denied|not[\s_-]*invited|仅邀请/i;

/**
 * 统一判定带单员是否属于私域/需邀请码带单，并识别限制提示（区分网络异常与私域权限限制）
 */
export function detectPrivateLeadTarget(input: PrivateLeadDetectInput): PrivateLeadDetectResult {
  const cleanInviteCode = String(input.inviteCode || '').trim();
  const hasInviteCode = Boolean(cleanInviteCode);
  const portfolioUpper = String(input.portfolioType || '').trim().toUpperCase();
  const combinedTexts = [
    input.privateDetectReason,
    input.errorMessage,
    input.probeNotice,
    input.channelErrorDetail,
  ]
    .map((x) => String(x || '').trim())
    .filter(Boolean);

  const matchedPrivateText = combinedTexts.find((t) => PRIVATE_RESTRICTION_REGEX.test(t));
  const isPrivateByPortfolio = portfolioUpper === 'PRIVATE';
  const isPrivate = Boolean(
    input.isPrivate || hasInviteCode || isPrivateByPortfolio || matchedPrivateText
  );

  const isRestrictedNotice = Boolean(
    isPrivateByPortfolio ||
      matchedPrivateText ||
      (isPrivate &&
        input.isPositionPublic === false &&
        (!hasInviteCode || combinedTexts.some((t) => /持仓为\s*0|未公开实时持仓|暂不可读/i.test(t))))
  );

  const needsInviteCode = isPrivate && !hasInviteCode;

  let reason: string | undefined = input.privateDetectReason?.trim() || undefined;
  if (!reason) {
    if (isPrivateByPortfolio) {
      reason = '交易所项目类型为私域带单 (PRIVATE)，仅限受邀跟单查看持仓';
    } else if (matchedPrivateText) {
      reason = matchedPrivateText;
    } else if (isPrivate && !hasInviteCode) {
      reason = '已标记为私域带单，等待填写邀请码或确认小号受邀加入';
    } else if (isPrivate && hasInviteCode) {
      reason = '私域带单（已配置邀请码，需确认小号已在交易所端受邀绑定）';
    }
  }

  let badgeText = '🌐 公域带单';
  let shortBadgeText = '公域';
  if (isPrivate) {
    if (hasInviteCode) {
      badgeText = '🔒 私域带单 · 已填邀请码';
      shortBadgeText = '私域·已填码';
    } else {
      badgeText = '🔑 需邀请码（私域）';
      shortBadgeText = '需邀请码';
    }
  }

  return {
    isPrivate,
    hasInviteCode,
    needsInviteCode,
    isRestrictedNotice,
    reason,
    badgeText,
    shortBadgeText,
  };
}



