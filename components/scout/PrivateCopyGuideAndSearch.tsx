import React from 'react';
import { KeyRound } from 'lucide-react';

export interface PrivateCopyGuideBannerProps {
  className?: string;
}

/**
 * 侦察兵跟单模块提示条：
 * 私域带单员必须在手机 App 添加与邀请码验证，本程序核心功能是读取开平仓数据信息。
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
        <strong className="text-amber-200">私域带单跟单说明：</strong>
        侦察兵要跟单<strong>私域带单员</strong>，必须在<strong>手机 App</strong> 上进行添加和邀请码验证；本程序针对跟单私域带单员的核心功能是<strong>读取开平仓数据信息</strong>。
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
 * 遇到私域带单员时提示需用手机 App 添加并输入邀请码，本程序核心功能为读取开平仓数据信息。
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
        <strong className="text-amber-200">私域带单员提示：</strong>
        遇到<strong>私域带单员</strong>，需在<strong>手机 App</strong> 中添加并输入带单员邀请码完成跟单；本程序针对跟单私域带单员的核心功能是<strong>读取开平仓数据信息</strong>。
      </div>
    </div>
  );
};
