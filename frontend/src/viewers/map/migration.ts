import type { VoronoiCell } from './types'
import type { SettlementRecord } from '../../api/settlements'

export interface Origin { id: number; year: number }
export interface Stage { year: number; rangeKm: number }
export interface Scenario {
  origins: Origin[]
  speedKmYr: number
  environment: boolean
  stages: Stage[]
}

export const initialScenario: Scenario = {
  origins: [], speedKmYr: 1, environment: true,
  stages: [{ year: 3000, rangeKm: 250 }, { year: 10000, rangeKm: 800 }],
}

export function land(cell: VoronoiCell, seaLevel: number) {
  return !cell.is_lake && (cell.water_class != null ? cell.water_class === 'land' : cell.elevation >= seaLevel)
}

// A cradle is an optional scenario seed, not evidence about ancestry.
export function candidates(cells: VoronoiCell[], seaLevel: number, records: SettlementRecord[]) {
  const ids = records.filter(s => s.functions.includes('admin') && cells[s.cell_id] && land(cells[s.cell_id], seaLevel))
    .sort((a, b) => (a.parent?.cradle_rank ?? Infinity) - (b.parent?.cradle_rank ?? Infinity)
      || b.population - a.population || a.cell_id - b.cell_id).map(s => s.cell_id)
  if (ids.length) return [...new Set(ids)].slice(0, 5)
  let best = -1, score = -1
  for (const c of cells) {
    if (!land(c, seaLevel)) continue
    const value = c.habitability_score ?? c.npp_gc_m2_yr ?? 0
    if (value > score) { score = value; best = c.id }
  }
  return best >= 0 ? [best] : []
}

// Pack only the fields needed for the worker. Never clone the full mesh or
// transfer buffers owned by the map. The global map uses cell.id as array index.
export function migrationGraph(cells: VoronoiCell[], radiusKm: number, seaLevel: number) {
  const n = cells.length
  const coast = new Uint8Array(n), area = new Float64Array(n)
  const climate = new Float32Array(n).fill(NaN), npp = new Float32Array(n).fill(NaN)
  const xyz = new Float64Array(n * 3), height = new Float32Array(n)
  const offsets = new Uint32Array(n + 1)
  const links: number[] = []
  for (let i = 0; i < n; i++) {
    offsets[i] = links.length
    const c = cells[i]
    if (!land(c, seaLevel)) continue
    area[i] = c.area_km2 || 4 * Math.PI * radiusKm ** 2 / n
    climate[i] = c.habitability_score ?? NaN
    npp[i] = c.npp_gc_m2_yr ?? NaN
    height[i] = c.elevation
    const lon = c.lon * Math.PI / 180, lat = c.lat * Math.PI / 180
    xyz[3*i] = Math.cos(lon) * Math.cos(lat)
    xyz[3*i+1] = Math.sin(lon) * Math.cos(lat)
    xyz[3*i+2] = Math.sin(lat)
    for (const j of c.neighbors) {
      const other = cells[j]
      if (land(other, seaLevel)) links.push(j)
      else if (!other.is_lake && (other.water_class == null || other.water_class === 'ocean')) coast[i] = 1
    }
  }
  offsets[n] = links.length
  return { radiusKm, area, climate, npp, height, coast, xyz, offsets, adjacent: Uint32Array.from(links) }
}

type Graph = ReturnType<typeof migrationGraph>

function landmasses({ area, offsets, adjacent }: Graph) {
  const group = new Int32Array(area.length).fill(-1)
  const stack: number[] = []
  for (let i = 0; i < area.length; i++) {
    if (!area[i] || group[i] >= 0) continue
    stack.push(i)
    group[i] = i
    while (stack.length) {
      const id = stack.pop()!
      for (let k = offsets[id]; k < offsets[id + 1]; k++) {
        const j = adjacent[k]
        if (group[j] !== -1) continue
        group[j] = i
        stack.push(j)
      }
    }
  }
  return group
}

function distance({ xyz, radiusKm }: Graph, i: number, j: number) {
  const a = 3*i, b = 3*j
  const chord = Math.hypot(xyz[a] - xyz[b], xyz[a+1] - xyz[b+1], xyz[a+2] - xyz[b+2])
  return 2 * radiusKm * Math.asin(Math.min(1, chord * 0.5))
}

