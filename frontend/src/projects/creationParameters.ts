import { creationParameters, inParameterRange, type ParameterSpec } from '../api/parameterRegistry'
import { EARTH_PARAMS, temperatureBounds } from '../playground/temperatureDraft'

export type ParameterDraft = Record<string, string>
export type ParameterDefaults = Record<string, number>
export const tilt = 'planet.axial_tilt_deg'
export const rotation = 'planet.rotation_period_days'
export const water = 'planet.water_coverage'
export const heightmapDefaults = { [rotation]: EARTH_PARAMS.rotationDays, [tilt]: EARTH_PARAMS.tiltDeg }

export function creationFields(defaults: ParameterDefaults, imported: boolean) {
  const fields = creationParameters.filter(item => Object.prototype.hasOwnProperty.call(defaults, item.id))
  if (!imported) return fields
  return fields.map(item => ({ ...item,
    range: item.id === rotation ? temperatureBounds.rotationDays : temperatureBounds.tiltDeg }))
}

export function fieldValue(id: string, defaults: ParameterDefaults, draft: ParameterDraft) {
  const raw = draft[id] ?? String(defaults[id])
  return raw.trim() === '' ? NaN : Number(raw)
}

/** Only send changes. Hidden fields and template precision stay intact. */
export function creationChanges(fields: ParameterSpec[], defaults: ParameterDefaults, draft: ParameterDraft) {
  const changes: ParameterDefaults = {}
  for (const spec of fields) {
    const value = fieldValue(spec.id, defaults, draft)
    if (!inParameterRange(value, spec.range)) return null
    if (value !== defaults[spec.id]) changes[spec.id] = value
  }
  return changes
}
