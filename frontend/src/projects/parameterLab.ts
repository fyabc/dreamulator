import type { LabParameter, ParameterLabScope, ParameterLabState } from '../api/parameterLab'
import { inParameterRange } from '../api/parameterRegistry'
import type { WorldGridUpdate } from '../api/worldParameters'
import { parse } from 'yaml'
import { branchChain, branchView, layers } from './branchFiles'
import { terrainPinned } from './buildOrigin'
import { climatePin, jsonBlob, readCreationSnapshot, writeCreationSnapshot } from './creationSnapshot'
import type { LocalProject } from './elevationProject'
import { browserParameterLab, readBrowserParameters, writeBrowserParameters, type ParameterDefaults } from './worldParameters'

const forcingPath = 'layers/climate/input/climate_forcing.yaml'
const level = (consumers: string[]) => Math.min(...consumers.map(layer => layers.indexOf(layer)))
const invalid = (): never => { throw new Error('invalid_draft') }
const stale = (): never => { throw new DOMException('World changed', 'InvalidStateError') }

type Values = Record<string, number>
export type LabDraft = {
  world: Values
  climate?: Values
  grid?: WorldGridUpdate
  revision?: { world?: string; climate?: string }
}

async function forcing(file?: Blob): Promise<Record<string, unknown>> {
  if (!file) return {}
  const values = parse(await file.text(), { maxAliasCount: 0 })
  if (!values || typeof values !== 'object' || Array.isArray(values)) return invalid()
  return values
}

/** Keep the physical planet and the primary planet's formal climate override separate. */
export async function readLocalLab(root: LocalProject, branch: string | null, planet: string | null,
  defaults: ParameterDefaults, scope: ParameterLabScope = 'world'): Promise<ParameterLabState> {
  if (root.published || !root.creationSnapshot || root.id === 'earth') return invalid()
  const chain = branchChain(root.branches ?? [], branch)
  const row = chain[chain.length - 1]
  const view = await branchView(root, branch, false)
  const archive = view.creationSnapshot!
  const snapshot = await readCreationSnapshot(archive)
  const reference = !!(await snapshot.parse('world.yaml')).reference_anchor
  const settings = await readBrowserParameters(snapshot, defaults, String(root.updatedAt), planet)
  if (!settings.planet) throw new Error('Unknown planet')
  const pinned = terrainPinned(view.build) || terrainPinned(root.build)
  if (reference) settings.planet.read_only = 'reference'
  else if (pinned) settings.planet.read_only = 'terrain_pin'
  const state = browserParameterLab(settings, branch)
  state.fork_layer = row?.fork_layer ?? null
  const climate = scope === 'climate'
  const mapping = defaults.climate_fields
  const fixed = row ? row.climate_source === 'gcm' : snapshot.files.has(climatePin)
  if (climate && (settings.planets?.[0].id !== state.planet || !mapping)) return invalid()
  const overrides = climate ? await forcing(snapshot.files.get(forcingPath)) : {}
  if (climate) {
    state.composition = undefined
    state.parameters = state.parameters.filter(item => Object.prototype.hasOwnProperty.call(mapping, item.id))
  }
  state.parameters = state.parameters.map(field => {
    let source = field.source, value = field.value
    if (climate) {
      const override = overrides[mapping![field.id]]
      if (override != null) {
        if (typeof override !== 'number' || !inParameterRange(override, field.range ?? undefined)) return invalid()
        value = override
        source = forcingPath
      }
    }
    const owner = source && [...chain].reverse().find(b => b.inputs.has(source!))
    const consumers = climate ? ['climate'] : field.consumers
    const inherited = !!row && owner !== row && value !== null
    const reason = state.read_only ? 'read_only' : climate && fixed ? 'pinned'
      : !climate && field.reason ? field.reason
      : row && level(consumers) < layers.indexOf(row.fork_layer) ? 'fork' : null
    return { ...field, value, consumers, source: owner ? 'branches/' + owner.name + '/' + source : source,
      inherited, reason, editable: !reason }
  })
  return state
}

function validate(state: ParameterLabState, values: Values, revision: string | undefined, fork: boolean) {
  if (revision !== state.revision) return stale()
  if (state.read_only || !Object.keys(values).length) return invalid()
  return Object.entries(values).map(([id, value]) => {
    const field = state.parameters.find(item => item.id === id)
    if (!field || !(field.editable || (fork && field.reason === 'fork')) || !Number.isFinite(value)) return invalid()
    return field
  })
}

