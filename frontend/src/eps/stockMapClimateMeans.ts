import { secondsPerClimateDay } from '../climate-core/climateInput'
import { epsFrameTemperatureK, type EpsMeanFrame, type EpsMonthlyFrame } from '../playground/epsLiveClimate'
import { coversEpsYear } from './stockMapClimateArchive'
import { epsMapDiagnosticPlanes, validEpsMapDiagnostics } from './mapDiagnostics'

interface ClimateMeanSums {
  step: number
  steps: number
  periods: number
  surfaceSteps: number
  surfacePeriods: number
  pressureSteps: number
  values: Float64Array
  wind?: { steps: number; periods: number; values: Float64Array }
  skin?: { steps: number; values: Float64Array }
  diagnostics?: { steps: number; periods: number; values: Float32Array }
}

export interface EpsClimateMeansCheckpoint {
  months: (ClimateMeanSums | null)[]
  annual: ClimateMeanSums | null
}

const planes = 6

/** Accumulate twelve same-month means and one full-year mean with bounded storage. */
export function createEpsClimateMeans({ points, stepsPerOrbit, secondsPerStep, runId, areaMean }: {
  points: number; stepsPerOrbit: number; secondsPerStep: number; runId: string
  areaMean: (field: Float32Array) => number
}, restart?: { step: number; means?: EpsClimateMeansCheckpoint }) {
  const state: EpsClimateMeansCheckpoint = restart?.means ?? { months: Array(12).fill(null), annual: null }

  /** A restored accumulator must fit the grid and describe only completed samples. */
  function valid(sums: ClimateMeanSums | null, limit: number) {
    if (sums === null) return true
    if (!sums || !(sums.values instanceof Float64Array) || sums.values.length !== planes * points
      || !sums.values.every(Number.isFinite)) return false
    const { step, steps, periods, surfaceSteps, surfacePeriods, pressureSteps, wind } = sums
    return [step, steps, periods, surfaceSteps, surfacePeriods, pressureSteps].every(value => Number.isSafeInteger(value) && value >= 0)
      && periods > 0 && periods <= steps && steps <= step && step <= limit
      && surfaceSteps <= steps && surfacePeriods <= periods && surfacePeriods <= surfaceSteps
      && (surfaceSteps === 0) === (surfacePeriods === 0) && pressureSteps <= surfaceSteps
      && (sums.diagnostics === undefined || (sums.diagnostics?.values != null &&
        Number.isSafeInteger(sums.diagnostics.steps) && sums.diagnostics.steps > 0 && sums.diagnostics.steps <= steps &&
        Number.isSafeInteger(sums.diagnostics.periods) && sums.diagnostics.periods > 0 && sums.diagnostics.periods <= periods &&
        validEpsMapDiagnostics(sums.diagnostics.values, points)))
      && (sums.skin === undefined || (Number.isSafeInteger(sums.skin?.steps) && sums.skin.steps > 0 && sums.skin.steps <= surfaceSteps
        && sums.skin.values instanceof Float64Array && sums.skin.values.length === points
        && sums.skin.values.every(value => Number.isFinite(value) && value > 0)))
      && (wind === undefined || (Number.isSafeInteger(wind?.steps) && wind.steps > 0 && wind.steps <= steps
        && Number.isSafeInteger(wind.periods) && wind.periods > 0 && wind.periods <= periods && wind.periods <= wind.steps
        && wind.values instanceof Float64Array && wind.values.length === points
        && wind.values.every(value => Number.isFinite(value) && value >= 0)))
  }

  if (restart?.means && (!Array.isArray(state.months) || state.months.length !== 12
    || !state.months.every(sums => valid(sums, restart.step)) || !valid(state.annual, restart.step))) {
    throw new TypeError('Invalid EPS climatology checkpoint')
  }

  /** Add one whole period, weighting means by sampled steps and rain by accumulated depth. */
  function addPeriod(previous: ClimateMeanSums | null, frames: readonly EpsMonthlyFrame[]) {
    const first = frames[0]
    const last = frames[frames.length - 1]
    if (previous && previous.step > first.fromStep) throw new RangeError('EPS average windows overlap')
    const sums = previous ?? { step: 0, steps: 0, periods: 0, surfaceSteps: 0, surfacePeriods: 0, pressureSteps: 0,
      values: new Float64Array(planes * points) }
    const withSurface = frames.every(frame => frame.surfaceClimate !== undefined)
    const withPressure = withSurface && frames.every(frame => frame.surfaceClimate?.seaLevelPressureHpa !== undefined)
    const skin = frames.every(frame => frame.surfaceClimate?.surfaceTemperatureK !== undefined)
      ? sums.skin ??= { steps: 0, values: new Float64Array(points) } : undefined
    const steps = last.step - first.fromStep
    const wind = frames.every(frame => frame.windSpeedMs !== undefined)
      ? sums.wind ??= { steps: 0, periods: 0, values: new Float64Array(points) } : undefined
    const diagnostics = frames.every(frame => frame.diagnostics !== undefined)
      ? sums.diagnostics ??= { steps: 0, periods: 0, values: new Float32Array(first.diagnostics!.length) } : undefined
    for (const frame of frames) {
      const weight = frame.step - frame.fromStep
      const surface = frame.surfaceClimate
      const fields = [epsFrameTemperatureK(frame), frame.lowestLayerWindEastMs, frame.lowestLayerWindNorthMs,
        withSurface ? surface?.airTemperature2mK : undefined, withSurface ? surface?.precipitationMm : undefined,
        withPressure ? surface?.seaLevelPressureHpa : undefined]
      for (const [plane, field] of fields.entries()) {
        if (!field) continue
        const offset = plane * points
        const scale = plane === 4 ? 1 : weight
        for (let i = 0; i < points; i++) sums.values[offset + i] += field[i] * scale
      }
      if (wind && frame.windSpeedMs) {
        for (let i = 0; i < points; i++) wind.values[i] += frame.windSpeedMs[i] * weight
      }
      if (skin && surface?.surfaceTemperatureK) {
        for (let i = 0; i < points; i++) skin.values[i] += surface.surfaceTemperatureK[i] * weight
      }
      if (diagnostics && frame.diagnostics) {
        diagnostics.steps += weight
        const fraction = weight / diagnostics.steps
        for (let i = 0; i < diagnostics.values.length; i++) {
          diagnostics.values[i] += (frame.diagnostics[i] - diagnostics.values[i]) * fraction
        }
      }
    }
    sums.step = last.step
    sums.steps += steps
    sums.periods++
    if (withSurface) {
      sums.surfaceSteps += steps
      sums.surfacePeriods++
    }
    if (withPressure) sums.pressureSteps += steps
    if (skin) skin.steps += steps
    if (diagnostics) diagnostics.periods++
    if (wind) {
      wind.steps += steps
      wind.periods++
    }
    return sums
  }

  /** Publish the current mean as independent display arrays. */
  function frame(sums: ClimateMeanSums, month: number | null): EpsMeanFrame {
    const mean = (plane: number, denominator: number) => Float32Array.from(
      sums.values.subarray(points * plane, points * (plane + 1)), value => value / denominator)
    const skin = sums.skin
    const surfaceClimate = sums.surfacePeriods > 0 ? {
      airTemperature2mK: mean(3, sums.surfaceSteps),
      precipitationMm: mean(4, sums.surfacePeriods),
      seaLevelPressureHpa: sums.pressureSteps ? mean(5, sums.pressureSteps) : undefined,
      surfaceTemperatureK: skin && Float32Array.from(skin.values, value => value / skin.steps),
    } : undefined
    const lowestLayerTemperatureK = mean(0, sums.steps)
    const surfaceTemperatureK = surfaceClimate?.surfaceTemperatureK
    const windSpeedMs = sums.wind && Float32Array.from(sums.wind.values, value => value / sums.wind!.steps)
    const diagnostics = sums.diagnostics?.values.slice()
    return {
      kind: 'mean', runId, month, periods: sums.periods, step: sums.step, sampleSteps: sums.steps,
      lowestLayerTemperatureK, lowestLayerWindEastMs: mean(1, sums.steps),
      lowestLayerWindNorthMs: mean(2, sums.steps), surfaceClimate,
      windSpeedMs,
      diagnostics,
      diagnosticSampleSteps: sums.diagnostics?.steps,
      diagnosticPeriods: sums.diagnostics?.periods,
      diagnosticGlobalMeans: diagnostics && Float32Array.from(epsMapDiagnosticPlanes,
        (_, plane) => areaMean(diagnostics.subarray(plane * points, (plane + 1) * points))),
      windSpeedPeriods: sums.wind?.periods,
      mapGlobalMeans: {
        lowestTemperatureC: areaMean(lowestLayerTemperatureK) - 273.15,
        surfaceTemperatureC: surfaceTemperatureK ? areaMean(surfaceTemperatureK) - 273.15 : undefined,
        windSpeedMs: windSpeedMs ? areaMean(windSpeedMs) : undefined,
        precipitationMm: surfaceClimate ? areaMean(surfaceClimate.precipitationMm) : undefined,
        seaLevelPressureHpa: surfaceClimate?.seaLevelPressureHpa ? areaMean(surfaceClimate.seaLevelPressureHpa) : undefined,
      },
      globalMeans: surfaceClimate && {
        airTemperature2mC: areaMean(surfaceClimate.airTemperature2mK) - 273.15,
        precipitationMmPerDay: areaMean(surfaceClimate.precipitationMm) * sums.surfacePeriods
          * secondsPerClimateDay / (sums.surfaceSteps * secondsPerStep),
      },
    }
  }

  /** Update the requested month's slot and update the year only on a complete orbit. */
  function add(month: EpsMonthlyFrame, recent: readonly EpsMonthlyFrame[]) {
    const index = month.modelDate.month - 1
    state.months[index] = addPeriod(state.months[index], [month])
    const endOfYear = index === 11 && coversEpsYear(recent, stepsPerOrbit, runId)
    if (endOfYear) state.annual = addPeriod(state.annual, recent)
    return endOfYear
  }

  return {
    add,
    /** Read the mean for a calendar slot, or the complete-year aggregate. */
    view(month: number | null) {
      const sums = month === null ? state.annual : state.months[month - 1]
      return sums ? frame(sums, month) : null
    },
    checkpoint: () => state,
  }
}
