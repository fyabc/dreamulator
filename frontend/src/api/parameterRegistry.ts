import registry from '@dreamulator/parameters'

/** Layers that can own a parameter or consume it. */
export type ParameterGroup =
  | 'physics'
  | 'chemistry'
  | 'astronomy'
  | 'geological'
  | 'climate'
  | 'ecology'
  | 'civilization'

export type ParameterType = 'number' | 'enum' | 'boolean'

export interface ParameterStorage {
  file: string
  /** YAML path inside the file; '*' iterates a list of mappings. */
  path: (string | number)[]
}

export interface ParameterRange {
  minimum?: number
  maximum?: number
  exclusiveMinimum?: number
}

export interface ParameterSpec {
  id: string
  group: ParameterGroup
  storage: ParameterStorage
  type: ParameterType
  unit?: string
  range?: ParameterRange
  consumers: ParameterGroup[]
  note?: string
}

interface RegistryDocument {
  schema: number
  parameters: ParameterSpec[]
  creation_only: ParameterSpec[]
}

const document = registry as unknown as RegistryDocument

/** The shared registry, in document order. */
export const parameterRegistry: readonly ParameterSpec[] = document.parameters

/** Extra creation inputs are deliberately kept out of the branch editor. */
export const creationParameters = [...document.creation_only, ...parameterRegistry]

export function inParameterRange(value: number, range: ParameterRange = {}) {
  return Number.isFinite(value) &&
    (range.minimum === undefined || value >= range.minimum) &&
    (range.maximum === undefined || value <= range.maximum) &&
    (range.exclusiveMinimum === undefined || value > range.exclusiveMinimum)
}

/** Parameters grouped under one UI layer, in document order. */
export function parametersForGroup(group: ParameterGroup): ParameterSpec[] {
  return document.parameters.filter(parameter => parameter.group === group)
}

/** Engine layers that read a parameter; empty when the id is unknown. */
export function consumersOf(parameterId: string): ParameterGroup[] {
  return document.parameters.find(parameter => parameter.id === parameterId)?.consumers ?? []
}

export type ParameterTextField = 'label' | 'help'

/** Full-id i18n key under the map namespace, e.g. parameterLab.params.planet.albedo.label. */
export function parameterTextKey(id: string, field: ParameterTextField) {
  return `parameterLab.params.${id}.${field}`
}

/** Readable fallback used only when a translation is missing. */
export function parameterFallbackLabel(id: string) {
  const tail = id.split('.').pop() ?? id
  return tail.replace(/_/g, ' ')
}

/**
 * Resolve a registry parameter's label or help through its full id. Missing
 * translations fall back to a readable label (or empty help) instead of the
 * raw i18n key.
 */
export function resolveParameterText(
  id: string,
  field: ParameterTextField,
  exists: (key: string) => boolean,
  translate: (key: string) => string,
) {
  const key = parameterTextKey(id, field)
  if (exists(key)) return translate(key)
  return field === 'label' ? parameterFallbackLabel(id) : ''
}
