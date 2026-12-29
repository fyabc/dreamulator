import type { SystemCatalog, CatalogBody } from '../api/catalogAdapter'
import type { StellarSettings } from './model'
import type { BodyValues, OrbitInput } from './orbit'

export const planets = ['rock', 'ocean', 'gas', 'ice', 'dwarf'] as const
export const moons = ['small', 'large', 'icy', 'earthlike'] as const
export type Preset = typeof planets[number] | typeof moons[number]
export type Addition = { structure: 'add'; revision: string; values: { id: string; name: string; parent: string; preset: Preset } }
export type Removal = { structure: 'remove'; revision: string; target: string; confirmed: string[] }
export type Proposal = {
  planet: BodyValues & { name: string; id: string; orbits: string; rotation_period_days: number; axial_tilt_deg: number }
  body: { id: string; name: string; body_type: string }
  orbit: OrbitInput
  period: number
  tight: boolean
}

export function removalGroup(system: Pick<StellarSettings, 'orbits'>, id: string) {
  return [id, ...system.orbits.filter(o => o.parent_id === id).map(o => o.body_id)]
}

// Keep the last built physics for existing bodies. Only reconcile membership
// in the editor until rebuilding supplies a full catalog for new objects.
export function reconcileBodies(catalog: SystemCatalog | undefined, system: StellarSettings | undefined) {
  if (!catalog || !system || system.read_only) return catalog
  const orbits = new Map(system.orbits.map(o => [o.body_id, o]))
  const built = new Set(catalog.bodies?.map(b => b.id))
  const removed = new Set(catalog.orbits?.filter(o => !orbits.has(o.body_id)).map(o => o.body_id))
  const added = system.orbits.filter(o => !built.has(o.body_id))
  if (!removed.size && !added.length) return catalog
  const bodies = (catalog.bodies ?? []).filter(b => !removed.has(b.id))
  const links = (catalog.orbits ?? []).filter(o => !removed.has(o.body_id))
  for (const o of added) {
    const b = system.bodies.find(x => x.id === o.body_id)
    if (!b?.planet_type) continue
    const entry: CatalogBody = {
      id: b.id, name: b.name, parent_id: o.parent_id, in_planets_yaml: true,
      body_type: system.stars.some(s => s.id === o.parent_id) ? 'planet' : 'natural_satellite',
      orbit: o,
      physical: { mass_earth: b.mass_earth, radius_earth: b.radius_earth, radius_km: b.radius_km },
    }
    bodies.push(entry)
    links.push({ ...o, inclination_deg: o.inclination_deg ?? 0 })
  }
  return { ...catalog, bodies, orbits: links }
}
