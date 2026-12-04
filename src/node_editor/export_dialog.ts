// Export popover: Single frame / Flipbook (sprite sheet) PNG export.

import type { Graph } from "../library/graph_types";
import {
    ExportCancelled,
    flipbookFilename,
    graphHasSimulation,
    runPngExport,
    singleFrameFilename,
    type CancelToken,
    type ExportJob,
} from "./png_export";

type Mode = "single" | "flipbook";

interface ExportSettings {
    mode: Mode;
    singleTime: "current" | "custom";
    customTime: number;
    singleResolution: number;
    sampling: "range" | "list";
    start: number;
    end: number;
    countMode: "frames" | "fps";
    frames: number;
    fps: number;
    timestampList: string;
    autoGrid: boolean;
    columns: number;
    rows: number;
    tileSize: number;
}

// kept between openings of the popover
const settings: ExportSettings = {
    mode: "single",
    singleTime: "current",
    customTime: 0,
    singleResolution: 4096,
    sampling: "range",
    start: 0,
    end: 2,
    countMode: "frames",
    frames: 16,
    fps: 12,
    timestampList: "0.0, 0.25, 0.5, 1.0, 2.5",
    autoGrid: true,
    columns: 4,
    rows: 4,
    tileSize: 512,
};

const SAFE_DIMENSION = 8192;            // beyond this, many GPUs / browsers struggle
const MAX_CANVAS_DIMENSION = 16384;     // Chrome / Firefox hard limit per side
const MAX_CANVAS_AREA = 268_435_456;    // Chrome's 2D canvas area limit (16384²)
const MAX_FRAMES = 1024;

interface ExportPlan {
    error?: string;
    warning?: string;
    summary: string;
    detail: string;
    job?: Omit<ExportJob, "graph">;
}

const fmt = (t: number, digits = 3) => t.toFixed(digits);

export function autoSquareGrid(count: number): { columns: number; rows: number } {
    const columns = Math.max(1, Math.ceil(Math.sqrt(count)));
    return { columns, rows: Math.max(1, Math.ceil(count / columns)) };
}

function parseTimestamps(text: string): { times: number[]; error?: string } {
    const parts = text.split(/[\s,;]+/).filter(Boolean);
    const times: number[] = [];
    for (const part of parts) {
        const value = Number(part.replace(/s$/i, ""));
        if (!Number.isFinite(value)) return { times, error: `"${part}" is not a number` };
        if (value < 0) return { times, error: "Timestamps must be ≥ 0" };
        times.push(value);
    }
    if (times.length === 0) return { times, error: "Enter at least one timestamp" };
    return { times };
}

function flipbookTimes(s: ExportSettings): { times: number[]; error?: string; range?: { start: number; end: number }; dt?: number } {
    if (s.sampling === "list") return parseTimestamps(s.timestampList);

    if (!(s.start >= 0)) return { times: [], error: "Start must be ≥ 0" };
    if (!(s.end > s.start)) return { times: [], error: "End must be after start" };
    const span = s.end - s.start;

    // end is exclusive so a looping flipbook doesn't repeat its first frame
    const count = s.countMode === "frames"
        ? Math.floor(s.frames)
        : Math.max(1, Math.round(span * s.fps));
    if (s.countMode === "fps" && !(s.fps > 0)) return { times: [], error: "FPS must be > 0" };
    if (!(count >= 1)) return { times: [], error: "Frame count must be ≥ 1" };
    if (count > MAX_FRAMES) return { times: [], error: `At most ${MAX_FRAMES} frames` };

    const dt = s.countMode === "frames" ? span / count : 1 / s.fps;
    const times = Array.from({ length: count }, (_, i) => s.start + i * dt);
    return { times, range: { start: s.start, end: s.end }, dt };
}

