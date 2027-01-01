import { arc, degrees, edgeCost, footStep, INF, measureLine, parentOf, PI, RAD, sample, triangles, waterIndexAt, workspace } from './grid.mjs'

// Walk shared pixel sides, including the rotated sides of adjacent cube faces.
// Extrapolate one sample past the edge and let the evidence frame select the face.
function lattice(g) {
  const spec = g.meta.cube ?? g.meta
  const { width, height, frames } = spec
  const pitch = frames ? Math.sqrt(4 * PI / 6) / width : PI / height
  const index = (x, y) => waterIndexAt(spec, x, y)
  function center(x, y, face) {
    if (!frames) return [((x + 0.5) / width - 0.5) * 2 * PI, (0.5 - (y + 0.5) / height) * PI]
    const [normal, right, down] = frames[face]
    const u = Math.tan(((x + 0.5) / width - 0.5) * PI / 2)
    const v = Math.tan(((y + 0.5) / height - 0.5) * PI / 2)
    const axis = i => normal[i] + right[i] * u + down[i] * v
    return [Math.atan2(axis(1), axis(0)), Math.atan2(axis(2), Math.hypot(axis(0), axis(1)))]
  }
  function point(i) {
    return center(i % width, Math.floor(i / width) % height, Math.floor(i / (width * height)))
  }
  function next(i, dx, dy) {
    const x = i % width + dx, y = Math.floor(i / width) % height + dy
    if (x >= 0 && x < width && y >= 0 && y < height) return i + dx + dy * width
    if (!frames) return dy ? -1 : i - dx * (width - 1)
    return index(...center(x, y, Math.floor(i / (width * height))))
  }
  function code(i) {
    if (i < 0) return 0
    if (g.native && sample(g, ...point(i)) < 2) return 0
    if (frames) return g.pixels[i]
    const x = i % width, y = Math.floor(i / width)
    const block = g.tile[(y >> 4) * (width >> 4) + (x >> 4)]
    return block < 0 ? 0 : g.pixels[block * 256 + (y & 15) * 16 + (x & 15)]
  }
  return { index, point, next, code, pitch, count: pixelCount(g) }
}

const moves = [[-1, 0], [1, 0], [0, -1], [0, 1]]
const pixelCount = g => g.meta.cube ? g.pixels.length : g.meta.width * g.meta.height
const patchLimit = g => Math.min(131072, pixelCount(g))

