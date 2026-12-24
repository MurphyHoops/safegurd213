import React from 'react';
import { KeyRound } from 'lucide-react';

export interface PrivateCopyGuideBannerProps {
  className?: string;
}

/**
 * 侦察兵跟单模块提示条：
 * 私域带单员必须在手机 App 操作；明确标明本程序不能读取私域带单员任何持仓数据信号。
 */
export const PrivateCopyGuideBanner: React.FC<PrivateCopyGuideBannerProps> = ({
  className = '',
}) => {
  return (
    <div
      className={`px-3.5 py-2.5 rounded-xl bg-indigo-950/35 border border-indigo-500/35 text-[11.5px] text-indigo-100/95 leading-relaxed flex items-start gap-2 ${className}`}
    >
      <KeyRound size={14} className="text-amber-300 shrink-0 mt-0.5" />
      <div>
        <strong className="text-amber-200">私域带单声明：</strong>
        <strong className="text-rose-300">本程序不能读取私域带单员任何持仓数据信号</strong>；私域带单员需在<strong>手机 App</strong> 上添加与邀请码验证并人工跟单（配置小号时仅记录小号自身开平仓与资金流水）。
      </div>
    </div>
  );
};

export interface SearchTraderPrivateNoticeProps {
  visible?: boolean;
  className?: string;
}

/**
 * 「搜索带单员」页面私域带单提示：
 * 明确标明本程序不能读取私域带单员任何持仓数据信号。
 */
export const SearchTraderPrivateNotice: React.FC<SearchTraderPrivateNoticeProps> = ({
  visible = true,
  className = '',
}) => {
  if (!visible) return null;
  return (
    <div
      className={`px-3.5 py-2.5 rounded-xl bg-amber-950/35 border border-amber-500/45 text-xs text-amber-100 leading-relaxed flex items-start gap-2 ${className}`}
    >
      <KeyRound size={15} className="text-amber-300 shrink-0 mt-0.5" />
      <div>
        <strong className="text-amber-200">私域带单员声明：</strong>
        <strong className="text-rose-300">本程序不能读取私域带单员任何持仓数据信号</strong>；遇到私域带单员请直接在<strong>手机 App</strong> 中添加并输入邀请码操作。
      </div>
    </div>
  );
};
