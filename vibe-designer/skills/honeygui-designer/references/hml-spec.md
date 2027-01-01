# HML (HoneyGUI Markup Language) Specification

> Version: 2.0 | Last Updated: 2026-06-15

HML is an XML-based markup language used by HoneyGUI Design to describe embedded GUI layouts. This document serves as the authoritative reference for AI agents generating HML files.

HML is **one language with two code-generation backends (engines)**: `honeygui` and `lvgl`.
Each project locks exactly one engine via `project.json` → `targetEngine`. A component may be
available on both engines, only one, or neither. **Only use components marked available (✓) for
the current project's engine.** Components marked "暂不支持，勿用" / "unsupported"
must NOT be used for that engine.

## Engine Support Model (READ FIRST)

Every component section is tagged with its per-engine status, in two synchronized forms:

1. A human-readable line right under the heading, e.g. `引擎: ✓HoneyGUI ✓LVGL`.
2. A machine-parsable HTML comment on the next line, e.g. `<!-- engine: honeygui=ready lvgl=ready -->`.

> Keep the HTML-comment form machine-parsable: `<!-- engine: honeygui=<status> lvgl=<status> -->`,
> where `<status>` ∈ `ready` | `unsupported`. Do not free-text it.

| Status | Meaning | Usable? |
|--------|---------|---------|
| `ready` | Fully implemented for this engine | ✅ Yes |
| `unsupported` | Not available on this engine at all | ❌ No — do not use |

Human-label shorthand used in headings:

| Heading label | Equivalent statuses |
|---------------|---------------------|
| `引擎: ✓HoneyGUI ✓LVGL` | honeygui=ready, lvgl=ready |
| `引擎: 仅HoneyGUI` | honeygui=ready, lvgl=unsupported |
| `引擎: 仅HoneyGUI（LVGL 暂未实现）` | honeygui=ready, lvgl=unsupported |
| `引擎: 仅LVGL` | honeygui=unsupported, lvgl=ready |
| `引擎: 暂不支持，勿用` | honeygui=unsupported, lvgl=unsupported |

> For maintainers: the matrix is derived from the two codegen registries
> (`src/codegen/honeygui/components/index.ts`, `src/codegen/lvgl/components/index.ts`) and
> `ComponentLibrary.tsx`'s `engineSupport`; when they disagree, `engineSupport` wins.
> For HML authors this document is the reference: when an example elsewhere differs from a rule
> here, follow this document.


## Key rules

### Views

- `hg_view` cannot contain another `hg_view`. Pages are sibling `hg_view` elements under `<view>`;
  use `hg_window` for groups, cards and clickable regions inside a page.
- `hg_view` x/y only position the page on the designer canvas; generated code ignores them.
  Tile pages along the swipe direction so they do not overlap on the canvas, for example
  a step of `round(screen size × 1.2)`: `x = 0, 545, 1090, …` on a 454×454 screen.

### Fonts

- `hg_label`, `hg_time_label` and `hg_timer_label` need a `fontFile`, and the file must exist in `assets/`.
- When a project is set up and `assets/` has no font, the extension adds `NotoSansSC-Medium.ttf`
  (Simplified Chinese, covers CJK, Latin and digits), so `/NotoSansSC-Medium.ttf` is normally available.
- `fontFile` points to the ttf source; `.bin` is a build-time product, not a font source.
- If you still find no font in `assets/`, ask the user to add one in the designer. Do not copy fonts
  from the extension install directory or the OS.
- Bitmap fonts only contain the glyphs that are collected at build time: the `text` of every label
  using that font, plus its `characterSets`. Text that changes at run time (clock, timer, sensor
  values set from C) needs `characterSets`, a JSON array in a single-quoted attribute, e.g.
  `characterSets='[{"type":"string","value":"0123456789:- "}]'` (`type` is `string` / `range`
  such as `"0x20-0x7E"` / `file` / `codepage`). The designer adds the digit set above to
  `hg_time_label` and `hg_timer_label` it creates; add it yourself when writing HML by hand.

### File path convention (two kinds — do not mix them up)
- image-like paths (`src` / `imageOn` / `imageOff`): MUST start with `assets/`, e.g. `assets/icon.png`.
  This matches what the designer produces; both canvas preview and codegen expect this form.
  Wrong: `/icon.bin`, `icon.png`.
- font path (`fontFile`): MUST start with `/` (path relative to the assets folder), e.g. `/NotoSansSC-Medium.ttf`.
  Wrong: `NotoSansSC-Medium.ttf`, `assets/x.ttf`.
- For images, reference the source file (`.png` / `.gif` / ...); `.bin` is produced at build time — never reference `.bin`.
- **Resource groups**: a project may declare `resourceGroups` in `project.json`, each being a
  subdirectory under `assets/` (e.g. `ota`). Paths into such a group are valid and must be kept
  as-is: `assets/ota/bg.png`. This is NOT a mistake — do not "fix" it back to `assets/bg.png`.
  A project with resource groups converts ONLY the group directories; files directly under
  `assets/` are ignored, so new assets belong inside a group directory.

### User C functions

- Functions named by `clickCallback`, `onCallback`, `offCallback` and `callFunction` are called
  through `extern` declarations; their bodies must exist or the simulation fails to link.
- Write them in `src/user/<design>_user.c` (and declare them in `<design>_user.h` if other files need them):
  `void my_handler(void *obj, gui_event_t *e) { GUI_UNUSED(obj); GUI_UNUSED(e); }`
- `switchInFunctionName` / `switchOutFunctionName` use `void fn(gui_view_t *view)` instead (§6.1).
- Put your code in `src/user/`; append to existing user files, never overwrite them. Other C files are
  regenerated, except code inside `/* USER CODE BEGIN x */ … /* USER CODE END x */` regions of
  `src/callbacks/*_callbacks.c`, which is preserved (generated toggle handlers live there).
- `<design>` is the HML file name without `.hml` (`ui/main.hml` → `src/user/main_user.c`).

---

## Table of Contents

