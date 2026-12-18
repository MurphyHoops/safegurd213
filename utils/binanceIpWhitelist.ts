import {
  copyTextToClipboard,
  extractAllIpsFromText,
  normalizeIpCandidate,
} from './okxIpWhitelist';

export { copyTextToClipboard, normalizeIpCandidate };

/**
 * 清洗 API Key / Secret 中的首尾空格、换行与不可见零宽字符
 */
export function sanitizeApiCredential(raw?: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\r\n\t\u200B-\u200D\uFEFF]+/g, '').trim();
}

/**
 * 从币安 -2015 / 鉴权报错文本中完整提取 request ip（支持 IPv4 与 IPv6）
 */
export function extractBinanceRequestIp(text?: string | null): string | null {
  const src = String(text || '').trim();
  if (!src) return null;

  const labeledPatterns = [
    /request\s*ip\s*:\s*([A-Fa-f0-9.:[\]]+)/i,
    /请求\s*IP\s*[\[：:\s]*([A-Fa-f0-9.:[\]]+)/i,
    /IP\s*[\[：:\s]+([A-Fa-f0-9.:[\]]+)/i,
  ];

  for (const re of labeledPatterns) {
    const m = src.match(re);
    if (m?.[1]) {
      const parsed = normalizeIpCandidate(m[1]);
      if (parsed) return parsed;
    }
  }

  const allIps = extractAllIpsFromText(src);
  return allIps[0] || null;
}

/**
 * 判断是否为币安 -2015 API 鉴权 / IP 白名单 / 合约权限错误
 */
export function isBinance2015AuthError(
  errorOrCode?: string | number | null,
  message?: string | null
): boolean {
  const codeStr = String(errorOrCode ?? '').trim();
  if (codeStr === '-2015' || codeStr === '-2014') return true;
  const combined = `${codeStr} ${String(message ?? '')}`.trim();
  if (!combined) return false;
  return /-2015|invalid\s+api-key|permissions\s+for\s+action|request\s*ip|ip\s*白名单受阻|ip\s*被拒绝/i.test(
    combined
  );
}
