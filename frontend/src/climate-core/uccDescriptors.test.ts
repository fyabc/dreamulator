import { describe, expect, it } from 'vitest'
import { formatUccCode } from '../api/yearlyClimate'
import { describeUccYear } from './uccDescriptors'

describe('annual UCC descriptors for browser EPS', () => {
  it('matches the formal UCC v2 summary for a year with unequal monthly durations', () => {
    // Reference values are from map/ucc.py using the same temperature, total rain and durations.
    const input = describeUccYear(
      [-8, -4, 2, 8, 14, 20, 27, 21, 16, 9, 3, -5],
      [2, 2, 5, 5, 10, 20, 30, 30, 20, 6, 4, 3],
      [3, 5, 4, 5, 4, 5, 4, 5, 4, 5, 4, 5], true,
    )!
    expect(formatUccCode(input.classification)).toBe('Du-Slmh')
    expect(input.values.meanC).toBeCloseTo(8.8490566, 6)
    expect(input.values.belowFraction).toBeCloseTo(0.2452830, 6)
    expect(input.values.rainMm).toBe(137)
    expect(input.values.aridity.value).toBeCloseTo(1.4859260, 6)
    expect(input.values.deficit.value).toBeCloseTo(0.04463645, 6)
    expect(input.values.concentration).toBeCloseTo(0.3903044, 6)
  })

  it('retains the temperature and rain diagnostics outside the Hamon domain', () => {
    const days = Array<number>(12).fill(5)
    const temperature = Array<number>(12).fill(-20)
    const rain = Array<number>(12).fill(1)
    const land = describeUccYear(temperature, rain, days, true)!
    expect(formatUccCode(land.classification)).toBe('En')
    expect(land.values.belowFraction).toBeCloseTo(1)
    expect(land.values.aridity.status).toBe('out_of_domain')
    expect(land.values.deficit.status).toBe('out_of_domain')
    expect(land.values.rainMm).toBe(12)
    expect(formatUccCode(describeUccYear(temperature, rain, days, false)!.classification)).toBe('Eo')
    expect(describeUccYear(temperature.slice(0, 11), rain, days, true)).toBeNull()
  })
})
