import type { Graph } from '../graph_types';
import { GlyfMaterial } from './glyf_material';
import { DEFAULT_LOD_LEVELS, GlyfLOD, GlyfLoadOptions, GlyfOutput } from "./types";


export class GlyfManager {
    private readonly device: GPUDevice;

    // all materials managed by this manager
    private materials: Set<GlyfMaterial> = new Set<GlyfMaterial>();

    // TODO: consider moving objects
    // maps materials to their object positions
    private consumers: Map<GlyfMaterial, Set<[number, number, number]>> = new Map<GlyfMaterial, Set<[number, number, number]>>;

    private readonly lodLevels: readonly GlyfLOD[];
    private memoryLimit: number;

    constructor(device: GPUDevice, lodLevels?: readonly GlyfLOD[], memoryLimit?: number) {
        this.device = device;
        this.lodLevels = lodLevels ?? DEFAULT_LOD_LEVELS;
        this.memoryLimit = memoryLimit ?? Infinity;
    }

    // parses input and creates GlyfMaterial
    load(input: (string | File | Graph), options?: GlyfLoadOptions) {
        input   
    }

    // track locations of objects that use a specific texture
    register(material: GlyfMaterial, position: [number, number, number]) {
        let set = this.consumers.get(material);

        if (!set) {
            set = new Set();
            this.consumers.set(material, set);
        }
        set.add(position);

        // allows users to remove positions easily
        return () => {
            set.delete(position);
        };
    }

    // sets all LODs to same level
    setAllLods(level: number) {
        for (const material of this.materials) {
            material.setLod(level);
        }
    }

    // update LODs dynamically based on distance
    updateLods(cameraPos: [number, number, number]) {
        for (const material of this.materials) {
            const positions = this.consumers.get(material);

            // iterate through positions to find closest to cam
            if (positions) {
                for (const position of positions) {

                }
            }

            // calculate level
            const level = 
            
            // update LOD
            material.setLod(level)
        }
    }

    // updates all GylfMaterials
    update(cameraPos?: [number, number, number] , encoder?) {
        // TODO: update time for animated and lod depending on min distance
    }

    getStats() {
        
    }

    setMemoryLimit() {

    }

    destroy() {
        this.materials.clear();
        this.consumers.clear();
    }
}