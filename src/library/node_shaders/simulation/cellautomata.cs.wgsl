// fn init(uv: vec2f, seed: f32) -> vec4f { return vec4f(seed, 0, 0, 0); }

// // temp 
// fn step(uv: vec2f, seed: f32, state: vec4f) -> vec4f { 
//     return vec4f(fract(state.x + 0.005), 0.0, 0.0, 1.0); 
// }


fn hash(p: vec2f) -> f32 {
    return fract(sin(dot(p, vec2f(127.1, 311.7))) * 43758.5453);
}

// state.x = 1 alive, 0 dead
fn init(uv: vec2f, seed: f32) -> vec4f {
    var alive = hash(uv * 512.0) > 0.7; // unwired: use hash
    if (isConnected(0u)) {
        alive = seed > 0.5; // wired:use texture 
    }
    return vec4f(select(0.0, 1.0, alive), 0.0, 0.0, 1.0);
}

fn step(uv: vec2f, seed: f32, state: vec4f) -> vec4f {
    var neighbors = 0.0;
    for (var y = -1; y <= 1; y++) {
        for (var x = -1; x <= 1; x++) {
            if (x == 0 && y == 0) { continue; }
            neighbors += sampleNeighbor(vec2i(x, y)).x;
        }
    }
    let n = i32(round(neighbors));
    let alive = state.x > 0.5; // current state

    if (alive) {
        // survival: 2 or 3 neighbors
        if (n == 2 || n == 3) {
            return vec4f(1.0, 0.0, 0.0, 1.0);
        }
    } else {
        // birth: 3 neighbors
        if (n == 3) {
            return vec4f(1.0, 0.0, 0.0, 1.0);
        }
    }
    // dead
    return vec4f(0.0, 0.0, 0.0, 1.0);
}