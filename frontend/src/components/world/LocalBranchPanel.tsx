import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { api } from '../../api/client'
import { BrowserSchedule } from './BrowserSchedule'
import { useBrowserSchedule } from './useBrowserSchedule'
import { BranchFailure } from './TrialBranch'
import { branchChain, branchView } from '../../projects/branchFiles'
import { buildBranch, removeLocalBranch } from '../../projects/browserBranches'
import { busy, useBrowserBuild } from '../../projects/browserBuildTask'
import { sha256 } from '../../projects/creationSnapshot'
import type { LocalProject } from '../../projects/elevationProject'
import { worldOverviewPath } from '../../projects/worldRoutes'
import { cubeCellId } from '../../viewers/map/cubeProjection'

const button = 'atlas-tool-button disabled:opacity-50'

async function sample(root: LocalProject, branch: string | null, planet: string, lat: number, lon: number, month: number) {
  const view = await branchView(root, branch, false)
  if (!view.build || view.build.inputHash !== await sha256(view.creationSnapshot!)) return null
  const [mesh, climate] = await Promise.all([api.getCvtMesh(root.id, planet, branch),
    api.getMonthlyClimate(root.id, planet, branch)])
  if (!mesh?.grid || !climate || climate.numCells !== mesh.num_cells || month > climate.months ||
    (climate.gridId && climate.gridId !== mesh.grid.id)) return null
  const index = cubeCellId(mesh.grid, lon, lat) * climate.months + month - 1
  const temp = climate.tMonthly[index], rain = climate.pMonthly[index]
  if (!Number.isFinite(temp) || !Number.isFinite(rain)) return null
  return { temp, rain, calendar: JSON.stringify([climate.months, climate.month0, climate.binDays, climate.windowDays]) }
}

function Compare({ root, branch, parent, planet }: {
  root: LocalProject; branch: string; parent: string | null; planet: string
}) {
  const { t } = useTranslation('worlds')
  const [lat, setLat] = useState('0'), [lon, setLon] = useState('0'), [month, setMonth] = useState('1')
  const result = useMutation({ mutationFn: async () => {
    const a = await sample(root, parent, planet, Number(lat), Number(lon), Number(month))
    const b = await sample(root, branch, planet, Number(lat), Number(lon), Number(month))
    if (!a || !b || a.calendar !== b.calendar) throw new Error('unavailable')
    return [a, b]
  } })
  return <form className="flex flex-wrap items-end gap-3" onSubmit={event => {
    event.preventDefault()
    result.mutate()
  }}>
    <span>{planet}</span>
    {([['lat', lat, setLat, -90, 90], ['lon', lon, setLon, -180, 180], ['month', month, setMonth, 1, 12]] as const)
      .map(([key, value, setValue, min, max]) => <label key={key}>{t(`localBranch.${key}`)}
        <input className="ml-1 w-20 rounded border border-space-border bg-space-bg p-1" type="number"
          disabled={result.isPending} value={value} min={min} max={max} step={key === 'month' ? 1 : 'any'} required
          onChange={event => { setValue(event.target.value); result.reset() }} /></label>)}
    <button className={button} disabled={result.isPending}>{t('localBranch.compare')}</button>
    {result.isError && <span role="alert">{t('localBranch.noPair')}</span>}
    {result.data?.map(({ temp, rain }, i) => <output key={i} className="tabular-nums">
      {i ? branch : parent ?? t('common:context.base')} · {temp.toFixed(1)} °C · {rain.toFixed(1)} mm
    </output>)}
  </form>
}

