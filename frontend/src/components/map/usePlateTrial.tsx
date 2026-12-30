import { trialCellLimit } from '../../projects/worldCreation'
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import type { PlanetViewState } from '../../viewers/map/usePlanetViewState'
import type { PlateRequest } from '../../playground/plateTrial.worker'
import { plateTexture, type PlateLayer, type PlateResult } from '../../viewers/map/plateTrialDisplay'
import { downloadBlob } from '../../utils/downloadBlob'
import { LabStartButton } from '../../playground/LabStartButton'

function packGeometry(cells: PlanetViewState['voronoiCells']) {
  const columns: Record<string, ArrayBuffer> = {}
  const offsets = new Int32Array(cells.length + 1)
  for (const name of ['x', 'y', 'z', 'lon', 'lat', 'area_km2'] as const) {
    columns[name] = Float64Array.from(cells, cell => cell[name] ?? NaN).buffer
  }
  for (let i = 0; i < cells.length; i++) offsets[i+1] = offsets[i] + cells[i].neighbors.length
  const neighbors = new Int32Array(offsets[cells.length])
  for (let i = 0; i < cells.length; i++) neighbors.set(cells[i].neighbors, offsets[i])
  return { ...columns, offsets: offsets.buffer, neighbors: neighbors.buffer }
}

export function usePlateSession() {
  const [host, setHost] = useState<HTMLDivElement | null>(null)
  const worker = useRef<Worker | null>(null)
  const [stage, setStage] = useState('')
  const [error, setError] = useState('')
  const [result, setResult] = useState<PlateResult>()
  const [mode, setMode] = useState('auto')
  const [layer, setLayer] = useState<PlateLayer>('plates')
  const [opacity, setOpacity] = useState(76)
  const [regions, setRegions] = useState(0)
  const [preview, setPreview] = useState<Uint16Array>()
  const requested = useRef(0)
  useEffect(() => () => worker.current?.terminate(), [])

  function clear() {
    worker.current?.terminate()
    worker.current = null
    setStage('')
    setError('')
    setPreview(undefined)
    setResult(undefined)
    setRegions(0)
  }
  function start(vs: PlanetViewState) {
    const { meta, elevationBlob, cvtMesh } = vs
    if (!meta || !elevationBlob || !cvtMesh) return
    clear()
    setStage('runtime')
    setLayer('plates')
    const fail = (reason: string) => { clear(); setError(reason) }
    try {
      const w = new Worker(new URL('../../playground/plateTrial.worker.ts', import.meta.url), { type: 'module' })
      worker.current = w
      w.onerror = () => { if (worker.current === w) fail('failed') }
      w.onmessage = ({ data }) => {
        if (worker.current !== w) return
        if (data.error) { fail(data.error); return }
        if (data.stage) { setStage(data.stage); return }
        if (data.preview) {
          if (requested.current === data.regions) setPreview(new Uint16Array(data.preview))
          return
        }
        setStage('')
        if (data.zip) {
          downloadBlob(new Blob([data.zip], { type: 'application/zip' }), 'plate-candidates.zip')
          return
        }
        setPreview(undefined)
        setRegions(data.summary.regions)
        setResult(old => ({
          grid: old?.grid ?? new Uint32Array(data.grid), field: old?.field ?? new Float32Array(data.field),
          labels: new Uint16Array(data.labels), boundary: new Uint8Array(data.boundary), summary: data.summary,
        }))
      }
      const columns: Record<string, ArrayBuffer> = cvtMesh.grid
        ? { geometry: new TextEncoder().encode(JSON.stringify({ id: cvtMesh.grid.id, face_size: cvtMesh.grid.face_size,
            radius_km: cvtMesh.grid.radius_km, num_cells: cvtMesh.cells.length })).buffer }
        : packGeometry(cvtMesh.cells)
      const mapping = JSON.stringify({ mode: 'range', min_m: meta.elevation_min_m, max_m: meta.elevation_max_m, sea_level_m: meta.sea_level_m })
      const base = new URL(import.meta.env.BASE_URL, document.baseURI).href
      w.postMessage({ op: 'start', columns, base, mapping, mode, elevation: elevationBlob } satisfies PlateRequest, Object.values(columns))
    } catch { fail('failed') }
  }
  function cut(k: number, commit: boolean) {
    requested.current = k
    setRegions(k)
    if (k === result?.summary.regions) { setPreview(undefined); return }
    setLayer('plates')
    if (commit) setStage('adjust')
    worker.current?.postMessage({ op: commit ? 'adjust' : 'preview', regions: k } satisfies PlateRequest)
  }
  function save() {
    setStage('export')
    worker.current?.postMessage({ op: 'export' } satisfies PlateRequest)
  }
  return { host, setHost, stage, error, result, start, clear, cut, save, regions, preview,
    layer, setLayer, opacity, setOpacity, mode, setMode }
}
export const PlateSession = createContext<ReturnType<typeof usePlateSession> | null>(null)

