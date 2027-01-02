import { branchName, layers, metadata, readBranches } from './branchFiles'
import { identifyNote, maxNoteBytes, maxNotes, noteBytes, locations, type SettingsFiles } from './settingFiles'
import { parse } from 'yaml'
import { isPinFile, jsonBlob, maxSnapshotBytes, sha256, writeCreationSnapshot } from './creationSnapshot'
import { writeChecked } from './projectIO'
import { record, type LocalProject } from './elevationProject'
import type { ReadOnlyFiles } from './projectReader'
import { heightmapCreationPath, heightmapPlanet } from './heightmapWorld'
import { importWorldFiles, readAttachments, readWorldBackup, worldDataFiles } from './worldDataArchive'
import { BackupIntegrityError, maxIndexBytes, readBackupJson } from './worldDataIntegrity'
import { isCreationWorldId } from './worldCreation'

const descriptor = 'dreamulator-project.json'
const recovery = 'experiments/browser-project/'
const config = 'world.yaml'

type Picker = (options: { mode: 'read' | 'readwrite' }) => Promise<FileSystemDirectoryHandle>
export const folderPicker = () => (window as Window & { showDirectoryPicker?: Picker }).showDirectoryPicker?.bind(window)

export class DirectoryError extends Error {
  constructor(readonly code: 'occupied' | 'busy' | 'invalid' | 'incomplete' | 'changed' | 'large' | 'unsupported' | 'version') {
    super(code)
  }
}

function check(ok: unknown, reason: DirectoryError['code'] = 'invalid'): asserts ok {
  if (!ok) throw new DirectoryError(reason)
}

export function parts(path: string) {
  const names = path.split('/')
  if (identifyNote(path)) return names
  check(path.length <= 256 && names.length <= 32 && names.every(name =>
    /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(name) && !name.endsWith('.') &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)))
  return names
}

// Archive prefixes describe logical roles. Native files retain the Python paths.
// An outdated build remains recoverable but must never shadow current inputs.
function location(key: string, stale: boolean) {
  parts(key)
  if (identifyNote(key) || key.startsWith('branch-history/')) return key
  if (key.startsWith('branches/')) {
    const suffix = key.split('/').slice(2).join('/')
    return suffix === 'branch.yaml' || inputPath(suffix) ? key : recovery + key
  }
  if (key === config || /^(packs\/browser-|experiments\/(temperature|climate)\/)/.test(key)) return key
  if (['world-data.json', 'build.json', 'creation.tar.gz'].includes(key)) return recovery + key
  check(/^build\/(build_profile\.json|layers\/[a-z]+\/derived\/[\w.-]+|maps\/[\w-]+\/[\w./-]+)$/.test(key))
  return stale ? recovery + key : key.slice(6)
}

export function inputPath(key: string) {
  parts(key)
  return key === config || key === 'browser-creation.json' ||
    isPinFile(key) || /^layers\/[a-z]+\/input\/(?:[\w-]+\.yaml|source-artwork\.bin|elevation_sources\/[a-f0-9]{64}\.bin)$/.test(key) ||
    /^layers\/climate\/derived\/browser-temperature\/(metadata|temperature)\.json$/.test(key) ||
    /^maps\/[\w-]+\/(map\.yaml|terrain\/exchange\.png|elevation\.png)$/.test(key)
}

export async function prepareDirectory(project: LocalProject) {
  check(!project.published && project.creationSnapshot && isCreationWorldId(project.id), 'unsupported')
  parts(project.id)
  const { projectSources } = await import('./projectReader')
  const archive = await worldDataFiles(project)
  const { inputs, build, stale } = await projectSources(project, true)
  const files = new Map<string, Blob>()
  const names = new Set<string>()
  const put = (path: string, file: Blob) => {
    check(!names.has(path.toLowerCase()))
    names.add(path.toLowerCase())
    files.set(path, file)
  }
  for (const [path, file] of inputs.files) {
    check(inputPath(path))
    if (path !== config && !build?.files.has(path)) put(path, file)
  }
  const index = await readBackupJson(archive.get('checksums.json')!, 'checksums.json')
  for (const [key, file] of archive) {
    if (key !== 'checksums.json' && key !== config) put(location(key, stale), file)
  }
  const header = jsonBlob({ format: 1, id: project.id, generation: crypto.randomUUID(), stale, index })
  check(header.size <= 2 * maxIndexBytes, 'large')
  put(descriptor, header)
  put(config, inputs.files.get(config)!)
  const bytes = [...files.values()].reduce((total, file) => total + file.size, 0)
  return { id: project.id, name: project.name, files, bytes, stale, built: !!build }
}

