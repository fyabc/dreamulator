import type { NetworkLayer, Shipping } from '../../api/settlements'
import type { ScreenPoint } from './types'

export type RoadDetail = 'overview' | 'regional' | 'local'

type Project = (lon: number, lat: number, out: ScreenPoint) => boolean

// Screen-space style only. Leave a short straight between adjacent bends.
const CORNER_FRACTION = 0.49
const MAX_LEG_PX = 180

/** A two-arm road through a settlement needs a tangent, not a cut corner.
 * At a fork, only continue an unambiguous pair of highest-rank arms. */
function networkBends(layer: Exclude<NetworkLayer, Shipping>) {
  const n = layer.nodes.length
  const first = new Int32Array(n).fill(-1)
  const second = new Int32Array(n).fill(-1)
  const edges = layer.schema === 'roads-v1' ? layer.segments : layer.edges
  const pinned = new Uint8Array(n)
  const arms: number[][] = Array.from({ length: n }, () => [])
  edges.forEach(([a, b], i) => {
    arms[a].push(i)
    arms[b].push(i)
  })

  // A settlement with two direct roads still has to lie on both strokes.
  if (layer.schema === 'roads-v1') {
    const pin = (end: number, next: number | undefined) => {
      const [a, b] = edges[end]
      const adjacent = next === undefined ? undefined : edges[next]
      if (!adjacent || (a !== adjacent[0] && a !== adjacent[1])) pinned[a] = 1
      if (!adjacent || (b !== adjacent[0] && b !== adjacent[1])) pinned[b] = 1
    }
    for (const { segments } of layer.routes) {
      const last = segments.length - 1
      if (last < 0) continue
      pin(segments[0], segments[1])
      pin(segments[last], segments[last - 1])
    }
  }

  const pivots: number[] = []
  for (let i = 0; i < n; i++) {
    let pair = arms[i]
    if (pair.length > 2 && layer.schema === 'roads-v1') {
      const highest = Math.max(...pair.map(k => edges[k][2]))
      pair = pair.filter(k => edges[k][2] === highest)
      pinned[i] = 1
    }
    if (pair.length !== 2) continue
    const [a, b, p, q] = edges[pair[0]]
    const [c, d, r, s] = edges[pair[1]]
    if (layer.schema === 'districts-v1') {
      if (!(p === r && q === s) && !(p === s && q === r)) continue
    } else if (p !== r) pinned[i] = 1
    first[i] = a === i ? b : a
    second[i] = c === i ? d : c
    pivots.push(i)
  }
  const highest = layer.schema === 'roads-v1'
    ? layer.segments.reduce<number>((high, edge) => Math.max(high, edge[2]), 0) : 0
  return { first, second, pivots, pinned, highest }
}

