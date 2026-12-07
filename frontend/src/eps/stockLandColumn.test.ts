import { describe, expect, it } from 'vitest'
import { advanceStockLandColumn, stockLandExchange } from './stockLandColumn'
import { stockOceanExchange, stockSurfaceSaturation } from './stockSurfaceExchange'
import { TRIPLE_POINT_K } from './moistColumn'

const stepS = 900
const forcing = { stepS, netHeatWPerM2: 0, evaporationKgPerM2S: 0, totalPrecipitationKgPerM2S: 0, snowfallKgPerM2S: 0 }
const capacity = 500
/** Initialize every stock soil layer at the supplied temperature. */
const soilK = (value: number) => new Float64Array(5).fill(value)
const optics = { bare: [0.2, 0.18], coldSnow: [0.6, 0.5], meltingSnow: [0.35, 0.28] } as const

describe('stock land and surface exchange', () => {
  it('solves the skin against the old top soil before advancing the five soil layers', () => {
    const before = { skinTemperatureK: 300, soilTemperatureK: soilK(280), snowWaterKgPerM2: 0, soilWaterKgPerM2: 80 }
    const { column } = advanceStockLandColumn(before, { ...forcing, netHeatWPerM2: 200 }, capacity)
    const skinCapacity = 2.4e6 * 0.2
    const conductance = 2 * 1.8 / 0.4
    const expectedSkin = (skinCapacity * 300 / stepS + 200 + 280 * conductance) / (skinCapacity / stepS + conductance)
    expect(column.skinTemperatureK).toBeCloseTo(expectedSkin, 13)
    expect(column.soilTemperatureK[0]).toBeGreaterThan(280)
    expect(column.soilTemperatureK[4]).toBeLessThan(column.soilTemperatureK[0])
    const soilThicknessM = [0.4, 0.8, 1.6, 3.2, 6.4]
    const storedSoilHeat = column.soilTemperatureK.reduce((sum, value, index) => sum + (value - 280) * 2.4e6 * soilThicknessM[index], 0)
    expect(Math.abs(storedSoilHeat + skinCapacity * (column.skinTemperatureK - 300) - stepS * 200)).toBeLessThan(1e-6)
  })

  it('takes evaporation out of existing snow first and limits total evaporation by the soil inventory at exchange', () => {
    const before = { skinTemperatureK: 260, soilTemperatureK: soilK(260), snowWaterKgPerM2: 0.1, soilWaterKgPerM2: 25 }
    const result = advanceStockLandColumn(before, { ...forcing, evaporationKgPerM2S: 0.5 / stepS }, capacity)
    expect(result.column.snowWaterKgPerM2).toBe(0)
    expect(result.column.soilWaterKgPerM2).toBeCloseTo(24.6, 14)
    const snowy = stockLandExchange(before, 80_000, 287, capacity, 2, optics)
    expect(snowy.wetness).toBe(1)
    expect(snowy.availableWaterKgPerM2).toBe(before.soilWaterKgPerM2)
    expect(snowy.saturationSpecificHumidityKgPerKg).toBe(stockSurfaceSaturation(260, 80_000, 287))
    expect(stockLandExchange(result.column, 80_000, 287, capacity, 2, optics).wetness).toBeCloseTo(24.6 / 200, 14)
  })

  it('does not remove stored snow when the snowfall forcing is negative', () => {
    const before = { skinTemperatureK: 260, soilTemperatureK: soilK(260), snowWaterKgPerM2: 10, soilWaterKgPerM2: 25 }
    const result = advanceStockLandColumn(before, { ...forcing, snowfallKgPerM2S: -1 / stepS }, capacity)
    expect(result).toEqual(advanceStockLandColumn(before, forcing, capacity))
  })

  it('uses the fixed forest fraction for snow optics in both bands, but leaves bare ground unchanged', () => {
    /** Extract land albedo for the specified snow load and skin temperature. */
    const albedoAt = (skinTemperatureK: number, snowWaterKgPerM2: number) => stockLandExchange({ skinTemperatureK,
      soilTemperatureK: soilK(skinTemperatureK), snowWaterKgPerM2, soilWaterKgPerM2: 0 }, 100_000, 287, capacity, 2, optics, { forestFraction: 0.5 }).albedo
    expect(albedoAt(260, 0)).toEqual(optics.bare)
    const cold = albedoAt(260, 10)
    const warm = albedoAt(TRIPLE_POINT_K, 10)
    expect(cold[0]).toBeCloseTo(0.325, 14)
    expect(cold[1]).toBeCloseTo(0.2775, 14)
    expect(warm[0]).toBeCloseTo(0.24375, 14)
    expect(warm[1]).toBeCloseTo(0.206875, 14)
    expect(albedoAt((263.16 + TRIPLE_POINT_K) / 2, 10)[0]).toBeCloseTo((cold[0] + warm[0]) / 2, 14)
  })

  it('uses full glacier cover optics and wetness, independently of snow and forest', () => {
    const glacierOptics = { ...optics, meltingGlacier: [0.45, 0.3] } as const
    /** Evaluate the atmospheric exchange snapshot for the prepared land column. */
    const exchange = (skinTemperatureK: number, snowWaterKgPerM2: number) => stockLandExchange({ skinTemperatureK,
      soilTemperatureK: soilK(skinTemperatureK), snowWaterKgPerM2, soilWaterKgPerM2: 0 }, 100_000, 287, capacity, 2,
    glacierOptics, { forestFraction: 0.9, permanentGlacier: true })
    expect(exchange(250, 0).albedo).toEqual(optics.coldSnow)
    expect(exchange(275, 10).albedo).toEqual(glacierOptics.meltingGlacier)
    const intermediate = exchange(268.16, 0)
    expect(intermediate.albedo[0]).toBeCloseTo(0.525, 14)
    expect(intermediate.albedo[1]).toBeCloseTo(0.4, 14)
    expect(intermediate.wetness).toBe(1)
    expect(intermediate.availableWaterKgPerM2).toBe(0)
  })

  it('retains prior wetness on snow-free land with no soil water capacity', () => {
    const column = { skinTemperatureK: 280, soilTemperatureK: soilK(280), snowWaterKgPerM2: 0, soilWaterKgPerM2: 0 }
    expect(stockLandExchange(column, 100_000, 287, 0, 2, optics, { previousWetness: 1 }).wetness).toBe(1)
    expect(stockLandExchange(column, 100_000, 287, capacity, 2, optics, { previousWetness: 1 }).wetness).toBe(0)
  })

  it('re-solves the bare skin after complete melt and passes snowmelt to soil overflow', () => {
    const before = { skinTemperatureK: TRIPLE_POINT_K, soilTemperatureK: soilK(TRIPLE_POINT_K),
      snowWaterKgPerM2: 0.1, soilWaterKgPerM2: capacity }
    const result = advanceStockLandColumn(before, { ...forcing, netHeatWPerM2: 300 }, capacity)
    expect(result.column.skinTemperatureK).toBeGreaterThan(TRIPLE_POINT_K)
    expect(result.column.snowWaterKgPerM2).toBe(0)
    expect(result.meltKgPerM2).toBe(0.1)
    expect(result.runoffKgPerM2).toBeCloseTo(0.1, 13)
    expect(result.column.soilWaterKgPerM2).toBe(capacity)
    expect(Math.abs(result.heatResidualJPerM2)).toBeLessThan(1e-6)
  })

  it('closes partial melt with the heat capacity used before the snow layer changes', () => {
    const before = { skinTemperatureK: TRIPLE_POINT_K - 0.2, soilTemperatureK: soilK(TRIPLE_POINT_K),
      snowWaterKgPerM2: 30, soilWaterKgPerM2: 0 }
    const result = advanceStockLandColumn(before, { ...forcing, netHeatWPerM2: 300 }, capacity)
    expect(result.meltKgPerM2).toBeGreaterThan(0)
    expect(result.meltKgPerM2).toBeLessThan(before.snowWaterKgPerM2)
    expect(Math.abs(result.heatResidualJPerM2)).toBeLessThan(1e-6)
  })

  it('reports heat removed by the stock permanent-glacier temperature clamp', () => {
    const before = { skinTemperatureK: TRIPLE_POINT_K, soilTemperatureK: soilK(TRIPLE_POINT_K),
      snowWaterKgPerM2: 0, soilWaterKgPerM2: 0 }
    const result = advanceStockLandColumn(before, { ...forcing, netHeatWPerM2: 200 }, capacity, 1)
    expect(result.column.soilTemperatureK).toEqual(before.soilTemperatureK)
    expect(result.glacierHeatRemovedJPerM2).toBeGreaterThan(0)
    expect(Math.abs(result.heatResidualJPerM2)).toBeLessThan(1e-6)
  })

  it('uses partial ice cover for the two albedo bands and roughness without limiting evaporation by ice mass', () => {
    const constants = { gravityMPerS2: 9.81, gasConstantJPerKgK: 287 }
    const ocean = { openWater: [0.1, 0.12], iceAt273K: [0.5, 0.4], maximumIce: [0.7, 0.6] } as const
    const previousPressurePa = 90_000
    const surface = stockOceanExchange(0.25, 271, previousPressurePa, 0.1, ocean, constants)
    expect(surface.albedo[0]).toBeCloseTo(0.75 * 0.1 + 0.25 * 0.55, 14)
    expect(surface.albedo[1]).toBeCloseTo(0.75 * 0.12 + 0.25 * 0.45, 14)
    expect(surface.roughnessM).toBeCloseTo(0.75 * (0.018 * 0.1 * 287 * 271 / (9.81 * previousPressurePa)) + 0.25 * 0.001, 14)
    expect(surface.saturationSpecificHumidityKgPerKg).toBe(stockSurfaceSaturation(271, previousPressurePa, 287))
    expect(surface.availableWaterKgPerM2).toBeUndefined()
  })
})
