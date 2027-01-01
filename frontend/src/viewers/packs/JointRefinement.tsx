import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useWriteProtection } from '../../components/world/useWriteProtection'
import { useTranslation } from 'react-i18next'
import { api } from '../../api/client'
import { windowSpanY, type RegionWindow } from '../map/regionWindow'
import type { JointTier, JointRequest } from './types'
import type { Desk } from './useRegionDesk'
import type { LocalRegionJobs } from './useLocalRegionJob'

interface Props {
  world: string
  planet: string
  branch: string | null
  desk: Desk
  selection: RegionWindow
  jobs: LocalRegionJobs
  locked: boolean
  staticMode: boolean
  update: (selection: RegionWindow) => void
}

const tiers: JointTier[] = ['720m', '90m', '30m']
const bytes = (n: number) => n >= 2 ** 30 ? (n / 2 ** 30).toFixed(1) + ' GiB' : Math.ceil(n / 2 ** 20) + ' MiB'

export default function JointRefinement({ world, planet, branch, desk, selection, jobs, locked, staticMode, update }: Props) {
  const { t } = useTranslation('map')
  const cache = useQueryClient()
  const [choice, choose] = useState<JointTier>()
  const [extend, setExtend] = useState(true)
  const [mode, setMode] = useState<JointRequest['water_mode']>('simple')
  const [td, setTd] = useState(false)
  const job = jobs.job.data
  const result = job?.result_window
  useEffect(() => {
    if (!result) return
    void cache.invalidateQueries({ queryKey: ['region-directory', world, planet, branch] })
    void cache.invalidateQueries({ queryKey: ['joint-plan', world, planet, branch] })
  }, [cache, result, world, planet, branch])

  const current = desk.current
  const tier = choice ?? (current?.tier === '90m' || current?.tier === '30m' ? '30m' : '90m')
  const parent = extend ? current?.pair ?? null : null
  const request: JointRequest = {
    kind: 'joint', world, planet, branch, root: desk.parent ?? '', parent,
    lat: selection.lat, lon: selection.lon, span_km: selection.spanKm, span_km_y: windowSpanY(selection),
    tier, water_mode: parent ? current?.water_mode ?? 'strict' : mode,
    detail: td && tier !== '720m' ? 'td' : 'spline',
  }
  const key = JSON.stringify(request)
  const [stable, settle] = useState('')
  const active = desk.panel === 'refine' && !!desk.parent && !staticMode && !locked
  useEffect(() => {
    if (!active) return
    const timer = setTimeout(() => settle(key), 350)
    return () => clearTimeout(timer)
  }, [active, key])
  const protection = useWriteProtection(active ? world : undefined, branch, 'region')
  const check = useQuery({
    queryKey: ['joint-plan', world, planet, branch, key],
    queryFn: () => api.planRegionRefinement(request),
    enabled: active && !protection && stable === key, retry: false, staleTime: 30000, gcTime: 60000,
  })
  if (protection) return <p role="status" className="text-amber-200">{protection}</p>
  if (staticMode || !desk.parent) {
    return <p>{t(staticMode ? 'joint.browser' : desk.loading ? 'joint.checking' : 'joint.noRoot')}</p>
  }
  const plan = check.data?.joint
  const scale = plan?.scale
  const totals = plan?.levels.reduce((a, l) => ({
    cores: a.cores + l.cores, retained: a.retained + l.retained, transition: a.transition + l.transition,
  }), { cores: 0, retained: 0, transition: 0 })
  const ready = desk.entries.filter(e => e.tier === tier && !e.fallback &&
    e.view.lat === request.lat && e.view.lon === request.lon &&
    e.view.span_km === request.span_km && e.view.span_km_y === request.span_km_y &&
    (e.water_mode ?? 'strict') === request.water_mode)
  const existing = !!parent && ready.some(e => e.pair === parent)
  const inherited = parent && (current?.tier === '30m' || (current?.tier === '90m' && tier === '90m'))
  const finished = desk.entries.find(e => e.digest === result)
  const error = jobs.start.error ?? jobs.cancel.error ?? jobs.job.error
  const status = job?.plan.joint?.source
  const showingJob = jobs.ongoing || (status?.tier === tier && status.water_mode === request.water_mode)
  return <section className="rd-joint">
    <div className="rd-toggle"><strong>{t('joint.title')}</strong><small>{t('joint.local')}</small></div>
    <fieldset disabled={locked}>
      <div className="rd-tiers">
        {tiers.map(item => <button key={item} type="button" className="atlas-tool-button"
          aria-pressed={tier === item} onClick={() => choose(item)}>{item.replace('m', ' m')}</button>)}
      </div>
      {current?.pair && <label><input type="checkbox" checked={extend} onChange={e => setExtend(e.target.checked)}/>
        {t('joint.extend', { tier: desk.name(current), id: current.pair.slice(0, 8) })}</label>}
      <div className="rd-modes">
        <select aria-label={t('joint.mode')} value={request.water_mode} disabled={!!parent}
          onChange={e => setMode(e.target.value as JointRequest['water_mode'])}>
          <option value="simple">{t('joint.simple')}</option>
          <option value="display">{t('desk.display')}</option><option value="strict">{t('joint.strict')}</option>
        </select>
        {tier !== '720m' && !inherited && <select aria-label={t('joint.method')} value={request.detail} onChange={e => setTd(e.target.value === 'td')}>
          <option value="spline">{t('joint.spline')}</option><option value="td">{t('joint.learned')}</option>
        </select>}
      </div>
    </fieldset>
    <small>{t(request.water_mode === 'simple' ? 'joint.simpleWarning' : request.water_mode === 'display' ? 'joint.warning' : 'joint.validation')}</small>
    {!locked && ready.map(e => <button key={e.digest} className="rd-result" onClick={() => desk.activate(e)}>
      {t(e.digest === result ? 'joint.done' : 'joint.existing')} · {desk.name(e)} · {e.digest.slice(0, 8)}
    </button>)}
    <div aria-live="polite" className="rd-cost">
      {jobs.ongoing && job ? <>
        <strong>{status?.tier} · {job.state === 'queued' ? t('joint.queued') : t('joint.' + job.stage)} · {Math.round(job.elapsed_seconds)} s</strong>
        {job.progress && job.stage === 'terrain' && <p>{t('joint.progress', job.progress)}</p>}
        <button className="atlas-tool-button" disabled={jobs.cancel.isPending}
          onClick={() => jobs.cancel.mutate(job.id)}>{t('joint.cancel')}</button>
      </> : locked ? t('joint.busy') : check.isError ? <>
        <p>{t('joint.failed')} {check.error.message}</p>
        <button onClick={() => void check.refetch()}>{t('joint.retry')}</button>
      </> : !plan || !totals || check.isFetching ? t('joint.checking') : <>
        {plan.reason === 'size' ? <strong>{t('joint.size')}</strong> : <>
          <strong>{t(existing ? 'joint.noJob' : plan.reuse ? 'joint.reuse' : 'joint.tiles', totals)}</strong>
          {!existing && <p>{t('joint.storage', { amount: bytes(plan.estimate_bytes) })}</p>}
        </>}
        {!existing && plan.reason && plan.reason !== 'size' && <>
          <p>{t('joint.' + plan.reason, { amount: bytes(plan.limit_bytes) })}</p>
          <button onClick={() => void check.refetch()}>{t('joint.retry')}</button>
        </>}
        {scale && <button className="atlas-tool-button" onClick={() => update({ ...selection,
          spanKm: request.span_km * scale, spanKmY: request.span_km_y * scale })}>
          {t('joint.shrink', { width: +(request.span_km * scale).toFixed(3), height: +(request.span_km_y * scale).toFixed(3) })}
        </button>}
        <details>
          <summary>{t('joint.grid')}</summary>
          {plan.levels.map(l => <p key={l.tier}>{l.tier} · {l.generator === 'e3' ? 'E3' : l.generator} · {t('joint.faces', { faces: l.faces.join(', ') })}<br/>
            {t('joint.tiles', l)} · {l.pixels.toLocaleString()} px</p>)}
          <p>{t('joint.budget', { limit: bytes(plan.limit_bytes), free: bytes(plan.free_bytes) })}</p>
        </details>
      </>}
    </div>
    {error && <p role="alert">{error.message}</p>}
    {showingJob && job?.state === 'failed' && <p role="alert">{t('joint.failed')} {job.error}</p>}
    {showingJob && job?.state === 'cancelled' && <p>{t('joint.cancelled')}</p>}
    {finished && !ready.includes(finished) && !locked &&
      <button className="rd-result" onClick={() => desk.activate(finished)}>{t('joint.done')} · {desk.name(finished)}</button>}
    {!locked && !existing &&
      <button className="atlas-tool-button rd-open" disabled={!plan || !!plan.reason || check.isFetching || check.isError}
        onClick={() => jobs.start.mutate(request)}>{t(plan?.reuse ? 'joint.cut' : 'joint.start')}</button>}
  </section>
}
