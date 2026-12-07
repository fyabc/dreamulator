import { createT21DryMassTransfers, type IntegratedPressureFlux } from './dryMassTransfers'
import { createGravityWaves } from './gravityWaves'
import { fourthOrderDecayPerS, heldSuarezEquilibriumK, heldSuarezRates, type HeldSuarezTemperatureProfile } from './heldSuarez'
import { WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K } from './moistColumn'
import {
  closeColumnMass, hydrostaticColumn, sigmaPressureWorkFlux,
  SIGMA_CENTERS, SIGMA_LAYER_COUNT, SIGMA_LAYER_WIDTH,
} from './sigmaColumn'
import { createT21SpectralTransform, type HorizontalVector, type RealSpectrum, T21_MODE_COUNT } from './spectralTransform'

const RK3_STAGES = [[1, 1 / 6], [1 / 4, 1 / 6], [2 / 3, 2 / 3]] as const
const DYNAMICS_VAPOR_HEAT_CAPACITY_J_PER_KG_K = 1870

export interface DryCoreConfig {
  readonly radiusM: number
  readonly gravityMPerS2: number
  readonly rotationRadPerS: number
  readonly gasConstantJPerKgK: number
  readonly specificHeatJPerKgK: number
  readonly referencePressurePa: number
  readonly referenceTemperatureK: number
}

export interface DryLayerState {
  readonly vorticity: RealSpectrum
  readonly divergence: RealSpectrum
  readonly temperatureAnomalyK: RealSpectrum
}

export interface DryCoreState {
  readonly surfacePressureAnomalyPa: RealSpectrum
  readonly layers: readonly DryLayerState[]
}

export interface DryCoreForcing {
  readonly heldSuarez?: boolean | HeldSuarezTemperatureProfile
  readonly diffusionEfoldingS?: number
  readonly surfaceGeopotentialM2PerS2?: Float64Array
}

type DryTransform = ReturnType<typeof createT21SpectralTransform>
type DryTransformOperation = 'analyze' | 'synthesize' | 'gradient' | 'analyzeVector' | 'windFromVorticityDivergence'
export type DryTransformBatch = {
  [Operation in DryTransformOperation]?: readonly Parameters<DryTransform[Operation]>[]
}
export type DryTransformResults = {
  [Operation in DryTransformOperation]: ReturnType<DryTransform[Operation]>[]
}
export interface StockTendencyFields {
  readonly scalar: Float64Array
  readonly vector: HorizontalVector
}
export interface StockTendencyBatch {
  readonly scalar?: readonly Float64Array[]
  readonly transport?: readonly StockTendencyFields[]
  readonly momentum?: readonly StockTendencyFields[]
}
export interface StockTendencySpectra {
  readonly scalar: RealSpectrum[]
  readonly transport: RealSpectrum[]
  readonly momentum: ReturnType<DryTransform['analyzeVector']>[]
}
export type AsyncDryTransform = {
  [Operation in DryTransformOperation]: (...args: Parameters<DryTransform[Operation]>) => Promise<ReturnType<DryTransform[Operation]>>
} & {
  batch?: (operations: DryTransformBatch) => Promise<DryTransformResults>
  projectStockTendencies?: (operations: StockTendencyBatch) => Promise<StockTendencySpectra>
}

/** Execute an asynchronous transform batch, with a serial path for backends without batching. */
export async function applyTransformBatch(spectral: AsyncDryTransform, operations: DryTransformBatch): Promise<DryTransformResults> {
  if (spectral.batch) return spectral.batch(operations)
  /** Run the requested transforms in order and preserve the order of their results. */
  async function serial<Args extends unknown[], Result>(apply: (...args: Args) => Promise<Result>,
    inputs?: readonly Args[]) {
    const results: Result[] = []
    for (const args of inputs ?? []) results.push(await apply(...args))
    return results
  }
  return {
    analyze: await serial(spectral.analyze, operations.analyze),
    synthesize: await serial(spectral.synthesize, operations.synthesize),
    gradient: await serial(spectral.gradient, operations.gradient),
    analyzeVector: await serial(spectral.analyzeVector, operations.analyzeVector),
    windFromVorticityDivergence: await serial(spectral.windFromVorticityDivergence, operations.windFromVorticityDivergence),
  }
}

interface GridLayerFields {
  readonly wind: HorizontalVector
  readonly massDivergence: RealSpectrum
  readonly massDivergenceGrid: Float64Array
  readonly relativeVorticity: Float64Array
  readonly temperature: Float64Array
  readonly temperatureGradient: HorizontalVector
}

interface ProjectedRates extends DryLayerState {
  readonly potential: RealSpectrum
}

interface MassStage {
  readonly integrated: readonly IntegratedPressureFlux[]
  readonly weightS: number
}

interface WorkLedger {
  readonly relaxation: Float64Array
  readonly drag: Float64Array
  readonly diffusion: Float64Array
}

