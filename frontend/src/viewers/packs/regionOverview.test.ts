import { encode } from '@msgpack/msgpack'
import { gzipSync } from 'fflate'
import { expect, it } from 'vitest'
import { displayDepth } from './useRegionLod'
import { projectOverview, readOverview } from './regionOverview'

it('selects only available grades, with a dead zone in both directions', () => {
  expect([.01, .08, .2, 2].map(k => displayDepth(k, 3))).toEqual([3, 2, 1, 0])
  expect(displayDepth(.01, 1)).toBe(1)
  expect(displayDepth(.06, 3, 2)).toBe(2)
  expect(displayDepth(.06, 3, 3)).toBe(3)
  expect(displayDepth(.17, 3, 1)).toBe(1)
  expect(displayDepth(.19, 3, 2)).toBe(2)
  expect(displayDepth(1.5, 3, 1)).toBe(1)
  expect(displayDepth(1.5, 3, 0)).toBe(0)
})

it('keeps global lakes on their native faces and projects rivers across the date line', async () => {
  const normals = [[1,0,0], [0,1,0], [-1,0,0], [0,-1,0], [0,0,1], [0,0,-1]]
  const packet = {
    version: 1, parent: 'root', size: 2, radius: 6371,
    frames: normals.map((n, i) => [n, normals[i < 4 ? (i + 1) % 4 : 1], normals[i < 4 ? 5 : 0]]),
    lakes: new Uint8Array([0,0,15,0,15,0]),
    positions: new Uint8Array(new Float32Array([0,179.99,0,-179.99]).buffer),
    edges: new Uint8Array(new Uint32Array([0,1]).buffer),
    flow: new Uint8Array(new Float32Array([3]).buffer), regime: new Uint8Array([0]),
  }
  const buffer = () => gzipSync(encode(packet)).slice().buffer as ArrayBuffer
  const globe = await readOverview(buffer(), 'root', 6371)
  expect(globe.lakeAt(0, 180)).toBe(true)
  expect(globe.lakeAt(90, 0)).toBe(true)
  expect(globe.lakeAt(0, 0)).toBe(false)
  const map = projectOverview(globe, { centerLat: 0, centerLon: 180, projection: 'azimuthal_equidistant',
    radiusKm: 6371, extentKmX: 6, extentKmY: 4 })
  expect(map.xy[2] - map.xy[0]).toBeCloseTo(2.22, 1)
  await expect(readOverview(buffer(), 'stale', 6371)).rejects.toThrow()
  const extended = (width: number, end: number) => gzipSync(encode({ ...packet,
    lake_links: new Uint8Array(new Uint32Array([0, end]).buffer),
    lake_widths: new Uint8Array(new Float32Array([width]).buffer),
  })).slice().buffer as ArrayBuffer
  expect((await readOverview(extended(2, 1), 'root', 6371)).lakeWidths?.[0]).toBe(2)
  await expect(readOverview(extended(0, 1), 'root', 6371)).rejects.toThrow()
  await expect(readOverview(extended(2, 2), 'root', 6371)).rejects.toThrow()
  packet.edges[4] = 2
  await expect(readOverview(buffer(), 'root', 6371)).rejects.toThrow()
})
