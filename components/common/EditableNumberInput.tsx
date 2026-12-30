import React, { useEffect, useState } from 'react';

export interface EditableNumberInputProps
  extends Omit<
    React.InputHTMLAttributes<HTMLInputElement>,
    'type' | 'value' | 'defaultValue' | 'onChange' | 'min' | 'max' | 'step'
  > {
  /** 当前受控数值（allowEmpty 时可为 null） */
  value: number | null | undefined;
  /** 合法数值变化回调（输入合法数值时即时触发，失焦/回车时按 min/max 收敛后提交） */
  onValueChange: (val: number) => void;
  /** 允许清空为 null（如无上限阈值）；开启后失焦为空时调用 onEmptyCommit */
  allowEmpty?: boolean;
  /** 清空且失焦时的回调（仅 allowEmpty=true 时生效） */
  onEmptyCommit?: () => void;
  /** 非 allowEmpty 模式下清空失焦时的兜底默认值（未提供则回退到传入的 value） */
  fallbackValue?: number;
  /** 是否按整数解析（parseInt） */
  integer?: boolean;
  /** 最小值约束（仅在失焦/回车或合法实时校验时收敛，不打断中间态输入） */
  min?: number;
  /** 最大值约束（仅在失焦/回车或合法实时校验时收敛，不打断中间态输入） */
  max?: number;
  /** 步进值（保留原生上下键微调能力） */
  step?: number | string;
}

function formatNumber(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '';
  return String(val);
}

/**
 * 通用可直接打字编辑的数值输入框（专治受控 number 输入框退格/清空/输入负数与小数前缀时立即弹回旧值的问题）
 * - 聚焦期间保留用户原始输入草稿，支持自由清空、全选替换、退格、粘贴、输入负数与小数
 * - 原生上下箭头与键盘方向键微调仍完全兼容
 * - 失焦或回车时自动按 min/max 收敛并提交合法数值，绝不写入 NaN
 */
export const EditableNumberInput: React.FC<EditableNumberInputProps> = ({
  value,
  onValueChange,
  allowEmpty = false,
  onEmptyCommit,
  fallbackValue,
  integer = false,
  min,
  max,
  step,
  onFocus,
  onBlur,
  onKeyDown,
  ...rest
}) => {
  const [draft, setDraft] = useState<string>(() => formatNumber(value));
  const [isFocused, setIsFocused] = useState(false);

  useEffect(() => {
    if (!isFocused) {
      const next = formatNumber(value);
      setDraft((prev) => (prev === next ? prev : next));
    }
  }, [value, isFocused]);

  const parseRaw = (raw: string): number =>
    integer ? parseInt(raw, 10) : parseFloat(raw);

  const clamp = (n: number): number => {
    let out = n;
    if (typeof min === 'number' && Number.isFinite(min) && out < min) out = min;
    if (typeof max === 'number' && Number.isFinite(max) && out > max) out = max;
    return out;
  };

  const commitDraft = (rawStr: string) => {
    const trimmed = rawStr.trim();
    if (trimmed === '') {
      if (allowEmpty) {
        onEmptyCommit?.();
        setDraft('');
        return;
      }
      const fb =
        typeof fallbackValue === 'number' && Number.isFinite(fallbackValue)
          ? fallbackValue
          : typeof value === 'number' && Number.isFinite(value)
            ? value
            : typeof min === 'number' && Number.isFinite(min)
              ? min
              : 0;
      const finalVal = clamp(fb);
      onValueChange(finalVal);
      setDraft(formatNumber(finalVal));
      return;
    }

    const parsed = parseRaw(trimmed);
    if (!Number.isFinite(parsed)) {
      const fb =
        typeof value === 'number' && Number.isFinite(value)
          ? value
          : typeof fallbackValue === 'number' && Number.isFinite(fallbackValue)
            ? fallbackValue
            : 0;
      setDraft(allowEmpty && value === null ? '' : formatNumber(fb));
      return;
    }

    const finalVal = clamp(parsed);
    onValueChange(finalVal);
    setDraft(formatNumber(finalVal));
  };

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const raw = e.target.value;
    setDraft(raw);

    const trimmed = raw.trim();
    if (trimmed === '') {
      if (allowEmpty) {
        onEmptyCommit?.();
      }
      return;
    }

    // 保留小数点/负号中间态，不强制回弹
    if (trimmed === '-' || trimmed === '.' || trimmed === '-.' || trimmed.endsWith('.')) {
      return;
    }

    const parsed = parseRaw(trimmed);
    if (!Number.isFinite(parsed)) return;

    // 仅在处于合法边界内时即时同步，避免打字过程（例如想输入 15 先敲到 1 而 min=10）被强制跳成 10
    const withinMin = typeof min !== 'number' || !Number.isFinite(min) || parsed >= min;
    const withinMax = typeof max !== 'number' || !Number.isFinite(max) || parsed <= max;
    if (withinMin && withinMax) {
      onValueChange(parsed);
    }
  };

  const handleFocus = (e: React.FocusEvent<HTMLInputElement>) => {
    setIsFocused(true);
    setDraft(formatNumber(value));
    onFocus?.(e);
  };

  const handleBlur = (e: React.FocusEvent<HTMLInputElement>) => {
    setIsFocused(false);
    commitDraft(e.target.value);
    onBlur?.(e);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      commitDraft(e.currentTarget.value);
    }
    onKeyDown?.(e);
  };

  return (
    <input
      {...rest}
      type="number"
      min={min}
      max={max}
      step={step}
      value={draft}
      onChange={handleChange}
      onFocus={handleFocus}
      onBlur={handleBlur}
      onKeyDown={handleKeyDown}
    />
  );
};

export default EditableNumberInput;
