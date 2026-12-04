import React from 'react';
import { Trash2 } from 'lucide-react';
import { NumberInput } from '../NumberInput';
import { COLOR_SWATCH_STYLE } from './PropertyEditor';
import { t } from '../../i18n';

export interface GradientStop {
  position: number;  // 0.0 - 1.0
  color: string;     // #RRGGBB
}

interface GradientStopsEditorProps {
  stops: GradientStop[];
  onChange: (stops: GradientStop[]) => void;
  /** 新增色标的默认颜色 */
  defaultColor?: string;
  /** 色标数量上限，达到后禁用添加按钮 */
  maxStops?: number;
  /** 渲染在添加按钮与色标列表之间（提示、角度等附加设置） */
  children?: React.ReactNode;
}

/**
 * 渐变色标列表编辑器（添加 / 修改位置与颜色 / 删除）
 */
export const GradientStopsEditor: React.FC<GradientStopsEditorProps> = ({ stops, onChange, defaultColor = '#007acc', maxStops, children }) => {
  const canAdd = maxStops === undefined || stops.length < maxStops;

  const handleAdd = () => {
    if (!canAdd) {
      return;
    }
    onChange([...stops, { position: stops.length === 0 ? 0 : 1, color: defaultColor }]);
  };

  const handleRemove = (index: number) => {
    onChange(stops.filter((_, i) => i !== index));
  };

  const handleUpdate = (index: number, field: 'position' | 'color', value: any) => {
    const next = [...stops];
    next[index] = { ...next[index], [field]: value };
    onChange(next);
  };

  return (
    <>
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: '8px' }}>
        <button
          type="button"
          className="prop-btn is-primary"
          onClick={handleAdd}
          disabled={!canAdd}
          title={canAdd ? undefined : t('Maximum color stops reached', String(maxStops))}
        >
          + {t('Add Color Stop')}
        </button>
      </div>

      {children}

      {stops.length === 0 ? (
        <div className="property-hint" style={{ padding: '12px', textAlign: 'center' }}>
          {t('Click Add Color Stop to configure gradient')}
        </div>
      ) : (
        <div className="prop-fields">
          {stops.map((stop, index) => (
            <div
              key={index}
              className="prop-card"
              style={{ display: 'flex', alignItems: 'flex-end', gap: '8px', border: 'none' }}
            >
              <div className="prop-field" style={{ flex: '1 1 0' }}>
                <label style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {t('Position (0-1)')}
                </label>
                <NumberInput
                  min={0}
                  max={1}
                  emptyValue={0}
                  value={stop.position}
                  onChange={(v) => handleUpdate(index, 'position', v)}
                  className="prop-input"
                />
              </div>
              <div className="prop-field" style={{ flex: '2 1 0' }}>
                <label>
                  {t('Color')}
                </label>
                <div className="property-inline">
                  <input
                    type="color"
                    value={stop.color}
                    onChange={(e) => handleUpdate(index, 'color', e.target.value)}
                    style={COLOR_SWATCH_STYLE}
                  />
                  <input
                    type="text"
                    value={stop.color}
                    onChange={(e) => handleUpdate(index, 'color', e.target.value)}
                    className="prop-input"
                  />
                </div>
              </div>
              <button
                type="button"
                className="prop-icon-btn"
                style={{ marginBottom: '2px' }}
                onClick={() => handleRemove(index)}
                title={t('Delete this color stop')}
                aria-label={t('Delete this color stop')}
              >
                <Trash2 size={13} />
              </button>
            </div>
          ))}
        </div>
      )}
    </>
  );
};
