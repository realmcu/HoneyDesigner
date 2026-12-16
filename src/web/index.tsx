/**
 * HoneyDesigner Web 入口
 */
import React, { useEffect, useState } from 'react';
import ReactDOM from 'react-dom/client';
import '../webview/global.css';
import './web.css';
import '../webview/types';
import { setLocale } from '../webview/i18n';
import { installNumberInputWheel } from '../webview/utils/numberInputWheel';
import { getWebLocale } from './host/webEnvironment';
import { setupServiceWorker } from './host/resourceUrls';
import { StoredProject, remoteProjectOf, rememberRemoteProject } from './host/projectStore';
import { postToEmbedder } from './host/embedBridge';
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

// 构建 Worker：webpack 只有在这种字面写法下才会把 buildWorker.ts 作为独立 chunk 打包
const simulation = new SimulationController(
    () => new Worker(new URL('./sim/buildWorker.ts', import.meta.url))
);
setSimulationController(simulation);

function WebApp() {
    const [project, setProject] = useState<StoredProject | undefined>(() => {
        const params = readUrlParams();
        const ws = params.get('ws');
        return ws ? remoteProjectOf(ws, params.get('file') ?? undefined) : undefined;
    });
    const embed = readUrlParams().get('embed') === '1' || project?.mode === 'remote';

    // 面板里打开的本地工程记进「最近工程」，并告诉外层插件当前是哪个工程：
    // 插件按会话记住它，切会话、重启 DSH 后回到同一个工程
    useEffect(() => {
        if (project?.mode !== 'remote' || !project.ws) {
            return;
        }
        void rememberRemoteProject(project);
        postToEmbedder({ type: 'honeygui:project', ws: project.ws });
    }, [project]);

    const close = () => {
        setProject(undefined);
        postToEmbedder({ type: 'honeygui:project', ws: null });
    };

    return (
        <>
            {project
                ? <Workbench
                    key={project.ws ?? project.id}
                    project={project}
                    embed={embed}
                    onClose={close}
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
