import * as fs from 'fs';
import * as path from 'path';
import { HmlParser } from '../hml/HmlParser';
import { scanOpenTags, parseTagAttributes, stripXmlComments } from '../hml/tagScan';
import { forEachLiveTimerSwitchView } from '../hml/timerNav';
import { validateComponentId } from '../webview/utils/validation';
import { Component } from '../hml/types';
import { ProjectUtils } from '../utils/ProjectUtils';
import { COMPONENT_ENGINE_SUPPORT } from '../codegen/engineSupport';
import { loadSharedStyleLibrary } from '../shared/sharedStylesFile';
import { absoluteRectOf, rectContains, AbsoluteRect } from '../shared/componentGeometry';
import { HML_ATTRIBUTE_NAMES, HML_ATTRIBUTE_NAME_SET } from '../shared/hmlAttributeNames';
import { findUnusedKeys } from '../project-i18n/catalog';
import type { I18nCatalog } from '../project-i18n/types';

export type TargetEngine = 'honeygui' | 'lvgl';

/** 需要字体文件的文本组件（生成的 C 在缺 fontFile 时跳过 type_set） */
const LABEL_TYPES = new Set(['hg_label', 'hg_time_label', 'hg_timer_label']);

/**
 * 可点目标的最小边长（像素）。
 *
 * 不套用 iOS 的 44pt：那是按手指的物理尺寸定的，而这里的单位是屏幕像素，
 * 454 圆屏和 800×480 屏上同一个像素值的物理大小差很多。更关键的是
 * HML 规范本身的默认组件高度就是 40（`| height | int | 40 |`），拿 44 卡会
 * 把规范自己的默认值判成缺陷。32 以下才是真的按不准。
 */
const MIN_TOUCH_TARGET = 32;

/**
 * 布局判定的容差（像素）。
 *
 * 贴边设计、圆角与抗锯齿让「包围盒出界」和「用户看到的出界」差几个像素，
 * 不留容差会把对齐到边界的正常设计全报出来。
 */
const LAYOUT_TOLERANCE = 4;

/** 工程入口页存在性的缓存时长（毫秒） */
const ENTRY_VIEW_CACHE_MS = 5000;

/**
 * 常见的短别名写法 → 真正的属性名。
 *
 * 这些名字都只有一两个字符，没法参与编辑距离比对，但 `w`/`h` 是最容易被写上的
 * 「看起来像尺寸」的属性——解析器不认它们，组件尺寸会静默退回默认的 100×40。
 */
const ATTRIBUTE_ALIASES: Readonly<Record<string, string>> = {
    w: 'width',
    h: 'height',
};

/**
 * HML 验证服务
 *
 * 功能：验证 HML XML 内容是否符合 HML-Spec.md 规范
 * 用途：提供给 HTTP API (/api/validate-hml) 和内部模块使用
 *
 * 执行的验证规则（共 17 项）：
 * ┌─────────────────────────────────────────────────────────────────────────┐
 * │ 1. 内容非空检查         - 确保 HML 内容不为空                           │
 * │ 2. XML 语法验证         - 使用 fast-xml-parser 验证 XML 格式            │
 * │ 3. 文档结构验证         - 必须有 <meta> 和 <view> 元素                  │
 * │ 4. 组件 ID 验证         - 全局唯一性 + C 标识符格式                     │
 * │ 5. 组件嵌套规则验证     - 容器/非容器组件嵌套约束                       │
 * │ 6. hg_view 不嵌套验证   - hg_view 不能嵌套在另一个 hg_view 中          │
 * │ 7. 资源路径格式验证     - 图像 assets/ 开头、字体 fontFile / 开头      │
 * │ 8. Entry View 唯一性验证 - 必须有且只有一个 entry="true" 的 hg_view    │
 * │ 9. hg_view id 缺失警告  - hg_view 缺 id 无法作为跳转目标               │
 * │10. switchView 悬空目标   - target 未匹配 ui/ 内任何 view id/name        │
 * └─────────────────────────────────────────────────────────────────────────┘
 *
 * 11. 目标引擎支持验证   - 组件在当前 targetEngine 下是否可用
 * 12. 资源文件存在性验证 - src / imageOn / imageOff / fontFile 指向的文件是否存在
 * 13. 文本组件字体检查   - hg_label 系列没有 fontFile 时给警告
 * 14. 可点区域尺寸检查   - 可点组件小于 44×44 且没有更大的可点祖先
 * 15. 内容出屏检查       - 可点组件超出所属 hg_view（滚动容器、动画组件跳过）
 * 16. 可点区域互相遮挡   - 同父下可点组件被后绘制的可点组件完全覆盖
 * 17. 属性名拼写检查     - 属性名与规范里的某个名字只差一两个字符
 *
 * 11–13 需要工程根目录：只有 projectRoot 可知时才能读 project.json、遍历 assets/、
 * 展开 styles.json。传 hmlContent 却不给工程根的调用方会跳过这三项（引用资源时会
 * 给一条警告说明未检查）。
 *
 * 14–16 是纯几何判定，不需要工程文件，但全部只给 warning：布局问题需要判断
 * 「是不是故意的」，按错误报会拦下本来能正常运行的工程。
 *
 * 验证依据：/vibe-designer/skills/honeygui-designer/references/hml-spec.md
 *
 * 返回结果：
 * - valid: boolean           - 是否通过验证
 * - errors: ValidationError[] - 错误列表（如果有）
 * - warnings: ValidationWarning[] - 警告列表（如果有）
 * - validationRules: string[] - 执行的验证规则列表
 */
export class HmlValidationService {
    private parser: HmlParser;
    /** 工程里是否有入口页的缓存，避免每次保存都扫一遍 ui/ */
    private readonly _entryViewCache = new Map<string, { hasEntry: boolean; checkedAt: number }>();

    // 容器组件类型（可以包含子组件）
    private readonly containerTypes = new Set([
        'hg_view', 'hg_window', 'hg_list', 'hg_list_item', 'hg_menu_cellular'
    ]);

    constructor() {
        this.parser = new HmlParser();
    }

