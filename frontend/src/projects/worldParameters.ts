import { usesTerrain } from './buildOrigin'
import { epsPath, surfaceFromParameters, validSurface } from '../eps/surfaceSettings'
import { epsSpecs } from '../api/parameterRegistry'
import { isMap, isScalar, isSeq, parseDocument } from 'yaml'
import { applyGasChanges, closed, gasIds } from '../atmosphere/mixture'
import { carbonBudget, carbonId, inParameterRange, parameterRegistry } from '../api/parameterRegistry'
import type { ParameterLabState } from '../api/parameterLab'
import { simulationCells, cubeCells, gridRules, heightmapWaterFace, trialCellLimit, validCells } from './worldCreation'
import { validPlanetValues, type PlanetValues, type WorldParameters, type WorldParameterUpdate } from '../api/worldParameters'
import { jsonBlob, readCreationSnapshot, writeCreationSnapshot, type CreationSnapshot } from './creationSnapshot'
import { heightmapCreationPath, heightmapPlanet } from './heightmapWorld'

export type ParameterDefaults = Pick<WorldParameters, 'min_cells' | 'max_cells'> & {
  num_cells: number
  planet: PlanetValues
  climate_fields?: Record<string, string>
}

const terrainPath = 'layers/geological/input/terrain_config.yaml'
const planetsPath = 'layers/geological/input/planets.yaml'
const sections = ['export', 'climate', 'noise', 'plates', 'terrain', 'planet']

async function inputDocument(snapshot: Pick<CreationSnapshot, 'files'>, source: string) {
  const file = snapshot.files.get(source)
  if (!file) throw new Error('No formal input in this snapshot')
  const document = parseDocument(await file.text(), { version: '1.2' })
  if (document.errors.length) throw document.errors[0]
  return document
}

async function gridInput(snapshot: Pick<CreationSnapshot, 'files'>) {
  const source = snapshot.files.has(terrainPath) ? terrainPath : planetsPath
  const document = await inputDocument(snapshot, source)
  const key = source === planetsPath ? ['planets', 0, 'terrain', 'num_nodes'] :
    ['voronoi_num_cells', 'num_cells', 'num_nodes'].flatMap(name => [[name], ...sections.map(section => [section, name])])
      .find(path => document.hasIn(path)) ?? ['num_nodes']
  const algorithm = document.get('plate_algorithm') ?? document.getIn(['plates', 'plate_algorithm'])
  const native = source === terrainPath && algorithm === 'material'
  return { document, source, key, native }
}

const planetSpecs = parameterRegistry.filter(spec => spec.type === 'number' &&
  spec.storage.file === planetsPath && spec.storage.path[0] === 'planets' && spec.storage.path[1] === '*')
const labSpecs = [...planetSpecs, ...epsSpecs]
export function canEditPinned(id: string) {
  const spec = labSpecs.find(item => item.id === id)
  return !!spec && !usesTerrain(spec.consumers)
}
const planetPath = (path: (string | number)[], index: number) => ['planets', index, ...path.slice(2)]

function targets(document: Awaited<ReturnType<typeof inputDocument>>) {
  const planets = document.get('planets', true)
  if (!isSeq(planets)) throw new Error('Missing planets')
  const seen = new Set<string>()
  return planets.items.map(item => {
    if (!isMap(item)) throw new Error('Invalid planet')
    const id = item.get('id'), name = item.get('name')
    if (typeof id !== 'string' || !id || seen.has(id)) throw new Error('Invalid planet ID')
    seen.add(id)
    return { id, name: typeof name === 'string' ? name : id }
  })
}


function planetValues(planet: PlanetValues & { registered?: Record<string, number> }): Record<string, number> {
  return { 'planet.rotation_period_days': planet.rotation_period_days, 'planet.albedo': planet.albedo, ...planet.registered }
}

