import { generateAdaptiveTerrainScale, terrainBinIndex } from '../map/utils/colorScales'
import type { ElevationRaster } from './elevationRaster'

export type ReliefStyle = { shade: boolean; contours: boolean; water?: Uint8Array; cellM?: number; halo?: number }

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
  let low = Infinity,
    high = -Infinity
  if (local)
    for (const z of values) {
      low = Math.min(low, z)
      high = Math.max(high, z)
    }
  const range = Math.max(1, high - low)
  const contour = Math.max(1, 10 ** Math.floor(Math.log10(range / 12)))
  const step = [1, 2, 5, 10].map((n) => n * contour).find((n) => n >= range / 36) ?? contour
  const stops = [
    [53, 111, 103],
    [96, 144, 111],
    [166, 184, 132],
    [206, 187, 145],
    [202, 162, 134],
    [239, 220, 192],
  ]
  for (let i = 0; i < values.length; i++) {
    const z = values[i]
    const offset = 4 * terrainBinIndex(z, min, max, sea, bins)
    let r = lut[offset],
      g = lut[offset + 1],
      b = lut[offset + 2]
    const left = i % width === 0 ? z : values[i - 1],
      top = i < width ? z : values[i - width]
    const water = local ? local[i] : Number(z < sea)
    if (local && water) {
      r = water === 1 ? 51 : 91
      g = water === 1 ? 111 : 160
      b = 184
    } else if (!water && (local || style?.shade)) {
      const t = Math.min(
        4.999,
        Math.max(
          0,
          local ? ((z - low) / range) * 5 : Math.sqrt(Math.max(0, (z - sea) / Math.max(1, max - sea))) * 5,
        ),
      )
      const j = Math.floor(t),
        f = t - j
      r = stops[j][0] * (1 - f) + stops[j + 1][0] * f
      g = stops[j][1] * (1 - f) + stops[j + 1][1] * f
      b = stops[j][2] * (1 - f) + stops[j + 1][2] * f
    }
    if (!water && style?.shade) {
      const gradient =
        (2 * z - left - top) /
        (local ? Math.max(1, (range / width) * 4) : Math.max(1, (style.cellM ?? (max - min) / width) * 0.3))
      const light = 0.56 * Math.tanh(gradient)
      r += light * (light > 0 ? 250 - r : r * 0.76)
      g += light * (light > 0 ? 250 - g : g * 0.76)
      b += light * (light > 0 ? 240 - b : b * 0.76)
    }
    if (
      local &&
      !water &&
      style?.contours &&
      (Math.floor(z / step) !== Math.floor(left / step) || Math.floor(z / step) !== Math.floor(top / step))
    ) {
      r *= 0.86
      g *= 0.86
      b *= 0.86
    }
    image.data[4 * i] = r
    image.data[4 * i + 1] = g
    image.data[4 * i + 2] = b
    image.data[4 * i + 3] = 255
  }
  ctx.putImageData(image, -halo, -halo)
}
