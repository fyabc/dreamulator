import { isWorldBranchName, type WorldBranch } from '../api/worldBranches'
import { decompressBounded, isPinFile, jsonBlob, readCreationSnapshot, sha256, writeCreationSnapshot } from './creationSnapshot'
import { record, type BrowserWorldBuild, type LocalProject } from './elevationProject'
import { BackupIntegrityError, checkBuild, readBackupJson } from './worldDataIntegrity'

export const layers = ['physics', 'chemistry', 'astronomy', 'geological', 'climate', 'ecology', 'civilization']
type StoredBuild = BrowserWorldBuild & { gzip?: Record<string, number> }

export type LocalBranch = WorldBranch & {
  fork_layer: string
  tags?: string[]
  parent: string | null
  created: string
  climate_source: 'engine' | 'gcm'
  inputs: Map<string, Blob>
  build?: StoredBuild
}

const invalid = (path: string): never => { throw new BackupIntegrityError('invalid', path) }
export function branchName(name: string) {
  return isWorldBranchName(name) && !/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(name)
}
export function branchChain(branches: LocalBranch[], name?: string | null) {
  const chain: LocalBranch[] = []
  while (name) {
    const branch = branches.find(b => b.name === name)
    if (!branch || chain.includes(branch)) return invalid('branches/' + name)
    chain.unshift(branch)
    name = branch.parent
  }
  return chain
}
export function metadata(b: LocalBranch) {
  return { name: b.name, parent: b.parent, fork_layer: b.fork_layer, created: b.created,
    description: b.description ?? '', climate_source: b.climate_source, ...(b.tags && { tags: b.tags }) }
}
export function inputLayer(path: string) {
  const layer = /^layers\/([a-z]+)\/input\/[a-zA-Z0-9_-]+\.yaml$/.exec(path)?.[1]
  if (path === 'browser-creation.json') return layers.indexOf('geological')
  if (isPinFile(path)) return layers.indexOf('climate')
  return layer ? layers.indexOf(layer) : -1
}
const planetFile = 'layers/geological/input/planets.yaml'

async function climatePaths() {
  const { parameterRegistry } = await import('../api/parameterRegistry')
  const allowed = new Map(parameterRegistry.filter(spec => spec.storage.file === planetFile &&
    spec.consumers.every(layer => layers.indexOf(layer) >= layers.indexOf('climate')))
    .map(spec => [spec.storage.path.slice(2).join('.'), spec.range]))
  allowed.set('atmosphere.composition.N2', { minimum: 0, maximum: 1 })
  return allowed
}

// A climate branch owns a full planets.yaml on disk. When an earlier input
// changes, refresh inherited fields before publishing the parent and children.
export async function inheritPlanetChanges(root: LocalProject, parent: string | null, archive: Blob, previous?: Blob) {
  const branches = root.branches ?? []
  const children = branches.filter(b => {
    if (b.fork_layer !== 'climate' || !b.inputs.has(planetFile) || b.name === parent) return false
    const chain = branchChain(branches, b.parent)
    const start = parent ? chain.findIndex(row => row.name === parent) : -1
    if (parent && start < 0) return false
    return !chain.slice(start + 1).some(row => row.inputs.has(planetFile) && row.fork_layer !== 'climate')
  })
  if (!children.length) return root.branches
  const base = (await readCreationSnapshot(archive)).files.get(planetFile)
  if (!base) return invalid(planetFile)
  if (previous) {
    const before = (await readCreationSnapshot(previous)).files.get(planetFile)
    if (before && await sha256(before) === await sha256(base)) return root.branches
  }
  const { parseDocument } = await import('yaml')
  const allowed = await climatePaths()
  const source = await base.text()
  const result = [...branches]
  for (const child of children) {
    const doc = parseDocument(source)
    const own = parseDocument(await child.inputs.get(planetFile)!.text())
    const planets = doc.toJS({ maxAliasCount: 0 }).planets
    const saved = own.toJS({ maxAliasCount: 0 }).planets
    if (doc.errors.length || own.errors.length || !Array.isArray(planets) || !Array.isArray(saved)) return invalid(planetFile)
    for (const [i, planet] of planets.entries()) {
      const index = saved.findIndex(item => item.id === planet.id)
      if (index < 0) continue
      for (const field of allowed.keys()) {
        const parts = field.split('.')
        const value = own.getIn(['planets', index, ...parts])
        const path = ['planets', i, ...parts]
        if (typeof value === 'number') doc.setIn(path, value)
        else if (value === undefined && doc.hasIn(path)) doc.deleteIn(path)
      }
    }
    const inputs = new Map(child.inputs)
    inputs.set(planetFile, new Blob([doc.toString()], { type: 'application/yaml' }))
    result[branches.indexOf(child)] = { ...child, inputs }
  }
  return result
}

