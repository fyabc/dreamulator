import { useWorkflowTutorial } from '../../tutorial/tutorialProgress'
import { useEffect, useId, useRef, useState } from 'react'
import { Link, useLocation, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import {
  encodeRegionWindow,
  readRegionWindow, REGION_WINDOW_PARAM, type RegionWindow,
} from '../../viewers/map/regionWindow'
import type { LonLat } from '../../viewers/map/utils/mapCoords'
import type { GlobeScale } from '../../viewers/map/utils/globeScale'
import AtlasIcon from '../AtlasIcon'
import MapHelpLink from './MapHelpLink'

const buttonClass = 'atlas-tool-button'
const inputClass = 'w-24 rounded border border-space-border bg-space-surface px-2 py-1 text-gray-200'

interface RegionWindowPanelProps {
  world: string
  planet: string
  branch: string | null
  climateResult?: string
  radiusKm: number
  selectedPoint?: LonLat | null
  /** Point picked by clicking the map while the form is open. */
  pickedPoint?: LonLat | null
  /** Tells the page whether a map click should fill the region centre. */
  onPickModeChange?: (picking: boolean) => void
  onMoveToRegion: () => void
  onRegionScale?: (scale: GlobeScale) => void
  scaleAltitudeKm?: number
  scaleDetail?: 'ready' | 'loading' | 'failed' | 'missing'
}

export default function RegionWindowPanel({
  world, planet, branch, climateResult, radiusKm, selectedPoint, pickedPoint, onPickModeChange,
  onMoveToRegion, onRegionScale, scaleAltitudeKm, scaleDetail,
}: RegionWindowPanelProps) {
  const { t } = useTranslation('map')
  const [search, setSearch] = useSearchParams()
  const location = useLocation()
  const rawWindow = search.get(REGION_WINDOW_PARAM)
  const window = readRegionWindow(rawWindow, radiusKm)
  const [expanded, setExpanded] = useState(false)
  const guided = useWorkflowTutorial(({ progress: p }) => p?.tour === 'refinement' && p.step === 'selection' &&
    !p.muted && !branch && p.world === world && p.planet === planet)
  useEffect(() => {
    if (guided && rawWindow) setExpanded(true)
  }, [guided, rawWindow])
  const formId = useId()
  useEffect(() => {
    if (!onPickModeChange) return
    onPickModeChange(expanded)
    return () => onPickModeChange(false)
  }, [expanded, onPickModeChange])
  const expandButton = useRef<HTMLButtonElement>(null)
  const regionParams = new URLSearchParams({ world, planet, radius: String(radiusKm),
    view: location.pathname.split('/')[3] === 'globe' ? 'globe' : 'map' })
  if (branch) regionParams.set('branch', branch)
  if (climateResult) regionParams.set('climateResult', climateResult)
  if (window) regionParams.set(REGION_WINDOW_PARAM, encodeRegionWindow(window))

  const writeWindow = (nextWindow: string | null) => setSearch((previous) => {
    const next = new URLSearchParams(previous)
    if (nextWindow) next.set(REGION_WINDOW_PARAM, nextWindow)
    else next.delete(REGION_WINDOW_PARAM)
    return next
  }, { replace: true })
  const move = (nextWindow: RegionWindow) => {
    const encoded = encodeRegionWindow(nextWindow)
    if (encoded !== rawWindow) writeWindow(encoded)
    onMoveToRegion()
  }

  return (
    <>
      <div className="atlas-map-region shrink-0 text-xs lg:relative" onKeyDown={(event) => {
        if (!expanded || event.key !== 'Escape') return
        event.preventDefault()
        setExpanded(false)
        expandButton.current?.focus()
      }}>
        <button ref={expandButton} type="button" className={`${buttonClass} min-h-10 font-medium lg:min-h-9 ${window ? '!border-neon-cyan/60 !text-neon-cyan' : '!border-neon-cyan/35 !text-neon-cyan/90'}`}
          data-tutorial-anchor="region"
          aria-expanded={expanded} aria-controls={expanded ? formId : undefined}
          title={window ? t('regionWindow.summary', { ...window, spanKmY: window.spanKmY ?? window.spanKm }) : t('regionWindow.hint.toggle')}
          onClick={() => setExpanded(open => !open)}>
          <AtlasIcon name="frame" className="atlas-region-icon hidden size-4" />
          <span>{t('regionWindow.title')}</span>
        </button>
        {expanded && <div id={formId} className="atlas-region-window absolute inset-x-0 top-full z-10 max-h-[55dvh] space-y-2 overflow-y-auto overscroll-contain border border-space-border bg-space-panel p-3 shadow-lg lg:left-auto lg:mt-2 lg:w-[28rem] lg:rounded-lg">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-gray-200">{window ? t('regionWindow.summary', { ...window, spanKmY: window.spanKmY ?? window.spanKm }) : t('regionWindow.title')}</span>
            <MapHelpLink section="region-selection" label={t('regionWindow.help')} />
          </div>
          {window && onRegionScale && <div className="flex flex-wrap items-center gap-2">
            <button type="button" className={buttonClass} onClick={() => { onRegionScale('region'); setExpanded(false); expandButton.current?.focus() }}>
              {t('regionWindow.zoomToRegion')}
            </button>
            <button type="button" className={buttonClass} onClick={() => { onRegionScale('globe'); setExpanded(false); expandButton.current?.focus() }}>
              {t('regionWindow.zoomToGlobe')}
            </button>
            {scaleAltitudeKm !== undefined && <span className="text-gray-400">{t('regionWindow.scaleAltitude', { km: scaleAltitudeKm.toFixed(1) })}</span>}
            {scaleDetail && <span role="status" className="text-gray-400">{t(`regionWindow.scaleDetail.${scaleDetail}`)}</span>}
          </div>}
          <RegionWindowForm key={rawWindow ?? ''} initial={window} radiusKm={radiusKm}
            selectedPoint={selectedPoint} pickedPoint={pickedPoint} onMove={move} />
          {onPickModeChange && <p className="text-gray-500">{t('regionWindow.hint.pick')}</p>}
          {rawWindow && <div className="flex flex-wrap items-center gap-2 border-t border-space-border pt-2">
            {window && <Link data-tutorial-anchor="regionOpen" className={`${buttonClass} font-semibold !text-neon-cyan`} to={`/packs?${regionParams}`} title={t('regionWindow.hint.open')}
              state={{ regionReturn: `${location.pathname}${location.search}` }}>{t('regionWindow.open')}</Link>}
            <button type="button" className={buttonClass} title={t('regionWindow.hint.clear')}
              onClick={() => writeWindow(null)}>{t('regionWindow.clear')}</button>
          </div>}
        </div>}
      </div>
    </>
  )
}

function RegionWindowForm({ initial, radiusKm, selectedPoint, pickedPoint, onMove }: {
  initial: RegionWindow | null
  radiusKm: number
  selectedPoint?: LonLat | null
  pickedPoint?: LonLat | null
  onMove: (window: RegionWindow) => void
}) {
  const { t } = useTranslation('map')
  const [lat, setLat] = useState(initial?.lat.toString() ?? '')
  const [lon, setLon] = useState(initial?.lon.toString() ?? '')
  const [spanKm, setSpanKm] = useState(initial?.spanKm.toString() ?? '500')
  const [spanKmY, setSpanKmY] = useState(initial?.spanKmY?.toString() ?? '')
  const [invalid, setInvalid] = useState(false)
  useEffect(() => {
    if (!pickedPoint) return
    setLat(String(pickedPoint.lat))
    setLon(String(pickedPoint.lon))
    setInvalid(false)
  }, [pickedPoint])

  return (
    <form noValidate className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
      event.preventDefault()
      const y = spanKmY.trim()
      const raw = y && Number(y) !== Number(spanKm) ? `${lat},${lon},${spanKm},${y}` : `${lat},${lon},${spanKm}`
      const window = readRegionWindow(raw, radiusKm)
      setInvalid(window === null)
      if (window) onMove(window)
    }}>
      <label className="flex flex-col gap-1 text-gray-400">
        {t('regionWindow.latitude')}
        <input className={inputClass} type="number" step="any" value={lat} title={t('regionWindow.hint.latitude')}
          onChange={(event) => setLat(event.target.value)} />
      </label>
      <label className="flex flex-col gap-1 text-gray-400">
        {t('regionWindow.longitude')}
        <input className={inputClass} type="number" step="any" value={lon} title={t('regionWindow.hint.longitude')}
          onChange={(event) => setLon(event.target.value)} />
      </label>
      <label className="flex flex-col gap-1 text-gray-400">
        {t('regionWindow.span')}
        <input className={inputClass} type="number" step="any" value={spanKm} title={t('regionWindow.hint.span')}
          onChange={(event) => setSpanKm(event.target.value)} />
      </label>
      <label className="flex flex-col gap-1 text-gray-400">
        {t('regionWindow.spanY')}
        <input className={inputClass} type="number" step="any" value={spanKmY} placeholder={spanKm}
          title={t('regionWindow.hint.spanY')} onChange={(event) => setSpanKmY(event.target.value)} />
      </label>
      <button type="button" data-tutorial-anchor="regionPreset" className={buttonClass}
        title={t('regionWindow.hint.useSample')} onClick={() => {
          setLat('24.1')
          setLon('121.45')
          setSpanKm('60')
          setSpanKmY('')
          setInvalid(false)
        }}>{t('regionWindow.useSample')}</button>
      <span title={t(selectedPoint ? 'regionWindow.hint.usePoint' : 'regionWindow.hint.needsPoint')}>
        <button type="button" className={`${buttonClass} disabled:pointer-events-none disabled:opacity-50`}
          disabled={!selectedPoint} onClick={() => {
            if (!selectedPoint) return
            setLat(String(selectedPoint.lat))
            setLon(String(selectedPoint.lon))
            setInvalid(false)
          }}>{t('regionWindow.usePoint')}</button>
      </span>
      <button type="submit" data-tutorial-anchor="regionForm" className={buttonClass} title={t('regionWindow.hint.move')}>{t('regionWindow.apply')}</button>
      {invalid && <p role="alert" className="text-red-300">
        {t('regionWindow.invalid', { limit: Math.floor(Math.PI * radiusKm) })}
      </p>}
    </form>
  )
}