export function browserParameterLab(settings: WorldParameters, branch: string | null): ParameterLabState {
  const planet = settings.planet
  const pinned = planet?.read_only === 'terrain_pin'
  const editable = Boolean(planet?.revision && (!planet.read_only || pinned))
  const values = planet ? planetValues(planet) : {}
  return {
    composition: planet?.composition,
    planet: planet?.id ?? null, planet_name: planet?.name, branch, fork_layer: null, read_only: !editable,
    read_only_reason: planet?.read_only ?? settings.read_only, revision: planet?.revision ?? '',
    parameters: labSpecs.filter(spec => (planet && spec.storage.file === epsPath) || Object.prototype.hasOwnProperty.call(values, spec.id) || (gasIds.has(spec.id) && Boolean(planet?.composition && Object.keys(planet.composition).length))).map(spec => ({
      id: spec.id, group: spec.group, source: spec.storage.file === epsPath ? epsPath : planet!.source,
      value: values[spec.id] ?? epsSpecs.find(item => item.id === spec.id)?.default ?? null,
      unit: spec.unit ?? null, range: spec.id === carbonId && planet?.co2Budget != null
        ? { minimum: 0, maximum: planet.co2Budget } : spec.range ? { ...spec.range } : null,
      consumers: spec.consumers, editable: editable && !(pinned && usesTerrain(spec.consumers)),
      reason: !editable ? 'read_only' : pinned && usesTerrain(spec.consumers) ? 'terrain_pin' : null,
    })),
    affected: [], start_layer: null,
  }
}

async function planetInput(snapshot: CreationSnapshot, defaults: PlanetValues, selected?: string | null) {
  const document = await inputDocument(snapshot, planetsPath)
  const planets = targets(document)
  const index = selected == null ? 0 : planets.findIndex(item => item.id === selected)
  if (!planets[index]) return null
  const { id, name } = planets[index]
  const rotation_period_days = document.getIn(['planets', index, 'rotation_period_days']) ?? defaults.rotation_period_days
  const albedo = document.getIn(['planets', index, 'albedo']) ?? defaults.albedo
  if (typeof id !== 'string' || typeof name !== 'string' ||
      typeof rotation_period_days !== 'number' || typeof albedo !== 'number' ||
      !validPlanetValues({ rotation_period_days, albedo })) return null
  const registered: Record<string, number> = {}
  for (const { id: key, storage } of planetSpecs) {
    const value = document.getIn(planetPath(storage.path, index))
    if (typeof value === 'number' && Number.isFinite(value)) registered[key] = value
  }
  const eps = snapshot.files.has(epsPath) ? await inputDocument(snapshot, epsPath) : null
  const epsPlanets = eps ? targets(eps) : []
  const position = epsPlanets.findIndex(item => item.id === id)
  const epsIndex = position === -1 ? epsPlanets.length : position
  for (const spec of epsSpecs) {
    const value = eps?.getIn(planetPath(spec.storage.path, epsIndex)) ?? spec.default
    if (typeof value !== 'number') throw new Error('Invalid EPS input')
    registered[spec.id] = value
  }
  if (!validSurface(surfaceFromParameters([], registered))) throw new Error('Invalid EPS surface settings')
  const gases = document.getIn(['planets', index, 'atmosphere', 'composition'], true)
  const mixture = isMap(gases) ? gases.toJSON() as Record<string, number> : {}
  const co2Budget = carbonBudget(mixture)
  return { document, eps, planets, index, epsIndex, values: { id, name, rotation_period_days, albedo, registered, co2Budget, composition: mixture } }
}

