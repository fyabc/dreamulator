import { collectPrivate, loadPrivate, stagePrivate, type PrivateFiles } from './privateFiles'
import type { Folder, Journal } from './workingDirectory'
import { changeNote, type NoteChange } from './settingFiles'
import { discardTerrain } from './buildCheckpointStore'
import { worldOverviewPath } from './worldRoutes'
import { heightmapPlanet } from './heightmapWorld'
import { assertProjectCapacity, browserBuildRevision, elevationSource as elevationSourceOf, hasProjectHeightmap, makeElevationResult,
  makeElevationSource, projectBytes, type ElevationFrame, type LocalProject,
  type RefinementConditioningRecord } from './elevationProject'
import type { TemperatureDraft } from '../playground/temperatureDraft'
import type { SavedBrowserEbm } from '../api/climateTrials'
import type { BrowserTerrainResult } from '../viewers/packs/TerrainCompute'
import type { ElevationRaster } from '../viewers/packs/elevationRaster'

const storeName = 'projects'
export const projectsKey = ['browser-projects'] as const
export const projectKey = (id: string) => [...projectsKey, id]
export { worldOverviewPath }
export const worldDataPath = (id: string, branch?: string | null) =>
  `${worldOverviewPath(id)}?tab=data${branch ? `&branch=${encodeURIComponent(branch)}` : ''}`

export function projectRegionPath(id: string, layerId: string, branch?: string | null) {
  const search = new URLSearchParams({ project: id, layer: layerId })
  if (branch) search.set('branch', branch)
  return `/packs?${search}`
}

export function storageIssue(error: unknown) {
  if (error instanceof Error && (error.message === 'changed' ||
    ['NotFoundError', 'NotReadableError'].includes(error.name))) return 'worldData.folderChanged'
  if (!(error instanceof DOMException)) return
  if (error.name === 'QuotaExceededError') return 'worldData.storageFull'
  if (error.name === 'SecurityError' || error.name === 'NotAllowedError') return 'worldData.storageBlocked'
}

function openProjects() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    if (!globalThis.indexedDB) throw new DOMException('Browser storage unavailable', 'NotAllowedError')
    const request = indexedDB.open('dreamulator-projects', 1)
    request.onupgradeneeded = () => request.result.createObjectStore(storeName, { keyPath: 'id' })
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function transact<Result>(mode: IDBTransactionMode, action: (
  store: IDBObjectStore, setResult: (result: Result) => void, fail: (error: unknown) => void,
) => void) {
  const database = await openProjects()
  try {
    return await new Promise<Result>((resolve, reject) => {
      const transaction = database.transaction(storeName, mode)
      let result: Result
      let cause: unknown
      const fail = (error: unknown) => { cause = error; transaction.abort() }
      transaction.oncomplete = () => resolve(result)
      transaction.onabort = () => reject(cause ?? transaction.error)
      try { action(transaction.objectStore(storeName), (value) => { result = value }, fail) }
      catch (error) { fail(error) }
    })
  } finally { database.close() }
}

function catalog(project: LocalProject, folder = false) {
  const builtPlanet = project.build ? Object.keys(project.build.maps)[0] ?? null : null
  const mapPlanet = builtPlanet ?? (hasProjectHeightmap(project) ? heightmapPlanet : null)
  return { id: project.id, name: project.name, updatedAt: Math.max(project.updatedAt, project.documentsUpdatedAt ?? 0),
    published: project.published, folder, branchable: !!project.creationSnapshot, layers: project.layers.length,
    bytes: projectBytes(project), hasMap: mapPlanet !== null, mapPlanet, builtPlanet }
}

type Row = { id: string; revision: string; catalog: ReturnType<typeof catalog>; history: boolean } & (
  { data: PrivateFiles; folder?: never; pending?: never } |
  { folder: Folder; pending?: Journal; data?: never }
)
type Stored = LocalProject | Row
const indexed = (stored?: Stored): stored is Row => !!stored && 'catalog' in stored
const token = (stored?: Stored) => indexed(stored) ? stored.revision : stored && copyRevision(stored)
const privateData = (stored?: Stored) => indexed(stored) ? stored.data : undefined
const lockName = 'dreamulator-projects-write'

