# HoneyDesigner

Visual Embedded GUI Designer | Drag & Drop → Auto-generate C Code → Compile & Simulate

---

## Features

| Category | Content |
|----------|---------|
| **Design** | Drag & drop visual designer with live preview |
| **Components** | Buttons, labels, images, inputs, progress bars, sliders, video, 3D models |
| **Code** | HML → C code generation with user code protection |
| **Simulation** | One-click compile & run, works offline |
| **Resources** | Image/font/video/3D model converters |

## Installation

Search VSCode Marketplace for **"HoneyDesigner"** → Install

## Web Version

Try it in the browser without installing anything: **https://realmcu.github.io/HoneyDesigner/**

- Design HML and generate HoneyGUI / LVGL C code in Chrome, Edge or Firefox
- Projects are stored in the browser; import and export them as ZIP. In Chrome and Edge you can also open a local project folder directly
- Works offline after the first visit and can be installed as an app from the address bar
- HoneyGUI simulation runs in the browser too (quick preview needs no compile; full simulation compiles the project C code in a worker)
- UART flashing, LVGL simulation and the standalone resource-conversion tool need the VS Code extension: export the project as ZIP and open it in VS Code

## Command Line

Generate C code and romfs from a HoneyGUI project without VS Code:

```sh
npx @realmcu/honeydesigner generate <project-dir>
```

Or install globally (`npm install -g @realmcu/honeydesigner`) and run `honeydesigner generate <project-dir>`.
Needs Node 18+; see [npm](https://www.npmjs.com/package/@realmcu/honeydesigner) for options and outputs.

Run the MCP server for external AI tools (Claude Code, Codex, Cursor, etc.):

```sh
npx @realmcu/honeydesigner mcp
```

Start the standalone web designer locally:

```sh
npx @realmcu/honeydesigner web --workspace <project-dir>
```

Full simulation uses local `scons` and `gcc/g++`; quick preview runs in the browser.

## Quick Start

| Step | Action |
|------|--------|
| 1 | New Project - Click HoneyDesigner icon in sidebar |
| 2 | Design - Double-click .hml file, drag components to canvas |
| 3 | Run - Click ▶ Compile & Simulate in toolbar |

## Resource Conversion

`Ctrl+Shift+P → HoneyDesigner: Resource Conversion Tools`

| Type | Input | Output |
|------|-------|--------|
| Image | PNG, JPG, BMP | BIN |
| Font | TTF, OTF | BIN |
| 3D | OBJ, GLTF, GLB | BIN |
| Video | MP4, AVI, MOV | MP4 (H.264) |

## Project Config

**project.json**
```json
{ "name": "my-project", "resolution": "480X272" }
```

## License

MIT

## Links

- [HoneyGUI SDK](https://github.com/realmcu/HoneyGUI)
- [Report Issues](https://github.com/realmcu/HoneyDesigner/issues)
- [Release Guide](RELEASING.md)
