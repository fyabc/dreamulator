import { editFailure } from '../projects/editFailure'
import { useEffect, useId, useState } from 'react'
import { Link } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { queryKey, invalidateSystem } from './queries'
import { api } from '../api/client'
import type { SystemCatalog } from '../api/catalogAdapter'
import { readWorkspaceDraft, writeWorkspaceDraft } from '../utils/workspaceDraftStorage'
import { ParameterSlider } from '../components/world/ParameterSlider'
import { stellarControls } from './controls'
import { WorkspaceSaveButton } from '../components/world/WorldWorkspacePane'
import { constraints, type StellarSettings, modeOf, switchMode, type AuthoredStar, type StellarValues, type ResolvedStar } from './model'
import { useStellarPreview, useStarOverlay } from './useStellarPreview'

export interface Props {
  world: string
  branch: string | null
  focus: string | null
  select: (id: string) => void
  inViewer: boolean
  catalog?: SystemCatalog
  scopeKey: string
  locked: boolean
  saveHost: HTMLElement | null
  reportDraft: (key: string, count: number) => void
}

const units = { mass: 'M☉', luminosity: 'L☉', temperature: 'K', age_gyr: 'Gyr', metallicity: 'dex' }
const outputUnits = { ...units, radius: 'R☉', ms_lifetime_gyr: 'Gyr' }
const number = (value: number) => Number(value.toPrecision(6)).toString()
type Draft = { revision: string; values: StellarValues }

export default function StellarEditor(props: Props) {
  const { world, branch, focus, select, inViewer } = props
  const { t } = useTranslation('worlds', { keyPrefix: 'starEditor' })
  const query = useQuery({ queryKey: queryKey(world, branch), queryFn: () => api.getStellarParameters(world, branch), retry: false })
  const stars = query.data?.stars ?? []
  const star = stars.find(s => s.id === focus) ?? stars[0]
  if (!query.data?.orbits || !star) return <p role="status" className="text-sm text-space-muted">
    {t(query.isPending ? 'loading' : 'missing')}</p>
  return <div className="space-y-3 text-sm">
    <div className="flex items-center gap-2">
      <select aria-label={t('star')} className="atlas-field min-w-0 flex-1" value={star.id} onChange={e => select(e.target.value)}>
        {stars.map(entry => <option key={entry.id} value={entry.id}>{entry.name} · {entry.spectral_class}{entry.luminosity_class ?? 'V'}</option>)}
      </select>
      {!inViewer && <Link className="atlas-tool-button px-2 text-neon-cyan"
        to={'/worlds/' + encodeURIComponent(world) + '/viewer3d?' + new URLSearchParams({ focus: star.id, ...(branch ? { branch } : {}) })}>
        {t('view')}</Link>}
    </div>
    {(star.luminosity_class ?? 'V') !== 'V' ? <p>{t('unsupported')}</p> :
      <StarForm key={star.id} {...props} star={star} system={query.data} revision={query.data.revision} readOnly={query.data.read_only} />}
  </div>
}

