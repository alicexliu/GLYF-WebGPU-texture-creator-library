
import { initWebGPU, Renderer, canvasFormat, device } from './node_editor/renderer';
import { TextureRenderer } from './node_editor/texture_render';

import { setupLoaders, Scene } from './stage/scene';
import { Camera } from './stage/camera';
import { Stage } from './stage/stage';
import { createEditor } from './node_editor/editor';
import { graphEditNode } from './node_editor/graph_edit_node';
import { Rete2Graph } from './node_editor/import_export';
import { setupPngExport } from './node_editor/export_dialog';
import { Graph } from './library/graph_types';
import { GraphExecution } from './library/parser/graph_execution';
import { GPUGraphExecution } from './library/parser/gpu_graph_execution';
import { setupResizableLayout } from './layout';
import { FpsMeter } from './ui/fps_meter';
import { refreshNodePreviews, setNodePreviewTextures } from './node_editor/node_preview';

let execution: GraphExecution | GPUGraphExecution;
let graphUpdates: Promise<boolean> = Promise.resolve(true);
let pendingGraphUpdate: Graph | null = null;
let graphUpdateTimer: number | undefined;
let nodeProfileTimer: number | undefined;

function applyCacheMode(): void {
    if (execution instanceof GraphExecution) {
        execution.setCachedNodes(undefined);
    }
}

function updateNodeLabels(): void {
    if (!(execution instanceof GraphExecution)) {
        return;
    }

    graphEditNode.setTotalTextureTime(execution.graphTimeMs);
    const totalLabel = document.querySelector<HTMLElement>(
        `[data-node-id="${execution.outputNodeId}"] .rete-node-total-label`
    );
    if (totalLabel) {
        totalLabel.textContent = graphEditNode.getTotalTextureTime();
    }

    for (const row of execution.getNodeCosts()) {
        graphEditNode.setCpuTime(row.id, row.cpu ? row.warmTime : null);
        const label = document.querySelector<HTMLElement>(
            `[data-node-id="${row.id}"] .rete-node-cpu-label`
        );
        if (label) {
            label.textContent = graphEditNode.getCpuTime(row.id);
        }
    }
}

async function applyGraphUpdate(graph: Graph, mode: string): Promise<boolean> {
    try {
        if (mode === "specialized" && execution instanceof GraphExecution && execution.updateGraph(graph)) {
            setNodePreviewTextures(device, canvasFormat, execution.nodePreviews);
            const encoder = device.createCommandEncoder();
            const updatedPreviewIds = execution.updateTime(encoder, execution.time);
            device.queue.submit([encoder.finish()]);
            await device.queue.onSubmittedWorkDone();
            refreshNodePreviews(updatedPreviewIds);
            applyCacheMode();
            updateNodeLabels();

            if (nodeProfileTimer !== undefined) {
                window.clearTimeout(nodeProfileTimer);
            }
            nodeProfileTimer = window.setTimeout(async () => {
                if (!(execution instanceof GraphExecution)) return;
                await execution.profileNodeCosts();
                await execution.profileGraphCost();
                updateNodeLabels();
            }, 180);
            return true;
        }

        const newExecution = await (mode === "interpreter"
            ? GPUGraphExecution.create(device, graph)
            : GraphExecution.create(device, graph));
        const old = execution;
        execution = newExecution;

        setNodePreviewTextures(
            device,
            canvasFormat,
            execution instanceof GraphExecution ? execution.nodePreviews : new Map()
        );

        applyCacheMode();
        if (renderer) {
            setRenderer();
        }
        old?.destroy();
        if (execution instanceof GraphExecution) {
            await execution.profileNodeCosts();
            await execution.profileGraphCost();
        }
        updateNodeLabels();
        return true;
    } catch (e) {
        console.error("Error executing graph:", e);
        return false;
    }
}

async function updateGraph(graph: Graph): Promise<boolean> {
    pendingGraphUpdate = structuredClone(graph);

    if (graphUpdateTimer !== undefined) {
        window.clearTimeout(graphUpdateTimer);
    }

    return new Promise<boolean>(resolve => {
        graphUpdateTimer = window.setTimeout(() => {
            graphUpdateTimer = undefined;
            const snapshot = pendingGraphUpdate;
            pendingGraphUpdate = null;
            if (!snapshot) {
                resolve(true);
                return;
            }

            graphUpdates = graphUpdates.then(() => applyGraphUpdate(snapshot, "specialized"));
            void graphUpdates.then(resolve, () => resolve(false));
        }, 16);
    });
}

