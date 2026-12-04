import { NodeEditor, GetSchemes, ClassicPreset } from "rete";
import { createElement, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, WheelEvent as ReactWheelEvent } from "react";
import { createRoot } from "react-dom/client";
import { AreaPlugin } from "rete-area-plugin";
import { ReactPlugin, Presets, ReactArea2D } from "rete-react-plugin";
import { ConnectionPlugin, Presets as ConnectionPresets } from "rete-connection-plugin"
import { getDOMSocketPosition } from "rete-render-utils";
import { AreaExtensions } from "rete-area-plugin";
import { serializeGlyf } from "../library/converter/glyf_converter";
import { parseGlyf } from "../library/parser/glyf_parser";
import { Rete2Graph } from "./import_export";
import { NodePreview } from "./node_preview";

// custom nodes 
import { ColorPickerControl, getControlLabel, graphEditNode, SliderControl, ToggleControl, SimControl } from "./graph_edit_node";
import { NodeType } from "../definitions";

import type { Graph, GraphNode, GraphConnection } from "../library/graph_types";

// for add / delete
import { ContextMenuPlugin, ContextMenuExtra, Presets as ContextMenuPresets } from "rete-context-menu-plugin";
import { nodeDefinitions } from "../definitions";

interface ContextMenuItem {
    label: string;
    key: string;
    handler(): void;
    subitems?: ContextMenuItem[];
}

const chevronIcon = () => createElement(
    "svg",
    { className: "ctx-menu-chevron", viewBox: "0 0 16 16", width: 12, height: 12, "aria-hidden": true },
    createElement("path", {
        d: "M6 3.5 10.5 8 6 12.5",
        fill: "none",
        stroke: "currentColor",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
    })
);

