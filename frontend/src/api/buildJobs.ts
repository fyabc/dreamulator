/** Build execution snapshots; timestamps are ISO 8601 UTC strings. */
export interface BuildOptions {
  engine?: string | null
  branch?: string | null
  /** Start from this engine layer onward (Layer name). */
  start_layer?: string | null
  force?: boolean
}

/** One engine layer's freshness in the build plan. */
export interface LayerBuildState {
  name: string
  derived_fresh: 'fresh' | 'stale' | 'absent' | 'unverified' | string
  input_source: string | null
  last_build_time: string | null
  /** Which check produced the verdict; absent from older static exports. */
  freshness_basis?: 'projection' | 'mtime' | string | null
}

export type ProtectedOperation = keyof typeof import('../../../src/dreamulator/build_revisions.json')['writers']

/** Which layers are out of date and where a build should start. */
export interface BuildPlan {
  pending_adoption?: boolean
  temporary_seed?: number
  build_origin?: { versions: string[]; protected_layers: string[]; pinned_layers?: string[]; protected_operations?: ProtectedOperation[] } | null
  branch: string | null
  fork_layer: string | null
  read_only: boolean
  layers: LayerBuildState[]
  start_layer: string | null
  recompute: string[]
  climate_build?: ClimateBuildChoice | null
  terrain_error?: string | null
}

export interface ClimateBuildChoice {
  solver: 'orogen' | 'ebm' | 'gcm'
  reason: string | null
  blocked: boolean
}

export interface BuildGrid {
  num_cells: number | null
  reuses_mesh: boolean
}

export interface BuildSummary {
  status: string
  engines_run: number
  success: number
  failed: number
  errors: string[]
  climate_build?: ClimateBuildChoice | null
}

export interface BuildStep {
  name: string
  started_at: string
  finished_at: string | null
  completed: number | null
  total: number | null
  pass_number: number | null
}

export interface BuildStage {
  engine: string
  layer: string
  bootstrap: boolean
  state: 'pending' | 'validating' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'not_run'
  started_at: string | null
  finished_at: string | null
  errors: string[]
  steps?: BuildStep[]
  warning?: string | null
  planned_steps?: string[]
}

export interface BuildJob {
  id: string
  world: string
  branch: string | null
  engine: string | null
  start_layer: string | null
  force: boolean
  state: 'queued' | 'running' | 'succeeded' | 'failed'
  created_at: string
  started_at: string | null
  updated_at: string
  finished_at: string | null
  elapsed_seconds: number
  current_engine: string | null
  stages: BuildStage[]
  result: BuildSummary | null
  error: string | null
}

/** Execution states every surface agrees on; validating counts as running, skipped as succeeded. */
export type StageExecutionState = 'pending' | 'running' | 'succeeded' | 'failed' | 'not_run'

export function stageExecutionState(state: BuildStage['state']): StageExecutionState {
  switch (state) {
    case 'validating':
      return 'running'
    case 'skipped':
      return 'succeeded'
    case 'pending':
    case 'running':
    case 'succeeded':
    case 'failed':
    case 'not_run':
      return state
  }
}

export function isBuildActive(job: BuildJob | null | undefined): boolean {
  return job?.state === 'queued' || job?.state === 'running'
}

export const buildJobKey = (world: string, id: string | null) => ['buildJob', world, id] as const
// Rebuilding a browser world can finish while an older map is open in this tab.
export const mapBuildOutputs = [
  'mapMeta', 'elevationBlob', 'displayColor', 'truthBase', 'plates', 'cvtMesh', 'voronoi',
  'monthlyClimate', 'yearlyClimate', 'planets', 'maps-list-for-region', 'truthBlob', 'regionNative', 'regionTrialSurface',
  'world-terrain-conditions', 'refinementRepoStatus', 'refinementConditioningWindow', 'refinementRepoWindow',
] as const

export const buildPlanKey = (world: string, branch: string | null) =>
  ['buildPlan', world, branch] as const
/** Shared by the map bar and the world page so a job started in one is found by the other. */
export const buildJobStorageKey = (world: string, branch: string | null) =>
  `dreamulator-build:${JSON.stringify([world, branch])}`

/**
 * What the surfaces need to know about a tracked job. `lost` is a stored id
 * that no longer resolves (404) with no transport error; `terminal` is a job
 * that stopped. Both are false while the status query itself is in error, so
 * a flaky query never looks like a finished build.
 */
export function resolveBuildJobState({
  id,
  data,
  error,
}: {
  id: string | null
  data: BuildJob | null | undefined
  error: Error | null
}): { hasId: boolean; active: boolean; lost: boolean; terminal: boolean } {
  const hasId = id !== null
  return {
    hasId,
    active: hasId && !error && isBuildActive(data),
    lost: hasId && !error && data === null,
    terminal: !!data && !error && !isBuildActive(data),
  }
}
