import type { LocalProject } from '../projects/elevationProject'
import { removalGroup, type Addition, type Removal, type Proposal } from './structure'
import type { Protection } from './model'
import { planetTypes, type OrbitInput, type BodyUpdate, type OrbitUpdate, type OrbitBody, type OrbitResult } from './orbit'
import { EARTH_RADIUS_KM } from '../viewers/utils/scale'
import { parse, parseDocument } from 'yaml'
import { jsonBlob, readCreationSnapshot, writeCreationSnapshot } from '../projects/creationSnapshot'
import { heightmapCreationPath } from '../projects/heightmapWorld'
import type { AuthoredStar, StellarUpdate } from './model'

const planetsPath = 'layers/geological/input/planets.yaml'
const path = 'layers/astronomy/input/stellar.yaml'
async function readSystem(archive: Blob) {
  const { files, id } = await readCreationSnapshot(archive)
  const text = await files.get(path)?.text()
  if (!text) throw new Error('Missing stellar input')
  const document = parseDocument(text)
  const stars: AuthoredStar[] = document.toJS()?.stars
  if (document.errors.length || !Array.isArray(stars) || document.get('_inherit')) throw new Error('Invalid stellar input')
  return { files, id, document, stars }
}

export async function readBrowserStars(archive: Blob) {
  return (await readSystem(archive)).stars
}

export async function readBrowserSystem(archive: Blob, project?: LocalProject) {
  const { stars, files, document } = await readSystem(archive)
  const input = document.toJS()
  const geology = await files.get(planetsPath)?.text()
  const bodies = new Map<string, OrbitBody>()
  for (const { id, name, mass_earth, radius_km } of input.bodies ?? []) bodies.set(id, { id, name, mass_earth, radius_km })
  const entries = geology ? parse(geology).planets ?? [] : []
  const protection: Record<string, Protection> = {}
  const assets = new Set<string>(Object.keys(project?.build?.maps ?? {}))
  const config = await files.get('world.yaml')?.text()
  for (const id of config ? parse(config).planet_ids ?? [] : []) assets.add(id)
  for (const file of [...files.keys(), ...(project?.build?.files.keys() ?? [])]) {
    if (file.startsWith('maps/')) assets.add(file.split('/')[1])
  }
  for (const layer of project?.layers ?? []) {
    if (layer.kind === 'elevation-source' && layer.location) assets.add(layer.location.planet)
  }
  for (const draft of project?.temperatureDrafts ?? []) assets.add(draft.planet)
  for (const trial of project?.climateTrials ?? []) assets.add(trial.metadata.planet)
  for (const item of project?.refinementConditioning ?? []) assets.add(item.key.split('|')[0])
  for (const { id, name, mass, radius, planet_type } of entries) {
    if (entries[0].id === id) protection[id] = 'primary'
    else if (assets.has(id)) protection[id] = 'assets'
    const old = bodies.get(id)
    bodies.set(id, { id, radius_earth: radius, planet_type: planet_type ?? 'terrestrial', name: name ?? old?.name, mass_earth: mass ?? old?.mass_earth,
      radius_km: radius == null ? old?.radius_km : radius * EARTH_RADIUS_KM })
  }
  for (const b of bodies.values()) if (!b.planet_type) protection[b.id] = 'unsupported'
  return { protected: protection, stars, bodies: [...bodies.values()], orbits: (input.orbits ?? []) as OrbitInput[], epoch: input.reference_epoch?.label }
}

export type SystemEdit = (StellarUpdate | OrbitUpdate | BodyUpdate | Addition | Removal) & {
  resolved: OrbitResult[]; light?: number; proposal?: Proposal
}

export async function writeStructure(archive: Blob, request: Addition | Removal, project?: LocalProject, plan?: Proposal) {
  const { files, id, document } = await readSystem(archive)
  const geology = parseDocument(await files.get(planetsPath)?.text() ?? '')
  if (geology.errors.length || geology.get('_inherit')) throw new Error('Invalid geological input')
  const input = document.toJS()
  const entries = geology.toJS().planets as { id: string; orbits: string }[]
  if (!entries?.length) throw new Error('Missing primary')
  if (request.structure === 'add') {
    const { values } = request
    if (!plan || plan.planet.id !== values.id || plan.body.id !== values.id || plan.orbit.body_id !== values.id ||
        plan.planet.orbits !== values.parent || plan.orbit.parent_id !== values.parent ||
        plan.planet.name !== values.name.trim() || plan.body.name !== plan.planet.name ||
        !plan.planet.name || plan.planet.name.length > 64 || /[\p{C}]/u.test(plan.planet.name) ||
        entries.some(e => e.id === values.id)) throw new Error('Invalid proposal')
    geology.addIn(['planets'], plan.planet)
    for (const [key, value] of [['bodies', plan.body], ['orbits', plan.orbit]] as const) {
      if (!document.has(key)) document.set(key, document.createNode([]))
      document.addIn([key], value)
    }
  } else {
    const system = await readBrowserSystem(archive, project)
    const group = removalGroup(system, request.target)
    if (group.some(key => system.protected[key]) ||
        JSON.stringify([...request.confirmed].sort()) !== JSON.stringify([...group].sort()) ||
        entries.some(e => group.includes(e.orbits) && !group.includes(e.id)) ||
        system.orbits.some(o => group.includes(o.parent_id) && !group.includes(o.body_id))) throw new Error('Protected target')
    for (const [doc, key, field, rows] of [
      [document, 'bodies', 'id', input.bodies], [document, 'orbits', 'body_id', input.orbits],
      [geology, 'planets', 'id', entries],
    ] as const) {
      for (const target of group) {
        if (rows.filter((row: Record<string, string>) => row[field] === target).length !== 1) throw new Error('Ambiguous body')
      }
      for (let i = rows.length - 1; i >= 0; i--) if (group.includes(rows[i][field])) doc.deleteIn([key, i])
    }
  }
  for (const [key, doc] of [[path, document], [planetsPath, geology]] as const) {
    files.set(key, files.has(heightmapCreationPath) ? jsonBlob(doc.toJS()) : new Blob([doc.toString()], { type: 'application/yaml' }))
  }
  return writeCreationSnapshot(id, files)
}

