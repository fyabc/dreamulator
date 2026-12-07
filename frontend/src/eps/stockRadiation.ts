import type { LiquidCloudProfile } from './cloudShortwave'
import { radiativePaths } from './radiativePaths'
import type { ShortwaveForcing } from './shortwaveColumn'
import { solveStockLongwaveColumn, type StockLongwaveColumn } from './stockLongwave'
import { solveStockShortwaveColumn } from './stockShortwave'

export interface StockRadiationColumn {
  readonly thermalColumn: StockLongwaveColumn
  readonly carbonDioxideMassFraction: number
  readonly forcing: ShortwaveForcing
  readonly shortwaveCloud?: LiquidCloudProfile
}

export type StockRadiationFluxes = ReturnType<typeof solveStockRadiationColumn>
export type StockRadiationBatch = (columns: readonly StockRadiationColumn[]) => Promise<readonly StockRadiationFluxes[]>

/** Evaluate the stock shortwave budget from the shared atmospheric column. */
export function solveStockColumnShortwave({ thermalColumn, carbonDioxideMassFraction, forcing, shortwaveCloud }: StockRadiationColumn) {
  return solveStockShortwaveColumn(radiativePaths({ ...thermalColumn, carbonDioxideMassFraction }), forcing, shortwaveCloud)
}

/** Evaluate both stock radiation bands on their CPU reference paths. */
export function solveStockRadiationColumn(column: StockRadiationColumn) {
  return { longwave: solveStockLongwaveColumn(column.thermalColumn), shortwave: solveStockColumnShortwave(column) }
}
