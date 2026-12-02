export type GlyfLOD = {
    width: number;
    height: number;
    maxDistance?: number;
};

export const DEFAULT_LOD_LEVELS: GlyfLOD[] = [
    { width: 2048, height: 2048, maxDistance: 20 },
    { width: 1024, height: 1024, maxDistance: 40},
    { width: 512, height: 512, maxDistance: 80 },
    { width: 256, height: 256 },
];

export type GlyfLoadOptions = {
    lodLevels?: readonly GlyfLOD[];
    initialLod?: number;
    updateRate?: number;
};

export enum GlyfOutput {
    Albedo = "albedo",
    Normal = "normal",
    Roughness = "roughness",
    Metallic = "metallic",
}