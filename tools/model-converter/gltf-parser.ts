/**
 * GLTF Parser - 基于 C 版本 extract_gltf_desc.c 重写
 * 完整支持 GLTF 2.0 格式，包括动画、皮肤等特性
 */

import * as fs from 'fs';
import * as path from 'path';

// ==================== 类型定义 ====================

export interface Vec3 {
    x: number;
    y: number;
    z: number;
}

export interface Vec2 {
    x: number;
    y: number;
}

// 完整顶点（包含骨骼权重）
export interface CompleteVertex {
    pos: Vec3;
    normal: Vec3;
    texcoord: Vec2;
    joints: number[];      // 4 个关节索引
    weights: number[];     // 4 个权重值
}

// 三角形
export interface Triangle {
    vertices: [CompleteVertex, CompleteVertex, CompleteVertex];
}

// 材质
export interface Material {
    baseColor: [number, number, number, number];  // RGBA 0-255
    textureData: Buffer | null;
    emissive: number;
}

// 节点
export interface Node {
    translation: [number, number, number];
    rotation: [number, number, number, number];  // 四元数
    scale: [number, number, number];
    meshIndex: number;          // -1 表示无网格
    parentIndex: number;        // -1 表示无父节点
    childrenIndices: number[];
    skinIndex: number;          // -1 表示无皮肤
}

// 图元
export interface Primitive {
    materialIndex: number;
    triangles: Triangle[];
}

// 网格
export interface Mesh {
    primitives: Primitive[];
}

// 皮肤
export interface Skin {
    jointIndices: number[];           // 关节节点索引
    inverseBindMatrices: Float32Array;  // 16 * jointCount 个 float
}

// 动画路径类型
export enum AnimationPath {
    TRANSLATION = 0,
    ROTATION = 1,
    SCALE = 2
}

// 插值类型
export enum InterpolationType {
    LINEAR = 0,
    STEP = 1,
    CUBICSPLINE = 2
}

// 数据类型
export enum DataType {
    VEC3 = 0,
    VEC4 = 1
}

// 采样器
export interface Sampler {
    inputData: Float32Array;      // 时间轴
    outputData: Float32Array;     // 关键帧值
    interpolation: InterpolationType;
    outputType: DataType;
}

// 通道
export interface Channel {
    samplerIndex: number;
    targetNodeIndex: number;
    targetPath: AnimationPath;
}

// 动画
export interface Animation {
    channels: Channel[];
    samplers: Sampler[];
}

// GLTF 模型
export interface GLTFModel {
    sceneRootIndices: number[];
    nodes: Node[];
    meshes: Mesh[];
    materials: Material[];
    skins: Skin[];
    animations: Animation[];
}

// ==================== 解析器 ====================

export class GLTFParser {
    parse(gltfPath: string, outputDir?: string): GLTFModel {
        const gltfData = JSON.parse(fs.readFileSync(gltfPath, 'utf-8'));
        const baseDir = path.dirname(gltfPath);

        const model: GLTFModel = {
            sceneRootIndices: [],
            nodes: [],
            meshes: [],
            materials: [],
            skins: [],
            animations: []
        };

        // 加载 buffers
        const buffers: Buffer[] = [];
        if (gltfData.buffers) {
            for (const buffer of gltfData.buffers) {
                if (buffer.uri && buffer.uri.startsWith('data:')) {
                    const base64Data = buffer.uri.split(',')[1];
                    buffers.push(Buffer.from(base64Data, 'base64'));
                } else {
                    const bufferPath = path.join(baseDir, buffer.uri);
                    if (!fs.existsSync(bufferPath)) {
                        throw new Error(`GLTF buffer file not found: ${buffer.uri}`);
                    }
                    buffers.push(fs.readFileSync(bufferPath));
                }
            }
        }

        // 1. 解析节点
        model.nodes = this.parseNodes(gltfData, buffers);

        // 2. 解析场景根节点
        if (gltfData.scene !== undefined && gltfData.scenes && gltfData.scenes[gltfData.scene]) {
            const scene = gltfData.scenes[gltfData.scene];
            model.sceneRootIndices = scene.nodes || [];
        }

        // 3. 解析材质
        model.materials = this.parseMaterials(gltfData, baseDir, gltfPath, outputDir);

        // 4. 解析网格和图元
        model.meshes = this.parseMeshes(gltfData, buffers, model.materials);

        // 5. 解析皮肤
        model.skins = this.parseSkins(gltfData, buffers, model.nodes);

        // 6. 解析动画
        model.animations = this.parseAnimations(gltfData, buffers, model.nodes);

        return model;
    }

