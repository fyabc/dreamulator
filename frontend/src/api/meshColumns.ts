import type { CVTMesh, CVTVertex, SurfaceCell, SurfaceMesh, VoronoiCell } from '../viewers/map/types'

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

/** Materialize a short index list without a typed-array view and iterator per cell. */
function indexList({ off, idx }: FlatIndex, i: number): number[] {
  const start = off[i]
  const end = off[i + 1]
  if (end < start || end > idx.length) throw new Error('Invalid mesh index range')
  const out = new Array<number>(end - start)
  for (let j = 0; j < out.length; j++) out[j] = idx[start + j]
  return out
}

/** Workers and synchronous callers drain the same batches without scheduling. */
export function composeColumnarMesh(value: unknown): CVTMesh | null {
  const batches = meshBatches(value)
  let step = batches.next()
  while (!step.done) step = batches.next()
  return step.value
}

/** Let the browser handle input and paint while a large mesh is being unpacked. */
export async function composeColumnarMeshAsync(value: unknown): Promise<CVTMesh | null> {
  return drainAsync(meshBatches(value))
}

async function drainAsync<T>(batches: Generator<void, T>) {
  const scheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler
  let start = performance.now()
  for (;;) {
    const step = batches.next()
    if (step.done) return step.value
    if (performance.now() - start < 12) continue
    if (scheduler?.yield) await scheduler.yield()
    else await new Promise<void>(resolve => setTimeout(resolve, 0))
    start = performance.now()
  }
}

const surfaceKeys = ['id', 'x', 'y', 'z', 'elevation', 'water_class', 'is_lake', 'ice_thickness_m',
  'biome', 'temperature_C', 'precipitation_mm'] as const

export function composeExploreSurface(value: unknown): Promise<SurfaceMesh> {
  return drainAsync(surfaceBatches(value))
}

function* surfaceBatches(value: unknown): Generator<void, SurfaceMesh> {
  const raw = value as { format: string; num_cells: number; columns: Record<string, ColumnPack> }
  const n = raw?.num_cells
  if (raw?.format !== 'explore-surface-v1' || !Number.isSafeInteger(n) || n <= 0) {
    throw new Error('Invalid explorer surface')
  }
  const views = surfaceKeys.map(key => viewOf(raw.columns[key]))
  checkLengths(views, n)
  const cells = new Array<SurfaceCell>(n)
  for (let i = 0; i < n; i++) {
    if (i % 2048 === 0) yield
    const cell: Record<string, unknown> = {}
    for (let k = 0; k < surfaceKeys.length; k++) cell[surfaceKeys[k]] = readAt(views[k], i)
    if (!Number.isInteger(cell.id) || !Number.isFinite(cell.x) || !Number.isFinite(cell.y) ||
        !Number.isFinite(cell.z) || !Number.isFinite(cell.elevation)) throw new Error('Invalid surface coordinates')
    cells[i] = cell as SurfaceCell
  }
  return { cells }
}

function checkLengths(views: ColumnView[], count: number) {
  if (!views.length || views.some(v => (v.number?.length ?? v.b?.length ?? v.idx?.length) !== count)) {
    throw new Error('Invalid mesh column length')
  }
}

function* meshBatches(value: unknown): Generator<void, CVTMesh | null> {
  if (!isColumnarMesh(value)) return null
  const geo = value
  const n = (geo.num_cells as number) ?? 0
  if (!Number.isSafeInteger(n) || n <= 0) return null

  const neighborsFlat = flatIndex(geo.neighbors as Record<string, Uint8Array>)
  if (neighborsFlat.off.length !== n + 1) throw new Error('Invalid mesh cell count')
  const columns = Object.entries((geo.columns as Record<string, ColumnPack>) ?? {}).map(
    ([name, col]) => [name, viewOf(col)] as const,
  )
  checkLengths(columns.map(([, view]) => view), n)

  // Vertices: flat f64 blob → {id, lon, lat} (same math as the combined path).
  const vbytes = alignedBytes(geo.vertices as Uint8Array, 8)
  const vflat = new Float64Array(vbytes.buffer, vbytes.byteOffset, vbytes.byteLength / 8)
  const vertices: CVTVertex[] = new Array(vflat.length / 3)
  for (let i = 0; i < vertices.length; i++) {
    if (i && i % 16384 === 0) yield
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

  // Clone a stable row shape instead of adding dozens of keys to each cell.
  const template = Object.fromEntries([...columns.map(([name]) => [name, null]), ['neighbors', null]])
  const cells: VoronoiCell[] = new Array(n)
  for (let i = 0; i < n; i++) {
    if (i % 2048 === 0) yield
    const c: Record<string, unknown> = { ...template }
    for (const [name, v] of columns) c[name] = readAt(v, i)
    c.neighbors = indexList(neighborsFlat, i)
    cells[i] = c as unknown as VoronoiCell
  }

  const regions: CVTMesh['regions'] = new Array(regionsFlat.off.length - 1)
  for (let i = 0; i < regions.length; i++) {
    if (i % 16384 === 0) yield
    regions[i] = {
      id: i,
      vertex_ids: indexList(regionsFlat, i),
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
