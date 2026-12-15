/**
 * 控件定位：HML 节点、资源、事件绑定、回调实现位置。
 *
 * 用临时工程复刻真实工程的形状——生成目录里一个 weak 桩、user/ 里真实现、
 * 头文件一个声明。这三者必须分清：把桩当成用户代码，AI 就会改错文件。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
    classifyCallbackLine,
    collectComponentAssets,
    findCallbackOccurrences,
    locateComponent,
    summarizeCallbacks,
} from '../../services/ComponentLocator';

const HML = (body: string) => `<?xml version="1.0" encoding="UTF-8"?>
<hml>
  <meta>
    <project name="demo" resolution="410X502" pixelMode="RGB565" />
  </meta>
  <view>
    <hg_view id="v_main" entry="true" x="0" y="0" width="410" height="502">
${body}
    </hg_view>
  </view>
</hml>
`;

const PLAY_BUTTON = `      <hg_circle id="btn_play" x="175" y="434" width="60" height="60" radius="30" fillColor="#96F0EB">
        <events>
          <event type="onClick">
            <action type="callFunction" functionName="on_btn_play_click" />
          </event>
        </events>
      </hg_circle>`;

const PLAIN_IMAGE = `      <hg_image id="img_bg" x="0" y="0" width="410" height="502" src="assets/bg.png" />`;

let root: string;
let hmlPath: string;

function write(relative: string, content: string | Buffer): void {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
}

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'hd-locate-'));
    write('project.json', '{"name":"demo"}\n');
    hmlPath = path.join(root, 'ui', 'main.hml');
    write('ui/main.hml', HML(`${PLAY_BUTTON}\n${PLAIN_IMAGE}`));
    write('assets/bg.png', 'x');
});

afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
});

describe('locateComponent', () => {
    it('给出 HML 节点：文件、行号、原文', () => {
        const location = locateComponent({ projectRoot: root, filePath: hmlPath, componentId: 'btn_play' })!;

        expect(location.found).toBe(true);
        expect(location.hml.file).toBe('ui/main.hml');
        expect(location.hml.line).toBe(8); // 1 起始；模板里 <hg_circle> 在第 8 行
        expect(location.hml.snippet).toContain('id="btn_play"');
        expect(location.component).toMatchObject({
            id: 'btn_play',
            type: 'hg_circle',
            parent: 'v_main',
            position: { x: 175, y: 434, width: 60, height: 60 },
        });
    });

    it('列出资源，并标出文件是否存在', () => {
        const location = locateComponent({ projectRoot: root, filePath: hmlPath, componentId: 'img_bg' })!;

        expect(location.assets).toHaveLength(1);
        expect(location.assets[0]).toMatchObject({ attribute: 'src', value: 'assets/bg.png', exists: true, kind: 'image' });
        expect(location.assets[0].absolutePath).toBe(path.join(root, 'assets', 'bg.png'));
    });

    it('HML 里绑定的 callFunction 事件被读出来', () => {
        const location = locateComponent({ projectRoot: root, filePath: hmlPath, componentId: 'btn_play' })!;

        expect(location.events).toEqual([
            {
                type: 'onClick',
                actions: [{ type: 'callFunction', functionName: 'on_btn_play_click' }],
                callbacks: ['on_btn_play_click'],
            },
        ]);
        expect(location.eventsUnbound).toBe(false);
    });

    it('唯一实现时才确认回调位置；生成的 weak 桩不算用户代码', () => {
        write('src/generated/auto_generated_bindings.c', [
            '__attribute__((weak)) void on_btn_play_click(void *obj, gui_event_t *e)',
            '{',
            '    // TODO: Implement on_btn_play_click',
            '}',
        ].join('\n'));
        write('src/user/main_user.c', [
            '#include "main_user.h"',
            '',
            'void on_btn_play_click(void *obj, gui_event_t *e)',
            '{',
            '    /* play */',
            '}',
        ].join('\n'));
        write('src/user/main_user.h', 'void on_btn_play_click(void *obj, gui_event_t *e);\n');

        const location = locateComponent({ projectRoot: root, filePath: hmlPath, componentId: 'btn_play' })!;
        const callback = location.callbacks[0];

        expect(callback.name).toBe('on_btn_play_click');
        expect(callback.confirmed).toBe(true);
        expect(callback.definition).toEqual({ file: 'src/user/main_user.c', line: 3 });
        // 桩与声明仍在候选里，方便 AI 判断，但不参与 confirmed
        expect(callback.occurrences.map(o => o.kind).sort()).toEqual(['declaration', 'definition', 'weak-stub']);
        expect(location.notes).toEqual([]);
    });

    it('只有 weak 桩、没有实现时：不确认，并说明桩不是用户代码', () => {
        write('src/generated/auto_generated_bindings.c', [
            '__attribute__((weak)) void on_btn_play_click(void *obj, gui_event_t *e)',
            '{',
            '    // TODO: Implement on_btn_play_click',
            '}',
        ].join('\n'));

        const location = locateComponent({ projectRoot: root, filePath: hmlPath, componentId: 'btn_play' })!;

        expect(location.callbacks[0].confirmed).toBe(false);
        expect(location.callbacks[0].definition).toBeUndefined();
        expect(location.notes.join('\n')).toContain('generated weak stub is not user code');
    });

    it('有多个实现时不替用户选，只提示需要确认', () => {
        write('src/user/a.c', 'void on_btn_play_click(void *obj, gui_event_t *e)\n{\n}\n');
        write('src/user/b.c', 'void on_btn_play_click(void *obj, gui_event_t *e)\n{\n}\n');

        const location = locateComponent({ projectRoot: root, filePath: hmlPath, componentId: 'btn_play' })!;

        expect(location.callbacks[0].confirmed).toBe(false);
        expect(location.notes.join('\n')).toContain('2 implementations');
    });

    it('HML 没绑事件时只陈述事实，不断言用户代码没控制它', () => {
        const location = locateComponent({ projectRoot: root, filePath: hmlPath, componentId: 'img_bg' })!;

        expect(location.events).toEqual([]);
        expect(location.eventsUnbound).toBe(true);
        // 代码里确实在按 id 操作这个控件——静态扫描看不出来，措辞不能替它下结论
        write('src/user/main_user.c', 'gui_obj_t *bg = gui_obj_find_by_name("img_bg");\n');
        const note = location.notes.join('\n');
        expect(note).toContain('No event is bound');
        expect(note).toContain('do not conclude that user code leaves it untouched');
    });

    it('控件不存在时返回 null，不猜', () => {
        expect(locateComponent({ projectRoot: root, filePath: hmlPath, componentId: 'nope' })).toBeNull();
    });

    it('标出该文件在设计器里有未保存改动', () => {
        const location = locateComponent({
            projectRoot: root,
            filePath: hmlPath,
            componentId: 'btn_play',
            unsavedChanges: true,
        })!;
        expect(location.hml.unsavedChanges).toBe(true);
    });
});

