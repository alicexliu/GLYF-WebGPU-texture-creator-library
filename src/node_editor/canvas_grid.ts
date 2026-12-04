import type { AreaPlugin } from "rete-area-plugin";

// Dual-scale engineering grid behind the node graph.
//
// The SVG sits in the (untransformed) editor container and is redrawn from Rete's
// area transform {x, y, k} on every pan/zoom. Because it is vector and rasterised at
// screen resolution, it stays crisp at fractional zoom levels — unlike scaling a huge
// CSS-gradient bitmap inside the transformed content layer.

const MINOR = 24;              // graph units between dots
const MAJOR = MINOR * 5;       // a line through every 5th dot row/column
const DOT_RADIUS = 1.5;        // screen px at k = 1
const DOT_COLOR = "#2a2a32";
const LINE_COLOR = "#1e1e24";
const SVG_NS = "http://www.w3.org/2000/svg";

let nextGridId = 0;

const svg = <K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>) => {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, String(value));
    return el;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function attachCanvasGrid(area: AreaPlugin<any, any>, container: HTMLElement): void {
    const id = `glyf-grid-${nextGridId++}`;

    const root = svg("svg", { class: "graph-grid", "aria-hidden": "true" });
    const defs = svg("defs", {});

    // Minor pattern: one dot centred in each 24×24 tile, so no dot is ever cut by a tile edge.
    const minor = svg("pattern", { id: `${id}-minor`, width: MINOR, height: MINOR, patternUnits: "userSpaceOnUse" });
    const dot = svg("circle", { cx: MINOR / 2, cy: MINOR / 2, r: DOT_RADIUS, fill: DOT_COLOR });
    minor.append(dot);

    // Major pattern: 1px lines through the centre of the first dot row/column of each 120×120 tile,
    // i.e. exactly through every 5th dot. Stroke width is set to 1/k in update() so the line is
    // always one screen pixel (vector-effect isn't reliably honoured inside patterns).
    const major = svg("pattern", { id: `${id}-major`, width: MAJOR, height: MAJOR, patternUnits: "userSpaceOnUse" });
    const lines = svg("path", {
        d: `M ${MINOR / 2} 0 V ${MAJOR} M 0 ${MINOR / 2} H ${MAJOR}`,
        stroke: LINE_COLOR,
        "stroke-width": 1,
        "shape-rendering": "crispEdges",
        fill: "none",
    });
    major.append(lines);

    defs.append(minor, major);
    const lineLayer = svg("rect", { width: "100%", height: "100%", fill: `url(#${id}-major)` });
    const dotLayer = svg("rect", { width: "100%", height: "100%", fill: `url(#${id}-minor)` });
    root.append(defs, lineLayer, dotLayer);

    // first child of the container, so Rete's (transformed) content holder paints above it
    container.prepend(root);
    area.area.content.holder.style.position = "relative";

    let queued = false;
    const update = () => {
        queued = false;
        const { x, y, k } = area.area.transform;

        // patterns live in graph space; patternTransform maps them to the screen like Rete's holder
        const transform = `translate(${x} ${y}) scale(${k})`;
        minor.setAttribute("patternTransform", transform);
        major.setAttribute("patternTransform", transform);

        // dots: keep them between 1 and 2 screen px in radius so they stay round and visible
        const screenRadius = Math.min(2, Math.max(1, DOT_RADIUS * k));
        dot.setAttribute("r", String(screenRadius / k));
        lines.setAttribute("stroke-width", String(1 / k));

        // fade the minor dots out below 50% zoom (fully gone at 25%) so the canvas doesn't turn to noise
        const dotOpacity = Math.min(1, Math.max(0, (k - 0.25) / 0.25));
        dotLayer.setAttribute("opacity", dotOpacity.toFixed(3));
        dotLayer.style.display = dotOpacity === 0 ? "none" : "";

        // at extreme zoom-out the major lines themselves get dense: fade them once they're
        // closer than 32px apart on screen (gone at 16px)
        const majorSpacing = MAJOR * k;
        const lineOpacity = Math.min(1, Math.max(0, (majorSpacing - 16) / 16));
        lineLayer.setAttribute("opacity", lineOpacity.toFixed(3));
        lineLayer.style.display = lineOpacity === 0 ? "none" : "";
    };
    const schedule = () => {
        if (queued) return;
        queued = true;
        requestAnimationFrame(update);
    };

    area.addPipe(context => {
        if (context.type === "translated" || context.type === "zoomed") schedule();
        return context;
    });
    update();
}
