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
import { useFlightSources } from '../viewers/explore/useFlightSources'
import { waterQualityKey } from '../api/terrainWater'
import { api } from '../api/client'
import { useCityCatalog } from '../api/useCityCatalog'
import type { CityCatalogEntry } from '../api/city'
import { compatibleCityPlan, selectExplorerCity } from '../viewers/explore/exploreCitySelection'
import { useCrossScaleZoomStore } from '../stores/crossScaleZoomSettings'
import { useDeveloperMode } from '../stores/devModeStore'
import { encodeRegionWindow, readRegionWindow, REGION_WINDOW_PARAM, windowSpanY } from '../viewers/map/regionWindow'
import { heightToSpanKm, spanToHeightKm } from '../viewers/map/crossScaleZoom'
import RegionMapWorkspace from '../viewers/packs/RegionMapWorkspace'
import ExplorePanelFrame from '../viewers/explore/ExplorePanel'
import ExploreToolbar, { type ExploreCameraReadout, type ExplorePanel } from '../viewers/explore/ExploreToolbar'
import type { ExploreCameraCommand, ExploreRegime } from '../viewers/explore/exploreCamera'
import CesiumExplore from '../viewers/explore/CesiumExplore'
import ExplorePlaceInfoPanel, { type ExploreSkyInfo } from '../viewers/explore/ExplorePlaceInfoPanel'
import type { ExplorePlaceProbe } from '../viewers/explore/exploreTileProtocol'
import RefinementRepoPanel from '../viewers/packs/RefinementRepoPanel'
import { useRefinementSources } from '../viewers/packs/useRefinementWindow'
import useCellIdMap from '../viewers/map/useCellIdMap'
import { usePlanetStyles } from '../components/world/usePlanetStyles'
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
  const citiesQuery = useCityCatalog(world, branch)
  const cityEntry = cityKey ? citiesQuery.data?.cities.find(entry => entry.settlement_key === cityKey) : undefined
  const compatibleEntry = !!cityEntry && (!cityEntry.planet || !routePlanet || cityEntry.planet === routePlanet)
  const planet = routePlanet || cityEntry?.planet || ''
  const climateResult = search.get('climateResult') || undefined
  const radiusKm = Number(search.get('radius')) || 6371
  const tier = (search.get('tier') ?? (compatibleEntry ? cityEntry.tile?.tier_id : null)) === '30m' ? '30m' : '90m'
  const walk = search.get('walk') === '1'
  const cleanMode = search.get('clean') === '1'
  const { enabled: devMode } = useDeveloperMode()
  const debug = search.get('debug') === '1' || (devMode && search.get('debug') !== '0')
  // Continuous camera state; legacy ?window= deep links are converted on entry.
  const legacy = readRegionWindow(search.get(REGION_WINDOW_PARAM), radiusKm)
  const regionEntry = !!readRegionWindow(search.get('region'), radiusKm) &&
    /^[a-f0-9]{64}$/.test(search.get('water') ?? '')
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


  // Validate old street links before requesting a plan or choosing a street-level pose.
  if (cityKey && citiesQuery.isPending && world) {
    return <div role="status">{t('city.loading')}</div>
  }
  if (!world || !planet || (cityKey && !legacy && ((entryLat == null && !Number.isFinite(anchor?.lat)) ||
    (entryLon == null && !Number.isFinite(anchor?.lon))))) {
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
    fitCity={compatibleEntry && !legacy && entryLat == null && entryLon == null && !search.has('height')}
    aimAtRegion={!cityKey && !walk && entryLat != null && entryLon != null &&
      (regionEntry || search.get('aim') === 'region')}
    autoDaylight={(compatibleEntry || regionEntry) && !cleanMode && !search.has('at')}
    walk={walk} cleanMode={cleanMode} showTime={search.get('showTime') === '1'} debug={debug} climateResult={climateResult}
    cityKey={compatibleEntry ? cityKey : undefined} cityEntries={citiesQuery.data?.cities} />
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
  walk: boolean
  autoDaylight: boolean
  cleanMode: boolean
  showTime: boolean
  debug: boolean
  fitCity: boolean
  aimAtRegion: boolean
  cityKey?: string
  cityEntries?: CityCatalogEntry[]
}

