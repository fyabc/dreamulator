import { simulationCells } from '../api/resultContract'
import revisions from '../../../src/dreamulator/build_revisions.json'
import { parse } from 'yaml'
import { readCreationSnapshot, sha256 } from './creationSnapshot'
import { readWorldBackup } from './worldDataArchive'
import { decodeTerrainWaterWindow } from '../api/terrainWater'
import { candidate, diskRecords, localRecords } from './windowCatalog'
import { windowBounds, type WindowEntry } from './windowIndex'

export interface ReadOnlyFiles {
  readonly directory?: boolean
  file(path: string): Promise<Blob | undefined>
  names(path: string, kind: FileSystemHandleKind): AsyncIterable<string>
}

const digest = /^[a-f0-9]{64}$/
const component = (name: string) => !!name && name !== '.' && name !== '..' && !/[\\/:\0]/.test(name)
const missing = (e: unknown) => e instanceof DOMException && e.name === 'NotFoundError'
function requireValid(condition: unknown, code = 'invalid'): asserts condition {
  if (!condition) throw new Error(code)
}

export function directoryFiles(root: FileSystemDirectoryHandle): ReadOnlyFiles {
  async function directory(parts: string[]) {
    let dir = root
    for (const part of parts) {
      requireValid(component(part))
      try { dir = await dir.getDirectoryHandle(part) }
      catch (e) {
        if (missing(e) && digest.test(part)) {
          for await (const key of dir.keys()) if (key === part) throw new Error('unreadable')
        }
        throw e
      }
    }
    return dir
  }
  return {
    directory: true,
    async file(path) {
      const parts = path.split('/')
      const name = parts.pop()!
      requireValid(component(name))
      try {
        const dir = await directory(parts)
        try {
          return await (await dir.getFileHandle(name)).getFile()
        } catch (e) {
          if (!missing(e)) throw e
          // Windows can list a file which Chrome cannot open. Never report it as corrupt.
          if (name === 'manifest.json' || /^[a-f0-9]{64}\.json$/.test(name)) {
            for await (const key of dir.keys()) if (key === name) throw new Error('unreadable')
          }
        }
      } catch (e) { if (!missing(e)) throw e }
    },
    async *names(path, kind) {
      try {
        for await (const item of (await directory(path.split('/'))).values()) {
          if (item.kind === kind && component(item.name)) yield item.name
        }
      } catch (e) { if (!missing(e)) throw e }
    },
  }
}

// Keep the verified creation inputs separate. A finished map can extend map.yaml.
export async function backupFiles(file: File): Promise<ReadOnlyFiles> {
  const project = await readWorldBackup(file)
  const { inputs, build } = await projectSources(project)
  return {
    async file(path) { return build?.files.get(path) ?? inputs.files.get(path) },
    async *names() { /* Browser backups have no branch or native window tree. */ },
  }
}

export async function projectSources(project: Awaited<ReturnType<typeof readWorldBackup>>, allowStale = false) {
  requireValid(project.creationSnapshot, 'attachment')
  const inputs = await readCreationSnapshot(project.creationSnapshot)
  const stale = !!project.build && await sha256(project.creationSnapshot) !== project.build.inputHash
  requireValid(!stale || allowStale, 'stale')
  const build = stale ? undefined : project.build
  for (const [path, initial] of inputs.files) {
    const output = build?.files.get(path)
    if (!output) continue
    if (/^maps\/[^/]+\/terrain\/exchange\.png$/.test(path)) {
      requireValid(initial.size === output.size && await sha256(initial) === await sha256(output), 'stale')
      continue
    }
    requireValid(/^maps\/[^/]+\/map\.yaml$/.test(path), 'stale')
    const a = await yaml(initial)
    const b = await yaml(output)
    for (const field of ['planet_id', 'projection', 'width', 'height', 'sea_level_m']) {
      requireValid(a[field] === b[field], 'stale')
    }
  }
  return { inputs, build, stale }
}

async function yaml(file?: Blob) {
  requireValid(file && file.size <= 2 ** 20)
  return parse(await file.text(), { maxAliasCount: 0 })
}