export function usePlateTrial(vs: PlanetViewState, open: boolean, blocked: boolean) {
  const { t } = useTranslation('playground', { keyPrefix: 'geology' })
  const state = useContext(PlateSession)!
  const { host, result, stage, error, layer, opacity, preview, mode, regions } = state
  const summary = result?.summary
  const active = !!host && open && !blocked && !!vs.cvtMesh && !!vs.elevationBlob
  const texture = useMemo(() => active && result && layer !== 'original'
    ? plateTexture(result, layer, preview) : undefined, [active, result, layer, preview])
  useEffect(() => () => texture?.dispose(), [texture])
  const overlay = useMemo(() => texture ? { texture, opacity: opacity / 100 } : undefined, [texture, opacity])
  if (!host || !open) return {}
  const { meta, elevationDims, cvtMesh, elevationBlob, cursor } = vs
  const count = cvtMesh?.cells.length ?? 0
  const unavailable = blocked ? 'official' : !meta || !elevationBlob || !count ? 'missing'
    : elevationDims.w !== 2 * elevationDims.h || elevationDims.w > 8192 || count > trialCellLimit ? 'limit' : ''
  const pending = !!summary && summary.regions !== regions
  const cell = cursor && result ? result.grid[Math.min(1023, Math.max(0, Math.floor((90 - cursor.lat) / 180 * 1024))) * 2048 +
    Math.min(2047, Math.max(0, Math.floor((cursor.lon + 180) / 360 * 2048)))] : undefined
  const selected = result && cell != null && !pending && layer !== 'original' ? result.summary.plates[result.labels[cell]] : undefined
  const control = 'rounded-md border border-space-border bg-space-bg px-2 py-1.5 disabled:opacity-40'
  const panel = createPortal(<div data-plate-lab="" className="space-y-3 text-xs leading-relaxed text-gray-300">
    <div className="flex flex-wrap items-center gap-2"><strong className="text-sm text-gray-100">{t('title')}</strong>
      <span className="rounded bg-amber-300/10 px-1.5 text-amber-200">{t('experimental')}</span></div>
    <p>{t('intro')}</p>
    {unavailable ? <p className="text-amber-200">{t(unavailable)}</p> : <>
      {meta && <div className="rounded-lg border border-space-border bg-space-bg/50 px-3 py-2">
        <p>{t(meta.elevation_import || meta.browser_heightmap ? 'import' : 'source')} · {elevationDims.w} × {elevationDims.h} · {t('cells', { n: count.toLocaleString() })}</p>
        <p>{Math.round(meta.elevation_min_m)} … {Math.round(meta.elevation_max_m)} m · {t('sea')} {meta.sea_level_m} m</p>
      </div>}
      {!result && <><label className="flex items-center justify-between gap-2">{t('ocean')}
        <select className={control} disabled={!!stage} value={mode} onChange={e => state.setMode(e.target.value)}>
          {(['auto', 'full', 'backfill'] as const).map(v => <option key={v} value={v}>{t(v)}</option>)}
        </select></label>
        <p className="text-gray-400">{t('cost')}</p></>}
      {error && <p role="alert" className="text-amber-200">{t(error)}</p>}
      {!stage && !result && <LabStartButton label={t(error ? 'retry' : 'start')} onClick={() => state.start(vs)} />}
      {stage && <div className="flex items-center justify-between gap-2"><span className="text-neon-cyan" role="status">{t(stage)}</span>
        <button className={control} onClick={state.clear}>{t('cancel')}</button></div>}
      {summary && <><p className="text-neon-cyan">{t('answer', { n: summary.plates.length })} · {t(summary.variant)}</p>
        <fieldset disabled={!!stage} className="space-y-2">
          <div className="flex flex-wrap gap-1">{(['plates', 'boundary', 'strength', 'original'] as const).map(v =>
            <button key={v} className={control + ' aria-pressed:border-neon-cyan aria-pressed:text-neon-cyan'} aria-pressed={layer === v}
              disabled={pending} onClick={() => state.setLayer(v)}>{t(v)}</button>)}</div>
          {layer !== 'original' && <label className="flex items-center gap-2">{t('opacity')}
            <input className="min-w-0 flex-1 accent-teal-400" type="range" min="0" max="100" value={opacity}
              onChange={e => state.setOpacity(e.target.valueAsNumber)} />{opacity}%</label>}
          <div className="border-t border-space-border pt-2">
            <label>{t('granularity')}<input className="block w-full accent-teal-400" type="range"
              min={summary.minimum} max={Math.min(summary.maximum, 2 * summary.automatic)} value={regions}
              onChange={e => state.cut(e.target.valueAsNumber, false)} /></label>
            <div className="flex justify-between text-gray-400"><span>{t('coarse')}</span><span>{t('fine')}</span></div>
          </div>
          <p>{pending ? t('preview', { n: regions }) : t('explain')}</p>
          <div className="flex flex-wrap gap-2">
            <button className={control} disabled={!pending || !!stage} onClick={() => state.cut(regions, true)}>{t('apply')}</button>
            <button className={control} onClick={() => state.cut(summary.automatic, true)}>{t('restore')}</button>
          </div>
          {!pending && <div className="min-h-10 text-gray-400">{selected ? <>
            <p>{selected.id} · {Math.round(selected.area_km2).toLocaleString()} km² · {(100 * selected.area_share).toFixed(2)}%</p>
            <p>{t('center')} {selected.centroid_lat.toFixed(1)}°, {selected.centroid_lon.toFixed(1)}°</p>
          </> : t('inspect')}</div>}
          <div className="flex flex-wrap gap-2">
            <LabStartButton disabled={pending || !!stage} onClick={state.save} label={t('download')} />
            <button className={control} onClick={state.clear}>{t('clear')}</button>
          </div>
        </fieldset></>}
    </>}
    <p className="text-gray-400">{t('limits')}</p>
  </div>, host)
  return { overlay, panel }
}
