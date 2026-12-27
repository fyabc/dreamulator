import { useQuery } from '@tanstack/react-query'
import { api } from './client'

/** Only plans in the public catalog have a navigable street view. */
export function useCityCatalog(world?: string, branch?: string | null) {
  return useQuery({
    queryKey: ['cities', world, branch ?? ''],
    queryFn: () => api.getCities(world!, branch ?? null),
    enabled: Boolean(world),
    networkMode: 'always',
    retry: false,
    staleTime: 60_000,
  })
}
