import { describe, expect, it } from 'vitest'
import { checkpointFiles, readHistory, restoreCheckpoint } from './branchHistory'
import { branchView, shareProducts } from './branchFiles'
import { jsonBlob, readCreationSnapshot, sha256, writeCreationSnapshot } from './creationSnapshot'
import { exportStarterWorld } from './starterWorld'
import { exportWorldData, importWorldData, readTar, writeTar } from './worldDataArchive'
import { checkBuild } from './worldDataIntegrity'
import type { BrowserWorldBuild, LocalProject } from './elevationProject'

const project = { id: 'isle', name: 'Isle', updatedAt: 0, layers: [] }
const path = 'world-data.json'
const index = 'checksums.json'
const directory = 'layers/civilization/derived/'
const key = 'a'.repeat(64)
const fingerprint = 'b'.repeat(64)
const planet = 'isle_1'
const grid = { level: 1, fingerprint, network_key: key, shipping_routes: 0 }
const geometry = { level: 1, grid: fingerprint, key, planet, nodes: [] }
const towns = { schema: 'settlements-v3', planet: { id: planet }, grid,
  summary: { n_settlements: 1 }, settlements: [{ id: 'port' }] }
const shipping = { ...geometry, schema: 'shipping-v1', routes: [] }

function build(): BrowserWorldBuild {
  const files = new Map([
    ['build_profile.json', jsonBlob({ world: project.id, engines: [{ layer: 'civilization', success: true }] })],
    [directory + 'settlements.json', jsonBlob(towns)],
    [directory + 'roads.json', jsonBlob({ ...geometry, schema: 'roads-v1', routes: [], segments: [] })],
    [directory + 'districts.json', jsonBlob({ ...geometry, schema: 'districts-v1', districts: [], edges: [] })],
    [directory + 'shipping.json', jsonBlob(shipping)],
  ])
  for (const name of ['map.yaml', 'terrain/exchange.png', 'mesh/cvt_mesh.msgpack.gz',
    'climate/climate_monthly.msgpack', 'climate/climate_yearly.msgpack']) {
    files.set('maps/' + planet + '/' + name, new Blob(['data']))
  }
  return { inputHash: key, savedAt: new Date(0).toISOString(), files,
    maps: { [planet]: { planet_id: planet, voronoi_num_cells: 256, voronoi_seed: 42, projection: 'equirectangular',
      width: 32, height: 16, elevation_min_m: -2000, elevation_max_m: 2000, sea_level_m: 0, format_version: '4',
      time: { reference_year_days: 365, reference_month_days: 365 / 12 } } } }
}

describe('world archive versions and byte integrity', () => {
  it('upgrades legacy exports in memory without rewriting the source or trusting the app release', async () => {
    const files = await readTar(await exportWorldData(project))
    files.delete(index)
    files.set(path, jsonBlob({ type: 'dreamulator-world-data', version: 1, ...project, published: false }))
    const legacy = writeTar(files)
    const upgraded = await readTar(await exportWorldData(await importWorldData(legacy)))
    expect(upgraded.has(index)).toBe(true)
    expect(JSON.parse(await upgraded.get(path)!.text())).toMatchObject({ version: 2, dreamulatorVersion: expect.any(String) })
    expect((await readTar(legacy)).has(index)).toBe(false)
  })

  it('refuses an unsupported future archive before trying to interpret its data', async () => {
    const files = new Map([[path, jsonBlob({ type: 'dreamulator-world-data', version: 3 })]])
    await expect(importWorldData(writeTar(files))).rejects.toMatchObject({ reason: 'version', path: '3' })
  })

  it('checks the descriptor itself, unlisted files, the index and duplicate records', async () => {
    const files = await readTar(await exportWorldData(project))
    const header = files.get(path)!
    files.set(path, new Blob([(await header.text()).replace('Isle', 'Isla')]))
    await expect(importWorldData(writeTar(files))).rejects.toMatchObject({ reason: 'changed', path })
    files.set(path, header)
    files.set('extra', new Blob())
    await expect(importWorldData(writeTar(files))).rejects.toMatchObject({ reason: 'extra', path: 'extra' })
    files.delete('extra')
    const data = JSON.parse(await files.get(index)!.text())
    files.set(index, jsonBlob({ ...data, entries: [...data.entries, data.entries[0]] }))
    await expect(importWorldData(writeTar(files))).rejects.toMatchObject({ reason: 'invalid', path: index })
    files.delete(index)
    await expect(importWorldData(writeTar(files))).rejects.toMatchObject({ reason: 'missing', path: index })
  })
})

