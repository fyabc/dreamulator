import type { AsyncDryTransform } from './dryCore'
import type { StockVaporRepairFields } from './stockAdiabaticWebGpu'
import { SIGMA_LAYER_COUNT, SIGMA_LAYER_WIDTH } from './sigmaColumn'
import {
  createT21SpectralTransform, t21ModeIndex, T21_MODE_COUNT, T21_TRUNCATION,
} from './spectralTransform'
import type { HorizontalVector, RealSpectrum } from './spectralTransform'
import { filterStockSpectrum } from './stockTimeFilter'

export const stockVaporDecayRotations = 0.1

export interface SpectralVaporState {
  readonly current: readonly RealSpectrum[]
  readonly previousFiltered: readonly RealSpectrum[]
}

interface SpectralVaporForcing {
  readonly windsMPerS: readonly HorizontalVector[]
  readonly downwardSigmaVelocityPerS: readonly Float64Array[]
  readonly predictedSurfacePressurePa: Float64Array
  readonly predictorSpanS: number
  readonly timeFilter: number
  readonly physicalStepS?: number
  readonly stock?: {
    readonly physicalSpanS: number
    readonly filterHistory: boolean
    readonly signedScaledHumidity?: readonly Float64Array[]
    readonly transportRates?: readonly RealSpectrum[]
  }
}

interface SpectralVaporPrediction extends Pick<SpectralVaporForcing, 'predictorSpanS' | 'timeFilter' | 'physicalStepS' | 'stock'> {
  readonly state: SpectralVaporState
  readonly predictor: readonly RealSpectrum[]
  readonly pressureRatio: Float64Array
  readonly specificHumidityKgPerKg: readonly Float64Array[]
  readonly repairScaled: readonly Float64Array[]
  readonly repairResidualKgPerM2: number
  readonly transportSupplyKgPerM2?: readonly Float64Array[]
}

