import * as path from 'path';
import * as fs from 'fs';
import { OBJConverter } from '../../tools/model-converter/obj-converter';
import { GLTFConverter } from '../../tools/model-converter/gltf-converter';
import type { GLTFModel } from '../../tools/model-converter/gltf-parser';
import {
    buildPrimitive3DGeometry,
    getPrimitive3DSpec,
    parsePrimitive3DColor,
} from '../shared/primitive3d';

export interface Model3DConvertResult {
    success: boolean;
    inputPath: string;
    outputPath: string;
    error?: string;
}

export class Model3DConverterService {
    private objConverter: OBJConverter;
    private gltfConverter: GLTFConverter;

    constructor(sdkPath?: string) {
        // SDK path 不再需要，但保留参数以兼容现有代码
        this.objConverter = new OBJConverter();
        this.gltfConverter = new GLTFConverter();
    }

    /**
     * Convert a single 3D model to descriptor bin file
     * @param inputPath - Path to .obj or .gltf file
     * @param outputPath - Path to output .bin file
     * @param assetsOutputDir - Optional: directory where texture .bin files are located
     */
    async convert(inputPath: string, outputPath: string, assetsOutputDir?: string): Promise<Model3DConvertResult> {
        try {
            if (!fs.existsSync(inputPath)) {
                return { success: false, inputPath, outputPath, error: `Input file not found: ${inputPath}` };
            }

            const ext = path.extname(inputPath).toLowerCase();
            
            // GLTF 预检查：按文件里声明的 buffers[].uri 检查外部 buffer
            if (ext === '.gltf') {
                let missingBuffer: string | undefined;
                try {
                    const gltf = JSON.parse(fs.readFileSync(inputPath, 'utf-8'));
                    const baseDir = path.dirname(inputPath);
                    missingBuffer = (gltf.buffers || [])
                        .map((buffer: any) => buffer?.uri)
                        .filter((uri: unknown): uri is string => typeof uri === 'string' && uri.length > 0 && !uri.startsWith('data:'))
                        .map((uri: string) => decodeURIComponent(uri))
                        .find((uri: string) => !fs.existsSync(path.resolve(baseDir, uri)));
                } catch (error: any) {
                    return { success: false, inputPath, outputPath, error: `GLTF parse failed: ${error?.message || error}` };
                }
                if (missingBuffer) {
                    console.warn('[3D conversion] GLTF buffer file missing, skipping: ' + missingBuffer);
                    return {
                        success: false,
                        inputPath,
                        outputPath,
                        error: `GLTF incomplete: missing ${missingBuffer}`
                    };
                }
            }

            // 确保输出目录存在
            const outputDir = path.dirname(outputPath);
            if (!fs.existsSync(outputDir)) {
                fs.mkdirSync(outputDir, { recursive: true });
            }

            const txtPath = outputPath.replace(/\.bin$/i, '.txt');

            if (ext === '.obj') {
                this.objConverter.convert(inputPath, outputPath, txtPath, assetsOutputDir);
            } else if (ext === '.gltf') {
                this.gltfConverter.convert(inputPath, outputPath, txtPath, assetsOutputDir);
            } else {
                return { success: false, inputPath, outputPath, error: `Unsupported file type: ${ext}` };
            }

            // 删除生成的 txt 文件（不需要）
            if (fs.existsSync(txtPath)) {
                fs.unlinkSync(txtPath);
            }

            return { success: true, inputPath, outputPath };
        } catch (error: any) {
            return { success: false, inputPath, outputPath, error: error.message };
        }
    }

    /**
     * Build a g3m descriptor for a built-in 3D primitive without an external
     * .obj / .gltf source file. Vertices use HoneyGUI's raw coordinate
     * convention (Y down, default-facing side -Z); the Three.js preview applies
     * the same axis mapping as external models.
     */
    async convertPrimitive(data: Record<string, unknown>, outputPath: string): Promise<Model3DConvertResult> {
        try {
            const spec = getPrimitive3DSpec(data);
            const geometry = buildPrimitive3DGeometry(spec);
            const triangles = geometry.triangles.map((triangle) => ({
                vertices: triangle.vertices.map((vertex) => ({
                    pos: vertex.pos,
                    normal: vertex.normal,
                    texcoord: vertex.texcoord,
                    joints: [0, 0, 0, 0],
                    weights: [0, 0, 0, 0],
                })) as [
                    { pos: { x: number; y: number; z: number }; normal: { x: number; y: number; z: number }; texcoord: { x: number; y: number }; joints: number[]; weights: number[] },
                    { pos: { x: number; y: number; z: number }; normal: { x: number; y: number; z: number }; texcoord: { x: number; y: number }; joints: number[]; weights: number[] },
                    { pos: { x: number; y: number; z: number }; normal: { x: number; y: number; z: number }; texcoord: { x: number; y: number }; joints: number[]; weights: number[] },
                ],
            }));
            if (triangles.length === 0) {
                return { success: false, inputPath: `primitive:${spec.type}`, outputPath, error: 'Primitive produced no geometry' };
            }

            const model: GLTFModel = {
                sceneRootIndices: [0],
                nodes: [{
                    translation: [0, 0, 0],
                    rotation: [0, 0, 0, 1],
                    scale: [1, 1, 1],
                    meshIndex: 0,
                    parentIndex: -1,
                    childrenIndices: [],
                    skinIndex: -1,
                }],
                meshes: [{ primitives: [{ materialIndex: 0, triangles }] }],
                materials: [{
                    baseColor: parsePrimitive3DColor(spec.color),
                    textureData: null,
                    emissive: spec.emissive,
                }],
                skins: [],
                animations: [],
            };

            const outputDir = path.dirname(outputPath);
            if (!fs.existsSync(outputDir)) {
                fs.mkdirSync(outputDir, { recursive: true });
            }
            this.gltfConverter.writeModel(model, outputPath);
            return { success: true, inputPath: `primitive:${spec.type}`, outputPath };
        } catch (error: any) {
            return { success: false, inputPath: 'primitive', outputPath, error: error.message };
        }
    }

    /**
     * Convert multiple 3D models in batch
     */
    async convertBatch(items: Array<{ input: string; output: string }>, assetsOutputDir?: string): Promise<Model3DConvertResult[]> {
        return Promise.all(items.map(item => this.convert(item.input, item.output, assetsOutputDir)));
    }

    /**
     * Convert all 3D models in assets directory to build output
     */
    async convertAssetsDir(assetsDir: string, outputDir: string): Promise<Model3DConvertResult[]> {
        if (!fs.existsSync(assetsDir)) {
            return [];
        }

        const modelExts = ['.obj', '.gltf'];
        const items: Array<{ input: string; output: string }> = [];

        const scanDir = (dir: string) => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const fullPath = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    scanDir(fullPath);
                } else if (modelExts.includes(path.extname(entry.name).toLowerCase())) {
                    const relativePath = path.relative(assetsDir, fullPath);
                    const relativeDir = path.dirname(relativePath);
                    const ext = path.extname(entry.name).toLowerCase();
                    const baseName = path.basename(entry.name, ext);
                    
                    // 输出文件名格式：OBJ 用 desc_xxx.bin，GLTF 用 gltf_desc_xxx.bin
                    const outputFileName = ext === '.gltf' 
                        ? `gltf_desc_${baseName}.bin`
                        : `desc_${baseName}.bin`;
                    const outputPath = path.join(outputDir, relativeDir, outputFileName);
                    items.push({ input: fullPath, output: outputPath });
                }
            }
        };

        scanDir(assetsDir);
        return this.convertBatch(items, outputDir);
    }
}
