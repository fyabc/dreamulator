import { useTranslation } from 'react-i18next'
import { Link, useLocation } from 'react-router-dom'
import type { PlanetViewState } from '../../viewers/map/usePlanetViewState'
import type { Comparison } from '../../viewers/map/useComparison'
import { pairFrame } from '../../viewers/map/comparison'
import { settlementDisplayName, settlementDisplayTier } from '../../api/settlements'
import { applyLayerLink } from './layerStateInit'
import { cellMonthlySeries } from './climateTime'
import RainChart from './RainChart'

export function AddComparison({ comparison }: { comparison: Comparison }) {
  const { t } = useTranslation('map')
  return comparison.canStart && !comparison.pair ? <button type="button" className="add-compare"
    onClick={comparison.start}>＋ {t('compare.add')}</button> : null
}

export default function ComparisonPanel({ comparison, vs, flat, mobile }: {
  comparison: Comparison; vs: PlanetViewState; flat: boolean; mobile?: boolean
}) {
  const { t, i18n } = useTranslation('map')
  const route = useLocation()
  const { points, close, locate, remove } = comparison
  if (!points) return null
  const [a, b] = points
  const info = a && b && pairFrame(a, b, flat)
  const radius = vs.meta?.radius_km
  const fmt = (n?: number | null, digits = 0) => n == null || !Number.isFinite(n) ? '—'
    : n.toLocaleString(i18n.language, { minimumFractionDigits: digits, maximumFractionDigits: digits })
  const labels = points.map((p, i) => p?.record ? settlementDisplayName(p.record, tier => t('settlement.tierLabel.' + tier))
    : t('compare.place', { letter: i ? 'B' : 'A' }))
  const head = <header><strong>{t('compare.heading')}</strong>
    {info && radius ? <span>{fmt(info.angle * radius, info.angle * radius < 10 ? 2 : 0)} km</span> : null}
    <button type="button" onClick={close}>{t('compare.clear')} ×</button></header>
  if (!a || !b) return <section className="compare-panel">
    {head}<div role="status">{t('compare.pick', { name: labels[a ? 0 : 1], letter: a ? 'B' : 'A' })}</div>
  </section>
  const pair = [a, b]
  const { monthlyData: data, voronoiCells: cells } = vs
  const compatible = !data?.gridId || data.gridId === vs.cvtMesh?.grid?.id
  const rows = pair.map(p => p.cell && compatible && data?.months === 12
    ? cellMonthlySeries('precipitation', data, cells, p.cell) : undefined)
  const layer = (id: string, month?: number) => {
    vs.setLayerState(applyLayerLink(vs.layerState, id, false))
    if (month != null) vs.selectMonth(month)
    else vs.handleMonthlyModeChange(false)
  }
  const draw = (key: string, value: (point: NonNullable<typeof a>) => string, unit = '') => <div>
    <dt>{t('compare.' + key)} {unit}</dt>
    {pair.map((p, i) => <dd key={i}>{value(p)}</dd>)}
  </div>
  const body = <>
    <div className="compare-names">{pair.map((p, i) => {
      const letter = i ? 'B' : 'A'
      return <div key={i}>
        <button type="button" onClick={() => locate(p)} data-place={i}>{letter} · {labels[i]}</button>
        <small>{fmt(p.lat, 2)}° · {fmt(p.lon, 2)}°</small>
        <div><button onClick={() => locate(p)}>{t('compare.look', { letter })}</button>
          <button onClick={() => remove(i)}>{t('compare.remove', { letter })}</button></div>
      </div>
    })}</div>
    <div className="compare-tools">
      {info?.far && !flat ? <Link to={route.pathname.replace('/globe/', '/map/') + route.search}>{t('compare.flat')}</Link>
        : <button onClick={() => locate(a,b)}>{t('compare.fit')}</button>}
      {(['terrain', 'temperature', 'precipitation'] as const).map(id =>
        (id === 'terrain' || pair.some(p => p.cell?.[id === 'temperature' ? 'temperature_C' : 'precipitation_mm'] != null)) &&
        <button key={id} aria-pressed={vs.activeMainLayer === id && !vs.monthlyMode} onClick={() => layer(id)}>{t('compare.' + id)}</button>)}
    </div>
    {a.cell && b.cell && a.cell.id === b.cell.id && <p className="compare-caption">{t('compare.same')}</p>}
    <dl>
      {draw('grid', p => fmt(p.cell?.elevation), 'm')}
      {draw('mean', p => fmt(p.cell?.temperature_C, 1), '°C')}
      {draw('annual', p => fmt(p.cell?.precipitation_mm), 'mm')}
      {draw('biome', p => p.cell?.biome ? t('biome.' + p.cell.biome, { defaultValue: p.cell.biome }) : '—')}
      {draw('npp', p => fmt(p.cell?.npp_gc_m2_yr), 'g C/m²/yr')}
      {pair.some(p => p.record) && <>
        {draw('site', p => fmt(p.record?.site?.elevation_m), 'm')}
        {draw('populationLabel', p => p.record ? t('settlement.tierLabel.' + settlementDisplayTier(p.record.tier)) + ' · ' + fmt(p.record.population) : '—')}
      </>}
    </dl>
    {rows.every((row): row is number[] => row != null && row.every(n => Number.isFinite(n) && n >= 0)) ?
      <RainChart rows={rows} labels={labels} month={vs.monthlyMode ? vs.monthlyMonth : undefined}
        onMonth={m => layer('precipitation', m)} equinox={data?.month0 === 'vernal_equinox'} />
      : <p className="compare-caption">{t(vs.monthlyLoading ? 'compare.loading' : 'compare.noMonths')}</p>}
    <p className="compare-caption">{t('compare.sources')}</p>
  </>
  return <section className="compare-panel">{head}
    {mobile ? <details open><summary>{labels.join(' · ')}</summary><div className="compare-scroll">{body}</div></details> : body}
  </section>
}