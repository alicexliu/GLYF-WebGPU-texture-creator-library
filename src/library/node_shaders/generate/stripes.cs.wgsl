fn node(uv: vec2f, p_uv: vec2f, count: f32, width: f32) -> f32 {
    let repeated = fract(p_uv.x * count);
    return select(0.0, 1.0, repeated < width);
}
