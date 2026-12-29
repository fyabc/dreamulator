import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { WindowIndex, type WindowEntry } from '../../projects/windowIndex'
import type { PreviewReply, PreviewRequest, Source } from '../../projects/projectPreview.worker'
import type { ProjectInfo } from '../../projects/projectReader'
import AtlasIcon from '../AtlasIcon'

type Base = Extract<PreviewReply, { type: 'base' }>
type Local = Extract<PreviewReply, { type: 'window' }>
type Picker = Window & { showDirectoryPicker?: (options: { mode: 'read' }) => Promise<FileSystemDirectoryHandle> }
const errors = ['invalid', 'attachment', 'permission', 'unbuilt', 'inherited', 'limit', 'stale', 'legacy', 'unreadable']
const initial = new WindowIndex([], 1)

function position({ view }: WindowEntry) {
  return view.lat.toFixed(3) + '°, ' + view.lon.toFixed(3) + '°'
}

function CoverageMap({ base, index, choose, update }: {
  base: Base; index: WindowIndex; choose: (entry: WindowEntry) => void; update: (entries: WindowEntry[]) => void
}) {
  const node = useRef<HTMLDivElement>(null)
  const map = useRef<L.Map | null>(null)
  const onSelect = useRef(choose)
  useEffect(() => { onSelect.current = choose }, [choose])
  const { t } = useTranslation('worlds')
  useEffect(() => {
    const host = node.current!
    const url = URL.createObjectURL(base.image)
    const bounds = L.latLngBounds([-90, -180], [90, 180])
    const instance = L.map(host, { crs: L.CRS.Simple, attributionControl: false, zoomSnap: 0,
      trackResize: false, zoomAnimation: false,
      minZoom: -3, maxZoom: 10, maxBounds: bounds, maxBoundsViscosity: 1 })
    map.current = instance
    // StrictMode can dispose the first map before the image request starts.
    const frame = requestAnimationFrame(() => L.imageOverlay(url, bounds).addTo(instance))
    instance.fitBounds(bounds)
    instance.setMinZoom(instance.getZoom())
    const observer = new ResizeObserver(() => {
      const full = instance.getZoom() === instance.getMinZoom()
      instance.setMinZoom(-3)
      instance.invalidateSize({ animate: false })
      const min = instance.getBoundsZoom(bounds)
      if (full) instance.fitBounds(bounds, { animate: false })
      instance.setMinZoom(min)
    })
    observer.observe(host)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      instance.remove()
      map.current = null
      URL.revokeObjectURL(url)
    }
  }, [base])
  useEffect(() => {
    const instance = map.current!
    const markers = L.layerGroup().addTo(instance)
    const refresh = () => {
      const b = instance.getBounds()
      const entries = index.visible(Math.max(-180, b.getWest()), b.getSouth(), Math.min(180, b.getEast()), b.getNorth())
      update(entries)
      markers.clearLayers()
      for (const entry of entries.slice(0, 80)) {
        L.circleMarker([entry.view.lat, entry.view.lon], { radius: 6, weight: 2, color: '#fff',
          fillColor: '#08756b', fillOpacity: 1 }).bindTooltip(position(entry))
          .on('click', () => onSelect.current(entry)).addTo(markers)
      }
    }
    refresh()
    instance.on('moveend', refresh)
    return () => { instance.off('moveend', refresh); markers.remove() }
  }, [base, index, update])
  return <div ref={node} aria-label={t('preview.global')} className="relative z-0 aspect-[2/1] w-full overflow-hidden rounded-lg"
    style={{ background: '#0a181e' }} />
}

function LocalImage({ result }: { result: Local }) {
  const ref = useRef<HTMLImageElement>(null)
  const { t } = useTranslation('worlds')
  useEffect(() => {
    const url = URL.createObjectURL(result.image)
    const frame = requestAnimationFrame(() => { ref.current!.src = url })
    return () => { cancelAnimationFrame(frame); URL.revokeObjectURL(url) }
  }, [result])
  return <>
    <img ref={ref} alt={t('preview.local')} className="mx-auto max-h-72 rounded-lg object-contain" />
    <p className="mt-2 text-xs text-space-muted">{t('preview.range', {
      low: Math.round(result.low), high: Math.round(result.high), step: result.spacing.toFixed(1),
    })}</p>
  </>
}

