import { createEpsLiveClimate, epsFrameTemperatureK, validEpsPrecipitation, validEpsTemperature, type EpsLiveFrame, type EpsLiveRun, type EpsMonthlyFrame,
  type EpsMonthlySurfaceClimate } from '../playground/epsLiveClimate'
import { epsTrialBlocker } from './mapTrialParameters'
import { HELD_SUAREZ_CONFIG } from './heldSuarez'
import { dryProperties } from '../atmosphere/mixture'
import { epsCo2MassFraction } from './mapForcing'
import { SIGMA_LAYER_COUNT } from './sigmaColumn'
import { createT21SpectralTransform } from './spectralTransform'
import { regridEpsSurface, type EpsMapInput } from './mapSurface'
import { createT21WebGpuTransform } from './spectralWebGpu'
import { createStockRestAtmosphere } from './stockColdStart'
import { prepareStockComparisonRun } from './stockCoupledProbe'
import { createStockAdiabaticWebGpu } from './stockAdiabaticWebGpu'
import { createStockColumnWebGpu } from './stockLongwaveWebGpu'
import { createStockSurfaceWebGpu } from './stockSurfaceWebGpu'
import { createStockCoupledWebGpu } from './stockCoupledWebGpu'
import { stockMapDate, stockMapMonthAt, type StockMapMonth, type StockMapTimestepMinutes } from './stockMapCalendar'
import { createStockMapMonthlyWebGpu } from './stockMapMonthlyWebGpu'
import { encodeStockCoupledCheckpoint } from './stockCoupledCheckpoint'
import { stockMapMonthHistory, stockMapSolverVersion, type StockMapCheckpoint } from './stockMapCheckpoint'
import type { StockSpectralResolution } from './stockSpectralGrid'
import type { StockMapClimateReply } from './stockMapClimate.worker'
import { encodeEpsClimateArchive, epsMeshSourceSha256, isCompleteEpsYear } from './stockMapClimateArchive'
import { annualEpsEnergy, assessEpsBalance, epsEnergyYearLimit, validEpsEnergyFlux, type EpsBalance } from './stockMapBalance'
import { createEpsClimateMeans } from './stockMapClimateMeans'
import { defaultGcmInitialization, fixedGcmInitialization, validGcmInitialization,
  type GcmInitialization, type GcmInitializationStrategy } from './mapInitialization'
import { seawaterFreezingTemperatureK } from './seaIce'
import { epsMapDiagnosticValues, validEpsMapDiagnostics } from './mapDiagnostics'
import { stockMapColdDiagnostics } from './stockMapColdDiagnostics'
import { stockSeaLevelPressureReduction } from './stockSeaLevelPressure'
import type { WebGpuDevice } from '../compute/webGpuDevice'

const secondsPerDay = 86_400

