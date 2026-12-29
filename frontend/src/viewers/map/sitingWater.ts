import * as THREE from 'three'
import { unzlibSync } from 'fflate'
import type { SitingWater } from '../../api/settlements'

// One texel holds four native cells. The texture is a linear byte store, so
// the six faces do not need an atlas or duplicated edges at their seams.
export function waterTexture(source: SitingWater) {
  const { width, height, projection, frames, zlib_base64: data } = source
  const cube = projection === 'eac-v1'
  const length = Math.ceil(width * height * (cube ? 6 : 1) / 4)
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
      (cube ? width !== height || width > 2560 || !Array.isArray(frames) || frames.length !== 6 ||
        frames.some(frame => !Array.isArray(frame) || frame.length !== 3 ||
          frame.some(row => !Array.isArray(row) || row.length !== 3 || !row.every(Number.isFinite)))
        : projection !== 'equirectangular' || width !== height * 2 || width > 16384)) return null
  const stride = Math.max(4096, Math.ceil(Math.sqrt(length)))
  const bytes = new Uint8Array(stride * Math.ceil(length / stride))
  try {
    const compressed = Uint8Array.from(atob(data), c => c.charCodeAt(0))
    const raw = unzlibSync(compressed, { out: bytes.subarray(0, length) })
    if (raw.length !== length) return null
  } catch {
    return null
  }
  const texture = new THREE.DataTexture(bytes, stride, bytes.length / stride, THREE.RedFormat)
  texture.needsUpdate = true
  const basis = Array.from({ length: 6 }, (_, i) => {
    const mat = new THREE.Matrix3()
    if (cube && frames) mat.fromArray(frames[i].flat()).transpose()
    return mat
  })
  return { texture, basis, size: new THREE.Vector3(width, height, cube ? 6 : 1) }
}

export const sitingUniforms = () => ({
  u_water: { value: null },
  u_waterSize: { value: new THREE.Vector3() },
  u_waterBasis: { value: Array.from({ length: 6 }, () => new THREE.Matrix3()) },
})

export const sitingGLSL = /* glsl */ `
uniform sampler2D u_water;
uniform vec3 u_waterSize;
uniform mat3 u_waterBasis[6];

int sitingClass(vec2 uv) {
  ivec2 size = ivec2(u_waterSize.xy);
  int face = 0;
  vec2 cell = vec2(uv.x, 1.0 - uv.y);
  if (u_waterSize.z > 1.0) {
    vec2 angle = (uv - 0.5) * vec2(6.28318530718, 3.14159265359);
    vec3 direction = vec3(cos(angle.x) * cos(angle.y), sin(angle.x) * cos(angle.y), sin(angle.y));
    vec3 local = u_waterBasis[0] * direction;
    for (int i = 1; i < 6; ++i) {
      vec3 candidate = u_waterBasis[i] * direction;
      if (candidate.x > local.x) { local = candidate; face = i; }
    }
    cell = 0.5 + atan(local.yz / local.x) * 0.63661977237;
  }
  ivec2 xy = clamp(ivec2(cell * vec2(size)), ivec2(0), size - 1);
  int id = (face * size.y + xy.y) * size.x + xy.x;
  int stride = textureSize(u_water, 0).x;
  ivec2 address = ivec2((id / 4) % stride, (id / 4) / stride);
  int bits = int(texelFetch(u_water, address, 0).r * 255.0 + 0.5);
  return (bits >> ((id % 4) * 2)) & 3;
}
vec3 sitingColor(vec2 uv, vec3 base) {
  int kind = sitingClass(uv);
  if (kind == 1) return vec3(0.012, 0.074, 0.21);
  if (kind == 2) return vec3(0.03, 0.62, 0.8);
  if (kind == 3) return vec3(0.91, 0.50, 0.10);
  return mix(vec3(0.13, 0.19, 0.145), base, 0.42);
}
`
