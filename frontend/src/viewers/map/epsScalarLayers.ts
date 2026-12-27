import { epsTemperatureField, type EpsKoppenYear, type EpsLiveFrame, type EpsMeanFrame, type EpsTemperatureKind } from '../../playground/epsLiveClimate'
import { scalarScale, windSpeedScale, type ScalarScale } from './scalarLayers'
import { epsLayerDiagnostics, isEpsMapDiagnostic, type EpsMapDiagnostic } from '../../eps/mapDiagnostics'
import { PRECIP_SCALE, TEMPERATURE_SCALE } from './utils/colorScales'
import { climateMonths, seasonalValueAt, type SeasonalClimateLayer } from './seasonalClimate'

export type EpsPeriod = 'current' | 'monthly' | 'annual'
export type EpsHydrologyLayer = 'precipitation' | 'slp'
export type EpsMapField = EpsTemperatureKind | EpsHydrologyLayer | 'windSpeed' | EpsMapDiagnostic

/** Presentation order is independent of the packed diagnostics in EPS checkpoints. */
export const epsLayerFields = {
  temperature: ['air2m', 'surface', 'lowest', 'layerTemperature'],
  precipitation: ['precipitation', 'convectivePrecipitation', 'largeScalePrecipitation', 'evaporation', 'runoff'],
  windSpeed: ['windSpeed', 'layerWind', 'jet'],
  epsClouds: ['cloudCover', 'layerCloud'],
  slp: ['surfacePressure', 'slp'],
  epsMoisture: ['waterVapor', 'relativeHumidity', 'layerHumidity', 'soilWater'],
  epsIce: ['seaIce', 'seaIceThickness', 'snowWater', 'snowfall', 'snowmelt'],
  epsRadiation: ['albedo', 'solarZenithCosine', 'outgoingLongwave', 'toaNet', 'toaSolar', 'toaThermal'],
  epsSurfaceEnergy: ['surfaceNet', 'surfaceSolar', 'surfaceThermal', 'sensibleHeat', 'latentHeat'],
} as const satisfies Record<string, readonly EpsMapField[]>

export type EpsScalarLayer = keyof typeof epsLayerFields
export const epsOnlyLayers = ['epsClouds', 'epsMoisture', 'epsIce', 'epsRadiation', 'epsSurfaceEnergy'] as const
export type EpsOnlyLayer = (typeof epsOnlyLayers)[number]

export function isEpsScalarLayer(layer: string | null): layer is EpsScalarLayer {
  return layer != null && Object.prototype.hasOwnProperty.call(epsLayerFields, layer)
}

export function isEpsHydrologyLayer(layer: string | null): layer is EpsHydrologyLayer {
  return layer === 'precipitation' || layer === 'slp'
}

export function isEpsTemperatureField(field: EpsMapField | null): field is EpsTemperatureKind {
  return field === 'air2m' || field === 'surface' || field === 'lowest'
}

/** Use all twelve monthly climatologies from one EPS run, with its actual month lengths. */
export function epsSeasonalSource(layer: SeasonalClimateLayer,
  monthlyMeans: Readonly<Partial<Record<number, { frame: EpsMeanFrame }>>>, year: EpsKoppenYear | null) {
  if (year?.months.length !== climateMonths) return null
  const temperature = layer === 'temperatureRange'
  const fields: Float32Array[] = []
  const days: number[] = []
  const runId = monthlyMeans[1]?.frame.runId
  for (const [index, month] of year.months.entries()) {
    const frame = monthlyMeans[index + 1]?.frame
    const duration = temperature ? 1 : month.durationDays
    if (!frame || frame.month !== index + 1 || frame.runId !== runId || !Number.isFinite(duration) || duration <= 0) return null
    const field = temperature ? epsTemperatureField(frame, 'air2m') : frame.surfaceClimate?.precipitationMm
    if (!field?.length || (index && field.length !== fields[0].length)) return null
    fields.push(field)
    days.push(duration)
  }
  const rateAt = (index: number, month: number) => fields[month][index] / days[month]
  return { cells: fields[0].length, valueAt: (cell: number) => seasonalValueAt(layer, cell, rateAt) }
}

export function hasEpsMapField(frame: EpsLiveFrame | EpsMeanFrame | undefined, field: EpsMapField | null) {
  if (!frame || !field) return false
  if (isEpsMapDiagnostic(field)) return Boolean(frame.diagnostics)
  if (isEpsHydrologyLayer(field)) return Boolean(epsHydrologyValues(frame, field))
  if (field === 'windSpeed') return frame.kind === 'instantaneous' || Boolean(frame.windSpeedMs)
  return Boolean(epsTemperatureField(frame, field))
}

