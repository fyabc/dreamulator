import { describe, expect, it } from 'vitest'
import { exchangeSurfaceSensibleHeat } from './surfaceSensibleHeat'

const layer = { pressurePa: 95_000, temperatureK: 285, dryAirMassKgPerM2: 1_000 }
const surface = { seaSurfaceTemperatureK: 295, windSpeedMPerS: 8 }
const gasConstant = 287.04
const specificHeat = 1_004

describe('sea surface sensible heat', () => {
  it.each([295, 275])('matches the layer energy equation for sea temperature %s K', seaSurfaceTemperatureK => {
    const durationS = 900
    const exchange = exchangeSurfaceSensibleHeat(layer, { ...surface, seaSurfaceTemperatureK }, durationS, gasConstant, specificHeat)
    const density = layer.pressurePa / (gasConstant * layer.temperatureK)
    const relaxationTimeS = layer.dryAirMassKgPerM2 / (density * 0.0044 * surface.windSpeedMPerS)
    const expectedK = seaSurfaceTemperatureK + (layer.temperatureK - seaSurfaceTemperatureK) * Math.exp(-durationS / relaxationTimeS)
    expect(Math.sign(exchange.warmingK)).toBe(Math.sign(seaSurfaceTemperatureK - layer.temperatureK))
    expect(exchange.temperatureK).toBeCloseTo(expectedK, 12)
    expect(exchange.heatToAtmosphereJPerM2).toBe(layer.dryAirMassKgPerM2 * specificHeat * (exchange.temperatureK - layer.temperatureK))
  })

  it.each([295, 275])('does not overshoot sea temperature %s K even for a very long step', seaSurfaceTemperatureK => {
    const exchange = exchangeSurfaceSensibleHeat(layer, { ...surface, seaSurfaceTemperatureK }, 1e8, gasConstant, specificHeat)
    expect(exchange.temperatureK).toBe(seaSurfaceTemperatureK)
  })

  it('keeps temperature unchanged with no wind, no contrast or no time', () => {
    const unchanged = { temperatureK: layer.temperatureK, warmingK: 0, heatToAtmosphereJPerM2: 0 }
    expect(exchangeSurfaceSensibleHeat(layer, { ...surface, windSpeedMPerS: 0 }, 900, gasConstant, specificHeat)).toEqual(unchanged)
    expect(exchangeSurfaceSensibleHeat(layer, { ...surface, seaSurfaceTemperatureK: layer.temperatureK }, 900, gasConstant, specificHeat)).toEqual(unchanged)
    expect(exchangeSurfaceSensibleHeat(layer, surface, 0, gasConstant, specificHeat)).toEqual(unchanged)
  })

  it('composes two half steps when the exchange rate is held fixed', () => {
    const full = exchangeSurfaceSensibleHeat(layer, surface, 900, gasConstant, specificHeat)
    const first = exchangeSurfaceSensibleHeat(layer, surface, 450, gasConstant, specificHeat)
    const sameDensity = { ...layer, temperatureK: first.temperatureK, pressurePa: layer.pressurePa * first.temperatureK / layer.temperatureK }
    const second = exchangeSurfaceSensibleHeat(sameDensity, surface, 450, gasConstant, specificHeat)
    expect(second.temperatureK).toBeCloseTo(full.temperatureK, 12)
  })

  it('rejects invalid thermodynamic states, wind speeds and time steps', () => {
    expect(() => exchangeSurfaceSensibleHeat({ ...layer, dryAirMassKgPerM2: 0 }, surface, 900, gasConstant, specificHeat)).toThrow(RangeError)
    expect(() => exchangeSurfaceSensibleHeat(layer, { ...surface, seaSurfaceTemperatureK: NaN }, 900, gasConstant, specificHeat)).toThrow(RangeError)
    expect(() => exchangeSurfaceSensibleHeat(layer, { ...surface, windSpeedMPerS: -1 }, 900, gasConstant, specificHeat)).toThrow(RangeError)
    expect(() => exchangeSurfaceSensibleHeat(layer, surface, Infinity, gasConstant, specificHeat)).toThrow(RangeError)
    expect(() => exchangeSurfaceSensibleHeat(layer, surface, 900, gasConstant, 0)).toThrow(RangeError)
  })
})
