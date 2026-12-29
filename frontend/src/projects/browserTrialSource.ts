import type { ClimateTrialForcing, ClimateTrialParameters } from '../api/climateTrials'
import type { WorldPlanet } from '../api/worldParameters'
import { atmospherePa } from '../eps/mapForcing'
import { secondsPerClimateDay } from '../climate-core/climateInput'
import type { ClimateInput } from '../climate-core/climateInput'
import type { BrowserEbmSource } from '../playground/browserEbm'
import type { BrowserEbmMesh } from '../playground/ebm.worker'
import type { BrowserWorldBuild } from './elevationProject'

export type BrowserTrialManifest = {
  version: number
  climateInput?: ClimateInput
  worldParameters?: ClimateTrialParameters
  cells?: number
  mesh?: string
  forcing?: ClimateTrialForcing
  config?: Record<string, unknown>
  co2MoleFraction?: number
  reason?: string
}

export type BrowserTrialSource = BrowserEbmSource & { worldParameters?: ClimateTrialParameters }

/** Keep the built surface, but take editable climate defaults from saved inputs. */
export function withSavedPlanet(source: BrowserTrialSource, planet: WorldPlanet): BrowserTrialSource {
  const pressure = planet.registered?.['planet.surface_pressure_atm']
  const co2 = planet.registered?.['planet.co2_mole_fraction']
  const spin = {
    rotation_period_days: planet.rotation_period_days,
    axial_tilt_deg: planet.registered?.['planet.axial_tilt_deg'] ??
      source.worldParameters?.axial_tilt_deg ?? source.forcing.axial_tilt_deg,
  }
  return {
    ...source,
    worldParameters: spin,
    ...(co2 !== undefined && { co2MoleFraction: co2 }),
    forcing: { ...source.forcing, ...spin,
      ...(co2 !== undefined && { co2_mole_fraction: co2 }),
      ...(pressure !== undefined && { surface_pressure_hpa: pressure * (atmospherePa / 100) }) },
    config: { ...source.config, ...spin,
      ...(pressure !== undefined && { surface_pressure_hpa: pressure * (atmospherePa / 100) }) },
    climateInput: source.climateInput && {
      ...source.climateInput, obliquityDeg: spin.axial_tilt_deg,
      rotationPeriodS: spin.rotation_period_days * secondsPerClimateDay,
      ...(co2 !== undefined && { co2MoleFraction: co2 }),
      ...(pressure !== undefined && { seaLevelPressurePa: pressure * atmospherePa }),
    },
  }
}

const relativeMeshPath = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/

/** Validate the browser trial manifest shared by static exports and browser builds. */
export function browserTrialSource(
  data: BrowserTrialManifest,
  resolveMesh: (path: string) => BrowserEbmMesh,
): BrowserTrialSource {
  if (data.version !== 1) throw new Error('browser_source')
  if (data.reason) throw new Error(data.reason)
  const { cells } = data
  if (!data.mesh || !relativeMeshPath.test(data.mesh) ||
      data.mesh.split('/').some(part => part === '.' || part === '..') ||
      !data.config || !data.forcing || typeof cells !== 'number' || !Number.isInteger(cells) || cells < 1) {
    throw new Error('browser_source')
  }
  return {
    config: data.config,
    cells,
    mesh: resolveMesh(data.mesh),
    forcing: data.forcing,
    ...(data.co2MoleFraction !== undefined && { co2MoleFraction: data.co2MoleFraction }),
    ...(data.climateInput && { climateInput: data.climateInput }),
    ...(data.worldParameters && { worldParameters: data.worldParameters }),
  }
}

async function readManifest(file: Blob): Promise<BrowserTrialManifest> {
  try {
    const data: unknown = JSON.parse(await file.text())
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('not an object')
    return data as BrowserTrialManifest
  } catch {
    throw new Error('browser_source')
  }
}

/**
 * Read the trial inputs written during a browser build. The manifest and mesh
 * live in the same saved build, so a built template and heightmap world use
 * the same geological mesh as the API trial resolver.
 */
export async function browserBuildClimateSource(
  build: BrowserWorldBuild,
  planet: string,
): Promise<BrowserTrialSource | null> {
  const file = build.files.get(`maps/${planet}/climate_trial.json`)
  if (!file) return null
  const data = await readManifest(file)
  return browserTrialSource(data, path => {
    const mesh = build.files.get(`maps/${planet}/${path}`)
    if (!mesh) throw new Error('build_mesh')
    return { file: mesh }
  })
}
