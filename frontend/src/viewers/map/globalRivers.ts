import type { Overview } from '../packs/regionOverview'
import type { PointProjector } from './types'

export const WATER_COLOR = '#087ace'
type Graph = Pick<Overview, 'positions' | 'edges' | 'flow' | 'regime' | 'lakeLinks' | 'lakeWidths'>
type Detail = 'overview' | 'regional' | 'local'

// The nominal cell size on a 2560 face reaches one CSS pixel at ~1630 px/rad.
// Layer density follows the projected map, independent of the road thresholds.
export function riverDetail(pixelsPerRadian: number): Detail {
  return pixelsPerRadian < 750 ? 'overview' : pixelsPerRadian < 1800 ? 'regional' : 'local'
}

export function riverWidth(grade: number, pixelsPerRadian: number) {
  const zoom = Math.max(0, Math.min(1, Math.log2(Math.max(1, pixelsPerRadian / 500)) / 5))
  return (.78 + .17 * grade) * (1 + .75 * zoom)
}

/** Keep downstream paths intact when hiding tributaries. Seasonal reaches need
 * continuous paths too: a one-cell segment is usually shorter than a dash. */
export function riverPaths(data: Graph, detail: Detail) {
  const { edges, regime, positions, flow } = data
  const next = new Int32Array(positions.length / 2).fill(-1)
  // Lake links lead to actual outlets even when the outlet flow falls below
  // the current detail cutoff. They are never independent river sources.
  const links = data.lakeLinks ?? new Uint32Array()
  const bridge = new Int32Array(next.length).fill(-1)
  for (let i = 0; i < links.length; i += 2) bridge[links[i]] = i
  const mask = new Uint8Array(flow.length)
  const joined = new Set<number>()
  // Keep the upstream reach id at simple joins. A confluence starts a new
  // stroke, as does a change in seasonality, regardless of packet order.
  const incoming = new Int32Array(next.length).fill(-1)
  const threshold = detail === 'local' ? 0 : detail === 'regional' ? 250 : 1000
  // Keep smaller worlds legible even when the largest flow is below the scale cutoff.
  const limit = Math.min(threshold, flow.reduce((a, b) => Math.max(a, b), 0) * .1)
  for (let i = 0; i < flow.length; i++) next[edges[2*i]] = i
  for (let i = 0; i < flow.length; i++) {
    if (flow[i] < limit) continue
    for (let j = i; j >= 0 && !mask[j];) {
      mask[j] = 1
      let node = edges[2*j+1]
      incoming[node] = incoming[node] === -1 ? j : -2
      while (bridge[node] >= 0 && !joined.has(node)) {
        joined.add(node)
        node = links[bridge[node]+1]
      }
      j = next[node]
    }
  }
  const paths: number[][] = []
  const visit = (start: number) => {
    if (mask[start] !== 1) return
    const path: number[] = []
    for (let i = start; i >= 0 && mask[i] === 1 && regime[i] === regime[start];) {
      mask[i] = 2
      path.push(i)
      const node = edges[2*i+1]
      if (incoming[node] !== i) break
      i = next[node]
    }
    paths.push(path)
  }
  for (let i = 0; i < flow.length; i++) {
    const upstream = incoming[edges[i*2]]
    if (upstream < 0 || regime[upstream] !== regime[i]) visit(i)
  }
  // Also terminate safely on a cyclic packet.
  for (let i = 0; i < flow.length; i++) visit(i)
  return { paths, bridge, links }
}

export type Reach = { x: number; y: number; u: number; v: number; id: number; path: number }

export function nearestRiver(lines: Reach[], x: number, y: number) {
  let best = 36, hit: Reach | undefined
  for (const s of lines) {
    const dx = s.u - s.x, dy = s.v - s.y
    const t = Math.max(0, Math.min(1, ((x-s.x)*dx + (y-s.y)*dy) / (dx*dx + dy*dy || 1)))
    const d = (s.x + dx*t - x)**2 + (s.y + dy*t - y)**2
    if (d < best) { best = d; hit = s }
  }
  return hit
}

