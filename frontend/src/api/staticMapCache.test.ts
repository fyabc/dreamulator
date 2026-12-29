import { afterEach, expect, it, vi } from 'vitest'
import { cachedMapAsset } from './staticMapCache'

afterEach(() => { vi.unstubAllGlobals() })
const hash = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
const file = 'truth.png'

it('reuses only verified releases and never installs a mismatched download', async () => {
  let slot: Response | undefined
  const put = vi.fn((_key: string, response: Response) => { slot = response })
  vi.stubGlobal('caches', { open: async () => ({ match: () => slot?.clone(), put }) })
  const download = vi.fn(async () => new Blob(['abc']))
  await cachedMapAsset(file, hash, download)
  await vi.waitFor(() => expect(put).toHaveBeenCalledOnce())
  expect(await (await cachedMapAsset(file, hash, download))?.text()).toBe('abc')
  expect(download).toHaveBeenCalledOnce()
  await cachedMapAsset(file, 'a'.repeat(64), download)
  await cachedMapAsset(file, undefined, download)
  expect(download).toHaveBeenCalledTimes(3)
  expect(put).toHaveBeenCalledOnce()
})

it('allows network reads without cache access and honors cancellation', async () => {
  vi.stubGlobal('caches', { open: async () => { throw new Error('disabled') } })
  const download = vi.fn(async () => new Blob(['abc']))
  expect(await (await cachedMapAsset(file, hash, download))?.text()).toBe('abc')
  await expect(cachedMapAsset(file, hash, download, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  expect(download).toHaveBeenCalledOnce()
})

it('rejects stale surface data and reuses only a verified projection', async () => {
  let slot: Response | undefined
  vi.stubGlobal('caches', { open: async () => ({
    match: () => slot?.clone(),
    put: async (_key: string, response: Response) => { slot = response },
  }) })
  const asset = 'explore-surface.msgpack.gz'
  await expect(cachedMapAsset(asset, hash, async () => new Blob(['abd']))).rejects.toThrow()
  expect(slot).toBeUndefined()
  const fetch = vi.fn(async () => new Blob(['abc']))
  await cachedMapAsset(asset, hash, fetch)
  expect(await (await cachedMapAsset(asset, hash, fetch))?.text()).toBe('abc')
  expect(fetch).toHaveBeenCalledOnce()
})
