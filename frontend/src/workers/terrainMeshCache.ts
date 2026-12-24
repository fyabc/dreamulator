/**
 * Byte-bounded LRU for packed meshes. postMessage transfers ownership of
 * every reply, so neither inserts nor hits may expose the retained buffer.
 */
export class TerrainMeshCache {
  private readonly entries = new Map<string, ArrayBuffer>()
  private bytes = 0

  // 24 MiB holds over 650 compact 65×65 tiles, even with full water masks.
  constructor(private readonly maxBytes = 24 * 1024 * 1024) {}

  get(key: string): ArrayBuffer | undefined {
    const value = this.entries.get(key)
    if (!value) return
    this.entries.delete(key)
    this.entries.set(key, value)
    return value.slice(0)
  }

  put(key: string, value: ArrayBuffer): void {
    const previous = this.entries.get(key)
    if (previous) {
      this.entries.delete(key)
      this.bytes -= previous.byteLength
    }
    if (value.byteLength > this.maxBytes) return
    while (this.bytes + value.byteLength > this.maxBytes) {
      const oldest = this.entries.entries().next().value
      if (!oldest) break
      this.entries.delete(oldest[0])
      this.bytes -= oldest[1].byteLength
    }
    this.entries.set(key, value.slice(0))
    this.bytes += value.byteLength
  }

  clear(): void {
    this.entries.clear()
    this.bytes = 0
  }
}