    /**
     * 验证 HML XML 内容
     * @param hmlContent HML XML 字符串
     * @returns 验证结果
     *
     * 执行的验证规则（按 HML-Spec.md 规范）：
     * 1. 基础检查：内容非空
     * 2. XML 语法验证：使用 HmlParser 解析，检查 XML 格式是否正确
     * 3. 文档结构验证：必须有 <meta> 和 <view> 元素
     * 4. 组件 ID 验证：全局唯一性 + 格式符合 C 标识符规范
     * 5. 组件嵌套规则验证：只有容器组件可以包含子组件
     * 6. hg_view 不嵌套验证：hg_view 不能嵌套在另一个 hg_view 中
     * 7. 资源路径格式验证：图像 src/imageOn/imageOff 以 'assets/' 开头、字体 fontFile 以 '/' 开头
     * 8. Entry View 唯一性验证：必须有且只有一个 hg_view 的 entry="true"
     */
    public validateHml(hmlContent: string, context: HmlValidationContext = {}): ValidationResult {
        const errors: ValidationError[] = [];
        const warnings: ValidationWarning[] = [];
        const validationRules: string[] = [];

        try {
            // ========================================
            // 规则 1: 基础检查 - 内容非空
            // ========================================
            validationRules.push('内容非空检查');
            if (!hmlContent || hmlContent.trim() === '') {
                return {
                    valid: false,
                    errors: [{
                        type: 'syntax',
                        message: 'HML content is empty'
                    }],
                    warnings: [],
                    validationRules
                };
            }

            // ========================================
            // 规则 2: XML 语法验证
            // 使用 HmlParser（基于 fast-xml-parser）解析
            // 会自动检查：标签闭合、属性格式、XML 声明等
            // ========================================
            validationRules.push('XML 语法验证');
            // 传入文件路径（若调用方提供）：无 id 组件的 fallback id 以 basename 为种子，
            // 保证校验解析出的组件 id 与设计器/scanAllViews/codegen 对同一文件一致。
            // 样式库显式传入：字体、宽高可能来自 styles.json，不展开会让后面的
            // 字体检查和几何判定读到「没有 fontFile」的错误中间态。
            const styleRoot = context.projectRoot
                ?? (context.filePath ? ProjectUtils.findProjectRoot(context.filePath) : undefined);
            const document = this.parser.parse(hmlContent, context.filePath, {
                styleLibrary: loadSharedStyleLibrary(styleRoot).library
            });

            // ========================================
            // 规则 3: 文档结构验证
            // HML-Spec 要求：必须有 <meta> 和 <view>
            // ========================================
            validationRules.push('文档结构验证（<meta> 和 <view> 必须存在）');
            this.validateDocumentStructure(document, errors);

            // ========================================
            // 规则 4: 组件 ID 验证
            // - 全局唯一性：同一个 HML 文件中不能有重复 ID
            // - 格式验证：符合 C 标识符规范（lowercase_with_underscores）
            // - 不能使用 C 语言关键字（如 int, void 等）
            // ========================================
            validationRules.push('组件 ID 唯一性和格式验证（C 标识符规范）');
            const componentIds = new Set<string>();
            this.validateComponentIds(document.view.components || [], componentIds, errors);

            // ========================================
            // 规则 5: 组件嵌套规则验证（HML-Spec Section 5）
            // - 容器组件：hg_view, hg_window, hg_list, hg_list_item, hg_menu_cellular
            // - 只有容器组件可以包含子组件
            // - 非容器组件（如 hg_button, hg_label）不能有子组件
            // - 特殊规则：hg_list 的子组件应该是 hg_list_item
            // ========================================
            validationRules.push('组件嵌套规则验证（容器/非容器规则）');
            this.validateNestingRules(document.view.components || [], errors);

            // ========================================
            // 规则 6: hg_view 不嵌套验证（HML-Spec 特别说明）
            // - hg_view 不能嵌套在另一个 hg_view 中
            // - 这是 HML 的特殊设计约束
            // ========================================
            validationRules.push('hg_view 不嵌套规则验证');
            this.validateNoNestedViews(document.view.components || [], errors);

            // ========================================
            // 规则 7: 资源路径格式验证（按资源类型）
            // - 图像类 src/imageOn/imageOff：必须以 'assets/' 开头
            // - 字体 fontFile：必须以 '/' 开头
            // - 正确：src="assets/icon.png"、fontFile="/NotoSansSC-Medium.ttf"
            // - 错误：src="/icon.bin"、fontFile="NotoSansSC-Medium.ttf"
            // ========================================
            validationRules.push('资源路径格式验证（图像 assets/ 开头、字体 / 开头）');
            this.validateResourcePaths(document.view.components || [], errors, warnings);

            // ========================================
            // 规则 8: Entry View 唯一性验证（HML-Spec Section 6.1）
            // - 必须有且只有一个 hg_view 的 entry="true"
            // - 这是 HML 应用的入口点
            // ========================================
            validationRules.push('Entry View 唯一性验证（必须有且只有一个 entry="true"）');
            this.validateEntryView(document.view.components || [], context, errors);

            // ========================================
            // 规则 9: hg_view id 必填警告（HML-Spec Section 6.1）
            // - id 在 hg_view 上是 required（不同于其他组件的 auto-generated）
            // - switchView 的 target 依赖 view id 做导航引用，缺失 id 会导致无法被稳定引用
            // - 必须检测原始 XML：HmlParser 解析时已回填确定性 fallback id，
            //   解析后的组件上 !component.id 永远为假
            // ========================================
            validationRules.push('hg_view id 必填警告验证');
            this.validateViewIds(hmlContent, warnings);

            // ========================================
            // 规则 10: switchView 悬空跳转目标警告
            // - target 引用的 view（按 id 或 name，与运行时/导航图解析语义一致）
            //   必须存在于本文件或项目内其他 HML 中
            // - view 改名/删除后引用失去同步是此类错误的主要来源
            // ========================================
            validationRules.push('switchView 跳转目标存在性警告验证');
            this.validateSwitchViewTargets(document.view.components || [], context, warnings);

            if (context.i18nCatalog) {
                validationRules.push('多语言文本预览警告验证');
                this.validateI18n(document.view.components || [], context, warnings);
            }

            // ========================================
            // 规则 11: 目标引擎支持验证
            // - 组件在 project.json 的 targetEngine 下是否可用
            // - 不支持的组件只会生成占位对象，画面缺件
            // ========================================
            const targetEngine = context.targetEngine ?? this._resolveTargetEngine(context.projectRoot);
            if (targetEngine) {
                validationRules.push(`目标引擎支持验证（${targetEngine} 下不可用的组件）`);
                this.validateEngineSupport(document.view.components || [], targetEngine, errors);
            }

            // ========================================
            // 规则 12/13: 资源文件存在性与文本组件字体
            // - 需要工程根目录才能定位 assets/
            // ========================================
            if (context.projectRoot) {
                validationRules.push('资源文件存在性验证（src/imageOn/imageOff/fontFile）');
                this.validateAssetFiles(document.view.components || [], context.projectRoot, errors);

                validationRules.push('文本组件字体检查');
                this.validateLabelFonts(document.view.components || [], warnings);
            } else {
                this.warnUncheckedAssets(document.view.components || [], warnings);
            }

            // ========================================
            // 规则 14–16: 布局与可用性
            // - 只对可点的可见组件判定：装饰性出界、氛围光晕不在此列
            // - 全是算术题，不依赖资源加载，也不需要渲染
            // ========================================
            validationRules.push('可点区域尺寸检查');
            this.validateTouchTargetSize(document.view.components || [], warnings);

            validationRules.push('内容出屏检查');
            this.validateOutOfView(document.view.components || [], warnings);

            validationRules.push('可点区域互相遮挡检查');
            this.validateOverlappingTargets(document.view.components || [], warnings);

            validationRules.push('属性名拼写检查');
            this.validateAttributeNames(document.view.components || [], warnings);

            // ========================================
            // 返回验证结果
            // ========================================
            if (errors.length > 0) {
                return {
                    valid: false,
                    errors,
                    warnings,
                    validationRules
                };
            }

            return {
                valid: true,
                errors: [],
                warnings,
                validationRules
            };

        } catch (error: any) {
            // 解析失败（XML 语法错误或结构错误）
            return {
                valid: false,
                errors: [{
                    type: 'syntax',
                    message: error.message || 'HML parsing failed'
                }],
                warnings: [],
                validationRules: validationRules.length > 0 ? validationRules : ['XML 语法验证（失败）']
            };
        }
    }

