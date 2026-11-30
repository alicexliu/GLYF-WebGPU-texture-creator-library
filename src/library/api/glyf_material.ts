import type { Graph } from '../graph_types';
import { GraphExecution } from '../parser/graph_execution';
import { DEFAULT_LOD_LEVELS, GlyfLOD, GlyfOutput } from "./types";

export class GlyfMaterial {
    private readonly device: GPUDevice;
    private readonly graph: Graph;

    private execution: GraphExecution;
    private textures: Map<string, GPUTexture> = new Map();

    private readonly lodLevels: readonly GlyfLOD[];
    private currLod: number = 0;
    private animated: boolean = false;

    constructor(
        device: GPUDevice, graph: Graph,
        lodLevels: readonly GlyfLOD[] = DEFAULT_LOD_LEVELS
    ) {
        this.device = device;
        this.graph = graph;
        this.lodLevels = lodLevels;
    }

    async setLod(level: number): Promise<void> {
        // setting to the same lod; no change
        if (this.currLod === level) {
            return;
        }

        const width = this.lodLevels[level].width;
        const height = this.lodLevels[level].height;
        await this.generate(width, height);

        this.currLod = level;
    }

    async generate(width: number, height: number): Promise<void> {

        // create new graph execution
        const old = this.execution
        const newExecution = await GraphExecution.create(this.device, this.graph, width, height);
        this.execution = newExecution



        // destroy old execution after updates
        old?.destroy()
    }

    getTexture(type: GlyfOutput) {

    }

    getView(type: GlyfOutput) {

    }

    destroy() {
        this.execution.destroy();
        this.textures.clear();
        
    }
}