import { editFailure } from '../projects/editFailure'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '../api/client'
import { busy, useBrowserBuild } from '../projects/browserBuildTask'
import { KM_PER_AU } from '../viewers/utils/scale'
import type { StellarSettings } from './model'
import { bodyName } from './orbit'
import { invalidateSystem, queryKey } from './queries'
import { moons, planets, removalGroup, type Addition, type Preset, type Proposal, type Removal } from './structure'
import { useStellarPreview } from './useStellarPreview'

type Props = {
  system: StellarSettings
  world: string
  branch: string | null
  focus?: string
  locked: boolean
  changed: boolean
  onSaved: (id: string, added: boolean) => void
}

const format = (n: number) => String(Number(n.toPrecision(6)))
const button = 'atlas-tool-button min-h-9 px-2.5 text-sm'

export default function StructureActions(props: Props) {
  const { system, focus, world } = props
  const { t } = useTranslation('worlds', { keyPrefix: 'structure' })
  const [action, setAction] = useState<'add' | 'remove' | null>(null)
  const building = useBrowserBuild(({ task }) => task?.job.world === world && busy(task))
  const id = focus ?? system.stars[0]?.id
  const orbit = system.orbits.find(o => o.body_id === id)
  const star = system.stars.some(s => s.id === id)
  const canAdd = star || (orbit && system.stars.some(s => s.id === orbit.parent_id) && system.bodies.some(b => b.id === id && b.planet_type))
  if (!id) return null
  return <>
    {props.changed && <span className="text-xs text-space-warning">{t('pending')}</span>}
    {canAdd && <button type="button" data-add-body className={button + ' text-neon-cyan'}
      onClick={() => setAction('add')}>＋ {t(star ? 'planet' : 'moon')}</button>}
    {orbit && !system.read_only && <button type="button" data-remove-body className={button + ' hover:text-orange-300'}
      onClick={() => setAction('remove')}>{t('remove')}</button>}
    {action && <StructureDialog {...props} locked={props.locked || building} target={id} moon={!star}
      remove={action === 'remove'} close={() => setAction(null)} />}
  </>
}