export async function readBrowserParameters(archive: Blob | CreationSnapshot, defaults: ParameterDefaults, revision: string, selected?: string | null): Promise<WorldParameters> {
  const snapshot = 'files' in archive ? archive : await readCreationSnapshot(archive)
  const { document, source, key, native } = await gridInput(snapshot)
  const value = document.getIn(key) ?? defaults.num_cells
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw new Error('Invalid grid size')
  const input = snapshot.files.has(planetsPath) ? await planetInput(snapshot, defaults.planet, selected) : null
  const cube = native && !snapshot.files.has(heightmapCreationPath)
  if (cube && !validCells(value, true)) throw new Error('Invalid Material grid size')
  const cells = simulationCells(value)
  const configured = document.get('truth_face_pixels') ?? document.getIn(['terrain', 'truth_face_pixels']) ??
    document.getIn(['planets', 0, 'terrain', 'truth_face_pixels'])
  if (configured != null && (typeof configured !== 'number' || !gridRules.terrainFaces.includes(configured))) {
    throw new Error('Invalid native terrain size')
  }
  let face = configured
  const imported = snapshot.files.has(heightmapCreationPath)
  if (imported && !face) {
    const manifest = await snapshot.parse('layers/geological/input/elevation_imports.yaml')
    const size = manifest?.[heightmapPlanet]?.provenance?.output_resolution
    if (Array.isArray(size) && size.length === 2) face = heightmapWaterFace(size[0], size[1], cells)
  } else if (!face && !imported) {
    face = Math.max(...gridRules.terrainFaces)
  }
  return { ...defaults, max_cells: trialCellLimit, ...(face && { truth_face_pixels: Number(face), material_grid: cube }), ...(cube && { min_cells: cubeCells('draft') }),
    num_cells: cells, grid_path: key, built_cells: null, reuses_mesh: false, source, read_only: null, revision,
    imported, planets: input?.planets,
    planet: input ? { ...input.values, source: planetsPath, read_only: null, revision, needs_rebuild: false } : null }
}

export type BrowserLabUpdate = { planetId: string; changes: Record<string, number>; revision: string }

async function checkHeightmap(snapshot: CreationSnapshot) {
  if (!snapshot.files.has(heightmapCreationPath)) return
  const creation = await snapshot.parse(heightmapCreationPath)
  const { document, key } = await gridInput(snapshot)
  const world = await inputDocument(snapshot, 'world.yaml')
  if (creation.meshCells !== document.getIn(key) || creation.seed !== world.getIn(['seed', 'seed']) ||
      creation.seed !== document.get('seed')) throw new Error('Inconsistent heightmap creation settings')
}

