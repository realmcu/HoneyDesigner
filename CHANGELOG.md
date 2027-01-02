# Changelog

<!-- markdownlint-configure-file {"MD024": {"allow_different_nesting": true}} -->

All notable changes to HoneyDesigner will be documented in this file.

## [2.2.24] - 2027-01-02

### Changed

- `honeydesigner web` 改为本机宿主模式：新增 `--workspace` / `--ws`，通过本机 HTTP API 管理工程文件；完整仿真调用本机 `scons` + `gcc/g++` 编译并启动原生仿真窗口，快速预览继续使用浏览器内预编译引擎
- npm 包不再打包浏览器内 WASM 编译器（`sim/clang`、`sim/binaryen`、`toolchain.*`），改为内置 `lib/sim` 编译脚手架；包体积由约 41 MB 降至 14.7 MB
- npm 发布工作流改为只准备 Web 预览引擎（`prepare-web-sim.js --preview-only`）

### Fixed

- `--build` 在 Linux 下生成无扩展名可执行文件 `gui` 时也能正确报告 executable 路径

## [2.2.22] - 2027-01-02

### Added

- `@realmcu/honeydesigner` 新增 `honeydesigner web`：直接在本地启动 Web 版设计器（默认 `http://127.0.0.1:39300/`，支持 `--port` / `--open`），npm 包内置浏览器版页面与完整浏览器仿真工具链，不依赖 VS Code 或 DSH 插件
- MCP 转发层合并进 `@realmcu/honeydesigner`：新增 `honeydesigner mcp` 子命令，统一由单个 npm 包分发，不再维护独立的 `honeydesigner-mcp` 包

### Fixed

- 生成的 `*_ui.c` 自动为 `switchInFunctionName` / `switchOutFunctionName` 声明函数原型，消除隐式函数声明 warning，避免新编译器下变成编译错误
- 已存在的 `src/user/*.c/.h` 不再被代码生成器改写，严格保持用户文件只生成一次
- `honeydesigner generate --build` 编译失败时返回非 0 退出码，JSON 报告保留失败状态
- 命令行帮助补充 `mcp` 和 `web` 子命令

### Internal

- npm 发布工作流增加 Web 设计器构建和浏览器仿真工具链准备步骤
- 更新 MCP 单包接入文档与中英文 HML 规范中的视图切换回调声明说明

## [2.2.20] - 2027-01-01

### Added

- 3D 内置图元：`hg_3d` 新增几何图元、点光源、相机 FOV 和按图层隔离的触摸旋转；浏览器版组件库与属性面板同步支持，画布上可用 R/S 旋转、缩放 3D 并显示投影边界
- DeepSeek Harness（DSH）插件：HoneyDesigner 作为 DSH 右侧面板插件分发（独立仓库 `dsh-honeygui-designer`，npm 包 + 插件市场索引），在侧栏里编辑工程、校验 HML、生成 C、编译仿真和读取选区
- 命令行生成工具发布为 npm 包 `@realmcu/honeydesigner`：`npx @realmcu/honeydesigner generate <工程目录>` 可在只装 Node 的机器上生成 C 代码与 romfs；无头生成器新增 `--json` 机器可读输出
- 仿真检查：读取运行中仿真的实时状态、发送触摸手势并截图
- AI / MCP：外部 AI 工具可读取设计器实时选区、定位组件及其资源、事件和回调；MCP 服务更名为 `honeydesigner-mcp` 并内嵌浏览器桥接
- 设计器不再静默覆盖在外部修改过的 HML 文件，会提示冲突；点击画布空白处清空选区
- 调试日志：通过 DebugAnalyzer 捕获并解码板端日志

### Changed

- 浏览器版设计器改为由宿主进程提供服务；支持 clean / deep clean；在 DSH 宿主上转换资源并清理不存在的工程
- 隐藏 UART 下载入口

### Fixed

- `--build` 首次构建时保留已转换的资源
- 修正 `onMessage` callFunction 目标重复声明
- 保存 HML 时保留未知事件属性和注释；按更新后的规范重新生成属性名
- 修正单引号 `characterSets` JSON 解析、圆弧描边被组件框裁剪、隐藏状态图层跑到卡片外
- 修正仿真请求 id 解析、在画布外松开拖拽仍标记文档已修改、在 DSH 面板停止仿真时宿主仿真窗口未关闭等问题
- 托管远程工程被误判为托管页面

### Internal

- 更新仿真引擎资源（Linux / Win32 / Web）
- DSH 插件迁移到独立仓库 `dsh-honeygui-designer`
- 新增 `packages/honeydesigner` 与 `Publish npm CLI` 工作流（npm trusted publishing / OIDC），`.vscodeignore` 排除 `packages/**`

## [2.2.18] - 2026-12-10

### Added

