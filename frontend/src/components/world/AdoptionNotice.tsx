import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { AdoptionError } from '../../projects/adoptionError'
import { worldOverviewPath } from '../../projects/worldRoutes'

export function AdoptionNotice({ world, branch }: { world: string; branch: string | null }) {
  const { t } = useTranslation('playground')
  const search = new URLSearchParams({ tab: 'overview' })
  if (branch) search.set('branch', branch)
  return <span className="text-amber-200">
    {t('climateAdoption.downstreamFailed', { branch: branch ?? world })}{' '}
    <Link className="text-neon-cyan underline" to={worldOverviewPath(world) + '?' + search}
      state={{ focusBuild: true }}>{t('climateAdoption.openBuild')}</Link>
  </span>
}

export function CopyFailure({ error }: { error: Error }) {
  const { t } = useTranslation('playground')
  return <p role="alert" className="text-xs text-amber-200">
    {error instanceof AdoptionError ? <AdoptionNotice {...error} /> : <>{t('ebm.browser.copyFailed')} {error.message}</>}
  </p>
}
