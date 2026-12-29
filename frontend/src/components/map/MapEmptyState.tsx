import { useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import { api } from '../../api/client'
import { buildPlanKey } from '../../api/buildJobs'
import type { EmptyMapState } from '../../viewers/map/usePlanetViewState'
import { WorldViewNotice } from '../world/WorldViewNotice'

function RetryMap({ retry }: { retry: () => Promise<void> }) {
  const { t } = useTranslation('map')
  const [busy, setBusy] = useState(false)
  return <button type="button" className="atlas-tool-button shrink-0 text-neon-cyan" disabled={busy}
    onClick={() => { setBusy(true); void retry().finally(() => setBusy(false)) }}>
    {t(busy ? 'recovery.retrying' : 'recovery.retry')}
  </button>
}

export function MapRecoveryNotice({ partial, monthly, settlement, missing, dismiss, retry }: {
  partial: boolean; monthly: boolean; settlement: boolean; missing: boolean
  dismiss: () => void; retry: () => Promise<void>
}) {
  const { t } = useTranslation('map')
  const failed = partial || monthly || settlement
  if (!failed && !missing) return null
  return <div role={failed ? 'alert' : 'status'}
    className="flex shrink-0 items-center justify-center gap-3 border-b border-orange-300/25 bg-space-panel px-3 py-1 text-sm text-orange-200">
    <div>
      {partial && <p>{t('label.dataLoadFailed')}</p>}
      {monthly && <p>{t('recovery.monthly')}</p>}
      {settlement && <p>{t('recovery.settlement')}</p>}
      {missing && <p>{t('recovery.missingSettlement')}</p>}
    </div>
    {failed && <RetryMap retry={retry} />}
    {missing && <button type="button" className="atlas-tool-button shrink-0" onClick={dismiss}>{t('recovery.dismiss')}</button>}
  </div>
}

/** Explain why the viewport is empty and link to the relevant world action. */
export function MapEmptyState({ status, world, branch, retry, firstPlanet }: {
  status: EmptyMapState; world: string; branch: string | null; retry: () => Promise<void>; firstPlanet?: string
}) {
  const { t } = useTranslation('map')
  const { pathname, search } = useLocation()
  const plan = useQuery({
    queryKey: buildPlanKey(world, branch), queryFn: () => api.getBuildPlan(world, branch),
    enabled: status === 'unbuilt', retry: false, staleTime: 10_000,
  })
  const reason = status === 'unbuilt' && plan.data?.read_only ? 'reference' : status
  const params = new URLSearchParams(search)
  params.delete('settlement')
  return <WorldViewNotice world={world} branch={branch} error={reason === 'error'}
    title={t(`emptyMap.${reason}.title`)} description={t(`emptyMap.${reason}.description`)}
    action={t(reason === 'unbuilt' ? 'emptyMap.openBuild' : 'emptyMap.openOverview')}>
    {reason === 'error' && <div><RetryMap retry={retry} /></div>}
    {reason === 'missingPlanet' && firstPlanet && <div>
      <Link className="atlas-tool-button text-neon-cyan" replace
        to={{ pathname: pathname.slice(0, pathname.lastIndexOf('/') + 1) + encodeURIComponent(firstPlanet), search: params.toString() }}>
        {t('recovery.defaultPlanet')}
      </Link>
    </div>}
  </WorldViewNotice>
}

export function HeightmapOnlyNotice({ browser }: { browser: boolean }) {
  const { t } = useTranslation('map')
  return <p role="status" className="shrink-0 border-b border-space-border bg-space-panel px-3 py-2 text-center text-sm text-gray-300">
    {t(browser ? 'emptyMap.browserHeightmapOnly' : 'emptyMap.heightmapOnly')}
  </p>
}
