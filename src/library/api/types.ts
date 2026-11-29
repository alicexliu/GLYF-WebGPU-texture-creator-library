export type GlyfLOD = {
    level: number;
    width: number;
    height: number;
    maxDistance?: number;
};

export const DEFAULT_LOD_LEVELS: GlyfLOD[] = [
    { level: 0, width: 2048, height: 2048, maxDistance: 20 },
    { level: 1, width: 1024, height: 1024, maxDistance: 40},
    { level: 2, width: 512, height: 512, maxDistance: 80 },
    { level: 3, width: 256, height: 256 },
];