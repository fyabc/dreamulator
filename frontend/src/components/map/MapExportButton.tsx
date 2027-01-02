import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { api } from '../../api/client'
import { isStaticMode } from '../../api/mode'
import { confirmDownload, tutorialBuildId, tutorialMilestone, useWorkflowTutorial } from '../../tutorial/tutorialProgress'
import { downloadBlob } from '../../utils/downloadBlob'
import { prepareClimateRaster } from '../../viewers/map/climateDownscale'
import { exportLayers, exportWidths, importLayerRequest, layerRequest, webLayer,
  type ExportLayer, type ExportReply, type ExportRequest, type MapRenderJob } from '../../viewers/map/mapExport'
import { scalarValue } from '../../viewers/map/scalarLayers'
import { SETTLEMENT_FUNCTION_COLORS, settlementTierRank } from '../../viewers/map/settlementLayer'
import type { PlanetViewState } from '../../viewers/map/usePlanetViewState'
import { useSettlements } from '../../viewers/map/useSettlements'
import { meshTextureDimensions } from '../../viewers/map/elevationSource'
import useCellIdMap from '../../viewers/map/useCellIdMap'
import { useExportDialog } from './useExportDialog'
import AtlasIcon from '../AtlasIcon'

type Props = { world: string; vs: PlanetViewState; trial: boolean }

export default function MapExportButton(props: Props) {
  const { t } = useTranslation('map')
  const dialog = useExportDialog('map')
  const trigger = useRef<HTMLButtonElement>(null)
  return <>
    <button type="button" ref={trigger} className="atlas-tool-button gap-2 text-sm" data-testid="map-export" data-tutorial-anchor="exportMap"
      onClick={dialog.show}>
      <AtlasIcon name="download" className="size-4" />{t('mapExport.title')}
    </button>
    {dialog.open && createPortal(<ExportDialog {...props} linked={dialog.linked} close={() => {
      dialog.close()
      trigger.current?.focus()
    }} />, document.body)}
  </>
}

