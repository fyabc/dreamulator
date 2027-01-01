// Same module in Node and a dedicated browser worker. Lengths are metres.
export const PI = Math.PI,
  RAD = PI / 180,
  INF = 0xffffffff,
  MIB = 1048576

// Serialize angles at 1e-8 degree (about a millimetre on Earth). Snap
// half-way cases within a few floating-point units of a half-turn so
// differences in atan2 across runtimes cannot flip exact chart midpoints.
export const degrees = angle => Math.round((angle / RAD + 8 * Number.EPSILON * 180) * 1e8) / 1e8

export function decode(meta, mesh, raster) {
  let k = 0
  const read = (Type, len) => {
    const view = new Type(mesh, k, len)
    k += view.byteLength
    return view
  }
  const { parents: n, vertices: v, sides: e, width, height } = meta
  const id = read(Uint32Array, n),
    centers = read(Float32Array, 3 * n),
    z = read(Float32Array, n)
  const budget = read(Uint32Array, n),
    area = read(Float32Array, n),
    off = read(Uint32Array, n + 1)
  const vertices = read(Float32Array, 3 * v),
    ring = read(Uint32Array, e),
    twin = read(Int32Array, e),
    type = read(Uint8Array, n)
  if (k !== mesh.byteLength || raster.byteLength !== meta.evidence[0]) throw Error('输入长度不符')
  const end = meta.sourceLand?.offset ?? raster.byteLength
  const tile = new Int32Array(raster, 0, meta.cube ? 0 : (width * height) / 256),
    pixels = new Uint8Array(raster, tile.byteLength, (meta.native?.offset ?? end) - tile.byteLength)
  const native = meta.native ? new Uint8Array(raster, meta.native.offset, end - meta.native.offset) : null
  const sourceLand = meta.sourceLand ? new Uint8Array(raster, end) : null
  if (sourceLand && sourceLand.length !== Math.ceil(meta.sourceLand.width * meta.sourceLand.height / 8)) {
    throw Error('Invalid source heightmap mask')
  }
  const side = meta.cube?.width
  if (side && pixels.length !== 6 * side * side) throw Error('Invalid cube terrain length')
  const cuts = side ? Float64Array.from({ length: side + 1 }, (_, i) =>
    Math.tan((i / side - 0.5) * PI / 2)) : null
  const heights = Uint16Array.from({ length: 256 }, (_, i) =>
    i < 2 ? i : 2 + Math.round(meta.top * ((i - 2) / 253) ** 2),
  )
  const parent = new Int32Array(e)
  for (let i = 0; i < n; i++) parent.fill(i, off[i], off[i + 1])
  return {
    meta,
    id,
    centers,
    z,
    budget,
    area,
    off,
    vertices,
    ring,
    twin,
    type,
    tile,
    cuts,
    pixels,
    native,
    sourceLand,
    heights,
    parent,
    bytes: k + raster.byteLength + heights.byteLength + parent.byteLength,
    r: meta.radius * 1000,
  }
}
export function pixel(g, x, y) {
  const { width: w, height: h } = g.meta
  x = (Math.floor(x) + w) % w
  y = Math.min(h - 1, Math.max(0, Math.floor(y)))
  if (g.meta.cube) return sample(g, ((x + 0.5) / w - 0.5) * 2 * PI, (0.5 - (y + 0.5) / h) * PI)
  const base = g.tile[(y >> 4) * (w >> 4) + (x >> 4)]
  return base < 0 ? 0 : g.heights[g.pixels[base * 256 + (y & 15) * 16 + (x & 15)]]
}
// The face axes come from the same cube grid that produced the file.
// Strict greater-than retains the first face for ties, as in cube_grid.inverse.
export function waterIndexAt(spec, lon, lat, tolerance = 0) {
  const { width, height, frames } = spec
  if (!frames) {
    const col = (Math.floor((0.5 + lon / (2 * PI)) * width) + width) % width
    return Math.min(height - 1, Math.max(0, Math.floor((0.5 - lat / PI) * height))) * width + col
  }
  const c = Math.cos(lat)
  const vec = [c * Math.cos(lon), c * Math.sin(lon), Math.sin(lat)]
  let face = 0, best = -Infinity
  for (let i = 0; i < frames.length; i++) {
    const d = dot(frames[i][0], vec)
    if (d > best + tolerance) { face = i; best = d }
  }
  const address = axis => Math.min(width - 1, Math.max(0,
    Math.floor((0.5 + Math.atan(dot(axis, vec) / best) * (2 / PI) + tolerance) * width)))
  return (face * width + address(frames[face][2])) * width + address(frames[face][1])
}
// Match elevation_input.raster_indices at the final site, including both
// endpoints of the retained image. This mask must not redirect ship routes.
export function drySite(g, lon, lat) {
  if (sample(g, lon, lat) < 2) return false
  if (!g.sourceLand) return true
  const { width, height, tolerance } = g.meta.sourceLand
  const pixelAt = (value, size) => {
    const nearest = Math.round(value)
    const cell = Math.abs(value - nearest) <= size * tolerance ? nearest : Math.floor(value)
    return Math.min(size - 1, Math.max(0, cell))
  }
  const x = pixelAt((lon / RAD + 180) / 360 * width, width)
  const y = pixelAt((90 - lat / RAD) / 180 * height, height)
  const index = y * width + x
  return Boolean(g.sourceLand[index >> 3] & (1 << (index & 7)))
}

