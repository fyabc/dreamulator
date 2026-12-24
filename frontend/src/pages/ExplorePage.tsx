/**
 * Seamless explore view (successor of the retired local-3D voxel page). One
 * continuous Cesium camera over the whole planet: the URL carries continuous
 * (lat, lon, height) instead of discrete window/tier state, refinement tiles are
 * loaded per tile where the repository covers them, and unrefined ground shows
 * low-resolution truth. Wheel-out past the zoom cap hands off to the stellar
 * system viewer focused on the current planet (the region workbench remains
 * reachable from the header and place-info links).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import { api } from '../api/client'
import type { CityCatalogEntry } from '../api/city'
import { selectExplorerCity } from '../viewers/explore/exploreCitySelection'
import { useCrossScaleZoomStore } from '../stores/crossScaleZoomSettings'
import { useDeveloperMode } from '../stores/devModeStore'
import { readRegionWindow, REGION_WINDOW_PARAM, windowSpanY } from '../viewers/map/regionWindow'
import { heightToSpanKm, spanToHeightKm } from '../viewers/map/crossScaleZoom'
import RegionMapWorkspace from '../viewers/packs/RegionMapWorkspace'
import CesiumExplore from '../viewers/explore/CesiumExplore'
import ExplorePlaceInfoPanel, { type ExploreSkyInfo } from '../viewers/explore/ExplorePlaceInfoPanel'
import type { ExplorePlaceProbe } from '../viewers/explore/exploreTileProtocol'
import RefinementRepoPanel from '../viewers/packs/RefinementRepoPanel'
import { useRefinementSources } from '../viewers/packs/useRefinementWindow'
import useCellIdMap from '../viewers/map/useCellIdMap'
import { useWorldSystemCatalog } from '../components/world/useWorldSystemCatalog'
import type { SkyCatalog } from '../viewers/sky/types'
import { resolveExploreTarget } from './exploreTarget'

export default function ExplorePage() {
  const { t } = useTranslation('map')
  const [search] = useSearchParams()
  const route = useParams<{ worldName?: string; planetId?: string }>()
  const { world, planet: routePlanet } = resolveExploreTarget(route, search)
  const branch = search.get('branch') || null
  const cityKey = search.get('city') || undefined
  const citiesQuery = useQuery({
    queryKey: ['cities', world, branch ?? ''],
    queryFn: () => api.getCities(world, branch),
    enabled: Boolean(world),
    retry: false,
    staleTime: 60_000,
  })
  const cityEntry = cityKey ? citiesQuery.data?.cities.find(entry => entry.settlement_key === cityKey) : undefined
  const compatibleEntry = !cityEntry?.planet || !routePlanet || cityEntry.planet === routePlanet
  const planet = routePlanet || cityEntry?.planet || ''
  const climateResult = search.get('climateResult') || undefined
  const radiusKm = Number(search.get('radius')) || 6371
  const tier = search.get('tier') === '30m' ? '30m' : '90m'
  const walk = search.get('walk') === '1'
  const cleanMode = search.get('clean') === '1'
  const { enabled: devMode } = useDeveloperMode()
  const debug = search.get('debug') === '1' || (devMode && search.get('debug') !== '0')
  // Continuous camera state; legacy ?window= deep links are converted on entry.
  const legacy = readRegionWindow(search.get(REGION_WINDOW_PARAM), radiusKm)
  const anchor = compatibleEntry ? cityEntry?.anchor : undefined
  const coordinate = (key: 'lat' | 'lon') => {
    const raw = search.get(key)
    return raw && Number.isFinite(Number(raw)) ? Number(raw) : undefined
  }
  const entryLat = coordinate('lat')
  const entryLon = coordinate('lon')
  const lat = entryLat ?? anchor?.lat ?? legacy?.lat ?? 0
  const lon = entryLon ?? anchor?.lon ?? legacy?.lon ?? 0
  const heightKm = Number(search.get('height')) || (cityKey && compatibleEntry ? 1.2 : legacy ? spanToHeightKm(legacy.spanKm) : radiusKm * 4.0)
  const spanKm = legacy?.spanKm ?? heightToSpanKm(heightKm)
  const spanKmY = legacy ? windowSpanY(legacy) : spanKm


  const backTo = useMemo(() => {
    const params = new URLSearchParams()
    params.set('world', world)
    params.set('planet', planet)
    if (branch) params.set('branch', branch)
    if (climateResult) params.set('climateResult', climateResult)
    params.set('radius', String(radiusKm))
    params.set(REGION_WINDOW_PARAM, `${lat},${lon},${Math.min(550, Math.max(10, spanKm))}`)
    params.set('tier', tier)
    return `/packs?${params}`
  }, [world, planet, branch, climateResult, radiusKm, lat, lon, spanKm, tier])

  // Short city links may need the catalog for their initial pose. A full
  // link from the city page can start loading the plan in parallel.
  if (cityKey && citiesQuery.isLoading && (!planet || entryLat === undefined || entryLon === undefined)) {
    return <div role="status">{t('city.loading')}</div>
  }
  if (!world || !planet) {
    return (
      <div className="space-y-3 p-4">
        <p role="alert" className="text-sm text-red-300">{t('packs.export.invalidSelection')}</p>
        <Link to="/packs" className="inline-flex min-h-11 items-center text-sm text-neon-cyan hover:underline">
          {t('regionWindow.back')}
        </Link>
      </div>
    )
  }
  return <ExploreInner key={JSON.stringify([world, planet, branch, cityKey])}
    world={world} planet={planet} branch={branch} radiusKm={radiusKm} tier={tier}
    lat={lat} lon={lon} heightKm={heightKm} spanKm={spanKm} spanKmY={spanKmY}
    backTo={backTo} walk={walk} cleanMode={cleanMode} debug={debug} climateResult={climateResult}
    cityKey={compatibleEntry ? cityKey : undefined} cityEntries={citiesQuery.data?.cities ?? (citiesQuery.isError ? [] : undefined)} />
}

interface InnerProps {
  climateResult?: string
  world: string
  planet: string
  branch: string | null
  radiusKm: number
  tier: string
  lat: number
  lon: number
  heightKm: number
  spanKm: number
  spanKmY: number
  backTo: string
  walk: boolean
  cleanMode: boolean
  debug: boolean
  cityKey?: string
  cityEntries?: CityCatalogEntry[]
}

function ExploreInner({ world, planet, branch, radiusKm, tier, lat, lon, heightKm, spanKm, spanKmY,
  backTo, walk, cleanMode, debug, climateResult, cityKey, cityEntries }: InnerProps) {
  const { t } = useTranslation('map')
  const navigate = useNavigate()
  const exploreToStellar = useCrossScaleZoomStore((s) => s.exploreToStellar)
  const { catalog } = useWorldSystemCatalog(world, branch)
  const planetCatalog = useQuery({
    queryKey: ['planets', world, branch],
    queryFn: () => api.getPlanets(world, branch),
    enabled: !!world,
    retry: false,
  })
  const skyBodyStyles = useMemo(() => {
    const types = new Map((catalog?.bodies ?? []).map(body => [body.id, body.body_type ?? null]))
    return (planetCatalog.data ?? []).map((row: {
      id?: string
      planet_type?: string | null
      body_type?: string | null
      hydrosphere?: { water_coverage?: number | null } | null
    }) => {
      const id = String(row.id ?? '')
      return {
        id,
        body_type: types.get(id) ?? row.body_type ?? null,
        planet_type: row.planet_type ?? null,
        hydrosphere: row.hydrosphere ?? null,
      }
    }).filter(row => row.id)
  }, [planetCatalog.data, catalog])
  const pressure = catalog?.bodies?.find(b => b.id === planet)?.atmosphere?.surface_pressure_atm
  const meta = useQuery({
    queryKey: ['mapMeta', world, planet, branch],
    queryFn: () => api.getMapMeta(world, planet, branch),
    enabled: !!world && !!planet,
    retry: false,
  })
  const { enabled: developerMode } = useDeveloperMode()
  const effectiveRadiusKm = meta.data?.radius_km && meta.data.radius_km > 0 ? meta.data.radius_km : radiusKm
  const revision = developerMode && !climateResult ? meta.data?.native_refinement?.revision : undefined
  const { inventory, native, preferBrowser } = useRefinementSources({ world, planet, branch, climateResult }, revision)
  const browserTiles = useMemo(() => (inventory.data ?? []).filter(tile => tile.radiusKm === effectiveRadiusKm),
    [inventory.data, effectiveRadiusKm])
  const sources = useMemo(() => ({
    browserTiles: browserTiles.filter(tile => tile.tier === tier), preferBrowser,
    native: native.data?.manifest.radius_km === effectiveRadiusKm && revision
      ? { manifest: native.data.manifest, url: native.data.url, revision } : undefined,
  }), [browserTiles, tier, preferBrowser, native.data, effectiveRadiusKm, revision])
  // Explorer flavour of the repository inspector: read/jump only (no conditioning,
  // no tile delete); jump flies the camera to the tile centre, jump-ground lands
  // right on the tile centre in ground mode.
  const [repoOpen, setRepoOpen] = useState(false)
  const [timeOpen, setTimeOpen] = useState(false)
  const [, setSearch] = useSearchParams()
  const [infoOpen, setInfoOpen] = useState(false)
  const [regime, setRegime] = useState<'space' | 'orbit' | 'ground' | 'fly'>('space')
  const [skyInfo, setSkyInfo] = useState<ExploreSkyInfo | null>(null)
  const [placeProbe, setPlaceProbe] = useState<ExplorePlaceProbe | null>(null)
  const infoOpenRef = useRef(false)
  infoOpenRef.current = infoOpen
  const onSkyInfo = useCallback((info: ExploreSkyInfo) => {
    if (infoOpenRef.current) setSkyInfo(info)
  }, [])
  // Place-info data (shared react-query cache with CesiumExplore; climate only
  // loads while the panel is open in ground/fly mode).
  const placeActive = infoOpen && (regime === 'ground' || regime === 'fly')
  useEffect(() => {
    if (regime !== 'ground' && regime !== 'fly') setInfoOpen(false)
  }, [regime])
  useEffect(() => {
    if (!placeActive) setPlaceProbe(null)
  }, [placeActive])
  const placeMesh = useQuery({
    queryKey: ['cvtMesh', world, planet, branch],
    queryFn: () => api.getCvtMesh(world, planet, branch),
    enabled: placeActive,
    retry: false,
    staleTime: Infinity,
  })
  const placeCellIdMap = useCellIdMap({ cvtMesh: placeMesh.data ?? null, width: 2048, height: 1024 })
  // Live camera readout for the top bar (lon/lat/altitude/AGL/heading/pitch), ~4 Hz.
  const [cam, setCam] = useState<{
    lat: number; lon: number; altKm: number; aglM: number; hdg: number; pitch: number
  } | null>(null)
  const [trackedCity, setTrackedCity] = useState(cityKey ?? '')
  const onCamera = useCallback((lat: number, lon: number, altKm: number, aglM: number, hdg: number, pitch: number) => {
    setCam({ lat, lon, altKm, aglM, hdg, pitch })
    if (cityEntries) {
      setTrackedCity(current => selectExplorerCity(cityEntries, planet, effectiveRadiusKm, { lat, lon, altKm }, current))
    }
  }, [cityEntries, planet, effectiveRadiusKm])
  // Camera reports start after warm-up and street placement. Only this
  // initial placement can wait for a plan or consume the URL's walk flag.
  const entering = cam === null
  const activeCityKey = !entering && regime === 'space' ? '' : trackedCity
  const cityPlanQuery = useQuery({
    queryKey: ['cityPlan', world, activeCityKey, branch ?? ''],
    queryFn: () => api.getCityPlan(world, activeCityKey, branch),
    enabled: Boolean(world && planet && activeCityKey),
    retry: false,
    staleTime: 60_000,
  })
  const cityPlan = activeCityKey && cityPlanQuery.data?.planet === planet ? cityPlanQuery.data : undefined
  const waitingForStreet = entering && walk && cityKey && cityPlanQuery.isPending
  const skyPossible = Boolean(catalog?.bodies?.some(body => body.id === planet))
  const [landSeq, setLandSeq] = useState(0)
  const [firstPersonSeq, setFirstPersonSeq] = useState(0)
  // The repository panel re-queries on its window; feeding it the live 4 Hz camera
  // made it flicker on every zoom/pan. Feed a trailing-debounced window instead.
  const [repoWindow, setRepoWindow] = useState({ lat, lon, spanKm, spanKmY })
  useEffect(() => {
    const timer = setTimeout(() => setRepoWindow({ lat, lon, spanKm, spanKmY }), 700)
    return () => clearTimeout(timer)
  }, [lat, lon, spanKm, spanKmY])
  // Explicit camera commands (repo tile jumps); URL echoes from the camera must
  // not re-trigger them, so they carry their own sequence number.
  const [jump, setJump] = useState<{ lat: number; lon: number; heightKm: number; seq: number; overhead?: boolean } | null>(null)

  const flyTo = useCallback((lat: number, lon: number, heightKm: number) => {
    setJump(prev => ({ lat, lon, heightKm, seq: (prev?.seq ?? 0) + 1, overhead: true }))
  }, [])

  const zoomOutToStellar = useCallback((info?: { planetDiameterPx?: number; atDays?: number }) => {
    if (!exploreToStellar) return
    const params = new URLSearchParams()
    if (planet) params.set('focus', planet)
    if (branch) params.set('branch', branch)
    params.set('focusMode', 'close-up')
    // Match the planet's on-screen diameter in the stellar view so the scale
    // switch does not visibly shrink/grow the planet.
    if (info?.planetDiameterPx && Number.isFinite(info.planetDiameterPx)) {
      params.set('framePx', info.planetDiameterPx.toFixed(1))
    }
    if (info?.atDays !== undefined && Number.isFinite(info.atDays) && Math.abs(info.atDays) > 1e-9) {
      params.set('at', String(info.atDays))
    }
    if (cleanMode) params.set('clean', '1')
    navigate(`/worlds/${encodeURIComponent(world)}/viewer3d?${params.toString()}`)
  }, [exploreToStellar, navigate, world, planet, branch, cleanMode])

  const summary = t('regionWindow.summary', { lat, lon, spanKm, spanKmY })

  return (
    <RegionMapWorkspace backTo={backTo} backLabel={t('regionWindow.back')} subtitle={summary}
      title={t('packs.entry.explore')} canRefine={false} inlineTools
      tools={
        <div data-tutorial-anchor="exploreTools" className="flex items-center gap-2">
        {cityPlan && (
          <Link
            to={`/worlds/${encodeURIComponent(world)}/city/${encodeURIComponent(activeCityKey)}${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`}
            className="rounded border border-neon-cyan/50 px-2 py-1 text-xs text-neon-cyan hover:bg-neon-cyan/10"
            data-testid="explore-city-link"
          >
            {t('city.cityLayerActive')}
          </Link>
        )}
        <span data-tutorial-anchor="exploreRegime" className="rounded border border-space-border px-2 py-1 font-mono text-[11px] text-gray-400"
          title={t(`explore.regimeHelp.${regime}`)}>
          {t(`explore.regime.${regime}`)}
        </span>
        {cam && (
          <span className="hidden rounded border border-space-border px-2 py-1 font-mono text-[11px] text-gray-400 sm:inline"
            title={t('explore.posHint')}>
            {t('explore.pos.lon')} {cam.lon.toFixed(2)}° · {t('explore.pos.lat')} {cam.lat.toFixed(2)}° · {t('explore.pos.altitude')} {cam.altKm >= 1 ? `${cam.altKm.toFixed(2)} km` : `${(cam.altKm * 1000).toFixed(0)} m`}
            {regime !== 'space' && (
              <> · {t('explore.pos.agl')} {cam.aglM >= 1000 ? `${(cam.aglM / 1000).toFixed(2)} km` : `${cam.aglM.toFixed(0)} m`}</>
            )}
            <span className="hidden lg:inline"> · {t('explore.pos.hdg')} {cam.hdg.toFixed(0)}° · {t('explore.pos.pitch')} {cam.pitch.toFixed(0)}°</span>
          </span>
        )}
        {regime === 'orbit' && (
          <button type="button" onClick={() => setFirstPersonSeq(seq => seq + 1)}
            title={t('explore.firstPersonHint')}
            className="rounded border border-space-border px-2 py-1 text-xs text-gray-300 transition-colors hover:border-gray-500 hover:text-gray-100">
            {t('explore.firstPerson')}
          </button>
        )}
        {regime === 'fly' && (
          <button type="button" onClick={() => setFirstPersonSeq(seq => seq + 1)}
            title={t('explore.orbitHint')}
            className="rounded border border-space-border px-2 py-1 text-xs text-gray-300 transition-colors hover:border-gray-500 hover:text-gray-100">
            {t('explore.orbit')}
          </button>
        )}
        {(regime === 'fly' || regime === 'orbit') && (
          <button type="button" onClick={() => setLandSeq(seq => seq + 1)}
            title={t('explore.landHint')}
            className="rounded border border-space-border px-2 py-1 text-xs text-gray-300 transition-colors hover:border-gray-500 hover:text-gray-100">
            {t('explore.land')}
          </button>
        )}
        {(regime === 'ground' || regime === 'fly') && (
          <button type="button" data-tutorial-anchor="explorePlaceInfo" aria-expanded={infoOpen}
            onClick={() => { setInfoOpen(open => !open); setRepoOpen(false); setTimeOpen(false) }}
            title={t('explore.placeInfo.toggleHint')}
            className={`rounded border px-2 py-1 text-xs transition-colors ${
              infoOpen
                ? 'border-neon-cyan/60 bg-neon-cyan/15 text-neon-cyan'
                : 'border-space-border text-gray-300 hover:border-gray-500 hover:text-gray-100'
            }`}>
            {t('explore.placeInfo.toggle')}
          </button>
        )}
        {skyPossible && (
          <button type="button" data-tutorial-anchor="exploreTime" aria-expanded={timeOpen}
            onClick={() => { setTimeOpen(open => !open); setRepoOpen(false); setInfoOpen(false) }}
            title={t('explore.timeHint')}
            className={`rounded border px-2 py-1 text-xs transition-colors ${
              timeOpen
                ? 'border-neon-cyan/60 bg-neon-cyan/15 text-neon-cyan'
                : 'border-space-border text-gray-300 hover:border-gray-500 hover:text-gray-100'
            }`}>
            {t('explore.time')}
          </button>
        )}
        <button type="button" data-tutorial-anchor="exploreRepo" aria-expanded={repoOpen}
          onClick={() => { setRepoOpen(open => !open); setTimeOpen(false); setInfoOpen(false) }}
          title={t('packs.repo.openHint')}
          className={`rounded border px-2 py-1 text-xs transition-colors ${
            repoOpen
              ? 'border-neon-cyan/60 bg-neon-cyan/15 text-neon-cyan'
              : 'border-space-border text-gray-300 hover:border-gray-500 hover:text-gray-100'
          }`}>
          {t('packs.repo.title')}
        </button>
        </div>
      }
      repoOverlay={infoOpen && regime !== 'space' && cam ? (
        <ExplorePlaceInfoPanel
          world={world} planet={planet} branch={branch} radiusKm={effectiveRadiusKm} tier={tier}
          cam={cam} meta={meta.data}
          cvtMesh={placeMesh.data ?? null} cellIdMap={placeCellIdMap}
          skyInfo={skyInfo} probe={placeProbe}
          onClose={() => setInfoOpen(false)} />
      ) : repoOpen ? (
        <RefinementRepoPanel world={world} planet={planet} branch={branch}
          lat={repoWindow.lat} lon={repoWindow.lon} spanKm={repoWindow.spanKm} spanKmY={repoWindow.spanKmY}
          tier={tier} onTierChange={next => setSearch(previous => {
            const params = new URLSearchParams(previous)
            params.set('tier', next)
            return params
          }, { replace: true })}
          browserTiles={browserTiles} nativeManifest={sources.native?.manifest}
          mode="explore"
          tab="tiles" onTabChange={() => {}}
          onClose={() => setRepoOpen(false)}
          jumpHint={t('explore.jumpHint')}
          onJump={(jumpLat, jumpLon, jumpSpan) => {
            const heightKm = spanToHeightKm(jumpSpan)
            setJump(prev => ({ lat: jumpLat, lon: jumpLon, heightKm, seq: (prev?.seq ?? 0) + 1 }))
            setRepoOpen(false)
          }}
          onJumpGround={(jumpLat, jumpLon) => {
            // heightKm 0 → jumpTo's ground path (eye above the tile-centre terrain)
            setJump(prev => ({ lat: jumpLat, lon: jumpLon, heightKm: 0, seq: (prev?.seq ?? 0) + 1 }))
            setRepoOpen(false)
          }} />
      ) : undefined}>
      <CesiumExplore world={world} planet={planet} branch={branch} radiusKm={effectiveRadiusKm} tier={tier}
        lat={lat} lon={lon} heightKm={heightKm} sources={sources}
        waitingForStreet={Boolean(waitingForStreet)}
        meta={inventory.isPending || (revision && native.isPending) ? undefined : meta.data} pressureAtm={pressure}
        walk={entering && walk} debug={debug && !cleanMode} cleanMode={cleanMode}
        skyCatalog={(catalog ?? null) as SkyCatalog | null}
        skyBodyStyles={skyBodyStyles}
        observerLat={cam?.lat ?? lat} observerLon={cam?.lon ?? lon}
        timeOpen={timeOpen}
        cityEntries={cityEntries}
        onFlyTo={flyTo}
        jump={jump} landSeq={landSeq} firstPersonSeq={firstPersonSeq}
        onCameraChange={onCamera} onSkyInfo={onSkyInfo}
        infoOpen={placeActive} onPlaceProbe={setPlaceProbe}
        onZoomOutPastMin={zoomOutToStellar} onRegimeChange={setRegime}
        cityPlan={cityPlan} cityEntry={entering && Boolean(cityKey)} />
    </RegionMapWorkspace>
  )
}
