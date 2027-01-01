# Extension HTTP API 参考

HoneyGUI Designer Extension 通过 HTTP API 暴露核心功能，供 AI 工具调用。

## API 基础信息

- **服务器地址**：`http://localhost:38912`
- **Content-Type**：`application/json`
- **响应格式**：JSON

## ⚠️ 调用注意事项（Windows / 非交互环境，实测踩坑）

本文档示例用 `curl`，但在 Windows + 非交互（NonInteractive）shell 下有几个会**整批失败**的坑：

1. **PowerShell 里 `curl` 是 `Invoke-WebRequest` 的别名**，不是真 curl。
   - 首选改调真 curl：写 **`curl.exe`**（Windows 10+ 自带），绕开别名，跨平台行为一致。
   - 若坚持用 PowerShell 原生 cmdlet：用 **`Invoke-RestMethod`**（自动解析 JSON）并加 **`-UseBasicParsing`**，
     否则非交互模式会因缺少 IE 引擎直接报错，且报错像"网络问题"，极不直观。
2. **不要用 `Start-Job` / `Wait-Job` 等并行/后台方式发请求**——非交互下无法弹 prompt，会整批挂死（死锁）。
   **顺序调用**即可；本地服务很快，无需并行。
3. **含 `"` 的 body（如 SVG）——按环境选写法**：

   **默认 / bash（Linux、macOS、Windows 的 git bash）** — 单引号包裹直接内联即可。SVG 用双引号属性、不含单引号，
   bash 单引号会原样保住整段（已实测 `JSON.parse` 通过）：

   ```bash
   curl -X POST http://localhost:38912/api/svg-to-image -H "Content-Type: application/json" \
     -d '{"svg":"<svg viewBox=\"0 0 24 24\"><path fill=\"#2563EB\" d=\"...\"/></svg>","name":"icon_bt","width":96}'
   ```

   **body 特别复杂时（任意平台，最稳）** — 写临时文件再 `curl --data-binary @file`，绕开所有 shell 转义。

   **仅 PowerShell 非交互环境** — PS 引号规则 + 调原生 exe 会再解析一遍 + `curl` 是 `Invoke-WebRequest` 别名，
   三者叠加会拆坏内联 JSON，必须走"文件 + `--data-binary`"。PS 专属注意：`curl.exe`（非别名 `curl`）、
   `python`（Windows 没 `python3`）、`Remove-Item`（非 `rm`），且**别用 `Out-File -Encoding utf8`**
   （PS 5.1 会写 UTF-8 BOM，API 不接受）：

   ```powershell
   $svg = (curl.exe -s "https://api.iconify.design/mdi/bluetooth.svg?color=%232563EB&width=96")
   python -c "import json,sys; open('_req.json','w',encoding='utf-8').write(json.dumps({'svg':sys.argv[1],'name':'icon_bt','width':96}))" "$svg"
   curl.exe -X POST http://localhost:38912/api/svg-to-image -H "Content-Type: application/json" --data-binary @_req.json
   Remove-Item _req.json
   ```

```powershell
# PowerShell 原生写法（等价于文档里的 curl 示例）
Invoke-RestMethod -Uri http://localhost:38912/api/validate-hml -Method Post `
  -ContentType 'application/json' -UseBasicParsing `
  -Body '{"filePath":"ui/main.hml"}'
```

## 验证 Extension 是否运行

```bash
curl http://localhost:38912/health
```

**响应**：
```json
{
  "status": "ok",
  "service": "HoneyGUI Extension API",
  "port": 38912,
  "timestamp": "2026-04-21T..."
}
```

---

## 可用端点

### 1. GET /health

健康检查，验证服务是否运行。

**请求**：
```bash
curl http://localhost:38912/health
```

**响应**：
```json
{
  "status": "ok",
  "service": "HoneyGUI Extension API",
  "port": 38912,
  "timestamp": "2026-04-21T10:30:00.000Z"
}
```

---

### 2. GET /api/version

获取 Extension 版本信息。

**请求**：
```bash
curl http://localhost:38912/api/version
```

**响应**：
```json
{
  "success": true,
  "data": {
    "name": "HoneyGUI Visual Designer",
    "version": "1.6.65",
    "description": "Visual designer for embedded GUI development"
  }
}
```

---

### 3. POST /api/validate-hml

验证 HML XML 内容或文件的合法性。

