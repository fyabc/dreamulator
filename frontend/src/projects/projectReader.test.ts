import { describe, expect, it, vi } from 'vitest'
import { jsonBlob, sha256 } from './creationSnapshot'
import { directoryFiles, inspectProject, openCoverage, openMap, type ProjectMap, type ReadOnlyFiles } from './projectReader'
import { WindowIndex, type WindowEntry } from './windowIndex'

const planet = 'gaia'
const base = 'maps/gaia/'
const root = base + 'refinement/terrain-pyramid/root'
const grid = 'a'.repeat(64)
const pixels = 'b'.repeat(64)
const map: ProjectMap = { planet, base, radius: 6371, width: 2, height: 1, min: -10, max: 10,
  sea: 0, cells: 0, png: new Blob() }
const view = { lat: 0, lon: 0, span_km: 6, span_km_y: 6 }

function source(blobs: Map<string, Blob>): ReadOnlyFiles {
  return {
    file: vi.fn(async path => blobs.get(path)),
    async *names(path) {
      for (const key of blobs.keys()) if (key.startsWith(path + '/')) yield key.slice(path.length + 1)
    },
  }
}

async function fixture(mode = 'display') {
  const blobs = new Map<string, Blob>()
  const manifest = jsonBlob({ planet, schema: 'terrain-pyramid-cube-v1', grid_id: grid, radius_km: 6371,
    registration: 'native-eac-v1', routing: 'eac-d8-v3', face_pixels: 2560, pixels_sha256: pixels })
  const parent = await sha256(manifest)
  const dir = root + '/' + parent
  blobs.set(root + '/current', new Blob([parent]))
  blobs.set(dir + '/manifest.json', manifest)
  blobs.set(base + 'terrain/truth.json', jsonBlob({ planet_id: planet, cube: {
    sha256: pixels, face_pixels: 2560, projection: 'eac-v1' } }))
  const proof = jsonBlob({ state: 'display', water_mode: mode, strict_verified: false,
    schema: `cube-${mode}-pair-v1`, root: parent, grid_id: grid, passed: true })
  const pair = await sha256(proof)
  const path = dir + '/pairs/' + pair + '/manifest.json'
  blobs.set(path, proof)
  const data = { planet, parent, pair, schema: 'terrain-water-cube-v1', state: 'display',
    water_mode: mode, strict_verified: false, view, tier: '30m', requested_tier: '30m',
    grid: { radius_km: 6371, grid_id: grid, face_pixels: 307200, projection: 'eac-v1' },
    pixels: [270194067686], elevation_m: [1], discharge_m3s: [0], receiver_pixel: [-1], water: [null],
    tiles: { '4/6198/1792': pair, '4/6198/1793': pair } }
  const blob = jsonBlob(data)
  const hash = await sha256(blob)
  const window = dir + '/windows/' + hash + '.json'
  blobs.set(window, blob)
  const files = source(blobs)
  const coverage = (await openCoverage(files, map))!
  return { files, blobs, path, coverage, hash, window, dir, blob, data }
}

