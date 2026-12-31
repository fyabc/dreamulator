import { useCityCatalog } from '../../api/useCityCatalog'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import AtlasIcon from '../AtlasIcon'
import type { SettlementDocument, SettlementRecord } from '../../api/settlements'
import { settlementDisplayTier, settlementDisplayName, settlementUrlKey } from '../../api/settlements'
import { regionColor } from '../../viewers/map/namingRegions'
import { CoordinateFields, FieldGroup, FieldValue } from './MapInspectorFields'

function formatNumber(value: number | null | undefined, digits = 0): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return value.toLocaleString(undefined, { maximumFractionDigits: digits, minimumFractionDigits: digits })
}

function nestedNumber(config: Record<string, unknown>, group: string, key: string): number | null {
  const section = config[group]
  if (!section || typeof section !== 'object') return null
  const value = (section as Record<string, unknown>)[key]
  return typeof value === 'number' ? value : null
}

export default function SettlementInspector({
  record,
  document,
  onClose,
  network, neighbors, onLocate,
  onSelectCell,
  worldName,
  planet,
  branch,
}: {
  record: SettlementRecord
  document: SettlementDocument
  onClose?: () => void
  network?: import('./NetworkOverlay').NetworkScene
  neighbors?: SettlementRecord[]
  onLocate?: (record: SettlementRecord) => void
  onSelectCell?: (cellId: number) => void
  worldName?: string
  planet?: string
  branch?: string | null
}) {
  const { t } = useTranslation('map')
  const catalog = useCityCatalog(worldName, branch)
  const key = settlementUrlKey(record.id)
  const hasPlan = catalog.data?.cities.some(entry =>
    entry.settlement_key === key && (!planet || !entry.planet || entry.planet === planet))
  const name = settlementDisplayName(record, tier => t(`settlement.tierLabel.${tier}`))
  const region = document.naming?.regions?.find(r => r.center_id === record.naming_center_id)
  const centerName = (id: string) => document.settlements.find(s => s.id === id)?.name || settlementUrlKey(id)
  const calibration = {
    fArable: nestedNumber(document.config, 'calibration', 'f_arable'),
    arablePerPerson: nestedNumber(document.config, 'calibration', 'arable_per_person_ha'),
    maxUrbanShare: nestedNumber(document.config, 'calibration', 'max_urban_share'),
  }
  const district = network?.districts?.districts.find(d => d.members.includes(record.id))
  const voyages = network?.shipping?.routes.filter(r => r.from === record.id || r.to === record.id)
  const crossing = network?.districts?.crossings?.find(c => c.island === record.id || c.to === record.id)
  const routes = network?.roads?.routes.filter(r => r.from === record.id || r.to === record.id)
  const locate = (id: string) => {
    const next = document.settlements.find(r => r.id === id)
    if (next) onLocate?.(next)
  }
  const water = record.water_source
  const evidence = water.evidence
  const precip = typeof evidence.precipitation_mm === 'number' ? evidence.precipitation_mm : null
  const pet = typeof evidence.pet_mm === 'number' ? evidence.pet_mm : null
  const runoff = typeof evidence.runoff_mm === 'number' ? evidence.runoff_mm : null
  const sitePrecision = record.site.precision
  return (
    <section className="space-y-2 rounded border border-space-border/70 bg-space-panel/40 p-2" data-testid="settlement-inspector">
      <div data-tutorial-anchor="settlementInspector" className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-sm font-semibold text-neon-cyan" title={name}>{name}</h3>
          <p className="truncate font-mono text-[10px] text-gray-500">{record.id}</p>
          {record.name_source && <p className="text-[11px] text-space-muted">
            {t(`settlement.naming.${record.name_source}`)}
          </p>}
        </div>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            title={t('settlement.close')}
            aria-label={t('settlement.close')}
            className="inline-flex size-11 shrink-0 items-center justify-center rounded border border-space-border text-space-muted hover:bg-space-surface hover:text-white lg:size-7"
          >
            <AtlasIcon name="close" className="size-4" />
          </button>
        )}
      </div>

      {worldName && hasPlan && (() => {
        const params = new URLSearchParams()
        if (planet) params.set('planet', planet)
        if (branch) params.set('branch', branch)
        const query = params.toString()
        const to = `/worlds/${encodeURIComponent(worldName)}/city/${encodeURIComponent(key)}${query ? `?${query}` : ''}`
        return (
          <Link
            to={to}
            className="block rounded border border-neon-cyan/50 px-2 py-1 text-center text-xs text-neon-cyan hover:bg-neon-cyan/10"
            data-testid="settlement-city-link"
          >
            {t('city.viewCity')}
          </Link>
        )
      })()}

      {neighbors && neighbors.length > 1 && <div className="flex gap-2 flex-wrap items-center text-xs">
        {t('settlement.sameParent')}
        {neighbors.filter(r => r !== record).map(r => <button key={r.id} className="text-neon-cyan hover:underline"
          onClick={() => onLocate?.(r)}>{centerName(r.id)}</button>)}
      </div>}
      {district && <button className="text-xs text-left text-fuchsia-200 hover:underline" onClick={() => locate(district.center)}>
        {t('settlement.district', { name: centerName(district.center), count: district.members.length })}
        <span className="block">{t('settlement.districtLand', { area: formatNumber(district.area_km2, 0) })}</span>
        {(district.lake_area_km2 ?? 0) > 0 && <span className="block text-space-muted">
          {t('settlement.districtLake', { area: formatNumber(district.lake_area_km2, 0) })}
        </span>}
      </button>}
      {crossing && <button className="text-xs text-left text-sky-200 hover:underline" onClick={() => locate(crossing.from)}>
        {t('settlement.ferry', { name: centerName(crossing.from) })}
      </button>}
      {voyages && voyages.length > 0 && <div className="flex gap-x-3 gap-y-1 flex-wrap text-xs">
        {voyages.map(r => {
          const to = record.id === r.from ? r.to : r.from
          return <button key={to} className="text-sky-300 hover:underline" onClick={() => locate(to)}>
            {centerName(to)} · {t(`settlement.seaRank.${r.rank}`)} {r.length_km.toFixed(1)} km
          </button>
        })}
      </div>}
      {routes && <div className="flex gap-x-3 gap-y-1 flex-wrap text-xs">
        {routes.length ? routes.map(r => {
          const to = record.id === r.from ? r.to : r.from
          const rank = r.rank ?? 0
          return <button key={to} className={['text-amber-50', 'text-amber-200', 'text-orange-300'][rank] + ' hover:underline'} onClick={() => locate(to)}>
            {centerName(to)} · {r.rank != null && t(`settlement.roadRank.${rank}`)} {r.length_km.toFixed(1)} km
          </button>
        }) : voyages?.length ? t('settlement.seaOnly') : t('settlement.noRoad')}
      </div>}
      {(region || record.name_basis) && <div data-testid="name-origin" className="space-y-1 rounded bg-space-bg/60 px-2 py-1.5 text-[11px] leading-relaxed text-space-muted">
        {region && <>
          <p className="break-words text-gray-200">
            <span className="mr-1 inline-block size-2 rounded-sm" style={{ backgroundColor: 'rgb(' + regionColor(region).join(',') + ')' }} />
            {t('settlement.regionName', { name: centerName(region.center_id), style: t(`settlement.traditions.${region.tradition}`) })}
          </p>
          {region.origin_id !== region.center_id && <p>{t('settlement.related', { name: centerName(region.origin_id) })}</p>}
          {region.coastal_contact_id && <p data-testid="coastal-contact">{t('settlement.contact', { name: centerName(region.coastal_contact_id) })}</p>}
          {region.origin_trait && region.local_trait && <div data-testid="naming-influence" className="space-y-0.5 border-y border-space-border/60 py-1">
            <p>{t('settlement.adaptation', {
              origin: t(`settlement.traits.${region.origin_trait}`), local: t(`settlement.traits.${region.local_trait}`),
            })}</p>
            <p title={t('settlement.weightHint')}>{t('settlement.weight', {
              people: formatNumber(region.origin_population), factor: formatNumber(region.relative_influence, 2),
            })}</p>
            {record.naming_port_count != null && <p className="text-neon-cyan">{t('settlement.harbors', { ports: record.naming_port_count })}</p>}
          </div>}
          <p>{t('settlement.roots', { words: region.endings.join(' · ') })}</p>
        </>}
        {record.name_basis && <p>{t(`settlement.bases.${record.name_basis}`)}</p>}
        {region && <p>{t(region.coastal_contact_id ? 'settlement.coastHint' : 'settlement.regionHint')}</p>}
      </div>}
      <FieldGroup icon="worlds" label={t('settlement.overview')} alwaysOpen>
        <FieldValue label={t('settlement.tier')}>{t(`settlement.tierLabel.${settlementDisplayTier(record.tier)}`)}</FieldValue>
        <FieldValue label={t('settlement.population')}>{formatNumber(record.population)}</FieldValue>
        <FieldValue label={t('settlement.supportedPopulation')}>{formatNumber(record.supported_population)}</FieldValue>
        <FieldValue label={t('settlement.ruralPopulation')}>{formatNumber(record.rural_population)}</FieldValue>
        <FieldValue label={t('settlement.functions')}>
          {record.functions.map((item) => t(`settlement.functionLabel.${item}`)).join(' · ')}
        </FieldValue>
        <FieldValue label={t('settlement.primaryFunction')}>{t(`settlement.functionLabel.${record.primary_function}`)}</FieldValue>
        <FieldValue label={t('settlement.source')}>{t(`settlement.sourceValue.${record.source}`)}</FieldValue>
        {record.locked && <FieldValue label={t('settlement.locked')}>{t('settlement.yes')}</FieldValue>}
        {record.note && <FieldValue label={t('settlement.note')}>{record.note}</FieldValue>}
      </FieldGroup>

      <FieldGroup icon="compass" label={t('settlement.site')} defaultOpen>
        <CoordinateFields point={{ lon: record.lon, lat: record.lat }} digits={3} />
        <FieldValue label={t('settlement.sitePrecision')}>{t(`settlement.precision.${sitePrecision}`)}</FieldValue>
        <FieldValue label={t('settlement.cell')}>{record.cell_id}</FieldValue>
        <FieldValue label={t('settlement.cellCentroid')}>
          {record.cell_lon.toFixed(3)}°, {record.cell_lat.toFixed(3)}°
        </FieldValue>
        {record.site.elevation_m != null && (
          <FieldValue label={t('settlement.elevation')}>{record.site.elevation_m.toFixed(1)} m</FieldValue>
        )}
        {onSelectCell && (
          <div className="pt-1">
            <button
              type="button"
              onClick={() => onSelectCell(record.cell_id)}
              className="rounded border border-space-border px-2 py-1 text-[11px] text-neon-cyan hover:bg-space-surface"
            >
              {t('settlement.selectCell')}
            </button>
          </div>
        )}
      </FieldGroup>

      <FieldGroup icon="leaf" label={t('settlement.whyHere')} defaultOpen>
        <FieldValue label={t('settlement.agricultureScore')}>{formatNumber(record.scores.agriculture_score, 1)}</FieldValue>
        <FieldValue label={t('settlement.habitabilityScore')}>{formatNumber(record.scores.habitability_score, 1)}</FieldValue>
        <FieldValue label={t('settlement.temperature')}>
          {record.scores.temperature_c != null ? `${record.scores.temperature_c.toFixed(1)} °C` : '—'}
        </FieldValue>
        <FieldValue label={t('settlement.precipitation')}>
          {record.scores.precipitation_mm != null ? `${record.scores.precipitation_mm.toFixed(0)} mm` : '—'}
        </FieldValue>
        <FieldValue label={t('settlement.soilFertility')}>{record.scores.soil_fertility ?? '—'}</FieldValue>
        <FieldValue label={t('settlement.npp')}>{formatNumber(record.scores.npp_gc_m2_yr, 1)}</FieldValue>
        {record.parent?.cradle_id && (
          <FieldValue label={t('settlement.parentCradle')}>
            {record.parent.cradle_id}{record.parent.cradle_rank != null ? ` (#${record.parent.cradle_rank})` : ''}
          </FieldValue>
        )}
      </FieldGroup>

      <FieldGroup icon="terrain" label={t('settlement.capacity')} defaultOpen>
        <FieldValue label={t('settlement.hinterlandCells')}>{record.hinterland.cell_count}</FieldValue>
        <FieldValue label={t('settlement.hinterlandArea')}>{formatNumber(record.hinterland.area_km2, 0)} km²</FieldValue>
        <FieldValue label={t('settlement.hinterlandCapacity')}>{formatNumber(record.hinterland.capacity_persons)}</FieldValue>
        <FieldValue label={t('settlement.fArable')}>
          {calibration.fArable != null ? calibration.fArable.toFixed(2) : '—'}
        </FieldValue>
        <FieldValue label={t('settlement.arablePerPerson')}>
          {calibration.arablePerPerson != null ? `${calibration.arablePerPerson.toFixed(2)} ha` : '—'}
        </FieldValue>
        <FieldValue label={t('settlement.maxUrbanShare')}>
          {calibration.maxUrbanShare != null ? `${(calibration.maxUrbanShare * 100).toFixed(1)}%` : '—'}
        </FieldValue>
        <p className="pt-1 text-[10px] leading-relaxed text-gray-500">{t('settlement.capacityHint')}</p>
      </FieldGroup>

      <FieldGroup icon="climate" label={t('settlement.water')} defaultOpen>
        <FieldValue label={t('settlement.waterKind')}>{t(`settlement.waterKindValue.${water.kind}`)}</FieldValue>
        <FieldValue label={t('settlement.waterBasis')}>{t(`settlement.waterBasisValue.${water.basis}`)}</FieldValue>
        {water.distance_km != null && (
          <FieldValue label={t('settlement.waterDistance')}>{water.distance_km.toFixed(3)} km</FieldValue>
        )}
        {water.cell_id != null && (
          <FieldValue label={t('settlement.waterCell')}>{water.cell_id}</FieldValue>
        )}
        {precip != null && <FieldValue label={t('settlement.waterPrecip')}>{precip.toFixed(1)} mm</FieldValue>}
        {pet != null && <FieldValue label={t('settlement.waterPet')}>{pet.toFixed(1)} mm</FieldValue>}
        {runoff != null && <FieldValue label={t('settlement.waterRunoff')}>{runoff.toFixed(1)} mm</FieldValue>}
        {water.distance_km == null && (
          <p className="pt-1 text-[10px] leading-relaxed text-amber-300/80">{t('settlement.noMeasuredDistance')}</p>
        )}
      </FieldGroup>

      <FieldGroup icon="wrench" label={t('settlement.provenance')} defaultOpen={false}>
        <FieldValue label={t('settlement.algorithm')}>{document.algorithm.name} v{document.algorithm.version}</FieldValue>
        <FieldValue label={t('settlement.inputsHash')} hint={String(document.inputs.mesh_cells_sha256 ?? '')}>
          {String(document.inputs.mesh_cells_sha256 ?? '').slice(0, 12)}
        </FieldValue>
        <FieldValue label={t('settlement.hinterlandCells')}>
          {record.hinterland.cell_ids.slice(0, 8).join(', ')}
          {record.hinterland.cell_ids.length > 8 ? '…' : ''}
        </FieldValue>
      </FieldGroup>
    </section>
  )
}
