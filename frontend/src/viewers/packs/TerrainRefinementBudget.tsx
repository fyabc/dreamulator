/**
 * RefinementBudget — what a run will compute. Both backends fill the same
 * rows from their own plan, so a row means the same thing wherever the run
 * goes: the selection, the coarse grid the model reads, the map that is
 * delivered, and where the source data comes from.
 */

import { useTranslation } from 'react-i18next'
import { estimateBrowserSeconds, estimateRefinementSeconds, estimateRepositorySeconds, formatEstimateDuration,
  type EstimateBackend, type repositoryBudget } from './terrainEstimate'

export interface RefinementBudget {
  windowKm: number
  /** North-south extent; omitted (or equal to windowKm) for a square selection. */
  windowKmY?: number
  /** Cells on the east-west side of the model's coarse input grid; null when no model runs. */
  modelSize: number | null
  /** Cells on the north-south side; defaults to modelSize for a square. */
  modelSizeY?: number | null
  outputSize: number
  /** Output rows; defaults to outputSize for a square. */
  outputSizeY?: number
  /** Representative scale of the source data; null when the backend does not know it. */
  nativeKm: number | null
  /** Number of tiles per inference stage, shared by both backends. */
  tiles?: { coarse: number; base: number; decoder: number }
  /** Set when the run computes whole repository tiles rather than a window pass. */
  repo?: ReturnType<typeof repositoryBudget>
  tier?: '90m' | '30m'
  coverageTiles?: number
  modelCoarseKm?: number
}

type Row = 'window' | 'nativeScale' | 'inputGrid' | 'outputGrid' | 'outputSpacing' |
  'coarseTiles' | 'baseTiles' | 'decoderTiles' | 'coverageTiles' | 'cachedTiles' | 'missingTiles'

export default function RefinementBudgetView({ budget, pending, backend, deviceName }: {
  budget: RefinementBudget | null
  pending: boolean
  backend: EstimateBackend
  deviceName?: string | null
}) {
  const { t, i18n } = useTranslation('map', { keyPrefix: 'packs.compute.budget' })
  const number = new Intl.NumberFormat(i18n.resolvedLanguage, { maximumSignificantDigits: 3 })
  const km = (value: number) => t('kilometres', { km: number.format(value) })
  const windowY = budget?.windowKmY ?? budget?.windowKm
  const rectWindow = budget && windowY !== undefined && windowY !== budget.windowKm
  // One row set for both backends so the local and static budgets read alike.
  const rows: [Row, string | null][] = [
    ['window', budget ? (rectWindow ? t('windowRect', { x: number.format(budget.windowKm), y: number.format(windowY!) }) : km(budget.windowKm)) : null],
    ['nativeScale', budget?.nativeKm != null ? km(budget.nativeKm) : null],
    ['inputGrid', budget?.modelSize ? t('inputValue', { sizeX: budget.modelSize, sizeY: budget.modelSizeY ?? budget.modelSize, km: number.format(budget.modelCoarseKm ?? budget.windowKm / budget.modelSize) }) : null],
    ['outputGrid', budget ? t('outputValue', { sizeX: budget.outputSize, sizeY: budget.outputSizeY ?? budget.outputSize }) : null],
    ['outputSpacing', budget ? t('metres', { metres: number.format(budget.windowKm * 1000 / budget.outputSize) }) : null],
    ['coverageTiles', budget?.coverageTiles !== undefined ? t('tileCount', { count: budget.coverageTiles }) : null],
    ['cachedTiles', budget?.repo?.cached != null ? t('tileCount', { count: budget.repo.cached }) : null],
    ['missingTiles', budget?.repo?.missing != null ? t('tileCount', { count: budget.repo.missing }) : null],
    ['coarseTiles', budget?.tiles ? t('tileCount', { count: budget.tiles.coarse }) : null],
    ['baseTiles', budget?.tiles ? t('tileCount', { count: budget.tiles.base }) : null],
    ['decoderTiles', budget?.tiles ? t('tileCount', { count: budget.tiles.decoder }) : null],
  ]
  const estimate = budget
    ? backend === 'webgpu'
      ? budget.tier === '90m' ? estimateBrowserSeconds(budget.tiles, deviceName) : null
      : budget.repo
      ? estimateRepositorySeconds(budget.repo.missing, deviceName)
      : estimateRefinementSeconds(budget.windowKm, backend, deviceName, budget.windowKmY)
    : null
  return <div className="rounded border border-space-border bg-space-surface p-2">
    <p className="font-medium text-gray-200">{t('title')}</p>
    {!budget && <p className="mt-1">{pending ? t('pending') : t('unavailable')}</p>}
    {budget && <dl className="mt-1 space-y-0.5">
      {rows.map(([key, value]) => value !== null && <div key={key} className="flex items-baseline justify-between gap-2">
        <dt title={t(`hint.${key}`)}>{t(key)}</dt>
        <dd className="whitespace-nowrap text-right tabular-nums text-gray-200">{value}</dd>
      </div>)}
      {(estimate || backend === 'webgpu') && <div className="flex items-baseline justify-between gap-2 border-t border-space-border/60 pt-0.5">
        <dt title={t('hint.estimate')}>{t('estimate')}</dt>
        <dd className="text-right tabular-nums text-gray-200">
          {estimate ? t('estimateValue', {
            time: formatEstimateDuration(estimate.seconds, i18n.resolvedLanguage ?? 'en'),
            band: Math.round(estimate.band * 100),
          }) : t('estimateUnmeasured')}
        </dd>
      </div>}
      {backend === 'webgpu' && <p className="mt-1 text-gray-300">{t('browserEstimateHint')}</p>}
      {budget.repo?.missing === null && <p className="mt-1 text-gray-300">{t('cacheUnknown')}</p>}
      {backend === 'webgpu' && budget.coverageTiles !== undefined && <p className="mt-1 text-gray-300">{t('coverageEstimateHint')}</p>}
    </dl>}
  </div>
}
