fn hash(p: vec2f) -> f32 {
    return fract(sin(dot(p, vec2f(127.1, 311.7))) * 43758.5453);
}

// state.x = B (pattern), state.y = A (food)

// state.x -> rabbit 
// state.y -> carrots 
fn init(uv: vec2f, seed: f32, feed: f32, kill: f32, speed: f32) -> vec4f {
    var b = select(0.0, 1.0, hash(vec2f(currentPixel / 8)) > 0.97);//unwired 
    if (isConnected(0u)) {
        b = select(0.0, 1.0, seed > 0.5);//wired
    }
    return vec4f(b, 1.0, 0.0, 1.0);
}

fn step(uv: vec2f, seed: f32, feed: f32, kill: f32, speed: f32, state: vec4f) -> vec4f {
    // Laplacian (sides 0.2, corners 0.05) difference 
    var lap = -state.xy;
    lap += 0.2 * (sampleNeighbor(vec2i(1, 0)).xy + sampleNeighbor(vec2i(-1, 0)).xy +
                  sampleNeighbor(vec2i(0, 1)).xy + sampleNeighbor(vec2i(0, -1)).xy);
    lap += 0.05 * (sampleNeighbor(vec2i(1, 1)).xy + sampleNeighbor(vec2i(-1, 1)).xy +
                   sampleNeighbor(vec2i(1, -1)).xy + sampleNeighbor(vec2i(-1, -1)).xy);

    let rOld = state.x;
    let cOld = state.y;

    let reaction = rOld * rOld * cOld;

    let diff_rate = 0.5;

    // rabbit: + diffusion + reaction - kill 
    let rNew = rOld + (diff_rate * lap.x) + reaction - (kill + feed) * rOld;
    // carrots: + diffusion - reaction + feed
    let cNew = cOld + (2*diff_rate * lap.y) - reaction + feed * (1.0 - cOld);

    return vec4f(clamp(rNew, 0.0, 1.0), clamp(cNew, 0.0, 1.0), 0.0, 1.0);
}
