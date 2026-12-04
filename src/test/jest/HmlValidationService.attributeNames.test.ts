import { HmlValidationService } from '../../services/HmlValidationService';

/**
 * 规则 17：属性名拼写检查。
 *
 * 只报「和规范里的某个属性名只差一两个字符」的未知属性。任意未知属性不报——
 * 规范明确允许未知属性原样保留（往返保真），那可能是刻意的。
 */

const DOC_HEAD = `<?xml version="1.0" encoding="UTF-8"?>
<hml>
  <meta>
    <title>attribute fixture</title>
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

function typoWarnings(hmlContent: string) {
  return new HmlValidationService()
    .validateHml(hmlContent, {})
    .warnings.filter(w => w.type === 'best-practice' && w.message.includes('unknown attribute'));
}

describe('HmlValidationService attribute name rule', () => {
  it('flags a misspelled attribute and suggests the real one', () => {
    const warnings = typoWarnings(
      docWith(`      <hg_label id="lbl_1" x="0" y="0" width="100" height="30" fontSiz="24" text="Hi" />\n`),
    );

    expect(warnings).toHaveLength(1);
    expect(warnings[0].componentId).toBe('lbl_1');
    expect(warnings[0].attribute).toBe('fontSiz');
    expect(warnings[0].message).toContain("did you mean 'fontSize'");
  });

  it('cannot flag misspelled on* attributes (the parser drops every on* attribute before validation)', () => {
    // 记录一个已知边界：解析器把 `on*` 属性整体丢弃（事件只认 <events> 子节点），
    // 所以 `onCliick="fn"` 到不了校验器。这类写法在任何版本里都不生效，
    // 属于「写了等于没写」，不是拼写检查能覆盖的范围。
    const warnings = typoWarnings(
      docWith(`      <hg_button id="btn_1" x="0" y="0" width="100" height="60" onCliick="on_tap" />\n`),
    );

    expect(warnings).toHaveLength(0);
  });

  it('says nothing about attributes the spec defines', () => {
    const warnings = typoWarnings(
      docWith(`      <hg_label id="lbl_ok" x="0" y="0" width="100" height="30" fontSize="24" color="#FFFFFF" text="Hi" />\n`),
    );

    expect(warnings).toHaveLength(0);
  });

  it('says nothing about an arbitrary unknown attribute (may be intentional)', () => {
    const warnings = typoWarnings(
      docWith(`      <hg_rect id="rect_1" x="0" y="0" width="10" height="10" myOwnPlatformFlag="1" />\n`),
    );

    expect(warnings).toHaveLength(0);
  });

  it('flags the w/h shorthand, which the parser does not understand', () => {
    const warnings = typoWarnings(
      docWith(`      <hg_rect id="rect_2" x="0" y="0" w="10" h="10" />\n`),
    );

    expect(warnings).toHaveLength(2);
    expect(warnings.map(w => w.attribute).sort()).toEqual(['h', 'w']);
    expect(warnings[0].message).toContain('falls back to the default');
  });

  it('says nothing about other single-character names', () => {
    const warnings = typoWarnings(
      docWith(`      <hg_rect id="rect_3" x="0" y="0" width="10" height="10" z="1" />\n`),
    );

    expect(warnings).toHaveLength(0);
  });

  it('says nothing about custom_ components (their attributes are free-form)', () => {
    const warnings = typoWarnings(
      docWith(`      <custom_widget id="cw_1" x="0" y="0" width="10" height="10" colr="#FFF" />\n`),
    );

    expect(warnings).toHaveLength(0);
  });

  it('does not flag when only the letter case differs', () => {
    const warnings = typoWarnings(
      docWith(`      <hg_label id="lbl_case" x="0" y="0" width="100" height="30" FontSize="24" text="Hi" />\n`),
    );

    expect(warnings).toHaveLength(0);
  });
});