describe('declared civilization products, including old archives without checksums', () => {
  it('round trips an unassigned frontier, separate lake area and connectivity evidence', async () => {
    const data = build()
    const file = directory + 'districts.json'
    const district = { ...geometry, schema: 'districts-v1', nodes: [[0, 0], [1, 0]], edges: [[0, 1, -1, 0]],
      districts: [{ id: 'district', name: 'Port', center: 'port', members: ['port'], area_km2: 123, lake_area_km2: 4 }],
      unclaimed: 1, unclaimed_reasons: { isolated: 1, unresolved: 0, no_seat: 0 } }
    data.files.set(file, jsonBlob(district))
    const creationSnapshot = await exportStarterWorld(
      { template: 'minimal', id: project.id, title: project.name, seed: 43 },
      { root: { metadata: { tags: [] }, planet_ids: [planet], layers: {} }, inputs: {
        'layers/astronomy/input/stellar.yaml': 'name: Star\n',
        'layers/geological/input/planets.yaml': 'planets: []\n',
      } }, new Date(0).toISOString())
    const restored = await importWorldData(await exportWorldData({
      ...project, creationKind: 'starter', creationSnapshot, build: data,
    }))
    expect(JSON.parse(await restored.build!.files.get(file)!.text())).toEqual(district)
  })

  it.each(['roads', 'districts', 'shipping', 'settlements'])('requires declared %s even when empty', async name => {
    const data = build()
    data.files.delete(directory + name + '.json')
    await expect(checkBuild(project.id, data)).rejects.toMatchObject({ reason: 'missing' })
  })

  it('distinguishes a pre-shipping build and a pre-network build from a missing layer', async () => {
    const data = build()
    data.files.delete(directory + 'shipping.json')
    data.files.set(directory + 'settlements.json', jsonBlob({ ...towns, grid: { ...grid, shipping_routes: undefined } }))
    await checkBuild(project.id, data)
    data.files.set(directory + 'settlements.json', jsonBlob({ ...towns, schema: 'settlements-v2', grid: null }))
    data.files.set(directory + 'roads.json', jsonBlob(null))
    data.files.delete(directory + 'districts.json')
    await checkBuild(project.id, data)
  })

  it.each([{ grid: key }, { key: fingerprint }, { planet: 'elsewhere' }, { level: 2 },
    { routes: [{ from: 'port', to: 'port' }] }])('rejects inconsistent shipping metadata %o', async change => {
    const data = build()
    data.files.set(directory + 'shipping.json', jsonBlob({ ...shipping, ...change }))
    await expect(checkBuild(project.id, data)).rejects.toMatchObject({ reason: 'mismatch' })
  })

  it('rejects references to unknown towns and unsupported product versions', async () => {
    const data = build()
    data.files.set(directory + 'districts.json', jsonBlob({ ...geometry, schema: 'districts-v1', edges: [],
      districts: [{ center: 'port', members: ['lost'] }] }))
    await expect(checkBuild(project.id, data)).rejects.toMatchObject({ reason: 'mismatch' })
    data.files.set(directory + 'settlements.json', jsonBlob({ ...towns, schema: 'settlements-v4' }))
    await expect(checkBuild(project.id, data)).rejects.toMatchObject({ reason: 'version' })
  })
})

it('checks the six-face identity against the backed up map before restoring', async () => {
  const data = build()
  const grid = { id: 'eac-v1:face-row-column:96', face_size: 96, num_cells: 55296 }
  const path = 'maps/' + planet + '/map.yaml'
  data.maps[planet].simulation_grid = grid
  data.maps[planet].voronoi_num_cells = grid.num_cells
  data.files.set(path, jsonBlob({ simulation_grid: grid }))
  await checkBuild(project.id, data)
  const product = { source: 'material', authority: 'simulation' } as const
  data.maps[planet].terrain_product = product
  await expect(checkBuild(project.id, data)).rejects.toMatchObject({ reason: 'mismatch', path })
  data.files.set(path, jsonBlob({ simulation_grid: grid, terrain_product: product }))
  await checkBuild(project.id, data)
  data.maps[planet].format_version = '999'
  await expect(checkBuild(project.id, data)).rejects.toMatchObject({ reason: 'version' })
  data.maps[planet].format_version = '4'
  data.files.set(path, jsonBlob({ simulation_grid: { ...grid, id: grid.id + '-other' } }))
  await expect(checkBuild(project.id, data)).rejects.toMatchObject({ reason: 'mismatch', path })
  grid.face_size = 160
  await expect(checkBuild(project.id, data)).rejects.toMatchObject({ reason: 'invalid', path: 'build.json' })
})


