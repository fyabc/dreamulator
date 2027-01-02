import { afterEach, expect, it, vi } from 'vitest'
import { checkSpace, chunkBytes, sha256 } from './projectIO'
import { loadPrivate, stagePrivate } from './privateFiles'
import { assertProjectCapacity } from './elevationProject'
import { writeTar } from './worldDataArchive'

afterEach(() => vi.unstubAllGlobals())

it('hashes the last short chunk without reading a large file as a single array', async () => {
  const bytes = new Uint8Array(chunkBytes + 17)
  bytes[chunkBytes] = 99
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  const file = new Blob([bytes])
  const spy = vi.spyOn(file, 'arrayBuffer').mockRejectedValue(new Error('unbounded read'))
  expect(await sha256(file)).toBe(Array.from(new Uint8Array(digest), v => v.toString(16).padStart(2, '0')).join(''))
  expect(spy).not.toHaveBeenCalled()
})

it('accepts a large logical project but rejects an unrepresentable USTAR member', () => {
  const virtual = (size: number) => ({ size }) as Blob
  expect(() => assertProjectCapacity({ id: 'wind', name: 'Wind', updatedAt: 1,
    history: new Map([['blob', virtual(3 * 1024 ** 3)]]), layers: [] })).not.toThrow()
  expect(() => writeTar(new Map([['large', virtual(8 * 1024 ** 3)]]))).toThrow('TAR member size')
})

it('distinguishes insufficient free space from an unknown quota', async () => {
  vi.stubGlobal('navigator', { storage: { estimate: async () => ({ usage: 80, quota: 100 }) } })
  await expect(checkSpace(21)).rejects.toMatchObject({ name: 'QuotaExceededError' })
  await expect(checkSpace(20)).resolves.toBeUndefined()
  vi.stubGlobal('navigator', {})
  await expect(checkSpace(3 * 1024 ** 3)).resolves.toBeUndefined()
})

it('detaches external data and preserves sharing on the IndexedDB fallback', async () => {
  vi.stubGlobal('navigator', undefined)
  const file = new Blob(['original'])
  const input = { id: 'wind', name: 'Wind', updatedAt: 1, layers: [],
    history: new Map([['a', file], ['b', file]]) }
  const stored = await stagePrivate(input)
  const restored = await loadPrivate(structuredClone(stored))
  const copy = restored.history!.get('a')
  expect(copy).not.toBe(file)
  expect(restored.history!.get('b')).toBe(copy)
  expect(await copy?.text()).toBe('original')
})
