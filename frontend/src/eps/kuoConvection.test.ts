import { expect, it } from 'vitest'
import { applyKuoConvection, diagnoseKuoConvection } from './kuoConvection'
import { LATENT_HEAT_J_PER_KG, saturationMixingRatioKgPerKg, tetensSaturation,
  WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K, type MoistColumnLayer } from './moistColumn'

const specificHeatJPerKgK = 1004
const gasConstantJPerKgK = 287

/** Build the prescribed vertical test temperature and humidity profile. */
function moistColumn(): MoistColumnLayer[] {
  return [25_000, 50_000, 70_000, 85_000, 97_500].map((pressurePa, level) => {
    const temperatureK = [230, 251, 275, 285, 299][level]
    return { pressurePa, temperatureK, dryAirMassKgPerM2: 1000,
      mixingRatioKgPerKg: 0.9 * saturationMixingRatioKgPerKg(temperatureK, pressurePa) }
  })
}

/** Run the Kuo closure with a fixed test set of thermodynamic constants. */
function apply(layers: MoistColumnLayer[], supply: number[]) {
  return applyKuoConvection(layers, Float64Array.from(supply), gasConstantJPerKgK, specificHeatJPerKgK)
}

it('requires both positive net supply and a buoyant saturated parcel', () => {
  const column = moistColumn()
  expect(apply(column, [0, 0, 0, 0, 0])).toBeUndefined()
  expect(apply(column, [0, 0, 0, -0.4, 0.3])).toBeUndefined()
  expect(apply(column.map(layer => ({ ...layer, temperatureK: 299 })), [0, 0, 0, 0, 0.3])).toBeUndefined()
})

it('distinguishes insufficient cloud supply from a parcel that cannot rise', () => {
  const column = moistColumn()
  const supply = Float64Array.of(0, 0, 0, -0.4, 0.3)
  expect(diagnoseKuoConvection(column, supply, gasConstantJPerKgK, specificHeatJPerKgK).shallowSourceLayer).toBe(4)
  const stable = column.map(layer => ({ ...layer, temperatureK: 299 }))
  expect(diagnoseKuoConvection(stable, supply, gasConstantJPerKgK, specificHeatJPerKgK).shallowSourceLayer).toBeUndefined()
})

it.each([0, 0.6])('returns signed supply losses only from available vapor (excess source: %s kg/m²)', excess => {
  const column = moistColumn()
  const surfaceLayer = column[column.length - 1]
  const availableKgPerM2 = surfaceLayer.dryAirMassKgPerM2 * surfaceLayer.mixingRatioKgPerKg
  const supply = Float64Array.of(0, 0, 0, -1, availableKgPerM2 + excess)
  const baseline = applyKuoConvection(column, supply, gasConstantJPerKgK, specificHeatJPerKgK)!
  const signed = applyKuoConvection(column, supply, gasConstantJPerKgK, specificHeatJPerKgK, undefined, 'signed')!
  const adjustmentKgPerM2 = (signed.layers[3].mixingRatioKgPerKg - baseline.layers[3].mixingRatioKgPerKg) * column[3].dryAirMassKgPerM2
  expect(adjustmentKgPerM2).toBeCloseTo(1 - excess, 12)
  expect(signed.layers[4].mixingRatioKgPerKg).toBeCloseTo(0, 14)
  const vaporChangeKgPerM2 = signed.layers.reduce((sum, layer, index) => sum
    + layer.dryAirMassKgPerM2 * (layer.mixingRatioKgPerKg - column[index].mixingRatioKgPerKg), 0)
  expect(vaporChangeKgPerM2 + signed.rainfallKgPerM2).toBeCloseTo(0, 12)
  expect(signed.rainfallKgPerM2).toBe(baseline.rainfallKgPerM2)
  expect(signed.warmingK).toEqual(baseline.warmingK)
  expect(signed.topLayer).toBe(baseline.topLayer)
})

it('keeps the first buoyant cloud instead of shortening it to turn shallow mixing into rain', () => {
  const ratio = gasConstantJPerKgK / WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K
  const column = [75_000, 85_000, 95_000].map((pressurePa, index) => {
    const temperatureK = [283, 283, 292][index]
    const humidity = 0.99 * tetensSaturation(temperatureK, pressurePa, ratio).specificHumidity
    return { pressurePa, temperatureK, dryAirMassKgPerM2: 1000, mixingRatioKgPerKg: humidity / (1 - humidity) }
  })
  const surface = { temperatureK: 303, pressurePa: 100_000,
    specificHumidity: tetensSaturation(303, 100_000, ratio).specificHumidity }
  const supply = Float64Array.of(-0.3, 0, 0.2)
  expect(diagnoseKuoConvection(column, supply, gasConstantJPerKgK, specificHeatJPerKgK, surface))
    .toEqual({ shallowSourceLayer: 2 })
  expect(diagnoseKuoConvection(column, supply, gasConstantJPerKgK, specificHeatJPerKgK).convection?.topLayer).toBe(1)
  expect(applyKuoConvection(column, supply, gasConstantJPerKgK, specificHeatJPerKgK, surface)).toBeUndefined()
})

