/** Data hooks for the sky view: a react-query for the committed instant
 *  (full, with events) and a latest-wins fast fetch while interacting
 *  (include_events=false, ~ms server-side; single in-flight, abortable).
 */

import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'

import { isStaticMode } from '../../api/mode'
import { api, fetchSkyFast } from '../../api/client'
import type { SkyEphemerisResult, SkyProgress } from './types'

export interface SkyDataParams {
  worldName: string
  observerId: string | null
  branch: string | null
  lat: number
  lon: number
  atCommitted: number
  atLive: number
  interacting: boolean
}

export interface SkyDataState {
  /** The result to render (fast while interacting, full when idle). */
  display: SkyEphemerisResult | undefined
  /** True while the fast path has a newer instant than the full query. */
  fastActive: boolean
  error: Error | null
  phase: 'catalog' | SkyProgress['phase']
  retry: () => void
}

export function useSkyData(params: SkyDataParams): SkyDataState {
  const { worldName, observerId, branch, lat, lon, atCommitted, atLive, interacting } = params

  const scope = JSON.stringify([worldName, observerId, branch, lat, lon])
  const [progress, setProgress] = useState<{ scope: string; at: number; update: SkyProgress }>()
  const query = useQuery({
    queryKey: ['sky', worldName, observerId, branch, lat, lon, atCommitted],
    queryFn: ({ signal }) =>
      api.getSky(worldName, {
        from: observerId ?? undefined,
        lat,
        lon,
        at: atCommitted,
        branch,
      }, signal, update => setProgress({ scope, at: atCommitted, update })),
    enabled: !!worldName && !!observerId,
    retry: false,
    staleTime: 5 * 60_000,
  })

  // Fast path — one in flight, latest wins (probeSeq precedent).
  const [sample, setSample] = useState<{ scope: string; result: SkyEphemerisResult }>()
  const fast = sample?.scope === scope ? sample.result : undefined
  const seqRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    if (!interacting || !observerId) {
      seqRef.current += 1 // invalidate any in-flight fast result
      abortRef.current?.abort()
      return
    }
    const seq = ++seqRef.current
    const controller = new AbortController()
    abortRef.current = controller
    fetchSkyFast(worldName, { from: observerId, lat, lon, at: atLive, branch }, controller.signal)
      .then((result) => {
        if (seq === seqRef.current) setSample({ scope, result })
      })
      .catch(() => {
        /* aborted or superseded — the next drag tick supersedes anyway */
      })
    return () => controller.abort()
    // atLive changes fast during interaction; the seq guard keeps this safe.
  }, [worldName, observerId, branch, lat, lon, atLive, interacting, scope])

  useEffect(() => {
    if (!query.isFetching) setProgress(undefined)
  }, [query.isFetching])

  const update = query.isFetching && progress?.scope === scope && progress.at === atCommitted
    ? progress.update : undefined
  const preview = update?.phase === 'events' ? update.preview : undefined

  // Display: the full query is authoritative — but while interacting (the
  // committed instant deliberately lags the live one) and while the full
  // result for a just-committed instant is still ~1 s away, the fast result
  // keeps the sky live.  Without the interacting guard the stale full result
  // for the old committed instant would win and playback would freeze.
  const fullIsCurrent =
    !interacting &&
    query.data !== undefined &&
    Math.abs(query.data.at_days - atCommitted) < 1e-9
  // Keep the last live frame until the committed result arrives, including
  // the small gap between the final animation tick and the pause gesture.
  useEffect(() => {
    if (fullIsCurrent) setSample(undefined)
  }, [fullIsCurrent])
  const display = fullIsCurrent ? query.data : (fast ?? preview ?? query.data)

  return {
    display,
    fastActive: !fullIsCurrent && fast !== undefined,
    error: query.error ?? null,
    phase: update?.phase ?? (isStaticMode() && !display ? 'catalog' : 'positions'),
    retry: () => { void query.refetch() },
  }
}
