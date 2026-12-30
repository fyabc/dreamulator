import { expect, it } from 'vitest'
import type { CVTMesh } from '../viewers/map/types'
import { validTrialGrid } from './climateTrials'
import type { MonthlyClimateData } from './monthlyClimate'
import type { YearlyClimateData } from './yearlyClimate'

it('rejects climate products from different grids or terrain with the same cell count', () => {
  const gridId = 'eac-v1:face-row-column:160'
  const mesh = { cells: { length: 153600 }, grid: { id: gridId } } as CVTMesh
  const data = { numCells: 153600, gridId, gridTerrainSha256: 'b'.repeat(64) }
  const months = data as MonthlyClimateData
  const year = data as YearlyClimateData
  expect(validTrialGrid(mesh, months, year)).toBe(true)
  expect(validTrialGrid(mesh, months, year, 221184)).toBe(false)
  expect(validTrialGrid(mesh, months, { ...year, gridId: undefined })).toBe(false)
  expect(validTrialGrid(mesh, months, { ...year, gridTerrainSha256: 'a'.repeat(64) })).toBe(false)
  expect(validTrialGrid(mesh, { ...months, gridId: 'other' }, null)).toBe(false)
  expect(validTrialGrid({ ...mesh, grid: undefined }, months, year)).toBe(false)
})
