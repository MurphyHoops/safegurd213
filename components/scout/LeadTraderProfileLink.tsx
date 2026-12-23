import React from 'react';
import { ExternalLink } from 'lucide-react';

export interface LeadTraderProfileUrlInput {
  exchange?: string | null;
  traderId?: string | null;
  profileUrl?: string | null;
}

/**
 * 校验并提取安全的外链 URL（仅允许 http/https，且若为带单主页链接优先复用）
 */
function sanitizeHttpUrl(raw?: string | null): string | null {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * 根据已有主页 URL 或 平台 + 带单员唯一 ID 生成公开带单员主页地址。
 * - 币安 (BINANCE)：https://www.binance.com/zh-CN/copy-trading/lead-details/{leadPortfolioId}
 * - 欧易 (OKX)：https://www.okx.com/zh-hans/copy-trading/account/{uniqueCode}
 * 缺失有效 URL 或 ID 时返回 null（界面保持普通文本状态）。
 */
export function buildLeadTraderProfileUrl(input: LeadTraderProfileUrlInput): string | null {
  const explicitUrl = sanitizeHttpUrl(input.profileUrl);
  if (explicitUrl) {
    return explicitUrl;
  }

  const rawId = String(input.traderId || '').trim();
  if (!rawId || rawId === '--') return null;

  const ex = String(input.exchange || '').trim().toUpperCase();
  const isOkx = ex === 'OKX' || ex.includes('OKX');
  const isBinance = ex === 'BINANCE' || ex === 'BINANCE_LEAD' || ex.includes('BINANCE');

  if (isBinance) {
    // 币安公开带单员 portfolioId 通常为 6-24 位纯数字
    if (!/^\d{6,24}$/.test(rawId)) return null;
    return `https://www.binance.com/zh-CN/copy-trading/lead-details/${encodeURIComponent(rawId)}`;
  }

  if (isOkx) {
    // 欧易公开带单员 uniqueCode 通常为 6-64 位字母数字及 _-
    if (!/^[0-9a-zA-Z_-]{6,64}$/.test(rawId)) return null;
    return `https://www.okx.com/zh-hans/copy-trading/account/${encodeURIComponent(rawId)}`;
  }

  return null;
}

/**
 * 从侦察兵配置及扩展对象解析其当前主绑定带单员的公开主页 URL
 */
export function resolveScoutBoundTraderProfileUrl(
  scout?: {
    exchange?: string;
    lockedExchange?: string;
    leadPortfolioId?: string;
    leadTraderId?: string;
    profileUrl?: string;
  } | null,
  extra?: {
    uiExchange?: string;
    leadTraderId?: string;
    boundTrader?: {
      exchange?: string;
      traderId?: string;
      profileUrl?: string;
    } | null;
  } | null
): string | null {
  if (!scout && !extra) return null;

  const rawUrl =
    extra?.boundTrader?.profileUrl ||
    scout?.profileUrl ||
    null;

  const exchange =
    scout?.lockedExchange ||
    extra?.boundTrader?.exchange ||
    extra?.uiExchange ||
    scout?.exchange ||
    '';

  const traderId =
    (scout?.leadPortfolioId || '').trim() ||
    (extra?.boundTrader?.traderId || '').trim() ||
    (scout?.leadTraderId || '').trim() ||
    (extra?.leadTraderId || '').trim() ||
    '';

  return buildLeadTraderProfileUrl({ exchange, traderId, profileUrl: rawUrl });
}

/**
 * 在外部系统浏览器（Electron）或新标签页（普通浏览器）安全打开外链，绝不覆盖主界面。
 */
export function openExternalProfileUrl(url: string, event?: React.MouseEvent): void {
  if (event) {
    event.stopPropagation();
  }
  const safeUrl = sanitizeHttpUrl(url);
  if (!safeUrl) {
    event?.preventDefault();
    return;
  }
  const electronBridge = (
    window as unknown as { electronAPI?: { openExternal?: (targetUrl: string) => void } }
  )?.electronAPI;
  if (typeof electronBridge?.openExternal === 'function') {
    event?.preventDefault();
    electronBridge.openExternal(safeUrl);
  }
  // 否则由 <a target="_blank" rel="noopener noreferrer"> 处理：
  // - 普通浏览器打开新标签页
  // - Electron 环境由 electron-main.cjs 的 setWindowOpenHandler 调用 shell.openExternal 打开系统外部浏览器
}

export interface LeadTraderProfileLinkProps {
  label: React.ReactNode;
  url: string | null;
  className?: string;
  linkClassName?: string;
  iconSize?: number;
  showIcon?: boolean;
  title?: string;
}

export const LeadTraderProfileLink: React.FC<LeadTraderProfileLinkProps> = ({
  label,
  url,
  className = '',
  linkClassName = '',
  iconSize = 11,
  showIcon = true,
  title = '点击打开带单员主页',
}) => {
  if (!url) {
    return <span className={className}>{label}</span>;
  }

  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      title={title}
      onClick={(e) => openExternalProfileUrl(url, e)}
      onMouseDown={(e) => e.stopPropagation()}
      className={`inline-flex items-center gap-1 cursor-pointer hover:underline hover:text-cyan-200 transition-colors ${className} ${linkClassName}`}
    >
      <span className="truncate">{label}</span>
      {showIcon && (
        <ExternalLink
          size={iconSize}
          className="shrink-0 opacity-75 group-hover:opacity-100"
        />
      )}
    </a>
  );
};

export default LeadTraderProfileLink;
