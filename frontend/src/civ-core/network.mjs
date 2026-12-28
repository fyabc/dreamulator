import { shipping } from './shipping.mjs'
import { demandRanks, traffic } from './traffic.mjs'
import { RAD, arc, parentOf, triangles, traverse, workspace } from './grid.mjs'

function connections(t, w) {
  const { xy } = t
  const pairs = new Map()
  const count = t.g.meta.records.length
  // Candidate sites are neighbors of the terrain-weighted Voronoi diagram.
  for (let j = 0; j < t.adj.length; j++) {
    const a = Math.floor(j / 3),
      b = t.adj[j]
    if (!t.length[j] || b <= a) continue
    const i = w.owner[a],
      k = w.owner[b]
    if (i === k || i < 0 || k < 0) continue
    const key = Math.min(i, k) * count + Math.max(i, k)
    const via = t.bends.get(j)
    const x = xy[2 * a],
      y = xy[2 * a + 1],
      u = xy[2 * b],
      v = xy[2 * b + 1]
    const climb = via
      ? traverse(t.g, x, y, via.m, via.n, true) + traverse(t.g, via.m, via.n, u, v, true)
      : traverse(t.g, x, y, u, v, true)
    const cost = w.d[a] + w.d[b] + (t.length[j] & 0x3fffffff) + 5 * climb
    if (cost < (pairs.get(key)?.cost ?? Infinity)) pairs.set(key, { i, k, a, b, cost })
  }
  return [...pairs.values()].sort((a, b) => a.cost - b.cost || a.i - b.i || a.k - b.k)
}

export function backbone(count, candidates) {
  const roots = Int32Array.from({ length: count }, (_, i) => i)
  function root(i) {
    while (i !== roots[i]) {
      roots[i] = roots[roots[i]]
      i = roots[i]
    }
    return i
  }
  const graph = Array.from({ length: count }, () => new Set())
  const links = []
  // Minimum spanning forest plus relative-neighborhood edges. A route
  // with a cheaper two-edge alternative through a common neighbor is redundant.
  for (const edge of candidates) {
    const { i, k } = edge
    const a = root(i),
      b = root(k)
    if (a !== b) {
      edge.tree = true
      roots[b] = a
      links.push(edge)
    } else if (![...graph[i]].some((x) => graph[k].has(x))) links.push(edge)
    graph[i].add(k)
    graph[k].add(i)
  }
  return links
}

function edge(t, i, k) {
  for (let j = 3 * i; j < 3 * i + 3; j++) if (t.adj[j] === k) return j
  return -1
}

function routesFor(t, w, trail, sites, links) {
  const nodes = [],
    segments = [],
    routes = [],
    index = new Map(),
    shared = new Map(),
    roads = new Map()
  function vertex(i, k) {
    const bend = t.bends.get(edge(t, i, k))
    return bend ? [bend.m, bend.n] : null
  }
  function branch(i, prev) {
    const out = []
    for (; i >= 0; i = prev[i]) out.push(i)
    return out
  }
  function node(p) {
    const key = p.join(',')
    if (index.has(key)) return index.get(key)
    index.set(key, nodes.length)
    nodes.push(p.map((x) => x / RAD))
    return nodes.length - 1
  }
  for (const { a, b, i, k } of links) {
    const cells = branch(a, trail).reverse().concat(branch(b, trail))
    for (let j = 1; j < cells.length; j++) {
      const f = edge(t, cells[j - 1], cells[j]),
        r = edge(t, cells[j], cells[j - 1])
      if (f < 0 || r < 0 || !t.length[f]) throw Error('Road left its connected landmass')
      roads.set(f, 0)
      roads.set(r, 0)
    }
    const path = branch(a, w.prev).reverse().concat(branch(b, w.prev))
    if (path[0] !== sites[i].node) path.unshift(sites[i].node)
    if (path.at(-1) !== sites[k].node) path.push(sites[k].node)
    const points = []
    for (let j = 0; j < path.length; j++) {
      const v = path[j]
      const mid = j && vertex(path[j - 1], v)
      if (mid) points.push(mid)
      points.push([t.xy[2 * v], t.xy[2 * v + 1]])
    }
    // Keep the adjacent corridor as evidence. Final linework can bypass a
    // bend only when its whole arc is dry and costs no more than the detour.
    const line = []
    const weight = (p, q) => {
      const rise = traverse(t.g, ...p, ...q, true)
      return rise < 0 ? Infinity : t.g.r * arc(...p, ...q) + 5 * rise
    }
    for (const p of points) {
      while (line.length > 1) {
        const x = line.at(-2),
          y = line.at(-1)
        if (weight(x, p) > weight(x, y) + weight(y, p)) break
        line.pop()
      }
      line.push(p)
    }
    const ids = []
    let length = 0
    for (let j = 1; j < line.length; j++) {
      const p = line[j - 1],
        q = line[j]
      if (!Number.isFinite(weight(p, q))) throw Error('Road crossed a water pixel')
      length += arc(...p, ...q) * t.g.meta.radius
      const u = node(p),
        v = node(q),
        key = Math.min(u, v) + ':' + Math.max(u, v)
      if (!shared.has(key)) {
        shared.set(key, segments.length)
        segments.push([u, v, 0])
      }
      ids.push(shared.get(key))
    }
    routes.push({
      from: sites[i].id,
      to: sites[k].id,
      length_km: Math.round(length * 1000) / 1000,
      corridor: cells,
      segments: ids,
    })
  }
  return { nodes, segments, routes, roads }
}

