import { useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../../api/client'
import { isStaticMode } from '../../api/mode'
import type { CVTMesh, MapMetadata, SurfaceMesh } from '../map/types'

type Readings = { scope: string; surface?: number; elevation?: number; fallback?: boolean }
export type SurfaceProgress = { bytes: number; total: number }

/** The compact query must never occupy the complete mesh's cache entry.
 * An open map may already have the full mesh in memory. Reuse it on entry
 * without switching a running viewer when the place panel opens later. */
export function useExploreSurface(world: string, planet: string, branch: string | null, meta?: MapMetadata) {
  const client = useQueryClient()
  const spec = isStaticMode() && !meta?.browser_heightmap ? meta?.explore_surface : undefined
  const scope = JSON.stringify([world, planet, branch, spec?.sha256])
  const [readings, setReadings] = useState<Readings>({ scope })
  const read = useMemo(() => {
    const update = (patch: Partial<Readings>) => setReadings(old => ({
      ...(old.scope === scope ? old : { scope }), ...patch,
    }))
    return {
      surface: (surface: number) => update({ surface }),
      elevation: (elevation: number) => update({ elevation }),
      fallback: () => update({ fallback: true }),
    }
  }, [scope])

  const full = {
    queryKey: ['cvtMesh', world, planet, branch],
    queryFn: () => api.getCvtMesh(world, planet, branch),
    retry: false, staleTime: Infinity,
  }
  const mesh = useQuery<SurfaceMesh | null>({
    queryKey: spec ? ['exploreSurface', world, planet, branch, spec.sha256] : full.queryKey,
    queryFn: async context => {
      if (!spec) return full.queryFn()
      const cached = client.getQueryData<CVTMesh>(full.queryKey)
      if (cached) return cached
      const { signal } = context
      try {
        const surface = await api.getExploreSurface(world, planet, branch, spec, signal, read.surface)
        if (surface) return surface
      } catch (error) {
        if (signal.aborted) throw error
        // An interrupted deploy can leave the manifest ahead of its assets.
      }
      read.fallback()
      return client.fetchQuery(full)
    },
    enabled: !!meta, retry: false, staleTime: Infinity,
  })
  const exchange = useQuery({
    queryKey: ['elevationBlob', world, planet, branch],
    queryFn: context => spec
      ? api.getElevationBlob(world, planet, branch, read.elevation, context.signal)
      : api.getElevationBlob(world, planet, branch),
    enabled: !!meta, retry: false, staleTime: Infinity,
  })
  let progress: SurfaceProgress | undefined
  if (spec && scope === readings.scope && !readings.fallback &&
      (readings.surface !== undefined || readings.elevation !== undefined)) {
    // Reused inputs are ready without transferring any bytes on this visit.
    const bytes = (readings.surface ?? 0) + (readings.elevation ?? 0)
    const total = (mesh.data && readings.surface === undefined ? 0 : spec.bytes) +
      (exchange.data && readings.elevation === undefined ? 0 : spec.elevation_bytes)
    if (bytes > 0 && bytes <= total) progress = { bytes, total }
  }
  return { mesh, exchange, progress }
}
