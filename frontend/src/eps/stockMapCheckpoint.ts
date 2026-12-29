import type { RunPlan } from './runControl'
import type { EpsGlobalMeans, EpsMonthlyFrame } from '../playground/epsLiveClimate'
import type { EpsEnergyYear } from './stockMapBalance'
import type { EpsClimateMeansCheckpoint } from './stockMapClimateMeans'
import type { EpsMapInput, EpsMapEnvironment, EpsMapSurface, EpsRasterVersion } from './mapSurface'
import type { StockSpectralResolution } from './stockSpectralGrid'
import type { GcmInitialization } from './mapInitialization'
import { legacyStockMapTimestepMinutes, type StockMapTimestepMinutes } from './stockMapCalendar'

export const stockMapSolverVersion = 'ourwebeps-stock-map-v2'
export const stockMapMonthHistory = 12

/** Browser checkpoint envelope. The stock solver owns the versioned state payload. */
export interface StockMapCheckpoint {
  readonly format: 1
  readonly solverVersion: typeof stockMapSolverVersion
  readonly runId: string
  readonly resolution: StockSpectralResolution
  /** Checkpoints without this field use the original 15-minute step. */
  readonly timestepMinutes?: StockMapTimestepMinutes
  readonly step: number
  readonly savedYear?: number
  readonly surfaceKind?: EpsMapSurface['kind']
  readonly rasterSource?: EpsRasterVersion
  readonly rotationPeriodDays: number
  readonly obliquityDeg: number
  /** Effective radius, gravity and forcing. Older checkpoints only record spin and obliquity here. */
  readonly environment?: EpsMapEnvironment
  /** The effective initialization reconstructs the solver request checksum. */
  readonly initialization?: GcmInitialization
  /** Execution policy is portable but not part of the solver input digest. */
  readonly runPlan?: RunPlan
  readonly state: string
  readonly monthlySums: Float32Array | null
  /** Surface diagnostics for a partial month. Older checkpoints lack this field. */
  readonly surfaceMonthlySums?: Float32Array | null
  readonly pressureMonthlySums?: Float32Array | null
  readonly energyMonthlySums?: Float32Array | null
  readonly windMonthlySums?: Float32Array | null
  readonly thermalMonthlySums?: Float32Array | null
  readonly diagnosticMonthlySums?: Float32Array | null
  readonly latestDiagnostics?: Float32Array
  readonly latestAirTemperature2mK?: Float32Array
  readonly latestPrecipitationMmPerDay?: Float32Array
  readonly energyYears?: readonly EpsEnergyYear[]
  readonly latestGlobalMeans?: EpsGlobalMeans
  readonly months: readonly EpsMonthlyFrame[]
  readonly completeYear?: readonly EpsMonthlyFrame[]
  readonly climateMeans?: EpsClimateMeansCheckpoint
}

export function stockMapCheckpointTimestep(checkpoint: StockMapCheckpoint): StockMapTimestepMinutes {
  return checkpoint.timestepMinutes ?? legacyStockMapTimestepMinutes
}

/** Pair saved run settings with the current terrain, which is checked by the solver's input digests. */
export function restoreStockMapInput(input: EpsMapInput, checkpoint: StockMapCheckpoint): EpsMapInput {
  const saved = checkpoint.rasterSource
  const current = input.surface.kind === 'raster' ? input.surface.version : undefined
  if (saved && (!current || saved.sha256 !== current.sha256 || saved.width !== current.width ||
      saved.height !== current.height || saved.minM !== current.minM || saved.maxM !== current.maxM ||
      saved.seaLevelM !== current.seaLevelM)) throw new EpsRasterChangedError()
  if (checkpoint.environment) return { ...checkpoint.environment, surface: input.surface }
  return { ...input, forcing: { ...input.forcing,
    rotationPeriodDays: checkpoint.rotationPeriodDays, obliquityDeg: checkpoint.obliquityDeg } }
}

/** The saved run belongs to a different version of the official heightmap. */
export class EpsRasterChangedError extends Error {}
