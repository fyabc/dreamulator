import * as THREE from 'three'
import { landTint } from '../celestial/land'
import { temperatureLapseCPerM } from './climateDownscale'
import { cubeBytes, extendFaces } from './cubeTextures'
import { inlandLake } from './rasterDomain'
import { isOceanCell } from './scalarLayers'
import { iceCoverage, surfaceOptics, surfaceRamp, type PaletteTables } from './surfaceComposer'
import type { CVTMesh } from './types'

// Display proxy only. Store the warmest month's freezing level above sea
// level in the unused B channel. A is its validity for coastal interpolation.
const lineMinM = -12000
const lineSpanM = 25500
export function freezingLevelM(elevationM: number, warmestC: number, rainMm: number) {
  return elevationM - warmestC / temperatureLapseCPerM(rainMm)
}

// Two passes of the separable [1,2,1] kernel (sigma ~1 cell).
// Refresh the halo each time so a cube edge is never a biome boundary.
function softenBiomes(pixels: Uint8Array, mask: Uint8Array, grid: NonNullable<CVTMesh['grid']>) {
  const side = grid.face_size + 2, stride = side * 4
  const tmp = new Uint8Array(pixels.length)
  extendFaces(mask, grid)
  for (let pass = 0; pass < 2; pass++) {
    extendFaces(pixels, grid)
    for (let i = stride; i < pixels.length - stride; i += 4) {
      if (!mask[i] || i % stride === 0 || i % stride === stride - 4) continue
      const row = Math.floor(i / stride) % side
      if (!row || row === side - 1) continue
      let r = 0, g = 0, b = 0, sum = 0
      for (let y = -1; y <= 1; y++) for (let x = -1; x <= 1; x++) {
        const j = i + y * stride + x * 4
        const w = (x ? 1 : 2) * (y ? 1 : 2)
        sum += w * mask[j]
        r += w * pixels[j]
        g += w * pixels[j+1]
        b += w * pixels[j+2]
      }
      tmp[i] = Math.round(255 * r / sum)
      tmp[i+1] = Math.round(255 * g / sum)
      tmp[i+2] = Math.round(255 * b / sum)
      tmp[i+3] = pixels[i+3]
    }
    pixels.set(tmp)
  }
  extendFaces(pixels, grid)
}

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
    const temp = cell.temperature_C ?? NaN, rain = cell.precipitation_mm ?? NaN
    const warm = cell.temperature_hottest_month_C ?? NaN
    const hasClimate = Number.isFinite(warm) && Number.isFinite(rain)
    if (hasClimate) {
      const line = freezingLevelM(cell.elevation - sea, warm, rain)
      mask[dst+2] = Math.round(255 * THREE.MathUtils.clamp((line - lineMinM) / lineSpanM, 0, 1))
      mask[dst+3] = 255
    }
    // Snow and measured ice have their own channels; do not bake them
    // into the tint that spreads to neighbouring lowlands.
    const biome = hasClimate && cell.biome === 'ice' ? 'tundra' : cell.biome ?? ''
    const rgb = landTint(biome, tables, temp, rain)
    const climate = biome && Number.isFinite(temp) && Number.isFinite(rain)
      ? landTint('', tables, temp, rain) : rgb
    for (let c = 0; c < 3; c++) pixels[dst+c] = Math.round(255 * (.65 * rgb[c] + .35 * climate[c]))
    pixels[dst+3] = Math.round(iceCoverage(cell.ice_thickness_m ?? 0)*255)
    mask[dst] = 255
  }
  softenBiomes(pixels.subarray(0,length), mask, grid)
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
vec3 satelliteRGB(vec2 p, vec4 ramp, float heightM) {
  if (ramp.a == 0.) return ramp.rgb;
  int f;
  vec2 xy = (cubeUV(p,uSurfaceAxes,f)*uSurfaceSize+1.)/(uSurfaceSize+2.);
  vec4 mask = texture(uSurface,vec3(xy,float(f+6)));
  vec4 land = mask.r > 0. ? texture(uSurface,vec3(xy,float(f)))/mask.r
    : vec4(${surfaceOptics.bare.join(',')},0.);
  vec3 rgb = land.rgb*ramp.a+ramp.rgb;
  if (mask.a > 0.) {
    float line = ${lineMinM}. + ${lineSpanM}. * mask.b / mask.a;
    float snow = ${surfaceOptics.snowMix} * smoothstep(0.,${surfaceOptics.snowFadeM}.,heightM-line);
    rgb = mix(rgb,vec3(${surfaceOptics.snow.join(',')}),snow);
  }
  float lake = smoothstep(.45,.55,mask.g);
  rgb = mix(rgb,vec3(${surfaceOptics.lake.join(',')}),lake*${surfaceOptics.lakeMix});
  return mix(rgb,vec3(${surfaceOptics.ice.join(',')}),land.a*(1.-lake)*${surfaceOptics.iceBlend});
}
// The surface rules use display RGB. Three expects linear light before shading.
vec3 surfaceLinear(vec3 rgb) {
  return mix(pow((rgb+.055)/1.055,vec3(2.4)),rgb/12.92,lessThanEqual(rgb,vec3(.04045)));
}
`
