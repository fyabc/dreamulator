import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import ProgressTimeline, { type TimelineItem } from '../../components/ProgressTimeline'
import type { TerrainStage } from './terrainRefinement'
import type { ProgressState, TerrainRunState } from './useBrowserTerrainRun'
import type { RegionRefinementJob } from './types'

const modelStages = ['coarse', 'base', 'decoder'] as const satisfies readonly TerrainStage[]
const localStages: readonly RegionRefinementJob['stage'][] = ['preparing', 'terrain', 'hydrology', 'publishing']

function elapsedTime(milliseconds: number) {
  const seconds = Math.floor(Math.max(0, milliseconds) / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

function useClock(running: boolean) {
  const [now, setNow] = useState(() => performance.now())
  useEffect(() => {
    if (!running) return
    const timer = window.setInterval(() => setNow(performance.now()), 1000)
    return () => window.clearInterval(timer)
  }, [running])
  return now
}

function RunTimeline({ heading, stages, current, detail, failed, children }: {
  heading: string
  stages: { id: string; label: string }[]
  current: string
  detail?: ReactNode
  failed?: boolean
  children?: ReactNode
}) {
  const titleId = useId()
  const active = stages.findIndex(stage => stage.id === current)
  const items: TimelineItem[] = stages.map((stage, index) => ({
    ...stage,
    state: index < active ? 'done' : index === active ? failed ? 'failed' : 'active' : 'pending',
    detail: index === active ? detail : undefined,
  }))
  return <section aria-labelledby={titleId} className="space-y-2 border-t border-space-border pt-2">
    <p id={titleId} role={failed ? 'alert' : 'status'} className={failed ? 'text-red-300' : 'font-semibold text-gray-100'}>{heading}</p>
    <ProgressTimeline items={items} titleId={titleId} current={current} follow={!failed} />
    {children}
  </section>
}

function StageProgress({ value, max, label }: { value?: number; max?: number; label: string }) {
  return <progress className="block w-full accent-neon-cyan" aria-label={label} value={value} max={max} />
}

export function BrowserRunProgress({ state }: { state: ProgressState | Extract<TerrainRunState, { kind: 'error' }> }) {
  const { t, i18n } = useTranslation('map', { keyPrefix: 'packs.compute' })
  const failed = state.kind === 'error'
  const now = useClock(!failed)
  const { progress } = state
  const phase = t(`phase.${progress.phase}`)
  const current = progress.stage ?? (progress.phase === 'finalize' || progress.phase === 'blend' ? 'finalize' : 'prepare')
  const heading = progress.stage ? t('stageProgress', {
    stage: t(`stage.${progress.stage}`), phase, step: modelStages.indexOf(progress.stage) + 1,
  }) : phase
  const number = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 1 })
  let detail: ReactNode
  if (state.kind === 'running') {
    if (progress.phase === 'download' || progress.phase === 'cacheRead') detail = <>
      <p>{t('received', { received: number.format(progress.received / 1e6), total: number.format(progress.total / 1e6),
        percent: Math.floor(progress.received / progress.total * 100) })}</p>
      <StageProgress value={progress.received} max={progress.total} label={phase} />
    </>
    else if (progress.phase === 'initialize') detail = <p>{t('initializeHint')}</p>
    else if (progress.phase === 'compile') detail = <>
      <p>{t('compileProgress', progress)}</p>
      <StageProgress value={progress.done} max={progress.total} label={phase} />
    </>
    else if (progress.phase === 'tiles') detail = <>
      <p>{progress.done === progress.total ? t('tilesComplete', progress) : t('tilesActive', { ...progress, next: progress.done + 1 })}</p>
      <StageProgress value={progress.done} max={progress.total} label={phase} />
      {progress.inference && <>
        <p>{t('inferenceProgress', progress.inference)}</p>
        {progress.inference.status === 'preparing' && <p>{t('inferencePreparing')}</p>}
        {progress.inference.status === 'waiting' && <>
          <p>{t('inferenceWaiting', { step: progress.inference.done + 1,
            elapsed: elapsedTime(performance.timeOrigin + now - progress.inference.startedAt) })}</p>
          {progress.done === 0 && progress.inference.done === 0 && <p>{t('firstInferenceHint')}</p>}
        </>}
        {progress.inference.status === 'applying' && <p>{t('inferenceApplying', { step: progress.inference.done + 1 })}</p>}
      </>}
    </>
  }
  return <RunTimeline current={current} detail={detail} failed={failed}
    heading={failed ? t('failedAt', { heading }) + ' ' + t(state.deviceLost ? 'deviceLost' : 'error')
      : state.kind === 'cancelling' ? t('cancelling') : heading}
    stages={[
      { id: 'prepare', label: t('phase.prepare') },
      ...modelStages.map(id => ({ id, label: t(`stage.${id}`) })),
      { id: 'finalize', label: t('phase.finalize') },
    ]}>
    {!failed && <>
      <p>{t('elapsed', { run: elapsedTime(now - state.startedAt), phase: elapsedTime(now - state.phaseStartedAt) })}</p>
      {state.kind === 'running' && <p>{t('foregroundHint')}</p>}
      {state.cacheUnavailable && <p className="text-amber-200">{t('cacheUnavailable')}</p>}
    </>}
  </RunTimeline>
}

