import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LocalProject } from '../projects/elevationProject'
import { staticApi } from './staticClient'

const galaxy = {
  schema_version: 'galaxy-neighborhood-v1',
  seed: 7,
  radius_ly: 35,
  galaxy: {
    name: 'Spiral-007', morphology: 'barred_spiral', arm_count: 4, disk_radius_kpc: 15,
    bulge_radius_kpc: 2.6, host_galactocentric_kpc: 8.2, host_azimuth_deg: 270,
    host_z_kpc: 0.02, arm_pitch_deg: 12.5,
  },
  host_star_name: 'Test Star',
  host_spectral_class: 'K',
  neighbors: [{ id: 'n1' }, { id: 'n2' }],
}

function browserProject(built: boolean): LocalProject {
  return {
    id: 'browser-world', name: 'Browser world', updatedAt: 1, layers: [],
    creationSnapshot: new Blob(['snapshot']), creationKind: 'starter',
    ...(built && {
      build: {
        inputHash: 'a'.repeat(64), savedAt: '2026-12-21T00:00:00Z', maps: {},
        files: new Map([
          ['layers/astronomy/derived/galaxy_neighborhood.json', new Blob([JSON.stringify(galaxy)])],
          ['layers/astronomy/derived/sky_background.yaml', new Blob(['frame: ecliptic\nstars: []\n'])],
        ]),
      },
    }),
  }
}

function stubIndexedDb(project: LocalProject) {
  // Node 20 provides neither navigator nor Web Locks.
  vi.stubGlobal('navigator', undefined)
  let complete: (() => void) | undefined
  const transaction = {
    objectStore: () => ({
      get: () => {
        const request: { result: LocalProject; onsuccess?: () => void } = { result: project }
        setTimeout(() => { request.onsuccess?.(); complete?.() }, 0)
        return request
      },
    }),
    set oncomplete(fn: (() => void) | undefined) { complete = fn },
    set onabort(_fn: (() => void) | undefined) {},
    abort: () => {},
  }
  const database = { transaction: () => transaction, close: () => {} }
  vi.stubGlobal('indexedDB', {
    open: () => {
      const request: { result: typeof database; onsuccess?: () => void } = { result: database }
      setTimeout(() => request.onsuccess?.(), 0)
      return request
    },
  })
}

describe('published data failures', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it.each([
    [503, 'unavailable'], [429, 'unavailable'], [404, 'missing'], [403, 'http'],
  ] as const)('reports HTTP %i for the catalog and world without blocking retry', async (status, problem) => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status }))
      .mockResolvedValueOnce(new Response(null, { status }))
      .mockResolvedValueOnce(Response.json(['demo']))
    vi.stubGlobal('fetch', fetch)
    await expect(staticApi.listWorlds()).rejects.toMatchObject({ problem, status })
    await expect(staticApi.getWorld('demo')).rejects.toMatchObject({ problem, status })
    await expect(staticApi.listWorlds()).resolves.toEqual(['demo'])
  })

  it('distinguishes a missing static route, malformed data and network failure', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response('<html>', { headers: { 'content-type': 'text/html' } }))
      .mockResolvedValueOnce(new Response('{'))
      .mockRejectedValueOnce(new TypeError('Failed to fetch')))
    await expect(staticApi.getWorld('demo')).rejects.toMatchObject({ problem: 'missing' })
    await expect(staticApi.getWorld('demo')).rejects.toMatchObject({ problem: 'invalid' })
    await expect(staticApi.listWorlds()).rejects.toMatchObject({ problem: 'network' })
  })
})

describe('static browser world sky and galaxy artifacts', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('only falls back to catalog worlds when browser storage is blocked', async () => {
    const denied = new DOMException('Blocked', 'SecurityError')
    vi.stubGlobal('indexedDB', { open: () => { throw denied } })
    const fetch = vi.fn(async (url: string) => Response.json(url.endsWith('/worlds.json') ? ['demo'] : ['moon']))
    vi.stubGlobal('fetch', fetch)
    await expect(staticApi.listMapPlanets('demo')).resolves.toEqual(['moon'])
    await expect(staticApi.listMapPlanets('personal')).rejects.toBe(denied)
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/data/worlds.json', '/data/worlds/demo/maps/maps.json'])
    stubIndexedDb(browserProject(true))
    await expect(staticApi.listMapPlanets('browser-world')).resolves.toEqual([])
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('does not silently treat failed project reads as missing projects', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    vi.stubGlobal('indexedDB', { open: () => { throw new Error('Unexpected failure') } })
    await expect(staticApi.listMapPlanets('demo')).rejects.toThrow('Unexpected failure')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('reads the built galaxy neighborhood and sky background, honoring counts', async () => {
    stubIndexedDb(browserProject(true))
    expect(await staticApi.getGalaxyNeighborhood('browser-world')).toEqual(galaxy)
    expect(await staticApi.getGalaxyNeighborhood('browser-world', 1)).toMatchObject({
      neighbors: [{ id: 'n1' }],
    })
    expect(await staticApi.getSkyBackground('browser-world')).toMatchObject({ frame: 'ecliptic' })
    expect(await staticApi.getSkyCulture('browser-world')).toBeNull()
  })

  it('returns null for optional artifacts on an unbuilt browser world', async () => {
    stubIndexedDb(browserProject(false))
    expect(await staticApi.getGalaxyNeighborhood('browser-world')).toBeNull()
    expect(await staticApi.getSkyBackground('browser-world')).toBeNull()
    expect(await staticApi.getSkyCulture('browser-world')).toBeNull()
    expect(await staticApi.getSettlements('browser-world')).toBeNull()
  })
})
