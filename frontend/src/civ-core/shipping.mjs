import { RAD, PI, arc, degrees, pixel, traverse, workspace } from './grid.mjs'

// The lattice only proposes routes. Test every arc, including shortened
// segments and port approaches, on the original spherical evidence raster.
function wet(g, a, b) {
  return traverse(g, ...a, ...b, false, true) >= 0
}

function seaGraph(g) {
  const { width, height } = g.meta
  const cols = Math.min(width, 1024),
    rows = cols / 2
  const n = cols * rows
  const off = new Int32Array(n + 1)
  const x = new Float64Array(cols),
    y = new Float64Array(rows)
  for (let i = 0; i < cols; i++)
    x[i] = ((Math.floor(((i + 0.5) * width) / cols) + 0.5) / width - 0.5) * 2 * PI
  for (let i = 0; i < rows; i++) y[i] = (0.5 - (Math.floor(((i + 0.5) * height) / rows) + 0.5) / height) * PI
  const xy = (k) => [x[k % cols], y[Math.floor(k / cols)]]
  const sea = new Uint8Array(n)
  let count = 0
  for (let i = 0; i < n; i++) {
    if (!pixel(g, (((i % cols) + 0.5) * width) / cols, ((Math.floor(i / cols) + 0.5) * height) / rows)) {
      sea[i] = 1
      count++
    }
  }
  const adj = new Int32Array(count * 8),
    length = new Uint32Array(count * 8)
  const next = new Uint8Array(n)
  let size = 0
  // Generate undirected arcs once. Compact the eight slots per sea cell in place.
  for (let i = 0; i < n; i++) off[i + 1] = off[i] + 8 * sea[i]
  for (let i = 0; i < n; i++) {
    if (!sea[i]) continue
    const col = i % cols,
      row = i - col
    for (let j = 0; j < 4; j++) {
      const k = row + (j ? cols : 0) + ((col + (j ? j - 2 : 1) + cols) % cols)
      if (!sea[k]) continue
      const a = xy(i),
        b = xy(k)
      if (!wet(g, a, b)) continue
      const p = off[i] + next[i]++,
        q = off[k] + next[k]++
      adj[p] = k
      adj[q] = i
      length[p] = length[q] = Math.max(1, Math.round(g.r * arc(...a, ...b)))
    }
  }
  for (let i = 0; i < n; i++) {
    const start = off[i]
    off[i] = size
    for (let j = start; j < start + next[i]; j++) {
      adj[size] = adj[j]
      length[size++] = length[j]
    }
  }
  off[n] = size
  return { l: 0, g, off, adj, length, xy, cols, n }
}

// The settlement marker is on land. Stop the charted line on the sea side
// of the shore. If the nearest inlet has no outlet, never jump a headland.
function berths(graph, ports) {
  const { g, cols, off, xy } = graph
  const { width, height } = g.meta
  const step = width / cols
  const used = new Set(),
    starts = []
  const cell = PI / height
  const reach = Math.max(2 * step, Math.ceil(Math.sqrt((4 * PI) / g.meta.parents) / cell))
  for (const port of ports) {
    const px = ((port.lon + 180) * width) / 360,
      py = ((90 - port.lat) * height) / 180
    const aspect = Math.max(0.1, Math.cos(port.lat * RAD))
    let anchor,
      best = reach * reach
    for (let dy = -reach; dy <= reach; dy++) {
      const y = Math.floor(py) + dy
      if (y < 0 || y >= height || (y + 0.5 - py) ** 2 > best) continue
      const extent = Math.ceil(Math.sqrt(best) / aspect)
      for (let dx = -extent; dx <= extent; dx++) {
        const x = Math.floor(px) + dx
        const d = ((x + 0.5 - px) * aspect) ** 2 + (y + 0.5 - py) ** 2
        if (d >= best || pixel(g, x, y)) continue
        best = d
        anchor = [(x + width) % width, y]
      }
    }
    if (!anchor) continue
    const [ax, ay] = anchor
    const point = [(ax + 0.5) * cell - PI, PI / 2 - (ay + 0.5) * cell]
    let node = -1,
      distance = Infinity
    for (let dy = -2; dy <= 2; dy++)
      for (let dx = -2; dx <= 2; dx++) {
        const i = (Math.floor(ay / step) + dy) * cols + ((Math.floor(ax / step) + dx + cols) % cols)
        if (!(off[i + 1] > off[i]) || used.has(i)) continue
        const q = xy(i),
          d = arc(...point, ...q)
        if (d >= distance || !wet(g, point, q)) continue
        distance = d
        node = i
      }
    if (node < 0) continue
    used.add(node)
    starts.push({ ...port, node, point, access: Math.round(distance * g.r) })
  }
  return starts
}

