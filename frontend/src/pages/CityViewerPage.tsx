/** City plan 2D/3D viewer (city-plan-v1), reachable through ?city=<key> or the path form. */

import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { api } from '../api/client'
import { cityDisplayName, type CityCatalogEntry, type CityPlan } from '../api/city'
import CityPlan2D from '../viewers/city/CityPlan2D'
import CityPlan3D from '../viewers/city/CityPlan3D'
import { DEFAULT_CITY_LAYERS, type CityLayerVisibility } from '../viewers/city/cityMapRenderer'

function formatNumber(value: number | null | undefined, digits = 0): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return value.toLocaleString(undefined, { maximumFractionDigits: digits, minimumFractionDigits: digits })
}

function ExplorerLinks({ world, plan, branch }: { world: string; plan: CityPlan; branch: string | null }) {
  const { t } = useTranslation('map')
  const anchor = plan.anchor ?? { lat: 0, lon: 0 }
  const planet = plan.planet || 'satellite_demo'
  const base = new URLSearchParams()
  if (branch) base.set('branch', branch)
  base.set('city', plan.settlement_id.split('/').filter(Boolean).pop() ?? '')
  base.set('lat', String(anchor.lat))
  base.set('lon', String(anchor.lon))
  base.set('tier', plan.tile?.tier_id === '30m' ? '30m' : '90m')
  const orbit = new URLSearchParams(base)
  orbit.set('height', '1.2')
  const ground = new URLSearchParams(base)
  ground.set('height', '0.0005')
  ground.set('walk', '1')
  const encode = (params: URLSearchParams) => `/worlds/${encodeURIComponent(world)}/explore/${encodeURIComponent(planet)}?${params.toString()}`
  return (
    <div className="flex flex-wrap gap-2">
      <Link to={encode(orbit)} className="rounded border border-space-border px-2 py-1 text-xs text-gray-200 hover:border-neon-cyan hover:text-neon-cyan">
        {t('city.openExplorer')}
      </Link>
      <Link to={encode(ground)} className="rounded border border-space-border px-2 py-1 text-xs text-gray-200 hover:border-neon-cyan hover:text-neon-cyan">
        {t('city.explorerGround')}
      </Link>
    </div>
  )
}

function CityStats({ plan }: { plan: CityPlan }) {
  const { t } = useTranslation('map')
  const checks = plan.checks ?? {}
  const recipe = plan.recipe ?? {}
  const passed = checks.passed !== false
  return (
    <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4" data-testid="city-stats">
      <div><div className="text-gray-500">{t('city.info.population')}</div><div>{formatNumber(recipe.population)}</div></div>
      <div><div className="text-gray-500">{t('city.info.area')}</div><div>{formatNumber(recipe.area_km2, 2)} km²</div></div>
      <div><div className="text-gray-500">{t('city.info.blocks')}</div><div>{formatNumber(checks.block_count ?? plan.blocks?.length)}</div></div>
      <div><div className="text-gray-500">{t('city.info.buildings')}</div><div>{formatNumber(checks.building_count ?? plan.buildings?.length)}</div></div>
      <div><div className="text-gray-500">{t('city.info.parcels')}</div><div>{formatNumber(checks.parcel_count ?? plan.parcels?.length)}</div></div>
      <div><div className="text-gray-500">{t('city.info.streets')}</div><div>{formatNumber(checks.street_count ?? plan.streets?.lines?.length)}</div></div>
      <div><div className="text-gray-500">{t('city.info.bridges')}</div><div>{formatNumber(checks.bridge_count ?? plan.bridges?.length)}</div></div>
      <div><div className="text-gray-500">{t('city.info.lakes')}</div><div>{formatNumber(checks.lake_polygon_count ?? plan.hydrology?.lakes?.polygons?.length)}</div></div>
      <div className="col-span-2 flex flex-wrap items-center gap-2 sm:col-span-4">
        <span className={passed ? 'text-emerald-300' : 'text-red-300'}>
          {passed ? t('city.info.checksPassed') : t('city.info.checksFailed')}
        </span>
        <span className="font-mono text-[10px] text-gray-500">{plan.content_sha256?.slice(0, 12)}</span>
      </div>
    </div>
  )
}

