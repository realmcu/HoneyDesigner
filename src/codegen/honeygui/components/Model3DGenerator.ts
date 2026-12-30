/**
 * hg_3d component code generator
 */
import { Component } from '../../../hml/types';
import { ComponentCodeGenerator, GeneratorContext } from './ComponentGenerator';
import { cLiteral } from '../../cLiteral';
import {
  get3DCameraFov,
  getPrimitive3DLightState,
  getPrimitive3DVfsPath,
  isPrimitive3DMode,
  toLite3DEngineFov,
} from '../../../shared/primitive3d';

export class Model3DGenerator implements ComponentCodeGenerator {

  /**
   * 内置图元的材质光照声明（模型级点光源）。关闭光照时不生成，引擎退回平面着色。
   */
  private generateLightDeclaration(component: Component): string {
    if (!isPrimitive3DMode(component.data)) {
      return '';
    }
    const light = getPrimitive3DLightState(component.data);
    if (!light.enabled) {
      return '';
    }
    const f = (value: number) => `${value.toFixed(3)}f`;
    const [lx, ly, lz] = light.position;
    let code = `// ${component.name} material lighting (${light.material})\n`;
    code += `static const l3_point_light_t ${component.id}_light = {\n`;
    code += `    .enabled = true,\n`;
    code += `    .ambient = ${f(light.ambient)},\n`;
    code += `    .diffuse = ${f(light.diffuse)},\n`;
    code += `    .specular = ${f(light.specular)},\n`;
    code += `    .shininess = ${f(light.shininess)},\n`;
    code += `    .position = {${f(lx)}, ${f(ly)}, ${f(lz)}},\n`;
    code += `};\n\n`;
    return code;
  }

  /**
   * Generate global transform callback and animation update callback
   */
  generateCallbacks(component: Component): string {
    const isPrimitive = isPrimitive3DMode(component.data);
    const modelPath = component.data?.modelPath || '';
    const ext = modelPath.split('.').pop()?.toLowerCase();
    
    if (!isPrimitive && ext !== 'obj' && ext !== 'gltf') {
      return '';
    }

    const callbackName = `${component.id}_global_cb`;
    const updateCallbackName = `${component.id}_update_animation`;
    
    // Camera and world coordinate configuration
    const cameraPosX = (component.data?.cameraPosX as number) ?? 0;
    const cameraPosY = (component.data?.cameraPosY as number) ?? 0;
    const cameraPosZ = (component.data?.cameraPosZ as number) ?? 0;
    const cameraLookX = (component.data?.cameraLookX as number) ?? 0;
    const cameraLookY = (component.data?.cameraLookY as number) ?? 0;
    const cameraLookZ = (component.data?.cameraLookZ as number) ?? 1;
    const worldX = (component.data?.worldX as number) ?? 0;
    const worldY = (component.data?.worldY as number) ?? 0;
    const worldZ = (component.data?.worldZ as number) ?? 30;
    const scale = Number(component.data?.scale ?? 5);
    
    // Interactive animation configuration
    const touchRotationEnabled = component.data?.touchRotationEnabled as boolean ?? false;
    const touchRotationAxis = (component.data?.touchRotationAxis as string) ?? 'y';
    const touchRotationSensitivity = Number(component.data?.touchRotationSensitivity ?? 5.0);
    const autoRotationEnabled = component.data?.autoRotationEnabled as boolean ?? false;
    const autoRotationAxis = (component.data?.autoRotationAxis as string) ?? 'y';
    const autoRotationSpeed = Number(component.data?.autoRotationSpeed ?? 1.0); // degrees/frame
    
    let code = '';
    
    // Generate static variables and update callback if interactive animation is enabled
    if (touchRotationEnabled || autoRotationEnabled) {
      code += `// ${component.name} animation state\n`;
      code += `static float ${component.id}_rot_angle = 0.0f;\n\n`;
      
      // Generate update callback
      code += `static void ${updateCallbackName}(void *param) {\n`;
      if (touchRotationEnabled) {
        // 定时器回调的 param 即 gui_lite3d_t*；触摸旋转只在控件当前屏幕区域内生效，
        // 区域由模型的屏幕矩形决定（随父容器位置/尺寸移动），避免多个 3D 控件触摸区域重叠。
        code += `    touch_info_t *tp = tp_get_info();\n`;
        code += `    l3_model_base_t *model = ((gui_lite3d_t *)param)->model;\n\n`;
        code += `    if (model != NULL && (tp->pressed || tp->pressing) && l3_model_on_click(model, tp->x, tp->y)) {\n`;

        // Generate axis-specific code, ensure correct float format
        const sensitivity = touchRotationSensitivity.toFixed(1);
        if (touchRotationAxis === 'x') {
          code += `        ${component.id}_rot_angle += tp->deltaY / ${sensitivity}f;\n`;
        } else if (touchRotationAxis === 'y') {
          code += `        ${component.id}_rot_angle += tp->deltaX / ${sensitivity}f;\n`;
        } else if (touchRotationAxis === 'z') {
          code += `        ${component.id}_rot_angle += tp->deltaX / ${sensitivity}f;\n`;
        }

        code += `    }\n`;
      } else {
        code += `    (void)param;\n`;
      }
      
      if (autoRotationEnabled) {
        const speed = autoRotationSpeed.toFixed(3);
        code += `    ${component.id}_rot_angle += ${speed}f;\n`;
      }
      
      code += `}\n\n`;
    }
    
    // Generate global transform callback
    // Lite3D 的 d = tan(fov / 2)，真实视角需换算成引擎参数（180 - fov）
    const engineFov = toLite3DEngineFov(get3DCameraFov(component.data));
    code = this.generateLightDeclaration(component) + code;
    code += `static void ${callbackName}(l3_model_base_t *this) {\n`;
    code += `    l3_camera_UVN_initialize(&this->camera, l3_4d_point(${cameraPosX}, ${cameraPosY}, ${cameraPosZ}), l3_4d_point(${cameraLookX}, ${cameraLookY}, ${cameraLookZ}), 1, 32767, ${engineFov}, this->viewPortWidth, this->viewPortHeight);\n`;
    
    // Get static rotation angles
    const staticRotationX = (component.data?.rotationX as number) ?? 0;
    const staticRotationY = (component.data?.rotationY as number) ?? 0;
    const staticRotationZ = (component.data?.rotationZ as number) ?? 0;
    
    // Generate world initialization based on animation axis
    if (touchRotationEnabled || autoRotationEnabled) {
      const axisMap = { x: 0, y: 1, z: 2 };
      const axis = touchRotationEnabled ? touchRotationAxis : autoRotationAxis;
      const axisIndex = axisMap[axis as keyof typeof axisMap] ?? 1;
      
      // Initialize rotation array (using static rotation angles as base)
      const rotations = [staticRotationX.toString(), staticRotationY.toString(), staticRotationZ.toString()];
      // Add dynamic rotation on the animation axis
      rotations[axisIndex] = `${staticRotationX !== 0 || staticRotationY !== 0 || staticRotationZ !== 0 ? rotations[axisIndex] + ' + ' : ''}${component.id}_rot_angle`;
      
      code += `    l3_world_initialize(&this->world, ${worldX}, ${worldY}, ${worldZ}, ${rotations[0]}, ${rotations[1]}, ${rotations[2]}, ${scale.toFixed(3)}f);\n`;
    } else {
      // No animation, use static rotation angles directly
      code += `    l3_world_initialize(&this->world, ${worldX}, ${worldY}, ${worldZ}, ${staticRotationX}, ${staticRotationY}, ${staticRotationZ}, ${scale.toFixed(3)}f);\n`;
    }
    
    code += `}\n\n`;
    
    return code;
  }

