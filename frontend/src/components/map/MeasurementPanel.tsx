import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { Measurement } from '../../viewers/map/useMeasurement'
import { maxVertices } from '../../viewers/map/measurement'
import './measurement.css'

export function MeasureButton({ tool }: { tool: Measurement }) {
  const { t } = useTranslation('map')
  return <button type="button" className="atlas-tool-button gap-2 text-sm" disabled={!tool.available}
    title={!tool.available ? t('measure.unavailable') : undefined}
    onClick={e => {
      const menu = e.currentTarget.closest('details')
      if (menu) menu.open = false
      if (tool.path) tool.exit()
      else tool.clear()
    }}>
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.6" strokeLinejoin="round"><path d="M2 15 15 2l7 7L9 22zM6 11l3 3m0-6 2 2m1-5 3 3" /></svg>
    {t(tool.path ? 'measure.exit' : 'measure.title')}
  </button>
}

export function MeasurementPanel({ tool }: { tool: Measurement }) {
  const { t, i18n } = useTranslation('map')
  const { path, radius, result, finish } = tool
  const [copy, setCopy] = useState<{ path: typeof path; land: string; ok: boolean }>()
  if (!path || !result || !radius) return null
  const { segments, length, area, error } = result
  const drawing = path.mode === 'drawing'
  const count = path.points.length
  const fmt = (n: number) => n.toLocaleString(i18n.language, { maximumFractionDigits: n < 1 ? 6 : 2 })
  const bearing = (angle: number | null) => angle == null ? '—' : (Math.round(angle * 10) / 10 % 360) + '°'
  const label = t(path.mode === 'area' ? 'measure.perimeter' : 'measure.length')
  const rows = segments.map(({ km, bearing: angle }, i) => [
    (i + 1) + ' – ' + ((i + 1) % count + 1), fmt(km) + ' km', bearing(angle),
  ])
  const hint = t('measure.reference', { radius: fmt(radius) })
  const estimate = tool.estimate
  const fraction = estimate?.fraction
  const pending = estimate?.kind === 'pending'
  const landText = area != null && fraction != null
    ? '≈ ' + (fraction === 1 ? fmt(area) : (area * fraction).toLocaleString(i18n.language, { maximumSignificantDigits: 5 })) + ' km²'
    : pending ? t('measure.pending') : '—'
  const share = fraction == null ? '' : fraction.toLocaleString(i18n.language, { style: 'percent', maximumFractionDigits: 1 })
  const basis = area == null || pending ? '' : t('measure.' + (fraction == null ? 'missing' : estimate?.kind),
    { resolution: estimate?.resolution })
  const copyReport = async () => {
    const text = [label + '  ' + fmt(length) + ' km', area == null ? '' : t('measure.area') + '  ' + fmt(area) + ' km²',
      area == null ? '' : [t('measure.land'), landText, share].join('  '), basis,
      [t('measure.segment'), t('measure.distance'), t('measure.bearing')].join('\t'),
      ...rows.map(row => row.join('\t')), hint].filter(Boolean).join('\n')
    try {
      await navigator.clipboard.writeText(text)
      setCopy({ path, land: landText, ok: true })
    } catch { setCopy({ path, land: landText, ok: false }) }
  }
  return <section className="map-measure">
    <header><strong>{t('measure.title')}</strong>
      <button onClick={tool.exit}>{t('measure.exit')} ×</button></header>
    <div role="status">
      {error ? <p className="text-orange-300">{t('measure.' + error)}</p> :
        <div className="measure-summary">
          {area !== null && <div>{t('measure.area')}<b>{fmt(area)} km²</b></div>}
          {area !== null && <div className="measure-land">
            <span>{t('measure.land')} {share && <small>{share}</small>}</span><b>{landText}</b>
          </div>}
          <div>{label}<b>{fmt(length)} km</b></div>
        </div>}
    </div>
    {basis && <p className="measure-hint">{basis} {estimate?.refining && t('measure.refining')}</p>}
    <p>{t(!drawing ? 'measure.edit' : count === maxVertices ? 'measure.limit' :
      count < 2 ? 'measure.start' : count === 2 ? 'measure.extend' : 'measure.join')}</p>
    <div className="measure-actions">
      <button disabled={count < 2} onClick={() => finish(drawing ? 'line' : 'drawing')}>
        {t(drawing ? 'measure.done' : 'measure.resume')}</button>
      {path.mode !== 'area' && <button disabled={count < 3} onClick={() => finish('area')}>{t('measure.close')}</button>}
      <button disabled={!count} onClick={tool.undo}>{t('measure.undo')}</button>
      <button disabled={!count} onClick={tool.clear}>{t('measure.clear')}</button>
    </div>
    {rows.length > 0 && !error && <>
      <div className="measure-legs">
        <div><span>{t('measure.segment')}</span><span>{t('measure.distance')}</span><span>{t('measure.bearing')}</span></div>
        {rows.map((row, i) => <div key={i}>{row.map((value, j) => <span key={j}>{value}</span>)}</div>).reverse()}
      </div>
      <button className="measure-copy" disabled={pending} onClick={copyReport}>{t(copy?.path !== path || copy.land !== landText ? 'measure.copy' :
        copy.ok ? 'measure.copied' : 'measure.failed')}</button>
    </>}
    <p className="measure-hint">{hint}</p>
  </section>
}
