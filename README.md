# GLYF WebGPU Texture Creator Library

Contributors: Andrea Gonzalez Varela ([github](https://github.com/andrgv)), Alice Liu ([github](https://github.com/alicexliu)), Christopher Yuen ([github](https://github.com/cj-yuen)), Rin Fukuoka ([github](https://github.com/rf1424)) (GLYF)

<img width="1948" height="1204" alt="node_editor_demo-ezgif com-speed" src="https://github.com/user-attachments/assets/a3dc5cdd-3b1b-4a3f-b2cf-d494d5e69c39" />
Try making a texture here! https://aliceliu.xyz/GLYF-WebGPU-texture-creator-library/

View our [Presentation](https://docs.google.com/presentation/d/1iX7kDpS5gQ2_DEAy3Vom7JnG-7XoN-2qIhKe6e1lWMY/edit?usp=sharing)


## Overview

GLYF is a WebGPU-based library for creating, distributing and generating procedural textures at runtime.

Web-based games and graphics applications can have long initial download times for large textures and image assets. Instead of distributing precomputed images, we store the procedural texture data as a compact binary file (.GLYF), which is evaluated on the GPU at runtime.

This also gives us more flexibility in how we use textures. Since we are storing the operations that generate a texture rather than its individual pixel values, we can generate the same texture at different resolutions, animate it, and decide at runtime which intermediate results are worth storing in memory.

We aim for this to be an easy tool for artists and developers to create and use GLYF files in their own web-based projects.


## Aquarium demo showcase

https://github.com/user-attachments/assets/759ba1f7-ef8f-46c7-abd5-d0db67d77181

To demonstrate how GLYF can be used within an external graphics application, we created an aquarium scene with procedural materials for the fish, seaweed, starfish and aquarium floor. In our demo we exemplify how to use GLYF as an external library.

The full demo can be accessed on [github.com/alicexliu/GLYF-demo](https://github.com/alicexliu/GLYF-demo).

## System architecture

![1796582241934](image/README/1796582241934.png)

We divided GLYF into three main components:

1. The node editor: GUI used to create, preview and export procedural textures.
2. Library: allows external applications to load and generate those textures.
3. The API: wraps the library with a GlyfManager and GlyfMaterial to manage multiple materials simulateneously in one application. This allows us to allocate the maximum shared memory budget among the different textures and modify configuration without requiring the application to interact directly with the graph executor.

We use the same graph execution engine in all components, albeit with with different levels of optimization. In the node editor, we want to be able to visualize the output of every individual node and quickly see the effect of modifying parameters or connections, so we use sequential execution evaluating uniform nodes on the CPU and reusing static results. When exporting a PNG or using the library through its API, we also apply shader fusion. The API additionally manages LOD and shared cache allocation across materials.

## Node editor

<img width="1942" height="1198" alt="image" src="https://github.com/user-attachments/assets/ab857a41-0e42-44f1-8b2f-0a78beceb442" />

We implemented a node-based texture editor inspired by Adobe Substance 3D Designer, using Rete.js for the node editor interface and WebGPU for texture generation and previews.

Each node represents a transformation on the shader with a set of input parameters, input sockets and output sockets. Nodes can take both user-defined parameters and the outputs of other nodes as inputs.

We defined a common set of node defnitions shared and used across the full GLYF project. Some of the nodes we implemented include:

* **Generators:** Perlin noise, Worley noise, fractional Brownian motion (fBm), gradients, bricks, stripes and constant colors.
* **Combination and transformation:** Blending, arithmetic operations, clamping, smoothstep and UV transformations.
* **Animation:** Time-dependent inputs that can be connected to other nodes to animate their parameters.
* **Simulation:** Cellular automata, cyclic cellular automata and reaction-diffusion.

We also implemented individual node previews, allowing users to visualize intermediate results rather than having to infer the behavior of each node from the final texture.

Once a texture has been created, the user can export it either as a GLYF file for procedural generation or as a PNG for use in applications that do not support GLYF.

## GLYF file format

One of our main goals was to minimize the size of texture data in games. To do this we implemented our own custom binary file format, .GLYF, which serializes the graph information into the following into the following sections:

1. Header
2. A variable number of node records containing their connections and parameters.
3. Optional editor data containing the position of each node in the editor.

This provides performance and size benefits . The file format itself is independent of the resolution at which the texture will be generated.

Below is an example of a GLYF file exported, with annotations explaining what each byte of the file corresponds to.

### Sample texture graph

![1796586583594](image/README/1796586583594.png)

This is a sample node graph we export, consisting of a Perlin Noise node, a Color node, a Blend node and an Output node.

### Annotated output GLYF

![1796588456273](image/README/1796588456273.png)

![1796588472550](image/README/1796588472550.png)

Since connections are stored within their destination node, we only need to store the upstream node ID and the indices of the two connected sockets. Similarly, since we know the structure of each node from its type ID, we can serialize its parameters without storing their names or data types.

We also store the position of each node to be able to replace the nodes in their original positions when importing the file into the editor. In this example, the graph itself occupies only 124 bytes, with the remaining 48 bytes corresponding to editor data.

## Graph execution

![1796585774425](image/README/1796585774425.png)

An important decision we considered in this project was whether to traverse the graph and schedule its execution on the CPU or GPU. In both cases, the actual per-pixel texture computation takes place on the GPU. In the CPU graph traveral, we topologically sort the graph on the CPU and dispatch the corresponding compute shaders. In the GPU graph traversal, we upload the unordered graph as a buffer to the GPU, where we use compute shaders to determine which nodes are ready to be evaluated and schedules their execution.

We implemented and explored both approaches, and found that the CPU graph execution was around 3x faster, leading us to believe that the additional overhead of the many GPU dispatches does not justify the limited improvements from parallelization

### CPU graph execution

We traverse the graph backwards from the output node and topologically sort all reachable nodes. This gives us the order in which the nodes need to be evaluated while excluding any nodes that do not contribute to the output.

During this traversal, we also determine the consumers of each node and propagate time dependencies throughout the graph. We can then use this information to determine which results need to be invalidated and recomputed when updating a texture.

#### Sequential execution

Our initial implementation dispatched a separate WGSL compute shader for each spatially varying node in topological order, using 8x8 workgroups. The output of each node is stored as a texture that can be bound as an input to its consumers. We still use this node in the editor since we need access to intermediate textures to render individual node previews.

#### Fused execution

In the sequential execution, allocating a texture and dispatching a compute shader for every node therefore introduces a lot of unnecessary memory usage and has a lot of dispatch overhead. When generating textures through the API, we generally do not need access to the individual node outputs.

Instead, we dynamically generate compute shaders that evaluate multiple nodes within a single invocation, passing intermediate results between the corresponding WGSL functions as local variables.

We partition the graph at simulation nodes and selected cache cuts, since these require intermediate results to be stored as textures. The remaining operations within each stage are fused into a single compute shader.

### GPU graph execution

We also wanted to explore whether we could avoid traversing the graph on the CPU by just sending it as a buffer for a GPU interpreter to process. We pack the node instructions, input indices and parameters into GPU storage buffers. We also allocate a node state buffer, a work queue and a shared buffer for intermediate results.

As shown in the diagram, we first propagate reachability backwards from the output node. We then repeatedly build a queue of nodes whose inputs have been evaluated, indirectly dispatch the interpreter to evaluate them in parallel, and mark them as complete.

One advantage of this approach is that the interpreter and scheduling pipelines are independent of the graph being evaluated and can therefore be reused across different graphs.

However, our implementation had some design issues that contributed to its poorer relative performance. First, since we cannot know how many iterations will be required to propagate reachability or evaluate the graph without knowing its structure in advance, our preliminary implementation dispatches both loops N times, where N is the total number of nodes in the graph. This results in a total of 4N + 2 compute passes. Even when a graph has many independent nodes that can be evaluated simultaneously, we still dispatch the remaining scheduling passes.

We also allocate space for the intermediate results of every node in a single storage buffer. At 512x512, each node requires 2 MiB of intermediate storage, regardless of whether that node is reachable or whether its output could be represented by a single uniform value.

Given that the graphs we work with are relatively small, traversing them on the CPU is inexpensive compared to evaluating their nodes for every pixel of a texture. We therefore decided to continue developing our CPU-based graph execution and focus on reducing the computational and memory requirements of the actual texture generation through shader fusion and the optimizations described below.

## Animation and simulation textures

<p align="center">
    <img height="300" alt="sa2" src="https://github.com/user-attachments/assets/de9de169-e53a-451f-9e0f-aa9d9c63ed0f" />
    <img height="300" alt="sa3" src="https://github.com/user-attachments/assets/77092d6f-077b-4c44-9ed9-d0cf858e921d" />
    <img height="300" alt="s a1" src="https://github.com/user-attachments/assets/a29ca8ec-51a9-456a-a8d6-d64c3fbee79b" />
</p>

One of the advantages of storing textures procedurally is that we can generate different versions of a texture over time without having to distribute a sequence of precomputed images like a PNG flipbook.

Since we determine which nodes depend on time during graph analysis, we can invalidate their results when updating time. In fused execution, static operations that have not been cached may also be recomputed as part of an invalidated stage. Completely static materials do not need to be updated as time changes.

### Simulation nodes

<p align="center">
    <img height="400" alt="cyclic_automata" src="https://github.com/user-attachments/assets/cc16a69b-979c-47cc-bfa4-a1158c5480f8" />
    <img height="400" alt="cellular_automata" src="https://github.com/user-attachments/assets/dc284f7e-e174-4b07-8335-12f6d41b4c67" />
    <img height="400" alt="image" src="https://github.com/user-attachments/assets/3cd16f00-eec0-41e6-8ee7-9be0df468b96" />
</p>

Simulation nodes differ from previous procedural nodes because they each have two compute shaders:

1. Initialization shader which generates the initial state of the simulation.
2. Stepping shader which uses the previous state to determine the next state

We maintain two textures for the simulation state and alternate between reading from one and writing to the other at each simulation step. This avoids having to read and write neighboring values within the same texture during a single dispatch.

We have implemented cellular automata, cyclic cellular automata and reaction-diffusion as simulation nodes.

Simulation nodes introduced a few additional challenges to our graph executor, particularly when implementing shader fusion and LOD because they cannot be arbitrarily regenerated from their parameters without losing the current state of the simulation.

## Runtime optimizations

### Uniform nodes

We started out by generating an intermediate GPU texture output for every node in the graph. However, this was very inefficient since not all nodes in the graph need to be evaluated for every pixel. For example, if we multiply two spatially uniform values, there is no reason to allocate three textures and perform the same multiplication for every pixel in the output texture.

We implemented CPU evaluators for nodes whose outputs can be computed from uniform inputs. If all of the inputs to such a node are uniform, we evaluate it once on the CPU and store its output as a value rather than a texture.

The values of uniform nodes can change between updates (like the time node) and on each update the new values are passed to the corresponding GPU shaders through parameter buffers.

### Selective caching

Our approach to caching was inspired by the paper [Selective Caching in Procedural Texture Graphs for Path Tracing](https://diglib.eg.org/items/959136a7-5496-4392-9514-c54532cf7239). In an animated texture, there can be a considerable amount of computation that remains the same between consecutive updates. We can avoid recomputing this by storing some of the intermediate results as textures. However, caching every static node can become very expensive in terms of memory allocated. As a reference, one rgba16float texture occupies 8 Bytes per pixel, meaning that caching just one intermediate result at 1024x1024 requires 8 MiB. We wanted to be able to give the option to set a maximum cache size, and automatically selecting the most expensive cachable nodes to fill in the cache.

#### Sequential graph execution

We already generate intermediate textures for each non-uniform node, we selectively retain their validity between updates and stop traversing the graph at cached nodes. We implemented profiling of individual compute dispatches using WebGPU timestamp queries (or queue completion timing when these are unavailable) to estimate the benefit of caching different nodes.

When using the library in an external application, we want to distribute the cache memory where it is most beneficial rather than independently allocating a fixed amount to each material. We rank the cache candidates across all materials using the following heuristic:

$`\mathtt{score} = \frac{\mathtt{estimated\_computation\_saved} \times \mathtt{update\_frequency}}{\mathtt{memory\_required}}`$

This allows us to account for the relative benefit of caching nodes in materials with different resolutions, computational complexities and expected update frequencies.We greedily select candidates to fill the cache, subject to its total size and the texture binding limits of the device.

#### Fused graph execution

When fusing shaders, we no longer generate most intermediate textures, so caching a node requires us to partition the graph differently. We identify static nodes consumed by time-dependent nodes as potential cache cuts. For each candidate, we determine which upstream computations would no longer need to be performed if that result were cached.

We estimate the cost of these computations based on the noise functions involved and their complexity, for example the number of octaves in an fBm node. Once the cache cuts are selected, we generate a shader for the static branches and fuse the remaining graph separately.

### Memory management

We distinguish between two memory budgets: the total amount of texture memory available to GLYF and the maximum amount we are willing to allocate to cached intermediate textures. We implemented a TextureBudget shared by all material instances. Each graph executor reserves and releases memory from this budget when allocating and destroying textures.

One consideration when changing the configuration of a material is that we want to keep its previous textures available while generating the new ones. This means that we may temporarily require enough memory for both sets of textures. If there is not enough memory to perform an LOD transition, we can retain the previous material.

For static textures generated without previews, we can also free intermediate resources after generating the final output textures, since these will not need to be recomputed.

### Level of Detail (LOD)

Since the GLYF file format is independent of texture resolution, we can dynamically generate textures at different resolutions depending on how close their corresponding objects are to the camera. This reduces both the amount of computation needed to generate and update textures and the amount of memory required to store them.

We allow the developer to define different LOD levels and register the positions of the objects using each material. Since multiple objects can share the same material, we determine its LOD based on the distance to its closest consumer. When a material's output textures change, we notify the application through an onChange callback so it can update its rendering bind groups accordingly.

One issue with our initial implementation was that we regenerated the entire graph execution instance when changing the resolution. However, for a non-simulated material with the same cache cuts, the generated WGSL shader does not actually need to change. We therefore implemented resizing of the output and cached textures while reusing the existing compute pipelines and parameter buffers.

Changing the resolution of a material also changes the memory required to cache its intermediate results, so we re-evaluate the global cache allocation after LOD changes.

## API Runtime

We wanted GLYF materials to be relatively easy to integrate into existing WebGPU applications without requiring the developer to interact directly with the graph executor.

GlyfMaterial owns the graph and its corresponding execution instance, and exposes the generated GPU textures to the application. It also handles regenerating or resizing the textures when the material's LOD or caching configuration changes. GlyfManager manages multiple GlyfMaterial instances and coordinates their updates, LOD and cache allocation under a shared texture memory budget.

When a material's output textures change, we notify the application through an onChange callback so it can update its rendering bind groups accordingly.

## Performance analysis

### GLYF vs PNG file size comparison

Here we compare the export file size of 3 different textures we use in our demo.

#### Textures

| Fish 1 body                         | Yellow starfish                          | Floor                          |
| ----------------------------------- | ---------------------------------------- | ------------------------------ |
| ![img](image/README/fish1_body.png) | ![img](image/README/starfish_yellow.png) | ![img](image/README/floor.png) |

#### Results

![1796599105134](image/README/1796599105134.png)

![1796599193526](image/README/1796599193526.png)

### Application level stress test

To evaluate GLYF in a rendering application, we benchmarked our aquarium demo with 400 fish and an increasing number of unique textures (12, 24, 48, 96, and 128), each at a resolution of 1024x1024. We compared loading and generating GLYF textures at runtime against their PNG equivalents. You can try it out here: [aliceliu.xyz/GLYF-demo/stress.html](https://aliceliu.xyz/GLYF-demo/stress.html). These results will inevitably vary depending on the hardware used to run it. We ran it on a Windows 11, AMD Ryzen 5 7640HS @ 4.30GHz 16GB, RTX 4060 Laptop GPU 8GB (Personal Laptop), using the github pages deployed version.

#### Asset size

| Unique textures | GLYF      | PNG       | PNG / GLYF (times improvement) |
| --------------- | --------- | --------- | ------------------------------ |
| 12              | 4.51 KiB  | 4.02 MiB  | 911                            |
| 24              | 9.10 KiB  | 8.30 MiB  | 934                            |
| 48              | 18.52 KiB | 15.47 MiB | 855                            |
| 96              | 36.89 KiB | 31.36 MiB | 870                            |
| 128             | 52.02 KiB | 39.21 MiB | 772                            |

GLYF reduces the size of the texture assets by approximately three orders of magnitude because it depends on the procedural graph rather than the final output resolution of the texture.

#### Initialization time

Initialization time includes downloading the assets, parsing or decoding them and generating or uploading the resulting textures to the GPU. We repeated the benchmark 5 times and report the median initialization time.

![1796617787956](image/README/1796617787956.png)

| Number of unique textures | GLYF (s) | PNG (s) | PNG / GLYF (times improvement) |
| ------------------------- | -------- | ------- | ------------------------------- |
| 12                        | 0.426    | 0.359   | 0.84                            |
| 24                        | 0.491    | 0.695   | 1.41                            |
| 48                        | 1.047    | 1.217   | 1.16                            |
| 96                        | 1.553    | 3.448   | 2.22                            |
| 128                       | 2.192    | 3.342   | 1.52                            |

Although generating procedural textures is more expensive than uploading precomputed images, the reduction in download and decoding time can compensate for this additional computation. At 128 unique textures, GLYF reduced median initialization time by 34.4%.

![1796617893312](image/README/1796617893312.png)

Texture generation accounts for over 90% of GLYF's initialization time, while parsing takes a negligible amount of time. This suggests that further improvements to initialization time should focus on the graph execution engine rather than the file format itself. As expected, Download time is the most significant when initializing PNGs.

#### GPU usage

Our current implementation generates albedo textures in rgba16float, whereas PNG textures are uploaded as rgba8unorm. Consequently, GLYF uses twice as much resident texture memory at the same resolution. However, since the textures are stored at different precisions, their memory requirements are not directly comparable.

### Usage example

GLYF can be installed directly from our GitHub repository:

`npm install github:alicexliu/GLYF-WebGPU-texture-creator-library`

GLYF is distributed as TypeScript source and uses `?raw` imports for its WGSL shaders. When using Vite, we exclude GLYF from dependency pre-bundling.

```
optimizeDeps: {
    exclude: ["glyf"],
}
```

Given an initialized WebGPU device, we can load a GLYF material and directly access its generated texture views.

```
import { GlyfManager, GlyfOutput } from "glyf";
const manager = new GlyfManager(device);
const material = await manager.load("/textures/fish.glyf");
const albedo = material.getView(GlyfOutput.Albedo);
const normal = material.getView(GlyfOutput.Normal);
```

To update animated and simulated textures, we call the manager's update function from the render loop.

```
manager.update(timeSeconds);
```

We can also register the position of an object using the material and provide the camera position to enable dynamic LOD.

```
manager.register(material, objectPosition);
// In the render loop
manager.update(timeSeconds, cameraPosition);
```

We can configure the maximum texture memory and cache size available to GLYF.

```
const MiB = 1024 * 1024;
manager.setMemoryLimit(128 * MiB);
manager.setMaxCacheSize(32 * MiB);
```

When using LOD and dynamic caching, the application should also register an onChange callback on the material to update the texture views used in its bind groups.

### Running the project

A browser supporting WebGPU and a compatible GPU are required for both the node editor and the aquarium demo. Node.js 20.19+ or 22.12+ is required.

#### Node editor

```
git clone https://github.com/alicexliu/GLYF-WebGPU-texture-creator-library.git
cd GLYF-WebGPU-texture-creator-library
npm install
npm run dev
```

#### Aquarium demo

```
git clone https://github.com/alicexliu/GLYF-demo.git
cd GLYF-demo
npm install
npm run dev
```

## Limitations and future work

### LOD for simulation nodes

We currently exclude simulated materials from automatic LOD changes, since changing the resolution of a simulation requires preserving its current state. We would like to explore ways of upsampling and downsampling simulations without significantly changing their behavior or taking a large performance hit.

### Further compression of the GLYF file format

Although our binary format is already relatively compact, we could further reduce its size, even through generic compression algorithms like zip. We would like to balance the improvement in file size with the additional cost of decompression.

### Graph optimization at export

Some of our graph analysis and shader optimization could potentially be performed when exporting the GLYF file rather than at runtime. However, we would have to distinguish between global optimizations that improve performance strictly across all systems compared to those that are user-hardware dependent.

### Cache selection

Our current cache selection heuristic evaluates the benefit of each candidate independently. However, two candidates may share upstream computations, meaning that the benefit of caching both is not necessarily the sum of their individual benefits. We could further improve our cache allocation by accounting for these dependencies and incorporating more hardware-specific estimates of computational cost.

### Texture initialization

While GLYF reduces the amount of data that needs to be downloaded, generating textures at runtime introduces additional computational overhead. We identified several opportunities to improve initialization time, including batching GPU submissions across materials, reusing compute pipelines for graphs that generate identical shaders, and avoiding unnecessary texture allocations and copies.

## References

- [Selective Caching in Procedural Texture Graphs for Path Tracing](https://diglib.eg.org/items/959136a7-5496-4392-9514-c54532cf7239)
- [Adobe Substance 3D Designer](https://www.adobe.com/products/substance3d/apps/designer.html)
- [retejs.org](https://retejs.org/)
- [Concat Uint8Arrays](https://evanhahn.com/the-best-way-to-concatenate-uint8arrays/)

## Intermediate presentations

[Milestone 1](https://docs.google.com/presentation/d/1kSE-a7E8GlXlcOGfyiqnFlyCTiz6a5FkbrlhMz86db8/edit?usp=sharing)

[Milestone 2](https://docs.google.com/presentation/d/1jEB_FED7na9hg_wHzoe47Kc4nKhnoM96dDKCW723ZO8/edit?usp=sharing)

[Milestone 3](https://docs.google.com/presentation/d/1xCTPTeCrNqcW2FZpqw30NetDifrBBs_SAQQb6q5HLwM/edit?usp=sharing)

[Final presentation](https://docs.google.com/presentation/d/1iX7kDpS5gQ2_DEAy3Vom7JnG-7XoN-2qIhKe6e1lWMY/edit?usp=sharing)
