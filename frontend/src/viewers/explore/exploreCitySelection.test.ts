import { describe, expect, it } from 'vitest'
import type { CityCatalogEntry, CityPlan } from '../../api/city'
import { rankedFlights, cityWindows, compatibleCityPlan, selectExplorerCity } from './exploreCitySelection'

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

describe('joint city windows', () => {
  const tile = { parent: 'root', pair: 'pair', window: 'window', tier_id: '30m' }
  const row = {
    tier: '30m', requested_tier: '30m', fallback: null, pair: tile.pair,
    view: { lat: 0, lon: 0, span_km: 6, span_km_y: 6 },
  }
  const catalog = { ...city('A', 0), tile, settlement_id: 'A', content_sha256: 'plan' } as CityCatalogEntry
  const plan = {
    settlement_id: 'A', content_sha256: 'plan', tile: { ...tile, sha256: tile.window },
    hydrology: { source: 'joint-window', water_mode: 'strict', strict_verified: true },
  } as CityPlan

  it('preserves other cities when prioritising the entry city', () => {
    const other = { ...catalog, settlement_key: 'B', tile: { ...tile, window: 'other' } }
    const directory = { planet: 'home', parent: 'root', windows: { window: row, other: row } }
    const priorities = cityWindows([other, catalog], directory, 'A')
    expect(priorities.get('window')).toBeGreaterThan(priorities.get('other')!)
    expect(priorities.get('other')).toBeGreaterThan(0)
    expect(cityWindows([catalog], { ...directory, parent: 'elsewhere' }).size).toBe(0)
  })

  it('matches simple plans without treating them as strictly verified', () => {
    const simple = { ...row, water_mode: 'simple' as const, strict_verified: false as const }
    const simplePlan = { ...plan, hydrology: { ...plan.hydrology, water_mode: 'simple', strict_verified: false } } as CityPlan
    expect(cityWindows([catalog], { planet: 'home', parent: 'root', windows: { window: simple } }).has('window')).toBe(true)
    expect(compatibleCityPlan(simplePlan, catalog, 'root', simple)).toBe(true)
    expect(compatibleCityPlan(simplePlan, catalog, 'root', row)).toBe(false)
    expect(compatibleCityPlan(plan, catalog, 'root', simple)).toBe(false)
    expect(compatibleCityPlan(simplePlan, catalog, 'root', { ...simple, water_mode: 'display' })).toBe(false)
    expect(compatibleCityPlan(simplePlan, catalog, 'root', { ...simple, fallback: '90m' })).toBe(false)
  })

  it('requires a matching window, plan and catalog; permits legacy plans', () => {
    expect(compatibleCityPlan(plan, catalog, 'root', row)).toBe(true)
    expect(compatibleCityPlan({ tile: {} } as CityPlan, undefined, undefined, undefined)).toBe(true)
    expect(compatibleCityPlan(plan, catalog, 'root', undefined)).toBe(false)
    expect(compatibleCityPlan(plan, catalog, 'wrong', row)).toBe(false)
    expect(compatibleCityPlan(plan, { ...catalog, content_sha256: 'old' }, 'root', row)).toBe(false)
    expect(compatibleCityPlan(plan, { ...catalog, tile: { ...tile, window: 'old' } }, 'root', row)).toBe(false)
    for (const mismatch of [
      { pair: 'other' }, { tier: '90m' }, { requested_tier: '90m' }, { fallback: '90m' },
      { water_mode: 'simple' as const }, { water_mode: 'display' as const }, { strict_verified: false as const },
    ]) {
      expect(compatibleCityPlan(plan, catalog, 'root', { ...row, ...mismatch })).toBe(false)
    }
  })
})

it('retains broader coverage and honours pinned, disabled and missing versions', () => {
  const row = (tier: string, span: number) => ({
    tier, requested_tier: tier, fallback: null, view: { lat: 0, lon: 0, span_km: span, span_km_y: span },
  })
  const windows = { coarse: row('720m', 23), b: row('90m', 3), a: row('90m', 3),
    wide: row('90m', 6), rejected: { ...row('30m', 1), fallback: 'missing' } }
  const directory = { planet: 'home', parent: 'root', windows }
  const select = (request: string | null) => rankedFlights(directory, request).map(w => w.digest)
  expect(select(null)).toEqual(['a', 'b', 'wide', 'coarse'])
  expect(select('coarse')).toEqual(['coarse'])
  expect(select('missing')).toEqual([])
  expect(select('off')).toEqual([])
})
