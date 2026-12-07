import type { DryCoreConfig } from './dryCore'
import { SIGMA_CENTERS, SIGMA_LAYER_WIDTH } from './sigmaColumn'
import type { createT21SpectralTransform, RealSpectrum } from './spectralTransform'
import type { StockAtmosphereHistory, StockAtmospherePrediction } from './stockAtmosphereStep'
import type { StockDryState } from './stockDryStep'
import { stockMoistHeatCapacityJPerKgK, stockSublimationHeatJPerKg, stockVaporizationHeatJPerKg } from './stockThermodynamics'

type Transform = ReturnType<typeof createT21SpectralTransform>
type Step = Pick<StockAtmospherePrediction, 'adiabaticGrid' | 'specificHumidityKgPerKg' | 'clock'>

/** Build a reader for stock atmospheric energy and zonal circulation at a spectral time level. */
export function createStockAtmosphereEnergy(config: DryCoreConfig, transform: Transform, terrain?: Float64Array) {
  const { gravityMPerS2, referencePressurePa, referenceTemperatureK, specificHeatJPerKgK } = config
  const { synthesize, windFromVorticityDivergence, areaMean, grid } = transform
  const cache = new WeakMap<StockDryState, { vapor: readonly RealSpectrum[]; energy: ReturnType<typeof inventory> }>()

  /** Integrate sensible, kinetic and vapor energy and account for surface geopotential. */
  function inventory({ surfacePressurePa, layers }: Step['adiabaticGrid'], specificHumidityKgPerKg: Step['specificHumidityKgPerKg']) {
    const sensible = new Float64Array(grid.points)
    const kinetic = new Float64Array(grid.points)
    const vapor = new Float64Array(grid.points)
    for (const [level, layer] of layers.entries()) {
      for (let point = 0; point < grid.points; point++) {
        const humidity = specificHumidityKgPerKg[level][point]
        sensible[point] += stockMoistHeatCapacityJPerKgK(specificHeatJPerKgK, humidity) * layer.temperatureK[point]
        kinetic[point] += 0.5 * (layer.windMPerS.east[point] ** 2 + layer.windMPerS.north[point] ** 2)
        vapor[point] += stockVaporizationHeatJPerKg * humidity
      }
    }
    /** Convert layer energy per unit mass to a global layer contribution using sigma mass. */
    const columnEnergy = (sum: Float64Array) => areaMean(sum.map((value, point) =>
      value * surfacePressurePa[point] * SIGMA_LAYER_WIDTH / gravityMPerS2))
    const sensibleEnthalpyJPerM2 = columnEnergy(sensible)
    const kineticEnergyJPerM2 = columnEnergy(kinetic)
    const vaporLatentEnergyJPerM2 = columnEnergy(vapor)
    const surfacePotentialEnergyJPerM2 = terrain === undefined ? 0 : areaMean(terrain.map((value, point) =>
      value * surfacePressurePa[point] / gravityMPerS2))
    return { sensibleEnthalpyJPerM2, kineticEnergyJPerM2, vaporLatentEnergyJPerM2, surfacePotentialEnergyJPerM2,
      totalJPerM2: sensibleEnthalpyJPerM2 + kineticEnergyJPerM2 + vaporLatentEnergyJPerM2 + surfacePotentialEnergyJPerM2 }
  }

  /** Reconstruct and cache the grid fields and energy for a paired dry and vapor state. */
  function readSnapshot(dry: StockDryState, vapor: readonly RealSpectrum[]) {
    const cached = cache.get(dry)
    if (cached?.vapor === vapor) return cached
    const surfacePressurePa = synthesize(dry.logSurfacePressureRatio).map(logRatio => referencePressurePa * Math.exp(logRatio))
    const layers = dry.layers.map(({ temperatureAnomalyK, vorticity, divergence }, level) => ({
      sigma: SIGMA_CENTERS[level],
      temperatureK: synthesize(temperatureAnomalyK).map(anomaly => referenceTemperatureK + anomaly),
      windMPerS: windFromVorticityDivergence(vorticity, divergence),
    }))
    const specificHumidityKgPerKg = vapor.map(spectrum => synthesize(spectrum).map((weighted, point) =>
      weighted * referencePressurePa / surfacePressurePa[point]))
    const snapshot = { vapor, energy: inventory({ surfacePressurePa, layers }, specificHumidityKgPerKg) }
    cache.set(dry, snapshot)
    return snapshot
  }

  /** Diagnose latitude profiles of reconstructed temperature and eastward wind. */
  function readZonalCirculation(dry: StockDryState) {
    return dry.layers.map(({ temperatureAnomalyK, vorticity }) => {
      const { values, eastWindMPerS } = transform.zonalScalarAndWind(temperatureAnomalyK, vorticity)
      return { temperatureK: values.map(anomaly => referenceTemperatureK + anomaly), eastWindMPerS }
    })
  }

  return {
    /** Return the total and component energies for the supplied spectral time level. */
    readState: (dry: StockDryState, vapor: readonly RealSpectrum[]) => readSnapshot(dry, vapor).energy, inventory,
    readZonalCirculation }
}

type EnergyReader = ReturnType<typeof createStockAtmosphereEnergy>
interface AtmosphericBoundary {
  readonly radiativeAndSurfaceFluxWPerM2: number
  readonly evaporationKgPerM2PerS: number
  readonly surfaceLatentHeatWPerM2: number
  readonly snowfallKgPerM2PerS: number
  readonly fixerSourceKgPerM2: number
}

