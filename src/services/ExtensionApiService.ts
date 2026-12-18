import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import * as vscode from 'vscode';
import { locateComponent } from './ComponentLocator';
import { HmlValidationService, ValidationResult } from './HmlValidationService';
import { HmlDiagnosticsService } from './HmlDiagnosticsService';
// 仅作类型使用；实例在首次栅格化请求时通过动态 import 创建，
// 避免 @resvg/resvg-wasm 在扩展激活期被同步 require。
import type { SvgRasterizeService } from './SvgRasterizeService';
import { loadProjectI18nCatalog } from '../project-i18n/files';
import { ProjectUtils } from '../utils/ProjectUtils';
import type { I18nCatalog } from '../project-i18n/types';
import { DesignerPanel } from '../designer/DesignerPanel';
import type { SelectionSnapshot } from '../shared/selectionContract';
import { SimulationService } from '../simulation/SimulationService';

/**
 * 端点配置接口
 */
interface EndpointConfig {
    endpoint: string;      // 如 "POST /api/new-project"
    method: string;        // 如 "POST" 或 "GET"
    command: string;       // 如 "honeygui.newProject"
    title: string;
    description: string;
    args?: string[];       // 参数说明
    needsUI?: boolean;     // 是否需要 UI 交互
}

/**
 * Extension HTTP API Service
 * 暴露 Extension 功能给外部工具（如 Claude Code）通过 HTTP 调用
 *
 * 设计原则：
 * - 每个功能一个独立的 HTTP 端点（一级命令）
 * - 内部统一复用 vscode.commands.executeCommand
 * - 保证功能对齐，零冗余
 * - 单一数据源：所有端点配置在 ENDPOINT_CONFIGS 中维护
 *
 * 如何添加新命令：
 * 1. 在 ENDPOINT_CONFIGS 数组中添加配置
 * 2. 在 handleRequest() 中添加路由匹配
 * 3. 实现对应的 handler 方法（调用 executeCommand）
 * 4. GET /api/commands 会自动包含新命令（无需手动更新）
 */
export class ExtensionApiService implements vscode.Disposable {
    /** 默认端口；实际值由 `honeygui.api.port` 决定，见 resolvePort() */
    private static readonly DEFAULT_PORT = 38912;
    private server: http.Server | undefined;
    private port: number = ExtensionApiService.DEFAULT_PORT;
    private context: vscode.ExtensionContext | undefined;
    private hmlValidator: HmlValidationService | undefined;
    private svgRasterizer: SvgRasterizeService | undefined;

    /**
     * 端点配置（单一数据源）
     * 新增命令时只需在这里添加配置，handleRequest 和 handleListCommands 会自动同步
     */
    private readonly ENDPOINT_CONFIGS: EndpointConfig[] = [
        // 项目相关
        {
            endpoint: 'POST /api/new-project',
            method: 'POST',
            command: 'honeygui.newProject',
            title: 'Create New Project',
            description: 'Create a new HoneyGUI project',
            needsUI: true
        },
        {
            endpoint: 'POST /api/open-project',
            method: 'POST',
            command: 'honeygui.openProject',
            title: 'Open Project',
            description: 'Open an existing HoneyGUI project',
            needsUI: true
        },
        {
            endpoint: 'POST /api/create-hml',
            method: 'POST',
            command: 'honeygui.createNewHmlInWorkspace',
            title: 'Create New HML File',
            description: 'Create a new HML file in workspace',
            needsUI: false
        },
        // 设计器相关
        {
            endpoint: 'POST /api/open-designer',
            method: 'POST',
            command: 'honeygui.openInDesigner',
            title: 'Open in Designer',
            description: 'Open HML file in visual designer',
            args: ['filePath: string'],
            needsUI: false
        },
        {
            endpoint: 'POST /api/open-text-editor',
            method: 'POST',
            command: 'honeygui.openInTextEditor',
            title: 'Open in Text Editor',
            description: 'Open HML file in text editor',
            args: ['uri: vscode.Uri or string'],
            needsUI: false
        },
        // 代码生成
        {
            endpoint: 'POST /api/codegen',
            method: 'POST',
            command: 'honeygui.codegen',
            title: 'Generate Code',
            description: 'Generate C code from HML',
            needsUI: false
        },
        // 仿真相关
        {
            endpoint: 'POST /api/build',
            method: 'POST',
            command: 'honeygui.build.start',
            title: 'Build (background)',
            description: 'Start a compile-only build in the background and return a jobId immediately. ' +
                'Poll GET /api/build/status?id=... for {state, result:{success, diagnostics}}. ' +
                'Send {"wait": true} to block instead and get the result in one response.',
            args: ['wait?: boolean'],
            needsUI: false
        },
        {
            endpoint: 'GET /api/build/status',
            method: 'GET',
            command: 'honeygui.build.status',
            title: 'Build Status',
            description: 'Get a background build job by id (or the latest one). state is running/succeeded/failed; ' +
                'result carries success and structured diagnostics (file/line/column/severity/message).',
            args: ['id?: string'],
            needsUI: false
        },
        {
            endpoint: 'POST /api/simulation/run',
            method: 'POST',
            command: 'honeygui.simulation',
            title: 'Run Simulation',
            description: 'Build and run simulation',
            needsUI: false
        },
        {
            endpoint: 'POST /api/simulation/debug',
            method: 'POST',
            command: 'honeygui.simulation.debug',
            title: 'Debug Simulation',
            description: 'Build then launch the simulator in a debug session',
            needsUI: false
        },
        {
            endpoint: 'POST /api/simulation/stop',
            method: 'POST',
            command: 'honeygui.simulation.stop',
            title: 'Stop Simulation',
            description: 'Stop running simulation',
            needsUI: false
        },
        // 工具
        {
            endpoint: 'POST /api/tools',
            method: 'POST',
            command: 'honeygui.tools',
            title: 'Resource Conversion Tools',
            description: 'Open resource conversion tools panel',
            needsUI: true
        },
        // 环境
        {
            endpoint: 'POST /api/environment/refresh',
            method: 'POST',
            command: 'honeygui.environment.refresh',
            title: 'Refresh Environment',
            description: 'Refresh build environment check',
            needsUI: false
        },
        // HML 验证
        {
            endpoint: 'POST /api/validate-hml',
            method: 'POST',
            command: '', // 不复用命令，直接调用服务
            title: 'Validate HML',
            description: 'Validate HML XML content (supports hmlContent or filePath)',
            args: ['hmlContent: string | filePath: string'],
            needsUI: false
        },
        {
            endpoint: 'GET /api/diagnostics',
            method: 'GET',
            command: '', // 直接读 HmlDiagnosticsService 的快照
            title: 'Validation Diagnostics',
            description: 'Latest auto-validation results for every HML file the editor has seen (saved or edited). ' +
                'Cheaper than calling /api/validate-hml per file. Optional ?file=ui/main.hml filters one file.',
            args: ['file?: string'],
            needsUI: false
        },
        // 控件定位（只读）
        {
            endpoint: 'GET /api/component',
            method: 'GET',
            command: '', // 直接调用 ComponentLocator，没有对应命令
            title: 'Locate Component',
            description: 'Given a component id: its HML node (file, line, snippet), the images and fonts it ' +
                'references, the events bound in the HML, and where each callback is implemented. ' +
                'Reported callback locations are confirmed only when exactly one real implementation exists; ' +
                'generated weak stubs are listed separately. Optional ?file= picks the HML file, otherwise ' +
                'the file open in the active designer is used. Returns COMPONENT_NOT_FOUND instead of guessing.',
            args: ['id: string', 'file?: string'],
            needsUI: false
        },
        // 实时选区（只读）
        {
            endpoint: 'GET /api/selection',
            method: 'GET',
            command: '', // 直接问 DesignerPanel 要 webview 的内存态，没有对应命令
            title: 'Current Selection',
            description: 'Current designer selection: project, page, selected component ids with ' +
                'name/type/parent/position, and whether the project has unsaved changes. Reads the live ' +
                'canvas state (unsaved drags included); never reads or writes files. Returns ' +
                'NO_ACTIVE_DESIGNER when no designer editor is open — it does not fall back to a previous selection.',
            needsUI: false
        },
        // SVG 栅格化（图标取材管线）
        {
            endpoint: 'POST /api/svg-to-image',
            method: 'POST',
            command: '', // 不复用命令，直接调用服务
            title: 'SVG to Image',
            description: 'Rasterize an SVG to PNG and write it into the project assets/. ' +
                'Returns assetPath (assets/<name>.png) for HML reference. ' +
                'loadedFonts lists auto-injected assets/*.ttf; icon sourcing uses vector icons without <text>, so it is usually ignorable.',
            args: ['svg: string', 'name: string', 'width: number', 'height?: number', 'overwrite?: boolean'],
            needsUI: false
        }
    ];

