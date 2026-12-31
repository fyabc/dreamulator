import type { PointProjector, VoronoiCell } from './types'

export interface PlateRotation {
  id: string
  surface?: { grid: string; xyz_f32le: string; triangles_u16le: string }
  euler_pole?: { x: number; y: number; z: number; omega_rad_yr: number } | null
}

type Cell = Pick<VoronoiCell, 'plate_id' | 'lat' | 'lon' | 'distance_to_boundary_km'>
const rad = Math.PI / 180

// Components of the engine's ω × r in its Y-up frame (+Z at 90°E).
// All points share a planet radius, so angular speeds suffice for relative lengths.
export function plateVelocity(pole: NonNullable<PlateRotation['euler_pole']>, lon: number, lat: number) {
  const l = lon * rad, b = lat * rad
  const { x, y, z, omega_rad_yr: omega } = pole
  const east = omega * ((x * Math.cos(l) + z * Math.sin(l)) * Math.sin(b) - y * Math.cos(b))
  const north = omega * (z * Math.cos(l) - x * Math.sin(l))
  return { east, north, speed: Math.hypot(east, north) }
}

export function movingPlates(plates: PlateRotation[]) {
  const poles = new Map<string, NonNullable<PlateRotation['euler_pole']>>()
  for (const { id, euler_pole: pole } of plates) {
    if (id && pole && pole.omega_rad_yr !== 0 &&
      [pole.x, pole.y, pole.z, pole.omega_rad_yr].every(Number.isFinite) &&
      Math.hypot(pole.x, pole.y, pole.z) > 0) poles.set(id, pole)
  }
  return poles
}

const depth = (c: Cell) => c.distance_to_boundary_km ?? 0

// Retain actual interior cells, including on narrow plates and across the dateline.
// Binning bounds the work during camera motion without using a centroid outside a plate.
export function plateSamples(cells: Cell[], poles: ReturnType<typeof movingPlates>) {
  const samples = new Map<string, Map<number, Cell>>()
  for (const cell of cells) {
    const id = cell.plate_id
    if (!id || !poles.has(id)) continue
    let bins = samples.get(id)
    if (!bins) samples.set(id, bins = new Map())
    const key = Math.floor(cell.lat / 2) * 360 + Math.floor(cell.lon / 2)
    const previous = bins.get(key)
    if (!previous || depth(cell) > depth(previous)) bins.set(key, cell)
  }
  return new Map([...samples].sort((a, b) => b[1].size - a[1].size))
}

function visibleAnchor(bins: Map<number, Cell>, previous: Cell | undefined, project: PointProjector,
  width: number, height: number, arrows: { x: number; y: number }[]) {
  const point = { x: 0, y: 0, edgeFade: 0 }
  function fits(cell: Cell, margin: number) {
    if (!project(cell.lon, cell.lat, point) || point.edgeFade < 0.75) return false
    const { x, y } = point
    return Math.min(x, width - x, y, height - y) >= margin
  }
  const crowded = (x: number, y: number) =>
    arrows.some(a => (a.x - x) ** 2 + (a.y - y) ** 2 < 56 ** 2)
  // Stay on the same physical point while panning or zooming within the plate.
  if (previous && fits(previous, 55) && !crowded(point.x, point.y)) return previous

  let sx = 0, sy = 0
  const visible: { cell: Cell; x: number; y: number }[] = []
  for (const cell of bins.values()) {
    if (!fits(cell, 32)) continue
    sx += point.x
    sy += point.y
    visible.push({ cell, x: point.x, y: point.y })
  }
  // Snap the centre of the visible patch back onto an actual plate cell.
  let best: Cell | undefined
  let score = -Infinity
  for (const { cell, x, y } of visible) {
    const rank = -Math.hypot(x - sx / visible.length, y - sy / visible.length)
      + Math.min(50, Math.sqrt(Math.max(0, depth(cell))))
    if (rank <= score || crowded(x, y)) continue
    best = cell
    score = rank
  }
  return best
}

export function plateArrows(samples: ReturnType<typeof plateSamples>, poles: ReturnType<typeof movingPlates>,
  project: PointProjector, width: number, height: number, anchors: Map<string, Cell>) {
  const point = { x: 0, y: 0, edgeFade: 0 }
  const arrows: { id: string; x: number; y: number; angle: number; length: number }[] = []
  let maxRate = 0
  for (const pole of poles.values()) maxRate = Math.max(maxRate, Math.abs(pole.omega_rad_yr))
  // Larger plates have priority where space is limited.
  for (const [id, bins] of samples) {
    const pole = poles.get(id)!
    const best = visibleAnchor(bins, anchors.get(id), project, width, height, arrows)
    if (!best) { anchors.delete(id); continue }
    const { east, north, speed } = plateVelocity(pole, best.lon, best.lat)
    if (speed < Math.abs(pole.omega_rad_yr) * 1e-8) continue
    const direction = { east: east / speed, north: north / speed, dx: 0, dy: 0 }
    if (!project(best.lon, best.lat, point, direction) || Math.hypot(direction.dx, direction.dy) < 1e-8) continue
    anchors.set(id, best)
    arrows.push({ id, x: point.x, y: point.y, angle: Math.atan2(direction.dy, direction.dx),
      length: 20 + 32 * Math.min(1, speed / maxRate) })
  }
  return arrows
}
