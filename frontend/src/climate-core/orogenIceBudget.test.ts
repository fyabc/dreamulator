import { expect, test } from 'vitest'
import { seasonalIceBudget } from './orogenIceBudget.ts'

test('the seasonal budget freezes ocean in cold months, melts it in warm months and leaves land empty', () => {
  const temperatures = Array.from({ length: 12 }, (_, month) => Float64Array.of(month < 6 ? -8 : 14, 10, -10))
  const result = seasonalIceBudget(Float64Array.of(0, 0, 1), temperatures, 31_557_600)

  expect(result.maximumResidualJm2).toBeLessThan(1e-5)
  expect(result.coverage[5 * 3]).toBeGreaterThan(.5)
  expect(result.coverage[10 * 3]).toBe(0)
  for (let month = 0; month < 12; month++) {
    expect(result.coverage[month * 3 + 1]).toBe(0)
    expect(result.coverage[month * 3 + 2]).toBe(0)
  }
})
