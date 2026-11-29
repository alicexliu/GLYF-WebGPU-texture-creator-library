import type { Graph } from '../graph_types';
import { GlyfMaterial } from './glyf_material';
import { DEFAULT_LOD_LEVELS, GlyfLOD } from "./types";


export class GlyfManager {
    private readonly device: GPUDevice;

    // all materials managed by this manager
    private materials: Set<GlyfMaterial>;

    // TODO: consider moving objects
    // maps materials to their object positions
    private consumers: Map<GlyfMaterial, Set<[number, number, number]>>;

    private readonly lodLevels: readonly GlyfLOD[];
    private memoryLimit: number;

    constructor(device: GPUDevice, lodLevels?: GlyfLOD[], memoryLimit?: number ) {
        this.device = device;
        this.lodLevels = lodLevels ?? DEFAULT_LOD_LEVELS;
        this.memoryLimit = memoryLimit ?? Infinity;
    }

    // parses input and creates GlyfMaterial
    function load(input: (string | File | Graph)) {

    }

    // track which scene objects use a texture
    function register() {

    }

    function unregister() {

    }

    // sets the LOD of a texture
    function setLod() {

    }

    // updates all GylfMaterials
    function update(cameraPos?, encoder?) {
        // TODO: update time for animated and lod depending on min distance
    }

    function getStats() {
        
    }

    function setMemoryLimit() {

    }

    function destroy() {

    }
}