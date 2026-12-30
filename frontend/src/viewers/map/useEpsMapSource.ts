import { useLayoutEffect, useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '../../api/client'
import { climateInputKey, type ClimateTrialParameters } from '../../api/climateTrials'
import { epsForcingFromClimateInput, resolveEpsMapForcing } from '../../eps/mapForcing'
import type { EpsMapEnvironment, EpsMapInput, EpsMapSurface } from '../../eps/mapSurface'
import { sha256 } from '../../projects/creationSnapshot'
import { hasOriginalTerrain } from './elevationSource'
import { readElevationPng } from '../packs/elevationRaster'
import type { ClimateRasterTerrain } from './climateDownscale'
import type { PlanetViewState } from './usePlanetViewState'

export type EpsInputReader = () => EpsMapInput | Promise<EpsMapInput>
export type EpsMapSource = {
  read: EpsInputReader | null
  readers: Partial<Record<EpsMapSurface['kind'], EpsInputReader>>
  legacyRaster: EpsInputReader | undefined
  legacyRead: EpsInputReader | undefined
  raster: ClimateRasterTerrain | null
  meshLoading: boolean
  environment: EpsMapEnvironment | null
  worldParameters?: ClimateTrialParameters
}

/** Fix the formal EPS input independently of the map's terrain display. */
export function useEpsMapSource(register: ((source: EpsMapSource | null) => void) | undefined,
  view: PlanetViewState, worldName: string | undefined) {
  const { meta, elevation, elevationBlob, elevationDims, terrainSource, voronoiCells, planetRadiusM, meshLoading } = view
  const physical = useQuery({
    queryKey: [...climateInputKey(worldName ?? ''), view.selectedPlanet, view.selectedBranch],
    queryFn: async () => {
      const inputs = await api.getMapClimateInputs(worldName!, view.selectedPlanet, view.selectedBranch)
      if (inputs.formalInput && inputs.formalInput.version !== 1) throw new RangeError('Unsupported climate input version')
      return inputs
    },
    enabled: Boolean(register && worldName && view.selectedPlanet && meta && elevation),
    retry: false,
  })
  const input = physical.data?.formalInput
  const worldParameters = physical.data?.worldParameters
  const legacy = physical.isSuccess && !input
  const { data: catalog } = useQuery({
    queryKey: ['systemCatalog', worldName, view.selectedBranch],
    queryFn: () => api.getSystemCatalog(worldName!, view.selectedBranch),
    enabled: Boolean(register && worldName && legacy),
    retry: false,
  })
  const body = view.bodyByName.get(view.selectedPlanet)
  const massEarth = body?.mass ?? body?.physical?.mass_earth
  const radiusM = input?.radiusM ?? planetRadiusM
  const gravityMPerS2 = input?.gravityMPerS2 ?? body?.gravity_m_s2 ?? body?.physical?.gravity_m_s2
    ?? 3.986004418e14 * massEarth / planetRadiusM ** 2
  const environment = useMemo(() => {
    if (!Number.isFinite(gravityMPerS2) || gravityMPerS2 <= 0) return null
    if (input) return { radiusM, gravityMPerS2, stellarTemperatureK: input.stellarTemperatureK,
      forcing: epsForcingFromClimateInput(input) }
    const fallback = legacy ? resolveEpsMapForcing(catalog, view.selectedPlanet) : null
    if (!fallback) return null
    const { stellarTemperatureK, ...forcing } = fallback
    return { radiusM, gravityMPerS2, stellarTemperatureK, forcing }
  }, [radiusM, gravityMPerS2, input, legacy, catalog, view.selectedPlanet])
  const { w: width, h: height } = elevationDims
  const raster = useMemo(() => elevation && meta && width > 0 && height > 0 ? {
    elevation, width, height, minM: meta.elevation_min_m, maxM: meta.elevation_max_m, seaLevelM: meta.sea_level_m,
  } : null, [elevation, meta, width, height])
  const originalTerrain = hasOriginalTerrain(meta)
  const grid = view.cvtMesh?.grid
  const readers = useMemo<EpsMapSource['readers']>(() => {
    if (!register || !meta || !environment) return {}
    const seaLevelM = meta.sea_level_m
    const mesh: EpsInputReader | undefined = voronoiCells.length ? () => {
      const samples = new Float64Array(voronoiCells.length * 5)
      for (let i = 0; i < voronoiCells.length; i++) {
        const cell = voronoiCells[i]
        const aboveSeaM = cell.elevation - seaLevelM
        const land = cell.water_class ? cell.water_class !== 'ocean' : Boolean(cell.is_lake || aboveSeaM > 0)
        samples.set([cell.lat, cell.lon, cell.area_km2 ?? 1, Number(land), aboveSeaM], i * 5)
      }
      return { ...environment, surface: { kind: 'mesh', samples, grid } }
    } : undefined
    const readRaster: EpsInputReader | undefined = elevationBlob ? async () => {
      const [decoded, digest] = await Promise.all([
        originalTerrain && raster ? { values: raster.elevation, width: raster.width, height: raster.height }
          : readElevationPng(elevationBlob, 0, 1),
        sha256(elevationBlob),
      ])
      const version = { sha256: digest, width: decoded.width, height: decoded.height,
        minM: meta.elevation_min_m, maxM: meta.elevation_max_m, seaLevelM }
      return { ...environment, surface: { kind: 'raster', ...version, elevation: decoded.values, version } }
    } : undefined
    return { mesh, raster: readRaster }
  }, [register, meta, environment, voronoiCells, elevationBlob, raster, originalTerrain, grid])
  const legacyRaster = useMemo<EpsInputReader | undefined>(() => environment && raster
    ? () => ({ ...environment, surface: { kind: 'raster', ...raster } }) : undefined, [environment, raster])
  const legacyRead = (terrainSource === 'mesh' ? readers.mesh : undefined) ?? legacyRaster
  const source = (grid || meta?.simulation_grid ? readers.mesh : originalTerrain ? readers.raster ?? readers.mesh
    : readers.mesh ?? (meshLoading ? undefined : readers.raster)) ?? null

  useLayoutEffect(() => {
    register?.({ read: source, readers, legacyRaster, legacyRead, environment, worldParameters, meshLoading, raster })
    return () => register?.(null)
  }, [register, source, readers, legacyRaster, legacyRead, environment, worldParameters, meshLoading, raster])
}
