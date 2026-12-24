import { describe, expect, it } from 'vitest'
import { cityDisplayName } from './city'

describe('cityDisplayName', () => {
  it('prefers an authored name and falls back to tier label plus URL key', () => {
    const tierLabel = (tier: string) => ({ city: 'City', metropolis: 'Metropolis' })[tier] ?? tier
    expect(cityDisplayName({ id: 'civ/settlement/050088', name: '海港城', tier: 'city' }, tierLabel)).toBe('海港城')
    expect(cityDisplayName({ id: 'civ/settlement/050088', name: null, tier: 'metropolis' }, tierLabel)).toBe('Metropolis050088')
  })
})