function StructureDialog({ system, target, moon, remove, locked, world, branch, onSaved, close }: Props & {
  target: string; moon: boolean; remove: boolean; close: () => void
}) {
  const { t } = useTranslation('worlds', { keyPrefix: 'structure' })
  const client = useQueryClient()
  const dialog = useRef<HTMLDialogElement>(null)
  const [original] = useState(system)
  const [id] = useState(() => (moon ? 'satellite_' : 'planet_') +
    Array.from(crypto.getRandomValues(new Uint8Array(8)), v => v.toString(16).padStart(2, '0')).join(''))
  const [preset, setPreset] = useState<Preset>(moon ? 'large' : 'rock')
  const [name, setName] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const entries = removalGroup(original, target)
  const blocked = entries.some(key => system.protected?.[key])
  const parent = original.orbits.find(o => o.body_id === target)?.parent_id
  const title = t(remove ? 'remove' : moon ? 'moon' : 'planet')
  const revision = original.revision
  const stale = revision !== system.revision
  const invalid = !name.trim() || [...system.bodies, ...system.stars].some(b => b.name?.trim().toLowerCase() === name.trim().toLowerCase())
  // Naming does not influence the physics. Keep the worker warm while the user types.
  const request: Addition = { structure: 'add', revision, values: { id, preset, parent: target, name: id } }
  const { result, error, retry } = useStellarPreview<Proposal>(original, request, !remove && !stale)
  const save = useMutation({
    mutationFn: async () => {
      if (remove) {
        const deletion: Removal = { structure: 'remove', revision, target, confirmed: entries }
        return api.saveStellarParameters(world, branch, deletion, [])
      }
      if (!result) throw new Error('Missing body proposal')
      const label = name.trim()
      const proposal = { ...result, body: { ...result.body, name: label }, planet: { ...result.planet, name: label } }
      return api.saveStellarParameters(world, branch, { ...request, values: { ...request.values, name: label } }, [], undefined, proposal)
    },
    onSuccess: updated => {
      invalidateSystem(client, world, branch, updated)
      close()
      onSaved(remove ? parent! : id, !remove)
    },
    onError: () => { void client.invalidateQueries({ queryKey: queryKey(world, branch) }) },
  })
  useEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])
  const enabled = !locked && !stale && !system.read_only && !save.isPending &&
    (remove ? !blocked && !!parent && (entries.length === 1 || confirmed) : !!result && !invalid)
  return <dialog ref={dialog} aria-label={title} data-structure-dialog onCancel={event => {
    event.preventDefault()
    if (!save.isPending) close()
  }} onKeyDown={e => e.stopPropagation()}
    className="m-auto max-h-[92dvh] w-[min(94vw,30rem)] overflow-auto rounded-xl border border-space-border bg-space-panel p-5 text-sm text-gray-100 shadow-2xl backdrop:bg-black/60">
    <form className="space-y-4" onSubmit={e => { e.preventDefault(); if (enabled) save.mutate() }}>
      <div>
        <h2 className="text-lg font-semibold">{title}</h2>
        <p className="mt-1 text-space-muted">{remove ? t('list') : t('parent', { name: bodyName(original, target) })}</p>
      </div>
      {remove ? <>
        <ul className="divide-y divide-space-border rounded-lg border border-space-border px-3">
          {entries.map(key => <li key={key} className="flex flex-wrap justify-between gap-1 py-2">
            <span className="break-all">{bodyName(original, key)}</span>
            {system.protected?.[key] && <span className="text-orange-300">{t('protection.' + system.protected[key])}</span>}
          </li>)}
        </ul>
        {blocked ? <p role="alert" className="text-orange-300">{t('blocked')}</p> : <>
          <p>{t('irreversible')}</p>
          {entries.length > 1 && <label className="flex items-center gap-2">
            <input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />
            {t('cascade', { count: entries.length - 1 })}</label>}
        </>}
      </> : <>
        <label className="block">{t('name')}
          <input className="atlas-field mt-1 w-full" maxLength={64} placeholder={t('placeholder')} value={name}
            disabled={save.isPending} onChange={e => { setName(e.target.value); save.reset() }} /></label>
        {invalid && name.trim() && <p role="alert" className="text-orange-300">{t('duplicate')}</p>}
        <div className="flex flex-wrap gap-2">
          {(moon ? moons : planets).map(key => <button type="button" key={key} data-preset={key} disabled={save.isPending}
            className={button + ' aria-pressed:bg-space-active aria-pressed:text-neon-cyan'}
            aria-pressed={preset === key} onClick={() => { setPreset(key); save.reset() }}>{t('preset.' + key)}</button>)}
        </div>
        {result ? <div className="space-y-2" data-proposal>
          <dl className="grid grid-cols-2 gap-3 rounded-lg border border-space-border bg-space-surface p-3 tabular-nums">
            {Object.entries({ mass: result.planet.mass + ' M⊕', radius: result.planet.radius + ' R⊕',
              axis: moon ? format(result.orbit.semi_major_axis_au * KM_PER_AU) + ' km' : format(result.orbit.semi_major_axis_au) + ' AU',
              period: format(result.period) + ' d' }).map(([k, v]) =>
              <div key={k}><dt className="text-xs text-space-muted">{t(k)}</dt><dd>{v}</dd></div>)}
          </dl>
          {result.tight && <p className="text-orange-300">{t('tight')}</p>}
          <p className="text-xs leading-5 text-space-muted">{t(moon ? 'moonHint' : 'planetHint')}</p>
        </div> : <p role="status" className={error ? 'text-orange-300' : 'text-space-muted'}>
          {error === 'unavailable' ? <button type="button" onClick={retry}>{t('retry')}</button> : t(error ? 'invalid' : 'loading')}</p>}
        <p className="leading-5">{t('scope')}</p>
      </>}
      {(stale || locked || system.read_only || save.isError) && <p role="status" className="text-orange-300">
        {t(stale || editFailure(save.error) === 'conflict' ? 'stale' : locked ? 'locked' : system.read_only ? 'readonly' : 'failed')}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" className={button} disabled={save.isPending} onClick={close}>{t('cancel')}</button>
        {!system.read_only && !(remove && blocked) && <button type="submit" disabled={!enabled} data-apply-structure
          className={'min-h-9 rounded-md px-4 font-semibold text-space-bg disabled:opacity-40 ' + (remove ? 'bg-orange-300' : 'bg-neon-cyan')}>
          {t(save.isPending ? 'saving' : remove ? 'confirmRemove' : 'create')}</button>}
      </div>
    </form>
  </dialog>
}
