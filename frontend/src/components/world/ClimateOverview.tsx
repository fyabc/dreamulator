import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { api } from '../../api/client'
import type { ClimateStats, ClimateSummary } from '../../api/climateSummary'
import { savedClimateMapPath, type SavedClimateTrial } from '../../api/climateTrials'
import { useCelestialName } from '../../i18n/celestialNames'
import { worldOverviewPath } from '../../projects/worldRoutes'
import { KOPPEN_COLORS } from '../../viewers/map/utils/colorScales'
import AtlasIcon from '../AtlasIcon'
import LayerDocuments, { type LayerDocumentsProps } from '../LayerDocuments'
import { Metrics, type Facts } from './SubjectDetails'
import { climateClasses, climateMapLink, hasRange, hasValue, type ClimateLayer } from './climateModel'
import { WorldLoadingLabel, WorldPlaceholder } from './WorldLoading'
import './climateOverview.css'

interface Props extends Omit<LayerDocumentsProps, 'overview' | 'layer'> {
  data?: ClimateSummary | null
  trial?: SavedClimateTrial
  target?: string
  loading: boolean
  failed: boolean
  retry: () => void
}

/** Decorative sunlight and cloud bands, independent of measured weather. */
function Sky() {
  return <svg className="climate-sky" viewBox="0 0 420 210" aria-hidden="true">
    <circle cx="264" cy="91" r="80" fill="#ffc879" opacity=".06" />
    <circle cx="264" cy="91" r="63" fill="#ffd290" opacity=".12" />
    <circle cx="264" cy="91" r="46" fill="#ffdc9b" />
    <path fill="#44767c" d="M0 182Q96 182 124 139T191 120Q209 77 246 101T313 114Q341 76 382 91T440 80V220H0Z" />
    <path fill="#2c535f" d="M0 185Q91 160 146 157T220 131Q245 111 273 126T343 128Q400 96 431 113V220H0Z" />
    <path fill="#193946" d="M0 210V180Q64 147 137 173T269 164Q324 138 375 147T440 132V210Z" />
    <g stroke="#b6e2dd" strokeWidth="1.2" fill="none" opacity=".5">
      <path d="M29 89H112Q164 89 189 60T260 30H365" />
      <path d="M10 103H102Q146 103 162 90M305 75H327Q365 75 390 49T447 29" />
      <path d="M78 141Q106 141 125 119T188 105M317 91H337Q372 91 397 65T447 46" />
    </g>
  </svg>
}

function ClassList({ entries }: { entries: ReturnType<typeof climateClasses> }) {
  const { t, i18n } = useTranslation('worlds')
  const percent = new Intl.NumberFormat(i18n.language, { style: 'percent', maximumFractionDigits: 1 })
  const counted = entries[0]?.share != null
  const rows = entries.map(({ code, share }) => <li key={code}>
    <i aria-hidden="true" style={{ background: KOPPEN_COLORS[code] }} />
    <b>{code}</b><span>{t('map:koppen.' + code, { defaultValue: code })}</span>
    {share != null && <strong>{share < .0005 ? '<0.1%' : percent.format(share)}</strong>}
  </li>)
  return <section className="overview-panel climate-classes">
    <h3 className="overview-heading"><AtlasIcon name="layers" />{t('weather.koppen')}</h3>
    <p>{t(counted ? 'weather.shares' : 'weather.observedTypes')}</p>
    {counted && <div className="climate-strip" aria-hidden="true">
      {entries.map(({ code, share }) => <i key={code} style={{ flex: share, background: KOPPEN_COLORS[code] }} />)}
    </div>}
    <ul>{rows.slice(0, 5)}</ul>
    {rows.length > 5 && <details><summary>{t('weather.more', { count: rows.length - 5 })}</summary>
      <ul>{rows.slice(5)}</ul></details>}
  </section>
}

