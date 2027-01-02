import { identifyNote, maxNoteBytes, type SettingsFiles } from './settingFiles'
import { assertProjectCapacity, importProject, readElevationLayers, record,
  type BrowserWorldBuild, type ElevationSource, type LocalProject, type ProjectLayer } from './elevationProject'
import { maxTemperatureDrafts, restoreTemperatureDraft } from '../playground/temperatureDraft'
import { browserClimateAssets, maxBrowserClimateTrials } from '../api/climateTrials'
import { restoreBrowserEbm } from '../playground/savedBrowserEbm'
import { downloadBlob } from '../utils/downloadBlob'
import { addChecksums, BackupIntegrityError, checkBuild, readBackupJson, verifyChecksums } from './worldDataIntegrity'

const currentVersion = 2
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
const blockSize = 512
const maxMetadata = 16 * 1024
const worldId = /^[a-zA-Z0-9_-]{1,100}$/
const layerId = /^[a-f0-9-]{36}$/
const archivePath = /^[a-zA-Z0-9_./-]{1,100}$/
const maxFiles = 4096

function tarHeader(path: string, bytes: number) {
  // The USTAR size field is eleven octal digits per member.
  if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes >= 8 ** 11) throw new Error('Invalid TAR member size')
  const header = new Uint8Array(blockSize)
  const split = encoder.encode(path).length > 100 ? path.lastIndexOf('/') : -1
  const name = encoder.encode(path.slice(split + 1))
  const prefix = encoder.encode(split < 0 ? '' : path.slice(0, split))
  if (name.length > 100 || prefix.length > 155) throw new Error('World archive path is too long')
  header.set(name)
  header.set(prefix, 345)
  header.set(encoder.encode('0000644\0'), 100)
  header.set(encoder.encode('0000000\0' + '0000000\0'), 108)
  header.set(encoder.encode(bytes.toString(8).padStart(11, '0') + '\0'), 124)
  header.set(encoder.encode('00000000000\0'), 136)
  header.fill(32, 148, 156)
  header[156] = 48
  header.set(encoder.encode('ustar\x0000'), 257)
  const checksum = header.reduce((sum, byte) => sum + byte, 0)
  header.set(encoder.encode(checksum.toString(8).padStart(6, '0') + '\0 '), 148)
  return header
}

export function writeTar(files: Map<string, Blob>) {
  const parts: BlobPart[] = []
  for (const [path, blob] of files) {
    parts.push(tarHeader(path, blob.size), blob, new Uint8Array((blockSize - blob.size % blockSize) % blockSize))
  }
  return new Blob([...parts, new Uint8Array(2 * blockSize)], { type: 'application/x-tar' })
}

