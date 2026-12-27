import { QueryClient } from '@tanstack/react-query'
import { beforeEach, expect, it, vi } from 'vitest'
import { api } from '../../api/client'
import { catalogQuery, elevationQuery, mapMetaQuery, warmMapTerrain } from './mapStartup'
import { decodePngToFloat32 } from './utils/elevationDecode'

vi.mock('../../api/client', () => ({
  api: { listMapPlanets: vi.fn(), getMapMeta: vi.fn(), getElevationBlob: vi.fn() },
}))
vi.mock('./utils/elevationDecode', () => ({ decodePngToFloat32: vi.fn() }))

const blob = new Blob()
function client() {
  return new QueryClient({ defaultOptions: { queries: { staleTime: 300_000 } } })
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(api.listMapPlanets).mockResolvedValue(['moon'])
  vi.mocked(api.getElevationBlob).mockResolvedValue(blob)
  vi.mocked(api.getMapMeta).mockResolvedValue({} as Awaited<ReturnType<typeof api.getMapMeta>>)
})

it('shares the viewer requests and starts decoding the catalog default on the selected branch', async () => {
  const cache = client()
  await warmMapTerrain(cache, 'world', undefined, new URLSearchParams('branch=ice'), new AbortController().signal)
  expect(decodePngToFloat32).toHaveBeenCalledWith(blob)
  await cache.fetchQuery(catalogQuery('world', 'ice'))
  await cache.fetchQuery(mapMetaQuery('world', 'moon', 'ice'))
  expect(await cache.fetchQuery(elevationQuery('world', 'moon', 'ice'))).toBe(blob)
  expect(api.listMapPlanets).toHaveBeenCalledTimes(1)
  expect(api.getMapMeta).toHaveBeenCalledTimes(1)
  expect(api.getElevationBlob).toHaveBeenCalledTimes(1)
  expect(api.getElevationBlob).toHaveBeenCalledWith('world', 'moon', 'ice')
  expect(cache.getQueryData(elevationQuery('world', 'moon', null).queryKey)).toBeUndefined()
})

it.each(['climateResult=stored', 'draft=active'])('leaves %s to the workspace', async search => {
  await warmMapTerrain(client(), 'world', 'moon', new URLSearchParams(search), new AbortController().signal)
  expect(api.listMapPlanets).not.toHaveBeenCalled()
})

it.each([{ ids: [] }, { ids: ['another'] }])('skips unavailable maps with catalog $ids', async ({ ids }) => {
  vi.mocked(api.listMapPlanets).mockResolvedValue(ids)
  await warmMapTerrain(client(), 'world', 'moon', new URLSearchParams(), new AbortController().signal)
  expect(api.getElevationBlob).not.toHaveBeenCalled()
  expect(api.getMapMeta).not.toHaveBeenCalled()
})

it('does not start a worker after the user leaves during the request', async () => {
  const route = new AbortController()
  vi.mocked(api.getElevationBlob).mockImplementation(async () => {
    route.abort()
    return blob
  })
  await warmMapTerrain(client(), 'world', 'moon', new URLSearchParams(), route.signal)
  expect(decodePngToFloat32).not.toHaveBeenCalled()
})

it('lets the mounted viewer retry a failed preload', async () => {
  const cache = client()
  vi.mocked(api.getElevationBlob).mockRejectedValueOnce(new Error('offline'))
  await expect(warmMapTerrain(cache, 'world', 'moon', new URLSearchParams(), new AbortController().signal))
    .rejects.toThrow('offline')
  expect(await cache.fetchQuery(elevationQuery('world', 'moon', null))).toBe(blob)
})
