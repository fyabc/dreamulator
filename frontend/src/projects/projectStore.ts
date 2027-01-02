import { changeNote, type NoteChange } from './settingFiles'
import { discardTerrain } from './buildCheckpointStore'
import { worldOverviewPath } from './worldRoutes'
import { heightmapPlanet } from './heightmapWorld'
import { assertProjectCapacity, elevationSource as elevationSourceOf, hasProjectHeightmap, makeElevationResult,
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

export function getProject(id: string) {
  return transact<LocalProject | null>('readonly', (store, done) => {
    const request = store.get(id)
    request.onsuccess = () => done(request.result ?? null)
  })
}

export function listProjects() {
  return transact<LocalProject[]>('readonly', (store, done) => {
    const request = store.getAll()
    request.onsuccess = () => done(request.result)
  }).then((projects) => projects.map((project) => {
    const builtPlanet = project.build ? Object.keys(project.build.maps)[0] ?? null : null
    const mapPlanet = builtPlanet ?? (hasProjectHeightmap(project) ? heightmapPlanet : null)
    return { id: project.id, name: project.name, updatedAt: Math.max(project.updatedAt, project.documentsUpdatedAt ?? 0), published: project.published,
      branchable: !!project.creationSnapshot, layers: project.layers.length, bytes: projectBytes(project), hasMap: mapPlanet !== null, mapPlanet, builtPlanet }
  })
    .sort((left, right) => right.updatedAt - left.updatedAt))
}

export function projectIds() {
  return transact<string[]>('readonly', (store, done) => {
    const keys = store.getAllKeys()
    keys.onsuccess = () => done(keys.result.map(String))
  })
}

export function copyRevision(source: LocalProject) {
  // Document writes deliberately do not change the creation/build timestamp.
  return JSON.stringify([source.id, source.updatedAt, source.documentsUpdatedAt, source.build?.savedAt,
    source.creationSnapshot?.size, source.documents, source.layers.map(layer => layer.id)])
}

export async function addProject(project: LocalProject, reviewed?: { id: string; revision: string; promotedBranch?: string }) {
  assertProjectCapacity(project)
  // Recheck within the insert transaction. Another tab may have taken the ID
  // while the user was editing a copy name. Legacy project IDs allowed capitals.
  await transact<void>('readwrite', (store, _done, fail) => {
    if (reviewed) {
      const source = store.get(reviewed.id)
      source.onsuccess = () => {
        if (!source.result || copyRevision(source.result) !== reviewed.revision) fail(new Error('stale'))
        else if (reviewed.promotedBranch) {
          const branches = (source.result as LocalProject).branches?.filter(b => b.name !== reviewed.promotedBranch)
          store.put({ ...source.result, branches, updatedAt: Math.max(Date.now(), source.result.updatedAt + 1) })
        }
      }
    }
    const keys = store.getAllKeys()
    keys.onsuccess = () => {
      if (keys.result.some(id => String(id).toLowerCase() === project.id.toLowerCase())) {
        fail(new DOMException('World ID already exists', 'ConstraintError'))
        return
      }
      store.add(project)
    }
  })
  return project.id
}

export function updateProject(id: string, update: (project: LocalProject) => LocalProject, initial?: LocalProject) {
  return transact<void>('readwrite', (store, _done, fail) => {
    const request = store.get(id)
    request.onsuccess = () => {
      try {
        const current: LocalProject | undefined = request.result ?? initial
        if (!current) throw new Error('World is missing')
        if (initial && current.published !== initial.published) throw new Error('World identity conflict')
        const next = { ...update(current), updatedAt: Math.max(Date.now(), current.updatedAt + 1) }
        assertProjectCapacity(next)
        store.put(next)
      } catch (error) { fail(error) }
    }
  })
}

// Keep the creation/build revision stable. Read the latest project inside this transaction
// so a concurrent build or another tab's edits to different notes are retained.
export function saveProjectNote(id: string, change: NoteChange) {
  return transact<void>('readwrite', (store, _done, fail) => {
    const request = store.get(id)
    request.onsuccess = () => {
      try {
        const current: LocalProject | undefined = request.result
        if (!current || current.published) throw new Error('Read-only world')
        const documents = changeNote(current.documents ?? {}, change)
        const next = { ...current, documents, documentsUpdatedAt: Date.now() }
        assertProjectCapacity(next)
        store.put(next)
      } catch (error) { fail(error) }
    }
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
  await transact<void>('readwrite', (store, _done, fail) => {
    const read = store.get(id)
    read.onsuccess = () => {
      if (read.result?.history?.size) fail(new Error('history_present'))
      else store.delete(id)
    }
  })
  await discardTerrain(id)
}

/** Saved browser refinement products of one planet/branch, in storage order; the
 *  repository inspector and the delete endpoint share this ordering. */
export function browserRegionTiles(project: LocalProject | null | undefined, planet: string, branch: string | null) {
  if (!project) return []
  const out: { layer: import('./elevationProject').ElevationResult; source: import('./elevationProject').ElevationSource }[] = []
  for (const layer of project.layers) {
    if (layer.kind !== 'elevation-result') continue
    const source = elevationSourceOf(project.layers, layer)
    if (!source || source.location?.planet !== planet || (source.location.branch ?? null) !== (branch ?? null)) continue
    out.push({ layer, source })
  }
  return out
}

/** Identity of one prepared conditioning field: planet, branch and selection window. */
export function refinementConditioningKey(planet: string, branch: string | null,
  window: { centerLat: number; centerLon: number; extentKmX: number; extentKmY?: number }) {
  const base = `${planet}|${branch ?? ''}|${window.centerLat},${window.centerLon},${window.extentKmX}`
  return window.extentKmY !== undefined && window.extentKmY !== window.extentKmX
    ? `${base},${window.extentKmY}`
    : base
}

export function saveRefinementConditioning(worldId: string, record: RefinementConditioningRecord) {
  return updateProject(worldId, (project) => ({ ...project,
    refinementConditioning: [record, ...(project.refinementConditioning ?? []).filter((item) => item.key !== record.key)],
  }), publishedWorld(worldId))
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
