import type { ClimateTrialForcing, ClimateTrialParameters } from '../api/climateTrials'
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