function planExport(s: ExportSettings, currentTime: number): ExportPlan {
    if (s.mode === "single") {
        const time = s.singleTime === "current" ? currentTime : s.customTime;
        if (!(time >= 0)) return { error: "Time must be ≥ 0", summary: "", detail: "" };
        const size = s.singleResolution;
        return {
            summary: `${size} × ${size} px`,
            detail: `1 frame @ t = ${fmt(time, 2)} s`,
            job: {
                times: [time], tileSize: size, columns: 1, rows: 1,
                filename: singleFrameFilename(time, size),
            },
        };
    }

    const { times, error, range, dt } = flipbookTimes(s);
    if (error) return { error, summary: "", detail: "" };
    if (times.length > MAX_FRAMES) return { error: `At most ${MAX_FRAMES} frames`, summary: "", detail: "" };

    const { columns, rows } = s.autoGrid ? autoSquareGrid(times.length) : s;
    const width = columns * s.tileSize;
    const height = rows * s.tileSize;
    const summary = `${width} × ${height} px — ${times.length} frame${times.length === 1 ? "" : "s"} @ ${s.tileSize}px/tile`;
    const detail = range
        ? `t = ${fmt(times[0])} … ${fmt(times[times.length - 1])} s · dt ${fmt(dt!, 4)} s`
        : `t = ${times.map(t => fmt(t, 2)).join(", ")} s`;

    if (!(columns >= 1 && rows >= 1)) return { error: "Grid needs at least 1 × 1", summary, detail };
    if (columns * rows < times.length) {
        return { error: `${columns} × ${rows} grid holds ${columns * rows} of ${times.length} frames`, summary, detail };
    }
    if (width > MAX_CANVAS_DIMENSION || height > MAX_CANVAS_DIMENSION || width * height > MAX_CANVAS_AREA) {
        return { error: `Too large: the browser caps images at ${MAX_CANVAS_DIMENSION} px per side`, summary, detail };
    }
    const warning = width > SAFE_DIMENSION || height > SAFE_DIMENSION
        ? `Over ${SAFE_DIMENSION} × ${SAFE_DIMENSION} px: may be slow or fail on some GPUs and browsers`
        : undefined;

    return {
        summary, detail, warning,
        job: {
            times, tileSize: s.tileSize, columns, rows,
            filename: flipbookFilename(columns, rows, range, times.length),
        },
    };
}

