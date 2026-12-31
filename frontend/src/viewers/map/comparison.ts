import type { SettlementRecord } from '../../api/settlements'

export type Point = { lon: number; lat: number; site?: string }
export type Pair = [Point | null, Point | null]
export type Focus = { id: string; lon: number; lat: number; span?: number; flatSpan?: [number, number] }
export type CardPoint = Point & {
  id: string; name?: string | null; temperature: number | null; height: number | null
  population: number; rainfall: number | null; months?: number[]
}
export type DiscoveryCard = {
  kind: 'temperature' | 'rain' | 'distance' | 'height' | 'population'
  points: CardPoint[]; km?: number | null; count?: number; ties?: number
}
export type Discovery = { version: 1; grid: string; count: number; cards: DiscoveryCard[] }

export function sitePoint(site: Pick<SettlementRecord, 'lon' | 'lat' | 'id'>): Point {
  return { lon: site.lon, lat: site.lat, site: site.id }
}

function valid(p: Point) {
  return p && Number.isFinite(p.lon) && Math.abs(p.lon) <= 180 && Number.isFinite(p.lat) && Math.abs(p.lat) <= 90
}

export function validCard(card: DiscoveryCard) {
  if (!card || !Array.isArray(card.points) || !card.points.every(p => valid(p) && typeof p.id === 'string'
    && (p.name == null || typeof p.name === 'string') && Number.isFinite(p.population))) return false
  switch (card.kind) {
    case 'temperature': return card.points.length === 2 && Number.isFinite(card.km) && card.points.every(p => Number.isFinite(p.temperature))
    case 'rain': return card.points.length === 2 && card.points.every(p => !!wetSeason(p.months))
    case 'distance': return card.points.length === 2 && Number.isFinite(card.km)
    case 'height': case 'population': return card.points.length === 1 && Number.isSafeInteger(card.count)
      && (card.kind !== 'height' || Number.isFinite(card.points[0].height))
    default: return false
  }
}

export function compareParam(world: string, branch: string | null, planet: string, points: Pair) {
  return JSON.stringify([world, branch, planet, points])
}

export function parsePair(raw: string | null, world: string, branch: string | null, planet: string): Pair | null {
  if (!raw || raw.length > 2048) return null
  try {
    const [w, b, p, pair] = JSON.parse(raw)
    if (world !== w || branch !== b || planet !== p || !Array.isArray(pair) || pair.length !== 2 || !pair.some(Boolean)) return null
    return pair.every(x => x === null || (valid(x) && (x.site == null || typeof x.site === 'string'))) ? pair as Pair : null
  } catch { return null }
}

export function wetSeason(months?: number[]) {
  if (!Array.isArray(months) || months.length !== 12 || months.some(n => !Number.isFinite(n) || n < 0)) return null
  const sum = months.reduce((a, b) => a + b, 0)
  if (!sum) return null
  const totals = months.map((v, i) => v + months[(i + 1) % 12] + months[(i + 2) % 12])
  const max = Math.max(...totals)
  return { start: totals.indexOf(max), percent: max * 100 / sum }
}

const deg = Math.PI / 180

/** Great-circle midpoint for the globe, shortest wrapped extent for the plate carrée. */
export function pairFrame(a: Point, b: Point, flat: boolean) {
  const delta = (b.lon - a.lon + 540) % 360 - 180
  const x = a.lat * deg, y = b.lat * deg, dl = delta * deg
  const east = Math.cos(y) * Math.sin(dl), north = Math.cos(x) + Math.cos(y) * Math.cos(dl)
  const angle = 2 * Math.asin(Math.min(1, Math.hypot(Math.sin((x-y)/2),
    Math.sqrt(Math.cos(x)*Math.cos(y)) * Math.sin(dl/2))))
  const far = angle > 125 * deg
  const lon = a.lon + (flat ? delta / 2 : far ? 0 : Math.atan2(east, north) / deg)
  const lat = flat ? (a.lat + b.lat) / 2 : far ? a.lat :
    Math.atan2(Math.sin(x) + Math.sin(y), Math.hypot(east, north)) / deg
  return { lon: (lon + 540) % 360 - 180, lat, angle, far, span: !flat && far ? 0 : angle,
    flatSpan: [Math.abs(delta), Math.abs(b.lat - a.lat)] as [number, number] }
}
