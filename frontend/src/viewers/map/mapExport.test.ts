import { describe, expect, it } from 'vitest'
import sample from '../../../../tests/test_map/layer_request.json'
import { importLayerRequest, layerRequest, mapRegistration, markerPositions, northFirst, terrainPixels } from './mapExport'

const terrain = {
  width: 4, height: 2, minM: -50, maxM: 150, seaLevelM: 50,
  elevation: new Float32Array([1, 1, 1, 0, 1, 1, 1, 0.5]),
}

describe('global map layer export', () => {
  const target = { world: 'example', planet: 'planet1', branch: null }
  const load = (value: unknown) => importLayerRequest(value, target, null, () => true)

  it('writes the same request consumed by the CLI, preserving order and requiring renderer consent', () => {
    expect(layerRequest(target, 1024, ['temperature', 'terrain'], null)).toEqual(sample)
    const selection = { width: 1024, ids: ['temperature', 'terrain'], changed: false }
    expect(load(sample)).toEqual(selection)
    const request = { ...sample, layers: sample.layers.map(item => ({ ...item, render: 'mesh' })) }
    expect(load({ schema: 'map-layers-v1', request })).toEqual({ ...selection, changed: true })
  })

  it('rejects incompatible requests without dropping layers or silently changing the date', () => {
    const first = sample.layers[0]
    for (const fields of [
      { schema: 'unknown' }, { graticule_deg: 30 }, { branch: 'other' }, { width: 4096 },
      { registration: 'edge' }, { layers: [first, first] }, { layers: [] }, { path: 'out' },
      { layers: [{ ...first, render: 'unknown' }] }, { layers: [{ ...first, id: 'koppen' }] },
    ]) expect(load({ ...sample, ...fields })).toHaveProperty('error')
    expect(importLayerRequest(sample, target, null, id => id !== 'terrain')).toMatchObject({ error: 'unavailable' })
    const july = layerRequest(target, 2048, ['terrain', 'precipitation'], 7)
    expect(july.layers.map(l => l.month)).toEqual([null, 7])
    expect(load(july)).toMatchObject({ error: 'wrongMonth' })
    expect(importLayerRequest(july, target, 7, () => true)).toHaveProperty('changed', false)
  })

  it('registers pixel centers and wraps settlement markers without duplicating interior points', () => {
    expect(mapRegistration(360).pixel_center_deg).toEqual({ x0: -179.5, y0: 89.5, dx: 1, dy: -1 })
    expect(markerPositions(180, 90, 360, 2)).toEqual([{ x: 0, y: 0 }, { x: 360, y: 0 }])
    expect(markerPositions(179, -89, 360, 2)).toEqual([{ x: 359, y: 179 }, { x: -1, y: 179 }])
    expect(markerPositions(0, 0, 360, 2)).toEqual([{ x: 180, y: 90 }])
  })

  it('matches the land mask and traces shore only on land, including at the seam', () => {
    const alpha = (id: 'landsea' | 'coast' | 'terrain') =>
      Array.from(terrainPixels(id, terrain, 4).filter((_, i) => i % 4 === 3))
    expect(alpha('landsea')).toEqual([255, 255, 255, 0, 255, 255, 255, 0])
    expect(alpha('coast')).toEqual([255, 0, 255, 0, 255, 0, 255, 0])
    expect(alpha('terrain')).toEqual(Array(8).fill(255))
  })

  it('flips GPU rows without mirroring longitude or changing the source texture', () => {
    const data = Uint8Array.from({ length: 16 }, (_, i) => i)
    expect([...northFirst({ width: 2, height: 2, data })]).toEqual([...data.slice(8), ...data.slice(0, 8)])
    expect(data[0]).toBe(0)
  })
})