    /**
     * 解析实际监听的端口。
     *
     * 默认 38912，所有文档、MCP 转发层、外部 AI 都按这个端口约定。
     * 开发调试时同一台机器上会同时跑多个窗口（F5 的调试窗口 + 已安装版本），
     * 后启动的那个会绑不上——换端口即可共存。
     * 不自动换端口：否则调用方打 38912 可能落到另一个窗口的实例上，
     * 拿到的是别人的结果，比连不上更难查。
     *
     * 优先级：环境变量 > 设置项 > 默认。
     * 环境变量排在最前，是因为调试时 F5 的宿主和已安装版本常常打开**同一个工程目录**，
     * 读的是同一份 `.vscode/settings.json`——靠设置项分不开两者，谁先启动谁占住端口。
     * launch.json 里给调试宿主单独设 HONEYGUI_API_PORT 才能确定地分开。
     */
    private static resolvePort(): number {
        const fromEnv = Number(process.env.HONEYGUI_API_PORT);
        if (Number.isInteger(fromEnv) && fromEnv > 1024 && fromEnv < 65536) {
            return fromEnv;
        }
        const configured = vscode.workspace.getConfiguration().get<number>('honeygui.api.port');
        if (typeof configured === 'number' && Number.isInteger(configured) && configured > 1024 && configured < 65536) {
            return configured;
        }
        return ExtensionApiService.DEFAULT_PORT;
    }

    /** 当前实际监听的端口（`/api/version` 也返回它） */
    getPort(): number {
        return this.port;
    }

    /**
     * 启动 HTTP API Server
     */
    async start(context: vscode.ExtensionContext): Promise<void> {
        this.context = context;
        this.port = ExtensionApiService.resolvePort();

        // 初始化 HML 验证服务
        try {
            this.hmlValidator = new HmlValidationService();
            console.log('[API] HmlValidationService initialized');
        } catch (error) {
            console.error('[API] Failed to initialize HmlValidationService:', error);
        }

        // SVG 栅格化服务改为首次请求时惰性创建（见 getSvgRasterizer），
        // 使 @resvg/resvg-wasm 不出现在激活路径上。

        this.server = http.createServer(async (req, res) => {
            res.setHeader('Content-Type', 'application/json; charset=utf-8');

            // 只服务本机命令行工具（curl、AI agent 等）。浏览器发出的请求会带 Origin，
            // 一律拒绝：否则用户访问的任意网页都能跨站调用仿真、代码生成和文件读写接口。
            // 不回任何 CORS 头，预检请求也就无法通过。
            const rejection = this.checkRequestSource(req);
            if (rejection) {
                res.statusCode = 403;
                res.end(JSON.stringify({
                    success: false,
                    error: { code: 'FORBIDDEN', message: rejection }
                }));
                return;
            }

            try {
                await this.handleRequest(req, res);
            } catch (error: any) {
                console.error('API Error:', error);
                res.statusCode = 500;
                res.end(JSON.stringify({
                    success: false,
                    error: {
                        code: 'INTERNAL_ERROR',
                        message: error.message || 'Internal server error',
                    }
                }));
            }
        });

        return new Promise<void>((resolve, reject) => {
            this.server!.listen(this.port, '127.0.0.1', () => {
                // 成功启动是正常路径，静默记录日志即可，不弹信息框打扰用户；
                // 仅启动失败（端口占用等）才通过 showErrorMessage 提示（见下方 error 分支）。
                console.log(`HoneyGUI Extension API Server started on http://localhost:${this.port}`);
                resolve();
            });

            this.server!.on('error', (error: any) => {
                if (error.code === 'EADDRINUSE') {
                    // 最常见的成因是同一台机器上另一个 VS Code 窗口已经在跑本扩展。
                    // 只说「端口被占用」会让人以为是自己电脑的问题，查很久。
                    const message = vscode.l10n.t(
                        'HoneyGUI API port {0} is already in use — most likely another VS Code window is running this extension. Close that window, or set "honeygui.api.port" to a free port for this one.',
                        String(this.port)
                    );
                    console.error(message);
                    vscode.window.showErrorMessage(message);
                } else {
                    console.error('Server error:', error);
                    vscode.window.showErrorMessage(`Extension API Server error: ${error.message}`);
                }
                reject(error);
            });
        });
    }