function centersFor(t, w, sites, roads) {
  const ranked = sites
    .map((s, i) => i)
    .sort(
      (a, b) =>
        Number(sites[b].admin) - Number(sites[a].admin) || sites[b].population - sites[a].population || a - b,
    )
  const served = new Uint8Array(t.n)
  const centers = []
  for (const i of ranked) {
    const { node, admin } = sites[i]
    if (served[node] && !admin) continue
    centers.push(i)
    // The largest central-place service radius controls district spacing.
    w.solve(t, [[[node, 0]]], {
      single: true,
      origin: i,
      terrain: true,
      free: false,
      roads,
      limit: t.g.meta.radiusM,
    })
    for (const j of w.touched) served[j] = 1
  }
  t.g.meta.records = centers.map((i) => t.g.meta.records[i])
  return centers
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
  // Round only serialized vertices. 1e-8 degree is about a millimetre
  // on Earth, well below the precision of the input vertex buffer.
  const degrees = (angle) => Math.round((angle / RAD) * 1e8) / 1e8
  return ends.map((p) => [degrees(Math.atan2(p[2], p[0])), degrees(Math.asin(p[1]))])
}

// Relative speeds for a hypothetical pre-industrial network (off-road = 1).
// These are scenario assumptions, not estimates of travel time in hours.
const roadSpeeds = [1.25, 1.5, 2]

// Only a single-seat land component without a protected center may
// join a multi-seat neighbor. This precludes chains of island transfers.
// Test both land approaches and one voyage against the service radius.
export function islandService(sites, links, voyages, w, centers, radius) {
  const choices = new Map()
  const owner = (i) => w.owner[sites[i].node]
  const mainland = new Set()
  for (const { i, k } of links) {
    if (owner(i) === owner(k)) continue
    mainland.add(owner(i))
    mainland.add(owner(k))
  }
  function offer(from, to, fare) {
    const host = owner(from),
      island = owner(to)
    if (!mainland.has(host) || mainland.has(island)) return
    const seat = sites[centers[island]]
    if (seat.admin || seat.major) return
    const cost = w.d[sites[from].node] + fare + w.d[sites[to].node]
    if (cost <= radius && cost < (choices.get(island)?.cost ?? Infinity)) {
      choices.set(island, { from, to, cost, host })
    }
  }
  for (const { i, k, cost, rank, metres } of voyages) {
    if (rank === 2 || metres > radius) continue
    offer(i, k, cost)
    offer(k, i, cost)
  }
  return choices
}

function districtsFor(t, w, sites, roads, centers, links, voyages) {
  const seeds = centers.map((i) => [[sites[i].node, 0]])
  const options = { terrain: true, free: false, roads, roadSpeeds }
  w.solve(t, seeds, options)
  // A seat's potential service area scales with its population. Apply a
  // bounded additive cost so the final allocation remains a connected
  // shortest-path forest. Never let a large seat consume a smaller seat.
  const spacing = new Float64Array(centers.length).fill(t.g.meta.radiusM)
  const rivals = centers.map((i) => sites[i].population)
  for (let j = 0; j < t.adj.length; j++) {
    if (!t.length[j]) continue
    const a = Math.floor(j / 3),
      b = t.adj[j]
    const i = w.owner[a],
      k = w.owner[b]
    if (a >= b || i < 0 || k < 0 || i === k) continue
    // Omitting the crossing edge gives a lower bound at the nearest frontier.
    const gap = w.d[a] + w.d[b]
    rivals[i] = Math.max(rivals[i], sites[centers[k]].population)
    rivals[k] = Math.max(rivals[k], sites[centers[i]].population)
    spacing[i] = Math.min(spacing[i], gap)
    spacing[k] = Math.min(spacing[k], gap)
  }
  const delays = centers.map((i, k) => {
    const relative = Math.sqrt(sites[i].population / Math.max(1, rivals[k]))
    return Math.floor((spacing[k] * (1 - relative)) / 2)
  })
  w.solve(t, seeds, { ...options, delays })
  const districts = centers.map((i) => ({
    id: 'civ/district/' + sites[i].id.split('/').at(-1),
    center: sites[i].id,
    members: [],
    area_km2: 0,
  }))
  const crossings = islandService(sites, links, voyages, w, centers, t.g.meta.radiusM)
  for (let v = 0; v < t.n; v++) {
    const join = crossings.get(w.owner[v])
    if (join) w.owner[v] = join.host
  }
  sites.forEach((s) => districts[w.owner[s.node]].members.push(s.id))
  const edges = [],
    nodes = [],
    indices = new Map()
  function node(pt) {
    const key = pt.join(',')
    if (!indices.has(key)) {
      indices.set(key, nodes.length)
      nodes.push(pt)
    }
    return indices.get(key)
  }
  let unclaimed = 0
  for (let i = 0; i < t.n; i++) {
    const a = w.owner[i]
    if (a < 0) {
      if (t.z[i] >= 2) unclaimed++
      continue
    }
    districts[a].area_km2 += t.areas[i]
    for (let j = 3 * i; j < 3 * i + 3; j++) {
      const k = t.adj[j],
        b = w.owner[k]
      if (k <= i || !t.length[j] || b < 0 || a === b) continue
      const [p, q] = boundary(t, i, k)
      edges.push([node(p), node(q), a, b])
    }
  }
  const retained = districts.filter((d) => d.members.length)
  const index = new Map(retained.map((d, i) => [d, i]))
  for (const edge of edges) {
    edge[2] = index.get(districts[edge[2]])
    edge[3] = index.get(districts[edge[3]])
  }
  for (const d of retained) {
    if (!d.members.includes(d.center)) throw Error('Unowned district center')
    d.area_km2 = Math.round(d.area_km2 * 100) / 100
  }
  return {
    districts: retained,
    edges,
    nodes,
    unclaimed,
    crossings: [...crossings].map(([old, trip]) => ({
      island: districts[old].center,
      center: districts[trip.host].center,
      from: sites[trip.from].id,
      to: sites[trip.to].id,
    })),
  }
}