// Keep one continuous dash phase along each voyage. Break it only at
// the horizon or at the active longitude cut, never at every chart vertex.
function paintShipping(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  layer: Shipping, coords: Float32Array, width: number, height: number,
  wrap: number, detail: RoadDetail, scale: number) {
  ctx.save()
  ctx.lineCap = ctx.lineJoin = 'round'
  if (wrap) {
    ctx.beginPath()
    ctx.rect((width - wrap) / 2, 0, wrap, height)
    ctx.clip()
  }
  const highest = layer.routes.reduce<number>((n, r) => Math.max(r.rank, n), 0)
  const minimum = detail === 'local' ? 0 : detail === 'regional' ? 1 : 2
  for (let rank = Math.min(minimum, highest); rank <= highest; rank++) {
    ctx.beginPath()
    for (const route of layer.routes) {
      if (route.rank !== rank) continue
      let prev = NaN, py = NaN, nextTurn = 0
      for (let j = 0; j < route.path.length; j++) {
        const i = route.path[j]
        const turn = route.turns?.[nextTurn]
        const round = turn && turn[0] === j
        if (round) nextTurn++
        const x = coords[2 * i], y = coords[2 * i + 1]
        if (!Number.isFinite(x)) { prev = NaN; continue }
        if (!Number.isFinite(prev)) ctx.moveTo(x, y)
        else if (wrap && Math.abs(x - prev) > wrap / 2) {
          const dx = prev > x ? wrap : -wrap
          ctx.lineTo(x + dx, y)
          ctx.moveTo(prev - dx, py)
          ctx.lineTo(x, y)
        } else if (round) {
          const next = 2 * route.path[j + 1]
          const u = coords[next], v = coords[next + 1]
          if (!Number.isFinite(u) || (wrap && Math.abs(x - u) > wrap / 2)) {
            ctx.lineTo(x, y)
          } else {
            // Keep the original point as the control and as the reference
            // for the following turn. A moveTo here would restart the dash.
            const enter = turn[1] / 1000, leave = turn[2] / 1000
            ctx.lineTo(x + (prev - x) * enter, y + (py - y) * enter)
            ctx.quadraticCurveTo(x, y, x + (u - x) * leave, y + (v - y) * leave)
          }
        } else ctx.lineTo(x, y)
        prev = x
        py = y
      }
    }
    ctx.setLineDash([(3 + rank * 2) * scale, (3 + rank) * scale])
    ctx.lineWidth = (2.5 + rank * 0.45) * scale
    ctx.strokeStyle = '#062e55cc'
    ctx.stroke()
    ctx.lineWidth = (1.25 + rank * 0.3) * scale
    ctx.strokeStyle = ['#a8eaff', '#5ed7ff', '#39caff'][rank]
    ctx.stroke()
  }
  ctx.restore()
}

const topology = new WeakMap<NetworkLayer, ReturnType<typeof networkBends>>()

/** One projection per shared vertex. On a globe reject hidden endpoints.
 * In a flat view draw both halves at the *current* longitude cut. */
