import type { CityCatalogEntry } from '../../api/city'
import { settlementDisplayTier, type SettlementDocument } from '../../api/settlements'
import {
  settlementLabelLimitForGlobeDistance, settlementLabelStyle, settlementMinRankForGlobeDistance, settlementTierRank,
} from '../map/settlementLayer'
import { surfaceDistanceKm } from './exploreCitySelection'

export interface Location {
  lat: number
  lon: number
  heightM?: number
}

export interface Place extends Location {
  id: string
  name?: string | null
  tier: string
  rank: number
  population: number
  city: boolean
  radiusM?: number
  x: number
  y: number
  z: number
}

const RAD = Math.PI / 180

/** Store a unit normal once per place for fast horizon rejection during drags. */
function normal(lat: number, lon: number) {
  const c = Math.cos(lat * RAD)
  return { x: c * Math.cos(lon * RAD), y: c * Math.sin(lon * RAD), z: Math.sin(lat * RAD) }
}

export function navigationPlaces(
  planet: string, cities?: readonly CityCatalogEntry[], document?: SettlementDocument | null,
): Place[] {
  const places = new Map<string, Place>()
  for (const city of cities ?? []) {
    const a = city.anchor
    if ((city.planet && city.planet !== planet) || !a || !Number.isFinite(a.lat) || !Number.isFinite(a.lon)) continue
    places.set(city.settlement.id, {
      ...city.settlement, tier: settlementDisplayTier(city.settlement.tier),
      lat: a.lat, lon: a.lon, heightM: a.elevation_m, ...normal(a.lat, a.lon),
      city: true, radiusM: city.city_radius_m, population: city.population ?? 0, rank: Infinity,
    })
  }
  if (document?.planet.id === planet) {
    for (const { id, name, tier, population, lat, lon, site } of document.settlements) {
      const city = places.get(id)
      if (city) {
        if (name?.trim()) city.name = name
        city.tier = settlementDisplayTier(tier)
        continue
      }
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue
      places.set(id, {
        id, name, tier: settlementDisplayTier(tier), population, lat, lon, heightM: site?.elevation_m ?? undefined,
        ...normal(lat, lon), city: false, rank: settlementTierRank(tier),
      })
    }
  }
  return [...places.values()].sort((a, b) => b.rank - a.rank || b.population - a.population || a.id.localeCompare(b.id))
}

export interface Marker {
  place: Place
  x: number
  y: number
  left: number
  width: number
  halfHeight: number
}

export interface MarkerBounds {
  left: number
  right: number
  top: number
  bottom: number
}

const TOUCH_HALF_HEIGHT = 22

export function markerAt(markers: Marker[], x: number, y: number, touch = false) {
  return markers.find(m => Math.abs(m.y - y) <= (touch ? TOUCH_HALF_HEIGHT : m.halfHeight)
    && x >= m.left && x <= m.left + m.width)?.place
}

/** Keep the dot anchored and try the opposite side before dropping a label. */
export function visibleMarkers(
  places: Place[], eye: { x: number; y: number; z: number }, radiusM: number,
  width: number, height: number, project: (place: Place) => { x: number; y: number } | undefined,
  labelWidth: (place: Place) => number,
  obstacles: readonly MarkerBounds[] = [], touch = false,
): Marker[] {
  const distance = Math.hypot(eye.x, eye.y, eye.z) / radiusM
  const minRank = settlementMinRankForGlobeDistance(distance)
  const limit = settlementLabelLimitForGlobeDistance(distance)
  const markers: Marker[] = []
  for (const place of places) {
    if (place.rank < minRank || markers.length >= limit) break
    if (eye.x * place.x + eye.y * place.y + eye.z * place.z <= radiusM) continue
    const halfHeight = Math.max(12, settlementLabelStyle(place.tier).half + 2)
    const half = touch ? TOUCH_HALF_HEIGHT : halfHeight
    const p = project(place)
    if (!p || !(p.x >= 12 && p.x <= width - 12 && p.y >= half + 4 && p.y <= height - half - 4)) continue
    const w = labelWidth(place)
    const fits = (left: number) => left >= 0 && left + w <= width
      && !obstacles.some(r => left < r.right + 4 && left + w > r.left - 4
        && p.y - half < r.bottom + 4 && p.y + half > r.top - 4)
      && !markers.some(m => Math.abs(p.y - m.y) < half + (touch ? TOUCH_HALF_HEIGHT : m.halfHeight) + 5
        && left < m.left + m.width + 8 && m.left < left + w + 8)
    let left = p.x - 10
    if (left + w > width - 4 || !fits(left)) {
      left = p.x + 10 - w
      if (!fits(left)) continue
    }
    markers.push({ place, x: p.x, y: p.y, left, width: w, halfHeight })
  }
  return markers
}

export function guidance(from: Location, to: Location, radiusKm: number, heading: number) {
  const km = surfaceDistanceKm(from, to.lat, to.lon, radiusKm)
  const dLon = (to.lon - from.lon) * RAD
  const lat = from.lat * RAD
  const dest = to.lat * RAD
  const east = Math.sin(dLon) * Math.cos(dest)
  const north = Math.cos(lat) * Math.sin(dest) - Math.sin(lat) * Math.cos(dest) * Math.cos(dLon)
  // At the antipode every great-circle heading is equally short.
  const bearing = km < 0.001 || Math.hypot(east, north) < 1e-12
    ? null : (Math.atan2(east, north) / RAD + 360) % 360
  return { km, bearing, relative: bearing === null ? null : (bearing - heading + 360) % 360 }
}
