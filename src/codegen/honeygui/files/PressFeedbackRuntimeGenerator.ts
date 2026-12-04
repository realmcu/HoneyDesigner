/**
 * 按下反馈（pressEffect）的 HoneyGUI 公共运行时
 *
 * 引擎没有按下反馈接口，这部分只能自己实现；但逻辑每个页面都一样，所以只在
 * generated/auto_generated_bindings.c 里生成一份，页面代码每个组件只有一行 hg_press_attach()。
 *
 * - 每个组件一份状态，挂接时用 gui_malloc 分配，串在一张链表里，对象销毁时摘掉并释放。
 *   不占用 obj->user_data：引擎和用户代码都可能在用它。
 * - 缩放中心取对象中心（obj->w / 2, obj->h / 2），两档参数（pop / press）写在运行时里，
 *   页面不需要再生成参数表。
 * - 把对象的 obj_cb 包一层：在原回调之前按按下进度改写 matrix 与透明度，子对象跟着一起动。
 * - 动画按时间推进（按下 → 按住 → 回落），不是每帧比较「是否按住」：prepare 每帧都会
 *   重新入队触摸事件，用边沿判断才不会在事件重复时来回抖。
 * - 按下时把自己和压在上面的同层组件一起挪到最上层，抬手再放回原位。
 */
import {
  PRESS_DOWN_MS,
  PRESS_EFFECT_MODES,
  PRESS_UP_MS,
  PressEffectMode,
  readPressFeedback,
} from '../../../shared/pressFeedback';

/** 一次最多一起提层的对象数（自己 + 压在上面的组件） */
const RAISE_MAX = 8;

/** C 里的模式枚举名 */
export function pressModeMacro(mode: PressEffectMode): string {
  return `HG_PRESS_${mode.toUpperCase()}`;
}

/** 工程里有组件开了按下反馈（组件数据任意位置） */
export function usesPressFeedback(components: unknown): boolean {
  return /"pressEffect":"(pop|press)"/.test(JSON.stringify(components ?? null));
}

export function generatePressFeedbackHeader(): string {
  let code = `// Press feedback (pressEffect), shared by every page\n`;
  code += `typedef enum\n{\n`;
  PRESS_EFFECT_MODES.forEach((mode, i) => {
    const note = mode === 'pop' ? 'Grow and fade while held (app grids, keypads)' : 'Sink slightly while held (cards, buttons)';
    code += `    ${pressModeMacro(mode)}${i === 0 ? ' = 0' : ''}, /* ${note} */\n`;
  });
  code += `} hg_press_mode_t;\n\n`;
  code += `/**
 * Give obj a press feedback. raise lists the objects drawn on top of it (texts, badges)
 * that move to the top layer with it while it is held; it is copied, raise_count may be 0.
 * Calling it again on the same object only resets the feedback to rest.
 */
void hg_press_attach(gui_obj_t *obj, hg_press_mode_t mode, gui_obj_t *const *raise, uint8_t raise_count);

`;
  return code;
}

const f = (value: number) => `${value.toFixed(4)}f`;

