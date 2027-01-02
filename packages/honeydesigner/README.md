# @realmcu/honeydesigner

Command line tools for [HoneyDesigner](https://github.com/realmcu/HoneyDesigner): a headless
generator that turns a HoneyGUI (HML) project into C code, converts its assets and packs romfs
without VS Code, the standalone web designer, and the MCP server for AI tools. Requires Node.js
18 or later.

## Code generation

```sh
npx @realmcu/honeydesigner generate <project-dir>
```

Or install it globally and run `honeydesigner`:

```sh
npm install -g @realmcu/honeydesigner
honeydesigner generate <project-dir>
honeydesigner --help
```

`<project-dir>` is the folder containing `project.json`, `ui/` and `assets/`; it defaults to the
current directory.

Options:

| Option | Description |
|--------|-------------|
| `--no-code` | Only convert assets and pack romfs, do not generate C code |
| `--no-romfs` | Only generate C code, do not convert assets or pack romfs |
| `--build` | Compile the simulator with scons after generating (needs `--lib-sim` or `HONEYGUI_LIB_SIM`) |
| `--lib-sim <dir>` | Simulation toolchain folder (`lib/sim` in the HoneyDesigner repository) |
| `--quiet` | Only print errors |
| `--json` | Print a single JSON report on stdout (progress goes to stderr) for host tools |

## Web designer

Start the local host + browser designer without VS Code or the DSH plugin:

```sh
npx @realmcu/honeydesigner web --workspace <project-dir>
```

It serves the web designer at `http://127.0.0.1:39300/` and prints the URL. The local Node host
manages project files and runs full simulation with local `scons` + `gcc/g++`, launching the native
SDL simulator window. Quick preview uses the bundled browser engine. Options:

| Option | Description |
|--------|-------------|
| `--workspace <dir>` | HoneyGUI project directory; defaults to the current directory when it contains `project.json` |
| `--port <port>` | Listen port (default `39300`; automatically tries the next port when busy) |
| `--open` | Open the URL in the system default browser after startup |

Full simulation requires `scons` and `gcc/g++` in `PATH` (Windows: MinGW-w64; Linux:
build-essential). If no project is passed, the launcher page can pick a local project directory.
The package does not bundle the browser WebAssembly compiler.

## MCP server

Run the stdio MCP server for external AI tools (Claude Code, Codex, Cursor and other MCP clients):

```sh
npx @realmcu/honeydesigner mcp
```

Example MCP configuration:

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

The server reads the live selection in the VS Code or web designer and exposes HML validation,
code generation, builds and simulation. Users of the VS Code extension do not need this: the
extension ships the same server and writes `.mcp.json` automatically. The npm command is for the
web designer when the extension is not installed.

## Outputs

Written inside the project folder:

| Path | Content |
|------|---------|
| `src/` | Generated C code |
| `build/assets/` | Converted assets (images / fonts / ...) |
| `build/assets/version.txt` | Asset pack id checked by the generated code |
| `build/app_romfs.c` | romfs C source |
| `build/app_romfs_<base>.bin` | romfs binary image (for UART download / flashing) |
| `build/ui_resource.h` | File name to resource address macros |
| `build/groups/<group>/...` | Per-group romfs for resource-group projects |

## Notes

* Videos need `ffmpeg` in `PATH`; image/font projects do not.
* The output is byte-for-byte identical to the HoneyDesigner "Simulate" pipeline.
* The version number matches the HoneyDesigner VS Code extension; see the
  [repository](https://github.com/realmcu/HoneyDesigner) for the full project.

## License

MIT
