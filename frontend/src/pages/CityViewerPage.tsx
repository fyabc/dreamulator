/** City plan 2D/3D viewer (city-plan-v1), reachable through ?city=<key> or the path form. */

import { lazy, Suspense, useRef, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { api } from '../api/client'
import { useCityCatalog } from '../api/useCityCatalog'
import { CityPlanCards } from '../components/world/WorldCityEntry'
import { worldMapPath, worldOverviewPath } from '../projects/worldRoutes'
import { isStaticMode } from '../api/mode'
import AtlasIcon from '../components/AtlasIcon'
import WebGLView from '../components/WebGLView'
import { cityDisplayName, type CityCatalogEntry, type CityPlan } from '../api/city'
import { useBand } from '../viewers/packs/useRegionLod'
import CityPlan2D from '../viewers/city/CityPlan2D'
import CityPlan3D from '../viewers/city/CityPlan3D'
import { DEFAULT_CITY_LAYERS, type CityLayerVisibility } from '../viewers/city/cityMapRenderer'

const MinecraftPanel = lazy(() => import('../viewers/packs/MinecraftPanel'))

function CityExport({ world, planet, branch, cityKey }: {
  world:string; planet:string; branch:string|null; cityKey:string
}) {
  const { t } = useTranslation('map')
  const dialog = useRef<HTMLDialogElement>(null)
  const [open,setOpen] = useState(false)
  return <>
    <button type="button" onClick={() => { setOpen(true); dialog.current?.showModal() }}
      aria-haspopup="dialog" className="city-action" data-testid="city-minecraft"
      aria-label={t('minecraft.tab')} title={t('minecraft.tab')}>
      <AtlasIcon name="download" className="size-[18px]" />
      <span className="city-wide">Minecraft</span>
    </button>
    <dialog ref={dialog} aria-labelledby="mc-title" onClose={() => setOpen(false)}
      className="m-auto max-h-[92dvh] w-[min(31rem,94vw)] overflow-y-auto rounded-xl border border-space-border bg-space-panel p-4 text-sm text-gray-200 shadow-xl backdrop:bg-black/60">
      <div className="flex items-center justify-between gap-2">
        <h2 id="mc-title" className="text-lg font-semibold text-white">{t('minecraft.tab')}</h2>
        <button className="atlas-tool-button size-9" onClick={() => dialog.current?.close()} aria-label={t('mapExport.close')}>×</button>
      </div>
      {open && <Suspense fallback={<p>{t('mapExport.loading')}</p>}>
        <MinecraftPanel cityKey={cityKey} origin={{world,planet,branch,source:isStaticMode()?'static':'api',
          elevation_source:'city',water_mode:'strict'}}/>
      </Suspense>}
    </dialog>
  </>
}

function formatNumber(value: number | null | undefined, digits = 0): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return value.toLocaleString(undefined, { maximumFractionDigits: digits, minimumFractionDigits: digits })
}

