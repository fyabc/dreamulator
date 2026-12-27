import { describe, expect, it } from 'vitest'
import catalog from '@dreamulator/layer-export'
import { traceShore } from '../map/terrainBuffers'
import { kmToLonLat } from './packCoords'
import {
  loadRegionRequest, regionDimensions, regionLayers, regionPoint, regionRegistration, regionRequest,
} from './regionExport'

const frame = { centerLat: 15, centerLon: 179, extentKmX: 2000, extentKmY: 1000, radiusKm: 6371 }
const origin = { world: 'test', planet: 'planet', branch: null, source: 'static', elevation_source: 'truth' } as const

describe('region layer export', () => {
  it('keeps the north-west pixel centre and crosses the date line', () => {
    const { width, height, pixel_center_km: grid } = regionRegistration(frame, 1024)
    expect([width, height]).toEqual([1024, 512])
    const nw = regionPoint(kmToLonLat(grid.x0, grid.y0, frame), frame, width, height)
    expect(nw.x).toBeCloseTo(0.5)
    expect(nw.y).toBeCloseTo(0.5)
    expect(regionPoint({ lat: 15, lon: -179 }, frame, width, height).x).toBeGreaterThan(512)
    expect(regionDimensions({ ...frame, extentKmX: 500 }, 512)).toEqual({ width: 256, height: 512 })
  })

  it('registers polar markers in the same projection', () => {
    const polar = { ...frame, centerLat: 89, projection: 'azimuthal_equidistant' } as const
    const point = regionPoint(kmToLonLat(250, 250, polar), polar, 1024, 512)
    expect(point.x).toBeCloseTo(640)
    expect(point.y).toBeCloseTo(128)
  })

  it('does not invent coastal pixels by wrapping opposite edges of the crop', () => {
    const pixels = new Uint8Array(12)
    traceShore(new Uint8Array([1, 1, 0]), 3, 1, pixels, 3, false)
    expect([pixels[3], pixels[7], pixels[11]]).toEqual([0, 255, 0])
    traceShore(new Uint8Array([1, 1, 0]), 3, 1, pixels, 3)
    expect(pixels[3]).toBe(255)
  })

  it('restores only available layers from a matching request or manifest', () => {
    const request = regionRequest(frame, origin, 1024, ['survey', 'legend'])
    const read = (raw: unknown) => loadRegionRequest(raw, frame, origin, regionLayers)
    const defaults = { ids: ['survey', 'legend'], size: 1024, shading: { hillshade_exaggeration: 1, contours: false } }
    expect(read(request)).toEqual(defaults)
    const { shading, ...legacy } = request
    expect(read(legacy)).toEqual(defaults)
    const strong = { hillshade_exaggeration: 10, contours: true }
    expect(read(regionRequest(frame, origin, 1024, ['survey', 'legend'], strong))).toEqual({ ...defaults, shading: strong })
    for (const factor of [0, 21, 2.5, NaN]) {
      expect(read({ ...request, shading: { ...shading, hillshade_exaggeration: factor } })).toBeNull()
    }
    expect(read({ ...request, shading: { ...shading, contours: 1 } })).toBeNull()
    expect(read({ schema: catalog.schema, request })).toEqual(read(request))
    expect(read({ ...request, center_lon: 0 })).toBeNull()
    expect(read({ ...request, elevation_source: 'other' })).toBeNull()
    expect(read({ ...request, width: 8192 })).toBeNull()
    expect(read({ ...request, layers: [{ id: 'temperature' }] })).toBeNull()
    expect(loadRegionRequest(request, frame, origin, ['survey'])).toBeNull()
    expect(regionLayers).toEqual(['survey', 'terrain', 'hillshade', 'contours', 'landsea', 'coast',
      'water', 'graticule', 'legend', 'settlements'])
  })
})
