import { expect, it } from 'vitest'
import { MESH_HEADER_BYTES } from '../viewers/explore/exploreTileProtocol'
import { TerrainMeshCache } from './terrainMeshCache'

it('evicts least recently used buffers by byte size, including multiple victims', () => {
  const cache = new TerrainMeshCache(10)
  cache.put('a', new ArrayBuffer(3))
  cache.put('b', new ArrayBuffer(3))
  cache.put('c', new ArrayBuffer(3))
  expect(cache.get('a')?.byteLength).toBe(3)
  cache.put('d', new ArrayBuffer(6))
  expect(cache.get('b')).toBeUndefined()
  expect(cache.get('c')).toBeUndefined()
  expect(cache.get('a')?.byteLength).toBe(3)
  expect(cache.get('d')?.byteLength).toBe(6)
})

it('accounts for replacements, oversized entries and invalidation', () => {
  const cache = new TerrainMeshCache(10)
  cache.put('a', new ArrayBuffer(9))
  cache.put('a', new ArrayBuffer(2))
  cache.put('b', new ArrayBuffer(8))
  cache.put('c', new ArrayBuffer(11))
  expect(cache.get('a')?.byteLength).toBe(2)
  expect(cache.get('b')?.byteLength).toBe(8)
  expect(cache.get('c')).toBeUndefined()
  cache.clear()
  expect(cache.get('a')).toBeUndefined()
  cache.put('d', new ArrayBuffer(5))
  cache.put('e', new ArrayBuffer(5))
  expect(cache.get('d')?.byteLength).toBe(5)
})

it('keeps cached bytes alive after both the original and a hit are transferred', () => {
  const cache = new TerrainMeshCache(8)
  const original = Uint8Array.of(5, 6, 7).buffer
  cache.put('tile', original)
  structuredClone(original, { transfer: [original] })
  const hit = cache.get('tile')!
  expect(new Uint8Array(hit)).toEqual(Uint8Array.of(5, 6, 7))
  structuredClone(hit, { transfer: [hit] })
  expect(new Uint8Array(cache.get('tile')!)).toEqual(Uint8Array.of(5, 6, 7))
})

it('retains a 427-tile street view on a second traversal in the same order', () => {
  const cache = new TerrainMeshCache()
  const tile = new ArrayBuffer(MESH_HEADER_BYTES + 65 * 65 * 9)
  for (let i = 0; i < 427; i++) cache.put(String(i), tile)
  for (let i = 0; i < 427; i++) expect(cache.get(String(i))?.byteLength).toBe(tile.byteLength)
})
