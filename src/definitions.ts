// DATA TYPES

import { GraphValue } from "./library/graph_types";
import { asFloat, toVec4CPU } from "./library/node_shader_builder"

// TODO: add more as needed
export const dataTypes = {
    FLOAT32: {
        size:  Float32Array.BYTES_PER_ELEMENT,
        type: "float32"
    },

    UINT16: {
        size: Uint16Array.BYTES_PER_ELEMENT,
        type: "uint16"
    },

    UINT32: {
        size: Uint32Array.BYTES_PER_ELEMENT,
        type: "uint32"
    },

    VEC2: {
        size: 2 * Float32Array.BYTES_PER_ELEMENT,
        type: "vec2"
    },

    VEC3: {
        size: 3 * Float32Array.BYTES_PER_ELEMENT,
        type: "vec3"
    },

    VEC4: {
        size: 4 * Float32Array.BYTES_PER_ELEMENT,
        type: "vec4"
    }
};

// TODO: add more as needed
export enum NodeType {
    Output = 0,
    Time = 1,
    Color = 2,
    Constant = 3,
    Add = 4,
    Invert = 5,
    Subtract = 6,
    Multiply = 7,
    PerlinNoise = 8,
    WorleyNoise = 9,
    FbmNoise = 10,
    UVTransform = 11,
    Blend = 12,
    Step = 13,
    // Removed node IDs remain unused to keep serialized GLYF IDs stable.
    SplitVec4 = 16,
    Power = 17,
    CombineVec2 = 18,
    CombineVec3 = 19,
    CombineVec4 = 20,
    SinCos = 21,
    DotProduct = 22,
    Multiply3 = 23,
    Smoothstep = 24,
    OneMinus = 26,
    Gradient = 27,
    Clamp = 25,
    // sim 
    CellAutomata = 28,
    CyclicCA = 29,
    ReactionDiffusion = 30,
    Fract = 31,
    Stripes = 32,
    Bricks = 33,
    Remap = 34,
    Abs = 35,
}

export interface NodeDefinition {
    typeId: NodeType;
    name: string;
    parameters: Array<{
        name: string;
        type: { size: number; type: string; };
        socket?: boolean;
        default?: GraphValue;
        toggle?: boolean;
        color?: boolean; // vec4 edited with a colour picker (RGB; alpha is kept)
        range?: { min: number; max: number; step?: number };
    }>;
    outputs: Array<{ name: string; type: { size: number; type: string; } }>;
    packedOutputType?: string;
    useUTime?: boolean; // uses time that is from Uniform(precise), rather than from socket input(f16)
    evaluateUniform?: (args: GraphValue[], time: number) => GraphValue;
    evaluateUniformOutputs?: (args: GraphValue[], time: number) => GraphValue[];
    simulation?: boolean; 
    // how a simulation's state is resampled when it runs at a different size than the graph:
    // "nearest" keeps discrete cells crisp, "linear" suits continuous fields (default)
    simulationFilter?: "nearest" | "linear";
}

// NODE DEFINITIONS 

// PARAMETERS:
// socket: true -> can have node input socket / false -> can only be set manually
// default: initial value for the parameter, can be changed manually 

// socket + default -> can be set manually, but input node overrides
// socket only -> input node required
// default only -> can only be set manually
// neither -> not allowed

