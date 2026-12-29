import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import type { SettlementRecord } from '../../api/settlements'
import { useExportDialog } from '../../components/map/useExportDialog'
import AtlasIcon from '../../components/AtlasIcon'
import { downloadBlob } from '../../utils/downloadBlob'
import type { MinecraftSource } from './minecraftExport'
import { settlementTierRank } from '../map/settlementLayer'
import {
  defaultShading, loadRegionRequest, regionDimensions, regionLayers, regionPoint, regionRequest, sizes,
  type RegionJob, type RegionLayer, type RegionReply,
} from './regionExport'

const MinecraftPanel = lazy(() => import('./MinecraftPanel'))
const TerrainPoster = lazy(() => import('./TerrainPoster'))

type Props = Omit<RegionJob, 'shading' | 'runtime' | 'elevation' | 'size' | 'ids' | 'labels' | 'markers' | 'palette'> & {
  elevation?: Exclude<RegionJob['elevation'], MessagePort> | ((size: number) => MessagePort) | null
  palette?: RegionJob['palette'] | null
  settlements?: SettlementRecord[]
  minecraft?: MinecraftSource
}

export default function RegionExportButton(props: Props) {
  const { t } = useTranslation('map')
  const dialog = useExportDialog('region')
  const trigger = useRef<HTMLButtonElement>(null)
  return <>
    <button ref={trigger} type="button" className="atlas-tool-button gap-2 text-sm" data-testid="region-export"
      onClick={dialog.show}>
      <AtlasIcon name="download" className="size-4" />{t('regionExport.title')}
    </button>
    {dialog.open && createPortal(<RegionDialog {...props} startMinecraft={dialog.minecraft} key={JSON.stringify([props.frame, props.origin])}
      close={() => { dialog.close(); trigger.current?.focus() }} />, document.body)}
  </>
}

