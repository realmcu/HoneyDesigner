# HML 常见错误

生成 HML 时最常出现、且会导致验证失败或仿真失败的写法。完整规则以 `hml-spec.md` 为准。

## 方言

| 错误 | 正确 |
| --- | --- |
| `w="120" h="48"` | `width="120" height="48"` |
| `textAlign="center"` | `hAlign="CENTER"`（`LEFT` / `CENTER` / `RIGHT`），垂直用 `vAlign`（`TOP` / `MID` / `BOTTOM`） |
| `<project><resolution>454x454</resolution></project>` | `<project name="App" resolution="454x454" pixelMode="RGB565" />` |
| `<hg_button onClick="go" />` | `<events><event type="onClick"><action type="switchView" target="view_x" /></event></events>`；内联 `on*` 属性会被保留，但不生成代码 |
| `color="red"` | `color="#FF0000"`，或带透明度的 `#RRGGBBAA` |

## 资源路径

图像与字体是两种不同的写法：

```xml
<!-- 图像：assets/ + 源文件（png/jpg/gif/svg...），不写 .bin -->
<hg_image id="img_icon" x="20" y="20" width="96" height="96" src="assets/icon.png" />

<!-- 字体：/ + assets 内的路径 -->
<hg_label id="lbl_title" x="20" y="130" width="200" height="40" text="Hi"
          fontFile="/NotoSansSC-Medium.ttf" />
```

- 错误的图像路径：`/icon.bin`、`icon.png`、`/icon.png`。
- 错误的字体路径：`NotoSansSC-Medium.ttf`、`assets/NotoSansSC-Medium.ttf`。
- 引用的文件必须真实存在于 `assets/`；验证器只查格式，不查文件是否存在。
- 项目声明了 `resourceGroups` 时，`assets/<组名>/x.png` 是正确写法，不要改回 `assets/x.png`。

## 组件与引擎

- 只用 `hml-spec.md` §5 矩阵中当前引擎为 ✅ 的组件。
  - HoneyGUI 上不可用：`hg_input`、`hg_checkbox`、`hg_radio`、`hg_switch`、`hg_slider`、`hg_progressbar`、`hg_canvas`。
  - LVGL 上不可用：`hg_menu_cellular`、`hg_progress`、`hg_glass`、`hg_particle`、`hg_video`、`hg_streaming`、`hg_3d`、`hg_canvas`。
- `hg_container`、`hg_grid`、`hg_tab` 不存在。网格用 `hg_view` / `hg_window` 内按坐标摆放，滚动列表用 `hg_list`。
- HoneyGUI 上的替代：
  - 开关用 toggle 模式的 `hg_button`，或 `buttonMode="dual-state"` 的 `hg_rect` / `hg_image`；
  - 进度用 `hg_progress`；
  - 数值调节用 加/减 按钮配数值 label。

## 结构

- `hg_view` 不能嵌套 `hg_view`。多页面用 `<view>` 下的平级 `hg_view`；页内分组、卡片、可点击区域用 `hg_window`。

```xml
<!-- 错误：用 hg_view 包裹"图标 + 文字"的可点击项 -->
<hg_view id="view_menu" entry="true" x="0" y="0" width="454" height="454">
  <hg_view id="tile_music" x="277" y="100" width="120" height="120">...</hg_view>
</hg_view>

<!-- 正确：用 hg_window，事件挂在 window 上 -->
<hg_view id="view_menu" entry="true" x="0" y="0" width="454" height="454">
  <hg_window id="tile_music" x="277" y="100" width="120" height="120">
    <events>
      <event type="onClick"><action type="switchView" target="view_music" /></event>
    </events>
    <hg_image id="ic_music" x="35" y="20" width="50" height="50" src="assets/icon_music.png" />
    <hg_label id="lbl_music" x="0" y="80" width="120" height="25" text="Music" fontSize="16"
              hAlign="CENTER" fontFile="/NotoSansSC-Medium.ttf" />
  </hg_window>
</hg_view>
```

- 非容器组件（`hg_label`、`hg_image`、`hg_button` 等）不能包含子组件，也不能直接放在 `<view>` 下。
  `<events>` 不算子组件，可以放在任何组件里。
- 整个项目只能有一个 `hg_view entry="true"`。
- id 是小写 C 标识符（`a-z0-9_`，字母开头）且全局唯一；`hg_view` 必须显式给 id。

## 按钮

`hg_button` 是图片按钮：没有 `text`、`src`，不能嵌子组件。

```xml
<!-- 普通按钮：按下显示 imageOn，松开调用 clickCallback；也可挂 events -->
<hg_button id="btn_ok" x="100" y="200" width="120" height="48"
           imageOn="assets/btn_ok_pressed.png" imageOff="assets/btn_ok.png"
           clickCallback="on_btn_ok_click" />

<!-- toggle 按钮 -->
<hg_button id="btn_power" x="100" y="200" width="80" height="80"
           toggleMode="true" initialState="off"
           imageOn="assets/power_on.png" imageOff="assets/power_off.png"
           onCallback="power_on" offCallback="power_off" />
```

文字按钮用 `hg_window` 或 `hg_rect` 作底，`hg_label` 写字，事件挂在底层组件上。

## 字体

- `hg_label`、`hg_time_label`、`hg_timer_label` 必须有 `fontFile`，且文件在 `assets/` 中。
- 默认字体是扩展放入的 `NotoSansSC-Medium.ttf`。不要引用项目里不存在的字体（如 `NotoSansSC-Regular.ttf`），
  也不要从扩展安装目录或系统目录复制字体；assets 没有字体时请用户添加。

## C 回调

`clickCallback`、`onCallback`、`offCallback`、`callFunction` 引用的函数要在 `src/user/<HML 文件名>_user.c` 中实现，
签名是 `void fn(void *obj, gui_event_t *e)`，否则仿真链接失败。

## XML

- 特殊字符要转义：`&` → `&amp;`，`<` → `&lt;`，`"` → `&quot;`。
- 属性值必须加引号，标签必须闭合。

## 验证

`validate-hml` 按 `filePath` 调用时，除结构外还会检查组件是否适用当前引擎、引用的图片和字体文件
是否存在、文本组件有没有 `fontFile`。只传 `hmlContent` 时这三项没有工程上下文，不会执行。

无论哪种调用方式，都会做属性名拼写检查和布局检查（可点区域过小、可点内容出屏或被完全遮挡）。
这些是警告：布局问题需要判断是不是有意的，不拦交付。

两个查不出来的坑，靠自查：

- `w=` / `h=` 不是合法属性。尺寸只有 `width` / `height`，写成 `w`/`h` 会被静默忽略并退回默认的
  100×40。校验器会对此报警告，但别指望它兜住所有简写。
- `onClick="函数名"` 这类属性会被解析器整体丢弃。事件只能写在 `<events>` 子节点里。
