import { useTranslation } from 'react-i18next'
import type { ColorMode } from '../../viewers/map/types'
import type { PlanetViewState } from '../../viewers/map/usePlanetViewState'
import { mapTopic, switchField } from './mapTopics'
import type { LayerState } from './MapLayerPanel'
import { activeMainLayerId } from './layerStateInit'
import { useMapDisplaySettings } from '../../stores/mapDisplaySettings'
import { KoppenBasisControl } from './KoppenBasisControl'
import AtlasIcon from '../AtlasIcon'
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

/** Formal maps and fast trials use the same field and period as their renderer. */
export function FormalMapViewControls({ state, onLayerChange, available, view, earth }: {
  state: LayerState; onLayerChange: (state: LayerState) => void; available: ReadonlySet<ColorMode>
  view: Pick<PlanetViewState, 'timeLayer' | 'monthlyData' | 'monthlyMode' | 'monthlyOnly' | 'monthlyMonth' |
    'selectMonth' | 'handleMonthlyModeChange' | 'hillshade' | 'setHillshade' |
    'koppenYearDays' | 'koppenTexture' | 'cvtMesh' | 'meta' | 'smoothPending'>
  earth: boolean
}) {
  const { t } = useTranslation('map')
  const layer = activeMainLayerId(state)
  const topic = mapTopic(layer, available, earth)
  const { timeLayer, monthlyData } = view
  const options = topic?.options.map(value => ({
    value, label: t(`topic.fields.${value}`), title: t(`help:layer.${value}.desc`),
  }))
  const pick = (field: ColorMode) => {
    if (layer) onLayerChange(switchField(state, layer, field))
  }
  return <div className="map-topic-controls flex items-center gap-1.5 empty:hidden">
    {layer === 'koppen' && view.koppenYearDays != null && <KoppenBasisControl days={view.koppenYearDays}
      mesh={view.cvtMesh} texture={view.koppenTexture} sea={view.meta?.sea_level_m} pending={view.smoothPending} />}
    {layer === 'namingRegions' && <NamingViewSelect />}
    {topic && options && layer && <>
      <div className="atlas-segmented map-topic-buttons" role="group" aria-label={t(`topic.${topic.name}`)}>
        {options.map(({ value, label, title }) => <button key={value} type="button" className="atlas-segment"
          aria-pressed={value === layer} title={title} onClick={() => pick(value)}>{label}</button>)}
      </div>
      <div className="map-topic-select">
        <MapFieldSelect value={layer} options={options} ariaLabel={t(`topic.${topic.name}`)} onChange={pick} />
      </div>
    </>}
    {layer === 'terrain' && <button type="button" className="atlas-tool-button map-relief text-sm"
      aria-label={t('topic.shading')} title={t('topic.shadingHint')} aria-pressed={view.hillshade}
      onClick={() => view.setHillshade(!view.hillshade)}>
      <AtlasIcon name="terrain" className="hidden size-4" /><span>{t('topic.shading')}</span>
    </button>}
    {timeLayer && monthlyData && <TimeModeToggle layer={timeLayer} data={monthlyData}
      monthlyOnly={view.monthlyOnly} monthlyMode={view.monthlyMode} month={view.monthlyMonth}
      onChange={view.handleMonthlyModeChange} onSelect={view.selectMonth} />}
  </div>
}
