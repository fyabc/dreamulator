/**
 * RefinementRepoPanel — the global refinement repository inspector: conditioning
 * state, per-tier tile counts and the tile inventory of every chart, with a jump
 * that recentres the regional map on a tile. Tile management (delete, adopt) will
 * grow from this same entry point.
 */

import { useMemo } from 'react'
import { Link } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { api } from '../../api/client'
import { isStaticMode } from '../../api/mode'
import AtlasIcon from '../../components/AtlasIcon'
import type { NativeManifest } from '../../td-core/nativeSurface'
import { nativeCharts } from './nativeRefinementWindow'
import { browserTileCharts, deleteBrowserRefinementTile, type BrowserRepositoryTile } from './browserRefinementTiles'

/** Samples per side when estimating how much of the selection the tiles cover. */
const COVERAGE_SAMPLES = 48

interface Props {
  world: string
  planet: string
  branch: string | null
  climateResult?: string
  buildRevision?: string
  lat: number
  lon: number
  spanKm: number
  spanKmY?: number
  tier: string
  browserTiles: BrowserRepositoryTile[]
  nativeManifest?: NativeManifest
  onTierChange: (tier: string) => void
  /** Recentre the view on a tile; omitted hides the jump buttons. */
  onJump?: (lat: number, lon: number, spanKm: number) => void
  /** Jump straight to the tile centre on the ground (explorer host). */
  onJumpGround?: (lat: number, lon: number) => void
  /** Override the jump tooltip when the host is not the region map. */
  jumpHint?: string
  /** Host flavour: the region map shows conditioning state and tile delete; the
   *  explorer is a read/jump-only inspector without conditioning. */
  mode?: 'region' | 'explore'
  regionLink?: string
  onClose?: () => void
  /** Browser-side conditioning preparation; omitted falls back to the server endpoint. */
  onPrepare?: () => Promise<unknown>
  /** Which inventory the inspector shows: refinement tiles or conditioning blocks. */
  tab: 'tiles' | 'conditioning'
  onTabChange: (tab: 'tiles' | 'conditioning') => void
}