// Connect hubs on a minimum spanning forest, then prune non-hub leaves.
// This preserves continuous routes through intervening small towns.
function connectHubs(branches, sites, links, hubs, ranks, grade) {
  branches.forEach((set) => set.clear())
  links.forEach(({ tree, i, k }, index) => {
    if (!tree) return
    branches[i].add(index)
    branches[k].add(index)
  })
  const leaves = []
  const check = (i) => {
    if (branches[i].size === 1 && !hubs.has(sites[i].id)) leaves.push(i)
  }
  sites.forEach((_, i) => check(i))
  for (const leaf of leaves) {
    for (const index of branches[leaf]) {
      const { i, k } = links[index]
      branches[i].delete(index)
      branches[k].delete(index)
      check(leaf === i ? k : i)
    }
  }
  links.forEach(({ i, k }, index) => {
    if (branches[i].has(index) || (hubs.has(sites[i].id) && hubs.has(sites[k].id))) {
      ranks[index] = Math.max(grade, ranks[index])
    }
  })
}

function gradeRoads(t, sites, links, hubs, routes, segments, roads, voyages) {
  const load = traffic(sites, links.concat(voyages), t.g.meta.radiusM)
  const ranks = demandRanks(load.subarray(0, links.length))
  const demand = demandRanks(load.subarray(links.length))
  const majors = new Set(sites.filter((s) => s.major || s.admin).map((s) => s.id))
  const branches = sites.map(() => new Set())
  connectHubs(branches, sites, links, hubs, ranks, 1)
  connectHubs(branches, sites, links, majors, ranks, 2)
  links.forEach((_, index) => {
    const rank = ranks[index]
    const route = routes[index]
    route.rank = rank
    for (const segment of route.segments) segments[segment][2] = Math.max(segments[segment][2], rank)
    const cells = route.corridor
    for (let j = 1; j < cells.length; j++) {
      const f = edge(t, cells[j - 1], cells[j]),
        r = edge(t, cells[j], cells[j - 1])
      const best = Math.max(roads.get(f), rank)
      roads.set(f, best)
      roads.set(r, best)
    }
  })
  return demand
}

export function network(t, sites) {
  const work = workspace(t.n, true)
  const trail = new Int32Array(t.n)
  t.g.meta.records = sites.map(({ node }) => [
    parentOf(t, node),
    '',
    0,
    t.xy[2 * node] / RAD,
    t.xy[2 * node + 1] / RAD,
  ])
  work.solve(
    t,
    sites.map((s) => [[s.node, 0]]),
    { terrain: true, trail },
  )
  const links = backbone(sites.length, connections(t, work))
  const { nodes, segments, routes, roads } = routesFor(t, work, trail, sites, links)
  // Choose seats before classifying roads, then allocate land once the
  // corridor grades are known. Boundaries cannot feed back into demand.
  const centers = centersFor(t, work, sites, roads)
  const hubs = new Set(centers.map((i) => sites[i].id))
  const { layer, links: voyages } = shipping(t.g, sites, backbone)
  const seaDemand = gradeRoads(t, sites, links, hubs, routes, segments, roads, voyages)
  layer.routes.forEach((route, i) => {
    if (seaDemand[i] === 2 && !route.rank) route.rank = 1
  })
  const districts = districtsFor(t, work, sites, roads, centers, links, voyages)
  const connected = new Set()
  for (const r of routes) {
    connected.add(r.from)
    connected.add(r.to)
  }
  const isolated = sites.filter((s) => !connected.has(s.id)).map((s) => s.id)
  return { roads: { nodes, segments, routes, isolated }, districts, shipping: layer }
}
