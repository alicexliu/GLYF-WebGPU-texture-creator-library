import type { Graph } from '../graph_types';
import { GraphExecution } from '../parser/graph_execution';
import { DEFAULT_LOD_LEVELS, GlyfLOD } from "./types";

export class GlyfMaterial {
    private readonly device: GPUDevice;
    private readonly graph: Graph;

    private execution: GraphExecution;
    private textures: Map<string, GPUTexture>;

    private readonly lodLevels: readonly GlyfLOD[];
    private curr_lod?: GlyfLOD
    private animated: boolean;

    constructor(
        device: GPUDevice, graph: Graph,
        lodLevels: readonly GlyfLOD[] = DEFAULT_LOD_LEVELS
    ) {
        this.lodLevels = lodLevels;
    }

    function getTexture() {

    }

    function getViews() {

    }

    function getResolution() {

    }

    function destroy() {

    }
}