// Recheck provisional single-site seats after ordinary land and maritime
// service. A local walking path must not reroute the freight network.
export function localAccess(t, sites, candidates, owner, centers, walk, addPath) {
  const isolated = new Set(centers.filter(i => !sites[i].admin))
  for (const { i, k } of candidates) {
    isolated.delete(i)
    isolated.delete(k)
  }
  const seats = sites.map(s => owner[s.node])
  sites.forEach((_, i) => {
    // Preserve receiving seats and overseas assignments.
    if (centers[seats[i]] !== i) {
      isolated.delete(i)
      isolated.delete(centers[seats[i]])
    }
  })
  if (!isolated.size || sites.length < 2 || !t.l) return
  // Only a district sharing a side can receive the site. Otherwise a long
  // trail through a third district can create an enclave rather than fix one.
  const neighbors = new Map()
  for (const i of isolated) neighbors.set(seats[i], new Set())
  for (let j = 0; j < t.adj.length; j++) {
    const a = owner[Math.floor(j / 3)], b = owner[t.adj[j]]
    const hosts = neighbors.get(a)
    if (!hosts || a === b || !(b >= 0) || hosts.has(b)) continue
    const [p, q] = boundary(t, Math.floor(j / 3), t.adj[j])
    clipCoast(t.g, p, q, () => hosts.add(b))
  }
  const { g, xy } = t
  const { point, code, index, next } = lattice(g)
  const position = node => [xy[2 * node], xy[2 * node + 1]]
  const targets = new Map()
  const anchors = sites.map(({ node }, i) => {
    const p = t.anchor?.[node] ?? index(...position(node))
    if (!targets.has(p)) targets.set(p, [])
    targets.get(p).push(i)
    return p
  })
  const limit = g.meta.radiusM
  const size = patchLimit(g), search = workspace(size, true)
  const patch = { g, l: 0, off: new Uint32Array(size + 1) }
  const pixels = new Int32Array(size)
  const coords = new Float64Array(2 * size)
  const cells = new Map()
  function visit(p) {
    const id = cells.size
    cells.set(p, id)
    pixels[id] = p
    coords.set(point(p), 2 * id)
    return id
  }
  function path(i, k, end) {
    const points = [position(sites[k].node)]
    // Test shortcuts on the exported pixel centers. Sub-ulp differences in
    // atan2 can otherwise pick opposite sides of a corner in Node and Chrome.
    for (let j = end; j >= 0; j = search.prev[j]) {
      points.push([degrees(coords[j * 2]) * RAD, degrees(coords[j * 2 + 1]) * RAD])
    }
    points.push(position(sites[i].node))
    const { cost, length, line } = measureLine(g, points.reverse(), false)
    if (cost > 0 && cost + walk[k] <= limit) return { i, k, line, length, cost: cost + walk[k] }
  }
  // The original election order breaks ties between two isolated seats.
  // There are no chains of transfers and no new population thresholds.
  const merged = new Map()
  for (const i of isolated) {
    const hosts = neighbors.get(seats[i])
    if (!hosts.size) continue
    let best, limited = false
    const source = anchors[i]
    if (code(source) < 2) continue
    cells.clear()
    visit(source)
    const access = (j, distance) => {
      const p = pixels[j]
      for (const k of targets.get(p) ?? []) {
        if (!hosts.has(seats[k]) || !Number.isFinite(walk[k])) continue
        if (merged.has(seats[k]) || (isolated.has(k) && seats[k] > seats[i])) continue
        const candidate = path(i, k, j)
        if (candidate && (!best || candidate.cost < best.cost)) best = candidate
      }
      if (distance >= limit) return
      const edges = []
      for (const [dx, dy] of moves) {
        const q = next(p, dx, dy), z = code(q)
        if (z < 2) continue
        let v = cells.get(q)
        if (v === undefined) {
          if (cells.size === size) { limited = true; continue }
          v = visit(q)
        }
        if (search.pos[v] === -2) continue
        const metres = g.r * arc(coords[2 * j], coords[2 * j + 1], coords[2 * v], coords[2 * v + 1])
        edges.push({ to: v, cost: footStep(g, code(p), z, metres) })
      }
      return edges
    }
    search.solve({ ...patch, access }, [[[0, 0]]], { single: true, limit })
    if (best && !limited) {
      merged.set(seats[i], seats[best.k])
      addPath(best)
    }
  }
  for (let i = 0; i < t.n; i++) owner[i] = merged.get(owner[i]) ?? owner[i]
}

function classifyOverflow(grid, pixels, firstCut, entries, pending, connected) {
  const visited = new Uint8Array(Math.ceil(grid.count / 8))
  const seen = pixel => visited[pixel >> 3] & (1 << (pixel & 7))
  const mark = pixel => { visited[pixel >> 3] |= 1 << (pixel & 7) }
  for (const pixel of pixels) mark(pixel)
  let frontier = pixels.subarray(firstCut)
  let served = false
  search: while (frontier.length) {
    const layer = []
    for (const pixel of frontier) {
      for (const [dx, dy] of moves) {
        const neighbor = grid.next(pixel, dx, dy)
        if (neighbor < 0 || seen(neighbor) || grid.code(neighbor) < 2) continue
        mark(neighbor)
        if (entries.has(neighbor) || connected.has(neighbor)) {
          served = true
          break search
        }
        layer.push(neighbor)
      }
    }
    frontier = layer
  }
  for (const pixel of pending) {
    if (!seen(pixel)) continue
    if (served) connected.add(pixel)
    else pending.delete(pixel)
  }
}

