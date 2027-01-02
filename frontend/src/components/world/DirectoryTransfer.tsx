import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { LocalProject } from '../../projects/elevationProject'
import { DirectoryError, folderPicker, prepareDirectory, restoreDirectory, saveDirectory,
  type DirectoryPlan } from '../../projects/projectDirectory'
import { BackupIntegrityError } from '../../projects/worldDataIntegrity'
import { useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { connectFolder, previewFolder, projectsKey, worldOverviewPath } from '../../projects/projectStore'
import AtlasIcon from '../AtlasIcon'

type Props = { disabled?: boolean; publishedIds?: Set<string>; move?: boolean } & (
  { create: () => Promise<LocalProject>; restore?: never } |
  { restore: (project: LocalProject) => void; create?: never }
)

function issue(error: unknown) {
  if (error instanceof Error && ['changed', 'stale'].includes(error.message)) return 'changed'
  if (error instanceof DirectoryError) return error.code
  if (error instanceof BackupIntegrityError) return error.reason === 'version' ? 'version' : 'changed'
  if (error instanceof DOMException) {
    if (error.name === 'ConstraintError') return 'duplicate'
    if (error.name === 'QuotaExceededError') return 'space'
    if (['NotAllowedError', 'SecurityError'].includes(error.name)) return 'permission'
    if (error.name === 'TypeMismatchError') return 'occupied'
  }
  return 'failure'
}

export default function DirectoryTransfer({ create, restore, disabled, publishedIds, move }: Props) {
  const { t } = useTranslation('worlds')
  const query = useQueryClient()
  const navigate = useNavigate()
  const [working, setWorking] = useState(false)
  const [release, setRelease] = useState(false)
  const needsRelease = working && move
  const selected = useRef<FileSystemDirectoryHandle | null>(null)
  const source = useRef<LocalProject | null>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const [state, setState] = useState<'idle' | 'preparing' | 'confirm' | 'saving' | 'saved' | 'error'>('idle')
  const [plan, setPlan] = useState<DirectoryPlan>()
  const [incoming, setIncoming] = useState<Awaited<ReturnType<typeof restoreDirectory>>>()
  const [error, setError] = useState('')
  const [count, setCount] = useState(0)
  const busy = state === 'preparing' || state === 'saving'
  const picker = folderPicker()
  const open = state !== 'idle'
  useEffect(() => { if (open) dialog.current?.showModal() }, [open])
  if (!picker) return null

  function close() {
    selected.current = null
    source.current = null
    dialog.current?.close()
    setPlan(undefined); setIncoming(undefined); setCount(0); setState('idle')
  }
  function fail(e: unknown) {
    setError(issue(e))
    setState('error')
  }
  async function prepare(live: boolean) {
    setRelease(false)
    setWorking(live)
    setState('preparing')
    try {
      if (create) {
        source.current = await create()
        setPlan(await prepareDirectory(source.current))
      } else {
        const handle = await picker!({ mode: live ? 'readwrite' : 'read' })
        selected.current = handle
        if (live) {
          if (publishedIds?.has(handle.name.toLowerCase())) throw new DOMException('Published ID', 'ConstraintError')
          setIncoming(await previewFolder(handle))
        } else setIncoming(await restoreDirectory(handle))
      }
      setState('confirm')
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') close()
      else fail(e)
    }
  }
  async function connect(handle: FileSystemDirectoryHandle) {
    const id = await connectFolder(handle, source.current ?? undefined, plan?.files)
    close()
    await query.invalidateQueries()
    query.removeQueries({ queryKey: projectsKey, type: 'inactive' })
    navigate(worldOverviewPath(id))
  }
  async function confirm() {
    if (incoming && restore) {
      if (working && selected.current) {
        setState('saving')
        try { await connect(selected.current) } catch (e) { fail(e) }
      } else {
        close()
        restore(incoming.project)
      }
    } else if (plan) {
      let dir: FileSystemDirectoryHandle
      try {
        dir = await picker!({ mode: 'readwrite' })
      } catch (e) {
        if (!(e instanceof DOMException && e.name === 'AbortError')) fail(e)
        return
      }
      setState('saving')
      try {
        await saveDirectory(dir, plan, setCount)
        if (working) await connect(dir.name === plan.id ? dir : await dir.getDirectoryHandle(plan.id))
        else setState('saved')
      } catch (e) { fail(e) }
    }
  }
  const copyLabel = t(create ? 'directory.save' : 'directory.restore')
  const liveLabel = t(create ? 'directory.continue' : 'directory.open')
  const label = working ? liveLabel : copyLabel
  const project = plan ?? incoming?.project
  return <>
    <button type="button" className="atlas-tool-button gap-2" disabled={disabled || open} onClick={() => void prepare(false)}>
      <AtlasIcon name="folder" className="size-[18px]" />{copyLabel}
    </button>
    {navigator.locks && <button type="button" className="atlas-tool-button gap-2" disabled={disabled || open}
      onClick={() => void prepare(true)}>
      <AtlasIcon name="folder" className="size-[18px]" />{liveLabel}
    </button>}
    {open && <dialog ref={dialog} aria-label={label} onCancel={e => { e.preventDefault(); if (!busy) close() }}
      className="m-auto max-h-[90dvh] w-[min(92vw,490px)] rounded-xl border border-space-border bg-space-panel p-6 text-space-text shadow-2xl backdrop:bg-black/65">
      <h2 className="text-lg font-semibold">{label}</h2>
      <div className="my-4 space-y-3 text-sm leading-relaxed text-space-muted">
        {project && <div className="rounded-lg border border-space-border bg-space-surface p-3">
          <p className="break-words font-medium text-space-text">{project.name}</p>
          <p className="break-all font-mono text-xs">{project.id}</p>
        </div>}
        {state === 'preparing' && <p role="status">{t('directory.checking')}</p>}
        {state === 'confirm' && working && <p>{t(create ? 'directory.moveHint' : 'directory.liveHint')}</p>}
        {state === 'confirm' && plan && <>
          <p>{t('directory.destination', { id: plan.id })}</p>
          <p>{t('directory.scope', { count: plan.files.size, size: (plan.bytes / 2 ** 20).toFixed(2) })}</p>
          <p>{t('directory.peak', { size: ((plan.bytes + Math.max(...[...plan.files.values()].map(f => f.size))) / 2 ** 20).toFixed(2) })}</p>
          {needsRelease && <label className="flex items-start gap-2 text-space-text">
            <input className="mt-1" type="checkbox" checked={release} onChange={e => setRelease(e.target.checked)} />
            {t('directory.release')}
          </label>}
          {(!working || plan.stale) && <p>{t(plan.stale ? 'directory.stale' : plan.built ? 'directory.built' : 'directory.inputs')}</p>}
        </>}
        {state === 'confirm' && incoming && !working && <>
          {(!incoming.native || incoming.inputsOnly) && <p>{t(incoming.inputsOnly ? 'directory.native' : 'directory.recovery')}</p>}
          {!incoming.inputsOnly && <div className="rounded-lg bg-space-surface p-3">
            <p className={incoming.stale ? 'text-amber-200' : 'text-space-text'}>
              {t(incoming.stale ? 'importPreview.stale' : incoming.project.build
                ? 'directory.restoreBuilt' : 'directory.restoreInputs')}
            </p>
            <p>{t('importPreview.counts', { layers: incoming.project.layers.length,
              trials: (incoming.project.climateTrials?.length ?? 0) + (incoming.project.temperatureDrafts?.length ?? 0) })}</p>
          </div>}
          <p>{t('directory.independent')}</p>
        </>}
        {state === 'saving' && !plan && <p role="status">{t('directory.checking')}</p>}
        {state === 'saving' && plan && <div role="status">
          <progress className="w-full accent-neon-cyan" value={count} max={plan.files.size} />
          {t('directory.progress', { count, total: plan.files.size })}
        </div>}
        {state === 'saved' && <p role="status" className="text-neon-cyan">{t('directory.done', { id: plan?.id })}</p>}
        {state === 'error' && <p role="alert" className="text-amber-200">{t('directory.errors.' + error)}</p>}
      </div>
      {!busy && <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className="atlas-tool-button" onClick={close}>{t('directory.close')}</button>
        {state === 'confirm' && <button type="button" className="atlas-primary" disabled={needsRelease && !release} onClick={confirm}>
          {t(create ? 'directory.choose' : working ? 'directory.connect' : 'directory.confirm')}
        </button>}
      </div>}
    </dialog>}
  </>
}
