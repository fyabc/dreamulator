import { describe, expect, it } from 'vitest'
import { landSnowAlbedo, landThermalLayerCount, soilEvaporationEfficiency, stepLandColumn } from './landColumn'
import { TRIPLE_POINT_K } from './moistColumn'
import { snowFusionHeatJPerKg } from './precipitationPhase'

const noFlux = { stepS: 900, netHeatJPerM2: 0, waterToAtmosphereKgPerM2: 0, rainfallKgPerM2: 0, snowfallKgPerM2: 0 }
/** Initialize the test soil column at one temperature with the specified reservoirs. */
const uniformColumn = (temperatureK: number, soilWaterKgPerM2 = 0, snowWaterKgPerM2 = 0) =>
  ({ temperatureK: new Float64Array(landThermalLayerCount).fill(temperatureK), soilWaterKgPerM2, snowWaterKgPerM2 })

describe('conservative land column', () => {
  it.each([450, 900])('conducts from warm skin to colder soil without creating heat at %s s', stepS => {
    const initial = uniformColumn(285)
    initial.temperatureK[0] = 295
    const day = stepLandColumn(initial, 500, { ...noFlux, stepS })
    expect(day.state.temperatureK[0]).toBeLessThan(295)
    expect(day.state.temperatureK[1]).toBeGreaterThan(285)
    expect(day.state.temperatureK[5]).toBeGreaterThanOrEqual(285)
    expect(Math.abs(day.storedHeatJPerM2)).toBeLessThanOrEqual(day.heatRoundoffBoundJPerM2)
    const insulated = stepLandColumn({ ...initial, snowWaterKgPerM2: 30 }, 500, { ...noFlux, stepS })
    expect(insulated.state.temperatureK[1]).toBeLessThan(day.state.temperatureK[1])
  })

  it('exports only excess water and supports signed surface moisture exchange', () => {
    const initial = uniformColumn(278, 495)
    const result = stepLandColumn(initial, 500, { ...noFlux, rainfallKgPerM2: 12, waterToAtmosphereKgPerM2: -1 })
    expect(result.state.soilWaterKgPerM2).toBe(500)
    expect(result.runoffKgPerM2).toBe(8)
    expect(result.netWaterKgPerM2).toBe(result.storedWaterKgPerM2)
    expect(soilEvaporationEfficiency(0, 500)).toBe(0)
    expect(soilEvaporationEfficiency(62.5, 500)).toBe(0.5)
    expect(soilEvaporationEfficiency(250, 500)).toBe(1)
    expect(() => stepLandColumn(uniformColumn(280), 500, { ...noFlux, waterToAtmosphereKgPerM2: 1 })).toThrow(RangeError)
  })

  it('pays the latent heat of melt, transfers meltwater, then warms only after snow is gone', () => {
    const initial = uniformColumn(TRIPLE_POINT_K, 15, 4)
    const flux = { ...noFlux, snowfallKgPerM2: 1, netHeatJPerM2: 2 * snowFusionHeatJPerKg }
    const partiallyMelted = stepLandColumn(initial, 500, flux)
    expect(partiallyMelted.state.temperatureK[0]).toBe(TRIPLE_POINT_K)
    expect(partiallyMelted.state.snowWaterKgPerM2).toBe(3)
    expect(partiallyMelted.state.soilWaterKgPerM2).toBe(17)
    expect(partiallyMelted.storedWaterKgPerM2).toBe(1)
    expect(partiallyMelted.storedHeatJPerM2).toBe(snowFusionHeatJPerKg)
    const melted = stepLandColumn(partiallyMelted.state, 500, { ...noFlux, netHeatJPerM2: 4 * snowFusionHeatJPerKg })
    expect(melted.state.snowWaterKgPerM2).toBe(0)
    expect(melted.state.soilWaterKgPerM2).toBe(20)
    expect(melted.state.temperatureK[0]).toBeGreaterThan(TRIPLE_POINT_K)
    expect(Math.abs(melted.storedHeatJPerM2 - melted.netHeatWithSnowJPerM2)).toBeLessThan(melted.heatRoundoffBoundJPerM2)
  })

  it('draws sublimation from snow instead of soil and charges the additional fusion heat', () => {
    const initial = uniformColumn(260, 20, 2)
    const result = stepLandColumn(initial, 500, { ...noFlux, waterToAtmosphereKgPerM2: 1 })
    expect(result.state.snowWaterKgPerM2).toBe(1)
    expect(result.state.soilWaterKgPerM2).toBe(20)
    expect(result.state.temperatureK[0]).toBeLessThan(260)
    expect(Math.abs(result.storedHeatJPerM2)).toBeLessThan(result.heatRoundoffBoundJPerM2)
  })

  it('uses snow water equivalent for optics without altering the bare-ground albedo', () => {
    expect(landSnowAlbedo(0.2, 0, 260, 0.35, 0.6)).toBe(0.2)
    expect(landSnowAlbedo(0.2, 10, 250, 0.35, 0.6)).toBeCloseTo(0.4, 14)
    expect(landSnowAlbedo(0.2, 10, TRIPLE_POINT_K - 5, 0.35, 0.6)).toBeCloseTo(0.3375, 14)
    expect(landSnowAlbedo(0.2, 10, TRIPLE_POINT_K + 1, 0.35, 0.6)).toBeCloseTo(0.275, 14)
  })
})
