// Resizable colour picker used by colour parameters (Color node, Gradient start/end).
//
// Replaces the browser's native <input type="color">, whose popup has a fixed,
// small size and only 8-bit (1/255) precision. This picker works in floats
// end to end: the node keeps getting 0–1 floats, and the channel fields show
// three decimals.
//
// Fine control:
//   - Hold Shift while dragging the square or the strips to move at 1/10 speed.
//   - Drag a channel label (R, G, B, A) left/right to scrub it; Shift = finer.
//   - Arrow keys step 0.01 (Shift: 0.001) in the fields, square and strips.
//   - Drag the bottom-right corner to enlarge the window; the size is remembered.

import { createElement, useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import type {
    KeyboardEvent as ReactKeyboardEvent,
    PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";

export type RGBA = [number, number, number, number];

export interface ColorControlLike {
    value: number[];
    setRGBA(value: number[]): void;
}

interface HSVA { h: number; s: number; v: number; a: number; }
interface Size { w: number; h: number; }

const SIZE_KEY = "glyf.colorPicker.size";
const DEFAULT_SIZE: Size = { w: 300, h: 400 };
const MIN_SIZE: Size = { w: 248, h: 340 };
const MAX_SIZE: Size = { w: 760, h: 900 };
const VIEWPORT_MARGIN = 8;
const FINE = 0.1;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const clamp01 = (value: number) => clamp(value, 0, 1);

// ---------------------------------------------------------------------------
// Colour conversion
// ---------------------------------------------------------------------------

export function toRGBA(value: number[]): RGBA {
    return [
        clamp01(value[0] ?? 0),
        clamp01(value[1] ?? 0),
        clamp01(value[2] ?? 0),
        clamp01(value[3] ?? 1),
    ];
}

export function rgbToHsv(r: number, g: number, b: number): [number, number, number] {
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = max - min;
    let h = 0;
    if (d > 0) {
        if (max === r) h = ((g - b) / d) % 6;
        else if (max === g) h = (b - r) / d + 2;
        else h = (r - g) / d + 4;
        h /= 6;
        if (h < 0) h += 1;
    }
    return [h, max === 0 ? 0 : d / max, max];
}

export function hsvToRgb(h: number, s: number, v: number): [number, number, number] {
    const f = (n: number) => {
        const k = (n + h * 6) % 6;
        return v - v * s * Math.max(0, Math.min(k, 4 - k, 1));
    };
    return [f(5), f(3), f(1)];
}

export function rgbaToHex(color: number[]) {
    return "#" + color.slice(0, 3)
        .map(channel => Math.round(clamp01(channel) * 255).toString(16).padStart(2, "0"))
        .join("")
        .toUpperCase();
}

function parseHex(text: string): [number, number, number] | null {
    const match = /^#?([0-9a-f]{6})$/i.exec(text.trim());
    if (!match) return null;
    const hex = match[1];
    return [0, 2, 4].map(i => Number.parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number];
}

function cssColor(color: number[], withAlpha = true) {
    const [r, g, b] = color.slice(0, 3).map(channel => Math.round(clamp01(channel) * 255));
    return withAlpha ? `rgba(${r}, ${g}, ${b}, ${clamp01(color[3] ?? 1)})` : `rgb(${r}, ${g}, ${b})`;
}

function hsvaToRgba({ h, s, v, a }: HSVA): RGBA {
    const [r, g, b] = hsvToRgb(h, s, v);
    return [r, g, b, a];
}

// Convert RGB to HSV but keep the previous hue/saturation where they are
// undefined (greys and black), so the hue strip doesn't jump back to red.
function rgbaToHsva(color: RGBA, previous?: HSVA): HSVA {
    const [h, s, v] = rgbToHsv(color[0], color[1], color[2]);
    return {
        h: s === 0 && previous ? previous.h : h,
        s: v === 0 && previous ? previous.s : s,
        v,
        a: color[3],
    };
}

// ---------------------------------------------------------------------------
// Persisted window size
// ---------------------------------------------------------------------------

function clampSize(size: Size): Size {
    const maxW = Math.max(MIN_SIZE.w, Math.min(MAX_SIZE.w, window.innerWidth - VIEWPORT_MARGIN * 2));
    const maxH = Math.max(MIN_SIZE.h, Math.min(MAX_SIZE.h, window.innerHeight - VIEWPORT_MARGIN * 2));
    return { w: clamp(size.w, MIN_SIZE.w, maxW), h: clamp(size.h, MIN_SIZE.h, maxH) };
}

function loadSize(): Size {
    try {
        const stored = JSON.parse(window.localStorage.getItem(SIZE_KEY) ?? "null");
        if (stored && Number.isFinite(stored.w) && Number.isFinite(stored.h)) return clampSize(stored);
    } catch {
        // storage unavailable or corrupt: fall back to the default
    }
    return clampSize(DEFAULT_SIZE);
}

function saveSize(size: Size) {
    try {
        window.localStorage.setItem(SIZE_KEY, JSON.stringify(size));
    } catch {
        // ignore
    }
}

function clampPosition(x: number, y: number, size: Size) {
    return {
        x: clamp(x, VIEWPORT_MARGIN, Math.max(VIEWPORT_MARGIN, window.innerWidth - size.w - VIEWPORT_MARGIN)),
        y: clamp(y, VIEWPORT_MARGIN, Math.max(VIEWPORT_MARGIN, window.innerHeight - size.h - VIEWPORT_MARGIN)),
    };
}

function initialPosition(anchor: DOMRect, size: Size) {
    let x = anchor.right + 8;
    if (x + size.w > window.innerWidth - VIEWPORT_MARGIN) x = anchor.left - size.w - 8;
    return clampPosition(x, anchor.top - 36, size);
}

// ---------------------------------------------------------------------------
// Pointer helpers
// ---------------------------------------------------------------------------

// Drag inside a rectangle and report the pointer as fractions (0–1) of it.
// Without Shift the value jumps to the pointer; with Shift it moves relative
// to where it was, at 1/10 speed.
function useAreaDrag(get: () => [number, number], set: (x: number, y: number) => void) {
    const last = useRef<{ x: number; y: number } | null>(null);

    const absolute = (event: ReactPointerEvent<HTMLElement>) => {
        const rect = event.currentTarget.getBoundingClientRect();
        set(
            clamp01((event.clientX - rect.left) / rect.width),
            clamp01((event.clientY - rect.top) / rect.height),
        );
    };

    const end = (event: ReactPointerEvent<HTMLElement>) => {
        last.current = null;
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
        }
    };

    return {
        onPointerDown(event: ReactPointerEvent<HTMLElement>) {
            if (event.button !== 0) return;
            event.preventDefault();
            event.stopPropagation();
            event.currentTarget.setPointerCapture(event.pointerId);
            event.currentTarget.focus({ preventScroll: true });
            last.current = { x: event.clientX, y: event.clientY };
            if (!event.shiftKey) absolute(event);
        },
        onPointerMove(event: ReactPointerEvent<HTMLElement>) {
            if (!last.current) return;
            if (event.shiftKey) {
                const rect = event.currentTarget.getBoundingClientRect();
                const [fx, fy] = get();
                set(
                    clamp01(fx + (event.clientX - last.current.x) / rect.width * FINE),
                    clamp01(fy + (event.clientY - last.current.y) / rect.height * FINE),
                );
            } else {
                absolute(event);
            }
            last.current = { x: event.clientX, y: event.clientY };
        },
        onPointerUp: end,
        onPointerCancel: end,
    };
}

function arrowStep(event: ReactKeyboardEvent) {
    return event.shiftKey ? 0.001 : 0.01;
}

// ---------------------------------------------------------------------------
// Channel field: number input with a scrubbable label
// ---------------------------------------------------------------------------

function ChannelField({ name, value, onChange }: {
    name: string;
    value: number;
    onChange: (value: number) => void;
}) {
    const [text, setText] = useState<string | null>(null);
    const scrub = useRef<{ x: number; value: number } | null>(null);

    const commitText = () => {
        if (text === null) return;
        const parsed = Number.parseFloat(text);
        if (Number.isFinite(parsed)) onChange(clamp01(parsed));
        setText(null);
    };

    const endScrub = (event: ReactPointerEvent<HTMLElement>) => {
        scrub.current = null;
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
        }
    };

    return createElement(
        "label",
        { className: "cp-field" },
        createElement("span", {
            className: "cp-field-name",
            title: `Drag to adjust ${name} (Shift for finer steps)`,
            onPointerDown: (event: ReactPointerEvent<HTMLElement>) => {
                if (event.button !== 0) return;
                event.preventDefault();
                event.stopPropagation();
                event.currentTarget.setPointerCapture(event.pointerId);
                scrub.current = { x: event.clientX, value };
            },
            onPointerMove: (event: ReactPointerEvent<HTMLElement>) => {
                if (!scrub.current) return;
                const dx = event.clientX - scrub.current.x;
                const next = clamp01(scrub.current.value + dx * (event.shiftKey ? 0.0005 : 0.005));
                scrub.current = { x: event.clientX, value: next };
                setText(null);
                onChange(next);
            },
            onPointerUp: endScrub,
            onPointerCancel: endScrub,
        }, name),
        createElement("input", {
            type: "text",
            inputMode: "decimal",
            className: "cp-field-input",
            spellCheck: false,
            value: text ?? value.toFixed(3),
            "aria-label": `${name} channel, 0 to 1`,
            onFocus: (event: React.FocusEvent<HTMLInputElement>) => {
                setText(value.toFixed(3));
                event.currentTarget.select();
            },
            onChange: (event: React.ChangeEvent<HTMLInputElement>) => setText(event.currentTarget.value),
            onBlur: commitText,
            onKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => {
                if (event.key === "Enter") {
                    event.preventDefault();
                    commitText();
                    event.currentTarget.blur();
                } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                    event.preventDefault();
                    const base = Number.parseFloat(text ?? "");
                    const current = Number.isFinite(base) ? base : value;
                    const next = clamp01(current + (event.key === "ArrowUp" ? 1 : -1) * arrowStep(event));
                    setText(next.toFixed(3));
                    onChange(next);
                }
            },
        })
    );
}

