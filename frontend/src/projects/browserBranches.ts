import type { BranchHistory, HistoryChange } from '../api/worldBranches'
import { branchChain, branchName, branchView, checkBranches, metadata, shareProducts, layers, type LocalBranch } from './branchFiles'
import { climatePin, jsonBlob, pinMetadata, readCreationSnapshot } from './creationSnapshot'
import type { LocalProject } from './elevationProject'
import { copyRevision, getProject, updateProject, addProject } from './projectStore'
import { browserBuildResources, scheduledBuild } from './runBrowserWorldBuild'
import { copyWorldBackup, type CopyIdentity } from './worldImport'
import { browserBuildOrigin } from './buildOrigin'

export async function authorProject(id: string) {
  const root = await getProject(id)
  if (!root?.creationSnapshot || root.published || root.id === 'earth') throw new Error('invalid_draft')
  return root
}

type Request = { name: string; parent: string | null; fork_layer: string; climate_source: string }
type Report = { branches: Omit<LocalBranch, 'inputs'>[]; errors: string[]; history: Map<string, Blob>; report: BranchHistory }
async function inspect(root: LocalProject, parameters?: Request, history?: object): Promise<Report> {
  if (parameters || history) checkBranches(root.branches ?? [])
  let files: Map<string, Blob>
  if (history && 'action' in history && history.action === 'pin') {
    const { checkpointFiles } = await import('./branchHistory')
    files = await checkpointFiles(root, 'branch' in history && typeof history.branch === 'string' ? history.branch : null)
  } else {
    files = (await readCreationSnapshot(root.creationSnapshot!)).files
    for (const b of root.branches ?? []) {
      if (!branchName(b.name)) throw new Error('invalid_branch')
      const prefix = 'branches/' + b.name + '/'
      files.set(prefix + 'branch.yaml', jsonBlob(metadata(b)))
      for (const [key, value] of b.inputs) files.set(prefix + key, value)
    }
  }
  if (history) for (const [path, file] of root.history ?? []) files.set(path, file)
  const worker = new Worker(new URL('./branchManager.worker.ts', import.meta.url), { type: 'module' })
  try {
    return await new Promise<Report>((resolve, reject) => {
      worker.onmessage = ({ data }) => data.error ? reject(new Error(data.error)) : resolve(data)
      worker.onerror = event => reject(new Error(event.message))
      worker.postMessage({ ...browserBuildResources(), id: root.id, files, history, parameters: parameters ?? null })
    })
  } finally { worker.terminate() }
}

export async function validateLocal(id: string) {
  const root = await authorProject(id)
  const { errors } = await inspect(root)
  if (!errors.length) {
    try { checkBranches(root.branches ?? []) }
    catch (error) { errors.push(String(error)) }
  }
  return { ok: errors.length === 0, errors }
}

export async function newBranch(root: LocalProject, name: string, fork_layer: string, parent: string | null,
  climate_source: LocalBranch['climate_source'] = 'engine') {
  if (!branchName(name) || !layers.includes(fork_layer)) throw new Error('invalid_draft')
  if (root.branches?.some(b => b.name.toLowerCase() === name.toLowerCase())) throw new Error('branch_exists')
  const view = await branchView(root, parent)
  if (view.build && (await browserBuildOrigin(view.build)).protected_operations?.includes('branch')) throw new Error('protected')
  const result = await inspect(root, { name, fork_layer, parent, climate_source })
  const info = result.branches.find(b => b.name === name)
  if (!info || result.errors.length) throw new Error(result.errors.join('\n') || 'invalid_draft')
  return { ...info, inputs: new Map<string, Blob>() } as LocalBranch
}

export async function commitBranches(root: LocalProject, branches: LocalBranch[], checkLock?: () => void) {
  checkBranches(branches)
  await updateProject(root.id, current => {
    checkLock?.()
    if (current.published || copyRevision(current) !== copyRevision(root)) throw new Error('stale')
    // One IndexedDB read gives the whole graph. Reuse that graph so shared blobs
    // retain identity across structured cloning and count only once.
    return { ...current, build: root.build, branches }
  })
}

export async function createLocalBranch(id: string, name: string, layer: string, parent: string | null) {
  const root = await authorProject(id)
  const row = await newBranch(root, name, layer, parent)
  await commitBranches(root, [...root.branches ?? [], row])
  return { name }
}

export async function removeLocalBranch(id: string, name: string, target?: CopyIdentity) {
  const root = await authorProject(id)
  const branches = root.branches ?? []
  const leaf = branchChain(branches, name).pop()
  if (!leaf || branches.some(b => b.parent === name)) throw new Error('dependent')
  if (root.temperatureDrafts?.some(t => t.branch === name) || root.layers.some(layer => 'location' in layer && layer.location?.branch === name) ||
      root.climateTrials?.some(t => t.metadata.branch === name)) throw new Error('dependent')
  const kept = branches.filter(b => b !== leaf)
  if (!target) return commitBranches(root, kept)
  const view = await branchView(root, name)
  if ((await browserBuildOrigin(view.build)).protected_operations?.includes('branch')) throw new Error('protected')
  if (leaf.climate_source === 'gcm' && (!leaf.inputs.has(climatePin) || !leaf.inputs.has(pinMetadata))) {
    throw new Error('invalid_draft')
  }
  const promoted = await copyWorldBackup({ ...view, history: undefined, layers: view.layers.filter(l => l.kind === 'elevation-source' && !l.location?.branch),
    climateTrials: undefined, temperatureDrafts: undefined, refinementConditioning: undefined }, target, leaf.climate_source)
  await addProject(promoted, { id, revision: copyRevision(root), promotedBranch: name })
}

export async function buildBranch(id: string, name: string, options: import('./browserSchedule').Schedule = {}) {
  const root = await authorProject(id)
  const { buildSource } = await import('./browserSchedule')
  const { startBrowserBuild } = await import('./browserBuildTask')
  const row = root.branches!.find(b => b.name === name)!
  let failure: unknown
  const ok = await startBrowserBuild(id, root.name + ' · ' + name, async (signal, progress) => {
    try {
      const { runtime, solver } = browserBuildResources()
      const source = await buildSource(root, name)
      const build = await scheduledBuild(source, runtime, solver, signal, progress, options)
      if (build === source.project.build) return build
      const shared = await shareProducts(root, build)
      signal.throwIfAborted()
      progress('saving')
      await commitBranches(root, root.branches!.map(b => b === row ? { ...b, build: shared } : b))
      return build
    } catch (error) {
      failure = error
      throw error
    }
  }, root.updatedAt, undefined, 'copy', { ...options, branch: name })
  if (!ok) throw failure ?? new Error('busy')
}

export async function localHistory(id: string, revision?: string, change?: HistoryChange) {
  const root = await authorProject(id)
  const { report, history } = await inspect(root, undefined, change ? { ...change, revision } : {})
  const { remainingStorage } = await import('./projectIO')
  report.available = await remainingStorage() ?? Infinity
  if (change?.action === 'restore') {
    const { restoreCheckpoint } = await import('./branchHistory')
    const copy = await restoreCheckpoint(history, change.checkpoint, change.target)
    await addProject(copy, { id, revision: copyRevision(root) })
  } else if (change) {
    await updateProject(id, current => {
      if (copyRevision(current) !== copyRevision(root)) throw new Error('stale')
      return { ...current, history }
    })
  }
  return report
}
