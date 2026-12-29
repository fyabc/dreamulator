import { describe, expect, it } from 'vitest'
import type { SettlementDocument, SettlementRecord } from '../../api/settlements'
import { resolveSettlementDeepLink } from './useSettlementDeepLink'

const record = { id: 'civ/settlement/000001', lon: 10, lat: 20 } as SettlementRecord
const document = {
  schema: 'settlements-v3',
  planet: { id: 'planet_terra', name: 'Terra' },
  algorithm: { name: 'test', version: 1 },
  config: {},
  inputs: {},
  summary: {
    n_settlements: 1, total_population: 1, total_supported_population: 1,
    by_tier: {}, by_function: {}, excluded_candidates: {}, violations: 0,
  },
  settlements: [record],
} as SettlementDocument

describe('settlement deep link resolution', () => {
  it('releases selection immediately when the URL key and layer data disappear', () => {
    expect(resolveSettlementDeepLink(null, false, null)).toEqual({ state: 'empty' })
  })

  it('waits while the settlement document is still loading', () => {
    expect(resolveSettlementDeepLink(null, false, '000001')).toEqual({ state: 'wait' })
  })

  it('clears a query id once loading finishes without settlements', () => {
    expect(resolveSettlementDeepLink(null, true, '000001')).toEqual({ state: 'clear' })
  })

  it('selects known ids and rejects unknown ids after the document loads', () => {
    expect(resolveSettlementDeepLink(document, true, '000001')).toEqual({
      state: 'selected', record,
    })
    expect(resolveSettlementDeepLink(document, true, '999999')).toEqual({
      state: 'invalid',
    })
    expect(resolveSettlementDeepLink(document, true, null)).toEqual({ state: 'empty' })
  })
})