export async function readTar(file: Blob, allowPrefix = false, creation = false) {
  if (file.size < 3 * blockSize || !Number.isSafeInteger(file.size) || file.size % blockSize) throw new Error('Invalid world archive size')
  const files = new Map<string, Blob>()
  let extended = false
  let longPath: string | undefined
  for (let offset = 0; offset + 2 * blockSize <= file.size;) {
    const header = new Uint8Array(await file.slice(offset, offset + blockSize).arrayBuffer())
    if (header.every((byte) => byte === 0)) {
      // Python's tar writer pads a complete archive to a 20-block record.
      const padding = file.size - offset - 2 * blockSize
      if (extended || padding > (creation ? 19 * blockSize : 0)) throw new Error('Invalid archive end')
      const tail = new Uint8Array(await file.slice(offset + blockSize).arrayBuffer())
      if (tail.some((byte) => byte !== 0)) throw new Error('Invalid archive end')
      return files
    }
    const field = (start: number, length: number) => decoder.decode(header.subarray(start, start + length)).split('\0')[0].trim()
    const prefix = field(345, 155)
    const path = longPath ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100))
    const size = field(124, 12)
    const checksum = field(148, 8)
    const validChecksum = /^[0-7]{1,7}$/.test(checksum) &&
      parseInt(checksum, 8) === header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0)
    if (creation && !extended && header[156] === 120 && path === '././@PaxHeader') {
      // Accept only the two records emitted for CLI input snapshots. An
      // extended name still passes all regular path and duplicate checks.
      const length = parseInt(size, 8)
      if (!validChecksum || !/^[0-7]{1,11}$/.test(size) || !length || length > blockSize ||
          field(257, 6) !== 'ustar') throw new Error('Invalid snapshot metadata')
      const records = decoder.decode(await file.slice(offset + blockSize, offset + blockSize + length).arrayBuffer())
      if (!records.endsWith('\n')) throw new Error('Invalid snapshot metadata')
      const keys = new Set<string>()
      for (const line of records.slice(0, -1).split('\n')) {
        const match = /^(\d+) (mtime|path)=(.+)$/.exec(line)
        if (!match || Number(match[1]) !== encoder.encode(line).length + 1 || keys.has(match[2])) {
          throw new Error('Invalid snapshot metadata')
        }
        keys.add(match[2])
        if (match[2] === 'path') longPath = match[3]
        else if (!/^-?\d+(\.\d+)?$/.test(match[3])) throw new Error('Invalid snapshot time')
      }
      extended = true
      offset += 2 * blockSize
      continue
    }
    longPath = undefined
    extended = false
    const document = identifyNote(path)
    const branchPath = /^branches\/[A-Za-z0-9_-]+\/[a-zA-Z0-9_./-]+$/.test(path) && path.length <= 256
    if (files.size >= maxFiles || (!document && !branchPath && !(allowPrefix ? /^[a-zA-Z0-9_./-]{1,256}$/ : archivePath).test(path)) ||
      path.split('/').some((part) => !part || part === '.' || part === '..') ||
      files.has(path) || header[156] !== 48 || field(257, 6) !== 'ustar' || (!allowPrefix && !document && !branchPath && header.subarray(345, 500).some(Boolean)) ||
      !/^[0-7]{1,11}$/.test(size) || !validChecksum) {
      throw new Error('Invalid world archive entry')
    }
    const start = offset + blockSize
    const bytes = parseInt(size, 8)
    offset = start + Math.ceil(bytes / blockSize) * blockSize
    if (offset > file.size - 2 * blockSize) throw new Error('Incomplete world archive')
    files.set(path, file.slice(start, start + bytes))
  }
  throw new Error('Incomplete world archive')
}

const packPath = (id: string) => `packs/browser-${id}/input`

function npyHeader(width: number, height: number) {
  const header = `{'descr': '<f4', 'fortran_order': False, 'shape': (${height}, ${width}), }`.padEnd(117) + '\n'
  const bytes = new Uint8Array(128)
  bytes.set([0x93, 78, 85, 77, 80, 89, 1, 0, 118, 0])
  bytes.set(encoder.encode(header), 10)
  return bytes
}

function layerMetadata(world: LocalProject, layer: ProjectLayer, source: ElevationSource) {
  const { window, min, max, sea, sourceStepKm } = source.frame
  const { extentKmX, extentKmY } = window
  return {
    pack_version: 4, center_lat: window.centerLat, center_lon: window.centerLon,
    projection: window.projection, span_km: extentKmX, radius_km: window.radiusKm,
    extent_km: { x: extentKmX, y: extentKmY }, grid: { w: layer.width, h: layer.height },
    km_per_px: { x: extentKmX / layer.width, y: extentKmY / layer.height },
    sea_level_m: sea, elevation_m_global: [min, max], height_gaea_png_range_m: [min, max], climate: {},
    source: { kind: 'external-heightmap', world: world.id,
      planet: source.location?.planet ?? null, branch: source.location?.branch ?? null, climate_result: source.location?.climateResult },
    browser: {
      name: layer.name, kind: layer.kind,
      ...(layer.kind === 'elevation-source' ? { source_step_km: sourceStepKm,
        ...(layer.original && { original: { name: layer.original.name, bytes: layer.original.data.size } }) }
        : { source_id: layer.sourceId, settings: layer.settings }),
    },
  }
}

export async function exportWorldData(world: LocalProject) {
  return writeTar(await worldDataFiles(world))
}

