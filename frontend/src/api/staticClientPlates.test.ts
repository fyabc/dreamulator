import { afterEach, describe, expect, it, vi } from 'vitest'
import { movingPlates } from '../viewers/map/plateMotion'
import { staticApi } from './staticClient'

const getProject = vi.hoisted(() => vi.fn())
vi.mock('../projects/projectStore', () => ({ getProject }))

afterEach(() => {
  vi.unstubAllGlobals()
  getProject.mockReset()
})

const plate = { id: 'a', euler_pole: { x: 0, y: 1, z: 0, omega_rad_yr: 1e-8 } }

describe.each(['local', 'published'])('%s plate files', source => {
  function read(data?: unknown, path = 'maps/terra/geology/plates.json') {
    const files = new Map<string, Blob>()
    if (data !== undefined) files.set(path, new Blob([JSON.stringify(data)]))
    vi.stubGlobal('indexedDB', {})
    getProject.mockResolvedValue(source === 'local' ? { build: { files } } : null)
    vi.stubGlobal('fetch', vi.fn(async () => {
      if (source === 'local') throw new Error('Unexpected network access')
      return data === undefined ? new Response(null, { status: 404 }) : Response.json(data)
    }))
    return staticApi.getPlates('example', 'terra')
  }

  it('opens a heightmap world without plate motion', async () => {
    expect(await read([])).toEqual([])
    expect(movingPlates(await read({ plates: [] })).size).toBe(0)
    expect(await read()).toEqual([])
  })

  it('retains rotation data in both storage formats', async () => {
    for (const data of [[plate], { plates: [plate] }]) {
      expect(movingPlates(await read(data)).get(plate.id)).toEqual(plate.euler_pole)
    }
  })

  it('rejects corrupt records before the view tries to iterate them', async () => {
    await expect(read({ plates: {} })).rejects.toThrow()
    await expect(read([null])).rejects.toThrow()
    await expect(read({ schema: 'dreamulator.plates.v1', plates: [plate] })).rejects.toThrow()
  })

  if (source === 'local') {
    it('reads the flat path in a legacy browser backup', async () => {
      expect(await read({ plates: [plate] }, 'maps/terra/plates.json')).toEqual([plate])
    })
  }
})