export async function inspectProject(files: ReadOnlyFiles) {
  const config = await yaml(await files.file('world.yaml'))
  const id: unknown = config?.metadata?.name
  const planets: string[] = config?.planet_ids
  requireValid(typeof id === 'string' && component(id) && Array.isArray(planets) &&
    planets.length && planets.every(p => typeof p === 'string' && component(p)))
  const branches = ['']
  for await (const name of files.names('branches', 'directory')) {
    if (!name.startsWith('.') && await files.file('branches/' + name + '/branch.yaml')) branches.push(name)
  }
  return { id, planets, branches, seed: Number.isSafeInteger(config.seed?.seed) ? Number(config.seed.seed) : null }
}

export type ProjectInfo = Awaited<ReturnType<typeof inspectProject>>

async function manifest(files: ReadOnlyFiles, dir: string, hash: string, existing?: Blob) {
  requireValid(digest.test(hash))
  const blob = existing ?? await files.file(dir + '/' + hash + '/manifest.json')
  requireValid(blob && blob.size <= 16 * 2 ** 20 && await sha256(blob) === hash, 'stale')
  return JSON.parse(await blob.text())
}

const maxWindowBytes = 64 * 2 ** 20
const maxEntries = 100_000
export async function openMap(files: ReadOnlyFiles, planet: string, branch: string) {
  requireValid(component(planet) && (!branch || component(branch)))
  const base = (branch ? 'branches/' + branch + '/' : '') + 'maps/' + planet + '/'
  const descriptor = await files.file(base + 'map.yaml')
  requireValid(descriptor, branch ? 'inherited' : 'unbuilt')
  const map = await yaml(descriptor)
  requireValid(map.planet_id === planet && map.projection === 'equirectangular' &&
    [0, 1].includes(map.data_model?.layout_version ?? 0))
  const { width, height, radius_km: radius, elevation_min_m: min, elevation_max_m: max, sea_level_m: sea } = map
  requireValid([width, height].every(n => Number.isSafeInteger(n) && n > 0) &&
    [min, max, sea].every(Number.isFinite) && min < max)
  requireValid(width <= 8192 && height <= 4096, 'limit')
  const png = await files.file(base + 'terrain/exchange.png') ?? await files.file(base + 'elevation.png')
  requireValid(png, 'unbuilt')
  requireValid(png.size <= 80 * 2 ** 20, 'limit')
  const header = new DataView(await png.slice(0, 24).arrayBuffer())
  requireValid(header.byteLength === 24 && header.getUint32(0) === 0x89504e47 &&
    header.getUint32(16) === width && header.getUint32(20) === height)
  return { png, base, planet, width: Number(width), height: Number(height), min: Number(min),
    max: Number(max), sea: Number(sea), radius: Number(radius), cells: Number(simulationCells(map)) || 0 }
}

export type ProjectMap = Awaited<ReturnType<typeof openMap>>

