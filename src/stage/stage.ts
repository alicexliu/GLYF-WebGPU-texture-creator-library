import { Camera } from "./camera";
import { Scene } from "./scene";

// anything with stats.js-style begin()/end() hooks around each frame
export interface FrameStats {
    begin(): void;
    end(): void;
}

export class Stage {
    scene: Scene;
    camera: Camera;
    stats: FrameStats;

    constructor(scene: Scene, camera: Camera, stats: FrameStats) {
        this.scene = scene;
        this.camera = camera;
        this.stats = stats;
    }
}
