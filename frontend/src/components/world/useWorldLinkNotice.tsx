import { useQuery } from '@tanstack/react-query'
import { Link, useLocation, useMatch } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { api } from '../../api/client'
import { isStaticMode } from '../../api/mode'
import { worldBranchesKey } from '../../api/worldBranches'
import { getProject, projectKey } from '../../projects/projectStore'
import { MissingWorld } from './WorldArchiveImport'

/** A failed directory request cannot establish that a world or branch is missing. */
export function useWorldLinkNotice() {
  const world = useMatch('/worlds/:worldName/*')?.params.worldName ?? ''
  const { t } = useTranslation('worlds')
  const { pathname, search } = useLocation()
  const query = new URLSearchParams(search)
  const branch = query.get('branch')
  const checkWorld = !!world && isStaticMode()
  const local = useQuery({ queryKey: projectKey(world), queryFn: () => getProject(world),
    enabled: checkWorld, retry: false })
  const catalog = useQuery({ queryKey: ['worlds'], queryFn: api.listWorlds, enabled: checkWorld })
  const browserWorld = checkWorld && local.data && !local.data.published
  const unknown = checkWorld && !browserWorld && !catalog.data?.includes(world)
  const branches = useQuery({ queryKey: worldBranchesKey(world), queryFn: () => api.listBranches(world),
    enabled: !!world && !!branch && !browserWorld && !unknown, retry: false })
  if (!world) return null
  const missing = unknown && local.isSuccess && catalog.isSuccess
  const missingBranch = branch && (browserWorld || (branches.isSuccess && !branches.data.some(item => item.name === branch)))
  const failed = unknown && catalog.isError ? catalog : branch && branches.isError && !browserWorld ? branches : null
  if ((unknown && (local.isPending || catalog.isPending)) ||
    (!unknown && branch && branches.isPending && !browserWorld)) {
    return <p role="status" className="p-5 text-sm text-space-muted">{t('link.checking')}</p>
  }
  if (!missing && !failed && !missingBranch) return null
  for (const key of ['branch', 'draft', 'climateResult', 'trial', 'trialEngine', 'result', 'doc', 'pack']) query.delete(key)
  return <div className="grid min-h-full place-items-center px-5 py-8">
    <div role="alert" className="max-w-md space-y-4 break-words text-center">
      {missing ? <MissingWorld world={world} /> : failed ? <>
        <h2 className="font-semibold">{t('link.unavailable')}</h2>
        <button className="atlas-tool-button" disabled={failed.isFetching} onClick={() => void failed.refetch()}>{t('link.retry')}</button>
      </> : <>
        <h2 className="text-lg font-semibold">{t('link.branch', { branch })}</h2>
        <p className="text-sm text-gray-300">{t('link.branchHint')}</p>
        <Link replace to={{ pathname, search: query.toString() }} className="atlas-tool-button text-neon-cyan">{t('link.base')}</Link>
      </>}
      <div><Link className="text-sm text-neon-cyan hover:underline" to="/worlds">{t('link.library')}</Link></div>
    </div>
  </div>
}