/** Build the T21 moisture predictor, mass correction and writeback for the configured arithmetic. */
export function createT21SpectralVaporStep(radiusM: number, gravityMPerS2: number,
  referencePressurePa: number, rotationRadPerS: number,
  spectral?: Pick<AsyncDryTransform, 'batch'>,
  arithmetic: 'conservative' | 'stock' = 'conservative') {
  if (![gravityMPerS2, referencePressurePa, rotationRadPerS].every(value => Number.isFinite(value) && value > 0)) {
    throw new RangeError('Invalid spectral vapor reference configuration')
  }
  const { grid, synthesize, analyze, analyzeVector, areaMean } = createT21SpectralTransform(radiusM)
  const { points, latitudeWeights, longitudesRad } = grid
  const widths = [1, longitudesRad.length, points]
  const pointWeights = Float64Array.from({ length: points }, (_, point) => latitudeWeights[Math.floor(point / longitudesRad.length)])
  const massScaleKgPerM2 = referencePressurePa * SIGMA_LAYER_WIDTH / gravityMPerS2
  const meanModeNormalizer = Math.sqrt(4 * Math.PI)
  const degreeRatesPerS = new Float64Array(T21_MODE_COUNT)
  const undampedDegree = 15
  const peakRate = rotationRadPerS / (2 * Math.PI * stockVaporDecayRotations)
  for (let degree = undampedDegree + 1; degree <= T21_TRUNCATION; degree++) {
    const scale = ((degree - undampedDegree) / (T21_TRUNCATION - undampedDegree)) ** 2
    degreeRatesPerS.fill(peakRate * scale, t21ModeIndex(degree, 0), t21ModeIndex(degree + 1, 0))
  }

  /** Allocate a zeroed Gaussian-grid moisture field. */
  const field = () => new Float64Array(points)
  /** Build a moisture field or spectrum for each sigma layer. */
  const layersOf = <Value>(make: (layer: number) => Value) => Array.from({ length: SIGMA_LAYER_COUNT }, (_, layer) => make(layer))

  /** Reconstruct vapor spectra without additional mean-mode correction. */
  async function synthesizeRaw(spectra: readonly RealSpectrum[]) {
    if (!spectral?.batch) return spectra.map(value => synthesize(value))
    const { synthesize: fields } = await spectral.batch({ synthesize: spectra.map(value => [value]) })
    return fields
  }

  /** Reconstruct layers and restore the spectral mean in the accelerated conservative path. */
  async function synthesizeLayers(spectra: readonly RealSpectrum[]) {
    const fields = await synthesizeRaw(spectra)
    if (!spectral?.batch || arithmetic === 'stock') return fields
    return fields.map((values, layer) => {
      const meanCorrection = spectra[layer].real[0] / meanModeNormalizer - areaMean(values)
      return values.map(value => value + meanCorrection)
    })
  }

  /** Convert pressure-weighted grid vapor to specific humidity using the supplied surface pressure. */
  async function readSpecificHumidity(spectra: readonly RealSpectrum[], surfacePressurePa: Float64Array) {
    if (spectra.length !== SIGMA_LAYER_COUNT || surfacePressurePa.length !== points
      || surfacePressurePa.some(value => !Number.isFinite(value) || value <= 0)) throw new RangeError('Invalid vapor grid input')
    const scaled = await synthesizeLayers(spectra)
    return scaled.map(field => field.map((value, point) => value * referencePressurePa / surfacePressurePa[point]))
  }

  /** Reconstruct the stock dynamics inputs before the negative-moisture repair. */
  async function readStockDynamics(logSurfacePressureRatio: RealSpectrum, spectra: readonly RealSpectrum[]) {
    if (spectra.length !== SIGMA_LAYER_COUNT) throw new RangeError('Expected stock vapor on all sigma layers')
    const [logRatio, ...signedScaledHumidity] = arithmetic === 'stock'
      ? [synthesize(logSurfacePressureRatio), ...spectra.map(synthesize)]
      : await synthesizeRaw([logSurfacePressureRatio, ...spectra])
    const pressureRatio = logRatio.map(Math.exp)
    if (pressureRatio.some(value => !Number.isFinite(value) || value <= 0)) throw new RangeError('Invalid stock dynamics surface pressure')
    const specificHumidity = signedScaledHumidity.map(field => field.map((value, point) => value / pressureRatio[point]))
    return { specificHumidity, signedScaledHumidity }
  }

  /** Fix negative vapor using available water from the column, latitude ring or global domain. */
  function repair(signed: readonly Float64Array[], stockFixer: boolean) {
    const values = signed.map(layer => layer.slice())
    for (const width of widths) {
      let hasUnsettled = false
      for (let start = 0; start < points; start += width) {
        let supply = 0
        let debt = 0
        const end = start + width
        for (let point = start; point < end; point++) {
          const weight = pointWeights[point]
          for (let level = 0; level < values.length; level++) {
            const humidity = values[level][point]
            if (!Number.isFinite(humidity)) throw new RangeError('Vapor prediction is not finite')
            if (humidity < 0) debt -= humidity * weight
            else supply += humidity * weight
          }
        }
        if (!debt) continue
        if (debt > supply && !(stockFixer && width === points && supply > 0)) { hasUnsettled = true; continue }
        const retained = (supply - debt) / supply
        for (const layer of values) {
          for (let point = start; point < end; point++) layer[point] = Math.max(0, layer[point] * retained)
        }
      }
      if (!hasUnsettled) return values
    }
    throw new RangeError('Not enough vapor to repair negative inventory conservatively')
  }

  /** Project vapor advection from winds and pressure-weighted vapor into spectral rates. */
  async function transportTendency(current: readonly Float64Array[], windsMPerS: readonly HorizontalVector[],
    downwardSigmaVelocityPerS: readonly Float64Array[]) {
    const downFlux = downwardSigmaVelocityPerS.map((velocity, layer) =>
      velocity.map((value, point) => value * (current[layer][point] + current[layer + 1][point]) / 2))
    const vertical = layersOf(layer => field().map((_, point) =>
      ((downFlux[layer - 1]?.[point] ?? 0) - (downFlux[layer]?.[point] ?? 0)) / SIGMA_LAYER_WIDTH))
    const horizontal = windsMPerS.map(({ east, north }, layer) => ({
      east: east.map((value, point) => value * current[layer][point]),
      north: north.map((value, point) => value * current[layer][point]),
    }))
    const tendencies = arithmetic !== 'stock' && spectral?.batch ? await spectral.batch({
      analyze: vertical.map(value => [value]), analyzeVector: horizontal.map(value => [value]),
    }) : { analyze: vertical.map(analyze), analyzeVector: horizontal.map(analyzeVector) }
    return layersOf(layer => {
      const divergence = tendencies.analyzeVector[layer].divergence
      const verticalRate = tendencies.analyze[layer]
      if (arithmetic !== 'stock') verticalRate.real[0] = areaMean(vertical[layer]) * meanModeNormalizer
      return { real: verticalRate.real.map((value, index) => value - divergence.real[index]),
        imaginary: verticalRate.imaginary.map((value, index) => value - divergence.imaginary[index]) }
    })
  }

  /** Use the current transport and previous filtered spectrum to predict vapor and diagnose convective supply. */
  async function predict(state: SpectralVaporState, forcing: SpectralVaporForcing) {
    const { windsMPerS, downwardSigmaVelocityPerS, predictedSurfacePressurePa, predictorSpanS, timeFilter, physicalStepS, stock } = forcing
    const suppliedVapor = stock?.signedScaledHumidity
    const invalidSuppliedVapor = suppliedVapor && (suppliedVapor.length !== SIGMA_LAYER_COUNT
      || suppliedVapor.some(layer => layer.length !== points || layer.some(value => !Number.isFinite(value))))
    const suppliedRates = stock?.transportRates
    if (state.current.length !== SIGMA_LAYER_COUNT || state.previousFiltered.length !== SIGMA_LAYER_COUNT
      || windsMPerS.length !== SIGMA_LAYER_COUNT || windsMPerS.some(wind => wind.east.length !== points || wind.north.length !== points)
      || downwardSigmaVelocityPerS.length !== SIGMA_LAYER_COUNT - 1 || downwardSigmaVelocityPerS.some(velocity => velocity.length !== points)
      || predictedSurfacePressurePa.length !== points || !predictedSurfacePressurePa.every(value => Number.isFinite(value) && value > 0)
      || !Number.isFinite(predictorSpanS) || predictorSpanS <= 0 || !Number.isFinite(timeFilter) || timeFilter < 0 || timeFilter >= 0.5
      || (physicalStepS !== undefined && !(Number.isFinite(physicalStepS) && physicalStepS > 0))
      || (stock && (physicalStepS !== undefined || !Number.isFinite(stock.physicalSpanS) || stock.physicalSpanS <= 0))
      || (suppliedRates && (arithmetic !== 'stock' || suppliedRates.length !== SIGMA_LAYER_COUNT
        || suppliedRates.some(rate => rate.real.length !== T21_MODE_COUNT || rate.imaginary.length !== T21_MODE_COUNT)))
      || invalidSuppliedVapor) {
      throw new RangeError('Invalid spectral vapor state or forcing')
    }
    const rates = suppliedRates ?? await transportTendency(
      suppliedVapor ?? (arithmetic === 'stock' ? state.current.map(synthesize) : await synthesizeLayers(state.current)),
      windsMPerS, downwardSigmaVelocityPerS)
    const predictor = layersOf(layer => {
      const previous = state.previousFiltered[layer]
      const rate = rates[layer]
      return {
        real: previous.real.map((value, index) => index === 0 && physicalStepS !== undefined
          ? state.current[layer].real[0] + physicalStepS * rate.real[0] : value + predictorSpanS * rate.real[index]),
        imaginary: previous.imaginary.map((value, index) => value + predictorSpanS * rate.imaginary[index]),
      }
    })
    const supplySpanS = stock?.physicalSpanS ?? physicalStepS
    const forecastSpectra = supplySpanS === undefined ? predictor : [...predictor, ...rates]
    const gridFields = arithmetic === 'stock' ? forecastSpectra.map(synthesize) : await synthesizeLayers(forecastSpectra)
    return completeForecast(state, predictor, gridFields, { predictedSurfacePressurePa, predictorSpanS, timeFilter, physicalStepS, stock })
  }

  /** Apply the mass fixer and convert a reconstructed vapor forecast to the physical column grid. */
  function completeForecast(state: SpectralVaporState, predictor: readonly RealSpectrum[], gridFields: readonly Float64Array[],
    { predictedSurfacePressurePa, predictorSpanS, timeFilter, physicalStepS, stock }: Pick<SpectralVaporForcing,
      'predictedSurfacePressurePa' | 'predictorSpanS' | 'timeFilter' | 'physicalStepS' | 'stock'>): SpectralVaporPrediction {
    const supplySpanS = stock?.physicalSpanS ?? physicalStepS
    if (predictor.length !== SIGMA_LAYER_COUNT || gridFields.length !== (supplySpanS === undefined ? 1 : 2) * SIGMA_LAYER_COUNT
      || gridFields.some(field => field.length !== points) || predictedSurfacePressurePa.length !== points
      || predictedSurfacePressurePa.some(value => !(Number.isFinite(value) && value > 0))) {
      throw new RangeError('Invalid reconstructed vapor forecast')
    }
    const raw = gridFields.slice(0, SIGMA_LAYER_COUNT)
    const repaired = repair(raw, stock !== undefined)
    const pressureRatio = predictedSurfacePressurePa.map(value => value / referencePressurePa)
    const specificHumidityKgPerKg = layersOf(field)
    const repairScaled = layersOf(field)
    const transportSupplyKgPerM2 = supplySpanS === undefined ? undefined : layersOf(field)
    for (let level = 0; level < SIGMA_LAYER_COUNT; level++) {
      const fixed = repaired[level]
      const change = repairScaled[level]
      const humidity = specificHumidityKgPerKg[level]
      const before = raw[level]
      for (let point = 0; point < points; point++) {
        humidity[point] = fixed[point] / pressureRatio[point]
        change[point] = fixed[point] - before[point]
      }
      const transport = transportSupplyKgPerM2?.[level]
      if (transport && supplySpanS !== undefined) {
        const rates = gridFields[SIGMA_LAYER_COUNT + level]
        for (let point = 0; point < points; point++) transport[point] = rates[point] * supplySpanS * massScaleKgPerM2
      }
    }
    const repairResidualKgPerM2 = massScaleKgPerM2 * repairScaled.reduce((total, layer) => total + areaMean(layer), 0)
    return { state, predictor, predictorSpanS, timeFilter, physicalStepS, stock, pressureRatio, specificHumidityKgPerKg, repairScaled,
      repairResidualKgPerM2, transportSupplyKgPerM2 }
  }

  /** Use the resident repair fields and integrate their signed correction for the host water ledger. */
  function completeGpuForecast(state: SpectralVaporState, predictor: readonly RealSpectrum[], fields: StockVaporRepairFields,
    predictorSpanS: number, stock: NonNullable<SpectralVaporForcing['stock']>): SpectralVaporPrediction {
    const pressureRatio = fields.pressure.map(value => value / referencePressurePa)
    if (pressureRatio.some(value => !(value > 0 && Number.isFinite(value)))) throw new RangeError('Invalid GPU vapor pressure')
    return { state, predictor, predictorSpanS, timeFilter: 0.1, physicalStepS: undefined, stock, pressureRatio,
      specificHumidityKgPerKg: fields.humidity, repairScaled: fields.repair, transportSupplyKgPerM2: fields.supply,
      repairResidualKgPerM2: massScaleKgPerM2 * fields.repair.reduce((sum, layer) => sum + areaMean(layer), 0) }
  }

  /** Form a pressure-weighted grid source including the negative-vapor repair. */
  function writebackSource(prediction: SpectralVaporPrediction, wetRateKgPerKgPerS: readonly Float64Array[]) {
    if (wetRateKgPerKgPerS.length !== SIGMA_LAYER_COUNT || wetRateKgPerKgPerS.some(layer => layer.length !== points)) {
      throw new RangeError('Expected wet vapor rate on every T21 layer')
    }
    const { predictorSpanS, pressureRatio, repairScaled } = prediction
    const projectRates = arithmetic === 'stock'
    return wetRateKgPerKgPerS.map((rate, layer) => {
      const source = field()
      const repaired = repairScaled[layer]
      if (projectRates) {
        for (let point = 0; point < points; point++) source[point] = pressureRatio[point] * rate[point] + repaired[point] / predictorSpanS
      } else {
        for (let point = 0; point < points; point++) source[point] = predictorSpanS * pressureRatio[point] * rate[point] + repaired[point]
      }
      return source
    })
  }

  /** Write wet-process and repair tendencies to vapor spectra and update the time filter. */
  async function finish(prediction: SpectralVaporPrediction, wetRateKgPerKgPerS: readonly Float64Array[],
    accelerated?: { readonly gridSource: readonly Float64Array[]; readonly spectra: readonly RealSpectrum[] }): Promise<SpectralVaporState> {
    const { state, predictor, predictorSpanS, timeFilter, physicalStepS, stock, pressureRatio, repairScaled } = prediction
    const projectRates = arithmetic === 'stock'
    const gridSource = accelerated?.gridSource ?? writebackSource(prediction, wetRateKgPerKgPerS)
    // Preserve the precision of the corrected stock vapor tendency through writeback.
    const projected = accelerated?.spectra ?? (!projectRates && spectral?.batch
      ? (await spectral.batch({ analyze: gridSource.map(value => [value]) })).analyze : gridSource.map(analyze))
    const current = layersOf(layer => {
      if (accelerated) {
        // The mean mode is the exact pressure-weighted cell integral of the wet source.
        projected[layer].real[0] = areaMean(gridSource[layer]) * meanModeNormalizer
      } else if (!projectRates) {
        const meanIncrement = physicalStepS === undefined || physicalStepS === predictorSpanS ? gridSource[layer]
          : wetRateKgPerKgPerS[layer].map((value, point) => physicalStepS * pressureRatio[point] * value + repairScaled[layer][point])
        projected[layer].real[0] = areaMean(meanIncrement) * meanModeNormalizer
      }
      /** Apply the wet correction and implicit spectral damping to one vapor coefficient. */
      const implicit = (value: number, index: number, component: keyof RealSpectrum) => {
        const damping = predictorSpanS * degreeRatesPerS[index]
        const source = projected[layer][component][index]
        if (!projectRates) return (value + source) / (1 + damping)
        const afterPhysics = value + predictorSpanS * source
        return afterPhysics - predictorSpanS * (degreeRatesPerS[index] * afterPhysics / (1 + damping))
      }
      return {
        real: predictor[layer].real.map((value, index) => implicit(value, index, 'real')),
        imaginary: predictor[layer].imaginary.map((value, index) => implicit(value, index, 'imaginary')),
      }
    })
    return {
      current,
      previousFiltered: stock?.filterHistory === false ? state.previousFiltered : state.current.map((spectrum, layer) => {
        if (projectRates) return filterStockSpectrum(spectrum, state.previousFiltered[layer], current[layer], timeFilter)
        /** Compute the leapfrog filter update for the conservative vapor path. */
        const filtered = (value: number, index: number, component: keyof RealSpectrum) => value + timeFilter * (
          state.previousFiltered[layer][component][index] - 2 * value + current[layer][component][index])
        return {
          real: spectrum.real.map((value, index) => filtered(value, index, 'real')),
          imaginary: spectrum.imaginary.map((value, index) => filtered(value, index, 'imaginary')),
        }
      }),
    }
  }

  return { readSpecificHumidity, readStockDynamics, transportTendency, predict, completeForecast, completeGpuForecast, writebackSource, finish }
}