export function sample(g, lon, lat, tolerance = 0) {
  const value = g.meta.cube
    ? g.heights[g.pixels[waterIndexAt(g.meta.cube, lon, lat, tolerance)]]
    : pixel(g, (0.5 + lon / (2 * PI)) * g.meta.width, (0.5 - lat / PI) * g.meta.height)
  if (!g.native) return value
  const i = waterIndexAt(g.meta.native, lon, lat, tolerance)
  const water = (g.native[i >> 2] >> (2 * (i & 3))) & 3
  // A dry native cell may share its exchange pixel with water. Keep
  // ambiguous footprints out of both the site set and shipping paths.
  if (water) return water === 1 ? 0 : 1
  return value < 2 ? 1 : value
}
function set(v, x, y, z) {
  const inv = 1 / Math.sqrt(x * x + y * y + z * z)
  v[0] = x * inv
  v[1] = y * inv
  v[2] = z * inv
}
const load = (v, t, i) => set(v, t[3 * i], t[3 * i + 1], t[3 * i + 2])
const mid = (a, b, v) => set(v, a[0] + b[0], a[1] + b[1], a[2] + b[2])
const lon = (v) => Math.atan2(v[2], v[0])
const lat = (v) => Math.asin(Math.min(1, Math.max(-1, v[1])))
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
export function solid(a, b, c) {
  const det =
    a[0] * (b[1] * c[2] - b[2] * c[1]) +
    a[1] * (b[2] * c[0] - b[0] * c[2]) +
    a[2] * (b[0] * c[1] - b[1] * c[0])
  return 2 * Math.atan2(det, 1 + dot(a, b) + dot(b, c) + dot(c, a))
}
export function next(g, p, j) {
  return j + 1 === g.off[p + 1] ? g.off[p] : j + 1
}
// The visitor consumes ephemeral XYZ vertices. Fan nodes are indexed by
// oriented edge. Child slots 0,1,2 touch the corners; 3 is the inner face.
export function triangles(g, p, level, visit) {
  const [a, b, c, x, y, z] = scratch
  load(a, g.centers, p)
  for (let j = g.off[p]; j < g.off[p + 1]; j++) {
    load(b, g.vertices, g.ring[j])
    load(c, g.vertices, g.ring[next(g, p, j)])
    if (level === 1) visit(j, a, b, c)
    else {
      mid(a, b, x)
      mid(b, c, y)
      mid(c, a, z)
      visit(4 * j, a, x, z)
      visit(4 * j + 1, b, y, x)
      visit(4 * j + 2, c, z, y)
      visit(4 * j + 3, x, y, z)
    }
  }
}
const scratch = Array.from({ length: 6 }, () => new Float64Array(3))
export function vector(g, center, id) {
  const v = [0, 0, 0]
  load(v, center ? g.centers : g.vertices, id)
  return [lon(v) / RAD, lat(v) / RAD]
}
export function arc(x, y, u, v) {
  const a = Math.sin((v - y) / 2),
    b = Math.sin((u - x) / 2)
  return 2 * Math.asin(Math.min(1, Math.sqrt(a * a + Math.cos(y) * Math.cos(v) * b * b)))
}
// Normalized chord interpolation follows the short arc, including the seam.
// Intervals are <= half a meridional pixel; this is not a supercover test.
export function wet(g, x, y, u, v, d) {
  const steps = Math.ceil(d * ((2 * g.meta.height) / PI))
  if (steps < 2) return 0
  const ax = Math.cos(y) * Math.cos(x),
    ay = Math.sin(y),
    az = Math.cos(y) * Math.sin(x)
  const dx = (Math.cos(v) * Math.cos(u) - ax) / steps,
    dy = (Math.sin(v) - ay) / steps,
    dz = (Math.cos(v) * Math.sin(u) - az) / steps
  for (let j = 1; j < steps; j++) {
    const a = ax + dx * j,
      b = ay + dy * j,
      c = az + dz * j
    const z = sample(g, Math.atan2(c, a), Math.asin(b / Math.sqrt(a * a + b * b + c * c)))
    if (z < 2) return z + 1
  }
  return 0
}
// Two-way travel in flat-ground equivalent metres. Use the slope dependence
// of Tobler's uphill time relative to level walking. Beyond the grade that
// minimizes time per metre climbed, allow switchbacks (the tangent at 1/3.5).
function roadProfile(g, freight) {
  const key = freight ? 'freightProfile' : 'footProfile'
  if (g[key]) return g[key]
  const span = g.meta.cube
    ? g.r * Math.sqrt(4 * PI / 6) / g.meta.cube.width
    : g.r * PI / g.meta.height
  // Reference dry-air column at 288.15 K, with the world's surface gravity.
  const scale = (287.05 * 288.15) / (g.meta.gravity ?? 9.81)
  // Scenario: routine freight needs half the lowland capacity for the
  // carrier itself. Unladen access to a district has no such restriction.
  const effort = Float64Array.from(g.heights, z => {
    const pressure = Math.exp(-Math.max(0, z - 2) / scale)
    return 1 / (freight ? Math.max(0, 2 * pressure - 1) : pressure)
  })
  const grade = new Float64Array(256 * 256)
  for (let a = 2; a < effort.length; a++) {
    for (let b = 2; b < a; b++) {
      const x = 3.5 * Math.abs(g.heights[b] - g.heights[a]) / span
      const extra = span * (x <= 1 ? Math.expm1(x) : Math.E * x - 1)
      grade[a * 256 + b] = grade[b * 256 + a] = extra
    }
  }
  return (g[key] = { effort, grade })
}

