---
name: honeygui-designer
description: |
  Generate or edit HoneyGUI HML files (the XML UI markup of the HoneyGUI Visual Designer)
  for embedded displays such as smartwatches, wearables and IoT panels.

  Use when the work involves HML / `ui/*.hml`, a HoneyGUI project (`project.json` with
  `targetEngine`), the HoneyGUI designer's "Copy for AI" selection packets, or a request to
  design a screen for a HoneyGUI device. Do not use for general web, mobile or desktop UI work.
---

# HoneyGUI Designer Skill

根据自然语言描述生成可直接仿真的 HoneyGUI HML。

## 规范与引擎

规范是 **`references/hml-spec.md`**（本 skill 目录内）。扩展分发到项目时会在文件头注明当前
`targetEngine`；直接读 `project.json` 的 `targetEngine` 也可。本 skill 内各文件或示例与规范不一致时，
以规范为准。

规范约 1,700 行，**不必通读**：先读 §1–§5（结构、通用属性、组件矩阵、嵌套），再按用到的组件
读对应章节，涉及交互时读 §11 事件、§13 切换动画。字体、路径、C 函数等跨组件规则在 §1 之前的
"Key rules" 一节。

HML 是一套语言、两个 codegen 后端（`honeygui` / `lvgl`），每个项目锁定一个。只用 §5 矩阵中当前引擎
为 ✅ 的组件；❌ 的组件在该引擎上 codegen 不产出，仿真会失败。`hg_container` / `hg_grid` / `hg_tab`
在两个引擎都不存在。

## 工作流

1. **理解需求**：设备形态、分辨率（读 `project.json`；未知时智能手表默认 454x454）、功能、视觉风格。
2. **盘点项目**：列出 `assets/`（可用图像与字体）和 `ui/` 现有页面；修改已有页面时保留无关组件的 id 与属性。
3. **生成 HML**：按下方速记与规范章节写出完整文件。
4. **验证**：调用 `validate-hml`（见下）修复全部 errors；再自查验证器不覆盖的项目（组件引擎可用性、
   属性名、引用的资源文件确实存在）。
5. **交付**：说明设计意图、需要用户补充的素材，以及引用的 C 回调。

## HML 速记

| 维度 | 正确写法 | 常见误写 |
| --- | --- | --- |
| 尺寸 | `width="120"` `height="48"` | `w` / `h` |
| 文本对齐 | `hAlign="LEFT\|CENTER\|RIGHT"`、`vAlign="TOP\|MID\|BOTTOM"` | `textAlign="center"` |
| meta | `<project name=".." resolution="454x454" pixelMode="RGB565"/>` + 可选 `<author/>` | 把分辨率写成嵌套 `<resolution>` 元素 |
| 事件 | `<events><event type="onClick"><action type="switchView" target="view_x"/></event></events>` | 内联 `onClick="fn"`（会被保留但不生成代码） |
| 图像路径 | `src` / `imageOn` / `imageOff` = `assets/` + 源文件，如 `assets/icon.png` | `/icon.bin`、`icon.png` |
| 字体路径 | `fontFile` = `/` + assets 内路径，如 `/NotoSansSC-Medium.ttf` | `assets/x.ttf`、缺 `/` |
| 文字组件 | `hg_label` / `hg_time_label` / `hg_timer_label` 必须有 `fontFile` | 省略 `fontFile` |
| 入口 | 整个项目恰好一个 `hg_view entry="true"` | 缺失或多个 |
| id | 小写 C 标识符、全局唯一；`hg_view` 必须显式给 id | `btn-ok`、`1btn` |
| 颜色 | `#RRGGBB` / `#RRGGBBAA` | `red` |

资源组：`project.json` 声明了 `resourceGroups` 时，`assets/ota/bg.png` 这类组内路径是正确的，
且新资源应放进组目录（规范 Key rules → File path convention）。`svg-to-image` 只写到 `assets/` 根目录，
这类项目需要把生成的 PNG 移进组目录，再按新路径引用。

## 结构规则（验证器会查）

- 容器只有 `hg_view`、`hg_window`、`hg_list`、`hg_list_item`；其他组件不能有子组件，也不能直接放在 `<view>` 下。
- `hg_view` 不能嵌套 `hg_view`。页面是 `<view>` 下的平级 `hg_view`；页内分组、卡片、可点击的
  "图标 + 文字"区域用 `hg_window`。
- `hg_list` 的子节点是 `hg_list_item`。
- `<events>` 是事件声明，不算子组件，`hg_button` 等非容器组件也可以带。

## 组件选择要点

