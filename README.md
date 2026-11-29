# GLYF WebGPU texture creator library
Contributors: Andrea Gonzalez Varela, Alice Liu, Christopher Yuen, Rin Fukuoka (GLYF)

## Use a GLYF texture in a WebGPU game

Export a `.glyf` file from the editor and serve it with your game's assets. Run `npm run build:library` and copy `dist/library/glyf.js` into your game. For TypeScript, copy `glyf.d.ts` beside it and include `@webgpu/types` in your project.

```ts
import { loadGlyf } from "./vendor/glyf.js";

// use your game's device
const stone = await loadGlyf(device, "/assets/stone.glyf", { width: 1024, height: 512 });

const albedoView = stone.albedo.createView();
const normalView = stone.normal.createView();

// before submitting the frame
if (stone.animated) {
    stone.update(elapsedSeconds);
}

// when done with the material
stone.destroy();
```

`loadGlyf` also takes a `URL`, `Blob`, `File`, `ArrayBuffer`, typed array or `DataView`. Width defaults to 512 and height defaults to width. The `rgba16float` textures are ready to bind when loading resolves and keep the same views across updates. Call `destroy` on the material to free both textures.

## References
- [Concat Uint8Arrays](https://evanhahn.com/the-best-way-to-concatenate-uint8arrays/)

## [Milestone 1](https://docs.google.com/presentation/d/1kSE-a7E8GlXlcOGfyiqnFlyCTiz6a5FkbrlhMz86db8/edit?usp=sharing)