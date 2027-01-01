import type { SettlementDocument, SettlementRecord } from '../api/settlements'
import { findSettlements, settlementUrlKey } from '../api/settlements'
import { surfaceDistanceKm } from '../viewers/explore/exploreCitySelection'
import { identifyNote, type NoteChange, type SettingsFiles } from './settingFiles'
import { sha256 } from './creationSnapshot'
import { worldMapPath } from './worldRoutes'

export type Scope = { world: string; branch: string | null; planet: string }
export type Place = Pick<SettlementRecord, 'id' | 'lat' | 'lon' | 'name' | 'population' | 'tier' | 'primary_function' | 'source' | 'name_source' | 'locked'>
export type Catalog = ReturnType<typeof catalog>
export type Decision = { from: string; to: string | null; revision: string }

export function catalog(world: string, branch: string | null, data: SettlementDocument, radius: number) {
  const scope = { world, branch, planet: data.planet.id }
  const byId = new Map<string, Place>()
  if (!scope.planet || !(radius > 0 && Number.isFinite(radius)) ||
      !Number.isSafeInteger(data.summary.total_population) || data.summary.total_population < 0) throw new Error('invalid')
  for (const { id, lat, lon, name, population, tier, primary_function, source, name_source, locked } of data.settlements) {
    if (!/^civ\/settlement\/[\w-]+$/.test(id) || byId.has(id) || !Number.isFinite(lat) ||
      Math.abs(lat) > 90 || !Number.isFinite(lon) || Math.abs(lon) > 180 ||
      !Number.isFinite(population) || (name != null && typeof name !== 'string')) throw new Error('invalid')
    byId.set(id, { id, lat, lon, name, population, tier, primary_function, source, name_source, locked })
  }
  const places = [...byId.values()].sort((a, b) => b.population - a.population || (a.id < b.id ? -1 : 1))
  return { scope, byId, places, radius, grid: data.grid?.fingerprint, population: data.summary.total_population }
}

export function mapLocation(scope: Scope, id: string) {
  const query = new URLSearchParams({ layer: 'terrain', overlays: 'settlements', settlement: settlementUrlKey(id) })
  if (scope.branch) query.set('branch', scope.branch)
  return worldMapPath(scope.world, scope.planet) + '?' + query
}

