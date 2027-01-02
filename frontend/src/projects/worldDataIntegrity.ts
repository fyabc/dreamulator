import { checkedMapResult, resultVersion, validTerrainProduct } from '../api/resultContract'
import revisions from '../../../src/dreamulator/build_revisions.json'
import { record, type BrowserWorldBuild } from './elevationProject'
import { gridRules } from './worldCreation'

export class BackupIntegrityError extends Error {
  constructor(readonly reason: 'missing' | 'changed' | 'extra' | 'invalid' | 'mismatch' | 'version',
    readonly path: string) {
    super(`World backup ${reason}: ${path}`)
  }
}

const indexPath = 'checksums.json'
export const maxIndexBytes = 2 * 1024 ** 2
const digest = /^[a-f0-9]{64}$/

// The index covers the descriptor too. Hash one Blob at a time so a large
// climate trial does not require materialising the entire archive in memory.
export async function addChecksums(files: Map<string, Blob>) {
  const { sha256 } = await import('./creationSnapshot')
  files.delete(indexPath)
  const entries = []
  for (const [path, data] of files) {
    entries.push({ path, bytes: data.size, sha256: await sha256(data) })
  }
  const index = new Blob([JSON.stringify({ version: 1, entries })])
  if (index.size > maxIndexBytes) throw new Error('Backup index too large')
  files.set(indexPath, index)
}

export async function readBackupJson(file: Blob, path: string): Promise<unknown> {
  try { return JSON.parse(await file.text()) }
  catch { throw new BackupIntegrityError('invalid', path) }
}

export async function verifyChecksums(files: Map<string, Blob>) {
  const index = files.get(indexPath)
  if (!index) throw new BackupIntegrityError('missing', indexPath)
  if (index.size > maxIndexBytes) throw new BackupIntegrityError('invalid', indexPath)
  const data = await readBackupJson(index, indexPath)
  if (record(data) && Number.isSafeInteger(data.version) && data.version !== 1) {
    throw new BackupIntegrityError('version', indexPath + ' v' + data.version)
  }
  if (!record(data) || data.version !== 1 || !Array.isArray(data.entries)) {
    throw new BackupIntegrityError('invalid', indexPath)
  }
  files.delete(indexPath)
  const hashes = new Map<string, string>()
  for (const entry of data.entries) {
    if (!record(entry) || typeof entry.path !== 'string' || hashes.has(entry.path) ||
        typeof entry.sha256 !== 'string' || !digest.test(entry.sha256) ||
        !Number.isSafeInteger(entry.bytes) || typeof entry.bytes !== 'number' || entry.bytes < 0) throw new BackupIntegrityError('invalid', indexPath)
    const file = files.get(entry.path)
    if (!file) throw new BackupIntegrityError('missing', entry.path)
    if (file.size !== entry.bytes) throw new BackupIntegrityError('changed', entry.path)
    hashes.set(entry.path, entry.sha256)
  }
  const { sha256 } = await import('./creationSnapshot')
  for (const [path, file] of files) {
    if (!hashes.has(path)) throw new BackupIntegrityError('extra', path)
    if (await sha256(file) !== hashes.get(path)) throw new BackupIntegrityError('changed', path)
  }
  return hashes
}

const directory = 'layers/civilization/derived/'
const settlementsPath = directory + 'settlements.json'
const network = { roads: 'segments', districts: 'districts', shipping: 'routes' } as const

function validReferences(kind: string, layer: Record<string, unknown>, ids: Set<string>) {
  if (kind === 'districts') {
    return Array.isArray(layer.edges) && Array.isArray(layer.districts) &&
      layer.districts.every(d => ids.has(d?.center) && Array.isArray(d.members) &&
        d.members.every((id: string) => ids.has(id)))
  }
  return Array.isArray(layer.routes) && layer.routes.every(r => ids.has(r?.from) && ids.has(r?.to))
}