方法 2（`filePath`）能定位工程根目录，因此多执行三项需要工程上下文的检查：组件是否适用
`project.json` 里的 `targetEngine`、`src`/`imageOn`/`imageOff`/`fontFile` 指向的文件是否真实存在、
文本组件有没有 `fontFile`。方法 1（`hmlContent`）没有工程上下文，这三项跳过——如果内容引用了
资源，响应里会多一条 `warnings` 说明未检查。**改完文件后请用方法 2 复核。**

另外三种检查不看工程上下文，两种方法都会执行，只产出 `warnings`：属性名拼写（含 `w`/`h`
这类解析器不认的简写）、可点区域小于 32px 且没有更大的可点祖先、可点内容出屏或被同层完全遮挡。

#### 方法 1：验证 HML 内容字符串

**请求**：
```bash
curl -X POST http://localhost:38912/api/validate-hml \
  -H "Content-Type: application/json" \
  -d '{
    "hmlContent": "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<hml>\n  <meta>\n    <project name=\"Test\" resolution=\"454x454\" pixelMode=\"RGB565\" />\n  </meta>\n  <view>\n    <hg_view id=\"view_main\" entry=\"true\" x=\"0\" y=\"0\" width=\"454\" height=\"454\">\n      <hg_button id=\"btn1\" x=\"100\" y=\"200\" width=\"120\" height=\"48\" imageOn=\"assets/btn_on.png\" imageOff=\"assets/btn_off.png\" clickCallback=\"on_btn1_click\" />\n    </hg_view>\n  </view>\n</hml>"
  }'
```

#### 方法 2：验证 HML 文件路径

**请求**：
```bash
curl -X POST http://localhost:38912/api/validate-hml \
  -H "Content-Type: application/json" \
  -d '{
    "filePath": "ui/main.hml"
  }'
```

**响应（验证通过）**：
```json
{
  "success": true,
  "data": {
    "valid": true,
    "errors": [],
    "warnings": [],
    "validationRules": [
      "内容非空检查",
      "XML 语法验证",
      "文档结构验证（<meta> 和 <view> 必须存在）",
      "组件 ID 唯一性和格式验证（C 标识符规范）",
      "组件嵌套规则验证（容器/非容器规则）",
      "hg_view 不嵌套规则验证",
      "资源路径格式验证（图像 assets/ 开头、字体 / 开头）",
      "Entry View 唯一性验证（必须有且只有一个 entry=\"true\"）",
      "hg_view id 必填警告验证",
      "switchView 跳转目标存在性警告验证",
      "目标引擎支持验证（honeygui 下不可用的组件）",
      "资源文件存在性验证（src/imageOn/imageOff/fontFile）",
      "文本组件字体检查",
      "可点区域尺寸检查",
      "内容出屏检查",
      "可点区域互相遮挡检查",
      "属性名拼写检查"
    ]
  }
}
```

**响应（验证失败）**：
```json
{
  "success": true,
  "data": {
    "valid": false,
    "errors": [
      {
        "type": "reference",
        "message": "Duplicate component ID: btn1",
        "componentId": "btn1"
      },
      {
        "type": "attribute",
        "message": "Image resource path must start with 'assets/', got: '/logo.bin'",
        "componentId": "img1",
        "attribute": "src"
      },
      {
        "type": "reference",
        "message": "'src=\"assets/logo.png\"' refers to a file that does not exist in the project assets",
        "componentId": "img_logo",
        "attribute": "src"
      },
      {
        "type": "engine",
        "message": "'hg_video' is not supported by the lvgl engine — it is generated as a placeholder and renders nothing",
        "componentId": "vid_intro"
      }
    ],
    "warnings": [],
    "validationRules": [...]
  }
}
```

#### 错误类型

| 类型 | 说明 |
|------|------|
| `syntax` | XML 语法错误 |
| `structure` | 文档结构错误（缺少 meta/view，嵌套规则等）|
| `attribute` | 属性格式错误（路径格式、尺寸等）|
| `reference` | 引用错误（ID 重复、ID 不存在、资源文件不存在）|
| `engine` | 组件在项目 `targetEngine` 下不可用 |

#### 参数说明

| 参数 | 类型 | 必需 | 说明 |
|------|------|------|------|
| `hmlContent` | string | 二选一 | HML XML 内容字符串 |
| `filePath` | string | 二选一 | HML 文件路径（绝对路径或相对于工作区）|

---

### 4. POST /api/codegen

