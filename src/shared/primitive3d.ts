/**
 * Built-in 3D primitive definitions shared by the webview preview,
 * code generation and build-time descriptor conversion.
 *
 * Keep this module free of Node.js / VS Code / Three.js imports so it can run
 * in every runtime.
 */

export const PRIMITIVE_3D_TYPES = ['cube', 'plane', 'sphere', 'cylinder', 'cone'] as const;
export type Primitive3DType = typeof PRIMITIVE_3D_TYPES[number];

/** Bump when generated geometry or descriptor semantics change. */
export const PRIMITIVE_3D_FORMAT_VERSION = 2;
export const PRIMITIVE_3D_DESCRIPTOR_DIR = 'generated3d';

/** 径向分段数不超过该值时按棱面（平面法线）着色，否则使用平滑顶点法线。 */
export const PRIMITIVE_3D_FLAT_SEGMENT_LIMIT = 8;

export const PRIMITIVE_3D_MATERIALS = ['matte', 'plastic', 'metal'] as const;
export type Primitive3DMaterial = typeof PRIMITIVE_3D_MATERIALS[number];
export const PRIMITIVE_3D_DEFAULT_MATERIAL: Primitive3DMaterial = 'plastic';

export interface Primitive3DLighting {
    ambient: number;
    diffuse: number;
    specular: number;
    shininess: number;
}

/** 材质预设 → l3_point_light_t 的环境光 / 漫反射 / 高光 / 锐度。 */
export const PRIMITIVE_3D_MATERIAL_PRESETS: Record<Primitive3DMaterial, Primitive3DLighting> = {
    matte: { ambient: 0.55, diffuse: 0.55, specular: 0.08, shininess: 8 },
    plastic: { ambient: 0.5, diffuse: 0.62, specular: 0.4, shininess: 20 },
    metal: { ambient: 0.4, diffuse: 0.72, specular: 0.85, shininess: 48 },
};

/** 相机垂直视角（真实角度）。90 为引擎历史默认，新建图元预设 35 避免近距广角变形。 */
export const CAMERA_3D_DEFAULT_FOV = 90;
export const PRIMITIVE_3D_CAMERA_FOV = 35;

export interface Primitive3DSpec {
    type: Primitive3DType;
    width: number;
    height: number;
    depth: number;
    radius: number;
    segments: number;
    rings: number;
    color: string;
    emissive: number;
    material: Primitive3DMaterial;
    lighting: boolean;
}

export const PRIMITIVE_3D_DEFAULTS: Record<Primitive3DType, Primitive3DSpec> = {
    cube: { type: 'cube', width: 1.6, height: 1.6, depth: 1.6, radius: 0.9, segments: 32, rings: 16, color: '#1E6BFF', emissive: 0, material: PRIMITIVE_3D_DEFAULT_MATERIAL, lighting: true },
    plane: { type: 'plane', width: 2.4, height: 2.4, depth: 1.6, radius: 0.9, segments: 32, rings: 16, color: '#14D8CC', emissive: 0, material: PRIMITIVE_3D_DEFAULT_MATERIAL, lighting: true },
    sphere: { type: 'sphere', width: 1.6, height: 1.6, depth: 1.6, radius: 0.9, segments: 32, rings: 16, color: '#FF2D87', emissive: 0, material: PRIMITIVE_3D_DEFAULT_MATERIAL, lighting: true },
    cylinder: { type: 'cylinder', width: 1.6, height: 1.8, depth: 1.6, radius: 0.8, segments: 32, rings: 16, color: '#FF7A1A', emissive: 0, material: PRIMITIVE_3D_DEFAULT_MATERIAL, lighting: true },
    cone: { type: 'cone', width: 1.8, height: 1.8, depth: 1.8, radius: 0.9, segments: 32, rings: 16, color: '#12D65A', emissive: 0, material: PRIMITIVE_3D_DEFAULT_MATERIAL, lighting: true },
};

