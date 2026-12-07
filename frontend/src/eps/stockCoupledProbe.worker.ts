import { createStockDay, stockReportDayS } from './stockCoupledDiagnostics'
import type { StockCoupledState } from './stockCoupledStep'
import { createT21WebGpuTransform } from './spectralWebGpu'
import { prepareStockComparisonRun, type StockCoupledWorkerInput } from './stockCoupledProbe'
import { solveStockLongwaveColumn, type StockLongwaveBatch } from './stockLongwave'
import { createStockColumnWebGpu, createStockLongwaveWebGpu, createStockRadiationWebGpu } from './stockLongwaveWebGpu'
import { solveStockColumnShortwave, solveStockRadiationColumn, type StockRadiationBatch, type StockRadiationFluxes } from './stockRadiation'
import type { DryCoreConfig } from './dryCore'
import { advanceStockRainColumns, prepareStockColumnBoundary } from './stockColumnStep'
import type { StockGpuColumnBatch } from './stockColumnWebGpu'
import { stockLayerHeatCapacityJPerM2K, stockSublimationHeatJPerKg, stockVaporizationHeatJPerKg } from './stockThermodynamics'
import { createStockAdiabaticWebGpu, type StockGpuAtmosphere } from './stockAdiabaticWebGpu'
import { createT21StockAtmosphereStep } from './stockAtmosphereStep'
import { SIGMA_LAYER_WIDTH } from './sigmaColumn'
import { stockGpuMaxBatchSteps } from './stockColumnWebGpu'
import { createStockCoupledWebGpu } from './stockCoupledWebGpu'
import { createStockSurfaceWebGpu } from './stockSurfaceWebGpu'
import { createStockOceanIceWebGpu } from './stockOceanIceWebGpu'
import type { RealSpectrum } from './spectralTransform'

type WaveFlux = StockRadiationFluxes['longwave'] | StockRadiationFluxes['shortwave']

/** Track the maximum error of each interface, surface and layer flux diagnostic. */
function createFluxComparison() {
  const maxAbsoluteErrorWPerM2 = { upward: 0, downward: 0, surface: 0, top: 0, layerHeating: 0 }
  /** Compare both flux directions and the heating derived from them. */
  function add(cpu: WaveFlux, gpu: WaveFlux) {
    const e = maxAbsoluteErrorWPerM2
    e.surface = Math.max(e.surface, Math.abs(gpu.surfaceHeatingWPerM2 - cpu.surfaceHeatingWPerM2))
    e.top = Math.max(e.top, Math.abs(gpu.netDownwardWPerM2[0] - cpu.netDownwardWPerM2[0]))
    for (const [level, upward] of cpu.upwardWPerM2.entries()) {
      e.upward = Math.max(e.upward, Math.abs(gpu.upwardWPerM2[level] - upward))
      e.downward = Math.max(e.downward, Math.abs(gpu.downwardWPerM2[level] - cpu.downwardWPerM2[level]))
    }
    for (const [level, heating] of cpu.layerHeatingWPerM2.entries()) {
      e.layerHeating = Math.max(e.layerHeating, Math.abs(gpu.layerHeatingWPerM2[level] - heating))
    }
  }
  return { add, errors: maxAbsoluteErrorWPerM2 }
}

/** Measure a longwave batch against the same columns, then evaluate shortwave on the CPU. */
function measureLongwave(solve: StockLongwaveBatch, compare: boolean) {
  const flux = createFluxComparison()
  const comparison = compare ? { cpuMilliseconds: 0, maxAbsoluteErrorWPerM2: flux.errors } : undefined
  const report = { batches: 0, columns: 0, gpuMilliseconds: 0, comparison }
  const advance: StockRadiationBatch = async columns => {
    const thermal = columns.map(column => column.thermalColumn)
    const started = performance.now()
    const result = await solve(thermal)
    report.gpuMilliseconds += performance.now() - started
    report.batches++
    report.columns += columns.length
    if (comparison) {
      const cpuStarted = performance.now()
      const reference = thermal.map(solveStockLongwaveColumn)
      comparison.cpuMilliseconds += performance.now() - cpuStarted
      for (const [point, cpu] of reference.entries()) flux.add(cpu, result[point])
    }
    return columns.map((column, point) => ({ longwave: result[point], shortwave: solveStockColumnShortwave(column) }))
  }
  return { advance, report }
}

/** Measure shared radiation and optionally replay the identical inputs on the CPU. */
function measureRadiation(solve: StockRadiationBatch, compare: boolean) {
  const longwave = createFluxComparison()
  const shortwave = createFluxComparison()
  const comparison = compare ? { cpuMilliseconds: 0,
    maxAbsoluteErrorWPerM2: { longwave: longwave.errors, shortwave: shortwave.errors } } : undefined
  const report = { batches: 0, columns: 0, gpuMilliseconds: 0, comparison }
  const advance: StockRadiationBatch = async columns => {
    const started = performance.now()
    const result = await solve(columns)
    report.gpuMilliseconds += performance.now() - started
    report.batches++
    report.columns += columns.length
    if (comparison) {
      const cpuStarted = performance.now()
      const reference = columns.map(solveStockRadiationColumn)
      comparison.cpuMilliseconds += performance.now() - cpuStarted
      for (const [point, cpu] of reference.entries()) {
        longwave.add(cpu.longwave, result[point].longwave)
        shortwave.add(cpu.shortwave, result[point].shortwave)
      }
    }
    return result
  }
  return { advance, report }
}

