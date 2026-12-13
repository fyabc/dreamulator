/**
 * Progress of a refinement run: the phase, the tiles and inference steps a
 * browser run is made of, or the stages a local run goes through, and the
 * elapsed time.
 */

import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { TerrainStage } from './terrainRefinement'
import type { ProgressState, TerrainRunState } from './useBrowserTerrainRun'
import type { RegionRefinementJob } from './types'

const stageNumber: Record<TerrainStage, number> = { coarse: 1, base: 2, decoder: 3 }

/** The stages of a local run, in the order the job reports them. */
const localStages: readonly RegionRefinementJob['stage'][] = ['preparing', 'terrain', 'hydrology', 'publishing']

function elapsedTime(milliseconds: number) {
  const seconds = Math.floor(Math.max(0, milliseconds) / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

export function BrowserRunProgress({ state }: { state: ProgressState | Extract<TerrainRunState, { kind: 'error' }> }) {
  const { t, i18n } = useTranslation('map', { keyPrefix: 'packs.compute' })
  const [now, setNow] = useState(() => performance.now())
  useEffect(() => {
    if (state.kind === 'error') return
    const timer = window.setInterval(() => setNow(performance.now()), 1000)
    return () => window.clearInterval(timer)
  }, [state.kind])

  const { progress } = state
  const phase = t(`phase.${progress.phase}`)
  const heading = progress.stage ? t('stageProgress', { stage: t(`stage.${progress.stage}`), phase, step: stageNumber[progress.stage] }) : phase
  if (state.kind === 'error') {
    return <>
      <p role="alert" className="text-red-300">{t('failedAt', { heading })} {t(state.deviceLost ? 'deviceLost' : 'error')}</p>
    </>
  }

  const number = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 1 })
  return <div className="space-y-1 border-t border-space-border pt-2">
    <p role="status" className="text-gray-200">{state.kind === 'cancelling' ? t('cancelling') : heading}</p>
    {state.kind === 'running' && (progress.phase === 'download' || progress.phase === 'cacheRead') && <>
      <p>{t('received', { received: number.format(progress.received / 1e6), total: number.format(progress.total / 1e6),
        percent: Math.floor(progress.received / progress.total * 100) })}</p>
      <progress className="w-full accent-neon-cyan" aria-label={phase} value={progress.received} max={progress.total} />
    </>}
    {state.kind === 'running' && progress.phase === 'initialize' && <p>{t('initializeHint')}</p>}
    {state.kind === 'running' && progress.phase === 'tiles' && progress.stage && <>
      <ol className="flex flex-wrap gap-x-3" aria-label={t('stageList')}>
        {(['coarse', 'base', 'decoder'] as TerrainStage[]).map(stage => <li key={stage}
          aria-current={stage === progress.stage ? 'step' : undefined}
          className={stage === progress.stage ? 'text-neon-cyan'
            : stageNumber[stage] < stageNumber[progress.stage!] ? 'text-gray-300' : 'text-gray-500'}>
          {stageNumber[stage] < stageNumber[progress.stage!] ? '✓ ' : ''}{t(`stage.${stage}`)}</li>)}
      </ol>
    </>}
    {state.kind === 'running' && progress.phase === 'tiles' && <>
      <p>{progress.done === progress.total ? t('tilesComplete', progress) : t('tilesActive', { ...progress, next: progress.done + 1 })}</p>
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
      <progress className="w-full accent-neon-cyan" aria-label={phase} value={progress.done} max={progress.total} />
    </>}
    <p>{t('elapsed', { run: elapsedTime(now - state.startedAt), phase: elapsedTime(now - state.phaseStartedAt) })}</p>
    {state.kind === 'running' && <p>{t('foregroundHint')}</p>}
    {state.cacheUnavailable && <p className="text-amber-200">{t('cacheUnavailable')}</p>}
  </div>
}

