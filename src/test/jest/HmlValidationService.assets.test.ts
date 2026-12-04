import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { HmlValidationService, ValidationResult } from '../../services/HmlValidationService';

/**
 * 规则 11–13：目标引擎支持、资源文件存在性、文本组件字体。
 *
 * 这三条都需要工程根目录，所以每个用例都在临时目录里造一个最小工程
 * （project.json + assets/），而不是只喂一段 HML 字符串。
 */

const DOC_HEAD = `<?xml version="1.0" encoding="UTF-8"?>
<hml>
  <meta>
    <title>assets fixture</title>
    <project><name>p</name><resolution>240X240</resolution><pixelMode>RGB565</pixelMode></project>
  </meta>
  <view>
    <hg_view id="view_main" entry="true" x="0" y="0" width="240" height="240">
`;

const DOC_TAIL = `    </hg_view>
  </view>
</hml>
`;

function docWith(childrenXml: string): string {
  return DOC_HEAD + childrenXml + DOC_TAIL;
}

interface TempProject {
  root: string;
  hmlPath: string;
  writeAsset(relPath: string): void;
  cleanup(): void;
}

/** 造一个临时工程：project.json + 可选资源文件 + ui/main.hml 占位 */
function makeProject(targetEngine: 'honeygui' | 'lvgl', assets: string[] = []): TempProject {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hml-validate-'));
  fs.writeFileSync(
    path.join(root, 'project.json'),
    JSON.stringify({ name: 'fixture', targetEngine, resolution: '240X240' }, null, 2),
  );
  const hmlPath = path.join(root, 'ui', 'main.hml');
  fs.mkdirSync(path.join(root, 'ui'), { recursive: true });
  fs.writeFileSync(hmlPath, docWith(''));

  const project: TempProject = {
    root,
    hmlPath,
    writeAsset(relPath: string) {
      const target = path.join(root, ...relPath.split('/'));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, Buffer.from([0]));
    },
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };

  for (const asset of assets) {
    project.writeAsset(asset);
  }
  return project;
}

function validate(content: string, project?: TempProject): ValidationResult {
  return new HmlValidationService().validateHml(content, {
    projectRoot: project?.root,
    filePath: project?.hmlPath,
  });
}

