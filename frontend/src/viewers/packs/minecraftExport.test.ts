import { expect, it } from 'vitest'
import type { CityCatalogEntry } from '../../api/city'
import { blockDimensions, climatePlanes, cityCentre, inFrame, type CityCut } from './minecraftExport'

const frame = { centerLat: 8, centerLon: 179, radiusKm: 6371, extentKmX: 100, extentKmY: 60 }

it('rounds to whole chunks without dropping the last rows of a selection', () => {
  const { width, height, dx, dy } = blockDimensions(frame, 512)
  expect([width, height]).toEqual([512, 304])
  expect(dx * width).toBeCloseTo(100000)
  expect(dy * height).toBeCloseTo(60000)
  expect(blockDimensions({ ...frame, extentKmX: 12000 }, 256).height).toBe(0)
  expect(blockDimensions({ ...frame, extentKmY: 200 }, 1024).width).toBe(512)
})

it('samples only the selected centre of the north-up climate context', () => {
  const source = {
    climateFrame: { ...frame, extentKmX: 200, extentKmY: 120 },
    climateSize: [4, 4] as [number, number],
    climate: { temperature_mean_c: Array.from({ length: 16 }, (_, i) => i),
      precipitation_total_mm: Array(16).fill(500), precipitation_cv_pct: [], temperature_std_c: [] },
  }
  const { temperature, rain } = climatePlanes(source, frame, 2, 2)
  expect([...temperature]).toEqual([5, 6, 9, 10])
  expect([...rain]).toEqual([500, 500, 500, 500])
  expect(() => climatePlanes(source, { ...frame, centerLon: -30 }, 2, 2)).toThrow()
})

it('keeps a city cut inside registered pixel centres on both axes', () => {
  const cut = { plan: { anchor: { pixel: [20, 24] } },
    sheet: { frame: { extentKmX: 0.64, extentKmY: 0.64 }, raster: { width: 64, height: 32 } } } as unknown as CityCut
  expect(cityCentre(cut, 256, -400, 500)).toEqual({ east: -72, north: 352 })
  expect(cityCentre(cut, 256, 600, -400)).toEqual({ east: 302, north: -12 })
  expect(cityCentre(cut, 1024)).toBeNull()
})

it('selects nearby city anchors across the antimeridian', () => {
  const at = (lon: number) => ({ anchor: { lat: 8, lon } }) as CityCatalogEntry
  expect(inFrame(at(-179.9), { ...frame, centerLon: 179.9 })).toBe(true)
  expect(inFrame(at(-170), frame)).toBe(false)
  expect(inFrame({} as CityCatalogEntry, frame)).toBe(false)
})
