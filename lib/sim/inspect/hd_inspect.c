/*
 * Copyright (c) 2026, Realtek Semiconductor Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/*
 * hd_inspect.c - runtime inspection server for the HoneyGUI simulator.
 *
 * Compiled into the simulator executable by the designer's build step (the
 * source is copied into the build directory as hd_inspect.c). It lets an
 * external agent read the live widget tree, inject touch gestures and grab
 * the rendered frame without flashing a board.
 *
 * Enabled only when the environment variable HONEYGUI_INSPECT_PORT is set:
 *      0          pick a free port
 *      1..65535   listen on that port
 * Unset or invalid: nothing is hooked and the simulator behaves as before.
 *
 * Transport: plain HTTP/1.0 on 127.0.0.1, one request per connection.
 *   GET  /health
 *   GET  /state[?id=<widget>&depth=<n>&visibleOnly=1]
 *   POST /tap     {"id":"..."} | {"x":..,"y":..} [, "holdMs":..]
 *   POST /drag    {"from":{...},"to":{...},"durationMs":..}
 *   POST /wait    {"ms":..} | {"settle":true,"timeoutMs":..}
 *   GET  /screenshot[?id=<widget>|rect=x,y,w,h]   -> raw RGBA8888
 *
 * On startup the chosen port is printed to stdout as
 *   [hd_inspect] port=<n>
 * and written to ./hd_inspect.port (the simulator's working directory).
 *
 * Everything runs through public engine interfaces only:
 *   - gui_register_server_hook()  runs on the GUI thread once per server loop
 *   - gui_get_indev()->tp_get_data replaced to feed synthetic touch data
 *   - gui_get_dc()->lcd_update replaced to count drawn frames (settle check)
 */

#include <stdio.h>
#include <stdlib.h>
#include <stdarg.h>
#include <string.h>
#include <stdint.h>
#include <stdbool.h>
#include <time.h>
#include <pthread.h>

#ifdef _WIN32
#include <winsock2.h>
#include <ws2tcpip.h>
typedef SOCKET hd_socket_t;
#define HD_INVALID_SOCKET INVALID_SOCKET
#define hd_close_socket closesocket
static void hd_socket_init(void)
{
    WSADATA wsa;
    WSAStartup(MAKEWORD(2, 2), &wsa);
}
#else
#include <sys/socket.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#include <unistd.h>
typedef int hd_socket_t;
#define HD_INVALID_SOCKET (-1)
#define hd_close_socket close
static void hd_socket_init(void) {}
#endif

#include <SDL.h>

#include "guidef.h"
#include "gui_components_init.h"
#include "gui_server.h"
#include "gui_api_dc.h"
#include "gui_api_indev.h"
#include "gui_api_os.h"
#include "gui_obj.h"
#include "gui_obj_type.h"
#include "gui_matrix.h"
#include "gui_view.h"
#include "gui_fb.h"
#include "def_fb.h"
#include "def_input.h"
#include "tp_algo.h"
#include "gui_text.h"

/* Frame buffer owned by the SDL port (sdl_driver.c, non-static on purpose). */
extern SDL_Surface *customSurface;

/*============================================================================*
 *                                Constants
 *============================================================================*/

#define HD_INSPECT_VERSION      1
#define HD_MAX_ID               96
#define HD_MAX_DEPTH            64
#define HD_STABLE_TICKS         3
#define HD_DEFAULT_TIMEOUT_MS   1000
#define HD_WAIT_DEFAULT_MS      2000
#define HD_REQUEST_TIMEOUT_MS   15000
#define HD_REQ_BUF_SIZE         65536

#define HD_ST_IDLE     0
#define HD_ST_PENDING  1
#define HD_ST_RUNNING  2
#define HD_ST_DONE     3

/*============================================================================*
 *                                Types
 *============================================================================*/

typedef struct
{
    char *data;
    size_t len;
    size_t cap;
} hd_sb_t;

typedef enum
{
    HD_OP_NONE = 0,
    HD_OP_HEALTH,
    HD_OP_STATE,
    HD_OP_TAP,
    HD_OP_DRAG,
    HD_OP_WAIT,
    HD_OP_SCREENSHOT,
} hd_op_t;

typedef struct
{
    hd_op_t op;

    bool has_id;
    char id[HD_MAX_ID];

    bool has_xy;
    int x;
    int y;

    bool has_rect;
    int rx, ry, rw, rh;

    bool has_hold;
    int hold_ms;

    bool from_set;
    bool from_has_id;
    char from_id[HD_MAX_ID];
    bool from_has_xy;
    int fx, fy;

    bool to_set;
    bool to_has_id;
    char to_id[HD_MAX_ID];
    bool to_has_xy;
    int tx, ty;

    int duration_ms;

    int wait_ms;
    bool settle;
    bool has_settle_timeout;
    int timeout_ms;

    int depth;           /* max depth from the root, 0 = root only */
    bool visible_only;
} hd_req_t;

typedef struct
{
    int status;
    char content_type[48];
    char *body;
    size_t len;
    int img_w;
    int img_h;
} hd_res_t;

typedef enum
{
    HD_GS_IDLE = 0,
    HD_GS_PRESS,
    HD_GS_DRAG,
    HD_GS_RELEASE_TAIL,
    HD_GS_SETTLE,
    HD_GS_WAIT_MS,
} hd_gesture_t;

/*============================================================================*
 *                                Variables
 *============================================================================*/

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_cv = PTHREAD_COND_INITIALIZER;
static int g_state = HD_ST_IDLE;
static hd_req_t g_req;
static hd_res_t g_res;

/* Synthetic touch source. Read and written on the GUI thread only. */
static gui_touch_port_data_t g_inject;
static bool g_inject_active = false;
static gui_touch_port_data_t *(*g_orig_tp_get_data)(void) = NULL;

/* Drawn-frame counter (lcd_update wrapper), written on the GUI thread. */
static void (*g_orig_lcd_update)(gui_dispdev_t *) = NULL;
static volatile uint32_t g_draw_count = 0;
static uint32_t g_prev_draw_count = 0;
static int g_idle_ticks = 0;

/* Gesture / wait state machine, advanced by hd_inspect_tick(). */
static hd_gesture_t g_gs = HD_GS_IDLE;
static uint32_t g_phase_start_ms = 0;
static uint32_t g_settle_start_ms = 0;
static uint32_t g_settle_start_draw = 0;
static int g_stable_ticks = 0;
static uint32_t g_last_draw_seen = 0;
static int g_timeout_ms = HD_DEFAULT_TIMEOUT_MS;
static uint32_t g_wait_deadline_ms = 0;

static bool g_has_target = false;
static char g_target_id[HD_MAX_ID];
static int g_target_rect[4];
static int g_target_center[2];
static char g_target_hit[HD_MAX_ID];

static int g_port = 0;

/*============================================================================*
 *                            String builder
 *============================================================================*/

static void sb_init(hd_sb_t *sb)
{
    sb->data = NULL;
    sb->len = 0;
    sb->cap = 0;
}

static void sb_free(hd_sb_t *sb)
{
    free(sb->data);
    sb->data = NULL;
    sb->len = 0;
    sb->cap = 0;
}

static bool sb_reserve(hd_sb_t *sb, size_t extra)
{
    if (sb->len + extra + 1 <= sb->cap)
    {
        return true;
    }
    size_t cap = sb->cap ? sb->cap : 256;
    while (cap < sb->len + extra + 1)
    {
        cap *= 2;
    }
    char *next = (char *)realloc(sb->data, cap);
    if (!next)
    {
        return false;
    }
    sb->data = next;
    sb->cap = cap;
    return true;
}