export default function ClimateOverview({ data, trial, target, loading, failed, retry, ...library }: Props) {
  const { worldName: world, branch, local } = library
  const { t, i18n } = useTranslation('worlds')
  const name = useCelestialName(world)
  const settings = useQuery({
    queryKey: ['climate', world, branch],
    queryFn: () => api.getClimate(world, branch),
    enabled: !local, retry: false,
  })
  const observed = data?.climate_source === 'observed'
  const id = data?.planet?.id ?? target
  const solver = trial?.solver ?? data?.climate_solver
  const model = solver === 'orogen' ? t('playground:ebm.model.fast.name') : solver?.toUpperCase()
  const source = trial ? t('weather.saved') : observed ? t('weather.observed') : t('subject.results')
  const classes = climateClasses(data?.koppen_classes)
  const temp = data?.temperature_C
  const rain = data?.precipitation_mm
  const median = data?.seasonal_range_C?.land?.median
  const number = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 1 })
  const value = (n: number | null | undefined, unit: string) => hasValue(n) ? number.format(n) + unit : undefined
  const small = new Intl.NumberFormat(i18n.language, { maximumSignificantDigits: 2 })
  const bound = (n: number) => (Math.abs(n) < .1 ? small : number).format(n)
  const range = (s: ClimateStats | undefined, unit: string) => hasRange(s)
    ? bound(s.min) + ' – ' + bound(s.max) + unit : undefined
  const facts: Facts = trial ? [
    ['climateSolver', model + ' ' + trial.inputs.solver_version],
    ['climateGrid', number.format(trial.cells)],
    ['axialTilt', value(trial.inputs.forcing.axial_tilt_deg, '°')],
  ] : [
    [observed ? 'observedTemp' : 'annualTemp', observed ? range(temp?.global, ' °C') : value(temp?.global?.mean, ' °C')],
    [observed ? 'observedRain' : 'annualRain', observed ? range(rain?.global, ' mm') : value(rain?.global?.mean, ' mm')],
    ['landSeason', value(median, ' °C')],
    ['classCount', classes.length ? String(classes.length) : undefined],
  ]
  const hasMetric = (s?: ClimateStats) => hasValue(s?.mean) || hasRange(s)
  const regions = (['global', 'land', 'ocean'] as const).filter(key => hasMetric(temp?.[key]) || hasMetric(rain?.[key]))
  const links: ClimateLayer[] = []
  if (target && !trial) {
    if (hasMetric(temp?.global)) links.push('temperature')
    if (hasMetric(rain?.global)) links.push('precipitation')
    if (classes.length) links.push('koppen')
  }
  const pending = loading || settings.isLoading
  const available = trial || regions.length || classes.length || facts.some(([, v]) => v != null)
  const summary = <>
    {(failed || settings.isError) && <div role="alert" className="subject-message">{t('weather.error')}
      <button className="atlas-tool-button" onClick={() => {
        retry()
        if (settings.isError) void settings.refetch()
      }}>{t('notes.retry')}</button></div>}
    {pending ? <div className="overview-panel">
      <WorldLoadingLabel>{t('library.loadingOverview')}</WorldLoadingLabel>
      <WorldPlaceholder className="mt-4 h-28 w-full" />
    </div> : available ? <section className="overview-system climate-hero">
      <Sky />
      <div className="climate-kicker"><AtlasIcon name="climate" />{t('tab.climate')}
        <span>{source}{model && !trial && ' · ' + model}</span></div>
      <h2>{id && !trial ? name(id, data?.planet?.name) : trial ? t('weather.latest') : t('weather.global')}</h2>
      <Metrics facts={facts} />
      {trial && <div className="climate-links">
        <Link to={savedClimateMapPath(world, trial)}><AtlasIcon name="globe" />{t('weather.openTrial')}</Link>
      </div>}
      {target && !!links.length && <div className="climate-links">
        {links.map(layer => <Link key={layer} to={climateMapLink(world, target, branch, layer)}>
          <AtlasIcon name="globe" />{t('weather.' + layer)}
        </Link>)}
      </div>}
    </section> : !failed && !settings.isError && <div className="subject-message">
      {t(local && library.writable ? 'weather.unbuilt' : 'weather.missing')}
      {local && library.writable && <Link to={worldOverviewPath(world)}>{t('subject.build')}</Link>}
    </div>}
  </>
  const cell = (stats: ClimateStats | undefined, unit: string) => {
    const mean = value(stats?.mean, unit)
    const span = range(stats, unit)
    return <td>{mean ?? span ?? '—'}{mean && span && <small>{span}</small>}</td>
  }
  const results = !pending && (available || settings.data) ? <>
    <div className="climate-grid">
      {!!regions.length && <section className="overview-panel climate-stats">
        <h3 className="overview-heading"><AtlasIcon name="climate" />{t(observed ? 'weather.observedRange' : 'weather.compare')}</h3>
        <table><thead><tr><th>{t('weather.region')}</th>
          <th>{t('weather.temperature')}</th><th>{t('weather.precipitation')}</th></tr></thead>
          <tbody>{regions.map(key => <tr key={key}><th scope="row">{t('weather.' + key)}</th>
            {cell(temp?.[key], ' °C')}{cell(rain?.[key], ' mm')}</tr>)}</tbody>
        </table>
        <p>{t(observed ? 'weather.rangeInfo' : 'weather.meanInfo')}</p>
        {hasValue(median) && <p>{t('weather.seasonInfo')}</p>}
        {observed && data?.source && <p>{t('geo.source', { source: data.source })}</p>}
      </section>}
      {!!classes.length && <ClassList entries={classes} />}
      {trial && <p className="subject-message">{t('weather.trialInfo')}</p>}
    </div>
    {settings.data && <details className="overview-panel climate-settings">
      <summary>{t('weather.settings')}</summary>
      <pre>{JSON.stringify(settings.data, null, 2)}</pre>
    </details>}
  </> : null
  return <LayerDocuments {...library} layer="climate" overview={{
    summary, results, pending, resultLabel: available ? source : t('subject.inputs'),
  }} />
}
