import { useRef, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { api, ApiError } from '../api/client'
import { isStaticMode } from '../api/mode'
import { worldBranchesKey } from '../api/worldBranches'
import { deleteProject, listProjects, projectKey, projectsKey, restoreWorld, worldDataPath, worldOverviewPath } from '../projects/projectStore'
import { heightmapMapPath } from '../projects/heightmapWorld'
import AtlasIcon from '../components/AtlasIcon'
import WorldSourceBadge from '../components/world/WorldSourceBadge'

const linkClass = 'atlas-tool-button min-h-11 text-sm focus-visible:outline focus-visible:outline-neon-cyan disabled:opacity-50'
const deleteClass = 'min-h-11 rounded px-3 text-sm text-red-300 hover:underline focus-visible:outline focus-visible:outline-red-300 disabled:opacity-50'

function WorldDescription({ id }: { id: string }) {
  const { data: description } = useQuery({
    queryKey: ['world', id],
    queryFn: () => api.getWorld(id),
    select: world => typeof world?.metadata?.description === 'string' ? world.metadata.description.trim() : '',
    retry: false,
  })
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
  const parents = new Set(items.map(branch => branch.parent))
  const overview = worldOverviewPath(world)

  return <div id={panelId} className="mt-2 border-l border-space-border pl-3 sm:pl-5">
    {branches.isPending && <p role="status" className="py-2 text-sm text-gray-300">{t('status.loading')}</p>}
    {branches.isError && <p role="alert" className="py-2 text-sm text-red-300">{t('branches.loadError')}</p>}
    {branches.isSuccess && items.length === 0 && <p className="py-2 text-sm text-gray-400">{t('branches.empty')}</p>}
    {items.length > 0 && <ul className="divide-y divide-space-border" aria-label={t('branches.toggle')}>
      {items.map(branch => {
        const search = new URLSearchParams({ branch: branch.name })
        const hasChildren = parents.has(branch.name)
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
          <div className="flex flex-wrap items-center gap-2 sm:w-80 sm:shrink-0">
            <Link to={`${overview}/map?${search}`} className={linkClass}>{t('action.openWorldMap')}</Link>
            <Link to={`${overview}?${search}`} className={linkClass}>{t('action.worldOverview')}</Link>
            {!readOnly && (hasChildren
              ? <span className="px-3 text-xs text-gray-400">{t('branches.hasChildren')}</span>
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
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const [expandedWorld, setExpandedWorld] = useState<string | null>(null)
  const importInput = useRef<HTMLInputElement>(null)
  const staticMode = isStaticMode()

  const catalog = useQuery({ queryKey: ['worlds'], queryFn: api.listWorlds })
  const projects = useQuery({ queryKey: projectsKey, queryFn: listProjects, enabled: staticMode, retry: false })
  const restore = useMutation({ mutationFn: async (file: File) => {
    const magic = new Uint8Array(await file.slice(0, 2).arrayBuffer())
    if (magic[0] === 31 && magic[1] === 139) return (await api.restoreBrowserCreation(file)).id
    const { readWorldBackup } = await import('../projects/worldDataArchive')
    const backup = await readWorldBackup(file)
    if (!backup.published && (catalog.data ?? await api.listWorlds()).some(id => id.toLowerCase() === backup.id.toLowerCase())) {
      throw new Error(t('worldData.collision'))
    }
    return restoreWorld(backup)
  }, onSuccess: async id => {
    await queryClient.invalidateQueries({ queryKey: projectsKey })
    navigate(worldOverviewPath(id))
  } })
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
      map: project.mapPlanet ? `${worldOverviewPath(project.id)}/map/${encodeURIComponent(project.mapPlanet)}`
        : project.hasMap ? heightmapMapPath(project.id) : null })),
    ...published.map(id => ({ id, name: id, source: 'catalog' as const, map: `${worldOverviewPath(id)}/map` })),
    ...(!catalog.isPending ? offline.map(project => ({ id: project.id, name: project.name,
      source: 'offline' as const, map: null })) : []),
  ]
  const busy = restore.isPending || erase.isPending || eraseBranch.isPending
  const bytes = projects.data?.reduce((total, project) => total + project.bytes, 0)
  const size = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 2 }).format((bytes ?? 0) / 1e6)
  const loading = catalog.isLoading || projects.isLoading

  return <div className="mx-auto min-h-screen max-w-5xl px-4 py-6 sm:px-6 sm:py-8">
    <header className="mb-5 flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-3xl font-bold text-neon-cyan">{t('title.list')}</h1>
      <div className="flex flex-wrap items-center gap-2">
        {staticMode && <>
          <button type="button" className={linkClass} disabled={busy} onClick={() => importInput.current?.click()}>
            {t('worldData.import')}
          </button>
          <input ref={importInput} type="file" hidden accept=".tar,.gz,.dreamulator" onChange={event => {
            const file = event.currentTarget.files?.[0]
            event.currentTarget.value = ''
            if (file && !busy) restore.mutate(file)
          }} />
        </>}
        <Link to="/new-world" className="atlas-primary text-sm">
          {t('action.newWorld')}
        </Link>
      </div>
    </header>
    {loading && <p role="status" className="mb-3 text-sm text-gray-300">{t('status.loading')}</p>}
    {restore.isPending && <p role="status">{t('worldData.saving')}</p>}
    {erase.isPending && <p role="status">{t('worldData.deleting')}</p>}
    {eraseBranch.isPending && <p role="status">{t('branches.deleting')}</p>}
    {catalog.error && <p role="alert" className="mb-3 text-sm text-red-300">{t('status.loadError')}: {catalog.error.message}</p>}
    {projects.isError && <p role="alert" className="mb-3 text-sm text-red-300">{t('worldData.unreadable')}</p>}
    {restore.error && <p role="alert" className="mb-3 text-sm text-red-300">{t('worldData.importFailed')} {restore.error.message}</p>}
    {erase.isError && <p role="alert" className="mb-3 text-sm text-red-300">{t('worldData.deleteFailed')}</p>}
    {eraseBranch.error && <p role="alert" className="mb-3 text-sm text-red-300">
      {eraseBranch.error instanceof ApiError
        ? t(`branches.errors.${eraseBranch.error.message}`, { defaultValue: t('branches.deleteFailed') })
        : t('branches.deleteFailed')}
    </p>}

    {entries.length > 0 ? <ul className="divide-y divide-space-border border-y border-space-border">
      {entries.map(({ id, name, source, map }) => {
        const overview = worldOverviewPath(id)
        const target = source === 'offline' ? worldDataPath(id) : overview
        const showBranches = source === 'catalog' && expandedWorld === id
        const panelId = `world-branches-${id}`
        return <li key={id} className="py-3">
          <div className="flex flex-col gap-x-5 gap-y-2 sm:flex-row sm:items-center">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <Link to={target} className="break-words font-semibold text-gray-100 hover:text-neon-cyan focus-visible:outline focus-visible:outline-neon-cyan">
                  {name}
                </Link>
                {source === 'catalog' && <button type="button" aria-expanded={showBranches}
                  aria-controls={showBranches ? panelId : undefined} aria-label={t('branches.forWorld', { world: name })}
                  onClick={() => setExpandedWorld(showBranches ? null : id)}
                  className="atlas-tool-button min-h-8 gap-1.5 px-2 text-sm focus-visible:outline focus-visible:outline-neon-cyan aria-expanded:!border-neon-cyan/60 aria-expanded:!text-neon-cyan">
                  {t('branches.toggle')}
                  <AtlasIcon name="chevronDown" className={`size-4 ${showBranches ? 'rotate-180' : ''}`} />
                </button>}
              </div>
              {staticMode && <WorldSourceBadge source={source === 'catalog' ? 'published' : source} />}
              {source === 'catalog' && <WorldDescription id={id} />}
            </div>
            <div className="flex flex-wrap items-center gap-2 sm:w-80 sm:shrink-0">
              {map && <Link className={linkClass} to={map}>{t('action.openWorldMap')}</Link>}
              {source !== 'offline' && <Link className={linkClass} to={overview}>{t('action.worldOverview')}</Link>}
              {source !== 'catalog' && <Link className={linkClass} to={worldDataPath(id)}>{t('worldData.title')}</Link>}
              {(!staticMode || source === 'browser') && <button type="button" className={deleteClass} disabled={busy}
                onClick={() => {
                  if (window.confirm(t(source === 'browser' ? 'worldData.confirmDelete' : 'confirm.deleteWorld', { name }))) {
                    erase.mutate({ id, browser: source === 'browser' })
                  }
                }}>{t('action.deleteWorld')}</button>}
            </div>
          </div>
          {showBranches && <WorldBranches key={id} world={id} panelId={panelId} readOnly={staticMode} busy={busy}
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