- 双击、三击事件 `onDoubleClick` / `onTripleClick`：HoneyGUI 映射到 `GUI_EVENT_TOUCH_DOUBLE_CLICKED` / `GUI_EVENT_TOUCH_TRIPLE_CLICKED`，LVGL 映射到 `LV_EVENT_DOUBLE_CLICKED` / `LV_EVENT_TRIPLE_CLICKED`，可在 `hg_view`、`hg_image`、`hg_gif`、`hg_streaming`、`hg_video` 上配置视图切换或自定义回调
- 校验器内置规则扩展：引擎组件支持、资源文件、字体、布局和属性拼写检查，保存时自动校验并在 Problems 面板展示结果，AI 修复循环会带回可修复的告警
- 代码生成增加 CMake 构建脚本，便于接入 SDK 工程
- 内置 3D 示例模型，画布预览与仿真效果对齐
- 本地 API 支持 MCP 工具调用，后台编译返回结构化诊断
- 浏览器版启动页改版，支持从链接对话框打开 Gitee 仓库和 ZIP 链接

### Changed

- 属性面板统一布局，删除按钮改用统一的垃圾桶图标
- 按下反馈运行时在各页面间共享；页面入场动画改由 `gui_view_entrance` 驱动

### Fixed

- 拖拽组件后恢复原有的 z-index
- 修正校验器在真实工程上的误报
- 修正浏览器版预览定时器的类型定义

### Internal

- 更新仿真引擎资源（Linux / Win32 / Web）
- 更新校验、API、MCP 与 honeygui-designer skill 文档

## [2.2.16] - 2026-12-03

### Added

- 命令行生成工具 `generate.mjs`：新建工程时写入工程目录，打开工程时无条件更新为当前版本。把工程拷到只装了 Node 的机器上，进入工程目录执行 `node generate.mjs` 即可生成 C 代码与 romfs，不需要 VS Code、`npm install` 或 Python
- 工程的 `README.md` 自动维护「Command-line generation」一节，用标记包住，只替换标记之间的内容，不影响手写部分
- 命令面板新增「添加命令行生成工具」，可手动强制写入

### Changed

- romfs 打包（`app_romfs.c`、二进制镜像与 `ui_resource.h`）改用 TypeScript 实现，删除 `tools/mkromfs_for_honeygui.py`；产物与旧脚本逐字节一致，打包不再需要本机安装 Python

### Internal

- 新增 `scripts/build-generate-tool.js`：用 esbuild 把生成链路打包成单文件（2.1MB，273 个模块）
- 更新仿真引擎资源（Linux / Win32 / Web）

## [2.2.14] - 2026-12-03

### Fixed

- 资源包不匹配时生成的提示页改为直接挂在 root 上,避免 `gui_view_create()` 对未注册的 view 触发断言、导致设备反复复位

## [2.2.12] - 2026-12-02

### Added

- 资源包标识校验:打包 romfs 时在根目录写入 `version.txt`(源资源内容哈希),生成的 `{ProjectName}Entry.c` 在 `app_init` 中读取比对,不一致时显示一屏编译进固件的 ASCII 提示并不再创建主界面;资源分组项目按分组各打一份

### Changed

- 生成的 `{ProjectName}Entry.c` 不再强制屏幕常亮(`gui_set_keep_active_time`),需要常亮的应用可在保护区中自行调用
- 同步 font-converter 至 v3.3.1:输出前合并重叠字形轮廓,不再需要 FontForge 预处理;移除未使用的 rvd 标志位

### Fixed

- 升级到自带新转换器的版本后不再复用旧转换器产出的字体,转换器版本号纳入指纹

### Internal

- 仿真资源改为从 HoneyGUI main 分支构建

## [2.2.10] - 2026-11-27

### Added

- 页面切换支持自定义过渡动画和共享元素,并可配置弹簧式入场与逐元素延迟,生成代码与画布预览保持一致
- 新增按下反馈配置,复合组件按下时整体抬升
- 新增项目级共享样式,可在多个组件间复用同一套样式定义
- 资源支持独立资源组,每组按需生成自己的 bundle
- 资源面板可检测未被引用的资源并批量清理
- 新增工程级校验:跨文件组件 id 冲突、非法或保留字 C 标识符、同名设计指向同一生成文件、目标引擎不支持的组件
- 浏览器版启动页展示全部官方模板并带设计/代码预览动画,新建工程和 GitHub 导入工程可直接保存到本地文件夹
- 浏览器版内置 AI 助手面板(入口暂时隐藏,可通过开关恢复)

### Changed

- 撤销/重做改为 Webview 内存历史,500 ms 内的连续编辑、拖动和缩放合并为一步;宿主侧自动保存合并为静默 300 ms 后写入一次
- 生成的 `{ProjectName}Entry.c` 在 `app_init` 中保持屏幕常亮,不再进入休眠
- 用户代码被保护区合并覆盖时给出提示
- 同名 HML 文件在打开和保存时给出警告,同一文件在第二个设计器面板打开时提示
- 十六进制颜色解析统一为 `parseHexRgb`,支持 `#RGB`、`#RGBA`、`#RRGGBB`、`#RRGGBBAA`
- view 属性面板说明快照缓存的开销
- 移除未使用的 Gitee 流水线模板

