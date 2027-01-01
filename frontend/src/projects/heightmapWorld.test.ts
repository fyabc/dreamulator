import { writeStructure, readBrowserSystem, readBrowserStars, writeBrowserStar } from '../stellar/storage'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { SavedBrowserEbm, SavedClimateTrial } from '../api/climateTrials'
import { resolveEpsMapForcing } from '../eps/mapForcing'
import { EARTH_PARAMS, GRID_H, GRID_W } from '../playground/temperatureDraft'
import { elevationPng, readElevationPng } from '../viewers/packs/elevationRaster'
import { browserParameterLab, readBrowserParameters, writeBrowserParameters } from './worldParameters'
import { climatePin, jsonBlob, pinMetadata, readCreationSnapshot, sha256, writeCreationSnapshot } from './creationSnapshot'
import { copyWorldBackup } from './worldImport'
import { addChecksums } from './worldDataIntegrity'
import { exportWorldData, importWorldData, readTar, writeTar } from './worldDataArchive'
import { canDefaultToHeightmapClimate, defaultHeightmapClimateSearch, exportHeightmapWorld, heightmapDiagnostics,
  heightmapDisplayScale, heightmapEbmSource, heightmapGrid, heightmapMapMetadata, heightmapPlanet, heightmapStats, importHeightmapWorld,
  isBinaryOutline, outlineRaster, prepareOutline, rangeMapping, readHeightmapInput, temperatureInputFingerprint, thresholdSeaLevel,
  type HeightmapInput, type HeightmapMapping, type HeightmapWorld } from './heightmapWorld'
import { readBrowserHeightmapCatalog, readBrowserWorldOverview } from './browserWorldOverview'

async function fixture(real?: string): Promise<HeightmapWorld> {
  const blob = real ? new Blob([Uint8Array.from(await readFile(real))]) : await elevationPng({ width: 4, height: 2,
    values: Float32Array.from([4000, 4000, -2000, -2000, 4000, 4000, -2000, -2000]) }, {})
  const heightmap = await readHeightmapInput(blob, 'elevation.png')
  const params = { ...EARTH_PARAMS, elevMinM: -2000, elevMaxM: 4000, luminosity: 1.05, tiltDeg: 24, yearDays: 410 }
  const mapping = rangeMapping(params)
  const fingerprint = await temperatureInputFingerprint(heightmap, params, mapping)
  const grid = (value: number) => new Array<number>(GRID_W * GRID_H).fill(value)
  const temperature = { annual: grid(13), monthly: Array.from({ length: 12 }, (_, month) => grid((month + 10) % 12)),
    fingerprint, version: 'fixture-v1' }
  return { id: 'fixture-imported-world', title: '测试世界', created: '2026-11-21T00:00:00Z', seed: 42,
    meshCells: 256, heightmap, params, mapping, temperature }
}

it('edits only the drainage scale and retains the original heightmap', async () => {
  const world = { ...await fixture(), meshCells: 55296, waterFacePixels: 320 }
  const defaults = { min_cells: 100, max_cells: 221184, num_cells: 55296, planet: { rotation_period_days: 1, albedo: 0.3 } }
  const archive = await exportHeightmapWorld(world)
  const updated = await writeBrowserParameters(archive,
    { revision: '1', num_cells: world.meshCells, truth_face_pixels: 640 }, defaults)
  expect(await readBrowserParameters(updated, defaults, '2')).toMatchObject({
    num_cells: world.meshCells, truth_face_pixels: 640, imported: true,
  })
  const reopened = await importHeightmapWorld(updated)
  expect(reopened.waterFacePixels).toBe(640)
  expect(reopened.heightmap.sha256).toBe(world.heightmap.sha256)
  await expect((await readCreationSnapshot(updated)).parse('layers/geological/input/terrain_config.yaml'))
    .resolves.toMatchObject({ truth_face_pixels: 640 })
})

it('keeps EPS provenance bound to its binary even with a new archive checksum', async () => {
  const { id, files } = await readCreationSnapshot(await exportHeightmapWorld(await fixture()))
  const binary = new Blob(['fields'])
  files.set(climatePin, binary)
  const reopen = async () => readCreationSnapshot(await writeCreationSnapshot(id, files))
  await expect(reopen()).rejects.toThrow('Incomplete EPS')
  files.set(pinMetadata, jsonBlob({ source: 'ourwebeps', sha256: await sha256(binary) }))
  expect((await reopen()).files.has(climatePin)).toBe(true)
  files.set(climatePin, new Blob(['changed']))
  await expect(reopen()).rejects.toThrow('Invalid EPS')
})

