# Simulator runtime inspect module

`hd_inspect.c` is compiled into the simulator executable by the build step
(`BuildCore.setupBuildDir` copies it into `build/` and adds it to the generated
SConscript). It exposes the running UI over a local HTTP API so an external
agent can verify what the simulator actually shows and how it reacts to touch.

## Enabling

The module is inert unless the environment variable `HONEYGUI_INSPECT_PORT` is
set when the simulator starts:

| Value | Meaning |
|---|---|
| unset / empty / `off` | disabled, nothing is hooked |
| `0` | pick a free port |
| `1..65535` | listen on that port |

It listens on `127.0.0.1` only. When ready it prints `[hd_inspect] port=<n>`
to stdout and writes the port to `./hd_inspect.port` (in the simulator's
working directory, i.e. the build directory).

## Endpoints

| Request | Description |
|---|---|
| `GET /health` | `{"ok":true,"version":1,"screen":{...},"view":"...","frame":N,"port":N}` |
| `GET /state[?id=<widget>&depth=<n>&visibleOnly=1]` | Live widget tree; `id` returns matching subtrees under `matches` |
| `POST /tap` `{"id":"..."}` or `{"x":..,"y":..}`, optional `"holdMs"` | Press + release at the widget center, then wait for the screen to settle |
| `POST /drag` `{"from":{...},"to":{...},"durationMs":..}` | Press at `from`, move to `to`, release, then wait for settle |
| `POST /wait` `{"ms":..}` or `{"settle":true,"timeoutMs":..}` | Sleep or wait until the screen stops changing |
| `GET /screenshot[?id=<widget>` or `rect=x,y,w,h]` | Raw RGBA8888 frame bytes; headers `X-Width`, `X-Height` |

Gesture calls reply with:

```json
{"ok":true,"target":{"id":"btn_ok","rect":[x,y,w,h],"center":[cx,cy],"hit":"btn_ok"},
 "settled":{"stable":true,"frames":4,"ms":69,"fps":59}}
```

`settled.stable` is false when the screen kept redrawing past the timeout
(continuous animations). Errors use `{"error":{"code":"...","message":"..."}}`
with codes such as `NOT_FOUND`, `NOT_VISIBLE`, `OUT_OF_SCREEN`, `BAD_REQUEST`.

Node fields in `/state`: `id` (widget name), `type`, `rect` (absolute screen
position, transforms applied), `rel` (parent-relative x/y/w/h), `hidden`,
`active`, `opacity`, `text` (text widgets, UTF-8) and `children` (draw order).

## How it works

- `GUI_INIT_APP_EXPORT(hd_inspect_init)` registers the module on the GUI server
  thread before the main loop starts.
- `gui_register_server_hook()` provides the per-loop hook that runs commands on
  the GUI thread, ahead of `tp_algo_process()` and `gui_fb_disp()`.
- The touch port function `gui_get_indev()->tp_get_data` is wrapped to feed
  synthetic `gui_touch_port_data_t` frames during a gesture (same path as real
  touch input).
- `gui_get_dc()->lcd_update` is wrapped to count drawn frames; the settle check
  waits until no frame was drawn for a few loop ticks.
- Frames are read from the SDL port's `customSurface` (RGBA-converted per pixel).

The module depends on the shipped engine headers only; if an upstream engine
change breaks it, compiling the simulator will fail at that file.
