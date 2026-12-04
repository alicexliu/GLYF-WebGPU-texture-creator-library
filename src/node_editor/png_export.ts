// PNG export pipeline: deterministic time evaluation, GPU readback, sprite-sheet assembly.
//
// Export always runs on its own GraphExecution, so the live preview (its time, simulation
// state and viewport) is never touched and needs no restoring afterwards.

import { nodeDefinitions } from "../definitions";
import type { Graph } from "../library/graph_types";
import { GraphExecution } from "../library/parser/graph_execution";
import { displayFragSrc, fullscreenVertSrc } from "../shaders/shaders";

export class ExportCancelled extends Error {
    constructor() {
        super("Export cancelled");
        this.name = "ExportCancelled";
    }
}

export interface CancelToken {
    cancelled: boolean;
}

export interface ExportProgress {
    frame: number;          // 1-based frame being rendered
    total: number;
    time: number;           // graph time of that frame
    simulating: boolean;    // true while stepping a simulation towards `time`
}

const yieldToUI = () => new Promise<void>(resolve => setTimeout(resolve, 0));

const throwIfCancelled = (token: CancelToken) => {
    if (token.cancelled) throw new ExportCancelled();
};

// ---------------------------------------------------------------------------
// GPU texture (rgba16float) -> RGBA8 ImageData
// ---------------------------------------------------------------------------

class TextureReader {
    private readonly target: GPUTexture;
    private readonly buffer: GPUBuffer;
    private readonly paddedBytesPerRow: number;

    private constructor(
        private readonly device: GPUDevice,
        private readonly width: number,
        private readonly height: number,
        private readonly pipeline: GPURenderPipeline,
        private readonly sampler: GPUSampler
    ) {
        this.target = device.createTexture({
            size: [width, height],
            format: "rgba8unorm",
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
        });
        this.paddedBytesPerRow = Math.ceil((width * 4) / 256) * 256;
        this.buffer = device.createBuffer({
            size: this.paddedBytesPerRow * height,
            usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });
    }

    static async create(device: GPUDevice, width: number, height: number): Promise<TextureReader> {
        const pipeline = await device.createRenderPipelineAsync({
            layout: "auto",
            vertex: { module: device.createShaderModule({ code: fullscreenVertSrc }) },
            fragment: {
                module: device.createShaderModule({ code: displayFragSrc }),
                targets: [{ format: "rgba8unorm" }],
            },
        });
        const sampler = device.createSampler({ magFilter: "nearest", minFilter: "nearest" });
        return new TextureReader(device, width, height, pipeline, sampler);
    }

    async read(source: GPUTexture): Promise<ImageData> {
        const { device, width, height } = this;
        const bindGroup = device.createBindGroup({
            layout: this.pipeline.getBindGroupLayout(0),
            entries: [
                { binding: 0, resource: source.createView() },
                { binding: 1, resource: this.sampler },
            ],
        });

        const encoder = device.createCommandEncoder();
        const pass = encoder.beginRenderPass({
            colorAttachments: [{
                view: this.target.createView(),
                clearValue: [0, 0, 0, 0],   // keep alpha: nothing is composited onto black
                loadOp: "clear",
                storeOp: "store",
            }],
        });
        pass.setPipeline(this.pipeline);
        pass.setBindGroup(0, bindGroup);
        pass.draw(3);
        pass.end();
        encoder.copyTextureToBuffer(
            { texture: this.target },
            { buffer: this.buffer, bytesPerRow: this.paddedBytesPerRow, rowsPerImage: height },
            { width, height }
        );
        device.queue.submit([encoder.finish()]);

        await this.buffer.mapAsync(GPUMapMode.READ);
        const mapped = new Uint8Array(this.buffer.getMappedRange());
        const rowBytes = width * 4;
        const pixels = new Uint8ClampedArray(rowBytes * height);
        for (let y = 0; y < height; y++) {
            const src = y * this.paddedBytesPerRow;
            pixels.set(mapped.subarray(src, src + rowBytes), y * rowBytes);
        }
        this.buffer.unmap();
        return new ImageData(pixels, width, height);
    }

    destroy(): void {
        this.target.destroy();
        this.buffer.destroy();
    }
}

// ---------------------------------------------------------------------------
// Deterministic time evaluation
// ---------------------------------------------------------------------------

// GraphExecution.updateTime clamps a frame delta to 0.1 s and banks at most 8 simulation
// steps per call. Advancing in sub-steps of at most 7 steps keeps the bank from ever
// clipping, so a simulation at time t has run exactly floor(t * speed) steps.
const EXECUTION_MAX_DELTA = 0.1;
const SAFE_STEPS_PER_UPDATE = 7;

function simulationSpeeds(graph: Graph): number[] {
    const speeds: number[] = [];
    for (const node of graph.nodes) {
        const def = nodeDefinitions[node.typeId];
        if (!def?.simulation) continue;
        const index = def.parameters.findIndex(p => p.name === "speed");
        const raw = index >= 0 ? (node.parameters[index] ?? def.parameters[index].default) : 0;
        speeds.push(Math.max(0, Number(Array.isArray(raw) ? raw[0] : raw) || 0));
    }
    return speeds;
}

export function graphHasSimulation(graph: Graph): boolean {
    return graph.nodes.some(node => nodeDefinitions[node.typeId]?.simulation);
}