/** Allocate zeroed real and imaginary T21 coefficients. */
function emptySpectrum(): RealSpectrum {
  return { real: new Float64Array(T21_MODE_COUNT), imaginary: new Float64Array(T21_MODE_COUNT) }
}

/** Construct a resting dry spectral state with every layer allocated. */
function emptyState(): DryCoreState {
  return {
    surfacePressureAnomalyPa: emptySpectrum(),
    layers: SIGMA_CENTERS.map(() => ({
      vorticity: emptySpectrum(), divergence: emptySpectrum(), temperatureAnomalyK: emptySpectrum(),
    })),
  }
}

/** Map each spectral field in the state using the shared pressure and layer ordering. */
function mapState(state: DryCoreState, map: (spectrum: RealSpectrum, index: number) => RealSpectrum): DryCoreState {
  return {
    surfacePressureAnomalyPa: map(state.surfacePressureAnomalyPa, 0),
    layers: state.layers.map((layer, index) => ({
      vorticity: map(layer.vorticity, 3 * index + 1),
      divergence: map(layer.divergence, 3 * index + 2),
      temperatureAnomalyK: map(layer.temperatureAnomalyK, 3 * index + 3),
    })),
  }
}

/** Flatten the pressure, vorticity, divergence and temperature spectra in update order. */
function spectra(state: DryCoreState) {
  return [state.surfacePressureAnomalyPa, ...state.layers.flatMap(layer =>
    [layer.vorticity, layer.divergence, layer.temperatureAnomalyK],
  )]
}

/** Blend the Runge–Kutta base, previous stage and current tendency for each spectral field. */
function rkStage(base: DryCoreState, state: DryCoreState, tendency: DryCoreState, stepS: number, weight: number) {
  const previous = spectra(state)
  const rate = spectra(tendency)
  return mapState(base, (field, fieldIndex) => {
    /** Compute one component of the Runge–Kutta blend for every mode. */
    const combine = (component: keyof RealSpectrum) => field[component].map((value, mode) =>
      value + weight * (previous[fieldIndex][component][mode] - value + stepS * rate[fieldIndex][component][mode]),
    )
    return { real: combine('real'), imaginary: combine('imaginary') }
  })
}

