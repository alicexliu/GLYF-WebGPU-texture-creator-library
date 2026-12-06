import type { GraphExecution } from "./graph_execution";

export interface CostEstimate {
    space: number; // bytes per texture out
    warmTime: number | null; // ms per warm eval of node
}

export interface CacheCandidateNode {
    id: number;
    bytes: number;
    warmTime?: number;
    estimatedWork?: number;
}

interface NodeDispatch {
    pipeline: GPUComputePipeline;
    bindGroup: GPUBindGroup;
}

// Combines measured evaluation time with rgba16float image storage
export function estimateNodeCost(
    width: number,
    height: number,
    imageCount: number,
    warmTime?: number
): CostEstimate {
    return {
        space: width * height * imageCount * 8,
        warmTime: warmTime ?? null,
    };
}

// measures cost for CPU and GPU graph executions
export async function measureGraphCost(
    device: GPUDevice,
    encode: (encoder: GPUCommandEncoder) => void
): Promise<number> {
    const evaluate = async () => {
        const encoder = device.createCommandEncoder();
        encode(encoder);
        device.queue.submit([encoder.finish()]);
        await device.queue.onSubmittedWorkDone();
    };

    await evaluate(); // warm up and finish pending gpu work
    const start = performance.now();
    for (let i = 0; i < 16; ++i) {
        await evaluate();
    }
    return (performance.now() - start) / 16;
}

function encodeNodeSample(
    encoder: GPUCommandEncoder,
    record: NodeDispatch,
    width: number,
    height: number,
    samples: number,
    timestampWrites?: GPUComputePassTimestampWrites
): void {
    const pass = encoder.beginComputePass({ timestampWrites });
    pass.setPipeline(record.pipeline);
    pass.setBindGroup(0, record.bindGroup);
    for (let i = 0; i < samples; ++i) {
        pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
    }
    pass.end();
}

export async function measureNodeDispatches(
    device: GPUDevice,
    records: readonly NodeDispatch[],
    width: number,
    height: number,
    samples = 16
): Promise<number[]> {
    const times: (number | undefined)[] = [];
    const queryCount = records.length * 2;
    
    if (queryCount > 0 && queryCount <= 4096 && device.features.has("timestamp-query")) {
        const querySet = device.createQuerySet({ type: "timestamp", count: queryCount });
        const size = queryCount * BigUint64Array.BYTES_PER_ELEMENT;
        const resolved = device.createBuffer({ size, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
        const readback = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });

        try {
            const encoder = device.createCommandEncoder();
            
            for (const [i, record] of records.entries()) {
                encodeNodeSample(encoder, record, width, height, samples, {
                    querySet, beginningOfPassWriteIndex: 2 * i, endOfPassWriteIndex: 2 * i + 1,
                });
            }

            encoder.resolveQuerySet(querySet, 0, queryCount, resolved, 0);
            encoder.copyBufferToBuffer(resolved, 0, readback, 0, size);
            device.queue.submit([encoder.finish()]);
            await readback.mapAsync(GPUMapMode.READ);

            const ticks = new BigUint64Array(readback.getMappedRange());
            for (let i = 0; i < records.length; ++i) {
                const start = ticks[2 * i];
                const end = ticks[2 * i + 1];
                if (end > start) times[i] = Number(end - start) / (1e6 * samples);
            }
        } finally {
            readback.destroy();
            resolved.destroy();
            querySet.destroy();
        }
    }

    // if no usable gpu sample, use queue timing
    const measured: number[] = [];
    for (const [i, record] of records.entries()) {
        let time = times[i];
        
        if (time === undefined) {
            const encoder = device.createCommandEncoder();
            encodeNodeSample(encoder, record, width, height, samples);
            const commands = encoder.finish();
            const start = performance.now();
            device.queue.submit([commands]);
            await device.queue.onSubmittedWorkDone();
            time = (performance.now() - start) / samples;
        }

        measured.push(time);
    }
    return measured;
}

function scoreWork(node: CacheCandidateNode, rate = 1): number {
     return (node.warmTime ?? node.estimatedWork ?? 0) * rate / node.bytes;
}

export function selectCacheNodes<T>(
    materials: ReadonlyMap<T, readonly CacheCandidateNode[]>,
    cacheMaxBytes: number, updateRates?: ReadonlyMap<T, number>,
    maxNodesPerMaterial:number = Infinity
): Map<T, Set<number>> {
    const selected = new Map<T, Set<number>>();
    const ranked: { material: T; node: CacheCandidateNode }[] = [];

    for (const [material, nodes] of materials) {
        selected.set(material, new Set());

        for (const node of nodes) {
            ranked.push({ material, node });
        }
    }

    ranked.sort((a, b) =>
        scoreWork(b.node, updateRates?.get(b.material)) -
        scoreWork(a.node, updateRates?.get(a.material))
    );

    let remaining = cacheMaxBytes;
    for (const { material, node } of ranked) {
        const ids = selected.get(material)!;
        if (node.bytes > remaining || ids.size >= maxNodesPerMaterial) {
            continue;
        }

        selected.get(material)!.add(node.id);
        remaining -= node.bytes;
    }

    return selected;
}

export function applyMaxCacheSize(
    executions: readonly GraphExecution[],
    cacheMaxBytes: number,
    updateRates?: ReadonlyMap<GraphExecution, number>
): void {
    const candidates = new Map(
        executions.map(execution => [execution, execution.getCachableNodes()] as const)
    );

    for (const [execution, ids] of selectCacheNodes(candidates, cacheMaxBytes, updateRates)) {
        execution.setCachedNodes(ids);
    }
}
