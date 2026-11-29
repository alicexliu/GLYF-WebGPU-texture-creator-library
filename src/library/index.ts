import { parseGlyf } from "./parser/glyf_parser";
import { GraphExecution } from "./parser/graph_execution";

export type GlyfSource = string | URL | Blob | ArrayBuffer | ArrayBufferView;

export interface GlyfLoadOptions {
    width?: number;
    height?: number;
}

export interface GlyfMaterial {
    readonly albedo: GPUTexture;
    readonly normal: GPUTexture;
    readonly animated: boolean;
    // call before submitting the frame
    update(timeSeconds: number): void;
    destroy(): void;
}

export async function loadGlyf(
    device: GPUDevice,
    source: GlyfSource,
    { width = 512, height = width }: GlyfLoadOptions = {},
): Promise<GlyfMaterial> {
    let bytes: ArrayBuffer;
    if (typeof source === "string" || source instanceof URL) {
        const response = await fetch(source);
        if (!response.ok) throw new Error(`Failed to load GLYF: HTTP ${response.status}`);
        bytes = await response.arrayBuffer();
    } else if (source instanceof Blob) {
        bytes = await source.arrayBuffer();
    } else if (ArrayBuffer.isView(source)) {
        bytes = new Uint8Array(source.buffer, source.byteOffset, source.byteLength).slice().buffer;
    } else {
        bytes = source;
    }

    const execution = await GraphExecution.create(device, parseGlyf(bytes), width, height);
    const animated = execution.isAnimated;
    let currentTime = 0;
    let destroyed = false;

    return {
        albedo: execution.outputs.get("albedo")!,
        normal: execution.outputs.get("normal")!,
        animated,
        update(timeSeconds) {
            if (destroyed) throw new Error("GLYF material has been destroyed");
            if (!Number.isFinite(timeSeconds)) throw new RangeError("GLYF animation time must be finite");
            if (!animated || timeSeconds === currentTime) return;
            const encoder = device.createCommandEncoder();
            execution.updateTime(encoder, timeSeconds);
            device.queue.submit([encoder.finish()]);
            currentTime = timeSeconds;
        },
        destroy() {
            if (destroyed) return;
            destroyed = true;
            execution.destroy();
        },
    };
}
