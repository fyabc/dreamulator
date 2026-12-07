import type { AsyncDryTransform, createT21DryCore, DryCoreConfig } from './dryCore'
import type { AsyncVaporTransport } from './moistAquaplanet'
import type { MoistTransportState } from './moistTransport'
import { closeColumnMass, SIGMA_LAYER_COUNT, SIGMA_LAYER_WIDTH } from './sigmaColumn'
import { createT21SpectralVaporStep, type SpectralVaporState } from './spectralVaporStep'

const normalizer = Math.sqrt(4 * Math.PI)

interface SpectralVaporResume {
  readonly history: SpectralVaporState
  readonly moisture: MoistTransportState
  readonly stepS: number
}

/** Coordinate the two-time-level spectral moisture step with its host aquaplanet column physics. */
export function createCoupledSpectralVapor(core: ReturnType<typeof createT21DryCore>,
  { gravityMPerS2, referencePressurePa, rotationRadPerS }: Pick<DryCoreConfig, 'gravityMPerS2' | 'referencePressurePa' | 'rotationRadPerS'>,
  spectral?: Pick<AsyncDryTransform, 'batch'>, resume?: SpectralVaporResume, spectralStepS?: number, stockHandoffs = false) {
  if (spectralStepS !== undefined && !(Number.isFinite(spectralStepS) && spectralStepS > 0)) {
    throw new RangeError('Invalid spectral vapor dynamics time step')
  }
  const { grid, analyze, areaMean, synthesize, gradient } = core.transform
  const { points, longitudesRad, latitudeWeights } = grid
  const stepper = createT21SpectralVaporStep(core.radiusM, gravityMPerS2, referencePressurePa, rotationRadPerS, spectral)
  const massScaleKgPerM2 = referencePressurePa * SIGMA_LAYER_WIDTH / gravityMPerS2
  const rowAreaOverGravity = latitudeWeights.map(weight =>
    core.radiusM ** 2 * (2 * Math.PI / longitudesRad.length) * weight / gravityMPerS2)
  /** Build one value for each sigma layer in model order. */
  const layersOf = <Value>(make: (layer: number) => Value) => Array.from({ length: SIGMA_LAYER_COUNT }, (_, layer) => make(layer))
  /** Convert layer mixing ratios into area-mean water inventories using the dry layer mass. */
  const meanWater = ({ dryAirMassKgPerM2, mixingRatioKgPerKg }: MoistTransportState) => layersOf(layer =>
    areaMean(mixingRatioKgPerKg.subarray(layer * points, (layer + 1) * points)
      .map((ratio, point) => ratio * dryAirMassKgPerM2[layer * points + point]))).reduce((sum, value) => sum + value, 0)
  /** Reject a mismatch between the spectral and grid water inventories beyond rounding tolerance. */
  const verifyInventory = (actual: number, expected: number) => {
    const residual = Math.abs(actual - expected)
    if (!(residual <= 2e-12 * Math.max(1, Math.abs(expected)))) {
      throw new RangeError(`Coupled spectral vapor changed the water inventory by ${residual} kg/m²`)
    }
    return residual
  }
  /** Recover the global water inventory from the current zero-degree spectral coefficients. */
  const spectrumWater = (state: SpectralVaporState) => state.current.reduce((sum, layer) => sum + layer.real[0], 0) * massScaleKgPerM2 / normalizer

  let history = resume?.history
  let pending: 'running' | { prediction: Awaited<ReturnType<typeof stepper.predict>>; stepS: number } | undefined
  let last = resume?.moisture
  let stepIntervalS = resume?.stepS
  if (resume) {
    if (!Number.isFinite(resume.stepS) || resume.stepS <= 0) throw new RangeError('Invalid spectral vapor resume time step')
    verifyInventory(spectrumWater(resume.history), meanWater(resume.moisture))
  }

  /** Recover the current moisture field for dynamics and verify that it matches the completed host state. */
  function readCurrentVaporForPhysics(before: Parameters<AsyncVaporTransport>[0]) {
    if (!history) return before.moisture.mixingRatioKgPerKg
    if (pending || last !== before.moisture) throw new RangeError('Use the completed spectral state for physics humidity')
    const mass = core.readLayerMassKgPerM2(before.dry)
    const result = new Float64Array(points * SIGMA_LAYER_COUNT)
    for (const [layer, modes] of history.current.entries()) {
      const offset = layer * points
      const field = synthesize(modes)
      for (let point = 0; point < points; point++) {
        result[offset + point] = Math.max(0, field[point] * massScaleKgPerM2 / mass[offset + point])
      }
    }
    return result
  }

  /** Derive the internal sigma-interface velocities from the current winds, pressure and divergence. */
  function currentSigmaVelocity(dry: Parameters<AsyncVaporTransport>[0]['dry'], initialGrid: ReturnType<typeof core.readGrid>) {
    const pressureGradient = gradient(dry.surfacePressureAnomalyPa)
    const divergence = dry.layers.map(layer => synthesize(layer.divergence))
    const flux = new Float64Array(SIGMA_LAYER_COUNT + 1)
    const localDivergence = new Float64Array(SIGMA_LAYER_COUNT)
    const velocity = layersOf(() => new Float64Array(points)).slice(0, -1)
    for (const [point, pressurePa] of initialGrid.surfacePressurePa.entries()) {
      for (const [layer, { windMPerS: { east, north } }] of initialGrid.layers.entries()) {
        localDivergence[layer] = divergence[layer][point]
          + (east[point] * pressureGradient.east[point] + north[point] * pressureGradient.north[point]) / pressurePa
      }
      closeColumnMass(localDivergence, flux)
      for (const [layer, field] of velocity.entries()) field[point] = flux[layer + 1]
    }
    return velocity
  }

  /** Predict moisture for the upcoming column step and retain the history needed for writeback. */
  const advance: AsyncVaporTransport = async (before, dry, transfers, stepS) => {
    if (pending || (last && last !== before.moisture) || (stepIntervalS !== undefined && stepIntervalS !== stepS)) {
      throw new RangeError('Coupled spectral vapor requires one continuous fixed-step trajectory')
    }
    pending = 'running'
    const starting = history === undefined
    if (!history) {
      const current = layersOf(layer => {
        const scaled = before.moisture.mixingRatioKgPerKg.subarray(layer * points, (layer + 1) * points)
          .map((ratio, point) => ratio * before.moisture.dryAirMassKgPerM2[layer * points + point] / massScaleKgPerM2)
        const result = analyze(scaled)
        result.real[0] = normalizer * areaMean(scaled)
        return result
      })
      history = { current, previousFiltered: current }
    }
    const initialGrid = core.readGrid(before.dry)
    const dryAirMassKgPerM2 = core.readLayerMassKgPerM2(dry)
    const predictedSurfacePressurePa = dryAirMassKgPerM2.slice(0, points).map(mass => mass * gravityMPerS2 / SIGMA_LAYER_WIDTH)
    const downwardSigmaVelocityPerS = stockHandoffs ? currentSigmaVelocity(before.dry, initialGrid)
      : layersOf(layer => transfers.downKg.subarray(layer * points, (layer + 1) * points)
        .map((mass, point) => mass / (stepS * rowAreaOverGravity[Math.floor(point / longitudesRad.length)]
          * ((initialGrid.surfacePressurePa[point] + predictedSurfacePressurePa[point]) / 2)))).slice(0, -1)
    const prediction = await stepper.predict(history, {
      windsMPerS: initialGrid.layers.map(layer => layer.windMPerS), downwardSigmaVelocityPerS, predictedSurfacePressurePa,
      physicalStepS: stepS, predictorSpanS: (starting ? 1 : 2) * (spectralStepS ?? stepS), timeFilter: starting ? 0 : 0.1,
    })
    const mixingRatioKgPerKg = new Float64Array(points * SIGMA_LAYER_COUNT)
    const transportSupplyKgPerM2 = new Float64Array(mixingRatioKgPerKg.length)
    prediction.specificHumidityKgPerKg.forEach((field, layer) => mixingRatioKgPerKg.set(field, layer * points))
    prediction.transportSupplyKgPerM2!.forEach((field, layer) => transportSupplyKgPerM2.set(field, layer * points))
    const moisture = { dryAirMassKgPerM2, mixingRatioKgPerKg }
    verifyInventory(meanWater(moisture), meanWater(before.moisture))
    pending = { prediction, stepS }
    return { moisture, transportSupplyKgPerM2 }
  }

  /** Write wet-physics tendencies back to the spectral history and clear the pending step. */
  async function finish(moisture: MoistTransportState) {
    if (!pending || pending === 'running') throw new RangeError('Complete the spectral predictor before applying wet physics')
    const { prediction, stepS } = pending
    pending = 'running'
    const wetRate = prediction.specificHumidityKgPerKg.map((field, layer) => field.map((ratio, point) =>
      (moisture.mixingRatioKgPerKg[layer * points + point] - ratio) / stepS))
    const updated = await stepper.finish(prediction, wetRate)
    const waterResidualKgPerM2 = verifyInventory(spectrumWater(updated), meanWater(moisture))
    history = updated
    pending = undefined
    last = moisture
    stepIntervalS = stepS
    return waterResidualKgPerM2
  }

  /** Return the spectral moisture history that matches a completed host state. */
  function readCompletedHistory(moisture: MoistTransportState) {
    if (!history || pending || last !== moisture) throw new RangeError('Spectral vapor history must match the completed wet step')
    return history
  }

  return { advance, finish, readCompletedHistory, readCurrentVaporForPhysics }
}
