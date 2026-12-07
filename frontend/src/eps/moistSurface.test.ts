import { describe, expect, it } from 'vitest'
import { adjustColumnSaturation, exchangeSurfaceMoisture, type MoistColumnLayer } from './moistColumn'

const DRY_AIR_GAS_CONSTANT = 287
const DRY_AIR_SPECIFIC_HEAT = 1004
const BALANCE_TOLERANCE = 1e-12
const SURFACE = Object.freeze({ seaSurfaceTemperatureK: 273.16, surfacePressurePa: 100_000, windSpeedMPerS: 8 })
const SURFACE_SATURATION = 0.622 * 610.78 / (SURFACE.surfacePressurePa - 610.78)
const LOWEST_LAYER = Object.freeze({ pressurePa: 95_000, temperatureK: 260, dryAirMassKgPerM2: 1020, mixingRatioKgPerKg: 0.0001 })
const EXCHANGE_TIME_S = LOWEST_LAYER.dryAirMassKgPerM2 * DRY_AIR_GAS_CONSTANT * LOWEST_LAYER.temperatureK
  / (LOWEST_LAYER.pressurePa * 0.0044 * SURFACE.windSpeedMPerS)

/** Total the vapor mass from each layer's dry mass and vapor mixing ratio. */
function columnWaterKgPerM2(layers: readonly MoistColumnLayer[]) {
  return layers.reduce((total, layer) => total + layer.dryAirMassKgPerM2 * layer.mixingRatioKgPerKg, 0)
}