    private parseNodes(gltfData: any, buffers: Buffer[]): Node[] {
        if (!gltfData.nodes) return [];

        const nodes: Node[] = [];
        const allNodes = gltfData.nodes;

        for (let i = 0; i < allNodes.length; i++) {
            const srcNode = allNodes[i];
            const node: Node = {
                translation: srcNode.translation || [0, 0, 0],
                rotation: srcNode.rotation || [0, 0, 0, 1],
                scale: srcNode.scale || [1, 1, 1],
                meshIndex: srcNode.mesh !== undefined ? srcNode.mesh : -1,
                parentIndex: -1,
                childrenIndices: [],
                skinIndex: srcNode.skin !== undefined ? srcNode.skin : -1
            };

            if (srcNode.children) {
                node.childrenIndices = srcNode.children;
            }

            nodes.push(node);
        }

        // 填充父节点索引
        for (let i = 0; i < nodes.length; i++) {
            for (const childIdx of nodes[i].childrenIndices) {
                nodes[childIdx].parentIndex = i;
            }
        }

        return nodes;
    }

    private parseMaterials(gltfData: any, baseDir: string, gltfPath: string, outputDir?: string): Material[] {
        if (!gltfData.materials) return [];

        const materials: Material[] = [];

        for (const srcMat of gltfData.materials) {
            const material: Material = {
                baseColor: [255, 255, 255, 255],
                textureData: null,
                emissive: 0
            };

            if (srcMat.pbrMetallicRoughness) {
                const pbr = srcMat.pbrMetallicRoughness;

                if (pbr.baseColorFactor) {
                    material.baseColor = [
                        Math.trunc(pbr.baseColorFactor[0] * 255),
                        Math.trunc(pbr.baseColorFactor[1] * 255),
                        Math.trunc(pbr.baseColorFactor[2] * 255),
                        Math.trunc(pbr.baseColorFactor[3] * 255)
                    ];
                }

                if (pbr.baseColorTexture && gltfData.textures && gltfData.images) {
                    const texIndex = pbr.baseColorTexture.index;
                    const texture = gltfData.textures[texIndex];
                    const image = gltfData.images[texture.source];

                    if (image.uri && outputDir) {
                        console.log(`[GLTF Parser] Found texture URI: ${image.uri}`);
                        
                        // GLTF 中的纹理路径是相对于 GLTF 文件的
                        // 例如：
                        // - GLTF: project/assets/3D/flag.gltf
                        // - GLTF 中: US_Flag_Dirty.png (相对于 GLTF)
                        // - 实际图片: project/assets/3D/US_Flag_Dirty.png
                        // - 转换后: project/build/assets/3D/US_Flag_Dirty.bin
                        // - outputDir: project/build/assets/3D
                        
                        // 1. 将 GLTF 中的相对路径解析为绝对路径（相对于 GLTF 文件目录）
                        const textureAbsPath = path.join(baseDir, image.uri);
                        
                        // 2. 查找 assets 目录（向上查找）
                        const gltfDir = path.dirname(gltfPath);
                        let assetsRoot = gltfDir;
                        while (assetsRoot && path.basename(assetsRoot) !== 'assets') {
                            const parent = path.dirname(assetsRoot);
                            if (parent === assetsRoot) break; // 到达根目录
                            assetsRoot = parent;
                        }
                        
                        // 3. 计算纹理相对于 assets 的路径
                        let relativeTexturePath: string;
                        if (path.basename(assetsRoot) === 'assets') {
                            relativeTexturePath = path.relative(assetsRoot, textureAbsPath);
                        } else {
                            // 如果找不到 assets 目录（比如在 Resource Conversion Tools 中），
                            // 直接使用纹理文件名，在 outputDir 同级目录查找
                            relativeTexturePath = path.basename(image.uri);
                        }
                        
                        // 4. 替换扩展名为 .bin
                        const textureBinPath = relativeTexturePath.replace(/\.(png|jpg|jpeg)$/i, '.bin');
                        const binPath = path.join(outputDir, textureBinPath);
                        console.log(`[GLTF Parser] Looking for texture bin: ${binPath}`);

                        if (fs.existsSync(binPath)) {
                            material.textureData = fs.readFileSync(binPath);
                            console.log(`[GLTF Parser] ✓ Loaded texture data: ${material.textureData.length} bytes`);
                        } else {
                            console.warn(`[GLTF Parser] ✗ Texture bin not found: ${binPath}`);
                            console.warn(`[GLTF Parser]   GLTF texture URI: ${image.uri}`);
                            console.warn(`[GLTF Parser]   Resolved to: ${relativeTexturePath}`);
                            console.warn(`[GLTF Parser]   Looking in: ${outputDir}`);
                        }
                    }
                }
            }

            if (srcMat.emissiveFactor) {
                const emissive = srcMat.emissiveFactor;
                const total = Math.fround(
                    Math.fround(Math.fround(emissive[0]) + Math.fround(emissive[1])) +
                    Math.fround(emissive[2])
                );
                material.emissive = Math.fround(total / Math.fround(3.0));
            }

            materials.push(material);
        }

        return materials;
    }