// The CLI stores climate-only fields in planets.yaml. Compare all earlier inputs
// with the effective parent before accepting that file from a backup.
export async function checkPlanetOverrides(branches: LocalBranch[], base?: Blob) {
  const overrides = branches.filter(b => b.fork_layer === 'climate' && b.inputs.has(planetFile))
  if (!overrides.length) return
  const { parse } = await import('yaml')
  const { inParameterRange } = await import('../api/parameterRegistry')
  const allowed = await climatePaths()
  const projections = new Map<Blob, string>()
  async function protectedInputs(file?: Blob) {
    if (!file) return invalid(planetFile)
    const cached = projections.get(file)
    if (cached) return cached
    const document = parse(await file.text(), { maxAliasCount: 0 })
    if (!record(document) || !Array.isArray(document.planets) || !document.planets.length) return invalid(planetFile)
    for (const planet of document.planets) {
      if (!record(planet)) return invalid(planetFile)
      for (const [key, range] of allowed) {
        const path = key.split('.')
        const leaf = path.pop()!
        const parent = path.reduce<unknown>((node, name) => record(node) ? node[name] : null, planet)
        if (!record(parent) || !(leaf in parent)) continue
        const value = parent[leaf]
        if (typeof value === 'number' && inParameterRange(value, range)) delete parent[leaf]
      }
    }
    const text = JSON.stringify(document, (_, value) => record(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value)
    projections.set(file, text)
    return text
  }
  for (const branch of overrides) {
    const parent = branchChain(branches, branch.parent).reverse().find(b => b.inputs.has(planetFile))
    if (await protectedInputs(branch.inputs.get(planetFile)) !== await protectedInputs(parent?.inputs.get(planetFile) ?? base)) invalid(planetFile)
  }
}

export function checkBranches(branches: LocalBranch[]) {
  if (branches.length > 128) invalid('branches')
  const names = new Set<string>()
  for (const b of branches) {
    const from = layers.indexOf(b.fork_layer)
    if (!branchName(b.name) || names.has(b.name.toLowerCase()) || from < 0 ||
      (b.parent !== null && !branchName(b.parent)) || !Number.isFinite(Date.parse(b.created)) ||
      !['engine','gcm'].includes(b.climate_source) || (b.climate_source === 'gcm' && b.fork_layer !== 'climate')) invalid(b.name)
    const pins = [...b.inputs.keys()].filter(isPinFile)
    if (pins.length !== (b.climate_source === 'gcm' ? 2 : 0)) invalid(b.name)
    names.add(b.name.toLowerCase())
    branchChain(branches, b.name)
    for (const key of b.inputs.keys()) {
      if (key === planetFile && b.fork_layer === 'climate') continue
      if (inputLayer(key) < from) invalid(key)
    }
  }
}

// Resolve just the build without unpacking a creation snapshot or terrain files.
function inheritedBuild(root: LocalProject, chain: LocalBranch[]) {
  let build = root.build
  for (const b of chain) build = b.build ?? (b.inputs.size ? undefined : build)
  return build
}

export function branchBuild(root: LocalProject, name: string | null) {
  return inheritedBuild(root, branchChain(root.branches ?? [], name))
}

// Browser editors write complete input files. Never flatten overrides into the stored parent.
export async function branchView(root: LocalProject, name?: string | null, expand = true): Promise<LocalProject> {
  if (!name) return root
  if (root.published || !root.creationSnapshot) return invalid(name)
  const chain = branchChain(root.branches ?? [], name)
  let build = inheritedBuild(root, chain)
  let files: Map<string, Blob> | undefined
  for (const b of chain) {
    if (b.inputs.size) {
      files ??= (await readCreationSnapshot(root.creationSnapshot)).files
      for (const [key, value] of b.inputs) files.set(key, value)
    }
  }
  if (build && expand && build !== root.build) build = await expandBuild(build)
  const creationSnapshot = files ? await writeCreationSnapshot(root.id, files) : root.creationSnapshot
  return { ...root, creationSnapshot, build, branches: undefined, history: undefined }
}

export async function branchDelta(previous: Blob, next: Blob, prior = new Map<string, Blob>()) {
  const a = await readCreationSnapshot(previous), b = await readCreationSnapshot(next)
  if (a.id !== b.id || [...a.files.keys()].some(key => !b.files.has(key))) throw new Error('invalid_draft')
  const changed = new Map(prior)
  for (const [path, file] of b.files) {
    const before = a.files.get(path)
    if (before && before.size === file.size && await sha256(before) === await sha256(file)) continue
    if (inputLayer(path) < 0) throw new Error('invalid_draft')
    changed.set(path, file)
  }
  return changed
}

// Only the branch cache is compressed. Keep the native inputs and shared world files intact.
const compressible = (key: string) => key.endsWith('.npy') || key.endsWith('/settlements.json')

export async function branchProduct(build: StoredBuild | undefined, key: string) {
  const blob = build?.files.get(key)
  const size = build?.gzip?.[key]
  if (size === undefined) return blob
  if (!blob || !compressible(key) || !Number.isSafeInteger(size) || size <= 0 || size > 512 * 1024 ** 2) return invalid(key)
  const data = await decompressBounded(blob, size)
  return data.size === size ? data : invalid(key)
}

export async function expandBuild({ files, gzip, ...info }: StoredBuild): Promise<BrowserWorldBuild> {
  const products = new Map(files)
  for (const key of products.keys()) {
    if (gzip?.[key] !== undefined) products.set(key, (await branchProduct({ ...info, files, gzip }, key))!)
  }
  return { ...info, files: products }
}

// Share immutable blobs only after comparing their bytes. Replacing the base build
// keeps the old branch intact because its Map still owns the previous blobs.
export async function shareProducts(root: LocalProject, build: BrowserWorldBuild) {
  const products = new Map(build.files)
  const gzip: Record<string, number> = {}
  for (const [key, file] of products) {
    const base = root.build?.files.get(key)
    if (base && base.size === file.size && await sha256(base) === await sha256(file)) {
      products.set(key, base)
    } else if (compressible(key) && file.size > 65536 && file.size <= 512 * 1024 ** 2) {
      const packed = await new Response(file.stream().pipeThrough(new CompressionStream('gzip'))).blob()
      if (packed.size < file.size) {
        products.set(key, packed)
        gzip[key] = file.size
      }
    }
  }
  return { ...build, files: products, gzip }
}

export async function writeBranches(world: LocalProject, files: Map<string, Blob>) {
  if (!world.branches?.length) return
  if (world.published || !world.creationSnapshot) invalid('branches')
  checkBranches(world.branches)
  for (const b of world.branches) {
    const prefix = 'branches/' + b.name + '/'
    files.set(prefix + 'branch.yaml', jsonBlob(metadata(b)))
    for (const [key, file] of b.inputs) files.set(prefix + key, file)
    if (!b.build) continue
    await checkBuild(world.id, await expandBuild(b.build))
    const { files: products, ...info } = b.build
    const shared: string[] = []
    for (const [key, file] of products) {
      if (world.build?.files.get(key) === file) shared.push(key)
      else files.set(prefix + key, file)
    }
    files.set(prefix + 'build.json', jsonBlob({ ...info, shared }))
  }
}

export async function readBranches(world: string, names: unknown, files: Map<string, Blob>, base?: BrowserWorldBuild, inputs?: Blob | Map<string, Blob>) {
  if (!Array.isArray(names) || names.length > 128) return invalid('branches')
  const branches: LocalBranch[] = []
  for (const name of names) {
    if (typeof name !== 'string' || !branchName(name)) return invalid('branches')
    const prefix = 'branches/' + name + '/'
    const json = async (key: string) => {
      const file = files.get(prefix + key)
      if (!file || file.size > 16384) return invalid(prefix + key)
      files.delete(prefix + key)
      return readBackupJson(file, prefix + key)
    }
    const meta = await json('branch.yaml')
    if (!record(meta) || meta.name !== name || typeof meta.fork_layer !== 'string' ||
      typeof meta.created !== 'string' || typeof meta.description !== 'string' ||
      (meta.parent !== null && typeof meta.parent !== 'string') ||
      (meta.climate_source !== 'engine' && meta.climate_source !== 'gcm')) return invalid(prefix)
    if (meta.tags !== undefined && (!Array.isArray(meta.tags) || !meta.tags.every(tag => typeof tag === 'string'))) return invalid(prefix)
    const inputs = new Map<string, Blob>()
    const branch: LocalBranch = { name, parent: meta.parent, fork_layer: meta.fork_layer,
      created: meta.created, ...(meta.tags && { tags: meta.tags }), description: meta.description, climate_source: meta.climate_source, inputs }
    if (files.has(prefix + 'build.json')) {
      const data = await json('build.json')
      if (!record(data) || typeof data.inputHash !== 'string' || typeof data.savedAt !== 'string' || !record(data.maps)) return invalid(prefix)
      branch.build = { inputHash: data.inputHash, savedAt: data.savedAt, maps: data.maps as BrowserWorldBuild['maps'], files: new Map() }
      if (data.gzip !== undefined) {
        if (!record(data.gzip)) return invalid(prefix)
        branch.build.gzip = {}
        for (const [key, size] of Object.entries(data.gzip)) {
          if (!compressible(key) || typeof size !== 'number' || !files.has(prefix + key)) return invalid(prefix)
          branch.build.gzip[key] = size
        }
      }
      if (!Array.isArray(data.shared)) return invalid(prefix)
      for (const key of data.shared) {
        const file = typeof key === 'string' && base?.files.get(key)
        if (!file || branch.build.files.has(key) || files.has(prefix + key)) return invalid(prefix)
        branch.build.files.set(key, file)
      }
    }
    for (const [path, file] of files) {
      if (!path.startsWith(prefix)) continue
      const key = path.slice(prefix.length)
      if (inputLayer(key) >= 0) {
        if (!isPinFile(key)) {
          if (file.size > 4 * 2 ** 20) return invalid(path)
          const { parse } = await import('yaml')
          const doc = parse(await file.text(), { maxAliasCount: 0 })
          if (!record(doc) || '_inherit' in doc) return invalid(path)
        }
        inputs.set(key, file)
      } else if (branch.build && /^(build_profile\.json|layers\/[a-z]+\/derived\/[\w.-]+|maps\/[\w-]+\/[\w./-]+)$/.test(key)) {
        branch.build.files.set(key, file)
      } else return invalid(path)
      files.delete(path)
    }
    if (branch.climate_source === 'gcm') {
      const { climatePin, pinMetadata } = await import('./creationSnapshot')
      const file = inputs.get(climatePin), info = inputs.get(pinMetadata)
      if (!file || !info || info.size > 2 ** 20) return invalid(prefix)
      const stamp = await readBackupJson(info, prefix + pinMetadata)
      if (!record(stamp) || stamp.source !== 'ourwebeps' || stamp.sha256 !== await sha256(file)) invalid(prefix)
    }
    if (branch.build) await checkBuild(world, await expandBuild(branch.build))
    branches.push(branch)
  }
  checkBranches(branches)
  if (branches.some(b => b.fork_layer === 'climate' && b.inputs.has(planetFile))) {
    const baseFiles = inputs instanceof Blob ? (await readCreationSnapshot(inputs)).files : inputs
    await checkPlanetOverrides(branches, baseFiles?.get(planetFile))
  }
  return branches
}
