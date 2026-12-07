import type { EpsLiveFrame, EpsLiveRun } from '../playground/epsLiveClimate'
import { HELD_SUAREZ_CONFIG } from './heldSuarez'
import { SIGMA_LAYER_COUNT } from './sigmaColumn'
import { createT21SpectralTransform } from './spectralTransform'
import { regridEpsSurface, type EpsMapInput } from './mapSurface'
import { createT21WebGpuTransform } from './spectralWebGpu'
import { createStockRestAtmosphere } from './stockColdStart'
import { prepareStockComparisonRun } from './stockCoupledProbe'
import type { StockCoupledState } from './stockCoupledStep'

export type StockMapClimateCommand = { type: 'start'; runId: string; input: EpsMapInput } | { type: 'advance' }
export type StockMapClimateReply =
  | { type: 'ready'; run: EpsLiveRun; device: string; landCells: number; peakM: number }
  | { type: 'frame'; frame: EpsLiveFrame }
  | { type: 'error'; message: string }

const secondsPerStep = 900
const stepsPerDay = 96
const daysPerMonth = 30
const daysPerYear = 12 * daysPerMonth

/** Regrid the active world's surface and prepare the stock cold start. */
async function prepareMapClimate({ surface: source, radiusM, gravityMPerS2 }: EpsMapInput) {
  if (![radiusM, gravityMPerS2].every(value => Number.isFinite(value) && value > 0)) {
    throw new RangeError('EPS requires a positive radius and surface gravity')
  }
  const geometry = { ...HELD_SUAREZ_CONFIG, radiusM, gravityMPerS2,
    rotationRadPerS: 2 * Math.PI / (secondsPerStep * stepsPerDay) }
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
    rotationPeriodDays: 1, orbitalPeriodDays: daysPerYear, stellarFluxWPerM2: 1361,
    eccentricity: 0, obliquityDeg: 23.44, periapsisSolarLongitudeDeg: 0, epochMeanAnomalyDeg: 0,
    epochPrimeMeridianRightAscensionDeg: 0, radiusM: parameters.radiusM, referencePressurePa: parameters.referencePressurePa,
    carbonDioxideMassFraction: 0.0006, waterContinuumPerGPerCm2: 0.024, convectiveCloudRainfallDayS: 86_400,
    criticalRelativeHumidityByLayer: Array.from({ length: SIGMA_LAYER_COUNT }, (_, layer) =>
      layer === 0 || layer === SIGMA_LAYER_COUNT - 1 ? 0.95 : 0.85),
    shortwaveVisibleFraction: 0.5, shortwaveRayleighSpectralScale: 1, openOceanAlbedo: oceanOptics.openWater[0],
    initialSeaTemperatureK: 288, initialLandTemperatureK: 288, warmLandSnowAlbedo: landOptics.meltingSnow[0],
    coldLandSnowAlbedo: landOptics.coldSnow[0], seaIceAlbedoAt273K: oceanOptics.iceAt273K[0],
    maximumSeaIceAlbedo: oceanOptics.maximumIce[0],
    stockCalendar: { stepS: secondsPerStep, startStep: 0, stepsPerSolarDay: stepsPerDay, stepsPerOrbit: daysPerYear * stepsPerDay } }
  const clock = { startStep: 0, nominalStepS: secondsPerStep, spectralStepS: secondsPerStep, landStepS: secondsPerStep,
    iceStepS: secondsPerStep, oceanStepS: secondsPerStep }
  const model = await prepareStockComparisonRun({ surface, comparison: JSON.stringify({ format: 'dreamulator-eps-stock-step-v2',
    manifest, clock, parameters, seaLevelPressurePa: geometry.referencePressurePa }) })
  return { model, landCells: mask.reduce((total, value) => total + value, 0), peakM: Math.max(...elevationM) }
}

