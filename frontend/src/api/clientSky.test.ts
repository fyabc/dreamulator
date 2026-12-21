import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../i18n', () => ({ default: { language: 'en' } }))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('API sky and galaxy client contracts', () => {
  it('normalizes missing optional sky artifacts to null', async () => {
    vi.stubEnv('VITE_STATIC_MODE', 'false')
    const fetch = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => null })
      .mockResolvedValueOnce({ ok: false, status: 404, json: async () => ({ detail: 'missing' }) })
      .mockResolvedValueOnce({ ok: true, json: async () => null })
      .mockResolvedValueOnce({ ok: false, status: 404, json: async () => ({ detail: 'missing' }) })
    vi.stubGlobal('fetch', fetch)
    const { api } = await import('./client')
    await expect(api.getSkyBackground('world')).resolves.toBeNull()
    await expect(api.getSkyBackground('world')).resolves.toBeNull()
    await expect(api.getSkyCulture('world')).resolves.toBeNull()
    await expect(api.getSkyCulture('world')).resolves.toBeNull()
  })

  it('passes branch and count to the galaxy neighborhood endpoint', async () => {
    vi.stubEnv('VITE_STATIC_MODE', 'false')
    const fetch = vi.fn().mockResolvedValue({
      ok: true, json: async () => ({ schema_version: 'galaxy-neighborhood-v1', neighbors: [] }),
    })
    vi.stubGlobal('fetch', fetch)
    const { api } = await import('./client')
    await api.getGalaxyNeighborhood('world', 30, 'fork')
    expect(String(fetch.mock.calls[0][0])).toBe(
      '/api/worlds/world/galaxy-neighborhood?count=30&branch=fork',
    )
  })
})
