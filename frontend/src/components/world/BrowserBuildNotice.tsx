import { useTranslation } from 'react-i18next'
import { Link, useMatch, useSearchParams } from 'react-router-dom'
import useIsDesktop from '../../hooks/useIsDesktop'
import { busy, reusedAll, useBrowserBuild } from '../../projects/browserBuildTask'
import { worldOverviewPath } from '../../projects/worldRoutes'

export default function BrowserBuildNotice() {
  const { t } = useTranslation('worlds')
  const task = useBrowserBuild(state => state.task)
  const desktop = useIsDesktop()
  const match = useMatch('/worlds/:worldName')
  const [search] = useSearchParams()
  if (!task || task.acknowledged) return null
  const { job, phase } = task
  if (desktop && match?.params.worldName === job.world && (search.get('tab') ?? 'overview') === 'overview') return null
  const active = job.stages.find(stage => stage.state === 'running' || stage.state === 'validating')
  function label() {
    switch (phase) {
      case 'starting': return t('browserBuild.starting')
      case 'running': return active
        ? t('browserBuild.layer', { layer: t(`layer.${active.layer}`, { defaultValue: active.engine }) })
        : t('browserBuild.running')
      case 'saving': return t('worldData.saving')
      case 'done': return t(reusedAll(job) ? 'schedule.unchanged' : 'browserBuild.complete')
      case 'cancelled': return t('browserBuild.cancelled')
      default: return t('browserBuild.stopped')
    }
  }
  return <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-space-border bg-space-bar px-4 py-2 text-sm">
    <strong className="max-w-52 truncate">{task.name}</strong>
    <span role="status" className="text-neon-cyan">{label()}</span>
    <span className="tabular-nums text-space-muted">{t('build.stepElapsed', { seconds: Math.floor(job.elapsed_seconds) })}</span>
    {desktop && <Link className="ml-auto text-neon-cyan hover:underline" to={worldOverviewPath(job.world)}
      state={{ focusBuild: true }}>{t('browserBuild.view')}</Link>}
    {task.cancel && <button type="button" className="text-gray-300 hover:underline" onClick={task.cancel}>{t('action.cancel')}</button>}
    {!busy(task) && <button type="button" className="text-gray-300 hover:underline"
      onClick={() => useBrowserBuild.setState({ task: null })}>{t('browserBuild.dismiss')}</button>}
  </div>
}