static void sb_append_n(hd_sb_t *sb, const char *s, size_t n)
{
    if (!s || !sb_reserve(sb, n))
    {
        return;
    }
    memcpy(sb->data + sb->len, s, n);
    sb->len += n;
    sb->data[sb->len] = '\0';
}

static void sb_append(hd_sb_t *sb, const char *s)
{
    sb_append_n(sb, s, strlen(s));
}

static void sb_appendf(hd_sb_t *sb, const char *fmt, ...)
{
    char tmp[256];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(tmp, sizeof(tmp), fmt, ap);
    va_end(ap);
    if (n < 0)
    {
        return;
    }
    if ((size_t)n < sizeof(tmp))
    {
        sb_append_n(sb, tmp, (size_t)n);
        return;
    }
    char *big = (char *)malloc((size_t)n + 1);
    if (!big)
    {
        return;
    }
    va_start(ap, fmt);
    vsnprintf(big, (size_t)n + 1, fmt, ap);
    va_end(ap);
    sb_append_n(sb, big, (size_t)n);
    free(big);
}

static void sb_json_str(hd_sb_t *sb, const char *s)
{
    sb_append(sb, "\"");
    if (s)
    {
        for (const unsigned char *p = (const unsigned char *)s; *p; p++)
        {
            unsigned char c = *p;
            if (c == '"' || c == '\\')
            {
                char esc[2] = {'\\', (char)c};
                sb_append_n(sb, esc, 2);
            }
            else if (c == '\n')
            {
                sb_append(sb, "\\n");
            }
            else if (c == '\r')
            {
                sb_append(sb, "\\r");
            }
            else if (c == '\t')
            {
                sb_append(sb, "\\t");
            }
            else if (c < 0x20)
            {
                sb_appendf(sb, "\\u%04x", (unsigned)c);
            }
            else
            {
                sb_append_n(sb, (const char *)p, 1);
            }
        }
    }
    sb_append(sb, "\"");
}

/*============================================================================*
 *                          Widget tree helpers
 *============================================================================*/

static void obj_type_name(uint32_t type, char *out, size_t n)
{
#define CASE_T(t) case t: snprintf(out, n, #t); return
    switch (type)
    {
        CASE_T(SCREEN);
        CASE_T(WINDOW);
        CASE_T(TABVIEW);
        CASE_T(TAB);
        CASE_T(CURTAINVIEW);
        CASE_T(CURTAIN);
        CASE_T(IMAGE);
        CASE_T(BUTTON);
        CASE_T(ICONLIST);
        CASE_T(ICON);
        CASE_T(IMAGE_FROM_MEM);
        CASE_T(TEXTBOX);
        CASE_T(SCROLLTEXTBOX);
        CASE_T(SEEKBAR);
        CASE_T(PROGRESSBAR);
        CASE_T(CLICKSWITCH);
        CASE_T(PAGE);
        CASE_T(SCROLL_WHEEL);
        CASE_T(PAGEBAR);
        CASE_T(RETURNWIDGET);
        CASE_T(RECTANGLE);
        CASE_T(WINDOWWITHBORDER);
        CASE_T(CANVAS);
        CASE_T(VG_LITE_CLOCK);
        CASE_T(CUBE);
        CASE_T(GRID);
        CASE_T(RADIO);
        CASE_T(RADIOSWITCH);
        CASE_T(MACRO_CANVAS_ARC);
        CASE_T(JAVASCRIPT);
        CASE_T(MOVIE);
        CASE_T(IMAGE_SCOPE);
        CASE_T(CARDVIEW);
        CASE_T(CARD);
        CASE_T(PAGELIST);
        CASE_T(PAGELISTVIEW);
        CASE_T(MACRO_ANIMATETRANSFORM);
        CASE_T(HONEYCOMB_LIST);
        CASE_T(WHEEL_LIST);
        CASE_T(QRCODE);
        CASE_T(GALLERY);
        CASE_T(TURN_TABLE);
        CASE_T(KEYBOARD);
        CASE_T(MACRO_MOTORIZED_CURTAIN);
        CASE_T(MULTI_LEVEL);
        CASE_T(U8G2);
        CASE_T(MACRO_ONCLICK);
        CASE_T(MACRO_BACKICON);
        CASE_T(CANVAS_IMG);
        CASE_T(VG_LITE_SOCCER);
        CASE_T(SLIDER);
        CASE_T(MACRO_ONCHANGE);
        CASE_T(TYPE_SCROLL_WHEEL_NEW);
        CASE_T(MACRO_ONON);
        CASE_T(MACRO_ONOFF);
        CASE_T(MACRO_ONLOAD);
        CASE_T(MACRO_CALENDAR);
        CASE_T(MACRO_CIRCLE);
        CASE_T(MACRO_SECTOR);
        CASE_T(MACRO_ROUNDED_RECT);
        CASE_T(MACRO_ONTIME);
        CASE_T(MACRO_COMBO);
        CASE_T(MACRO_PAGE_LIST_NEW);
        CASE_T(MACRO_ON_PERIPHERAL);
        CASE_T(GUI_VENDOR_TYPE);
        CASE_T(MACRO_CHART);
        CASE_T(VIEW);
        CASE_T(MACRO_ONCOMPLETE);
        CASE_T(MACRO_KEY);
        CASE_T(MACRO_ONSELECT);
        CASE_T(LIST);
        CASE_T(LIST_NOTE);
        CASE_T(MENU_CELLULAR);
        CASE_T(CARD_LIST);
        CASE_T(CARD_LIST_SLOT);
    default:
        snprintf(out, n, "TYPE_%u", (unsigned)type);
        return;
    }
#undef CASE_T
}

static void obj_screen_size(int *w, int *h)
{
    gui_dispdev_t *dc = gui_get_dc();
    if (dc && dc->screen_width > 0 && dc->screen_height > 0)
    {
        *w = dc->screen_width;
        *h = dc->screen_height;
        return;
    }
    if (customSurface)
    {
        *w = customSurface->w;
        *h = customSurface->h;
        return;
    }
    *w = 0;
    *h = 0;
}

/*
 * Screen-space bounding box of a widget. obj->matrix only carries the widget's
 * own transform in current engines; the parent chain offsets come from
 * gui_obj_absolute_xy(). When the engine has already rendered the widget,
 * last_render_rect is the most accurate (post-transform, expanded) rectangle,
 * so prefer it when valid.
 */
static void obj_abs_rect(gui_obj_t *obj, int *x, int *y, int *w, int *h)
{
    if (obj->last_render_rect.x2 >= obj->last_render_rect.x1 &&
        obj->last_render_rect.y2 >= obj->last_render_rect.y1)
    {
        *x = obj->last_render_rect.x1;
        *y = obj->last_render_rect.y1;
        *w = obj->last_render_rect.x2 - obj->last_render_rect.x1 + 1;
        *h = obj->last_render_rect.y2 - obj->last_render_rect.y1 + 1;
        return;
    }
    int ax = 0;
    int ay = 0;
    gui_obj_absolute_xy(obj, &ax, &ay);
    *x = ax;
    *y = ay;
    *w = obj->w;
    *h = obj->h;
}

static bool obj_is_visible(gui_obj_t *obj)
{
    for (gui_obj_t *o = obj; o; o = o->parent)
    {
        if (o->hidden)
        {
            return false;
        }
    }
    return true;
}