// A chord-length spatial hash handles both poles and the antimeridian.
// Generate only reachable coastal edges on demand, never a dense all-pairs matrix.
function seaLinks(g: Graph, stages: Stage[]) {
  const range = Math.max(0, ...stages.map(s => s.rangeKm))
  if (!range) return null
  const size = 2 * Math.sin(Math.min(Math.PI, range / g.radiusKm) / 2)
  const bins = new Map<string, number[]>(), group = landmasses(g)
  const coord = (k: number) => Math.floor(g.xyz[k] / size)
  for (let i = 0; i < g.coast.length; i++) {
    if (!g.coast[i]) continue
    const key = [coord(3*i), coord(3*i+1), coord(3*i+2)].join()
    if (!bins.has(key)) bins.set(key, [])
    bins.get(key)!.push(i)
  }
  const nearby = Array.from({ length: 27 }, (_, i) => [i % 3 - 1, Math.floor(i / 3) % 3 - 1, Math.floor(i / 9) - 1])
  return (i: number, visit: (j: number, km: number, year: number) => void) => {
    const x = coord(3*i), y = coord(3*i+1), z = coord(3*i+2)
    for (const [dx, dy, dz] of nearby) {
      const bucket = bins.get([x+dx, y+dy, z+dz].join())
      if (!bucket) continue
      for (const j of bucket) {
        if (group[i] === group[j]) continue
        const km = distance(g, i, j)
        if (km > range) continue
        let year = Infinity
        for (const stage of stages) if (km <= stage.rangeKm) year = Math.min(year, stage.year)
        visit(j, km, year)
      }
    }
  }
}

// Indexed min-heap. A relaxation can only reduce an existing key.
function frontier(year: Float64Array) {
  const heap: number[] = [], pos = new Int32Array(year.length).fill(-1)
  const before = (a: number, b: number) => year[a] < year[b] || (year[a] === year[b] && a < b)
  function put(k: number, id: number) {
    heap[k] = id
    pos[id] = k
  }
  function push(id: number) {
    let k = pos[id] < 0 ? heap.length : pos[id]
    while (k > 0) {
      const p = (k - 1) >> 1
      if (!before(id, heap[p])) break
      put(k, heap[p])
      k = p
    }
    put(k, id)
  }
  function pop() {
    const id = heap[0], last = heap.pop()!
    pos[id] = -1
    let k = 0
    while (k * 2 + 1 < heap.length) {
      let child = k * 2 + 1
      if (child + 1 < heap.length && before(heap[child + 1], heap[child])) child++
      if (!before(heap[child], last)) break
      put(k, heap[child])
      k = child
    }
    if (heap.length) put(k, last)
    return id
  }
  return { push, pop, heap }
}

// Fixed environmental snapshot. This is a scenario cost, not a fitted model.
// Missing factors are neutral. The climate score already includes freshwater.
export function solveMigration(g: Graph, scenario: Scenario) {
  const { area, offsets, adjacent, climate, npp } = g
  const n = area.length, year = new Float64Array(n).fill(Infinity)
  const owner = new Int8Array(n).fill(-1), prev = new Int32Array(n).fill(-1)
  const sea = new Uint8Array(n), friction = new Float32Array(n)
  const productive = npp.filter(v => v > 0).sort()
  const reference = productive[Math.floor(productive.length * 0.95)]
  let landArea = 0, missingClimate = 0, missingNpp = 0
  for (let i = 0; i < n; i++) {
    if (!area[i]) continue
    landArea += area[i]
    if (!Number.isFinite(climate[i])) missingClimate++
    else friction[i] += 1 - Math.min(1, Math.max(0, climate[i] / 100))
    if (!Number.isFinite(npp[i]) || !reference) missingNpp++
    else friction[i] += 1 - Math.min(1, Math.max(0, npp[i] / reference))
  }
  const { push, pop, heap } = frontier(year)
  scenario.origins.forEach((s, index) => {
    if (!area[s.id] || year[s.id] <= s.year) return
    year[s.id] = s.year
    owner[s.id] = index
    push(s.id)
  })
  const cross = seaLinks(g, scenario.stages)
  const order: number[] = [], covered: number[] = []
  let reached = 0
  while (heap.length) {
    const i = pop()
    order.push(i)
    reached += area[i]
    covered.push(reached / landArea)
    const relax = (j: number, km: number, unlock?: number) => {
      if (year[j] <= year[i]) return
      const effort = scenario.environment && unlock === undefined
        ? km * (1 + (friction[i] + friction[j]) / 2) + Math.abs(g.height[i] - g.height[j]) / 1000 : km
      const arrival = Math.max(year[i], unlock ?? 0) + effort / scenario.speedKmYr
      if (arrival >= year[j]) return
      year[j] = arrival
      prev[j] = i
      owner[j] = owner[i]
      sea[j] = Number(unlock !== undefined)
      push(j)
    }
    for (let k = offsets[i]; k < offsets[i + 1]; k++) {
      const j = adjacent[k]
      if (year[j] > year[i]) relax(j, distance(g, i, j))
    }
    if (g.coast[i]) cross?.(i, relax)
  }
  return { year, owner, prev, sea, order: Uint32Array.from(order), covered: Float32Array.from(covered),
    missingClimate, missingNpp }
}

export type MigrationResult = ReturnType<typeof solveMigration>
