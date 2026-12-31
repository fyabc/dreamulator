/**
 * useCellIdMap — pre-computes a cell-ID texture for fast palette-based rendering.
 *
 * Each pixel stores its containing EAC cell ID or the nearest CVT
 * cell. A worker rasterizes nearby candidates by latitude
 * band and resolves gaps and ties with a KD-tree.
 *
 * Cell-based color modes (plates, boundaries, climate overlays) then use this
 * map for O(1) per-pixel palette lookup.  It is built only when a consumer
 * asks for it (climate/ecological overlays), so a plain terrain view no longer
 * pays for it before first paint.
 */

import { useEffect, useState } from 'react'
import { mark } from '../../utils/perf'
import { fillCellIdMap, type CellArrays } from './cellIdRaster'
import type { SurfaceMesh } from './types'

/**
 * Pre-computed cell-ID map: for each equirectangular pixel, the ID of the
 * nearest CVT cell.  Stored as a Uint32Array of size width × height.
 * Value 0xFFFFFFFF means "no cell" (shouldn't happen with valid mesh).
 */
export type CellIdMap = Uint32Array

interface UseCellIdMapOptions {
  cvtMesh: SurfaceMesh | null | undefined
  width: number
  height: number
}

/**
 * Module-level single-entry cache.  Mobile and desktop map viewers are mounted
 * simultaneously and would otherwise each rebuild the identical map.  The
 * result is deterministic for a given (mesh, width, height), so sharing one
 * array across consumers is safe.
 */
let cellIdCache: { mesh: SurfaceMesh; width: number; height: number; map: CellIdMap } | null = null
// The satellite preview and full-size map start together. A single pending
// slot would let the preview evict the full build before MapViewer subscribes.
const pending = new WeakMap<SurfaceMesh, Map<string, Promise<CellIdMap>>>()

function cellArrays(cvtMesh: SurfaceMesh): CellArrays {
  const cells = cvtMesh.cells
  const ids = new Uint32Array(cells.length)
  const x = new Float64Array(cells.length)
  const y = new Float64Array(cells.length)
  const z = new Float64Array(cells.length)
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i]
    ids[i] = cell.id
    if (cell.x !== undefined && cell.y !== undefined && cell.z !== undefined) {
      x[i] = cell.x
      y[i] = cell.y
      z[i] = cell.z
    } else if ('lon' in cell) {
      const lonRad = (cell.lon * Math.PI) / 180
      const latRad = (cell.lat * Math.PI) / 180
      const cosLat = Math.cos(latRad)
      x[i] = cosLat * Math.cos(lonRad)
      y[i] = Math.sin(latRad)
      z[i] = cosLat * Math.sin(lonRad)
    } else throw new Error('Missing cell coordinates')
  }
  return { ids, x, y, z }
}

/** Derive a coarser map from an already-built larger map of the same mesh so
 *  consumers such as the stellar-view satellite picture do not rebuild the
 *  KD-tree pass at a different resolution after the explorer/map viewer. */
function deriveFromCachedCellIdMap(cvtMesh: SurfaceMesh, width: number, height: number): CellIdMap | null {
  if (!cellIdCache || cellIdCache.mesh !== cvtMesh) return null
  if (cellIdCache.width === width && cellIdCache.height === height) return cellIdCache.map
  // A resampled pixel can fall on the opposite side of an exact cube boundary.
  if (cvtMesh.grid) return null
  if (cellIdCache.width < width || cellIdCache.height < height || width < 2 || height < 2) return null
  const src = cellIdCache.map
  const sw = cellIdCache.width
  const sh = cellIdCache.height
  const map = new Uint32Array(width * height)
  const cols = new Int32Array(width)
  for (let px = 0; px < width; px++) {
    cols[px] = Math.round((px / (width - 1)) * (sw - 1))
  }
  for (let py = 0; py < height; py++) {
    const sy = Math.round((py / (height - 1)) * (sh - 1))
    const rowOff = py * width
    const srcOff = sy * sw
    for (let px = 0; px < width; px++) map[rowOff + px] = src[srcOff + cols[px]]
  }
  return map
}

