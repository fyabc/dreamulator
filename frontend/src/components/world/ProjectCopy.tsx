import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { api } from '../../api/client'
import { isStaticMode } from '../../api/mode'
import { useBrowserBuild } from '../../projects/browserBuildTask'
import { projectIds, projectsKey, worldOverviewPath } from '../../projects/projectStore'
import { isCreationTitle, isCreationWorldId, trimTitle } from '../../projects/worldCreation'
import { suggestCopy } from '../../projects/worldImport'

type Scope = { world: string; branch: string | null; title: string }
const control = 'mt-1 block w-full rounded border border-space-border bg-space-bg px-3 py-2 text-gray-100'

export default function ProjectCopy(scope: Scope) {
  const { t } = useTranslation('worlds')
  const [open, setOpen] = useState(false)
  return <>
    <button type="button" className="atlas-tool-button text-sm" onClick={() => setOpen(true)}>{t('projectCopy.open')}</button>
    {open && <CopyDialog {...scope} close={() => setOpen(false)} />}
  </>
}

function CopyDialog({ world, branch, title, close }: Scope & { close: () => void }) {
  const { t, i18n } = useTranslation('worlds')
  const modal = useRef<HTMLDialogElement>(null)
  const client = useQueryClient()
  const navigate = useNavigate()
  const [full, setFull] = useState(false)
  const [id, setId] = useState<string>()
  const [name, setName] = useState<string>()
  const browser = isStaticMode()
  const building = useBrowserBuild(({ task }) => task?.job.world === world &&
    (task.job.state === 'running' || task.job.state === 'queued'))
  useEffect(() => {
    const node = modal.current!
    node.showModal()
    return () => node.close()
  }, [])
  const review = useQuery({
    queryKey: ['copy-review', world, branch, full],
    queryFn: async () => {
      const [info, catalog, local] = await Promise.all([
        api.reviewProjectCopy(world, branch, full), api.listWorlds(), browser ? projectIds() : [],
      ])
      const occupied = new Set([...catalog, ...local, world].map(key => key.toLowerCase()))
      return { info, occupied, target: suggestCopy({ id: world, name: title }, occupied, t('projectCopy.suffix')) }
    },
    retry: false, gcTime: 0, refetchOnWindowFocus: false,
  })
  const destination = id ?? review.data?.target.id ?? ''
  const display = name ?? review.data?.target.name ?? ''
  const info = review.data?.info
  const save = useMutation({
    mutationFn: () => api.createProjectCopy(world, branch, {
      name: destination, title: trimTitle(display), full, revision: info!.revision,
    }),
    onSuccess: async result => {
      await Promise.all([client.invalidateQueries({ queryKey: projectsKey }), client.invalidateQueries({ queryKey: ['worlds'] })])
      close()
      navigate(worldOverviewPath(result.id))
    },
  })
  const error = save.error ?? review.error
  const reason = error?.name === 'ConstraintError' ? 'exists' : error?.name === 'QuotaExceededError' ? 'capacity' : error?.message
  const exists = review.data?.occupied.has(destination.toLowerCase())
  const valid = isCreationWorldId(destination) && isCreationTitle(display)
  const short = info && info.available !== null && info.bytes > info.available
  const size = (bytes: number) => new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 2 }).format(bytes / 2 ** 20) + ' MiB'
  const problem = building ? 'busy' : short ? 'capacity' : error ? reason || 'failed' : exists ? 'exists' : info && !valid ? 'identity' : ''
  const known = ['capacity', 'exists', 'identity', 'busy', 'reference', 'browser_folder', 'stale', 'changed']
  return <dialog ref={modal} aria-labelledby="project-copy-heading" onCancel={event => {
    event.preventDefault()
    if (!save.isPending) close()
  }} className="m-auto max-h-[92dvh] w-[min(36rem,94vw)] overflow-y-auto rounded-2xl border border-space-border bg-space-panel text-sm leading-relaxed text-gray-300 backdrop:bg-black/60">
    <form className="space-y-4 p-5" onSubmit={event => {
      event.preventDefault()
      if (info && !problem && !review.isFetching && !save.isPending) save.mutate()
    }}>
      <header>
        <p className="break-all text-xs text-neon-cyan">{world} · {branch ?? t('label.baseWorld')}</p>
        <h2 id="project-copy-heading" className="mt-1 text-lg font-semibold text-gray-100">{t('projectCopy.open')}</h2>
      </header>
      <fieldset disabled={save.isPending} className="space-y-3">
        {branch ? <p>{t('projectCopy.fork', { branch })}</p> :
          <div className="grid grid-cols-2 gap-2">
            {[false, true].map(value => <button type="button" key={String(value)} disabled={review.isFetching} aria-pressed={full === value}
              className="atlas-tool-button justify-center aria-pressed:border-neon-cyan aria-pressed:text-neon-cyan"
              onClick={() => { setFull(value); save.reset() }}>{t(value ? 'projectCopy.full' : 'projectCopy.inputs')}</button>)}
          </div>}
        <p>{t(full ? 'projectCopy.fullHint' : 'projectCopy.inputHint')}</p>
        <label className="block">{t('projectCopy.id')}<input autoComplete="off" className={control} value={destination}
          onChange={event => { setId(event.target.value); save.reset() }} /></label>
        <label className="block">{t('projectCopy.title')}<input className={control} value={display}
          onChange={event => { setName(event.target.value); save.reset() }} /></label>
      </fieldset>
      <div role="status" className="space-y-1 rounded-xl bg-space-bg p-3 text-sm">
        {review.isFetching ? t('projectCopy.check') : info && <>
          <p>{t('projectCopy.bytes', { size: size(info.bytes), free: info.available === null ? '—' : size(info.available) })}</p>
          <p>{t('projectCopy.counts', { docs: info.documents, branches: info.branches, trials: info.trials,
            regions: info.regions < 0 ? '—' : info.regions, cities: info.cities })}</p>
        </>}
        <p className="text-space-muted">{t(browser ? 'projectCopy.browser' : 'projectCopy.local')}</p>
      </div>
      {problem && <p role="alert" className="text-amber-200">{t('projectCopy.' + (known.includes(problem) ? problem : 'failed'))}</p>}
      <footer className="flex flex-wrap justify-end gap-2">
        {error && <button type="button" className="atlas-tool-button" onClick={() => { save.reset(); void review.refetch() }}>{t('projectCopy.review')}</button>}
        <button type="button" className="atlas-tool-button" onClick={close} disabled={save.isPending}>{t('action.cancel')}</button>
        <button type="submit" className="atlas-primary disabled:opacity-50" disabled={!info || !!problem || review.isFetching || save.isPending}>
          {t(save.isPending ? 'projectCopy.pending' : 'projectCopy.create')}
        </button>
      </footer>
    </form>
  </dialog>
}