export default function RefinementRepoPanel({
  world,
  planet,
  branch,
  climateResult,
  buildRevision,
  lat,
  lon,
  spanKm,
  spanKmY,
  tier,
  browserTiles,
  nativeManifest,
  onTierChange,
  onJump,
  onJumpGround,
  jumpHint,
  mode = 'region',
  regionLink,
  onClose,
  onPrepare,
  tab,
  onTabChange,
}: Props) {
  const { t } = useTranslation('map', { keyPrefix: 'packs.repo' })
  const explore = mode === 'explore'
  const queryClient = useQueryClient()
  const spanY = spanKmY ?? spanKm
  const { data: repository, isError, refetch } = useQuery({
    queryKey: ['refinementRepoStatus', world, planet, branch, tier, lat, lon, spanKm, spanY, climateResult, buildRevision],
    queryFn: () => api.getRefinementRepoStatus(world, planet, tier, 'default', branch,
      { centerLat: lat, centerLon: lon, extentKmX: spanKm, extentKmY: spanY }, climateResult),
    retry: false,
  })
  const data = useMemo(() => {
    if (!repository) return undefined
    const local = [...browserTileCharts(browserTiles, tier), ...nativeCharts(nativeManifest, tier)]
    const localCharts = isStaticMode() ? [] : repository.charts
    return { ...repository, charts: [...localCharts, ...local],
      total_tiles: (isStaticMode() ? 0 : repository.total_tiles) + local.reduce((total, chart) => total + chart.tiles_count, 0) }
  }, [repository, browserTiles, nativeManifest, tier])
  const invalidateRepo = () => {
    void queryClient.invalidateQueries({ queryKey: ['refinementRepoStatus', world, planet, branch] })
    void queryClient.invalidateQueries({ queryKey: ['refinementRepoWindow', world, planet, branch] })
    void queryClient.invalidateQueries({ queryKey: ['refinementConditioningWindow', world, planet, branch] })
    void queryClient.invalidateQueries({ queryKey: ['browser-projects'] })
    void queryClient.invalidateQueries({ queryKey: ['browser-refinement-tiles'] })
  }
  const prepareMutation = useMutation({
    mutationFn: () => (onPrepare ? onPrepare() : api.prepareRefinementConditioning(world, planet, branch)),
    onSuccess: invalidateRepo,
  })
  const deleteMutation = useMutation({
    mutationFn: async (tile: { chartId: string; row: number; col: number; browserLayerId?: string }) => {
      if (tile.browserLayerId) await deleteBrowserRefinementTile(tile.browserLayerId)
      else await api.deleteRefinementTile(world, planet, tile.chartId, tile.row, tile.col, tier, branch, climateResult)
    },
    onSuccess: invalidateRepo,
  })
  const deleteConditioningMutation = useMutation({
    mutationFn: (target: string) => api.deleteRefinementConditioning(world, planet, target, branch, climateResult),
    onSuccess: invalidateRepo,
  })
  const deleteTilesMutation = useMutation({
    mutationFn: (target: string) => api.deleteRefinementTierTiles(world, planet, target, branch, climateResult),
    onSuccess: invalidateRepo,
  })
  const prepareWindowMutation = useMutation({
    mutationFn: (target: string) => (onPrepare
      ? onPrepare()
      : api.prepareRefinementConditioning(world, planet, branch, target, 'window', { lat, lon, spanKm, spanKmY: spanY })),
    onSuccess: invalidateRepo,
  })
  const prepareGlobalMutation = useMutation({
    mutationFn: (target: string) => api.prepareRefinementConditioning(world, planet, branch, target, 'global'),
    onSuccess: invalidateRepo,
  })
  const deleteBlockMutation = useMutation({
    mutationFn: (block: { tier: string; chartId: string; row: number; col: number }) =>
      api.deleteRefinementConditioningBlock(world, planet, block.tier, block.chartId, block.row, block.col, branch, climateResult),
    onSuccess: invalidateRepo,
  })

  // The truth tier is the source field, not a refinement product: the repository
  // inspector only lists tiers that refinement writes.
  const refinementTiers = useMemo(() => (data?.tiers ?? []).filter((item) => item.tier_id !== 'truth'), [data])
  // Approximate covered share of the selection: sample its lat/lon rectangle and
  // count samples inside any persisted tile box.
  const coverage = useMemo(() => {
    const boxes = (data?.charts ?? []).flatMap((chart) => chart.tile_boxes.filter(box => !box.stale))
    if (boxes.length === 0) return 0
    const halfLat = spanY / 2 / 111.32
    const halfLon = spanKm / 2 / (111.32 * Math.max(0.2, Math.cos((lat * Math.PI) / 180)))
    let hit = 0
    for (let i = 0; i < COVERAGE_SAMPLES; i++) {
      const sampleLat = lat - halfLat + ((i + 0.5) * 2 * halfLat) / COVERAGE_SAMPLES
      for (let j = 0; j < COVERAGE_SAMPLES; j++) {
        const sampleLon = lon - halfLon + ((j + 0.5) * 2 * halfLon) / COVERAGE_SAMPLES
        if (boxes.some((b) => sampleLat >= b.lat_min && sampleLat <= b.lat_max && sampleLon >= b.lon_min && sampleLon <= b.lon_max)) hit++
      }
    }
    return hit / (COVERAGE_SAMPLES * COVERAGE_SAMPLES)
  }, [data, lat, lon, spanKm, spanY])

  if (!data) return isError ? (
    <div role="alert" data-tutorial-anchor="repoFailed" className="space-y-2 pb-3 text-sm text-amber-200">
      <p>{t('loadFailed')}</p>
      <button type="button" className="atlas-tool-button" onClick={() => void refetch()}>{t('retryLoad')}</button>
    </div>
  ) : <p role="status" data-tutorial-anchor="repoLoading" className="pb-3 text-sm text-space-muted">{t('loadingTiles')}</p>

  const coverageLabel = coverage >= 0.995
    ? t('selectionCovered')
    : coverage > 0
      ? t('selectionPartial', { percent: Math.round(coverage * 100) })
      : t('selectionUncovered')
  const staleReasonText = (reason?: string | null) => {
    if (reason === 'unreadable') return t('tileStaleUnreadable')
    if (reason === 'fingerprint_missing') return t('tileStaleFingerprintMissing')
    if (reason === 'inputs_unavailable') return t('tileStaleInputsUnavailable')
    return t('tileStaleConditioning')
  }
  const tileCharts = explore ? data.charts.filter(chart => chart.tiles_count > 0) : data.charts
  const staleTotal = data.stale_tiles ?? 0
  const requestedConditioning = (data.conditioning ?? []).find(item => item.tier_id === tier)
  const conditionStale = requestedConditioning?.stale ?? false

  return (
    <div className="space-y-2 text-xs text-gray-300">
      {!explore && <div data-tutorial-anchor="repoPanel" className="flex items-center justify-between gap-2">
        <span className="atlas-parameter-heading font-medium text-gray-100">{t('title')}</span>
        <span className="flex items-center gap-2">
          <span
            className={data.conditioning_ready ? 'text-emerald-400' : 'text-amber-400'}
            title={requestedConditioning?.stale_reason ?? undefined}
          >
            {t(data.conditioning_ready ? 'conditioningReady' : conditionStale ? 'conditioningStale' : 'conditioningMissing')}
          </span>
          {onClose && (
            <button type="button" onClick={onClose} aria-label={t('close')} title={t('close')}
              className="rounded p-0.5 text-gray-400 hover:text-neon-cyan">
              <AtlasIcon name="close" className="size-3.5" />
            </button>
          )}
        </span>
      </div>}

      {!explore && !data.conditioning_ready && (
        <button
          type="button"
          disabled={prepareMutation.isPending}
          title={onPrepare ? t('prepareHintBrowser') : t('prepareHintGlobal')}
          onClick={() => prepareMutation.mutate()}
          className="atlas-tool-button atlas-lab-button w-full justify-center"
        >
          {prepareMutation.isPending ? t('preparingConditioning')
            : t(onPrepare ? 'prepareWindowConditioning' : 'prepareConditioning')}
        </button>
      )}
      {!explore && prepareMutation.isError && <p role="alert" className="text-red-300">{t('prepareFailed')}</p>}

      <div className="flex flex-wrap gap-1" role="group" aria-label={t('tierLabel')}>
        {!explore && (
          <button
            type="button"
            onClick={() => onTabChange('conditioning')}
            className={`rounded border px-2 py-0.5 text-[11px] transition-colors ${
              tab === 'conditioning'
                ? 'border-neon-cyan bg-neon-cyan/15 text-neon-cyan'
                : 'border-space-border text-gray-400 hover:border-gray-500 hover:text-gray-200'
            }`}
            title={t('conditioningSectionHint')}
          >
            {t('conditioningTab')}
          </button>
        )}
        {refinementTiers.map((item) => {
          const active = tab === 'tiles' && item.tier_id === tier
          return (
            <button
              key={item.tier_id}
              aria-pressed={active}
              type="button"
              onClick={() => { onTabChange('tiles'); onTierChange(item.tier_id) }}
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

      <div className="repo-coverage flex items-center justify-between gap-2 text-[11px] text-gray-400">
        <span>{t('tilesTotal', { count: data.total_tiles })}</span>
        {staleTotal > 0 && (
          <span className="text-amber-300" title={t('tileStaleHint')}>
            {t('staleTiles', { count: staleTotal })}
          </span>
        )}
        <span className={coverage > 0 ? 'text-neon-cyan' : 'text-gray-500'}>
          {coverageLabel}
        </span>
      </div>

      {explore && <>
        {data.total_tiles === 0 && <p className="repo-empty">{t('emptyTier')}</p>}
        {regionLink && <Link to={regionLink} className="atlas-tool-button w-full">
          <AtlasIcon name="layers" className="size-4" />{t('openRegion')}
        </Link>}
      </>}

      {!explore && tab === 'conditioning' && (data.conditioning ?? []).length > 0 && (
        <div className="space-y-1 border-t border-space-border pt-2">
          <p className="atlas-parameter-heading text-[11px] font-medium text-gray-100" title={t('conditioningSectionHint')}>
            {t('conditioningTitle')}
          </p>
          {(data.conditioning ?? []).map((entry) => (
            <div key={entry.tier_id} className="flex items-center gap-1.5 text-[11px]">
              <span className="shrink-0">{t(`tier.${entry.tier_id}`, { defaultValue: entry.tier_id })}</span>
              <span className={entry.prepared ? (entry.stale ? 'text-amber-300' : 'text-emerald-400') : 'text-gray-500'}>
                {t(entry.prepared ? (entry.stale ? 'conditioningStale' : 'conditioningReady') : 'conditioningMissing')}
              </span>
              {entry.built_at && <span className="truncate text-gray-500">{entry.built_at.slice(0, 10)}</span>}
              <span className="ml-auto flex shrink-0 items-center gap-1">
                <button type="button"
                  disabled={prepareWindowMutation.isPending}
                  title={onPrepare ? t('prepareHintBrowser') : t('prepareWindowHint')}
                  onClick={() => prepareWindowMutation.mutate(entry.tier_id)}
                  className="rounded border border-space-border px-1.5 py-0.5 text-[10px] text-gray-300 hover:border-neon-cyan/50 hover:text-neon-cyan disabled:opacity-50">
                  {t('prepareWindow')}
                </button>
                <button type="button"
                  disabled={Boolean(onPrepare) || prepareGlobalMutation.isPending}
                  title={onPrepare ? t('prepareGlobalStaticHint') : t('prepareHintGlobal')}
                  onClick={() => prepareGlobalMutation.mutate(entry.tier_id)}
                  className="rounded border border-space-border px-1.5 py-0.5 text-[10px] text-gray-300 hover:border-neon-cyan/50 hover:text-neon-cyan disabled:opacity-50">
                  {t('prepareGlobal')}
                </button>
                {entry.prepared && (
                  <button type="button"
                    disabled={deleteConditioningMutation.isPending}
                    title={t('deleteConditioningHint')} aria-label={t('deleteConditioning')}
                    onClick={() => {
                      if (window.confirm(t('deleteConditioningConfirm', { tier: entry.tier_id }))) {
                        deleteConditioningMutation.mutate(entry.tier_id)
                      }
                    }}
                    className="rounded border border-space-border p-0.5 text-gray-400 hover:border-red-400/60 hover:text-red-300 disabled:opacity-50">
                    <AtlasIcon name="close" className="size-3" />
                  </button>
                )}
              </span>
            </div>
          ))}
          {(data.conditioning ?? []).map((entry) => (
            <div key={`blocks-${entry.tier_id}`} className="space-y-1">
              {(entry.charts ?? []).map((chart) => (
                <details key={chart.chart_id} className="group/cblock rounded border border-space-border/70">
                  <summary title={t(`chartHelp.${chart.chart_id}`, { defaultValue: '' })}
                    className="flex min-h-6 cursor-pointer list-none items-center gap-1.5 px-1.5 text-[11px] text-gray-300 hover:text-neon-cyan">
                    <AtlasIcon name="chevronDown" className="size-3 shrink-0 -rotate-90 group-open/cblock:rotate-0" />
                    <span>{t(`tier.${entry.tier_id}`, { defaultValue: entry.tier_id })} · {t(`chart.${chart.chart_id}`, { defaultValue: chart.chart_id })}</span>
                    {(chart.stale_tiles ?? 0) > 0 && (
                      <span className="text-amber-300">{t('chartStaleCount', { count: chart.stale_tiles ?? 0 })}</span>
                    )}
                    <span className="ml-auto tabular-nums text-neon-cyan">{chart.tiles_count}</span>
                  </summary>
                  <ul className="max-h-40 space-y-0.5 overflow-y-auto border-t border-space-border/60 p-1">
                    {chart.tile_boxes.map((box) => {
                      const centerLat = (box.lat_min + box.lat_max) / 2
                      const centerLon = (box.lon_min + box.lon_max) / 2
                      const blockSpan = Math.max(
                        (box.lat_max - box.lat_min) * 111,
                        (box.lon_max - box.lon_min) * 111 * Math.cos((centerLat * Math.PI) / 180),
                      )
                      const staleReason = box.stale ? staleReasonText(box.stale_reason) : null
                      return (
                        <li key={`${box.tile_row}-${box.tile_col}`} data-tile-stale={box.stale ? 'true' : undefined}
                          className="flex items-center gap-1.5 rounded px-1 py-0.5 font-mono text-[10px] text-gray-400 hover:bg-space-surface">
                          <span className="shrink-0 text-gray-500">r{box.tile_row}c{box.tile_col}</span>
                          <span className="min-w-0 truncate tabular-nums">
                            {box.lat_min.toFixed(1)}…{box.lat_max.toFixed(1)}°, {box.lon_min.toFixed(1)}…{box.lon_max.toFixed(1)}°
                          </span>
                          {box.stale && (
                            <span className="rounded bg-amber-500/15 px-1 text-[10px] text-amber-300" title={staleReason ?? undefined}>
                              {t('tileStale')}
                            </span>
                          )}
                          <span className="ml-auto flex shrink-0 items-center gap-1">
                            {onJump && (
                              <button type="button" disabled={Boolean(box.stale)}
                                onClick={() => onJump(centerLat, centerLon, Math.max(20, Math.round(blockSpan)))}
                                title={box.stale ? staleReason ?? t('tileStale') : jumpHint ?? t('jumpHint')} aria-label={t('jump')}
                                className="rounded border border-space-border px-1.5 py-0.5 font-sans text-[10px] text-gray-300 hover:border-neon-cyan/50 hover:text-neon-cyan disabled:cursor-not-allowed disabled:opacity-40">
                                {t('jump')}
                              </button>
                            )}
                            <button type="button"
                              disabled={deleteBlockMutation.isPending}
                              title={t('deleteBlockHint')} aria-label={t('deleteBlock')}
                              onClick={() => {
                                if (window.confirm(t('deleteBlockConfirm', { tier: entry.tier_id, chart: chart.chart_id, row: box.tile_row, col: box.tile_col }))) {
                                  deleteBlockMutation.mutate({ tier: entry.tier_id, chartId: chart.chart_id, row: box.tile_row, col: box.tile_col })
                                }
                              }}
                              className="rounded border border-space-border p-0.5 text-gray-400 hover:border-red-400/60 hover:text-red-300 disabled:opacity-50">
                              <AtlasIcon name="close" className="size-3" />
                            </button>
                          </span>
                        </li>
                      )
                    })}
                  </ul>
                </details>
              ))}
            </div>
          ))}
        </div>
      )}

      {tab === 'tiles' && staleTotal > 0 && !explore && (
        <div className="flex items-center justify-between gap-2 rounded border border-amber-400/40 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-200">
          <span className="min-w-0 truncate" title={t('tileStaleHint')}>
            {t('staleTiles', { count: staleTotal })}
          </span>
          <button
            type="button"
            disabled={deleteTilesMutation.isPending}
            title={t('deleteTierTilesHint')}
            onClick={() => {
              if (window.confirm(t('deleteTierTilesConfirm', { tier }))) {
                deleteTilesMutation.mutate(tier)
              }
            }}
            className="shrink-0 rounded border border-amber-400/50 px-1.5 py-0.5 text-[10px] text-amber-200 hover:bg-amber-500/20 disabled:opacity-50"
          >
            {t('deleteTierTiles')}
          </button>
        </div>
      )}

      {tab === 'tiles' && tileCharts.length > 0 && (
        <div className="space-y-1">
          {tileCharts.map((chart) => (
            <details key={`${chart.kind}/${chart.chart_id}`} className="group/chart rounded border border-space-border/70">
              <summary title={t(`chartHelp.${chart.chart_id}`, { defaultValue: '' })}
                className="flex min-h-6 cursor-pointer list-none items-center gap-1.5 px-1.5 text-[11px] text-gray-300 hover:text-neon-cyan">
                <AtlasIcon name="chevronDown" className="size-3 shrink-0 -rotate-90 group-open/chart:rotate-0" />
                <span>{t(`chart.${chart.chart_id}`, { defaultValue: chart.chart_id })}</span>
                <span className="text-gray-500">{t(`chartKind.${chart.kind}`, { defaultValue: chart.kind })}</span>
                {(chart.stale_tiles ?? 0) > 0 && (
                  <span className="ml-auto text-amber-300">{t('chartStaleCount', { count: chart.stale_tiles ?? 0 })}</span>
                )}
                <span className={`${(chart.stale_tiles ?? 0) > 0 ? '' : 'ml-auto'} tabular-nums ${chart.tiles_count > 0 ? 'text-neon-cyan' : 'text-gray-500'}`}>
                  {chart.tiles_count}
                </span>
              </summary>
              {chart.tile_boxes.length > 0 && (
                <ul className="max-h-48 space-y-0.5 overflow-y-auto border-t border-space-border/60 p-1">
                  {chart.tile_boxes.map((box) => {
                    const centerLat = (box.lat_min + box.lat_max) / 2
                    const centerLon = (box.lon_min + box.lon_max) / 2
                    const spanKm = Math.max(
                      (box.lat_max - box.lat_min) * 111,
                      (box.lon_max - box.lon_min) * 111 * Math.cos((centerLat * Math.PI) / 180),
                    )
                    const staleReason = box.stale ? staleReasonText(box.stale_reason) : null
                    return (
                      <li key={`${box.tile_row}-${box.tile_col}`} data-tile-stale={box.stale ? 'true' : undefined}
                        className="flex items-center gap-1.5 rounded px-1 py-0.5 font-mono text-[10px] text-gray-400 hover:bg-space-surface">
                        <span className="shrink-0 text-gray-500">r{box.tile_row}c{box.tile_col}</span>
                        <span className="min-w-0 truncate tabular-nums">
                          {box.lat_min.toFixed(1)}…{box.lat_max.toFixed(1)}°, {box.lon_min.toFixed(1)}…{box.lon_max.toFixed(1)}°
                        </span>
                        {box.stale && (
                          <span className="rounded bg-amber-500/15 px-1 text-[10px] text-amber-300" title={staleReason ?? undefined}>
                            {t('tileStale')}
                          </span>
                        )}
                        <span className="ml-auto flex shrink-0 items-center gap-1">
                          {onJump && (
                            <button type="button" disabled={Boolean(box.stale)}
                              onClick={() => onJump(centerLat, centerLon, Math.max(20, Math.round(spanKm)))}
                              title={box.stale ? staleReason ?? t('tileStale') : jumpHint ?? t('jumpHint')} aria-label={t('jump')}
                              className="rounded border border-space-border px-1.5 py-0.5 font-sans text-[10px] text-gray-300 hover:border-neon-cyan/50 hover:text-neon-cyan disabled:cursor-not-allowed disabled:opacity-40">
                              {t('jump')}
                            </button>
                          )}
                          {onJumpGround && (
                            <button type="button" disabled={Boolean(box.stale)}
                              onClick={() => onJumpGround(centerLat, centerLon)}
                              title={box.stale ? staleReason ?? t('tileStale') : t('jumpGroundHint')} aria-label={t('jumpGround')}
                              className="rounded border border-space-border px-1.5 py-0.5 font-sans text-[10px] text-gray-300 hover:border-neon-cyan/50 hover:text-neon-cyan disabled:cursor-not-allowed disabled:opacity-40">
                              {t('jumpGround')}
                            </button>
                          )}
                          {!explore && chart.kind !== 'native' && (
                            <button type="button"
                              disabled={deleteMutation.isPending}
                              onClick={() => {
                                const browserLayerId = chart.kind === 'browser' ? browserTiles.find(tile => tile.tier === tier &&
                                  tile.chartId === chart.chart_id && tile.row === box.tile_row && tile.col === box.tile_col)?.id : undefined
                                if (chart.kind === 'browser' && !browserLayerId) return
                                if (window.confirm(t('deleteConfirm', { chart: chart.chart_id, row: box.tile_row, col: box.tile_col }))) {
                                  deleteMutation.mutate({ chartId: chart.chart_id, row: box.tile_row, col: box.tile_col,
                                    browserLayerId })
                                }
                              }}
                              title={t('deleteHint')} aria-label={t('delete')}
                              className="rounded border border-space-border p-0.5 text-gray-400 hover:border-red-400/60 hover:text-red-300 disabled:opacity-50">
                              <AtlasIcon name="close" className="size-3" />
                            </button>
                          )}
                        </span>
                      </li>
                    )
                  })}
                </ul>
              )}
            </details>
          ))}
        </div>
      )}
    </div>
  )
}
