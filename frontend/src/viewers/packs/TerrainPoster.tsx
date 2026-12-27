import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { downloadBlob } from '../../utils/downloadBlob'
import { posterData, terrainRenderer } from './posterTerrain'
import { drawPoster } from './posterLayout'
import { initialView, type PosterView } from './posterView'
import type { RegionJob } from './regionExport'

type Props = Pick<RegionJob, 'frame' | 'markers' | 'palette' | 'masks' | 'rivers'> & {
  elevation: Exclude<RegionJob['elevation'], MessagePort> | ((size: number) => MessagePort)
  filename: string
}

type Survey = { texture: ImageBitmap; key: ImageBitmap }
type Scene = { renderer: ReturnType<typeof terrainRenderer>; data: Awaited<ReturnType<typeof posterData>> }

export default function TerrainPoster(props: Props) {
  const { t } = useTranslation('map')
  const [view, setView] = useState(initialView)
  const [print, setPrint] = useState(false)
  const [survey, setSurvey] = useState<Survey>()
  const [failed, setFailed] = useState(false)
  const [drawing, setDrawing] = useState(false)
  const carto = print ? survey : undefined
  const [annotate, setAnnotate] = useState(true)
  const [title, setTitle] = useState('')
  const [scene, setScene] = useState<Scene>()
  const [error, setError] = useState(false)
  const [ready, setReady] = useState(false)
  const [saving, setSaving] = useState(false)
  const canvas = useRef<HTMLCanvasElement>(null)
  const source = useRef(props)
  const lastShot = useRef<{ view: PosterView; carto?: Survey; image: ReturnType<Scene['renderer']['draw']> }>()
  const { markers, filename } = props

  // The parent keys the dialog by selection and elevation source. Ordinary map
  // rerenders may replace the sampling callback while the same source is open.
  useEffect(() => {
    let disposed = false
    let renderer: Scene['renderer'] | undefined
    async function init() {
      // StrictMode tears down the first mount before it needs a sampling job.
      await Promise.resolve()
      if (disposed) return
      const { elevation, frame, palette, rivers, masks } = source.current
      const size = 2048
      const data = await posterData({ elevation: typeof elevation === 'function' ? elevation(size) : elevation,
        frame, size, palette, masks }, rivers)
      if (disposed) return
      renderer = terrainRenderer(data)
      setScene({ renderer, data })
    }
    init().catch(() => { if (!disposed) setError(true) })
    return () => { disposed = true; renderer?.dispose(); lastShot.current = undefined }
  }, [])

  useEffect(() => {
    if (!scene || !print || survey) return
    setDrawing(false)
    const worker = new Worker(new URL('./posterCarto.worker.ts', import.meta.url), { type: 'module' })
    const { frame, palette, rivers } = source.current
    const { raster, lake, land } = scene.data
    const runtime = new URL(import.meta.env.BASE_URL + __PLAYGROUND_RUNTIME_PATH__, document.baseURI).href
    const fail = () => { setFailed(true); worker.terminate() }
    worker.onerror = worker.onmessageerror = fail
    worker.onmessage = ({ data }) => {
      if (data.status === 'drawing') setDrawing(true)
      if (data.status === 'error') fail()
      if (data.status === 'ready') setSurvey(data)
    }
    worker.postMessage({ runtime, raster, lake, land, frame, palette, rivers })
    return () => worker.terminate()
  }, [scene, print, survey])

  useEffect(() => () => { survey?.texture.close(); survey?.key.close() }, [survey])

  useEffect(() => {
    if (!scene || error || (print && !carto)) return
    const { data, renderer } = scene
    const request = requestAnimationFrame(() => {
      try {
        const ctx = canvas.current!.getContext('2d')!
        const peak = Math.round(data.max)
        if (lastShot.current?.view !== view || lastShot.current.carto !== carto) {
          lastShot.current = { view, carto, image: renderer.draw(view, carto?.texture) }
        }
        drawPoster(ctx, data, lastShot.current.image, view, markers, annotate ? {
          title: title.trim() || t(print ? 'poster.printTitle' : 'poster.defaultTitle'), caption: t('poster.caption'),
          height: t('poster.height'), sea: t('poster.sea'), peak: t('poster.peak', { peak }),
          horizontal: t('poster.horizontal'), scale: t('poster.scale', { factor: view.exaggeration }),
        } : undefined, carto?.key)
        setReady(true)
      } catch { setError(true) }
    })
    return () => cancelAnimationFrame(request)
  }, [scene, view, markers, title, annotate, t, error, carto, print])

  function save() {
    setSaving(true)
    requestAnimationFrame(() => canvas.current?.toBlob(blob => {
      if (blob) downloadBlob(blob, filename + (print ? '-carto-3d-' : '-3d-') + view.exaggeration + 'x' + (annotate ? '' : '-plain') + '.png')
      else setError(true)
      setSaving(false)
    }))
  }

  function slider(key: keyof PosterView, min: number, max: number) {
    return <label className="flex min-w-0 items-center gap-2">
      <span className="shrink-0">{t(`poster.${key}`)}</span>
      <input data-testid={'poster-' + key} type="range" min={min} max={max} value={view[key]}
        className="min-w-0 flex-1 accent-neon-cyan" onChange={event => setView({ ...view, [key]: +event.target.value })} />
      <span className="w-12 text-right tabular-nums text-neon-cyan">{view[key]}{key === 'exaggeration' ? '×' : '°'}</span>
    </label>
  }
  const flat = scene && scene.data.max === scene.data.min
  const waiting = print && !carto
  return <>
    <div className="mb-2 flex items-center gap-2">
      <span className="mr-1 text-xs text-gray-400">{t('poster.style')}</span>
      {[false, true].map(option => <button type="button" key={String(option)}
        data-testid={option ? 'poster-survey' : 'poster-dark'} aria-pressed={print === option}
        className={'rounded-md border px-3 py-1 text-xs ' + (print === option
          ? 'border-neon-cyan/60 text-neon-cyan' : 'border-space-border text-gray-300')}
        disabled={saving || option === print} onClick={() => { setFailed(false); setPrint(option) }}>{t(option ? 'poster.print' : 'poster.dark')}</button>)}
    </div>
    <div className="relative aspect-video overflow-hidden rounded-lg bg-[#07191d]">
      <canvas className="h-full w-full" ref={canvas} data-testid="poster-preview" width={1920} height={1080} />
      {(error || !ready || waiting) && <p className="absolute inset-0 grid place-items-center bg-space-panel p-4" role="status">
        {t(error || failed ? 'poster.failed' : !waiting ? 'poster.loading'
          : drawing ? 'regionExport.drawing' : 'regionExport.preparing')}</p>}
    </div>
    <fieldset disabled={!ready || error || saving || waiting} className="mt-4 space-y-3">
      <div className="grid gap-x-8 gap-y-3 sm:grid-cols-2">
        {slider('exaggeration', 1, 20)}{slider('sun', 0, 359)}
        {slider('turn', -180, 180)}{slider('tilt', 12, 75)}
      </div>
      <div className="flex flex-wrap items-center gap-3 border-t border-space-border pt-3">
        <label className="flex items-center gap-2"><input type="checkbox" data-testid="poster-annotate" checked={annotate}
          onChange={e => setAnnotate(e.target.checked)} className="accent-neon-cyan" />{t('poster.annotate')}</label>
        <input type="text" maxLength={36} aria-label={t('poster.title')} placeholder={t(print ? 'poster.printTitle' : 'poster.defaultTitle')}
          disabled={!annotate} value={title} onChange={e => setTitle(e.target.value)}
          className="min-w-0 flex-1 rounded border border-space-border bg-space-surface px-3 py-2 disabled:opacity-50" />
        <button className="atlas-tool-button px-2" onClick={() => setView(initialView)}>{t('poster.reset')}</button>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-gray-400">{t(flat ? 'poster.flat' : 'poster.note')}</span>
        <button data-testid="poster-download" onClick={save}
          className="rounded-lg bg-neon-cyan px-4 py-2 font-semibold text-space-bg disabled:opacity-40">{t('poster.download')}</button>
      </div>
    </fieldset>
  </>
}
