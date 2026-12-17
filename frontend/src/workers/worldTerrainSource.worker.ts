import { decodeWorldTerrainSource, prepareWorldRepositoryTile, prepareWorldTerrainSource, readNativeTerrain } from '../viewers/packs/worldTerrainSource'
import type { PackWindow } from '../viewers/packs/packCoords'
import type { RefinementChart } from '../viewers/packs/refinementGrid'
import type { RepositoryTile } from '../td-core/tdWindow'
import { readElevationPng } from '../viewers/packs/elevationRaster'
import { sha256 } from '../projects/creationSnapshot'

export type WorldTerrainInput = { bytes: ArrayBuffer; native: Blob | null; truth?: Blob | null; png?: { blob: Blob; min: number; max: number } }
export type WorldTerrainSample =
  | { kind: 'window'; window: PackWindow; coarseKm?: number; origin?: { row: number; col: number }; gridKm?: number }
  | { kind: 'tile'; chart: RefinementChart; tile: RepositoryTile; blend: boolean }
export type WorldTerrainRequest = WorldTerrainInput & WorldTerrainSample
self.onmessage = async ({ data }: MessageEvent<WorldTerrainRequest>) => {
  try {
    const source = decodeWorldTerrainSource(data.bytes)
    if (!source) throw new Error('Missing world TD source')
    const { png } = data
    if (png && await sha256(png.blob) !== source.native) throw new Error('Climate result elevation checksum mismatch')
    const truth = source.truth
    if (truth && !data.truth) throw new Error('Missing authoritative TD elevation')
    const native = truth && data.truth
      ? await readElevationPng(data.truth, truth.offset_m, truth.offset_m + 65535 * truth.scale_m, false, truth)
      : png ? await readElevationPng(png.blob, png.min, png.max)
        : data.native ? await readNativeTerrain(data.native) : null
    if (data.kind === 'tile') self.postMessage(prepareWorldRepositoryTile(source, native, data.chart, data.tile, data.blend))
    else self.postMessage(prepareWorldTerrainSource(source, data.window, native, data.coarseKm, data.origin, data.gridKm))
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) })
  }
}
