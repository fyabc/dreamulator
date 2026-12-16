import type { CVTMesh, CVTVertex, VoronoiCell } from '../viewers/map/types'

const NULL_IDX = 0xffffffff

interface ColumnPack {
  t: string
  data?: Uint8Array
  table?: (string | string[])[]
  idx?: Uint8Array
}

interface FlatIndex {
  off: Uint32Array
  idx: Int32Array
}

/** msgpack-bin → typed-array views, created once per column. */
interface ColumnView {
  number?: Float64Array | Int32Array
  b?: Uint8Array
  table?: (string | string[])[]
  idx?: Uint32Array
}

/** msgpack bin blobs are views into one shared decode buffer at arbitrary
 * offsets; typed arrays need aligned starts. Copy only when unaligned (the
 * decoder worker usually hands owning aligned copies already). */
function alignedBytes(bin: Uint8Array, size: number): Uint8Array {
  // Constructor copy, not slice(): node Buffers slice as views.
  return bin.byteOffset % size === 0 ? bin : new Uint8Array(bin)
}

function viewOf(col: ColumnPack): ColumnView {
  const v: ColumnView = {}
  if (col.t === 'd' && col.data) {
    const b = alignedBytes(col.data, 8)
    v.number = new Float64Array(b.buffer, b.byteOffset, b.byteLength / 8)
  } else if (col.t === 'i' && col.data) {
    const b = alignedBytes(col.data, 4)
    v.number = new Int32Array(b.buffer, b.byteOffset, b.byteLength / 4)
  } else if (col.t === 'b' && col.data) v.b = col.data
  else if ((col.t === 's' || col.t === 'S2') && col.idx) {
    v.table = col.table ?? []
    const b = alignedBytes(col.idx, 4)
    v.idx = new Uint32Array(b.buffer, b.byteOffset, b.byteLength / 4)
  }
  return v
}

function readAt(v: ColumnView, i: number): number | boolean | string | string[] | null {
  if (v.number) {
    const x = v.number[i]
    return Number.isNaN(x) ? null : x
  }
  if (v.b) {
    const x = v.b[i]
    return x === 2 ? null : x !== 0
  }
  if (v.idx) {
    const j = v.idx[i]
    if (j === NULL_IDX) return null
    const s = v.table![j]
    return Array.isArray(s) ? s.slice() : s
  }
  return null
}

/** A complete mesh with aligned binary columns from the decoder worker. */
export function isColumnarMesh(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && (value as Record<string, unknown>).format === 'mesh-columns-v1'
}

export function composeColumnarMesh(value: unknown): CVTMesh | null {
  if (!isColumnarMesh(value)) return null
  const geo = value
  const n = (geo.num_cells as number) ?? 0
  if (!Number.isSafeInteger(n) || n <= 0) return null

  const neighborsFlat = flatIndex(geo.neighbors as Record<string, Uint8Array>)
  if (neighborsFlat.off.length !== n + 1) throw new Error('Invalid mesh cell count')
  const columns = Object.entries((geo.columns as Record<string, ColumnPack>) ?? {}).map(
    ([name, col]) => [name, viewOf(col)] as const,
  )
  if (!columns.length || columns.some(([, col]) =>
    (col.number?.length ?? col.b?.length ?? col.idx?.length) !== n
  )) throw new Error('Invalid mesh column length')

  // Vertices: flat f64 blob → {id, lon, lat} (same math as the combined path).
  const vbytes = alignedBytes(geo.vertices as Uint8Array, 8)
  const vflat = new Float64Array(vbytes.buffer, vbytes.byteOffset, vbytes.byteLength / 8)
  const vertices: CVTVertex[] = new Array(vflat.length / 3)
  for (let i = 0; i < vertices.length; i++) {
    const x = vflat[i * 3]
    const y = vflat[i * 3 + 1]
    const z = vflat[i * 3 + 2]
    const r = Math.sqrt(x * x + y * y + z * z)
    vertices[i] = {
      id: i,
      lat: Math.asin(Math.max(-1, Math.min(1, y / Math.max(r, 1e-12)))) * (180 / Math.PI),
      lon: Math.atan2(z, x) * (180 / Math.PI),
    }
  }

  const regionsFlat = flatIndex(geo.regions as Record<string, Uint8Array>)

  const cells: VoronoiCell[] = new Array(n)
  for (let i = 0; i < n; i++) {
    const c: Record<string, unknown> = {}
    for (const [name, v] of columns) c[name] = readAt(v, i)
    const o0 = neighborsFlat.off[i]
    const o1 = neighborsFlat.off[i + 1]
    c.neighbors =
      o1 > o0
        ? Array.from(neighborsFlat.idx.subarray(o0, o1))
        : []
    cells[i] = c as unknown as VoronoiCell
  }

  const regions: CVTMesh['regions'] = new Array(regionsFlat.off.length - 1)
  for (let i = 0; i < regions.length; i++) {
    regions[i] = {
      id: i,
      vertex_ids: Array.from(
        regionsFlat.idx.subarray(regionsFlat.off[i], regionsFlat.off[i + 1]),
      ),
      plate_id: (cells[i] as VoronoiCell | undefined)?.plate_id ?? null,
      boundaries: null,
    }
  }

  return {
    seed: (geo.seed as number) ?? 0,
    num_cells: n,
    jitter_sigma: geo.jitter_sigma as number | undefined,
    lloyd_iterations: geo.lloyd_iterations as number | undefined,
    cells,
    vertices,
    regions,
  }
}

function flatIndex(pack: Record<string, Uint8Array> | undefined): FlatIndex {
  if (!pack?.off || !pack?.idx) return { off: new Uint32Array(0), idx: new Int32Array(0) }
  const offBytes = alignedBytes(pack.off, 4)
  const idxBytes = alignedBytes(pack.idx, 4)
  const off = new Uint32Array(offBytes.buffer, offBytes.byteOffset, offBytes.byteLength / 4)
  const idx = new Int32Array(idxBytes.buffer, idxBytes.byteOffset, idxBytes.byteLength / 4)
  return { off, idx }
}
