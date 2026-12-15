/** API manifest shape of the voxel repository endpoints (`api_routes/voxel.py`). */

export interface VoxelManifest {
  schema: string
  fingerprint: string
  vScale: number
  maxY: number
  seaLevelY: number
  minY: number
  effSnowline: number
  coniferY: number
  baseLandY: number
  climateSnowline: number | null
  beachBand: number
  blocksX: number
  blocksZ: number
  chunksX: number
  chunksZ: number
  lodLevels: number
  /** [chunksZ, chunksX] per LOD level. */
  lodGrids: Array<[number, number]>
  hScaleM: number
  climateDriven: boolean
  hydrology: boolean
  trees: boolean
  tall: boolean
  seed: number
  window: { lat: number; lon: number; spanKm: number; spanKmY: number; tier: string }
}

export interface VoxelScope {
  world: string
  planet: string
  branch: string | null
  tier: string
}

/** Resident/queued chunk identity: `${lod}|${cx},${cz}` (fingerprint-scoped). */
export const chunkKey = (lod: number, cx: number, cz: number): string => `${lod}|${cx},${cz}`
