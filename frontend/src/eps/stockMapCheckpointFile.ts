import { validRunPlan } from './runControl'
import { decodeCheckpointArrays, encodeCheckpointArrays } from './checkpointArrays'
import { validGlobalMeans } from '../playground/epsLiveClimate'
import { stockMapSolverVersion, type StockMapCheckpoint } from './stockMapCheckpoint'
import { validGcmInitialization } from './mapInitialization'
import { validStockMapTimestep } from './stockMapCalendar'

const fileFormat = 'dreamulator-eps-checkpoint-v1'
// A T42 checkpoint can include all ten levels of four atmospheric fields
// in each stored model month and each climatology slot.
const fileLimit = 128 * 1024 ** 2

/** Keep the solver state and typed monthly fields together in a portable file. */
export function encodeStockMapCheckpointFile(checkpoint: StockMapCheckpoint) {
  return new Blob([encodeCheckpointArrays({ format: fileFormat, checkpoint })], { type: 'application/json' })
}

/** Decode the file envelope. The solver separately checks the effective inputs and state. */
export async function readStockMapCheckpointFile(file: Blob): Promise<StockMapCheckpoint> {
  if (!file.size || file.size > fileLimit) throw new TypeError('Invalid EPS checkpoint file size')
  const envelope = decodeCheckpointArrays(await file.text()) as { format?: string; checkpoint?: StockMapCheckpoint } | null
  const checkpoint = envelope?.checkpoint
  if (envelope?.format !== fileFormat || checkpoint?.format !== 1 || checkpoint.solverVersion !== stockMapSolverVersion
    || (checkpoint.resolution !== 21 && checkpoint.resolution !== 42) || typeof checkpoint.runId !== 'string' || !checkpoint.runId
    || (checkpoint.timestepMinutes !== undefined && !validStockMapTimestep(checkpoint.timestepMinutes))
    || !Number.isSafeInteger(checkpoint.step) || checkpoint.step < 1 || typeof checkpoint.state !== 'string'
    || (checkpoint.surfaceKind !== undefined && checkpoint.surfaceKind !== 'mesh' && checkpoint.surfaceKind !== 'raster')
    || (checkpoint.runPlan !== undefined && !validRunPlan(checkpoint.runPlan))
    || (checkpoint.initialization !== undefined && !validGcmInitialization(checkpoint.initialization))
    || !validGlobalMeans(checkpoint.latestGlobalMeans)) {
    throw new TypeError('Invalid EPS checkpoint file')
  }
  return checkpoint
}
