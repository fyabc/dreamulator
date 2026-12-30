import { describe, expect, it } from 'vitest'
import { jsonBlob } from './creationSnapshot'
import { exportStarterWorld } from './starterWorld'
import { exportWorldData, importWorldData, readTar, writeTar } from './worldDataArchive'
import { checkBuild } from './worldDataIntegrity'
import type { BrowserWorldBuild } from './elevationProject'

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