function StarForm({ world, branch, scopeKey, star, system, catalog, inViewer, readOnly, revision, reportDraft, saveHost, locked }:
    Props & { star: AuthoredStar; system: StellarSettings; revision: string; readOnly: boolean }) {
  const { t } = useTranslation('worlds', { keyPrefix: 'starEditor' })
  const client = useQueryClient()
  const form = useId()
  const key = 'stellar:' + star.id
  const storage = 'dreamulator-star-v1:' + scopeKey + ':' + star.id
  const [draft, setDraft] = useState(() => readWorkspaceDraft<Draft>(storage))
  const initial = constraints(star)
  const values = draft?.values ?? initial
  const mode = modeOf(values)
  const stale = !!draft && draft.revision !== revision
  const { result, display, error, retry } = useStellarPreview<ResolvedStar>(system, { star_id: star.id, revision, values }, !stale)
  useEffect(() => {
    if (inViewer && result && !stale) useStarOverlay.setState({ active: { world, branch, id: star.id, star: result } })
    else if (error || stale) useStarOverlay.setState({ active: null })
  }, [inViewer, world, branch, star.id, result, error, stale])
  useEffect(() => () => useStarOverlay.setState({ active: null }), [world, branch, star.id, inViewer])
  function change(next: Draft | null) {
    const persistent = next && Object.values(next.values).every(v => v === undefined || Number.isFinite(v)) ? next : null
    writeWorkspaceDraft(storage, persistent)
    reportDraft(key, persistent && !readOnly ? 1 : 0)
    setDraft(next)
  }
  const save = useMutation({
    mutationFn: (preview: ResolvedStar) => api.saveStellarParameters(world, branch, { star_id: star.id, revision, values }, preview.orbits, preview.luminosity),
    onSuccess: updated => {
      change(null)
      invalidateSystem(client, world, branch, updated)
    },
  })
  function edit(next: StellarValues) {
    save.reset()
    const dirty = (Object.keys(units) as (keyof StellarValues)[]).some(field => next[field] !== initial[field])
    change(dirty ? { revision, values: next } : null)
  }
  function effect(name: keyof StellarValues) {
    const fixed = values.temperature !== undefined
    if (name === 'temperature') return t('effect_temperature')
    if (name === 'luminosity') return t(mode === 'luminosity' ? 'lightInverse' : 'lightManual')
    if (name === 'mass' && mode === 'both') return t('massManual')
    if (mode === 'both' && fixed) return t('fixedRadius')
    const context = mode === 'mass' && fixed ? 'massFixed' : mode
    return t(`effects.${context}.${name}`)
  }
  const field = (name: keyof StellarValues) => <ParameterSlider key={name} id={form + name} label={t(name)}
    unit={units[name]} help={t(`help_${name}`)} effect={effect(name)}
    scale={stellarControls[name]} value={values[name] ?? NaN}
    modified={values[name] !== initial[name]} change={value => edit({ ...values, [name]: value })} />
  const orbits = result?.orbits ?? []
  const orbit = orbits.find(o => o.id === catalog?.target_body_id) ?? (orbits.length === 1 ? orbits[0] : undefined)
  const body = orbit && system.bodies.find(item => item.id === orbit.id)
  const moved = orbits.filter(o => {
    const axis = system.orbits.find(input => input.body_id === o.id)?.semi_major_axis_au
    return axis && Math.abs(o.axis - axis) > axis * 1e-10
  })
  const collision = orbits.some(o => o.collision)
  const canSave = !collision && !!draft && !stale && !readOnly && !locked && !save.isPending && !!result
  // Native step is a spinner increment, not a restriction on the precision of authored inputs.
  return <form noValidate id={form} className="space-y-3" onSubmit={e => {
    e.preventDefault()
    if (canSave && result) save.mutate(result)
  }}>
    {!readOnly && <WorkspaceSaveButton host={saveHost} form={form} busy={save.isPending} enabled={canSave} />}
    {readOnly && <p className="text-xs leading-5 text-space-muted">{t('readonly')}</p>}
    <fieldset disabled={locked || save.isPending || stale} className="min-w-0 space-y-2">
      <div className="atlas-segmented grid-cols-3">
        {(['mass', 'luminosity', 'both'] as const).map(item => <button key={item} type="button" aria-pressed={item === mode}
          className="atlas-segment justify-center aria-pressed:bg-space-active aria-pressed:text-neon-cyan"
          disabled={!result && !error && mode !== item} onClick={() => edit(switchMode(values, item, result))}>{t(item === 'mass' ? 'forward' : item === 'luminosity' ? 'inverse' : 'both')}</button>)}
      </div>
      <p className="text-xs leading-5 text-space-muted">{t(mode === 'mass' ? 'viaMass' : mode === 'luminosity' ? 'viaLight' : 'viaBoth')}</p>
      <div className="space-y-1">
        {mode !== 'luminosity' && field('mass')}
        {mode !== 'mass' && field('luminosity')}
        {field('age_gyr')}
        {field('metallicity')}
      </div>
      {(mode === 'both' || values.temperature !== undefined) && <label className="flex items-center gap-2 text-[13px]">
        <input type="checkbox" checked={values.temperature !== undefined} disabled={!result && values.temperature === undefined} className="accent-neon-cyan"
          onChange={e => edit({ ...values, temperature: e.target.checked ? result?.temperature ?? initial.temperature : undefined })} />
        {t('override')}
      </label>}
      {values.temperature !== undefined && field('temperature')}
      <p className="hidden text-xs text-space-muted md:block">{t('adjust')}</p>
    </fieldset>
    {collision && <p role="alert" className="text-space-warning">{t('collision')}</p>}
    {moved.map(o => <p key={o.id} className="text-space-warning">{t('move', {
      name: system.bodies.find(b => b.id === o.id)?.name ?? o.id, axis: number(o.axis),
    })}</p>)}
    <div className="flex items-center justify-between">
      <strong className="text-neon-cyan">{t('preview')}</strong>
      <button type="button" className="atlas-tool-button px-2 text-xs" disabled={save.isPending || !draft}
        onClick={() => { change(null); save.reset(); void client.invalidateQueries({ queryKey: queryKey(world, branch) }) }}>{t('reset')}</button>
    </div>
    {save.isSuccess && <p role="status" className="text-neon-cyan">{t('saved')}</p>}
    {(stale || save.isError) && <p role="alert" className="text-space-warning">{t(stale || editFailure(save.error) === 'conflict' ? 'stale' : 'failed')}</p>}
    {!stale && (display ? <div aria-busy={!result} className="aria-busy:opacity-60">
      <StarResults result={display} values={values} />
    </div> :
      <div role="status" className={error ? 'text-space-warning' : 'text-space-muted'}>{t(error ?? 'loading')}
        {error === 'unavailable' && <button type="button" className="atlas-tool-button" onClick={retry}>{t('retry')}</button>}
      </div>)}
    {body && orbit && <p className="text-xs leading-5 text-space-muted">{t('orbit', {
      name: body.name ?? body.id, period: number(orbit.period), flux: number(orbit.flux),
    })}</p>}
    <p className="text-xs leading-5 text-space-muted">{t('scope')}</p>
  </form>
}

