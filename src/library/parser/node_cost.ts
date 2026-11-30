export interface CostEstimate {
    space: number; // bytes per texture out
    warmTime: number | null; // ms per warm eval of node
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
