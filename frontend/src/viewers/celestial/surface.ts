import { starColorCss } from '../sky/bodyColor'

/** Authored body fields used for sky colors (joined from planets.yaml). */
export interface BodyStyle {
  axial_tilt_deg?: number | null
  rotation_period_days?: number | null
  body_type?: string | null
  planet_type?: string | null
  atmosphere?: { surface_pressure_atm?: number | null } | null
  hydrosphere?: { water_coverage?: number | null } | null
}

/** Styles are illustrative, not simulated circulation. Both renderers sample
 * the same unit sphere, with Y along the spin axis. Colours are display RGB. */
export function bodySpin(atDays: number, periodDays?: number | null): number {
  if (!periodDays || !Number.isFinite(periodDays)) return 0
  return 2 * Math.PI * ((atDays / periodDays) % 1)
}

/** Codes for surface.glsl. Actual terrain takes precedence in the map compositor. */
export const Surface = { rock: 0, gas: 1, ice: 2, star: 3 } as const
export function surfaceKind(style: BodyStyle) {
  if (style.body_type === 'star') return Surface.star
  if (style.planet_type === 'gas_giant') return Surface.gas
  if (style.planet_type === 'ice_giant') return Surface.ice
  return Surface.rock
}

export function bodyAtmosphere(style: BodyStyle) {
  const kind = surfaceKind(style)
  if (kind === Surface.gas || kind === Surface.ice) return 1
  return (style.atmosphere?.surface_pressure_atm ?? 0) > 0.01 ? 0.45 : 0
}

export function resolveDisc(diameterPx: number, resolved: boolean) {
  return diameterPx >= (resolved ? 4 : 6)
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x))

function rgbHex(r: number, g: number, b: number): string {
  const hex = (value: number) => Math.round(clamp01(value) * 255).toString(16).padStart(2, '0')
  return `#${hex(r)}${hex(g)}${hex(b)}`
}

/** Base tint for a non-star sky body: authored planet type where available,
 *  neutral tones for satellites and unknown bodies. */
export function bodyStyleColor(style: BodyStyle | null | undefined): string {
  if (!style) return '#c6d2e6'
  if (style.body_type === 'natural_satellite') return '#c2cbd8'
  if (style.body_type === 'dwarf_planet' || style.body_type === 'dwarf') return '#b9b2a4'
  switch (style.planet_type?.toLowerCase()) {
    case 'gas_giant':
      return '#c49a63'
    case 'ice_giant':
      return '#5fa8d3'
    case 'ocean_world':
      return '#2a5db0'
    case 'terrestrial': {
      const water = style.hydrosphere?.water_coverage
      if (typeof water === 'number' && Number.isFinite(water)) {
        const w = clamp01(water)
        return rgbHex(0.25 + (1 - w) * 0.35, 0.3 + w * 0.15, 0.15 + w * 0.55)
      }
      return '#b6ad9c'
    }
    default:
      return '#c6d2e6'
  }
}

export { starColorCss as starBodyColor }

/** Satellites inherit their system's illuminant, even for nested orbits. */
export function hostStar(parent: string, orbits: ReadonlyMap<string, { parent_id: string }>) {
  let id = parent
  for (let i = 0; i <= orbits.size; i++) {
    const orbit = orbits.get(id)
    if (!orbit) return id
    id = orbit.parent_id
  }
  return undefined
}

/** A bounded visual animation, independent of the orbit clock. */
export function stellarConvection(seconds: number): [number, number, number] {
  return [.55 * Math.sin(seconds * .85), .48 * Math.sin(seconds * 1.07), .36 * Math.sin(seconds * 1.31)]
}