    /**
     * 验证文档结构（必须有 meta 和 view）
     *
     * 验证内容：
     * - 检查是否存在 <meta> 元素
     * - 检查是否存在 <view> 元素
     *
     * 依据：HML-Spec.md 规定 HML 文档必须包含这两个顶层元素
     */
    private validateDocumentStructure(document: any, errors: ValidationError[]): void {
        if (!document.meta) {
            errors.push({
                type: 'structure',
                message: 'Missing <meta> section'
            });
        }
        if (!document.view) {
            errors.push({
                type: 'structure',
                message: 'Missing <view> section'
            });
        }
    }

    /**
     * 验证组件 ID（唯一性和格式）
     *
     * 验证内容：
     * 1. ID 唯一性：同一个 HML 文件中不能有重复的组件 ID
     * 2. ID 格式验证：
     *    - 必须符合 C 语言标识符规范
     *    - 推荐使用 lowercase_with_underscores 命名约定
     *    - 不能使用 C 语言关键字（如 int, void, return 等）
     *    - 不能以数字开头
     *    - 只能包含字母、数字、下划线
     *
     * 依据：HML-Spec.md，因为 HML 生成的 C 代码中组件 ID 会作为变量名
     */
    private validateComponentIds(
        components: Component[],
        existingIds: Set<string>,
        errors: ValidationError[]
    ): void {
        // HmlParser 返回的是扁平化的组件数组，不需要递归
        for (const component of components) {
            // 检查 ID 是否已存在（唯一性）
            if (existingIds.has(component.id)) {
                errors.push({
                    type: 'reference',
                    message: `Duplicate component ID: ${component.id}`,
                    componentId: component.id
                });
            }

            existingIds.add(component.id);

            // 验证 ID 格式（使用现有的验证函数）
            const idValidation = validateComponentId(
                component.id,
                Array.from(existingIds),
                component.id
            );

            if (!idValidation.valid && idValidation.error) {
                errors.push({
                    type: 'attribute',
                    message: idValidation.error,
                    componentId: component.id,
                    attribute: 'id'
                });
            }
        }
    }

    /**
     * 验证组件嵌套规则（HML-Spec Section 5）
     *
     * 验证内容：
     * 1. 容器组件识别：
     *    - 容器：hg_view, hg_window, hg_list, hg_list_item, hg_menu_cellular
     *    - 非容器：hg_button, hg_label, hg_image 等其他组件
     *
     * 2. 嵌套规则：
     *    - 只有容器组件可以包含子组件
     *    - 非容器组件不能有子组件
     *    - 例如：hg_button 不能包含 hg_image
     *
     * 3. 特殊规则：
     *    - hg_list 的直接子组件应该是 hg_list_item
     *    - 这是为了保证列表结构的正确性
     *
     * 依据：HML-Spec.md Section 5（Component Hierarchy）
     */
    private validateNestingRules(components: Component[], errors: ValidationError[]): void {
        for (const component of components) {
            const isContainer = this.containerTypes.has(component.type);

            // 如果是非容器组件，但有子组件，报错
            if (!isContainer && component.children && component.children.length > 0) {
                errors.push({
                    type: 'structure',
                    message: `Non-container component '${component.type}' cannot have children`,
                    componentId: component.id
                });
            }

            // 特殊规则：hg_list 的子组件应该是 hg_list_item
            if (component.type === 'hg_list') {
                const childComponents = components.filter(c => component.children?.includes(c.id));
                for (const child of childComponents) {
                    if (child.type !== 'hg_list_item') {
                        errors.push({
                            type: 'structure',
                            message: `hg_list should only contain hg_list_item, found: ${child.type}`,
                            componentId: component.id
                        });
                    }
                }
            }
        }
    }

    /**
     * 验证 hg_view 不嵌套规则（HML-Spec 特别说明）
     *
     * 验证内容：
     * - hg_view 不能嵌套在另一个 hg_view 中
     * - 这是 HML 的设计约束，用于简化页面层级结构
     *
     * 正确示例：
     * <view>
     *   <hg_view id="page1" entry="true">
     *     <hg_button id="btn1" />
     *   </hg_view>
     * </view>
     *
     * 错误示例：
     * <view>
     *   <hg_view id="page1" entry="true">
     *     <hg_view id="page2">  <!-- 错误：嵌套 hg_view -->
     *       <hg_button id="btn1" />
     *     </hg_view>
     *   </hg_view>
     * </view>
     *
     * 依据：HML-Spec.md 开头特别说明
     */
    private validateNoNestedViews(components: Component[], errors: ValidationError[]): void {
        const viewComponents = components.filter(c => c.type === 'hg_view');

        for (const view of viewComponents) {
            if (view.parent) {
                const parentComp = components.find(c => c.id === view.parent);
                if (parentComp && parentComp.type === 'hg_view') {
                    errors.push({
                        type: 'structure',
                        message: 'hg_view cannot be nested inside another hg_view',
                        componentId: view.id
                    });
                }
            }
        }
    }

    /**
     * 验证资源路径格式（按资源类型分别校验）
     *
     * 两类资源在 HML 中的路径约定不同——这与设计器产物、画布预览、codegen
     * 的实际行为一致（详见各自预览代码），不是随意约定：
     *
     * 1) 图像类（src / imageOn / imageOff）：必须以 'assets/' 开头
     *    - 画布预览 path.join(projectRoot, src) 不补任何前缀，故 src 必须自带 assets/，
     *      否则预览找不到文件（见 ImageWidget / useWebviewUri / AssetManager）。
     *    - codegen 会先 strip 'assets/'、再做 png→bin 转换（见 ImageGenerator）。
     *    - 设计器拖拽创建图像时生成的就是 'assets/xxx.png'（见 App.tsx / messageHandler）。
     *    - 正确：src="assets/icon.png"   错误：src="/icon.bin"、src="icon.png"
     *
     * 2) 字体（fontFile）：必须以 '/' 开头
     *    - 预览侧 useFontLoader 会主动补 'assets' 前缀（"assets" + fontFile），
     *      故 fontFile 必须以 / 开头才能拼出 assets/xxx.ttf。
     *    - 正确：fontFile="/NotoSansSC-Medium.ttf"   错误：fontFile="NotoSansSC-Medium.ttf"
     *
     * 注：HmlParser 返回扁平化组件数组，这里遍历即覆盖所有嵌套组件。
     */
    private validateResourcePaths(
        components: Component[],
        errors: ValidationError[],
        warnings: ValidationWarning[]
    ): void {
        // 图像类资源：路径必须以 'assets/' 开头
        const imageAttrs = ['src', 'imageOn', 'imageOff'];
        // 字体资源：路径必须以 '/' 开头（预览侧会补 'assets' 前缀）
        const fontAttrs = ['fontFile'];

        for (const component of components) {
            for (const attr of imageAttrs) {
                const value = (component.data as any)?.[attr];
                if (value && typeof value === 'string' && value.trim() !== '') {
                    if (!value.startsWith('assets/')) {
                        errors.push({
                            type: 'attribute',
                            message: `Image resource path must start with 'assets/', got: '${value}'`,
                            componentId: component.id,
                            attribute: attr
                        });
                    }
                }
            }

            for (const attr of fontAttrs) {
                const value = (component.data as any)?.[attr];
                if (value && typeof value === 'string' && value.trim() !== '') {
                    if (!value.startsWith('/')) {
                        errors.push({
                            type: 'attribute',
                            message: `Font path must start with '/', got: '${value}'`,
                            componentId: component.id,
                            attribute: attr
                        });
                    }
                }
            }
        }
    }

