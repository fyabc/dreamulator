import { createEpsLiveClimate, type EpsLiveFrame, type EpsLiveRun, type EpsMonthlyFrame } from '../playground/epsLiveClimate'
import { stellarSynchronizationBlocker } from '../api/climateSupport'
import { HELD_SUAREZ_CONFIG } from './heldSuarez'
import { epsCo2MassFraction } from './mapForcing'
import { SIGMA_LAYER_COUNT } from './sigmaColumn'
import { createT21SpectralTransform } from './spectralTransform'
import { regridEpsSurface, type EpsMapInput } from './mapSurface'
import { createT21WebGpuTransform } from './spectralWebGpu'
import { createStockRestAtmosphere } from './stockColdStart'
import { prepareStockComparisonRun } from './stockCoupledProbe'
import { createStockAdiabaticWebGpu } from './stockAdiabaticWebGpu'
import { stockGpuMaxBatchSteps } from './stockColumnWebGpu'
import { createStockColumnWebGpu } from './stockLongwaveWebGpu'
import { createStockSurfaceWebGpu } from './stockSurfaceWebGpu'
import { createStockCoupledWebGpu } from './stockCoupledWebGpu'
import { stockMapDate, stockMapMonthAt, type StockMapMonth } from './stockMapCalendar'
import { createStockMapMonthlyWebGpu } from './stockMapMonthlyWebGpu'
import { encodeStockCoupledCheckpoint } from './stockCoupledCheckpoint'
import { stockMapMonthHistory, stockMapSolverVersion, type StockMapCheckpoint } from './stockMapCheckpoint'
import type { StockSpectralResolution } from './stockSpectralGrid'
import type { StockMapClimateReply } from './stockMapClimate.worker'
import { encodeEpsClimateArchive, epsMeshSourceSha256, isCompleteEpsYear } from './stockMapClimateArchive'

const secondsPerStep = 900
const secondsPerDay = 86_400

/** Regrid the active world's surface and prepare the stock cold start. */
async function prepareMapClimate({ surface: source, radiusM, gravityMPerS2, forcing }: EpsMapInput) {
  if (![radiusM, gravityMPerS2].every(value => Number.isFinite(value) && value > 0)) {
    throw new RangeError('EPS requires a positive radius and surface gravity')
  }
  const rotationPeriodS = forcing.rotationPeriodDays * secondsPerDay
  const stepsPerSolarDay = Math.round(rotationPeriodS / secondsPerStep)
  const stepsPerOrbit = Math.round(forcing.orbitalPeriodDays * secondsPerDay / secondsPerStep)
  const geometry = { ...HELD_SUAREZ_CONFIG, radiusM, gravityMPerS2,
    rotationRadPerS: 2 * Math.PI / rotationPeriodS, referencePressurePa: forcing.seaLevelPressurePa }
  const transform = createT21SpectralTransform(radiusM)
  const { mask, elevationM } = regridEpsSurface(source, transform.grid)
  const raw = elevationM.map(value => value * gravityMPerS2)
  const terrain = transform.synthesize(transform.analyze(raw))
  const parameters = createStockRestAtmosphere(geometry, terrain).parameters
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
    carbonDioxideMassFraction: epsCo2MassFraction(forcing.co2MoleFraction, parameters.gasConstantJPerKgK),
    waterContinuumPerGPerCm2: 0.024, convectiveCloudRainfallDayS: secondsPerDay,
    criticalRelativeHumidityByLayer: Array.from({ length: SIGMA_LAYER_COUNT }, (_, layer) =>
      layer === 0 || layer === SIGMA_LAYER_COUNT - 1 ? 0.95 : 0.85),
    shortwaveVisibleFraction: 0.5, shortwaveRayleighSpectralScale: 1, openOceanAlbedo: oceanOptics.openWater[0],
    initialSeaTemperatureK: 288, initialLandTemperatureK: 288, warmLandSnowAlbedo: landOptics.meltingSnow[0],
    coldLandSnowAlbedo: landOptics.coldSnow[0], seaIceAlbedoAt273K: oceanOptics.iceAt273K[0],
    maximumSeaIceAlbedo: oceanOptics.maximumIce[0],
    stockCalendar: { stepS: secondsPerStep, startStep: 0, stepsPerSolarDay, stepsPerOrbit } }
  const clock = { startStep: 0, nominalStepS: secondsPerStep, spectralStepS: rotationPeriodS / stepsPerSolarDay, landStepS: secondsPerStep,
    iceStepS: secondsPerStep, oceanStepS: secondsPerStep }
  const model = await prepareStockComparisonRun({ surface, comparison: JSON.stringify({ format: 'dreamulator-eps-stock-step-v2',
    manifest, clock, parameters, seaLevelPressurePa: geometry.referencePressurePa }) })
  return { model, clock, stepsPerOrbit, landCells: mask.reduce((total, value) => total + value, 0), peakM: Math.max(...elevationM) }
}

