import { describe, expect, it } from 'vitest'
import type { BrowserWorldBuild } from './elevationProject'
import { browserBuildClimateSource, browserTrialSource, type BrowserTrialManifest } from './browserTrialSource'

const climateInput = {
  version: 1 as const,
  rotationPeriodS: 1.2 * 86400,
  orbitalPeriodS: 410 * 86400,
  stellarFluxWPerM2: 1361,
  stellarTemperatureK: 5772,
  obliquityDeg: 24,
  eccentricity: 0,
  radiusM: 6_371_000,
  gravityMPerS2: 9.81,
  seaLevelPressurePa: 101_325,
  co2MoleFraction: 0.0004,
  periapsisSolarLongitudeDeg: 0,
  epochMeanAnomalyDeg: null,
  legacySubPlanetWarmingK: 0,
  legacyAlbedoOverride: null,
  legacyGreenhouseOverrideK: null,
}

const manifest: BrowserTrialManifest = {
  version: 1,
  climateInput,
  worldParameters: { axial_tilt_deg: 24, rotation_period_days: 1.2 },
  cells: 321,
  mesh: 'mesh/cvt_mesh.msgpack.gz',
  forcing: { axial_tilt_deg: 24, rotation_period_days: 1.2, albedo: 0.3, greenhouse_warming_k: 33 },
  config: { seed: 7, orbital_period_days: 410, axial_tilt_deg: 24, rotation_period_days: 1.2 },
  co2MoleFraction: 0.0004,
}

function buildWith(files: [string, Blob][]): BrowserWorldBuild {
  return { inputHash: 'a'.repeat(64), savedAt: '2026-12-21T00:00:00Z', maps: {}, files: new Map(files) }
}

describe('browser built trial sources', () => {
  it('reads a built template world from its manifest and geological mesh', async () => {
    const mesh = new Blob(['mesh'])
    const build = buildWith([
      ['maps/planet_gaia/climate_trial.json', new Blob([JSON.stringify(manifest)])],
      ['maps/planet_gaia/mesh/cvt_mesh.msgpack.gz', mesh],
    ])
    const source = await browserBuildClimateSource(build, 'planet_gaia')
    expect(source).toMatchObject({
      cells: 321,
      config: manifest.config,
      forcing: manifest.forcing,
      climateInput: manifest.climateInput,
      worldParameters: manifest.worldParameters,
      co2MoleFraction: 0.0004,
      mesh: { file: mesh },
    })
    if (!source || typeof source.mesh === 'string' || !('file' in source.mesh)) throw new Error('missing file mesh')
    expect(source.mesh.file).toBe(mesh)
  })

  it('reports blockers and rejects malformed manifests or missing mesh files', async () => {
    expect(await browserBuildClimateSource(buildWith([]), 'planet_gaia')).toBeNull()
    const reason = buildWith([
      ['maps/planet_gaia/climate_trial.json', new Blob([JSON.stringify({ version: 1, reason: 'build_mesh' })])],
    ])
    await expect(browserBuildClimateSource(reason, 'planet_gaia')).rejects.toThrow('build_mesh')
    const missingMesh = buildWith([
      ['maps/planet_gaia/climate_trial.json', new Blob([JSON.stringify(manifest)])],
    ])
    await expect(browserBuildClimateSource(missingMesh, 'planet_gaia')).rejects.toThrow('build_mesh')
    const badPath = buildWith([
      ['maps/planet_gaia/climate_trial.json', new Blob([JSON.stringify({ ...manifest, mesh: '../mesh' })])],
      ['maps/planet_gaia/mesh/cvt_mesh.msgpack.gz', new Blob(['mesh'])],
    ])
    await expect(browserBuildClimateSource(badPath, 'planet_gaia')).rejects.toThrow('browser_source')
    const malformed = buildWith([['maps/planet_gaia/climate_trial.json', new Blob(['{']) ]])
    await expect(browserBuildClimateSource(malformed, 'planet_gaia')).rejects.toThrow('browser_source')
  })

  it('resolves published mesh paths to URLs through the shared manifest contract', () => {
    const source = browserTrialSource(manifest, path => `https://example.test/planet/${path}`)
    expect(source.mesh).toBe('https://example.test/planet/mesh/cvt_mesh.msgpack.gz')
    expect(source.forcing.albedo).toBe(0.3)
  })
})