function StarResults({ result, values }: { result: ResolvedStar; values: StellarValues }) {
  const { t } = useTranslation('worlds', { keyPrefix: 'starEditor' })
  const hz = result.habitable_zone
  const deviates = !!values.mass && !!values.luminosity && (result.light_warning || result.temperature_warning)
  return <div data-stellar-result className="space-y-2">
    <dl className="grid grid-cols-2 gap-3 rounded-lg border border-space-border bg-space-panel p-3 tabular-nums">
      {(['mass', 'luminosity', 'temperature', 'radius', 'ms_lifetime_gyr'] as const).map(key =>
        <div key={key}><dt className="text-xs text-space-muted">{t(key)}</dt>
          <dd>{number(result[key])} <span className="text-xs text-space-muted">{outputUnits[key]}</span></dd></div>)}
      <div className="col-span-2 border-t border-space-border pt-2">
        <dt className="text-xs text-space-muted">{t('hz')}</dt>
        <dd className="text-emerald-300">{number(hz.runaway_greenhouse_au)} – {number(hz.max_greenhouse_au)} AU</dd>
      </div>
    </dl>
    {modeOf(values) === 'both' && <p className={deviates ? 'text-space-warning' : 'text-space-muted'}>
      {t('predicted', { light: number(result.predicted_luminosity), temp: number(result.predicted_temperature) })}</p>}
    {values.age_gyr > result.ms_lifetime_gyr && <p className="text-space-warning">{t('old')}</p>}
    {(result.temperature < 2600 || result.temperature > 7200) && <p className="text-space-warning">{t('extrapolate')}</p>}
  </div>
}