// Only investigate disconnected anchors. Build a reusable local patch of
// dry evidence pixels, then compare all approaches using the seat's cost
// to the entry pixel plus the walk through the patch. No global pixel labels.
function approaches(t, w, missing) {
  const { g, xy } = t
  const grid = lattice(g)
  const { index, point, next, code, pitch } = grid
  const anchor = i => t.anchor?.[i] ?? index(xy[2 * i], xy[2 * i + 1])
  const entries = new Map()
  function cheaper(a, b) {
    return b === undefined || w.d[a] < w.d[b] || (w.d[a] === w.d[b] && w.owner[a] < w.owner[b])
  }
  for (let i = 0; i < t.n; i++) {
    if (w.owner[i] < 0) continue
    const p = anchor(i)
    if (cheaper(i, entries.get(p))) entries.set(p, i)
  }
  // Cap scratch space even for very coarse simulation cells on a large root.
  const size = patchLimit(g)
  const search = workspace(size)
  const pixels = new Int32Array(size), depth = new Uint32Array(size)
  const off = Uint32Array.from({ length: size + 1 }, (_, i) => 4 * i)
  const adj = new Int32Array(size * 4), length = new Uint32Array(size * 4)
  const patch = { l: 0, g, off, adj, length }
  const pending = new Set(missing.map(anchor))
  const connected = new Set()
  for (const i of missing) {
    pixels[0] = anchor(i)
    if (!pending.has(pixels[0])) continue
    if (code(pixels[0]) < 2) { w.owner[i] = -2; continue }
    const parent = parentOf(t, i)
    const span = Math.ceil(Math.sqrt(g.area[parent]) / (g.meta.radius * pitch))
    const cells = new Map([[pixels[0], 0]])
    let reach = Infinity
    let firstCut = -1
    for (let j = 0; j < cells.size; j++) {
      const p = pixels[j]
      // Once we reach a served anchor include the neighboring parent
      // scale as well, so the first contact need not win the assignment.
      if (!Number.isFinite(reach) && entries.has(p)) reach = depth[j] + span
      for (let dir = 0; dir < 4; dir++) {
        const slot = 4 * j + dir
        length[slot] = 0
        adj[slot] = -1
        const q = next(p, ...moves[dir])
        if (code(q) < 2) continue
        if (!cells.has(q)) {
          if (depth[j] >= reach) continue
          if (cells.size >= size) {
            if (firstCut < 0) firstCut = j
            continue
          }
          depth[cells.size] = depth[j] + 1
          pixels[cells.size] = q
          cells.set(q, cells.size)
        }
        adj[slot] = cells.get(q)
      }
    }
    if (!Number.isFinite(reach)) {
      if (firstCut < 0) {
        for (const pixel of cells.keys()) pending.delete(pixel)
      } else {
        if (!connected.has(pixels[0])) {
          classifyOverflow(grid, pixels, firstCut, entries, pending, connected)
        }
        if (connected.has(pixels[0])) w.owner[i] = -2
      }
      continue
    }
    for (let j = 0; j < cells.size; j++) {
      const p = pixels[j], a = point(p)
      for (let slot = 4 * j; slot < 4 * j + 4; slot++) {
        const k = adj[slot]
        if (k < 0 || k >= j) continue
        const q = pixels[k]
        const cost = footStep(g, code(p), code(q), arc(...a, ...point(q)) * g.r)
        length[slot] = cost
        // Across a face seam the returning direction can be rotated.
        for (let r = 4 * k; r < 4 * k + 4; r++) if (adj[r] === j) length[r] = cost
      }
    }
    search.solve(patch, [[[0, 0]]], { single: true })
    let best = INF, seat = -1
    for (const j of search.touched) {
      const k = entries.get(pixels[j])
      if (k === undefined) continue
      const cost = search.d[j] + w.d[k]
      if (cost < best || (cost === best && w.owner[k] < seat)) {
        best = cost
        seat = w.owner[k]
      }
    }
    w.owner[i] = seat
    w.d[i] = best
    if (seat < 0) w.owner[i] = -2
  }
}