/* Text widgets (gui_text_t) keep a UTF-8 pointer + byte length. */
static bool obj_extract_text(gui_obj_t *obj, char *out, size_t n)
{
    out[0] = '\0';
    if (!obj || (obj->type != TEXTBOX && obj->type != SCROLLTEXTBOX))
    {
        return false;
    }
    gui_text_t *txt = (gui_text_t *)obj;
    if (!txt->content || txt->charset != UTF_8)
    {
        return false;
    }
    size_t cap = n - 1;
    if (txt->len > 0 && txt->len < cap)
    {
        cap = txt->len;
    }
    if (cap > 512)
    {
        cap = 512;
    }
    const char *src = (const char *)txt->content;
    size_t copy = 0;
    while (copy < cap && src[copy] != '\0')
    {
        copy++;
    }
    /* Do not cut a UTF-8 sequence in half. */
    while (copy > 0 && copy < cap && ((unsigned char)src[copy] & 0xC0) == 0x80)
    {
        copy--;
    }
    memcpy(out, src, copy);
    out[copy] = '\0';
    return true;
}

static void emit_node(hd_sb_t *sb, gui_obj_t *obj, int depth, int max_depth, bool visible_only)
{
    char tname[40];
    char text[520];

    sb_append(sb, "{\"id\":");
    sb_json_str(sb, obj->name ? obj->name : "");
    obj_type_name(obj->type, tname, sizeof(tname));
    sb_append(sb, ",\"type\":");
    sb_json_str(sb, tname);
    int x, y, w, h;
    obj_abs_rect(obj, &x, &y, &w, &h);
    sb_appendf(sb, ",\"rect\":[%d,%d,%d,%d]", x, y, w, h);
    sb_appendf(sb, ",\"rel\":[%d,%d,%d,%d]", (int)obj->x, (int)obj->y, (int)obj->w, (int)obj->h);
    sb_appendf(sb, ",\"hidden\":%s,\"active\":%s,\"opacity\":%u",
               obj->hidden ? "true" : "false",
               obj->active ? "true" : "false",
               (unsigned)obj->opacity_value);
    if (obj_extract_text(obj, text, sizeof(text)))
    {
        sb_append(sb, ",\"text\":");
        sb_json_str(sb, text);
    }
    sb_append(sb, ",\"children\":[");
    if (depth < max_depth && depth < HD_MAX_DEPTH)
    {
        bool first = true;
        gui_node_list_t *node;
        gui_list_for_each(node, &obj->child_list)
        {
            gui_obj_t *child = gui_list_entry(node, gui_obj_t, brother_list);
            if (visible_only && child->hidden)
            {
                continue;
            }
            if (!first)
            {
                sb_append(sb, ",");
            }
            first = false;
            emit_node(sb, child, depth + 1, max_depth, visible_only);
        }
    }
    sb_append(sb, "]}");
}

static void emit_root_node(hd_sb_t *sb, int max_depth, bool visible_only)
{
    gui_obj_t *root = gui_obj_get_root();
    int sw = 0, sh = 0;
    obj_screen_size(&sw, &sh);
    sb_append(sb, "{\"id\":\"root\",\"type\":\"ROOT\"");
    sb_appendf(sb, ",\"rect\":[0,0,%d,%d],\"rel\":[0,0,%d,%d]", sw, sh, sw, sh);
    sb_append(sb, ",\"hidden\":false,\"active\":true,\"opacity\":255,\"children\":[");
    bool first = true;
    if (root && max_depth > 0)
    {
        gui_node_list_t *node;
        gui_list_for_each(node, &root->child_list)
        {
            gui_obj_t *child = gui_list_entry(node, gui_obj_t, brother_list);
            if (visible_only && child->hidden)
            {
                continue;
            }
            if (!first)
            {
                sb_append(sb, ",");
            }
            first = false;
            emit_node(sb, child, 1, max_depth, visible_only);
        }
    }
    sb_append(sb, "]}");
}

static void collect_by_id(gui_obj_t *obj, const char *id, gui_obj_t **out, int max, int *count)
{
    if (!obj || *count >= max)
    {
        return;
    }
    if (obj->name && strcmp(obj->name, id) == 0)
    {
        out[(*count)++] = obj;
    }
    gui_node_list_t *node;
    gui_list_for_each(node, &obj->child_list)
    {
        gui_obj_t *child = gui_list_entry(node, gui_obj_t, brother_list);
        collect_by_id(child, id, out, max, count);
        if (*count >= max)
        {
            return;
        }
    }
}

static gui_obj_t *find_first_by_id(const char *id)
{
    gui_obj_t *matches[1];
    int count = 0;
    collect_by_id(gui_obj_get_root(), id, matches, 1, &count);
    return count > 0 ? matches[0] : NULL;
}

/* Topmost visible widget under (px, py); NULL if none. */
static gui_obj_t *hit_test(gui_obj_t *obj, int px, int py)
{
    if (!obj)
    {
        return NULL;
    }
    gui_node_list_t *node = obj->child_list.prev;
    while (node != &obj->child_list)
    {
        gui_obj_t *child = gui_list_entry(node, gui_obj_t, brother_list);
        node = node->prev;
        if (child->hidden)
        {
            continue;
        }
        int x, y, w, h;
        obj_abs_rect(child, &x, &y, &w, &h);
        if (px >= x && px < x + w && py >= y && py < y + h)
        {
            gui_obj_t *inside = hit_test(child, px, py);
            return inside ? inside : child;
        }
    }
    return NULL;
}

static void current_view_name(char *out, size_t n)
{
    out[0] = '\0';
    gui_view_t *view = gui_view_get_current();
    if (view && view->descriptor && view->descriptor->name)
    {
        snprintf(out, n, "%s", view->descriptor->name);
    }
}

static bool screen_stable(void)
{
    return g_idle_ticks >= HD_STABLE_TICKS;
}

/*============================================================================*
 *                          Result helpers
 *============================================================================*/

static void res_reset(void)
{
    memset(&g_res, 0, sizeof(g_res));
    g_res.status = 200;
}

static void res_from_sb(hd_sb_t *sb)
{
    res_reset();
    g_res.status = 200;
    snprintf(g_res.content_type, sizeof(g_res.content_type), "application/json");
    g_res.body = sb->data;
    g_res.len = sb->len;
    sb_init(sb); /* ownership moved */
}

static void res_error(int status, const char *code, const char *msg)
{
    hd_sb_t sb;
    sb_init(&sb);
    sb_append(&sb, "{\"error\":{\"code\":");
    sb_json_str(&sb, code);
    sb_append(&sb, ",\"message\":");
    sb_json_str(&sb, msg);
    sb_append(&sb, "}}");
    res_reset();
    g_res.status = status;
    snprintf(g_res.content_type, sizeof(g_res.content_type), "application/json");
    g_res.body = sb.data;
    g_res.len = sb.len;
}

/* Append the common reply tail for a finished gesture: ",settled":{...}`. */
static void sb_append_settled(hd_sb_t *sb, bool stable, uint32_t elapsed_ms)
{
    sb_appendf(sb, ",\"settled\":{\"stable\":%s,\"frames\":%u,\"ms\":%u,\"fps\":%u}",
               stable ? "true" : "false",
               (unsigned)(g_draw_count - g_settle_start_draw),
               (unsigned)elapsed_ms,
               (unsigned)gui_fb_fps());
}

static void res_gesture_done(bool stable)
{
    hd_sb_t sb;
    sb_init(&sb);
    sb_append(&sb, "{\"ok\":true");
    if (g_has_target)
    {
        sb_append(&sb, ",\"target\":{\"id\":");
        sb_json_str(&sb, g_target_id);
        sb_appendf(&sb, ",\"rect\":[%d,%d,%d,%d],\"center\":[%d,%d],\"hit\":",
                   g_target_rect[0], g_target_rect[1], g_target_rect[2], g_target_rect[3],
                   g_target_center[0], g_target_center[1]);
        sb_json_str(&sb, g_target_hit);
        sb_append(&sb, "}");
    }
    uint32_t elapsed = gui_ms_get() - g_settle_start_ms;
    sb_append_settled(&sb, stable, elapsed);
    sb_append(&sb, "}");
    res_from_sb(&sb);
}

