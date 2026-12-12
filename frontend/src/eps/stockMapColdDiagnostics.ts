import { epsMapDiagnosticPlanes, type EpsStoredMapDiagnostic } from './mapDiagnostics'
import { SIGMA_CENTERS, SIGMA_LAYER_COUNT, SIGMA_LAYER_WIDTH } from './sigmaColumn'
import { tetensSaturation } from './moistColumn'
import { stockWaterVaporGasConstantJPerKgK } from './stockThermodynamics'
import type { prepareStockComparisonRun } from './stockCoupledProbe'

type Model = Awaited<ReturnType<typeof prepareStockComparisonRun>>
type FirstStep = Awaited<ReturnType<Model['advanceCold']>>['first']

/** Seed the map with the first formal step, after the solver's short preheating steps. */
export function stockMapColdDiagnostics(model: Model, first: FirstStep, secondsPerDay: number, secondsPerStep: number) {
  const { columns: { column, precipitation, radiation, surface }, energyHandoff, ground, state } = first
  if (!('temperatureK' in column)) throw new Error('Missing atmospheric columns for the first EPS map frame')
  const { gravityMPerS2: gravity, gasConstantJPerKgK: gas } = model.parameters
  const bottom = SIGMA_LAYER_COUNT - 1
  const pressure = energyHandoff.adiabaticGrid.surfacePressurePa
  const { land, ocean, exchange } = state.surface
  const light = model.sunlight(0, secondsPerStep)
  const visible = model.radiationConstants().visibleIrradianceFraction
  const dailyScale = secondsPerDay / secondsPerStep
  const fields: Record<EpsStoredMapDiagnostic, (i: number, level: number) => number> = {
    surfacePressure: i => pressure[i] / 100,
    cloudCover: i => 100 * (1 - state.radiationCloudHistory.layerFraction.reduce((clear, level) => clear * (1 - level[i]), 1)),
    waterVapor: i => column.specificHumidityKgPerKg.reduce((total, layer) => total + layer[i], 0) * SIGMA_LAYER_WIDTH * pressure[i] / gravity,
    relativeHumidity: i => 100 * column.specificHumidityKgPerKg[bottom][i] / Math.max(1e-9, tetensSaturation(
      column.temperatureK[bottom][i], pressure[i] * SIGMA_CENTERS[bottom], gas / stockWaterVaporGasConstantJPerKgK, true).specificHumidity),
    layerTemperature: (i, level) => column.temperatureK[level][i] - 273.15,
    layerWind: (i, level) => Math.hypot(column.windMPerS[level].east[i], column.windMPerS[level].north[i]),
    layerHumidity: (i, level) => 1000 * column.specificHumidityKgPerKg[level][i],
    layerCloud: (i, level) => 100 * state.radiationCloudHistory.layerFraction[level][i],
    convectivePrecipitation: i => precipitation.convectiveKgPerM2PerS[i] * secondsPerDay,
    largeScalePrecipitation: i => precipitation.stratiformKgPerM2PerS[i] * secondsPerDay,
    evaporation: i => surface.evaporationKgPerM2PerS[i] * secondsPerDay,
    runoff: i => ground.runoffFromSoilKgPerM2[i] * dailyScale,
    soilWater: i => land[i]?.soilWaterKgPerM2 ?? 0,
    seaIce: i => ocean.atmosphereIceFraction[i] * 100,
    seaIceThickness: i => ocean.thicknessM[i],
    snowWater: i => (land[i]?.snowWaterKgPerM2 ?? 0) + ocean.snowWaterKgPerM2[i],
    snowfall: i => precipitation.snowfallKgPerM2PerS[i] * secondsPerDay,
    snowmelt: i => (ground.landSnowMeltKgPerM2[i] + (ground.ocean?.snowMeltKgPerM2[i] ?? 0)) * dailyScale,
    solarZenithCosine: i => light.zenithCosine[i],
    albedo: i => 100 * (visible * exchange[i].albedo[0] + (1 - visible) * exchange[i].albedo[1]),
    outgoingLongwave: i => radiation.columns[i].longwave.outgoingAtTopWPerM2,
    toaNet: i => radiation.columns[i].shortwave.absorbedAtTopWPerM2 - radiation.columns[i].longwave.outgoingAtTopWPerM2,
    toaSolar: i => radiation.columns[i].shortwave.absorbedAtTopWPerM2,
    toaThermal: i => -radiation.columns[i].longwave.outgoingAtTopWPerM2,
    surfaceNet: i => surface.netSurfaceHeatWPerM2[i],
    surfaceSolar: i => radiation.columns[i].shortwave.surfaceHeatingWPerM2,
    surfaceThermal: i => radiation.columns[i].longwave.surfaceHeatingWPerM2,
    sensibleHeat: i => -surface.sensibleHeatToAirWPerM2[i],
    latentHeat: i => -surface.latentHeatToAirWPerM2[i],
  }
  const points = model.grid.points
  return Float32Array.from({ length: points * epsMapDiagnosticPlanes.length }, (_, index) => {
    const { field, level } = epsMapDiagnosticPlanes[Math.floor(index / points)]
    return fields[field](index % points, level - 1)
  })
}
