import { encode } from '@msgpack/msgpack'
import { describe, expect, it, vi } from 'vitest'
import type { SavedBrowserEbm } from '../../api/climateTrials'
import { resultVersion } from '../../api/resultContract'
import { writeCreationSnapshot } from '../../projects/creationSnapshot'
import type { LocalBranch } from '../../projects/branchFiles'
import { getProject } from '../../projects/projectStore'
import { terrainSourceFromBuildFiles } from './browserBuildTerrainSource'
import { fetchWorldTerrainInput, regionalTrial } from './loadWorldTerrainConditions'
import { decodeWorldTerrainSource } from './worldTerrainSource'

vi.mock('../../api/client', () => ({ api: {} }))
vi.mock('../../api/mode', () => ({ isStaticMode: () => true }))
vi.mock('../../projects/projectStore', () => ({ getProject: vi.fn() }))

const window = { projection: 'azimuthal_equidistant' as const, centerLat: 0, centerLon: 0, extentKmX: 120, extentKmY: 120, radiusKm: 6371 }
const planet = 'terra'
const world = 'source'
const meshPath = 'maps/terra/mesh/cvt_mesh.msgpack.gz'
const climatePath = 'maps/terra/climate/climate_monthly.msgpack'

function build(value: number) {
  const field = new Uint8Array(new Float32Array(24).fill(value).buffer)
  const mesh = encode({ cells: [{ lon: 0, lat: 0, elevation: value }, { lon: 90, lat: 0, elevation: 0 }] })
  const monthly = encode({ num_cells: 2, months: 12, t_monthly: field, p_monthly: field,
    temperature_range_c: [0, value], precipitation_range_mm: [0, value] })
  return { inputHash: '', savedAt: '', maps: {}, files: new Map([
    [meshPath, new Blob([mesh])], [climatePath, new Blob([monthly])],
  ]) }
}

async function fixture() {
  const inputs = new Map([['layers/climate/input/settings.yaml', new Blob(['{}'])]])
  const common = { fork_layer: 'climate', created: '', climate_source: 'engine' as const, description: '' }
  const project = { id: world, name: world, updatedAt: 1, layers: [], build: build(1),
    creationSnapshot: await writeCreationSnapshot(world, new Map([['world.yaml', new Blob(['{}'])]])),
    branches: [
      { ...common, name: 'wet', parent: null, inputs, build: build(2) },
      { ...common, name: 'child', parent: 'wet', inputs: new Map<string, Blob>() },
      { ...common, name: 'pending', parent: 'child', inputs },
    ] as LocalBranch[] }
  vi.mocked(getProject).mockResolvedValue(project)
  return project
}

async function trial(branch: string | null, value: number): Promise<SavedBrowserEbm> {
  const { files } = build(value)
  const mesh = files.get(meshPath)!
  return { metadata: { id: 'trial', planet, branch, cells: 2, inputs: { mesh_sha256: 'a'.repeat(64) },
    surface: { browser_heightmap: true, elevation_min_m: -10, elevation_max_m: 100 } } as SavedBrowserEbm['metadata'],
    assets: { mesh, monthly: files.get(climatePath)!, yearly: new Blob(), elevation: new Blob(['png']) } }
}

async function read(branch: string | null, climateResult?: string) {
  const input = await fetchWorldTerrainInput({ world, planet, branch, window, browserWorld: true, climateResult },
    new AbortController().signal)
  return input && decodeWorldTerrainSource(input.bytes)?.fields
}