export function generatePressFeedbackSource(): string {
  const profiles = PRESS_EFFECT_MODES.map(mode => readPressFeedback({ pressEffect: mode })!);
  const scales = profiles.map(p => f(p.scale)).join(', ');
  const opacities = profiles.map(p => f(p.opacity / 255)).join(', ');

  return `/* ---------------------------------------------------------------------------
 * Press feedback (pressEffect)
 * -------------------------------------------------------------------------*/
#include "gui_obj.h"
#include "gui_fb.h"
#include "gui_matrix.h"
#include "gui_rect.h"
#include "gui_circle.h"
#include "gui_img.h"

#define HG_PRESS_RAISE_MAX ${RAISE_MAX}U
#define HG_PRESS_DOWN_MS   ${PRESS_DOWN_MS}U
#define HG_PRESS_UP_MS     ${PRESS_UP_MS}U

/* Indexed by hg_press_mode_t */
static const float hg_press_scale[] = { ${scales} };
static const float hg_press_opa[] = { ${opacities} };

enum
{
    HG_PRESS_IDLE = 0,
    HG_PRESS_DOWN,        /* Easing in */
    HG_PRESS_HELD,        /* Fully pressed, finger still down */
    HG_PRESS_UP,          /* Easing back */
};

typedef struct hg_press
{
    struct hg_press *next;
    gui_obj_t *obj;
    void (*orig_cb)(gui_obj_t *obj, T_OBJ_CB_TYPE cb_type);
    uint8_t orig_pre;
    uint8_t orig_destroy;
    uint8_t mode;
    uint8_t state;
    uint8_t released;     /* Finger lifted before the press-in finished */
    uint8_t armed;        /* This touch has not used its PRESSED yet */
    uint8_t progress;     /* 0 rest .. 255 fully pressed */
    uint8_t opa0;         /* The object's own opacity at rest */
    uint8_t faded;
    uint8_t raise_count;  /* Slot 0 is the object itself */
    uint32_t t0;
    gui_obj_t *raise[HG_PRESS_RAISE_MAX];
    gui_node_list_t *raised_next[HG_PRESS_RAISE_MAX];
} hg_press_t;

static hg_press_t *hg_press_list = NULL;

static hg_press_t *hg_press_find(gui_obj_t *obj)
{
    for (hg_press_t *s = hg_press_list; s != NULL; s = s->next)
    {
        if (s->obj == obj)
        {
            return s;
        }
    }
    return NULL;
}

static void hg_press_unlink(hg_press_t *target)
{
    hg_press_t **link = &hg_press_list;
    while (*link != NULL)
    {
        if (*link == target)
        {
            *link = target->next;
            return;
        }
        link = &(*link)->next;
    }
}

/* Shapes keep their opacity in their own field; obj->opacity_value only reaches children */
static uint8_t hg_press_get_opa(gui_obj_t *obj)
{
    switch (obj->type)
    {
    case MACRO_ROUNDED_RECT:
        return ((gui_rounded_rect_t *)obj)->opacity_value;
    case MACRO_CIRCLE:
        return ((gui_circle_t *)obj)->opacity_value;
    case IMAGE:
    case IMAGE_FROM_MEM:
        return ((gui_img_t *)obj)->opacity_value;
    default:
        return obj->opacity_value;
    }
}

static void hg_press_set_opa(gui_obj_t *obj, uint8_t opa)
{
    switch (obj->type)
    {
    case MACRO_ROUNDED_RECT:
        ((gui_rounded_rect_t *)obj)->opacity_value = opa;
        break;
    case MACRO_CIRCLE:
        ((gui_circle_t *)obj)->opacity_value = opa;
        break;
    case IMAGE:
    case IMAGE_FROM_MEM:
        ((gui_img_t *)obj)->opacity_value = opa;
        break;
    default:
        obj->opacity_value = opa;
        break;
    }
}

/* HoneyGUI draws children in list order: move the group to the tail (top layer), in order */
static void hg_press_raise(hg_press_t *s)
{
    for (uint8_t k = 0; k < s->raise_count; k++)
    {
        gui_obj_t *member = s->raise[k];
        if (member == NULL || member->parent == NULL || s->raised_next[k] != NULL)
        {
            continue;
        }
        s->raised_next[k] = member->brother_list.next;
        gui_list_remove(&member->brother_list);
        gui_list_insert_before(&member->parent->child_list, &member->brother_list);
    }
}

/* Put them back in reverse order so their own stacking order is restored */
static void hg_press_unraise(hg_press_t *s)
{
    for (uint8_t k = s->raise_count; k > 0U; k--)
    {
        gui_obj_t *member = s->raise[k - 1U];
        if (member == NULL || s->raised_next[k - 1U] == NULL)
        {
            continue;
        }
        gui_list_remove(&member->brother_list);
        gui_list_insert_before(s->raised_next[k - 1U], &member->brother_list);
        s->raised_next[k - 1U] = NULL;
    }
}

/* Touch events are dispatched after the whole frame is drawn, so the child list can move here */
static void hg_press_touch_cb(void *obj, gui_event_t *e)
{
    hg_press_t *s = hg_press_find((gui_obj_t *)obj);
    if (s == NULL || e == NULL)
    {
        return;
    }
    if (e->code == GUI_EVENT_TOUCH_PRESSED)
    {
        /* Only the first PRESSED of a touch counts: redraws queue it again */
        if (s->state == HG_PRESS_IDLE && s->armed)
        {
            s->armed = 0U;
            s->state = HG_PRESS_DOWN;
            s->released = 0U;
            s->t0 = gui_ms_get();
            hg_press_raise(s);
        }
    }
    else if (e->code == GUI_EVENT_TOUCH_RELEASED || e->code == GUI_EVENT_TOUCH_CLICKED)
    {
        s->armed = 1U;
        hg_press_unraise(s);
        if (s->state != HG_PRESS_IDLE)
        {
            s->released = 1U;
        }
    }
}

/* Time-driven one-shot: press in fully, then ease back once the finger is up */
static void hg_press_step(hg_press_t *s)
{
    uint32_t now = gui_ms_get();
    uint32_t t = now - s->t0;
    if (s->state == HG_PRESS_DOWN)
    {
        if (t < HG_PRESS_DOWN_MS)
        {
            s->progress = (uint8_t)(t * 255U / HG_PRESS_DOWN_MS);
            return;
        }
        s->state = HG_PRESS_HELD;
    }
    if (s->state == HG_PRESS_HELD)
    {
        s->progress = 255U;
        if (s->released)
        {
            s->state = HG_PRESS_UP;
            s->t0 = now;
        }
        return;
    }
    if (s->state == HG_PRESS_UP)
    {
        if (t < HG_PRESS_UP_MS)
        {
            s->progress = (uint8_t)(255U - t * 255U / HG_PRESS_UP_MS);
            return;
        }
        s->progress = 0U;
        s->state = HG_PRESS_IDLE;
        s->released = 0U;
    }
}

static void hg_press_obj_cb(gui_obj_t *obj, T_OBJ_CB_TYPE cb_type)
{
    hg_press_t *s = hg_press_find(obj);
    if (s == NULL)
    {
        return;
    }
    void (*orig)(gui_obj_t *obj, T_OBJ_CB_TYPE cb_type) = s->orig_cb;

    if (cb_type == OBJ_DESTROY)
    {
        bool call = s->orig_destroy && orig != NULL;
        obj->obj_cb = orig;
        hg_press_unlink(s);
        gui_free(s);
        if (call)
        {
            orig(obj, cb_type);
        }
        return;
    }
    if (cb_type != OBJ_PRE_PROCESS)
    {
        if (orig != NULL)
        {
            orig(obj, cb_type);
        }
        return;
    }

    uint8_t prev = s->progress;
    hg_press_step(s);
    if (s->progress != prev)
    {
        gui_fb_change();
    }
    if (s->progress != 0U)
    {
        float t = (float)s->progress / 255.0f;
        t = 1.0f - (1.0f - t) * (1.0f - t);          /* ease-out */
        float scale = 1.0f + (hg_press_scale[s->mode] - 1.0f) * t;
        float opa = 1.0f + (hg_press_opa[s->mode] - 1.0f) * t;
        float px = (float)(obj->w / 2);
        float py = (float)(obj->h / 2);
        matrix_translate(px, py, obj->matrix);
        matrix_scale(scale, scale, obj->matrix);
        matrix_translate(-px, -py, obj->matrix);
        /* Fade the object itself (its own field) and its children (opacity_value) */
        hg_press_set_opa(obj, (uint8_t)((float)s->opa0 * opa));
        obj->opacity_value = (uint8_t)((float)obj->opacity_value * opa);
        s->faded = 1U;
    }
    else if (s->faded)
    {
        hg_press_set_opa(obj, s->opa0);
        s->faded = 0U;
    }
    if (s->orig_pre && orig != NULL)
    {
        orig(obj, cb_type);
    }
}

void hg_press_attach(gui_obj_t *obj, hg_press_mode_t mode, gui_obj_t *const *raise, uint8_t raise_count)
{
    if (obj == NULL || (uint32_t)mode >= (uint32_t)(sizeof(hg_press_scale) / sizeof(hg_press_scale[0])))
    {
        return;
    }
    hg_press_t *s = hg_press_find(obj);
    if (s == NULL)
    {
        s = (hg_press_t *)gui_malloc(sizeof(hg_press_t));
        if (s == NULL)
        {
            return;
        }
        memset(s, 0, sizeof(hg_press_t));
        s->obj = obj;
        s->orig_cb = obj->obj_cb;
        s->orig_pre = (uint8_t)obj->has_pre_process_cb;
        s->orig_destroy = (uint8_t)obj->has_destroy_cb;
        s->next = hg_press_list;
        hg_press_list = s;
        obj->obj_cb = hg_press_obj_cb;
        obj->has_pre_process_cb = true;
        obj->has_destroy_cb = true;
        gui_obj_add_event_cb(obj, (gui_event_cb_t)hg_press_touch_cb, GUI_EVENT_TOUCH_PRESSED, NULL);
        gui_obj_add_event_cb(obj, (gui_event_cb_t)hg_press_touch_cb, GUI_EVENT_TOUCH_RELEASED, NULL);
        gui_obj_add_event_cb(obj, (gui_event_cb_t)hg_press_touch_cb, GUI_EVENT_TOUCH_CLICKED, NULL);
    }
    else
    {
        /* Attached before (the page was entered again): put it back at rest first */
        hg_press_unraise(s);
        if (s->faded)
        {
            hg_press_set_opa(obj, s->opa0);
        }
    }

    s->mode = (uint8_t)mode;
    s->state = HG_PRESS_IDLE;
    s->released = 0U;
    s->armed = 1U;
    s->progress = 0U;
    s->faded = 0U;
    s->opa0 = hg_press_get_opa(obj);
    s->raise[0] = obj;
    s->raise_count = 1U;
    for (uint8_t k = 0; k < raise_count && raise != NULL && s->raise_count < HG_PRESS_RAISE_MAX; k++)
    {
        s->raise[s->raise_count] = raise[k];
        s->raised_next[s->raise_count] = NULL;
        s->raise_count++;
    }
    s->raised_next[0] = NULL;
}

`;
}