/** Regrid the active world's surface and prepare the stock cold start. */
async function prepareMapClimate(input: EpsMapInput, secondsPerStep: number, strategy: GcmInitializationStrategy, restart?: StockMapCheckpoint) {
  const { surface: source, radiusM, gravityMPerS2, forcing } = input
  if (![radiusM, gravityMPerS2].every(value => Number.isFinite(value) && value > 0)) {
    throw new RangeError('EPS requires a positive radius and surface gravity')
  }
  const rotationPeriodS = forcing.rotationPeriodDays * secondsPerDay
  const stepsPerSolarDay = Math.round(rotationPeriodS / secondsPerStep)
  const stepsPerOrbit = Math.round(forcing.orbitalPeriodDays * secondsPerDay / secondsPerStep)
  const dry = forcing.dryComposition && dryProperties(forcing.dryComposition)
  const geometry = { ...HELD_SUAREZ_CONFIG, radiusM, gravityMPerS2,
    ...(dry && { gasConstantJPerKgK: dry.gasConstantJPerKgK, specificHeatJPerKgK: dry.specificHeatJPerKgK }),
    rotationRadPerS: 2 * Math.PI / rotationPeriodS, referencePressurePa: forcing.seaLevelPressurePa }
  const transform = createT21SpectralTransform(radiusM)
  const { mask, elevationM } = regridEpsSurface(source, transform.grid)
  let initialization: GcmInitialization = restart?.initialization ?? fixedGcmInitialization
  if (!restart && strategy === 'fast') {
    if (forcing.co2MoleFraction === 0 && !forcing.co2AssumedZero) {
      initialization = { ...fixedGcmInitialization, fallback: 'zeroCo2' }
    } else {
      const start = performance.now()
      const { estimateEpsInitialTemperatureK } = await import('./epsQuickTemperature')
      initialization = { strategy, temperatureK: estimateEpsInitialTemperatureK(input, transform.grid, mask, elevationM) }
      performance.measure('eps-fast-initial-temperature', { start, end: performance.now() })
    }
  }
  if (!validGcmInitialization(initialization)) throw new TypeError('Invalid EPS initialization in checkpoint')
  const raw = elevationM.map(value => value * gravityMPerS2)
  const terrain = transform.synthesize(transform.analyze(raw))
  const parameters = createStockRestAtmosphere(geometry, terrain, initialization.temperatureK).parameters
  const zero = Array.from(mask, () => 0)
  const oceanOptics = { openWater: [0.1, 0.1], iceAt273K: [0.45, 0.45], maximumIce: [0.75, 0.75] }
  const landOptics = { bare: [0.2, 0.2], coldSnow: [0.8, 0.8], meltingSnow: [0.4, 0.4] }
  const surface = JSON.stringify({ landMask: Array.from(mask), glacierFraction: zero, forestFraction: zero,
    routingGeopotentialM2PerS2: Array.from(raw), spectralGeopotentialM2PerS2: Array.from(terrain),
    soilWaterCapacityKgPerM2: Array.from(mask, land => land * 500),
    mixedLayerDepthM: Array.from(mask, () => 50), landRoughnessM: Array.from(mask, land => land ? 2 : 0.01),
    landOptics, oceanOptics })
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(surface))
  const boundarySha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  const manifest = { format: 'dreamulator-eps-seasonal-comparison-v6', boundarySha256,
    ...forcing,
    epochPrimeMeridianRightAscensionDeg: 0, radiusM: parameters.radiusM, referencePressurePa: parameters.referencePressurePa,
    carbonDioxideMassFraction: dry?.carbonDioxideMassFraction ?? epsCo2MassFraction(forcing.co2MoleFraction, parameters.gasConstantJPerKgK),
    waterContinuumPerGPerCm2: 0.024, convectiveCloudRainfallDayS: secondsPerDay,
    criticalRelativeHumidityByLayer: Array.from({ length: SIGMA_LAYER_COUNT }, (_, layer) =>
      layer === 0 || layer === SIGMA_LAYER_COUNT - 1 ? 0.95 : 0.85),
    shortwaveVisibleFraction: 0.5, shortwaveRayleighSpectralScale: 1, openOceanAlbedo: oceanOptics.openWater[0],
    initialSeaTemperatureK: Math.max(seawaterFreezingTemperatureK, initialization.temperatureK),
    initialLandTemperatureK: initialization.temperatureK, warmLandSnowAlbedo: landOptics.meltingSnow[0],
    coldLandSnowAlbedo: landOptics.coldSnow[0], seaIceAlbedoAt273K: oceanOptics.iceAt273K[0],
    maximumSeaIceAlbedo: oceanOptics.maximumIce[0],
    stockCalendar: { stepS: secondsPerStep, startStep: 0, stepsPerSolarDay, stepsPerOrbit } }
  const clock = { startStep: 0, nominalStepS: secondsPerStep, spectralStepS: rotationPeriodS / stepsPerSolarDay, landStepS: secondsPerStep,
    iceStepS: secondsPerStep, oceanStepS: secondsPerStep }
  const model = await prepareStockComparisonRun({ surface, comparison: JSON.stringify({ format: 'dreamulator-eps-stock-step-v2',
    manifest, clock, parameters, seaLevelPressurePa: geometry.referencePressurePa,
    // The original fixed start keeps the exact request used by older checkpoints.
    ...(initialization.strategy === 'fast' && { coldStartGroundTemperatureK: initialization.temperatureK }),
  }) })
  return { model, clock, stepsPerOrbit, initialization, landCells: mask.reduce((total, value) => total + value, 0),
    peakM: Math.max(...elevationM) }
}