  generateCreation(component: Component, indent: number, context: GeneratorContext): string {
    const indentStr = '    '.repeat(indent);
    const parentRef = context.getParentRef(component);
    const { x, y, width, height } = component.position;

    const isPrimitive = isPrimitive3DMode(component.data);
    const modelPath = component.data?.modelPath || '';
    const drawType = component.data?.drawType || 'L3_DRAW_FRONT_AND_SORT';
    const ext = modelPath.split('.').pop()?.toLowerCase();

    // Strip assets/ prefix, ensure path starts with /
    let vfsPath = modelPath.replace(/^assets\//, '');
    if (!vfsPath.startsWith('/')) {
      vfsPath = '/' + vfsPath;
    }

    let code = '';

    if (isPrimitive || ext === 'obj' || ext === 'gltf') {
      const callbackName = `${component.id}_global_cb`;
      const updateCallbackName = `${component.id}_update_animation`;

      let binPath: string;
      if (isPrimitive) {
        // Built-in primitive descriptors are generated from HML at build time.
        binPath = getPrimitive3DVfsPath(component.data);
      } else {
        // Convert model file path to bin file path
        const pathParts = vfsPath.split('/');
        const fileName = pathParts[pathParts.length - 1];
        const baseName = fileName.replace(/\.(obj|gltf)$/i, '');
        const dirPath = pathParts.slice(0, -1).join('/');

        const binFileName = ext === 'obj' ? `desc_${baseName}.bin` : `gltf_desc_${baseName}.bin`;
        binPath = dirPath ? `${dirPath}/${binFileName}` : `/${binFileName}`;
      }

      code += `${indentStr}l3_model_base_t *${component.id}_model = l3_create_model_fs("${binPath}", ${drawType}, ${x}, ${y}, ${width}, ${height});\n`;
      code += `${indentStr}if (${component.id}_model) {\n`;
      if (isPrimitive && getPrimitive3DLightState(component.data).enabled) {
        code += `${indentStr}    l3_set_point_light(${component.id}_model, &${component.id}_light);\n`;
      }
      code += `${indentStr}    l3_set_global_transform(${component.id}_model, (l3_global_transform_cb)${callbackName});\n`;
      code += `${indentStr}    gui_lite3d_t *${component.id} = gui_lite3d_create(${parentRef}, ${cLiteral(component.name)}, ${component.id}_model, 0, 0, ${width}, ${height});\n`;
      
      // Add timer if interactive animation is enabled
      const touchRotationEnabled = component.data?.touchRotationEnabled as boolean ?? false;
      const autoRotationEnabled = component.data?.autoRotationEnabled as boolean ?? false;
      
      if (touchRotationEnabled || autoRotationEnabled) {
        code += `${indentStr}    gui_obj_create_timer(GUI_BASE(${component.id}), 10, true, ${updateCallbackName});\n`;
      }
      code += `${indentStr}    GUI_UNUSED(${component.id});\n`;
      code += `${indentStr}}\n`;
    } else {
      code += `${indentStr}// Warning: unsupported 3D model format: ${ext}\n`;
    }

    return code;
  }

  generatePropertySetters(component: Component, indent: number, context: GeneratorContext): string {
    const indentStr = '    '.repeat(indent);
    let code = '';

    // Visibility
    if (component.visible === false) {
      code += `${indentStr}gui_obj_hidden((gui_obj_t *)${component.id}, true);\n`;
    }

    return code;
  }
}
