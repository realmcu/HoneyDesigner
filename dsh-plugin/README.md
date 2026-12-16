# HoneyDesigner（DeepSeek Harness 插件）

在 DSH 右侧面板里打开 HoneyGUI 浏览器设计器，画布编辑的就是本机工程目录里的 `ui/*.hml`。
对话留在中间、设计器在右边：agent 改文件后面板自动刷新，拖控件改完自动写回磁盘。
另外注册四个工具：不开面板也能校验、生成 C（含资源转换与 romfs）、调用本机编译器编译，
以及读面板里的实时选区。

npm 包名 `dsh-honeygui-designer`，走 DSH 插件市场索引分发（git 来源，不经过 npm，见「发布」）。

## 组成

| 部分 | 文件 | 作用 |
|---|---|---|
| Host 半边 | `index.js`、`server/server.mjs` | 起本机服务（默认 `127.0.0.1:39300`），提供设计器静态站点与工程文件 API；注册 `honeygui_validate` / `honeygui_codegen` / `honeygui_build` / `honeygui_selection` |
| 编译工具链 | `lib/sim`（约 17MB） | `win32_sim` 脚手架、引擎头文件与预编译库；`honeygui_build` 编译时传给引擎（`--lib-sim`），本机仍需装 scons + gcc |
| Client 半边 | `client.js` | 侧栏脚部图标 + 插件页「打开设计器」按钮，让右侧面板加载设计器 |
| 设计器 | `web/` | 仓库 `npm run build:web` 的产物副本（构建时生成，随版本提交入库，不经过 npm 分发；默认不含浏览器内编译工具链，见「构建」） |
| 无头引擎 | `engine/generate.mjs` | 仓库 `npm run build:generate-tool` 的产物副本（同上） |
| 市场索引 | `scripts/market-index.mjs` | 生成 DSH 插件市场索引（format 1） |

## 安装

**从插件市场索引装**（推荐，用户侧不需要构建）：

1. DSH 左侧 **Plugins**（插件）页 → **Experimental plugins** 打开 **Custom plugin indexes**
2. 切到 **Discover** → 添加索引地址：
   `https://realmcu.github.io/HoneyDesigner/market/index.json`
3. 列表里点 **HoneyDesigner** → 安装 → 按提示重启 DSH

**从本地目录装**（改插件代码时用）：

- DSH 的 **插件** 页 → **添加插件** → 选本仓库的 `dsh-plugin/` 目录，或让 DSH 用
  `plugin_manager` 的 `install_bundle`，target 指向同一目录。

本地目录是链接安装：改插件文件后在插件页把开关关掉再打开即可重载；`server/server.mjs`
每次激活都会重新加载，`web/` 的改动需要重新跑 `npm run build:dsh-plugin`。

## 构建

在本仓库根目录（产物落到 `dsh-plugin/web`、`dsh-plugin/engine`、`dsh-plugin/lib`，发版时要 `git add -f` 提交入库）：

```cmd
npm install
npm run build:dsh-plugin
```

`--skip-web` / `--skip-engine` 可复用已有的 `dist/web` / `dist/generate-tool`。

默认复制会跳过 sourcemap 和浏览器内「完整编译」用的工具链（`sim/clang` 约 100MB、
`sim/binaryen` 约 14MB 与头文件包），`dsh-plugin/web` 约 18MB、npm 包 12.8MB；带上则是
133MB / 一次装插件多下 115MB。画布编辑、HML 读写、校验、代码生成、视频预览、内置示例都不
依赖它，只有面板里点「编译/仿真」需要。要在面板里跑浏览器内编译：

```cmd
npm run build:dsh-plugin -- --skip-web --with-toolchain
```

或者把插件的 `distDir` 指向仓库的 `dist/web`（那份是完整产物）。

## 发布（维护者）

分发目前走 **git 来源**（npm 账号注册不上，暂时发不了 npm 包）：`dsh-plugin/web`、
`dsh-plugin/engine`、`dsh-plugin/lib` 是构建产物，随版本提交进 master；Pages 上的
`/market/index.json` 由 Deploy Web Designer 用 `--source auto` 生成——npm 上有该版本就列 npm
（用户装得快），没有就补一个 git 条目 pin 到 master 的 commit，用户从本仓库拉 `dsh-plugin/`。

发一次版本：

