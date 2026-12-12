import { validEpsEnergyFlux, type EpsEnergyFlux } from '../eps/stockMapBalance'
import { validEpsMapDiagnostics } from '../eps/mapDiagnostics'

export interface EpsLiveGrid {
  readonly latitudeCentersDeg: Float64Array
  readonly longitudeCount: number
  readonly firstLongitudeDeg: number
}

export interface EpsLiveRun {
  readonly format: 1
  readonly runId: string
  readonly solver: 'eps' | 'eps++'
  readonly solverVersion: string
  readonly grid: EpsLiveGrid
  readonly secondsPerStep: number
}

export interface EpsModelDate {
  readonly year: number
  readonly month: number
  readonly day: number
  readonly hour: number
  readonly minute: number
}

type EpsClimateFields = {
  readonly runId: string
  readonly step: number
  readonly lowestLayerWindEastMs: Float32Array
  readonly lowestLayerWindNorthMs: Float32Array
  readonly globalMeans?: EpsGlobalMeans
} & ({ readonly airTemperature2mK: Float32Array; readonly lowestLayerTemperatureK?: never }
  | { readonly lowestLayerTemperatureK: Float32Array; readonly airTemperature2mK?: Float32Array })

type EpsTimedFields = EpsClimateFields & { readonly modelDate: EpsModelDate }

export type EpsLiveFrame = EpsTimedFields & { readonly kind: 'instantaneous'; readonly surfaceTemperatureK?: Float32Array
  readonly diagnostics?: Float32Array; readonly seaLevelPressureHpa?: Float32Array
  readonly precipitationMmPerDay?: Float32Array }
export interface EpsGlobalMeans {
  readonly airTemperature2mC: number
  readonly precipitationMmPerDay: number
}
export interface EpsMonthlySurfaceClimate {
  readonly airTemperature2mK: Float32Array
  /** Water equivalent for a model month or year, in millimetres. */
  readonly precipitationMm: Float32Array
  readonly seaLevelPressureHpa?: Float32Array
  readonly surfaceTemperatureK?: Float32Array
  readonly seaIceFraction?: Float32Array
}
export type EpsMonthlyFrame = EpsTimedFields & { readonly kind: 'monthly'; readonly fromStep: number; readonly diagnostics?: Float32Array;
  readonly surfaceClimate?: EpsMonthlySurfaceClimate; readonly energy?: EpsEnergyFlux; readonly windSpeedMs?: Float32Array }

export type EpsMeanFrame = EpsClimateFields & { readonly kind: 'mean'; readonly month: number | null
  readonly diagnostics?: Float32Array; readonly diagnosticGlobalMeans?: Float32Array
  readonly diagnosticSampleSteps?: number; readonly diagnosticPeriods?: number
  readonly sampleSteps: number; readonly periods: number; readonly surfaceClimate?: EpsMonthlySurfaceClimate;
  readonly windSpeedMs?: Float32Array; readonly windSpeedPeriods?: number
  readonly mapGlobalMeans?: { readonly lowestTemperatureC: number; readonly surfaceTemperatureC?: number; readonly windSpeedMs?: number
    readonly precipitationMm?: number; readonly seaLevelPressureHpa?: number } }

export type EpsTemperatureKind = 'air2m' | 'surface' | 'lowest'
export interface EpsDisplayTerrain {
  readonly elevationM: Float32Array
  readonly land: Uint8Array
}
export interface EpsKoppenYear {
  readonly year: number
  readonly months: readonly (EpsMonthlySurfaceClimate & {
    readonly durationDays: number
    readonly lowestLayerTemperatureK: Float32Array
  })[]
}

/** Resolve a named temperature field without substituting a different height. */
export function epsTemperatureField(frame: EpsLiveFrame | EpsMeanFrame, kind: EpsTemperatureKind) {
  if (kind === 'lowest') return frame.lowestLayerTemperatureK
  if (frame.kind === 'mean') return kind === 'air2m' ? frame.surfaceClimate?.airTemperature2mK : frame.surfaceClimate?.surfaceTemperatureK
  return kind === 'air2m' ? frame.airTemperature2mK : frame.surfaceTemperatureK
}

/** Speed of the instantaneous vector or the separately accumulated mean speed. */
export function epsWindSpeedAt(frame: EpsLiveFrame | EpsMeanFrame, index: number) {
  return frame.kind === 'mean' ? frame.windSpeedMs?.[index]
    : Math.hypot(frame.lowestLayerWindEastMs[index], frame.lowestLayerWindNorthMs[index])
}