/** The closing lines of a finished browser run. */
export function BrowserRunSummary({ state }: { state: Extract<TerrainRunState, { kind: 'completed' }> }) {
  const { t } = useTranslation('map', { keyPrefix: 'packs.compute' })
  return <>
    <p role="status">{t('completed', { run: elapsedTime(state.elapsed) })}</p>
    {state.cacheUnavailable && <p className="text-amber-200">{t('cacheUnavailable')}</p>}
  </>
}

/**
 * Progress of a local run. The job names its stage of the four it goes
 * through; how far it is inside a stage is not reported, so the bar stands for
 * the stages that are complete and the times show that it is moving.
 */
export function LocalRunProgress({ job }: { job: RegionRefinementJob }) {
  const { t } = useTranslation('map')
  const [now, setNow] = useState(() => performance.now())
  const [stageStartedAt, setStageStartedAt] = useState(() => performance.now())
  const reportedStage = useRef(job.stage)
  useEffect(() => {
    const timer = window.setInterval(() => setNow(performance.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  useEffect(() => {
    if (reportedStage.current === job.stage) return
    reportedStage.current = job.stage
    setStageStartedAt(performance.now())
  }, [job.stage])
  const index = Math.max(0, localStages.indexOf(job.stage))
  const elapsed = elapsedTime(Math.max(0, job.elapsed_seconds) * 1000)
  // Same shell as the browser run: heading, stage line, progress bar, elapsed.
  // The bar counts finished stages because a local job reports no intra-stage progress.
  return <div className="space-y-1 border-t border-space-border pt-2">
    <p role="status" className="text-gray-200">{t('packs.refinement.stageProgress', {
      step: index + 1, count: localStages.length, stage: t(`packs.refinement.step.${job.stage}`) })}</p>
    <ol className="flex flex-wrap gap-x-3" aria-label={t('packs.refinement.stages')}>
      {localStages.map((stage, position) => <li key={stage} aria-current={stage === job.stage ? 'step' : undefined}
        className={stage === job.stage ? 'text-neon-cyan' : position < index ? 'text-gray-300' : 'text-gray-500'}>
        {position < index ? '✓ ' : ''}{t(`packs.refinement.step.${stage}`)}</li>)}
    </ol>
    <progress className="w-full accent-neon-cyan" value={index} max={localStages.length}
      aria-label={t('packs.refinement.stages')} />
    {job.progress && job.progress.stage === job.stage && job.progress.total > 0 && <>
      <p>{t('packs.refinement.stageDetail', { done: job.progress.done, total: job.progress.total,
        unit: t(`packs.refinement.unit.${job.progress.unit}`) })}</p>
      <progress className="w-full accent-neon-cyan" value={job.progress.done} max={job.progress.total}
        aria-label={t('packs.refinement.stageDetailLabel', { stage: t(`packs.refinement.step.${job.stage}`) })} />
      {job.progress.sub && <>
        <p>{t('packs.refinement.subStep', {
          stage: job.progress.sub.stage === 'load' ? t('packs.refinement.subLoad')
            : job.progress.sub.stage === 'conditioning' ? t('packs.refinement.subConditioning')
              : t(`packs.compute.stage.${job.progress.sub.stage}`),
          step: job.progress.sub.step })}</p>
        <progress className="w-full accent-neon-cyan"
          aria-label={t('packs.refinement.subStepLabel')} />
      </>}
    </>}
    <p>{t('packs.compute.elapsed', { run: elapsed, phase: elapsedTime(now - stageStartedAt) })}</p>
  </div>
}

/** The closing line of a finished local run. */
export function LocalRunSummary({ job }: { job: RegionRefinementJob }) {
  const { t } = useTranslation('map')
  return <div role="status" className="space-y-1">
    <p>{t('packs.refinement.completed', { run: elapsedTime(Math.max(0, job.elapsed_seconds) * 1000) })}</p>
    {job.result_tier && <p className="text-emerald-300">
      {t('packs.refinement.repoWritten', { tier: job.result_tier, count: job.result_tiles ?? 0 })}
    </p>}
  </div>
}
