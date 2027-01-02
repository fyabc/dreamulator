import { branchChain, branchView } from './branchFiles'
import { readCreationSnapshot, sha256 } from './creationSnapshot'
import { projectBytes } from './elevationProject'
import { addProject, copyRevision, readForCopy } from './projectStore'
import { browserCopyImpact, copyBuildInputs, copyWorldBackup } from './worldImport'
import type { CopyImpact } from './worldUpgrade'

export type CopyReview = CopyImpact & { revision: string }
export type CopyRequest = { name: string; title: string; full: boolean; revision: string }

async function prepare(id: string, branch: string | null, full: boolean) {
  if (branch && full) throw new Error('branch')
  const { source, revision: storedRevision } = await readForCopy(id)
  const snapshot = await readCreationSnapshot(source.creationSnapshot!)
  if ((await snapshot.parse('world.yaml')).reference_anchor) throw new Error('reference')
  const selected = await branchView(source, branch, false)
  if (branch) {
    const inherited = new Set(branchChain(source.branches ?? [], branch).map(item => item.name))
    selected.layers = source.layers.map(layer => {
      if (layer.kind !== 'elevation-source' || !layer.location?.branch || !inherited.has(layer.location.branch)) return layer
      return { ...layer, location: { planet: layer.location.planet, branch: null } }
    })
  }
  const revision = await sha256(new Blob([JSON.stringify([id, branch, full, storedRevision, copyRevision(source)])]))
  return { source, selected, revision, storedRevision }
}

export async function reviewProjectCopy(id: string, branch: string | null, full: boolean): Promise<CopyReview> {
  const { source, selected, revision } = await prepare(id, branch, full)
  const impact = await browserCopyImpact(selected)
  return { ...impact, bytes: full ? projectBytes(source) : impact.bytes, revision,
    branches: source.branches?.length ?? 0,
    trials: (source.climateTrials?.length ?? 0) + (source.temperatureDrafts?.length ?? 0) }
}

export async function createProjectCopy(id: string, branch: string | null, request: CopyRequest, published: string[]) {
  const { source, selected, revision, storedRevision } = await prepare(id, branch, request.full)
  if (request.revision !== revision) throw new Error('stale')
  if (published.some(name => name.toLowerCase() === request.name.toLowerCase())) throw new Error('exists')
  const target = { id: request.name, name: request.title }
  const copy = await (request.full ? copyWorldBackup : copyBuildInputs)(selected, target)
  return { id: await addProject(copy, { id, revision: copyRevision(source), storedRevision }) }
}
