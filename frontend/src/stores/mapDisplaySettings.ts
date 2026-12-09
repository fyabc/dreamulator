import { create } from 'zustand'

const STORAGE_KEY = 'dreamulator-map-display-settings'

export const inspectorDetailKeys = ['grid', 'geology', 'climate', 'currents', 'ecology', 'civilization'] as const
type InspectorDetail = typeof inspectorDetailKeys[number]

interface MapDisplayPreferences {
  /** Real-time GPU hillshade relief on satellite imagery and terrain layers. */
  hillshade: boolean
  /** Render wind and ocean-current layers as advected particle trails instead of arrows. */
  particleMode: boolean
  /** Draw coastline outlines on thematic layers (hidden on satellite imagery and truth). */
  showCoastlines: boolean
  inspectorDetails: Partial<Record<InspectorDetail, boolean>>
}

export interface MapDisplaySettingsState extends MapDisplayPreferences {
  setHillshade: (enabled: boolean) => void
  setParticleMode: (enabled: boolean) => void
  setShowCoastlines: (enabled: boolean) => void
  setInspectorDetail: (detail: InspectorDetail, enabled: boolean) => void
}

const defaults: MapDisplayPreferences = {
  hillshade: false,
  particleMode: false,
  showCoastlines: true,
  inspectorDetails: {},
}

function loadInitial(): MapDisplayPreferences {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return defaults
    const parsed = JSON.parse(raw) as Partial<MapDisplayPreferences>
    return {
      hillshade: Boolean(parsed.hillshade),
      particleMode: Boolean(parsed.particleMode),
      showCoastlines: parsed.showCoastlines ?? true,
      inspectorDetails: parsed.inspectorDetails ?? {},
    }
  } catch {
    return defaults
  }
}

function save({ hillshade, particleMode, showCoastlines, inspectorDetails }: MapDisplayPreferences) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ hillshade, particleMode, showCoastlines, inspectorDetails }))
  } catch {
    // ignore storage quota / private mode errors
  }
}

export const useMapDisplaySettings = create<MapDisplaySettingsState>((set, get) => ({
  ...loadInitial(),
  setHillshade: (hillshade) => {
    set({ hillshade })
    save(get())
  },
  setParticleMode: (particleMode) => {
    set({ particleMode })
    save(get())
  },
  setShowCoastlines: (showCoastlines) => {
    set({ showCoastlines })
    save(get())
  },
  setInspectorDetail: (detail, enabled) => {
    set((state) => ({ inspectorDetails: { ...state.inspectorDetails, [detail]: enabled } }))
    save(get())
  },
}))
