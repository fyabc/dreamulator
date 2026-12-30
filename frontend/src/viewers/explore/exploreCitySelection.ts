import type { CityCatalogEntry, CityCatalogTile, CityPlan } from '../../api/city'
import type { TerrainWaterIndex, TerrainWaterRecord } from '../../api/terrainWater'

const ENTER_KM = 25
const EXIT_KM = 30
const MAX_ALTITUDE_KM = 80
const RAD = Math.PI / 180

type CityLocation = Pick<CityCatalogEntry, 'settlement_key' | 'planet' | 'anchor'>
type CameraPosition = { lat: number; lon: number; altKm: number }

/** Great-circle distance. The squared half-angle sine wraps across ±180°. */
export function surfaceDistanceKm(camera: Pick<CameraPosition, 'lat' | 'lon'>, lat: number, lon: number, radiusKm: number) {
  const a = Math.sin((lat - camera.lat) * RAD / 2) ** 2
    + Math.cos(camera.lat * RAD) * Math.cos(lat * RAD) * Math.sin((lon - camera.lon) * RAD / 2) ** 2
  return 2 * radiusKm * Math.asin(Math.sqrt(Math.min(1, Math.max(0, a))))
}

/** Follow the live camera after the entry view settles. Keep one layer active
 * across the boundary band and avoid oscillation between adjacent cities. */
export function selectExplorerCity(
  entries: readonly CityLocation[], planet: string, radiusKm: number,
  camera: CameraPosition, current: string,
): string {
  if (camera.altKm > MAX_ALTITUDE_KM) return ''
  let nearest = ''
  let nearestKm = Infinity
  let currentKm = Infinity
  for (const { settlement_key: key, planet: body, anchor } of entries) {
    if (body && body !== planet) continue
    if (!anchor || !Number.isFinite(anchor.lat) || !Number.isFinite(anchor.lon)) continue
    const km = surfaceDistanceKm(camera, anchor.lat, anchor.lon, radiusKm)
    if (key === current) currentKm = km
    if (km <= ENTER_KM && km < nearestKm) {
      nearestKm = km
      nearest = key
    }
  }
  // Reuse the entry/exit ratio in overlapping catchments so either city
  // can still take over at its own anchor, even a few kilometres apart.
  if (currentKm <= EXIT_KM && nearestKm >= currentKm * ENTER_KM / EXIT_KM) return current
  return nearest
}

// Both the plan and its catalogue entry must agree with the selected flight.
// Legacy street plans have no joint terrain dependency.
export function matchesCityWindow(
  tile: CityCatalogTile | undefined, parent: string | undefined, row: TerrainWaterRecord | undefined,
) {
  if (!tile?.window || !tile.pair || !tile.parent || !row) return false
  return tile.parent === parent && tile.pair === row.pair && tile.tier_id === '30m' &&
    row.tier === tile.tier_id && row.requested_tier === row.tier &&
    !row.fallback && (
      (row.water_mode === undefined && row.strict_verified === undefined) ||
      (row.water_mode === 'simple' && row.strict_verified === false)
    )
}

export function cityWindows(
  cities: CityCatalogEntry[] | undefined, directory: TerrainWaterIndex, entryKey?: string,
) {
  const priority = new Map<string, number>()
  for (const city of cities ?? []) {
    const digest = city.tile?.window
    if (!digest || city.planet !== directory.planet ||
        !matchesCityWindow(city.tile, directory.parent, directory.windows[digest])) continue
    if (!priority.has(digest) || city.settlement_key === entryKey) {
      priority.set(digest, city.settlement_key === entryKey ? 2 : 1)
    }
  }
  return priority
}

export function compatibleCityPlan(
  plan: CityPlan, city: CityCatalogEntry | undefined, parent: string | undefined, row: TerrainWaterRecord | undefined,
) {
  const tile = plan.tile
  if (!tile?.window && !city?.tile?.window) return !tile?.pair && !city?.tile?.pair
  return !!city && plan.settlement_id === city.settlement_id &&
    (!city.content_sha256 || city.content_sha256 === plan.content_sha256) &&
    tile?.window === city.tile?.window && tile?.sha256 === tile?.window &&
    plan.hydrology?.source === 'joint-window' && matchesCityWindow(tile, parent, row) &&
    plan.hydrology.water_mode === (row?.water_mode ?? 'strict') &&
    plan.hydrology.strict_verified === (row?.water_mode === undefined) &&
    matchesCityWindow(city.tile, parent, row)
}

// Retain overlapping windows for the part only they cover. The worker uses the
// same rank as the source link, independently of fetch and catalogue order.
export function rankedFlights(directory: TerrainWaterIndex, request: string | null,
  cities?: CityCatalogEntry[], entryKey?: string) {
  const priority = cityWindows(cities, directory, entryKey)
  const tiers = ['truth', '720m', '90m', '30m']
  const area = ({ view }: TerrainWaterRecord) => view.span_km * view.span_km_y
  return Object.entries(directory.windows)
    .filter(([digest, row]) => request ? request !== 'off' && digest === request : !row.fallback)
    .map(([digest, row]) => ({ ...row, digest, bytes: 0, tiles: [] as string[] }))
    .sort((a, b) => (priority.get(b.digest) ?? 0) - (priority.get(a.digest) ?? 0) ||
      tiers.indexOf(b.tier) - tiers.indexOf(a.tier) || area(a) - area(b) || a.digest.localeCompare(b.digest))
}
