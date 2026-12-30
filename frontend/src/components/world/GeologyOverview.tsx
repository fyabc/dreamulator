import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { api } from '../../api/client'
import { isStaticMode } from '../../api/mode'
import type { MapResultMetadata } from '../../api/resultContract'
import { useCelestialName } from '../../i18n/celestialNames'
import { worldOverviewPath } from '../../projects/worldRoutes'
import { formatMass, formatRadius } from '../../viewers/utils/scale'
import { LoadingGlobe } from '../../viewers/map/LoadingGlobe'
import AtlasIcon from '../AtlasIcon'
import LayerDocuments, { type LayerDocumentsProps } from '../LayerDocuments'
import { BodyDirectory, Metrics, type Facts } from './SubjectDetails'
import { WorldLoadingLabel, WorldPlaceholder } from './WorldLoading'
import { geologyBodies, geologyMapLink, geologyResult, waterShare, type GeologicalBody } from './geologyModel'
import './geologyOverview.css'

type Scope = { world: string; branch: string | null }
interface Props extends Omit<LayerDocumentsProps, 'overview' | 'layer'> {
  maps: string[]
  planets: GeologicalBody[]
  loading: boolean
  failed: boolean
  retry: () => void
}

/** Published maps use the same thumbnail as Explorer. Never download a full remote heightmap here. */
function Relief({ world, branch, meta, dry, local }: Scope & {
  meta: MapResultMetadata
  dry: boolean
  local: boolean
}) {
  const planet = meta.planet_id
  const preview = useQuery({
    queryKey: [local ? 'elevationBlob' : 'elevationPreview', world, planet, branch],
    queryFn: ({ signal }) => local ? api.getElevationBlob(world, planet, branch, undefined, signal)
      : api.getElevationPreview(world, planet, branch, signal),
    enabled: local || !isStaticMode() || !!meta.elevation_preview,
    retry: false,
  })
  const scale = useMemo(() => dry ? { ...meta, sea_level_m: meta.elevation_min_m } : meta, [meta, dry])
  if (!preview.data) return null
  return <div className="geo-globe" data-dry={dry}>
    <LoadingGlobe still elevation={preview.data} meta={scale} lat={18} lon={15} />
  </div>
}

function BodySettings({ body }: { body: GeologicalBody }) {
  const { t, i18n } = useTranslation('worlds')
  const number = new Intl.NumberFormat(i18n.language, { maximumSignificantDigits: 6 })
  const fmt = (n?: number, unit = '') => n == null || !Number.isFinite(n) ? undefined : number.format(n) + unit
  const share = waterShare(body)
  const ocean = body.hydrosphere
  const crust = body.lithosphere
  const air = body.atmosphere
  const gases = Object.keys(air?.composition ?? {})
  const fields: Facts = [
    ['mass', body.mass != null ? formatMass(body.mass) : undefined],
    ['radius', body.radius != null ? formatRadius(body.radius) : undefined],
    ['rotationPeriod', fmt(body.rotation_period_days, ' ' + t('unit.days'))],
    ['axialTilt', fmt(body.axial_tilt_deg, '°')],
    ['albedo', fmt(body.albedo)], ['magneticField', fmt(body.magnetic_field_strength, ' μT')],
    ['surfacePressure', fmt(air?.surface_pressure_atm, ' atm')],
    ['satelliteCount', fmt(body.satellite_ids?.length)],
  ]
  const surface: Facts = [
    ['oceanDepth', fmt(ocean?.ocean_depth_km, ' km')], ['salinity', fmt(ocean?.salinity_ppt, '‰')],
    ['tectonics', crust?.has_plate_tectonics == null ? undefined :
      t(crust.has_plate_tectonics ? 'geo.enabled' : 'badge.noPlates')],
    ['plateSetting', fmt(crust?.num_plates)],
  ]
  const hasSurface = share != null || surface.some(([, value]) => value != null)
  if (!hasSurface && !fields.some(([, value]) => value != null) && !gases.length) return null
  const percent = new Intl.NumberFormat(i18n.language, { style: 'percent', maximumFractionDigits: 1 })
  return <div className="geo-settings">
    <h3 className="overview-heading"><AtlasIcon name="layers" />{t(hasSurface ? 'geo.settings' : 'geo.physical')}</h3>
    {share != null && <div className="geo-water">
      <div><span>{t('geo.water')} <b>{percent.format(share)}</b></span>
        <span>{t('geo.land')} <b>{percent.format(1 - share)}</b></span></div>
      <div aria-hidden="true"><i style={{ width: share * 100 + '%' }} /></div>
    </div>}
    <Metrics facts={surface} />
    <Metrics facts={fields} title={hasSurface ? t('geo.physical') : undefined} />
    {!!gases.length && <p className="geo-gases">{t('geo.gases')}<span>{gases.join(' · ')}</span></p>}
  </div>
}