    /**
     * 处理 HTTP 请求 - 路由分发
     */
    private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const url = req.url || '';
        const method = req.method || 'GET';

        console.log(`[API] ${method} ${url}`);

        // 基础端点（仅启用这两个）
        if (method === 'GET' && url === '/health') {
            return this.handleHealth(req, res);
        }
        if (method === 'GET' && url === '/api/version') {
            return this.handleVersion(req, res);
        }

        // HML 验证
        if (method === 'POST' && url === '/api/validate-hml') {
            return this.handleValidateHml(req, res);
        }
        if (method === 'GET' && url.startsWith('/api/diagnostics')) {
            return this.handleDiagnostics(req, res);
        }

        // 实时选区（只读）
        if (method === 'GET' && url === '/api/selection') {
            return this.handleSelection(req, res);
        }

        // 控件定位（只读）
        if (method === 'GET' && url.startsWith('/api/component')) {
            return this.handleLocateComponent(req, res);
        }

        // SVG 栅格化（图标取材管线）
        if (method === 'POST' && url === '/api/svg-to-image') {
            return this.handleSvgToImage(req, res);
        }

        // 只编译不运行，返回结构化诊断
        if (method === 'POST' && url === '/api/build') {
            return this.handleBuild(req, res);
        }
        if (method === 'GET' && url.startsWith('/api/build/status')) {
            return this.handleBuildStatus(req, res);
        }

        // 命令列表
        if (method === 'GET' && url === '/api/commands') {
            return this.handleListCommands(req, res);
        }

        // 项目相关
        if (method === 'POST' && url === '/api/new-project') {
            return this.handleNewProject(req, res);
        }
        if (method === 'POST' && url === '/api/open-project') {
            return this.handleOpenProject(req, res);
        }
        if (method === 'POST' && url === '/api/create-hml') {
            return this.handleCreateHml(req, res);
        }

        // 设计器相关
        if (method === 'POST' && url === '/api/open-designer') {
            return this.handleOpenDesigner(req, res);
        }
        if (method === 'POST' && url === '/api/open-text-editor') {
            return this.handleOpenTextEditor(req, res);
        }

        // 代码生成
        if (method === 'POST' && url === '/api/codegen') {
            return this.handleCodegen(req, res);
        }

        // 仿真相关
        if (method === 'POST' && url === '/api/simulation/run') {
            return this.handleSimulationRun(req, res);
        }
        if (method === 'POST' && url === '/api/simulation/debug') {
            return this.handleSimulationDebug(req, res);
        }
        if (method === 'POST' && url === '/api/simulation/stop') {
            return this.handleSimulationStop(req, res);
        }

        // 运行时检查（hd_inspect.c：读控件树 / 注入触摸 / 截图）
        if (method === 'GET' && url.startsWith('/api/simulation/inspect/state')) {
            return this.handleSimInspectState(req, res);
        }
        if (method === 'POST' && url === '/api/simulation/inspect/tap') {
            return this.handleSimInspectGesture(req, res, '/tap');
        }
        if (method === 'POST' && url === '/api/simulation/inspect/drag') {
            return this.handleSimInspectGesture(req, res, '/drag');
        }
        if (method === 'POST' && url === '/api/simulation/inspect/wait') {
            return this.handleSimInspectGesture(req, res, '/wait');
        }
        if (method === 'GET' && url.startsWith('/api/simulation/inspect/screenshot')) {
            return this.handleSimInspectScreenshot(req, res);
        }

        // 工具
        if (method === 'POST' && url === '/api/tools') {
            return this.handleTools(req, res);
        }
        // 环境
        if (method === 'POST' && url === '/api/environment/refresh') {
            return this.handleEnvironmentRefresh(req, res);
        }

