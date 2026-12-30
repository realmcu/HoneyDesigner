# 能力清单（能做什么 / 不能做什么）

动手设计前先读这一页：它列出设计器和两种引擎**能实现**的效果，以及**做不到**的。用户的需求
超出清单时，直接说明做不到并给出清单内的替代方案，不要硬写不存在的组件或属性。
细节（属性名、默认值、取值范围）以 `HML-Spec.md` 为准，本页只做索引，标出对应章节。

> 维护约定：新增或修改功能时同步更新本页（和两份 HML 规范一起改）。

## 先确定引擎

项目引擎决定哪些组件可用，看 `project.json` 的 `targetEngine`。
下表里 **HG** = HoneyGUI，**LV** = LVGL；✅ 可用，❌ 不可用（不要写）。

## 组件

| 类别 | 组件 | HG | LV | 适合做什么 |
|------|------|----|----|-----------|
| 容器 | `hg_view` | ✅ | ✅ | 一个页面；多页面靠它切换。**view 不能嵌套 view** |
| | `hg_window` | ✅ | ✅ | 页内分组、卡片、弹层；`enableBlur` 背景模糊（仅 HG） |
| | `hg_list` + `hg_list_item` | ✅ | ✅ | 可滚动列表；8 种样式：经典、圆弧、缩放、卡片、渐隐、扇形、螺旋、卷页（`style`），支持循环、惯性、自动对齐、滚动条 |
| | `hg_menu_cellular` | ✅ | ❌ | 蜂窝式应用菜单（手表 app 网格） |
| 基础 | `hg_label` | ✅ | ✅ | 文字；滚动字幕、渐变色、换行、点阵/矢量字体 |
| | `hg_time_label` | ✅ | ✅ | 实时时钟文字（`HH:mm:ss` 等格式） |
| | `hg_timer_label` | ✅ | ✅ | 秒表 / 倒计时 |
| | `hg_button` | ✅ | ✅ | 图片按钮；普通 / 开关两态 |
| | `hg_image` | ✅ | ✅ | 位图；可旋转、缩放、混合模式 |
| 图形 | `hg_rect` / `hg_circle` | ✅ | ✅ | 色块、圆角卡片、圆点；渐变；发光和阴影（仅 HG）；可当两态按钮或透明度按钮用 |
| | `hg_arc` | ✅ | ✅ | 圆弧、活动圆环 |
| | `hg_progress` | ✅ | ❌ | 进度条和仪表：线性、分段、圆弧、分段圆弧、仪表盘、点阵圆弧、加载转圈、加载滑块 |
| | `hg_svg` | ✅ | ✅ | 矢量图标 |
| | `hg_qbcode` | ✅ | ✅ | 二维码 / 条形码 |
| | `hg_glass` | ✅ | ❌ | 玻璃折射 / 扭曲效果 |
| | `hg_particle` | ✅ | ❌ | 粒子特效 |
| 媒体 | `hg_gif` | ✅ | ✅ | GIF 动图 |
| | `hg_lottie` | ✅ | ✅ | Lottie 动画 |
| | `hg_video` | ✅ | ❌ | 本地视频 |
| | `hg_streaming` | ✅ | ❌ | 视频流（jpeg / msv1 / raw / h264） |
| | `hg_3d` | ✅ | ❌ | 3D 模型（可设相机、视角）；内置立方体/平面/球体/圆柱/圆锥图元，支持点光照与材质预设 |
| 输入 | `hg_input` `hg_checkbox` `hg_radio` `hg_switch` `hg_slider` `hg_progressbar` | ❌ | ✅ | 表单输入，**只有 LVGL 有**；HG 上要用图片按钮或 `hg_rect` 两态按钮模拟 |

**不存在、不要写**：`hg_canvas`（两种引擎都没实现）、`hg_container`、`hg_grid`、`hg_tab`、`hg_dialog`。
要做网格就在 `hg_view` / `hg_window` 里按坐标摆；标签页就用多个 `hg_view` 加滑动切换。
→ 组件矩阵和嵌套规则见 spec §5，各组件属性见 §6–§10。

## 交互：事件 → 动作

