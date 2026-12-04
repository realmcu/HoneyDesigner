import React, { useState } from 'react';
import { PropertyPanelProps } from './types';
import { BaseProperties } from './BaseProperties';
import { PropertyEditor } from './PropertyEditor';
import { EventsPanel } from './EventsPanel';
import { CollapsibleGroup } from './CollapsibleGroup';
import { HelpIcon } from './HelpIcon';
import { t } from '../../i18n';

export const Hg3DProperties: React.FC<PropertyPanelProps> = ({ component, onUpdate, components }) => {
  const [activeTab, setActiveTab] = useState<'properties' | 'events'>('properties');
  
  // 保存当前正在编辑的组件 ID（用于异步操作时确保操作应用到正确的组件）
  const componentIdRef = React.useRef(component.id);
  
  // 组件切换时更新 ref
  React.useEffect(() => {
    componentIdRef.current = component.id;
  }, [component.id]);

  const handleBrowseModel = () => {
    window.vscodeAPI?.postMessage({
      command: 'browseFile',
      componentId: componentIdRef.current,
      propertyName: 'modelPath',
      filters: {
        [t('3D Model')]: ['obj', 'gltf', 'glb']
      }
    });
  };

  return (
    <>
      <div className="properties-tabs">
        <button
          className={activeTab === 'properties' ? 'active' : ''}
          onClick={() => setActiveTab('properties')}
        >
          {t('Properties')}
        </button>
        <button
          className={activeTab === 'events' ? 'active' : ''}
          onClick={() => setActiveTab('events')}
        >
          {t('Events')}
        </button>
      </div>

      <div className="properties-content">
        {activeTab === 'properties' && (
          <>
            <BaseProperties component={component} onUpdate={onUpdate} components={components} />

            {/* 内容 */}
            <CollapsibleGroup title={t('Content')}>
              <div className="property-item">
                <label>
                  {t('Model Path')}
                  <HelpIcon title={`${t('OBJ format: MTL material and textures must be in the same directory')}\n${t('GLTF format: BIN file and textures must be in the same directory')}`} />
                </label>
                <div className="property-inline">
                  <PropertyEditor
                    type="string"
                    value={component.data?.modelPath}
                    onChange={(value) => onUpdate({ data: { ...component.data, modelPath: value } })}
                    title="assets/model.obj"
                  />
                  <button
                    onClick={handleBrowseModel}
                    className="prop-btn is-primary"
                    title={t('Browse')}
                  >
                    📁
                  </button>
                </div>
              </div>

              <div className="property-item">
                <label>{t('Draw Type')} <HelpIcon title={t('Front only / Front and back / Front and sort (default)')} /></label>
                <PropertyEditor
                  type="select"
                  value={component.data?.drawType ?? 'L3_DRAW_FRONT_AND_SORT'}
                  onChange={(value) => onUpdate({ data: { ...component.data, drawType: value } })}
                  options={['L3_DRAW_FRONT_ONLY', 'L3_DRAW_FRONT_AND_BACK', 'L3_DRAW_FRONT_AND_SORT']}
                />
              </div>
            </CollapsibleGroup>

            {/* 样式 - 相机设置 */}
            <CollapsibleGroup title={t('Style')} cacheKey="3d-style">

              <div className="property-item">
                <label>{t('Camera Position')}</label>
                <div className="property-axis-grid is-3">
                  <div className="property-axis">
                    <span className="property-axis-label">X</span>
                    <PropertyEditor
                      type="number"
                      value={component.data?.cameraPosX ?? 0}
                      onChange={(value) => onUpdate({ data: { ...component.data, cameraPosX: value } })}
                    />
                  </div>
                  <div className="property-axis">
                    <span className="property-axis-label">Y</span>
                    <PropertyEditor
                      type="number"
                      value={component.data?.cameraPosY ?? 0}
                      onChange={(value) => onUpdate({ data: { ...component.data, cameraPosY: value } })}
                    />
                  </div>
                  <div className="property-axis">
                    <span className="property-axis-label">Z</span>
                    <PropertyEditor
                      type="number"
                      value={component.data?.cameraPosZ ?? 0}
                      onChange={(value) => onUpdate({ data: { ...component.data, cameraPosZ: value } })}
                    />
                  </div>
                </div>
              </div>

              <div className="property-item">
                <label>{t('Camera Direction')}</label>
                <div className="property-axis-grid is-3">
                  <div className="property-axis">
                    <span className="property-axis-label">X</span>
                    <PropertyEditor
                      type="number"
                      value={component.data?.cameraLookX ?? 0}
                      onChange={(value) => onUpdate({ data: { ...component.data, cameraLookX: value } })}
                    />
                  </div>
                  <div className="property-axis">
                    <span className="property-axis-label">Y</span>
                    <PropertyEditor
                      type="number"
                      value={component.data?.cameraLookY ?? 0}
                      onChange={(value) => onUpdate({ data: { ...component.data, cameraLookY: value } })}
                    />
                  </div>
                  <div className="property-axis">
                    <span className="property-axis-label">Z</span>
                    <PropertyEditor
                      type="number"
                      value={component.data?.cameraLookZ ?? 1}
                      onChange={(value) => onUpdate({ data: { ...component.data, cameraLookZ: value } })}
                    />
                  </div>
                </div>
              </div>
            </CollapsibleGroup>

            {/* 变换 - 世界坐标 */}
            <CollapsibleGroup title={t('Transform')} defaultCollapsed={true}>

              <div className="property-item">
                <label>{t('Translation')}</label>
                <div className="property-axis-grid is-3">
                  <div className="property-axis">
                    <span className="property-axis-label">X</span>
                    <PropertyEditor
                      type="number"
                      value={component.data?.worldX ?? 0}
                      onChange={(value) => onUpdate({ data: { ...component.data, worldX: value } })}
                    />
                  </div>
                  <div className="property-axis">
                    <span className="property-axis-label">Y</span>
                    <PropertyEditor
                      type="number"
                      value={component.data?.worldY ?? 0}
                      onChange={(value) => onUpdate({ data: { ...component.data, worldY: value } })}
                    />
                  </div>
                  <div className="property-axis">
                    <span className="property-axis-label">Z</span>
                    <PropertyEditor
                      type="number"
                      value={component.data?.worldZ ?? 30}
                      onChange={(value) => onUpdate({ data: { ...component.data, worldZ: value } })}
                    />
                  </div>
                </div>
              </div>

              <div className="property-item">
                <label>{t('Rotation (degrees)')}</label>
                <div className="property-axis-grid is-3">
                  <div className="property-axis" title={t('X-axis')}>
                    <span className="property-axis-label">X</span>
                    <PropertyEditor
                      type="number"
                      value={component.data?.rotationX ?? 0}
                      onChange={(value) => onUpdate({ data: { ...component.data, rotationX: value } })}
                    />
                  </div>
                  <div className="property-axis" title={t('Y-axis')}>
                    <span className="property-axis-label">Y</span>
                    <PropertyEditor
                      type="number"
                      value={component.data?.rotationY ?? 0}
                      onChange={(value) => onUpdate({ data: { ...component.data, rotationY: value } })}
                    />
                  </div>
                  <div className="property-axis" title={t('Z-axis')}>
                    <span className="property-axis-label">Z</span>
                    <PropertyEditor
                      type="number"
                      value={component.data?.rotationZ ?? 0}
                      onChange={(value) => onUpdate({ data: { ...component.data, rotationZ: value } })}
                    />
                  </div>
                </div>
              </div>

              <div className="property-item">
                <label>{t('Scale')}</label>
                <PropertyEditor
                  type="number"
                  value={component.data?.scale ?? 5}
                  onChange={(value) => onUpdate({ data: { ...component.data, scale: value } })}
                />
              </div>
            </CollapsibleGroup>

            {/* 交互动画 */}
            <CollapsibleGroup title={t('Interaction')}>

              <div className="property-item">
                <label>
                  {t('Enable Touch Rotation')}
                  <HelpIcon title={t('In designer, use middle mouse button to preview; on device, responds to touch')} />
                </label>
                <input
                  type="checkbox"
                  checked={component.data?.touchRotationEnabled ?? false}
                  onChange={(e) => onUpdate({ data: { ...component.data, touchRotationEnabled: e.target.checked } })}
                />
              </div>

              {component.data?.touchRotationEnabled && (
                <>
                  <div className="property-item">
                    <label>{t('Rotation Axis')}</label>
                    <PropertyEditor
                      type="select"
                      value={component.data?.touchRotationAxis ?? 'y'}
                      onChange={(value) => onUpdate({ data: { ...component.data, touchRotationAxis: value } })}
                      options={['x', 'y', 'z']}
                    />
                  </div>

                  <div className="property-item">
                    <label>{t('Sensitivity')} <HelpIcon title={t('Higher value = slower rotation (default 5.0)')} /></label>
                    <PropertyEditor
                      type="number"
                      value={component.data?.touchRotationSensitivity ?? 5.0}
                      onChange={(value) => onUpdate({ data: { ...component.data, touchRotationSensitivity: value } })}
                    />
                  </div>
                </>
              )}

              <div className="property-item">
                <label>{t('Enable Auto Rotation')}</label>
                <input
                  type="checkbox"
                  checked={component.data?.autoRotationEnabled ?? false}
                  onChange={(e) => onUpdate({ data: { ...component.data, autoRotationEnabled: e.target.checked } })}
                />
              </div>

              {component.data?.autoRotationEnabled && (
                <>
                  <div className="property-item">
                    <label>{t('Rotation Axis')}</label>
                    <PropertyEditor
                      type="select"
                      value={component.data?.autoRotationAxis ?? 'y'}
                      onChange={(value) => onUpdate({ data: { ...component.data, autoRotationAxis: value } })}
                      options={['x', 'y', 'z']}
                    />
                  </div>

                  <div className="property-item">
                    <label>{t('Rotation Speed')} <HelpIcon title={t('Rotation angle per frame, positive = counterclockwise (default 1.0)')} /></label>
                    <PropertyEditor
                      type="number"
                      value={component.data?.autoRotationSpeed ?? 1.0}
                      onChange={(value) => onUpdate({ data: { ...component.data, autoRotationSpeed: value } })}
                    />
                  </div>
                </>
              )}
            </CollapsibleGroup>
          </>
        )}

        {activeTab === 'events' && (
          <EventsPanel component={component} onUpdate={onUpdate} />
        )}
      </div>
    </>
  );
};
