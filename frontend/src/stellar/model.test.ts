import { orbitValues, switchBasis, applyOrbits, type OrbitResult } from './orbit'
import { expect, it } from 'vitest'
import { constraints, modeOf, previewCatalog, switchMode, type ResolvedStar } from './model'

it('recognizes old heightmap inputs without adopting catalog outputs as constraints', () => {
  const old = constraints({ id: 'one', name: 'One', spectral_class: 'G2', luminosity: 1 })
  expect(modeOf(old)).toBe('luminosity')
  expect(old).toMatchObject({ age_gyr: 4.6, metallicity: 0 })
  const manual = { ...old, mass: 1, temperature: 5772 }
  expect(modeOf(manual)).toBe('both')
  expect(switchMode(manual, 'mass')).toEqual({ mass: 1, age_gyr: 4.6, metallicity: 0 })
  expect(switchMode(manual, 'luminosity')).toEqual(old)
})

it('changes only direct orbits of the selected star and leaves the built catalog intact', () => {
  const inner = { id: 'inner', parent_id: 'one', orbit: { semi_major_axis_au: 1, period_days: 365 } }
  const moon = { ...inner, id: 'moon', parent_id: 'inner' }
  const other = { ...inner, id: 'other', parent_id: 'two' }
  const system = { stars: [{ id: 'one' }, { id: 'two' }], bodies: [inner, moon, other] }
  const star = { mass: 0.8, orbits: [{ id: 'inner', period: 408, elements: { semi_major_axis_au: 1 }, instellation_w_m2: 426, flux: 0.313 }] } as ResolvedStar
  const preview = previewCatalog(system, 'one', star)
  expect(preview.bodies?.[0].orbit?.period_days).toBe(408)
  expect(preview.bodies?.[0].derived?.instellation_earth_ratio).toBe(0.313)
  expect(inner.orbit.period_days).toBe(365)
  expect(preview.bodies?.slice(1)).toEqual([moon, other])
  expect(preview.stars?.[1]).toEqual(system.stars[1])
})

it('preserves the selected constraint and compares shapes without mutating the original catalog', () => {
  const orbit = { body_id: 'a', parent_id: 'p', semi_major_axis_au: 1, eccentricity: 0.1, inclination_deg: 30 }
  const result = { id: 'a', axis: 2, near: 1.8, far: 2.2, period: 700, flux: 0.25,
    elements: { ...orbit, semi_major_axis_au: 2, mean_anomaly_epoch_deg: 0, longitude_ascending_node_deg: 0, argument_of_periapsis_deg: 0 },
    tidal: false, incomplete: false, collision: false, overlaps: [] } satisfies OrbitResult
  expect(orbitValues(orbit)).toMatchObject({ basis: 'axis', axis: 1, mean_anomaly_epoch_deg: 0 })
  expect(switchBasis('apsides',result)).toMatchObject({ near: 1.8, far: 2.2 })
  expect(switchBasis('apsides',result)).not.toHaveProperty('eccentricity')
  const period = switchBasis('period',result)
  expect(period).not.toHaveProperty('axis')
  expect(period).toEqual(orbitValues({ ...orbit, orbit_constraint: { basis: 'period', period: 700 } }))
  const preview = applyOrbits({ orbits: [orbit] }, [result])
  expect(preview.orbits?.[0]).toMatchObject({ semi_major_axis_au: 2, comparison: orbit })
  expect(orbit.semi_major_axis_au).toBe(1)
})
