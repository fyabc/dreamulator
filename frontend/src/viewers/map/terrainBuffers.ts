/** CPU-only terrain and overlay rasterization shared by the worker and synchronous callers. */
import { aboveSea, extendLakes, rasterHeightAboveSea } from './rasterDomain.ts'
import type { BakeInputs } from './layerBakes'
import type { CellIdMap } from './useCellIdMap'
import { makeTerrainColor } from './utils/terrainColor.ts'

interface MeshColumns {
  width: number
  height: number
  cellIdMap: CellIdMap
  ids: Uint32Array
  heights: Float64Array
  ocean: Uint8Array
  land: Uint8Array
  lakes: Uint8Array
}

export type TerrainJob = Pick<BakeInputs, 'width' | 'height' | 'elevation' | 'flipHorizontal' |
  'elevMinM' | 'elevMaxM' | 'seaLevel' | 'waterDepthFactor'> & { mesh?: MeshColumns }

/** Closed inland-lake colour — light cyan, distinct from the deep ocean blue. */
export const LAKE_COLOR: [number, number, number] = [103, 230, 220]

/** Frozen-lake colour — pale grey-blue for lakes whose mean annual land
 *  temperature is below 0 °C (same criterion as the engine's seasonal-lake
 *  freeze clamp), visually distinct from liquid lakes. */
export const FROZEN_LAKE_COLOR: [number, number, number] = [200, 225, 235]

/** Row-flip (always; texture flipY=false convention) + optional column flip. */
function flipBuffer(buf: Uint8Array, width: number, height: number, flipHorizontal: boolean): Uint8Array {
  const out = new Uint8Array(buf.length)
  if (flipHorizontal) {
    // Flipping both axes reverses the sequence of whole RGBA pixels.
    const src = new Uint32Array(buf.buffer, buf.byteOffset, width * height)
    const dst = new Uint32Array(out.buffer)
    for (let i = 0; i < src.length; i++) dst[src.length - 1 - i] = src[i]
  } else {
    const stride = width * 4
    for (let y = 0; y < height; y++) {
      out.set(buf.subarray(y * stride, (y + 1) * stride), (height - 1 - y) * stride)
    }
  }
  return out
}

/**
 * Coastline mask at FULL resolution — pixel-level detection (same algorithm
 * as the original computeCoastMask).  Two adjacent pixels that belong to
 * DIFFERENT cells where one is land and the other ocean → both pixels are
 * coastline.
 */
function bakeCoastlineMask(
  width: number,
  height: number,
  mesh: MeshColumns,
  flipHorizontal: boolean,
): Uint8Array {
  const buf = new Uint8Array(width * height * 4)

  const cellLand = new Map<number, boolean>()
  const { cellIdMap, ids, land } = mesh
  for (let i = 0; i < ids.length; i++) cellLand.set(ids[i], land[i] === 1)

  for (let y = 0; y < height; y++) {
    const srcRow = y * width
    for (let x = 0; x < width; x++) {
      const cid = cellIdMap[srcRow + x]
      if (cid == null) continue
      const isLand = cellLand.get(cid)
      if (isLand == null) continue

      // Right neighbour
      if (x + 1 < width) {
        const nCid = cellIdMap[srcRow + (x + 1)]
        if (nCid != null && nCid !== cid) {
          const nLand = cellLand.get(nCid)
          if (nLand != null && isLand !== nLand) {
            const pi = (y * width + x) * 4
            buf[pi] = 20; buf[pi + 1] = 20; buf[pi + 2] = 20; buf[pi + 3] = 255
            const ni = (y * width + x + 1) * 4
            buf[ni] = 20; buf[ni + 1] = 20; buf[ni + 2] = 20; buf[ni + 3] = 255
          }
        }
      }
      // Bottom neighbour
      if (y + 1 < height) {
        const nextRow = (y + 1) * width
        const nCid = cellIdMap[nextRow + x]
        if (nCid != null && nCid !== cid) {
          const nLand = cellLand.get(nCid)
          if (nLand != null && isLand !== nLand) {
            const pi = (y * width + x) * 4
            buf[pi] = 20; buf[pi + 1] = 20; buf[pi + 2] = 20; buf[pi + 3] = 255
            const ni = ((y + 1) * width + x) * 4
            buf[ni] = 20; buf[ni + 1] = 20; buf[ni + 2] = 20; buf[ni + 3] = 255
          }
        }
      }
    }
  }

  return flipBuffer(buf, width, height, flipHorizontal)
}