/** Compare the GPU column tendencies with CPU physics using the same resolved radiation. */
function measureColumns(solve: StockGpuColumnBatch, config: DryCoreConfig, compare: boolean) {
  const fields = ['temperatureK', 'specificHumidityKgPerKg', 'windMPerS', 'sensibleHeatWPerM2', 'latentHeatWPerM2',
    'evaporationKgPerM2PerS', 'airTemperature2MK', 'precipitationKgPerM2PerS', 'snowfallKgPerM2PerS', 'cloudFraction',
    'cloudLiquidMassFraction'] as const
  type Field = typeof fields[number]
  const errors = Object.fromEntries(fields.map(name => [name, { max: 0, point: 0, layer: 0, squares: 0, count: 0 }])) as
    Record<Field, { max: number; point: number; layer: number; squares: number; count: number }>
  const report = { batches: 0, columns: 0, gpuMilliseconds: 0, cpuMilliseconds: 0, dryAdjustmentAborts: 0 }
  /** Accumulate the size and location of each field's largest difference and its squared error. */
  function check(name: Field, actual: Float64Array, expected: Float64Array, layer = 0) {
    const error = errors[name]
    for (let point = 0; point < actual.length; point++) {
      const delta = Math.abs(actual[point] - expected[point])
      if (delta > error.max) {
        error.max = delta
        error.point = point
        error.layer = layer
      }
      error.squares += delta * delta
    }
    error.count += actual.length
  }
  const advance: StockGpuColumnBatch = async state => {
    const started = performance.now()
    const gpu = await solve(compare ? { ...state, captureHeating: true } : state)
    report.gpuMilliseconds += performance.now() - started
    report.batches++
    report.columns += state.surfaces.length
    report.dryAdjustmentAborts += Number(gpu.dryAdjustmentAborted)
    if (!compare) return gpu
    const { prediction, surfaces, surfaceStepS, cloudSettings } = state
    const heating = gpu.heatingWPerM2
    if (!heating) throw new Error('GPU column replay requires captured layer heating')
    const heat = prediction.specificHumidityKgPerKg.map((level, layer) => level.map((q, point) => {
      const capacity = stockLayerHeatCapacityJPerM2K(prediction.adiabaticGrid.surfacePressurePa[point], config.gravityMPerS2,
        config.specificHeatJPerKgK, q)
      return heating[layer][point] / capacity * prediction.clock.physicalSpanS
    }))
    const cpuStarted = performance.now()
    const prepared = prepareStockColumnBoundary(prediction, config, surfaces, surfaceStepS)
    const cpu = advanceStockRainColumns(prediction, config, prepared, heat, cloudSettings)
    report.cpuMilliseconds += performance.now() - cpuStarted
    if ('gpuColumnWriteback' in gpu.column) throw new Error('Stock column replay requires host dry fields')
    for (const [layer, actual] of gpu.column.temperatureK.entries()) {
      check('temperatureK', actual, cpu.column.temperatureK[layer], layer)
      check('specificHumidityKgPerKg', gpu.column.specificHumidityKgPerKg[layer], cpu.column.specificHumidityKgPerKg[layer], layer)
      check('windMPerS', gpu.column.windMPerS[layer].east, cpu.column.windMPerS[layer].east, layer)
      check('windMPerS', gpu.column.windMPerS[layer].north, cpu.column.windMPerS[layer].north, layer)
      check('cloudFraction', gpu.radiationCloudHistory.layerFraction[layer], cpu.radiationCloudHistory.layerFraction[layer], layer)
      check('cloudLiquidMassFraction', gpu.radiationCloudHistory.liquidMassFraction[layer], cpu.radiationCloudHistory.liquidMassFraction[layer], layer)
    }
    check('sensibleHeatWPerM2', gpu.surface.sensibleHeatToAirWPerM2, prepared.surface.sensibleHeatToAirWPerM2)
    check('latentHeatWPerM2', gpu.surface.latentHeatToAirWPerM2, prepared.surface.latentHeatToAirWPerM2)
    check('evaporationKgPerM2PerS', gpu.surface.evaporationKgPerM2PerS, prepared.surface.evaporationKgPerM2PerS)
    check('airTemperature2MK', gpu.surface.airTemperature2MK, prepared.surface.airTemperature2MK)
    check('precipitationKgPerM2PerS', gpu.precipitation.convectiveKgPerM2PerS, cpu.precipitation.convectiveKgPerM2PerS)
    check('precipitationKgPerM2PerS', gpu.precipitation.stratiformKgPerM2PerS, cpu.precipitation.stratiformKgPerM2PerS)
    check('snowfallKgPerM2PerS', gpu.precipitation.snowfallKgPerM2PerS, cpu.precipitation.snowfallKgPerM2PerS)
    return gpu
  }
  return { advance,
    /** Summarize the optional same-input replay in each field's physical units. */
    summarize: () => ({ ...report, comparison: compare ? Object.fromEntries(fields.map(name => {
      const { max, point, layer, squares, count } = errors[name]
      return [name, { max, point, layer, rms: Math.sqrt(squares / count) }]
    })) : undefined }) }
}

