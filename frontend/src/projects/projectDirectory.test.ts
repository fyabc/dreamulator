import { discardJournal, inspectFolder, readFolder, rollback, writeFolder, type Journal } from './workingDirectory'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { jsonBlob, sha256 } from './creationSnapshot'
import contract from '../../../src/dreamulator/build_revisions.json'
import { buildProof } from './buildProof'
import { browserBuildOrigin } from './buildOrigin'
import { browserCopyImpact, copyBuildInputs, saveReviewedCopy } from './worldImport'
import { exportWorldData, importWorldData } from './worldDataArchive'
import { exportStarterWorld } from './starterWorld'
import { prepareDirectory, restoreDirectory, saveDirectory } from './projectDirectory'
import type { LocalProject } from './elevationProject'

const id = 'terra-lab'
const header = 'dreamulator-project.json'
const stellar = 'layers/astronomy/input/stellar.yaml'
const name = 'Test'
const created = '2026-11-21T09:00:00.000Z'

async function project(): Promise<LocalProject> {
  const creationSnapshot = await exportStarterWorld({ template: 'minimal', id, title: name, seed: 0 }, {
    root: { metadata: { tags: [] }, planet_ids: ['p'], layers: {} },
    inputs: { [stellar]: 'name: Local Star\n', 'layers/geological/input/planets.yaml': 'planets: []\n' },
  }, created)
  return { creationSnapshot, id, name, creationKind: 'starter', updatedAt: 0, layers: [] }
}

function directory(entries = new Map<string, Blob>(), fail?: string) {
  const missing = () => { throw new DOMException('Missing', 'NotFoundError') }
  function handle(prefix: string, name: string): FileSystemDirectoryHandle {
    return {
      name, kind: 'directory',
      async *keys() { yield* entries.keys() },
      async *values() {
        const seen = new Set<string>()
        for (const key of entries.keys()) {
          if (!key.startsWith(prefix)) continue
          const [leaf, child] = key.slice(prefix.length).split('/')
          if (!seen.has(leaf)) yield { name: leaf, kind: child ? 'directory' : 'file' }
          seen.add(leaf)
        }
      },
      async removeEntry(leaf: string) { entries.delete(prefix + leaf) },
      async getDirectoryHandle(child: string) { return handle(prefix + child + '/', child) },
      async getFileHandle(leaf: string, opts?: FileSystemGetFileOptions) {
        const path = prefix + leaf
        if (!entries.has(path)) {
          if (!opts?.create) missing()
          entries.set(path, new Blob())
        }
        return {
          getFile: async () => entries.get(path) ?? missing(),
          createWritable: async () => ({
            write: async (file: Blob) => {
              if (path === fail) throw new DOMException('Full', 'QuotaExceededError')
              entries.set(path, file)
            },
            close: async () => {}, abort: async () => {},
          }),
        }
      },
    } as unknown as FileSystemDirectoryHandle
  }
  return handle('', id)
}

afterEach(() => vi.unstubAllGlobals())