为当前项目生成 C 代码。

**请求**：
```bash
curl -X POST http://localhost:38912/api/codegen
```

**响应**：
```json
{
  "success": true,
  "command": "honeygui.codegen",
  "data": {
    "message": "Code generation completed",
    "files": [
      "src/main_ui.c",
      "src/main_ui.h",
      "src/main_callbacks.c"
    ]
  }
}
```

**注意**：需要在 VS Code 中打开 HoneyGUI 项目工作区，且项目中存在 HML 文件。

---

### 5. GET /api/diagnostics

取「最近一次自动校验」的全工程结果。

编辑器在保存和磁盘变更时本来就会跑一遍校验（结果画成编辑器里的波浪线），这个端点只是把那份结果
吐出来。改完一批文件后，用它一次拿到全部清单，比逐个文件调 `/api/validate-hml` 便宜得多。

```bash
curl http://localhost:38912/api/diagnostics
curl "http://localhost:38912/api/diagnostics?file=ui/main.hml"
```

**响应**：
```json
{
  "success": true,
  "data": {
    "files": [
      {
        "file": "ui/main.hml",
        "updatedAt": 1796614000000,
        "errors": 0,
        "warnings": 1,
        "findings": [
          {
            "severity": "warning",
            "type": "best-practice",
            "message": "[top_metric_uv] component extends outside \"top_weather\" (29px past the right edge) — the part outside is clipped and cannot be tapped",
            "componentId": "top_metric_uv",
            "line": 39
          }
        ]
      }
    ],
    "totals": { "errors": 0, "warnings": 1 },
    "generatedAt": 1796614000123
  }
}
```

- 只包含**被保存或改动过**的文件；VS Code 启动后没碰过的文件不在列表里。
- 想校验还没落盘的内容，仍然用 `POST /api/validate-hml` 传 `hmlContent`。
- 显示级别（`honeygui.validation.level`）只影响编辑器里的波浪线，不影响这里的结果。

---

### 6. POST /api/build

只编译，不启动仿真器。返回结构化诊断。

`/api/simulation/run` 是「编译 + 弹窗口运行」，响应立刻返回、失败原因分散在 VS Code 的输出通道里。
AI 只想知道「能不能编过、错在哪一行」时用这个：它把 gcc / MinGW / CMake / SCons 的输出收敛成
诊断列表。

**默认后台**：立刻返回任务号，编译在子进程里继续，之后轮询状态。一次全量编译要几分钟，
同步等结果会让客户端超时——而超时之后结果就再也拿不到了。

```bash
# 1. 起一个构建任务
curl -X POST http://localhost:38912/api/build
# → { "success": true, "data": { "jobId": "build-1", "state": "running", "startedAt": 1796376000000 } }

# 2. 轮询（不带 id 时返回最近一个任务）
curl "http://localhost:38912/api/build/status?id=build-1"
```

**状态响应（编译失败）**：
```json
{
  "success": true,
  "data": {
    "id": "build-1",
    "state": "failed",
    "startedAt": 1796376000000,
    "finishedAt": 1796376180000,
    "result": {
      "success": false,
      "message": "Compilation failed, exit code: 1",
      "diagnostics": [
        { "severity": "error", "file": "src/main.c", "line": 42, "column": 9, "message": "'gui_init' undeclared (first use in this function)" },
        { "severity": "error", "message": "undefined reference to 'gui_init'" },
        { "severity": "warning", "file": "src/render.c", "line": 88, "message": "unused variable 'tmp'" }
      ]
    }
  }
}
```

- `state` 是 `running` / `succeeded` / `failed`；`failed` 表示任务本身炸了（看 `error`），
  编译失败是 `succeeded` + `result.success: false`。
- `file` 是相对工程根的 POSIX 路径；链接器报不出位置时只有 `message`。
- 已有构建在跑时，再发一次 `POST /api/build` 返回的是同一个 `jobId`——两次编译会往同一个
  build 目录里写。

**同步模式**（简单脚本、CI 用）：请求体带 `{"wait": true}`，连接会挂到编译结束，
一次拿到 `{ success, message, diagnostics }`。

首次编译要转换全部资源并重编全部文件，可能需要几分钟；之后是增量编译。

**按需调用，不要每改一次都跑。** 它跑的是真实构建，不是静态检查。日常循环用
`/api/validate-hml`（毫秒级）把所有 HML 层面的问题清掉；只有改动会影响编译产物时才调
`/api/build`（生成代码的依赖、`user/` 下的回调签名、资源格式），以及交付前跑一次。
纯布局、文案、配色改动不需要编译。

