import { expect, it } from 'vitest'
import type { CityCatalogEntry } from '../../api/city'
import type { SettlementDocument, SettlementRecord, SettlementTier } from '../../api/settlements'
import { guidance, markerAt, navigationPlaces, visibleMarkers } from './navigationModel'

const origin = { lat: 0, lon: 0 }
const city = {
  planet: 'moon', anchor: { ...origin, elevation_m: 800 }, city_radius_m: 750,
  settlement: { id: 'city', tier: 'town' },
} as CityCatalogEntry

function record(id: string, lon: number, tier: SettlementTier = 'metropolis') {
  return { id, lat: 0, lon, tier, population: 100, site: { elevation_m: 20 } } as SettlementRecord
}

function settlements(...rows: SettlementRecord[]) {
  return { planet: { id: 'moon' }, settlements: rows } as SettlementDocument
}

it('shows catalog anchors before loading the table, deduplicates by id and respects planet scope', () => {
  const data = settlements({ ...record('city', 25), name: 'Varen' }, record('plain', 10))
  expect(navigationPlaces('moon', [city])).toMatchObject([{ ...origin, city: true, heightM: 800 }])
  expect(navigationPlaces('moon', [city], data)).toMatchObject([
    { id: 'city', city: true, lon: 0, name: 'Varen' }, { id: 'plain', city: false, lon: 10 },
  ])
  expect(navigationPlaces('other', [city], data)).toEqual([])
})

it('keeps planned cities first, hides the far side and adds villages when zooming in', () => {
  const places = navigationPlaces('moon', [city], settlements(
    record('near', 1), record('far', 180), record('small', 5, 'village'),
  ))
  const draw = (x: number) => visibleMarkers(places, { x, y: 0, z: 0 }, 1, 400, 200,
    place => ({ x: place.id === 'small' ? 380 : place.id === 'far' ? 215 : 80, y: 100 }), () => 90)
  expect(draw(4).map(m => m.place.id)).toEqual(['city'])
  const close = draw(1.2)
  expect(close.map(m => m.place.id)).toEqual(['city', 'small'])
  expect(markerAt(close, 80, 100)?.id).toBe('city')
  expect(markerAt(close, 320, 100)?.id).toBe('small')
  expect(markerAt(close, 200, 100)).toBeUndefined()
})

it('flips labels away from controls and omits them when the anchor is covered', () => {
  const places = navigationPlaces('moon', [city])
  const controls = [{ left: 200, right: 350, top: 10, bottom: 70 }]
  const draw = (x: number) => visibleMarkers(places, { x: 2, y: 0, z: 0 }, 1, 400, 200,
    () => ({ x, y: 50 }), () => 90, controls)
  const flipped = draw(175)
  expect(flipped[0].left).toBe(95)
  expect(markerAt(flipped, 105, 50)?.id).toBe('city')
  expect(draw(235)).toEqual([])
})

it('reserves separate touch targets without enlarging mouse hit boxes', () => {
  const places = navigationPlaces('moon', [city], settlements(record('near', 1)))
  const draw = (touch: boolean) => visibleMarkers(places, { x: 2, y: 0, z: 0 }, 1, 400, 200,
    place => ({ x: 60, y: place.city ? 60 : 96 }), () => 90, [], touch)
  expect(draw(false)).toHaveLength(2)
  const markers = draw(true)
  expect(markers).toHaveLength(1)
  expect(markerAt(markers, 60, 80)).toBeUndefined()
  expect(markerAt(markers, 60, 80, true)?.id).toBe('city')
  expect(markerAt(markers, 60, 85, true)).toBeUndefined()
})

it('measures on the current sphere and points across the date line relative to heading', () => {
  const result = guidance({ lat: 0, lon: 179 }, { lat: 0, lon: -179 }, 1000, 120)
  expect(result.km).toBeCloseTo(Math.PI * 1000 / 90)
  expect(result.bearing).toBeCloseTo(90)
  expect(result.relative).toBeCloseTo(330)
})

it('keeps a polar bearing and avoids arbitrary arrows directly above or opposite the target', () => {
  const polar = guidance({ lat: 89.99, lon: 0 }, { lat: 89.99, lon: 180 }, 6000, 0)
  expect(polar.km).toBeCloseTo(Math.PI * 6000 / 9000)
  expect(polar.bearing).toBeCloseTo(0)
  expect(guidance(origin, origin, 6000, 0)).toEqual({ km: 0, bearing: null, relative: null })
  const opposite = guidance(origin, { lat: 0, lon: 180 }, 6000, 100)
  expect(opposite.km).toBeCloseTo(Math.PI * 6000)
  expect(opposite.relative).toBeNull()
})

it('measures catalog anchors by settlement tier and keeps a larger metropolis hit target', () => {
  const places = navigationPlaces('moon', [city], settlements(record('city', 0), record('town', 1, 'town')))
  expect(places[0]).toMatchObject({ city: true, tier: 'metropolis' })
  const markers = visibleMarkers(places, { x: 1.3, y: 0, z: 0 }, 1, 400, 200,
    place => ({ x: place.city ? 60 : 250, y: 60 }), () => 90)
  expect(markerAt(markers, 100, 73)?.id).toBe('city')
  expect(markerAt(markers, 270, 73)).toBeUndefined()
  expect(markerAt(markers, 270, 73, true)?.id).toBe('town')
})

it('merges village labels and ranks without overwriting source settlements', () => {
  const doc = settlements(record('a', 0, 'hamlet'), record('b', 10, 'village'))
  const places = navigationPlaces('moon', [], doc)
  expect(places.map(p => p.tier)).toEqual(['village', 'village'])
  expect(places[0].rank).toBe(places[1].rank)
  expect(doc.settlements[0].tier).toBe('hamlet')
})
