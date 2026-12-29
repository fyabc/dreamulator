import { describe, expect, it, vi } from 'vitest'
import type { SkyEphemerisResult } from '../sky/types'
import { cityDaylight } from './useExploreSky'

const stars = [{ id: 'sun' }]
function sky(at: number, altitude: number, day: number | null = 4) {
  return { solar_day_days: day, at_days: at, targets: [
    { body_id: 'moon', altitude_deg: 90 }, { body_id: 'sun', altitude_deg: altitude },
  ] } as SkyEphemerisResult
}

describe('city arrival clock', () => {
  it('samples the local day, ignores moons and tolerates a failed sample', async () => {
    const sample = vi.fn(async (at: number) => {
      if (at === 1) throw new Error('unavailable')
      return sky(at, at === 2 ? 55 : 20)
    })
    expect((await cityDaylight(sky(0, -60), stars, sample)).at_days).toBe(2)
    expect(sample.mock.calls).toEqual([[1], [2], [3]])
  })
  it('keeps daytime or an unknown period without extra queries, and respects polar night', async () => {
    const sample = vi.fn(async (at: number) => sky(at, -5))
    for (const start of [sky(0, 20), sky(0, -30, null)]) expect(await cityDaylight(start, stars, sample)).toBe(start)
    expect(sample).not.toHaveBeenCalled()
    const night = sky(0, -40)
    expect(await cityDaylight(night, stars, sample)).toBe(night)
  })
})
