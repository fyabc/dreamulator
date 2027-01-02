import { describe, expect, it, vi } from 'vitest'
import { staticApi } from './staticClient'
import type { LocalProject, RefinementConditioningRecord } from '../projects/elevationProject'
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
