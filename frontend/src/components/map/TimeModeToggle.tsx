import { useTranslation } from 'react-i18next'
import type { MonthlyClimateData } from '../../api/monthlyClimate'
import useIsDesktop from '../../hooks/useIsDesktop'
import { MODEL_JANUARY_INDEX } from '../../playground/temperatureDraft'
import { climateWindowLabel, type MonthlyLayer } from './climateTime'

export default function TimeModeToggle({ layer, data, monthlyMode, monthlyOnly, month, onChange, onSelect }: {
  layer: MonthlyLayer
  data: MonthlyClimateData
  monthlyMode: boolean
  monthlyOnly: boolean
  month: number
  onChange: (monthly: boolean) => void
  onSelect: (month: number) => void
}) {
  const { t, i18n } = useTranslation('map')
  const desktop = useIsDesktop()
  const first = data.month0 === 'vernal_equinox' && data.months === 12 ? MODEL_JANUARY_INDEX : 0
  const wind = layer === 'winds'
  const annualLabel = t(layer === 'precipitation' ? 'time.total' : 'time.annual')
  return <div className="atlas-segmented map-period" data-wind-only={wind || undefined} role="group" aria-label={t('time.title')}>
    {wind && <span className="px-1 text-xs text-space-muted">{t('help:layer.winds.label')}</span>}
    {!monthlyOnly && <button type="button" onClick={() => onChange(false)} aria-pressed={!monthlyMode}
      title={t('time.annualHint')} className="atlas-segment">
      {annualLabel}
    </button>}
    {!monthlyMode && <button type="button" onClick={() => onChange(true)} aria-pressed={false}
      data-tutorial-anchor="monthly" title={t('time.monthlyHint')} className="atlas-segment">
      {t('time.monthly')}
    </button>}
    <select data-tutorial-anchor="monthly" data-month-active={monthlyMode} aria-label={t('time.title')}
      className="atlas-segment" value={monthlyMode ? month : -1}
      onChange={e => Number(e.target.value) < 0 ? onChange(false) : onSelect(Number(e.target.value))}>
      {!monthlyOnly && <option value={-1}>{annualLabel}</option>}
      {Array.from({ length: data.months }, (_, slot) => {
        const index = (first + slot) % data.months
        const label = climateWindowLabel(t, data, index)
        const short = !desktop && data.month0 === 'vernal_equinox' && i18n.language.startsWith('en')
        return <option key={index} value={index} title={label}>{short ? label.slice(0, 3) : label}</option>
      })}
    </select>
  </div>
}
