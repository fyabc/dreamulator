import { create } from 'zustand'

const STORAGE_KEY = 'dreamulator-map-display-settings'

export interface MapDisplaySettingsState {
  /** Real-time GPU hillshade relief on satellite imagery and terrain layers. */
  hillshade: boolean
  /** Render wind and ocean-current layers as advected particle trails instead of arrows. */
  particleMode: boolean
  setHillshade: (enabled: boolean) => void
  setParticleMode: (enabled: boolean) => void
}

function loadInitial(): { hillshade: boolean; particleMode: boolean } {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return { hillshade: false, particleMode: false }
    const parsed = JSON.parse(raw) as Partial<{ hillshade: boolean; particleMode: boolean }>
    return {
      hillshade: Boolean(parsed.hillshade),
      particleMode: Boolean(parsed.particleMode),
    }
  } catch {
    return { hillshade: false, particleMode: false }
  }
}

function save(state: { hillshade: boolean; particleMode: boolean }) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
  } catch {
    // ignore storage quota / private mode errors
  }
}

export const useMapDisplaySettings = create<MapDisplaySettingsState>((set, get) => ({
  ...loadInitial(),
  setHillshade: (hillshade) => {
    set({ hillshade })
    save({ hillshade, particleMode: get().particleMode })
  },
  setParticleMode: (particleMode) => {
    set({ particleMode })
    save({ hillshade: get().hillshade, particleMode })
  },
}))
