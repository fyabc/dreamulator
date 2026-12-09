import { generateAdaptiveTerrainScale } from './colorScales'

export const DEFAULT_WATER_DEPTH_FACTOR = 0.5

/**
 * Hypsometric colour for one height (adaptive NOAA ETOPO1 ocean + ESRI Natural
 * Earth land LUT), shared by the per-cell palettes and the raster fallback.
 * This module stays free of renderer imports so a worker can colour rasters.
 */
export function makeTerrainColor(
  elevMinM: number,
  elevMaxM: number,
  seaLevel: number,
  waterDepthFactor: number,
): (elevM: number, isOcean: boolean) => [number, number, number] {
  const terrainLut = generateAdaptiveTerrainScale(elevMinM, elevMaxM, seaLevel)
  const lutSize = terrainLut.length / 4
  const elevRange = elevMaxM - elevMinM || 1
  return function terrainColor(elevM: number, isOcean: boolean): [number, number, number] {
    // Dry below-sea-level basins (Turpan −154 m) are land, not ocean: clamp land
    // cells to the sea surface so they tint green/brown instead of blue.
    const effElev = isOcean ? elevM : Math.max(elevM, seaLevel)
    const idx = Math.round(((effElev - elevMinM) / elevRange) * (lutSize - 1))
    const clampedIdx = Math.max(0, Math.min(lutSize - 1, idx))
    const i = clampedIdx * 4
    let r = terrainLut[i], g = terrainLut[i + 1], b = terrainLut[i + 2]
    // Water depth darkening — matches pre-refactor bakeTerrainBase behaviour.
    if (isOcean && effElev < seaLevel) {
      const depthFrac = Math.min(1, (seaLevel - effElev) / Math.max(1, seaLevel - elevMinM))
      const f = 1 - waterDepthFactor * depthFrac
      r = Math.round(r * f); g = Math.round(g * f); b = Math.round(b * f)
    }
    return [r, g, b]
  }
}