/** Aggregate the energy terms for the paired time levels over a reporting window. */
export function createStockAtmosphereEnergyBudget(reader: EnergyReader, nominalStepS: number, mode: 'detailed' | 'window' = 'detailed') {
  let first: StockAtmosphereHistory | undefined
  let last: StockAtmosphereHistory | undefined
  let initialPairMeanJPerM2: number | undefined
  let finalPairMeanJPerM2 = 0
  let adiabaticAndHumidityRepairJPerM2 = 0
  let diabaticAndDissipationJPerM2 = 0
  let timeFilterJPerM2 = 0
  let radiativeAndSurfaceFluxJPerM2 = 0
  let snowfallPhaseExportJPerM2 = 0
  let surfaceSublimationPhaseAdjustmentJPerM2 = 0
  let spectralClockAdjustmentJPerM2 = 0
  let humidityRepairLatentJPerM2 = 0

  /** Track the energy change and boundary sources of one coupled integration step. */
  function add(before: StockAtmosphereHistory, after: StockAtmosphereHistory, prediction: Step, boundary: AtmosphericBoundary) {
    if (mode === 'detailed') {
      const starting = reader.readState(before.dry.previousFiltered, before.vapor.previousFiltered).totalJPerM2
      const central = reader.readState(before.dry.current, before.vapor.current).totalJPerM2
      const predicted = reader.inventory(prediction.adiabaticGrid, prediction.specificHumidityKgPerKg).totalJPerM2
      const advanced = reader.readState(after.dry.current, after.vapor.current).totalJPerM2
      const filtered = reader.readState(after.dry.previousFiltered, after.vapor.previousFiltered).totalJPerM2
      initialPairMeanJPerM2 ??= (starting + central) / 2
      finalPairMeanJPerM2 = (advanced + filtered) / 2
      adiabaticAndHumidityRepairJPerM2 += (predicted - starting) / 2
      diabaticAndDissipationJPerM2 += (advanced - predicted) / 2
      timeFilterJPerM2 += (filtered - central) / 2
    } else {
      first ??= before
      last = after
    }
    const snowfallPhaseFlux = boundary.snowfallKgPerM2PerS * (stockSublimationHeatJPerKg - stockVaporizationHeatJPerKg)
    const sublimationPhaseFlux = stockVaporizationHeatJPerKg * boundary.evaporationKgPerM2PerS - boundary.surfaceLatentHeatWPerM2
    radiativeAndSurfaceFluxJPerM2 += nominalStepS * boundary.radiativeAndSurfaceFluxWPerM2
    snowfallPhaseExportJPerM2 += nominalStepS * snowfallPhaseFlux
    surfaceSublimationPhaseAdjustmentJPerM2 += nominalStepS * sublimationPhaseFlux
    spectralClockAdjustmentJPerM2 += (prediction.clock.spectralSpanS / 2 - nominalStepS)
      * (boundary.radiativeAndSurfaceFluxWPerM2 + snowfallPhaseFlux + sublimationPhaseFlux)
    humidityRepairLatentJPerM2 += boundary.fixerSourceKgPerM2 * stockVaporizationHeatJPerKg / 2
  }

  /** Reconstruct the mean energy of the two time levels at one end of the window. */
  function pairMean(state: StockAtmosphereHistory) {
    return (reader.readState(state.dry.previousFiltered, state.vapor.previousFiltered).totalJPerM2
      + reader.readState(state.dry.current, state.vapor.current).totalJPerM2) / 2
  }

  /** Return the accumulated atmospheric energy balance for a nonempty window. */
  function finish() {
    if (first && last) {
      initialPairMeanJPerM2 = pairMean(first)
      finalPairMeanJPerM2 = pairMean(last)
    }
    if (initialPairMeanJPerM2 === undefined) throw new RangeError('Cannot report an empty stock atmospheric energy budget')
    const changeJPerM2 = finalPairMeanJPerM2 - initialPairMeanJPerM2
    const externalInputJPerM2 = radiativeAndSurfaceFluxJPerM2 + snowfallPhaseExportJPerM2
      + surfaceSublimationPhaseAdjustmentJPerM2 + spectralClockAdjustmentJPerM2
    const budget = { initialPairMeanJPerM2, finalPairMeanJPerM2, changeJPerM2, externalInputJPerM2,
      radiativeAndSurfaceFluxJPerM2, snowfallPhaseExportJPerM2, surfaceSublimationPhaseAdjustmentJPerM2,
      spectralClockAdjustmentJPerM2, humidityRepairLatentJPerM2 }
    const detail = mode === 'window' ? {
      changeMinusExternalAndRepairJPerM2: changeJPerM2 - externalInputJPerM2 - humidityRepairLatentJPerM2,
    } : {
      timeFilterJPerM2, adiabaticAndHumidityRepairJPerM2, diabaticAndDissipationJPerM2,
      residualJPerM2: changeJPerM2 - externalInputJPerM2 - timeFilterJPerM2 - humidityRepairLatentJPerM2,
      decompositionErrorJPerM2: changeJPerM2 - timeFilterJPerM2 - adiabaticAndHumidityRepairJPerM2 - diabaticAndDissipationJPerM2,
    }
    if (Object.values({ ...budget, ...detail }).some(value => !Number.isFinite(value))) {
      throw new RangeError('Nonfinite stock atmospheric energy budget')
    }
    return { ...budget, ...detail }
  }

  return { add, finish }
}
