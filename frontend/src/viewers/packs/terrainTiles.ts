import { terrainConditionSide } from './terrainConditions'
import { coveringTiles, makeStagePlan, square, tileKey, type Rect, type Tile } from '../../td-core/tdWindow.ts'
import { recipe } from '../../td-core/tdRecipe.ts'

export type { Rect, Tile } from '../../td-core/tdWindow.ts'
export { coveringTiles, square, unionTiles, tileKey } from '../../td-core/tdWindow.ts'

const stage = recipe.browserStage
export const minTerrainSpanKm = stage.minSpanKm
export const maxTerrainSpanKm = stage.maxSpanKm
const pixelsPerCell = recipe.pixelsPerCell
export const conditioningPadding = recipe.edgePaddingCells
export const latentScale = stage.latentScale
export const synthesisPadding = stage.synthesisPaddingCells * latentScale
export const tileSize = stage.tileSize
export const coarseStride = stage.coarseStride
export const latentStride = stage.latentStride
export const decoderSize = stage.decoderSize
export const decoderStride = stage.decoderStride

export function latentArea({ row, col }: Tile) {
  return square(row * latentStride, col * latentStride, tileSize)
}

export function coarseArea({ row, col }: Tile) {
  return square(row - 1, col - 1, 4)
}

export function decoderInputArea({ row, col }: Tile) {
  return square(row * decoderStride / latentScale, col * decoderStride / latentScale, decoderSize / latentScale)
}

/** Closest supported rectangle at the current aspect ratio, if one exists. */
export function fitTerrainSpan(width: number, height: number, min: number, max: number) {
  const short = Math.min(width, height), long = Math.max(width, height)
  if (short <= 0 || min * long > max * short || (short >= min && long <= max)) return null
  const scale = short < min ? min / short : max / long
  const fit = (n: number) => Math.max(min, Math.min(max, n * scale))
  return { width: fit(width), height: fit(height) }
}

export function supportsTerrainSpan(spanKm: number, spanKmY = spanKm) {
  return spanKm >= minTerrainSpanKm && spanKm <= maxTerrainSpanKm &&
    spanKmY >= minTerrainSpanKm && spanKmY <= maxTerrainSpanKm
}

/** Rectangular stage grids (tiles stay square); delegates to the shared TD core. */
export function makeGlobalTerrainPlan(originRowPx: number, originColPx: number, inputSizeX: number, inputSizeY = inputSizeX) {
  return makeStagePlan(originRowPx, originColPx, inputSizeX, inputSizeY)
}

export function makeTerrainPlan(spanKm: number, coarse = 23, originCells?: { row: number; col: number }, spanKmY = spanKm) {
  if (!supportsTerrainSpan(spanKm, spanKmY)) throw new Error('TD window out of range')
  const inputSizeX = terrainConditionSide(spanKm, coarse)
  const inputSizeY = terrainConditionSide(spanKmY, coarse)
  // A global cell origin anchors TD noise at the same absolute coordinates the
  // server repository uses; without one the plan stays window-local (legacy).
  const originRowPx = (originCells?.row ?? conditioningPadding) * pixelsPerCell
  const originColPx = (originCells?.col ?? conditioningPadding) * pixelsPerCell
  return {
    ...makeGlobalTerrainPlan(originRowPx, originColPx, inputSizeX, inputSizeY),
    origin: originCells ?? { row: conditioningPadding, col: conditioningPadding },
  }
}

export function tileWeights(size: number) {
  const middle = (size - 1) / 2
  return Float32Array.from({ length: size }, (_, position) => 1 - 0.999 * Math.abs(position - middle) / middle)
}