// Only explicit identifiers and scoped links are evidence. A word in prose can be a homonym.
export function citations(files: SettingsFiles, scope: Scope) {
  const index = new Map<string, Set<string>>()
  for (const [path, text] of Object.entries(files)) {
    const note = identifyNote(path)
    if (!note || note.trash || /^---\r?\nreference_log: 1\r?\n/.test(text)) continue
    const add = (id: string) => {
      if (!index.has(id)) index.set(id, new Set())
      index.get(id)!.add(path)
    }
    for (const match of text.matchAll(/civ\/settlement\/[\w-]+/g)) add(match[0])
    for (const match of text.matchAll(/\/worlds\/([\w-]+)\/(?:map|globe)(?:\/([\w-]+))?\?([^\s)#<>"']+)/g)) {
      if (match[1] !== scope.world || (match[2] && match[2] !== scope.planet)) continue
      const query = new URLSearchParams(match[3])
      const key = query.get('settlement')
      if (key && /^[\w-]+$/.test(key) && query.get('branch') === scope.branch) add('civ/settlement/' + key)
    }
  }
  return index
}

export function difference(place: Place, dest: Catalog) {
  const other = dest.byId.get(place.id)
  if (!other) return 'missing'
  if (place.lon !== other.lon || place.lat !== other.lat) return 'moved'
  if (place.name !== other.name) return 'renamed'
  return 'same'
}

export function candidates(place: Place, dest: Catalog, query: string) {
  const km = (p: Place) => surfaceDistanceKm(place, p.lat, p.lon, dest.radius)
  const nearby = (a: Place, b: Place) => km(a) - km(b) || b.population - a.population
  if (query.trim()) return findSettlements(dest.places, query, 8)
  const exact = dest.byId.get(place.id)
  const names = place.name ? dest.places.filter(p => p.name === place.name).sort(nearby).slice(0, 3) : []
  const nearest: Place[] = []
  for (const item of dest.places) {
    if (nearest.length === 4 && nearby(item, nearest[3]) >= 0) continue
    nearest.push(item)
    nearest.sort(nearby)
    if (nearest.length > 4) nearest.pop()
  }
  return [...new Set([...(exact ? [exact] : []), ...names, ...nearest])]
}

export const distance = (from: Place, to: Place, dest: Catalog) =>
  surfaceDistanceKm(from, to.lat, to.lon, dest.radius)

export async function comparison(from: Catalog, to: Catalog, files: SettingsFiles) {
  if (from.scope.planet !== to.scope.planet) throw new Error('planet')
  const refs = citations(files, from.scope)
  const authored = (p: Place) => p.source === 'author' || p.name_source === 'provided' || p.locked
  const priority = from.places.filter(p => authored(p) || refs.has(p.id))
  const missing = [...refs.keys()].filter(id => !from.byId.has(id))
  const changed = from.places.filter(p => difference(p, to) !== 'same')
  const path = 'documents/settlement-links-' + (await sha256(new Blob([JSON.stringify([from.scope, to.scope])]))).slice(0, 24) + '.md'
  // File order and unrelated text edits should not invalidate a choice. Bind it to both catalogs.
  const revision = await sha256(new Blob([JSON.stringify([from, to].map(({ scope, radius, grid, places }) =>
    [scope, radius, grid, places]))]))
  const log = files[path]
  const decisions = new Map<string, string | null>()
  const outdated = new Set<string>()
  if (log) {
    for (const match of log.matchAll(/^<!-- settlement-link ([a-f0-9]{64}) (civ\/settlement\/[\w-]+) (civ\/settlement\/[\w-]+|none) -->$/gm)) {
      const [, stamp, id, next] = match
      if (!from.byId.has(id)) continue
      if (stamp !== revision || (next !== 'none' && !to.byId.has(next))) {
        outdated.add(id)
        decisions.delete(id)
      } else {
        decisions.set(id, next === 'none' ? null : next)
        outdated.delete(id)
      }
    }
  }
  return { from, to, priority, missing, changed, refs, path, revision, log, decisions, outdated }
}

export type Comparison = Awaited<ReturnType<typeof comparison>>

export function linkedElsewhere(pair: Comparison, from: string, to: string) {
  for (const [id, target] of pair.decisions) if (id !== from && target === to) return true
  return false
}

export function linkChange(pair: Comparison, decision: Decision, title: string, unmatched: string): NoteChange {
  const { path, log, from, to, revision } = pair
  const old = from.byId.get(decision.from)
  const next = decision.to && to.byId.get(decision.to)
  if (decision.revision !== revision || !old || (decision.to !== null && !next) ||
    (log !== undefined && !log.startsWith('---\nreference_log: 1\nvisibility: private\n'))) throw new Error('stale')
  if (next && linkedElsewhere(pair, old.id, next.id)) throw new Error('duplicate')
  // Append to the private log. Never replace an author document or write a generated settlement.
  const header = '---\nreference_log: 1\nvisibility: private\ntemplate: false\ntitle: ' + JSON.stringify(title) + '\n---\n'
  const describe = (p: Place) => [p.name, p.id, p.lat + '°, ' + p.lon + '°'].filter(Boolean).join(' · ')
    .replace(/[\r\n]/g, ' ').replace(/[\\\x60*_[\]<>]/g, '\\$&')
  const marker = ['<!-- settlement-link', revision, old.id, decision.to ?? 'none', '-->'].join(' ')
  const paths = [...(pair.refs.get(old.id) ?? [])]
  const refs = paths.map(path => '    ' + path).join('\n')
  const line = '- ' + from.scope.world + ' · ' + describe(old) + '\n- ' + to.scope.world +
    ' · ' + (next ? describe(next) : unmatched) +
    (refs ? '\n\n' + refs : '')
  const source = (log ?? header) + '\n\n' + marker + '\n\n' + line + '\n\n---\n'
  return { path, source, previous: log === undefined ? null : { path, source: log } }
}
