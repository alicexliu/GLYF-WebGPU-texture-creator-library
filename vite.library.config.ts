import { defineConfig } from "vite";

export default defineConfig({
    build: {
        target: "es2020",
        outDir: "dist/library",
        copyPublicDir: false,
        lib: {
            entry: "src/library/index.ts",
            formats: ["es"],
            fileName: () => "glyf.js",
        },
    },
});
