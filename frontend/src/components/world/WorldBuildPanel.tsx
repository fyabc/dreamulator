import { createPortal } from 'react-dom'
import AtlasIcon from '../AtlasIcon'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { api, ApiError } from '../../api/client'
import { buildPlanKey } from '../../api/buildJobs'
import { worldParametersKey } from '../../api/worldParameters'
import { tutorialBuildId, tutorialMilestone } from '../../tutorial/tutorialProgress'
import WorldBuildCard, { buildPrimaryAction, buildSecondaryAction, WorldBuildGridStatus } from './WorldBuildCard'
import WorldBuildProgress from './WorldBuildProgress'
import BuildOriginNotice from './BuildOriginNotice'
import { useBuildJob } from './useBuildJob'

interface WorldBuildPanelProps {
  world: string
  branch: string | null
  readOnly: boolean
  visible: boolean
  hasMap: boolean
  snapshotHost: HTMLElement | null
}

export default function WorldBuildPanel({ world, branch, readOnly, visible, hasMap, snapshotHost }: WorldBuildPanelProps) {
  const { t, i18n } = useTranslation('worlds')
  // The world page runs the whole pipeline; the id is shared with the map bar.
  const tracker = useBuildJob(world, branch, { full: true }, {
    enabled: !readOnly,
    onFinished: (job) => {
      if (job?.state === 'succeeded') tutorialMilestone({ type: 'built', world, branch, id: job.id })
    },
  })
  const { job, statusError } = tracker
  const start = tracker.start
  const lost = tracker.lost
  const terminal = tracker.terminal

  const grid = useQuery({
    queryKey: worldParametersKey(world, branch),
    queryFn: () => api.getWorldParameters(world, branch),
    enabled: visible && !readOnly,
    retry: false,
  })
  const plan = useQuery({
    queryKey: buildPlanKey(world, branch),
    queryFn: () => api.getBuildPlan(world, branch),
    enabled: visible && !readOnly,
    retry: false,
  })
  const plannedClimate = plan.data?.climate_build
  const origin = plan.data?.build_origin
  // The uploaded heightmap is already visible in the map list before the
  // first run. Keep existing receipts and protection notices authoritative.
  const inputOnly = grid.data?.precision?.mode === 'imported' && grid.data.built_cells == null
    && origin?.versions.length === 0 && !origin.protected_layers.length
  const savedMap = hasMap && (readOnly || (!grid.isPending && !plan.isPending && !inputOnly))
  const lastClimate = job?.result?.climate_build
  const sameClimate = plannedClimate && lastClimate &&
    plannedClimate.solver === lastClimate.solver && plannedClimate.reason === lastClimate.reason && !plannedClimate.blocked
  const choice = sameClimate ? lastClimate : plannedClimate

  const snapshotUrl = api.getWorldSnapshotUrl(world)
  const jobTimestamp = job?.finished_at ?? job?.updated_at

  const active = tracker.hasId && !terminal && !lost
  const snapshotWaiting = active || start.isPending
  // Reuse the same job status and tutorial action on the data tab.
  const snapshot = snapshotUrl && <a
    href={snapshotWaiting ? undefined : snapshotUrl}
    role={snapshotWaiting ? 'link' : undefined}
    aria-disabled={snapshotWaiting || undefined}
    data-tutorial-anchor={snapshotWaiting ? undefined : 'snapshot'}
    onClick={() => { if (!snapshotWaiting) tutorialMilestone({ type: 'backupRequested', world, branch, buildId: tutorialBuildId() }) }}
    title={t(snapshotWaiting ? 'build.snapshotAfterBuild' : 'build.snapshotScope')}
    target="_blank" rel="noopener"
    className={snapshotWaiting ? 'inline-flex min-h-11 cursor-not-allowed items-center text-sm font-medium text-gray-400' : buildSecondaryAction}>
    <AtlasIcon name="download" className="mr-1.5 size-4" />{t('build.downloadSnapshot')}
  </a>
  const errors = [...new Set([
    ...(job?.error ? [job.error] : []),
    ...(job?.result?.errors ?? []).filter((error) =>
      !job?.stages.some((stage) => stage.errors.includes(error))),
  ])]
  const firstStageError = job?.state === 'failed'
    ? job.stages.find((stage) => stage.errors.length > 0)?.errors[0] : undefined
  const conflict = start.error instanceof ApiError && start.error.status === 409 &&
    start.error.message.endsWith('is already active')
  return (
    <WorldBuildCard branch={branch} visible={visible} buildingAnchor={snapshotWaiting}
      summary={!readOnly && <WorldBuildGridStatus grid={grid.data} loading={grid.isPending} />}
      savedMap={savedMap ? { cells: grid.data?.built_cells ?? undefined } : undefined}
      checkSettings={() => api.validateWorld(world)}
      backup={snapshotHost ? createPortal(snapshot, snapshotHost) : snapshot}
      actions={!readOnly && (
        <button
          type="button"
          data-tutorial-anchor="build"
          onClick={() => start.mutate()}
          disabled={start.isPending || active || grid.isPending || plan.isPending ||
            Boolean(plannedClimate?.blocked || plan.data?.terrain_error || plan.data?.build_origin?.protected_layers.length)}
          className={buildPrimaryAction}
          title={t('build.fullScope')}
        >
          {start.isPending ? t('build.starting') : job?.state === 'failed' || start.isError ? t('build.retry') : t('action.buildWorld')}
        </button>
      )}>
      {readOnly ? <p className="text-sm text-gray-400">{t('build.referenceRoot')}</p> : (
        <>
          {inputOnly && <p className="text-sm text-space-muted">{t('build.importedInput')}</p>}
          {(savedMap || !!origin?.protected_layers.length) && <BuildOriginNotice origin={origin} local={{ world, branch }} />}
          {plan.data?.terrain_error && !grid.data?.precision && <p role="alert" className="text-amber-200">
            {t('parameters.precision.invalid', { error: plan.data.terrain_error })}
          </p>}
          {choice && <div className="space-y-1 text-sm">
            <p>{t(sameClimate ? 'build.climateUsed' : choice.blocked ? 'build.climateBlocked' : 'build.climatePlanned', {
              model: t(`build.climateSolver.${choice.solver}`),
            })}</p>
            {choice.reason && <p className="text-xs text-amber-200">
              {t(`build.climateReason.${choice.reason}`)}
            </p>}
          </div>}
          {lastClimate && !sameClimate && <div className="space-y-1 text-xs text-gray-400">
            <p>{t('build.climateUsed', { model: t(`build.climateSolver.${lastClimate.solver}`) })}</p>
            {lastClimate.reason && <p>{t(`build.climateReason.${lastClimate.reason}`)}</p>}
          </div>}
          {(start.error || active || job) && <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm">
            <div className="space-y-1" role="status">
              {start.error && <p className="text-amber-300">{conflict ? t('build.busy') : t('build.startError', { error: start.error.message })}</p>}
              {statusError ? (
                <p className="text-amber-300">{t('build.statusError', { error: statusError.message })}</p>
              ) : job ? <p className="font-medium">{t(`build.job.${job.state}`)}</p> :
                tracker.hasId && <p className="text-gray-400">{t('build.checking')}</p>}
            </div>
            {job && jobTimestamp && (
              <>
                {(!job.finished_at || !job.stages.length) &&
                  <span className="text-gray-400">{t('build.elapsed', { seconds: Math.floor(job.elapsed_seconds) })}</span>}
                <span className="text-gray-400">{t(job.finished_at ? 'build.finishedAt' : 'build.stageChanged')} <time dateTime={jobTimestamp}>
                  {new Date(jobTimestamp).toLocaleString(i18n.resolvedLanguage)}
                </time></span>
              </>
            )}
          </div>}

          {job && (
            <>
              {errors.length > 0 && (
                <ul className="list-disc pl-5 break-words text-sm text-red-300">
                  {errors.map((error) => <li key={error}>{error}</li>)}
                </ul>
              )}
              {!errors.length && firstStageError && <p className="break-words text-sm text-red-300">{firstStageError}</p>}
              {job.state === 'failed' && <p className="text-sm text-gray-400">{t('build.failedHint')}</p>}
              {job.stages.length > 0 && <WorldBuildProgress key={job.id} job={job} running={tracker.active} />}
            </>
          )}
        </>
      )}
    </WorldBuildCard>
  )
}
