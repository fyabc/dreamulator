import { readBranches, branchChain, expandBuild, metadata } from './branchFiles'
import { jsonBlob, readCreationSnapshot, sha256, writeCreationSnapshot } from './creationSnapshot'
import { record, type LocalProject } from './elevationProject'
import { inputPath } from './projectDirectory'
import { identifyNote, type SettingsFiles } from './settingFiles'
import { copyWorldBackup } from './worldImport'
import { checkBuild } from './worldDataIntegrity'
import { readStoredBuild } from './worldDataArchive'

const prefix = 'branch-history/'
const invalid = (): never => { throw new Error('history_invalid') }

// Keep inputs in archive order so an unchanged snapshot retains its input hash.
// Branch products use ordinary, expanded file bytes. The history index shares
// equal files by digest, including files shared with the base build.
export async function checkpointFiles(root: LocalProject, branch: string | null) {
  const { files } = await readCreationSnapshot(root.creationSnapshot!)
  for (const [path, text] of Object.entries(root.documents ?? {})) files.set(path, new Blob([text]))
  if (root.build) {
    await checkBuild(root.id, root.build)
    const { files: products, ...info } = root.build
    files.set('build.json', jsonBlob(info))
    for (const [key, file] of products) files.set('build/' + key, file)
  }
  for (const row of branchChain(root.branches ?? [], branch)) {
    const folder = 'branches/' + row.name + '/'
    files.set(folder + 'branch.yaml', jsonBlob(metadata(row)))
    for (const [key, file] of row.inputs) files.set(folder + key, file)
    if (!row.build) continue
    const build = await expandBuild(row.build)
    await checkBuild(root.id, build)
    const { files: products, ...info } = build
    files.set(folder + 'build.json', jsonBlob({ ...info, shared: [] }))
    for (const [key, file] of products) files.set(folder + key, file)
  }
  return files
}

export async function readHistory(files: Map<string, Blob>) {
  const history = new Map<string, Blob>()
  for (const [key, file] of files) {
    if (!key.startsWith(prefix)) continue
    const match = /^branch-history\/([a-f0-9]{64})\.(blob|json)$/.exec(key)
    if (!match || (match[2] === 'json' && file.size > 32 * 1024 ** 2) || await sha256(file) !== match[1]) invalid()
    history.set(key, file)
    files.delete(key)
  }
  for (const [key, file] of history) if (key.endsWith('.json')) await checkpoint(history, file)
  return history
}

async function checkpoint(history: Map<string, Blob>, file: Blob) {
  const recordData: unknown = JSON.parse(await file.text())
  if (!record(recordData) || recordData.version !== 1 || !Array.isArray(recordData.chain) || !record(recordData.files)) return invalid()
  const inputs = new Map<string, Blob>(), branchFiles = new Map<string, Blob>()
  const documents: SettingsFiles = {}
  const products = new Map<string, Blob>()
  for (const [path, ref] of Object.entries(recordData.files)) {
    if (!Array.isArray(ref) || typeof ref[0] !== 'string') return invalid()
    const blob = history.get(prefix + ref[0] + '.blob')
    if (!blob || await sha256(blob) !== ref[0]) return invalid()
    if (identifyNote(path)) documents[path] = await blob.text()
    else if (path.startsWith('branches/')) branchFiles.set(path, blob)
    else if (path === 'build.json' || path.startsWith('build/')) products.set(path, blob)
    else if (inputPath(path)) inputs.set(path, blob)
    else return invalid()
  }
  const config = inputs.get('world.yaml')
  if (!config) return invalid()
  const data = JSON.parse(await config.text())
  const id = data?.metadata?.name
  if (typeof id !== 'string') return invalid()
  const header = products.get('build.json')
  products.delete('build.json')
  const build = header ? await readStoredBuild(id, JSON.parse(await header.text()), products) : undefined
  if (products.size) return invalid()
  const branches = await readBranches(id, recordData.chain, branchFiles, build, inputs)
  const chain = branchChain(branches, branches[branches.length - 1]?.name)
  if (branchFiles.size || chain.length !== branches.length || chain.some((b, i) => b !== branches[i])) return invalid()
  return { id, documents, inputs, branches, build }
}

// Restore a verified independent project. Older input-only checkpoints remain buildable.
export async function restoreCheckpoint(history: Map<string, Blob>, key: string, target: string) {
  const file = history.get(prefix + key + '.json')
  if (!file || await sha256(file) !== key) return invalid()
  const { id, documents, inputs, branches, build } = await checkpoint(history, file)
  const root: LocalProject = { id, name: id, layers: [], documents, branches, build, updatedAt: Date.now(),
    creationKind: inputs.has('browser-creation.json') ? undefined : 'starter',
    creationSnapshot: await writeCreationSnapshot(id, inputs) }
  return copyWorldBackup(root, { id: target, name: target })
}
