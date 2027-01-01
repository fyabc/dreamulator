import { useCallback } from 'react'
import type { CityCatalog } from './city'
import { displayPlace } from './placeNames'
import { usePlaceNameMode } from '../stores/placeNameMode'
import { useQuery } from '@tanstack/react-query'
import { api } from './client'

/** Only plans in the public catalog have a navigable street view. */
export function useCityCatalog(world?: string, branch?: string | null) {
  const mode = usePlaceNameMode()
  const select = useCallback((catalog: CityCatalog) => ({
    ...catalog, cities: catalog.cities.map(city => ({
      ...city, settlement: displayPlace(city.settlement, mode),
    })),
  }), [mode])
  return useQuery({
    select,
    queryKey: ['cities', world, branch ?? ''],
    queryFn: () => api.getCities(world!, branch ?? null),
    enabled: Boolean(world),
    networkMode: 'always',
    retry: false,
    staleTime: 60_000,
  })
}
