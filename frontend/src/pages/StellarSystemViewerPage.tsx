import { reconcileBodies } from '../stellar/structure'
import StructureActions from '../stellar/StructureActions'
import { useWorldParameterWorkspace } from '../components/world/worldParameterWorkspace'
import { applyBody, applyOrbits } from '../stellar/orbit'
import { useBodyOverlay, useOrbitOverlay, useStarOverlay } from '../stellar/useStellarPreview'
import { previewCatalog } from '../stellar/model'
/**
 * StellarSystemViewerPage — standalone 3D stellar system visualisation.
 *
 * Extracted from WorldDetail's "3D 视图" tab into a first-class route at
 *   /worlds/:worldName/viewer3d
 *
 * Supports branch selection via ?branch= URL search parameter.
 *
 * Route C (planet terrain textures): loads elevation data for every planet
 * that has map data and generates a low-res equirectangular texture so the
 * planet sphere shows real terrain colours instead of a procedural tint.
 */

import { useParams, useSearchParams, useNavigate, Link } from 'react-router-dom'
import { useCrossScaleZoomStore } from '../stores/crossScaleZoomSettings'
import { useQuery, useQueries } from '@tanstack/react-query'
import { useState, useEffect, useMemo, useCallback, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import * as THREE from 'three'
import type { PlanetMaps } from '../viewers/celestial/clouds'
import { api } from '../api/client'
import {
  catalogStarToStarData,
  catalogBodyToPlanetData,
} from '../api/catalogAdapter'
import StellarSystemViewer from '../viewers/StellarSystemViewer'
import type { CosmicScale } from '../viewers/CosmicScaleGroups'
import AtlasIcon from '../components/AtlasIcon'
import { CleanModeExitButton } from '../components/map/CleanModeControls'
import { useCelestialName } from '../i18n/celestialNames'
import { decodePngToFloat32 } from '../viewers/map/utils/elevationDecode'
import { useSurfacePicture } from '../viewers/map/useSurfacePicture'
import { truthRasterMeta } from '../viewers/map/elevationSource'
import type { MapMetadata } from '../viewers/map/types'
import type { SelectedBody } from '../viewers/InfoPanel'
import { stellarTrackingId, type StellarFocusMode } from '../viewers/utils/stellarCamera'
import MapTopStatusBar from '../components/map/MapTopStatusBar'
import WorldContextSlot from '../components/map/WorldContextSlot'
import { WorldViewNotice } from '../components/world/WorldViewNotice'
import { usePlanetStyles } from '../components/world/usePlanetStyles'
import { useWorldSystemCatalog } from '../components/world/useWorldSystemCatalog'
import { useSkyTime } from '../viewers/sky/useSkyTime'
import { SkyTimePanel } from '../viewers/sky/SkyTimePanel'

const actionClass = 'inline-flex min-h-10 items-center justify-center gap-1.5 rounded-md border border-space-border px-2.5 text-sm font-medium text-gray-200 hover:bg-space-surface'
const combineQueryData = <Data,>(results: { data?: Data }[]) => results.map(({ data }) => data)

/** Composes a coarse satellite picture for one planet through the shared surface
 *  composer — the same worker and OPFS cache as the map satellite layer — and
 *  lifts the texture to the parent. Low precision (1024×512 from the exchange
 *  raster plus mesh biomes, no truth download) keeps the stellar view cheap.
 *  Renders nothing. */
function PlanetSatelliteTexture({ world, planet, branch, meta, elevation, onTexture }: {
  world: string
  planet: string
  branch: string | null
  meta: MapMetadata | undefined
  elevation: { values: Float32Array; width: number; height: number } | null
  onTexture: (planet: string, texture: PlanetMaps | null) => void
}) {
  const meshQuery = useQuery({
    queryKey: ['cvtMesh', world, planet, branch] as const,
    queryFn: () => api.getCvtMesh(world, planet, branch),
    enabled: !!world && !!planet,
    retry: false,
    staleTime: Infinity,
  })
  const mesh = meshQuery.data ?? null
  const texture = useSurfacePicture({
    world, planet, branch, mesh, cellIdMap: null,
    width: 1024, height: 512,
    seaLevelM: meta?.sea_level_m ?? 0,
    elevMinM: truthRasterMeta(meta)?.minM ?? meta?.elevation_min_m ?? -1,
    elevMaxM: truthRasterMeta(meta)?.maxM ?? meta?.elevation_max_m ?? 1,
    enabled: !!mesh && !!elevation,
    coarseElevation: elevation && meta ? {
      elevation: elevation.values, width: elevation.width, height: elevation.height,
      minM: meta.elevation_min_m, maxM: meta.elevation_max_m, seaLevelM: meta.sea_level_m,
    } : null,
    coarseOnly: true,
  })
  const url = meta?.cloud_atlas ? api.cloudAtlasUrl(world, planet, branch) : undefined
  const [atlas, setAtlas] = useState<{ url: string; texture: THREE.Texture }>()
  useEffect(() => {
    if (!url) return
    let active = true
    const image = new THREE.TextureLoader().load(url, loaded => {
      loaded.wrapS = THREE.RepeatWrapping
      if (active) setAtlas({ url, texture: loaded })
    })
    return () => { active = false; image.dispose() }
  }, [url])
  useEffect(() => {
    const clouds = atlas && atlas.url === url && meta?.cloud_atlas
      ? { texture: atlas.texture, heights: meta.cloud_atlas } : undefined
    onTexture(planet, texture ? { terrain: texture, clouds } : null)
    return () => onTexture(planet, null)
  }, [planet, texture, url, atlas, meta?.cloud_atlas, onTexture])
  return null
}

export default function StellarSystemViewerPage() {
  const { worldName } = useParams()
  const [params] = useSearchParams()
  const selectedBranch = params.get('branch') || null
  return <StellarWorkspace key={JSON.stringify([worldName, selectedBranch])}
    worldName={worldName} selectedBranch={selectedBranch} />
}

function StellarWorkspace({ worldName, selectedBranch }: { worldName?: string; selectedBranch: string | null }) {
  const { t } = useTranslation('common')
  const { t: wt } = useTranslation('worlds')
  const workspace = useWorldParameterWorkspace()
  const editing = workspace?.open && workspace.section === 'astronomy'
  const celestialName = useCelestialName(worldName)
  const [searchParams, setSearchParams] = useSearchParams()
  const navigate = useNavigate()
  const stellarZoomTarget = useCrossScaleZoomStore((s) => s.stellarZoomTarget)
  const rawScale = searchParams.get('scale')
  const viewScale: CosmicScale =
    rawScale === 'galaxy' || rawScale === 'neighborhood' ? rawScale : 'system'
  const [scaleRequestNonce, setScaleRequestNonce] = useState(0)
  const setViewScale = useCallback((next: CosmicScale, fly = false) => {
    setSearchParams((prev) => {
      const params = new URLSearchParams(prev)
      if (next === 'system') params.delete('scale')
      else params.set('scale', next)
      return params
    }, { replace: true })
    if (fly) setScaleRequestNonce((n) => n + 1)
  }, [setSearchParams])
  const { data: galaxyData } = useQuery({
    queryKey: ['galaxyNeighborhood', worldName, selectedBranch],
    queryFn: () => api.getGalaxyNeighborhood(worldName!, 120, selectedBranch),
    enabled: !!worldName,
    staleTime: Infinity,
    retry: false,
  })
  const cleanMode = searchParams.get('clean') === '1'
  const showTime = searchParams.get('showTime') === '1'
  const setCleanMode = useCallback((v: boolean) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev)
      if (v) next.set('clean', '1')
      else next.delete('clean')
      return next
    }, { replace: true })
  }, [setSearchParams])
  useEffect(() => {
    if (!cleanMode) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setCleanMode(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [cleanMode, setCleanMode])
  const requestedBodyId = searchParams.get('focus')
  const requestedFocusMode = searchParams.get('focusMode')
  // Capture initial framing intent once: it drives the viewer's very first
  // camera pose (direct close-up) rather than a flight after a system overview.
  const initialCloseUpRef = useRef(requestedFocusMode === 'close-up')
  const initialFrameDiameterPxRef = useRef<number | undefined>(
    Number(searchParams.get('framePx')) > 0 ? Number(searchParams.get('framePx')) : undefined,
  )
  const [detailsBodyId, setDetailsBodyId] = useState<string | null>(null)
  const [timeOpen, setTimeOpen] = useState(false)
  const skyTime = useSkyTime()
  useEffect(() => {
    if (viewScale !== 'system') setTimeOpen(false)
  }, [viewScale])
  const detailsButton = useRef<HTMLButtonElement>(null)
  const [focusRequest, setFocusRequest] = useState<{ id: string; mode: StellarFocusMode; nonce: number } | null>(null)

  const selectBody = useCallback((id: string | null, openDetails = false) => {
    setFocusRequest(last => id ? { id, mode: 'center', nonce: (last?.nonce ?? 0) + 1 } : null)
    setDetailsBodyId(openDetails ? id : null)
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev)
      if (id) next.set('focus', id)
      else next.delete('focus')
      return next
    }, { replace: true })
  }, [setSearchParams])

  const handleSelectionChange = useCallback((body: SelectedBody) => {
    selectBody(body?.data.id ?? null, !editing)
  }, [selectBody, editing])

  const requestFocus = (id: string, mode: StellarFocusMode) => {
    if (mode === 'orbit') setDetailsBodyId(null)
    setFocusRequest((last) => ({ id, mode, nonce: (last?.nonce ?? 0) + 1 }))
  }

  // --- Stellar system data ---
  // The system catalog (derived) is the single merged source for stars,
  // orbits and positions. Surface styles are shared with the explorer.

  const { catalog: derivedCatalog, error: catalogError, loading: isLoading, unbuilt, browserWorld } =
    useWorldSystemCatalog(worldName, selectedBranch)

  const inputs = workspace?.stellarInputs
  const builtCatalog = useMemo(() => reconcileBodies(derivedCatalog, inputs), [derivedCatalog, inputs])
  const active = useStarOverlay(state => state.active)
  const overlay = active && active.world === worldName && active.branch === selectedBranch && active.id === requestedBodyId && editing ? active : null
  const bodyDraft = useBodyOverlay(s => s.active)
  const bodyPreview = editing && bodyDraft && bodyDraft.world === worldName && bodyDraft.branch === selectedBranch &&
    bodyDraft.id === requestedBodyId ? bodyDraft.body : null
  const orbitDraft = useOrbitOverlay(s => s.active)
  const orbitPreview = editing && orbitDraft && orbitDraft.world === worldName && orbitDraft.branch === selectedBranch &&
    orbitDraft.id === requestedBodyId ? orbitDraft.orbit : null
  const catalog = useMemo(() => {
    if (!builtCatalog) return builtCatalog
    if (bodyPreview) return applyBody(builtCatalog, bodyPreview)
    if (overlay) return previewCatalog(builtCatalog, overlay.id, overlay.star)
    return orbitPreview ? applyOrbits(builtCatalog, [orbitPreview]) : builtCatalog
  }, [builtCatalog, overlay, orbitPreview, bodyPreview])
  const stars = useMemo(() => (catalog?.stars ?? []).map((star) => ({
    ...star, name: celestialName(star.id, star.name),
  })), [catalog, celestialName])
  const bodies = useMemo(() => (catalog?.bodies ?? []).map((body) => ({
    ...body, name: celestialName(body.id, body.name),
  })), [catalog, celestialName])

  const stellarSystem = useMemo(() => {
    if (!catalog) return null
    const periods = new Map(
      (catalog.bodies ?? []).map(body => [body.id, body.orbit?.period_days]),
    )
    return {
      stars: stars.map(catalogStarToStarData),
      orbits: (catalog.orbits ?? []).map(orbit => {
        const period = periods.get(orbit.body_id)
        return period !== undefined && period !== null
          ? { ...orbit, period_days: period }
          : orbit
      }),
    }
  }, [catalog, stars])

  const planetStyles = usePlanetStyles(worldName, selectedBranch, bodies)
  const planets = useMemo(() => {
    const styles = new Map(planetStyles.map(row => [row.id, row]))
    return bodies.map(body => {
      const planet = catalogBodyToPlanetData(body)
      const style = styles.get(body.id)
      if (bodyPreview?.id === body.id) planet.planet_type = bodyPreview.planet_type
      if (!style) return planet
      return {
        ...planet,
        body_type: style.body_type ?? undefined,
        planet_type: bodyPreview?.id === body.id ? bodyPreview.planet_type : style.planet_type ?? planet.planet_type,
        hydrosphere: style.hydrosphere ? { water_coverage: style.hydrosphere.water_coverage ?? undefined } : null,
        axial_tilt_deg: style.axial_tilt_deg ?? planet.axial_tilt_deg,
        rotation_period_days: style.rotation_period_days ?? planet.rotation_period_days,
      }
    })
  }, [bodies, planetStyles, bodyPreview])
  const selectedPlanet = planets.find((planet) => planet.id === requestedBodyId)
  const selectedStar = stellarSystem?.stars.find((star) => star.id === requestedBodyId)
  const focusBodyId = selectedPlanet?.id ?? selectedStar?.id
  const physicalFocus = editing && searchParams.has('editBody') ? selectedPlanet?.id : null
  useEffect(() => {
    if (physicalFocus) setFocusRequest(last => ({ id: physicalFocus, mode: 'close-up', nonce: (last?.nonce ?? 0) + 1 }))
  }, [physicalFocus])
  const orbitFocus = editing && searchParams.has('editOrbit') && selectedPlanet ? selectedPlanet.id : null
  useEffect(() => {
    if (orbitFocus) setFocusRequest(last => ({ id: orbitFocus, mode: 'orbit', nonce: (last?.nonce ?? 0) + 1 }))
  }, [orbitFocus])
  const focusMode = focusRequest && focusRequest.id === focusBodyId ? focusRequest.mode : 'center'
  const selectedOrbit = stellarSystem?.orbits.find(orbit => orbit.body_id === focusBodyId && orbit.semi_major_axis_au > 0)
  const hasOrbit = !!selectedOrbit
  const trackingId = stellarTrackingId(focusBodyId, focusMode, selectedOrbit?.parent_id)
  const anchorName = bodies.find(body => body.id === trackingId)?.name
    ?? stars.find(star => star.id === trackingId)?.name ?? trackingId
  const trackingLabel = trackingId
    ? t(focusMode === 'orbit' ? 'stellar.orbitCenter' : 'stellar.following', { name: anchorName?.split(' · ')[0] })
    : t('stellar.refocus')
  const trackingAction = trackingId ? t('stellar.stopFollowing') : t('stellar.refocus')
  const hasBodyRadius = (selectedPlanet?.radius ?? selectedStar?.derived?.computed_radius ?? selectedStar?.radius ?? 0) > 0
  const detailsOpen = !!focusBodyId && focusBodyId === detailsBodyId

  // Catalog lookups for the InfoPanel's rich field groups (orbit elements,
  // derived thermal/season fields, atmosphere composition, star age/HZ).
  const bodyCatalog = useMemo(
    () => new Map(bodies.map((body) => [body.id, body])),
    [bodies],
  )
  const starCatalog = useMemo(
    () => new Map(stars.map((star) => [star.id, star])),
    [stars],
  )

  const { data: habitableZones, isError: hzError } = useQuery({
    queryKey: ['habitable-zones', worldName, selectedBranch],
    queryFn: () => api.getHabitableZones(worldName!, selectedBranch),
    enabled: !!worldName && !!catalog && !isLoading && !browserWorld,
    retry: false,
  })

  // --- Planet terrain textures (Route C) ---

  // 1. Which planets have map data?
  const { data: mapPlanetIds } = useQuery({
    queryKey: ['mapPlanets', worldName, selectedBranch],
    queryFn: () => api.listMapPlanets(worldName!, selectedBranch),
    enabled: !!worldName,
    retry: false,
  })

  // 2. Fetch CVT mesh for the selected planet (enables terrain summary in InfoPanel)
  const selectedPlanetId = selectedPlanet?.id
  const mapPath = selectedPlanetId && mapPlanetIds?.includes(selectedPlanetId) ? encodeURIComponent(selectedPlanetId) : null
  // Initial close-up arrival is handled synchronously by the viewer's first
  // camera pose; only strip the one-shot URL hints afterwards.
  useEffect(() => {
    if (requestedFocusMode === null && !searchParams.has('framePx')) return
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev)
      next.delete('focusMode')
      next.delete('framePx')
      return next
    }, { replace: true })
  }, [requestedFocusMode, searchParams, setSearchParams])
  const branchQuery = selectedBranch ? `?${new URLSearchParams({ branch: selectedBranch })}` : ''
  const worldPath = `/worlds/${encodeURIComponent(worldName ?? '')}`
  const { data: selectedPlanetCvtMesh } = useQuery({
    queryKey: ['cvtMesh', worldName, selectedPlanetId, selectedBranch] as const,
    queryFn: () => api.getCvtMesh(worldName!, selectedPlanetId!, selectedBranch),
    enabled: !!worldName && !!mapPath && detailsOpen,
    retry: false,
    staleTime: Infinity,
  })

  // 3. Batch-load map metadata for each planet that has a map
  const mapMeta = useQueries({
    queries: (mapPlanetIds ?? []).map((pid) => ({
      queryKey: ['mapMeta', worldName, pid, selectedBranch] as const,
      queryFn: () => api.getMapMeta(worldName!, pid, selectedBranch),
      enabled: !!worldName && !!mapPlanetIds,
      retry: false,
    })),
    combine: combineQueryData,
  })

  // 4. Batch-load elevation PNGs; each planet texture is hypsometric from them.
  const elevationBlobs = useQueries({
    queries: (mapPlanetIds ?? []).map((pid, i) => ({
      queryKey: ['elevationBlob', worldName, pid, selectedBranch] as const,
      queryFn: () => api.getElevationBlob(worldName!, pid, selectedBranch),
      enabled: !!worldName && !!mapPlanetIds && !!mapMeta[i],
      retry: false,
      staleTime: Infinity,
    })),
    combine: combineQueryData,
  })

  // 5. Async: decode each loaded PNG blob → Float32Array, then store
  const [elevData, setElevData] = useState<Map<string, Float32Array>>(new Map())
  const [elevDataDims, setElevDataDims] = useState<Map<string, { w: number; h: number }>>(new Map())

  useEffect(() => {
    if (!mapPlanetIds) return
    let cancelled = false

    async function load() {
      const dataMap = new Map<string, Float32Array>()
      const dimsMap = new Map<string, { w: number; h: number }>()

      for (let i = 0; i < mapPlanetIds!.length; i++) {
        if (cancelled) return
        const pid = mapPlanetIds![i]
        const blob = elevationBlobs[i]
        if (!blob) continue
        try {
          const { data, width, height } = await decodePngToFloat32(blob)
          dataMap.set(pid, data)
          dimsMap.set(pid, { w: width, h: height })
        } catch {
          // Skip planets whose elevation PNG can't be decoded
        }
      }

      if (!cancelled) {
        setElevData(dataMap)
        setElevDataDims(dimsMap)
      }
    }

    load()
    return () => { cancelled = true }
  }, [mapPlanetIds, elevationBlobs])

  // Satellite pictures composed by the shared surface composer (one child per
  // mapped planet). Mapped planets wait for the satellite texture instead of
  // showing a hypsometric elevation ramp first; until it arrives PlanetMesh
  // keeps its solid procedural colour.
  const [satTextures, setSatTextures] = useState<Map<string, PlanetMaps>>(new Map())
  const handleSatTexture = useCallback((planet: string, texture: PlanetMaps | null) => {
    setSatTextures(prev => {
      const next = new Map(prev)
      if (texture) next.set(planet, texture)
      else next.delete(planet)
      return next
    })
  }, [])

  const planetTextures = useMemo(() => {
    const map = new Map<string, PlanetMaps>()
    if (!mapPlanetIds) return map
    for (const pid of mapPlanetIds) {
      const sat = satTextures.get(pid)
      if (sat) map.set(pid, sat)
    }
    return map
  }, [mapPlanetIds, satTextures])

  const openInExplorer = useCallback(() => {
    if (!worldName || !selectedPlanetId) return
    const params = new URLSearchParams()
    params.set('world', worldName)
    params.set('planet', selectedPlanetId)
    if (selectedBranch) params.set('branch', selectedBranch)
    const radiusKm = (selectedPlanet?.radius ?? 1) * 6371
    if (Number.isFinite(skyTime.atLive) && Math.abs(skyTime.atLive) > 1e-9) {
      params.set('at', String(skyTime.atLive))
    }
    params.set('radius', String(Math.round(radiusKm)))
    params.set('lat', '0')
    params.set('lon', '0')
    // Start in space just below the explorer's 5R altitude cap, matching the
    // stellar close-up apparent size as closely as the two cameras allow.
    params.set('height', (radiusKm * 4.8).toFixed(1))
    if (cleanMode) params.set('clean', '1')
    if (cleanMode && showTime) params.set('showTime', '1')
    navigate(`/worlds/${encodeURIComponent(worldName)}/explore/${encodeURIComponent(selectedPlanetId)}?${params.toString()}`)
  }, [worldName, selectedPlanetId, selectedBranch, selectedPlanet, cleanMode, showTime, navigate, skyTime.atLive])

  const openInGlobe = useCallback(() => {
    if (!worldName || !mapPath) return
    const params = new URLSearchParams()
    if (selectedBranch) params.set('branch', selectedBranch)
    if (cleanMode) params.set('clean', '1')
    const qs = params.toString()
    navigate(`${worldPath}/globe/${mapPath}${qs ? `?${qs}` : ''}`)
  }, [worldName, mapPath, selectedBranch, cleanMode, worldPath, navigate])

  // --- Render ---

  if (!worldName) {
    return (
      <div className="flex items-center justify-center h-full text-gray-500">
        {t('status.noWorld')}
      </div>
    )
  }

  return (
    <div className={cleanMode
      ? 'fixed inset-0 z-40 flex flex-col bg-[#030308]'
      : 'atlas-system-workspace flex flex-col'}>
      {mapPlanetIds?.map((pid, i) => {
        const elev = elevData.get(pid)
        const dims = elevDataDims.get(pid)
        return <PlanetSatelliteTexture key={pid} world={worldName} planet={pid} branch={selectedBranch}
          meta={mapMeta[i]}
          elevation={elev && dims ? { values: elev, width: dims.w, height: dims.h } : null}
          onTexture={handleSatTexture} />
      })}
      {!cleanMode && (selectedPlanetId || bodies[0]?.id) && <WorldContextSlot>
        <MapTopStatusBar key={selectedBranch ?? 'root'} world={worldName} branch={selectedBranch}
          planet={selectedPlanetId ?? bodies[0].id} resultReady={false} browserWorld={false}
          awaitingBuild={false} />
      </WorldContextSlot>}
      {!cleanMode && (
      <header className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-space-border bg-space-bg px-3 py-2 sm:px-5">
        <div className="flex min-w-0 items-center gap-2.5">
          <Link to={`${worldPath}${branchQuery}`} aria-label={t('stellar.backToWorld')}
            title={t('stellar.backToWorld')} className={`${actionClass} size-9 shrink-0`}>
            <AtlasIcon name="back" />
          </Link>
          <h1 className="truncate text-lg font-semibold tracking-tight text-gray-100">{t('stellar.title')}</h1>
        </div>
        <div role="group" aria-label={t('stellar.scale')} className="inline-flex shrink-0 items-center gap-0.5 rounded border border-space-border bg-space-panel p-0.5 text-xs">
          {([
            ['galaxy', t('stellar.galaxy')],
            ['neighborhood', t('stellar.neighborhood')],
            ['system', t('stellar.system')],
          ] as const).map(([id, label]) => {
            const active = viewScale === id
            return (
              <button
                key={id}
                type="button"
                aria-pressed={active}
                onClick={() => setViewScale(id, true)}
                className={`rounded px-2.5 py-1 transition-colors ${
                  active
                    ? 'bg-space-surface font-semibold text-neon-cyan ring-1 ring-inset ring-neon-cyan/40'
                    : 'text-gray-400 hover:bg-space-surface hover:text-gray-200'
                }`}
              >
                {label}
              </button>
            )
          })}
        </div>
        {viewScale === 'system' && !!stellarSystem?.stars.length && (
          <label className="flex min-w-0 items-center gap-2 text-sm text-gray-300">
            <span className="hidden shrink-0 sm:inline">{t('stellar.focusedBody')}</span>
            <select
              value={focusBodyId ?? ''}
              onChange={(event) => selectBody(event.target.value || null)}
              aria-label={t('stellar.focusedBody')}
              className="h-9 min-w-0 rounded-md border border-space-border bg-space-panel px-2.5 text-sm text-gray-100 sm:w-48"
            >
              <option value="">{t('stellar.noFocus')}</option>
              <optgroup label={t('stellar.groupStars')}>
                {stellarSystem.stars.map((star) => <option key={star.id} value={star.id}>{star.name ?? star.id}</option>)}
              </optgroup>
              {planets.length > 0 && (
                <optgroup label={t('stellar.groupBodies')}>
                  {planets.map((planet) => <option key={planet.id} value={planet.id}>{planet.name ?? planet.id}</option>)}
                </optgroup>
              )}
            </select>
          </label>
        )}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {viewScale === 'system' && !editing && worldName && workspace && inputs && <StructureActions
            key={JSON.stringify([worldName, selectedBranch, focusBodyId])}
            world={worldName} branch={selectedBranch} system={inputs} focus={focusBodyId}
            locked={!!workspace.structureLocked} changed={builtCatalog !== derivedCatalog}
            onSaved={(id, added) => {
              const next = new URLSearchParams(searchParams)
              next.set('focus', id)
              if (added) next.set('editBody', id)
              else next.delete('editBody')
              next.delete('editOrbit')
              setSearchParams(next, { replace: true })
              setDetailsBodyId(null)
              if (added) workspace.openEditor('astronomy')
            }} />}
          {viewScale === 'system' && !editing && selectedPlanet && workspace && <button type="button"
            className={actionClass + ' min-h-9 bg-space-panel text-neon-cyan'} data-edit-body
            onClick={() => {
              const next = new URLSearchParams(searchParams)
              next.set('editBody', selectedPlanet.id)
              setSearchParams(next, { replace: true })
              setDetailsBodyId(null)
              workspace.openEditor('astronomy')
            }}>{wt('bodyEditor.title')}</button>}
          {viewScale === 'system' && !editing && !selectedPlanet && stars.length > 0 && workspace && <button type="button"
            className={actionClass + ' min-h-9 bg-space-panel text-neon-cyan'} data-edit-star
            onClick={() => { selectBody(selectedStar?.id ?? stars[0].id); workspace.openEditor('astronomy') }}>
            {wt('starEditor.star')}</button>}
          {viewScale === 'system' && !editing && workspace && !!catalog?.orbits?.length && <button type="button"
            className={actionClass + ' min-h-9 bg-space-panel text-neon-cyan'} data-edit-orbit
            onClick={() => {
              const id = selectedPlanet?.id ?? catalog.orbits!.find(o => stars.some(s => s.id === o.parent_id))?.body_id ?? catalog.orbits![0].body_id
              const next = new URLSearchParams(searchParams)
              next.set('focus', id)
              next.set('editOrbit', id)
              setSearchParams(next, { replace: true })
              setDetailsBodyId(null)
              workspace.openEditor('astronomy')
            }}>{wt('orbitEditor.title')}</button>}
          {mapPath && (
            <>
              <Link className={`${actionClass} min-h-9 bg-space-panel`} to={`${worldPath}/map/${mapPath}${branchQuery}`}>
                {t('stellar.openFlatMap')}<AtlasIcon name="arrow" className="size-4" />
              </Link>
              <Link className={`${actionClass} min-h-9 bg-space-panel`} to={`${worldPath}/globe/${mapPath}${branchQuery}`}>
                {t('stellar.openGlobeMap')}<AtlasIcon name="arrow" className="size-4" />
              </Link>
            </>
          )}
          {viewScale === 'system' && (
            <button
              type="button"
              aria-expanded={timeOpen}
              onClick={() => setTimeOpen(open => !open)}
              title={t('stellar.timeHint')}
              className={`${actionClass} min-h-9 shrink-0 ${
                timeOpen ? 'border-neon-cyan/60 bg-neon-cyan/15 text-neon-cyan' : 'bg-space-panel'
              }`}
            >
              {t('stellar.time')}
            </button>
          )}
          <Link to="/help#stellar-viewer" className={`${actionClass} min-h-9 shrink-0`}>
            <AtlasIcon name="help" className="size-4" />{t('stellar.help')}
          </Link>
        </div>
      </header>
      )}

      {/* Viewer */}
      <div className="relative min-h-[min(18rem,55dvh)] flex-1 sm:min-h-[min(24rem,65dvh)]">
        {unbuilt ? (
          <div className="absolute inset-0 flex">
            <WorldViewNotice world={worldName} branch={selectedBranch} title={t('stellar.unbuilt')}
              description={t(browserWorld ? 'stellar.browserUnbuiltDetail' : 'stellar.unbuiltDetail')}
              action={t(browserWorld ? 'map:emptyMap.openOverview' : 'map:emptyMap.openBuild')} />
          </div>
        ) : isLoading ? (
          <div className="absolute inset-0 flex items-center justify-center text-gray-500">
            {t('status.loading')}
          </div>
        ) : catalogError || hzError ? (
          <div className="absolute inset-0 flex items-center justify-center text-gray-400">
            <div className="glass-panel p-6 text-center">
              <p className="text-red-400 font-semibold mb-2">{t('stellar.loadFailed')}</p>
              <p className="text-sm">{t('stellar.loadFailedDetail')}</p>
            </div>
          </div>
        ) : (
          <>
          <StellarSystemViewer
            stellar={stellarSystem}
            planets={planets}
            habitableZones={overlay ? { id: overlay.id, condensation_lines: overlay.star.condensation_lines, habitable_zone: overlay.star.habitable_zone,
              habitable_zone_center_au: overlay.star.habitable_zone_center_au } :
              habitableZones ?? (stars[0]?.habitable_zone ? { habitable_zone: stars[0].habitable_zone } : undefined)}
            planetTextures={planetTextures}
            galaxyData={galaxyData}
            atDays={skyTime.atLive}
            activeScale={viewScale}
            scaleRequestNonce={scaleRequestNonce}
            onScaleChange={(next) => setViewScale(next, false)}
            focusBodyId={focusBodyId}
            trackingId={trackingId}
            onRelease={() => focusBodyId && requestFocus(focusBodyId, 'free')}
            focusRequest={focusRequest?.id === focusBodyId ? focusRequest : null}
            initialCloseUp={initialCloseUpRef.current}
            initialDiameterPx={initialFrameDiameterPxRef.current}
            detailsOpen={!cleanMode && detailsOpen}
            onCloseDetails={() => {
              setDetailsBodyId(null)
              detailsButton.current?.focus()
            }}
            selectedPlanetCvtMesh={selectedPlanetCvtMesh ?? null}
            bodyCatalog={bodyCatalog}
            cleanMode={cleanMode}
            onEnterCleanMode={() => setCleanMode(true)}
            cornerControls={viewScale === 'system' && focusBodyId ? (
              <>
                {hasOrbit && (
                  <button
                    type="button"
                    onClick={() => requestFocus(focusBodyId, 'orbit')}
                    title={t('stellar.viewOrbit')}
                    aria-label={t('stellar.viewOrbit')}
                    className="size-9 rounded-full flex items-center justify-center border bg-space-panel/80 text-gray-300 border-space-border hover:text-neon-cyan hover:border-neon-cyan/40 shadow-lg transition-colors"
                  >
                    <AtlasIcon name="orbit" className="size-4" />
                  </button>
                )}
                {hasBodyRadius && (
                  <button
                    type="button"
                    onClick={() => requestFocus(focusBodyId, 'close-up')}
                    title={t('stellar.closeUp')}
                    aria-label={t('stellar.closeUp')}
                    className="size-9 rounded-full flex items-center justify-center border bg-space-panel/80 text-gray-300 border-space-border hover:text-neon-cyan hover:border-neon-cyan/40 shadow-lg transition-colors"
                  >
                    <svg className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <circle cx="11" cy="11" r="7" />
                      <path d="m20 20-3.5-3.5" />
                      <path d="M11 8v6M8 11h6" />
                    </svg>
                  </button>
                )}
                <button
                  ref={detailsButton}
                  type="button"
                  onClick={() => setDetailsBodyId(detailsOpen ? null : focusBodyId)}
                  title={t('stellar.details')}
                  aria-label={t('stellar.details')}
                  aria-expanded={detailsOpen}
                  aria-controls={detailsOpen ? 'stellar-body-details' : undefined}
                  className={`size-9 rounded-full flex items-center justify-center border shadow-lg transition-colors ${
                    detailsOpen
                      ? 'bg-neon-cyan/20 text-neon-cyan border-neon-cyan/40'
                      : 'bg-space-panel/80 text-gray-300 border-space-border hover:text-neon-cyan hover:border-neon-cyan/40'
                  }`}
                >
                  <svg className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="12" cy="12" r="9" />
                    <path d="M12 16v-4" />
                    <path d="M12 8h.01" />
                  </svg>
                </button>
                <button
                  type="button"
                  onClick={() => requestFocus(focusBodyId, trackingId ? 'free' : 'center')}
                  aria-label={trackingAction}
                  title={trackingId ? `${trackingLabel} · ${trackingAction}` : trackingAction}
                  className="flex h-9 min-w-9 items-center justify-center gap-2 rounded-full border border-space-border bg-space-panel/90 px-2 text-sm text-neon-cyan shadow-lg hover:border-neon-cyan/50 sm:px-3"
                >
                  <span className="hidden max-w-44 truncate sm:inline">{trackingLabel}</span>
                  <AtlasIcon name={trackingId ? 'close' : 'orbit'} className="size-4" />
                </button>
              </>
            ) : undefined}
            onZoomIn={mapPath && trackingId === focusBodyId && stellarZoomTarget !== 'off'
              ? (stellarZoomTarget === 'explore' ? openInExplorer : openInGlobe)
              : undefined}
            zoomInLabel={stellarZoomTarget === 'explore' ? t('map:viewer.transitionToExplorer') : t('map:viewer.transitionToGlobe')}
            starCatalog={starCatalog}
            onSelectionChange={handleSelectionChange}
          />
          {viewScale === 'system' && (cleanMode ? showTime : timeOpen) && (
            <SkyTimePanel
              cleanMode={cleanMode}
              time={skyTime}
              solarDayDays={null}
              referenceEpoch={catalog?.reference_epoch}
            />
          )}
          </>
        )}
      </div>
      {cleanMode && <CleanModeExitButton onExit={() => setCleanMode(false)} />}
    </div>
  )
}
