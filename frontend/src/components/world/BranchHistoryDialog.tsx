import { useEffect, useId, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { api } from '../../api/client'
import { isStaticMode } from '../../api/mode'
import type { HistoryChange, HistoryEntry, WorldBranch } from '../../api/worldBranches'
import { isCreationWorldId } from '../../projects/worldCreation'
import { worldOverviewPath } from '../../projects/projectStore'

type Props = { world: string; branches: WorldBranch[]; close: () => void }
type Panel = { action: 'restore' | 'remove'; item: HistoryEntry } | { action: 'reclaim' }

const field = 'atlas-field min-w-0 flex-1 rounded-lg bg-space-bg px-3 py-2'
const button = 'atlas-tool-button text-xs'
const danger = 'rounded-lg px-3 py-2 text-xs font-medium text-red-300 hover:bg-red-400/10'
const queryKey = (world: string) => ['branch-history', world] as const

function bytes(value: number) {
  const exp = Math.min(3, Math.floor(Math.log(Math.max(1, value)) / Math.log(1024)))
  return `${+(value / 1024 ** exp).toFixed(2)} ${['B', 'KiB', 'MiB', 'GiB'][exp]}`
}

export default function BranchHistoryDialog({ world, branches, close }: Props) {
  const { t, i18n } = useTranslation('worlds')
  const dialog = useRef<HTMLDialogElement>(null)
  const title = useId()
  const client = useQueryClient()
  const [branch, setBranch] = useState('')
  const [panel, setPanel] = useState<Panel>()
  const [target, setTarget] = useState('')
  const [restored, setRestored] = useState('')
  const history = useQuery({
    queryKey: queryKey(world), queryFn: () => api.branchHistory(world),
    retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false,
  })
  const { data } = history
  const save = useMutation({
    mutationFn: (change: HistoryChange) => api.changeHistory(world, data!.revision, change),
    onSuccess: (report, change) => {
      client.setQueryData(queryKey(world), report)
      void client.invalidateQueries({ queryKey: ['browser-projects'] })
      if (change.action === 'restore') {
        void client.invalidateQueries({ queryKey: ['worlds'] })
        if (panel?.action === 'restore') {
          const name = panel.item.chain[panel.item.chain.length - 1]
          setRestored(worldOverviewPath(change.target) + (name ? '?' + new URLSearchParams({ branch: name }) : ''))
        }
      }
      setPanel(undefined)
    },
    onError: () => {
      setPanel(undefined)
      void history.refetch()
    },
  })
  const busy = save.isPending || history.isFetching
  const base = t('label.baseWorld')
  const label = (item: HistoryEntry) => item.chain[item.chain.length - 1] ?? base
  const date = (item: HistoryEntry) => new Date(item.created).toLocaleString(i18n.language, { hour12: false })
  const select = (next?: Panel) => {
    setTarget('')
    setRestored('')
    save.reset()
    setPanel(next)
  }
  useEffect(() => {
    const node = dialog.current!
    node.showModal()
    return () => node.close()
  }, [])
  const confirm = (current: Panel) => {
    const restoring = current.action === 'restore'
    const blocked = restoring && (!isCreationWorldId(target) || current.item.bytes > data!.available)
    const shared = current.action === 'remove'
      ? data!.items.filter(other => current.item.shared_with.includes(other.id)) : []
    return <form className="mt-3 space-y-2 rounded-lg border border-space-border bg-space-bg p-3 text-sm"
      onSubmit={event => {
        event.preventDefault()
        if (busy || blocked) return
        if (current.action === 'reclaim') save.mutate({ action: 'reclaim' })
        else if (restoring) save.mutate({ action: 'restore', checkpoint: current.item.id, target })
        else save.mutate({ action: 'remove', checkpoint: current.item.id })
      }}>
      {restoring ? <>
        <label className="flex flex-wrap items-center gap-3">{t('history.target')}
          <input className={field} maxLength={48} value={target} disabled={busy}
            placeholder="world-copy" onChange={e => setTarget(e.target.value)} />
        </label>
        <p className="text-xs text-space-muted">{t('history.restoreHint', { size: bytes(current.item.bytes) })}</p>
        {blocked && <p className="text-xs text-amber-200">{t(current.item.bytes > data!.available
          ? 'history.errors.capacity' : 'history.targetHint')}</p>}
      </> : current.action === 'remove' ? <>
        <p>{t('history.removeHint', { size: bytes(current.item.exclusive) })}</p>
        {shared.length > 0 && <p className="text-xs text-space-muted">{t('history.keep', {
          names: shared.map(i => `${label(i)} · ${date(i)}`).join(' / '),
        })}</p>}
      </> : <p>{t('history.reclaimHint', { count: data!.unused_files, size: bytes(data!.unused) })}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className={button} disabled={busy} onClick={() => select()}>{t('common:action.cancel')}</button>
        <button className={restoring ? 'atlas-primary' : danger} disabled={busy || blocked}>
          {t(restoring ? 'history.create' : 'history.confirm')}
        </button>
      </div>
    </form>
  }
  return <dialog ref={dialog} aria-labelledby={title}
    className="m-auto max-h-[88dvh] w-[min(44rem,94vw)] rounded-2xl border border-space-border bg-space-panel text-sm text-gray-100 shadow-xl backdrop:bg-black/60"
    onCancel={e => { e.preventDefault(); if (!save.isPending) close() }}>
    <div className="sticky top-0 z-10 flex items-center justify-between border-b border-space-border bg-space-panel px-5 py-3">
      <div><p className="break-all text-xs text-neon-cyan">{world}</p><h2 id={title} className="text-lg font-semibold">{t('history.title')}</h2></div>
      <button className={button} disabled={save.isPending} onClick={close}>{t('common:action.close')}</button>
    </div>
    <div className="space-y-4 p-4 sm:p-5">
      <p className="leading-relaxed text-gray-300">{t(isStaticMode() ? 'history.browserHelp' : 'history.help')}</p>
      {history.isPending && <p role="status">{t('status.loading')}</p>}
      {history.isError && <p role="alert" className="text-red-300">{t('history.errors.history_invalid')}</p>}
      {data && !history.isError && <>
        <div className="space-y-2 rounded-xl border border-space-border bg-space-bg/50 p-3">
          <div className="flex flex-wrap items-center gap-2">
            <select className={field} aria-label={t('history.source')} value={branch} disabled={busy}
              onChange={event => { select(); setBranch(event.target.value) }}>
              <option value="">{base}</option>
              {branches.map(b => <option key={b.name} value={b.name}>{b.name}</option>)}
            </select>
            <button className="atlas-primary" disabled={busy} onClick={() => {
              select()
              save.mutate({ action: 'pin', branch: branch || null })
            }}>{t('history.pin')}</button>
          </div>
          <p className="text-xs leading-relaxed text-space-muted">{t(isStaticMode() ? 'history.browserSpace' : 'history.space', {
            size: bytes(data.stored), free: Number.isFinite(data.available) ? bytes(data.available) : t('migration.unknown'),
          })}</p>
        </div>
        {save.isPending && <p role="status" className="text-neon-cyan">{t('history.saving')}</p>}
        {save.error && <p role="alert" className="text-amber-200">{t(`history.errors.${save.error.message}`,
          { defaultValue: t('history.errors.history_invalid') })}</p>}
        {restored && <Link to={restored} className="block text-neon-cyan underline">{t('history.open', { name: target })}</Link>}
        <h3 className="font-semibold">{t('history.saved', { count: data.items.length })}</h3>
        {!data.items.length && <p className="text-space-muted">{t('history.empty')}</p>}
        {data.items.map(item => <article className="rounded-xl border border-space-border p-3" key={item.id}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <strong className="break-all">{label(item)}</strong>
              <time className="ml-3 inline-block text-xs text-space-muted">{date(item)}</time>
              <p className="mt-1 text-xs text-space-muted">{t('history.usage', {
                size: bytes(item.bytes), own: bytes(item.exclusive), count: item.shared_with.length,
              })}</p>
            </div>
            <div className="flex gap-1">
              <button className={button} disabled={busy} onClick={() => select({ action: 'restore', item })}>{t('history.restore')}</button>
              <button className={danger} disabled={busy} onClick={() => select({ action: 'remove', item })}>{t('history.remove')}</button>
            </div>
          </div>
          {!!item.chain.length && <p className="mt-2 break-words text-xs text-neon-cyan">{t('history.chain', {
            parents: [base, ...item.chain.slice(0, -1)].join(' · '),
          })}</p>}
          {panel && panel.action !== 'reclaim' && panel.item.id === item.id && confirm(panel)}
        </article>)}
        {!!data.unused_files && (panel?.action === 'reclaim' ? confirm(panel)
          : <button className={button} disabled={busy} onClick={() => select({ action: 'reclaim' })}>
            {t('history.reclaim', { size: bytes(data.unused) })}
          </button>)}
      </>}
    </div>
  </dialog>
}
