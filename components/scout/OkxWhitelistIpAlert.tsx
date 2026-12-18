import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, Copy, Globe } from 'lucide-react';
import {
  copyTextToClipboard,
  parseOkxIpWhitelistDetails,
} from '../../utils/okxIpWhitelist';

export interface OkxWhitelistIpAlertProps {
  errorText?: string | null;
  errorCode?: string | number | null;
  okxSeenIp?: string | null;
  expectedEgressIp?: string | null;
  variant?: 'banner' | 'compact';
  className?: string;
  onCopied?: (ip: string) => void;
}

/**
 * 🟠 欧易 (OKX) 50110 IP 白名单报错自动解析与一键复制组件
 * - 自动从报错文本 / 结构化字段提取「欧易实际看到的 IP」与「配置/预期出口 IP」
 * - 两者不一致时并列高亮展示并提供分别复制
 * - 一键复制后展示清晰的「已复制 IP：xxx」反馈
 */
export const OkxWhitelistIpAlert: React.FC<OkxWhitelistIpAlertProps> = ({
  errorText,
  errorCode,
  okxSeenIp,
  expectedEgressIp,
  variant = 'banner',
  className = '',
  onCopied,
}) => {
  const [copiedIp, setCopiedIp] = useState<string | null>(null);
  const [copyFailed, setCopyFailed] = useState(false);
  const resetTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(resetTimerRef.current);
      }
    };
  }, []);

  const details = parseOkxIpWhitelistDetails(errorText, {
    errorCode,
    okxSeenIp,
    expectedEgressIp,
  });

  if (!details.isIpWhitelistError || !details.copyableIp) {
    return null;
  }

  const primaryIp = details.copyableIp;
  const secondaryIp =
    details.hasMismatch &&
    details.expectedEgressIp &&
    details.expectedEgressIp !== primaryIp
      ? details.expectedEgressIp
      : null;

  const handleCopy = async (targetIp: string) => {
    const ok = await copyTextToClipboard(targetIp);
    if (resetTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
    if (ok) {
      setCopyFailed(false);
      setCopiedIp(targetIp);
      onCopied?.(targetIp);
    } else {
      setCopyFailed(true);
    }
    if (typeof window !== 'undefined') {
      resetTimerRef.current = window.setTimeout(() => {
        setCopiedIp(null);
        setCopyFailed(false);
      }, 3000);
    }
  };

  if (variant === 'compact') {
    return (
      <div
        className={`mt-1.5 rounded-lg border border-amber-500/40 bg-amber-950/35 px-2.5 py-2 text-[11px] text-amber-100 ${className}`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
            <span className="inline-flex items-center gap-1 font-bold text-amber-300 shrink-0">
              <Globe className="w-3.5 h-3.5" />
              {details.okxSeenIp ? '欧易实际看到的 IP' : '待加白名单 IP'}
            </span>
            <code className="px-1.5 py-0.5 rounded bg-slate-950/90 border border-amber-500/40 font-mono font-bold text-amber-200 select-all">
              {primaryIp}
            </code>
            {secondaryIp && (
              <>
                <span className="text-rose-300 font-semibold">
                  ≠ 配置/预期出口 IP
                </span>
                <code className="px-1.5 py-0.5 rounded bg-slate-950/90 border border-rose-500/40 font-mono text-rose-200 select-all">
                  {secondaryIp}
                </code>
              </>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => void handleCopy(primaryIp)}
              className={`inline-flex items-center gap-1 px-2 py-1 rounded border text-[11px] font-bold transition-colors ${
                copiedIp === primaryIp
                  ? 'border-emerald-500/60 bg-emerald-500/20 text-emerald-200'
                  : 'border-amber-400/60 bg-amber-500/20 hover:bg-amber-500/35 text-amber-100'
              }`}
            >
              {copiedIp === primaryIp ? (
                <>
                  <Check className="w-3 h-3" />
                  已复制 IP：{primaryIp}
                </>
              ) : (
                <>
                  <Copy className="w-3 h-3" />
                  一键复制 IP
                </>
              )}
            </button>
            {secondaryIp && (
              <button
                type="button"
                onClick={() => void handleCopy(secondaryIp)}
                className={`inline-flex items-center gap-1 px-2 py-1 rounded border text-[10px] font-semibold transition-colors ${
                  copiedIp === secondaryIp
                    ? 'border-emerald-500/60 bg-emerald-500/20 text-emerald-200'
                    : 'border-slate-600 bg-slate-900/80 hover:bg-slate-800 text-slate-200'
                }`}
              >
                {copiedIp === secondaryIp
                  ? `已复制 IP：${secondaryIp}`
                  : '复制预期 IP'}
              </button>
            )}
          </div>
        </div>
        {copyFailed && (
          <div className="mt-1 text-[10px] text-rose-300">
            自动复制失败，请手动选中上方 IP 进行复制
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      className={`mt-2 rounded-xl border border-amber-500/45 bg-amber-950/35 p-3 text-xs text-amber-100 space-y-2 ${className}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-bold text-amber-300">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>欧易 IP 白名单拦截 (50110) — 一键加白排查</span>
          {details.hasMismatch && (
            <span className="px-1.5 py-0.5 rounded bg-rose-500/25 border border-rose-400/50 text-[10px] text-rose-200">
              出口 IP 不一致
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => void handleCopy(primaryIp)}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs font-bold transition-colors ${
              copiedIp === primaryIp
                ? 'border-emerald-500/60 bg-emerald-500/25 text-emerald-200'
                : 'border-amber-400/60 bg-amber-500/25 hover:bg-amber-500/40 text-amber-100'
            }`}
          >
            {copiedIp === primaryIp ? (
              <>
                <Check className="w-3.5 h-3.5" />
                已复制 IP：{primaryIp}
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5" />
                一键复制 IP
              </>
            )}
          </button>
          {secondaryIp && (
            <button
              type="button"
              onClick={() => void handleCopy(secondaryIp)}
              className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] font-semibold transition-colors ${
                copiedIp === secondaryIp
                  ? 'border-emerald-500/60 bg-emerald-500/25 text-emerald-200'
                  : 'border-slate-600 bg-slate-900/80 hover:bg-slate-800 text-slate-200'
              }`}
            >
              {copiedIp === secondaryIp
                ? `已复制 IP：${secondaryIp}`
                : '复制预期 IP'}
            </button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <div className="rounded-lg border border-amber-500/35 bg-slate-950/75 px-2.5 py-1.5">
          <div className="text-[10px] text-amber-300/85">
            欧易实际看到的 IP（优先加入白名单）
          </div>
          <div className="font-mono font-bold text-amber-200 text-xs select-all break-all">
            {details.okxSeenIp || primaryIp}
          </div>
        </div>
        {details.expectedEgressIp && (
          <div
            className={`rounded-lg border px-2.5 py-1.5 ${
              details.hasMismatch
                ? 'border-rose-500/45 bg-rose-950/35'
                : 'border-emerald-500/35 bg-emerald-950/20'
            }`}
          >
            <div className="text-[10px] text-slate-300">
              配置 / 预期出口 IP
              {details.hasMismatch ? '（与实际不一致，请核查代理/IPv6）' : '（与实际一致）'}
            </div>
            <div className="font-mono font-bold text-slate-100 text-xs select-all break-all">
              {details.expectedEgressIp}
            </div>
          </div>
        )}
      </div>

      <div className="text-[11px] text-amber-200/85 leading-relaxed">
        操作指引：点击上方「一键复制 IP」→ 前往欧易官网「API 管理」→ 找到对应 API Key 点击「修改」→ 粘贴进 IP 白名单并保存（如有多个出口 IP 可逗号分隔同时加入）。
      </div>

      {copyFailed && (
        <div className="text-[11px] text-rose-300">
          浏览器剪切板权限受限，请直接选中上方等宽字体的 IP 手动复制。
        </div>
      )}
    </div>
  );
};
