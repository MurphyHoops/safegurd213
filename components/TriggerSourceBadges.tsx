import React from 'react';
import { TriggerSourceType } from './Scanner/scannerTypes';
import { normalizeTriggerSources, TRIGGER_SOURCE_META } from '../services/triggerSourceUtils';

interface Props {
    sources?: Array<TriggerSourceType | string | undefined | null> | null;
    variant?: 'xs' | 'sm' | 'header';
    prefix?: string;
    className?: string;
}

export const TriggerSourceBadges: React.FC<Props> = ({
    sources,
    variant = 'xs',
    prefix,
    className = '',
}) => {
    const normalized = normalizeTriggerSources(sources);
    if (normalized.length === 0) return null;

    const itemCls =
        variant === 'header'
            ? 'text-[10px] px-1.5 py-0.5 rounded border font-bold leading-tight whitespace-nowrap'
            : variant === 'sm'
              ? 'text-[8.5px] px-1 py-[1px] rounded border font-bold leading-none whitespace-nowrap'
              : 'text-[7.5px] px-1 py-[1px] rounded border font-bold leading-none whitespace-nowrap';

    return (
        <span className={`inline-flex items-center flex-wrap gap-1 ${className}`}>
            {prefix && (
                <span className="text-[10px] text-slate-400 font-semibold whitespace-nowrap">
                    {prefix}
                </span>
            )}
            {normalized.map((src) => {
                const meta = TRIGGER_SOURCE_META[src];
                return (
                    <span
                        key={src}
                        className={`${itemCls} ${meta.badgeCls}`}
                        title={meta.title}
                    >
                        {meta.label}
                    </span>
                );
            })}
        </span>
    );
};