export function travelCost(g, x, y, u, v, freight = true) {
  if (x === u && y === v) return sample(g, x, y) >= 2 ? 0 : Infinity
  const cost = traverse(g, x, y, u, v, false, false, roadProfile(g, freight))
  return cost < 0 ? Infinity : cost
}

// Keep only shortcuts that stay on land and never increase travel cost.
// Use the same profile for simplifying, verifying and pricing the final line.
export function measureLine(g, points, freight = true) {
  const weight = (p, q) => travelCost(g, ...p, ...q, freight)
  const line = []
  for (const p of points) {
    if (line.length && line.at(-1)[0] === p[0] && line.at(-1)[1] === p[1]) continue
    while (line.length > 1) {
      const a = line.at(-2), b = line.at(-1)
      const direct = weight(a, p)
      if (!Number.isFinite(direct) || direct > weight(a, b) + weight(b, p)) break
      line.pop()
    }
    line.push(p)
  }
  let cost = 0, length = 0
  for (let j = 1; j < line.length; j++) {
    const a = line[j - 1], b = line[j]
    cost += weight(a, b)
    length += arc(...a, ...b) * g.meta.radius
  }
  return { line, cost, length }
}

// The two-pixel case of the same walking profile as traverse().
export function footStep(g, a, b, metres) {
  const { effort, grade } = roadProfile(g, false)
  return Math.max(1, Math.round(metres * (effort[a] + effort[b]) / 2 + grade[a * 256 + b]))
}

// The short arc projects to a straight line on each cube face. Clip the chord
// at face boundaries, then walk the non-uniform tangent grid in crossing order.
function cubeTraverse(g, x, y, u, v, terrain, marine, profile) {
  const { frames, width: n } = g.meta.cube
  const a = [Math.cos(x) * Math.cos(y), Math.sin(x) * Math.cos(y), Math.sin(y)]
  const b = [Math.cos(u) * Math.cos(v), Math.sin(u) * Math.cos(v), Math.sin(v)]
  if (dot(a, b) <= -1 + 1e-14) return -1
  const cell = t => Math.max(0, Math.min(n - 1, Math.floor((0.5 + Math.atan(t) * (2 / PI)) * n)))
  let old = 0, rise = 0, start = 0, effort = 0, samples = 0
  for (let part = 0; part < frames.length; part++) {
    // At a shared edge choose the face containing the outgoing segment.
    let face = 0, best = -Infinity, slope = -Infinity
    for (let i = 0; i < frames.length; i++) {
      const p = dot(frames[i][0], a), q = dot(frames[i][0], b)
      const d = p + (q - p) * start
      if (d > best + 1e-14 || (Math.abs(d - best) <= 1e-14 && q > slope)) {
        best = d
        slope = q
        face = i
      }
    }
    const [normal, right, down] = frames[face]
    const z = dot(normal, a)
    let end = 1
    for (const frame of frames) {
      const diff = dot(frame[0], b) - slope
      if (diff <= 1e-14) continue
      const gap = z - dot(frame[0], a)
      end = Math.min(end, gap / (gap + diff))
    }
    if (end <= start) return -1
    const depth = z + (slope - z) * end
    const ax = dot(right, a), ay = dot(down, a)
    const dx = dot(right, b) - ax, dy = dot(down, b) - ay
    const x0 = (ax + dx * start) / best, y0 = (ay + dy * start) / best
    const x1 = (ax + dx * end) / depth, y1 = (ay + dy * end) / depth
    const lastX = cell(x1), lastY = cell(y1)
    const sx = x1 > x0 ? 1 : -1, sy = y1 > y0 ? 1 : -1
    let col = cell(x0), row = cell(y0)
    for (;;) {
      const code = g.pixels[(face * n + row) * n + col]
      if (marine ? code !== 0 : code < 2) return -1 - code
      if (profile) {
        effort += profile.effort[code]
        samples++
        rise += profile.grade[old * 256 + code]
        old = code
      } else if (terrain) {
        const h = g.heights[code]
        if (old) rise += Math.abs(h - old)
        old = h
      }
      if (col === lastX && row === lastY) break
      const tx = col === lastX ? Infinity : (g.cuts[col + (sx > 0 ? 1 : 0)] - x0) / (x1 - x0)
      const ty = row === lastY ? Infinity : (g.cuts[row + (sy > 0 ? 1 : 0)] - y0) / (y1 - y0)
      if (profile && Math.abs(tx - ty) < 1e-12) {
        const index = (face * n + row) * n + col
        if (g.pixels[index + sx] < 2 || g.pixels[index + n * sy] < 2) return -1
      }
      if (tx <= ty) col += sx
      if (ty <= tx) row += sy
    }
    if (end === 1) return samples ? g.r * arc(x, y, u, v) * effort / samples + rise : rise
    start = end
  }
  return -1
}