    private parseMeshes(gltfData: any, buffers: Buffer[], materials: Material[]): Mesh[] {
        if (!gltfData.meshes) return [];

        const meshes: Mesh[] = [];

        for (const srcMesh of gltfData.meshes) {
            const mesh: Mesh = { primitives: [] };

            for (const srcPrim of srcMesh.primitives) {
                if (srcPrim.mode !== undefined && srcPrim.mode !== 4) {
                    console.warn('Skipping non-triangle primitive');
                    continue;
                }

                const primitive = this.parsePrimitive(srcPrim, gltfData, buffers, materials);
                if (primitive) {
                    mesh.primitives.push(primitive);
                }
            }

            meshes.push(mesh);
        }

        return meshes;
    }

    private parsePrimitive(srcPrim: any, gltfData: any, buffers: Buffer[], materials: Material[]): Primitive | null {
        const posAccessor = srcPrim.attributes.POSITION !== undefined ? gltfData.accessors[srcPrim.attributes.POSITION] : null;
        const normAccessor = srcPrim.attributes.NORMAL !== undefined ? gltfData.accessors[srcPrim.attributes.NORMAL] : null;
        const uvAccessor = srcPrim.attributes.TEXCOORD_0 !== undefined ? gltfData.accessors[srcPrim.attributes.TEXCOORD_0] : null;
        const jointsAccessor = srcPrim.attributes.JOINTS_0 !== undefined ? gltfData.accessors[srcPrim.attributes.JOINTS_0] : null;
        const weightsAccessor = srcPrim.attributes.WEIGHTS_0 !== undefined ? gltfData.accessors[srcPrim.attributes.WEIGHTS_0] : null;
        const indicesAccessor = srcPrim.indices !== undefined ? gltfData.accessors[srcPrim.indices] : null;

        if (!posAccessor) {
            console.warn('Primitive missing position');
            return null;
        }

        const indexCount = indicesAccessor ? indicesAccessor.count : posAccessor.count;
        const triangleCount = Math.floor(indexCount / 3);
        const triangles: Triangle[] = [];

        for (let triIdx = 0; triIdx < triangleCount; triIdx++) {
            const triangle: Triangle = {
                vertices: [
                    this.createEmptyVertex(),
                    this.createEmptyVertex(),
                    this.createEmptyVertex()
                ]
            };

            for (let vertOfTri = 0; vertOfTri < 3; vertOfTri++) {
                const indexBufferPos = triIdx * 3 + vertOfTri;
                const originalVertexIndex = indicesAccessor
                    ? this.readAccessorUint(indicesAccessor, gltfData, buffers, indexBufferPos, 1) as number
                    : indexBufferPos;

                const vertex = triangle.vertices[vertOfTri];

                const pos = this.readAccessorFloat(posAccessor, gltfData, buffers, originalVertexIndex, 3);
                vertex.pos = { x: pos[0], y: pos[1], z: pos[2] };

                if (normAccessor) {
                    const norm = this.readAccessorFloat(normAccessor, gltfData, buffers, originalVertexIndex, 3);
                    vertex.normal = { x: norm[0], y: norm[1], z: norm[2] };
                }

                if (uvAccessor) {
                    const uv = this.readAccessorFloat(uvAccessor, gltfData, buffers, originalVertexIndex, 2);
                    vertex.texcoord = { x: uv[0], y: uv[1] };
                }

                if (jointsAccessor) {
                    vertex.joints = this.readAccessorUint(jointsAccessor, gltfData, buffers, originalVertexIndex, 4) as number[];
                }

                if (weightsAccessor) {
                    vertex.weights = this.readAccessorFloat(weightsAccessor, gltfData, buffers, originalVertexIndex, 4);
                }
            }

            triangles.push(triangle);
        }

        return {
            materialIndex: srcPrim.material !== undefined ? srcPrim.material : -1,
            triangles
        };
    }

