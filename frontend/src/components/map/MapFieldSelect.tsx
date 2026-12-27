import { useTranslation } from 'react-i18next'
import type { ColorMode } from '../../viewers/map/types'
import { isSeasonalClimateLayer, seasonalClimateGroup, seasonalLayerByGroup } from '../../viewers/map/seasonalClimate'
import type { LayerState } from './MapLayerPanel'
import { activeMainLayerId, withClimateVariable } from './layerStateInit'
import { useMapDisplaySettings } from '../../stores/mapDisplaySettings'
import TimeModeToggle from './TimeModeToggle'

interface FieldOption<Id extends string> {
  value: Id
  label: string
  title?: string
  disabled?: boolean
}

/** Use the same toolbar selector for formal climate and running EPS. */
export function MapFieldSelect<Id extends string>({ value, options, onChange, ariaLabel }: {
  value: Id; options: readonly FieldOption<Id>[]; onChange: (value: Id) => void; ariaLabel?: string
}) {
  const { t } = useTranslation('map')
  const selected = options.find(option => option.value === value)
  return <select aria-label={ariaLabel ?? t('panel.mapField')}
    title={selected?.title ?? selected?.label} value={value}
    onChange={event => {
      const option = options.find(candidate => candidate.value === event.target.value)
      if (option && !option.disabled) onChange(option.value)
    }}
    className="min-h-9 max-w-32 rounded border border-space-border bg-space-bg px-2 text-xs text-gray-200
      focus-visible:outline focus-visible:outline-neon-cyan lg:text-sm">
    {options.map(option => <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>)}
  </select>
}

function NamingViewSelect() {
  const { t } = useTranslation('map')
  const view = useMapDisplaySettings(s => s.namingView)
  const setView = useMapDisplaySettings(s => s.setNamingView)
  const options = (['local', 'origin', 'trait'] as const)
    .map(value => ({ value, label: t(`settlement.views.${value}`) }))
  return <MapFieldSelect value={view} options={options} onChange={setView} ariaLabel={t('settlement.view')} />
}

/** Use the full-orbit variable in place of the monthly display controls while it is active. */
export function FormalMapViewControls({ state, onLayerChange, available, monthlyMode, onMonthlyModeChange }: {
  state: LayerState; onLayerChange: (state: LayerState) => void; available: ReadonlySet<ColorMode>
  monthlyMode: boolean; onMonthlyModeChange: (value: boolean) => void
}) {
  const { t } = useTranslation('help')
  const layer = activeMainLayerId(state)
  if (layer === 'namingRegions') return <NamingViewSelect />
  const group = seasonalClimateGroup(layer)
  const time = <TimeModeToggle monthlyMode={monthlyMode} onChange={onMonthlyModeChange} />
  if (!group) return time
  const seasonal = seasonalLayerByGroup[group]
  const wholeOrbit = isSeasonalClimateLayer(layer)
  return <div className="inline-flex min-w-0 shrink-0 flex-wrap items-center gap-1.5">
    <MapFieldSelect value={wholeOrbit ? layer : group}
      options={[{ value: group, label: t(`layer.${group}.label`) },
        { value: seasonal, label: t(`layer.${seasonal}.label`), disabled: !available.has(seasonal) }]}
      onChange={field => onLayerChange(withClimateVariable(state, field))} />
    {!wholeOrbit && time}
  </div>
}
