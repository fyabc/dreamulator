import { describe, expect, it } from 'vitest'
import { Vector3 } from 'three'
import { zlibSync } from 'fflate'
import { solarZenithCos, sunDirection } from '../utils/solar'
import { lightGeometry } from './nightLights'
import { nightPattern, type NightSource } from './nightPattern'
import { lonLatToGlobePosition } from './utils/globeCoords'

const source: NightSource = {
  sites: [
    { id: 'capital', lon: 0, lat: 0, population: 120000 },
    { id: 'city', lon: 23.91, lat: 7.29, population: 41250 },
    { id: 'town', lon: -151, lat: -45, population: 3500 },
    { id: 'village', lon: 179.99, lat: 81, population: 90 },
    { id: 'south', lon: -179.99, lat: -81, population: 90 },
  ],
  radiusKm: 6371,
}

describe('settlement lights', () => {
  it.each([[0, 0], [180, 0], [90, 23.4], [351, -19.9]])(
    'agrees with geographic day and night at solar longitude %i and declination %f',
    (lon, dec) => {
      const sun = new Vector3(...sunDirection(lon, dec))
      const pattern = nightPattern(source)
      for (const globe of [false, true]) {
        const geometry = lightGeometry(pattern, globe)
        source.sites.forEach((site, i) => {
          const p = new Vector3().fromBufferAttribute(geometry.getAttribute('position'), i)
          const surface = new Vector3(...lonLatToGlobePosition({ lon: p.x, lat: p.y }, 1))
          expect(surface.dot(sun)).toBeCloseTo(solarZenithCos(site.lat, site.lon, dec, lon), 6)
          expect(p.z).toBeGreaterThan(0)
          if (i > 0) expect(p.z).toBeLessThanOrEqual(pattern[(i-1)*4+2])
        })
        geometry.dispose()
      }
    },
  )

  it('keeps villages faint and draws stable multi-centre districts at large cities', () => {
    const pattern = nightPattern(source)
    expect(pattern).toEqual(nightPattern({ ...source, sites: [...source.sites] }))
    expect(pattern.length).toBeGreaterThan(400)
    expect(pattern[2]).toBeGreaterThan(100 * pattern[14])
    const village = { ...source, sites: [source.sites[3]] }
    expect(nightPattern(village)).toHaveLength(4)
    expect(nightPattern({ ...source, sites: [] })).toHaveLength(0)
  })

  it('samples the short side of the date line and leaves local paths dark', () => {
    const roads: NonNullable<NightSource['roads']> = {
      nodes: [[179, 20], [-179, 20], [0, 40], [1, 40]],
      segments: [[0, 1, 2], [2, 3, 0]],
    }
    const marks = nightPattern({ ...source, sites: [], roads })
    expect(marks.length).toBeGreaterThan(40)
    for (let i = 0; i < marks.length; i += 4) {
      expect(Math.abs(marks[i])).toBeGreaterThan(178)
      expect(Math.abs(marks[i])).toBeLessThanOrEqual(180)
    }
  })

  it('masks ocean and inland water across city and road marks', () => {
    const roads: NonNullable<NightSource['roads']> = { nodes: [[0,0],[3,1]], segments: [[0,1,2]] }
    const water: NightSource['water'] = {
      projection: 'equirectangular', width: 4, height: 2, schema: 'siting-water-v1',
      frames: null, revision: null, sha256: '', stale: false,
      zlib_base64: btoa(String.fromCharCode(...zlibSync(new Uint8Array([0x55, 0xaa])))),
    }
    expect(nightPattern({ ...source, roads, water })).toHaveLength(0)
  })
})
