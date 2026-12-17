/**
 * Seamless explore view (successor of the retired local-3D voxel page). One
 * continuous camera over a smooth heightfield with global curvature; the URL
 * carries continuous (lat, lon, height) instead of discrete window/tier state.
 * Refinement tiles are loaded when present; unrefined windows show low-res
 * truth and offer the refine entry. Wheel-out past the orbit cap hands off to
 * the region workbench at a scale-matched window (no page-jump semantics).
 */

import { useCallback, useMemo } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import AtlasIcon from '../components/AtlasIcon'
import { useCrossScaleZoomStore } from '../stores/crossScaleZoomSettings'
import { readRegionWindow, REGION_WINDOW_PARAM, windowSpanY } from '../viewers/map/regionWindow'
import { heightToSpanKm, spanToHeightKm } from '../viewers/map/crossScaleZoom'
import RegionMapWorkspace from '../viewers/packs/RegionMapWorkspace'
import RegionPreview from '../viewers/voxel/RegionPreview'
import { useExploreSource, type ExploreWindowRequest } from '../viewers/voxel/useExploreSource'
import { useWorldSystemCatalog } from '../components/world/useWorldSystemCatalog'
import { horizonColor, zenithColor } from '../viewers/voxel/atmosphereSky'

export default function ExplorePage() {
  const { t } = useTranslation('map')
  const [search, setSearchParams] = useSearchParams()
  const world = search.get('world') ?? ''
  const planet = search.get('planet') ?? ''
  const branch = search.get('branch') || null
  const radiusKm = Number(search.get('radius')) || 6371
  const tier = search.get('tier') === '30m' ? '30m' : '90m'
  const walk = search.get('walk') === '1'
  const cleanMode = search.get('clean') === '1'
  // Continuous camera state; legacy ?window= deep links are converted on entry.
  const legacy = readRegionWindow(search.get(REGION_WINDOW_PARAM), radiusKm)
  const lat = Number(search.get('lat')) || legacy?.lat || 0
  const lon = Number(search.get('lon')) || legacy?.lon || 0
  const heightKm = Number(search.get('height')) || spanToHeightKm(legacy?.spanKm ?? 120)
  const spanKm = legacy?.spanKm ?? heightToSpanKm(heightKm)
  const spanKmY = legacy ? windowSpanY(legacy) : spanKm
  const selection = useMemo(() => ({ lat, lon, spanKm, spanKmY }), [lat, lon, spanKm, spanKmY])

  const setWalk = useCallback((next: boolean) => {
    setSearchParams((prev) => {
      const params = new URLSearchParams(prev)
      if (next) params.set('walk', '1')
      else params.delete('walk')
      return params
    }, { replace: true })
  }, [setSearchParams])
  const setHeight = useCallback((h: number) => {
    setSearchParams((prev) => {
      const params = new URLSearchParams(prev)
      params.set('height', h.toFixed(3))
      params.delete(REGION_WINDOW_PARAM)
      return params
    }, { replace: true })
  }, [setSearchParams])

  const backTo = useMemo(() => {
    const params = new URLSearchParams()
    params.set('world', world)
    params.set('planet', planet)
    if (branch) params.set('branch', branch)
    params.set('radius', String(radiusKm))
    params.set(REGION_WINDOW_PARAM, `${lat},${lon},${spanKm}`)
    params.set('tier', tier)
    return `/packs?${params}`
  }, [world, planet, branch, radiusKm, lat, lon, spanKm, tier])

  const request = useMemo(() => selection ? {
    world, planet, branch, selection, radiusKm, tier, seed: 42, trees: true,
  } : null, [world, planet, branch, selection, radiusKm, tier])

  if (!world || !planet || !request) {
    return (
      <div className="space-y-3 p-4">
        <p role="alert" className="text-sm text-red-300">{t('packs.export.invalidSelection')}</p>
        <Link to="/packs" className="inline-flex min-h-11 items-center text-sm text-neon-cyan hover:underline">
          {t('regionWindow.back')}
        </Link>
      </div>
    )
  }
  return <ExploreInner request={request} backTo={backTo} walk={walk} cleanMode={cleanMode}
    setWalk={setWalk} setHeight={setHeight}
    summary={t('regionWindow.summary', { lat, lon, spanKm, spanKmY })} />
}

interface InnerProps {
  request: ExploreWindowRequest
  backTo: string
  walk: boolean
  cleanMode: boolean
  setWalk: (next: boolean) => void
  setHeight: (h: number) => void
  summary: string
}

function ExploreInner({ request, backTo, walk, cleanMode, setWalk, setHeight, summary }: InnerProps) {
  const { t } = useTranslation('map')
  const navigate = useNavigate()
  const source = useExploreSource(request)
  const exploreToRegion = useCrossScaleZoomStore((s) => s.exploreToRegion)
  const { catalog } = useWorldSystemCatalog(request.world, request.branch)
  const pressure = catalog?.bodies?.find(b => b.id === request.planet)?.atmosphere?.surface_pressure_atm
  const horizon = useMemo(() => horizonColor(pressure), [pressure])
  const zenith = useMemo(() => zenithColor(pressure), [pressure])

  const notices: string[] = []
  if (walk) notices.push(t('explore.walkHint'))
  if (source.preview) notices.push(t('explore.previewBanner'))

  const zoomOutToRegion = useCallback(() => {
    if (exploreToRegion) navigate(backTo)
  }, [exploreToRegion, navigate, backTo])

  return (
    <RegionMapWorkspace backTo={backTo} backLabel={t('regionWindow.back')} subtitle={summary}
      title={t('packs.entry.explore')} canRefine={false} inlineTools
      tools={
        <div className="flex items-center gap-2 text-xs text-gray-300">
          {source.preview && (
            <Link to={backTo}
              className="inline-flex min-h-11 items-center gap-1.5 rounded border border-neon-cyan/60 bg-neon-cyan/15 px-2.5 text-neon-cyan lg:min-h-9">
              {t('explore.refineHere')}
            </Link>
          )}
          <button type="button" onClick={() => setWalk(!walk)}
            aria-pressed={walk}
            title={t(walk ? 'explore.toOrbitHint' : 'explore.toWalkHint')}
            className={`inline-flex min-h-11 items-center gap-1.5 rounded border px-2.5 lg:min-h-9 ${
              walk ? 'border-neon-cyan/60 bg-neon-cyan/15 text-neon-cyan' : 'border-space-border text-gray-300 hover:border-gray-500 hover:text-gray-100'
            }`}>
            <AtlasIcon name={walk ? 'compass' : 'play'} className="size-4" />
            <span>{t(walk ? 'explore.toOrbit' : 'explore.toWalk')}</span>
          </button>
          <span className="rounded border border-space-border px-2 py-1 font-mono text-[11px] text-gray-400">
            {request.tier} · {source.preview ? t('explore.unrefined') : t('explore.refined')}
          </span>
        </div>
      }>
      <RegionPreview request={request} meta={source.meta} horizon={horizon} zenith={zenith}
        walk={walk} onZoomOutPastMin={zoomOutToRegion} onHeightChange={setHeight} />
      {!cleanMode && notices.length > 0 && (
        <div className="pointer-events-none absolute left-3 top-3 z-[460] max-w-[80%] space-y-1">
          {notices.map((notice) => (
            <p key={notice} role="status" className="w-fit rounded border border-space-border bg-space-panel/90 px-2 py-1 text-xs text-gray-300">
              {notice}
            </p>
          ))}
        </div>
      )}
    </RegionMapWorkspace>
  )
}
