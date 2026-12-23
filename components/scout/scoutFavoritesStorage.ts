import type {
  RadarPeriod,
  StandardizedLeadTrader,
} from '../LeadTraderSearchModal';

export const SCOUT_FAVORITE_TRADERS_STORAGE_KEY = 'scout_favorite_traders_v1';
export const SCOUT_FAVORITE_TRADERS_UPDATED_EVENT = 'SCOUT_FAVORITE_TRADERS_UPDATED';

export interface FavoriteLeadTraderItem {
  key: string; // `${exchange}:${traderId}`
  exchange: 'OKX' | 'BINANCE';
  traderId: string;
  nickname: string;
  avatar: string;
  isPositionPublic: boolean;
  isFull?: boolean;
  period?: RadarPeriod;
  periodRoi?: number | null;
  roi7d?: number | null;
  roi30d?: number | null;
  maxDrawdown: number;
  winRate: number;
  leadDays: number;
  aum: number;
  copyTraderPnl?: number | null;
  sharpeRatio?: number | null;
  calmarRatio?: number | null;
  scoutScore: number;
  copyTraderCount?: number;
  maxCopyTraderCount?: number;
  leadTraderEquity?: number | null;
  aiTags?: string[];
  aiSummary?: string;
  isPrivate?: boolean;
  inviteCode?: string;
  privateDetectReason?: string;
  note: string;
  favoritedAt: number;
  lastUpdatedAt: number;
}

export function makeFavoriteTraderKey(
  exchange: 'OKX' | 'BINANCE',
  traderId: string
): string {
  return `${exchange}:${String(traderId || '').trim()}`;
}

export function loadFavoriteTraders(): FavoriteLeadTraderItem[] {
  try {
    const raw = localStorage.getItem(SCOUT_FAVORITE_TRADERS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is FavoriteLeadTraderItem =>
          Boolean(item) &&
          (item.exchange === 'OKX' || item.exchange === 'BINANCE') &&
          typeof item.traderId === 'string' &&
          item.traderId.trim().length > 0
      )
      .map((item) => ({
        ...item,
        key: makeFavoriteTraderKey(item.exchange, item.traderId),
        note: typeof item.note === 'string' ? item.note : '',
        favoritedAt: Number(item.favoritedAt) || Date.now(),
        lastUpdatedAt: Number(item.lastUpdatedAt) || Number(item.favoritedAt) || Date.now(),
      }));
  } catch {
    return [];
  }
}

export function saveFavoriteTraders(items: FavoriteLeadTraderItem[]): void {
  try {
    localStorage.setItem(SCOUT_FAVORITE_TRADERS_STORAGE_KEY, JSON.stringify(items));
    window.dispatchEvent(new CustomEvent(SCOUT_FAVORITE_TRADERS_UPDATED_EVENT));
  } catch {}
}

