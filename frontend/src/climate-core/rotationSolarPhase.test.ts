import { expect, test } from 'vitest'
import { circularSolarPhaseMean } from './rotationSolarPhase.ts'

test('integrates a phase crossing sunset while keeping the full denominator', () => {
  const halfPhase = Math.PI / 12
  const result = circularSolarPhaseMean(Float64Array.of(0, -1), Float64Array.of(-1, 0), 1, halfPhase)
  expect(result.incomingShortwaveWPerM2[0]).toBeCloseTo((1 - Math.cos(halfPhase)) / (2 * halfPhase), 13)
  expect(result.opticalZenithCosine[0]).toBeGreaterThan(0)
  expect(result.incomingShortwaveWPerM2[1]).toBe(0)
  expect(result.opticalZenithCosine[1]).toBe(0)
})

test.each([12, 24])('conserves both daylight moments across a cycle with %i phases', phases => {
  const amplitude = .78
  const halfPhase = Math.PI / phases
  let firstMoment = 0
  let secondMoment = 0
  for (let phase = 0; phase < phases; phase++) {
    const angle = .183 + 2 * phase * halfPhase
    const result = circularSolarPhaseMean(Float64Array.of(amplitude * Math.cos(angle)),
      Float64Array.of(-amplitude * Math.sin(angle)), 1, halfPhase)
    const incident = result.incomingShortwaveWPerM2[0]
    firstMoment += incident / phases
    secondMoment += incident * result.opticalZenithCosine[0] / phases
  }
  expect(firstMoment).toBeCloseTo(amplitude / Math.PI, 13)
  expect(secondMoment).toBeCloseTo(amplitude ** 2 / 4, 13)
})