export interface Primitive3DVec3 {
    x: number;
    y: number;
    z: number;
}

export interface Primitive3DVertex {
    pos: Primitive3DVec3;
    normal: Primitive3DVec3;
    texcoord: { x: number; y: number };
}

export interface Primitive3DTriangle {
    vertices: [Primitive3DVertex, Primitive3DVertex, Primitive3DVertex];
}

export interface Primitive3DGeometry {
    triangles: Primitive3DTriangle[];
}

/**
 * 视图空间点光源相对物体中心的位置，按 worldZ 归一化。
 * worldZ = 30 时灯位于 (-15, -22, -20)，即左上前方；引擎无距离衰减，
 * 与物体到灯的方向 (-0.26, -0.39, -0.88) 等效。
 */
const PRIMITIVE_3D_LIGHT_OFFSET = { x: -0.5, y: -11 / 15, z: -5 / 3 };

export function normalizePrimitive3DType(value: unknown): Primitive3DType | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    return (PRIMITIVE_3D_TYPES as readonly string[]).includes(value)
        ? value as Primitive3DType
        : undefined;
}

export function normalizePrimitive3DMaterial(value: unknown): Primitive3DMaterial {
    return typeof value === 'string' && (PRIMITIVE_3D_MATERIALS as readonly string[]).includes(value)
        ? value as Primitive3DMaterial
        : PRIMITIVE_3D_DEFAULT_MATERIAL;
}

export function isPrimitive3DMode(data: Record<string, unknown> | undefined): boolean {
    return data?.modelSource === 'primitive';
}

function readNumber(value: unknown, fallback: number): number {
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) ? n : fallback;
}

function readBoolean(value: unknown, fallback: boolean): boolean {
    if (typeof value === 'boolean') {
        return value;
    }
    if (value === 'true' || value === 1) {
        return true;
    }
    if (value === 'false' || value === 0) {
        return false;
    }
    return fallback;
}

function readPositive(value: unknown, fallback: number): number {
    const n = readNumber(value, fallback);
    return n > 0 ? Math.min(n, 1000) : fallback;
}

function readInteger(value: unknown, fallback: number, min: number, max: number): number {
    const n = Math.round(readNumber(value, fallback));
    return Math.min(max, Math.max(min, n));
}

export function normalizeHexColor(value: unknown, fallback = '#1E6BFF'): string {
    if (typeof value !== 'string') {
        return fallback;
    }
    const match = value.trim().match(/^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/);
    if (!match) {
        return fallback;
    }
    let hex = match[1];
    if (hex.length === 3) {
        hex = hex.split('').map(c => c + c).join('');
    }
    // P1 primitives are opaque; an 8-digit color keeps its RGB channels.
    if (hex.length === 8) {
        hex = hex.slice(0, 6);
    }
    return '#' + hex.toUpperCase();
}

/** Convert #RRGGBB / #RGB to RGBA bytes used by lite3d materials. */
export function parsePrimitive3DColor(value: unknown): [number, number, number, number] {
    const hex = normalizeHexColor(value).slice(1);
    return [
        parseInt(hex.slice(0, 2), 16),
        parseInt(hex.slice(2, 4), 16),
        parseInt(hex.slice(4, 6), 16),
        255,
    ];
}

/** 相机垂直视角（度），缺省 90（与旧工程一致），限制在 10 - 170。 */
export function get3DCameraFov(data: Record<string, unknown> | undefined): number {
    return Math.min(170, Math.max(10, readNumber(data?.cameraFov, CAMERA_3D_DEFAULT_FOV)));
}

/**
 * Lite3D 的 d = tan(fov / 2) 使引擎参数等价于垂直视角 180 - fov，
 * 生成代码时把真实视角换算成引擎参数；90 度两侧一致，保持原样。
 */
export function toLite3DEngineFov(fov: number): number {
    return fov === 90 ? 90 : 180 - fov;
}

