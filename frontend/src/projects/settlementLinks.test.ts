import { expect, it } from 'vitest'
import type { SettlementDocument } from '../api/settlements'
import { changeNote } from './settingFiles'
import { candidates, catalog, citations, comparison, difference, distance, linkChange, mapLocation, type Place } from './settlementLinks'

function point(key: string, lon: number, name = key): Place {
  return { id: 'civ/settlement/' + key, lat: 0, lon, name, source: 'generated', population: 100, tier: 'town', primary_function: 'farm' }
}

function world(id: string, places: Place[], planet = 'land') {
  return catalog(id, null, { planet: { id: planet }, grid: { fingerprint: id }, settlements: places,
    summary: { total_population: places.length * 100 } } as SettlementDocument, 6000)
}

const port = point('p', 179.9, 'Old port')
const author = { ...point('a', 30), name_source: 'provided' as const }
const from = world('origin', [port, author])
const dest = world('new', [point('p', 0), point('n', -179.9), point('h', 50, 'Old port')])
const files = { 'documents/coast.md': '[Old port](/worlds/origin/globe/land?settlement=p)' }

it('ranks identity, names and spherical neighbors without auto-binding a reused ID', async () => {
  const pair = await comparison(from, dest, files)
  expect(pair.decisions.size).toBe(0)
  expect(pair.priority.length).toBe(2)
  expect(difference(port, dest)).toBe('moved')
  expect(difference(author, dest)).toBe('missing')
  expect(difference(port, world('alt', [point('p', 179.9, 'Other')]))).toBe('renamed')
  const related = candidates(port, dest, '')
  expect(related.map(p => p.id)).toEqual(['p', 'h', 'n'].map(k => 'civ/settlement/' + k))
  expect(distance(port, related[2], dest)).toBeCloseTo(20.94, 2)
  expect(candidates(port, dest, 'civ/settlement/n')).toEqual([related[2]])
})

it('ignores prose, trash and links into a different branch, world or planet', () => {
  const scope = { ...from.scope, branch: 'winter' }
  const refs = citations({ ...files, 'documents/trash/overview/lost.md': port.id,
    'documents/B.md': 'Old port [A](/worlds/origin/map/elsewhere?branch=winter&settlement=p) ' +
      '[B](/worlds/elsewhere/map/land?branch=winter&settlement=p) civ/settlement/lost',
    'documents/C.md': mapLocation(scope, author.id) }, scope)
  expect([...refs.keys()]).toEqual(['civ/settlement/lost', author.id])
})

it('keeps a private append-only record, and rechecks matches after another build', async () => {
  const pair = await comparison(from, dest, files)
  const decision = { revision: pair.revision, from: port.id, to: 'civ/settlement/n' }
  const edit = linkChange(pair, decision, 'Review', 'Original only')
  expect(edit.source).toContain('visibility: private')
  expect(edit.source).toContain('Old port')
  expect(edit.source).toContain('179.9°')
  expect(edit.source).toContain('documents/coast.md')
  const saved = changeNote(files, edit)
  expect(saved['documents/coast.md']).toBe(files['documents/coast.md'])
  expect(() => changeNote(saved, edit)).toThrow('conflict')
  const again = await comparison(from, dest, saved)
  expect(again.decisions.get(port.id)).toBe(decision.to)
  expect(again.refs.get(port.id)?.size).toBe(1)
  expect(() => linkChange(again, { ...decision, from: author.id }, '', '')).toThrow('duplicate')
  const detached = linkChange(again, { ...decision, to: null }, 'Review', 'Original only')
  expect(detached.source.startsWith(edit.source)).toBe(true)
  expect((await comparison(from, dest, changeNote(saved, detached))).decisions.get(port.id)).toBeNull()
  const changed = await comparison(from, world('new', [point('n', 3)]), saved)
  expect(changed.decisions.has(port.id)).toBe(false)
  expect(changed.outdated.has(port.id)).toBe(true)
  expect(() => linkChange(changed, decision, '', '')).toThrow('stale')
})

it('rejects inconsistent catalogs and never replaces an unrelated note', async () => {
  expect(() => world('other', [port, port])).toThrow()
  expect(() => world('other', [point('x', NaN)])).toThrow()
  await expect(comparison(from, world('other', [port], 'moon'), {})).rejects.toThrow('planet')
  const pair = await comparison(from, dest, { 'documents/A.md': 'civ/settlement/gone' })
  expect(pair.missing).toEqual(['civ/settlement/gone'])
  expect(() => linkChange({ ...pair, log: 'my personal note' },
    { revision: pair.revision, from: port.id, to: null }, '', '')).toThrow('stale')
})
