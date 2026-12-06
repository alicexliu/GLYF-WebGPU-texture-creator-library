// PNG export pipeline: deterministic time evaluation, GPU readback, PNG / image-sequence output.
//
// Export always runs on its own GraphExecution, so the live preview (its time, simulation
// state and viewport) is never touched and needs no restoring afterwards.

import { nodeDefinitions } from "../definitions";
import type { Graph } from "../library/graph_types";
import { GraphExecution } from "../library/parser/graph_execution";
import { displayFragSrc, fullscreenVertSrc } from "../shaders/shaders";
import { createZip } from "./zip";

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
    packing?: boolean;      // true while building the zip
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
//
// The export execution runs its simulations on a "manual" clock: they start fresh at t = 0 and
// only change when we step them, so the frame at time t always has exactly floor(t * speed)
// steps, independent of frame rate. Simulations run at the preview's simulation size and are
// resampled to the frame size, so exports look like the preview at any resolution.

interface SimulationTrack {
    nodeId: number;
    speed: number;
}

const STEPS_PER_SUBMIT = 64;

function simulationTracks(graph: Graph): SimulationTrack[] {
    const tracks: SimulationTrack[] = [];
    for (const node of graph.nodes) {
        const def = nodeDefinitions[node.typeId];
        if (!def?.simulation) continue;
        const index = def.parameters.findIndex(p => p.name === "speed");
        const raw = index >= 0 ? (node.parameters[index] ?? def.parameters[index].default) : 0;
        const speed = Math.max(0, Number(Array.isArray(raw) ? raw[0] : raw) || 0);
        tracks.push({ nodeId: node.id, speed });
    }
    return tracks;
}

export function graphHasSimulation(graph: Graph): boolean {
    return graph.nodes.some(node => nodeDefinitions[node.typeId]?.simulation);
}

class DeterministicTimeline {
    private constructor(
        private readonly device: GPUDevice,
        private readonly execution: GraphExecution,
        private readonly tracks: SimulationTrack[]
    ) {}

    static async create(device: GPUDevice, graph: Graph, size: number, simulationSize: number): Promise<DeterministicTimeline> {
        const tracks = simulationTracks(graph);
        const execution = await GraphExecution.create(device, graph, size, size, false, 0, {
            profileCache: false,
            simulationSize: tracks.length ? simulationSize : undefined,
            simulationClock: "manual",
            fuse: true
        });
        return new DeterministicTimeline(device, execution, tracks);
    }

    get albedo(): GPUTexture {
        const texture = this.execution.outputs.get("albedo");
        if (!texture) throw new Error("Graph has no albedo output");
        return texture;
    }

    // brings one simulation to exactly `target` steps
    private async stepTo(track: SimulationTrack, target: number, token: CancelToken, onSimulate?: () => void) {
        const exec = this.execution;
        let current = exec.getSimulationSteps(track.nodeId);

        if (current > target) {
            // can't run backwards: start over
            const encoder = this.device.createCommandEncoder();
            exec.reinitializeSimulation(encoder, track.nodeId);
            this.device.queue.submit([encoder.finish()]);
            current = 0;
        }

        let remaining = target - current;
        while (remaining > 0) {
            const count = Math.min(STEPS_PER_SUBMIT, remaining);
            const encoder = this.device.createCommandEncoder();
            exec.stepSimulation(encoder, track.nodeId, count);
            this.device.queue.submit([encoder.finish()]);
            remaining -= count;
            if (remaining > 0) {
                onSimulate?.();
                await this.device.queue.onSubmittedWorkDone();
                await yieldToUI();
                throwIfCancelled(token);
            }
        }
    }

    async seek(t: number, token: CancelToken, onSimulate?: () => void): Promise<void> {
        for (const track of this.tracks) {
            await this.stepTo(track, Math.floor(t * track.speed), token, onSimulate);
        }
        // evaluate time-driven nodes at exactly t; simulations just refresh their (resampled) output
        const encoder = this.device.createCommandEncoder();
        this.execution.updateTime(encoder, t);
        this.device.queue.submit([encoder.finish()]);
        await this.device.queue.onSubmittedWorkDone();
    }