export async function worldDataFiles(world: LocalProject) {
  assertProjectCapacity(world)
  if (!worldId.test(world.id)) throw new Error('Invalid world ID')
  const files = new Map<string, Blob>()
  const json = (path: string, value: unknown) => {
    const blob = new Blob([JSON.stringify(value, null, 2) + '\n'])
    if (blob.size > maxMetadata) throw new Error('World metadata is too large')
    files.set(path, blob)
  }
  let buildState: 'current' | 'stale' | undefined
  if (world.build) {
    if (!world.creationSnapshot) throw new BackupIntegrityError('missing', 'creation.tar.gz')
    await checkBuild(world.id, world.build)
    const { sha256 } = await import('./creationSnapshot')
    buildState = await sha256(world.creationSnapshot) === world.build.inputHash ? 'current' : 'stale'
  }
  if (world.creationSnapshot) {
    const { readCreationSnapshot } = await import('./creationSnapshot')
    const snapshot = await readCreationSnapshot(world.creationSnapshot)
    if (snapshot.id !== world.id) throw new BackupIntegrityError('mismatch', 'creation.tar.gz')
    files.set('world.yaml', snapshot.files.get('world.yaml')!)
    files.set('creation.tar.gz', world.creationSnapshot)
  }
  for (const [path, source] of Object.entries(world.documents ?? {})) {
    if (world.published) throw new Error('Published world cannot contain personal notes')
    files.set(path, new Blob([source]))
  }
  json('world-data.json', { type: 'dreamulator-world-data', version: currentVersion, dreamulatorVersion: __APP_VERSION__, id: world.id, name: world.name,
    published: world.published === true, layers: world.layers.map((layer) => layer.id),
    ...(world.creationSnapshot && { creation: world.creationKind ?? 'heightmap' }),
    ...(world.branches?.length && { branches: world.branches.map(b => b.name) }),
    ...(world.build && { build: true, build_state: buildState }),
    ...(world.climateTrials?.length && { climate_trials: world.climateTrials.map(trial => trial.metadata.id) }),
    ...(world.temperatureDrafts?.length && { temperature_drafts: world.temperatureDrafts.map(draft => draft.id) }) })
  if (world.build) {
    const { files: products, ...metadata } = world.build
    json('build.json', metadata)
    for (const [path, file] of products) files.set(`build/${path}`, file)
  }
  for (const draft of world.temperatureDrafts ?? []) {
    const { id, grid, ...metadata } = draft
    if (!layerId.test(id)) throw new Error('Invalid temperature draft ID')
    json(`experiments/temperature/${id}.json`, metadata)
    files.set(`experiments/temperature/${id}.f32`, grid)
  }
  for (const { metadata, assets } of world.climateTrials ?? []) {
    if (!layerId.test(metadata.id)) throw new Error('Invalid climate trial ID')
    const dir = `experiments/climate/${metadata.id}`
    json(`${dir}/result.json`, metadata)
    for (const key of browserClimateAssets) files.set(`${dir}/${key}`, assets[key])
    if (assets.terrain) files.set(`${dir}/terrain`, assets.terrain)
  }
  if (!world.published && !world.creationSnapshot) {
    const timestamp = new Date(world.updatedAt).toISOString()
    json('world.yaml', { metadata: { name: world.id, description: world.name, created: timestamp, modified: timestamp }, seed: { seed: 0 } })
  }
  const sources = new Map(world.layers.flatMap((layer) => layer.kind === 'elevation-source' ? [[layer.id, layer] as const] : []))
  for (const layer of world.layers) {
    if (!layerId.test(layer.id)) throw new Error('Invalid layer ID')
    const source = layer.kind === 'elevation-source' ? layer : sources.get(layer.sourceId)
    if (!source) throw new Error('Missing elevation source')
    const path = packPath(layer.id)
    json(`${path}/meta.json`, layerMetadata(world, layer, source))
    files.set(`${path}/height.meters.npy`, new Blob([npyHeader(layer.width, layer.height), layer.data]))
    if (layer.kind === 'elevation-source' && layer.original) files.set(`${path}/original.png`, layer.original.data)
  }
  for (const [key, blob] of world.history ?? []) files.set(key, blob)
  if (world.branches?.length) await (await import('./branchFiles')).writeBranches(world, files)
  await addChecksums(files)
  if (files.size > maxFiles) throw new Error('Too many backup files')
  return files
}