function Reader({ source }: { source: Source }) {
  const { t } = useTranslation('worlds')
  const worker = useRef<Worker | null>(null)
  const [info, setInfo] = useState<ProjectInfo>()
  const [planet, setPlanet] = useState('')
  const [branch, setBranch] = useState('')
  const [busy, setBusy] = useState(true)
  const [progress, setProgress] = useState(0)
  const [error, setError] = useState('')
  const [base, setBase] = useState<Base>()
  const [index, setIndex] = useState(initial)
  const [visible, setVisible] = useState<WindowEntry[]>([])
  const [entry, setEntry] = useState<WindowEntry>()
  const [skipped, setSkipped] = useState(0)
  const [reused, setReused] = useState(0)
  const [unreadable, setUnreadable] = useState(0)
  const [parent, setParent] = useState('')
  const [result, setResult] = useState<Local>()
  const [loading, setLoading] = useState(false)
  const [limit, setLimit] = useState(80)
  const updateVisible = useCallback((entries: WindowEntry[]) => {
    setVisible(entries)
    setLimit(80)
  }, [])
  const choose = useCallback((item: WindowEntry) => {
    if (!loading) setEntry(item)
  }, [loading])
  useEffect(() => {
    const reader = new Worker(new URL('../../projects/projectPreview.worker.ts', import.meta.url), { type: 'module' })
    worker.current = reader
    let radius = 0
    reader.onmessage = ({ data }: MessageEvent<PreviewReply>) => {
      switch (data.type) {
        case 'info':
          setInfo(data.info)
          setPlanet(data.info.planets[0])
          reader.postMessage({ type: 'map', planet: data.info.planets[0], branch: '' } satisfies PreviewRequest)
          break
        case 'base': radius = data.radius; setBase(data); break
        case 'progress': setProgress(data.count); break
        case 'index':
          setBusy(false)
          setParent(data.parent)
          setSkipped(data.skipped - data.unreadable)
          setUnreadable(data.unreadable)
          setReused(data.reused)
          setIndex(new WindowIndex(data.entries, radius))
          break
        case 'window': setResult(data); setLoading(false); break
        case 'error':
          setBusy(false)
          setLoading(false)
          setError(errors.includes(data.code) ? data.code : data.stage === 'window' ? 'projection' : 'invalid')
          break
      }
    }
    reader.onerror = () => { setError('invalid'); setBusy(false); setLoading(false) }
    reader.postMessage({ type: 'open', source } satisfies PreviewRequest)
    return () => { reader.terminate(); worker.current = null }
  }, [source])
  function change(p: string, b: string, full = false) {
    setReused(0); setUnreadable(0)
    setPlanet(p); setBranch(b); setError(''); setBase(undefined); setIndex(initial)
    setSkipped(0); setEntry(undefined); setResult(undefined); setVisible([]); setParent('')
    setBusy(true); setProgress(0)
    worker.current?.postMessage({ type: 'map', planet: p, branch: b, full } satisfies PreviewRequest)
  }
  useEffect(() => {
    if (!entry) return
    const runtime = new URL(import.meta.env.BASE_URL + __PLAYGROUND_RUNTIME_PATH__, document.baseURI).href
    setResult(undefined)
    setError('')
    setLoading(true)
    worker.current?.postMessage({ type: 'window', digest: entry.digest, runtime } satisfies PreviewRequest)
  }, [entry])
  return <div className="mt-4 border-t border-space-border pt-4">
    {info && <div className="mb-3 flex flex-wrap items-center gap-2">
      <strong className="mr-auto break-all text-base">{info.id}</strong>
      {info.seed !== null && <span className="text-xs text-space-muted">{t('preview.seed', { seed: info.seed })}</span>}
      <select className="atlas-tool-button max-w-full" aria-label={t('preview.planet')} value={planet}
        disabled={busy || loading} onChange={e => change(e.target.value, branch)}>
        {info.planets.map(p => <option key={p}>{p}</option>)}
      </select>
      <select className="atlas-tool-button max-w-full" aria-label={t('preview.branch')} value={branch}
        disabled={busy || loading} onChange={e => change(planet, e.target.value)}>
        {info.branches.map(b => <option key={b} value={b}>{b || t('label.baseWorld')}</option>)}
      </select>
      <button className="atlas-tool-button" disabled={busy || loading} onClick={() => change(planet, branch)}>{t('preview.refresh')}</button>
      {parent && <button className="atlas-tool-button" disabled={busy || loading}
        title={t('preview.verifyHelp')} onClick={() => change(planet, branch, true)}>{t('preview.verify')}</button>}
    </div>}
    {unreadable > 0 && <p className="mb-3 text-sm text-amber-300" role="alert">{t('preview.unreadable', { count: unreadable })}</p>}
    {error && <p className="mb-3 text-sm text-space-error" role="alert">{t('preview.errors.' + error)}</p>}
    {busy && <p role="status" className="mb-3 text-sm text-space-muted">
      {base ? t('preview.indexing', { count: progress }) : t('library.loadingMap')}</p>}
    {base && <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_17rem]">
      <div className="min-w-0">
        <CoverageMap base={base} index={index} choose={choose} update={updateVisible} />
        <p className="mt-2 text-xs text-space-muted">{t('preview.summary', { width: base.width, height: base.height })} {parent && t('preview.root', { hash: parent.slice(0, 12) })}</p>
        {parent && !busy && index.entries.length > 0 && <p className="mt-1 text-xs text-space-muted">
          {t('preview.indexSummary', { count: reused, checked: index.entries.length - reused })}
        </p>}
        {skipped > 0 && <p className="mt-2 text-xs text-amber-300">{t('preview.skipped', { count: skipped })}</p>}
      </div>
      <section className="min-w-0">
        <h3 className="mb-2 font-medium">{t('preview.windows', { count: visible.length, total: index.entries.length })}</h3>
        {!busy && !visible.length && !error && !unreadable && !skipped && <p className="text-sm text-space-muted">{t(index.entries.length ? 'preview.pan' : 'preview.noWindows')}</p>}
        <div className="max-h-44 space-y-1 overflow-auto">
          {visible.slice(0, limit).map(item => <button key={item.digest} type="button"
            onClick={() => choose(item)} disabled={loading} aria-pressed={item === entry}
            className="block w-full rounded-md bg-space-surface px-3 py-2 text-left text-sm hover:bg-space-active aria-pressed:text-neon-cyan">
            {position(item)} · {item.tier}
            <span className="block text-xs text-space-muted">{item.view.span_km} × {item.view.span_km_y} km · {item.digest.slice(0, 9)}</span>
          </button>)}
        </div>
        {visible.length > limit && <button className="atlas-tool-button mt-1" onClick={() => setLimit(n => n + 80)}>{t('preview.zoom')}</button>}
        {entry && <div className="mt-3">
          <p className="mb-2 text-xs text-space-muted">{position(entry)} · {t(entry.water_mode === 'simple' ? 'preview.simple' : entry.water_mode === 'display' ? 'preview.display' : 'preview.recorded')}
            {entry.fallback && t('preview.fallback', { tier: entry.requested_tier })}</p>
          {loading && <p role="status" className="text-sm">{t('preview.projecting')}</p>}
          {result?.digest === entry.digest && <LocalImage result={result} />}
        </div>}
      </section>
    </div>}
  </div>
}