/** Seed resident GPU batches with the reference cold step or a checked restart. */
export async function openMapClimate(gpu: WebGpuDevice, runId: string, input: EpsMapInput, resolution: StockSpectralResolution,
  timestepMinutes: StockMapTimestepMinutes, onError: (error: Error) => void, restart?: StockMapCheckpoint, strategy = defaultGcmInitialization) {
  const { rotationPeriodDays } = input.forcing
  const blocker = epsTrialBlocker(input, timestepMinutes)
  if (blocker) throw new RangeError(blocker)
  const secondsPerStep = timestepMinutes * 60
  const { model, clock, stepsPerOrbit, landCells, peakM, initialization } = await prepareMapClimate(input, secondsPerStep, strategy, restart)
  if (restart && (restart.format !== 1 || restart.solverVersion !== stockMapSolverVersion ||
    restart.runId !== runId || restart.resolution !== resolution || typeof restart.state !== 'string' ||
    restart.rotationPeriodDays !== rotationPeriodDays || restart.obliquityDeg !== input.forcing.obliquityDeg)) {
    throw new TypeError('EPS checkpoint version or settings do not match')
  }
  const restoredState = restart && model.decode(restart.state)
  if (restart && (!restoredState || restart.step < 1 || restoredState.elapsedS / secondsPerStep !== restart.step)) {
    throw new TypeError('EPS checkpoint has an invalid calendar step')
  }
  const device = await gpu.adapter.requestDevice()
  void device.lost.then(info => onError(new Error(info.message || 'The WebGPU device was lost.')))
  device.addEventListener('uncapturederror', event => onError(new Error(event.error.message)))
  const spectral = await createT21WebGpuTransform(device, model.parameters.radiusM, 'stock')
  const coldStart = restoredState ? null : (await model.advanceCold(spectral)).first
  const initialState = coldStart?.state ?? restoredState!
  const atmosphere = await createStockAdiabaticWebGpu(device, model.parameters, model.terrain, 'webgpu')
  const columns = await createStockColumnWebGpu(device, model.grid.points, model.parameters, true)
  const surface = await createStockSurfaceWebGpu(device, model.grid, model.parameters, model.surfaceConfig)
  if (!atmosphere.batched || !columns.batched) throw new Error('OurWebEPS could not initialize GPU batching')
  const batch = createStockCoupledWebGpu(device, clock, initialState, atmosphere.batched, columns.batched, surface.batched,
    model.radiationConstants(), model.cloudSettings(), model.landMask, model.sunlight)
  const lowestLayerSpectra = atmosphere.batched.lowestLayerSpectra
  const readbackBuffer = (label: string, planes: number) => device.createBuffer({
    label,
    size: planes * model.grid.points * Float32Array.BYTES_PER_ELEMENT,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  })
  const columnClimate = columns.batched.surfaceClimateView
  const points = model.grid.points
  const terrain = { elevationM: Float32Array.from(model.terrain, value => value / input.gravityMPerS2), land: model.landMask }
  const planeBytes = points * Float32Array.BYTES_PER_ELEMENT
  const cold = coldStart?.columns
  let latestDiagnostics = restart?.latestDiagnostics ?? (coldStart
    ? stockMapColdDiagnostics(model, coldStart, secondsPerDay, secondsPerStep) : undefined)
  if (!validEpsMapDiagnostics(latestDiagnostics, points)) throw new TypeError('Invalid EPS checkpoint diagnostics')
  const reducePressure = stockSeaLevelPressureReduction(model.parameters, model.terrain)
  /** Use the column's paired pressure and bottom-layer temperature for the current sea-level map. */
  function currentSeaLevelPressure(diagnostics: Float32Array | undefined) {
    const pressure = epsMapDiagnosticValues(diagnostics, 'surfacePressure', 1)
    const temperature = epsMapDiagnosticValues(diagnostics, 'layerTemperature', SIGMA_LAYER_COUNT)
    return pressure && temperature && pressure.map((hpa, point) => reducePressure(hpa, temperature[point] + 273.15, point))
  }
  let latestAirTemperature2mK = restart?.latestAirTemperature2mK ?? (cold && Float32Array.from(cold.surface.airTemperature2MK)) ?? undefined
  if (!validEpsTemperature(latestAirTemperature2mK, points)) throw new TypeError('Invalid EPS checkpoint air temperature')
  let latestPrecipitationMmPerDay = restart?.latestPrecipitationMmPerDay ?? (cold
    ? Float32Array.from(cold.precipitation.convectiveKgPerM2PerS, (value, index) =>
      (value + cold.precipitation.stratiformKgPerM2PerS[index]) * secondsPerDay) : undefined)
  if (!validEpsPrecipitation(latestPrecipitationMmPerDay, points)) throw new TypeError('Invalid EPS checkpoint precipitation')
  const initialSkinK = Float32Array.from(initialState.surface.exchange, column => column.skinTemperatureK)
  let latestGlobalMeans = restart?.latestGlobalMeans ?? (cold ? {
    airTemperature2mC: model.areaMean(cold.surface.airTemperature2MK) - 273.15,
    precipitationMmPerDay: (model.areaMean(cold.precipitation.convectiveKgPerM2PerS)
      + model.areaMean(cold.precipitation.stratiformKgPerM2PerS)) * secondsPerDay,
  } : undefined)
  let hasGpuColumns = false
  let month = stepsPerOrbit >= 12 ? stockMapMonthAt(restart?.step ?? 0, stepsPerOrbit) : null
  const monthly = month && await createStockMapMonthlyWebGpu(device, lowestLayerSpectra, columns.batched,
    atmosphere.batched.currentLowestWind, surface.batched, points, model.readSeaLevelPressure, secondsPerDay, secondsPerStep,
    model.parameters.gravityMPerS2, model.parameters.gasConstantJPerKgK)
  const displayPlanes = 7
  const displayReadback = readbackBuffer('EPS current climate', displayPlanes + (monthly ? monthly.diagnosticBytes / planeBytes : 0))
  const monthlyReadback = monthly && device.createBuffer({ label: 'EPS monthly climate', size: monthly.outputBytes,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
  // A legacy mid-month checkpoint resumes its original display statistics. Its first complete
  // surface diagnostics will be for the following month, once every step has been sampled.
  let surfaceMonthComplete = !restart || restart.surfaceMonthlySums != null || restart.step === month?.fromStep
  let pressureMonthComplete = !restart || restart.pressureMonthlySums != null || restart.step === month?.fromStep
  let energyMonthComplete = !restart || restart.energyMonthlySums != null || restart.step === month?.fromStep
  let windMonthComplete = !restart || restart.windMonthlySums != null || restart.step === month?.fromStep
  let thermalMonthComplete = !restart || restart.thermalMonthlySums != null || restart.step === month?.fromStep
  let diagnosticMonthComplete = !restart || restart.diagnosticMonthlySums != null || restart.step === month?.fromStep
  if (restart) {
    if (monthly && restart.monthlySums !== null) {
      monthly.restore(restart.monthlySums, restart.surfaceMonthlySums, restart.pressureMonthlySums, restart.energyMonthlySums,
        restart.windMonthlySums, restart.thermalMonthlySums, restart.diagnosticMonthlySums)
    } else if (monthly || restart.monthlySums !== null || restart.surfaceMonthlySums != null ||
      restart.pressureMonthlySums != null || restart.energyMonthlySums != null || restart.windMonthlySums != null ||
      restart.thermalMonthlySums != null || restart.diagnosticMonthlySums != null) {
      throw new TypeError('EPS checkpoint is missing matching monthly sums')
    }
  } else if (monthly && cold && latestDiagnostics) {
    // Preheating does not advance the model clock. Only its first formal step is sampled.
    const encoder = device.createCommandEncoder({ label: 'EPS first formal sample' })
    const { surface, precipitation, radiation } = cold
    const toa = Float64Array.from(radiation.columns,
      column => column.shortwave.absorbedAtTopWPerM2 - column.longwave.outgoingAtTopWPerM2)
    monthly.seed(encoder, surface.airTemperature2MK, precipitation.convectiveKgPerM2PerS, precipitation.stratiformKgPerM2PerS,
      toa, surface.netSurfaceHeatWPerM2, initialSkinK, initialState.surface.ocean.atmosphereIceFraction, latestDiagnostics)
    device.queue.submit([encoder.finish()])
  }
  const { latitudesRad, longitudesRad } = model.grid
  const run: EpsLiveRun = { format: 1, runId, solver: 'eps', solverVersion: stockMapSolverVersion, secondsPerStep,
    grid: { latitudeCentersDeg: Float64Array.from(latitudesRad, value => value * 180 / Math.PI),
      longitudeCount: longitudesRad.length, firstLongitudeDeg: longitudesRad[0] * 180 / Math.PI } }

  const step = () => batch.elapsedS / secondsPerStep
  /** Identify exact orbital boundaries independently of available monthly diagnostics. */
  const completedYear = () => step() > 0 && step() % stepsPerOrbit === 0 ? step() / stepsPerOrbit : null
  const recentMonths: EpsMonthlyFrame[] = []
  let completeYear: readonly EpsMonthlyFrame[] = []
  const energyYears = [...(restart?.energyYears ?? [])]
  if (energyYears.length > epsEnergyYearLimit || energyYears.some(({ year, ...flux }, i) =>
    !Number.isSafeInteger(year) || year < 1 || year >= (month?.year ?? 1) ||
    (i > 0 && year !== energyYears[i - 1].year + 1) || !validEpsEnergyFlux(flux))) {
    throw new TypeError('EPS checkpoint has an invalid energy history')
  }
  /** Report the balance independently of the map's selected month. */
  const energyBalance = (): EpsBalance => month ? assessEpsBalance(energyYears) : { status: 'unavailable' }
  const monthValidator = createEpsLiveClimate(run)
  const climateMeans = createEpsClimateMeans({ points, stepsPerOrbit, secondsPerStep, runId, areaMean: model.areaMean },
    restart && { step: restart.step, means: restart.climateMeans })

  /** Compute monthly global means from the surface fields, including older saved months. */
  function monthlyGlobalMeans(climate: EpsMonthlySurfaceClimate, steps: number) {
    return {
      airTemperature2mC: model.areaMean(climate.airTemperature2mK) - 273.15,
      precipitationMmPerDay: model.areaMean(climate.precipitationMm) * secondsPerDay / (steps * secondsPerStep),
    }
  }

  if (restart) {
    const completed = month ? (month.year - 1) * 12 + month.month - 1 : 0
    if (!Array.isArray(restart.months) || restart.months.length !== Math.min(completed, stockMapMonthHistory)) {
      throw new TypeError('EPS checkpoint has an incomplete monthly history')
    }
    for (const frame of restart.months) {
      const window = stockMapMonthAt(frame.fromStep, stepsPerOrbit)
      if (!monthValidator.acceptMonth(frame) || frame.fromStep !== window.fromStep || frame.step !== window.untilStep ||
        frame.modelDate.year !== window.year || frame.modelDate.month !== window.month ||
        (recentMonths.length && recentMonths[recentMonths.length - 1].step !== frame.fromStep)) {
        throw new TypeError('EPS checkpoint contains a mismatched monthly window')
      }
      recentMonths.push(frame.globalMeans || !frame.surfaceClimate ? frame : {
        ...frame, globalMeans: monthlyGlobalMeans(frame.surfaceClimate, frame.step - frame.fromStep),
      })
    }
    if (completed && recentMonths[recentMonths.length - 1]?.step !== month?.fromStep) {
      throw new TypeError('EPS checkpoint monthly history does not reach the current window')
    }
    if (restart.completeYear?.length) {
      const archiveValidator = createEpsLiveClimate(run)
      if (!isCompleteEpsYear(restart.completeYear, stepsPerOrbit, runId)
        || restart.completeYear.some(frame => frame.step > restart.step || !archiveValidator.acceptMonth(frame))) {
        throw new TypeError('EPS checkpoint has an invalid completed year')
      }
      completeYear = restart.completeYear
    }
    if (!restart.climateMeans) {
      // Older checkpoints only have the latest year's archive and recent months.
      const history = [...new Map([...completeYear, ...recentMonths].map(frame => [frame.step, frame])).values()]
        .sort((left, right) => left.step - right.step)
      for (const [i, frame] of history.entries()) {
        climateMeans.add(frame, history.slice(Math.max(0, i - 11), i + 1))
      }
    }
  }

  const source = { meshSha256: await epsMeshSourceSha256(input.surface),
    rasterSource: input.surface.kind === 'raster' ? input.surface.version : undefined,
    comparisonSha256: model.inputs.comparisonSha256, surfaceSha256: model.inputs.surfaceSha256,
    radiusM: input.radiusM, gravityMPerS2: input.gravityMPerS2 }

  /** Give the map only the twelve monthly diagnostics of the latest complete orbit. */
  function publishKoppenYear() {
    if (!completeYear.length) return
    const months = completeYear.flatMap(frame => frame.surfaceClimate ? [{
      ...frame.surfaceClimate,
      durationDays: (frame.step - frame.fromStep) * secondsPerStep / secondsPerDay,
      lowestLayerTemperatureK: epsFrameTemperatureK(frame),
    }] : [])
    if (months.length === 12) self.postMessage({ type: 'koppenYear',
      year: { year: completeYear[0].modelDate.year, months },
    } satisfies StockMapClimateReply)
  }

  /** Append the due fields to the same GPU submission as the integration batch. */
  function encodeFrames(encoder: GPUCommandEncoder, capture: boolean, closedMonth: StockMapMonth | null, readColumns: boolean) {
    if (capture) {
      spectral.encodeTemperatureAndWind(encoder, lowestLayerSpectra, displayReadback)
      if (readColumns) {
        encoder.copyBufferToBuffer(columnClimate.buffer, columnClimate.airTemperature2MOffsetBytes, displayReadback, 3 * planeBytes, planeBytes)
        encoder.copyBufferToBuffer(columnClimate.buffer, columnClimate.precipitationOffsetBytes, displayReadback, 4 * planeBytes, planeBytes)
        surface.batched.encodeSkinSnapshot(encoder, displayReadback, 5 * planeBytes)
        monthly?.encodeSnapshot(encoder, displayReadback, displayPlanes * planeBytes)
      }
    }
    if (closedMonth && monthlyReadback) monthly?.encodeOutput(encoder, spectral, monthlyReadback)
  }

  /** Copy the display planes to independent arrays before unmapping the staging buffer. */
  async function readFields(buffer: GPUBuffer, closedMonth: StockMapMonth | null = null, readColumns = false) {
    await buffer.mapAsync(GPUMapMode.READ)
    try {
      const values = new Float32Array(buffer.getMappedRange())
      const samples = closedMonth ? closedMonth.untilStep - closedMonth.fromStep : 1
      const display = spectral.readTemperatureAndWind(values.subarray(0, 3 * model.grid.points),
        model.parameters.referenceTemperatureK, samples)
      const surfaceClimate = closedMonth && surfaceMonthComplete
        ? monthly?.readSurfaceClimate(values, samples, secondsPerStep, pressureMonthComplete, thermalMonthComplete) : undefined
      const energy = closedMonth && energyMonthComplete ? monthly?.readEnergy(values, samples, model.areaMean) : undefined
      const windSums = closedMonth && windMonthComplete ? monthly?.readWindSums(values) : undefined
      const diagnostics = closedMonth ? diagnosticMonthComplete ? monthly?.readDiagnostics(values, samples) : undefined
        : readColumns && monthly ? values.slice(displayPlanes * points) : undefined
      const airTemperature2mK = readColumns ? values.slice(3 * points, 4 * points) : undefined
      const skinK = readColumns ? surface.batched.readSkinSnapshot(values.subarray(5 * points, 6 * points),
        values.subarray(6 * points, displayPlanes * points)) : undefined
      const precipitationRate = readColumns ? values.subarray(4 * points, 5 * points) : undefined
      const precipitationMmPerDay = precipitationRate && Float32Array.from(precipitationRate, value => value * secondsPerDay)
      const globalMeans = surfaceClimate ? monthlyGlobalMeans(surfaceClimate, samples) : airTemperature2mK && precipitationRate ? {
        airTemperature2mC: model.areaMean(airTemperature2mK) - 273.15,
        precipitationMmPerDay: model.areaMean(precipitationRate) * secondsPerDay,
      } : undefined
      return { ...display, surfaceClimate, energy, globalMeans, windSums, airTemperature2mK, skinK, precipitationMmPerDay, diagnostics }
    } finally {
      buffer.unmap()
    }
  }

  const readMonth = (closedMonth: StockMapMonth | null) => closedMonth && monthlyReadback
    ? readFields(monthlyReadback, closedMonth) : null

  /** Post both products with their own time coordinate and transfer ownership of the fields. */
  function postFields({ temperatureK, windEastMs, windNorthMs, surfaceClimate, energy, globalMeans, windSums, airTemperature2mK, skinK, precipitationMmPerDay, diagnostics }:
    Awaited<ReturnType<typeof readFields>>, closedMonth: StockMapMonth | null = null,
    closingWinds?: { windEastMs: Float32Array; windNorthMs: Float32Array }) {
    const fields = { runId, lowestLayerTemperatureK: temperatureK,
      lowestLayerWindEastMs: windEastMs, lowestLayerWindNorthMs: windNorthMs }
    const frame: EpsLiveFrame | EpsMonthlyFrame = closedMonth
      ? { ...fields, kind: 'monthly', step: closedMonth.untilStep, fromStep: closedMonth.fromStep,
        surfaceClimate, energy, globalMeans, diagnostics,
        windSpeedMs: closingWinds && windSums?.map((sum, index) =>
          (sum + Math.hypot(closingWinds.windEastMs[index], closingWinds.windNorthMs[index])) / (closedMonth.untilStep - closedMonth.fromStep)),
        modelDate: stockMapDate(closedMonth.fromStep, stepsPerOrbit, secondsPerStep) }
      : { ...fields, kind: 'instantaneous', globalMeans: globalMeans ?? latestGlobalMeans,
        airTemperature2mK: airTemperature2mK ?? latestAirTemperature2mK, surfaceTemperatureK: skinK ?? initialSkinK,
        precipitationMmPerDay: precipitationMmPerDay ?? latestPrecipitationMmPerDay,
        diagnostics: diagnostics ?? latestDiagnostics,
        seaLevelPressureHpa: currentSeaLevelPressure(diagnostics ?? latestDiagnostics),
        step: step(), modelDate: stockMapDate(step(), stepsPerOrbit, secondsPerStep) }
    if (frame.kind === 'monthly') {
      if (!monthValidator.acceptMonth(frame)) throw new RangeError('Unexpected EPS monthly window')
      recentMonths.push(frame)
      if (recentMonths.length > stockMapMonthHistory) recentMonths.shift()
      const yearAdded = climateMeans.add(frame, recentMonths)
      const monthlyMean = climateMeans.view(frame.modelDate.month)
      if (monthlyMean) self.postMessage({ type: 'mean', frame: monthlyMean } satisfies StockMapClimateReply)
      if (yearAdded) {
        const annualMean = climateMeans.view(null)
        if (annualMean) self.postMessage({ type: 'mean', frame: annualMean } satisfies StockMapClimateReply)
      }
      if (frame.modelDate.month === 12) {
        const year = annualEpsEnergy(recentMonths, frame.modelDate.year)
        const previous = energyYears[energyYears.length - 1]
        if (!year || (previous && year.year !== previous.year + 1)) energyYears.length = 0
        if (year) {
          energyYears.push(year)
          if (energyYears.length > epsEnergyYearLimit) energyYears.shift()
        }
        self.postMessage({ type: 'balance', balance: energyBalance() } satisfies StockMapClimateReply)
      }
      if (frame.modelDate.month === 12 && isCompleteEpsYear(recentMonths, stepsPerOrbit, runId)) {
        completeYear = [...recentMonths]
        self.postMessage({ type: 'archiveReady', year: frame.modelDate.year } satisfies StockMapClimateReply)
        publishKoppenYear()
      }
    } else {
      latestGlobalMeans = frame.globalMeans
      latestAirTemperature2mK = frame.airTemperature2mK
      latestPrecipitationMmPerDay = frame.precipitationMmPerDay
      latestDiagnostics = frame.diagnostics
      self.postMessage({ type: 'frame', frame } satisfies StockMapClimateReply, {
        transfer: [temperatureK.buffer, windEastMs.buffer, windNorthMs.buffer],
      })
    }
    if (closedMonth) {
      month = stockMapMonthAt(closedMonth.untilStep, stepsPerOrbit)
      surfaceMonthComplete = true
      pressureMonthComplete = true
      energyMonthComplete = true
      windMonthComplete = true
      thermalMonthComplete = true
      diagnosticMonthComplete = true
    }
  }

  return {
    run, terrain, landCells, peakM, initialization, forcing: input.forcing,
    energyBalance, climateMean: climateMeans.view, publishKoppenYear,
    get archiveYear() { return completeYear[0]?.modelDate.year },
    get completedYear() { return completedYear() },
    /** Return the most recent complete orbit, even while the next orbit is running. */
    exportClimate() {
      if (!completeYear.length) return null
      return encodeEpsClimateArchive(run, resolution, stepsPerOrbit, input.forcing, source,
        model.terrain.map(value => value / input.gravityMPerS2), model.landMask, completeYear)
    },
    device: gpu.name ?? 'WebGPU',
    /** Stop batches at model month boundaries so each step enters exactly one window. */
    async advance(batchSteps: number, withSnapshot: boolean) {
      const steps = Math.min(batchSteps, month ? month.untilStep - step() : stepsPerOrbit - step() % stepsPerOrbit)
      const closedMonth = month && step() + steps === month.untilStep ? month : null
      withSnapshot ||= closedMonth !== null || (step() + steps) % stepsPerOrbit === 0
      const monthStart = month?.fromStep ?? 0
      // The dynamics already reconstructs the committed winds before each forecast.
      // Skip the window's starting state and include the closing state from the snapshot.
      const windSampleAt = monthly && windMonthComplete ? (offset: number) =>
        step() + offset > monthStart ? monthly.encodeWindSample : undefined : undefined
      const [, fields, means] = await Promise.all([
        batch.advanceResident(steps, encoder => encodeFrames(encoder, withSnapshot, closedMonth, true),
          monthly?.encodeSample, windSampleAt),
        withSnapshot ? readFields(displayReadback, null, true) : null,
        readMonth(closedMonth),
      ])
      hasGpuColumns = true
      if (means) postFields(means, closedMonth, fields ?? undefined)
      if (fields) postFields(fields)
      return steps
    },
    /** Save the formal state together with the monthly data at the same paused step. */
    async checkpoint(): Promise<StockMapCheckpoint> {
      const [state, sums] = await Promise.all([batch.checkpoint(), monthly?.checkpoint()])
      return { format: 1, solverVersion: stockMapSolverVersion, runId, resolution, timestepMinutes, step: step(),
        savedYear: completedYear() ?? undefined, surfaceKind: input.surface.kind,
        rasterSource: source.rasterSource,
        rotationPeriodDays, obliquityDeg: input.forcing.obliquityDeg,
        environment: { radiusM: input.radiusM, gravityMPerS2: input.gravityMPerS2, forcing: input.forcing },
        initialization,
        state: encodeStockCoupledCheckpoint(state, model.inputs), monthlySums: sums?.spectralSums ?? null,
        surfaceMonthlySums: surfaceMonthComplete ? sums?.surfaceSums ?? null : null,
        pressureMonthlySums: pressureMonthComplete ? sums?.pressureSums ?? null : null,
        energyMonthlySums: energyMonthComplete ? sums?.energySums ?? null : null, energyYears, latestGlobalMeans,
        windMonthlySums: windMonthComplete ? sums?.windSums ?? null : null,
        thermalMonthlySums: thermalMonthComplete ? sums?.thermalSums ?? null : null, latestAirTemperature2mK, latestPrecipitationMmPerDay,
        diagnosticMonthlySums: diagnosticMonthComplete ? sums?.diagnosticSums ?? null : null, latestDiagnostics,
        months: recentMonths, completeYear: completeYear.map(({ diagnostics: _diagnostics, ...frame }) => frame),
        climateMeans: climateMeans.checkpoint() }
    },
    /** Publish the current boundary separately at startup or when pausing between snapshots. */
    async publish() {
      const encoder = device.createCommandEncoder({ label: 'EPS map snapshot' })
      // A very short first month can finish at the cold-start boundary.
      const closedMonth = month?.untilStep === step() ? month : null
      encodeFrames(encoder, true, closedMonth, hasGpuColumns)
      device.queue.submit([encoder.finish()])
      const [fields, means] = await Promise.all([readFields(displayReadback, null, hasGpuColumns), readMonth(closedMonth)])
      if (means) postFields(means, closedMonth, fields)
      postFields(fields)
    },
  }
}
