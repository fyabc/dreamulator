/**
 * Ground/fly-mode place information panel for the explorer.
 *
 * Reuses the global map inspector's field components and visual language
 * (FieldGroup / FieldValue / KoppenField), showing the
 * current observer position, nearest CVT cell, climate, ecology, geology,
 * local sky/time, and deep links into the map, region-pack and sky viewers.
 * Hidden by default; mounted only while the top-bar toggle is open.
 */
import { worldMapPath } from '../../projects/worldRoutes'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import AtlasIcon from '../../components/AtlasIcon'
import { FieldGroup, FieldValue, KoppenField } from '../../components/map/MapInspectorFields'
import type { CVTMesh, VoronoiCell } from '../../viewers/map/types'
import type { MapMetadata } from '../map/types'
import { displayKoppenClass } from '../map/koppenDownscale'
import { windDirection, windMagnitude } from '../map/scalarLayers'
import { encodeRegionWindow, REGION_WINDOW_PARAM } from '../map/regionWindow'
import ExplorePanel from './ExplorePanel'
import './explorePlace.css'
import type { ExplorePlaceProbe } from './exploreTileProtocol'

export interface ExplorePlaceCam {
  lat: number
  lon: number
  altKm: number
  aglM: number
  hdg: number
  pitch: number
}

export interface ExploreSkyInfo {
  sunAltitudeDeg: number | null
  sunAzimuthDeg: number | null
  localClock: string | null
  solarDayDays: number | null
  atDays: number
}

export interface ExplorePlaceInfoPanelProps {
  world: string
  planet: string
  branch: string | null
  radiusKm: number
  regionalLink?:string
  tier: string
  cam: ExplorePlaceCam
  meta?: MapMetadata
  cvtMesh: CVTMesh | null
  cellIdMap: Uint32Array | null
  skyInfo: ExploreSkyInfo | null
  /** Refined/truth DEM point probe at the camera's ground point; clears up
   *  coarse-cell land/water mismatches near refined coastlines. */
  probe?: ExplorePlaceProbe | null
  onClose: () => void
}

const CELL_MAP_WIDTH = 2048
const CELL_MAP_HEIGHT = 1024

function fmtNumber(value: number | null | undefined, digits = 1, suffix = ''): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return `${value.toFixed(digits)}${suffix}`
}

function formatDistance(km: number | null | undefined): string {
  if (km == null || !Number.isFinite(km)) return '—'
  return km >= 10 ? `${km.toFixed(1)} km` : `${(km * 1000).toFixed(0)} m`
}

function biomeKey(biome: string): string {
  return `biome.${biome}`
}

