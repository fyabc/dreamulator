import { afterEach, describe, expect, it, vi } from 'vitest'
import { terrainBatchProfileKey } from './terrainBatch'

const adapter = { info: { vendor: 'vendor', architecture: 'architecture' } } as GPUAdapter

describe('terrain batch profile key', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('builds a profile key when navigator is unavailable', () => {
    vi.stubGlobal('navigator', undefined)
    expect(terrainBatchProfileKey('model-hash', adapter)).toContain('"model-hash"')
  })

  it('skips adapters without usable info', () => {
    expect(terrainBatchProfileKey('model-hash', {} as GPUAdapter)).toBeUndefined()
  })
})