// Walk every intersected raster column along the short great-circle arc.
// In a meridian plane tan(latitude) = A*cos(deltaLon) + B*sin(deltaLon).
// Split at the latitude extremum, so a high-latitude arc cannot skip a row.
// Reject every non-ocean pixel in marine mode. A negative result means
// blocked. A boolean requests relief in metres, a road profile requests cost.
export function traverse(g, x, y, u, v, terrain = false, marine = false, profile = null) {
  if (g.meta.cube) return cubeTraverse(g, x, y, u, v, terrain, marine, profile)
  let span = u - x
  if (span > PI) span -= 2 * PI
  if (span < -PI) span += 2 * PI
  if (span < 0) {
    x = u
    span = -span
    const swap = y
    y = v
    v = swap
  }
  if (span >= PI - 1e-12) return -1 // Ambiguous pole crossing. Never infer a shortcut.
  const { width: w, height: h } = g.meta,
    px = h / PI
  const start = (0.5 + x / (2 * PI)) * w,
    finish = start + span * px
  const last = Math.floor(finish)
  let col = Math.floor(start),
    row = Math.min(h - 1, Math.max(0, Math.floor((0.5 - y / PI) * h)))
  const end = Math.min(h - 1, Math.max(0, Math.floor((0.5 - v / PI) * h)))
  let rise = 0, effort = 0, samples = 0,
    old = 0
  const a = Math.tan(y)
  const b = span > 0 ? (Math.tan(v) - a * Math.cos(span)) / Math.sin(span) : 0
  const atEnd = b * Math.cos(span) - a * Math.sin(span)
  let peak = Infinity,
    peakRow = 0
  if (b * atEnd < 0) {
    peak = start + Math.atan(b / a) * px
    if (peak < start) peak += h
    peakRow = Math.min(
      h - 1,
      Math.max(0, Math.floor((0.5 - Math.atan(Math.sign(b) * Math.hypot(a, b)) / PI) * h)),
    )
  }
  const first = (col + 1 - start) / px,
    cs = Math.cos(first),
    sn = Math.sin(first)
  let tan = a * cs + b * sn,
    slope = b * cs - a * sn
  const ct = Math.cos(PI / h),
    st = Math.sin(PI / h)
  for (; col <= last; col++) {
    const exit =
      col === last ? end : Math.min(h - 1, Math.max(0, Math.floor((0.5 - Math.atan(tan) / PI) * h)))
    const cx = (col + w) % w
    let dest = peak <= col + 1 ? peakRow : exit
    for (;;) {
      const dir = dest >= row ? 1 : -1
      for (; ; row += dir) {
        const base = g.tile[(row >> 4) * (w >> 4) + (cx >> 4)]
        const code = base < 0 ? 0 : g.pixels[base * 256 + (row & 15) * 16 + (cx & 15)]
        if (marine ? code !== 0 : code < 2) return -1 - code
        if (profile) {
          effort += profile.effort[code]
          samples++
          rise += profile.grade[old * 256 + code]
          old = code
        } else if (terrain) {
          const z = g.heights[code]
          if (old) rise += Math.abs(z - old)
          old = z
        }
        if (row === dest) break
      }
      if (peak > col + 1) break
      peak = Infinity
      dest = exit
    }
    const next = tan * ct + slope * st
    slope = slope * ct - tan * st
    tan = next
  }
  return samples ? g.r * arc(x, y, u, v) * effort / samples + rise : rise
}
export function range(g, l, p) {
  return l ? [g.off[p] * (l === 2 ? 4 : 1), g.off[p + 1] * (l === 2 ? 4 : 1)] : [p, p + 1]
}
export function count(g, l) {
  return [g.meta.parents, g.meta.sides, g.meta.sides * 4][l]
}
export const edgeStart = (t, i) => (t.l ? 3 * i : t.off[i])
export const edgeEnd = (t, i) => (t.l ? 3 * i + 3 : t.off[i + 1])
export const parentOf = (t, i) => (t.l ? t.g.parent[t.l === 2 ? i >> 2 : i] : i)
function link(t) {
  const { g, l, adj } = t
  if (!l) {
    const cursor = new Uint32Array(t.off)
    for (const [a, b] of g.meta.extra ?? []) {
      adj[cursor[a]++] = b
      adj[cursor[b]++] = a
    }
    for (let j = 0; j < g.ring.length; j++) {
      const b = g.twin[j]
      adj[cursor[g.parent[j]]++] = b < 0 ? -1 : g.parent[b]
    }
    return
  }
  for (let j = 0; j < g.ring.length; j++) {
    const p = g.parent[j],
      b = g.twin[j],
      a = next(g, p, j)
    if (l === 1) {
      adj[3 * j + 2] = a
      adj[3 * a] = j
      adj[3 * j + 1] = b
    } else {
      // One across-face pair per half edge, without a global sort or edge map.
      const i = 4 * j,
        k = 4 * a
      for (let u = 0; u < 3; u++) {
        adj[3 * (i + u) + 2] = i + 3
        adj[3 * (i + 3) + u] = i + u
      }
      adj[3 * i + 1] = k
      adj[3 * k] = i
      adj[3 * (i + 2) + 1] = k + 1
      adj[3 * (k + 1)] = i + 2
      adj[3 * (i + 1) + 1] = b < 0 ? -1 : 4 * b + 2
      adj[3 * (i + 2)] = b < 0 ? -1 : 4 * b + 1
    }
  }
}
// Prefix counts of 8x8 blocks containing water. A zero count certifies
// the whole bounding box as dry, including any unresolved shoreline pixels.
function waterIndex(g) {
  const { width: w, height: h } = g.meta,
    stride = (w >> 3) + 1
  const sums = new Uint32Array(stride * ((h >> 3) + 1))
  for (let y = 0; y < h; y += 8) {
    let row = 0
    for (let x = 0; x < w; x += 8) {
      const off = g.tile[(y >> 4) * (w >> 4) + (x >> 4)]
      if (off < 0) row++
      else {
        const first = off * 256 + (y & 15) * 16 + (x & 15)
        outer: for (let i = first; i < first + 128; i += 16) {
          for (let j = i; j < i + 8; j++)
            if (g.pixels[j] < 2) {
              row++
              break outer
            }
        }
      }
      const pos = (y >> 3) * stride + (x >> 3) + 1
      sums[pos + stride] = sums[pos] + row
    }
  }
  return sums
}
export function dry(t, x, y, u, v, d) {
  const counts = t.water
  if (!counts || Math.abs(x - u) >= PI) return false
  // On a shortest arc, distances to its ends sum to d. The latitude
  // differences are each bounded by those distances, including at a crest.
  const h = t.g.meta.height,
    step = h / (8 * PI),
    stride = (h >> 2) + 1
  const a = Math.floor((Math.min(x, u) + PI) * step)
  const b = Math.floor((Math.max(x, u) + PI) * step) + 1
  const c = Math.floor((PI - y - v - d) * step * 0.5)
  const e = Math.floor((PI - y - v + d) * step * 0.5) + 1
  if (a < 0 || b >= stride || c < 0 || e > h / 8) return false
  return counts[e * stride + b] - counts[e * stride + a] === counts[c * stride + b] - counts[c * stride + a]
}
const BEND = 0x40000000

