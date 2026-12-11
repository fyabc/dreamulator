/**
 * RefinementBudget — what a run will compute. Both backends fill the same
 * rows from their own plan, so a row means the same thing wherever the run
 * goes: the selection, the coarse grid the model reads, the map that is
 * delivered, and where the source data comes from.
 */

import { useTranslation } from 'react-i18next'

export interface RefinementBudget {
  windowKm: number
  /** Cells on one side of the model's coarse input grid; null when no model runs. */
  modelSize: number | null
  /** Pixels on one side of the region map the local backend delivers; the browser backend has none. */
  mapSize?: number
  outputSize: number
  /** Representative scale of the source data; null when the backend does not know it. */
  nativeKm: number | null
  /** Ground distance between two rows of the picture being refined; only the browser backend knows it. */
  sourceRowKm: number | null
  /** Number of tiles per inference stage; only the browser backend tiles its work. */
  tiles?: { coarse: number; base: number; decoder: number }
}

type Row = 'window' | 'sourceGrid' | 'nativeScale' | 'inputGrid' | 'mapGrid' | 'outputGrid' | 'outputSpacing' |
  'coarseTiles' | 'baseTiles' | 'decoderTiles'

export default function RefinementBudgetView({ budget, pending }: { budget: RefinementBudget | null; pending: boolean }) {
  const { t, i18n } = useTranslation('map', { keyPrefix: 'packs.compute.budget' })
  const number = new Intl.NumberFormat(i18n.resolvedLanguage, { maximumSignificantDigits: 3 })
  const km = (value: number) => t('kilometres', { km: number.format(value) })
  // The pixel spacing of the picture is only worth its own row when it differs
  // from the source scale, i.e. when an enlarged raster is refined.
  const enlarged = budget && budget.sourceRowKm !== null && budget.nativeKm !== null &&
    number.format(budget.sourceRowKm) !== number.format(budget.nativeKm)
  const rows: [Row, string | null][] = [
    ['window', budget ? km(budget.windowKm) : null],
    ['nativeScale', budget?.nativeKm != null ? km(budget.nativeKm) : null],
    ['sourceGrid', budget?.sourceRowKm != null && (budget.nativeKm === null || enlarged) ? km(budget.sourceRowKm) : null],
    ['inputGrid', budget?.modelSize ? t('inputValue', { size: budget.modelSize, km: number.format(budget.windowKm / budget.modelSize) }) : null],
    ['mapGrid', budget?.mapSize ? t('outputValue', { size: budget.mapSize }) : null],
    ['outputGrid', budget ? t('outputValue', { size: budget.outputSize }) : null],
    ['outputSpacing', budget ? t('metres', { metres: number.format(budget.windowKm * 1000 / budget.outputSize) }) : null],
    ['coarseTiles', budget?.tiles ? t('tileCount', { count: budget.tiles.coarse }) : null],
    ['baseTiles', budget?.tiles ? t('tileCount', { count: budget.tiles.base }) : null],
    ['decoderTiles', budget?.tiles ? t('tileCount', { count: budget.tiles.decoder }) : null],
  ]
  return <div className="rounded border border-space-border bg-space-surface p-2">
    <p className="font-medium text-gray-200">{t('title')}</p>
    {!budget && <p className="mt-1">{pending ? t('pending') : t('unavailable')}</p>}
    {budget && <dl className="mt-1 space-y-0.5">
      {rows.map(([key, value]) => value !== null && <div key={key} className="flex items-baseline justify-between gap-2">
        <dt title={t(`hint.${key}`)}>{t(key)}</dt>
        <dd className="whitespace-nowrap text-right tabular-nums text-gray-200">{value}</dd>
      </div>)}
    </dl>}
  </div>
}