export type DirectoryPlan = Awaited<ReturnType<typeof prepareDirectory>>

async function ensureAbsent(dir: FileSystemDirectoryHandle, name: string) {
  try {
    await dir.getFileHandle(name)
    throw new DirectoryError('occupied')
  } catch (e) {
    if (!(e instanceof DOMException && e.name === 'NotFoundError')) throw e
  }
}

async function writeFile(root: FileSystemDirectoryHandle, path: string, blob: Blob) {
  const names = parts(path)
  const leaf = names.pop()!
  let dir = root
  for (const name of names) dir = await dir.getDirectoryHandle(name, { create: true })
  await ensureAbsent(dir, leaf)
  const file = await dir.getFileHandle(leaf, { create: true })
  check((await file.getFile()).size === 0, 'occupied')
  await writeChecked(file, blob)
}

export async function saveDirectory(parent: FileSystemDirectoryHandle, plan: DirectoryPlan,
  progress: (count: number) => void = () => {}) {
  const write = async () => {
    check(isCreationWorldId(plan.id))
    if (parent.name !== plan.id) {
      await ensureAbsent(parent, config)
      await ensureAbsent(parent, descriptor)
    }
    const root = parent.name === plan.id ? parent : await parent.getDirectoryHandle(plan.id, { create: true })
    check(root.name === plan.id, 'occupied')
    check((await root.keys().next()).done, 'occupied')
    let done = 0
    // Publish world.yaml last. Never resume an interrupted write over existing files.
    for (const [path, blob] of plan.files) {
      if (path === config) continue
      await writeFile(root, path, blob)
      progress(++done)
    }
    await writeFile(root, config, plan.files.get(config)!)
    progress(++done)
    return root.name
  }
  if (!globalThis.navigator?.locks) return write()
  return navigator.locks.request('dreamulator-folder-' + plan.id, { ifAvailable: true }, lock => {
    check(lock, 'busy')
    return write()
  })
}

// Read a lazy slice. The private store detaches external files on import.
async function copyFile(files: ReadOnlyFiles, path: string, capacity: number, expected?: number) {
  const file = await files.file(path)
  if (!file) throw new BackupIntegrityError('missing', path)
  if (expected !== undefined) check(file.size === expected, 'changed')
  check(file.size <= capacity, 'large')
  return file
}

async function templateInputs(files: ReadOnlyFiles, root: Blob): Promise<LocalProject> {
  check(root.size <= 2 ** 20, 'large')
  const data = parse(await root.text(), { maxAliasCount: 0 })
  const id = data?.metadata?.name
  check(typeof id === 'string' && isCreationWorldId(id), 'unsupported')
  check(Array.isArray(data.planet_ids) && data.planet_ids.every((id: unknown) =>
    typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id)), 'unsupported')
  const inputs = new Map([[config, (await root.text()).trimStart().startsWith('{') ? root : jsonBlob(data)]])
  const heightmap = await files.file(heightmapCreationPath)
  let available = maxSnapshotBytes - root.size
  async function add(path: string) {
    check(inputPath(path) && inputs.size < 48, 'unsupported')
    const file = await copyFile(files, path, available)
    available -= file.size
    inputs.set(path, file)
  }
  if (heightmap) {
    await add(heightmapCreationPath)
    const settings = await readBackupJson(heightmap, heightmapCreationPath)
    const threshold = record(settings) && record(settings.mapping) && settings.mapping.mode === 'threshold'
    const elevation = threshold ? ['maps/' + heightmapPlanet + '/terrain/exchange.png', 'maps/' + heightmapPlanet + '/elevation.png'] : []
    for (const path of ['maps/' + heightmapPlanet + '/map.yaml', ...elevation,
      'layers/climate/derived/browser-temperature/metadata.json',
      'layers/climate/derived/browser-temperature/temperature.json']) {
      if (await files.file(path)) await add(path)
    }
  }
  for await (const layer of files.names('layers', 'directory')) {
    check(/^[a-z]+$/.test(layer), 'unsupported')
    const dir = 'layers/' + layer + '/input'
    for await (const name of files.names(dir, 'directory')) {
      check(heightmap && layer === 'geological' && name === 'elevation_sources', 'unsupported')
      const sources = dir + '/' + name
      for await (const leaf of files.names(sources, 'file')) await add(sources + '/' + leaf)
    }
    for await (const name of files.names(dir, 'file')) {
      if (name.startsWith('.') || identifyNote(dir + '/' + name)) continue
      const path = dir + '/' + name
      await add(path)
    }
  }
  const snapshot = await writeCreationSnapshot(id, inputs)
  const project = await readWorldBackup(new File([snapshot], 'creation.tar.gz'))
    .catch(() => { throw new DirectoryError('unsupported') })
  const documents = await readNotes(files)
  if (Object.keys(documents).length) project.documents = documents
  await readPortableAttachments(files, project)
  return project
}

