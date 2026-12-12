import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient, type UseMutationResult } from '@tanstack/react-query'
import { api, ApiError } from '../../api/client'
import {
  buildJobKey,
  buildJobStorageKey,
  isBuildActive,
  resolveBuildJobState,
  type BuildJob,
  type BuildOptions,
} from '../../api/buildJobs'

/** The map bar builds from the first stale engine layer; the world page runs the whole pipeline. */
export type BuildScope = { startLayer: string | null } | { full: true }

export interface UseBuildJobOptions {
  /** Poll the job status and allow starting one; the map bar passes `!isStaticMode()`. Default `true`. */
  enabled?: boolean
  /** Accept another operation that publishes through the same build queue. */
  startJob?: () => Promise<BuildJob>
  /**
   * Called once after a job stops or its stored id no longer resolves, after every
   * query of the world has been invalidated. `startedHere` tells whether the mutation
   * of this mount launched it.
   */
  onFinished?: (job: BuildJob | null, context: { startedHere: boolean; lost: boolean }) => void
}

export interface BuildJobTracker {
  /** `undefined` until the stored or started id resolves; `null` once that id is gone (404). */
  job: BuildJob | null | undefined
  statusError: Error | null
  /** An id is known, from storage or from a start on this mount. */
  hasId: boolean
  /** The resolved job is queued or running. */
  active: boolean
  /** The stored id no longer resolves and the status query itself did not fail. */
  lost: boolean
  /** The resolved job stopped and the status query itself did not fail. */
  terminal: boolean
  start: UseMutationResult<BuildJob, Error, void>
  startOptions: BuildOptions
}

function readStoredJob(storageKey: string): string | null {
  try {
    return window.localStorage.getItem(storageKey)
  } catch {
    return null
  }
}

function forgetStoredJob(storageKey: string, id: string) {
  try {
    // Only when the stored id is still ours; another surface may have started a newer job.
    if (window.localStorage.getItem(storageKey) === id) window.localStorage.removeItem(storageKey)
  } catch {
    // Storage unavailable; the in-memory job still displays.
  }
}

/**
 * Track the background build of a world/branch across the map bar and the world
 * page: the last job id lives in localStorage under one shared key, so a build
 * started on one surface is found by the other; a finished job is kept for the
 * session but not resurrected after a reload.
 */
export function useBuildJob(
  world: string,
  branch: string | null,
  scope: BuildScope,
  options?: UseBuildJobOptions,
): BuildJobTracker {
  const queryClient = useQueryClient()
  const storageKey = buildJobStorageKey(world, branch)
  const enabled = options?.enabled ?? true
  const startOptions: BuildOptions = {
    branch,
    ...('startLayer' in scope && scope.startLayer ? { start_layer: scope.startLayer } : {}),
  }
  const [jobId, setJobId] = useState<string | null>(() => readStoredJob(storageKey))
  /** Only a build started on this mount may switch the viewer to the official result. */
  const startedHere = useRef<string | null>(null)
  useEffect(() => {
    const track = (event: Event) => {
      const { key, id } = (event as CustomEvent<{ key: string; id: string }>).detail
      if (key === storageKey) setJobId(id)
    }
    window.addEventListener('dreamulator:build-started', track)
    return () => window.removeEventListener('dreamulator:build-started', track)
  }, [storageKey])

  const status = useQuery({
    queryKey: buildJobKey(world, jobId),
    queryFn: async () => {
      try {
        return await api.getBuildJob(world, jobId!)
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 404)) throw error
        forgetStoredJob(storageKey, jobId!)
        return null
      }
    },
    enabled: enabled && !!jobId,
    refetchInterval: ({ state: { data, error } }) =>
      error || data === undefined || isBuildActive(data) ? 1000 : false,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const job = status.data
  const statusError = status.error ?? null
  const { active, lost, terminal } = resolveBuildJobState({ id: jobId, data: job, error: statusError })

  const start = useMutation({
    mutationFn: options?.startJob ?? (() => api.startBuildJob(world, startOptions)),
    onSuccess: (created) => {
      startedHere.current = created.id
      queryClient.setQueryData(buildJobKey(world, created.id), created)
      setJobId(created.id)
      try {
        window.localStorage.setItem(storageKey, created.id)
      } catch {
        // The job still runs; only its id is lost across reloads.
      }
      window.dispatchEvent(new CustomEvent('dreamulator:build-started', {
        detail: { key: storageKey, id: created.id },
      }))
    },
  })

  // A finished job is a historical record: keep it for this session, do not
  // resurrect it after a reload.
  useEffect(() => {
    if (terminal && job) forgetStoredJob(storageKey, job.id)
  }, [terminal, job, storageKey])

  // Once a job settles, refresh every query of the world and report it once.
  const settled = lost ? `lost:${jobId}` : terminal && job ? `${job.id}:${job.state}` : null
  const handled = useRef<string | null>(null)
  const onFinished = options?.onFinished
  const onFinishedRef = useRef(onFinished)
  useEffect(() => {
    onFinishedRef.current = onFinished
  }, [onFinished])
  useEffect(() => {
    if (!settled || handled.current === settled) return
    handled.current = settled
    void queryClient.invalidateQueries({
      predicate: ({ queryKey }) => queryKey[0] !== 'buildJob' && queryKey[1] === world,
    })
    onFinishedRef.current?.(terminal ? job ?? null : null, {
      startedHere: jobId !== null && startedHere.current === jobId, lost,
    })
  }, [settled, terminal, lost, job, world, queryClient])

  return { job, statusError, hasId: jobId !== null, active, lost, terminal, start, startOptions }
}