const TEMPLATE = `
<div class="xp-head">
  <div class="seg" role="tablist" aria-label="Export type">
    <button type="button" role="tab" data-set="mode" data-value="single">Single frame</button>
    <button type="button" role="tab" data-set="mode" data-value="flipbook">Flipbook</button>
  </div>
  <button type="button" class="xp-close" data-action="close" aria-label="Close export">
    <svg viewBox="0 0 16 16" width="10" height="10" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
  </button>
</div>

<fieldset class="xp-body" data-form>
  <section data-show="single">
    <div class="xp-row">
      <span class="xp-label">Time</span>
      <div class="seg">
        <button type="button" data-set="singleTime" data-value="current">Current <span class="xp-mono" data-current-time></span></button>
        <button type="button" data-set="singleTime" data-value="custom">Custom</button>
      </div>
    </div>
    <div class="xp-row" data-show="single-custom">
      <label class="xp-label" for="xpCustomTime">t</label>
      <div class="xp-field"><input id="xpCustomTime" class="xp-input" type="number" min="0" step="0.01" data-num="customTime"><span class="xp-unit">s</span></div>
    </div>
    <div class="xp-row">
      <span class="xp-label">Size</span>
      <div class="seg seg-mono">
        <button type="button" data-set="singleResolution" data-value="512">512</button>
        <button type="button" data-set="singleResolution" data-value="1024">1024</button>
        <button type="button" data-set="singleResolution" data-value="2048">2048</button>
        <button type="button" data-set="singleResolution" data-value="4096">4096</button>
      </div>
    </div>
  </section>

  <section data-show="flipbook">
    <div class="xp-row">
      <span class="xp-label">Sampling</span>
      <div class="seg">
        <button type="button" data-set="sampling" data-value="range">Time range</button>
        <button type="button" data-set="sampling" data-value="list">Timestamps</button>
      </div>
    </div>

    <div data-show="range">
      <div class="xp-row">
        <label class="xp-label" for="xpStart">Range</label>
        <div class="xp-pair">
          <div class="xp-field"><input id="xpStart" class="xp-input" type="number" min="0" step="0.1" data-num="start" aria-label="Start time"><span class="xp-unit">s</span></div>
          <span class="xp-sep">→</span>
          <div class="xp-field"><input class="xp-input" type="number" min="0" step="0.1" data-num="end" aria-label="End time (exclusive)"><span class="xp-unit">s</span></div>
        </div>
      </div>
      <div class="xp-row">
        <span class="xp-label">Count</span>
        <div class="seg">
          <button type="button" data-set="countMode" data-value="frames">Frames</button>
          <button type="button" data-set="countMode" data-value="fps">FPS</button>
        </div>
      </div>
      <div class="xp-row" data-show="frames">
        <span class="xp-label"></span>
        <div class="xp-inline">
          <input class="xp-input xp-narrow" type="number" min="1" max="1024" step="1" data-num="frames" aria-label="Total frames">
          <div class="seg seg-mono seg-chips">
            <button type="button" data-set="frames" data-value="16">16</button>
            <button type="button" data-set="frames" data-value="25">25</button>
            <button type="button" data-set="frames" data-value="36">36</button>
            <button type="button" data-set="frames" data-value="64">64</button>
          </div>
        </div>
      </div>
      <div class="xp-row" data-show="fps">
        <span class="xp-label"></span>
        <div class="xp-field"><input class="xp-input" type="number" min="0.1" step="1" data-num="fps" aria-label="Sample rate"><span class="xp-unit">fps</span></div>
      </div>
    </div>

    <div class="xp-row xp-row-top" data-show="list">
      <label class="xp-label" for="xpTimestamps">Times</label>
      <textarea id="xpTimestamps" class="xp-input xp-textarea" rows="2" spellcheck="false" data-text="timestampList" placeholder="0, 0.25, 0.5, 1.0"></textarea>
    </div>

    <div class="xp-divider"></div>

    <div class="xp-row">
      <span class="xp-label">Grid</span>
      <div class="xp-inline">
        <input class="xp-input xp-narrow" type="number" min="1" max="64" step="1" data-num="columns" aria-label="Columns">
        <span class="xp-sep">×</span>
        <input class="xp-input xp-narrow" type="number" min="1" max="64" step="1" data-num="rows" aria-label="Rows">
        <button type="button" class="xp-toggle" data-action="auto-grid" title="Pick the tightest near-square grid for the frame count">Auto</button>
      </div>
    </div>
    <div class="xp-row">
      <span class="xp-label">Tile</span>
      <div class="seg seg-mono">
        <button type="button" data-set="tileSize" data-value="128">128</button>
        <button type="button" data-set="tileSize" data-value="256">256</button>
        <button type="button" data-set="tileSize" data-value="512">512</button>
        <button type="button" data-set="tileSize" data-value="1024">1024</button>
      </div>
    </div>
  </section>

  <div class="xp-note" data-sim-note hidden>Simulations are re-run from t = 0 for each export.</div>
</fieldset>

<div class="xp-summary">
  <div class="xp-summary-main xp-mono" data-summary></div>
  <div class="xp-summary-detail xp-mono" data-detail></div>
  <div class="xp-message" data-message role="status"></div>
</div>

<div class="xp-progress" data-progress hidden>
  <div class="xp-progress-track"><div class="xp-progress-bar" data-progress-bar></div></div>
  <span class="xp-mono" data-progress-label></span>
</div>

<div class="xp-foot">
  <span class="xp-filename xp-mono" data-filename></span>
  <button type="button" class="btn btn-secondary" data-action="cancel" hidden>Cancel</button>
  <button type="button" class="btn btn-primary" data-action="export">Export</button>
</div>
`;