/**
 * Terrain, land/sea and coastline layers straight from the elevation raster.
 * Land follows the import contract: height above the sea level.
 */
function bakeRasterTerrain(inp: TerrainJob): { terrain: Uint8Array; landsea: Uint8Array; coast: Uint8Array } {
  const { elevation, width, height, elevMinM, elevMaxM, seaLevel, waterDepthFactor, flipHorizontal } = inp
  const n = width * height
  const terrain = new Uint8Array(n * 4)
  const landsea = new Uint8Array(n * 4)
  const coast = new Uint8Array(n * 4)
  const land = new Uint8Array(n)
  const span = elevMaxM - elevMinM
  const color = makeTerrainColor(elevMinM, elevMaxM, seaLevel, waterDepthFactor)
  for (let i = 0; i < n; i++) {
    const m = elevMinM + elevation[i] * span
    const isLand = aboveSea(m - seaLevel)
    land[i] = isLand ? 1 : 0
    const c = color(m, !isLand)
    terrain[i * 4] = c[0]; terrain[i * 4 + 1] = c[1]; terrain[i * 4 + 2] = c[2]; terrain[i * 4 + 3] = 255
    const ls = isLand ? [76, 175, 80] : [21, 101, 192]
    landsea[i * 4] = ls[0]; landsea[i * 4 + 1] = ls[1]; landsea[i * 4 + 2] = ls[2]; landsea[i * 4 + 3] = 255
  }
  traceShore(land, width, height, coast, 3)
  return {
    terrain: flipBuffer(terrain, width, height, flipHorizontal),
    landsea: flipBuffer(landsea, width, height, flipHorizontal),
    coast: flipBuffer(coast, width, height, flipHorizontal),
  }
}

/** Trace the dry side of the shore. Only global rasters wrap at the antimeridian. */
export function traceShore(land: Uint8Array, width: number, height: number, coast: Uint8Array, channel: 0 | 3, wrap = true) {
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x
      if (!land[i]) continue
      const left = x ? i - 1 : wrap ? i + width - 1 : i
      const right = x + 1 < width ? i + 1 : wrap ? i - width + 1 : i
      if (land[left] && land[right] && (!y || land[i - width]) && (y + 1 === height || land[i + width])) continue
      if (channel === 3) coast.fill(20, i * 4, i * 4 + 3)
      coast[i * 4 + channel] = 255
    }
  }
}

function rasterLandMask(inp: TerrainJob, mesh: MeshColumns, width: number, height: number,
  coast?: Uint8Array) {
  const heightAt = rasterHeightAboveSea({
    elevation: inp.elevation, width: inp.width, height: inp.height,
    minM: inp.elevMinM, maxM: inp.elevMaxM, seaLevelM: inp.seaLevel,
  }, width, height)
  const land = new Uint8Array(width * height)
  const seeds = new Map<number, number>()
  for (let i = 0; i < mesh.ids.length; i++) if (mesh.lakes[i]) seeds.set(mesh.ids[i], mesh.lakes[i])
  const lakes = new Uint8Array(land.length)
  for (let y = 0; y < height; y++) {
    const row = Math.floor((y + 0.5) * mesh.height / height) * mesh.width
    for (let x = 0; x < width; x++) {
      const i = y * width + x
      lakes[i] = seeds.get(mesh.cellIdMap[row + Math.floor((x + 0.5) * mesh.width / width)]) ?? 0
      land[i] = Number(aboveSea(heightAt(x, y)))
    }
  }
  if (coast && seeds.size) {
    const continental = new Set<number>()
    for (let i = 0; i < mesh.ids.length; i++) if (mesh.land[i]) continental.add(mesh.ids[i])
    extendLakes(lakes, width, i => !land[i] && continental.has(mesh.cellIdMap[i]))
  }
  for (let i = 0; i < land.length; i++) if (lakes[i]) land[i] = 0
  if (coast) {
    // Packed mesh textures are already oriented for the GPU.
    const oriented = new Uint8Array(land.length)
    for (let y = 0; y < height; y++) {
      const offset = y * width
      for (let x = 0; x < width; x++) {
        const i = (height - 1 - y) * width + (inp.flipHorizontal ? width - 1 - x : x)
        oriented[i] = land[offset + x]
        const lake = lakes[offset + x]
        coast[i * 4] = 0
        coast[i * 4 + 1] = lake === 1 ? 255 : 0
        coast[i * 4 + 2] = lake === 2 ? 255 : 0
      }
    }
    return oriented
  }
  return land
}