export default function ExplorePlaceInfoPanel({
  world, planet, branch, radiusKm, tier, regionalLink, cam, meta, cvtMesh, cellIdMap,
  skyInfo, probe, onClose,
}: ExplorePlaceInfoPanelProps) {
  const { t } = useTranslation('map')
  const [copied, setCopied] = useState(false)
  const [manualCopy, setManualCopy] = useState('')
  const manualField = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (manualCopy) manualField.current?.select()
  }, [manualCopy])
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (copyTimer.current) clearTimeout(copyTimer.current) }, [])

  const cellIndexById = useMemo(() => {
    const map = new Map<number, number>()
    if (!cvtMesh) return map
    for (let i = 0; i < cvtMesh.cells.length; i++) map.set(cvtMesh.cells[i].id, i)
    return map
  }, [cvtMesh])

  const found = useMemo<{ cell: VoronoiCell; index: number } | null>(() => {
    if (!cvtMesh || !cellIdMap || cellIdMap.length !== CELL_MAP_WIDTH * CELL_MAP_HEIGHT) return null
    const px = Math.max(0, Math.min(CELL_MAP_WIDTH - 1, Math.round((cam.lon + 180) / 360 * (CELL_MAP_WIDTH - 1))))
    const py = Math.max(0, Math.min(CELL_MAP_HEIGHT - 1, Math.round((90 - cam.lat) / 180 * (CELL_MAP_HEIGHT - 1))))
    const id = cellIdMap[py * CELL_MAP_WIDTH + px]
    const index = cellIndexById.get(id)
    if (index === undefined) return null
    const cell = cvtMesh.cells[index]
    return cell ? { cell, index } : null
  }, [cvtMesh, cellIdMap, cellIndexById, cam.lat, cam.lon])

  const cell = found?.cell ?? null
  const seaLevelM = meta?.sea_level_m ?? 0
  const koppen = cell ? displayKoppenClass(cell, seaLevelM) : null
  const isLake = Boolean(cell?.is_lake)
  const isLand = cell
    ? (cell.water_class != null ? cell.water_class === 'land' : cell.elevation > seaLevelM) && !isLake
    : false
  const coarseSurface = !cell ? null : isLake ? 'lake' : isLand ? 'land' : 'ocean'
  // The coarse cell can disagree with a local river or lake even on level terrain.
  // Prefer the refined/truth DEM point probe for the local surface and show
  // the coarse cell fields explicitly labelled as cell statistics.
  const surface = probe
    ? (probe.lake ? 'lake' : (probe.ocean ?? probe.heightM <= probe.seaLevelM) ? 'ocean' : 'land')
    : coarseSurface
  const isWaterSurface = !!probe?.river || surface === 'ocean' || surface === 'lake'
  const cellBiomeIsWater = cell?.biome === 'ocean' || cell?.biome === 'lake'
  const showTerrestrialEcology = !isWaterSurface && !cellBiomeIsWater
  const localBiomeLabel = probe?.river
    ? t(probe.river.seasonal ? 'desk.seasonal' : 'desk.perennial')
    : surface === 'ocean'
    ? t('biome.ocean')
    : surface === 'lake'
      ? t('biome.lake')
      : surface === 'land' && cellBiomeIsWater
        ? t('explore.placeInfo.refinedLand')
        : cell?.biome
          ? t(biomeKey(cell.biome), { defaultValue: cell.biome })
          : null

  const windU = cell?.wind_east_m_s ?? null
  const windV = cell?.wind_north_m_s ?? null
  const cellWindSpeed = windMagnitude(windU, windV)
  const cellWindDir = cellWindSpeed != null && windU != null && windV != null
    ? windDirection(windU, windV) : null

  const spanKm = 50
  const regionWindow = encodeRegionWindow({ lat: Number(cam.lat.toFixed(5)), lon: Number(cam.lon.toFixed(5)), spanKm })
  const mapSearch = new URLSearchParams()
  mapSearch.set(REGION_WINDOW_PARAM, regionWindow)
  if (branch) mapSearch.set('branch', branch)
  const mapLink = `${worldMapPath(world, planet)}?${mapSearch.toString()}`

  const packSearch = new URLSearchParams()
  packSearch.set('world', world)
  packSearch.set('planet', planet)
  if (branch) packSearch.set('branch', branch)
  packSearch.set('radius', String(radiusKm))
  packSearch.set(REGION_WINDOW_PARAM, regionWindow)
  packSearch.set('tier', tier)
  const packLink = `/packs?${packSearch.toString()}`

  const skySearch = new URLSearchParams()
  skySearch.set('from', planet)
  skySearch.set('lat', cam.lat.toFixed(4))
  skySearch.set('lon', cam.lon.toFixed(4))
  skySearch.set('at', String(skyInfo?.atDays ?? 0))
  skySearch.set('mode', 'pan')
  if (branch) skySearch.set('branch', branch)
  const skyLink = `/worlds/${encodeURIComponent(world)}/sky/${encodeURIComponent(planet)}?${skySearch.toString()}`

  const lat = cam.lat.toFixed(5)
  const lon = cam.lon.toFixed(5)
  const copyCoords = async () => {
    const coords = `${lat}, ${lon}`
    try {
      await navigator.clipboard.writeText(coords)
      setManualCopy('')
      setCopied(true)
      if (copyTimer.current) clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => setCopied(false), 1500)
    } catch {
      setCopied(false)
      if (manualCopy === coords) manualField.current?.select()
      else setManualCopy(coords)
    }
  }

  return (
    <ExplorePanel className="explore-location" title={t('explore.placeInfo.title')} onClose={onClose}
      action={<button type="button" className="explore-location-copy" onClick={() => { void copyCoords() }}>
        <span role="status">{t(copied ? 'explore.placeInfo.copied' : 'explore.placeInfo.copyCoords')}</span>
      </button>}>
      <section className="explore-location-summary">
        <p className="explore-location-coords">
          <span>{t('explore.pos.lat')} <b>{lat}°</b></span>
          <span>{t('explore.pos.lon')} <b>{lon}°</b></span>
        </p>
        {manualCopy && <label className="explore-location-manual">
          {t('explore.placeInfo.copyManual')}
          <input ref={manualField} value={manualCopy} readOnly onFocus={event => event.currentTarget.select()} />
        </label>}
        <nav aria-label={t('explore.placeInfo.links')}>
          <Link to={mapLink} className="atlas-tool-button" title={t('explore.placeInfo.openMap')}>
            <AtlasIcon name="globe" className="size-4" />{t('explore.placeInfo.map')}
          </Link>
          <Link to={regionalLink??packLink} className="atlas-tool-button" title={t('explore.placeInfo.openRegion')}>
            <AtlasIcon name="layers" className="size-4" />{t('explore.placeInfo.region')}
          </Link>
          <Link to={skyLink} className="atlas-tool-button" title={t('explore.placeInfo.openSky')}>
            <AtlasIcon name="stars" className="size-4" />{t('explore.placeInfo.sky')}
          </Link>
        </nav>
        {(probe || skyInfo?.localClock) && <dl className="explore-location-highlights">
          {probe && <div>
            <dt>{t('explore.placeInfo.groundElevation')}</dt>
            <dd>{fmtNumber(probe.heightM, 1, ' m')}</dd>
          </div>}
          {skyInfo?.localClock && <div>
            <dt>{t('explore.placeInfo.localTime')}</dt>
            <dd>{skyInfo.localClock}</dd>
          </div>}
        </dl>}
        {probe?.river && <div className="rounded-md bg-space-bg p-2 text-sm leading-6">
          <div className="text-neon-cyan">{t(probe.river.seasonal ? 'desk.seasonal' : 'desk.perennial')}</div>
          <div>{t('desk.flowTip', { flow: +probe.river.flow.toPrecision(3) })}</div>
          <div>{t('desk.widthEstimate', { width: +probe.river.width.toPrecision(3) })}</div>
        </div>}
      </section>

      <FieldGroup icon="compass" label={t('explore.placeInfo.position')} defaultOpen>
        <FieldValue label={t('explore.placeInfo.altitude')}>
          {cam.altKm >= 1 ? `${cam.altKm.toFixed(3)} km` : `${(cam.altKm * 1000).toFixed(0)} m`}
        </FieldValue>
        <FieldValue label={t('explore.pos.agl')}>
          {cam.aglM >= 1000 ? `${(cam.aglM / 1000).toFixed(2)} km` : `${cam.aglM.toFixed(0)} m`}
        </FieldValue>
        <FieldValue label={t('explore.placeInfo.heading')}>{cam.hdg.toFixed(0)}°</FieldValue>
        <FieldValue label={t('explore.placeInfo.pitch')}>{cam.pitch.toFixed(0)}°</FieldValue>
        {cell && <>
          <FieldValue label={t('explore.placeInfo.surface')}>
            {probe?.river ? t(probe.river.seasonal ? 'desk.seasonal' : 'desk.perennial') : surface ? t(`explore.placeInfo.surfaceType.${surface}`) : '—'}
          </FieldValue>
          <FieldValue label={t('explore.placeInfo.cellElevation')}>{fmtNumber(cell.elevation, 1, ' m')}</FieldValue>
          <FieldValue label={t('explore.placeInfo.cell')}>#{cell.id}</FieldValue>
        </>}
      </FieldGroup>

      <FieldGroup icon="climate" label={t('explore.placeInfo.climate')} defaultOpen>
        {koppen && <KoppenField code={koppen} />}
        {cell?.temperature_C != null && (
          <FieldValue label={t('inspector.meanTemp')}>{fmtNumber(cell.temperature_C, 1, ' °C')}</FieldValue>
        )}
        {cell?.precipitation_mm != null && (
          <FieldValue label={t('inspector.precipTotal')}>{fmtNumber(cell.precipitation_mm, 0, ' mm')}</FieldValue>
        )}
        {cell?.temperature_hottest_month_C != null && (
          <FieldValue label={t('explore.placeInfo.hottest')}>
            {fmtNumber(cell.temperature_hottest_month_C, 1, ' °C')}
          </FieldValue>
        )}
        {cell?.temperature_coldest_month_C != null && (
          <FieldValue label={t('explore.placeInfo.coldest')}>
            {fmtNumber(cell.temperature_coldest_month_C, 1, ' °C')}
          </FieldValue>
        )}
        {(cellWindSpeed != null && Number.isFinite(cellWindSpeed)) && (
          <FieldValue label={t('explore.placeInfo.wind')}>
            {cellWindSpeed.toFixed(1)} m/s {cellWindDir ?? ''}
          </FieldValue>
        )}
        {skyInfo && <>
          {skyInfo.sunAltitudeDeg != null && (
            <FieldValue label={t('explore.placeInfo.sunAltitude')}>{fmtNumber(skyInfo.sunAltitudeDeg, 1, '°')}</FieldValue>
          )}
          {skyInfo.sunAzimuthDeg != null && (
            <FieldValue label={t('explore.placeInfo.sunAzimuth')}>{fmtNumber(skyInfo.sunAzimuthDeg, 0, '°')}</FieldValue>
          )}
          {skyInfo.solarDayDays != null && (
            <FieldValue label={t('explore.placeInfo.solarDay')}>
              {(skyInfo.solarDayDays * 24).toFixed(1)} h
            </FieldValue>
          )}
        </>}
      </FieldGroup>

      {cell && (localBiomeLabel || (showTerrestrialEcology && (cell.npp_gc_m2_yr != null
        || cell.soil_type || cell.biogeographic_province))) && (
        <FieldGroup icon="leaf" label={t('inspector.ecology')} defaultOpen>
          {localBiomeLabel && (
            <FieldValue label={t('inspector.whittakerBiome')}>{localBiomeLabel}</FieldValue>
          )}
          {showTerrestrialEcology && cell.npp_gc_m2_yr != null && (
            <FieldValue label={t('inspector.npp')}>{fmtNumber(cell.npp_gc_m2_yr, 0, ' gC/m²/yr')}</FieldValue>
          )}
          {showTerrestrialEcology && cell.soil_type && (
            <FieldValue label={t('inspector.soilType')}>
              {t(`soil.${cell.soil_type}`, { defaultValue: cell.soil_type })}
            </FieldValue>
          )}
          {showTerrestrialEcology && cell.soil_fertility && (
            <FieldValue label={t('inspector.soilFertility')}>
              {t(`fertility.${cell.soil_fertility}`, { defaultValue: cell.soil_fertility })}
            </FieldValue>
          )}
          {showTerrestrialEcology && cell.biogeographic_province && (
            <FieldValue label={t('inspector.biogeographicProvince')}>{cell.biogeographic_province}</FieldValue>
          )}
          {showTerrestrialEcology && cell.distance_to_coast_km != null && (
            <FieldValue label={t('inspector.distanceToCoast')}>{formatDistance(cell.distance_to_coast_km)}</FieldValue>
          )}
          {showTerrestrialEcology && cell.habitability_score != null && (
            <FieldValue label={t('inspector.habitableCoast')}>{fmtNumber(cell.habitability_score, 2)}</FieldValue>
          )}
          {showTerrestrialEcology && cell.agriculture_score != null && (
            <FieldValue label={t('inspector.agriculturalCore')}>{fmtNumber(cell.agriculture_score, 2)}</FieldValue>
          )}
        </FieldGroup>
      )}

      {cell && (cell.crust_type || cell.plate_id || cell.boundary_type || cell.relief_std_m != null) && (
        <FieldGroup icon="geology" label={t('inspector.geology')} defaultOpen={false}>
          {cell.crust_type && <FieldValue label={t('inspector.crustType')}>{t(`crust.${cell.crust_type}`, { defaultValue: cell.crust_type })}</FieldValue>}
          {cell.plate_id && <FieldValue label={t('inspector.plate')}>{cell.plate_id}</FieldValue>}
          {cell.boundary_type && <FieldValue label={t('inspector.boundaryType')}>{t(`boundary.${cell.boundary_type}`, { defaultValue: cell.boundary_type })}</FieldValue>}
          {cell.convergence_rate_cm_yr != null && (
            <FieldValue label={t('inspector.convergenceRate')}>{fmtNumber(cell.convergence_rate_cm_yr, 1, ' cm/yr')}</FieldValue>
          )}
          {cell.relief_std_m != null && (
            <FieldValue label={t('inspector.reliefStd')}>{fmtNumber(cell.relief_std_m, 0, ' m')}</FieldValue>
          )}
          {cell.peak_elevation_m != null && (
            <FieldValue label={t('inspector.peakElevation')}>{fmtNumber(cell.peak_elevation_m, 0, ' m')}</FieldValue>
          )}
        </FieldGroup>
      )}
    </ExplorePanel>
  )
}
