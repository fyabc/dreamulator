import { useEffect, useId, useRef, useState } from 'react'
import { useWriteProtection } from './useWriteProtection'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { editFailure } from '../../projects/editFailure'
import { api } from '../../api/client'
import { isWorldBranchName, worldBranchesKey } from '../../api/worldBranches'
import { writeWorkspaceDraft } from '../../utils/workspaceDraftStorage'
import HoverHelp from '../HoverHelp'
import { ParameterDifferences } from './ParameterDifferences'
import type { WorkspaceDraft } from './worldParameterWorkspace'

import { layers } from '../../projects/branchFiles'

const field = 'atlas-workspace-control w-full rounded border border-space-border bg-space-bg px-2 text-slate-100'
const button = 'atlas-tool-button atlas-lab-button'

export function WorldBranchDialog({ world, parent, planet, drafts, onDraftSaved, onClose, onCreated, activeTrials }: {
  world: string
  parent: string | null
  planet: string | null
  drafts: readonly WorkspaceDraft[]
  onDraftSaved?: (draft: WorkspaceDraft) => void
  onClose: () => void
  onCreated: (name: string) => void
  activeTrials: boolean
}) {
  const { t } = useTranslation()
  const protection = useWriteProtection(world, parent, 'branch')
  const queryClient = useQueryClient()
  const dialog = useRef<HTMLDialogElement>(null)
  const nameInput = useRef<HTMLInputElement>(null)
  const title = useId()
  const [name, setName] = useState('')
  const [layer, setLayer] = useState('climate')
  const [includeDraft, setIncludeDraft] = useState(drafts.length > 0)
  const include = includeDraft && drafts.length > 0
  const validDrafts = drafts.every(draft => draft.valid && draft.changes.every(change => change.after !== null))
  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    nameInput.current?.focus()
    return () => element?.close()
  }, [])

  const create = useMutation({
    mutationFn: async () => {
      if (!include) return api.createBranch(world, name.trim(), layer, parent)
      if (!validDrafts) throw new Error('invalid_draft')
      const worldDraft = drafts.find(draft => draft.kind === 'world')
      const climateDraft = drafts.find(draft => draft.kind === 'climate')
      const selected = worldDraft?.planet ?? climateDraft?.planet ?? planet
      if (drafts.some(draft => draft.planet && draft.planet !== selected)) throw new Error('invalid_draft')
      const gridDraft = drafts.find(draft => draft.kind === 'grid')
      const values = (draft?: WorkspaceDraft) => Object.fromEntries(draft?.changes.map(change => [change.key, change.after!]) ?? [])
      const created = await api.saveParameterLabBranch(world, selected, parent, name.trim(), values(worldDraft),
        { world: worldDraft?.revision, climate: climateDraft?.revision }, {
          climate: climateDraft ? values(climateDraft) : undefined,
          grid: gridDraft ? { num_cells: gridDraft.changes[0].after!, revision: gridDraft.revision,
            truth_face_pixels: values(gridDraft).truth_face_pixels } : undefined,
        })
      return { name: created.branch ?? name.trim() }
    },
    onSuccess: ({ name }) => {
      void queryClient.invalidateQueries({ queryKey: ['browser-projects'] })
      void queryClient.invalidateQueries({ queryKey: worldBranchesKey(world) })
      void queryClient.invalidateQueries({ queryKey: ['world', world] })
      if (include) for (const draft of drafts) {
        writeWorkspaceDraft(draft.storageKey, null)
        onDraftSaved?.(draft)
      }
      dialog.current?.close()
      onCreated(name)
      onClose()
    },
  })
  const message = create.error?.message
  const failure = editFailure(create.error)
  const error = message === 'branch_exists' ? t('context.branchExists')
    : failure === 'busy' ? t('context.branchBusy')
      : failure === 'conflict' ? t('context.branchConflict')
        : message === 'invalid_draft' ? t('context.invalidDraft')
          : failure === 'readonly' ? t('worlds:localBranch.protected')
            : message ? t('context.branchCreateFailed') : null
  const validName = isWorldBranchName(name.trim())

  return <dialog ref={dialog} aria-labelledby={title} onCancel={event => {
    event.preventDefault()
    if (!create.isPending) {
      dialog.current?.close()
      onClose()
    }
  }} className="m-auto w-[calc(100%-2rem)] max-w-sm rounded-lg border border-space-border bg-space-panel p-4 text-slate-100 shadow-xl backdrop:bg-black/60">
    <h2 id={title} className="text-sm font-semibold">{t('context.saveAsBranch')}</h2>
    <form className="mt-3 space-y-3 text-xs" onSubmit={event => {
      event.preventDefault()
      if (!protection && validName && !create.isPending && (!include || validDrafts)) create.mutate()
    }}>
      <p className="text-slate-300">{t('context.branchParent', { branch: parent ?? t('context.base') })}</p>
      {protection && <p role="status" className="text-amber-200">{protection}</p>}
      {activeTrials && <div className="flex items-center justify-between gap-1 text-amber-200">
        <span title={t('context.activeTrialsHelp')}>{t('context.activeTrials')}</span>
        <HoverHelp label={t('context.activeTrialsHelpLabel')} align="right">{t('context.activeTrialsHelp')}</HoverHelp>
      </div>}
      <label className="grid gap-1">
        {t('context.branchName')}
        <input ref={nameInput} className={field} maxLength={64} autoComplete="off" required
          disabled={create.isPending} value={name} onChange={event => setName(event.target.value)} />
        {name && !validName && <span className="text-amber-200">{t('context.branchNameHelp')}</span>}
      </label>
      {drafts.length > 0 && <div className="space-y-2">
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={includeDraft} disabled={create.isPending}
            onChange={event => setIncludeDraft(event.target.checked)} />
          {t('context.includeParameterDrafts')}
        </label>
        {planet && drafts.some(draft => draft.planet) && <p className="break-words text-slate-300">
          {t('worlds:parameters.branchPlanet', { planet })}
        </p>}
        <div className="max-h-[35vh] space-y-2 overflow-auto">
          {(['astronomy', 'terrain', 'climate'] as const).map(section => {
            const changes = drafts.flatMap(draft => draft.changes.map(change => draft.kind === 'climate'
              ? { ...change, key: 'forcing:' + change.key, label: t('worlds:parameters.forcing') + ' · ' + change.label } : change).filter(change =>
              (change.section ?? (draft.kind === 'grid' ? 'terrain' : 'astronomy')) === section))
            return changes.length > 0 && <section key={section} className="space-y-1">
              <p className="text-slate-300">{t(`worlds:parameters.editorSection.${section}`)}</p>
              <ParameterDifferences changes={changes} />
            </section>
          })}
        </div>
      </div>}
      {include ? <p className="text-slate-300">{t(validDrafts ? 'context.branchLayerFromDraft' : 'context.invalidDraft')}</p>
        : <label className="grid gap-1">
          {t('context.branchLayer')}
          <select className={field} disabled={create.isPending} value={layer} onChange={event => setLayer(event.target.value)}>
            {layers.map(item => <option key={item} value={item}>{t(`worlds:layer.${item}`)}</option>)}
          </select>
        </label>}
      {error && <p className="text-red-200" role="alert">{error}</p>}
      <div className="flex justify-end gap-1.5">
        <button type="button" className={button} disabled={create.isPending} onClick={() => {
          dialog.current?.close()
          onClose()
        }}>{t('action.cancel')}</button>
        <button type="submit" className={`${button} text-neon-cyan`} disabled={!!protection || !validName || create.isPending || (include && !validDrafts)}>
          {create.isPending ? t('context.branchCreating') : t('action.create')}
        </button>
      </div>
    </form>
  </dialog>
}
