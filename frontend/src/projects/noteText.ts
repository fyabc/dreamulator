import { stringify } from 'yaml'
import { split, identifyNote, legacyName, newName, noteFolder, type NoteChange, type SettingsFiles, type Subject } from './settingFiles'

export type Note = {
  name: string; subject: Subject; trash: boolean; title: string; tags: string; body: string
  previous: NoteChange['previous']; original?: string; id: string; private: boolean; template: boolean
  kind: 'article' | 'overview' | 'decision'; status: string
}

export function readNote(path: string, source: string): Note {
  const info = identifyNote(path)
  if (!info) throw new Error('Invalid document')
  const { doc, title, tags, body } = split(source)
  const id = String(doc?.get('id') ?? '')
  const type = String(doc?.get('type') ?? '')
  const personal = legacyName.test(info.name) || (doc?.get('visibility') ?? (id ? 'private' : 'public')) !== 'public'
  return { name: info.name, subject: info.subject, trash: info.trash,
    title: title || /^#\s+(.+)/m.exec(body)?.[1] || info.name.slice(0, -3),
    tags, body, previous: { path, source }, id, private: personal,
    template: !personal && info.subject !== 'overview' && doc?.get('template') !== false && /{{|{%/.test(body),
    kind: type === 'overview' || info.name === '_overview.md' ? 'overview'
      : type === 'decision' || type.startsWith('design') ? 'decision' : 'article',
    status: String(doc?.get('status') ?? '') }
}

export function freshNote(subject: Subject, title: string, source = ''): Note {
  const fields = split(source)
  return { name: '', subject, trash: false, title: fields.title || title, tags: fields.tags,
    body: fields.body, previous: null, original: source, id: crypto.randomUUID(), private: true,
    template: false, kind: 'article', status: '' }
}

export function proposeRevision(note: Note, title: string, attribution: string): Note {
  const name = encodeURIComponent(note.name)
  const link = note.subject === 'design-notes' ? name : '../layers/' + note.subject + '/input/' + name
  const result = freshNote('design-notes', title,
    '---\n' + stringify({ type: 'design-note', status: 'proposed', based_on: note.previous?.path }) + '---\n')
  return { ...result, kind: 'decision', status: 'proposed', tags: note.tags,
    body: '> ' + attribution + ' [' + note.name + '](' + link + ')\n\n' + note.body }
}

export function noteChange(note: Note, files: SettingsFiles = {}): NoteChange {
  const original = note.previous?.source ?? note.original ?? ''
  const { doc, prefix, title, tags } = split(original)
  const values = note.tags.split(/[,，]/).map(tag => tag.trim()).filter(Boolean)
  const name = note.name || newName(note.title, files)
  const previous = note.previous && identifyNote(note.previous.path)
  const path = previous && previous.subject === note.subject && previous.trash === note.trash
    ? note.previous!.path : noteFolder(note.subject, note.trash) + '/' + name
  const existing = note.previous && readNote(note.previous.path, original)
  // Moving, trashing and restoring preserve the exact original, including its line endings.
  if (existing && note.title === existing.title && note.tags === existing.tags && note.body === existing.body) {
    return { previous: note.previous, path, source: original }
  }
  const additions = !note.previous ? { id: note.id, type: doc?.get('type') ?? 'article',
    visibility: 'private', template: false } : {}
  let header = prefix
  const rename = title !== note.title && existing?.title !== note.title
  if (!note.previous || rename || tags !== note.tags) {
    if (doc) {
      if (rename) doc.set('title', note.title)
      if (tags !== note.tags) doc.set('tags', values)
      for (const [key, value] of Object.entries(additions)) doc.set(key, value)
    }
    const yaml = doc ? doc.toString() : stringify({ ...additions, title: note.title, tags: values })
    const ending = prefix.includes('\r\n') ? '\r\n' : '\n'
    header = (prefix.startsWith('\uFEFF') ? '\uFEFF' : '') + ('---\n' + yaml + '---\n').replace(/\n/g, ending)
  }
  const body = existing && note.body === existing.body ? note.body
    : existing?.body.includes('\r\n') ? note.body.replace(/\r?\n/g, '\r\n') : note.body
  return { previous: note.previous, path,
    source: header + (header && body && !header.endsWith('\n') ? '\n' : '') + body }
}
