import * as fs from 'fs';
import * as path from 'path';
import { HmlValidationService } from '../../services/HmlValidationService';
import { HmlParser } from '../../hml/HmlParser';
import type { Component } from '../../hml/types';

/**
 * The honeygui-designer skill ships HML that AI agents copy almost verbatim, so every
 * example must pass the same validator the extension exposes at /api/validate-hml.
 * Fragments (no <hml> root) cannot be validated as documents; they are checked for
 * resource path formats only.
 */

const SKILL_DIR = path.resolve(__dirname, '../../../vibe-designer/skills/honeygui-designer');
const DOC_FILES = ['SKILL.md', ...fs.readdirSync(path.join(SKILL_DIR, 'references'))
  .filter(name => name.endsWith('.md'))
  .map(name => path.join('references', name))];

interface Snippet { source: string; xml: string }

function xmlBlocks(relPath: string): Snippet[] {
  const text = fs.readFileSync(path.join(SKILL_DIR, relPath), 'utf8');
  const blocks: Snippet[] = [];
  const fence = /```xml\r?\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = fence.exec(text)) !== null) {
    const line = text.slice(0, match.index).split('\n').length;
    blocks.push({ source: `${relPath}:${line}`, xml: match[1] });
  }
  return blocks;
}

const exampleDocs: Snippet[] = fs.readdirSync(path.join(SKILL_DIR, 'assets', 'examples'))
  .filter(name => name.endsWith('.hml'))
  .map(name => ({
    source: `assets/examples/${name}`,
    xml: fs.readFileSync(path.join(SKILL_DIR, 'assets', 'examples', name), 'utf8'),
  }));
const markdownBlocks = DOC_FILES.flatMap(xmlBlocks);
// Skeletons that only show the <meta>/<view> layout (no hg_view) are not complete documents.
const isDocument = (xml: string) =>
  /^\s*(<\?xml[^>]*>\s*(<!--[\s\S]*?-->\s*)*)?<hml[\s>]/.test(xml) && xml.includes('<hg_view');

describe('honeygui-designer skill examples', () => {
  const validator = new HmlValidationService();

  for (const snippet of [...exampleDocs, ...markdownBlocks.filter(b => isDocument(b.xml))]) {
    it(`${snippet.source} passes validate-hml`, () => {
      expect(validator.validateHml(snippet.xml).errors).toEqual([]);
    });
  }

  for (const snippet of [...exampleDocs, ...markdownBlocks]) {
    it(`${snippet.source} uses the resource path conventions`, () => {
      // Lines marked as wrong examples are allowed to show the wrong form.
      const checked = snippet.xml.split('\n')
        .filter((line: string) => !/错误|❌|wrong|Wrong/.test(line))
        .join('\n');
      const badImages = [...checked.matchAll(/\b(src|imageOn|imageOff)="([^"]*)"/g)]
        .map(m => m[2])
        .filter(value => value && !value.startsWith('assets/'));
      const badFonts = [...checked.matchAll(/\bfontFile="([^"]*)"/g)]
        .map(m => m[1])
        .filter(value => value && !value.startsWith('/'));
      expect({ badImages, badFonts }).toEqual({ badImages: [], badFonts: [] });
    });
  }

  // SKILL.md tells agents to keep content inside the round screen and to honour minimum sizes;
  // the bundled examples must follow the same advice or agents copy the violation.
  for (const snippet of exampleDocs) {
    it(`${snippet.source} follows the round-screen and size advice`, () => {
      const components = new HmlParser().parse(snippet.xml).view.components ?? [];
      const byId = new Map(components.map(c => [c.id, c]));
      const absolute = (c: Component): { x: number; y: number } => {
        const parent = c.parent ? byId.get(c.parent) : undefined;
        if (!parent || parent.type === 'hg_view') { return { x: c.position.x, y: c.position.y }; }
        const p = absolute(parent);
        return { x: p.x + c.position.x, y: p.y + c.position.y };
      };
      const insideList = (c: Component): boolean => {
        const parent = c.parent ? byId.get(c.parent) : undefined;
        return !!parent && (parent.type === 'hg_list' || insideList(parent));
      };
      const problems: string[] = [];
      for (const c of components) {
        const { width: w, height: h } = c.position;
        if (c.type === 'hg_button' && (w < 44 || h < 44)) { problems.push(`${c.id} touch ${w}x${h}`); }
        const fontSize = Number(c.style?.fontSize);
        if (fontSize && fontSize < 16) { problems.push(`${c.id} fontSize ${fontSize}`); }
        // Arcs draw a circle smaller than their box; list rows scroll, so their position is not fixed.
        if (c.type === 'hg_view' || c.type === 'hg_arc' || insideList(c) || w >= 454) { continue; }
        const { x, y } = absolute(c);
        const far = Math.max(...[x, x + w].flatMap(px => [y, y + h].map(py => Math.hypot(px - 227, py - 227))));
        if (far > 228) { problems.push(`${c.id} reaches ${Math.round(far)} from centre`); }
      }
      expect(problems).toEqual([]);
    });
  }

  it('finds the snippets it is meant to check', () => {
    expect(exampleDocs.length).toBeGreaterThan(0);
    expect(markdownBlocks.filter(b => isDocument(b.xml)).length).toBeGreaterThan(0);
  });
});
