import { create } from 'zustand'

export interface CrossScaleZoomFlags {
  stellarToGlobe: boolean
  globeToStellar: boolean
  globeToRegion: boolean
  mapToStellar: boolean
  mapToRegion: boolean
  regionToGlobal: boolean
  regionToLocal3d: boolean
  local3dToRegion: boolean
}

export type CrossScaleZoomKey = keyof CrossScaleZoomFlags

export const DEFAULT_CROSS_SCALE_ZOOM: CrossScaleZoomFlags = {
  stellarToGlobe: true,
  globeToStellar: true,
  globeToRegion: true,
  mapToStellar: true,
  mapToRegion: true,
  regionToGlobal: true,
  regionToLocal3d: true,
  local3dToRegion: true,
}

const STORAGE_KEY = 'dreamulator-cross-scale-zoom'

function readInitial(): CrossScaleZoomFlags {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return { ...DEFAULT_CROSS_SCALE_ZOOM }
    const parsed = JSON.parse(raw) as Partial<CrossScaleZoomFlags>
    return {
      stellarToGlobe: parsed.stellarToGlobe ?? true,
      globeToStellar: parsed.globeToStellar ?? true,
      globeToRegion: parsed.globeToRegion ?? true,
      mapToStellar: parsed.mapToStellar ?? true,
      mapToRegion: parsed.mapToRegion ?? true,
      regionToGlobal: parsed.regionToGlobal ?? true,
      regionToLocal3d: parsed.regionToLocal3d ?? true,
      local3dToRegion: parsed.local3dToRegion ?? true,
    }
  } catch {
    return { ...DEFAULT_CROSS_SCALE_ZOOM }
  }
}

function writeStorage(flags: CrossScaleZoomFlags) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(flags))
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

interface CrossScaleZoomStore extends CrossScaleZoomFlags {
  setFlag: (key: CrossScaleZoomKey, value: boolean) => void
  resetDefaults: () => void
}

export const useCrossScaleZoomStore = create<CrossScaleZoomStore>((set) => ({
  ...readInitial(),
  setFlag: (key, value) =>
    set((state) => {
      const next: CrossScaleZoomFlags = {
        stellarToGlobe: state.stellarToGlobe,
        globeToStellar: state.globeToStellar,
        globeToRegion: state.globeToRegion,
        mapToStellar: state.mapToStellar,
        mapToRegion: state.mapToRegion,
        regionToGlobal: state.regionToGlobal,
        regionToLocal3d: state.regionToLocal3d,
        local3dToRegion: state.local3dToRegion,
        [key]: value,
      }
      writeStorage(next)
      return { [key]: value }
    }),
  resetDefaults: () => {
    writeStorage(DEFAULT_CROSS_SCALE_ZOOM)
    set({ ...DEFAULT_CROSS_SCALE_ZOOM })
  },
}))
