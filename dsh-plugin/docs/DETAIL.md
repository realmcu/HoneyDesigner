# HoneyDesigner

在 DSH 右侧面板里打开 HoneyGUI 浏览器设计器，画布编辑的就是本机工程目录里的
`ui/*.hml`。对话留在中间，设计器在右边：agent 改文件后面板自动刷新，反之亦然。

## 前置

- 插件启动一个只监听 `127.0.0.1` 的本机服务（默认端口 39300），提供设计器静态站点
  和工程文件 API。
- 设计器静态站点取自本仓库 `dist/web`（需先执行 `npm run build:web`），或插件目录下的
  `web/`。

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

也可以在「插件」页打开本插件，点页头的「打开设计器」。

工程目录按这个顺序确定，不需要额外配置：当前会话的工作目录（它本身是 HoneyGUI 工程时）
→ 插件配置的 `workspace` → 任一把工程目录当根的工作区。

面板宽度不足以显示三栏时，设计器自己会在 768px 以下隐去左右面板，只留画布；
对话头部的展开按钮可以把面板放大到全屏再编辑。

## 工具

插件还注册两个不需要打开面板的工具，跑的是随插件打包的无头引擎（`engine/generate.mjs`）：

| 工具 | 作用 |
|---|---|
| `honeygui_validate` | 校验 `ui/` 下全部 HML（结构、引擎支持、资源存在性、点击目标尺寸/出屏/遮挡），只读 |
| `honeygui_codegen` | 按 HML 生成 `src/` 下的 C 代码，返回文件数与工程级问题 |

两者的 `project` 参数都缺省用插件配置里的 `workspace`；引擎只在 `--no-romfs` 模式下运行，
资源转换与 romfs 打包仍需要 VS Code 扩展或 `generate.mjs`。

## 当前限制

- 只支持浏览器设计器已有的能力：画布、组件、属性、HML 读写、代码生成；
  SCons/gcc 真机编译、仿真窗口、UART 烧录不在其中。
- 回写白名单为 `ui/`、`i18n/`、`assets/`、`src/`、`project.json`、`styles.json`、`CMakeLists.txt`。
- 端口被占用时自动顺延（默认 39300，最多往后试 10 个），页面地址始终取 `/plugins/honeygui/url` 返回的那个。
