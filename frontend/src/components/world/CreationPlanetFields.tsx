import { useTranslation } from 'react-i18next'
import { inParameterRange, parameterTextKey, type ParameterSpec } from '../../api/parameterRegistry'
import type { TemplateInfo } from '../../projects/starterWorld'
import { fieldValue, rotation, tilt, water, type ParameterDefaults, type ParameterDraft } from '../../projects/creationParameters'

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
  const advanced = fields.filter(item => !common.includes(item.id))
  const main = common.map(key => fields.find(field => field.id === key)).filter(field => field !== undefined)
  const invalid = (spec: ParameterSpec) => !inParameterRange(fieldValue(spec.id, defaults, draft), spec.range)
  const isDefault = match(defaults)
  const presetsList = Object.entries(presets)
  const unit = (spec: ParameterSpec) => spec.unit === 'deg' ? '°' : spec.unit === 'day' ? t('creation.planet.days') : spec.unit ?? ''
  const label = (id: string) => mapText(parameterTextKey(id, 'label'))
  const field = (spec: ParameterSpec) => {
    const { id, range } = spec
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
            className="min-h-10 w-28 rounded border border-space-border bg-space-bg px-2 text-end tabular-nums text-gray-100 focus-visible:outline-neon-cyan aria-[invalid=true]:border-red-400"
            aria-invalid={bad} aria-describedby={hintId} value={draft[id] ?? String(defaults[id])}
            onChange={event => change({ ...draft, [id]: event.currentTarget.value })} />
          <span className="w-9 text-xs text-gray-300">{unit(spec)}</span>
        </div>
      </div>
      <div id={hintId} className="space-y-1 text-xs leading-relaxed text-gray-400">
        <p className={bad ? 'text-red-300' : ''} role={bad ? 'alert' : undefined}>
          {t('creation.planet.bounds', { bounds, value: format(defaults[id]) })}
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
          className="min-h-10 rounded border border-space-border px-3 text-gray-200 hover:border-neon-cyan aria-pressed:border-neon-cyan aria-pressed:bg-neon-cyan/10 aria-pressed:text-neon-cyan"
          aria-pressed={match(preset.values)} onClick={() => change({ ...draft, ...Object.fromEntries(
            Object.entries(preset.values).map(([id, value]) => [id, String(value)])) })}>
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
    </details>}
    <p className="mt-3 text-xs leading-relaxed text-gray-400">{t('creation.planet.scope')}</p>
  </section>
}
