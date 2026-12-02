import { mat4 } from "wgpu-matrix";
import renderShader from "./render.wgsl?raw";
import { createSimulation, type Position } from "./simulation";

// set up the simulation, camera, and render pipeline
export async function createScene(device: GPUDevice, canvas: HTMLCanvasElement, groups: Position[][]) {
    const context = canvas.getContext("webgpu")!;
    const format = navigator.gpu.getPreferredCanvasFormat();
    context.configure({ device, format, alphaMode: "opaque" });

    const simulation = await createSimulation(device, groups.flat());
    const module = device.createShaderModule({ code: renderShader });
    const pipeline = await device.createRenderPipelineAsync({
        layout: "auto",
        vertex: { module, entryPoint: "vertex" },
        fragment: { module, entryPoint: "textured", targets: [{ format }] },
        depthStencil: { format: "depth24plus", depthWriteEnabled: true, depthCompare: "less" },
    });
    const depth = device.createTexture({
        size: [canvas.width, canvas.height],
        format: "depth24plus",
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
    }).createView();
    const camera = new Float32Array(24);
    const cameraBuffer = device.createBuffer({
        size: camera.byteLength,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const sceneBinding = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
            { binding: 0, resource: { buffer: cameraBuffer } },
            { binding: 1, resource: { buffer: simulation.state } },
        ],
    });
    const sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });

    const batches: {
        positions: Position[];
        firstInstance: number;
        binding?: GPUBindGroup;
    }[] = [];
    let firstInstance = 0;
    for (const positions of groups) {
        batches.push({ positions, firstInstance });
        firstInstance += positions.length;
    }

    const projection = mat4.perspective(Math.PI / 3, canvas.width / canvas.height, 0.1, 100);
    const pointSize = 64; // sets size 
    camera.set([pointSize / canvas.width, pointSize / canvas.height], 16);
    camera.set([1, 1, 0, 0], 20);
    return {
        device, context, simulation, pipeline, depth, camera, cameraBuffer,
        sceneBinding, sampler, batches, projection,
    };
}

type Scene = Awaited<ReturnType<typeof createScene>>;

// move the camera along the z axis
export function setCamera(scene: Scene, eye: Position): void {
    const view = mat4.lookAt(eye, [eye[0], eye[1], eye[2] - 1], [0, 1, 0]);
    const viewProjection = mat4.multiply(scene.projection, view);
    scene.camera.set(viewProjection);
    scene.device.queue.writeBuffer(scene.cameraBuffer, 0, scene.camera);
}

// set the uv region to sample from the flipbook
export function setTextureRegion(scene: Scene, region: [number, number, number, number]): void {
    scene.camera.set(region, 20);
    scene.device.queue.writeBuffer(scene.cameraBuffer, 80, scene.camera.subarray(20));
}

// bind a texture to the boids that share this material
export function bindMaterial(scene: Scene, index: number, texture: GPUTextureView): void {
    scene.batches[index].binding = scene.device.createBindGroup({
        layout: scene.pipeline.getBindGroupLayout(1),
        entries: [
            { binding: 0, resource: texture },
            { binding: 1, resource: scene.sampler },
        ],
    });
}

// step the simulation and draw each batch of boids
export function drawScene(
    scene: Scene,
    encoder: GPUCommandEncoder,
    timestampWrites?: GPURenderPassTimestampWrites
): void {
    scene.simulation.step(encoder);
    const pass = encoder.beginRenderPass({
        timestampWrites,
        colorAttachments: [{
            view: scene.context.getCurrentTexture().createView(),
            clearValue: [0, 0, 0, 1],
            loadOp: "clear",
            storeOp: "store",
        }],
        depthStencilAttachment: {
            view: scene.depth,
            depthClearValue: 1,
            depthLoadOp: "clear",
            depthStoreOp: "discard",
        },
    });
    pass.setPipeline(scene.pipeline);
    pass.setBindGroup(0, scene.sceneBinding);
    for (const batch of scene.batches) {
        if (!batch.binding) continue;
        pass.setBindGroup(1, batch.binding);
        pass.draw(6, batch.positions.length, 0, batch.firstInstance);
    }
    pass.end();
}
