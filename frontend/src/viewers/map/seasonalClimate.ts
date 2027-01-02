import type { MonthlyClimateData } from '../../api/monthlyClimate'

export const seasonalClimateLayers = ['temperatureRange', 'driestMonthPrecipitation'] as const
export type SeasonalClimateLayer = (typeof seasonalClimateLayers)[number]
export const seasonalLayerByGroup = {
  temperature: 'temperatureRange',
  precipitation: 'driestMonthPrecipitation',
} as const
export type SeasonalClimateGroup = keyof typeof seasonalLayerByGroup
export const climateMonths = 12
export const referenceMonthDays = 365.25 / climateMonths

/** Recognize summaries that always cover the whole orbit. */
export function isSeasonalClimateLayer(layer: string | null | undefined): layer is SeasonalClimateLayer {
  return layer === 'temperatureRange' || layer === 'driestMonthPrecipitation'
}

/** Resolve a variable to the temperature or precipitation radio row it belongs to. */
export function seasonalClimateGroup(layer: string | null): SeasonalClimateGroup | null {
  if (layer === 'temperature' || layer === 'temperatureRange') return 'temperature'
  if (layer === 'precipitation' || layer === 'driestMonthPrecipitation') return 'precipitation'
  return null
}

/** Calculate a range or a minimum from a complete set of monthly means. */
export function seasonalValueAt(layer: SeasonalClimateLayer, cell: number, valueAt: (cell: number, month: number) => number) {
  let low = Infinity, high = -Infinity
  for (let month = 0; month < climateMonths; month++) {
    const value = valueAt(cell, month)
    if (!Number.isFinite(value)) return NaN
    low = Math.min(low, value)
    high = Math.max(high, value)
  }
  return layer === 'temperatureRange' ? high - low : Math.max(0, low)
}

/** Read a saved year's values in cell order, converting rain totals to daily rates. */
export function formalSeasonalSource(layer: SeasonalClimateLayer, data: MonthlyClimateData | null) {
  const temperature = layer === 'temperatureRange'
  const field = temperature ? data?.tMonthly : data?.pMonthly
  if (!data || !Number.isSafeInteger(data.numCells) || data.numCells <= 0 || data.months !== climateMonths
    || !field || field.length !== data.numCells * climateMonths) return null
  const days = temperature ? 1 : (data.binDays ?? referenceMonthDays)
  if (!Number.isFinite(days) || days <= 0) return null
  const valueAt = (cell: number, month: number) => field[cell * climateMonths + month] / days
  return { cells: data.numCells, valueAt: (cell: number) => seasonalValueAt(layer, cell, valueAt) }
}