/*============================================================================*
 *                            Request execution
 *============================================================================*/

static void inject_set(uint8_t event, int x, int y)
{
    if (event == GUI_TOUCH_EVENT_DOWN && g_inject.event != GUI_TOUCH_EVENT_DOWN)
    {
        g_inject.x_coordinate_start = (uint16_t)x;
        g_inject.y_coordinate_start = (uint16_t)y;
        g_inject.timestamp_ms_start = gui_ms_get();
    }
    g_inject.event = event;
    g_inject.x_coordinate = (uint16_t)x;
    g_inject.y_coordinate = (uint16_t)y;
    g_inject.track_id = 0;
    g_inject_active = true;
}

static void inject_stop(void)
{
    g_inject_active = false;
}

static void set_default_target(int x, int y)
{
    gui_obj_t *hit = hit_test(gui_obj_get_root(), x, y);
    g_has_target = true;
    g_target_id[0] = '\0';
    snprintf(g_target_hit, sizeof(g_target_hit), "%s", hit && hit->name ? hit->name : "");
    g_target_rect[0] = x;
    g_target_rect[1] = y;
    g_target_rect[2] = 0;
    g_target_rect[3] = 0;
    g_target_center[0] = x;
    g_target_center[1] = y;
}

static void set_widget_target(gui_obj_t *obj)
{
    int x, y, w, h;
    obj_abs_rect(obj, &x, &y, &w, &h);
    g_has_target = true;
    snprintf(g_target_id, sizeof(g_target_id), "%s", obj->name ? obj->name : "");
    g_target_rect[0] = x;
    g_target_rect[1] = y;
    g_target_rect[2] = w;
    g_target_rect[3] = h;
    g_target_center[0] = x + w / 2;
    g_target_center[1] = y + h / 2;
    gui_obj_t *hit = hit_test(gui_obj_get_root(), g_target_center[0], g_target_center[1]);
    snprintf(g_target_hit, sizeof(g_target_hit), "%s", hit && hit->name ? hit->name : "");
}

static void begin_settle(uint32_t now)
{
    g_gs = HD_GS_SETTLE;
    g_settle_start_ms = now;
    g_settle_start_draw = g_draw_count;
    g_stable_ticks = 0;
    g_last_draw_seen = g_draw_count;
}

/* Resolve {id|x,y} into screen coordinates. Returns NULL on success or an error code. */
static const char *resolve_point(bool has_id, const char *id, bool has_xy, int x, int y,
                                 gui_obj_t **widget_out, int *px, int *py)
{
    if (has_id)
    {
        gui_obj_t *obj = find_first_by_id(id);
        if (!obj)
        {
            return "NOT_FOUND";
        }
        if (!obj_is_visible(obj))
        {
            return "NOT_VISIBLE";
        }
        int rx, ry, rw, rh;
        obj_abs_rect(obj, &rx, &ry, &rw, &rh);
        if (rw <= 0 || rh <= 0)
        {
            return "NOT_VISIBLE";
        }
        *px = rx + rw / 2;
        *py = ry + rh / 2;
        if (widget_out)
        {
            *widget_out = obj;
        }
        return NULL;
    }
    if (has_xy)
    {
        *px = x;
        *py = y;
        if (widget_out)
        {
            *widget_out = NULL;
        }
        return NULL;
    }
    return "BAD_REQUEST";
}

