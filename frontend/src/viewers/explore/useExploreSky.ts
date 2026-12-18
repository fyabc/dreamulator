/**
 * Ephemeris feed for the explorer's real sky. Uses the fast path
 * (include_events=false, ~1 ms server-side; static mode runs the same solver
 * in the browser worker) and throttles to ~10 Hz so time playback rotates the
 * sky smoothly without queuing requests. The observer location is quantized
 * to 0.1° for the query key — the ecliptic→planet-fixed orientation does not
 * depend on it; topocentric body parallax at that tolerance is negligible.
 */

import { useEffect, useRef, useState } from 'react'
import { fetchSkyFast } from '../../api/client'
import type { SkyEphemerisResult } from '../sky/types'

interface ExploreSkyParams {
  world: string
  branch: string | null
  observerId: string | null
  lat: number
  lon: number
  atDays: number
  enabled: boolean
}

const THROTTLE_MS = 100

export interface ExploreSkyState {
  result: SkyEphemerisResult | undefined
  error: string | null
}

export function useExploreSky({ world, branch, observerId, lat, lon, atDays, enabled }: ExploreSkyParams): ExploreSkyState {
  const [result, setResult] = useState<SkyEphemerisResult | undefined>(undefined)
  const [error, setError] = useState<string | null>(null)
  const paramsRef = useRef({ world, branch, observerId, lat, lon, atDays })
  paramsRef.current = { world, branch, observerId, lat, lon, atDays }

  useEffect(() => {
    if (!enabled || !observerId) {
      setResult(undefined)
      setError(null)
      return
    }
    let cancelled = false
    let inFlight = false
    let lastAt = 0
    let lastSig = ''
    setResult(undefined)
    setError(null)
    const tick = () => {
      if (cancelled || inFlight) return
      const p = paramsRef.current
      if (!p.observerId) return
      const qLat = Math.round(p.lat * 10) / 10
      const qLon = Math.round(p.lon * 10) / 10
      const sig = `${p.world}|${p.branch ?? ''}|${p.observerId}|${qLat}|${qLon}|${p.atDays.toFixed(4)}`
      if (sig === lastSig) return
      const now = performance.now()
      if (now - lastAt < THROTTLE_MS) return
      lastSig = sig
      lastAt = now
      inFlight = true
      fetchSkyFast(p.world, {
        from: p.observerId,
        lat: qLat,
        lon: qLon,
        at: p.atDays,
        branch: p.branch,
      })
        .then((next) => {
          if (!cancelled) {
            setResult(next)
            setError(null)
          }
        })
        .catch((reason: unknown) => {
          // Keep the default sky and surface the reason (e.g. a body without
          // an authored spin-axis azimuth); retry only when the key changes.
          if (!cancelled && lastSig === sig) {
            setError(reason instanceof Error ? reason.message : String(reason))
          }
        })
        .finally(() => {
          inFlight = false
        })
    }
    tick()
    const id = window.setInterval(tick, 100)
    return () => {
      cancelled = true
      window.clearInterval(id)
    }
  }, [enabled, world, branch, observerId])

  return { result, error }
}
