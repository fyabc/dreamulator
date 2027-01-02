import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '../../api/client'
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
  /** True for pixel-centre registered rasters (imports); the exchange and truth PNGs are edge-registered. */
  pixelCentres: boolean
}

/**
 * The finest elevation a region view can sample: the elevation truth (8K) when
 * the world has one, else the 4K exchange raster (which is also the imported
 * heightmap of import worlds).  Returns null while loading; `fallback` marks a
 * truth that failed to load, in which case the exchange raster is used.
 */
export function useRegionElevationSource(meta: MapMetadata | undefined, world: string, planet: string, branch: string | null,
  climateResult?: string) {
  const saved = useQuery({ queryKey: ['regionTrialSurface', world, planet, branch, climateResult],
    enabled: !!climateResult, retry: false,
    queryFn: async () => {
      const { regionalTrial } = await import('./loadWorldTerrainConditions')
      const { assets, metadata: { surface } } = await regionalTrial(world, planet, branch, climateResult!)
      return { blob: assets.elevation, min: surface.elevation_min_m, max: surface.elevation_max_m,
        sea: surface.sea_level_m, pixelCentres: Boolean(surface.elevation_import) } satisfies RegionElevationSource
    } })
  const palette = useMemo(() => climateResult ? null : truthPalette(meta), [meta, climateResult])
  const truth = useQuery({ queryKey: ['truthBlob', world, planet, branch], enabled: Boolean(palette),
    queryFn: () => api.getTruthPngBlob(world, planet, branch), retry: false, staleTime: Infinity })
  const fallback = Boolean(palette) && !truth.isPending && !truth.data
  const exchange = useQuery({ queryKey: ['elevationBlob', world, planet, branch],
    queryFn: () => api.getElevationBlob(world, planet, branch), retry: false,
    enabled: !climateResult && !!meta && (!palette || fallback) })
  // The source object must keep a stable identity across renders: consumers
  // memoise their worker input on it and would otherwise restart the worker
  // on every render.
  const truthSource = useMemo(() => palette && truth.data
    ? { blob: truth.data, min: palette.min, max: palette.max, sea: palette.sea, pixelCentres: false } satisfies RegionElevationSource
    : null, [palette, truth.data])
  const exchangeSource = useMemo(() => meta && exchange.data != null && !exchange.isError
    ? { blob: exchange.data, min: meta.elevation_min_m, max: meta.elevation_max_m, sea: meta.sea_level_m,
      pixelCentres: Boolean(meta.elevation_import) } satisfies RegionElevationSource
    : null, [meta, exchange.data, exchange.isError])
  // While either raster is still in flight the caller must show a loader, not
  // the "missing elevation" error: the truth PNG can be tens of megabytes.
  const pending = (Boolean(palette) && (truth.isPending || truth.isFetching)) ||
    (exchange.isEnabled && (exchange.isPending || exchange.isFetching))
  if (climateResult) {
    const source = saved.isError ? null : saved.data ?? null
    return { source, locator: source, truth: false, pending: saved.isPending || saved.isFetching, fallback: false,
      retry: async () => { await saved.refetch() } }
  }
  const source = palette && !fallback ? truthSource : exchangeSource
  // An exchange raster cached on the global map can locate the selection
  // while truth is in flight. Never use this shortcut for numeric sampling.
  return { source, locator: exchangeSource ?? source, truth: !!truthSource, pending, fallback,
    retry: async () => {
      if (palette && (await truth.refetch()).data) return
      await exchange.refetch({ cancelRefetch: false })
    } }
}