function ExportDialog({ world, vs, trial, linked, close }: Props & { linked: boolean; close: () => void }) {
  const { t } = useTranslation('map')
  const dialog = useRef<HTMLDialogElement>(null)
  const task = useRef<Worker | null>(null)
  const [progress, setProgress] = useState(0)
  const [notice, setNotice] = useState('')
  const [pending, setPending] = useState<{ ids: ExportLayer[]; width: number } | null>(null)
  const [reading, setReading] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const { selectedPlanet, selectedBranch, nativeTerrain, cvtMesh, activeMainLayer } = vs
  // The viewport may use a smaller GPU texture. Export sampling depends only on map metadata.
  const meshTextureSize = meshTextureDimensions(vs.meta)
  const { t: guide } = useTranslation('tutorial')
  const tutorial = useWorkflowTutorial(({ progress }) => !trial && !!progress && progress.world === world &&
    (progress.branch ?? null) === (selectedBranch ?? null) && (!progress.planet || progress.planet === selectedPlanet) &&
    ['map', 'explore', 'export', 'backup'].includes(progress.step) && (!progress.tour || progress.tour === 'workflow'))
  const zipRequested = useWorkflowTutorial(({ progress }) => tutorial ? progress?.pendingZip : undefined)
  const [width, setWidth] = useState(() => zipRequested && exportWidths.some(w => w === zipRequested.width)
    ? zipRequested.width : 2048)
  const updateGuide = useWorkflowTutorial(state => state.update)
  const query = useSettlements(world, selectedBranch, !trial && vs.meta?.static_layers?.settlements !== false)
  const settlements = query.data?.planet.id === selectedPlanet ? query.data.settlements : undefined
  const cube = vs.cubeTerrain.cube
  const surface = vs.surfaceTexture?.image
  const fields = useMemo(() => {
    const result = new Set<ExportLayer>()
    if (nativeTerrain && cvtMesh) {
      for (const field of ['temperature', 'precipitation', 'npp', 'agriculture'] as const) {
        if (cvtMesh.cells.some(c => Number.isFinite(scalarValue(field, c, nativeTerrain.seaLevelM)))) result.add(field)
      }
    }
    return result
  }, [nativeTerrain, cvtMesh])
  const available = (id: ExportLayer) => {
    if (id === 'shipping') return Boolean(query.data?.grid?.shipping_routes)
    if (id === 'roads' || id === 'districts') return Boolean(settlements?.length && query.data?.grid?.network_key)
    if (id === 'settlements') return Boolean(settlements?.length)
    if (id === 'satellite') return activeMainLayer === id && (!!cube?.surface || surface?.data instanceof Uint8Array)
    if (id === 'terrain' || id === 'landsea' || id === 'coast') return !!nativeTerrain
    return fields.has(id)
  }
  const [chosen, setChosen] = useState<ExportLayer[]>(() => {
    // World data links can arrive before the surface has finished loading.
    if (zipRequested) return zipRequested.ids.filter(id => exportLayers.includes(id))
    if (linked) return ['terrain']
    const current = exportLayers.find(id => id === activeMainLayer && available(id))
    return current ? [current] : []
  })
  const ids = chosen.filter(available)
  // Only scalar exports use an equirectangular sampling index.
  const needsIndex = ids.some(id => fields.has(id))
  const matchingIds = vs.meshTextureSize.width === meshTextureSize.width &&
    vs.meshTextureSize.height === meshTextureSize.height ? vs.cellIdMap : null
  const exportIds = useCellIdMap({ cvtMesh: needsIndex && !matchingIds ? cvtMesh : null, ...meshTextureSize })
  const cellIdMap = matchingIds ?? exportIds
  const waitingForIndex = needsIndex && !cellIdMap
  const busy = progress > 0
  const month = vs.displayingMonthly && vs.monthlyData ? vs.monthlyMonth + 1 : null
  const target = { world, branch: selectedBranch, planet: selectedPlanet! }
  const label = (id: ExportLayer) => {
    if (month != null && id === 'temperature') return t('mapExport.temperatureMonth', { month })
    if (month != null && id === 'precipitation') return t('mapExport.precipitationMonth', { month })
    return t(`mapExport.${id}`)
  }
  const base = [world, selectedBranch, selectedPlanet].filter(Boolean).join('-').replace(/[^\w.-]/g, '_')

  useEffect(() => {
    const modal = dialog.current!
    modal.showModal()
    return () => {
      task.current?.terminate()
      modal.close()
    }
  }, [])

  function stop(message = '') {
    task.current?.terminate()
    task.current = null
    setProgress(0)
    setNotice(message)
  }

  function applySettings(settings: { ids: ExportLayer[]; width: number }) {
    setWidth(settings.width)
    setChosen(settings.ids)
    setPending(null)
    setNotice(t('mapExport.applied'))
  }

  async function loadSettings(file: File) {
    setReading(true)
    setNotice('')
    try {
      if (file.size > 1024 * 1024) throw new Error('Oversized request')
      const result = importLayerRequest(JSON.parse(await file.text()), target, month, available)
      if ('error' in result) setNotice(t(`mapExport.${result.error}`, { layer: result.layer }))
      else if (result.changed) setPending(result)
      else applySettings(result)
    } catch {
      setNotice(t('mapExport.invalidRequest'))
    } finally {
      setReading(false)
    }
  }

  function saveSettings() {
    const json = JSON.stringify(layerRequest(target, width, ids, month), null, 2)
    downloadBlob(new Blob([json], { type: 'application/json' }), base + '-layers.json')
  }

  function start() {
    if (!ids.length || busy || waitingForIndex) return
    const buildId = tutorialBuildId()
    const fail = () => stop(t('mapExport.failed'))
    let index = 0
    function send() {
      const active = task.current
      void prepare(active).catch(() => { if (active === task.current) fail() })
    }
    async function prepare(active: Worker | null) {
      const id = ids[index]
      const metadata: ExportRequest['metadata'] = { ...webLayer(id, month), label: label(id) }
      let job: MapRenderJob
      if (id === 'shipping' || id === 'roads' || id === 'districts') {
        setProgress(index + 1)
        const layer = await api.getCivilizationLayer(world!, id, selectedBranch)
        if (task.current !== active) return
        if (!layer || layer.key !== query.data?.grid?.network_key || layer.schema !== id + '-v1') return fail()
        metadata.count = layer.schema === 'shipping-v1' ? layer.routes.length
          : layer.schema === 'roads-v1' ? layer.segments.length : layer.edges.length
        if (!metadata.count) return stop(t('mapExport.empty', { layer: label(id) }))
        job = { kind: 'network', layer }
      } else if (id === 'settlements') {
        job = { kind: id, markers: [...settlements!].sort((a, b) => settlementTierRank(a.tier) - settlementTierRank(b.tier)) }
        metadata.colors = SETTLEMENT_FUNCTION_COLORS
        metadata.count = settlements!.length
      } else if (id === 'satellite') {
        if (cube?.surface) {
          const { exportCubeSurface } = await import('../../viewers/map/cubeSurfaceExport')
          if (task.current !== active) return
          job = { kind: id, image: exportCubeSurface(cube, width) }
          metadata.elevation_face_pixels = cube.size
          metadata.simulation_face_cells = cube.surface.size
        } else {
          job = { kind: id, image: { width: surface!.width, height: surface!.height, data: surface!.data as Uint8Array } }
          metadata.source_pixels = [surface!.width, surface!.height]
        }
      } else if (id === 'terrain' || id === 'landsea' || id === 'coast') {
        job = { kind: id, terrain: nativeTerrain! }
        const { minM, maxM, seaLevelM, width: w, height } = nativeTerrain!
        Object.assign(metadata, { source_pixels: [w, height], scale_m: [minM, maxM], sea_level_m: seaLevelM })
        if (id !== 'terrain') metadata.palette = id === 'coast' ? '#141414' : '#ffffff'
      } else {
        const period = metadata.month == null ? null : metadata.month - 1
        const climate = prepareClimateRaster(id, cvtMesh!.cells, cellIdMap!, meshTextureSize.width, meshTextureSize.height,
          width, width / 2, nativeTerrain!.seaLevelM, nativeTerrain, period == null ? null : vs.monthlyData, period)
        if (!climate) return stop(t('mapExport.empty', { layer: label(id) }))
        job = { kind: 'scalar', climate }
        Object.assign(metadata, { scale: climate.scale, interpolation: 'spherical-climate-grid', cells: cvtMesh!.cells.length })
      }
      const request: ExportRequest = { job, width, index, count: ids.length, metadata,
        source: { ...target, radius_m: vs.planetRadiusM,
          source: vs.browserWorld ? 'browser' : isStaticMode() ? 'static' : 'api' },
        elevationFile: index > 0 && index === ids.length - 1 ? vs.elevationBlob : undefined,
        filename: String(index + 1).padStart(2, '0') + '-' + id + '.png' }
      setProgress(index + 1)
      task.current!.postMessage(request, job.kind === 'satellite' && cube?.surface ? [job.image.data.buffer] : [])
    }
    try {
      setNotice('')
      const worker = new Worker(new URL('../../viewers/map/mapExport.worker.ts', import.meta.url), { type: 'module' })
      task.current = worker
      worker.onerror = worker.onmessageerror = () => { if (task.current === worker) fail() }
      worker.onmessage = ({ data }: MessageEvent<ExportReply>) => {
        if (worker !== task.current) return
        try {
          if (data.status === 'next') {
            index++
            send()
          } else if (data.status === 'done') {
            downloadBlob(data.file, base + '-' + width + (ids.length === 1 ? '-' + ids[0] + '.png' : '-layers.zip'))
            if (!trial && ids.length > 1 && selectedPlanet) {
              tutorialMilestone({ type: 'zipRequested', ids, width, world, branch: selectedBranch, planet: selectedPlanet, buildId })
            }
            stop(t('mapExport.done'))
          } else if (data.status === 'empty') stop(t('mapExport.empty', { layer: label(ids[index]) }))
          else fail()
        } catch { fail() }
      }
      send()
    } catch { fail() }
  }

  return <dialog ref={dialog} role="dialog" aria-labelledby="map-export-title"
    className="m-auto max-h-[90dvh] w-[min(31rem,94vw)] overflow-y-auto rounded-xl border border-space-border bg-space-panel p-5 text-sm text-gray-200 shadow-xl backdrop:bg-black/60"
    onCancel={event => { event.preventDefault(); close() }}>
    <div className="flex items-center justify-between gap-3">
      <h2 id="map-export-title" className="text-lg font-semibold text-white">{t('mapExport.title')}</h2>
      <button type="button" className="atlas-tool-button size-9 text-lg" onClick={close} aria-label={t('mapExport.close')}>×</button>
    </div>
    {trial ? <p className="mt-3">{t('mapExport.trial')}</p> : <>
      {tutorial ? <div className="mt-3 space-y-2 rounded-lg border border-neon-cyan/30 bg-neon-cyan/5 p-3">
        <p className="text-sm leading-5">{guide(zipRequested ? 'zip.sent' : 'zip.hint')}</p>
        {zipRequested ? <button type="button" className="atlas-text-action" disabled={busy} onClick={() => {
          updateGuide(current => current && confirmDownload(current, 'layers'))
          close()
        }}>{guide('zip.confirm')}</button>
          : <button type="button" className="atlas-text-action" disabled={busy || reading || !!pending || !nativeTerrain}
            onClick={() => {
              setChosen(['terrain', 'coast'])
              setNotice('')
            }}>{guide('zip.choose')}</button>}
      </div> : <p className="mt-1 text-xs leading-5 text-gray-400">{t('mapExport.hint')}</p>}
      <fieldset disabled={busy || reading || !!pending} className="mt-4 grid grid-cols-2 gap-2">
        <legend className="mb-2 font-semibold">{t('mapExport.layers')}</legend>
        {exportLayers.map(id => <label key={id} className={'flex min-h-11 items-center gap-2 rounded-lg border px-2.5 py-2 ' +
          (!available(id) ? 'border-space-border opacity-50' : ids.includes(id)
            ? 'cursor-pointer border-neon-cyan/60 bg-neon-cyan/10' : 'cursor-pointer border-space-border hover:bg-space-surface')}>
          <input type="checkbox" value={id} checked={ids.includes(id)} disabled={!available(id)} className="accent-neon-cyan"
            onChange={e => { setNotice(''); setChosen(e.target.checked ? [...ids, id] : chosen.filter(item => item !== id)) }} />
          <span>{label(id)}{id === 'satellite' && available(id) &&
            <span className="ml-1 text-xs text-gray-400">{cube?.surface
              ? t('mapExport.faceSize', { size: cube.size }) : `${surface?.width} px`}</span>}</span>
        </label>)}
      </fieldset>
      <div className="mt-2 text-xs leading-5 text-gray-400">
        {(waitingForIndex || vs.meshLoading || query.isLoading) ? t('mapExport.loading') : t('mapExport.sources')}
        {query.isError && <button className="ml-2 text-neon-cyan" onClick={() => void query.refetch()}>{t('mapExport.retry')}</button>}
      </div>
      <label className="mt-4 flex items-center justify-between border-t border-space-border pt-4">{t('mapExport.size')}
        <select disabled={busy || reading || !!pending} className="rounded border border-space-border bg-space-surface px-2 py-1.5" value={width}
          onChange={e => { setNotice(''); setWidth(Number(e.target.value)) }}>
          {exportWidths.map(w => <option key={w} value={w}>{w} × {w / 2} px</option>)}
        </select>
      </label>
      <details hidden={!!pending} className="mt-3 text-xs text-gray-300">
        <summary className="cursor-pointer py-1">{t('mapExport.settings')}</summary>
        <p className="my-2 leading-5">{t('mapExport.settingsHint')}</p>
        <div className="flex flex-wrap gap-3 text-neon-cyan">
          <button disabled={busy || reading || !ids.length} onClick={saveSettings}>{t('mapExport.saveSettings')}</button>
          <button disabled={busy || reading} onClick={() => input.current?.click()}>{t('mapExport.loadSettings')}</button>
          <input hidden type="file" ref={input} accept=".json,application/json" onChange={e => {
            const file = e.target.files?.[0]
            if (file) void loadSettings(file)
            e.target.value = ''
          }} />
        </div>
      </details>
      {pending && <div className="mt-2 rounded bg-space-surface p-3 text-xs leading-5" role="alert">
        <p>{pending.ids.map(label).join(' · ')} · {pending.width} × {pending.width / 2}</p>
        <p>{t('mapExport.changeRender')}</p>
        <div className="mt-2 flex gap-4">
          <button className="text-neon-cyan" onClick={() => applySettings(pending)}>{t('mapExport.useWeb')}</button>
          <button autoFocus onClick={() => setPending(null)}>{t('mapExport.keep')}</button>
        </div>
      </div>}
      <p hidden={!!pending} role="status" className="my-3 text-xs leading-5 text-gray-300">{busy
        ? t('mapExport.progress', { index: progress, total: ids.length, layer: label(ids[progress - 1]) })
        : notice || t('mapExport.format')}</p>
      <div className={pending ? 'hidden' : 'flex flex-wrap items-center justify-end gap-2'}>
        {vs.elevationBlob && nativeTerrain && <button className="mr-auto text-xs text-neon-cyan" disabled={busy}
          title={t('mapExport.range', { min: nativeTerrain.minM, max: nativeTerrain.maxM })}
          onClick={() => downloadBlob(vs.elevationBlob!, base + '-elevation.png')}>{t('mapExport.height')}</button>}
        {busy ? <button className="atlas-tool-button" onClick={() => stop()}>{t('mapExport.cancel')}</button>
          : <button className="rounded-lg bg-neon-cyan px-2 py-2 font-semibold text-gray-950 disabled:opacity-40 sm:px-4"
            disabled={waitingForIndex || reading || !!pending || !ids.length || typeof OffscreenCanvas === 'undefined'} onClick={start} data-testid="export-download">
            {ids.length > 1 && zipRequested ? guide('zip.retry', { count: ids.length })
              : ids.length > 1 ? t('mapExport.zip', { count: ids.length }) : t('mapExport.png')}
          </button>}
      </div>
      {typeof OffscreenCanvas === 'undefined' && <p>{t('mapExport.unsupported')}</p>}
    </>}
  </dialog>
}
