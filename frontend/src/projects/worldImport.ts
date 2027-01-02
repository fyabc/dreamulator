import { remainingStorage } from './projectIO'
import type { LocalBranch } from './branchFiles'
import { climatePin, pinMetadata, jsonBlob, readCreationSnapshot, sha256, writeCreationSnapshot } from './creationSnapshot'
import { assertProjectCapacity, projectBytes, record, type LocalProject } from './elevationProject'
import { heightmapCreationPath } from './heightmapWorld'
import { creationRules, isCreationTitle, isCreationWorldId, suggestCreationId, trimTitle } from './worldCreation'
import { BackupIntegrityError, readBackupJson } from './worldDataIntegrity'
import { addProject, copyRevision, getProject, projectIds } from './projectStore'
import type { CopyImpact } from './worldUpgrade'
import { browserBuildOrigin } from './buildOrigin'

export type CopyIdentity = { id: string; name: string }

export type ImportConflict = {
  incoming: LocalProject
  existing: LocalProject | null
  target: string
  published: boolean
  occupied: Set<string>
  incomingStale: boolean
  existingStale: boolean
}

async function stale(project: LocalProject | null) {
  if (!project?.build || !project.creationSnapshot) return false
  return project.build.inputHash !== await sha256(project.creationSnapshot)
}

export async function previewConflict(incoming: LocalProject, catalog: string[]): Promise<ImportConflict | null> {
  const ids = await projectIds()
  const matches = (id: string) => id.toLowerCase() === incoming.id.toLowerCase()
  const local = ids.find(matches)
  const published = catalog.find(matches)
  if (!incoming.published && !local && !published) return null
  const existing = local ? await getProject(local) : null
  // Attachments are scoped to an exact published world, including case.
  if (incoming.published && ((local && (!existing?.published || local !== incoming.id)) ||
      (published && published !== incoming.id))) throw new BackupIntegrityError('mismatch', 'world-data.json')
  return { incoming, existing, incomingStale: await stale(incoming), existingStale: await stale(existing),
    published: Boolean(published || existing?.published),
    target: local ?? published ?? incoming.id, occupied: new Set([...ids, ...catalog].map(id => id.toLowerCase())) }
}

export function suggestCopy(source: CopyIdentity, occupied: Set<string>, suffix: string): CopyIdentity {
  const base = suggestCreationId(source.id, 'world')
  for (let n = 1; ; n++) {
    const end = n === 1 ? '-copy' : '-copy-' + n
    const id = base.slice(0, creationRules.idMaxLength - end.length) + end
    if (occupied.has(id)) continue
    const tail = n === 1 ? suffix : suffix + ' ' + n
    const name = Array.from(source.name).slice(0, creationRules.titleMaxLength - Array.from(tail).length).join('').trimEnd()
    return { id, name: name + tail }
  }
}

function authored(source: LocalProject): LocalProject {
  if (!source.creationSnapshot || source.published) throw new Error('Missing build inputs')
  const { id, name, updatedAt, creationKind, creationSnapshot, documents } = source
  return { id, name, updatedAt, creationKind, creationSnapshot, documents,
    layers: source.layers.filter(layer => layer.kind === 'elevation-source').filter(layer => !layer.location?.branch).map(layer => {
      if (!layer.location?.climateResult) return layer
      // Keep the raw raster without referencing a trial left in the original.
      return { ...layer, location: { planet: layer.location.planet, branch: null } }
    }) }
}


export async function browserCopyImpact(source: LocalProject): Promise<CopyImpact> {
  return { bytes: projectBytes(authored(source)), available: await remainingStorage(),
    documents: Object.keys(source.documents ?? {}).filter(key => !key.includes('/trash/')).length,
    trials: source.climateTrials?.length ?? 0,
    regions: source.layers.filter(layer => layer.kind === 'elevation-result').length,
    cities: 0, branches: source.branches?.length ?? 0, merged: 0, origin: await browserBuildOrigin(source.build) }
}