/* Called on the GUI thread when a new request becomes active. */
static void start_request(void)
{
    hd_req_t *req = &g_req;
    uint32_t now = gui_ms_get();

    g_has_target = false;
    res_reset();

    switch (req->op)
    {
    case HD_OP_HEALTH:
        {
            int sw = 0, sh = 0;
            obj_screen_size(&sw, &sh);
            gui_dispdev_t *dc = gui_get_dc();
            char view[96];
            current_view_name(view, sizeof(view));
            hd_sb_t sb;
            sb_init(&sb);
            sb_appendf(&sb, "{\"ok\":true,\"version\":%d,\"screen\":{\"width\":%d,\"height\":%d,\"bits\":%d}",
                       HD_INSPECT_VERSION, sw, sh, dc ? (int)dc->bit_depth : 0);
            sb_append(&sb, ",\"view\":");
            sb_json_str(&sb, view);
            sb_appendf(&sb, ",\"frame\":%u,\"port\":%d}", (unsigned)g_draw_count, g_port);
            res_from_sb(&sb);
            g_state = HD_ST_DONE;
            pthread_cond_broadcast(&g_cv);
            return;
        }

    case HD_OP_STATE:
        {
            gui_obj_t *root = gui_obj_get_root();
            if (!root)
            {
                res_error(500, "NO_ROOT", "widget tree is not ready");
                break;
            }
            int max_depth = req->depth > 0 ? req->depth : HD_MAX_DEPTH;
            hd_sb_t sb;
            sb_init(&sb);
            char view[96];
            current_view_name(view, sizeof(view));
            int sw = 0, sh = 0;
            obj_screen_size(&sw, &sh);
            sb_append(&sb, "{\"view\":");
            sb_json_str(&sb, view);
            sb_appendf(&sb, ",\"screen\":{\"width\":%d,\"height\":%d}", sw, sh);
            sb_appendf(&sb, ",\"frame\":%u,\"stable\":%s", (unsigned)g_draw_count,
                       screen_stable() ? "true" : "false");
            if (req->has_id)
            {
                gui_obj_t *matches[16];
                int count = 0;
                collect_by_id(root, req->id, matches, 16, &count);
                if (count == 0)
                {
                    sb_free(&sb);
                    res_error(404, "NOT_FOUND", req->id);
                    break;
                }
                sb_append(&sb, ",\"matches\":[");
                for (int i = 0; i < count; i++)
                {
                    if (i > 0)
                    {
                        sb_append(&sb, ",");
                    }
                    emit_node(&sb, matches[i], 0, max_depth, req->visible_only);
                }
                sb_append(&sb, "]}");
            }
            else
            {
                sb_append(&sb, ",\"root\":");
                emit_root_node(&sb, max_depth, req->visible_only);
                sb_append(&sb, "}");
            }
            res_from_sb(&sb);
            g_state = HD_ST_DONE;
            pthread_cond_broadcast(&g_cv);
            return;
        }

    case HD_OP_TAP:
        {
            int px = 0, py = 0;
            gui_obj_t *widget = NULL;
            const char *err = resolve_point(req->has_id, req->id, req->has_xy, req->x, req->y,
                                            &widget, &px, &py);
            if (err)
            {
                res_error(strcmp(err, "NOT_FOUND") == 0 ? 404 : 400, err,
                          strcmp(err, "NOT_FOUND") == 0 ? req->id : "tap target is not usable");
                break;
            }
            int sw = 0, sh = 0;
            obj_screen_size(&sw, &sh);
            if (px < 0 || py < 0 || px >= sw || py >= sh)
            {
                res_error(400, "OUT_OF_SCREEN", "tap point is outside the screen");
                break;
            }
            if (widget)
            {
                set_widget_target(widget);
            }
            else
            {
                set_default_target(px, py);
            }
            inject_set(GUI_TOUCH_EVENT_DOWN, px, py);
            g_phase_start_ms = now;
            g_gs = HD_GS_PRESS;
            return;
        }

    case HD_OP_DRAG:
        {
            if (!req->from_set || !req->to_set)
            {
                res_error(400, "BAD_REQUEST", "drag needs from and to");
                break;
            }
            int fx = 0, fy = 0, tx = 0, ty = 0;
            gui_obj_t *fw = NULL;
            const char *err = resolve_point(req->from_has_id, req->from_id, req->from_has_xy,
                                            req->fx, req->fy, &fw, &fx, &fy);
            if (err)
            {
                res_error(strcmp(err, "NOT_FOUND") == 0 ? 404 : 400, err, "drag start is not usable");
                break;
            }
            err = resolve_point(req->to_has_id, req->to_id, req->to_has_xy, req->tx, req->ty,
                                NULL, &tx, &ty);
            if (err)
            {
                res_error(strcmp(err, "NOT_FOUND") == 0 ? 404 : 400, err, "drag end is not usable");
                break;
            }
            if (fw)
            {
                set_widget_target(fw);
            }
            else
            {
                set_default_target(fx, fy);
            }
            g_target_center[0] = fx;
            g_target_center[1] = fy;
            inject_set(GUI_TOUCH_EVENT_DOWN, fx, fy);
            g_phase_start_ms = now;
            g_gs = HD_GS_DRAG;
            return;
        }

    case HD_OP_WAIT:
        if (req->settle)
        {
            g_timeout_ms = req->has_settle_timeout ? req->timeout_ms : HD_WAIT_DEFAULT_MS;
            begin_settle(now);
            return;
        }
        if (req->wait_ms < 0)
        {
            res_error(400, "BAD_REQUEST", "wait needs ms or settle");
            break;
        }
        g_wait_deadline_ms = now + (uint32_t)req->wait_ms;
        g_phase_start_ms = now;
        g_gs = HD_GS_WAIT_MS;
        return;

    case HD_OP_SCREENSHOT:
        {
            int sw = 0, sh = 0;
            obj_screen_size(&sw, &sh);
            int rx = 0, ry = 0, rw = sw, rh = sh;
            if (req->has_rect)
            {
                rx = req->rx;
                ry = req->ry;
                rw = req->rw;
                rh = req->rh;
            }
            else if (req->has_id)
            {
                gui_obj_t *obj = find_first_by_id(req->id);
                if (!obj)
                {
                    res_error(404, "NOT_FOUND", req->id);
                    break;
                }
                obj_abs_rect(obj, &rx, &ry, &rw, &rh);
            }
            if (rx < 0) { rx = 0; }
            if (ry < 0) { ry = 0; }
            if (rx + rw > sw) { rw = sw - rx; }
            if (ry + rh > sh) { rh = sh - ry; }
            if (rw <= 0 || rh <= 0 || !customSurface || !customSurface->pixels)
            {
                res_error(500, "NO_FRAMEBUFFER", "simulator frame buffer is not available");
                break;
            }
            uint8_t *out = (uint8_t *)malloc((size_t)rw * (size_t)rh * 4);
            if (!out)
            {
                res_error(500, "NO_MEMORY", "cannot allocate screenshot buffer");
                break;
            }
            SDL_LockSurface(customSurface);
            const uint8_t *base = (const uint8_t *)customSurface->pixels;
            int bpp = customSurface->format->BytesPerPixel;
            for (int row = 0; row < rh; row++)
            {
                const uint8_t *src = base + (size_t)(ry + row) * customSurface->pitch + (size_t)rx * bpp;
                uint8_t *dst = out + (size_t)row * rw * 4;
                for (int col = 0; col < rw; col++)
                {
                    uint32_t pixel = 0;
                    if (bpp == 1)
                    {
                        pixel = src[col];
                    }
                    else if (bpp == 2)
                    {
                        uint16_t v;
                        memcpy(&v, src + (size_t)col * 2, 2);
                        pixel = v;
                    }
                    else if (bpp == 3)
                    {
                        pixel = (uint32_t)src[col * 3] | ((uint32_t)src[col * 3 + 1] << 8) |
                                ((uint32_t)src[col * 3 + 2] << 16);
                    }
                    else
                    {
                        uint32_t v;
                        memcpy(&v, src + (size_t)col * 4, 4);
                        pixel = v;
                    }
                    uint8_t r, g, b, a;
                    SDL_GetRGBA(pixel, customSurface->format, &r, &g, &b, &a);
                    dst[col * 4 + 0] = r;
                    dst[col * 4 + 1] = g;
                    dst[col * 4 + 2] = b;
                    dst[col * 4 + 3] = a;
                }
            }
            SDL_UnlockSurface(customSurface);
            res_reset();
            snprintf(g_res.content_type, sizeof(g_res.content_type), "application/octet-stream");
            g_res.body = (char *)out;
            g_res.len = (size_t)rw * (size_t)rh * 4;
            g_res.img_w = rw;
            g_res.img_h = rh;
            g_state = HD_ST_DONE;
            pthread_cond_broadcast(&g_cv);
            return;
        }

    default:
        res_error(400, "BAD_REQUEST", "unsupported command");
        break;
    }

    g_state = HD_ST_DONE;
    pthread_cond_broadcast(&g_cv);
}

/*
 * Advance the running gesture / wait state machine by one server loop tick.
 * Returns true when the request is finished and the reply is ready.
 */
static bool advance_request(void)
{
    hd_req_t *req = &g_req;
    uint32_t now = gui_ms_get();

    switch (g_gs)
    {
    case HD_GS_PRESS:
        if (req->has_hold && (now - g_phase_start_ms) < (uint32_t)req->hold_ms)
        {
            return false;
        }
        /* Release: one tick of UP is enough for tp_algo to emit released. */
        inject_set(GUI_TOUCH_EVENT_UP, g_inject.x_coordinate, g_inject.y_coordinate);
        g_gs = HD_GS_RELEASE_TAIL;
        return false;

    case HD_GS_DRAG:
        {
            int fx = g_target_center[0];
            int fy = g_target_center[1];
            /* End point is stored by start_request in the request coordinates. */
            int tx = req->to_has_id ? 0 : req->tx;
            int ty = req->to_has_id ? 0 : req->ty;
            if (req->to_has_id)
            {
                gui_obj_t *to = find_first_by_id(req->to_id);
                if (to)
                {
                    int x, y, w, h;
                    obj_abs_rect(to, &x, &y, &w, &h);
                    tx = x + w / 2;
                    ty = y + h / 2;
                }
            }
            int duration = req->duration_ms > 0 ? req->duration_ms : 200;
            uint32_t elapsed = now - g_phase_start_ms;
            if (elapsed >= (uint32_t)duration)
            {
                inject_set(GUI_TOUCH_EVENT_UP, tx, ty);
                g_gs = HD_GS_RELEASE_TAIL;
                return false;
            }
            int cx = fx + (int)(((long long)(tx - fx) * (long long)elapsed) / duration);
            int cy = fy + (int)(((long long)(ty - fy) * (long long)elapsed) / duration);
            inject_set(GUI_TOUCH_EVENT_DOWN, cx, cy);
            return false;
        }

    case HD_GS_RELEASE_TAIL:
        inject_stop();
        g_timeout_ms = HD_DEFAULT_TIMEOUT_MS;
        begin_settle(now);
        return false;

    case HD_GS_SETTLE:
        {
            if (g_draw_count != g_last_draw_seen)
            {
                g_last_draw_seen = g_draw_count;
                g_stable_ticks = 0;
            }
            else
            {
                g_stable_ticks++;
            }
            if (g_stable_ticks >= HD_STABLE_TICKS)
            {
                g_gs = HD_GS_IDLE;
                res_gesture_done(true);
                return true;
            }
            if ((now - g_settle_start_ms) >= (uint32_t)g_timeout_ms)
            {
                g_gs = HD_GS_IDLE;
                res_gesture_done(false);
                return true;
            }
            return false;
        }

    case HD_GS_WAIT_MS:
        if (now >= g_wait_deadline_ms)
        {
            hd_sb_t sb;
            sb_init(&sb);
            sb_appendf(&sb, "{\"ok\":true,\"waitedMs\":%u}", (unsigned)(now - g_phase_start_ms));
            res_from_sb(&sb);
            g_gs = HD_GS_IDLE;
            return true;
        }
        return false;

    default:
        return true;
    }
}

