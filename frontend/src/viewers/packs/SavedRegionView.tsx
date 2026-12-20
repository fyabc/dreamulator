import { useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import RegionElevationDownload from '../../components/map/RegionElevationDownload'
import SaveProjectResult, { projectButton } from '../../components/projects/SaveProjectResult'
import { elevationSource, openProjectRaster, type ElevationSource, type ProjectLayer } from '../../projects/elevationProject'
import { getProject, projectKey, projectRegionPath, worldDataPath } from '../../projects/projectStore'
import { downloadBlob } from '../../utils/downloadBlob'
import type { LonLat } from '../map/utils/mapCoords'
import PackMap from './PackMap'
import PackStatusBar from './PackStatusBar'
import ProbePanel from './ProbePanel'
import RegionMapWorkspace from './RegionMapWorkspace'
import RegionLayerPanel, { RegionFieldLegend } from './RegionLayerPanel'
import { RegionDataSourceSelect } from './RegionResultSelector'
import { currentBrowserRefinement, matchingBrowserRegionResults } from './browserRegionResults'
import { useRegionContext } from './useRegionContext'
import RegionElevationLegend from './RegionElevationLegend'
import { terrainConditionSide } from './terrainConditions'
import type { RegionPackBaseLayer } from './regionPackLayers'
import { rasterTier } from '../map/elevationSource'
import TerrainCompute, { type BrowserTerrainResult } from './TerrainCompute'
import { useElevationPreview } from './useElevationPreview'
import { useBrowserRegionConditions } from './useBrowserRegionConditions'
import { useRegionElevation, type ElevationInput } from './useRegionElevation'
import { useSettlements } from '../map/useSettlements'
import { useMapDisplaySettings } from '../../stores/mapDisplaySettings'

const focusReturn = (node: HTMLAnchorElement | null) => node?.focus({ preventScroll: true })

export default function SavedRegionView({ projectId, layerId, branch }: {
  projectId: string
  layerId: string | null
  branch: string | null
}) {
  const { t } = useTranslation('worlds', { keyPrefix: 'worldData' })
  const { t: map } = useTranslation('map')
  const project = useQuery({ queryKey: projectKey(projectId), queryFn: () => getProject(projectId),
    enabled: Boolean(projectId && layerId), retry: false })
  const layer = project.data?.layers.find((item) => item.id === layerId)
  const source = layer && elevationSource(project.data?.layers ?? [], layer)
  const backTo = projectId ? worldDataPath(projectId, branch) : '/worlds'
  const backLabel = projectId ? t('backToData') : map('packs.entry.openWorlds')

  const matches = source?.location ? matchingBrowserRegionResults(project.data, source.location, source.frame.window) : undefined
  if (layer && source) return <SavedElevationMap projectId={projectId} layer={layer} source={source} branch={branch} matches={matches}
    browserWorld={project.data?.creationSnapshot && project.data.creationKind !== 'starter' ? true : undefined}
    backTo={backTo} backLabel={backLabel} />

  return <RegionMapWorkspace backTo={backTo} backLabel={backLabel} backRef={focusReturn}>
    {projectId && layerId && project.isPending ? <p role="status" className="p-4 text-sm text-gray-300">{t('loading')}</p>
      : <p role="alert" className="p-4 text-sm text-gray-300">{t(project.isError ? 'unreadable' : 'layerUnavailable')}</p>}
  </RegionMapWorkspace>
}

function SavedElevationMap({ projectId, layer, source, branch, matches, browserWorld, backTo, backLabel }: {
  projectId: string
  layer: ProjectLayer
  source: ElevationSource
  branch: string | null
  matches?: ReturnType<typeof matchingBrowserRegionResults>
  browserWorld?: true
  backTo: string
  backLabel: string
}) {
  const { t } = useTranslation('worlds', { keyPrefix: 'worldData' })
  const { t: map } = useTranslation('map')
  const navigate = useNavigate()
  const [temporary, setTemporary] = useState<BrowserTerrainResult | null>(null)
  const [useTemporary, setUseTemporary] = useState(false)
  const [compare, setCompare] = useState(false)
  const [hover, setHover] = useState<LonLat | null>(null)
  const [pin, setPin] = useState<LonLat | null>(null)
  const [kmPerPx, setKmPerPx] = useState<number | undefined>(undefined)
  const [viewResetRevision, setViewResetRevision] = useState(0)
  const [graticule, setGraticule] = useState(0)
  const [showSettlements, setShowSettlements] = useState(true)
  const settlementMinTier = useMapDisplaySettings((state) => state.settlementMinTier)
  const settlementFunctions = useMapDisplaySettings((state) => state.settlementFunctions)
  const settlementLabels = useMapDisplaySettings((state) => state.settlementLabels)
  const settlementsQuery = useSettlements(source.location ? projectId : undefined,
    source.location?.branch ?? branch)
  const settlementDoc = settlementsQuery.data && source.location && settlementsQuery.data.planet.id === source.location.planet
    ? settlementsQuery.data : null
  const availableSettlements = Boolean(settlementDoc?.settlements.length)
  const { window, min, max, sea, sourceStepKm } = source.frame
  const span = window.extentKmX
  const sourceRaster = useQuery({ queryKey: ['project-raster', projectId, source.id], queryFn: () => openProjectRaster(source),
    retry: false, staleTime: Infinity, gcTime: 0 })
  const result = useQuery({ queryKey: ['project-raster', projectId, layer.id], queryFn: () => openProjectRaster(layer),
    enabled: layer.kind === 'elevation-result', retry: false, staleTime: Infinity, gcTime: 0 })
  const activeTemporary = useTemporary ? temporary : null
  const selected = activeTemporary?.raster ?? (layer.kind === 'elevation-result' ? result.data : sourceRaster.data)
  const displayed = (compare ? sourceRaster.data : selected) ?? null
  const preview = useElevationPreview(displayed, min, max, sea)
  const context = useRegionContext(source.location ? { world: projectId, ...source.location } : null, window, { min, max, sea })
  const input = useMemo<ElevationInput | null>(() => selected ? { kind: 'project-raster', raster: selected } : null, [selected])
  const exporter = useRegionElevation(input)
  const settings = activeTemporary ?? (layer.kind === 'elevation-result' ? layer.settings : null)
  const conditions = useBrowserRegionConditions(settings?.conditioning, { min, max, sea })
  // The layer named by a copied address is restored once; later picks rewrite it.
  const [searchParams, setSearchParams] = useSearchParams()
  const initialLayer = useRef(searchParams.get('layer'))
  useEffect(() => {
    const wanted = initialLayer.current
    if (wanted && wanted !== 'mapElevation') conditions.setSelected(wanted as RegionPackBaseLayer)
  }, [conditions.setSelected])
  const selectLayer = (id: RegionPackBaseLayer) => {
    conditions.setSelected(id)
    setSearchParams(previous => {
      const next = new URLSearchParams(previous)
      if (id === 'mapElevation') next.delete('layer')
      else next.set('layer', id)
      return next
    }, { replace: true })
  }

  const unreadable = sourceRaster.isError || result.isError
  const canRefine = layer.kind === 'elevation-source'
  const choices = matches?.map(({ layer }) => ({ name: layer.id, label: layer.name }))
  if (temporary) choices?.unshift({ name: currentBrowserRefinement, label: map('packs.results.currentBrowser') })
  return <RegionMapWorkspace backTo={backTo} backLabel={backLabel} backRef={focusReturn} subtitle={layer.name}
    sourceControl={choices?.length ? <RegionDataSourceSelect results={choices}
      current={activeTemporary ? currentBrowserRefinement : layer.kind === 'elevation-result' ? layer.id : ''} onChange={id => {
        if (id === currentBrowserRefinement || (!id && layer.id === source.id)) {
          setUseTemporary(Boolean(id))
          setCompare(false)
        } else {
          navigate(projectRegionPath(projectId, id || source.id, source.location?.branch))
        }
      }} /> : undefined}
    status={<PackStatusBar hover={hover} window={window} kmPerPx={kmPerPx}
      onResetView={() => setViewResetRevision(revision => revision + 1)}
      legend={conditions.layer
        ? <RegionFieldLegend layer={conditions.layer} raster={conditions.raster} palette={{ min, max, sea }} />
        : displayed ? <RegionElevationLegend min={min} max={max} sea={sea} /> : undefined} />}
    inspector={<ProbePanel point={pin ?? hover} window={window} original={sourceRaster.data}
      refined={settings ? selected : undefined} showingOriginal={compare || displayed === sourceRaster.data}
      fields={conditions.fields} active={conditions.active} source="grid" />}
    onClearPoint={pin ? () => setPin(null) : undefined}
    layers={<RegionLayerPanel notice={settings ? settings.conditioning ? settings.conditioning.climate ? undefined : 'elevationOnly' : 'missingGrid' : undefined}
      availableBase={conditions.available} value={conditions.active} onSelect={selectLayer}
      notes={{ elevationTier: map('source.raster', { tier: rasterTier(sourceRaster.data?.width ?? 0) }),
        gridSize: conditions.raster?.width ?? terrainConditionSide(span),
        runoffFallback: !settings?.conditioning?.climate }}
      settlements={availableSettlements
        ? { opacity: showSettlements ? 1 : 0, onChange: (opacity) => setShowSettlements(opacity > 0) }
        : undefined}
      graticule={{ opacity: graticule, onChange: setGraticule }} />}
    canRefine={canRefine} regionTools={<>
    <div className="space-y-1">
      <h2 className="break-words text-sm font-semibold text-gray-200">{layer.name}</h2>
      <p>{t('extent', { lat: window.centerLat, lon: window.centerLon, span, spanY: window.extentKmY, sea })}</p>
      {source.location && <p className="break-words">
        {t('location', { planet: source.location.planet, branch: source.location.branch ?? t('mainBranch') })}
      </p>}
      {selected && <p>{t('dimensions', { width: selected.width, height: selected.height })}</p>}
    </div>
    {source.original && <button type="button" className={projectButton}
      onClick={() => { if (source.original) downloadBlob(source.original.data, source.original.name) }}>{t('downloadSource')}</button>}
    {selected && exporter.ready && <RegionElevationDownload fixedSize defaultSize={null} sourceStepKm={span / selected.width} extentKm={span}
      downloadLabel={settings ? map('packs.compute.download') : undefined} exporting={exporter.exporting}
      failed={exporter.failed} onDownload={(_, format) => exporter.download(layer.name, null, format, {
        projection: window.projection, center_lat: window.centerLat, center_lon: window.centerLon, radius_km: window.radiusKm,
        ...(source.location?.climateResult && { climate_result: source.location.climateResult }),
        extent_km: { x: span, y: window.extentKmY }, sea_level_m: sea, pixel_size_m: span * 1000 / selected.width,
        ...(settings && { seed: settings.recipe.seed, processing_mode: settings.recipe.method,
          ...(settings.conditioning && { conditioning: settings.conditioning.climate ? 'climate' : 'elevation_only', td_grid: settings.conditioning }),
          model_manifest_sha256: settings.manifestSha256, source_native_spacing_km: settings.nativeSpacingKm,
          ...(settings.latentBatchSize && { latent_batch_size: settings.latentBatchSize }),
          decoder_residual_gain: settings.recipe.residualGain,
          ...(settings.recipe.method === 'blend' && { preserve_wavelength_km: settings.recipe.preserveKm }) }),
      })} />}
    {settings && <details className="rounded border border-space-border p-2">
      <summary className="cursor-pointer font-medium text-neon-cyan">{t('resultSettings')}</summary>
      <dl className="mt-2 grid grid-cols-2 gap-x-2 gap-y-1">
        <dt>{map('packs.compute.method.label')}</dt><dd>{map(`packs.compute.method.${settings.recipe.method}`)}</dd>
        <dt>{map('packs.compute.parameters.seed')}</dt><dd>{settings.recipe.seed}</dd>
        <dt>{map('packs.compute.method.nativeSpacing')}</dt><dd>{settings.nativeSpacingKm ?? map('packs.compute.method.unknown')}</dd>
        {settings.recipe.method === 'enhanced' && <><dt>{map('packs.compute.parameters.gain')}</dt><dd>{settings.recipe.residualGain}</dd></>}
        {settings.recipe.method === 'blend' && <><dt>{map('packs.compute.parameters.wavelength')}</dt><dd>{settings.recipe.preserveKm}</dd></>}
        <dt>{t('modelVersion')}</dt><dd className="break-all font-mono" title={settings.manifestSha256}>{settings.manifestSha256.slice(0, 12)}</dd>
      </dl>
    </details>}
    {activeTemporary && <SaveProjectResult result={activeTemporary} target={{ worldId: projectId, sourceId: source.id, branch }} />}
    {canRefine && <TerrainCompute browser={{ raster: sourceRaster.data ?? null, spanKm: span, spanKmY: window.extentKmY, seaLevel: sea,
      worldSource: browserWorld && source.location ? { world: projectId, window, browserWorld, ...source.location } : undefined,
      sourceRowSpacingKm: sourceStepKm, onResult: (result) => { setTemporary(result); setUseTemporary(true); setCompare(false) } }} />}
  </>}>
    {selected ? <PackMap window={window} base={conditions.layer ? conditions.preview : preview}
      loading={!!conditions.layer && !conditions.preview} context={context} rivers={null} graticuleOpacity={graticule}
      settlements={settlementDoc} settlementOpacity={showSettlements ? 1 : 0}
      settlementMinTier={settlementMinTier}
      settlementFunctions={settlementFunctions}
      settlementLabels={settlementLabels}
      pin={pin} onHover={setHover} onLockPoint={setPin}
      onScaleChange={setKmPerPx} viewResetRevision={viewResetRevision} />
      : <p role={unreadable ? 'alert' : 'status'} className="absolute inset-0 grid place-content-center p-4 text-center text-sm text-gray-400">
        {unreadable ? t('unreadable') : map('packs.loadingBase')}
      </p>}
  </RegionMapWorkspace>
}