另外这个端点会「失败」而不是「弹窗」：多工作区且没有打开任何 HML 时，它直接返回
`data.message` 说明项目根目录有歧义，不会挂一个 QuickPick 等用户选。

---

### 7. POST /api/simulation/run

运行 GUI 仿真。

**请求**：
```bash
curl -X POST http://localhost:38912/api/simulation/run
```

**响应**：
```json
{
  "success": true,
  "command": "honeygui.simulation",
  "data": {
    "message": "Simulation started"
  }
}
```

---

### 8. POST /api/simulation/stop

停止运行中的仿真。

**请求**：
```bash
curl -X POST http://localhost:38912/api/simulation/stop
```

**响应**：
```json
{
  "success": true,
  "command": "honeygui.simulation.stop",
  "data": {
    "message": "Simulation stopped"
  }
}
```

---

### 9. GET /api/selection

读用户**此刻**在设计器里选中的东西。这是「把这个往上移 4 像素」这类请求的入口：不用截图、
不用报控件 id，直接读选区。

```bash
curl http://localhost:38912/api/selection
```

**响应（单选）**：
```json
{
  "success": true,
  "data": {
    "source": "vscode",
    "project": { "root": "D:/proj", "name": "watch" },
    "file": { "path": "D:/proj/ui/main.hml", "relativePath": "ui/main.hml" },
    "page": { "viewId": "view_main", "entry": true },
    "selection": {
      "ids": ["ring_hr"],
      "components": [
        {
          "id": "ring_hr",
          "name": "心率圆环",
          "type": "hg_arc",
          "parent": "card_ring",
          "position": { "x": 12, "y": 40, "width": 92, "height": 92 }
        }
      ]
    },
    "dirty": true,
    "revision": 42,
    "capturedAt": 1796614000000
  }
}
```

- **数据取自画布内存态**：不读磁盘、不触发保存。用户刚拖动还没落盘的新坐标就在里面，
  这时 `dirty` 为 `true`（说明磁盘上的 HML 与画布不一致）。
- 空选区返回 `"ids": [], "components": []`，页面退回当前文件的入口 view。
- 多选时 `ids` 按选中顺序排列，`page` 取第一个控件所在的页面。
- 没有打开设计器时返回 `503` + `NO_ACTIVE_DESIGNER`；webview 还没加载完是 `503` +
  `DESIGNER_NOT_READY`；超时是 `504` + `SELECTION_TIMEOUT`。**任何一种都不会回退到
  上一次读到的选区。**

---

### 10. GET /api/component

给一个控件 id，回答「该改哪儿」：HML 节点（文件、行号、原文）、引用的图片和字体、
HML 里绑定的事件，以及每个回调在工程源码里的位置。

```bash
curl "http://localhost:38912/api/component?id=btn_play"
curl "http://localhost:38912/api/component?id=btn_play&file=ui/main.hml"
```

`file` 省略时用当前活动设计器打开的文件。

**响应（节选）**：
```json
{
  "success": true,
  "data": {
    "component": { "id": "btn_play", "type": "hg_circle", "parent": "win_ui", "position": { "x": 175, "y": 434, "width": 60, "height": 60 } },
    "hml": { "file": "ui/main.hml", "line": 48, "snippet": "<hg_circle id=\"btn_play\" ...>", "unsavedChanges": false },
    "assets": [],
    "events": [ { "type": "onClick", "actions": [ { "type": "callFunction", "functionName": "on_btn_play_click" } ], "callbacks": ["on_btn_play_click"] } ],
    "callbacks": [
      {
        "name": "on_btn_play_click",
        "confirmed": true,
        "definition": { "file": "src/user/main_user.c", "line": 202 },
        "occurrences": [
          { "file": "src/callbacks/main_callbacks.c", "line": 23, "kind": "reference" },
          { "file": "src/generated/auto_generated_bindings.c", "line": 8, "kind": "weak-stub" },
          { "file": "src/user/main_user.c", "line": 202, "kind": "definition" },
          { "file": "src/user/main_user.h", "line": 47, "kind": "declaration" }
        ]
      }
    ],
    "eventsUnbound": false,
    "notes": []
  }
}
```

读法（这几条别走偏）：

