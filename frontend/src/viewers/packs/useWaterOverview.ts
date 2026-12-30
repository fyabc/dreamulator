import { useQuery } from '@tanstack/react-query'
import { api } from '../../api/client'
import { readOverview } from './regionOverview'

/** A global overlay and a distant regional view share one revision and decoded graph. */
export function useWaterOverview(world: string | undefined, planet: string | null | undefined,
  branch: string | null, parent: string | undefined, radius: number | null | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ['region-overview', world, planet, branch, parent, radius],
    enabled: enabled && !!world && !!planet && !!parent && !!radius,
    staleTime: Infinity, gcTime: 120_000, retry: false,
    queryFn: async ({ signal }) => {
      if (!world || !planet || !parent || !radius) throw new Error('terrain_water_missing')
      const packet = await api.getRegionOverview(world, planet, parent, branch, signal)
      return readOverview(packet, parent, radius)
    },
  })
}
