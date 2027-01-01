import { readBrowserSystem, writeStructure } from '../stellar/storage'
import { describe, expect, it } from 'vitest'
import { decompressBounded, readCreationSnapshot, writeCreationSnapshot } from './creationSnapshot'
import { exportStarterWorld, readStarterSnapshot, type StarterFiles, type StarterSettings } from './starterWorld'
import { copyWorldBackup } from './worldImport'
import { readWorldBackup, importWorldData, exportWorldData, writeTar } from './worldDataArchive'
import { browserParameterLab, readBrowserParameters, writeBrowserParameters } from './worldParameters'

const settings: StarterSettings = { template: 'minimal', id: 'terra-lab', title: '试验世界', seed: 0 }
const created = '2026-11-21T09:00:00.000Z'
const template: StarterFiles = {
  root: { metadata: { tags: ['terrestrial'] }, planet_ids: ['planet_terra'], layers: {} },
  inputs: { 'layers/astronomy/input/stellar.yaml': 'name: Local Star\n',
    'layers/geological/input/planets.yaml': 'planets: []\n' },
}

describe('starter world snapshots', () => {
  it('accepts CLI timestamps and tar record padding without accepting path overrides outside the world', async () => {
    const { files } = await readCreationSnapshot(await exportStarterWorld(settings, template, created))
    files.set('world.yaml', new Blob(['metadata:\n  name: terra-lab\n  description: Test\n  tags: [browser-starter]\nseed: {seed: 42}\nplanet_ids: [planet_terra]\n']))
    const payload = await decompressBounded(await writeCreationSnapshot(settings.id, files), 65536)
    const pack = async (record: string) => {
      const header = new Uint8Array(await writeTar(new Map([['././@PaxHeader', new Blob([record])]]))
        .slice(0, 1024).arrayBuffer())
      header[156] = 120
      header.fill(32, 148, 156)
      const sum = header.subarray(0, 512).reduce((s, n) => s + n, 0)
      header.set(new TextEncoder().encode(sum.toString(8).padStart(6, '0') + '\0 '), 148)
      const body = new Blob([header, payload, new Uint8Array(2048)])
      const zipped = await new Response(body.stream().pipeThrough(new CompressionStream('gzip'))).blob()
      return new File([zipped], 'cli.tar.gz')
    }
    const project = await readWorldBackup(await pack('28 mtime=1797625925.2585592\n'))
    expect(project).toMatchObject({ id: 'terra-lab', name: 'Test', creationKind: 'starter' })
    expect((await importWorldData(await exportWorldData(project))).name).toBe('Test')
    await expect(readWorldBackup(await pack('14 path=../xx\n'))).rejects.toThrow()
  })

  it('previews a standalone creation archive without saving and reopens the copy with its original inputs', async () => {
    const snapshot = await exportStarterWorld(settings, template, created)
    const source = await readWorldBackup(new File([snapshot], 'creation.tar.gz'))
    expect(source).toMatchObject({ id: settings.id, creationKind: 'starter' })
    const copy = await copyWorldBackup(source, { id: 'second', name: '试验世界副本' })
    const reopened = await importWorldData(await exportWorldData(copy))
    const restored = await readCreationSnapshot(reopened.creationSnapshot!)
    expect(await readStarterSnapshot(restored)).toEqual({ id: 'second', title: '试验世界副本' })
    expect(await restored.parse('world.yaml')).toMatchObject({ seed: { seed: settings.seed } })
    for (const [path, input] of Object.entries(template.inputs)) expect(await restored.files.get(path)?.text()).toBe(input)
    expect((await readCreationSnapshot(source.creationSnapshot!)).id).toBe(settings.id)
  })

  it('stores a formal grid override in a starter snapshot and preserves other inputs', async () => {
    const defaults = { num_cells: 100_000, min_cells: 100, max_cells: 200_000, planet: { rotation_period_days: 1, albedo: 0.3 } }
    const planets = 'layers/geological/input/planets.yaml'
    const input = '# Original planets\nplanets:\n  - id: planet_terra\n    name: Terra\n    radius: 1.0\n'
    const archive = await exportStarterWorld(settings, { ...template, inputs: { ...template.inputs, [planets]: input } }, created)
    const before = await readBrowserParameters(archive, defaults, 'first')
    expect(before).toMatchObject({ num_cells: 101_400, source: planets })
    expect(before.planet).toMatchObject(defaults.planet)
    const edit = { planetId: 'planet_terra', changes: { 'eps.mixed_layer_depth_m': 18 }, revision: 'first' }
    const edited = await writeBrowserParameters(archive, edit, defaults)
    const reopened = await readBrowserParameters(edited, defaults, 'second')
    const fields = browserParameterLab(reopened, null).parameters
    expect(fields.find(p => p.id === 'eps.mixed_layer_depth_m')?.value).toBe(18)
    expect(fields.find(p => p.id === 'eps.bare_land_albedo')?.value).toBe(0.2)
    expect(await (await readCreationSnapshot(edited)).files.get(planets)?.text()).toBe(input)
    await expect(writeBrowserParameters(edited, { ...edit, changes: { 'eps.maximum_ice_albedo': 0.1 } }, defaults)).rejects.toThrow()
    const withGrid = await writeBrowserParameters(archive, { num_cells: 256, revision: 'first' }, defaults)
    const planet = { rotation_period_days: 1.75, albedo: 0.45 }
    const updated = await writeBrowserParameters(withGrid, { planet, revision: 'second' }, defaults)
    const rebuilt = await readCreationSnapshot(updated)
    expect(await readStarterSnapshot(rebuilt)).toEqual({ id: settings.id, title: settings.title })
    expect(await rebuilt.files.get(planets)?.text()).toContain('# Original planets')
    expect(await rebuilt.files.get('layers/astronomy/input/stellar.yaml')?.text()).toBe('name: Local Star\n')
    expect(await readBrowserParameters(updated, defaults, 'third')).toMatchObject({ num_cells: 216, planet })
  })

  it('overrides the active grid alias without reformatting the template', async () => {
    const path = 'layers/geological/input/terrain_config.yaml'
    const text = '# Template\nterrain:\n  num_cells: 100000 # grid\n  lat_bias: 0.33\n'
    const files = { ...template, inputs: { ...template.inputs, [path]: text } }
    const archive = await exportStarterWorld({ ...settings, num_cells: 50000 }, files, created)
    const snapshot = await readCreationSnapshot(archive)
    expect(await snapshot.files.get(path)?.text()).toBe(text.replace('100000', '50784'))
    expect(files.inputs[path]).toBe(text)
  })

  it('keeps the template inputs and seed but creates no derived files', async () => {
    const snapshot = await readCreationSnapshot(await exportStarterWorld(settings, template, created))
    expect(await readStarterSnapshot(snapshot)).toEqual({ id: settings.id, title: settings.title })
    expect(await snapshot.parse('world.yaml')).toMatchObject({ metadata: {
      description: settings.title, created, tags: ['terrestrial', 'browser-starter'],
    }, seed: { seed: 0 }, planet_ids: ['planet_terra'] })
    expect([...snapshot.files.keys()]).toEqual(['world.yaml', ...Object.keys(template.inputs)])
    expect(await snapshot.files.get('layers/astronomy/input/stellar.yaml')?.text()).toBe('name: Local Star\n')
  })

  it('does not accept a derived file as part of a starter backup', async () => {
    const snapshot = await readCreationSnapshot(await exportStarterWorld(settings, template, created))
    snapshot.files.set('maps/planet_terra/elevation.png', new Blob(['not an image']))
    const archive = await writeCreationSnapshot(settings.id, snapshot.files)
    await expect(readStarterSnapshot(await readCreationSnapshot(archive))).rejects.toThrow('Unsupported starter snapshot')
  })

  it('rejects the reserved reference ID and invalid seeds', async () => {
    await expect(exportStarterWorld({ ...settings, id: 'earth' }, template, created)).rejects.toThrow('Invalid starter')
    await expect(exportStarterWorld({ ...settings, seed: 1.5 }, template, created)).rejects.toThrow('Invalid starter')
  })
})