export function BrowserRunSummary({ state }: { state: Extract<TerrainRunState, { kind: 'completed' }> }) {
  const { t } = useTranslation('map', { keyPrefix: 'packs.compute' })
  return <div role="status" className="space-y-1">
    <p>{t('completed', { run: elapsedTime(state.elapsed) })}</p>
    {state.cacheUnavailable && <p className="text-amber-200">{t('cacheUnavailable')}</p>}
  </div>
}

export function LocalRunProgress({ job }: { job: RegionRefinementJob }) {
  const { t } = useTranslation('map')
  const now = useClock(true)
  const [stageStartedAt, setStageStartedAt] = useState(() => performance.now())
  const reportedStage = useRef(job.stage)
  useEffect(() => {
    if (reportedStage.current === job.stage) return
    reportedStage.current = job.stage
    setStageStartedAt(performance.now())
  }, [job.stage])
  const index = Math.max(0, localStages.indexOf(job.stage))
  const progress = job.progress?.stage === job.stage ? job.progress : null
  return <RunTimeline current={job.stage}
    heading={t('packs.refinement.stageProgress', {
      step: index + 1, count: localStages.length, stage: t(`packs.refinement.step.${job.stage}`),
    })}
    stages={localStages.map(id => ({ id, label: t(`packs.refinement.step.${id}`) }))}
    detail={progress && progress.total > 0 ? <>
      <p>{t('packs.refinement.stageDetail', { done: progress.done, total: progress.total,
        unit: t(`packs.refinement.unit.${progress.unit}`) })}</p>
      <StageProgress value={progress.done} max={progress.total}
        label={t('packs.refinement.stageDetailLabel', { stage: t(`packs.refinement.step.${job.stage}`) })} />
      {progress.sub && <>
        <p>{t('packs.refinement.subStep', {
          stage: progress.sub.stage === 'load' ? t('packs.refinement.subLoad')
            : progress.sub.stage === 'conditioning' ? t('packs.refinement.subConditioning')
              : t(`packs.compute.stage.${progress.sub.stage}`), step: progress.sub.step,
        })}</p>
        <StageProgress label={t('packs.refinement.subStepLabel')} />
      </>}
    </> : undefined}>
    <p>{t('packs.compute.elapsed', { run: elapsedTime(job.elapsed_seconds * 1000), phase: elapsedTime(now - stageStartedAt) })}</p>
  </RunTimeline>
}

export function LocalRunSummary({ job }: { job: RegionRefinementJob }) {
  const { t } = useTranslation('map')
  return <div role="status" className="space-y-1">
    <p>{t('packs.refinement.completed', { run: elapsedTime(job.elapsed_seconds * 1000) })}</p>
    {job.result_tier && <p className="text-emerald-300">
      {t('packs.refinement.repoWritten', { tier: job.result_tier, count: job.result_tiles ?? 0 })}
    </p>}
  </div>
}