export function stitchTiles(tiles: Map<string, Float32Array>, rect: Rect, size: number, stride: number, planes: number) {
  const width = rect.right - rect.left
  const area = width * (rect.bottom - rect.top)
  const output = new Float32Array(planes * area)
  const total = new Float32Array(area)
  const weights = tileWeights(size)
  for (const tile of coveringTiles(rect, size, stride)) {
    const values = tiles.get(tileKey(tile))
    if (!values) throw new Error('Missing terrain tile')
    const top = tile.row * stride
    const left = tile.col * stride
    for (let row = Math.max(rect.top, top); row < Math.min(rect.bottom, top + size); row++) {
      for (let col = Math.max(rect.left, left); col < Math.min(rect.right, left + size); col++) {
        const index = (row - rect.top) * width + col - rect.left
        const tileIndex = (row - top) * size + col - left
        const weight = Math.fround(weights[row - top] * weights[col - left])
        total[index] += weight
        for (let plane = 0; plane < planes; plane++) {
          output[plane * area + index] += Math.fround(weight * values[plane * size * size + tileIndex])
        }
      }
    }
  }
  return output.map((value, index) => value / total[index % area])
}

function generateNoiseTile(seed: number, tile: Tile, size: number, planes: number) {
  const values = new Float32Array(planes * size * size)
  const golden = 0x9e3779b9n
  let state = (BigInt(seed) * golden + BigInt(tile.row >>> 0)) * golden + BigInt(tile.col >>> 0)
  const uniform = () => {
    state = BigInt.asUintN(64, state * 6364136223846793005n + 1442695040888963407n)
    const bits = Number(BigInt.asUintN(32, ((state >> 18n) ^ state) >> 27n))
    const rotation = Number(state >> 59n)
    const value = ((bits >>> rotation) | (bits << ((32 - rotation) & 31))) >>> 0
    return 2 * (value + 1) / 4294967296 - 1
  }
  let index = 0
  while (index < values.length) {
    const first = uniform()
    const second = uniform()
    const radius = first * first + second * second
    if (radius <= 0 || radius >= 1) continue
    const scale = Math.sqrt(-2 * Math.log(radius) / radius)
    values[index++] = first * scale
    if (index < values.length) values[index++] = second * scale
  }
  return values
}

function sampleTerrainNoise(readTile: typeof generateNoiseTile, seed: number, top: number, left: number, size: number, planes: number) {
  const result = new Float32Array(planes * size * size)
  for (const tile of coveringTiles(square(top, left, size), size, size)) {
    const values = readTile(seed, tile, size, planes)
    const tileTop = tile.row * size
    const tileLeft = tile.col * size
    const startCol = Math.max(left, tileLeft)
    const cols = Math.min(left + size, tileLeft + size) - startCol
    for (let plane = 0; plane < planes; plane++) {
      for (let row = Math.max(top, tileTop); row < Math.min(top + size, tileTop + size); row++) {
        const src = (plane * size + row - tileTop) * size + startCol - tileLeft
        const dst = (plane * size + row - top) * size + startCol - left
        result.set(values.subarray(src, src + cols), dst)
      }
    }
  }
  return result
}

export function terrainNoise(seed: number, top: number, left: number, size: number, planes: number) {
  return sampleTerrainNoise(generateNoiseTile, seed, top, left, size, planes)
}

/** Reuses aligned noise tiles within one refinement, with a bounded working set. */
export function createTerrainNoiseCache(maxBytes = 32 * 1024 ** 2) {
  const tiles = new Map<string, ReturnType<typeof generateNoiseTile>>()
  let bytes = 0
  const readTile: typeof generateNoiseTile = (seed, tile, size, planes) => {
    const key = `${seed},${size},${planes},${tile.row},${tile.col}`
    const cached = tiles.get(key)
    if (cached) {
      tiles.delete(key)
      tiles.set(key, cached)
      return cached
    }
    const values = generateNoiseTile(seed, tile, size, planes)
    if (values.byteLength > maxBytes) return values
    for (const [oldKey, oldTile] of tiles) {
      if (bytes + values.byteLength <= maxBytes) break
      tiles.delete(oldKey)
      bytes -= oldTile.byteLength
    }
    tiles.set(key, values)
    bytes += values.byteLength
    return values
  }
  const sample: typeof terrainNoise = (seed, top, left, size, planes) =>
    sampleTerrainNoise(readTile, seed, top, left, size, planes)
  return {
    sample,
    clear() {
      tiles.clear()
      bytes = 0
    },
  }
}