- **`confirmed` 为 true 才带 `definition`**，意思是全工程只有唯一一处真正的实现。
  `false` 时只有 `occurrences` 候选，得让用户确认，**不要自己挑一个**。
- **`weak-stub` 不是用户代码**：`src/generated/` 下带 `// TODO: Implement` 的弱符号只是
  用户没实现时的兜底，改它等于改生成产物。
- **`eventsUnbound: true` 不等于「用户代码没控制这个控件」**。C 代码完全可以按 id 直接操作
  控件，静态扫描看不出这种关系；只能报告「HML 里没有绑定」，让用户判断。
- `hml.unsavedChanges` 为 true 表示设计器里还有没保存的改动，磁盘内容可能与画布不一致。
- 找不到控件返回 404 + `COMPONENT_NOT_FOUND`（刚加的控件要先保存）；没给 `file` 且没有活动
  设计器返回 400 + `NO_ACTIVE_DESIGNER`。

---

### 11. POST /api/svg-to-image

把 SVG 字符串栅格化为 PNG，写入项目 `assets/`，返回供 HML 引用的路径。
图标取材完整流程见 `references/icon-sourcing.md`：从 Iconify 检索现成矢量图 → 清洗 → 交本端点栅格化。

**请求**：
```bash
curl.exe -X POST http://localhost:38912/api/svg-to-image \
  -H "Content-Type: application/json" \
  -d '{"svg":"<svg viewBox=\"0 0 24 24\" xmlns=\"http://www.w3.org/2000/svg\"><path fill=\"#2563EB\" d=\"...\"/></svg>","name":"icon_bt","width":96}'
```

**参数**：

| 参数 | 类型 | 必需 | 说明 |
|------|------|------|------|
| `svg` | string | 是 | SVG 字符串（已清洗：颜色确定、无外部/网络引用）|
| `name` | string | 是 | 资源名，仅 `[a-zA-Z0-9_-]`，不含扩展名与路径 |
| `width` | number | 是 | 输出 PNG 像素宽度 |
| `height` | number | 否 | 省略则按 SVG viewBox 比例 |
| `overwrite` | boolean | 否 | 默认 `false`；同名已存在返回 409 |

**响应**：
```json
{
  "success": true,
  "data": {
    "assetPath": "assets/icon_bt.png",
    "absolutePath": "...",
    "width": 96,
    "height": 96,
    "bytes": 4400,
    "loadedFonts": ["NotoSansSC-Medium"]
  }
}
```

- 产物到 PNG 即止；PNG → `.bin` 由仿真/构建期自动处理。
- `loadedFonts` 为兼容字段（列出自动注入的 `assets/*.ttf`）；图标取材用矢量图标、不涉及 `<text>`，通常可忽略。

---

## 全部端点一览

| 端点 | 用途 | 需要UI |
|------|------|--------|
| `GET /health` | 健康检查 | 否 |
| `GET /api/version` | 版本信息 | 否 |
| `GET /api/commands` | 列出所有可用命令 | 否 |
| `POST /api/new-project` | 创建新项目 | 是（弹出对话框）|
| `POST /api/open-project` | 打开项目 | 是（弹出对话框）|
| `POST /api/create-hml` | 创建新 HML 文件 | 否 |
| `POST /api/open-designer` | 在设计器中打开 HML | 否（需 filePath）|
| `POST /api/open-text-editor` | 在文本编辑器中打开 HML | 否（需 filePath）|
| `POST /api/codegen` | 生成 C 代码 | 否 |
| `GET /api/diagnostics` | 最近一次自动校验的全工程结果 | 否 |
| `POST /api/build` | 只编译不运行，起后台任务并返回 jobId | 否 |
| `GET /api/build/status` | 查后台构建状态与结构化诊断 | 否 |
| `POST /api/simulation/run` | 运行仿真 | 否 |
| `POST /api/simulation/debug` | 调试仿真 | 否 |
| `POST /api/simulation/stop` | 停止仿真 | 否 |
| `POST /api/tools` | 打开资源转换工具 | 是（弹出面板）|
| `POST /api/map-tools` | 打开地图工具 | 是（弹出面板）|
| `POST /api/environment/refresh` | 刷新环境检查 | 否 |
| `POST /api/validate-hml` | 验证 HML | 否 |
| `GET /api/selection` | 读当前设计器的实时选区 | 否（需打开设计器）|
| `GET /api/component` | 定位控件：HML 节点、资源、事件、回调位置 | 否 |
| `POST /api/svg-to-image` | SVG 栅格化为 PNG 写入 assets/ | 否（需打开项目）|

