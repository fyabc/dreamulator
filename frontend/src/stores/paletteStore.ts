/**
 * Satellite palette overrides: a purely frontend concern (author ruling
 * 2026-12-17).  palettes.json (bundled) is the default table; edits live in
 * this store and persist in localStorage per browser.  No server writes, no
 * server reloads, no mirror/server divergence: reset is synchronous and local.
 * The surface composer reads `tables` and recomposes on change.
 */

import { create } from 'zustand'
import palettesJson from '@dreamulator/palettes'
import type { PaletteTables } from '../viewers/map/surfaceComposer'

interface PaletteFile {
  categorical: {
    satellite_reflectance?: Record<string, [number, number, number]>
    whittaker?: Record<string, string>
  }
}
const bundled = (palettesJson as unknown as PaletteFile).categorical
const BASE: PaletteTables = {
  reflectance: bundled.satellite_reflectance ?? {},
  whittaker: bundled.whittaker ?? {},
}
const LOCAL_KEY = 'dreamulator-palette-overrides'

function hexToTriple(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16)
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]
}

export function tripleToHex(t: [number, number, number]): string {
  const c = (v: number) => Math.round(v * 255).toString(16).padStart(2, '0')
  return `#${c(t[0])}${c(t[1])}${c(t[2])}`
}

function loadOverrides(): Record<string, string> {
  try {
    const parsed = JSON.parse(localStorage.getItem(LOCAL_KEY) ?? '{}') as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const entries = Object.entries(parsed as Record<string, unknown>)
        .filter(([, v]) => typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v as string))
      return Object.fromEntries(entries) as Record<string, string>
    }
    return {}
  } catch {
    return {}
  }
}

function buildTables(overrides: Record<string, string>, source: PaletteTables = BASE): PaletteTables {
  const reflectance = { ...source.reflectance }
  for (const [name, hex] of Object.entries(overrides)) {
    if (name in reflectance) reflectance[name] = hexToTriple(hex)
  }
  return { reflectance, whittaker: source.whittaker }
}

interface PaletteState {
  overrides: Record<string, string>
  tables: PaletteTables
  baseTables: PaletteTables
  savedAt: number | null
  setBiome: (name: string, hex: string) => void
  reset: () => void
  save: () => void
}

export const usePaletteStore = create<PaletteState>((set, get) => ({
  overrides: loadOverrides(),
  tables: buildTables(loadOverrides()),
  baseTables: BASE,
  savedAt: null,
  setBiome: (name, hex) => {
    const overrides = { ...get().overrides, [name]: hex }
    set({ overrides, tables: buildTables(overrides, get().baseTables) })
  },
  reset: () => {
    localStorage.removeItem(LOCAL_KEY)
    set({ overrides: {}, tables: buildTables({}, get().baseTables), savedAt: null })
  },
  save: () => {
    localStorage.setItem(LOCAL_KEY, JSON.stringify(get().overrides))
    set({ savedAt: Date.now() })
  },
}))

// Dev-only debug handle: inspect the live palette source from the console.
if (import.meta.env.DEV && typeof window !== 'undefined') {
  (window as unknown as Record<string, unknown>).__palette = usePaletteStore
}
