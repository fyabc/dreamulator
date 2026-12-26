import type { PaletteTables } from '../map/surfaceComposer.ts'

type RGB = [number, number, number]
const fallback: RGB = [0.42, 0.4, 0.3]

function blend(a: RGB, b: RGB, weight: number): RGB {
  const t = Math.max(0, Math.min(1, weight))
  return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]), a[2] + t * (b[2] - a[2])]
}

/** Only a continuous colour ramp for missing reflectance. Never assign a biome
 * or modify the climate. The ramp is anchored in the active satellite palette. */
export function landTint(name: string, tables: PaletteTables, tempC: number, rainMm: number): RGB {
  const p = tables.reflectance
  if (p[name]) return p[name]
  if (tables.whittaker[name]) {
    const rgb = parseInt(tables.whittaker[name].slice(1), 16)
    return [((rgb >> 16) & 255) / 255, ((rgb >> 8) & 255) / 255, (rgb & 255) / 255]
  }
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

/** Separable tent on reflectance only. Unpainted sea texels have zero weight,
 * so they cannot turn a desert coastline green. Longitude wraps at the seam. */
export function softenLand(rgb: Float32Array, width: number, height: number, land: Uint8Array) {
  const tmp = new Float32Array(4 * width * height)
  const radius = Math.max(1, Math.round(width / 640))
  for (let i = 0; i < land.length; i++) {
    const x = i % width
    for (let dx = -radius; dx <= radius; dx++) {
      const j = i - x + (x + dx + width) % width
      if (!land[j]) continue
      const w = radius + 1 - Math.abs(dx)
      for (let c = 0; c < 3; c++) tmp[4 * i + c] += rgb[3 * j + c] * w
      tmp[4 * i + 3] += w
    }
  }
  for (let i = 0; i < land.length; i++) {
    let r = 0, g = 0, b = 0, total = 0
    for (let dy = -radius; dy <= radius; dy++) {
      const j = i + dy * width
      if (j < 0 || j >= land.length) continue
      const w = radius + 1 - Math.abs(dy)
      r += tmp[4 * j] * w
      g += tmp[4 * j + 1] * w
      b += tmp[4 * j + 2] * w
      total += tmp[4 * j + 3] * w
    }
    if (!total) continue
    rgb[3 * i] = r / total
    rgb[3 * i + 1] = g / total
    rgb[3 * i + 2] = b / total
  }
}
