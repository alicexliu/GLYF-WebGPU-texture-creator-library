import { ClassicPreset } from "rete";
import { nodeDefinitions, dataTypes, NodeType } from "../definitions";
import type { GraphNode, GraphConnection, GraphValue } from "../library/graph_types";



// socket map
const sockets = new Map<string, ClassicPreset.Socket>();
const controlLabels = new WeakMap<ClassicPreset.Control, string>();

export class ToggleControl extends ClassicPreset.Control {
    value: boolean;

    constructor(initial: number, private readonly change: (value: number) => void) {
        super();
        this.value = initial >= 0.5;
    }

    toggle() {
        this.value = !this.value;
        this.change(Number(this.value));
    }
}

export class SliderControl extends ClassicPreset.Control {
    value: number;

    constructor(
        initial: number,
        readonly min: number,
        readonly max: number,
        readonly step: number | undefined,
        private readonly change: (value: number) => void
    ) {
        super();
        this.value = Math.min(max, Math.max(min, initial));
    }

    setValue(value: number) {
        if (!Number.isFinite(value)) return;
        this.value = Math.min(this.max, Math.max(this.min, value));
        this.change(this.value);
    }
}

export class ColorPickerControl extends ClassicPreset.Control {
    value: number[];

    constructor(initial: number[], private readonly change: (value: number[]) => void) {
        super();
        this.value = [...initial];
    }

    setRGBA(value: number[]) {
        this.value = [0, 1, 2, 3].map(i => {
            const channel = value[i] ?? this.value[i] ?? (i === 3 ? 1 : 0);
            return Math.min(1, Math.max(0, channel));
        });
        this.change(this.value);
    }

    setColor(hex: string) {
        if (!/^#[\da-f]{6}$/i.test(hex)) {
            throw new Error(`Invalid color picker value: ${hex}`);
        }

        this.value = [
            Number.parseInt(hex.slice(1, 3), 16) / 255,
            Number.parseInt(hex.slice(3, 5), 16) / 255,
            Number.parseInt(hex.slice(5, 7), 16) / 255,
            this.value[3],
        ];
        this.change(this.value);
    }
}

// for sim
export class SimControl extends ClassicPreset.Control {
    paused = false;
    constructor(readonly nodeId: number) { super(); }
}

export function getControlLabel(control: ClassicPreset.Control) {
    return controlLabels.get(control);
}

function getSocket(type: string) {
    if (!sockets.has(type)) {
        sockets.set(type, new ClassicPreset.Socket(type));
    }
    return sockets.get(type)!;
}

// custom node class for Rete.js to use 
export class graphEditNode extends ClassicPreset.Node {

    private static cpuTimes = new Map<number, number | null>();
    private static totalTextureTime: number | null = null;

    static setCpuTime(nodeId: number, warmTime: number | null) {
        graphEditNode.cpuTimes.set(nodeId, warmTime);
    }

    static getCpuTime(nodeId: number): string {
        const warmTime = graphEditNode.cpuTimes.get(nodeId);
        return warmTime == null ? "" : `${warmTime.toFixed(4)} ms`;
    }

    static setTotalTextureTime(warmTime: number | null) {
        graphEditNode.totalTextureTime = warmTime;
    }

    static getTotalTextureTime(): string {
        return graphEditNode.totalTextureTime == null
            ? ""
            : `${graphEditNode.totalTextureTime.toFixed(4)} ms`;
    }

    // unique node ids
    private static nextId = 0;
    static onChange: (node: graphEditNode) => void = () => {};
    static onSimCommand: (nodeId: number, command: "reset" | "toggle") => boolean = () => false;

    

    graphId: number;
    typeId: NodeType;
    params: (GraphValue | undefined)[] = [];        

    constructor(type: NodeType, id?: number, parameters?: (GraphValue | undefined)[]) {
        // pass name of node type to super 
        const def = nodeDefinitions[type];
        if (!def) throw new Error(`undefined node type: ${type}`);
        super(def.name);

        // custom ============================================================

        this.graphId = id ?? graphEditNode.nextId;
        graphEditNode.nextId = Math.max(graphEditNode.nextId, this.graphId + 1);
        this.id = String(this.graphId); // id for Rete.js
        this.typeId = type;
        const update = (paramIndex: number, value: GraphValue) => {
            this.params[paramIndex] = value;
            graphEditNode.onChange(this);
        };
        
        // set parameters using node definition 
        // socket -> use
        // no socket, default -> use 
        // no socket, no default -> error node 
        for (const [i, param] of def.parameters.entries()) {

            var control = undefined;
            const parameterValue = parameters?.[i] ?? param.default;
            // default -> use 
            if (parameterValue !== undefined) {
                this.params[i] = structuredClone(parameterValue); // deep copy
            }
            if (param.default !== undefined) {
                if (param.toggle) {
                    if (typeof parameterValue !== "number") {
                        throw new Error(`${def.name}.${param.name}: toggle value must be numeric`);
                    }
                    control = new ToggleControl(parameterValue, value => update(i, value));
                } else if (param.color) {
                    if (!Array.isArray(parameterValue) || parameterValue.length !== 4 ||
                        !parameterValue.every(Number.isFinite)) {
                        throw new Error(`${def.name}.${param.name}: color value must be a vec4`);
                    }
                    control = new ColorPickerControl(parameterValue, value => update(i, value));
                } else {
                    control = this.makeControl(i, param.type.type, param.range);
                }
                controlLabels.set(control, param.name);
            }

            // socket -> use 
            if (param.socket) {
                const input = new ClassicPreset.Input(getSocket(param.type.type), param.name);
                // param name is the socket key!
                this.addInput(param.name, input);

                if (control) {
                    input.addControl(control); // fallback 
                }
            } else if (control) {
                this.addControl(param.name, control);
            } else { // neither socket nor default
                throw new Error(`${def.name}.${param.name}: need socket or default`);
            }
        }

        for (const out of def.outputs) {
            this.addOutput(out.name, new ClassicPreset.Output(getSocket(out.type.type), out.name));
        }

        if (def.simulation) {
            this.addControl("sim", new SimControl(this.graphId));
        }
    } // constructor

    private makeControl(paramIndex: number, dataType: string, range?: { min: number; max: number; step?: number }) {
        const update = (v: GraphValue) => {
            this.params[paramIndex] = v;
            graphEditNode.onChange(this);
        };

        const value = this.params[paramIndex];
        if (range) {
            if (dataType !== "float32" || typeof value !== "number") {
                throw new Error(`${this.label}.${paramIndex}: sliders require a numeric parameter`);
            }
            return new SliderControl(value, range.min, range.max, range.step, update);
        }

        switch (dataType) {
            case "float32":
                return new ClassicPreset.InputControl("number", {
                    initial: value as number,
                    change: update,
                });

            case "uint16":
            case "uint32":
                return new ClassicPreset.InputControl("number", {
                    initial: value as number,
                    change: v => update(Math.max(0, Math.round(v))),
                });
            case "vec2":
            case "vec3":
            case "vec4": { // temp
                const count = Number(dataType.slice(3));  
                return new ClassicPreset.InputControl("text", {
                    initial: (value as number[]).join(", "),
                    change: text => {
                        const parts = text.split(",").map(s => Number(s.trim()));
                        if (parts.length === count && parts.every(Number.isFinite)) update(parts);
                    },
                });
            }
            default:
                throw new Error(`unsupported data type: ${dataType}`);
        }


    }

}