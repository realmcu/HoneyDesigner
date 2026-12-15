# HoneyDesigner

在 DSH 右侧面板里打开 HoneyGUI 浏览器设计器，画布编辑的就是本机工程目录里的
`ui/*.hml`。对话留在中间，设计器在右边：agent 改文件后面板自动刷新，反之亦然。
不想开面板也能让 agent 校验 HML、生成 C 代码。

## 安装

从插件市场索引装（不用构建）：**Plugins → Experimental plugins** 打开
**Custom plugin indexes**，在 **Discover** 里添加
`https://realmcu.github.io/HoneyDesigner/market/index.json`，再安装 **HoneyDesigner**。

也可以从本地 `dsh-plugin/` 目录安装（改插件代码时用）。

## 前置

- 插件启动一个只监听 `127.0.0.1` 的本机服务（默认端口 39300），提供设计器静态站点
  和工程文件 API。
- 设计器静态站点随包分发（包内 `web/`）；从仓库本地目录安装且没有构建过时，
  退回仓库的 `dist/web`（先执行 `npm run build:web`）。
- 包内的 `web/` 不含浏览器内编译工具链（`sim/clang`、`sim/binaryen`，约 115MB），
  控制包体积用；画布编辑、HML 读写、校验、代码生成、视频预览不需要它。
- `honeygui_build` 需要本机 `scons` 与 `gcc` 在 PATH 上（Windows：MinGW-w64 8.1.0 posix-sjlj）。
  插件自带编译用的仿真工具链，但不自带编译器。
- 需要 DSH `^0.2.2-rc.2`。

## 配置

行配置（`cordis.patch.yml`）：

| 字段 | 说明 |
|---|---|
| `port` | 本机服务端口，默认 39300 |
| `workspace` | 默认工程目录（必须包含 `project.json`）。不填时页面停在启动页 |
| `distDir` | 设计器静态站点目录，默认插件内 `web/` 或仓库 `dist/web` |

## 用法

点左侧栏脚部的 HoneyGUI 图标，右列会打开 DSH 自带的浏览器面板，加载
`http://127.0.0.1:<port>/?embed=1&ws=<workspace>`。

面板里的「完整仿真」走宿主：界面把请求发给 `POST /api/simulate`，插件用本机的
`scons` + `gcc` 编译工程（与 `honeygui_build` 同一条链路），成功后启动原生仿真窗口，
面板里显示产物路径与进程号。**不再下载浏览器内编译工具链**——那是给没有后端的纯静态
网页版用的，插件有宿主进程，直接用本机编译器更快也更真实。
`GET /api/simulate/status` 是同一个编译任务的状态（面板轮询它）。

也可以在「插件」页打开本插件，点页头的「打开设计器」。

工程目录按这个顺序确定，不需要额外配置：当前会话的工作目录（它本身是 HoneyGUI 工程时）
→ 插件配置的 `workspace` → 任一把工程目录当根的工作区。

面板宽度不足以显示三栏时，设计器自己会在 768px 以下隐去左右面板，只留画布；
对话头部的展开按钮可以把面板放大到全屏再编辑。

## 工具

插件还注册四个不需要打开面板的工具。前三个跑的是随插件打包的无头引擎
（`engine/generate.mjs`），第四个读面板的实时选区：

| 工具 | 作用 |
|---|---|
| `honeygui_validate` | 校验 `ui/` 下全部 HML（结构、引擎支持、资源存在性、点击目标尺寸/出屏/遮挡），只读 |
| `honeygui_codegen` | 按 HML 生成 `src/` 下的 C 代码，并转换 `assets/`、打包 romfs（`assets: false` 可只生成代码） |
| `honeygui_build` | 调用本机 SCons + gcc/g++ 编译，产出仿真可执行文件（与 VS Code 扩展「仿真」前的构建同一条链路） |
| `honeygui_selection` | 读面板里的实时选区：当前 HML、选中控件的 id/类型/父级/画布坐标，以及工程是否有未保存改动 |

`honeygui_build` 需要本机 PATH 上有 `scons` 与 `gcc`（Windows 上是 MinGW-w64 8.1.0 posix-sjlj）。
编译用的仿真工具链（`win32_sim` 脚手架、引擎头文件与预编译库，约 17MB）随包分发，
路径由插件传给引擎（`--lib-sim`）；缺依赖时工具直接返回可执行的安装提示，不会只抛一个隐晦错误。
编译目前只支持 `honeygui` 引擎，LVGL 工程走 `lvgl-pc` 的 CMake 工程。

`honeygui_selection` 的数据来自设计器**内存态**（面板变化后主动上报到同源 `/api/selection`），
所以刚拖动还没保存的坐标也能读到，并且会带上 `ageMs` 提示快照的新鲜度。
面板没打开、或打开后还没点选任何控件时返回 `available: false`。

这四个工具的 `project` 参数都缺省用插件配置里的 `workspace`。`honeygui_codegen` 默认与 VS Code
扩展一致：生成代码后再转换 `assets/`、打包 romfs（`assets: false` 才是只生成代码）；
`honeygui_build` 在此基础上再调本机编译器。

## 当前限制

- 支持：画布编辑、组件与属性、HML 读写、代码生成、资源转换与 romfs、本机编译（`honeygui_build`），
  以及仿真（面板「完整仿真」= 宿主编译 + 原生 SDL 窗口）。
- 不支持：UART 烧录；LVGL 工程的编译与仿真（走 `lvgl-pc` 的 CMake 工程）。
- 面板不下载浏览器内 WASM 编译器（`sim/clang`、`binaryen`）：DSH 里直接用本机 scons/gcc，
  更快也更真实；纯静态网页版仍保留原来那条 WASM 路径。
- 回写白名单为 `ui/`、`i18n/`、`assets/`、`src/`、`project.json`、`styles.json`、`CMakeLists.txt`。
- 端口被占用时自动顺延（默认 39300，最多往后试 10 个），页面地址始终取 `/plugins/honeygui/url` 返回的那个。
