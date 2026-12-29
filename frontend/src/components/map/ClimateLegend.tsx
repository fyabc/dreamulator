import { useId, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { MonthlyClimateData } from '../../api/monthlyClimate'
import { precipitationBasisKey, type YearlyClimateData } from '../../api/yearlyClimate'
import type { TemperaturePreview } from '../../playground/temperaturePreview'
import { DEFAULT_WATER_DEPTH_FACTOR, makeTerrainColor } from '../../viewers/map/layerBakes'
import { isScalarLayer, scalarFields, scalarMonthValues, scalarScale, scalarValue } from '../../viewers/map/scalarLayers'
import type { ColorMode, CVTMesh, MapMetadata } from '../../viewers/map/types'
import { scaleGradient } from '../../viewers/map/utils/colorScales'
import { climateWindowLabel } from './climateTime'
import { epsMapFieldLabel, epsMapFieldScale, type EpsMapField, type EpsPeriod } from '../../viewers/map/epsScalarLayers'
import { formalSeasonalSource, isSeasonalClimateLayer } from '../../viewers/map/seasonalClimate'

interface ClimateLegendProps {
  layer: ColorMode | null
  mesh: CVTMesh | null
  displayingMonthly: boolean
  monthlyMode: boolean
  monthlyLoading: boolean
  monthlyFailed?: boolean
  monthlyData: MonthlyClimateData | null
  monthIndex: number
  yearlyData: YearlyClimateData | null
  meta?: MapMetadata
  preview?: TemperaturePreview | null
  eps?: { period: EpsPeriod; field: EpsMapField | null; seaLevelPressurePa?: number }
  /** Elevation range of the terrain picture on screen (display raster or
   *  truth); null falls back to the exchange raster's range. */
  terrainRange?: { minM: number; maxM: number } | null
  /** Sea level of that picture when no map metadata is at hand (region views). */
  seaLevelM?: number | null
}

export default function ClimateLegend({
  layer, mesh, displayingMonthly, monthlyMode, monthlyLoading, monthlyFailed, monthlyData, monthIndex, yearlyData, meta, preview,
  inline = false, eps, terrainRange = null, seaLevelM = null,
}: ClimateLegendProps & { inline?: boolean }) {
  const { t, i18n } = useTranslation(['map', 'help'])
  const helpId = useId()
  const [helpOpen, setHelpOpen] = useState(false)
  const seaLevel = preview?.terrain.params.seaLevelM ?? seaLevelM ?? meta?.sea_level_m ?? 0
  const minElev = preview?.terrain.params.elevMinM ?? terrainRange?.minM ?? meta?.elevation_min_m
  const maxElev = preview?.terrain.params.elevMaxM ?? terrainRange?.maxM ?? meta?.elevation_max_m
  const seasonal = isSeasonalClimateLayer(layer)
  const seasonalAvailable = seasonal && (Boolean(eps) || formalSeasonalSource(layer, monthlyData) !== null)
  const position = inline ? 'relative z-30 max-w-full' : 'group absolute left-3 top-3 z-30 max-w-[calc(100%-1.5rem)]'
  const scale = useMemo(() => {
    if (layer === 'terrain' && minElev != null && maxElev != null && minElev < maxElev) {
      const color = makeTerrainColor(minElev, maxElev, seaLevel, DEFAULT_WATER_DEPTH_FACTOR)
      const stops = Array.from({ length: 33 }, (_, index) => {
        const value = index / 32
        const elevation = minElev + value * (maxElev - minElev)
        return { value, color: color(elevation, elevation < seaLevel) }
      })
      return { min: minElev, max: maxElev, unit: 'm', stops, log: false }
    }
    if (eps?.field) return epsMapFieldScale(eps.field, eps.period, eps.seaLevelPressurePa)
    if (!isScalarLayer(layer)) return null
    if (isSeasonalClimateLayer(layer)) return scalarScale(layer, false)
    const values = displayingMonthly ? scalarMonthValues(layer, monthlyData) : undefined
    if (!(layer === 'temperature' && preview) && !mesh?.cells.some((cell, index) => Number.isFinite(
      scalarValue(layer, cell, seaLevel, values, index * (monthlyData?.months ?? 0) + monthIndex, monthIndex),
    ))) return null
    return scalarScale(layer, displayingMonthly, mesh?.cells, seaLevel)
  }, [layer, minElev, maxElev, seaLevel, preview, eps, displayingMonthly, monthlyData, mesh, monthIndex])

  if (seasonal && !seasonalAvailable) return <div className={position}>
    <span role="status" className="rounded border border-space-border bg-space-panel px-2 py-1 text-xs text-gray-200">
      {t(monthlyLoading ? 'legend.monthlyLoading' : monthlyFailed ? 'recovery.monthly' : 'legend.seasonalMissing')}
    </span>
  </div>
  if (!scale || !layer) return null
  const windowName = climateWindowLabel(t, monthlyData, monthIndex)
  const basis = displayingMonthly
    ? monthlyData?.binDays != null ? t('time.windowWithDuration', { window: windowName, days: monthlyData.binDays }) : windowName
    : t(precipitationBasisKey(yearlyData), { days: yearlyData?.windowDays })
  const name = eps?.field ? t(epsMapFieldLabel(eps.field))
    : t(layer === 'windSpeed' && !eps ? 'layer.compositeWindSpeed.label' : `layer.${layer}.label`, { ns: 'help' })
  const epsLabel = eps?.field && (eps.field === 'windSpeed' ? t(`playground:epsPreview.world.windSpeedLabels.${eps.period}`)
    : eps.field === 'precipitation' ? t(`playground:epsPreview.world.precipitationLabels.${eps.period}`)
    : `${name} · ${t(`playground:epsPreview.${eps.period}`)}`)
  const label = epsLabel || (layer === 'temperature'
    ? preview && typeof preview.period === 'number' ? `${t('inspector.windowTemp')} · ${preview.label}`
      : displayingMonthly ? `${t('inspector.windowTemp')} · ${basis}` : t('inspector.periodTemp')
    : layer === 'precipitation' ? t('precipWindow.total', { basis })
      : layer === 'terrain' ? t('legend.elevationScale') : seasonal ? `${name} · ${t('legend.fullSeason')}`
        : displayingMonthly ? `${name} · ${basis}` : name)
  const unit = scale.unit === 'mm/day' ? t('playground:epsPreview.world.precipitationRateUnit') : scale.unit
  const help = [label, scale.log ? t('legend.logScale') : null,
    !preview && monthlyMode && !displayingMonthly && isScalarLayer(layer) && 'monthly' in scalarFields[layer]
      ? t(monthlyLoading ? 'legend.monthlyLoading' : monthlyFailed ? 'legend.monthlyFailed' : 'legend.monthlyMissing') : null].filter(Boolean).join(' · ')
  const format = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: scale.unit === 'm' && Math.abs(scale.max - scale.min) > 100 ? 0 : 2 })
  const clamped = layer !== 'terrain' && layer !== 'habitable' && layer !== 'agriculture' && layer !== 'npp'

  return (
    <div className={position}>
      <button type="button" data-testid="climate-legend" aria-label={t('legend.colorScale', { layer: name })}
        aria-describedby={helpId} onClick={() => setHelpOpen(value => !value)} onBlur={() => setHelpOpen(false)}
        onKeyDown={event => { if (event.key === 'Escape') { setHelpOpen(false); event.currentTarget.blur() } }}
        className={`flex ${inline ? 'min-h-6 px-2 py-0' : 'min-h-9 px-2.5 py-1'} max-w-full items-center gap-2 rounded-md border border-space-border bg-space-panel text-xs tabular-nums text-gray-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-neon-cyan`}>
        <span className="whitespace-nowrap">{clamped && scale.min !== 0 ? '≤ ' : ''}{format.format(scale.min)}</span>
        <span aria-hidden="true" className="h-2 w-20 min-w-8 rounded sm:w-28" style={{ background: scaleGradient(scale.stops) }} />
        <span className="whitespace-nowrap">{clamped ? '≥ ' : ''}{format.format(scale.max)} {unit}</span>
      </button>
      <span id={helpId} role="tooltip"
        className={`${helpOpen ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100'} pointer-events-none absolute left-0 ${inline ? 'bottom-full mb-1' : 'top-full mt-1'} w-max max-w-[min(16rem,80vw)] rounded border border-space-border bg-space-panel px-2.5 py-1.5 text-xs text-gray-200`}>
        {help}
      </span>
    </div>
  )
}
