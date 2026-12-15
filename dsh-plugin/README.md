# HoneyDesigner（DeepSeek Harness 插件）

在 DSH 右侧面板里打开 HoneyGUI 浏览器设计器，画布编辑的就是本机工程目录里的 `ui/*.hml`。
对话留在中间、设计器在右边：agent 改文件后面板自动刷新，拖控件改完自动写回磁盘。
另外注册两个工具，不开面板也能校验和生成 C 代码。

## 组成

| 部分 | 文件 | 作用 |
|---|---|---|
| Host 半边 | `index.js`、`server/server.mjs` | 起本机服务（默认 `127.0.0.1:39300`），提供设计器静态站点与工程文件 API；注册 `honeygui_validate` / `honeygui_codegen` |
| Client 半边 | `client.js` | 侧栏脚部图标 + 插件页「打开设计器」按钮，让右侧 browser 面板加载设计器 |
| 设计器 | `web/` | 仓库 `npm run build:web` 的产物副本（构建时生成，不入库） |
| 无头引擎 | `engine/generate.mjs` | 仓库 `npm run build:generate-tool` 的产物副本（构建时生成，不入库） |

## 构建与安装

在本仓库根目录：

```cmd
npm install
npm run build:dsh-plugin
```

这会构建浏览器设计器、打包无头引擎，并分别复制到 `dsh-plugin/web/` 与 `dsh-plugin/engine/`。

安装（二选一）：

- DSH 的 **插件** 页 → **添加插件** → 选择本仓库的 `dsh-plugin/` 目录
- 或让 DSH 用 `plugin_manager` 的 `install_bundle`，target 指向同一目录

安装后是链接安装：改了插件文件后，在插件页把开关关掉再打开即可重载；`server.mjs` 每次激活都会
重新加载，`dist/web` 的改动需要重新跑 `npm run build:dsh-plugin`。

## 配置

行配置（`cordis.patch.yml`）：

| 字段 | 说明 |
|---|---|
| `port` | 本机服务端口，默认 39300；被占用时自动顺延到后面 10 个里的空闲端口，实际端口见 `/plugins/honeygui/url` |
| `workspace` | 兜底工程目录（必须含 `project.json`） |
| `distDir` | 设计器静态站点目录，默认插件内 `web/`，本地开发时退回仓库 `dist/web` |

工程目录按顺序解析，通常不需要配 `workspace`：

1. 当前会话的工作目录（它本身是 HoneyGUI 工程时）
2. 插件配置的 `workspace`
3. 任一把工程目录当根的工作区
4. 都没有 → 面板停在设计器的启动页

## 用法

- **侧栏脚部图标**：对话随时点，右侧打开设计器（docked，对话不消失）。面板窄时只留画布；
  用对话头部的展开按钮放大，设计器会恢复完整三栏。
- **插件页「打开设计器」**：从插件详情页进入。
- **只开设计器**：直接访问 `http://127.0.0.1:39300/?embed=1&ws=<工程目录>`，不经过 DSH。

## 工具

| 工具 | 作用 |
|---|---|
| `honeygui_validate` | 校验 `ui/` 下全部 HML（结构、引擎支持、资源存在性、点击目标尺寸/出屏/遮挡），只读 |
| `honeygui_codegen` | 按 HML 生成 `src/` 下的 C 代码，返回文件数与工程级问题 |

`project` 参数缺省用解析到的工程目录。引擎只跑 `--no-romfs`：资源转换与 romfs 打包仍然
需要 VS Code 扩展，或直接用仓库里的 `generate.mjs`。

## 限制

- 只有浏览器设计器已有的能力：画布、组件、属性、HML 读写、代码生成；SCons/gcc 编译、
  仿真窗口、UART 烧录不在其中。
- 回写白名单：`ui/`、`i18n/`、`assets/`、`src/`、`project.json`、`styles.json`、`CMakeLists.txt`。
- 服务只监听 `127.0.0.1`，端口被占用时启动失败；改 `port` 后重载插件。

工程文件 API 的四个端点与回写规则见仓库的 `docs/开发指南.md`「浏览器版 / 远端工程与面板模式」。