it('adds a planet to a YAML starter without changing the primary input or dropping comments', async () => {
  const path = 'layers/geological/input/planets.yaml'
  const starter = await exportStarterWorld(settings, { ...template, inputs: {
    'layers/astronomy/input/stellar.yaml': 'stars: [{ id: sun, name: Sun, mass: 1 }]\n',
    [path]: '# retained\nplanets:\n  - id: planet_terra\n    name: Terra\n    orbits: sun\n    radius: 1\n    mass: 1\n',
  } }, created)
  const id = 'planet_0123456789abcdef'
  const name = 'New Planet'
  const archive = await writeStructure(starter, { structure: 'add', revision: '1', values: { id, name, parent: 'sun', preset: 'rock' } }, undefined, {
    body: { id, name, body_type: 'planet' },
    planet: { id, name, orbits: 'sun', planet_type: 'terrestrial', mass: 1, radius: 1, rotation_period_days: 1, axial_tilt_deg: 0 },
    orbit: { body_id: id, parent_id: 'sun', semi_major_axis_au: 2, eccentricity: 0 },
    period: 1033, tight: false,
  })
  expect((await readBrowserSystem(archive)).orbits[0].body_id).toBe(id)
  expect(await (await readCreationSnapshot(archive)).files.get(path)?.text()).toContain('# retained')
  const restored = await writeStructure(archive, { structure: 'remove', revision: '2', target: id, confirmed: [id] })
  expect((await readBrowserSystem(restored)).bodies).toEqual((await readBrowserSystem(starter)).bodies)
})

