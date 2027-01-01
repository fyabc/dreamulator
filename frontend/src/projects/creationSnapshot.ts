import { creationRules, isCreationWorldId } from './worldCreation'
import { readTar, writeTar } from './worldDataArchive'

const manifestPath = 'dreamulator-snapshot.json'
export const maxSnapshotBytes = creationRules.maxSnapshotMiB * 2 ** 20
export const climatePin = 'layers/climate/input/gcm_fields.msgpack.gz'
export const pinMetadata = climatePin + '.provenance.json'
export const isPinFile = (name: string) => name === climatePin || name === pinMetadata

export const jsonBlob = (value: unknown) => new Blob([JSON.stringify(value)], { type: 'application/json' })
export const sha256 = async (blob: Blob) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',
  await blob.arrayBuffer())), value => value.toString(16).padStart(2, '0')).join('')

export async function writeCreationSnapshot(id: string, contents: Map<string, Blob>): Promise<Blob> {
  const files = new Map<string, Blob>()
  const checksums: Record<string, string> = {}
  for (const [path, file] of contents) {
    files.set(`${id}/${path}`, file)
    checksums[path] = await sha256(file)
  }
  files.set(manifestPath, jsonBlob({ format: 1, world: id, dreamulatorVersion: __APP_VERSION__, sha256: checksums }))
  const stream = writeTar(files).stream().pipeThrough(new CompressionStream('gzip'))
  return new Response(stream, { headers: { 'Content-Type': 'application/gzip' } }).blob()
}

export async function decompressBounded(blob: Blob, limit: number) {
  if (!blob.size || blob.size > limit) throw new Error('Unsupported compressed file size')
  const stream = blob.stream().pipeThrough(new DecompressionStream('gzip')).getReader()
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let size = 0
  try {
    for (;;) {
      const { value, done } = await stream.read()
      if (done) break
      size += value.length
      if (size > limit) throw new Error('Unsupported decompressed file size')
      chunks.push(value)
    }
  } finally { await stream.cancel() }
  return new Blob(chunks)
}

export async function readCreationSnapshot(blob: Blob) {
  const archive = await readTar(await decompressBounded(blob, maxSnapshotBytes), true, true)
  const header = archive.get(manifestPath)
  if (!header || header.size > 8192) throw new Error('Missing or oversized world snapshot manifest')
  const manifest = JSON.parse(await header.text())
  const { world: id, sha256: checksums } = manifest ?? {}
  if (manifest?.format !== 1 || typeof id !== 'string' || !isCreationWorldId(id) || !checksums ||
    typeof checksums !== 'object' || Array.isArray(checksums) || !Object.keys(checksums).includes('world.yaml') ||
    Object.keys(checksums).length !== archive.size - 1) throw new Error('Invalid world snapshot')
  const files = new Map<string, Blob>()
  for (const [path, hash] of Object.entries(checksums)) {
    const file = archive.get(`${id}/${path}`)
    if (!file || await sha256(file) !== hash) throw new Error('Snapshot checksum mismatch')
    files.set(path, file)
  }
  if (files.has(climatePin) || files.has(pinMetadata)) {
    const binary = files.get(climatePin), info = files.get(pinMetadata)
    if (!binary || !info || info.size > 2 ** 20) throw new Error('Incomplete EPS climate inputs')
    const meta = JSON.parse(await info.text())
    if (meta?.source !== 'ourwebeps' || meta.sha256 !== await sha256(binary)) throw new Error('Invalid EPS field provenance')
  }
  const parse = async (path: string) => {
    const file = files.get(path)
    if (!file) throw new Error('Incomplete world snapshot')
    return JSON.parse(await file.text())
  }
  return { id, files, parse }
}

export type CreationSnapshot = Awaited<ReturnType<typeof readCreationSnapshot>>
