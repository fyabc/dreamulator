import { describe, expect, it } from 'vitest'
import { entityUrlKey } from './entityId'
import { settlementDisplayName, settlementUrlKey } from './settlements'

describe('entity URL keys and settlement display names', () => {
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
