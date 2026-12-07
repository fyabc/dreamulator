import { applyTransformBatch, type AsyncDryTransform, type DryCoreConfig, type DryLayerState,
  type DryTransformBatch, type DryTransformResults } from './dryCore'
import { createGravityWaves } from './gravityWaves'
import { hydrostaticColumn, SIGMA_CENTERS, SIGMA_LAYER_COUNT, SIGMA_LAYER_WIDTH } from './sigmaColumn'
import { createT21SpectralTransform, requireGridField, requireSpectrum, t21ModeIndex, T21_MODE_COUNT, T21_TRUNCATION,
  type HorizontalVector, type RealSpectrum } from './spectralTransform'
import { stockMoistHeatCapacityJPerKgK } from './stockThermodynamics'
import { filterStockSpectrum } from './stockTimeFilter'
import type { StockDissipationInputs, StockGpuDissipation } from './stockAdiabaticWebGpu'

const vaporGasConstantJPerKgK = 461.51
export const stockPlanetaryVorticityCoefficient = 1.63299310207
const components = ['real', 'imaginary'] as const

export interface StockDryState {
  readonly logSurfacePressureRatio: RealSpectrum
  readonly layers: readonly DryLayerState[]
}

export interface StockDryHistory {
  readonly current: StockDryState
  readonly previousFiltered: StockDryState
}

interface StockDryPhysics {
  readonly physicalSpanS: number
  readonly surfacePressurePa: Float64Array
  readonly specificHumidityKgPerKg?: Float64Array
  readonly diabaticRates?: readonly DryLayerState[]
  readonly filter?: boolean
  readonly dissipation?: StockGpuDissipation
}

interface GridDiabaticRate {
  readonly windMPerS2: HorizontalVector
  readonly temperatureKPerS: Float64Array
}

export const stockUndampedDegree = 15
export const stockDryDecayDays = { divergence: 0.2, vorticity: 1.1, temperatureAnomalyK: 5.6 }
export const stockUpperDragDays = [20, 100] as const
const leapfrogFilterWeight = 0.1
const stockCompressionWeights = SIGMA_CENTERS.map((_, layer) => {
  const logThickness = layer === 0 ? 0 : Math.log1p(1 / layer)
  return Float64Array.from({ length: layer + 1 }, (_, source) => source === layer ? 1 - layer * logThickness : logThickness)
})

/** Map both components of a T21 spectrum into a new array pair. */
function combine(main: RealSpectrum, map: (value: number, component: typeof components[number], mode: number) => number) {
  return { real: main.real.map((value, mode) => map(value, 'real', mode)),
    imaginary: main.imaginary.map((value, mode) => map(value, 'imaginary', mode)) }
}

/** Map every field of one dry spectral time level in the shared update order. */
function mapState(state: StockDryState, map: (spectrum: RealSpectrum, index: number) => RealSpectrum): StockDryState {
  return { logSurfacePressureRatio: map(state.logSurfacePressureRatio, 0), layers: state.layers.map((layer, index) => ({
    vorticity: map(layer.vorticity, 3 * index + 1), divergence: map(layer.divergence, 3 * index + 2),
    temperatureAnomalyK: map(layer.temperatureAnomalyK, 3 * index + 3),
  })) }
}

/** Flatten the pressure and layer spectra into the order used for tendency and filter updates. */
function fields(state: StockDryState) {
  return [state.logSurfacePressureRatio, ...state.layers.flatMap(layer => [layer.vorticity, layer.divergence, layer.temperatureAnomalyK])]
}

/** Adapt the stock log-pressure spectrum to the shared gravity-wave field layout. */
function gravityFields(state: StockDryState) {
  return { surfacePressureAnomalyPa: state.logSurfacePressureRatio, layers: state.layers }
}

/** Add each spectral tendency over the supplied spectral span in seconds. */
function addTendency(state: StockDryState, rate: StockDryState, spanS: number) {
  const increments = fields(rate)
  return mapState(state, (spectrum, index) => combine(spectrum,
    (value, component, mode) => value + spanS * increments[index][component][mode]))
}