export function buildFavoriteFromTrader(
  trader: StandardizedLeadTrader,
  existing?: FavoriteLeadTraderItem
): FavoriteLeadTraderItem {
  const now = Date.now();
  const isPlaceholderNickname =
    !trader.nickname ||
    /^OKX_[0-9a-zA-Z]{4,}$/.test(trader.nickname.trim()) ||
    /^BN_[0-9a-zA-Z]{4,}$/.test(trader.nickname.trim());

  const resolvedNickname =
    isPlaceholderNickname && existing?.nickname
      ? existing.nickname
      : trader.nickname || existing?.nickname || trader.traderId;

  const resolvedRoi30d =
    typeof trader.roi30d === 'number'
      ? trader.roi30d
      : trader.period === '30D' && typeof trader.periodRoi === 'number'
        ? trader.periodRoi
        : existing?.roi30d ?? null;

  return {
    key: makeFavoriteTraderKey(trader.exchange, trader.traderId),
    exchange: trader.exchange,
    traderId: trader.traderId,
    nickname: resolvedNickname,
    avatar: trader.avatar || existing?.avatar || '',
    isPositionPublic: trader.isPositionPublic,
    isFull: trader.isFull,
    period: trader.period || existing?.period || '30D',
    periodRoi:
      typeof trader.periodRoi === 'number'
        ? trader.periodRoi
        : existing?.periodRoi ?? null,
    roi7d: typeof trader.roi7d === 'number' ? trader.roi7d : existing?.roi7d ?? null,
    roi30d: resolvedRoi30d,
    maxDrawdown: Number.isFinite(trader.maxDrawdown)
      ? trader.maxDrawdown
      : existing?.maxDrawdown ?? 0,
    winRate: Number.isFinite(trader.winRate) ? trader.winRate : existing?.winRate ?? 0,
    leadDays:
      Number.isFinite(trader.leadDays) && trader.leadDays > 0
        ? trader.leadDays
        : existing?.leadDays ?? 0,
    aum:
      Number.isFinite(trader.aum) && trader.aum > 0
        ? trader.aum
        : existing?.aum ?? 0,
    copyTraderPnl:
      trader.copyTraderPnl !== undefined
        ? trader.copyTraderPnl
        : existing?.copyTraderPnl ?? null,
    sharpeRatio:
      trader.sharpeRatio !== undefined
        ? trader.sharpeRatio
        : existing?.sharpeRatio ?? null,
    calmarRatio:
      trader.calmarRatio !== undefined
        ? trader.calmarRatio
        : existing?.calmarRatio ?? null,
    scoutScore: Number.isFinite(trader.scoutScore)
      ? trader.scoutScore
      : existing?.scoutScore ?? 0,
    copyTraderCount:
      trader.copyTraderCount !== undefined
        ? trader.copyTraderCount
        : existing?.copyTraderCount,
    maxCopyTraderCount:
      trader.maxCopyTraderCount !== undefined
        ? trader.maxCopyTraderCount
        : existing?.maxCopyTraderCount,
    leadTraderEquity:
      trader.leadTraderEquity !== undefined
        ? trader.leadTraderEquity
        : existing?.leadTraderEquity ?? null,
    aiTags: Array.isArray(trader.aiTags) ? trader.aiTags : existing?.aiTags,
    aiSummary: trader.aiSummary || existing?.aiSummary,
    isPrivate: trader.isPrivate ?? existing?.isPrivate,
    inviteCode: trader.inviteCode?.trim() || existing?.inviteCode,
    privateDetectReason: trader.privateDetectReason || existing?.privateDetectReason,
    note: existing?.note ?? '',
    favoritedAt: existing?.favoritedAt ?? now,
    lastUpdatedAt: now,
  };
}

export function favoriteToStandardizedTrader(
  fav: FavoriteLeadTraderItem
): StandardizedLeadTrader {
  return {
    exchange: fav.exchange,
    traderId: fav.traderId,
    nickname: fav.nickname,
    avatar: fav.avatar,
    period: fav.period || '30D',
    periodRoi: typeof fav.periodRoi === 'number' ? fav.periodRoi : fav.roi30d ?? undefined,
    roi7d: typeof fav.roi7d === 'number' ? fav.roi7d : undefined,
    roi30d: typeof fav.roi30d === 'number' ? fav.roi30d : undefined,
    winRate: fav.winRate,
    maxDrawdown: fav.maxDrawdown,
    aum: fav.aum,
    leadDays: fav.leadDays,
    isFull: Boolean(fav.isFull),
    isPositionPublic: fav.isPositionPublic,
    scoutScore: fav.scoutScore,
    copyTraderCount: fav.copyTraderCount,
    maxCopyTraderCount: fav.maxCopyTraderCount,
    copyTraderPnl: fav.copyTraderPnl ?? null,
    sharpeRatio: fav.sharpeRatio ?? null,
    calmarRatio: fav.calmarRatio ?? null,
    leadTraderEquity: fav.leadTraderEquity ?? null,
    aiTags: fav.aiTags,
    aiSummary: fav.aiSummary,
    ...(fav.isPrivate ? { isPrivate: true } : {}),
    ...(fav.inviteCode ? { inviteCode: fav.inviteCode } : {}),
    ...(fav.privateDetectReason ? { privateDetectReason: fav.privateDetectReason } : {}),
  };
}

export function formatRelativeUpdatedAt(ts: number, nowMs: number = Date.now()): string {
  if (!ts || !Number.isFinite(ts)) return '尚未刷新';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 30) return '刚刚';
  if (diffSec < 60) return `${diffSec} 秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay} 天前`;
}
