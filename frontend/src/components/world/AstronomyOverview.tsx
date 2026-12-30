import { useState } from 'react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import type { CatalogBody, CatalogStar, SystemCatalog } from '../../api/catalogAdapter'
import { useCelestialName } from '../../i18n/celestialNames'
import { formatRadius, formatMass, KM_PER_AU } from '../../viewers/utils/scale'
import { observerCandidates } from '../../viewers/sky/observer'
import AtlasIcon from '../AtlasIcon'
import LayerDocuments, { type LayerDocumentsProps } from '../LayerDocuments'
import StellarArtwork from './StellarArtwork'
import { WorldLoadingLabel, WorldPlaceholder } from './WorldLoading'
import { astronomyTree, inputCatalog, selectEntry, type AstroEntry, type SystemInputs } from './astronomyModel'
import { BodyDirectory, Metrics, type Facts } from './SubjectDetails'

type Format = (value: number | null | undefined, unit?: string) => string | undefined

function starFacts(star: CatalogStar, fmt: Format): Facts {
  return [
    ['mass', fmt(star.mass_sol, 'M☉')], ['luminosity', fmt(star.luminosity_sol, 'L☉')],
    ['temperature', fmt(star.temperature_k, 'K')], ['age', fmt(star.age_gyr, 'Gyr')],
    ['radius', fmt(star.radius_sol, 'R☉')],
  ]
}

function bodyFacts(body: CatalogBody, fmt: Format, days: string): Facts {
  const p = body.physical
  const orbit = body.orbit
  const a = orbit?.semi_major_axis_au
  return [
    ['mass', p?.mass_earth != null ? formatMass(p.mass_earth) : undefined],
    ['radius', p?.radius_earth != null ? formatRadius(p.radius_earth) : fmt(p?.radius_km, 'km')],
    ['rotationPeriod', fmt(p?.rotation_period_days, days)],
    ['axialTilt', fmt(p?.axial_tilt_deg, '°')],
    ['semiMajorAxis', a != null && a < .01 ? fmt(Math.round(a * KM_PER_AU), 'km') : fmt(a, 'AU')],
    ['eccentricity', fmt(orbit?.eccentricity)], ['inclination', fmt(orbit?.inclination_deg, '°')],
    ['albedo', fmt(p?.albedo)], ['surfacePressure', fmt(body.atmosphere?.surface_pressure_atm, 'atm')],
    ['waterCoverage', fmt(body.hydrosphere?.water_coverage != null ? body.hydrosphere.water_coverage * 100 : null, '%')],
  ]
}

function derivedFacts(item: AstroEntry, fmt: Format, days: string, year: string, earth: string): Facts {
  const { star, body } = item
  if (star) return [
    ['msLifetime', fmt(star.ms_lifetime_gyr, 'Gyr')],
    ['evolutionProgress', fmt(star.evolution_progress != null ? star.evolution_progress * 100 : null, '%')],
    ['habitableZoneCenter', fmt(star.habitable_zone_center_au, 'AU')],
  ]
  const d = body?.derived
  return [
    ['gravity', fmt(body?.physical?.gravity_m_s2, 'm/s²')],
    ['orbitalPeriod', fmt(body?.orbit?.period_days, days)],
    ['instellation', fmt(d?.instellation_earth_ratio, earth)],
    ['equilibriumTemp', fmt(d?.equilibrium_temperature_k, 'K')],
    ['solarDay', fmt(d?.solar_day_days, days)], ['daysPerYear', fmt(d?.days_per_year, year)],
  ]
}

function BodyDot({ item, target }: { item: AstroEntry; target: boolean }) {
  const theme = target ? 'target' : (item.body?.physical?.mass_earth ?? 0) >= 50 ? 'giant' : item.kind
  return <span className={'astro-dot astro-' + theme} aria-hidden="true" />
}

interface Props extends Omit<LayerDocumentsProps, 'overview' | 'layer'> {
  system?: SystemInputs | null
  catalog?: SystemCatalog
  planets?: Parameters<typeof inputCatalog>[1]
  loading: boolean
  failed: boolean
  retry: () => void
}

