import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '../../api/client'
import type { TruthSource } from './elevationRaster'
import type { MapMetadata } from '../map/types'

/** Elevation range of the elevation truth, when the browser can read it as a PNG. */
export function truthPalette(meta: MapMetadata | undefined): { min: number; max: number; sea: number } | null {
  const truth = meta?.truth
  const encoding = truth?.encoding
  if (!meta || !truth || widthOrZero(truth.width) <= 0 || encoding?.dtype !== 'uint16' ||
    typeof encoding.offset_m !== 'number' || typeof encoding.scale_m !== 'number' || !(encoding.scale_m > 0)) return null
  return { min: encoding.offset_m, max: encoding.offset_m + 65535 * encoding.scale_m, sea: meta.sea_level_m }
}

function widthOrZero(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

export interface RegionElevationSource {
  blob: Blob
  min: number
  max: number
  sea: number
  /** Projected truth and imported originals are pixel-centred. */
  pixelCentres: boolean
  projected?: TruthSource
  retained?: boolean
}

function projection(meta?: MapMetadata): TruthSource | undefined {
  const truth = meta?.truth
  const encoding = truth?.encoding
  if (!truth?.width || !truth.height || !truth.hash || !encoding?.scale_m || encoding.offset_m == null) return
  return { width: truth.width, height: truth.height, sha256: truth.hash, scale_m: encoding.scale_m, offset_m: encoding.offset_m }
}

async function retainedElevation(world: string, planet: string, branch: string | null, signal: AbortSignal) {
  const packet = await api.getTerrainSource(world, planet, branch, signal)
  if (!packet) return null
  const { decodeWorldTerrainSource } = await import('./worldTerrainSource')
  const digest = decodeWorldTerrainSource(await packet.arrayBuffer())?.native
  return digest ? api.getTerrainNativeElevation(world, planet, branch, digest, signal) : null
}

/** Use the CLI's registered raster when available. An exchange fallback is for display only. */
export function useRegionElevationSource(meta: MapMetadata | undefined, world: string, planet: string, branch: string | null,
  climateResult?: string) {
  const saved = useQuery<RegionElevationSource & { truth: boolean }>({ queryKey: ['regionTrialSurface', world, planet, branch, climateResult, meta?.browser_build_revision],
    enabled: !!climateResult, retry: false,
    queryFn: async ({ signal }) => {
      const { regionalTrial } = await import('./loadWorldTerrainConditions')
      const trial = await regionalTrial(world, planet, branch, climateResult!)
      const { assets, metadata: { surface }, view } = trial
      const range = truthPalette(surface)
      if (view && range) {
        const { browserTruth } = await import('../../projects/browserTerrain')
        const blob = await browserTruth(view, planet, branch)
        if (!blob) throw new Error('Missing projected trial terrain')
        return { blob, ...range, projected: projection(surface), pixelCentres: true, truth: true }
      }
      if (view && surface.terrain_product?.authority === 'retained') {
        const { browserConditioning } = await import('../../projects/browserTerrain')
        const { native: blob } = await browserConditioning(view, planet, branch, trial)
        signal.throwIfAborted()
        if (!blob) throw new Error('Missing original trial elevation')
        return { blob, min: surface.elevation_min_m, max: surface.elevation_max_m,
          sea: surface.sea_level_m, pixelCentres: true, retained: true, truth: false }
      }
      return { blob: assets.elevation, min: surface.elevation_min_m, max: surface.elevation_max_m,
        sea: surface.sea_level_m, pixelCentres: Boolean(surface.elevation_import), truth: false }
    } })
  const palette = useMemo(() => climateResult ? null : truthPalette(meta), [meta, climateResult])
  const truth = useQuery({ queryKey: ['truthBlob', world, planet, branch, meta?.truth?.hash], enabled: Boolean(palette),
    queryFn: () => api.getTruthPngBlob(world, planet, branch), retry: false, staleTime: Infinity })
  const imported = !climateResult && meta?.terrain_product?.authority === 'retained' && !!meta.truth?.hash
  const native = useQuery({ queryKey: ['regionNative', world, planet, branch, meta?.truth?.hash, meta?.elevation_import, meta?.browser_build_revision],
    queryFn: ({ signal }) => retainedElevation(world, planet, branch, signal), enabled: imported, retry: false })
  const fallback = imported ? !native.isPending && !native.data : Boolean(palette) && !truth.isPending && !truth.data
  const exchange = useQuery({ queryKey: ['elevationBlob', world, planet, branch],
    queryFn: () => api.getElevationBlob(world, planet, branch), retry: false,
    enabled: !climateResult && !!meta && ((!palette && !imported) || fallback) })
  // The source object must keep a stable identity across renders: consumers
  // memoise their worker input on it and would otherwise restart the worker
  // on every render.
  const truthSource = useMemo<RegionElevationSource | null>(() => palette && truth.data
    ? { blob: truth.data, ...palette, projected: projection(meta), pixelCentres: true } : null, [palette, truth.data, meta])
  const nativeSource = useMemo<RegionElevationSource | null>(() => imported && native.data
    ? { blob: native.data, min: meta.elevation_min_m, max: meta.elevation_max_m, sea: meta.sea_level_m,
      pixelCentres: true, retained: true } : null, [imported, meta, native.data])
  const exchangeSource = useMemo<RegionElevationSource | null>(() => meta && exchange.data != null && !exchange.isError
    ? { blob: exchange.data, min: meta.elevation_min_m, max: meta.elevation_max_m, sea: meta.sea_level_m,
      pixelCentres: Boolean(meta.elevation_import) } satisfies RegionElevationSource
    : null, [meta, exchange.data, exchange.isError])
  // While either raster is still in flight the caller must show a loader, not
  // the "missing elevation" error: the truth PNG can be tens of megabytes.
  const pending = (imported && (native.isPending || native.isFetching)) || (Boolean(palette) && (truth.isPending || truth.isFetching)) ||
    (exchange.isEnabled && (exchange.isPending || exchange.isFetching))
  if (climateResult) {
    const source = saved.isError ? null : saved.data ?? null
    return { source, locator: source?.retained ? null : source, truth: !!source?.truth, pending: saved.isPending || saved.isFetching, fallback: false,
      retry: async () => { await saved.refetch() } }
  }
  const source = nativeSource ?? (palette && !fallback ? truthSource : exchangeSource)
  // An exchange raster cached on the global map can locate the selection
  // while truth is in flight. Never use this shortcut for numeric sampling.
  return { source, locator: exchangeSource ?? truthSource, truth: !!truthSource, pending, fallback,
    retry: async () => {
      if (imported && (await native.refetch()).data) return
      if (palette && (await truth.refetch()).data) return
      await exchange.refetch({ cancelRefetch: false })
    } }
}
