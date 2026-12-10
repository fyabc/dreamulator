import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import { api } from '../../api/client'
import { buildPlanKey } from '../../api/buildJobs'
import type { EmptyMapState } from '../../viewers/map/usePlanetViewState'
import { WorldViewNotice } from '../world/WorldViewNotice'

/** Explain why the viewport is empty and link to the relevant world action. */
export function MapEmptyState({ status, world, branch }: { status: EmptyMapState; world: string; branch: string | null }) {
  const { t } = useTranslation('map')
  const plan = useQuery({
    queryKey: buildPlanKey(world, branch), queryFn: () => api.getBuildPlan(world, branch),
    enabled: status === 'unbuilt', retry: false, staleTime: 10_000,
  })
  const reason = status === 'unbuilt' && plan.data?.read_only ? 'reference' : status
  return <WorldViewNotice world={world} branch={branch} error={reason === 'error'}
    title={t(`emptyMap.${reason}.title`)} description={t(`emptyMap.${reason}.description`)}
    action={t(reason === 'unbuilt' ? 'emptyMap.openBuild' : 'emptyMap.openOverview')} />
}

export function HeightmapOnlyNotice({ browser }: { browser: boolean }) {
  const { t } = useTranslation('map')
  return <p role="status" className="shrink-0 border-b border-space-border bg-space-panel px-3 py-2 text-center text-sm text-gray-300">
    {t(browser ? 'emptyMap.browserHeightmapOnly' : 'emptyMap.heightmapOnly')}
  </p>
}
