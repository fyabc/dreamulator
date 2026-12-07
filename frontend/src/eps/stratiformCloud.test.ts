import { expect, it } from 'vitest'
import { WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K } from './moistColumn'
import { SIGMA_LAYER_COUNT, SIGMA_LAYER_WIDTH } from './sigmaColumn'
import { diagnoseStockCloud, diagnoseStratiformCloud } from './stratiformCloud'

const dryAirGasConstantJPerKgK = 287
const gravityMPerS2 = 9.80665
const input = {
  interfacePressurePa: new Float64Array([0, 50_000, 100_000]),
  layerTemperatureK: new Float64Array([273.16, 273.16]),
  criticalRelativeHumidity: new Float64Array([0.8, 0.8]),
  dryAirGasConstantJPerKgK, gravityMPerS2,
}

/** Set a test humidity mass fraction at the requested relative humidity. */
function massFractionAtRelativeHumidity(relativeHumidity: number, pressurePa: number) {
  const densityRatio = dryAirGasConstantJPerKgK / WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K
  return relativeHumidity * densityRatio * 610.78 / (pressurePa - (1 - densityRatio) * 610.78)
}

it('uses the rounded stock column-water factor when deciding whether a trace cloud holds liquid', () => {
  const pressurePa = 100_000
  const bottom = SIGMA_LAYER_COUNT - 1
  const convectiveLayerFlags = new Uint8Array(SIGMA_LAYER_COUNT)
  convectiveLayerFlags[bottom] = 1
  /** Run stock cloud diagnosis with the fixture's profiles and reference constants. */
  const diagnose = (precipitableWaterKgPerM2: number) => {
    const base = { temperatureK: new Float64Array(SIGMA_LAYER_COUNT).fill(270), specificHumidityKgPerKg: new Float64Array(SIGMA_LAYER_COUNT) }
    base.specificHumidityKgPerKg[bottom] = precipitableWaterKgPerM2 * gravityMPerS2 / pressurePa / SIGMA_LAYER_WIDTH
    return diagnoseStockCloud({ base, predicted: base, pressurePa, gravityMPerS2, gasConstantJPerKgK: dryAirGasConstantJPerKgK,
      criticalRelativeHumidity: new Float64Array(SIGMA_LAYER_COUNT).fill(0.8), solarDayS: 86_400,
      convectiveLayerFlags, convectivePrecipitationKgPerM2PerS: 0 })
  }
  const roundedDry = diagnose(Number.EPSILON / 4)
  const traceWater = diagnose(Number.EPSILON * 4)
  expect(roundedDry.layerCloudFraction[bottom]).toBe(0.05)
  expect(traceWater.layerCloudFraction).toEqual(roundedDry.layerCloudFraction)
  expect(roundedDry.liquidWaterMassFraction).toEqual(new Float64Array(SIGMA_LAYER_COUNT))
  expect(traceWater.liquidWaterMassFraction[bottom]).toBe(1e-9)
})

it('returns no liquid cloud in dry air or below the humidity cutoff', () => {
  for (const humidity of [0, 0.79]) {
    const cloud = diagnoseStratiformCloud({ ...input, waterVaporMassFraction: new Float64Array([
      massFractionAtRelativeHumidity(humidity, 25_000), massFractionAtRelativeHumidity(humidity, 75_000),
    ]) })
    expect(cloud.layerCloudFraction).toEqual(new Float64Array(2))
    expect(cloud.inCloudLiquidWaterPathKgPerM2).toEqual(new Float64Array(2))
  }
})

