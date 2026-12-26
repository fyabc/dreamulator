import { describe, expect, it } from 'vitest'
import { initialScenario, migrationGraph, solveMigration, type Scenario } from './migration'
import type { VoronoiCell } from './types'

// On this test planet a degree along the equator is one kilometre.
function cell(lon: number, neighbors: number[], fields: Partial<VoronoiCell> = {}) {
  return { lon, lat: 0, neighbors, water_class: 'land', elevation: 0, area_km2: 1,
    habitability_score: 100, npp_gc_m2_yr: 500, ...fields } as VoronoiCell
}
function run(cells: VoronoiCell[], patch: Partial<Scenario> = {}) {
  return solveMigration(migrationGraph(cells, 180 / Math.PI, 0), {
    ...initialScenario, origins: [{ id: 0, year: 0 }], ...patch,
  })
}

describe('migration front', () => {
  const ocean = { water_class: 'ocean' }
  const islands = [
    cell(178, [1]), cell(179, [0, 2]), cell(180, [1, 3], ocean),
    cell(-179, [2, 4]), cell(-177, [3, 5], ocean), cell(-175, [4], { area_km2: 3 }),
  ]
  const stages = [{ year: 10, rangeKm: 2.5 }, { year: 50, rangeKm: 4.5 }]
  it('waits at each coast, crosses the date line and counts only reached land area', () => {
    const r = run(islands, { stages })
    expect(r.year[1]).toBeCloseTo(1)
    expect(r.year[3]).toBeCloseTo(12)
    expect(r.year[5]).toBeCloseTo(54)
    expect(r.year[2]).toBe(Infinity)
    expect([...r.sea]).toEqual([0, 0, 0, 1, 0, 1])
    expect(r.covered[2]).toBeCloseTo(0.5)
    expect(r.covered[3]).toBe(1)
  })
  it('sails immediately when late and never unlocks a disabled stage', () => {
    const r = run(islands, { stages: stages.slice(0, 1), origins: [{ id: 0, year: 20 }] })
    expect(r.year[3]).toBeCloseTo(23)
    expect(r.year[5]).toBe(Infinity)
    expect(run(islands, { stages: [] }).year[3]).toBe(Infinity)
  })
  it('cannot sail between lake shores or shortcut an existing land connection', () => {
    for (const water of [{ is_lake: true }, { water_class: 'lake' }]) {
      expect(run([cell(0, [1]), cell(1, [0, 2], water), cell(2, [1])]).year[2]).toBe(Infinity)
    }
    const r = run([cell(0, [1, 3]), cell(90, [0, 2]), cell(1, [1, 3]), cell(0, [0, 2], ocean)],
      { stages: [{ year: 0, rangeKm: 5 }] })
    expect(r.year[2]).toBeCloseTo(179)
  })
  it('prefers a longer hospitable route and can recover the distance-only baseline', () => {
    for (const stress of [{ habitability_score: 0 }, { npp_gc_m2_yr: 0 }, { elevation: 1000 }]) {
      const cells = [cell(0, [1, 2]), cell(1, [0, 3], stress), cell(1, [0, 3], { lat: 0.8 }), cell(2, [1, 2])]
      expect(run(cells).prev[3]).toBe(2)
      expect(run(cells, { environment: false }).prev[3]).toBe(1)
    }
  })
  it('reports missing fields and treats them as neutral', () => {
    const r = run([cell(0, [1]), cell(2, [0], { habitability_score: null, npp_gc_m2_yr: null })])
    expect([r.missingClimate, r.missingNpp]).toEqual([1, 1])
    expect(r.year[1]).toBeCloseTo(2)
  })
  it('uses the earliest source even at a later proposed origin', () => {
    const cells = [cell(0, [1]), cell(2, [0, 2]), cell(3, [1])]
    const trial = (year: number) => run(cells, { origins: [{ id: 0, year: 0 }, { id: 2, year }], speedKmYr: 2 })
    expect([...trial(0).owner]).toEqual([0, 1, 1])
    expect([...trial(4).owner]).toEqual([0, 0, 0])
    expect(trial(4).year[2]).toBeCloseTo(1.5)
  })
})
