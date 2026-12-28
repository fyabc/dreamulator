import { useEffect } from 'react'
import { useLocation } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { api } from '../../api/client'
import { buildPlanKey, mapBuildOutputs } from '../../api/buildJobs'
import { climateInputKey, climateTrialOptionsKey } from '../../api/climateTrials'
import { maxWorldGridCells, worldParametersKey } from '../../api/worldParameters'
import type { LocalProject } from '../../projects/elevationProject'
import { projectsKey } from '../../projects/projectStore'
import { busy, interruptedBuild, startBrowserBuild, useBrowserBuild } from '../../projects/browserBuildTask'
import { readBrowserBuildTiming } from '../../projects/browserBuildTiming'
import { downloadWorldBackup } from '../../projects/worldDataArchive'
import { tutorialMilestone } from '../../tutorial/tutorialProgress'
import { BackupErrorMessage } from './WorldArchiveImport'
import WorldBuildCard, { buildPrimaryAction, buildSecondaryAction, WorldBuildGridStatus } from './WorldBuildCard'
import WorldBuildProgress, { SavedWorldBuildProgress } from './WorldBuildProgress'

export default function BrowserWorldBuildPanel({ project, visible }: { project: LocalProject; visible: boolean }) {
  const { t } = useTranslation('worlds')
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
  const { id, name } = project
  const build = async () => {
    const saved = await startBrowserBuild(id, name,
      (signal, notify) => api.runBrowserWorldBuild(id, signal, notify))
    if (!saved) return
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: projectsKey }),
      queryClient.invalidateQueries({ queryKey: worldParametersKey(id, null) }),
      queryClient.invalidateQueries({ queryKey: buildPlanKey(id, null) }),
      queryClient.invalidateQueries({ queryKey: climateInputKey(id) }),
      queryClient.invalidateQueries({ queryKey: climateTrialOptionsKey(id) }),
      ...[...mapBuildOutputs, 'mapPlanets', 'settlements', 'systemCatalog', 'astronomy', 'climate', 'ecology'].map(key =>
        queryClient.invalidateQueries({ queryKey: [key, id] })),
    ])
    tutorialMilestone({ type: 'built', world: id })
  }
  const map = Object.values(project.build?.maps ?? {})[0]
  const beyondLimit = (grid.data?.num_cells ?? 0) > maxWorldGridCells

  return <WorldBuildCard branch={null} visible={visible}
    summary={archive && <WorldBuildGridStatus grid={grid.data} loading={grid.isPending} builtCells={map?.voronoi_num_cells ?? undefined} />}
    savedMap={map?.voronoi_num_cells && project.build ? { cells: map.voronoi_num_cells, savedAt: project.build.savedAt } : undefined}
    checkSettings={checkSettings} checkHelp={t('browserBuild.checkHelp')}
    backup={<button type="button" className={buildSecondaryAction} title={t('browserBuild.backupScope')}
      disabled={pending || backup.isPending} onClick={() => backup.mutate()}>{t(backup.isPending ? 'worldData.packing' : 'build.downloadSnapshot')}</button>}
    actions={<>
      {task?.cancel && <button type="button" className={buildSecondaryAction}
        onClick={task.cancel}>{t('action.cancel')}</button>}
      <button type="button" disabled={!archive || busy(current) || grid.isPending || grid.isError || beyondLimit}
        className={buildPrimaryAction} data-tutorial-anchor="browserBuild" title={t('browserBuild.scope')}
        onClick={build}>{t(task?.error != null ? 'build.retry' : 'action.buildWorld')}</button>
    </>}>
    {archive && !project.build && !pending && <p className="text-sm text-space-muted">{t('browserBuild.firstSteps')}</p>}
    {!archive && <p className="text-sm text-gray-400">{t('browserBuild.noSettings')}</p>}
    {beyondLimit && <p role="status" className="text-sm text-amber-200">{t('browserBuild.error.browser_grid_limit')}</p>}
    {grid.isError && <p role="alert" className="text-sm text-red-300">{grid.error.message}</p>}
    {backup.isError && <p role="alert" className="text-sm text-red-300"><BackupErrorMessage error={backup.error}>{t('worldData.exportFailed')}</BackupErrorMessage></p>}
    {!task && interruptedBuild(project.id) && <p role="status" className="text-sm text-amber-200">{t('browserBuild.interrupted')}</p>}
    {!task && busy(current) && <p className="text-sm text-space-muted">{t('browserBuild.other')}</p>}
    {pending && job && <div className="space-y-1 text-sm">
      <div className="flex flex-wrap items-center gap-2 font-semibold text-neon-cyan">
        <span role="status">{t(phase === 'saving' ? 'worldData.saving' : phase === 'starting' ? 'browserBuild.starting' : 'browserBuild.running')}</span>
        <span className="tabular-nums">{t('build.totalElapsed', { seconds: Math.floor(job.elapsed_seconds) })}</span>
      </div>
      <p className="text-space-muted">{t('browserBuild.keepOpen')}</p>
    </div>}
    {phase === 'done' && <p role="status" className="text-sm text-green-300">{t('browserBuild.saved')}</p>}
    {phase === 'cancelled' && <p role="status" className="text-sm text-gray-400">{t('browserBuild.cancelled')}</p>}
    {task?.error != null && <div role="alert" className="break-words text-sm text-red-300">
      <p>{t(phase === 'changed' ? 'browserBuild.changed' : phase === 'saveFailed' ? 'browserBuild.saveFailed' : 'browserBuild.failed')}</p>
      <details><summary>{t('browserBuild.errorDetails')}</summary><p className="whitespace-pre-wrap">{task.error}</p></details>
    </div>}
    {!job && savedTiming.data && <SavedWorldBuildProgress timing={savedTiming.data} />}
    {job && job.stages.length > 0 && phase !== 'cancelled' && <WorldBuildProgress job={job} running={pending && phase !== 'saving'} />}
  </WorldBuildCard>
}