export const worldBackupName = (id: string) => `${id}-world-data.tar`

export async function downloadWorldBackup(world: LocalProject) {
  downloadBlob(await exportWorldData(world), worldBackupName(world.id))
}

// Dispatch on the archive schema, never the app release. Validate the original
// bytes first. Older formats are normalised in memory, never rewritten in place.
async function openBackup(files: Map<string, Blob>) {
  const hashes = files.has('checksums.json') ? await verifyChecksums(files) : undefined
  const path = 'world-data.json'
  const header = files.get(path)
  if (!header) throw new BackupIntegrityError('missing', path)
  if (header.size > maxMetadata) throw new BackupIntegrityError('invalid', path)
  const manifest = await readBackupJson(header, path)
  if (!record(manifest) || manifest.type !== 'dreamulator-world-data' ||
      !Number.isSafeInteger(manifest.version)) throw new BackupIntegrityError('invalid', path)
  switch (manifest.version) {
    case 1:
      if (hashes || manifest.build_state !== undefined || manifest.dreamulatorVersion !== undefined) throw new BackupIntegrityError('invalid', path)
      break
    case 2:
      if (!hashes) throw new BackupIntegrityError('missing', 'checksums.json')
      if (manifest.build === undefined && manifest.build_state !== undefined) throw new BackupIntegrityError('invalid', path)
      break
    default: throw new BackupIntegrityError('version', String(manifest.version))
  }
  files.delete(path)
  return { files, manifest, hashes }
}

export async function importWorldData(file: Blob): Promise<LocalProject> {
  const files = await readTar(file, true).catch(() => { throw new BackupIntegrityError('invalid', 'TAR') })
  return importWorldFiles(files)
}

export async function importWorldFiles(contents: Map<string, Blob>): Promise<LocalProject> {
  if (contents.size > maxFiles) throw new BackupIntegrityError('invalid', 'checksums.json')
  const { files, manifest, hashes } = await openBackup(new Map(contents))
  const { take, json } = archiveReader(files)
  if (typeof manifest.id !== 'string' || !worldId.test(manifest.id) || typeof manifest.name !== 'string' ||
    !manifest.name.trim() || manifest.name.length > 200 || typeof manifest.published !== 'boolean' ||
    !Array.isArray(manifest.layers) || manifest.layers.length > 128) throw new BackupIntegrityError('invalid', 'world-data.json')
  if (!manifest.published) {
    const config = await json('world.yaml')
    if (!record(config) || !record(config.metadata) || config.metadata.name !== manifest.id) throw new BackupIntegrityError('mismatch', 'world.yaml')
  }
  let creationSnapshot: Blob | undefined
  if (manifest.creation !== undefined) {
    if (manifest.published || (manifest.creation !== 'heightmap' && manifest.creation !== 'starter')) {
      throw new BackupIntegrityError('invalid', 'world-data.json')
    }
    creationSnapshot = take('creation.tar.gz')
    const { readCreationSnapshot, sha256 } = await import('./creationSnapshot')
    const snapshot = await readCreationSnapshot(creationSnapshot)
    if (snapshot.id !== manifest.id) throw new BackupIntegrityError('mismatch', 'creation.tar.gz')
    if (hashes && await sha256(snapshot.files.get('world.yaml')!) !== hashes.get('world.yaml')) {
      throw new BackupIntegrityError('mismatch', 'world.yaml')
    }
    if (manifest.creation === 'starter') {
      await (await import('./starterWorld')).readStarterSnapshot(snapshot)
    } else {
      await (await import('./heightmapWorld')).readHeightmapSnapshot(snapshot)
    }
  }
  const { layers, temperatureDrafts, climateTrials } = await readAttachments(manifest, files)
  let build: BrowserWorldBuild | undefined
  if (manifest.build !== undefined) {
    const metadata = await json('build.json')
    if (manifest.build !== true || !creationSnapshot) throw new BackupIntegrityError('invalid', 'build.json')
    build = await readStoredBuild(manifest.id, metadata, files)
    if (hashes && manifest.build_state !== (hashes.get('creation.tar.gz') === build.inputHash ? 'current' : 'stale')) {
      throw new BackupIntegrityError('mismatch', 'build.json')
    }
  }
  if (manifest.branches !== undefined && (!hashes || manifest.published || !creationSnapshot)) throw new BackupIntegrityError('invalid', 'branches')
  const branches = manifest.branches !== undefined
    ? await (await import('./branchFiles')).readBranches(manifest.id, manifest.branches, files, build, creationSnapshot) : undefined
  const history = [...files.keys()].some(key => key.startsWith('branch-history/'))
    ? await (await import('./branchHistory')).readHistory(files) : undefined
  if (history && (!hashes || manifest.published || !creationSnapshot)) throw new BackupIntegrityError('invalid', 'branch-history')
  const documents: SettingsFiles = {}
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  for (const path of files.keys()) {
    if (!identifyNote(path)) continue
    const file = take(path)
    if (!hashes || manifest.published || file.size > maxNoteBytes) throw new BackupIntegrityError('invalid', path)
    documents[path] = utf8.decode(await file.arrayBuffer())
  }
  if (files.size) throw new BackupIntegrityError('extra', files.keys().next().value!)
  const world: LocalProject = { history, ...(branches && { branches }), id: manifest.id, name: manifest.name, updatedAt: Date.now(), layers,
    ...(Object.keys(documents).length && { documents }),
    ...(creationSnapshot && { creationSnapshot, ...(manifest.creation === 'starter' && { creationKind: 'starter' as const }) }),
    ...(manifest.published && { published: true }), ...(temperatureDrafts.length && { temperatureDrafts }),
    ...(climateTrials.length && { climateTrials }), ...(build && { build }) }
  assertProjectCapacity(world)
  return world
}