describe('HmlValidationService — asset files and engine support', () => {
  let project: TempProject;

  afterEach(() => {
    project?.cleanup();
  });

  describe('rule 12: referenced asset files must exist', () => {
    it('reports an image that is not in assets/', () => {
      project = makeProject('honeygui');
      const result = validate(
        docWith(`      <hg_image id="img_bg" x="0" y="0" width="100" height="100" src="assets/missing.png" />\n`),
        project,
      );

      const errors = result.errors.filter(e => e.type === 'reference');
      expect(errors).toHaveLength(1);
      expect(errors[0].componentId).toBe('img_bg');
      expect(errors[0].attribute).toBe('src');
      expect(errors[0].message).toContain('assets/missing.png');
    });

    it('accepts an image that exists in assets/', () => {
      project = makeProject('honeygui', ['assets/present.png']);
      const result = validate(
        docWith(`      <hg_image id="img_bg" x="0" y="0" width="100" height="100" src="assets/present.png" />\n`),
        project,
      );

      expect(result.errors.filter(e => e.type === 'reference')).toHaveLength(0);
    });

    it('reports a missing imageOn/imageOff pair on a button', () => {
      project = makeProject('honeygui', ['assets/on.png']);
      const result = validate(
        docWith(
          `      <hg_button id="btn_go" x="0" y="0" width="100" height="100" imageOn="assets/on.png" imageOff="assets/off.png" />\n`,
        ),
        project,
      );

      const errors = result.errors.filter(e => e.type === 'reference');
      expect(errors).toHaveLength(1);
      expect(errors[0].attribute).toBe('imageOff');
    });

    it('reports a font file that does not exist', () => {
      project = makeProject('honeygui');
      const result = validate(
        docWith(
          `      <hg_label id="lbl_title" x="0" y="0" width="100" height="30" text="Hi" fontFile="/Missing.ttf" />\n`,
        ),
        project,
      );

      const errors = result.errors.filter(e => e.type === 'reference');
      expect(errors).toHaveLength(1);
      expect(errors[0].attribute).toBe('fontFile');
    });

    it('accepts a font file that exists under assets/', () => {
      project = makeProject('honeygui', ['assets/Font.ttf']);
      const result = validate(
        docWith(
          `      <hg_label id="lbl_title" x="0" y="0" width="100" height="30" text="Hi" fontFile="/Font.ttf" />\n`,
        ),
        project,
      );

      expect(result.errors.filter(e => e.type === 'reference')).toHaveLength(0);
    });

    it('skips the check (with a warning) when no project root is available', () => {
      const result = validate(
        docWith(`      <hg_image id="img_bg" x="0" y="0" width="100" height="100" src="assets/missing.png" />\n`),
      );

      expect(result.errors.filter(e => e.type === 'reference')).toHaveLength(0);
      expect(
        result.warnings.filter(w => w.message.includes('asset files were not checked')),
      ).toHaveLength(1);
    });

    it('does not warn about unchecked assets when nothing references a file', () => {
      const result = validate(docWith(`      <hg_rect id="bg" x="0" y="0" width="100" height="100" />\n`));

      expect(result.warnings.filter(w => w.message.includes('asset files were not checked'))).toHaveLength(0);
    });
  });

  describe('rule 11: component must be supported by the target engine', () => {
    it('reports hg_video on an LVGL project', () => {
      project = makeProject('lvgl');
      const result = validate(
        docWith(`      <hg_video id="vid_intro" x="0" y="0" width="100" height="100" />\n`),
        project,
      );

      const errors = result.errors.filter(e => e.type === 'engine');
      expect(errors).toHaveLength(1);
      expect(errors[0].componentId).toBe('vid_intro');
      expect(errors[0].message).toContain('lvgl');
    });

    it('does not report hg_video on a HoneyGUI project', () => {
      project = makeProject('honeygui');
      const result = validate(
        docWith(`      <hg_video id="vid_intro" x="0" y="0" width="100" height="100" />\n`),
        project,
      );

      expect(result.errors.filter(e => e.type === 'engine')).toHaveLength(0);
    });

    it('reports hg_slider on a HoneyGUI project', () => {
      project = makeProject('honeygui');
      const result = validate(
        docWith(`      <hg_slider id="sld_vol" x="0" y="0" width="100" height="40" />\n`),
        project,
      );

      expect(result.errors.filter(e => e.type === 'engine')).toHaveLength(1);
    });

    it('skips the check when project.json cannot be read', () => {
      const result = validate(docWith(`      <hg_video id="vid_intro" x="0" y="0" width="100" height="100" />\n`));

      expect(result.errors.filter(e => e.type === 'engine')).toHaveLength(0);
    });
  });

  describe('rule 13: text components need a font file', () => {
    it('warns for an hg_label without fontFile', () => {
      project = makeProject('honeygui');
      const result = validate(
        docWith(`      <hg_label id="lbl_title" x="0" y="0" width="100" height="30" text="Hi" />\n`),
        project,
      );

      const warnings = result.warnings.filter(w => w.attribute === 'fontFile');
      expect(warnings).toHaveLength(1);
      expect(warnings[0].componentId).toBe('lbl_title');
    });

    it('does not warn when the font comes from a shared style', () => {
      project = makeProject('honeygui', ['assets/Font.ttf']);
      fs.writeFileSync(
        path.join(project.root, 'styles.json'),
        JSON.stringify({
          version: 1,
          styles: [{ id: 'title_text', name: 'Title', props: { fontFile: '/Font.ttf', fontSize: 24 } }],
        }),
      );

      const result = validate(
        docWith(
          `      <hg_label id="lbl_title" styleName="title_text" x="0" y="0" width="100" height="30" text="Hi" />\n`,
        ),
        project,
      );

      // 样式解析发生在解析阶段：字体来自 styles.json 时既不该报缺字体，也不该报文件不存在
      expect(result.warnings.filter(w => w.attribute === 'fontFile')).toHaveLength(0);
      expect(result.errors.filter(e => e.type === 'reference')).toHaveLength(0);
    });

    it('warns when the shared style is missing its font file on disk', () => {
      project = makeProject('honeygui');
      fs.writeFileSync(
        path.join(project.root, 'styles.json'),
        JSON.stringify({
          version: 1,
          styles: [{ id: 'title_text', name: 'Title', props: { fontFile: '/Absent.ttf' } }],
        }),
      );

      const result = validate(
        docWith(
          `      <hg_label id="lbl_title" styleName="title_text" x="0" y="0" width="100" height="30" text="Hi" />\n`,
        ),
        project,
      );

      expect(result.errors.filter(e => e.type === 'reference')).toHaveLength(1);
    });

    it('does not warn when fontFile is set', () => {
      project = makeProject('honeygui', ['assets/Font.ttf']);
      const result = validate(
        docWith(
          `      <hg_label id="lbl_title" x="0" y="0" width="100" height="30" text="Hi" fontFile="/Font.ttf" />\n`,
        ),
        project,
      );

      expect(result.warnings.filter(w => w.attribute === 'fontFile')).toHaveLength(0);
    });
  });
});