it('preserves the settlement naming preset in a heightmap snapshot', async () => {
  const archive = await exportHeightmapWorld({ ...await fixture(), naming: 'syllabic', civilization_level: 2 })
  expect(await importHeightmapWorld(archive)).toMatchObject({ naming: 'syllabic', civilization_level: 2 })
})

describe('hand-drawn global maps', () => {
  const png = (data: string) => new Blob([Uint8Array.from(atob(data), c => c.charCodeAt(0))])
  const drawing = png('iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAIAAADwyuo0AAAAEklEQVR4nGNgYGD4//8/nERwAImQC/UzkUEHAAAAAElFTkSuQmCC')
  it('preserves the RGB upload, including through inversion, save and reopen', async () => {
    const input = await readHeightmapInput(drawing, 'coast.png')
    expect(input.converted).toBe('rgb')
    expect(isBinaryOutline(input)).toBe(true)
    const world = await fixture()
    const mapping: HeightmapMapping = { mode: 'range', min_m: -3800, max_m: 100, sea_level_m: 0 }
    for (const dark of [false, true]) {
      const heightmap = await prepareOutline(input, outlineRaster(input, dark), dark)
      const archive = await exportHeightmapWorld({ ...world, temperature: undefined, heightmap, mapping })
      const saved = await importHeightmapWorld(archive)
      expect(await saved.heightmap.artwork?.arrayBuffer()).toEqual(await drawing.arrayBuffer())
      expect(saved.heightmap.outline).toBe(dark ? 'dark' : 'light')
      expect(Array.from(heightmapGrid(saved.heightmap, saved.mapping, 4, 2).land))
        .toEqual(Array.from({ length: 8 }, (_, i) => Number((i % 2 === 0) === dark)))
    }
  })
  it('keeps both bytes of 16-bit RGB samples and thresholds gray edges only on request', async () => {
    const input = await readHeightmapInput(png('iVBORw0KGgoAAAANSUhEUgAAAAQAAAACEAIAAACgWjZ3AAAAFUlEQVR4nGOo/w+CDQwgiMxmwCUBAHmwF+mqOj8GAAAAAElFTkSuQmCC'), 'ink.png')
    expect(isBinaryOutline(input)).toBe(false)
    expect(input.raster.values.slice(0, 2)).toEqual(Float32Array.of(32767, 32768))
    expect((await readElevationPng(input.original, 0, 65535)).values).toEqual(input.raster.values)
    expect(outlineRaster(input, false).values.slice(0, 2)).toEqual(Float32Array.of(0, 65535))
  })
  it.each([
    ['colour', 'iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAIAAADwyuo0AAAAE0lEQVR4nGNgYGAQFBSEk3COAAAJQwDM4JvchAAAAABJRU5ErkJggg=='],
    ['alpha', 'iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAYAAAB/qH1jAAAAC0lEQVR4nGNgIAQAACIAAV64IdsAAAAASUVORK5CYII='],
    ['ratio', 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAC0lEQVR4nGNgQAYAAA4AAamRc7EAAAAASUVORK5CYII='],
  ])('identifies %s without stretching or ignoring pixels', async (reason, bytes) => {
    await expect(readHeightmapInput(png(bytes), 'map.png')).rejects.toMatchObject({ reason })
  })
})

describe('heightmap mapping diagnostics', () => {
  const raster = (values: number[]): HeightmapInput => ({ original: new Blob(), filename: 'map.png',
    sha256: '0'.repeat(64), raster: { width: 4, height: 2, depth: 8, values: Float32Array.from(values) } })
  const dimLand = raster([0, 0, 0, 0, 35980, 35980, 35980, 35980]) // 140/255 in 8-bit steps

  it('flags an all-sea mapping and suggests the white height that reaches the declared peak', () => {
    const diagnostics = heightmapDiagnostics(dimLand, { mode: 'range', min_m: -11000, max_m: 8848, sea_level_m: 0 })
    expect(diagnostics[0].code).toBe('range_all_sea')
    expect(diagnostics[0].top_m).toBeCloseTo(-11000 + 19848 * 140 / 255, 3)
    expect(Number(diagnostics[0].suggested_white_m)).toBeCloseTo(-11000 + 19848 / (140 / 255), 3)
    expect(diagnostics.map(d => d.code)).toContain('range_darkest_share')
  })

  it('reports how much of the scale the grey uses and the darkest level share', () => {
    const diagnostics = heightmapDiagnostics(dimLand, { mode: 'range', min_m: -2000, max_m: 4000, sea_level_m: 0 })
    expect(diagnostics.map(d => d.code)).toEqual(['range_grey_use', 'range_darkest_share'])
    expect(diagnostics[0].low).toBe(0)
    expect(diagnostics[0].high).toBeCloseTo(140 / 255, 6)
    expect(Number(diagnostics[0].suggested_white_m)).toBeCloseTo(-2000 + 6000 / (140 / 255), 3)
    expect(diagnostics[1]).toMatchObject({ level: 0, levels: 255, share: 0.5 })
  })

  it('says nothing when the mapping and the image agree', () => {
    const full = raster([0, 10280, 20560, 30840, 41120, 51400, 61680, 65535])
    expect(heightmapDiagnostics(full, { mode: 'range', min_m: -4000, max_m: 5000, sea_level_m: 0 })).toEqual([])
  })

  it('reports the exact metres range and land share over the full raster', () => {
    const threshold: HeightmapMapping = { mode: 'threshold', sea_level: 0.05, max_m: 3000, seafloor_m: -2500,
      curve: 'linear', gamma: 1 }
    const thresholdStats = heightmapStats(dimLand, threshold)
    expect(thresholdStats?.minM).toBe(-2500)
    expect(thresholdStats?.maxM).toBeCloseTo(3000 * (140 / 255 - 0.05) / 0.95, 6)
    expect(thresholdStats?.landShare).toBe(0.5)
    const stats = heightmapStats(dimLand, { mode: 'range', min_m: -2000, max_m: 4000, sea_level_m: 0 })
    expect(stats?.minM).toBe(-2000)
    expect(stats?.maxM).toBeCloseTo(-2000 + 6000 * 140 / 255, 6)
    expect(stats?.landShare).toBe(0.5)
  })

  it('diagnoses threshold mappings and prefills the sea at the darkest level', () => {
    const mapping: HeightmapMapping = { mode: 'threshold', sea_level: 0.05, max_m: 4000, seafloor_m: -3800,
      curve: 'linear', gamma: 1 }
    const reach = heightmapDiagnostics(dimLand, mapping)
    expect(reach.map(d => d.code)).toEqual(['threshold_reach'])
    expect(Number(reach[0].reach_m)).toBeCloseTo(4000 * (140 / 255 - 0.05) / 0.95, 3)
    expect(heightmapDiagnostics(dimLand, { ...mapping, sea_level: 0.9 }).map(d => d.code)).toEqual(['threshold_all_sea'])
    expect(thresholdSeaLevel(dimLand)).toBe(0)
  })
})

describe('heightmap world snapshots', () => {
  it('preserves the source elevation datum and incompatible saved overrides', async () => {
    const world = await fixture()
    const mapping = rangeMapping({ ...world.params, seaLevelM: 150 })
    expect(heightmapEbmSource({ ...world, mapping })).toMatchObject({
      config: { sea_level_offset_m: 150, seed: world.seed },
    })
    expect(heightmapEbmSource(world, { composition: { CO2: 0.000712 }, surface_pressure_atm: 2 })).toMatchObject({
      co2MoleFraction: 0.000712, config: { surface_pressure_hpa: 2026.5 },
      climateInput: { version: 1, co2MoleFraction: 0.000712, seaLevelPressurePa: 202650,
        orbitalPeriodS: 410 * 86_400, radiusM: 6_371_000 },
    })
    expect(heightmapEbmSource(world, { composition: { CO2: 0 } })).toMatchObject({
      co2MoleFraction: 0,
    })
    const overridden = heightmapEbmSource({ ...world, params: { ...world.params, albedo: 0.2 } })
    expect(overridden.climateInput).toEqual(heightmapEbmSource(world).climateInput)
  })

  it('reads authored astronomy and geology settings separately from derived data', async () => {
    const overview = await readBrowserWorldOverview(await exportHeightmapWorld(await fixture()))
    expect(overview.inputs).toEqual(['astronomy', 'geological'])
    expect(overview.stellarSystem?.stars[0]).toMatchObject({ id: 'star_primary', luminosity_sol: 1.05 })
    expect(overview.stellarSystem?.orbits[0]).toMatchObject({ body_id: heightmapPlanet, parent_id: 'star_primary' })
    expect(overview.planets[0]).toMatchObject({ id: heightmapPlanet, mass: 1, radius: 1,
      atmosphere: { surface_pressure_atm: 1, composition: { CO2: 0.000362 } },
    })
  })

  it('edits nested registered fields, keeps the original experiment and rejects inconsistent manifests', async () => {
    const archive = await exportHeightmapWorld(await fixture())
    const defaults = { min_cells: 100, max_cells: 200_000, num_cells: 18_432, planet: { rotation_period_days: 1, albedo: 0.306 } }
    const before = browserParameterLab(await readBrowserParameters(archive, defaults, '1'), null)
    const edit = (changes: Record<string, number>) => ({ revision: '1', planetId: heightmapPlanet, changes })
    expect(before.parameters.find(p => p.id === 'planet.surface_pressure_atm')?.value).toBe(1)
    const edited = await writeBrowserParameters(archive, edit({ 'planet.surface_pressure_atm': 1.25, 'planet.axial_tilt_deg': 26 }), defaults)
    const catalog = await readBrowserHeightmapCatalog(edited)
    expect(catalog.bodies?.[0]).toMatchObject({ physical: { axial_tilt_deg: 26 }, atmosphere: { surface_pressure_atm: 1.25 } })
    expect((await importHeightmapWorld(edited)).params.tiltDeg).toBe(24)
    for (const id of ['planet.surface_pressure_atm', 'planet.unregistered', 'planet.axial_tilt_deg']) {
      await expect(writeBrowserParameters(archive, edit({ [id]: -1 }), defaults)).rejects.toThrow()
    }
    const snapshot = await readCreationSnapshot(archive)
    const path = 'browser-creation.json'
    const original = await snapshot.parse(path)
    for (const field of ['meshCells', 'seed']) {
      snapshot.files.set(path, jsonBlob({ ...original, [field]: original[field] + 1 }))
      const bad = await writeCreationSnapshot(snapshot.id, snapshot.files)
      await expect(writeBrowserParameters(bad, edit({ 'planet.albedo': 0.5 }), defaults)).rejects.toThrow(/Inconsistent/)
    }
  })

  it('provides EPS forcing from an unbuilt heightmap world and uses saved parameter edits', async () => {
    const archive = await exportHeightmapWorld(await fixture())
    const defaults = { min_cells: 100, max_cells: 200_000, num_cells: 18_432,
      planet: { rotation_period_days: 1, albedo: 0.306 } }
    const edited = await writeBrowserParameters(archive, {
      revision: 'original', planet: { rotation_period_days: 2.5, albedo: 0.306 },
    }, defaults)
    const catalog = await readBrowserHeightmapCatalog(edited)
    expect(heightmapEbmSource(await fixture(), catalog.bodies?.[0]?.atmosphere).climateInput?.co2MoleFraction).toBe(0.000362)
    expect(resolveEpsMapForcing(catalog, heightmapPlanet)).toMatchObject({
      rotationPeriodDays: 2.5, obliquityDeg: 24, orbitalPeriodDays: 410,
      stellarFluxWPerM2: 1361 * 1.05, seaLevelPressurePa: 101_325, co2MoleFraction: 0.000362,
    })
  })

  it('opens the newest matching saved climate while preserving map settings', async () => {
    const world = await fixture()
    const blob = new Blob()
    const trial = (id: string, day: string, options: Partial<SavedClimateTrial> = {}): SavedBrowserEbm => ({
      metadata: { id, format: 2, solver: 'ebm', planet: heightmapPlanet, branch: null,
        saved_at: `2026-11-${day}T00:00:00Z`, cells: 320, elapsed_seconds: 1,
        inputs: { solver_version: '1', mesh_sha256: '', config_sha256: '', radius_km: 6371,
          forcing: { axial_tilt_deg: 23.44, rotation_period_days: 1 } },
        surface: heightmapMapMetadata(world), ...options },
      assets: { mesh: blob, monthly: blob, yearly: blob, elevation: blob },
    })
    const project = { id: world.id, name: world.title, updatedAt: 0, layers: [], creationSnapshot: blob,
      climateTrials: [trial('old', '20'), trial('branch', '24', { branch: 'other' }),
        trial('new', '21'), trial('other-planet', '23', { planet: 'planet_other' })] }
    const search = new URLSearchParams('window=24.1,121.45,150&detail=downscaled')
    const result = defaultHeightmapClimateSearch(project, search)
    expect(result?.get('climateResult')).toBe('new')
    expect(result?.get('window')).toBe(search.get('window'))
    expect(result?.get('detail')).toBe('downscaled')
    expect(search.has('climateResult')).toBe(false)
    expect(defaultHeightmapClimateSearch({ ...project, climateTrials: [] }, search)).toBeNull()
    expect(defaultHeightmapClimateSearch({ ...project, published: true }, search)).toBeNull()
    expect(defaultHeightmapClimateSearch({ ...project, creationKind: 'starter' }, search)).toBeNull()
  })

  it('does not override explicit results, new trials, drafts or other map scopes', () => {
    expect(canDefaultToHeightmapClimate(undefined, new URLSearchParams())).toBe(true)
    expect(canDefaultToHeightmapClimate(heightmapPlanet, new URLSearchParams())).toBe(true)
    expect(canDefaultToHeightmapClimate('planet_other', new URLSearchParams())).toBe(false)
    for (const query of ['climateResult=older', 'result=official', 'result=development',
      'trial=climate', 'draft=other', 'branch=other', 'creation=1']) {
      expect(canDefaultToHeightmapClimate(heightmapPlanet, new URLSearchParams(query))).toBe(false)
    }
  })

  it('keeps the original heightmap and formal inputs in the browser data backup', async () => {
    const world = await fixture()
    const archive = await exportWorldData({ id: world.id, name: world.title, updatedAt: 0, layers: [],
      creationSnapshot: await exportHeightmapWorld(world) })
    const backup = await importWorldData(archive)
    const restored = await importHeightmapWorld(backup.creationSnapshot!)
    expect(restored.meshCells).toBe(world.meshCells)
    expect(restored.params).toEqual(world.params)
    expect(restored.heightmap.sha256).toBe(world.heightmap.sha256)
  })

  it('keeps stale results recoverable but rejects a swapped snapshot or config even with new checksums', async () => {
    const world = await fixture()
    const snapshot = await exportHeightmapWorld(world)
    const files = new Map([['build_profile.json', jsonBlob({ world: world.id, engines: [] })]])
    files.set('layers/climate/derived/build-origin.json', jsonBlob({ algorithm: 1 }))
    for (const name of ['map.yaml', 'terrain/exchange.png', 'mesh/cvt_mesh.msgpack.gz',
      'climate/climate_monthly.msgpack', 'climate/climate_yearly.msgpack']) {
      files.set('maps/' + heightmapPlanet + '/' + name, new Blob(['data']))
    }
    const build = { files, inputHash: await sha256(snapshot), savedAt: world.created,
      maps: { [heightmapPlanet]: heightmapMapMetadata(world) } }
    const project = { id: world.id, name: world.title, updatedAt: 0, layers: [], creationSnapshot: snapshot, build }
    const identity = { id: 'islands-copy', name: '群岛副本' }
    const copy = await copyWorldBackup(project, identity)
    const reopened = await importWorldData(await exportWorldData(copy))
    expect(reopened).toMatchObject(identity)
    expect(reopened.build!.inputHash).toBe(await sha256(reopened.creationSnapshot!))
    expect(await importHeightmapWorld(reopened.creationSnapshot!)).toMatchObject({
      id: identity.id, title: identity.name, seed: world.seed, heightmap: { sha256: world.heightmap.sha256 },
    })
    expect(JSON.parse(await files.get('build_profile.json')!.text()).world).toBe(world.id)
    const archive = await readTar(await exportWorldData(project), true)
    const config = JSON.parse(await archive.get('world.yaml')!.text())
    expect(config.seed.seed).toBe(42)
    expect(config.metadata.created).toBe(world.created)
    const updated = await exportHeightmapWorld({ ...world, meshCells: 512 })
    const staleCopy = await copyWorldBackup({ ...project, creationSnapshot: updated }, identity)
    expect(staleCopy.build!.inputHash).toBe(build.inputHash)
    expect(staleCopy.build!.inputHash).not.toBe(await sha256(staleCopy.creationSnapshot!))
    const stale = await exportWorldData({ ...project, creationSnapshot: updated })
    expect((await importWorldData(stale)).build?.inputHash).toBe(build.inputHash)
    archive.set('creation.tar.gz', updated)
    await addChecksums(archive)
    await expect(importWorldData(writeTar(archive))).rejects.toMatchObject({ reason: 'mismatch' })
    archive.set('creation.tar.gz', snapshot)
    archive.set('world.yaml', jsonBlob({ ...config, seed: { seed: 0 } }))
    await addChecksums(archive)
    await expect(importWorldData(writeTar(archive))).rejects.toMatchObject({ reason: 'mismatch', path: 'world.yaml' })
  })

  it('changes formal parameters without changing the saved browser experiment or original image', async () => {
    const world = await fixture()
    const archive = await exportHeightmapWorld(world)
    const defaults = { num_cells: 100_000, min_cells: 100, max_cells: 200_000, planet: { rotation_period_days: 1, albedo: 0.3 } }
    expect((await readBrowserParameters(archive, defaults, 'first')).num_cells).toBe(216)
    const updated = await writeBrowserParameters(archive, { num_cells: 320, revision: 'first' }, defaults)
    const restored = await importHeightmapWorld(updated)
    expect((await readBrowserParameters(updated, defaults, 'second')).num_cells).toBe(384)
    const planet = { rotation_period_days: 0.6, albedo: 0.52 }
    const adjusted = await writeBrowserParameters(updated, { planet, revision: 'second' }, defaults)
    expect(await readBrowserParameters(adjusted, defaults, 'third')).toMatchObject({ num_cells: 384, planet })
    const reopened = await importHeightmapWorld(adjusted)
    expect(reopened.params).toEqual(restored.params)
    expect(reopened.temperature).toEqual(restored.temperature)
    expect(await reopened.heightmap.original.arrayBuffer()).toEqual(await restored.heightmap.original.arrayBuffer())
    expect(restored.meshCells).toBe(384)
    expect(restored.temperature).toEqual(world.temperature)
    expect(restored.heightmap.sha256).toBe(world.heightmap.sha256)
  })

  it('restores original bytes and month order without running the experiment', async () => {
    const world = await fixture()
    const restored = await importHeightmapWorld(await exportHeightmapWorld(world))
    expect(restored.title).toBe(world.title)
    expect(restored.params).toEqual(world.params)
    expect(restored.heightmap.sha256).toBe(world.heightmap.sha256)
    expect(await restored.heightmap.original.arrayBuffer()).toEqual(await world.heightmap.original.arrayBuffer())
    expect(restored.temperature?.monthly.map(month => month[0])).toEqual([10, 11, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
    const preview = heightmapGrid(restored.heightmap, restored.mapping, 4, 2)
    expect([...preview.land]).toEqual([1, 1, 0, 0, 1, 1, 0, 0])
    expect([...preview.values]).toEqual([4000, 4000, -2000, -2000, 4000, 4000, -2000, -2000])
  })

  it('rejects stale experimental data and still allows an inputs-only save', async () => {
    const world = await fixture()
    const params = { ...world.params, seaLevelM: 50 }
    const mapping = rangeMapping(params)
    await expect(exportHeightmapWorld({ ...world, params, mapping })).rejects.toThrow('does not match')
    const restored = await importHeightmapWorld(await exportHeightmapWorld({ ...world, params, mapping, temperature: undefined }))
    expect(restored.params.seaLevelM).toBe(50)
    expect(restored.temperature).toBeUndefined()
  })

  it('writes a derived metres raster and the actual scale for threshold worlds', async () => {
    const world = await fixture()
    const mapping: HeightmapMapping = { mode: 'threshold', sea_level: 0.05, max_m: 3000, seafloor_m: -2500,
      curve: 'linear', gamma: 1 }
    const snapshot = await exportHeightmapWorld({ ...world, mapping, temperature: undefined })
    const restored = await importHeightmapWorld(snapshot)
    expect(restored.mapping).toEqual(mapping)
    expect(restored.elevation).toBeDefined()
    const scale = heightmapDisplayScale(world.heightmap, mapping)
    expect(scale).toEqual({ minM: -2500, maxM: 3000, seaLevelM: 0 })
    const meta = heightmapMapMetadata(restored)
    expect([meta.elevation_min_m, meta.elevation_max_m, meta.sea_level_m]).toEqual([-2500, 3000, 0])
    const grid = heightmapGrid(restored.heightmap, mapping, 4, 2)
    expect([...grid.land]).toEqual([1, 1, 0, 0, 1, 1, 0, 0])
    expect([...grid.values]).toEqual([3000, 3000, -2500, -2500, 3000, 3000, -2500, -2500])
    // The derived raster decodes through the linear map scale back to the grid's metres.
    const derived = await readElevationPng(restored.elevation!, 0, 1)
    const metres = (index: number) => scale.minM + derived.values[index] * (scale.maxM - scale.minM)
    expect(metres(0)).toBeCloseTo(3000, 0)
    expect(metres(2)).toBeCloseTo(-2500, 0)
  })

  it('rejects invalid source bytes and truncated snapshots', async () => {
    const world = await fixture()
    const broken = world.heightmap.original.slice(0, -2)
    await expect(readHeightmapInput(broken, 'elevation.png')).rejects.toThrow('Incomplete heightmap')
    const snapshot = await exportHeightmapWorld(world)
    await expect(importHeightmapWorld(snapshot.slice(0, -20))).rejects.toThrow()
  })

  it.skipIf(!process.env.DREAMULATOR_TEST_CREATION_CLI)('restores the browser export and builds it with the CLI', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dreamulator-creation-'))
    try {
      const world = await fixture(process.env.DREAMULATOR_TEST_CREATION_PNG)
      world.naming = 'syllabic'
      const snapshot = await writeBrowserParameters(await exportHeightmapWorld(world), {
        planetId: 'planet_terra', changes: { 'eps.mixed_layer_depth_m': 22 }, revision: '1',
      }, { min_cells: 100, max_cells: 200_000, num_cells: 18_432, planet: { rotation_period_days: 1, albedo: 0.306 } })
      const file = join(root, 'world-data.tar')
      const dataDir = join(root, 'worlds')
      const note = 'layers/civilization/input/延林城志.md'
      const raw = '---\r\ntitle: 延林城志\r\n---\r\n港口 {{ 未求值 }}'
      const backup = await exportWorldData({ id: world.id, name: world.title, updatedAt: 0, layers: [], documents: { [note]: raw },
        creationSnapshot: snapshot })
      await writeFile(file, new Uint8Array(await backup.arrayBuffer()))
      const cli = (...args: string[]) => spawnSync('uv', ['run', 'dreamulator', ...args, '--data-dir', dataDir],
        { cwd: new URL('../../..', import.meta.url), encoding: 'utf8', timeout: 90_000, env: { ...process.env, OPENBLAS_NUM_THREADS: '2' } })
      const restored = cli('snapshot', 'restore', file)
      expect(restored.status, restored.stderr).toBe(0)
      const duplicate = cli('snapshot', 'restore', file)
      expect(duplicate.stderr).toContain('already exists')
      const worldDir = join(dataDir, world.id)
      const eps = await readFile(join(worldDir, 'layers/climate/input/eps.yaml'), 'utf8')
      expect(eps).toContain('mixed_layer_depth_m: 22')
      const original = join(worldDir, 'layers/geological/input/elevation_sources', `${world.heightmap.sha256}.bin`)
      expect(Uint8Array.from(await readFile(original))).toEqual(new Uint8Array(await world.heightmap.original.arrayBuffer()))
      const resultPath = join(worldDir, 'layers/climate/derived/browser-temperature/temperature.json')
      const result = await readFile(resultPath, 'utf8')
      expect(JSON.parse(result).fingerprint).toBe(world.temperature?.fingerprint)
      const built = cli('build', world.id)
      expect(built.status, built.stderr + built.stdout).toBe(0)
      const settlements = await readFile(join(worldDir, 'layers/civilization/derived/settlements.json'), 'utf8')
      expect(JSON.parse(settlements).naming).toMatchObject({ style: 'syllabic', seed: world.seed })
      const mesh = await readFile(join(worldDir, 'maps/planet_terra/mesh/cvt_mesh.msgpack.gz'))
      expect(mesh.length).toBeGreaterThan(0)
      expect(await readFile(resultPath, 'utf8')).toBe(result)
      expect(await readFile(join(worldDir, note), 'utf8')).toBe(raw)
    } finally { await rm(root, { recursive: true, force: true }) }
  }, 120_000)
})


it('uses Earthlike stellar and orbital defaults while preserving custom heightmap constraints', async () => {
  const world = await fixture()
  const archive = await exportHeightmapWorld(world)
  const snapshot = await readCreationSnapshot(archive)
  const input = await snapshot.parse('layers/astronomy/input/stellar.yaml')
  expect(input.stars[0]).toMatchObject({ mass: 1, luminosity: 1.05, temperature: 5772, age_gyr: 4.57 })
  expect(input.orbits[0]).toMatchObject({ eccentricity: 0.0167, body_id: heightmapPlanet })
  expect(input.bodies[0]).toMatchObject({ id: heightmapPlanet, spin_axis_ecliptic_longitude_deg: 90 })
  const edited = await writeBrowserStar(archive, { star_id: input.stars[0].id, revision: '1',
    values: { mass: 0.8, age_gyr: 4.6, metallicity: 0 } }, 0.312851)
  const [star] = await readBrowserStars(edited)
  expect(star.mass).toBe(0.8)
  expect(star.luminosity).toBeUndefined()
  expect(star.radius).toBeUndefined()
  expect(star.temperature).toBeUndefined()
  const restored = await importHeightmapWorld(edited)
  expect(restored.params.luminosity).toBe(0.312851)
  expect(restored.temperature).toBeUndefined()
  expect(restored.heightmap.sha256).toBe(world.heightmap.sha256)
})

it('keeps the orbit basis and heightmap forcing in sync after browser save and restore', async () => {
  const archive = await exportHeightmapWorld(await fixture())
  const { orbits } = await readBrowserSystem(archive)
  const { body_id } = orbits[0]
  const angles = { inclination_deg: 15, mean_anomaly_epoch_deg: 180, longitude_ascending_node_deg: 90, argument_of_periapsis_deg: 0 }
  const saved = await writeBrowserStar(archive, { body_id, revision: '1',
    values: { ...angles, basis: 'period', period: 200, eccentricity: 0.1 } }, undefined, [{
    id: body_id, period: 200, axis: 0.67, near: 0.603, far: 0.737, flux: 2.34,
    collision: false, tidal: false, incomplete: false, overlaps: [],
    elements: { ...angles, semi_major_axis_au: 0.67, eccentricity: 0.1, orbit_constraint: { basis: 'period', period: 200 } },
  }])
  expect((await readBrowserSystem(saved)).orbits[0]).toMatchObject({
    ...angles, body_id, parent_id: orbits[0].parent_id, orbit_constraint: { basis: 'period', period: 200 },
  })
  expect((await importHeightmapWorld(saved)).params).toMatchObject({ yearDays: 200, distanceAu: 0.67 })
})


it('updates the physical input without changing the orbit basis or the imported heightmap', async () => {
  const world = await fixture()
  const archive = await exportHeightmapWorld(world)
  const before = await readBrowserSystem(archive)
  const id = before.orbits[0].body_id
  const update = { physical_id: id, revision: '1', values: { mass: 2, radius: 1.25, planet_type: 'ocean_world' as const } }
  const result = { id, period: 365.1, axis: 1, near: 0.9, far: 1.1, flux: 1, overlaps: [],
    collision: false, tidal: false, incomplete: false,
    elements: { semi_major_axis_au: 1, eccentricity: 0.1, inclination_deg: 0, mean_anomaly_epoch_deg: 0,
      longitude_ascending_node_deg: 0, argument_of_periapsis_deg: 0 } }
  const archive2 = await writeBrowserStar(archive, update, undefined, [result])
  const after = await readBrowserSystem(archive2)
  expect(after.orbits).toEqual(before.orbits)
  expect(after.bodies.find(b => b.id === id)).toMatchObject({
    mass_earth: 2, radius_earth: 1.25, radius_km: 7963.75, planet_type: 'ocean_world',
  })
  const restored = await importHeightmapWorld(archive2)
  expect(restored.heightmap.sha256).toBe(world.heightmap.sha256)
  expect(restored.params.yearDays).toBe(365.1)
  expect(restored.temperature).toBeUndefined()
  await expect(writeBrowserStar(archive, update, undefined, [{ ...result, collision: true }])).rejects.toThrow()
  await expect(writeBrowserStar(archive, update, undefined, [])).rejects.toThrow()
})

it('preserves the sole map and primary forcing when adding, editing and removing a moon', async () => {
  const world = await fixture()
  const before = await exportHeightmapWorld(world)
  const id = 'satellite_0123456789abcdef'
  const name = 'New Moon'
  const proposal = {
    body: { id, name, body_type: 'natural_satellite' },
    planet: { id, name, orbits: heightmapPlanet, planet_type: 'terrestrial' as const, mass: 0.01, radius: 0.25,
      rotation_period_days: 21, axial_tilt_deg: 0 },
    orbit: { body_id: id, parent_id: heightmapPlanet, semi_major_axis_au: 0.002, eccentricity: 0 },
    period: 21, tight: false,
  }
  const add = { structure: 'add' as const, revision: '1', values: { id, parent: heightmapPlanet, preset: 'large' as const, name } }
  const archive = await writeStructure(before, add, undefined, proposal)
  const system = await readBrowserSystem(archive)
  expect(system.bodies.find(b => b.id === id)?.mass_earth).toBe(0.01)
  expect(system.protected[heightmapPlanet]).toBe('primary')
  const angles = { inclination_deg: 0, mean_anomaly_epoch_deg: 0, longitude_ascending_node_deg: 0, argument_of_periapsis_deg: 0 }
  const edited = await writeBrowserStar(archive, { body_id: id, revision: '1',
    values: { ...angles, basis: 'axis', axis: 0.003, eccentricity: 0 } }, undefined, [{
    id, period: 39, axis: 0.003, near: 0.003, far: 0.003, flux: 1,
    collision: false, tidal: false, incomplete: false, overlaps: [],
    elements: { ...angles, semi_major_axis_au: 0.003, eccentricity: 0 },
  }])
  expect((await importHeightmapWorld(edited)).params).toMatchObject({
    distanceAu: world.params.distanceAu, yearDays: world.params.yearDays,
  })
  const remove = { structure: 'remove' as const, revision: '2', target: id, confirmed: [id] }
  await expect(writeStructure(edited, { ...remove, target: heightmapPlanet, confirmed: [heightmapPlanet, id] })).rejects.toThrow()
  expect(await readBrowserSystem(await writeStructure(edited, remove))).toEqual(await readBrowserSystem(before))
})
