import { useEffect, useMemo } from 'react'
import { useWaterOverview } from '../packs/useWaterOverview'
import { cubeProjectionGLSL } from './cubeProjection'
import * as THREE from 'three'
import type { Overview } from '../packs/regionOverview'
import { useMapDisplaySettings } from '../../stores/mapDisplaySettings'
import type { SettlementDocument } from '../../api/settlements'
import { sitingRiverMode, SITING_LAKE_COLOR } from './sitingWater'
import { WATER_COLOR } from './globalRivers'
import type { MapMetadata } from './types'

/** Keep the six native bit planes packed. A 2560 face set needs only 4.7 MiB. */
function lakeTexture({ lakes, size, frames }: Overview) {
  const width = 2048
  const height = Math.ceil(lakes.length / width)
  const pixels = new Uint8Array(width * height)
  pixels.set(lakes)
  const texture = new THREE.DataTexture(pixels, width, height, THREE.RedFormat)
  texture.needsUpdate = true
  return { texture, size, axes: new Float32Array(frames.flat(2)) }
}

export function useGlobalWater(world: string | undefined, planet: string | null | undefined,
  branch: string | null, meta: MapMetadata | null | undefined, layers: { rivers: number; settlements: number },
  settlements: SettlementDocument | null) {
  const parent = meta?.water_overview
  const radius = meta?.radius_km
  const inspect = useMapDisplaySettings(state => state.showSitingWater)
  const source = inspect && layers.settlements > 0 && settlements?.planet.id === planet
    ? settlements?.sitingWater : undefined
  const mode = sitingRiverMode(source, parent, !!settlements?.water_update_available, layers.rivers)
  const visible = Boolean(parent && radius && world && planet && mode.opacity)
  const query = useWaterOverview(world, planet, branch, parent, radius, visible)
  const mask = visible ? query.data : undefined
  const lake = useMemo(() => mode.showLakes && mask ? lakeTexture(mask) : undefined, [mode.showLakes, mask])
  useEffect(() => () => lake?.texture.dispose(), [lake])
  return {
    visible, loading: query.isFetching, error: query.isError, retry: query.refetch,
    rivers: mask,
    opacity: mode.opacity,
    sitingRivers: mode.matches && !!mask,
    riverColor: mode.matches ? SITING_LAKE_COLOR : WATER_COLOR,
    lake: lake && { ...lake, opacity: layers.rivers },
  }
}

export type GlobalWater = ReturnType<typeof useGlobalWater>
export type LakeLayer = GlobalWater['lake']

export function lakeUniforms(layer?: LakeLayer) {
  return {
    uLakeColor: { value: new THREE.Color(WATER_COLOR) },
    uLakeBits: { value: layer?.texture ?? null },
    uLakeOpacity: { value: layer?.opacity ?? 0 },
    uLakeSize: { value: layer?.size ?? 0 },
    uLakeAxes: { value: layer?.axes ?? new Float32Array(54) },
  }
}

// Same face order, angular projection and little-endian bits as readOverview.lakeAt.
// Work in geographic coordinates so the dateline and poles are not texture seams.
export const lakeGLSL = `
uniform vec3 uLakeColor;
${cubeProjectionGLSL}
uniform highp sampler2D uLakeBits;
uniform float uLakeOpacity;
uniform int uLakeSize;
uniform vec3 uLakeAxes[18];
float lakeCell(int face, ivec2 pos) {
  ivec2 xy = clamp(pos, ivec2(0), ivec2(uLakeSize-1));
  int bit = xy.y * uLakeSize + xy.x;
  int addr = face * ((uLakeSize*uLakeSize + 7) / 8) + bit / 8;
  int w = textureSize(uLakeBits, 0).x;
  int bits = int(texelFetch(uLakeBits, ivec2(addr % w, addr / w), 0).r * 255. + .5);
  return float((bits >> (bit & 7)) & 1);
}
float lakeSample(vec2 uv) {
  vec2 p = (uv - 0.5) * vec2(6.28318530718, 3.14159265359);
  int face;
  vec2 cell = cubeUV(p, uLakeAxes, face) * float(uLakeSize) - .5;
  ivec2 ij = ivec2(floor(cell));
  vec2 t = fract(cell);
  float top = mix(lakeCell(face, ij), lakeCell(face, ij + ivec2(1,0)), t.x);
  float bottom = mix(lakeCell(face, ij + ivec2(0,1)), lakeCell(face, ij + ivec2(1,1)), t.x);
  // Retain diagonal contacts (the saddle is exactly 0.5).
  return smoothstep(.29, .55, mix(top, bottom, t.y));
}
vec3 lakeTint(vec2 uv, vec3 base) {
  vec2 dx = dFdx(uv), dy = dFdy(uv);
  vec2 a = (dx + dy) * .25, b = (dx - dy) * .25;
  float cover = (lakeSample(uv+a) + lakeSample(uv-a) + lakeSample(uv+b) + lakeSample(uv-b)) * .25;
  // Approximate native cells per screen pixel on the sphere. Only attenuate
  // occupied pixels; never dilate a lake across dry land or merge basins.
  vec2 metric = vec2(4. * cos((uv.y - .5) * 3.14159265), 2.) * float(uLakeSize);
  float farWeight = smoothstep(.35, 1.1, max(length(dx * metric), length(dy * metric)));
  if (cover > 0. && farWeight > 0.) {
    float support = (lakeSample(uv+dx) + lakeSample(uv-dx) + lakeSample(uv+dy) + lakeSample(uv-dy)) * .25;
    cover *= mix(1., smoothstep(.25, .78, support) * smoothstep(.08, .55, cover), farWeight);
  }
  return mix(base, uLakeColor, cover * uLakeOpacity);
}
`

export function tintLakeGlobe(shader: THREE.WebGLProgramParametersWithUniforms, layer: LakeLayer) {
  Object.assign(shader.uniforms, lakeUniforms(layer))
  shader.fragmentShader = lakeGLSL + shader.fragmentShader.replace('#include <map_fragment>',
    '#include <map_fragment>\n diffuseColor.rgb = lakeTint(vMapUv, diffuseColor.rgb);')
}
