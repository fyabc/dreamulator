import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { useBrowserBuild } from '../../projects/browserBuildTask'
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
  const { climateCopyEstimate } = await import('../../projects/browserClimateCopy')
  const info = await browserCopyImpact(source)
  return {
    info, occupied, target, source, estimate: climateCopyEstimate(source, info.bytes),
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

function useTerrainCheck(local?: Scope, source?: LocalProject) {
  return useQuery({
    queryKey: ['terrain-reuse', local?.world, local?.branch, source?.id, source?.updatedAt, source?.build?.savedAt],
    queryFn: ({ signal }) => api.checkTerrainReuse(local?.world ?? source!.id, local?.branch ?? null, signal),
    enabled: false, retry: false, gcTime: 0,
  })
}

function TerrainCheck({ local, check, disabled, manage }: {
  manage: boolean
  local?: Scope; check: ReturnType<typeof useTerrainCheck>; disabled: boolean
}) {
  const { t } = useTranslation('worlds')
  const result = check.data
  return <section className="rounded-xl border border-space-border px-4 py-3">
    <div className="flex flex-wrap items-center justify-between gap-1">
      <h3 className="font-semibold text-gray-100">{t('reuse.title')}</h3>
      <button type="button" className="text-neon-cyan hover:underline disabled:opacity-60"
        onClick={() => void check.refetch()} disabled={disabled || check.isFetching}>
        {t(check.isFetching ? 'reuse.scanning' : result ? 'reuse.retry' : 'reuse.action')}
      </button>
    </div>
    <div role="status" className="mt-1 space-y-1 text-sm">
      {check.isFetching ? <p>{t('reuse.progress')}</p>
        : check.isError ? <p className="text-amber-200">
          {t(check.error.message === 'busy' ? 'upgrade.busy' : 'reuse.failed')}
        </p> : !result ? <p className="text-xs text-space-muted">{t('reuse.hint')}</p>
        : result.status === 'ready' ? <>
          <p className="text-neon-cyan">{t('reuse.ready', { size: result.face_size })}</p>
          <p>{result.face_pixels
            ? t('reuse.nativeReady', { pixels: result.face_pixels })
            : t('reuse.simulation')}</p>
          {!manage && <p className="text-xs text-space-muted">{t(local ? 'reuse.readOnly' : 'reuse.pinHelp')}</p>}
        </> : <>
          <p className="text-amber-200">{t('reuse.status.' + result.status, {
            item: t('reuse.step.' + result.step),
            layer: result.layer ? t('layer.' + result.layer) : '',
          })}</p>
          <p className="text-xs text-space-muted">{t('reuse.unverified')}</p>
        </>}
    </div>
  </section>
}

function Impact({ info, local, pin }: { info: CopyImpact; local?: Scope; pin: boolean }) {
  const { t } = useTranslation('worlds')
  const layerNames = info.origin.protected_layers.map(key => t('layer.' + key)).join(' · ')
  const operations = info.origin.protected_operations?.filter(key => local || key === 'region')
    .map(key => t('build.operation.' + key)).join(' · ')
  const inventory = local ? ['regions', 'cities', 'trials', 'branches'] as const : ['regions', 'trials'] as const
  return <>
    <section className="space-y-1.5">
      <h3 className="font-semibold text-gray-100">{t('migration.keep')}</h3>
      <p>{t('migration.continue')}</p>
      {layerNames && <p className="text-amber-200">{info.origin.pinned_layers?.length ? t('build.pinned') : t('migration.locked', { layers: layerNames })}</p>}
      {operations && <p className="text-amber-200">{t('build.paused', { actions: operations })}</p>}
      {!layerNames && !info.origin.versions.length && <p className="text-amber-200">{t('build.legacyOrigin')}</p>}
    </section>
    <section className="space-y-2 rounded-xl border border-space-border bg-space-bg/60 p-4">
      <h3 className="font-semibold text-neon-cyan">{t(pin ? 'reuse.copy' : 'migration.copy')}</h3>
      <p>{t(pin ? 'reuse.authored' : 'migration.authored', { total: info.documents })}</p>
      {local?.branch && <p>{t('migration.branch', { branch: local.branch, total: info.merged })}</p>}
      <p>{t(pin ? 'reuse.recompute' : 'migration.rebuild')}</p>
      <p className="border-t border-space-border pt-2 text-xs text-space-muted">
        {t(local ? 'migration.localOnly' : pin ? 'reuse.left' : 'migration.browserOnly')}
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
  const [mode, setMode] = useState<'inputs' | 'mode' | 'manage'>('inputs')
  const pin = mode === 'mode'
  const manage = mode === 'manage'
  const task = useBrowserBuild(state => pin ? state.task : null)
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
  const source = plan.data?.source
  const check = useTerrainCheck(local, source)
  const bytes = (pin ? plan.data?.estimate : info?.bytes) ?? 0
  const full = info && (bytes > (info.available ?? Infinity) || (!local && bytes > maxProjectBytes))
  const ready = !pin || (check.isSuccess && !check.isFetching && check.data.status === 'ready')
  const valid = isCreationWorldId(target) && !conflict && !full
  const copy = useMutation({
    mutationFn: async () => {
      if (!pin) return plan.data!.save(target)
      if (!ready || !source) throw new Error('stale')
      const { saveClimateCopy } = await import('../../projects/browserClimateCopy')
      return saveClimateCopy(source, { id: target, name: plan.data!.target.name }, bytes)
    },
    onSuccess: async id => {
      await Promise.all([queries.invalidateQueries({ queryKey: projectsKey }), queries.invalidateQueries({ queryKey: ['worlds'] })])
      close()
      navigate('/worlds/' + encodeURIComponent(id) + '#build', { state: { focusBuild: true } })
    },
  })
  const pinned = !!info?.origin.pinned_layers?.length
  const revision = check.data?.pin_revision
  const canChange = !!revision && !local?.branch && check.isSuccess && !check.isFetching &&
    check.data.pinned === pinned && check.data.status === 'ready'
  const change = useMutation({
    mutationFn: () => api.setTerrainPin(world, !pinned, revision!),
    onSuccess: () => {
      close()
      queries.removeQueries({ queryKey: ['terrain-reuse'] })
      void queries.invalidateQueries({ predicate: query =>
        query.queryKey.includes(world) || query.queryKey[0] === projectsKey[0] })
    },
  })
  const pending = copy.isPending || change.isPending
  const working = pin && copy.isPending
  const running = working && task?.job.world === target ? task : null
  const stage = running?.job.stages.find(item => item.state === 'running' || item.state === 'validating')
  const problem = copy.error?.message
  const stale = problem === 'stale'
  const failed = problem === 'capacity' || copy.error?.name === 'QuotaExceededError' ? 'migration.full'
    : problem === 'exists' || copy.error?.name === 'ConstraintError' ? 'upgrade.exists'
    : stale ? 'migration.stale' : problem === 'busy' ? 'upgrade.busy'
    : copy.error?.name === 'AbortError' || problem === 'cancelled' ? 'reuse.cancelled'
    : pin ? 'reuse.copyFailed' : 'build.copyFailed'
  return <dialog ref={ref} aria-labelledby="impact-title" onCancel={event => {
    event.preventDefault()
    if (!pending) close()
  }} className="m-auto max-h-[92dvh] w-[min(39rem,94vw)] overflow-y-auto rounded-2xl border border-space-border bg-space-panel p-0 text-sm leading-relaxed text-gray-300 backdrop:bg-black/60">
    <div className="space-y-4 p-4 sm:p-6">
      <header>
        <div className="break-all text-xs text-neon-cyan">{world} · {local?.branch ?? t('label.baseWorld')}</div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="impact-title" className="text-xl font-semibold text-gray-100">{t('migration.title')}</h2>
          <button type="button" disabled={pending} className="text-neon-cyan hover:underline"
            onClick={() => { close(); navigate(worldDataPath(world, local?.branch)) }}>
            {t('migration.backup')}
          </button>
        </div>
      </header>
      {plan.isPending && <p role="status">{t('migration.loading')}</p>}
      {plan.isError && <p role="alert" className="text-amber-200">{t(plan.error?.message === 'reference' ? 'migration.reference' : 'migration.failed')}</p>}
      {info && <>
        {(local || source?.build) && <div className="flex gap-1 rounded-xl bg-space-bg p-1">
          {(['inputs', 'manage', 'mode'] as const).map(value => value === 'mode' && local ? null :
            <button key={value} type="button" aria-pressed={mode === value}
            disabled={pending || check.isFetching || stale}
            className={'flex-1 rounded-lg px-2 py-2 font-semibold ' + (mode === value ? 'bg-neon-cyan/15 text-neon-cyan' : 'text-gray-300 hover:bg-white/5')}
            onClick={() => { setMode(value); copy.reset(); change.reset() }}>
            {t('reuse.' + value)}
          </button>)}
        </div>}
        {manage ? <section className="space-y-2">
          <h3 className="font-semibold text-neon-cyan">{t(pinned ? 'reuse.fixed' : 'reuse.free')}</h3>
          <p>{t(local?.branch ? 'reuse.inherited' : pinned ? 'reuse.releaseHelp' : 'reuse.lockHelp')}</p>
          {!local?.branch && <p className="text-xs text-space-muted">{t('reuse.scope')}</p>}
        </section> : <Impact info={info} local={local} pin={pin} />}
        {(manage ? !local?.branch : local || pin) &&
          <TerrainCheck check={check} disabled={pending || stale} local={local} manage={manage} />}
        {manage && change.isError && <p role="alert" className="text-amber-200">
          {t(change.error.message === 'busy' ? 'upgrade.busy' : 'reuse.changeFailed')}
        </p>}
        {!manage && <div className="space-y-1.5">
          <label className="flex flex-wrap items-center gap-2">{t('migration.id')}
            <input value={target} disabled={copy.isPending} onChange={e => { rename(e.target.value); if (!stale) copy.reset() }}
              className="min-w-0 flex-1 rounded-lg border border-space-border bg-space-bg px-3 py-1.5 text-gray-100" />
          </label>
          <p className="text-xs text-space-muted">{t(pin ? 'reuse.estimate' : 'migration.space', { size: size(bytes),
            free: info.available === null ? t('migration.unknown') : size(info.available) })}</p>
          {!valid && <p role="alert" className="text-amber-200">{t(full ? 'migration.full' : conflict ? 'upgrade.exists' : 'upgrade.invalid')}</p>}
        </div>}
      </>}
      {working && <div role="status" className="space-y-2">
        <p className="font-medium text-neon-cyan">{running?.phase === 'saving' ? t('migration.saving') : stage
          ? t('browserBuild.layer', { layer: t('layer.' + stage.layer) }) : t('browserBuild.starting')}
          {' · '}{t('build.stepElapsed', { seconds: Math.floor(running?.job.elapsed_seconds ?? 0) })}</p>
        <p className="text-xs text-space-muted">{t('reuse.keepOpen')}</p>
      </div>}
      {copy.isError && <p role="alert" className="text-amber-200">{t(failed)}</p>}
    </div>
    <footer className="sticky bottom-0 flex flex-wrap justify-end gap-2 border-t border-space-border bg-space-panel p-4">
      {working ? <button className="atlas-tool-button" disabled={!running?.cancel}
        onClick={running?.cancel}>{t('action.cancel')}</button> :
        <button className="atlas-tool-button" disabled={pending} onClick={close}>{t(manage ? 'action.cancel' : 'migration.stay')}</button>}
      {manage ? !local?.branch && <button className="atlas-primary disabled:opacity-50" disabled={!canChange || pending}
        onClick={() => change.mutate()}>{t(change.isPending ? 'reuse.checkAgain' : pinned ? 'reuse.release' : 'reuse.lock')}</button>
        : plan.error?.message === 'reference' ? null : plan.isError || stale ? <button className="atlas-primary" onClick={() => {
        copy.reset()
        void plan.refetch()
      }}>{t('migration.review')}</button> :
        <button className="atlas-primary disabled:opacity-50" disabled={!valid || !ready || !info || copy.isPending || plan.isFetching}
          onClick={() => copy.mutate()}>{t(working ? 'reuse.running' : copy.isPending ? 'migration.saving' : pin ? 'reuse.save' : 'build.copyInputs')}</button>}
    </footer>
  </dialog>
}