    /**
     * 验证 hg_view 的 id 是否已填写（best-practice 警告）
     *
     * 验证内容：
     * - hg_view 的 id 是 required（HML-Spec Section 6.1），不同于其他组件的 auto-generated
     * - switchView 的 target 引用 view id 做导航跳转，缺失 id 的 view 无法被稳定引用
     *
     * 实现说明：必须对**原始 XML 内容**做检测。HmlParser 会为无 id 的组件回填
     * 确定性 fallback id，解析后的组件树上 id 恒为非空，基于组件树的检测是死代码。
     *
     * 依据：HML-Spec.md Section 6.1（hg_view — View Container）
     */
    private validateViewIds(hmlContent: string, warnings: ValidationWarning[]): void {
        // 先剔除 XML 注释，避免注释掉的 <hg_view> 触发误报
        const contentWithoutComments = stripXmlComments(hmlContent);
        // 逐个提取 <hg_view ...> 开标签（含自闭合），检查其属性里是否声明了 id。
        // 不能用 /<hg_view\b[^>]*>/ 一把梭：属性值里出现 '>'（如 name="a > b"）是
        // 合法 XML，正则会在首个 '>' 处截断标签导致误报缺 id——必须尊重引号扫描
        // （scanOpenTags，与 NavEditService round-trip 预检共用）
        for (const openTag of scanOpenTags(contentWithoutComments, 'hg_view')) {
            const idValue = parseTagAttributes(openTag.attrsText).get('id')?.trim() ?? '';
            if (idValue === '') {
                warnings.push({
                    type: 'best-practice',
                    message: 'hg_view is missing an id — switchView targets and navigation edges reference views by id, so this view cannot be reliably targeted for navigation'
                });
            }
        }
    }

    /**
     * 规则 10：switchView 悬空跳转目标警告。
     *
     * 语义与运行时/导航图一致：target 按 view 的 id **或 name** 解析
     * （生成的 C 以 name 注册视图、name 缺省等于 id；导航图扫描也做 id/name
     * 双查找）。已知视图集合 = 本文件解析出的 hg_view ∪ 项目内其他 .hml 的
     * hg_view（tagScan 原文提取，不做全量解析，单文件读取失败静默跳过）。
     * 覆盖事件动作与定时器动作里的 switchView（定时器结构有 actions/segments
     * 两代形态，用递归遍历统一收集）。
     */
    private validateSwitchViewTargets(
        components: Component[],
        context: HmlValidationContext,
        warnings: ValidationWarning[]
    ): void {
        // 收集本文件的全部 switchView 引用
        const refs: Array<{ target: string; componentId: string; source: string }> = [];
        for (const comp of components) {
            for (const ec of comp.eventConfigs || []) {
                for (const action of ec.actions || []) {
                    if (action?.type === 'switchView' && typeof action.target === 'string' && action.target.trim() !== '') {
                        refs.push({ target: action.target, componentId: comp.id, source: `event "${ec.type}"` });
                    }
                }
            }
            // 定时器 switchView：谓词与导航图边采集共享（评审 I2），只把 codegen
            // 真会绑定并触发的跳转纳入判定——custom 模式 / disabled / 仅存在于
            // segmentsBackup 的跳转运行时根本不触发，不算悬空。
            forEachLiveTimerSwitchView(comp, comp.type === 'hg_view', ({ action }) => {
                refs.push({ target: action.target!, componentId: comp.id, source: 'timer' });
            });
        }
        if (refs.length === 0) {
            return;
        }

        // 已知视图 id/name：本文件 + 项目内其他 HML
        const known = new Set<string>();
        for (const comp of components) {
            if (comp.type === 'hg_view') {
                known.add(comp.id);
                if (comp.name) {
                    known.add(comp.name);
                }
            }
        }
        if (context.projectRoot) {
            const selfKey = context.filePath ? path.resolve(context.filePath) : null;
            // 已知 view 全集范围须与导航图/codegen 对齐——只认 ui/（评审 I3）。
            // 从项目根递归会把 ui/ 外一个同名 view 的杂散 .hml 当作有效目标，
            // 洗白真实悬空引用造成漏报。
            const uiDir = ProjectUtils.getUiDir(context.projectRoot);
            for (const file of this._findHmlFiles(uiDir)) {
                if (selfKey && path.resolve(file) === selfKey) {
                    continue;
                }
                try {
                    const raw = stripXmlComments(fs.readFileSync(file, 'utf-8'));
                    for (const tag of scanOpenTags(raw, 'hg_view')) {
                        const attrs = parseTagAttributes(tag.attrsText);
                        const id = attrs.get('id')?.trim() ?? '';
                        const name = attrs.get('name')?.trim() ?? '';
                        if (id) {
                            known.add(id);
                        }
                        if (name) {
                            known.add(name);
                        }
                    }
                } catch {
                    // 单文件读取失败不阻塞校验（可能是权限/编码问题，与本规则无关）
                }
            }
        }

        for (const ref of refs) {
            if (!known.has(ref.target)) {
                warnings.push({
                    type: 'best-practice',
                    componentId: ref.componentId,
                    message: `switchView target "${ref.target}" does not match any view id or name in the project — the jump will fail at runtime (source: component "${ref.componentId}", ${ref.source}). The target view may have been renamed or deleted; update or remove this action`
                });
            }
        }
    }

