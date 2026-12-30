import { cubeCellId, type CubeSimulationGrid } from '../viewers/map/cubeProjection'
import type { createT21SpectralTables } from './spectralTransform'
import type { EpsMapForcing } from './mapForcing'

/** The elevation product and the mapping used to interpret its pixels. */
export type EpsRasterVersion = {
  sha256: string; width: number; height: number; minM: number; maxM: number; seaLevelM: number
}

export type EpsMapSurface =
  | { kind: 'mesh'; samples: Float64Array; grid?: CubeSimulationGrid }
  | { kind: 'raster'; elevation: Float32Array; width: number; height: number; minM: number; maxM: number; seaLevelM: number;
    version?: EpsRasterVersion }

export interface EpsMapEnvironment {
  radiusM: number
  gravityMPerS2: number
  stellarTemperatureK?: number
  forcing: EpsMapForcing
}

export interface EpsMapInput extends EpsMapEnvironment {
  surface: EpsMapSurface
}

type T21Grid = ReturnType<typeof createT21SpectralTables>['grid']

const degrees = 180 / Math.PI

/** Assign a source centre to the nearest Gaussian latitude and uniform longitude. */
function gridBox(grid: T21Grid, lat: number, lon: number): number {
  let row = 0
  while (row + 1 < grid.latitudesRad.length && lat < (grid.latitudesRad[row] + grid.latitudesRad[row + 1]) * degrees / 2) row++
  const columns = grid.longitudesRad.length
  const column = ((Math.floor(lon * columns / 360 + 0.5) % columns) + columns) % columns
  return row * columns + column
}

/** Use the containing cube cell or nearest legacy site, and area-weighted land height, as in the native boundary exporter. */
export function regridEpsSurface(input: EpsMapSurface, grid: T21Grid) {
  const mask = new Uint8Array(grid.points)
  const fallbackM = new Float64Array(grid.points)
  const area = new Float64Array(grid.points)
  const height = new Float64Array(grid.points)
  const columns = grid.longitudesRad.length
  if (input.kind === 'raster') {
    const { width, height: rows, elevation, minM, maxM, seaLevelM } = input
    if (!Number.isInteger(width) || !Number.isInteger(rows) || width < 1 || rows < 1 || elevation.length !== width * rows
      || ![minM, maxM, seaLevelM].every(Number.isFinite) || minM > maxM) throw new RangeError('Invalid EPS elevation raster')
    /** Decode a source height to metres relative to the selected sea level. */
    const heightAt = (offset: number) => {
      const metres = minM + elevation[offset] * (maxM - minM) - seaLevelM
      if (!Number.isFinite(metres)) throw new RangeError('Invalid EPS elevation sample')
      return metres
    }
    const outputRow = Array.from({ length: rows }, (_, y) => gridBox(grid, 90 - (y + 0.5) * 180 / rows, 0))
    const outputCol = Array.from({ length: width }, (_, x) => gridBox(grid, 90, (x + 0.5) * 360 / width - 180))
    for (let y = 0; y < rows; y++) {
      const weight = Math.cos((90 - (y + 0.5) * 180 / rows) / degrees)
      for (let x = 0; x < width; x++) {
        const elevationM = heightAt(y * width + x)
        if (elevationM <= 0) continue
        const point = outputRow[y] + outputCol[x]
        area[point] += weight
        height[point] += weight * elevationM
      }
    }
    for (let point = 0; point < grid.points; point++) {
      const lon = grid.longitudesRad[point % columns] * degrees
      const lat = grid.latitudesRad[Math.floor(point / columns)] * degrees
      const x = Math.floor((((lon + 180) % 360 + 360) % 360) * width / 360)
      const y = Math.min(rows - 1, Math.floor((90 - lat) * rows / 180))
      fallbackM[point] = heightAt(y * width + x)
      mask[point] = Number(fallbackM[point] > 0)
    }
  } else {
    const { samples, grid: cube } = input
    const stride = 5 // latitude, longitude, area, land flag and elevation above sea level
    if (!samples.length || samples.length % stride) throw new RangeError('Invalid EPS surface mesh')
    if (cube && 6 * cube.face_size ** 2 * stride !== samples.length) throw new RangeError('Invalid EPS cube size')
    const xyz = cube ? null : new Float64Array(samples.length / stride * 3)
    for (let i = 0; i < samples.length; i += stride) {
      const [lat, lon, weight, land, elevationM] = samples.subarray(i, i + stride)
      if (![lat, lon, weight, land, elevationM].every(Number.isFinite) || Math.abs(lat) > 90 || weight <= 0
        || (land !== 0 && land !== 1)) throw new RangeError('Invalid EPS mesh sample')
      if (xyz) {
        const p = i / stride * 3
        const cosLat = Math.cos(lat / degrees)
        xyz[p] = cosLat * Math.cos(lon / degrees)
        xyz[p + 1] = cosLat * Math.sin(lon / degrees)
        xyz[p + 2] = Math.sin(lat / degrees)
      }
      if (!land) continue
      const point = gridBox(grid, lat, lon)
      area[point] += weight
      height[point] += weight * Math.max(0, elevationM)
    }
    for (let point = 0; point < grid.points; point++) {
      const lat = grid.latitudesRad[Math.floor(point / columns)]
      const lon = grid.longitudesRad[point % columns]
      if (cube) {
        const i = stride * cubeCellId(cube, lon * degrees, lat * degrees)
        mask[point] = samples[i + 3]
        fallbackM[point] = samples[i + 4]
        continue
      }
      const x = Math.cos(lat) * Math.cos(lon)
      const y = Math.cos(lat) * Math.sin(lon)
      const z = Math.sin(lat)
      let nearest = -Infinity
      let nearestLand = -Infinity
      for (let i = 0; i < samples.length; i += stride) {
        const p = i / stride * 3
        const similarity = x * xyz![p] + y * xyz![p + 1] + z * xyz![p + 2]
        if (similarity > nearest) {
          nearest = similarity
          mask[point] = samples[i + 3]
        }
        if (area[point] === 0 && samples[i + 3] && similarity > nearestLand) {
          nearestLand = similarity
          fallbackM[point] = samples[i + 4]
        }
      }
    }
  }
  return { mask, elevationM: Float64Array.from(height, (total, i) =>
    mask[i] ? area[i] > 0 ? total / area[i] : Math.max(0, fallbackM[i]) : 0) }
}
