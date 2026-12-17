import { expect, test } from 'vitest'
import { solveOrogenTemperature } from './orogenTemperature.ts'

test('freezing ocean forms sea ice while perennial ice elevation stays on land', () => {
  const input = {
    columns: 4,
    landFraction: Float64Array.of(1, 0, 0, 0, 1, 0, 0, 0),
    meanLandHeightKm: new Float64Array(8),
    obliquityDeg: 0,
    planet: { fluxAtSemimajorAxisWm2: 0 },
  }
  const initial = solveOrogenTemperature(input)
  const coupled = solveOrogenTemperature({ ...input, initial: initial.state, measureSeasonalHeatLedger: true })
  expect(coupled.annualEnergy?.absorbedShortwaveWm2).toEqual(new Float64Array(8))
  expect(coupled.annualEnergy?.seaIceFraction).toEqual(Float64Array.of(0, 1, 1, 1, 0, 1, 1, 1))
  for (const result of [initial, coupled]) {
    for (const point of [0, 4]) expect(result.iceDomeHeightKm[point]).toBe(1.5)
    for (const point of [1, 2, 3, 5, 6, 7]) {
      expect(result.state.snowFraction[point]).toBe(0)
      expect(result.iceDomeHeightKm[point]).toBe(0)
      for (let month = 0; month < 12; month++) {
        const index = month * 8 + point
        expect(result.monthlySeaIceFraction[index]).toBe(1)
        expect(result.monthlyNearSurfaceC[index]).toBeCloseTo(
          result.monthlySeaLevelC[index] + result.monthlyInversionC[index], 8,
        )
      }
    }
  }
})

test('monthly shortwave perturbations change absorbed heat within the incident radiation limit', () => {
  const input = {
    columns: 4,
    landFraction: new Float64Array(8),
    meanLandHeightKm: new Float64Array(8),
    obliquityDeg: 0,
    snowIce: false,
  }
  const adjustment = new Float64Array(12 * input.landFraction.length)
  const reference = solveOrogenTemperature(input)
  const cooled = solveOrogenTemperature({ ...input, absorbedShortwaveAdjustmentWm2: adjustment.fill(-5) })
  const diagnosed = solveOrogenTemperature({ ...input, measureSeasonalHeatLedger: true })
  expect(diagnosed.monthlyNearSurfaceC).toEqual(reference.monthlyNearSurfaceC)
  expect(diagnosed.annualEnergy?.absorbedShortwaveWm2.every(value => value > 0)).toBe(true)
  expect(cooled.state.cycle.meanC[0]).toBeLessThan(reference.state.cycle.meanC[0])

  const dark = { ...input, planet: { fluxAtSemimajorAxisWm2: 0 } }
  const withoutStar = solveOrogenTemperature(dark)
  const clamped = solveOrogenTemperature({ ...dark, absorbedShortwaveAdjustmentWm2: adjustment.fill(100) })
  expect(clamped.monthlySeaLevelC).toEqual(withoutStar.monthlySeaLevelC)
  expect(() => solveOrogenTemperature({ ...input, absorbedShortwaveAdjustmentWm2: new Float64Array(1) })).toThrow()
})

test('annual heat accounting closes on the linear state with fractional ocean heating', () => {
  const result = solveOrogenTemperature({
    columns: 4,
    landFraction: Float64Array.of(0, .5, 1, 0, 0, .5, 1, 0),
    meanLandHeightKm: Float64Array.of(0, 1, 2, 0, 0, 1, 2, 0),
    obliquityDeg: 23.44,
    oceanHeat: { annualWm2: new Float64Array(8).fill(8) },
    measureSeasonalHeatLedger: true,
  })
  const ledger = result.annualHeatLedger!
  expect(ledger.oceanHeatConvergenceWm2).toBeCloseTo(5, 10)
  expect(ledger.seasonalWindHeatingWm2).toBe(0)
  expect(ledger.horizontalHeatSinkWm2).toBeCloseTo(0, 10)
  expect(ledger.absorbedShortwaveWm2 + ledger.oceanHeatConvergenceWm2
    - ledger.outgoingLongwaveBeforeRelaxationWm2 - ledger.horizontalHeatSinkWm2)
    .toBeCloseTo(ledger.linearResidualWm2, 10)
  expect(ledger.monthlyNearSurfaceMinusRadiativeC).toBeLessThan(0)
})
