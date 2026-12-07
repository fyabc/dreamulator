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

export type EpsLiveFrame = {
  readonly kind: 'instantaneous'
  readonly runId: string
  readonly step: number
  readonly modelDate: EpsModelDate
  readonly lowestLayerWindEastMs: Float32Array
  readonly lowestLayerWindNorthMs: Float32Array
} & ({ readonly airTemperature2mK: Float32Array; readonly lowestLayerTemperatureK?: never }
  | { readonly lowestLayerTemperatureK: Float32Array; readonly airTemperature2mK?: never })

/** Read the displayed air temperature at the height supplied by the solver. */
export function epsFrameTemperatureK(frame: EpsLiveFrame) {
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
    && month > 0 && day > 0 && hour >= 0 && hour < 24 && minute >= 0 && minute < 60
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

  return {
    grid: run.grid,
    cellIndex,
    get latest() { return latest },
    accept(frame: EpsLiveFrame): boolean {
      if (frame.runId !== run.runId || (latest && frame.step <= latest.step)) return false
      const modelElapsedSeconds = frame.step * run.secondsPerStep
      const fields = [epsFrameTemperatureK(frame), frame.lowestLayerWindEastMs, frame.lowestLayerWindNorthMs]
      if (frame.kind !== 'instantaneous' || !Number.isSafeInteger(frame.step) || frame.step < 0
        || !Number.isFinite(modelElapsedSeconds) || !isModelDate(frame.modelDate)
        || !fields.every(values => values instanceof Float32Array && values.length === points && values.every(Number.isFinite))) {
        throw new RangeError('Invalid EPS instantaneous frame')
      }
      latest = { ...frame, modelElapsedSeconds }
      return true
    },
    sample(latitudeDeg: number, longitudeDeg: number) {
      const index = cellIndex(latitudeDeg, longitudeDeg)
      if (!latest || index === null) return null
      return {
        index,
        temperatureC: epsFrameTemperatureK(latest)[index] - 273.15,
        windEastMs: latest.lowestLayerWindEastMs[index],
        windNorthMs: latest.lowestLayerWindNorthMs[index],
      }
    },
  }
}
