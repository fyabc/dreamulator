/**
 * ComputeBackend — one place a compute job can run, such as the browser's GPU
 * or the local Python environment behind the API.
 *
 * A job lists the backends it supports with their probe results and a rank.
 * The choice between them is made here: the backend the user picked when it is
 * ready, otherwise the best ready one. Backends belong to one job only when
 * they run the same model, so switching changes speed and numerical precision,
 * not the physics.
 */

export type BackendStatus =
  | { state: 'pending' }
  | { state: 'ready'; device: string | null }
  | { state: 'unavailable'; reason: string }

export interface ComputeBackend<Id extends string = string> {
  id: Id
  status: BackendStatus
  /** Lower runs first when the choice is automatic; ties keep the listed order. */
  rank: number
}

/** The user's own pick, or `auto` to follow the ranks. */
export type ComputeSelection<Id extends string> = 'auto' | Id

/**
 * The backend that runs the job, or null while the choice still depends on a
 * probe that has not answered. A pick that is unavailable falls back to the
 * automatic order.
 */
export function resolveBackend<Id extends string>(
  backends: readonly ComputeBackend<Id>[],
  selection: ComputeSelection<Id>,
): ComputeBackend<Id> | null {
  const chosen = selection === 'auto' ? undefined : backends.find((backend) => backend.id === selection)
  if (chosen?.status.state === 'ready') return chosen
  if (backends.some((backend) => backend.status.state === 'pending')) return null
  return [...backends]
    .filter((backend) => backend.status.state === 'ready')
    .sort((a, b) => a.rank - b.rank)[0] ?? null
}