async function exclusive<T>(run: () => Promise<T>): Promise<T> {
  const locks = globalThis.navigator?.locks
  return locks ? locks.request(lockName, run) : run()
}

function lookup(id: string) {
  return transact<Stored | undefined>('readonly', (store, done) => {
    const request = store.get(id)
    request.onsuccess = () => done(request.result)
  })
}

// The database transaction only switches pointers. All file I/O has already
// completed. Promotion changes both records in the same transaction.
function publish(changes: Array<{ id: string; prior?: Stored; next?: Row }>, source?: Stored) {
  return transact<void>('readwrite', (store, _done, fail) => {
    if (source) {
      const request = store.get(source.id)
      request.onsuccess = () => {
        if (token(request.result) !== token(source)) fail(new Error('stale'))
      }
    }
    const keys = store.getAllKeys()
    keys.onsuccess = () => {
      for (const { id, prior, next } of changes) {
        if (!prior && keys.result.some(key => String(key).toLowerCase() === id.toLowerCase())) {
          return fail(new DOMException('World ID already exists', 'ConstraintError'))
        }
        const request = store.get(id)
        request.onsuccess = () => {
          if (token(request.result) !== token(prior)) return fail(new Error('stale'))
          if (next) store.put(next)
          else store.delete(id)
        }
      }
    }
  })
}

async function recover(stored?: Stored) {
  if (!indexed(stored) || !stored.pending) return stored
  const { rollback, discardJournal } = await import('./workingDirectory')
  await rollback(stored.folder.root, stored.pending)
  const next = { ...stored, revision: crypto.randomUUID(), pending: undefined }
  await publish([{ id: stored.id, prior: stored, next }])
  await discardJournal(stored.folder.root, stored.pending)
  return next
}

async function hydrate(stored?: Stored): Promise<LocalProject | null> {
  if (!indexed(stored)) return stored ?? null
  if (stored.data) return loadPrivate(stored.data)
  const { readFolder } = await import('./workingDirectory')
  const project = await readFolder(stored.folder)
  if (project.id !== stored.id) throw new Error('changed')
  return { ...project, workingFolder: true }
}

export async function getProject(id: string) {
  const read = async () => {
    const row = await lookup(id)
    return indexed(row) && row.pending ? undefined : hydrate(row)
  }
  const locks = globalThis.navigator?.locks
  const result = await (locks ? locks.request(lockName, { mode: 'shared' }, read) : read())
  if (result !== undefined) return result
  return exclusive(async () => hydrate(await recover(await lookup(id))))
}

export function listProjects() {
  return transact<Stored[]>('readonly', (store, done) => {
    const request = store.getAll()
    request.onsuccess = () => done(request.result)
  }).then(projects => projects.map(row => indexed(row) ? row.catalog : catalog(row))
    .sort((left, right) => right.updatedAt - left.updatedAt))
}

function item(project: LocalProject, folder = false) {
  return { id: project.id, revision: crypto.randomUUID(), catalog: catalog(project, folder), history: !!project.history?.size }
}

async function save(project: LocalProject, prior?: Stored, extra?: Row, source?: Stored) {
  assertProjectCapacity(project)
  const { id } = project
  let next: Row | undefined
  let pending: Row | undefined
  try {
    if (indexed(prior) && prior.folder) {
      const { writeFolder } = await import('./workingDirectory')
      const folder = await writeFolder(prior.folder, project, async journal => {
        if (!prior.folder) throw new Error('stale')
        const row = { ...prior, revision: crypto.randomUUID(), pending: journal }
        await publish([{ id, prior, next: row }])
        pending = row
      })
      next = { ...item(project, true), folder }
    } else {
      next = { ...item(project), data: await stagePrivate({ ...project, workingFolder: undefined }, privateData(prior)) }
    }
    // A large private copy can take long enough for the original folder to change.
    if (indexed(source) && source.folder) await (await import('./workingDirectory')).checkFolder(source.folder)
    await publish([{ id, prior: pending ?? prior, next }, ...(extra ? [{ id: extra.id, next: extra }] : [])], source)
  } catch (error) {
    if (pending) await recover(pending)
    if (next?.data) await collectPrivate(next.data, privateData(prior))
    throw error
  }
  if (pending?.pending) await (await import('./workingDirectory')).discardJournal(pending.folder.root, pending.pending)
  await collectPrivate(privateData(prior), next.data)
}