function RegionDialog({ frame, origin, elevation, palette, settlements, masks, rivers, nativeSize, minecraft, startMinecraft, close }: Props & { startMinecraft: boolean; close: () => void }) {
  const { t } = useTranslation('map')
  const dialog = useRef<HTMLDialogElement>(null)
  const worker = useRef<Worker | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const [size, setSize] = useState(1024)
  const [shading, setShading] = useState(defaultShading)
  const [ids, setIds] = useState<RegionLayer[]>(['survey'])
  const [notice, setNotice] = useState('')
  const [mode, setMode] = useState<'sheet' | 'poster' | 'minecraft'>(startMinecraft ? 'minecraft' : 'sheet')
  const poster = mode === 'poster'
  const [busy, setBusy] = useState(false)
  const [reading, setReading] = useState(false)
  const markers = useMemo(() => (settlements ?? []).filter(point => {
    const { x, y } = regionPoint(point, frame, 1, 1)
    return x >= 0 && x < 1 && y >= 0 && y < 1
  }).sort((a, b) => settlementTierRank(a.tier) - settlementTierRank(b.tier)), [frame, settlements])
  const water = Boolean(masks || rivers?.segs.length)
  const available = regionLayers.filter(id => id === 'water' ? water : id !== 'settlements' || markers.length > 0)
  const labels = Object.fromEntries(regionLayers.map(id => [id, t(`regionExport.${id}`)])) as Record<RegionLayer, string>
  const base = [origin.world ?? origin.pack, frame.centerLat, frame.centerLon, 'region'].join('-').replace(/[^\w.-]/g, '_')
  const allowed = ids.length > 0 && ids.every(id => available.includes(id))
  const supported = typeof OffscreenCanvas !== 'undefined'
  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => { worker.current?.terminate(); worker.current = null; el.close() }
  }, [])

  function stop(message = '') {
    worker.current?.terminate()
    worker.current = null
    setBusy(false)
    setNotice(message)
  }

  async function load(file: File) {
    setReading(true)
    try {
      if (file.size > 1024 * 1024) throw new Error('Large request')
      const request = loadRegionRequest(JSON.parse(await file.text()), frame, origin, available)
      if (!request) throw new Error('Invalid settings')
      setSize(request.size)
      setShading(request.shading)
      setIds(request.ids)
      setNotice(t('mapExport.applied'))
    } catch {
      setNotice(t('regionExport.invalid'))
    } finally { setReading(false) }
  }

  function start() {
    if (!allowed || !palette || !elevation || busy || reading) return
    const fail = () => stop(t('mapExport.failed'))
    try {
      const task = new Worker(new URL('./regionExport.worker.ts', import.meta.url), { type: 'module' })
      worker.current = task
      task.onmessageerror = task.onerror = fail
      task.onmessage = ({ data }: MessageEvent<RegionReply>) => {
        if (task !== worker.current) return
        if (data.status === 'error') return fail()
        if (data.status === 'preparing') return setNotice(t('regionExport.preparing'))
        if (data.status === 'drawing') return setNotice(t('regionExport.drawing'))
        if (data.status === 'progress') {
          setNotice(t('regionExport.progress', { layer: labels[ids[data.index]] }))
          return
        }
        downloadBlob(data.file, base + (origin.water_mode ? '-'+origin.water_mode : '') + '-' + size + (ids.length === 1 ? '-' + ids[0] + '.png' : '-layers.zip'))
        stop(t('mapExport.done'))
      }
      setBusy(true)
      setNotice(t('mapExport.loading'))
      const source = typeof elevation === 'function' ? elevation(size) : elevation
      const runtime = new URL(import.meta.env.BASE_URL + __PLAYGROUND_RUNTIME_PATH__, document.baseURI).href
      task.postMessage({ runtime, frame, origin, size, shading, palette, ids, labels, elevation: source, nativeSize, masks,
        markers: ids.includes('settlements') ? markers : [], rivers } satisfies RegionJob,
      source instanceof MessagePort ? [source] : [])
    } catch { fail() }
  }

  const layer = (id: RegionLayer) => {
    const enabled = available.includes(id)
    return <label key={id} className={'flex min-h-10 items-center gap-2 rounded-lg border px-2.5 py-2 ' +
      (!enabled ? 'border-space-border opacity-50' : ids.includes(id)
        ? 'cursor-pointer border-neon-cyan/60 bg-neon-cyan/10' : 'cursor-pointer border-space-border hover:bg-space-surface')}>
      <input type="checkbox" value={id} checked={ids.includes(id)} disabled={!enabled} className="accent-neon-cyan"
        onChange={e => { setNotice(''); setIds(e.target.checked ? [...ids, id] : ids.filter(key => key !== id)) }} />
      <span>{labels[id]}{id === 'settlements' && markers.length > 0 && ' · ' + markers.length}</span>
    </label>
  }
  return <dialog ref={dialog} aria-labelledby="region-export-title"
    onCancel={e => { e.preventDefault(); close() }}
    className={(poster ? 'w-[min(52rem,94vw)] ' : 'w-[min(31rem,94vw)] ') +
      'm-auto max-h-[92dvh] overflow-y-auto rounded-xl border border-space-border bg-space-panel p-5 text-sm text-gray-200 shadow-xl backdrop:bg-black/60'}>
    <div className="flex items-center justify-between gap-3">
      <h2 id="region-export-title" className="text-lg font-semibold text-white">{t('regionExport.title')}</h2>
      <button className="atlas-tool-button size-9" onClick={close} aria-label={t('mapExport.close')}>×</button>
    </div>
    {mode !== 'minecraft' && <p className="mb-3 text-xs text-gray-400">{t('regionExport.frame', { x: frame.extentKmX, y: frame.extentKmY })}</p>}
    <div className="mb-3 flex gap-1 rounded-lg bg-space-surface p-1">
      {(['sheet', 'poster', 'minecraft'] as const).map(option => <button key={String(option)} type="button" disabled={busy || reading}
        data-testid={option + '-mode'} aria-pressed={mode === option}
        className={'flex-1 rounded-md px-2 py-2 text-xs sm:text-sm font-medium ' + (mode === option ? 'bg-neon-cyan/15 text-neon-cyan' : 'text-gray-400')}
        onClick={() => setMode(option)}>{t(option === 'minecraft' ? 'minecraft.tab' : option === 'poster' ? 'poster.mode' : 'poster.sheet')}</button>)}
    </div>
    {mode === 'minecraft' ? supported && elevation && palette
      ? <Suspense fallback={<p>{t('mapExport.loading')}</p>}>
          <MinecraftPanel frame={frame} origin={origin} elevation={elevation} palette={palette}
            rivers={rivers} masks={masks} source={minecraft ?? {}} filename={base} />
        </Suspense>
      : <p>{t(supported ? 'regionExport.missing' : 'mapExport.unsupported')}</p>
    : poster ? supported && elevation && palette
      ? <Suspense fallback={<p>{t('poster.loading')}</p>}>
          <TerrainPoster key={String(rivers?.segs.length)} frame={frame} elevation={elevation} palette={palette}
            markers={markers} masks={masks} rivers={rivers} filename={base} />
        </Suspense>
      : <p>{t(supported ? 'regionExport.missing' : 'mapExport.unsupported')}</p>
      : <>
          <fieldset disabled={busy || reading}>
            {layer('survey')}
            <p className="my-2 text-xs leading-5 text-gray-400">{t('regionExport.hint')}</p>
            {(ids.includes('survey') || ids.includes('hillshade')) && <label className="flex items-center gap-3 py-1.5">
              {t('regionExport.shading')}
              <input data-testid="sheet-shade" type="range" className="min-w-0 flex-1 accent-neon-cyan"
                min="1" max="20" value={shading.hillshade_exaggeration} onChange={e => {
                  setShading({ ...shading, hillshade_exaggeration: +e.target.value })
                  setNotice('')
                }} />
              <span className="w-10 text-right tabular-nums text-neon-cyan">{shading.hillshade_exaggeration}×</span>
            </label>}
            {ids.includes('survey') && <label className="flex items-center gap-2 py-1.5">
              <input data-testid="sheet-contours" type="checkbox" className="accent-neon-cyan" checked={shading.contours}
                onChange={e => { setShading({ ...shading, contours: e.target.checked }); setNotice('') }} />
              {t('regionExport.overlayContours')}
            </label>}
            <div className="mb-2 mt-4 flex items-center justify-between">
              <span className="font-semibold">{t('regionExport.separate')}</span>
              <button className="text-xs text-neon-cyan" onClick={() => { setIds(available); setNotice('') }}>{t('regionExport.all')}</button>
            </div>
            <div className="grid grid-cols-2 gap-2">{regionLayers.slice(1).map(layer)}</div>
            <p className="mt-2 text-xs leading-5 text-gray-400">{t(water ? 'regionExport.hydro' : 'regionExport.noHydro')}</p>
            <label className="mt-3 flex items-center justify-between border-t border-space-border pt-3">{t('regionExport.size')}
              <select className="rounded border border-space-border bg-space-surface px-2 py-1.5" value={size}
                onChange={e => { setSize(Number(e.target.value)); setNotice('') }}>
                {sizes.map(edge => {
                  const { width, height } = regionDimensions(frame, edge)
                  return <option key={edge} value={edge}>{width} × {height} px</option>
                })}
              </select>
            </label>
            <details className="mt-2 text-xs text-gray-300">
              <summary className="cursor-pointer py-1">{t('mapExport.settings')}</summary>
              <p className="my-2 leading-5">{t('regionExport.reuse')}</p>
              <div className="flex gap-3 text-neon-cyan">
                <button disabled={!allowed} onClick={() => downloadBlob(new Blob([JSON.stringify(regionRequest(frame, origin, size, ids, shading), null, 2)],
                  { type: 'application/json' }), base + '.json')}>{t('mapExport.saveSettings')}</button>
                <button onClick={() => input.current?.click()}>{t('mapExport.loadSettings')}</button>
                <input ref={input} type="file" hidden accept=".json,application/json" onChange={e => {
                  const file = e.target.files?.[0]
                  if (file) void load(file)
                  e.target.value = ''
                }} />
              </div>
            </details>
          </fieldset>
          <p role="status" className="my-3 text-xs leading-5 text-gray-300">{!supported ? t('mapExport.unsupported')
            : !elevation || !palette ? t('regionExport.missing') : notice || t('regionExport.format')}</p>
          <div className="flex justify-end">
            {busy ? <button className="atlas-tool-button" onClick={() => stop()}>{t('mapExport.cancel')}</button>
              : <button data-testid="region-download" disabled={!allowed || !elevation || !palette || reading || !supported}
                className="rounded-lg bg-neon-cyan px-4 py-2 font-semibold text-gray-950 disabled:opacity-40" onClick={start}>
                {ids.length > 1 ? t('mapExport.zip', { count: ids.length }) : t('mapExport.png')}
              </button>}
          </div>
        </>}
  </dialog>
}
