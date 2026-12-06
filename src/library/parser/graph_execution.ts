import { nodeDefinitions, NodeType } from "../../definitions";
import { Graph, GraphValue, GraphNode, ExecutionPlan, FusedShader, FusedPass } from "../graph_types";
import { asFloat, buildNodeShader, fromVec4, packParams, toVec4, toVec4CPU } from "../node_shader_builder";
import { compileGraph, evaluateUniformNode, getAffectedNodes, getInputChannels, getInputs, getValues, nodeWGSL, selectStaticNodes, topoSort } from "./graph_parser";
import { inputBinding, PARAMS_BINDING, OUTPUT_BINDING, timeBinding, stateBinding } from "../bindings";
import { CacheCandidateNode, estimateNodeCost, measureGraphCost, measureNodeDispatches } from "./node_cost";
import { TextureBudget } from "./texture_budget";


interface SimulationState {
        initPipeline: GPUComputePipeline;
        stepPipeline: GPUComputePipeline;
        initBindGroup: GPUBindGroup;
        stepBindGroups: [GPUBindGroup, GPUBindGroup];
        paramBuffer: GPUBuffer;

        outputTex: GPUTexture;
        statesTex: [GPUTexture, GPUTexture];
        current: 0 | 1;
        needsInit: boolean;
        paused: boolean;
        bank: number;

        // simulation grid size (may differ from the graph's output size)
        simWidth: number;
        simHeight: number;
        // state -> output resampling when sizes differ, one bind group per ping-pong state
        resample?: { pipeline: GPUComputePipeline; bindGroups: [GPUBindGroup, GPUBindGroup] };

        // steps run since the last (re)initialisation
        steps: number;
}

export interface GraphExecutionOptions {
    profileCache?: boolean;
    // run simulation nodes at this square size instead of the output size (output is resampled)
    simulationSize?: number;
    // "realtime": simulations advance with time deltas in updateTime (live preview / library)
    // "manual":   simulations only advance through stepSimulation() (deterministic export)
    simulationClock?: "realtime" | "manual";
}

export class GraphExecution {
    readonly outputs = new Map<string, GPUTexture>();
    readonly nodePreviews = new Map<number, GPUTexture>();
    private readonly previewRecordIds = new Map<number, number>();
    private readonly pipelines = new Map<NodeType, GPUComputePipeline>();
    private readonly buffers: GPUBuffer[] = [];
    private readonly allocatedTextures: GPUTexture[] = [];
    private default?: GPUTexture;
    private readonly timeBuffer: GPUBuffer;

    // regular nodes records
    private readonly nodeRecords = new Map<number,
                      {pipeline: GPUComputePipeline, bindGroup: GPUBindGroup, paramsBuffer: GPUBuffer}>();

    // simulation nodes records
    private readonly simNodesRecords = new Map<number, SimulationState>();
    private readonly simPipelines = new Map<NodeType, {init: GPUComputePipeline, step: GPUComputePipeline}>();

    
    private plan!: ExecutionPlan;
    private currentTime = 0;
    private readonly textures = new Map<number, GPUTexture[]>();
    private readonly uniformNodes = new Map<number, GraphValue[]>();
    
    private readonly animatedUniformNodes: GraphNode[] = []; // topologically ordered
    private readonly animatedUniformBindings: Array<{
        targetNodeId: number;
        socketIndex: number;
        upstreamNodeId: number;
        upstreamSocket: number;
    }> = [];

    private readonly validResults = new Set<number>();
    private simulationSize?: number;
    private simulationClock: "realtime" | "manual" = "realtime";
    private readonly resamplePipelines = new Map<string, Promise<GPUComputePipeline>>();
    private readonly resampleSamplers = new Map<string, GPUSampler>();
    private cachedNodes = new Set<number>();
    readonly lastScheduledNodes: number[] = [];

    private readonly warmCosts = new Map<number, number>();

    // ordered stages to execute on subsequent updates
    private runtimeSteps: ((encoder: GPUCommandEncoder, frameDelta: number) => void)[] = [];
    private lodPass?: FusedPass;
    private fusedCache?: { pass: FusedPass; exports: GraphNode[] };

    isProfiling = false;
    profileMs = 0;
    graphTimeMs: number | null = null;
    lastDispatchCount = 0;

    private constructor(
        private readonly device: GPUDevice,
        public width: number,
        public height: number,
        private readonly enablePreviews: boolean,
        initialTime: number,
        private readonly textureBudget?: TextureBudget
    ) {
        this.currentTime = initialTime;
        this.timeBuffer = this.device.createBuffer({
            size: 4,//f32
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
        });
        this.buffers.push(this.timeBuffer);
        this.setTime(initialTime);
    }

    // Takes in a Graph and executes it on GPU
    // returns a handler to get albedo
    static async create(
        device: GPUDevice,
        graph: Graph,
        width = 512,
        height = 512,
        enablePreviews = true,
        initialTime = 0,
        {
            profileCache = true,
            simulationSize,
            simulationClock = "realtime",
            textureBudget,
            fuse = simulationClock === "realtime" && simulationSize === undefined,
            fusedCacheIds = new Set<number>(),
        }: {
            profileCache?: boolean;
            simulationSize?: number;
            simulationClock?: "realtime" | "manual";
            textureBudget?: TextureBudget;
            fuse?: boolean;
            fusedCacheIds?: ReadonlySet<number>;
        } = {}
    ): Promise<GraphExecution> {
        if (
            !Number.isInteger(width) || !Number.isInteger(height) || 
            width < 1 || height < 1 || width > device.limits.maxTextureDimension2D || height > device.limits.maxTextureDimension2D) {
                throw new Error(`Invalid dimensions for texture`);
            }

            const nodeIds = new Set<number>();
            for (const node of graph.nodes) {
                if (nodeIds.has(node.id)) {
                    throw new Error(`Invalid graph, node ${node.id} is duplicated`);
                }
                nodeIds.add(node.id);
            }

            if (simulationSize !== undefined && (!Number.isInteger(simulationSize) || simulationSize < 1 ||
                simulationSize > device.limits.maxTextureDimension2D)) {
                throw new Error(`Invalid simulation size ${simulationSize}`);
            }

            const execution = new GraphExecution(
                device, width, height, enablePreviews, initialTime, textureBudget);
            execution.simulationSize = simulationSize;
            execution.simulationClock = simulationClock;

            try {
                await execution.run(graph, fuse, fusedCacheIds);
                if (profileCache) await execution.profileCacheCosts();
                return execution;
            } catch (e) {
                execution.destroy();
                throw e;
            }
    }

    // graph time (seconds) of the most recent evaluation
    get time(): number {
        return this.currentTime;
    }

    setTime(seconds: number) {
        this.device.queue.writeBuffer(this.timeBuffer, 0, new Float32Array([seconds]));
    }

    destroy(): void {
        for (const texture of [...this.allocatedTextures]) {
            this.destroyTexture(texture);
        }
        for (const buf of this.buffers) {
            buf.destroy();
        }
        this.allocatedTextures.length = 0;
        this.buffers.length = 0;
        this.outputs.clear();
        this.nodePreviews.clear();
        this.previewRecordIds.clear();
        this.pipelines.clear();
        this.nodeRecords.clear();
        this.uniformNodes.clear();
        this.textures.clear();
        this.validResults.clear();
        this.cachedNodes.clear();
        this.lastScheduledNodes.length = 0;
        this.warmCosts.clear();
        this.simNodesRecords.clear();
        this.simPipelines.clear();
        this.runtimeSteps.length = 0;
        this.lodPass = undefined;
        this.fusedCache = undefined;
        this.default = undefined;
    }