export function previewFolder(root: FileSystemDirectoryHandle) {
  return exclusive(async () => {
    const prior = await lookup(root.name)
    if (indexed(prior) && prior.pending && await root.isSameEntry(prior.folder.root)) await recover(prior)
    return (await import('./workingDirectory')).inspectFolder(root)
  })
}

// Opening an existing folder can only replace its own handle. Switching from
// browser storage requires a freshly saved, checked copy of the reviewed revision.
export function connectFolder(root: FileSystemDirectoryHandle, from?: LocalProject, expected?: Map<string, Blob>) {
  return exclusive(async () => {
    if (!globalThis.navigator?.locks) throw new DOMException('Writer lock unavailable', 'NotAllowedError')
    const prior = await recover(await lookup(root.name))
    const { inspectFolder } = await import('./workingDirectory')
    const { project, folder } = await inspectFolder(root)
    if (expected) {
      const { sha256 } = await import('./projectIO')
      if (folder.hashes.size !== expected.size) throw new Error('changed')
      for (const [path, file] of expected) {
        if (folder.hashes.get(path) !== await sha256(file)) throw new Error('changed')
      }
    }
    if (from && project.id !== from.id) throw new Error('stale')
    if (prior) {
      if (from) {
        const current = await hydrate(prior)
        if (!expected || !current || copyRevision(current) !== copyRevision(from)) throw new Error('stale')
      } else if (!indexed(prior) || !prior.folder || !await root.isSameEntry(prior.folder.root)) {
        throw new DOMException('World ID already exists', 'ConstraintError')
      }
    }
    folder.refinementConditioning = from?.refinementConditioning
    await publish([{ id: project.id, prior, next: { ...item(project, true), folder } }])
    await collectPrivate(privateData(prior))
    return project.id
  })
}

export function projectIds() {
  return transact<string[]>('readonly', (store, done) => {
    const keys = store.getAllKeys()
    keys.onsuccess = () => done(keys.result.map(String))
  })
}

// The immutable row token also covers changes that leave the build timestamp intact.
export function readForCopy(id: string) {
  return exclusive(async () => {
    const row = await recover(await lookup(id))
    const source = await hydrate(row)
    if (!source?.creationSnapshot || source.published || id === 'earth') throw new Error('reference')
    return { source, revision: token(row)! }
  })
}

export function copyRevision(source: LocalProject) {
  // Document writes deliberately do not change the creation/build timestamp.
  return JSON.stringify([source.id, source.updatedAt, source.documentsUpdatedAt, source.build?.savedAt,
    source.creationSnapshot?.size, source.documents, source.layers.map(layer => layer.id)])
}

export async function addProject(project: LocalProject, reviewed?: { id: string; revision: string; storedRevision?: string; promotedBranch?: string }) {
  assertProjectCapacity(project)
  return exclusive(async () => {
    let reviewedSource: Stored | undefined
    if (reviewed) {
      const prior = await recover(await lookup(reviewed.id))
      reviewedSource = prior
      const source = await hydrate(prior)
      if (!source || copyRevision(source) !== reviewed.revision) throw new Error('stale')
      if (reviewed.storedRevision !== undefined && token(prior) !== reviewed.storedRevision) throw new Error('stale')
      if (reviewed.promotedBranch) {
        const branches = source.branches?.filter(b => b.name !== reviewed.promotedBranch)
        const extra = { ...item(project), data: await stagePrivate({ ...project, workingFolder: undefined }) }
        try {
          await save({ ...source, branches, updatedAt: Math.max(Date.now(), source.updatedAt + 1) }, prior, extra)
        } catch (error) {
          await collectPrivate(extra.data)
          throw error
        }
        return project.id
      }
    }
    await save(project, undefined, undefined, reviewedSource)
    return project.id
  })
}