export async function openCoverage(files: ReadOnlyFiles, map: ProjectMap) {
  const root = map.base + 'refinement/terrain-pyramid/root'
  const pointer = await files.file(root + '/current')
  if (!pointer) return null
  requireValid(pointer.size <= 128)
  const parent = (await pointer.text()).trim()
  requireValid(digest.test(parent), 'stale')
  const legacy = root + '/' + parent
  const old = await files.file(legacy + '/manifest.json')
  const dir = old ? legacy : root + '/r-' + parent.slice(0, 24)
  const meta = await manifest(files, root, parent, old ?? await files.file(dir + '/manifest.json'))
  requireValid(meta.schema === 'terrain-pyramid-cube-v1' && meta.routing === revisions.cube_routing, 'legacy')
  const truth = await files.file(map.base + 'terrain/truth.json')
  requireValid(truth && truth.size <= 2 ** 20, 'stale')
  const source = JSON.parse(await truth.text())
  const registered = meta.registration === 'native-eac-v1'
    ? source.cube?.projection === 'eac-v1' && source.cube.face_pixels === meta.face_pixels &&
      source.cube.sha256 === meta.pixels_sha256
    : meta.registration === 'spherical-overlap-v1' && source.encoding?.kind === 'retained_source' &&
      source.water_face_pixels === meta.face_pixels && source.sha256 === meta.pixels_sha256
  requireValid(meta.planet === map.planet && meta.radius_km === map.radius && digest.test(meta.grid_id) &&
    registered && source.planet_id === map.planet && digest.test(meta.pixels_sha256), 'stale')
  const scope = { planet: map.planet, parent, grid_id: meta.grid_id, radius: map.radius }
  const windows = dir + '/windows'
  async function read(hash: string) {
    requireValid(digest.test(hash))
    const blob = await files.file(windows + '/' + hash + '.json')
    requireValid(blob, 'stale')
    requireValid(blob.size <= maxWindowBytes, 'limit')
    const data = await decodeTerrainWaterWindow(blob, map.planet, parent, hash, undefined, true)
    requireValid(data.schema === 'terrain-water-cube-v1' && data.grid.grid_id === meta.grid_id &&
      data.grid.radius_km === map.radius && Number.isSafeInteger(data.grid.face_pixels) &&
      data.grid.face_pixels > 0 && typeof data.requested_tier === 'string' &&
      data.pixels.every(Number.isSafeInteger) && data.receiver_pixel.every(Number.isSafeInteger) &&
      data.elevation_m.every(Number.isFinite), 'stale')
    windowBounds(data.view, map.radius)
    if (data.pair) {
      const pair = await manifest(files, dir + '/pairs', data.pair)
      requireValid(pair.root === parent && pair.grid_id === meta.grid_id && pair.passed === true &&
        pair.state === data.state && (data.state === 'display'
          ? pair.schema === `cube-${data.water_mode}-pair-v1` && pair.water_mode === data.water_mode && pair.strict_verified === false
          : ['cube-inland-pair-v1', 'cube-inland-pair-v2'].includes(pair.schema)), 'stale')
    }
    const { view, tier, requested_tier, fallback, water_mode, strict_verified, pair } = data
    const entry: WindowEntry = { digest: hash, bytes: blob.size, view, tier, requested_tier, fallback,
      water_mode, strict_verified, pair, tiles: Object.keys(data.tiles) }
    return { entry, blob }
  }
  async function verifyRoot() {
    const current = await files.file(root + '/current')
    requireValid(current && current.size <= 128 && (await current.text()).trim() === parent, 'stale')
  }
  return {
    parent,
    async index(progress: (count: number) => void, full = false) {
      const disk = full ? {} : await diskRecords(await files.file(dir + '/window-index.json'), scope)
      const local = !full && files.directory ? await localRecords(scope, map.base) : {}
      const updated: Record<string, WindowEntry> = {}
      let reused = 0
      let unreadable = 0
      const entries: WindowEntry[] = []
      let skipped = 0
      for await (const name of files.names(windows, 'file')) {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
        requireValid(entries.length + skipped < maxEntries, 'limit')
        try {
          const hash = name.slice(0, -5)
          const shared = candidate(disk, hash, map.radius)
          const hit = shared ?? candidate(local, hash, map.radius)
          const entry = hit ?? (await read(hash)).entry
          if (hit) reused++
          if (!shared) updated[hash] = entry
          entries.push(entry)
        } catch (error) {
          if (error instanceof DOMException && !missing(error)) throw error
          if (error instanceof Error && error.message === 'unreadable') unreadable++
          skipped++
        }
        progress(entries.length + skipped)
      }
      await verifyRoot()
      if (files.directory && (full || entries.length !== reused)) {
        await localRecords(scope, map.base, updated)
      }
      return { entries, skipped, reused, unreadable }
    },
    async snapshot(hash: string) {
      const origin = await files.file(map.base + 'terrain/truth.json')
      requireValid(origin && origin.size <= 2 ** 20 &&
        JSON.parse(await origin.text()).cube?.sha256 === meta.pixels_sha256, 'stale')
      const { blob } = await read(hash)
      await verifyRoot()
      return blob
    },
  }
}