- **按钮**：`hg_button` 是图片按钮，用 `imageOn`/`imageOff`，没有 `text`。普通模式回调 `clickCallback`；
  toggle 模式 `toggleMode="true"` + `onCallback`/`offCallback`。也可以挂 `<events>` 做 `switchView`。
  需要文字按钮时，用 `hg_window`（或 `hg_rect`）作底、`hg_label` 写字、事件挂在底层组件上。
- **不需要图片的可点击元素**：`hg_rect` / `hg_circle` / `hg_window` 等可以直接挂 `onClick` 事件；
  非容器组件可加 `pressEffect` 做按压反馈。HoneyGUI 上 `hg_rect` / `hg_circle` / `hg_image` 还支持 `buttonMode`
  （`opacity` 按压变透明、`dual-state` 双色或双图切换，§9.2）。
- **进度、仪表、加载**：HoneyGUI 用 `hg_progress`（线性、分段、圆弧、仪表、圆点、加载动画共 8 种模式）；
  LVGL 用 `hg_progressbar` / `hg_slider`。简单圆环可用 `hg_arc`。
- **时间与计时**：实时时钟用 `hg_time_label`，秒表或倒计时用 `hg_timer_label`；`controlTimer` 动作可以
  start/stop 计时器。`hg_timer_label` 省略 `timerAutoStart` 时会自动启动，需要按钮触发时写 `timerAutoStart="false"`。
- **页面导航**：`hg_view` 上挂 `onSwipeLeft/Right/Up/Down` 或在控件上挂 `onClick` → `switchView`。
  多个 view 在画布上建议按滑动方向平铺（x 或 y 步长约为屏幕尺寸 × 1.2），只影响设计器画布，不影响生成代码。

## 提升质感的能力

这些能力合适时主动使用，细节和引擎差异见规范对应章节：

- `pressEffect="pop|press"`：非容器组件的按压反馈（§4）。
- `entranceAnim` 等：页面进入时子组件按位置分组依次弹入（§6.1）。
- 设计器转场 `SWITCH_IN_DEPTH_ZOOM` / `SWITCH_IN_SHEET_UP` / `SWITCH_IN_CIRCLE_REVEAL`，配合 `sharedTag`
  做跨页共享元素飞行（§13；LVGL 退化为普通转场，共享元素仅 HoneyGUI）。
- `styles.json` + `styleName`：项目级共享样式，多页统一配色与字号（§4）。
- `hg_rect` / `hg_circle` 的渐变，以及外发光、阴影（仅 HoneyGUI）；`hg_label` 的渐变文字（仅 HoneyGUI 且 `fontType="vector"`）。
- `timers`：预设的位移、缩放、透明度、旋转等动画（§12）。

## 字体

- 只使用 `assets/` 中真实存在的字体。扩展打开项目时，如果 assets 没有任何字体会放入
  `NotoSansSC-Medium.ttf`（覆盖中英文和数字），所以通常可以直接用 `fontFile="/NotoSansSC-Medium.ttf"`。
- `fontFile` 引用 ttf 等源文件；`.bin` 是构建产物，不要引用。
- 盘点时仍然一个字体都没有，就请用户在设计器资源管理器中添加，不要引用不存在的字体名，
  也不要从扩展安装目录或系统目录复制。
- 中文需要覆盖 CJK 的字体；纯拉丁字体渲染中文会缺字。
- 位图字体只收录各 label 的 `text` 和 `characterSets` 里的字符。运行时才变化的文字（时钟、计时器、
  由 C 更新的数值）要加 `characterSets`，例如
  `characterSets='[{"type":"string","value":"0123456789:- "}]'`，否则仿真时数字缺字。

## 图像

先复用 `assets/` 已有图像。确实缺失的图标从开源图标库检索现成矢量图，交扩展栅格化为 PNG，
不要手写 SVG 去画实物图标。流程与版权说明见 `references/icon-sourcing.md`。

缺少素材又不想阻塞设计时，可以先用 `hg_rect` / `hg_circle` / `hg_arc` 等纯图形组件表达，
并在交付时列出建议补充的素材。

## C 回调

`clickCallback`、`onCallback`、`offCallback`、`callFunction` 引用的函数由 codegen 以 `extern` 调用，
函数体需要写在 `src/user/<HML 文件名>_user.c`（`ui/main.hml` → `src/user/main_user.c`），签名：

```c
void my_handler(void *obj, gui_event_t *e) { GUI_UNUSED(obj); GUI_UNUSED(e); }
```

`src/user/` 中已有的内容不要覆盖，只追加。其他 C 文件会重新生成，只有 `USER CODE BEGIN/END`
保护区内的代码会保留。
只是页面跳转时直接用 `switchView` 动作，不需要 C 回调。

## 多语言

`hg_label` 可以加 `i18nKey` 关联 `i18n/strings.json`。两个易错点：

