import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { BuildOrigin } from '../../projects/buildOrigin'
import type { LocalProject } from '../../projects/elevationProject'
import { buildSecondaryAction } from './WorldBuildCard'
import UpgradeImpactDialog from './UpgradeImpactDialog'

export default function BuildOriginNotice({ origin, project, local }: {
  origin?: BuildOrigin | null; project?: LocalProject; local?: { world: string; branch: string | null }
}) {
  const { t } = useTranslation('worlds')
  const [preview, setPreview] = useState(false)
  if (!origin) return null
  const actions = origin.protected_operations?.filter(key => !project || key === 'region')
    .map(key => t(`build.operation.${key}`)).join(' · ')
  const layers = origin.protected_layers.map(name => t('layer.' + name)).join(' · ')
  return <div className="space-y-2 text-sm text-space-muted">
    {origin.versions.length > 0
      ? <p>{t('build.producer', { versions: origin.versions.join(' · ') })}</p>
      : <p>{t('build.legacyOrigin')}</p>}
    {layers && <p role="status" className="rounded-lg border border-amber-300/25 bg-amber-300/5 p-3 text-amber-100">
      {origin.pinned_layers?.length ? t('build.pinned') : t('build.protected', { layers })}
      {actions && <span className="mt-1 block">{t('build.paused', { actions })}</span>}
    </p>}
    {(local || project?.creationSnapshot) && <>
      <button type="button" className={buildSecondaryAction} onClick={() => setPreview(true)}>
        {t('migration.open')}
      </button>
      {preview && <UpgradeImpactDialog key={JSON.stringify([local, project?.id])} local={local}
        project={project} close={() => setPreview(false)} />}
    </>}
  </div>
}