it('computes stock cloud liquid from the pre-physics column without changing the diagnosed coverage', () => {
  const cloudInput = { ...input, waterVaporMassFraction: new Float64Array([
    massFractionAtRelativeHumidity(0.9, 25_000), massFractionAtRelativeHumidity(0.95, 75_000),
  ]) }
  const stockLiquidWater = { layerTemperatureK: new Float64Array([245, 280]), waterVaporMassFraction: new Float64Array([0.001, 0.005]) }
  const cloud = diagnoseStratiformCloud({ ...cloudInput, stockLiquidWater })
  const unset = diagnoseStratiformCloud(cloudInput)
  expect(cloud.layerCloudFraction).toEqual(unset.layerCloudFraction)
  const layerMassKgPerM2 = 50_000 / gravityMPerS2
  const waterScaleM = 700 * Math.log1p(0.006 * layerMassKgPerM2)
  const lowerHalfHeightM = 0.5 * dryAirGasConstantJPerKgK * 280 / gravityMPerS2 * Math.log(2)
  const topCenterM = 2 * lowerHalfHeightM + 0.5 * dryAirGasConstantJPerKgK * 245 / gravityMPerS2 * Math.log(2)
  /** Compute the expected layer liquid water path from the reference density profile. */
  const liquidPath = (heightM: number, midPressurePa: number, temperatureK: number) => layerMassKgPerM2 * Math.max(1e-9,
    0.00021 * Math.exp(-heightM / waterScaleM) * dryAirGasConstantJPerKgK * temperatureK / midPressurePa)
  expect(cloud.inCloudLiquidWaterPathKgPerM2[0]).toBeCloseTo(liquidPath(topCenterM, 25_000, 245), 14)
  expect(cloud.inCloudLiquidWaterPathKgPerM2[1]).toBeCloseTo(liquidPath(lowerHalfHeightM, 75_000, 280), 14)
})

it('uses the humidity excess for area and the hydrostatic cloud-water profile for in-cloud thickness', () => {
  const waterVaporMassFraction = new Float64Array([
    massFractionAtRelativeHumidity(1.02, 25_000), massFractionAtRelativeHumidity(0.9, 75_000),
  ])
  const cloud = diagnoseStratiformCloud({ ...input, waterVaporMassFraction })
  expect(cloud.layerCloudFraction[0]).toBe(1)
  expect(cloud.layerCloudFraction[1]).toBeCloseTo(0.25, 12)
  const lowerHumidity = waterVaporMassFraction[1]
  const airConstant = dryAirGasConstantJPerKgK * (1 - lowerHumidity) + WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K * lowerHumidity
  const hydrostaticDepthM = airConstant * 273.16 / gravityMPerS2
  const waterScaleM = 700 * Math.log1p((waterVaporMassFraction[0] + lowerHumidity) * 50_000 / gravityMPerS2)
  const lowerPath = 0.21e-3 * Math.exp(-hydrostaticDepthM * Math.log(4 / 3) / waterScaleM) * hydrostaticDepthM * (2 / 3)
  expect(cloud.inCloudLiquidWaterPathKgPerM2[1]).toBeCloseTo(lowerPath, 12)
  expect(cloud.inCloudLiquidWaterPathKgPerM2[0]).toBeGreaterThan(0)
  expect(cloud.inCloudLiquidWaterPathKgPerM2[0]).toBeLessThan(lowerPath)
})

it('rejects impossible input rather than fabricating coverage', () => {
  const column = { ...input, waterVaporMassFraction: new Float64Array(2) }
  expect(() => diagnoseStratiformCloud({ ...column, criticalRelativeHumidity: new Float64Array([0.8, 1]) })).toThrow(RangeError)
  expect(() => diagnoseStratiformCloud({ ...column, interfacePressurePa: new Float64Array([0, 50_000, 40_000]) })).toThrow(RangeError)
})

it('adds rain-dependent cloud only between its top and base and places an anvil at a high top', () => {
  const column = { ...input, waterVaporMassFraction: new Float64Array([
    massFractionAtRelativeHumidity(0.7, 25_000), massFractionAtRelativeHumidity(0.7, 75_000),
  ]) }
  const convection = { stepS: 900, topLayer: 0, baseLayer: 0, surfaceRainfallKgPerM2: Math.exp((0.5 - 0.245) / 0.125) / 96 }
  const cloud = diagnoseStratiformCloud({ ...column, convection })
  expect(cloud.layerCloudFraction[0]).toBeCloseTo(0.9, 13)
  expect(cloud.layerCloudFraction[1]).toBe(0)
  const lowCloud = diagnoseStratiformCloud({ ...column, convection: { ...convection, topLayer: 1, baseLayer: 1 } })
  expect(lowCloud.layerCloudFraction[1]).toBeCloseTo(0.5, 13)
})

