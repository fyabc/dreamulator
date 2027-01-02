import { carbonId } from '../api/parameterRegistry'
import { creationChanges, creationFields } from './creationParameters'
import type { TemplateInfo } from './starterWorld'
import { creationRules, cubeCells, gridRules, resolveStarter, type StarterInput } from './worldCreation'

const keys = new Set(['name', 'title', 'seed', 'template', 'preset', 'parameters', 'quality',
  'num_cells', 'truth_face_pixels', 'naming', 'civilization_level', 'plate_algorithm'])

/** Share the POST /worlds request with init --config. Only the form calls its ID "id". */
export function writeConfig({ id, ...fields }: StarterInput) {
  return JSON.stringify({ name: id, ...fields }, null, 2) + '\n'
}

export function readConfig(text: string, templates: TemplateInfo[]) {
  const data = JSON.parse(text)
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
    Object.keys(data).some(key => !keys.has(key))) throw new Error('invalid')
  const { name, parameters = {}, preset, ...options } = data
  const template = templates.find(info => info.id === (options.template ?? creationRules.defaultTemplate))
  if (!template) throw new Error('template')
  if (preset !== undefined && (typeof preset !== 'string' || !Object.prototype.hasOwnProperty.call(template.presets, preset))) throw new Error('preset')
  if (options.quality !== undefined && (typeof options.quality !== 'string' || !Object.prototype.hasOwnProperty.call(gridRules.faces, options.quality))) throw new Error('grid')
  if (template.material_section == null && options.plate_algorithm !== undefined && options.plate_algorithm !== template.plate_algorithm) throw new Error('algorithm')
  const algorithm = options.plate_algorithm ?? template.plate_algorithm
  const native = algorithm === 'material' && !!template.precision.material_face_pixels
  if (options.quality === undefined && options.num_cells === undefined) options.num_cells = native ? cubeCells('standard') : template.num_nodes
  const terrain = template.precision.terrain_face_pixels ?? template.precision.material_face_pixels
  if (!terrain && options.truth_face_pixels !== undefined) throw new Error('grid')
  if (terrain && options.truth_face_pixels === undefined) options.truth_face_pixels = terrain
  const settings = resolveStarter({ ...options, id: name }, native)
  if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) throw new Error('parameters')
  const fields = creationFields(template.parameter_defaults, false, template.co2_budget)
  const overrides = { ...(preset === undefined ? {} : template.presets[preset].values), ...parameters }
  const draft: Record<string, string> = {}
  for (const [key, value] of Object.entries(overrides)) {
    if (!fields.some(field => field.id === key) || typeof value !== 'number' || !Number.isFinite(value)) throw new Error('parameters')
    draft[key] = String(key === carbonId ? value * 1e6 : value)
  }
  if (!creationChanges(fields, template.parameter_defaults, draft)) throw new Error('parameters')
  return { settings, native, draft }
}