    destroy(): void {
        this.execution.destroy();
    }
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export interface ExportJob {
    graph: Graph;
    simulationSize: number;   // simulations run at this size (the preview's), then resample
    times: number[];        // one per frame, in output order
    size: number;           // square frame size in px
    // "png": a single image (first frame); "zip": one numbered PNG per frame in one archive
    output: "png" | "zip";
    filename: string;
}

// frame_0000.png … (at least 4 digits, more for very long sequences)
export function sequenceFrameName(index: number, count: number): string {
    const digits = Math.max(4, String(count - 1).length);
    return `frame_${String(index).padStart(digits, "0")}.png`;
}

function downloadBlob(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Renders each frame time and downloads either one PNG or a zip of numbered PNGs.
export async function runPngExport(
    device: GPUDevice,
    job: ExportJob,
    token: CancelToken,
    onProgress: (progress: ExportProgress) => void
): Promise<void> {
    const { size, times } = job;
    if (times.length === 0) throw new Error("Nothing to export");

    // one reusable 2D canvas for PNG encoding; putImageData writes raw RGBA, so alpha is kept exactly
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const context = canvas.getContext("2d", { alpha: true });
    if (!context) throw new Error("Could not create a canvas for PNG encoding");
    const encodePng = (image: ImageData) => {
        context.putImageData(image, 0, 0);
        return new Promise<Blob>((resolve, reject) =>
            canvas.toBlob(b => (b ? resolve(b) : reject(new Error("PNG encoding failed"))), "image/png")
        );
    };

    // render in increasing time order (required for simulations); keep results in output order
    const order = times.map((time, index) => ({ time, index })).sort((a, b) => a.time - b.time);
    const frames: Blob[] = new Array(times.length);

    let timeline: DeterministicTimeline | undefined;
    let reader: TextureReader | undefined;
    try {
        timeline = await DeterministicTimeline.create(device, job.graph, size, job.simulationSize);
        reader = await TextureReader.create(device, size, size);
        throwIfCancelled(token);

        let cached: { time: number; png: Blob } | undefined;
        for (const [i, { time, index }] of order.entries()) {
            const progress: ExportProgress = { frame: i + 1, total: order.length, time, simulating: false };
            onProgress(progress);

            if (cached?.time !== time) {
                await timeline.seek(time, token, () => onProgress({ ...progress, simulating: true }));
                cached = { time, png: await encodePng(await reader.read(timeline.albedo)) };
            }
            frames[index] = cached.png;

            await yieldToUI();
            throwIfCancelled(token);
        }
    } finally {
        reader?.destroy();
        timeline?.destroy();
    }

    if (job.output === "png") {
        downloadBlob(frames[0], job.filename);
        return;
    }

    onProgress({ frame: times.length, total: times.length, time: times[times.length - 1], simulating: false, packing: true });
    await yieldToUI();
    const zip = await createZip(
        frames.map((png, i) => ({ name: sequenceFrameName(i, times.length), data: png }))
    );
    throwIfCancelled(token);
    downloadBlob(zip, job.filename);
}

// ---------------------------------------------------------------------------
// Filenames
// ---------------------------------------------------------------------------

const RESOLUTION_LABELS: Record<number, string> = { 1024: "1k", 2048: "2k", 4096: "4k" };
const sizeLabel = (size: number) => RESOLUTION_LABELS[size] ?? String(size);

// 2 -> "2", 1.5 -> "1.5", 0.125 -> "0.125"
const compactSeconds = (t: number) => String(Number(t.toFixed(3)));

export function singleFrameFilename(time: number, resolution: number): string {
    return `texture_t${time.toFixed(2)}s_${sizeLabel(resolution)}.png`;
}

// texture_sequence_0s-2s_16f_512.zip  /  texture_sequence_5f_1k.zip
export function sequenceFilename(size: number, frameCount: number, range?: { start: number; end: number }): string {
    const span = range ? `${compactSeconds(range.start)}s-${compactSeconds(range.end)}s_` : "";
    return `texture_sequence_${span}${frameCount}f_${sizeLabel(size)}.zip`;
}
