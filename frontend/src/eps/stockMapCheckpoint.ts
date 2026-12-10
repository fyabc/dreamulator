import type { EpsMonthlyFrame } from '../playground/epsLiveClimate'
import type { StockSpectralResolution } from './stockSpectralGrid'

export const stockMapSolverVersion = 'ourwebeps-stock-map-v2'
export const stockMapMonthHistory = 12

/** Browser checkpoint envelope. The stock solver owns the versioned state payload. */
export interface StockMapCheckpoint {
  readonly format: 1
  readonly solverVersion: typeof stockMapSolverVersion
  readonly runId: string
  readonly resolution: StockSpectralResolution
  readonly step: number
  readonly rotationPeriodDays: number
  readonly obliquityDeg: number
  readonly state: string
  readonly monthlySums: Float32Array | null
  /** Surface diagnostics for a partial month. Older checkpoints lack this field. */
  readonly surfaceMonthlySums?: Float32Array | null
  readonly pressureMonthlySums?: Float32Array | null
  readonly months: readonly EpsMonthlyFrame[]
  readonly completeYear?: readonly EpsMonthlyFrame[]
}
