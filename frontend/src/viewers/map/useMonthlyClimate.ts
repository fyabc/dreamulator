/**
 * useMonthlyClimate — load climate months and bake the active scalar texture.
 *
 * Fetches `climate_monthly.msgpack` for charts or monthly mode. Thematic
 * overrides cover monthly model-grid textures and both annual and monthly
 * downscaled textures.
 */

import { useEffect, useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '../../api/client'
import type { CVTMesh } from './types'
import type { CellIdMap } from './useCellIdMap'
import { bakeAnnualWindSpeed, bakeMonthlyLayer, bakeSeasonalLayer, makeTexture } from './layerBakes'
import { downscaledClimatePixels, type ClimateRasterTerrain } from './climateDownscale'
import type { MonthlyClimateData } from '../../api/monthlyClimate'
import { scalarMonthValues, type MonthlyScalarLayer, type ScalarLayer } from './scalarLayers'
import type { EpsSmoothGrid } from './epsPreviewGrid'
import type { EpsOnlyLayer } from './epsScalarLayers'
import { formalSeasonalSource, isSeasonalClimateLayer } from './seasonalClimate'

export type MonthlyField = MonthlyScalarLayer
export interface ScalarTexture {
  layer: ScalarLayer | EpsOnlyLayer
  texture: import('three').DataTexture
  /** The texture contains model values when interpolation and colouring run on the GPU. */
  epsSmooth?: EpsSmoothGrid & { palette: import('three').DataTexture; heightDelta?: import('three').DataTexture; logMax?: number }
}

interface UseMonthlyClimateArgs {
  worldName?: string
  planetId?: string
  branch?: string | null
  trialData?: MonthlyClimateData
  month: number
  /** Thematic field to bake into a texture, or null (e.g. only wind arrows wanted). */
  field: ScalarLayer | null
  monthlyMode: boolean
  downscale: boolean
  native: ClimateRasterTerrain | null
  seaLevelM: number
  cvtMesh: CVTMesh | null
  cellIdMap: CellIdMap | null
  width: number
  height: number
  /** Smooth-picture canvas; defaults to the mesh texture size. */
  outputWidth?: number
  outputHeight?: number
  flipHorizontal: boolean
}

/** Downscaled pixel buffers are deterministic per (layer, month, data, mesh,
 * terrain) and cost ~0.5 s to recompute on a 2M-pixel grid.  Toggling the
 * detail switch off/on used to recompute every time; keep the last few
 * results so repeated toggles are instant. */
interface DownscaleCacheEntry {
  field: ScalarLayer
  monthly: MonthlyClimateData | null
  month: number
  monthlyValues: boolean
  native: ClimateRasterTerrain | null
  cvtMesh: CVTMesh
  cellIdMap: CellIdMap
  seaLevelM: number
  width: number
  height: number
  outputWidth: number
  outputHeight: number
  pixels: Uint8Array
}
const downscaleCache: DownscaleCacheEntry[] = []

export interface MonthlyClimateResult {
  /** Baked colour texture for `field`, or null. */
  texture: ScalarTexture | null
  /** Raw decoded monthly arrays (for wind arrows etc.), or null. */
  data: MonthlyClimateData | null
  loading: boolean
  displayingMonthly: boolean
}

export function useMonthlyClimate({
  worldName,
  planetId,
  branch,
  trialData,
  month,
  field,
  monthlyMode,
  downscale,
  native,
  seaLevelM,
  cvtMesh,
  cellIdMap,
  width,
  height,
  outputWidth = Math.min(width, 4096),
  outputHeight = Math.min(height, 2048),
  flipHorizontal,
}: UseMonthlyClimateArgs): MonthlyClimateResult {
  const { data, isFetching } = useQuery({
    queryKey: ['monthlyClimate', worldName, planetId, branch],
    queryFn: () => api.getMonthlyClimate(worldName!, planetId!, branch),
    // Availability of the annual climate layers depends on this query even in
    // annual view, so it must not be gated on `active` (2026-12-16 regression:
    // gating hid the whole climate group until a monthly/koppen mode was picked).
    enabled: !trialData && !!worldName && !!planetId,
    retry: false,
  })

  const source = trialData ?? data
  const monthly = source && (!cvtMesh || source.numCells === cvtMesh.cells.length) ? source : null
  const monthValues = field && monthlyMode ? scalarMonthValues(field, monthly) : undefined
  const displayingMonthly = Boolean(monthValues?.length && monthly && monthValues.length === monthly.numCells * monthly.months && month < monthly.months)
  const seasonal = isSeasonalClimateLayer(field)
  const bakeMonth = seasonal ? 0 : month
  const seasonValues = useMemo(() => {
    const season = isSeasonalClimateLayer(field) && formalSeasonalSource(field, monthly)
    return season ? Float32Array.from({ length: season.cells }, (_, cell) => season.valueAt(cell)) : null
  }, [field, monthly])
  const texture = useMemo<ScalarTexture | null>(() => {
    if (!cvtMesh || !cellIdMap || field === null) return null
    if (seasonal && !seasonValues) return null
    if (downscale) {
      const outW = Math.min(outputWidth, 4096)
      const outH = Math.min(outputHeight, 2048)
      const hit = downscaleCache.find(entry => entry.field === field && entry.monthly === monthly &&
        entry.month === bakeMonth && entry.monthlyValues === displayingMonthly &&
        entry.native === native && entry.cvtMesh === cvtMesh &&
        entry.cellIdMap === cellIdMap && entry.seaLevelM === seaLevelM &&
        entry.width === width && entry.height === height &&
        entry.outputWidth === outW && entry.outputHeight === outH)
      let pixels = hit?.pixels
      if (!pixels) {
        const computed = downscaledClimatePixels(field, cvtMesh.cells, cellIdMap, width, height, outW, outH,
          seaLevelM, native, monthly, displayingMonthly ? bakeMonth : null, seasonValues ?? undefined)
        if (!computed) return null
        pixels = computed
        downscaleCache.unshift({ field, monthly, month: bakeMonth, monthlyValues: displayingMonthly,
          native, cvtMesh, cellIdMap, seaLevelM, width, height, outputWidth: outW, outputHeight: outH, pixels })
        if (downscaleCache.length > 3) downscaleCache.pop()
      }
      return { layer: field, texture: makeTexture(pixels, outW, outH) }
    }
    if (seasonValues) return { layer: field, texture: bakeSeasonalLayer(seasonValues, field, cvtMesh, cellIdMap,
      width, height, flipHorizontal) }
    if (displayingMonthly && monthly) {
      return { layer: field, texture: bakeMonthlyLayer(monthly, bakeMonth, field, cvtMesh, cellIdMap, width, height, flipHorizontal) }
    }
    return field === 'windSpeed' ? { layer: field, texture: bakeAnnualWindSpeed(cvtMesh, cellIdMap, width, height, flipHorizontal) } : null
  }, [monthly, bakeMonth, field, displayingMonthly, seasonal, seasonValues, downscale, native, seaLevelM, cvtMesh, cellIdMap, width, height, outputWidth, outputHeight, flipHorizontal])
  useEffect(() => () => texture?.texture.dispose(), [texture])

  return { texture, data: monthly, loading: !trialData && isFetching, displayingMonthly }
}
