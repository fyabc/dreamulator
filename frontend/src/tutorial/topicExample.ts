import type { QueryClient } from '@tanstack/react-query'
import { api } from '../api/client'
import type { CityCatalogEntry } from '../api/city'
import { settlementUrlKey, type SettlementRecord } from '../api/settlements'
import { worldBranchesKey } from '../api/worldBranches'
import { catalogQuery, mapMetaQuery } from '../viewers/map/mapStartup'
import { matchesCityWindow } from '../viewers/explore/exploreCitySelection'
import type { RegionWindow } from '../viewers/map/regionWindow'
import type { TopicTour } from './tutorialTopics'

type Site = Pick<SettlementRecord, 'lat' | 'lon' | 'population' | 'id' | 'name'> & { water_source?: { kind: string } }
type City = Pick<CityCatalogEntry, 'settlement_key' | 'world' | 'planet' | 'anchor' | 'checks'>
export interface TopicExample {
  planet?: string
  branch?: string
  region?: { digest: string; view: RegionWindow }
  place?: { name?: string; key: string; lat: number; lon: number; city: boolean; radius: number }
}

function validPoint(point: { lat: number; lon: number }) {
  return Number.isFinite(point.lat) && Number.isFinite(point.lon) &&
    Math.abs(point.lat) <= 90 && Math.abs(point.lon) <= 180
}

// Prefer the first published plan belonging to the same settlement inventory.
// Prefer a populated coast for the region and flight demonstrations, then an inland centre.
export function choosePlace(world: string, planet: string, radius: number, sites: readonly Site[], cities: readonly City[]) {
  if (!Number.isFinite(radius) || radius <= 0) return
  const plans = new Map<string, { city: City; index: number }>()
  cities.forEach((city, index) => {
    if ((!city.world || city.world === world) && (!city.planet || city.planet === planet) &&
      city.checks?.passed !== false && (!city.anchor || validPoint(city.anchor))) {
      plans.set(city.settlement_key, { city, index })
    }
  })
  let best: Site | undefined
  let rank = Infinity
  for (const site of sites) {
    if (!validPoint(site)) continue
    const key = settlementUrlKey(site.id)
    if (!key) continue
    const priority = plans.get(key)?.index ?? (site.water_source?.kind === 'ocean' ? cities.length : Infinity)
    if (!best || priority < rank || (priority === rank &&
      (site.population > best.population || (site.population === best.population && site.id < best.id)))) {
      best = site
      rank = priority
    }
  }
  if (!best) return
  const key = settlementUrlKey(best.id)
  const plan = plans.get(key)?.city
  const { lat, lon } = plan?.anchor ?? best
  return { key, name: best.name?.trim() || undefined, lat, lon, city: !!plan, radius }
}

export async function loadTopicExample(client: QueryClient, tour: TopicTour, refresh = false): Promise<TopicExample> {
  const options = { staleTime: refresh ? 0 : 60_000, retry: false }
  if (tour === 'branches') {
    const branches = await client.fetchQuery({ ...options, queryKey: worldBranchesKey('earth'),
      queryFn: () => api.listBranches('earth') })
    return { branch: (branches.find(b => b.name === 'climate-dev') ?? branches[0])?.name }
  }
  const world = 'demo'
  const planets = await client.fetchQuery({ ...catalogQuery(world, null), ...options })
  if (tour === 'layers') return { planet: planets[0] }
  const [doc, catalog] = await Promise.all([
    client.fetchQuery({ ...options, queryKey: ['settlements', world, ''], queryFn: () => api.getSettlements(world) }),
    client.fetchQuery({ ...options, queryKey: ['cities', world, ''], queryFn: () => api.getCities(world) })
      .catch(() => undefined),
  ])
  if (!doc || !planets.includes(doc.planet.id) || !doc.settlements.length) return {}
  const planet = doc.planet.id
  const meta = await client.fetchQuery({ ...mapMetaQuery(world, planet, null), ...options })
  const place = choosePlace(world, planet, meta.radius_km ?? NaN, doc.settlements, catalog?.cities ?? [])
  const tile = catalog?.cities.find(city => city.settlement_key === place?.key && city.planet === planet)?.tile
  if (tour === 'refinement' && place?.city && tile?.window) {
    const index = await client.fetchQuery({ ...options, queryKey: ['region-directory', world, planet, null],
      queryFn: () => api.getRegionCandidates(world, planet, null) }).catch(() => null)
    const row = index?.windows[tile.window]
    if (row && matchesCityWindow(tile, index?.parent, row)) {
      const { lat, lon, span_km: spanKm, span_km_y: spanKmY } = row.view
      return { planet, place, region: { digest: tile.window, view: { lat, lon, spanKm, spanKmY } } }
    }
  }
  return { planet, place }
}