it('continues upward when the lowest source cannot lift a saturated parcel', () => {
  const column = [60_000, 75_000, 90_000].map((pressurePa, level) => {
    const temperatureK = [235, 258, 286][level]
    return { pressurePa, temperatureK, dryAirMassKgPerM2: 1000,
      mixingRatioKgPerKg: [0.5, 0.9, 0][level] * saturationMixingRatioKgPerKg(temperatureK, pressurePa) }
  })
  const elevated = apply(column, [0, 0.2, 0])
  expect(elevated?.baseLayer).toBe(0)
  expect(elevated?.rainfallKgPerM2).toBeGreaterThan(0)
  expect(apply(column, [0, 0.2, 0.3])).toEqual(elevated)
  expect(apply(column, [0, 0, 0.3])).toBeUndefined()
  expect(diagnoseKuoConvection(column, Float64Array.of(-0.3, 0.2, 0.3), gasConstantJPerKgK, specificHeatJPerKgK))
    .toEqual({ shallowSourceLayer: 1 })
  expect(diagnoseKuoConvection(column, Float64Array.of(-0.1, 0.2, 0.3), gasConstantJPerKgK, specificHeatJPerKgK))
    .toEqual({ convection: apply(column, [-0.1, 0.2, 0.3]) })
})

it('does not trigger from a model layer that first saturates after more than one layer of ascent', () => {
  const pressuresPa = [60_000, 75_000, 90_000]
  const sourceTemperatureK = 286
  /** Evaluate the undiluted dry-adiabatic parcel temperature at a target pressure. */
  const dryLiftTo = (pressurePa: number) => sourceTemperatureK * (pressurePa / pressuresPa[2]) ** (gasConstantJPerKgK / specificHeatJPerKgK)
  const humidity = 0.6 * saturationMixingRatioKgPerKg(dryLiftTo(pressuresPa[1]), pressuresPa[1])
  expect(humidity).toBeGreaterThan(saturationMixingRatioKgPerKg(dryLiftTo(pressuresPa[0]), pressuresPa[0]))
  const column = pressuresPa.map((pressurePa, level) => ({ pressurePa, temperatureK: [235, 255, sourceTemperatureK][level],
    dryAirMassKgPerM2: 1000, mixingRatioKgPerKg: level === 2 ? humidity : 0 }))
  expect(apply(column, [0, 0, 0.3])).toBeUndefined()
})

it('includes the supersaturated source in the heating only when the parcel can ascend', () => {
  const sourcePressurePa = 90_000
  const sourceTemperatureK = 290
  const sourceSaturation = tetensSaturation(sourceTemperatureK, sourcePressurePa,
    gasConstantJPerKgK / WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K).specificHumidity
  /** Create a test column on either side of the source saturation threshold. */
  const column = (humidityChange: number, upperTemperatureK: number) => {
    const specificHumidity = sourceSaturation + humidityChange
    return [80_000, sourcePressurePa, 97_500].map((pressurePa, level) => ({ pressurePa,
      temperatureK: [upperTemperatureK, sourceTemperatureK, 299][level], dryAirMassKgPerM2: 1000,
      mixingRatioKgPerKg: level === 1 ? specificHumidity / (1 - specificHumidity) : 0 }))
  }
  const supply = [0, 0.3, -0.1]
  const unsaturated = apply(column(-0.00005, 277), supply)
  expect(unsaturated?.baseLayer).toBe(0)
  expect(unsaturated?.warmingK[1]).toBe(0)
  const supersaturated = apply(column(0.00005, 277), supply)
  expect(supersaturated?.baseLayer).toBe(1)
  expect(supersaturated?.warmingK[1]).toBeGreaterThan(0)
  expect(supersaturated?.moistureSupplyKgPerM2).toBeCloseTo(0.3, 14)
  expect(apply(column(0.00005, 295), supply)).toBeUndefined()
  expect(apply(column(0.00005, 277), [0, 0, 0])).toBeUndefined()
})

it('checks the surface parcel against both the surface humidity and the lowest-layer relative humidity', () => {
  const humidities = [0.00616318008753, 0.0102571147051]
  const column = [92053.0712180989, 97950.20552835909].map((pressurePa, level) => ({ pressurePa,
    temperatureK: [287.108139049361, 292.351143703981][level], dryAirMassKgPerM2: 1000,
    mixingRatioKgPerKg: humidities[level] / (1 - humidities[level]) }))
  const supply = Float64Array.of(0, 0.3)
  const surface = { temperatureK: 302.5012531877938, pressurePa: 99613.75524088182, specificHumidity: 0.03388748204039907 }
  const dryAirHeatCapacityJPerKgK = gasConstantJPerKgK / 0.286
  expect(applyKuoConvection(column, supply, gasConstantJPerKgK, dryAirHeatCapacityJPerKgK,
    { ...surface, specificHumidity: surface.specificHumidity - 0.001 })).toBeUndefined()
  const result = applyKuoConvection(column, supply, gasConstantJPerKgK, dryAirHeatCapacityJPerKgK, surface)
  expect(result?.baseLayer).toBe(1)
  expect(result?.topLayer).toBe(0)
  expect(result?.rainfallKgPerM2).toBeGreaterThan(0)
  expect(applyKuoConvection(column, supply, gasConstantJPerKgK, dryAirHeatCapacityJPerKgK)).toBeUndefined()
  const drierColumn = [column[0], { ...column[1], mixingRatioKgPerKg: 0.009 }]
  expect(applyKuoConvection(drierColumn, supply, gasConstantJPerKgK, dryAirHeatCapacityJPerKgK, surface)).toBeUndefined()
})

