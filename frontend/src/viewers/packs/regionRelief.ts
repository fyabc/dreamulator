import { generateAdaptiveTerrainScale, terrainBinIndex } from '../map/utils/colorScales'
import type { ElevationRaster } from './elevationRaster'

export const reliefStops = [
  [53, 111, 103],
  [96, 144, 111],
  [166, 184, 132],
  [206, 187, 145],
  [202, 162, 134],
  [239, 220, 192],
] as const

export function reliefRange(values: Float32Array) {
  let low = Infinity, high = -Infinity
  for (const z of values) {
    low = Math.min(low, z)
    high = Math.max(high, z)
  }
  return { low, range: Math.max(1, high - low) }
}

export type ReliefContext = { low: number; range: number; slopeScale: number; weights: Float32Array; coast: Float32Array; lakes: Uint8Array }
export type ReliefStyle = {
  overlayOnly?: boolean
  context?: ReliefContext
  shade: boolean
  contours: boolean
  water?: Uint8Array
  waterAt?: (u: number, v: number) => number
  cellM?: number
  halo?: number
}

// Only supersample pixels straddling a shoreline. Keep the binary probe mask
// and the relief raster independent of the fractional colour coverage.
function edgeCoverage(mask: Uint8Array, i: number, width: number, height: number,
  waterAt: NonNullable<ReliefStyle['waterAt']>) {
  const x = i % width, y = Math.floor(i / width), m = mask[i]
  if ((!x || mask[i - 1] === m) && (x + 1 === width || mask[i + 1] === m) &&
      (!y || mask[i - width] === m) && (y + 1 === height || mask[i + width] === m)) return
  let sea = 0, lake = 0
  for (let dy = 0; dy < 4; dy++) for (let dx = 0; dx < 4; dx++) {
    const kind = waterAt((x + (dx + .5) / 4) / width, (y + (dy + .5) / 4) / height)
    if (kind === 1) sea++
    if (kind === 2) lake++
  }
  return { sea: sea / 16, lake: lake / 16 }
}

// Local contrast affects the picture only. Probe and Carto keep the original metres.
export function paintRelief(
  canvas: HTMLCanvasElement,
  raster: ElevationRaster,
  min: number,
  max: number,
  sea: number,
  style?: ReliefStyle,
) {
  const { width, height, values } = raster
  const halo = style?.halo ?? 0
  canvas.width = width - 2 * halo
  canvas.height = height - 2 * halo
  const ctx = canvas.getContext('2d')!
  const image = ctx.createImageData(width, height)
  const lut = generateAdaptiveTerrainScale(min, max, sea)
  const bins = lut.length / 4 - 1
  const local = style?.water
  const context = style?.context
  const { low, range } = context ?? (local ? reliefRange(values) : { low: 0, range: 1 })
  const contour = Math.max(1, 10 ** Math.floor(Math.log10(range / 12)))
  const step = [1, 2, 5, 10].map((n) => n * contour).find((n) => n >= range / 36) ?? contour
  for (let i = 0; i < values.length; i++) {
    const z = values[i]
    const offset = 4 * terrainBinIndex(z, min, max, sea, bins)
    let r = lut[offset],
      g = lut[offset + 1],
      b = lut[offset + 2]
    const left = i % width === 0 ? z : values[i - 1],
      top = i < width ? z : values[i - width]
    const coast = context?.coast[i] ?? 0
    const water = local ? local[i] : context?.lakes[i] ? 2 : Number(Math.abs(coast) >= .5 ? coast > 0 : z < sea)
    const amount = local ? 1 : context?.weights[i] ?? 0
    const edge = local && style?.waterAt && edgeCoverage(local, i, width, height, style.waterAt)
    const ocean = edge?.sea ?? Number(water === 1)
    const lake = edge?.lake ?? Number(water === 2)
    const wet = ocean + lake
    if (wet < 1 && (amount || style?.shade)) {
      const localTint = Math.max(0, (z - low) / range)
      const worldTint = Math.sqrt(Math.min(1, Math.max(0, (z - sea) / Math.max(1, max - sea))))
      const t = Math.min(1, amount * localTint + (1 - amount) * worldTint) * (reliefStops.length - 1)
      const j = Math.min(reliefStops.length - 2, Math.floor(t)),
        f = t - j
      const strength = style?.shade ? 1 : amount
      r += (reliefStops[j][0] * (1 - f) + reliefStops[j + 1][0] * f - r) * strength
      g += (reliefStops[j][1] * (1 - f) + reliefStops[j + 1][1] * f - g) * strength
      b += (reliefStops[j][2] * (1 - f) + reliefStops[j + 1][2] * f - b) * strength
    }
    if (wet < 1 && style?.shade) {
      const cellM = style.cellM ?? (max - min) / width
      const localScale = context ? context.slopeScale * cellM : Math.max(1, range * 4 / width)
      const gradient = (2 * z - left - top) / (amount * localScale + (1 - amount) * Math.max(1, cellM * .3))
      const light = 0.56 * Math.tanh(gradient)
      r += light * (light > 0 ? 250 - r : r * 0.76)
      g += light * (light > 0 ? 250 - g : g * 0.76)
      b += light * (light > 0 ? 240 - b : b * 0.76)
    }
    const contourLine = local && !water && style?.contours &&
      (Math.floor(z / step) !== Math.floor(left / step) || Math.floor(z / step) !== Math.floor(top / step))
    if (contourLine) {
      r *= 0.86
      g *= 0.86
      b *= 0.86
    }
    const transparent = style?.overlayOnly && !contourLine
    if (wet && (local || context)) {
      const alpha = transparent ? wet : 1
      r = (r * (alpha - wet) + 51 * ocean + 91 * lake) / alpha
      g = (g * (alpha - wet) + 111 * ocean + 160 * lake) / alpha
      b = (b * (alpha - wet) + 184 * wet) / alpha
    }
    image.data[4 * i] = r
    image.data[4 * i + 1] = g
    image.data[4 * i + 2] = b
    image.data[4 * i + 3] = transparent ? wet * 255 : 255
  }
  ctx.putImageData(image, -halo, -halo)
}
