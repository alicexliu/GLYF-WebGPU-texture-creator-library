fn hash(p: vec2f) -> f32 {
    return fract(sin(dot(p, vec2f(127.1, 311.7))) * 43758.5453);
}

fn toCellStart(s: i32) -> vec2i {
    return (currentPixel / s) * s - currentPixel;
}

fn toIndex(v: f32, n: u32) -> u32 {
    return u32(round(v * f32(n))) % n;
}

fn init(uv: vec2f, seed: f32, states: u32, threshold: u32, cellSize: u32, speed: f32) -> vec4f {
    let n = max(states, 2u);
    let s = i32(max(cellSize, 1u));
    // unwired
    var k = u32(hash(vec2f(currentPixel / s)) * f32(n)) % n;
    // wired
    if (isConnected(0u)) {
        k = u32(clamp(seed, 0.0, 0.999) * f32(n));
    }
    return vec4f(f32(k) / f32(n), 0.0, 0.0, 1.0); // 0-n -> 0-1
}

fn step(uv: vec2f, seed: f32, states: u32, threshold: u32, cellSize: u32, speed: f32, state: vec4f) -> vec4f {
    let n = max(states, 2u);
    let s = i32(max(cellSize, 1u));
    let start = toCellStart(s);

    let k = toIndex(sampleNeighbor(start).x, n); // current state
    let next = (k + 1u) % n;

    // count neighbors alr in next state
    var count = 0u;
    for (var y = -1; y <= 1; y++) {
        for (var x = -1; x <= 1; x++) {
            if (x == 0 && y == 0) { continue; }
            if (toIndex(sampleNeighbor(start + vec2i(x, y) * s).x, n) == next) {
                count++;
            }
        }
    }

    // next if count > threshold
    let result = select(k, next, count >= max(threshold, 1u));
    return vec4f(f32(result) / f32(n), 0.0, 0.0, 1.0);
}
