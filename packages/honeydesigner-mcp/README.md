# honeydesigner-mcp

MCP server for [HoneyDesigner](https://github.com/realmcu/HoneyDesigner), the visual designer for HoneyGUI and LVGL embedded UIs.

It lets an AI tool on your computer (Claude Code, Codex, Cursor, and other MCP clients) read the control you selected in the designer, so you can say "move this up 4px" without a screenshot or a component id. It also exposes HML validation, code generation and builds from the VS Code extension.

## Do I need this package?

- **You use the HoneyDesigner VS Code extension**: no. The extension ships the same server and writes `.mcp.json` into your project when you open it. Approve it once in your AI tool.
- **You only use the HoneyDesigner web designer in the browser**: yes. A web page cannot open a local port, so the AI tool needs this local server to reach the page.

Requires Node.js 18 or later.

## Setup

Add it to your AI tool's MCP configuration. For Claude Code, put this in `.mcp.json` in your project folder:

```json
{
  "mcpServers": {
    "honeydesigner-mcp": {
      "command": "npx",
      "args": ["-y", "honeydesigner-mcp@latest"]
    }
  }
}
```

`@latest` makes the AI tool pick up new versions when it starts the server. Other MCP clients use the same `command` and `args`.

## Connecting the web designer

1. Ask your AI tool: "What is selected?"
2. The first time, it answers with a 6-digit pairing code.
3. In the web designer, click **Connect to External AI** in the top bar and enter the code.
4. Select a control and ask again.

The pairing code is only readable by programs on your computer. Other web pages cannot get it, connect, or read your selection. When the AI tool restarts it uses a new code, so connect the page again.

## Tools

| Tool | What it does |
|------|--------------|
| `get_current_selection` | The controls selected right now: id, type, parent, position, and whether there are unsaved changes |
| `validate_hml` | Validate an HML file (VS Code extension) |
| `get_diagnostics` | Latest validation results for the project (VS Code extension) |
| `generate_code` | Generate C code from HML (VS Code extension) |
| `build` / `build_status` | Compile and collect structured diagnostics (VS Code extension) |
| `run_simulation` / `stop_simulation` | Run or stop the simulator (VS Code extension) |

## Ports

- `38912`: HoneyDesigner VS Code extension API. Override with `HONEYGUI_API_PORT`.
- `38913`: web designer session bridge, started by this server. Override with `HONEYGUI_BRIDGE_PORT`.

Both listen on `127.0.0.1` only.

## License

MIT
