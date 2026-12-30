import { afterEach, expect, it, vi } from 'vitest'
import { initialGrid, missingWorldFeatures } from './browserBuildSupport'

afterEach(() => { vi.unstubAllGlobals() })

it('sets a Cube 96 mobile default without increasing smaller grids or changing desktop defaults', () => {
  expect(initialGrid(200000, true)).toBe(55296)
  expect(initialGrid(30000, true)).toBe(30000)
  expect(initialGrid(undefined, true)).toBeUndefined()
  expect(initialGrid(200000, false)).toBe(200000)
})

it('reports missing APIs without executing them or requiring a worker for saving', () => {
  vi.stubGlobal('crypto', { subtle: {} })
  vi.stubGlobal('indexedDB', {})
  vi.stubGlobal('Worker', undefined)
  vi.stubGlobal('AbortSignal', undefined)
  expect(missingWorldFeatures(false)).toEqual(['crypto.randomUUID'])
  expect(missingWorldFeatures(true)).toEqual(['crypto.randomUUID', 'Worker', 'AbortSignal.throwIfAborted'])
  vi.stubGlobal('crypto', undefined)
  vi.stubGlobal('indexedDB', undefined)
  expect(missingWorldFeatures(false)).toContain('crypto.subtle')
  expect(missingWorldFeatures(false)).toContain('IndexedDB')
})
