import type { FrameStats } from "../stage/stage";

// Lightweight replacement for stats.js: same begin()/end() calls from the render loop,
// but writes a compact "60 FPS · 1.2 ms" readout into an element we style ourselves.
export class FpsMeter implements FrameStats {
    private frameStart = 0;
    private frames = 0;
    private busyMs = 0;
    private windowStart = -1; // set on the first frame so start-up time isn't counted

    constructor(private readonly element: HTMLElement, private readonly intervalMs = 500) {}

    begin(): void {
        this.frameStart = performance.now();
        if (this.windowStart < 0) this.windowStart = this.frameStart;
    }

    end(): void {
        const now = performance.now();
        this.busyMs += now - this.frameStart;
        this.frames++;

        const elapsed = now - this.windowStart;
        if (elapsed < this.intervalMs) return;

        const fps = Math.round((this.frames * 1000) / elapsed);
        const ms = this.busyMs / this.frames;
        this.element.textContent = `${fps} FPS · ${ms.toFixed(1)} ms`;
        this.element.title = `Preview: ${fps} frames/s, ${ms.toFixed(2)} ms CPU per frame`;

        this.frames = 0;
        this.busyMs = 0;
        this.windowStart = now;
    }
}