// ---------------------------------------------------------------------------
// Popover window
// ---------------------------------------------------------------------------

interface EyeDropperResult { sRGBHex: string; }
type EyeDropperCtor = new () => { open(): Promise<EyeDropperResult> };

function ColorPickerPopover({ initial, label, anchor, onChange, onClose }: {
    initial: RGBA;
    label: string | undefined;
    anchor: HTMLElement;
    onChange: (color: RGBA) => void;
    onClose: () => void;
}) {
    const original = useRef(initial).current;
    const current = useRef<HSVA>(rgbaToHsva(initial));
    const [, rerender] = useReducer((n: number) => n + 1, 0);
    const [size, setSize] = useState<Size>(loadSize);
    const [position, setPosition] = useState(() => initialPosition(anchor.getBoundingClientRect(), size));
    const [hexText, setHexText] = useState<string | null>(null);
    const rootRef = useRef<HTMLDivElement>(null);

    // Send at most one update per animation frame to the graph; flush on close.
    const onChangeRef = useRef(onChange);
    onChangeRef.current = onChange;
    const pending = useRef<RGBA | null>(null);
    const frame = useRef(0);
    const flush = () => {
        if (frame.current) cancelAnimationFrame(frame.current);
        frame.current = 0;
        if (pending.current) onChangeRef.current(pending.current);
        pending.current = null;
    };
    const emit = (color: RGBA) => {
        pending.current = color;
        if (!frame.current) frame.current = requestAnimationFrame(flush);
    };
    useEffect(() => flush, []);

    const setHSVA = (next: HSVA) => {
        current.current = next;
        rerender();
        emit(hsvaToRgba(next));
    };
    const setRGBA = (color: RGBA) => setHSVA(rgbaToHsva(color, current.current));

    const hsva = current.current;
    const rgba = hsvaToRgba(hsva);

    // Focus the window so keyboard shortcuts work immediately.
    useLayoutEffect(() => {
        rootRef.current?.focus({ preventScroll: true });
    }, []);

    // Close on a click outside the window (the swatch toggles itself).
    useEffect(() => {
        const onPointerDown = (event: PointerEvent) => {
            const target = event.target as Node | null;
            if (!target) return;
            if (rootRef.current?.contains(target) || anchor.contains(target)) return;
            onClose();
        };
        document.addEventListener("pointerdown", onPointerDown, true);
        return () => document.removeEventListener("pointerdown", onPointerDown, true);
    }, [anchor, onClose]);

    // Keep the window on screen when the browser window shrinks.
    useEffect(() => {
        const onResize = () => {
            setSize(prev => {
                const next = clampSize(prev);
                setPosition(pos => clampPosition(pos.x, pos.y, next));
                return next;
            });
        };
        window.addEventListener("resize", onResize);
        return () => window.removeEventListener("resize", onResize);
    }, []);

    const revertAndClose = () => {
        pending.current = null;
        onChangeRef.current(original);
        onClose();
    };

    // --- drags ---------------------------------------------------------------

    const svDrag = useAreaDrag(
        () => [current.current.s, 1 - current.current.v],
        (x, y) => setHSVA({ ...current.current, s: x, v: 1 - y }),
    );
    const hueDrag = useAreaDrag(
        () => [0, current.current.h],
        (_x, y) => setHSVA({ ...current.current, h: Math.min(y, 0.999999) }),
    );
    const alphaDrag = useAreaDrag(
        () => [0, 1 - current.current.a],
        (_x, y) => setHSVA({ ...current.current, a: 1 - y }),
    );

    const move = useRef<{ x: number; y: number; px: number; py: number } | null>(null);
    const resize = useRef<{ x: number; y: number; w: number; h: number } | null>(null);
    const release = (event: ReactPointerEvent<HTMLElement>) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
        }
    };

    // --- keyboard ------------------------------------------------------------

    const svKeys = (event: ReactKeyboardEvent) => {
        const step = arrowStep(event);
        const { s, v } = current.current;
        const moves: Record<string, [number, number]> = {
            ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, step], ArrowDown: [0, -step],
        };
        const delta = moves[event.key];
        if (!delta) return;
        event.preventDefault();
        setHSVA({ ...current.current, s: clamp01(s + delta[0]), v: clamp01(v + delta[1]) });
    };
    const stripKeys = (key: "h" | "a", direction: 1 | -1) => (event: ReactKeyboardEvent) => {
        const sign = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
        if (!sign) return;
        event.preventDefault();
        const next = current.current[key] + sign * direction * arrowStep(event);
        setHSVA({ ...current.current, [key]: key === "h" ? clamp(next, 0, 0.999999) : clamp01(next) });
    };

    // --- eyedropper (Chromium only) -------------------------------------------

    const EyeDropper = (window as unknown as { EyeDropper?: EyeDropperCtor }).EyeDropper;
    const pickFromScreen = () => {
        if (!EyeDropper) return;
        new EyeDropper().open()
            .then(result => {
                const rgb = parseHex(result.sRGBHex);
                if (rgb) setRGBA([rgb[0], rgb[1], rgb[2], current.current.a]);
            })
            .catch(() => { /* cancelled */ });
    };

    // --- render --------------------------------------------------------------

    const hueColor = cssColor(hsvToRgb(hsva.h, 1, 1), false);
    const opaque = cssColor(rgba, false);
    const channelNames = ["R", "G", "B", "A"] as const;

    return createElement(
        "div",
        {
            ref: rootRef,
            className: "cp-popover",
            role: "dialog",
            "aria-label": `${label ?? "Color"} picker`,
            tabIndex: -1,
            style: { left: position.x, top: position.y, width: size.w, height: size.h },
            onPointerDown: (event: ReactPointerEvent) => event.stopPropagation(),
            onWheel: (event: React.WheelEvent) => event.stopPropagation(),
            onKeyDown: (event: ReactKeyboardEvent) => {
                if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    revertAndClose();
                } else if (event.key === "Enter" && event.target === rootRef.current) {
                    event.preventDefault();
                    onClose();
                }
            },
        },

        // header: title, eyedropper, close — drag to move
        createElement(
            "div",
            {
                className: "cp-header",
                onPointerDown: (event: ReactPointerEvent<HTMLElement>) => {
                    if (event.button !== 0 || (event.target as HTMLElement).closest("button")) return;
                    event.preventDefault();
                    event.currentTarget.setPointerCapture(event.pointerId);
                    move.current = { x: event.clientX, y: event.clientY, px: position.x, py: position.y };
                },
                onPointerMove: (event: ReactPointerEvent<HTMLElement>) => {
                    const m = move.current;
                    if (!m) return;
                    setPosition(clampPosition(m.px + event.clientX - m.x, m.py + event.clientY - m.y, size));
                },
                onPointerUp: (event: ReactPointerEvent<HTMLElement>) => { move.current = null; release(event); },
                onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => { move.current = null; release(event); },
            },
            createElement("span", { className: "cp-title" }, label ?? "Color"),
            EyeDropper
                ? createElement("button", {
                    type: "button",
                    className: "cp-icon-button",
                    title: "Pick a colour from the screen",
                    "aria-label": "Pick a colour from the screen",
                    onClick: pickFromScreen,
                }, createElement("svg", { viewBox: "0 0 16 16", width: 14, height: 14, "aria-hidden": true },
                    createElement("path", {
                        d: "M10.5 2.5l3 3-1.5 1.5-.75-.75L6 11.5 3.5 12.5 4.5 10l5.25-5.25L9 4z",
                        fill: "none", stroke: "currentColor", strokeWidth: 1.2, strokeLinejoin: "round",
                    })))
                : null,
            createElement("button", {
                type: "button",
                className: "cp-icon-button",
                title: "Close (Enter). Esc reverts.",
                "aria-label": "Close",
                onClick: onClose,
            }, createElement("svg", { viewBox: "0 0 16 16", width: 12, height: 12, "aria-hidden": true },
                createElement("path", { d: "M4 4l8 8M12 4l-8 8", stroke: "currentColor", strokeWidth: 1.4 }))),
        ),

        // main: saturation/value square + hue strip + alpha strip
        createElement(
            "div",
            { className: "cp-main" },
            createElement(
                "div",
                {
                    className: "cp-sv",
                    tabIndex: 0,
                    role: "slider",
                    "aria-label": "Saturation and brightness",
                    "aria-valuetext": `saturation ${hsva.s.toFixed(3)}, brightness ${hsva.v.toFixed(3)}`,
                    style: { backgroundColor: hueColor },
                    onKeyDown: svKeys,
                    ...svDrag,
                },
                createElement("span", {
                    className: "cp-sv-thumb",
                    style: { left: `${hsva.s * 100}%`, top: `${(1 - hsva.v) * 100}%`, backgroundColor: opaque },
                }),
            ),
            createElement(
                "div",
                {
                    className: "cp-strip cp-hue",
                    tabIndex: 0,
                    role: "slider",
                    "aria-label": "Hue",
                    "aria-orientation": "vertical",
                    "aria-valuemin": 0,
                    "aria-valuemax": 360,
                    "aria-valuenow": Math.round(hsva.h * 360),
                    onKeyDown: stripKeys("h", 1),
                    ...hueDrag,
                },
                createElement("span", { className: "cp-strip-thumb", style: { top: `${hsva.h * 100}%` } }),
            ),
            createElement(
                "div",
                {
                    className: "cp-strip cp-alpha",
                    tabIndex: 0,
                    role: "slider",
                    "aria-label": "Alpha",
                    "aria-orientation": "vertical",
                    "aria-valuemin": 0,
                    "aria-valuemax": 1,
                    "aria-valuenow": Number(hsva.a.toFixed(3)),
                    onKeyDown: stripKeys("a", -1),
                    ...alphaDrag,
                },
                createElement("span", {
                    className: "cp-alpha-fill",
                    style: { background: `linear-gradient(to bottom, ${opaque}, transparent)` },
                }),
                createElement("span", { className: "cp-strip-thumb", style: { top: `${(1 - hsva.a) * 100}%` } }),
            ),
        ),

        // footer: before/after, hex, float channels
        createElement(
            "div",
            { className: "cp-footer" },
            createElement(
                "div",
                { className: "cp-row" },
                createElement(
                    "div",
                    { className: "cp-compare" },
                    createElement("button", {
                        type: "button",
                        className: "cp-compare-half",
                        title: "Original colour (click to revert)",
                        "aria-label": "Revert to original colour",
                        style: { background: cssColor(original) },
                        onClick: () => setRGBA(original),
                    }),
                    createElement("span", { className: "cp-compare-half", style: { background: cssColor(rgba) } }),
                ),
                createElement("input", {
                    type: "text",
                    className: "cp-hex",
                    spellCheck: false,
                    maxLength: 7,
                    "aria-label": "Hex value",
                    value: hexText ?? rgbaToHex(rgba),
                    onFocus: (event: React.FocusEvent<HTMLInputElement>) => {
                        setHexText(rgbaToHex(rgba));
                        event.currentTarget.select();
                    },
                    onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
                        const value = event.currentTarget.value;
                        setHexText(value);
                        const rgb = parseHex(value);
                        if (rgb) setRGBA([rgb[0], rgb[1], rgb[2], current.current.a]);
                    },
                    onBlur: () => setHexText(null),
                    onKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => {
                        if (event.key === "Enter") event.currentTarget.blur();
                    },
                }),
            ),
            createElement(
                "div",
                { className: "cp-fields" },
                channelNames.map((name, i) => createElement(ChannelField, {
                    key: name,
                    name,
                    value: rgba[i],
                    onChange: (value: number) => {
                        const next = [...hsvaToRgba(current.current)] as RGBA;
                        next[i] = value;
                        setRGBA(next);
                    },
                })),
            ),
        ),

        // resize grip
        createElement("div", {
            className: "cp-resize",
            title: "Drag to resize",
            "aria-hidden": true,
            onPointerDown: (event: ReactPointerEvent<HTMLElement>) => {
                if (event.button !== 0) return;
                event.preventDefault();
                event.stopPropagation();
                event.currentTarget.setPointerCapture(event.pointerId);
                resize.current = { x: event.clientX, y: event.clientY, w: size.w, h: size.h };
            },
            onPointerMove: (event: ReactPointerEvent<HTMLElement>) => {
                const r = resize.current;
                if (!r) return;
                const maxW = window.innerWidth - VIEWPORT_MARGIN - position.x;
                const maxH = window.innerHeight - VIEWPORT_MARGIN - position.y;
                setSize({
                    w: clamp(r.w + event.clientX - r.x, MIN_SIZE.w, Math.max(MIN_SIZE.w, Math.min(MAX_SIZE.w, maxW))),
                    h: clamp(r.h + event.clientY - r.y, MIN_SIZE.h, Math.max(MIN_SIZE.h, Math.min(MAX_SIZE.h, maxH))),
                });
            },
            onPointerUp: (event: ReactPointerEvent<HTMLElement>) => {
                resize.current = null;
                release(event);
                saveSize(size);
            },
            onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => {
                resize.current = null;
                release(event);
            },
        }),
    );
}

