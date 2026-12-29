import type { SystemCatalog } from '../api/catalogAdapter'
import type { StellarSettings } from './model'

export const angles = ['inclination_deg', 'longitude_ascending_node_deg', 'argument_of_periapsis_deg', 'mean_anomaly_epoch_deg'] as const
export type Basis = 'axis' | 'period' | 'flux' | 'apsides'
type Orientation = Record<typeof angles[number], number>
export type OrbitValues = Orientation & {
  basis: Basis
  axis?: number
  period?: number
  flux?: number
  near?: number
  far?: number
  eccentricity?: number
}
export type OrbitField = Exclude<keyof OrbitValues, 'basis'>
export type Elements = Orientation & {
  semi_major_axis_au: number
  eccentricity: number
  orbit_constraint?: Pick<OrbitValues, 'basis' | 'period' | 'flux' | 'near' | 'far'>
}
export type OrbitInput = Partial<Orientation> & Omit<Elements, keyof Orientation> & {
  body_id: string; parent_id: string; epoch_year?: number
}
export type OrbitUpdate = { body_id: string; revision: string; values: OrbitValues }
export type OrbitResult = {
  id: string; axis: number; period: number; near: number; far: number; flux: number
  instellation_w_m2?: number; year?: number; elements: Elements
  overlaps: string[]; collision: boolean; tidal: boolean; incomplete: boolean; outside?: boolean
}
export const planetTypes = ['terrestrial', 'ocean_world', 'gas_giant', 'ice_giant', 'dwarf'] as const
export type BodyValues = { mass: number; radius: number; planet_type: typeof planetTypes[number] }
export type BodyUpdate = { physical_id: string; revision: string; values: BodyValues }
export type BodyResult = BodyValues & {
  id: string; gravity: number; radius_km: number; density: number; escape: number; orbits: OrbitResult[]
}
export type OrbitBody = { radius_earth?: number; planet_type?: BodyValues['planet_type']; id: string; name?: string; mass_earth?: number; radius_km?: number }

function orientation(input: Partial<Orientation>): Orientation {
  return {
    inclination_deg: input.inclination_deg ?? 0,
    longitude_ascending_node_deg: input.longitude_ascending_node_deg ?? 0,
    argument_of_periapsis_deg: input.argument_of_periapsis_deg ?? 0,
    mean_anomaly_epoch_deg: input.mean_anomaly_epoch_deg ?? 0,
  }
}

export function orbitValues(input: OrbitInput): OrbitValues {
  const lock = input.orbit_constraint
  const size = lock ?? { basis: 'axis' as const, axis: input.semi_major_axis_au }
  return { ...orientation(input), ...size, ...(size.basis === 'apsides' ? {} : { eccentricity: input.eccentricity }) }
}

export function switchBasis(basis: Basis, result: OrbitResult): OrbitValues {
  const pose = orientation(result.elements)
  if (basis === 'apsides') return { ...pose, basis, near: result.near, far: result.far }
  return { ...pose, basis, [basis]: result[basis], eccentricity: result.elements.eccentricity }
}

export function bodyName(system: StellarSettings, id: string) {
  return system.bodies.find(b => b.id === id)?.name ?? system.stars.find(s => s.id === id)?.name ?? id
}

export function applyOrbits(catalog: SystemCatalog, results: OrbitResult[]): SystemCatalog {
  const byId = new Map(results.map(r => [r.id, r]))
  return { ...catalog, orbits: catalog.orbits?.map(o => {
    const preview = byId.get(o.body_id)
    if (!preview) return o
    const e = preview.elements
    const moved = Math.abs(o.semi_major_axis_au - e.semi_major_axis_au) > o.semi_major_axis_au * 1e-12 ||
      Math.abs(o.eccentricity - e.eccentricity) > 1e-12 ||
      angles.slice(0, 3).some(k => (o[k] ?? 0) !== e[k])
    return { ...o, ...e, comparison: moved ? o : undefined }
  }), bodies: catalog.bodies?.map(b => {
    const r = byId.get(b.id)
    if (!r) return b
    return { ...b, orbit: { ...b.orbit, ...r.elements, period_days: r.period },
      derived: { ...b.derived, instellation_earth_ratio: r.flux, instellation_w_m2: r.instellation_w_m2 ?? b.derived?.instellation_w_m2 } }
  }) }
}

export function applyBody(catalog: SystemCatalog, result: BodyResult): SystemCatalog {
  const trial = applyOrbits(catalog, result.orbits)
  return { ...trial, bodies: trial.bodies?.map(b => b.id !== result.id ? b : {
    ...b, physical: { ...b.physical, radius_earth: result.radius, mass_earth: result.mass,
      radius_km: result.radius_km, gravity_m_s2: result.gravity },
  }) }
}
