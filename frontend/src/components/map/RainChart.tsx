import { MODEL_JANUARY_INDEX } from '../../playground/temperatureDraft'
import { useTranslation } from 'react-i18next'
import { wetSeason } from '../../viewers/map/comparison'
import './comparison.css'

export default function RainChart({ rows, labels, month, onMonth, equinox }: {
  rows: number[][]; labels: string[]; month?: number; onMonth: (i: number) => void; equinox: boolean
}) {
  const { t } = useTranslation('map')
  const max = Math.max(1, ...rows.flat())
  const wet = rows.map(row => equinox ? wetSeason(row) : null)
  const label = (i: number) => equinox ? (t('months', { returnObjects: true }) as unknown as string[])[i] : t('compare.period', { n: i + 1 })
  const info = (i: number) => rows.map((r, k) => labels[k] + ' ' + r[i].toFixed(1) + ' mm').join(' · ')
  return <div className="rain-chart">
    <div className="compare-caption">{t('compare.rainTitle')} · {t(equinox ? 'compare.equinox' : 'compare.model')}</div>
    <div className="rain-bars">{rows[0].map((_, i) =>
      <button key={i} type="button" title={label(i) + ' · ' + info(i)} aria-label={label(i) + ' ' + info(i)}
        aria-pressed={month === i} onClick={() => onMonth(i)}>
        <span>{rows.map((row, k) => <i key={k} data-place={k} style={{
          height: (row[i] / max * 100) + '%',
          opacity: !wet[k] || (i + 12 - wet[k].start) % 12 < 3 ? 1 : 0.38,
        }} />)}</span>{equinox ? (i + 12 - MODEL_JANUARY_INDEX) % 12 + 1 : i + 1}
      </button>)}</div>
    {month != null && <div className="compare-caption">{label(month)} · {info(month)}</div>}
    {wet.every(Boolean) && <div className="compare-caption">{t('compare.wet')} {wet.map((s, i) =>
      <b key={i} data-place={i}>{i ? 'B' : 'A'} {s!.percent.toFixed(1)}% </b>)}</div>}
  </div>
}
