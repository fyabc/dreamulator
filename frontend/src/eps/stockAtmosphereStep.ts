import type { AsyncDryTransform, DryCoreConfig } from './dryCore'
import { createT21StockDryStep, type StockDryHistory, type StockDryState } from './stockDryStep'
import { createT21SpectralVaporStep, type SpectralVaporState } from './spectralVaporStep'
import { SIGMA_LAYER_COUNT, SIGMA_LAYER_WIDTH } from './sigmaColumn'
import { stockColumnTendencies, stockVaporColumnTendencies, type StockAdvancedColumn, type StockGpuColumnWriteback } from './stockColumnStep'
import type { StockGpuAdiabaticStep, StockGpuAtmosphere, StockGpuColumnProjection } from './stockAdiabaticWebGpu'
import type { RealSpectrum } from './spectralTransform'

export interface StockAtmosphereHistory {
  readonly dry: StockDryHistory
  readonly vapor: SpectralVaporState
}

export type StockAtmospherePrediction = Awaited<ReturnType<ReturnType<typeof createT21StockAtmosphereStep>['predict']>>

interface StockStepClock {
  readonly spectralSpanS: number
  readonly physicalSpanS: number
  readonly filterHistory: boolean
}

type DryStep = ReturnType<typeof createT21StockDryStep>
type GridDiabaticRates = Parameters<DryStep['projectDiabaticRates']>[0]
type DryRateInput = { readonly dry: GridDiabaticRates } | { readonly gpuColumnWriteback: StockGpuColumnWriteback }

