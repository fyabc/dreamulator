import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation } from 'react-router-dom'
import MapViewer, { type CursorInfo } from '../components/map/MapViewer'
import { MapLayerDrawer, MapWorkbenchToolbar } from '../components/map/MapWorkbenchToolbar'
import { startEpsPreview, type EpsPreviewFrame, type EpsPreviewStatus } from '../playground/epsPreview'
import { scaleGradient, TEMPERATURE_LIMIT_C, TEMPERATURE_SCALE } from '../viewers/map/utils/colorScales'
import type { ColorMode, VoronoiCell } from '../viewers/map/types'
import { epsPreviewHeight as height, epsPreviewWidth as width, epsOcean as ocean, epsOceanMetadata as metadata,
  makeTemperatureRaster, makeWindGlyphs } from '../viewers/map/epsPreviewGrid'

const selection = new Set<number>()
const noWinds: VoronoiCell[] = []

export default function EpsPreviewPage() {
  const { state } = useLocation()
  const backTo = typeof state?.backTo === 'string' && state.backTo.startsWith('/worlds/') ? state.backTo : '/'
  const { t, i18n } = useTranslation('playground')
  const temperatureLabel = t('epsPreview.temperature')
  const [status, setStatus] = useState<EpsPreviewStatus | 'idle'>('idle')
  const [result, setResult] = useState<EpsPreviewFrame | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [device, setDevice] = useState<string | null>(null)
  const [wind, setWind] = useState(true)
  const [layersOpen, setLayersOpen] = useState(false)
  const [cursor, setCursor] = useState<CursorInfo | null>(null)
  const [rates, setRates] = useState<{ stepsPerSecond: number; framesPerSecond: number } | null>(null)
  const counters = useRef({ step: 0, frames: 0 })
  const control = useRef<ReturnType<typeof startEpsPreview> | null>(null)
  useEffect(() => () => control.current?.close(), [])
  useEffect(() => {
    if (status !== 'running') {
      setRates(null)
      return
    }
    let previous = { ...counters.current }
    let previousMs = performance.now()
    const interval = setInterval(() => {
      const now = performance.now()
      const seconds = (now - previousMs) / 1000
      const current = counters.current
      setRates({ stepsPerSecond: (current.step - previous.step) / seconds,
        framesPerSecond: (current.frames - previous.frames) / seconds })
      previous = { ...current }
      previousMs = now
    }, 1000)
    return () => clearInterval(interval)
  }, [status])
  const countRenderedFrame = useCallback(() => { counters.current.frames++ }, [])

  const live = result?.live
  const indices = useMemo(() => {
    if (!live) return null
    return Uint16Array.from({ length: width * height }, (_, pixel) => live.cellIndex(
      -90 + (Math.floor(pixel / width) + 0.5) * 180 / height, (pixel % width + 0.5) * 360 / width - 180,
    ) ?? 0)
  }, [live])
  const texture = useMemo(() => result && indices ? makeTemperatureRaster(result, indices) : null, [result, indices])
  useEffect(() => () => texture?.dispose(), [texture])
  const thematic = useMemo(() => texture ? { layer: 'temperature' as const, texture } : null, [texture])
  const glyphs = useMemo(() => result && wind ? makeWindGlyphs(result) : noWinds, [result, wind])
  const hasTemperature = thematic !== null
  const layers = useMemo(() => ({ temperature: Number(hasTemperature), winds: Number(wind) }) as Record<ColorMode, number>, [hasTemperature, wind])
  const sample = result && cursor ? result.live.sample(cursor.lat, cursor.lon) : null
  const date = result?.frame.modelDate
  const number = (value: number, digits = 2) => value.toLocaleString(i18n.language, { maximumFractionDigits: digits })
  const time = date ? t('epsPreview.modelTime', { year: date.year, month: date.month, day: date.day,
    hour: String(date.hour).padStart(2, '0'), minute: String(date.minute).padStart(2, '0') }) : '—'
  const active = status === 'loading' || status === 'running' || status === 'pausing' || status === 'paused'
  const primaryAction = status === 'paused' ? 'resume' : active ? 'pause' : 'start'

  function start() {
    control.current?.close()
    setError(null)
    setDevice(null)
    setResult(null)
    counters.current = { step: 0, frames: 0 }
    control.current = startEpsPreview({ status: setStatus, frame: setResult,
      step: step => { counters.current.step = step }, error: setError, device: setDevice })
  }

  return (
    <div className="atlas-workbench flex flex-col">
      <MapWorkbenchToolbar title={t('epsPreview.title')}
        subtitle={t('epsPreview.subtitle')} view="map" backTo={backTo}
        layersOpen={layersOpen} onToggleLayers={() => setLayersOpen(open => !open)}
        panelControls={<>
          <button type="button" className={`atlas-tool-button disabled:opacity-50 ${active ? '' : '!border-neon-cyan/50 !text-neon-cyan'}`}
            disabled={status === 'loading' || status === 'pausing'}
            onClick={() => primaryAction === 'start' ? start() : control.current?.[primaryAction]()}>
            {t(`epsPreview.${primaryAction}`)}
          </button>
          {active && <button type="button" className="atlas-tool-button" onClick={() => control.current?.stop()}>{t('epsPreview.stop')}</button>}
        </>} />
      <div className="relative flex min-h-0 flex-1 flex-col lg:flex-row">
        <MapLayerDrawer persistent open={layersOpen} onClose={() => setLayersOpen(false)}>
          <div className="space-y-2 border-b border-space-border pb-4 text-sm">
            <span className="text-neon-cyan">{t('epsPreview.current')}</span>
            <p className="text-gray-200">{temperatureLabel}</p>
            <div className="h-2 rounded-sm" style={{ backgroundImage: scaleGradient(TEMPERATURE_SCALE) }} />
            <div className="flex justify-between text-xs tabular-nums text-gray-400"><span>≤ −{TEMPERATURE_LIMIT_C}</span><span>≥ {TEMPERATURE_LIMIT_C} °C</span></div>
          </div>
          <label className="flex min-h-9 items-center gap-2 text-sm text-gray-200">
            <input type="checkbox" className="accent-neon-cyan" checked={wind} onChange={event => setWind(event.target.checked)} />
            {t('epsPreview.wind')}
          </label>
          <p className="text-xs leading-relaxed text-gray-400">{t('epsPreview.description')}</p>
        </MapLayerDrawer>
        <div className="relative min-h-48 min-w-0 flex-1">
          <MapViewer metadata={metadata} elevation={ocean} terrainSource="raster" voronoiCells={glyphs} layers={layers}
            scalarThematic={thematic} onScalarFrameRendered={countRenderedFrame}
            hoveredCell={null} selectedCells={selection} onCursorMove={setCursor} lowMemory />
        </div>
        <aside className="max-h-[42%] shrink-0 space-y-3 overflow-auto border-t border-space-border bg-space-panel p-3 text-sm lg:max-h-none lg:w-64 lg:border-l lg:border-t-0">
          <h2 className="font-semibold text-gray-100">{t('epsPreview.run')}</h2>
          <p role="status" className="text-neon-cyan">{t(`epsPreview.status.${status}`)}</p>
          {error && <details className="text-xs text-gray-300"><summary>{t('epsPreview.details')}</summary><p className="mt-1 break-words" role="alert">{error}</p></details>}
          <dl className="space-y-2 border-y border-space-border py-3 tabular-nums text-gray-200">
            <div><dt className="text-xs text-gray-400">{t('epsPreview.time')}</dt><dd>{time}</dd></div>
            <div className="flex justify-between gap-2"><dt>{t('epsPreview.step')}</dt><dd data-testid="eps-step">{result ? number(result.frame.step, 0) : '—'}</dd></div>
            <div className="flex justify-between gap-2"><dt>{t('epsPreview.stepRate')}</dt><dd>{rates ? number(rates.stepsPerSecond, 1) : '—'}</dd></div>
            <div className="flex justify-between gap-2" title={t('epsPreview.frameRateHelp')}>
              <dt>{t('epsPreview.frameRate')}</dt><dd>{rates ? number(rates.framesPerSecond, 1) : '—'}</dd>
            </div>
            {device && <div className="flex justify-between gap-2"><dt>WebGPU</dt><dd className="text-right">{device}</dd></div>}
          </dl>
          <h3 className="font-semibold text-gray-200">{t('epsPreview.point')}</h3>
          {sample && cursor ? <dl className="space-y-1 tabular-nums text-gray-200">
            <div className="text-xs text-gray-400"><dt className="sr-only">{t('epsPreview.coordinates')}</dt><dd>{number(cursor.lat)}°, {number(cursor.lon)}°</dd></div>
            <div className="flex justify-between gap-2"><dt>{temperatureLabel}</dt><dd>{number(sample.temperatureC)} °C</dd></div>
            <div className="flex justify-between gap-2"><dt>{t('epsPreview.eastWind')}</dt><dd>{number(sample.windEastMs)} m/s</dd></div>
            <div className="flex justify-between gap-2"><dt>{t('epsPreview.northWind')}</dt><dd>{number(sample.windNorthMs)} m/s</dd></div>
          </dl> : <p className="text-xs text-gray-400">{t('epsPreview.pointHint')}</p>}
        </aside>
      </div>
    </div>
  )
}