describe('regional climate source', () => {
  it('uses the selected build, including an inherited climate on a grandchild', async () => {
    await fixture()
    expect((await read(null))?.temperature_mean_c[0]).toBe(1)
    expect((await read('wet'))?.temperature_mean_c[0]).toBe(2)
    expect((await read('child'))?.precipitation_total_mm[0]).toBe(24)
    expect((await read('child'))?.elevation_m[0]).toBe(2)
  })

  it('rejects a regional request started with an obsolete branch revision', async () => {
    await fixture()
    await expect(fetchWorldTerrainInput({ world, planet, branch: 'child', window, browserWorld: true,
      buildRevision: 'obsolete' }, new AbortController().signal)).rejects.toThrow('Stale regional build')
  })

  it('does not use root or elevation-only conditioning for incomplete branches', async () => {
    const project = await fixture()
    await expect(read('pending')).rejects.toThrow()
    await expect(read('unknown')).rejects.toThrow()
    project.branches[0].build!.files.delete(climatePath)
    await expect(read('child')).rejects.toThrow()
    vi.mocked(getProject).mockResolvedValue({ ...project, build: undefined })
    expect(await read(null)).toBeNull()
  })

  it('can use a built branch even when the root has no build', async () => {
    const project = await fixture()
    vi.mocked(getProject).mockResolvedValue({ ...project, build: undefined, creationKind: 'starter' })
    expect((await read('child'))?.temperature_mean_c[0]).toBe(2)
  })

  it.each([null, 'child'])('gives the saved trial priority over the %s build', async branch => {
    const project = await fixture()
    const saved = await trial(branch, 8)
    vi.mocked(getProject).mockResolvedValue({ ...project, climateTrials: [saved] })
    const fields = await read(branch, 'trial')
    expect(fields?.temperature_mean_c[0]).toBe(8)
    expect(fields?.precipitation_total_mm[0]).toBe(96)
    expect(fields?.elevation_m[0]).toBe(8)
    expect((await read(branch))?.temperature_mean_c[0]).toBe(branch ? 2 : 1)
    await expect(read(branch, 'unknown')).rejects.toThrow()
    await expect(read('wet', 'trial')).rejects.toThrow()
    saved.metadata.planet = 'another'
    await expect(read(branch, 'trial')).rejects.toThrow()
  })

  it('checks both the original file and the height mapping before using a saved trial', async () => {
    const project = await fixture()
    const saved = await trial(null, 3)
    const surface = saved.metadata.surface
    const provenance = { source_resolution: [32, 16], output_resolution: [8, 4], was_resampled: true,
      mapping: { mode: 'range', min_m: -2000 } }
    surface.truth = { hash: 'a'.repeat(64) }
    surface.elevation_import = provenance
    surface.terrain_product = { source: 'heightmap', authority: 'retained' }
    const map = { ...structuredClone(surface), format_version: resultVersion,
      time: { reference_year_days: 365, reference_month_days: 365 / 12 } }
    vi.mocked(getProject).mockResolvedValue({ ...project, climateTrials: [saved],
      build: { ...project.build, maps: { [planet]: map } } })
    expect((await regionalTrial(world, planet, null, 'trial')).view?.build?.maps[planet]).toEqual(map)
    provenance.mapping.min_m = -1000
    await expect(read(null, 'trial')).rejects.toThrow('different terrain revision')
    provenance.mapping.min_m = -2000
    surface.truth.hash = 'b'.repeat(64)
    await expect(read(null, 'trial')).rejects.toThrow('different terrain revision')
  })

  it('rejects a mismatched mesh, cell count or missing monthly data without using the formal build', async () => {
    const project = await fixture()
    const saved = await trial(null, 3)
    vi.mocked(getProject).mockResolvedValue({ ...project, climateTrials: [saved] })
    saved.metadata.cells = 3
    await expect(read(null, 'trial')).rejects.toThrow()
    saved.metadata.cells = 2
    saved.assets.monthly = new Blob()
    await expect(read(null, 'trial')).rejects.toThrow()
    saved.assets.monthly = project.build.files.get(climatePath)!
    saved.metadata.surface.simulation_grid = { id: 'different-grid', num_cells: 2, face_size: 1 }
    await expect(read(null, 'trial')).rejects.toThrow()
  })

  it('keeps a direct heightmap trial paired with its original PNG after a formal build', async () => {
    const project = await fixture()
    const saved = await trial(null, 4)
    const packet = await terrainSourceFromBuildFiles(build(4).files, planet)
    saved.assets.terrain = new Blob([packet!.bytes])
    vi.mocked(getProject).mockResolvedValue({ ...project, climateTrials: [saved] })
    const input = await fetchWorldTerrainInput({ world, planet, branch: null, window, browserWorld: true,
      climateResult: 'trial' }, new AbortController().signal)
    expect(input?.png).toEqual({ blob: saved.assets.elevation, min: -10, max: 100 })
    expect((await read(null, 'trial'))?.precipitation_total_mm[0]).toBe(48)
  })
})