export async function writeBrowserStar(archive: Blob, update: StellarUpdate | OrbitUpdate | BodyUpdate, light?: number, resolved: OrbitResult[] = []) {
  const { files, id, document, stars } = await readSystem(archive)
  const imported = files.has(heightmapCreationPath)
  if ('star_id' in update) {
    const index = stars.findIndex(star => star.id === update.star_id)
    if (index < 0 || (stars[index].luminosity_class ?? 'V') !== 'V' ||
      stars.filter(star => star.id === update.star_id).length !== 1) throw new Error('Unknown main sequence star')
    const { values } = update
    if (!(values.mass || values.luminosity) || !light || !Number.isFinite(light) || light <= 0) throw new Error('Invalid preview')
    for (const key of ['mass', 'luminosity', 'temperature', 'radius', 'age_gyr', 'metallicity'] as const) {
      const value = key === 'radius' ? undefined : values[key]
      const field = ['stars', index, key]
      if (value === undefined) document.deleteIn(field)
      else if (Number.isFinite(value)) document.setIn(field, value)
      else throw new Error('Invalid stellar value')
    }
  } else if ('physical_id' in update) {
    const { physical_id, values } = update
    const planets = parseDocument(await files.get(planetsPath)?.text() ?? '')
    const entries = planets.toJS()?.planets ?? []
    const matches = entries.filter((p: { id: string }) => p.id === physical_id)
    const expected = (document.toJS().orbits ?? []).filter((o: { body_id: string; parent_id: string }) =>
      o.body_id === physical_id || o.parent_id === physical_id)
    if (matches.length !== 1 || planets.errors.length || planets.get('_inherit') ||
        !planetTypes.includes(values.planet_type) || ![values.mass, values.radius].every(v => v > 0 && Number.isFinite(v)) ||
        resolved[0]?.id !== physical_id || resolved.length !== expected.length ||
        expected.some((o: { body_id: string }) => !resolved.some(r => r.id === o.body_id))) throw new Error('Invalid planet preview')
    const index = entries.indexOf(matches[0])
    for (const field of ['mass', 'radius', 'planet_type'] as const) planets.setIn(['planets', index, field], values[field])
    files.set(planetsPath, imported ? jsonBlob(planets.toJS()) : new Blob([planets.toString()], { type: 'application/yaml' }))
  } else if (resolved.length !== 1 || resolved[0].id !== update.body_id) throw new Error('Missing orbit preview')
  const orbits = document.toJS().orbits ?? []
  for (const orbit of resolved) {
    const index = orbits.findIndex((o: { body_id: string }) => o.body_id === orbit.id)
    if (index < 0 || orbit.collision || ![orbit.period, orbit.axis].every(v => v > 0 && Number.isFinite(v))) {
      throw new Error('Invalid orbit')
    }
    if ('physical_id' in update) {
      if (orbits[index].orbit_constraint?.basis === 'period') document.setIn(['orbits', index, 'semi_major_axis_au'], orbit.axis)
      continue
    }
    if ('star_id' in update && !orbit.elements.orbit_constraint) continue
    document.deleteIn(['orbits', index, 'orbit_constraint'])
    for (const [key, value] of Object.entries(orbit.elements)) document.setIn(['orbits', index, key], value)
  }
  if (imported) {
    const creation = JSON.parse(await files.get(heightmapCreationPath)!.text())
    // A cached temperature trial belongs to its original forcing. Keep its files for recovery.
    if (light !== undefined) {
      if (creation.params.luminosity !== light) creation.temperature = false
      creation.params.luminosity = light
    }
    const primary = parse(await files.get(planetsPath)!.text()).planets[0].id
    const principal = resolved.find(r => r.id === primary)
    if (principal) {
      creation.temperature = false
      creation.params.distanceAu = principal.axis
      creation.params.yearDays = principal.period
    }
    files.set(heightmapCreationPath, jsonBlob(creation))
  }
  if (!('physical_id' in update) || resolved.some(r => r.elements.orbit_constraint?.basis === 'period')) {
    files.set(path, imported ? jsonBlob(document.toJS()) : new Blob([document.toString()], { type: 'application/yaml' }))
  }
  return writeCreationSnapshot(id, files)
}
