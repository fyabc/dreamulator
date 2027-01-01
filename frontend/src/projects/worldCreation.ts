import type { TerrainPrecision } from '../api/worldParameters'
import rules from '../../../src/dreamulator/world_creation.json'

export const creationRules = rules
export const gridRules = { ...rules.grid, max: 6 * rules.grid.faces.fine ** 2 }
export const cubeGrids = Object.entries(gridRules.faces).map(([key, face]) =>
  ({ key, face, cells: 6 * face ** 2 }))
export const trialCellLimit = Math.max(...cubeGrids.map(grid => grid.cells))
export function cubeCells(quality: keyof typeof gridRules.faces) {
  return 6 * gridRules.faces[quality] ** 2
}
export const defaultHeightmapCells = cubeCells(gridRules.heightmapDefault as keyof typeof gridRules.faces)

export function heightmapWaterFace(width: number, height: number, cells: number) {
  const edge = Math.max(Math.sqrt(simulationCells(cells) / 6),
    Math.min(Math.max(...gridRules.terrainFaces), Math.floor(width / 4), Math.floor(height / 2)))
  return edge + edge % 2
}

// Convert requested budgets only. The archive's grid ID identifies stored data.
export function simulationCells(budget: number) {
  const half = Math.max(budget >= gridRules.min ? 3 : 1, Math.round(Math.sqrt(budget / 24)))
  return 24 * half ** 2
}

export function validCells(cells: number, material = false) {
  if (material) return cubeGrids.some(grid => grid.cells === cells)
  return Number.isSafeInteger(cells) && cells >= gridRules.min && cells <= gridRules.max
}

export function precisionError(profile: TerrainPrecision | null | undefined,
  cells: number, _browser: boolean) {
  if (profile?.mode !== 'generated') return null
  if (profile.exchange_error) return profile.exchange_error
  return profile.truth_min_cells !== null && (profile.material_face_pixels || cells >= profile.truth_min_cells) ? profile.truth_error : null
}

export function creationMetadata(id: string, title: string, created: string, tags: string[], tag: string) {
  return { name: id, description: trimTitle(title), created, modified: created,
    dreamulator_version: __APP_VERSION__, tags: Array.from(new Set([...tags, tag])) }
}
const idPattern = new RegExp(rules.idPattern)

export function isCreationWorldId(id: string) {
  return typeof id === 'string' && id.length <= rules.idMaxLength &&
    idPattern.test(id) && !rules.reservedIds.includes(id)
}

export function suggestCreationId(title: string, fallback: string) {
  const slug = title.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, rules.idMaxLength)
  return slug || fallback
}

// Match Python str.strip(), including its four extra ASCII separators.
export function trimTitle(title: string) {
  // eslint-disable-next-line no-control-regex -- U+001C through U+001F are whitespace in Python.
  return title.replace(/^[\p{White_Space}\u001c-\u001f]+|[\p{White_Space}\u001c-\u001f]+$/gu, '')
}

export function isCreationTitle(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const length = Array.from(trimTitle(value)).length
  return length > 0 && length <= rules.titleMaxLength
}

export function isCreationSeed(seed: number) {
  return Number.isInteger(seed) && seed >= rules.seedMin && seed <= rules.seedMax
}

export function randomSeed() {
  const range = rules.seedMax - rules.seedMin + 1
  const limit = Math.floor(2 ** 32 / range) * range
  const sample = new Uint32Array(1)
  do { crypto.getRandomValues(sample) } while (sample[0] >= limit)
  return rules.seedMin + sample[0] % range
}

export const namingStyles = ['regional', 'geographic', 'syllabic'] as const
export type NamingStyle = typeof namingStyles[number]
export const namingPath = 'layers/civilization/input/settlement_config.yaml'

export type PlateAlgorithm = 'cortial2019' | 'material'
export type StarterSettings = { truth_face_pixels?: number; naming?: NamingStyle; civilization_level?: 1 | 2; plate_algorithm?: PlateAlgorithm; id: string; title: string; template: string; seed: number; num_cells?: number; parameters?: Record<string, number> }
export type StarterInput = { truth_face_pixels?: number; naming?: NamingStyle; civilization_level?: 1 | 2; plate_algorithm?: PlateAlgorithm; id: string; title?: string | null; template?: string; seed?: number | null
  num_cells?: number; parameters?: Record<string, number>; quality?: keyof typeof gridRules.faces }

export function resolveStarter(input: StarterInput, native = false): StarterSettings {
  const { id, template = rules.defaultTemplate } = input
  const title = input.title ?? id
  const seed = input.seed ?? randomSeed()
  if (input.truth_face_pixels !== undefined && !gridRules.terrainFaces.includes(input.truth_face_pixels)) {
    throw new Error('Invalid native terrain size')
  }
  if (input.quality !== undefined && input.num_cells !== undefined) throw new Error('Conflicting grid settings')
  if (input.civilization_level !== undefined && ![1, 2].includes(input.civilization_level)) throw new Error('Invalid civilization grid')
  if (input.naming !== undefined && !namingStyles.includes(input.naming)) throw new Error('Invalid naming style')
  if (input.plate_algorithm !== undefined && !['material', 'cortial2019'].includes(input.plate_algorithm)) {
    throw new Error('Invalid plate algorithm')
  }
  const cells = input.quality === undefined ? input.num_cells
    : cubeCells(input.quality)
  if ((input.quality !== undefined && cells === undefined) || (cells !== undefined && !validCells(cells, native))) throw new Error('Invalid grid size')
  if (!isCreationWorldId(id) || !isCreationTitle(title) || !isCreationSeed(seed) ||
      typeof template !== 'string' || !template) throw new Error('Invalid starter settings')
  return { id, title: trimTitle(title), seed, template, ...(cells !== undefined && { num_cells: simulationCells(cells) }),
    ...(input.truth_face_pixels && { truth_face_pixels: input.truth_face_pixels }),
    ...(input.civilization_level && { civilization_level: input.civilization_level }),
    ...(input.naming && { naming: input.naming }),
    ...(input.plate_algorithm && { plate_algorithm: input.plate_algorithm }),
    ...(input.parameters && { parameters: input.parameters }) }
}
