/**
 * useComputeChoice — which backend runs a compute job, and how to switch it.
 * The choice is remembered per job; a remembered backend that the current page
 * does not offer is ignored.
 */

import { resolveBackend, type ComputeBackend, type ComputeSelection } from '../compute/computeBackend'
import { useComputeBackendStore } from '../stores/computeBackendStore'

export interface ComputeChoice<Id extends string> {
  /** What the user asked for; `auto` when nothing was chosen. */
  selection: ComputeSelection<Id>
  /** The backend that runs the job once the probes have answered. */
  backend: ComputeBackend<Id> | null
  select: (id: ComputeSelection<Id>) => void
}

export function useComputeChoice<Id extends string>(
  job: string,
  backends: readonly ComputeBackend<Id>[],
): ComputeChoice<Id> {
  const preferred = useComputeBackendStore((state) => state.preferred[job])
  const prefer = useComputeBackendStore((state) => state.prefer)
  const offered = backends.some((backend) => backend.id === preferred)
  const selection: ComputeSelection<Id> = offered ? (preferred as Id) : 'auto'
  return {
    selection,
    backend: resolveBackend(backends, selection),
    select: (id) => prefer(job, id === 'auto' ? null : id),
  }
}