export function updateProject(id: string, update: (project: LocalProject) => LocalProject, initial?: LocalProject) {
  return exclusive(async () => {
    const prior = await recover(await lookup(id))
    const current = await hydrate(prior) ?? initial
    if (!current) throw new Error('World is missing')
    if (initial && current.published !== initial.published) throw new Error('World identity conflict')
    const next = { ...update(current), updatedAt: Math.max(Date.now(), current.updatedAt + 1) }
    if (next.id !== id) throw new Error('World identity conflict')
    await save(next, prior)
  })
}

// Preserve the build revision when editing notes.
export function saveProjectNote(id: string, change: NoteChange) {
  return exclusive(async () => {
    const prior = await recover(await lookup(id))
    const current = await hydrate(prior)
    if (!current || current.published) throw new Error('Read-only world')
    const documents = changeNote(current.documents ?? {}, change)
    await save({ ...current, documents, documentsUpdatedAt: Date.now() }, prior)
  })
}

export function publishedWorld(id: string): LocalProject {
  return { id, name: id, published: true, updatedAt: Date.now(), layers: [] }
}

export function saveTemperatureDraft(worldId: string, draft: TemperatureDraft) {
  return updateProject(worldId, project => ({ ...project,
    temperatureDrafts: [draft, ...(project.temperatureDrafts ?? []).filter(item => item.id !== draft.id)],
  }), publishedWorld(worldId))
}

export async function saveBrowserClimateResult(worldId: string, trial: SavedBrowserEbm) {
  const initial = trial.metadata.surface.browser_heightmap ? undefined : publishedWorld(worldId)
  return updateProject(worldId, project => ({ ...project,
    climateTrials: [trial, ...(project.climateTrials ?? [])],
  }), initial)
}

export function deleteBrowserClimateResult(worldId: string, id: string) {
  return updateProject(worldId, project => ({ ...project,
    climateTrials: project.climateTrials?.filter(trial => trial.metadata.id !== id),
  }))
}

export async function restoreWorld(world: LocalProject) {
  if (!world.published) return addProject(world)
  await updateProject(world.id, (current) => {
    const existing = new Set(current.layers.map((layer) => layer.id))
    const imported = world.layers.some((layer) => existing.has(layer.id)) ? copyLayers(world) : world.layers
    const drafts = new Set(current.temperatureDrafts?.map(draft => draft.id))
    const incoming = world.temperatureDrafts?.map(draft => drafts.has(draft.id) ? { ...draft, id: crypto.randomUUID() } : draft)
    const trials = new Set(current.climateTrials?.map(trial => trial.metadata.id))
    const newTrials = world.climateTrials?.filter(trial => !trials.has(trial.metadata.id))
    return { ...current, layers: [...current.layers, ...imported],
      ...(newTrials?.length && { climateTrials: [...newTrials, ...(current.climateTrials ?? [])] }),
      ...(incoming?.length && { temperatureDrafts: [...incoming, ...(current.temperatureDrafts ?? [])] }) }
  }, publishedWorld(world.id))
  return world.id
}

function copyLayers(world: LocalProject): LocalProject['layers'] {
  const ids = new Map(world.layers.map((layer) => [layer.id, crypto.randomUUID()]))
  return world.layers.map((layer) => ({ ...layer, id: ids.get(layer.id)!,
    ...(layer.kind === 'elevation-result' && { sourceId: ids.get(layer.sourceId)! }) }))
}

