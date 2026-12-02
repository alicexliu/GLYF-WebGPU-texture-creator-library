struct Camera {
    viewProjection: mat4x4f,
    spriteScale: vec2f,
    textureRegion: vec4f,
}

struct Boid {
    position: vec3f,
    velocity: vec3f,
}

struct VertexOutput {
    @builtin(position) position: vec4f,
    @location(0) uv: vec2f,
    @location(1) velocity: vec3f,
}

@group(0) @binding(0) var<uniform> camera: Camera;
@group(0) @binding(1) var<storage, read> boids: array<Boid>;
@group(1) @binding(0) var albedo: texture_2d<f32>;
@group(1) @binding(1) var albedoSampler: sampler;

const corners = array(
    vec2f(0, 0), vec2f(0, 1), vec2f(1, 0),
    vec2f(1, 0), vec2f(0, 1), vec2f(1, 1),
);

// draw points as small quads so they have texture coordinates
@vertex
fn vertex(@builtin(vertex_index) vertexIndex: u32, @builtin(instance_index) instanceIndex: u32) -> VertexOutput {
    let boid = boids[instanceIndex];
    let uv = corners[vertexIndex];
    let center = camera.viewProjection * vec4f(boid.position, 1.0);
    let offset = (uv * 2.0 - 1.0) * vec2f(1.0, -1.0) * camera.spriteScale * center.w;
    let textureUV = uv * camera.textureRegion.xy + camera.textureRegion.zw;
    return VertexOutput(center + vec4f(offset, 0.0, 0.0), textureUV, boid.velocity);
}

// sample the material and tint it by velocity
@fragment
fn textured(in: VertexOutput) -> @location(0) vec4f {
    let color = textureSample(albedo, albedoSampler, in.uv);
    let tint = abs(in.velocity + vec3f(0.3));
    return vec4f(color.rgb * (vec3f(0.5) + 0.5 * tint), color.a);
}
