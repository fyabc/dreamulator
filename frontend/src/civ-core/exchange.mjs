import { build, decode } from './grid.mjs'
import { allocate } from './settlements.mjs'
import { network } from './network.mjs'

// Both runtimes supply a packed spherical mesh and the same evidence tiles.
export function solveCivilization(request, mesh, raster) {
  const meta = JSON.parse(request)
  if (meta.level !== 1 && meta.level !== 2) throw Error('Unsupported civilization grid level')
  const t = build(decode(meta, mesh, raster), meta.level)
  if (t.stats.negative || t.stats.flat) throw Error('Invalid spherical subdivision')
  const result = meta.sites ? network(t, meta.sites) : allocate(t, meta.orders)
  return JSON.stringify(result)
}