export default function AstronomyOverview({ system, catalog, planets, loading, failed, retry, ...library }: Props) {
  const { worldName, branch } = library
  const { t, i18n } = useTranslation('worlds')
  const name = useCelestialName(worldName)
  const [picked, setPicked] = useState<string>()
  const inputsOnly = !catalog?.stars?.length && !catalog?.bodies?.length
  const data = inputsOnly ? inputCatalog(system, planets) : catalog
  const entries = astronomyTree(data)
  const target = data.target_body_id
  const selected = selectEntry(entries, picked, target)
  const primary = data.stars?.[0]
  const rings = (data.bodies ?? []).flatMap(body => body.parent_id
    ? [{ body_id: body.id, parent_id: body.parent_id }] : [])
  const number = new Intl.NumberFormat(i18n.language, { maximumSignificantDigits: 6 })
  const fmt: Format = (v, unit = '') => v == null || !Number.isFinite(v) ? undefined :
    number.format(v) + (unit && unit !== '°' && unit !== '%' ? ' ' : '') + unit
  const link = (view: string, key?: string, id?: string) => {
    const params = new URLSearchParams()
    if (branch) params.set('branch', branch)
    if (key && id) params.set(key, id)
    return '/worlds/' + encodeURIComponent(worldName) + (view ? '/' + view : '') + (params.size ? '?' + params : '')
  }
  const counts = (['star', 'planet', 'moon', 'other'] as const).map(kind =>
    ({ kind, count: entries.filter(e => e.kind === kind).length })).filter(group => group.count)
  const days = t('unit.days')
  const parent = entries.find(e => e.id === selected?.body?.parent_id)
  const canObserve = !inputsOnly && observerCandidates(data).some(option => option.id === selected?.id)
  const description = system?.description?.trim()
  const summary = loading ? <div className="overview-panel">
    <WorldLoadingLabel>{t('library.loadingOverview')}</WorldLoadingLabel>
    <WorldPlaceholder className="mt-4 h-28 w-full" />
  </div> : <>
    {failed && <div className="subject-message" role="alert">{t('subject.error')}
      <button className="atlas-tool-button" onClick={retry}>{t('notes.retry')}</button></div>}
    {selected ? <section className="overview-system astro-hero">
      {primary && <StellarArtwork system={{ stars: data.stars, orbits: rings }} />}
      <div className="astro-lead">
        <div className="astro-kicker"><AtlasIcon name="orbit" />{t('detail.starSystem')}
          {primary && <span>{[name(primary.id, primary.name), [primary.spectral_class, primary.luminosity_class].join('')].filter(Boolean).join(' · ')}</span>}
        </div>
        <h2>{system?.name || worldName}</h2>
        <ul>{counts.map(({ kind, count }) => <li key={kind}><b>{count}</b> {t('subject.' + kind, { count })}</li>)}</ul>
        {primary && <Metrics facts={starFacts(primary, fmt).slice(0, 4)} />}
      </div>
      {!inputsOnly && <Link className="astro-launch" to={link('viewer3d')}>
        {t('subject.open')} <AtlasIcon name="arrow" /></Link>}
      <small>{t('subject.diagram')}</small>
    </section> : !failed && <p className="subject-message">{t('detail.noStarSystem')}</p>}
    {inputsOnly && !failed && <p className="subject-message">{t('subject.unbuilt')}
      <Link to={link('')}>{t('subject.build')}</Link></p>}
    {description && <details className="astro-intro">
      <summary>{t('subject.description')}<span aria-hidden="true">{description.split('\n')[0]}</span></summary>
      <p>{description}</p>
    </details>}
  </>

  const inputStar = system?.stars?.find(s => s.id === selected?.star?.id)
  const parameters = selected?.star ? starFacts(selected.star, fmt) : selected?.body ? bodyFacts(selected.body, fmt, days) : []
  // A catalog merges authored and computed stellar quantities. Missing raw fields are
  // predictions only when the input record is available for this same star.
  const predicted = (key: string) => !inputsOnly && inputStar != null &&
    (key === 'mass' || key === 'luminosity' || key === 'temperature' || key === 'radius') && inputStar[key] == null
  const computed = selected && !inputsOnly ? [
    ...parameters.filter(([key]) => predicted(key)),
    ...derivedFacts(selected, fmt, days, t('unit.solarDays'), t('unit.earthRatio')),
  ] : []
  const results = !loading && selected ? <div className="subject-catalog">
    <BodyDirectory selected={selected.id} onSelect={setPicked} entries={entries.map(e => ({
      id: e.id, name: name(e.id, e.name), depth: e.depth, badge: target === e.id ? t('detail.targetBody') : undefined,
      icon: <BodyDot item={e} target={e.id === target} />,
    }))} />
    <section className="overview-panel subject-info" key={selected.id}>
      <div className="astro-name">
        <BodyDot item={selected} target={selected.id === target} />
        <div>
          <h3>{name(selected.id, selected.name)}</h3>
          <p>{selected.star ? [selected.star.spectral_class, selected.star.luminosity_class].join('') :
            parent ? t('subject.around', { parent: name(parent.id, parent.name) }) : t('subject.' + selected.kind, { count: 1 })}</p>
        </div>
        <div className="astro-flags">
          {selected.body?.derived?.tidally_locked && <span>{t('detail.tidallyLocked')}</span>}
          {selected.body?.derived?.in_conservative_habitable_zone && <span>{t('detail.inHabitableZone')}</span>}
        </div>
      </div>
      <Metrics facts={computed} title={t('subject.computed')} />
      <Metrics facts={parameters.filter(([key]) => !predicted(key))}
        title={t(selected.star && !inputStar && !inputsOnly ? 'subject.physical' : 'subject.inputs')} />
      {selected.body?.description?.surface && <p className="astro-description">{selected.body.description.surface}</p>}
      {!inputsOnly && <div className="astro-links">
        <Link to={link('viewer3d', 'focus', selected.id)}><AtlasIcon name="orbit" />{t('subject.locate')}</Link>
        {canObserve && <Link to={link('sky', 'from', selected.id)}><AtlasIcon name="stars" />{t('subject.sky')}</Link>}
        {selected.id === target && <Link to={link('', 'tab', 'planets') + '&planet=' + encodeURIComponent(selected.id)}><AtlasIcon name="geology" />{t('subject.geology')}</Link>}
      </div>}
    </section>
  </div> : null

  return <LayerDocuments {...library} layer="astronomy" overview={{ summary, results, inputsOnly, pending: loading }} />
}
