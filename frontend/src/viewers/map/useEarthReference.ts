import { useQuery } from '@tanstack/react-query'
import { loadEarthReference } from './earthReference'

export function useEarthReference(enabled: boolean) {
  return useQuery({
    queryKey: ['earthReference'],
    queryFn: loadEarthReference,
    enabled,
    staleTime: Infinity,
  })
}
