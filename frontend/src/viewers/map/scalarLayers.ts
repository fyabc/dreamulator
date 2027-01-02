import type { MonthlyClimateData } from '../../api/monthlyClimate'
import { earthReference } from './earthReference.ts'
import type { VoronoiCell } from './types'
import {
  AGRICULTURE_SCALE, HABITABILITY_SCALE, NPP_SCALE, PRECIP_SCALE, PRECIP_TOTAL_LIMIT_MM,
  PRECIP_WINDOW_LIMIT_MM, TEMPERATURE_LIMIT_C, TEMPERATURE_SCALE, sequentialColor, type ColorStop,
} from './utils/colorScales.ts'

type ScalarDefinition = {
  annual?: keyof VoronoiCell
  monthly?: 'tMonthly' | 'pMonthly' | 'pressureMonthly' | 'slpMonthly' | 'windEastMonthly'
  landOnly?: boolean
  maskPressure?: boolean
}

export const scalarFields = {
  temperature: { annual: 'temperature_C', monthly: 'tMonthly' },
  temperatureRange: {},
  precipitation: { annual: 'precipitation_mm', monthly: 'pMonthly' },
  driestMonthPrecipitation: {},
  windSpeed: { monthly: 'windEastMonthly' },
  pressure: { annual: 'pressure_anomaly_annual_hpa', monthly: 'pressureMonthly', maskPressure: true },
  slp: { annual: 'slp_annual_hpa', monthly: 'slpMonthly', maskPressure: true },
  npp: { annual: 'npp_gc_m2_yr', landOnly: true },
  habitable: { annual: 'habitability_score', landOnly: true },
  agriculture: { annual: 'agriculture_score', landOnly: true },
  temperatureError: { annual: 'temperature_C', landOnly: true },
  precipitationError: { annual: 'precipitation_mm', landOnly: true },
  pressureError: { monthly: 'pressureMonthly', maskPressure: true },
} as const satisfies Record<string, ScalarDefinition>

export type ScalarLayer = keyof typeof scalarFields
export type MonthlyScalarLayer = { [Layer in ScalarLayer]: 'monthly' extends keyof typeof scalarFields[Layer] ? Layer : never }[ScalarLayer]
export type ScalarScale = { min: number; max: number; unit: string; stops: ColorStop[]; log?: boolean }

export const windSpeedScale: ScalarScale = { min: 0, max: 20, unit: 'm/s', stops: [
  { value: 0, color: [19, 33, 57] },
  { value: 0.25, color: [35, 85, 124] },
  { value: 0.5, color: [44, 148, 149] },
  { value: 0.75, color: [151, 197, 145] },
  { value: 1, color: [255, 232, 151] },
] }

export function isScalarLayer(layer: string | null): layer is ScalarLayer {
  return layer != null && Object.prototype.hasOwnProperty.call(scalarFields, layer)
}

export function isOceanCell(cell: Pick<VoronoiCell, 'water_class' | 'elevation'>, seaLevelM: number) {
  return cell.water_class != null ? cell.water_class === 'ocean' : cell.elevation < seaLevelM
}

export function isLandOnlyScalar(layer: ScalarLayer) {
  return Boolean((scalarFields[layer] as ScalarDefinition).landOnly)
}

type MonthlyWindVectors = { east: Float32Array; north: Float32Array; length: number }
type ScalarMonthValues = Float32Array | MonthlyWindVectors

/** Only accept paired wind data from the same grid and sampling window. */
export function monthlyWindVectors(data: MonthlyClimateData | null): MonthlyWindVectors | undefined {
  const length = data ? data.numCells * data.months : 0
  const east = data?.windEastMonthly
  const north = data?.windNorthMonthly
  if (length > 0 && east?.length === length && north?.length === length) return { east, north, length }
}

const directions = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW']

export function windDirection(east: number, north: number) {
  return directions[Math.round((Math.atan2(east, north) * 180 / Math.PI + 360) % 360 / 45) % 8]
}