### Fixed

- 修复保存 HML 时丢失注释、未知标签和 `<meta>` 子节点的问题,`<project>`、`<author>` 等带子元素的内容不再被清空
- 修复生成的 C 字符串未转义,引号、换行和反斜杠会破坏生成代码的问题
- 修复生成前校验覆盖不全的问题,所有生成入口都会先校验,存在错误时停止仿真并保留诊断
- 修复 LVGL c-array 图片被静默转成 ARGB8888,`ARGB8565` 保持原格式并在界面提示只能由 PPE 硬件渲染;移除从未生效的 c-array RLE 选项
- 修复 `hg_rect` / `hg_circle` 在浏览器快速预览中缺少发光和阴影
- 修复 GitHub 导入未解析到最新提交
- 修复宿主触发重新加载后 Webview 脏标记丢失
- 修复工程 i18n 目录与外部编辑的 HML 键值不同步
- 修复只依据残留 callbacks 文件判断孤儿设计时漏判
- 修复浏览器版引擎未按 SDK `.config` 构建

### Internal

- 多次更新 HoneyGUI / LVGL 仿真资源
- 拆分 MessageHandler 为按功能划分的处理器,宿主消息处理移出 `App.tsx`
- 新增页面过渡、按下反馈、资源组、HML meta 往返、工程 i18n、GitHub 导入和未引用资源检测的回归测试
- CI 在 pull request 上对浏览器版做类型检查和构建
- e2e 仿真测试失败时输出被吞掉的错误

## [2.2.8] - 2026-11-10

### Added

- 浏览器版支持完整仿真，并通过 CI 预构建官方模板资源
- 支持在文本编辑器外管理 HML 文件
- hg_rect / hg_circle 新增发光与阴影配置

### Changed

- 插件显示名、命令标题、活动栏、欢迎页和生成文档统一为 HoneyDesigner；扩展 ID 保持不变，已有安装可继续自动更新
- 更新 VSCode 中英文文档，覆盖双引擎、资源转换、事件、HML、编译仿真和部署
- 优化浏览器版编译器和示例资源缓存，避免继续使用过期预构建索引

### Fixed

- 修复 Windows 上模板项目克隆后删除 `.git` 时因文件占用/只读属性导致的 `EPERM`
- 修复生成工作区推荐扩展 ID 错误导致的 Marketplace 404
- 修复 toggle 按钮回调用户代码被覆盖以及 C 字符串转义问题
- 修复组件树删除子树、快捷键不可达和重叠控件选中/拖动问题
- 修复外部文件变更时未提示丢弃未保存编辑的问题
- 修复 Webview 文件操作越过项目目录以及本地 HTTP API 的浏览器/重绑定请求风险
- 修复浏览器版缓存旧 `index.html` 导致页面内容过期的问题

### Internal

- 多次更新 HoneyGUI / LVGL 仿真资源
- 增加浏览器版每日部署以同步模板变更
- 将 `package-lock.json` 中的镜像 tarball 地址统一为官方 npm registry，修复 CI 安装依赖时的 504 超时

## [2.2.4] - 2026-11-04

### Added

- 浏览器版设计器支持从 GitHub 仓库直接打开工程，并显示导入进度与错误提示
- 新增画布命中测试与选中框覆盖层，支持在重叠控件中准确选中和拖动目标组件

### Changed

- 浏览器版启动页重新设计，整合最近工程、示例模板和 GitHub 导入入口
- HoneyGUI 生成的 UI、callbacks 和 user 文件增加标准归属说明，明确自动覆盖与用户保护区规则
- callbacks 头文件新增可保留自定义声明的保护区

### Fixed

- 修复重叠控件无法稳定选中、拖动目标控件以及选中框被遮挡或裁剪的问题
- 修复复杂画布布局下的点击命中判断错误

### Internal

- 更新 Linux、Win32 和浏览器仿真资产，支持系统值变更订阅、矩形/圆形阴影及 JPEG 编码接口
- 新增 GitHub 导入、画布选中和重叠控件命中测试

## [2.2.2] - 2026-11-03

### Added

- 浏览器版设计器可直接预览和仿真 HoneyGUI 工程，并内置浏览器仿真引擎与编译工具链
- 浏览器仿真窗口支持硬件按键输入、原生分辨率显示和运行状态反馈
- 标签、时间标签和计时标签新增文本透明度配置，支持 HoneyGUI 与 LVGL
- 新增独立发布指南，记录正式版/预览版规则、质量门禁、tag 发布和失败处理流程

### Changed