    /**
     * 工程里别的 HML 是否已经有入口页。
     *
     * 有工程根目录时扫一遍 ui/；同一工程的结果缓存几秒，避免每次保存都全量读盘。
     * 目标引擎的 entry 只要存在一处即可——「唯一」仍按单文件判（一个文件里出现两个
     * entry 依然报错）。
     */
    private _projectHasEntryView(context: HmlValidationContext): boolean {
        if (!context.projectRoot) {
            return false;
        }
        const cached = this._entryViewCache.get(context.projectRoot);
        if (cached && Date.now() - cached.checkedAt < ENTRY_VIEW_CACHE_MS) {
            return cached.hasEntry;
        }

        const uiDir = ProjectUtils.getUiDir(context.projectRoot);
        const selfKey = context.filePath ? path.resolve(context.filePath) : null;
        let hasEntry = false;

        for (const file of this._findHmlFiles(uiDir)) {
            if (selfKey && path.resolve(file) === selfKey) {
                continue;
            }
            try {
                const raw = stripXmlComments(fs.readFileSync(file, 'utf-8'));
                for (const tag of scanOpenTags(raw, 'hg_view')) {
                    const entry = parseTagAttributes(tag.attrsText).get('entry')?.trim().toLowerCase();
                    if (entry === 'true') {
                        hasEntry = true;
                        break;
                    }
                }
            } catch {
                // 单文件读取失败不影响判定
            }
            if (hasEntry) {
                break;
            }
        }

        this._entryViewCache.set(context.projectRoot, { hasEntry, checkedAt: Date.now() });
        return hasEntry;
    }

