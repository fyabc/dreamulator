import assert from 'node:assert/strict'
import { test } from 'node:test'
import { diagnoseEpsMonth, diagnoseSolarZenith, readT21Surface } from './eps-regression-diagnostics.mjs'

test('validates and thresholds the native mixed-surface records', () => {
  const files = {
    'N032_surf_0172.sra': '172 0 0 0 64 32 0 0\n0.5 0.501',
    'N032_surf_0129.sra': '129 0 0 0 64 32 0 0\n0 10',
  }
  const boundary = readT21Surface(files, 2)
  assert.deepEqual([...boundary.landFraction], [0, 1])
  assert.deepEqual([...boundary.geopotential], [0, 10])
  assert.throws(() => readT21Surface(files, 3), /Invalid T21 surface/)
  assert.throws(() => readT21Surface({ ...files, 'N032_surf_0129.sra': '129 0 0 0 64 32 0 0\n0 0' }, 2), /nonzero geopotential/)
})

test('separates observed storage and fluxes and weights land and ocean by area', () => {
  const grid = { points: 2, longitudes: 1, latitudesDeg: [60, 0], latitudeWeights: [1, 3] }
  const boundary = { landFraction: [1, 0], geopotential: [100, 0] }
  const month = { airTemperature: [270, 290], precipitation: [0, 0.001], evaporation: [0, 0.002],
    toaNetRadiation: [8, 12], surfaceNetHeat: [3, 5] }
  const first = { surfacePressure: [100, 100], layerTemperature1: [260, 280], waterVapor: [10, 10], ocean: [0, 275, 0, 50] }
  const next = { surfacePressure: [100, 100], layerTemperature1: [261, 282], waterVapor: [10, 20], ocean: [0, 276, 0, 50] }
  const report = diagnoseEpsMonth({ grid, boundary, field: (snapshot, name) => snapshot[name],
    integrated: { snapshots: [first, next], month }, dsigma: [1], gravity: 10, dryCp: 1000,
    oceanHeatCapacity: 400, seconds: 10 })
  assert.equal(report.boundary.weightedLandFraction, 0.25)
  assert.deepEqual(report.monthly.temperatureK, { global: 285, land: 270, ocean: 290 })
  assert.equal(report.monthly.globalVaporResidualKgM2, 0)
  assert.equal(report.monthly.atmosphericNetFluxWm2, 6.5)
  assert.deepEqual(report.monthly.atmosphericDrySensibleStorageWm2, { global: 1750, land: 1000, ocean: 2000 })
  assert.deepEqual(report.monthly.oceanMixedLayerStorageWm2, { global: 1500, ocean: 2000 })
})

test('separates the dawn threshold from off-threshold zenith cosine errors', () => {
  const grid = { points: 4, longitudes: 4, latitudeSines: [0] }
  const result = diagnoseSolarZenith({ grid, step: 0, values: [0, 0, 1.001, 0],
    radiationStep: [0, 1, 0], dawnDeg: 0, fixed: false })
  assert.equal(result.dawnAmbiguousPoints, 2)
  assert.equal(result.pointsOutsideTolerance, 1)
  assert.ok(Math.abs(result.maxErrorOutsideDawn - 0.001) < 1e-12)
})