- HoneyGUI 的 HML `callFunction` 绑定改为全局生成到 `src/generated/auto_generated_bindings.c`
- 生成的 UI 和 callbacks 通过条件 include 兼容已有 user 头文件；user 目录不存在时仍可独立编译
- Webview 用户可见文本统一接入国际化，并补充 bundle、key 和 `t()` 调用一致性测试
- 浏览器版工作台移除工程文件树，改为顶栏新建 HML 入口
- 合并仿真资产更新流程，减少 Linux、Win32 和浏览器仿真资源同步的重复工作
- 字体转换使用 manifest 判断字符集覆盖，避免未变化字体重复转换
- 图片转换减少逐像素临时缓冲，改善资源转换性能

### Fixed

- 修复被其他组件遮挡时无法拖动当前选中组件的问题
- 修复浏览器版启动页在部分语言下布局跳动的问题
- 修复浏览器仿真画面缩放后出现锯齿的问题
- 修复浏览器文件系统 shim 缺少 `writeSync` 的问题
- 修复仿真构建日志、字符集统计和路径提示未完整国际化的问题

### Internal

- 新增 ROMFS、HML 快速预览、字体 manifest、Webview i18n 和自动绑定的回归测试
- 更新浏览器、Linux 和 Win32 仿真引擎及资源
- 修复仿真资产 workflow 的 SDK 分支版本判断和并发更新问题
- 修复图标类型导入导致 React 和 lucide-react 被误打包进 VSIX 的问题

## [2.2.0] - 2026-10-21

### Added

- 新增浏览器版设计器，可在无 VS Code 的环境中使用完整设计器能力
  - 新建工程、ZIP 导入导出、通过 File System Access API 打开本地文件夹
  - 数据持久化到 IndexedDB 或本地文件夹，批量回写
  - Service Worker 预缓存应用与工程文件，支持离线使用
  - 由 GitHub Actions 自动部署到 GitHub Pages
- 新增 `hg_progress` 进度组件（HoneyGUI）
  - 支持 `linear`、`segmented`、`arc`、`arc-segmented`、`arc-gauge`、`arc-dots`、`loading`、`loading-slide` 八种模式
  - 支持分段阈值配色（`positional` / `state` 两种取色方式）
  - 圆弧模式支持数值标签、起止角度、扫过角度、方向与线宽配置
  - 动画加载模式支持旋转周期、弧长、滑块长度与自动启动配置
- 文本框新增渐变填充
- 文本框新增底部垂直对齐（`vAlign="BOTTOM"`），映射为 HoneyGUI `BOT_*` / `MULTI_BOT_*` 文本模式
- 圆形和矩形新增白色描边属性
- 圆形按钮和矩形按钮新增双态颜色支持
- 画布支持通过控制点直接缩放矩形、圆形和圆弧组件
- 组件库与组件树改用单色矢量图标，跟随 VS Code 主题，支持 hover / 选中 / 禁用状态
- 新增 Chat Bot 和 Dashboard 示例工程
- 浏览器版设计器新增工程资源管理器与 HML 文件管理
- 设计器工具栏左侧新增工程菜单，集中工程配置切换、引擎/分辨率/像素信息、语言列表、I18n 管理器入口和打开 `project.json` 操作
- 新增工程文件树折叠开关

### Changed

- 预览语言选择器移至画布视图工具旁
- 组件库、组件树和工具栏视觉效果统一，消除布局抖动

### Fixed

- 修复多个面板打开同一工程时，保存 i18n 文案后其他面板预览语言不刷新的问题
- 修复画布缩放异常
- 修复仿真中标签未居中的问题
- 修复服务端返回的示例工程缩略图兜底逻辑不可达的问题

### Performance

- 浏览器版设计器使用内容哈希静态资源，由 Service Worker 优先从缓存读取
- 移除 `projectStore` key 中的 NUL 分隔符，使 git 将相关文件按文本处理

### Breaking Changes

- 生成代码不再声明和定义已废弃的 `<组件ID>_timer_cnt` 兼容符号；依赖写入 `0` 重播预设动画的代码需改用 `<组件ID>_preset_animation_reset()`

### Internal

- 拆分 `update-libs` 工作流为 Linux 和 Windows 两个独立工作流
- 从 HoneyGUI `simulator/win32` 同步仿真器源码
- 新增刷新内置示例工程的脚本
- 更新 HoneyGUI Linux / Win32 仿真库

---

## [2.1.0] - 2026-08-26

### Added

- HoneyGUI 预设动画新增稳定的 `<组件ID>_preset_animation_reset()` 生成代码接口，用于从头重播动画

### Changed

- HoneyGUI 预设动画改为按真实经过时间计算进度；`duration` 现在表示实际毫秒时长，`interval` 仅控制采样频率
- 预设动画的底层定时器固定为重载模式，单次播放或循环播放统一由 `stopOnComplete` 控制；`reload` 仅对自定义回调模式生效
- 定时器属性面板明确区分互斥的「预设动作」与「自定义回调」模式，并在切换模式时保留另一侧配置
- 设计器工具栏支持根据可用宽度自适应收纳操作，并通过「更多操作」菜单继续访问被折叠的功能

