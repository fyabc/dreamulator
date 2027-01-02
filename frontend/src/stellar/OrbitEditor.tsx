import { editFailure } from '../projects/editFailure'
import { useEffect, useId, useState } from 'react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../api/client'
import { ParameterSlider } from '../components/world/ParameterSlider'
import { magnitudeStep, type ParameterScale } from '../components/world/parameterScale'
import { WorkspaceSaveButton } from '../components/world/WorldWorkspacePane'
import { readWorkspaceDraft, writeWorkspaceDraft } from '../utils/workspaceDraftStorage'
import { KM_PER_AU } from '../viewers/utils/scale'
import type { Props } from './StellarEditor'
import { queryKey, invalidateSystem } from './queries'
import type { StellarSettings } from './model'
import { angles, bodyName, orbitValues, switchBasis, type Basis, type OrbitInput, type OrbitResult, type OrbitField, type OrbitValues } from './orbit'
import { useOrbitOverlay, useStellarPreview } from './useStellarPreview'

type Draft = { revision: string; values: OrbitValues }
const number = (value: number) => String(Number(value.toPrecision(7)))
const positive = (low: number, high: number): ParameterScale => ({ range: [low, high], log: true, step: magnitudeStep, min: 0 })
const bases: Basis[] = ['axis', 'period', 'flux', 'apsides']

function control(name: OrbitField, moon: boolean): [string, ParameterScale] {
  if (name === 'eccentricity') return ['', { range: [0, 0.95], step: 0.001, min: 0, max: 0.9999999999999999 }]
  if (name === 'period') return ['d', moon ? positive(0.1, 100) : positive(1, 10000)]
  if (name === 'flux') return ['S⊕', positive(0.01, 100)]
  if (name === 'axis' || name === 'near' || name === 'far') return ['AU', moon ? positive(0.0001, 0.1) : positive(0.01, 50)]
  const max = name === 'inclination_deg' ? 180 : 360
  return ['°', { range: [0, max], step: 0.1, min: 0, max }]
}

export default function OrbitEditor(props: Props) {
  return <OrbitTarget {...props} render={(system, input) =>
    <OrbitForm {...props} key={input.body_id} input={input} system={system} />} />
}

export function OrbitTarget(props: Props & {
  physical?: boolean
  render: (system: StellarSettings, input: OrbitInput) => React.ReactNode
}) {
  const { world, branch, focus, select, inViewer } = props
  const { t } = useTranslation('worlds', { keyPrefix: 'orbitEditor' })
  const query = useQuery({ queryKey: queryKey(world, branch), queryFn: () => api.getStellarParameters(world, branch), retry: false })
  const system = query.data
  const orbit = system?.orbits?.find(o => o.body_id === focus) ?? (props.physical && focus ? undefined : system?.orbits?.[0])
  if (!system || !orbit) return <p role="status" className="text-sm text-space-muted">{t(query.isPending ? 'loading' : 'missing')}</p>
  const groups = [...new Set(system.orbits.map(o => o.parent_id))]
  return <div className="space-y-3 text-sm" data-orbit-editor={props.physical ? undefined : ''} data-body-editor={props.physical ? '' : undefined}>
    <div className="flex gap-2">
      <select aria-label={t('object')} className="atlas-field min-w-0 flex-1" value={orbit.body_id} onChange={e => select(e.target.value)}>
        {groups.map(id => <optgroup key={id} label={bodyName(system, id)}>
          {system.orbits.filter(o => o.parent_id === id).map(o => <option key={o.body_id} value={o.body_id}>{bodyName(system, o.body_id)}</option>)}
        </optgroup>)}
      </select>
      {!inViewer && <Link className="atlas-tool-button px-2 text-neon-cyan"
        to={'/worlds/' + encodeURIComponent(world) + '/viewer3d?' + new URLSearchParams({ focus: orbit.body_id, [props.physical ? 'editBody' : 'editOrbit']: orbit.body_id, ...(branch ? { branch } : {}) })}>
        {t('view')}</Link>}
    </div>
    {props.render(system, orbit)}
  </div>
}

