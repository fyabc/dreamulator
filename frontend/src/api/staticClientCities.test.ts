import { afterEach, describe, expect, it, vi } from 'vitest'
import { staticApi } from './staticClient'

afterEach(() => vi.unstubAllGlobals())

describe('published city plans', () => {
  it('inherits a missing branch catalog and keeps the world list', async () => {
    const catalog = { schema: 'city-catalog-v1', cities: [{ settlement_key: '123' }] }
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json(catalog))
    vi.stubGlobal('fetch', fetch)
    await expect(staticApi.getCities('demo', 'north')).resolves.toEqual(catalog)
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      expect.stringMatching(/demo\/branches\/north\/cities.json$/),
      expect.stringMatching(/demo\/cities.json$/),
    ])
  })

  it('treats missing files and a successful SPA fallback as absent', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response('<html>', { headers: { 'Content-Type': 'text/html' } })))
    await expect(staticApi.getCities('demo')).resolves.toMatchObject({ cities: [] })
    await expect(staticApi.getCityPlan('demo', '123')).resolves.toBeNull()
  })

  it('surfaces a catalog download error instead of showing an empty list', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')))
    await expect(staticApi.getCities('demo')).rejects.toThrow('offline')
  })

  it('never substitutes a world plan for a branch download error', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response('Unavailable', {
      status: 503, headers: { 'Content-Type': 'text/html' },
    }))
    vi.stubGlobal('fetch', fetch)
    await expect(staticApi.getCityPlan('demo', '123', 'north')).rejects.toThrow('503')
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('allows retrying invalid plan JSON', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('{'))
      .mockResolvedValueOnce(Response.json({ settlement_id: '123' })))
    await expect(staticApi.getCityPlan('demo', '123')).rejects.toThrow()
    await expect(staticApi.getCityPlan('demo', '123')).resolves.toEqual({ settlement_id: '123' })
  })
})