describe('browser Material simulation presets', () => {
  const path = 'layers/geological/input/terrain_config.yaml'
  const defaults = { num_cells: 100000, min_cells: 100, max_cells: 200000,
    planet: { rotation_period_days: 1, albedo: 0.3 } }
  const material: StarterFiles = {
    ...template,
    info: { id: 'earthlike', num_nodes: 153600, material_section: 'plates', plate_algorithm: 'material',
      title: { zh: '', en: '' }, description: { zh: '', en: '' }, parameter_defaults: {}, presets: {},
      precision: { mode: 'generated', material_face_pixels: 2560, exchange_width: 4096,
        exchange_height: 2048, truth_width: 8192, truth_height: 4096, truth_min_cells: 100000,
        exchange_error: null, truth_error: null } },
    inputs: { ...template.inputs, [path]: 'terrain:\n  num_nodes: 153600\nplates:\n  plate_algorithm: material\n' },
  }
  it.each([55296, 153600, 221184])('preserves %i cells across backup and editing', async cells => {
    const archive = await exportStarterWorld({ ...settings, num_cells: cells }, material, created)
    const source = await readWorldBackup(new File([archive], 'creation.tar.gz'))
    const restored = await importWorldData(await exportWorldData(source))
    const snapshot = restored.creationSnapshot!
    expect(await readBrowserParameters(snapshot, defaults, 'v1')).toMatchObject({
      num_cells: cells, min_cells: 55296, max_cells: 221184, truth_face_pixels: 320 })
    const edited = await writeBrowserParameters(snapshot, { num_cells: 221184, truth_face_pixels: 640, revision: 'v1' }, defaults)
    expect(await readBrowserParameters(edited, defaults, 'v2')).toMatchObject({ num_cells: 221184, truth_face_pixels: 640 })
    await expect(writeBrowserParameters(snapshot, { num_cells: cells, truth_face_pixels: 256, revision: 'v1' }, defaults)).rejects.toThrow()
    await expect(writeBrowserParameters(snapshot, { num_cells: 200000, revision: 'v1' }, defaults)).rejects.toThrow()
  })
  it('keeps custom sizes and the common fine preset limit for Cortial', async () => {
    const input = { ...settings, plate_algorithm: 'cortial2019' as const }
    const archive = await exportStarterWorld({ ...input, num_cells: 32000 }, material, created)
    expect(await readBrowserParameters(archive, defaults, 'v1')).toMatchObject({ num_cells: 32856, max_cells: 221184 })
    await expect(writeBrowserParameters(archive, { num_cells: 221185, revision: 'v1' }, defaults)).rejects.toThrow()
  })
})
