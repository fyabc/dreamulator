import { useLayoutEffect, useMemo } from 'react'
import type { EpsMapInput } from '../../eps/mapSurface'
import type { PlanetViewState } from './usePlanetViewState'

export type EpsInputReader = () => EpsMapInput

/** Register a snapshot of the same world surface used by the current map renderer. */
export function useEpsMapSource(register: ((source: EpsInputReader | null) => void) | undefined, view: PlanetViewState) {
  const { meta, elevation, elevationDims, terrainSource, voronoiCells, planetRadiusM } = view
  const body = view.bodyByName.get(view.selectedPlanet)
  const massEarth = body?.mass ?? body?.physical?.mass_earth
  const gravityMPerS2 = body?.gravity_m_s2 ?? body?.physical?.gravity_m_s2
    ?? 3.986004418e14 * massEarth / planetRadiusM ** 2
  const { w: width, h: height } = elevationDims
  const source = useMemo<EpsInputReader | null>(() => {
    if (!register || !meta || !Number.isFinite(gravityMPerS2) || gravityMPerS2 <= 0) return null
    const { sea_level_m: seaLevelM, elevation_min_m: minM, elevation_max_m: maxM } = meta
    if (terrainSource === 'mesh' && voronoiCells.length) return () => {
      const samples = new Float64Array(voronoiCells.length * 5)
      for (let i = 0; i < voronoiCells.length; i++) {
        const cell = voronoiCells[i]
        const aboveSeaM = cell.elevation - seaLevelM
        const land = cell.water_class ? cell.water_class !== 'ocean' : Boolean(cell.is_lake || aboveSeaM > 0)
        samples.set([cell.lat, cell.lon, cell.area_km2 ?? 1, Number(land), aboveSeaM], i * 5)
      }
      return { radiusM: planetRadiusM, gravityMPerS2, surface: { kind: 'mesh', samples } }
    }
    if (!elevation || !width || !height) return null
    return () => ({ radiusM: planetRadiusM, gravityMPerS2, surface: {
      kind: 'raster', elevation, width, height, minM, maxM, seaLevelM,
    } })
  }, [register, meta, gravityMPerS2, planetRadiusM, terrainSource, voronoiCells, elevation, width, height])

  useLayoutEffect(() => {
    register?.(source)
    return () => register?.(null)
  }, [register, source])
}
