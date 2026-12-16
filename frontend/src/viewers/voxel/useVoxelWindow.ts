/**
 * Source selection for the voxel view. The API manifest wins when refined tiles
 * cover the window; otherwise (static site, or a 204 no-tiles answer) the browser
 * voxel engine takes over: it samples the selection from the elevation truth PNG
 * and voxelises with the shared TS core, so the flow never dead-ends. Hydrology
 * and the sea-level climate channel are absent in the browser engine (declared
 * banners); both join the server multi-end todo for later reuse.
 */

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useMemo } from 'react'
import { api } from '../../api/client'
import { isStaticMode } from '../../api/mode'
import { readElevationPng } from '../packs/elevationRaster'
import { truthPalette } from '../packs/useRegionElevationSource'
import { createBrowserVoxelSource, type BrowserVoxelSource } from './browserVoxelSource.ts'
import type { RegionWindow } from '../map/regionWindow'
import type { VoxelManifest, VoxelScope } from './voxelTypes.ts'

export interface VoxelWindowRequest {
  world: string
  planet: string
  branch: string | null
  selection: RegionWindow
  radiusKm: number
  tier: string
  seed: number
  trees: boolean
}

export function useVoxelWindow(request: VoxelWindowRequest) {
  const { world, planet, branch, selection, radiusKm, tier, seed, trees } = request
  const queryClient = useQueryClient()
  const staticMode = isStaticMode()
  const query = useQuery({
    queryKey: ['voxelManifest', world, planet, branch, selection.lat, selection.lon, selection.spanKm, selection.spanKmY ?? selection.spanKm, tier, seed, trees],
    queryFn: () => api.getVoxelManifest(world, planet, selection.lat, selection.lon, selection.spanKm, tier, {
      spanKmY: selection.spanKmY, seed, trees, branch,
    }),
    enabled: !staticMode,
    retry: false,
    staleTime: 30_000,
  })
  const apiManifest: VoxelManifest | null = query.data ?? null
  // API mode without tiles shows the composer preview, not the voxel fallback.
  const preview = !staticMode && query.isSuccess && !apiManifest
  const needsBrowser = staticMode

  const meta = useQuery({
    queryKey: ['mapMeta', world, planet, branch],
    queryFn: () => api.getMapMeta(world, planet, branch),
    enabled: !!world && !!planet,
    retry: false,
  })
  const palette = truthPalette(meta.data)
  // API mode fetches only the selection's truth crop (kilobytes instead of the
  // whole 8K PNG); the static site keeps the full exported raster.
  const truth = useQuery({
    queryKey: ['truthBlob', world, planet, branch, staticMode ? 'full' : [selection.lat, selection.lon, selection.spanKm, selection.spanKmY ?? selection.spanKm]],
    queryFn: () => api.getTruthWindowBlob(world, planet, selection, branch),
    enabled: needsBrowser && Boolean(palette),
    retry: false,
  })
  const decoded = useQuery({
    queryKey: ['voxelTruthDecoded', world, planet, branch, truth.data],
    queryFn: async () => {
      if (!truth.data?.blob || !palette) throw new Error('truth unavailable')
      const raster = await readElevationPng(truth.data.blob, palette.min, palette.max)
      return truth.data.bounds ? { ...raster, bounds: truth.data.bounds } : raster
    },
    enabled: needsBrowser && Boolean(truth.data?.blob) && Boolean(palette),
    retry: false,
    staleTime: Infinity,
  })

  const localSource: BrowserVoxelSource | null = useMemo(() => {
    if (!needsBrowser || !decoded.data) return null
    return createBrowserVoxelSource({
      truth: decoded.data, selection, radiusKm, tier, seed, trees,
    })
  }, [needsBrowser, decoded.data, selection, radiusKm, tier, seed, trees])

  const manifest = apiManifest ?? localSource?.manifest ?? null
  const scope: VoxelScope = { world, planet, branch, tier }

  // A 409 from a chunk endpoint means the cached window went stale server-side.
  const onStale = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['voxelManifest', world, planet, branch] })
  }, [queryClient, world, planet, branch])

  return {
    manifest,
    localSource,
    preview,
    meta: meta.data,
    engine: (apiManifest ? 'api' : 'browser') as 'api' | 'browser',
    scope,
    loading: needsBrowser
      ? meta.isPending || (Boolean(palette) && truth.isPending) || decoded.isPending
      : query.isPending || (preview && meta.isPending),
    failed: needsBrowser ? (meta.isError || truth.isError || decoded.isError) : query.isError,
    error: query.error ?? meta.error ?? truth.error ?? decoded.error,
    retry: () => {
      void query.refetch()
      void meta.refetch()
      void truth.refetch()
      void decoded.refetch()
    },
    onStale,
  }
}
