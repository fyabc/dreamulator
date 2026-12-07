import { stockCoupledStepClock, type StockCoupledClock } from './stockCoupledClock'
import type { createStockCoupledStep, StockCoupledState } from './stockCoupledStep'
import { createStockAtmosphereEnergyBudget } from './stockAtmosphereEnergy'
import type { DryCoreConfig } from './dryCore'
import { SIGMA_CENTERS, SIGMA_LAYER_WIDTH } from './sigmaColumn'
import { T21_MODE_COUNT, type RealSpectrum, type createT21SpectralTransform } from './spectralTransform'
import type { createStockSeaLevelPressure } from './stockSeaLevelPressure'

type StepResult = Awaited<ReturnType<ReturnType<typeof createStockCoupledStep>['advance']>>
type Diagnostics = Pick<ReturnType<typeof createT21SpectralTransform>, 'grid' | 'areaMean'>
  & { readonly readEnergy: Parameters<typeof createStockAtmosphereEnergyBudget>[0]
    readonly readSeaLevelPressure: ReturnType<typeof createStockSeaLevelPressure>
    readonly parameters: Pick<DryCoreConfig, 'gravityMPerS2'> }

export const stockReportDayS = 86_400
const oceanSnapshotStride = 32

/** Accumulate one complete stock model day and its atmospheric and surface diagnostics. */
export function createStockDay(diagnostics: Diagnostics, clock: StockCoupledClock, day: number,
  energyMode?: 'window') {
  const { grid, areaMean, readEnergy, readSeaLevelPressure, parameters } = diagnostics
  const { nominalStepS } = clock
  if (!Number.isSafeInteger(day) || day < 1 || stockReportDayS % nominalStepS !== 0 || nominalStepS >= stockReportDayS) {
    throw new RangeError('Stock daily reports require complete fixed-length windows')
  }
  const fromElapsedS = (day - 1) * stockReportDayS
  const untilElapsedS = day * stockReportDayS
  const firstStockStep = stockCoupledStepClock(clock, fromElapsedS).nextStep
  const untilStockStep = stockCoupledStepClock(clock, untilElapsedS).nextStep
  const energy = createStockAtmosphereEnergyBudget(readEnergy, nominalStepS, energyMode)
  const circulation = SIGMA_CENTERS.map(() => ({ temperatureK: new Float64Array(grid.latitudesRad.length),
    eastWindMPerS: new Float64Array(grid.latitudesRad.length) }))
  const circulationWindow = { fromElapsedS, untilElapsedS: untilElapsedS - nominalStepS,
    firstStockStep, untilStockStep: untilStockStep - 1 }
  const circulationWeight = nominalStepS / (stockReportDayS - nominalStepS)
  /** Allocate the spectral accumulators used by the native low-I/O daily archive. */
  const spectrum = (): RealSpectrum => ({ real: new Float64Array(T21_MODE_COUNT), imaginary: new Float64Array(T21_MODE_COUNT) })
  const logPressureMean = spectrum()
  const bottomTemperatureMean = spectrum()
  /** Add one published time level to the day's mean spectrum. */
  function addSpectrum(target: RealSpectrum, source: RealSpectrum) {
    for (let mode = 0; mode < T21_MODE_COUNT; mode++) {
      target.real[mode] += source.real[mode] * circulationWeight
      target.imaginary[mode] += source.imaginary[mode] * circulationWeight
    }
  }
  /** Allocate one accumulator for each Gaussian latitude ring. */
  const zonalField = () => new Float64Array(grid.latitudesRad.length)
  const bins = { rainKgPerM2PerDay: zonalField(), evaporationKgPerM2PerDay: zonalField(), snowfallKgPerM2PerDay: zonalField(),
    skinTemperatureK: zonalField(), meanCloudCover: zonalField(), absorbedSolarWPerM2: zonalField(), outgoingLongwaveWPerM2: zonalField(),
    netTopRadiationWPerM2: zonalField(), netSurfaceHeatWPerM2: zonalField(), columnVaporKgPerM2: zonalField(),
    snowWaterKgPerM2: zonalField(), seaIceAreaFraction: zonalField(), seaIceThicknessM: zonalField(),
    visibleSurfaceAlbedo: zonalField(), nearInfraredSurfaceAlbedo: zonalField() }
  const rowWidth = grid.longitudesRad.length
  const stepWeight = nominalStepS / stockReportDayS
  const zonalWeight = stepWeight / rowWidth
  const zonalRateWeight = nominalStepS / rowWidth
  const airTemperature2MK = new Float64Array(grid.points)
  const precipitationKgPerM2PerDay = new Float64Array(grid.points)
  const oceanSnapshots: { elapsedS: number; mixedLayerTemperatureK: number[] }[] = []
  let elapsedS = fromElapsedS
  let finalWaterKgPerM2 = 0
  let evaporationKgPerM2 = 0
  let convectiveRainKgPerM2 = 0
  let snowfallKgPerM2 = 0
  let oceanRunoffKgPerM2 = 0
  let netSurfaceHeatWPerM2 = 0
  let signedFixerSourceKgPerM2 = 0
  let absoluteFixerSourceKgPerM2 = 0
  let maximumSpectralVaporResidualKgPerM2 = 0
  let maximumColumnWaterResidualKgPerM2 = 0
  let maximumLandWaterResidualKgPerM2 = 0
  let maximumMixedLayerHeatResidualJPerM2 = 0
  let maximumLandHeatResidualJPerM2 = 0
  let maximumIceHeatResidualJPerM2 = 0
  let maximumIceSnowResidualKgPerM2 = 0
  let glacierHeatRemovedJPerM2 = 0
  let thinIceAdditionalHeatJPerM2 = 0
  let cutoffIceHeatJPerM2 = 0
  let initialPairMeanKgPerM2 = 0
  let finalPairMeanKgPerM2 = 0
  let nominalAtmosphereWaterExchangeKgPerM2 = 0
  let spectralClockWaterAdjustmentKgPerM2 = 0
  let filterPairSourceKgPerM2 = 0
  let last: StockCoupledState | undefined

  /** Accumulate the new step's states and fluxes using the reference reporting intervals. */
  function add(before: StockCoupledState, result: StepResult) {
    const { state, air, columns, ground } = result
    if (before.elapsedS !== elapsedS || state.elapsedS !== elapsedS + nominalStepS || state.elapsedS > untilElapsedS || !ground.ocean) {
      throw new RangeError('Stock daily report requires consecutive formal steps')
    }
    const convective = areaMean(columns.precipitation.convectiveKgPerM2PerS)
    const stratiform = areaMean(columns.precipitation.stratiformKgPerM2PerS)
    const evaporation = areaMean(columns.surface.evaporationKgPerM2PerS)
    const snowfall = areaMean(columns.precipitation.snowfallKgPerM2PerS)
    const surfaceHeat = areaMean(columns.surface.netSurfaceHeatWPerM2)
    const netRadiationAtTop = areaMean(Float64Array.from(columns.radiation.columns,
      column => column.shortwave.absorbedAtTopWPerM2 - column.longwave.outgoingAtTopWPerM2))
    energy.add(before.atmosphere, state.atmosphere, result.energyHandoff, { radiativeAndSurfaceFluxWPerM2: netRadiationAtTop - surfaceHeat,
      evaporationKgPerM2PerS: evaporation, surfaceLatentHeatWPerM2: areaMean(columns.surface.latentHeatToAirWPerM2),
      snowfallKgPerM2PerS: snowfall, fixerSourceKgPerM2: air.water.fixerSourceKgPerM2 })
    if (state.elapsedS <= circulationWindow.untilElapsedS) {
      const spectral = state.atmosphere.dry.current
      addSpectrum(logPressureMean, spectral.logSurfacePressureRatio)
      addSpectrum(bottomTemperatureMean, spectral.layers[SIGMA_CENTERS.length - 1].temperatureAnomalyK)
      for (const [level, source] of readEnergy.readZonalCirculation(state.atmosphere.dry.current).entries()) {
        const target = circulation[level]
        for (const [latitude, temperatureK] of source.temperatureK.entries()) {
          target.temperatureK[latitude] += circulationWeight * temperatureK
          target.eastWindMPerS[latitude] += circulationWeight * source.eastWindMPerS[latitude]
        }
      }
    }
    const runoff = areaMean(ground.oceanRunoffKgPerM2)
    const precip = columns.precipitation.convectiveKgPerM2PerS.map((rate, point) => rate + columns.precipitation.stratiformKgPerM2PerS[point])
    const landDelta = precip.map((rain, point) => {
      const old = before.surface.land[point]
      const next = state.surface.land[point]
      const riverDelta = state.surface.riverWaterKgPerM2[point] - before.surface.riverWaterKgPerM2[point]
      return old && next ? riverDelta + (next.soilWaterKgPerM2 - old.soilWaterKgPerM2) + (next.snowWaterKgPerM2 - old.snowWaterKgPerM2)
        - clock.landStepS * (rain - columns.surface.evaporationKgPerM2PerS[point]) : riverDelta
    })
    const landResidual = areaMean(landDelta) + runoff
    const columnResidual = air.water.physicalColumnSourceKgPerM2 - 2 * nominalStepS * (evaporation - convective - stratiform)
    if (elapsedS === fromElapsedS) initialPairMeanKgPerM2 = air.water.startingPairMeanKgPerM2
    finalPairMeanKgPerM2 = air.water.endingPairMeanKgPerM2
    filterPairSourceKgPerM2 += air.water.filterPairSourceKgPerM2
    nominalAtmosphereWaterExchangeKgPerM2 += nominalStepS * (evaporation - convective - stratiform)
    spectralClockWaterAdjustmentKgPerM2 += (clock.spectralStepS - nominalStepS) * (evaporation - convective - stratiform)
    for (let point = 0; point < grid.points; point++) {
      const latitude = Math.floor(point / rowWidth)
      const radiation = columns.radiation.columns[point]
      let clear = 1
      for (const layer of state.radiationCloudHistory.layerFraction) clear *= 1 - layer[point]
      const { adiabaticGrid, specificHumidityKgPerKg } = result.energyHandoff
      const airMassPerLayer = SIGMA_LAYER_WIDTH * adiabaticGrid.surfacePressurePa[point] / parameters.gravityMPerS2
      let vapor = 0
      for (const humidity of specificHumidityKgPerKg) vapor += humidity[point] * airMassPerLayer
      const { ocean, land, exchange } = state.surface
      airTemperature2MK[point] += stepWeight * columns.surface.airTemperature2MK[point]
      precipitationKgPerM2PerDay[point] += nominalStepS * precip[point]
      bins.rainKgPerM2PerDay[latitude] += zonalRateWeight * precip[point]
      bins.evaporationKgPerM2PerDay[latitude] += zonalRateWeight * columns.surface.evaporationKgPerM2PerS[point]
      bins.snowfallKgPerM2PerDay[latitude] += zonalRateWeight * columns.precipitation.snowfallKgPerM2PerS[point]
      bins.skinTemperatureK[latitude] += zonalWeight * exchange[point].skinTemperatureK
      bins.meanCloudCover[latitude] += zonalWeight * (1 - clear)
      bins.absorbedSolarWPerM2[latitude] += zonalWeight * radiation.shortwave.absorbedAtTopWPerM2
      bins.outgoingLongwaveWPerM2[latitude] += zonalWeight * radiation.longwave.outgoingAtTopWPerM2
      bins.netTopRadiationWPerM2[latitude] += zonalWeight * (radiation.shortwave.absorbedAtTopWPerM2 - radiation.longwave.outgoingAtTopWPerM2)
      bins.netSurfaceHeatWPerM2[latitude] += zonalWeight * columns.surface.netSurfaceHeatWPerM2[point]
      bins.columnVaporKgPerM2[latitude] += zonalWeight * vapor
      bins.snowWaterKgPerM2[latitude] += zonalWeight * (land[point]?.snowWaterKgPerM2 ?? ocean.snowWaterKgPerM2[point])
      bins.seaIceAreaFraction[latitude] += zonalWeight * ocean.atmosphereIceFraction[point]
      bins.seaIceThicknessM[latitude] += zonalWeight * ocean.thicknessM[point]
      bins.visibleSurfaceAlbedo[latitude] += zonalWeight * exchange[point].albedo[0]
      bins.nearInfraredSurfaceAlbedo[latitude] += zonalWeight * exchange[point].albedo[1]
    }
    const stepBeforeCoupling = clock.startStep + before.elapsedS / nominalStepS
    if (stepBeforeCoupling % oceanSnapshotStride === 0) {
      const temperature = zonalField()
      const count = new Uint32Array(temperature.length)
      state.surface.ocean.mixedLayerTemperatureK.forEach((value, point) => {
        if (state.surface.land[point]) return
        const latitude = Math.floor(point / rowWidth)
        temperature[latitude] += value
        count[latitude]++
      })
      oceanSnapshots.push({ elapsedS: state.elapsedS, mixedLayerTemperatureK: Array.from(temperature,
        (value, latitude) => count[latitude] ? value / count[latitude] : 0) })
    }
    finalWaterKgPerM2 = air.water.endingWaterKgPerM2
    evaporationKgPerM2 += evaporation * nominalStepS
    convectiveRainKgPerM2 += convective * nominalStepS
    snowfallKgPerM2 += snowfall * nominalStepS
    oceanRunoffKgPerM2 += runoff
    netSurfaceHeatWPerM2 += surfaceHeat * stepWeight
    signedFixerSourceKgPerM2 += air.water.fixerSourceKgPerM2
    absoluteFixerSourceKgPerM2 += Math.abs(air.water.fixerSourceKgPerM2)
    maximumSpectralVaporResidualKgPerM2 = Math.max(maximumSpectralVaporResidualKgPerM2, Math.abs(air.water.residualKgPerM2))
    maximumColumnWaterResidualKgPerM2 = Math.max(maximumColumnWaterResidualKgPerM2, Math.abs(columnResidual))
    maximumLandWaterResidualKgPerM2 = Math.max(maximumLandWaterResidualKgPerM2, Math.abs(landResidual))
    maximumMixedLayerHeatResidualJPerM2 = Math.max(maximumMixedLayerHeatResidualJPerM2, ground.ocean.maximumMixedLayerHeatResidualJPerM2)
    maximumLandHeatResidualJPerM2 = Math.max(maximumLandHeatResidualJPerM2, ground.maximumLandHeatResidualJPerM2)
    maximumIceHeatResidualJPerM2 = Math.max(maximumIceHeatResidualJPerM2, ground.ocean.maximumIceHeatResidualJPerM2)
    maximumIceSnowResidualKgPerM2 = Math.max(maximumIceSnowResidualKgPerM2, ground.ocean.maximumIceSnowResidualKgPerM2)
    glacierHeatRemovedJPerM2 += areaMean(ground.glacierHeatRemovedJPerM2)
    thinIceAdditionalHeatJPerM2 += areaMean(ground.ocean.thinIceAdditionalHeatJPerM2)
    cutoffIceHeatJPerM2 += areaMean(ground.ocean.cutoffIceHeatJPerM2)
    elapsedS = state.elapsedS
    last = state
  }

  /** Finalize a full day's zonal means, budgets and end-of-day ocean state. */
  function finish() {
    if (!last || elapsedS !== untilElapsedS) throw new RangeError('Cannot report an incomplete stock day')
    const ocean = last.surface.ocean
    const seaLevelPressureHpa = readSeaLevelPressure(logPressureMean, bottomTemperatureMean)
    const finalStepCirculation = readEnergy.readZonalCirculation(last.atmosphere.dry.current)
    /** Compute an area-weighted global mean from zonal values. */
    const means = (field: Float64Array) => field.reduce((mean, value, latitude) => mean + value * grid.latitudeWeights[latitude] / 2, 0)
    const oceanMask = Float64Array.from(last.surface.land, land => Number(!land))
    const oceanFraction = areaMean(oceanMask)
    /** Average a grid field over the ocean fraction of the sphere. */
    const oceanMean = (field: Float64Array) => oceanFraction > 0 ? areaMean(field.map((value, point) => value * oceanMask[point])) / oceanFraction : null
    const atmosphereWaterResidualKgPerM2 = finalPairMeanKgPerM2 - initialPairMeanKgPerM2 - nominalAtmosphereWaterExchangeKgPerM2
      - spectralClockWaterAdjustmentKgPerM2 - filterPairSourceKgPerM2 - signedFixerSourceKgPerM2 / 2
    const budgets = { signedFixerSourceKgPerM2, absoluteFixerSourceKgPerM2, maximumSpectralVaporResidualKgPerM2,
      maximumColumnWaterResidualKgPerM2, maximumLandWaterResidualKgPerM2, maximumIceSnowResidualKgPerM2,
      maximumMixedLayerHeatResidualJPerM2, maximumLandHeatResidualJPerM2, maximumIceHeatResidualJPerM2,
      glacierHeatRemovedJPerM2, thinIceAdditionalHeatJPerM2, cutoffIceHeatJPerM2, initialPairMeanKgPerM2, finalPairMeanKgPerM2,
      nominalAtmosphereWaterExchangeKgPerM2, spectralClockWaterAdjustmentKgPerM2, filterPairSourceKgPerM2, atmosphereWaterResidualKgPerM2 }
    const climate = { rainKgPerM2: means(bins.rainKgPerM2PerDay), skinTemperatureK: means(bins.skinTemperatureK),
      meanCloudCover: means(bins.meanCloudCover), absorbedSolarWPerM2: means(bins.absorbedSolarWPerM2),
      outgoingLongwaveWPerM2: means(bins.outgoingLongwaveWPerM2) }
    const fluxes = { finalWaterKgPerM2, evaporationKgPerM2, convectiveRainKgPerM2, snowfallKgPerM2, oceanRunoffKgPerM2, netSurfaceHeatWPerM2 }
    const endOfDay = { meanSlabTemperatureK: oceanMean(ocean.mixedLayerTemperatureK), meanSeaIceThicknessM: oceanMean(ocean.thicknessM),
      meanSeaIceFraction: oceanMean(ocean.atmosphereIceFraction) }
    if ([...Object.values(budgets), ...Object.values(climate), ...Object.values(fluxes), ...Object.values(endOfDay)]
      .some(value => value !== null && !Number.isFinite(value)) || Object.values(bins).some(field => field.some(value => !Number.isFinite(value)))
      || airTemperature2MK.some(value => !(Number.isFinite(value) && value > 0))
      || seaLevelPressureHpa.some(value => !(Number.isFinite(value) && value > 0))
      || precipitationKgPerM2PerDay.some(value => !(Number.isFinite(value) && value >= 0))
      || oceanSnapshots.some(sample => sample.mixedLayerTemperatureK.some(value => !Number.isFinite(value)))
      || [...circulation, ...finalStepCirculation].some(({ temperatureK, eastWindMPerS }) =>
      temperatureK.some(value => !Number.isFinite(value)) || eastWindMPerS.some(value => !Number.isFinite(value)))) {
      throw new RangeError('Stock daily report contains nonfinite diagnostics')
    }
    return { day, window: { fromElapsedS, untilElapsedS, firstStockStep, untilStockStep }, ...climate, ...fluxes, ...budgets,
      atmosphereEnergy: energy.finish(),
      latitudeDeg: Array.from(grid.latitudesRad, latitude => latitude * 180 / Math.PI),
      surfaceClimate: { longitudeDeg: Array.from(grid.longitudesRad, longitude => longitude * 180 / Math.PI),
        airTemperature2MK: Array.from(airTemperature2MK), precipitationKgPerM2PerDay: Array.from(precipitationKgPerM2PerDay),
        seaLevelPressureHpa: Array.from(seaLevelPressureHpa) },
      zonal: Object.fromEntries(Object.entries(bins).map(([key, field]) => [key, Array.from(field)])),
      circulation: { window: circulationWindow, sigma: Array.from(SIGMA_CENTERS), temperatureK: circulation.map(level => Array.from(level.temperatureK)),
        eastWindMPerS: circulation.map(level => Array.from(level.eastWindMPerS)),
        finalStep: { temperatureK: finalStepCirculation.map(level => Array.from(level.temperatureK)),
          eastWindMPerS: finalStepCirculation.map(level => Array.from(level.eastWindMPerS)) } }, oceanSnapshots, endOfDay }
  }

  return { add, finish }
}
