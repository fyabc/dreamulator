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
      // Allow one final ocean leg beyond the local catchment. Count a
      // destination once, through its cheapest reachable departure port.
      for (let j = off[v]; j < off[v + 1]; j++) {
        const k = adj[j],
          id = edge[j]
        if (links[id].rank !== 2 || w.d[k] <= 2 * radiusM) continue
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
      for (let j = off[v]; j < off[v + 1]; j++) {
        if (adj[j] !== parent) continue
        load[edge[j]] += trips[v] * budget
        break
      }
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
