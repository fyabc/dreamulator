import type { CityPlan, CityPoint } from '../../api/city'
import type { CityBatch } from './cityMapRenderer'

function segmentDistance([x, y]: CityPoint, [ax, ay]: CityPoint, [bx, by]: CityPoint) {
  const dx = bx - ax, dy = by - ay
  const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)))
  return Math.hypot(x - ax - t * dx, y - ay - t * dy)
}

function inRing([x, y]: CityPoint, ring: CityPoint[]) {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [a, b] = ring[i], [c, d] = ring[j]
    if ((b > y) !== (d > y) && x < a + (c - a) * (y - b) / (d - b)) inside = !inside
  }
  return inside
}

/** Display-only decorations. Index the sparse planting slots, not every
 * building in town. A long regional exit must not plant trees in the fields. */
export function streetTreeSites(plan: CityPlan, batches: CityBatch[]): CityPoint[] {
  const slots = new Map<number, CityPoint[]>()
  const block = new Set<CityPoint>(), excluded = new Set<CityPoint>()
  const bin = (x: number) => Math.floor(x / 32)
  const reach = Number(plan.recipe?.city_radius_m) || 1500
  for (const batch of batches) {
    if (!('lines' in batch) || batch.layer !== 'roads' || batch.extraPx) continue
    for (const { points, widthM, avenue } of batch.lines) {
      if (!avenue || typeof widthM !== 'number') continue
      for (let i = 1; i < points.length; i++) {
        const [x, y] = points[i - 1], [u, v] = points[i]
        const len = Math.hypot(u - x, v - y)
        if (len < 22) continue
        const dx = (u - x) / len, dy = (v - y) / len
        for (let m = 12; m < len - 9; m += 15) {
          const cx = x + dx * m, cy = y + dy * m
          if (Math.hypot(cx, cy) > reach) continue
          for (const offset of [widthM / 2 + 2.6, -widthM / 2 - 2.6]) {
            const p: CityPoint = [cx - dy * offset, cy + dx * offset]
            const key = bin(p[0])
            if (!slots.has(key)) slots.set(key, [])
            slots.get(key)!.push(p)
          }
        }
      }
    }
  }
  if (!slots.size) return []
  function check(ring: CityPoint[], clearance: number, inside: (p: CityPoint) => boolean) {
    if (!ring.length) return
    let left = Infinity, right = -Infinity, top = -Infinity, bottom = Infinity
    for (const [x, y] of ring) {
      left = Math.min(left, x)
      right = Math.max(right, x)
      top = Math.max(top, y)
      bottom = Math.min(bottom, y)
    }
    for (let i = bin(left - clearance); i <= bin(right + clearance); i++) {
      for (const p of slots.get(i) ?? []) {
        if (excluded.has(p) || p[1] < bottom - clearance || p[1] > top + clearance) continue
        if (inside(p)) (clearance ? excluded : block).add(p)
      }
    }
  }
  for (const { polygon, use } of plan.parcels) {
    if (use !== 'port' && use !== 'ecological' && use !== 'green') check(polygon, 0, p => inRing(p, polygon))
  }
  function avoid(ring: CityPoint[], gap: number) {
    check(ring, gap, p => inRing(p, ring) || ring.some((a, i) =>
      segmentDistance(p, a, ring[(i + 1) % ring.length]) < gap))
  }
  for (const { footprint } of plan.buildings) avoid(footprint, 3.2)
  for (const { polygon } of plan.port?.facilities ?? []) avoid(polygon, 4)
  for (const batch of batches) {
    if ('lines' in batch) {
      if (batch.extraPx) continue // skip the duplicate casing pass
      for (const { points, widthM, avenue } of batch.lines) {
        for (let i = 1; i < points.length; i++) {
          const a = points[i - 1], b = points[i]
          const gap = (typeof widthM === 'number' ? widthM : widthM[i - 1]) / 2 + (avenue ? 2 : 5)
          check([a, b], gap, p => segmentDistance(p, a, b) < gap)
        }
      }
    } else if (batch.layer === 'bridges' || batch.layer === 'water') {
      for (const { exterior } of batch.polygons) avoid(exterior, 6)
    }
  }
  const result: CityPoint[] = []
  for (const p of block) {
    if (!excluded.has(p) && !result.some(([x, y]) => Math.hypot(x - p[0], y - p[1]) < 9)) result.push(p)
    if (result.length >= 384) break
  }
  return result
}
