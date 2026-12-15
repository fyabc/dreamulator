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
  const needsBrowser = staticMode || (query.isSuccess && !apiManifest)

  const meta = useQuery({
    queryKey: ['mapMeta', world, planet, branch],
    queryFn: () => api.getMapMeta(world, planet, branch),
    enabled: needsBrowser,
    retry: false,
  })
  const palette = truthPalette(meta.data)
  const truth = useQuery({
    queryKey: ['truthBlob', world, planet, branch],
    queryFn: () => api.getTruthPngBlob(world, planet, branch),
    enabled: needsBrowser && Boolean(palette),
    retry: false,
  })
  const decoded = useQuery({
    queryKey: ['voxelTruthDecoded', world, planet, branch, truth.data],
    queryFn: async () => {
      if (!truth.data || !palette) throw new Error('truth unavailable')
      return readElevationPng(truth.data, palette.min, palette.max)
    },
    enabled: needsBrowser && Boolean(truth.data) && Boolean(palette),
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
    engine: (apiManifest ? 'api' : 'browser') as 'api' | 'browser',
    scope,
    loading: needsBrowser
      ? meta.isPending || (Boolean(palette) && truth.isPending) || decoded.isPending
      : query.isPending,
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
