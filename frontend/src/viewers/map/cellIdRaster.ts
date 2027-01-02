import type { SurfaceMesh } from './types'
import { cubeCellId, type CubeSimulationGrid } from './cubeProjection.ts'
import { KDTree3D } from '../../components/map/utils/kdtree.ts'

export interface CellArrays {
  ids: Uint32Array
  x: Float64Array
  y: Float64Array
  z: Float64Array
}

export function cellArrays(cvtMesh: SurfaceMesh): CellArrays {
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

const DEG2RAD = Math.PI / 180

/** Exact nearest-cell raster. Search a ball of one typical cell spacing
 * around each unit sample. The radius affects the hit rate only: if there
 * is no hit, or a tie, the original double-precision tree decides. */
export function fillCellIdMap(data: CellArrays | CubeSimulationGrid, width: number, height: number): Uint32Array {
  if ('face_size' in data) {
    const pixels = new Uint32Array(width * height)
    for (let row = 0; row < height; row++) {
      const lat = 90 - 180 * row / Math.max(height - 1, 1)
      for (let col = 0; col < width; col++) {
        pixels[row * width + col] = cubeCellId(data, 360 * col / Math.max(width - 1, 1) - 180, lat)
      }
    }
    return pixels
  }
  const { ids, x, y, z } = data
  const map = new Uint32Array(width * height)
  if (width < 2 || height < 2 || !ids.length) return map.fill(0xffffffff)
  const radius = Math.min(1, Math.sqrt(4 * Math.PI / ids.length))
  const limit = radius * radius
  const rowsPerRad = (height - 1) / Math.PI
  const colsPerRad = (width - 1) / (2 * Math.PI)
  // Any point inside the ball subtends at most asin(radius) at the
  // origin, even when cell positions are not perfectly normalized.
  const rows = radius === 1 ? height : Math.ceil(Math.asin(radius) * rowsPerRad) + 1
  const first = new Int32Array(height).fill(-1)
  const next = new Int32Array(ids.length)
  const column = new Float64Array(ids.length)
  for (let i = 0; i < ids.length; i++) {
    if (!Number.isFinite(x[i] + y[i] + z[i])) continue
    const lat = Math.atan2(y[i], Math.hypot(x[i], z[i]))
    const row = Math.round((Math.PI / 2 - lat) * rowsPerRad)
    next[i] = first[row]
    first[row] = i
    column[i] = (Math.atan2(z[i], x[i]) + Math.PI) * colsPerRad
  }

  const cosLon = new Float64Array(width)
  const sinLon = new Float64Array(width)
  for (let px = 0; px < width; px++) {
    const lon = ((px / (width - 1)) * 360 - 180) * DEG2RAD
    cosLon[px] = Math.cos(lon)
    sinLon[px] = Math.sin(lon)
  }
  let tree: KDTree3D | undefined
  const best = new Float64Array(width)
  const tied = new Uint8Array(width)
  for (let py = 0; py < height; py++) {
    const lat = (90 - (py / (height - 1)) * 180) * DEG2RAD
    const cosLat = Math.cos(lat)
    const sinLat = Math.sin(lat)
    const offset = py * width
    best.fill(limit)
    tied.fill(0)
    const visit = (i: number, dy: number, start: number, end: number) => {
      for (let px = start; px <= end; px++) {
        const dx = cosLat * cosLon[px] - x[i]
        const dz = cosLat * sinLon[px] - z[i]
        const distance = dx * dx + dy * dy + dz * dz
        if (distance > best[px]) continue
        tied[px] = Number(distance === best[px])
        best[px] = distance
        map[offset + px] = ids[i]
      }
    }
    // Project the same ball onto the equatorial plane. Close to the poles
    // it contains the axis, so every longitude is a candidate.
    const span = radius >= cosLat ? width : Math.asin(radius / cosLat) * colsPerRad
    for (let row = Math.max(0, py - rows); row <= Math.min(height - 1, py + rows); row++) {
      for (let i = first[row]; i !== -1; i = next[i]) {
        const dy = sinLat - y[i]
        if (dy * dy >= limit) continue
        const left = Math.floor(column[i] - span)
        const right = Math.ceil(column[i] + span)
        // Both end columns represent the date line. Evaluate them separately
        // because sin(-pi) and sin(pi) have different rounding errors.
        if (right - left >= width - 1) visit(i, dy, 0, width - 1)
        else {
          visit(i, dy, Math.max(0, left), Math.min(width - 1, right))
          if (left <= 0) visit(i, dy, left + width - 1, width - 1)
          if (right >= width - 1) visit(i, dy, 0, right - width + 1)
        }
      }
    }
    for (let px = 0; px < width; px++) {
      if (best[px] < limit && !tied[px]) continue
      tree ??= new KDTree3D(Array.from(ids, (id, i) => [x[i], y[i], z[i], id]), true)
      map[offset + px] = tree.nearest(cosLat * cosLon[px], sinLat, cosLat * sinLon[px])
    }
  }
  return map
}
