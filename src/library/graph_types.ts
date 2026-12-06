import { NodeType } from '../definitions'; 

// Structs to load a texture graph and store in memory
export interface GraphConnection {
    upstreamNodeId: number; // 4B
    inputSocket: number;    // 2B
    upstreamSocket: number; // 2B
}

export type GraphValue = number | number[];

export interface GraphNode {
    id: number,         // 4B
    typeId: NodeType;     // 2B
    connections: GraphConnection[];
    parameters: (GraphValue | undefined)[]; // node-specific parameters
}

export interface Graph {
    nodes: GraphNode[];
    outputNodeId: number;
    editorInfo?: GraphEditorInfo;
}

export interface GraphEditorInfo {
    nodePositions: Map<number, [number, number]>; // node_id to canvas coords
}

export interface ExecutionPlan {
    graph: Graph;
    ordered: GraphNode[];
    consumers: Map<number, Set<number>>;
    timeDependentNodes: Set<number>;
}

// For fused compute shaders in api
export type FusedInput = {
    nodeId: number;
    socket: number;
};

export type FusedShader = {
    nodesById: Map<number, GraphNode>;
    results: Map<number, string>;
    inputs: FusedInput[];
    readValues: (() => GraphValue | undefined)[];
};

export type FusedPass = {
    nodes: GraphNode[];
    pipeline: GPUComputePipeline;
    params: GPUBuffer;
    data: Float32Array<ArrayBuffer>;
    inputs: FusedInput[];
    outputs: GPUTexture[];
    readValues: FusedShader["readValues"];
    boundTextures: GPUTexture[];
    bindGroup?: GPUBindGroup;
};