const searchIcon = () => createElement(
    "svg",
    { className: "ctx-menu-search-icon", viewBox: "0 0 16 16", width: 14, height: 14, "aria-hidden": true },
    createElement("circle", { cx: 7, cy: 7, r: 4.5, fill: "none", stroke: "currentColor", strokeWidth: 1.5 }),
    createElement("path", { d: "m10.5 10.5 3 3", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round" })
);

// Flyout panel; flips to the left side if it would run off the right edge of the window.
function ContextSubmenu(props: { children: React.ReactNode }) {
    const ref = useRef<HTMLDivElement>(null);
    const [flip, setFlip] = useState(false);
    const [shiftY, setShiftY] = useState(0);

    useLayoutEffect(() => {
        const element = ref.current;
        if (!element) return;
        const parent = element.parentElement?.closest(".ctx-menu");
        const parentRect = parent?.getBoundingClientRect();
        const width = element.offsetWidth;
        if (parentRect && parentRect.right + 4 + width > window.innerWidth && parentRect.left - 4 - width >= 0) {
            setFlip(true);
        }
        // slide up if the flyout would run past the bottom of the window
        const rect = element.getBoundingClientRect();
        const overflow = rect.bottom - (window.innerHeight - 8);
        if (overflow > 0) setShiftY(Math.min(overflow, Math.max(0, rect.top - 8)));
    }, []);

    return createElement(
        "div",
        {
            ref,
            className: "ctx-menu ctx-menu-submenu",
            "data-flip": flip ? "true" : "false",
            role: "menu",
            style: shiftY ? { top: `${-5 - shiftY}px` } : undefined,
        },
        props.children
    );
}

function SearchableContextMenu(props: {
    items: ContextMenuItem[];
    onHide(): void;
    searchBar?: boolean;
}) {
    const [query, setQuery] = useState("");
    const [activeCategory, setActiveCategory] = useState<string>();
    // keyboard highlight: index into the flat list (search / action menus) or into the open submenu
    const [flatIndex, setFlatIndex] = useState(-1);
    const [subIndex, setSubIndex] = useState(-1);
    const hideTimeout = useRef<number | undefined>(undefined);
    const menuRef = useRef<HTMLDivElement>(null);

    const search = query.trim().toLowerCase();
    const categories = props.items
        .map(category => {
            const items = category.subitems ?? [];
            const matchesCategory = search.length > 0 && category.label.toLowerCase().includes(search);
            return {
                ...category,
                visibleItems: search && !matchesCategory
                    ? items.filter(item => item.label.toLowerCase().includes(search))
                    : items,
            };
        })
        .filter(category => !search || category.visibleItems.length > 0);
    const isActionMenu = props.items.every(item => !item.subitems?.length);
    const flatMode = isActionMenu || search.length > 0;
    const flatItems = isActionMenu
        ? props.items.filter(item => !search || item.label.toLowerCase().includes(search))
        : categories.flatMap(category => category.visibleItems);
    const activeCategoryIndex = categories.findIndex(category => category.key === activeCategory);
    const openSubitems = activeCategoryIndex >= 0 ? categories[activeCategoryIndex].visibleItems : [];

    // keep the root menu inside the window when opened near the right / bottom edge
    useLayoutEffect(() => {
        const element = menuRef.current;
        if (!element) return;
        element.style.transform = "";
        const rect = element.getBoundingClientRect();
        const dx = Math.min(0, window.innerWidth - 8 - rect.right);
        const dy = Math.min(0, window.innerHeight - 8 - rect.bottom);
        if (dx || dy) element.style.transform = `translate(${dx}px, ${dy}px)`;
    }, [search, flatMode]);

    // without a search input, focus the menu itself so arrow keys / Escape still work
    useEffect(() => {
        if (!props.searchBar) menuRef.current?.focus({ preventScroll: true });
    }, [props.searchBar]);

    // keep the keyboard-highlighted row visible in the scrollable result list
    useEffect(() => {
        menuRef.current
            ?.querySelector<HTMLElement>(".ctx-menu-list [data-highlighted='true']")
            ?.scrollIntoView({ block: "nearest" });
    }, [flatIndex]);

    const runItem = (item: ContextMenuItem) => {
        item.handler();
        props.onHide();
    };

    const onKeyDown = (event: ReactKeyboardEvent) => {
        const wrap = (i: number, n: number) => (i + n) % n;
        let handled = true;

        if (event.key === "Escape") {
            props.onHide();
        } else if (flatMode) {
            const n = flatItems.length;
            if (event.key === "ArrowDown" && n) setFlatIndex(i => wrap(i + 1, n));
            else if (event.key === "ArrowUp" && n) setFlatIndex(i => wrap(i < 0 ? 0 : i - 1, n));
            else if (event.key === "Enter") {
                const item = flatItems[flatIndex] ?? (search ? flatItems[0] : undefined);
                if (item) runItem(item);
            } else handled = false;
        } else {
            const n = categories.length;
            const inSubmenu = subIndex >= 0 && openSubitems.length > 0;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                const step = event.key === "ArrowDown" ? 1 : -1;
                if (inSubmenu) {
                    setSubIndex(i => wrap(i + step, openSubitems.length));
                } else if (n) {
                    const next = activeCategoryIndex < 0
                        ? (step > 0 ? 0 : n - 1)
                        : wrap(activeCategoryIndex + step, n);
                    setActiveCategory(categories[next].key);
                }
            } else if (event.key === "ArrowRight" && activeCategoryIndex >= 0 && openSubitems.length) {
                setSubIndex(i => Math.max(i, 0));
            } else if (event.key === "ArrowLeft" && inSubmenu) {
                setSubIndex(-1);
            } else if (event.key === "Enter") {
                if (inSubmenu) runItem(openSubitems[subIndex]);
                else if (activeCategoryIndex >= 0 && openSubitems.length) setSubIndex(0);
            } else handled = false;
        }

        if (handled) {
            event.preventDefault();
            event.stopPropagation();
        }
    };

    const createNodeItem = (item: ContextMenuItem, highlighted: boolean, onHover: () => void) => createElement(
        "div",
        {
            key: item.key,
            className: "ctx-menu-item",
            role: "menuitem",
            "data-highlighted": highlighted ? "true" : "false",
            onPointerDown: (event: ReactPointerEvent) => event.stopPropagation(),
            onPointerEnter: onHover,
            onClick: (event: ReactMouseEvent) => {
                event.stopPropagation();
                runItem(item);
            },
            "data-testid": "context-menu-item",
        },
        createElement("span", { className: "ctx-menu-label" }, item.label)
    );

    return createElement(
        "div",
        {
            ref: menuRef,
            className: "ctx-menu ctx-menu-root",
            role: "menu",
            tabIndex: -1,
            "data-testid": "context-menu",
            onKeyDown,
            onMouseOver: () => window.clearTimeout(hideTimeout.current),
            onMouseLeave: () => {
                window.clearTimeout(hideTimeout.current);
                hideTimeout.current = window.setTimeout(props.onHide, 100);
            },
            onWheel: (event: ReactWheelEvent) => event.stopPropagation(),
            onContextMenu: (event: ReactMouseEvent) => event.preventDefault(),
        },
        props.searchBar && createElement(
            "div",
            { className: "ctx-menu-search" },
            searchIcon(),
            createElement("input", {
                type: "text",
                className: "ctx-menu-search-input",
                placeholder: "Search nodes...",
                autoFocus: true,
                spellCheck: false,
                autoComplete: "off",
                value: query,
                "aria-label": "Search nodes",
                "data-testid": "context-menu-search-input",
                onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
                    setQuery(event.currentTarget.value);
                    setFlatIndex(event.currentTarget.value.trim() ? 0 : -1);
                },
                onPointerDown: (event: ReactPointerEvent) => event.stopPropagation(),
                onKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => {
                    // menu navigation keys bubble up to the menu's handler (which stops them there);
                    // everything else is plain text editing and must not reach canvas/document shortcuts
                    const menuKeys = flatMode
                        ? ["Escape", "Enter", "ArrowUp", "ArrowDown"]
                        : ["Escape", "Enter", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"];
                    if (!menuKeys.includes(event.key)) event.stopPropagation();
                },
            })
        ),
        flatMode
            ? createElement(
                "div",
                { className: "ctx-menu-list" },
                flatItems.length
                    ? flatItems.map((item, i) => createNodeItem(item, i === flatIndex, () => setFlatIndex(i)))
                    : createElement("div", { className: "ctx-menu-empty" }, "No matching nodes")
            )
            : categories.map((category, i) => createElement(
                "div",
                {
                    key: category.key,
                    className: "ctx-menu-item ctx-menu-category",
                    role: "menuitem",
                    "aria-haspopup": "menu",
                    "aria-expanded": activeCategory === category.key,
                    "data-active": activeCategory === category.key ? "true" : "false",
                    onPointerEnter: () => {
                        setActiveCategory(category.key);
                        if (activeCategoryIndex !== i) setSubIndex(-1);
                    },
                    onPointerLeave: () => {
                        setActiveCategory(undefined);
                        setSubIndex(-1);
                    },
                    onPointerDown: (event: ReactPointerEvent) => event.stopPropagation(),
                },
                createElement("span", { className: "ctx-menu-label" }, category.label),
                category.subitems?.length ? chevronIcon() : null,
                activeCategory === category.key && category.visibleItems.length
                    ? createElement(
                        ContextSubmenu,
                        null,
                        category.visibleItems.map((item, j) =>
                            createNodeItem(item, j === subIndex, () => setSubIndex(j)))
                    )
                    : null
            ))
    );
}

function colorToHex(value: number[]) {
    return "#" + value.slice(0, 3)
        .map(channel => Math.round(Math.min(1, Math.max(0, channel)) * 255)
            .toString(16).padStart(2, "0"))
        .join("");
}

function ColorPickerView({ control, label }: { control: ColorPickerControl; label: string | undefined }) {
    const [pickerValue, setPickerValue] = useState(colorToHex(control.value));
    const [textValue, setTextValue] = useState(pickerValue);

    const updateColor = (hex: string) => {
        control.setColor(hex);
        setPickerValue(hex);
        setTextValue(hex);
    };

    return createElement(
        "div",
        { className: "rete-color-inputs" },
        createElement("input", {
            type: "color",
            className: "rete-color-picker",
            value: pickerValue,
            "aria-label": label ?? "Color",
            onPointerDown: (event: ReactPointerEvent<HTMLInputElement>) => event.stopPropagation(),
            onChange: (event: React.ChangeEvent<HTMLInputElement>) => updateColor(event.currentTarget.value),
        }),
        createElement("input", {
            type: "text",
            className: "rete-color-hex",
            value: textValue,
            placeholder: "#RRGGBB",
            maxLength: 7,
            spellCheck: false,
            "aria-label": `${label ?? "Color"} hex value`,
            onPointerDown: (event: ReactPointerEvent<HTMLInputElement>) => event.stopPropagation(),
            onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
                const value = event.currentTarget.value;
                setTextValue(value);
                if (/^#?[0-9a-f]{6}$/i.test(value)) {
                    updateColor(value.startsWith("#") ? value : `#${value}`);
                }
            },
            onBlur: () => setTextValue(pickerValue),
        })
    );
}