export async function readWorldBackup(file: File): Promise<LocalProject> {
  const magic = new Uint8Array(await file.slice(0, 2).arrayBuffer())
  if (magic[0] !== 31 || magic[1] !== 139) {
    return file.name.toLowerCase().endsWith('.dreamulator') ? importProject(file) : importWorldData(file)
  }
  // A standalone creation snapshot must pass the same collision checks as a full backup.
  const { readCreationSnapshot, writeCreationSnapshot, jsonBlob } = await import('./creationSnapshot')
  const { heightmapCreationPath, readHeightmapSnapshot } = await import('./heightmapWorld')
  const snapshot = await readCreationSnapshot(file)
  let creationSnapshot: Blob = file
  const root = snapshot.files.get('world.yaml')!
  if (root.size > maxMetadata) throw new Error('World metadata is too large')
  const text = await root.text()
  if (!text.trimStart().startsWith('{')) {
    const { parse } = await import('yaml')
    snapshot.files.set('world.yaml', jsonBlob(parse(text, { maxAliasCount: 0 })))
    creationSnapshot = await writeCreationSnapshot(snapshot.id, snapshot.files)
  }
  const starter = !snapshot.files.has(heightmapCreationPath)
  const { id, title } = starter ? await (await import('./starterWorld')).readStarterSnapshot(snapshot)
    : await readHeightmapSnapshot(snapshot)
  return { id, name: title, updatedAt: Date.now(), layers: [], creationSnapshot,
    ...(starter && { creationKind: 'starter' as const }) }
}

export async function readStoredBuild(id: string, metadata: unknown, files: Map<string, Blob>) {
  if (!record(metadata) ||
      typeof metadata.inputHash !== 'string' || typeof metadata.savedAt !== 'string' || !record(metadata.maps)) {
    throw new BackupIntegrityError('invalid', 'build.json')
  }
  const products = new Map<string, Blob>()
  for (const name of files.keys()) {
    if (!/^build\/(?:build_profile\.json|layers\/[a-z]+\/derived\/[\w.-]+|maps\/[\w-]+\/[\w./-]+)$/.test(name)) continue
    products.set(name.slice('build/'.length), files.get(name)!)
    files.delete(name)
  }
  const build = { inputHash: metadata.inputHash, savedAt: metadata.savedAt,
    maps: metadata.maps as BrowserWorldBuild['maps'], files: products }
  await checkBuild(id, build)
  return build
}