class DeterministicTimeline {
    private execution!: GraphExecution;
    private time = 0;
    private readonly hasSimulation: boolean;
    private readonly maxStep: number;

    private constructor(
        private readonly device: GPUDevice,
        private readonly graph: Graph,
        private readonly size: number
    ) {
        this.hasSimulation = graphHasSimulation(graph);
        const fastest = Math.max(0, ...simulationSpeeds(graph));
        this.maxStep = fastest > 0
            ? Math.min(EXECUTION_MAX_DELTA, SAFE_STEPS_PER_UPDATE / fastest)
            : EXECUTION_MAX_DELTA;
    }

    static async create(device: GPUDevice, graph: Graph, size: number): Promise<DeterministicTimeline> {
        const timeline = new DeterministicTimeline(device, graph, size);
        await timeline.reset();
        return timeline;
    }

    get albedo(): GPUTexture {
        const texture = this.execution.outputs.get("albedo");
        if (!texture) throw new Error("Graph has no albedo output");
        return texture;
    }

    // fresh execution at t = 0 (simulations initialised)
    private async reset(): Promise<void> {
        this.execution?.destroy();
        this.execution = await GraphExecution.create(
            this.device, this.graph, this.size, this.size, false, 0, { profileCache: false }
        );
        this.time = 0;
    }

    private async evaluate(time: number): Promise<void> {
        const encoder = this.device.createCommandEncoder();
        this.execution.updateTime(encoder, time);
        this.device.queue.submit([encoder.finish()]);
        this.time = time;
    }

    async seek(target: number, token: CancelToken, onSimulate?: () => void): Promise<void> {
        if (target < this.time) {
            // simulations can't run backwards: start over
            if (this.hasSimulation) await this.reset();
        }

        if (!this.hasSimulation) {
            await this.evaluate(target);
        } else {
            let substeps = 0;
            while (this.time < target) {
                await this.evaluate(Math.min(target, this.time + this.maxStep));
                if (++substeps % 16 === 0) {
                    onSimulate?.();
                    await this.device.queue.onSubmittedWorkDone();
                    await yieldToUI();
                    throwIfCancelled(token);
                }
            }
        }
        await this.device.queue.onSubmittedWorkDone();
    }

    destroy(): void {
        this.execution?.destroy();
    }
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export interface ExportJob {
    graph: Graph;
    times: number[];        // one per frame, in tile order (left→right, top→bottom)
    tileSize: number;
    columns: number;
    rows: number;
    filename: string;
}

// Renders every frame into one canvas at (col * tile, row * tile) and downloads it as PNG.
export async function runPngExport(
    device: GPUDevice,
    job: ExportJob,
    token: CancelToken,
    onProgress: (progress: ExportProgress) => void
): Promise<void> {
    const { tileSize, columns, rows, times } = job;
    if (times.length === 0) throw new Error("Nothing to export");
    if (times.length > columns * rows) throw new Error("Grid is too small for the frame count");

    const atlas = document.createElement("canvas");
    atlas.width = columns * tileSize;
    atlas.height = rows * tileSize;
    const context = atlas.getContext("2d", { alpha: true });
    if (!context) throw new Error("Could not create a canvas this large");

    // render in increasing time order (required for simulations); place tiles in job order
    const order = times.map((time, index) => ({ time, index })).sort((a, b) => a.time - b.time);

    let timeline: DeterministicTimeline | undefined;
    let reader: TextureReader | undefined;
    try {
        timeline = await DeterministicTimeline.create(device, job.graph, tileSize);
        reader = await TextureReader.create(device, tileSize, tileSize);
        throwIfCancelled(token);

        let cached: { time: number; image: ImageData } | undefined;
        for (const [i, { time, index }] of order.entries()) {
            const progress = { frame: i + 1, total: order.length, time, simulating: false };
            onProgress(progress);

            if (cached?.time !== time) {
                await timeline.seek(time, token, () => onProgress({ ...progress, simulating: true }));
                cached = { time, image: await reader.read(timeline.albedo) };
            }

            // putImageData writes raw RGBA (no compositing), so alpha is preserved exactly
            context.putImageData(cached.image, (index % columns) * tileSize, Math.floor(index / columns) * tileSize);

            await yieldToUI();
            throwIfCancelled(token);
        }
    } finally {
        reader?.destroy();
        timeline?.destroy();
    }

    const blob = await new Promise<Blob>((resolve, reject) =>
        atlas.toBlob(b => (b ? resolve(b) : reject(new Error("PNG encoding failed"))), "image/png")
    );
    throwIfCancelled(token);

    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = job.filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---------------------------------------------------------------------------
// Filenames
// ---------------------------------------------------------------------------

const RESOLUTION_LABELS: Record<number, string> = { 1024: "1k", 2048: "2k", 4096: "4k" };

// 2 -> "2", 1.5 -> "1.5", 0.125 -> "0.125"
const compactSeconds = (t: number) => String(Number(t.toFixed(3)));

export function singleFrameFilename(time: number, resolution: number): string {
    return `texture_t${time.toFixed(2)}s_${RESOLUTION_LABELS[resolution] ?? resolution}.png`;
}

export function flipbookFilename(columns: number, rows: number, range?: { start: number; end: number }, frameCount?: number): string {
    const span = range
        ? `${compactSeconds(range.start)}s-${compactSeconds(range.end)}s`
        : `${frameCount}frames`;
    return `texture_flipbook_${columns}x${rows}_${span}.png`;
}
