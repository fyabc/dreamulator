import { describe, expect, it } from 'vitest'
import type { MonthlyClimateData } from '../../api/monthlyClimate'
import type { YearlyClimateData } from '../../api/yearlyClimate'
import type { CVTMesh } from './types'
import { climateClassKey } from './useClimateClassDownscale'

const inputs = {
  scope: 'world/branch/planet', kind: 'koppen' as 'koppen' | 'ucc',
  mesh: { cells: [] } as unknown as CVTMesh,
  month: { tMonthly: new Float32Array(12), pMonthly: new Float32Array(12) } as MonthlyClimateData,
  year: {} as YearlyClimateData,
  terrain: { elevation: new Float32Array(2), minM: -1, maxM: 1, width: 2, height: 1, seaLevelM: 0 },
  sea: 0, width: 4096, meshWidth: 4096,
}
function key(changes: Partial<typeof inputs> = {}) {
  const { scope, kind, mesh, month, year, terrain, sea, width, meshWidth } = { ...inputs, ...changes }
  return climateClassKey(scope, kind, mesh, month, year, terrain, sea, meshWidth, 2048, width, 2048)
}

describe('climate classification raster identity', () => {
  it('reuses the same Köppen sources after a toggle or a new terrain wrapper', () => {
    expect(key({ month: { ...inputs.month }, terrain: { ...inputs.terrain }, year: { ...inputs.year } })).toBe(key())
  })

  it('invalidates on another source, sea level or resolution', () => {
    const { month, terrain } = inputs
    for (const change of [
      { scope: 'world/other/planet' }, { mesh: { ...inputs.mesh } },
      { month: { ...month, tMonthly: month.tMonthly.slice() } },
      { month: { ...month, pMonthly: month.pMonthly.slice() } },
      { terrain: { ...terrain, elevation: terrain.elevation.slice() } },
      { terrain: { ...terrain, maxM: 2 } }, { sea: 1 }, { width: 512 }, { meshWidth: 8192 },
    ]) expect(key(change)).not.toBe(key())
  })

  it('distinguishes UCC and its annual diagnostics', () => {
    const ucc = key({ kind: 'ucc' })
    expect(ucc).not.toBe(key())
    expect(key({ kind: 'ucc', year: { ...inputs.year } })).not.toBe(ucc)
  })
})
