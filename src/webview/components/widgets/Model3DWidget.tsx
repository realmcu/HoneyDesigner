import React, { useEffect, useRef, useState } from 'react';
import { WidgetProps } from './types';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { MTLLoader } from 'three/examples/jsm/loaders/MTLLoader.js';
import { useWebviewUri } from '../../hooks/useWebviewUri';
import { t } from '../../i18n';
import {
  buildPrimitive3DGeometry,
  get3DCameraFov,
  getPrimitive3DKey,
  getPrimitive3DLightPosition,
  getPrimitive3DLightState,
  getPrimitive3DSpec,
  isPrimitive3DMode,
  parsePrimitive3DColor,
  type Primitive3DLightState,
  type Primitive3DSpec,
} from '../../../shared/primitive3d';
import { Model3DBounds, publishModel3DBounds } from '../../utils/model3DBounds';
/** 空组件时可直接选择的示例模型 */
const BUILTIN_3D_SAMPLES: Array<{ id: string; label: string }> = [
  { id: 'box_textured', label: 'Textured Box' },
  { id: 'fox', label: 'Fox Sample' },
];

/**
 * 内置图元预览着色器：逐像素复刻 Lite3D 的点光照公式（环境光 + 漫反射 + Phong 高光），
 * 关闭光照时按面法线 |nz| 平面着色。在 Three 视图空间中计算，输出值直接作为 sRGB 写入画布，
 * 与引擎按 8 位色值计算的结果一致。
 */
const PRIMITIVE_VERTEX_SHADER = `
attribute vec3 aFaceNormal;
varying vec3 vViewPos;
varying vec3 vViewNormal;
varying vec3 vFaceNormal;
void main() {
  vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
  vViewPos = mvPosition.xyz;
  vViewNormal = normalize(normalMatrix * normal);
  vFaceNormal = normalize(normalMatrix * aFaceNormal);
  gl_Position = projectionMatrix * mvPosition;
}
`;

const PRIMITIVE_FRAGMENT_SHADER = `
uniform float uLit;
uniform vec3 uBaseColor;
uniform float uEmissive;
uniform float uAmbient;
uniform float uDiffuse;
uniform float uSpecular;
uniform float uShininess;
uniform vec3 uLightPos;
varying vec3 vViewPos;
varying vec3 vViewNormal;
varying vec3 vFaceNormal;
void main() {
  vec3 color;
  if (uLit > 0.5) {
    vec3 n = normalize(vViewNormal);
    vec3 l = uLightPos - vViewPos;
    float lightLenSq = dot(l, l);
    float diffuse = uAmbient;
    float specular = 0.0;
    if (lightLenSq > 0.0001) {
      vec3 ld = l * inversesqrt(lightLenSq);
      float ndotl = dot(n, ld);
      if (ndotl > 0.0) {
        diffuse = min(1.0, diffuse + uDiffuse * ndotl);
        if (uSpecular > 0.0) {
          vec3 r = reflect(-ld, n);
          float rdotv = max(dot(r, vec3(0.0, 0.0, 1.0)), 0.0);
          specular = min(1.0, uSpecular * pow(rdotv, uShininess));
        }
      }
    }
    color = min(uBaseColor * diffuse + vec3(specular), vec3(1.0));
  } else {
    float nz = abs(normalize(vFaceNormal).z);
    float intensity = min(1.0, max(0.5, nz) + uEmissive);
    color = uBaseColor * intensity;
  }
  gl_FragColor = vec4(color, 1.0);
}
`;

function createPrimitiveMaterial(spec: Primitive3DSpec, light: Primitive3DLightState): THREE.ShaderMaterial {
  const [red, green, blue] = parsePrimitive3DColor(spec.color);
  return new THREE.ShaderMaterial({
    vertexShader: PRIMITIVE_VERTEX_SHADER,
    fragmentShader: PRIMITIVE_FRAGMENT_SHADER,
    uniforms: {
      uLit: { value: light.enabled ? 1 : 0 },
      uBaseColor: { value: new THREE.Vector3(red / 255, green / 255, blue / 255) },
      uEmissive: { value: spec.emissive },
      // 引擎把自发光叠加到环境光上（先钳制到 1）。
      uAmbient: { value: Math.min(1, light.ambient + spec.emissive) },
      uDiffuse: { value: light.diffuse },
      uSpecular: { value: light.specular },
      uShininess: { value: light.shininess },
      // 引擎视图空间 (x, y, z) 对应 Three 视图空间 (x, -y, -z)。
      uLightPos: {
        value: new THREE.Vector3(light.position[0], -light.position[1], -light.position[2]),
      },
    },
  });
}

