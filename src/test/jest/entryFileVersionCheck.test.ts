/**
 * 入口文件里的资源包校验代码由 EntryFileGenerator 生成，校验点必须和 romfs 挂载点一一对应：
 * 无分组查 /version.txt，有分组每组各查 /<name>/version.txt（此时根 romfs 根本不挂载）。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EntryFileGenerator } from '../../codegen/EntryFileGenerator';

const tempDirs: string[] = [];

function generate(
  groups: Array<{ name: string; baseAddr: string }> | undefined,
  assetVersion?: { rootId?: string; groupIds?: Record<string, string> }
): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'entry-file-'));
  tempDirs.push(dir);
  const file = EntryFileGenerator.generate(
    dir,
    'Demo',
    'main_view',
    '0x704D1400',
    groups as any,
    assetVersion
  );
  return fs.readFileSync(file, 'utf-8');
}

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('EntryFileGenerator resource version check', () => {
  it('checks the root romfs version file when the project has no groups', () => {
    const code = generate(undefined, { rootId: '0123456789abcdef' });

    expect(code).toContain('#define APP_ROMFS_VERSION_PATH_ROOT "/version.txt"');
    expect(code).toContain('#define APP_ROMFS_VERSION_ID_ROOT   "0123456789abcdef"');
    expect(code).toContain(
      'if (app_romfs_check(APP_ROMFS_VERSION_PATH_ROOT, APP_ROMFS_VERSION_ID_ROOT) != 0)'
    );
    // 根 romfs 挂载仍然在 SOC 分支里
    expect(code).toContain('gui_vfs_mount_romfs("/", (void *)0x704D1400, 0);');
  });

  it('checks every group mount instead of the unmounted root', () => {
    const code = generate(
      [{ name: 'ota', baseAddr: '0x70500000' }, { name: 'faces', baseAddr: '0x70600000' }],
      { groupIds: { ota: 'aaaaaaaaaaaaaaaa', faces: 'bbbbbbbbbbbbbbbb' } }
    );

    expect(code).toContain('#define APP_ROMFS_VERSION_PATH_OTA "/ota/version.txt"');
    expect(code).toContain('#define APP_ROMFS_VERSION_PATH_FACES "/faces/version.txt"');
    expect(code).toContain('app_romfs_check(APP_ROMFS_VERSION_PATH_OTA, APP_ROMFS_VERSION_ID_OTA)');
    expect(code).toContain('app_romfs_check(APP_ROMFS_VERSION_PATH_FACES, APP_ROMFS_VERSION_ID_FACES)');
    // 有分组时根 romfs 不挂载，也就不校验根
    expect(code).not.toContain('APP_ROMFS_VERSION_ID_ROOT');
    expect(code).not.toContain('gui_vfs_mount_romfs("/",');
  });

  it('skips the whole block when no asset id is known', () => {
    const code = generate(undefined, undefined);

    expect(code).not.toContain('app_romfs_check');
    expect(code).not.toContain('APP_ROMFS_VERSION_PATH_ROOT');
  });

  it('sanitizes group names into valid macro names', () => {
    const code = generate(
      [{ name: 'my-group.v2', baseAddr: '0x70500000' }],
      { groupIds: { 'my-group.v2': 'cccccccccccccccc' } }
    );

    expect(code).toContain('#define APP_ROMFS_VERSION_PATH_MY_GROUP_V2 "/my-group.v2/version.txt"');
    expect(code).toContain('APP_ROMFS_VERSION_ID_MY_GROUP_V2');
  });

  it('shows the mismatch message without creating an unregistered view', () => {
    const code = generate(undefined, { rootId: '0123456789abcdef' });

    // gui_view_create() asserts for a name that has no registered descriptor,
    // so the error text has to be attached to the root.
    expect(code).toContain('gui_text_create(gui_obj_get_root(), "RomfsMismatchText"');
    expect(code).not.toContain('gui_view_create(gui_obj_get_root(), "RomfsMismatch"');
  });
});
