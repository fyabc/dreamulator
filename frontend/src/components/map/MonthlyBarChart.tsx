import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import { monthlyLayers, type MonthlyLayer } from './climateTime'

export interface MonthlyBarSeries {
  layer: MonthlyLayer
  means: readonly number[]
  title: string
  labelAt: (index: number) => string
  first: number
}

/** Plot only available months and keep selection and scale consistent across both map results. */
export default function MonthlyBarChart({ series: plot, selectedIndex, onSelectMonth, onClearMonth, returnHint }: {
  series: MonthlyBarSeries
  selectedIndex: number | null
  onSelectMonth: (index: number) => void
  onClearMonth: () => void
  returnHint?: string
}) {
  const { t } = useTranslation('map')
  const hintId = useId()
  const spec = monthlyLayers[plot.layer]
  const name = plot.title
  const formatValue = (value: number) => Number.isFinite(value) ? `${value.toFixed(1)} ${spec.unit}` : '—'
  const values = plot.means.filter(Number.isFinite)
  const min = Math.min(0, ...values)
  const max = Math.max(0, ...values)
  const range = max - min || 1
  const zeroTop = 100 * (1 + min / range)

  return (
    <div className="space-y-1" data-testid="monthly-layer-chart" data-layer={plot.layer}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 text-[11px] text-gray-300">
        <span>{name}</span>
        {selectedIndex !== null && Number.isFinite(plot.means[selectedIndex]) && <span className="tabular-nums text-amber-200">
          {plot.labelAt(selectedIndex)} · {formatValue(plot.means[selectedIndex])}
        </span>}
      </div>
      <p id={hintId} className="text-[11px] text-gray-400">
        {selectedIndex === null ? t('time.chartHint') : returnHint ?? t('time.chartReturnHint')}
      </p>
      <div className="flex gap-0.5" role="group" aria-label={name} aria-describedby={hintId}>
        {plot.means.map((_, slot) => {
          const index = (plot.first + slot) % plot.means.length
          const value = plot.means[index]
          const valid = Number.isFinite(value)
          const active = selectedIndex === index
          const label = `${plot.labelAt(index)} · ${formatValue(value)}`
          return <button key={index} type="button" aria-pressed={active} aria-label={label} title={label}
            disabled={!valid} onClick={() => {
              if (active) onClearMonth()
              else onSelectMonth(index)
            }}
            className={`min-w-0 flex-1 rounded-sm px-px pb-0.5 text-[9px] tabular-nums hover:bg-neon-cyan/10 focus-visible:outline focus-visible:outline-neon-cyan disabled:opacity-40 ${active ? 'bg-neon-cyan/15 text-neon-cyan' : 'text-gray-400'}`}>
            <span className="relative block h-11" aria-hidden="true">
              <span className="absolute inset-x-0 h-px bg-space-border"
                style={{ top: `clamp(0px, ${zeroTop}%, calc(100% - 1px))` }} />
              {valid && <span className="absolute inset-x-0.5 rounded-[1px]" style={{
                height: `${100 * Math.abs(value) / range}%`,
                bottom: `${100 * (Math.min(0, value) - min) / range}%`,
                backgroundColor: `rgb(${spec.color(value).join(',')})`,
              }} />}
            </span>
            {slot + 1}
          </button>
        })}
      </div>
    </div>
  )
}