/** Read the displayed air temperature at the height supplied by the solver. */
export function epsFrameTemperatureK(frame: EpsClimateFields) {
  return frame.lowestLayerTemperatureK ?? frame.airTemperature2mK
}

function nearestLatitudeRow(centers: Float64Array, latitudeDeg: number): number {
  let north = 0
  let south = centers.length - 1
  while (south - north > 1) {
    const middle = Math.floor((north + south) / 2)
    if (latitudeDeg > centers[middle]) south = middle
    else north = middle
  }
  return Math.abs(latitudeDeg - centers[north]) <= Math.abs(latitudeDeg - centers[south]) ? north : south
}

function isModelDate(date: EpsModelDate | undefined): boolean {
  if (!date) return false
  const { year, month, day, hour, minute } = date
  return [year, month, day, hour, minute].every(Number.isSafeInteger)
    && year > 0 && month > 0 && month <= 12 && day > 0 && hour >= 0 && hour < 24 && minute >= 0 && minute < 60
}

/** Legacy map months have display fields but no surface diagnostics. */
/** Validate the optional fields recorded by recent browser runs. */
export function validEpsTemperature(field: Float32Array | undefined, points: number) {
  return field === undefined || (field instanceof Float32Array && field.length === points &&
    field.every(value => Number.isFinite(value) && value > 0))
}

export function validEpsPrecipitation(field: Float32Array | undefined, points: number) {
  return field === undefined || (field instanceof Float32Array && field.length === points &&
    field.every(value => Number.isFinite(value) && value >= 0))
}

function validSurfaceClimate(surface: EpsMonthlySurfaceClimate | undefined, points: number) {
  return surface === undefined || Boolean(surface &&
    surface.airTemperature2mK instanceof Float32Array && surface.airTemperature2mK.length === points &&
    surface.airTemperature2mK.every(value => Number.isFinite(value) && value > 0) &&
    surface.precipitationMm != null && validEpsPrecipitation(surface.precipitationMm, points) &&
    validEpsTemperature(surface.surfaceTemperatureK, points) &&
    (surface.seaIceFraction === undefined || (surface.seaIceFraction instanceof Float32Array &&
      surface.seaIceFraction.length === points && surface.seaIceFraction.every(value => value >= 0 && value <= 1))) &&
    (surface.seaLevelPressureHpa === undefined || (surface.seaLevelPressureHpa instanceof Float32Array &&
      surface.seaLevelPressureHpa.length === points && surface.seaLevelPressureHpa.every(value => Number.isFinite(value) && value > 0))))
}

/** Older preview frames may omit the global diagnostics. */
export function validGlobalMeans(means: EpsGlobalMeans | undefined) {
  return means === undefined || (Number.isFinite(means?.airTemperature2mC)
    && Number.isFinite(means?.precipitationMmPerDay) && means.precipitationMmPerDay >= 0)
}