function SliderControlView({ control, label }: { control: SliderControl; label: string | undefined }) {
    const [rangeValue, setRangeValue] = useState(control.value);
    const [numberValue, setNumberValue] = useState(String(control.value));
    const progress = control.max === control.min
        ? 100
        : ((rangeValue - control.min) / (control.max - control.min)) * 100;

    const updateFromSlider = (value: number) => {
        control.setValue(value);
        setRangeValue(control.value);
        setNumberValue(String(control.value));
    };

    return createElement(
        "div",
        { className: "rete-slider-control" },
        createElement(
            "div",
            { className: "rete-slider-heading" },
            createElement("span", { className: "rete-parameter-label" }, label),
            createElement("input", {
                type: "number",
                className: "rete-slider-value",
                min: control.min,
                max: control.max,
                step: "any",
                value: numberValue,
                "aria-label": `${label ?? "Value"} numeric value`,
                onPointerDown: (event: ReactPointerEvent<HTMLInputElement>) => event.stopPropagation(),
                onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
                    const value = event.currentTarget.value;
                    setNumberValue(value);
                    if (value !== "" && Number.isFinite(Number(value))) {
                        control.setValue(Number(value));
                        setRangeValue(control.value);
                    }
                },
                onBlur: () => setNumberValue(String(control.value)),
            })
        ),
        createElement("input", {
            type: "range",
            min: control.min,
            max: control.max,
            step: control.step ?? "any",
            value: rangeValue,
            "aria-label": `${label ?? "Value"} slider`,
            style: {
                background: `linear-gradient(90deg, #8a8a92 0%, #8a8a92 ${progress}%, #0f0f11 ${progress}%, #0f0f11 100%)`,
            },
            onPointerDown: (event: ReactPointerEvent<HTMLInputElement>) => event.stopPropagation(),
            onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
                updateFromSlider(Number(event.currentTarget.value)),
        })
    );
}