export function setupPngExport(
    device: GPUDevice,
    getGraph: () => Graph | undefined,
    getCurrentTime: () => number
): void {
    const button = document.getElementById("exportPngButton") as HTMLButtonElement;
    const status = document.getElementById("exportStatus")!;

    const popover = document.createElement("div");
    popover.id = "exportPopover";
    popover.className = "export-popover";
    popover.setAttribute("role", "dialog");
    popover.setAttribute("aria-label", "Export PNG");
    popover.hidden = true;
    popover.innerHTML = TEMPLATE;
    document.body.append(popover);

    button.setAttribute("aria-haspopup", "dialog");
    button.setAttribute("aria-expanded", "false");
    button.setAttribute("aria-controls", popover.id);

    const $ = <T extends HTMLElement = HTMLElement>(selector: string) => popover.querySelector<T>(selector)!;
    const form = $<HTMLFieldSetElement>("[data-form]");
    const exportButton = $<HTMLButtonElement>('[data-action="export"]');
    const cancelButton = $<HTMLButtonElement>('[data-action="cancel"]');
    const progress = $("[data-progress]");
    const progressBar = $("[data-progress-bar]");
    const progressLabel = $("[data-progress-label]");

    let toastTimeout: number | undefined;
    const toast = (message: string, isError = false) => {
        window.clearTimeout(toastTimeout);
        status.textContent = message;
        status.classList.toggle("error", isError);
        status.classList.add("visible");
        toastTimeout = window.setTimeout(() => status.classList.remove("visible"), 2500);
    };

    let running: CancelToken | undefined;
    let liveTimeTimer: number | undefined;

    // ---------- render state into the DOM ----------

    const render = () => {
        const s = settings;
        const plan = planExport(s, getCurrentTime());

        if (s.autoGrid && s.mode === "flipbook" && plan.job) {
            s.columns = plan.job.columns;
            s.rows = plan.job.rows;
        }

        for (const el of popover.querySelectorAll<HTMLButtonElement>("[data-set]")) {
            const key = el.dataset.set as keyof ExportSettings;
            const active = String(s[key]) === el.dataset.value;
            el.setAttribute(el.getAttribute("role") === "tab" ? "aria-selected" : "aria-pressed", String(active));
        }

        const visible: Record<string, boolean> = {
            single: s.mode === "single",
            "single-custom": s.mode === "single" && s.singleTime === "custom",
            flipbook: s.mode === "flipbook",
            range: s.sampling === "range",
            list: s.sampling === "list",
            frames: s.countMode === "frames",
            fps: s.countMode === "fps",
        };
        for (const el of popover.querySelectorAll<HTMLElement>("[data-show]")) {
            el.hidden = !visible[el.dataset.show!];
        }

        // sync inputs, but never overwrite the one being typed in
        for (const el of popover.querySelectorAll<HTMLInputElement>("[data-num]")) {
            if (el === document.activeElement) continue;
            el.value = String(s[el.dataset.num as keyof ExportSettings]);
        }
        const list = $<HTMLTextAreaElement>("[data-text]");
        if (list !== document.activeElement) list.value = s.timestampList;

        $('[data-action="auto-grid"]').setAttribute("aria-pressed", String(s.autoGrid));
        $("[data-current-time]").textContent = `${getCurrentTime().toFixed(2)}s`;

        const graph = getGraph();
        $("[data-sim-note]").hidden = !(graph && graphHasSimulation(graph));

        $("[data-summary]").textContent = plan.summary;
        $("[data-detail]").textContent = plan.detail;
        const message = $("[data-message]");
        message.textContent = plan.error ?? plan.warning ?? "";
        message.dataset.level = plan.error ? "error" : plan.warning ? "warning" : "";
        $("[data-filename]").textContent = plan.job?.filename ?? "";
        $("[data-filename]").title = plan.job?.filename ?? "";
        exportButton.disabled = Boolean(plan.error) || !plan.job || Boolean(running);
    };

    // ---------- open / close ----------

    const position = () => {
        const rect = button.getBoundingClientRect();
        popover.style.top = `${Math.round(rect.bottom + 4)}px`;
        popover.style.right = `${Math.max(4, Math.round(window.innerWidth - rect.right))}px`;
    };

    const open = () => {
        popover.hidden = false;
        button.setAttribute("aria-expanded", "true");
        position();
        render();
        // keep the "Current" time readout live while open
        liveTimeTimer = window.setInterval(() => {
            if (settings.mode === "single" && !running) render();
        }, 250);
        popover.querySelector<HTMLElement>('[aria-selected="true"]')?.focus();
    };

    const close = () => {
        if (running) return; // cancel first
        popover.hidden = true;
        button.setAttribute("aria-expanded", "false");
        window.clearInterval(liveTimeTimer);
    };

    button.addEventListener("click", () => (popover.hidden ? open() : close()));
    window.addEventListener("resize", () => { if (!popover.hidden) position(); });
    document.addEventListener("pointerdown", event => {
        if (popover.hidden || running) return;
        const target = event.target as Node;
        if (!popover.contains(target) && !button.contains(target)) close();
    });
    popover.addEventListener("keydown", event => {
        if (event.key === "Escape") {
            event.stopPropagation();
            if (running) running.cancelled = true;
            else { close(); button.focus(); }
        }
        // keep Delete/Backspace etc. away from the node editor's shortcuts
        event.stopPropagation();
    });

    // ---------- inputs ----------

    popover.addEventListener("click", event => {
        const target = (event.target as HTMLElement).closest<HTMLElement>("[data-set], [data-action]");
        if (!target || (target as HTMLButtonElement).disabled) return;
        if (running && target.dataset.action !== "cancel") return; // settings are locked mid-export

        if (target.dataset.set) {
            const key = target.dataset.set as keyof ExportSettings;
            const current = settings[key];
            const value = typeof current === "number" ? Number(target.dataset.value) : target.dataset.value;
            (settings as unknown as Record<string, unknown>)[key] = value;
            render();
            return;
        }

        switch (target.dataset.action) {
            case "close": close(); button.focus(); break;
            case "auto-grid": settings.autoGrid = !settings.autoGrid; render(); break;
            case "cancel": if (running) running.cancelled = true; break;
            case "export": void startExport(); break;
        }
    });

    popover.addEventListener("input", event => {
        const el = event.target as HTMLInputElement | HTMLTextAreaElement;
        if (el.dataset.num) {
            const value = Number(el.value);
            if (el.value === "" || !Number.isFinite(value)) return;
            const key = el.dataset.num as keyof ExportSettings;
            (settings as unknown as Record<string, number>)[key] = value;
            // editing the grid by hand switches Auto off
            if (key === "columns" || key === "rows") settings.autoGrid = false;
        } else if (el.dataset.text) {
            settings.timestampList = el.value;
        }
        render();
    });
    popover.addEventListener("focusout", () => queueMicrotask(render)); // re-sync anything left half-typed

    // ---------- export ----------

    const setBusy = (busy: boolean) => {
        form.disabled = busy;
        popover.querySelector<HTMLElement>(".xp-head .seg")!.toggleAttribute("data-disabled", busy);
        progress.hidden = !busy;
        cancelButton.hidden = !busy;
        exportButton.hidden = busy;
    };

    const startExport = async () => {
        const graph = getGraph();
        const plan = planExport(settings, getCurrentTime());
        if (!graph || !plan.job || plan.error || running) return;

        const token: CancelToken = { cancelled: false };
        running = token;
        setBusy(true);
        progressBar.style.width = "0%";
        progressLabel.textContent = "Preparing…";

        try {
            await runPngExport(device, { graph: structuredClone(graph), ...plan.job }, token, p => {
                progressBar.style.width = `${((p.frame - 1) / p.total) * 100}%`;
                progressLabel.textContent = p.simulating
                    ? `Simulating to t = ${p.time.toFixed(2)} s…`
                    : p.total > 1
                        ? `Rendering frame ${p.frame} / ${p.total}…`
                        : `Rendering t = ${p.time.toFixed(2)} s…`;
            });
            progressBar.style.width = "100%";
            toast(`Downloaded ${plan.job.filename}`);
            running = undefined;
            setBusy(false);
            close();
        } catch (error) {
            if (error instanceof ExportCancelled) {
                toast("Export cancelled");
            } else {
                console.error("PNG export failed:", error);
                toast("PNG export failed; see console", true);
            }
        } finally {
            running = undefined;
            setBusy(false);
            render();
        }
    };

    render();
}
