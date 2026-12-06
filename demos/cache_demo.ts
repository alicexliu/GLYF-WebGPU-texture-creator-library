import { NodeType } from '../src/definitions';
import { GlyfManager, GlyfOutput, parseGlyf, type GlyfMaterial } from '../src/library';
import vertexCode from '../src/shaders/fullscreen.vs.wgsl?raw';
import fragmentCode from '../src/shaders/sphere_display.fs.wgsl?raw';

const canvas = document.querySelector<HTMLCanvasElement>("#scene")!;
const filePicker = document.querySelector<HTMLInputElement>("#file")!;
const budget = document.querySelector<HTMLInputElement>("#budget")!;
const budgetValue = document.querySelector<HTMLOutputElement>("#budgetValue")!;
const status = document.querySelector("#status")!;
const cards = document.querySelector("#planets")!;
const resolution = 512;

const presets = [
    { name: "Texture 1", rate: 24, colors: [[.02, .01, .10, 1], [.45, .08, .85, 1], [.55, .95, 1, 1]] },
    { name: "Texture 2", rate: 12, colors: [[.01, .07, .09, 1], [.03, .65, .41, 1], [.80, 1, .52, 1]] },
    { name: "Texture 3", rate: 6, colors: [[.10, .02, .02, 1], [.82, .17, .05, 1], [1, .83, .38, 1]] },
];

type Planet = {
    material: GlyfMaterial;
    rate: number;
    bindGroup: GPUBindGroup;
    cached: HTMLParagraphElement;
    dispatches: HTMLParagraphElement;
    tick: number;
    lastDispatches: number;
};

let device: GPUDevice;
let context: GPUCanvasContext;
let pipeline: GPURenderPipeline;
let sampler: GPUSampler;
let sphereParams: GPUBuffer;
let planets: Planet[] = [];
let started = 0;
let loading = false;
let manager: GlyfManager | undefined;

// decide which nodes to cache with the space all three planets share
function applyBudget(): void {
    manager?.setMaxCacheSize(budget.valueAsNumber * 1024 * 1024);

    for (const planet of planets) {
        const nodes = planet.material.getCachedNodes();
        const names = nodes.map(
            ({ name, warmTime }) => (warmTime === undefined || warmTime === null) 
            ? name : `${name} (${warmTime.toFixed(3)} ms)`
        );
        planet.cached.textContent = `Cached (${nodes.length}): ${names.join(", ") || "—"}`;
    }

    budgetValue.value = `${budget.value} MB`;
}

// use the same glyf for all three planets, each with its own colors and update rate
async function loadPlanets(): Promise<void> {
    const file = filePicker.files?.[0];
    if (!file) {
        return;
    }

    loading = true;
    filePicker.disabled = true;
    budget.disabled = true;

    const next: Planet[] = [];
    const nextCards = document.createDocumentFragment();
    const nextManager = new GlyfManager(device);

    try {
        const source = parseGlyf(await file.arrayBuffer());

        for (const preset of presets) {
            const graph = structuredClone(source);
            // const palette = graph.nodes.find(node => node.typeId == NodeType.GradientMap);
            // keep the noise branches and change the palette
            // if (palette) {
            //     palette.parameters.splice(1, 3, ...preset.colors);
            // }

            const material = await nextManager.load(
                graph, 
                { lodLevels: [{ width: resolution, height: resolution }], 
                updateRate: preset.rate }
            );
            const bindGroup = device.createBindGroup({
                layout: pipeline.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: material.getView(GlyfOutput.Albedo)! },
                    { binding: 1, resource: sampler },
                    { binding: 2, resource: { buffer: sphereParams } },
                    { binding: 3, resource: material.getView(GlyfOutput.Normal)! }
                ],
            });

            const card = document.createElement("article");
            const title = document.createElement("h2");
            title.textContent = preset.name;
            const rate = document.createElement("p");
            rate.textContent = `${preset.rate} Hz texture updates`;
            const cached = document.createElement("p");
            const dispatches = document.createElement("p");
            card.append(title, rate, cached, dispatches);
            nextCards.append(card);

            next.push({
                material, rate: preset.rate, bindGroup, cached, dispatches,
                tick: -1, lastDispatches: -1,
            });
        }

        // cleanup old
        manager?.destroy();
        manager = nextManager;
        planets = next;
        cards.replaceChildren(nextCards);
        started = performance.now();
        applyBudget();
        status.textContent = file.name;
    } catch (error) {
        nextManager.destroy();
        console.error(error);
        status.textContent = "Error loading texture";
    } finally {
        loading = false;
        filePicker.disabled = false;
        filePicker.value = "";
        budget.disabled = planets.length == 0;
    }
}

