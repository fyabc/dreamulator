/** World overview entry cards for generated city plans. */

import { Link } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import './worldOverview.css'
import AtlasIcon from '../AtlasIcon'
import { api } from '../../api/client'
import { cityDisplayName, type CityCatalogEntry } from '../../api/city'

function formatNumber(value: number | null | undefined, digits = 0): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return value.toLocaleString(undefined, { maximumFractionDigits: digits })
}

export default function WorldCityEntry({ world, branch }: { world: string; branch: string | null }) {
  const { t } = useTranslation('worlds')
  const query = useQuery({
    queryKey: ['cities', world, branch ?? ''],
    queryFn: () => api.getCities(world, branch),
    retry: false,
    staleTime: 60_000,
  })
  const cities = query.data?.cities ?? []
  if (query.isPending || cities.length === 0) return null
  const branchQuery = branch ? `?branch=${encodeURIComponent(branch)}` : ''
  return (
    <section className="overview-panel" data-testid="world-city-entry">
      <div className="flex flex-wrap items-center justify-between gap-x-3">
        <h2 className="overview-heading"><AtlasIcon name="city" />{t('cityEntry.title')}</h2>
        <Link
          to={`/worlds/${encodeURIComponent(world)}/city${branchQuery}`}
          className="atlas-text-action"
        >
          {t('cityEntry.all')}<AtlasIcon name="arrow" className="size-4" />
        </Link>
      </div>
      <p className="mb-4 text-sm text-space-muted">{t('cityEntry.subtitle')}</p>
      <CityPlanCards world={world} branch={branch} cities={cities} />
    </section>
  )
}

export function CityPlanCards({ world, branch, cities }: {
  world: string; branch: string | null; cities: CityCatalogEntry[]
}) {
  const { t } = useTranslation('worlds')
  const { t: tm } = useTranslation('map')
  return (
    <div className="overview-cities">
      {cities.map(entry => {
        const name = cityDisplayName(entry.settlement, tier => tm(`settlement.tierLabel.${tier}`))
        const params = new URLSearchParams()
        if (branch) params.set('branch', branch)
        if (entry.planet) params.set('planet', entry.planet)
        const suffix = params.toString()
        return (
          <Link
            key={entry.settlement_key}
            to={`/worlds/${encodeURIComponent(world)}/city/${encodeURIComponent(entry.settlement_key)}${suffix ? `?${suffix}` : ''}`}
            className="overview-city group"
            data-testid={`world-city-card-${entry.settlement_key}`}
          >
            <span className="flex min-w-0 items-center justify-between gap-3">
              <span className="min-w-0 font-semibold [overflow-wrap:anywhere] group-hover:text-neon-cyan" title={entry.settlement.id}>{name}</span>
              <span className="flex shrink-0 items-center gap-2 text-xs text-neon-cyan">
                {t('cityEntry.open')}<AtlasIcon name="arrow" className="size-4" />
              </span>
            </span>
            <dl className="overview-facts">
              <div><dt>{tm('city.info.population')}</dt><dd>{formatNumber(entry.population)}</dd></div>
              <div><dt>{tm('city.info.area')}</dt><dd>{formatNumber(entry.area_km2, 2)} km²</dd></div>
              <div><dt>{tm('city.info.buildings')}</dt><dd>{formatNumber(entry.counts?.buildings)}</dd></div>
            </dl>
          </Link>
        )
      })}
    </div>
  )
}
