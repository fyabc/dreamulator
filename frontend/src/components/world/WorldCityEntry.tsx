/** World overview entry cards for generated city plans. */

import { Link } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { api } from '../../api/client'
import { cityDisplayName } from '../../api/city'

function formatNumber(value: number | null | undefined, digits = 0): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return value.toLocaleString(undefined, { maximumFractionDigits: digits })
}

export default function WorldCityEntry({ world, branch }: { world: string; branch: string | null }) {
  const { t } = useTranslation('worlds')
  const { t: tm } = useTranslation('map')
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
    <section className="glass-panel p-4 sm:p-6" data-testid="world-city-entry">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold text-neon-cyan neon-glow-subtle">{t('cityEntry.title')}</h2>
          <p className="mt-1 text-xs text-gray-500">{t('cityEntry.subtitle')}</p>
        </div>
        <Link
          to={`/worlds/${encodeURIComponent(world)}/city${branchQuery}`}
          className="rounded border border-space-border px-2 py-1 text-xs text-gray-300 hover:border-neon-cyan hover:text-neon-cyan"
        >
          {t('cityEntry.all')}
        </Link>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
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
              className="group rounded-lg border border-space-border bg-space-surface/50 p-3 transition-colors hover:border-neon-cyan/60"
              data-testid={`world-city-card-${entry.settlement_key}`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-medium text-gray-100 group-hover:text-neon-cyan">{name}</span>
                <span className="shrink-0 text-[10px] text-gray-500">{t('cityEntry.open')}</span>
              </div>
              <p className="mt-1 text-xs text-gray-400">
                {formatNumber(entry.population)} {tm('city.info.population')} · {formatNumber(entry.area_km2, 2)} km² · {formatNumber(entry.counts?.buildings)} {tm('city.info.buildings')}
              </p>
              <p className="mt-1 text-[10px] text-gray-600">{entry.settlement.id}</p>
            </Link>
          )
        })}
      </div>
    </section>
  )
}
