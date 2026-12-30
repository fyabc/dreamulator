import { decode } from '@msgpack/msgpack'
import { readSimulationGrid } from '../../api/meshColumns'
import { cubeCellId } from '../map/cubeProjection'
import { KDTree3D } from '../../components/map/utils/kdtree'
import { interpolate, type ElevationRaster } from './elevationRaster'
import { pxToLonLat, type PackWindow } from './packCoords'
import { prepareTerrainConditions, terrainClimateFields, type TerrainClimateConditions } from './terrainConditions'
import { cellToLatlon, makeGlobalGrid, selectChart } from './refinementGrid'
import { repositoryTilePlan, type RepositoryTile } from '../../td-core/tdWindow.ts'
import { recipe } from '../../td-core/tdRecipe.ts'
import type { RefinementChart } from './refinementGrid'

const fields = ['elevation_m', ...terrainClimateFields] as const
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object'
const littleEndian = new Uint8Array(Uint16Array.of(1).buffer)[0] === 1

type TruthSource = { width: number; height: number; offset_m: number; scale_m: number; sha256: string }

function isTruthSource(value: unknown): value is TruthSource {
  if (!record(value)) return false
  const { width, height, offset_m, scale_m, sha256 } = value
  return typeof width === 'number' && Number.isSafeInteger(width) && width > 0 &&
    typeof height === 'number' && Number.isSafeInteger(height) && height > 0 &&
    typeof offset_m === 'number' && Number.isFinite(offset_m) &&
    typeof scale_m === 'number' && Number.isFinite(scale_m) && scale_m > 0 &&
    typeof sha256 === 'string' && /^[a-f0-9]{64}$/.test(sha256)
}

function doubles(bytes: Uint8Array) {
  if (littleEndian && bytes.byteOffset % 8 === 0) return new Float64Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 8)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return Float64Array.from({ length: bytes.byteLength / 8 }, (_, index) => view.getFloat64(index * 8, true))
}

export function decodeWorldTerrainSource(bytes: ArrayBuffer) {
  const data = decode(bytes)
  if (data === null) return null
  if (!record(data) || (data.version !== 1 && data.version !== 2) || typeof data.cells !== 'number' || !Number.isSafeInteger(data.cells) || data.cells <= 0 ||
      !record(data.fields) || (data.native !== null && (typeof data.native !== 'string' || !/^[a-f0-9]{64}$/.test(data.native)))) {
    throw new Error('Invalid world TD source')
  }
  const read = (value: unknown, length: number, nonnegative = false) => {
    if (!(value instanceof Uint8Array) || value.byteLength !== length * 8) throw new Error('Invalid world TD field length')
    const values = doubles(value)
    if (!values.every(sample => Number.isFinite(sample) && (!nonnegative || sample >= 0))) throw new Error('Invalid world TD value')
    return values
  }
  const sources = data.fields
  const cells = data.cells
  const truth = data.truth
  if (truth !== undefined && !isTruthSource(truth)) throw new Error('Invalid TD truth raster metadata')
  const geometry = data.version === 2
    ? { grid: readSimulationGrid(data.grid, cells) }
    : { positions: read(data.positions, cells * 3) }
  return {
    cells, native: data.native, truth, ...geometry,
    fields: Object.fromEntries(fields.map(name => [name, read(sources[name], cells, name !== 'elevation_m' && name !== 'temperature_mean_c')])) as
      Record<typeof fields[number], Float64Array>,
  }
}

export async function readNativeTerrain(blob: Blob) {
  const raw = await new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()
  const header = new DataView(raw)
  const width = header.getUint32(0, true)
  const height = header.getUint32(4, true)
  if (!width || !height || width * height > 4096 * 2048 || raw.byteLength !== 8 + width * height * 8) {
    throw new Error('Invalid native TD elevation')
  }
  return { width, height, values: doubles(new Uint8Array(raw, 8)) }
}

type WorldTerrainSource = NonNullable<ReturnType<typeof decodeWorldTerrainSource>>
type NativeTerrain = Awaited<ReturnType<typeof readNativeTerrain>> | ElevationRaster | null
type Coord = { lat: number; lon: number }