/** Any-hit downsample of a coastline mask (keeps the line continuous when a
 *  high-resolution raster is merged into a coarser mesh texture). */
function downsampleCoast(mask: Uint8Array, width: number, height: number,
  targetWidth: number, targetHeight: number): Uint8Array {
  const out = new Uint8Array(targetWidth * targetHeight * 4)
  const stepX = width / targetWidth
  const stepY = height / targetHeight
  for (let y = 0; y < targetHeight; y++) {
    const y0 = Math.floor(y * stepY)
    const y1 = Math.min(height - 1, Math.ceil((y + 1) * stepY) - 1)
    for (let x = 0; x < targetWidth; x++) {
      const x0 = Math.floor(x * stepX)
      const x1 = Math.min(width - 1, Math.ceil((x + 1) * stepX) - 1)
      let hit = false
      for (let sy = y0; sy <= y1 && !hit; sy++) {
        for (let sx = x0; sx <= x1; sx++) {
          if (mask[(sy * width + sx) * 4 + 3]) { hit = true; break }
        }
      }
      if (hit) {
        const i = (y * targetWidth + x) * 4
        out[i] = 20; out[i + 1] = 20; out[i + 2] = 20; out[i + 3] = 255
      }
    }
  }
  return out
}

export function bakeCellLayer(
  colors: Map<number, [number, number, number]>,
  width: number,
  height: number,
  cellIdMap: CellIdMap,
  flipHorizontal: boolean,
): Uint8Array {
  // Write one native RGBA word per output pixel. A dense lookup handles
  // canonical cell IDs. Sparse external IDs must not size the allocation.
  const lookup = new Uint32Array(colors.size)
  const sparse = new Map<number, number>()
  const rgba = new Uint8Array(4)
  const word = new Uint32Array(rgba.buffer)
  rgba[3] = 255
  for (const [id, color] of colors) {
    rgba[0] = color[0]
    rgba[1] = color[1]
    rgba[2] = color[2]
    if (id < lookup.length) lookup[id] = word[0]
    else sparse.set(id, word[0])
  }
  const out = new Uint32Array(width * height)
  const step = flipHorizontal ? -1 : 1
  for (let y = 0; y < height; y++) {
    let dest = (height - 1 - y) * width + (flipHorizontal ? width - 1 : 0)
    for (let i = y * width; i < (y + 1) * width; i++, dest += step) {
      const id = cellIdMap[i]
      out[dest] = id < lookup.length ? lookup[id] : (sparse.get(id) ?? 0)
    }
  }
  return new Uint8Array(out.buffer)
}