export function loadCellIdMap(cvtMesh: SurfaceMesh, width: number, height: number, background = false): Promise<CellIdMap> {
  if (cellIdCache && cellIdCache.mesh === cvtMesh && cellIdCache.width === width &&
    cellIdCache.height === height) {
    return Promise.resolve(cellIdCache.map)
  }
  const sizes = pending.get(cvtMesh) ?? new Map<string, Promise<CellIdMap>>()
  const key = `${width}x${height}`
  const existing = sizes.get(key)
  if (existing) return background ? existing : existing.catch(() => loadCellIdMap(cvtMesh, width, height))
  pending.set(cvtMesh, sizes)
  const arrays = cvtMesh.grid ?? cellArrays(cvtMesh)
  let promise: Promise<CellIdMap>
  if (typeof Worker === 'undefined') {
    promise = Promise.resolve().then(() => fillCellIdMap(arrays, width, height))
  } else {
    promise = new Promise<CellIdMap>((resolve, reject) => {
      let worker: Worker
      try {
        worker = new Worker(new URL('./cellIdMap.worker.ts', import.meta.url), { type: 'module' })
      } catch (error) {
        if (background) return reject(error)
        try {
          resolve(fillCellIdMap(arrays, width, height))
        } catch {
          reject(error)
        }
        return
      }
      worker.onmessage = ({ data }: MessageEvent<{ map: CellIdMap }>) => {
        worker.terminate()
        resolve(data.map)
      }
      const fallback = (event: Event) => {
        worker.terminate()
        if (background) return reject(event)
        try {
          resolve(fillCellIdMap(cvtMesh.grid ?? cellArrays(cvtMesh), width, height))
        } catch {
          reject(event)
        }
      }
      worker.onerror = fallback
      worker.onmessageerror = fallback
      worker.postMessage({ ...arrays, width, height },
        'ids' in arrays ? [arrays.ids.buffer, arrays.x.buffer, arrays.y.buffer, arrays.z.buffer] : [])
    })
  }
  sizes.set(key, promise)
  void promise.then((map) => {
    sizes.delete(key)
    if (cellIdCache?.mesh !== cvtMesh || width >= cellIdCache.width || height >= cellIdCache.height) {
      cellIdCache = { mesh: cvtMesh, width, height, map }
    }
  }, () => sizes.delete(key))
  return promise
}

/**
 * Return the cached cell-ID map, building it in a worker when needed.
 * Returns null until the worker finishes; consumers fall back to the raster
 * base in the meantime.
 */
export default function useCellIdMap({
  cvtMesh,
  width,
  height,
}: UseCellIdMapOptions): CellIdMap | null {
  // Never pair a previous world's IDs with new climate data before effects run.
  const [entry, setMap] = useState(() => {
    const map = cvtMesh && deriveFromCachedCellIdMap(cvtMesh, width, height)
    return map ? { cvtMesh, width, height, map } : null
  })

  useEffect(() => {
    if (!cvtMesh || !cvtMesh.cells.length || width <= 0 || height <= 0) {
      setMap(null)
      return
    }
    const derived = deriveFromCachedCellIdMap(cvtMesh, width, height)
    if (derived) {
      setMap({ cvtMesh, width, height, map: derived })
      return
    }
    let cancelled = false
    mark('cell-id-map-start')
    void loadCellIdMap(cvtMesh, width, height).then((result) => {
      if (cancelled) return
      mark('cell-id-map-end')
      setMap({ cvtMesh, width, height, map: result })
    }, () => {
      if (!cancelled) setMap(null)
    })
    return () => { cancelled = true }
  }, [cvtMesh, width, height])

  return entry && entry.cvtMesh === cvtMesh && entry.width === width && entry.height === height ? entry.map : null
}
