import { applyOrbits, type OrbitInput, type OrbitResult, type OrbitBody } from './orbit'
import type { SystemCatalog } from '../api/catalogAdapter'

export type StellarValues = {
  mass?: number
  luminosity?: number
  temperature?: number
  age_gyr: number
  metallicity: number
}
export type AuthoredStar = Partial<StellarValues> & {
  id: string; name: string; spectral_class: string; luminosity_class?: string; radius?: number
}
export type Protection = 'primary' | 'assets' | 'branch' | 'unsupported'
export type StellarSettings = { protected?: Record<string, Protection>; revision: string; read_only: boolean; stars: AuthoredStar[]; orbits: OrbitInput[]; bodies: OrbitBody[]; epoch?: string }
export type StellarUpdate = { revision: string; star_id: string; values: StellarValues }
export type ResolvedStar = Required<StellarValues> & {
  radius: number; ms_lifetime_gyr: number; evolution_progress: number
  condensation_lines: Record<string, number>
  temperature_warning: boolean; light_warning: boolean; predicted_luminosity: number; predicted_temperature: number
  habitable_zone: Record<string, number>; habitable_zone_center_au: number
  orbits: OrbitResult[]
}
export type Mode = 'mass' | 'luminosity' | 'both'

export function constraints(star: AuthoredStar): StellarValues {
  const { mass, luminosity, temperature, age_gyr, metallicity } = star
  return { mass: mass ?? undefined, luminosity: luminosity ?? undefined, temperature: temperature ?? undefined,
    age_gyr: age_gyr ?? 4.6, metallicity: metallicity ?? 0 }
}

export function modeOf(values: StellarValues): Mode {
  if (values.mass === undefined) return 'luminosity'
  return values.luminosity === undefined ? 'mass' : 'both'
}

export function switchMode(values: StellarValues, mode: Mode, preview?: ResolvedStar): StellarValues {
  return {
    age_gyr: values.age_gyr, metallicity: values.metallicity,
    mass: mode === 'luminosity' ? undefined : values.mass ?? preview?.mass ?? 1,
    luminosity: mode === 'mass' ? undefined : values.luminosity ?? preview?.luminosity ?? 1,
    temperature: mode === 'both' ? values.temperature : undefined,
  }
}

export function previewCatalog(catalog: SystemCatalog, id: string, star: ResolvedStar) {
  return { ...applyOrbits(catalog, star.orbits),
    stars: catalog.stars?.map(entry => entry.id !== id ? entry : {
      ...entry, mass_sol: star.mass, radius_sol: star.radius, temperature_k: star.temperature, luminosity_sol: star.luminosity,
      age_gyr: star.age_gyr, evolution_progress: star.evolution_progress, ms_lifetime_gyr: star.ms_lifetime_gyr,
      habitable_zone: star.habitable_zone, habitable_zone_center_au: star.habitable_zone_center_au,
    }),
  }
}