/* Runs on the GUI server thread once per loop iteration. */
static void hd_inspect_tick(void)
{
    pthread_mutex_lock(&g_mu);

    if (g_draw_count != g_prev_draw_count)
    {
        g_prev_draw_count = g_draw_count;
        g_idle_ticks = 0;
    }
    else
    {
        g_idle_ticks++;
    }

    if (g_state == HD_ST_PENDING)
    {
        g_state = HD_ST_RUNNING;
        g_gs = HD_GS_IDLE;
        start_request();
    }
    if (g_state == HD_ST_RUNNING && advance_request())
    {
        g_state = HD_ST_DONE;
        pthread_cond_broadcast(&g_cv);
    }

    pthread_mutex_unlock(&g_mu);
}

/*============================================================================*
 *                            Input / frame hooks
 *============================================================================*/

static gui_touch_port_data_t *hd_touch_get_data(void)
{
    if (g_inject_active)
    {
        g_inject.timestamp_ms = gui_ms_get();
        return &g_inject;
    }
    if (g_orig_tp_get_data)
    {
        return g_orig_tp_get_data();
    }
    return NULL;
}

static void hd_lcd_update(gui_dispdev_t *dc)
{
    g_draw_count++;
    if (g_orig_lcd_update)
    {
        g_orig_lcd_update(dc);
    }
}

/*============================================================================*
 *                          Tiny JSON / query parsing
 *============================================================================*/

static const char *json_value(const char *json, const char *key)
{
    if (!json || !key)
    {
        return NULL;
    }
    char pat[80];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = json;
    while ((p = strstr(p, pat)) != NULL)
    {
        const char *q = p + strlen(pat);
        while (*q == ' ' || *q == '\t' || *q == '\n' || *q == '\r')
        {
            q++;
        }
        if (*q == ':')
        {
            q++;
            while (*q == ' ' || *q == '\t' || *q == '\n' || *q == '\r')
            {
                q++;
            }
            return q;
        }
        p += strlen(pat);
    }
    return NULL;
}

static bool json_get_string(const char *json, const char *key, char *out, size_t n)
{
    const char *q = json_value(json, key);
    if (!q || *q != '"')
    {
        return false;
    }
    q++;
    size_t len = 0;
    while (*q && *q != '"')
    {
        char c = *q++;
        if (c == '\\' && *q)
        {
            char e = *q++;
            switch (e)
            {
            case 'n': c = '\n'; break;
            case 'r': c = '\r'; break;
            case 't': c = '\t'; break;
            case '"': c = '"'; break;
            case '\\': c = '\\'; break;
            case '/': c = '/'; break;
            case 'u':
                {
                    unsigned code = 0;
                    for (int i = 0; i < 4 && *q; i++)
                    {
                        char h = *q++;
                        code <<= 4;
                        if (h >= '0' && h <= '9') { code |= (unsigned)(h - '0'); }
                        else if (h >= 'a' && h <= 'f') { code |= (unsigned)(h - 'a' + 10); }
                        else if (h >= 'A' && h <= 'F') { code |= (unsigned)(h - 'A' + 10); }
                    }
                    if (len + 4 < n)
                    {
                        if (code < 0x80)
                        {
                            out[len++] = (char)code;
                        }
                        else if (code < 0x800)
                        {
                            out[len++] = (char)(0xC0 | (code >> 6));
                            out[len++] = (char)(0x80 | (code & 0x3F));
                        }
                        else
                        {
                            out[len++] = (char)(0xE0 | (code >> 12));
                            out[len++] = (char)(0x80 | ((code >> 6) & 0x3F));
                            out[len++] = (char)(0x80 | (code & 0x3F));
                        }
                    }
                    continue;
                }
            default:
                c = e;
                break;
            }
        }
        if (len + 1 < n)
        {
            out[len++] = c;
        }
    }
    out[len] = '\0';
    return *q == '"';
}

static bool json_get_int(const char *json, const char *key, int *out)
{
    const char *q = json_value(json, key);
    if (!q)
    {
        return false;
    }
    char *end = NULL;
    long v = strtol(q, &end, 10);
    if (end == q)
    {
        return false;
    }
    *out = (int)v;
    return true;
}

static bool json_get_bool(const char *json, const char *key, bool *out)
{
    const char *q = json_value(json, key);
    if (!q)
    {
        return false;
    }
    if (strncmp(q, "true", 4) == 0)
    {
        *out = true;
        return true;
    }
    if (strncmp(q, "false", 5) == 0)
    {
        *out = false;
        return true;
    }
    return false;
}

/* Copy the raw {...} object stored under key into out. */
static bool json_get_object(const char *json, const char *key, char *out, size_t n)
{
    const char *q = json_value(json, key);
    if (!q || *q != '{')
    {
        return false;
    }
    int depth = 0;
    bool in_str = false;
    bool esc = false;
    const char *start = q;
    for (; *q; q++)
    {
        char c = *q;
        if (in_str)
        {
            if (esc)
            {
                esc = false;
            }
            else if (c == '\\')
            {
                esc = true;
            }
            else if (c == '"')
            {
                in_str = false;
            }
            continue;
        }
        if (c == '"')
        {
            in_str = true;
        }
        else if (c == '{')
        {
            depth++;
        }
        else if (c == '}')
        {
            depth--;
            if (depth == 0)
            {
                size_t len = (size_t)(q - start + 1);
                if (len >= n)
                {
                    return false;
                }
                memcpy(out, start, len);
                out[len] = '\0';
                return true;
            }
        }
    }
    return false;
}

static int hex_val(char c)
{
    if (c >= '0' && c <= '9') { return c - '0'; }
    if (c >= 'a' && c <= 'f') { return c - 'a' + 10; }
    if (c >= 'A' && c <= 'F') { return c - 'A' + 10; }
    return -1;
}

static bool query_get(const char *path, const char *key, char *out, size_t n)
{
    const char *q = strchr(path, '?');
    if (!q)
    {
        return false;
    }
    q++;
    size_t klen = strlen(key);
    while (*q)
    {
        const char *amp = strchr(q, '&');
        const char *end = amp ? amp : q + strlen(q);
        if ((size_t)(end - q) > klen && strncmp(q, key, klen) == 0 && q[klen] == '=')
        {
            const char *v = q + klen + 1;
            size_t len = 0;
            while (v < end && len + 1 < n)
            {
                char c = *v++;
                if (c == '%' && v + 1 < end)
                {
                    int hi = hex_val(v[0]);
                    int lo = hex_val(v[1]);
                    if (hi >= 0 && lo >= 0)
                    {
                        out[len++] = (char)((hi << 4) | lo);
                        v += 2;
                        continue;
                    }
                }
                else if (c == '+')
                {
                    c = ' ';
                }
                out[len++] = c;
            }
            out[len] = '\0';
            return true;
        }
        if (!amp)
        {
            break;
        }
        q = amp + 1;
    }
    return false;
}

/*============================================================================*
 *                              HTTP server
 *============================================================================*/

