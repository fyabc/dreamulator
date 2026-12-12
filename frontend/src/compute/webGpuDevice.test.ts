import { describe, expect, it, vi } from 'vitest'
import { detectSoftwareWebGpu, detectWebGpu } from './webGpuDevice'

describe('browser GPU device', () => {
  it('shows the hardware name and selects the browser’s high-performance adapter', async () => {
    const adapter = { info: { description: 'NVIDIA GPU', isFallbackAdapter: false } }
    const requestAdapter = vi.fn().mockResolvedValue(adapter)
    await expect(detectWebGpu({ requestAdapter })).resolves.toMatchObject({ adapter, kind: 'hardware', name: 'NVIDIA GPU' })
    expect(requestAdapter).toHaveBeenCalledWith({ powerPreference: 'high-performance' })
  })

  it('prefers the high-performance adapter when the browser offers two', async () => {
    const discrete = { info: { vendor: 'amd', architecture: 'rdna-2', isFallbackAdapter: false } }
    const integrated = { info: { vendor: 'intel', architecture: 'gen-12', isFallbackAdapter: false } }
    const requestAdapter = async ({ powerPreference }: { powerPreference: string }) =>
      powerPreference === 'high-performance' ? discrete : integrated
    await expect(detectWebGpu({ requestAdapter })).resolves.toEqual({
      adapter: discrete, kind: 'hardware', name: 'AMD rdna-2', alternative: 'Intel gen-12',
    })
  })

  it('reports no alternative when both requests return the same GPU', async () => {
    const adapter = { info: { vendor: 'amd', architecture: 'gcn-5', isFallbackAdapter: false } }
    const device = await detectWebGpu({ requestAdapter: async () => adapter })
    expect(device).toMatchObject({ kind: 'hardware', name: 'AMD gcn-5', alternative: null })
  })

  it('falls back to the power-saving adapter when that is the only one offered', async () => {
    const integrated = { info: { vendor: 'intel', architecture: 'gen-12', isFallbackAdapter: false } }
    const device = await detectWebGpu({
      requestAdapter: async ({ powerPreference }: { powerPreference: string }) =>
        powerPreference === 'low-power' ? integrated : null,
    })
    expect(device).toMatchObject({ adapter: integrated, name: 'Intel gen-12', alternative: null })
  })

  it('uses the vendor and architecture without inventing a model or a hardware claim', async () => {
    await expect(detectWebGpu({ requestAdapter: async () => ({ info: { vendor: 'nvidia', architecture: 'lovelace' } }) }))
      .resolves.toMatchObject({ kind: 'unknown', name: 'NVIDIA lovelace' })
  })

  it('can use hardware when the other preference fails or returns software', async () => {
    const adapter = { info: { description: 'Hardware GPU' }, isFallbackAdapter: false }
    const software = { info: { description: 'Software GPU', isFallbackAdapter: true } }
    for (const unavailable of [() => Promise.resolve(software), () => Promise.reject(new Error('blocked'))]) {
      const requestAdapter = vi.fn().mockImplementationOnce(unavailable).mockResolvedValueOnce(adapter)
      await expect(detectWebGpu({ requestAdapter })).resolves.toEqual({
        adapter, kind: 'hardware', name: 'Hardware GPU', alternative: null,
      })
    }
  })

  it('only forces software on an explicit diagnostic request', async () => {
    const adapter = { info: { isFallbackAdapter: true } }
    const requestAdapter = vi.fn().mockResolvedValue(adapter)
    vi.stubGlobal('navigator', { gpu: { requestAdapter } })
    try {
      await expect(detectSoftwareWebGpu()).resolves.toMatchObject({ adapter, kind: 'software' })
      expect(requestAdapter).toHaveBeenCalledExactlyOnceWith({ powerPreference: 'high-performance', forceFallbackAdapter: true })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('reports software separately and tolerates failed device detection', async () => {
    await expect(detectWebGpu({ requestAdapter: async () => ({ info: { isFallbackAdapter: true } }) }))
      .resolves.toMatchObject({ kind: 'software', name: null })
    await expect(detectWebGpu({ requestAdapter: async () => null })).resolves.toBeNull()
    await expect(detectWebGpu({ requestAdapter: vi.fn().mockRejectedValue(new Error('blocked')) })).resolves.toBeNull()
    // The test environment has no WebGPU at all.
    await expect(detectWebGpu()).resolves.toBeNull()
  })
})
