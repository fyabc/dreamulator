import { describe, expect, it } from 'vitest'
import { astronomyTree, inputCatalog, selectEntry } from './astronomyModel'
import { subjectMode } from './subjectMode'

describe('subject reading mode', () => {
  it('opens results first and respects direct article links and explicit preferences', () => {
    const files = ['overview.md', 'orbits.md']
    expect(subjectMode(files, null, false, true)).toBe(false)
    expect(subjectMode(files, 'orbits.md', false, true)).toBe(true)
    expect(subjectMode(files, 'deleted.md', false, true)).toBe(false)
    expect(subjectMode(files, null, true, true)).toBe(true)
    expect(subjectMode([], 'orbits.md', true, true)).toBe(false)
    expect(subjectMode(files, null, false, false)).toBe(true)
  })
})

describe('astronomy overview', () => {
  it('uses the hierarchy, not file order or the composition of a moon', () => {
    const entries = astronomyTree({
      stars: [{ id: 'a' }, { id: 'b' }],
      bodies: [
        { id: 'sat', parent_id: 'giant', body_type: 'ocean_world' },
        { id: 'minor', parent_id: 'b', body_type: 'asteroid_belt' },
        { id: 'giant', parent_id: 'a' },
      ],
    })
    expect(entries.map(e => [e.id, e.kind, e.depth])).toEqual([
      ['a', 'star', 0], ['giant', 'planet', 1], ['sat', 'moon', 2],
      ['b', 'star', 0], ['minor', 'other', 1],
    ])
    expect(selectEntry(entries, undefined, 'sat')?.id).toBe('sat')
    expect(selectEntry(entries, 'b', 'sat')?.id).toBe('b')
    expect(selectEntry(entries, 'stale', 'missing')?.id).toBe('giant')
    expect(selectEntry([])).toBeUndefined()
  })

  it('keeps orphaned and cyclic entries accessible exactly once', () => {
    const entries = astronomyTree({ bodies: [
      { id: 'free', parent_id: 'absent' }, { id: 'x', parent_id: 'y' }, { id: 'y', parent_id: 'x' },
    ] })
    expect(entries.map(e => e.id)).toEqual(['free', 'x', 'y'])
  })

  it('only shows available data before build and prioritizes formal planetary inputs', () => {
    const data = inputCatalog({
      stars: [{ id: 'star', mass: .5 }],
      orbits: [{ body_id: 'p', parent_id: 'star' }, { body_id: 'm', parent_id: 'p' }],
      bodies: [{ id: 'm', mass_earth: 2 }, { id: 'p', name: 'Primary', radius_km: 9000 }],
    }, [{ id: 'm', name: 'Target', mass: 1, axial_tilt_deg: 0 }])
    expect(data.target_body_id).toBe('m')
    expect(data.stars?.[0].luminosity_sol).toBeUndefined()
    expect(data.bodies?.[0].physical?.radius_km).toBe(9000)
    expect(data.bodies?.[1].physical).toMatchObject({ mass_earth: 1, axial_tilt_deg: 0 })
    expect(data.bodies?.[1].derived).toBeUndefined()
    expect(astronomyTree(inputCatalog())).toEqual([])
  })
})