it('does not amplify surface vapor when the lowest atmospheric layer is supersaturated', () => {
  const specificHumidity = 0.003551509121372149
  const column = [{ temperatureK: 266.3319667973992, pressurePa: 72295.76774296464,
    dryAirMassKgPerM2: 1000, mixingRatioKgPerKg: specificHumidity / (1 - specificHumidity) }]
  const supply = Float64Array.of(0.16)
  const surface = { temperatureK: 267.7874597121919, pressurePa: 73523.6120644408, specificHumidity: 0.003084343520263366 }
  expect(applyKuoConvection(column, supply, gasConstantJPerKgK, specificHeatJPerKgK, surface)).toBeUndefined()
  const wetterSurface = { ...surface, specificHumidity: 0.003484343520263366 }
  expect(applyKuoConvection(column, supply, gasConstantJPerKgK, specificHeatJPerKgK, wetterSurface)?.baseLayer).toBe(0)
})

it('removes only net supply from already transported vapor and balances rain with latent heat', () => {
  const column = moistColumn()
  const result = apply(column, [0, 0, 0, -0.1, 0.3])
  expect(result).toBeDefined()
  if (!result) return
  expect(result.baseLayer).toBe(3)
  expect(result.topLayer).toBeLessThan(result.baseLayer)
  expect(result.moistureSupplyKgPerM2).toBeCloseTo(0.2, 14)
  expect(result.retainedVaporKgPerM2).toBeGreaterThan(0)
  expect(result.rainfallKgPerM2).toBeGreaterThan(0)
  expect(result.rainfallKgPerM2 + result.retainedVaporKgPerM2).toBeCloseTo(0.2, 14)
  expect(result.layers[4].mixingRatioKgPerKg).toBeCloseTo(column[4].mixingRatioKgPerKg - 0.2 / column[4].dryAirMassKgPerM2, 14)
  const vaporLostKgPerM2 = result.layers.reduce((total, layer, level) => total
    + layer.dryAirMassKgPerM2 * (column[level].mixingRatioKgPerKg - layer.mixingRatioKgPerKg), 0)
  const heatAddedJPerM2 = result.layers.reduce((total, layer, level) => total
    + layer.dryAirMassKgPerM2 * specificHeatJPerKgK * (layer.temperatureK - column[level].temperatureK), 0)
  expect(vaporLostKgPerM2).toBeCloseTo(result.rainfallKgPerM2, 13)
  expect(heatAddedJPerM2).toBeCloseTo(LATENT_HEAT_J_PER_KG * result.rainfallKgPerM2, 6)
  expect(result.layers.every(layer => layer.mixingRatioKgPerKg >= 0)).toBe(true)
})

it('caps the amount it can recycle at the source layer’s vapor inventory', () => {
  const column = moistColumn()
  const result = apply(column, [0, 0, 0, 0, 100])
  expect(result).toBeDefined()
  if (!result) return
  expect(result.moistureSupplyKgPerM2).toBeCloseTo(column[4].dryAirMassKgPerM2 * column[4].mixingRatioKgPerKg, 12)
  expect(result.layers[4].mixingRatioKgPerKg).toBe(0)
})

it('averages layer relative humidities before calculating the retained fraction', () => {
  const column = moistColumn().map((layer, level) => ({ ...layer,
    mixingRatioKgPerKg: level < 2 ? layer.mixingRatioKgPerKg / 9 : layer.mixingRatioKgPerKg,
  }))
  const result = apply(column, [0, 0, 0, 0, 0.3])
  expect(result).toBeDefined()
  if (!result) return
  expect(result.topLayer).toBeLessThan(2)
  const cloud = column.slice(result.topLayer, result.baseLayer + 1)
  const cloudMass = cloud.reduce((sum, layer) => sum + layer.dryAirMassKgPerM2 * (1 + layer.mixingRatioKgPerKg), 0)
  const weightedHumidity = cloud.reduce((sum, layer) => {
    const saturated = saturationMixingRatioKgPerKg(layer.temperatureK, layer.pressurePa)
    return sum + layer.dryAirMassKgPerM2 * layer.mixingRatioKgPerKg / (saturated / (1 + saturated))
  }, 0)
  expect(result.retainedVaporKgPerM2).toBeCloseTo(0.3 * (1 - weightedHumidity / cloudMass) ** 3, 13)
})
