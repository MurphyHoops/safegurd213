import React, { useState } from 'react';
import { HelpCircle } from 'lucide-react';

export interface ScoutTermTooltipProps {
  text: string;
  align?: 'left' | 'center' | 'right';
}

/**
 * 统一专业术语悬浮备注组件（? 图标 + 原生 title + 自定义悬浮说明卡）
 */
export const ScoutTermTooltip: React.FC<ScoutTermTooltipProps> = ({
  text,
  align = 'center',
}) => {
  const [open, setOpen] = useState(false);

  const alignCls =
    align === 'left'
      ? 'left-0'
      : align === 'right'
        ? 'right-0'
        : 'left-1/2 -translate-x-1/2';

  return (
    <span
      className="relative inline-flex items-center justify-center align-middle"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          setOpen((prev) => !prev);
        }}
        onBlur={() => setOpen(false)}
        title={text}
        aria-label={text}
        className="inline-flex items-center justify-center text-slate-500 hover:text-cyan-300 focus:text-cyan-300 cursor-help transition-colors focus:outline-none"
      >
        <HelpCircle size={13} />
      </button>

      {open && (
        <span
          role="tooltip"
          className={`pointer-events-none absolute bottom-full mb-1.5 z-[10050] w-60 px-2.5 py-2 rounded-lg bg-slate-950 border border-cyan-500/45 shadow-xl text-[11px] font-normal leading-relaxed text-slate-200 whitespace-normal text-left ${alignCls}`}
        >
          {text}
        </span>
      )}
    </span>
  );
};

export const TermWithTooltip: React.FC<{
  label: string;
  term?: string;
  tip: string;
  className?: string;
  align?: 'left' | 'center' | 'right';
}> = ({ label, term, tip, className = '', align = 'center' }) => (
  <span className={`inline-flex items-center gap-1 ${className}`}>
    <span>{label}</span>
    {term && (
      <span className="font-mono text-[10px] text-cyan-300/85">({term})</span>
    )}
    <ScoutTermTooltip text={tip} align={align} />
  </span>
);

export default ScoutTermTooltip;