/** Normalize HML component data into a complete, deterministic spec. */
export function getPrimitive3DSpec(data: Record<string, unknown> | undefined): Primitive3DSpec {
    const type = normalizePrimitive3DType(data?.primitiveType) ?? 'cube';
    const d = PRIMITIVE_3D_DEFAULTS[type];
    return {
        type,
        width: readPositive(data?.primitiveWidth, d.width),
        height: readPositive(data?.primitiveHeight, d.height),
        depth: readPositive(data?.primitiveDepth, d.depth),
        radius: readPositive(data?.primitiveRadius, d.radius),
        segments: readInteger(data?.primitiveSegments, d.segments, 3, 64),
        rings: readInteger(data?.primitiveRings, d.rings, 2, 64),
        color: normalizeHexColor(data?.primitiveColor, d.color),
        emissive: Math.min(1, Math.max(0, readNumber(data?.primitiveEmissive, d.emissive))),
        material: normalizePrimitive3DMaterial(data?.primitiveMaterial),
        lighting: readBoolean(data?.primitiveLighting, d.lighting),
    };
}

export interface Primitive3DLightState extends Primitive3DLighting {
    enabled: boolean;
    material: Primitive3DMaterial;
    /** 引擎视图空间光源位置；Three 预览取 (x, -y, -z)。 */
    position: [number, number, number];
}

/** 按物体世界坐标计算引擎视图空间点光源位置。 */
export function getPrimitive3DLightPosition(
    worldX: number,
    worldY: number,
    worldZ: number
): [number, number, number] {
    const z = worldZ > 0 ? worldZ : 30;
    return [
        worldX + z * PRIMITIVE_3D_LIGHT_OFFSET.x,
        worldY + z * PRIMITIVE_3D_LIGHT_OFFSET.y,
        z + z * PRIMITIVE_3D_LIGHT_OFFSET.z,
    ];
}

/** 生成代码和画布预览共用的光照参数。 */
export function getPrimitive3DLightState(data: Record<string, unknown> | undefined): Primitive3DLightState {
    const spec = getPrimitive3DSpec(data);
    const preset = PRIMITIVE_3D_MATERIAL_PRESETS[spec.material];
    return {
        enabled: spec.lighting,
        material: spec.material,
        ambient: preset.ambient,
        diffuse: preset.diffuse,
        specular: preset.specular,
        shininess: preset.shininess,
        position: getPrimitive3DLightPosition(
            readNumber(data?.worldX, 0),
            readNumber(data?.worldY, 0),
            readNumber(data?.worldZ, 30),
        ),
    };
}

/** Flat primitive fields for a new component / shape switch. */
export function createPrimitive3DData(
    type: Primitive3DType,
    existing?: Record<string, unknown>
): Record<string, unknown> {
    const d = PRIMITIVE_3D_DEFAULTS[type];
    return {
        ...(existing || {}),
        modelSource: 'primitive',
        primitiveType: type,
        primitiveWidth: d.width,
        primitiveHeight: d.height,
        primitiveDepth: d.depth,
        primitiveRadius: d.radius,
        primitiveSegments: d.segments,
        primitiveRings: d.rings,
        primitiveColor: normalizeHexColor(existing?.primitiveColor, d.color),
        primitiveEmissive: readNumber(existing?.primitiveEmissive, d.emissive),
        primitiveMaterial: normalizePrimitive3DMaterial(existing?.primitiveMaterial),
        primitiveLighting: readBoolean(existing?.primitiveLighting, d.lighting),
        cameraFov: readNumber(existing?.cameraFov, PRIMITIVE_3D_CAMERA_FOV),
    };
}