export default function CityViewerPage() {
  const { t } = useTranslation('map')
  const route = useParams<{ worldName?: string; settlementKey?: string }>()
  const [search] = useSearchParams()
  const navigate = useNavigate()
  const world = route.worldName ?? search.get('world') ?? ''
  const branch = search.get('branch') || null
  const selectedKey = route.settlementKey || search.get('city') || ''
  const catalog = useQuery({
    queryKey: ['cities', world, branch ?? ''],
    queryFn: () => api.getCities(world, branch),
    enabled: Boolean(world),
    retry: false,
    staleTime: 60_000,
  })
  const entries = catalog.data?.cities ?? []
  const selectedEntry = useMemo(
    () => entries.find(entry => entry.settlement_key === selectedKey) ?? null,
    [entries, selectedKey],
  )
  const planQuery = useQuery({
    queryKey: ['cityPlan', world, selectedKey, branch ?? ''],
    queryFn: () => api.getCityPlan(world, selectedKey, branch),
    enabled: Boolean(world && selectedKey),
    retry: false,
    staleTime: 60_000,
  })
  const plan = planQuery.data ?? null
  const [view, setView] = useState<'2d' | '3d'>('2d')
  const [layers, setLayers] = useState<CityLayerVisibility>(DEFAULT_CITY_LAYERS)
  const [resetToken, setResetToken] = useState(0)

  useEffect(() => {
    setResetToken(value => value + 1)
  }, [plan?.content_sha256, view])

  const selectCity = (entry: CityCatalogEntry) => {
    const next = new URLSearchParams(search)
    next.set('city', entry.settlement_key)
    if (entry.planet) next.set('planet', entry.planet)
    navigate(`/worlds/${encodeURIComponent(world)}/city/${encodeURIComponent(entry.settlement_key)}?${next.toString()}`)
  }

  const toggle = (key: keyof CityLayerVisibility) => {
    setLayers(previous => ({ ...previous, [key]: !previous[key] }))
  }

  if (!world) {
    return <div className="p-6 text-sm text-gray-300">{t('city.invalid')}</div>
  }

  const title = plan
    ? cityDisplayName(plan.settlement, tier => t(`settlement.tierLabel.${tier}`))
    : selectedEntry
      ? cityDisplayName(selectedEntry.settlement, tier => t(`settlement.tierLabel.${tier}`))
      : t('city.title')

  return (
    <div className="flex h-[calc(100vh-var(--atlas-context-height,0px))] min-h-[520px] flex-col bg-space-bg text-gray-100" data-testid="city-viewer-page">
      <header className="flex flex-wrap items-center gap-3 border-b border-space-border px-4 py-2">
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-base font-semibold text-neon-cyan">{title}</h1>
          <p className="truncate text-[11px] text-gray-500">
            {plan ? `${plan.settlement.id} · ${plan.recipe.style ?? 'style'} · seed ${plan.recipe.seed ?? '?'}` : t('city.subtitle')}
          </p>
        </div>
        {entries.length > 1 && (
          <select
            aria-label={t('city.cityList')}
            value={selectedKey}
            onChange={(event) => {
              const entry = entries.find(item => item.settlement_key === event.target.value)
              if (entry) selectCity(entry)
            }}
            className="max-w-[9rem] rounded border border-space-border bg-space-bg px-2 py-1 text-xs text-gray-200 md:hidden"
          >
            {entries.map(entry => (
              <option key={entry.settlement_key} value={entry.settlement_key}>
                {cityDisplayName(entry.settlement, tier => t(`settlement.tierLabel.${tier}`))}
              </option>
            ))}
          </select>
        )}
        <div className="flex items-center gap-1 rounded border border-space-border p-0.5 text-xs">
          {(['2d', '3d'] as const).map(mode => (
            <button
              key={mode}
              type="button"
              onClick={() => setView(mode)}
              className={`rounded px-2 py-1 ${view === mode ? 'bg-neon-cyan/20 text-neon-cyan' : 'text-gray-400 hover:text-gray-200'}`}
            >
              {mode === '2d' ? t('city.view2d') : t('city.view3d')}
            </button>
          ))}
        </div>
        {plan && (
          <>
            <button type="button" onClick={() => setResetToken(value => value + 1)} className="rounded border border-space-border px-2 py-1 text-xs text-gray-300 hover:border-neon-cyan">
              {t('city.resetView')}
            </button>
            <ExplorerLinks world={world} plan={plan} branch={branch} />
          </>
        )}
      </header>

      <div className="flex min-h-0 flex-1">
        <aside className="hidden w-56 shrink-0 space-y-3 overflow-y-auto border-r border-space-border p-3 md:block">
          <div>
            <div className="mb-1 text-xs font-semibold text-gray-400">{t('city.layers')}</div>
            {([
              ['surroundings', 'surroundings'],
              ['landUse', 'landUse'],
              ['buildings', 'buildings'],
              ['roads', 'roads'],
              ['water', 'water'],
              ['blockOutlines', 'blockOutlines'],
            ] as Array<[keyof CityLayerVisibility, string]>).map(([key, label]) => (
              <label key={key} className="flex cursor-pointer items-center gap-2 py-0.5 text-xs text-gray-300">
                <input type="checkbox" checked={layers[key]} onChange={() => toggle(key)} />
                {t(`city.layer.${label}`)}
              </label>
            ))}
          </div>
          {entries.length > 0 && (
            <div>
              <div className="mb-1 text-xs font-semibold text-gray-400">{t('city.cityList')}</div>
              <div className="space-y-1">
                {entries.map(entry => (
                  <button
                    key={entry.settlement_key}
                    type="button"
                    onClick={() => selectCity(entry)}
                    className={`w-full rounded px-2 py-1 text-left text-xs ${entry.settlement_key === selectedKey ? 'bg-neon-cyan/15 text-neon-cyan' : 'text-gray-300 hover:bg-space-surface'}`}
                  >
                    {cityDisplayName(entry.settlement, tier => t(`settlement.tierLabel.${tier}`))}
                    <span className="ml-1 text-[10px] text-gray-500">{entry.counts?.buildings ?? 0}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
          {plan && <CityStats plan={plan} />}
        </aside>

        <main className="relative min-w-0 flex-1">
          {catalog.isError && (
            <div className="p-6 text-sm text-red-300">{t('city.catalogError')}</div>
          )}
          {catalog.isSuccess && !selectedKey && (
            <div className="space-y-3 p-6" data-testid="city-catalog">
              <h2 className="text-sm font-semibold">{t('city.chooseCity')}</h2>
              {entries.length === 0 ? (
                <p className="text-sm text-gray-400">{t('city.missingHint')}</p>
              ) : (
                <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  {entries.map(entry => (
                    <button
                      key={entry.settlement_key}
                      type="button"
                      onClick={() => selectCity(entry)}
                      className="rounded border border-space-border p-3 text-left hover:border-neon-cyan"
                    >
                      <div className="text-sm text-neon-cyan">{cityDisplayName(entry.settlement, tier => t(`settlement.tierLabel.${tier}`))}</div>
                      <div className="mt-1 text-xs text-gray-400">
                        {formatNumber(entry.population)} · {formatNumber(entry.area_km2, 2)} km² · {entry.counts?.buildings ?? 0} {t('city.info.buildings')}
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          {selectedKey && planQuery.isLoading && (
            <div className="p-6 text-sm text-gray-300" role="status">{t('city.loading')}</div>
          )}
          {selectedKey && planQuery.isSuccess && !plan && (
            <div className="space-y-2 p-6" data-testid="city-missing">
              <h2 className="text-sm font-semibold">{t('city.missingTitle')}</h2>
              <p className="max-w-2xl text-sm text-gray-400">{t('city.missingHint')}</p>
            </div>
          )}
          {plan && view === '2d' && (
            <CityPlan2D plan={plan} layers={layers} resetToken={resetToken} className="h-full w-full" />
          )}
          {plan && view === '3d' && (
            <CityPlan3D plan={plan} className="h-full w-full" />
          )}
        </main>
      </div>
    </div>
  )
}