// The same two legs must be charged when a search crosses a bay via a
// shared-side portal, meets another search, or follows an existing road.
export function edgeCost(t, j, freight = true) {
  const { xy, g } = t
  const a = 2 * Math.floor(j / 3), b = 2 * t.adj[j]
  const x = xy[a], y = xy[a + 1], u = xy[b], v = xy[b + 1]
  if (!(t.length[j] & BEND)) return Math.round(travelCost(g, x, y, u, v, freight))
  const { m, n } = t.bends.get(j)
  return Math.round(travelCost(g, x, y, m, n, freight)) + Math.round(travelCost(g, m, n, u, v, freight))
}

// A center-to-center segment may clip a bay even when a dry point on
// their shared side exists. Keep only successful two-leg crossings.
function portal(t, i, k, maxCost = null) {
  const { g, xy, l } = t
  function face(id) {
    let vertices
    triangles(g, parentOf(t, id), l, (j, a, b, c) => {
      if (j === id) vertices = [a.slice(), b.slice(), c.slice()]
    })
    return vertices
  }
  const first = face(i),
    second = face(k)
  const side = first.filter((a) => second.some((b) => a.every((s, j) => s === b[j])))
  if (side.length !== 2) throw Error('缺少共边')
  const [a, b] = side,
    p = new Float64Array(3)
  const x = xy[2 * i],
    y = xy[2 * i + 1],
    u = xy[2 * k],
    v = xy[2 * k + 1]
  const steps = Math.max(2, Math.ceil((2 * arc(lon(a), lat(a), lon(b), lat(b)) * g.meta.height) / PI))
  let best = null
  let bestCost = maxCost ?? Infinity
  for (let j = 1; j < steps; j++) {
    const f = j / steps
    set(p, a[0] * (1 - f) + b[0] * f, a[1] * (1 - f) + b[1] * f, a[2] * (1 - f) + b[2] * f)
    const m = lon(p),
      n = lat(p)
    const length = Math.round(g.r * (arc(x, y, m, n) + arc(m, n, u, v)))
    if (length >= bestCost) continue
    let cost = length
    if (maxCost !== null)
      cost = Math.round(travelCost(g, x, y, m, n)) + Math.round(travelCost(g, m, n, u, v))
    else if (traverse(g, x, y, m, n) < 0 || traverse(g, m, n, u, v) < 0) continue
    if (cost < bestCost) {
      bestCost = cost
      best = { m, n, length }
    }
  }
  return best
}

// Only refine links where relief costs at least as much as level travel.
// Search the common side at half-pixel spacing. Reusing the same portal
// in both directions keeps the detour inside the original two cells.
export function refinePasses(t) {
  const { adj, length, bends, g } = t
  if (!g.meta.cube || g.meta.cube.width <= Math.sqrt(g.meta.parents / 6)) return
  const { effort } = roadProfile(g, true)
  for (let j = 0; j < adj.length; j++) {
    const i = Math.floor(j / 3), k = adj[j]
    if (k <= i || !length[j]) continue
    const cost = edgeCost(t, j)
    if (cost < 2 * (length[j] & 0x3fffffff)) continue
    if (!Number.isFinite(cost)) {
      const code = id => g.pixels[waterIndexAt(g.meta.cube, t.xy[2 * id], t.xy[2 * id + 1])]
      if (!Number.isFinite(effort[code(i)] + effort[code(k)])) continue
    }
    const via = portal(t, i, k, cost)
    if (!via) continue
    const reverse = adj.indexOf(i, 3 * k)
    if (reverse < 0 || reverse >= 3 * k + 3) throw Error('Missing reverse edge at mountain pass')
    bends.set(j, via)
    bends.set(reverse, via)
    length[j] = length[reverse] = BEND + via.length
  }
}
// Spherical areas, their sum and the division each introduce roundoff.
// Compare fractional people at the scale of the parent budget. Equally
// entitled children receive the spare person in stable triangle order.
export function largestRemainder(weights, rem, count, budget) {
  const tolerance = Number.EPSILON * (count + 8) * budget
  let high = -1
  for (let j = 0; j < count; j++) {
    if (weights[j] && rem[j] >= 0 && (high < 0 || rem[j] - rem[high] > tolerance)) high = j
  }
  if (high < 0) throw Error('No eligible triangle for the remaining population')
  return high
}

