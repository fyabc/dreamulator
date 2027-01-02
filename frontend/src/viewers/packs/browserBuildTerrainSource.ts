import { decode, encode } from '@msgpack/msgpack'
import { decodeMonthlyClimate } from '../../api/monthlyClimate.ts'
import { composeColumnarMesh, isColumnarMesh } from '../../api/meshColumns.ts'
import { recipe } from '../../td-core/tdRecipe.ts'
import type { WorldTerrainInput } from '../../workers/worldTerrainSource.worker.ts'

interface BuildMeshCell {
  x?: number
  y?: number
  z?: number
  lon?: number
  lat?: number
  elevation?: number
}

function meshSurface(raw: unknown) {
  if (isColumnarMesh(raw)) {
    const mesh = composeColumnarMesh(raw)
    if (!mesh) throw new Error('Invalid browser build mesh')
    return { cells: mesh.cells as unknown as BuildMeshCell[], grid: mesh.grid }
  }
  if (raw && typeof raw === 'object' && Array.isArray((raw as { cells?: unknown }).cells)) {
    return { cells: (raw as { cells: BuildMeshCell[] }).cells, grid: undefined }
  }
  throw new Error('Invalid browser build mesh')
}

async function meshPayload(file: Blob): Promise<unknown> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  const gzip = bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b
  const raw = gzip
    ? new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer())
    : bytes
  return decode(raw)
}

function unitPosition(cell: BuildMeshCell): [number, number, number] {
  const x = Number(cell.x)
  const y = Number(cell.y)
  const z = Number(cell.z)
  if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) && (x !== 0 || y !== 0 || z !== 0)) {
    const length = Math.hypot(x, y, z)
    return [x / length, y / length, z / length]
  }
  const lon = Number(cell.lon) * Math.PI / 180
  const lat = Number(cell.lat) * Math.PI / 180
  const cosLat = Math.cos(lat)
  return [cosLat * Math.cos(lon), Math.sin(lat), cosLat * Math.sin(lon)]
}

/**
 * Build the same TD conditioning packet the static exporter writes, from a
 * browser-built world's mesh and monthly climate. This lets a built browser
 * world refine terrain without a separately saved climate trial.
 */
export async function terrainSourceFromBuildFiles(files: ReadonlyMap<string, Blob>, planet: string): Promise<WorldTerrainInput | null> {
  const meshFile = files.get(`maps/${planet}/mesh/cvt_mesh.msgpack.gz`)
  const climateFile = files.get(`maps/${planet}/climate/climate_monthly.msgpack`)
  if (!meshFile || !climateFile) return null
  return terrainSourceFromClimate(meshFile, climateFile)
}

export async function terrainSourceFromClimate(meshFile: Blob, climateFile: Blob,
  expectedCells?: number, expectedGrid?: string): Promise<WorldTerrainInput> {
  const { cells, grid } = meshSurface(await meshPayload(meshFile))
  const climate = decodeMonthlyClimate(await climateFile.arrayBuffer())
  if (climate.gridId !== grid?.id || !cells.length || climate.numCells !== cells.length || climate.months !== 12 ||
      (expectedCells !== undefined && cells.length !== expectedCells) || (expectedGrid && grid?.id !== expectedGrid)) {
    throw new Error('Invalid browser build TD source')
  }
  const count = cells.length
  const positions = grid ? null : new Float64Array(count * 3)
  const elevation = new Float64Array(count)
  const temperatureMean = new Float64Array(count)
  const temperatureStd = new Float64Array(count)
  const precipitationTotal = new Float64Array(count)
  const precipitationCv = new Float64Array(count)
  const eps = recipe.precipitationCvEpsilonMm
  for (let cell = 0; cell < count; cell += 1) {
    positions?.set(unitPosition(cells[cell]), cell * 3)
    const height = Number(cells[cell].elevation)
    if (!Number.isFinite(height)) throw new Error('Invalid browser build elevation')
    elevation[cell] = height
    const offset = cell * 12
    let tSum = 0
    let pSum = 0
    for (let month = 0; month < 12; month += 1) {
      const t = climate.tMonthly[offset + month]
      const p = climate.pMonthly[offset + month]
      if (!Number.isFinite(t) || !Number.isFinite(p) || p < 0) throw new Error('Invalid browser build climate')
      tSum += t
      pSum += p
    }
    const tMean = tSum / 12
    const pMean = pSum / 12
    let tSquares = 0
    let pSquares = 0
    for (let month = 0; month < 12; month += 1) {
      const t = climate.tMonthly[offset + month] - tMean
      const p = climate.pMonthly[offset + month] - pMean
      tSquares += t * t
      pSquares += p * p
    }
    temperatureMean[cell] = tMean
    temperatureStd[cell] = Math.sqrt(tSquares / 12)
    precipitationTotal[cell] = pSum
    precipitationCv[cell] = pMean > eps ? Math.sqrt(pSquares / 12) / Math.max(pMean, eps) * 100 : 0
  }
  const bytes = (values: Float64Array) => new Uint8Array(values.buffer, values.byteOffset, values.byteLength)
  const packet = encode({
    ...(positions ? { version: 1, positions: bytes(positions) } : { version: 2, grid }),
    cells: count,
    fields: {
      elevation_m: bytes(elevation),
      temperature_mean_c: bytes(temperatureMean),
      temperature_std_c: bytes(temperatureStd),
      precipitation_total_mm: bytes(precipitationTotal),
      precipitation_cv_pct: bytes(precipitationCv),
    },
    native: null,
  })
  return { bytes: packet.buffer.slice(packet.byteOffset, packet.byteOffset + packet.byteLength), native: null }
}
