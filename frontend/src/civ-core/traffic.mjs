import { workspace } from './grid.mjs'

function graphFor(n, links) {
  const off = new Int32Array(n + 1)
  for (const { i, k } of links) {
    off[i + 1]++
    off[k + 1]++
  }
  for (let i = 1; i <= n; i++) off[i] += off[i - 1]
  const cursor = off.slice()
  const adj = new Int32Array(off[n])
  const length = new Uint32Array(off[n])
  const edge = new Int32Array(off[n])
  links.forEach(({ i, k, cost }, id) => {
    const a = cursor[i]++,
      b = cursor[k]++
    adj[a] = k
    adj[b] = i
    length[a] = length[b] = Math.max(1, Math.round(cost))
    edge[a] = edge[b] = id
  })
  return { l: 0, off, adj, length, edge, g: { meta: {} } }
}

// Parallel land and sea legs can have the same endpoints. Recover the edge
// that actually set the label. On an exact tie graphFor stores land first.
function incoming(graph, w, v) {
  const parent = w.prev[v]
  for (let j = graph.off[v]; j < graph.off[v + 1]; j++) {
    if (graph.adj[j] === parent && w.d[parent] + graph.length[j] === w.d[v]) return graph.edge[j]
  }
  throw Error('Missing shortest-path leg')
}

// Retain local access within a central place's service radius. Outside it,
// skip construction only for a strictly cheaper route using an actual voyage.
// Every replacement consists of strictly cheaper positive legs, so concurrent
// removals cannot invalidate each other's connections.
export function competingRoads(n, roads, voyages, radiusM) {
  if (!voyages.length) return roads
  const graph = graphFor(n, roads.concat(voyages))
  const w = workspace(n, true)
  const limit = new Float64Array(n)
  for (const { i, cost } of roads) {
    if (cost > radiusM) limit[i] = Math.max(limit[i], Math.round(cost))
  }
  const skip = new Uint8Array(roads.length)
  for (let i = 0; i < n; i++) {
    if (!limit[i]) continue
    w.solve(graph, [[[i, 0]]], { single: true, limit: limit[i] })
    for (let j = graph.off[i]; j < graph.off[i + 1]; j++) {
      const index = graph.edge[j]
      if (index >= roads.length || roads[index].i !== i || roads[index].cost <= radiusM) continue
      const k = graph.adj[j]
      if (w.d[k] >= graph.length[j]) continue
      for (let v = k; v !== i; v = w.prev[v]) {
        if (incoming(graph, w, v) < roads.length) continue
        skip[index] = 1
        break
      }
    }
  }
  return roads.filter((_, i) => !skip[i])
}

// Population is a relative trip budget, not measured daily traffic. Allocate it
// among accessible destinations by population / generalised distance squared.
// The horizon is the diameter of a central place's service area. Reverse the
// shortest-path tree to include through traffic without a site-by-site matrix.
export function traffic(sites, links, radiusM) {
  const n = sites.length
  const graph = graphFor(n, links)
  const { off, adj, edge } = graph
  const w = workspace(n, true)
  const load = new Float64Array(links.length)
  const trips = new Float64Array(n)
  const distant = new Map()
  for (let i = 0; i < n; i++) {
    if (off[i] === off[i + 1]) continue
    w.solve(graph, [[[i, 0]]], { single: true, limit: 2 * radiusM })
    let total = 0
    distant.clear()
    for (const v of w.touched) {
      trips[v] = v === i ? 0 : sites[v].population / (w.d[v] * w.d[v])
      total += trips[v]
      // Allow one long final leg outside the local catchment. Count a
      // destination once, through its cheapest reachable departure site.
      for (let j = off[v]; j < off[v + 1]; j++) {
        const k = adj[j],
          id = edge[j]
        if (w.d[k] <= 2 * radiusM) continue
        if (links[id].rank !== 2 && graph.length[j] <= 2 * radiusM) continue
        const cost = w.d[v] + links[id].cost
        if (cost < (distant.get(k)?.cost ?? Infinity)) distant.set(k, { v, cost, id })
      }
    }
    for (const [k, trip] of distant) {
      trip.weight = sites[k].population / (trip.cost * trip.cost)
      trips[trip.v] += trip.weight
      total += trip.weight
    }
    if (!total) continue
    const budget = sites[i].population / total
    for (const trip of distant.values()) load[trip.id] += trip.weight * budget
    w.touched.sort((a, b) => w.d[b] - w.d[a] || a - b)
    for (const v of w.touched) {
      if (v === i) continue
      const parent = w.prev[v]
      trips[parent] += trips[v]
      load[incoming(graph, w, v)] += trips[v] * budget
    }
  }
  return load
}

// Two successive means split a skewed demand distribution without imposing
// absolute population thresholds or fixed percentages of trunk roads.
export function demandRanks(load) {
  const mean = load.reduce((a, b) => a + b, 0) / load.length
  let sum = 0,
    count = 0
  for (const x of load)
    if (x > mean) {
      sum += x
      count++
    }
  const upper = count ? sum / count : Infinity
  return Uint8Array.from(load, (x) => (x > upper ? 2 : x > mean ? 1 : 0))
}