describe('read-only project coverage', () => {
  it.each(['simple', 'display'])('maps pinned %s addresses without further IO while panning', async mode => {
    const { coverage, files, hash, blob } = await fixture(mode)
    const indexed = await coverage.index(vi.fn())
    expect(indexed.skipped).toBe(0)
    const tree = new WindowIndex(indexed.entries, 6371)
    vi.mocked(files.file).mockClear()
    expect(tree.forTile('4/6198/1793')[0].digest).toBe(hash)
    expect(tree.visible(-1, -1, 1, 1)[0].water_mode).toBe(mode)
    expect(tree.visible(100, 10, 120, 40)).toEqual([])
    expect(files.file).not.toHaveBeenCalled()
    expect(await coverage.snapshot(hash)).toBe(blob)
  })
  it.each(['simple', 'display'])('loads the shared %s catalog and rechecks selections', async mode => {
    const { blobs, files, coverage, hash, window, blob, dir, data } = await fixture(mode)
    const record = { view, tier: data.tier, requested_tier: data.tier, fallback: null, bytes: blob.size,
      tiles: Object.keys(data.tiles), pair: data.pair, water_mode: mode, strict_verified: false }
    const payload = JSON.stringify({ schema: 'terrain-window-index-v1', planet,
      parent: data.parent, grid_id: grid, windows: { [hash]: record, [pixels]: record } })
    const index = dir + '/window-index.json'
    blobs.set(index, jsonBlob({ payload, sha256: await sha256(new Blob([payload])) }))
    vi.mocked(files.file).mockClear()
    const first = await coverage.index(vi.fn())
    expect(first.entries.map(e => e.digest)).toEqual([hash])
    expect(first.reused).toBe(1)
    expect(files.file).not.toHaveBeenCalledWith(window)
    blobs.set(window, new Blob(['broken']))
    await expect(coverage.snapshot(hash)).rejects.toThrow('corrupt')
    expect((await coverage.index(vi.fn(), true)).skipped).toBe(1)
    blobs.set(index, jsonBlob({ payload, sha256: pixels }))
    expect((await coverage.index(vi.fn())).skipped).toBe(1)
    blobs.set(window, blob)
    expect((await coverage.index(vi.fn())).reused).toBe(0)
    blobs.delete(window)
    expect((await coverage.index(vi.fn())).entries).toEqual([])
  })
  it('resolves a compact locator and checks all 64 digits of its root', async () => {
    const { files, blobs, dir, data, hash, blob } = await fixture()
    const short = root + '/r-' + data.parent.slice(0, 24)
    for (const [path, file] of [...blobs]) {
      if (!path.startsWith(dir)) continue
      blobs.set(path.replace(dir, short), file)
      blobs.delete(path)
    }
    const reader = await openCoverage(files, map)
    expect(await reader!.snapshot(hash)).toBe(blob)
    blobs.set(short + '/manifest.json', jsonBlob({ wrong: true }))
    await expect(openCoverage(files, map)).rejects.toThrow('stale')
  })
  it('distinguishes an inaccessible listed file from a missing file', async () => {
    const files = directoryFiles({
      getFileHandle: async () => { throw new DOMException('inaccessible', 'NotFoundError') },
      async *keys() { yield 'manifest.json' },
    } as unknown as FileSystemDirectoryHandle)
    await expect(files.file('manifest.json')).rejects.toThrow('unreadable')
    expect(await files.file('missing.json')).toBeUndefined()
  })
  it('rejects root changes, bad pairs and modified content even after indexing', async () => {
    const { blobs, coverage, hash, path, window, blob } = await fixture()
    blobs.set(window, new Blob(['x']))
    await expect(coverage.snapshot(hash)).rejects.toThrow('corrupt')
    blobs.set(window, blob)
    const pair = blobs.get(path)!
    blobs.delete(path)
    await expect(coverage.snapshot(hash)).rejects.toThrow('stale')
    blobs.set(path, pair)
    blobs.set(root + '/current', new Blob([grid]))
    await expect(coverage.snapshot(hash)).rejects.toThrow('stale')
  })
  it('isolates malformed views, foreign grids and forged strict results', async () => {
    const { blobs, coverage, dir, data } = await fixture()
    for (const patch of [{ view: { ...view, lat: 91 } }, { grid: { ...data.grid, grid_id: pixels } },
      { water_mode: 'simple' }, { strict_verified: true }, { state: 'accepted', water_mode: undefined, strict_verified: undefined }]) {
      const file = jsonBlob({ ...data, ...patch })
      blobs.set(dir + '/windows/' + await sha256(file) + '.json', file)
    }
    const result = await coverage.index(vi.fn())
    expect(result.skipped).toBe(5)
    expect(result.entries).toHaveLength(1)
  })
  it('separates branch-only maps, forbids path traversal and validates the input scope', async () => {
    const files = source(new Map([['world.yaml', new Blob(['metadata: {name: test}\nplanet_ids: [gaia]\nseed: {seed: 42}'])]]))
    expect(await inspectProject(files)).toMatchObject({ seed: 42, planets: ['gaia'] })
    await expect(openMap(files, planet, 'branch')).rejects.toThrow('inherited')
    expect(files.file).toHaveBeenLastCalledWith('branches/branch/maps/gaia/map.yaml')
    const getDirectoryHandle = vi.fn()
    const handle = directoryFiles({ getDirectoryHandle } as unknown as FileSystemDirectoryHandle)
    for (const key of ['../world.yaml', '/world.yaml', 'D:/secret', '..\\secret']) {
      await expect(handle.file(key)).rejects.toThrow('invalid')
    }
    expect(getDirectoryHandle).not.toHaveBeenCalled()
  })
  it('deduplicates cross-date records and conservatively includes the pole', () => {
    const entry = (lat: number, lon: number): WindowEntry => ({
      digest: String(lat), view: { ...view, lat, lon }, tier: '30m', requested_tier: '30m',
      fallback: null, bytes: 1, tiles: [],
    })
    const seam = entry(0, 179.999)
    const pole = entry(89.999, 40)
    const tree = new WindowIndex([seam, pole], 6371)
    expect(tree.visible(179, -1, 181, 1)).toEqual([seam])
    expect(tree.visible(-180, -1, -179, 1)).toEqual([seam])
    expect(tree.visible(-130, 89, -120, 90)).toEqual([pole])
  })
})
