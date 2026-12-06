import { TextureRenderer } from '../../node_editor/texture_render';
import type { Graph } from '../graph_types';
import { GraphExecution } from '../parser/graph_execution';
import { TextureBudget } from '../parser/texture_budget';
import { DEFAULT_LOD_LEVELS, GlyfLOD, GlyfOutput } from "./types";

type PendingGeneration = {
    width: number;
    height: number;
    level: number;
    promise: Promise<boolean>;
    fusedCacheIds: ReadonlySet<number>;
};

// TODO: keep track of bytes for memory limit
// TODO: make GraphExecution.pipelines static across instances
// TODO: allow different times per material (rn all same time through manager)
export class GlyfMaterial {
    private readonly device: GPUDevice;
    private readonly graph: Graph;

    private execution: GraphExecution | null = null;
    private views: Map<GlyfOutput, GPUTextureView> = new Map();

    private currTime = 0;
    public readonly simulated: boolean = false;
    
    private fusedCacheIds: ReadonlySet<number> = new Set<number>();

    public readonly lodLevels: readonly GlyfLOD[];
    private currLod: number = -1;
    
    private pendingGeneration: PendingGeneration | null = null;
    private requestId = 0;
    public destroyed: boolean = false;

    private listeners: Set<() => void> = new Set();

    constructor(
        device: GPUDevice, graph: Graph,
        lodLevels: readonly GlyfLOD[] = DEFAULT_LOD_LEVELS,
        private readonly textureBudget?: TextureBudget
    ) {
        this.device = device;
        this.graph = graph;
        this.lodLevels = lodLevels;
    }

    isAnimated() {
        return this.execution?.isAnimated ?? false;
    }

    isSimulated() {
        return this.execution?.isSimulated ?? false;
    }

    onChange(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    async setFusedCache(ids: ReadonlySet<number>): Promise<void> {
        if (this.destroyed || !this.execution || this.isSimulated()) {
            return;
        }
        await this.generate(this.pendingGeneration?.level ?? this.currLod, ids);
    }

    async setLod(level: number): Promise<void> {
        if (this.destroyed) {
            throw new Error("GlyfMaterial has been destroyed");
        }

        // clamp level
        level = Math.max(0, Math.min(level, this.lodLevels.length - 1))

        if (this.currLod === level && !this.pendingGeneration) {
            return;
        }

        await this.generate(level);
    }

    private async generate(
        level: number,
        ids = this.pendingGeneration?.fusedCacheIds ?? this.fusedCacheIds
    ): Promise<boolean> {
        const { width, height } = this.lodLevels[level];

        // pending generation is the same as curr
        if (
            this.pendingGeneration?.width === width && 
            this.pendingGeneration?.height === height &&
            sameCacheIds(this.pendingGeneration?.fusedCacheIds, ids)
        ) {
            return this.pendingGeneration.promise;
        }

        // execution is already at the desired dimensions
        if (
            this.execution && this.execution.width === width &&
            this.execution.height === height && 
            sameCacheIds(this.fusedCacheIds, ids)
        ) {
            this.requestId++;
            this.pendingGeneration = null;
            this.currLod = level;
            return Promise.resolve(true);
        }

        // update the pending generation
        const reqId = ++this.requestId;
        const pending: PendingGeneration = {
            width,
            height,
            level,
            fusedCacheIds: new Set(ids),
            promise: Promise.resolve(false)
        };
        this.pendingGeneration = pending;

        pending.promise = Promise.resolve().then(
            () => this.buildGeneration(pending, reqId)
        );

        return pending.promise;
    }

    async buildGeneration(pending: PendingGeneration, reqId: number): Promise<boolean> {
        if (reqId !== this.requestId || this.destroyed) {
            return false;
        }
        const old = this.execution;
        let candidate: GraphExecution;

        try {
            // to avoid making a new graph execution each time
            candidate = old && sameCacheIds(this.fusedCacheIds, pending.fusedCacheIds) &&
                old.tryResize(pending.width, pending.height)
                ? old
                : await GraphExecution.create(
                    this.device,
                    this.graph,
                    pending.width,
                    pending.height,
                    false,
                    this.currTime,
                    { textureBudget: this.textureBudget,
                        fusedCacheIds: pending.fusedCacheIds
                    }
                );
        } catch (error) {
            if (reqId !== this.requestId || this.destroyed) {
                return false;
            }

            this.pendingGeneration = null;
            throw error;
        }

        // new request was made after this one
        if (reqId !== this.requestId || this.destroyed) {
            if (candidate !== old) {
                candidate.destroy();
            }
            return false;
        }

        // swap
        this.execution = candidate;
        this.fusedCacheIds = pending.fusedCacheIds;
        this.currLod = pending.level;
        this.pendingGeneration = null;
        this.views.clear();

        // destroy old
        if (old !== candidate) {
            old?.destroy();
        }

        for (const listener of this.listeners) {
            try {
                listener();
            } catch (error) {
                console.error("GlyfMaterial listener failed:", error);
            }
        }

        return true;
    }

    updateTime(encoder: GPUCommandEncoder, time: number): void {
        this.currTime = time;
        if (!this.destroyed && (this.isAnimated() || this.isSimulated()) && this.execution) {
            this.execution.updateTime(encoder, time);
        }
    }

    getTexture(type: GlyfOutput) {
        return this.execution?.outputs.get(type)
    }

    getView(type: GlyfOutput) {
        let view = this.views.get(type);
        if (!view) {
            const texture = this.getTexture(type);

            if (texture) {
                view = texture.createView();
                this.views.set(type, view);
            }
        }
        return view;
    }

    getExecution() : GraphExecution | null {
        return this.execution;
    }

    getStats() {
        return {
            allocatedImageBytes: this.execution?.allocatedImageBytes ?? 0,
            lastDispatchCount: this.execution?.lastDispatchCount ?? 0
        };
    }

    getCachedNodes() {
        return (
            this.execution?.getCachedNodeCosts() ?? []).map(({ name, warmTime }) => ({ name, warmTime })
        );
    }

    destroy() {
        if (this.destroyed) {
            return;
        }

        this.destroyed = true;
        this.requestId++;
        this.pendingGeneration = null;

        this.execution?.destroy();
        this.execution = null;

        this.views.clear();
        this.listeners.clear();
    }
}

function sameCacheIds(a: ReadonlySet<number>, b: ReadonlySet<number>): boolean {
    return a.size === b.size && [...a].every(id => b.has(id));
}