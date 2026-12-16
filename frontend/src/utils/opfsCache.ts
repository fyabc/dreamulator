/**
 * Origin-private byte cache (OPFS) for derived viewing products: composer
 * surface pictures now, voxel chunks with the prefetch slice later.  Survives
 * reloads and route changes so re-entering a window reads local disk instead
 * of recomputing or refetching.  Degrades to a no-op where OPFS is unavailable
 * (the in-memory cache remains the first level).
 *
 * Budget: a fixed byte ceiling per family with oldest-first eviction, so the
 * cache cannot fill the user's storage quota.
 */

const ROOT = 'dreamulator-cache'
const BUDGET_BYTES = 256 * 1024 * 1024

function available(): boolean {
  return typeof navigator !== 'undefined' && !!navigator.storage?.getDirectory
}

async function familyDir(family: string): Promise<FileSystemDirectoryHandle | null> {
  if (!available()) return null
  try {
    const root = await navigator.storage.getDirectory()
    return await root.getDirectoryHandle(ROOT, { create: true })
      .then(dir => dir.getDirectoryHandle(family, { create: true }))
  } catch {
    return null
  }
}

/** Read a cached entry, or null when absent/unavailable. */
export async function opfsGet(family: string, key: string): Promise<Uint8Array | null> {
  const dir = await familyDir(family)
  if (!dir) return null
  try {
    const file = await (await dir.getFileHandle(key)).getFile()
    return new Uint8Array(await file.arrayBuffer())
  } catch {
    return null
  }
}

/** Write an entry, evicting oldest entries of the family beyond the budget. */
export async function opfsPut(family: string, key: string, bytes: Uint8Array): Promise<void> {
  const dir = await familyDir(family)
  if (!dir) return
  try {
    // Timestamp prefix keeps eviction order without a side index.
    const name = `${Date.now().toString(36)}-${key}`
    const writable = await (await dir.getFileHandle(name, { create: true })).createWritable()
    await writable.write(bytes as unknown as BufferSource)
    await writable.close()
    const entries: Array<{ name: string; size: number }> = []
    for await (const [name, handle] of (dir as unknown as AsyncIterable<[string, FileSystemHandle]>)) {
      if (handle.kind !== 'file') continue
      const file = await (handle as FileSystemFileHandle).getFile()
      entries.push({ name, size: file.size })
    }
    let total = entries.reduce((sum, e) => sum + e.size, 0)
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (total <= BUDGET_BYTES) break
      if (entry.name === name) continue
      await dir.removeEntry(entry.name)
      total -= entry.size
    }
  } catch {
    // Quota or permission failures leave the memory cache as the only level.
  }
}