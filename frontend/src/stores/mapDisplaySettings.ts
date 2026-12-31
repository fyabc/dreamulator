import { create } from 'zustand'
import { SETTLEMENT_TIER_ORDER, settlementDisplayTier, type SettlementFunction, type DisplayTier } from '../api/settlements'
import { SETTLEMENT_FUNCTION_ORDER } from '../viewers/map/settlementLayer'

const STORAGE_KEY = 'dreamulator-map-display-settings'

export const inspectorDetailKeys = ['grid', 'geology', 'climate', 'currents', 'ecology', 'civilization'] as const
type InspectorDetail = typeof inspectorDetailKeys[number]

export type KoppenBasis = 'reference' | 'local'

interface MapDisplayPreferences {
  koppenBasis: KoppenBasis
  /** Real-time GPU hillshade relief on satellite imagery and terrain layers. */
  hillshade: boolean
  /** Render wind and ocean-current layers as advected particle trails instead of arrows. */
  particleMode: boolean
  /** Draw coastline outlines on thematic layers (hidden on satellite imagery and truth). */
  showCoastlines: boolean
  inspectorDetails: Partial<Record<InspectorDetail, boolean>>
  /** Smallest settlement tier the settlement layer shows; zoom LOD can still hide more. */
  settlementMinTier: DisplayTier
  /** Primary functions the settlement layer shows. */
  settlementFunctions: SettlementFunction[]
  /** Draw settlement name labels (sparse by zoom). */
  settlementLabels: boolean
}

export type NamingView = 'local' | 'origin' | 'trait'

export interface MapDisplaySettingsState extends MapDisplayPreferences {
  showSitingWater: boolean
  setShowSitingWater: (enabled: boolean) => void
  namingView: NamingView
  setNamingView: (view: NamingView) => void
  setKoppenBasis: (basis: KoppenBasis) => void
  setHillshade: (enabled: boolean) => void
  setParticleMode: (enabled: boolean) => void
  setShowCoastlines: (enabled: boolean) => void
  setInspectorDetail: (detail: InspectorDetail, enabled: boolean) => void
  setSettlementMinTier: (tier: DisplayTier) => void
  setSettlementFunction: (fn: SettlementFunction, enabled: boolean) => void
  setSettlementLabels: (enabled: boolean) => void
}

const defaults: MapDisplayPreferences = {
  koppenBasis: 'reference',
  hillshade: false,
  particleMode: false,
  showCoastlines: true,
  inspectorDetails: {},
  settlementMinTier: 'town',
  settlementFunctions: [...SETTLEMENT_FUNCTION_ORDER],
  settlementLabels: true,
}

function loadInitial(): MapDisplayPreferences {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return defaults
    const parsed = JSON.parse(raw) as Partial<MapDisplayPreferences>
    const savedTier = settlementDisplayTier(parsed.settlementMinTier ?? defaults.settlementMinTier)
    const settlementMinTier = SETTLEMENT_TIER_ORDER.includes(savedTier) ? savedTier : defaults.settlementMinTier
    const settlementFunctions = Array.isArray(parsed.settlementFunctions)
      ? SETTLEMENT_FUNCTION_ORDER.filter((fn) => (parsed.settlementFunctions as unknown[]).includes(fn))
      : [...defaults.settlementFunctions]
    return {
      koppenBasis: parsed.koppenBasis === 'local' ? 'local' : 'reference',
      hillshade: Boolean(parsed.hillshade),
      particleMode: Boolean(parsed.particleMode),
      showCoastlines: parsed.showCoastlines ?? true,
      inspectorDetails: parsed.inspectorDetails ?? {},
      settlementMinTier,
      settlementFunctions,
      settlementLabels: typeof parsed.settlementLabels === 'boolean' ? parsed.settlementLabels : defaults.settlementLabels,
    }
  } catch {
    return defaults
  }
}

function save({
  koppenBasis, hillshade, particleMode, showCoastlines, inspectorDetails, settlementMinTier, settlementFunctions, settlementLabels,
}: MapDisplayPreferences) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      koppenBasis, hillshade, particleMode, showCoastlines, inspectorDetails, settlementMinTier, settlementFunctions, settlementLabels,
    }))
  } catch {
    // ignore storage quota / private mode errors
  }
}

export const useMapDisplaySettings = create<MapDisplaySettingsState>((set, get) => ({
  ...loadInitial(),
  showSitingWater: false,
  setShowSitingWater: showSitingWater => set({ showSitingWater }),
  namingView: 'local',
  setNamingView: namingView => set({ namingView }),
  setKoppenBasis: koppenBasis => {
    set({ koppenBasis })
    save(get())
  },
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
  setSettlementMinTier: (settlementMinTier) => {
    set({ settlementMinTier })
    save(get())
  },
  setSettlementFunction: (fn, enabled) => {
    set((state) => ({
      settlementFunctions: SETTLEMENT_FUNCTION_ORDER.filter((candidate) =>
        candidate === fn ? enabled : state.settlementFunctions.includes(candidate)),
    }))
    save(get())
  },
  setSettlementLabels: (settlementLabels) => {
    set({ settlementLabels })
    save(get())
  },
}))
