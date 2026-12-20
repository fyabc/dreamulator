import { create } from 'zustand'
import type { SettlementTier } from '../api/settlements'

const STORAGE_KEY = 'dreamulator-map-display-settings'
const SETTLEMENT_TIERS: readonly SettlementTier[] = ['hamlet', 'village', 'town', 'city', 'metropolis']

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
  /** Smallest settlement tier the settlement layer shows; zoom LOD can still hide more. */
  settlementMinTier: SettlementTier
}

export interface MapDisplaySettingsState extends MapDisplayPreferences {
  setHillshade: (enabled: boolean) => void
  setParticleMode: (enabled: boolean) => void
  setShowCoastlines: (enabled: boolean) => void
  setInspectorDetail: (detail: InspectorDetail, enabled: boolean) => void
  setSettlementMinTier: (tier: SettlementTier) => void
}

const defaults: MapDisplayPreferences = {
  hillshade: false,
  particleMode: false,
  showCoastlines: true,
  inspectorDetails: {},
  settlementMinTier: 'town',
}

function loadInitial(): MapDisplayPreferences {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return defaults
    const parsed = JSON.parse(raw) as Partial<MapDisplayPreferences>
    const settlementMinTier = SETTLEMENT_TIERS.includes(parsed.settlementMinTier as SettlementTier)
      ? parsed.settlementMinTier as SettlementTier
      : defaults.settlementMinTier
    return {
      hillshade: Boolean(parsed.hillshade),
      particleMode: Boolean(parsed.particleMode),
      showCoastlines: parsed.showCoastlines ?? true,
      inspectorDetails: parsed.inspectorDetails ?? {},
      settlementMinTier,
    }
  } catch {
    return defaults
  }
}

function save({ hillshade, particleMode, showCoastlines, inspectorDetails, settlementMinTier }: MapDisplayPreferences) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      hillshade, particleMode, showCoastlines, inspectorDetails, settlementMinTier,
    }))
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
  setSettlementMinTier: (settlementMinTier) => {
    set({ settlementMinTier })
    save(get())
  },
}))
