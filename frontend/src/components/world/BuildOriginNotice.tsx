import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { api } from '../../api/client'
import type { BuildOrigin } from '../../projects/buildOrigin'
import type { LocalProject } from '../../projects/elevationProject'
import { addProject, projectsKey, projectIds } from '../../projects/projectStore'
import { buildSecondaryAction } from './WorldBuildCard'

export default function BuildOriginNotice({ origin, project, local }: {
  origin?: BuildOrigin | null; project?: LocalProject; local?: { world: string; branch: string | null }
}) {
  const { t } = useTranslation('worlds')
  const navigate = useNavigate()
  const queries = useQueryClient()
  const copy = useMutation({
    mutationFn: async () => {
      const { suggestCopy, copyBuildInputs } = await import('../../projects/worldImport')
      const ids = await api.listWorlds()
      if (local) {
        const { world, branch } = local
        const target = suggestCopy({ id: world, name: world }, new Set(ids.map(id => id.toLowerCase())), '')
        const template = 'earthlike'
        const report = await api.checkUpgrade(world, branch, template)
        const request = { name: target.id, template, options: [], inputs_only: true, revision: report.revision }
        return (await api.createUpgradeCopy(world, branch, request, report)).id
      }
      if (!project) throw new Error('Missing world')
      const occupied = new Set([...ids, ...await projectIds()].map(id => id.toLowerCase()))
      const target = suggestCopy(project, occupied, t('build.copySuffix'))
      return addProject(await copyBuildInputs(project, target))
    },
    onSuccess: async id => {
      await Promise.all([queries.invalidateQueries({ queryKey: projectsKey }), queries.invalidateQueries({ queryKey: ['worlds'] })])
      navigate('/worlds/' + encodeURIComponent(id) + '#build', { state: { focusBuild: true } })
    },
  })
  if (!origin) return null
  const actions = origin.protected_operations?.filter(key => !project || key === 'region')
    .map(key => t(`build.operation.${key}`)).join(' · ')
  const layers = origin.protected_layers.map(name => t('layer.' + name)).join(' · ')
  return <div className="space-y-2 text-sm text-space-muted">
    {origin.versions.length > 0
      ? <p>{t('build.producer', { versions: origin.versions.join(' · ') })}</p>
      : <p>{t('build.legacyOrigin')}</p>}
    {layers && <p role="status" className="rounded-lg border border-amber-300/25 bg-amber-300/5 p-3 text-amber-100">
      {t('build.protected', { layers })}
      {actions && <span className="mt-1 block">{t('build.paused', { actions })}</span>}
    </p>}
    {(local || project?.creationSnapshot) && (layers || !origin.versions.length) && <>
      <p>{t(local ? 'build.localCopyScope' : 'build.copyScope')}</p>
      <button type="button" disabled={copy.isPending} className={buildSecondaryAction}
        onClick={() => copy.mutate()}>{t('build.copyInputs')}</button>
      {copy.isError && <p role="alert" className="text-red-300">{t('build.copyFailed')}</p>}
    </>}
  </div>
}