it('preserves a precipitating column area when its convective cloud spans multiple layers', () => {
  const column = { ...input, waterVaporMassFraction: new Float64Array(2) }
  const convection = { stepS: 900, topLayer: 0, baseLayer: 1, surfaceRainfallKgPerM2: Math.exp((0.3 - 0.245) / 0.125) / 96 }
  const coverage = diagnoseStratiformCloud({ ...column, convection }).layerCloudFraction
  expect(coverage[0]).toBeCloseTo(1 - Math.sqrt(0.7), 13)
  expect(coverage[1]).toBeCloseTo(coverage[0], 13)
  expect(1 - (1 - coverage[0]) * (1 - coverage[1])).toBeCloseTo(0.3, 13)
  const lightRain = diagnoseStratiformCloud({ ...column, convection: { ...convection, surfaceRainfallKgPerM2: 1e-8 } })
  expect(lightRain.layerCloudFraction[0]).toBeCloseTo(1 - Math.sqrt(0.95), 13)
  const allEvaporated = diagnoseStratiformCloud({ ...column, convection: { ...convection, surfaceRainfallKgPerM2: 0 } })
  expect(allEvaporated.layerCloudFraction).toEqual(new Float64Array([0.05, 0.05]))
  expect(diagnoseStratiformCloud(column).layerCloudFraction).toEqual(new Float64Array(2))
})

it('uses the matched solar day to convert the same rainfall rate into convective cover', () => {
  const column = { ...input, waterVaporMassFraction: new Float64Array(2) }
  const convection = { stepS: 900, topLayer: 1, baseLayer: 1, surfaceRainfallKgPerM2: 900 / 86_400 }
  const reference = diagnoseStratiformCloud({ ...column, convection }).layerCloudFraction[1]
  const rainfallDayS = 273_018.2
  const matched = diagnoseStratiformCloud({ ...column, convection: { ...convection, rainfallDayS } }).layerCloudFraction[1]
  expect(reference).toBeCloseTo(0.245, 13)
  expect(matched - reference).toBeCloseTo(0.125 * Math.log(rainfallDayS / 86_400), 13)
  expect(() => diagnoseStratiformCloud({ ...column, convection: { ...convection, rainfallDayS: 0 } })).toThrow(RangeError)
})

it('uses column cover for the anvil and excludes its area from stratiform cloud diagnosis', () => {
  const columnCover = 0.32
  const layerCover = 1 - (1 - columnCover) ** 0.25
  const anvilCover = 2 * (columnCover - 0.3)
  const occupiedCover = layerCover + anvilCover
  const convection = { stepS: 900, topLayer: 0, baseLayer: 3,
    surfaceRainfallKgPerM2: Math.exp((columnCover - 0.245) / 0.125) / 96 }
  for (const topHumidity of [0.7, 1]) {
    const { layerCloudFraction } = diagnoseStratiformCloud({ ...input,
      interfacePressurePa: new Float64Array([0, 25_000, 50_000, 75_000, 100_000]),
      layerTemperatureK: new Float64Array(4).fill(273.16), criticalRelativeHumidity: new Float64Array(4).fill(0.8),
      waterVaporMassFraction: new Float64Array([massFractionAtRelativeHumidity(topHumidity, 12_500), 0, 0, 0]),
      convection,
    })
    const residualCover = (Math.max(0, topHumidity * (1 - occupiedCover) - 0.8) / 0.2) ** 2
    expect(layerCloudFraction[0]).toBeCloseTo(occupiedCover + residualCover, 13)
    for (const cover of layerCloudFraction.slice(1)) expect(cover).toBeCloseTo(layerCover, 13)
  }
})
