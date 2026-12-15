/**
 * HoneyDesigner Web 入口
 */
import React, { useState } from 'react';
import ReactDOM from 'react-dom/client';
import '../webview/global.css';
import './web.css';
import '../webview/types';
import { setLocale } from '../webview/i18n';
import { installNumberInputWheel } from '../webview/utils/numberInputWheel';
import { getWebLocale } from './host/webEnvironment';
import { setupServiceWorker } from './host/resourceUrls';
import { StoredProject } from './host/projectStore';
import { ProjectLauncher } from './ui/ProjectLauncher';
import { Workbench } from './ui/Workbench';
import { HostOverlay } from './ui/HostOverlay';
import { SimulationWindow } from './ui/SimulationWindow';
import { SimulationController } from './sim/simulationController';
import { setSimulationController, restartSimulation, stopSimulation } from './host/browserHost';

/**
 * DSH 面板模式：ws 指向宿主服务托管的本地工程目录，文件读写都经 /api。
 * embed=1 时不显示顶部工程栏，只留画布（预览优先）。
 */
function readUrlParams(): URLSearchParams {
    return new URLSearchParams(globalThis.location?.search ?? '');
}

function remoteProjectOf(ws: string): StoredProject {
    const segments = ws.replace(/\\/g, '/').split('/').filter(Boolean);
    return {
        id: 'dsh',
        name: segments[segments.length - 1] || 'project',
        mode: 'remote',
        ws,
        updatedAt: Date.now(),
    };
}

// 构建 Worker：webpack 只有在这种字面写法下才会把 buildWorker.ts 作为独立 chunk 打包
const simulation = new SimulationController(
    () => new Worker(new URL('./sim/buildWorker.ts', import.meta.url))
);
setSimulationController(simulation);

function WebApp() {
    const [project, setProject] = useState<StoredProject | undefined>(() => {
        const ws = readUrlParams().get('ws');
        return ws ? remoteProjectOf(ws) : undefined;
    });
    const embed = readUrlParams().get('embed') === '1' || project?.mode === 'remote';
    return (
        <>
            {project
                ? <Workbench
                    key={project.ws ?? project.id}
                    project={project}
                    embed={embed}
                    onClose={() => setProject(undefined)}
                />
                : <ProjectLauncher embed={embed} onOpen={setProject} />}
            <HostOverlay />
            <SimulationWindow
                onCanvas={canvas => simulation.setCanvas(canvas)}
                onStop={stopSimulation}
                onRestart={restartSimulation}
                onKey={key => simulation.pressKey(key)}
            />
        </>
    );
}

async function main(): Promise<void> {
    const locale = getWebLocale();
    setLocale(locale);
    document.documentElement.lang = locale === 'zh-cn' ? 'zh-CN' : 'en';
    installNumberInputWheel();

    // DSH 面板由本机服务提供，SW 缓存只会让改动看起来没生效
    if (readUrlParams().get('ws') === null) {
        await setupServiceWorker('./sw.js');
    }

    const rootElement = document.getElementById('root')!;
    ReactDOM.createRoot(rootElement).render(<WebApp />);
}

void main();
