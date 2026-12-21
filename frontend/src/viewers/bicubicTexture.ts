/**
 * Bicubic magnification for small equirectangular planet textures.
 *
 * The stellar-system view deliberately composes planets from a coarse
 * 512×256 surface picture to keep the page cheap. Bilinear magnification of
 * that texture still shows a step grid on close-up because each texel becomes
 * a flat plateau with only a one-texel ramp between neighbours. This GLSL
 * helper adds Catmull-Rom bicubic sampling (four weighted bilinear taps) when
 * the texture is magnified, and falls back to ordinary (mipmapped) sampling
 * when it is minified, so the overview view and the polar anisotropic path
 * keep their existing behaviour and no extra texture memory is allocated.
 */

export const BICUBIC_TEXTURE_FUNCTIONS = /* glsl */ `
vec4 cubicWeight(float v) {
  vec4 n = vec4(1.0, 2.0, 3.0, 4.0) - v;
  vec4 s = n * n * n;
  float x = s.x;
  float y = s.y - 4.0 * s.x;
  float z = s.z - 4.0 * s.y + 6.0 * s.x;
  float w = 6.0 - x - y - z;
  return vec4(x, y, z, w) * (1.0 / 6.0);
}

vec4 bicubicSample(sampler2D tex, vec2 uv) {
  vec2 texSize = vec2(textureSize(tex, 0));
  vec2 invTexSize = 1.0 / texSize;
  vec2 texCoord = uv * texSize - 0.5;
  vec2 fxy = fract(texCoord);
  texCoord -= fxy;
  vec4 xCubic = cubicWeight(fxy.x);
  vec4 yCubic = cubicWeight(fxy.y);
  vec4 c = texCoord.xxyy + vec2(-0.5, 1.5).xyxy;
  vec4 s = vec4(xCubic.xz + xCubic.yw, yCubic.xz + yCubic.yw);
  vec4 offset = c + vec4(xCubic.yw, yCubic.yw) / s;
  offset *= invTexSize.xxyy;
  vec4 sample0 = texture2D(tex, offset.xz);
  vec4 sample1 = texture2D(tex, offset.yz);
  vec4 sample2 = texture2D(tex, offset.xw);
  vec4 sample3 = texture2D(tex, offset.yw);
  float sx = s.x / (s.x + s.y);
  float sy = s.z / (s.z + s.w);
  return mix(mix(sample3, sample2, sx), mix(sample1, sample0, sx), sy);
}

vec4 bicubicMapSample(sampler2D tex, vec2 uv) {
  vec2 footprint = fwidth(uv) * vec2(textureSize(tex, 0));
  float magnify = 1.0 - smoothstep(0.75, 1.35, max(footprint.x, footprint.y));
  vec4 linear = texture2D(tex, uv);
  if (magnify <= 0.001) return linear;
  return mix(linear, bicubicSample(tex, uv), magnify);
}
`

/** Replace the basic material's map lookup with the magnify-aware bicubic sample. */
export function applyBicubicMapSampling(shader: { fragmentShader: string }): void {
  shader.fragmentShader = BICUBIC_TEXTURE_FUNCTIONS + shader.fragmentShader.replace(
    '#include <map_fragment>',
    /* glsl */ `
#ifdef USE_MAP
  vec4 sampledDiffuseColor = bicubicMapSample(map, vMapUv);
  diffuseColor *= sampledDiffuseColor;
#endif
`,
  )
}
