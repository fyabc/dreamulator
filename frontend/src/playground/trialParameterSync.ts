import { surfaceKeys } from '../eps/surfaceSettings'
import type { ClimateTrialOptions, ClimateTrialForcing, ClimateTrialParameters } from '../api/climateTrials'
import { referenceCo2MoleFraction } from '../climate-core/orogenGreenhouse'
import { atmospherePa } from '../eps/mapForcing'
import { validTrialField, type TrialField, type TrialOverrides } from '../eps/mapTrialParameters'
import { inParameterRange } from '../api/parameterRegistry'
import type { PlanetEditorLink } from '../components/world/worldParameterWorkspace'

type TrialKey = keyof TrialOverrides
type Link = { id: string; scale: number }
const links: Partial<Record<TrialKey, Link>> = {
  ...Object.fromEntries(surfaceKeys.map(key => [key, { id: 'eps.' + key, scale: 1 }])),
  axial_tilt_deg: { id: 'planet.axial_tilt_deg', scale: 1 },
  rotation_period_days: { id: 'planet.rotation_period_days', scale: 1 },
  co2Ppm: { id: 'planet.co2_mole_fraction', scale: 1e6 },
  seaLevelPressureHpa: { id: 'planet.surface_pressure_atm', scale: atmospherePa / 100 },
}

export function matchingEditor(editor: PlanetEditorLink | null | undefined, world: string,
  planet: string, branch: string | null) {
  return editor?.world === world && editor.state.planet === planet && editor.state.branch === branch ? editor : null
}

function convert(value: number, factor: number) {
  return factor === 1 ? value : Number((value * factor).toPrecision(15))
}

/** The displayed baseline follows the active planet, even when its last build is older. */
export function trialBaseline(editor: PlanetEditorLink | null) {
  const values: TrialOverrides = {}
  const drafts = new Set<TrialKey>()
  if (editor) {
    for (const key of Object.keys(links) as TrialKey[]) {
      const { id, scale } = links[key]!
      const parameter = editor.state.parameters.find(item => item.id === id)
      if (!parameter) continue
      const isDraft = editor.draft[id] !== undefined
      if (!isDraft && parameter.value === null) continue
      const value = isDraft ? editor.draft[id] : parameter.value
      values[key] = value === null ? null : convert(value, scale)
      if (isDraft) drafts.add(key)
    }
  }
  return { values, drafts }
}

/** Only explicit, writable overrides in this group may enter the world draft. */
export function trialTransfer(editor: PlanetEditorLink | null, fields: readonly TrialField[], overrides: TrialOverrides, gases?: Record<string, number>) {
  if (!editor || editor.state.read_only) return null
  const changes: Record<string, number> = {}
  const keys: TrialKey[] = []
  let valid = true
  let section: 'climate' | 'astronomy' | undefined
  if (gases) {
    for (const [id, fraction] of Object.entries(gases)) {
      const p = editor.state.parameters.find(item => item.id === id)
      if (!p?.editable || !inParameterRange(fraction, p.range ?? {})) return null
      changes[id] = fraction
      section = 'climate'
    }
  }
  for (const field of fields) {
    const link = links[field.key]
    const value = overrides[field.key]
    if (!link || value === undefined) continue
    const parameter = editor.state.parameters.find(item => item.id === link.id)
    if (!parameter?.editable) continue
    if (parameter.group !== 'climate' && parameter.group !== 'astronomy') continue
    if (section && section !== parameter.group) return null
    section = parameter.group
    keys.push(field.key)
    if (value === null || !validTrialField(value, field)) {
      valid = false
      continue
    }
    const converted = convert(value, 1 / link.scale)
    if (!inParameterRange(converted, gases && field.key === 'co2Ppm' ? { minimum: 0, maximum: 1 } : parameter.range ?? {})) valid = false
    changes[link.id] = converted
  }
  if (!section) return null
  return { changes, keys, valid, section } as const
}

export function clearTrialOverrides(previous: TrialOverrides, keys: readonly TrialKey[]): TrialOverrides {
  const next = { ...previous }
  for (const key of keys) delete next[key]
  return next
}

export type FastTrialValues = ClimateTrialParameters & { seaLevelPressureHpa: number; co2Ppm: number }

export function fastTrialDefaults(input: ClimateTrialOptions): FastTrialValues {
  const co2 = input.co2_mole_fraction ?? input.climate_input?.co2MoleFraction ?? referenceCo2MoleFraction
  return {
    axial_tilt_deg: input.axial_tilt_deg,
    rotation_period_days: input.rotation_period_days,
    seaLevelPressureHpa: input.surface_pressure_hpa ?? (input.climate_input?.seaLevelPressurePa ?? atmospherePa) / 100,
    co2Ppm: convert(co2, 1e6),
  }
}

export function hasWorldCo2(input: ClimateTrialOptions) {
  return (input.co2_mole_fraction ?? input.climate_input?.co2MoleFraction) != null
}

export function fastTrialForcing(values: FastTrialValues, input: ClimateTrialOptions, explicitCO2: boolean): ClimateTrialForcing {
  const defaults = fastTrialDefaults(input)
  const changePressure = Math.abs(values.seaLevelPressureHpa - defaults.seaLevelPressureHpa) >
    32 * Number.EPSILON * Math.abs(defaults.seaLevelPressureHpa)
  const changeCarbon = explicitCO2 && (!hasWorldCo2(input) || values.co2Ppm !== defaults.co2Ppm)
  return {
    axial_tilt_deg: values.axial_tilt_deg,
    rotation_period_days: values.rotation_period_days,
    ...(changePressure && { surface_pressure_hpa: values.seaLevelPressureHpa }),
    ...(changeCarbon && { co2_mole_fraction: convert(values.co2Ppm, 1e-6) }),
  }
}
