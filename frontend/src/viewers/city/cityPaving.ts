/** Largest clear square in a small plan mask, in pixels. Parcels can be
 * concave or split across a street, so their centroid is not a safe centre. */
export function inlaySite(alpha: Uint8ClampedArray, size: number): [number, number, number] {
  const row = new Uint16Array(size + 1)
  let x = 0, y = 0, width = 0
  for (let j = 1; j <= size; j++) {
    let diagonal = 0
    for (let i = 1; i <= size; i++) {
      const above = row[i]
      row[i] = alpha[((j - 1) * size + i) * 4 - 1] >= 230
        ? 1 + Math.min(above, row[i - 1], diagonal) : 0
      diagonal = above
      if (row[i] > width) {
        width = row[i]
        x = i - width / 2
        y = j - width / 2
      }
    }
  }
  return [x, y, width]
}

/** Shared sRGB stonework in east/north city metres. Fade joints and inlays
 * independently as the footprint of a pixel grows at grazing angles. */
export const PLAZA_GLSL = `
vec3 plazaStone(vec2 xy, vec3 inlay) {
    vec2 p = mat2(0.8, -0.6, 0.6, 0.8) * xy;
    vec2 footprint = max(fwidth(p), vec2(0.001));
    float span = max(footprint.x, footprint.y);
    vec2 block = p / vec2(0.96, 0.48);
    block.x += mod(floor(block.y), 2.0) * 0.5;
    vec2 joint = (0.5 - abs(fract(block) - 0.5)) * vec2(0.96, 0.48);
    vec2 gaps = 1.0 - smoothstep(vec2(0.0), vec2(0.016) + footprint, joint);
    vec3 h = fract(floor(block).xyx * vec3(0.1031, 0.1030, 0.0973));
    h += dot(h, h.yzx + 33.33);
    float tone = fract((h.x + h.y) * h.z) - 0.5;
    float closeUp = 1.0 - smoothstep(0.055, 0.27, span);
    vec3 stone = vec3(0.765, 0.732, 0.675) + tone * vec3(0.10, 0.115, 0.14) * closeUp;
    // Sparse slate runners with limestone trim and a compass in the main plaza.
    vec2 centre = xy - inlay.xy;
    float d = abs(mod(centre.y + 7.2, 14.4) - 7.2);
    float aa = clamp(span * 0.5, 0.01, 0.2);
    float trim = 1.0 - smoothstep(0.43 - aa, 0.43 + aa, d);
    float slate = 1.0 - smoothstep(0.28 - aa, 0.28 + aa, d);
    float visible = 1.0 - smoothstep(0.25, 1.35, span);
    stone += vec3(0.09, 0.09, 0.08) * trim * visible;
    stone = mix(stone, vec3(0.52, 0.54, 0.54), slate * visible);
    float r = length(centre);
    if (inlay.z > 0.0 && r < inlay.z + aa) {
        float radius = inlay.z;
        vec2 q = abs(centre);
        vec3 dark = vec3(0.30, 0.37, 0.40);
        vec3 light = vec3(0.91, 0.86, 0.74);
        vec3 ochre = vec3(0.73, 0.51, 0.29);
        float rays = min(max(q.x,q.y) + 3.0 * min(q.x,q.y),
                         (q.x + q.y + 3.0 * abs(q.x - q.y)) * 0.92);
        vec3 rose = mix(q.x > q.y ? dark : ochre, light,
            smoothstep(0.76 * radius - aa, 0.76 * radius + aa, rays));
        rose = mix(rose, dark, smoothstep(0.81 * radius - aa, 0.81 * radius + aa, r));
        rose = mix(rose, ochre, 1.0 - smoothstep(0.02 * radius, 0.02 * radius + aa, abs(r - radius * 0.90)));
        stone = mix(stone, rose + tone * 0.035 * closeUp, 1.0 - smoothstep(radius - aa, radius + aa, r));
    }
    return stone * (1.0 - 0.26 * max(gaps.x, gaps.y) * closeUp);
}
`