---

## MCP 转发

扩展安装目录下带一个零依赖的 MCP 转发层 `honeydesigner-mcp`（`scripts/honeydesigner-mcp.js`）。
它只把上面的 HTTP 端点包成工具，不复制任何业务逻辑——端点能做什么，工具就能做什么。

**不用手配**：在 VS Code 里打开工程时，扩展会在工程根目录的 `.mcp.json` 里写好
`honeydesigner-mcp` 一项，指向当前插件版本的脚本；插件升级后再打开工程，路径自动改到新版本。
用户只需在 AI 工具里**批准一次**（Claude Code 首次启动时询问，或 `/mcp` 里启用）。

- 只写 `honeydesigner-mcp` 这一项：`.mcp.json` 里用户自己的其它服务器原样保留；用户把这一项
  改成别的命令或脚本后，扩展不再改它；文件不是合法 JSON 时不动。
- 受 `project.json` 的 `aiAssets` 开关控制，设为 `false` 时只摘掉这一项。
- `.mcp.json` 里是本机绝对路径，和 `.claude/skills/` 一样，是否纳入版本控制由用户决定。

非 Claude Code 的客户端（Codex、Cursor 等）用同样的内容配置：

```json
{
  "mcpServers": {
    "honeydesigner-mcp": {
      "command": "node",
      "args": ["<扩展安装目录>/scripts/honeydesigner-mcp.js"]
    }
  }
}
```

**只用网页版、没装插件**：用 npm 包 `@realmcu/honeydesigner` 的 `mcp` 子命令（同一份脚本），需要 Node.js 18+：

```json
{
  "mcpServers": {
    "honeydesigner-mcp": {
      "command": "npx",
      "args": ["-y", "@realmcu/honeydesigner", "mcp"]
    }
  }
}
```

`@latest` 让 AI 工具每次启动 MCP 时取最新版本；断网时这种写法起不来，装了插件的用户用上面
指向本地脚本的写法，完全离线。

提供的 9 个工具：

| 工具 | 对应端点 | 说明 |
|------|----------|------|
| `get_current_selection` | `GET /api/selection`（没有则退到浏览器版会话桥） | 读用户此刻选中的控件；只读，不落盘 |
| `get_component_info` | `GET /api/component` | 控件 id → HML 节点 / 资源 / 事件 / 回调实现位置；只有 VS Code 版支持 |
| `validate_hml` | `POST /api/validate-hml` | 参数 `filePath` 或 `hmlContent` |
| `get_diagnostics` | `GET /api/diagnostics` | 一次取全工程的最近校验结果，可选 `file` |
| `generate_code` | `POST /api/codegen` | 由 HML 生成 C |
| `build` | `POST /api/build` | 起后台构建，内部最多等 120 秒（`waitSeconds` 可调） |
| `build_status` | `GET /api/build/status` | 按 jobId 收结果；不带 id 取最近一个 |
| `run_simulation` | `POST /api/simulation/run` | 编译并启动仿真器 |
| `stop_simulation` | `POST /api/simulation/stop` | 停止仿真器 |

`build` 超时未完成时会把 `jobId` 交回，再调 `build_status` 收结果——不会让工具调用等到超时、
丢掉已经跑完的结果。

前置条件：VS Code 里扩展正在运行。端口用环境变量 `HONEYGUI_API_PORT` 覆盖（默认 38912）。
连不上时工具会返回一条明确的错误文本，不会静默失败。

### 浏览器版：会话桥

网页版是纯静态站点，没有服务端可以监听端口。要让本机的外部 AI 读到**网页里**的设计会话，
连接方向反过来：本机起一个会话桥（默认 `127.0.0.1:38913`），页面主动连上去。

**会话桥由 MCP 自带**：AI 工具启动 `honeydesigner-mcp` 时，桥随之启动，不用另开终端。

连接流程：

1. 用户问 AI「现在选中了什么」。网页还没连时，`get_current_selection` 返回 `NOT_CONNECTED`，
   结果里带 `pairingCode`（6 位）和要转告用户的话。**把配对码原样告诉用户**。
2. 用户在网页版顶栏点「连接到外部 AI」，输入配对码。
3. 之后再调 `get_current_selection` 就能读到那个标签页的选区（`source: "web"`）。

