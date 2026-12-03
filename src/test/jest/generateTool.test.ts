/**
 * generate.mjs 的分发逻辑：工程里那份是否缺失、是否落后于扩展自带的版本，
 * 以及拷贝到工程根目录。版本戳读错会让老生成器静默配新 HML 语法，后果比没有工具更严重。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { GenerateTool, GENERATE_TOOL_FILE } from '../../designer/GenerateTool';

const BANNER = (version: string): string => `// @honeygui-generate-version ${version}\nconsole.log('generator');\n`;

describe('GenerateTool', () => {
    let extensionPath: string;
    let projectRoot: string;

    beforeEach(() => {
        extensionPath = fs.mkdtempSync(path.join(os.tmpdir(), 'honeygui-ext-'));
        projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'honeygui-proj-'));
    });

    afterEach(() => {
        fs.rmSync(extensionPath, { recursive: true, force: true });
        fs.rmSync(projectRoot, { recursive: true, force: true });
    });

    function bundle(version: string): string {
        const source = GenerateTool.bundledPath(extensionPath);
        fs.mkdirSync(path.dirname(source), { recursive: true });
        fs.writeFileSync(source, BANNER(version));
        return source;
    }

    function installed(version: string | undefined): string {
        const target = path.join(projectRoot, GENERATE_TOOL_FILE);
        fs.writeFileSync(target, version ? BANNER(version) : 'console.log("no stamp");\n');
        return target;
    }

    it('reports unavailable when the extension has no bundled tool', () => {
        expect(GenerateTool.status(extensionPath, projectRoot).state).toBe('unavailable');
    });

    it('reports missing when the project has no generator', () => {
        bundle('2.2.14');
        expect(GenerateTool.status(extensionPath, projectRoot)).toEqual({ state: 'missing', bundled: '2.2.14' });
    });

    it('reports current when the version stamps match', () => {
        bundle('2.2.14');
        installed('2.2.14');
        expect(GenerateTool.status(extensionPath, projectRoot).state).toBe('current');
    });

    it('reports outdated when the project copy is older or has no stamp', () => {
        bundle('3.0.0');
        installed('2.2.14');
        expect(GenerateTool.status(extensionPath, projectRoot)).toEqual({
            state: 'outdated',
            installed: '2.2.14',
            bundled: '3.0.0',
        });

        installed(undefined);
        const status = GenerateTool.status(extensionPath, projectRoot);
        expect(status.state).toBe('outdated');
        expect(status.installed).toBeUndefined();
    });

    it('installs into the project root, next to project.json', () => {
        const source = bundle('2.2.14');
        const target = GenerateTool.install(extensionPath, projectRoot);

        expect(target).toBe(path.join(projectRoot, GENERATE_TOOL_FILE));
        expect(fs.readFileSync(target, 'utf-8')).toBe(fs.readFileSync(source, 'utf-8'));
        expect(GenerateTool.status(extensionPath, projectRoot).state).toBe('current');
    });

    it('fails loudly when the extension bundles nothing to install', () => {
        expect(() => GenerateTool.install(extensionPath, projectRoot)).toThrow(/not found/);
    });

    describe('README section', () => {
        function writeReadme(content: string): string {
            const readme = path.join(projectRoot, 'README.md');
            fs.writeFileSync(readme, content, 'utf-8');
            return readme;
        }

        beforeEach(() => {
            installed('2.2.14');
        });

        it('inserts the section before the HML format note and keeps hand-written content', () => {
            const readme = writeReadme('# demo\n\nMy own notes.\n\n## HML File Format\n\nxml here\n');

            expect(GenerateTool.ensureReadmeSection(projectRoot)).toBe(true);

            const text = fs.readFileSync(readme, 'utf-8');
            expect(text).toContain('My own notes.');
            expect(text.indexOf('## Command-line generation')).toBeLessThan(text.indexOf('## HML File Format'));
            expect(text).toContain('node generate.mjs');
        });

        it('appends the section when there is no HML format heading', () => {
            const readme = writeReadme('# demo\n\nMy own notes.\n');

            expect(GenerateTool.ensureReadmeSection(projectRoot)).toBe(true);
            expect(fs.readFileSync(readme, 'utf-8')).toContain('## Command-line generation');
        });

        it('is idempotent: a second call changes nothing', () => {
            const readme = writeReadme('# demo\n');
            GenerateTool.ensureReadmeSection(projectRoot);
            const first = fs.readFileSync(readme, 'utf-8');

            expect(GenerateTool.ensureReadmeSection(projectRoot)).toBe(false);
            expect(fs.readFileSync(readme, 'utf-8')).toBe(first);
        });

        it('replaces a stale section between the markers', () => {
            const readme = writeReadme([
                '# demo',
                '',
                '<!-- honeygui-generate:start -->',
                'old text',
                '<!-- honeygui-generate:end -->',
                '',
                'tail',
                '',
            ].join('\n'));

            expect(GenerateTool.ensureReadmeSection(projectRoot)).toBe(true);
            const text = fs.readFileSync(readme, 'utf-8');
            expect(text).not.toContain('old text');
            expect(text).toContain('node generate.mjs');
            expect(text).toContain('tail');
        });

        it('leaves the project alone when the tool or the README is missing', () => {
            fs.rmSync(path.join(projectRoot, GENERATE_TOOL_FILE));
            const readme = writeReadme('# demo\n');
            expect(GenerateTool.ensureReadmeSection(projectRoot)).toBe(false);

            installed('2.2.14');
            fs.rmSync(readme);
            expect(GenerateTool.ensureReadmeSection(projectRoot)).toBe(false);
            expect(fs.existsSync(readme)).toBe(false);
        });

        it('installing the tool also adds the section', () => {
            bundle('2.2.14');
            const readme = writeReadme('# demo\n');

            GenerateTool.install(extensionPath, projectRoot);

            expect(fs.readFileSync(readme, 'utf-8')).toContain('## Command-line generation');
        });
    });
});
