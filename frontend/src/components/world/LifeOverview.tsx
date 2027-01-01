import { useQuery } from '@tanstack/react-query'
import { usePlaceNameMode } from '../../stores/placeNameMode'
import { displayPlace } from '../../api/placeNames'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { api } from '../../api/client'
import { checkedSummary, type CivilizationSummary, type EcologySummary } from '../../api/lifeSummary'
import {
  settlementDisplayName, settlementUrlKey, settlementDisplayCounts, settlementDisplayTier,
  SETTLEMENT_TIER_ORDER, type SettlementTier,
} from '../../api/settlements'
import { useCelestialName } from '../../i18n/celestialNames'
import { worldMapPath, worldOverviewPath } from '../../projects/worldRoutes'
import { WHITTAKER_COLORS } from '../../viewers/map/utils/colorScales'
import LayerDocuments, { type LayerDocumentsProps } from '../LayerDocuments'
import AtlasIcon from '../AtlasIcon'
import './lifeOverview.css'

interface Props extends Omit<LayerDocumentsProps, 'layer' | 'overview'> {
  layer: 'ecology' | 'civilization'
  savedAt?: string
  maps: string[]
}

function Landscape({ city }: { city: boolean }) {
  return <svg viewBox="0 0 420 150" className="life-art" aria-hidden="true">
    <circle cx="297" cy="68" r="47" fill="currentColor" opacity=".5"/>
    <path fill="#315259" d="M0 132 92 70l32 14 44-40 91 57 42-28 46 19 73-40v98H0Z"/>
    <path fill="#214046" d="M0 136 110 89l62 18 54-34 91 37 103-34v74H0Z"/>
    <g fill="#10252d">{city ? <>
      <path d="M0 139h125v-14h45v-20h27v-18h15v-9h8v9h9v27h16V99h21V70l9-18 9 18v30h12V86h24v17h9V54l7-22 7 22v32h19v30h12V77h19v23h27v50H0Z"/>
      {[200, 216, 269, 277, 301, 332, 378].map(x => <path key={x} d={`M${x} 97v28`} stroke="currentColor" strokeWidth="3" strokeDasharray="4 5" opacity=".6"/>)}
    </> : <>
      <path d="M0 150Q141 102 256 123T420 86V150Z"/>
      {[18, 27, 46, 37, 66, 32, 23, 38, 54, 84, 71, 103, 67, 47].map((h, i) =>
        <path key={i} transform={`translate(${130 + i * 23} 132) scale(${h / 100})`}
          d="M-3 0v-17h-25l15-30h-8l14-28h-5L0-100l12 25H7l14 28h-8l15 30H3V0Z"/>)}
    </>}</g>
  </svg>
}

function Biomes({ data }: { data: EcologySummary }) {
  const { t, i18n } = useTranslation(['worlds', 'map'])
  const entries = Object.entries(data.biomes).sort((a, b) => b[1] - a[1])
  const total = entries.reduce((sum, [, n]) => sum + n, 0)
  const percent = new Intl.NumberFormat(i18n.language, { style: 'percent', maximumFractionDigits: 1 })
  return <section className="overview-panel life-panel">
    <h3>{t('life.' + data.basis)}</h3>
    {total > 0 ? <>
      <div className="life-strip" aria-hidden="true">{entries.map(([key, n]) =>
        <span key={key} style={{ flex: n, background: WHITTAKER_COLORS[key] }} />)}</div>
      <div className="life-biomes">{entries.map(([key, n]) => <div key={key}>
        <i style={{ background: WHITTAKER_COLORS[key] }}/>
        <span>{t('map:biome.' + key, { defaultValue: key })}</span>
        <b>{n / total < .001 ? '<0.1%' : percent.format(n / total)}</b>
      </div>)}</div>
    </> : <p>{t('life.noLand')}</p>}
    <p>{t('life.ecoNote')}</p>
  </section>
}

type MapLink = (layer: string, overlays?: string, settlement?: string) => string

function Population({ data, link }: { data: CivilizationSummary; link?: MapLink }) {
  const { t, i18n } = useTranslation(['worlds', 'map'])
  const tierName = (tier: SettlementTier) => t(`map:settlement.tierLabel.${settlementDisplayTier(tier)}`)
  const mode = usePlaceNameMode()
  const counts = settlementDisplayCounts(data.tiers)
  const max = Math.max(1, ...Object.values(counts))
  return <div className="life-people">
    <section className="overview-panel life-panel">
      <h3>{t('life.ranks')}</h3>
      {SETTLEMENT_TIER_ORDER.map(tier => {
        const count = counts[tier]
        return <div className="life-tier" key={tier}>
          <span>{tierName(tier)}</span>
          <div><i style={{ width: count / max * 100 + '%' }}/></div>
          <b>{count.toLocaleString(i18n.language)}</b>
        </div>
      })}
      <p>{data.supported_population != null && t('life.estimateNote')} {t('life.civNote')}</p>
    </section>
    <section className="overview-panel life-panel">
      <h3>{t('life.largest')}</h3>
      {data.largest.map((site, i) => {
        const title = settlementDisplayName(displayPlace(site, mode), tierName)
        return <div key={site.id} className="life-site">
          <small>{i + 1}</small>
          {link ? <Link to={link('terrain', 'settlements', settlementUrlKey(site.id))}>{title} ↗</Link> : <span>{title}</span>}
          <small>{tierName(site.tier)}</small><b>{site.population.toLocaleString(i18n.language)}</b>
        </div>
      })}
      {!data.largest.length && <p>{t('life.noSites')}</p>}
    </section>
  </div>
}

