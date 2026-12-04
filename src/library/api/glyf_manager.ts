import type { Graph } from '../graph_types';
import { parseGlyf } from '../parser/glyf_parser';
import { GraphExecution } from '../parser/graph_execution';
import { applyMaxCacheSize } from '../parser/node_cost';
import { GlyfMaterial } from './glyf_material';
import { DEFAULT_LOD_LEVELS, GlyfLOD, GlyfLoadOptions } from "./types";

export class GlyfManager {
    private readonly device: GPUDevice;

    // all materials managed by this manager
    private materials: Set<GlyfMaterial> = new Set<GlyfMaterial>();

    // maps materials to their object positions
    private consumers: Map<GlyfMaterial, Set<[number, number, number]>> = new Map<GlyfMaterial, Set<[number, number, number]>>();

    readonly lodLevels: readonly GlyfLOD[];
    private memoryLimit: number;
    private cacheMaxSize?: number;
    private timeSeconds: number = 0;
    private readonly updateRates = new Map<GlyfMaterial, number>(); // frequency in Hz for the update of each texture

    constructor(device: GPUDevice, lodLevels?: readonly GlyfLOD[], memoryLimit?: number, cacheMaxSize?: number) {
        this.device = device;
        this.lodLevels = lodLevels ?? DEFAULT_LOD_LEVELS;
        this.memoryLimit = memoryLimit ?? Infinity;
        this.cacheMaxSize = cacheMaxSize ?? memoryLimit ?? undefined;
    }

    async load(input: (string | File | Graph), options?: GlyfLoadOptions) {
        const lodLevels = options?.lodLevels ?? this.lodLevels;
        const initialLod = options?.initialLod ?? 0;
        
        let graph: Graph;
        if (typeof input === "string") {
            // url
            const response = await fetch(input);
            if (!response.ok) {
                throw new Error(`Error loading GLYF: ${response.status}`);
            }
            graph = parseGlyf(await response.arrayBuffer());
        } else if (input instanceof File) {
            graph = parseGlyf(await input.arrayBuffer());
        } else {
            graph = input;
        }

        const material = new GlyfMaterial(this.device, graph, lodLevels);
        await material.setLod(initialLod);
        this.materials.add(material);

        if (options?.updateRate !== undefined) {
            this.updateRates.set(material, options.updateRate);
        }
        
        // also updated the shared cache when updating lod
        material.onChange(this.applyCacheSize.bind(this));
        this.applyCacheSize();

        return material;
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
    async setAllLods(level: number) {
        await Promise.all(
            Array.from(this.materials, (material) => material.setLod(level))
        );
    }

    // update LODs dynamically based on distance
    async updateLods(cameraPos: [number, number, number]) {
        const tasks: Promise<void>[] = [];

        for (const material of this.materials) {
            if (material.destroyed || material.isSimulated()) {
                continue;
            }

            const positions = this.consumers.get(material);
            if (!positions || positions.size === 0) {
                continue;
            }

            // iterate through positions to find closest to cam
            let minDistance = Infinity;
            for (const position of positions) {
                minDistance = Math.min(minDistance, Math.hypot(
                    position[0] - cameraPos[0], 
                    position[1] - cameraPos[1],
                    position[2] - cameraPos[2],
                ));
            }

            // calculate level
            const levels = material.lodLevels;
            let level = levels.length - 1;
            for (let i = 0; i < level; ++i) {
                if (minDistance <= (levels[i].maxDistance ?? Infinity)) {
                    level = i;
                    break;
                }
            }

            tasks.push(material.setLod(level));
        }

        // update all LODs
        await Promise.all(tasks);
    }

    // updates all GylfMaterials
    update(
        timeSeconds: number, 
        cameraPos?: [number, number, number],
        encoder?: GPUCommandEncoder
    ) {
        this.timeSeconds = timeSeconds;

        if (cameraPos) {
            void this.updateLods(cameraPos).catch((err) =>
                console.error("GlyfManager LOD update error:", err)
            );
        }

        const hasAnimatedOrSimulated = Array.from(this.materials).some((m) => (m.isAnimated() || m.isSimulated()) && !m.destroyed);
        if (!hasAnimatedOrSimulated) {
            return;
        }

        const ownEncoder = !encoder;
        const activeEncoder = encoder ?? this.device.createCommandEncoder();

        for (const material of this.materials) {
            if (!material.destroyed) {
                material.updateTime(activeEncoder, this.timeSeconds);
            }
        }

        if (ownEncoder) {
            this.device.queue.submit([activeEncoder.finish()]);
        }
    }

    // returns memory limit allowed for textures and number of materials (for now)
    getStats() {
        return {
            materialSize: this.materials.size,
            memoryLimit: this.memoryLimit
        };
    }

    // allows updates to max memory allocated
    setMemoryLimit(memoryLimit: number) {
        this.memoryLimit = memoryLimit;
    }

    // allows updates to the maximum size allowed for the cache
    private applyCacheSize() {
        if (this.cacheMaxSize === undefined) return;

        const executions: GraphExecution[] = [];
        const updateRates = new Map<GraphExecution, number>();
        for (const material of this.materials) {
            const execution = material.getExecution();
            if (execution) {
                executions.push(execution);
                const currUpdateRate = this.updateRates.get(material);
                if (currUpdateRate !== undefined) {
                    updateRates.set(execution, currUpdateRate);
                }
            }
        }

        applyMaxCacheSize(executions, this.cacheMaxSize, updateRates);
    }

    setMaxCacheSize(sizeInBytes: number) {
        if (sizeInBytes < 0 || Number.isNaN(sizeInBytes)) {
            throw new Error("Invalid cache size");
        }

        this.cacheMaxSize = sizeInBytes;
        this.applyCacheSize();
    }

    destroy() {
        for (const material of this.materials) {
            material.destroy();
        }
        this.materials.clear();
        this.consumers.clear();
        this.updateRates.clear();
    }
}