/** Switch to primitive mode without discarding already edited primitive fields. */
export function ensurePrimitive3DData(
    data: Record<string, unknown> | undefined
): Record<string, unknown> {
    const current = { ...(data || {}) };
    const type = normalizePrimitive3DType(current.primitiveType) ?? 'cube';
    const d = PRIMITIVE_3D_DEFAULTS[type];
    // 外部模型默认 90 度广角，切到图元时换成图元预设视角，避免近距离透视变形。
    const currentFov = readNumber(current.cameraFov, CAMERA_3D_DEFAULT_FOV);
    return {
        ...current,
        modelSource: 'primitive',
        primitiveType: type,
        primitiveWidth: readPositive(current.primitiveWidth, d.width),
        primitiveHeight: readPositive(current.primitiveHeight, d.height),
        primitiveDepth: readPositive(current.primitiveDepth, d.depth),
        primitiveRadius: readPositive(current.primitiveRadius, d.radius),
        primitiveSegments: readInteger(current.primitiveSegments, d.segments, 3, 64),
        primitiveRings: readInteger(current.primitiveRings, d.rings, 2, 64),
        primitiveColor: normalizeHexColor(current.primitiveColor, d.color),
        primitiveEmissive: Math.min(1, Math.max(0, readNumber(current.primitiveEmissive, d.emissive))),
        primitiveMaterial: normalizePrimitive3DMaterial(current.primitiveMaterial),
        primitiveLighting: readBoolean(current.primitiveLighting, d.lighting),
        cameraFov: currentFov === CAMERA_3D_DEFAULT_FOV ? PRIMITIVE_3D_CAMERA_FOV : currentFov,
    };
}

function formatHashNumber(value: number): string {
    return Number(value.toFixed(6)).toString();
}

/** Two deterministic FNV-1a lanes; no Node crypto / randomness required. */
export function hashPrimitive3DText(text: string): string {
    let a = 0x811c9dc5;
    let b = 0x9e3779b9;
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        a = Math.imul(a ^ code, 0x01000193) >>> 0;
        b = Math.imul(b ^ code, 0x85ebca6b) >>> 0;
    }
    return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}

/**
 * Content key containing only fields that affect the generated descriptor.
 * Component id / layout / camera / rotation are intentionally excluded.
 */
export function getPrimitive3DKey(data: Record<string, unknown> | undefined): string {
    const s = getPrimitive3DSpec(data);
    const canonical: Record<string, unknown> = {
        version: PRIMITIVE_3D_FORMAT_VERSION,
        type: s.type,
        color: s.color,
        emissive: formatHashNumber(s.emissive),
    };
    switch (s.type) {
        case 'cube':
            canonical.width = formatHashNumber(s.width);
            canonical.height = formatHashNumber(s.height);
            canonical.depth = formatHashNumber(s.depth);
            break;
        case 'plane':
            canonical.width = formatHashNumber(s.width);
            canonical.height = formatHashNumber(s.height);
            break;
        case 'sphere':
            canonical.radius = formatHashNumber(s.radius);
            canonical.segments = s.segments;
            canonical.rings = s.rings;
            break;
        case 'cylinder':
        case 'cone':
            canonical.radius = formatHashNumber(s.radius);
            canonical.height = formatHashNumber(s.height);
            canonical.segments = s.segments;
            break;
    }
    return hashPrimitive3DText(JSON.stringify(canonical));
}

export function getPrimitive3DRelativePath(data: Record<string, unknown> | undefined): string {
    return `${PRIMITIVE_3D_DESCRIPTOR_DIR}/prim_${getPrimitive3DKey(data)}.bin`;
}

export function getPrimitive3DVfsPath(data: Record<string, unknown> | undefined): string {
    return '/' + getPrimitive3DRelativePath(data);
}

// ==================== Geometry ====================

function vec(x: number, y: number, z: number): Primitive3DVec3 {
    return { x, y, z };
}

