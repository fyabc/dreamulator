import { create } from 'zustand'

/** Explorer lighting/tone settings. Ambient light replaces Cesium's fixed
 *  vertex-lighting floor (0.3) with a user-controlled sky/ambient term; the
 *  exposure multiplier is a separate readability fallback (canvas brightness)
 *  that leaves the physical lighting untouched. */
const STORAGE_KEY = 'dreamulator-explore-lighting-settings'

export const AMBIENT_MIN = 0
export const AMBIENT_MAX = 0.3
export const AMBIENT_STEP = 0.01
export const AMBIENT_DEFAULT = 0.08

export const EXPOSURE_MIN = 0.6
export const EXPOSURE_MAX = 1.8
export const EXPOSURE_STEP = 0.05
export const EXPOSURE_DEFAULT = 1.0

interface ExploreLightingPreferences {
  ambientLight: number
  exposure: number
}

export interface ExploreLightingSettingsState extends ExploreLightingPreferences {
  setAmbientLight: (value: number) => void
  setExposure: (value: number) => void
  resetDefaults: () => void
}

const defaults: ExploreLightingPreferences = {
  ambientLight: AMBIENT_DEFAULT,
  exposure: EXPOSURE_DEFAULT,
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function loadInitial(): ExploreLightingPreferences {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return defaults
    const parsed = JSON.parse(raw) as Partial<ExploreLightingPreferences>
    const ambient = Number(parsed.ambientLight)
    const exposure = Number(parsed.exposure)
    return {
      ambientLight: Number.isFinite(ambient)
        ? clamp(ambient, AMBIENT_MIN, AMBIENT_MAX) : defaults.ambientLight,
      exposure: Number.isFinite(exposure)
        ? clamp(exposure, EXPOSURE_MIN, EXPOSURE_MAX) : defaults.exposure,
    }
  } catch {
    return defaults
  }
}

function save({ ambientLight, exposure }: ExploreLightingPreferences) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ambientLight, exposure }))
  } catch {
    // ignore storage quota / private mode errors
  }
}

export const useExploreLightingSettings = create<ExploreLightingSettingsState>((set, get) => ({
  ...loadInitial(),
  setAmbientLight: (value) => {
    set({ ambientLight: clamp(value, AMBIENT_MIN, AMBIENT_MAX) })
    save(get())
  },
  setExposure: (value) => {
    set({ exposure: clamp(value, EXPOSURE_MIN, EXPOSURE_MAX) })
    save(get())
  },
  resetDefaults: () => {
    set({ ...defaults })
    save(get())
  },
}))