- **连接必须是用户显式发起的**：配对码只能从本机读到（`/pairing` 与 `/selection` 一律拒绝
  带 `Origin` 的请求，并校验 `Host`），任意网页拿不到码、连不进来，也读不到选区。
- 配对码在 MCP 进程存活期间有效；AI 工具重启后会换一个新码，页面需要重新连接。
- 同时开着多个 AI 会话时，第一个占到端口的 MCP 当桥，其他的直接问它，拿到的是同一个配对码。
- 同一时刻只读**已连接**的会话；两个标签页都连着时返回 `AMBIGUOUS_SESSION`，要求先断开一个。
- 断开、关闭标签页或关掉 AI 工具之后返回 `NOT_CONNECTED`，不会回退到旧数据。
- 端口用 `HONEYGUI_BRIDGE_PORT` 覆盖（默认 38913）；页面上可写成「配对码:端口」，如 `123456:38914`。
- 页面由 https 托管时，浏览器可能按 Private Network Access 规则拦截到 `127.0.0.1` 的请求；
  换成用 `file://` 或本机静态服务打开离线站点即可。
- 调试时也可以单独运行 `node scripts/honeydesigner-bridge.js`，配对码打印在终端。

---

## 错误处理

### 通用错误格式

```json
{
  "success": false,
  "error": {
    "code": "ERROR_CODE",
    "message": "Error description"
  }
}
```

### 常见错误码

| 错误码 | HTTP 状态码 | 说明 |
|--------|-------------|------|
| `INVALID_PARAMETER` | 400 | 缺少必需参数或参数格式错误 |
| `ASSET_EXISTS` | 409 | 同名资源已存在（`svg-to-image` 默认防覆盖）；加 `"overwrite":true` 可强制替换 |
| `FILE_NOT_FOUND` | 404 | 文件路径不存在 |
| `NOT_FOUND` | 404 | 端点不存在 |
| `VALIDATION_ERROR` | 500 | 验证服务内部错误 |
| `COMMAND_EXECUTION_ERROR` | 500 | VSCode 命令执行失败 |
| `INTERNAL_ERROR` | 500 | 服务器内部错误 |
| `NO_ACTIVE_DESIGNER` | 500/503 | 没打开任何 HoneyDesigner 编辑器（选区 / 定位接口）|
| `COMPONENT_NOT_FOUND` | 404 | 该 HML 里没有这个控件 id；刚加的要先保存 |
| `NO_PROJECT` | 400 | 文件上找不到 project.json，无法定位工程根 |
| `DESIGNER_NOT_READY` | 503 | 编辑器开着但 webview 还在加载（选区接口）|
| `SELECTION_TIMEOUT` | 504 | webview 没在超时内回快照（选区接口）|
| `NOT_CONNECTED` | 503 | 浏览器版：页面没有把会话连给外部 AI |
| `AMBIGUOUS_SESSION` | 409 | 浏览器版：多个标签页连着，无法确定读哪个 |

---

## 使用示例

### AI 工作流：生成、验证、编译 HML

```bash
# 1. 检查服务是否运行
curl http://localhost:38912/health

# 2. 把 HML 写入项目文件（由 AI 用文件写入工具完成），例如 ui/main.hml

# 3. 按文件路径验证（比内联 hmlContent 省去 JSON 转义）
curl -X POST http://localhost:38912/api/validate-hml \
  -H "Content-Type: application/json" \
  -d '{"filePath":"ui/main.hml"}'

# 4. 修复 errors 后重新验证，直到 valid 为 true

# 5. 只编译，拿到结构化诊断（不弹仿真窗口）
curl -X POST http://localhost:38912/api/build

# 6. 编译通过后运行仿真看效果
curl -X POST http://localhost:38912/api/simulation/run
```

第 3 步和第 5 步是自检的两道闸：HML 层面的问题不用等编译就能发现，编译层面的问题不用等人看终端。

---

## 注意事项

1. **Extension 必须运行**：所有 API 调用前应先检查 `/health` 端点
2. **工作区要求**：大多数命令（codegen、simulation 等）需要在 VSCode 中打开 HoneyGUI 项目工作区
3. **验证优先**：生成 HML 后应始终调用 `/api/validate-hml` 验证
4. **文件路径**：`filePath` 参数支持相对路径（相对于 VSCode 工作区根目录）和绝对路径
5. **错误处理**：始终检查 `success` 字段，并处理错误情况
