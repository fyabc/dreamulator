import type * as THREE from 'three'
import { isScalarLayer } from './scalarLayers'
import { truthRasterMeta, type BaseSource, type TerrainSource } from './elevationSource'
import type { PlanetViewState } from './usePlanetViewState'

/** What the renderers read for the terrain picture of the selected source. */
export interface TerrainPicture {
  /** Pre-rendered terrain picture (client-composed surface or baked truth); null uses the bake path. */
  baseImage: THREE.Texture | null
  /** Raster behind the cursor readout: the elevation truth while it is the terrain source. */
  readout: PlanetViewState['truthRaster']
  /** Elevation range the terrain legend must show for this picture. */
  terrainRange: { minM: number; maxM: number } | null
}

/** Resolve the selected layer source into what the 2D and 3D renderers draw. */
export function terrainPicture(vs: PlanetViewState, baseImage: THREE.Texture | null): TerrainPicture {
  const cube = vs.cubeTerrain?.cube
  if (cube) return { baseImage: null, readout: null, terrainRange: { minM: cube.minM, maxM: cube.maxM } }
  if (vs.activeMainLayer === 'satellite') {
    const truth = truthRasterMeta(vs.meta)
    const terrainRange = truth ? { minM: truth.minM, maxM: truth.maxM } : null
    return { baseImage, readout: vs.truthRaster, terrainRange }
  }
  if (vs.activeMainLayer === 'terrain' && vs.baseSource === 'truth') {
    const readout = vs.truthRaster
    return { baseImage: vs.truthImage, readout, terrainRange: readout ? { minM: readout.minM, maxM: readout.maxM } : null }
  }
  return { baseImage: null, readout: null, terrainRange: null }
}

/** What the selector drives for the active layer. */
export type LayerSourceKind = 'satellite' | 'terrain' | 'climate' | 'observed' | 'fixed'

export interface LayerSourcePlan {
  kind: LayerSourceKind
  /** id of the source currently shown. */
  value: string
  /** ids the user can choose, in menu order.  One entry makes the selector read-only. */
  ids: string[]
}

export interface LayerSourceInput {
  /** Active main layer; null when no main layer is on. */
  layer: string | null
  baseSource: BaseSource
  baseOptions: readonly BaseSource[]
  /** Data behind the land/sea bake (raster or mesh). */
  terrainBase: TerrainSource
  smooth: boolean
  smoothAvailable: boolean
  /** The active Köppen layer is the observed product (Beck on Earth). */
  observed: boolean
  observedRaster: boolean
  observedDetail: boolean
}

/**
 * Which sources the layer source selector offers for the active main layer.
 *
 * Terrain lists the terrain products (truth, imported heightmap, model mesh).
 * Land/sea is not part of the truth picture: it follows the data behind the
 * bakes and is only selectable while
 * that data is already the terrain source.  Climate layers offer the model
 * grid and, once it can be computed, the interpolated smooth picture.  Every
 * other thematic layer has a single source, the model grid.
 */
export function layerSourcePlan(input: LayerSourceInput): LayerSourcePlan | null {
  const { layer } = input
  if (!layer) return null
  if (layer === 'satellite') {
    return input.baseOptions.some(id => id === 'native' || id === 'preview')
      ? { kind: 'satellite', value: input.baseSource, ids: [...input.baseOptions] }
      : { kind: 'satellite', value: 'composer', ids: ['composer'] }
  }
  if (layer === 'terrain' || (layer === 'landsea' && input.baseOptions.includes('preview'))) return { kind: 'terrain', value: input.baseSource, ids: [...input.baseOptions] }
  if (layer === 'landsea') {
    const bakeSources = input.baseOptions.filter(id => id === 'raster' || id === 'mesh')
    const selectable = input.baseSource === 'raster' || input.baseSource === 'mesh'
    const ids = selectable && bakeSources.includes(input.terrainBase) ? bakeSources : [input.terrainBase]
    return { kind: 'terrain', value: input.terrainBase, ids }
  }
  if (layer === 'koppen' && input.observed) {
    const ids = input.observedRaster ? ['grid', 'observedRaster'] : ['grid']
    return { kind: 'observed', value: input.observedDetail && input.observedRaster ? 'observedRaster' : 'grid', ids }
  }
  if (layer === 'koppen' || layer === 'ucc' || isScalarLayer(layer)) {
    return { kind: 'climate', value: input.smooth && input.smoothAvailable ? 'smooth' : 'grid',
      ids: input.smoothAvailable ? ['grid', 'smooth'] : ['grid'] }
  }
  return { kind: 'fixed', value: 'grid', ids: ['grid'] }
}
