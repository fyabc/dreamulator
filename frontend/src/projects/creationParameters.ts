import { gasIds } from '../atmosphere/mixture'
import { carbonId, creationParameters, inParameterRange, type ParameterSpec } from '../api/parameterRegistry'
import { temperatureBounds } from '../playground/temperatureDraft'

export type ParameterDraft = Record<string, string>
export type ParameterDefaults = Record<string, number>
export const tilt = 'planet.axial_tilt_deg'
export const rotation = 'planet.rotation_period_days'
export const water = 'planet.water_coverage'
export const heightmapDefaults = { [rotation]: __EARTHLIKE_PLANET__.rotation_period_days, [tilt]: __EARTHLIKE_PLANET__.axial_tilt_deg }

export function creationFields(defaults: ParameterDefaults, imported: boolean, budget?: number | null) {
  const fields = creationParameters.filter(item => Object.prototype.hasOwnProperty.call(defaults, item.id)
    || (!imported && item.id === carbonId && budget != null))
  if (!imported) return fields.filter(item => item.id !== carbonId || budget != null).map(item =>
    item.id === carbonId ? { ...item, range: { minimum: 0, maximum: budget ?? 0 } } : item)
  return fields.map(item => ({ ...item,
    range: item.id === rotation ? temperatureBounds.rotationDays : temperatureBounds.tiltDeg }))
}

export function availableCarbon(fields: ParameterSpec[], defaults: ParameterDefaults, draft: ParameterDraft) {
  const max = fields.find(field => field.id === carbonId)?.range?.maximum
  if (max == null) return 1
  return Number((max + fields.reduce((delta, { id }) => gasIds.has(id) && id !== carbonId
    ? delta + defaults[id] - fieldValue(id, defaults, draft) : delta, 0)).toFixed(14))
}

export function fieldValue(id: string, defaults: ParameterDefaults, draft: ParameterDraft) {
  const raw = draft[id]
  if (raw === undefined) return defaults[id]
  return raw.trim() === '' ? NaN : Number(raw) / (id === carbonId ? 1e6 : 1)
}

/** Only send changes. Hidden fields and template precision stay intact. */
export function creationChanges(fields: ParameterSpec[], defaults: ParameterDefaults, draft: ParameterDraft) {
  const changes: ParameterDefaults = {}
  for (const spec of fields) {
    if (spec.id === carbonId && defaults[carbonId] === undefined && draft[carbonId] === undefined) continue
    const value = fieldValue(spec.id, defaults, draft)
    if (!inParameterRange(value, spec.id === carbonId ? { minimum: 0, maximum: availableCarbon(fields, defaults, draft) } : spec.range)) return null
    if (value !== defaults[spec.id]) changes[spec.id] = value
  }
  return changes
}
