/**
 * useMonthlyClimate — load climate months and bake the active scalar texture.
 *
 * Fetches `climate_monthly.msgpack` for charts or monthly mode. Thematic
 * overrides cover monthly model-grid textures and both annual and monthly
 * downscaled textures.
 */

import { useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '../../api/client'
import { scalarFaces, type CubeScalar } from './cubeScalars'
import type { CVTMesh } from './types'
import type { CellIdMap } from './useCellIdMap'
import { bakeAnnualWindSpeed, bakeMonthlyLayer, bakeSeasonalLayer, makeTexture } from './layerBakes'
import { prepareClimateRaster, renderClimateRaster, type ClimateRasterTerrain } from './climateDownscale'
import type { MonthlyClimateData } from '../../api/monthlyClimate'
import { isLandOnlyScalar, scalarMonthValues, type MonthlyScalarLayer, type ScalarLayer } from './scalarLayers'
import type { EpsSmoothGrid } from './epsPreviewGrid'
import type { EpsOnlyLayer } from './epsScalarLayers'
import { formalSeasonalSource, isSeasonalClimateLayer } from './seasonalClimate'

export type MonthlyField = MonthlyScalarLayer
export interface ScalarTexture {
  layer: ScalarLayer | EpsOnlyLayer
  texture: import('three').DataTexture
  /** The texture contains model values when interpolation and colouring run on the GPU. */
  cubeField?: CubeScalar
  epsSmooth?: EpsSmoothGrid & { palette: import('three').DataTexture; heightDelta?: import('three').DataTexture; logMax?: number }
}

interface UseMonthlyClimateArgs {
  enabled: boolean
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

/** Keep the last few completed bakes for repeat visits and detail toggles. */
interface DownscaleRequest {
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
}
interface DownscaleResult {
  request: DownscaleRequest
  pixels: Uint8Array | null
}
const downscaleCache: DownscaleResult[] = []

function cachedRaster(input: DownscaleRequest) {
  return downscaleCache.find(({ request: r }) => r.field === input.field && r.monthly === input.monthly &&
    r.month === input.month && r.monthlyValues === input.monthlyValues && r.native === input.native &&
    r.cvtMesh === input.cvtMesh && r.cellIdMap === input.cellIdMap && r.seaLevelM === input.seaLevelM &&
    r.width === input.width && r.height === input.height && r.outputWidth === input.outputWidth &&
    r.outputHeight === input.outputHeight)
}

function useSmoothPixels(request: DownscaleRequest | null, seasonValues: Float32Array | null) {
  const [last, setLast] = useState<DownscaleResult | null>(null)
  const result = request && (last?.request === request ? last : cachedRaster(request))
  useEffect(() => {
    if (!request || result) return
    const job = prepareClimateRaster(request.field, request.cvtMesh.cells, request.cellIdMap,
      request.width, request.height, request.outputWidth, request.outputHeight, request.seaLevelM,
      request.native, request.monthly, request.monthlyValues ? request.month : null, seasonValues ?? undefined)
    if (!job) {
      setLast({ request, pixels: null })
      return
    }
    const finish = (pixels: Uint8Array) => {
      const done = { request, pixels }
      downscaleCache.unshift(done)
      if (downscaleCache.length > 3) downscaleCache.pop()
      setLast(done)
    }
    if (typeof Worker === 'undefined') {
      finish(renderClimateRaster(job))
      return
    }
    let worker: Worker
    try {
      worker = new Worker(new URL('./climateRaster.worker.ts', import.meta.url), { type: 'module' })
    } catch {
      finish(renderClimateRaster(job))
      return
    }
    worker.onmessage = ({ data }: MessageEvent<Uint8Array>) => {
      worker.terminate()
      finish(data)
    }
    worker.onerror = () => {
      worker.terminate()
      finish(renderClimateRaster(job))
    }
    // The map still needs the source arrays for picking and other layers.
    worker.postMessage(job)
    return () => {
      worker.onmessage = null
      worker.onerror = null
      worker.terminate()
    }
  }, [request, result, seasonValues])
  return { pixels: result?.pixels, pending: Boolean(request && !result) }
}

export interface MonthlyClimateResult {
  /** Active scalar source, either native cube values or a baked picture. */
  texture: ScalarTexture | null
  /** Raw decoded monthly arrays (for wind arrows etc.), or null. */
  data: MonthlyClimateData | null
  loading: boolean
  failed: boolean
  pending: boolean
  displayingMonthly: boolean
}

export function useMonthlyClimate({
  worldName,
  planetId,
  branch,
  enabled,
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
  const { data, isFetching, isError } = useQuery({
    queryKey: ['monthlyClimate', worldName, planetId, branch],
    queryFn: () => api.getMonthlyClimate(worldName!, planetId!, branch),
    enabled: enabled && !trialData && !!worldName && !!planetId,
    retry: false,
  })

  const source = trialData ?? data
  const monthly = source && (!cvtMesh || source.numCells === cvtMesh.cells.length) ? source : null
  const monthValues = field && monthlyMode ? scalarMonthValues(field, monthly) : undefined
  const displayingMonthly = Boolean(monthValues?.length && monthly && monthValues.length === monthly.numCells * monthly.months && month < monthly.months)
  const seasonal = isSeasonalClimateLayer(field)
  const bakeMonth = displayingMonthly ? month : 0
  const seasonValues = useMemo(() => {
    const season = isSeasonalClimateLayer(field) && formalSeasonalSource(field, monthly)
    return season ? Float32Array.from({ length: season.cells }, (_, cell) => season.valueAt(cell)) : null
  }, [field, monthly])
  const faces = useMemo(() => cvtMesh?.grid && field && (!seasonal || seasonValues)
    ? scalarFaces(cvtMesh, field, seaLevelM, monthly, displayingMonthly ? bakeMonth : null, seasonValues)
    : null, [cvtMesh, field, seaLevelM, monthly, displayingMonthly, bakeMonth, seasonal, seasonValues])
  useEffect(() => () => { faces?.tex.dispose(); faces?.palette.dispose() }, [faces])
  const cubeTexture = useMemo<ScalarTexture | null>(() => faces && field
    ? { layer: field, texture: faces.palette, cubeField: { ...faces, smooth: downscale } }
    : null, [faces, field, downscale])
  const request = useMemo<DownscaleRequest | null>(() => {
    if (!downscale || !cvtMesh || cvtMesh.grid || !cellIdMap || !field || (seasonal && !seasonValues)) return null
    return { field, monthly, month: bakeMonth, monthlyValues: displayingMonthly, native, cvtMesh,
      cellIdMap, seaLevelM, width, height, outputWidth: Math.min(outputWidth, 4096), outputHeight: Math.min(outputHeight, 2048) }
  }, [downscale, cvtMesh, cellIdMap, field, seasonal, seasonValues, monthly, bakeMonth, displayingMonthly,
    native, seaLevelM, width, height, outputWidth, outputHeight])
  const { pixels, pending } = useSmoothPixels(request, seasonValues)
  const texture = useMemo<ScalarTexture | null>(() => {
    if (!cvtMesh || cvtMesh.grid || !cellIdMap || field === null) return null
    if (seasonal && !seasonValues) return null
    if (request && pixels) {
      return { layer: field, texture: makeTexture(pixels, request.outputWidth, request.outputHeight,
        { rasterCoast: !!request.native, showLakes: isLandOnlyScalar(field) }) }
    }
    if (seasonValues) return { layer: field, texture: bakeSeasonalLayer(seasonValues, field, cvtMesh, cellIdMap,
      width, height, flipHorizontal) }
    if (displayingMonthly && monthly) {
      return { layer: field, texture: bakeMonthlyLayer(monthly, bakeMonth, field, cvtMesh, cellIdMap, width, height, flipHorizontal) }
    }
    return field === 'windSpeed' ? { layer: field, texture: bakeAnnualWindSpeed(cvtMesh, cellIdMap, width, height, flipHorizontal) } : null
  }, [monthly, bakeMonth, field, displayingMonthly, seasonal, seasonValues, request, pixels, cvtMesh, cellIdMap, width, height, flipHorizontal])
  useEffect(() => () => texture?.texture.dispose(), [texture])

  return { texture: cubeTexture ?? texture, pending, data: monthly, loading: !trialData && isFetching,
    failed: !!worldName && enabled && !trialData && isError, displayingMonthly }
}
