import { create } from 'zustand'

/** Explore-view preferences. `orbitLiftoffDeg` is the horizon dip angle (also the
 *  central half-angle of the surface cap visible from the camera) at which a
 *  ground wheel-out bird's-eye hands over to orbit. Because the horizon dip
 *  depends only on height/radius (cos γ = R/(R+h)), the angle is the same on
 *  every body while the actual height scales with the planet's radius:
 *  h = R(1/cos γ − 1). `null` disables the hand-over entirely (the wheel only
 *  zooms the view and never enters orbit). */
const EARTH_RADIUS_M = 6_371_000
/** Angle equivalent to 1500 m above Earth's surface (≈1.24°). */
export const DEFAULT_ORBIT_LIFTOFF_DEG = Math.acos(EARTH_RADIUS_M / (EARTH_RADIUS_M + 1500)) * 180 / Math.PI
export const ORBIT_LIFTOFF_MIN_DEG = 0.5
export const ORBIT_LIFTOFF_MAX_DEG = 8

function clampDeg(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_ORBIT_LIFTOFF_DEG
  return Math.min(ORBIT_LIFTOFF_MAX_DEG, Math.max(ORBIT_LIFTOFF_MIN_DEG, value))
}

/** Height above the surface for a horizon dip angle on a planet of radiusM. */
export function orbitLiftoffHeightM(deg: number, radiusM: number): number {
  return radiusM * (1 / Math.cos(deg * Math.PI / 180) - 1)
}

function readInitial(): number | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return DEFAULT_ORBIT_LIFTOFF_DEG
    const parsed = JSON.parse(raw) as { orbitLiftoffDeg?: number | null }
    if (parsed.orbitLiftoffDeg === null) return null
    return parsed.orbitLiftoffDeg === undefined ? DEFAULT_ORBIT_LIFTOFF_DEG : clampDeg(parsed.orbitLiftoffDeg)
  } catch {
    return DEFAULT_ORBIT_LIFTOFF_DEG
  }
}

const STORAGE_KEY = 'dreamulator-explore-settings'

interface ExploreSettingsState {
  orbitLiftoffDeg: number | null
  setOrbitLiftoffDeg: (value: number | null) => void
}

export const useExploreSettings = create<ExploreSettingsState>((set) => ({
  orbitLiftoffDeg: readInitial(),
  setOrbitLiftoffDeg: (value) => {
    const next = value === null ? null : clampDeg(value)
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ orbitLiftoffDeg: next }))
    } catch {
      /* localStorage unavailable — non-fatal */
    }
    set({ orbitLiftoffDeg: next })
  },
}))
