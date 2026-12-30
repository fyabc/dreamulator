import * as THREE from 'three'
import { landTint } from '../celestial/land'
import { cubeBytes, extendFaces } from './cubeTextures'
import { inlandLake } from './rasterDomain'
import { isOceanCell } from './scalarLayers'
import { iceCoverage, surfaceOptics, surfaceRamp, type PaletteTables } from './surfaceComposer'
import type { CVTMesh } from './types'

/** The first six slices hold land colour and ice. The next six hold
 * interpolation weights and the lake mask. Land colour is premultiplied
 * by the dry weight so neither seawater nor missing tints bleed inland. */
export function surfaceFaces(mesh: CVTMesh, sea: number, tables: PaletteTables) {
  const { grid, cells } = mesh
  if (!grid || cells.length !== 6 * grid.face_size ** 2) throw new Error('Invalid surface dimensions')
  const n = grid.face_size, side = n+2, length = 6 * side * side * 4
  const pixels = new Uint8Array(2 * length)
  const mask = pixels.subarray(length)
  for (const cell of cells) {
    if (isOceanCell(cell, sea)) continue
    const i = cell.id
    const dst = 4 * ((Math.floor(i/(n*n))*side + Math.floor(i/n)%n + 1)*side + i%n + 1)
    if (inlandLake(cell)) {
      mask[dst+1] = 255
      continue
    }
    const rgb = landTint(cell.biome ?? '', tables, cell.temperature_C ?? NaN, cell.precipitation_mm ?? NaN)
    for (let c = 0; c < 3; c++) pixels[dst+c] = Math.round(rgb[c]*255)
    pixels[dst+3] = Math.round(iceCoverage(cell.ice_thickness_m ?? 0)*255)
    mask[dst] = 255
  }
  extendFaces(pixels.subarray(0,length), grid)
  extendFaces(mask, grid)
  const tex = cubeBytes(pixels, side, THREE.RGBAFormat, 2)
  tex.magFilter = tex.minFilter = THREE.LinearFilter
  return { tex, axes: new Float32Array(grid.frames.flat(2)), size: n }
}

export function surfacePalette(offset: number, scale: number, sea: number) {
  const bytes = new Uint8Array(65536 * 4)
  for (let i = 0; i < 65536; i++) {
    const rgba = surfaceRamp(offset + i * scale - sea)
    for (let c = 0; c < 4; c++) bytes[4*i+c] = Math.round(rgba[c]*255)
  }
  const palette = new THREE.DataTexture(bytes, 256, 256)
  palette.needsUpdate = true
  return palette
}

export const surfaceGLSL = `
uniform highp sampler2DArray uSurface;
uniform vec3 uSurfaceAxes[18];
uniform float uSurfaceSize;
vec3 satelliteRGB(vec2 p, vec4 ramp) {
  if (ramp.a == 0.) return ramp.rgb;
  int f;
  vec2 xy = (cubeUV(p,uSurfaceAxes,f)*uSurfaceSize+1.)/(uSurfaceSize+2.);
  vec2 mask = texture(uSurface,vec3(xy,float(f+6))).rg;
  vec4 land = mask.r > 0. ? texture(uSurface,vec3(xy,float(f)))/mask.r
    : vec4(${surfaceOptics.bare.join(',')},0.);
  vec3 rgb = land.rgb*ramp.a+ramp.rgb;
  float lake = smoothstep(.45,.55,mask.g);
  rgb = mix(rgb,vec3(${surfaceOptics.lake.join(',')}),lake*${surfaceOptics.lakeMix});
  return mix(rgb,vec3(${surfaceOptics.ice.join(',')}),land.a*(1.-lake)*${surfaceOptics.iceBlend});
}
// The surface rules use display RGB. Three expects linear light before shading.
vec3 surfaceLinear(vec3 rgb) {
  return mix(pow((rgb+.055)/1.055,vec3(2.4)),rgb/12.92,lessThanEqual(rgb,vec3(.04045)));
}
`
