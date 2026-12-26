import type { PaletteTables } from '../map/surfaceComposer.ts'

type RGB = [number, number, number]
const fallback: RGB = [0.42, 0.4, 0.3]

function blend(a: RGB, b: RGB, weight: number): RGB {
  const t = Math.max(0, Math.min(1, weight))
  return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]), a[2] + t * (b[2] - a[2])]
}

export function biomeTint(name: string, tables: PaletteTables): RGB | undefined {
  const p = tables.reflectance
  if (p[name]) return p[name]
  if (tables.whittaker[name]) {
    const rgb = parseInt(tables.whittaker[name].slice(1), 16)
    return [((rgb >> 16) & 255) / 255, ((rgb >> 8) & 255) / 255, (rgb & 255) / 255]
  }
}

/** Only a continuous colour ramp for missing reflectance. Never assign a biome
 * or modify the climate. The ramp is anchored in the active satellite palette. */
export function landTint(name: string, tables: PaletteTables, tempC: number, rainMm: number): RGB {
  const known = biomeTint(name, tables)
  if (known) return known
  const p = tables.reflectance
  const grass = p.temperate_grassland ?? p.grassland ?? fallback
  if (!Number.isFinite(tempC) || !Number.isFinite(rainMm)) return grass
  const warm = (tempC - 12) / 12
  const sand = blend(p.temperate_desert ?? grass, p.tropical_desert ?? grass, warm)
  const forest = blend(p.temperate_forest ?? grass, p.tropical_rainforest ?? grass, warm)
  const moisture = rainMm / Math.max(450, 540 + 25 * tempC)
  const soil = blend(sand, grass, (moisture - 0.1) / 0.4)
  const canopy = blend(p.boreal_forest ?? forest, forest, tempC / 10)
  const land = blend(soil, canopy, (moisture - 0.5) / 0.7)
  const frost = blend(p.tundra ?? grass, p.polar_ice ?? grass, (-tempC - 7) / 8)
  return blend(land, frost, -tempC / 7)
}

/** Smooth reflectance and optional visible ice fraction, never the coastline.
 * Longitude wraps and the east-west footprint grows towards the poles to keep
 * the same ground scale. Retain only the rows needed by the vertical pass. */
export function softenLand(
  rgb: Float32Array, width: number, height: number, land: Uint8Array,
  surface?: { iceCover: Float32Array; cellCount: number },
) {
  // Half a mean model-cell spacing in equatorial pixels. The explorer's
  // low-resolution field keeps its original footprint for tile sampling.
  const iceCover = surface?.iceCover
  const maxRadius = width / 640
  const halfCell = surface ? width / (2 * Math.sqrt(Math.PI * surface.cellCount)) : maxRadius
  const radius = Math.max(1, Math.round(Math.min(halfCell, maxRadius)))
  const rows = Math.min(height, 2 * radius + 1)
  const stride = 5 * width
  const ring = new Float32Array(rows * stride)

  function horizontal(y: number) {
    const row = (y % rows) * stride
    ring.fill(0, row, row + stride)
    const cosLat = Math.sin(Math.PI * (y + 0.5) / height)
    const rx = Math.min(Math.floor(width / 2), Math.round(radius / cosLat))
    // Normalize before combining latitudes with different kernel widths.
    const scale = 1 / ((rx + 1) ** 2)
    for (let x = 0; x < width; x++) {
      const i = y * width + x
      if (!land[i]) continue
      const r = rgb[i * 3], g = rgb[i * 3 + 1], b = rgb[i * 3 + 2]
      const ice = iceCover?.[i] ?? 0
      let j = row + 5 * ((x - rx + width) % width)
      for (let dx = -rx; dx <= rx; dx++) {
        const w = (rx + 1 - Math.abs(dx)) * scale
        ring[j] += r * w
        ring[j + 1] += g * w
        ring[j + 2] += b * w
        ring[j + 3] += ice * w
        ring[j + 4] += w
        j += 5
        if (j === row + stride) j = row
      }
    }
  }

  let next = 0
  for (let y = 0; y < height; y++) {
    const start = Math.max(0, y - radius), end = Math.min(height - 1, y + radius)
    while (next <= end) horizontal(next++)
    for (let x = 0; x < width; x++) {
      const i = y * width + x
      // Explorer also needs a fringe outside the coast for bilinear sampling.
      if (surface && !land[i]) continue
      let r = 0, g = 0, b = 0, ice = 0, total = 0
      for (let k = start; k <= end; k++) {
        const j = (k % rows) * stride + 5 * x
        const w = radius + 1 - Math.abs(k - y)
        r += ring[j] * w
        g += ring[j + 1] * w
        b += ring[j + 2] * w
        ice += ring[j + 3] * w
        total += ring[j + 4] * w
      }
      if (!total) continue
      rgb[3 * i] = r / total
      rgb[3 * i + 1] = g / total
      rgb[3 * i + 2] = b / total
      if (iceCover) iceCover[i] = ice / total
    }
  }
}
