/**
 * Progress of a browser refinement run: the phase, the tiles and inference
 * steps it is made of, and the elapsed time.
 */

import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { TerrainStage } from './terrainRefinement'
import type { CoarseTiming, ProgressState, TerrainRunState } from './useBrowserTerrainRun'

const stageNumber: Record<TerrainStage, number> = { coarse: 1, base: 2, decoder: 3 }

function elapsedTime(milliseconds: number) {
  const seconds = Math.floor(Math.max(0, milliseconds) / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

function InferenceTimings({ timing }: { timing: CoarseTiming }) {
  const { t, i18n } = useTranslation('map', { keyPrefix: 'packs.compute' })
  const format = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 2 })
  const [firstMs, secondMs] = timing
  const first = format.format(firstMs / 1000)
  return <p className="tabular-nums">{secondMs === undefined ? t('firstRunTime', { first })
    : t('firstTwoRunTimes', { first, second: format.format(secondMs / 1000) })}</p>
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
      {state.coarseTiming && <InferenceTimings timing={state.coarseTiming} />}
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
    {state.coarseTiming && <InferenceTimings timing={state.coarseTiming} />}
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
    {state.coarseTiming && <InferenceTimings timing={state.coarseTiming} />}
    {state.cacheUnavailable && <p className="text-amber-200">{t('cacheUnavailable')}</p>}
  </>
}
