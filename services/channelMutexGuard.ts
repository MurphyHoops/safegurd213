import { normalizeSymbol } from './symbolUtils';

export type OpenChannelSource = 'SCOUT' | 'MANUAL' | 'SCANNER_TERMINAL';

export interface ActivePositionChannelInfo {
  symbol: string;
  sourceChannel: OpenChannelSource;
}

export interface ChannelMutexResult {
  allowed: boolean;
  reasonCode: 'OK' | 'BLOCKED_BY_MAIN_POSITION' | 'BLOCKED_BY_SCOUT_POSITION';
  message: string;
}

/**
 * 侦察兵通道 与 主账号（手动 + 全域扫描终端所有入口）同币种双向互斥拦截锁
 */
export function checkChannelMutexBeforeOpen(
  requestedChannel: OpenChannelSource,
  existingPositionsForSymbol: ActivePositionChannelInfo[]
): ChannelMutexResult {
  const hasMainPosition = existingPositionsForSymbol.some(
    (p) => p.sourceChannel === 'MANUAL' || p.sourceChannel === 'SCANNER_TERMINAL'
  );
  const hasScoutPosition = existingPositionsForSymbol.some(
    (p) => p.sourceChannel === 'SCOUT'
  );

  if (requestedChannel === 'SCOUT' && hasMainPosition) {
    return {
      allowed: false,
      reasonCode: 'BLOCKED_BY_MAIN_POSITION',
      message: '主账号（手动或全域扫描终端）已持有该币种仓位，拦截侦察兵通道开仓',
    };
  }

  if (
    (requestedChannel === 'MANUAL' || requestedChannel === 'SCANNER_TERMINAL') &&
    hasScoutPosition
  ) {
    return {
      allowed: false,
      reasonCode: 'BLOCKED_BY_SCOUT_POSITION',
      message: '侦察兵通道已持有该币种仓位，拦截主账号（手动/全域扫描终端）开仓',
    };
  }

  return {
    allowed: true,
    reasonCode: 'OK',
    message: 'OK',
  };
}

export interface PositionChannelLike {
  symbol: string;
  amount?: number;
  isBeingClosed?: boolean;
  isClosing?: boolean;
  isManual?: boolean;
  strategyId?: string;
  triggerReason?: string;
  sourceChannel?: OpenChannelSource;
}

/**
 * 识别持仓记录来源通道（优先读取显式 sourceChannel，兼容历史/交易所同步持仓）
 */
export function inferPositionSourceChannel(pos: PositionChannelLike): OpenChannelSource {
  if (
    pos.sourceChannel === 'SCOUT' ||
    pos.sourceChannel === 'MANUAL' ||
    pos.sourceChannel === 'SCANNER_TERMINAL'
  ) {
    return pos.sourceChannel;
  }

  const strategyTag = String(pos.strategyId || '');
  const reasonTag = String(pos.triggerReason || '');
  if (
    strategyTag.includes('侦察兵') ||
    strategyTag.includes('COPY_SIGNAL') ||
    reasonTag.includes('侦察兵') ||
    reasonTag.includes('COPY_SIGNAL')
  ) {
    return 'SCOUT';
  }

  if (pos.isManual === true) {
    return 'MANUAL';
  }

  return 'SCANNER_TERMINAL';
}

/**
 * 聚合指定币种当前所有有效活跃持仓的来源通道（涵盖本地持仓 + 侦察兵本地/服务端活跃槽位）
 */
export function collectActivePositionChannelsForSymbol(
  symbol: string,
  activePositions: PositionChannelLike[],
  activeScoutSlotSymbols: string[] = []
): ActivePositionChannelInfo[] {
  const cleanTarget = normalizeSymbol(symbol);
  if (!cleanTarget) return [];

  const result: ActivePositionChannelInfo[] = [];

  for (const pos of activePositions) {
    if (!pos) continue;
    if (pos.isBeingClosed || pos.isClosing) continue;
    if ((pos.amount ?? 0) <= 0.0001) continue;
    if (normalizeSymbol(pos.symbol) !== cleanTarget) continue;
    result.push({
      symbol: cleanTarget,
      sourceChannel: inferPositionSourceChannel(pos),
    });
  }

  for (const slotSym of activeScoutSlotSymbols) {
    if (!slotSym) continue;
    if (normalizeSymbol(slotSym) !== cleanTarget) continue;
    result.push({
      symbol: cleanTarget,
      sourceChannel: 'SCOUT',
    });
  }

  return result;
}

const channelMutexLogThrottleMap = new Map<string, number>();

/**
 * 通道互斥拦截日志节流（默认 8 秒内同键只记录一次，防止高频信号刷屏）
 */
export function shouldEmitChannelMutexLog(key: string, windowMs = 8000): boolean {
  const now = Date.now();
  const last = channelMutexLogThrottleMap.get(key) || 0;
  if (now - last < windowMs) {
    return false;
  }
  channelMutexLogThrottleMap.set(key, now);
  return true;
}
