import { RAD, arc, drySite, parentOf, workspace, INF } from './grid.mjs'

// The water proxy and ranking are evaluated on the environmental grid.
// Geometry, spacing and the partition of integer capacity use child cells.
export function allocate(t, orders) {
  const { g, xy, n, cap } = t
  const allowed = g.meta.water
  const work = workspace(n, true)
  const offset = new Float32Array(n)
  const candidates = []
  const stride = t.l === 1 ? 1 : 4
  for (let i = 0; i < n; i++) {
    if (!cap[i]) continue
    const p = parentOf(t, i)
    if (!allowed[p]) continue
    const x = xy[i * 2],
      y = xy[i * 2 + 1]
    if (!drySite(g, x, y)) continue
    const a = 3 * p
    offset[i] = arc(x, y, Math.atan2(g.centers[a + 2], g.centers[a]), Math.asin(g.centers[a + 1]))
    candidates.push(i)
  }
  const blocked = new Uint8Array(n)
  let centers = []
  g.meta.records = []
  for (let order = 0; order < orders.length; order++) {
    const { spacing, rank } = orders[order]
    blocked.fill(0)
    // Mark a radius once per selected site rather than querying the whole
    // neighborhood again for every candidate. Smaller orders reset it.
    const mark = ({ node, index }) => {
      work.solve(t, [[[node, 0]]], { single: true, origin: index, limit: spacing - 1 })
      for (const i of work.touched) blocked[i] = 1
    }
    for (const c of centers) mark(c)
    candidates.sort(
      (a, b) =>
        rank[parentOf(t, b)] - rank[parentOf(t, a)] || offset[a] - offset[b] || cap[b] - cap[a] || a - b,
    )
    for (const node of candidates) {
      if (blocked[node]) continue
      const p = parentOf(t, node)
      const index = g.meta.records.length
      const site = { index, node, p, order }
      g.meta.records.push([p, '', 0, xy[2 * node] / RAD, xy[2 * node + 1] / RAD])
      centers.push(site)
      mark(site)
    }
  }

  // A short-range site must not cut off a longer-range source. Run one
  // multi-source search per radius, then compare only eligible arrivals.
  const owner = new Int32Array(n),
    distance = new Uint32Array(n)
  const selected = centers.length
  for (;;) {
    distance.fill(INF)
    owner.fill(-1)
    for (let j = 0; j < orders.length; j++) {
      const group = centers.filter((c) => c.order === j)
      if (!group.length) continue
      g.meta.records = group.map((c) => [c.p, '', 0, xy[2 * c.node] / RAD, xy[2 * c.node + 1] / RAD])
      work.solve(
        t,
        group.map((c) => [[c.node, 0]]),
        { limit: orders[j].range },
      )
      for (let i = 0; i < n; i++) {
        if (!cap[i] || work.d[i] >= distance[i]) continue
        distance[i] = work.d[i]
        owner[i] = group[work.owner[i]].index
      }
    }
    const support = new Float64Array(selected)
    for (let i = 0; i < n; i++) if (owner[i] >= 0) support[owner[i]] += cap[i]
    const kept = centers.filter((c) => support[c.index] >= g.meta.minSupport)
    if (kept.length === centers.length) break
    centers = kept
  }

  // Children are contiguous and canonically ordered per parent. Each claim
  // stores a bitset of local slots, not an unstable global array index.
  const rows = new Map()
  for (const { node, index, p } of centers) {
    rows.set(index, {
      node,
      parent: g.id[p],
      slot: node - stride * g.off[p],
      lon: xy[2 * node] / RAD,
      lat: xy[2 * node + 1] / RAD,
      elevation: t.z[node] - 2,
      claims: [],
      area: 0,
    })
  }
  for (let i = 0; i < n; i++) {
    if (owner[i] < 0) continue
    const row = rows.get(owner[i]),
      p = parentOf(t, i)
    let last = row.claims.at(-1)
    if (!last || last[0] !== g.id[p]) {
      last = [g.id[p], 0, 0]
      row.claims.push(last)
    }
    const bit = i - stride * g.off[p]
    if (bit >= 53) throw Error('Civilization parent exceeds 53 child slots')
    last[1] += 2 ** bit
    last[2] += cap[i]
    row.area += t.areas[i]
  }
  return {
    sites: [...rows.values()],
    dropped: selected - centers.length,
    unplaced: t.stats.unplaced,
    lostParents: t.stats.lostParents,
    cells: n,
    land: t.stats.land,
  }
}