- 已绑定 `i18nKey` 的 label，改 `text=` 不会生效，要改 `strings.json` 里的翻译。
- 文案里混有动态数值（如 "行程: 126.5 km"）时，要拆成静态标签和数值标签两个组件。

完整流程见 `references/i18n.md`。

## 验证

```bash
curl -X POST http://localhost:38912/api/validate-hml \
  -H "Content-Type: application/json" -d '{"filePath":"ui/main.hml"}'
```

也可以传 `{"hmlContent":"..."}`。服务由 HoneyGUI Visual Designer 扩展在本机 38912 端口提供。
Windows PowerShell 中 `curl` 是 `Invoke-WebRequest` 的别名，要写 `curl.exe`；body 含引号时
写入文件再用 `--data-binary @file`，详见 `references/http-api.md`。

验证器覆盖：XML 语法、meta/view、id 唯一与格式、嵌套、`hg_view` 不嵌套、资源路径格式、
入口唯一、`hg_view` id 与 `switchView` 目标，以及三项需要工程上下文的检查——组件是否适用当前
`targetEngine`、`src`/`imageOn`/`imageOff`/`fontFile` 指向的文件是否真实存在、文本组件有没有
`fontFile`。

后三项只在按 `filePath` 校验（或另外给出工程根目录）时执行；只传 `hmlContent` 时没有任何工程
上下文，校验器会给一条警告说明资源未检查。**改完文件请按 `filePath` 校验**。

不需要工程上下文的三项：

- **属性名拼写**：和规范里的某个属性名只差一两个字符时报出来（`fontSiz` → `fontSize`），
  `w`/`h` 这种解析器不认的简写也会报——它们会让尺寸静默退回默认的 100×40。
- **可点区域过小**：可点组件最短边小于 32px，且没有一个足够大的可点祖先把它包住。
- **可点内容出屏 / 互相遮挡**：可点的组件超出所属 `hg_view`，或被同层后绘制的可点组件
  完全盖住。装饰元素出界、滚动容器里的内容、带动画的组件都不算。

布局类只给警告：单元是像素而不是 pt，需要判断「是不是故意的」的场合一律不报。

**不检查**的是：拼错的 `on*` 属性（解析器在解析阶段就把所有 `on*` 属性丢弃，事件只认
`<events>` 子节点，所以这类写法到不了校验器，写了也永远不会生效——不要用 `onClick="fn"`）、
以及任意未知属性（规范允许未知属性原样保留，可能是有意的）。

编辑器在文件保存、磁盘变更时自动跑同一套校验，结果显示给用户（「问题」面板的波浪线）。
这些结果同时存着，你可以一次取走，不必逐个文件校验：

```bash
curl http://localhost:38912/api/diagnostics          # 全工程
curl "http://localhost:38912/api/diagnostics?file=ui/main.hml"
```

改完一轮文件后调它一次即可。只有被保存或改动过的文件在里面；想校验还没落盘的内容，
用 `POST /api/validate-hml` 传 `hmlContent`。

服务连不上时按上述规则人工核对，并在交付时说明本次没有执行自动校验。

## 仿真

用户要求运行或查看效果时：

```bash
curl http://localhost:38912/health
curl -X POST http://localhost:38912/api/open-text-editor \
  -H "Content-Type: application/json" -d '{"filePath":"ui/main.hml"}'   # 多项目工作区先打开目标文件
curl -X POST http://localhost:38912/api/simulation/run
curl -X POST http://localhost:38912/api/simulation/stop
```

判断画面是否正确要看仿真窗口或截图，API 返回成功只代表启动了。

只想知道「能不能编过、错在哪一行」时用编译检查，不要开仿真——它不弹窗口，同步等编译跑完，
把编译器输出整理成 `{severity, file, line, column, message}`：

```bash
# 起一个后台构建任务，立刻返回 jobId
curl -X POST http://localhost:38912/api/build

# 轮询到 state 不是 running 为止
curl "http://localhost:38912/api/build/status?id=build-1"
```

编译在子进程里跑，不阻塞 VS Code。默认后台模式，因为一次全量编译要几分钟——同步等结果会让
HTTP 客户端超时，而超时之后结果就再也拿不到了。轮询到 `state` 变成 `succeeded`/`failed` 后，
看 `result.success` 和 `result.diagnostics`，不要只看 exit code。
（简单脚本可以发 `{"wait": true}` 直接同步拿结果。）

**编译是按需的，不要放进每次改动的循环里。** 它跑的是真实的 SCons / CMake 构建：首次要转换
全部资源并重编全部文件，可能几分钟；之后是增量编译，但也远慢于校验。日常循环应该是

