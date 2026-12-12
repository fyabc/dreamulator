import { useLayoutEffect, useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '../../api/client'
import { climateInputKey } from '../../api/climateTrials'
import { epsForcingFromClimateInput, resolveEpsMapForcing } from '../../eps/mapForcing'
import type { EpsMapEnvironment, EpsMapInput, EpsMapSurface } from '../../eps/mapSurface'
import type { PlanetViewState } from './usePlanetViewState'

export type EpsInputReader = () => EpsMapInput
export type EpsMapSource = {
  read: EpsInputReader | null
  readers: Partial<Record<EpsMapSurface['kind'], EpsInputReader>>
  meshLoading: boolean
  environment: EpsMapEnvironment | null
}

/** Register a snapshot of the same world surface used by the current map renderer. */
export function useEpsMapSource(register: ((source: EpsMapSource | null) => void) | undefined,
  view: PlanetViewState, worldName: string | undefined) {
  const { meta, elevation, elevationDims, terrainSource, voronoiCells, planetRadiusM, meshLoading } = view
  const physical = useQuery({
    queryKey: [...climateInputKey(worldName ?? ''), view.selectedPlanet, view.selectedBranch],
    queryFn: async () => {
      const input = await api.getClimateInput(worldName!, view.selectedPlanet, view.selectedBranch)
      if (input && input.version !== 1) throw new RangeError('Unsupported climate input version')
      return input
    },
    enabled: Boolean(register && worldName && view.selectedPlanet && meta && elevation),
    retry: false,
  })
  const input = physical.data
  const legacy = physical.isSuccess && input === null
  const { data: catalog } = useQuery({
    queryKey: ['systemCatalog', worldName, view.selectedBranch],
    queryFn: () => api.getSystemCatalog(worldName!, view.selectedBranch),
    enabled: Boolean(register && worldName && legacy),
    retry: false,
  })
  const forcing = useMemo(() => input ? epsForcingFromClimateInput(input)
    : legacy ? resolveEpsMapForcing(catalog, view.selectedPlanet) : null,
  [input, legacy, catalog, view.selectedPlanet])
  const body = view.bodyByName.get(view.selectedPlanet)
  const massEarth = body?.mass ?? body?.physical?.mass_earth
  const radiusM = input?.radiusM ?? planetRadiusM
  const gravityMPerS2 = input?.gravityMPerS2 ?? body?.gravity_m_s2 ?? body?.physical?.gravity_m_s2
    ?? 3.986004418e14 * massEarth / planetRadiusM ** 2
  const environment = useMemo(() => forcing && Number.isFinite(gravityMPerS2) && gravityMPerS2 > 0
    ? { radiusM, gravityMPerS2, forcing } : null, [radiusM, gravityMPerS2, forcing])
  const { w: width, h: height } = elevationDims
  const readers = useMemo<EpsMapSource['readers']>(() => {
    if (!register || !meta || !environment) return {}
    const { sea_level_m: seaLevelM, elevation_min_m: minM, elevation_max_m: maxM } = meta
    const mesh: EpsInputReader | undefined = voronoiCells.length ? () => {
      const samples = new Float64Array(voronoiCells.length * 5)
      for (let i = 0; i < voronoiCells.length; i++) {
        const cell = voronoiCells[i]
        const aboveSeaM = cell.elevation - seaLevelM
        const land = cell.water_class ? cell.water_class !== 'ocean' : Boolean(cell.is_lake || aboveSeaM > 0)
        samples.set([cell.lat, cell.lon, cell.area_km2 ?? 1, Number(land), aboveSeaM], i * 5)
      }
      return { ...environment, surface: { kind: 'mesh', samples } }
    } : undefined
    const raster: EpsInputReader | undefined = elevation && width && height ? () => ({ ...environment, surface: {
      kind: 'raster', elevation, width, height, minM, maxM, seaLevelM,
    } }) : undefined
    return { mesh, raster }
  }, [register, meta, environment, voronoiCells, elevation, width, height])
  const source = readers[terrainSource] ?? readers.raster ?? null

  useLayoutEffect(() => {
    register?.({ read: source, readers, environment, meshLoading })
    return () => register?.(null)
  }, [register, source, readers, environment, meshLoading])
}
