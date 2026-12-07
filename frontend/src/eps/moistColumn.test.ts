import { describe, expect, it } from 'vitest'
import { adjustColumnSaturation, saturationMixingRatioKgPerKg, stockTetensSaturation, tetensSaturation } from './moistColumn'

const SPECIFIC_HEAT_J_PER_KG_K = 1004
const LATENT_HEAT_J_PER_KG = 2.5e6
const BALANCE_TOLERANCE = 1e-12

const REFERENCE_LAYER = Object.freeze({
  pressurePa: 80_000,
  temperatureK: 273.16,
  mixingRatioKgPerKg: 0.622 * 610.78 / (80_000 - 610.78),
  dryAirMassKgPerM2: 900,
})

describe('EPS wet aquaplanet: column saturation adjustment', () => {
  it('preserves the two stock saturation correction orders and the reused parcel correction', () => {
    const temperatureK = 220
    const pressurePa = 81_357.125
    const gasRatio = 287 / 461.51
    const offset = temperatureK - 35.86
    const raw = gasRatio * 610.78 * Math.exp(17.2693882 * (temperatureK - 273.16) / offset) / pressurePa
    const denominator = 1 - (1 / gasRatio - 1) * raw
    const product = stockTetensSaturation(temperatureK, pressurePa, gasRatio, 'multiply')
    const quotient = stockTetensSaturation(temperatureK, pressurePa, gasRatio, 'divide')
    expect(product.specificHumidity).toBe(raw * (1 / denominator))
    expect(quotient.specificHumidity).toBe(raw / denominator)
    expect(product.specificHumidity).not.toBe(quotient.specificHumidity)

    const precedingCorrection = 1.001
    const reused = stockTetensSaturation(temperatureK, pressurePa, gasRatio, 'divide', precedingCorrection)
    expect(reused.derivativePerK).toBe(
      17.2693882 * (273.16 - 35.86) * quotient.specificHumidity * precedingCorrection / (offset * offset),
    )
    expect(reused.correction).toBe(product.correction)
  })

  it('does not modify dry, subsaturated, or exactly saturated layers', () => {
    const layers = [
      { ...REFERENCE_LAYER, mixingRatioKgPerKg: 0 },
      { ...REFERENCE_LAYER, mixingRatioKgPerKg: REFERENCE_LAYER.mixingRatioKgPerKg * 0.8 },
      REFERENCE_LAYER,
    ]
    expect(adjustColumnSaturation(layers, SPECIFIC_HEAT_J_PER_KG_K)).toEqual({
      layers, warmingK: new Float64Array(layers.length), condensateKgPerM2: new Float64Array(layers.length),
      precipitationKgPerM2: 0, latentHeatingJPerM2: 0,
    })
  })

  it('recovers a known saturated state by solving condensation and warming together', () => {
    const warmingK = 2
    const condensedKgPerKg = SPECIFIC_HEAT_J_PER_KG_K * warmingK / LATENT_HEAT_J_PER_KG
    const initial = Object.freeze({
      ...REFERENCE_LAYER,
      temperatureK: REFERENCE_LAYER.temperatureK - warmingK,
      mixingRatioKgPerKg: REFERENCE_LAYER.mixingRatioKgPerKg + condensedKgPerKg,
    })
    const result = adjustColumnSaturation([initial], SPECIFIC_HEAT_J_PER_KG_K)
    const expectedRainKgPerM2 = condensedKgPerKg * initial.dryAirMassKgPerM2
    expect(Math.abs(result.layers[0].temperatureK - REFERENCE_LAYER.temperatureK) / warmingK).toBeLessThan(BALANCE_TOLERANCE)
    expect(Math.abs(result.layers[0].mixingRatioKgPerKg - REFERENCE_LAYER.mixingRatioKgPerKg)
      / REFERENCE_LAYER.mixingRatioKgPerKg).toBeLessThan(BALANCE_TOLERANCE)
    expect(Math.abs(result.precipitationKgPerM2 - expectedRainKgPerM2) / expectedRainKgPerM2).toBeLessThan(BALANCE_TOLERANCE)
    const unheatedSaturation = saturationMixingRatioKgPerKg(initial.temperatureK, initial.pressurePa)
    expect(result.layers[0].mixingRatioKgPerKg).toBeGreaterThan(unheatedSaturation)
    expect(adjustColumnSaturation(result.layers, SPECIFIC_HEAT_J_PER_KG_K).precipitationKgPerM2).toBe(0)
  })

  it('closes the water and heat budgets across layers with different pressures and masses', () => {
    const layers = [
      { pressurePa: 25_000, temperatureK: 235, mixingRatioKgPerKg: 0.001, dryAirMassKgPerM2: 500 },
      { ...REFERENCE_LAYER, mixingRatioKgPerKg: 0.0001 },
      { pressurePa: 95_000, temperatureK: 290, mixingRatioKgPerKg: 0.02, dryAirMassKgPerM2: 1100 },
    ]
    const result = adjustColumnSaturation(layers, SPECIFIC_HEAT_J_PER_KG_K)
    let removedWaterKgPerM2 = 0
    let addedHeatJPerM2 = 0
    for (const [index, initial] of layers.entries()) {
      const after = result.layers[index]
      expect(after.pressurePa).toBe(initial.pressurePa)
      expect(after.dryAirMassKgPerM2).toBe(initial.dryAirMassKgPerM2)
      if (index === 1) expect(after).toEqual(initial)
      else {
        const saturation = saturationMixingRatioKgPerKg(after.temperatureK, after.pressurePa)
        expect(after.temperatureK).toBeGreaterThan(initial.temperatureK)
        expect(after.mixingRatioKgPerKg).toBeGreaterThan(0)
        expect(Math.abs(after.mixingRatioKgPerKg - saturation) / saturation).toBeLessThan(BALANCE_TOLERANCE)
      }
      const removedInLayer = (initial.mixingRatioKgPerKg - after.mixingRatioKgPerKg) * initial.dryAirMassKgPerM2
      expect(result.condensateKgPerM2[index]).toBeCloseTo(removedInLayer, 12)
      removedWaterKgPerM2 += removedInLayer
      addedHeatJPerM2 += SPECIFIC_HEAT_J_PER_KG_K * (after.temperatureK - initial.temperatureK) * initial.dryAirMassKgPerM2
    }
    expect(removedWaterKgPerM2).toBeGreaterThan(0)
    expect(Math.abs(result.precipitationKgPerM2 - removedWaterKgPerM2) / removedWaterKgPerM2).toBeLessThan(BALANCE_TOLERANCE)
    expect(Math.abs(result.latentHeatingJPerM2 - addedHeatJPerM2) / addedHeatJPerM2).toBeLessThan(BALANCE_TOLERANCE)
    expect(Math.abs(addedHeatJPerM2 - LATENT_HEAT_J_PER_KG * removedWaterKgPerM2) / addedHeatJPerM2).toBeLessThan(BALANCE_TOLERANCE)
  })

  it('uses the same Tetens saturation as the cloud diagnostic in the cold upper air', () => {
    const temperatureK = 200
    const pressurePa = 15_000
    const dryToVaporGasConstantRatio = 287 / 461.5
    const { specificHumidity } = tetensSaturation(temperatureK, pressurePa, dryToVaporGasConstantRatio)
    const saturationRatio = specificHumidity / (1 - specificHumidity)
    const coldLayer = { ...REFERENCE_LAYER, temperatureK, pressurePa, mixingRatioKgPerKg: 1.3 * saturationRatio }
    expect(adjustColumnSaturation([coldLayer], SPECIFIC_HEAT_J_PER_KG_K).precipitationKgPerM2).toBe(0)
    const result = adjustColumnSaturation([coldLayer], SPECIFIC_HEAT_J_PER_KG_K, dryToVaporGasConstantRatio)
    const cooledVapor = result.layers[0]
    const finalSpecificHumidity = cooledVapor.mixingRatioKgPerKg / (1 + cooledVapor.mixingRatioKgPerKg)
    const finalSaturation = tetensSaturation(cooledVapor.temperatureK, pressurePa, dryToVaporGasConstantRatio).specificHumidity
    expect(result.precipitationKgPerM2).toBeGreaterThan(0)
    expect(finalSpecificHumidity / finalSaturation).toBeCloseTo(1, 12)
    expect(result.precipitationKgPerM2).toBeCloseTo(
      coldLayer.dryAirMassKgPerM2 * (coldLayer.mixingRatioKgPerKg - cooledVapor.mixingRatioKgPerKg), 13)
    expect(result.latentHeatingJPerM2).toBeCloseTo(result.warmingK[0] * coldLayer.dryAirMassKgPerM2 * SPECIFIC_HEAT_J_PER_KG_K, 11)
  })

  it('rejects invalid column inputs instead of silently correcting them', () => {
    expect(() => adjustColumnSaturation([REFERENCE_LAYER], 0)).toThrow(RangeError)
    for (const layer of [
      { ...REFERENCE_LAYER, pressurePa: 500 },
      { ...REFERENCE_LAYER, temperatureK: Number.NaN },
      { ...REFERENCE_LAYER, mixingRatioKgPerKg: -0.001 },
      { ...REFERENCE_LAYER, dryAirMassKgPerM2: 0 },
    ]) expect(() => adjustColumnSaturation([layer], SPECIFIC_HEAT_J_PER_KG_K)).toThrow(RangeError)
  })
})
