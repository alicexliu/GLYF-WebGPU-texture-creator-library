fn node(uv: vec2f, x: f32, inMin: f32, inMax: f32, outMin: f32, outMax: f32, clampOut: u32) -> f32 {
    let range = inMax - inMin;
    var t = select((x - inMin) / range, 0.0, range == 0.0);
    if (clampOut != 0u) {
        t = clamp(t, 0.0, 1.0);
    }
    return mix(outMin, outMax, t);
}