async function checkDrainage(files: Map<string, Blob>, planet: string, requireFile: (path: string) => Blob,
  expected: boolean) {
  const base = `maps/${planet}/`
  const root = base + 'refinement/terrain-pyramid/root/'
  const origin = 'layers/climate/derived/build-origin.json'
  const pointer = root + 'current'
  const truth = base + 'terrain/truth.json'
  if (!expected && !files.has(pointer)) return
  // Archives from earlier releases remain readable under their original contract.
  if (!files.has(pointer)) {
    const build = await readBackupJson(requireFile(origin), origin)
    if (record(build) && build.algorithm !== revisions.algorithms.climate) return
  }
  const source = await readBackupJson(requireFile(truth), truth)
  if (!record(source) || (!source.cube && !source.water_face_pixels)) throw new BackupIntegrityError('invalid', truth)
  const revision = (await requireFile(pointer).text()).trim()
  if (!digest.test(revision)) throw new BackupIntegrityError('invalid', pointer)
  const dir = root + 'r-' + revision.slice(0, 24) + '/'
  const path = dir + 'manifest.json'
  const file = requireFile(path)
  const { sha256, decompressBounded } = await import('./creationSnapshot')
  if (file.size > 16 * 2 ** 20 || await sha256(file) !== revision) throw new BackupIntegrityError('changed', path)
  const meta = await readBackupJson(file, path)
  const native = record(source.cube) ? source.cube : null
  if (!record(meta) || meta.planet !== planet || meta.schema !== 'terrain-pyramid-cube-v1' ||
      meta.routing !== revisions.cube_routing || !record(meta.files) ||
      meta.registration !== (native ? 'native-eac-v1' : 'spherical-overlap-v1') ||
      meta.pixels_sha256 !== (native?.sha256 ?? source.sha256) ||
      typeof meta.face_pixels !== 'number' || !Number.isSafeInteger(meta.face_pixels) || meta.face_pixels <= 0 ||
      meta.face_pixels > Math.max(...gridRules.terrainFaces) ||
      meta.face_pixels !== (native?.face_pixels ?? source.water_face_pixels) ||
      !Array.isArray(meta.monthly_routing) || meta.monthly_routing.length !== 12) {
    throw new BackupIntegrityError('mismatch', path)
  }
  for (const field of ['bodies', 'receiver', 'active_months', 'catchment_km2', 'discharge_m3s',
    'lake_basins', 'lake_levels_m', 'lake_outflow_m3s', 'lake_outlets', 'lake_shores', 'links', 'elevation_m']) {
    const key = dir + field + '.npy'
    if (typeof meta.files[field] !== 'string' || !digest.test(meta.files[field])) throw new BackupIntegrityError('invalid', path)
    const stored = files.has(key + '.gz') ? key + '.gz' : key
    const data = requireFile(stored)
    // The manifest hashes the original NPY stream. Bound decompression
    // independently of the archive index, then check each column in turn.
    const limit = 1024 + 6 * meta.face_pixels ** 2 * 8
    const column = stored === key ? data : await decompressBounded(data, limit)
      .catch(() => { throw new BackupIntegrityError('invalid', stored) })
    if (await sha256(column) !== meta.files[field]) throw new BackupIntegrityError('changed', stored)
  }
  return revision
}

