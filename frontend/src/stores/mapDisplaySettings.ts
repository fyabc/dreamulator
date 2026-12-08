import { create } from 'zustand'

const STORAGE_KEY = 'dreamulator-map-display-settings'

export interface MapDisplaySettingsState {
  /** Real-time GPU hillshade relief on satellite imagery and terrain layers. */
  hillshade: boolean
  /** Render wind and ocean-current layers as advected particle trails instead of arrows. */
  particleMode: boolean
  /** Draw coastline outlines on thematic layers (hidden on satellite imagery and truth). */
  showCoastlines: boolean
  setHillshade: (enabled: boolean) => void
  setParticleMode: (enabled: boolean) => void
  setShowCoastlines: (enabled: boolean) => void
}

function loadInitial(): { hillshade: boolean; particleMode: boolean; showCoastlines: boolean } {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return { hillshade: false, particleMode: false, showCoastlines: true }
    const parsed = JSON.parse(raw) as Partial<{ hillshade: boolean; particleMode: boolean; showCoastlines: boolean }>
    return {
      hillshade: Boolean(parsed.hillshade),
      particleMode: Boolean(parsed.particleMode),
      showCoastlines: parsed.showCoastlines ?? true,
    }
  } catch {
    return { hillshade: false, particleMode: false, showCoastlines: true }
  }
}

function save(state: { hillshade: boolean; particleMode: boolean; showCoastlines: boolean }) {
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
    save({ hillshade, particleMode: get().particleMode, showCoastlines: get().showCoastlines })
  },
  setParticleMode: (particleMode) => {
    set({ particleMode })
    save({ hillshade: get().hillshade, particleMode, showCoastlines: get().showCoastlines })
  },
  setShowCoastlines: (showCoastlines) => {
    set({ showCoastlines })
    save({ hillshade: get().hillshade, particleMode: get().particleMode, showCoastlines })
  },
}))
