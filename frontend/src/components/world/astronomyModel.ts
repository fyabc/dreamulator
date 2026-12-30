import type { CatalogBody, CatalogStar, SystemCatalog } from '../../api/catalogAdapter'

type InputStar = { id: string; name?: string; mass?: number; radius?: number; luminosity?: number
  temperature?: number; spectral_class?: string; luminosity_class?: string; age_gyr?: number }
export interface SystemInputs {
  name?: string
  description?: string
  stars?: InputStar[]
  orbits?: ({ body_id: string; parent_id: string } & CatalogBody['orbit'])[]
  bodies?: (PlanetInput & { body_type?: string; mass_earth?: number; radius_km?: number })[]
}
type PlanetInput = { id: string; name?: string; planet_type?: string; mass?: number; radius?: number
  rotation_period_days?: number; axial_tilt_deg?: number; albedo?: number }

export type AstroEntry = { id: string; depth: number; name?: string; star?: CatalogStar; body?: CatalogBody
  kind: 'star' | 'planet' | 'moon' | 'other' }

/** Input-only worlds have no derived catalog yet. Never manufacture derived values. */
export function inputCatalog(system?: SystemInputs | null, planets: PlanetInput[] = []): SystemCatalog {
  const stars = (system?.stars ?? []).map(star => ({
    ...star, mass_sol: star.mass, luminosity_sol: star.luminosity,
    radius_sol: star.radius, temperature_k: star.temperature,
  }))
  const starIds = new Set(stars.map(star => star.id))
  const bodies = (system?.orbits ?? []).filter(orbit => !starIds.has(orbit.body_id)).map(orbit => {
    const authored = system?.bodies?.find(b => b.id === orbit.body_id)
    const planet = planets.find(p => p.id === orbit.body_id) ?? authored
    return { id: orbit.body_id, name: planet?.name ?? authored?.name, parent_id: orbit.parent_id,
      body_type: authored?.body_type ?? authored?.planet_type ?? planet?.planet_type, orbit,
      physical: planet && { mass_earth: planet.mass ?? authored?.mass_earth,
        radius_earth: planet.radius, radius_km: authored?.radius_km,
        rotation_period_days: planet.rotation_period_days, axial_tilt_deg: planet.axial_tilt_deg, albedo: planet.albedo } }
  })
  return { stars, bodies, target_body_id: planets[0]?.id }
}

/** Preserve siblings in catalog order. A missing parent or a cycle must not hide a body. */
export function astronomyTree(catalog: SystemCatalog) {
  const stars = catalog.stars ?? []
  const bodies = catalog.bodies ?? []
  const children = new Map<string, CatalogBody[]>()
  const ids = new Set(bodies.map(b => b.id))
  const seen = new Set<string>()
  const entries: AstroEntry[] = []
  for (const body of bodies) {
    if (!body.parent_id) continue
    if (!children.has(body.parent_id)) children.set(body.parent_id, [])
    children.get(body.parent_id)!.push(body)
  }
  function visit(body: CatalogBody, depth: number) {
    if (seen.has(body.id)) return
    seen.add(body.id)
    const type = body.body_type ?? ''
    const kind = /asteroid|comet|belt|debris|dwarf/.test(type) ? 'other'
      : type === 'natural_satellite' || ids.has(body.parent_id ?? '') ? 'moon' : 'planet'
    entries.push({ id: body.id, name: body.name, body, kind, depth })
    children.get(body.id)?.forEach(child => visit(child, depth + 1))
  }
  for (const star of stars) {
    entries.push({ id: star.id, name: star.name, star, kind: 'star', depth: 0 })
    children.get(star.id)?.forEach(child => visit(child, 1))
  }
  for (const body of bodies) if (!ids.has(body.parent_id ?? '')) visit(body, 0)
  for (const body of bodies) visit(body, 0)
  return entries
}

export function selectEntry(entries: AstroEntry[], selected?: string, target?: string) {
  return entries.find(item => item.id === selected) ?? entries.find(item => item.id === target)
    ?? entries.find(item => item.body) ?? entries[0]
}