/** Seed resident GPU batches with the reference cold step or a checked restart. */
export async function openMapClimate(runId: string, input: EpsMapInput, resolution: StockSpectralResolution,
  onError: (error: Error) => void, restart?: StockMapCheckpoint) {
  const { rotationPeriodDays, orbitalPeriodDays } = input.forcing
  const blocker = stellarSynchronizationBlocker(rotationPeriodDays, orbitalPeriodDays) ?? input.forcing.legacyRadiationBlocker
  if (blocker) throw new RangeError(blocker)
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' })
  if (adapter?.info.isFallbackAdapter !== false) throw new Error('OurWebEPS requires a hardware WebGPU adapter.')
  const { model, clock, stepsPerOrbit, landCells, peakM } = await prepareMapClimate(input)
  if (restart && (restart.format !== 1 || restart.solverVersion !== stockMapSolverVersion ||
    restart.runId !== runId || restart.resolution !== resolution || typeof restart.state !== 'string' ||
    restart.rotationPeriodDays !== rotationPeriodDays || restart.obliquityDeg !== input.forcing.obliquityDeg)) {
    throw new TypeError('EPS checkpoint version or settings do not match')
  }
  const restoredState = restart && model.decode(restart.state)
  if (restart && (!restoredState || restart.step < 1 || restoredState.elapsedS / secondsPerStep !== restart.step)) {
    throw new TypeError('EPS checkpoint has an invalid calendar step')
  }
  const device = await adapter.requestDevice()
  void device.lost.then(info => onError(new Error(info.message || 'The WebGPU device was lost.')))
  device.addEventListener('uncapturederror', event => onError(new Error(event.error.message)))
  const spectral = await createT21WebGpuTransform(device, model.parameters.radiusM, 'stock')
  const initial = restoredState ? { state: restoredState, columns: null } : (await model.advanceCold(spectral)).first
  let state = initial.state
  const atmosphere = await createStockAdiabaticWebGpu(device, model.parameters, model.terrain, 'webgpu')
  const columns = await createStockColumnWebGpu(device, model.grid.points, model.parameters, true)
  const surface = await createStockSurfaceWebGpu(device, model.grid, model.parameters, model.surfaceConfig)
  if (!atmosphere.batched || !columns.batched) throw new Error('OurWebEPS could not initialize GPU batching')
  const batch = createStockCoupledWebGpu(device, clock, initial.state, atmosphere.batched, columns.batched, surface.batched,
    model.radiationConstants(), model.cloudSettings(), model.landMask, model.sunlight)
  const lowestLayerSpectra = atmosphere.batched.lowestLayerSpectra
  const readbackBuffer = (label: string, planes: number) => device.createBuffer({
    label,
    size: planes * model.grid.points * Float32Array.BYTES_PER_ELEMENT,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  })
  const displayReadback = readbackBuffer('EPS current temperature and wind', 3)
  let month = stepsPerOrbit >= 12 ? stockMapMonthAt(restart?.step ?? 0, stepsPerOrbit) : null
  const monthly = month && await createStockMapMonthlyWebGpu(device, lowestLayerSpectra, columns.batched.surfaceClimateView,
    model.grid.points, model.readSeaLevelPressure)
  const monthlyReadback = monthly && device.createBuffer({ label: 'EPS monthly climate', size: monthly.outputBytes,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
  // A legacy mid-month checkpoint resumes its original display statistics. Its first complete
  // surface diagnostics will be for the following month, once every step has been sampled.
  let surfaceMonthComplete = !restart || restart.surfaceMonthlySums != null || restart.step === month?.fromStep
  let pressureMonthComplete = !restart || restart.pressureMonthlySums != null || restart.step === month?.fromStep
  if (restart) {
    if (monthly && restart.monthlySums !== null) {
      monthly.restore(restart.monthlySums, restart.surfaceMonthlySums, restart.pressureMonthlySums)
    } else if (monthly || restart.monthlySums !== null || restart.surfaceMonthlySums != null || restart.pressureMonthlySums != null) {
      throw new TypeError('EPS checkpoint is missing matching monthly sums')
    }
  } else if (monthly && initial.columns) {
    // Preheating does not advance the model clock. Only its first formal step is sampled.
    const encoder = device.createCommandEncoder({ label: 'EPS first formal sample' })
    const { surface, precipitation } = initial.columns
    monthly.seed(encoder, surface.airTemperature2MK, precipitation.convectiveKgPerM2PerS, precipitation.stratiformKgPerM2PerS)
    device.queue.submit([encoder.finish()])
  }
  const { latitudesRad, longitudesRad } = model.grid
  const run: EpsLiveRun = { format: 1, runId, solver: 'eps', solverVersion: stockMapSolverVersion, secondsPerStep,
    grid: { latitudeCentersDeg: Float64Array.from(latitudesRad, value => value * 180 / Math.PI),
      longitudeCount: longitudesRad.length, firstLongitudeDeg: longitudesRad[0] * 180 / Math.PI } }

  const step = () => state.elapsedS / secondsPerStep
  const recentMonths: EpsMonthlyFrame[] = []
  let completeYear: readonly EpsMonthlyFrame[] = []
  if (restart) {
    const validator = createEpsLiveClimate(run)
    const completed = month ? (month.year - 1) * 12 + month.month - 1 : 0
    if (!Array.isArray(restart.months) || restart.months.length !== Math.min(completed, stockMapMonthHistory)) {
      throw new TypeError('EPS checkpoint has an incomplete monthly history')
    }
    for (const frame of restart.months) {
      const window = stockMapMonthAt(frame.fromStep, stepsPerOrbit)
      if (!validator.acceptMonth(frame) || frame.fromStep !== window.fromStep || frame.step !== window.untilStep ||
        frame.modelDate.year !== window.year || frame.modelDate.month !== window.month ||
        (recentMonths.length && recentMonths[recentMonths.length - 1].step !== frame.fromStep)) {
        throw new TypeError('EPS checkpoint contains a mismatched monthly window')
      }
      recentMonths.push(frame)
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
  }

  const source = { meshSha256: await epsMeshSourceSha256(input.surface),
    comparisonSha256: model.inputs.comparisonSha256, surfaceSha256: model.inputs.surfaceSha256,
    radiusM: input.radiusM, gravityMPerS2: input.gravityMPerS2 }

  /** Append the due fields to the same GPU submission as the integration batch. */
  function encodeFrames(encoder: GPUCommandEncoder, capture: boolean, closedMonth: StockMapMonth | null) {
    if (capture) spectral.encodeTemperatureAndWind(encoder, lowestLayerSpectra, displayReadback)
    if (closedMonth && monthlyReadback) monthly?.encodeOutput(encoder, spectral, monthlyReadback)
  }

  /** Copy the display planes to independent arrays before unmapping the staging buffer. */
  async function readFields(buffer: GPUBuffer, closedMonth: StockMapMonth | null = null) {
    await buffer.mapAsync(GPUMapMode.READ)
    try {
      const values = new Float32Array(buffer.getMappedRange())
      const samples = closedMonth ? closedMonth.untilStep - closedMonth.fromStep : 1
      const display = spectral.readTemperatureAndWind(values.subarray(0, 3 * model.grid.points),
        model.parameters.referenceTemperatureK, samples)
      const surfaceClimate = closedMonth && surfaceMonthComplete
        ? monthly?.readSurfaceClimate(values, samples, secondsPerStep, pressureMonthComplete) : undefined
      return { ...display, surfaceClimate }
    } finally {
      buffer.unmap()
    }
  }

  const readMonth = (closedMonth: StockMapMonth | null) => closedMonth && monthlyReadback
    ? readFields(monthlyReadback, closedMonth) : null

  /** Post both products with their own time coordinate and transfer ownership of the fields. */
  function postFields({ temperatureK, windEastMs, windNorthMs, surfaceClimate }: Awaited<ReturnType<typeof readFields>>,
    closedMonth: StockMapMonth | null = null) {
    const fields = { runId, lowestLayerTemperatureK: temperatureK,
      lowestLayerWindEastMs: windEastMs, lowestLayerWindNorthMs: windNorthMs }
    const frame: EpsLiveFrame | EpsMonthlyFrame = closedMonth
      ? { ...fields, kind: 'monthly', step: closedMonth.untilStep, fromStep: closedMonth.fromStep,
        ...(surfaceClimate && { surfaceClimate }),
        modelDate: stockMapDate(closedMonth.fromStep, stepsPerOrbit, secondsPerStep) }
      : { ...fields, kind: 'instantaneous', step: step(), modelDate: stockMapDate(step(), stepsPerOrbit, secondsPerStep) }
    if (frame.kind === 'monthly') {
      recentMonths.push(frame)
      if (recentMonths.length > stockMapMonthHistory) recentMonths.shift()
      // Keep a bounded copy for the next checkpoint. Instantaneous frames still transfer their buffers.
      self.postMessage({ type: 'month', frame } satisfies StockMapClimateReply)
      if (frame.modelDate.month === 12 && isCompleteEpsYear(recentMonths, stepsPerOrbit, runId)) {
        completeYear = [...recentMonths]
        self.postMessage({ type: 'archiveReady', year: frame.modelDate.year } satisfies StockMapClimateReply)
      }
    } else {
      self.postMessage({ type: 'frame', frame } satisfies StockMapClimateReply, { transfer: [temperatureK.buffer, windEastMs.buffer, windNorthMs.buffer] })
    }
    if (closedMonth) {
      month = stockMapMonthAt(closedMonth.untilStep, stepsPerOrbit)
      surfaceMonthComplete = true
      pressureMonthComplete = true
    }
  }

  return {
    run, landCells, peakM, forcing: input.forcing, recentMonths,
    get archiveYear() { return completeYear[0]?.modelDate.year },
    /** Return the most recent complete orbit, even while the next orbit is running. */
    exportClimate() {
      if (!completeYear.length) return null
      return encodeEpsClimateArchive(run, resolution, stepsPerOrbit, input.forcing, source,
        model.terrain.map(value => value / input.gravityMPerS2), model.landMask, completeYear)
    },
    device: adapter.info.description || [adapter.info.vendor, adapter.info.architecture].filter(Boolean).join(' ') || 'WebGPU',
    /** Stop batches at model month boundaries so each step enters exactly one window. */
    async advance(withSnapshot: boolean) {
      const steps = Math.min(stockGpuMaxBatchSteps, month ? month.untilStep - step() : Infinity)
      const closedMonth = month && step() + steps === month.untilStep ? month : null
      const [next, fields, means] = await Promise.all([
        batch.advance(steps, steps, withSnapshot || closedMonth
          ? encoder => encodeFrames(encoder, withSnapshot, closedMonth) : undefined, monthly?.encodeSample),
        withSnapshot ? readFields(displayReadback) : null,
        readMonth(closedMonth),
      ])
      state = next
      if (fields) postFields(fields)
      if (means) postFields(means, closedMonth)
    },
    /** Save the formal state together with the monthly data at the same paused step. */
    async checkpoint(): Promise<StockMapCheckpoint> {
      const sums = await monthly?.checkpoint()
      return { format: 1, solverVersion: stockMapSolverVersion, runId, resolution, step: step(),
        rotationPeriodDays, obliquityDeg: input.forcing.obliquityDeg,
        state: encodeStockCoupledCheckpoint(state, model.inputs), monthlySums: sums?.spectralSums ?? null,
        surfaceMonthlySums: surfaceMonthComplete ? sums?.surfaceSums ?? null : null,
        pressureMonthlySums: pressureMonthComplete ? sums?.pressureSums ?? null : null, months: recentMonths, completeYear }
    },
    /** Publish the current boundary separately at startup or when pausing between snapshots. */
    async publish() {
      const encoder = device.createCommandEncoder({ label: 'EPS map snapshot' })
      // A very short first month can finish at the cold-start boundary.
      const closedMonth = month?.untilStep === step() ? month : null
      encodeFrames(encoder, true, closedMonth)
      device.queue.submit([encoder.finish()])
      const [fields, means] = await Promise.all([readFields(displayReadback), readMonth(closedMonth)])
      postFields(fields)
      if (means) postFields(means, closedMonth)
    },
  }
}