export function createEpsLiveClimate(run: EpsLiveRun) {
  const { latitudeCentersDeg, longitudeCount, firstLongitudeDeg } = run.grid
  const points = latitudeCentersDeg.length * longitudeCount
  if (run.format !== 1 || (run.solver !== 'eps' && run.solver !== 'eps++')
    || !run.runId || !run.solverVersion || !Number.isFinite(run.secondsPerStep)
    || run.secondsPerStep <= 0 || !Number.isSafeInteger(longitudeCount) || longitudeCount < 2
    || !Number.isFinite(firstLongitudeDeg) || firstLongitudeDeg < -180 || firstLongitudeDeg >= 360
    || !Number.isSafeInteger(points) || !(latitudeCentersDeg instanceof Float64Array) || latitudeCentersDeg.length < 2
    || !latitudeCentersDeg.every((value, index) => Number.isFinite(value) && Math.abs(value) < 90
      && (index === 0 || value < latitudeCentersDeg[index - 1]))) {
    throw new RangeError('Invalid EPS live run or Gaussian grid')
  }

  let latest: (EpsLiveFrame & { readonly modelElapsedSeconds: number }) | null = null

  function cellIndex(latitudeDeg: number, longitudeDeg: number) {
    if (!Number.isFinite(latitudeDeg) || Math.abs(latitudeDeg) > 90 || !Number.isFinite(longitudeDeg)) return null
    const row = nearestLatitudeRow(latitudeCentersDeg, latitudeDeg)
    const wrappedDeg = ((longitudeDeg % 360 - firstLongitudeDeg) % 360 + 360) % 360
    const column = Math.round(wrappedDeg * longitudeCount / 360) % longitudeCount
    return row * longitudeCount + column
  }

  /** Check that a frame is on this run's grid and has complete finite fields. */
  function valid(frame: EpsClimateFields) {
    const fields = [epsFrameTemperatureK(frame), frame.lowestLayerWindEastMs, frame.lowestLayerWindNorthMs]
    return Number.isSafeInteger(frame.step) && frame.step >= 0 && Number.isFinite(frame.step * run.secondsPerStep)
      && validGlobalMeans(frame.globalMeans)
      && fields.every(values => values instanceof Float32Array && values.length === points && values.every(Number.isFinite))
  }

  let lastMonthStep = 0
  const validWindSpeed = (values: Float32Array | undefined) => values === undefined ||
    (values instanceof Float32Array && values.length === points && values.every(speed => Number.isFinite(speed) && speed >= 0))
  return {
    grid: run.grid,
    cellIndex,
    get latest() { return latest },
    accept(frame: EpsLiveFrame): boolean {
      if (frame.runId !== run.runId || (latest && frame.step <= latest.step)) return false
      const modelElapsedSeconds = frame.step * run.secondsPerStep
      if (frame.kind !== 'instantaneous' || !valid(frame) || !isModelDate(frame.modelDate) ||
        !validEpsTemperature(frame.airTemperature2mK, points) || !validEpsTemperature(frame.surfaceTemperatureK, points) ||
        !validEpsPrecipitation(frame.precipitationMmPerDay, points) || !validEpsTemperature(frame.seaLevelPressureHpa, points) ||
        !validEpsMapDiagnostics(frame.diagnostics, points)) {
        throw new RangeError('Invalid EPS instantaneous frame')
      }
      latest = { ...frame, modelElapsedSeconds }
      return true
    },
    /** Accept completed windows independently of current frame ordering. */
    acceptMonth(frame: EpsMonthlyFrame): boolean {
      if (frame.runId !== run.runId || frame.step <= lastMonthStep) return false
      const { day, hour, minute } = frame.modelDate ?? {}
      if (frame.kind !== 'monthly' || !valid(frame) || !isModelDate(frame.modelDate) || !Number.isSafeInteger(frame.fromStep)
        || frame.fromStep < lastMonthStep || frame.fromStep >= frame.step || day !== 1 || hour !== 0 || minute !== 0
        || !validSurfaceClimate(frame.surfaceClimate, points) || !validWindSpeed(frame.windSpeedMs) || !validEpsMapDiagnostics(frame.diagnostics, points)
        || (frame.energy !== undefined && !validEpsEnergyFlux(frame.energy))) {
        throw new RangeError('Invalid EPS monthly window')
      }
      lastMonthStep = frame.step
      return true
    },
    /** Validate an aggregate across disjoint model months or complete years. */
    acceptMean(frame: EpsMeanFrame): boolean {
      if (frame.runId !== run.runId) return false
      if (frame.kind !== 'mean' || !valid(frame) || !validSurfaceClimate(frame.surfaceClimate, points) || !validWindSpeed(frame.windSpeedMs)
        || !validEpsMapDiagnostics(frame.diagnostics, points)
        || (frame.windSpeedMs !== undefined && (!Number.isSafeInteger(frame.windSpeedPeriods)
          || frame.windSpeedPeriods! < 1 || frame.windSpeedPeriods! > frame.periods))
        || (frame.month !== null && (!Number.isSafeInteger(frame.month) || frame.month < 1 || frame.month > 12))
        || !Number.isSafeInteger(frame.sampleSteps) || frame.sampleSteps < 1 || frame.sampleSteps > frame.step
        || !Number.isSafeInteger(frame.periods) || frame.periods < 1 || frame.periods > frame.sampleSteps) {
        throw new RangeError('Invalid EPS averaged climate')
      }
      return true
    },
    sample(latitudeDeg: number, longitudeDeg: number, frame: EpsClimateFields | null = latest) {
      const index = cellIndex(latitudeDeg, longitudeDeg)
      if (!frame || index === null) return null
      return {
        index,
        temperatureC: epsFrameTemperatureK(frame)[index] - 273.15,
        windEastMs: frame.lowestLayerWindEastMs[index],
        windNorthMs: frame.lowestLayerWindNorthMs[index],
      }
    },
  }
}
