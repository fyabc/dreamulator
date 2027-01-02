import { queryOptions } from '@tanstack/react-query'
import type { WorldTerrainSelection } from './loadWorldTerrainConditions'

// The world at position 1 lets both build completion paths invalidate every
// dependent window. Never put large blobs into the query key.
export function terrainConditionQuery(source: WorldTerrainSelection | undefined, coarseKm: number,
  origin?: { row: number; col: number }, truthBlob?: Blob) {
  return queryOptions({
    queryKey: ['world-terrain-conditions', source?.world, source?.planet, source?.branch,
      source?.climateResult, source?.buildRevision, source?.browserWorld, source?.window, coarseKm, origin],
    staleTime: 60_000,
    retry: false,
    queryFn: async ({ signal }) => {
      if (!source) return null
      const { loadWorldTerrainConditions } = await import('./loadWorldTerrainConditions')
      return loadWorldTerrainConditions({ ...source, truthBlob }, signal, coarseKm, origin, coarseKm)
    },
  })
}