describe('classifyCallbackLine', () => {
    const name = 'on_x';

    it('weak 桩', () => {
        expect(classifyCallbackLine('__attribute__((weak)) void on_x(void *o, gui_event_t *e)', name)).toBe('weak-stub');
    });

    it('头文件声明', () => {
        expect(classifyCallbackLine('void on_x(void *obj, gui_event_t *e);', name)).toBe('declaration');
    });

    it('实现', () => {
        expect(classifyCallbackLine('void on_x(void *obj, gui_event_t *e)', name)).toBe('definition');
        expect(classifyCallbackLine('static void on_x(void *obj) {', name)).toBe('definition');
    });

    it('调用点与注释不算实现', () => {
        expect(classifyCallbackLine('    on_x(obj, e);', name)).toBe('reference');
        expect(classifyCallbackLine('// TODO: Implement on_x', name)).toBe('reference');
    });
});

describe('summarizeCallbacks / findCallbackOccurrences', () => {
    it('没有实现时候选为空、不确认', () => {
        const report = summarizeCallbacks([], 'on_y');
        expect(report.confirmed).toBe(false);
        expect(report.definition).toBeUndefined();
    });

    it('扫描跳过构建产物目录', () => {
        write('src/user/a.c', 'void on_z(void)\n{\n}\n');
        write('build/generated.c', 'void on_z(void)\n{\n}\n');

        const occurrences = findCallbackOccurrences(root, 'on_z');

        expect(occurrences.map(o => o.file)).toEqual(['src/user/a.c']);
    });
});

describe('collectComponentAssets', () => {
    it('字体按 assets 目录解析，图片按工程根解析', () => {
        write('assets/NotoSans.ttf', 'f');
        const component = {
            id: 'lbl',
            type: 'hg_label',
            name: 'lbl',
            position: { x: 0, y: 0, width: 10, height: 10 },
            data: { text: 'hi', fontFile: '/NotoSans.ttf' },
        } as never;

        const assets = collectComponentAssets(root, component);

        expect(assets).toEqual([{
            attribute: 'fontFile',
            value: '/NotoSans.ttf',
            absolutePath: path.join(root, 'assets', 'NotoSans.ttf'),
            exists: true,
            kind: 'font',
        }]);
    });
});
