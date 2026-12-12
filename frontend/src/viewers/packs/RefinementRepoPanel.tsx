import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { api } from '../../api/client'

interface Props {
  world: string
  planet: string
  branch: string | null
  lat: number
  lon: number
  tier: string
  onTierChange: (tier: 'truth' | '90m' | '30m') => void
}

export default function RefinementRepoPanel({ world, planet, branch, lat, lon, tier, onTierChange }: Props) {
  const { t } = useTranslation('map', { keyPrefix: 'packs.repo' })
  const { data } = useQuery({
    queryKey: ['refinementRepoStatus', world, planet, branch, tier],
    queryFn: () => api.getRefinementRepoStatus(world, planet, tier, 'default', branch),
    retry: false,
  })

  if (!data) return null

  const coveredHere = data.charts.some((chart) =>
    chart.tile_boxes.some(
      (box) => lat >= box.lat_min && lat <= box.lat_max && lon >= box.lon_min && lon <= box.lon_max,
    ),
  )

  return (
    <div className="space-y-2 rounded border border-space-border bg-space-panel/40 p-2 text-xs text-gray-300">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-gray-200">{t('title')}</span>
        <span className={data.conditioning_ready ? 'text-emerald-400' : 'text-amber-400'}>
          {t(data.conditioning_ready ? 'conditioningReady' : 'conditioningMissing')}
        </span>
      </div>

      <div className="flex flex-wrap gap-1" role="group" aria-label={t('tierLabel')}>
        {data.tiers.map((item) => {
          const active = item.tier_id === tier
          return (
            <button
              key={item.tier_id}
              type="button"
              onClick={() => onTierChange(item.tier_id as 'truth' | '90m' | '30m')}
              className={`rounded border px-2 py-0.5 text-[11px] transition-colors ${
                active
                  ? 'border-neon-cyan bg-neon-cyan/15 text-neon-cyan'
                  : 'border-space-border text-gray-400 hover:border-gray-500 hover:text-gray-200'
              }`}
              title={item.description}
            >
              {t(`tier.${item.tier_id}`, { defaultValue: item.tier_id })}
            </button>
          )
        })}
      </div>

      <div className="flex items-center justify-between text-[11px] text-gray-400">
        <span>{t('tilesTotal', { count: data.total_tiles })}</span>
        <span className={coveredHere ? 'text-neon-cyan' : 'text-gray-500'}>
          {t(coveredHere ? 'selectionCovered' : 'selectionUncovered')}
        </span>
      </div>

      {data.charts.length > 0 && (
        <div className="grid grid-cols-5 gap-1 text-center text-[10px] text-gray-400">
          {data.charts.map((chart) => (
            <div
              key={chart.chart_id}
              className={`rounded border px-1 py-0.5 ${
                chart.tiles_count > 0
                  ? 'border-neon-cyan/40 bg-neon-cyan/10 text-gray-200'
                  : 'border-space-border/60 text-gray-500'
              }`}
            >
              <div className="font-mono">{chart.chart_id}</div>
              <div>{chart.tiles_count}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