/** Validate the layer count and coefficient arrays of a dry time level. */
function requireState(state: StockDryState) {
  if (state.layers.length !== SIGMA_LAYER_COUNT) throw new RangeError('Stock dry dynamics requires the complete sigma column')
  fields(state).forEach(requireSpectrum)
}

/** Return the fractional change from an implicit linear damping step. */
function decayIncrementFactor(ratePerS: number, spanS: number) {
  const scaledRate = spanS * ratePerS
  return -scaledRate / (1 + scaledRate)
}

/** Build the reference adiabatic predictor, column tendency projection and spectral writeback. */
export function createT21StockDryStep(config: DryCoreConfig, surfaceGeopotentialM2PerS2?: Float64Array,
  spectral?: AsyncDryTransform) {
  const { radiusM, rotationRadPerS, gasConstantJPerKgK, specificHeatJPerKgK, referencePressurePa, referenceTemperatureK } = config
  if (![referenceTemperatureK, referencePressurePa, gasConstantJPerKgK, specificHeatJPerKgK].every(value => Number.isFinite(value) && value > 0)
    || !Number.isFinite(rotationRadPerS) || rotationRadPerS <= 0 || gasConstantJPerKgK >= specificHeatJPerKgK) {
    throw new RangeError('Invalid stock dynamics constants')
  }
  const kappa = gasConstantJPerKgK / specificHeatJPerKgK
  const gasContrast = vaporGasConstantJPerKgK / gasConstantJPerKgK - 1
  const transform = createT21SpectralTransform(radiusM)
  const { grid } = transform
  const longitudeCount = grid.longitudesRad.length
  const coriolisAmplitude = stockPlanetaryVorticityCoefficient * Math.sqrt(1.5) * rotationRadPerS
  const coriolis = grid.latitudeSines.map(sine => coriolisAmplitude * sine)
  if (surfaceGeopotentialM2PerS2 && (surfaceGeopotentialM2PerS2.length !== grid.points
    || surfaceGeopotentialM2PerS2.some(value => !Number.isFinite(value)))) throw new RangeError('Invalid stock surface geopotential')
  const terrainLaplacian = surfaceGeopotentialM2PerS2 && transform.laplacian(transform.analyze(surfaceGeopotentialM2PerS2))
  const gravity = createGravityWaves(radiusM, gasConstantJPerKgK, kappa, referenceTemperatureK, 1)
  /** Allocate one zeroed scalar grid field. */
  const buffer = () => new Float64Array(grid.points)
  /** Allocate eastward and northward Gaussian-grid fields. */
  const vector = (): HorizontalVector => ({ east: buffer(), north: buffer() })
  const diffusionShape = new Float64Array(T21_MODE_COUNT)
  for (let degree = stockUndampedDegree + 1; degree <= T21_TRUNCATION; degree++) {
    const relativeDegree = (degree - stockUndampedDegree) / (T21_TRUNCATION - stockUndampedDegree)
    diffusionShape.fill(relativeDegree ** 2, t21ModeIndex(degree, 0), t21ModeIndex(degree + 1, 0))
  }
  /** Convert a decay time in planetary rotations to an inverse-second rate. */
  const referenceDecayRate = (days: number) => rotationRadPerS / (2 * Math.PI * days)
  const diffusionPeak = {
    divergence: referenceDecayRate(stockDryDecayDays.divergence),
    vorticity: referenceDecayRate(stockDryDecayDays.vorticity),
    temperatureAnomalyK: referenceDecayRate(stockDryDecayDays.temperatureAnomalyK),
  }

  /** Run requested scalar and vector transform operations in float64 on the CPU. */
  function cpuTransforms(work: DryTransformBatch): DryTransformResults {
    return {
      analyze: work.analyze?.map(args => transform.analyze(...args)) ?? [],
      synthesize: work.synthesize?.map(args => transform.synthesize(...args)) ?? [],
      gradient: work.gradient?.map(args => transform.gradient(...args)) ?? [],
      analyzeVector: work.analyzeVector?.map(args => transform.analyzeVector(...args)) ?? [],
      windFromVorticityDivergence: work.windFromVorticityDivergence?.map(args => transform.windFromVorticityDivergence(...args)) ?? [],
    }
  }
  /** Dispatch transform batches to the configured backend or the CPU reference. */
  const transforms = spectral ? (work: DryTransformBatch) => applyTransformBatch(spectral, work) : cpuTransforms

  /** Reconstruct log-pressure and recover the absolute surface pressure in pascals. */
  function surfacePressurePa(state: StockDryState) {
    return transform.synthesize(state.logSurfacePressureRatio).map(logRatio => referencePressurePa * Math.exp(logRatio))
  }

  /** Compute adiabatic spectral tendencies, source winds and sigma-interface velocity in double precision. */
  function prepareDynamics(state: StockDryState, specificHumidityKgPerKg?: Float64Array) {
    requireState(state)
    if (specificHumidityKgPerKg && (specificHumidityKgPerKg.length !== grid.points * SIGMA_LAYER_COUNT
      || specificHumidityKgPerKg.some(value => !Number.isFinite(value) || value < 0 || value >= 1))) throw new RangeError('Invalid stock dynamics humidity')
    // Reconstruct and project the adiabatic tendencies in double precision.
    // Both the dry predictor and vapor transport carry their effects into the next time level.
    const pressureGradient = transform.gradient(state.logSurfacePressureRatio)
    const layers = state.layers.map(({ vorticity, divergence, temperatureAnomalyK }) => ({
      wind: transform.windFromVorticityDivergence(vorticity, divergence),
      divergence: transform.synthesize(divergence),
      vorticity: transform.synthesize(vorticity),
      temperature: transform.synthesize(temperatureAnomalyK),
      momentumRate: vector(), heatFlux: vector(), heatSource: buffer(), potential: buffer(),
    }))
    const pressureRate = buffer()
    const virtualAnomaly = new Float64Array(SIGMA_LAYER_COUNT)
    const moistTemperatureExcess = new Float64Array(SIGMA_LAYER_COUNT)
    const compressionalAnomaly = new Float64Array(SIGMA_LAYER_COUNT)
    const geopotential = new Float64Array(SIGMA_LAYER_COUNT)
    const pressureAdvection = new Float64Array(SIGMA_LAYER_COUNT)
    const divergence = new Float64Array(SIGMA_LAYER_COUNT)
    const interfaces = new Float64Array(SIGMA_LAYER_COUNT + 1)
    const downwardSigmaVelocityPerS = layers.slice(1).map(buffer)
    for (let point = 0; point < grid.points; point++) {
      const { east: pressureEast, north: pressureNorth } = pressureGradient
      let integratedDivergence = 0
      let integratedAdvection = 0
      for (const [index, layer] of layers.entries()) {
        const advection = layer.wind.east[point] * pressureEast[point] + layer.wind.north[point] * pressureNorth[point]
        pressureAdvection[index] = advection
        divergence[index] = layer.divergence[point]
        integratedDivergence += SIGMA_LAYER_WIDTH * divergence[index]
        integratedAdvection += SIGMA_LAYER_WIDTH * advection
        interfaces[index + 1] = integratedDivergence + integratedAdvection
        const humidity = specificHumidityKgPerKg?.[index * grid.points + point] ?? 0
        const temperature = referenceTemperatureK + layer.temperature[point]
        if (!(temperature > 0 && Number.isFinite(temperature))) throw new RangeError('Invalid stock layer temperature')
        const virtualTemperature = temperature * (1 + gasContrast * humidity)
        virtualAnomaly[index] = virtualTemperature - referenceTemperatureK
        compressionalAnomaly[index] = virtualTemperature
          / (stockMoistHeatCapacityJPerKgK(specificHeatJPerKgK, humidity) / specificHeatJPerKgK) - referenceTemperatureK
        moistTemperatureExcess[index] = virtualAnomaly[index] - layer.temperature[point]
      }
      hydrostaticColumn(moistTemperatureExcess, gasConstantJPerKgK, geopotential)
      pressureRate[point] = -integratedAdvection
      const integratedColumn = integratedDivergence + integratedAdvection
      downwardSigmaVelocityPerS.forEach((field, index) => {
        const boundary = index + 1
        interfaces[boundary] = boundary * SIGMA_LAYER_WIDTH * integratedColumn - interfaces[boundary]
        field[point] = interfaces[boundary]
      })
      const planetVorticity = coriolis[Math.floor(point / longitudeCount)]
      for (const [index, layer] of layers.entries()) {
        const east = layer.wind.east[point]
        const north = layer.wind.north[point]
        const absoluteVorticity = layer.vorticity[point] + planetVorticity
        let advectionWork = 0
        let totalWork = 0
        stockCompressionWeights[index].forEach((weight, source) => {
          advectionWork += weight * pressureAdvection[source]
          totalWork += weight * (pressureAdvection[source] + divergence[source])
        })
        const advection = pressureAdvection[index]
        layer.potential[point] = geopotential[index] + (east ** 2 + north ** 2) / 2
        layer.momentumRate.east[point] = absoluteVorticity * north - gasConstantJPerKgK * virtualAnomaly[index] * pressureEast[point]
        layer.momentumRate.north[point] = -absoluteVorticity * east - gasConstantJPerKgK * virtualAnomaly[index] * pressureNorth[point]
        layer.heatFlux.east[point] = east * layer.temperature[point]
        layer.heatFlux.north[point] = north * layer.temperature[point]
        layer.heatSource[point] = layer.temperature[point] * divergence[index]
          + kappa * compressionalAnomaly[index] * (advection - totalWork) + (kappa * referenceTemperatureK) * (advection - advectionWork)
      }
      for (let upper = 0; upper < layers.length - 1; upper++) {
        const above = layers[upper]
        const below = layers[upper + 1]
        const weight = interfaces[upper + 1] / (2 * SIGMA_LAYER_WIDTH)
        const east = weight * (below.wind.east[point] - above.wind.east[point])
        const north = weight * (below.wind.north[point] - above.wind.north[point])
        const heat = weight * (below.temperature[point] - above.temperature[point])
        for (const layer of [above, below]) {
          layer.momentumRate.east[point] -= east
          layer.momentumRate.north[point] -= north
          layer.heatSource[point] -= heat
        }
      }
    }
    const tendency = {
      logSurfacePressureRatio: transform.analyze(pressureRate),
      layers: layers.map(({ potential, momentumRate, heatSource, heatFlux }) => {
        const { divergence, vorticity } = transform.analyzeVector(momentumRate)
        const laplacian = transform.laplacian(transform.analyze(potential))
        const heatDivergence = transform.analyzeVector(heatFlux).divergence
        return {
          vorticity,
          divergence: combine(divergence, (value, component, mode) => {
            const rate = value - laplacian[component][mode]
            return terrainLaplacian ? rate - terrainLaplacian[component][mode] : rate
          }),
          temperatureAnomalyK: combine(transform.analyze(heatSource),
            (value, component, mode) => value - heatDivergence[component][mode]),
        }
      }),
    }
    return { tendency, windsMPerS: layers.map(layer => layer.wind), downwardSigmaVelocityPerS }
  }

  /** Return just the explicit adiabatic tendency for a stock state. */
  async function explicitTendency(state: StockDryState, specificHumidityKgPerKg?: Float64Array) {
    return prepareDynamics(state, specificHumidityKgPerKg).tendency
  }

  /** Advance from the previous filtered level with the explicit tendency and the implicit gravity-wave contribution. */
  function predict(history: StockDryHistory, explicit: StockDryState, spanS: number) {
    if (!Number.isFinite(spanS) || spanS <= 0) throw new RangeError('Invalid stock dry leapfrog span')
    requireState(history.current)
    requireState(history.previousFiltered)
    requireState(explicit)
    const midpointInput = addTendency(history.previousFiltered, explicit, spanS / 2)
    const next = addTendency(midpointInput, explicit, spanS / 2)
    gravity.advance(gravityFields(midpointInput), gravityFields(next), spanS)
    next.logSurfacePressureRatio.real[0] = 0
    return { history, next, spanS }
  }

  /** Reconstruct the adiabatic forecast fields used by the column physics. */
  async function readPhysicsGrid({ next }: ReturnType<typeof predict>) {
    const physical = await transforms({
      windFromVorticityDivergence: next.layers.map(({ vorticity, divergence }) => [vorticity, divergence]),
    })
    return {
      surfacePressurePa: surfacePressurePa(next),
      layers: next.layers.map(({ temperatureAnomalyK }, level) => ({
        sigma: SIGMA_CENTERS[level],
        // Keep the temperature seen by the wet physics in double precision near saturation.
        temperatureK: transform.synthesize(temperatureAnomalyK).map(anomaly => referenceTemperatureK + anomaly),
        windMPerS: physical.windFromVorticityDivergence[level],
      })),
    }
  }

  /** Project column temperature and momentum tendencies back to spectra in double precision. */
  async function projectDiabaticRates(rates: readonly GridDiabaticRate[]): Promise<DryLayerState[]> {
    if (rates.length !== SIGMA_LAYER_COUNT) throw new RangeError('Expected diabatic tendency for every sigma layer')
    const projected = cpuTransforms({
      analyze: rates.map(({ temperatureKPerS }) => [temperatureKPerS]),
      analyzeVector: rates.map(({ windMPerS2 }) => [windMPerS2]),
    })
    return rates.map((_, level) => ({ ...projected.analyzeVector[level], temperatureAnomalyK: projected.analyze[level] }))
  }

  /** Convert reference reconstructed wind losses to heating on the original path. */
  const referenceDissipation: StockGpuDissipation = async ({ winds: spectra, pressure, humidity, physicalSpanS }: StockDissipationInputs) => {
    const { windFromVorticityDivergence: winds } = await transforms({
      windFromVorticityDivergence: spectra.map(([vorticity, divergence]) => [vorticity, divergence]),
    })
    const heatRates = Array.from({ length: SIGMA_LAYER_COUNT }, (_, level) => {
      const [before, drag, diffusion] = winds.slice(3 * level, 3 * level + 3)
      /** Compute the specific kinetic energy lost per second directly from a wind increment. */
      const kineticLossPerS = (change: HorizontalVector, point: number) => -(
        change.east[point] * (2 * before.east[point] + change.east[point])
        + change.north[point] * (2 * before.north[point] + change.north[point])) / (2 * physicalSpanS)
      /** Evaluate the layer's moist heat capacity for its dissipative warming. */
      const heatCapacity = (point: number) => stockMoistHeatCapacityJPerKgK(specificHeatJPerKgK, humidity?.[level * grid.points + point] ?? 0)
      const dragHeating = pressure.map((_, point) => kineticLossPerS(drag, point) / heatCapacity(point))
      const meanPressureWeightedLoss = transform.areaMean(pressure.map((value, point) => value * kineticLossPerS(diffusion, point)))
      const diffusionHeating = pressure.map((value, point) => meanPressureWeightedLoss / (value * heatCapacity(point)))
      return { dragHeating, diffusionHeating }
    })
    const { analyze: heating } = await transforms({ analyze: heatRates.flatMap(({ dragHeating, diffusionHeating }): [Float64Array][] =>
      [[dragHeating], [diffusionHeating]]) })
    return heatRates.map((_, level) => ({ dragKPerS: heating[2 * level], diffusionKPerS: heating[2 * level + 1] }))
  }

  /** Apply column tendencies, spectral damping and dissipative heating, then update the leapfrog filter. */
  async function finish(prediction: ReturnType<typeof predict>, physics: StockDryPhysics) {
    const { history, next, spanS } = prediction
    const { physicalSpanS, surfacePressurePa: pressure, specificHumidityKgPerKg: humidity, diabaticRates } = physics
    requireGridField(pressure)
    if (!(Number.isFinite(physicalSpanS) && physicalSpanS > 0) || pressure.some(value => !Number.isFinite(value) || value <= 0)
      || (humidity && (humidity.length !== grid.points * SIGMA_LAYER_COUNT
        || humidity.some(value => !Number.isFinite(value) || value < 0 || value >= 1)))
      || (diabaticRates && diabaticRates.length !== SIGMA_LAYER_COUNT)) throw new RangeError('Invalid stock dry physics input')
    const afterPhysics = next.layers.map((layer, index) => {
      /** Apply one column-physics tendency to the corresponding predicted spectral field. */
      const apply = (name: keyof DryLayerState) => {
        const rate = diabaticRates?.[index][name]
        if (!rate) return layer[name]
        requireSpectrum(rate)
        return combine(layer[name], (value, component, mode) => value + spanS * rate[component][mode])
      }
      return { vorticity: apply('vorticity'), divergence: apply('divergence'), temperatureAnomalyK: apply('temperatureAnomalyK') }
    })
    /** Calculate the spectral change from the degree-dependent implicit diffusion. */
    const diffusionIncrement = (field: RealSpectrum, name: keyof DryLayerState) => combine(field, (value, _, mode) =>
      value * decayIncrementFactor(diffusionPeak[name] * diffusionShape[mode], spanS))
    const increments = afterPhysics.map(({ vorticity, divergence }, level) => {
      const drag = level < stockUpperDragDays.length ? decayIncrementFactor(referenceDecayRate(stockUpperDragDays[level]), spanS) : 0
      return {
        drag: { vorticity: combine(vorticity, value => value * drag), divergence: combine(divergence, value => value * drag) },
        diffusion: { vorticity: diffusionIncrement(vorticity, 'vorticity'), divergence: diffusionIncrement(divergence, 'divergence') },
      }
    })
    const winds = afterPhysics.flatMap((layer, level) =>
      [layer, increments[level].drag, increments[level].diffusion].map(({ vorticity, divergence }): [RealSpectrum, RealSpectrum] =>
        [vorticity, divergence]))
    const dissipationHeating = await (physics.dissipation ?? referenceDissipation)({ winds, pressure, humidity, physicalSpanS })
    const current = { logSurfacePressureRatio: next.logSurfacePressureRatio, layers: afterPhysics.map((layer, level) => {
      /** Add the separate drag and diffusion increments to a predicted momentum spectrum. */
      const momentum = (name: 'vorticity' | 'divergence') => combine(layer[name], (value, component, mode) =>
        value + increments[level].drag[name][component][mode] + increments[level].diffusion[name][component][mode])
      const cooling = diffusionIncrement(layer.temperatureAnomalyK, 'temperatureAnomalyK')
      const { dragKPerS, diffusionKPerS } = dissipationHeating[level]
      return { vorticity: momentum('vorticity'), divergence: momentum('divergence'),
        temperatureAnomalyK: combine(layer.temperatureAnomalyK, (value, component, mode) =>
          value + cooling[component][mode] + spanS * (dragKPerS[component][mode] + diffusionKPerS[component][mode])) }
    }) }
    const previous = fields(history.previousFiltered)
    const advanced = fields(current)
    const previousFiltered = physics.filter === false ? history.previousFiltered : mapState(history.current,
      (spectrum, index) => filterStockSpectrum(spectrum, previous[index], advanced[index], leapfrogFilterWeight))
    return { current, previousFiltered, dissipationHeating }
  }

  return { transform, surfacePressurePa, prepareDynamics, explicitTendency, predict, readPhysicsGrid,
    projectDiabaticRates, referenceDissipation, finish }
}
