import { afterEach, describe, expect, it, vi } from 'vitest'
import { jsonBlob, writeCreationSnapshot } from '../projects/creationSnapshot'
import type { LocalProject } from '../projects/elevationProject'
import { getProject } from '../projects/projectStore'
import { mapBodyIndex } from '../viewers/map/useMapBodies'
import { EARTH_RADIUS_KM } from '../viewers/utils/scale'
import { staticApi } from './staticClient'

vi.mock('../projects/projectStore', () => ({ getProject: vi.fn() }))

const world = 'bodies'
const sky = 'layers/astronomy/input/stellar.yaml'
const geology = 'layers/geological/input/planets.yaml'
function stellar(name: string, tilt: number) {
  return jsonBlob({
    stars: [{ id: 'sun', mass: 1 }],
    orbits: [{ body_id: 'moon', parent_id: 'land' }],
    bodies: [
      { id: 'land', name: 'Stellar name', axial_tilt_deg: 42, radius_km: 1 },
      { id: 'moon', name, axial_tilt_deg: tilt, radius_km: EARTH_RADIUS_KM / 4, mass_earth: 0.02 },
      { id: 'unmapped', name: 'No map' },
    ],
  })
}

async function setup() {
  const project: LocalProject = {
    id: world, name: world, updatedAt: 1, layers: [], creationKind: 'starter',
    creationSnapshot: await writeCreationSnapshot(world, new Map([
      ['world.yaml', jsonBlob({})], [sky, stellar('Root moon', 9)],
      [geology, new Blob(['planets:\n  - {id: land, name: Land, axial_tilt_deg: 0, radius: 1.5}'])],
    ])),
    build: {
      inputHash: 'root', savedAt: '',
      maps: Object.fromEntries(['land', 'moon', 'catalog'].map(id => [id, {}])) as NonNullable<LocalProject['build']>['maps'],
      files: new Map([
        ['layers/astronomy/derived/stellar_derived.yaml', jsonBlob({ stars: [{ id: 'sun', luminosity: 2 }] })],
        ['layers/astronomy/derived/system_catalog.yaml', jsonBlob({ bodies: [
          { id: 'land', name: 'Shadow', physical: { axial_tilt_deg: 50 } },
          { id: 'catalog', name: 'Ice', parent_id: 'land', physical: { axial_tilt_deg: 12, radius_earth: 0.3 } },
        ] })],
      ]),
    },
    branches: [
      { name: 'alt', parent: null, fork_layer: 'astronomy', created: '', climate_source: 'engine',
        inputs: new Map([[sky, stellar('Branch moon', 19)]]) },
      { name: 'leaf', parent: 'alt', fork_layer: 'geological', created: '', climate_source: 'engine',
        inputs: new Map([[geology, jsonBlob({ planets: [{ id: 'land', name: 'New land', axial_tilt_deg: 11 }] })]]) },
    ],
  }
  vi.stubGlobal('indexedDB', {})
  vi.mocked(getProject).mockResolvedValue(project)
}

async function read(branch: string | null) {
  const [stellar, planets] = await Promise.all([staticApi.getStellarSystem(world, branch), staticApi.getPlanets(world, branch)])
  return { stellar, planets, index: mapBodyIndex(stellar.bodies, planets) }
}

describe('browser map and projection bodies', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })

  it('preserves authored order, zero tilt, stellar names and mapped catalog-only bodies', async () => {
    await setup()
    const { stellar, planets, index } = await read(null)
    expect(getProject).toHaveBeenCalledTimes(1)
    expect(stellar.stars[0]).toMatchObject({ mass: 1, derived: { luminosity: 2 } })
    expect(stellar.bodies[0]).toMatchObject({ radius: 1.5, axial_tilt_deg: 0 })
    expect(planets.map(p => p.id)).toEqual(['land', 'catalog', 'moon'])
    expect(index.get('land')).toMatchObject({ name: 'Land', axial_tilt_deg: 0 })
    expect(index.get('moon')).toMatchObject({ name: 'Root moon', axial_tilt_deg: 9, radius: 0.25, mass: 0.02, orbits: 'land' })
    expect(index.get('catalog')).toMatchObject({ name: 'Ice', axial_tilt_deg: 12, radius: 0.3 })
  })

  it('keeps a stellar name when the catalog supplies only an ID and physical values', () => {
    const index = mapBodyIndex([{ id: 'moon', name: 'Moon', axial_tilt_deg: 15 }],
      [{ id: 'moon', name: 'moon', orbits: 'land', axial_tilt_deg: 0 }])
    expect(index.get('moon')).toMatchObject({ name: 'Moon', axial_tilt_deg: 0 })
  })

  it('uses the selected ancestry before a rebuild and never borrows stale root products', async () => {
    await setup()
    const root = await read(null)
    const alt = await read('alt')
    const leaf = await read('leaf')
    expect(root.index.get('moon')?.name).toBe('Root moon')
    expect(alt.index.get('land')?.axial_tilt_deg).toBe(0)
    expect(leaf.index.get('land')).toMatchObject({ name: 'New land', axial_tilt_deg: 11 })
    expect(leaf.index.get('moon')).toMatchObject({ name: 'Branch moon', axial_tilt_deg: 19, orbits: 'land' })
    expect(leaf.stellar.stars[0]).not.toHaveProperty('derived')
    expect(leaf.index.has('catalog')).toBe(false)
    await expect(read('unknown')).rejects.toThrow()
  })
})
