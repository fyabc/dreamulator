import { useId, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { monthlyLayers, type MonthlyLayer } from './climateTime'

export type MonthlyBarSeries = {
  means: readonly number[]
  title: string
  labelAt: (index: number) => string
  first: number
  /** Optional plot origin for fields such as absolute pressure. Labels retain absolute units. */
  baseline?: number
} & ({ layer: MonthlyLayer; color?: (value: number) => readonly number[] } |
  { layer: 'epsDiagnostics'; unit: string; color: (value: number) => readonly number[] })

/** Plot only available months and keep selection and scale consistent across both map results. */
export default function MonthlyBarChart({ series: plot, selectedIndex, onSelectMonth, onClearMonth, returnHint }: {
  series: MonthlyBarSeries
  selectedIndex: number | null
  onSelectMonth: (index: number) => void
  onClearMonth?: () => void
  returnHint?: string
}) {
  const { t, i18n } = useTranslation('map')
  const hintId = useId()
  const spec = plot.layer === 'epsDiagnostics' ? plot : monthlyLayers[plot.layer]
  const name = plot.title
  const formatValue = (value: number) => Number.isFinite(value) ? `${value.toFixed(1)} ${spec.unit}` : '—'
  const compactNumber = useMemo(() => new Intl.NumberFormat(i18n.resolvedLanguage, {
    notation: 'compact',
    maximumFractionDigits: 0,
  }), [i18n.resolvedLanguage])
  const formatBarValue = (value: number) => Math.abs(value) >= 9999.5
    ? compactNumber.format(value)
    : String(Number(value.toFixed(value >= -9.9 && value < 99.95 ? 1 : 0)))
  const baseline = plot.baseline ?? 0
  const values = plot.means.filter(Number.isFinite).map(value => value - baseline)
  const min = Math.min(0, ...values)
  const max = Math.max(0, ...values)
  const range = max - min || 1
  const zeroTop = 100 * (1 + min / range)

  return (
    <div className="space-y-1" data-testid="monthly-layer-chart" data-layer={plot.layer}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 text-[11px] text-gray-300">
        <span>{name} <span className="text-gray-400">({spec.unit})</span></span>
        {selectedIndex !== null && Number.isFinite(plot.means[selectedIndex]) && <span className="tabular-nums text-amber-200">
          {plot.labelAt(selectedIndex)} · {formatValue(plot.means[selectedIndex])}
        </span>}
      </div>
      <p id={hintId} className="text-[11px] text-gray-400">
        {selectedIndex === null ? t('time.chartHint') : returnHint ?? t('time.chartReturnHint')}
      </p>
      <div className="flex gap-px [container-type:inline-size]" role="group" aria-label={name} aria-describedby={hintId}>
        {plot.means.map((_, slot) => {
          const index = (plot.first + slot) % plot.means.length
          const value = plot.means[index]
          const valid = Number.isFinite(value)
          const active = selectedIndex === index
          const label = `${plot.labelAt(index)} · ${formatValue(value)}`
          const plotted = value - baseline
          const barBottom = 100 * (Math.min(0, plotted) - min) / range
          const barTop = 100 * (Math.max(0, plotted) - min) / range
          return <button key={index} type="button" aria-pressed={active} aria-label={label} title={label}
            disabled={!valid} onClick={() => {
              if (active) onClearMonth?.()
              else onSelectMonth(index)
            }}
            className={`min-w-0 flex-1 rounded-sm pb-0.5 pt-3 text-[9px] tabular-nums hover:bg-neon-cyan/10 focus-visible:outline focus-visible:outline-neon-cyan disabled:opacity-40 ${active ? 'bg-neon-cyan/15 text-neon-cyan' : 'text-gray-400'}`}>
            <span className="relative block h-11" aria-hidden="true">
              <span className="absolute inset-x-0 h-px bg-space-border"
                style={{ top: `clamp(0px, ${zeroTop}%, calc(100% - 1px))` }} />
              {valid && <>
                <span className="absolute inset-x-0 rounded-[1px]" style={{
                  height: `${barTop - barBottom}%`,
                  bottom: `${barBottom}%`,
                  backgroundColor: `rgb(${(plot.color ?? spec.color)(value).join(',')})`,
                }} />
                <span className={`absolute left-1/2 w-max -translate-x-1/2 whitespace-nowrap text-[clamp(6px,3cqi,9px)] leading-none ${active ? 'text-neon-cyan' : 'text-gray-200'}`}
                  style={{ bottom: `calc(${barTop}% + 2px)` }}>{formatBarValue(value)}</span>
              </>}
            </span>
            {slot + 1}
          </button>
        })}
      </div>
    </div>
  )
}
