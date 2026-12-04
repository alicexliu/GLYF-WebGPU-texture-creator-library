import { GlyfManager, GlyfMaterial, GlyfOutput, parseGlyf  } from "../../src/library";
import { createGpuTimer, percentile, sampleFrames, warmupFrames } from "./benchmark";
import { bindMaterial, createScene, drawScene, setCamera, setTextureRegion } from "./scene";
import { hash, type Position } from "./simulation";
import plasmaUrl from "./cellular-plasma.glyf?url";
import prismUrl from "./prism-waves.glyf?url";
import moltenUrl from "./molten-veins.glyf?url";
import plasmaPng from "./cellular-plasma.png?url";
import prismPng from "./prism-waves.png?url";
import moltenPng from "./molten-veins.png?url";

const canvas = document.querySelector("canvas")!;
const runButton = document.querySelector<HTMLButtonElement>("#benchmark")!;
const distance = document.querySelector<HTMLInputElement>("#distance")!;
const status = document.querySelector("#status")!;
const live = document.querySelector("#live")!;
const resolutions = document.querySelector("#resolutions")!;

const boidCount = 192;
const mb = 1024 * 1024;
const animationSize = 64;
const animationRate = 12;
const animationFrames = 72;
const assets = [
    { name: "Cellular Plasma", glyf: plasmaUrl, png: plasmaPng, minDepth: 25 },
    { name: "Prism Waves", glyf: prismUrl, png: prismPng, minDepth: 15 },
    { name: "Molten Veins", glyf: moltenUrl, png: moltenPng, minDepth: 37 },
];
const lodLevels = [
    { width: animationSize, height: animationSize, maxDistance: 17 },
    { width: 32, height: 32, maxDistance: 30 },
    { width: 16, height: 16 },
];
const cameraStops = [
    { name: "far", distance: 22 },
    { name: "middle", distance: 3 },
    { name: "near", distance: -6 },
];
const modes = [
    { id: "png", lod: false, cacheMaxSize: 0 },
    { id: "fixed", lod: false, cacheMaxSize: 0 },
    { id: "lod", lod: true, cacheMaxSize: 0 },
    { id: "cached", lod: true, cacheMaxSize: 12 * mb },
];
let scene: Awaited<ReturnType<typeof createScene>>;
let manager: GlyfManager;
let timer: ReturnType<typeof createGpuTimer>;
let materials: GlyfMaterial[] = [];
let previewFrame = -1;
let previewPending = false;
let benchmarking = false;

type Playback = {
    assetBytes: number;
    decodeMs: number;
    readyMs: number;
    pngs?: GPUTexture[];
};

// scatter the boids and assign a material to each one
function createPositions(): Position[][] {
    const groups = assets.map(() => [] as Position[]);
    const range = 0x100000000;
    for (let i = 0; i < boidCount; i++) {
        const seed = 9281 + 4 * i;
        const material = hash(seed) % assets.length;
        const { minDepth } = assets[material];
        const depth = minDepth + hash(seed + 1) / range * (48 - minDepth);
        const visibleDepth = depth + cameraStops[cameraStops.length - 1].distance;
        const x = (2 * hash(seed + 2) / range - 1) * visibleDepth * .95;
        const y = (2 * hash(seed + 3) / range - 1) * visibleDepth * .47;
        groups[material].push([x, y, -depth]);
    }
    return groups;
}

