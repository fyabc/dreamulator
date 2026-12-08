import { describe, expect, it } from 'vitest'
import type { SystemCatalog } from '../api/catalogAdapter'
import { epsCo2MassFraction, resolveEpsMapForcing } from './mapForcing'

const catalog: SystemCatalog = {
  stars: [{ id: 'star', mass_sol: 1, luminosity_sol: 0.25 }],
  bodies: [
    { id: 'host', parent_id: 'star', orbit: { semi_major_axis_au: 0.5, eccentricity: 0.1, period_days: 130 } },
    { id: 'moon', parent_id: 'host', orbit: { period_days: 4, eccentricity: 0.02 },
      physical: { rotation_period_days: 4, axial_tilt_deg: 18 },
      atmosphere: { surface_pressure_atm: 0.8, composition: { CO2: 0.001 } },
      derived: { tidally_locked: true } },
  ],
  orbits: [
    { body_id: 'host', parent_id: 'star', semi_major_axis_au: 0.5, eccentricity: 0.1, inclination_deg: 0,
      longitude_ascending_node_deg: 100, argument_of_periapsis_deg: 70, mean_anomaly_epoch_deg: 350 },
    { body_id: 'moon', parent_id: 'host', semi_major_axis_au: 0.005, eccentricity: 0.02, inclination_deg: 18,
      longitude_ascending_node_deg: 40 },
  ],
}

describe('EPS map forcing', () => {
  it('uses the host stellar orbit and the mapped satellite atmosphere and spin', () => {
    expect(resolveEpsMapForcing(catalog, 'moon')).toEqual({
      stellarFluxWPerM2: 1361, orbitalPeriodDays: 130, eccentricity: 0.1,
      rotationPeriodDays: 4, obliquityDeg: 18, seaLevelPressurePa: 81_060, co2MoleFraction: 0.001,
      periapsisSolarLongitudeDeg: 130, epochMeanAnomalyDeg: 350,
    })
  })

  it('rejects an airless or unlinked target and preserves zero carbon dioxide', () => {
    const moon = catalog.bodies![1]
    expect(resolveEpsMapForcing({ ...catalog, stars: [] }, 'moon')).toBeNull()
    const replaceMoon = (surface_pressure_atm: number) => ({
      ...catalog, bodies: [catalog.bodies![0], { ...moon, atmosphere: { surface_pressure_atm, composition: { CO2: 0 } } }],
    })
    expect(resolveEpsMapForcing(replaceMoon(0), 'moon')).toBeNull()
    expect(resolveEpsMapForcing(replaceMoon(1), 'moon')?.co2MoleFraction).toBe(0)
    expect(epsCo2MassFraction(0, 287)).toBe(0)
    expect(epsCo2MassFraction(0.001, 287)).toBeCloseTo(0.001518, 6)
  })
})