function passages(graph, w, ports, backbone) {
  if (ports.length < 2) return []
  w.solve(
    graph,
    ports.map((p) => [[p.node, p.access]]),
  )
  const pairs = new Map()
  for (let a = 0; a < graph.n; a++) {
    const i = w.owner[a]
    if (i < 0) continue
    for (let j = graph.off[a]; j < graph.off[a + 1]; j++) {
      const b = graph.adj[j],
        k = w.owner[b]
      if (i >= k) continue
      const cost = w.d[a] + graph.length[j] + w.d[b]
      const key = i * ports.length + k
      if (cost < (pairs.get(key)?.cost ?? Infinity)) pairs.set(key, { i, k, a, b, cost })
    }
  }
  return backbone(
    ports.length,
    [...pairs.values()].sort((a, b) => a.cost - b.cost || a.i - b.i || a.k - b.k),
  )
}

function course(graph, w, a, b, from, to) {
  const line = []
  function add(p) {
    while (line.length > 1 && wet(graph.g, line.at(-2), p)) line.pop()
    line.push(p)
  }
  const reverse = []
  for (; a >= 0; a = w.prev[a]) reverse.push(a)
  add(from.point)
  for (const node of reverse.reverse()) add(graph.xy(node))
  for (; b >= 0; b = w.prev[b]) add(graph.xy(b))
  add(to.point)
  return line
}

// Walk each crossed pixel of the equirectangular chord as well. A
// great circle can clear a cape while its projected chord clips it.
export function flatWater(g, a, b) {
  const scale = g.meta.height / PI
  // Endpoint projection and longitude wrapping both round at map scale.
  // Snap only arithmetic ties, keeping half-open pixel ownership on edges.
  const eps = 8 * Number.EPSILON * g.meta.width
  const snap = (v) => Math.abs(v - Math.round(v)) <= eps ? Math.round(v) : v
  const x = snap((a[0] + PI) * scale),
    y = snap((PI / 2 - a[1]) * scale)
  const span = snap((b[0] + PI) * scale) - x
  const dx = span > g.meta.height ? span - g.meta.width :
    span < -g.meta.height ? span + g.meta.width : span
  const dy = snap((PI / 2 - b[1]) * scale) - y
  const cornerError = eps * (Math.abs(dx) + Math.abs(dy))
  let i = Math.floor(x),
    j = Math.floor(y)
  const sx = Math.sign(dx),
    sy = Math.sign(dy)
  for (;;) {
    if (pixel(g, i, j)) return false
    const u = dx ? (i + Number(sx > 0) - x) / dx : Infinity
    const v = dy ? (j + Number(sy > 0) - y) / dy : Infinity
    if (Math.min(u, v) >= 1) return true
    // A corner touch has zero length in either side pixel. Compare
    // cross-products to avoid amplifying errors on nearly axial chords.
    const corner = dx && dy && Math.abs((i + Number(sx > 0) - x) * dy -
      (j + Number(sy > 0) - y) * dx) <= cornerError
    if (corner || u <= v) i += sx
    if (corner || v <= u) j += sy
  }
}

// Long coastal trips are not blue-water crossings. Require at least
// one waypoint farther from dry land than the service radius.
function offshore(g, p, range) {
  const step = PI / g.meta.height,
    angle = range / g.r
  const x = (p[0] + PI) / step,
    y = (PI / 2 - p[1]) / step
  const h = Math.ceil(angle / step)
  const w = Math.min(g.meta.height, Math.ceil(h / Math.cos(Math.min(PI / 2, Math.abs(p[1]) + angle))))
  for (let j = Math.max(0, Math.floor(y) - h); j <= Math.min(g.meta.height - 1, Math.floor(y) + h); j++) {
    for (let i = Math.floor(x) - w; i <= Math.floor(x) + w; i++) {
      if (pixel(g, i, j) && arc(...p, (i + 0.5) * step - PI, PI / 2 - (j + 0.5) * step) <= angle) return false
    }
  }
  return true
}

// Subdivide great circles so neither the map cut nor the globe horizon
// leaves long straight chords. Follow the minor arc across the date line.
function chart(g, line) {
  const path = [line[0]]
  function append(a, b, depth = 0) {
    const span = b[0] - a[0]
    if (depth >= 24) return false
    if (
      Math.abs(Math.sin(span / 2)) > Math.sin(RAD / 2) ||
      Math.abs(b[1] - a[1]) > RAD ||
      !flatWater(g, a, b)
    ) {
      const c = Math.cos(a[1]),
        d = Math.cos(b[1])
      const x = c * Math.cos(a[0]) + d * Math.cos(b[0])
      const y = c * Math.sin(a[0]) + d * Math.sin(b[0])
      const mid = [Math.atan2(y, x), Math.atan2(Math.sin(a[1]) + Math.sin(b[1]), Math.hypot(x, y))]
      return append(a, mid, depth + 1) && append(mid, b, depth + 1)
    }
    path.push(b)
    return true
  }
  for (let j = 1; j < line.length; j++) if (!append(line[j - 1], line[j])) return null
  // Keep the raster anchors on their original side of pixel edges. Only
  // trigonometric midpoints need the cross-runtime half-step guard.
  const anchors = new Set(line)
  const rasterDegrees = (v) => Math.round((v / RAD) * 1e8) / 1e8
  const points = path.map((p) => p.map(anchors.has(p) ? rasterDegrees : degrees))
  // Reject an ambiguous segment if rounding moves it onto the shore.
  let previous = null
  for (const p of points) {
    const q = p.map((v) => v * RAD)
    if (previous && (!wet(g, previous, q) || !flatWater(g, previous, q))) return null
    previous = q
  }
  return points
}