describe('history with complete builds', () => {
  async function pin(files: Map<string, Blob>) {
    const history = new Map<string, Blob>()
    const entries: Record<string, [string, number]> = {}
    for (const [name, file] of files) {
      const hash = await sha256(file)
      entries[name] = [hash, 0]
      history.set('branch-history/' + hash + '.blob', file)
    }
    const manifest = jsonBlob({ version: 1, chain: ['land', 'air'], files: entries })
    const id = await sha256(manifest)
    history.set('branch-history/' + id + '.json', manifest)
    return { id, history }
  }

  it('keeps input-only history usable without claiming it has built results', async () => {
    const files = new Map([
      ['world.yaml', jsonBlob({ metadata: { name: project.id } })],
      ['branches/land/branch.yaml', jsonBlob({ name: 'land', parent: null, fork_layer: 'geological',
        created: '2027-01-01', description: '', climate_source: 'engine' })],
      ['branches/air/branch.yaml', jsonBlob({ name: 'air', parent: 'land', fork_layer: 'climate',
        created: '2027-01-02', description: '', climate_source: 'engine' })],
    ])
    const { id, history } = await pin(files)
    const copy = await restoreCheckpoint(history, id, 'recovered')
    expect(copy.branches?.map(b => b.name)).toEqual(['land', 'air'])
    expect((await branchView(copy, 'air')).build).toBeUndefined()
  })

  it('restores only the chosen lineage, with maps, compressed products, notes and stale state', async () => {
    const base = new Map([['world.yaml', jsonBlob({ metadata: { name: project.id } })]])
    const creationSnapshot = await writeCreationSnapshot(project.id, base)
    const common = { inputs: new Map<string, Blob>(), created: '2027-01-02', climate_source: 'engine' as const }
    const root: LocalProject = { ...project, creationSnapshot, creationKind: 'starter', build: build(),
      documents: { 'documents/story.md': 'original' }, branches: [
        { ...common, name: 'land', parent: null, fork_layer: 'geological', build: build() },
        { ...common, name: 'air', parent: 'land', fork_layer: 'climate' },
        { ...common, name: 'other', parent: null, fork_layer: 'climate' },
      ] }
    root.build!.inputHash = await sha256(creationSnapshot)
    const profile = 'build_profile.json'
    const child = build()
    const addProof = async (b: BrowserWorldBuild, world: string) => {
      const data = JSON.parse(await b.files.get(profile)!.text())
      b.files.set(profile, jsonBlob({ ...data, temporary_seed: 0, browser_cache: { world } }))
    }
    await addProof(root.branches![0].build!, key)
    await addProof(child, await sha256(base.get('world.yaml')!))
    const data = new Blob([new Uint8Array(100_000)])
    const field = 'maps/isle_1/climate/field.npy'
    child.files.set(field, data)
    root.branches![1].build = await shareProducts(root, child)
    const files = await checkpointFiles(root, 'air')
    const { id, history } = await pin(files)
    root.build!.files.clear()
    const checked = await readHistory(new Map(history))
    const restored = await restoreCheckpoint(checked, id, 'recovered')
    expect(restored.branches?.map(b => b.name)).toEqual(['land', 'air'])
    expect(restored.documents).toEqual(root.documents)
    expect(restored.build!.inputHash).toEqual(await sha256(restored.creationSnapshot!))
    const branch = await branchView(restored, 'air')
    const world = (await readCreationSnapshot(branch.creationSnapshot!)).files.get('world.yaml')!
    const proof = JSON.parse(await branch.build!.files.get(profile)!.text())
    expect(proof.temporary_seed).toBe(0)
    expect(proof.browser_cache.world).toBe(await sha256(world))
    expect(JSON.parse(await restored.branches![0].build!.files.get(profile)!.text()).browser_cache.world).toBe(key)
    expect(branch.build!.inputHash).toBe(key)
    expect(await sha256(branch.build!.files.get(field)!)).toBe(await sha256(data))
    for (const b of [restored.build, restored.branches![0].build, branch.build]) {
      expect(JSON.parse(await b!.files.get('build_profile.json')!.text()).world).toBe('recovered')
      expect(b!.files.has(directory + 'settlements.json')).toBe(true)
    }
    history.set('branch-history/' + await sha256(data) + '.blob', new Blob(['corrupt']))
    await expect(restoreCheckpoint(history, id, 'other')).rejects.toThrow()
  })
})