/** 顶点数不多的模型逐顶点投影可得到更贴合轮廓的选中框；大模型退化为几何包围盒。 */
const EXACT_BOUNDS_VERTEX_LIMIT = 4096;
const _boundsSize = new THREE.Vector2();
const _cameraPoint = new THREE.Vector3();
const _projectedPoint = new THREE.Vector3();
const _modelPoint = new THREE.Vector3();

/**
 * 将 holder 内网格投影到组件本地像素坐标，返回裁切到视口内的可见模型包围框。
 * 必须在 holder 动画变换和相机矩阵更新之后调用。
 */
function measureProjectedModelBounds(
  model: THREE.Object3D,
  camera: THREE.PerspectiveCamera,
  width: number,
  height: number,
): Model3DBounds | null {
  if (width <= 0 || height <= 0) {
    return null;
  }

  model.updateWorldMatrix(true, true);
  camera.updateMatrixWorld();

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let hasProjectedPoint = false;

  const projectPoint = () => {
    _cameraPoint.copy(_modelPoint).applyMatrix4(camera.matrixWorldInverse);
    // 相机背面或近裁面之后的点投影会翻转，不能参与包围框计算。
    if (_cameraPoint.z >= -camera.near || _cameraPoint.z <= -camera.far) {
      return;
    }
    _projectedPoint.copy(_modelPoint).project(camera);
    if (!Number.isFinite(_projectedPoint.x) || !Number.isFinite(_projectedPoint.y)) {
      return;
    }
    const x = (_projectedPoint.x * 0.5 + 0.5) * width;
    const y = (-_projectedPoint.y * 0.5 + 0.5) * height;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
    hasProjectedPoint = true;
  };

  model.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh || !mesh.visible || !mesh.geometry) {
      return;
    }

    const geometry = mesh.geometry;
    const position = geometry.getAttribute('position');
    if (!position) {
      return;
    }

    if (position.count > 0 && position.count <= EXACT_BOUNDS_VERTEX_LIMIT) {
      for (let i = 0; i < position.count; i++) {
        _modelPoint.fromBufferAttribute(position, i).applyMatrix4(mesh.matrixWorld);
        projectPoint();
      }
      return;
    }

    if (!geometry.boundingBox) {
      geometry.computeBoundingBox();
    }
    const box = geometry.boundingBox;
    if (!box) {
      return;
    }
    for (let ix = 0; ix < 2; ix++) {
      for (let iy = 0; iy < 2; iy++) {
        for (let iz = 0; iz < 2; iz++) {
          _modelPoint.set(
            ix ? box.max.x : box.min.x,
            iy ? box.max.y : box.min.y,
            iz ? box.max.z : box.min.z,
          ).applyMatrix4(mesh.matrixWorld);
          projectPoint();
        }
      }
    }
  });

  if (!hasProjectedPoint) {
    return null;
  }

  // WebGL 只显示组件视口内的内容，选框也必须裁切在视口内；留 2px 视觉呼吸空间。
  const padding = 2;
  const left = Math.max(0, Math.floor(Math.min(width, minX) - padding));
  const top = Math.max(0, Math.floor(Math.min(height, minY) - padding));
  const right = Math.min(width, Math.ceil(Math.max(0, maxX) + padding));
  const bottom = Math.min(height, Math.ceil(Math.max(0, maxY) + padding));

  if (right <= left || bottom <= top) {
    return null;
  }
  return {
    x: left,
    y: top,
    width: right - left,
    height: bottom - top,
  };
}

/**
 * 画布会同时预览工程内所有页面的 3D 组件，每个组件各建一个 WebGLRenderer 会耗尽
 * 浏览器的 WebGL context 配额（Chromium 约 16 个），被回收的画布会留下白色方块。
 * 所有组件共享一个离屏 WebGLRenderer，再把这一帧复制到各自透明的 2D canvas。
 * 2D canvas 不占用 WebGL context，透明边缘仍由浏览器正常合成。
 */
let sharedPreviewRenderer: THREE.WebGLRenderer | null = null;
let sharedPreviewRendererUsers = 0;

function acquirePreviewRenderer(): THREE.WebGLRenderer {
  if (!sharedPreviewRenderer) {
    sharedPreviewRenderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
      premultipliedAlpha: true,
      preserveDrawingBuffer: true,
    });
    sharedPreviewRenderer.setClearColor(0x000000, 0);
  }
  sharedPreviewRendererUsers += 1;
  return sharedPreviewRenderer;
}

function releasePreviewRenderer(): void {
  sharedPreviewRendererUsers = Math.max(0, sharedPreviewRendererUsers - 1);
  if (sharedPreviewRendererUsers === 0 && sharedPreviewRenderer) {
    sharedPreviewRenderer.dispose();
    sharedPreviewRenderer.forceContextLoss();
    sharedPreviewRenderer = null;
  }
}

