import Stats from 'stats.js';
import { GUI } from 'dat.gui';

import { initWebGPU, Renderer, canvasFormat, device } from './node_editor/renderer';
import { TextureRenderer } from './node_editor/texture_render';

import { setupLoaders, Scene } from './stage/scene';
import { Camera } from './stage/camera';
import { Stage } from './stage/stage';
import { createEditor } from './node_editor/editor';
import { Rete2Graph, setupPngExport } from './node_editor/import_export';
import { Graph } from './library/graph_types';
import { GraphExecution } from './library/parser/graph_execution';
import { setupResizableLayout } from './layout';
import { setNodePreviewTextures } from './node_editor/node_preview';

let execution: GraphExecution;
let latestGraphUpdate = 0;

async function updateGraph(graph: Graph): Promise<boolean> {
    const graphUpdate = ++latestGraphUpdate;
    try {
        const newExecution = await GraphExecution.create(device, graph);
        if (graphUpdate !== latestGraphUpdate) {
            newExecution.destroy();
            return false;
        }

        const old = execution;
        execution = newExecution;
        setNodePreviewTextures(device, canvasFormat, execution.nodePreviews);
        if (renderer) {
            setRenderer();
        }
        old?.destroy();
        return true;
    } catch (e) {
        console.error("Error executing graph:", e);
        return false;
    }
}

// get the GPU adapter + device
setupResizableLayout();
await initWebGPU();

// node graph setup
let ready = false
const editor = await createEditor(document.getElementById("rete")!, g => ready ? updateGraph(g) : undefined);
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
        mode === renderModes.normal ? normalTexture : texture,
        execution,
        normalTexture,
        spherePreview,
        spherePosition,
        mode === renderModes.normalSphere
    );
}

renderModeController.onChange(setRenderer);

setRenderer();