/** Express elapsed model seconds on the trial's 360-day calendar. */
function modelDate(elapsedS: number) {
  const day = Math.floor(elapsedS / 86_400)
  return { year: Math.floor(day / daysPerYear) + 1, month: Math.floor(day % daysPerYear / daysPerMonth) + 1,
    day: day % daysPerMonth + 1, hour: Math.floor(elapsedS % 86_400 / 3600), minute: Math.floor(elapsedS % 3600 / 60) }
}

/** Report initialization or integration errors to the host, which terminates the Worker. */
function fail(error: unknown) {
  const reply: StockMapClimateReply = { type: 'error', message: error instanceof Error ? error.message : String(error) }
  self.postMessage(reply)
}

/** Open the coupled model on hardware WebGPU and expose one completed step per request. */
async function openMapClimate(runId: string, input: EpsMapInput) {
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' })
  if (adapter?.info.isFallbackAdapter !== false) throw new Error('OurWebEPS requires a hardware WebGPU adapter.')
  const { model, landCells, peakM } = await prepareMapClimate(input)
  const device = await adapter.requestDevice()
  void device.lost.then(info => fail(new Error(info.message || 'The WebGPU device was lost.')))
  const spectral = await createT21WebGpuTransform(device, model.parameters.radiusM, 'stock')
  const coupled = model.couple(spectral)
  const { latitudesRad, longitudesRad } = model.grid
  const run: EpsLiveRun = { format: 1, runId, solver: 'eps', solverVersion: 'ourwebeps-stock-world-surface-v1', secondsPerStep,
    grid: { latitudeCentersDeg: Float64Array.from(latitudesRad, value => value * 180 / Math.PI),
      longitudeCount: longitudesRad.length, firstLongitudeDeg: longitudesRad[0] * 180 / Math.PI } }
  let state: StockCoupledState | undefined
  return {
    run, landCells, peakM,
    device: adapter.info.description || [adapter.info.vendor, adapter.info.architecture].filter(Boolean).join(' ') || 'WebGPU',
    /** Advance the retained map simulation state and emit the current temperature and wind frame. */
    async advance() {
      const result = state ? await coupled.advance(state) : (await coupled.advanceColdStart(model.coldInitialState())).first
      state = result.state
      const { temperatureAnomalyK, vorticity, divergence } = state.atmosphere.dry.current.layers[SIGMA_LAYER_COUNT - 1]
      const fields = await spectral.batch({ synthesize: [[temperatureAnomalyK]], windFromVorticityDivergence: [[vorticity, divergence]] })
      const wind = fields.windFromVorticityDivergence[0]
      const lowestLayerTemperatureK = Float32Array.from(fields.synthesize[0], value => value + model.parameters.referenceTemperatureK)
      const lowestLayerWindEastMs = Float32Array.from(wind.east)
      const lowestLayerWindNorthMs = Float32Array.from(wind.north)
      const frame: EpsLiveFrame = { kind: 'instantaneous', runId, step: state.elapsedS / secondsPerStep,
        modelDate: modelDate(state.elapsedS), lowestLayerTemperatureK, lowestLayerWindEastMs, lowestLayerWindNorthMs }
      const reply: StockMapClimateReply = { type: 'frame', frame }
      self.postMessage(reply, { transfer: [lowestLayerTemperatureK.buffer, lowestLayerWindEastMs.buffer, lowestLayerWindNorthMs.buffer] })
    },
  }
}

let climate: Awaited<ReturnType<typeof openMapClimate>> | undefined

/** Open or advance the map simulation in response to the host's command. */
self.onmessage = async ({ data }: MessageEvent<StockMapClimateCommand>) => {
  try {
    if (data.type === 'start') {
      climate = await openMapClimate(data.runId, data.input)
      const reply: StockMapClimateReply = { type: 'ready', run: climate.run, device: climate.device, landCells: climate.landCells, peakM: climate.peakM }
      self.postMessage(reply)
    } else if (climate) {
      await climate.advance()
    }
  } catch (error) {
    fail(error)
  }
}
