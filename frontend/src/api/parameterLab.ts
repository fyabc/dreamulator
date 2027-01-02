export type ParameterLabScope = 'world' | 'climate'

/** Parameter lab state for one planet; values come from the shared registry. */
export interface LabParameter {
  id: string
  group: string
  value: number | null
  unit: string | null
  range: Record<string, number> | null
  consumers: string[]
  source: string | null
  editable: boolean
  reason: string | null
  status?: string
  inherited?: boolean
}

export interface ParameterLabState {
  planet: string | null
  planet_name?: string
  branch: string | null
  fork_layer: string | null
  read_only: boolean
  read_only_reason?: string | null
  revision: string
  parameters: LabParameter[]
  composition?: Record<string, number>
  affected: string[]
  start_layer: string | null
}