// A quadratic lies inside its control triangle. Subdivide its pixel-space
// bounding box until it is all water. If a box remains ambiguous, shorten
// the turn, never cut across a headland. Pixel lookup wraps at the date line.
function clearTurn(g, x, y, u, v, a, b, depth = 0) {
  const right = Math.floor(Math.max(x, u, a))
  const bottom = Math.floor(Math.max(y, v, b))
  for (let row = Math.floor(Math.min(y, v, b)); row <= bottom; row++) {
    for (let col = Math.floor(Math.min(x, u, a)); col <= right; col++) {
      if (!pixel(g, col, row)) continue
      if (depth >= 8 || pixel(g, x, y) || pixel(g, a, b)) return false
      const lx = (x + u) / 2,
        ly = (y + v) / 2
      const rx = (u + a) / 2,
        ry = (v + b) / 2
      const mx = (lx + rx) / 2,
        my = (ly + ry) / 2
      return clearTurn(g, x, y, lx, ly, mx, my, depth + 1) && clearTurn(g, mx, my, rx, ry, a, b, depth + 1)
    }
  }
  return true
}

// Store fractions of the two legs in thousandths, not extra chart vertices.
// Using at most 49% on either side leaves adjacent turns disjoint.
export function seaTurns(g, points) {
  const turns = []
  const scale = g.meta.width / 360
  const delta = (x) => (((x + 540) % 360) - 180) * scale
  for (let i = 1; i + 1 < points.length; i++) {
    const [lon, lat] = points[i]
    const x = (lon + 180) * scale,
      y = (90 - lat) * scale
    const dx = delta(points[i - 1][0] - lon),
      dy = (lat - points[i - 1][1]) * scale
    const ex = delta(points[i + 1][0] - lon),
      ey = (lat - points[i + 1][1]) * scale
    const aspect = Math.cos(lat * RAD)
    const before = Math.hypot(dx * aspect, dy),
      after = Math.hypot(ex * aspect, ey)
    if (!before || !after) continue
    // Skip almost straight subdivision points and reversals.
    if (Math.abs(dx * ey - ex * dy) * aspect < 0.01 * before * after) continue
    for (let fraction = 490; fraction >= 1; fraction /= 2) {
      const trim = fraction * Math.min(before, after)
      const enter = Math.round(trim / before),
        leave = Math.round(trim / after)
      if (!enter || !leave) break
      if (
        !clearTurn(
          g,
          x + (dx * enter) / 1000,
          y + (dy * enter) / 1000,
          x,
          y,
          x + (ex * leave) / 1000,
          y + (ey * leave) / 1000,
        )
      )
        continue
      turns.push([i, enter, leave])
      break
    }
  }
  return turns
}

export function shipping(g, sites, backbone) {
  const ports = sites
    .map((s, i) => ({ ...s, i }))
    .filter((s) => s.ocean)
    .sort((a, b) => b.population - a.population || a.i - b.i)
  const nodes = [],
    routes = [],
    links = []
  const layer = { nodes, routes, ports: ports.length, berths: 0 }
  if (ports.length < 2) return { layer, links }
  const graph = seaGraph(g)
  const starts = berths(graph, ports)
  layer.berths = starts.length
  const w = workspace(graph.n, true)
  const seen = new Set(),
    indices = new Map()
  function node(p) {
    const key = p.join(',')
    if (!indices.has(key)) {
      indices.set(key, nodes.length)
      nodes.push(p)
    }
    return indices.get(key)
  }
  const R = g.meta.radiusM
  function connect(list, ocean) {
    for (const edge of passages(graph, w, list, backbone)) {
      if (ocean && !edge.tree) continue
      const from = list[edge.i],
        to = list[edge.k]
      const key = from.i * sites.length + to.i
      if (seen.has(key)) continue
      const line = course(graph, w, edge.a, edge.b, from, to)
      let metres = 0
      for (let j = 1; j < line.length; j++) metres += g.r * arc(...line[j - 1], ...line[j])
      metres = Math.round(metres)
      const longVoyage = metres > 2 * R
      if (!metres || ocean !== longVoyage) continue
      const points = chart(g, line)
      if (!points) continue
      if (ocean && !points.some(([lon, lat]) => offshore(g, [lon * RAD, lat * RAD], R))) continue
      const path = points.map(node)
      seen.add(key)
      const rank = ocean ? 2 : metres > R || from.major || to.major ? 1 : 0
      const turns = seaTurns(g, points)
      const route = { from: from.id, to: to.id, rank, length_km: metres / 1000, path }
      if (turns.length) route.turns = turns
      routes.push(route)
      // Scenario: twice off-road speed and a fixed terminal penalty for
      // loading and landing. Charge both even on very short crossings.
      links.push({ i: from.i, k: to.i, rank, metres, cost: Math.round(metres / 2 + R / 4) })
    }
  }
  connect(starts, false)
  connect(
    starts.filter((p) => p.major || p.admin),
    true,
  )
  return { layer, links }
}
