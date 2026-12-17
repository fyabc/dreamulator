import { expect, test } from 'vitest'
import { createRotationMarineEvaporation, limitMarineThawStep, rotationMarineThawLatentSlopeWm2K,
  rotationOpenWaterFreeConvectionWm2, rotationSteadyIceArea } from './rotationMarineEvaporation.ts'

const exchange = createRotationMarineEvaporation(101325, 289, 5.1)

test('unstable sensible transfer scales with the area of exposed seawater', () => {
  expect(rotationOpenWaterFreeConvectionWm2(278, 280, 101325, 1)).toBe(0)
  expect(rotationOpenWaterFreeConvectionWm2(278, 274, 101325, 0)).toBe(0)
  const open = rotationOpenWaterFreeConvectionWm2(278, 274, 101325, 1)
  expect(open).toBeGreaterThan(0)
  expect(rotationOpenWaterFreeConvectionWm2(278, 274, 101325, .25)).toBeCloseTo(.25 * open)
})

test('preserves land exchange and only evaporates from a thawed ocean fraction', () => {
  expect(exchange(302, 274, 0).upwardWm2).toBeCloseTo(5.1 * 28)
  expect(exchange(302, 274, 0).latentWm2).toBe(0)
  expect(exchange(268, 260, 1).latentWm2).toBe(0)
  const open = exchange(302, 274, 1).latentWm2
  expect(open).toBeGreaterThan(0)
  expect(exchange(302, 274, 0.4).latentWm2).toBeCloseTo(0.4 * open)
})

test('separates land sensible heat without changing marine evaporation', () => {
  const partitioned = createRotationMarineEvaporation(101325, 289, 5.1, true)
  expect(partitioned(302, 274, 1)).toEqual(exchange(302, 274, 1))
  const oceanFraction = .4
  const original = exchange(302, 274, oceanFraction)
  const split = partitioned(302, 274, oceanFraction)
  const sensibleReduction = (1 - oceanFraction) * 5.1 * 38 / 70
  expect(split.latentWm2).toBe(original.latentWm2)
  expect(split.upwardWm2).toBeCloseTo(original.upwardWm2 - sensibleReduction * 28, 12)
  expect(split.surfaceSlope).toBeCloseTo(original.surfaceSlope - sensibleReduction, 12)
  expect(split.airSlope).toBeCloseTo(original.airSlope + sensibleReduction, 12)
})

test('uses column humidity for latent exchange without changing sensible exchange', () => {
  const dry = exchange(282, 270, 1, .4)
  const humid = exchange(282, 270, 1, .9)
  expect(dry.latentWm2).toBeGreaterThan(humid.latentWm2)
  expect(dry.upwardWm2 - dry.latentWm2).toBeCloseTo(humid.upwardWm2 - humid.latentWm2, 12)
  expect(exchange(282, 270, 1)).toEqual(exchange(282, 270, 1, .8))
})

test('linearizes only the open-area part of latent heat in the thaw interval', () => {
  const openArea = (skinK: number) => 1 - rotationSteadyIceArea(Float64Array.of(0), Float64Array.of(skinK))[0]
  const temperatureK = 272.1
  const fullAreaFluxWm2 = 80
  const deltaK = .0001
  const finiteDifference = fullAreaFluxWm2 * (openArea(temperatureK + deltaK) - openArea(temperatureK - deltaK)) / (2 * deltaK)
  expect(rotationMarineThawLatentSlopeWm2K(temperatureK, fullAreaFluxWm2 * openArea(temperatureK)))
    .toBeCloseTo(finiteDifference, 5)
  expect(rotationMarineThawLatentSlopeWm2K(269, 0)).toBe(0)
  expect(rotationMarineThawLatentSlopeWm2K(275, fullAreaFluxWm2)).toBe(0)
})

test('stationary ice occupies only the frozen share of the sea footprint', () => {
  const areas = rotationSteadyIceArea(Float64Array.of(1, .25, .25, .25), Float64Array.of(268, 268, 272.25, 277))
  expect(areas[0]).toBe(0)
  expect(areas[1]).toBe(.75)
  expect(areas[2]).toBeCloseTo(.375)
  expect(areas[3]).toBe(0)
})

test.each([272.2, 299, 323])('linearizes marine exchange at %s K', temp => {
  const air = 261
  const delta = 1e-4
  const result = exchange(temp, air, 0.7)
  const surfaceSlope = (exchange(temp + delta, air, 0.7).upwardWm2
    - exchange(temp - delta, air, 0.7).upwardWm2) / (2 * delta)
  const airSlope = (exchange(temp, air + delta, 0.7).upwardWm2
    - exchange(temp, air - delta, 0.7).upwardWm2) / (2 * delta)
  expect(result.surfaceSlope).toBeCloseTo(surfaceSlope, 5)
  expect(result.airSlope).toBeCloseTo(airSlope, 5)
})

test('limits steps crossing the thaw interval in both directions', () => {
  expect(limitMarineThawStep(279, 277)).toBe(1)
  const colder = 280 + limitMarineThawStep(280, 262) * (262 - 280)
  const warmer = 262 + limitMarineThawStep(262, 280) * (280 - 262)
  expect(colder).toBeCloseTo(272.25)
  expect(warmer).toBeCloseTo(272.25)
})