async function applyClimate(archive: Blob, fields: LabParameter[], values: Values, mapping: Record<string, string>) {
  const snapshot = await readCreationSnapshot(archive)
  const overrides = await forcing(snapshot.files.get(forcingPath))
  for (const field of fields) {
    const value = values[field.id]
    if (!inParameterRange(value, field.range ?? undefined)) return invalid()
    overrides[mapping[field.id]] = value
  }
  delete overrides.albedo
  delete overrides.greenhouse_warming_k
  snapshot.files.set(forcingPath, jsonBlob(overrides))
  return writeCreationSnapshot(snapshot.id, snapshot.files)
}

// Stage every section in memory. The caller commits only after all revisions and inputs pass.
export async function prepareLabDraft(root: LocalProject, branch: string | null, planet: string | null,
  defaults: ParameterDefaults, draft: LabDraft, fork: boolean) {
  const view = await branchView(root, branch, false)
  if (!view.creationSnapshot || root.published || root.id === 'earth') return invalid()
  const stamp = String(root.updatedAt)
  const world = await readLocalLab(root, branch, planet, defaults)
  if (world.read_only || !world.planet) return invalid()
  const affected = new Set<string>()
  let archive = view.creationSnapshot
  if (draft.grid) {
    if (draft.grid.revision !== stamp) return stale()
    if (terrainPinned(view.build) || terrainPinned(root.build)) throw new Error('terrain_pin')
    archive = await writeBrowserParameters(archive, draft.grid, defaults)
    affected.add('geological')
  }
  if (Object.keys(draft.world).length) {
    const fields = validate(world, draft.world, draft.revision?.world, fork)
    archive = await writeBrowserParameters(archive, { planetId: world.planet, changes: draft.world, revision: stamp }, defaults)
    for (const field of fields) for (const consumer of field.consumers) affected.add(consumer)
  }
  if (draft.climate) {
    const climate = await readLocalLab(root, branch, planet, defaults, 'climate')
    const fields = validate(climate, draft.climate, draft.revision?.climate, fork)
    archive = await applyClimate(archive, fields, draft.climate, defaults.climate_fields!)
    affected.add('climate')
  }
  const ordered = layers.filter(layer => affected.has(layer))
  if (!ordered.length) return invalid()
  if (fork && (terrainPinned(view.build) || terrainPinned(root.build))) throw new Error('terrain_pin')
  return { previous: view.creationSnapshot, archive, affected: ordered, start_layer: ordered[0] }
}

export async function saveLocalLab(id: string, branch: string | null, planet: string | null,
  defaults: ParameterDefaults, draft: LabDraft, name?: string) {
  const { authorProject, newBranch, commitBranches } = await import('./browserBranches')
  const { branchDelta, inheritPlanetChanges } = await import('./branchFiles')
  const { busy, useBrowserBuild } = await import('./browserBuildTask')
  const checkLock = () => {
    const task = useBrowserBuild.getState().task
    if (task?.job.world === id && busy(task)) throw new Error('branch_busy')
  }
  checkLock()
  const root = await authorProject(id)
  const { previous, archive, ...impact } = await prepareLabDraft(root, branch, planet, defaults, draft, name !== undefined)
  const branches = (name === undefined ? await inheritPlanetChanges(root, branch, archive, previous) : root.branches) ?? []
  if (name !== undefined || branch) {
    const row = name !== undefined ? await newBranch(root, name, impact.start_layer, branch)
      : branches.find(item => item.name === branch)
    if (!row) return invalid()
    const inputs = await branchDelta(previous, archive, row.inputs)
    const updated = { ...row, inputs }
    checkLock()
    await commitBranches(root, name !== undefined ? [...branches, updated] : branches.map(item => item === row ? updated : item), checkLock)
  } else {
    const { updateProject } = await import('./projectStore')
    await updateProject(id, current => {
      checkLock()
      if (current.updatedAt !== root.updatedAt || current.published || !current.creationSnapshot) return stale()
      return { ...current, creationSnapshot: archive, build: root.build, branches: root.branches && branches }
    })
  }
  return impact
}
