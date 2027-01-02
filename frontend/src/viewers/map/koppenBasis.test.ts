import { expect, it } from 'vitest'
import type { MonthlyClimateData } from '../../api/monthlyClimate'
import { koppenOrbitDays, localKoppenView } from './koppenBasis'
import { climateMonths, referenceMonthDays } from './seasonalClimate'
import type { CVTMesh } from './types'

const mesh = { cells: [
  { id: 17, elevation: 200, koppen_class: 'Af' },
  { id: 12, elevation: -500, koppen_class: 'Ocean' },
  { id: 27, elevation: 10, koppen_class: 'BSh' },
] } as CVTMesh
const data = { months: 12, numCells: 3, tMonthly: new Float32Array(36).fill(25),
  pMonthly: new Float32Array(36).fill(3 * referenceMonthDays).fill(1 * referenceMonthDays, 24),
} as MonthlyClimateData

it('scales only fast classification totals and reuses both native and smoothing inputs', () => {
  const short = localKoppenView(mesh, data, 96, 0)
  expect(short.mesh.cells[0].koppen_class).toBe('BWh')
  expect(short.mesh.cells[1]).toBe(mesh.cells[1])
  expect(data.pMonthly[0] * short.rainScale).toBeCloseTo(24)
  expect(localKoppenView(mesh, data, 96, 0)).toBe(short)
  expect(mesh.cells[0].koppen_class).toBe('Af')
  expect(data.pMonthly[0]).toBe(3 * referenceMonthDays)
  expect(localKoppenView(mesh, data, 800, 0).mesh.cells[2].koppen_class).toBe('Af')
  expect(localKoppenView(mesh, data, referenceMonthDays * climateMonths, 0).mesh).toBe(mesh)
})

it('requires a valid orbit and matching twelve-month fields', () => {
  expect(koppenOrbitDays(8640000, mesh, data)).toBe(100)
  for (const seconds of [undefined, 0, -1, Infinity, NaN]) expect(koppenOrbitDays(seconds, mesh, data)).toBeNull()
  expect(koppenOrbitDays(8640000, mesh, { ...data, gridId: 'other' })).toBeNull()
  expect(koppenOrbitDays(8640000, mesh, { ...data, months: 11 })).toBeNull()
})
