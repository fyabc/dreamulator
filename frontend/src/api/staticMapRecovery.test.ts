import { afterEach, describe, expect, it, vi } from 'vitest'
import { staticApi } from './staticClient'

afterEach(() => vi.unstubAllGlobals())

describe('published map downloads', () => {
  it.each([404, 200])('treats a missing monthly file as optional (%i)', async status => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>', {
      status, headers: { 'content-type': 'text/html; charset=utf-8' },
    })))
    expect(await staticApi.getMonthlyClimate('test', 'planet')).toBeNull()
  })

  it('keeps network failures retryable instead of reporting an empty layer', async () => {
    const fetch = vi.fn(async () => new Response('maintenance', { status: 503 }))
    vi.stubGlobal('fetch', fetch)
    await expect(staticApi.getMonthlyClimate('test', 'planet')).rejects.toThrow('503')
    await expect(staticApi.listMapPlanets('test')).rejects.toThrow('503')
    await expect(staticApi.getSettlements('test')).rejects.toThrow('503')
    await expect(staticApi.getCvtMesh('test', 'planet')).rejects.toThrow('503')
    fetch.mockResolvedValueOnce(Response.json(['planet']))
    expect(await staticApi.listMapPlanets('test')).toEqual(['planet'])
  })

  it('never substitutes a base-world file for a failed branch download', async () => {
    const fetch = vi.fn(async () => new Response('maintenance', { status: 503 }))
      .mockResolvedValueOnce(Response.json([]))
    vi.stubGlobal('fetch', fetch)
    await expect(staticApi.getMonthlyClimate('test', 'planet', 'summer')).rejects.toThrow('503')
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetch).toHaveBeenLastCalledWith(expect.stringContaining('/branches/summer/maps/'), expect.anything())
  })

  it('still resolves inherited catalogs when a branch file is absent', async () => {
    const fetch = vi.fn(async () => Response.json(['inherited']))
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
    vi.stubGlobal('fetch', fetch)
    expect(await staticApi.listMapPlanets('test', 'winter')).toEqual(['inherited'])
  })
})