### Fixed

- 修复 HoneyGUI 预设动画时长随渲染帧率变化的问题，低帧率下仍会在设定时间到达终点
- 修复动画跨越短时间段时可能遗漏离散动作，或在同一时间段内重复触发副作用的问题

### Deprecated

- `<组件ID>_timer_cnt` 仅作为旧工程的动画重播兼容标志保留，并计划在下一个主版本移除；请将 `<组件ID>_timer_cnt = 0;` 迁移为 `<组件ID>_preset_animation_reset();`，非零写入不再控制动画进度

### Breaking Changes

- HoneyGUI 预设动画不再以定时器回调次数作为时间来源。依赖 `interval` 调整动画速度，或依赖写入非零 `<组件ID>_timer_cnt` 跳转动画进度的用户代码，需要改用 `duration` 和新的 reset 接口

### Internal

- 更新 HoneyGUI Linux / Win32 仿真库，并同步 `gui_img_clip()` 接口

---

## [2.0.3] - 2026-08-15 (preview)

### Added

- 新增一键安装缺失编译依赖功能

### Changed

- 更新仿真库（Linux / Win32）

### Fixed

- 修复 API 服务器启动时弹出信息提示窗的问题

### Performance

- 优化启动性能：延迟加载重量级面板模块
- 按需拆分 Webview 依赖，减少首屏加载体积
- 缓存 HML 文件扫描结果，避免重复扫描
- 仅在 HoneyGUI 项目工作区激活扩展

---

## [2.0.1] - 2026-08-11 (preview)

### Added

- 新增 eBadge 项目模板

### Changed

- 更新仿真库（Linux / Win32）

---

## [2.0.0] - 2026-07-29

### Added

- 新增项目配置选择器，可在设计器顶部工具栏切换工程配置，并支持为 ROMFS 输出配置地址后缀
- `hg_view` 支持设置背景色，并可绑定自定义 `switch_in_func` 进入回调
- 新增 HML 画布性能测试框架、分级项目夹具和 Webview 启动耗时探针
- honeygui-designer skill 新增项目 i18n 指南、离线说明与自动镜像同步工作流

### Changed

- 项目 i18n 代码生成改用当前活动语言，不再固定使用默认语言
- 调整顶部工具栏布局和交互，集中展示常用设计与项目配置操作
- 拆分 Zustand store 为独立 slices，并整合画布坐标、图片加载等设计器公共工具
- 优化大型项目加载：消除重复项目扫描，并为 Webview 构建启用 tree shaking
- 生成代码不再写入生成时间，避免无实际内容变化时产生 Git diff

### Fixed

- 修复外部创建 HML 文件后设计器 Webview 未重新加载的问题
- 修复新建定时器默认名称受系统 locale 影响的问题
- 修复项目配置初始化异常的问题

### Internal

- 多次同步 HoneyGUI 仿真库及 Win32 simulation libraries
- 清理废弃代码、旧架构文档和本地 AI 配置，并更新仓库链接与代理说明

## [1.9.0] - 2026-07-08

### Added

