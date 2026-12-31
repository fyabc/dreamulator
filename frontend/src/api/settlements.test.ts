import { describe, expect, it } from 'vitest'
import { entityUrlKey } from './entityId'
import { findSettlements, settlementDisplayCounts, settlementDisplayName, settlementUrlKey, type SettlementRecord } from './settlements'

describe('entity URL keys and settlement display names', () => {
  it('locates supplied and generated names or stable ID keys without hiding duplicates', () => {
    const rows = ['Varenia', 'Varen', 'Varen', '青松湾'].map((name, i) =>
      ({ name, id: 'civ/settlement/05008' + i, population: 5 - i }) as SettlementRecord)
    expect(findSettlements(rows, ' varen ')).toEqual([rows[1], rows[2], rows[0]])
    expect(findSettlements(rows, '050083')).toEqual([rows[3]])
    expect(findSettlements(rows, '松')).toEqual([rows[3]])
    expect(findSettlements(rows, rows[0].id)).toEqual([rows[0]])
    expect(findSettlements(rows, '   ')).toEqual([])
  })

  it('uses the final slash-delimited segment as URL key', () => {
    expect(entityUrlKey('civ/settlement/050088')).toBe('050088')
    expect(entityUrlKey('planet_earth')).toBe('planet_earth')
    expect(settlementUrlKey('civ/settlement/050088')).toBe('050088')
  })

  it('prefers the author name and falls back to tier label plus URL key', () => {
    const tierLabel = (tier: string) => ({ town: '镇', city: '城市' })[tier] ?? tier
    expect(settlementDisplayName(
      { id: 'civ/settlement/050088', name: '海港城', tier: 'city' }, tierLabel,
    )).toBe('海港城')
    expect(settlementDisplayName(
      { id: 'civ/settlement/050088', name: null, tier: 'city' }, tierLabel,
    )).toBe('城市050088')
    expect(settlementDisplayName(
      { id: 'civ/settlement/050088', name: '  ', tier: 'town' }, tierLabel,
    )).toBe('镇050088')
  })
})

it('combines villages once in the overview and in fallback names', () => {
  expect(settlementDisplayCounts({ village: 957, hamlet: 796, town: 2971, city: 1097, metropolis: 98 }))
    .toEqual({ village: 1753, town: 2971, city: 1097, metropolis: 98 })
  expect(settlementDisplayCounts({ hamlet: 4 }).village).toBe(4)
  expect(settlementDisplayCounts({ village: 7 }).village).toBe(7)
  expect(settlementDisplayName({ id: 'civ/settlement/3', tier: 'hamlet' }, tier => tier)).toBe('village3')
})
