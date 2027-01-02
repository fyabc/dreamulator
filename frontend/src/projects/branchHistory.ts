import { readBranches, branchChain } from './branchFiles'
import { sha256, writeCreationSnapshot } from './creationSnapshot'
import { record, type LocalProject } from './elevationProject'
import { inputPath } from './projectDirectory'
import { identifyNote, type SettingsFiles } from './settingFiles'
import { copyWorldBackup } from './worldImport'

const prefix = 'branch-history/'
const invalid = (): never => { throw new Error('history_invalid') }

export async function readHistory(files: Map<string, Blob>) {
  const history = new Map<string, Blob>()
  for (const [key, file] of files) {
    if (!key.startsWith(prefix)) continue
    const match = /^branch-history\/([a-f0-9]{64})\.(blob|json)$/.exec(key)
    if (!match || (match[2] === 'json' && file.size > 1024 ** 2) || await sha256(file) !== match[1]) invalid()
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
  for (const [path, ref] of Object.entries(recordData.files)) {
    if (!Array.isArray(ref) || typeof ref[0] !== 'string') return invalid()
    const blob = history.get(prefix + ref[0] + '.blob')
    if (!blob) return invalid()
    if (identifyNote(path)) documents[path] = await blob.text()
    else if (path.startsWith('branches/')) branchFiles.set(path, blob)
    else if (inputPath(path)) inputs.set(path, blob)
    else return invalid()
  }
  const config = inputs.get('world.yaml')
  if (!config) return invalid()
  const data = JSON.parse(await config.text())
  const id = data?.metadata?.name
  if (typeof id !== 'string') return invalid()
  const branches = await readBranches(id, recordData.chain, branchFiles, undefined, inputs)
  const chain = branchChain(branches, branches[branches.length - 1]?.name)
  if (branchFiles.size || chain.length !== branches.length || chain.some((b, i) => b !== branches[i] || b.build)) return invalid()
  return { id, documents, inputs, branches }
}

// Python validates and restores the native checkpoint in its disposable filesystem.
// Repackage only the verified inputs, keeping the browser's JSON-compatible world metadata.
export async function restoreCheckpoint(history: Map<string, Blob>, key: string, target: string) {
  const file = history.get(prefix + key + '.json')
  if (!file) return invalid()
  const { id, documents, inputs, branches } = await checkpoint(history, file)
  const root: LocalProject = { id, name: id, layers: [], documents, branches, updatedAt: Date.now(),
    creationKind: inputs.has('browser-creation.json') ? undefined : 'starter',
    creationSnapshot: await writeCreationSnapshot(id, inputs) }
  return copyWorldBackup(root, { id: target, name: target })
}