function cellLocator(source: WorldTerrainSource) {
  const { grid } = source
  if (grid) return ({ lon, lat }: Coord) => cubeCellId(grid, lon, lat)
  const { positions } = source
  const tree = new KDTree3D(Array.from({ length: source.cells }, (_, index) =>
    [positions[index * 3], positions[index * 3 + 1], positions[index * 3 + 2], index]), true)
  return ({ lat, lon }: Coord) => {
    const latitude = lat * Math.PI / 180
    const longitude = lon * Math.PI / 180
    const cosLat = Math.cos(latitude)
    return tree.nearest(cosLat * Math.cos(longitude), Math.sin(latitude), cosLat * Math.sin(longitude))
  }
}

function worldTerrainSampler(source: WorldTerrainSource, native: NativeTerrain) {
  if (Boolean(source.truth || source.native) !== Boolean(native)) throw new Error('Missing native TD elevation')
  const nearest = cellLocator(source)
  return { nearest, elevation: (point: Coord, cell?: number) => native
    ? interpolate(native, (point.lon + 180) * native.width / 360 - 0.5, (90 - point.lat) * native.height / 180 - 0.5, true)
    : source.fields.elevation_m[cell ?? nearest(point)] }
}

function worldConditionGrid(source: WorldTerrainSource, sampler: ReturnType<typeof worldTerrainSampler>,
  sideX: number, sideY: number, coordinates: (row: number, col: number) => Coord) {
  if (!Number.isFinite(sideX) || !Number.isFinite(sideY) || sideX > 2048 || sideY > 2048) {
    throw new Error('Invalid TD source grid dimensions')
  }
  const climate = Object.fromEntries(terrainClimateFields.map(name => [name, new Float32Array(sideX * sideY)])) as TerrainClimateConditions
  const values = new Float32Array(sideX * sideY)
  for (let pixel = 0; pixel < values.length; pixel++) {
    const point = coordinates(Math.floor(pixel / sideX), pixel % sideX)
    const cell = sampler.nearest(point)
    values[pixel] = sampler.elevation(point, cell)
    for (const name of terrainClimateFields) climate[name][pixel] = source.fields[name][cell]
  }
  return { elevation: { width: sideX, height: sideY, values }, climate }
}

export function prepareWorldTerrainSource(source: WorldTerrainSource, window: PackWindow, native: NativeTerrain,
  coarse = 23, origin?: { row: number; col: number }, gridKm?: number) {
  if (window.projection !== 'azimuthal_equidistant') throw new Error('Invalid TD source window')
  const sideFor = (extentKm: number) => {
    const cells = extentKm / (gridKm ?? (Math.PI * window.radiusKm / 2047))
    const floor = Math.floor(cells)
    return Math.max(2, cells - floor === 0.5 ? floor + floor % 2 : Math.round(cells))
  }
  const sideX = sideFor(window.extentKmX)
  const sideY = sideFor(window.extentKmY)
  const chart = origin ? selectChart(makeGlobalGrid(window.radiusKm, coarse), window.centerLat) : null
  const { elevation, climate } = worldConditionGrid(source, worldTerrainSampler(source, native), sideX, sideY, (row, col) =>
    origin && chart ? cellToLatlon(chart, origin.row + row, origin.col + col) : pxToLonLat(col, row, sideX, sideY, window))
  return prepareTerrainConditions(elevation, window.extentKmX, climate, coarse, window.extentKmY)
}

export function prepareWorldRepositoryTile(source: WorldTerrainSource, native: NativeTerrain,
  chart: RefinementChart, tile: RepositoryTile, blend: boolean) {
  const plan = repositoryTilePlan(tile)
  const { top, left, bottom, right } = plan.conditioning
  const sampler = worldTerrainSampler(source, native)
  const { elevation, climate } = worldConditionGrid(source, sampler, right - left, bottom - top,
    (row, col) => cellToLatlon(chart, top + row, left + col))
  const coarse = chart.coarseKm
  const conditioning = prepareTerrainConditions(elevation, elevation.width * coarse, climate, coarse, elevation.height * coarse)
  if (!blend) return { conditioning, base: { width: 1, height: 1, values: new Float32Array(1) } }
  const ppc = recipe.pixelsPerCell
  const values = Float32Array.from({ length: plan.sizeX * plan.sizeY }, (_, index) =>
    sampler.elevation(cellToLatlon(chart,
      (plan.top + Math.floor(index / plan.sizeX) + 0.5) / ppc - 0.5,
      (plan.left + index % plan.sizeX + 0.5) / ppc - 0.5)))
  return { conditioning, base: { width: plan.sizeX, height: plan.sizeY, values } }
}
