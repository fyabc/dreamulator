import { worldMapPath } from '../projects/worldRoutes'
import type { CVTMesh, MapMetadata } from '../viewers/map/types'
import type { MonthlyClimateData } from './monthlyClimate'
import type { YearlyClimateData } from './yearlyClimate'
import type { ClimateInput } from '../climate-core/climateInput'

/** The same row count alone cannot identify a cube grid or a terrain revision. */
export function validTrialGrid(
  mesh: CVTMesh | null, monthly: MonthlyClimateData, yearly: YearlyClimateData | null,
  expected = mesh?.cells.length,
): mesh is CVTMesh {
  if (!mesh || mesh.cells.length !== expected) return false
  const id = mesh.grid?.id
  if (id && !/^[a-f0-9]{64}$/.test(monthly.gridTerrainSha256 ?? '')) return false
  return [monthly, yearly].every(data => !data || (data.numCells === expected &&
    data.gridId === id && data.gridTerrainSha256 === monthly.gridTerrainSha256))
}

export type ClimateTrialForcing = {
  axial_tilt_deg: number
  rotation_period_days: number
  surface_pressure_hpa?: number
  co2_mole_fraction?: number | null
}

export type ClimateTrialParameters = Pick<ClimateTrialForcing, 'axial_tilt_deg' | 'rotation_period_days'>

export function validClimateTrialParameters({ axial_tilt_deg, rotation_period_days }: ClimateTrialParameters) {
  return Number.isFinite(axial_tilt_deg) && axial_tilt_deg >= 0 && axial_tilt_deg <= 180 &&
    Number.isFinite(rotation_period_days) && rotation_period_days > 0
}

export type ClimateTrialOptions = ClimateTrialForcing & {
  orbital_period_days: number
  climate_input?: ClimateInput
  world_parameters?: ClimateTrialParameters
  /** API host only. Browser trials use the published grid limit. */
  memory_shortfall?: { cells: number; available_bytes: number; required_available_bytes: number } | null
}

export type MapClimateInputs = {
  formalInput: ClimateInput | null
  worldParameters?: ClimateTrialParameters
}

export type BrowserClimateSolver = 'ebm' | 'orogen'

export interface ClimateTrialJob {
  id: string
  state: 'queued' | 'running' | 'succeeded' | 'failed'
  stage: string
  elapsed_seconds: number
  stage_seconds: number
  cells: number | null
  months_done: number | null
  months_total: number | null
  moisture_pass: number | null
  error: string | null
  error_detail?: string
  builds_mesh?: true
  solver?: BrowserClimateSolver
}

export interface ClimateTrialProducts {
  mesh: CVTMesh
  monthly: MonthlyClimateData
  yearly: YearlyClimateData | null
}

export interface SavedClimateTrial {
  id: string
  format: 2
  solver: BrowserClimateSolver
  planet: string
  branch: string | null
  saved_at: string
  cells: number
  elapsed_seconds: number
  inputs: {
    solver_version: string
    mesh_sha256: string
    config_sha256: string
    forcing: ClimateTrialForcing
    radius_km: number
    climate_input?: ClimateInput | null
  }
  surface: MapMetadata
}

export const browserClimateAssets = ['mesh', 'monthly', 'yearly', 'elevation'] as const
export const maxBrowserClimateTrials = 8
export type SavedBrowserEbm = {
  metadata: SavedClimateTrial
  assets: Record<typeof browserClimateAssets[number], Blob> & { terrain?: Blob }
}

export type ClimateTrialResult = ClimateTrialProducts & {
  forcing: ClimateTrialForcing
  saved?: { metadata: SavedClimateTrial; elevation: Blob }
}

export const savedClimateKey = (world: string) => ['saved-climate-trials', world] as const
export const climateTrialOptionsKey = (world: string) => ['climate-trial-inputs', world] as const
export const climateInputKey = (world: string) => ['climate-input', world] as const

export function savedClimateMapPath(world: string, result: SavedClimateTrial) {
  const search = new URLSearchParams({ climateResult: result.id })
  if (result.branch) search.set('branch', result.branch)
  return `${worldMapPath(world, result.planet)}?${search}`
}
