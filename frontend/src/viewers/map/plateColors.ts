import type { VoronoiCell } from './types'
import { PLATE_COLORS } from './utils/colorScales'

type Cell = Pick<VoronoiCell, 'id' | 'neighbors' | 'plate_id'>
type Plate = {
  id: string
  contacts: Map<Plate, number>
  saturation: Set<number>
  color: number
}

const cache = new WeakMap<readonly Cell[], ReadonlyMap<string, string>>()

// Compare candidate swatches in OKLab, once per palette, not per cell.
function oklab(hex: string) {
  const linear = (offset: number) => {
    const v = parseInt(hex.slice(offset, offset + 2), 16) / 255
    return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4
  }
  const r = linear(1), g = linear(3), b = linear(5)
  const l = Math.cbrt(.41222147 * r + .53633254 * g + .05144599 * b)
  const m = Math.cbrt(.21190350 * r + .68069955 * g + .10739696 * b)
  const s = Math.cbrt(.08830246 * r + .28171884 * g + .62997870 * b)
  return [
    .21045426 * l + .79361779 * m - .00407205 * s,
    1.97799850 * l - 2.42859221 * m + .45059371 * s,
    .02590404 * l + .78277177 * m - .80867577 * s,
  ]
}

const swatches = PLATE_COLORS.map(oklab)
const distances = swatches.map(([l, a, b]) =>
  swatches.map(([x, y, z]) => Math.hypot(l - x, a - y, b - z)))

function plateGraph(cells: readonly Cell[]) {
  const byId = new Map<string, Plate>()
  for (const { plate_id: id } of cells) {
    if (id && !byId.has(id)) byId.set(id, { id, contacts: new Map(), saturation: new Set(), color: -1 })
  }
  // Published meshes use dense ids. Only allocate an index for sparse or reordered inputs.
  const sparse = cells.some((c, i) => c.id !== i) ? new Map(cells.map(c => [c.id, c])) : null
  for (const cell of cells) {
    const from = cell.plate_id && byId.get(cell.plate_id)
    if (!from) continue
    for (const index of cell.neighbors) {
      const id = (sparse ? sparse.get(index) : cells[index])?.plate_id
      if (!id || id === from.id) continue
      const to = byId.get(id)!
      // Use contact counts as relative boundary lengths. Symmetric meshes count
      // both directions equally. One-sided adjacency also forms an undirected edge.
      const weight = (from.contacts.get(to) ?? 0) + 1
      from.contacts.set(to, weight)
      to.contacts.set(from, weight)
    }
  }
  return [...byId.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

function chooseColor(plate: Plate, separation: number[]) {
  let best = -Infinity, choice = 0
  const weights = new Map<number, number>()
  let total = 0
  for (const [neighbor, weight] of plate.contacts) {
    if (neighbor.color < 0) continue
    weights.set(neighbor.color, (weights.get(neighbor.color) ?? 0) + weight)
    total += weight
  }
  for (let i = 0; i < distances.length; i++) {
    if (weights.has(i) && weights.size < distances.length) continue
    let nearest = Infinity, weighted = 0
    for (const [color, weight] of weights) {
      const d = distances[i][color]
      nearest = Math.min(nearest, d)
      weighted += d * weight
    }
    // Favour the weakest shared edge, then long borders and palette variety.
    // Cap the contrast reward so distant plates need not repeat the same two extremes.
    const score = Math.min(.30, nearest) + .4 * Math.min(.38, weighted / (total || 1))
      + .55 * Math.min(.17, separation[i])
    if (score > best) { choice = i; best = score }
  }
  return choice
}

/** DSATUR ordering with perceptual colour selection, shared by fills and arrows. */
export function plateColors(cells: readonly Cell[]): ReadonlyMap<string, string> {
  const cached = cache.get(cells)
  if (cached) return cached
  const pending = new Set(plateGraph(cells))
  const result = new Map<string, string>()
  const separation = PLATE_COLORS.map(() => Infinity)
  while (pending.size) {
    let next: Plate | undefined
    for (const plate of pending) {
      if (!next || plate.saturation.size > next.saturation.size ||
        (plate.saturation.size === next.saturation.size && plate.contacts.size > next.contacts.size)) next = plate
    }
    if (!next) break
    pending.delete(next)
    next.color = chooseColor(next, separation)
    for (const neighbor of next.contacts.keys()) neighbor.saturation.add(next.color)
    for (let i = 0; i < separation.length; i++) separation[i] = Math.min(separation[i], distances[next.color][i])
    result.set(next.id, PLATE_COLORS[next.color])
  }
  cache.set(cells, result)
  return result
}