export default function ProjectPreview({ close }: { close: () => void }) {
  const { t } = useTranslation('worlds')
  const dialog = useRef<HTMLDialogElement>(null)
  const file = useRef<HTMLInputElement>(null)
  const [source, setSource] = useState<Source>()
  const [attempt, setAttempt] = useState(0)
  const [denied, setDenied] = useState(false)
  const supported = !!(window as Picker).showDirectoryPicker
  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [])
  function open(input: Source) {
    setSource(input)
    setAttempt(n => n + 1)
    setDenied(false)
  }
  async function folder() {
    try { open(await (window as Picker).showDirectoryPicker!({ mode: 'read' })) }
    catch (e) { if (!(e instanceof DOMException && e.name === 'AbortError')) setDenied(true) }
  }
  return <dialog ref={dialog} onCancel={close} aria-label={t('preview.title')}
    className="m-auto max-h-[92dvh] w-[min(95vw,1080px)] rounded-xl border border-space-border bg-space-panel p-4 text-space-text shadow-2xl backdrop:bg-black/65 sm:p-6">
    <header className="flex items-center justify-between gap-3">
      <h2 className="text-lg font-semibold">{t('preview.title')} · {t('preview.readonly')}</h2>
      <button type="button" className="atlas-tool-button" aria-label={t('preview.close')} onClick={close}><AtlasIcon name="close" /></button>
    </header>
    <p className="my-3 text-sm leading-relaxed text-space-muted">{t(supported ? 'preview.help' : 'preview.unsupported')}</p>
    <div className="flex flex-wrap gap-2">
      {supported && <button type="button" className="atlas-primary" onClick={folder}>
        <AtlasIcon name="folder" className="size-4" />{t('preview.folder')}</button>}
      <button type="button" className="atlas-tool-button" onClick={() => file.current?.click()}>{t('preview.backup')}</button>
      <input hidden type="file" ref={file} accept=".tar,.dreamulator,.tar.gz" onChange={e => {
        const item = e.target.files?.[0]
        if (item) open(item)
        e.target.value = ''
      }} />
    </div>
    {denied && <p role="alert" className="mt-3 text-sm text-space-error">{t('preview.errors.permission')}</p>}
    {source && <Reader key={attempt} source={source} />}
  </dialog>
}