// A CLI-restored project has no browser index. Only read portable experiment
// and pack paths. Native compute caches and unrelated files stay on disk.
async function readPortableAttachments(files: ReadOnlyFiles, project: LocalProject) {
  const entries = new Map<string, Blob>()
  const sources: string[] = [], results: string[] = [], trials: string[] = [], drafts: string[] = []
  const id = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
  const add = async (path: string) => {
    const file = await files.file(path)
    if (file) entries.set(path, file)
    return file
  }
  for await (const key of files.names('experiments/climate', 'directory')) {
    if (!id.test(key)) continue
    trials.push(key)
    for (const name of ['result.json', 'mesh', 'monthly', 'yearly', 'elevation', 'terrain']) {
      await add('experiments/climate/' + key + '/' + name)
    }
  }
  for await (const name of files.names('experiments/temperature', 'file')) {
    const key = name.replace(/\.(json|f32)$/, '')
    if (!id.test(key) || key === name) continue
    if (!drafts.includes(key)) drafts.push(key)
    await add('experiments/temperature/' + name)
  }
  for await (const dir of files.names('packs', 'directory')) {
    if (!dir.startsWith('browser-') || !id.test(dir.slice(8))) continue
    const path = 'packs/' + dir + '/input/'
    const meta = await add(path + 'meta.json')
    check(meta && meta.size <= 16384)
    const value = await readBackupJson(meta, path + 'meta.json')
    check(record(value) && record(value.browser))
    const group = value.browser.kind === 'elevation-source' ? sources : results
    group.push(dir.slice(8))
    await add(path + 'height.meters.npy')
    await add(path + 'original.png')
  }
  const data = await readAttachments({ id: project.id, layers: [...sources, ...results],
    climate_trials: trials, temperature_drafts: drafts }, entries)
  check(!entries.size)
  project.layers = data.layers
  if (trials.length) project.climateTrials = data.climateTrials
  if (drafts.length) project.temperatureDrafts = data.temperatureDrafts
}

async function readNotes(files: ReadOnlyFiles) {
  const documents: SettingsFiles = {}
  let remaining = 16 * maxNoteBytes
  for (const { folder } of locations) {
    for await (const name of files.names(folder, 'file')) {
      const path = folder + '/' + name
      if (!identifyNote(path)) continue
      check(Object.keys(documents).length < maxNotes, 'invalid')
      const file = await copyFile(files, path, Math.min(maxNoteBytes, remaining))
      documents[path] = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer())
      remaining -= file.size
    }
  }
  noteBytes(documents)
  return documents
}

