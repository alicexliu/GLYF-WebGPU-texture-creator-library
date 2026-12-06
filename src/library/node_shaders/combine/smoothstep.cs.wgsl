fn node(uv: vec2f, edge0: f32, edge1: f32, x: f32) -> f32 {
    return smoothstep(edge0, edge1, x);
}
