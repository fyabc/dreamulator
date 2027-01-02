import { simulationCells } from '../../api/resultContract'
import { readBuildCheckpoint } from '../../projects/buildCheckpoint'
import { missingWorldFeatures } from '../../projects/browserBuildSupport'
import { BrowserSchedule } from './BrowserSchedule'
import { useBrowserSchedule } from './useBrowserSchedule'
import BuildCompatibility from './BuildCompatibility'
import BuildOriginNotice from './BuildOriginNotice'
import { useEffect } from 'react'
import { useLocation } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { api } from '../../api/client'
import { buildPlanKey, mapBuildOutputs } from '../../api/buildJobs'
import { climateInputKey, climateTrialOptionsKey } from '../../api/climateTrials'
import { maxWorldGridCells, worldParametersKey } from '../../api/worldParameters'
import type { LocalProject } from '../../projects/elevationProject'
import { projectsKey } from '../../projects/projectStore'
import { gridRules } from '../../projects/worldCreation'
import { busy, reusedAll, startBrowserBuild, useBrowserBuild } from '../../projects/browserBuildTask'
import { readBrowserBuildTiming } from '../../projects/browserBuildTiming'
import BrowserBackupButton from './BrowserBackupButton'
import { tutorialMilestone } from '../../tutorial/tutorialProgress'
import WorldBuildCard, { buildPrimaryAction, buildSecondaryAction, WorldBuildGridStatus } from './WorldBuildCard'
import WorldBuildProgress, { SavedWorldBuildProgress } from './WorldBuildProgress'