    // Creates a new output texture on GPU
    private createTexture(width: number, height: number, 
        moreUsuage: GPUTextureUsageFlags = 0): GPUTexture {
        
        const bytes = width * height * 8; // rgba16float
        this.textureBudget?.reserve(bytes);
        
        try {
            const texture = this.device.createTexture({
                size: [width, height],
                format: "rgba16float",
                usage: GPUTextureUsage.STORAGE_BINDING | 
                    GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | moreUsuage
            });

            this.allocatedTextures.push(texture);
            return texture;
        } catch (e) {
            this.textureBudget?.release(bytes);
            throw e;
        }
    }

    private destroyTexture(texture: GPUTexture): void {
        const i = this.allocatedTextures.indexOf(texture);
        if (i == -1) {
            return;
        }

        texture.destroy();
        this.allocatedTextures.splice(i, 1);
        this.textureBudget?.release(texture.width * texture.height * 8);
    }

    // Helper to return existing compute pipeline, or creates a new one for given node type
    private async getPipeline(type: NodeType): Promise<GPUComputePipeline> {
        if (type == NodeType.Output) {
            throw new Error("Output node does not have an associated compute shader");
        }
        let pipeline = this.pipelines.get(type);
        if (pipeline) {
            return pipeline;
        }

        pipeline = await this.device.createComputePipelineAsync({
            layout: "auto",
            compute: {
                module: this.device.createShaderModule({
                    code: buildNodeShader(
                        nodeDefinitions[type],
                        nodeWGSL[type].source
                    )
                })
            }
        });

        this.pipelines.set(type, pipeline);
        return pipeline;
    }

    private async getSimPipeline(type: NodeType): Promise<{init: GPUComputePipeline, step: GPUComputePipeline}> {
        if (type == NodeType.Output) {
            throw new Error("Output node does not have an associated compute shader");
        }
        let pipelines = this.simPipelines.get(type);
        if (pipelines) {
            return pipelines;
        }

        // make one if it doesnt exist yet
        const def = nodeDefinitions[type];
        const source = nodeWGSL[type].source;

         // init
        const initShaderCode = buildNodeShader(def, source, "init"); //todo
        const initShaderModule = this.device.createShaderModule({
            code: initShaderCode
        });

        const initPipelinePromise = this.device.createComputePipelineAsync({
            layout: "auto",
            compute: {
                module: initShaderModule
            }
        });
        // step
        const stepShaderCode = buildNodeShader(def, source, "step"); //todo
        const stepShaderModule = this.device.createShaderModule({
            code: stepShaderCode
        });
        const stepPipelinePromise = this.device.createComputePipelineAsync({
            layout: "auto",
            compute: {
                module: stepShaderModule
            }
        });

        const initPipeline = await initPipelinePromise;
        const stepPipeline = await stepPipelinePromise;
    
        pipelines = { init: initPipeline, step: stepPipeline}; 

        this.simPipelines.set(type, pipelines);
        return pipelines;
    }