function NumericControlView({
    control,
    label,
}: {
    control: ClassicPreset.InputControl<"number", number>;
    label: string | undefined;
}) {
    const [value, setValue] = useState(String(control.value ?? ""));

    useEffect(() => {
        setValue(String(control.value ?? ""));
    }, [control.value]);

    return createElement(
        "div",
        { className: "rete-parameter-control" },
        createElement("span", { className: "rete-parameter-label" }, label),
        createElement("input", {
            type: "number",
            className: "rete-number-input",
            value,
            readOnly: control.readonly,
            "aria-label": label ?? "Value",
            onPointerDown: (event: ReactPointerEvent<HTMLInputElement>) => event.stopPropagation(),
            onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
                const nextValue = event.currentTarget.value;
                setValue(nextValue);
                if (nextValue !== "" && Number.isFinite(Number(nextValue))) {
                    control.setValue(Number(nextValue));
                }
            },
            onKeyDown: event => {
                if (event.key !== "Enter") return;
                event.preventDefault();
                event.stopPropagation();
                event.currentTarget.blur();
            },
            onBlur: () => setValue(String(control.value ?? "")),
        })
    );
}

function isNumericInputControl(
    control: ClassicPreset.Control
): control is ClassicPreset.InputControl<"number", number> {
    return control instanceof ClassicPreset.InputControl && control.type === "number";
}

