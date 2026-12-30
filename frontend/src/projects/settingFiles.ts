import { isMap, isSeq, parseDocument } from 'yaml'

export function split(source: string) {
  const head = /^(\uFEFF?---[ \t]*\r?\n)([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(source)
  if (head) {
    const doc = parseDocument(head[2], { logLevel: 'silent' })
    if (!doc.errors.length && isMap(doc.contents)) {
      const title = doc.get('title')
      const tags = doc.get('tags', true)
      return { doc, prefix: head[0], body: source.slice(head[0].length),
        title: typeof title === 'string' ? title : '',
        tags: isSeq(tags) ? tags.items.map(item => String(item)).join(', ') : String(tags ?? '') }
    }
  }
  return { title: '', tags: '', prefix: '', body: source }
}

export const subjects = ['overview', 'physics', 'chemistry', 'astronomy', 'geological', 'climate', 'ecology', 'civilization', 'design-notes'] as const
export type Subject = typeof subjects[number]
export type SettingsFiles = Record<string, string>
export type NoteChange = { path: string; source: string; previous: { path: string; source: string } | null }
export const maxNoteBytes = 1024 * 1024
export const maxNotes = 256
export const legacyName = /^note-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.md$/
const device = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *\./i
const encoder = new TextEncoder()

export function noteFolder(subject: Subject, trash: boolean) {
  if (trash) return 'documents/trash/' + subject
  if (subject === 'overview') return 'documents'
  if (subject === 'design-notes') return subject
  return 'layers/' + subject + '/input'
}

export const locations = subjects.flatMap(subject => [
  { subject, trash: false, folder: noteFolder(subject, false) },
  { subject, trash: true, folder: noteFolder(subject, true) },
  { subject, trash: true, folder: 'design-notes/trash/' + subject },
  ...(subject === 'overview' ? [{ subject, trash: false, folder: 'design-notes/overview' }] : []),
])

const invalid = /[<>:"/\\|?*\p{C}\p{Zl}\p{Zp}]/u

export function identifyNote(path: string) {
  const name = path.slice(path.lastIndexOf('/') + 1)
  if (!name.endsWith('.md') || /^[. ]|[. ]\.md$|\.bak\./.test(name) || invalid.test(name) ||
      device.test(name) || encoder.encode(name).length > 100) return
  const location = locations.find(item => item.folder + '/' + name === path)
  if (location) return { ...location, name }
}

// Keep the filename readable and stable after creation, even if the title changes.
export function newName(title: string, files: SettingsFiles) {
  let stem = ''
  for (const ch of title.normalize('NFC').trim()) {
    const next = invalid.test(ch) || (ch !== ' ' && /\p{Zs}/u.test(ch)) ? '_' : ch
    if (encoder.encode(stem + next).length > 86) break
    stem += next
  }
  stem = stem.replace(/^[. ]+|[. ]+$/g, '').replace(/\.bak(?=\.|$)/g, '_bak') || 'note'
  if (device.test(stem + '.md') || legacyName.test(stem + '.md')) stem = '_' + stem
  const taken = new Set(Object.keys(files).map(key => key.slice(key.lastIndexOf('/') + 1).toLowerCase()))
  let name = stem + '.md'
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = stem + '-' + n + '.md'
  return name
}

export function noteBytes(files: SettingsFiles) {
  const ids = new Set<string>()
  let total = 0
  for (const [path, source] of Object.entries(files)) {
    const info = identifyNote(path)
    if (!info || typeof source !== 'string' || source.includes('\0')) throw new Error('Invalid note')
    const key = legacyName.test(info.name) ? info.name : path.toLowerCase()
    if (ids.has(key)) throw new Error('Duplicate note')
    ids.add(key)
    const size = encoder.encode(source).length
    if (size > maxNoteBytes || ids.size > maxNotes || (total += size) > 16 * maxNoteBytes) throw new Error('Note capacity exceeded')
  }
  return total
}

export function protectedDecision(subject: Subject, kind: string, status: string) {
  return (subject === 'design-notes' || kind === 'decision' || kind.startsWith('design')) &&
    /^(?:certified-current|current|accepted|superseded|deprecated)\b/i.test(status.trim())
}

export function changeNote(files: SettingsFiles, { path, source, previous }: NoteChange) {
  const next = { ...files }
  const target = identifyNote(path)
  if (!target || (previous && identifyNote(previous.path)?.name !== target.name)) throw new Error('Invalid path')
  if (previous && next[previous.path] !== previous.source) throw new Error('conflict')
  if (previous) {
    const { doc } = split(previous.source)
    if (protectedDecision(identifyNote(previous.path)!.subject, String(doc?.get('type') ?? ''),
      String(doc?.get('status') ?? ''))) throw new Error('protected')
    delete next[previous.path]
  }
  if (Object.keys(next).some(key => key.toLowerCase() === path.toLowerCase() ||
    (legacyName.test(target.name) && identifyNote(key)?.name === target.name))) throw new Error('conflict')
  next[path] = source
  noteBytes(next)
  return next
}
