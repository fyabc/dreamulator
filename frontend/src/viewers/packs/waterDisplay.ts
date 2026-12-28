import { interpolate, resizeElevation } from './elevationRaster'
import type { Sheet } from './regionSheet'
import type { RiverData } from './types'

// Draw the zero contour of a filtered land/sea field. Keep the sign at every
// source centre, including narrow islands and isolated below-datum basins.
export function shoreline({ mask, raster: { width, height } }: { mask: Uint8Array; raster: { width: number; height: number } }) {
  if (!mask.includes(1)) return
  const values = new Float32Array(mask.length)
  for (let i = 0; i < mask.length; i++) values[i] = mask[i] === 1 ? -1 : 1
  const temp = new Float32Array(values.length)
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < values.length; i++) {
      const x = i % width
      temp[i] = (values[x ? i - 1 : i] + 2 * values[i] + values[x + 1 < width ? i + 1 : i]) / 4
    }
    for (let i = 0; i < values.length; i++) {
      values[i] = (temp[i < width ? i : i - width] + 2 * temp[i] + (temp[i + width] ?? temp[i])) / 4
    }
  }
  for (let i = 0; i < mask.length; i++) {
    values[i] = mask[i] === 1 ? Math.min(-0.125, values[i]) : Math.max(0.125, values[i])
  }
  const field = { values, width, height }
  return (u: number, v: number) => interpolate(field, u * width - 0.5, v * height - 0.5) < 0
}

export function displayRelief(sheet: Sheet) {
  const seaAt = shoreline(sheet)
  const { raster, mask } = sheet
  if (!seaAt) return { raster, mask }
  // Bound the extra canvas, independently of map zoom and screen density.
  const scale = Math.min(4, 1536 / Math.max(raster.width, raster.height))
  const width = Math.round(raster.width * scale), height = Math.round(raster.height * scale)
  const water = new Uint8Array(width * height)
  for (let row = 0; row < height; row++) {
    const v = (row + 0.5) / height
    for (let col = 0; col < width; col++) {
      const u = (col + 0.5) / width
      const k = Math.floor(v * raster.height) * raster.width + Math.floor(u * raster.width)
      water[row * width + col] = mask[k] === 2 ? 2 : Number(seaAt(u, v))
    }
  }
  return { raster: resizeElevation(raster, width, height), mask: water }
}

// One polyline per original directed edge. Keep endpoints and forks fixed,
// and use at most half of each straight run to round the adjoining bend.
export function displayRivers({ rivers, widths, spacing, edgeSpacing }:
  Pick<Sheet, 'rivers' | 'widths' | 'spacing'> & { edgeSpacing?: Float32Array }): RiverData {
  const { segs } = rivers
  const ends = new Map<string, number>(), starts = new Map<string, number>()
  const key = ([y, x]: number[]) => y.toFixed(6) + ',' + x.toFixed(6)
  function register(map: Map<string, number>, p: number[], i: number) {
    const k = key(p)
    map.set(k, map.has(k) ? -1 : i)
  }
  segs.forEach(([a, b], i) => {
    register(starts, a, i)
    register(ends, b, i)
  })
  const prev = new Int32Array(segs.length).fill(-1), next = prev.slice()
  for (const [k, i] of ends) {
    const j = starts.get(k) ?? -1
    if (i >= 0 && j >= 0 && i !== j) {
      next[i] = j
      prev[j] = i
    }
  }
  function straight(i: number, j: number) {
    const [a, b] = segs[i], c = segs[j][1]
    const x = b[1] - a[1], y = b[0] - a[0], u = c[1] - b[1], v = c[0] - b[0]
    return Math.abs(x * v - y * u) <= 0.001 * (x * u + y * v)
  }
  function arm(i: number, links: Int32Array) {
    let n = 1
    while (n < 4 && links[i] >= 0 && (links === prev ? straight(links[i], i) : straight(i, links[i]))) {
      i = links[i]
      n++
    }
    return n
  }
  const halves = new Map<number, number[][]>()
  function midpoint(a: number[], b: number[]) {
    return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]
  }
  for (let i = 0; i < next.length; i++) {
    const j = next[i]
    if (j < 0 || straight(i, j)) continue
    // On sub-grid streams a longer fillet can move the entire channel off
    // a probe. Pin every edge midpoint there and on sheets without widths.
    // The coarser incident grid sets the safe bend radius at a tier boundary.
    const pitch = edgeSpacing ? Math.max(edgeSpacing[i], edgeSpacing[j]) : spacing
    const broad = widths && Math.min(widths[i], widths[j]) >= pitch
    const n = broad ? Math.min(arm(i, prev), arm(j, next)) : 1
    // Each id denotes one half of an edge (upstream first). Adjacent bends
    // can share a midpoint but never replace the same half twice.
    const left = [2 * i + 1], right = [2 * j]
    for (let k = 1; k < n; k++) {
      const l = left[k - 1], r = right[k - 1]
      left.push(l % 2 ? l - 1 : 2 * prev[l / 2] + 1)
      right.push(r % 2 ? 2 * next[(r - 1) / 2] : r + 1)
    }
    const ids = left.reverse().concat(right)
    const first = segs[Math.floor(ids[0] / 2)], last = segs[Math.floor(ids[ids.length - 1] / 2)]
    const a = n % 2 ? midpoint(first[0], first[1]) : first[0]
    const b = segs[i][1]
    const c = n % 2 ? midpoint(last[0], last[1]) : last[1]
    const steps = n === 1 ? 4 : 2
    let p = a
    ids.forEach((id, k) => {
      const part = [p]
      for (let s = 1; s <= steps; s++) {
        const t = (k + s / steps) / ids.length, h = 1 - t
        p = [0, 1].map(axis => h * h * a[axis] + 2 * h * t * b[axis] + t * t * c[axis])
        part.push(p)
      }
      halves.set(id, part)
    })
  }
  return { ...rivers, segs: segs.map((line, i) => {
    const a = halves.get(2 * i), b = halves.get(2 * i + 1)
    if (!a && !b) return line
    return (a ?? [line[0]]).concat(b ? b.slice(a ? 1 : 0) : [line[1]])
  }) }
}

export function reachBox(path: number[][], index: number, r = 0) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const [y, x] of path) {
    minX = Math.min(minX, x)
    maxX = Math.max(maxX, x)
    minY = Math.min(minY, y)
    maxY = Math.max(maxY, y)
  }
  return { index, minX: minX - r, minY: minY - r, maxX: maxX + r, maxY: maxY + r }
}

export function nearestOnReach(path: number[][], x: number, y: number) {
  let distance = Infinity, px = 0, py = 0
  for (let i = 1; i < path.length; i++) {
    const [a, b] = path[i - 1], [c, d] = path[i]
    const dx = d - b, dy = c - a
    const t = Math.min(1, Math.max(0, ((x - b) * dx + (y - a) * dy) / (dx * dx + dy * dy || 1)))
    const u = b + t * dx, v = a + t * dy
    const d2 = (x - u) ** 2 + (y - v) ** 2
    if (d2 < distance) {
      distance = d2
      px = u
      py = v
    }
  }
  return { distance, px, py }
}
