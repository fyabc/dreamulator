import { describe, expect, it } from 'vitest'
import type { SystemCatalog } from '../api/catalogAdapter'
import { fastClimateBlocker, stellarSynchronizationBlocker } from '../api/climateSupport'
import { epsCo2MassFraction, epsForcingFromClimateInput, epsForcingWithTrialParameters, resolveEpsMapForcing } from './mapForcing'
import { fastGridForcing } from '../climate-core/orogenGridExchange'
import type { ClimateInput } from '../climate-core/climateInput'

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

  it('distinguishes locking to a planet from locking to its star', () => {
    const moon = resolveEpsMapForcing(catalog, 'moon')!
    expect(stellarSynchronizationBlocker(moon.rotationPeriodDays, moon.orbitalPeriodDays)).toBeNull()
    expect(stellarSynchronizationBlocker(130.03, moon.orbitalPeriodDays)).toBe('climate_stellar_synchronous')
    expect(stellarSynchronizationBlocker(130.2, moon.orbitalPeriodDays)).toBeNull()
    expect(fastClimateBlocker(4, 130, 0)).toBe('fast_zero_co2')
    expect(fastClimateBlocker(4, 130)).toBeNull()
  })

  it('adapts the same seasonal orbit and atmosphere to the two solvers', () => {
    const input: ClimateInput = { version: 1, rotationPeriodS: 345600, orbitalPeriodS: 11232000,
      stellarFluxWPerM2: 1361, stellarTemperatureK: 4365, obliquityDeg: 18, eccentricity: 0.1,
      radiusM: 6371000, gravityMPerS2: 9.81, seaLevelPressurePa: 81060, co2MoleFraction: 0.001,
      periapsisSolarLongitudeDeg: 130, epochMeanAnomalyDeg: 350, legacySubPlanetWarmingK: 0 }
    const fast = fastGridForcing({ columns: 360, seed: 42, climateInput: input })
    const eps = epsForcingFromClimateInput(input)
    expect(fast.planet?.periapsisSolarLongitudeDeg).toBe(eps.periapsisSolarLongitudeDeg)
    expect(fast.planet?.orbitalPeriodS).toBe(eps.orbitalPeriodDays * 86400)
    expect(fast.planet?.meanSeaLevelPressureHpa).toBe(eps.seaLevelPressurePa / 100)
    expect(fast.pco2Bar).toBeCloseTo(eps.co2MoleFraction * eps.seaLevelPressurePa / 100000, 12)
    const unset = { ...input, co2MoleFraction: null }
    expect(fastGridForcing({ columns: 360, climateInput: unset }).pco2Bar).toBeUndefined()
    expect(epsForcingFromClimateInput(unset).co2AssumedZero).toBe(true)
    const legacy = { ...input, legacyAlbedoOverride: 0 }
    expect(fastClimateBlocker(4, 130, 0.001, legacy)).toBe('climate_legacy_radiation')
    expect(epsForcingFromClimateInput(legacy).legacyRadiationBlocker).toBe('climate_legacy_radiation')
    const withParent = { ...input, legacySubPlanetWarmingK: 1.8 }
    expect(fastClimateBlocker(4, 130, 0.001, withParent)).toBe('climate_legacy_sub_planet')
    expect(epsForcingFromClimateInput(withParent).legacyRadiationBlocker).toBe('climate_legacy_sub_planet')
  })

  it('freezes trial spin settings on the EPS run while preserving the world input', () => {
    const world = resolveEpsMapForcing(catalog, 'moon')!
    const run = epsForcingWithTrialParameters(world, { axial_tilt_deg: 110, rotation_period_days: 2.25 })
    expect(run).toEqual({ ...world, obliquityDeg: 110, rotationPeriodDays: 2.25 })
    expect(world).toMatchObject({ obliquityDeg: 18, rotationPeriodDays: 4 })
  })
})