// Compete only inside the new territory. Never move an existing member,
// open a shortcut for freight, or propagate through the ocean.
function extend(t, w, targets, count, lake) {
  if (!targets.length) return
  const length = new Uint32Array(t.adj.length)
  const starts = Array.from({ length: count + 1 }, () => [])
  const step = (i, k) => Math.max(1, Math.round(t.g.r *
    arc(t.xy[2 * i], t.xy[2 * i + 1], t.xy[2 * k], t.xy[2 * k + 1])))
  for (const i of targets) {
    if (!lake && w.owner[i] >= 0) starts[w.owner[i]].push([i, w.d[i]])
    for (let j = 3 * i; j < 3 * i + 3; j++) {
      const k = t.adj[j]
      if (k < 0 || !t.z[k] || (!lake && !t.length[j])) continue
      const cost = lake ? step(i, k) : edgeCost(t, j, false)
      if (lake && t.z[k] >= 2) starts[w.owner[k] < 0 ? count : w.owner[k]].push([i, cost])
      else length[j] = cost
    }
  }
  const owner = w.owner.slice()
  w.solve({ ...t, length }, starts, { free: false })
  for (const i of targets) {
    if (w.owner[i] >= 0 && w.owner[i] < count) owner[i] = w.owner[i]
  }
  w.owner.set(owner)
}

export function territory(t, w, districts) {
  const missing = [], lakes = []
  for (let i = 0; i < t.n; i++) {
    if (t.z[i] === 1) lakes.push(i)
    else if (t.z[i] >= 2 && w.owner[i] < 0) missing.push(i)
  }
  if (missing.length && districts.length) {
    approaches(t, w, missing)
    extend(t, w, missing, districts.length, false)
  }
  const reasons = { isolated: 0, unresolved: 0, no_seat: 0 }
  for (const i of missing) {
    if (w.owner[i] >= 0) continue
    if (!districts.length) reasons.no_seat++
    else if (w.owner[i] === -2) reasons.unresolved++
    else reasons.isolated++
    w.owner[i] = -1
  }
  extend(t, w, lakes, districts.length, true)
  return reasons
}

function boundary(t, a, b) {
  function face(i) {
    let corners
    triangles(t.g, parentOf(t, i), t.l, (j, p, q, r) => {
      if (i === j) corners = [p.slice(), q.slice(), r.slice()]
    })
    return corners
  }
  const other = face(b)
  const ends = face(a).filter((p) => other.some((q) => p.every((v, i) => q[i] === v)))
  if (ends.length !== 2) throw Error('District edge does not have two vertices')
  return ends.map(angles)
}

// Use one spherical arc for each shared side. In a mixed coastal triangle the
// dry end can be on either side, or separated by a narrow stretch of ocean.
function angles(p) {
  const lat = degrees(Math.atan2(p[1], Math.hypot(p[0], p[2])))
  const lon = degrees(Math.atan2(p[2], p[0]))
  return [Math.abs(lat) === 90 ? 0 : lon === 180 ? -180 : lon, lat]
}

function xyz([x, y]) {
  return [Math.cos(x * RAD) * Math.cos(y * RAD), Math.sin(y * RAD), Math.sin(x * RAD) * Math.cos(y * RAD)]
}

function sea(g, p, side = 1) {
  // At an exact pixel edge atan may differ by an ulp across JS engines.
  return sample(g, p[0] * RAD, p[1] * RAD, side * 16 * Number.EPSILON) === 0
}

function distance(p, q) {
  return arc(p[0] * RAD, p[1] * RAD, q[0] * RAD, q[1] * RAD)
}