// get the GPU adapter + device
setupResizableLayout();
await initWebGPU();

// node graph setup
let ready = false
const editor = await createEditor(document.getElementById("rete")!, g => ready ? updateGraph(g) : undefined);
graphEditNode.onSimCommand = (id, command) => {
    if (!(execution instanceof GraphExecution)) return false;
    if (command === "reset") {
        execution.resetSim(id);
        return false;
    }
    // else toggle 
    return execution.toggleSim(id);
};
ready = true;
await updateGraph(Rete2Graph(editor));
// export renders on its own execution; "current time" is read from the live one
setupPngExport(
    device,
    () => Rete2Graph(editor),
    () => (execution instanceof GraphExecution ? execution.time : 0),
    () => (execution instanceof GraphExecution ? execution.width : 512)
);

// loader for gltf / image
setupLoaders();

let scene = new Scene();
// await scene.loadGltf('./scenes/sponza/Sponza.gltf');

const camera = new Camera();

// frame-rate readout in the preview header (replaces the stats.js overlay)
const stats = new FpsMeter(document.getElementById("fpsBadge")!);


const stage = new Stage(scene, camera, stats);

var renderer: Renderer | undefined;
const renderModes = {
    texture: 'Default texture',
    sphere: 'Sphere',
    normal: 'Normal map',
    normalSphere: 'Normal mapped sphere',
};
const renderModeLabels: Record<string, string> = {
    [renderModes.texture]: 'Texture',
    [renderModes.sphere]: 'Sphere',
    [renderModes.normal]: 'Normal map',
    [renderModes.normalSphere]: 'Normal-mapped sphere',
};
const renderMode = { mode: renderModes.texture };

// preview-mode dropdown in the preview header (replaces the dat.gui panel)
const renderModeSelect = document.getElementById("renderModeSelect") as HTMLSelectElement;
for (const value of Object.values(renderModes)) {
    renderModeSelect.add(new Option(renderModeLabels[value] ?? value, value));
}
renderModeSelect.value = renderMode.mode;

// "1024 × 1024 · 54%": output resolution and how large it is drawn in the viewport
const previewResolution = document.getElementById("previewResolution")!;
const mainCanvas = document.getElementById("mainCanvas") as HTMLCanvasElement;
let previewTextureSize: [number, number] | undefined;
let previewIsFlat = true; // zoom % is only meaningful for the flat texture views
function updatePreviewInfo() {
    if (!previewTextureSize) {
        previewResolution.textContent = "";
        return;
    }
    const [width, height] = previewTextureSize;
    const shown = mainCanvas.getBoundingClientRect().width * (window.devicePixelRatio || 1);
    const zoom = width > 0 ? Math.round((shown / width) * 100) : 0;
    previewResolution.textContent = previewIsFlat
        ? `${width} × ${height} · ${zoom}%`
        : `${width} × ${height}`;
}
new ResizeObserver(updatePreviewInfo).observe(mainCanvas);
const spherePosition = { x: 0.5, y: 0.5, radius: 1, yaw: 0, pitch: 0 };

function setRenderer(mode: string = renderMode.mode) {
    renderMode.mode = mode;
    renderModeSelect.value = mode;
    renderer?.stop();

    const texture = execution.outputs.get("albedo");
    if (!texture) {
        throw new Error("Missing albedo output from graph execution");
    }
    const normalTexture = execution.outputs.get("normal");
    if (!normalTexture) {
        throw new Error("Missing normal output from graph execution");
    }

    const spherePreview = mode === renderModes.sphere || mode === renderModes.normalSphere;
    previewTextureSize = [texture.width, texture.height];
    previewIsFlat = !spherePreview;
    updatePreviewInfo();
    renderer = new TextureRenderer(
        stage,
        mode === renderModes.normal || mode === renderModes.normalSphere ? normalTexture : texture,
        execution,
        normalTexture,
        spherePreview,
        spherePosition,
        mode === renderModes.normalSphere
    );
}

renderModeSelect.addEventListener("change", () => setRenderer(renderModeSelect.value));

setRenderer();

updateNodeLabels();
setInterval(updateNodeLabels, 250);
