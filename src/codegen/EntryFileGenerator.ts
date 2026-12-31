import * as fs from 'fs';
import * as path from 'path';
import { DEFAULT_ROMFS_BASE_ADDR, ResourceGroupConfig } from '../common/ProjectConfig';
import { AssetVersionInfo } from '../common/AssetVersion';
import { ProtectedAreaMerger } from './honeygui/files';
import { writeFileIfChanged } from '../utils/fileWrite';

/** 一个需要校验的 romfs 挂载点 */
interface VersionMount {
    /** 运行时读取标识的文件路径 */
    filePath: string;
    /** 生成代码时记录下来的标识 */
    expected: string;
    /** 宏名后缀 */
    suffix: string;
}

/** 分组名/资源根名转成 C 宏名后缀 */
function macroSuffix(name: string): string {
    return name.replace(/[^A-Za-z0-9_]/g, '_').toUpperCase();
}

/**
 * Entry file generator
 * Generates the project-level entry file {ProjectName}Entry.c
 */
export class EntryFileGenerator {
    /**
     * Generate the entry file
     * @param srcDir Path to the src directory
     * @param projectName Project name
     * @param entryViewId The ID of the entry view (from HML with entry="true")
     * @param romfsBaseAddr Romfs base address for embedded flashing (e.g. "0x704D1000")
     * @param resourceGroups 资源分组：每个分组单独挂载到 /<name>
     * @param assetVersion 资源包标识：打包 romfs 时写进 version.txt 的同一份值
     */
    static generate(
        srcDir: string,
        projectName: string,
        entryViewId?: string,
        romfsBaseAddr?: string,
        resourceGroups?: ResourceGroupConfig[],
        assetVersion?: AssetVersionInfo
    ): string {
        // Ensure the directory exists
        if (!fs.existsSync(srcDir)) {
            fs.mkdirSync(srcDir, { recursive: true });
        }

        const entryFile = path.join(srcDir, `${projectName}Entry.c`);

        const baseAddr = romfsBaseAddr || DEFAULT_ROMFS_BASE_ADDR;
        const mainViewId = entryViewId || `${projectName}MainView`;

        // 分组 romfs 各自挂到 /<name>。分组 bin 内部不带目录层级，
        // 挂上后与原路径一致：assets/ota/bg.png -> /ota/bg.bin
        const groups = (resourceGroups || []).filter(g => g && g.name && g.baseAddr);
        const groupMounts = groups
            .map(g => `    gui_vfs_mount_romfs("/${g.name}", (void *)${g.baseAddr}, 0);`)
            .join('\n');

        // 有分组时根 romfs 不再参与：资源全在分组里，没有东西挂到 "/"。
        // 再挂一个空的 "/" 会遮住 POSIX 风格的相对路径解析，且与分组挂载抢根。
        const rootMount = groups.length > 0
            ? `    // Resource groups are defined: every resource lives in a group mount below,\n    // so no romfs is mounted at "/".\n`
            : `    gui_vfs_mount_romfs("/", (void *)${baseAddr}, 0);\n`;
        const groupMountBlock = groupMounts ? `${groupMounts}\n` : '';

        const versionBlock = this.generateVersionCheckBlock(groups, assetVersion);

        const content = `#include "gui_api.h"
#include "gui_view.h"
#include "gui_components_init.h"
#include "gui_vfs.h"
// #include "gui_message.h" /* Uncomment together with gui_set_keep_active_time() in app_init */

/* @protected start entry_includes */
// Add user includes here
/* @protected end entry_includes */
${versionBlock.functions}
static int app_init(void)
{
#ifdef _HONEYGUI_SIMULATOR_
    // Simulator: Mount POSIX filesystem
    gui_vfs_mount_posix("/", "./assets");
#else
    // SOC: Mount romfs from flash address
${rootMount}${groupMountBlock}#endif
${versionBlock.verifyCalls}
    /* @protected start app_init_pre */
    // Add user initialization code here (runs before the main view is created)
    /* @protected end app_init_pre */

    /* Optional switches, commented out by default; uncomment when needed:
     * gui_set_keep_active_time(0xFFFFFFFF) keeps the GUI always active;
     * draw_fb_measure_enable turns on framebuffer draw measurement. */
    // gui_set_keep_active_time(0xFFFFFFFF);
    // gui_get_dc()->draw_fb_measure_enable = true;

    gui_view_create(gui_obj_get_root(), "${mainViewId}", 0, 0, 0, 0);

    /* @protected start app_init_post */
    // Add user initialization code here (runs after the main view is created)
    /* @protected end app_init_post */

    return 0;
}

GUI_INIT_APP_EXPORT(app_init);
`;

        // Preserve user code in protected areas across regeneration
        if (fs.existsSync(entryFile)) {
            const existing = fs.readFileSync(entryFile, 'utf-8');
            writeFileIfChanged(entryFile, ProtectedAreaMerger.merge(existing, content));
        } else {
            writeFileIfChanged(entryFile, content);
        }
        return entryFile;
    }