- 所有组件都能响应：`onClick`、`onLongPress`、`onKeyShortPress`、`onKeyLongPress`（按键名：Home、Back、Menu、Power）、`onMessage`。
- `hg_view`、`hg_window`、`hg_button`、`hg_image` 还能响应 `onTouchDown`、`onTouchUp`。
- `hg_view`、`hg_list` 支持滑动：`onSwipeLeft/Right/Up/Down`，以及边缘快滑 `on…Quick`。
- 只有 `hg_view` 有生命周期事件 `onShow` / `onHide`。
- 输入控件（仅 LV）有状态事件：开关、复选框、单选框用 `onCheckedChange`；滑条、进度条、输入框用 `onValueChange`。
- 动作只有四种：
  - `switchView`：切换页面，带切换动画
  - `sendMessage`：广播消息
  - `callFunction`：调用用户写的 C 函数
  - `controlTimer`：启停某个组件的定时器动画
- **没有**条件判断、变量、数据绑定和表达式。需要逻辑时用 `callFunction`，把实现交给用户的 C 代码。

→ spec §11

## 动效

| 能力 | 怎么写 | 引擎 |
|------|--------|------|
| 页面切换动画 | `switchView` 的 `switchInStyle` / `switchOutStyle`：平移、缩放、渐隐、弹入等 | HG / LV |
| 设计器转场 | `SWITCH_IN_DEPTH_ZOOM`（纵深缩放）、`SWITCH_IN_SHEET_UP`（底部弹出）、`SWITCH_IN_CIRCLE_REVEAL`（圆形展开）；新页子元素依次弹簧入场 | HG 完整；LV 退化为普通淡入或覆盖 |
| 共享元素 | 两个页面中各放一个组件，设相同的 `sharedTag`，切页时它从旧位置飞到新位置（只配合上面三种设计器转场） | HG |
| 页面入场动画 | `hg_view` 设 `entranceAnim`：从四边、中心、上升、弹出、旋入、逐行掉落；可调时长、间隔、弹性 | HG / LV。HG：列表整体一张卡片，3D 和圆弧组不动，最多 16 张卡片；LV：列表逐项弹入 |
| 按压反馈 | 组件设 `pressEffect="pop"`（应用网格，放大并淡出）或 `"press"`（卡片下沉）。容器不能设 | HG / LV |
| 定时器动画 | `timers`：尺寸、位置、透明度、旋转、缩放、换图、序列帧、显隐、前景色和背景色、切页；**只有线性插值** | HG / LV |

→ spec §12、§13、`hg_view` 属性表（§6.1）

## 样式与资源

- **共享样式**：在工程根目录的 `styles.json` 里定义样式，组件用 `styleName` 引用。可以共享颜色、字体、边框、圆角、透明度、渐变、发光和阴影，也可以共享**宽高**，适合一排尺寸相同的卡片。坐标、文案、图片和事件不能放进样式。组件标签上自己写的属性优先于样式。→ spec §4「Shared styles」
- **渐变**：线性或径向，多色标，可用于 `hg_rect`、`hg_circle`、`hg_label`。
- **字体**：`hg_label` 系列必须指定 `assets/` 下的字体文件。点阵字体可选 1/2/4/8 bit 渲染，也可用矢量字体。动态文字（数字、日期）用 `characterSets` 声明字符集。→ SKILL.md「字体处理」
- **多语言**：`hg_label` 设 `i18nKey`，文案放在 `i18n/strings.json`。每次编译只出一种语言，**不支持运行时切换语言**，也不支持占位符插值。→ `i18n.md`
- **图标**：先找工程里已有的；确实没有，再按 `icon-sourcing.md` 获取并栅格化。

## 做不到的（直接告诉用户）

- 运行时数据绑定、表达式、条件显示：交给 C 回调实现
- 非线性缓动的定时器动画（弹簧效果只在入场动画和转场里有）
- 运行时切换语言、文案占位符
- 自定义组件 / 组件模板复用：目前只能复用样式
- 自由绘图画布（`hg_canvas`）
- HG 上的表单控件；LV 上的视频、3D、玻璃、粒子、蜂窝菜单、`hg_progress`、发光和阴影

## 再往下读

- 版式套路（仪表盘、设置列表、播放控制、网格菜单、圆环、秒表、多页滑动、表单）→ `layout-patterns.md`
- 嵌入式 UI 设计原则 → `design-principles.md`
- 高频错误 → `common-mistakes.md`
