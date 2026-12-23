import { HmlParser } from '../../hml/HmlParser';
import { HmlSerializer } from '../../hml/HmlSerializer';

/** 往返（parse → serialize）保真：<events> 内的未知属性、注释与未知标签，以及文件头注释，都留在原位 */

function docWith(events: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<hml>
  <meta />
  <view>
    <hg_view id="home" x="0" y="0" width="240" height="240" entry="true">
      ${events}
      <hg_window id="win" x="0" y="0" width="10" height="10" />
    </hg_view>
  </view>
</hml>
`;
}

function parse(content: string) {
  return new HmlParser().parse(content, 'home.hml');
}

function roundTrip(content: string): string {
  return new HmlSerializer().serialize(parse(content));
}

/** 断言各片段都存在，且按给定顺序出现 */
function expectInOrder(text: string, parts: string[]): void {
  let from = 0;
  for (const part of parts) {
    const at = text.indexOf(part, from);
    expect({ part, found: at >= 0 }).toEqual({ part, found: true });
    from = at + part.length;
  }
}

const FULL = docWith(`<events>
        <!-- before event -->
        <event type="onMessage" message="add" priority="2">
          <!-- before action -->
          <action type="setState" target="count" value="{{count &lt; 9 ? count + 1 : 0}}" />
          <custom_step level="1" />
          <action type="sendMessage" message="done" />
          <!-- after actions -->
        </event>
        <event type="onClick">
          <!-- only a comment -->
        </event>
        <!-- after events -->
      </events>`);

describe('HmlParser events round-trip', () => {
  it('keeps unknown attributes on <event> and <action>', () => {
    const written = roundTrip(FULL);
    expect(written).toContain('<event type="onMessage" message="add" priority="2">');
    expect(parse(written).view.components![0].eventConfigs![0].actions[0]).toMatchObject({
      type: 'setState',
      target: 'count',
      extraAttributes: { value: '{{count < 9 ? count + 1 : 0}}' },
    });
  });

  it('keeps comments and unknown tags where they were', () => {
    expectInOrder(roundTrip(FULL), [
      '<events>',
      '<!-- before event -->', '<event type="onMessage"',
      '<!-- before action -->', '<action type="setState"',
      '<custom_step level="1" />', '<action type="sendMessage"',
      '<!-- after actions -->', '</event>',
      '<event type="onClick">', '<!-- only a comment -->', '</event>',
      '<!-- after events -->', '</events>',
      '<hg_window',
    ]);
  });

  it('is idempotent across a second round-trip', () => {
    const once = roundTrip(FULL);
    expect(roundTrip(once)).toBe(once);
  });

  it('keeps trailing comments when the last event is removed or never existed', () => {
    const doc = parse(FULL);
    doc.view.components![0].eventConfigs = [];
    const written = new HmlSerializer().serialize(doc);
    expect(written).not.toContain('<events>');
    expect(written).toContain('<!-- after events -->');

    expect(roundTrip(docWith('<events><!-- todo --></events>'))).toContain('<!-- todo -->');
  });

  it('keeps file header comments above <hml>', () => {
    const content = docWith('').replace('<hml>', '<!--\n  Copyright\n-->\n<hml>');
    const once = roundTrip(content);
    expectInOrder(once, ['<?xml', '<!--\n  Copyright\n-->', '<hml>']);
    expect(roundTrip(once)).toBe(once);
  });

  it('adds nothing to plain events', () => {
    const view = parse(docWith('<events><event type="onClick"><action type="callFunction" functionName="f" /></event></events>'))
      .view.components![0];
    expect(view.eventConfigs).toEqual([
      { type: 'onClick', actions: [{ type: 'callFunction', functionName: 'f' }] },
    ]);
    expect(view.rawChildren).toBeUndefined();
  });
});