function renderPreviewFrame(
  renderer: THREE.WebGLRenderer,
  canvas: HTMLCanvasElement,
  scene: THREE.Scene,
  camera: THREE.PerspectiveCamera,
  width: number,
  height: number,
): void {
  renderer.setPixelRatio(window.devicePixelRatio);
  renderer.setSize(width, height);
  renderer.render(scene, camera);

  // drawImage 必须紧跟 render：合成前读取共享缓冲区，并先清掉上一帧的透明区域。
  const backingWidth = renderer.domElement.width;
  const backingHeight = renderer.domElement.height;
  if (canvas.width !== backingWidth) {
    canvas.width = backingWidth;
  }
  if (canvas.height !== backingHeight) {
    canvas.height = backingHeight;
  }
  const context = canvas.getContext('2d');
  if (!context) {
    return;
  }
  context.clearRect(0, 0, backingWidth, backingHeight);
  context.drawImage(renderer.domElement, 0, 0, backingWidth, backingHeight);
}

export const Model3DWidget: React.FC<WidgetProps> = ({ component, style, handlers }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const sizeRef = useRef({ width: component.position.width, height: component.position.height });
  const modelRef = useRef<THREE.Object3D | null>(null);
  const primitiveMaterialRef = useRef<THREE.ShaderMaterial | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [sampleThumbnails, setSampleThumbnails] = useState<Record<string, string>>({});
  
  // 交互动画状态
  const isDraggingRef = useRef(false);
  const lastMousePosRef = useRef({ x: 0, y: 0 });
  const rotationAngleRef = useRef({ x: 0, y: 0, z: 0 });
  
  const modelPath = component.data?.modelPath as string;
  const isPrimitive = isPrimitive3DMode(component.data);
  const primitiveKey = isPrimitive ? getPrimitive3DKey(component.data) : '';
  const primitiveShaderKey = isPrimitive
    ? (() => {
        const spec = getPrimitive3DSpec(component.data);
        return `${spec.material}:${spec.lighting ? 1 : 0}`;
      })()
    : '';
  
  // 自动查找同名MTL文件（将 .obj 替换为 .mtl）
  const autoMtlPath = modelPath && modelPath.toLowerCase().endsWith('.obj')
    ? modelPath.replace(/\.obj$/i, '.mtl')
    : undefined;
  
  // 转换为 webview URI
  const modelUri = useWebviewUri(modelPath);
  const mtlUri = useWebviewUri(autoMtlPath);
  
  const worldX = (component.data?.worldX as number) ?? 0;
  const worldY = (component.data?.worldY as number) ?? 0;
  const worldZ = (component.data?.worldZ as number) ?? 30;
  const rotationX = ((component.data?.rotationX as number) ?? 0) * Math.PI / 180;
  const rotationY = ((component.data?.rotationY as number) ?? 0) * Math.PI / 180;
  const rotationZ = ((component.data?.rotationZ as number) ?? 0) * Math.PI / 180;
  const scale = (component.data?.scale as number) ?? 5;
  const cameraPosX = (component.data?.cameraPosX as number) ?? 0;
  const cameraPosY = (component.data?.cameraPosY as number) ?? 0;
  const cameraPosZ = (component.data?.cameraPosZ as number) ?? 0;
  const cameraLookX = (component.data?.cameraLookX as number) ?? 0;
  const cameraLookY = (component.data?.cameraLookY as number) ?? 0;
  const cameraLookZ = (component.data?.cameraLookZ as number) ?? 1;
  const cameraFov = get3DCameraFov(component.data); // 真实垂直视角；引擎侧由代码生成换算

  // 画布 R/S 变换高频写回数据时，动画循环从这里读取最新变换，
  // 不再重建 WebGLRenderer/重新加载模型。
  const transformRef = useRef({
    worldX,
    worldY,
    worldZ,
    rotationX,
    rotationY,
    rotationZ,
    scale,
  });
  
  // 交互动画配置
  const touchRotationEnabled = component.data?.touchRotationEnabled as boolean ?? false;
  const touchRotationAxis = (component.data?.touchRotationAxis as string) ?? 'y';
  const touchRotationSensitivity = (component.data?.touchRotationSensitivity as number) ?? 5.0;
  const autoRotationEnabled = component.data?.autoRotationEnabled as boolean ?? false;
  const autoRotationAxis = (component.data?.autoRotationAxis as string) ?? 'y';
  const autoRotationSpeed = (component.data?.autoRotationSpeed as number) ?? 1.0; // 角度/帧

  useEffect(() => {
    transformRef.current = {
      worldX,
      worldY,
      worldZ,
      rotationX,
      rotationY,
      rotationZ,
      scale,
    };
  }, [worldX, worldY, worldZ, rotationX, rotationY, rotationZ, scale]);

  // 空组件里展示内置示例的预览图
  useEffect(() => {
    const api = (window as any).vscodeAPI;
    api?.postMessage({ command: 'get3DSampleCatalog' });
    const onCatalog = (event: Event) => {
      const samples = (event as CustomEvent).detail as Array<{ id: string; thumbnail?: string }>;
      const next: Record<string, string> = {};
      for (const sample of samples || []) {
        if (sample?.thumbnail) {
          next[sample.id] = sample.thumbnail;
        }
      }
      setSampleThumbnails(next);
    };
    window.addEventListener('3DSampleCatalog', onCatalog);
    return () => window.removeEventListener('3DSampleCatalog', onCatalog);
  }, []);

  // 当动画被禁用时，重置旋转角度
  useEffect(() => {
    if (!touchRotationEnabled && !autoRotationEnabled) {
      rotationAngleRef.current = { x: 0, y: 0, z: 0 };
    }
  }, [touchRotationEnabled, autoRotationEnabled]);

  // 监听宽高变化，更新渲染器和相机
  useEffect(() => {
    if (!containerRef.current) return;
    
    const width = component.position.width;
    const height = component.position.height;
    sizeRef.current = { width, height };
    
    if (rendererRef.current && cameraRef.current) {
      cameraRef.current.aspect = width / height;
      cameraRef.current.updateProjectionMatrix();
    }
  }, [component.position.width, component.position.height]);

  useEffect(() => {
    if (!containerRef.current || (!modelUri && !isPrimitive)) return;

    setIsLoading(true);
    setLoadError(null);

    // 组件参数变化时 effect 会重建，异步加载回调要能感知旧实例已废弃
    let disposed = false;

    // 初始化场景
    const scene = new THREE.Scene();
    // 透明背景，融入设计窗口
    scene.background = null;
    sceneRef.current = scene;

    // 初始化相机
    const width = component.position.width;
    const height = component.position.height;
    const camera = new THREE.PerspectiveCamera(cameraFov, width / height, 1, 32767);

    camera.position.set(cameraPosX, -cameraPosY, -cameraPosZ);
    camera.lookAt(cameraLookX, -cameraLookY, -cameraLookZ);
    cameraRef.current = camera;

    // 共用离屏渲染器，画布只接收这一帧的透明位图，不再每个组件占用一个 WebGL context。
    const renderer = acquirePreviewRenderer();
    // 启用透明度排序
    renderer.sortObjects = true;
    const displayCanvas = document.createElement('canvas');
    displayCanvas.style.width = '100%';
    displayCanvas.style.height = '100%';
    displayCanvas.style.display = 'block';
    // 参数变化会重建渲染器：先清掉容器里可能残留的旧 canvas，保证只有一个画面
    containerRef.current.querySelectorAll('canvas').forEach(canvas => canvas.remove());
    containerRef.current.appendChild(displayCanvas);
    rendererRef.current = renderer;



    // 添加光源（适应新坐标系）
    const ambientLight = new THREE.AmbientLight(0xffffff, 0.6);
    scene.add(ambientLight);
    
    // 主光源从前上方照射
    const directionalLight1 = new THREE.DirectionalLight(0xffffff, 0.8);
    directionalLight1.position.set(5, -5, -5); // Y向下，Z向里
    scene.add(directionalLight1);
    
    // 补光从后下方
    const directionalLight2 = new THREE.DirectionalLight(0xffffff, 0.4);
    directionalLight2.position.set(-5, 5, 5);
    scene.add(directionalLight2);

    // 加载模型
    const ext = modelPath?.split('.').pop()?.toLowerCase();
    
    const onLoadSuccess = (model: THREE.Object3D, modelType: 'obj' | 'gltf' | 'glb' | 'primitive') => {
      if (disposed) {
        return;
      }
      // 先更新骨骼（如果有）到初始姿态
      model.traverse((child: any) => {
        if (child.isSkinnedMesh && child.skeleton) {
          // 确保骨骼在初始状态
          child.skeleton.pose();
        }
      });

      // HoneyGUI 转换后的 glTF 带坐标根（X+90°、0.2）。引擎在蒙皮路径上会再应用
      // 一次该节点，three.js 的蒙皮会把它抵消掉；这里补上，保证预览和仿真一致。
      if (modelType !== 'obj' && modelType !== 'primitive') {
        const coordRoot = model.getObjectByName('HoneyGUI_CoordinateRoot');
        if (coordRoot) {
          let hasSkinnedMesh = false;
          model.traverse((child: any) => {
            if (child.isSkinnedMesh) {
              hasSkinnedMesh = true;
            }
          });
          if (hasSkinnedMesh) {
            model.scale.multiply(coordRoot.scale);
            model.quaternion.multiply(coordRoot.quaternion);
          }
        }
      }

      // 外层容器承载组件水平的世界变换，模型自身的补偿变换不会被动画覆盖
      const holder = new THREE.Group();
      holder.add(model);
      const transform = transformRef.current;
      holder.scale.set(transform.scale, transform.scale, transform.scale);
      // 引擎世界矩阵是 T * Rz * Ry * Rx * S（其 Y 轴向下），映射到 three 后
      // 需要 ZYX 顺序，并且绕 X 先补 π：Rz(rz) * Ry(ry) * Rx(rx + π)。
      holder.rotation.set(
        transform.rotationX + Math.PI,
        transform.rotationY,
        transform.rotationZ,
        'ZYX'
      );
      holder.position.set(transform.worldX, -transform.worldY, -transform.worldZ);

      scene.add(holder);
      modelRef.current = holder;

      setIsLoading(false);
    };
    
    const onLoadError = (error: any) => {
      if (disposed) {
        return;
      }
      console.warn('[3D模型] 加载失败:', error?.message || error);
      setLoadError(t('3D model load failed: {0}', error?.message || t('Unknown error')));
      setIsLoading(false);
    };
    
    if (isPrimitive) {
      const spec = getPrimitive3DSpec(component.data);
      const light = getPrimitive3DLightState(component.data);
      const primitiveGeometry = buildPrimitive3DGeometry(spec);
      const positions: number[] = [];
      const normals: number[] = [];
      const faceNormals: number[] = [];
      const uvs: number[] = [];
      const indices: number[] = [];
      for (const triangle of primitiveGeometry.triangles) {
        const [a, b, c] = triangle.vertices;
        // 面法线供关闭光照时的平面着色使用（与引擎按面法线着色一致）。
        const faceNormal = new THREE.Vector3(
          b.pos.x - a.pos.x, b.pos.y - a.pos.y, b.pos.z - a.pos.z,
        ).cross(new THREE.Vector3(
          c.pos.x - a.pos.x, c.pos.y - a.pos.y, c.pos.z - a.pos.z,
        )).normalize();
        for (const vertex of triangle.vertices) {
          indices.push(positions.length / 3);
          positions.push(vertex.pos.x, vertex.pos.y, vertex.pos.z);
          normals.push(vertex.normal.x, vertex.normal.y, vertex.normal.z);
          faceNormals.push(faceNormal.x, faceNormal.y, faceNormal.z);
          uvs.push(vertex.texcoord.x, vertex.texcoord.y);
        }
      }
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
      geometry.setAttribute('aFaceNormal', new THREE.Float32BufferAttribute(faceNormals, 3));
      geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
      geometry.setIndex(indices);
      geometry.computeBoundingSphere();
      // 与运行期一致使用背面剔除，绕序问题在画布上直接可见。
      const material = createPrimitiveMaterial(spec, light);
      material.side = THREE.FrontSide;
      primitiveMaterialRef.current = material;
      const mesh = new THREE.Mesh(geometry, material);
      mesh.frustumCulled = false;
      onLoadSuccess(mesh, 'primitive');
    } else if (!modelUri) {
      setIsLoading(false);
      return;
    } else if (ext === 'gltf' || ext === 'glb') {
      const loader = new GLTFLoader();
      
      // GLTF 文件可能引用外部资源，需要设置基础路径
      const gltfPath = modelUri.substring(0, modelUri.lastIndexOf('/') + 1);
      const gltfFileName = modelUri.substring(modelUri.lastIndexOf('/') + 1);
      
      loader.setPath(gltfPath);
      loader.load(
        gltfFileName,
        (gltf: any) => {
          // GLTF场景可能包含多层嵌套，需要规范化
          const model = gltf.scene;
          
          // 遍历场景图，确保材质正确设置
          model.traverse((child: any) => {
            if (child.isMesh && child.material) {
              // 确保双面渲染
              if (Array.isArray(child.material)) {
                child.material.forEach((mat: any) => {
                  mat.side = THREE.DoubleSide;
                  // 禁用透明度（除非明确需要）
                  if (mat.transparent && mat.opacity >= 0.99) {
                    mat.transparent = false;
                    mat.alphaTest = 0;
                  }
                  // 确保深度写入
                  mat.depthWrite = true;
                  mat.depthTest = true;
                  mat.needsUpdate = true;
                });
              } else {
                child.material.side = THREE.DoubleSide;
                // 禁用透明度（除非明确需要）
                if (child.material.transparent && child.material.opacity >= 0.99) {
                  child.material.transparent = false;
                  child.material.alphaTest = 0;
                }
                // 确保深度写入
                child.material.depthWrite = true;
                child.material.depthTest = true;
                child.material.needsUpdate = true;
              }
              // 确保 mesh 可见
              child.visible = true;
              child.frustumCulled = false; // 禁用视锥体剔除，确保显示
            }
          });
          
          onLoadSuccess(model, ext === 'glb' ? 'glb' : 'gltf');
        },
        undefined,
        onLoadError
      );
    } else if (ext === 'obj') {
      
      // 先读取 OBJ 文件，检查是否引用了 MTL 文件
      fetch(modelUri)
        .then(response => response.text())
        .then(objContent => {
          // 检查 OBJ 文件中是否有 mtllib 声明
          const mtllibMatch = objContent.match(/^mtllib\s+(.+)$/m);
          const hasMtllib = !!mtllibMatch;
          
          if (hasMtllib && mtlUri && (mtlUri.startsWith('http') || mtlUri.startsWith('vscode-webview'))) {
            // OBJ 文件声明了 MTL，尝试加载
            const mtlLoader = new MTLLoader();
            const texturePath = mtlUri.substring(0, mtlUri.lastIndexOf('/') + 1);
            const mtlFileName = mtlUri.substring(mtlUri.lastIndexOf('/') + 1);
            
            mtlLoader.setPath(texturePath);
            
            mtlLoader.load(
              mtlFileName,
              (materials: any) => {
                materials.preload();
                
                // 修复材质
                Object.keys(materials.materials).forEach((key) => {
                  const mat = materials.materials[key];
                  mat.side = THREE.DoubleSide;
                  mat.flatShading = false;
                  
                  if (mat.opacity < 1.0 || mat.transparent) {
                    mat.transparent = true;
                    mat.alphaTest = 0.5;
                  }
                  
                  if (mat.map) {
                    mat.map.needsUpdate = true;
                    mat.map.minFilter = THREE.LinearFilter;
                    mat.map.magFilter = THREE.LinearFilter;
                    mat.map.anisotropy = 16;
                    
                    if (mat.map.format === THREE.RGBAFormat) {
                      mat.transparent = true;
                      mat.alphaTest = 0.5;
                    }
                  }
                  
                  mat.needsUpdate = true;
                });
                
                // 使用材质加载 OBJ
                const objLoader = new OBJLoader();
                const objPath = modelUri.substring(0, modelUri.lastIndexOf('/') + 1);
                const objFileName = modelUri.substring(modelUri.lastIndexOf('/') + 1);
                
                objLoader.setPath(objPath);
                objLoader.setMaterials(materials);
                objLoader.load(
                  objFileName,
                  (obj: any) => {
                    // 确保材质正确应用
                    obj.traverse((child: any) => {
                      if (child.isMesh && child.material) {
                        if (Array.isArray(child.material)) {
                          child.material.forEach((mat: any) => {
                            if (mat.type === 'MeshPhongMaterial') {
                              mat.side = THREE.DoubleSide;
                              mat.needsUpdate = true;
                            }
                          });
                        } else if (child.material.type === 'MeshPhongMaterial') {
                          child.material.side = THREE.DoubleSide;
                          child.material.needsUpdate = true;
                        }
                      }
                    });
                    onLoadSuccess(obj, 'obj');
                  },
                  undefined,
                  onLoadError
                );
              },
              undefined,
              (error: any) => {
                // MTL 加载失败，但 OBJ 声明了需要它，报告错误
                console.error('[3D模型] MTL 文件加载失败:', error);
                onLoadError(error);
              }
            );
          } else {
            // OBJ 文件没有声明 MTL，直接使用默认材质加载
            const objLoader = new OBJLoader();
            const objPath = modelUri.substring(0, modelUri.lastIndexOf('/') + 1);
            const objFileName = modelUri.substring(modelUri.lastIndexOf('/') + 1);
            objLoader.setPath(objPath);
            objLoader.load(
              objFileName,
              (obj: any) => {
                obj.traverse((child: any) => {
                  if (child.isMesh) {
                    child.material = new THREE.MeshStandardMaterial({
                      color: 0xcccccc,
                      side: THREE.DoubleSide
                    });
                  }
                });
                onLoadSuccess(obj, 'obj');
              },
              undefined,
              onLoadError
            );
          }
        })
        .catch((error) => {
          console.error('[3D模型] OBJ 文件读取失败:', error);
          onLoadError(error);
        });
    } else {
      setLoadError(t('Unsupported file format: {0}', ext || 'unknown'));
      setIsLoading(false);
    }

    // 动画循环
    let rafId = 0;
    const animate = () => {
      rafId = requestAnimationFrame(animate);
      
      // 自动旋转动画（角度制，正值逆时针，Three.js 需要取反）
      if (autoRotationEnabled && modelRef.current) {
        const speedInRadians = (autoRotationSpeed * Math.PI) / 180; // 转换为弧度
        if (autoRotationAxis === 'x') {
          rotationAngleRef.current.x -= speedInRadians; // 取反以匹配设备旋转方向
        } else if (autoRotationAxis === 'y') {
          rotationAngleRef.current.y -= speedInRadians; // 取反以匹配设备旋转方向
        } else if (autoRotationAxis === 'z') {
          rotationAngleRef.current.z -= speedInRadians; // 取反以匹配设备旋转方向
        }
      }
      
      // 应用旋转（叠加在初始旋转之上）
      if (modelRef.current) {
        const transform = transformRef.current;
        modelRef.current.scale.set(transform.scale, transform.scale, transform.scale);
        modelRef.current.position.set(transform.worldX, -transform.worldY, -transform.worldZ);
        modelRef.current.rotation.x = Math.PI + transform.rotationX + rotationAngleRef.current.x;
        modelRef.current.rotation.y = transform.rotationY + rotationAngleRef.current.y;
        modelRef.current.rotation.z = transform.rotationZ + rotationAngleRef.current.z;
        // 图元光源跟随物体定位，与生成代码按 worldX / worldY / worldZ 计算的位置一致。
        const primitiveMaterial = primitiveMaterialRef.current;
        if (primitiveMaterial) {
          const lightPos = getPrimitive3DLightPosition(transform.worldX, transform.worldY, transform.worldZ);
          (primitiveMaterial.uniforms.uLightPos.value as THREE.Vector3)
            .set(lightPos[0], -lightPos[1], -lightPos[2]);
        }
      }
      
      // 更新骨骼动画（如果有）
      if (modelRef.current) {
        modelRef.current.traverse((child: any) => {
          if (child.isSkinnedMesh && child.skeleton) {
            child.skeleton.update();
          }
        });

        // 模型变换或动画每帧都可能改变投影范围，仅在结果变化时通知选中框。
        const previewSize = sizeRef.current;
        publishModel3DBounds(
          component.id,
          measureProjectedModelBounds(modelRef.current, camera, previewSize.width, previewSize.height),
        );
      }
      
      const previewSize = sizeRef.current;
      renderPreviewFrame(renderer, displayCanvas, scene, camera, previewSize.width, previewSize.height);
    };
    animate();

    // 清理
    return () => {
      disposed = true;
      publishModel3DBounds(component.id, null);
      if (rafId) {
        cancelAnimationFrame(rafId);
      }
      // 组件参数变化会重建 canvas：把容器里残留的 canvas 全部移除，避免画面叠加
      if (containerRef.current) {
        containerRef.current.querySelectorAll('canvas').forEach(canvas => canvas.remove());
      }
      releasePreviewRenderer();
      scene.clear();
      modelRef.current = null;
      primitiveMaterialRef.current = null;
      if (sceneRef.current === scene) {
        sceneRef.current = null;
      }
      if (rendererRef.current === renderer) {
        rendererRef.current = null;
      }
      if (cameraRef.current === camera) {
        cameraRef.current = null;
      }
    };
  }, [modelUri, mtlUri, isPrimitive, primitiveKey, primitiveShaderKey, cameraFov, cameraPosX, cameraPosY, cameraPosZ, cameraLookX, cameraLookY, cameraLookZ, autoRotationEnabled, autoRotationAxis, autoRotationSpeed]);

  // 触摸旋转交互
  // 未使用 {...handlers} 展开：onMouseDown/onMouseUp 要叠加 3D 旋转逻辑，
  // 因此这里手动复刻 handlers 里的 data-component-id，保证画布命中测试能找到本控件。
  const handleMouseDown = (e: React.MouseEvent) => {
    handlers.onMouseDown(e);
    // 只响应鼠标中键（滚轮按下）
    if (touchRotationEnabled && e.button === 1) {
      isDraggingRef.current = true;
      lastMousePosRef.current = { x: e.clientX, y: e.clientY };
      e.preventDefault();
      e.stopPropagation();
    }
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    if (touchRotationEnabled && isDraggingRef.current) {
      const deltaX = e.clientX - lastMousePosRef.current.x;
      const deltaY = e.clientY - lastMousePosRef.current.y;
      
      // 取反以匹配设备旋转方向（设备上正值逆时针，Three.js 需要取反）
      if (touchRotationAxis === 'x') {
        rotationAngleRef.current.x -= deltaY / touchRotationSensitivity;
      } else if (touchRotationAxis === 'y') {
        rotationAngleRef.current.y -= deltaX / touchRotationSensitivity;
      } else if (touchRotationAxis === 'z') {
        rotationAngleRef.current.z -= deltaX / touchRotationSensitivity;
      }
      
      lastMousePosRef.current = { x: e.clientX, y: e.clientY };
      e.preventDefault();
      e.stopPropagation();
    }
  };

  const handleMouseUp = (e: React.MouseEvent) => {
    if (touchRotationEnabled && isDraggingRef.current && e.button === 1) {
      isDraggingRef.current = false;
      e.preventDefault();
      e.stopPropagation();
    }
  };

  const handleMouseLeave = () => {
    handlers.onMouseLeave();
    if (touchRotationEnabled && isDraggingRef.current) {
      isDraggingRef.current = false;
    }
  };

  return (
    <div
      key={component.id}
      style={style}
      data-component-id={component.id}
      onMouseDown={handleMouseDown}
      onMouseMove={handleMouseMove}
      onMouseUp={handleMouseUp}
      onMouseEnter={handlers.onMouseEnter}
      onMouseLeave={handleMouseLeave}
      onContextMenu={handlers.onContextMenu}
    >
      {isPrimitive || modelPath ? (
        <div style={{ width: '100%', height: '100%', position: 'relative' }}>
          <div ref={containerRef} style={{ width: '100%', height: '100%' }} />
          {isLoading && (
            <div style={{
              position: 'absolute',
              top: '50%',
              left: '50%',
              transform: 'translate(-50%, -50%)',
              background: 'rgba(0, 0, 0, 0.7)',
              color: 'white',
              padding: '10px 20px',
              borderRadius: '4px',
              fontSize: '12px',
              pointerEvents: 'none'
            }}>
              加载中...
            </div>
          )}
          {loadError && (
            <div style={{
              position: 'absolute',
              top: '50%',
              left: '50%',
              transform: 'translate(-50%, -50%)',
              background: 'rgba(200, 0, 0, 0.8)',
              color: 'white',
              padding: '10px 20px',
              borderRadius: '4px',
              fontSize: '12px',
              textAlign: 'center',
              maxWidth: '80%'
            }}>
              {loadError}
            </div>
          )}

        </div>
      ) : (
        <div style={{ 
          width: '100%', 
          height: '100%', 
          display: 'flex', 
          flexDirection: 'column',
          alignItems: 'center', 
          justifyContent: 'center',
          background: 'rgba(100, 100, 100, 0.2)',
          border: '2px dashed rgba(150, 150, 150, 0.5)',
          color: 'rgba(100, 100, 100, 0.8)',
          fontSize: '12px'
        }}>
          <div style={{ fontSize: '48px', marginBottom: '8px' }}>🧊</div>
          <div>3D模型组件</div>
          <div style={{ fontSize: '10px', marginTop: '4px' }}>拖拽 3D 模型文件到此处</div>
          <div style={{ fontSize: '10px', marginTop: '10px', opacity: 0.85 }}>{t('Or choose a sample model:')}</div>
          <div style={{ display: 'flex', gap: '6px', marginTop: '6px', flexWrap: 'wrap', justifyContent: 'center' }}>
            {BUILTIN_3D_SAMPLES.map(sample => (
              <button
                key={sample.id}
                type="button"
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  (window as any).vscodeAPI?.postMessage({
                    command: 'ensure3DSample',
                    sampleId: sample.id,
                    componentId: component.id,
                  });
                }}
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  gap: '2px',
                  width: '108px',
                  padding: '4px 4px 3px',
                  borderRadius: '4px',
                  border: '1px solid rgba(150, 150, 150, 0.55)',
                  background: 'rgba(255, 255, 255, 0.06)',
                  color: 'inherit',
                  cursor: 'pointer',
                }}
              >
                {sampleThumbnails[sample.id] ? (
                  <img
                    src={sampleThumbnails[sample.id]}
                    alt={t(sample.label as any)}
                    draggable={false}
                    style={{ width: '100px', height: '66px', objectFit: 'contain', display: 'block' }}
                  />
                ) : (
                  <div style={{ width: '100px', height: '66px', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '24px' }}>🧊</div>
                )}
                <span style={{ fontSize: '10px' }}>{t(sample.label as any)}</span>
              </button>
            ))}
          </div>
          <div style={{ fontSize: '10px', marginTop: '2px' }}>支持 OBJ/GLTF 格式</div>
          <div style={{ fontSize: '9px', marginTop: '2px', opacity: 0.7, textAlign: 'center', maxWidth: '200px' }}>
            OBJ格式：MTL材质和纹理需在同目录<br/>
            GLTF格式：BIN文件和纹理需在同目录
          </div>
        </div>
      )}
    </div>
  );
};
