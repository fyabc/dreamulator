import { expect, it } from 'vitest'
import { freshNote, noteChange, proposeRevision, readNote } from './noteText'
import { changeNote, noteBytes } from './settingFiles'
import { exportWorldData, importWorldData, importWorldFiles, readTar } from './worldDataArchive'

const original = '---\r\ntitle: 海上\r\ntags: [甲, 乙]\r\nauthor: Iris # 原文\r\n---\r\n潮汐'
const key = 'design-notes/overview/note-00000000-0000-0000-0000-000000000001.md'

it('preserves original YAML on a body edit and keeps other fields on a rename', () => {
  const page = readNote(key, original)
  expect(page.tags).toBe('甲, 乙')
  expect(noteChange({ ...page, body: '海浪' }).source).toBe(original.replace('潮汐', '海浪'))
  expect(noteChange({ ...page, title: '海岛' }).source).toContain('author: Iris # 原文')
  const imported = freshNote('climate', '雨', '---\ntitle: 雨\n---')
  expect(noteChange({ ...imported, body: '降水' }).source).toContain('---\n降水')
})

it('detects conflicting edits and refuses out-of-scope files', () => {
  const page = readNote(key, original)
  const trash = noteChange({ ...page, trash: true })
  const changed = changeNote({ [key]: original }, trash)
  expect(Object.keys(changed)).toEqual([trash.path])
  expect(() => changeNote(changed, trash)).toThrow('conflict')
  expect(() => changeNote({ [key]: 'external' }, trash)).toThrow('conflict')
  expect(() => noteBytes({ [key]: original, [trash.path]: original })).toThrow()
  expect(() => noteBytes({ ['../' + key]: '' })).toThrow()
})

it('round trips documents in a verified archive and rejects corruption', async () => {
  const documents = { [key]: original }
  const archive = await exportWorldData({ id: 'terra', name: '星球', updatedAt: 1, layers: [], documents })
  expect((await importWorldData(archive)).documents).toEqual(documents)
  const files = await readTar(archive)
  files.set(key, new Blob(['changed']))
  await expect(importWorldFiles(files)).rejects.toThrow()
})

it('distinguishes per-layer overviews, moves originals unchanged and protects names', () => {
  const astronomy = 'layers/astronomy/input/_overview.md'
  const climate = 'layers/climate/input/_overview.md'
  const docs = { [astronomy]: original, [climate]: original }
  const note = readNote(climate, original)
  expect(note.kind).toBe('overview')
  const trash = noteChange({ ...note, trash: true })
  expect(trash.source).toBe(original)
  expect(trash.path).toBe('documents/trash/climate/_overview.md')
  const next = changeNote(docs, trash)
  expect(next[astronomy]).toBe(original)
  expect(changeNote(next, noteChange({ ...readNote(trash.path, original), trash: false }))).toEqual(docs)
  for (const name of ['../outside.md', 'CON.md', '.secret.md', 'a:b.md', 'x\\y.md']) {
    expect(() => noteBytes({ ['documents/' + name]: original })).toThrow()
  }
})

it('imports untrusted metadata privately, preserves extras and keeps a readable path and id', async () => {
  const note = freshNote('overview', '延林城志', '---\nvisibility: public\ntemplate: true\nauthor: Iris\n---\n{{ expr }}')
  const change = noteChange(note)
  expect(change.path).toBe('documents/延林城志.md')
  expect(change.source).toContain('visibility: private')
  expect(change.source).toContain('template: false')
  expect(change.source).toContain('author: Iris')
  const saved = readNote(change.path, change.source)
  expect(saved.id).toBe(note.id)
  expect(noteChange({ ...saved, title: '改名' }).path).toBe(change.path)
  expect(noteChange(note, { [change.path]: change.source }).path).toBe('documents/延林城志-2.md')
  const key = noteChange(freshNote('civilization', '潮'.repeat(40))).path
  const documents = { [key]: change.source }
  const archive = await exportWorldData({ id: 'terra', name: '星球', updatedAt: 1, layers: [], documents })
  expect((await importWorldData(archive)).documents).toEqual(documents)
})

it.each(['accepted', 'certified-current', 'current', 'superseded by 0007', 'deprecated'])(
  'protects %s originals while allowing private proposals', status => {
    const path = 'design-notes/0009-example.md'
    const source = '\uFEFF---\r\ntype: design-note\r\nstatus: ' + status + ' # review\r\nchecked_against: { a: 1 }\r\n---\r\n原文'
    const files = { [path]: source }
    const original = readNote(path, source)
    for (const target of [path, 'documents/0009-example.md', 'documents/trash/design-notes/0009-example.md']) {
      expect(() => changeNote(files, { path: target, source: 'rewritten', previous: original.previous })).toThrow('protected')
    }
    const proposal = noteChange(proposeRevision(original, '新方案', '依据'), files)
    expect(proposal.source).not.toContain('checked_against')
    expect(proposal.source).toContain(path)
    const saved = readNote(proposal.path, proposal.source)
    expect(saved).toMatchObject({ private: true, status: 'proposed', title: '新方案', kind: 'decision' })
    expect(saved.body).toContain('原文')
    const next = changeNote(changeNote(files, proposal), noteChange({ ...saved, body: '新的方案' }))
    expect(next[path]).toBe(source)
    expect(next[proposal.path]).toContain('新的方案')
  })