export function clipCoast(g, p, q, emit, firstShore = false) {
  const a = xyz(p), b = xyz(q)
  const at = f => angles(a.map((v, i) => v + f * (b[i] - v)))
  const pitch = g.meta.cube ? 1 / g.meta.cube.width : PI / g.meta.height
  const steps = Math.max(1, Math.ceil(2 * distance(p, q) / pitch))
  let start = sea(g, p) ? null : p
  for (let j = 1; j <= steps; j++) {
    const wet = sea(g, j === steps ? q : at(j / steps))
    if (wet === (start === null)) continue
    let water = (wet ? j : j - 1) / steps
    let land = (wet ? j - 1 : j) / steps
    for (let k = 0; k < 20; k++) {
      const mid = (land + water) / 2
      if (sea(g, at(mid))) water = mid
      else land = mid
    }
    // Stay on the ocean side even under an unguarded point query.
    const inside = at(Math.max(0, Math.min(1, water + 4 * (water - land))))
    const coast = sea(g, inside) ? inside : at(water)
    if (start) {
      emit(start, coast)
      if (firstShore) return
    }
    start = wet ? null : coast
  }
  if (start) emit(start, q)
}

// A model-grid vertex is stored as Float32. The exact shoreline can be
// one rounding interval away, especially at cube corners and the poles.
function shoreVertex(g, p) {
  const [x, y, z] = xyz(p)
  const lon = p[0] * RAD, cos = Math.cos(lon), sin = Math.sin(lon)
  for (let i = 0; i < 8; i++) {
    // Avoid probing exactly along meridians or cube diagonals.
    const bearing = (i + 0.5) * PI / 4
    const east = Math.cos(bearing) * 2 ** -23
    const north = Math.sin(bearing) * 2 ** -23
    const q = angles([x - east * sin - north * y * cos, y + north * Math.hypot(x, z),
      z + east * cos - north * y * sin])
    if (sea(g, q) && sea(g, q, -1)) return q
  }
  return p
}

// At a fan interrupted by ocean cells, the mesh vertex can still be inland.
// Continue only to the first actual shoreline inside an incident wet triangle.
function finishCoasts(t, nodes, ends, add) {
  const pending = new Map()
  ends.forEach((pair, i) => {
    if (!pair) return
    const p = nodes[i]
    if (!sea(t.g, p)) pending.set(p.join(','), { i, pair })
    else if (!sea(t.g, p, -1)) nodes[i] = shoreVertex(t.g, p)
  })
  if (!pending.size) return
  const raster = lattice(t.g)
  for (let i = 0; i < t.n; i++) {
    if (t.z[i]) continue
    const center = t.anchor ? raster.point(t.anchor[i]).map(v => v / RAD) : [t.xy[2 * i] / RAD, t.xy[2 * i + 1] / RAD]
    if (!sea(t.g, center)) continue
    triangles(t.g, parentOf(t, i), t.l, (id, a, b, c) => {
      if (id !== i) return
      for (const vertex of [a, b, c]) {
        const p = angles(vertex)
        const end = pending.get(p.join(','))
        if (!end) continue
        const d = distance(p, center)
        if (d < (end.d ?? Infinity)) Object.assign(end, { d, center })
      }
    })
  }
  for (const { i, pair, center } of pending.values()) {
    if (center) clipCoast(t.g, nodes[i], center, (p, q) => add(p, q, ...pair), true)
    else nodes[i] = shoreVertex(t.g, nodes[i])
  }
}

export function boundaries(t, owner) {
  const edges = [], nodes = [], ends = [], indices = new Map()
  function node(p) {
    const key = p.join(',')
    if (!indices.has(key)) {
      indices.set(key, nodes.length)
      nodes.push(p)
    }
    return indices.get(key)
  }
  function add(p, q, a, b) {
    const i = node(p), k = node(q)
    if (i === k) return
    edges.push([i, k, a, b])
    ends[i] = ends[i] === undefined ? [a, b] : null
    ends[k] = ends[k] === undefined ? [a, b] : null
  }
  for (let i = 0; i < t.n; i++) {
    if (!t.z[i]) continue
    for (let j = 3 * i; j < 3 * i + 3; j++) {
      const k = t.adj[j]
      if (k <= i || !t.z[k] || owner[i] === owner[k]) continue
      const [p, q] = boundary(t, i, k)
      clipCoast(t.g, p, q, (x, y) => add(x, y, owner[i], owner[k]))
    }
  }
  finishCoasts(t, nodes, ends, add)
  return { edges, nodes }
}
