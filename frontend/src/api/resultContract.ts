import type { MapMetadata } from '../viewers/map/types'
import { validCubeGridSize } from '../viewers/map/cubeProjection'
import contract from '../../../src/dreamulator/result_contract.json' with { type: 'json' }

export const resultVersion = contract.version

export interface TerrainProduct {
  source: keyof typeof contract.terrain
  authority: 'cube' | 'simulation' | 'raster' | 'retained'
  face_pixels?: number
  cube_sha256?: string
}

export function validTerrainProduct(product: TerrainProduct) {
  if (!product || !Object.prototype.hasOwnProperty.call(contract.terrain, product.source) ||
      !contract.terrain[product.source].includes(product.authority)) return false
  if (product.authority !== 'cube') return product.face_pixels === undefined && product.cube_sha256 === undefined
  return Number.isSafeInteger(product.face_pixels) && product.face_pixels! > 0 &&
    typeof product.cube_sha256 === 'string' && /^[a-f0-9]{64}$/.test(product.cube_sha256)
}

export function checkedMapResult(map: MapResultMetadata): MapResultMetadata {
  if (map.format_version !== resultVersion) throw new Error('Unsupported map result version')
  const grid = map.simulation_grid, product = map.terrain_product
  if (map.pipeline_version === '3.0-eac' && (!grid || !product)) {
    throw new Error('Missing simulation grid or terrain product')
  }
  if (grid && (!validCubeGridSize(grid.id, grid.face_size, grid.num_cells) ||
      (map.voronoi_num_cells != null && grid.num_cells !== map.voronoi_num_cells))) {
    throw new Error('Invalid simulation grid identity')
  }
  if (product !== undefined && (!validTerrainProduct(product) ||
      (product.authority === 'simulation' && !grid) || (map.cube_terrain &&
        (map.cube_terrain.revision !== product.cube_sha256 || map.cube_terrain.size !== product.face_pixels)))) {
    throw new Error('Invalid terrain product')
  }
  return map
}

/** Shared metadata of API and static map results. Existing yearly blobs keep
 * their own declared format version until their next regeneration. */
export interface ResultMetadata {
  format_version: string
  time: {
    reference_year_days: number
    reference_month_days: number
  }
}

/** Normalized map fields plus retained generation provenance. */
export type MapResultMetadata = MapMetadata & ResultMetadata & Record<string, unknown>

/** Prefer the versioned six-face geometry, including when reading old projects. */
export function simulationCells(map?: Pick<MapMetadata, 'simulation_grid' | 'voronoi_num_cells'> | null) {
  return map?.simulation_grid?.num_cells ?? map?.voronoi_num_cells
}
