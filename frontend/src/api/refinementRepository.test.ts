import { describe, expect, it, vi } from 'vitest'
import { staticApi } from './staticClient'
import { browserBuildRevision, type BrowserWorldBuild, type LocalProject, type RefinementConditioningRecord } from '../projects/elevationProject'
import { getProject, refinementConditioningKey, updateProject } from '../projects/projectStore'
import { listBrowserRefinementTiles } from '../viewers/packs/browserRefinementTiles'
import { terrainConditionVersion } from '../viewers/packs/terrainConditions'

vi.mock('../projects/projectStore', async importOriginal => ({
  ...await importOriginal<typeof import('../projects/projectStore')>(), getProject: vi.fn(), updateProject: vi.fn(),
}))
vi.mock('../viewers/packs/browserRefinementTiles', async importOriginal => ({
  ...await importOriginal<typeof import('../viewers/packs/browserRefinementTiles')>(), listBrowserRefinementTiles: vi.fn(async () => []),
}))

const window = { centerLat: 1, centerLon: 2, extentKmX: 90, extentKmY: 60 }
const record = (value: number, trial?: string): RefinementConditioningRecord => ({
  key: refinementConditioningKey('terra', 'dry', window, trial), updatedAt: value,
  snapshot: { size: 1, version: terrainConditionVersion, elevation_m: [value] },
})

describe('browser refinement repository', () => {
  it('expires only windows from previous builds, including those inherited through a branch', async () => {
    const build: BrowserWorldBuild = { inputHash: 'same', savedAt: 'before', files: new Map(),
      maps: { terra: { radius_km: 6371, truth: { width: 64, hash: 'same' } } } as unknown as BrowserWorldBuild['maps'] }
    const revision = browserBuildRevision(build, 'terra')
    const project: LocalProject = { id: 'world', name: 'World', updatedAt: 1, layers: [], build,
      branches: [{ name: 'dry', parent: null, inputs: new Map(), fork_layer: 'climate', created: '', climate_source: 'engine' }] }
    const fingerprint = { radiusKm: 6371, truthWidth: 64, version: terrainConditionVersion, buildRevision: revision }
    const formal = { ...record(2), fingerprint }
    const other = { ...record(1), key: refinementConditioningKey('terra', 'dry', { ...window, centerLat: 3 }) }
    project.refinementConditioning = [formal, other, record(3, 'trial')]
    vi.mocked(getProject).mockImplementation(async () => project)
    const status = () => staticApi.getRefinementRepoStatus('world', 'terra', 'browser', 'default', 'dry', window)
    const read = (lat = 1, trial?: string) =>
      staticApi.getRefinementConditioningWindow('world', 'terra', lat, 2, 90, 'browser', 'dry', 60, trial)
    project.updatedAt++
    expect((await status()).conditioning_ready).toBe(true)
    expect(await read()).toBeInstanceOf(Blob)
    expect(await read(3)).toBeNull()
    build.savedAt = 'after'
    const latest = await status()
    expect(latest.conditioning_ready).toBe(false)
    expect(latest.conditioning?.[0]).toMatchObject({ prepared: true, stale: true })
    expect(await read()).toBeNull()
    expect(await read(1, 'trial')).toBeInstanceOf(Blob)
    project.branches![0].build = { ...build, savedAt: 'before' }
    expect((await status()).conditioning_ready).toBe(true)
    expect(project.refinementConditioning).toHaveLength(3)
  })

  it('keeps formal and trial reads, tile queries and deletes separate on the same branch and window', async () => {
    const formal = record(1), first = record(2, 'first'), second = record(3, 'second')
    expect(formal.key).toBe('terra|dry|1,2,90,60')
    let project: LocalProject = { id: 'world', name: 'World', updatedAt: 1, layers: [],
      refinementConditioning: [first, formal, second] }
    vi.mocked(getProject).mockImplementation(async () => project)
    vi.mocked(updateProject).mockImplementation(async (_, update) => { project = update(project) })
    const status = (trial?: string) =>
      staticApi.getRefinementRepoStatus('world', 'terra', 'browser', 'default', 'dry', window, trial)
    const read = async (trial?: string) => {
      const blob = await staticApi.getRefinementConditioningWindow('world', 'terra', 1, 2, 90, 'browser', 'dry', 60, trial)
      return blob && new DataView(await blob.arrayBuffer()).getFloat32(blob.size - 4, true)
    }
    expect(await read()).toBe(1)
    expect(await read('second')).toBe(3)
    expect((await status('unknown')).conditioning_ready).toBe(false)
    expect((await status('first')).conditioning?.[0].charts).toHaveLength(1)
    expect(listBrowserRefinementTiles).toHaveBeenCalledWith({ world: 'world', planet: 'terra', branch: 'dry', climateResult: 'first' })
    await staticApi.deleteRefinementConditioningBlock('world', 'terra', '90m', 'browser', 0, 0, 'dry', 'second')
    expect(await read('second')).toBeNull()
    expect(await read('first')).toBe(2)
    await staticApi.deleteRefinementConditioning('world', 'terra', '90m', 'dry')
    expect(project.refinementConditioning).toEqual([first])
    await staticApi.deleteRefinementTierTiles('world', 'terra', '90m', 'dry', 'first')
    expect(listBrowserRefinementTiles).toHaveBeenLastCalledWith({ world: 'world', planet: 'terra', branch: 'dry', climateResult: 'first' })
  })
})