- 视图导航关系（View Navigation Relations）重做为可编辑节点图：总览/聚焦子图切换、悬停高亮、搜索定位，支持拖拽改跳转目标、删除、新建跳转边，附 20 步撤销栈、节点布局持久化、右键跳转到目标页面/控件 (#20)
- 图片转换新增最小内容尺寸（minWidth/minHeight）配置，与 MCU 对齐开关正交，可分别控制内容尺寸底线与 SOF 头尺寸对齐
- 新增夜间打包 VSIX 端到端测试：对 `vsce package` 产出的真实插件包在 Linux/Windows 上运行全部模板项目验证

### Changed

- `check:deps` 依赖体检纳入 `vsce publish` 前置校验（新增 `publish:safe`），阻止依赖白名单陈旧或缺失 require 的插件包被发布
- 精简 VSIX 打包体积：移除未使用的运行时依赖（chokidar/ini/xml-js），并从打包白名单中剔除仅供 webview 构建期使用的依赖包

### Fixed

- 修复图片透明通道检测：统一改用 pngjs 实际采样 alpha 通道，替换从未生效的 sharp 检测路径，修正全不透明 RGBA 图片被误判为需要透明通道、导致自适应格式多占 33%-50% 空间的问题
- 修复 jpeg 转换器重复追加数据的问题
- 修复 Windows 上安装 VSIX 时 spawnSync 未加 shell 参数导致静默失败的问题
- 修复仿真器在无操作时 5s 会卡住的问题

### Internal

- 同步仿真库（新增 gui_h264bsd / gui_dirty_region 等头文件；引擎接口更名 gui_obj_show → gui_obj_hidden，codegen 同步适配，仅在 visible 为 false 时生成隐藏调用）

## [1.8.5] - 2026-07-06

### Added

- 新增项目级多语言（i18n）系统：多语言目录（catalog）、标签绑定与翻译、设计器预览语言切换，以及多语言管理器弹窗（表格编辑、搜索、Key 重命名/删除、语言增删与可搜索语言选择器）
- 代码生成与字体转换接入多语言：LVGL/HoneyGUI 标签生成使用默认语言翻译文本；字体转换自动收集项目目录多语言字符集
- 新增「Copy for AI」右键操作：保存当前文件、按缩放/平移截取画布截图（含选中高亮），并组装设计描述文本一并写入剪贴板，供 AI 编码代理使用
- stream 组件新增 h264 类型

### Fixed

- 修复 hg_view 尺寸未随项目分辨率同步的问题：重新打开文件后仍保留旧尺寸
- 修复多段 LVGL timeline 动画仅播放最后一段的问题：禁用 early_apply 避免后段动画在前段播放期间抢先应用起始值（#18）
- 修复图片转换配置未转发 dither 开关的问题，导致 Floyd-Steinberg 抖动始终未生效
- 修复切换选中组件后选中框残留在旧组件上、不跟随移动的问题
- 修复资源管理器用上下键浏览 HML 时预览未自动打开、焦点丢失的问题
- 修复数字输入框保留多余前导零（如 050）的显示问题（#19）

### Internal

- 同步仿真库（fix vector font thai language blend）
- 补齐 VSIX 打包运行时依赖白名单，排除本地缓存日志

## [1.8.3] - 2026-06-29

### Added

- 新增 streaming 组件；同步修复 win32_sim port 以支持该组件
- view 组件支持配置切出时的自定义回调函数
- 新增 `/api/svg-to-image` 端点，供 AI 将 SVG 光栅化为 PNG 导入项目

### Changed

- 图标工作流改为从 Iconify 检索现成 SVG 再光栅化，AI 作为检索/适配编排者而非绘图引擎
- 组件库移除 "planned" 中间态，支持状态改为二元（ready / unsupported），空分类自动隐藏
- 新建项目向导补全 App ID（#8）与 Minimum SDK（#4）字段说明，明确两者均为元数据、不影响构建行为

### Fixed

- 修正 HML 路径约定：图片路径须以 `assets/` 开头，字体路径以 `/` 开头
- 修复深度清理时意外删除 entry 文件的问题
- 修复展开/折叠面板按钮：统一尺寸（20×40 px），改用 onMouseDown + stopPropagation 防止 resize drag 触发导致点击失效

### Internal

- CI 修复 shallow clone 后 `VERSION_TAG=0.0.0`（补 unshallow + fetch tags）
- win32_sim port 对齐上游 HoneyGUI；CI 新增 rsync 步骤，port 层改由 CI 自动从 upstream 同步
- 同步仿真库（fix single-line MID alignment and V3 baseline）

## [1.8.1] - 2026-06-25

### Added

- 动画支持（LVGL）：可对组件属性配置补间动画，自动生成 `lv_anim` / `lv_anim_timeline`，离散动作生成 `lv_timer` 回调；switch 定时器按需升级
- hg_progressbar / hg_slider 新增「调整数值」（value）动作，支持对控件数值做补间动画

### Changed

- 升级字体转换器（font-converter v3.2.1）：字形头字段拓宽至 16-bit，支持更大字号 / 更多字形的字体转换
- 移除 gui_vector_map / gui_openclaw 库及相关组件（hg_map、hg_openclaw、hg_claw_face）和属性面板项
- AI 协作资产改用根 AGENTS.md 作中性门面分发（追加而非覆盖用户文件），新建项目可勾选是否启用，新增旧项目残留清理

### Fixed

- 修复大字号文本纵向排版错位，以及单行文本垂直居中（MID）时位置偏低的问题
- 修复资源转换面板因脚本语法错误整页失效、点击选择目录无反应的问题（#7）
- 重新生成代码时保留 `*_lvgl_ui.c` 中用户自定义函数（新增 `USER CODE` 保护区），保护区丢失时改为告警而非静默丢弃（#12）

### Internal

- 同步 font-converter 至 v3.2.1（字形头字段拓宽至 16-bit），新增同步脚本
- 延迟 AI 资产同步至插件初始化后执行，避免阻塞激活；hml-spec 更新检查改用 mtime + 头部比对
- 同步中文 HML 规范至英文 2.0；CI 与仿真库构建流程修复

## [1.8.0] - 2026-06-16

### Added

- 启用 codegen / simulation 的 HTTP API 端点，支持外部工具远程触发代码生成与仿真
- 新增 AI 协作资产：对齐 honeygui-designer skill 与 HML-Spec，分发 references / examples 供 AI 代理生成 HML
- entry 入口文件新增保护区（`@protected`），重新生成时保留用户自定义代码

### Removed

- 彻底移除协同开发（Collaboration）功能的所有残留代码与引用

### Internal

- 清理死代码、提取 ColorUtils 工具类、修复 `_sleep` 忙等待
- 移除未使用的 vite 与 @vitejs/plugin-react 依赖
- CI：新增 Windows e2e job（MinGW 8.1.0，覆盖全部模板）；将 update-libs 抽为独立 nightly workflow，定时改为 UTC 20:00（北京 04:00）；优化 LVGL clone 重试与仿真库自动更新流程

## [1.7.17] - 2026-06-11

### Added

- 字体属性面板新增字符统计与缺字检测：显示当前字符集的字符数、预估 bin 大小，并标注 cmap 中缺失的字符
- hg_time_label / hg_timer_label 支持在属性面板自定义 text 内容，设计态画布实时预览

### Changed

- 移除协作（Collaboration）功能：删除 CollaborationService、CollaborationPanel 及全部相关命令和 UI 组件

### Fixed

- 修复 hg_view 高级栏「常驻内存」checkbox 另起一行的布局问题

### Internal

- CI 新增 Win32 仿真库自动构建 job：自动编译并提交 `lib/sim/win32/libgui.a` 和 `lvgl-pc/lvgl-lib-win32/`
- CI `update-libs` job 补充 Linux LVGL 库自动构建，输出至 `lvgl-pc/lvgl-lib-linux/`
- 修复 `update-libs` job 因 `GITHUB_TOKEN` 缺少写权限导致 push 403 的问题
- 优化 CI LVGL clone 策略：改用 `git ls-remote` 获取 hash，cache hit 时跳过 clone

## [1.7.15] - 2026-06-09

### Fixed

- 修复 arc 组件参数改变后画布不立即刷新的问题（widgetMemo 比较器改为按引用比较 style/data 对象，覆盖 radius、color、strokeWidth、渐变等所有字段）
- 修复 progressbar/slider 等控件属性变更后画布不更新、与仿真器显示不一致的问题
- 修复进度条底层背景（轨道色）默认无圆角、四角露出直角色块的问题
- 修复市场版打包遗漏 lv-font-conv 工具及运行时依赖，导致 LVGL 字体转换静默失败的问题

### Changed

- 更新仿真器 GUI 库（libgui.a）
- 修正 quick_slide 中文翻译

## [1.7.13] - 2026-06-04

### Added

- 新增「转换资源」（Convert Resource）独立按钮：可单独执行资源转换，无需触发完整仿真流程
- 新增仿真流程（Simulation Flow）配置菜单：支持自由勾选「转换资源 / 生成代码 / 启动仿真」三个阶段，点击仿真时按所配置的流程执行，默认全部启用
- 工具栏显性展示已配置使能的仿真流程，便于直观确认当前将执行哪些阶段
- LVGL 位图字体新增逐组件 MSB/LSB 像素顺序（pixel order）配置

### Changed

- 移除仿真下拉中的「调试仿真」（Debug Simulation），其行为由可配置的仿真流程统一覆盖
- 仿真启动后流程示意区保持显示且不变灰，仅置为不可点击
- 更新 LVGL 仿真库（liblvgl.a）

## [1.7.11] - 2026-06-03

### Added

- hg_video 新增 MSV1 格式视频支持，新增 GIF 视频支持
- hg_video 新增 Cinepak 编码支持
- hg_view 事件类型新增「快速滑动」（SWITCH_FAST_SWIPE）
- hg_view 事件面板优化：事件类型分组展示，新增可视化事件添加交互逻辑
- 资源管理器新增「用户资源目录」（user resource dir），支持自定义外部资源路径

### Fixed

- 修复 hg_img 同时设置变换中心与缩放比例时变换不生效的问题
- 修复 hg_img 修改变换属性后画布预览不刷新的问题
- 修复工具栏撤销/重做（Undo/Redo）按钮状态异常
- 补全 hg_view 定时器（timer）相关事件功能
- 修复 hg_view 滑动模式下可错误选择 `SWITCH_OUT_NONE_ANIMATION` 动画的问题
- 修复 GIF 静帧预览不显示的问题

### Changed

- 更新仿真器 GUI 库（libgui.a）：同步最新 `gui_view`/`gui_view_instance` 头文件
- 更新 HML Spec（增加 view 快速滑动事件类型定义）
- 性能优化：引入 RAF 防抖减少 zoom/pan 时 localStorage 写入；全部 Widget 组件包裹 `React.memo` 避免无关重渲染
- 代码质量：统一 `createXComponent` 消息处理器；抽取公共 `removeComponentsImpl` 逻辑；协作状态切片迁移至独立 Zustand slice

### Internal

- 升级 ESLint v8 → v10，迁移至 Flat Config 格式
- 替换 `eslint-plugin-import` 为 `eslint-plugin-import-x` 以兼容 ESLint v10

## [1.7.9] - 2026-05-19

### Added

- hg_video 新增画布预览（Canvas Preview）：设计器中直接渲染视频首帧，支持裁剪（crop）和缩放（scale）效果的实时预览，精确反映最终输出画面
- hg_video 代码生成：变量类型由 `gui_obj_t` 更正为 `gui_video_t`；自动播放关闭时生成 `GUI_VIDEO_STATE_INIT`，开启时生成 `GUI_VIDEO_STATE_PLAYING`

### Fixed

- hg_video：移除 crop 配置后，控件尺寸正确恢复为视频自然分辨率
- hg_video：修复从 HML 文件重新加载时 autoPlay 属性类型转换错误，导致始终生成 PLAYING 状态的问题
- hg_video：默认启用自动播放（autoPlay 默认值由 false 改为 true）
- LVGL：无事件绑定时也始终生成回调文件，避免编译缺失符号错误

### Changed

- 更新仿真器 GUI 库（libgui.a）至最新构建（feca4953f，2026-05-18）

## [1.7.7] - 2026-05-15

### Added

- hg_video 新增视频缩放配置：支持 pixel（绝对像素）和 percentage（百分比）两种模式，可在转换配置面板中为单个视频或目录统一设置输出尺寸

## [1.7.5] - 2026-05-14

### Added

- hg_view 新增「快照缓存」属性（snapShot），启用后页面切换更流畅，代价是增加内存消耗，默认不开启
- 代码生成：`GUI_VIEW_INSTANCE` 统一使用 5 参数形式，第 5 个参数为 `snap_shot` 开关
- LVGL：新增 external-bin 部署模式（romfs 资源），支持 `LvglBinImageConverter` + `LvglRomfsPackager`，图像可打包为 romfs.bin 在仿真器中加载
- LVGL：新增 RLE 压缩支持（external-bin 模式），支持 RGB565/RGB888/ARGB8565/ARGB8888，自动剔除不兼容格式（Index 系列）
- LVGL：集成 lv-font-conv 字体转换工具，完善 LVGL 字体二进制生成流程

### Fixed

- 修正 HoneyGUI 多个组件生成器（Button/Image/Input/Map 等）函数传参错误
- 修正 `isInherited` 语义，避免 deployment 字段误触发继承标记

## [1.7.3] - 2026-05-07

### Added

- LVGL：新增 GIF 动图（hg_gif）代码生成器，使用 lv_gif_create/lv_gif_set_src
- LVGL：新增 SVG 图像（hg_svg）代码生成器，启用 LV_USE_SVG 支持

### Fixed

- 修复数字输入框（width/height/x/y 等）清空后出现自动填充数值的问题：空值时不再立即触发保存，改为失焦时才提交默认值
- 修复输入数值后切换选中控件，导致新控件属性被意外覆盖的问题
- 修复 list note 无法绑定 timer 的问题

## [1.7.1] - 2026-04-30

### Added

- 新增 QR 码/条形码（hg_qbcode）LVGL 代码生成器，支持 lv_qrcode 和 lv_barcode
- 设计器 QR 码/条形码预览支持根据内容实时生成真实图案

## [1.7.0] - 2026-04-28

### ⚠️ Breaking Changes

- **字体引擎升级至 V3**：采用标准字体度量渲染，相同字号下文字比旧版更大。旧项目中文本框可能显示不全，需手动调整控件尺寸（建议高度至少为字号的 1.5 倍）

### Added

- 新增进度条（Progress Bar）控件，支持 LVGL 引擎
- 新增滑块（Slider）和开关（Switch）的垂直方向支持
- 新增页面复杂度统计面板
- 新增多设计文件支持，共享资源管理
- 新增 project.json 分辨率和圆角改动实时监听
- LVGL：新增滑块、开关、进度条代码生成器
- LVGL：新增 List / ListItem 组件代码生成
- LVGL：支持无 action 的事件绑定及 clickable 标志
- LVGL：增量资源转换及字体 BPP 支持
- checkbox/radio 控件完善：文本属性、字体支持、LVGL 代码生成优化
- 属性面板折叠分组与分类整理
- 滑块属性值范围约束
- 组件库支持按目标引擎区分控件可用状态
- 新增调试仿真选项（可跳过代码生成）
- 新增 /api/validate-hml 端点

### Changed

- 字体转换器升级至 v3.1.1，移除字体度量预览功能
- LVGL UI 生成拆分为按 view 独立的 create 函数
- LVGL 事件处理整合为通用事件生成器
- HML 解析器属性类型转换改为基于组件定义
- HgList / HgVideo 属性面板分组布局调整
- 重命名 McpBridgeService 为 ExtensionApiService

### Fixed

- 修复 canvas 显示问题
- 修复 snprintf 缓冲区溢出警告
- 修复 HgViewProperties 复杂度计算中可选组件属性处理
- 修复 list 展开预览功能
- 修复 radio LVGL 代码生成器使用非标准 API
- 移除组件定义中冗余的 enabled 属性
