const directoryName = 'dreamulator-terrain-models-v1'
const writeChunkSize = 16 * 1024 * 1024

function missingEntry(error: unknown) {
  return error instanceof DOMException && error.name === 'NotFoundError'
}

export async function openTerrainModelCache() {
  try {
    const root = await navigator.storage.getDirectory()
    return await root.getDirectoryHandle(directoryName, { create: true })
  } catch {
    return undefined
  }
}

export async function readTerrainModelCacheBytes() {
  const root = await navigator.storage.getDirectory()
  const cache = await root.getDirectoryHandle(directoryName).catch((error: unknown) => {
    if (!missingEntry(error)) throw error
  })
  if (!cache) return 0
  let bytes = 0
  for await (const entry of cache.values()) {
    if (entry.kind !== 'file') continue
    bytes += (await (entry as FileSystemFileHandle).getFile()).size
  }
  return bytes
}

export async function clearTerrainModelCache() {
  const root = await navigator.storage.getDirectory()
  await root.removeEntry(directoryName, { recursive: true }).catch((error: unknown) => {
    if (!missingEntry(error)) throw error
  })
}

export type TerrainModelTier = '90m' | '30m' | 'other'

export interface TerrainModelCacheTier {
  tier: TerrainModelTier
  bytes: number
  cached: boolean
}

/** Cached bytes grouped by model tier, identified through each cached manifest. */
export async function readTerrainModelCacheTiers(): Promise<TerrainModelCacheTier[]> {
  const { terrainModelHash, terrainModelHashFor } = await import('./terrainModelSource')
  const root = await navigator.storage.getDirectory()
  const cache = await root.getDirectoryHandle(directoryName).catch((error: unknown) => {
    if (!missingEntry(error)) throw error
  })
  const bytes: Record<TerrainModelTier, number> = { '90m': 0, '30m': 0, other: 0 }
  const cached: Record<TerrainModelTier, boolean> = { '90m': false, '30m': false, other: false }
  if (!cache) return (['90m', '30m', 'other'] as const).map(tier => ({ tier, bytes: 0, cached: false }))
  const modelTier = new Map<string, TerrainModelTier>()
  const files: { key: string; size: number }[] = []
  for await (const entry of cache.values()) {
    if (entry.kind !== 'file') continue
    const file = await (entry as FileSystemFileHandle).getFile()
    files.push({ key: entry.name, size: file.size })
    if (!entry.name.startsWith('manifest.json.')) continue
    const manifestSha = entry.name.slice('manifest.json.'.length)
    const tier: TerrainModelTier = manifestSha === terrainModelHash ? '90m'
      : manifestSha === terrainModelHashFor('30m') ? '30m' : 'other'
    cached[tier] = true
    try {
      const manifest = JSON.parse(await file.text()) as { models?: Record<string, { sha256: string }> }
      for (const model of Object.values(manifest.models ?? {})) modelTier.set(model.sha256, tier)
    } catch {
      // Unreadable manifest: its bytes still count towards the tier total.
    }
  }
  for (const file of files) {
    const sha = file.key.slice(file.key.lastIndexOf('.') + 1)
    const tier = file.key.startsWith('manifest.json.')
      ? (sha === terrainModelHash ? '90m' : sha === terrainModelHashFor('30m') ? '30m' : 'other')
      : modelTier.get(sha) ?? 'other'
    bytes[tier] += file.size
    if (tier === 'other') cached.other = true
  }
  return (['90m', '30m', 'other'] as const).map(tier => ({ tier, bytes: bytes[tier], cached: cached[tier] }))
}

/** Delete one tier's cached manifest and models; without a tier, delete everything. */
export async function clearTerrainModelCacheTier(tier: TerrainModelTier) {
  const { terrainModelHash, terrainModelHashFor } = await import('./terrainModelSource')
  const root = await navigator.storage.getDirectory()
  const cache = await root.getDirectoryHandle(directoryName).catch((error: unknown) => {
    if (!missingEntry(error)) throw error
  })
  if (!cache) return
  const manifestSha = tier === '90m' ? terrainModelHash : tier === '30m' ? terrainModelHashFor('30m') : null
  const doomed = new Set<string>()
  if (manifestSha) {
    doomed.add(`manifest.json.${manifestSha}`)
    try {
      const file = await (await cache.getFileHandle(`manifest.json.${manifestSha}`)).getFile()
      const manifest = JSON.parse(await file.text()) as { models?: Record<string, { sha256: string }> }
      for (const [name, model] of Object.entries(manifest.models ?? {})) doomed.add(`${name}.${model.sha256}`)
    } catch {
      // Manifest missing or unreadable: only the manifest key is removed.
    }
  }
  const modelTier = new Map<string, TerrainModelTier>()
  if (tier === 'other') {
    for await (const entry of cache.values()) {
      if (entry.kind !== 'file' || !entry.name.startsWith('manifest.json.')) continue
      const sha = entry.name.slice('manifest.json.'.length)
      const owner: TerrainModelTier = sha === terrainModelHash ? '90m'
        : sha === terrainModelHashFor('30m') ? '30m' : 'other'
      try {
        const file = await (entry as FileSystemFileHandle).getFile()
        const manifest = JSON.parse(await file.text()) as { models?: Record<string, { sha256: string }> }
        for (const model of Object.values(manifest.models ?? {})) modelTier.set(model.sha256, owner)
      } catch {
        // Unreadable manifests leave their models unclassified.
      }
    }
  }
  for await (const entry of cache.values()) {
    if (entry.kind !== 'file') continue
    const sha = entry.name.slice(entry.name.lastIndexOf('.') + 1)
    const belongs = tier === 'other'
      ? (entry.name.startsWith('manifest.json.')
        ? sha !== terrainModelHash && sha !== terrainModelHashFor('30m')
        : (modelTier.get(sha) ?? 'other') === 'other')
      : doomed.has(entry.name)
    if (belongs) await cache.removeEntry(entry.name).catch(() => undefined)
  }
}

export async function saveTerrainModel(cache: FileSystemDirectoryHandle, key: string, data: ArrayBuffer, signal: AbortSignal) {
  let writer: FileSystemWritableFileStream | undefined
  try {
    const entry = await cache.getFileHandle(key, { create: true })
    writer = await entry.createWritable()
    for (let offset = 0; offset < data.byteLength; offset += writeChunkSize) {
      signal.throwIfAborted()
      await writer.write(new Uint8Array(data, offset, Math.min(writeChunkSize, data.byteLength - offset)))
    }
    signal.throwIfAborted()
    await writer.close()
    return true
  } catch {
    await writer?.abort().catch(() => undefined)
    signal.throwIfAborted()
    return false
  }
}