/** Name the selected quantity consistently in the dropdown, legend and chart. */
export function epsMapFieldLabel(field: EpsMapField, short = false): string {
  if (short && epsLayerDiagnostics.some(layer => layer === field)) {
    return `playground:epsPreview.diagnostics.shortFields.${field}`
  }
  if (isEpsMapDiagnostic(field)) return `playground:epsPreview.diagnostics.fields.${field}`
  if (isEpsTemperatureField(field)) return `playground:epsPreview.world.${short ? 'temperatureFieldsShort' : 'temperatureFields'}.${field}`
  if (field === 'slp') return 'map:inspector.slpAbsolute'
  return field === 'windSpeed' && short ? 'playground:epsPreview.diagnostics.lowestWind' : `help:layer.${field}.label`
}

/** Return only the requested snapshot's field. Live rainfall is a rate. */
export function epsHydrologyValues(frame: EpsLiveFrame | EpsMeanFrame | undefined, layer: EpsHydrologyLayer) {
  if (frame?.kind === 'instantaneous') return layer === 'precipitation' ? frame.precipitationMmPerDay : frame.seaLevelPressureHpa
  return layer === 'precipitation' ? frame?.surfaceClimate?.precipitationMm : frame?.surfaceClimate?.seaLevelPressureHpa
}

/** Match the formal palettes, with a live rain rate and pressure centred on the planet's reference. */
export function epsScalarScale(layer: 'temperature' | 'windSpeed' | EpsHydrologyLayer, period: EpsPeriod, seaLevelPressurePa?: number): ScalarScale {
  const scale = scalarScale(layer, period === 'monthly')
  if (layer === 'precipitation' && period === 'current') return { ...scale, max: 20, unit: 'mm/day' }
  if (layer !== 'slp' || seaLevelPressurePa == null) return scale
  const factor = seaLevelPressurePa / 101_325
  return { ...scale, min: scale.min * factor, max: scale.max * factor }
}

export function epsMapFieldScale(field: EpsMapField, period: EpsPeriod, seaLevelPressurePa?: number) {
  return isEpsMapDiagnostic(field) ? epsDiagnosticScale(field, seaLevelPressurePa)
    : epsScalarScale(isEpsTemperatureField(field) ? 'temperature' : field, period, seaLevelPressurePa)
}

/** Fixed diagnostic ranges keep colours comparable across EPS display periods. */
export function epsDiagnosticScale(field: EpsMapDiagnostic, referencePressurePa = 101_325): ScalarScale {
  const sequential = (max: number, unit: string): ScalarScale => ({ min: 0, max, unit, stops: windSpeedScale.stops })
  const diverging = (min: number, max: number, unit: string): ScalarScale => ({ min, max, unit, stops: TEMPERATURE_SCALE })
  const rate = (max: number): ScalarScale => ({ min: 0, max, unit: 'mm/day', stops: PRECIP_SCALE, log: true })
  switch (field) {
    case 'surfacePressure': return { ...sequential(referencePressurePa * 0.0104, 'hPa'), min: referencePressurePa * 0.005 }
    case 'layerTemperature': return diverging(-90, 45, '°C')
    case 'layerWind': case 'jet': return sequential(60, 'm/s')
    case 'layerHumidity': return sequential(30, 'g/kg')
    case 'waterVapor': return sequential(60, 'kg/m²')
    case 'soilWater': return sequential(500, 'kg/m²')
    case 'seaIceThickness': return sequential(3, 'm')
    case 'snowWater': return sequential(100, 'mm')
    case 'cloudCover': case 'layerCloud': case 'relativeHumidity': case 'seaIce': case 'albedo':
      return sequential(100, '%')
    case 'solarZenithCosine': return sequential(1, '')
    case 'convectivePrecipitation': case 'largeScalePrecipitation': case 'snowfall': return rate(20)
    case 'runoff': case 'snowmelt': return rate(15)
    case 'evaporation': return diverging(-10, 10, 'mm/day')
    case 'toaSolar': return sequential(1400, 'W/m²')
    case 'surfaceSolar': return sequential(1000, 'W/m²')
    case 'outgoingLongwave': return sequential(400, 'W/m²')
    case 'toaThermal': return diverging(-400, 0, 'W/m²')
    case 'toaNet': case 'surfaceNet': return diverging(-400, 400, 'W/m²')
    case 'surfaceThermal': case 'sensibleHeat': return diverging(-250, 250, 'W/m²')
    case 'latentHeat': return diverging(-500, 500, 'W/m²')
  }
}
