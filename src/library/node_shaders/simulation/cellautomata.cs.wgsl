fn init(uv: vec2f, seed: f32) -> vec4f { return vec4f(seed, 0, 0, 0); }

// temp 
fn step(uv: vec2f, seed: f32, state: vec4f) -> vec4f { 
    return vec4f(fract(state.x + 0.005), 0.0, 0.0, 1.0); 
}