    /** 递归收集某根目录下全部 .hml（跳过依赖/产物/版本库目录；根不存在时返回空） */
    private _findHmlFiles(root: string): string[] {
        const skip = new Set(['node_modules', 'build', 'out', '.git', '.honeygui']);
        const results: string[] = [];
        const walk = (dir: string): void => {
            let entries: fs.Dirent[];
            try {
                entries = fs.readdirSync(dir, { withFileTypes: true });
            } catch {
                return;
            }
            for (const entry of entries) {
                if (entry.isDirectory()) {
                    if (!skip.has(entry.name)) {
                        walk(path.join(dir, entry.name));
                    }
                } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.hml')) {
                    results.push(path.join(dir, entry.name));
                }
            }
        };
        walk(root);
        return results;
    }

    /**
     * 验证 entry view 唯一性（只能有一个 entry="true"）
     *
     * 验证内容：
     * - 必须有且只有一个 hg_view 的 entry="true"
     * - entry view 是应用的入口点，定义了应用启动时显示的页面
     *
     * 正确示例：
     * <view>
     *   <hg_view id="page_main" entry="true">  <!-- 入口页面 -->
     *     <hg_button id="btn1" />
     *   </hg_view>
     *   <hg_view id="page_settings">            <!-- 其他页面 -->
     *     <hg_button id="btn2" />
     *   </hg_view>
     * </view>
     *
     * 错误示例 1（缺少 entry）：
     * <view>
     *   <hg_view id="page_main">               <!-- 错误：没有 entry="true" -->
     *     <hg_button id="btn1" />
     *   </hg_view>
     * </view>
     *
     * 错误示例 2（多个 entry）：
     * <view>
     *   <hg_view id="page1" entry="true">      <!-- 错误：多个 entry -->
     *   </hg_view>
     *   <hg_view id="page2" entry="true">      <!-- 错误：多个 entry -->
     *   </hg_view>
     * </view>
     *
     * 依据：HML-Spec.md Section 6.1（Entry View）
     */
    private validateEntryView(components: Component[], context: HmlValidationContext, errors: ValidationError[]): void {
        const entryViews = components.filter(c => {
            if (c.type !== 'hg_view') {
                return false;
            }
            const entry = (c.data as any)?.entry;
            // XML 属性可能是字符串 "true" 或 boolean true
            return entry === true || entry === 'true';
        });

        if (entryViews.length === 0) {
            // 多页面工程里只有入口页有 entry="true"，其余页面本来就没有。
            // 不看别的文件就报，等于每个非入口页都挂一条红错。
            if (!this._projectHasEntryView(context)) {
                errors.push({
                    type: 'structure',
                    message: 'Exactly one hg_view must have entry="true"'
                });
            }
        } else if (entryViews.length > 1) {
            errors.push({
                type: 'structure',
                message: `Multiple entry views found (${entryViews.length}), only one allowed: ${entryViews.map(v => v.id).join(', ')}`
            });
        }
    }

    private validateI18n(
        components: Component[],
        context: HmlValidationContext,
        warnings: ValidationWarning[]
    ): void {
        const catalog = context.i18nCatalog;
        if (!catalog) {
            return;
        }

        const previewLocale = context.previewLocale || catalog.defaultLocale;
        const referencedKeys = new Set<string>();

        for (const component of components) {
            const key = String((component.data as any)?.i18nKey || '').trim();
            if (!key) {
                continue;
            }

            referencedKeys.add(key);

            if (component.type !== 'hg_label') {
                continue;
            }

            const entry = catalog.strings[key];
            if (!entry) {
                warnings.push({
                    type: 'i18n',
                    message: `i18n key '${key}' is not found in i18n/strings.json`,
                    componentId: component.id,
                    attribute: 'i18nKey',
                    key,
                });
            } else {
                if (!entry[catalog.defaultLocale]) {
                    warnings.push({
                        type: 'i18n',
                        message: `i18n key '${key}' is missing default locale text (${catalog.defaultLocale})`,
                        componentId: component.id,
                        attribute: 'i18nKey',
                        locale: catalog.defaultLocale,
                        key,
                    });
                }

                if (previewLocale !== catalog.defaultLocale && !entry[previewLocale]) {
                    warnings.push({
                        type: 'i18n',
                        message: `i18n key '${key}' is missing preview locale text (${previewLocale})`,
                        componentId: component.id,
                        attribute: 'i18nKey',
                        locale: previewLocale,
                        key,
                    });
                }
            }

            if (!String((component.data as any)?.text || '').trim()) {
                warnings.push({
                    type: 'i18n',
                    message: `i18n key '${key}' is set but fallback text is empty`,
                    componentId: component.id,
                    attribute: 'text',
                    key,
                });
            }
        }

        for (const unusedKey of findUnusedKeys(catalog, referencedKeys)) {
            warnings.push({
                type: 'i18n',
                message: `i18n key '${unusedKey}' is not referenced by this HML file`,
                key: unusedKey,
            });
        }
    }

    /**
     * 组件是否真的绑定了事件动作（会响应点击）。
     *
     * 和 `_isInteractive` 的区别：`pressEffect` 只是按下时的视觉反馈，不接收点击，
     * 不能算「可点」。判定遮挡和触控尺寸时用它才对——否则「圆形背景 + 图标」
     * 这种纯视觉组合会被当成两个互相遮挡的按钮。
     */
    private _hasEventActions(comp: Component): boolean {
        if (this._actionSignature(comp) !== '') {
            return true;
        }
        const clickCallback = (comp.data as any)?.clickCallback;
        return typeof clickCallback === 'string' && clickCallback.trim() !== '';
    }

    /**
     * 组件是否有交互外观：绑了事件，或者设了按压反馈（视觉上是颗按钮）。
     *
     * 兼容两种写法：`eventConfigs`（设计器的 Event-Action 结构）和遗留的
     * `on*="函数名"` 属性（解析时保留在 data 里）。
     */
    private _isInteractive(comp: Component): boolean {
        if ((comp.eventConfigs || []).some(config => (config.actions || []).length > 0)) {
            return true;
        }
        // 有价值的卡片常写成 hg_rect + pressEffect（按下去有反馈），它就是个按钮
        const pressEffect = (comp.data as any)?.pressEffect;
        if (typeof pressEffect === 'string' && pressEffect.trim() !== '') {
            return true;
        }
        // 遗留写法：clickCallback 直接绑一个 C 函数（见 ButtonGenerator）。
        // 注意 `onClick="fn"` 这类属性解析时会被丢弃，不能作为判定依据。
        const clickCallback = (comp.data as any)?.clickCallback;
        return typeof clickCallback === 'string' && clickCallback.trim() !== '';
    }

    /** 可见且启用：隐藏或禁用的组件不参与点击，也不该拿去做可用性判定 */
    private _isVisible(comp: Component): boolean {
        return comp.visible !== false && comp.enabled !== false;
    }

    /**
     * 组件里有会被裁掉的内容：有子组件，或者是带文字的文本组件。
     *
     * 出屏判定用它来区分「卡片被切掉一半」和「背景图故意超出边界避免露边」。
     * 纯色块、图片、圆形没有内部内容，超出边界往往是刻意的（氛围光、背景铺满），
     * 报了就是噪音；而容器里的标签被裁掉，是用户一眼能看出来的坏画面。
     */
    private _hasInnerContent(comp: Component): boolean {
        if ((comp.children?.length ?? 0) > 0) {
            return true;
        }
        if (!LABEL_TYPES.has(comp.type)) {
            return false;
        }
        const text = (comp.data as any)?.text;
        return typeof text === 'string' && text.trim() !== '';
    }

    /**
     * 组件的动作签名：用于判断两个组件是不是「同一颗按钮」。
     *
     * 圆形按钮常写成背景圆 + 图标标签，两者绑同一个 switchView。点哪个结果都一样，
     * 不该按「互相遮挡」报出来。
     */
    private _actionSignature(comp: Component): string {
        const parts: string[] = [];
        for (const config of comp.eventConfigs || []) {
            for (const action of config.actions || []) {
                parts.push(`${config.type}:${JSON.stringify(action)}`);
            }
        }
        return parts.sort().join('|');
    }

    /** 从近到远的祖先链（成环或断开时提前结束） */
    private _ancestorsOf(components: Component[], comp: Component): Component[] {
        const chain: Component[] = [];
        const visited = new Set<string>([comp.id]);
        let parentId = comp.parent;
        while (parentId && !visited.has(parentId)) {
            visited.add(parentId);
            const parent = components.find(c => c.id === parentId);
            if (!parent) {
                break;
            }
            chain.push(parent);
            parentId = parent.parent;
        }
        return chain;
    }

    /**
     * 组件在运行时会改变尺寸或位置。
     *
     * 静态坐标算不准这类组件：出屏和遮挡都可能只是动画的某一帧。
     */
    private _hasMotion(comp: Component): boolean {
        const transform = comp.style?.transform;
        if (transform && ((transform.translateX ?? 0) !== 0 || (transform.translateY ?? 0) !== 0)) {
            return true;
        }
        const timers = (comp.data as any)?.timers;
        const raw = typeof timers === 'string' ? timers : JSON.stringify(timers ?? '');
        return /"type"\s*:\s*"(position|size)"/.test(raw);
    }

    /**
     * 规则 14：可点区域过小。
     *
     * 44×44 是触屏上能稳定命中的下限。但小图标挂在整张可点卡片上时，用户点的
     * 其实是那张卡——祖先可点、足够大且完全包住它，就不报。
     */
    private validateTouchTargetSize(components: Component[], warnings: ValidationWarning[]): void {
        for (const comp of components) {
            if (!this._hasEventActions(comp) || !this._isVisible(comp)) {
                continue;
            }
            const rect = absoluteRectOf(components, comp);
            if (rect.width <= 0 || rect.height <= 0) {
                continue;
            }
            // 只要求最短边：长条形按钮（100×40）在一个方向够大，并不难按
            if (Math.min(rect.width, rect.height) >= MIN_TOUCH_TARGET) {
                continue;
            }

            // 小圆点挂在大卡片的同一个动作上时，用户点的其实是那张卡。
            // 注意不能只看「祖先」：设计器写出来的卡片和点常常是平级的兄弟
            // （都用绝对坐标定位），所以要在全部组件里找「更大、包含它、动作相同」的那个。
            const signature = this._actionSignature(comp);
            const coveredByBiggerTarget = components.some(other => {
                if (other.id === comp.id || !this._hasEventActions(other) || !this._isVisible(other)) {
                    return false;
                }
                if (this._actionSignature(other) !== signature) {
                    return false;
                }
                const otherRect = absoluteRectOf(components, other);
                return Math.min(otherRect.width, otherRect.height) >= MIN_TOUCH_TARGET
                    && rectContains(otherRect, rect, LAYOUT_TOLERANCE);
            });
            if (coveredByBiggerTarget) {
                continue;
            }

            warnings.push({
                type: 'best-practice',
                message: `touch target is ${rect.width}×${rect.height}px, smaller than ${MIN_TOUCH_TARGET}×${MIN_TOUCH_TARGET} — hard to hit reliably on a small screen`,
                componentId: comp.id
            });
        }
    }

    /**
     * 规则 15：内容超出所属页面。
     *
     * 判两类：可点但点不到的，和容器里的内容被裁掉的。装饰性出界（辉光氛围圆、
     * 铺满边界的背景图）与滚动容器里的内容不报。不拿屏幕尺寸卡 hg_view 本身——
     * 多页面工程会把多个 view 平铺在画布上。
     *
     * 同一处裁剪只报最外层：卡片出界时它里面的标签必然也出界，逐个报是重复。
     */
    private validateOutOfView(components: Component[], warnings: ValidationWarning[]): void {
        const outOfView = new Map<string, string>();

        for (const comp of components) {
            if (comp.type === 'hg_view') {
                continue;
            }
            if (!this._isVisible(comp)) {
                continue;
            }

            const ancestors = this._ancestorsOf(components, comp);
            const view = ancestors.find(ancestor => ancestor.type === 'hg_view');
            if (!view) {
                continue;
            }

            // 可滚动容器里的内容会随滚动进入视野
            const scrollable = ancestors.some(ancestor =>
                ancestor.type === 'hg_list' || (ancestor.data as any)?.overflow === 'scroll'
            );
            if (scrollable) {
                continue;
            }

            // 运行时改尺寸/位置（动画、静态平移）的组件，静态坐标不代表实际位置
            if (this._hasMotion(comp) || ancestors.some(ancestor => this._hasMotion(ancestor))) {
                continue;
            }

            const rect = absoluteRectOf(components, comp);
            const viewRect = absoluteRectOf(components, view);
            if (rectContains(viewRect, rect, LAYOUT_TOLERANCE)) {
                continue;
            }

            // 装饰性出界：铺满整页的背景（图或色块）和氛围圆。它们出界是设计手法，
            // 不报。注意卡片常常是 hg_rect + 兄弟标签，没有子组件——所以这里不能
            // 拿「有没有子组件」当判据，只看「是否整页铺满」「是不是圆」。
            const interactive = this._isInteractive(comp);
            const hasInner = this._hasInnerContent(comp);
            if (!interactive && !hasInner) {
                const fullBleed = rect.width >= viewRect.width && rect.height >= viewRect.height;
                if (fullBleed || comp.type === 'hg_circle') {
                    continue;
                }
            }

            outOfView.set(comp.id, `component extends outside "${view.id}" (${this._describeOverflow(viewRect, rect)}) — the part outside is clipped and cannot be tapped`);
        }

        // 只保留最外层的那个：祖先已经报过，子孙出界是同一件事的重复
        for (const [componentId, message] of outOfView) {
            const comp = components.find(candidate => candidate.id === componentId)!;
            const coveredByAncestor = this._ancestorsOf(components, comp)
                .some(ancestor => outOfView.has(ancestor.id));
            if (coveredByAncestor) {
                continue;
            }
            warnings.push({ type: 'best-practice', message, componentId });
        }
    }

    /** 描述一个矩形相对容器从哪几边越界多少像素 */
    private _describeOverflow(container: AbsoluteRect, rect: AbsoluteRect): string {
        const parts: string[] = [];
        const left = container.x - rect.x;
        const top = container.y - rect.y;
        const right = (rect.x + rect.width) - (container.x + container.width);
        const bottom = (rect.y + rect.height) - (container.y + container.height);
        if (left > LAYOUT_TOLERANCE) {
            parts.push(`${Math.round(left)}px past the left edge`);
        }
        if (top > LAYOUT_TOLERANCE) {
            parts.push(`${Math.round(top)}px past the top edge`);
        }
        if (right > LAYOUT_TOLERANCE) {
            parts.push(`${Math.round(right)}px past the right edge`);
        }
        if (bottom > LAYOUT_TOLERANCE) {
            parts.push(`${Math.round(bottom)}px past the bottom edge`);
        }
        return parts.join(', ') || 'at the edge';
    }

    /**
     * 规则 16：两个可点区域互相遮挡。
     *
     * 只报「完全被覆盖」：同父下 A 的矩形整个落在后绘制的 B 内，B 也可点，
     * 那么点在 A 上的手势都归 B，A 的点击永远收不到。部分重叠是设计选择
     * （叠放卡片、层叠菜单），报了全是噪音。
     *
     * 绘制顺序与两个代码生成器一致：zIndex 升序，同值按文档顺序。
     *
     * 前提：运行时把点击只交给最上层命中的组件。见 references/hml-spec.md
     * 的事件章节——这条规则依赖该语义，HoneyGUI 侧尚未实测确认。
     */
    private validateOverlappingTargets(components: Component[], warnings: ValidationWarning[]): void {
        const byParent = new Map<string, Component[]>();
        for (const comp of components) {
            const key = comp.parent || '__root__';
            const siblings = byParent.get(key) || [];
            siblings.push(comp);
            byParent.set(key, siblings);
        }

        for (const siblings of byParent.values()) {
            const painted = siblings
                .map((comp, index) => ({ comp, index }))
                .sort((a, b) => (a.comp.zIndex ?? 0) - (b.comp.zIndex ?? 0) || a.index - b.index);

            for (let i = 0; i < painted.length; i++) {
                const lower = painted[i].comp;
                if (!this._hasEventActions(lower) || !this._isVisible(lower)) {
                    continue;
                }
                const lowerRect = absoluteRectOf(components, lower);
                if (lowerRect.width <= 0 || lowerRect.height <= 0) {
                    continue;
                }

                for (let j = i + 1; j < painted.length; j++) {
                    const upper = painted[j].comp;
                    if (!this._hasEventActions(upper) || !this._isVisible(upper)) {
                        continue;
                    }
                    if (!rectContains(absoluteRectOf(components, upper), lowerRect, LAYOUT_TOLERANCE)) {
                        continue;
                    }
                    // 圆形按钮 = 背景圆 + 图标标签，两个都绑同一个动作。这是常见写法，
                    // 点哪个结果一样，报出来是噪音。
                    const lowerActions = this._actionSignature(lower);
                    if (lowerActions !== '' && lowerActions === this._actionSignature(upper)) {
                        continue;
                    }
                    warnings.push({
                        type: 'best-practice',
                        // 措辞刻意留余地：该判定依赖「点击只交给最上层组件」，运行时尚未实测确认
                        message: `"${lower.id}" is completely covered by "${upper.id}", which is painted on top and is also clickable — taps on "${lower.id}" will likely reach "${upper.id}" instead; check whether both are meant to be clickable`,
                        componentId: lower.id
                    });
                    break;
                }
            }
        }
    }

    /**
     * 规则 17：属性名拼写检查。
     *
     * 解析器把不认识的属性原样留在 data 里，运行时静默忽略——写错属性名不会报错，
     * 只是设置不生效，这是 AI 生成 HML 时最难自查的一类错误。
     *
     * 只报「和某个已知道属性只差一两个字符」的名字。规范明确允许未知属性
     * 原样保留（往返保真），所以任意未知名字可能是刻意的，不能报；但凡拼错
     * 的，几乎总能在属性表里找到一个近邻。
     */
    private validateAttributeNames(components: Component[], warnings: ValidationWarning[]): void {
        for (const component of components) {
            // custom_* 组件允许任意属性
            if (component.type.startsWith('custom_')) {
                continue;
            }
            const data = (component.data || {}) as Record<string, any>;
            for (const attribute of Object.keys(data)) {
                if (HML_ATTRIBUTE_NAME_SET.has(attribute)) {
                    continue;
                }
                // 短别名单独处理：w/h 这类一字符名没法做距离比对，但它们是最常见的
                // 「以为能用」的写法——解析器不认，尺寸会静默退回默认值
                const alias = ATTRIBUTE_ALIASES[attribute];
                if (alias) {
                    warnings.push({
                        type: 'best-practice',
                        message: `unknown attribute '${attribute}' (use '${alias}' instead) — the parser ignores '${attribute}', so the size silently falls back to the default`,
                        componentId: component.id,
                        attribute
                    });
                    continue;
                }
                const suggestion = this._nearestAttributeName(attribute);
                if (!suggestion) {
                    continue;
                }
                warnings.push({
                    type: 'best-practice',
                    message: `unknown attribute '${attribute}' (did you mean '${suggestion}'?) — unknown attributes are ignored at runtime, so this setting has no effect`,
                    componentId: component.id,
                    attribute
                });
            }
        }
    }

    /**
     * 属性表里与 name 最接近的名字；差得太远就返回 undefined。
     *
     * 短名字（<4 字符）不参与：x/y/w/h 这种一字符名之间距离恒为 1，
     * 拿它们做参照只会制造噪音。
     */
    private _nearestAttributeName(name: string): string | undefined {
        if (name.length < 4) {
            return undefined;
        }
        // 名字越长，容忍的编辑距离越大（一个字母的占比更小）
        const maxDistance = name.length >= 10 ? 2 : 1;

        let best: string | undefined;
        let bestDistance = maxDistance + 1;
        for (const candidate of HML_ATTRIBUTE_NAMES) {
            if (Math.abs(candidate.length - name.length) > maxDistance) {
                continue;
            }
            if (candidate.toLowerCase() === name.toLowerCase()) {
                // 只差大小写：不是拼写建议能解决的问题，按已知道属性处理
                return undefined;
            }
            const distance = this._editDistance(name, candidate, maxDistance);
            if (distance < bestDistance) {
                bestDistance = distance;
                best = candidate;
                if (distance === 1) {
                    break;
                }
            }
        }
        return bestDistance <= maxDistance ? best : undefined;
    }

    /** 带上限的编辑距离；超过 limit 直接返回 limit + 1，不必算准 */
    private _editDistance(a: string, b: string, limit: number): number {
        if (Math.abs(a.length - b.length) > limit) {
            return limit + 1;
        }
        let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
        for (let i = 1; i <= a.length; i++) {
            const current = [i];
            let rowMin = i;
            for (let j = 1; j <= b.length; j++) {
                const cost = a[i - 1] === b[j - 1] ? 0 : 1;
                const value = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
                current.push(value);
                rowMin = Math.min(rowMin, value);
            }
            if (rowMin > limit) {
                return limit + 1;
            }
            previous = current;
        }
        return previous[b.length];
    }

    /**
     * 从工程根目录读目标引擎。
     *
     * 没有 project.json 时返回 undefined 而不是猜默认值：默认值是 honeygui，
     * 但拿不准时套错组件表，会把 LVGL 工程里合法的 hg_video 报成错误。
     */
    private _resolveTargetEngine(projectRoot?: string): TargetEngine | undefined {
        if (!projectRoot || !fs.existsSync(path.join(projectRoot, 'project.json'))) {
            return undefined;
        }
        try {
            return ProjectUtils.loadProjectConfig(projectRoot).targetEngine;
        } catch {
            return undefined;
        }
    }

    /**
     * 规则 11：组件在当前目标引擎下是否可用。
     *
     * 数据源是 codegen 的 COMPONENT_ENGINE_SUPPORT——代码生成前校验用的也是它，
     * 两处判定必须一致（tests/jest/engineSupport.test.ts 保证它与 HML-Spec 同步）。
     * 不支持的组件只生成占位对象，画面直接缺件，所以按错误报。
     */
    private validateEngineSupport(
        components: Component[],
        targetEngine: TargetEngine,
        errors: ValidationError[]
    ): void {
        const unsupported = COMPONENT_ENGINE_SUPPORT[targetEngine];
        for (const component of components) {
            if (!unsupported.has(component.type)) {
                continue;
            }
            errors.push({
                type: 'engine',
                message: `'${component.type}' is not supported by the ${targetEngine} engine — it is generated as a placeholder and renders nothing`,
                componentId: component.id
            });
        }
    }

    /**
     * 规则 12：引用的资源文件必须真实存在。
     *
     * 只查路径格式（规则 7）会漏掉最常见的一类：路径写法正确、文件却不在 assets/ 里。
     * 这种情况资源转换会跳过该文件，运行时拿到空图。
     * 路径格式不合规的（不以 assets/ 或 / 开头）已由规则 7 报过，这里不重复报。
     */
    private validateAssetFiles(
        components: Component[],
        projectRoot: string,
        errors: ValidationError[]
    ): void {
        const missing = (component: Component, attribute: string, value: string): void => {
            errors.push({
                type: 'reference',
                message: `'${attribute}="${value}"' refers to a file that does not exist in the project assets`,
                componentId: component.id,
                attribute
            });
        };

        for (const component of components) {
            const data = (component.data || {}) as Record<string, any>;

            for (const attribute of ['src', 'imageOn', 'imageOff']) {
                const value = data[attribute];
                if (typeof value !== 'string' || !value.trim().startsWith('assets/')) {
                    continue;
                }
                if (!fs.existsSync(path.join(projectRoot, ...value.trim().split('/')))) {
                    missing(component, attribute, value.trim());
                }
            }

            const fontFile = data.fontFile;
            if (typeof fontFile === 'string' && fontFile.trim().startsWith('/')) {
                const relative = fontFile.trim().split('/').filter(Boolean);
                if (!fs.existsSync(path.join(projectRoot, 'assets', ...relative))) {
                    missing(component, 'fontFile', fontFile.trim());
                }
            }
        }
    }

    /**
     * 规则 13：文本组件没有字体文件。
     *
     * 生成的 C 在 fontFile 缺失时跳过 type_set，文字退回运行时默认字体——
     * 不报错但和设计的字体、字号、渲染模式对不上。样式（styleName）里的
     * fontFile 在解析阶段已经展开到组件上，所以这里看到的就是最终生效值。
     */
    private validateLabelFonts(components: Component[], warnings: ValidationWarning[]): void {
        for (const component of components) {
            if (!LABEL_TYPES.has(component.type)) {
                continue;
            }
            const fontFile = (component.data as any)?.fontFile;
            if (typeof fontFile === 'string' && fontFile.trim() !== '') {
                continue;
            }
            warnings.push({
                type: 'best-practice',
                message: 'text component has no fontFile — the generated code skips font setup and the text renders with the runtime default font',
                componentId: component.id,
                attribute: 'fontFile'
            });
        }
    }

    /**
     * 没有工程根目录时，引用资源的文档无法做存在性检查。
     * 不静默跳过：调用方看到「只校验了结构」才会去补 filePath。
     */
    private warnUncheckedAssets(components: Component[], warnings: ValidationWarning[]): void {
        const referencesAssets = components.some(component => {
            const data = (component.data || {}) as Record<string, any>;
            return ['src', 'imageOn', 'imageOff', 'fontFile'].some(
                attribute => typeof data[attribute] === 'string' && data[attribute].trim() !== ''
            );
        });
        if (!referencesAssets) {
            return;
        }
        warnings.push({
            type: 'best-practice',
            message: 'asset files were not checked because no project root was provided — pass filePath (or projectRoot) to validate referenced images and fonts'
        });
    }
}

export interface HmlValidationContext {
    projectRoot?: string;
    previewLocale?: string;
    i18nCatalog?: I18nCatalog;
    /** 被校验 HML 的文件路径（可选）；用于派生 fallback id 种子，保持与设计器/扫描一致 */
    filePath?: string;
    /** 目标引擎（可选）；缺省时从 projectRoot/project.json 读取，读不到则跳过引擎校验 */
    targetEngine?: TargetEngine;
}

/**
 * 验证结果接口
 */
export interface ValidationResult {
    valid: boolean;
    errors: ValidationError[];
    warnings: ValidationWarning[];
    validationRules: string[];  // 执行的验证规则列表
}

/**
 * 验证错误接口
 */
export interface ValidationError {
    type: 'syntax' | 'structure' | 'attribute' | 'reference' | 'engine';
    message: string;
    componentId?: string;   // 组件 ID
    attribute?: string;     // 属性名
    line?: number;          // 行号（如果可用）
    column?: number;        // 列号（如果可用）
}

/**
 * 验证警告接口
 */
export interface ValidationWarning {
    type: 'best-practice' | 'performance' | 'compatibility' | 'i18n';
    message: string;
    componentId?: string;
    attribute?: string;
    locale?: string;
    key?: string;
}
