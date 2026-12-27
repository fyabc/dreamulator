import { queryOptions, type QueryClient } from '@tanstack/react-query'
import { api } from '../../api/client'
import { decodePngToFloat32 } from './utils/elevationDecode'

export function catalogQuery(world: string, branch: string | null) {
  return queryOptions({
    queryKey: ['mapPlanets', world, branch],
    queryFn: () => api.listMapPlanets(world, branch),
    retry: false,
  })
}

export function mapMetaQuery(world: string, planet: string, branch: string | null) {
  return queryOptions({
    queryKey: ['mapMeta', world, planet, branch],
    queryFn: () => api.getMapMeta(world, planet, branch),
    retry: false,
  })
}

export function elevationQuery(world: string, planet: string, branch: string | null) {
  return queryOptions({
    queryKey: ['elevationBlob', world, planet, branch],
    queryFn: () => api.getElevationBlob(world, planet, branch),
    retry: false,
  })
}

/** Overlap terrain I/O and the 16-bit worker with the lazy workbench imports.
 * Leave redirects, missing catalogs and saved results to the mounted viewer. */
export async function warmMapTerrain(client: QueryClient, world: string, planet: string | undefined,
  search: URLSearchParams, signal: AbortSignal) {
  if (search.has('draft') || search.has('climateResult')) return
  const branch = search.get('branch') || null
  const catalog = await client.fetchQuery(catalogQuery(world, branch))
  const id = planet ?? catalog[0]
  if (signal.aborted || !id || !catalog.includes(id)) return
  void client.prefetchQuery(mapMetaQuery(world, id, branch))
  const blob = await client.fetchQuery(elevationQuery(world, id, branch))
  if (!signal.aborted) await decodePngToFloat32(blob)
}