export default function LifeOverview({ savedAt, maps, ...library }: Props) {
  const { worldName: world, branch, layer, local } = library
  const { t, i18n } = useTranslation('worlds')
  const name = useCelestialName(world)
  const unbuilt = local && !savedAt
  const query = useQuery({
    queryKey: ['lifeSummary', world, branch, savedAt],
    queryFn: () => api.getLifeSummary(world, branch),
    enabled: !unbuilt, retry: false, staleTime: 30_000,
  })
  const settings = useQuery({
    queryKey: ['ecology', world, branch],
    queryFn: () => api.getEcology(world, branch),
    enabled: !local && layer === 'ecology', retry: false,
  })
  const current = checkedSummary(query.data?.[layer], layer)
  const data = current && !('error' in current) ? current : null
  const failed = query.isError || (current && 'error' in current)
  const pending = query.isLoading || (!data && settings.isLoading)
  const planet = data?.planet.id
  const link: MapLink | undefined = planet && maps.includes(planet) ? (key, overlays, settlement) => {
    const params = new URLSearchParams({ layer: key, result: 'official' })
    if (branch) params.set('branch', branch)
    if (overlays) params.set('overlays', overlays)
    if (settlement) params.set('settlement', settlement)
    return worldMapPath(world, planet) + '?' + params
  } : undefined
  const eco = data && 'biomes' in data ? data : null
  const civ = data && 'tiers' in data ? data : null
  const metrics = eco ? {
    richness: Object.keys(eco.biomes).length, provinces: eco.provinces, land: eco.land_cells, npp: eco.npp,
  } : civ ? {
    settlements: Object.values(civ.tiers).reduce((a, b) => a + b, 0),
    ...(civ.supported_population == null ? { population: civ.population } : { total: civ.supported_population }),
    districts: civ.districts, regions: civ.regions,
  } : {}
  const summary = <>
    {(failed || settings.isError) && <div role="alert" className="subject-message">
      {t(failed ? 'life.failed' : 'life.inputFailed')}
      <button onClick={() => {
        if (failed) void query.refetch()
        if (settings.isError) void settings.refetch()
      }}>{t('notes.retry')}</button>
    </div>}
    {data ? <section className={'life-hero life-' + layer}>
      <Landscape city={!!civ}/>
      <div className="life-title">
        <span><AtlasIcon name={eco ? 'leaf' : 'temple'}/>{t('life.' + layer)}</span>
        <h2>{name(data.planet.id, data.planet.name ?? undefined)}</h2>
      </div>
      <dl>{Object.entries(metrics).map(([key, value]) => <div key={key}>
        <dt>{t('life.' + key)}</dt>
        <dd>{value == null ? '—' : value.toLocaleString(i18n.language, { maximumFractionDigits: 1 })}</dd>
      </div>)}</dl>
      {civ?.supported_population != null && <div className="life-population">
        <span>{t('life.population')} <b>{civ.population.toLocaleString(i18n.language)}</b></span>
        <span>{t('life.rural')} <b>{(civ.supported_population - civ.population).toLocaleString(i18n.language)}</b></span>
        {civ.capacity != null && <span>{t('life.capacity')} <b>{civ.capacity.toLocaleString(i18n.language)}</b></span>}
      </div>}
      {link && <div className="life-links">{eco ? <>
        <Link to={link('biomes')}>{t('life.vegetation')} ↗</Link>
        <Link to={link('npp')}>{t('life.productivity')} ↗</Link>
      </> : <>
        <Link to={link('terrain', 'settlements')}>{t('life.sites')} ↗</Link>
        {civ?.districts != null && <Link to={link('terrain', 'districts,settlements')}>{t('life.districtMap')} ↗</Link>}
        {!!civ?.regions && <Link to={link('namingRegions', 'settlements')}>{t('life.names')} ↗</Link>}
      </>}</div>}
    </section> : !failed && <div className="subject-message" role="status">
      {t(pending ? 'life.loading' : unbuilt || current === null ? 'life.unbuilt' : 'life.absent')}
      {unbuilt && <Link to={worldOverviewPath(world)}>{t('tab.overview')}</Link>}
    </div>}
  </>
  const results = data || settings.data ? <>
    {eco && <Biomes data={eco}/>}
    {civ && <Population data={civ} link={link}/>}
    {settings.data && <details className="overview-panel life-panel">
      <summary>{t('life.inputs')}</summary>
      <pre className="whitespace-pre-wrap overflow-auto">{JSON.stringify(settings.data, null, 2)}</pre>
    </details>}
  </> : null
  return <LayerDocuments {...library} overview={{ summary, results, pending, inputsOnly: !data }}/>
}
