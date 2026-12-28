import type { BuildJob } from '../api/buildJobs'

import { checkpointRecord } from './buildCheckpointStore'

export type Checkpoint = {
  jobId: string
  revision: number
  phase: 'starting' | 'running' | 'saving'
  layer: string | null
  completed: string | null
  seconds: number
  time: number
  cells?: number
}

export async function readBuildCheckpoint(world: string, revision?: number): Promise<Checkpoint | undefined> {
  try {
    const value = await checkpointRecord(world)
    if (typeof value?.jobId !== 'string' || !Number.isFinite(value.revision) ||
      (revision !== undefined && value.revision !== revision) ||
      !['starting', 'running', 'saving'].includes(value.phase) ||
      ![value.layer, value.completed].every(layer => layer === null || (typeof layer === 'string' && /^[a-z]+$/.test(layer))) ||
      !Number.isSafeInteger(value.seconds) || value.seconds < 0 || !Number.isFinite(new Date(value.time).getTime()) ||
      (value.cells !== undefined && !Number.isSafeInteger(value.cells))) return
    return value
  } catch { return }
}

// Keep a small progress marker separate from the transaction that replaces a completed build.
export function buildRecorder(world: string, jobId: string, revision: number, cells?: number) {
  let last: Checkpoint | undefined
  function write(job: BuildJob, phase: Checkpoint['phase'], flush = false) {
    const seconds = Math.floor(job.elapsed_seconds)
    const stage = job.stages.find(item => item.state === 'running' || item.state === 'validating')
    const layer = phase === 'running' ? stage?.layer ?? null : null
    const completed = [...job.stages].reverse().find(item => item.state === 'succeeded')?.layer ?? null
    if (!flush && last && last.phase === phase && last.layer === layer && last.completed === completed &&
      seconds < last.seconds + 5) return
    const entry = { jobId, revision, phase, layer, completed, seconds, time: Date.now(), cells }
    const initial = !last
    last = entry
    // Compare ownership in the same transaction, even when two tabs start together.
    void checkpointRecord(world, prior => initial || prior?.jobId === jobId ? entry : prior)
      .catch(() => { /* Progress reporting must not prevent a build. */ })
  }
  async function clear() {
    await checkpointRecord(world, prior => prior?.jobId === jobId ? undefined : prior)
      .catch(() => { /* A saved world has a new revision and ignores old progress. */ })
  }
  return { write, clear }
}
