import type { CityCatalogEntry } from '../../api/city'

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