1. 改 HML
2. `POST /api/validate-hml`（毫秒级）→ 修到干净
3. **只在需要确认编译能不能过时**才 `POST /api/build`——比如改了生成的 C 依赖、
   `user/` 下的回调函数签名、资源引用的格式；交付前跑一次
4. 编译通过后再 `POST /api/simulation/run` 看效果

纯布局、文案、配色、图片替换这类改动，第 2 步干净就可以交付，不必编译。

如果客户端支持 MCP，`honeydesigner-mcp`（扩展安装目录下的 `scripts/honeydesigner-mcp.js`）把上述端点包成了 9 个工具
（`get_current_selection` / `get_component_info` / `validate_hml` / `get_diagnostics` /
`generate_code` / `build` / `build_status` / `run_simulation` / `stop_simulation`），配置方式见
`references/http-api.md`。

## 从设计器选区编辑

**首选：直接读实时选区（MCP）**。用户说「把这个往上移 4 像素」「这个按钮改成圆角」这类
指着画布说话的请求时，先调 `get_current_selection`，拿到控件 id、类型、父级和当前位置，
再改对应的 `ui/*.hml`。数据来自画布内存态，用户刚拖动还没保存的新坐标也在里面；
`dirty: true` 说明磁盘上的 HML 和画布不一致，改完让用户自己保存（别替他存）。

空选区（`ids: []`）或 `NO_ACTIVE_DESIGNER` / `NOT_CONNECTED` 都表示「现在没选中东西」，
这时再问用户，不要猜控件、也不要退回上一次读到的选区。

`NOT_CONNECTED` 的结果里带 `pairingCode` 时，说明用户可能在用浏览器版、页面还没连上：
把配对码**原样**转告用户，请他在网页顶栏点「连接到外部 AI」输入，然后再读一次。

**拿到控件 id 之后，改代码前先 `get_component_info`**（只有 VS Code 版支持）：它给出
HML 行号、引用的图片/字体、绑定了哪些事件，以及回调函数写在哪个文件的哪一行。

- `callbacks[].confirmed: true` 时才照着 `definition` 去改；`false` 说明有多处或没找到实现，
  把候选列给用户让他指认，**不要自己挑一个**。
- `kind: "weak-stub"` 的行在 `src/generated/` 里，是用户没实现时的兜底，改它等于改生成产物。
- `eventsUnbound: true` 只说明 HML 没绑事件，**不代表用户代码没控制这个控件**——C 代码可以
  按 id 直接操作它。
- 回调签名改了要同步 `.h` 里的声明；`src/user/` 是用户代码，改之前确认要动它。

**不要拿 `.honeygui/ai-context/` 里的截图当当前选区**：那是用户某次「复制给 AI」时导出的，
可能是几天前的。只有用户这次粘贴了选区文本包，才按文本包里的截图处理。

**写文件前的顺序**：设计器可能正在编辑同一个 HML。先读 `get_current_selection`，`dirty: true` 说明
用户有未保存改动——这时你直接写盘，设计器保存时会弹出冲突框（它不会覆盖你的改动，但也不会自动接受，
需要用户选一边）。所以：先让用户保存或放弃自己的改动，再动手；改完提醒用户重新打开/重载设计器。

**备选：Copy for AI**。客户端不支持 MCP 时，用户在设计器里右键「复制给 AI」，
粘贴的文本包含：

- 首行 `# HoneyGUI Designer selection — file: ui/Xxx.hml`：要修改的文件。
- `Screenshot:` 下的 PNG 绝对路径：读取它；红框是选中控件，框上标签是组件 id。
- `Pointed controls:`：`id (type) parent=.. x=.. y=.. w=.. h=..` 和关键属性；id 唯一，可直接定位。

据此修改对应 `ui/*.hml`，保持 id 不变，改完验证。用户的具体指令在文本包之后。

## 设计提示

- 圆屏的四角会被裁掉，内容保持在内切圆内（454 圆屏半径 227），重要信息居中。
- 触摸目标不小于 44x44，相邻目标留间距；正文字号不小于 16。
- 资源成本：大图和多字号都会占用固件空间，同一字体尽量复用少数几个字号。
- `assets/examples/` 是语法参考，不要照搬其布局、配色或文案；其中的图像是占位路径，项目里没有对应文件。

## 参考文件

- `references/hml-spec.md`：组件、属性、事件、动画、引擎矩阵（唯一规范）。
- `references/icon-sourcing.md`：图标检索、校验、适配、栅格化与版权。
- `references/i18n.md`：词条化、批量加语言、混排文本、字体覆盖。
- `references/http-api.md`：扩展 HTTP API 与 Windows 调用注意事项。
- `assets/examples/*.hml`：能通过 `validate-hml` 的完整示例（图像为占位路径）。
