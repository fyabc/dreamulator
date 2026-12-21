import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { api } from '../../api/client'
import { buildPlanKey, type BuildJob, type BuildStage } from '../../api/buildJobs'
import { climateInputKey, climateTrialOptionsKey } from '../../api/climateTrials'
import { maxWorldGridCells, worldParametersKey } from '../../api/worldParameters'
import type { LocalProject } from '../../projects/elevationProject'
import { projectsKey } from '../../projects/projectStore'
import type { BuildEvent } from '../../projects/worldBuild.worker'
import { readBrowserBuildTiming, rememberBrowserBuildDuration } from '../../projects/browserBuildTiming'
import { downloadWorldBackup } from '../../projects/worldDataArchive'
import { tutorialMilestone } from '../../tutorial/tutorialProgress'
import WorldBuildCard, { buildPrimaryAction, buildSecondaryAction, WorldBuildGridStatus } from './WorldBuildCard'
import WorldBuildProgress, { SavedWorldBuildProgress } from './WorldBuildProgress'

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

export default function BrowserWorldBuildPanel({ project, visible }: { project: LocalProject; visible: boolean }) {
  const { t } = useTranslation('worlds')
  const queryClient = useQueryClient()
  const controller = useRef<AbortController | null>(null)
  const [job, setJob] = useState<BuildJob>()
  const [phase, setPhase] = useState<'starting' | 'running' | 'saving' | 'done' | 'cancelled'>()
  const archive = project.creationSnapshot
  const grid = useQuery({ queryKey: worldParametersKey(project.id, null), queryFn: () => api.getWorldParameters(project.id, null),
    enabled: Boolean(archive && visible), retry: false })
  const savedTiming = useQuery({
    queryKey: ['browser-build-timing', project.id, project.build?.savedAt],
    queryFn: () => project.build ? readBrowserBuildTiming(project.id, project.build) : null,
    enabled: visible && !job && Boolean(project.build),
    retry: false,
  })
  const backup = useMutation({ mutationFn: async () => downloadWorldBackup(project),
    onSuccess: () => { if (archive) tutorialMilestone({ type: 'backup', world: project.id }) } })
  const checkSettings = async () => {
    if (!archive) throw new Error(t('browserBuild.noSettings'))
    const { readCreationSnapshot } = await import('../../projects/creationSnapshot')
    const snapshot = await readCreationSnapshot(archive)
    if (project.creationKind === 'starter') {
      const { readStarterSnapshot } = await import('../../projects/starterWorld')
      await readStarterSnapshot(snapshot)
    } else {
      const { readHeightmapSnapshot } = await import('../../projects/heightmapWorld')
      await readHeightmapSnapshot(snapshot)
    }
    return { ok: true, errors: [] }
  }
  useEffect(() => () => controller.current?.abort(), [])
  const build = useMutation({ mutationFn: async () => {
    const run = new AbortController()
    controller.current = run
    const started = new Date().toISOString()
    const clockStart = performance.now()
    const initial: BuildJob = { id: crypto.randomUUID(), world: project.id, branch: null, engine: null, start_layer: null,
      force: true, state: 'running', created_at: started, started_at: started, updated_at: started,
      finished_at: null, elapsed_seconds: 0, current_engine: null, stages: [], result: null, error: null }
    setJob(initial)
    setPhase('starting')
    try {
      const result = await api.runBrowserWorldBuild(project.id, run.signal, event => {
        if (event === 'saving') {
          setPhase('saving')
          return
        }
        setPhase('running')
        const time = new Date().toISOString()
        setJob(old => ({ ...old!, stages: recordEvent(old!.stages, event, time), updated_at: time,
          elapsed_seconds: (performance.now() - clockStart) / 1000 }))
      })
      const seconds = (performance.now() - clockStart) / 1000
      const finished = new Date().toISOString()
      rememberBrowserBuildDuration(project.id, result.savedAt, seconds)
      setJob(old => old && { ...old, state: 'succeeded', finished_at: finished, updated_at: finished, elapsed_seconds: seconds })
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: projectsKey }),
        queryClient.invalidateQueries({ queryKey: worldParametersKey(project.id, null) }),
        queryClient.invalidateQueries({ queryKey: buildPlanKey(project.id, null) }),
        queryClient.invalidateQueries({ queryKey: climateInputKey(project.id) }),
        queryClient.invalidateQueries({ queryKey: climateTrialOptionsKey(project.id) }),
        ...['mapPlanets', 'systemCatalog', 'climate', 'ecology'].map(key =>
          queryClient.invalidateQueries({ queryKey: [key, project.id] })),
      ])
      tutorialMilestone({ type: 'built', world: project.id })
      setPhase('done')
    } catch (error) {
      if (!run.signal.aborted) {
        const finished = new Date().toISOString()
        setJob(old => old && { ...old, state: 'failed', finished_at: finished, updated_at: finished,
          elapsed_seconds: (performance.now() - clockStart) / 1000 })
        throw error
      }
      setPhase('cancelled')
    } finally {
      controller.current = null
    }
  } })
  const map = Object.values(project.build?.maps ?? {})[0]
  const beyondLimit = (grid.data?.num_cells ?? 0) > maxWorldGridCells

  return <WorldBuildCard branch={null} visible={visible}
    summary={archive && <WorldBuildGridStatus grid={grid.data} loading={grid.isPending} builtCells={map?.voronoi_num_cells ?? undefined} />}
    savedMap={map?.voronoi_num_cells && project.build ? { cells: map.voronoi_num_cells, savedAt: project.build.savedAt } : undefined}
    checkSettings={checkSettings} checkHelp={t('browserBuild.checkHelp')}
    backup={<button type="button" className={buildSecondaryAction} title={t('browserBuild.backupScope')}
      disabled={build.isPending || backup.isPending} onClick={() => backup.mutate()}>{t('build.downloadSnapshot')}</button>}
    actions={<>
      {build.isPending && phase !== 'saving' && <button type="button" className={buildSecondaryAction}
        onClick={() => controller.current?.abort()}>{t('action.cancel')}</button>}
      <button type="button" disabled={!archive || build.isPending || grid.isPending || grid.isError || beyondLimit}
        className={buildPrimaryAction} data-tutorial-anchor="browserBuild" title={t('browserBuild.scope')}
        onClick={() => build.mutate()}>{t(build.isError ? 'build.retry' : 'action.buildWorld')}</button>
    </>}>
    {!archive && <p className="text-sm text-gray-400">{t('browserBuild.noSettings')}</p>}
    {beyondLimit && <p role="status" className="text-sm text-amber-200">{t('browserBuild.error.browser_grid_limit')}</p>}
    {grid.isError && <p role="alert" className="text-sm text-red-300">{grid.error.message}</p>}
    {backup.isError && <p role="alert" className="text-sm text-red-300">{t('worldData.exportFailed')}</p>}
    {build.isPending && <p role="status" className="text-sm text-gray-300">{t(phase === 'saving' ? 'worldData.saving' : 'browserBuild.keepOpen')}</p>}
    {phase === 'done' && <p role="status" className="text-sm text-green-300">{t('browserBuild.saved')}</p>}
    {phase === 'cancelled' && <p role="status" className="text-sm text-gray-400">{t('browserBuild.cancelled')}</p>}
    {build.isError && <div role="alert" className="break-words text-sm text-red-300">
      <p>{t(phase === 'saving' ? 'browserBuild.saveFailed' : 'browserBuild.failed')}</p>
      <details><summary>{t('browserBuild.errorDetails')}</summary><p className="whitespace-pre-wrap">{build.error.message}</p></details>
    </div>}
    {!job && savedTiming.data && <SavedWorldBuildProgress timing={savedTiming.data} />}
    {job && job.stages.length > 0 && phase !== 'cancelled' && <WorldBuildProgress job={job} running={build.isPending && phase !== 'saving'} />}
  </WorldBuildCard>
}