describe('world project folders', () => {
  it('reopens verified CLI results only while inputs, algorithms and product bytes match', async () => {
    const { files } = await prepareDirectory(await project())
    for (const path of files.keys()) if (path === header || path.startsWith('experiments/')) files.delete(path)
    const dir = directory(files)
    const products = new Map<string, Blob>()
    for (const path of ['map.yaml', 'terrain/exchange.png', 'mesh/cvt_mesh.msgpack.gz',
      'climate/climate_monthly.msgpack', 'climate/climate_yearly.msgpack']) {
      products.set('maps/p/' + path, new Blob(['data']))
    }
    products.set('layers/civilization/derived/settlements.json', jsonBlob({ schema: 'settlements-v3',
      planet: { id: 'p' }, settlements: [], summary: { n_settlements: 0 } }))
    const inputs: Record<string, string> = {}
    for (const [path, file] of files) if (path.includes('/input/')) inputs[path] = await sha256(file)
    const maps = { p: { planet_id: 'p', voronoi_num_cells: 256, voronoi_seed: 0,
      projection: 'equirectangular', width: 32, height: 16, elevation_min_m: -2000,
      elevation_max_m: 2000, sea_level_m: 0, format_version: '4',
      time: { reference_year_days: 365, reference_month_days: 365 / 12 } } }
    async function install(compatible: boolean) {
      for (const [layer, algorithm] of Object.entries(contract.algorithms)) {
        const value = { algorithm: compatible ? algorithm : 99, format: contract.format, layer }
        products.set('layers/' + layer + '/derived/build-origin.json',
          jsonBlob({ ...value, revision: await sha256(new Blob([JSON.stringify(value)])) }))
      }
      const proof = await buildProof(products, files.get('world.yaml')!)
      files.set('build_profile.json', jsonBlob({ world: id, branch: null, engines: [],
        browser_cache: { ...proof, savedAt: created, maps, inputs, chain: [] } }))
      for (const [key, file] of products) files.set(key, file)
    }
    await install(true)
    const loaded = await inspectFolder(dir)
    expect(loaded.inputsOnly).toBe(false)
    expect(loaded.project.build?.inputHash).toBe(await sha256(loaded.project.creationSnapshot!))
    files.set('maps/p/climate/climate_monthly.msgpack', new Blob(['edit']))
    expect((await restoreDirectory(dir)).project.build).toBeUndefined()
    await install(false)
    expect((await restoreDirectory(dir)).inputsOnly).toBe(true)
    await install(true)
    files.set(stellar, new Blob(['name: Edited']))
    expect((await restoreDirectory(dir)).inputsOnly).toBe(true)
  })

  it('rolls a failed directory commit back without touching files outside the plan', async () => {
    const { files } = await prepareDirectory(await project())
    files.set('notes.txt', new Blob(['private']))
    const { folder, project: current } = await inspectFolder(directory(files, header))
    const pending: Journal[] = []
    const next = { ...current, documents: { 'documents/new.md': 'Not committed' } }
    await expect(writeFolder(folder, next, async journal => { pending.push(journal) })).rejects.toMatchObject({ name: 'QuotaExceededError' })
    expect(files.has('documents/new.md')).toBe(true)
    await rollback(folder.root, pending[0])
    await rollback(folder.root, pending[0])
    await discardJournal(folder.root, pending[0])
    expect(files.has('documents/new.md')).toBe(false)
    expect(await files.get('notes.txt')?.text()).toBe('private')
    expect((await readFolder(folder)).id).toBe(id)
  })

  it('rejects concurrent edits, then reads the native notes and CLI branches on explicit reopen', async () => {
    const source = await project()
    source.documents = { 'documents/test.md': 'A' }
    const { files } = await prepareDirectory(source)
    const dir = directory(files)
    const { folder } = await inspectFolder(dir)
    files.set('documents/test.md', new Blob(['B']))
    await expect(writeFolder(folder, source, async () => {})).rejects.toMatchObject({ code: 'changed' })
    await expect(restoreDirectory(dir)).rejects.toThrow()
    files.set('branches/ice/branch.yaml', new Blob(['name: ice\nfork_layer: climate\ntags: [north]\ncreated: ' + created]))
    const opened = await inspectFolder(dir)
    expect(opened.project.documents).toEqual({ 'documents/test.md': 'B' })
    expect(opened.project.branches?.[0]).toMatchObject({ name: 'ice', tags: ['north'] })
    const changed = { ...opened.project, documents: { 'documents/test.md': 'C' } }
    const saved = await writeFolder(opened.folder, changed, async () => {})
    const confirmed = await readFolder(saved)
    expect(confirmed.documents).toEqual(changed.documents)
    expect(confirmed.branches?.[0].tags).toEqual(['north'])
  })

  it('reviews the authored files even when quota estimates are unavailable and rechecks before saving', async () => {
    vi.stubGlobal('navigator', {})
    const source = await project()
    source.documents = { 'documents/coast.md': '# Coast', 'documents/trash/overview/test.md': '# Draft' }
    const info = await browserCopyImpact(source)
    expect(info.available).toBeNull()
    expect(info.documents).toBe(1)
    expect(info.bytes).toBeGreaterThan(0)
    vi.stubGlobal('navigator', { storage: { estimate: async () => ({ quota: 12, usage: 12 }) } })
    await expect(saveReviewedCopy(source, { id: 'terra-copy', name: 'New' })).rejects.toThrow('capacity')
    expect(source.id).toBe(id)
    expect(source.documents['documents/coast.md']).toBe('# Coast')
  })

  it('shares unchanged files and expands the branch cache without losing bytes', async () => {
    const { branchProduct, shareProducts } = await import('./branchFiles')
    const root = await project()
    const key = 'layers/civilization/derived/settlements.json'
    const original = jsonBlob({ towns: Array(15000).fill('Hillside') })
    const base = new Blob(['unchanged'])
    root.build = { files: new Map([['same', base]]), maps: {}, inputHash: '', savedAt: created }
    const stored = await shareProducts(root, { ...root.build, files: new Map([
      ['same', base.slice()], [key, original],
    ]) })
    expect(stored.files.get('same')).toBe(base)
    expect(stored.files.get(key)!.size).toBeLessThan(original.size)
    expect(await sha256((await branchProduct(stored, key))!)).toEqual(await sha256(original))
    stored.gzip[key]--
    await expect(branchProduct(stored, key)).rejects.toThrow()
  })

  it('keeps overrides in their native branch paths through directory and TAR round trips', async () => {
    vi.stubGlobal('navigator', {})
    const { branchView } = await import('./branchFiles')
    const { readCreationSnapshot } = await import('./creationSnapshot')
    const parent = { name: 'summer', created, parent: null, fork_layer: 'astronomy', climate_source: 'engine' as const,
      inputs: new Map([[stellar, jsonBlob({ name: 'Bright' })]]) }
    const original = await project()
    original.branches = [parent, { ...parent, name: 'dry', parent: 'summer', fork_layer: 'climate', inputs: new Map() }]
    const files = new Map<string, Blob>()
    const dir = directory(files)
    await saveDirectory(dir, await prepareDirectory(original))
    expect(files.has('branches/summer/' + stellar)).toBe(true)
    expect(files.has('branches/dry/branch.yaml')).toBe(true)
    const restored = (await restoreDirectory(dir)).project
    const imported = await importWorldData(await exportWorldData(restored))
    const view = await branchView(imported, 'dry')
    expect(await (await readCreationSnapshot(view.creationSnapshot!)).parse(stellar)).toEqual({ name: 'Bright' })
    expect(await (await readCreationSnapshot(imported.creationSnapshot!)).files.get(stellar)!.text()).toBe('name: Local Star\n')
    files.set('branches/summer/' + stellar, jsonBlob({ name: 'Changed' }))
    await expect(restoreDirectory(dir)).rejects.toThrow()
  })

  it('refuses invalid branch links and inputs above a fork', async () => {
    const original = await project()
    const row = { name: 'snow', created, parent: null, fork_layer: 'climate', climate_source: 'engine' as const, inputs: new Map() }
    for (const branches of [[{ ...row, parent: 'snow' }], [{ ...row, parent: 'lost' }], [row, row],
      [{ ...row, name: '../bad' }], [{ ...row, inputs: new Map([[stellar, jsonBlob({})]]) }]]) {
      await expect(exportWorldData({ ...original, branches })).rejects.toThrow()
    }
  })

  it('keeps private Markdown in native locations and detects changes outside the editor', async () => {
    vi.stubGlobal('navigator', {})
    const original = await project()
    const key = 'layers/ecology/input/海岸与群落.md'
    original.documents = { [key]: '# 海岸\r\n' }
    const plan = await prepareDirectory(original)
    const files = new Map<string, Blob>()
    const dir = directory(files)
    await saveDirectory(dir, plan)
    expect(await files.get(key)?.text()).toBe(original.documents[key])
    expect((await restoreDirectory(dir)).project.documents).toEqual(original.documents)
    files.set(key, new Blob(['external']))
    await expect(restoreDirectory(dir)).rejects.toMatchObject({ code: 'changed' })
  })

  it('publishes the root last, restores an independent copy and refuses a second save', async () => {
    vi.stubGlobal('navigator', {})
    const plan = await prepareDirectory(await project())
    const files = new Map<string, Blob>()
    const dir = directory(files)
    await saveDirectory(dir, plan)
    expect([...files.keys()].pop()).toBe('world.yaml')
    expect(await files.get(stellar)?.text()).toBe('name: Local Star\n')
    await expect(saveDirectory(dir, plan)).rejects.toMatchObject({ code: 'occupied' })
    const other = directory(new Map([['world.yaml', jsonBlob({})]]))
    Object.defineProperty(other, 'name', { value: 'other' })
    await expect(saveDirectory(other, plan)).rejects.toMatchObject({ code: 'occupied' })
    files.set('branches/other/branch.yaml', new Blob(['extra']))
    const restored = await restoreDirectory(dir)
    expect(restored.inputsOnly).toBe(false)
    expect(restored.project.id).toEqual(id)
    expect(await sha256(restored.project.creationSnapshot!)).toBe(await sha256(plan.files.get('experiments/browser-project/creation.tar.gz')!))
    expect(await files.get('branches/other/branch.yaml')?.text()).toBe('extra')
  })

  it('keeps an interrupted directory unpublished and blocks concurrent writers', async () => {
    const plan = await prepareDirectory(await project())
    const files = new Map<string, Blob>()
    const dir = directory(files, stellar)
    vi.stubGlobal('navigator', { locks: { request: async (_: string, _opts: unknown, grant: (lock: null) => void) => grant(null) } })
    await expect(saveDirectory(dir, plan)).rejects.toMatchObject({ code: 'busy' })
    expect(files.size).toBe(0)
    vi.stubGlobal('navigator', {})
    await expect(saveDirectory(dir, plan)).rejects.toMatchObject({ name: 'QuotaExceededError' })
    expect(files.has('world.yaml')).toBe(false)
    await expect(restoreDirectory(dir)).rejects.toMatchObject({ code: 'incomplete' })
    await expect(saveDirectory(dir, plan)).rejects.toMatchObject({ code: 'occupied' })
  })

  it('detects edited inputs, missing descriptors and incompatible or unsafe entries', async () => {
    const { files } = await prepareDirectory(await project())
    const dir = directory(files)
    files.set(stellar, new Blob(['name: Local Moon\n']))
    await expect(restoreDirectory(dir)).rejects.toMatchObject({ code: 'changed' })
    const original = JSON.parse(await files.get(header)!.text())
    files.delete(header)
    await expect(restoreDirectory(dir)).rejects.toMatchObject({ code: 'incomplete' })
    files.set(header, jsonBlob({ ...original, format: 2 }))
    await expect(restoreDirectory(dir)).rejects.toMatchObject({ code: 'version' })
    for (const path of ['../world.yaml', 'build/maps/p/../bad', 'build/maps/p/CON.txt']) {
      files.set(header, jsonBlob({ ...original, index: { version: 1, entries: [{ path, bytes: 1 }] } }))
      await expect(restoreDirectory(dir)).rejects.toMatchObject({ code: 'invalid' })
    }
  })

  it('isolates outdated builds without losing them on recovery', async () => {
    const source = await project()
    const files = new Map([['build_profile.json', jsonBlob({ world: id, engines: [] })]])
    for (const file of ['map.yaml', 'terrain/exchange.png', 'mesh/cvt_mesh.msgpack.gz',
      'climate/climate_monthly.msgpack', 'climate/climate_yearly.msgpack']) {
      files.set('maps/p/' + file, new Blob(['test']))
    }
    source.build = { files, maps: { p: { planet_id: 'p', voronoi_num_cells: 256,
      voronoi_seed: 0, projection: 'equirectangular', width: 32, height: 16, elevation_min_m: -2000,
      elevation_max_m: 2000, sea_level_m: 0, format_version: '4',
      time: { reference_year_days: 365, reference_month_days: 365 / 12 } } },
      savedAt: created, inputHash: 'b'.repeat(64) }
    expect(await browserBuildOrigin(source.build)).toEqual({ versions: [], protected_layers: [] })
    const pin = 'layers/geological/derived/terrain-pin.json'
    files.set(pin, jsonBlob({ format: 1 }))
    expect(await browserBuildOrigin(source.build)).toMatchObject({
      pinned_layers: ['astronomy', 'geological'], protected_layers: ['astronomy', 'geological'],
      protected_operations: ['region', 'city', 'lab', 'branch'],
    })
    files.delete(pin)
    const receipt = 'layers/astronomy/derived/build-origin.json'
    const data = { algorithm: 99, format: 1, layer: 'astronomy', software: '2.0.0' }
    files.set(receipt, jsonBlob({ ...data, revision: await sha256(jsonBlob(data)) }))
    const plan = await prepareDirectory(source)
    expect(plan.stale).toBe(true)
    expect(plan.files.has('maps/p/map.yaml')).toBe(false)
    expect(plan.files.has('experiments/browser-project/build/maps/p/map.yaml')).toBe(true)
    const restored = await restoreDirectory(directory(plan.files))
    expect(restored.project.build?.inputHash).toBe(source.build.inputHash)
    expect(restored.project.build?.files.size).toBe(files.size)
    const repacked = await importWorldData(await exportWorldData(restored.project))
    expect(await browserBuildOrigin(repacked.build)).toEqual({ versions: ['2.0.0'], protected_layers: ['astronomy'],
      protected_operations: ['region', 'city', 'lab', 'branch'] })
    const changed = { ...data, algorithm: 1, writers: { branch: 2 } }
    files.set(receipt, jsonBlob({ ...changed, revision: await sha256(jsonBlob(changed)) }))
    expect((await browserBuildOrigin(source.build)).protected_operations).toEqual(['branch'])
    const copy = await copyBuildInputs(repacked, { id: 'terra-copy', name: 'New' })
    expect(copy.build).toBeUndefined()
    expect(copy.creationSnapshot).toBeDefined()
    expect(repacked.build?.files.get(receipt)).toBeDefined()
    files.set(receipt, jsonBlob({ ...data, algorithm: 1, revision: await sha256(jsonBlob(data)) }))
    expect((await browserBuildOrigin(source.build)).protected_layers).toEqual(['astronomy'])
  })

  it('recovers portable drafts and branches on an unindexed CLI folder without claiming a build', async () => {
    const { EARTH_PARAMS } = await import('../playground/temperatureDraft')
    const root = await project()
    const key = crypto.randomUUID()
    root.branches = [{ name: 'air', parent: null, created, fork_layer: 'climate', climate_source: 'engine', inputs: new Map() }]
    root.temperatureDrafts = [{ id: key, planet: 'p', branch: 'air', source: 'Local', defaults: false, updatedAt: 123,
      params: EARTH_PARAMS, grid: new Blob([new Float32Array(180 * 90).fill(0.25)]) }]
    const { files } = await prepareDirectory(root)
    files.delete(header)
    for (const name of files.keys()) if (name.startsWith('experiments/browser-project/')) files.delete(name)
    const dir = directory(files)
    for (const restored of [await restoreDirectory(dir), await inspectFolder(dir)]) {
      expect(restored.project.build).toBeUndefined()
      expect(restored.project.branches?.[0].name).toBe('air')
      const draft = restored.project.temperatureDrafts![0]
      expect(draft.branch).toBe('air')
      expect(await sha256(draft.grid)).toBe(await sha256(root.temperatureDrafts[0].grid))
    }
    files.delete('experiments/temperature/' + key + '.f32')
    await expect(restoreDirectory(dir)).rejects.toThrow()
  })

  it('imports a marked CLI starter only as inputs and rejects missing mandatory files', async () => {
    const { files } = await prepareDirectory(await project())
    files.delete(header)
    files.delete('experiments/browser-project/world-data.json')
    files.delete('experiments/browser-project/creation.tar.gz')
    const dir = directory(files)
    expect(await restoreDirectory(dir)).toMatchObject({ inputsOnly: true, project: { id, name } })
    files.delete(stellar)
    await expect(restoreDirectory(dir)).rejects.toMatchObject({ code: 'unsupported' })
  })
})