/** Time the full adiabatic handoff and optionally compare it with the CPU on the same input. */
function measureAdiabatic(solve: StockGpuAtmosphere, reference?: StockGpuAtmosphere) {
  const report = { batches: 0, gpuMilliseconds: 0, cpuMilliseconds: 0,
    projectionBatches: 0, projectionGpuMilliseconds: 0, projectionCpuMilliseconds: 0, forecastBatches: 0, forecastGpuMilliseconds: 0,
    dissipationBatches: 0, dissipationGpuMilliseconds: 0, dissipationCpuMilliseconds: 0,
    writebackBatches: 0, writebackGpuMilliseconds: 0, vaporRepairReplays: 0, maxVaporRepairMassDifferenceKgPerM2: 0 }
  const errors = new Map<string, { maximum: number; squaredDifference: number; squaredReference: number; count: number }>()
  /** Accumulate the maximum and squared differences for one named field. */
  function compare(name: string, gpu: Float64Array, cpu: Float64Array) {
    const error = errors.get(name) ?? { maximum: 0, squaredDifference: 0, squaredReference: 0, count: 0 }
    for (let index = 0; index < cpu.length; index++) {
      const difference = Math.abs(gpu[index] - cpu[index])
      error.maximum = Math.max(error.maximum, difference)
      error.squaredDifference += difference * difference
      error.squaredReference += cpu[index] * cpu[index]
    }
    error.count += cpu.length
    errors.set(name, error)
  }
  /** Compare the real and imaginary parts under the same diagnostic field name. */
  function compareSpectrum(name: string, gpu: RealSpectrum, cpu: RealSpectrum) {
    compare(name, gpu.real, cpu.real)
    compare(name, gpu.imaginary, cpu.imaginary)
  }
  const prepare: StockGpuAtmosphere['prepare'] = async (dry, vapor) => {
    const started = performance.now()
    const gpu = await solve.prepare(dry, vapor)
    report.gpuMilliseconds += performance.now() - started
    report.batches++
    if (!reference) return gpu
    const cpuStarted = performance.now()
    const cpu = await reference.prepare(dry, vapor)
    report.cpuMilliseconds += performance.now() - cpuStarted
    compareSpectrum('logPressureTendencyPerS', gpu.tendency.logSurfacePressureRatio, cpu.tendency.logSurfacePressureRatio)
    for (const [level, layer] of cpu.tendency.layers.entries()) {
      const computed = gpu.tendency.layers[level]
      compareSpectrum('temperatureTendencyKPerS', computed.temperatureAnomalyK, layer.temperatureAnomalyK)
      compareSpectrum('divergenceTendencyPerS2', computed.divergence, layer.divergence)
      compareSpectrum('vorticityTendencyPerS2', computed.vorticity, layer.vorticity)
      compareSpectrum('vaporTendencyPerS', gpu.transportRates[level], cpu.transportRates[level])
      compare('scaledVapor', gpu.signedScaledHumidity[level], cpu.signedScaledHumidity[level])
      compare('windMPerS', gpu.windsMPerS[level].east, cpu.windsMPerS[level].east)
      compare('windMPerS', gpu.windsMPerS[level].north, cpu.windsMPerS[level].north)
    }
    for (const [face, velocity] of cpu.downwardSigmaVelocityPerS.entries()) {
      compare('sigmaVelocityPerS', gpu.downwardSigmaVelocityPerS[face], velocity)
    }
    return gpu
  }
  /** Time and optionally replay the same physics-to-spectrum writeback. */
  const projectColumn: StockGpuAtmosphere['projectColumn'] = async input => {
    const started = performance.now()
    const gpu = await solve.projectColumn(input)
    report.projectionGpuMilliseconds += performance.now() - started
    report.projectionBatches++
    if (reference) {
      const cpuStarted = performance.now()
      const cpu = await reference.projectColumn(input)
      report.projectionCpuMilliseconds += performance.now() - cpuStarted
      for (const [level, layer] of cpu.dry.entries()) {
        compareSpectrum('columnTemperatureTendencyKPerS', gpu.dry[level].temperatureAnomalyK, layer.temperatureAnomalyK)
        compareSpectrum('columnVorticityTendencyPerS2', gpu.dry[level].vorticity, layer.vorticity)
        compareSpectrum('columnDivergenceTendencyPerS2', gpu.dry[level].divergence, layer.divergence)
        compareSpectrum('columnVaporTendencyPerS', gpu.vapor[level], cpu.vapor[level])
      }
    }
    return gpu
  }
  const forecast = solve.forecast
  const timedForecast: StockGpuAtmosphere['forecast'] = forecast && (async (dry, vapor, spanS, physicalSpanS) => {
    const started = performance.now()
    const result = await forecast(dry, vapor, spanS, physicalSpanS)
    report.forecastBatches++
    report.forecastGpuMilliseconds += performance.now() - started
    return result
  })
  const dissipation = solve.dissipation
  /** Time the same-input conversion of momentum increments to atmospheric heat. */
  const timedDissipation: StockGpuAtmosphere['dissipation'] = dissipation && (async input => {
    const started = performance.now()
    const gpu = await dissipation(input)
    report.dissipationBatches++
    report.dissipationGpuMilliseconds += performance.now() - started
    if (reference?.dissipation) {
      const cpuStarted = performance.now()
      const cpu = await reference.dissipation(input)
      report.dissipationCpuMilliseconds += performance.now() - cpuStarted
      for (const [level, layer] of cpu.entries()) {
        compareSpectrum('dragHeatingKPerS', gpu[level].dragKPerS, layer.dragKPerS)
        compareSpectrum('diffusionHeatingKPerS', gpu[level].diffusionKPerS, layer.diffusionKPerS)
      }
    }
    return gpu
  })
  const finish = solve.finish
  const timedFinish: StockGpuAtmosphere['finish'] = finish && (async input => {
    const started = performance.now()
    const result = await finish(input)
    report.writebackBatches++
    report.writebackGpuMilliseconds += performance.now() - started
    return result
  })
  const checkVaporRepair: StockGpuAtmosphere['checkVaporRepair'] = (actual, expected, massDifferenceKgPerM2) => {
    report.vaporRepairReplays++
    compare('vaporRepair_pressure', actual.pressure, expected.pressure)
    report.maxVaporRepairMassDifferenceKgPerM2 = Math.max(report.maxVaporRepairMassDifferenceKgPerM2, Math.abs(massDifferenceKgPerM2))
    for (const field of ['humidity', 'repair', 'supply'] as const) {
      for (const [layer, plane] of expected[field].entries()) compare(`vaporRepair_${field}`, actual[field][layer], plane)
    }
  }
  return { advance: { prepare, projectColumn, forecast: timedForecast, dissipation: timedDissipation, finish: timedFinish, checkVaporRepair },
    /** Report timings and errors accumulated across every paired invocation. */
    summarize: () => ({ ...report, ...(errors.size > 0 && { comparison: Object.fromEntries([...errors].map(([name, error]) => [name, {
      maxAbs: error.maximum, rms: Math.sqrt(error.squaredDifference / error.count),
      relativeRms: error.squaredReference > 0 ? Math.sqrt(error.squaredDifference / error.squaredReference) : null,
    }])) }) }) }
}