```cmd
npm run build:dsh-plugin
:: 1. 改 dsh-plugin/package.json 的 version（例如 0.1.0 → 0.1.1）
:: 2. 产物入库（.gitignore 忽略了这三个目录，要 -f）
git add -f dsh-plugin/web dsh-plugin/engine dsh-plugin/lib
git commit -am "chore(dsh-plugin): release 0.1.1"
:: 3. 打 tag、推上去；不要用 npm version —— 它默认打 v* tag，
::    会触发 .github/workflows/publish.yml 里 VS Code 扩展的发布流程
git tag dsh-plugin-v0.1.1
git push origin master
git push origin dsh-plugin-v0.1.1
```

`.github/workflows/dsh-plugin-publish.yml` 会：校验 tag 与 master 上 `dsh-plugin/package.json`
的 version 一致 → 确认三个产物目录都在 master 里 → 触发 Deploy Web Designer 重新生成索引
（`deploy-web.yml` 用 `market-index.mjs --source auto --commit $GITHUB_SHA`）。

一旦有 npm 账号可用：在 `dsh-plugin/` 里 `npm publish --access public`（需要 `NPM_TOKEN` 或
trusted publishing），再把 version 提交上去触发部署，索引会自动改列 npm 版本；没发到 npm 的
版本仍由 git 条目兜底。切回纯 npm 时把 deploy-web 的 `--source auto` 改成 `--source npm`、
产物不再入库即可。

注意：

- 产物每次发版都进 git 历史（约 40MB/次），仓库会持续变大；非发版的提交不要带上产物。
- 灰度：把 `version` 写成预发布版（如 `0.2.0-dev.1`）照样走上面的流程；索引里只列当前这一个
  版本，DSH 的版本列表里能看到它。
- 回退：把 version 和产物恢复到上一个版本再发一版即可。

索引生成器本身：

```cmd
node dsh-plugin/scripts/market-index.mjs --source auto --commit <40位SHA> --out dist/market/index.json :: 有 npm 用 npm，否则 git（当前使用）
node dsh-plugin/scripts/market-index.mjs --source git --commit <40位SHA> --out x.json                  :: 强制 git 来源
node dsh-plugin/scripts/market-index.mjs --out dist/market/index.json                                  :: 只读 npm 已发布版本
```

产出用 `@deepseek-ai/dsh-plugin-market-index` 的 `parseMarketIndex` 校验；本地没装该包时
退回内置校验，CI 上一定跑官方校验。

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
| `honeygui_codegen` | 按 HML 生成 `src/` 下的 C 代码，并转换 `assets/`、打包 romfs（`assets: false` 只生成代码） |
| `honeygui_build` | 调用本机 SCons + gcc/g++ 编译，产出仿真可执行文件（需要 PATH 上有 `scons` 与 `gcc`） |
| `honeygui_selection` | 读面板里的实时选区（文件、选中控件的 id/类型/父级/坐标、是否有未保存改动） |

`project` 参数缺省用解析到的工程目录。`honeygui_build` 用包里自带的 `lib/sim`
（`win32_sim` 脚手架 + 头文件 + 预编译库）加本机编译器，走的是和 VS Code 扩展
「仿真」前完全相同的构建链路；LVGL 工程仍走 `lvgl-pc` 的 CMake 工程，不在其中。

## 限制

- 支持：画布编辑、组件与属性、HML 读写、代码生成、资源转换与 romfs、本机编译（`honeygui_build`），
  以及仿真（面板「完整仿真」= 宿主编译 + 原生 SDL 窗口）。
- 不支持：UART 烧录；LVGL 工程的编译与仿真（走 `lvgl-pc` 的 CMake 工程）。
- 面板不下载浏览器内 WASM 编译器（`sim/clang`、`binaryen`）：DSH 里直接用本机 scons/gcc。
- 回写白名单：`ui/`、`i18n/`、`assets/`、`src/`、`project.json`、`styles.json`、`CMakeLists.txt`。
- 服务只监听 `127.0.0.1`，端口被占用时顺延；改 `port` 后重载插件。
- 需要 DSH `^0.2.2-rc.2`（`package.json` 的 `engines.dsh`；索引里同样声明，安装前会判兼容）。

工程文件 API（`/api/project`、`/api/file`、`/api/files`、`/api/events`）的回写规则见仓库的
`docs/开发指南.md`「浏览器版 / 远端工程与面板模式」；插件另外提供 `/api/selection`（设计器上报选区）
与 `/api/simulate`（宿主编译与启动仿真）。