function OrbitForm({ system, input, world, branch, scopeKey, inViewer, saveHost, locked, reportDraft }: Props & { system: StellarSettings; input: OrbitInput }) {
  const { t } = useTranslation('worlds', { keyPrefix: 'orbitEditor' })
  const id = input.body_id
  const form = useId()
  const key = 'orbit:' + id
  const storage = 'dreamulator-orbit-v1:' + scopeKey + ':' + id
  const [draft, setDraft] = useState(() => readWorkspaceDraft<Draft>(storage))
  const initial = orbitValues(input)
  const { revision, read_only: readonly } = system
  const values = draft?.values ?? initial
  const stale = !!draft && draft.revision !== revision
  const moon = !system.stars.some(s => s.id === input.parent_id)
  const request = { body_id: id, values, revision }
  const { result, display, error, retry } = useStellarPreview<OrbitResult>(system, request, !stale)
  useEffect(() => {
    if (inViewer && result && !stale) useOrbitOverlay.setState({ active: { world, branch, id, orbit: result } })
    else if (stale || error) useOrbitOverlay.setState({ active: null })
  }, [world, branch, inViewer, id, result, error, stale])
  useEffect(() => () => useOrbitOverlay.setState({ active: null }), [inViewer, world, branch, id])
  const client = useQueryClient()
  function edit(next: OrbitValues | null) {
    const dirty = next && (Object.keys({ ...initial, ...next }) as (keyof OrbitValues)[]).some(k => initial[k] !== next[k])
    const change = dirty ? { values: next, revision } : null
    setDraft(change)
    if (!next || !Object.values(next).some(v => typeof v === 'number' && !Number.isFinite(v))) {
      writeWorkspaceDraft(storage, change)
      reportDraft(key, change && !readonly ? 1 : 0)
    }
  }
  const save = useMutation({
    mutationFn: (preview: OrbitResult) => api.saveStellarParameters(world, branch, request, [preview]),
    onSuccess: updated => {
      edit(null)
      invalidateSystem(client, world, branch, updated)
    },
  })
  const enabled = !!draft && !stale && !readonly && !locked && !save.isPending && !!result && !result.collision
  const field = (name: OrbitField) => {
    const [unit, scale] = control(name, moon)
    return <ParameterSlider key={name} id={form + name} label={t(name)} unit={unit} scale={scale}
      help={t(`help.${name}`)} value={values[name] ?? NaN} modified={initial[name] !== values[name]}
      change={value => { save.reset(); edit({ ...values, [name]: value }) }} />
  }
  return <form noValidate id={form} className="space-y-2" onSubmit={e => {
    e.preventDefault()
    if (enabled && result) save.mutate(result)
  }}>
    {!readonly && <WorkspaceSaveButton host={saveHost} form={form} busy={save.isPending} enabled={enabled} />}
    <p className="text-xs leading-5 text-space-muted">{t('parent', { name: bodyName(system, input.parent_id), epoch: system.epoch ?? t('zero') })}
      {input.epoch_year ? ' · ' + t('epoch', { year: input.epoch_year }) : ''}</p>
    {readonly && <p className="text-xs text-space-muted">{t('readonly')}</p>}
    <fieldset className="min-w-0 space-y-1" disabled={locked || stale || save.isPending}>
      <div className={'atlas-segmented ' + (moon ? 'grid-cols-3' : 'grid-cols-4')}>
        {bases.filter(b => b !== 'flux' || !moon).map(b => <button type="button" key={b} data-basis={b}
          aria-pressed={values.basis === b} disabled={!result}
          className="atlas-segment justify-center aria-pressed:bg-space-active aria-pressed:text-neon-cyan"
          onClick={() => {
            if (!result || values.basis === b) return
            save.reset()
            edit(switchBasis(b, result))
          }}>{t('basis.' + b)}</button>)}
      </div>
      <p className="py-1 text-xs leading-5 text-space-muted">{t('mode.' + values.basis)}</p>
      {values.basis === 'apsides' ? <>{field('near')}{field('far')}</> : <>{field(values.basis)}{field('eccentricity')}</>}
      {angles.map(field)}
    </fieldset>
    <div className="flex items-center justify-between">
      <strong className="text-neon-cyan">{t('preview')}</strong>
      <button type="button" className="atlas-tool-button px-2 text-xs" disabled={save.isPending || !draft}
        onClick={() => { edit(null); save.reset(); void client.invalidateQueries({ queryKey: queryKey(world, branch) }) }}>{t('reset')}</button>
    </div>
    {save.isSuccess && <p role="status" className="text-neon-cyan">{t('saved')}</p>}
    {(stale || save.isError) && <p role="alert" className="text-space-warning">{t(stale || editFailure(save.error) === 'conflict' ? 'stale' : 'failed')}</p>}
    {!stale && (display ? <div data-orbit-result aria-busy={!result} className="space-y-2 aria-busy:opacity-60">
      {display.collision && <p role="alert" className="text-space-warning">{t('collision')}</p>}
      {display.overlaps.length > 0 && <p className="text-space-warning">{t('overlap', { names: display.overlaps.map(o => bodyName(system, o)).join(', ') })}</p>}
      {(['tidal', 'outside', 'incomplete'] as const).map(k => display[k] && <p key={k} className="text-space-warning">{t(k)}</p>)}
      <dl className="grid grid-cols-2 gap-2 rounded-lg border border-space-border bg-space-panel p-3 tabular-nums">
        {(['axis', 'period', 'near', 'far', 'eccentricity', 'flux', 'year'] as const).map(k => {
          const value = k === 'eccentricity' ? display.elements.eccentricity : display[k]
          const length = k === 'axis' || k === 'near' || k === 'far'
          const unit = length ? moon ? 'km' : 'AU' : k === 'flux' ? 'S⊕' : k === 'eccentricity' ? '' : 'd'
          return value == null ? null : <div key={k}><dt className="text-xs text-space-muted">{t(moon && k === 'period' ? 'month' : k)}</dt>
            <dd data-value={k}>{number(value * (length && moon ? KM_PER_AU : 1))} <span className="text-xs text-space-muted">{unit}</span></dd></div>
        })}
      </dl>
      <p className="text-xs leading-5 text-space-muted">{t('scope')}</p>
    </div> : <p role="status" className={error ? 'text-space-warning' : 'text-space-muted'}>{t(error ?? 'loading')}
      {error === 'unavailable' && <button type="button" className="atlas-tool-button" onClick={retry}>{t('retry')}</button>}</p>)}
  </form>
}