export default function GeologyOverview({ maps, planets, loading, failed, retry, ...library }: Props) {
  const { worldName: world, branch, local } = library
  const { t, i18n } = useTranslation('worlds')
  const name = useCelestialName(world)
  const [search, setSearch] = useSearchParams()
  const entries = geologyBodies(planets, maps)
  const selected = entries.find(e => e.planet.id === search.get('planet')) ?? entries[0]
  const body = selected?.planet
  const id = body?.id
  const metaQuery = useQuery({
    queryKey: ['mapMeta', world, id, branch],
    queryFn: () => api.getMapMeta(world, id!, branch),
    enabled: !!selected?.mapped && !loading,
    retry: false,
  })
  const meta = selected?.mapped ? metaQuery.data : undefined
  const { elevation, plates, source } = geologyResult(meta)
  const meters = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 1 })
  const height = (v?: number) => v == null ? undefined : meters.format(v) + ' m'
  const water = body && waterShare(body)
  const dry = water === 0 || (water == null && meta?.pipeline_version === 'solar-import')
  const origin = meta?.truth?.source === 'generated' ? 'geo.generated'
    : meta?.elevation_import || meta?.truth?.source === 'imported' || source ? 'geo.imported' : 'geo.mapped'
  const facts: Facts = [
    ['lowest', height(elevation?.low)], ['highest', height(elevation?.high)],
    ['mapPlates', plates ? String(plates) : undefined],
    ['mapRadius', meta?.radius_km ? meters.format(meta.radius_km) + ' km' : undefined],
  ]
  const type = body?.planet_type
  const typeLabel = type === 'planet' || type === 'natural_satellite' ? t('geo.' + type)
    : type && t('bodyEditor.types.' + type, { defaultValue: '' })
  const link = (layer: 'terrain' | 'landsea' | 'plates') => geologyMapLink(world, id!, branch, layer)
  const summary = <>
    {(failed || (selected?.mapped && metaQuery.isError)) && <div className="subject-message" role="alert">{t('geo.error')}
      <button className="atlas-tool-button" onClick={() => {
        if (failed) retry()
        if (selected?.mapped && metaQuery.isError) void metaQuery.refetch()
      }}>{t('notes.retry')}</button></div>}
    {loading ? <div className="overview-panel">
      <WorldLoadingLabel>{t('library.loadingOverview')}</WorldLoadingLabel>
      <WorldPlaceholder className="mt-4 h-28 w-full" />
    </div> : body ? <section className="overview-system geo-hero">
      {meta && <Relief key={id} world={world} branch={branch} meta={meta} dry={dry} local={local} />}
      <div className="geo-lead">
        <div className="geo-kicker"><AtlasIcon name="geology" />{t('tab.planets')}
          {typeLabel && <span>{typeLabel}</span>}</div>
        <h2>{name(body.id, body.name)}</h2>
        {metaQuery.isLoading ? <WorldPlaceholder className="my-3 h-12 w-3/5" /> :
          meta ? <><p>{t(origin)} · {t('geo.size', { width: meta.width, height: meta.height })}</p><Metrics facts={facts} /></>
            : !failed && !selected.mapped && <p>{t('geo.noMap')}</p>}
      </div>
    </section> : !failed && <div className="subject-message">{t('detail.noGeologyData')}</div>}
  </>
  const results = !loading && body ? <div className="subject-catalog">
    <BodyDirectory selected={body.id} entries={entries.map(({ planet, mapped }) => ({
      id: planet.id, name: name(planet.id, planet.name), badge: mapped ? t('geo.hasMap') : undefined,
      icon: <AtlasIcon name={mapped ? 'globe' : 'orbit'} className="size-4 shrink-0" />,
    }))} onSelect={planet => {
      const next = new URLSearchParams(search)
      next.set('planet', planet)
      setSearch(next, { replace: true })
    }} />
    <section className="overview-panel subject-info geo-info">
      {selected.mapped && <div className="geo-map">
        <h3 className="overview-heading"><AtlasIcon name="globe" />{t('geo.layers')}</h3>
        <div className="geo-actions">
          <Link to={link('terrain')}><AtlasIcon name="geology" />{t('geo.terrain')}</Link>
          {!dry && meta && <Link to={link('landsea')}><AtlasIcon name="globe" />{t('geo.landsea')}</Link>}
          {!!plates && <Link to={link('plates')}><AtlasIcon name="layers" />{t('geo.plates')}</Link>}
        </div>
        {source && <p>{t('geo.source', { source })}</p>}
      </div>}
      {!selected.mapped && !maps.length && library.writable && <p className="subject-message">{t('geo.buildHint')}
        <Link to={worldOverviewPath(world) + (branch ? '?' + new URLSearchParams({ branch }) : '')}>{t('subject.build')}</Link></p>}
      <BodySettings body={body} />
    </section>
  </div> : null
  return <LayerDocuments {...library} layer="geological"
    overview={{ summary, results, inputsOnly: maps.length === 0, pending: loading }} />
}
