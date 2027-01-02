import { parse } from 'yaml'
import { readCreationSnapshot, type CreationSnapshot } from './creationSnapshot'
import type { CatalogBody, SystemCatalog } from '../api/catalogAdapter'
import type { LocalProject } from './elevationProject'
import { EARTH_RADIUS_KM } from '../viewers/utils/scale'
import { heightmapCreationPath, heightmapPlanet } from './heightmapWorld'
import { worldLayers } from './worldLayers'

type SnapshotEntry = Record<string, unknown> & { id: string }
type Orbit = { body_id: string; parent_id: string; semi_major_axis_au?: number; eccentricity?: number }

function entries(value: unknown): SnapshotEntry[] {
  return Array.isArray(value) ? value.filter((item): item is SnapshotEntry => typeof item?.id === 'string') : []
}
export async function readBrowserWorldOverview(archive: Blob) {
  return readOverview(await readCreationSnapshot(archive))
}

async function readYaml(file?: Blob) {
  return file ? parse(await file.text(), { version: '1.2' }) : null
}

async function bodyInputs({ files }: CreationSnapshot) {
  const [system, geology] = await Promise.all([
    readYaml(files.get('layers/astronomy/input/stellar.yaml')),
    readYaml(files.get('layers/geological/input/planets.yaml')),
  ])
  return { system, planets: entries(Array.isArray(geology) ? geology : geology?.planets) }
}

/** Read the formal world inputs of a browser project. */
async function readOverview(snapshot: CreationSnapshot) {
  const [world, { system, planets }] = await Promise.all([snapshot.parse('world.yaml'), bodyInputs(snapshot)])
  const stars = entries(system?.stars).map(star => ({ ...star, luminosity_sol: star.luminosity,
    mass_sol: star.mass, radius_sol: star.radius, temperature_k: star.temperature }))
  const orbits = Array.isArray(system?.orbits) ? system.orbits.filter((orbit: Partial<Orbit>): orbit is Orbit =>
    typeof orbit?.body_id === 'string' && typeof orbit.parent_id === 'string') as Orbit[] : []
  const stellarSystem = typeof system?.name === 'string' ? { name: system.name, stars, orbits, bodies: entries(system.bodies),
    description: typeof system.description === 'string' ? system.description : undefined } : null
  const paths = Array.from(snapshot.files.keys())
  const inputs = worldLayers.filter(layer => paths.some(path => path.startsWith(`layers/${layer}/input/`) && path.endsWith('.yaml')))
  return { world, stellarSystem, planets, inputs }
}

// Match /planets for mapped bodies absent from the authored geological list.
// Omit unknown fields so a sparse catalog cannot erase stellar input values.
function mappedPlanet(id: string, body?: CatalogBody & { planet_type?: string }): SnapshotEntry {
  const physical = body?.physical
  const fields = {
    mass: physical?.mass_earth, radius: physical?.radius_earth, rotation_period_days: physical?.rotation_period_days,
    axial_tilt_deg: physical?.axial_tilt_deg, albedo: physical?.albedo, atmosphere: body?.atmosphere,
    hydrosphere: body?.hydrosphere, lithosphere: body?.lithosphere, magnetic_field_strength: body?.magnetic_field_strength_ut,
  }
  return { id, name: body?.name || id, orbits: body?.parent_id || '', planet_type: body?.body_type || body?.planet_type || 'planet',
    ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value != null)) }
}

/** The caller resolves the branch once for both catalogs, including inherited build files. */
export async function readBrowserMapBodies({ creationSnapshot, build }: LocalProject) {
  const [{ system, planets }, derived, catalog] = await Promise.all([
    creationSnapshot ? readCreationSnapshot(creationSnapshot).then(bodyInputs) : { system: null, planets: [] as SnapshotEntry[] },
    readYaml(build?.files.get('layers/astronomy/derived/stellar_derived.yaml')),
    readYaml(build?.files.get('layers/astronomy/derived/system_catalog.yaml')) as Promise<SystemCatalog | null>,
  ])
  const starsById = new Map(entries(derived?.stars).map(star => [star.id, star]))
  const stars = entries(system?.stars).map(star => starsById.has(star.id)
    ? { ...star, derived: starsById.get(star.id) } : star)
  const parents = new Map<string, string>()
  for (const orbit of system?.orbits ?? []) parents.set(orbit.body_id, orbit.parent_id)
  const authored = new Map(planets.map(planet => [planet.id, planet]))
  // /stellar uses Earth radii. Explicit geological inputs override duplicate physical fields.
  const bodies = entries(system?.bodies).map(body => {
    const planet = authored.get(body.id)
    // The API applies the geological override in kilometres before normalizing.
    const radiusKm = typeof planet?.radius === 'number' ? planet.radius * EARTH_RADIUS_KM : body.radius_km
    const row: SnapshotEntry = { id: body.id, name: body.name, planet_type: body.body_type ?? 'natural_satellite',
      mass: planet?.mass ?? body.mass_earth ?? 0, radius: typeof radiusKm === 'number' ? radiusKm / EARTH_RADIUS_KM : 0,
      orbits: parents.get(body.id) ?? '' }
    for (const key of ['rotation_period_days', 'axial_tilt_deg', 'albedo']) {
      const value = planet?.[key] ?? body[key]
      if (value != null) row[key] = value
    }
    for (const key of ['surface', 'description']) if (key in body) row[key] = body[key]
    return row
  })
  const byId = new Map(catalog?.bodies?.map(body => [body.id, body]))
  for (const id of Object.keys(build?.maps ?? {}).sort()) {
    if (!authored.has(id)) planets.push(mappedPlanet(id, byId.get(id)))
  }
  return { stellar: { ...system, stars, bodies }, planets }
}

/** Provide the catalog fields required by the map before a heightmap world is built. */
export async function readBrowserHeightmapCatalog(archive: Blob): Promise<SystemCatalog> {
  const snapshot = await readCreationSnapshot(archive)
  const [{ stellarSystem, planets }, creation] = await Promise.all([
    readOverview(snapshot), snapshot.parse(heightmapCreationPath),
  ])
  const planet = planets.find(entry => entry.id === heightmapPlanet)
  const orbit = stellarSystem?.orbits.find(entry => entry.body_id === heightmapPlanet)
  if (!planet || !orbit) throw new Error('Browser world is missing its planet or stellar orbit')
  const body: CatalogBody = {
    id: planet.id,
    name: typeof planet.name === 'string' ? planet.name : undefined,
    parent_id: orbit.parent_id,
    orbit: {
      semi_major_axis_au: orbit.semi_major_axis_au,
      eccentricity: orbit.eccentricity,
      period_days: typeof creation?.params?.yearDays === 'number' ? creation.params.yearDays : undefined,
    },
    physical: {
      mass_earth: planet.mass as number | undefined,
      radius_earth: planet.radius as number | undefined,
      rotation_period_days: planet.rotation_period_days as number | undefined,
      axial_tilt_deg: planet.axial_tilt_deg as number | undefined,
      albedo: planet.albedo as number | undefined,
    },
    atmosphere: planet.atmosphere as CatalogBody['atmosphere'],
  }
  return { bodies: [body], stars: stellarSystem?.stars.map(star => ({
    id: star.id,
    luminosity_sol: star.luminosity_sol as number | undefined,
    mass_sol: star.mass_sol as number | undefined,
    temperature_k: star.temperature_k as number | undefined,
  })) }
}
