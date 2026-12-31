import * as THREE from 'three'
import { decodeSitingMask } from './sitingMask'
import type { SitingWater } from '../../api/settlements'

// Keep the classification that was used to place the settlements. A newer
// lake mask would hide the distinction between lakes and unresolved basins.
export function sitingRiverMode(source: SitingWater | undefined, revision: string | undefined,
  changed: boolean, riverOpacity: number) {
  const matches = !!source && !!revision && source.revision === revision && !source.stale && !changed
  return {
    opacity: source ? (matches ? riverOpacity || 1 : 0) : riverOpacity,
    showLakes: !source && !!riverOpacity,
    matches,
  }
}

export const SITING_LAKE_COLOR = '#30cee7'
const lake = new THREE.Color(SITING_LAKE_COLOR)

// One texel holds four native cells. The texture is a linear byte store, so
// the six faces do not need an atlas or duplicated edges at their seams.
export function waterTexture(source: SitingWater) {
  const mask = decodeSitingMask(source)
  if (!mask) return null
  const { bytes, stride, width, height, frames, cube } = mask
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
  if (kind == 2) return vec3(${lake.r}, ${lake.g}, ${lake.b});
  if (kind == 3) return vec3(0.91, 0.50, 0.10);
  return mix(vec3(0.13, 0.19, 0.145), base, 0.42);
}
`