export async function deleteProject(id: string) {
  await exclusive(async () => {
    const prior = await lookup(id)
    if (!prior) return
    if (indexed(prior) ? prior.pending || (!prior.folder && prior.history) : prior.history?.size) throw new Error('history_present')
    await publish([{ id, prior }])
    await collectPrivate(privateData(prior))
  })
  await discardTerrain(id)
}

/** Saved browser refinement products of one planet/branch, in storage order; the
 *  repository inspector and the delete endpoint share this ordering. */
export function browserRegionTiles(project: LocalProject | null | undefined, planet: string, branch: string | null, climateResult?: string) {
  if (!project) return []
  const out: { layer: import('./elevationProject').ElevationResult; source: import('./elevationProject').ElevationSource }[] = []
  for (const layer of project.layers) {
    if (layer.kind !== 'elevation-result') continue
    const source = elevationSourceOf(project.layers, layer)
    if (!source || source.location?.planet !== planet || (source.location.branch ?? null) !== (branch ?? null)) continue
    if (source.location.climateResult !== climateResult) continue
    out.push({ layer, source })
  }
  return out
}

// Keep existing formal keys intact. A colon cannot occur in a branch name.
export function refinementConditioningPrefix(planet: string, branch: string | null, climateResult?: string) {
  const scope = branch ?? ''
  return planet + '|' + scope + (climateResult ? ':' + encodeURIComponent(climateResult) : '') + '|'
}

export function refinementConditioningKey(planet: string, branch: string | null,
  window: { centerLat: number; centerLon: number; extentKmX: number; extentKmY?: number }, climateResult?: string) {
  const base = `${refinementConditioningPrefix(planet, branch, climateResult)}${window.centerLat},${window.centerLon},${window.extentKmX}`
  return window.extentKmY !== undefined && window.extentKmY !== window.extentKmX
    ? `${base},${window.extentKmY}`
    : base
}

export async function saveRefinementConditioning(worldId: string, record: RefinementConditioningRecord, browserWorld?: true) {
  const { branchBuild } = await import('./branchFiles')
  return updateProject(worldId, project => {
    // Check again under the write lock. A rebuild can finish during sampling.
    const expected = record.fingerprint?.buildRevision
    if (expected) {
      const [planet, branch] = record.key.split('|')
      if (browserBuildRevision(branchBuild(project, branch || null), planet) !== expected) throw new Error('stale')
    }
    return { ...project,
      refinementConditioning: [record, ...(project.refinementConditioning ?? []).filter(item => item.key !== record.key)] }
  }, browserWorld ? undefined : publishedWorld(worldId))
}

export function deleteProjectLayer(worldId: string, layerId: string) {
  return updateProject(worldId, (project) => removeProjectLayer(project, layerId))
}

export interface BrowserRegionSaveTarget {
  worldId: string
  planet: string
  branch: string | null
  climateResult?: string
  sourceName: string
  raster: ElevationRaster
  frame: ElevationFrame
  browserWorld?: boolean
}

/** Persist a browser refinement run as project layers so it survives reloads and
 *  shows up in the repository inspector, exactly like a saved regional map. */
export async function persistBrowserRegionResult(target: BrowserRegionSaveTarget, result: BrowserTerrainResult) {
  const input = { ...makeElevationSource(target.sourceName, target.raster, target.frame),
    location: { planet: target.planet, branch: target.branch, ...(target.climateResult && { climateResult: target.climateResult }) } }
  const output = makeElevationResult(target.sourceName, input.id, result)
  const initial = target.browserWorld ? undefined : publishedWorld(target.worldId)
  await updateProject(target.worldId, (world) => ({ ...world, layers: [...world.layers, input, output] }), initial)
  return output.id
}

export function removeProjectLayer(project: LocalProject, id: string): LocalProject {
  if (project.layers.some((layer) => layer.kind === 'elevation-result' && layer.sourceId === id)) throw new Error('Source is still in use')
  return { ...project, layers: project.layers.filter((layer) => layer.id !== id) }
}