export function bakeTerrainBuffers(inp: TerrainJob) {
  const { mesh, flipHorizontal } = inp
  let terrainBuf: Uint8Array
  let landseaBuf: Uint8Array
  let coastBuf: Uint8Array
  let mergeCoast: Uint8Array
  let terrainWidth = 1
  let terrainHeight = 1
  let coastWidth = 1
  let coastHeight = 1

  if (mesh) {
    const { width: meshWidth, height: meshHeight, cellIdMap, ids, heights, lakes, ocean } = mesh
    const color = makeTerrainColor(inp.elevMinM, inp.elevMaxM, inp.seaLevel, inp.waterDepthFactor)
    const terrain = new Map<number, [number, number, number]>()
    const landsea = new Map<number, [number, number, number]>()
    for (let i = 0; i < ids.length; i++) {
      const lake = lakes[i] === 2 ? FROZEN_LAKE_COLOR : lakes[i] === 1 ? LAKE_COLOR : null
      terrain.set(ids[i], lake ?? color(heights[i], !!ocean[i]))
      landsea.set(ids[i], lake ?? (ocean[i] ? [21, 101, 192] : [76, 175, 80]))
    }
    terrainBuf = bakeCellLayer(terrain, meshWidth, meshHeight, cellIdMap, flipHorizontal)
    landseaBuf = bakeCellLayer(landsea, meshWidth, meshHeight, cellIdMap, flipHorizontal)
    terrainWidth = meshWidth
    terrainHeight = meshHeight
    coastWidth = meshWidth
    coastHeight = meshHeight
    if (inp.elevation.length && inp.width > meshWidth) {
      // Mesh colours stay per-cell, but the coastline reads the elevation
      // raster: a cell-boundary mask is one cell wide and reads as dashes.
      const coast = new Uint8Array(inp.width * inp.height * 4)
      traceShore(rasterLandMask(inp, mesh, inp.width, inp.height), inp.width, inp.height, coast, 3)
      coastBuf = flipBuffer(coast, inp.width, inp.height, flipHorizontal)
      coastWidth = inp.width
      coastHeight = inp.height
      mergeCoast = downsampleCoast(coastBuf, inp.width, inp.height, meshWidth, meshHeight)
    } else {
      coastBuf = bakeCoastlineMask(meshWidth, meshHeight, mesh, flipHorizontal)
      mergeCoast = coastBuf
    }
  } else {
    const rasterTerrain = bakeRasterTerrain(inp)
    terrainBuf = rasterTerrain.terrain
    landseaBuf = rasterTerrain.landsea
    coastBuf = rasterTerrain.coast
    mergeCoast = rasterTerrain.coast
    terrainWidth = inp.width
    terrainHeight = inp.height
    coastWidth = inp.width
    coastHeight = inp.height
  }

  const terrainWithCoastBuf = mergeFeature(terrainBuf, mergeCoast, 1.0)
  // Reuse one texture and mip chain. R holds fine shores, G and B liquid
  // and frozen lakes, A the original grid stroke. Merge the raw base first.
  const dualCoast = !!mesh && inp.elevation.length > 0 && inp.width <= mesh.width
  if (dualCoast) {
    const land = rasterLandMask(inp, mesh, mesh.width, mesh.height, coastBuf)
    traceShore(land, mesh.width, mesh.height, coastBuf, 0)
  }
  return { dualCoast, terrainBuf, terrainWithCoastBuf, landseaBuf, coastBuf, terrainWidth, terrainHeight, coastWidth, coastHeight }
}

export type TerrainBuffers = ReturnType<typeof bakeTerrainBuffers>

function mergeFeature(base: Uint8Array, feature: Uint8Array, opacity: number): Uint8Array {
  const out = new Uint8Array(base.length)
  for (let i = 0; i < base.length; i += 4) {
    const fa = (feature[i + 3] / 255) * opacity
    if (fa > 0.001) {
      out[i] = Math.round(base[i] * (1 - fa) + feature[i] * fa)
      out[i + 1] = Math.round(base[i + 1] * (1 - fa) + feature[i + 1] * fa)
      out[i + 2] = Math.round(base[i + 2] * (1 - fa) + feature[i + 2] * fa)
    } else {
      out[i] = base[i]
      out[i + 1] = base[i + 1]
      out[i + 2] = base[i + 2]
    }
    out[i + 3] = 255
  }
  return out
}
