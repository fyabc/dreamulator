import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from './client'
import { sha256 } from '../projects/creationSnapshot'

describe('published terrain and water snapshots', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

  it.each(['true', 'false'])('reads a branch-specific, pinned window in static mode %s', async mode => {
    vi.stubEnv('VITE_STATIC_MODE', mode)
    const parent = 'a'.repeat(64)
    const view = { lat: 0, lon: 3, span_km: 90, span_km_y: 90 }
    const record = { view, tier: 'truth', requested_tier: '30m', fallback: 'no_joint_fine_coverage' }
    const snapshot = { ...record, parent, planet: 'gaia', state: 'accepted', schema: 'terrain-water-snapshot-v1' }
    const payload = new Blob([JSON.stringify(snapshot)])
    const digest = await sha256(payload)
    const index = { parent, planet: 'gaia', windows: { [digest]: record } }
    const fetcher = vi.fn(async (url: string) => {
      expect(url).toContain(mode === 'true' ? '/branches/fork/maps/gaia/' : '?branch=fork')
      if (url.includes('/windows/index.json')) return Response.json(index)
      return new Response(payload)
    })
    vi.stubGlobal('fetch', fetcher)
    expect(await api.getTerrainWaterIndex('demo', 'gaia', 'fork')).toEqual(index)
    expect(await api.getTerrainWaterWindow('demo', 'gaia', parent, digest, 'fork')).toEqual(snapshot)
    await expect(api.getTerrainWaterWindow('demo', 'gaia', 'old', digest, 'fork')).rejects.toThrow('stale')
    await expect(api.getTerrainWaterWindow('demo', 'gaia', parent, 'b'.repeat(64), 'fork')).rejects.toThrow('corrupt')
    fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }))
    expect(await api.getTerrainWaterWindow('demo', 'gaia', parent, digest, 'fork')).toBeNull()
  })
})
