import { describe, expect, it } from 'vitest'
import { selectExplorerCity } from './exploreCitySelection'

const radius = 6816.97
const degree = 180 / (Math.PI * radius)
const city = (settlement_key: string, km: number, planet = 'home') => ({
  settlement_key, planet, anchor: { lat: 0, lon: km * degree },
})
const entries = [city('A', 0), city('B', 100)]
const camera = (km: number, altKm = 1) => ({ lat: 0, lon: km * degree, altKm })
const follow = (km: number, previous = '', altKm = 1) =>
  selectExplorerCity(entries, 'home', radius, camera(km, altKm), previous)

describe('explorer city selection', () => {
  it('releases the entry city, selects another and returns without pinning the entry', () => {
    expect(follow(27, 'A')).toBe('A')
    expect(follow(31, 'A')).toBe('')
    expect(follow(27)).toBe('')
    expect(follow(24)).toBe('A')
    expect(follow(100, 'A')).toBe('B')
    expect(follow(0, 'B')).toBe('A')
  })

  it('drops a loaded city above the altitude limit and re-evaluates on descent', () => {
    expect(follow(0, 'A', 80.1)).toBe('')
    expect(follow(100, '', 80)).toBe('B')
  })

  it('uses the active planet radius and wraps longitude across the date line', () => {
    const nearLine = [{ settlement_key: 'A', anchor: { lat: 0, lon: 179.9 } }]
    const view = { lat: 0, lon: -179.9, altKm: 2 }
    expect(selectExplorerCity(nearLine, 'home', 6000, view, '')).toBe('A')
    expect(selectExplorerCity(nearLine, 'home', 8000, view, '')).toBe('')
  })

  it('ignores unrelated planets, missing coordinates and removed plans', () => {
    const catalog = [city('far', 0, 'other'), { settlement_key: 'missing' }, city('here', 10)]
    expect(selectExplorerCity(catalog, 'home', radius, camera(0), 'far')).toBe('here')
    expect(selectExplorerCity([], 'home', radius, camera(0), 'A')).toBe('')
  })

  it('does not oscillate around the midpoint between neighbouring cities', () => {
    const nearby = [city('A', 0), city('B', 10)]
    const pick = (km: number, current: string) =>
      selectExplorerCity(nearby, 'home', radius, camera(km), current)
    expect(pick(5.1, '')).toBe('B')
    expect(pick(5.1, 'A')).toBe('A')
    expect(pick(4.9, 'B')).toBe('B')
    expect(pick(8, 'A')).toBe('B')
    expect(pick(1, 'B')).toBe('A')
  })
})
