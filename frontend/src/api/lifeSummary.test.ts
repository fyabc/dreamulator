import { expect, it } from 'vitest'
import { checkedSummary, type EcologySummary } from './lifeSummary'

it('keeps missing exports, unbuilt layers, zero results and damaged data distinct', () => {
  const empty: EcologySummary = {
    planet: { id: 'moon' }, provinces: null, land_cells: 0, biomes: {}, npp: 0, basis: 'cells',
  }
  expect(checkedSummary(undefined, 'ecology')).toBeUndefined()
  expect(checkedSummary(null, 'ecology')).toBeNull()
  expect(checkedSummary(empty, 'ecology')).toBe(empty)
  expect(checkedSummary(empty, 'civilization')).toEqual({ error: true })
  expect(checkedSummary({ ...empty, biomes: { ice: -4 } }, 'ecology')).toEqual({ error: true })
  expect(checkedSummary({ ...empty, planet: null } as unknown as EcologySummary, 'ecology')).toEqual({ error: true })
})

it('distinguishes residents from capacity and accepts older settlement-only summaries', () => {
  const old = {
    planet: { id: 'moon' }, population: 21, tiers: { town: 1 }, districts: null, regions: null, largest: [],
  }
  expect(checkedSummary(old, 'civilization')).toBe(old)
  const full = { ...old, supported_population: 158, capacity: 192 }
  expect(checkedSummary(full, 'civilization')).toBe(full)
  expect(checkedSummary({ ...full, capacity: 157 }, 'civilization')).toEqual({ error: true })
  expect(checkedSummary({ ...full, supported_population: 20 }, 'civilization')).toEqual({ error: true })
})
