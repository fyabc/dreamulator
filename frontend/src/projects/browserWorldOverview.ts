import { parse } from 'yaml'
import { readCreationSnapshot, type CreationSnapshot } from './creationSnapshot'
import type { CatalogBody, SystemCatalog } from '../api/catalogAdapter'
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

/** Read the formal world inputs of a browser project. */
async function readOverview(snapshot: CreationSnapshot) {
  const readInput = async (path: string) => {
    const file = snapshot.files.get(path)
    return file ? parse(await file.text(), { version: '1.2' }) : null
  }
  const [world, system, geology] = await Promise.all([
    snapshot.parse('world.yaml'), readInput('layers/astronomy/input/stellar.yaml'),
    readInput('layers/geological/input/planets.yaml'),
  ])
  const stars = entries(system?.stars).map(star => ({ ...star, luminosity_sol: star.luminosity,
    mass_sol: star.mass, radius_sol: star.radius, temperature_k: star.temperature }))
  const orbits = Array.isArray(system?.orbits) ? system.orbits.filter((orbit: Partial<Orbit>): orbit is Orbit =>
    typeof orbit?.body_id === 'string' && typeof orbit.parent_id === 'string') as Orbit[] : []
  const stellarSystem = typeof system?.name === 'string' ? { name: system.name, stars, orbits, bodies: entries(system.bodies),
    description: typeof system.description === 'string' ? system.description : undefined } : null
  const paths = Array.from(snapshot.files.keys())
  const inputs = worldLayers.filter(layer => paths.some(path => path.startsWith(`layers/${layer}/input/`) && path.endsWith('.yaml')))
  return { world, stellarSystem, planets: entries(geology?.planets), inputs }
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
