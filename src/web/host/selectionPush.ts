/**
 * DSH 面板：把设计器实时选区推给本机宿主
 *
 * VS Code 版是「宿主问、webview 答」：`DesignerPanel.requestSelection()` 发一条
 * `getSelection`，webview 用 `buildRawSelectionSnapshot()` 回一份。浏览器版没有
 * 这个往返——宿主就在同一个页面里，没人会来问，所以方向反过来：这里订阅 store，
 * 选区或内容变化后主动 POST 到同源的 `/api/selection`。
 *
 * 快照结构与 VS Code 版完全一致（`SelectionSnapshot`），宿主补 project/file 两段，
 * 这里由页面自己补：工程根与名字从打开工程时传入。
 *
 * 只在 DSH 远程模式（`project.mode === 'remote'`）启用，GitHub Pages 那种纯静态
 * 托管没有这个端点，上报会静默失败，不影响使用。
 */
import * as path from 'path';
import type { SelectionSnapshot } from '../../shared/selectionContract';
import { useDesignerStore } from '../../webview/store';
import { buildRawSelectionSnapshot } from '../../webview/utils/selectionSnapshot';

/** 拖动/连续点击时的合并窗口：够快让 agent 拿到最新，又不会把请求打爆 */
const DEBOUNCE_MS = 120;

export interface SelectionReporterProject {
    /** 工程根在页面虚拟文件系统里的路径 */
    root: string;
    /** 工程名（project.json 的 name，读不到时是目录名） */
    name: string;
}

export class SelectionReporter {
    private timer: ReturnType<typeof setTimeout> | undefined;
    private unsubscribe: (() => void) | undefined;
    private disposed = false;
    /** 上一次成功上报的内容指纹，避免同一状态重复发送 */
    private lastFingerprint = '';

    constructor(
        private readonly ws: string,
        private readonly project: SelectionReporterProject,
    ) {}

    /** 订阅 store，并先报一次「面板开着但还没选中」的快照 */
    start(): void {
        this.report();
        this.unsubscribe = useDesignerStore.subscribe((state, previous) => {
            if (this.disposed) {
                return;
            }
            // 只关心会影响快照的字段
            if (state.selectedComponent === previous.selectedComponent
                && state.selectedComponents === previous.selectedComponents
                && state.docRevision === previous.docRevision
                && state.currentFilePath === previous.currentFilePath
                && state.isDirty === previous.isDirty) {
                return;
            }
            this.schedule();
        });
    }

    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        if (this.timer !== undefined) {
            clearTimeout(this.timer);
            this.timer = undefined;
        }
        this.unsubscribe?.();
        this.unsubscribe = undefined;
        // 面板关闭：告诉宿主这次会话的选区作废（keepalive 让请求能在卸载中发出）
        void fetch(`/api/selection?ws=${encodeURIComponent(this.ws)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ clear: true }),
            keepalive: true,
        }).catch(() => undefined);
    }

    private schedule(): void {
        if (this.timer !== undefined) {
            clearTimeout(this.timer);
        }
        this.timer = setTimeout(() => {
            this.timer = undefined;
            this.report();
        }, DEBOUNCE_MS);
    }

    private report(): void {
        if (this.disposed) {
            return;
        }
        const state = useDesignerStore.getState();
        const raw = buildRawSelectionSnapshot({
            components: state.components,
            selectedComponent: state.selectedComponent,
            selectedComponents: state.selectedComponents,
            currentFilePath: state.currentFilePath,
            isDirty: state.isDirty,
            docRevision: state.docRevision,
        });
        const snapshot: SelectionSnapshot = {
            source: 'web',
            project: { root: this.project.root, name: this.project.name },
            file: {
                path: raw.filePath,
                // 相对工程根的 POSIX 路径，和 VS Code 版同一语义
                relativePath: raw.filePath ? path.posix.relative(this.project.root, raw.filePath) : '',
            },
            page: raw.page,
            selection: raw.selection,
            dirty: raw.dirty,
            revision: raw.revision,
            capturedAt: Date.now(),
        };
        const fingerprint = `${snapshot.file.path}|${snapshot.selection.ids.join(',')}|${snapshot.revision}|${snapshot.dirty}`;
        if (fingerprint === this.lastFingerprint) {
            return;
        }
        this.lastFingerprint = fingerprint;
        void fetch(`/api/selection?ws=${encodeURIComponent(this.ws)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(snapshot),
        }).catch(() => undefined);
    }
}
