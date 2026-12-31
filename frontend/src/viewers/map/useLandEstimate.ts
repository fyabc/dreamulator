import { useMemo } from 'react'
import type { PlanetViewState } from './usePlanetViewState'
import type { measurePath } from './measurement'
import { landFraction } from './measurementLand'
import { useSettlements } from './useSettlements'
import { landIncludingLakes } from './sitingMask'
import { cubeCellId } from './cubeProjection'
import { aboveSea, rasterHeightAboveSea } from './rasterDomain'
import { oceanCell } from './layerBakes'

export function useLandEstimate(world: string, vs: PlanetViewState, result: ReturnType<typeof measurePath> | null) {
  const { selectedPlanet, selectedBranch, meta, cvtMesh, nativeTerrain } = vs
  const boundary = result?.boundary
  const revision = meta?.water_overview
  // Ask for the same cached water classification on both views, independent
  // of the visible layer, camera altitude and display texture resolution.
  const enabled = !!boundary && !!revision && meta?.static_layers?.settlements !== false
  const { data, isLoading } = useSettlements(world, selectedBranch, enabled, cvtMesh?.grid?.id)
  const source = enabled && data?.planet.id === selectedPlanet && !data.water_update_available
    && !data.sitingWater?.stale && data.sitingWater?.revision === revision ? data.sitingWater : undefined
  const nonOcean = useMemo(() => landIncludingLakes(source), [source])
  const sea = meta?.sea_level_m
  return useMemo(() => {
    if (!boundary) return null
    const refining = enabled && isLoading
    if (source && nonOcean) return {
      kind: 'mask', fraction: landFraction(boundary, nonOcean),
      resolution: source.projection === 'eac-v1' ? '6 × ' + source.width + '²' : source.width + ' × ' + source.height,
    }
    const grid = cvtMesh?.grid
    if (grid && cvtMesh.cells.length === 6 * grid.face_size ** 2 && sea != null) {
      return { kind: 'grid', refining, resolution: '6 × ' + grid.face_size + '²',
        fraction: landFraction(boundary, (lon, lat) => {
          const cell = cvtMesh.cells[cubeCellId(grid, lon, lat)]
          return (cell.water_class == null && !!cell.is_lake) || !oceanCell(cell, sea)
        }) }
    }
    if (nativeTerrain) {
      const { width, height } = nativeTerrain
      const heightAt = rasterHeightAboveSea(nativeTerrain, width, height)
      return { kind: 'raster', refining, resolution: width + ' × ' + height,
        fraction: landFraction(boundary, (lon, lat) => aboveSea(heightAt(
          Math.floor((lon + 180) / 360 * width) % width,
          Math.min(height - 1, Math.floor((90 - lat) / 180 * height))))) }
    }
    return { kind: refining ? 'pending' : 'missing', fraction: null }
  }, [boundary, enabled, isLoading, source, nonOcean, cvtMesh, sea, nativeTerrain])
}