// fetch the file bytes before starting the load timer
async function loadBytes(url: string): Promise<ArrayBuffer> {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Could not load asset: ${response.status}`);
    return response.arrayBuffer();
}

// decode a png and upload it as a texture
async function loadPng(device: GPUDevice, bytes: ArrayBuffer) {
    const start = performance.now();
    const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }), {
        colorSpaceConversion: "none",
        premultiplyAlpha: "none",
    });
    const decodeMs = performance.now() - start;
    const size = [image.width, image.height];
    const texture = device.createTexture({
        size,
        format: "rgba8unorm",
        usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    try {
        device.queue.copyExternalImageToTexture({ source: image }, { texture }, size);
        return { texture, decodeMs };
    } catch (error) {
        texture.destroy();
        throw error;
    } finally {
        image.close();
    }
}

// load the animations and time how long it takes to get the textures
async function loadPlayback(png: boolean, initialLod = 0): Promise<Playback> {
    const files = await Promise.all(assets.map(asset => loadBytes(png ? asset.png : asset.glyf)));
    const assetBytes = files.reduce((total, file) => total + file.byteLength, 0);
    const start = performance.now();

    if (png) {
        const pngs: GPUTexture[] = [];
        let decodeMs = 0;
        try {
            for (const file of files) {
                const decoded = await loadPng(scene.device, file);
                pngs.push(decoded.texture);
                decodeMs += decoded.decodeMs;
            }
            await scene.device.queue.onSubmittedWorkDone();
            return { assetBytes, decodeMs, readyMs: performance.now() - start, pngs };
        } catch (error) {
            for (const texture of pngs) texture.destroy();
            throw error;
        }
    }

    const graphs = files.map(file => parseGlyf(file));
    const decodeMs = performance.now() - start;
    const nextManager = new GlyfManager(scene.device, lodLevels);
    nextManager.setMaxCacheSize(0);
    const nextMaterials: GlyfMaterial[] = [];
    try {
        for (const [index, graph] of graphs.entries()) {
            const options = assets[index].glyf === plasmaUrl 
                ? { lodLevels: [lodLevels[0]], initialLod: 0 } : { initialLod };
            nextMaterials.push(await nextManager.load(graph, options));
        }
    } catch (error) {
        nextManager.destroy();
        throw error;
    }
    const readyMs = performance.now() - start;

    const oldManager = manager;
    manager = nextManager;
    materials = nextMaterials;
    for (const [index, material] of materials.entries()) {
        // use the seeded boid positions for the LOD distances
        for (const position of scene.batches[index].positions) {
            manager.register(material, position);
        }
        refreshMaterial(index, material);
        material.onChange(() => refreshMaterial(index, material));
    }
    oldManager?.destroy();
    return { assetBytes, decodeMs, readyMs };
}

// bind the current texture after a material changes lod
function refreshMaterial(index: number, material: GlyfMaterial): void {
    const albedo = material.getView(GlyfOutput.Albedo);
    if (albedo) bindMaterial(scene, index, albedo);
}

// move the camera and return its position for the lod update
function moveCamera(z: number): Position {
    const eye: Position = [0, 0, z];
    setCamera(scene, eye);
    return eye;
}

// update the textures and draw the boids for one frame
function submitFrame(frame: number, sample?: number, playback?: Playback): void {
    const encoder = scene.device.createCommandEncoder();
    if (sample !== undefined) timer?.mark(encoder, 3 * sample);
    const animationFrame = frame % animationFrames;
    if (playback?.pngs) {
        const { width, height } = playback.pngs[0];
        const columns = width / animationSize;
        // sample inside the current tile so filtering doesn't touch the next frame
        setTextureRegion(scene, [
            (animationSize - 1) / width, (animationSize - 1) / height,
            ((animationFrame % columns) * animationSize + .5) / width,
            (Math.floor(animationFrame / columns) * animationSize + .5) / height,
        ]);
    } else {
        manager.update(animationFrame / animationRate, undefined, encoder);
    }
    if (sample !== undefined) timer?.mark(encoder, 3 * sample + 1);
    drawScene(scene, encoder, sample !== undefined ? timer?.endFrame(3 * sample + 2) : undefined);
    scene.device.queue.submit([encoder.finish()]);
}

// count texture bytes and dispatches across materials
function readScene() {
    let bytes = 0;
    let dispatches = 0;
    for (const material of materials) {
        const stats = material.getStats()!;
        bytes += stats.allocatedImageBytes;
        dispatches += stats.lastDispatchCount;
    }
    return { bytes, dispatches };
}

// show the current resolution of each material
function showResolutions(fixedSize?: number): void {
    resolutions.textContent = assets.map(({ name }, index) => {
        const width = fixedSize ?? materials[index].getExecution()!.width;
        return `${name} (${width} × ${width})`;
    }).join(", ");
}

// update the stats below the preview
function showLive(): void {
    const { bytes, dispatches } = readScene();
    live.textContent = `${boidCount} boids, ${materials.length} materials. ` +
        `${dispatches} texture dispatches per update, ${(bytes / mb).toFixed(1)} MB of active images.`;
    showResolutions();
}

// animate the preview between benchmark runs
function preview(now: number): void {
    requestAnimationFrame(preview);
    if (benchmarking || previewPending || document.hidden) return;

    const frame = Math.floor(now * animationRate / 1000);
    submitFrame(frame);
    if (frame !== previewFrame) showLive();
    previewFrame = frame;

    previewPending = true;
    void scene.device.queue.onSubmittedWorkDone().then(() => {
        previewPending = false;
    }).catch(console.error);
}

// update lods when the camera slider changes
async function changeLods(): Promise<void> {
    distance.disabled = true;
    runButton.disabled = true;
    status.textContent = "Updating LODs";
    try {
        await manager.updateLods(moveCamera(distance.valueAsNumber));
        showLive();
        status.textContent = "Ready";
    } catch (error) {
        console.error(error);
        status.textContent = "Could not update LODs";
    } finally {
        distance.disabled = false;
        runButton.disabled = false;
    }
}

// measure one mode at each camera stop and fill in its row
async function runMode(
    mode: typeof modes[number],
    row: HTMLTableRowElement,
    playback?: Playback
): Promise<void> {
    const name = row.querySelector("th")!.textContent;
    if (!playback) {
        status.textContent = `Preparing materials for ${name}`;
        manager.setMaxCacheSize(mode.cacheMaxSize);
        for (const material of materials) await material.setLod(0);
    }
    scene.simulation.reset();

    let frame = 0;
    let totalDispatches = 0;
    let totalBytes = 0;
    let lodSwaps = 0;
    let longestLodBatch: number | undefined;
    const textureSamples: number[] = [];
    const frameSamples: number[] = [];
    const pngs = playback?.pngs;

    for (const stop of cameraStops) {
        distance.valueAsNumber = stop.distance;
        const eye = moveCamera(stop.distance);
        if (mode.lod) {
            status.textContent = `Updating LODs at the ${stop.name} camera position`;
            const previous = materials.map(material => material.getView(GlyfOutput.Albedo));
            const start = performance.now();
            await manager.updateLods(eye);
            const duration = performance.now() - start;
            const swaps = materials.filter(
                (material, i) => material.getView(GlyfOutput.Albedo) !== previous[i]
            ).length;
            if (swaps) {
                lodSwaps += swaps;
                longestLodBatch = Math.max(longestLodBatch ?? 0, duration);
            }
        }

        status.textContent = `Measuring at the ${stop.name} camera position`;
        const bytes = pngs
            ? pngs.reduce((sum, texture) => sum + texture.width * texture.height * 4, 0)
            : readScene().bytes;
        totalBytes += bytes * sampleFrames;
        for (let i = 0; i < warmupFrames + sampleFrames; i++) {
            await new Promise(requestAnimationFrame);
            const sample = i - warmupFrames;
            submitFrame(frame++, sample >= 0 ? sample : undefined, playback);
            if (!pngs && sample >= 0) {
                for (const material of materials) {
                    totalDispatches += material.getStats()!.lastDispatchCount;
                }
            }
            if (!pngs && (i === warmupFrames || i === warmupFrames + sampleFrames - 1)) showLive();
            if ((i + 1) % 4 === 0) await scene.device.queue.onSubmittedWorkDone();
        }
        if (timer) {
            const samples = await timer.read();
            textureSamples.push(...samples.texture);
            frameSamples.push(...samples.frame);
        }
    }

    textureSamples.sort((a, b) => a - b);
    frameSamples.sort((a, b) => a - b);
    const measured = cameraStops.length * sampleFrames;
    const values = [
        pngs ? 0 : percentile(textureSamples, .5),
        pngs ? 0 : percentile(textureSamples, .95),
        percentile(frameSamples, .5),
        totalDispatches / measured,
        totalBytes / measured / mb,
        lodSwaps,
        longestLodBatch,
        playback ? playback.assetBytes / 1024 : undefined,
        playback?.decodeMs,
        playback?.readyMs,
    ];
    for (const [index, cell] of [...row.querySelectorAll("td")].entries()) {
        cell.textContent = values[index]?.toFixed(index === 5 ? 0 : 2) ?? "—";
    }
}

// run all four modes using the same scene and starting positions
async function runBenchmark(): Promise<void> {
    benchmarking = true;
    runButton.disabled = true;
    distance.disabled = true;

    try {
        for (const cell of document.querySelectorAll("td")) cell.textContent = "—";
        await scene.device.queue.onSubmittedWorkDone();
        for (const mode of modes) {
            const row = document.querySelector<HTMLTableRowElement>(`#${mode.id}`)!;
            row.classList.add("active");
            let playback: Playback | undefined;
            try {
                if (mode.id === "png") {
                    status.textContent = "Loading PNG flipbooks";
                    playback = await loadPlayback(true);
                    for (const [index, texture] of playback.pngs!.entries()) {
                        bindMaterial(scene, index, texture.createView());
                    }
                    live.textContent = `${boidCount} boids, ${materials.length} PNG flipbooks.`;
                    showResolutions(animationSize);
                } else if (mode.id === "fixed") {
                    status.textContent = "Loading GLYF animations";
                    playback = await loadPlayback(false);
                }
                await runMode(mode, row, playback);
            } finally {
                if (playback?.pngs) {
                    setTextureRegion(scene, [1, 1, 0, 0]);
                    for (const [index, material] of materials.entries()) refreshMaterial(index, material);
                    for (const texture of playback.pngs) texture.destroy();
                    showLive();
                }
                row.classList.remove("active");
            }
        }
        status.textContent = `Done (${sampleFrames * cameraStops.length} updates per mode${timer ? "" : ", GPU timestamps unavailable"})`;
    } catch (error) {
        console.error(error);
        status.textContent = "Benchmark failed";
    } finally {
        benchmarking = false;
        runButton.disabled = false;
        distance.disabled = false;
    }
}

// start webgpu, load the materials, and hook up the controls
async function main(): Promise<void> {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) throw new Error("WebGPU is unavailable");
    const device = await adapter.requestDevice({
        requiredFeatures: adapter.features.has("timestamp-query") ? ["timestamp-query"] : [],
    });
    timer = createGpuTimer(device);
    scene = await createScene(device, canvas, createPositions());
    const eye = moveCamera(distance.valueAsNumber);
    scene.simulation.reset();

    status.textContent = "Loading materials";
    await loadPlayback(false, lodLevels.length - 1);
    manager.setMaxCacheSize(12 * mb);
    await manager.updateLods(eye);
    showLive();

    distance.addEventListener("input", () => moveCamera(distance.valueAsNumber));
    distance.addEventListener("change", changeLods);
    runButton.addEventListener("click", runBenchmark);
    distance.disabled = false;
    runButton.disabled = false;
    status.textContent = timer ? "Ready" : "Ready (GPU timestamps unavailable)";
    requestAnimationFrame(preview);
}

void main().catch(error => {
    console.error(error);
    status.textContent = "Could not start the benchmark";
});
