import { expect, it } from 'vitest'
import { LATENT_HEAT_J_PER_KG, tetensSaturation, TRIPLE_POINT_K, WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K } from './moistColumn'
import { descendPrecipitation, snowFusionHeatJPerKg, t21PrecipitationEvaporationFraction } from './precipitationPhase'

const specificHeat = 1000
/** Create a dry test layer at the supplied temperature and prescribed pressure. */
const layer = (temperatureK: number) => ({ temperatureK, pressurePa: 50_000, mixingRatioKgPerKg: 0, dryAirMassKgPerM2: 500 })

it('freezes cold-layer precipitation and melts it in a sufficiently warm lower layer', () => {
  const input = Float64Array.of(2, 0, 1)
  const result = descendPrecipitation([layer(250), layer(280), layer(TRIPLE_POINT_K)], input, specificHeat)
  expect(result.snowKgPerM2).toBe(0)
  expect(result.rainKgPerM2).toBe(3)
  expect(result.warmingK[0]).toBeGreaterThan(0)
  expect(result.warmingK[1]).toBe(-result.warmingK[0])
  expect(result.phaseHeatJPerM2).toBe(0)
  expect(input).toEqual(Float64Array.of(2, 0, 1))
})

it('limits melting to available sensible heat and conserves fallout water and latent heat', () => {
  const warm = layer(TRIPLE_POINT_K + 0.75)
  const columns = [layer(250), warm]
  const result = descendPrecipitation(columns, Float64Array.of(2, 0), specificHeat)
  expect(result.rainKgPerM2).toBeCloseTo(0.75 * warm.dryAirMassKgPerM2 * specificHeat / snowFusionHeatJPerKg, 14)
  expect(result.rainKgPerM2 + result.snowKgPerM2).toBe(2)
  expect(warm.temperatureK + result.warmingK[1]).toBe(TRIPLE_POINT_K)
  expect(result.warmingK.reduce((sum, value, index) => sum + value * columns[index].dryAirMassKgPerM2 * specificHeat, 0))
    .toBeCloseTo(result.phaseHeatJPerM2, 8)
})

it('keeps liquid above freezing, adds no heat without precipitation, and rejects negative condensate', () => {
  const result = descendPrecipitation([layer(290), layer(280)], Float64Array.of(1, 2), specificHeat)
  expect(result.rainKgPerM2).toBe(3)
  expect(result.snowKgPerM2).toBe(0)
  expect(result.warmingK.every(value => value === 0)).toBe(true)
  expect(() => descendPrecipitation([layer(275)], Float64Array.of(-1), specificHeat)).toThrow(RangeError)
})

it.each([
  [280, TRIPLE_POINT_K, 2],
  [260, TRIPLE_POINT_K + 1, 0],
])('uses the skin temperature for final rain and snow after a %s K air layer', (airK, surfaceTemperatureK, expectedSnow) => {
  const air = layer(airK)
  const result = descendPrecipitation([air], Float64Array.of(2), specificHeat,
    { surfaceTemperatureK, convectiveCondensateKgPerM2: Float64Array.of(0.5) })
  expect(result.snowKgPerM2).toBe(expectedSnow)
  expect(result.rainKgPerM2).toBe(2 - expectedSnow)
  expect(result.convectiveFalloutKgPerM2).toBe(0.5)
  expect(result.warmingK[0] * air.dryAirMassKgPerM2 * specificHeat).toBeCloseTo(expectedSnow * snowFusionHeatJPerKg, 8)
  expect(result.netHeatJPerM2).toBe(expectedSnow * snowFusionHeatJPerKg)
})