static void send_all(hd_socket_t s, const char *data, size_t len)
{
    size_t sent = 0;
    while (sent < len)
    {
        int n = send(s, data + sent, (int)(len - sent), 0);
        if (n <= 0)
        {
            break;
        }
        sent += (size_t)n;
    }
}

static bool cond_wait_ms(pthread_cond_t *cv, pthread_mutex_t *mu, int ms)
{
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    ts.tv_sec += ms / 1000;
    ts.tv_nsec += (long)(ms % 1000) * 1000000L;
    if (ts.tv_nsec >= 1000000000L)
    {
        ts.tv_sec++;
        ts.tv_nsec -= 1000000000L;
    }
    return pthread_cond_timedwait(cv, mu, &ts) == 0;
}

static void parse_query_into(const char *path, hd_req_t *req)
{
    char val[128];
    if (query_get(path, "id", val, sizeof(val)))
    {
        req->has_id = true;
        snprintf(req->id, sizeof(req->id), "%s", val);
    }
    if (query_get(path, "depth", val, sizeof(val)))
    {
        req->depth = atoi(val);
        if (req->depth < 0 || req->depth > HD_MAX_DEPTH)
        {
            req->depth = HD_MAX_DEPTH;
        }
    }
    if (query_get(path, "visibleOnly", val, sizeof(val)))
    {
        req->visible_only = atoi(val) != 0;
    }
    if (query_get(path, "rect", val, sizeof(val)))
    {
        int x = 0, y = 0, w = 0, h = 0;
        if (sscanf(val, "%d,%d,%d,%d", &x, &y, &w, &h) == 4)
        {
            req->has_rect = true;
            req->rx = x; req->ry = y; req->rw = w; req->rh = h;
        }
    }
}

static void parse_body_into(const char *body, hd_req_t *req)
{
    char str[HD_MAX_ID];
    int num = 0;

    if (json_get_string(body, "id", str, sizeof(str)))
    {
        req->has_id = true;
        snprintf(req->id, sizeof(req->id), "%s", str);
    }
    int x = 0, y = 0;
    bool has_x = json_get_int(body, "x", &x);
    bool has_y = json_get_int(body, "y", &y);
    if (has_x && has_y)
    {
        req->has_xy = true;
        req->x = x;
        req->y = y;
    }
    if (json_get_int(body, "holdMs", &num))
    {
        req->has_hold = true;
        req->hold_ms = num;
    }
    if (json_get_int(body, "durationMs", &num))
    {
        req->duration_ms = num;
    }
    if (json_get_int(body, "ms", &num))
    {
        req->wait_ms = num;
    }
    bool b = false;
    if (json_get_bool(body, "settle", &b))
    {
        req->settle = b;
    }
    if (json_get_int(body, "timeoutMs", &num))
    {
        req->has_settle_timeout = true;
        req->timeout_ms = num;
    }

    char sub[512];
    if (json_get_object(body, "from", sub, sizeof(sub)))
    {
        req->from_set = true;
        if (json_get_string(sub, "id", str, sizeof(str)))
        {
            req->from_has_id = true;
            snprintf(req->from_id, sizeof(req->from_id), "%s", str);
        }
        int sx = 0, sy = 0;
        if (json_get_int(sub, "x", &sx) && json_get_int(sub, "y", &sy))
        {
            req->from_has_xy = true;
            req->fx = sx;
            req->fy = sy;
        }
    }
    if (json_get_object(body, "to", sub, sizeof(sub)))
    {
        req->to_set = true;
        if (json_get_string(sub, "id", str, sizeof(str)))
        {
            req->to_has_id = true;
            snprintf(req->to_id, sizeof(req->to_id), "%s", str);
        }
        int sx = 0, sy = 0;
        if (json_get_int(sub, "x", &sx) && json_get_int(sub, "y", &sy))
        {
            req->to_has_xy = true;
            req->tx = sx;
            req->ty = sy;
        }
    }
}

static void reply_error_raw(hd_socket_t cli, int status, const char *code, const char *msg)
{
    hd_sb_t sb;
    sb_init(&sb);
    sb_append(&sb, "{\"error\":{\"code\":");
    sb_json_str(&sb, code);
    sb_append(&sb, ",\"message\":");
    sb_json_str(&sb, msg);
    sb_append(&sb, "}}");
    char head[256];
    int hn = snprintf(head, sizeof(head),
                      "HTTP/1.0 %d Error\r\nContent-Type: application/json\r\n"
                      "Content-Length: %u\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n",
                      status, (unsigned)sb.len);
    send_all(cli, head, (size_t)hn);
    send_all(cli, sb.data ? sb.data : "", sb.len);
    sb_free(&sb);
}

/*
 * Find a header value (case-insensitive name) inside [head, head_end).
 * Copies the trimmed value into out and returns true when present.
 */
static bool http_header(const char *head, const char *head_end, const char *name,
                        char *out, size_t n)
{
    size_t name_len = strlen(name);
    const char *line = strstr(head, "\r\n");
    while (line && line < head_end)
    {
        line += 2;
        const char *eol = strstr(line, "\r\n");
        if (!eol || eol > head_end)
        {
            eol = head_end;
        }
        if ((size_t)(eol - line) > name_len && line[name_len] == ':')
        {
            bool match = true;
            for (size_t i = 0; i < name_len; i++)
            {
                char a = line[i];
                char b = name[i];
                if (a >= 'A' && a <= 'Z') { a = (char)(a - 'A' + 'a'); }
                if (b >= 'A' && b <= 'Z') { b = (char)(b - 'A' + 'a'); }
                if (a != b)
                {
                    match = false;
                    break;
                }
            }
            if (match)
            {
                const char *v = line + name_len + 1;
                while (v < eol && (*v == ' ' || *v == '\t'))
                {
                    v++;
                }
                size_t len = (size_t)(eol - v);
                while (len > 0 && (v[len - 1] == ' ' || v[len - 1] == '\t'))
                {
                    len--;
                }
                if (len >= n)
                {
                    len = n - 1;
                }
                memcpy(out, v, len);
                out[len] = '\0';
                return true;
            }
        }
        line = eol;
    }
    return false;
}

/*
 * Reject requests that may come from a web page: any Origin header (browsers
 * add it to cross-site fetches, including no-cors POSTs), and any Host that
 * is not this loopback port (DNS rebinding keeps the attacker's host name).
 * Returns NULL when the request is acceptable, otherwise the reason.
 */
static const char *check_request_source(const char *head, const char *head_end)
{
    char value[256];
    if (http_header(head, head_end, "Origin", value, sizeof(value)))
    {
        return "requests from web pages are not allowed";
    }
    if (!http_header(head, head_end, "Host", value, sizeof(value)))
    {
        return "missing Host header";
    }
    char allowed_a[48];
    char allowed_b[48];
    snprintf(allowed_a, sizeof(allowed_a), "127.0.0.1:%d", g_port);
    snprintf(allowed_b, sizeof(allowed_b), "localhost:%d", g_port);
    for (char *p = value; *p; p++)
    {
        if (*p >= 'A' && *p <= 'Z')
        {
            *p = (char)(*p - 'A' + 'a');
        }
    }
    if (strcmp(value, allowed_a) != 0 && strcmp(value, allowed_b) != 0)
    {
        return "invalid Host header";
    }
    return NULL;
}