    // Upload params and binds textures for each node to GPU
    private async encodeNode(
        type: NodeType,
        values: (GraphValue | undefined)[],
        inputs: Map<number, GPUTexture>,
        encoder: GPUCommandEncoder,
        nodeID?: number, // doesnt exist for output fallback
        inputChannels: number[] = []
    ) {
        const pipeline = await this.getPipeline(type);
        const def = nodeDefinitions[type];
        const output = this.createTexture(this.width, this.height);
        const connected = []
        for (let i = 0; i < def.parameters.length; ++i) {
            connected.push(inputs.has(i));
        }
    
        const data = packParams(def, values, connected, inputChannels);
        const buffer = this.device.createBuffer({
            size: data.byteLength,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
        });

        // params(0) and output tex(1)
        this.buffers.push(buffer);
        this.device.queue.writeBuffer(buffer, 0, data);
        const entries:GPUBindGroupEntry[] = [
            {binding: PARAMS_BINDING, resource: {buffer}},
            {binding: OUTPUT_BINDING, resource: output.createView()}
        ];

        // input tex(2,3...)
        for (let i = 0; i < def.parameters.length; ++i) {
            if (def.parameters[i].socket) {
                const input = inputs.get(i) ?? (this.default??= this.createTexture(this.width, this.height));
                entries.push({binding: inputBinding(i), resource: input.createView()});
            }
        }

        // time (last)
        if (def.useUTime) {
            // this.device.queue.writeBuffer(this.timeBuffer, 0, new Float32Array(0)); // temp
            entries.push({binding: timeBinding(def), resource: {buffer: this.timeBuffer}});
        }

        const bindGroup = this.device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries
        });

        // store the node data 
        if (nodeID !== undefined) {
            this.nodeRecords.set(nodeID, {pipeline, bindGroup, paramsBuffer: buffer});
        }

        const pass = encoder.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, bindGroup);
        pass.dispatchWorkgroups(Math.ceil(this.width / 8), Math.ceil(this.height / 8));
        pass.end();

        return output;
    }

    private async encodeSimNode(
        type: NodeType,
        values: (GraphValue | undefined)[],
        inputs: Map<number, GPUTexture>,
        encoder: GPUCommandEncoder,
        nodeID?: number, 
        inputChannels: number[] = []
    
    ) {
        const def = nodeDefinitions[type];

        // get pipelines 
        const {init : initPipeline, step : stepPipeline} = await this.getSimPipeline(type); // init, step

        // create textures : 2 + 1 (state at simulation size, output at graph size)
        const simWidth = this.simulationSize ?? this.width;
        const simHeight = this.simulationSize ?? this.height;
        const statesTex: [GPUTexture, GPUTexture] = [
        this.createTexture(simWidth, simHeight, GPUTextureUsage.COPY_DST),
        this.createTexture(simWidth, simHeight, GPUTextureUsage.COPY_DST),
        ];
        const outputTex = this.createTexture(this.width, this.height, GPUTextureUsage.COPY_DST);

        // pack params
        // send params as buffers
        const connected = []
        for (let i = 0; i < def.parameters.length; ++i) {
            connected.push(inputs.has(i));
        }
    
        // params 
        const data = packParams(def, values, connected, inputChannels);
        const paramBuffer = this.device.createBuffer({
            size: data.byteLength,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
        });
        this.buffers.push(paramBuffer);
        this.device.queue.writeBuffer(paramBuffer, 0, data);

        // bind group entry
        const entries = (target: GPUTexture, previous?: GPUTexture): GPUBindGroupEntry[] => {
            // params, output
            const result: GPUBindGroupEntry[] = [
            { binding: PARAMS_BINDING, resource: { buffer: paramBuffer } },
            { binding: OUTPUT_BINDING, resource: target.createView() }];
            // // input tex(2,3...)
            for (let i = 0; i < def.parameters.length; ++i) {
                if (def.parameters[i].socket) {
                    const input = inputs.get(i) ?? (this.default ??= this.createTexture(this.width, this.height));
                    result.push({binding: inputBinding(i), resource: input.createView()});
                }
            }
            // time 
            if (def.useUTime) {
                result.push({binding: timeBinding(def), resource: {buffer: this.timeBuffer}});
            }
            // prev state tex 
            if (previous) {
                result.push({ binding: stateBinding(def), resource: previous.createView() }); // todo 
            }
         return result;
        };

        const initBindGroup = this.device.createBindGroup({
            layout: initPipeline.getBindGroupLayout(0),
            entries: entries(statesTex[0])
        });

        // a-> b, b->a
        const stepBindGroups: [GPUBindGroup, GPUBindGroup] = [
            this.device.createBindGroup({ layout: stepPipeline.getBindGroupLayout(0), entries: entries(statesTex[1], statesTex[0]) }), // 0: 0 -> 1
            this.device.createBindGroup({ layout: stepPipeline.getBindGroupLayout(0), entries: entries(statesTex[0], statesTex[1]) }), // 1: 1 -> 0
        ];

        const needsResample = simWidth !== this.width || simHeight !== this.height;
        const resample = needsResample
            ? await this.createResample(def.simulationFilter ?? "linear", statesTex, outputTex)
            : undefined;

        const sim: SimulationState = {
            initPipeline, stepPipeline, initBindGroup, stepBindGroups, paramBuffer, outputTex, statesTex,
            current: 0, needsInit: false, paused: false, bank: 0,
            simWidth, simHeight, resample,
            steps: 0,
        };

        // add to sim records 
        if (nodeID !== undefined) {
            this.simNodesRecords.set(nodeID, sim);
        }

        // encode/initialize texture with initial state (compute pass with init?)
        const pass = encoder.beginComputePass();
        pass.setPipeline(initPipeline);
        pass.setBindGroup(0, initBindGroup);
        pass.dispatchWorkgroups(Math.ceil(simWidth / 8), Math.ceil(simHeight / 8));
        pass.end();
        // feedback tex -> output tex
        this.encodeSimulationOutput(encoder, sim);
        
        return outputTex;
    }


    // Split the graph nodes into stages we can run in the same shader
    private getFusedStages(ordered: GraphNode[] = this.plan.ordered) {
        const consumers = this.plan.consumers;
        const phaseById = new Map<number, number>();

        // iterating back from output node
        // normal nodes: even phase#
        // simulations: odd phase#
        for (let i = ordered.length - 1; i >= 0; i--) {
            const node = ordered[i];
            let phase = 0;

            for (const consumerId of consumers.get(node.id)!) {
                phase = Math.max(phase, phaseById.get(consumerId) ?? 0);
            }

            const simulation = nodeDefinitions[node.typeId].simulation;

            if (simulation) {
                phase += phase % 2 === 0 ? 1 : 2;
            } else if (phase % 2 === 1) {
                phase++;
            }

            phaseById.set(node.id, phase);
        }

        const groups = new Map<number, GraphNode[]>();

        for (const node of ordered) {
            if (this.uniformNodes.has(node.id)) continue;

            const phase = phaseById.get(node.id)!;

            if (!groups.has(phase)) {
                groups.set(phase, []);
            }

            groups.get(phase)!.push(node);
        }

        const stages = [];
        const phases = [...groups.keys()].sort((a, b) => b - a);

        for (const phase of phases) {
            const nodes = groups.get(phase)!;
            const exports: GraphNode[] = [];

            // only need textures for nodes used outside this stage
            for (const node of nodes) {
                for (const consumerId of consumers.get(node.id)!) {
                    if (phaseById.has(consumerId) && phaseById.get(consumerId) !== phase) {
                        exports.push(node);
                        break;
                    }
                }
            }

            stages.push({
                nodes,
                simulation: phase % 2 === 1,
                exports
            });
        }

        return stages;
    }


    // Get shader corresponding to a node's input
    private getFusedInput(node: GraphNode, i: number, shader: FusedShader): string {
        const param = nodeDefinitions[node.typeId].parameters[i];
        const conn = node.connections.find(c => c.inputSocket === i);

        if (conn) {
            const source = shader.nodesById.get(conn.upstreamNodeId)!;
            const def = nodeDefinitions[source.typeId];

            // if upstream node in same stage, use local result
            let result = shader.results.get(source.id);

            // otherwise and not uniform we need to read from a texture generated in a previous stage
            if (result === undefined && !this.uniformNodes.has(source.id)) {
                // packed outputs all share the same texture so only need to bind it once
                const socket = def.packedOutputType ? 0 : conn.upstreamSocket;

                let index = shader.inputs.findIndex(
                    input => input.nodeId === source.id && input.socket === socket
                );

                if (index === -1) {
                    index = shader.inputs.length;
                    shader.inputs.push({ nodeId: source.id, socket });
                }

                result = `textureLoad(inputTex_${index}, pixel, 0)`;
            }

            // extract the corresponding channel if the outputs are packed
            if (result !== undefined) {
                if (def.packedOutputType && node.typeId !== NodeType.Output) {
                    return `vec4f(${result}[${conn.upstreamSocket}], 0.0, 0.0, 1.0)`;
                }
                return result;
            }
        }

        // default to the pixel uv if there is no uv input
        if (!conn && param.socket && param.name === "uv" && param.type.type === "vec2") {
            return "vec4f(uv, 0.0, 1.0)";
        }

        // store how to get the cpu value rather than the value itself
        // so we can change params/uniform nodes without recompiling the shader
        const index = shader.readValues.length;

        if (conn) {
            shader.readValues.push(() => this.uniformNodes.get(conn.upstreamNodeId)?.[conn.upstreamSocket]);
        } else {
            shader.readValues.push(() => node.parameters[i] ?? param.default);
        }

        return `values[${index}]`;
    }


    // Generate and compile a single compute shader for a group of non simulation nodes
    private async prepareFusedPass(nodes: GraphNode[], exports: GraphNode[]): Promise<FusedPass> {
        const shader: FusedShader = {
            nodesById: new Map(this.plan.ordered.map(node => [node.id, node])),
            results: new Map(),
            inputs: [],
            readValues: []
        };

        const functions = new Map<NodeType, string>();
        const statements: string[] = [];
        const stores: string[] = [];
        const outputs: GPUTexture[] = [];

        // generate the calls to the node fns in topo order
        for (const node of nodes) {
            const type = node.typeId;
            if (type === NodeType.Output) continue;

            const def = nodeDefinitions[type];
            const fn = `eval_node_${type}`;

            // rename the node functions to avoid conflicts
            // only need one copy of the function per node type
            if (!functions.has(type)) {
                functions.set(type, nodeWGSL[type].source.replace(/\bfn\s+node\s*\(/, `fn ${fn}(`));
            }

            // get the inputs and convert them from vec4 to the types expected by the node fn
            const args = ["uv"];

            for (let i = 0; i < def.parameters.length; i++) {
                args.push(fromVec4[def.parameters[i].type.type](this.getFusedInput(node, i, shader)));
            }

            const result = `result_${node.id}`;
            const resultType = def.packedOutputType ?? def.outputs[0].type.type;
            const call = `${fn}(${args.join(", ")})`;

            // keep the intermediate results as local variables instead of writing to textures
            statements.push(`let ${result} = ${toVec4[resultType](call)};`);
            shader.results.set(node.id, result);
        }

        // only allocate textures for nodes whose results are needed outside this stage
        // eg the input to a simulation or to a shader after a simulation
        for (const node of exports) {
            const def = nodeDefinitions[node.typeId];
            const texture = this.createTexture(this.width, this.height);

            stores.push(`textureStore(outputTex_${outputs.length}, pixel, ${shader.results.get(node.id)});`);
            outputs.push(texture);

            // same texture for all sockets in the case of packed outputs
            this.textures.set(node.id, Array(def.outputs.length).fill(texture));
        }

        // if the stage contains the output node we also need final material textures
        const output = nodes.find(node => node.typeId === NodeType.Output);

        if (output) {
            const names = ["albedo", "normal"] as const;

            for (let i = 0; i < names.length; i++) {
                const texture = this.createTexture(this.width, this.height);
                const value = this.getFusedInput(output, i, shader);

                stores.push(`textureStore(outputTex_${outputs.length}, pixel, ${value});`);
                outputs.push(texture);
                this.outputs.set(names[i], texture);
            }
        }

        // bind cpu vals, and textures to erite and read to
        const bindings = [
            "@group(0) @binding(0) var<storage, read> values: array<vec4f>;"
        ];

        for (let i = 0; i < shader.inputs.length; i++) {
            bindings.push(`@group(0) @binding(${bindings.length}) var inputTex_${i}: texture_2d<f32>;`);
        }

        for (let i = 0; i < outputs.length; i++) {
            bindings.push(`@group(0) @binding(${bindings.length}) var outputTex_${i}: texture_storage_2d<rgba16float, write>;`);
        }

        // each invocation evaluates the entire stage for one pixel
        const code = `
            ${bindings.join("\n")}
            ${[...functions.values()].join("\n")}

            @compute @workgroup_size(8, 8)
            fn main(@builtin(global_invocation_id) id: vec3u) {
                let size = textureDimensions(outputTex_0);
                if (id.x >= size.x || id.y >= size.y) { return; }

                let pixel = vec2i(id.xy);
                let uv = vec2f(id.xy) / vec2f(size);

                // keep the binding even if there are no cpu inputs
                _ = values[0];

                ${statements.join("\n")}
                ${stores.join("\n")}
            }
        `;

        const module = this.device.createShaderModule({ code });
        const pipeline = await this.device.createComputePipelineAsync({
            layout: "auto",
            compute: { module, entryPoint: "main" }
        });

        // keep a buffer for the cpu values that we can reuse between frames
        // allocate at least one vec4 even if there are no values
        const data = new Float32Array(Math.max(1, shader.readValues.length) * 4);
        const params = this.device.createBuffer({
            size: data.byteLength,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
        });

        this.buffers.push(params);

        return {
            nodes,
            pipeline,
            params,
            data,
            inputs: shader.inputs,
            outputs,
            readValues: shader.readValues,
            boundTextures: []
        };
    }

    // Run an already compiled fused shader with the current params and textures
    private encodeFusedPass(encoder: GPUCommandEncoder, fused: FusedPass): void {
        // we only store exported results in cache pass
        const validNodes = fused === this.fusedCache?.pass
            ? this.fusedCache.exports
            : fused.nodes;

        if (validNodes.every(node => this.validResults.has(node.id))) {
            return;
        }
        // if none of the nodes were invalidated we dont need to run the stage again
        if (fused.nodes.every(node => this.validResults.has(node.id))) {
            return;
        } 

        // get the current cpu vals and upload them as vec4s
        for (let i = 0; i < fused.readValues.length; i++) {
            const value = fused.readValues[i]();
            if (value === undefined) {
                throw new Error("Missing fused input");
            }
            fused.data.set(toVec4CPU(value), i * 4);
        }

        this.device.queue.writeBuffer(fused.params, 0, fused.data);

        // get the current textures rather than the ones we had when compiling the shader
        // since simulations swap between their two textures
        const textures: GPUTexture[] = [];
        for (const input of fused.inputs) {
            const texture = this.textures.get(input.nodeId)?.[input.socket];
            if (!texture) throw new Error(`Missing texture for node ${input.nodeId}`);
            textures.push(texture);
        }

        // only recreate the bind group if any of the actual textures changed
        // changing contents doesnt require a new bind group
        if (!fused.bindGroup || textures.some((t, i) => t !== fused.boundTextures[i])) {
            const entries: GPUBindGroupEntry[] = [
                { binding: 0, resource: { buffer: fused.params } }
            ];

            for (const texture of [...textures, ...fused.outputs]) {
                entries.push({
                    binding: entries.length,
                    resource: texture.createView()
                });
            }

            fused.bindGroup = this.device.createBindGroup({
                layout: fused.pipeline.getBindGroupLayout(0),
                entries
            });

            fused.boundTextures = textures;
        }

        const pass = encoder.beginComputePass();
        pass.setPipeline(fused.pipeline);
        pass.setBindGroup(0, fused.bindGroup);
        // variable width and height in lod 
        const { width, height } = fused.outputs[0];
        pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
        pass.end();

        this.lastDispatchCount++;

        // all nodes in the stage were evaluated in the same dispatch
        for (const node of validNodes) {
            this.validResults.add(node.id);
        }

        for (const node of fused.nodes) {
            this.lastScheduledNodes.push(node.id);
        }
        
    }
    
    // Update the simulation params and advance its state using the existing ping pong textures
    // kinda taken from updateTime, don't want to mess with the original and break it for sequential parsing
    private encodePreparedSimulation(
        encoder: GPUCommandEncoder,
        node: GraphNode,
        frameDelta: number
    ): boolean {
        const sim = this.simNodesRecords.get(node.id)!;

        if (sim.paused && !sim.needsInit) {
            return false;
        }

        const inputs = getInputs(node, this.textures, this.uniformNodes);
        const values = getValues(node, inputs, this.uniformNodes);
        const def = nodeDefinitions[node.typeId];

        // update params in case any of the inputs changed
        const connected: boolean[] = [];

        for (let i = 0; i < def.parameters.length; ++i) {
            connected.push(inputs.has(i));
        }

        this.device.queue.writeBuffer(
            sim.paramBuffer, 0,
            packParams(def, values, connected, getInputChannels(node, this.plan.graph.nodes))
        );

        const pass = encoder.beginComputePass();

        if (sim.needsInit) {
            // reset to initial state
            pass.setPipeline(sim.initPipeline);
            pass.setBindGroup(0, sim.initBindGroup);

            sim.current = 0;
            sim.needsInit = false;
            sim.bank = 0;

            pass.dispatchWorkgroups(Math.ceil(this.width / 8), Math.ceil(this.height / 8));
            this.lastDispatchCount++;
        } else {
            // accumulate steps based on simulation speed and elapsed time
            const speed = Number(values[def.parameters.findIndex(p => p.name === "speed")] ?? 0);
            sim.bank = Math.min(sim.bank + frameDelta * speed, 8);

            const steps = Math.min(Math.floor(sim.bank), 8);
            sim.bank -= steps;

            pass.setPipeline(sim.stepPipeline);

            for (let i = 0; i < steps; ++i) {
                pass.setBindGroup(0, sim.stepBindGroups[sim.current]);
                pass.dispatchWorkgroups(Math.ceil(this.width / 8), Math.ceil(this.height / 8));

                // ping pong
                sim.current = sim.current === 0 ? 1 : 0;
                this.lastDispatchCount++;
            }
        }

        pass.end();

        // copy current state to the output tex so the following stages
        // can always read from the same texture
        encoder.copyTextureToTexture(
            { texture: sim.statesTex[sim.current] },
            { texture: sim.outputTex },
            [this.width, this.height]
        );

        this.validResults.add(node.id);
        this.lastScheduledNodes.push(node.id);

        return true;
    }

    // helper to replace cached textures when changing LOD
    private bindCacheOutputs(outputs: GPUTexture[]): void {
        if (!this.fusedCache) {
            return;
        }

        this.fusedCache.pass.outputs = outputs;
        this.fusedCache.pass.bindGroup = undefined;

        for (let i = 0; i < this.fusedCache.exports.length; i++) {
            const node = this.fusedCache.exports[i];
            const count = nodeDefinitions[node.typeId].outputs.length;

            this.textures.set(node.id, Array<GPUTexture>(count).fill(outputs[i]));
            this.validResults.delete(node.id);
        }
    }

    // Change the resolution of a fused material for LOD without recompiling its shader
    tryResize(width: number, height: number): boolean {
        const fused = this.lodPass;

        // only supported if the graph was fused into a single shader
        // NOTE: we aren't really LODing simulation nodes bc upsampling is underconstrained problem, 
        // so this is fine (single shader fused in api <==> no sim nodes)
        if (!fused) {
            return false;
        }
        // no work to do yay
        if (width === this.width && height === this.height) {
            return true;
        }

        const max = this.device.limits.maxTextureDimension2D;
        if (!Number.isInteger(width) || !Number.isInteger(height) ||
            width < 1 || height < 1 || width > max || height > max) {
            throw new Error("Invalid dimensions for texture");
        }

        const oldOutputs = fused.outputs;
        const oldCacheOutputs = this.fusedCache?.pass.outputs ?? [];
        const previous = [...oldOutputs, ...oldCacheOutputs];

        // make sure we have space for the new textures before freeing the old ones
        this.textureBudget?.ensureAvailable(previous.length * width * height * 8);
        const allocationStart = this.allocatedTextures.length;

        try {
            this.bindCacheOutputs(oldCacheOutputs.map(() => this.createTexture(width, height)));

            // reuse the pipeline and params, only replace the output textures
            fused.outputs = oldOutputs.map(() => this.createTexture(width, height));
            fused.bindGroup = undefined;

            // invalidate the output so updateTime reruns the shader
            // even though time itself hasnt changed
            this.validResults.delete(this.plan.graph.outputNodeId);

            const encoder = this.device.createCommandEncoder();
            this.updateTime(encoder, this.currentTime);
            this.device.queue.submit([encoder.finish()]);
        } catch (e) {
            // keep the old textures if resizing fails
            for (const texture of this.allocatedTextures.slice(allocationStart)) {
                this.destroyTexture(texture);
            }

            fused.outputs = oldOutputs;
            fused.bindGroup = undefined;
            this.bindCacheOutputs(oldCacheOutputs);
            this.validResults.clear();
            throw e;
        }

        this.width = width;
        this.height = height;

        this.outputs.set("albedo", fused.outputs[0]);
        this.outputs.set("normal", fused.outputs[1]);

        // free the textures from the previous LOD
        for (const texture of previous) {
            this.destroyTexture(texture);
        }

        this.graphTimeMs = null;

        return true;
    }

    // Execute the graph by fusing nodes between simulations into single shaders
    private async runFused(requestedIds: ReadonlySet<number>): Promise<void> {
        this.lastDispatchCount = 0;

        // first evaluate the nodes we can compute entirely on cpu
        // need this before splitting the graph into stages
        for (const node of this.plan.ordered) {
            if (node.typeId === NodeType.Output) {
                continue;
            }

            const def = nodeDefinitions[node.typeId];

            const isUniform = !def.simulation &&
                Boolean(def.evaluateUniform || def.evaluateUniformOutputs) &&
                node.connections.every(c => this.uniformNodes.has(c.upstreamNodeId));

            if (isUniform) {
                const val = evaluateUniformNode(node, this.uniformNodes, this.currentTime);
                this.uniformNodes.set(node.id, val);
                this.validResults.add(node.id);
                this.lastScheduledNodes.push(node.id);
            }
        }

        const { graph, ordered, timeDependentNodes } = this.plan;
        const exports = ordered.filter(node =>
            requestedIds.has(node.id) &&
            timeDependentNodes.has(graph.outputNodeId) &&
            !timeDependentNodes.has(node.id) &&
            !this.uniformNodes.has(node.id) &&
            !nodeDefinitions[node.typeId].simulation
        );

        const cacheIds = new Set(exports.map(node => node.id));
        const encoder = this.device.createCommandEncoder();

        if (exports.length > 0) {
            // get all the upstream nodes needed to compute the cached outputs
            const branchIds = new Set<number>();

            for (const node of exports) {
                const branch = topoSort({ ...graph, outputNodeId: node.id });

                for (const ancestor of branch) {
                    branchIds.add(ancestor.id);
                }
            }

            const cacheNodes = ordered.filter(node =>
                branchIds.has(node.id) && !this.uniformNodes.has(node.id)
            );

            // fuse the static branches and only store the outputs we want to cache
            const pass = await this.prepareFusedPass(cacheNodes, exports);
            this.fusedCache = { pass, exports };

            this.encodeFusedPass(encoder, pass);
            this.runtimeSteps.push(encoder => this.encodeFusedPass(encoder, pass));
        }

        // dont recompute the branches whose results we already have cached
        const updateOrder = topoSort(graph, cacheIds).filter(node => !cacheIds.has(node.id));
        const stages = this.getFusedStages(updateOrder);

        for (const stage of stages) {
            if (!stage.simulation) {
                // compile a single shader for all the nodes in this stage
                const fused = await this.prepareFusedPass(stage.nodes, stage.exports);

                // can reuse the shader for different LODs if there are no simulations
                if (stages.length === 1) {
                    this.lodPass = fused;
                }

                this.encodeFusedPass(encoder, fused);
                this.runtimeSteps.push(encoder => this.encodeFusedPass(encoder, fused));
            } else {
                // simulations still need their own init and step shaders
                for (const node of stage.nodes) {
                    const inputs = getInputs(node, this.textures, this.uniformNodes);
                    const values = getValues(node, inputs, this.uniformNodes);

                    const texture = await this.encodeSimNode(
                        node.typeId,
                        values,
                        inputs,
                        encoder,
                        node.id,
                        getInputChannels(node, this.plan.graph.nodes)
                    );

                    // make the result available to the following stages
                    this.textures.set(node.id, [texture]);

                    this.lastDispatchCount++;
                    this.validResults.add(node.id);
                    this.lastScheduledNodes.push(node.id);

                    this.runtimeSteps.push((encoder, frameDelta) =>
                        this.encodePreparedSimulation(encoder, node, frameDelta));
                }
            }
        }

        this.device.queue.submit([encoder.finish()]);
        await this.device.queue.onSubmittedWorkDone();

        this.cachedNodes = cacheIds;
    }


    // Execute each node in dependency order and collect the final output texture
    private async run(
        graph: Graph, fuse: boolean, fusedCacheIds: ReadonlySet<number>
    ): Promise<void> {
        this.plan = compileGraph(graph); // // topo-sorts
        graph = this.plan.graph; 

        const ordered = this.plan.ordered;
        const outputNode = ordered[ordered.length - 1];
        if (!outputNode || outputNode.typeId !== NodeType.Output) {
            throw new Error("Output node invalid");
        }

        // in the api we dont need intermediate textures for previews
        // so we fuse shaders for performance where we can (not simulation nodes)
        if (fuse && !this.enablePreviews) {
            await this.runFused(fusedCacheIds);
            return;
        }

        const encoder = this.device.createCommandEncoder();
        const textures = this.textures;
        const nDefn = nodeDefinitions[NodeType.Output];
        for (const node of ordered) {
            if (node.typeId == NodeType.Output) {
                const inputs = getInputs(node, textures, this.uniformNodes);
                const values = getValues(node, inputs, this.uniformNodes);
                for (let i = 0; i < nDefn.parameters.length; ++i) {
                    let texture = inputs.get(i);
                    if (!texture) {

                        // setting as default so unconnected output doesnt crash
                        texture = await this.encodeNode(
                            NodeType.Color,
                            [values[i]],
                            new Map<number, GPUTexture>(),
                            encoder,
                            -(i + 1)
                        );
                    }
                    this.outputs.set(nDefn.parameters[i].name, texture);
                }
                if (this.enablePreviews) {
                    this.nodePreviews.set(node.id, this.outputs.get("albedo")!);
                }
                continue;
            }
            const def = nodeDefinitions[node.typeId];


            
            // a node is uniform if:
            // 1. for its node type, canBeUniform === true
            // 2. every connected upstream node is in uniformNodes
            const isUniform = Boolean(def.evaluateUniform || def.evaluateUniformOutputs) &&
                node.connections.every(c => this.uniformNodes.has(c.upstreamNodeId));

            if (isUniform) {
                const val = evaluateUniformNode(node, this.uniformNodes, this.currentTime);
                this.uniformNodes.set(node.id, val);

                if (this.enablePreviews) {
                    const previewRecordId = -(node.id + 3);
                    const previewTexture = await this.encodeNode(
                        NodeType.Color,
                        [this.getPreviewValue(node.id)],
                        new Map<number, GPUTexture>(),
                        encoder,
                        previewRecordId
                    );
                    this.previewRecordIds.set(node.id, previewRecordId);
                    this.nodePreviews.set(node.id, previewTexture);
                }
                continue;
            }
            
            
            const inputs = getInputs(node, textures, this.uniformNodes);
            const values = getValues(node, inputs, this.uniformNodes);

            // simulation texture nodes 
            if (def.simulation) {
                
                const texture = await this.encodeSimNode(
                    node.typeId,
                    values,
                    inputs,
                    encoder,
                    node.id,
                    getInputChannels(node, graph.nodes)
                );
                textures.set(node.id, [texture]);
                this.nodePreviews.set(node.id, texture);
                continue;
            }

            // GPU texture nodes
            const texture = await this.encodeNode(
                node.typeId,
                values,
                inputs,
                encoder, 
                node.id, // to store in nodeRecords!
                getInputChannels(node, graph.nodes)
            );
            
            for (const conn of node.connections) {
                if (this.animatedUniformNodes.some(u => u.id === conn.upstreamNodeId)) {
                    this.animatedUniformBindings.push({
                        targetNodeId: node.id,
                        socketIndex: conn.inputSocket,
                        upstreamNodeId: conn.upstreamNodeId,
                        upstreamSocket: conn.upstreamSocket,
                    });
                }
            }

            if (!texture) {
                throw new Error(`Error creating texture`);
            }

            if (def.outputs.length > 1 && !def.packedOutputType) {
                throw new Error(`${def.name} has multiple outputs but no packed output format`);
            }
            textures.set(
                node.id,
                def.packedOutputType
                    ? def.outputs.map(() => texture)
                    : [texture]
            );

            if (this.enablePreviews) {
                this.nodePreviews.set(node.id, texture);
            }
        }

        this.device.queue.submit([encoder.finish()]);
        await this.device.queue.onSubmittedWorkDone();

        // save memory on static materials by deleting of intermediate textures 
        if (!this.enablePreviews && !this.isAnimated) {
            const keepTextures = new Set(this.outputs.values());
            for (const texture of [...this.allocatedTextures]) {
                if (!keepTextures.has(texture)) this.destroyTexture(texture);
            }

            // free uniform buffers and bindGroups holding references to destroyed textures
            for (const buf of this.buffers) {
                buf.destroy();
            }
            this.buffers.length = 0;
            this.nodeRecords.clear();
            this.textures.clear();
        }

        this.lastDispatchCount = this.nodeRecords.size;
        this.cachedNodes = selectStaticNodes(this.plan);

        for (const node of ordered) {
            this.validResults.add(node.id);
            this.lastScheduledNodes.push(node.id);
        }
    }


    // Updates time and invalidates animated results from the cache
    updateTime(
        encoder: GPUCommandEncoder,
        time: number,
    ): Set<number> {
        const updatedPreviewIds = new Set<number>();
        this.lastDispatchCount = 0;
        const frameDelta = Math.min(Math.max(time - this.currentTime, 0), 0.1);
        this.lastScheduledNodes.length = 0;
        if (time !== this.currentTime) {
            this.currentTime = time;

            if (this.plan.timeDependentNodes.size > 0) {
                // write time to buffer
                this.setTime(time);
                for (const id of this.plan.timeDependentNodes) {
                    this.validResults.delete(id);
                }
            }
        }

        if (this.validResults.has(this.plan.graph.outputNodeId)) return updatedPreviewIds;

        // if using fused shaders just rerun stages that were invalidated
        if (this.runtimeSteps.length > 0) {
            // updating the cpu nodes first
            for (const node of this.plan.ordered) {
                if (!this.uniformNodes.has(node.id)) {
                    continue;
                }
                if (this.validResults.has(node.id)) {
                    continue;
                }

                this.uniformNodes.set(
                    node.id,
                    evaluateUniformNode(node, this.uniformNodes, time)
                );

                this.validResults.add(node.id);
                this.lastScheduledNodes.push(node.id);
            }

            // run fused shaders and simulations in dependency order
            for (const step of this.runtimeSteps) {
                step(encoder, frameDelta);
            }

            return updatedPreviewIds;
        }

        const validCachedNodes = new Set<number>();
         for (const id of this.validResults) {
            // Want to add the final output node
            if (this.cachedNodes.has(id) ||
                id === this.plan.graph.outputNodeId) {
                validCachedNodes.add(id);
            }
        }
        
        const scheduled = topoSort(this.plan.graph, validCachedNodes);

        for (const node of scheduled) {
            // Uniform / cpu 
            if (this.uniformNodes.has(node.id)) {
                this.uniformNodes.set(
                    node.id, evaluateUniformNode(node, this.uniformNodes, time)
                );
                // preview swatch only exists when previews are enabled (not in export / library use)
                const previewRecordId = this.previewRecordIds.get(node.id);
                if (previewRecordId !== undefined) {
                    this.encodePreparedNode(
                        encoder,
                        previewRecordId,
                        NodeType.Color,
                        [this.getPreviewValue(node.id)],
                        new Map()
                    );
                }
                this.validResults.add(node.id);
                this.lastScheduledNodes.push(node.id);
                updatedPreviewIds.add(node.id);
                continue;

            } 

            const inputs = getInputs(node, this.textures, this.uniformNodes);
            const values = getValues(node, inputs, this.uniformNodes);
            const sim = this.simNodesRecords.get(node.id);
            // SIM

            if (sim) {
                if (sim.paused && !sim.needsInit) { 
                    continue; // no update needed 
                }
                // params 
                const def = nodeDefinitions[node.typeId];
                const connected: boolean[] = [];
                for (let i = 0; i < def.parameters.length; ++i) {
                    connected.push(inputs.has(i));
                }
                this.device.queue.writeBuffer(
                    sim.paramBuffer, 0,
                    packParams(def, values, connected, getInputChannels(node, this.plan.graph.nodes))
                );
                // dispatch, ping pong 
                const pass = encoder.beginComputePass();
                let stepsTaken = 0;
                if (sim.needsInit) {
                    pass.setPipeline(sim.initPipeline);
                    pass.setBindGroup(0, sim.initBindGroup);
                    sim.current = 0;
                    sim.needsInit = false;
                    sim.bank = 0;
                    pass.dispatchWorkgroups(Math.ceil(sim.simWidth / 8), Math.ceil(sim.simHeight / 8));
                    sim.steps = 0;
                } else if (this.simulationClock === "realtime") {
                    const speed = Number(values[def.parameters.findIndex(p => p.name === "speed")] ?? 0);
                    sim.bank = Math.min(sim.bank + frameDelta * speed, 8);
                    stepsTaken = Math.min(Math.floor(sim.bank), 8);
                    sim.bank -= stepsTaken;

                    pass.setPipeline(sim.stepPipeline);
                    for (let i = 0; i < stepsTaken; ++i) {
                        pass.setBindGroup(0, sim.stepBindGroups[sim.current]);
                        pass.dispatchWorkgroups(Math.ceil(sim.simWidth / 8), Math.ceil(sim.simHeight / 8));
                        // ping pong 
                        sim.current = sim.current === 0 ? 1 : 0;
                    }
                }
                // "manual" clock: state only changes through stepSimulation(); just refresh the output
                pass.end();
                sim.steps += stepsTaken;
                // copy (or resample) current state -> output tex
                this.encodeSimulationOutput(encoder, sim);
            }
            // GPU 
            else {
                

                if (node.typeId === NodeType.Output) {
                    const def = nodeDefinitions[NodeType.Output];

                    for (let i = 0; i < def.parameters.length; ++i) {
                        const fallbackId = -(i + 1);

                        if (this.nodeRecords.has(fallbackId)) {
                            this.encodePreparedNode(
                                encoder,
                                fallbackId,
                                NodeType.Color,
                                [values[i]],
                                new Map()
                            );
                        }
                    }
                } else {
                    this.encodePreparedNode(
                        encoder,
                        node.id,
                        node.typeId,
                        values,
                        inputs,
                        getInputChannels(node, this.plan.graph.nodes)
                    );
                }
            }

            this.validResults.add(node.id);
            this.lastScheduledNodes.push(node.id);
            updatedPreviewIds.add(node.id);
        }
        return updatedPreviewIds;
    }

    private getPreviewValue(nodeId: number): GraphValue {
        const node = this.plan.ordered.find(candidate => candidate.id === nodeId)!;
        const values = this.uniformNodes.get(nodeId)!;
        const value = nodeDefinitions[node.typeId].packedOutputType
            ? values.map(asFloat)
            : values[0];
        if (value === undefined) {
            throw new Error(`Missing preview output for node ${nodeId}`);
        }
        return value;
    }
    
    // ---------------------------------------------------------------------
    // Simulation clock, history and manual control
    // ---------------------------------------------------------------------

    private encodeSimulationOutput(encoder: GPUCommandEncoder, sim: SimulationState): void {
        if (!sim.resample) {
            encoder.copyTextureToTexture(
                { texture: sim.statesTex[sim.current] }, { texture: sim.outputTex }, [this.width, this.height]
            );
            return;
        }
        const pass = encoder.beginComputePass();
        pass.setPipeline(sim.resample.pipeline);
        pass.setBindGroup(0, sim.resample.bindGroups[sim.current]);
        pass.dispatchWorkgroups(Math.ceil(this.width / 8), Math.ceil(this.height / 8));
        pass.end();
    }

    private async createResample(
        filter: "nearest" | "linear",
        statesTex: [GPUTexture, GPUTexture],
        outputTex: GPUTexture
    ): Promise<SimulationState["resample"]> {
        let pipelinePromise = this.resamplePipelines.get(filter);
        if (!pipelinePromise) {
            pipelinePromise = this.device.createComputePipelineAsync({
                layout: "auto",
                compute: {
                    module: this.device.createShaderModule({ code: `
                        @group(0) @binding(0) var src: texture_2d<f32>;
                        @group(0) @binding(1) var samp: sampler;
                        @group(0) @binding(2) var dst: texture_storage_2d<rgba16float, write>;

                        @compute @workgroup_size(8, 8)
                        fn main(@builtin(global_invocation_id) id: vec3u) {
                            let size = textureDimensions(dst);
                            if (id.x >= size.x || id.y >= size.y) { return; }
                            let uv = (vec2f(id.xy) + 0.5) / vec2f(size);
                            textureStore(dst, vec2i(id.xy), textureSampleLevel(src, samp, uv, 0.0));
                        }` }),
                },
            });
            this.resamplePipelines.set(filter, pipelinePromise);
        }
        let sampler = this.resampleSamplers.get(filter);
        if (!sampler) {
            // simulations wrap around, so filter across the edges too
            sampler = this.device.createSampler({
                magFilter: filter, minFilter: filter, addressModeU: "repeat", addressModeV: "repeat",
            });
            this.resampleSamplers.set(filter, sampler);
        }
        const pipeline = await pipelinePromise;
        const bindGroup = (state: GPUTexture) => this.device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: [
                { binding: 0, resource: state.createView() },
                { binding: 1, resource: sampler! },
                { binding: 2, resource: outputTex.createView() },
            ],
        });
        return { pipeline, bindGroups: [bindGroup(statesTex[0]), bindGroup(statesTex[1])] };
    }

    getSimulationSteps(nodeId: number): number {
        return this.simNodesRecords.get(nodeId)?.steps ?? 0;
    }

    private invalidateFrom(nodeId: number): void {
        for (const id of getAffectedNodes(this.plan, [nodeId])) {
            this.validResults.delete(id);
        }
    }

    // Re-runs the init shader now (steps = 0). Outputs refresh on the next updateTime().
    reinitializeSimulation(encoder: GPUCommandEncoder, nodeId: number): void {
        const sim = this.simNodesRecords.get(nodeId);
        if (!sim) return;
        const pass = encoder.beginComputePass();
        pass.setPipeline(sim.initPipeline);
        pass.setBindGroup(0, sim.initBindGroup);
        pass.dispatchWorkgroups(Math.ceil(sim.simWidth / 8), Math.ceil(sim.simHeight / 8));
        pass.end();
        sim.current = 0;
        sim.needsInit = false;
        sim.bank = 0;
        sim.steps = 0;
        this.invalidateFrom(nodeId);
    }

    // Runs exactly `count` simulation steps (independent of time). Outputs refresh on the next updateTime().
    stepSimulation(encoder: GPUCommandEncoder, nodeId: number, count: number): void {
        const sim = this.simNodesRecords.get(nodeId);
        if (!sim || count <= 0) return;
        const pass = encoder.beginComputePass();
        pass.setPipeline(sim.stepPipeline);
        for (let i = 0; i < count; ++i) {
            pass.setBindGroup(0, sim.stepBindGroups[sim.current]);
            pass.dispatchWorkgroups(Math.ceil(sim.simWidth / 8), Math.ceil(sim.simHeight / 8));
            sim.current = sim.current === 0 ? 1 : 0;
        }
        pass.end();
        sim.steps += count;
        this.invalidateFrom(nodeId);
    }

    resetSim(id: number): void {
        const sim = this.simNodesRecords.get(id);
        if (!sim) return;
        sim.needsInit = true;
        for (const n of getAffectedNodes(this.plan, [id])) {
            this.validResults.delete(n);
        }
    }

    toggleSim(id: number): boolean {
        const sim = this.simNodesRecords.get(id);
        if (!sim) return false;
        sim.paused = !sim.paused;
        return sim.paused;
    }

    // helper to set cache set
    setCachedNodes(nodes: ReadonlySet<number> = selectStaticNodes(this.plan)): void {
        this.cachedNodes = new Set(nodes);
    }

    getCachableNodes(): CacheCandidateNode[] {
        const candidates: CacheCandidateNode[] = [];

        // if texture is static just cache final output texture
        if (!this.plan.timeDependentNodes.has(this.plan.graph.outputNodeId)) {
            return candidates;
        }

        for (const node of this.plan.ordered) {
            // time-dependent results go stale on the next update
            if (this.plan.timeDependentNodes.has(node.id)) {
                continue;
            }

            const textures = this.textures.get(node.id);
            const warmTime = this.warmCosts.get(node.id);
            if (!textures || warmTime === undefined) {
                continue;
            }

            // packed outputs can share the same GPU texture
            const { space } = estimateNodeCost(
                this.width,
                this.height,
                new Set(textures).size
            );

            candidates.push({ id: node.id, bytes: space, warmTime });
        }

        return candidates;
    }

    async profileCacheCosts(): Promise<void> {
        const outputId = this.plan.graph.outputNodeId;
        if (this.isProfiling || !this.plan.timeDependentNodes.has(outputId)) return;

        const records = [...this.nodeRecords].filter(([id]) =>
            this.textures.has(id) && !this.plan.timeDependentNodes.has(id) && !this.warmCosts.has(id)
        );
        if (records.length === 0) return;

        this.isProfiling = true;
        try {
            // evaluate any pending edits before timing the prepared nodes
            if (!this.validResults.has(outputId)) {
                const encoder = this.device.createCommandEncoder();
                this.updateTime(encoder, this.currentTime);
                this.device.queue.submit([encoder.finish()]);
                await this.device.queue.onSubmittedWorkDone();
            }

            const times = await measureNodeDispatches(
                this.device, records.map(([, record]) => record), this.width, this.height, 8
            );
            for (const [i, [id]] of records.entries()) {
                this.warmCosts.set(id, times[i]);
            }
        } finally {
            this.isProfiling = false;
        }
    }   

    // helper for api
    getCachedNodeCosts() {
        return this.getNodeCosts().filter(node => this.cachedNodes.has(node.id));
    }

    // cache functions but for fused shader execution
    getFusedCacheCandidates(): CacheCandidateNode[] {
        const { graph, ordered, consumers, timeDependentNodes } = this.plan;
        if (this.runtimeSteps.length === 0 || this.isSimulated ||
            !timeDependentNodes.has(graph.outputNodeId)) {
            return [];
        }

        const pixels = this.width * this.height;
        const candidates: CacheCandidateNode[] = [];

        for (const node of ordered) {
            if (timeDependentNodes.has(node.id) || this.uniformNodes.has(node.id) ||
                ![...(consumers.get(node.id) ?? [])].some(id => timeDependentNodes.has(id))) {
                continue;
            }

            const kept = new Set(topoSort(graph, new Set([node.id])).map(item => item.id));
            let work = 0;

            for (const item of ordered) {
                if (kept.has(item.id)) continue;

                if (item.typeId === NodeType.FbmNoise) {
                    work += Math.min(8, Math.max(1, asFloat(item.parameters[3] ?? 4)));
                } else if (item.typeId === NodeType.WorleyNoise) {
                    work += 9;
                } else if (item.typeId === NodeType.PerlinNoise) {
                    work += 4;
                }
            }

            if (work > 0) {
                candidates.push({ id: node.id, bytes: pixels * 8, estimatedWork: work * pixels });
            }
        }

        return candidates;
    }

    // Applies parameter edits, or returns false when a rebuild is required
    updateGraph(graph: Graph): boolean {
        const previous = this.plan.graph;

        if (graph.outputNodeId !== previous.outputNodeId ||
            graph.nodes.length !== previous.nodes.length) {
            return false;
        }

        for (let i = 0; i < graph.nodes.length; ++i) {
            const a = previous.nodes[i];
            const b = graph.nodes[i];

            if (a.id !== b.id || a.typeId !== b.typeId ||
                JSON.stringify(a.connections) !== JSON.stringify(b.connections)) {
                return false;
            }
        }

        const snapshot = structuredClone(graph);
        const changed: number[] = [];

        for (let i = 0; i < snapshot.nodes.length; ++i) {
            const a = previous.nodes[i];
            const b = snapshot.nodes[i];

            if (JSON.stringify(a.parameters) !== JSON.stringify(b.parameters)) {
                a.parameters = b.parameters;
                changed.push(a.id);
            }
        }

        for (const id of getAffectedNodes(this.plan, changed)) {
            this.validResults.delete(id);
            this.warmCosts.delete(id);
            const sim = this.simNodesRecords.get(id);
            if (sim) {
                sim.needsInit = true;
            }
        }

        return true;
    }

    // Writes updated parameters to GPU and dispatch new pass 
    // for compute of the given node
    private encodePreparedNode(
        encoder: GPUCommandEncoder,
        id: number,
        type: NodeType,
        values: (GraphValue | undefined)[],
        inputs: Map<number, GPUTexture>,
        inputChannels: number[] = []
    ): void {
        ++this.lastDispatchCount;
        const record = this.nodeRecords.get(id)!;
        const def = nodeDefinitions[type];
        const connected: boolean[] = [];

        for (let i = 0; i < def.parameters.length; ++i) {
            connected.push(inputs.has(i));
        }

        this.device.queue.writeBuffer(
            record.paramsBuffer, 0,
            packParams(def, values, connected, inputChannels)
        );

        const pass = encoder.beginComputePass();
        pass.setPipeline(record.pipeline);
        pass.setBindGroup(0, record.bindGroup);
        pass.dispatchWorkgroups(
            Math.ceil(this.width / 8),
            Math.ceil(this.height / 8)
        );
        pass.end();
    }

    // Methods/helpers for node costs

    // Reports node costs and the most recent evaluation state
    getNodeCosts() {
        const rows = [];
        const scheduled = new Set(this.lastScheduledNodes);

        for (const node of this.plan.ordered) {
            let imageCount = new Set(
                this.textures.get(node.id) ?? []).size;
            if (this.previewRecordIds.has(node.id)) {
                ++imageCount;
            }

            if (node.typeId === NodeType.Output) {
                const def = nodeDefinitions[NodeType.Output];

                for (let i = 0; i < def.parameters.length; ++i) {
                    if (this.nodeRecords.has(-(i + 1))) {
                        ++imageCount;
                    }
                }
            }

            // simulations have two additional textures for ping pong
            if (this.simNodesRecords.has(node.id)) {
                imageCount += 2;
            }

            // in the fused case the output node owns the final material textures
            if (this.runtimeSteps.length > 0 && node.typeId === NodeType.Output) {
                imageCount += this.outputs.size;
            }

            const uniform = this.uniformNodes.has(node.id);
            let state = "Skipped";

            if (scheduled.has(node.id)) {
                state = uniform ? "CPU evaluated" :
                    (imageCount > 0 || this.runtimeSteps.length > 0) ?
                        "GPU executed" : "Output bound";
            } else if (
                this.validResults.has(node.id) &&
                (this.cachedNodes.has(node.id) || node.typeId === NodeType.Output)
            ) {
                state = "Cached";
            }

            rows.push({
                id: node.id,
                name: nodeDefinitions[node.typeId].name,
                cpu: uniform,
                dynamic: this.plan.timeDependentNodes.has(node.id),
                state,
                ...estimateNodeCost(
                    this.width,
                    this.height,
                    imageCount,
                    this.warmCosts.get(node.id)
                ),
            });
        }

        return rows;
    }

    get outputNodeId(): number {
        return this.plan.graph.outputNodeId;
    }

    // Rets allocated image bytes (includes defaults and output)
    get allocatedImageBytes(): number {
        return this.allocatedTextures.length * this.width * this.height * 8;
    }

    async profileGraphCost(): Promise<void> {
        if (this.isProfiling) return;
        this.isProfiling = true;
        try {
            this.graphTimeMs = await measureGraphCost(this.device, encoder => {
                // Force every node (including the output) to be evaluated again
                this.validResults.clear();
                this.updateTime(encoder, this.currentTime);
            });
        } finally {
            this.isProfiling = false;
        }
    }

    // Measures costs for each node
    // Some evaluated on CPU evaluators some GPU like FBM
    async profileNodeCosts(): Promise<void> {
        if (this.isProfiling) {
            return;
        }
        this.isProfiling = true;
        const started = performance.now();

        try {
            // Finish pending edits and drain previously submitted work
            const pending = this.device.createCommandEncoder();
            this.updateTime(pending, this.currentTime);
            this.device.queue.submit([pending.finish()]);
            await this.device.queue.onSubmittedWorkDone();

            this.warmCosts.clear();

            for (const node of this.plan.ordered) {
                if (this.uniformNodes.has(node.id)) {
                    let value = this.uniformNodes.get(node.id)!;
                    const start = performance.now();

                    for (let i = 0; i < 2048; ++i) {
                        value = evaluateUniformNode(node, 
                            this.uniformNodes, this.currentTime);
                    }

                    this.warmCosts.set(node.id, 
                        (performance.now() - start) / 2048);
                    this.uniformNodes.set(node.id, value);
                } else if (node.typeId === NodeType.Output) {
                    this.warmCosts.set(node.id, 0);
                }
            }

            const records = [...this.nodeRecords];
            const times = await measureNodeDispatches(
                this.device, records.map(([, record]) => record), this.width, this.height
            );
            for (const [i, [id]] of records.entries()) {
                const previewNode = [...this.previewRecordIds].find(([, recordId]) => recordId === id);
                const nodeId = previewNode?.[0] ?? (id < 0 ? this.plan.graph.outputNodeId : id);

                this.warmCosts.set(
                    nodeId,
                    (this.warmCosts.get(nodeId) ?? 0) + times[i]
                );
            }
        } finally {
            this.profileMs = performance.now() - started;
            this.isProfiling = false;
        }
    }

    get isAnimated(): boolean {
        return this.plan.timeDependentNodes.has(this.plan.graph.outputNodeId) || this.simNodesRecords.size > 0;
    }

    get isSimulated(): boolean {
        return this.simNodesRecords.size > 0;
    }
}
