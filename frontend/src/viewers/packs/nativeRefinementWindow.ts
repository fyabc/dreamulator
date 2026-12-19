import { nativeTransition } from '../../td-core/nativeTransition.ts'
import type { openNativeSurface, NativeLevel, NativeManifest } from '../../td-core/nativeSurface.ts'
import type { ElevationRaster } from './elevationRaster'
import { pxToLonLat, type PackWindow } from './packCoords.ts'
import type { TerrainTier } from './terrainModelSource'
import type { ChartCoverage } from './types'

export type RefinementRaster = ElevationRaster & { displayRaster?: ElevationRaster }

export function nativeAssetReader(manifestUrl: string) {
  return async (file: string) => {
    const url = new URL(file, manifestUrl)
    url.search = new URL(manifestUrl).search
    const response = await fetch(url, { cache: file === 'native.json' ? 'no-cache' : 'default' })
    if (!response.ok) throw new Error(`Terrain pyramid request failed (${response.status})`)
    return response.blob()
  }
}

export function nativeCoverage(manifest: NativeManifest, level: NativeLevel) {
  const [rows, cols] = manifest.native_shape_yx
  const factor = manifest.subdivisions_per_native_pixel[level]
  return Object.entries(manifest.records).flatMap(([key, record]) => {
    if (record.level !== level || record.state !== 'adopted') return []
    const [top, left, bottom, right] = record.box_yx
    return [{ key, tile_row: top, tile_col: left,
      lat_max: 90 - top * 180 / (rows * factor), lat_min: 90 - bottom * 180 / (rows * factor),
      lon_min: left * 360 / (cols * factor) - 180, lon_max: right * 360 / (cols * factor) - 180 }]
  })
}

export function nativeCharts(manifest: NativeManifest | undefined, tier: string): ChartCoverage[] {
  if (!manifest || (tier !== '90m' && tier !== '30m')) return []
  const boxes = nativeCoverage(manifest, tier)
  return boxes.length ? [{ chart_id: 'native', kind: 'native', tiles_count: boxes.length, tile_boxes: boxes }] : []
}

export function nativeRefinementDisplay(surface: Awaited<ReturnType<typeof openNativeSurface>>) {
  return { ...surface, layerWeight: nativeTransition(surface.manifest) }
}

const ancestor: Partial<Record<NativeLevel, NativeLevel>> = {
  '30m': '90m', '90m': 'intermediate',
}

/** Keep the exact samples for probes and build the display transition from the same assets. */
export async function sampleNativeRefinement(
  data: ReturnType<typeof nativeRefinementDisplay>,
  window: PackWindow,
  original: ElevationRaster,
  tier: TerrainTier,
): Promise<RefinementRaster | null> {
  if (data.manifest.radius_km !== window.radiusKm) return null
  const { width, height } = original
  const baseWeight = new Float32Array(original.values.length).fill(1)
  const runs = new Map<string, { asset: Promise<Float32Array>; samples: number[] }>()
  let hasTransition = false
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const { lat, lon } = pxToLonLat(x, y, width, height, window)
      const pixel = y * width + x
      let level: NativeLevel | undefined = tier
      let uncovered = 1
      let highest = true
      while (level && uncovered > 0) {
        const match = data.locate(lat, lon, level, { minimum: 'intermediate' })
        if (!match) break
        const weight = data.layerWeight(match.record.level, lat, lon)
        if (weight < 1) hasTransition = true
        let run = runs.get(match.key)
        if (!run) {
          run = { asset: data.asset(match.record), samples: [] }
          runs.set(match.key, run)
        }
        run.samples.push(pixel, match.index, weight * uncovered, Number(highest))
        uncovered *= 1 - weight
        level = ancestor[match.record.level]
        highest = false
      }
      baseWeight[pixel] = uncovered
    }
  }
  if (!runs.size) return null

  const values = original.values.slice()
  const display = hasTransition
    ? Float64Array.from(original.values, (value, i) => baseWeight[i] * value)
    : undefined
  // Resolve the downloads first, then accumulate in a deterministic order.
  const loaded = await Promise.all([...runs.values()].map(async run => ({
    z: await run.asset, samples: run.samples,
  })))
  for (const { z, samples } of loaded) {
    for (let i = 0; i < samples.length; i += 4) {
      const pixel = samples[i]
      const value = z[samples[i + 1]]
      if (!Number.isFinite(value)) throw new Error('Invalid native elevation sample')
      if (samples[i + 3]) values[pixel] = value
      if (display) display[pixel] += samples[i + 2] * value
    }
  }
  return {
    width, height, values,
    displayRaster: display ? { width, height, values: Float32Array.from(display) } : undefined,
  }
}
