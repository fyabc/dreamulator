import { creationParameters, inParameterRange } from '../api/parameterRegistry'
import { jsonBlob, writeCreationSnapshot, type CreationSnapshot } from './creationSnapshot'
import { creationMetadata, creationRules, namingPath, isCreationSeed, isCreationTitle, precisionError, resolveStarter, type StarterSettings } from './worldCreation'
import type { TerrainPrecision } from '../api/worldParameters'
export type { StarterSettings } from './worldCreation'

type TemplateText = { zh: string; en: string }
export type TemplateInfo = {
  id: string; title: TemplateText; description: TemplateText
  plate_algorithm: string; num_nodes: number
  material_section?: string | null
  precision: TerrainPrecision
  parameter_defaults: Record<string, number>
  presets: Record<string, { title: TemplateText; values: Record<string, number> }>
}
export type StarterFiles = {
  info?: TemplateInfo
  root: { metadata: { tags: string[] }; planet_ids: string[]; layers: Record<string, unknown> }
  inputs: Record<string, string>
}
const { starterTag } = creationRules
const inputPath = /^layers\/[a-z]+\/input\/[a-z0-9_-]+\.yaml$/

async function applyPlanetValues(files: Map<string, Blob>, info: TemplateInfo | undefined, values: Record<string, number>) {
  const { isScalar, parseDocument } = await import('yaml')
  const path = 'layers/geological/input/planets.yaml'
  const original = await files.get(path)?.text()
  if (!info || !original) throw new Error('Missing template inputs')
  const document = parseDocument(original)
  if (document.errors.length) throw document.errors[0]
  const changes = Object.entries(values).map(([key, value]) => {
    const spec = creationParameters.find(item => item.id === key)
    if (!spec || spec.storage.file !== path || !Object.prototype.hasOwnProperty.call(info.parameter_defaults, key) ||
        !inParameterRange(value, spec.range)) throw new Error('Invalid template parameter: ' + key)
    const node = document.getIn(spec.storage.path.map(part => part === '*' ? 0 : part), true)
    if (!isScalar(node) || !node.range || node.value !== info.parameter_defaults[key]) {
      throw new Error('Template inputs do not match the catalog')
    }
    return { start: node.range[0], end: node.range[1], value }
  })
  // Replace only numeric tokens so comments and unexposed inputs survive unchanged.
  let text = original
  for (const change of changes.sort((a, b) => b.start - a.start)) {
    text = text.slice(0, change.start) + change.value + text.slice(change.end)
  }
  files.set(path, new Blob([text], { type: 'application/yaml' }))
}

export async function exportStarterWorld(settings: StarterSettings, template: StarterFiles, created: string) {
  const { id, title, seed, num_cells } = resolveStarter(settings)
  if (template.info) {
    const error = precisionError(template.info.precision, num_cells ?? template.info.num_nodes, true)
    if (error) throw new Error(error)
  }
  const files = new Map<string, Blob>()
  files.set('world.yaml', jsonBlob({ ...template.root, metadata: { ...template.root.metadata,
    ...creationMetadata(id, title, created, template.root.metadata.tags, starterTag),
  }, seed: { seed } }))
  for (const [path, yaml] of Object.entries(template.inputs)) {
    if (!inputPath.test(path) || typeof yaml !== 'string') throw new Error('Invalid template input')
    files.set(path, new Blob([yaml], { type: 'application/yaml' }))
  }
  if (settings.naming || settings.civilization_level) {
    const original = files.get(namingPath)
    if (original) {
      const { parseDocument } = await import('yaml')
      const doc = parseDocument(await original.text())
      if (doc.errors.length) throw doc.errors[0]
      if (settings.naming) doc.set('naming', settings.naming)
      if (settings.civilization_level) doc.set('grid_level', settings.civilization_level)
      files.set(namingPath, new Blob([doc.toString()]))
    } else files.set(namingPath, jsonBlob({ naming: settings.naming, grid_level: settings.civilization_level }))
  }
  if (settings.plate_algorithm && settings.plate_algorithm !== template.info?.plate_algorithm) {
    const section = template.info?.material_section
    if (section == null || settings.plate_algorithm !== 'material') throw new Error('Unsupported plate algorithm')
    const path = 'layers/geological/input/terrain_config.yaml'
    const original = template.inputs[path]
    const { isScalar, parseDocument } = await import('yaml')
    const doc = parseDocument(original)
    const key = section ? [section, 'plate_algorithm'] : ['plate_algorithm']
    const node = doc.getIn(key, true)
    if (doc.errors.length || !isScalar(node) || !node.range || node.value !== 'cortial2019') {
      throw new Error('Template inputs do not match the catalog')
    }
    files.set(path, new Blob([original.slice(0, node.range[0]), settings.plate_algorithm, original.slice(node.range[1])],
      { type: 'application/yaml' }))
  }
  if (settings.parameters && Object.keys(settings.parameters).length) {
    await applyPlanetValues(files, template.info, settings.parameters)
  }
  if (num_cells !== undefined && num_cells !== template.info?.num_nodes) {
    const { updateTerrainGrid } = await import('./worldParameters')
    await updateTerrainGrid(files, num_cells)
  }
  return writeCreationSnapshot(id, files)
}

export async function readStarterSnapshot({ id, files, parse }: CreationSnapshot) {
  if (files.size > 20 || [...files.keys()].some(path => path !== 'world.yaml' && !inputPath.test(path)) ||
    !files.has('layers/astronomy/input/stellar.yaml') || !files.has('layers/geological/input/planets.yaml')) {
    throw new Error('Unsupported starter snapshot')
  }
  const { metadata, seed, planet_ids: planets } = await parse('world.yaml') ?? {}
  if (metadata?.name !== id || !isCreationTitle(metadata.description) ||
    !Array.isArray(metadata.tags) || !metadata.tags.includes(starterTag) ||
    !isCreationSeed(seed?.seed) || !Array.isArray(planets) || !planets.length) throw new Error('Invalid starter snapshot')
  return { id, title: metadata.description as string }
}