export async function copyBuildInputs(source: LocalProject, identity: CopyIdentity) {
  return copyWorldBackup(authored(source), identity)
}

export async function saveReviewedCopy(source: LocalProject, identity: CopyIdentity, archive?: Blob) {
  const copy = await copyBuildInputs(source, identity)
  if (archive) copy.creationSnapshot = archive
  return publishReviewedCopy(source, copy)
}

export async function publishReviewedCopy(source: LocalProject, copy: LocalProject) {
  const available = await remainingStorage()
  if (projectBytes(copy) > (available ?? Infinity)) throw new Error('capacity')
  return addProject(copy, { id: source.id, revision: copyRevision(source) })
}

// Change only project identity. Planet names, entity IDs, layers and saved
// experiments are scoped to a project and must retain their internal links.
export async function copyWorldBackup(
  source: LocalProject, identity: CopyIdentity, promotion?: LocalBranch['climate_source'],
): Promise<LocalProject> {
  const { id } = identity
  const name = trimTitle(identity.name)
  if (source.published || id === source.id.toLowerCase() || !isCreationWorldId(id) || !isCreationTitle(name)) {
    throw new Error('Invalid copy identity')
  }
  const copy = { ...source, id, name, workingFolder: undefined, updatedAt: Date.now() }
  if (!source.creationSnapshot) return copy
  const snapshot = await readCreationSnapshot(source.creationSnapshot)
  const root = await snapshot.parse('world.yaml')
  if (snapshot.id !== source.id || root?.metadata?.name !== source.id) {
    throw new BackupIntegrityError('mismatch', 'world.yaml')
  }
  // A fixed climate belongs to its own branch. Never certify a build that used a parent's pin.
  const removedPin = promotion === 'engine' && snapshot.files.delete(climatePin)
  if (removedPin) snapshot.files.delete(pinMetadata)
  const originalWorld = snapshot.files.get('world.yaml')!
  root.metadata.name = id
  root.metadata.description = name
  snapshot.files.set('world.yaml', jsonBlob(root))
  if (snapshot.files.has(heightmapCreationPath)) {
    const creation = await snapshot.parse(heightmapCreationPath)
    snapshot.files.set(heightmapCreationPath, jsonBlob({ ...creation, id, title: name }))
  }
  copy.creationSnapshot = await writeCreationSnapshot(id, snapshot.files)
  if (source.build) {
    const files = new Map(source.build.files)
    const path = 'build_profile.json'
    const profile = await readBackupJson(files.get(path)!, path)
    if (!record(profile) || profile.world !== source.id) {
      throw new BackupIntegrityError('mismatch', path)
    }
    // A renamed world can reuse verified layers before a branch's temporary seed.
    // Only rebase the proof if it actually covered this configuration.
    const cache = profile.browser_cache
    if (record(cache) && cache.world === await sha256(originalWorld)) {
      cache.world = await sha256(snapshot.files.get('world.yaml')!)
    }
    files.set(path, jsonBlob({ ...profile, world: id, ...(promotion && { branch: null }) }))
    // A rename cannot make a stale build current.
    const inputHash = removedPin || await stale(source) ? source.build.inputHash : await sha256(copy.creationSnapshot)
    copy.build = { ...source.build, files, inputHash }
  }
  if (source.branches?.length) {
    const { branchView, shareProducts } = await import('./branchFiles')
    copy.branches = []
    for (const branch of source.branches) {
      const inputs = new Map(branch.inputs)
      if (inputs.has(heightmapCreationPath)) {
        const details = JSON.parse(await inputs.get(heightmapCreationPath)!.text())
        inputs.set(heightmapCreationPath, jsonBlob({ ...details, id, title: name }))
      }
      const view = branch.build ? await branchView(source, branch.name) : null
      const build = view ? (await copyWorldBackup(view, identity)).build : undefined
      copy.branches.push({ ...branch, inputs, build: build && await shareProducts(copy, build) })
    }
  }
  assertProjectCapacity(copy)
  return copy
}
