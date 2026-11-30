// coherent uniform grid from Project1-CUDA-Flocking/src/kernel.cu
const rule1Distance = 5.0;
const rule2Distance = 3.0;
const rule3Distance = 5.0;
const rule1Scale = 0.01;
const rule2Scale = 0.1;
const rule3Scale = 0.1;
const maxSpeed = 1.0;
const dt = 0.02;
override sceneScale: f32;
override gridSideCount: i32;
const cellWidth = 2.0 * max(max(rule1Distance, rule2Distance), rule3Distance);
const emptyKey = 0xffffffffu;
override blockSize: u32;

struct Boid {
    position: vec3f,
    velocity: vec3f,
}

struct CellRange {
    start: u32,
    end: u32,
}

struct SortStep {
    size: u32,
    stride: u32,
}

@group(0) @binding(0) var<storage, read> stateIn: array<Boid>;
@group(0) @binding(1) var<storage, read_write> stateOut: array<Boid>;
@group(0) @binding(2) var<storage, read_write> cellKeys: array<vec2u>;
@group(0) @binding(3) var<storage, read_write> cellRanges: array<CellRange>;
@group(0) @binding(4) var<uniform> sortStep: SortStep;

// find the minimum coordinate of the grid
fn gridMinimum() -> f32 {
    return -cellWidth * f32(gridSideCount / 2);
}

// find the grid cell containing a position
fn gridCell(position: vec3f) -> vec3i {
    return vec3i(floor((position - vec3f(gridMinimum())) / cellWidth));
}

// convert a 3d cell to an index
fn gridIndex(cell: vec3i) -> u32 {
    return u32(cell.x + gridSideCount * (cell.y + gridSideCount * cell.z));
}

// label each particle with its array index and grid index
@compute @workgroup_size(blockSize)
fn kernComputeIndices(@builtin(global_invocation_id) id: vec3u) {
    let i = id.x;
    if (i >= arrayLength(&cellKeys)) { return; }
    if (i >= arrayLength(&stateIn)) {
        cellKeys[i] = vec2u(emptyKey, i);
        return;
    }
    cellKeys[i] = vec2u(gridIndex(gridCell(stateIn[i].position)), i);
}

// compare one pair in this stage of the bitonic sort
@compute @workgroup_size(blockSize)
fn sortIndices(@builtin(global_invocation_id) id: vec3u) {
    if (id.x >= arrayLength(&cellKeys) / 2u) { return; }
    let stride = sortStep.stride;
    let left = (id.x / stride) * (2u * stride) + id.x % stride;
    let right = left + stride;
    let a = cellKeys[left];
    let b = cellKeys[right];
    let ascending = (left & sortStep.size) == 0u;
    if ((ascending && a.x > b.x) || (!ascending && a.x < b.x)) {
        cellKeys[left] = b;
        cellKeys[right] = a;
    }
}

// find the start and end of each cell in the sorted array
@compute @workgroup_size(blockSize)
fn kernIdentifyCellStartEnd(@builtin(global_invocation_id) id: vec3u) {
    let i = id.x;
    if (i >= arrayLength(&cellKeys)) { return; }
    let cell = cellKeys[i].x;
    if (cell == emptyKey) { return; }
    if (i == 0u || cellKeys[i - 1u].x != cell) {
        cellRanges[cell].start = i;
    }
    if (i + 1u == arrayLength(&cellKeys) || cellKeys[i + 1u].x != cell) {
        cellRanges[cell].end = i + 1u;
    }
}

// move positions and velocities into grid order
@compute @workgroup_size(blockSize)
fn kernReorderCoherent(@builtin(global_invocation_id) id: vec3u) {
    if (id.x >= arrayLength(&stateIn)) { return; }
    stateOut[id.x] = stateIn[cellKeys[id.x].y];
}

// use the surrounding cells to update velocity, then move the boid
@compute @workgroup_size(blockSize)
fn kernUpdateVelNeighborSearchCoherent(@builtin(global_invocation_id) id: vec3u) {
    let i = id.x;
    if (i >= arrayLength(&stateIn)) { return; }
    let boid = stateIn[i];
    let cell = gridCell(boid.position);
    let cellCenter = cellWidth * (vec3f(cell) + vec3f(0.5)) + vec3f(gridMinimum());
    let direction = select(vec3i(1), vec3i(-1), boid.position < cellCenter);
    let start = min(vec3i(0), direction);
    let end = max(vec3i(0), direction);

    var perceivedCenter = vec3f(0.0);
    var separation = vec3f(0.0);
    var perceivedVelocity = vec3f(0.0);
    var cohesionCount = 0u;
    var alignmentCount = 0u;

    // use 2x width grids, so only check the closest 8 cells
    for (var x = start.x; x <= end.x; x++) {
        for (var y = start.y; y <= end.y; y++) {
            for (var z = start.z; z <= end.z; z++) {
                let neighborCell = cell + vec3i(x, y, z);
                if (any(neighborCell < vec3i(0)) || any(neighborCell >= vec3i(gridSideCount))) {
                    continue;
                }
                let range = cellRanges[gridIndex(neighborCell)];
                for (var j = range.start; j < range.end; j++) {
                    if (j == i) { continue; }
                    let neighbor = stateIn[j];
                    let distanceToNeighbor = distance(neighbor.position, boid.position);
                    if (distanceToNeighbor < rule1Distance) {
                        perceivedCenter += neighbor.position;
                        cohesionCount++;
                    }
                    if (distanceToNeighbor < rule2Distance) {
                        separation -= neighbor.position - boid.position;
                    }
                    if (distanceToNeighbor < rule3Distance) {
                        perceivedVelocity += neighbor.velocity;
                        alignmentCount++;
                    }
                }
            }
        }
    }

    var cohesion = vec3f(0.0);
    if (cohesionCount != 0u) {
        cohesion = (perceivedCenter / f32(cohesionCount) - boid.position) * rule1Scale;
    }
    var alignment = vec3f(0.0);
    if (alignmentCount != 0u) {
        alignment = (perceivedVelocity / f32(alignmentCount)) * rule3Scale;
    }

    var velocity = boid.velocity + cohesion + separation * rule2Scale + alignment;
    if (length(velocity) > maxSpeed) {
        velocity = normalize(velocity) * maxSpeed;
    }
    let next = boid.position + velocity * dt;
    var position = select(next, vec3f(sceneScale), next < vec3f(-sceneScale));
    position = select(position, vec3f(-sceneScale), position > vec3f(sceneScale));
    // keep the original index so the material stays with the boid
    stateOut[cellKeys[i].y] = Boid(position, velocity);
}
