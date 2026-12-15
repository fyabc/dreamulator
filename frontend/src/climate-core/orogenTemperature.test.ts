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
  const coupled = solveOrogenTemperature({ ...input, initial: initial.state })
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