export default function BrowserWorldBuildPanel({ project, visible }: { project: LocalProject; visible: boolean }) {
  const { t, i18n } = useTranslation('worlds')
  const missing = missingWorldFeatures(true)
  const queryClient = useQueryClient()
  const location = useLocation()
  useEffect(() => {
    if (visible && location.state?.focusBuild) document.getElementById('build')?.scrollIntoView({ block: 'nearest' })
  }, [visible, location])
  const current = useBrowserBuild(state => state.task)
  const task = current?.job.world === project.id ? current : null
  const job = task?.job
  const phase = task?.phase
  const pending = busy(task)
  useEffect(() => {
    if (visible && task && !pending && !task.acknowledged) {
      useBrowserBuild.setState(state => state.task === task ? { task: { ...task, acknowledged: true } } : state)
    }
  }, [visible, task, pending])
  const archive = project.creationSnapshot
  const origin = useQuery({
    queryKey: [...projectsKey, project.id, 'origin', project.updatedAt, project.build?.savedAt],
    queryFn: async () => (await import('../../projects/buildOrigin')).browserBuildOrigin(project.build),
    enabled: visible && Boolean(project.build), retry: false,
  })
  const settings = useBrowserSchedule()
  const plan = useQuery({ queryKey: buildPlanKey(project.id, null), queryFn: () => api.getBuildPlan(project.id, null),
    enabled: visible && !!archive && !missing.length, retry: false })
  const protectedBuild = Boolean(project.build && (!origin.data || origin.data.protected_layers.length))
  const progress = useQuery({
    queryKey: ['build-progress', project.id, project.updatedAt],
    queryFn: async () => await readBuildCheckpoint(project.id, project.updatedAt) ?? null,
    enabled: visible && !task, gcTime: 0,
  })
  const checkpoint = !task && visible ? progress.data : undefined
  const terrain = useQuery({
    queryKey: ['build-terrain', project.id, project.updatedAt, task?.job.id, phase],
    enabled: visible && !pending && !!archive, gcTime: 0,
    queryFn: async () => {
      const { terrainRecord } = await import('../../projects/buildCheckpointStore')
      const record = await terrainRecord(project.id).catch(() => undefined)
      if (!record || record.revision !== project.updatedAt || !archive) return false
      const { sha256 } = await import('../../projects/creationSnapshot')
      return record.inputs === await sha256(archive)
    },
  })
  const grid = useQuery({ queryKey: worldParametersKey(project.id, null), queryFn: () => api.getWorldParameters(project.id, null),
    enabled: Boolean(archive && visible && !missing.length), retry: false })
  const savedTiming = useQuery({
    queryKey: ['browser-build-timing', project.id, project.build?.savedAt],
    queryFn: () => project.build ? readBrowserBuildTiming(project.id, project.build) : null,
    enabled: visible && !job && Boolean(project.build),
    retry: false,
  })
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
  const { id, name } = project
  const build = async () => {
    const saved = await startBrowserBuild(id, name,
      (signal, notify) => api.runBrowserWorldBuild(id, signal, notify, settings.options), project.updatedAt,
      grid.data?.num_cells ?? undefined, 'full', settings.options)
    if (!saved) return
    settings.reset()
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: projectsKey }),
      queryClient.invalidateQueries({ queryKey: worldParametersKey(id, null) }),
      queryClient.invalidateQueries({ queryKey: buildPlanKey(id, null) }),
      queryClient.invalidateQueries({ queryKey: climateInputKey(id) }),
      queryClient.invalidateQueries({ queryKey: climateTrialOptionsKey(id) }),
      ...[...mapBuildOutputs, 'mapPlanets', 'settlements', 'systemCatalog', 'astronomy', 'climate', 'ecology'].map(key =>
        queryClient.invalidateQueries({ queryKey: [key, id] })),
    ])
  }
  const savedAt = project.build?.savedAt
  useEffect(() => {
    if (savedAt) tutorialMilestone({ type: 'built', world: id, id: savedAt })
  }, [savedAt, id])
  const map = Object.values(project.build?.maps ?? {})[0]
  const cells = simulationCells(map)
  const beyondLimit = (grid.data?.num_cells ?? 0) > (grid.data?.max_cells ?? maxWorldGridCells)
  const terrainTooLarge = (grid.data?.truth_face_pixels ?? 0) > gridRules.browserMaxTerrainFace

  return <WorldBuildCard branch={null} visible={visible}
    summary={archive && !missing.length && <WorldBuildGridStatus grid={grid.data} loading={grid.isPending} builtCells={cells} />}
    savedMap={cells && project.build ? { cells, savedAt: project.build.savedAt } : undefined}
    checkSettings={checkSettings} checkHelp={t('browserBuild.checkHelp')}
    backup={visible && <BrowserBackupButton project={project} disabled={pending} />}
    actions={<>
      {task?.cancel && <button type="button" className={buildSecondaryAction}
        onClick={task.cancel}>{t('action.cancel')}</button>}
      <button type="button" disabled={protectedBuild || settings.invalid || !!plan.data?.read_only || !!missing.length || !archive || busy(current) || grid.isPending || grid.isError || beyondLimit || terrainTooLarge}
        className={buildPrimaryAction} data-tutorial-anchor={pending ? 'browserBuilding' : 'browserBuild'} title={t('browserBuild.scope')}
        onClick={build}>{t(terrain.data && !settings.custom ? 'browserBuild.resume' : task?.error != null ? 'build.retry' : 'action.buildWorld')}</button>
    </>}>
    {archive && !missing.length && !protectedBuild && <BrowserSchedule settings={settings} plan={plan.data}
      disabled={busy(current)} resume={terrain.data && !settings.custom} />}
    {plan.isError && <p role="alert" className="text-amber-200">{t('schedule.unavailable')}</p>}
    {missing.length > 0 && <BuildCompatibility missing={missing} />}
    {project.build && !pending && <BuildOriginNotice origin={origin.data} project={project} />}
    {origin.isError && <p role="alert">{t('build.originError')}</p>}
    {archive && !project.build && !pending && !missing.length && !checkpoint && !terrain.data && <p className="text-sm text-space-muted">{t('browserBuild.firstSteps')}</p>}
    {terrain.data && !pending && <div className="space-y-1 text-sm text-gray-300">
      <p>{t('browserBuild.resumeHelp')}</p>
      <button type="button" className={buildSecondaryAction} disabled={busy(current)} onClick={async () => {
        const { discardTerrain } = await import('../../projects/buildCheckpointStore')
        await discardTerrain(project.id, project.updatedAt)
        await terrain.refetch()
      }}>{t('browserBuild.discard')}</button>
    </div>}
    {!archive && <p className="text-sm text-gray-400">{t('browserBuild.noSettings')}</p>}
    {beyondLimit && <p role="status" className="text-sm text-amber-200">{t('browserBuild.error.browser_grid_limit')}</p>}
    {grid.isError && <p role="alert" className="text-sm text-red-300">{grid.error.message}</p>}
    {checkpoint && <div role="status" className="space-y-1 rounded-lg border border-amber-300/25 bg-amber-300/5 p-3 text-sm text-amber-100">
      <p>{t('browserBuild.unfinished', { time: new Date(checkpoint.time).toLocaleString(i18n.language) })}</p>
      <p>{t('browserBuild.lastStage', {
        stage: checkpoint.phase === 'saving' ? t('worldData.saving') : checkpoint.layer
          ? t('layer.' + checkpoint.layer) : t('browserBuild.starting'), seconds: checkpoint.seconds,
      })}{checkpoint.cells && ' · ' + t('build.savedGrid', { cells: checkpoint.cells.toLocaleString(i18n.language) })}</p>
      {checkpoint.completed && <p>{t('browserBuild.lastCompleted', { layer: t('layer.' + checkpoint.completed) })}</p>}
      <p>{t('browserBuild.restartHelp')}</p>
    </div>}
    {!task && busy(current) && <p className="text-sm text-space-muted">{t('browserBuild.other')}</p>}
    {pending && job && <div className="space-y-1 text-sm">
      <div className="flex flex-wrap items-center gap-2 font-semibold text-neon-cyan">
        <span role="status">{t(phase === 'saving' ? 'worldData.saving' : phase === 'starting' ? 'browserBuild.starting' : 'browserBuild.running')}</span>
        <span className="tabular-nums">{t('build.totalElapsed', { seconds: Math.floor(job.elapsed_seconds) })}</span>
      </div>
      <p className="text-space-muted">{t('browserBuild.keepOpen')}</p>
    </div>}
    {phase === 'done' && <p role="status" className="text-sm text-green-300">{t(job && reusedAll(job) ? 'schedule.unchanged' : 'browserBuild.saved')}</p>}
    {phase === 'cancelled' && <p role="status" className="text-sm text-gray-400">{t('browserBuild.cancelled')}</p>}
    {task?.error != null && <div role="alert" className="break-words text-sm text-red-300">
      <p>{t(phase === 'changed' ? 'browserBuild.changed' : phase === 'saveFailed' ? 'browserBuild.saveFailed' : 'browserBuild.failed')}</p>
      <details><summary>{t('browserBuild.errorDetails')}</summary><p className="whitespace-pre-wrap">{task.error}</p></details>
    </div>}
    {!job && savedTiming.data && <SavedWorldBuildProgress timing={savedTiming.data} />}
    {job && job.stages.length > 0 && phase !== 'cancelled' && <WorldBuildProgress job={job} running={pending && phase !== 'saving'} />}
  </WorldBuildCard>
}