export function drawRivers(ctx: CanvasRenderingContext2D, data: Graph, { paths, bridge, links }: ReturnType<typeof riverPaths>,
  project: PointProjector, w: number, h: number, wrap: number, pixelsPerRadian: number, color = WATER_COLOR) {
  const { edges, positions, regime, flow } = data
  const lines: Reach[] = []
  const strokes = Array.from({ length: 10 }, () => new Path2D())
  const crossings = Array.from({ length: 5 }, () => new Path2D())
  const a = { x: 0, y: 0, edgeFade: 1 }, b = { ...a }
  const at = (n: number, p: typeof a) => project(positions[2*n+1], positions[2*n], p)
  const widths = Array.from({ length: 5 }, (_, grade) => riverWidth(grade, pixelsPerRadian))
  const covered = new Uint8Array(links.length / 2)
  for (let path = 0; path < paths.length; path++) {
    const ids = paths[path]
    let lastX = NaN, lastY = NaN
    const q = flow[ids[ids.length >> 1]]
    const grade = q < 250 ? 0 : q < 1000 ? 1 : q < 3000 ? 2 : q < 10000 ? 3 : 4
    const stroke = strokes[grade * 2 + regime[ids[0]]]
    const segment = (from: number, to: number, id: number) => {
      if (!at(from, a) || !at(to, b)) return
      if (wrap) b.x -= wrap * Math.round((b.x-a.x)/wrap)
      // Carto's minimum width rule, applied at the current map scale.
      const lake = id < 0
      if (lake) {
        // The basin extent misses narrow necks. Follow only the supplied wet
        // cells until even a one-cell diagonal contact resolves on screen.
        const step = Math.hypot(b.x-a.x, b.y-a.y)
        const span = (data.lakeWidths?.[bridge[from] / 2] ?? 1) * step
        if (span > 1.6 * widths[grade] && step > Math.max(2, 2.5 * widths[grade])) return
      }
      const ink = lake ? crossings[grade] : stroke
      if (Math.max(a.y,b.y) < -4 || Math.min(a.y,b.y) > h+4) return
      const left = wrap ? Math.ceil((-4-Math.max(a.x,b.x))/wrap) : 0
      const right = wrap ? Math.floor((w+4-Math.min(a.x,b.x))/wrap) : 0
      for (let i = left; i <= right; i++) {
        const x = a.x + i*wrap, u = b.x + i*wrap
        if (Math.max(x,u) < -4 || Math.min(x,u) > w+4) continue
        if (lake || x !== lastX || a.y !== lastY) ink.moveTo(x, a.y)
        ink.lineTo(u, b.y)
        lastX = u
        lastY = b.y
        if (!lake) lines.push({ x, y: a.y, u, v: b.y, id, path })
      }
    }
    for (const id of ids) segment(edges[id*2], edges[id*2+1], id)
    let node = edges[ids[ids.length - 1]*2+1]
    while (bridge[node] >= 0) {
      const slot = bridge[node] / 2
      if (covered[slot] > grade) break
      covered[slot] = grade + 1
      const dest = links[bridge[node]+1]
      segment(node, dest, -1)
      node = dest
    }
  }
  ctx.lineJoin = ctx.lineCap = 'round'
  const paint = (ink: string, extra: number) => {
    ctx.strokeStyle = ink
    strokes.forEach((p, i) => {
      ctx.lineWidth = widths[i >> 1] + extra
      ctx.setLineDash(i % 2 ? [3, 3.5] : [])
      ctx.stroke(p)
    })
  }
  // One understated casing below the entire network keeps even fine lines
  // readable against blue rain bands. Never outline a path inside a lake.
  paint('rgba(229, 249, 255, .55)', 1.2)
  ctx.strokeStyle = color
  ctx.setLineDash([])
  crossings.forEach((p, grade) => {
    ctx.lineWidth = widths[grade]
    ctx.stroke(p)
  })
  paint(color, 0)
  return lines
}