export function paintNetwork(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  layer: NetworkLayer, project: Project, width: number, height: number,
  wrap: number, detail: RoadDetail, scale = 1) {
  const point = { x: 0, y: 0, edgeFade: 1 }
  const coords = new Float32Array(layer.nodes.length * 2)
  layer.nodes.forEach(([lon, lat], i) => {
    coords[i * 2] = project(lon, lat, point) && point.edgeFade > 0.01 ? point.x : NaN
    coords[i * 2 + 1] = point.y
  })
  if (layer.schema === 'shipping-v1') {
    paintShipping(ctx, layer, coords, width, height, wrap, detail, scale)
    return
  }
  let bends = topology.get(layer)
  if (!bends) {
    bends = networkBends(layer)
    topology.set(layer, bends)
  }
  const { first, second, pivots, pinned } = bends
  const tangent = layer.schema === 'roads-v1' ? new Float32Array(coords.length) : null
  const trim = new Float32Array(layer.nodes.length)
  const margin = MAX_LEG_PX * CORNER_FRACTION + 4
  for (const i of pivots) {
    const x = coords[2 * i], y = coords[2 * i + 1]
    if (!pinned[i] && (x < -margin || x > width + margin || y < -margin || y > height + margin)) continue
    const a = 2 * first[i], b = 2 * second[i]
    const dx = coords[a] - x, du = coords[b] - x
    // Both incident legs must be visible on the same side of the map cut.
    if (!Number.isFinite(dx + du) || (wrap && Math.max(Math.abs(dx), Math.abs(du)) > wrap / 2)) continue
    const lengthA = Math.hypot(dx, coords[a + 1] - y)
    const lengthB = Math.hypot(du, coords[b + 1] - y)
    if (pinned[i] && tangent) {
      if (!lengthA || !lengthB) continue
      // Bisect the incoming and outgoing directions. Shorten the handles
      // automatically for tight turns, and keep both sides tangent at i.
      const handle = Math.min(lengthA, lengthB, MAX_LEG_PX) / 8
      tangent[2 * i] = (dx / lengthA - du / lengthB) * handle
      tangent[2 * i + 1] = ((coords[a + 1] - y) / lengthA - (coords[b + 1] - y) / lengthB) * handle
    } else trim[i] = CORNER_FRACTION * Math.min(lengthA, lengthB, MAX_LEG_PX)
  }
  ctx.save()
  ctx.lineJoin = ctx.lineCap = 'round'
  if (wrap) {
    ctx.beginPath()
    ctx.rect((width - wrap) / 2, 0, wrap, height)
    ctx.clip()
  }
  function line(x: number, y: number, u: number, v: number) {
    if (Math.max(x, u) < -4 || Math.max(y, v) < -4 || Math.min(x, u) > width + 4 || Math.min(y, v) > height + 4) return
    ctx.moveTo(x, y)
    ctx.lineTo(u, v)
  }
  // Emit the quadratic just once, with the original bend as control point.
  function corner(i: number, neighbor: number, tx: number, ty: number) {
    if (!trim[i] || first[i] !== neighbor) return
    const x = coords[2 * i], y = coords[2 * i + 1]
    const k = 2 * second[i]
    const dx = coords[k] - x, dy = coords[k + 1] - y
    const t = trim[i] / Math.hypot(dx, dy)
    ctx.moveTo(tx, ty)
    ctx.quadraticCurveTo(x, y, x + dx * t, y + dy * t)
  }
  function direction(i: number, j: number) {
    if (!pinned[i] || !tangent || !(tangent[2 * i] || tangent[2 * i + 1])) return 0
    return first[i] === j ? 1 : second[i] === j ? -1 : 0
  }
  function edge(a: number, b: number) {
    const x = coords[a * 2], y = coords[a * 2 + 1], u = coords[b * 2], v = coords[b * 2 + 1]
    if (!Number.isFinite(x + u)) return
    if (wrap && Math.abs(x - u) > wrap / 2) {
      const dx = x > u ? wrap : -wrap
      line(x, y, u + dx, v)
      line(x - dx, y, u, v)
      return
    }
    const startDir = direction(a, b), endDir = direction(b, a)
    if (trim[a] || trim[b] || startDir || endDir) {
      if (Math.max(x, u) < -margin || Math.max(y, v) < -margin ||
          Math.min(x, u) > width + margin || Math.min(y, v) > height + margin) return
      const dx = u - x, dy = v - y
      const length = Math.hypot(dx, dy)
      const start = trim[a] / length, end = trim[b] / length
      const ax = x + dx * start, ay = y + dy * start
      const bx = u - dx * end, by = v - dy * end
      if (tangent && (startDir || endDir)) {
        ctx.moveTo(ax, ay)
        ctx.bezierCurveTo(
          ax + (startDir ? startDir * tangent[2 * a] : (bx - ax) / 3),
          ay + (startDir ? startDir * tangent[2 * a + 1] : (by - ay) / 3),
          bx + (endDir ? endDir * tangent[2 * b] : (ax - bx) / 3),
          by + (endDir ? endDir * tangent[2 * b + 1] : (ay - by) / 3),
          bx, by,
        )
      } else line(ax, ay, bx, by)
      corner(a, b, ax, ay)
      corner(b, a, bx, by)
    } else line(x, y, u, v)
  }
  function stroke(color: string, size: number) {
    ctx.strokeStyle = color
    ctx.lineWidth = size * scale
    ctx.stroke()
  }
  if (layer.schema === 'roads-v1') {
    const minimum = detail === 'local' ? 0 : detail === 'regional' ? 1 : 2
    for (let rank = Math.min(minimum, bends.highest); rank <= bends.highest; rank++) {
      ctx.beginPath()
      for (const [a, b, tier] of layer.segments) if (rank === tier) edge(a, b)
      stroke('#3d221bc4', [1.6, 2.3, 3.2][rank])
      stroke(['#ffefd1', '#ffce73', '#ff9847'][rank], [0.8, 1.15, 1.9][rank])
    }
  } else {
    // Keep frontiers continuous at every scale, including transparent exports.
    for (const frontier of [true, false]) {
      ctx.beginPath()
      for (const [a, b, left, right] of layer.edges) {
        if ((left < 0 || right < 0) === frontier) edge(a, b)
      }
      stroke('#28183bc9', detail === 'local' ? 2.8 : 1.7)
      stroke(frontier ? '#ffdb99' : '#f6c4ff', detail === 'local' ? 1.35 : 0.85)
    }
  }
  ctx.restore()
}
