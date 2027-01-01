import { describe, expect, it } from 'vitest'
import { displayPlace, displaySettlements, transcribePlace } from './placeNames'
import { findSettlements, type SettlementDocument } from './settlements'

describe('settlement labels', () => {
  it('respects regional word shapes and keeps identifiers and unsupported names intact', () => {
    expect(transcribePlace('Honagard', 'fjord')).toBe('霍纳加德')
    expect(transcribePlace('Lakinoa', 'reef')).toBe('拉基诺阿')
    expect(transcribePlace('Marano', 'valley')).toBe('马拉诺')
    expect(transcribePlace('Karun', 'steppe')).toBe('卡伦')
    expect(transcribePlace('Brynwyn', 'grove')).toBe('布林温')
    expect(transcribePlace('荆平', 'han')).toBe('荆平')
    expect(transcribePlace('Vik·s123abc', 'fjord')).toBe('维克·s123abc')
    expect(transcribePlace('Île du Nord')).toBe('Île du Nord')
    expect(transcribePlace('Talima')).toBe('塔利马')
  })

  it('can search all spellings in every mode and preserves duplicate names and source records', () => {
    const doc = { naming: { regions: [{ center_id: 'c', tradition: 'fjord' }] }, settlements: [
      { name: 'Honagard', name_zh: '荆平', id: 'civ/settlement/A', naming_center_id: 'c', population: 5 },
      { name: '荆平', id: 'civ/settlement/B', population: 2 },
    ] } as SettlementDocument
    for (const mode of ['original', 'zh', 'en'] as const) {
      const rows = displaySettlements(doc, mode).settlements
      expect(rows.map(r => r.name)).toEqual([
        mode === 'zh' ? '荆平' : 'Honagard', mode === 'en' ? 'Jingping' : '荆平',
      ])
      expect(findSettlements(rows, 'Jingping')).toEqual([rows[1]])
      expect(findSettlements(rows, '荆平')).toEqual(rows)
      expect(findSettlements(rows, '霍纳加德')).toEqual([rows[0]])
      expect(findSettlements(rows, 'honagard')).toEqual([rows[0]])
    }
    expect(displayPlace({ name: 'Honagard', tradition: 'fjord' }, 'zh').name).toBe('霍纳加德')
    expect(displayPlace({ name: '长安·s123' }, 'en').name).toBe("Chang'an·s123")
    expect(displayPlace({ name: '雾隐' }, 'en').name).toBe('雾隐')
    expect(doc.settlements[0].name).toBe('Honagard')
  })
})
