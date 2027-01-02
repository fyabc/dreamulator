import { editFailure } from '../projects/editFailure'
import { useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '../api/client'
import { ParameterSlider } from '../components/world/ParameterSlider'
import { magnitudeStep } from '../components/world/parameterScale'
import { WorkspaceSaveButton } from '../components/world/WorldWorkspacePane'
import { readWorkspaceDraft, writeWorkspaceDraft } from '../utils/workspaceDraftStorage'
import { EARTH_RADIUS_KM, KM_PER_AU } from '../viewers/utils/scale'
import type { Props } from './StellarEditor'
import { OrbitTarget } from './OrbitEditor'
import { queryKey, invalidateSystem } from './queries'
import type { StellarSettings } from './model'
import { bodyName, planetTypes, type BodyResult, type BodyValues } from './orbit'
import { useBodyOverlay, useStellarPreview } from './useStellarPreview'

type Draft = { revision: string; values: BodyValues }
const units = { radius_km: 'km', gravity: 'm/s²', density: 'g/cm³', escape: 'km/s' }
const number = (value: number) => String(Number(value.toPrecision(6)))

export default function BodyEditor(props: Props) {
  const { t } = useTranslation('worlds', { keyPrefix: 'bodyEditor' })
  return <OrbitTarget {...props} physical render={(system, orbit) => {
    const body = system.bodies.find(b => b.id === orbit.body_id)
    if (!body?.planet_type || !body.mass_earth || !body.radius_km) return <p role="status">{t('missing')}</p>
    const initial = { planet_type: body.planet_type, mass: body.mass_earth, radius: body.radius_earth ?? body.radius_km / EARTH_RADIUS_KM }
    return <BodyForm {...props} key={body.id} id={body.id} system={system} initial={initial} />
  }} />
}

function BodyForm({ system, id, initial, world, branch, scopeKey, inViewer, saveHost, locked, reportDraft }: Props & {
  system: StellarSettings; id: string; initial: BodyValues
}) {
  const { t } = useTranslation('worlds', { keyPrefix: 'bodyEditor' })
  const { t: orbit } = useTranslation('worlds', { keyPrefix: 'orbitEditor' })
  const form = useId()
  const storage = 'dreamulator-body-v1:' + scopeKey + ':' + id
  const [draft, setDraft] = useState(() => readWorkspaceDraft<Draft>(storage))
  const { revision, read_only: readonly } = system
  const values = draft?.values ?? initial
  const stale = !!draft && draft.revision !== revision
  const request = { physical_id: id, values, revision }
  const { result, display, error, retry } = useStellarPreview<BodyResult>(system, request, !stale)
  useEffect(() => {
    if (inViewer && result && !stale) useBodyOverlay.setState({ active: { world, branch, id, body: result } })
    else if (stale || error) useBodyOverlay.setState({ active: null })
  }, [world, branch, inViewer, id, result, error, stale])
  useEffect(() => () => useBodyOverlay.setState({ active: null }), [inViewer, world, branch, id])
  const client = useQueryClient()
  function edit(next: BodyValues | null) {
    const dirty = next && (Object.keys(initial) as (keyof BodyValues)[]).some(k => initial[k] !== next[k])
    const change = dirty ? { values: next, revision } : null
    setDraft(change)
    if (!next || [next.mass, next.radius].every(Number.isFinite)) {
      writeWorkspaceDraft(storage, change)
      reportDraft('body:' + id, change && !readonly ? 1 : 0)
    }
  }
  const save = useMutation({
    mutationFn: (preview: BodyResult) => api.saveStellarParameters(world, branch, request, preview.orbits),
    onSuccess: updated => {
      edit(null)
      invalidateSystem(client, world, branch, updated)
    },
  })
  const enabled = !!draft && !stale && !readonly && !locked && !save.isPending && !!result && !result.orbits.some(o => o.collision)
  return <form noValidate id={form} className="space-y-3" onSubmit={e => {
    e.preventDefault()
    if (enabled && result) save.mutate(result)
  }}>
    {!readonly && <WorkspaceSaveButton host={saveHost} form={form} busy={save.isPending} enabled={enabled} />}
    {readonly && <p className="text-xs text-space-muted">{orbit('readonly')}</p>}
    <fieldset className="min-w-0 space-y-1" disabled={locked || stale || save.isPending}>
      <label className="flex items-center justify-between gap-2">{t('type')}
        <select className="atlas-field w-40" value={values.planet_type} onChange={e => {
          save.reset()
          edit({ ...values, planet_type: e.target.value as BodyValues['planet_type'] })
        }}>
          {planetTypes.map(kind => <option key={kind} value={kind}>{t('types.' + kind)}</option>)}
        </select>
      </label>
      <p className="text-xs leading-5 text-space-muted">{t('typeHelp')}</p>
      {(['mass', 'radius'] as const).map(k => <ParameterSlider key={k} id={form + k} label={t(k)}
        help={t('help.' + k)} unit={k === 'mass' ? 'M⊕' : 'R⊕'} value={values[k]} modified={values[k] !== initial[k]}
        scale={{ range: k === 'mass' ? [0.0001, 3000] : [0.05, 20], log: true, step: magnitudeStep, min: 0 }}
        change={value => { save.reset(); edit({ ...values, [k]: value }) }} />)}
    </fieldset>
    <div className="flex items-center justify-between">
      <strong className="text-neon-cyan">{t('preview')}</strong>
      <button type="button" className="atlas-tool-button px-2 text-xs" disabled={save.isPending || !draft}
        onClick={() => { edit(null); save.reset(); void client.invalidateQueries({ queryKey: queryKey(world, branch) }) }}>{t('reset')}</button>
    </div>
    {save.isSuccess && <p role="status" className="text-neon-cyan">{t('saved')}</p>}
    {(stale || save.isError) && <p role="alert" className="text-space-warning">{stale || editFailure(save.error) === 'conflict' ? t('stale') : orbit('failed')}</p>}
    {!stale && (display ? <div data-body-result aria-busy={!result} className="space-y-3 aria-busy:opacity-60">
      <dl className="grid grid-cols-2 gap-3 rounded-lg border border-space-border bg-space-panel p-3 tabular-nums">
        {(Object.keys(units) as (keyof typeof units)[]).map(k => <div key={k}>
          <dt className="text-xs text-space-muted">{t(k)}</dt>
          <dd data-quantity={k}>{number(display[k])} {units[k]}</dd>
        </div>)}
      </dl>
      <div>
        <h4 className="mb-1 font-semibold">{t('orbits')}</h4>
        {display.orbits.map(o => {
          const fixed = o.elements.orbit_constraint?.basis === 'period'
          return <div key={o.id} className="border-t border-space-border py-1.5">
            <div className="flex flex-wrap justify-between gap-x-2">
              <span>{bodyName(system, o.id)}</span>
              <span className="tabular-nums">{fixed ? t('axis', { value: number(o.axis * KM_PER_AU) }) : number(o.period) + ' d'}</span>
            </div>
            {o.collision && <p role="alert" className="text-space-warning">{orbit('collision')}</p>}
            {(['outside', 'tidal', 'incomplete'] as const).map(k => o[k] && <p className="text-space-warning" key={k}>{orbit(k)}</p>)}
            {o.overlaps.length > 0 && <p className="text-space-warning">{orbit('overlap', { names: o.overlaps.map(key => bodyName(system, key)).join(', ') })}</p>}
          </div>
        })}
      </div>
      <p className="text-xs leading-5 text-space-muted">{t('scope')}</p>
    </div> : <p role="status" className={error ? 'text-space-warning' : 'text-space-muted'}>
      {error === 'unavailable' ? <>{orbit('unavailable')} <button type="button" className="atlas-tool-button" onClick={retry}>{orbit('retry')}</button></>
        : t(error ?? 'loading')}</p>)}
  </form>
}
