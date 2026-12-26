import { wrapLon } from './tdGeometry.ts'
import { nativeSubdivisionPlan } from './nativeScale.ts'

const nativeLevels = ['overview', 'intermediate', '90m', '30m'] as const
export type NativeLevel = typeof nativeLevels[number]
type Box = [number, number, number, number]
type Asset = { path: string; sha256: string }
type RecordData = Asset & {
  level: NativeLevel
  box_yx: Box
  encoding: 'float32-le-m'
  state: 'reference' | 'candidate' | 'adopted'
  parent: string | null
  parent_sha256: string | null
}
export type NativeManifest = {
  planet?: string
  root_revision?: string
  schema: string
  grid_version: string
  native_shape_yx: [number, number]
  registration: string
  radius_km: number
  source_elevation_sha256: string
  subdivisions_per_native_pixel: Record<NativeLevel, number>
  water_readback?: Asset
  records: Record<string, RecordData>
}

type ReadAsset = (name: string) => Promise<Blob>
const checksum = /^[a-f0-9]{64}$/

async function nativeDigest(bytes: ArrayBuffer): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
    b => b.toString(16).padStart(2, '0')).join('')
}

async function verified(read: ReadAsset, file: string, sha: string) {
  const bytes = await (await read(file)).arrayBuffer()
  if (await nativeDigest(bytes) !== sha) throw new Error(`Terrain asset hash does not match for ${file}`)
  return bytes
}

/** Native elevation cells carry geographic ownership independently of the render atlas. */
export async function openNativeSurface(read: ReadAsset, manifestSha?: string) {
  const manifestBytes = manifestSha
    ? await verified(read, 'native.json', manifestSha)
    : await (await read('native.json')).arrayBuffer()
  const manifest = JSON.parse(new TextDecoder().decode(manifestBytes)) as NativeManifest
  return bindNativeSurface(manifest, read)
}

export function bindNativeSurface(manifest: NativeManifest, read: ReadAsset) {
  const [rows, cols] = manifest.native_shape_yx
  const scale = manifest.subdivisions_per_native_pixel
  const expected = nativeSubdivisionPlan(manifest.radius_km, rows).subdivisions_per_native_pixel
  if (manifest.schema !== 'dreamulator-terrain-native-authority-v1'
      || manifest.registration !== 'global-equirectangular-pixel-centre'
      || !checksum.test(manifest.grid_version) || !checksum.test(manifest.source_elevation_sha256)
      || !(manifest.radius_km > 0 && Number.isFinite(manifest.radius_km))
      || !Number.isSafeInteger(cols) || cols < 2 || !Number.isSafeInteger(cols * expected['30m'])
      || nativeLevels.some(level => scale[level] !== expected[level])) {
    throw new Error('Invalid native terrain manifest')
  }

  const entries = Object.entries(manifest.records)
  for (const [id, record] of entries) {
    const { level, box_yx: [a, b, c, d], path, sha256 } = record
    const factor = scale[level]
    const index = nativeLevels.indexOf(level)
    if (index < 0 || !record.box_yx.every(n => Number.isSafeInteger(n) && n >= 0)
        || a >= c || b >= d || c > rows * factor || d > cols * factor
        || record.encoding !== 'float32-le-m' || !checksum.test(sha256) || path !== `assets/${sha256}.f32`) {
      throw new Error('Malformed terrain elevation asset ' + id)
    }
    if (entries.some(([key, other]) => {
      const [y, x, endY, endX] = other.box_yx
      return key !== id && other.level === level && y < c && a < endY && x < d && b < endX
    })) throw new Error('Overlapping native terrain assets')

    if (level === 'overview' && record.state === 'reference'
        && record.parent === null && record.parent_sha256 === null) continue
    const parent = record.parent && manifest.records[record.parent]
    if (!parent || parent.level !== nativeLevels[index - 1] || parent.sha256 !== record.parent_sha256
        || (record.state !== 'candidate' && record.state !== 'adopted')
        || (record.state === 'adopted' && parent.state === 'candidate')) {
      throw new Error('Native elevation parent mismatch for ' + id)
    }
    const ratio = factor / scale[parent.level]
    const [y, x, endY, endX] = parent.box_yx
    if (a < y * ratio || b < x * ratio || c > endY * ratio || d > endX * ratio
        || record.box_yx.some(v => v % ratio !== 0)) throw new Error('Unaligned native terrain child')
  }

  const cache = new Map<string, Promise<Float32Array>>()
  function asset(record: RecordData) {
    const [a, b, c, d] = record.box_yx
    const size = (c - a) * (d - b)
    const existing = cache.get(record.sha256)
    if (existing) return existing.then(values => {
      if (values.length !== size) throw new Error('Unexpected native elevation length')
      return values
    })
    const pending = verified(read, record.path, record.sha256).then(raw => {
      if (raw.byteLength !== 4 * size) throw new Error('Unexpected native elevation length')
      if (new Uint8Array(Uint32Array.of(1).buffer)[0] === 1) return new Float32Array(raw)
      const data = new DataView(raw)
      return Float32Array.from({ length: size }, (_, i) => data.getFloat32(i * 4, true))
    }).catch(error => {
      cache.delete(record.sha256)
      throw error
    })
    cache.set(record.sha256, pending)
    return pending
  }

  function locate(lat: number, lon: number, requested: NativeLevel, options?: {
    preview?: boolean; minimum?: NativeLevel
  }) {
    if (!Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lon)) return null
    const row = (90 - lat) / 180 * rows
    const col = Math.abs(lat) === 90 ? 0 : (wrapLon(lon) + 180) / 360 * cols
    for (let i = nativeLevels.indexOf(requested); i >= nativeLevels.indexOf(options?.minimum ?? 'overview'); i--) {
      const level = nativeLevels[i]
      const y = Math.min(rows * scale[level] - 1, Math.floor(row * scale[level]))
      const x = Math.floor(col * scale[level])
      for (const [key, record] of entries) {
        const [a, b, c, d] = record.box_yx
        if (record.level === level && (options?.preview || record.state !== 'candidate')
            && a <= y && y < c && b <= x && x < d) {
          return { key, record, native_yx: [y, x], index: (y - a) * (d - b) + x - b }
        }
      }
    }
    return null
  }

  function waterReceipt() {
    const proof = manifest.water_readback
    if (!proof) return Promise.resolve(null)
    if (!checksum.test(proof.sha256) || proof.path !== `assets/${proof.sha256}.json`) {
      throw new Error('Invalid terrain water receipt path')
    }
    return verified(read, proof.path, proof.sha256).then(bytes => JSON.parse(new TextDecoder().decode(bytes)) as unknown)
  }

  return { manifest, locate, asset, waterReceipt }
}
