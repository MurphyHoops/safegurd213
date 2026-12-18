/**
 * 🟠 欧易 (OKX) API IP 白名单 (50110) 诊断解析与一键复制工具
 * 纯跨端工具（兼容 Node 后端与浏览器前端）
 */

export interface OkxIpWhitelistDetails {
  isIpWhitelistError: boolean;
  errorCode?: string;
  okxSeenIp: string | null;
  expectedEgressIp: string | null;
  hasMismatch: boolean;
  copyableIp: string | null;
  summaryText: string;
}

const IPV4_PART = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const IPV4_EXACT_RE = new RegExp(`^${IPV4_PART}(?:\\.${IPV4_PART}){3}$`);
const IPV4_IN_TEXT_RE = new RegExp(
  `(?<![\\d.])${IPV4_PART}(?:\\.${IPV4_PART}){3}(?![\\d.])`,
  'g'
);

// 匹配标准/压缩 IPv6（含 :: 缩写，排除单纯的 HH:MM:SS 时间或端口号）
const IPV6_TOKEN_RE = /(?<![A-Fa-f0-9:])(\[?[A-Fa-f0-9:]{3,45}\]?)(?![A-Fa-f0-9:])/g;

export function normalizeIpCandidate(raw?: string | null): string | null {
  if (!raw) return null;
  let cleaned = String(raw).trim();
  if (!cleaned) return null;

  // 去掉两侧括号、引号、中括号或尾随标点
  cleaned = cleaned.replace(/^[\[\s"'`（(]+|[\]\s"'`）),.;:!?]+$/g, '');
  if (!cleaned) return null;

  // 处理 IPv4:port
  const ipv4PortMatch = cleaned.match(
    new RegExp(`^(${IPV4_PART}(?:\\.${IPV4_PART}){3}):\\d{1,5}$`)
  );
  if (ipv4PortMatch) {
    return ipv4PortMatch[1];
  }

  // 处理 [IPv6]:port
  const bracketV6 = raw.trim().match(/^\[([A-Fa-f0-9:]+)\](?::\d{1,5})?$/);
  if (bracketV6 && isValidIpv6(bracketV6[1])) {
    return bracketV6[1].toLowerCase();
  }

  if (IPV4_EXACT_RE.test(cleaned)) {
    return cleaned;
  }

  if (isValidIpv6(cleaned)) {
    return cleaned.toLowerCase();
  }

  return null;
}

function isValidIpv6(candidate: string): boolean {
  const s = candidate.trim();
  if (!s.includes(':')) return false;
  // 排除 12:34:56 这类 2 冒号且无 :: 的时间戳
  const colonCount = (s.match(/:/g) || []).length;
  if (colonCount < 2) return false;
  if (!s.includes('::') && colonCount < 7) return false;
  // 只能包含 hex 与 :（暂不处理嵌入 IPv4 的罕见末尾格式，如有需要单独放行）
  if (!/^[A-Fa-f0-9:]+$/.test(s)) return false;
  // 最多允许一处 ::
  const doubleColons = s.match(/::/g);
  if (doubleColons && doubleColons.length > 1) return false;

  const parts = s.split('::');
  const head = parts[0] ? parts[0].split(':') : [];
  const tail = parts[1] ? parts[1].split(':') : [];
  if (head.some((h) => !/^[A-Fa-f0-9]{1,4}$/.test(h))) return false;
  if (tail.some((t) => !/^[A-Fa-f0-9]{1,4}$/.test(t))) return false;

  if (doubleColons) {
    return head.length + tail.length < 8;
  }
  return head.length === 8;
}

export function extractAllIpsFromText(text?: string | null): string[] {
  const src = String(text || '').trim();
  if (!src) return [];

  const found: string[] = [];
  const pushUnique = (ip: string | null) => {
    if (ip && !found.includes(ip)) {
      found.push(ip);
    }
  };

  // 1. 先提取明确带标签的 IP（如 "Your IP 1.2.3.4", "欧易实际看到的 IP：xxx"）
  const labeledPatterns = [
    /Your\s+IP\s+([A-Fa-f0-9.:[\]]+)/gi,
    /欧易实际看到的\s*IP\s*[：:\s]*([A-Fa-f0-9.:[\]]+)/gi,
    /实际\s*IP\s*[：:\s]*([A-Fa-f0-9.:[\]]+)/gi,
  ];
  for (const re of labeledPatterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(src)) !== null) {
      pushUnique(normalizeIpCandidate(m[1]));
    }
  }

  // 2. 提取所有 IPv4
  const v4Matches = src.match(IPV4_IN_TEXT_RE) || [];
  for (const m of v4Matches) {
    pushUnique(normalizeIpCandidate(m));
  }

  // 3. 提取所有 IPv6
  let v6Match: RegExpExecArray | null;
  while ((v6Match = IPV6_TOKEN_RE.exec(src)) !== null) {
    pushUnique(normalizeIpCandidate(v6Match[1]));
  }

  return found;
}

export function extractIpFromOkxError(text?: string | null): string | null {
  const src = String(text || '').trim();
  if (!src) return null;

  const seenMatch = src.match(
    /(?:欧易实际看到的\s*IP|Your\s+IP)\s*[：:\s]*([A-Fa-f0-9.:[\]]+)/i
  );
  if (seenMatch?.[1]) {
    const parsed = normalizeIpCandidate(seenMatch[1]);
    if (parsed) return parsed;
  }

  const all = extractAllIpsFromText(src);
  return all[0] || null;
}

export function isOkxIpWhitelistError(
  errorOrCode?: string | number | null,
  message?: string | null
): boolean {
  const codeStr = String(errorOrCode ?? '').trim();
  if (codeStr === '50110') return true;
  const combined = `${codeStr} ${String(message ?? '')}`.trim();
  if (!combined) return false;
  return /50110|your\s+ip\b.*not\s+included|ip\s*whitelist|不在.*白名单|未加入.*白名单|加入欧易\s*API\s*白名单|欧易实际看到的\s*IP|ip\s*受限/i.test(
    combined
  );
}

export function parseOkxIpWhitelistDetails(
  text?: string | null,
  meta?: {
    errorCode?: string | number | null;
    okxSeenIp?: string | null;
    expectedEgressIp?: string | null;
  }
): OkxIpWhitelistDetails {
  const raw = String(text || '').trim();
  const isIpErr = isOkxIpWhitelistError(meta?.errorCode, raw);

  const expectedMatch = raw.match(
    /(?:配置\/预期出口\s*IP|预期出口\s*IP|当前服务器出口\s*IP)\s*[：:\s\[]*([A-Fa-f0-9.:[\]]+)/i
  );
  const seenMatch = raw.match(
    /(?:欧易实际看到的\s*IP|Your\s+IP)\s*[：:\s\[]*([A-Fa-f0-9.:[\]]+)/i
  );

  const explicitSeen = normalizeIpCandidate(meta?.okxSeenIp);
  const parsedSeen = seenMatch?.[1] ? normalizeIpCandidate(seenMatch[1]) : null;
  const explicitExpected = normalizeIpCandidate(meta?.expectedEgressIp);
  const parsedExpected = expectedMatch?.[1] ? normalizeIpCandidate(expectedMatch[1]) : null;

  const allIps = extractAllIpsFromText(raw);
  const expectedEgressIp = explicitExpected || parsedExpected || null;

  let okxSeenIp = explicitSeen || parsedSeen || null;
  if (!okxSeenIp && allIps.length > 0) {
    okxSeenIp = allIps.find((ip) => ip !== expectedEgressIp) || allIps[0] || null;
  }

  const hasMismatch = Boolean(
    okxSeenIp && expectedEgressIp && okxSeenIp !== expectedEgressIp
  );
  const copyableIp = okxSeenIp || expectedEgressIp || null;

  return {
    isIpWhitelistError: isIpErr,
    errorCode:
      meta?.errorCode !== undefined && meta?.errorCode !== null
        ? String(meta.errorCode)
        : /50110/.test(raw)
          ? '50110'
          : undefined,
    okxSeenIp,
    expectedEgressIp,
    hasMismatch,
    copyableIp,
    summaryText: raw,
  };
}

export function formatOkxIpWhitelistMessage(params: {
  prefix?: string;
  errCode?: string | number;
  rawMessage: string;
  okxSeenIp?: string | null;
  expectedEgressIp?: string | null;
  proxyConfigured?: boolean;
  proxyHost?: string | null;
  channelHint?: string;
}): string {
  const codeStr = String(params.errCode || '50110').trim();
  const rawMsg = String(params.rawMessage || '').trim();
  const seenIp =
    normalizeIpCandidate(params.okxSeenIp) || extractIpFromOkxError(rawMsg) || null;
  const expectedIp = normalizeIpCandidate(params.expectedEgressIp) || null;
  const hasMismatch = Boolean(seenIp && expectedIp && seenIp !== expectedIp);

  const header = params.prefix
    ? `${params.prefix} (${codeStr})`
    : `欧易 API IP 白名单拦截 (${codeStr})`;

  const parts: string[] = [`${header}: ${rawMsg || '当前请求出口 IP 未加入欧易 API 白名单'}`];

  if (seenIp && expectedIp && hasMismatch) {
    parts.push(
      `【出口 IP 不一致】欧易实际看到的 IP：${seenIp} ｜ 配置/预期出口 IP：${expectedIp}` +
        (params.proxyConfigured && params.proxyHost ? ` (代理 ${params.proxyHost})` : '') +
        `（请优先将「欧易实际看到的 IP」${seenIp} 加入白名单，并排查 IPv4/IPv6 或代理分流）`
    );
  } else if (seenIp) {
    parts.push(
      `欧易实际看到的 IP：${seenIp}` +
        (expectedIp && expectedIp === seenIp ? `（与当前配置/预期出口 IP 一致）` : '') +
        `（请复制该 IP 并前往欧易 API 管理加入白名单）`
    );
  } else if (expectedIp) {
    parts.push(
      `配置/预期出口 IP：${expectedIp}（请核对并加入欧易 API 白名单）`
    );
  }

  if (params.channelHint) {
    parts.push(params.channelHint);
  }

  return parts.join(' ');
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  const value = String(text || '').trim();
  if (!value || typeof window === 'undefined') return false;

  try {
    if (navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // fallback below
  }

  try {
    if (typeof document === 'undefined') return false;
    const textarea = document.createElement('textarea');
    textarea.value = value;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.left = '-9999px';
    textarea.style.top = '-9999px';
    document.body.appendChild(textarea);
    textarea.select();
    textarea.setSelectionRange(0, value.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}
