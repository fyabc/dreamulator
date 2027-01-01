import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { api } from '../../api/client'
import { maxProjectBytes, type LocalProject } from '../../projects/elevationProject'
import { getProject, projectIds, projectsKey, worldDataPath } from '../../projects/projectStore'
import { isCreationWorldId } from '../../projects/worldCreation'
import type { CopyImpact } from '../../projects/worldUpgrade'

type Scope = { world: string; branch: string | null }
type Props = { local?: Scope; project?: LocalProject; close: () => void }

async function review(world: string, local: Scope | undefined, suffix: string, signal: AbortSignal) {
  const { suggestCopy, browserCopyImpact } = await import('../../projects/worldImport')
  const ids = await api.listWorlds()
  const occupied = new Set([...ids, ...(local ? [] : await projectIds())].map(id => id.toLowerCase()))
  if (local) {
    const template = 'earthlike'
    const report = await api.checkUpgrade(world, local.branch, template, signal)
    if (report.protected) throw new Error('reference')
    if (!report.migration) throw new Error('unavailable')
    return {
      info: report.migration, occupied,
      target: suggestCopy({ id: world, name: world }, occupied, ''),
      save: async (name: string) => {
        const request = { name, template, options: [], inputs_only: true, revision: report.revision }
        return (await api.createUpgradeCopy(world, local.branch, request, report)).id
      },
    }
  }
  const source = await getProject(world)
  if (!source?.creationSnapshot || source.published) throw new Error('unavailable')
  const target = suggestCopy(source, occupied, suffix)
  return {
    info: await browserCopyImpact(source), occupied, target,
    save: async (id: string) => {
      const { saveReviewedCopy } = await import('../../projects/worldImport')
      return saveReviewedCopy(source, { id, name: target.name })
    },
  }
}

function size(bytes: number) {
  if (bytes < 1024) return bytes + ' B'
  const power = bytes >= 2 ** 30 ? 3 : bytes >= 2 ** 20 ? 2 : 1
  return (bytes / 1024 ** power).toFixed(1) + ' ' + ['B', 'KiB', 'MiB', 'GiB'][power]
}

function Impact({ info, local }: { info: CopyImpact; local?: Scope }) {
  const { t } = useTranslation('worlds')
  const layerNames = info.origin.protected_layers.map(key => t('layer.' + key)).join(' · ')
  const operations = info.origin.protected_operations?.filter(key => local || key === 'region')
    .map(key => t('build.operation.' + key)).join(' · ')
  const inventory = local ? ['regions', 'cities', 'trials', 'branches'] as const : ['regions', 'trials'] as const
  return <>
    <section className="space-y-1.5">
      <h3 className="font-semibold text-gray-100">{t('migration.keep')}</h3>
      <p>{t('migration.continue')}</p>
      {layerNames && <p className="text-amber-200">{t('migration.locked', { layers: layerNames })}</p>}
      {operations && <p className="text-amber-200">{t('build.paused', { actions: operations })}</p>}
      {!layerNames && !info.origin.versions.length && <p className="text-amber-200">{t('build.legacyOrigin')}</p>}
    </section>
    <section className="space-y-2 rounded-xl border border-space-border bg-space-bg/60 p-4">
      <h3 className="font-semibold text-neon-cyan">{t('migration.copy')}</h3>
      <p>{t('migration.authored', { total: info.documents })}</p>
      {local?.branch && <p>{t('migration.branch', { branch: local.branch, total: info.merged })}</p>}
      <p>{t('migration.rebuild')}</p>
      <p className="border-t border-space-border pt-2 text-xs text-space-muted">
        {t(local ? 'migration.localOnly' : 'migration.browserOnly')}
      </p>
      <dl className="grid grid-cols-2 gap-2 sm:flex sm:gap-6">
        {inventory.map(key => <div key={key}>
          <dt className="text-xs text-space-muted">{t('migration.' + key)}</dt>
          <dd className="text-lg font-medium tabular-nums text-gray-100">{info[key] < 0 ? t('migration.unknown') : info[key]}</dd>
        </div>)}
      </dl>
    </section>
  </>
}

