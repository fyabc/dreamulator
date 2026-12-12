import { useEffect, useId, useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { api, ApiError } from '../../api/client'
import { isWorldBranchName, worldBranchesKey } from '../../api/worldBranches'
import { tutorialMilestone } from '../../tutorial/tutorialProgress'
import { readWorkspaceDraft, writeWorkspaceDraft } from '../../utils/workspaceDraftStorage'
import HoverHelp from '../HoverHelp'

const layers = ['physics', 'chemistry', 'astronomy', 'geological', 'climate', 'ecology', 'civilization']
const field = 'atlas-workspace-control w-full rounded border border-space-border bg-space-bg px-2 text-slate-100'
const button = 'atlas-tool-button atlas-lab-button'

export function WorldBranchDialog({ world, parent, planet, draftKey, onDraftSaved, onClose, onCreated, activeTrials }: {
  world: string
  parent: string | null
  planet: string | null
  draftKey?: string
  onDraftSaved?: () => void
  onClose: () => void
  onCreated: (name: string) => void
  activeTrials: boolean
}) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const dialog = useRef<HTMLDialogElement>(null)
  const nameInput = useRef<HTMLInputElement>(null)
  const title = useId()
  const [name, setName] = useState('')
  const [layer, setLayer] = useState('climate')
  const [draft] = useState(() => draftKey &&
    readWorkspaceDraft<{ values: Record<string, number | null>; revision: string | null }>(draftKey))
  const [includeDraft, setIncludeDraft] = useState(false)
  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    nameInput.current?.focus()
    return () => element?.close()
  }, [])

  const create = useMutation({
    mutationFn: async () => {
      if (!includeDraft || !planet || !draft) return api.createBranch(world, name.trim(), layer, parent)
      const values: Record<string, number> = {}
      for (const [key, value] of Object.entries(draft.values)) {
        if (value === null || !Number.isFinite(value)) throw new Error('invalid_draft')
        values[key] = value
      }
      const created = await api.saveParameterLabBranch(world, planet, parent, name.trim(), values,
        { world: draft.revision ?? undefined })
      return { name: created.branch ?? name.trim() }
    },
    onSuccess: ({ name }) => {
      void queryClient.invalidateQueries({ queryKey: worldBranchesKey(world) })
      void queryClient.invalidateQueries({ queryKey: ['world', world] })
      if (includeDraft && planet && draftKey) {
        writeWorkspaceDraft(draftKey, null)
        onDraftSaved?.()
      }
      if (planet) tutorialMilestone({ type: 'forked', world, planet, base: parent, branch: name })
      dialog.current?.close()
      onCreated(name)
      onClose()
    },
  })
  const message = create.error?.message
  const error = message === 'branch_exists' ? t('context.branchExists')
    : message === 'branch_busy' ? t('context.branchBusy')
      : message === 'invalid_draft' ? t('context.invalidDraft')
        : create.error instanceof ApiError && create.error.status === 409 ? t('context.branchConflict')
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
      if (validName && !create.isPending) create.mutate()
    }}>
      <p className="text-slate-300">{t('context.branchParent', { branch: parent ?? t('context.base') })}</p>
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
      {draft && Object.keys(draft.values).length > 0 && <label className="flex items-center gap-2">
        <input type="checkbox" checked={includeDraft} disabled={create.isPending}
          onChange={event => setIncludeDraft(event.target.checked)} />
        {t('context.includeAstronomyDraft')}
      </label>}
      {includeDraft ? <p className="text-slate-300">{t('context.branchLayerFromDraft')}</p>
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
        <button type="submit" className={`${button} text-neon-cyan`} disabled={!validName || create.isPending}>
          {create.isPending ? t('context.branchCreating') : t('action.create')}
        </button>
      </div>
    </form>
  </dialog>
}
