export const warmupFrames = 6;
export const sampleFrames = 18;

// measure texture updates and the whole frame with gpu timestamps
export function createGpuTimer(device: GPUDevice) {
    if (!device.features.has("timestamp-query")) return undefined;

    const querySet = device.createQuerySet({ type: "timestamp", count: sampleFrames * 3 });
    const size = BigUint64Array.BYTES_PER_ELEMENT * querySet.count;
    const resolved = device.createBuffer({ size, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
    const readback = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });

    return {
        // write a timestamp before or after the texture work
        mark(encoder: GPUCommandEncoder, index: number) {
            encoder.beginComputePass({ timestampWrites: { querySet, endOfPassWriteIndex: index } }).end();
        },
        // record the last timestamp when the render pass ends
        endFrame(index: number): GPURenderPassTimestampWrites {
            return { querySet, endOfPassWriteIndex: index };
        },
        // read the timestamps for one camera stop
        async read() {
            const encoder = device.createCommandEncoder();
            encoder.resolveQuerySet(querySet, 0, querySet.count, resolved, 0);
            encoder.copyBufferToBuffer(resolved, 0, readback, 0, size);
            device.queue.submit([encoder.finish()]);
            await readback.mapAsync(GPUMapMode.READ);

            const texture: number[] = [];
            const frame: number[] = [];
            const timestamps = new BigUint64Array(readback.getMappedRange());
            for (let i = 0; i < querySet.count; i += 3) {
                const start = timestamps[i];
                const endTexture = timestamps[i + 1];
                const endFrame = timestamps[i + 2];
                if (start > 0n && endTexture >= start && endFrame >= endTexture) {
                    texture.push(Number(endTexture - start) / 1e6);
                    frame.push(Number(endFrame - start) / 1e6);
                }
            }
            readback.unmap();
            return { texture, frame };
        },
    };
}

// get a percentile from the sorted samples
export function percentile(sorted: readonly number[], fraction: number): number | undefined {
    return sorted[Math.ceil(sorted.length * fraction) - 1];
}
