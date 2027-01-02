import type { LocalProject } from './elevationProject'
import { directoryFiles, type ReadOnlyFiles } from './projectReader'
import { DirectoryError, parts, prepareDirectory, restoreDirectory } from './projectDirectory'
import { sha256, writeChecked } from './projectIO'

type Root = FileSystemDirectoryHandle
type Digest = string | null
export type Folder = {
  root: Root
  hashes: Map<string, Digest>
  updatedAt: number
  documentsUpdatedAt?: number
  refinementConditioning?: LocalProject['refinementConditioning']
}
type Change = { path: string; before: Digest; after: Digest; backup: string }
export type Journal = { name: string; changes: Change[] }

async function digest(files: ReadOnlyFiles, path: string) {
  const file = await files.file(path)
  return file ? sha256(file) : null
}

function unchanged(value: unknown): asserts value {
  if (!value) throw new DirectoryError('changed')
}

export async function inspectFolder(root: Root) {
  const files = directoryFiles(root)
  const header = await digest(files, 'dreamulator-project.json')
  cache = undefined
  const restored = await restoreDirectory(root, true)
  const { project } = restored
  unchanged(root.name === project.id)
  const plan = await prepareDirectory(project)
  const hashes = new Map<string, Digest>()
  for (const [path, blob] of plan.files) {
    const hash = await digest(files, path)
    if (path === 'dreamulator-project.json') unchanged(hash === header)
    else if (restored.inputsOnly && path.startsWith('experiments/browser-project/')) unchanged(hash === null)
    else if (!(restored.inputsOnly && path === 'world.yaml') && !path.endsWith('/branch.yaml') &&
        !(path === 'experiments/browser-project/world-data.json' && project.branches?.length)) {
      unchanged(hash === await sha256(blob))
    }
    hashes.set(path, hash)
  }
  return { ...restored, folder: { root, hashes, updatedAt: project.updatedAt } as Folder }
}

// Reuse previously verified large immutable File snapshots within this tab.
// Explicit opens, replacement targets and recovery always read fresh handles.
let cache: { root: Root; files: Map<string, File> } | undefined
async function sessionFiles(root: Root) {
  if (!cache || !(root === cache.root || await root.isSameEntry?.(cache.root))) cache = { root, files: new Map() }
  const known = cache.files
  const disk = directoryFiles(root)
  return { ...disk, async file(path: string) {
    const value = await disk.file(path)
    if (typeof File === 'undefined' || !(value instanceof File) || value.size < 1024 ** 2) return value
    const prev = known.get(path)
    if (prev && prev.size === value.size && prev.lastModified === value.lastModified) return prev
    known.set(path, value)
    return value
  } }
}

export async function checkFolder(folder: Folder, files = directoryFiles(folder.root)) {
  for (const [path, hash] of folder.hashes) unchanged(await digest(files, path) === hash)
}

export async function readFolder(folder: Folder) {
  const files = await sessionFiles(folder.root)
  await checkFolder(folder, files)
  const { project } = await restoreDirectory(folder.root, true, files)
  return { ...project, updatedAt: folder.updatedAt, documentsUpdatedAt: folder.documentsUpdatedAt,
    refinementConditioning: folder.refinementConditioning }
}

async function parentOf(root: Root, path: string) {
  const segments = parts(path)
  const name = segments.pop()!
  let parent = root
  for (const segment of segments) parent = await parent.getDirectoryHandle(segment, { create: true })
  return { parent, name }
}

async function replace(root: Root, path: string, original: Digest, hash: Digest, blob?: Blob) {
  const { parent, name } = await parentOf(root, path)
  unchanged(await digest(directoryFiles(root), path) === original)
  if (!hash) return parent.removeEntry(name)
  unchanged(blob)
  const target = await parent.getFileHandle(name, { create: true })
  if (original === null) unchanged((await target.getFile()).size === 0)
  await writeChecked(target, blob, hash)
}

async function backupDir(root: Root, name: string, create = false) {
  const parent = await root.getDirectoryHandle('experiments', { create })
  return parent.getDirectoryHandle(name, { create })
}

// Paths and before/after hashes come solely from our IndexedDB transaction.
// Never replay a journal supplied by a downloaded directory.
export async function rollback(root: Root, journal: Journal) {
  const dir = await backupDir(root, journal.name)
  const files = directoryFiles(root)
  for (const { path, before, after, backup } of [...journal.changes].reverse()) {
    const current = await digest(files, path)
    if (current === before) continue
    unchanged(current === after || (!before && current === await sha256(new Blob())))
    const original = before ? await (await dir.getFileHandle(backup)).getFile() : undefined
    if (original) unchanged(await sha256(original) === before)
    await replace(root, path, current, before, original)
  }
}

export async function discardJournal(root: Root, journal: Journal) {
  try {
    const dir = await backupDir(root, journal.name)
    for (const { before, backup } of journal.changes) {
      if (before && await digest(directoryFiles(dir), backup) === before) await dir.removeEntry(backup)
    }
    await (await root.getDirectoryHandle('experiments')).removeEntry(journal.name)
  } catch { /* Preserve any unexpected files, or a backup whose permission expired. */ }
}

export async function writeFolder(folder: Folder, project: LocalProject, persist: (journal: Journal) => Promise<void>) {
  const { root, hashes } = folder
  const files = await sessionFiles(root)
  const plan = await prepareDirectory(project)
  const next = new Map<string, Digest>()
  const changes: Change[] = []
  // Remove obsolete managed files first. Descriptor and world.yaml are published last.
  const paths = [...[...hashes.keys()].filter(path => !plan.files.has(path)), ...plan.files.keys()]
  for (const path of paths) {
    const before = hashes.get(path) ?? null
    unchanged(await digest(files, path) === before)
    const source = plan.files.get(path)
    const after = source ? await sha256(source) : null
    if (after) next.set(path, after)
    if (before !== after) changes.push({ path, before, after, backup: String(changes.length) })
  }
  const journal = { name: 'browser-undo-' + crypto.randomUUID(), changes }
  const dir = await backupDir(root, journal.name, true)
  try {
    for (const { path, before, backup } of changes) {
      if (!before) continue
      const original = await files.file(path)
      unchanged(original)
      await writeChecked(await dir.getFileHandle(backup, { create: true }), original, before)
    }
    await persist(journal)
  } catch (error) {
    await discardJournal(root, journal)
    throw error
  }
  for (const { path, before, after } of changes) await replace(root, path, before, after, plan.files.get(path))
  const saved: Folder = { root, hashes: next, updatedAt: project.updatedAt,
    documentsUpdatedAt: project.documentsUpdatedAt, refinementConditioning: project.refinementConditioning }
  await checkFolder(saved, files)
  return saved
}