export async function checkBuild(world: string, build: BrowserWorldBuild) {
  const { files, maps } = build
  if (!record(maps) || !Object.keys(maps).length || typeof build.inputHash !== 'string' ||
      !digest.test(build.inputHash) || typeof build.savedAt !== 'string' || !Number.isFinite(Date.parse(build.savedAt))) {
    throw new BackupIntegrityError('invalid', 'build.json')
  }
  const requireFile = (path: string) => {
    const file = files.get(path)
    if (!file) throw new BackupIntegrityError('missing', 'build/' + path)
    if (!file.size) throw new BackupIntegrityError('invalid', 'build/' + path)
    return file
  }
  const water = new Map<string, string>()
  for (const [planet, map] of Object.entries(maps)) {
    if (!record(map) || map.planet_id !== planet || !/^[\w-]+$/.test(planet) ||
        !Number.isSafeInteger(map.simulation_grid?.num_cells ?? map.voronoi_num_cells)) {
      throw new BackupIntegrityError('invalid', 'build.json')
    }
    if (map.format_version !== resultVersion) throw new BackupIntegrityError('version', 'build.json')
    try { checkedMapResult(map) }
    catch { throw new BackupIntegrityError('invalid', 'build.json') }
    const grid = map.simulation_grid
    if (grid != null) {
      const path = `maps/${planet}/map.yaml`
      const file = requireFile(path)
      if (file.size > 2 ** 20) throw new BackupIntegrityError('invalid', path)
      const { parse } = await import('yaml')
      const metadata = parse(await file.text(), { maxAliasCount: 0 })
      const stored = metadata?.simulation_grid
      if (stored?.id !== grid.id || stored.face_size !== grid.face_size || stored.num_cells !== grid.num_cells) {
        throw new BackupIntegrityError('mismatch', path)
      }
      const product = map.terrain_product, saved = metadata?.terrain_product
      if ((product || saved) && (!product || !validTerrainProduct(saved) ||
          product.source !== saved.source || product.authority !== saved.authority ||
          product.face_pixels !== saved.face_pixels || product.cube_sha256 !== saved.cube_sha256)) {
        throw new BackupIntegrityError('mismatch', path)
      }
      if (product?.authority === 'cube') {
        requireFile(`maps/${planet}/terrain/truth.cube.npy`)
        requireFile(`maps/${planet}/terrain/truth.json`)
      }
    }
    for (const path of ['map.yaml', 'terrain/exchange.png', 'mesh/cvt_mesh.msgpack.gz',
      'climate/climate_monthly.msgpack', 'climate/climate_yearly.msgpack']) requireFile(`maps/${planet}/${path}`)
    const authority = map.terrain_product?.authority
    const revision = await checkDrainage(files, planet, requireFile, authority === 'cube' || authority === 'retained')
    if (revision) water.set(planet, revision)
  }

  const profilePath = 'build_profile.json'
  const profile = await readBackupJson(requireFile(profilePath), profilePath)
  if (!record(profile) || profile.world !== world || !Array.isArray(profile.engines)) {
    throw new BackupIntegrityError('mismatch', profilePath)
  }
  // Older builds can predate civilization or the transport network.
  if (!profile.engines.some(e => e?.layer === 'civilization' && e.success) &&
      !Array.from(files.keys()).some(path => path.startsWith(directory))) return

  const towns = await readBackupJson(requireFile(settlementsPath), settlementsPath)
  if (!record(towns) || !record(towns.planet) || typeof towns.planet.id !== 'string' ||
      !Object.prototype.hasOwnProperty.call(maps, towns.planet.id) || !Array.isArray(towns.settlements) ||
      !record(towns.summary) || towns.summary.n_settlements !== towns.settlements.length) {
    throw new BackupIntegrityError('mismatch', settlementsPath)
  }
  const revision = water.get(towns.planet.id)
  if (revision && (!record(towns.inputs) || !Array.isArray(towns.inputs.hydrology) ||
      !towns.inputs.hydrology.some(item => record(item) && item.revision === revision && !item.stale))) {
    throw new BackupIntegrityError('mismatch', settlementsPath)
  }
  if (typeof towns.schema !== 'string') throw new BackupIntegrityError('invalid', settlementsPath)
  if (!/^settlements-v[123]$/.test(towns.schema)) {
    throw new BackupIntegrityError('version', towns.schema)
  }
  const ids = new Set<string>()
  for (const town of towns.settlements) {
    if (!record(town) || typeof town.id !== 'string' || !town.id || ids.has(town.id)) {
      throw new BackupIntegrityError('invalid', settlementsPath)
    }
    ids.add(town.id)
  }
  const grid = towns.grid
  if (grid != null && !record(grid)) throw new BackupIntegrityError('invalid', settlementsPath)
  const key = grid?.network_key
  if (key != null && (typeof key !== 'string' || !digest.test(key))) {
    throw new BackupIntegrityError('invalid', settlementsPath)
  }
  if (grid && (typeof grid.fingerprint !== 'string' || !digest.test(grid.fingerprint) ||
      (grid.level !== 1 && grid.level !== 2))) throw new BackupIntegrityError('invalid', settlementsPath)
  if (grid?.shipping_routes != null && (!Number.isSafeInteger(grid.shipping_routes) ||
      typeof grid.shipping_routes !== 'number' || grid.shipping_routes < 0 || (!key && grid.shipping_routes > 0))) {
    throw new BackupIntegrityError('invalid', settlementsPath)
  }

  for (const [kind, list] of Object.entries(network)) {
    const path = directory + kind + '.json'
    // A solver without a network can write null placeholders. Pre-shipping
    // versions did not declare a route count or emit a shipping file.
    if (!files.has(path) && (!key || (kind === 'shipping' && grid?.shipping_routes == null))) continue
    const layer = await readBackupJson(requireFile(path), path)
    if (!key && layer === null) continue
    if (record(layer) && typeof layer.schema === 'string' &&
        layer.schema.startsWith(kind + '-v') && layer.schema !== kind + '-v1') {
      throw new BackupIntegrityError('version', layer.schema)
    }
    const items = record(layer) && layer[list]
    if (!key || !record(layer) || layer.schema !== kind + '-v1' || layer.key !== key ||
        layer.planet !== towns.planet.id || layer.grid !== grid?.fingerprint || layer.level !== grid?.level ||
        !Array.isArray(items) || !Array.isArray(layer.nodes) || !validReferences(kind, layer, ids) ||
        (kind === 'shipping' && items.length !== grid?.shipping_routes)) {
      throw new BackupIntegrityError('mismatch', path)
    }
  }
}