    private parseSkins(gltfData: any, buffers: Buffer[], nodes: Node[]): Skin[] {
        if (!gltfData.skins) return [];

        const skins: Skin[] = [];

        for (const srcSkin of gltfData.skins) {
            const skin: Skin = {
                jointIndices: srcSkin.joints || [],
                inverseBindMatrices: new Float32Array(0)
            };

            if (srcSkin.inverseBindMatrices !== undefined) {
                const accessor = gltfData.accessors[srcSkin.inverseBindMatrices];
                const matrixCount = accessor.count;
                const matrices = new Float32Array(matrixCount * 16);

                for (let i = 0; i < matrixCount; i++) {
                    const mat = this.readAccessorFloat(accessor, gltfData, buffers, i, 16);
                    // 转置矩阵
                    matrices[i * 16 + 0] = mat[0];
                    matrices[i * 16 + 1] = mat[4];
                    matrices[i * 16 + 2] = mat[8];
                    matrices[i * 16 + 3] = mat[12];
                    matrices[i * 16 + 4] = mat[1];
                    matrices[i * 16 + 5] = mat[5];
                    matrices[i * 16 + 6] = mat[9];
                    matrices[i * 16 + 7] = mat[13];
                    matrices[i * 16 + 8] = mat[2];
                    matrices[i * 16 + 9] = mat[6];
                    matrices[i * 16 + 10] = mat[10];
                    matrices[i * 16 + 11] = mat[14];
                    matrices[i * 16 + 12] = mat[3];
                    matrices[i * 16 + 13] = mat[7];
                    matrices[i * 16 + 14] = mat[11];
                    matrices[i * 16 + 15] = mat[15];
                }

                skin.inverseBindMatrices = matrices;
            }

            skins.push(skin);
        }

        return skins;
    }

    private parseAnimations(gltfData: any, buffers: Buffer[], nodes: Node[]): Animation[] {
        if (!gltfData.animations || gltfData.animations.length === 0) {
            return [];
        }

        return gltfData.animations.map((srcAnim: any) => {
            const animation: Animation = {
                channels: [],
                samplers: []
            };

            for (const srcChannel of srcAnim.channels || []) {
                const channel: Channel = {
                    samplerIndex: srcChannel.sampler,
                    targetNodeIndex: srcChannel.target.node,
                    targetPath: this.parseAnimationPath(srcChannel.target.path)
                };
                animation.channels.push(channel);
            }

            for (const srcSampler of srcAnim.samplers || []) {
                const inputAccessor = gltfData.accessors[srcSampler.input];
                const outputAccessor = gltfData.accessors[srcSampler.output];

                const inputCount = inputAccessor.count;
                const inputData = new Float32Array(inputCount);
                for (let i = 0; i < inputCount; i++) {
                    inputData[i] = this.readAccessorFloat(inputAccessor, gltfData, buffers, i, 1)[0];
                }

                const outputType = outputAccessor.type === 'VEC3' ? DataType.VEC3 : DataType.VEC4;
                const componentsPerElement = outputType === DataType.VEC3 ? 3 : 4;
                const outputCount = outputAccessor.count;
                const outputData = new Float32Array(outputCount * componentsPerElement);
                for (let i = 0; i < outputCount; i++) {
                    const values = this.readAccessorFloat(outputAccessor, gltfData, buffers, i, componentsPerElement);
                    for (let j = 0; j < componentsPerElement; j++) {
                        outputData[i * componentsPerElement + j] = values[j];
                    }
                }

                animation.samplers.push({
                    inputData,
                    outputData,
                    interpolation: this.parseInterpolationType(srcSampler.interpolation),
                    outputType
                });
            }

            return animation;
        });
    }

