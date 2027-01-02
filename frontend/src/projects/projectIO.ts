/** Shared I/O for browser storage, native directories and portable backups. */
export const chunkBytes = 8 * 1024 ** 2

export async function remainingStorage() {
  try {
    const { quota, usage } = await navigator.storage.estimate()
    if (quota !== undefined && usage !== undefined) return Math.max(0, quota - usage)
  } catch { /* Some browser profiles cannot estimate storage. Writes still check quota. */ }
  return null
}

export async function checkSpace(bytes: number) {
  const available = await remainingStorage()
  if (available !== null && bytes > available) throw new DOMException('Insufficient space', 'QuotaExceededError')
}

const verified = new WeakMap<Blob, string>()

export async function sha256(file: Blob) {
  const known = verified.get(file)
  if (known) return known
  const hash = await digest(file)
  verified.set(file, hash)
  return hash
}

async function digest(file: Blob) {
  if (file.size <= chunkBytes) {
    const bytes = await crypto.subtle.digest('SHA-256', await file.arrayBuffer())
    return Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join('')
  }
  const { createSHA256 } = await import('hash-wasm')
  const hash = await createSHA256()
  for (let start = 0; start < file.size; start += chunkBytes) {
    hash.update(new Uint8Array(await file.slice(start, start + chunkBytes).arrayBuffer()))
  }
  return hash.digest()
}

export async function writeChecked(handle: FileSystemFileHandle, source: Blob, expected?: string) {
  const digest = expected ?? await sha256(source)
  const stream = await handle.createWritable()
  try {
    await stream.write(source)
    await stream.close()
  } catch (error) {
    await stream.abort().catch(() => {})
    throw error
  }
  const saved = await handle.getFile()
  if (saved.size !== source.size || await sha256(saved) !== digest) throw new Error('changed')
  return saved
}
