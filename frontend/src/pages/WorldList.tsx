import { worldMapPath } from '../projects/worldRoutes'
import { lazy, Suspense, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { Link, Navigate, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { worldLoadError } from '../api/staticDataError'
import { api, ApiError } from '../api/client'
import { isStaticMode } from '../api/mode'
import { worldBranchesKey } from '../api/worldBranches'
import { deleteProject, listProjects, projectKey, projectsKey, worldDataPath, worldOverviewPath } from '../projects/projectStore'
import { heightmapMapPath } from '../projects/heightmapWorld'
import '../components/world/worldPages.css'
import WorldStorageNotice from '../components/world/WorldStorageNotice'
import AtlasIcon from '../components/AtlasIcon'
import { useWorldImport } from '../components/world/useWorldImport'
import DirectoryTransfer from '../components/world/DirectoryTransfer'
import { WorldImportButton, WorldImportStatus } from '../components/world/WorldArchiveImport'
import { LibraryLoading, WorldPlaceholder } from '../components/world/WorldLoading'
import FeaturedWorld from '../components/world/FeaturedWorld'
import { loadLastWorld } from '../utils/lastWorld'
import WorldSourceBadge from '../components/world/WorldSourceBadge'

const BranchHistoryDialog = lazy(() => import('../components/world/BranchHistoryDialog'))
const ProjectPreview = lazy(() => import('../components/world/ProjectPreview'))

const linkClass = 'atlas-tool-button'
const deleteClass = 'min-h-11 rounded-lg px-3 text-sm text-space-error md:min-h-[38px] hover:underline focus-visible:outline focus-visible:outline-red-300 disabled:opacity-50'

function WorldDescription({ id }: { id: string }) {
  const { data: description, isLoading } = useQuery({
    queryKey: ['world', id],
    queryFn: () => api.getWorld(id),
    select: world => typeof world?.metadata?.description === 'string' ? world.metadata.description.trim() : '',
    retry: false,
  })
  if (isLoading) return <WorldPlaceholder className="mt-1 h-5 w-4/5 max-w-md" />
  if (!description || description === id) return null
  return <p title={description} className="mt-1 truncate text-sm text-gray-400">{description}</p>
}

function WorldBranches({ world, panelId, readOnly, busy, remove }: {
  world: string
  panelId: string
  readOnly: boolean
  busy: boolean
  remove: (branch: string) => void
}) {
  const { t } = useTranslation('worlds')
  const branches = useQuery({
    queryKey: worldBranchesKey(world),
    queryFn: () => api.listBranches(world),
    retry: false,
  })
  const items = branches.data ?? []
  const [history, setHistory] = useState(false)
  const overview = worldOverviewPath(world)

  return <div id={panelId} className="mt-2 border-l border-space-border pl-3 sm:pl-5">
    {branches.isSuccess && (readOnly
      ? <p className="py-2 text-xs text-space-muted">{t('history.static')}</p>
      : <div className="flex flex-wrap items-center gap-2 py-2">
        <button type="button" className={linkClass} disabled={busy} onClick={() => setHistory(true)}>{t('history.title')}</button>
        <span className="text-xs text-space-muted">{t('history.hint')}</span>
      </div>)}
    {history && <Suspense fallback={<p role="status">{t('status.loading')}</p>}>
      <BranchHistoryDialog world={world} branches={items} close={() => setHistory(false)} />
    </Suspense>}
    {branches.isPending && <p role="status" className="py-2 text-sm text-gray-300">{t('status.loading')}</p>}
    {branches.isError && <p role="alert" className="py-2 text-sm text-red-300">{t('branches.loadError')}</p>}
    {branches.isSuccess && items.length === 0 && <p className="py-2 text-sm text-gray-400">{t('branches.empty')}</p>}
    {items.length > 0 && <ul className="divide-y divide-space-border" aria-label={t('branches.toggle')}>
      {items.map(branch => {
        const search = new URLSearchParams({ branch: branch.name })
        const children = items.filter(item => item.parent === branch.name).map(item => item.name)
        return <li key={branch.name} className="flex flex-col gap-y-1 py-2 sm:flex-row sm:items-center sm:justify-between sm:gap-x-5">
          <div className="min-w-0">
            <Link to={`${overview}?${search}`} className="block break-words text-sm font-medium text-gray-100 hover:text-neon-cyan focus-visible:outline focus-visible:outline-neon-cyan">
              {branch.name}
            </Link>
            {branch.fork_layer && <p className="text-xs text-gray-400">{t('branches.fork', {
              layer: t(`layer.${branch.fork_layer}`, { defaultValue: branch.fork_layer }),
              parent: branch.parent && branch.parent !== world ? branch.parent : t('label.baseWorld'),
            })}</p>}
            {branch.description && <p title={branch.description} className="truncate text-sm text-gray-400">{branch.description}</p>}
          </div>
          <div className="flex flex-wrap items-center gap-2 sm:max-w-[50%] sm:justify-end">
            <Link to={`${worldMapPath(world)}?${search}`} className={linkClass}>{t('action.openWorldMap')}</Link>
            <Link to={`${overview}?${search}`} className={linkClass}>{t('action.worldOverview')}</Link>
            {!readOnly && (children.length > 0
              ? <span className="px-3 text-xs text-gray-400">{t('branches.dependents', { names: children.join(', ') })}</span>
              : <button type="button" className={deleteClass} disabled={busy} onClick={() => remove(branch.name)}
                  aria-label={t('branches.deleteNamed', { name: branch.name })}>{t('branches.delete')}</button>)}
          </div>
        </li>
      })}
    </ul>}
  </div>
}

export default function WorldList() {
  const { t, i18n } = useTranslation('worlds')
  const queryClient = useQueryClient()
  const [searchParams] = useSearchParams()
  const [expandedWorld, setExpandedWorld] = useState<string | null>(null)
  const [preview, setPreview] = useState(false)
  const [search, setSearch] = useState('')
  const staticMode = isStaticMode()

  const catalog = useQuery({ queryKey: ['worlds'], queryFn: api.listWorlds })
  const projects = useQuery({ queryKey: projectsKey, queryFn: listProjects, enabled: staticMode, retry: false })
  const restore = useWorldImport()
  const erase = useMutation({ mutationFn: ({ id, browser }: { id: string; browser: boolean }) =>
    browser ? deleteProject(id) : api.deleteWorld(id),
  onSuccess: async (_, { id, browser }) => {
    if (browser) queryClient.removeQueries({ queryKey: projectKey(id), exact: true })
    else queryClient.removeQueries({ queryKey: worldBranchesKey(id), exact: true })
    setExpandedWorld(current => current === id ? null : current)
    await queryClient.invalidateQueries({ queryKey: browser ? projectsKey : ['worlds'] })
  } })
  const eraseBranch = useMutation({
    mutationFn: ({ world, branch }: { world: string; branch: string }) => api.deleteBranch(world, branch),
    onSuccess: (_, { world, branch }) => {
      if (staticMode) void queryClient.invalidateQueries({ queryKey: projectsKey })
      queryClient.removeQueries({ predicate: ({ queryKey }) => queryKey[1] === world && queryKey.slice(2).includes(branch) })
    },
    onSettled: (_, __, { world }) => queryClient.invalidateQueries({ queryKey: worldBranchesKey(world) }),
  })

  if (searchParams.get('create') === '1') return <Navigate to="/new-world?start=template" replace />

  const published = catalog.data ?? []
  const publishedIds = new Set(published.map(id => id.toLowerCase()))
  const local = projects.data?.filter(project => !project.published && !publishedIds.has(project.id.toLowerCase())) ?? []
  const offline = projects.data?.filter(project => project.published && !publishedIds.has(project.id.toLowerCase())) ?? []
  const entries = [
    ...local.map(project => ({ id: project.id, name: project.name, source: 'browser' as const,
      map: project.mapPlanet ? worldMapPath(project.id, project.mapPlanet)
        : project.hasMap ? heightmapMapPath(project.id) : null })),
    ...published.map(id => ({ id, name: id, source: 'catalog' as const, map: worldMapPath(id) })),
    ...(!catalog.isPending ? offline.map(project => ({ id: project.id, name: project.name,
      source: 'offline' as const, map: null })) : []),
  ]
  const busy = restore.isPending || erase.isPending || eraseBranch.isPending
  const bytes = projects.data?.reduce((total, project) => total + (project.folder ? 0 : project.bytes), 0)
  const size = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 2 }).format((bytes ?? 0) / 1e6)
  const loading = catalog.isLoading || projects.isLoading

  const last = loadLastWorld()
  const recent = entries.find(entry => entry.id === last?.world && entry.map)
  const featured = recent ?? entries.find(entry => entry.map)
  const term = search.trim().toLowerCase()
  const visible = entries.filter(({ id, name }) => [id, name].some(value => value.toLowerCase().includes(term)))

  return <div className="world-page">
    <header className="world-actions mb-6 flex flex-wrap items-center justify-between gap-3">
      <h1 className="atlas-page-title">{t('title.list')}</h1>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="atlas-tool-button" title={t('preview.title')}
          aria-label={t('preview.title')} onClick={() => setPreview(true)}>
          <AtlasIcon name="folder" className="size-[18px]" />{t('preview.title')}
        </button>
        {staticMode && <DirectoryTransfer publishedIds={publishedIds} restore={folder => restore.mutate({ folder })} disabled={busy || projects.isError} />}
        {staticMode && <WorldImportButton restore={restore} disabled={busy || projects.isError} />}
        <Link to="/new-world" className="atlas-primary">
          <AtlasIcon name="plus" className="size-[18px]" />
          {t('action.newWorld')}
        </Link>
      </div>
    </header>
    {staticMode && <details className="-mt-2 mb-4 rounded-lg border border-space-border px-4 text-sm text-gray-300 open:bg-space-panel">
      <summary className="cursor-pointer py-2.5 text-neon-cyan">
        {t(local.length ? 'library.moveWorlds' : 'library.missingWorlds')}
      </summary>
      <p>{t('library.siteStorage')}</p>
      <ol className="list-decimal space-y-1 pb-3 pl-5 pt-2">
        <li>{t('library.beforeMove')}</li>
        <li>{t('library.afterMove')}</li>
      </ol>
      <div className="pb-3 sm:hidden">
        <WorldImportButton restore={restore} disabled={busy || projects.isError} />
      </div>
    </details>}
    {preview && <Suspense fallback={<p role="status">{t('library.loadingMap')}</p>}>
      <ProjectPreview close={() => setPreview(false)} />
    </Suspense>}
    <WorldImportStatus restore={restore} />
    {erase.isPending && <p role="status">{t('worldData.deleting')}</p>}
    {eraseBranch.isPending && <p role="status">{t('branches.deleting')}</p>}
    {catalog.error && <div role="alert" className="mb-3 flex flex-wrap items-center gap-3 text-sm text-red-300">
      <span>{t('status.loadError')} · {worldLoadError(catalog.error, t)}</span>
      <button type="button" className={linkClass} disabled={catalog.isFetching}
        onClick={() => void catalog.refetch()}>{t('common:action.retry')}</button>
    </div>}
    {projects.isError && <div className="mb-3"><WorldStorageNotice query={projects} /></div>}
    {erase.isError && <p role="alert" className="mb-3 text-sm text-red-300">{erase.error?.message === 'history_present'
      ? t('history.protected') : t('worldData.deleteFailed')}</p>}
    {eraseBranch.error && <p role="alert" className="mb-3 text-sm text-red-300">
      {eraseBranch.error instanceof ApiError
        ? t(`branches.errors.${eraseBranch.error.message}`, { defaultValue: t('branches.deleteFailed') })
        : t('branches.deleteFailed')}
    </p>}

    {loading && <LibraryLoading showRows={entries.length === 0} />}
    {!loading && featured && <FeaturedWorld key={featured.id} world={featured.id} name={featured.name}
      browser={featured.source === 'browser'} last={recent ? last : null} />}
    {entries.length > 0 && <div className="world-list-head">
      <h2 className="text-lg font-semibold">{t('library.all')}
        <span className="ms-2 text-sm font-normal tabular-nums text-space-muted" aria-live="polite">{visible.length}</span>
      </h2>
      <label className="relative flex items-center">
        <AtlasIcon name="search" className="pointer-events-none absolute start-3 size-4 text-space-muted" />
        <input type="search" className="atlas-field w-full bg-space-bar ps-9" value={search}
          aria-label={t('library.search')} placeholder={t('library.search')} onChange={event => setSearch(event.target.value)} />
      </label>
    </div>}
    {entries.length > 0 && !visible.length && <p role="status" className="py-6 text-space-muted">{t('library.noMatch')}</p>}
    {entries.length > 0 ? <ul className="divide-y divide-space-border border-y border-space-border">
      {visible.map(({ id, name, source, map }) => {
        const overview = worldOverviewPath(id)
        const target = source === 'offline' ? worldDataPath(id) : overview
        const folder = source === 'browser' && local.some(p => p.id === id && p.folder)
        const branchable = source === 'catalog' || (source === 'browser' && local.some(p => p.id === id && p.branchable))
        const showBranches = branchable && expandedWorld === id
        const panelId = `world-branches-${id}`
        return <li key={id} className="py-5">
          <div className="flex flex-col gap-x-5 gap-y-3 sm:flex-row sm:items-center">
            <div className="flex min-w-0 flex-1 items-center gap-3 sm:gap-4">
              <span className="world-mark" data-source={source}>
                <AtlasIcon name={source === 'offline' ? 'folder' : source === 'browser' ? 'orbit' : 'globe'} className="size-6" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <Link to={target} className="break-words text-base font-semibold hover:text-neon-cyan">{name}</Link>
                  {folder && <span className="text-xs text-neon-cyan">{t('directory.linked')}</span>}
                  {staticMode && !folder && <WorldSourceBadge source={source === 'catalog' ? 'published' : source} />}
                  {branchable && <button type="button" aria-expanded={showBranches}
                    aria-controls={showBranches ? panelId : undefined} aria-label={t('branches.forWorld', { world: name })}
                    onClick={() => setExpandedWorld(showBranches ? null : id)}
                    className="atlas-tool-button min-h-8 border-transparent bg-transparent px-1.5 text-[13px] text-space-muted">
                    {t('branches.toggle')}
                    <AtlasIcon name="chevronDown" className={`size-4 ${showBranches ? 'rotate-180' : ''}`} />
                  </button>}
                </div>
                {source === 'catalog' && <WorldDescription id={id} />}
                {name !== id && <p className="truncate text-sm text-space-muted">{id}</p>}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 sm:max-w-[50%] sm:justify-end">
              {map && <Link className={linkClass} to={map}><AtlasIcon name="globe" className="size-4" />{t('action.openWorldMap')}</Link>}
              {source !== 'offline' && <Link className={linkClass} to={overview}>{t('action.worldOverview')}</Link>}
              {source !== 'catalog' && <Link className={linkClass} to={worldDataPath(id)}>{t('worldData.title')}</Link>}
              {(!staticMode || source === 'browser') && <button type="button" className={deleteClass} disabled={busy}
                onClick={() => {
                  if (window.confirm(t(folder ? 'worldData.confirmDetach' : source === 'browser' ? 'worldData.confirmDelete' : 'confirm.deleteWorld', { name }))) {
                    erase.mutate({ id, browser: source === 'browser' })
                  }
                }}>{t(folder ? 'worldData.detach' : 'action.deleteWorld')}</button>}
            </div>
          </div>
          {showBranches && <WorldBranches key={id} world={id} panelId={panelId} readOnly={staticMode && source !== 'browser'} busy={busy}
            remove={branch => {
              if (window.confirm(t('branches.confirm', { world: name, branch }))) eraseBranch.mutate({ world: id, branch })
            }} />}
        </li>
      })}
    </ul> : !loading && !catalog.error && !projects.isError &&
      <p className="py-6 text-gray-400">{t(staticMode ? 'status.noWorldsStatic' : 'status.noWorlds')}</p>}
    {bytes !== undefined && bytes > 0 && <p className="mt-4 text-sm text-gray-400">{t('worldData.usage', { size: `${size} MB` })}</p>}
  </div>
}