// A native CLI branch can be added while the browser has the project closed.
// Validate its inputs and ancestry with the same reader as a portable backup.
async function readNativeAdditions(files: ReadOnlyFiles, project: LocalProject) {
  function unchanged(value: unknown): asserts value { check(value, 'changed') }
  if (!project.history) {
    const history = new Map<string, Blob>()
    for await (const name of files.names('branch-history', 'file')) {
      if (!/^[a-f0-9]{64}\.(blob|json)$/.test(name)) continue
      const path = 'branch-history/' + name
      const data = await files.file(path)
      unchanged(data && history.size < 4096)
      history.set(path, data)
    }
    if (history.size) project.history = await (await import('./branchHistory')).readHistory(history)
  }
  const entries = new Map<string, Blob>()
  const branches = project.branches ?? []
  const names = branches.map(b => b.name)
  for (const b of branches) {
    const prefix = 'branches/' + b.name + '/'
    entries.set(prefix + 'branch.yaml', jsonBlob(metadata(b)))
    for (const [key, file] of b.inputs) entries.set(prefix + key, file)
  }
  for await (const name of files.names('branches', 'directory')) {
    if (names.includes(name)) continue
    const prefix = 'branches/' + name + '/'
    const info = await files.file(prefix + 'branch.yaml')
    if (!info) continue
    unchanged(branchName(name) && info.size <= 16384 && names.length < 128)
    const value = parse(await info.text(), { maxAliasCount: 0 })
    unchanged(value && value.name === name)
    entries.set(prefix + 'branch.yaml', jsonBlob({ description: '', parent: null, climate_source: 'engine', ...value }))
    names.push(name)
    const creation = await files.file(prefix + 'browser-creation.json')
    if (creation) entries.set(prefix + 'browser-creation.json', creation)
    let available = maxSnapshotBytes - (creation?.size ?? 0)
    unchanged(available >= 0)
    for (const layer of layers) {
      const dir = prefix + 'layers/' + layer + '/input'
      for await (const leaf of files.names(dir, 'file')) {
        if (leaf.startsWith('.')) continue
        const path = dir + '/' + leaf
        const file = await files.file(path)
        unchanged(file && file.size <= available && entries.size < 4096)
        available -= file.size
        entries.set(path, file)
      }
      for await (const child of files.names(dir, 'directory')) {
        if (child) throw new DirectoryError('unsupported')
      }
    }
  }
  if (names.length > branches.length) {
    const validated = await readBranches(project.id, names, entries, undefined, project.creationSnapshot)
    project.branches = [...branches, ...validated.slice(branches.length)]
  }
}

export async function restoreDirectory(handle: FileSystemDirectoryHandle, working = false, source?: ReadOnlyFiles) {
  const { directoryFiles, projectSources } = await import('./projectReader')
  const files = source ?? directoryFiles(handle)
  const header = await files.file(descriptor)
  const world = await files.file(config)
  check(world?.size, 'incomplete')
  if (!header) {
    check(!await files.file(recovery + 'world-data.json'), 'incomplete')
    const project = await templateInputs(files, world)
    await readNativeAdditions(files, project)
    const { restorePortableBuilds } = await import('./portableBuild')
    await restorePortableBuilds(files, project)
    return { project, inputsOnly: !project.build, native: true, stale: false }
  }
  check(header.size <= 2 * maxIndexBytes, 'large')
  const fingerprint = await sha256(header)
  const meta = await readBackupJson(header, descriptor)
  check(record(meta) && meta.format === 1, 'version')
  check(typeof meta.id === 'string' && isCreationWorldId(meta.id) && typeof meta.stale === 'boolean' &&
    typeof meta.generation === 'string' && record(meta.index) && Array.isArray(meta.index.entries))
  // Native editors may add, remove or revise Markdown notes. Explicit working
  // folder opens take these from disk. Independent restores verify the exact backup.
  const entries = working ? meta.index.entries.filter(entry =>
    !(record(entry) && typeof entry.path === 'string' && identifyNote(entry.path))) : meta.index.entries
  const archive = new Map<string, Blob>([['checksums.json', jsonBlob({ ...meta.index, entries })]])
  let remaining = Number.MAX_SAFE_INTEGER
  for (const entry of entries) {
    check(record(entry) && typeof entry.path === 'string' && !archive.has(entry.path))
    const path = location(entry.path, meta.stale)
    check(typeof entry.bytes === 'number' && Number.isSafeInteger(entry.bytes) && entry.bytes >= 0)
    const blob = await copyFile(files, path, remaining, entry.bytes)
    remaining -= blob.size
    archive.set(entry.path, blob)
  }
  const project = await importWorldFiles(archive)
  if (working) {
    project.documents = await readNotes(files)
    await readNativeAdditions(files, project)
  }
  check(project.id === meta.id && project.creationSnapshot && !project.published)
  const { inputs, build, stale } = await projectSources(project, true)
  check(stale === meta.stale, 'changed')
  for (const [path, original] of inputs.files) {
    check(inputPath(path))
    if (build?.files.has(path)) continue
    const current = await files.file(path)
    check(current && current.size === original.size && await sha256(current) === await sha256(original), 'changed')
  }
  const latest = await files.file(descriptor)
  check(latest && latest.size === header.size && await sha256(latest) === fingerprint, 'changed')
  return { project, inputsOnly: false, stale }
}
