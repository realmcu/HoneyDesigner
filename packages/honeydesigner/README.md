# @realmcu/honeydesigner

Headless command line generator for [HoneyDesigner](https://github.com/realmcu/HoneyDesigner):
turn a HoneyGUI (HML) project into C code, convert its assets and pack romfs, without VS Code,
`npm install` or Python. Requires Node.js 18 or later.

## Usage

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