/** Compose the reference dry leapfrog step with pressure-weighted spectral vapor transport. */
export function createT21StockAtmosphereStep(config: DryCoreConfig, surfaceGeopotentialM2PerS2?: Float64Array, spectral?: AsyncDryTransform,
  gpu?: StockGpuAtmosphere) {
  const dry = createT21StockDryStep(config, surfaceGeopotentialM2PerS2, spectral)
  const vapor = createT21SpectralVaporStep(config.radiusM, config.gravityMPerS2, config.referencePressurePa, config.rotationRadPerS, spectral, 'stock')
  const { grid, areaMean } = dry.transform
  const referenceLayerMassKgPerM2 = config.referencePressurePa * SIGMA_LAYER_WIDTH / config.gravityMPerS2
  const spectralMeanScale = Math.sqrt(4 * Math.PI)

  /** Project initial specific humidity multiplied by the surface pressure ratio into both vapor time levels. */
  function seedVapor(surfacePressurePa: Float64Array, specificHumidityKgPerKg: readonly Float64Array[]): SpectralVaporState {
    if (surfacePressurePa.length !== grid.points || surfacePressurePa.some(value => !Number.isFinite(value) || value <= 0)
      || specificHumidityKgPerKg.length !== SIGMA_LAYER_COUNT || specificHumidityKgPerKg.some(field => field.length !== grid.points
        || field.some(value => !Number.isFinite(value) || value < 0 || value >= 1))) throw new RangeError('Invalid stock vapor initial field')
    const current = specificHumidityKgPerKg.map(field => dry.transform.analyze(field.map((value, point) =>
      value * surfacePressurePa[point] / config.referencePressurePa)))
    return { current, previousFiltered: current }
  }

  /** Reconstruct the reference double-precision fields used by dry and vapor advection. */
  async function prepareCpuAdiabatic(state: StockDryState, spectra: readonly RealSpectrum[]) {
    const { specificHumidity, signedScaledHumidity } = await vapor.readStockDynamics(state.logSurfacePressureRatio, spectra)
    const drySpecificHumidity = new Float64Array(grid.points * SIGMA_LAYER_COUNT)
    specificHumidity.forEach((field, layer) => drySpecificHumidity.set(field.map(value => Math.max(0, value)), layer * grid.points))
    return { ...dry.prepareDynamics(state, drySpecificHumidity), signedScaledHumidity, transportRates: undefined }
  }

  /** Replay the CPU dry and vapor operators for the exact spectra passed to WebGPU. */
  const replayAdiabatic: StockGpuAdiabaticStep = async (state, spectra) => {
    const fields = await prepareCpuAdiabatic(state, spectra)
    const transportRates = await vapor.transportTendency(fields.signedScaledHumidity, fields.windsMPerS, fields.downwardSigmaVelocityPerS)
    return { ...fields, transportRates }
  }

  /** Advance the adiabatic fields and vapor, then expose the input state and water supply for column physics. */
  async function predict(history: StockAtmosphereHistory, clock: StockStepClock) {
    if (gpu?.forecast) {
      const forecast = await gpu.forecast(history.dry, history.vapor, clock.spectralSpanS, clock.physicalSpanS)
      const useGpuVapor = forecast.gpuDryGrid.vapor && forecast.vaporRepair
      const vaporPrediction = useGpuVapor
        ? vapor.completeGpuForecast(history.vapor, forecast.vapor, useGpuVapor, clock.spectralSpanS, clock)
        : vapor.completeForecast(history.vapor, forecast.vapor, forecast.vaporGrid, {
          predictedSurfacePressurePa: forecast.grid.surfacePressurePa, predictorSpanS: clock.spectralSpanS,
          timeFilter: 0.1, stock: clock,
        })
      const convectiveTransportSupplyKgPerM2 = vaporPrediction.transportSupplyKgPerM2
      if (!convectiveTransportSupplyKgPerM2) throw new Error('Stock GPU vapor predictor did not provide convective supply')
      if (!useGpuVapor && forecast.vaporRepair && gpu.checkVaporRepair) {
        const gpuRepairMass = referenceLayerMassKgPerM2 * forecast.vaporRepair.repair.reduce((sum, plane) => sum + areaMean(plane), 0)
        gpu.checkVaporRepair(forecast.vaporRepair, { pressure: forecast.grid.surfacePressurePa, humidity: vaporPrediction.specificHumidityKgPerKg,
          repair: vaporPrediction.repairScaled, supply: convectiveTransportSupplyKgPerM2 },
        gpuRepairMass - vaporPrediction.repairResidualKgPerM2)
      }
      return { clock, dryPrediction: { history: history.dry, next: forecast.dry, spanS: clock.spectralSpanS },
        vaporPrediction, adiabaticGrid: forecast.grid, gpuDryGrid: forecast.gpuDryGrid,
        specificHumidityKgPerKg: vaporPrediction.specificHumidityKgPerKg,
        convectiveTransportSupplyKgPerM2 }
    }
    const fields = gpu ? await gpu.prepare(history.dry.current, history.vapor.current)
      : await prepareCpuAdiabatic(history.dry.current, history.vapor.current)
    const dryPrediction = dry.predict(history.dry, fields.tendency, clock.spectralSpanS)
    const adiabaticGrid = await dry.readPhysicsGrid(dryPrediction)
    const vaporPrediction = await vapor.predict(history.vapor, {
      windsMPerS: fields.windsMPerS, downwardSigmaVelocityPerS: fields.downwardSigmaVelocityPerS,
      predictedSurfacePressurePa: adiabaticGrid.surfacePressurePa,
      predictorSpanS: clock.spectralSpanS, timeFilter: 0.1,
      stock: { ...clock, signedScaledHumidity: fields.signedScaledHumidity, transportRates: fields.transportRates },
    })
    const convectiveTransportSupplyKgPerM2 = vaporPrediction.transportSupplyKgPerM2
    if (!convectiveTransportSupplyKgPerM2) throw new Error('Stock vapor predictor did not provide convective supply')
    return {
      clock, dryPrediction, vaporPrediction, adiabaticGrid, gpuDryGrid: undefined,
      specificHumidityKgPerKg: vaporPrediction.specificHumidityKgPerKg,
      convectiveTransportSupplyKgPerM2,
    }
  }

  /** Project the CPU reference for the dry and vapor column writeback replay. */
  const replayColumnProjection: StockGpuColumnProjection = async input => ({
    dry: await dry.projectDiabaticRates(input.dry),
    vapor: input.vaporSource.map(dry.transform.analyze),
  })

  /** Write column tendencies back to both spectral prognostics and diagnose the change in atmospheric water. */
  async function finishWithRates(prediction: Awaited<ReturnType<typeof predict>>, dryRates: DryRateInput,
    specificHumidityRatesKgPerKgPerS: readonly Float64Array[]) {
    const { clock, adiabaticGrid, dryPrediction, vaporPrediction, specificHumidityKgPerKg } = prediction
    /** Fit the host forecast fields to the layout used by dissipation heating. */
    function hostGeometry() {
      const humidity = new Float64Array(grid.points * SIGMA_LAYER_COUNT)
      specificHumidityKgPerKg.forEach((field, layer) => humidity.set(field, layer * grid.points))
      return { pressure: adiabaticGrid.surfacePressurePa, humidity }
    }
    const column = 'dry' in dryRates ? { dry: dryRates.dry, ...hostGeometry() } : dryRates
    const vaporSource = gpu && vapor.writebackSource(vaporPrediction, specificHumidityRatesKgPerKgPerS)
    /** Complete the separated reference stages used by the default path and the GPU replays. */
    async function finishSeparated() {
      if (!('dry' in column)) throw new Error('Stock GPU dry rates require fused writeback')
      const projected = gpu && vaporSource && await gpu.projectColumn({ dry: column.dry, vaporSource })
      const diabaticRates = projected ? projected.dry : await dry.projectDiabaticRates(column.dry)
      const { dissipationHeating, ...dryHistory } = await dry.finish(dryPrediction, { physicalSpanS: clock.physicalSpanS,
        filter: clock.filterHistory, surfacePressurePa: adiabaticGrid.surfacePressurePa,
        specificHumidityKgPerKg: column.humidity, diabaticRates, dissipation: gpu?.dissipation })
      const vaporResult = await vapor.finish(vaporPrediction, specificHumidityRatesKgPerKgPerS,
        projected && vaporSource ? { gridSource: vaporSource, spectra: projected.vapor } : undefined)
      return { history: { dry: dryHistory, vapor: vaporResult }, dissipationHeating }
    }
    const { history, dissipationHeating } = gpu?.finish && vaporSource ? await gpu.finish({
      history: { dry: dryPrediction.history, vapor: vaporPrediction.state }, predicted: dryPrediction.next,
      predictedVapor: vaporPrediction.predictor, ...column, vaporSource,
      physicalSpanS: clock.physicalSpanS, spectralSpanS: clock.spectralSpanS, filter: clock.filterHistory,
    }) : await finishSeparated()
    const vaporResult = history.vapor
    /** Recover the global vapor mass per unit area from the layer mean modes. */
    const inventory = (state: readonly { readonly real: Float64Array }[]) => state.reduce((sum, layer) => sum + layer.real[0], 0)
      * referenceLayerMassKgPerM2 / spectralMeanScale
    const startingWaterKgPerM2 = inventory(vaporPrediction.state.previousFiltered)
    const currentWaterKgPerM2 = inventory(vaporPrediction.state.current)
    const endingWaterKgPerM2 = inventory(vaporResult.current)
    const filteredWaterKgPerM2 = inventory(vaporResult.previousFiltered)
    const physicalRateKgPerM2PerS = specificHumidityRatesKgPerKgPerS.reduce((accumulated, layer) => accumulated + areaMean(layer.map((rate, point) =>
      rate * adiabaticGrid.surfacePressurePa[point] * SIGMA_LAYER_WIDTH / config.gravityMPerS2)), 0)
    const spectralSourceKgPerM2 = clock.spectralSpanS * physicalRateKgPerM2PerS
    const fixerSourceKgPerM2 = vaporPrediction.repairResidualKgPerM2
    return { history, dissipationHeating, water: { startingWaterKgPerM2, endingWaterKgPerM2, spectralSourceKgPerM2, fixerSourceKgPerM2,
      startingPairMeanKgPerM2: (startingWaterKgPerM2 + currentWaterKgPerM2) / 2,
      endingPairMeanKgPerM2: (endingWaterKgPerM2 + filteredWaterKgPerM2) / 2,
      filterPairSourceKgPerM2: (filteredWaterKgPerM2 - currentWaterKgPerM2) / 2,
      physicalColumnSourceKgPerM2: clock.physicalSpanS * physicalRateKgPerM2PerS,
      residualKgPerM2: endingWaterKgPerM2 - startingWaterKgPerM2 - spectralSourceKgPerM2 - fixerSourceKgPerM2 } }
  }

  /** Complete the atmospheric step with host-computed tendencies. */
  function finish(prediction: Awaited<ReturnType<typeof predict>>, dryRates: GridDiabaticRates,
    specificHumidityRatesKgPerKgPerS: readonly Float64Array[]) {
    return finishWithRates(prediction, { dry: dryRates }, specificHumidityRatesKgPerKgPerS)
  }

  /** Form dry and moist tendencies from the updated column and complete the atmospheric step. */
  function finishColumn(prediction: Awaited<ReturnType<typeof predict>>, column: StockAdvancedColumn) {
    if ('gpuColumnWriteback' in column) {
      if (!gpu?.finish) throw new Error('Stock GPU dry rates require fused writeback')
      return finishWithRates(prediction, { gpuColumnWriteback: column.gpuColumnWriteback }, stockVaporColumnTendencies(prediction, column))
    }
    const { dryRates, specificHumidityRatesKgPerKgPerS } = stockColumnTendencies(prediction, column)
    return finish(prediction, dryRates, specificHumidityRatesKgPerKgPerS)
  }

  return { seedVapor, predict, finish, finishColumn, replayAdiabatic, replayColumnProjection,
    replayDissipation: dry.referenceDissipation, retainsForecastBuffers: gpu?.forecast !== undefined }
}
