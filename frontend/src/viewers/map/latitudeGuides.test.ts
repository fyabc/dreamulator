import { expect, it } from 'vitest'
import { latitudeGuides } from './latitudeGuides'

it('shows seasonal parallels at the selected body’s declination limits', () => {
  const lines = latitudeGuides(19.9)
  expect(lines.filter(l => l.kind === 'tropic').map(l => l.lat)).toEqual([-19.9, 19.9])
  expect(lines.filter(l => l.kind === 'polar').map(l => l.lat)).toEqual([-70.1, 70.1])
  expect(lines.filter(l => l.kind === 'equator')).toHaveLength(1)
  expect(lines.find(l => l.kind === 'tropic')!.dash).toBeGreaterThan(lines.find(l => l.kind === 'polar')!.dash)
})

it('replaces coincident parallels and allows the polar circles inside the tropics', () => {
  const lines = latitudeGuides(60)
  expect(lines).toHaveLength(5)
  expect(lines.find(l => l.lat === 30)?.kind).toBe('polar')
  expect(lines.find(l => l.lat === 60)?.kind).toBe('tropic')
  expect(latitudeGuides(120)).toEqual(lines)
  expect(latitudeGuides(45).filter(l => l.kind === 'both').map(l => l.lat)).toEqual([-45, 45])
})

it.each([0, 90, 180, NaN])('does not draw degenerate parallels for %s°', tilt => {
  const lines = latitudeGuides(tilt)
  expect(lines.map(l => l.lat)).toEqual([-60, -30, 0, 30, 60])
  expect(lines.every(l => !l.dash)).toBe(true)
})