1. [Document Structure](#1-document-structure)
2. [Meta Section](#2-meta-section)
3. [View Section](#3-view-section)
4. [Common Attributes](#4-common-attributes)
5. [Component Taxonomy & Nesting Rules](#5-component-taxonomy--nesting-rules)
6. [Container Components](#6-container-components)
7. [Basic Controls](#7-basic-controls)
8. [Input Controls (LVGL only)](#8-input-controls-lvgl-only)
9. [Graphics Controls](#9-graphics-controls)
10. [Multimedia Controls](#10-multimedia-controls)
11. [Event System](#11-event-system)
12. [Timer & Animation System](#12-timer--animation-system)
13. [View Switch Animations](#13-view-switch-animations)
14. [Code Generation Mapping](#14-code-generation-mapping)
15. [Examples](#15-examples)

---




## 1. Document Structure

Every HML file is a UTF-8 encoded XML document with the following skeleton:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<hml>
    <meta>
        <!-- project metadata -->
    </meta>
    <view>
        <!-- component tree -->
    </view>
</hml>
```

### Rules

| Item | Requirement |
|------|-------------|
| Root element | `<hml>` — mandatory |
| Children | `<meta>` and `<view>` are mandatory, in that order; comments and unknown elements beside them are preserved verbatim |
| Encoding | UTF-8 |
| Tag prefix | All component tags must start with `hg_` or `custom_` |
| Round-trip fidelity | Comments, arbitrary `<meta>` children (including text elements such as `<title>` and unknown tags), unknown tags inside `<view>` and components, and `on*` handler attributes are written back unchanged; the designer does not interpret them |

### Tag Conventions

- **Leaf nodes** (no children, no events): use self-closing tags — `<hg_image id="img1" ... />`
- **Containers** or **nodes with events**: use open/close tags — `<hg_view ...>...</hg_view>`

---

## 2. Meta Section

The `<meta>` node holds project-level configuration:

```xml
<meta>
    <project name="MyApp" appId="com.example.myapp"
             resolution="454x454" minSdk="1.0" pixelMode="RGB565" />
    <author name="Developer" email="dev@example.com" />
</meta>
```

### `<project>` Attributes

| Attribute | Type | Description |
|-----------|------|-------------|
| `name` | string | Project name |
| `appId` | string | Application identifier |
| `resolution` | string | Screen resolution in `WxH` format (e.g. `454x454`, `480x272`) |
| `minSdk` | string | Minimum SDK version |
| `pixelMode` | string | Pixel format: `RGB565`, `ARGB8888`, etc. |

### `<author>` Attributes

| Attribute | Type | Description |
|-----------|------|-------------|
| `name` | string | Author name |
| `email` | string | Author email |

### Other `<meta>` children

`<meta>` children other than `<project>` and `<author>` — for example
`<title>My page</title>`, `<description>` or custom tags — are not interpreted by the
designer, but they are preserved together with their order and written back on save.
Comments inside `<meta>` are preserved as well.

---

## 3. View Section

The `<view>` node contains the UI component tree. Top-level children are typically `hg_view` containers representing different screens/pages.

```xml
<view>
    <hg_view id="view_home" x="0" y="0" width="454" height="454" entry="true">
        <hg_label id="lbl1" x="10" y="10" width="100" height="24" text="Hello" fontFile="/NotoSansSC-Medium.ttf" />
    </hg_view>
    <hg_view id="view_settings" x="545" y="0" width="454" height="454">
        <!-- another screen -->
    </hg_view>
</view>
```

Components within `<view>` are ordered by `zIndex` during serialization.

### XML the designer does not manage

The designer interprets components, `<events>` and the `project`/`author` children of
`<meta>`. Everything below is written back unchanged, so a single save in the designer
does not drop it:

| Content | Location |
|---------|----------|
| XML comments | Inside `<hml>`, `<meta>`, `<view>`, and any component's children |
| Unknown tags | Anything other than `hg_`/`custom_` components and structural tags (`events`/`event`/`action`) |
| Unknown attributes | Unknown component attributes are kept as data properties; `on*` attributes are kept as legacy event handlers |
| Meta children | See "Other `<meta>` children" above |

---

## 4. Common Attributes

All components support these base attributes:

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `id` | string | auto-generated | Globally unique component identifier |
| `name` | string | same as `id` | Display name (used in the designer UI) |
| `x` | int | 0 | X position relative to parent |
| `y` | int | 0 | Y position relative to parent |
| `width` | int | 100 | Width in pixels |
| `height` | int | 40 | Height in pixels |
| `visible` | boolean | true | Visibility flag |
| `enabled` | boolean | true | Interaction enabled flag |
| `locked` | boolean | false | Lock in designer (prevent dragging) |
| `zIndex` | int | 0 | Stacking order — higher values render on top |
| `showOverflow` | boolean | false | Show overflow content in designer |
| `styleName` | string | — | Reference a shared style id from the project-root `styles.json` (see below) |
| `pressEffect` | enum | — | Press feedback: `pop` (scale to 1.5 and fade to 60% while held, app grid) / `press` (sink to 0.96 while held, card buttons); omit for none. Applies to the component itself (image, shape, label …); not on `hg_view` / `hg_window` / `hg_list` containers, list entries are handled by the list |

> **ID naming convention**: Use lowercase with underscores, e.g. `btn_menu`, `lbl_time`, `img_bg`.

### Shared styles (`styleName` / `styles.json`)

The project root may contain `styles.json`, mapping a style id to a set of visual properties:

```json
{
  "version": 1,
  "styles": [
    { "id": "title_text", "name": "Title text", "props": { "fontSize": 32, "color": "#FFFFFF", "fontFile": "/NotoSansSC-Medium.ttf" } },
    { "id": "card_bg", "name": "Card background", "props": { "backgroundColor": "#22262B", "borderRadius": 12, "border": "1px solid #3A3F46" } }
  ]
}
```

Components reference a style by id:

```xml
<hg_label id="lbl_title" styleName="title_text" x="127" y="40" width="200" height="40" text="Hello"/>
<!-- fontFile comes from the style; the label still needs one after expansion -->
```

Resolution rules:

- Style properties are expanded into the component at parse time. **Attributes already on the tag win**, so a single component can still override locally; editing `styles.json` and re-parsing updates every component that references the style.
- Only whitelisted visual properties are allowed in a style: colors (`color`, `backgroundColor`, `fillColor`, `strokeColor`), text (`fontFile`, `fontSize`, `fontType`, `renderMode`, `fontWeight`, `hAlign`, `vAlign`, `letterSpacing`, `lineSpacing`, `wordWrap`, `wordBreak`), border and shape (`border`, `borderRadius`, `padding`, `margin`, `overflow`, `radius`, `startAngle`, `endAngle`, `strokeWidth`), `opacity`, gradients (`useGradient`, `gradientType`, `gradientDirection`, `gradientBox`, `gradientStops`), glow and shadow (`glowEnabled`, `glowColor`, `glowOpacity`, `glowBlur`, `shadowEnabled`, `shadowColor`, `shadowOpacity`, `shadowBlur`, `shadowSpread`, `shadowDirection`, `shadowDistance`). Position, size, file references, `text`, timers and events are not allowed: putting them in a style would move or rewrite every component that references it.
- When writing HML back, properties that still equal the style value are omitted, so a tag does not freeze a private copy of the style. Values the component changed are written and become overrides.
- A style is not bound to a component type; any component may reference it. Each component uses only the properties it supports and ignores the rest: for example glow/shadow take effect only on `hg_rect` / `hg_circle`, while `color` in the same style applies to labels and arcs.
- `color` is the primary colour: on `hg_rect` / `hg_circle` it is used as `fillColor`. If the style also sets `fillColor`, `fillColor` wins.
- If `styles.json` is missing or the id does not exist, `styleName` is kept as-is and the component renders from its own attributes. A broken styles file never blocks opening the project: invalid ids, duplicate ids and non-whitelisted properties are dropped.

---

## 5. Component Taxonomy & Nesting Rules

### All Component Types — Engine Matrix

Status legend: ✅ ready · ❌ unsupported (do not use).
**Source of truth = code** (see Engine Support Model above). This matrix is a snapshot of
commit `340bc18` (2026-06-15) regenerated from `engineSupport`.

| Category | Tag | HoneyGUI | LVGL |
|----------|-----|----------|------|
| **Containers** | `hg_view` | ✅ | ✅ |
| | `hg_window` | ✅ | ✅ |
| | `hg_list` | ✅ | ✅ |
| | `hg_list_item` | ✅ | ✅ |
| | `hg_menu_cellular` | ✅ | ❌ |
| **Basic** | `hg_button` | ✅ | ✅ |
| | `hg_label` | ✅ | ✅ |
| | `hg_time_label` | ✅ | ✅ |
| | `hg_timer_label` | ✅ | ✅ |
| | `hg_image` | ✅ | ✅ |
| **Input** (仅LVGL) | `hg_input` | ❌ | ✅ |
| | `hg_checkbox` | ❌ | ✅ |
| | `hg_radio` | ❌ | ✅ |
| | `hg_switch` | ❌ | ✅ |
| | `hg_slider` | ❌ | ✅ |
| | `hg_progressbar` | ❌ | ✅ |
| **Graphics** | `hg_arc` | ✅ | ✅ |
| | `hg_circle` | ✅ | ✅ |
| | `hg_rect` | ✅ | ✅ |
| | `hg_progress` | ✅ | ❌ |
| | `hg_svg` | ✅ | ✅ |
| | `hg_qbcode` | ✅ | ✅ |
| | `hg_glass` | ✅ | ❌ |
| | `hg_particle` | ✅ | ❌ |
| **Multimedia** | `hg_image` (见 Basic) | ✅ | ✅ |
| | `hg_gif` | ✅ | ✅ |
| | `hg_video` | ✅ | ❌ |
| | `hg_streaming` | ✅ | ❌ |
| | `hg_lottie` | ✅ | ✅ |
| | `hg_3d` | ✅ | ❌ |
| **Not implemented** | `hg_canvas` | ❌ | ❌ |

> **Do NOT exist (never use):** `hg_container`, `hg_grid`, `hg_tab` — not in either codegen
> registry. If you need layout, use `hg_view` / `hg_window` / `hg_list`.

> **Per-engine reminders:**
> - **HoneyGUI projects** must not use the ❌ input family (`hg_input`/`hg_checkbox`/`hg_radio`/
>   `hg_switch`/`hg_slider`/`hg_progressbar`) nor `hg_canvas` — they are unsupported on this engine.
> - **LVGL projects** must not use `hg_video`/`hg_3d` (unsupported) nor the ❌ HoneyGUI-only components
>   (`hg_glass`/`hg_particle`/`hg_streaming`) nor `hg_menu_cellular`.

### Nesting Rules (CRITICAL)

1. **Only containers** (`hg_view`, `hg_window`,  `hg_list`, `hg_list_item`) **can hold child components**.
2. **Non-container controls MUST be children of a container** — they cannot appear as direct children of `<view>`.
3. **Non-container controls CANNOT have child components**.
4. `hg_list` children should be `hg_list_item` elements.
5. `hg_list_item` can contain any non-container control.

### Valid Tree Example

```
<view>
  └─ hg_view (container)
       ├─ hg_label (leaf)
       ├─ hg_image (leaf)
       └─ hg_window (nested container)
            └─ hg_label (leaf)
```



---

## 6. Container Components

### 6.1 `hg_view` — View Container

引擎: ✓HoneyGUI ✓LVGL
<!-- engine: honeygui=ready lvgl=ready -->

The primary top-level container representing a full screen/page.

> **`id` is REQUIRED on `hg_view`** (unlike other components, where `id` is auto-generated).
> `switchView` actions and navigation edges reference a target view by its `id`; a view without a
> stable, explicit `id` cannot be reliably targeted for navigation and may break references if the
> id is later regenerated. Always assign a meaningful, stable `id` (e.g. `view_home`,
> `view_settings`) to every `hg_view`.

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `id` | string | **required** | Globally unique view identifier — referenced by `switchView` `target` and navigation edges. See note above. |
| `entry` | boolean | false | Entry view — the first screen shown on app launch. Exactly ONE view should have `entry="true"` |
| `backgroundColor` | color | #000000 | Background color |
| `borderRadius` | number | 20 | Border radius |
| `padding` | number | 12 | Padding |
| `overflow` | enum | auto | `auto` / `hidden` / `scroll` |
| `residentMemory` | boolean | — | Keep in memory when switching away |
| `animateStep` | number | height/10 | Animation step value |
| `entranceAnim` | enum | — | Page entrance animation: `fromBottom` / `fromTop` / `fromLeft` / `fromRight` (swing in from that edge with a tilt and a bounce), `fromCenter` (burst out of a small pile in the middle of the view — for an app grid), `rise` (fade up in place, the subtlest), `pop` (scale up in place), `spin` (slide in from the nearest side while straightening out), `cascade` (drop in from the top, row by row); omit for no entrance animation. Plays each time the view is entered (after the switch transition). Direct children are grouped by position and spring in one after another; a child fully inside a larger sibling moves with that sibling |
| `entranceDuration` | number | 800 | Characteristic spring duration in ms (200–3000); larger is slower |
| `entranceStagger` | number | 52 | Delay between consecutive groups in ms (0–500) |
| `entranceBounce` | number | 60 | Springiness (0–100); 0 settles without overshoot |
| `entranceFade` | boolean | true | Fade in while entering |
| `opacity` | number | 255 | Opacity (0–255) |
| `switchInFunctionName` | string | — | User-defined function called at the end of `_switch_in()`, after all child components and event bindings are created. Must be defined with signature `void func_name(gui_view_t *view)`; the generated `_ui.c` declares the prototype automatically |
| `switchOutFunctionName` | string | — | User-defined function called inside `_switch_out()`. Must be defined with signature `void func_name(gui_view_t *view)`; the generated `_ui.c` declares the prototype automatically |

- **Default size**: 350×250
- **C API**: `GUI_VIEW_INSTANCE` macro

### 6.2 `hg_window` — Window Container

引擎: ✓HoneyGUI ✓LVGL
<!-- engine: honeygui=ready lvgl=ready -->

A windowed container with optional background and blur.

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `showBackground` | boolean | false | Show background fill |
| `backgroundColor` | color | #808080 | Background color |
| `enableBlur` | boolean | false | Enable blur effect |
| `blurDegree` | number | 225 | Blur intensity |

- **Default size**: 450×350
- **C API**: `gui_win_create`



### 6.3 `hg_list` — List Container

引擎: ✓HoneyGUI ✓LVGL
<!-- engine: honeygui=ready lvgl=ready -->

Scrollable list with multiple layout styles.

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `itemWidth` | number | 100 | Item width |
| `itemHeight` | number | 100 | Item height |
| `space` | number | 5 | Spacing between items |
| `direction` | enum | VERTICAL | `VERTICAL` / `HORIZONTAL` |
| `style` | enum | LIST_CLASSIC | List style (see table below) |
| `cardStackLocation` | number | 0 | Card stack position |
| `circleRadius` | number | — | Circle layout radius (auto-computed) |
| `noteNum` | number | 5 | Number of visible items |
| `autoAlign` | boolean | true | Auto-align to nearest item |
| `inertia` | boolean | true | Inertial scrolling |
| `loop` | boolean | false | Loop scrolling |
| `createBar` | boolean | false | Show scrollbar |
| `enableAreaDisplay` | boolean | false | Enable area display |
| `keepNoteAlive` | boolean | false | Keep items alive |
| `offset` | number | 0 | Offset |
| `outScope` | number | 0 | Out-of-scope range |
| `useUserNoteDesign` | boolean | — | Use custom item design |
| `userNoteDesignFunc` | string | — | Custom design function name |

**List `style` values**:

| Value | Description |
|-------|-------------|
| `LIST_CLASSIC` | Classic vertical/horizontal list |
| `LIST_CIRCLE` | Circular layout |
| `LIST_ZOOM` | Zoom-scaled list |
| `LIST_CARD` | Card stack |
| `LIST_FADE` | Fade in/out |
| `LIST_FAN` | Fan layout |
| `LIST_HELIX` | Helix layout |
| `LIST_CURL` | Curl effect |

> **Engine note (LVGL):** only `LIST_CLASSIC` is supported. Any non-classic `style`
> (`LIST_CIRCLE`/`LIST_ZOOM`/`LIST_CARD`/`LIST_FADE`/`LIST_FAN`/`LIST_HELIX`/`LIST_CURL`) is
> **degraded to a classic `lv_list`** with a `/* TODO(lvgl) */` comment. For portable HML,
> prefer `LIST_CLASSIC` unless the project targets HoneyGUI.

- **Default size**: 300×400
- **C API (HoneyGUI)**: `gui_list_create` · **C API (LVGL)**: `lv_list_create`

### 6.4 `hg_list_item` — List Item

引擎: ✓HoneyGUI ✓LVGL
<!-- engine: honeygui=ready lvgl=ready -->

Child of `hg_list`. The designer adds items through the list rather than the component library;
in HML write each item explicitly as a child of `hg_list`.

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `index` | number | auto-assigned | Item index (sorted by position) |

### 6.5 `hg_menu_cellular` — Honeycomb Menu

引擎: 仅HoneyGUI（LVGL 暂未实现）
<!-- engine: honeygui=ready lvgl=unsupported -->

A hexagonal scrolling menu. **LVGL projects: do not use (unsupported).**

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `iconFolder` | string | "" | Icon asset folder |
| `iconSize` | number | 64 | Icon size |
| `offsetX` | number | 0 | X offset |
| `offsetY` | number | 0 | Y offset |

- **Default size**: dynamic (matches project resolution)

### 6.6 `hg_canvas` — Canvas (NOT IMPLEMENTED)

引擎: 暂不支持，勿用
<!-- engine: honeygui=unsupported lvgl=unsupported -->

> ⚠️ **Unsupported on both engines — do NOT use.** Use `hg_image` / `hg_rect` / `hg_arc` / `hg_svg` for drawing instead.

---

## 7. Basic Controls

### 7.1 `hg_button` — Button

引擎: ✓HoneyGUI ✓LVGL
<!-- engine: honeygui=ready lvgl=ready -->

Image-based button with two modes: **Normal** (momentary press) and **Toggle** (latching switch).
Both modes use `gui_img` at runtime since the HoneyGUI SDK has no native button widget.

#### Common Attributes

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `toggleMode` | boolean | `false` | `false` = Normal mode, `true` = Toggle mode |
| `imageOn` | string | — | Normal: pressed/highlight image; Toggle: ON state image |
| `imageOff` | string | — | Normal: default image; Toggle: OFF state image |
| `enabled` | boolean | `true` | Enable/disable user interaction |

#### Normal Mode Attributes (toggleMode=false)

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `clickCallback` | string | `""` | C function called on release (click) |

**Behavior**: Press → show `imageOn`; Release → show `imageOff` + call `clickCallback`.

**Generated C events**: `GUI_EVENT_TOUCH_PRESSED` + `GUI_EVENT_TOUCH_RELEASED`.

#### Toggle Mode Attributes (toggleMode=true)

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `initialState` | `"on"` \| `"off"` | `"off"` | Initial toggle state |
| `onCallback` | string | `""` | C function called when entering ON state |
| `offCallback` | string | `""` | C function called when entering OFF state |

**Behavior**: Click → toggle state permanently; show `imageOn`/`imageOff` accordingly.

**Generated C events**: `GUI_EVENT_TOUCH_CLICKED`.

**State management functions**: `bool {id}_get_state(void)`, `void {id}_set_state(bool state)`.

#### Examples

```xml
<!-- Normal button: press highlight, release restore -->
<hg_button id="btn_ok" x="100" y="200" width="120" height="48"
  imageOn="assets/btn_ok_pressed.png" imageOff="assets/btn_ok_default.png"
  clickCallback="on_btn_ok_click" />

<!-- Toggle button: click to switch on/off -->
<hg_button id="btn_power" x="100" y="200" width="80" height="80"
  toggleMode="true" initialState="off"
  imageOn="assets/power_on.png" imageOff="assets/power_off.png"
  onCallback="power_on_handler" offCallback="power_off_handler" />
```



### 7.2 `hg_label` — Text Label

引擎: ✓HoneyGUI ✓LVGL
<!-- engine: honeygui=ready lvgl=ready -->

Text display with optional scrolling and timer features.

Font rules: see "Key rules → Fonts".

#### Text & Layout

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `text` | string | "Label" | Display text |
| `i18nKey` | string | — | Optional project string key resolved from `i18n/strings.json` for both Designer multilingual preview and code generation (via `catalog.activeLocale`, falling back to `defaultLocale`). `text` remains the final fallback when the key/translation is missing. |
| `hAlign` | enum | LEFT | Horizontal alignment: `LEFT` / `CENTER` / `RIGHT` |
| `vAlign` | enum | TOP | Vertical alignment: `TOP` / `MID` / `BOTTOM`. `BOTTOM` anchors the last line to the widget's bottom edge and clips the top when the text is taller than the widget; it maps to HoneyGUI `BOT_*` / `MULTI_BOT_*` and is not available for LVGL projects (LVGL falls back to `TOP`). |
| `color` | color | #ffffff | Text color |
| `opacity` | number | 255 | Text opacity 0–255. Multiplies the color alpha, so it applies to bitmaps, TTF and gradient fill alike; `255` emits the unchanged `gui_rgb()`. |
| `letterSpacing` | number | 0 | Letter spacing |
| `lineSpacing` | number | 0 | Line spacing |
| `wordWrap` | boolean | false | Word wrap |
| `wordBreak` | boolean | false | Break within words |

#### Project i18n preview

Designer can preview localized `hg_label` text from a project catalog at `i18n/strings.json`:

```json
{
  "version": 1,
  "defaultLocale": "en-US",
  "locales": ["en-US", "zh-CN"],
  "activeLocale": "zh-CN",
  "strings": {
    "pairing.scan_code": {
      "en-US": "Scan code pairing",
      "zh-CN": "扫码配对"
    }
  }
}
```

`activeLocale` is the project's currently selected language. It drives both the canvas preview (the Designer's "Preview Language" selector writes to it) and static-text code generation. It must be a member of `locales`; missing or invalid values fall back to `defaultLocale`.

Preview resolution order:

1. `catalog.strings[i18nKey][catalog.activeLocale]`
2. `catalog.strings[i18nKey][catalog.defaultLocale]`
3. `text`
4. component name

Because the catalog wins over `text`, editing a label's `text` attribute has no visible effect once its `i18nKey` resolves to a catalog entry (preview and codegen both ignore it). To change the displayed string, edit the catalog entry — or clear/repoint the `i18nKey`.

`i18nKey` is for Designer authoring, PC preview, and static-text code generation. Runtime firmware language switching and generated C language tables are not produced yet: codegen still emits one fixed string literal per label, it just now uses `activeLocale` instead of always using `defaultLocale`. Keep `text` as the final fallback so labels without a catalog entry remain compatible.

`i18nKey` takes effect on `hg_label` only. On `hg_time_label`, `hg_timer_label`, or any other component it is parsed and preserved but never localized — codegen does not translate it and the I18n Manager does not index it.

When a label mixes a static caption with a dynamic value (e.g. `Trip: 126.5 km`), do not bake the value into a single translation — there is no placeholder interpolation, so the value would ship as a fixed literal. Split it: put the static caption on an `i18nKey` label, and render the dynamic value on a separate label driven by `characterSets` (numbers, units, dates, and other runtime text belong in `characterSets`, not in the catalog).

For projects with many pages, use the Designer I18n Manager instead of editing one label at a time. The manager scans `ui/*.hml`, lists all `i18nKey` references, shows missing translations per locale, and lists unbound `hg_label text` values. The selected-component Properties panel remains a quick edit surface for one label.

Font conversion automatically merges text characters from HML-referenced `i18nKey` values into the matching font group. A font group is `fontFile + fontSize + fontType + renderMode`; it only receives translations for labels that use that group. Do not write this generated charset into each component's `characterSets`. Use `characterSets` only for dynamic runtime text such as dates, numbers, units, network responses, or user input.

Code generation resolves static label text from the `activeLocale` entry in `i18n/strings.json` when `i18nKey` is set, falling back to `defaultLocale`, then to the HML `text` attribute if both are empty or the key is missing. This stage still does not generate firmware runtime language switching or C language tables — each build produces one fixed-language binary.

V202S pairing example:

```xml
<hg_label id="asm_scan_text" x="40" y="110" width="280" height="40"
          text="Scan code pairing" i18nKey="pairing.scan_code"
          fontFile="/NotoSansSC-Medium.ttf" fontSize="22" hAlign="CENTER" vAlign="MID" />
```

#### Font

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `fontFile` | string | — | Font path: `/` + path inside `assets/`, e.g. `/NotoSansSC-Medium.ttf` |
| `fontSize` | number | 16 | Font size in pixels |
| `fontType` | enum | bitmap | `bitmap` / `vector` |
| `renderMode` | enum | 4 | Anti-alias bits: `1` / `2` / `4` / `8` |

#### Gradient Fill

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `useGradient` | boolean | false | Enable linear gradient fill |
| `gradientDirection` | enum | horizontal | `horizontal` / `vertical` / `diagonal_tl_br` / `diagonal_tr_bl` |
| `gradientBox` | enum | layout | Box the gradient spans: `layout` (advance width × line height) / `ink` (glyph ink bounds) / `widget` (widget rect) |
| `gradientStops` | JSON array | — | Color stops `[{"position":0,"color":"#ff2020"},{"position":1,"color":"#4060ff"}]`, `position` in 0–1, 2–8 stops |

- Takes effect only on the HoneyGUI engine with `fontType="vector"`; bitmap fonts and LVGL projects keep the flat `color`.
- Scaled or rotated text and emoji also fall back to `color` on device, so keep `color` set.
- The gradient replaces only the text RGB; `opacity` still applies through the color alpha.
- Scrolling text: `layout` / `ink` gradients move with the text, `widget` gradients stay fixed on the widget.
- `hg_time_label` and `hg_timer_label` support it too; keep `layout` so the gradient does not jump with digit ink widths.

```xml
<hg_label id="title" x="20" y="20" width="200" height="40" text="HoneyGUI"
          fontFile="/NotoSansSC-Medium.ttf" fontType="vector" fontSize="32"
          useGradient="true" gradientDirection="horizontal" gradientBox="layout"
          gradientStops='[{"position":0,"color":"#ff2020"},{"position":1,"color":"#4060ff"}]' />
```

#### Scrolling Text

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `scrollDirection` | enum | horizontal | `horizontal` / `vertical` |
| `scrollReverse` | boolean | false | Reverse scroll direction |
| `scrollStartOffset` | number | 0 | Start offset |
| `scrollEndOffset` | number | 0 | End offset |
| `scrollInterval` | number | 3000 | Scroll interval in ms |
| `scrollDuration` | number | 0 | Scroll duration in ms |

#### Timer Label Mode

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `isTimerLabel` | boolean | false | Enable timer label mode |
| `timerType` | enum | stopwatch | `stopwatch` (count up) / `countdown` (count down) |
| `timerInitialValue` | number | 0 | Initial value in seconds |
| `timerFormat` | enum | HH:MM:SS | `HH:MM:SS` / `MM:SS` / `MM:SS:MS` / `SS` |
| `timerAutoStart` | boolean | true | Auto-start the timer when the page is created |

- **Default size**: 100×24
- **C API**: `gui_text_create` / `gui_scroll_text_create`

### 7.3 `hg_time_label` — Real-Time Clock Label

引擎: ✓HoneyGUI ✓LVGL
<!-- engine: honeygui=ready lvgl=ready -->

Displays the current system time. Inherits all `hg_label` font, alignment and opacity attributes.

Font rules: see "Key rules → Fonts".

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `text` | string | "" | Static text (overridden by time display) |
| `timeFormat` | enum | HH:mm:ss | Time format (see table below) |

**`timeFormat` values**:

| Format | Example Output |
|--------|----------------|
| `HH:mm:ss` | 14:30:05 |
| `HH:mm` | 14:30 |
| `HH` | 14 |
| `mm` | 30 |
| `HH:mm-split` | Separate hour and minute display |
| `YYYY-MM-DD` | 2026-04-03 |
| `YYYY-MM-DD HH:mm:ss` | 2026-04-03 14:30:05 |
| `MM-DD HH:mm` | 04-03 14:30 |

- **Default size**: 120×24

### 7.4 `hg_timer_label` — Timer Label

引擎: ✓HoneyGUI ✓LVGL
<!-- engine: honeygui=ready lvgl=ready -->

Same attributes as `hg_label` timer mode (`timerType`, `timerFormat`, `timerInitialValue`,
`timerAutoStart`), without `isTimerLabel`.

- An omitted `timerAutoStart` means auto-start (`true`). The designer writes `timerAutoStart="false"`
  on timer labels it creates, so check the attribute rather than assuming.
- With `timerAutoStart="false"`, start and stop the timer with a `controlTimer` action (§11.3).

- **Default size**: 120×24

### 7.5 `hg_image` — Image

引擎: ✓HoneyGUI ✓LVGL
<!-- engine: honeygui=ready lvgl=ready -->

Image display with transform and blend mode support.

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `src` | string | — | Image file path starting with `assets/` |
| `blendMode` | string | — | Blend mode (see below) |
| `fgColor` | string | — | Foreground recolor for A8 mode (format: `0xFFRRGGBB`) |
| `bgColor` | string | — | Background color for A8 BGFG mode |
| `highQuality` | boolean | false | High quality rendering |
| `needClip` | boolean | false | Enable clipping |
| `assetFormat` | string | `A8` | Alpha format for A8 blend modes: `A8` (8-bit, 256 levels), `A4` (4-bit, 16 levels), `A2` (2-bit, 4 levels), `A1` (1-bit, 2 levels). Only effective when `blendMode` is `IMG_2D_SW_FIX_A8_FG` or `IMG_2D_SW_FIX_A8_BGFG` |
| `transform` | JSON | — | Transform object (see below) |

**`blendMode` values**:

| Value | Description |
|-------|-------------|
| `IMG_BYPASS_MODE` | Direct pixel copy (bypass alpha blending, pixels are written directly to the render buffer) |
| `IMG_FILTER_BLACK` | Black color filter (default, skip black pixels during rendering) |
| `IMG_SRC_OVER_MODE` | Source-over alpha compositing: S × Sa + D × (1 − Sa) |
| `IMG_COVER_MODE` | Full coverage blend mode |
| `IMG_RECT` | Rectangle rendering mode |
| `IMG_2D_SW_RGB565_ONLY` | Software RGB565 rendering only |
| `IMG_2D_SW_SRC_OVER_MODE` | Software source-over alpha compositing |
| `IMG_2D_SW_FIX_A8_FG` | A8 format with foreground color (requires `fgColor`) |
| `IMG_2D_SW_FIX_A8_BGFG` | A8 format with foreground + background color (requires `fgColor` and `bgColor`) |

**`transform` object** (JSON):

| Property | Type | Default | Description |
|----------|------|---------|-------------|
| `scaleX` | number | 1.0 | X-axis scale |
| `scaleY` | number | 1.0 | Y-axis scale |
| `rotation` | number | 0 | Rotation in degrees |
| `translateX` | number | 0 | X translation |
| `translateY` | number | 0 | Y translation |
| `skewX` | number | 0 | X skew in degrees |
| `skewY` | number | 0 | Y skew in degrees |
| `focusX` | number | — | Transform origin X |
| `focusY` | number | — | Transform origin Y |
| `opacity` | number | 255 | Opacity (0–255) |

- **Default size**: 150×150
- **C API**: `gui_img_create_from_fs`

---

### 7.6 `hg_gif` — GIF Animation

引擎: ✓HoneyGUI ✓LVGL
<!-- engine: honeygui=ready lvgl=ready -->

Displays an animated GIF file directly (no format conversion; raw GIF data packed into `.bin`).

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `src` | string | — | GIF file path starting with `assets/`, e.g. `assets/anim.gif` |

- **Default size**: 100×100
- **C API**: `gui_gif_create_from_fs`, header: `gui_gif.h`
- The `.gif` source is packed as-is into a `.bin` file at build time.

---

### 7.7 `hg_video` — Video

引擎: 仅HoneyGUI（LVGL 暂未实现）
<!-- engine: honeygui=ready lvgl=unsupported -->

Plays a video file using the HoneyGUI video API (standard or Lite Video).
**LVGL projects: do not use (unsupported).** The `useMsv1` Lite Video mode is **HoneyGUI-only**.

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `src` | string | — | Video file path starting with `assets/`, e.g. `assets/clip.mp4` |
| `frameRate` | number | 30 | Playback frame rate (FPS) |
| `autoPlay` | boolean | true | Start playing automatically after creation |
| `loop` | boolean | false | Repeat playback indefinitely |
| `useMsv1` | boolean | false | Use `gui_lite_video` widget for AVI (MSV1 or Cinepak) playback |

**`useMsv1` notes** (Lite Video mode):
- When `true`, generates `gui_lite_video_create_from_fs()` and `gui_lite_video_*` setters; adds `#include "gui_lite_video.h"`.
- The video asset **must** be converted to AVI-MSV1 or AVI-Cinepak format (set `MSV1` or `Cinepak` in the Assets panel video format dropdown).
- The `gui_lite_video` widget auto-detects the codec (MSV1 or Cinepak) from the AVI header — no application-level codec selection required.
- AVI-MSV1 constraints: `msvideo1` codec, `rgb555le` pixel format, width/height must be multiples of 4.
- AVI-Cinepak constraints: `cinepak` codec, `rgb24` pixel format, width/height must be multiples of 4.

- **Default size**: 200×200
- **C API (standard)**: `gui_video_create_from_fs`, header: `gui_video.h`
- **C API (Lite Video)**: `gui_lite_video_create_from_fs`, header: `gui_lite_video.h`

---

### 7.8 `hg_streaming` — Streaming Media

引擎: 仅HoneyGUI（LVGL 不支持）
<!-- engine: honeygui=ready lvgl=unsupported -->

Displays a live stream delivered through an application-managed `stp_transport_t` transport.
The widget does **not** own the transport — the application creates and destroys it; the widget only
references it and must not outlive it.  **LVGL projects: do not use (unsupported).**

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `codec` | enum | `jpeg` | Frame codec: `jpeg` (MJPEG), `msv1` (MS Video 1, RGB555), `raw` (uncompressed), `h264` (H.264 Annex-B) |
| `transporter` | string | — | `stp_transport_t *` variable name provided by the application |
| `updateInterval` | number | 40 | Frame-pull interval in milliseconds (40 ms = 25 fps) |
| `dropMode` | enum | `none` | `none` — oldest-first, never drop; `unconditional` — jump to newest frame |

**Codec notes:**
- `jpeg` / `raw`: independently decodable — `unconditional` drop mode is safe.
- `msv1` / `h264`: inter-coded — keep `dropMode=none` to avoid decoder-state corruption.
- `msv1` width/height must be multiples of 4.
- `h264`: Annex-B byte-stream, one Access Unit (one full frame) per transport buffer.

- **Default size**: 320×240
- **C API**: `gui_stream_create`, header: `gui_stream.h`

---

## 8. Input Controls (LVGL only)

> ⚠️ **All components in this section are `仅LVGL`.** They are `unsupported` on
> HoneyGUI — **HoneyGUI projects must NOT use them**. Only use them when
> `project.json` → `targetEngine` is `lvgl`.

### 8.1 `hg_input` — Text Input

引擎: 仅LVGL
<!-- engine: honeygui=unsupported lvgl=ready -->

Single-line text entry field. **HoneyGUI projects: do not use (unsupported).**

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `placeholder` | string | — | Placeholder text shown when empty |

- **Default size**: 200×32
- **C API (LVGL)**: `lv_textarea_create`

### 8.2 `hg_checkbox` — Checkbox

引擎: 仅LVGL
<!-- engine: honeygui=unsupported lvgl=ready -->

Labeled checkbox. **HoneyGUI projects: do not use (unsupported).** Inherits text/font attributes
from `hg_label` (`text`, `color`, `fontFile`, `fontSize`, `fontType`, `renderMode`).

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `text` | string | "Checkbox" | Label text |
| `value` | boolean | false | Checked state |

- **Default size**: 120×24
- **C API (LVGL)**: `lv_checkbox_create`

### 8.3 `hg_radio` — Radio Button

引擎: 仅LVGL
<!-- engine: honeygui=unsupported lvgl=ready -->

Radio option (mutually exclusive within a group). **HoneyGUI projects: do not use (unsupported).**
Inherits text/font attributes from `hg_label`.

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `text` | string | "Option" | Label text |
| `value` | boolean | false | Checked state |

- **Default size**: 120×24
- **C API (LVGL)**: `lv_checkbox_create` (radio styling)

### 8.4 `hg_switch` — Switch

引擎: 仅LVGL
<!-- engine: honeygui=unsupported lvgl=ready -->

On/off toggle switch. **HoneyGUI projects: do not use (unsupported).**

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `value` | boolean | false | On/off state |

- **Default size**: 50×28
- **C API (LVGL)**: `lv_switch_create`

### 8.5 `hg_slider` — Slider

引擎: 仅LVGL
<!-- engine: honeygui=unsupported lvgl=ready -->

Draggable value slider. **HoneyGUI projects: do not use (unsupported).**

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `value` | number | 0 | Current value |
| `min` | number | 0 | Minimum value |
| `max` | number | 100 | Maximum value |

- **Default size**: 200×20
- **C API (LVGL)**: `lv_slider_create`

### 8.6 `hg_progressbar` — Progress Bar

引擎: 仅LVGL
<!-- engine: honeygui=unsupported lvgl=ready -->

Progress indicator bar. **HoneyGUI projects: do not use (unsupported).**

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `value` | number | 0 | Current value |
| `min` | number | 0 | Minimum value |
| `max` | number | 100 | Maximum value |
| `color` | color | #00FF00 | Bar (indicator) color |
| `backgroundColor` | color | #333333 | Track color |
| `orientation` | enum | horizontal | `horizontal` / `vertical` |

- **Default size**: 200×20
- **C API (LVGL)**: `lv_bar_create`

---

## 9. Graphics Controls

### 9.1 `hg_arc` — Arc

引擎: ✓HoneyGUI ✓LVGL
<!-- engine: honeygui=ready lvgl=ready -->

| Attribute | Type | Default | Range | Description |
|-----------|------|---------|-------|-------------|
| `radius` | number | 40 | ≥ 0 | Arc radius |
| `startAngle` | number | 0 | — | Start angle in degrees; 0° is 3 o'clock and angles grow clockwise, so 12 o'clock is 270 |
| `endAngle` | number | 270 | — | End angle in degrees |
| `strokeWidth` | number | 8 | ≥ 0 | Stroke width |
| `color` | color | #007acc | — | Arc color |
| `opacity` | number | 255 | 0–255 | Opacity |
| `useGradient` | boolean | false | — | Enable gradient |
| `gradientStops` | JSON array | — | — | Color stops `[{"position":0,"color":"#00FF88"},{"position":1,"color":"#00C2FF"}]`, used when `useGradient` is true |
| `arcGroup` | string | "" | — | Arc group identifier (for grouping multiple arcs) |

- **Default size**: 96×96
- **C API**: `gui_arc_create`

### 9.2 `hg_circle` — Circle

引擎: ✓HoneyGUI ✓LVGL
<!-- engine: honeygui=ready lvgl=ready -->

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `radius` | number | 40 | Circle radius |
| `fillColor` | color | #007acc | Fill color |
| `strokeWidth` | number | 0 | HoneyGUI only: stroke width (>= 0); 0 disables stroke |
| `strokeColor` | color | #FFFFFF | HoneyGUI only: stroke color |
| `opacity` | number | 255 | Opacity (0–255) |
| `useGradient` | boolean | false | Enable gradient |
| `gradientType` | enum | radial | `radial` / `angular` |
| `glowEnabled` | boolean | false | HoneyGUI only: enable the outer glow |
| `glowColor` | color | #FFFFFF | HoneyGUI only: glow color |
| `glowOpacity` | number | 128 | HoneyGUI only: glow strength, i.e. the color alpha (0–255); 0 disables |
| `glowBlur` | number | 12 | HoneyGUI only: glow blur radius (1–32 px); 0 disables |
| `shadowEnabled` | boolean | false | HoneyGUI only: enable the drop shadow |
| `shadowColor` | color | #000000 | HoneyGUI only: shadow color |
| `shadowOpacity` | number | 128 | HoneyGUI only: shadow strength, i.e. the color alpha (0–255); 0 disables |
| `shadowBlur` | number | 12 | HoneyGUI only: shadow blur radius (1–32 px) |
| `shadowSpread` | number | 0 | HoneyGUI only: inflate the shadow beyond the body (0–32 px per side) |
| `shadowDirection` | enum | bottom-right | HoneyGUI only: `top-left` / `top` / `top-right` / `left` / `center` / `right` / `bottom-left` / `bottom` / `bottom-right` |
| `shadowDistance` | number | 4 | HoneyGUI only: shadow offset length (0–64 px) |


#### Button mode

HoneyGUI only: `hg_circle`, `hg_rect` and `hg_image` can act as buttons without separate images.
LVGL keeps only the initial `dual-state` color and emits a TODO for the interaction.

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `buttonMode` | enum | `none` | `none` / `opacity` (dim while pressed) / `dual-state` (click toggles between two states); `hg_image` also supports `blink` |
| `buttonPressedOpacity` / `buttonReleasedOpacity` | number | 128 / 255 | `opacity` mode (`hg_circle` / `hg_rect`) |
| `buttonInitialState` | `on` \| `off` | `off` | `dual-state` initial state |
| `buttonStateOnColor` / `buttonStateOffColor` | color | #00FF00 / #FF0000 | `dual-state` fill colors (`hg_circle` / `hg_rect`) |
| `buttonStateOnImage` / `buttonStateOffImage` | string | — | `dual-state` images (`hg_image`, `assets/` paths) |
| `buttonBlinkOpacityMin` / `buttonBlinkOpacityMax` | number | 50 / 255 | `blink` mode (`hg_image`) |

Click actions still go in `<events>`.

- **Default size**: 80×80
- **C API**: `gui_circle_create`
- **Glow / shadow C API**: `gui_circle_set_glow` / `gui_circle_clear_glow`; `gui_circle_set_shadow` plus `gui_circle_set_shadow_color` / `gui_circle_set_shadow_blur` / `gui_circle_set_shadow_spread` / `gui_circle_set_shadow_direction`
- **Notes**:
  - The glow and shadow are separate layers drawn under the body, so they do not disturb fill or stroke.
  - Codegen sets the shadow's color, blur, spread and direction first and calls `set_shadow()` last, because that call builds the mask.
  - The Canvas previews both effects with `box-shadow`, driven by the same normalisation rules as codegen.

### 9.3 `hg_rect` — Rectangle

引擎: ✓HoneyGUI ✓LVGL
<!-- engine: honeygui=ready lvgl=ready -->

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `borderRadius` | number | 0 | Corner radius |
| `fillColor` | color | #007acc | Fill color |
| `strokeWidth` | number | 0 | HoneyGUI only: stroke width (>= 0); 0 disables stroke |
| `strokeColor` | color | #FFFFFF | HoneyGUI only: stroke color |
| `opacity` | number | 255 | Opacity (0–255) |
| `useGradient` | boolean | false | Enable gradient |
| `gradientDirection` | enum | horizontal | `horizontal` / `vertical` / `diagonal_tl_br` / `diagonal_tr_bl` |
| `glowEnabled` | boolean | false | HoneyGUI only: enable the outer glow |
| `glowColor` | color | #FFFFFF | HoneyGUI only: glow color |
| `glowOpacity` | number | 128 | HoneyGUI only: glow strength, i.e. the color alpha (0–255); 0 disables |
| `glowBlur` | number | 12 | HoneyGUI only: glow blur radius (1–32 px); 0 disables |
| `shadowEnabled` | boolean | false | HoneyGUI only: enable the drop shadow |
| `shadowColor` | color | #000000 | HoneyGUI only: shadow color |
| `shadowOpacity` | number | 128 | HoneyGUI only: shadow strength, i.e. the color alpha (0–255); 0 disables |
| `shadowBlur` | number | 12 | HoneyGUI only: shadow blur radius (1–32 px) |
| `shadowSpread` | number | 0 | HoneyGUI only: inflate the shadow beyond the body (0–32 px per side) |
| `shadowDirection` | enum | bottom-right | HoneyGUI only: `top-left` / `top` / `top-right` / `left` / `center` / `right` / `bottom-left` / `bottom` / `bottom-right` |
| `shadowDistance` | number | 4 | HoneyGUI only: shadow offset length (0–64 px) |

> `hg_rect` supports the same button mode attributes as `hg_circle` (§9.2).

- **Default size**: 120×80
- **C API**: `gui_rect_create`
- **Glow / shadow C API**: `gui_rect_set_glow` / `gui_rect_clear_glow`; `gui_rect_set_shadow` plus `gui_rect_set_shadow_color` / `gui_rect_set_shadow_blur` / `gui_rect_set_shadow_spread` / `gui_rect_set_shadow_direction`
- **Notes**: the glow and shadow attributes work exactly as on `hg_circle`, including the ordering rule for `set_shadow()`.


### 9.4 `hg_qbcode` — QR Code / Barcode

引擎: ✓HoneyGUI ✓LVGL
<!-- engine: honeygui=ready lvgl=ready -->
> LVGL: `qrcode` → `lv_qrcode`, `barcode` → `lv_barcode`.

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `codeType` | enum | qrcode | `qrcode` / `barcode` |
| `displayMode` | enum | section | `section` (real-time draw) / `image` (pre-rendered to psRAM) |
| `encodeMode` | enum | text | `text` / `binary` (QR code only; barcode always uses text) |
| `codeContent` | string | "" | Text/data to encode |
| `borderSize` | number | 2 | White border padding around the code (units) |

- **Default size**: 200×200 (QR code); use wider aspect ratio (e.g. 300×100) for barcodes
- **C API**: `gui_qbcode_create` + `gui_qbcode_config` — `gui_qbcode.h`
- **Notes**:
  - `section` mode renders directly to framebuffer each frame; `image` mode pre-renders to psRAM once (better performance)
  - QR code is always black-on-white; no color configuration
  - `data_len` in `gui_qbcode_config` is automatically set to `strlen(codeContent)`

### 9.5 `hg_svg` — SVG Vector Graphic

引擎: ✓HoneyGUI ✓LVGL
<!-- engine: honeygui=ready lvgl=ready -->

Renders a vector `.svg` file. Loaded at runtime by file path (no C-array conversion).

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `src` | string | — | SVG file path, must start with `assets/`, e.g. `assets/shape.svg` |

- **Default size**: 100×100
- **C API (HoneyGUI)**: `gui_svg_create_from_file`
- **C API (LVGL)**: `lv_image_create` + `lv_image_set_src` (requires `LV_USE_SVG` / ThorVG)

### 9.6 `hg_glass` — Glass Effect

引擎: 仅HoneyGUI
<!-- engine: honeygui=ready lvgl=unsupported -->
> **LVGL projects: do not use (unsupported).**

A refractive "glass" overlay built from a shape mask.

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `src` | string | — | Shape mask file path starting with `assets/` |
| `distortion` | number | 10 | Distortion strength (%) |
| `region` | number | 50 | Effect range (%) |
| `movable` | boolean | false | Allow dragging the glass |
| `click` | boolean | false | Enable click interaction |

- **Default size**: 150×150
- **C API**: `gui_glass_create_from_fs`

### 9.7 `hg_particle` — Particle Effect

引擎: 仅HoneyGUI
<!-- engine: honeygui=ready lvgl=unsupported -->
> **LVGL projects: do not use (unsupported).**

A preset particle animation (snow, etc.).

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `particleEffect` | enum | snow | Effect type (preset name, e.g. `snow`) |

- **Default size**: 200×200
- **C API**: `effect_{particleEffect}_create` (e.g. `effect_snow_create`)

### 9.8 `hg_progress` — Progress

引擎: 仅HoneyGUI（LVGL 暂未实现）
<!-- engine: honeygui=ready lvgl=unsupported -->

LVGL projects use `hg_progressbar` instead. This is a leaf control, not a container.
Internally it creates a window and either a track and fill (`linear`), up to 64
rectangles (`segmented`), a track and fill arc (`arc` / `arc-gauge`), up to 64 arcs
(`arc-segmented`), up to 64 circle dots (`arc-dots`), a rotating arc (`loading`),
or a horizontal sliding block (`loading-slide`).
Do not add HML children. Except for the loading modes, this is a display-only progress
indicator, not a draggable slider. Numeric modes render their initial value on creation;
runtime value updates require the generated C setter. Loading modes have no value.

```xml
<hg_progress id="volume_level" x="20" y="40" width="220" height="24"
             progressMode="linear" orientation="horizontal" fillStart="left" borderRadius="12"
             min="0" max="100" value="50"
             activeColor="#3edb88" activeOpacity="255"
             inactiveColor="#343b42" inactiveOpacity="255" />
<hg_progress id="level_steps" x="20" y="80" width="220" height="24"
             progressMode="segmented" segmentCount="12" segmentGap="3" fillStart="left"
             borderRadius="4" min="0" max="100" value="50"
             activeColor="#3edb88" activeOpacity="255"
             inactiveColor="#343b42" inactiveOpacity="255" />
<hg_progress id="battery" x="20" y="110" width="220" height="24"
             progressMode="segmented" segmentCount="12" value="15"
             colorMode="state" thresholdLow="20" thresholdHigh="50"
             zoneLowColor="#e8564a" zoneMidColor="#f2b33d" zoneHighColor="#3edb88"
             inactiveColor="#343b42" />
<hg_progress id="dial_level" x="20" y="120" width="100" height="100"
             progressMode="arc" arcStartAngle="-90" arcSweepAngle="360"
             arcStrokeWidth="8" min="0" max="100" value="50"
             showValueLabel="true" valueLabelFormat="percent" valueLabelColor="#ffffff"
             fontSize="16" fontFile="/NotoSansSC-Medium.ttf" fontType="bitmap"
             activeColor="#4945b5" inactiveColor="#dcd9ff" />
<hg_progress id="dial_steps" x="140" y="120" width="100" height="100"
             progressMode="arc-segmented" segmentCount="8" arcSegmentGap="8"
             arcStartAngle="-90" arcSweepAngle="360" arcDirection="counterclockwise" arcStrokeWidth="8"
             min="0" max="100" value="50"
             activeColor="#4945b5" inactiveColor="#dcd9ff" />
<hg_progress id="dial_gauge" x="20" y="240" width="100" height="100"
             progressMode="arc-gauge" arcStartAngle="-45" arcSweepAngle="270"
             arcDirection="counterclockwise" arcStrokeWidth="8" value="58"
             showValueLabel="true" activeColor="#3edb88" inactiveColor="#343b42" />
<hg_progress id="dial_dots" x="140" y="240" width="100" height="100"
             progressMode="arc-dots" segmentCount="24" arcStrokeWidth="6"
             arcStartAngle="-90" arcSweepAngle="360" value="62"
             showValueLabel="true" colorMode="positional"
             thresholdLow="30" thresholdHigh="70"
             zoneLowColor="#3edb88" zoneMidColor="#f2b33d" zoneHighColor="#e8564a"
             inactiveColor="#343b42" />
<hg_progress id="busy" x="260" y="240" width="64" height="64"
             progressMode="loading" spinArcLen="90" spinPeriod="1600"
             spinAutostart="true" showTrack="true" arcStartAngle="-90"
             arcDirection="clockwise" arcStrokeWidth="8"
             activeColor="#3edb88" inactiveColor="#343b42" />
<hg_progress id="busy_bar" x="20" y="350" width="220" height="24"
             progressMode="loading-slide" spinPeriod="1600"
             spinAutostart="true" slideLengthPercent="25" borderRadius="12"
             activeColor="#3edb88" inactiveColor="#343b42" />
```

| Attribute | Type | Default | Meaning |
|-----------|------|---------|---------|
| `progressMode` | enum | linear | `linear`, `segmented`, `arc`, `arc-segmented`, `arc-gauge` (270° counterclockwise preset), `arc-dots` (circle dots), `loading` (rotating arc), or `loading-slide` (horizontal sliding block) |
| `segmentCount` | integer (1-64) | 12; `arc-dots`: 24 | Number of segments or dots; segmented and dotted modes only |
| `segmentGap` | integer (>=0) | 3 | Gap in pixels; linear segmented mode only |
| `arcStartAngle` | number (-360 to 360) | -90; `arc-gauge`: -45 | Arc/dot start angle in degrees (0 at right, positive clockwise) |
| `arcSweepAngle` | number (1-360) | 360; `arc-gauge`: 270 | Arc/dot sweep in degrees |
| `arcDirection` | enum | clockwise; `arc-gauge`: counterclockwise | `clockwise` or `counterclockwise`; progress starts at `arcStartAngle` |
| `arcStrokeWidth` | integer (>=1) | 8; `arc-dots`: 6 | Arc stroke width or dot diameter in pixels; limited by widget size |
| `spinArcLen` | integer (10-180) | 90 | `loading` only: rotating arc length in degrees |
| `spinPeriod` | integer (400-10000) | 1600 | `loading`: milliseconds per revolution; `loading-slide`: milliseconds per full round trip. Both use elapsed time. |
| `slideLengthPercent` | integer (5-90) | 25 | `loading-slide` only: sliding block width as a percentage of track width |
| `spinAutostart` | boolean | true | Both loading modes: start moving on creation |
| `showTrack` | boolean | true | `loading` only: show a fixed full 360° track; the track never rotates |
| `arcSegmentGap` | number (>=0) | 8 | Gap in degrees between arc segments; limited to leave at least one degree per segment |
| `orientation` | enum | horizontal | Linear modes only: `horizontal` or `vertical` (fills bottom to top); changing direction in the designer swaps width and height |
| `fillStart` | enum | left (horizontal), bottom (vertical) | Linear modes only: horizontal `left` / `right`, vertical `bottom` / `top` |
| `borderRadius` | integer (>=0) | 12 | Linear and `loading-slide` modes: track/fill or each segment; clamped to half the shorter side |
| `min`, `max`, `value` | int32 | 0, 100, 50 | Range and initial value; value is clamped |
| `activeColor`, `inactiveColor` | #RRGGBB | #3edb88, #343b42 | Filled and unfilled colors |
| `activeOpacity`, `inactiveOpacity` | integer (0-255) | 255 | Filled and unfilled opacity (0 transparent, 255 opaque) |
| `colorMode` | enum | single | Segmented and dotted modes only: `single` uses `activeColor`; `positional` colors lit segments by position; `state` colors all lit segments by the current value. Continuous modes ignore it. |
| `thresholdLow`, `thresholdHigh` | integer (0-100) | positional: 30, 70; state: 20, 50 | Percent of the configured `min`-`max` range. `thresholdHigh` is clamped to at least `thresholdLow`; equality enters the next zone. In positional mode each segment is classified by its start position in fill order. |
| `zoneLowColor`, `zoneMidColor`, `zoneHighColor` | #RRGGBB | positional: #3edb88, #f2b33d, #e8564a; state: #e8564a, #f2b33d, #3edb88 | Colors of the three lit zones; unlit segments always use `inactiveColor` / `inactiveOpacity`, lit segments use `activeOpacity`. |
| `showValueLabel` | boolean | false | Create a centered numeric label in any of the four modes |
| `valueLabelFormat` | enum | percent | `percent` shows rounded range percentage (e.g. `72%`); `value` shows the current integer |
| `valueLabelColor` | #RRGGBB | #ffffff | Numeric label color |
| `fontSize`, `fontFile`, `fontType`, `renderMode` | font settings | 16, empty, bitmap, 4 | Numeric label font; supply a project font in `assets/` as `fontFile="/name.ttf"` for firmware rendering. Bitmap fonts are converted at this size. |
| `valueLabelOffsetX`, `valueLabelOffsetY` | integer | 0 | Label position offset in pixels relative to center |

The generated `<design>_ui.h` declares `void volume_level_set_value(int32_t value);`.
Call it after the view has been created (for example from user callbacks); the
implementation clamps the value and updates the linear fill, arc sweep, or segment colors and the
optional numeric label. Both loading modes have no value, numeric label, or `set_value`;
their generated `<id>_start(void)` and `<id>_stop(void)` functions resume and pause motion.
Both use a repeating 33 ms timer but compute phase using elapsed milliseconds.
For `loading`, `arcStartAngle` is the initial phase and `arcDirection` controls rotation.
`loading-slide` eases out and back inside the horizontal track and ignores
`orientation`, `fillStart`, and `showTrack`.
The generated APIs do not mutate the HML file. In the designer, select the control and drag its
corner or edge handles to resize it.

---

## 10. Multimedia Controls

> `hg_image` (§7.5), `hg_gif` (§7.6) and `hg_video` (§7.7) are documented under Basic Controls.
> The animation/3D components below complete the multimedia set.

### 10.1 `hg_lottie` — Lottie Animation

引擎: ✓HoneyGUI ✓LVGL
<!-- engine: honeygui=ready lvgl=ready -->

Plays a Lottie (vector JSON) animation.

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `src` | string | — | Animation file path starting with `assets/` |
| `autoplay` | boolean | true | Start playing automatically |
| `loop` | boolean | true | Loop playback |

- **Default size**: 150×150
- **C API (HoneyGUI)**: `gui_lottie_create_from_file`
- **C API (LVGL)**: `lv_lottie_create`

### 10.2 `hg_3d` — 3D Model

引擎: 仅HoneyGUI（LVGL 暂未实现）
<!-- engine: honeygui=ready lvgl=unsupported -->

Renders a 3D model with camera and transform control.
**LVGL projects: do not use (unsupported).**

| Attribute | Type | Default | Description |
|-----------|------|---------|-------------|
| `modelPath` | string | — | Model file path starting with `assets/` |
| `modelSource` | enum | `asset` | `asset` = external model via `modelPath`; `primitive` = built-in procedural 3D primitive (no model file needed) |
| `primitiveType` | enum | `cube` | Built-in shape: `cube` / `plane` / `sphere` / `cylinder` / `cone` |
| `primitiveWidth` / `primitiveHeight` | number | 1.6 (plane 2.4 for both) | Primitive width / height; cylinder and cone height defaults to 1.8 |
| `primitiveDepth` | number | 1.6 | Cube depth |
| `primitiveRadius` | number | 0.9 (cylinder 0.8) | Sphere / cylinder / cone radius |
| `primitiveSegments` | number | 32 | Sphere / cylinder / cone radial segment count (3–64); 8 or fewer uses faceted flat shading |
| `primitiveRings` | number | 16 | Sphere latitude ring count (2–64) |
| `primitiveColor` | color | per shape | Base color; defaults: cube `#1E6BFF`, plane `#14D8CC`, sphere `#FF2D87`, cylinder `#FF7A1A`, cone `#12D65A` |
| `primitiveEmissive` | number | 0 | Emissive intensity (0–1), added to ambient light; 1.0 removes all shading |
| `primitiveMaterial` | enum | `plastic` | Material preset: `matte` / `plastic` / `metal` (ambient, diffuse, specular, shininess) |
| `primitiveLighting` | boolean | true | Per-pixel point lighting for primitives; `false` falls back to flat per-face shading |
| `drawType` | enum | L3_DRAW_FRONT_AND_SORT | `L3_DRAW_FRONT_ONLY` / `L3_DRAW_FRONT_AND_BACK` / `L3_DRAW_FRONT_AND_SORT` |
| `worldX` / `worldY` / `worldZ` | number | 0 / 0 / 30 | World position |
| `rotationX` / `rotationY` / `rotationZ` | number | 0 | Rotation (degrees) |
| `scale` | number | 5 | Model scale |
| `cameraPosX` / `cameraPosY` / `cameraPosZ` | number | 0 | Camera position |
| `cameraLookX` / `cameraLookY` / `cameraLookZ` | number | 0 / 0 / 1 | Camera look-at target |
| `cameraFov` | number | 90 (new primitives 35) | Vertical field of view in degrees (10–170); code generation converts it to the Lite3D parameter |

- **Default size**: 400×400
- **C API (HoneyGUI)**: `gui_lite3d_create`
- **C API (LVGL)**: `lv_gltf_create` (unsupported — not generated)

When `modelSource="primitive"`, the descriptor (`generated3d/prim_<hash>.bin`) is generated at build time from these parameters; `modelPath` is ignored. Built-in primitives require a project without `resourceGroups` (grouped resource ROMFS mounts do not include the root `/generated3d` path yet).

With `primitiveLighting="true"` (default) the generator calls `l3_set_point_light()` with the material preset values and a light at the upper-left front of the object; the light position follows `worldX` / `worldY` / `worldZ`, so it is specified in view space. Cones stand upright (apex up) with smooth side normals; spheres, cylinders and cones switch to faceted flat shading at `primitiveSegments` ≤ 8.

---

## 11. Event System

HML uses an **event → action** model. Events are declared inside an `<events>` child node of any component.

### 11.1 XML Syntax

```xml
<hg_window id="win_go" x="0" y="0" width="100" height="44">
    <events>
        <event type="onClick">
            <action type="switchView" target="view2"
                    switchOutStyle="SWITCH_OUT_TO_LEFT_USE_TRANSLATION"
                    switchInStyle="SWITCH_IN_FROM_RIGHT_USE_TRANSLATION" />
        </event>
    </events>
</hg_window>
```

Multiple actions per event and multiple events per component are supported:

```xml
<events>
    <event type="onClick">
        <action type="sendMessage" message="refresh" />
        <action type="callFunction" functionName="on_click_handler" />
    </event>
    <event type="onLongPress">
        <action type="switchView" target="view_settings" />
    </event>
</events>
```

### 11.2 Event Types

| Event | Description | Extra Attributes |
|-------|-------------|------------------|
| `onClick` | Touch click | — |
| `onLongPress` | Touch long press | — |
| `onDoubleClick` | Double click (two taps within 300 ms) | — |
| `onTripleClick` | Triple click | — |
| `onTouchDown` | Touch down | — |
| `onTouchUp` | Touch release | `checkReleaseArea` (optional) |
| `onKeyShortPress` | Key short press | `keyName`: `Home`/`Back`/`Menu`/`Power` |
| `onKeyLongPress` | Key long press | `keyName`: `Home`/`Back`/`Menu`/`Power` |
| `onSwipeLeft` | Left swipe | — |
| `onSwipeRight` | Right swipe | — |
| `onSwipeUp` | Up swipe | — |
| `onSwipeDown` | Down swipe | — |
| `onSwipeLeftQuick` / `onSwipeRightQuick` / `onSwipeUpQuick` / `onSwipeDownQuick` | Fast edge swipe | `hg_view` / `hg_list` |
| `onShow` | View shown | `hg_view` only |
| `onHide` | View hidden | `hg_view` only |
| `onMessage` | Message received | `message` (message name) |

### 11.3 Action Types

| Action | Attributes | Description |
|--------|------------|-------------|
| `switchView` | `target`, `switchOutStyle`, `switchInStyle` | Navigate to target view with transition |
| `sendMessage` | `message` | Broadcast a message to other components |
| `callFunction` | `functionName` | Invoke a C callback function |
| `controlTimer` | `timerTargets` | Control timers (JSON array) |

**`controlTimer` — `timerTargets` format**:

```json
[
    { "componentId": "img1", "timerIndex": 0, "action": "start" },
    { "componentId": "img2", "action": "stop" }
]
```

### 11.4 Component Event Support Matrix

Derived from `COMPONENT_SUPPORTED_EVENTS` in `src/hml/eventTypes.ts`. "Common" =
`onClick`, `onLongPress`, `onKeyShortPress`, `onKeyLongPress`, `onMessage`; components not listed use Common.

| Component | Supported Events |
|-----------|-----------------|
| `hg_view` | Common + `onDoubleClick`, `onTripleClick`, `onTouchDown`, `onTouchUp`, all swipe events (incl. `*Quick`), `onShow`, `onHide` |
| `hg_list` | Common + all swipe events (incl. `*Quick`) |
| `hg_window`, `hg_button` | Common + `onTouchDown`, `onTouchUp` |
| `hg_image`, `hg_gif`, `hg_streaming`, `hg_video` | Common + `onTouchDown`, `onTouchUp`, `onDoubleClick`, `onTripleClick` |
| `hg_label`, `hg_time_label`, `hg_timer_label`, `hg_rect`, `hg_circle`, `hg_arc`, `hg_svg`, `hg_lottie`, `hg_3d`, `hg_menu_cellular`, `hg_qbcode`, and every component not listed | Common |
| `hg_switch`, `hg_checkbox`, `hg_radio` (LVGL) | `onClick`, `onCheckedChange`, key events, `onMessage` |
| `hg_slider`, `hg_progressbar`, `hg_input` (LVGL) | `onClick`, `onValueChange`, key events, `onMessage` |

- `<events>` is an event declaration, not a child component, so non-container components may carry it.
- `hg_button` `onClick` actions run in addition to `clickCallback` (Normal mode) or the toggle handler (Toggle mode).

---

## 12. Timer & Animation System

Components can have timer-driven animations via the `timers` attribute (stored as a JSON array string).

**Engine support:** the same `timers` data is consumed by **both** engines.
- **HoneyGUI** generates a timer callback (`gui_obj_create_timer`) that samples the
  animation state from real elapsed time (`gui_ms_get()`) on every callback
  (linear only).
- **LVGL** translates interpolatable actions to the native `lv_anim` engine
  (multi-segment → `lv_anim_timeline`) and discrete actions to a frame-driven
  `lv_timer` callback. See §12.4 for the per-action routing.

Easing is **linear only** on both engines — there is no per-action easing attribute.

**Time semantics (both engines):** `duration` is real wall-clock time, and
`interval` is only the requested sampling rate. HoneyGUI object timers are polled
during the GUI frame walk, so a callback configured with `interval: 10` may in
practice only run once per rendered frame. Animation progress is therefore a pure
function of elapsed time: on a low frame rate the animation skips intermediate
visual frames but still reaches its endpoint at the configured `duration`, and it
never stretches with rendering cost. Discrete actions fire once when the timeline
enters their segment, so they are neither repeated every frame nor silently lost
when a frame jumps over a short segment.

### 12.1 XML Representation

```xml
<hg_image id="img1" x="0" y="0" width="100" height="100" src="assets/icon.png"
          timers='[{"id":"t1","name":"Rotate","enabled":true,"interval":16,"reload":true,"mode":"preset","segments":[{"duration":3000,"actions":[{"type":"rotation","from":0,"to":360}]}]}]' />
```

### 12.2 TimerConfig Fields

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | Unique timer identifier |
| `name` | string | Display name |
| `enabled` | boolean | Bind to component at creation time |
| `runImmediately` | boolean | Request the first callback on the next GUI pass instead of waiting one `interval` |
| `interval` | number | Requested sampling interval in milliseconds; an upper bound on callback frequency, not an animation time unit |
| `reload` | boolean | Loop execution (`custom` mode only; `preset` animations always reload the underlying timer and use `stopOnComplete`) |
| `mode` | enum | `preset` (built-in actions) / `custom` (C callback) |
| `actions` | TimerAction[] | Single-segment animation actions |
| `segments` | AnimationSegment[] | Multi-segment animation; each `duration` is real wall-clock milliseconds |
| `callback` | string | Custom callback function name (`custom` mode) |
| `duration` | number | Total real wall-clock duration in milliseconds |
| `stopOnComplete` | boolean | Stop at the exact endpoint after the total duration; `false` loops from the original time origin |
| `enableLog` | boolean | Enable debug logging |

### 12.3 TimerAction Types

| Type | Description | LVGL Routing |
|------|-------------|--------------|
| `size` | Animate size | `lv_anim` (interpolated) |
| `position` | Animate position | `lv_anim` (interpolated) |
| `opacity` | Animate opacity | `lv_anim` (interpolated) |
| `rotation` | Animate rotation | `lv_anim` (interpolated, pivot centered) |
| `scale` | Animate scale | `lv_anim` (interpolated, pivot centered) |
| `value` | Animate widget value (`hg_progressbar` / `hg_slider`, **LVGL only**) — fields: `fromValue` (default 0), `toValue` (default 100). Maps to `lv_bar_set_value` / `lv_slider_set_value`. Values are clamped to the widget's configured `min`/`max` range by LVGL. | `lv_anim` (interpolated) |
| `switchView` | Switch to another view | `lv_screen_load_anim` (see §13) |
| `changeImage` | Change image source | `lv_timer` (discrete) |
| `imageSequence` | Play image sequence | `lv_timer` (discrete) |
| `visibility` | Toggle visibility | `lv_timer` (discrete) |
| `switchTimer` | Start/stop another timer | `lv_timer` (discrete) |
| `setFocus` | Set focus | `lv_timer` (discrete) |
| `fgColor` | Animate foreground color | `lv_timer` (discrete, ARGB interpolation) |
| `bgColor` | Animate background color | `lv_timer` (discrete, ARGB interpolation) |

### 12.4 LVGL Animation Routing

When `targetEngine` is `lvgl`, actions are split into two buckets:

- **Interpolatable** (`position` / `size` / `opacity` / `rotation` / `scale` / `value`):
  driven by the native `lv_anim` engine. A single-segment timer emits
  self-starting `lv_anim_t` blocks; a multi-segment timer becomes an
  `lv_anim_timeline` whose segments start at accumulated offsets. `position` /
  `size` / `scale` each expand to two scalar anims (x+y / w+h / scale_x+scale_y).
  Unit conversions: rotation degrees → 0.1° (×10), scale `1.0` → `256`, opacity is
  already 0–255. Rotation/scale set `transform_pivot` to the object center.
- **Discrete** (`visibility` / `setFocus` / `changeImage` / `imageSequence` /
  `fgColor` / `bgColor` / `switchTimer`): driven by a frame-driven `lv_timer`
  callback that mirrors HoneyGUI's segment counting model. The callback body is
  emitted into `{design}_lvgl_callbacks.c` inside a protected area (user-editable).

`reload: false` runs the animation once (repeat count = 1, or the discrete timer
pauses on completion); otherwise it repeats infinitely
(`LV_ANIM_REPEAT_INFINITE`). The `interval` field is ignored on
the LVGL interpolated path (LVGL drives by `duration`); it is still used as the tick
period for discrete `lv_timer` callbacks.

---

## 13. View Switch Animations

Transition animations used with `switchView` actions.

### 13.1 Switch Out Styles

| Style | Description |
|-------|-------------|
| `SWITCH_INIT_STATE` | Initial state |
| `SWITCH_OUT_NONE_ANIMATION` | No animation |
| `SWITCH_OUT_TO_LEFT_USE_TRANSLATION` | Slide left |
| `SWITCH_OUT_TO_RIGHT_USE_TRANSLATION` | Slide right |
| `SWITCH_OUT_TO_TOP_USE_TRANSLATION` | Slide up |
| `SWITCH_OUT_TO_BOTTOM_USE_TRANSLATION` | Slide down |
| `SWITCH_OUT_TO_LEFT_USE_CUBE` | Cube rotate left |
| `SWITCH_OUT_TO_RIGHT_USE_CUBE` | Cube rotate right |
| `SWITCH_OUT_TO_TOP_USE_CUBE` | Cube rotate up |
| `SWITCH_OUT_TO_BOTTOM_USE_CUBE` | Cube rotate down |
| `SWITCH_OUT_TO_LEFT_USE_ROTATE` | Rotate left |
| `SWITCH_OUT_TO_RIGHT_USE_ROTATE` | Rotate right |
| `SWITCH_OUT_TO_LEFT_USE_REDUCTION` | Shrink left |
| `SWITCH_OUT_TO_RIGHT_USE_REDUCTION` | Shrink right |
| `SWITCH_OUT_STILL_USE_BLUR` | Static blur |
| `SWITCH_OUT_ANIMATION_FADE` | Fade out |

### 13.2 Switch In Styles

| Style | Description |
|-------|-------------|
| `SWITCH_INIT_STATE` | Initial state |
| `SWITCH_IN_NONE_ANIMATION` | No animation |
| `SWITCH_IN_FROM_LEFT_USE_TRANSLATION` | Slide in from left |
| `SWITCH_IN_FROM_RIGHT_USE_TRANSLATION` | Slide in from right |
| `SWITCH_IN_FROM_TOP_USE_TRANSLATION` | Slide in from top |
| `SWITCH_IN_FROM_BOTTOM_USE_TRANSLATION` | Slide in from bottom |
| `SWITCH_IN_FROM_LEFT_USE_CUBE` | Cube from left |
| `SWITCH_IN_FROM_RIGHT_USE_CUBE` | Cube from right |
| `SWITCH_IN_FROM_LEFT_USE_ROTATE` | Rotate from left |
| `SWITCH_IN_FROM_RIGHT_USE_ROTATE` | Rotate from right |
| `SWITCH_IN_FROM_LEFT_USE_REDUCTION` | Expand from left |
| `SWITCH_IN_FROM_RIGHT_USE_REDUCTION` | Expand from right |
| `SWITCH_IN_STILL_USE_BLUR` | Static blur |
| `SWITCH_IN_ANIMATION_ZOOM` | Zoom in |
| `SWITCH_IN_ANIMATION_FADE` | Fade in |
| `SWITCH_IN_ANIMATION_MOVE_FADE` | Move + fade |
| `SWITCH_IN_ANIMATION_MOVE_FROM_RIGHT` | Move from right |
| `SWITCH_IN_ANIMATION_MOVE_FROM_LEFT` | Move from left |
| `SWITCH_IN_ANIMATION_BOUNCE_FROM_RIGHT` | Bounce from right |
| `SWITCH_IN_ANIMATION_ZOOM_FROM_TOP_LEFT` | Zoom from top-left |
| `SWITCH_IN_ANIMATION_ZOOM_FROM_TOP_RIGHT` | Zoom from top-right |
| `SWITCH_IN_ANIMATION_CENTER_ZOOM_FADE` | Not supported by the engine; treated as `SWITCH_IN_DEPTH_ZOOM` (same for `SWITCH_IN_CENTER_ZOOM_FADE`) |

**Designer transitions** (the old and the new page animate together; `switchOutStyle` is ignored when one is selected):

| Value | Effect | Duration |
|-------|--------|----------|
| `SWITCH_IN_DEPTH_ZOOM` | Depth zoom: the old page shrinks to 0.92 and dims, the new page settles from 1.08 and fades in (open a detail page) | 380 ms |
| `SWITCH_IN_SHEET_UP` | Bottom sheet: the new page springs up from the bottom with an overshoot, the old page shrinks to 0.94 and dims (settings panel, pop-up menu) | 420 ms |
| `SWITCH_IN_CIRCLE_REVEAL` | Circle reveal: a circle in the new page's background colour grows from the touch point to fill the screen, then the new content fades in (open an app) | 420 ms |

- HoneyGUI: direct switches (click, key, message, timer...) generate `hg_view_transition_switch("target", HG_VIEW_TRANSITION_*)`; the implementation lives in `generated/auto_generated_bindings.c` and is only generated when used.
- Swipe gestures (`swipe*` events) are dragged by the engine and fall back to the closest engine style: depth zoom → `SWITCH_IN_ANIMATION_ZOOM`, bottom sheet → `SWITCH_IN_FROM_BOTTOM_USE_TRANSLATION`, circle reveal → `SWITCH_IN_ANIMATION_FADE` (old page `SWITCH_INIT_STATE`).
- LVGL: depth zoom and circle reveal → `LV_SCREEN_LOAD_ANIM_FADE_IN`, bottom sheet → `LV_SCREEN_LOAD_ANIM_OVER_TOP`.
- Quick preview (running the HML directly) does not know these values and shows a plain switch; the compiled simulation is authoritative.
- **Per-element entry**: the new page's direct children no longer move as one block — each gets its own slice in tree order, rising and fading in one after another (depth zoom from 0.1, step 0.055, 12 px rise; bottom sheet 0.12/0.06/16 px; circle reveal from 0.5, after the circle fills the screen). Up to 8 children; the step shrinks automatically so the last one still lands. A widget tagged as a shared element flies on its own and is skipped here.
- Curves: the old page always stays monotonic (`easeOut`); the spring (one overshoot of about 8 %, no second bounce) is applied to the new page's entry only, so depth zoom and bottom sheet settle with a slight overshoot. Circle reveal gets no spring — a shrinking circle would expose the old page underneath.
- **Shared elements**: give one widget in each page the same `sharedTag` attribute. On a switch the old copy is hidden and the new one flies from the old widget's rect and size to its own resting place (on top of the page's own scale/offset, landing at ~80% of the animation, fully opaque throughout). Only the three designer transitions above support this; if a tag appears more than once per page, the extras are ignored.

---

## 14. Code Generation Mapping

The designer generates C source code from HML. The create function depends on the project's
`targetEngine`. `—` = not generated for that engine (unsupported; do not use).

| HML Tag | HoneyGUI Create Function | LVGL Create Function |
|---------|--------------------------|----------------------|
| `hg_view` | `GUI_VIEW_INSTANCE` macro | (view container) |
| `hg_window` | `gui_win_create` | (window container) |
| `hg_button` | `gui_img_create_from_fs` (image-based) | `lv_button_create` |
| `hg_label` | `gui_text_create` / `gui_scroll_text_create` | `lv_label_create` |
| `hg_time_label` | `gui_text_create` (clock) | `lv_label_create` (clock) |
| `hg_timer_label` | `gui_text_create` (timer) | `lv_label_create` (timer) |
| `hg_image` | `gui_img_create_from_fs` | `lv_image_create` |
| `hg_gif` | `gui_gif_create_from_fs` | `lv_gif_create` |
| `hg_video` | `gui_video_create_from_fs` (or `gui_lite_video_create_from_fs` when `useMsv1=true`) | — (unsupported) |
| `hg_streaming` | `gui_stream_create` | — (unsupported) |
| `hg_lottie` | `gui_lottie_create_from_file` | `lv_lottie_create` |
| `hg_3d` | `gui_lite3d_create` | — (unsupported) |
| `hg_arc` | `gui_arc_create` | `lv_arc_create` |
| `hg_circle` | `gui_circle_create` | `lv_obj_create` (circle) |
| `hg_rect` | `gui_rect_create` | `lv_obj_create` (rect) |
| `hg_progress` | custom generator (window + rect/arc/circle children) | — (unsupported) |
| `hg_svg` | `gui_svg_create_from_file` | `lv_image_create` (ThorVG) |
| `hg_list` | `gui_list_create` | `lv_list_create` |
| `hg_glass` | `gui_glass_create_from_fs` | — (unsupported) |
| `hg_particle` | `effect_{type}_create` | — (unsupported) |
| `hg_menu_cellular` | custom generator (`gui_menu_cellular.h`) | — (unsupported) |
| `hg_qbcode` | `gui_qbcode_create` + `gui_qbcode_config` | `lv_qrcode_create` / `lv_barcode_create` |
| `hg_input` | — (unsupported) | `lv_textarea_create` |
| `hg_checkbox` | — (unsupported) | `lv_checkbox_create` |
| `hg_radio` | — (unsupported) | `lv_checkbox_create` (radio) |
| `hg_switch` | — (unsupported) | `lv_switch_create` |
| `hg_slider` | — (unsupported) | `lv_slider_create` |
| `hg_progressbar` | — (unsupported) | `lv_bar_create` |
| `hg_canvas` | — (unsupported) | — (unsupported) |

### Generated File Structure

```
src/
├── ui/
│   ├── {name}_ui.h          # Overwritten on each code generation
│   └── {name}_ui.c          # Overwritten on each code generation
├── callbacks/
│   ├── {name}_callbacks.h    # Auto-extracted declarations
│   └── {name}_callbacks.c    # Protected regions — user code preserved
├── user/
│   ├── {name}_user.h         # Generated once only — never overwritten
│   └── {name}_user.c         # Generated once only — never overwritten
└── SConscript                # Build script (auto-generated)
```

**Protected region syntax** (in `*_callbacks.c`):

```c
/* USER CODE BEGIN callback_name */
// User code here is preserved across regeneration
/* USER CODE END callback_name */
```

### Browser Quick Preview

The browser designer's default simulation ("Quick Preview") does not compile the project: the
HoneyGUI engine parses the HML at run time and refreshes on every save. "Full Simulation" compiles
the generated C like the VS Code simulator. Quick Preview shows the same layout, preset timer
animations, `switchView` / `sendMessage` / `controlTimer` actions and `i18nKey` text as the
generated code, with these gaps (the simulator window lists the ones a project hits):

- Project C code does not run: `callFunction` actions, `custom` timer callbacks, `onMessage`
  handlers, `hg_button` `clickCallback` / `onCallback` / `offCallback`, `hg_view`
  `switchInFunctionName` / `switchOutFunctionName`, `hg_list` user note design functions.
  `hg_streaming` needs its C transporter, so it is not created.
- Not created: `hg_timer_label`, `hg_progress`, `hg_svg`, `hg_qbcode`, `hg_gif`, `hg_glass`,
  `hg_particle`, `hg_menu_cellular`, `hg_3d`, `hg_lottie`.
- Ignored: label `opacity` and gradient, `vAlign="BOTTOM"` (shown as `TOP`), `timeFormat="HH:mm-split"`
  (shown as `HH:mm`), `hg_rect` / `hg_circle` stroke and `buttonMode`, `hg_image` `buttonMode`,
  `hg_arc` `arcGroup`.

These are limits of the preview only; generate HML for the full feature set described in this spec.

---

## 15. Examples

### 15.1 Smartwatch Home Screen

```xml
<?xml version="1.0" encoding="UTF-8"?>
<hml>
    <meta>
        <project name="SmartWatch" appId="com.example.smartwatch"
                 resolution="454x454" pixelMode="RGB565" />
        <author name="Developer" email="dev@example.com" />
    </meta>
    <view>
        <!-- Home screen -->
        <hg_view id="view_home" x="0" y="0" width="454" height="454"
                 entry="true" backgroundColor="#000000" zIndex="0">

            <!-- Background image -->
            <hg_image id="img_bg" x="0" y="0" width="454" height="454"
                      src="assets/watchface_bg.png" zIndex="0" />

            <!-- Time display -->
            <hg_time_label id="lbl_time" x="127" y="160" width="200" height="70"
                           timeFormat="HH:mm" fontSize="56" color="#FFFFFF"
                           hAlign="CENTER" fontFile="/NotoSansSC-Medium.ttf" zIndex="1"
                           characterSets='[{"type":"string","value":"0123456789:- "}]' />

            <!-- Date display -->
            <hg_time_label id="lbl_date" x="152" y="230" width="150" height="30"
                           timeFormat="MM-DD HH:mm" fontSize="18" color="#AAAAAA"
                           hAlign="CENTER" fontFile="/NotoSansSC-Medium.ttf" zIndex="2"
                           characterSets='[{"type":"string","value":"0123456789:- "}]' />

            <!-- Steps arc -->
            <hg_arc id="arc_steps" x="179" y="300" width="96" height="96"
                    radius="40" startAngle="0" endAngle="270"
                    strokeWidth="8" color="#4CAF50" zIndex="3" />


        </hg_view>

        <!-- Menu screen -->
        <hg_view id="view_menu" x="545" y="0" width="454" height="454"
                 backgroundColor="#1a1a1a" zIndex="1">



            <hg_list id="list_menu" x="77" y="77" width="300" height="300"
                     direction="VERTICAL" style="LIST_CLASSIC"
                     itemWidth="300" itemHeight="80" space="10"
                     noteNum="4" autoAlign="true" inertia="true" zIndex="1">
                <hg_list_item id="item_0" x="0" y="0" width="300" height="80">
                    <hg_image id="icon_settings" x="20" y="15" width="50" height="50"
                              src="assets/icon_settings.png" zIndex="0" />
                    <hg_label id="lbl_settings" x="90" y="25" width="190" height="30"
                              text="Settings" fontSize="20" color="#FFFFFF" fontFile="/NotoSansSC-Medium.ttf" zIndex="1" />
                </hg_list_item>
                <hg_list_item id="item_1" x="0" y="0" width="300" height="80">
                    <hg_image id="icon_health" x="20" y="15" width="50" height="50"
                              src="assets/icon_health.png" zIndex="0" />
                    <hg_label id="lbl_health" x="90" y="25" width="190" height="30"
                              text="Health" fontSize="20" color="#FFFFFF" fontFile="/NotoSansSC-Medium.ttf" zIndex="1" />
                </hg_list_item>
            </hg_list>
        </hg_view>
    </view>
</hml>
```

### 15.2 Image with Animation

```xml
<hg_image id="img_logo" x="177" y="177" width="100" height="100"
          src="assets/logo.png" zIndex="10"
          timers='[{
              "id": "timer_rotate",
              "name": "Spin",
              "enabled": true,
              "interval": 16,
              "reload": true,
              "mode": "preset",
              "segments": [{
                  "duration": 3000,
                  "actions": [{ "type": "rotation", "from": 0, "to": 360 }]
              }]
          }]' />
```



### 15.3 Swipe Navigation Between Views

```xml
<hg_view id="view_page1" x="0" y="0" width="454" height="454" entry="true">
    <events>
        <event type="onSwipeLeft">
            <action type="switchView" target="view_page2"
                    switchOutStyle="SWITCH_OUT_TO_LEFT_USE_TRANSLATION"
                    switchInStyle="SWITCH_IN_FROM_RIGHT_USE_TRANSLATION" />
        </event>
    </events>
    <hg_label id="lbl_p1" x="150" y="210" width="154" height="34"
              text="Page 1 - Swipe Left" fontSize="20" color="#FFFFFF" hAlign="CENTER" fontFile="/NotoSansSC-Medium.ttf" />
</hg_view>

<hg_view id="view_page2" x="545" y="0" width="454" height="454">
    <events>
        <event type="onSwipeRight">
            <action type="switchView" target="view_page1"
                    switchOutStyle="SWITCH_OUT_TO_RIGHT_USE_TRANSLATION"
                    switchInStyle="SWITCH_IN_FROM_LEFT_USE_TRANSLATION" />
        </event>
    </events>
    <hg_label id="lbl_p2" x="150" y="210" width="154" height="34"
              text="Page 2 - Swipe Right" fontSize="20" color="#FFFFFF" hAlign="CENTER" fontFile="/NotoSansSC-Medium.ttf" />
</hg_view>
```

---


## Attribute Classification Reference

The HML parser categorizes XML attributes into the following buckets:

### Style Attributes
`color`, `backgroundColor`, `fontWeight`, `border`, `borderRadius`, `padding`, `margin`, `overflow`, `title`, `titleBarHeight`, `titleBarColor`, `radius`, `startAngle`, `endAngle`, `strokeWidth`, `strokeColor`, `fillColor`, `showBackground`, `itemWidth`, `itemHeight`, `direction`, `style`, `space`, `cardStackLocation`, `circleRadius`, `transform`, `align`, `hAlign`, `vAlign`, `letterSpacing`, `lineSpacing`, `wordWrap`, `wordBreak`, `useGradient`, `gradientType`, `gradientDirection`, `gradientBox`, `opacity`, `glowEnabled`, `glowColor`, `glowOpacity`, `glowBlur`, `shadowEnabled`, `shadowColor`, `shadowOpacity`, `shadowBlur`, `shadowSpread`, `shadowDirection`, `shadowDistance`

### Data Attributes
`text`, `i18nKey`, `src`, `value`, `placeholder`, `options`, `min`, `max`, `step`, `checked`, `selected`, `noteNum`, `autoAlign`, `inertia`, `loop`, `createBar`, `enableAreaDisplay`, `keepNoteAlive`, `offset`, `outScope`, `fontFile`, `timeFormat`, `enableScroll`, `scrollDirection`, `scrollReverse`, `scrollStartOffset`, `scrollEndOffset`, `scrollInterval`, `scrollDuration`, `fontType`, `renderMode`, `fontSize`, `characterSets`, `residentMemory`, `animateStep`, `entranceAnim`, `entranceDuration`, `entranceStagger`, `entranceBounce`, `entranceFade`, `pressEffect`, `toggleMode`, `imageOn`, `imageOff`, `initialState`, `onCallback`, `offCallback`, `movable`, `click`,   `blendMode`, `fgColor`, `bgColor`, `highQuality`, `needClip`, `isTimerLabel`, `timerType`, `timerFormat`, `timerInitialValue`, `timerAutoStart`, `timers`, `progressMode`, `fillStart`, `segmentCount`, `segmentGap`, `arcStartAngle`, `arcSweepAngle`, `arcDirection`, `arcStrokeWidth`, `arcSegmentGap`, `spinArcLen`, `spinPeriod`, `slideLengthPercent`, `spinAutostart`, `showTrack`, `activeColor`, `inactiveColor`, `activeOpacity`, `inactiveOpacity`, `colorMode`, `thresholdLow`, `thresholdHigh`, `zoneLowColor`, `zoneMidColor`, `zoneHighColor`, `showValueLabel`, `valueLabelFormat`, `valueLabelColor`, `valueLabelOffsetX`, `valueLabelOffsetY`

### Meta Attributes
`id`, `name`, `x`, `y`, `width`, `height`, `visible`, `enabled`, `locked`, `zIndex`, `parent`

### Event Attributes
Any attribute prefixed with `on` (except data-whitelisted ones like `onCallback`, `offCallback`).