export function build(g, l) {
  const n = count(g, l),
    e = l ? 3 * n : g.meta.sides + 2 * (g.meta.extra?.length ?? 0)
  if (!n || n > 2200000) throw Error('文明网格超过 220 万单元，请降低细分级别或减少环境网格数量。')
  const xy = new Float32Array(n * 2),
    z = new Uint16Array(n),
    cap = new Uint32Array(n)
  const adj = new Int32Array(e).fill(-1),
    length = new Uint32Array(e)
  const off = l ? null : new Uint32Array(g.off)
  if (off)
    for (const [a, b] of g.meta.extra ?? []) {
      for (let i = a + 1; i < off.length; i++) off[i]++
      for (let i = b + 1; i < off.length; i++) off[i]++
    }
  const t = {
    g,
    l,
    n,
    xy,
    z,
    cap,
    adj,
    length,
    off,
    // Preserve the evidence pixel before Float32 rounding can place a
    // coastal anchor on the other side of a pixel boundary.
    anchor: l && g.meta.sites ? new Uint32Array(n) : null,
    areas: g.meta.level ? new Float32Array(n) : null,
    water: l && !g.meta.cube ? waterIndex(g) : null,
    bends: new Map(),
  }
  const stats = {
    cells: n,
    land: 0,
    area: 0,
    assigned: 0,
    unplaced: 0,
    lostParents: 0,
    negative: 0,
    flat: 0,
    edges: 0,
    waterCuts: 0,
    lakeCuts: 0,
    seam: 0,
    polar: 0,
    unmatched: 0,
    fringe: 0,
  }
  const point = new Float64Array(3)
  let size = 0
  for (let j = 0; j < g.meta.parents; j++) size = Math.max(size, 4 * (g.off[j + 1] - g.off[j]))
  const weights = new Float64Array(size),
    rem = new Float64Array(size)
  let p = 0,
    start = 0,
    total = 0,
    usable = 0
  function visit(i, a, b, c) {
    set(point, a[0] + b[0] + c[0], a[1] + b[1] + c[1], a[2] + b[2] + c[2])
    const x = (xy[i * 2] = lon(point)),
      y = (xy[i * 2 + 1] = lat(point))
    const w = solid(a, b, c)
    if (w < -1e-16) stats.negative++
    if (Math.abs(w) < 1e-16) stats.flat++
    total += Math.abs(w)
    z[i] = !g.meta.cube && !g.native && g.type[p] === 1 ? 1 : sample(g, x, y)
    if (t.anchor) t.anchor[i] = waterIndexAt(g.meta.cube ?? g.meta, x, y)
    if (t.areas) t.areas[i] = Math.abs(w)
    if (z[i] >= 2 && Math.abs(w) >= 1e-16) {
      weights[i - start] = Math.abs(w)
      usable += Math.abs(w)
      stats.land++
      if (g.type[p] === 0) stats.fringe++
    } else {
      weights[i - start] = 0
      if (Math.abs(w) < 1e-16) z[i] = 0
    }
  }
  for (; p < g.meta.parents; p++) {
    if (!l) {
      load(point, g.centers, p)
      xy[p * 2] = lon(point)
      xy[p * 2 + 1] = lat(point)
      z[p] = g.type[p] < 2 ? g.type[p] : 2 + Math.max(0, Math.round(g.z[p]))
      cap[p] = g.budget[p]
      stats.assigned += cap[p]
      if (z[p] >= 2) {
        stats.area += g.area[p]
        stats.land++
      }
      continue
    }
    const [first, end] = range(g, l, p)
    start = first
    total = usable = 0
    triangles(g, p, l, visit)
    // When all first-order centers are wet, probe the four interior
    // subtriangles before reporting inaccessible capacity. Keep the
    // original polygon area and use the dry probe as its routing anchor.
    if (l === 1 && !usable && g.budget[p]) {
      triangles(g, p, 2, (j, a, b, c) => {
        const i = j >> 2
        if (weights[i - start]) return
        set(point, a[0] + b[0] + c[0], a[1] + b[1] + c[1], a[2] + b[2] + c[2])
        const x = lon(point),
          y = lat(point),
          value = sample(g, x, y)
        if (value >= 2 && (g.meta.cube || g.native || g.type[p] !== 1)) {
          xy[2 * i] = x
          xy[2 * i + 1] = y
          z[i] = value
          if (t.anchor) t.anchor[i] = waterIndexAt(g.meta.cube ?? g.meta, x, y)
          weights[i - start] = 1
        }
      })
      triangles(g, p, 1, (i, a, b, c) => {
        if (!weights[i - start]) return
        weights[i - start] = Math.abs(solid(a, b, c))
        usable += weights[i - start]
        stats.land++
      })
    }
    if (!(total > 0)) throw Error('空父格 ' + g.id[p])
    // Subdivide the input area budget. Quantized vertices preserve the
    // spherical fractions but cannot replace the authoritative parent area.
    const squareKmPerSteradian = g.area[p] / total
    stats.area += usable * squareKmPerSteradian
    if (t.areas) {
      for (let i = start; i < end; i++) t.areas[i] *= squareKmPerSteradian
    }
    let left = g.budget[p]
    if (!left) continue
    if (!usable) {
      stats.lostParents++
      stats.unplaced += left
      continue
    }
    for (let i = start; i < end; i++) {
      const share = (g.budget[p] * weights[i - start]) / usable
      cap[i] = Math.floor(share)
      left -= cap[i]
      rem[i - start] = share - cap[i]
    }
    while (left > 0) {
      const high = largestRemainder(weights, rem, end - start, g.budget[p])
      cap[start + high]++
      rem[high] = -1
      left--
    }
    let check = 0
    for (let i = start; i < end; i++) check += cap[i]
    if (check !== g.budget[p]) throw Error('供养容量失衡 ' + g.id[p])
    stats.assigned += check
  }
  if (stats.assigned + stats.unplaced !== g.meta.capacity) throw Error('总量不符')
  link(t)
  for (let i = 0; i < n; i++) {
    const a = edgeStart(t, i),
      b = edgeEnd(t, i)
    for (let j = a; j < b; j++) {
      const k = adj[j]
      if (k < 0) {
        stats.unmatched++
        continue
      }
      if (k <= i) continue
      let rev = edgeStart(t, k)
      const stop = edgeEnd(t, k)
      while (rev < stop && adj[rev] !== i) rev++
      if (rev === stop) throw Error('非对称邻接 ' + i + ' ' + k)
      if (z[i] < 2 || z[k] < 2) continue
      const x = xy[2 * i],
        y = xy[2 * i + 1],
        u = xy[2 * k],
        v = xy[2 * k + 1]
      const d = arc(x, y, u, v),
        cut = l ? (dry(t, x, y, u, v, d) ? 0 : -traverse(g, x, y, u, v)) : wet(g, x, y, u, v, d)
      if (cut) {
        stats.waterCuts++
        if (cut === 2) stats.lakeCuts++
      }
      // Keep the historical coarse graph intact for the baseline. Also
      // flag invalid edges for an equal-evidence coarse pass.
      if (cut && l) {
        const via = portal(t, i, k)
        if (!via) continue
        t.bends.set(j, via)
        t.bends.set(rev, via)
        length[j] = length[rev] = BEND + via.length
        stats.edges++
        continue
      }
      if (Math.abs(x - u) > PI) stats.seam++
      if (Math.abs(y) > 70 * RAD) stats.polar++
      const w = Math.max(1, Math.round(g.r * d))
      length[j] = length[rev] = cut ? w + 0x80000000 : w
      stats.edges++
    }
  }
  stats.portals = t.bends.size / 2
  return Object.assign(t, { stats })
}
export function workspace(n, trace = false) {
  const d = new Uint32Array(n),
    owner = new Int32Array(n),
    heap = new Int32Array(n),
    pos = new Int32Array(n)
  const prev = trace ? new Int32Array(n) : null
  let len = 0
  function less(a, b) {
    return d[a] < d[b] || (d[a] === d[b] && a < b)
  }
  function add(v) {
    let i = pos[v]
    if (i < 0) i = len++
    while (i > 0) {
      const p = (i - 1) >> 1,
        k = heap[p]
      if (!less(v, k)) break
      heap[i] = k
      pos[k] = i
      i = p
    }
    pos[v] = i
    heap[i] = v
  }
  function pop() {
    const x = heap[0],
      v = heap[--len]
    pos[x] = -2
    if (len > 0) {
      let i = 0
      while (i * 2 + 1 < len) {
        let j = i * 2 + 1
        if (j + 1 < len && less(heap[j + 1], heap[j])) j++
        if (!less(heap[j], v)) break
        const k = heap[j]
        heap[i] = k
        pos[k] = i
        i = j
      }
      heap[i] = v
      pos[v] = i
    }
    return x
  }
  const touched = []
  let lastSingle = false
  // A negative predecessor encodes a real settlement location, so neither
  // end of a route is forced to do a detour through its adjacent centroid.
  function solve(
    t,
    points,
    {
      checked = !!t.l,
      terrain = false,
      limit = INF,
      single = false,
      free = !!t.l,
      origin = 0,
      goal = null,
      target = -1,
      trail = null,
      roads = null,
      roadSpeeds = null,
      delays = null,
    } = {},
  ) {
    if (free && !prev) throw Error('自由转向需要前驱工作区')
    if (single && lastSingle) {
      for (const i of touched) {
        d[i] = INF
        pos[i] = -1
        owner[i] = -1
        if (prev) prev[i] = -1
      }
    } else {
      d.fill(INF)
      owner.fill(-1)
      pos.fill(-1)
      if (prev) prev.fill(-1)
    }
    lastSingle = single
    touched.length = 0
    len = 0
    const { g, xy, access } = t,
      sites = g.meta.records
    const relief = terrain && t.l
    function segment(k, u, v) {
      let x, y, base
      if (k < 0) {
        const r = sites[-1 - k]
        x = r[3] * RAD
        y = r[4] * RAD
        base = 0
      } else {
        x = xy[k * 2]
        y = xy[k * 2 + 1]
        base = d[k]
      }
      if (relief) return base + Math.round(travelCost(g, x, y, u, v, !roads))
      const angle = arc(x, y, u, v)
      if (!dry(t, x, y, u, v, angle) && traverse(g, x, y, u, v) < 0) return INF
      return base + Math.round(g.r * angle)
    }
    for (let s = 0; s < points.length; s++) {
      const list = points[s],
        root = -1 - (single ? origin : s)
      for (let j = 0; j < list.length; j++) {
        const [v, cost] = list[j]
        const start = delays ? delays[s] : relief ? segment(root, xy[2 * v], xy[2 * v + 1]) : cost
        if (start > limit || start >= d[v]) continue
        if (single) touched.push(v)
        d[v] = start
        owner[v] = s
        if (trail) trail[v] = -1
        if (prev) prev[v] = root
        add(v)
      }
    }
    let seen = 0,
      best = INF,
      via = null
    const tx = goal ? sites[target][3] * RAD : 0,
      ty = goal ? sites[target][4] * RAD : 0
    while (len) {
      const x = pop()
      if (d[x] > best) break
      seen++
      if (goal)
        for (let j = 0; j < goal.length; j++) {
          if (goal[j][0] !== x) continue
          let cost = relief ? segment(x, tx, ty) : d[x] + goal[j][1],
            from = x
          if (free) {
            const direct = segment(prev[x], tx, ty)
            if (direct <= cost) {
              cost = direct
              from = prev[x]
            }
          }
          if (cost < best && cost <= limit) {
            best = cost
            via = from
          }
        }
      // A local pixel search generates its neighbors lazily within the same budget.
      if (access) {
        const links = access(x, d[x])
        if (links) for (const { to, cost } of links) {
          const score = d[x] + cost
          if (pos[to] === -2 || score > limit || score >= INF) continue
          if (score > d[to] || (score === d[to] && owner[x] >= owner[to])) continue
          if (single && pos[to] === -1) touched.push(to)
          d[to] = score
          owner[to] = owner[x]
          if (prev) prev[to] = x
          add(to)
        }
      }
      for (let j = edgeStart(t, x), end = edgeEnd(t, x); j < end; j++) {
        const w = t.length[j]
        if (!w || (checked && w >= 0x80000000)) continue
        const y = t.adj[j]
        if (pos[y] === -2) continue
        let from = x,
          score = d[x] + (w & 0x3fffffff)
        if (relief) {
          const speed = roadSpeeds && roads?.has(j) ? roadSpeeds[roads.get(j)] : 1
          score = d[x] + Math.max(1, Math.round(edgeCost(t, j, !roads) / speed))
        } else if (terrain) score += 5 * Math.abs(t.z[x] - t.z[y])
        if (score >= INF) continue
        // Theta-style relaxation. Propagate the previous bend only through
        // an open neighbor, and only if the complete arc is dry and cheaper.
        if (free) {
          const k = prev[x]
          if (k === prev[y] && d[y] !== INF && !relief) continue
          const direct = segment(k, xy[2 * y], xy[2 * y + 1])
          if (direct <= score) {
            score = direct
            from = k
          }
        }
        if (score > limit) continue
        if (score < d[y] || (score === d[y] && owner[x] < owner[y])) {
          if (single && pos[y] === -1) touched.push(y)
          d[y] = score
          owner[y] = owner[x]
          if (trail) trail[y] = x
          if (prev) prev[y] = from
          add(y)
        }
      }
    }
    // A ridge can make a local detour attractive early in the search,
    // even when the entire direct arc turns out cheaper. Require a
    // connected graph route first, then compare both complete costs.
    if (free && via !== null && relief) {
      const direct = segment(-1 - origin, tx, ty)
      if (direct < best) {
        via = -1 - origin
        best = direct
      }
    }
    return { seen, best, via }
  }
  return { solve, d, owner, prev, heap, pos, touched }
}
export function route(t, w, points, a, b, { terrain = false, free = !!t.l, limit = 750000 } = {}) {
  const { best, via } = w.solve(t, [points[a]], {
    terrain,
    free,
    single: true,
    origin: a,
    goal: points[b],
    target: b,
    limit,
  })
  if (via === null) return null
  const loc = (id) => t.g.meta.records[id].slice(3).map((x) => x * RAD)
  const line = [loc(b)]
  for (let k = via; k >= 0; k = w.prev[k]) {
    if (t.l || (w.prev[k] >= 0 && k !== points[b][0][0])) line.push([t.xy[2 * k], t.xy[2 * k + 1]])
    if (t.l && w.prev[k] >= 0)
      for (let j = 3 * k; j < 3 * k + 3; j++) {
        if (t.adj[j] === w.prev[k] && t.length[j] & BEND) {
          const { m, n } = t.bends.get(j)
          line.push([m, n])
        }
      }
  }
  line.push(loc(a))
  line.reverse()
  let check = 0, high = 0,
    water = 0,
    dist = 0,
    climb = 0
  for (let i = 1; i < line.length; i++) {
    const [x, y] = line[i - 1],
      [u, v] = line[i],
      d = arc(x, y, u, v)
    dist += d * t.g.r
    if (terrain) check += Math.round(travelCost(t.g, x, y, u, v))
    const rise = traverse(t.g, x, y, u, v, true)
    if (rise < 0) water = Math.max(water, -rise)
    else climb += rise
    const n = Math.max(1, Math.ceil((d * t.g.r) / 2000))
    const ax = Math.cos(y) * Math.cos(x),
      ay = Math.sin(y),
      az = Math.cos(y) * Math.sin(x)
    const dx = Math.cos(v) * Math.cos(u) - ax,
      dy = Math.sin(v) - ay,
      dz = Math.cos(v) * Math.sin(u) - az
    for (let j = 0; j <= n; j++) {
      const f = j / n
      high = Math.max(
        high,
        sample(
          t.g,
          Math.atan2(az + dz * f, ax + dx * f),
          Math.atan2(ay + dy * f, Math.hypot(ax + dx * f, az + dz * f)),
        ) - 2,
      )
    }
  }
  if (t.l && (water || Math.abs((terrain ? check : dist) - best) > line.length))
    throw Error('线路与搜索代价不符')
  return {
    line: line.map((p) => p.map((v) => v / RAD)),
    high,
    water,
    dist,
    climb,
    cost: best,
    km: Math.round(dist / 1000),
  }
}