// ---------------------------------------------------------------------------
// In-node control: swatch (opens the window) + hex field
// ---------------------------------------------------------------------------

export function ColorPickerView({ control, label }: { control: ColorControlLike; label: string | undefined }) {
    const [color, setColor] = useState<RGBA>(() => toRGBA(control.value));
    const [hexText, setHexText] = useState<string | null>(null);
    const [open, setOpen] = useState(false);
    const swatchRef = useRef<HTMLButtonElement>(null);

    const apply = (next: RGBA) => {
        control.setRGBA(next);
        setColor(next);
    };
    const close = useRef(() => setOpen(false)).current;

    return createElement(
        "div",
        { className: "rete-color-inputs" },
        createElement(
            "button",
            {
                ref: swatchRef,
                type: "button",
                className: "rete-color-swatch",
                "aria-label": `Edit ${label ?? "color"}`,
                "aria-haspopup": "dialog",
                "aria-expanded": open,
                "data-open": open || undefined,
                onPointerDown: (event: ReactPointerEvent) => event.stopPropagation(),
                onDoubleClick: (event: React.MouseEvent) => event.stopPropagation(),
                onClick: (event: React.MouseEvent) => {
                    event.stopPropagation();
                    setOpen(value => !value);
                },
            },
            createElement("span", { className: "rete-color-swatch-fill", style: { background: cssColor(color) } }),
        ),
        createElement("input", {
            type: "text",
            className: "rete-color-hex",
            value: hexText ?? rgbaToHex(color),
            placeholder: "#RRGGBB",
            maxLength: 7,
            spellCheck: false,
            "aria-label": `${label ?? "Color"} hex value`,
            onPointerDown: (event: ReactPointerEvent<HTMLInputElement>) => event.stopPropagation(),
            onFocus: () => setHexText(rgbaToHex(color)),
            onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
                const value = event.currentTarget.value;
                setHexText(value);
                const rgb = parseHex(value);
                if (rgb) apply([rgb[0], rgb[1], rgb[2], color[3]]);
            },
            onBlur: () => setHexText(null),
            onKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => {
                if (event.key === "Enter") event.currentTarget.blur();
            },
        }),
        open && swatchRef.current
            ? createPortal(
                createElement(ColorPickerPopover, {
                    initial: color,
                    label,
                    anchor: swatchRef.current,
                    onChange: apply,
                    onClose: close,
                }),
                document.body,
            )
            : null,
    );
}