// editor ---------
    type Schemes = GetSchemes<
    // ClassicPreset.Node, 
    graphEditNode, ClassicPreset.Connection<graphEditNode, graphEditNode>
    >;

export async function createEditor(container: HTMLElement, onGraphChange: (g: Graph) => void | Promise<unknown>) {
    const editor = new NodeEditor<Schemes>();
    // extra area ---------------
    type AreaExtra = ReactArea2D<Schemes> | ContextMenuExtra;

    const area = new AreaPlugin<Schemes, AreaExtra>(container);
    // enables the inclusion of custom viewable elements
    const render = new ReactPlugin<Schemes, AreaExtra>({ createRoot });

    render.addPreset(Presets.classic.setup({
        socketPositionWatcher: getDOMSocketPosition<Schemes, AreaExtra>({
            offset: position => position,
        }),
        customize: {
            node: ({ payload }) => ({ data, emit }) => createElement(
                "div",
                {
                    className: "rete-node-with-preview",
                    "data-selected": data.selected ? "true" : "false",
                    "data-node-id": payload.id,
                },
                createElement(
                    "div",
                    {
                        className: "rete-node-cpu-label",
                        title: "CPU node evaluation",
                    },
                    graphEditNode.getCpuTime(Number(payload.id))
                ),
                payload.typeId === NodeType.Output
                    ? createElement(
                        "div",
                        {
                            className: "rete-node-total-label",
                            title: "Total texture performance",
                        },
                        graphEditNode.getTotalTextureTime()
                    )
                    : null,
                createElement(
                    Presets.classic.Node,
                    { data, emit }
                ),
                createElement(NodePreview, {
                    nodeId: Number(payload.id),
                    showToggle: true,
                })
            ),
            control: ({ payload }) => {
                const label = getControlLabel(payload);

                // sim
                if (payload instanceof SimControl) {
                    return ({ data }) => createElement(
                        "div",
                        { className: "rete-parameter-control rete-sim-controls" }, 
                        // reset button 
                        createElement("button", {
                            type: "button",
                            className: "rete-sim-button",
                            onPointerDown: event => event.stopPropagation(),
                            onClick: event => {
                                event.stopPropagation();
                                graphEditNode.onSimCommand(data.nodeId, "reset");
                            },
                        }, "Reset"), 
                        // toggle button
                        createElement("button", {
                            type: "button",
                            className: "rete-sim-button",
                            "data-state": data.paused ? "paused" : "running",
                            onPointerDown: event => event.stopPropagation(),
                            onClick: event => {
                                event.stopPropagation();
                                data.paused = graphEditNode.onSimCommand(data.nodeId, "toggle");
                                event.currentTarget.textContent = data.paused ? "Play" : "Stop";
                                event.currentTarget.dataset.state = data.paused ? "paused" : "running";
                            },
                        }, data.paused ? "Play" : "Stop")
                    );
                }
                if (payload instanceof ToggleControl) {
                    return ({ data }) => createElement(
                        "div",
                        { className: "rete-parameter-control" },
                        createElement("span", { className: "rete-parameter-label" }, label),
                        createElement("button", {
                            type: "button",
                            className: "rete-toggle-control",
                            "aria-pressed": data.value,
                            onPointerDown: event => event.stopPropagation(),
                            onClick: event => {
                                event.stopPropagation();
                                data.toggle();
                                event.currentTarget.textContent = data.value ? "cos" : "sin";
                                event.currentTarget.setAttribute("aria-pressed", String(data.value));
                            },
                        }, data.value ? "cos" : "sin")
                    );
                }
                if (payload instanceof ColorPickerControl) {
                    return () => createElement(
                        "div",
                        { className: "rete-parameter-control" },
                        createElement("span", { className: "rete-parameter-label" }, label),
                        createElement(ColorPickerView, { control: payload, label })
                    );
                }
                if (payload instanceof SliderControl) {
                    return () => createElement(
                        "div",
                        { className: "rete-parameter-control" },
                        createElement(SliderControlView, { control: payload, label })
                    );
                }
                if (isNumericInputControl(payload)) {
                    const control = payload;
                    return () => createElement(NumericControlView, { control, label });
                }
                if (!label || !(payload instanceof ClassicPreset.InputControl)) return null;

                return ({ data }) => createElement(
                    "div",
                    { className: "rete-parameter-control" },
                    createElement("span", { className: "rete-parameter-label" }, label),
                    createElement(Presets.classic.Control, { data })
                );
            },
        },
    }));

    editor.use(area);

    // grid background inside the transformed content layer, so it pans and zooms with the nodes
    const grid = document.createElement("div");
    grid.className = "graph-grid";
    area.area.content.add(grid);

    // flag wires attached to a selected node so CSS can draw them in the accent colour
    let wireSyncQueued = false;
    const syncActiveWires = () => {
        wireSyncQueued = false;
        const selected = new Set(editor.getNodes().filter(node => node.selected).map(node => node.id));
        for (const connection of editor.getConnections()) {
            const view = area.connectionViews.get(connection.id);
            if (!view) continue;
            const active = selected.has(connection.source) || selected.has(connection.target);
            view.element.dataset.active = active ? "true" : "false";
        }
    };
    area.addPipe(context => {
        // selection changes re-render the node; new wires render too
        if (context.type === "rendered" && !wireSyncQueued) {
            wireSyncQueued = true;
            requestAnimationFrame(syncActiveWires);
        }
        return context;
    });
    area.use(render);

    // connection feature --------
    const connection = new ConnectionPlugin<Schemes, AreaExtra>();
    connection.addPreset(ConnectionPresets.classic.setup())
    area.use(connection);

    // context menu ---------
    type NodeMenuItem = [string, () => graphEditNode];
    type NodeMenuCategory = [string, NodeMenuItem[]];
    const nodeMenuItem = (type: NodeType): NodeMenuItem => [
        nodeDefinitions[type].name,
        () => new graphEditNode(type)
    ];
    const nodesList: NodeMenuCategory[] = [
        ["Generators", [
            nodeMenuItem(NodeType.Time),
            nodeMenuItem(NodeType.Color),
            nodeMenuItem(NodeType.Constant),
            nodeMenuItem(NodeType.Gradient),
            nodeMenuItem(NodeType.PerlinNoise),
            nodeMenuItem(NodeType.WorleyNoise),
            nodeMenuItem(NodeType.FbmNoise),
        ]],
        ["Math", [
            nodeMenuItem(NodeType.Add),
            nodeMenuItem(NodeType.Subtract),
            nodeMenuItem(NodeType.OneMinus),
            nodeMenuItem(NodeType.Clamp),
            nodeMenuItem(NodeType.Multiply),
            nodeMenuItem(NodeType.Multiply3),
            nodeMenuItem(NodeType.Power),
            nodeMenuItem(NodeType.Step),
            nodeMenuItem(NodeType.SinCos),
            nodeMenuItem(NodeType.DotProduct),
            nodeMenuItem(NodeType.Invert),
            nodeMenuItem(NodeType.Blend),
            nodeMenuItem(NodeType.GradientMap),

        ]],
        ["Vectors", [
            nodeMenuItem(NodeType.CombineVec2),
            nodeMenuItem(NodeType.CombineVec3),
            nodeMenuItem(NodeType.CombineVec4),
            nodeMenuItem(NodeType.SplitVec4),
        ]],
        ["UV", [
            nodeMenuItem(NodeType.UVTransform),
        ]],
        ["Simulation", [
            nodeMenuItem(NodeType.CellAutomata),
            nodeMenuItem(NodeType.CyclicCA),
            nodeMenuItem(NodeType.ReactionDiffusion),
        ]],
    ];

    const contextMenu = new ContextMenuPlugin<Schemes>({
        items: ContextMenuPresets.classic.setup(nodesList)
    });
    area.use(contextMenu);
    render.addPreset({
        render: context => {
            if (context.data.type !== "contextmenu") return null;
            return createElement(SearchableContextMenu, {
                items: context.data.items,
                onHide: context.data.onHide,
                searchBar: context.data.searchBar,
            });
        },
    });

    // notifiers --------
    // edits with nodes/connections
    let importingGraph = false;
    editor.addPipe(ctx => {
        if (!importingGraph && ["nodecreated", "noderemoved", "connectioncreated", "connectionremoved"].includes(ctx.type)) {
            console.log(ctx.type); // todo
            onGraphChange(Rete2Graph(editor));
            
        }
        return ctx;
    });
    // edits on params 
    graphEditNode.onChange = node => {
        console.log(node.label, node.params);
        onGraphChange(Rete2Graph(editor));
    }


    
    // temp starter nodes 
    const color  = new graphEditNode(NodeType.Color);
    const invert = new graphEditNode(NodeType.Invert);
    const output = new graphEditNode(NodeType.Output);
    await editor.addNode(color);
    await editor.addNode(invert);
    await editor.addNode(output);
    await area.translate(color.id, { x: 0, y: 0 });
    await area.translate(invert.id, { x: 300, y: 0 });
    await area.translate(output.id, { x: 600, y: 0 });

    await editor.addConnection(new ClassicPreset.Connection(color, "out", invert, "in"));
    await editor.addConnection(new ClassicPreset.Connection(invert, "out", output, "albedo"));

    

    // usability stuff?
    AreaExtensions.selectableNodes(area, AreaExtensions.selector(), { accumulating: AreaExtensions.accumulateOnCtrl() });
    AreaExtensions.simpleNodesOrder(area);
    AreaExtensions.zoomAt(area, editor.getNodes()); 

    document.addEventListener("keydown", event => {
        if (event.key !== "Delete" && event.key !== "Backspace") return;
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        if (event.target instanceof Element && event.target.closest(
            "input, textarea, select, button, [contenteditable='true']"
        )) return;

        const selectedNodes = editor.getNodes().filter(node => node.selected);
        if (selectedNodes.length === 0) return;

        event.preventDefault();
        void (async () => {
            const selectedIds = new Set(selectedNodes.map(node => node.id));
            const connectionsToRemove = editor.getConnections().filter(connection =>
                selectedIds.has(connection.source) || selectedIds.has(connection.target)
            );

            for (const connection of connectionsToRemove) {
                if (!await editor.removeConnection(connection.id)) {
                    throw new Error(`Failed to remove connection ${connection.id}`);
                }
            }
            for (const node of selectedNodes) {
                if (!await editor.removeNode(node.id)) {
                    throw new Error(`Failed to remove node ${node.id}`);
                }
            }
        })().catch(error => {
            console.error("Failed to delete selected nodes:", error);
        });
    });

    const exportButton = document.getElementById("exportGlyfButton") as HTMLButtonElement;
    const importButton = document.getElementById("importGlyfButton") as HTMLButtonElement;
    const importInput = document.getElementById("importGlyfInput") as HTMLInputElement;
    const exportStatus = document.getElementById("exportStatus")!;
    let exportToastTimeout: number | undefined;
    const showToast = (message: string, isError = false) => {
        window.clearTimeout(exportToastTimeout);
        exportStatus.textContent = message;
        exportStatus.classList.toggle("error", isError);
        exportStatus.classList.add("visible");
        exportToastTimeout = window.setTimeout(() => {
            exportStatus.classList.remove("visible");
        }, 2500);
    };

    importButton.addEventListener("click", () => importInput.click());
    importInput.addEventListener("change", async () => {
        const file = importInput.files?.[0];
        if (!file) return;

        try {
            const graph = parseGlyf(await file.arrayBuffer(), true);
            const importedNodes = new Map<number, graphEditNode>();

            for (const graphNode of graph.nodes) {
                if (importedNodes.has(graphNode.id)) {
                    throw new Error(`Duplicate node ID: ${graphNode.id}`);
                }
                importedNodes.set(
                    graphNode.id,
                    new graphEditNode(graphNode.typeId, graphNode.id, graphNode.parameters)
                );
            }

            const importedConnections: ClassicPreset.Connection<graphEditNode, graphEditNode>[] = [];
            for (const graphNode of graph.nodes) {
                const target = importedNodes.get(graphNode.id)!;
                const targetDefinition = nodeDefinitions[graphNode.typeId];
                for (const connection of graphNode.connections) {
                    const source = importedNodes.get(connection.upstreamNodeId);
                    const sourceDefinition = source && nodeDefinitions[source.typeId];
                    const input = targetDefinition.parameters[connection.inputSocket];
                    const output = sourceDefinition?.outputs[connection.upstreamSocket];

                    if (!source || !input || !output) {
                        throw new Error(`Invalid connection in node ${graphNode.id}`);
                    }
                    importedConnections.push(
                        new ClassicPreset.Connection(source, output.name, target, input.name)
                    );
                }
            }

            importingGraph = true;
            await editor.clear();
            for (const node of importedNodes.values()) {
                await editor.addNode(node);
            }
            for (const connection of importedConnections) {
                await editor.addConnection(connection);
            }

            if (graph.editorInfo?.nodePositions.size) {
                for (const [id, position] of graph.editorInfo.nodePositions) {
                    if (importedNodes.has(id)) {
                        await area.translate(String(id), { x: position[0], y: position[1] });
                    }
                }
            } else {
                AreaExtensions.zoomAt(area, editor.getNodes());
            }
            importingGraph = false;

            const graphUpdated = await onGraphChange(Rete2Graph(editor));
            if (graphUpdated === false) {
                throw new Error("The imported graph could not be rendered.");
            }
            showToast(`Loaded ${file.name}`);
        } catch (error) {
            importingGraph = false;
            console.error("Failed to import GLYF graph:", error);
            showToast("Import failed; see console", true);
        } finally {
            importInput.value = "";
        }
    });

    exportButton.addEventListener("click", () => {
        try {
            const graph = Rete2Graph(editor);
            const graphEditorInfo = {
                nodePositions: new Map(
                    [...area.nodeViews].map(([id, view]) => [
                        Number(id),
                        [view.position.x, view.position.y] as [number, number],
                    ])
                ),
            };
            const bytes = serializeGlyf(graph, graphEditorInfo);
            const blob = new Blob([bytes], { type: "application/octet-stream" });
            const url = URL.createObjectURL(blob);
            const link = document.createElement("a");
            link.href = url;
            const filename = "texture.glyf";
            link.download = filename;
            link.click();
            URL.revokeObjectURL(url);
            showToast(`Downloaded ${filename}`);
        } catch (error) {
            console.error("Failed to export GLYF graph:", error);
            showToast("Export failed; see console", true);
        }
    });
    
    onGraphChange(Rete2Graph(editor));
    return editor;
}