    /**
     * 生成资源包标识校验的代码段。
     *
     * 校验点与 romfs 挂载点一一对应：无分组时查根 romfs 的 /version.txt，
     * 有分组时每组各查 /<name>/version.txt（分组 bin 内部是平的，version.txt 在组根部）。
     * 没有标识信息时整段不生成，保持入口文件干净。
     */
    private static generateVersionCheckBlock(
        groups: ResourceGroupConfig[],
        assetVersion?: AssetVersionInfo
    ): { functions: string; verifyCalls: string } {
        const mounts: VersionMount[] = [];

        if (groups.length > 0) {
            for (const group of groups) {
                const expected = assetVersion?.groupIds?.[group.name];
                if (!expected) { continue; }
                mounts.push({
                    filePath: `/${group.name}/version.txt`,
                    expected,
                    suffix: macroSuffix(group.name),
                });
            }
        } else if (assetVersion?.rootId) {
            mounts.push({ filePath: '/version.txt', expected: assetVersion.rootId, suffix: 'ROOT' });
        }

        if (mounts.length === 0) {
            return { functions: '', verifyCalls: '' };
        }

        const defines = mounts
            .map(m => `#define APP_ROMFS_VERSION_PATH_${m.suffix} "${m.filePath}"\n`
                + `#define APP_ROMFS_VERSION_ID_${m.suffix}   "${m.expected}"`)
            .join('\n');

        const verifyCalls = mounts
            .map(m => `    if (app_romfs_check(APP_ROMFS_VERSION_PATH_${m.suffix}, APP_ROMFS_VERSION_ID_${m.suffix}) != 0)\n`
                + `    {\n`
                + `        return 0; /* error screen shown, do not create the main view */\n`
                + `    }\n`)
            .join('');

        const functions = `
/* Resource pack check: version.txt holds the id computed while packing resources.
 * Missing or different id means the flashed resources do not match this firmware.
 * The message uses the font compiled into the firmware, never one from romfs. */
#include "gui_text.h"
#include "default_font.h"

${defines}

static int app_romfs_check(const char *path, const char *expect)
{
    char got[32] = {0};
    int len;
    gui_vfs_file_t *file = gui_vfs_open(path, GUI_VFS_READ);

    if (file != NULL)
    {
        len = gui_vfs_read(file, got, sizeof(got) - 1);
        gui_vfs_close(file);
        while (len > 0 && (got[len - 1] == '\\n' || got[len - 1] == '\\r' || got[len - 1] == ' '))
        {
            got[--len] = '\\0';
        }
        if (strcmp(got, expect) == 0)
        {
            return 0;
        }
    }

    gui_text_t *text = gui_text_create(gui_obj_get_root(), "RomfsMismatchText",
                                       24, 160, 312, 32);
    gui_text_set(text, "ROMFS NOT MATCH", GUI_FONT_SRC_BMP, gui_rgb(255, 96, 96),
                 (uint16_t)(sizeof("ROMFS NOT MATCH") - 1), 24);
    gui_text_type_set(text, (void *)default_font_bitmap, FONT_SRC_MEMADDR);
    gui_text_mode_set(text, MULTI_LEFT);
    return -1;
}
`;

        return { functions, verifyCalls };
    }
}
