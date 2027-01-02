import { checkSpace, chunkBytes, sha256, writeChecked } from './projectIO'
import type { LocalProject } from './elevationProject'

type Reference = { hash: string; bytes: number; mime: string }
export type PrivateFiles = { bucket: string; body: unknown; pointers: Map<object, Reference> }

// Keep object identity (including shared branch products) across an IndexedDB
// structured clone. References are matched by identity, never by user JSON keys.
function transform(root: unknown, replace: (obj: object) => object | undefined) {
  const seen = new Map<object, unknown>()
  function visit(value: unknown): unknown {
    if (!value || typeof value !== 'object') return value
    if (seen.has(value)) return seen.get(value)
    const replacement = replace(value)
    if (replacement) { seen.set(value, replacement); return replacement }
    if (value instanceof Map) {
      const next = new Map()
      seen.set(value, next)
      for (const [key, data] of value) next.set(key, visit(data))
      return next
    }
    if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype) return value
    const next = Array.isArray(value) ? [] : {}
    seen.set(value, next)
    for (const [key, data] of Object.entries(value)) {
      Object.defineProperty(next, key, { value: visit(data), enumerable: true, writable: true, configurable: true })
    }
    return next
  }
  return visit(root)
}

async function bucketDir(bucket: string, create = false) {
  const origin = await navigator.storage.getDirectory()
  const projects = await origin.getDirectoryHandle('dreamulator-project-data', { create })
  return projects.getDirectoryHandle(bucket, { create })
}

async function detached(file: Blob) {
  const chunks: Blob[] = []
  for (let start = 0; start < file.size; start += chunkBytes) {
    chunks.push(new Blob([await file.slice(start, start + chunkBytes).arrayBuffer()]))
  }
  return new Blob(chunks, { type: file.type })
}

export async function stagePrivate(project: LocalProject, previous?: PrivateFiles): Promise<PrivateFiles> {
  const bucket = previous?.bucket ?? crypto.randomUUID()
  const pointers = new Map<object, Reference>()
  const replacements = new Map<object, object>()
  const pending = new Map<string, Blob>()
  const old = new Set(Array.from(previous?.pointers.values() ?? [], ref => ref.hash))
  const blobs = new Set<Blob>()
  transform(project, value => {
    if (value instanceof Blob) blobs.add(value)
    return undefined
  })
  const owned: Blob[] = []
  const supported = !!globalThis.navigator?.locks && !!navigator.storage?.getDirectory
  if (!supported && old.size) throw new DOMException('Storage unavailable', 'NotAllowedError')
  for (const file of blobs) {
    if (!supported || file.size < 1024 ** 2) {
      // A File or a slice of a file can still refer to a removable drive.
      owned.push(file)
      continue
    }
    const hash = await sha256(file)
    const pointer = {}
    pointers.set(pointer, { hash, bytes: file.size, mime: file.type })
    replacements.set(file, pointer)
    if (!old.has(hash)) pending.set(hash, file)
  }
  const ownedBytes = previous ? 0 : owned.reduce((total, blob) => total + blob.size, 0)
  if (pending.size || ownedBytes) {
    await checkSpace([...pending.values()].reduce((total, file) => total + file.size, ownedBytes))
  }
  for (const file of owned) replacements.set(file, await detached(file))
  const body = transform(project, obj => replacements.get(obj))
  const saved = { bucket, body, pointers }
  if (pending.size) {
    const dir = await bucketDir(bucket, true)
    try {
      for (const [hash, file] of pending) {
        await writeChecked(await dir.getFileHandle(hash, { create: true }), file, hash)
      }
    } catch (e) {
      await collectPrivate(saved, previous)
      throw e
    }
  }
  return saved
}

// The caller owns the writer lock. Only collect objects in this project's
// random private bucket, after the new reference set has committed.
export async function collectPrivate(from?: PrivateFiles, keep?: PrivateFiles) {
  if (!from?.pointers.size) return
  try {
    const live = new Set(Array.from(keep?.pointers.values() ?? [], ref => ref.hash))
    const dir = await bucketDir(from.bucket)
    for await (const key of dir.keys()) {
      if (/^[0-9a-f]{64}$/.test(key) && !live.has(key)) {
        await dir.removeEntry(key)
        verifiedFiles.delete(from.bucket + key)
      }
    }
  } catch { /* A later successful save can retry collection. */ }
}

// Only retain File handles, never materialise large arrays in this cache.
const verifiedFiles = new Map<string, { file: File; value: Blob }>()

export async function loadPrivate(saved: PrivateFiles) {
  const files = new Map<object, Blob>()
  if (saved.pointers.size) {
    const dir = await bucketDir(saved.bucket)
    for (const [key, ref] of saved.pointers) {
      const cacheKey = saved.bucket + ref.hash
      const existing = verifiedFiles.get(cacheKey)
      const file = await (await dir.getFileHandle(ref.hash)).getFile()
      if (file.size !== ref.bytes) throw new Error('changed')
      if (existing && existing.file.lastModified === file.lastModified && existing.value.type === ref.mime) {
        files.set(key, existing.value)
        continue
      }
      const value = file.slice(0, file.size, ref.mime)
      if (await sha256(value) !== ref.hash) throw new Error('changed')
      files.set(key, value)
      if (verifiedFiles.size >= 512) verifiedFiles.clear()
      verifiedFiles.set(cacheKey, { file, value })
    }
  }
  return transform(saved.body, obj => files.get(obj)) as LocalProject
}
