fn bricksRand(x: f32) -> f32 {
    return fract(sin(x * 78.233) * 43758.5453);
}

fn node(uv: vec2f, p_uv: vec2f, scale: vec2f) -> f32 {
    let s = max(floor(scale), vec2f(1.0));

    let row = floor(p_uv.y * s.y) / s.y;
    let shiftedX = p_uv.x + bricksRand(row) * 10.0;

    var column = floor(shiftedX * s.x);
    column = column - s.x * floor(column / s.x); // wrap 

    return bricksRand(column / s.x + row * 13.0);
}
