import simulationShader from "./simulation.wgsl?raw";

const sceneScale = 100;
const blockSize = 128;
const gridSideCount = 22;
const boidBytes = 32; // two vec3f fields with 16-byte alignment

export type Position = [number, number, number];

// hash function from cuda boids project
export function hash(value: number): number {
    value = (value + 0x7ed55d16) + (value << 12);
    value = (value ^ 0xc761c23c) ^ (value >>> 19);
    value = (value + 0x165667b1) + (value << 5);
    value = (value + 0xd3a2646c) ^ (value << 9);
    value = (value + 0xfd7046c5) + (value << 3);
    return ((value ^ 0xb55a4f09) ^ (value >>> 16)) >>> 0;
}

// fill in the positions and initialize velocities to 0
function initialState(positions: readonly Position[]): Float32Array<ArrayBuffer> {
    const state = new Float32Array(positions.length * boidBytes / 4);
    for (let i = 0; i < positions.length; i++) {
        state.set(positions[i], i * (boidBytes / 4));
    }
    return state;
}

// set up the buffers and passes for the coherent grid
export async function createSimulation(device: GPUDevice, positions: readonly Position[]) {
    const count = positions.length;
    if (!Number.isSafeInteger(count) || count < 1) {
        throw new RangeError("Boid count must be a positive integer.");
    }
    const paddedCount = 2 ** Math.ceil(Math.log2(count));
    const particleBlocks = Math.ceil(count / blockSize);
    const indexBlocks = Math.ceil(paddedCount / blockSize);
    const limits = device.limits;
    if (indexBlocks > limits.maxComputeWorkgroupsPerDimension ||
        Math.max(count * boidBytes, paddedCount * 8) > limits.maxStorageBufferBindingSize) {
        throw new RangeError("Boid count exceeds this WebGPU device’s buffer or dispatch limits.");
    }

    const module = device.createShaderModule({ code: simulationShader });
    const pipeline = (entryPoint: string, constants: Record<string, number> = {}) =>
        device.createComputePipelineAsync({
            label: entryPoint,
            layout: "auto",
            compute: { module, entryPoint, constants: { blockSize, ...constants } },
        });
    const [computeIndices, sortIndices, identifyRanges, reorder, step] = await Promise.all([
        pipeline("kernComputeIndices", { gridSideCount }),
        pipeline("sortIndices"),
        pipeline("kernIdentifyCellStartEnd"),
        pipeline("kernReorderCoherent"),
        pipeline("kernUpdateVelNeighborSearchCoherent", { gridSideCount, sceneScale }),
    ]);

    const storage = (label: string, size: number, extraUsage = 0) => device.createBuffer({
        label, size, usage: GPUBufferUsage.STORAGE | extraUsage,
    });
    const state = storage("Boid state", count * boidBytes, GPUBufferUsage.COPY_DST);
    const reordered = storage("Cell-coherent state", count * boidBytes);
    const keys = storage("Cell keys and boid indices", paddedCount * 8);
    const ranges = storage("Cell ranges", gridSideCount ** 3 * 8, GPUBufferUsage.COPY_DST);
    const initial = initialState(positions);

    const bind = (pipeline: GPUComputePipeline, buffers: [number, GPUBufferBinding][]) =>
        device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: buffers.map(([binding, resource]) => ({ binding, resource })),
        });
    const indexGroup = bind(computeIndices, [[0, { buffer: state }], [2, { buffer: keys }]]);
    const rangeGroup = bind(identifyRanges, [[2, { buffer: keys }], [3, { buffer: ranges }]]);
    const reorderGroup = bind(reorder, [[0, { buffer: state }], [1, { buffer: reordered }], [2, { buffer: keys }]]);
    const stepGroup = bind(step, [[0, { buffer: reordered }], [1, { buffer: state }], [2, { buffer: keys }], [3, { buffer: ranges }]]);

    // bitonic sort instead of thrust sort
    const sortSteps: [number, number][] = [];
    for (let size = 2; size <= paddedCount; size *= 2) {
        for (let stride = size / 2; stride >= 1; stride /= 2) {
            sortSteps.push([size, stride]);
        }
    }
    const alignment = limits.minUniformBufferOffsetAlignment;
    const sortParameters = device.createBuffer({
        label: "Bitonic sort parameters",
        size: Math.max(8, sortSteps.length * alignment),
        usage: GPUBufferUsage.UNIFORM,
        mappedAtCreation: true,
    });
    const sortWords = new Uint32Array(sortParameters.getMappedRange());
    const sortGroups = sortSteps.map(([size, stride], i) => {
        const offset = i * alignment;
        sortWords.set([size, stride], offset / 4);
        return bind(sortIndices, [[2, { buffer: keys }], [4, { buffer: sortParameters, offset, size: 8 }]]);
    });
    sortParameters.unmap();

    return {
        state,
        // restore the same starting positions for each benchmark
        reset() {
            device.queue.writeBuffer(state, 0, initial);
        },
        // step the simulation using the coherent grid
        step(encoder: GPUCommandEncoder) {
            encoder.clearBuffer(ranges);
            const pass = encoder.beginComputePass({ label: "Coherent grid" });
            const dispatch = (pipeline: GPUComputePipeline, group: GPUBindGroup, blocks: number) => {
                pass.setPipeline(pipeline);
                pass.setBindGroup(0, group);
                pass.dispatchWorkgroups(blocks);
            };
            dispatch(computeIndices, indexGroup, indexBlocks);
            const sortBlocks = Math.ceil(paddedCount / (2 * blockSize));
            for (const group of sortGroups) {
                dispatch(sortIndices, group, sortBlocks);
            }
            dispatch(identifyRanges, rangeGroup, particleBlocks);
            dispatch(reorder, reorderGroup, particleBlocks);
            dispatch(step, stepGroup, particleBlocks);
            pass.end();
        },
    };
}