function archiveReader(files: Map<string, Blob>) {
  const take = (path: string) => {
    const blob = files.get(path)
    if (!blob) throw new BackupIntegrityError('missing', path)
    files.delete(path)
    return blob
  }
  const json = async (path: string): Promise<unknown> => {
    const blob = take(path)
    if (blob.size > maxMetadata) throw new BackupIntegrityError('invalid', path)
    return readBackupJson(blob, path)
  }
  return { take, json }
}

export async function readAttachments(manifest: Record<string, unknown>, files: Map<string, Blob>) {
  if (!Array.isArray(manifest.layers) || manifest.layers.length > 128) throw new Error('Invalid region layers')
  const { take, json } = archiveReader(files)
  const layers = await readElevationLayers(await Promise.all(manifest.layers.map(async (id: unknown) => {
    if (typeof id !== 'string' || !layerId.test(id)) throw new Error('Invalid layer ID')
    const meta = await json(`${packPath(id)}/meta.json`)
    if (!record(meta) || !record(meta.browser) || !record(meta.grid) || !record(meta.extent_km) || !record(meta.source) ||
      meta.source.world !== manifest.id || !Array.isArray(meta.elevation_m_global)) throw new Error('Invalid region metadata')
    const [min, max] = meta.elevation_m_global
    return { ...meta.browser, id, width: meta.grid.w, height: meta.grid.h, sourceId: meta.browser.source_id,
      ...(meta.source.planet !== null && { location: { planet: meta.source.planet, branch: meta.source.branch,
        ...(meta.source.climate_result !== undefined && { climateResult: meta.source.climate_result }) } }),
      frame: { min, max, sea: meta.sea_level_m, sourceStepKm: meta.browser.source_step_km,
        window: { centerLat: meta.center_lat, centerLon: meta.center_lon, radiusKm: meta.radius_km,
          extentKmX: meta.extent_km.x, extentKmY: meta.extent_km.y, projection: meta.projection } } }
  })), async (entry, original) => {
    const path = packPath(String(entry.id))
    if (original !== undefined) return take(`${path}/original.png`)
    const blob = take(`${path}/height.meters.npy`)
    const header = npyHeader(Number(entry.width), Number(entry.height))
    const actual = new Uint8Array(await blob.slice(0, header.length).arrayBuffer())
    if (blob.size !== header.length + Number(entry.width) * Number(entry.height) * 4 || !header.every((byte, index) => byte === actual[index])) {
      throw new Error('Invalid world elevation array')
    }
    return blob.slice(header.length)
  })
  const draftIds = manifest.temperature_drafts ?? []
  if (!Array.isArray(draftIds) || draftIds.length > maxTemperatureDrafts || new Set(draftIds).size !== draftIds.length) {
    throw new Error('Invalid temperature draft manifest')
  }
  const temperatureDrafts = await Promise.all(draftIds.map(async (id: unknown) => {
    if (typeof id !== 'string' || !layerId.test(id)) throw new Error('Invalid temperature draft ID')
    const path = `experiments/temperature/${id}`
    return restoreTemperatureDraft(await json(`${path}.json`), id, take(`${path}.f32`))
  }))
  const trialIds = manifest.climate_trials ?? []
  if (!Array.isArray(trialIds) || trialIds.length > maxBrowserClimateTrials || new Set(trialIds).size !== trialIds.length) {
    throw new Error('Invalid climate trial manifest')
  }
  const climateTrials = await Promise.all(trialIds.map(async (id: unknown) => {
    if (typeof id !== 'string' || !layerId.test(id)) throw new Error('Invalid climate trial ID')
    const dir = `experiments/climate/${id}`
    const assets = { mesh: take(`${dir}/mesh`),
      monthly: take(`${dir}/monthly`), yearly: take(`${dir}/yearly`), elevation: take(`${dir}/elevation`),
      ...(files.has(`${dir}/terrain`) && { terrain: take(`${dir}/terrain`) }) }
    return restoreBrowserEbm(id, await json(`${dir}/result.json`), assets)
  }))
  return { layers, temperatureDrafts, climateTrials }
}
