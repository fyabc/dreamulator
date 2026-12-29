import { useTranslation } from 'react-i18next'
import { carbonId, toPpm, inParameterRange, parameterTextKey, type ParameterSpec } from '../../api/parameterRegistry'
import type { TemplateInfo } from '../../projects/starterWorld'
import { AtmosphereEditor } from '../../atmosphere/AtmosphereEditor'
import { applyGasChanges, gasChanges, gasIds, pressureId, significant } from '../../atmosphere/mixture'
import { atmospherePa } from '../../eps/mapForcing'
import { availableCarbon, fieldValue, rotation, tilt, water, type ParameterDefaults, type ParameterDraft } from '../../projects/creationParameters'

const common = [water, tilt, rotation]

type Props = {
  fields: ParameterSpec[]
  defaults: ParameterDefaults
  presets?: TemplateInfo['presets']
  draft: ParameterDraft
  change: (draft: ParameterDraft) => void
}

export default function CreationPlanetFields({ fields, defaults, presets = {}, draft, change }: Props) {
  const { t, i18n } = useTranslation('worlds')
  const { t: mapText } = useTranslation('map')
  const lang = i18n.language.startsWith('zh') ? 'zh' : 'en'
  const format = (value: number) => value.toLocaleString(i18n.language, { maximumFractionDigits: 6 })
  const match = (values: ParameterDefaults) => Object.entries(values).every(([id, value]) =>
    fieldValue(id, defaults, draft) === value)
  const budget = availableCarbon(fields, defaults, draft)
  const advanced = fields.filter(item => !common.includes(item.id) && (!gasIds.has(item.id) || (item.id === carbonId && defaults[item.id] !== undefined)))
    .map(field => field.id === carbonId ? { ...field, range: { minimum: 0, maximum: budget } } : field)
  const gases = applyGasChanges({ N2: 0 }, Object.fromEntries(fields.filter(field => gasIds.has(field.id)
    && (Boolean(defaults[field.id]) || draft[field.id] !== undefined))
    .map(({ id }) => [id, fieldValue(id, defaults, draft)])))
  const pressurePa = fieldValue(pressureId, defaults, draft) * atmospherePa
  const main = common.map(key => fields.find(field => field.id === key)).filter(field => field !== undefined)
  const invalid = (spec: ParameterSpec) => !inParameterRange(fieldValue(spec.id, defaults, draft), spec.range)
  const isDefault = match(defaults) && !(defaults[carbonId] === undefined && draft[carbonId] !== undefined)
  const presetsList = Object.entries(presets)
  const unit = (spec: ParameterSpec) => spec.id === carbonId ? 'ppm' : spec.unit === 'deg' ? '°' : spec.unit === 'day' ? t('creation.planet.days') : spec.unit ?? ''
  const label = (id: string) => mapText(parameterTextKey(id, 'label'))
  const field = (spec: ParameterSpec) => {
    const { id } = spec
    const display = (value: number) => id === carbonId ? toPpm(value) : value
    const range = id === carbonId && spec.range?.maximum !== undefined
      ? { ...spec.range, maximum: display(spec.range.maximum) } : spec.range
    const value = fieldValue(id, defaults, draft)
    const changed = value !== defaults[id]
    const bad = invalid(spec)
    const minimum = range?.minimum ?? range?.exclusiveMinimum
    const bounds = minimum === undefined ? (range?.maximum === undefined ? '—' : '≤ ' + format(range.maximum))
      : range?.maximum !== undefined ? format(minimum) + ' – ' + format(range.maximum)
        : (range?.exclusiveMinimum !== undefined ? '> ' : '≥ ') + format(minimum)
    const hintId = 'hint-' + id
    const linked = bad ? '' : id === water ? t('creation.planet.land', { value: format(100 * (1 - value)) })
      : id === rotation ? t('creation.planet.hours', { value: format(24 * value) }) : ''
    return <div key={id} className="min-w-0 space-y-1 border-b border-space-border py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label htmlFor={id} className={changed ? 'font-medium text-neon-cyan' : 'font-medium text-gray-100'}>{label(id)}</label>
        <div className="flex items-center gap-2">
          <input id={id} type="number" required step="any" min={minimum} max={range?.maximum}
            className="atlas-field w-28 px-2 text-end tabular-nums"
            aria-invalid={bad} aria-describedby={hintId} value={draft[id] ?? String(display(defaults[id]))}
            onChange={event => change({ ...draft, [id]: event.currentTarget.value })} />
          <span className="w-9 text-xs text-gray-300">{unit(spec)}</span>
        </div>
      </div>
      <div id={hintId} className="space-y-1 text-xs leading-relaxed text-gray-400">
        <p className={bad ? 'text-red-300' : ''} role={bad ? 'alert' : undefined}>
          {t('creation.planet.bounds', { bounds, value: format(display(defaults[id])) })}
          {linked && <span className="ms-3 text-neon-cyan">{linked}</span>}
        </p>
        <p>{mapText(parameterTextKey(id, 'help'))}</p>
      </div>
    </div>
  }
  if (!fields.length) return null
  return <section className="min-w-0 text-sm" aria-labelledby="planet-settings">
    <div className="flex items-center justify-between gap-2">
      <h2 id="planet-settings" className="text-lg font-semibold text-gray-100">{t('creation.planet.heading')}</h2>
      <button type="button" disabled={isDefault} className="min-h-10 text-neon-cyan disabled:text-gray-500" onClick={() => change({})}>
        {t('creation.planet.reset')}
      </button>
    </div>
    {presetsList.length > 0 && <>
      <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label={t('creation.planet.presets')}>
        {presetsList.map(([key, preset]) => <button type="button" key={key}
          className="atlas-tool-button aria-pressed:border-neon-cyan/60 aria-pressed:bg-space-active aria-pressed:text-neon-cyan"
          aria-pressed={match(preset.values)} onClick={() => change({ ...draft, ...Object.fromEntries(
            Object.entries(preset.values).map(([id, value]) => [id, String(id === carbonId ? toPpm(value) : value)])) })}>
          {preset.title[lang]}
        </button>)}
      </div>
      <p className="mt-2 text-xs text-gray-400">{t('creation.planet.presetHelp')}</p>
    </>}
    {main.map(field)}
    {advanced.length > 0 && <details>
      <summary className="cursor-pointer py-3 font-medium text-gray-200">{t('creation.planet.advanced')}
        <span className="mt-1 block text-xs leading-relaxed text-gray-400 md:ms-2 md:inline">
          {advanced.map(item => <span key={item.id} className={`inline-block me-2 ${invalid(item) ? 'text-red-300' :
            fieldValue(item.id, defaults, draft) === defaults[item.id] ? '' : 'text-neon-cyan'}`}>{label(item.id)}</span>)}
        </span>
      </summary>
      {advanced.map(field)}
      {fields.some(field => field.id === carbonId) && <AtmosphereEditor target="creation" value={{ pressurePa, gases }}
        onApply={next => {
          const edits = { ...draft }
          if (next.pressurePa !== pressurePa) edits[pressureId] = String(significant(next.pressurePa / atmospherePa))
          for (const [key, value] of Object.entries(gasChanges(gases, next.gases))) {
            edits[key] = String(key === carbonId ? toPpm(value) : value)
          }
          change(edits)
        }} />}
    </details>}
    <p className="mt-3 text-xs leading-relaxed text-gray-400">{t('creation.planet.scope')}</p>
  </section>
}