/** Send the complete daily report and checkpoint to the host and wait for receipt. */
async function writeDay(day: number, checkpointText: string, sample: { readonly day: number }, adapter: object) {
  const channel = new MessageChannel()
  try {
    await new Promise<void>((done, fail) => {
      /** Resolve checkpoint persistence on the host's empty acknowledgement and reject an error response. */
      channel.port1.onmessage = ({ data }) => data === null ? done() : fail(new Error('Host did not acknowledge the stock checkpoint'))
      self.postMessage({ day, checkpointText, sample, adapter }, { transfer: [channel.port2] })
    })
  } finally {
    channel.port1.close()
  }
}

/** Run the paired stock integration on the hardware adapter and return diagnostics or a failure. */
self.onmessage = async (event: MessageEvent<StockCoupledWorkerInput>) => {
  try {
    const request = event.data
    if (request.start !== 'cold' && request.start !== 'resume' && (request.start !== 'warm' || !request.warmStartSha256)) {
      throw new TypeError('Expected a cold, warm or checkpoint resume request')
    }
    const modes = [request.longwaveBackend, request.radiationBackend, request.columnBackend].filter(mode => mode !== undefined)
    if (modes.length > 1 || modes.some(mode => mode !== 'webgpu' && mode !== 'compare')) {
      throw new TypeError('Expected one WebGPU radiation or column probe mode')
    }
    if (request.adiabaticBackend !== undefined && request.adiabaticBackend !== 'webgpu' && request.adiabaticBackend !== 'compare') {
      throw new TypeError('Expected a WebGPU adiabatic probe mode')
    }
    if (request.vaporRepairBackend !== undefined && (request.adiabaticBackend !== 'webgpu'
      || (request.vaporRepairBackend !== 'compare' && request.vaporRepairBackend !== 'webgpu')
      || (request.vaporRepairBackend === 'webgpu' && request.columnBackend !== 'webgpu'))) {
      throw new TypeError('Stock GPU vapor repair requires the corresponding WebGPU atmosphere and column backends')
    }
    if (request.oceanIceBackend !== undefined && request.oceanIceBackend !== 'compare') {
      throw new TypeError('Expected a stock ocean and sea-ice replay')
    }
    if (request.surfaceBackend !== undefined && ((request.surfaceBackend !== 'compare' && request.surfaceBackend !== 'webgpu')
      || (request.surfaceBackend === 'webgpu' && request.vaporRepairBackend !== 'webgpu'))) {
      throw new TypeError('Stock GPU surface requires the resident WebGPU vapor path')
    }
    const run = await prepareStockComparisonRun(request)
    const daily = request.run && 'days' in request.run ? request.run : undefined
    const { clock } = run.inputs
    const stepsPerDay = stockReportDayS / clock.nominalStepS
    if (request.dailyEnergy !== undefined && (request.dailyEnergy !== 'window' || !daily)) {
      throw new RangeError('Window energy reporting requires a stock daily integration')
    }
    const batchSteps = request.batchSteps
    if (batchSteps !== undefined && (request.dailyEnergy !== undefined || !Number.isSafeInteger(batchSteps) || batchSteps < 1 || batchSteps > stockGpuMaxBatchSteps
      || request.surfaceBackend !== 'webgpu')) {
      throw new RangeError('Stock GPU batching requires the resident surface path and at most 32 steps per command buffer')
    }
    const steps = request.run && 'steps' in request.run ? request.run.steps : 1
    if (!Number.isSafeInteger(steps) || steps < 1 || steps > 4096 || (daily && (!Number.isSafeInteger(stepsPerDay) || stepsPerDay < 2
      || !Number.isSafeInteger(daily.days) || !Number.isSafeInteger(daily.savedDay) || daily.savedDay < 0 || daily.days < 1
      || daily.days < daily.savedDay || !Number.isSafeInteger(daily.days * stockReportDayS)
      || request.start === 'resume' || Boolean(daily.savedCheckpoint) !== (daily.savedDay > 0)))) {
      throw new RangeError('Invalid stock integration horizon or checkpoint window')
    }
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' })
    if (!adapter || adapter.info.isFallbackAdapter !== false) throw new Error('Stock coupled probe requires a non-fallback WebGPU adapter')
    const { vendor, architecture, device: name, description, isFallbackAdapter } = adapter.info
    const adapterInfo = { vendor, architecture, name, description, isFallbackAdapter }
    if (daily?.savedCheckpoint && JSON.stringify(daily.adapter) !== JSON.stringify(adapterInfo)) {
      throw new Error('Stock checkpoint WebGPU adapter does not match')
    }
    const device = await adapter.requestDevice()
    try {
      const spectral = await createT21WebGpuTransform(device, run.parameters.radiusM, 'stock')
      let releaseRadiation: (() => void) | undefined
      let releaseAdiabatic: (() => void) | undefined
      let releaseOcean: (() => void) | undefined
      let releaseSurface: (() => void) | undefined
      try {
        const oceanProbe = request.oceanIceBackend === 'compare' ? await createStockOceanIceWebGpu(device, run.oceanConfig) : undefined
        releaseOcean = oceanProbe?.destroy
        const gpuSurface = request.surfaceBackend ? await createStockSurfaceWebGpu(device, run.grid, run.parameters, run.surfaceConfig) : undefined
        releaseSurface = gpuSurface?.destroy
        let timedLongwave: ReturnType<typeof measureLongwave> | undefined
        let timedRadiation: ReturnType<typeof measureRadiation> | undefined
        let timedColumns: ReturnType<typeof measureColumns> | undefined
        let residentColumns: Awaited<ReturnType<typeof createStockColumnWebGpu>>['batched']
        let residentAtmosphere: Awaited<ReturnType<typeof createStockAdiabaticWebGpu>>['batched']
        if (request.columnBackend) {
          const columns = await createStockColumnWebGpu(device, run.grid.points, run.parameters, request.adiabaticBackend === 'webgpu'
            && request.columnBackend === 'webgpu')
          releaseRadiation = columns.destroy
          residentColumns = columns.batched
          timedColumns = measureColumns(columns.solve, run.parameters, request.columnBackend === 'compare')
        } else if (request.radiationBackend) {
          const radiation = await createStockRadiationWebGpu(device, run.grid.points)
          releaseRadiation = radiation.destroy
          timedRadiation = measureRadiation(radiation.solve, request.radiationBackend === 'compare')
        } else if (request.longwaveBackend) {
          const longwave = await createStockLongwaveWebGpu(device, run.grid.points)
          releaseRadiation = longwave.destroy
          timedLongwave = measureLongwave(longwave.solve, request.longwaveBackend === 'compare')
        }
        let timedAdiabatic: ReturnType<typeof measureAdiabatic> | undefined
        if (request.adiabaticBackend) {
          const gpu = await createStockAdiabaticWebGpu(device, run.parameters, run.terrain, request.vaporRepairBackend)
          releaseAdiabatic = gpu.destroy
          residentAtmosphere = gpu.batched
          const reference = request.adiabaticBackend === 'compare'
            ? createT21StockAtmosphereStep(run.parameters, run.terrain) : undefined
          timedAdiabatic = measureAdiabatic({ prepare: gpu.solve, projectColumn: gpu.projectColumn, dissipation: gpu.dissipation,
            ...(request.adiabaticBackend === 'webgpu' && { forecast: gpu.forecast, finish: gpu.finish }) },
            reference && { prepare: reference.replayAdiabatic, projectColumn: reference.replayColumnProjection,
              dissipation: reference.replayDissipation })
        }
        const coupled = run.couple(spectral, (timedRadiation ?? timedLongwave)?.advance, timedColumns?.advance, timedAdiabatic?.advance,
          request.surfaceBackend === 'webgpu' ? gpuSurface : undefined)
        let pending = request.start === 'cold' && !daily?.savedCheckpoint
          ? await coupled.advanceColdStart(run.coldInitialState()) : undefined
        const startupWater = pending?.startup.map(step => step.air.water)
        let state: StockCoupledState = (pending && pending.startup[pending.startup.length - 1]?.state)
          ?? run.decode(daily?.savedCheckpoint ?? (request.start === 'cold' ? '' : request.checkpoint))
        if (daily && state.elapsedS !== daily.savedDay * stockReportDayS) throw new Error('Stock checkpoint is not at the start of the expected day')
        if (batchSteps !== undefined) {
          if (!residentAtmosphere || !residentColumns || !gpuSurface) throw new Error('GPU device or inputs do not support the resident stock batch')
          const started = performance.now()
          // The first formal cold step includes the reference average of the three preheating fluxes.
          if (pending) state = pending.first.state
          const initial = state
          const remaining = steps - Number(Boolean(pending))
          const batch = daily || remaining > 0 ? createStockCoupledWebGpu(device, clock, state, residentAtmosphere, residentColumns,
            gpuSurface.batched, run.radiationConstants(), run.cloudSettings(), run.landMask, run.sunlight) : undefined
          const waterFactor = run.parameters.referencePressurePa * SIGMA_LAYER_WIDTH / (run.parameters.gravityMPerS2 * Math.sqrt(4 * Math.PI))
          /** Reconstruct the global inventory from pressure-weighted mean modes. */
          const inventory = (spectra: StockCoupledState['atmosphere']['vapor']['current']) =>
            spectra.reduce((sum, spectrum) => sum + spectrum.real[0], 0) * waterFactor
          /** Close the window using the two leapfrog levels and independent surface water fluxes. */
          const waterBudget = (before: StockCoupledState, after: StockCoupledState) => {
            const startingWaterKgPerM2 = inventory(before.atmosphere.vapor.current)
            const endingWaterKgPerM2 = inventory(after.atmosphere.vapor.current)
            const startingPairMeanKgPerM2 = (startingWaterKgPerM2 + inventory(before.atmosphere.vapor.previousFiltered)) / 2
            const endingPairMeanKgPerM2 = (endingWaterKgPerM2 + inventory(after.atmosphere.vapor.previousFiltered)) / 2
            const ledger = batch?.report.water
            const surfaceFlux = batch?.report.surface
            const surfaceExchangeKgPerM2 = surfaceFlux ? surfaceFlux.evaporationKgPerM2 - surfaceFlux.precipitationKgPerM2 : 0
            const clockAdjustedExchange = surfaceExchangeKgPerM2 * (clock.spectralStepS / clock.nominalStepS)
            const gpuSource = ledger ? ledger.spectralSourceKgPerM2 / 2 + ledger.filterPairSourceKgPerM2 : 0
            const pairChange = endingPairMeanKgPerM2 - startingPairMeanKgPerM2
            return { startingWaterKgPerM2, endingWaterKgPerM2, startingPairMeanKgPerM2, endingPairMeanKgPerM2, surfaceExchangeKgPerM2,
              residualKgPerM2: pairChange - gpuSource,
              surfaceExchangeResidualKgPerM2: (ledger ? (ledger.spectralSourceKgPerM2 - ledger.repairKgPerM2) / 2 : 0) - clockAdjustedExchange }
          }
          /** Compare both leapfrog energy inventories with the integrated boundary heat and vapor repair. */
          const energyBudget = (before: StockCoupledState, after: StockCoupledState) => {
            if (!batch) return undefined
            const energy = ({ atmosphere: { dry, vapor } }: StockCoupledState) =>
              (run.readEnergy.readState(dry.current, vapor.current).totalJPerM2
                + run.readEnergy.readState(dry.previousFiltered, vapor.previousFiltered).totalJPerM2) / 2
            const { surface: flux, water: ledger } = batch.report
            const radiativeAndSurfaceFluxJPerM2 = flux.netTopHeatJPerM2 - flux.netSurfaceHeatJPerM2
            const snowfallPhaseExportJPerM2 = (stockSublimationHeatJPerKg - stockVaporizationHeatJPerKg) * flux.snowfallKgPerM2
            const surfaceSublimationPhaseAdjustmentJPerM2 = stockVaporizationHeatJPerKg * flux.evaporationKgPerM2 - flux.surfaceLatentHeatJPerM2
            const externalInputJPerM2 = (radiativeAndSurfaceFluxJPerM2 + snowfallPhaseExportJPerM2 + surfaceSublimationPhaseAdjustmentJPerM2)
              * clock.spectralStepS / clock.nominalStepS
            const humidityRepairLatentJPerM2 = ledger.repairKgPerM2 * stockVaporizationHeatJPerKg / 2
            const changeJPerM2 = energy(after) - energy(before)
            return { changeJPerM2, externalInputJPerM2, radiativeAndSurfaceFluxJPerM2, snowfallPhaseExportJPerM2,
              surfaceSublimationPhaseAdjustmentJPerM2, humidityRepairLatentJPerM2,
              changeMinusExternalAndRepairJPerM2: changeJPerM2 - externalInputJPerM2 - humidityRepairLatentJPerM2 }
          }
          /** Advance resident batches until the requested regular-step boundary. */
          const advanceWindow = async (count: number, queuedSubmissions = 1) => {
            if (batch) {
              const bound = batchSteps * queuedSubmissions
              for (let completed = 0; completed < count; completed += bound) {
                state = await batch.advance(Math.min(bound, count - completed), batchSteps)
              }
            }
          }
          let water
          let atmosphereEnergy
          let integrationMilliseconds = 0
          if (daily && batch) {
            const oceanArea = run.areaMean(Float64Array.from(run.landMask, land => Number(!land)))
            for (let day = daily.savedDay + 1; day <= daily.days; day++) {
              const before = state
              batch.resetBudget()
              const untilS = day * stockReportDayS
              const integrationStarted = performance.now()
              await advanceWindow((untilS - state.elapsedS) / clock.nominalStepS, 12)
              integrationMilliseconds += performance.now() - integrationStarted
              water = waterBudget(before, state)
              atmosphereEnergy = energyBudget(before, state)
              const elapsedS = state.elapsedS - before.elapsedS
              const ocean = state.surface.ocean
              const oceanMean = (field: Float64Array) => oceanArea > 0
                ? run.areaMean(field.map((value, point) => run.landMask[point] ? 0 : value)) / oceanArea : undefined
              const sample = { day, format: 'stock-gpu-batch-daily-v1',
                window: { fromElapsedS: before.elapsedS, untilElapsedS: state.elapsedS },
                water, atmosphereEnergy, surface: batch.report.surface, atmosphere: batch.report.water,
                netTopRadiationWPerM2: batch.report.surface.netTopHeatJPerM2 / elapsedS,
                netSurfaceHeatWPerM2: batch.report.surface.netSurfaceHeatJPerM2 / elapsedS,
                endOfDay: { oceanMixedLayerTemperatureK: oceanMean(ocean.mixedLayerTemperatureK),
                  oceanSeaIceFraction: oceanMean(ocean.atmosphereIceFraction) } }
              await writeDay(day, run.encode(state), sample, adapterInfo)
            }
          } else {
            await advanceWindow(remaining)
            integrationMilliseconds = performance.now() - started
            water = waterBudget(initial, state)
            atmosphereEnergy = energyBudget(initial, state)
          }
          self.postMessage({ ...(daily ? { completedDays: daily.days, resumedDay: daily.savedDay } : { checkpoint: run.encode(state) }),
            adapter: adapterInfo, spectralReadbacks: spectral.readbackCount, startupWater, integrationMilliseconds,
            gpuBatch: { batchSteps, submissions: 0, formalSteps: 0, ...batch?.report }, water, atmosphereEnergy })
          return
        }
        let integrationMilliseconds = 0
        let maxColumnWaterBudgetResidualKgPerM2 = 0
        const oceanIceReplay = { replays: 0, columnsWithIce: 0, maximumMixedLayerHeatResidualJPerM2: 0, maximumIceSnowResidualKgPerM2: 0,
          maximumAbsDifference: {} as Record<string, number> }
        const surfaceReplay = { replays: 0, maximumLandHeatResidualJPerM2: 0, maximumRiverBudgetResidualKgPerM2: 0,
          maximumAbsDifference: {} as Record<string, number> }
        /** Accumulate a paired surface replay difference. */
        const checkSurfaceValue = (name: string, actual: number, reference: number) => {
          surfaceReplay.maximumAbsDifference[name] = Math.max(surfaceReplay.maximumAbsDifference[name] ?? 0, Math.abs(actual - reference))
        }
        /** Compare every value of a surface field from the fixed-flux GPU ocean replay. */
        const checkOceanField = (name: string, before: Float64Array, actual: Float64Array) => {
          let maximum = oceanIceReplay.maximumAbsDifference[name] ?? 0
          for (let point = 0; point < before.length; point++) maximum = Math.max(maximum, Math.abs(actual[point] - before[point]))
          oceanIceReplay.maximumAbsDifference[name] = maximum
        }
        /** Consume the cached first regular step if present and otherwise advance the retained coupled state. */
        const next = async () => {
          const started = performance.now()
          const result = pending?.first ?? await coupled.advance(state)
          integrationMilliseconds += performance.now() - started
          if (request.columnBackend === 'compare') {
            const { evaporationKgPerM2PerS } = result.columns.surface
            const { convectiveKgPerM2PerS, stratiformKgPerM2PerS } = result.columns.precipitation
            const netExchange = run.areaMean(evaporationKgPerM2PerS.map((evaporation, point) =>
              evaporation - convectiveKgPerM2PerS[point] - stratiformKgPerM2PerS[point]))
            const budget = result.air.water.physicalColumnSourceKgPerM2 - netExchange * result.energyHandoff.clock.physicalSpanS
            maxColumnWaterBudgetResidualKgPerM2 = Math.max(maxColumnWaterBudgetResidualKgPerM2, Math.abs(budget))
          }
          if (gpuSurface && request.surfaceBackend === 'compare' && !pending && result.ground.ocean) {
            const actual = await gpuSurface.advance(state.surface, { pressurePa: result.energyHandoff.adiabaticGrid.surfacePressurePa,
              ...result.columns.surface, ...result.columns.precipitation })
            surfaceReplay.replays++
            surfaceReplay.maximumLandHeatResidualJPerM2 = Math.max(surfaceReplay.maximumLandHeatResidualJPerM2, actual.maximumLandHeatResidualJPerM2)
            const expected = result.ground
            const residual = actual.state.riverWaterKgPerM2.map((water, point) => water + actual.oceanRunoffKgPerM2[point]
              - state.surface.riverWaterKgPerM2[point] - actual.runoffFromSoilKgPerM2[point])
            surfaceReplay.maximumRiverBudgetResidualKgPerM2 = Math.max(surfaceReplay.maximumRiverBudgetResidualKgPerM2, Math.abs(run.areaMean(residual)))
            for (const [point, land] of actual.state.land.entries()) {
              const initial = expected.state.land[point]
              if (land && initial) {
                checkSurfaceValue('landSkinK', land.skinTemperatureK, initial.skinTemperatureK)
                checkSurfaceValue('soilWaterKgPerM2', land.soilWaterKgPerM2, initial.soilWaterKgPerM2)
                checkSurfaceValue('landSnowKgPerM2', land.snowWaterKgPerM2, initial.snowWaterKgPerM2)
                for (const [level, temperature] of land.soilTemperatureK.entries()) {
                  checkSurfaceValue('soilTemperatureK', temperature, initial.soilTemperatureK[level])
                }
              }
              checkSurfaceValue('riverWaterKgPerM2', actual.state.riverWaterKgPerM2[point], expected.state.riverWaterKgPerM2[point])
              checkSurfaceValue('oceanRunoffKgPerM2', actual.oceanRunoffKgPerM2[point], expected.oceanRunoffKgPerM2[point])
              const exchange = actual.state.exchange[point]
              const reference = expected.state.exchange[point]
              for (const field of ['skinTemperatureK', 'saturationSpecificHumidityKgPerKg', 'wetness', 'roughnessM'] as const) {
                checkSurfaceValue(field, exchange[field], reference[field])
              }
              checkSurfaceValue('visibleAlbedo', exchange.albedo[0], reference.albedo[0])
              checkSurfaceValue('nearInfraredAlbedo', exchange.albedo[1], reference.albedo[1])
            }
          }
          if (oceanProbe && !pending && result.ground.ocean) {
            const expected = result.ground.ocean
            const actual = await oceanProbe.replay(state.surface.ocean, { netSurfaceHeatWPerM2: result.columns.surface.netSurfaceHeatWPerM2,
              snowfallKgPerM2PerS: result.columns.precipitation.snowfallKgPerM2PerS })
            oceanIceReplay.replays++
            oceanIceReplay.maximumMixedLayerHeatResidualJPerM2 = Math.max(oceanIceReplay.maximumMixedLayerHeatResidualJPerM2,
              actual.maximumMixedLayerHeatResidualJPerM2)
            oceanIceReplay.maximumIceSnowResidualKgPerM2 = Math.max(oceanIceReplay.maximumIceSnowResidualKgPerM2,
              actual.maximumIceSnowResidualKgPerM2)
            for (const ice of state.surface.ocean.thicknessM) if (ice > 0) oceanIceReplay.columnsWithIce++
            for (const [name, values] of Object.entries(expected.state) as [keyof typeof expected.state, Float64Array][]) {
              checkOceanField(name, values, actual.state[name])
            }
            for (const name of ['oceanHeatWPerM2', 'limitedIceHeatWPerM2', 'snowMeltKgPerM2', 'floodedSnowKgPerM2',
              'skinHeatStorageWPerM2', 'cutoffIceHeatJPerM2', 'thinIceAdditionalHeatJPerM2'] as const) {
              checkOceanField(name, expected[name], actual[name])
            }
          }
          pending = undefined
          state = result.state
          return result
        }
        let water
        if (daily) {
          for (let day = daily.savedDay + 1; day <= daily.days; day++) {
            const sample = createStockDay(run, clock, day, request.dailyEnergy)
            for (let step = 0; step < stepsPerDay; step++) {
              const before = state
              const result = await next()
              sample.add(before, result)
              water = result.air.water
            }
            await writeDay(day, run.encode(state), sample.finish(), adapterInfo)
          }
        } else {
          for (let step = 0; step < steps; step++) water = (await next()).air.water
        }
        self.postMessage({ ...(daily ? { completedDays: daily.days, resumedDay: daily.savedDay } : { checkpoint: run.encode(state) }),
          water, spectralReadbacks: spectral.readbackCount, startupWater, adapter: adapterInfo, integrationMilliseconds,
          ...(timedLongwave ? { longwave: { backend: request.longwaveBackend, ...timedLongwave.report } } : {}),
          ...(timedRadiation ? { radiation: { backend: request.radiationBackend, ...timedRadiation.report } } : {}),
          ...(timedColumns ? { columnsGpu: { backend: request.columnBackend, ...timedColumns.summarize(),
            ...(request.columnBackend === 'compare' ? { maxColumnWaterBudgetResidualKgPerM2 } : {}) } } : {}),
          ...(oceanProbe ? { oceanIceReplay } : {}),
          ...(request.surfaceBackend === 'compare' ? { surfaceReplay } : {}),
          ...(timedAdiabatic ? { adiabaticGpu: { backend: request.adiabaticBackend, ...timedAdiabatic.summarize() } } : {}) })
      } finally {
        releaseSurface?.()
        releaseOcean?.()
        releaseAdiabatic?.()
        releaseRadiation?.()
        spectral.destroy()
      }
    } finally {
      device.destroy()
    }
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) })
  }
}
