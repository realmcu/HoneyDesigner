import React, { useRef, useState, useEffect } from 'react';
import { PropertyEditorProps } from './types';

// 间距由属性行（.property-item）统一控制，控件本身不带外边距
const inputStyle: React.CSSProperties = {
  width: '100%',
  padding: '0 6px',
  backgroundColor: 'var(--vscode-input-background)',
  color: 'var(--vscode-input-foreground)',
  border: '1px solid var(--vscode-input-border)',
  borderRadius: '2px',
};

/** 颜色色块：与输入框同高 */
export const COLOR_SWATCH_STYLE: React.CSSProperties = {
  width: '24px',
  height: '24px',
  padding: 0,
  border: '1px solid var(--vscode-input-border, transparent)',
  borderRadius: '2px',
  background: 'none',
};

export const PropertyEditor: React.FC<PropertyEditorProps> = ({
  type,
  value,
  onChange,
  options,
  disabled,
  title,
  hint,
  min,
  max,
  step,
  placeholder
}) => {
  const inputRef = useRef<HTMLInputElement>(null);
  const colorTextRef = useRef<HTMLInputElement>(null);
  const disabledStyle = disabled ? { opacity: 0.6, cursor: 'not-allowed' } : {};

  // text 类型使用本地 state 缓冲，避免受控输入在 store 更新时丢失空格
  const [localText, setLocalText] = useState<string>(value ?? '');
  const isComposingRef = useRef(false); // 处理中文输入法

  // number 类型使用本地 state 缓冲：空值时不立即触发保存，失焦时才提交
  const [localNumber, setLocalNumber] = useState<string>(
    value !== undefined && value !== null && value !== '' ? String(value) : ''
  );
  // 在 onFocus 时捕获 onChange，防止点击其他控件时 onChange 已变为新控件的更新函数
  const onChangeCapturedRef = useRef<((value: any) => void) | null>(null);

  // 外部 value 变化时同步本地 state（仅在非编辑状态下同步）
  const isFocusedRef = useRef(false);
  useEffect(() => {
    if (!isFocusedRef.current) {
      setLocalText(value ?? '');
      setLocalNumber(value !== undefined && value !== null && value !== '' ? String(value) : '');
    }
  }, [value]);

  // 辅助函数：标准化颜色值为 6 位 RGB 格式
  const normalizeColor = (color: string): string => {
    if (!color || !color.startsWith('#')) return color;
    const hex = color.slice(1).toUpperCase();
    
    // 8 位 RGBA -> 6 位 RGB（去掉 Alpha 通道）
    if (hex.length === 8) {
      return '#' + hex.slice(0, 6);
    }
    
    // 3 位 RGB -> 6 位 RGB
    if (hex.length === 3) {
      return '#' + hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
    }
    
    // 6 位 RGB 保持不变
    if (hex.length === 6) {
      return '#' + hex;
    }
    
    return color;
  };

  switch (type) {
    case 'boolean':
      return (
        <input
          type="checkbox"
          checked={!!value}
          onChange={(e) => onChange(e.target.checked)}
          disabled={disabled}
          title={title}
        />
      );

    case 'number':
      return (
        <input
          ref={inputRef}
          type="number"
          value={localNumber}
          min={min}
          max={max}
          step={step}
          placeholder={placeholder}
          onChange={(e) => {
            const val = e.target.value;
            setLocalNumber(val);
            // 空值或仅输入负号时，不触发保存，等待失焦时再提交
            if (val === '' || val === '-') {
              return;
            }
            let num = parseFloat(val);
            if (!isNaN(num)) {
              if (min !== undefined && num < min) num = min;
              if (max !== undefined && num > max) num = max;
              onChange(num);
            }
          }}
          onBlur={(e) => {
            isFocusedRef.current = false;
            const rawVal = e.target.value;
            if (rawVal === '' || isNaN(parseFloat(rawVal))) {
              // 仅在空值/无效值时才提交默认值，使用聚焦时捕获的 onChange（对应被编辑的控件）
              let val = min !== undefined ? min : 0;
              if (max !== undefined && val > max) val = max;
              const commit = onChangeCapturedRef.current ?? onChange;
              commit(val);
            }
            // 有效值在 onChange（typing）时已实时提交，blur 不重复提交，防止切换控件时误更新新控件
            onChangeCapturedRef.current = null;
            // 同步显示为当前 value，确保切换控件后显示新控件的正确值
            setLocalNumber(value !== undefined && value !== null && value !== '' ? String(value) : '');
          }}
          onFocus={(e) => {
            isFocusedRef.current = true;
            onChangeCapturedRef.current = onChange; // 捕获此刻的 onChange（对应当前被编辑的控件）
            e.target.select();
          }}
          disabled={disabled}
          title={title}
          style={{ ...inputStyle, ...disabledStyle }}
        />
      );

    case 'color':
      return (
        <div>
          <div className="property-inline">
            <input
              type="color"
              value={normalizeColor(value || '#000000')}
              onChange={(e) => onChange(e.target.value)}
              disabled={disabled}
              style={COLOR_SWATCH_STYLE}
            />
            <input
              ref={colorTextRef}
              type="text"
              value={value || ''}
              onChange={(e) => {
                const input = e.target.value;
                // 允许空值或正在输入 # 开头
                if (input === '' || input === '#') {
                  onChange(input);
                  return;
                }
                // 验证格式：# + 最多6位十六进制字符
                if (/^#[0-9A-Fa-f]{0,6}$/.test(input)) {
                  onChange(input.toUpperCase());
                }
                // 如果输入超过7位（# + 6位），截断为7位
                else if (input.startsWith('#') && input.length > 7) {
                  onChange(input.slice(0, 7).toUpperCase());
                }
              }}
              onBlur={(e) => {
                // 失焦时自动标准化为 6 位 RGB 格式
                const normalized = normalizeColor(e.target.value);
                if (normalized !== e.target.value) {
                  onChange(normalized);
                }
              }}
              disabled={disabled}
              placeholder="#RRGGBB"
              maxLength={7}
              style={{ ...inputStyle, flex: 1, ...disabledStyle }}
            />
          </div>
          {hint && (
            <div className="property-hint" style={{ marginTop: '4px' }}>
              {hint}
            </div>
          )}
        </div>
      );

    case 'select':
      return (
        <select
          value={value || ''}
          onChange={(e) => onChange(e.target.value)}
          disabled={disabled}
          style={{ ...inputStyle, ...disabledStyle }}
        >
          {options?.map((option: string | { value: string; label: string }) => {
            const optionValue = typeof option === 'string' ? option : option.value;
            const optionLabel = typeof option === 'string' ? option : option.label;
            return (
              <option key={optionValue} value={optionValue}>
                {optionLabel}
              </option>
            );
          })}
        </select>
      );

    default:
      return (
        <input
          ref={inputRef}
          type="text"
          value={localText}
          placeholder={placeholder}
          onChange={(e) => {
            setLocalText(e.target.value);
            // 非输入法组合状态下实时提交（保证画布预览同步）
            if (!isComposingRef.current) {
              onChange(e.target.value);
            }
          }}
          onCompositionStart={() => { isComposingRef.current = true; }}
          onCompositionEnd={(e) => {
            isComposingRef.current = false;
            onChange((e.target as HTMLInputElement).value);
          }}
          onFocus={() => { isFocusedRef.current = true; }}
          onBlur={(e) => {
            isFocusedRef.current = false;
            onChange(e.target.value);
          }}
          disabled={disabled}
          title={title}
          style={{ ...inputStyle, ...disabledStyle }}
        />
      );
  }
};
