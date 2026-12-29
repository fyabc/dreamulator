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
  daylight?: { stars: readonly { id: string }[]; commit: (days: number) => void }
}

const THROTTLE_MS = 100

export interface ExploreSkyState {
  result: SkyEphemerisResult | undefined
  error: string | null
}

/** Choose a well-lit arrival from samples of one local solar day. This only
 * selects a clock setting. The renderer still uses the actual ephemeris. */
export async function cityDaylight(
  start: SkyEphemerisResult, stars: readonly { id: string }[],
  sample: (at: number) => Promise<SkyEphemerisResult>,
) {
  const primary = start.targets.find(t => stars.some(star => star.id === t.body_id))
  const day = start.solar_day_days
  if (!primary || primary.altitude_deg >= 10 || !day || !Number.isFinite(day)) return start
  const times = [1, 2, 3].map(i => start.at_days + i * Math.abs(day) / 4)
  const candidates = await Promise.all(times.map(at => sample(at).catch(() => start)))
  let best = start
  let highest = Math.max(0, primary.altitude_deg)
  for (const sky of candidates) {
    const altitude = sky.targets.find(t => t.body_id === primary.body_id)?.altitude_deg
    if (altitude !== undefined && altitude > highest) {
      highest = altitude
      best = sky
    }
  }
  return best
}

export function useExploreSky({ world, branch, observerId, lat, lon, atDays, enabled, daylight }: ExploreSkyParams): ExploreSkyState {
  const arrived = useRef(false)
  const [result, setResult] = useState<SkyEphemerisResult | undefined>(undefined)
  const [error, setError] = useState<string | null>(null)
  const paramsRef = useRef({ world, branch, observerId, lat, lon, atDays, daylight })
  paramsRef.current = { world, branch, observerId, lat, lon, atDays, daylight }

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
      const signature = (at: number) => [p.world, p.branch ?? '', p.observerId, qLat, qLon, at.toFixed(4)].join('|')
      const sig = signature(p.atDays)
      if (sig === lastSig) return
      const now = performance.now()
      if (now - lastAt < THROTTLE_MS) return
      lastSig = sig
      lastAt = now
      inFlight = true
      const from = p.observerId
      const sample = (at: number) => fetchSkyFast(p.world, { from, lat: qLat, lon: qLon, at, branch: p.branch })
      sample(p.atDays)
        .then(async (next) => {
          if (cancelled) return
          if (!arrived.current && p.daylight && paramsRef.current.daylight) {
            const selected = await cityDaylight(next, p.daylight.stars, sample)
            if (cancelled) return
            if (selected !== next && paramsRef.current.daylight) {
              next = selected
              lastSig = signature(selected.at_days)
              p.daylight.commit(selected.at_days)
            }
          }
          arrived.current = true
          setResult(next)
          setError(null)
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