function ExploreInner({ world, planet, branch, radiusKm, tier, lat, lon, heightKm, spanKm, spanKmY,
  walk, autoDaylight, cleanMode, showTime, debug, climateResult, fitCity, aimAtRegion, cityKey, cityEntries }: InnerProps) {
  const { t } = useTranslation('map')
  const navigate = useNavigate()
  const exploreToStellar = useCrossScaleZoomStore((s) => s.exploreToStellar)
  const { catalog } = useWorldSystemCatalog(world, branch)
  const skyBodyStyles = usePlanetStyles(world, branch, catalog?.bodies)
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
  const [search, setSearch] = useSearchParams()
  const [cam, setCam] = useState<ExploreCameraReadout | null>(null)
  const flight = useFlightSources(
    world, planet, branch, effectiveRadiusKm, !!meta.data && !climateResult && !meta.data.browser_heightmap,
    !!meta.data?.flight_sheets, search.get('water'), cam?.lat ?? lat, cam?.lon ?? lon,
    cityEntries?.some(item => item.tile?.window) ? cityEntries : undefined, cityKey,
  )
  const sources = useMemo(() => ({
    flights: flight.flights,
    browserTiles: browserTiles.filter(tile => tile.tier === tier), preferBrowser,
    native: native.data?.manifest.radius_km === effectiveRadiusKm && revision
      ? { manifest: native.data.manifest, url: native.data.url, revision } : undefined,
  }), [flight.flights, browserTiles, tier, preferBrowser, native.data, effectiveRadiusKm, revision])
  // Explorer flavour of the repository inspector: read/jump only (no conditioning,
  // no tile delete); jump flies the camera to the tile centre, jump-ground lands
  // right on the tile centre in ground mode.
  const [panel, setPanel] = useState<ExplorePanel | null>(null)
  const activeButton = useRef<HTMLButtonElement>(null)
  const closePanel = useCallback(() => {
    activeButton.current?.focus({ preventScroll: true })
    setPanel(null)
  }, [])
  const infoOpen = panel === 'info'
  const [regime, setRegime] = useState<ExploreRegime>('space')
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
    if (infoOpen && regime !== 'ground' && regime !== 'fly') setPanel(null)
  }, [regime, infoOpen])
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
  const city = cityEntries?.find(item => item.settlement_key === activeCityKey)
  const plan = cityPlanQuery.data
  const digest = city?.tile?.window
  const matched = activeCityKey && plan?.planet === planet && compatibleCityPlan(
    plan, city, flight.parent, digest ? flight.entries?.get(digest) : undefined,
  ) ? plan : undefined
  // Placement may request the flight. Do not draw streets until the worker
  // has decoded the matching sheet, including its embedded version metadata.
  const cityPlan = !digest || flight.loaded[digest] ? matched : undefined
  const cityUnavailable = activeCityKey && meta.data && !flight.pending && !cityPlanQuery.isPending &&
    (!matched || (digest && flight.loaded[digest] === false))
  const waitingForCity = entering && cityKey && cityPlanQuery.isPending
  const skyPossible = Boolean(catalog?.bodies?.some(body => body.id === planet))
  const [cameraCommand, setCameraCommand] = useState<ExploreCameraCommand | null>(null)
  // The URL describes the entry pose. After navigation, centre the repository
  // and regional link on the live camera, not on the original deep link.
  const viewLat = cam?.lat ?? lat
  const viewLon = cam?.lon ?? lon
  const viewSpan = cam ? heightToSpanKm(cam.altKm) : spanKm
  const viewSpanY = viewSpan * (spanKmY / spanKm)
  const [repoWindow, setRepoWindow] = useState({ lat, lon, spanKm, spanKmY })
  useEffect(() => {
    if (panel !== 'repo') return
    const timer = setTimeout(() => setRepoWindow({
      lat: viewLat, lon: viewLon, spanKm: viewSpan, spanKmY: viewSpanY,
    }), 700)
    return () => clearTimeout(timer)
  }, [panel, viewLat, viewLon, viewSpan, viewSpanY])
  const fallbackRegion = useMemo(() => {
    const { lat, lon, spanKm } = repoWindow
    const params = new URLSearchParams()
    params.set('world', world)
    params.set('planet', planet)
    if (branch) params.set('branch', branch)
    if (climateResult) params.set('climateResult', climateResult)
    params.set('radius', String(effectiveRadiusKm))
    params.set(REGION_WINDOW_PARAM, `${lat},${lon},${Math.min(550, Math.max(10, spanKm))}`)
    params.set('tier', tier)
    return `/packs?${params}`
  }, [world, planet, branch, climateResult, effectiveRadiusKm, repoWindow, tier])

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
    if (cleanMode && showTime) params.set('showTime', '1')
    navigate(`/worlds/${encodeURIComponent(world)}/viewer3d?${params.toString()}`)
  }, [exploreToStellar, navigate, world, planet, branch, cleanMode, showTime])

  const pinned = search.get('water')
  const entryRange = readRegionWindow(search.get('region'), effectiveRadiusKm)
  const backTo = (pinned && flight.link(pinned, entryRange ? encodeRegionWindow(entryRange) : undefined)) ||
    (flight.current && flight.link(flight.current.digest)) || fallbackRegion
  const summary = t('regionWindow.summary', { lat, lon, spanKm, spanKmY })

  return (
    <RegionMapWorkspace backTo={backTo} backLabel={t('regionWindow.back')} subtitle={summary}
      title={t('packs.entry.explore')} canRefine={false} view="explore"
      tools={<ExploreToolbar regime={regime} cam={cam} skyPossible={skyPossible}
        cityPath={cityPlan
          ? `/worlds/${encodeURIComponent(world)}/city/${encodeURIComponent(activeCityKey)}${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`
          : undefined}
        panel={panel} activeButton={activeButton} onPanel={next => {
          if (next === 'repo') setRepoWindow({ lat: viewLat, lon: viewLon, spanKm: viewSpan, spanKmY: viewSpanY })
          setPanel(next)
        }}
        onCommand={action => setCameraCommand(prev => ({ action, seq: (prev?.seq ?? 0) + 1 }))} />}
      repoOverlay={infoOpen && regime !== 'space' && cam ? (
        <ExplorePlaceInfoPanel
          world={world} planet={planet} branch={branch} radiusKm={effectiveRadiusKm} tier={tier}
          regionalLink={flight.current && flight.link(flight.current.digest)} cam={cam} meta={meta.data}
          cvtMesh={placeMesh.data ?? null} cellIdMap={placeCellIdMap}
          skyInfo={skyInfo} probe={placeProbe}
          onClose={closePanel} />
      ) : panel === 'repo' ? (
        <ExplorePanelFrame className="explore-repository" title={t('packs.repo.title')} onClose={closePanel}>
          <RefinementRepoPanel world={world} planet={planet} branch={branch} climateResult={climateResult}
            lat={repoWindow.lat} lon={repoWindow.lon} spanKm={repoWindow.spanKm} spanKmY={repoWindow.spanKmY}
            tier={tier} onTierChange={next => setSearch(previous => {
              const params = new URLSearchParams(previous)
              params.set('water', 'off')
              params.set('tier', next)
              return params
            }, { replace: true })}
            browserTiles={browserTiles} nativeManifest={sources.native?.manifest}
            mode="explore"
            tab="tiles" onTabChange={() => {}}
            regionLink={backTo}
            jumpHint={t('explore.jumpHint')}
            onJump={(jumpLat, jumpLon, jumpSpan) => {
              const heightKm = spanToHeightKm(jumpSpan)
              setJump(prev => ({ lat: jumpLat, lon: jumpLon, heightKm, seq: (prev?.seq ?? 0) + 1 }))
              setPanel(null)
            }}
            onJumpGround={(jumpLat, jumpLon) => {
              // heightKm 0 → jumpTo's ground path (eye above the tile-centre terrain)
              setJump(prev => ({ lat: jumpLat, lon: jumpLon, heightKm: 0, seq: (prev?.seq ?? 0) + 1 }))
              setPanel(null)
            }} />
        </ExplorePanelFrame>
      ) : undefined}>
      {!cleanMode && !panel && (cityUnavailable || flight.failed || flight.flights?.length) ? (
        <Link to={backTo} data-testid="flight-source" data-explore-obstacle
          className="absolute right-3 top-3 z-[440] max-w-[55%] rounded-lg border border-space-border bg-space-panel/90 px-3 py-2 text-xs text-neon-cyan">
          {cityUnavailable ? t('desk.cityUnavailable') : flight.failed ? t('desk.flightFailed') : flight.current ? flight.status ?
            flight.current.tier.replace('m',' m')+' · '+t(waterQualityKey(flight.current.water_mode))
            : t('desk.loading') : flight.edge?t('desk.flightEdge'):t('desk.world')}
        </Link>
      ) : null}
      <CesiumExplore onFlight={flight.onFlight} world={world} planet={planet} branch={branch} radiusKm={effectiveRadiusKm} tier={tier}
        lat={lat} lon={lon} heightKm={heightKm} sources={sources}
        waitingForCity={Boolean(waitingForCity)} fitCity={fitCity} aimAtRegion={aimAtRegion} cityLanding={!!cityKey && walk} autoDaylight={autoDaylight}
        meta={flight.pending || inventory.isPending || (revision && native.isPending) ? undefined : meta.data} pressureAtm={pressure}
        walk={entering && walk && (!cityKey || !!matched)} debug={debug && !cleanMode} cleanMode={cleanMode}
        skyCatalog={(catalog ?? null) as SkyCatalog | null}
        skyBodyStyles={skyBodyStyles}
        observerLat={cam?.lat ?? lat} observerLon={cam?.lon ?? lon}
        inputMode={!panel && cam ? regime : undefined}
        onCloseTime={closePanel}
        timeOpen={cleanMode ? showTime : panel === 'time'}
        cityEntries={cityEntries}
        onFlyTo={flyTo}
        jump={jump} cameraCommand={cameraCommand}
        onCameraChange={onCamera} onSkyInfo={onSkyInfo}
        infoOpen={placeActive} onPlaceProbe={setPlaceProbe}
        onZoomOutPastMin={zoomOutToStellar} onRegimeChange={setRegime}
        currentFlight={flight.current?.digest} cityPlan={cityPlan} entryPlan={entering && cityKey ? matched : undefined} />
    </RegionMapWorkspace>
  )
}
