import { DEFAULT_WATER_DEPTH_FACTOR, makeTerrainColor } from './utils/terrainColor'
import type { ElevationRaster } from './elevationSource'

/** Texture widths the truth picture is baked at, largest first. */
const TIER_WIDTHS = [8192, 4096, 2048]

/** Width the truth picture is baked at: the native size, or the largest tier
 *  the GPU can hold. */
export function truthTierWidth(rasterWidth: number, maxTextureSize: number): number {
  return TIER_WIDTHS.find(width => width <= rasterWidth && width <= maxTextureSize) ?? Math.min(rasterWidth, maxTextureSize)
}

/** Box-average downsample by an integer factor. */
export function downsampleRaster(raster: ElevationRaster, factor: number): ElevationRaster {
  if (factor <= 1) return raster
  const { data, width, height, minM, maxM } = raster
  const outWidth = Math.floor(width / factor)
  const outHeight = Math.floor(height / factor)
  const out = new Float32Array(outWidth * outHeight)
  const norm = 1 / (factor * factor)
  for (let y = 0; y < outHeight; y++) {
    for (let x = 0; x < outWidth; x++) {
      let sum = 0
      for (let dy = 0; dy < factor; dy++) {
        const row = (y * factor + dy) * width + x * factor
        for (let dx = 0; dx < factor; dx++) sum += data[row + dx]
      }
      out[y * outWidth + x] = sum * norm
    }
  }
  return { data: out, width: outWidth, height: outHeight, minM, maxM }
}

/** Colour of the coastline stroke in the baked terrain textures. */
const COAST_RED = 20
const COAST_GREEN = 20
const COAST_BLUE = 20

/**
 * Terrain picture straight from an elevation raster: the hypsometric tint with
 * the coastline stroke merged in, written in the row order of the baked layer
 * textures (first row = south) so the renderer samples it exactly like them.
 */
export function bakeTerrainPicture(raster: ElevationRaster, seaLevel: number,
  waterDepthFactor = DEFAULT_WATER_DEPTH_FACTOR): Uint8Array {
  const { data, width, height, minM, maxM } = raster
  const span = maxM - minM || 1
  const rgba = new Uint8Array(width * height * 4)
  const coast = new Uint8Array(width * height)
  const color = makeTerrainColor(minM, maxM, seaLevel, waterDepthFactor)
  const isLand = (index: number) => minM + data[index] * span > seaLevel
  // Source row 0 is the north; the first output row must be the south.
  for (let y = 0; y < height; y++) {
    const sourceRow = (height - 1 - y) * width
    const row = y * width
    for (let x = 0; x < width; x++) {
      const metres = minM + data[sourceRow + x] * span
      const land = metres > seaLevel
      const c = color(metres, !land)
      rgba[row * 4 + x * 4] = c[0]
      rgba[row * 4 + x * 4 + 1] = c[1]
      rgba[row * 4 + x * 4 + 2] = c[2]
      rgba[row * 4 + x * 4 + 3] = 255
      // A land pixel next to water (longitude wraps) starts the coastline.
      if (!land) continue
      const left = sourceRow + ((x - 1 + width) % width)
      const right = sourceRow + ((x + 1) % width)
      const towardSouth = y > 0 && !isLand(sourceRow + width + x)
      const towardNorth = y < height - 1 && !isLand(sourceRow - width + x)
      if (!isLand(left) || !isLand(right) || towardSouth || towardNorth) coast[row + x] = 1
    }
  }
  // One stroke pixel is half the weight at 8K; widen it back by one pixel.
  if (width >= 8192) dilate(coast, width, height)
  for (let i = 0; i < coast.length; i++) {
    if (!coast[i]) continue
    rgba[i * 4] = COAST_RED
    rgba[i * 4 + 1] = COAST_GREEN
    rgba[i * 4 + 2] = COAST_BLUE
  }
  return rgba
}

/** Grow a mask by one pixel in every direction, in place. */
function dilate(mask: Uint8Array, width: number, height: number): void {
  const rows = new Uint8Array(mask.length)
  for (let y = 0; y < height; y++) {
    const row = y * width
    for (let x = 0; x < width; x++) {
      rows[row + x] = mask[row + ((x - 1 + width) % width)] | mask[row + x] | mask[row + ((x + 1) % width)]
    }
  }
  for (let y = 0; y < height; y++) {
    const row = y * width
    for (let x = 0; x < width; x++) {
      mask[row + x] = (y > 0 ? rows[row - width + x] : 0) | rows[row + x] | (y < height - 1 ? rows[row + width + x] : 0)
    }
  }
}
