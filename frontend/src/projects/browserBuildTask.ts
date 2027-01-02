import { buildRecorder } from './buildCheckpoint'
import { create } from 'zustand'
import type { BuildJob, BuildStage } from '../api/buildJobs'
import type { BuildEvent } from './worldBuild.worker'
import { rememberBrowserBuildDuration } from './browserBuildTiming'

function recordEvent(stages: BuildStage[], event: BuildEvent, time: string) {
  const { step, planned_steps, ...state } = event
  const prior = stages.find(stage => stage.engine === state.engine)
  const steps = (prior?.steps ?? []).map(item => ({ ...item }))
  const current = steps[steps.length - 1]
  if (step) {
    const { plan: _plan, ...fields } = step
    if (current?.name === step.name && current.pass_number === step.pass_number) {
      Object.assign(current, fields)
    } else {
      if (current) current.finished_at = time
      steps.push({ ...fields, started_at: time, finished_at: null })
    }
  }
  const ended = state.state === 'succeeded' || state.state === 'failed' || state.state === 'skipped'
  if (ended && current) current.finished_at = time
  const stage = { ...state, started_at: prior?.started_at ?? (state.state === 'running' ? time : null),
    finished_at: ended ? time : null, steps, planned_steps: step?.plan ?? planned_steps ?? prior?.planned_steps }
  return prior ? stages.map(item => item === prior ? stage : item) : [...stages, stage]
}

type Phase = 'starting' | 'running' | 'saving' | 'done' | 'cancelled' | 'failed' | 'saveFailed' | 'changed'
interface Task {
  job: BuildJob
  name: string
  phase: Phase
  error?: string
  cancel?: () => void
  acknowledged: boolean
}

// The worker belongs to the tab. Neither a route change nor a layout breakpoint
// owns its lifetime. Keep only progress here, never the project or its map blobs.
export const useBrowserBuild = create<{ task: Task | null }>(() => ({ task: null }))

export function reusedAll(job: BuildJob) {
  return job.stages.length > 0 && job.stages.every(stage => stage.state === 'skipped')
}

export function busy(task: Task | null | undefined) {
  return task?.phase === 'starting' || task?.phase === 'running' || task?.phase === 'saving'
}

function warnBeforeUnload(event: BeforeUnloadEvent) {
  event.preventDefault()
  event.returnValue = true
}

type Execute = (signal: AbortSignal, progress: (event: BuildEvent | 'saving') => void) => Promise<{ savedAt: string }>

export async function startBrowserBuild(world: string, name: string, execute: Execute, revision = 0, cells?: number, mode: 'full' | 'copy' = 'full',
  options?: import('./browserSchedule').Schedule & { branch?: string }) {
  if (busy(useBrowserBuild.getState().task)) return false
  const run = new AbortController()
  const started = new Date().toISOString()
  const clockStart = performance.now()
  const initial: BuildJob = { id: crypto.randomUUID(), world, branch: options?.branch ?? null, engine: null, start_layer: options?.start_layer ?? null,
    force: options ? !!options.force || options.seed != null : true, state: 'running', created_at: started, started_at: started, updated_at: started,
    finished_at: null, elapsed_seconds: 0, current_engine: null, stages: [], result: null, error: null }
  // An unpublished copy has no project to resume or link to. Its modal owns progress.
  const recorder = mode === 'full' ? buildRecorder(world, initial.id, revision, cells) : undefined
  const elapsed = () => (performance.now() - clockStart) / 1000
  function cancel() {
    if (task.phase === 'running' || task.phase === 'starting') run.abort()
  }
  let task: Task = { name, job: initial, phase: 'starting', cancel, acknowledged: mode === 'copy' }
  function publish(phase: Phase, changes: Partial<BuildJob> = {}, error?: string) {
    const updated_at = new Date().toISOString()
    const job = { ...task.job, updated_at, elapsed_seconds: elapsed(), ...changes }
    task = { ...task, phase, job, error }
    // Climate adoption resumes computation after the first durable save.
    task.cancel = phase === 'running' || phase === 'starting' ? cancel : undefined
    if (!busy(task)) job.finished_at = updated_at
    if (phase === 'starting' || phase === 'running' || phase === 'saving') recorder?.write(job, phase)
    useBrowserBuild.setState({ task })
  }
  function flush() {
    const { job, phase } = task
    if (phase === 'starting' || phase === 'running' || phase === 'saving') {
      recorder?.write({ ...job, elapsed_seconds: elapsed() }, phase, true)
    }
  }
  window.addEventListener('pagehide', flush)
  window.document?.addEventListener('visibilitychange', flush)
  window.addEventListener('beforeunload', warnBeforeUnload)
  publish('starting')
  const timer = window.setInterval(() => publish(task.phase), 1000)
  try {
    const result = await execute(run.signal, event => {
      if (event === 'saving') publish('saving')
      else publish('running', { stages: recordEvent(task.job.stages, event, new Date().toISOString()) })
    })
    publish('done', { state: 'succeeded' })
    if (mode === 'full' && !reusedAll(task.job)) rememberBrowserBuildDuration(world, result.savedAt, task.job.elapsed_seconds)
    return true
  } catch (error) {
    if (run.signal.aborted) publish('cancelled', { state: 'failed' })
    else {
      const changed = error instanceof DOMException && error.name === 'WorldChangedError'
      const phase = changed ? 'changed' : task.phase === 'saving' ? 'saveFailed' : 'failed'
      publish(phase, { state: 'failed' }, error instanceof Error ? error.message : String(error))
    }
    return false
  } finally {
    window.clearInterval(timer)
    window.removeEventListener('pagehide', flush)
    window.document?.removeEventListener('visibilitychange', flush)
    window.removeEventListener('beforeunload', warnBeforeUnload)
    if (mode === 'copy' && useBrowserBuild.getState().task === task) useBrowserBuild.setState({ task: null })
    await recorder?.clear()
  }
}
