import { nodeDefinitions, NodeType } from "../../definitions";
import { Graph, GraphValue, GraphNode, ExecutionPlan } from "../graph_types";
import { asFloat, buildNodeShader, packParams, toVec4CPU } from "../node_shader_builder";
import { compileGraph, evaluateUniformNode, getAffectedNodes, getInputChannels, getInputs, getValues, nodeWGSL, selectStaticNodes, topoSort } from "./graph_parser";
import { inputBinding, PARAMS_BINDING, OUTPUT_BINDING, timeBinding, stateBinding } from "../bindings";
import { CacheCandidateNode, estimateNodeCost, measureGraphCost, measureNodeDispatches } from "./node_cost";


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
    private readonly default: GPUTexture;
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

    isProfiling = false;
    profileMs = 0;
    graphTimeMs: number | null = null;
    lastDispatchCount = 0;

    private constructor(
        private readonly device: GPUDevice,
        public readonly width: number,
        public readonly height: number,
        private readonly enablePreviews: boolean,
        initialTime: number
    ) {
        this.currentTime = initialTime;
        this.default = this.createTexture(width, height);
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
        }: GraphExecutionOptions = {}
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

            const execution = new GraphExecution(device, width, height, enablePreviews, initialTime);
            execution.simulationSize = simulationSize;
            execution.simulationClock = simulationClock;

            try {
                await execution.run(graph);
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
        for (const texture of this.allocatedTextures) {
            texture.destroy();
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
    }

    // Creates a new output texture on GPU
    private createTexture(width: number, height: number, 
        moreUsuage: GPUTextureUsageFlags = 0): GPUTexture {
        const texture = this.device.createTexture({
            size: [width, height],
            format: "rgba16float",
            usage: GPUTextureUsage.STORAGE_BINDING | 
                GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | moreUsuage
        });

        this.allocatedTextures.push(texture);
        return texture;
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
                const input = inputs.get(i) ?? this.default;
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
                    const input = inputs.get(i) ?? this.default;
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

    // Execute each node in dependency order and collect the final output texture
    private async run(graph: Graph): Promise<void> {
        this.plan = compileGraph(graph); // // topo-sorts
        graph = this.plan.graph; 

        const ordered = this.plan.ordered;
        const outputNode = ordered[ordered.length - 1];
        if (!outputNode || outputNode.typeId !== NodeType.Output) {
            throw new Error("Output node invalid");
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
            const keptList: GPUTexture[] = [];

            for (const tex of this.allocatedTextures) {
                if (keepTextures.has(tex)) {
                    keptList.push(tex);
                } else {
                    tex.destroy(); 
                }
            }

            this.allocatedTextures.length = 0;
            this.allocatedTextures.push(...keptList);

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

            const uniform = this.uniformNodes.has(node.id);
            let state = "Skipped";

            if (scheduled.has(node.id)) {
                state = uniform ? "CPU evaluated" : imageCount > 0 ? 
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
