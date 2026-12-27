import { memo, useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import type { MonthlyClimateData } from '../../api/monthlyClimate'
import { MODEL_JANUARY_INDEX } from '../../playground/temperatureDraft'
import type { CVTMesh, VoronoiCell } from '../../viewers/map/types'
import AtlasIcon from '../AtlasIcon'
import MonthlyBarChart, { type MonthlyBarSeries } from './MonthlyBarChart'
import { cellMonthlySeries, climateWindowLabel, isMonthlyLayer, monthlyLayers, officialMonthlyMeans, type MonthlyLayer } from './climateTime'

interface TimeControlProps {
  monthlyMode: boolean
  onMonthlyModeChange: (mode: boolean) => void
  monthIndex: number
  onSelectMonth: (index: number) => void
  climateAvailable: boolean
  loading?: boolean
  hideModeToggleOnDesktop?: boolean
  series?: MonthlyBarSeries
}

function TimeControl({ monthlyMode, onMonthlyModeChange, monthIndex, onSelectMonth, climateAvailable, loading, series, hideModeToggleOnDesktop = false }: TimeControlProps) {
  const { t } = useTranslation('map')
  const plot = series?.means.some(Number.isFinite) ? series : undefined

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-1.5">
        <span className="text-xs text-gray-400" title={t('time.titleHint')}>{t('time.title')}</span>
        <Link to="/help#map-time" target="_blank" rel="noreferrer" className="p-0.5 text-gray-500 hover:text-neon-cyan"
          aria-label={t('control.helpButton')} title={t('control.helpButton')}><AtlasIcon name="help" className="size-3.5" /></Link>
      </div>
      <div className={`${hideModeToggleOnDesktop ? 'flex lg:hidden' : 'flex'} rounded-md border border-gray-700 text-[11px]`}>
        <button type="button" onClick={() => onMonthlyModeChange(false)} aria-pressed={!monthlyMode}
          title={t('time.annualHint')} className={`min-h-11 flex-1 rounded-l-md px-2 py-1 transition-colors ${
            !monthlyMode ? 'bg-neon-cyan/20 text-gray-100' : 'text-gray-400 hover:text-gray-200'}`}>
          {t('time.annual')}
        </button>
        <button type="button" onClick={() => onMonthlyModeChange(true)} aria-pressed={monthlyMode} disabled={!climateAvailable}
          data-tutorial-anchor="monthly"
          title={t('time.monthlyHint')} className={`min-h-11 flex-1 rounded-r-md border-l border-gray-700 px-2 py-1 transition-colors disabled:opacity-50 ${
            monthlyMode ? 'bg-neon-cyan/20 text-gray-100' : 'text-gray-400 hover:text-gray-200'}`}>
          {t('time.monthly')}
        </button>
      </div>
      {loading && !plot && <p role="status" className="text-[11px] text-gray-400">{t('time.loading')}</p>}
      {plot && <MonthlyBarChart series={plot} selectedIndex={monthlyMode ? monthIndex : null}
        onSelectMonth={onSelectMonth} onClearMonth={() => onMonthlyModeChange(false)} />}
    </div>
  )
}

/** Monthly means are deterministic per (monthly data, mesh, layer) but cost
 * a full cells × 12-month scan (~80 ms).  The page renders two TimeControls
 * (desktop panel and mobile drawer) and every layer switch asks again, so keep
 * the last few results shared across instances. */
const meansCache: {
  monthly: MonthlyClimateData
  mesh: CVTMesh
  layer: MonthlyLayer
  means: readonly number[] | undefined
}[] = []

function cachedMonthlyMeans(layer: MonthlyLayer, monthly: MonthlyClimateData,
  mesh: CVTMesh): readonly number[] | undefined {
  const hit = meansCache.find(e => e.monthly === monthly && e.mesh === mesh && e.layer === layer)
  if (hit) return hit.means
  const means = officialMonthlyMeans(layer, monthly, mesh.cells)
  meansCache.unshift({ monthly, mesh, layer, means })
  if (meansCache.length > 6) meansCache.pop()
  return means
}

export const MapTimeControl = memo(function MapTimeControl({ mesh, layer, monthlyData, cell, ...official }:
  Omit<TimeControlProps, 'climateAvailable' | 'series' | 'hideModeToggleOnDesktop'> & {
    mesh: CVTMesh | null
    layer: string | null; monthlyData: MonthlyClimateData | null
    /** Hovered or pinned cell: the chart follows it instead of the layer mean. */
    cell?: VoronoiCell | null
  }) {
  const { t } = useTranslation('map')
  const monthlyLayer = isMonthlyLayer(layer) ? layer : null
  const means = useMemo(() => monthlyData && mesh && monthlyLayer
    ? cachedMonthlyMeans(monthlyLayer, monthlyData, mesh) : undefined, [monthlyData, mesh, monthlyLayer])
  const cellValues = useMemo(() => monthlyData && mesh && monthlyLayer && cell
    ? cellMonthlySeries(monthlyLayer, monthlyData, mesh.cells, cell) : undefined,
  [monthlyData, mesh, monthlyLayer, cell])
  // Pre-compute the two quick-switch layers' means during idle so the first
  // selection does not pay the cells × months scan on the click.
  useEffect(() => {
    if (!monthlyData || !mesh) return
    let cancelled = false
    const layers: MonthlyLayer[] = ['temperature', 'precipitation']
    let index = 0
    const step = () => {
      if (cancelled || index >= layers.length) return
      cachedMonthlyMeans(layers[index++], monthlyData, mesh)
      schedule()
    }
    const schedule = () => {
      if (cancelled) return
      if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(step, { timeout: 4000 })
      else window.setTimeout(step, 1200)
    }
    schedule()
    return () => { cancelled = true }
  }, [monthlyData, mesh])

  const values = cellValues ?? means
  const layerLabel = monthlyLayer && t(monthlyLayer === 'winds' || monthlyLayer === 'windSpeed'
    ? 'help:layer.compositeWindSpeed.label' : `help:layer.${monthlyLayer}.label`)
  return <TimeControl {...official} climateAvailable hideModeToggleOnDesktop loading={official.loading && monthlyLayer != null} series={values && monthlyLayer ? {
    layer: monthlyLayer, means: values,
    title: cellValues && cell
      ? t('time.cellValue', { layer: layerLabel, lat: cell.lat.toFixed(1), lon: cell.lon.toFixed(1) })
      : t(monthlyLayers[monthlyLayer].landOnly ? 'time.landMean' : 'time.globalMean', { layer: layerLabel }),
    labelAt: index => climateWindowLabel(t, monthlyData, index),
    first: monthlyData?.month0 === 'vernal_equinox' && values.length === 12 ? MODEL_JANUARY_INDEX : 0,
  } : undefined} />
})
