import { shipping } from './shipping.mjs'
import { competingRoads, demandRanks, traffic } from './traffic.mjs'
import { RAD, arc, degrees, edgeCost, parentOf, refinePasses, triangles, travelCost, workspace } from './grid.mjs'

function connections(t, w) {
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
    const cost = w.d[a] + w.d[b] + edgeCost(t, j)
    if (!Number.isFinite(cost)) continue
    if (cost < (pairs.get(key)?.cost ?? Infinity)) pairs.set(key, { i, k, a, b, cost })
  }
  return [...pairs.values()].sort((a, b) => a.cost - b.cost || a.i - b.i || a.k - b.k)
}

function components(count) {
  const roots = Int32Array.from({ length: count }, (_, i) => i)
  function root(i) {
    while (i !== roots[i]) {
      roots[i] = roots[roots[i]]
      i = roots[i]
    }
    return i
  }
  return (i, k) => {
    const a = root(i), b = root(k)
    if (a === b) return false
    roots[b] = a
    return true
  }
}

export function backbone(count, candidates) {
  const join = components(count)
  const graph = Array.from({ length: count }, () => new Set())
  const links = []
  // Minimum spanning forest plus relative-neighborhood edges. A route
  // with a cheaper two-edge alternative through a common neighbor is redundant.
  for (const edge of candidates) {
    const { i, k } = edge
    if (join(i, k)) {
      edge.tree = true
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

function measureRoads(t, w, trail, sites, links) {
  function vertex(i, k) {
    const bend = t.bends.get(edge(t, i, k))
    return bend ? [bend.m, bend.n] : null
  }
  function branch(i, prev) {
    const out = []
    for (; i >= 0; i = prev[i]) out.push(i)
    return out
  }
  for (const link of links) {
    const { a, b, i, k } = link
    const cells = branch(a, trail).reverse().concat(branch(b, trail))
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
    const weight = (p, q) => travelCost(t.g, ...p, ...q)
    for (const p of points) {
      while (line.length > 1) {
        const x = line.at(-2),
          y = line.at(-1)
        if (weight(x, p) > weight(x, y) + weight(y, p)) break
        line.pop()
      }
      line.push(p)
    }
    let length = 0
    link.cost = 0
    for (let j = 1; j < line.length; j++) {
      const p = line[j - 1],
        q = line[j]
      link.cost += weight(p, q)
      if (!Number.isFinite(link.cost)) throw Error('Road crossed an impassable pixel')
      length += arc(...p, ...q) * t.g.meta.radius
    }
    Object.assign(link, { cells, line, length })
  }
}

// Create geometry and road discounts only after the competition is settled.
function routesFor(t, sites, links) {
  const nodes = [],
    segments = [],
    routes = [],
    index = new Map(),
    shared = new Map(),
    roads = new Map()
  function node(p) {
    const key = p.join(',')
    if (index.has(key)) return index.get(key)
    index.set(key, nodes.length)
    nodes.push(p.map(degrees))
    return nodes.length - 1
  }
  for (const { i, k, cells, line, length } of links) {
    for (let j = 1; j < cells.length; j++) {
      const f = edge(t, cells[j - 1], cells[j]),
        r = edge(t, cells[j], cells[j - 1])
      if (f < 0 || r < 0 || !t.length[f]) throw Error('Road left its connected landmass')
      roads.set(f, 0)
      roads.set(r, 0)
    }
    const ids = []
    for (let j = 1; j < line.length; j++) {
      const p = line[j - 1], q = line[j]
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
function connectHubs(branches, sites, links, tree, hubs, ranks, grade) {
  branches.forEach((set) => set.clear())
  links.forEach(({ i, k }, index) => {
    if (!tree[index]) return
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
  links.forEach(({ i }, index) => {
    if (!branches[i].has(index) || index >= ranks.length) return
    ranks[index] = Math.max(grade, ranks[index])
  })
}

export function transportRanks(sites, links, voyages, hubs, radiusM) {
  const all = links.concat(voyages)
  const load = traffic(sites, all, radiusM)
  const ranks = demandRanks(load.subarray(0, links.length))
  const demand = demandRanks(load.subarray(links.length))
  const majors = new Set(sites.filter((s) => s.major || s.admin).map((s) => s.id))
  const branches = sites.map(() => new Set())
  // Rebuild the forest on used routes of both modes. A sea leg can join
  // two hubs without forcing a long parallel road into the trunk class.
  const join = components(sites.length)
  const tree = new Uint8Array(all.length)
  const active = all.map((_, i) => i).filter(i => load[i] > 0 && all[i].cost <= 2 * radiusM)
  active.sort((a, b) => all[a].cost - all[b].cost || a - b)
  for (const id of active) {
    if (join(all[id].i, all[id].k)) tree[id] = 1
  }
  const byDemand = ranks.slice()
  connectHubs(branches, sites, all, tree, hubs, ranks, 1)
  connectHubs(branches, sites, all, tree, majors, ranks, 2)
  for (let i = 0; i < ranks.length; i++) {
    if (!byDemand[i] && ranks[i] === 2) ranks[i] = 1
  }
  return { ranks, demand }
}

function gradeRoads(t, links, routes, segments, roads, ranks) {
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
}

export function network(t, sites) {
  refinePasses(t)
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
  const candidates = backbone(sites.length, connections(t, work))
  measureRoads(t, work, trail, sites, candidates)
  const { layer, links: voyages } = shipping(t.g, sites, backbone)
  const links = competingRoads(sites.length, candidates, voyages, t.g.meta.radiusM)
  const { nodes, segments, routes, roads } = routesFor(t, sites, links)
  // Choose seats before classifying roads, then allocate land once the
  // corridor grades are known. Boundaries cannot feed back into demand.
  const centers = centersFor(t, work, sites, roads)
  const hubs = new Set(centers.map((i) => sites[i].id))
  const { ranks, demand } = transportRanks(sites, links, voyages, hubs, t.g.meta.radiusM)
  gradeRoads(t, links, routes, segments, roads, ranks)
  layer.routes.forEach((route, i) => {
    if (demand[i] === 2 && !route.rank) route.rank = 1
  })
  // An unbuilt road does not turn a mainland seat into an island.
  const districts = districtsFor(t, work, sites, roads, centers, candidates, voyages)
  const connected = new Set()
  for (const r of routes) {
    connected.add(r.from)
    connected.add(r.to)
  }
  const isolated = sites.filter((s) => !connected.has(s.id)).map((s) => s.id)
  return { roads: { nodes, segments, routes, isolated }, districts, shipping: layer }
}
