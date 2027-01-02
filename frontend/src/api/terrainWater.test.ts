import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from './client'
import { sha256 } from '../projects/creationSnapshot'
import type { TerrainWaterQuery } from './terrainWater'

describe('published terrain and water snapshots', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

  it('treats an HTML fallback as missing for all static window reads but propagates server errors', async () => {
    vi.stubEnv('VITE_STATIC_MODE', 'true')
    const query: TerrainWaterQuery = {
      parent: 'a'.repeat(64), revision: 'b'.repeat(64), lat: 0, lon: 10,
      radius_km: 1, max_spacing_m: 100, kinds: ['lake'],
    }
    const html = (status: number) => new Response('<html>', { status, headers: { 'content-type': 'text/html; charset=utf-8' } })
    vi.stubGlobal('fetch', async () => html(200))
    expect(await api.getTerrainWaterIndex('demo', 'gaia')).toBeNull()
    expect(await api.getTerrainWaterWindow('demo', 'gaia', query.parent, query.revision)).toBeNull()
    expect(await api.queryTerrainWaterSite('demo', 'gaia', query)).toEqual({
      status: 'missing', revision: query.revision, distance_km: null,
    })
    vi.stubGlobal('fetch', async () => html(503))
    await expect(api.queryTerrainWaterSite('demo', 'gaia', query)).rejects.toThrow('terrain_water_window_503')
  })

  it.each(['true', 'false'])('reads a cube seam without truncating addresses in static mode %s', async mode => {
    vi.stubEnv('VITE_STATIC_MODE', mode)
    const parent = 'a'.repeat(64)
    const pair = 'b'.repeat(64)
    const snapshot = {
      schema: 'terrain-water-cube-v1', planet: 'gaia', state: 'accepted', parent, pair,
      tier: '30m', grid: { projection: 'eac-v1', face_pixels: 345600 },
      tiles: { '4/0/1100': pair, '4/8319/1100': pair },
      pixels: [63208857600, 421527283199], receiver_pixel: [421527283199, -1],
      water: [null, null], discharge_m3s: [0, 0], elevation_m: [500, 490],
    }
    let payload = new Blob([JSON.stringify(snapshot)])
    vi.stubGlobal('fetch', async () => new Response(payload))
    const read = async () => api.getTerrainWaterWindow('demo', 'gaia', parent, await sha256(payload), null, pair)
    expect(await read()).toEqual(snapshot)
    const display = { ...snapshot, state: 'display', water_mode: 'display', strict_verified: false }
    payload = new Blob([JSON.stringify(display)])
    expect(await read()).toEqual(display)
    const simple = { ...display, water_mode: 'simple' }
    payload = new Blob([JSON.stringify(simple)])
    expect(await read()).toEqual(simple)
    await expect(api.getTerrainWaterWindow('demo', 'gaia', parent, await sha256(payload), null, pair, false, true)).rejects.toThrow('strict_required')
    payload = new Blob([JSON.stringify({ ...simple, strict_verified: true })])
    await expect(read()).rejects.toThrow('corrupt')
    payload = new Blob([JSON.stringify(display)])
    await expect(api.getTerrainWaterWindow('demo', 'gaia', parent, await sha256(payload), null, pair, false, true)).rejects.toThrow('strict_required')
    payload = new Blob([JSON.stringify({ ...display, state: 'accepted' })])
    await expect(read()).rejects.toThrow('corrupt')
    payload = new Blob([JSON.stringify({ ...snapshot, tiles: { '4/0/1100': parent } })])
    await expect(read()).rejects.toThrow('corrupt')
  })

  it.each(['true', 'false'])('checks both fine tiles against a pinned pair in static mode %s', async mode => {
    vi.stubEnv('VITE_STATIC_MODE', mode)
    const parent = 'a'.repeat(64)
    const pair = 'b'.repeat(64)
    const snapshot = {
      schema: 'terrain-water-snapshot-v1', planet: 'gaia', state: 'accepted', parent, pair,
      tier: '90m', tiles: { '90m/west': pair, '90m/east': pair },
    }
    let payload = new Blob([JSON.stringify(snapshot)])
    vi.stubGlobal('fetch', async () => new Response(payload))
    const read = async (pin: string) => api.getTerrainWaterWindow('demo', 'gaia', parent, await sha256(payload), null, pin)
    expect(await read(pair)).toEqual(snapshot)
    await expect(read(parent)).rejects.toThrow('stale')
    snapshot.tiles['90m/east'] = parent
    payload = new Blob([JSON.stringify(snapshot)])
    await expect(read(pair)).rejects.toThrow('corrupt')
    const native = { ...snapshot, tiles: { '90m/inland': pair } }
    payload = new Blob([JSON.stringify(native)])
    expect(await read(pair)).toEqual(native)
    payload = new Blob([JSON.stringify({ ...native, tiles: { '90m/inland': parent } })])
    await expect(read(pair)).rejects.toThrow('terrain_water_corrupt')
    const coastal = { ...snapshot, tiles: { '90m/coast': pair } }
    payload = new Blob([JSON.stringify(coastal)])
    expect(await read(pair)).toEqual(coastal)
    const lake = { ...snapshot, tiles: { '90m/lake': pair } }
    payload = new Blob([JSON.stringify(lake)])
    expect(await read(pair)).toEqual(lake)
    payload = new Blob([JSON.stringify({ ...lake, tiles: { '90m/lake': parent } })])
    await expect(read(pair)).rejects.toThrow('corrupt')
    payload = new Blob([JSON.stringify({ ...snapshot, tiles: { ...snapshot.tiles, ...coastal.tiles } })])
    await expect(read(pair)).rejects.toThrow('corrupt')
    const core = { ...snapshot, tier: '30m', tiles: { '30m/core': pair } }
    payload = new Blob([JSON.stringify(core)])
    expect(await read(pair)).toEqual(core)
    payload = new Blob([JSON.stringify({ ...core, tiles: { '30m/west': pair } })])
    await expect(read(pair)).rejects.toThrow('corrupt')
    payload = new Blob([JSON.stringify({ ...core, tier: '90m' })])
    await expect(read(pair)).rejects.toThrow('corrupt')
    const surface = { ...snapshot, tiles: { '90m/core': pair } }
    payload = new Blob([JSON.stringify(surface)])
    expect(await read(pair)).toEqual(surface)
    payload = new Blob([JSON.stringify({ ...snapshot, tier: '720m', tiles: { '720m/core': pair } })])
    await expect(read(pair)).rejects.toThrow('corrupt')
  })

  it('queries only the pinned branch and never runs a local route for missing data', async () => {
    const query: TerrainWaterQuery = {
      parent: 'a'.repeat(64), revision: 'b'.repeat(64), lat: 0, lon: 10,
      radius_km: 1, max_spacing_m: 100, kinds: ['lake'],
    }
    const missing = { status: 'missing', revision: query.revision, distance_km: null }
    const fetcher = vi.fn(async (url: string, options: RequestInit) => {
      if (options.method === 'POST') {
        expect(url).toContain('/terrain-pyramid/site?branch=summer')
        expect(JSON.parse(options.body as string)).toEqual(query)
        return Response.json(missing)
      }
      expect(url).toContain(`/branches/summer/maps/gaia/terrain-pyramid/windows/${query.revision}.json`)
      return new Response(null, { status: 404 })
    })
    vi.stubGlobal('fetch', fetcher)
    for (const mode of ['true', 'false']) {
      vi.stubEnv('VITE_STATIC_MODE', mode)
      expect(await api.queryTerrainWaterSite('demo', 'gaia', query, 'summer')).toEqual(missing)
    }
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it.each(['true', 'false'])('reads a branch-specific, pinned window in static mode %s', async mode => {
    vi.stubEnv('VITE_STATIC_MODE', mode)
    const parent = 'a'.repeat(64)
    const view = { lat: 0, lon: 3, span_km: 90, span_km_y: 90 }
    const rejection = { revision: 'c'.repeat(64), tier: '720m', failures: ['local_runoff'] }
    const record = { view, tier: 'truth', requested_tier: '30m', fallback: 'joint_water_rejected', rejection }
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
    await expect(api.getTerrainWaterWindow('demo', 'gaia', parent, digest, 'fork')).rejects.toThrow('fallback_not_allowed')
    expect(await api.getTerrainWaterWindow('demo', 'gaia', parent, digest, 'fork', undefined, true)).toEqual(snapshot)
    await expect(api.getTerrainWaterWindow('demo', 'gaia', 'old', digest, 'fork')).rejects.toThrow('stale')
    await expect(api.getTerrainWaterWindow('demo', 'gaia', parent, 'b'.repeat(64), 'fork')).rejects.toThrow('corrupt')
    fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }))
    expect(await api.getTerrainWaterWindow('demo', 'gaia', parent, digest, 'fork')).toBeNull()
  })
})