/** Magnitude of the wind vector for the selected period's stored components. */
export function windMagnitude(east: number | null | undefined, north: number | null | undefined) {
  return east != null && north != null && Number.isFinite(east) && Number.isFinite(north) ? Math.hypot(east, north) : NaN
}

export function scalarMonthValues(layer: ScalarLayer, data: MonthlyClimateData | null): ScalarMonthValues | undefined {
  if (layer === 'windSpeed') return monthlyWindVectors(data)
  const field = (scalarFields[layer] as ScalarDefinition).monthly
  return field && data ? data[field] : undefined
}

export function scalarValue(layer: ScalarLayer, cell: VoronoiCell, seaLevelM: number,
  monthValues?: ScalarMonthValues, offset = 0, month = 0) {
  if (layer === 'windSpeed') return monthValues && !(monthValues instanceof Float32Array)
    ? windMagnitude(monthValues.east[offset], monthValues.north[offset])
    : windMagnitude(cell.wind_east_m_s, cell.wind_north_m_s)
  const { annual, landOnly, maskPressure }: ScalarDefinition = scalarFields[layer]
  if ((landOnly && isOceanCell(cell, seaLevelM)) || (maskPressure && cell.slp_reduction_unreliable)) return NaN
  const value = monthValues instanceof Float32Array ? monthValues[offset] : annual ? cell[annual] : undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) return NaN
  if (layer === 'temperatureError') return value - earthReference().observedTempAt(cell.lat, cell.lon)
  if (layer === 'precipitationError') return value - earthReference().observedPrecipAt(cell.lat, cell.lon)
  if (layer === 'pressureError') {
    const observed = earthReference().observedSlpAnomAt(cell.lat, cell.lon, (month + 2) % 12)
    return observed < -50 ? NaN : value - observed
  }
  return value
}

export function scalarScale(layer: ScalarLayer, monthly: boolean, cells: readonly VoronoiCell[] = [], seaLevelM = 0): ScalarScale {
  const diverging = (min: number, max: number, unit: string) => ({ min, max, unit, stops: TEMPERATURE_SCALE })
  switch (layer) {
    case 'temperature': return diverging(-TEMPERATURE_LIMIT_C, TEMPERATURE_LIMIT_C, '°C')
    case 'temperatureRange': return { min: 0, max: 60, unit: '°C', stops: windSpeedScale.stops }
    case 'driestMonthPrecipitation': return { min: 0, max: 12, unit: 'mm/day', stops: PRECIP_SCALE, log: true }
    case 'windSpeed': return windSpeedScale
    case 'precipitation': return { min: 0, max: monthly ? PRECIP_WINDOW_LIMIT_MM : PRECIP_TOTAL_LIMIT_MM, unit: 'mm', stops: PRECIP_SCALE, log: true }
    case 'pressure': return monthly ? diverging(-20, 20, 'hPa') : diverging(-5, 5, 'hPa')
    case 'slp': return diverging(973.25, 1053.25, 'hPa')
    case 'temperatureError': return diverging(-20, 20, '°C')
    case 'precipitationError': return diverging(-2000, 2000, 'mm')
    case 'pressureError': return diverging(-20, 20, 'hPa')
    case 'habitable': return { min: 0, max: 100, unit: '', stops: HABITABILITY_SCALE }
    case 'agriculture': return { min: 0, max: 100, unit: '', stops: AGRICULTURE_SCALE }
    case 'npp': {
      const max = cells.reduce((highest, cell) => {
        const value = scalarValue('npp', cell, seaLevelM)
        return value > highest ? value : highest
      }, 0)
      return { min: 0, max: max || 1425, unit: 'gC/m²/yr', stops: NPP_SCALE }
    }
  }
}

export function scalarColor(scale: ScalarScale, value: number) {
  const fraction = scale.log ? Math.log1p(Math.max(0, value)) / Math.log1p(scale.max) : (value - scale.min) / (scale.max - scale.min)
  return sequentialColor(fraction, scale.stops)
}
