import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { ApiError } from '../../api/client'
import type { HardwareGpu } from '../../compute/webGpuDevice'
import type { RefinementBackend } from './refinementOptions'
import type { LocalRegionJobs } from './useLocalRegionJob'
import { useBrowserTerrainRun, type BrowserTerrainJob, type BrowserTerrainResult, type TerrainRunState } from './useBrowserTerrainRun'
import type { RegionRefinementSource } from './types'
import type { TerrainProgress } from './terrainRefinement'

type Notice = { text: string; role?: 'status' | 'alert'; tone?: 'warning' | 'success' }
type RunDetail = { text?: string; gauge?: { label: string; value?: number; max?: number } }

export interface RefinementRunView {
  timeline?: {
    heading: string
    stages: { id: string; label: string }[]
    current: string
    details?: RunDetail[]
    failed?: boolean
  }
  notices?: Notice[]
  reconnect?: { label: string; retry: () => void }
}

type RefinementRequest = { backend: 'local'; source: RegionRefinementSource } |
  { backend: 'webgpu'; job: BrowserTerrainJob; gpu: HardwareGpu; onResult: (result: BrowserTerrainResult) => void;
    onProgress?: (progress: TerrainProgress) => void }

const modelStages = ['coarse', 'base', 'decoder'] as const
const localStages = ['preparing', 'terrain', 'hydrology', 'publishing'] as const