export default function UpgradeImpactDialog({ local, project, close }: Props) {
  const { t } = useTranslation('worlds')
  const navigate = useNavigate()
  const queries = useQueryClient()
  const ref = useRef<HTMLDialogElement>(null)
  const [name, rename] = useState<string>()
  const world = local?.world ?? project!.id
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  const plan = useQuery({
    queryKey: ['upgrade-impact', world, local?.branch, !!local],
    queryFn: ({ signal }) => review(world, local, t('build.copySuffix'), signal),
    retry: false, gcTime: 0, refetchOnWindowFocus: false, refetchOnReconnect: false,
  })
  const target = name ?? plan.data?.target.id ?? ''
  const info = plan.data?.info
  const conflict = plan.data?.occupied.has(target.toLowerCase())
  const full = info && (info.bytes > (info.available ?? Infinity) || (!local && info.bytes > maxProjectBytes))
  const valid = isCreationWorldId(target) && !conflict && !full
  const copy = useMutation({
    mutationFn: () => plan.data!.save(target),
    onSuccess: async id => {
      await Promise.all([queries.invalidateQueries({ queryKey: projectsKey }), queries.invalidateQueries({ queryKey: ['worlds'] })])
      close()
      navigate('/worlds/' + encodeURIComponent(id) + '#build', { state: { focusBuild: true } })
    },
  })
  const problem = copy.error?.message
  const stale = problem === 'stale'
  const failed = problem === 'capacity' || copy.error?.name === 'QuotaExceededError' ? 'migration.full'
    : problem === 'exists' || copy.error?.name === 'ConstraintError' ? 'upgrade.exists'
    : stale ? 'migration.stale' : problem === 'busy' ? 'upgrade.busy' : 'build.copyFailed'
  return <dialog ref={ref} aria-labelledby="impact-title" onCancel={event => {
    event.preventDefault()
    if (!copy.isPending) close()
  }} className="m-auto max-h-[92dvh] w-[min(39rem,94vw)] overflow-y-auto rounded-2xl border border-space-border bg-space-panel p-0 text-sm leading-relaxed text-gray-300 backdrop:bg-black/60">
    <div className="space-y-4 p-4 sm:p-6">
      <header>
        <div className="break-all text-xs text-neon-cyan">{world} · {local?.branch ?? t('label.baseWorld')}</div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="impact-title" className="text-xl font-semibold text-gray-100">{t('migration.title')}</h2>
          <button type="button" disabled={copy.isPending} className="text-neon-cyan hover:underline"
            onClick={() => { close(); navigate(worldDataPath(world, local?.branch)) }}>
            {t('migration.backup')}
          </button>
        </div>
      </header>
      {plan.isPending && <p role="status">{t('migration.loading')}</p>}
      {plan.isError && <p role="alert" className="text-amber-200">{t(plan.error?.message === 'reference' ? 'migration.reference' : 'migration.failed')}</p>}
      {info && <>
        <Impact info={info} local={local} />
        <div className="space-y-1.5">
          <label className="flex flex-wrap items-center gap-2">{t('migration.id')}
            <input value={target} disabled={copy.isPending} onChange={e => { rename(e.target.value); if (!stale) copy.reset() }}
              className="min-w-0 flex-1 rounded-lg border border-space-border bg-space-bg px-3 py-1.5 text-gray-100" />
          </label>
          <p className="text-xs text-space-muted">{t('migration.space', { size: size(info.bytes),
            free: info.available === null ? t('migration.unknown') : size(info.available) })}</p>
          {!valid && <p role="alert" className="text-amber-200">{t(full ? 'migration.full' : conflict ? 'upgrade.exists' : 'upgrade.invalid')}</p>}
        </div>
      </>}
      {copy.isError && <p role="alert" className="text-amber-200">{t(failed)}</p>}
    </div>
    <footer className="sticky bottom-0 flex flex-wrap justify-end gap-2 border-t border-space-border bg-space-panel p-4">
      <button className="atlas-tool-button" disabled={copy.isPending} onClick={close}>{t('migration.stay')}</button>
      {plan.error?.message === 'reference' ? null : plan.isError || stale ? <button className="atlas-primary" onClick={() => {
        copy.reset()
        void plan.refetch()
      }}>{t('migration.review')}</button> :
        <button className="atlas-primary disabled:opacity-50" disabled={!valid || !info || copy.isPending || plan.isFetching}
          onClick={() => copy.mutate()}>{t(copy.isPending ? 'migration.saving' : 'build.copyInputs')}</button>}
    </footer>
  </dialog>
}
