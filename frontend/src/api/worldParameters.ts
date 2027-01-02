import { trialCellLimit } from '../projects/worldCreation'

type ReadOnly = 'terrain_pin' | 'reference' | 'inherited' | 'fixed' | 'published' | 'unavailable'

export const maxWorldGridCells = trialCellLimit

export interface TerrainPrecision {
  mode: 'generated' | 'imported' | 'fixed'
  exchange_width: number
  exchange_height: number
  truth_width: number
  truth_height: number
  truth_min_cells: number | null
  material_face_pixels?: number | null
  terrain_face_pixels?: number | null
  exchange_error: string | null
  truth_error: string | null
}

export interface PlanetValues {
  rotation_period_days: number
  albedo: number
}

export interface WorldPlanet extends PlanetValues {
  id: string
  name: string
  source: string
  read_only: ReadOnly | null
  revision: string | null
  registered?: Record<string, number>
  co2Budget?: number
  composition?: Record<string, number>
  needs_rebuild: boolean
}

export interface WorldParameters {
  planets?: { id: string; name: string }[]
  labs?: Record<string, import('./parameterLab').ParameterLabState>
  climate_lab?: import('./parameterLab').ParameterLabState
  num_cells: number | null
  grid_path?: (string | number)[] | null
  built_cells: number | null
  reuses_mesh: boolean
  source: string | null
  read_only: ReadOnly | null
  revision: string | null
  min_cells: number
  max_cells: number
  material_grid?: boolean
  truth_face_pixels?: number
  precision?: TerrainPrecision | null
  imported?: boolean
  planet: WorldPlanet | null
}

export type WorldGridUpdate = { num_cells: number; revision: string; truth_face_pixels?: number }
export type WorldPlanetUpdate = { planet: PlanetValues; revision: string }
export type WorldParameterUpdate = WorldGridUpdate | WorldPlanetUpdate

export function validPlanetValues({ rotation_period_days, albedo }: PlanetValues) {
  return Number.isFinite(rotation_period_days) && rotation_period_days > 0 &&
    Number.isFinite(albedo) && albedo >= 0 && albedo <= 1
}

export const worldParametersKey = (world: string, branch: string | null) => ['worldParameters', world, branch] as const

export const worldParametersPath = (world: string, branch: string | null) =>
  `/worlds/${encodeURIComponent(world)}/world-parameters${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`