function elapsedTime(milliseconds: number) {
  const seconds = Math.floor(Math.max(0, milliseconds) / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

function elapsedNotice(t: TFunction<'map'>, run: number, phase: number): Notice {
  return { text: t('packs.compute.elapsed', { run: elapsedTime(run), phase: elapsedTime(phase) }) }
}

function browserView(state: TerrainRunState, t: TFunction<'map'>, now: number, language: string): RefinementRunView {
  const compute = (key: string, options?: Record<string, unknown>) => t(`packs.compute.${key}`, options)
  const cacheWarning: Notice = { text: compute('cacheUnavailable'), tone: 'warning' }
  if (state.kind === 'idle') return {}
  if (state.kind === 'cancelled') return { notices: [{ text: compute('cancelled'), role: 'status' }] }
  if (state.kind === 'completed') return {
    notices: [
      { text: compute('completed', { run: elapsedTime(state.elapsed) }), role: 'status' },
      ...(state.repository ? [{ text: compute('repositoryDone', state.repository), tone: 'success' as const }] : []),
      ...(state.cacheUnavailable ? [cacheWarning] : []),
    ],
  }
  const { progress } = state
  const phase = compute(`phase.${progress.phase}`)
  const current = progress.stage ?? (progress.phase === 'finalize' || progress.phase === 'blend' ? 'finalize' : 'prepare')
  const heading = progress.stage ? compute('stageProgress', {
    stage: compute(`stage.${progress.stage}`), phase, step: modelStages.indexOf(progress.stage) + 1,
  }) : phase
  const stages = [
    { id: 'prepare', label: compute('phase.prepare') },
    ...modelStages.map(id => ({ id, label: compute(`stage.${id}`) })),
    { id: 'finalize', label: compute('phase.finalize') },
  ]
  if (state.kind === 'error') {
    const missingSource = /Missing world TD source|No static TD source|Missing conditioning data|Missing climate/i.test(state.message)
    return {
      timeline: { stages, current, failed: true,
        heading: compute('failedAt', { heading }) + ' ' +
          compute(state.deviceLost ? 'deviceLost' : missingSource ? 'errorMissingWorldSource' : 'error') },
      ...(state.message ? { notices: [{ text: compute('errorDetail', { detail: state.message }) }] } : {}),
    }
  }
  const details: RunDetail[] = []
  if (progress.repository && progress.repository.total > 0) details.push({
    text: compute('repositoryProgress', progress.repository),
    gauge: { label: compute('repositoryLabel'), value: progress.repository.done, max: progress.repository.total },
  })
  if (state.kind === 'running') {
    if (progress.phase === 'download' || progress.phase === 'cacheRead') {
      const number = new Intl.NumberFormat(language, { maximumFractionDigits: 1 })
      details.push({
        text: compute('received', { received: number.format(progress.received / 1e6), total: number.format(progress.total / 1e6),
          percent: Math.floor(progress.received / progress.total * 100) }),
        gauge: { label: phase, value: progress.received, max: progress.total },
      })
    } else if (progress.phase === 'initialize') details.push({ text: compute('initializeHint') })
    else if (progress.phase === 'compile' || progress.phase === 'tiles') {
      const { done, total } = progress
      const label = progress.phase === 'compile' ? 'compileProgress' : done === total ? 'tilesComplete' : 'tilesActive'
      details.push({
        text: compute(label, { done, total, next: done + 1 }),
        gauge: { label: phase, value: done, max: total },
      })
      if (progress.phase === 'tiles' && progress.inference) {
        const inference = progress.inference
        details.push({ text: compute('inferenceProgress', { done: inference.done, total: inference.total }) })
        const step = inference.done + 1
        if (inference.status === 'preparing') details.push({ text: compute('inferencePreparing') })
        else if (inference.status === 'applying') details.push({ text: compute('inferenceApplying', { step }) })
        else if (inference.status === 'waiting') {
          details.push({ text: compute('inferenceWaiting', { step,
            elapsed: elapsedTime(performance.timeOrigin + now - inference.startedAt) }) })
          if (done === 0 && inference.done === 0) details.push({ text: compute('firstInferenceHint') })
        }
      }
    }
  }
  return {
    timeline: { heading: state.kind === 'cancelling' ? compute('cancelling') : heading, stages, current, details },
    notices: [
      elapsedNotice(t, now - state.startedAt, now - state.phaseStartedAt),
      ...(state.kind === 'running' ? [{ text: compute('foregroundHint') }] : []),
      ...(state.cacheUnavailable ? [cacheWarning] : []),
    ],
  }
}

function localView(jobs: LocalRegionJobs | undefined, t: TFunction<'map'>, now: number, stageStartedAt: number,
  missing: boolean, cancelling: boolean): RefinementRunView {
  if (!jobs) return {}
  const job = jobs.job.data
  const notices: Notice[] = []
  const view: RefinementRunView = { notices }
  if (missing) notices.push({ role: 'status', text: t('packs.refinement.missing') })
  else if (jobs.job.error) view.reconnect = {
    label: t('packs.refinement.reconnect'), retry: () => void jobs.job.refetch(),
  }
  const requestError = jobs.cancel.error ?? jobs.start.error
  if (requestError) notices.push({ role: 'alert', text: requestError.message })
  if (!jobs.start.isPending && job?.state === 'succeeded') {
    notices.push({ role: 'status', text: t('packs.compute.completed', { run: elapsedTime(job.elapsed_seconds * 1000) }) })
    if (job.result_tier) notices.push({
      role: 'status', tone: 'success', text: t('packs.refinement.repoWritten', { tier: job.result_tier, count: job.result_tiles ?? 0 }),
    })
  } else if (!jobs.start.isPending && job?.state === 'cancelled') {
    notices.push({ role: 'status', text: t('packs.compute.cancelled') })
  } else if (jobs.ongoing || jobs.start.isPending || job?.state === 'failed') {
    const current = jobs.start.isPending ? 'preparing' : job?.stage ?? 'preparing'
    const stages = localStages.map(id => ({ id, label: t(`packs.refinement.step.${id}`) }))
    const index = localStages.indexOf(current)
    const stage = stages[index].label
    const failed = !jobs.start.isPending && job?.state === 'failed'
    const details: RunDetail[] = []
    const progress = job?.progress?.stage === current ? job.progress : undefined
    if (!failed && progress && progress.total > 0) {
      details.push({
        text: t('packs.refinement.stageDetail', { done: progress.done, total: progress.total,
          unit: t(`packs.refinement.unit.${progress.unit}`) }),
        gauge: { label: t('packs.refinement.stageDetailLabel', { stage }), value: progress.done, max: progress.total },
      })
      if (progress.sub) details.push({
        text: t('packs.refinement.subStep', {
          stage: progress.sub.stage === 'load' ? t('packs.refinement.subLoad')
            : progress.sub.stage === 'conditioning' ? t('packs.refinement.subConditioning')
              : t(`packs.compute.stage.${progress.sub.stage}`), step: progress.sub.step,
        }),
        gauge: { label: t('packs.refinement.subStepLabel') },
      })
    }
    const heading = failed ? [t('packs.refinement.failed'), job?.error].filter(Boolean).join(' ')
      : cancelling ? t('packs.compute.cancelling') : t('packs.refinement.stageProgress', { step: index + 1, count: stages.length, stage })
    view.timeline = { heading, stages, current, details, failed }
    if (!failed) notices.push(elapsedNotice(t, jobs.start.isPending ? 0 : (job?.elapsed_seconds ?? 0) * 1000,
      now - stageStartedAt))
  }
  return view
}

/** Translates either execution backend's job state into the shared form controls and progress view. */
export function useRefinementRun(backend: RefinementBackend, jobs: LocalRegionJobs | undefined,
  selectionKey?: string, onBrowserRunning?: (running: boolean) => void) {
  const { t, i18n } = useTranslation('map')
  const local = backend === 'local'
  const browser = useBrowserTerrainRun(!local, selectionKey)
  const reportRunning = useRef(onBrowserRunning)
  reportRunning.current = onBrowserRunning
  useEffect(() => { reportRunning.current?.(browser.busy) }, [browser.busy])
  useEffect(() => () => reportRunning.current?.(false), [])

  const job = jobs?.job.data
  const jobError = jobs?.job.error
  const missing = jobError instanceof ApiError && jobError.status === 404
  const cancellable = local ? !!(jobs?.ongoing && job && job.stage !== 'publishing') : browser.busy
  const cancelling = local ? !!(job && jobs?.cancel.variables === job.id &&
    (jobs.cancel.isPending || jobs.cancel.isSuccess)) : browser.state.kind === 'cancelling'
  const busy = local ? !!(jobs?.ongoing || jobs?.start.isPending) : browser.busy
  const [now, setNow] = useState(() => performance.now())
  const [stageStartedAt, setStageStartedAt] = useState(now)
  useEffect(() => {
    if (!busy) return
    const timer = window.setInterval(() => setNow(performance.now()), 1000)
    return () => window.clearInterval(timer)
  }, [busy])
  const starting = jobs?.start.isPending
  useEffect(() => { setStageStartedAt(performance.now()) }, [job?.id, job?.stage, starting])

  return {
    busy, cancellable, cancelling,
    view: local ? localView(jobs, t, now, stageStartedAt, missing, cancelling) : browserView(browser.state, t, now, i18n.language),
    canStartLocal: !!jobs && (jobs.jobId === null || jobs.job.isSuccess || missing),
    start(request: RefinementRequest) {
      if (busy || request.backend !== backend) return
      if (request.backend === 'local') {
        jobs?.cancel.reset()
        jobs?.start.mutate(request.source)
      } else void browser.run(request.job, request.gpu, request.onResult, request.onProgress)
    },
    cancel() {
      if (!cancellable || cancelling) return
      if (local) {
        if (job) jobs?.cancel.mutate(job.id)
      } else browser.cancel()
    },
  }
}
