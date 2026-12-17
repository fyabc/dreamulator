import { createContext, useContext } from 'react'
import { create } from 'zustand'
import { isStaticMode } from '../api/mode'

/** Developer-mode flag — gates diagnostic layers (ΔT/ΔP error heatmaps) that
 *  are useful to engine authors but noise for end users.  Persisted so it
 *  survives a reload; default off. */
const STORAGE_KEY = 'dreamulator-dev-mode'
export const developerModeAvailable = !isStaticMode() || import.meta.env.VITE_DEVELOPER_MODE === '1' ||
  import.meta.env.VITE_OUR_WEB_EPS_PREVIEW === '1'

function initialDevMode(): boolean {
  if (!developerModeAvailable) return false
  try {
    return localStorage.getItem(STORAGE_KEY) === 'true'
  } catch {
    return false
  }
}

interface DevModeState {
  devMode: boolean
  setDevMode: (on: boolean) => void
}

export const useDevModeStore = create<DevModeState>((set) => ({
  devMode: initialDevMode(),
  setDevMode: (on) => {
    if (!developerModeAvailable) return
    try {
      localStorage.setItem(STORAGE_KEY, String(on))
    } catch {
      /* localStorage unavailable (private window) — non-fatal */
    }
    set({ devMode: on })
  },
}))

export const DeveloperModeOverride = createContext(false)

export function useDeveloperMode() {
  const forced = useContext(DeveloperModeOverride)
  const preference = useDevModeStore(state => state.devMode)
  return { enabled: forced || preference, forced }
}