it('uses the surface phase before computing the last layer sublimation and respects the phase switch', () => {
  const air = layer(285)
  const condensate = Float64Array.of(1)
  const options = { surfaceTemperatureK: 268, evaporationFraction: t21PrecipitationEvaporationFraction }
  const snow = descendPrecipitation([air], condensate, specificHeat, options)
  const rain = descendPrecipitation([air], condensate, specificHeat, { ...options, phaseChanges: false })
  expect(snow.evaporatedKgPerM2).toBeGreaterThan(0)
  expect(snow.evaporatedKgPerM2).toBeLessThan(rain.evaporatedKgPerM2)
  expect(snow.rainKgPerM2).toBe(0)
  expect(rain.snowKgPerM2).toBe(0)
  expect(snow.snowKgPerM2 + snow.evaporatedKgPerM2).toBeCloseTo(1, 14)
  expect(snow.warmingK[0] * air.dryAirMassKgPerM2 * specificHeat).toBeCloseTo(snow.netHeatJPerM2, 8)
})

it('gives each source stream the saturation-deficit cap while conserving water and latent heat', () => {
  const dry = layer(285)
  /** Recover the test layer's saturated specific humidity at a candidate temperature. */
  const saturation = (temperatureK: number) => tetensSaturation(temperatureK, dry.pressurePa,
    287 / WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K).specificHumidity
  const humidity = saturation(285)
  const saturated = { ...dry, mixingRatioKgPerKg: humidity / (1 - humidity) }
  const result = descendPrecipitation([saturated, dry], Float64Array.of(1, 0.5), specificHeat, {
    evaporationFraction: t21PrecipitationEvaporationFraction, convectiveCondensateKgPerM2: Float64Array.of(1, 0),
  })
  const slopePerK = (saturation(285.001) - saturation(284.999)) / 0.002
  const expectedPerStream = 0.005 * dry.dryAirMassKgPerM2 * humidity / (1 + LATENT_HEAT_J_PER_KG * slopePerK / specificHeat)
  expect(result.vaporAddedKgPerM2[0]).toBe(0)
  expect(result.vaporAddedKgPerM2[1]).toBeCloseTo(2 * expectedPerStream, 9)
  expect(result.rainKgPerM2 + result.evaporatedKgPerM2).toBeCloseTo(1.5, 14)
  expect(result.warmingK[1] * dry.dryAirMassKgPerM2 * specificHeat).toBeCloseTo(-result.evaporatedKgPerM2 * LATENT_HEAT_J_PER_KG, 9)
  expect(result.convectiveFalloutKgPerM2).toBeCloseTo(1 - expectedPerStream, 9)
  expect(result.vaporAddedKgPerM2[1] / dry.dryAirMassKgPerM2).toBeLessThan(saturation(285 + result.warmingK[1]))
})

it('limits evaporation to available rain separately for each source', () => {
  const dry = layer(285)
  const drops = 0.0001
  const options = { evaporationFraction: t21PrecipitationEvaporationFraction }
  const single = descendPrecipitation([dry], Float64Array.of(1), specificHeat, options)
  const mixed = descendPrecipitation([dry], Float64Array.of(1 + drops), specificHeat,
    { ...options, convectiveCondensateKgPerM2: Float64Array.of(drops) })
  expect(mixed.convectiveFalloutKgPerM2).toBe(0)
  expect(mixed.rainKgPerM2).toBe(single.rainKgPerM2)
  expect(mixed.evaporatedKgPerM2).toBeCloseTo(single.evaporatedKgPerM2 + drops, 14)
})

it('can sublimate all falling snow without charging the fusion heat twice', () => {
  const cold = layer(265)
  const amount = 0.0001
  const result = descendPrecipitation([cold], Float64Array.of(amount), specificHeat, { evaporationFraction: 0.01 })
  expect(result.rainKgPerM2).toBe(0)
  expect(result.snowKgPerM2).toBe(0)
  expect(result.evaporatedKgPerM2).toBe(amount)
  expect(result.warmingK[0] * cold.dryAirMassKgPerM2 * specificHeat).toBeCloseTo(-amount * LATENT_HEAT_J_PER_KG, 10)
  expect(result.phaseHeatJPerM2).toBe(0)
})