    private parseAnimationPath(path: string): AnimationPath {
        switch (path) {
            case 'translation': return AnimationPath.TRANSLATION;
            case 'rotation': return AnimationPath.ROTATION;
            case 'scale': return AnimationPath.SCALE;
            default: return AnimationPath.TRANSLATION;
        }
    }

    private parseInterpolationType(interp: string): InterpolationType {
        switch (interp) {
            case 'LINEAR': return InterpolationType.LINEAR;
            case 'STEP': return InterpolationType.STEP;
            case 'CUBICSPLINE': return InterpolationType.CUBICSPLINE;
            default: return InterpolationType.LINEAR;
        }
    }

    private createEmptyVertex(): CompleteVertex {
        return {
            pos: { x: 0, y: 0, z: 0 },
            normal: { x: 0, y: 0, z: 0 },
            texcoord: { x: 0, y: 0 },
            joints: [0, 0, 0, 0],
            weights: [0, 0, 0, 0]
        };
    }

    private readAccessorFloat(accessor: any, gltfData: any, buffers: Buffer[], index: number, componentCount: number): number[] {
        const bufferView = gltfData.bufferViews[accessor.bufferView];
        const buffer = buffers[bufferView.buffer];

        const offset = (bufferView.byteOffset || 0) + (accessor.byteOffset || 0);
        const stride = bufferView.byteStride || (componentCount * 4);
        const elementOffset = offset + index * stride;

        const result: number[] = [];
        for (let i = 0; i < componentCount; i++) {
            result.push(buffer.readFloatLE(elementOffset + i * 4));
        }
        return result;
    }

    private readAccessorUint(accessor: any, gltfData: any, buffers: Buffer[], index: number, componentCount: number = 1): number | number[] {
        const bufferView = gltfData.bufferViews[accessor.bufferView];
        const buffer = buffers[bufferView.buffer];

        const componentType = accessor.componentType;
        const componentSize = this.getComponentSize(componentType);
        const offset = (bufferView.byteOffset || 0) + (accessor.byteOffset || 0);
        const stride = bufferView.byteStride || (componentCount * componentSize);
        const elementOffset = offset + index * stride;

        if (componentCount === 1) {
            return this.readComponent(buffer, elementOffset, componentType);
        } else {
            const result: number[] = [];
            for (let i = 0; i < componentCount; i++) {
                result.push(this.readComponent(buffer, elementOffset + i * componentSize, componentType));
            }
            return result;
        }
    }

    private getComponentSize(componentType: number): number {
        switch (componentType) {
            case 5120: return 1;
            case 5121: return 1;
            case 5122: return 2;
            case 5123: return 2;
            case 5125: return 4;
            case 5126: return 4;
            default: return 4;
        }
    }

    private readComponent(buffer: Buffer, offset: number, componentType: number): number {
        switch (componentType) {
            case 5120: return buffer.readInt8(offset);
            case 5121: return buffer.readUInt8(offset);
            case 5122: return buffer.readInt16LE(offset);
            case 5123: return buffer.readUInt16LE(offset);
            case 5125: return buffer.readUInt32LE(offset);
            case 5126: return buffer.readFloatLE(offset);
            default: return 0;
        }
    }
}
