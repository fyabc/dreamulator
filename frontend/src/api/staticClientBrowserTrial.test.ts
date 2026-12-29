import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LocalProject } from '../projects/elevationProject'
import { jsonBlob, writeCreationSnapshot } from '../projects/creationSnapshot'
import { staticApi } from './staticClient'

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
}

const manifest = {
  version: 1,
  climateInput,
  worldParameters: { axial_tilt_deg: 24, rotation_period_days: 1.2 },
  cells: 321,
  mesh: 'mesh/cvt_mesh.msgpack.gz',
  forcing: { axial_tilt_deg: 24, rotation_period_days: 1.2 },
  config: { seed: 7, orbital_period_days: 410 },
  co2MoleFraction: 0.0004,
}

function templateProject(built: boolean): LocalProject {
  return {
    id: 'template-world', name: 'Template world', updatedAt: 1, layers: [],
    creationSnapshot: new Blob(['snapshot']), creationKind: 'starter',
    ...(built && {
      build: {
        inputHash: 'a'.repeat(64), savedAt: '2026-12-21T00:00:00Z', maps: {},
        files: new Map([
          ['maps/planet_gaia/climate_trial.json', new Blob([JSON.stringify(manifest)])],
          ['maps/planet_gaia/mesh/cvt_mesh.msgpack.gz', new Blob(['mesh'])],
        ]),
      },
    }),
  }
}

function snapshot(tilt: number, rotation: number, pressure: number, CO2?: number) {
  return writeCreationSnapshot('template-world', new Map([
    ['world.yaml', jsonBlob({})],
    ['layers/geological/input/planets.yaml', jsonBlob({ planets: [{
      id: 'planet_gaia', name: 'Gaia', axial_tilt_deg: tilt, rotation_period_days: rotation,
      atmosphere: { surface_pressure_atm: pressure, composition: { CO2, N2: 0.78 } },
    }] })],
  ]))
}

function stubIndexedDb(project: LocalProject) {
  let complete: (() => void) | undefined
  const transaction = {
    objectStore: () => ({
      get: () => {
        const request: { result: LocalProject; onsuccess?: () => void } = { result: project }
        setTimeout(() => {
          request.onsuccess?.()
          complete?.()
        }, 0)
        return request
      },
    }),
    set oncomplete(fn: (() => void) | undefined) { complete = fn },
    set onabort(_fn: (() => void) | undefined) {},
    abort: () => {},
  }
  const database = { transaction: () => transaction, close: () => {} }
  vi.stubGlobal('indexedDB', {
    open: () => {
      const request: { result: typeof database; onsuccess?: () => void } = { result: database }
      setTimeout(() => request.onsuccess?.(), 0)
      return request
    },
  })
}

describe('static browser world trial inputs', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', async () => Response.json({ planet: { rotation_period_days: 1, albedo: 0.3 }, num_cells: 100 }))
    vi.stubGlobal('Worker', function Worker() {})
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it('uses the built manifest and mesh for a template world like the API resolver', async () => {
    const project = templateProject(true)
    project.creationSnapshot = await snapshot(24, 1.2, 1)
    stubIndexedDb(project)
    const options = await staticApi.getClimateTrialInputs('template-world', 'planet_gaia', null)
    expect(options).toMatchObject({
      axial_tilt_deg: 24,
      rotation_period_days: 1.2,
      orbital_period_days: 410,
      co2_mole_fraction: 0.0004,
      climate_input: climateInput,
      world_parameters: manifest.worldParameters,
    })
    const inputs = await staticApi.getMapClimateInputs('template-world', 'planet_gaia', null)
    expect(inputs).toEqual({
      formalInput: climateInput,
      worldParameters: manifest.worldParameters,
    })
  })

  it('takes saved conditions from the creation snapshot without changing the built grid', async () => {
    const project = templateProject(true)
    project.creationSnapshot = await snapshot(29, 1.5, 1.2, 0.0008)
    stubIndexedDb(project)
    const options = await staticApi.getClimateTrialInputs(project.id, 'planet_gaia', null)
    const updated = { axial_tilt_deg: 29, rotation_period_days: 1.5 }
    const physical = { ...climateInput, obliquityDeg: 29, rotationPeriodS: 129600, seaLevelPressurePa: 121590, co2MoleFraction: 0.0008 }
    expect(options).toMatchObject({ ...updated, co2_mole_fraction: 0.0008, world_parameters: updated, climate_input: physical })
    expect(await staticApi.getMapClimateInputs(project.id, 'planet_gaia', null)).toEqual({
      formalInput: physical, worldParameters: updated,
    })
    expect(JSON.parse(await project.build!.files.get('maps/planet_gaia/climate_trial.json')!.text())).toEqual(manifest)
  })

  it('asks for a build when an unbuilt template world has no trial mesh', async () => {
    stubIndexedDb(templateProject(false))
    await expect(staticApi.getClimateTrialInputs('template-world', 'planet_gaia', null)).rejects.toThrow('build_inputs')
    await expect(staticApi.getMapClimateInputs('template-world', 'planet_gaia', null)).resolves.toEqual({
      formalInput: null,
    })
  })
})
