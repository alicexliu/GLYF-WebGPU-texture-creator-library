import Stats from 'stats.js';
import { GUI } from 'dat.gui';

import { initWebGPU, Renderer, canvasFormat, device } from './node_editor/renderer';
import { TextureRenderer } from './node_editor/texture_render';

import { setupLoaders, Scene } from './stage/scene';
import { Camera } from './stage/camera';
import { Stage } from './stage/stage';
import { createEditor } from './node_editor/editor';
import { graphEditNode } from './node_editor/graph_edit_node';
import { Rete2Graph, setupPngExport } from './node_editor/import_export';
import { Graph } from './library/graph_types';
import { GraphExecution } from './library/parser/graph_execution';
import { GPUGraphExecution } from './library/parser/gpu_graph_execution';
import { setupResizableLayout } from './layout';
import { setNodePreviewTextures } from './node_editor/node_preview';
import { applyMaxCacheSize } from './library/parser/node_cost';


const profileButton = document.getElementById("profileCosts") as HTMLButtonElement;
const cacheMode = document.getElementById("cacheMode") as HTMLSelectElement;
const cacheMaxSize = document.getElementById("cacheMaxSize") as HTMLInputElement;
const cacheMaxSizeValue = document.getElementById("cacheMaxSizeValue") as HTMLOutputElement;

const backendMode = document.getElementById("backendMode") as HTMLSelectElement;
const costRows = document.getElementById("costRows")!;
const costSummary = document.getElementById("costSummary")!;
const costStatus = document.getElementById("costStatus")!;

let execution: GraphExecution | GPUGraphExecution;
let graphUpdates: Promise<boolean> = Promise.resolve(true);

function applyCacheMode(): void {
    if (execution instanceof GraphExecution) {
        cacheMaxSize.disabled = cacheMode.value != "adaptive";
        cacheMaxSizeValue.value = `${cacheMaxSize.value} MB`;

        if (cacheMode.value == "adaptive") {
            applyMaxCacheSize([execution], cacheMaxSize.valueAsNumber * 1024 * 1024);
        } else {
            execution.setCachedNodes(
                cacheMode.value === "static" ? undefined : new Set()
            );
        }
    }
}

async function profileCurrentGraph(): Promise<boolean> {
    try {
        if (execution instanceof GraphExecution) {
            await execution.profileNodeCosts();
            applyCacheMode();
        }
        await execution.profileGraphCost();
        costStatus.textContent =
            (execution instanceof GraphExecution ? "CPU Graph evaluation: " : "GPU Graph evaluation: ") +
            execution.graphTimeMs!.toFixed(4) + " ms.";

        return true;
    } catch (error) {
        costStatus.textContent = "Profiling failed; see the console.";
        console.error(error);
        return false;
    } finally {
        profileButton.disabled = false;
        updateCostPanel();
    }
}

// Queues profiling after pending graph edits
function queueCostProfile(): void {
    profileButton.disabled = true;
    costStatus.textContent = "Measuring...";
    graphUpdates = graphUpdates.then(profileCurrentGraph);
}

// Refreshes the table without rebuilding the editor or renderer
function updateCostPanel(): void {
    if (!execution) {
        return;
    }

    const interpreter = execution instanceof GPUGraphExecution;
    cacheMode.disabled = interpreter;
    costSummary.textContent =
        (interpreter ? "GPU Graph evaluation" : "CPU Graph evaluation") +
        ": last evaluation: " + execution.lastDispatchCount +
        " GPU dispatches. Allocated images: " +
        (execution.allocatedImageBytes / 1048576).toFixed(2) + " MiB.";

    costRows.replaceChildren();
    if (!(execution instanceof GraphExecution)) {
        return;
    }

    for (const row of execution.getNodeCosts()) {
        const tr = document.createElement("tr");
        const cells = [
            "#" + row.id + " " + row.name,
            row.dynamic ? "Dynamic" : "Static",
            row.warmTime == null ? "Not measured" : row.warmTime.toFixed(4),
            row.space == 0 ? "—" : (row.space / 1048576).toFixed(2),
            row.state,
        ];

        for (const value of cells) {
            const td = document.createElement("td");
            td.textContent = value;
            tr.append(td);
        }

        costRows.append(tr);
    }
}

async function applyGraphUpdate(graph: Graph, mode: string): Promise<boolean> {
    try {
        if (mode === "specialized" && execution instanceof GraphExecution && execution.updateGraph(graph)) {
            setNodePreviewTextures(device, canvasFormat, execution.nodePreviews);
            await execution.profileCacheCosts();
            applyCacheMode();
            costStatus.textContent = "";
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
        costStatus.textContent = "";
        updateCostPanel();
        return true;
    } catch (e) {
        console.error("Error executing graph:", e);
        backendMode.value = execution instanceof GPUGraphExecution ? "interpreter" : "specialized";
        costStatus.textContent = (e instanceof Error ? e.message : String(e)) +
            ". Keeping the previous preview.";
        return false;
    }
}

async function updateGraph(graph: Graph): Promise<boolean> {
    const snapshot = structuredClone(graph);
    const mode = backendMode.value;
    graphUpdates = graphUpdates.then(() => applyGraphUpdate(snapshot, mode));
    return graphUpdates;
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
setupPngExport(device, () => Rete2Graph(editor));

// loader for gltf / image
setupLoaders();

let scene = new Scene();
// await scene.loadGltf('./scenes/sponza/Sponza.gltf');

const camera = new Camera();

const stats = new Stats();
stats.showPanel(0);
document.body.appendChild(stats.dom);

const gui = new GUI();

const stage = new Stage(scene, camera, stats);

var renderer: Renderer | undefined;
const renderModes = {
    texture: 'Default texture',
    sphere: 'Sphere',
    normal: 'Normal map',
    normalSphere: 'Normal mapped sphere',
};
const renderMode = { mode: renderModes.texture };
const renderModeController = gui.add(renderMode, 'mode', renderModes);
const spherePosition = { x: 0.5, y: 0.5, radius: 1, yaw: 0, pitch: 0 };

function setRenderer(mode: string = renderMode.mode) {
    renderMode.mode = mode;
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

renderModeController.onChange(setRenderer);

setRenderer();

profileButton.addEventListener("click", queueCostProfile);
cacheMode.addEventListener("change", applyCacheMode);
cacheMaxSize.addEventListener("input", applyCacheMode);
backendMode.addEventListener("change", () => { void updateGraph(Rete2Graph(editor)); });

updateCostPanel();
setInterval(updateCostPanel, 250);
