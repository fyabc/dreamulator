import { useQuery } from '@tanstack/react-query'
import { api } from '../../api/client'

/** The device and environment the local backend would use; shared cache for every place that shows it. */
export function useRegionDevice(enabled: boolean) {
  return useQuery({ queryKey: ['region-compute-device'], queryFn: api.getRegionDevice,
    enabled, retry: false, staleTime: 5 * 60 * 1000 })
}
