import { surfaceBoundary } from './surfaceSettings'
import { describe, expect, it } from 'vitest'
import { applyTrialOverrides, epsTrialBlocker, epsTrialDefaults, epsTrialEnvironment } from './mapTrialParameters'
import type { EpsMapEnvironment } from './mapSurface'
import { restoreStockMapInput, stockMapSolverVersion, type StockMapCheckpoint } from './stockMapCheckpoint'

const branch: EpsMapEnvironment = {
  radiusM: 6_371_000,
  gravityMPerS2: 9.81,
  forcing: { rotationPeriodDays: 0.9973, orbitalPeriodDays: 365.25, stellarFluxWPerM2: 1361, eccentricity: 0.0167,
    obliquityDeg: 23.44, seaLevelPressurePa: 101325, co2MoleFraction: 0, co2AssumedZero: true,
    periapsisSolarLongitudeDeg: 283, epochMeanAnomalyDeg: 15 },
}

describe('EPS map trial settings', () => {
  it('converts edited fields to solver units and keeps the branch inputs intact', () => {
    expect(epsTrialEnvironment(branch, {})).toEqual(branch)
    expect(epsTrialDefaults(branch)).toMatchObject({ radiusKm: 6371, seaLevelPressureHpa: 1013.25, co2Ppm: 0 })
    const run = epsTrialEnvironment(branch, {
      radiusKm: 7000, gravityMPerS2: 11, stellarFluxWPerM2: 1450, axial_tilt_deg: 30, rotation_period_days: 1.5,
      orbitalPeriodDays: 420, eccentricity: 0.1, periapsisSolarLongitudeDeg: 180, epochMeanAnomalyDeg: 115,
      seaLevelPressureHpa: 900, co2Ppm: 500,
    })
    expect(run).toEqual({ radiusM: 7_000_000, gravityMPerS2: 11, forcing: {
      stellarFluxWPerM2: 1450, obliquityDeg: 30, rotationPeriodDays: 1.5, orbitalPeriodDays: 420, eccentricity: 0.1,
      periapsisSolarLongitudeDeg: 180, epochMeanAnomalyDeg: 115, seaLevelPressurePa: 90000, co2MoleFraction: 0.0005,
    } })
    expect(epsTrialBlocker(run)).toBeNull()
    expect(branch.forcing.co2AssumedZero).toBe(true)
  })

  it('feeds model overrides to the surface without changing the world', () => {
    const base = epsTrialEnvironment(branch, { mixed_layer_depth_m: 35 })
    const run = epsTrialEnvironment(base, { soil_water_capacity_mm: 200, bare_land_albedo: 0.15, land_roughness_m: 1 })
    expect(epsTrialDefaults(base).soil_water_capacity_mm).toBe(500)
    expect(surfaceBoundary([0, 1], run.forcing.epsSurface)).toMatchObject({
      mixedLayerDepthM: [35, 35], landRoughnessM: [0.01, 1], soilWaterCapacityKgPerM2: [0, 200],
      landOptics: { bare: [0.15, 0.15] },
    })
    expect(epsTrialBlocker(epsTrialEnvironment(base, { melting_snow_albedo: 0.95 }))).toBe('eps_params')
    expect(epsTrialBlocker(epsTrialEnvironment(base, { soil_water_capacity_mm: null }))).toBe('eps_params')
  })

  it('blocks invalid input and checks synchronization against the edited stellar year', () => {
    for (const overrides of [{ co2Ppm: null }, { co2Ppm: 1_000_001 }, { seaLevelPressureHpa: 0 },
      { radiusKm: -10 }, { eccentricity: 1 }, { orbitalPeriodDays: 0.0001 }, { epochMeanAnomalyDeg: 400 }]) {
      expect(epsTrialBlocker(epsTrialEnvironment(branch, overrides))).toBe('eps_params')
    }
    expect(epsTrialBlocker(epsTrialEnvironment(branch, { orbitalPeriodDays: branch.forcing.rotationPeriodDays })))
      .toBe('climate_stellar_synchronous')
    expect(epsTrialBlocker(epsTrialEnvironment(branch, { co2Ppm: 0 }))).toBeNull()
    expect(applyTrialOverrides({ axial_tilt_deg: 23.44, rotation_period_days: 1 }, { co2Ppm: 500, axial_tilt_deg: 30 }))
      .toEqual({ axial_tilt_deg: 30, rotation_period_days: 1 })
  })

  it('rejects a period that rounds to zero steps at the selected timestep', () => {
    const rapid = epsTrialEnvironment(branch, { rotation_period_days: 15 / 1440 })
    expect(epsTrialBlocker(rapid)).toBe('eps_params')
    expect(epsTrialBlocker(rapid, 15)).toBeNull()
  })

  it('reuses the saved effective environment and restores earlier checkpoints with branch defaults', () => {
    const surface = { kind: 'mesh', samples: new Float64Array([0, 0, 1, 0, 0]) } as const
    const input = { ...branch, surface }
    const checkpoint: StockMapCheckpoint = { format: 1, solverVersion: stockMapSolverVersion, runId: 'trial',
      resolution: 21, step: 32, rotationPeriodDays: 2, obliquityDeg: 30, state: 'checkpoint', monthlySums: null, months: [] }
    const environment = epsTrialEnvironment(branch, { axial_tilt_deg: 30, rotation_period_days: 2, co2Ppm: 500, radiusKm: 7000 })
    expect(restoreStockMapInput(input, { ...checkpoint, environment })).toEqual({ ...environment, surface })
    expect(restoreStockMapInput(input, checkpoint)).toEqual({ ...input, forcing: {
      ...branch.forcing, rotationPeriodDays: 2, obliquityDeg: 30,
    } })
  })
})
