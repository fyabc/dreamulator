import { create } from 'zustand'

export type StellarZoomTarget = 'explore' | 'globe' | 'off'

export interface CrossScaleZoomFlags {
  globeToStellar: boolean
  globeToRegion: boolean
  mapToStellar: boolean
  mapToRegion: boolean
  regionToGlobal: boolean
  regionToExplore: boolean
  exploreToStellar: boolean
}

export type CrossScaleZoomKey = keyof CrossScaleZoomFlags

export const DEFAULT_CROSS_SCALE_ZOOM: CrossScaleZoomFlags = {
  globeToStellar: true,
  globeToRegion: true,
  mapToStellar: true,
  mapToRegion: true,
  regionToGlobal: true,
  regionToExplore: true,
  exploreToStellar: true,
}

export const DEFAULT_STELLAR_ZOOM_TARGET: StellarZoomTarget = 'explore'

const STORAGE_KEY = 'dreamulator-cross-scale-zoom'

export function isStellarZoomTarget(value: unknown): value is StellarZoomTarget {
  return value === 'explore' || value === 'globe' || value === 'off'
}

interface StoredZoomState {
  flags: CrossScaleZoomFlags
  stellarZoomTarget: StellarZoomTarget
}

function readInitial(): StoredZoomState {
  const defaults: StoredZoomState = {
    flags: { ...DEFAULT_CROSS_SCALE_ZOOM },
    stellarZoomTarget: DEFAULT_STELLAR_ZOOM_TARGET,
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return defaults
    const parsed = JSON.parse(raw) as Partial<CrossScaleZoomFlags> & {
      regionToLocal3d?: boolean
      local3dToRegion?: boolean
      // Legacy keys from before explorer zoom-out and the stellar zoom-in target.
      exploreToRegion?: boolean
      stellarToGlobe?: boolean
      stellarZoomTarget?: unknown
    }
    const flags: CrossScaleZoomFlags = {
      globeToStellar: parsed.globeToStellar ?? true,
      globeToRegion: parsed.globeToRegion ?? true,
      mapToStellar: parsed.mapToStellar ?? true,
      mapToRegion: parsed.mapToRegion ?? true,
      regionToGlobal: parsed.regionToGlobal ?? true,
      regionToExplore: parsed.regionToExplore ?? parsed.regionToLocal3d ?? true,
      exploreToStellar: parsed.exploreToStellar ?? parsed.exploreToRegion ?? parsed.local3dToRegion ?? true,
    }
    const stellarZoomTarget: StellarZoomTarget = isStellarZoomTarget(parsed.stellarZoomTarget)
      ? parsed.stellarZoomTarget
      : parsed.stellarToGlobe === false
        ? 'off'
        : 'explore'
    return { flags, stellarZoomTarget }
  } catch {
    return defaults
  }
}

function writeStorage(flags: CrossScaleZoomFlags, stellarZoomTarget: StellarZoomTarget) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...flags, stellarZoomTarget }))
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

interface CrossScaleZoomStore extends CrossScaleZoomFlags {
  stellarZoomTarget: StellarZoomTarget
  setFlag: (key: CrossScaleZoomKey, value: boolean) => void
  setStellarZoomTarget: (target: StellarZoomTarget) => void
  resetDefaults: () => void
}

const initialZoomState = readInitial()

export const useCrossScaleZoomStore = create<CrossScaleZoomStore>((set) => ({
  ...initialZoomState.flags,
  stellarZoomTarget: initialZoomState.stellarZoomTarget,
  setFlag: (key, value) =>
    set((state) => {
      const next: CrossScaleZoomFlags = {
        globeToStellar: state.globeToStellar,
        globeToRegion: state.globeToRegion,
        mapToStellar: state.mapToStellar,
        mapToRegion: state.mapToRegion,
        regionToGlobal: state.regionToGlobal,
        regionToExplore: state.regionToExplore,
        exploreToStellar: state.exploreToStellar,
        [key]: value,
      }
      writeStorage(next, state.stellarZoomTarget)
      return { [key]: value }
    }),
  setStellarZoomTarget: (target) =>
    set((state) => {
      const flags: CrossScaleZoomFlags = {
        globeToStellar: state.globeToStellar,
        globeToRegion: state.globeToRegion,
        mapToStellar: state.mapToStellar,
        mapToRegion: state.mapToRegion,
        regionToGlobal: state.regionToGlobal,
        regionToExplore: state.regionToExplore,
        exploreToStellar: state.exploreToStellar,
      }
      writeStorage(flags, target)
      return { stellarZoomTarget: target }
    }),
  resetDefaults: () => {
    writeStorage(DEFAULT_CROSS_SCALE_ZOOM, DEFAULT_STELLAR_ZOOM_TARGET)
    set({ ...DEFAULT_CROSS_SCALE_ZOOM, stellarZoomTarget: DEFAULT_STELLAR_ZOOM_TARGET })
  },
}))
