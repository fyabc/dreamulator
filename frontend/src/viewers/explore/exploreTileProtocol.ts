/**
 * Message contract between the explore view (Cesium providers) and the explore
 * tile worker. Both sides import these types so the job shape has one source.
 */

import type { PaletteTables } from '../map/surfaceComposer'

export interface ExploreCellChannels {
  ids: Uint32Array
  elevation: Float32Array
  land: Uint8Array
  lake: Uint8Array
  ice: Float32Array
  biome: string[]
}

export interface ExploreInitMessage {
  type: 'init'
  exchangeBlob: Blob
  /** Exchange PNG scale (map elevation range). */
  elevMinM: number
  elevMaxM: number
  /** Truth PNG scale (its own uint16 offset/scale, not the map range). */
  truthMinM: number
  truthMaxM: number
  seaLevelM: number
  radiusKm: number
  cellIdMap: Uint32Array
  cellMapWidth: number
  cellMapHeight: number
  cells: ExploreCellChannels
  tables: PaletteTables
  /** Refinement-repository window endpoint, or null in static mode. */
  repoUrl: string | null
  /** Repository status endpoint (coverage boxes), or null in static mode. */
  statusUrl: string | null
  tier: string
}

export interface ExploreTileMessage {
  type: 'heights' | 'imagery'
  id: number
  x: number
  y: number
  level: number
  /** Tile rectangle in radians, Cesium convention (row 0 = north). */
  west: number
  south: number
  east: number
  north: number
  width: number
  height: number
}

export type ExploreWorkerRequest =
  | ExploreInitMessage
  | ExploreTileMessage
  | { type: 'truth'; blob: Blob }
  | { type: 'prefetch'; lat: number; lon: number; spanKm: number }
  | { type: 'tables'; tables: PaletteTables }
  | { type: 'stats'; id: number }

export interface ExploreTileStats {
  terrainTiles: number
  imageryTiles: number
  refinedTiles: number
  refinedFetches: number
  refinedFetchMs: number
  imageryMs: number
  terrainMs: number
  truthDecodeMs: number
  exchangeDecodeMs: number
  repoAvailable: boolean
  truthReady: boolean
}

export type ExploreWorkerReply =
  | { type: 'ready'; stats: ExploreTileStats }
  | { type: 'truthReady'; stats: ExploreTileStats }
  | { type: 'stats'; stats: ExploreTileStats }
  | { type: 'result'; id: number; kind: 'heights' | 'imagery'; buffer: ArrayBuffer }
  | { type: 'error'; id: number; message: string }
  | { type: 'fatal'; message: string }