// useUTime flag should be on if you want to use input uniform directly for precision
// if name == 'uv' then fallback would be the built-in uv coordinates (must still define def, but will be ignored)
export const nodeDefinitions: Record<NodeType, NodeDefinition> = {
    [NodeType.Output]: {
        typeId: NodeType.Output,
        name: "Output",
        parameters: [
            { name: "albedo", type: dataTypes.VEC3, socket: true },
            { name: "normal", type: dataTypes.VEC3, socket: true, default: [0.5, 0.5, 1.0] },
        ],
        outputs: []
    },
    [NodeType.Time]: {
        typeId: NodeType.Time,
        name: "Time",
        parameters: [],
        outputs: [
            { name: "out", type: dataTypes.FLOAT32 }
        ],
        useUTime: true,
        evaluateUniform: (_, time) => time,
        
    },
    [NodeType.Color]: {
        typeId: NodeType.Color,
        name: "Color",
        parameters: [
            { name: "color", type: dataTypes.VEC4, default: [0.0, 0.0, 0.0, 1.0], color: true },
        ],
        outputs: [
            { name: "out", type: dataTypes.VEC4 }
        ],
        evaluateUniform: ([val]) => toVec4CPU(val),
    },
    [NodeType.Constant]: {
        typeId: NodeType.Constant,
        name: "Constant",
        parameters: [ 
            { name: "constant", type: dataTypes.FLOAT32, default: 0.0 }
        ],
        outputs: [
            { name: "out", type: dataTypes.FLOAT32 }
        ],
        evaluateUniform: ([val]) => asFloat(val),
    },
    [NodeType.Gradient]: {
        typeId: NodeType.Gradient,
        name: "Gradient",
        parameters: [
            { name: "start", type: dataTypes.VEC4, socket: true, default: [0.0, 0.0, 0.0, 1.0], color: true },
            { name: "end", type: dataTypes.VEC4, socket: true, default: [1.0, 1.0, 1.0, 1.0], color: true },
            { name: "direction", type: dataTypes.VEC2, socket: true, default: [1.0, 0.0] },
            { name: "intensity", type: dataTypes.FLOAT32, socket: true, default: 1.0 }
        ],
        outputs: [
            { name: "out", type: dataTypes.VEC4 }
        ],
    },
    [NodeType.Add]: {
        typeId: NodeType.Add,
        name: "Add",
        parameters: [
            { name: "a", type: dataTypes.FLOAT32, socket: true, default: 0.0 },
            { name: "b", type: dataTypes.FLOAT32, socket: true, default: 0.0 }
        ],
        outputs: [
            { name: "out", type: dataTypes.FLOAT32 }
        ],
        evaluateUniform: ([a, b]) => asFloat(a) + asFloat(b),
    },
    [NodeType.Subtract]: {
        typeId: NodeType.Subtract,
        name: "Subtract",
        parameters: [
            { name: "a", type: dataTypes.FLOAT32, socket: true, default: 0.0 },
            { name: "b", type: dataTypes.FLOAT32, socket: true, default: 0.0 }
        ],
        outputs: [
            { name: "out", type: dataTypes.FLOAT32 }
        ],
        evaluateUniform: ([a, b]) => asFloat(a) - asFloat(b),
    },
    [NodeType.OneMinus]: {
        typeId: NodeType.OneMinus,
        name: "One Minus",
        parameters: [
            { name: "x", type: dataTypes.FLOAT32, socket: true, default: 0.0 }
        ],
        outputs: [
            { name: "out", type: dataTypes.FLOAT32 }
        ],
        evaluateUniform: ([x]) => 1.0 - asFloat(x),
    },
    [NodeType.Clamp]: {
        typeId: NodeType.Clamp,
        name: "Clamp",
        parameters: [
            { name: "x", type: dataTypes.FLOAT32, socket: true, default: 0.0 },
            { name: "min", type: dataTypes.FLOAT32, socket: true, default: 0.0 },
            { name: "max", type: dataTypes.FLOAT32, socket: true, default: 1.0 }
        ],
        outputs: [
            { name: "out", type: dataTypes.FLOAT32 }
        ],
        evaluateUniform: ([x, min, max]) => Math.min(Math.max(asFloat(x), asFloat(min)), asFloat(max)),
    },
    [NodeType.Step]: {
        typeId: NodeType.Step,
        name: "Step",
        parameters: [
            { name: "edge", type: dataTypes.FLOAT32, socket: true, default: 0.5, range: { min: 0, max: 1, step: 0.01 } },
            { name: "x", type: dataTypes.FLOAT32, socket: true, default: 0.0 }
        ],
        outputs: [
            { name: "out", type: dataTypes.FLOAT32 }
        ],
        evaluateUniform: ([edge, x]) => asFloat(x) < asFloat(edge) ? 0.0 : 1.0,
    },
    [NodeType.SplitVec4]: {
        typeId: NodeType.SplitVec4,
        name: "Split Vec4",
        parameters: [
            { name: "vec4", type: dataTypes.VEC4, socket: true }
        ],
        outputs: [
            { name: "x", type: dataTypes.FLOAT32 },
            { name: "y", type: dataTypes.FLOAT32 },
            { name: "z", type: dataTypes.FLOAT32 },
            { name: "w", type: dataTypes.FLOAT32 }
        ],
        packedOutputType: "vec4",
        evaluateUniformOutputs: ([vector]) => toVec4CPU(vector),
    },
    [NodeType.CombineVec2]: {
        typeId: NodeType.CombineVec2,
        name: "Combine Vec2",
        parameters: [
            { name: "x", type: dataTypes.FLOAT32, socket: true, default: 0.0 },
            { name: "y", type: dataTypes.FLOAT32, socket: true, default: 0.0 }
        ],
        outputs: [
            { name: "out(2)", type: dataTypes.VEC2 }
        ],
        evaluateUniform: ([x, y]) => [asFloat(x), asFloat(y)],
    },
    [NodeType.CombineVec3]: {
        typeId: NodeType.CombineVec3,
        name: "Combine Vec3",
        parameters: [
            { name: "x", type: dataTypes.FLOAT32, socket: true, default: 0.0 },
            { name: "y", type: dataTypes.FLOAT32, socket: true, default: 0.0 },
            { name: "z", type: dataTypes.FLOAT32, socket: true, default: 0.0 }
        ],
        outputs: [
            { name: "out(3)", type: dataTypes.VEC3 }
        ],
        evaluateUniform: ([x, y, z]) => [asFloat(x), asFloat(y), asFloat(z)],
    },
    [NodeType.CombineVec4]: {
        typeId: NodeType.CombineVec4,
        name: "Combine Vec4",
        parameters: [
            { name: "x", type: dataTypes.FLOAT32, socket: true, default: 0.0 },
            { name: "y", type: dataTypes.FLOAT32, socket: true, default: 0.0 },
            { name: "z", type: dataTypes.FLOAT32, socket: true, default: 0.0 },
            { name: "w", type: dataTypes.FLOAT32, socket: true, default: 1.0 }
        ],
        outputs: [
            { name: "out(4)", type: dataTypes.VEC4 }
        ],
        evaluateUniform: ([x, y, z, w]) => [asFloat(x), asFloat(y), asFloat(z), asFloat(w)],
    },
    [NodeType.SinCos]: {
        typeId: NodeType.SinCos,
        name: "Sin/Cos",
        parameters: [
            { name: "x", type: dataTypes.FLOAT32, socket: true, default: 0.0 },
            { name: "mode", type: dataTypes.UINT32, default: 0, toggle: true },
            { name: "amplitude", type: dataTypes.FLOAT32, default: 1.0 },
            { name: "frequency", type: dataTypes.FLOAT32, default: 1.0 },
            { name: "offset", type: dataTypes.FLOAT32, default: 0.0 }
        ],
        outputs: [
            { name: "out", type: dataTypes.FLOAT32 }
        ],
        evaluateUniform: ([x, mode, amplitude, frequency, offset]) => {
            const angle = asFloat(x) * asFloat(frequency);
            const wave = asFloat(mode) > 0 ? Math.cos(angle) : Math.sin(angle);
            return asFloat(amplitude) * wave + asFloat(offset);
        },
    },
    [NodeType.Multiply3]: {
        typeId: NodeType.Multiply3,
        name: "Multiply Vec3",
        parameters: [
            { name: "a", type: dataTypes.VEC3, socket: true, default: [1.0, 1.0, 1.0] },
            { name: "b", type: dataTypes.VEC3, socket: true, default: [1.0, 1.0, 1.0] }
        ],
        outputs: [
            { name: "out", type: dataTypes.VEC3 }
        ],
        evaluateUniform: ([a, b]) => {
            const vectorA = toVec4CPU(a);
            const vectorB = toVec4CPU(b);
            return [
                vectorA[0] * vectorB[0],
                vectorA[1] * vectorB[1],
                vectorA[2] * vectorB[2]
            ];
        },
    },
    [NodeType.Smoothstep]: {
        typeId: NodeType.Smoothstep,
        name: "Smoothstep",
        parameters: [
            { name: "edge0", type: dataTypes.FLOAT32, socket: true, default: 0.0 },
            { name: "edge1", type: dataTypes.FLOAT32, socket: true, default: 1.0 },
            { name: "x", type: dataTypes.FLOAT32, socket: true, default: 0.5 }
        ],
        outputs: [
            { name: "out", type: dataTypes.FLOAT32 }
        ],
    },
    [NodeType.DotProduct]: {
        typeId: NodeType.DotProduct,
        name: "Dot Product",
        parameters: [
            { name: "a", type: dataTypes.VEC4, socket: true },
            { name: "b", type: dataTypes.VEC4, socket: true }
        ],
        outputs: [
            { name: "out", type: dataTypes.FLOAT32 }
        ],
        evaluateUniform: ([a, b]) => {
            const vectorA = toVec4CPU(a);
            const vectorB = toVec4CPU(b);
            return vectorA[0] * vectorB[0] +
                vectorA[1] * vectorB[1] +
                vectorA[2] * vectorB[2] +
                vectorA[3] * vectorB[3];
        },
    },
    [NodeType.Multiply]: {
        typeId: NodeType.Multiply,
        name: "Multiply",
        parameters: [
            { name: "a", type: dataTypes.FLOAT32, socket: true, default: 0.0 },
            { name: "b", type: dataTypes.FLOAT32, socket: true, default: 0.0 }
        ],
        outputs: [
            { name: "out", type: dataTypes.FLOAT32 }
        ],
        evaluateUniform: ([a, b]) => asFloat(a) * asFloat(b),
    },
    [NodeType.Power]: {
        typeId: NodeType.Power,
        name: "Power",
        parameters: [
            { name: "base", type: dataTypes.FLOAT32, socket: true, default: 2.0 },
            { name: "exponent", type: dataTypes.FLOAT32, socket: true, default: 2.0 }
        ],
        outputs: [
            { name: "out", type: dataTypes.FLOAT32 }
        ],
        evaluateUniform: ([base, exponent]) => Math.pow(asFloat(base), asFloat(exponent)),
    },
    [NodeType.Invert]: {
        typeId: NodeType.Invert,
        name: "Invert",
        parameters: [
            { name: "in", type: dataTypes.VEC4, socket: true }
        ],
        outputs: [
            { name: "out", type: dataTypes.VEC4 }
        ],
        evaluateUniform: ([val]) => {
            const c = toVec4CPU(val);
            return [1.0 - c[0], 1.0 - c[1], 1.0 - c[2], c[3]];
        },
    },
    [NodeType.PerlinNoise]: {
        typeId: NodeType.PerlinNoise,
        name: "Perlin Noise",
        parameters: [
            { name: "uv", type: dataTypes.VEC2, socket: true, default: [0,0] },
            { name: "scale", type: dataTypes.FLOAT32, socket: true, default: 1.0 },
            { name: "translation", type: dataTypes.VEC2, socket: true, default: [0.0, 0.0] }
        ],
        outputs: [
            { name: "out", type: dataTypes.FLOAT32 }
        ]
    },
    [NodeType.WorleyNoise]: {
        typeId: NodeType.WorleyNoise,
        name: "Worley Noise",
        parameters: [
            { name: "uv", type: dataTypes.VEC2, socket: true, default: [0,0] },
            { name: "scale", type: dataTypes.FLOAT32, socket: true, default: 8.0 },
            { name: "translation", type: dataTypes.VEC2, socket: true, default: [0.0, 0.0] }
        ],
        outputs: [
            { name: "out", type: dataTypes.FLOAT32 }
        ]
    },
    [NodeType.FbmNoise]: {
        typeId: NodeType.FbmNoise,
        name: "FBM Noise",
        parameters: [
            { name: "uv", type: dataTypes.VEC2, socket: true, default: [0,0] },
            { name: "scale", type: dataTypes.FLOAT32, socket: true, default: 8.0 },
            { name: "translation", type: dataTypes.VEC2, socket: true, default: [0.0, 0.0] },
            { name: "octaves", type: dataTypes.UINT32, socket: true, default: 4 }
        ],
        outputs: [
            { name: "value", type: dataTypes.FLOAT32 }
        ]
    },
    [NodeType.UVTransform]: {
        typeId: NodeType.UVTransform,
        name: "UV Transform",
        parameters: [
            { name: "uv", type: dataTypes.VEC2, socket: true, default: [0,0] },
            { name: "scale", type: dataTypes.VEC2, socket: true, default: [1.0, 1.0] },
            { name: "rotation", type: dataTypes.FLOAT32, socket: true, default: 0.0 },
            { name: "translation", type: dataTypes.VEC2, socket: true, default: [0.0, 0.0] }
        ],
        outputs: [
            { name: "out", type: dataTypes.VEC2 }
        ]
    },
    [NodeType.Blend]: {
        typeId: NodeType.Blend, 
        name: "Blend", 
        parameters: [
            { name: "a", type: dataTypes.VEC4, socket: true },
            { name: "b", type: dataTypes.VEC4, socket: true },
            { name: "factor", type: dataTypes.FLOAT32, socket: true, default: 0.5, range: { min: 0, max: 1, step: 0.01 } }
        ],
        outputs: [
            { name: "out", type: dataTypes.VEC4 }
        ],
        evaluateUniform: ([a, b, factor]) => {
            const va = toVec4CPU(a);
            const vb = toVec4CPU(b);
            const f = asFloat(factor);
            return va.map((v, i) => v * (1.0 - f) + vb[i] * f);
        },
    },

    // example simulation node test
    [NodeType.CellAutomata]: {
        typeId: NodeType.CellAutomata,
        name: "Cellular Automata",
        parameters: [
            { name: "seed", type: dataTypes.FLOAT32, socket: true, default: 0.0 },
            { name: "cellSize", type: dataTypes.UINT32, default: 4 },
            { name: "speed", type: dataTypes.FLOAT32, default: 10 },
        ],
        outputs: [
            { name: "out", type: dataTypes.FLOAT32 }
        ],
        simulation: true,
        simulationFilter: "nearest",
    },
    [NodeType.CyclicCA]: {
        typeId: NodeType.CyclicCA,
        name: "Cyclic Automata",
        parameters: [
            { name: "seed", type: dataTypes.FLOAT32, socket: true, default: 0.0 },
            { name: "states", type: dataTypes.UINT32, default: 14 },
            { name: "threshold", type: dataTypes.UINT32, default: 1 },
            { name: "cellSize", type: dataTypes.UINT32, default: 4 },
            { name: "speed", type: dataTypes.FLOAT32, default: 10 },
        ],
        outputs: [
            { name: "out", type: dataTypes.FLOAT32 }
        ],
        simulation: true,
        simulationFilter: "nearest",
    },
    [NodeType.ReactionDiffusion]: {
        typeId: NodeType.ReactionDiffusion,
        name: "Reaction Diffusion",
        parameters: [
            { name: "seed", type: dataTypes.FLOAT32, socket: true, default: 0.0 },
            { name: "feed", type: dataTypes.FLOAT32, default: 0.055 },
            { name: "kill", type: dataTypes.FLOAT32, default: 0.062 },
            { name: "speed", type: dataTypes.FLOAT32, default: 300 },
        ],
        outputs: [
            { name: "out", type: dataTypes.FLOAT32 }
        ],
        simulation: true,
        simulationFilter: "linear",
    },
    [NodeType.Fract]: {
        typeId: NodeType.Fract,
        name: "Fract",
        parameters: [
            { name: "x", type: dataTypes.VEC3, socket: true, default: [0.0, 0.0, 0.0] }
        ],
        outputs: [
            { name: "out", type: dataTypes.VEC3 }
        ],
        evaluateUniform: ([x]) => toVec4CPU(x).slice(0, 3).map(v => v - Math.floor(v)),
    },
    [NodeType.Stripes]: {
        typeId: NodeType.Stripes,
        name: "Stripes",
        parameters: [
            { name: "uv", type: dataTypes.VEC2, socket: true, default: [0, 0] },
            { name: "count", type: dataTypes.FLOAT32, socket: true, default: 8.0 },
            { name: "width", type: dataTypes.FLOAT32, socket: true, default: 0.5 }
        ],
        outputs: [
            { name: "out", type: dataTypes.FLOAT32 }
        ],
    },
    [NodeType.Bricks]: {
        typeId: NodeType.Bricks,
        name: "Bricks",
        parameters: [
            { name: "uv", type: dataTypes.VEC2, socket: true, default: [0, 0] },
            { name: "scale", type: dataTypes.VEC2, socket: true, default: [10.0, 10.0] }
        ],
        outputs: [
            { name: "out", type: dataTypes.FLOAT32 }
        ],
    },
    [NodeType.Remap]: {
        typeId: NodeType.Remap,
        name: "Remap",
        parameters: [
            { name: "x", type: dataTypes.FLOAT32, socket: true, default: 0.5 },
            { name: "inMin", type: dataTypes.FLOAT32, socket: true, default: 0.0 },
            { name: "inMax", type: dataTypes.FLOAT32, socket: true, default: 1.0 },
            { name: "outMin", type: dataTypes.FLOAT32, socket: true, default: 0.0 },
            { name: "outMax", type: dataTypes.FLOAT32, socket: true, default: 1.0 },
            { name: "clamp", type: dataTypes.UINT32, default: 1 }
        ],
        outputs: [
            { name: "out", type: dataTypes.FLOAT32 }
        ],
        evaluateUniform: ([x, inMin, inMax, outMin, outMax, clampOut]) => {
            const range = asFloat(inMax) - asFloat(inMin);
            let t = range === 0 ? 0 : (asFloat(x) - asFloat(inMin)) / range;
            if (asFloat(clampOut) > 0.5) t = Math.min(Math.max(t, 0), 1);
            return asFloat(outMin) + t * (asFloat(outMax) - asFloat(outMin));
        },
    },
    [NodeType.Abs]: {
        typeId: NodeType.Abs,
        name: "Abs",
        parameters: [
            { name: "x", type: dataTypes.FLOAT32, socket: true, default: 0.0 }
        ],
        outputs: [
            { name: "out", type: dataTypes.FLOAT32 }
        ],
        evaluateUniform: ([x]) => Math.abs(asFloat(x)),
    }
};
