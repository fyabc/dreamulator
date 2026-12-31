import type { Roads, SettlementRecord, SitingWater } from '../../api/settlements'
import { sitingDryLand } from './sitingMask'

type Site = Pick<SettlementRecord, 'id' | 'lon' | 'lat' | 'population'>
export interface NightSource {
  sites: Site[]
  roads?: Pick<Roads, 'nodes' | 'segments'>
  water?: SitingWater
  radiusKm: number
}

const rad = Math.PI / 180
const wrap = (lon: number) => ((lon + 540) % 360) - 180
const cosLat = (lat: number) => Math.max(.01, Math.cos(lat * rad))
const locationKey = (lon: number, lat: number) => `${lon.toFixed(5)},${lat.toFixed(5)}`

// Road nodes retain the coordinates of their settlements. Reconstruct only
// the local directions needed by the illustration, without any path finding.
function approaches(roads: NightSource['roads']) {
  const axes = new Map<string, number[]>()
  if (!roads) return axes
  function add([x,y]: [number,number], [u,v]: [number,number]) {
    const key = locationKey(x, y)
    const bearings = axes.get(key) ?? []
    bearings.push(Math.atan2(v-y, wrap(u-x) * cosLat(y)))
    axes.set(key, bearings)
  }
  for (const [a,b] of roads.segments) {
    add(roads.nodes[a], roads.nodes[b])
    add(roads.nodes[b], roads.nodes[a])
  }
  return axes
}

// Each town keeps the same neighbourhoods when switching projections or zooming.
function sequence(key: string) {
  let state = 17
  for (let i = 0; i < key.length; i++) state = Math.imul(state ^ key.charCodeAt(i), 16777619)
  return () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) / 4294967296
  }
}

// Cartographic marks only. The brighter cores, suburbs and traffic follow real
// sites and routes, but individual points do not represent buildings.
export function nightPattern({ sites, roads, water, radiusKm }: NightSource) {
  const dry = water && !water.stale ? sitingDryLand(water) : undefined
  const km = Math.max(1, radiusKm) * rad
  const stride = 4
  const lights = new Float32Array(320000 * stride)
  let cursor = 0
  function emit(lon: number, lat: number, flux: number, size: number) {
    if (cursor >= lights.length || Math.abs(lat) > 90 || (dry && !dry(lon, lat))) return
    lights[cursor++] = lon
    lights[cursor++] = lat
    lights[cursor++] = flux
    lights[cursor++] = size
  }

  // Reserve the centres first, then bound the extra detail on very large maps.
  const axes = approaches(roads)
  const cores = sites.filter(s => s.population > 0 && Number.isFinite(s.population))
    .sort((a,b) => b.population - a.population)
  const populations = new Map<string, number>()
  for (const { lon, lat, population } of cores) {
    populations.set(locationKey(lon, lat), population)
    const w = population / (population + 23500)
    emit(lon, lat, .9 * w ** 1.55, 4 + 17 * w)
  }
  const budget = Math.min(1, 146000 / Math.max(1, cores.reduce((n,s) => n + s.population / 300, 0)))
  for (const { id, lon, lat, population } of cores) {
    if (population < 3500 || cursor >= lights.length) break
    const random = sequence(id)
    const count = Math.min(680, Math.floor(budget * population / 300))
    const extent = Math.min(72, Math.sqrt(population) * .195)
    const strength = Math.min(1, population / 27000)
    const directions = axes.get(locationKey(lon, lat)) ?? [random() * 2 * Math.PI]
    let angle = directions[0]
    let x = 0, y = 0, spread = .22
    for (let i = 0; i < count; i++) {
      // Irregular clusters of different widths along a local development axis.
      if (i > count * .16 && random() < .15) {
        angle = directions[Math.floor(random() * directions.length)]
        x = random() ** 1.3 * 1.12
        y = (random() - .5) * .64
        spread = .04 + random() * .28
      }
      const c = Math.cos(angle), s = Math.sin(angle)
      const u = x + (random() + random() - 1) * spread * 2
      const v = y + (random() + random() - 1) * spread
      const east = extent * (c*u - s*v), north = extent * (s*u + c*v)
      const flux = strength * (.055 + .93 * random() ** 3) / (1 + x*x + y*y)
      emit(wrap(lon + east / (km * cosLat(lat))), lat + north / km, flux, 1.3 + 2.4 * random())
    }
  }
  if (!roads) return lights.slice(0, cursor)

  // Sample shared road segments once. Leave local tracks unlit and vary
  // intensity in runs, with dark gaps between inhabited stretches.
  const random = sequence('road')
  const activity = roads.nodes.map(([lon, lat]) => {
    const population = populations.get(locationKey(lon, lat))
    return population === undefined ? .75 : .25 + 1.3 * population / (population + 12000)
  })
  for (const [a,b,rank] of roads.segments) {
    if (cursor >= lights.length) break
    if (!rank) continue
    const [lon, lat] = roads.nodes[a], [endLon, endLat] = roads.nodes[b]
    const dx = wrap(endLon - lon), dy = endLat - lat
    const scale = cosLat(lat + dy/2)
    const length = Math.hypot(dx*scale, dy) * km
    const trunk = rank === 2
    const step = trunk ? 2 : 4.5
    let brightness = random()
    for (let d = random()*step; d < length; d += step*(.5 + random())) {
      if (random() < .18) brightness = random()
      if (brightness < (trunk ? .18 : .58)) continue
      const scatter = step * (.45 + 3 * random() ** 2) / km
      const x = lon + dx * d/length + (random() - .5) * scatter / scale
      const y = lat + dy * d/length + (random() - .5) * scatter
      const demand = activity[a] + (activity[b] - activity[a]) * d / length
      emit(wrap(x), y, demand * (trunk ? .35 : .13) * brightness * (.45 + random()), 2 + random())
    }
  }
  return lights.slice(0, cursor)
}