function ExplorerLinks({ world, plan, branch, cityKey }: {
  world: string; plan: CityPlan; branch: string | null; cityKey: string
}) {
  const { t } = useTranslation('map')
  const planet = plan.planet || 'satellite_demo'
  const base = new URLSearchParams()
  if (branch) base.set('branch', branch)
  base.set('city', cityKey)
  base.set('tier', plan.tile?.tier_id === '30m' ? '30m' : '90m')
  const ground = new URLSearchParams(base)
  ground.set('walk', '1')
  const encode = (params: URLSearchParams) => `/worlds/${encodeURIComponent(world)}/explore/${encodeURIComponent(planet)}?${params.toString()}`
  return (
    <div className="flex flex-wrap gap-2">
      <Link to={encode(base)} className="city-action">
        {t('city.openExplorer')}
      </Link>
      <Link to={encode(ground)} className="city-action">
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
    <div className="grid grid-cols-2 gap-3 border-t border-space-border pt-4 text-sm tabular-nums [&_.stat-label]:text-xs [&_.stat-label]:text-space-muted" data-testid="city-stats">
      <div><div className="stat-label">{t('city.info.population')}</div><div>{formatNumber(recipe.population)}</div></div>
      <div><div className="stat-label">{t('city.info.area')}</div><div>{formatNumber(recipe.area_km2, 2)} km²</div></div>
      {plan.hydrology?.source === 'joint-window' && (
        <div className="col-span-2 text-space-muted">{plan.tile.tier_id} · {t(
          plan.hydrology.water_mode === 'simple' ? 'joint.simple' : 'desk.verified',
        )}</div>
      )}
      <div><div className="stat-label">{t('city.info.blocks')}</div><div>{formatNumber(checks.block_count ?? plan.blocks?.length)}</div></div>
      <div><div className="stat-label">{t('city.info.buildings')}</div><div>{formatNumber(checks.building_count ?? plan.buildings?.length)}</div></div>
      <div><div className="stat-label">{t('city.info.parcels')}</div><div>{formatNumber(checks.parcel_count ?? plan.parcels?.length)}</div></div>
      <div><div className="stat-label">{t('city.info.streets')}</div><div>{formatNumber(checks.street_count ?? plan.streets?.lines?.length)}</div></div>
      <div><div className="stat-label">{t('city.info.bridges')}</div><div>{formatNumber(checks.bridge_count ?? plan.bridges?.length)}</div></div>
      <div><div className="stat-label">{t('city.info.lakes')}</div><div>{formatNumber(checks.lake_polygon_count ?? plan.hydrology?.lakes?.polygons?.length)}</div></div>
      <div className="col-span-2 flex flex-wrap items-center gap-2 text-xs">
        <span className={passed ? 'text-emerald-300' : 'text-red-300'}>
          {passed ? t('city.info.checksPassed') : t('city.info.checksFailed')}
        </span>
        <span className="font-mono text-xs text-space-muted">{plan.content_sha256?.slice(0, 12)}</span>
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
  const catalog = useCityCatalog(world, branch)
  const entries = catalog.data?.cities ?? []
  const listed = entries.some(entry => entry.settlement_key === selectedKey)
  const planQuery = useQuery({
    queryKey: ['cityPlan', world, selectedKey, branch ?? ''],
    queryFn: () => api.getCityPlan(world, selectedKey, branch),
    enabled: Boolean(world && selectedKey && listed),
    networkMode: 'always',
    retry: false,
    staleTime: 60_000,
  })
  const plan = listed ? planQuery.data : null
  // Share the regional cache. Do not wait for the backdrop to open the city.
  const tile = plan?.tile
  const cut = tile?.view
  const entry = cut && tile.window && tile.pair && tile.parent && tile.tier_id === '30m'
    ? { digest: tile.window, pair: tile.pair, tier: tile.tier_id, requested_tier: tile.tier_id,
        fallback: null, tiles: [], bytes: 0, view: { ...cut, span_km_y: cut.span_km } }
    : undefined
  const terrain = useBand({
    world, planet: plan?.planet ?? '', branch, entry, parent: tile?.parent, radius: cut?.radius_km ?? 0,
  }, !!entry, '90m').data
  const maps = useQuery({
    queryKey: ['mapPlanets', world, branch],
    queryFn: () => api.listMapPlanets(world, branch),
    enabled: Boolean(world && !catalog.isPending && !listed && !entries.length),
    retry: false,
    staleTime: 60_000,
  })
  const [view, setView] = useState<'2d' | '3d'>('2d')
  const [layers, setLayers] = useState<CityLayerVisibility>(DEFAULT_CITY_LAYERS)
  const [resetToken, setResetToken] = useState(0)

  const sheet = useRef<HTMLDialogElement>(null)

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

  const retryCatalog = () => { void catalog.refetch() }
  if (!plan) {
    const loading = catalog.isPending || (listed && planQuery.isFetching) || (!selectedKey && catalog.isFetching)
    const choices = entries.filter(entry => entry.settlement_key !== selectedKey)
    const failed = (listed && planQuery.isError) || catalog.isError
    const hint = failed ? 'city.retryHint' : listed ? 'city.listedHint'
      : choices.length ? 'city.otherHint' : isStaticMode() ? 'city.staticHint' : 'city.missingHint'
    const retry = () => {
      if (catalog.isError || listed) retryCatalog()
      if (listed) void planQuery.refetch()
    }
    const suffix = branch ? `?${new URLSearchParams({ branch })}` : ''
    const overview = worldOverviewPath(world) + suffix
    const mapSearch = new URLSearchParams(suffix)
    mapSearch.set('layer', 'settlements')
    if (selectedKey) mapSearch.set('settlement', selectedKey)
    const planets = maps.data ?? []
    const planet = planets.find(id => id === search.get('planet')) ?? planets[0]
    return (
      <div className="world-detail" data-testid="city-viewer-page">
        <div className="world-detail-content">
          <Link to={overview} className="atlas-text-action min-h-11 text-sm">
            <AtlasIcon name="back" className="size-4" />{t('city.backToWorld')}
          </Link>
          <h1 className="mb-6 mt-3 flex items-center gap-3 text-2xl font-semibold sm:text-3xl">
            <AtlasIcon name="city" className="size-7 text-neon-cyan" />{t('city.title')}
          </h1>
          {loading ? (
            <p role="status" className="text-sm text-space-muted">{t(selectedKey ? 'city.loading' : 'city.loadingCatalog')}</p>
          ) : (
            <div className="space-y-6" data-testid={selectedKey ? 'city-missing' : 'city-catalog'}>
              {(selectedKey || failed || !entries.length) && (
                <section className="overview-panel space-y-2 [overflow-wrap:anywhere]" role={failed ? 'alert' : 'status'}>
                  <h2 className="text-lg font-semibold">
                    {selectedKey ? t(failed ? 'city.planError' : 'city.missingTitle', { key: selectedKey })
                      : t(failed ? 'city.catalogError' : 'city.emptyTitle')}
                  </h2>
                  {selectedKey && catalog.isError && <p>{t('city.catalogError')}</p>}
                  <p className="max-w-2xl text-sm leading-relaxed text-space-muted">
                    {t(hint)}
                  </p>
                  {!entries.length && planet && (
                    <div className="pt-3">
                      <Link to={worldMapPath(world, planet) + '?' + mapSearch} className="atlas-primary min-h-11">
                        <AtlasIcon name="globe" className="size-4" />{t('city.openGlobe')}
                      </Link>
                    </div>
                  )}
                  {(failed || listed) && (
                    <button className="atlas-primary min-h-11" onClick={retry}>{t('common:action.retry')}</button>
                  )}
                </section>
              )}
              {choices.length > 0 && (
                <section>
                  <h2 className="mb-4 text-base font-semibold">{t('city.chooseCity')}</h2>
                  <CityPlanCards world={world} branch={branch} cities={choices} />
                </section>
              )}
            </div>
          )}
        </div>
      </div>
    )
  }

  const title = cityDisplayName(entries.find(entry => entry.settlement_key === selectedKey)?.settlement ?? plan.settlement, tier => t(`settlement.tierLabel.${tier}`))
  const details = view === '2d' ? t('city.planTools') : t('city.cityTools')
  const recipeLabel = t('city.recipe', {
    id: plan.settlement.id, style: plan.recipe.style ?? '—', seed: String(plan.recipe.seed ?? '—'),
  })
  const layersPanel = view === '2d' && (
    <fieldset>
      <legend className="mb-1 text-xs font-semibold text-space-muted">{t('city.layers')}</legend>
      <div className="city-layers">
        {(Object.keys(DEFAULT_CITY_LAYERS) as (keyof CityLayerVisibility)[]).map(key => (
          <label key={key} className="city-option flex cursor-pointer items-center gap-3 rounded-lg px-2 text-sm hover:bg-space-surface">
            <input type="checkbox" className="size-4 shrink-0 accent-neon-cyan" checked={layers[key]} onChange={() => toggle(key)} />
            {t(`city.layer.${key}`)}
          </label>
        ))}
      </div>
    </fieldset>
  )

  return (
    <div className="atlas-workbench city-workspace flex !min-h-0 flex-col bg-space-bg text-gray-100" data-testid="city-viewer-page">
      <header className="flex shrink-0 items-center gap-1.5 border-b border-space-border px-2 py-1.5">
        <div className="min-w-0 flex-1">
          <h1 className={`truncate text-base font-semibold text-neon-cyan ${entries.length > 1 ? 'city-wide' : ''}`}>{title}</h1>
          {entries.length > 1 && (
            <select
              aria-label={t('city.cityList')}
              title={title}
              value={selectedKey}
              onChange={event => {
                const entry = entries.find(item => item.settlement_key === event.target.value)
                if (entry) selectCity(entry)
              }}
              className="city-compact atlas-field w-full truncate px-1.5 text-sm font-medium"
            >
              {!entries.some(entry => entry.settlement_key === selectedKey) && <option value={selectedKey} disabled>{title}</option>}
              {entries.map(entry => (
                <option key={entry.settlement_key} value={entry.settlement_key}>
                  {entry.settlement.name?.trim() || entry.settlement_key}
                </option>
              ))}
            </select>
          )}
          <p className="city-wide truncate text-xs text-space-muted">
            {recipeLabel}
          </p>
        </div>
        <div className="atlas-segmented">
          {(['2d', '3d'] as const).map(mode => {
            const label = mode === '2d' ? t('city.view2d') : t('city.view3d')
            return (
              <button key={mode} type="button" onClick={() => setView(mode)} aria-label={label}
                title={label} aria-pressed={view === mode}
                className="atlas-segment min-w-11 justify-center hover:text-white aria-pressed:bg-space-active aria-pressed:font-semibold aria-pressed:text-neon-cyan">
                <span className="city-compact">{mode.toUpperCase()}</span>
                <span className="city-wide">{label}</span>
              </button>
            )
          })}
        </div>
        <button type="button" onClick={() => setResetToken(value => value + 1)}
          aria-label={t('city.resetView')} title={t('city.resetView')} className="city-action">
          <AtlasIcon name="frame" className="size-[18px]" />
          <span className="city-wide">{t('city.resetView')}</span>
        </button>
        <CityExport key={selectedKey} world={world} planet={plan.planet} branch={branch} cityKey={selectedKey}/>
        <div className="city-wide"><ExplorerLinks world={world} plan={plan} branch={branch} cityKey={selectedKey} /></div>
        <button type="button" onClick={() => sheet.current?.showModal()} aria-haspopup="dialog"
          className="city-compact city-action" aria-label={details} title={details}>
          <AtlasIcon name={view === '2d' ? 'layers' : 'more'} />
          <span className="city-tools-text">{t('city.tools')}</span>
        </button>
        <dialog ref={sheet} key={`details-${selectedKey}`} aria-labelledby="city-details-title"
          className="city-sheet m-auto mb-0 w-full max-w-md rounded-t-2xl border border-space-border bg-space-bg text-gray-100 backdrop:bg-black/45"
          onClick={event => { if (event.target === event.currentTarget) sheet.current?.close() }}>
          <div className="space-y-4 px-4 pb-5">
            <div className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b border-space-border bg-space-bg py-2">
              <div className="min-w-0">
                <h2 id="city-details-title" className="truncate font-semibold">{title}</h2>
                <p className="truncate text-xs text-space-muted">{recipeLabel}</p>
              </div>
              <button type="button" onClick={() => sheet.current?.close()} aria-label={t('common:action.close')} className="city-action">
                <AtlasIcon name="close" />
              </button>
            </div>
            {layersPanel}
            <ExplorerLinks world={world} plan={plan} branch={branch} cityKey={selectedKey} />
            {view === '2d' ? (
              <details>
                <summary className="min-h-11 cursor-pointer border-t border-space-border py-3 text-sm text-neon-cyan">
                  {t('city.statistics')}
                </summary>
                <CityStats plan={plan} />
              </details>
            ) : <CityStats plan={plan} />}
          </div>
        </dialog>
      </header>

      <div className="flex min-h-0 flex-1">
        <aside className="city-wide w-60 shrink-0 space-y-4 overflow-y-auto border-r border-space-border p-3">
          {layersPanel}
          {entries.length > 0 && (
            <div>
              <div className="mb-1 text-xs font-semibold text-gray-400">{t('city.cityList')}</div>
              <div className="space-y-1">
                {entries.map(entry => (
                  <button
                    key={entry.settlement_key}
                    type="button"
                    onClick={() => selectCity(entry)}
                    className={`city-option w-full rounded-lg px-2 text-left text-sm ${entry.settlement_key === selectedKey ? 'bg-neon-cyan/15 text-neon-cyan' : 'text-gray-300 hover:bg-space-surface'}`}
                  >
                    {cityDisplayName(entry.settlement, tier => t(`settlement.tierLabel.${tier}`))}
                    <span className="ml-1 text-xs text-space-muted">{entry.counts?.buildings ?? 0}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
          <CityStats plan={plan} />
        </aside>

        <div className="relative flex min-w-0 flex-1 flex-col">
          {catalog.isError && <div role="alert" className="flex flex-wrap items-center gap-3 px-4 text-sm">
            {t('city.catalogError')}
            <button className="atlas-text-action min-h-11" disabled={catalog.isFetching} onClick={retryCatalog}>
              {t('common:action.retry')}
            </button>
          </div>}
          <div className="relative min-h-0 flex-1">
            <WebGLView view="city">
              {view === '2d'
                ? <CityPlan2D plan={plan} terrain={terrain} layers={layers} resetToken={resetToken} className="h-full w-full" />
                : <CityPlan3D plan={plan} terrain={terrain} resetToken={resetToken} className="h-full w-full" />}
            </WebGLView>
          </div>
        </div>
      </div>
    </div>
  )
}