function draw(now: number): void {
    if (loading || planets.length === 0) {
        scheduleFrame();
        return;
    }

    const cell = Math.max(1, Math.min(
        Math.floor(canvas.clientWidth * window.devicePixelRatio / planets.length),
        Math.floor(device.limits.maxTextureDimension2D / planets.length)
    ));
    
    const resized = canvas.width !== cell * planets.length || canvas.height !== cell;
    const elapsed = Math.max(0, now - started) / 1000;
    if (!resized && !planets.some(planet => Math.floor(elapsed * planet.rate) !== planet.tick)) {
        scheduleFrame();
        return;
    }

    if (resized) {
        canvas.width = cell * planets.length;
        canvas.height = cell;
    }

    const encoder = device.createCommandEncoder();
    for (const planet of planets) {
        const tick = Math.floor(elapsed * planet.rate);
        if (tick == planet.tick) {
            continue;
        }

        planet.tick = tick;
        planet.material.updateTime(encoder, tick / planet.rate);

        const count = planet.material.getStats().lastDispatchCount;
        if (count !== planet.lastDispatches) {
            planet.lastDispatches = count;
            planet.dispatches.textContent = `${count} GPU dispatches on the last texture update`;
        }
    }

    const pass = encoder.beginRenderPass({
        colorAttachments: [{
            view: context.getCurrentTexture().createView(),
            clearValue: [.015, .022, .045, 1],
            loadOp: "clear",
            storeOp: "store",
        }],
    });

    pass.setPipeline(pipeline);
    for (const [index, planet] of planets.entries()) {
        pass.setViewport(index * cell, 0, cell, cell, 0, 1);
        pass.setBindGroup(0, planet.bindGroup);
        pass.draw(3);
    }
    pass.end();

    device.queue.submit([encoder.finish()]);
    void device.queue.onSubmittedWorkDone().then(scheduleFrame, console.error);
}

function scheduleFrame(): void {
    requestAnimationFrame(draw);
}

async function main(): Promise<void> {
    const adapter = (await navigator.gpu.requestAdapter())!;

    device = await adapter.requestDevice({
        requiredFeatures: adapter.features.has("timestamp-query") ? ["timestamp-query"] : [],
    });

    context = canvas.getContext("webgpu")!;
    const format = navigator.gpu.getPreferredCanvasFormat();
    context.configure({ device, format });
    sampler = device.createSampler({ minFilter: "linear", magFilter: "linear" });
    
    sphereParams = device.createBuffer({
        size: 32,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    device.queue.writeBuffer(sphereParams, 0, new Float32Array([
        .5, .5, .9, 0, .35, -.22, 0, 0,
    ]));

    pipeline = await device.createRenderPipelineAsync({
        layout: "auto",
        vertex: { module: device.createShaderModule({ code: vertexCode }), entryPoint: "main" },
        fragment: {
            module: device.createShaderModule({ code: fragmentCode }),
            entryPoint: "main",
            targets: [{ format }],
        },
    });

    filePicker.addEventListener("change", loadPlanets);
    budget.addEventListener("input", applyBudget);
    filePicker.disabled = false;
    status.textContent = "Choose a GLYF file";
    scheduleFrame();
}

void main().catch(console.error);