export async function writeBrowserParameters(archive: Blob, settings: WorldParameterUpdate | BrowserLabUpdate, defaults: ParameterDefaults) {
  const snapshot = await readCreationSnapshot(archive)
  await checkHeightmap(snapshot)
  if ('planet' in settings || 'changes' in settings) {
    const input = await planetInput(snapshot, defaults.planet, 'changes' in settings ? settings.planetId : null)
    if (!input || ('changes' in settings && settings.planetId !== input.values.id)) throw new Error('Invalid planet')
    if ('planet' in settings && !validPlanetValues(settings.planet)) throw new Error('Invalid planet parameters')
    const changes = 'changes' in settings ? settings.changes :
      Object.fromEntries(Object.entries(settings.planet).map(([field, value]) => ['planet.' + field, value]))
    const current = planetValues(input.values)
    const epsChanges = Object.entries(changes).filter(([id]) => id.startsWith('eps.'))
    if (epsChanges.length) {
      const settings = surfaceFromParameters([], { ...current, ...changes })
      if (!validSurface(settings)) throw new Error('Invalid EPS surface settings')
      const eps = input.eps ?? parseDocument('planets: []')
      if (!eps.hasIn(['planets', input.epsIndex])) eps.setIn(['planets', input.epsIndex], eps.createNode({ id: input.values.id }))
      for (const [id, value] of epsChanges) {
        const spec = epsSpecs.find(item => item.id === id)
        if (!spec) throw new Error('Unknown EPS parameter')
        eps.setIn(planetPath(spec.storage.path, input.epsIndex), value)
      }
      snapshot.files.set(epsPath, new Blob([eps.toString()], { type: 'application/yaml' }))
    }
    const patches: { start: number; end: number; value: number }[] = []
    let inserted = false
    const writeNumber = (path: (string | number)[], value: number) => {
      if (!input) throw new Error('Invalid planet')
      const node = input.document.getIn(path, true)
      if (node === undefined) inserted = true
      else if (isScalar(node) && node.range && !node.anchor && !node.tag && typeof node.value === 'number') {
        patches.push({ start: node.range[0], end: node.range[1], value })
      } else throw new Error('Unsupported planet input')
      input.document.setIn(path, value)
    }
    if (Object.keys(changes).some(id => gasIds.has(id))) {
      const base = input.values.composition
      const next = applyGasChanges(base, changes)
      if (!Object.keys(base).length || !closed(next)) throw new Error('Invalid atmospheric composition')
      if ('N2' in base) writeNumber(['planets', input.index, 'atmosphere', 'composition', 'N2'], next.N2)
    }
    for (const [id, value] of Object.entries(changes)) {
      if (id.startsWith('eps.')) continue
      const spec = planetSpecs.find(item => item.id === id)
      if (!spec || !inParameterRange(value, spec.range)) throw new Error('Invalid planet parameter')
      const path = planetPath(spec.storage.path, input.index)
      if (!gasIds.has(id) && !Object.prototype.hasOwnProperty.call(current, id)) throw new Error('Invalid planet parameter')
      if (current[id] !== value) writeNumber(path, value)
    }
    let text = await snapshot.files.get(planetsPath)!.text()
    if (inserted) text = input.document.toString()
    else for (const { start, end, value } of patches.sort((a, b) => b.start - a.start)) {
      text = text.slice(0, start) + value + text.slice(end)
    }
    snapshot.files.set(planetsPath, new Blob([text], { type: 'application/yaml' }))
    return writeCreationSnapshot(snapshot.id, snapshot.files)
  }
  const { native } = await gridInput(snapshot)
  if (!validCells(settings.num_cells, native && !snapshot.files.has(heightmapCreationPath))) throw new Error('Invalid grid size')
  const cells = simulationCells(settings.num_cells)
  if (!Number.isSafeInteger(cells) || cells < defaults.min_cells || cells > trialCellLimit) throw new Error('Invalid grid size')
  await updateTerrainGrid(snapshot.files, cells)
  if (settings.truth_face_pixels !== undefined) await updateTerrainFace(snapshot.files, settings.truth_face_pixels)
  if (snapshot.files.has(heightmapCreationPath)) {
    const creation = await snapshot.parse(heightmapCreationPath)
    snapshot.files.set(heightmapCreationPath, jsonBlob({ ...creation, meshCells: cells,
      ...(settings.truth_face_pixels !== undefined && { waterFacePixels: settings.truth_face_pixels }) }))
  }
  return writeCreationSnapshot(snapshot.id, snapshot.files)
}

export async function updateTerrainFace(files: Map<string, Blob>, face: number) {
  const { document, source } = await gridInput({ files })
  if (!gridRules.terrainFaces.includes(face)) {
    throw new Error('Invalid native terrain size')
  }
  document.setIn(source === terrainPath ? ['truth_face_pixels'] : ['planets', 0, 'terrain', 'truth_face_pixels'], face)
  files.set(source, files.has(heightmapCreationPath) ? jsonBlob(document.toJS()) :
    new Blob([document.toString()], { type: 'application/yaml' }))
}

export async function updateTerrainGrid(files: Map<string, Blob>, cells: number) {
  const { document, source, key, native } = await gridInput({ files })
  if (!validCells(cells, native && !files.has(heightmapCreationPath))) throw new Error('Invalid grid size')
  const node = document.getIn(key, true)
  const original = await files.get(source)!.text()
  // Preserve author formatting, including comments and JSON-formatted heightmap inputs.
  let text: string
  if (isScalar(node) && node.range && typeof node.value === 'number') {
    text = original.slice(0, node.range[0]) + cells + original.slice(node.range[1])
  } else {
    document.setIn(key, cells)
    text = document.toString()
  }
  files.set(source, new Blob([text], { type: 'application/yaml' }))
}