        // 404 Not Found
        res.statusCode = 404;
        res.end(JSON.stringify({
            success: false,
            error: {
                code: 'NOT_FOUND',
                message: `Endpoint ${method} ${url} not found`,
            }
        }));
    }

    // ==================== 基础端点 ====================

    /**
     * GET /health - 健康检查
     */
    private async handleHealth(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        res.statusCode = 200;
        res.end(JSON.stringify({
            status: 'ok',
            service: 'HoneyGUI Extension API',
            port: this.port,
            timestamp: new Date().toISOString()
        }));
    }

    /**
     * GET /api/version - 获取版本信息
     */
    private async handleVersion(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const extension = vscode.extensions.getExtension('honeygui-visual-designer.honeygui-visual-designer');
        const packageJson = extension?.packageJSON || {};

        res.statusCode = 200;
        res.end(JSON.stringify({
            success: true,
            data: {
                name: packageJson.displayName || 'HoneyDesigner',
                version: packageJson.version || 'unknown',
                description: packageJson.description || '',
                vscodeEngine: packageJson.engines?.vscode || 'unknown',
                apiPort: this.port,
            }
        }));
    }

    /**
     * POST /api/svg-to-image - 将 SVG 栅格化为 PNG 并写入 assets/
     *
     * 请求体: { svg: string, name: string, width: number, height?: number, overwrite?: boolean }
     * 响应:   { success: true, data: { assetPath, absolutePath, width, height, bytes, loadedFonts } }
     * - 产物到 PNG 即止；PNG→.bin 由仿真/构建期处理。assetPath 形如 assets/<name>.png 供 HML 引用。
     * - loadedFonts 列出自动注入的 assets/*.ttf 文件名（去扩展名）；图标取材用矢量图标、不涉及 <text>，通常可忽略。
     */
    /**
     * 惰性获取 SVG 栅格化服务
     * @resvg/resvg-wasm 体积较大，仅在真正收到栅格化请求时才加载模块
     */
    private async getSvgRasterizer(): Promise<SvgRasterizeService> {
        if (!this.svgRasterizer) {
            const { SvgRasterizeService } = await import('./SvgRasterizeService');
            this.svgRasterizer = new SvgRasterizeService();
        }
        return this.svgRasterizer;
    }

    private async handleSvgToImage(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const body = await this.readBody(req);

        if (!body || typeof body.svg !== 'string' || typeof body.name !== 'string' || typeof body.width !== 'number') {
            res.statusCode = 400;
            res.end(JSON.stringify({
                success: false,
                error: {
                    code: 'INVALID_PARAMETER',
                    message: 'Required: svg (string), name (string), width (number); optional: height (number), overwrite (boolean)'
                }
            }));
            return;
        }

        const workspaceFolders = vscode.workspace.workspaceFolders;
        if (!workspaceFolders || workspaceFolders.length === 0) {
            res.statusCode = 400;
            res.end(JSON.stringify({
                success: false,
                error: { code: 'NO_WORKSPACE', message: 'No workspace folder is open' }
            }));
            return;
        }
        const projectRoot = workspaceFolders[0].uri.fsPath;

        try {
            const rasterizer = await this.getSvgRasterizer();
            const result = await rasterizer.svgToAsset(body.svg, projectRoot, body.name, {
                width: body.width,
                height: typeof body.height === 'number' ? body.height : undefined,
                overwrite: body.overwrite === true,
            });
            res.statusCode = 200;
            res.end(JSON.stringify({ success: true, data: result }));
        } catch (error: any) {
            const code = error?.code || 'RASTERIZE_FAILED';
            const statusMap: Record<string, number> = {
                INVALID_PARAMETER: 400, INVALID_NAME: 400, ASSET_EXISTS: 409, RASTERIZE_FAILED: 422
            };
            res.statusCode = statusMap[code] || 500;
            res.end(JSON.stringify({
                success: false,
                error: { code, message: error?.message || 'SVG rasterize failed' }
            }));
        }
    }

    /**
     * POST /api/validate-hml - 验证 HML XML 内容
     *
     * 支持两种方式：
     * 1. 传递 HML 内容: { "hmlContent": "<?xml version=\"1.0\"?>..." }
     * 2. 传递文件路径: { "filePath": "ui/main.hml" }
     *
     * 响应: { "valid": true/false, "errors": [...], "warnings": [...], "validationRules": [...] }
     */
    private async handleValidateHml(
        req: http.IncomingMessage,
        res: http.ServerResponse
    ): Promise<void> {
        try {
            const body = await this.readBody(req);

            // 检查参数
            if (!('hmlContent' in body) && !('filePath' in body)) {
                res.statusCode = 400;
                res.end(JSON.stringify({
                    success: false,
                    error: {
                        code: 'INVALID_PARAMETER',
                        message: 'Missing required parameter: hmlContent (HML XML string) or filePath (HML file path)'
                    }
                }));
                return;
            }

            if (!this.hmlValidator) {
                res.statusCode = 500;
                res.end(JSON.stringify({
                    success: false,
                    error: {
                        code: 'SERVICE_UNAVAILABLE',
                        message: 'HML Validation Service is not initialized'
                    }
                }));
                return;
            }

            let hmlContent: string;
            let i18nCatalog: I18nCatalog | undefined;
            let projectRoot: string | undefined;
            let previewLocale: string | undefined;
            let sourceFilePath: string | undefined;

            // 方式 1: 从请求体中直接获取 HML 内容
            if ('hmlContent' in body) {
                hmlContent = body.hmlContent;
            }
            // 方式 2: 从文件路径读取 HML 内容
            else {
                const filePath = body.filePath;

                // 解析文件路径（支持相对路径和绝对路径）
                const fs = require('fs');
                const path = require('path');

                if (typeof filePath !== 'string' || path.extname(filePath).toLowerCase() !== '.hml') {
                    res.statusCode = 400;
                    res.end(JSON.stringify({
                        success: false,
                        error: { code: 'INVALID_PARAMETER', message: 'filePath must point to a .hml file' }
                    }));
                    return;
                }

                let absolutePath: string;

                // 如果是绝对路径，直接使用
                if (path.isAbsolute(filePath)) {
                    absolutePath = filePath;
                } else {
                    // 相对路径，相对于当前工作区
                    const workspaceFolders = vscode.workspace.workspaceFolders;
                    if (!workspaceFolders || workspaceFolders.length === 0) {
                        res.statusCode = 400;
                        res.end(JSON.stringify({
                            success: false,
                            error: {
                                code: 'NO_WORKSPACE',
                                message: 'No workspace folder is open. Please open a workspace or provide an absolute file path.'
                            }
                        }));
                        return;
                    }
                    absolutePath = path.join(workspaceFolders[0].uri.fsPath, filePath);
                }

                // 检查文件是否存在
                if (!fs.existsSync(absolutePath)) {
                    res.statusCode = 404;
                    res.end(JSON.stringify({
                        success: false,
                        error: {
                            code: 'FILE_NOT_FOUND',
                            message: `File not found: ${filePath}`
                        }
                    }));
                    return;
                }

                // 读取文件内容
                try {
                    hmlContent = fs.readFileSync(absolutePath, 'utf-8');
                    sourceFilePath = absolutePath;
                    projectRoot = ProjectUtils.findProjectRoot(absolutePath) || undefined;
                    if (projectRoot) {
                        i18nCatalog = loadProjectI18nCatalog(projectRoot);
                        previewLocale = typeof body.previewLocale === 'string'
                            ? body.previewLocale
                            : i18nCatalog.defaultLocale;
                    }
                } catch (readError: any) {
                    res.statusCode = 500;
                    res.end(JSON.stringify({
                        success: false,
                        error: {
                            code: 'FILE_READ_ERROR',
                            message: `Failed to read file: ${readError.message}`
                        }
                    }));
                    return;
                }
            }

            // 验证 HML XML
            const result: ValidationResult = this.hmlValidator.validateHml(hmlContent, {
                projectRoot,
                previewLocale,
                i18nCatalog,
                filePath: sourceFilePath,
            });

            res.statusCode = 200;
            res.end(JSON.stringify({
                success: true,
                data: result
            }));

        } catch (error: any) {
            console.error('[API] Validation error:', error);
            res.statusCode = 500;
            res.end(JSON.stringify({
                success: false,
                error: {
                    code: 'VALIDATION_ERROR',
                    message: error.message || 'Validation failed'
                }
            }));
        }
    }

    /**
     * GET /api/diagnostics - 最近一次自动校验的全工程结果
     *
     * 编辑器在保存和磁盘变更时已经算过一遍，这里直接取结果，外部 AI 不必逐个文件
     * 调 validate-hml。可选 `?file=ui/main.hml` 只看一个文件。
     *
     * 注意：返回的是「最近一次」——文件没被保存或改动过就不会有它的条目。
     * 需要针对还没落盘的内容校验，仍然用 POST /api/validate-hml。
     */
    private async handleDiagnostics(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const url = req.url || '';
        const queryIndex = url.indexOf('?');
        const params = new URLSearchParams(queryIndex >= 0 ? url.slice(queryIndex + 1) : '');
        const file = params.get('file') || undefined;

        const snapshot = HmlDiagnosticsService.shared().snapshot(file);
        res.statusCode = 200;
        res.end(JSON.stringify({ success: true, data: snapshot }));
    }

    /**
     * GET /api/selection - 当前设计器的实时选区
     *
     * 只读 webview 的内存态：不读磁盘、不触发保存，刚拖动还没落盘的坐标也能读到。
     * 没有打开设计器时明确失败（NO_ACTIVE_DESIGNER），不回退到上一次的选区。
     */
    private async handleSelection(_req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const panel = DesignerPanel.getActivePanel();
        if (!panel) {
            res.statusCode = 503;
            res.end(JSON.stringify({
                success: false,
                error: {
                    code: 'NO_ACTIVE_DESIGNER',
                    message: 'No HoneyDesigner editor is open. Open an HML file in the designer and try again.',
                }
            }));
            return;
        }

        try {
            const snapshot: SelectionSnapshot = await panel.requestSelection();
            res.statusCode = 200;
            res.end(JSON.stringify({ success: true, data: snapshot }));
        } catch (error: any) {
            const code = typeof error?.code === 'string' ? error.code : 'SELECTION_FAILED';
            res.statusCode = code === 'SELECTION_TIMEOUT' ? 504 : 503;
            res.end(JSON.stringify({
                success: false,
                error: {
                    code,
                    message: error?.message || 'Failed to read the current selection',
                }
            }));
        }
    }

    /**
     * GET /api/component?id=btn_play[&file=ui/main.hml]
     *
     * 只读：磁盘上的 HML + 工程源码静态扫描，不写盘、不触发保存。
     * 定位不到就明确返回 COMPONENT_NOT_FOUND，不猜文件、不退到别的控件。
     */
    private async handleLocateComponent(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const url = req.url || '';
        const queryIndex = url.indexOf('?');
        const params = new URLSearchParams(queryIndex >= 0 ? url.slice(queryIndex + 1) : '');
        const componentId = params.get('id') || '';
        if (!componentId) {
            res.statusCode = 400;
            res.end(JSON.stringify({
                success: false,
                error: { code: 'INVALID_PARAMETER', message: 'Missing required parameter: id' }
            }));
            return;
        }

        // 文件：显式给就用它，否则用当前活动的设计器面板
        const panel = DesignerPanel.getActivePanel();
        let filePath = params.get('file') || panel?.currentFilePath || '';
        if (filePath && !path.isAbsolute(filePath)) {
            const workspaceFolders = vscode.workspace.workspaceFolders;
            if (!workspaceFolders || workspaceFolders.length === 0) {
                res.statusCode = 400;
                res.end(JSON.stringify({
                    success: false,
                    error: { code: 'NO_WORKSPACE', message: 'No workspace folder is open for the relative file path.' }
                }));
                return;
            }
            filePath = path.join(workspaceFolders[0].uri.fsPath, filePath);
        }
        if (!filePath) {
            res.statusCode = 400;
            res.end(JSON.stringify({
                success: false,
                error: {
                    code: 'NO_ACTIVE_DESIGNER',
                    message: 'No HML file given and no designer editor is open. Pass ?file=ui/main.hml.',
                }
            }));
            return;
        }

        const projectRoot = ProjectUtils.findProjectRoot(filePath);
        if (!projectRoot) {
            res.statusCode = 400;
            res.end(JSON.stringify({
                success: false,
                error: { code: 'NO_PROJECT', message: `No project root (project.json) found above ${filePath}` }
            }));
            return;
        }

        const location = locateComponent({
            projectRoot,
            filePath,
            componentId,
            unsavedChanges: DesignerPanel.isFileOpenWithUnsavedChanges(filePath),
        });
        if (!location) {
            res.statusCode = 404;
            res.end(JSON.stringify({
                success: false,
                error: {
                    code: 'COMPONENT_NOT_FOUND',
                    message: `Component "${componentId}" is not in ${path.relative(projectRoot, filePath)}. `
                        + 'If it was just added, save the file first.',
                }
            }));
            return;
        }

        res.statusCode = 200;
        res.end(JSON.stringify({ success: true, data: location }));
    }

    /**
     * GET /api/commands - 列出所有可用的命令和对应的 HTTP 端点
     * 自动从 ENDPOINT_CONFIGS 生成，无需手动维护
     */
    private async handleListCommands(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        res.statusCode = 200;
        res.end(JSON.stringify({
            success: true,
            data: {
                total: this.ENDPOINT_CONFIGS.length,
                commands: this.ENDPOINT_CONFIGS
            }
        }));
    }

    // ==================== 项目相关 ====================

    /**
     * POST /api/new-project - 创建新项目
     * 复用命令: honeygui.newProject
     */
    private async handleNewProject(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        await this.executeCommand('honeygui.newProject', res);
    }

    /**
     * POST /api/open-project - 打开项目
     * 复用命令: honeygui.openProject
     */
    private async handleOpenProject(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        await this.executeCommand('honeygui.openProject', res);
    }

    /**
     * POST /api/create-hml - 创建新 HML 文件
     * 复用命令: honeygui.createNewHmlInWorkspace
     */
    private async handleCreateHml(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        await this.executeCommand('honeygui.createNewHmlInWorkspace', res);
    }

    // ==================== 设计器相关 ====================

    /**
     * POST /api/open-designer - 在设计器中打开
     * 复用命令: honeygui.openInDesigner
     *
     * 请求体: { "filePath": "/path/to/file.hml" }
     */
    private async handleOpenDesigner(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const body = await this.readBody(req);
        const filePath = body.filePath;

        if (!filePath) {
            res.statusCode = 400;
            res.end(JSON.stringify({
                success: false,
                error: {
                    code: 'INVALID_PARAMETER',
                    message: 'Missing required parameter: filePath'
                }
            }));
            return;
        }

        await this.executeCommand('honeygui.openInDesigner', res, [filePath]);
    }

    /**
     * POST /api/open-text-editor - 在文本编辑器中打开
     * 复用命令: honeygui.openInTextEditor
     *
     * 请求体: { "filePath": "/path/to/file.hml" }
     */
    private async handleOpenTextEditor(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const body = await this.readBody(req);
        const filePath = body.filePath;

        if (!filePath) {
            res.statusCode = 400;
            res.end(JSON.stringify({
                success: false,
                error: {
                    code: 'INVALID_PARAMETER',
                    message: 'Missing required parameter: filePath'
                }
            }));
            return;
        }

        const uri = vscode.Uri.file(filePath);
        await this.executeCommand('honeygui.openInTextEditor', res, [uri]);
    }

    // ==================== 代码生成 ====================

    /**
     * POST /api/codegen - 生成 C 代码
     * 复用命令: honeygui.codegen
     */
    private async handleCodegen(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        await this.executeCommand('honeygui.codegen', res);
    }

    // ==================== 仿真相关 ====================

    /**
     * POST /api/build - 只编译不运行，返回结构化诊断
     *
     * 给 AI 自检用：仿真会弹窗口并占住进程，而这里只回答「能不能编过、错在哪」。
     * 响应里有 success（编译是否通过）和 diagnostics（文件/行/列/级别/消息）。
     */
    private async handleBuild(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        let body: any = {};
        try {
            body = await this.readBody(req);
        } catch {
            // 没有请求体等价于 {}：默认走后台模式
        }

        // interactive: false —— 多工作区且没打开 HML 时直接失败并说明原因，
        // 不弹 QuickPick；HTTP 调用方没法回答弹窗，只会一直挂着。
        //
        // 默认后台：立刻返回 jobId，编译在子进程里继续，调用方用 /api/build/status 查。
        // 一次全量编译要几分钟，同步等结果会让客户端超时，而超时之后结果就再也拿不到了。
        // `{"wait": true}` 保留同步语义，给简单脚本和 CI 用。
        const command = body?.wait === true ? 'honeygui.build' : 'honeygui.build.start';
        await this.executeCommand(command, res, [{ interactive: false }]);
    }

    /**
     * GET /api/build/status?id=build-1 - 查后台构建状态
     *
     * 不带 id 时返回最近一个任务。state 为 running / succeeded / failed；
     * 结束时 result 里是 { success, diagnostics, message }。
     */
    private async handleBuildStatus(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const url = req.url || '';
        const queryIndex = url.indexOf('?');
        const params = new URLSearchParams(queryIndex >= 0 ? url.slice(queryIndex + 1) : '');
        const jobId = params.get('id') || undefined;

        await this.executeCommand('honeygui.build.status', res, [jobId]);
    }

    /**
     * POST /api/simulation/run - 运行仿真
     * 复用命令: honeygui.simulation
     */
    private async handleSimulationRun(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        await this.executeCommand('honeygui.simulation', res);
    }

    /**
     * POST /api/simulation/debug - 调试仿真
     * 复用命令: honeygui.simulation.debug（编译后以调试会话运行）
     */
    private async handleSimulationDebug(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        await this.executeCommand('honeygui.simulation.debug', res);
    }

    /**
     * POST /api/simulation/stop - 停止仿真
     * 复用命令: honeygui.simulation.stop
     */
    private async handleSimulationStop(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        await this.executeCommand('honeygui.simulation.stop', res);
    }

    // ==================== 运行时检查（hd_inspect）====================

    /**
     * 正在运行的仿真器的 build 目录。取自仿真服务记下的运行器，
     * 多根工作区或工程不在工作区根目录时也能找对位置；没有仿真在运行时为 undefined。
     */
    private simBuildDir(): string | undefined {
        return SimulationService.getRunningBuildDir();
    }

    /** 截图存放的工程目录：build 目录的上一级 */
    private simProjectRoot(): string | undefined {
        const buildDir = this.simBuildDir();
        return buildDir ? path.dirname(buildDir) : undefined;
    }

    /** 读仿真检查服务的端口文件（仿真启动时写到 build/hd_inspect.port），短暂等待文件出现 */
    private async waitSimInspectPort(timeoutMs = 1500): Promise<number | undefined> {
        const buildDir = this.simBuildDir();
        if (!buildDir) {
            return undefined;
        }
        const portFile = path.join(buildDir, 'hd_inspect.port');
        const deadline = Date.now() + timeoutMs;
        for (;;) {
            try {
                const port = Number(fs.readFileSync(portFile, 'utf-8').trim());
                if (Number.isInteger(port) && port > 0 && port < 65536) {
                    return port;
                }
            } catch {
                // 文件还没写出来
            }
            if (Date.now() >= deadline) {
                return undefined;
            }
            await new Promise(resolve => setTimeout(resolve, 150));
        }
    }

    /** 向仿真检查服务（127.0.0.1:<port>）发 HTTP 请求 */
    private simInspectRequest(
        method: string,
        urlPath: string,
        payload?: any
    ): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
        return new Promise((resolve, reject) => {
            void this.waitSimInspectPort().then(port => {
                if (!port) {
                    const error: any = new Error('Simulator is not running or its inspect server is not ready');
                    error.code = 'SIM_NOT_RUNNING';
                    reject(error);
                    return;
                }
                const data = payload === undefined ? null : Buffer.from(JSON.stringify(payload), 'utf-8');
                const request = http.request({
                    host: '127.0.0.1',
                    port,
                    path: urlPath,
                    method,
                    headers: data
                        ? { 'Content-Type': 'application/json', 'Content-Length': String(data.length) }
                        : {},
                    timeout: 20000,
                }, response => {
                    const chunks: Buffer[] = [];
                    response.on('data', chunk => chunks.push(chunk));
                    response.on('end', () => resolve({
                        status: response.statusCode ?? 0,
                        headers: response.headers,
                        body: Buffer.concat(chunks),
                    }));
                });
                request.on('timeout', () => request.destroy(new Error('Simulator inspect request timed out')));
                request.on('error', reject);
                if (data) {
                    request.write(data);
                }
                request.end();
            }, reject);
        });
    }

    /** 把仿真检查服务的原始响应统一包成 { success, data | error } */
    private sendSimInspectResult(
        res: http.ServerResponse,
        result: { status: number; body: Buffer }
    ): void {
        const text = result.body.toString('utf-8');
        let data: any;
        try {
            data = JSON.parse(text);
        } catch {
            data = undefined;
        }
        res.setHeader('Content-Type', 'application/json');
        if (result.status !== 200 || !data || data.error) {
            res.statusCode = result.status === 200 ? 502 : result.status;
            res.end(JSON.stringify({
                success: false,
                error: {
                    code: (data && data.error && data.error.code) || `SIM_HTTP_${result.status}`,
                    message: (data && data.error && data.error.message) || text.slice(0, 200),
                },
            }));
            return;
        }
        res.statusCode = 200;
        res.end(JSON.stringify({ success: true, data }));
    }

    /** 仿真检查请求失败（没在运行 / 连不上）时回错 */
    private sendSimInspectError(res: http.ServerResponse, error: any): void {
        const notRunning = error && error.code === 'SIM_NOT_RUNNING';
        res.statusCode = notRunning ? 503 : 502;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({
            success: false,
            error: {
                code: notRunning ? 'SIM_NOT_RUNNING' : 'SIM_UNREACHABLE',
                message: error instanceof Error ? error.message : String(error),
            },
        }));
    }

    /**
     * GET /api/simulation/inspect/state?id=&depth=&visibleOnly=
     * 转发到仿真检查服务的 /state，返回运行时控件树快照。
     */
    private async handleSimInspectState(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        const query = new URLSearchParams();
        for (const key of ['id', 'depth', 'visibleOnly']) {
            const value = url.searchParams.get(key);
            if (value !== null && value !== '') {
                query.set(key, value);
            }
        }
        try {
            const result = await this.simInspectRequest('GET', `/state${query.toString() ? `?${query.toString()}` : ''}`);
            this.sendSimInspectResult(res, result);
        } catch (error) {
            this.sendSimInspectError(res, error);
        }
    }

    /**
     * POST /api/simulation/inspect/{tap|drag|wait}
     * 转发到仿真检查服务的同名接口（注入触摸 / 等待稳定）。
     */
    private async handleSimInspectGesture(req: http.IncomingMessage, res: http.ServerResponse, simPath: string): Promise<void> {
        let body: any = {};
        try {
            body = await this.readBody(req);
        } catch {
            body = {};
        }
        try {
            const result = await this.simInspectRequest('POST', simPath, body);
            this.sendSimInspectResult(res, result);
        } catch (error) {
            this.sendSimInspectError(res, error);
        }
    }

    /** 最小 PNG 编码：逐行 filter=0 + zlib 压缩（RGBA8888 输入） */
    private encodePngForInspect(width: number, height: number, rgba: Buffer): Buffer {
        const table = new Int32Array(256);
        for (let n = 0; n < 256; n++) {
            let c = n;
            for (let k = 0; k < 8; k++) {
                c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
            }
            table[n] = c;
        }
        const crc32 = (buffer: Buffer): number => {
            let c = 0xFFFFFFFF;
            for (let i = 0; i < buffer.length; i++) {
                c = table[(c ^ buffer[i]) & 0xFF] ^ (c >>> 8);
            }
            return (c ^ 0xFFFFFFFF) >>> 0;
        };
        const chunk = (type: string, data: Buffer): Buffer => {
            const typeBuf = Buffer.from(type, 'ascii');
            const length = Buffer.alloc(4);
            length.writeUInt32BE(data.length, 0);
            const crc = Buffer.alloc(4);
            crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
            return Buffer.concat([length, typeBuf, data, crc]);
        };
        const stride = width * 4;
        const raw = Buffer.alloc((stride + 1) * height);
        for (let y = 0; y < height; y++) {
            raw[y * (stride + 1)] = 0;
            rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
        }
        const ihdr = Buffer.alloc(13);
        ihdr.writeUInt32BE(width, 0);
        ihdr.writeUInt32BE(height, 4);
        ihdr[8] = 8;
        ihdr[9] = 6;
        const signature = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
        return Buffer.concat([
            signature,
            chunk('IHDR', ihdr),
            chunk('IDAT', zlib.deflateSync(raw)),
            chunk('IEND', Buffer.alloc(0)),
        ]);
    }

    /**
     * GET /api/simulation/inspect/screenshot?id=|rect=
     * 抓取仿真画面、编码成 PNG 存到 <project>/.honeygui/sim/，返回文件路径。
     */
    private async handleSimInspectScreenshot(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        const query = new URLSearchParams();
        for (const key of ['id', 'rect']) {
            const value = url.searchParams.get(key);
            if (value !== null && value !== '') {
                query.set(key, value);
            }
        }
        try {
            const result = await this.simInspectRequest('GET', `/screenshot${query.toString() ? `?${query.toString()}` : ''}`);
            const contentType = String(result.headers['content-type'] || '');
            if (result.status !== 200 || !contentType.startsWith('application/octet-stream')) {
                this.sendSimInspectResult(res, result);
                return;
            }
            const width = Number(result.headers['x-width'] || 0);
            const height = Number(result.headers['x-height'] || 0);
            if (!(width > 0 && height > 0) || result.body.length < width * height * 4) {
                res.statusCode = 502;
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({
                    success: false,
                    error: { code: 'BAD_FRAME', message: 'Incomplete frame data from the simulator' },
                }));
                return;
            }
            const root = this.simProjectRoot();
            if (!root) {
                res.statusCode = 503;
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({
                    success: false,
                    error: { code: 'SIM_NOT_RUNNING', message: 'The simulator stopped before the screenshot was saved' },
                }));
                return;
            }
            const png = this.encodePngForInspect(width, height, result.body);
            const outDir = path.join(root, '.honeygui', 'sim');
            fs.mkdirSync(outDir, { recursive: true });
            const file = path.join(outDir, `shot-${Date.now()}.png`);
            fs.writeFileSync(file, png);
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ success: true, data: { path: file, width, height } }));
        } catch (error) {
            this.sendSimInspectError(res, error);
        }
    }

    // ==================== 工具 ====================

    /**
     * POST /api/tools - 打开资源转换工具
     * 复用命令: honeygui.tools
     */
    private async handleTools(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        await this.executeCommand('honeygui.tools', res);
    }

    // ==================== 环境 ====================

    /**
     * POST /api/environment/refresh - 刷新环境检查
     * 复用命令: honeygui.environment.refresh
     */
    private async handleEnvironmentRefresh(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        await this.executeCommand('honeygui.environment.refresh', res);
    }

    // ==================== 通用方法 ====================

    /**
     * 执行 VSCode 命令（复用核心）
     * 所有端点最终都调用这个方法，保证复用和功能对齐
     */
    private async executeCommand(
        command: string,
        res: http.ServerResponse,
        args: any[] = []
    ): Promise<void> {
        try {
            console.log(`[API] Executing command: ${command}`, args.length > 0 ? args : '');

            // 复用 VSCode 命令实现
            const result = await vscode.commands.executeCommand(command, ...args);

            res.statusCode = 200;
            res.end(JSON.stringify({
                success: true,
                command: command,
                data: result
            }));

        } catch (error: any) {
            console.error(`[API] Command execution error:`, error);
            res.statusCode = 500;
            res.end(JSON.stringify({
                success: false,
                command: command,
                error: {
                    code: 'COMMAND_EXECUTION_ERROR',
                    message: error.message || 'Command execution failed'
                }
            }));
        }
    }

    /**
     * 校验请求来源，返回拒绝原因；合法时返回 undefined
     * - 带 Origin 头：来自浏览器页面（跨站请求或 DNS 重绑定），拒绝
     * - Host 不是本机地址：DNS 重绑定把恶意域名解析到 127.0.0.1 时 Host 仍是该域名，拒绝
     */
    private checkRequestSource(req: http.IncomingMessage): string | undefined {
        if (req.headers.origin !== undefined) {
            return 'Requests from web pages are not allowed';
        }
        const host = (req.headers.host || '').toLowerCase();
        const allowedHosts = [`localhost:${this.port}`, `127.0.0.1:${this.port}`];
        if (!allowedHosts.includes(host)) {
            return `Invalid Host header: ${host || '(empty)'}`;
        }
        return undefined;
    }

    /** 请求体上限：SVG 栅格化与 HML 校验的正文都远小于此 */
    private static readonly MAX_BODY_BYTES = 16 * 1024 * 1024;

    /**
     * 读取请求体
     */
    private readBody(req: http.IncomingMessage): Promise<any> {
        return new Promise((resolve, reject) => {
            const chunks: Buffer[] = [];
            let size = 0;
            req.on('data', (chunk: Buffer) => {
                size += chunk.length;
                if (size > ExtensionApiService.MAX_BODY_BYTES) {
                    reject(new Error('Request body too large'));
                    req.destroy();
                    return;
                }
                chunks.push(chunk);
            });
            req.on('end', () => {
                // 整体解码，避免多字节 UTF-8 字符被 chunk 边界切断
                const body = Buffer.concat(chunks).toString('utf-8');
                try {
                    if (body.trim() === '') {
                        resolve({});
                    } else {
                        resolve(JSON.parse(body));
                    }
                } catch (error) {
                    reject(new Error('Invalid JSON in request body'));
                }
            });
            req.on('error', reject);
        });
    }

    /**
     * 释放资源
     */
    dispose(): void {
        if (this.server) {
            this.server.close(() => {
                console.log('Extension API Server stopped');
            });
            this.server = undefined;
        }
    }
}
