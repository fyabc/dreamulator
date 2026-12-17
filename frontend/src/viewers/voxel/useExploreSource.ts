/**
 * Data source for the seamless explore view (successor of the retired voxel
 * window hook). The explore renderer is a smooth heightfield, so no voxel
 * manifest / browser voxel engine is needed: only map metadata (sea level,
 * elevation range, atmosphere) and whether the refinement repository already
 * covers the window (drives the "unrefined, refine here" banner). Unrefined
 * windows load low-resolution truth, exactly as before; refinement tiles are
 * loaded by the renderer when present, never generated in the browser.
 */

import { useQuery } from '@tanstack/react-query'
import { api } from '../../api/client'
import { isStaticMode } from '../../api/mode'
import type { RegionWindow } from '../map/regionWindow'

export interface ExploreWindowRequest {
  world: string
  planet: string
  branch: string | null
  selection: RegionWindow
  radiusKm: number
  tier: string
  seed: number
  trees: boolean
}

export function useExploreSource(request: ExploreWindowRequest) {
  const { world, planet, branch, selection, tier } = request
  const spanY = selection.spanKmY ?? selection.spanKm
  const meta = useQuery({
    queryKey: ['mapMeta', world, planet, branch],
    queryFn: () => api.getMapMeta(world, planet, branch),
    enabled: !!world && !!planet,
    retry: false,
  })
  // A tiny repository window probe: 204/null means no refined tiles cover the
  // window, so the view shows low-res truth and offers the refine entry.
  const refined = useQuery({
    queryKey: ['exploreRefined', world, planet, branch, selection.lat, selection.lon, selection.spanKm, spanY, tier],
    queryFn: async () => {
      const blob = await api.getRefinementRepoWindow(world, planet, selection.lat, selection.lon,
        selection.spanKm, tier, 64, branch, spanY)
      return blob !== null
    },
    enabled: !isStaticMode() && !!world && !!planet,
    retry: false,
    staleTime: 30_000,
  })
  return {
    meta: meta.data,
    preview: !refined.data,
    loading: meta.isPending,
  }
}