static void handle_client(hd_socket_t cli)
{
    static char buf[HD_REQ_BUF_SIZE];
    size_t total = 0;
    char *head_end = NULL;

    while (total + 1 < sizeof(buf))
    {
        int n = recv(cli, buf + total, (int)(sizeof(buf) - 1 - total), 0);
        if (n <= 0)
        {
            break;
        }
        total += (size_t)n;
        buf[total] = '\0';
        head_end = strstr(buf, "\r\n\r\n");
        if (head_end)
        {
            /* Body length from Content-Length */
            size_t body_len = 0;
            const char *cl = strstr(buf, "Content-Length:");
            if (!cl)
            {
                cl = strstr(buf, "content-length:");
            }
            if (cl && cl < head_end)
            {
                body_len = (size_t)strtoul(cl + 15, NULL, 10);
            }
            if (total >= (size_t)(head_end - buf) + 4 + body_len)
            {
                break;
            }
        }
    }
    if (!head_end)
    {
        reply_error_raw(cli, 400, "BAD_REQUEST", "incomplete HTTP request");
        return;
    }

    const char *rejected = check_request_source(buf, head_end);
    if (rejected)
    {
        reply_error_raw(cli, 403, "FORBIDDEN", rejected);
        return;
    }

    /* First line: METHOD PATH HTTP/1.x */
    char method[16];
    char path[512];
    method[0] = path[0] = '\0';
    sscanf(buf, "%15s %511s", method, path);
    const char *body = head_end + 4;

    hd_req_t req;
    memset(&req, 0, sizeof(req));
    parse_query_into(path, &req);

    char path_only[512];
    snprintf(path_only, sizeof(path_only), "%s", path);
    char *qm = strchr(path_only, '?');
    if (qm)
    {
        *qm = '\0';
    }

    if (strcmp(method, "GET") == 0 && strcmp(path_only, "/health") == 0)
    {
        req.op = HD_OP_HEALTH;
    }
    else if (strcmp(method, "GET") == 0 && strcmp(path_only, "/state") == 0)
    {
        req.op = HD_OP_STATE;
    }
    else if (strcmp(method, "GET") == 0 && strcmp(path_only, "/screenshot") == 0)
    {
        req.op = HD_OP_SCREENSHOT;
    }
    else if (strcmp(method, "POST") == 0 && strcmp(path_only, "/tap") == 0)
    {
        req.op = HD_OP_TAP;
        parse_body_into(body, &req);
    }
    else if (strcmp(method, "POST") == 0 && strcmp(path_only, "/drag") == 0)
    {
        req.op = HD_OP_DRAG;
        parse_body_into(body, &req);
    }
    else if (strcmp(method, "POST") == 0 && strcmp(path_only, "/wait") == 0)
    {
        req.op = HD_OP_WAIT;
        parse_body_into(body, &req);
    }
    else
    {
        reply_error_raw(cli, 404, "UNKNOWN_ENDPOINT", path_only);
        return;
    }

    /* Hand the command to the GUI thread and wait for its reply. */
    pthread_mutex_lock(&g_mu);
    g_req = req;
    g_res.body = NULL;
    g_res.len = 0;
    g_state = HD_ST_PENDING;
    pthread_cond_broadcast(&g_cv);
    int waited = 0;
    while (g_state != HD_ST_DONE && waited < HD_REQUEST_TIMEOUT_MS)
    {
        cond_wait_ms(&g_cv, &g_mu, 100);
        waited += 100;
    }

    hd_res_t res;
    memset(&res, 0, sizeof(res));
    if (g_state != HD_ST_DONE)
    {
        g_state = HD_ST_IDLE;
        res.status = 504;
        snprintf(res.content_type, sizeof(res.content_type), "application/json");
        const char *timeout_body = "{\"error\":{\"code\":\"TIMEOUT\",\"message\":\"simulator did not run the command\"}}";
        res.len = strlen(timeout_body);
        res.body = (char *)malloc(res.len + 1);
        if (res.body)
        {
            memcpy(res.body, timeout_body, res.len + 1);
        }
    }
    else
    {
        res = g_res;
        g_res.body = NULL;
        g_res.len = 0;
        g_state = HD_ST_IDLE;
    }
    pthread_mutex_unlock(&g_mu);

    char head[512];
    int hn = 0;
    if (res.img_w > 0 && res.img_h > 0)
    {
        hn = snprintf(head, sizeof(head),
                      "HTTP/1.0 %d OK\r\nContent-Type: %s\r\nContent-Length: %u\r\n"
                      "Connection: close\r\nCache-Control: no-store\r\nX-Width: %d\r\nX-Height: %d\r\n\r\n",
                      res.status, res.content_type, (unsigned)res.len, res.img_w, res.img_h);
    }
    else
    {
        hn = snprintf(head, sizeof(head),
                      "HTTP/1.0 %d %s\r\nContent-Type: %s\r\nContent-Length: %u\r\n"
                      "Connection: close\r\nCache-Control: no-store\r\n\r\n",
                      res.status, res.status == 200 ? "OK" : "Error", res.content_type, (unsigned)res.len);
    }
    send_all(cli, head, (size_t)hn);
    if (res.body && res.len > 0)
    {
        send_all(cli, res.body, res.len);
    }
    free(res.body);
}

static void write_port_file(int port)
{
    FILE *fp = fopen("hd_inspect.port", "w");
    if (fp)
    {
        fprintf(fp, "%d\n", port);
        fclose(fp);
    }
}

static void hd_server_main(void *arg)
{
    (void)arg;
    hd_socket_init();

    hd_socket_t srv = socket(AF_INET, SOCK_STREAM, 0);
    if (srv == HD_INVALID_SOCKET)
    {
        return;
    }
    int yes = 1;
    setsockopt(srv, SOL_SOCKET, SO_REUSEADDR, (const char *)&yes, sizeof(yes));

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    addr.sin_port = htons((uint16_t)g_port);

    if (bind(srv, (struct sockaddr *)&addr, sizeof(addr)) != 0)
    {
        hd_close_socket(srv);
        return;
    }
    if (listen(srv, 4) != 0)
    {
        hd_close_socket(srv);
        return;
    }

    struct sockaddr_in actual;
    socklen_t alen = sizeof(actual);
    if (getsockname(srv, (struct sockaddr *)&actual, &alen) == 0)
    {
        g_port = ntohs(actual.sin_port);
    }
    printf("[hd_inspect] port=%d\n", g_port);
    fflush(stdout);
    write_port_file(g_port);

    while (1)
    {
        hd_socket_t cli = accept(srv, NULL, NULL);
        if (cli == HD_INVALID_SOCKET)
        {
            continue;
        }
        handle_client(cli);
        hd_close_socket(cli);
    }
}

/*============================================================================*
 *                                Init
 *============================================================================*/

static int hd_inspect_init(void)
{
    const char *env = getenv("HONEYGUI_INSPECT_PORT");
    if (!env || !env[0] || strcmp(env, "off") == 0)
    {
        return 0;
    }
    char *end = NULL;
    long port = strtol(env, &end, 10);
    if (end == env || port < 0 || port > 65535)
    {
        return 0;
    }
    g_port = (int)port;

    gui_dispdev_t *dc = gui_get_dc();
    if (dc && dc->lcd_update && !g_orig_lcd_update)
    {
        g_orig_lcd_update = dc->lcd_update;
        dc->lcd_update = hd_lcd_update;
    }

    struct gui_indev *indev = gui_get_indev();
    if (indev && indev->tp_get_data && !g_orig_tp_get_data)
    {
        g_orig_tp_get_data = indev->tp_get_data;
        indev->tp_get_data = hd_touch_get_data;
    }

    gui_register_server_hook(hd_inspect_tick);
    gui_thread_create("hd_inspect", hd_server_main, NULL, 1024 * 16, 10);
    return 0;
}

GUI_INIT_APP_EXPORT(hd_inspect_init);
