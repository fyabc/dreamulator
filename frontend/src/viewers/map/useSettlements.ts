import { useQuery } from '@tanstack/react-query'
import { api } from '../../api/client'

/** Derived settlements for a world+branch; null when the layer is not built. */
export function useSettlements(world: string | undefined, branch: string | null | undefined, enabled = true) {
  return useQuery({
    queryKey: ['settlements', world ?? '', branch ?? ''],
    enabled: enabled && Boolean(world),
    retry: false,
    staleTime: 60_000,
    queryFn: () => api.getSettlements(world!, branch),
  })
}