function add(a: Primitive3DVec3, b: Primitive3DVec3): Primitive3DVec3 {
    return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

function sub(a: Primitive3DVec3, b: Primitive3DVec3): Primitive3DVec3 {
    return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

function dot(a: Primitive3DVec3, b: Primitive3DVec3): number {
    return a.x * b.x + a.y * b.y + a.z * b.z;
}

function cross(a: Primitive3DVec3, b: Primitive3DVec3): Primitive3DVec3 {
    return {
        x: a.y * b.z - a.z * b.y,
        y: a.z * b.x - a.x * b.z,
        z: a.x * b.y - a.y * b.x,
    };
}

function normalize(a: Primitive3DVec3): Primitive3DVec3 {
    const len = Math.hypot(a.x, a.y, a.z);
    return len > 1e-8 ? vec(a.x / len, a.y / len, a.z / len) : vec(0, 1, 0);
}

class GeometryBuilder {
    readonly triangles: Primitive3DTriangle[] = [];

    addTriangle(
        p0: Primitive3DVec3,
        p1: Primitive3DVec3,
        p2: Primitive3DVec3,
        n0: Primitive3DVec3,
        n1: Primitive3DVec3,
        n2: Primitive3DVec3,
        outwardHint: Primitive3DVec3,
        uv0: [number, number] = [0, 0],
        uv1: [number, number] = [1, 0],
        uv2: [number, number] = [1, 1]
    ): void {
        const raw = cross(sub(p1, p0), sub(p2, p0));
        if (Math.hypot(raw.x, raw.y, raw.z) < 1e-10) {
            return;
        }
        // glTF / Three.js front faces are counter-clockwise.
        if (dot(raw, outwardHint) < 0) {
            [p1, p2] = [p2, p1];
            [n0, n1, n2] = [n0, n2, n1];
            [uv0, uv1, uv2] = [uv0, uv2, uv1];
        }
        const make = (pos: Primitive3DVec3, normal: Primitive3DVec3, uv: [number, number]): Primitive3DVertex => ({
            pos,
            normal: normalize(normal),
            texcoord: { x: uv[0], y: uv[1] },
        });
        this.triangles.push({
            vertices: [make(p0, n0, uv0), make(p1, n1, uv1), make(p2, n2, uv2)],
        });
    }

    addQuad(
        p0: Primitive3DVec3,
        p1: Primitive3DVec3,
        p2: Primitive3DVec3,
        p3: Primitive3DVec3,
        n0: Primitive3DVec3,
        n1: Primitive3DVec3,
        n2: Primitive3DVec3,
        n3: Primitive3DVec3,
        outwardHint: Primitive3DVec3
    ): void {
        this.addTriangle(p0, p1, p2, n0, n1, n2, outwardHint, [0, 0], [1, 0], [1, 1]);
        this.addTriangle(p0, p2, p3, n0, n2, n3, outwardHint, [0, 0], [1, 1], [0, 1]);
    }
}

/** 用三角形自身的面法线覆盖顶点法线，得到棱面着色。 */
function flattenTriangleNormals(triangles: Primitive3DTriangle[]): void {
    for (const triangle of triangles) {
        const [a, b, c] = triangle.vertices;
        // 绕序已保证朝外，cross(b - a, c - a) 即外法线。
        const normal = normalize(cross(sub(b.pos, a.pos), sub(c.pos, a.pos)));
        a.normal = normal;
        b.normal = vec(normal.x, normal.y, normal.z);
        c.normal = vec(normal.x, normal.y, normal.z);
    }
}

function buildBox(builder: GeometryBuilder, width: number, height: number, depth: number): void {
    const x = width / 2;
    const y = height / 2;
    const z = depth / 2;
    const faces: Array<{ points: [Primitive3DVec3, Primitive3DVec3, Primitive3DVec3, Primitive3DVec3]; normal: Primitive3DVec3 }> = [
        { points: [vec(-x, -y, z), vec(x, -y, z), vec(x, y, z), vec(-x, y, z)], normal: vec(0, 0, 1) },
        { points: [vec(x, -y, -z), vec(-x, -y, -z), vec(-x, y, -z), vec(x, y, -z)], normal: vec(0, 0, -1) },
        { points: [vec(x, -y, z), vec(x, -y, -z), vec(x, y, -z), vec(x, y, z)], normal: vec(1, 0, 0) },
        { points: [vec(-x, -y, -z), vec(-x, -y, z), vec(-x, y, z), vec(-x, y, -z)], normal: vec(-1, 0, 0) },
        { points: [vec(-x, y, z), vec(x, y, z), vec(x, y, -z), vec(-x, y, -z)], normal: vec(0, 1, 0) },
        { points: [vec(-x, -y, -z), vec(x, -y, -z), vec(x, -y, z), vec(-x, -y, z)], normal: vec(0, -1, 0) },
    ];
    for (const face of faces) {
        const [p0, p1, p2, p3] = face.points;
        builder.addQuad(p0, p1, p2, p3, face.normal, face.normal, face.normal, face.normal, face.normal);
    }
}

function buildPlane(builder: GeometryBuilder, width: number, height: number): void {
    const x = width / 2;
    const y = height / 2;
    // HoneyGUI's default camera looks from -Z toward +Z (raw Y is visually down),
    // so the default-facing side of a zero-thickness plane faces -Z.
    const front = vec(0, 0, -1);
    const back = vec(0, 0, 1);
    const vertices: [Primitive3DVec3, Primitive3DVec3, Primitive3DVec3, Primitive3DVec3] = [
        vec(-x, -y, 0),
        vec(x, -y, 0),
        vec(x, y, 0),
        vec(-x, y, 0),
    ];
    builder.addQuad(vertices[0], vertices[1], vertices[2], vertices[3], front, front, front, front, front);
    // A zero-thickness plane is visible from both sides in the preview.
    builder.addQuad(vertices[0], vertices[1], vertices[2], vertices[3], back, back, back, back, back);
}

function buildSphere(builder: GeometryBuilder, radius: number, segments: number, rings: number): void {
    const point = (i: number, j: number): Primitive3DVertex => {
        const theta = (i / segments) * Math.PI * 2;
        const phi = (j / rings) * Math.PI;
        const sinPhi = Math.sin(phi);
        const pos = vec(
            radius * sinPhi * Math.cos(theta),
            radius * Math.cos(phi),
            radius * sinPhi * Math.sin(theta)
        );
        return {
            pos,
            normal: normalize(pos),
            texcoord: { x: i / segments, y: 1 - j / rings },
        };
    };
    for (let j = 0; j < rings; j++) {
        for (let i = 0; i < segments; i++) {
            const a = point(i, j);
            const b = point(i + 1, j);
            const c = point(i + 1, j + 1);
            const d = point(i, j + 1);
            const hint = add(add(a.pos, b.pos), add(c.pos, d.pos));
            if (j === 0) {
                builder.addTriangle(a.pos, c.pos, d.pos, a.normal, c.normal, d.normal, hint,
                    [a.texcoord.x, a.texcoord.y], [c.texcoord.x, c.texcoord.y], [d.texcoord.x, d.texcoord.y]);
            } else if (j === rings - 1) {
                builder.addTriangle(a.pos, b.pos, c.pos, a.normal, b.normal, c.normal, hint,
                    [a.texcoord.x, a.texcoord.y], [b.texcoord.x, b.texcoord.y], [c.texcoord.x, c.texcoord.y]);
            } else {
                builder.addTriangle(a.pos, b.pos, c.pos, a.normal, b.normal, c.normal, hint,
                    [a.texcoord.x, a.texcoord.y], [b.texcoord.x, b.texcoord.y], [c.texcoord.x, c.texcoord.y]);
                builder.addTriangle(a.pos, c.pos, d.pos, a.normal, c.normal, d.normal, hint,
                    [a.texcoord.x, a.texcoord.y], [c.texcoord.x, c.texcoord.y], [d.texcoord.x, d.texcoord.y]);
            }
        }
    }
}

function buildCylinder(builder: GeometryBuilder, radius: number, height: number, segments: number): void {
    const half = height / 2;
    // Raw Y points down in the engine/preview convention; -Y is visually up.
    const up = vec(0, -1, 0);
    const down = vec(0, 1, 0);
    for (let i = 0; i < segments; i++) {
        const t0 = (i / segments) * Math.PI * 2;
        const t1 = ((i + 1) / segments) * Math.PI * 2;
        const c0 = Math.cos(t0);
        const s0 = Math.sin(t0);
        const c1 = Math.cos(t1);
        const s1 = Math.sin(t1);
        const p0 = vec(radius * c0, -half, radius * s0);
        const p1 = vec(radius * c1, -half, radius * s1);
        const p2 = vec(radius * c1, half, radius * s1);
        const p3 = vec(radius * c0, half, radius * s0);
        const n0 = vec(c0, 0, s0);
        const n1 = vec(c1, 0, s1);
        builder.addQuad(p0, p1, p2, p3, n0, n1, n1, n0, vec(c0 + c1, 0, s0 + s1));

        const topCenter = vec(0, -half, 0);
        const bottomCenter = vec(0, half, 0);
        builder.addTriangle(topCenter, p0, p1, up, up, up, up);
        builder.addTriangle(bottomCenter, p3, p2, down, down, down, down);
    }
}

function buildCone(builder: GeometryBuilder, radius: number, height: number, segments: number): void {
    const half = height / 2;
    // Raw Y points down: apex at -half (visually top), base ring at +half (bottom).
    const apex = vec(0, -half, 0);
    const baseDown = vec(0, 1, 0);
    for (let i = 0; i < segments; i++) {
        const t0 = (i / segments) * Math.PI * 2;
        const t1 = ((i + 1) / segments) * Math.PI * 2;
        const tm = (t0 + t1) / 2;
        const b0 = vec(radius * Math.cos(t0), half, radius * Math.sin(t0));
        const b1 = vec(radius * Math.cos(t1), half, radius * Math.sin(t1));
        // 侧面平滑法线：底面顶点沿母线法向抬起分量，锥尖取相邻两条母线法线的平均。
        const n0 = normalize(vec(Math.cos(t0) * height, -radius, Math.sin(t0) * height));
        const n1 = normalize(vec(Math.cos(t1) * height, -radius, Math.sin(t1) * height));
        const tipNormal = normalize(add(n0, n1));
        builder.addTriangle(apex, b0, b1, tipNormal, n0, n1, vec(Math.cos(tm), 0, Math.sin(tm)));

        const baseCenter = vec(0, half, 0);
        builder.addTriangle(baseCenter, b0, b1, baseDown, baseDown, baseDown, baseDown);
    }
}

export function buildPrimitive3DGeometry(spec: Primitive3DSpec): Primitive3DGeometry {
    const builder = new GeometryBuilder();
    switch (spec.type) {
        case 'cube':
            buildBox(builder, spec.width, spec.height, spec.depth);
            break;
        case 'plane':
            buildPlane(builder, spec.width, spec.height);
            break;
        case 'sphere':
            buildSphere(builder, spec.radius, spec.segments, spec.rings);
            break;
        case 'cylinder':
            buildCylinder(builder, spec.radius, spec.height, spec.segments);
            break;
        case 'cone':
            buildCone(builder, spec.radius, spec.height, spec.segments);
            break;
    }
    // 低分段保持棱面（与平滑法线一起写入描述符，预览与设备一致）。
    if ((spec.type === 'sphere' || spec.type === 'cylinder' || spec.type === 'cone')
        && spec.segments <= PRIMITIVE_3D_FLAT_SEGMENT_LIMIT) {
        flattenTriangleNormals(builder.triangles);
    }
    return { triangles: builder.triangles };
}
