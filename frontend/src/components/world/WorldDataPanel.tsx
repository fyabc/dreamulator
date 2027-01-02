import DirectoryTransfer from './DirectoryTransfer'
import { WorldImportButton, WorldImportStatus } from './WorldArchiveImport'
import { useWorldImport } from './useWorldImport'
import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import AtlasIcon from '../AtlasIcon'
import { isStaticMode } from '../../api/mode'
import BrowserBackupButton, { BrowserBackupScope } from './BrowserBackupButton'
import { mapExportPath } from '../../projects/worldRoutes'
import { elevationSource, projectBytes } from '../../projects/elevationProject'
import { deleteProject, getProject, projectKey, projectRegionPath, projectsKey, publishedWorld, removeProjectLayer, updateProject } from '../../projects/projectStore'
import WorldStorageNotice from './WorldStorageNotice'
import SavedClimateTrials from './SavedClimateTrials'

export default function WorldDataPanel({ id, published, publishedAvailable, planets, branch, snapshotHost, loadingMaps }: {
  planets: string[]
  branch: string | null
  snapshotHost: (node: HTMLDivElement | null) => void
  loadingMaps: boolean
  id: string
  published: boolean
  publishedAvailable: boolean
}) {
  const { t, i18n } = useTranslation('worlds', { keyPrefix: 'worldData' })
  const { t: label } = useTranslation('worlds')
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [search] = useSearchParams()
  const packing = useIsMutating({ mutationKey: ['world-backup', id] }) > 0
  const staticMode = isStaticMode()
  const query = useQuery({ queryKey: projectKey(id), queryFn: () => getProject(id), retry: false })
  const remove = useMutation({ mutationFn: (layerId: string) => updateProject(id, (world) => removeProjectLayer(world, layerId)),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: projectsKey }) })
  const removeDraft = useMutation({ mutationFn: (draftId: string) => updateProject(id, project => ({ ...project,
    temperatureDrafts: project.temperatureDrafts?.filter(draft => draft.id !== draftId),
  })), onSuccess: () => queryClient.invalidateQueries({ queryKey: projectsKey }) })
  const restore = useWorldImport(staticMode ? undefined : id)
  const erase = useMutation({ mutationFn: () => deleteProject(id), onSuccess: async () => {
    if (!published) navigate('/worlds')
    await queryClient.invalidateQueries({ queryKey: projectsKey })
  } })
  const world = query.data ?? (published && query.isSuccess ? publishedWorld(id) : null)
  const busy = remove.isPending || removeDraft.isPending || erase.isPending || restore.isPending || packing
  const layerPath = (layerId: string) => projectRegionPath(id, layerId, search.get('branch'))

  if (query.isPending) return <p role="status">{t('loading')}</p>
  const hasLayers = !!world?.layers.length
  const mapAssets = (
    <section aria-labelledby="map-assets-heading" className="overview-panel flex flex-col gap-3">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="map-assets-heading" className="overview-heading"><AtlasIcon name="layers" />{t('mapAssets')}</h2>
        <span className="font-mono text-xs text-space-muted">PNG · ZIP</span>
      </header>
      <p className="text-sm leading-relaxed text-space-muted">{t('assetsHelp')}</p>
      <div className="mt-auto flex flex-wrap items-center gap-2 text-sm">
        {planets.map(planet => <Link key={planet} to={mapExportPath(id, planet, branch)}
          className="atlas-tool-button gap-2">
          <AtlasIcon name="download" className="size-4" />{label('map:mapExport.title')}
          {planets.length > 1 && <span className="break-all">{planet}</span>}
        </Link>)}
        {!planets.length && <p className="text-space-muted">{loadingMaps ? label('library.loadingMap')
          : t(published && !publishedAvailable ? 'publishedUnavailable' : hasLayers ? 'regionOnly' : 'noMap')}</p>}
      </div>
    </section>
  )
  if (!world || query.isError) {
    return <div className="grid gap-4 md:grid-cols-2">
      <section className="overview-panel space-y-3 text-sm leading-relaxed">
        <WorldStorageNotice query={query} />
        {!staticMode && <><p>{t('serverSnapshotHelp')}</p><div ref={snapshotHost} /></>}
      </section>
      {publishedAvailable && mapAssets}
    </div>
  }
  const drafts = world.temperatureDrafts ?? []
  const hasLocalData = !!world.creationSnapshot || hasLayers || drafts.length > 0 || (world.climateTrials?.length ?? 0) > 0
  const formatNumber = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 2 })
  const bytes = projectBytes(world)
  const size = formatNumber.format(bytes >= 1e6 ? bytes / 1e6 : bytes / 1e3)

  return <div className="space-y-5">
    <div className="grid gap-4 md:grid-cols-2">
      <section aria-labelledby="world-backup-heading" className="overview-panel flex flex-col gap-3">
        <header className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="world-backup-heading" className="overview-heading">
            <AtlasIcon name="folder" />{t(staticMode && published ? 'attachmentsTitle' : 'backup')}
          </h2>
          <span className="font-mono text-xs text-space-muted">{staticMode ? '.tar' : '.dreamulator.tar.gz'}</span>
        </header>
        <div className="space-y-1 text-sm leading-relaxed text-space-muted">
          {staticMode ? <BrowserBackupScope project={world} /> : <>
            <p>{label('build.snapshotScope')}</p>
            <p>{t('serverSnapshotHelp')}</p>
          </>}
        </div>
        {staticMode ? <div className="mt-auto flex flex-wrap items-center gap-2">
          {world.creationSnapshot && !world.published && <DirectoryTransfer move={!world.workingFolder} create={async () => world} disabled={busy} />}
          {hasLocalData && <BrowserBackupButton project={world} dataPage disabled={busy} />}
          <WorldImportButton restore={restore} disabled={busy} />
        </div> : <div className="mt-auto flex flex-wrap gap-2" ref={snapshotHost} />}
      </section>

      {mapAssets}
    </div>
    {staticMode && <WorldImportStatus restore={restore} />}

    <section aria-labelledby="browser-data-heading" className="space-y-4">
      <header className="space-y-1">
        <h2 id="browser-data-heading" className="text-xl font-semibold text-gray-100">{t('browserData')}</h2>
        <p className="text-sm text-gray-400">{t(world.workingFolder ? 'folderUsage' : 'usage', { size: `${size} ${bytes >= 1e6 ? 'MB' : 'kB'}` })}</p>
      </header>
      {world.creationSnapshot && <p className="text-sm text-gray-400">{t(world.creationKind === 'starter' ? 'storedSettings' : 'storedHeightmap')}</p>}
      {!staticMode && <div className="space-y-2 text-sm">
        <p className="text-space-muted">{t('publishedBackupHelp')}</p>
        <div className="flex flex-wrap items-center gap-2">
          {hasLocalData && <BrowserBackupButton project={world} disabled={busy} />}
          <label className="atlas-tool-button cursor-pointer gap-2 focus-within:outline">
            <AtlasIcon name="import" className="size-4" />{t(restore.isPending ? 'checking' : 'restoreHere')}
            <input type="file" accept=".tar" className="sr-only" disabled={busy} onChange={event => {
              const file = event.currentTarget.files?.[0]
              event.currentTarget.value = ''
              if (file) restore.mutate(file)
            }} />
          </label>
        </div>
        <WorldImportStatus restore={restore} />
        {restore.isSuccess && <p role="status" className="text-green-300">{t('restoredHere')}</p>}
      </div>}
      {!hasLocalData && <p className="text-sm text-gray-400">{t('noLayers')}</p>}
      {hasLayers && <div className="max-w-2xl space-y-3">
        <h3 className="text-sm font-medium text-gray-200">{t('layers')}</h3>
        <ul className="divide-y divide-space-border border-y border-space-border text-sm">
          {world.layers.map((layer) => {
            const source = elevationSource(world.layers, layer)
            const span = source?.frame.window.extentKmX
            const spanY = source?.frame.window.extentKmY
            const inUse = world.layers.some(other => other.kind === 'elevation-result' && other.sourceId === layer.id)
            return <li key={layer.id} className="flex items-center gap-2">
              <Link to={layerPath(layer.id)}
                className="flex min-h-11 min-w-0 flex-1 items-center justify-between gap-3 px-3 py-2.5 text-gray-200 hover:bg-space-surface focus-visible:bg-space-surface">
                <span className="min-w-0 space-y-1">
                  <span className="block break-words font-medium">{layer.name}</span>
                  <span className="block text-xs text-gray-400">{t(layer.kind === 'elevation-source' ? 'sourceLayer' : 'resultLayer')}
                    {span !== undefined && <> · {t('layerSpan', { span: formatNumber.format(span), spanY: formatNumber.format(spanY ?? span) })}</>}
                  </span>
                </span>
                <AtlasIcon name="arrow" className="size-4 text-neon-cyan" />
              </Link>
              <Link to={layerPath(layer.id) + '&export=region'} className="atlas-tool-button shrink-0 gap-1.5"
                title={label('map:regionExport.title')} aria-label={t('exportRegion', { name: layer.name })}>
                <AtlasIcon name="download" className="size-4" />
                <span className="hidden sm:inline">{label('map:regionExport.title')}</span>
              </Link>
              <button type="button" className="min-h-11 shrink-0 px-2 text-xs text-red-300 hover:underline disabled:text-gray-500 disabled:no-underline"
                disabled={busy || inUse} title={inUse ? t('sourceInUse') : undefined} aria-label={t('deleteLayerNamed', { name: layer.name })}
                onClick={() => { if (window.confirm(t('confirmLayerDelete', { name: layer.name }))) remove.mutate(layer.id) }}>{t('deleteLayer')}</button>
            </li>
          })}
        </ul>
        {remove.isError && <p role="alert" className="text-sm text-red-300">{t('deleteFailed')}</p>}
      </div>}
      {drafts.length > 0 && <div className="max-w-2xl space-y-2">
        <h3 className="text-sm font-medium text-gray-200">{t('temperatureDrafts')}</h3>
        <ul className="divide-y divide-space-border border-y border-space-border text-sm">
          {drafts.map(draft => <li key={draft.id} className="flex flex-wrap items-center gap-x-3 px-3 py-1">
            <div className="flex min-h-11 min-w-0 flex-1 basis-48 flex-col justify-center break-words py-1.5">
              {draft.source}
              <span className="text-xs text-gray-400">{draft.branch || t('rootBranch')} · {new Date(draft.updatedAt).toLocaleString(i18n.language)}</span>
            </div>
            <button type="button" className="min-h-11 px-2 text-red-300 hover:underline disabled:opacity-50" disabled={busy}
              aria-label={t('deleteDraftNamed', { name: draft.source })}
              onClick={() => { if (window.confirm(t('deleteDraftNamed', { name: draft.source }))) removeDraft.mutate(draft.id) }}>{t('deleteDraft')}</button>
          </li>)}
        </ul>
        {removeDraft.isError && <p role="alert" className="text-sm text-red-300">{t('deleteFailed')}</p>}
      </div>}
      {staticMode && !!world.climateTrials?.length && <SavedClimateTrials world={id} />}
    </section>
    {!staticMode && publishedAvailable && <SavedClimateTrials world={id} />}

    {(!published || hasLocalData) && <details className="space-y-3 border-t border-space-border pt-2 text-sm">
      <summary className="min-h-11 cursor-pointer content-center font-medium text-gray-300">{t('manageStorage')}</summary>
      <p className="max-w-2xl text-gray-400">{t(published ? 'clearHelp' : world.workingFolder ? 'detachHelp' : 'deleteWorldHelp', { name: world.name })}</p>
      <button type="button" className="min-h-11 rounded border border-space-border px-3 text-red-300 hover:border-red-300 disabled:opacity-50"
        disabled={busy} onClick={() => { if (window.confirm(t(published ? 'confirmClear' : world.workingFolder ? 'confirmDetach' : 'confirmDelete', { name: world.name }))) erase.mutate() }}>
        {t(published ? 'clear' : world.workingFolder ? 'detach' : 'deleteWorld')}
      </button>
      {erase.isError && <p role="alert" className="text-red-300">{t('deleteFailed')}</p>}
    </details>}
  </div>
}
