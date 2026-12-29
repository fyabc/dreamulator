import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../../api/client'
import type { RegionRefinementJob, RegionRefinementSource } from './types'

/** Storage key of the local backend's last job for one selection, used to reconnect after a reload. */
export const regionJobKey = (source: RegionRefinementSource) => `dreamulator-refinement:${JSON.stringify(source)}`
export const ongoingRegionJob = (job: RegionRefinementJob | undefined) =>
  job?.state === 'queued' || job?.state === 'running'

/** The local backend's job for one selection: started from the form, reconnected after a reload. */
export function useLocalRegionJob(source: RegionRefinementSource | null, namespace = '') {
  const queryClient = useQueryClient()
  // The job is followed per selection: another selection has its own stored job, or none.
  const [started, setStarted] = useState<{ source: RegionRefinementSource; id: string } | null>(null)
  const key = source && namespace + regionJobKey(source)
  const jobId = started?.source === source ? started.id : key ? sessionStorage.getItem(key) : null
  const job = useQuery({ queryKey: ['region-refinement-job', jobId], queryFn: () => api.getRegionRefinement(jobId!),
    enabled: jobId !== null, retry: false, refetchInterval: (current) => ongoingRegionJob(current.state.data) ? 1000 : false })
  const start = useMutation({ mutationFn: api.startRegionRefinement, onSuccess: (started) => {
    queryClient.setQueryData(['region-refinement-job', started.id], started)
    if (source && key) {
      sessionStorage.setItem(key, started.id)
      setStarted({ source, id: started.id })
    }
  } })
  const cancel = useMutation({ mutationFn: api.cancelRegionRefinement, onSuccess: () => void job.refetch() })
  return { jobId, job, start, cancel, ongoing: ongoingRegionJob(job.data) }
}

export type LocalRegionJobs = ReturnType<typeof useLocalRegionJob>
