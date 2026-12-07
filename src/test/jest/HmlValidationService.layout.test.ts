import { HmlValidationService } from '../../services/HmlValidationService';

/**
 * 规则 14–16：可点区域尺寸、内容出屏、可点区域互相遮挡。
 *
 * 这三条只给 warning，且只对「可点的可见组件」判定。每个用例都成对写：
 * 该报的那条必须报，最容易被误报的那条必须不报。
 *
 * 事件用真实的 `<events><event type="onClick">` 结构——`onClick="fn"` 这种旧
 * 属性写法在解析阶段就被丢弃，拿它造用例会测出一个不存在的前提。
 */

const CLICK = `<events><event type="onClick"><action type="callFunction" functionName="on_tap" /></event></events>`;

const DOC_HEAD = `<?xml version="1.0" encoding="UTF-8"?>
<hml>
  <meta>
    <title>layout fixture</title>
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

function warningsOf(hmlContent: string, needle: string) {
  return new HmlValidationService()
    .validateHml(hmlContent, {})
    .warnings.filter(w => w.type === 'best-practice' && w.message.includes(needle));
}

describe('HmlValidationService layout rules', () => {
  describe('rule 14: touch target size', () => {
    it('warns for a small clickable component with no larger clickable ancestor', () => {
      const warnings = warningsOf(
        docWith(`      <hg_button id="btn_tiny" x="10" y="10" width="20" height="20">${CLICK}</hg_button>\n`),
        'smaller than 32×32',
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0].componentId).toBe('btn_tiny');
    });

    it('does not warn when a larger clickable ancestor covers it (whole card is tappable)', () => {
      const warnings = warningsOf(
        docWith(`      <hg_window id="card" x="0" y="0" width="108" height="96">${CLICK}\n` +
          `        <hg_button id="btn_dot" x="10" y="10" width="8" height="8">${CLICK}</hg_button>\n` +
          `      </hg_window>\n`),
        'smaller than 32×32',
      );
      expect(warnings).toHaveLength(0);
    });

    it('does not warn for a decorative small component with no event', () => {
      const warnings = warningsOf(
        docWith(`      <hg_circle id="dot_deco" x="10" y="10" width="8" height="8" />\n`),
        'smaller than 32×32',
      );
      expect(warnings).toHaveLength(0);
    });

    it('does not warn for a hidden clickable component', () => {
      const warnings = warningsOf(
        docWith(`      <hg_button id="btn_hidden" x="10" y="10" width="20" height="20" visible="false">${CLICK}</hg_button>\n`),
        'smaller than 32×32',
      );
      expect(warnings).toHaveLength(0);
    });
  });

  describe('rule 15: clickable content outside its view', () => {
    it('warns for a clickable component that extends past the view edge', () => {
      const warnings = warningsOf(
        docWith(`      <hg_button id="btn_off" x="200" y="10" width="100" height="60">${CLICK}</hg_button>\n`),
        'extends outside "view_main"',
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0].componentId).toBe('btn_off');
      expect(warnings[0].message).toContain('60px past the right edge');
      expect(warnings[0].message).toContain('extends outside');
    });

    it('warns for a container with content outside the view even without an event', () => {
      // 卡片本身不可点（没有 <events>），但里面的标签会被裁掉——这是可见的坏画面
      const warnings = warningsOf(
        docWith(`      <hg_window id="top_metric_uv" x="200" y="100" width="130" height="80">\n` +
          `        <hg_label id="top_metric_uv_name" x="0" y="0" width="100" height="30" text="紫外线" />\n` +
          `      </hg_window>\n`),
        'extends outside "view_main"',
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0].componentId).toBe('top_metric_uv');
    });

    it('warns for a standalone label outside the view', () => {
      const warnings = warningsOf(
        docWith(`      <hg_label id="lbl_stray" x="220" y="10" width="80" height="30" text="出界" />\n`),
        'extends outside',
      );
      expect(warnings).toHaveLength(1);
    });

    it('does not warn for a background image or shape that bleeds off the edge', () => {
      // 背景图/色块故意超出边界来避免露边，这类不算缺陷
      const warnings = warningsOf(
        docWith(`      <hg_image id="img_bg" x="-20" y="-20" width="300" height="300" src="assets/bg.png" />\n` +
          `      <hg_rect id="rect_bg" x="-10" y="-10" width="280" height="280" />\n`),
        'extends outside',
      );
      expect(warnings).toHaveLength(0);
    });

    it('does not warn for decorative content outside the view (glow circle)', () => {
      const warnings = warningsOf(
        docWith(`      <hg_circle id="glow" x="-64" y="-64" width="200" height="200" />\n`),
        'extends outside',
      );
      expect(warnings).toHaveLength(0);
    });

    it('does not warn for content inside a scrollable list', () => {
      const warnings = warningsOf(
        docWith(`      <hg_list id="list_main" x="0" y="0" width="240" height="240">\n` +
          `        <hg_list_item id="item_deep" x="0" y="0" width="240" height="240">${CLICK}\n` +
          `          <hg_button id="btn_deep" x="0" y="500" width="100" height="60">${CLICK}</hg_button>\n` +
          `        </hg_list_item>\n` +
          `      </hg_list>\n`),
        'extends outside',
      );
      expect(warnings).toHaveLength(0);
    });

    it('does not warn when a position timer moves the component at runtime', () => {
      const warnings = warningsOf(
        docWith(`      <hg_button id="btn_slide" x="200" y="10" width="100" height="60"` +
          ` timers='[{"id":"t1","segments":[{"duration":1000,"actions":[{"type":"position","fromX":0,"toX":200}]}]}]'>${CLICK}</hg_button>\n`),
        'extends outside',
      );
      expect(warnings).toHaveLength(0);
    });
  });

  describe('rule 16: overlapping click targets', () => {
    it('warns when a clickable component is completely covered by a later, also clickable sibling', () => {
      // 两个不同的动作：点 rect_under 的意图和 rect_over 不同，被盖住就是缺陷
      const otherClick = `<events><event type="onClick"><action type="callFunction" functionName="on_other" /></event></events>`;
      const warnings = warningsOf(
        docWith(`      <hg_rect id="rect_under" x="20" y="20" width="100" height="100">${CLICK}</hg_rect>\n` +
          `      <hg_rect id="rect_over" x="0" y="0" width="200" height="200">${otherClick}</hg_rect>\n`),
        'is completely covered by',
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0].componentId).toBe('rect_under');
      expect(warnings[0].message).toContain('rect_over');
    });

    it('does not warn for partial overlap (stacked cards are a design choice)', () => {
      const warnings = warningsOf(
        docWith(`      <hg_rect id="card_a" x="0" y="0" width="100" height="100">${CLICK}</hg_rect>\n` +
          `      <hg_rect id="card_b" x="60" y="60" width="100" height="100">${CLICK}</hg_rect>\n`),
        'is completely covered by',
      );
      expect(warnings).toHaveLength(0);
    });

    it('does not warn when the covering component is not clickable', () => {
      const warnings = warningsOf(
        docWith(`      <hg_rect id="btn_under" x="20" y="20" width="100" height="100">${CLICK}</hg_rect>\n` +
          `      <hg_rect id="veil" x="0" y="0" width="200" height="200" />\n`),
        'is completely covered by',
      );
      expect(warnings).toHaveLength(0);
    });

    it('does not warn when the covering component sits in a different parent', () => {
      const warnings = warningsOf(
        docWith(`      <hg_window id="panel_a" x="0" y="0" width="200" height="200">\n` +
          `        <hg_rect id="rect_solo" x="20" y="20" width="100" height="100">${CLICK}</hg_rect>\n` +
          `      </hg_window>\n` +
          `      <hg_window id="panel_b" x="0" y="0" width="240" height="240">${CLICK}\n` +
          `        <hg_label id="lbl_panel" x="0" y="0" width="10" height="10" text="x" />\n` +
          `      </hg_window>\n`),
        'is completely covered by',
      );
      expect(warnings).toHaveLength(0);
    });
  });
});