describe('EPS wet aquaplanet: surface moisture exchange', () => {
  it('does not exchange moisture without wind, a surface humidity contrast, or elapsed time', () => {
    const balanced = { ...LOWEST_LAYER, mixingRatioKgPerKg: SURFACE_SATURATION }
    expect(exchangeSurfaceMoisture(LOWEST_LAYER, { ...SURFACE, windSpeedMPerS: 0 }, 900, DRY_AIR_GAS_CONSTANT))
      .toEqual({ layer: LOWEST_LAYER, netWaterToAtmosphereKgPerM2: 0 })
    expect(exchangeSurfaceMoisture(balanced, SURFACE, 900, DRY_AIR_GAS_CONSTANT))
      .toEqual({ layer: balanced, netWaterToAtmosphereKgPerM2: 0 })
    expect(exchangeSurfaceMoisture(LOWEST_LAYER, SURFACE, 0, DRY_AIR_GAS_CONSTANT))
      .toEqual({ layer: LOWEST_LAYER, netWaterToAtmosphereKgPerM2: 0 })
  })

  it.each([0.25, 1.5])('matches the analytic solution at one exchange time, starting at %s of surface saturation', fraction => {
    const initial = Object.freeze({ ...LOWEST_LAYER, mixingRatioKgPerKg: fraction * SURFACE_SATURATION })
    const result = exchangeSurfaceMoisture(initial, SURFACE, EXCHANGE_TIME_S, DRY_AIR_GAS_CONSTANT)
    const expectedRatio = SURFACE_SATURATION * (1 + (fraction - 1) / Math.E)
    const expectedWaterKgPerM2 = initial.dryAirMassKgPerM2 * (expectedRatio - initial.mixingRatioKgPerKg)
    expect(Math.abs(result.layer.mixingRatioKgPerKg - expectedRatio) / expectedRatio).toBeLessThan(BALANCE_TOLERANCE)
    expect(Math.sign(result.netWaterToAtmosphereKgPerM2)).toBe(Math.sign(1 - fraction))
    expect(Math.abs(result.netWaterToAtmosphereKgPerM2 - expectedWaterKgPerM2) / Math.abs(expectedWaterKgPerM2))
      .toBeLessThan(BALANCE_TOLERANCE)
    expect(result.layer.temperatureK).toBe(initial.temperatureK)
    expect(result.layer.pressurePa).toBe(initial.pressurePa)
    expect(result.layer.dryAirMassKgPerM2).toBe(initial.dryAirMassKgPerM2)
  })

  it('preserves very small positive inputs from the sea and does not overshoot equilibrium on a long step', () => {
    const dry = { ...LOWEST_LAYER, mixingRatioKgPerKg: 0 }
    const shortStepS = EXCHANGE_TIME_S * 1e-14
    const brief = exchangeSurfaceMoisture(dry, SURFACE, shortStepS, DRY_AIR_GAS_CONSTANT)
    const expectedBriefWaterKgPerM2 = dry.dryAirMassKgPerM2 * SURFACE_SATURATION * 1e-14
    expect(Math.abs(brief.netWaterToAtmosphereKgPerM2 / expectedBriefWaterKgPerM2 - 1)).toBeLessThan(BALANCE_TOLERANCE)

    for (const fraction of [0, 3]) {
      const initial = { ...LOWEST_LAYER, mixingRatioKgPerKg: fraction * SURFACE_SATURATION }
      const result = exchangeSurfaceMoisture(initial, SURFACE, 1000 * EXCHANGE_TIME_S, DRY_AIR_GAS_CONSTANT)
      expect(result.layer.mixingRatioKgPerKg).toBe(SURFACE_SATURATION)
      expect(result.netWaterToAtmosphereKgPerM2).toBeGreaterThanOrEqual(-columnWaterKgPerM2([initial]))
    }
  })

  it('balances net sea input, rain and the final vapor inventory in the same column', () => {
    const upper = { pressurePa: 45_000, temperatureK: 250, dryAirMassKgPerM2: 600, mixingRatioKgPerKg: 0.00005 }
    const exchange = exchangeSurfaceMoisture(LOWEST_LAYER, SURFACE, EXCHANGE_TIME_S, DRY_AIR_GAS_CONSTANT)
    const condensation = adjustColumnSaturation([upper, exchange.layer], DRY_AIR_SPECIFIC_HEAT)
    const initialWaterKgPerM2 = columnWaterKgPerM2([upper, LOWEST_LAYER])
    const finalWaterKgPerM2 = columnWaterKgPerM2(condensation.layers)
    const residual = finalWaterKgPerM2 - initialWaterKgPerM2 - exchange.netWaterToAtmosphereKgPerM2 + condensation.precipitationKgPerM2
    const waterScale = initialWaterKgPerM2 + exchange.netWaterToAtmosphereKgPerM2 + condensation.precipitationKgPerM2
    expect(exchange.netWaterToAtmosphereKgPerM2).toBeGreaterThan(0)
    expect(condensation.precipitationKgPerM2).toBeGreaterThan(0)
    expect(condensation.layers[0]).toEqual(upper)
    expect(condensation.layers[1].temperatureK).toBeGreaterThan(LOWEST_LAYER.temperatureK)
    expect(Math.abs(residual) / waterScale).toBeLessThan(BALANCE_TOLERANCE)
  })

  it('rejects negative wind and negative time steps', () => {
    expect(() => exchangeSurfaceMoisture(LOWEST_LAYER, { ...SURFACE, windSpeedMPerS: -1 }, 900, DRY_AIR_GAS_CONSTANT)).toThrow(RangeError)
    expect(() => exchangeSurfaceMoisture(LOWEST_LAYER, SURFACE, -1, DRY_AIR_GAS_CONSTANT)).toThrow(RangeError)
  })

  it('limits sublimation to the available ice and transfers supersaturated air moisture back as frost', () => {
    const ice = { ...SURFACE, seaSurfaceTemperatureK: 262 }
    const dry = { ...LOWEST_LAYER, mixingRatioKgPerKg: 0 }
    const lowIceWaterKgPerM2 = 0.01
    const sublimation = exchangeSurfaceMoisture(dry, ice, EXCHANGE_TIME_S, DRY_AIR_GAS_CONSTANT, lowIceWaterKgPerM2)
    expect(sublimation.netWaterToAtmosphereKgPerM2).toBe(lowIceWaterKgPerM2)
    expect(sublimation.layer.mixingRatioKgPerKg * dry.dryAirMassKgPerM2).toBeCloseTo(lowIceWaterKgPerM2, 15)
    const humid = { ...LOWEST_LAYER, mixingRatioKgPerKg: SURFACE_SATURATION }
    const frost = exchangeSurfaceMoisture(humid, ice, EXCHANGE_TIME_S, DRY_AIR_GAS_CONSTANT, 0)
    expect(frost.netWaterToAtmosphereKgPerM2).toBeLessThan(0)
    expect(frost.layer.mixingRatioKgPerKg).toBeGreaterThan(0)
    expect((frost.layer.mixingRatioKgPerKg - humid.mixingRatioKgPerKg) * humid.dryAirMassKgPerM2)
      .toBe(frost.netWaterToAtmosphereKgPerM2)
  })
})