export default function LocalBranchPanel({ root, current, branch }: {
  root: LocalProject; current: LocalProject; branch: string | null
}) {
  const { t } = useTranslation('worlds')
  const navigate = useNavigate()
  const client = useQueryClient()
  const rows = root.branches ?? []
  const row = rows.find(b => b.name === branch)
  const children = row && rows.some(b => b.parent === branch)
  const settings = useBrowserSchedule()
  const [target, setTarget] = useState('')
  const task = useBrowserBuild(state => state.task)
  const plan = useQuery({ queryKey: ['local-branch-plan', root.id, branch, root.updatedAt],
    queryFn: () => api.getBuildPlan(root.id, branch) })
  const retry = useMutation({
    mutationFn: async () => {
      const { retryAdoption } = await import('../../projects/climateRecovery')
      await retryAdoption(root.id, branch, current.build!.savedAt)
    },
    onSettled: () => client.invalidateQueries(),
  })
  const action = useMutation({
    mutationFn: async (type: 'check' | 'build' | 'remove' | 'promote') => {
      if (type === 'check') {
        const report = await api.validateWorld(root.id)
        if (!report.ok) throw new Error(report.errors.join('\n'))
        return t('localBranch.valid')
      }
      if (!branch) return
      if (type === 'build') {
        await buildBranch(root.id, branch, settings.options)
        settings.reset()
      } else {
        const promote = type === 'promote'
        if (!window.confirm(t(promote ? 'localBranch.confirmMove' : 'localBranch.confirmRemove', { branch, target }))) return
        await removeLocalBranch(root.id, branch, promote ? { id: target, name: target } : undefined)
        navigate(worldOverviewPath(promote ? target : root.id), { replace: true })
      }
      await client.invalidateQueries()
    },
  })
  const pending = action.isPending || retry.isPending || busy(task)
  const planet = Object.keys(current.build?.maps ?? {})[0]
  const state = plan.data?.layers.find(layer => layer.derived_fresh !== 'fresh')?.derived_fresh ?? plan.data?.layers[0]?.derived_fresh
  const protection = plan.data?.build_origin
  return <section className="overview-panel space-y-3 text-sm" data-testid="local-branches">
    <div className="flex flex-wrap items-center gap-3">
      <h2 className="overview-heading">{t('localBranch.title')}</h2>
      <button type="button" className={button} disabled={pending} onClick={() => action.mutate('check')}>
        {t('localBranch.check')}</button>
      {action.isPending && <span role="status">{t('localBranch.working')}</span>}
      {action.data && <span role="status">{action.data}</span>}
    </div>
    {!rows.length && <p className="text-slate-400">{t('localBranch.hint')}</p>}
    {rows.length > 0 && <ul className="space-y-1">
      <li><Link className="text-neon-cyan" to={worldOverviewPath(root.id)}>{t('common:context.base')}</Link></li>
      {rows.map(b => <li key={b.name} style={{ paddingInlineStart: Math.min(8, branchChain(rows, b.name).length) * 16 }}>
        <Link className="text-neon-cyan underline" aria-current={branch === b.name ? 'page' : undefined}
          to={worldOverviewPath(root.id) + '?' + new URLSearchParams({ branch: b.name })}>{b.name}</Link>
        <span className="ml-2 text-slate-400">{t('localBranch.from', { parent: b.parent ?? t('common:context.base'),
          layer: t(`layer.${b.fork_layer}`) })} · {new Date(b.created).toLocaleDateString()}
          {b.climate_source === 'gcm' && ' · EPS'}</span>
      </li>)}
    </ul>}
    {plan.data?.pending_adoption && current.build && <div className="flex flex-wrap items-center gap-2 text-amber-200">
      <span role={retry.isError ? 'alert' : 'status'}>{t(retry.isError ? 'localBranch.retryFailed' : 'localBranch.pending')}</span>
      <button type="button" className={button} disabled={pending} onClick={() => retry.mutate()}>
        {t(retry.isPending ? 'localBranch.resuming' : 'localBranch.resume')}</button>
      {!row && retry.isPending && task?.cancel && <button type="button" className={button}
        onClick={task.cancel}>{t('localBranch.cancel')}</button>}
    </div>}
    {row && <div className="flex flex-wrap items-center gap-3">
      {!protection?.protected_layers.length && <BrowserSchedule settings={settings} plan={plan.data} disabled={pending} />}
      {!plan.data?.pending_adoption && state && <span>{t(state === 'fresh' ? (row.build ? 'localBranch.fresh' : 'localBranch.inherited')
        : state === 'stale' ? 'localBranch.stale' : 'localBranch.empty')}</span>}
      {!plan.data?.pending_adoption && <button type="button" className={button} disabled={pending || settings.invalid || !!protection?.protected_layers.length} onClick={() => action.mutate('build')}>
        {t('localBranch.build')}</button>}
      {protection?.protected_layers.length ? <span className="text-amber-200">{protection.pinned_layers?.length
        ? t('build.pinned') : t('build.protected', { layers: protection.protected_layers.join(', ') })}</span> : null}
      {task?.job.world === root.id && task.cancel && busy(task) && <button type="button" className={button}
        onClick={task.cancel}>{t('localBranch.cancel')}</button>}
      {children ? <span>{t('localBranch.children')}</span> : <>
        <input className="w-40 rounded border border-space-border bg-space-bg p-1.5" aria-label={t('localBranch.target')}
          placeholder={t('localBranch.target')} value={target} onChange={e => setTarget(e.target.value)} />
        <button type="button" className={button} disabled={pending || !target || protection?.protected_operations?.includes('branch')} onClick={() => action.mutate('promote')}>
          {t('localBranch.promote')}</button>
        <button type="button" className={button} disabled={pending} onClick={() => action.mutate('remove')}>
          {t('localBranch.remove')}</button>
      </>}
    </div>}
    {row && planet && state === 'fresh' && <Compare key={root.updatedAt} root={root} branch={row.name} parent={row.parent} planet={planet} />}
    {action.error && <BranchFailure error={action.error} />}
  </section>
}