/** Set up the T21 dry solver and its optional terrain, forcing and transport diagnostics. */
export function createT21DryCore(config: DryCoreConfig, forcing: DryCoreForcing = {}) {
  const {
    radiusM, gravityMPerS2, rotationRadPerS, gasConstantJPerKgK, specificHeatJPerKgK,
    referencePressurePa, referenceTemperatureK,
  } = config
  if (!Number.isFinite(rotationRadPerS) || ![
    radiusM, gravityMPerS2, gasConstantJPerKgK, specificHeatJPerKgK, referencePressurePa, referenceTemperatureK,
  ].every(value => Number.isFinite(value) && value > 0) || gasConstantJPerKgK >= specificHeatJPerKgK) {
    throw new RangeError('Invalid dry atmosphere constants')
  }
  const kappa = gasConstantJPerKgK / specificHeatJPerKgK
  const transform = createT21SpectralTransform(radiusM)
  const { grid } = transform
  const terrainInput = forcing.surfaceGeopotentialM2PerS2
  if (terrainInput && (terrainInput.length !== grid.points || terrainInput.some(value => !Number.isFinite(value)))) {
    throw new RangeError('Surface geopotential must be finite and cover the T21 Gaussian grid')
  }
  const terrainDatum = terrainInput?.[0] ?? 0
  const terrainSpectrum = terrainInput && transform.analyze(terrainInput.map(value => value - terrainDatum))
  const terrainGradientDivergence = terrainSpectrum && transform.laplacian(terrainSpectrum)
  const terrainGeopotential = terrainSpectrum && transform.synthesize(terrainSpectrum)
  const longitudeCount = grid.longitudesRad.length
  const latitudesSquared = grid.latitudeSines.map(sine => sine ** 2)
  const temperatureProfile = forcing.heldSuarez === 'moist-aquaplanet' ? 'moist-aquaplanet' : 'dry'
  const benchmarkRates = forcing.heldSuarez ? SIGMA_CENTERS.map(sigma => ({
    dragPerS: heldSuarezRates(sigma, 0).dragPerS,
    relaxationPerS: latitudesSquared.map(sinSquared => heldSuarezRates(sigma, sinSquared).relaxationPerS),
  })) : null
  const diffusionRates = forcing.diffusionEfoldingS === undefined ? null : fourthOrderDecayPerS(forcing.diffusionEfoldingS)
  const coriolis = grid.latitudeSines.map(sine => 2 * rotationRadPerS * sine)
  const gravityWaves = createGravityWaves(radiusM, gasConstantJPerKgK, kappa, referenceTemperatureK, referencePressurePa)
  const massTransfers = createT21DryMassTransfers(transform, radiusM, gravityMPerS2)

  /** Allocate a zeroed scalar field on the Gaussian grid. */
  function buffer() { return new Float64Array(grid.points) }
  /** Allocate eastward and northward component buffers on the Gaussian grid. */
  function vector(): HorizontalVector { return { east: buffer(), north: buffer() } }

  /** Restore absolute surface pressure from the anomaly and reject invalid values. */
  function readPressure(anomalyPa: Float64Array) {
    return anomalyPa.map(anomaly => {
      const pressure = referencePressurePa + anomaly
      if (!Number.isFinite(pressure) || pressure <= 0) throw new RangeError('Invalid dry-core surface pressure')
      return pressure
    })
  }

  /** Restore absolute layer temperature from the anomaly and reject invalid values. */
  function readTemperature(anomaly: number) {
    const temperature = referenceTemperatureK + anomaly
    if (!Number.isFinite(temperature) || temperature <= 0) throw new RangeError('Invalid dry-core temperature')
    return temperature
  }

  /** Validate the dry state's layer count and shape of its spectral fields. */
  function checkLayers(state: DryCoreState) {
    if (state.layers.length !== SIGMA_LAYER_COUNT) throw new RangeError('Expected ten dry-core layers')
    for (const { divergence, vorticity } of state.layers) {
      if (divergence.real[0] !== 0 || vorticity.real[0] !== 0) {
        throw new RangeError('Global mean vorticity and divergence must vanish')
      }
    }
  }

  /** Divide the pressure gradient in place by absolute pressure to obtain the log-pressure gradient. */
  function normalizePressureGradient(pressure: Float64Array, logPressureGradient: HorizontalVector) {
    for (let point = 0; point < grid.points; point++) {
      logPressureGradient.east[point] /= pressure[point]
      logPressureGradient.north[point] /= pressure[point]
    }
    return logPressureGradient
  }

  /** Form the horizontal mass flux associated with the surface pressure anomaly. */
  function anomalyFlux(wind: HorizontalVector, pressureAnomaly: Float64Array) {
    return {
      east: wind.east.map((speed, point) => speed * pressureAnomaly[point]),
      north: wind.north.map((speed, point) => speed * pressureAnomaly[point]),
    }
  }

  /** Add the reference-pressure transport to the projected mass flux in place. */
  function addLinearMassDivergence(
    layer: DryLayerState, anomaly: ReturnType<DryTransform['analyzeVector']>,
    index: number, massStage?: MassStage, splitGravity = false,
  ) {
    const { divergence: massDivergence, vorticity: massVorticity } = anomaly
    for (let mode = 1; mode < T21_MODE_COUNT; mode++) {
      if (massStage) {
        const flux = massStage.integrated[index]
        for (const component of ['real', 'imaginary'] as const) {
          const linearDivergence = splitGravity ? 0 : referencePressurePa * layer.divergence[component][mode]
          flux.divergence[component][mode] += massStage.weightS * (massDivergence[component][mode] + linearDivergence)
          flux.vorticity[component][mode] += massStage.weightS
            * (massVorticity[component][mode] + referencePressurePa * layer.vorticity[component][mode])
        }
      }
      massDivergence.real[mode] += referencePressurePa * layer.divergence.real[mode]
      massDivergence.imaginary[mode] += referencePressurePa * layer.divergence.imaginary[mode]
    }
    return massDivergence
  }

  /** Validate the optional grid humidity used by the dry equations. */
  function checkVapor(vaporMixingRatioKgPerKg?: Float64Array) {
    if (vaporMixingRatioKgPerKg && (vaporMixingRatioKgPerKg.length !== grid.points * SIGMA_LAYER_COUNT
      || vaporMixingRatioKgPerKg.some(ratio => !Number.isFinite(ratio) || ratio < 0))) {
      throw new RangeError('Invalid layer-major water vapor mixing ratios for dynamics')
    }
  }

  /** Build the nonlinear grid tendencies and mass transport inputs from reconstructed fields. */
  function gridRates(fields: readonly GridLayerFields[], pressure: Float64Array,
    logPressureGradient: HorizontalVector, ledger?: WorkLedger, vaporMixingRatioKgPerKg?: Float64Array) {
    const work = fields.map(layer => ({
      ...layer, windRate: vector(), temperatureRate: buffer(), geopotentialAndKinetic: buffer(),
      relaxation: ledger && benchmarkRates ? buffer() : null,
    }))
    const temperatureColumn = new Float64Array(SIGMA_LAYER_COUNT)
    const virtualTemperatureColumn = new Float64Array(SIGMA_LAYER_COUNT)
    const pressureWorkTemperatureColumn = new Float64Array(SIGMA_LAYER_COUNT)
    const gasContrast = WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K / gasConstantJPerKgK - 1
    const heatCapacityContrast = DYNAMICS_VAPOR_HEAT_CAPACITY_J_PER_KG_K / specificHeatJPerKgK - 1
    const geopotential = new Float64Array(SIGMA_LAYER_COUNT)
    const massColumn = new Float64Array(SIGMA_LAYER_COUNT)
    const interfaceFlux = new Float64Array(SIGMA_LAYER_COUNT + 1)
    for (let point = 0; point < grid.points; point++) {
      for (let layer = 0; layer < SIGMA_LAYER_COUNT; layer++) {
        massColumn[layer] = work[layer].massDivergenceGrid[point]
        const anomaly = work[layer].temperature[point]
        const temperature = readTemperature(anomaly)
        const ratio = vaporMixingRatioKgPerKg?.[layer * grid.points + point] ?? 0
        const specificHumidity = ratio / (1 + ratio)
        const virtualCorrection = temperature * gasContrast * specificHumidity
        const virtualTemperature = temperature + virtualCorrection
        temperatureColumn[layer] = anomaly + virtualCorrection
        virtualTemperatureColumn[layer] = virtualTemperature
        pressureWorkTemperatureColumn[layer] = virtualTemperature / (1 + heatCapacityContrast * specificHumidity)
      }
      hydrostaticColumn(temperatureColumn, gasConstantJPerKgK, geopotential)
      const pressureRate = closeColumnMass(massColumn, interfaceFlux)
      const inversePressure = 1 / pressure[point]
      const pressureGradientEast = logPressureGradient.east[point]
      const pressureGradientNorth = logPressureGradient.north[point]
      const latitude = Math.floor(point / longitudeCount)
      const planetVorticity = coriolis[latitude]
      for (let layer = 0; layer < SIGMA_LAYER_COUNT; layer++) {
        const current = work[layer]
        const east = current.wind.east[point]
        const north = current.wind.north[point]
        const temperature = readTemperature(current.temperature[point])
        const absoluteVorticity = current.relativeVorticity[point] + planetVorticity
        const compression = (pressureRate + sigmaPressureWorkFlux(layer, interfaceFlux)) * inversePressure
          + east * pressureGradientEast + north * pressureGradientNorth
        current.geopotentialAndKinetic[point] = geopotential[layer] + (east ** 2 + north ** 2) / 2
        current.windRate.east[point] = absoluteVorticity * north - gasConstantJPerKgK * virtualTemperatureColumn[layer] * pressureGradientEast
        current.windRate.north[point] = -absoluteVorticity * east - gasConstantJPerKgK * virtualTemperatureColumn[layer] * pressureGradientNorth
        current.temperatureRate[point] = kappa * pressureWorkTemperatureColumn[layer] * compression
          - east * current.temperatureGradient.east[point] - north * current.temperatureGradient.north[point]
        if (benchmarkRates) {
          const equilibrium = heldSuarezEquilibriumK(SIGMA_CENTERS[layer] * pressure[point] / referencePressurePa,
            latitudesSquared[latitude], kappa, temperatureProfile)
          const relaxation = benchmarkRates[layer].relaxationPerS[latitude] * (equilibrium - temperature)
          current.temperatureRate[point] += relaxation
          if (current.relaxation) current.relaxation[point] = relaxation
        }
      }
      for (let upper = 0; upper < SIGMA_LAYER_COUNT - 1; upper++) {
        const above = work[upper]
        const below = work[upper + 1]
        const factor = interfaceFlux[upper + 1] * inversePressure / (2 * SIGMA_LAYER_WIDTH)
        const eastAdvection = factor * (below.wind.east[point] - above.wind.east[point])
        const northAdvection = factor * (below.wind.north[point] - above.wind.north[point])
        const heatAdvection = factor * (below.temperature[point] - above.temperature[point])
        for (const layer of [above, below]) {
          layer.windRate.east[point] -= eastAdvection
          layer.windRate.north[point] -= northAdvection
          layer.temperatureRate[point] -= heatAdvection
        }
      }
    }
    return work
  }

  /** Assemble projected tendencies and separate any linear gravity-wave terms. */
  function spectralRates(state: DryCoreState, work: ReturnType<typeof gridRates>,
    projected: readonly ProjectedRates[], pressure: Float64Array, ledger?: WorkLedger): DryCoreState {
    const surfacePressureAnomalyPa = emptySpectrum()
    const layers = work.map((layer, index) => {
      const { vorticity, divergence, potential, temperatureAnomalyK } = projected[index]
      const dragPerS = benchmarkRates?.[index].dragPerS ?? 0
      const input = state.layers[index]
      const diffusion = ledger && diffusionRates ? {
        vorticity: emptySpectrum(), divergence: emptySpectrum(), temperatureAnomalyK: emptySpectrum(),
      } : null
      for (let mode = 1; mode < T21_MODE_COUNT; mode++) {
        for (const component of ['real', 'imaginary'] as const) {
          surfacePressureAnomalyPa[component][mode] -= SIGMA_LAYER_WIDTH * layer.massDivergence[component][mode]
          divergence[component][mode] -= potential[component][mode]
          if (terrainGradientDivergence) divergence[component][mode] -= terrainGradientDivergence[component][mode]
          if (dragPerS !== 0) {
            vorticity[component][mode] -= dragPerS * input.vorticity[component][mode]
            divergence[component][mode] -= dragPerS * input.divergence[component][mode]
          }
          if (diffusionRates) {
            const rate = diffusionRates[mode]
            const vorticityRate = -rate * input.vorticity[component][mode]
            const divergenceRate = -rate * input.divergence[component][mode]
            const temperatureRate = -rate * input.temperatureAnomalyK[component][mode]
            vorticity[component][mode] += vorticityRate
            divergence[component][mode] += divergenceRate
            temperatureAnomalyK[component][mode] += temperatureRate
            if (diffusion) {
              diffusion.vorticity[component][mode] = vorticityRate
              diffusion.divergence[component][mode] = divergenceRate
              diffusion.temperatureAnomalyK[component][mode] = temperatureRate
            }
          }
        }
      }
      if (ledger) {
        const heating = layer.relaxation ? transform.synthesize(transform.analyze(layer.relaxation)) : null
        const diffusionTemperature = diffusion ? transform.synthesize(diffusion.temperatureAnomalyK) : null
        const diffusionWind = diffusion ? transform.windFromVorticityDivergence(diffusion.vorticity, diffusion.divergence) : null
        for (let point = 0; point < grid.points; point++) {
          const mass = pressure[point] * SIGMA_LAYER_WIDTH / gravityMPerS2
          const east = layer.wind.east[point]
          const north = layer.wind.north[point]
          if (heating) ledger.relaxation[point] += mass * specificHeatJPerKgK * heating[point]
          ledger.drag[point] -= mass * dragPerS * (east ** 2 + north ** 2)
          if (diffusionTemperature && diffusionWind) {
            ledger.diffusion[point] += mass * (east * diffusionWind.east[point] + north * diffusionWind.north[point]
              + specificHeatJPerKgK * diffusionTemperature[point])
          }
        }
      }
      return { vorticity, divergence, temperatureAnomalyK }
    })
    return { surfacePressureAnomalyPa, layers }
  }

  /** Evaluate the dry tendency through the synchronous spectral transforms. */
  function tendency(state: DryCoreState, ledger?: WorkLedger, massStage?: MassStage, splitGravity = false,
    vaporMixingRatioKgPerKg?: Float64Array): DryCoreState {
    checkLayers(state)
    const pressureAnomaly = transform.synthesize(state.surfacePressureAnomalyPa)
    const pressure = readPressure(pressureAnomaly)
    const logPressureGradient = normalizePressureGradient(pressure, transform.gradient(state.surfacePressureAnomalyPa))
    const fields = state.layers.map((layer, index) => {
      const wind = transform.windFromVorticityDivergence(layer.vorticity, layer.divergence)
      const flux = transform.analyzeVector(anomalyFlux(wind, pressureAnomaly))
      const massDivergence = addLinearMassDivergence(layer, flux, index, massStage, splitGravity)
      return {
        wind, massDivergence, massDivergenceGrid: transform.synthesize(massDivergence),
        relativeVorticity: transform.synthesize(layer.vorticity), temperature: transform.synthesize(layer.temperatureAnomalyK),
        temperatureGradient: transform.gradient(layer.temperatureAnomalyK),
      }
    })
    const work = gridRates(fields, pressure, logPressureGradient, ledger, vaporMixingRatioKgPerKg)
    const projected = work.map(layer => ({
      ...transform.analyzeVector(layer.windRate),
      potential: transform.laplacian(transform.analyze(layer.geopotentialAndKinetic)),
      temperatureAnomalyK: transform.analyze(layer.temperatureRate),
    }))
    return spectralRates(state, work, projected, pressure, ledger)
  }

  /** Evaluate the dry tendency with batched asynchronous spectral transforms. */
  async function tendencyWithTransforms(state: DryCoreState, spectral: AsyncDryTransform, massStage?: MassStage,
    vaporMixingRatioKgPerKg?: Float64Array) {
    checkLayers(state)
    const initial = await applyTransformBatch(spectral, {
      synthesize: [[state.surfacePressureAnomalyPa], ...state.layers.flatMap(({ vorticity, temperatureAnomalyK }): [RealSpectrum][] =>
        [[vorticity], [temperatureAnomalyK]])],
      gradient: [[state.surfacePressureAnomalyPa], ...state.layers.map(({ temperatureAnomalyK }): [RealSpectrum] => [temperatureAnomalyK])],
      windFromVorticityDivergence: state.layers.map(({ vorticity, divergence }) => [vorticity, divergence]),
    })
    const [pressureAnomaly, ...layerScalars] = initial.synthesize
    const [pressureGradient, ...temperatureGradients] = initial.gradient
    const winds = initial.windFromVorticityDivergence
    const pressure = readPressure(pressureAnomaly)
    const logPressureGradient = normalizePressureGradient(pressure, pressureGradient)
    const fluxes = await applyTransformBatch(spectral, { analyzeVector: winds.map(wind => [anomalyFlux(wind, pressureAnomaly)]) })
    const massDivergences = state.layers.map((layer, index) =>
      addLinearMassDivergence(layer, fluxes.analyzeVector[index], index, massStage, true))
    const massGrid = await applyTransformBatch(spectral, { synthesize: massDivergences.map(spectrum => [spectrum]) })
    const fields: GridLayerFields[] = massDivergences.map((massDivergence, index) => ({
      wind: winds[index], massDivergence, massDivergenceGrid: massGrid.synthesize[index],
      relativeVorticity: layerScalars[2 * index], temperature: layerScalars[2 * index + 1],
      temperatureGradient: temperatureGradients[index],
    }))
    const work = gridRates(fields, pressure, logPressureGradient, undefined, vaporMixingRatioKgPerKg)
    const rates = await applyTransformBatch(spectral, {
      analyzeVector: work.map(layer => [layer.windRate]),
      analyze: work.flatMap(({ geopotentialAndKinetic, temperatureRate }): [Float64Array][] =>
        [[geopotentialAndKinetic], [temperatureRate]]),
    })
    const projected: ProjectedRates[] = rates.analyzeVector.map((windRate, index) => ({
      ...windRate,
      potential: transform.laplacian(rates.analyze[2 * index]),
      temperatureAnomalyK: rates.analyze[2 * index + 1],
    }))
    return spectralRates(state, work, projected, pressure)
  }

  /** Integrate the explicit dry tendencies with the three Runge–Kutta stages. */
  function rungeKutta(state: DryCoreState, stepS: number, splitGravity: boolean,
    integrated?: readonly IntegratedPressureFlux[], vaporMixingRatioKgPerKg?: Float64Array) {
    let stage = state
    for (const [blendWeight, fluxWeight] of RK3_STAGES) {
      const full = tendency(stage, undefined, integrated && { integrated, weightS: stepS * fluxWeight }, splitGravity,
        vaporMixingRatioKgPerKg)
      if (splitGravity) gravityWaves.subtract(stage, full)
      stage = rkStage(state, stage, full, stepS, blendWeight)
    }
    return stage
  }

  /** Add the linear gravity-wave contribution to the optional integrated mass transfers. */
  function accumulateGravityMass(before: DryCoreState, after: DryCoreState, durationS: number,
    integrated?: readonly IntegratedPressureFlux[], pressure?: RealSpectrum) {
    if (!integrated && !pressure) return
    const weightPaS = referencePressurePa * durationS / 2
    for (const [index, layer] of before.layers.entries()) {
      for (const component of ['real', 'imaginary'] as const) {
        for (let mode = 1; mode < T21_MODE_COUNT; mode++) {
          const divergencePa = weightPaS * (layer.divergence[component][mode] + after.layers[index].divergence[component][mode])
          if (integrated) integrated[index].divergence[component][mode] += divergencePa
          if (pressure) pressure[component][mode] -= SIGMA_LAYER_WIDTH * divergencePa
        }
      }
    }
  }

  /** Form the pressure integral over a linear gravity-wave substep. */
  function gravityPressure(before: DryCoreState, after: DryCoreState, durationS: number) {
    const { real, imaginary } = before.surfacePressureAnomalyPa
    const pressure = { real: real.slice(), imaginary: imaginary.slice() }
    accumulateGravityMass(before, after, durationS, undefined, pressure)
    return pressure
  }

  /** Apply a linear gravity-wave substep to a copy of the spectral state. */
  function advanceGravity(state: DryCoreState, durationS: number, integrated?: readonly IntegratedPressureFlux[]) {
    const result = mapState(state, field => ({ real: field.real.slice(), imaginary: field.imaginary.slice() }))
    gravityWaves.advance(state, result, durationS)
    accumulateGravityMass(state, result, durationS, integrated)
    return result
  }

  /** Reject zero, negative or nonfinite physical time steps. */
  function checkStep(stepS: number) {
    if (!Number.isFinite(stepS) || stepS <= 0) throw new RangeError('Expected a positive finite time step')
  }

  /** Advance the full dry equations with the explicit integrator. */
  function advanceExplicit(state: DryCoreState, stepS: number, integrated?: readonly IntegratedPressureFlux[],
    vaporMixingRatioKgPerKg?: Float64Array) {
    checkStep(stepS)
    checkVapor(vaporMixingRatioKgPerKg)
    const result = rungeKutta(state, stepS, false, integrated, vaporMixingRatioKgPerKg)
    readPressure(transform.synthesize(result.surfacePressureAnomalyPa))
    return result
  }

  /** Advance the dry state using explicit nonlinear stages between linear gravity-wave half steps. */
  function advanceSemiImplicit(state: DryCoreState, stepS: number, integrated?: readonly IntegratedPressureFlux[],
    vaporMixingRatioKgPerKg?: Float64Array) {
    checkStep(stepS)
    checkLayers(state)
    checkVapor(vaporMixingRatioKgPerKg)
    readPressure(transform.synthesize(state.surfacePressureAnomalyPa))
    const first = advanceGravity(state, stepS / 2, integrated)
    const mid = rungeKutta(first, stepS, true, integrated, vaporMixingRatioKgPerKg)
    const result = advanceGravity(mid, stepS / 2, integrated)
    readPressure(transform.synthesize(result.surfacePressureAnomalyPa))
    return result
  }

  /** Run the semi-implicit step with caller-provided asynchronous gravity and transform operators. */
  async function stepSemiImplicitWithGravity(state: DryCoreState, stepS: number,
    advanceHalf: (stage: DryCoreState) => Promise<DryCoreState>, spectral?: AsyncDryTransform,
    integrated?: readonly IntegratedPressureFlux[], vaporMixingRatioKgPerKg?: Float64Array) {
    checkStep(stepS)
    checkLayers(state)
    checkVapor(vaporMixingRatioKgPerKg)
    const synthesizePressure = spectral?.synthesize ?? transform.synthesize
    readPressure(await synthesizePressure(state.surfacePressureAnomalyPa))
    const first = await advanceHalf(state)
    accumulateGravityMass(state, first, stepS / 2, integrated)
    const mid = spectral ? await rungeKuttaWithTransforms(first, stepS, spectral, integrated, vaporMixingRatioKgPerKg)
      : rungeKutta(first, stepS, true, integrated, vaporMixingRatioKgPerKg)
    const result = await advanceHalf(mid)
    accumulateGravityMass(mid, result, stepS / 2, integrated)
    checkLayers(result)
    readPressure(await synthesizePressure(result.surfacePressureAnomalyPa))
    return result
  }

  /** Run the explicit Runge–Kutta stages with the asynchronous transform backend. */
  async function rungeKuttaWithTransforms(state: DryCoreState, stepS: number, spectral: AsyncDryTransform,
    integrated?: readonly IntegratedPressureFlux[], vaporMixingRatioKgPerKg?: Float64Array) {
    let stage = state
    for (const [blendWeight, fluxWeight] of RK3_STAGES) {
      const rate = await tendencyWithTransforms(stage, spectral, integrated && { integrated, weightS: stepS * fluxWeight },
        vaporMixingRatioKgPerKg)
      gravityWaves.subtract(stage, rate)
      stage = rkStage(state, stage, rate, stepS, blendWeight)
    }
    return stage
  }

  /** Step the semi-implicit dry core and return its integrated layer mass transfers. */
  function stepWithMassTransfers(state: DryCoreState, stepS: number, integrator: 'explicit' | 'semi-implicit',
    vaporMixingRatioKgPerKg?: Float64Array) {
    const integrated = SIGMA_CENTERS.map(() => ({ vorticity: emptySpectrum(), divergence: emptySpectrum() }))
    const advance = integrator === 'explicit' ? advanceExplicit : advanceSemiImplicit
    const next = advance(state, stepS, integrated, vaporMixingRatioKgPerKg)
    return { state: next, transfers: massTransfers.fromIntegratedFlux(integrated) }
  }

  /** Return a dry step and mass transfers using the supplied gravity-wave and transform backend. */
  async function stepWithMassTransfersAndGravity(state: DryCoreState, stepS: number,
    advanceHalf: (stage: DryCoreState) => Promise<DryCoreState>, spectral?: AsyncDryTransform,
    vaporMixingRatioKgPerKg?: Float64Array) {
    const integrated = SIGMA_CENTERS.map(() => ({ vorticity: emptySpectrum(), divergence: emptySpectrum() }))
    const next = await stepSemiImplicitWithGravity(state, stepS, advanceHalf, spectral, integrated, vaporMixingRatioKgPerKg)
    return { state: next, transfers: massTransfers.fromIntegratedFlux(integrated) }
  }

  /** Recover the dry mass per unit area in each sigma layer. */
  function readLayerMassKgPerM2(state: DryCoreState) {
    return massTransfers.layerMassKgPerM2(readPressure(transform.synthesize(state.surfacePressureAnomalyPa)))
  }

  /** Reconstruct pressure, layer winds and temperatures for grid diagnostics. */
  function readGrid(state: DryCoreState) {
    checkLayers(state)
    return {
      surfacePressurePa: readPressure(transform.synthesize(state.surfacePressureAnomalyPa)),
      layers: state.layers.map((layer, index) => ({
        sigma: SIGMA_CENTERS[index],
        windMPerS: transform.windFromVorticityDivergence(layer.vorticity, layer.divergence),
        temperatureK: transform.synthesize(layer.temperatureAnomalyK).map(readTemperature),
      })),
    }
  }

  /** Integrate the reconstructed dry column's energy and mass diagnostics over the sphere. */
  function budgets(state: DryCoreState, { surfacePressurePa, layers } = readGrid(state)) {
    const kinetic = buffer()
    const enthalpy = buffer()
    for (const { windMPerS, temperatureK } of layers) {
      for (let point = 0; point < grid.points; point++) {
        const layerMass = surfacePressurePa[point] * SIGMA_LAYER_WIDTH / gravityMPerS2
        kinetic[point] += layerMass * (windMPerS.east[point] ** 2 + windMPerS.north[point] ** 2) / 2
        enthalpy[point] += layerMass * specificHeatJPerKgK * temperatureK[point]
      }
    }
    const kineticJPerM2 = transform.areaMean(kinetic)
    const enthalpyJPerM2 = transform.areaMean(enthalpy)
    const surfaceGeopotentialEnergyJPerM2 = terrainGeopotential ? transform.areaMean(terrainGeopotential.map((value, point) =>
      surfacePressurePa[point] * (value + terrainDatum) / gravityMPerS2)) : 0
    return {
      massKg: 4 * Math.PI * radiusM ** 2 * transform.areaMean(surfacePressurePa) / gravityMPerS2,
      kineticJPerM2, enthalpyJPerM2, surfaceGeopotentialEnergyJPerM2,
      dryEnergyJPerM2: kineticJPerM2 + enthalpyJPerM2 + surfaceGeopotentialEnergyJPerM2,
    }
  }

  /** Attribute the diagnosed dry energy tendency to relaxation, drag and diffusion. */
  function energyRates(state: DryCoreState) {
    const ledger = { relaxation: buffer(), drag: buffer(), diffusion: buffer() }
    const rate = tendency(state, ledger)
    const { surfacePressurePa, layers } = readGrid(state)
    const pressureRate = transform.synthesize(rate.surfacePressureAnomalyPa)
    const energyRate = buffer()
    for (const [index, layer] of layers.entries()) {
      const rateLayer = rate.layers[index]
      const windRate = transform.windFromVorticityDivergence(rateLayer.vorticity, rateLayer.divergence)
      const temperatureRate = transform.synthesize(rateLayer.temperatureAnomalyK)
      for (let point = 0; point < grid.points; point++) {
        const east = layer.windMPerS.east[point]
        const north = layer.windMPerS.north[point]
        const energy = (east ** 2 + north ** 2) / 2
          + specificHeatJPerKgK * (layer.temperatureK[point] - referenceTemperatureK)
        const specificRate = east * windRate.east[point] + north * windRate.north[point]
          + specificHeatJPerKgK * temperatureRate[point]
        energyRate[point] += SIGMA_LAYER_WIDTH / gravityMPerS2 *
          (surfacePressurePa[point] * specificRate + pressureRate[point] * energy)
      }
    }
    if (terrainGeopotential) for (let point = 0; point < grid.points; point++) {
      energyRate[point] += pressureRate[point] * terrainGeopotential[point] / gravityMPerS2
    }
    const totalWPerM2 = transform.areaMean(energyRate)
    const relaxationWPerM2 = transform.areaMean(ledger.relaxation)
    const dragWPerM2 = transform.areaMean(ledger.drag)
    const diffusionWPerM2 = transform.areaMean(ledger.diffusion)
    return {
      totalWPerM2, relaxationWPerM2, dragWPerM2, diffusionWPerM2,
      remainderWPerM2: totalWPerM2 - relaxationWPerM2 - dragWPerM2 - diffusionWPerM2,
    }
  }

  return {
    radiusM, transform, restState: emptyState,
    /** Validate humidity and expose the full synchronous dry tendency. */
    tendency(state: DryCoreState, vaporMixingRatioKgPerKg?: Float64Array) {
      checkVapor(vaporMixingRatioKgPerKg)
      return tendency(state, undefined, undefined, false, vaporMixingRatioKgPerKg)
    },
    /** Expose a dry step using only the explicit integrator. */
    stepExplicit: (state: DryCoreState, stepS: number) => advanceExplicit(state, stepS),
    /** Expose a semi-implicit dry step with optional grid humidity. */
    stepSemiImplicit: (state: DryCoreState, stepS: number, vaporMixingRatioKgPerKg?: Float64Array) =>
      advanceSemiImplicit(state, stepS, undefined, vaporMixingRatioKgPerKg),
    stepSemiImplicitWithGravity, gravityPressure, stepWithMassTransfersAndGravity,
    /** Build the degree-wise propagation matrices for half of the requested time step. */
    gravityHalfStepMatrices: (stepS: number) => gravityWaves.propagationMatrices(stepS / 2),
    stepWithMassTransfers, readLayerMassKgPerM2, readGrid, budgets, energyRates,
  }
}
