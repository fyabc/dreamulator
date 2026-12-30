import type { GcmInitialization } from './mapInitialization'
import type { EpsLiveRun, EpsMonthlyFrame } from '../playground/epsLiveClimate'
import type { EpsMapForcing } from './mapForcing'
import type { EpsMapSurface, EpsRasterVersion } from './mapSurface'
import { stockMapMonthAt } from './stockMapCalendar'
import type { StockSpectralResolution } from './stockSpectralGrid'

/** Match the simulation grid's float32 source geometry on browsers and the branch importer. */
export async function epsMeshSourceSha256(surface: EpsMapSurface) {
  if (surface.kind !== 'mesh') return null
  const bytes = new DataView(new ArrayBuffer(surface.samples.length * Float32Array.BYTES_PER_ELEMENT))
  for (let i = 0; i < surface.samples.length; i++) bytes.setFloat32(i * 4, surface.samples[i], true)
  const digest = await crypto.subtle.digest('SHA-256', bytes.buffer)
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

/** Identify twelve consecutive model months that cover one full orbit of this run. */
export function coversEpsYear(months: readonly EpsMonthlyFrame[], stepsPerOrbit: number, runId: string) {
  return months.length === 12 && months.every((frame, index) => {
    const window = stockMapMonthAt(frame.fromStep, stepsPerOrbit)
    return frame.runId === runId && frame.kind === 'monthly' && frame.modelDate.month === index + 1
      && frame.modelDate.year === months[0].modelDate.year && frame.modelDate.year === window.year
      && frame.modelDate.month === window.month && frame.fromStep === window.fromStep && frame.step === window.untilStep
      && (index === 0 || frame.fromStep === months[index - 1].step)
  })
}

/** A portable yearly archive needs complete surface diagnostics as well. */
export function isCompleteEpsYear(months: readonly EpsMonthlyFrame[], stepsPerOrbit: number, runId: string) {
  return coversEpsYear(months, stepsPerOrbit, runId) && months.every(frame => frame.surfaceClimate?.seaLevelPressureHpa !== undefined)
}

/** Serialize a closed window and its effective source as an independent result. */
export function encodeEpsClimateArchive(run: EpsLiveRun, resolution: StockSpectralResolution, stepsPerOrbit: number,
  forcing: EpsMapForcing, source: { initialization?: GcmInitialization; meshSha256: string | null; comparisonSha256: string; surfaceSha256: string;
    rasterSource?: EpsRasterVersion; radiusM: number; gravityMPerS2: number },
  elevationM: Float64Array, landMask: Uint8Array, months: readonly EpsMonthlyFrame[]) {
  return new Blob([JSON.stringify({
    format: 'dreamulator-eps-climate-v1', runId: run.runId, solverVersion: run.solverVersion, resolution, stepsPerOrbit,
    secondsPerStep: run.secondsPerStep, forcing, source,
    grid: { latitudeDeg: Array.from(run.grid.latitudeCentersDeg), longitudeCount: run.grid.longitudeCount,
      firstLongitudeDeg: run.grid.firstLongitudeDeg, elevationM: Array.from(elevationM), landMask: Array.from(landMask) },
    months: months.map(frame => {
      const surface = frame.surfaceClimate
      if (!surface?.seaLevelPressureHpa) throw new Error('EPS month lacks surface climate diagnostics')
      return { fromStep: frame.fromStep, untilStep: frame.step,
        airTemperature2mK: Array.from(surface.airTemperature2mK), precipitationMm: Array.from(surface.precipitationMm),
        seaLevelPressureHpa: Array.from(surface.seaLevelPressureHpa),
        lowestLayerWindEastMs: Array.from(frame.lowestLayerWindEastMs), lowestLayerWindNorthMs: Array.from(frame.lowestLayerWindNorthMs) }
    }),
  })], { type: 'application/json' })
}
